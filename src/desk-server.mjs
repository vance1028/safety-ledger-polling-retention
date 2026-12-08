// 本地值班台：Node 内置 http 的 JSON API + 单页控制台，只监听 127.0.0.1。
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DrillService, ApiError, REPO_ROOT, DEFAULT_FIXTURE } from './service.mjs';
import { startBenchProcess, readAddressesFile } from './bench-process.mjs';

const MAX_BODY = 2 * 1024 * 1024;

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
      if (size > MAX_BODY) {
        reject(new ApiError(413, 'BODY_TOO_LARGE', '请求体超过 2MB'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (err) { reject(new ApiError(400, 'BAD_JSON', `请求体不是合法 JSON：${err.message}`)); }
    });
    req.on('error', reject);
  });
}

export function createDeskServer(service, { htmlPath = join(REPO_ROOT, 'web', 'desk.html') } = {}) {
  let htmlCache = null;
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const path = url.pathname;

      if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
        htmlCache ??= await readFile(htmlPath, 'utf8');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(htmlCache);
        return;
      }

      if (!path.startsWith('/api/')) {
        sendJson(res, 404, { error: 'not-found', message: `未知路径 ${path}` });
        return;
      }

      const route = `${req.method} ${path}`;
      const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readBody(req) : {};
      const q = Object.fromEntries(url.searchParams);

      // —— 基础 ——
      if (route === 'GET /api/health') {
        sendJson(res, 200, { ok: true, role: 'desk', clock: service.clock, benchConnected: !!service.addresses, yardUrl: service.yardUrl });
        return;
      }
      if (route === 'GET /api/state') {
        sendJson(res, 200, service.stateSnapshot());
        return;
      }
      if (route === 'GET /api/sheet') {
        const periodId = q.period ?? body.periodId;
        if (!periodId) throw new ApiError(400, 'BAD_REQUEST', '缺少 period');
        sendJson(res, 200, service.sheetView(periodId));
        return;
      }
      const sheetMatch = path.match(/^\/api\/periods\/([^/]+)\/sheet$/);
      if (req.method === 'GET' && sheetMatch) {
        sendJson(res, 200, service.sheetView(decodeURIComponent(sheetMatch[1])));
        return;
      }

      // —— 时钟 / 台架控制 ——
      if (route === 'POST /api/clock/advance') {
        sendJson(res, 200, await service.advanceClock(body.to));
        return;
      }
      if (route === 'POST /api/clock/resync') {
        sendJson(res, 200, await service.resyncClock());
        return;
      }
      if (route === 'GET /api/bench/commands') {
        sendJson(res, 200, await service.controllerCommands());
        return;
      }
      if (route === 'POST /api/bench/inject') {
        const ctl = service.controllerLink();
        await ctl.connect();
        sendJson(res, 200, await ctl.inject(body.device, body.kind ?? 'observation', body.body ?? {}));
        return;
      }
      if (route === 'POST /api/bench/restart') {
        const ctl = service.controllerLink();
        await ctl.connect();
        sendJson(res, 200, await ctl.restart(body.device));
        return;
      }
      if (route === 'POST /api/device/read-slot') {
        sendJson(res, 200, await service.rawReadSlot(body.deviceId, body.slot));
        return;
      }
      if (route === 'POST /api/device/read') {
        sendJson(res, 200, await service.deviceReadHistory(body.deviceId, { boot: body.boot, after: body.after ?? 0 }));
        return;
      }

      // —— 轮次 / 分组 / 告知 ——
      if (route === 'POST /api/rounds') {
        sendJson(res, 201, await service.createRound(body));
        return;
      }
      if (route === 'POST /api/groupings') {
        sendJson(res, 201, await service.freezeGrouping(body));
        return;
      }
      if (route === 'POST /api/notices') {
        sendJson(res, 201, await service.addNotice(body));
        return;
      }
      if (route === 'POST /api/dispatch') {
        sendJson(res, 201, await service.launchNotice({ noticeId: body.noticeId, commandId: body.commandId }));
        return;
      }

      // —— 读窗 ——
      if (route === 'POST /api/read-plans') {
        sendJson(res, 201, await service.createReadPlan(body));
        return;
      }
      const planExec = path.match(/^\/api\/read-plans\/([^/]+)\/execute$/);
      if (req.method === 'POST' && planExec) {
        sendJson(res, 200, await service.executePlan({ planId: decodeURIComponent(planExec[1]) }));
        return;
      }
      if (route === 'POST /api/window/close') {
        sendJson(res, 200, await service.closeWindow(body.periodId, body.status));
        return;
      }

      // —— 交接 ——
      if (route === 'POST /api/handover') {
        sendJson(res, 201, await service.handover(body));
        return;
      }

      // —— 外院同步 / 补办 ——
      if (route === 'POST /api/yard/sync') {
        sendJson(res, 200, await service.syncYard());
        return;
      }
      if (route === 'POST /api/makeup') {
        sendJson(res, 201, await service.createMakeupRequest(body));
        return;
      }
      const makeupDispatch = path.match(/^\/api\/makeup\/([^/]+)\/dispatch$/);
      if (req.method === 'POST' && makeupDispatch) {
        sendJson(res, 201, await service.dispatchMakeup({ requestId: decodeURIComponent(makeupDispatch[1]) }));
        return;
      }

      sendJson(res, 404, { error: 'not-found', message: `没有这个接口：${route}` });
    } catch (err) {
      if (err instanceof ApiError) {
        sendJson(res, err.status, { error: err.code, message: err.message });
        return;
      }
      console.error('[desk] 处理请求失败：', err);
      sendJson(res, 500, { error: 'internal', message: String(err?.message ?? err) });
    }
  });
  return server;
}

function parseArgs(argv) {
  const args = { port: Number(process.env.DESK_PORT ?? 8787), spawnBench: false, autoSpawn: true };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--port') args.port = Number(argv[++i]);
    else if (a === '--ledger') args.ledger = argv[++i];
    else if (a === '--fixture') args.fixture = argv[++i];
    else if (a === '--bench-state') args.benchState = argv[++i];
    else if (a === '--bench-addresses') args.benchAddresses = argv[++i];
    else if (a === '--yard-url') args.yardUrl = argv[++i];
    else if (a === '--spawn-bench') args.spawnBench = true;
    else if (a === '--no-spawn-bench') args.autoSpawn = false;
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv);
  const ledgerPath = args.ledger ?? join(REPO_ROOT, '.runtime', 'desk-ledger.json');
  const fixturePath = args.fixture ?? DEFAULT_FIXTURE;
  const defaultState = join(REPO_ROOT, '.runtime', 'bench.addresses.json');
  let addresses = null;
  let benchProc = null;

  if (args.benchState) {
    addresses = await readAddressesFile(args.benchState);
  } else if (args.benchAddresses) {
    addresses = JSON.parse(args.benchAddresses);
  } else if (process.env.BENCH_STATE) {
    addresses = await readAddressesFile(process.env.BENCH_STATE);
  } else if (process.env.BENCH_ADDRESSES) {
    addresses = JSON.parse(process.env.BENCH_ADDRESSES);
  } else {
    try {
      addresses = await readAddressesFile(defaultState);
      console.log(`[desk] 发现台架地址文件 ${defaultState}`);
    } catch { addresses = null; }
  }

  if (!addresses && (args.spawnBench || args.autoSpawn)) {
    benchProc = startBenchProcess({ fixturePath, label: 'bench' });
    addresses = await benchProc.addresses();
    console.log('[desk] 未发现运行中的台架，已自动托管一个本机台架进程');
  }

  const yardUrl = args.yardUrl ?? process.env.YARD_URL ?? null;
  const service = await DrillService.create({ ledgerPath, fixturePath, addresses, yardUrl });
  if (addresses?.controller) {
    await service.resyncClock().catch((err) => console.warn('[desk] 时钟校准失败（不影响启动）：', err.message));
  }
  const server = createDeskServer(service);
  await new Promise((resolve) => server.listen(args.port, '127.0.0.1', resolve));
  const actualPort = server.address().port;
  process.stdout.write(`DESK_READY ${JSON.stringify({ port: actualPort, url: `http://127.0.0.1:${actualPort}`, ledger: ledgerPath, bench: addresses ? { controller: addresses.controller, devices: Object.keys(addresses.devices ?? {}) } : null, yardUrl })}\n`);
  console.log(`值班台已启动：http://127.0.0.1:${actualPort} （Ctrl+C 停止）`);

  const shutdown = async () => {
    try { server.close(); } catch { /* */ }
    await service.close().catch(() => {});
    if (benchProc) await benchProc.stop().catch(() => {});
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => { console.error('[desk] 启动失败：', err); process.exit(1); });
}
