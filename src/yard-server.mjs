// 外院端（可与值班台分别启动的独立本地进程）：
// 按人员群组接收纸卡/按钮确认，JSONL 持久化；值班台停机期间来件不丢，重连后由值班台同步复核。
// 若配置了台架地址，收件同时作为真实 ack 观察注入对应终端，进入终端侧材料链。
import { createServer } from 'node:http';
import { appendFile, readFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { ControllerLink } from './wire-client.mjs';
import { readAddressesFile, REPO_ROOT } from './bench-process.mjs';

const MAX_BODY = 1024 * 1024;

export class YardInbox {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.file = join(dataDir, 'yard-inbox.jsonl');
    this.entries = [];
    this.seq = 0;
  }

  async load() {
    await mkdir(this.dataDir, { recursive: true });
    let raw = '';
    try { raw = await readFile(this.file, 'utf8'); } catch { return; }
    for (const line of raw.split('\n')) {
      const t = line.trim();
      if (!t) continue;
      try {
        const entry = JSON.parse(t);
        this.entries.push(entry);
        this.seq = Math.max(this.seq, Number(entry.seq ?? 0));
      } catch { /* 跳过损坏行 */ }
    }
  }

  async add(entry) {
    this.seq += 1;
    entry.seq = this.seq;
    entry.id ??= `YIN-${this.seq}`;
    await appendFile(this.file, `${JSON.stringify(entry)}\n`, 'utf8');
    this.entries.push(entry);
    return entry;
  }

  since(seq) {
    return this.entries.filter((e) => Number(e.seq) > Number(seq ?? 0));
  }
}

function sendJson(res, status, object) {
  const body = JSON.stringify(object);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

async function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) { reject(new Error('请求体过大')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (err) { reject(err); }
    });
    req.on('error', reject);
  });
}

const YARD_PAGE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>外院端 · 群组纸卡/按钮确认</title>
<style>
body{font-family:system-ui,"PingFang SC","Microsoft YaHei",sans-serif;margin:0;background:#f4f6f8;color:#1f2933}
header{background:#0f3d2e;color:#fff;padding:14px 20px}
main{max-width:980px;margin:18px auto;padding:0 16px;display:grid;grid-template-columns:380px 1fr;gap:16px}
.card{background:#fff;border:1px solid #d9e0e6;border-radius:10px;padding:16px;box-shadow:0 1px 2px #0001}
label{display:block;font-size:13px;margin:10px 0 4px;color:#42505e}
input,select{width:100%;box-sizing:border-box;padding:8px;border:1px solid #c4cdd6;border-radius:6px;font-size:14px}
button{margin-top:14px;width:100%;padding:10px;border:0;border-radius:8px;background:#157347;color:#fff;font-size:15px;cursor:pointer}
button.secondary{background:#334e68}
table{width:100%;border-collapse:collapse;font-size:12px}
th,td{border-bottom:1px solid #e4e9ee;padding:6px 4px;text-align:left;vertical-align:top}
h2{font-size:16px;margin:0 0 10px}
.muted{color:#7b8794;font-size:12px}
#msg{font-size:13px;margin-top:8px;white-space:pre-wrap}
</style></head><body>
<header><b>外院端</b> · 按人员群组返回纸卡 / 按钮确认（本地合成，不连接真实告警）</header>
<main>
<section class="card">
<h2>登记一条群组确认</h2>
<label>人员群组 group</label><input id="group" value="wing3">
<label>确认方式</label><select id="channel"><option value="paper">纸卡</option><option value="button">按钮</option></select>
<label>对应告知编号 noticeIds（逗号分隔）</label><input id="noticeIds" value="n9-wing3-makeup">
<label>字段真实时刻 at（模拟时钟整数）</label><input id="at" type="number" value="50">
<label>终端物理槽 slot（可空）</label><input id="slot" type="number" placeholder="例如 7">
<label>面板/代次 epoch（可空）</label><input id="epoch" type="number" placeholder="例如 6">
<label>注入终端 device（台架）</label><input id="device" value="outside">
<button onclick="submitConfirm()">提交确认（持久化并注入终端）</button>
<div id="msg" class="muted"></div>
</section>
<section class="card">
<h2>本端收件箱 <button class="secondary" style="width:auto;margin:0;padding:4px 10px;font-size:12px" onclick="loadInbox()">刷新</button></h2>
<table><thead><tr><th>seq</th><th>时刻</th><th>群组/方式</th><th>告知</th><th>at</th><th>注入</th></tr></thead>
<tbody id="rows"></tbody></table>
</section>
</main>
<script>
async function api(path, opts){const r=await fetch(path,opts);const j=await r.json();if(!r.ok)throw new Error(j.message||r.error||r.status);return j;}
async function submitConfirm(){
  const msg=document.getElementById('msg'); msg.textContent='提交中…';
  const split=v=>v.split(',').map(s=>s.trim()).filter(Boolean);
  const body={group:group.value,channel:channel.value,noticeIds:split(noticeIds.value),
    at:at.value===''?null:Number(at.value),slot:slot.value===''?null:Number(slot.value),
    epoch:epoch.value===''?null:Number(epoch.value),device:device.value||null};
  try{ const j=await api('/api/confirm',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
    msg.textContent='已登记 '+j.entry.id+(j.injection?('；终端注入 index='+j.injection.index+' boot='+j.injection.boot):('；注入失败：'+j.injectError));
    loadInbox();
  }catch(e){ msg.textContent='失败：'+e.message; }
}
async function loadInbox(){
  const j=await api('/api/inbox?since=0');
  document.getElementById('rows').innerHTML=j.entries.slice().reverse().map(e=>{
    const b=e.body||{};
    return '<tr><td>'+e.seq+'</td><td class="muted">'+(e.receivedAtWall||'').slice(11,19)+'</td><td>'+(b.group||'')+'<br><span class="muted">'+(e.channel||'')+'</span></td><td>'+(b.noticeIds||[]).join(',')+'</td><td>'+(b.at??'')+'</td><td>'+(e.injectedIndex??'—')+'</td></tr>';
  }).join('');
}
loadInbox();
setInterval(loadInbox, 4000);
</script></body></html>`;

export function createYardServer({ inbox, addresses = null, injectDevice = 'outside', port = 0 }) {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const route = `${req.method} ${url.pathname}`;
      if (req.method === 'GET' && url.pathname === '/api/health') {
        sendJson(res, 200, { ok: true, role: 'yard', seq: inbox.seq, benchConfigured: !!addresses?.controller, injectDevice });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/inbox') {
        const since = Number(url.searchParams.get('since') ?? 0);
        sendJson(res, 200, { entries: inbox.since(since), nextSeq: inbox.seq });
        return;
      }
      if (route === 'POST /api/confirm') {
        const body = await readBody(req);
        if (!body.group || typeof body.group !== 'string') { sendJson(res, 400, { error: 'BAD_REQUEST', message: 'group 必填' }); return; }
        const noticeIds = Array.isArray(body.noticeIds) ? body.noticeIds.filter(Boolean)
          : body.noticeId ? [body.noticeId] : [];
        if (!noticeIds.length) { sendJson(res, 400, { error: 'BAD_REQUEST', message: 'noticeIds 至少一个' }); return; }
        const entry = await inbox.add({
          kind: 'group-confirmation',
          channel: body.channel === 'button' ? 'button' : 'paper',
          receivedAtWall: new Date().toISOString(),
          body: {
            panel: body.panel ?? `yard-${body.group}`,
            epoch: body.epoch ?? null,
            slot: body.slot ?? null,
            group: body.group,
            actual: true,
            noticeIds,
            at: Number.isInteger(body.at) ? body.at : (body.at ?? null),
          },
        });
        let injection = null;
        let injectError = null;
        if (addresses?.controller) {
          const ctl = new ControllerLink({ port: addresses.controller });
          try {
            await ctl.connect();
            injection = await ctl.inject(body.device ?? injectDevice, 'ack', entry.body);
            entry.injectedIndex = injection?.index ?? null;
          } catch (err) {
            injectError = err.message;
          } finally {
            ctl.close();
          }
        }
        sendJson(res, 201, { entry, injection, injectError });
        return;
      }
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(YARD_PAGE);
        return;
      }
      sendJson(res, 404, { error: 'not-found', message: `未知路径 ${route}` });
    } catch (err) {
      console.error('[yard] 处理失败：', err);
      sendJson(res, 500, { error: 'internal', message: String(err?.message ?? err) });
    }
  });
  return server;
}

function parseArgs(argv) {
  const args = { port: Number(process.env.YARD_PORT ?? 8788), dataDir: join(REPO_ROOT, '.runtime', 'yard'), benchState: process.env.BENCH_STATE ?? null, injectDevice: 'outside' };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--port') args.port = Number(argv[++i]);
    else if (a === '--data-dir') args.dataDir = argv[++i];
    else if (a === '--bench-state') args.benchState = argv[++i];
    else if (a === '--inject-device') args.injectDevice = argv[++i];
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv);
  const inbox = new YardInbox(args.dataDir);
  await inbox.load();
  const explicitState = args.benchState ?? process.env.BENCH_STATE ?? null;
  const statePath = explicitState ?? join(REPO_ROOT, '.runtime', 'bench.addresses.json');
  let addresses = null;
  try {
    addresses = await readAddressesFile(statePath);
    if (!explicitState) console.log(`[yard] 发现台架地址文件 ${statePath}`);
  } catch (err) {
    if (explicitState) throw new Error(`无法读取指定的台架地址文件 ${statePath}：${err.message}`);
    addresses = null; // 无台架时外院端仍可独立收件持久化，待值班台同步。
  }
  const server = createYardServer({ inbox, addresses, injectDevice: args.injectDevice, port: args.port });
  await new Promise((resolve) => server.listen(args.port, '127.0.0.1', resolve));
  const actualPort = server.address().port;
  process.stdout.write(`YARD_READY ${JSON.stringify({ port: actualPort, url: `http://127.0.0.1:${actualPort}`, dataDir: args.dataDir, benchConfigured: !!addresses?.controller })}\n`);
  console.log(`外院端已启动：http://127.0.0.1:${actualPort} （收件箱 ${args.dataDir}/yard-inbox.jsonl，Ctrl+C 停止）`);
  const shutdown = () => { server.close(() => process.exit(0)); };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => { console.error('[yard] 启动失败：', err); process.exit(1); });
}
