#!/usr/bin/env node
// 验收脚本：以真实子进程分别启动 终端台架 / 外院端 / 值班台，走 HTTP 与真实端口完成
// 任务规定的完整路径：A 保组合、B 先独立+补办+停机重接、C 新楼层端+资料外新告知。
// 运行：npm run verify  （退出码 0 表示全部检查通过）
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ControllerLink } from '../src/wire-client.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RUNTIME = join(ROOT, '.runtime', 'verify');
await rm(RUNTIME, { recursive: true, force: true });
await mkdir(RUNTIME, { recursive: true });

let failures = 0;
const checks = [];
function check(name, cond, detail = '') {
  checks.push({ name, ok: !!cond, detail });
  if (cond) console.log(`  PASS  ${name}${detail ? `  (${detail})` : ''}`);
  else { failures += 1; console.error(`  FAIL  ${name}${detail ? `  — ${detail}` : ''}`); }
}

function spawnNode(args, label) {
  const child = spawn(process.execPath, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
  let buf = '';
  const handlers = [];
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) for (const h of handlers) h(line);
    }
  });
  child.stderr.on('data', (chunk) => {
    const text = chunk.toString('utf8').trim();
    if (text) console.error(`  [${label} stderr] ${text.slice(0, 500)}`);
  });
  child.on('exit', (code, signal) => {
    console.log(`  [${label}] 进程退出 code=${code} signal=${signal}`);
  });
  return {
    child,
    onLine: (h) => handlers.push(h),
    stop: () => new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      const killer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 4000);
      child.once('exit', () => { clearTimeout(killer); resolve(); });
      child.kill('SIGTERM');
    }),
  };
}

function waitLine(proc, predicate, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('等待就绪行超时')), timeoutMs);
    proc.onLine((line) => {
      try { if (predicate(line)) { clearTimeout(timer); resolve(line); } } catch { /* 继续等 */ }
    });
  });
}

async function startBench(fixtureArg, label) {
  const proc = spawnNode(['tools/fixture.mjs', fixtureArg], label);
  const line = await waitLine(proc, (l) => {
    try { const j = JSON.parse(l); return j && j.controller && j.devices; } catch { return false; }
  });
  const addresses = JSON.parse(line);
  return { proc, addresses };
}

async function startYard({ stateFile, dir, label }) {
  const proc = spawnNode(['src/yard-server.mjs', '--port', '0', '--data-dir', dir, '--bench-state', stateFile], label);
  const line = await waitLine(proc, (l) => l.startsWith('YARD_READY '));
  const info = JSON.parse(line.slice('YARD_READY '.length));
  return { proc, ...info };
}

async function startDesk({ ledger, fixture, stateFile, yardUrl, label }) {
  const args = ['src/desk-server.mjs', '--port', '0', '--ledger', ledger, '--fixture', fixture, '--bench-state', stateFile];
  if (yardUrl) args.push('--yard-url', yardUrl);
  const proc = spawnNode(args, label);
  const line = await waitLine(proc, (l) => l.startsWith('DESK_READY '));
  const info = JSON.parse(line.slice('DESK_READY '.length));
  return { proc, ...info };
}

async function api(base, method, path, body) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  if (!res.ok) throw new Error(`${method} ${path} → HTTP ${res.status}: ${text.slice(0, 400)}`);
  return json;
}
const get = (base, path) => api(base, 'GET', path);
const post = (base, path, body) => api(base, 'POST', path, body ?? {});
// /api/state 的集合以数组序列化，这里归一化成按 id/key 索引的映射。
const maps = (s) => ({
  sheets: Object.fromEntries((s.sheets ?? []).map((x) => [x.id, x])),
  groupings: Object.fromEntries((s.groupings ?? []).map((x) => [x.id, x])),
  notices: Object.fromEntries((s.notices ?? []).map((x) => [x.noticeId, x])),
  evidences: Object.fromEntries((s.evidences ?? []).map((x) => [x.key, x])),
  dispatches: (s.dispatches ?? []),
  makeup: Object.fromEntries((s.makeupRequests ?? []).map((x) => [x.id, x])),
});

const stack = [];
async function section(name, fn) {
  console.log(`\n===== ${name} =====`);
  try { await fn(); }
  catch (err) { failures += 1; console.error(`  FAIL  章节异常：${err.stack || err.message}`); }
}

// ---------------------------------------------------------------- 场景 A
await section('A · 保住联合组合回执（真实子进程：台架+外院端+值班台）', async () => {
  const dir = await mkdtemp(join(RUNTIME, 'A-'));
  const stateFile = join(dir, 'bench.addresses.json');
  const bench = await startBench('fixtures/session.json', 'bench-A');
  stack.push(bench.proc);
  await writeFile(stateFile, JSON.stringify(bench.addresses));
  const yard = await startYard({ stateFile, dir: join(dir, 'yard'), label: 'yard-A' });
  stack.push(yard.proc);
  const desk = await startDesk({ ledger: join(dir, 'desk.json'), fixture: 'fixtures/session.json', stateFile, yardUrl: yard.url, label: 'desk-A' });
  stack.push(desk.proc);
  const base = desk.url;

  await post(base, '/api/clock/advance', { to: 35 });
  const plan = await post(base, '/api/read-plans', { periodId: 'r8', strategy: 'combined' });
  check('A 计划含 3 个读取目标（槽2/槽3/岗位custody）', plan.targets.length === 3, plan.targets.map((t) => t.key).join(','));
  const exec = await post(base, `/api/read-plans/${plan.id}/execute`, {});
  check('A 三次真实 read-slot 全部核实', exec.status === 'done' && exec.results.every((r) => r.outcome === 'verified'),
    exec.results.map((r) => `${r.key}:${r.outcome}`).join('; '));
  const ho = await post(base, '/api/handover', { periodId: 'r8', fromWorker: 'old-head', toWorker: '安全办接班甲' });
  check('A 交班单明确列出 wing3 已收到完整提示', JSON.stringify(ho.sheet.summary.jointComplete) === JSON.stringify(['wing3']));
  const w3 = ho.sheet.rows.find((r) => r.groupId === 'wing3');
  check('A 组合证据=两个连续位置+岗位实接(B)', w3.provenance.length === 3 && w3.custody?.worker === 'B' &&
    w3.deviceSlots.map((d) => `${d.deviceId}:${d.slot}`).sort().join(',') === 'outside:2,outside:3,shift:custody');
  check('A 另外三位只剩已发状态', ['wing5', 'yard', 'repair'].every((g) => ho.sheet.rows.find((r) => r.groupId === g).status === 'issued'));

  await post(base, '/api/clock/advance', { to: 42 }); // 越过 readBy=41
  const yc = await post(yard.url, '/api/confirm', { group: 'wing5', channel: 'paper', noticeIds: ['n5'], at: 42 });
  check('A 外院端真实登记纸卡并注入台架', yc.entry?.seq === 1 && !!yc.injection && yc.injectError == null, `inject index=${yc.injection?.index}`);
  const sync = await post(base, '/api/yard/sync', {});
  check('A 迟来 wing5 进入复核而非改写结论', sync.late.length === 1 && sync.confirmed.length === 0);
  const view = await get(base, '/api/sheet?period=r8');
  check('A 交班单附记迟来复核（实际时刻 42）', view.lateReviews[0]?.eventAt === 42 && view.markdown.includes('迟来确认复核'));
  check('A 锁定快照 wing5 仍为 issued', view.sheet.rows.find((r) => r.groupId === 'wing5').status === 'issued');
  console.log('  --- A 交班单摘要 ---');
  for (const line of view.markdown.split('\n').filter((l) => l.startsWith('|') || l.startsWith('- **'))) console.log('  ' + line.slice(0, 220));
});

// ---------------------------------------------------------------- 场景 B
await section('B · 先搬独立回执 → 同一补办请求 → 值班台停机/重接 → 新确认', async () => {
  const dir = await mkdtemp(join(RUNTIME, 'B-'));
  const stateFile = join(dir, 'bench.addresses.json');
  const bench = await startBench('fixtures/session.json', 'bench-B');
  stack.push(bench.proc);
  await writeFile(stateFile, JSON.stringify(bench.addresses));
  const yard = await startYard({ stateFile, dir: join(dir, 'yard'), label: 'yard-B' });
  stack.push(yard.proc);
  let desk = await startDesk({ ledger: join(dir, 'desk.json'), fixture: 'fixtures/session.json', stateFile, yardUrl: yard.url, label: 'desk-B' });
  stack.push(desk.proc);
  let base = desk.url;

  await post(base, '/api/clock/advance', { to: 35 });
  const plan = await post(base, '/api/read-plans', { periodId: 'r8', strategy: 'simple' });
  const exec = await post(base, `/api/read-plans/${plan.id}/execute`, {});
  check('B 三条独立回执（passes:4/floor:5/proof:6）全部核实', exec.status === 'done' &&
    exec.results.every((r) => r.outcome === 'verified'), exec.results.map((r) => `${r.key}:${r.outcome}`).join('; '));
  const ho = await post(base, '/api/handover', { periodId: 'r8', fromWorker: 'old-head', toWorker: '安全办接班乙' });
  check('B 三个小组各自取得可靠确认', JSON.stringify(ho.sheet.summary.confirmed.sort()) === JSON.stringify(['repair', 'wing5', 'yard']));
  const w3 = ho.sheet.rows.find((r) => r.groupId === 'wing3');
  check('B 组合组 wing3 无半份证据、保持已发', w3.status === 'issued' && w3.evidenceKeys.length === 0);
  const mk = await post(base, '/api/makeup', { periodId: 'r8' });
  check('B 从待交班单只生成一个补办请求、对象仅 wing3', mk.id === 'MK-001' && mk.targets.length === 1 && mk.targets[0].groupId === 'wing3', mk.id);

  // —— 值班台停机：台账已落盘；台架与外院端继续运行并收前一轮新确认 ——
  await desk.proc.stop();
  stack.splice(stack.indexOf(desk.proc), 1);
  console.log('  值班台进程已停止，模拟值班室停机…');
  const ctl = new ControllerLink({ port: bench.addresses.controller });
  await ctl.connect();
  await ctl.advance(42);
  ctl.close();
  const late = await post(yard.url, '/api/confirm', { group: 'wing3', channel: 'paper', noticeIds: ['n2-a'], at: 42, epoch: 6 });
  check('B 停机期间外院端收到 r8 前一轮 wing3/n2-a 迟来确认并持久化', late.entry?.seq === 1 && !!late.injection);

  // —— 值班台用同一台账重新接回（新进程、新端口）——
  desk = await startDesk({ ledger: join(dir, 'desk.json'), fixture: 'fixtures/session.json', stateFile, yardUrl: yard.url, label: 'desk-B-restart' });
  stack.push(desk.proc);
  base = desk.url;
  const health = await get(base, '/api/health');
  check('B 值班台重接成功且时钟校准到 42', health.ok && health.clock === 42, `clock=${health.clock}`);
  const stateAfterRestart = await get(base, '/api/state');
  const mRestart = maps(stateAfterRestart);
  check('B 重启后交班单与 MK-001 待交请求仍在', Object.keys(mRestart.sheets).length > 0 && !!mRestart.makeup['MK-001']);
  const syncLate = await post(base, '/api/yard/sync', {});
  check('B 重接后同步到停机期间的迟来确认', syncLate.late.length === 1 && syncLate.late[0].includes('LR-'), JSON.stringify(syncLate));
  const viewLate = await get(base, '/api/sheet?period=r8');
  check('B 迟来半份不改变 r8 wing3 原结论', viewLate.sheet.rows.find((r) => r.groupId === 'wing3').status === 'issued' &&
    viewLate.lateReviews[0].noticeId === 'n2-a' && viewLate.lateReviews[0].eventAt === 42);

  // —— 从同一个 MK-001 派发 r9 补办（新分组），外院产生全新确认后回读 ——
  await post(base, '/api/clock/advance', { to: 50 });
  const dispatched = await post(base, '/api/makeup/MK-001/dispatch', {});
  check('B 补办已实发：请求进入 dispatched 且带派发记录', dispatched.status === 'dispatched' && dispatched.dispatchIds.length === 1);
  const stateDisp = await get(base, '/api/state');
  const mDisp = maps(stateDisp);
  const makeupDispatch = mDisp.dispatches.find((d) => d.noticeId === 'n9-wing3-makeup');
  check('B 补办命令经控制端 commands 交叉核实到达 outside（boot=3）', makeupDispatch?.verifiedCommands === true && makeupDispatch?.deviceId === 'outside',
    makeupDispatch?.commandId);
  check('B r9 使用与 r8 不同的冻结分组', mDisp.groupings['g-r9-wing3-v2']?.version === 2 &&
    JSON.stringify(mDisp.groupings['g-r9-wing3-v2'].members) !== JSON.stringify(mDisp.groupings['g-r8-wing3-v1'].members));

  const mkConfirm = await post(yard.url, '/api/confirm', { group: 'wing3', channel: 'button', noticeIds: ['n9-wing3-makeup'], at: 50, slot: 7, epoch: 6 });
  check('B 补办产生一次全新确认事件（yard seq=2，终端注入 index 递增）', mkConfirm.entry?.seq === 2 && mkConfirm.injection?.index != null);
  const syncMk = await post(base, '/api/yard/sync', {});
  check('B 应用回读补办确认并入账', syncMk.confirmed.length === 1);
  const stateConf = await get(base, '/api/state');
  const mkAfter = maps(stateConf).makeup['MK-001'];
  check('B 同一补办请求全部目标 confirmed，下一班可继续', mkAfter?.status === 'confirmed' && mkAfter.targets[0].status === 'confirmed', mkAfter?.status);
  const syncAgain = await post(base, '/api/yard/sync', {});
  check('B 重复同步不产生重复确认（历史回放不算当前人群已收）', syncAgain.duplicate.length === 0 && syncAgain.confirmed.length === 0);

  // 两个现场可独立发送此前不冲突的内容：楼层端另发一条，不在 MK-001 收件名单内
  await post(base, '/api/groupings', { periodId: 'r9', groupId: 'patrol-f', version: 1, members: ['楼层巡更员'], scope: '楼层端独立巡查内容' });
  await post(base, '/api/notices', { periodId: 'r9', noticeId: 'n9-floor-patrol', groupId: 'patrol-f', groupingId: 'g-r9-patrol-f-v1', deviceId: 'floor' });
  const extra = await post(base, '/api/dispatch', { noticeId: 'n9-floor-patrol' });
  check('B 楼层端独立内容实发且与补办请求对象不混同', extra.dispatch.verifiedCommands === true && extra.dispatch.commandBoot === 2);
  const commands = await get(base, '/api/bench/commands');
  const cmdIds = new Set(commands.commands.map((c) => c.request?.id));
  check('B commands 中补办与楼层独立发送是两条不同新请求', cmdIds.has(makeupDispatch.commandId) && cmdIds.has(extra.dispatch.commandId));
});

// ---------------------------------------------------------------- 场景 C
await section('C · 新楼层端 + 一轮不存在于资料中的告知（完整路径）', async () => {
  const dir = await mkdtemp(join(RUNTIME, 'C-'));
  const newFixture = {
    parameters: { slots: { available: 8, readBy: 500, overwrittenAt: 510 }, intake: { at: 42, repeatBy: 63 } },
    devices: [{ id: 'floor-new', mode: 'binary', boot: 11, history: 8, receipts: 3 }],
    events: [],
  };
  const fixturePath = join(dir, 'new-floor-session.json');
  await writeFile(fixturePath, JSON.stringify(newFixture, null, 2));
  const original = await readFileSafe(join(ROOT, 'fixtures', 'session.json'));
  check('C 新终端/新告知编号确不在原始资料中', !original.includes('floor-new') && !original.includes('n9-unknown'));

  const bench = await startBench(fixturePath, 'bench-C-new-floor');
  stack.push(bench.proc);
  const stateFile = join(dir, 'bench.addresses.json');
  await writeFile(stateFile, JSON.stringify(bench.addresses));
  const desk = await startDesk({ ledger: join(dir, 'desk-c.json'), fixture: fixturePath, stateFile, label: 'desk-C' });
  stack.push(desk.proc);
  const base = desk.url;

  await post(base, '/api/rounds', { id: 'r-new', mode: 'live', timelinessDeadline: 500 });
  await post(base, '/api/groupings', { periodId: 'r-new', groupId: 'night9', version: 1, members: ['周新·新楼层端', '陈值·夜巡'], scope: '新楼层端资料外新轮次分组' });
  await post(base, '/api/notices', { periodId: 'r-new', noticeId: 'n9-unknown', groupId: 'night9', groupingId: 'g-r-new-night9-v1', deviceId: 'floor-new', slot: 1, generation: 11 });
  const launch = await post(base, '/api/dispatch', { noticeId: 'n9-unknown' });
  check('C 新楼层端真实收到资料外新告知（received + commands boot=11）',
    launch.dispatch.reply?.type === 'received' && launch.dispatch.verifiedCommands === true && launch.dispatch.commandBoot === 11,
    `reply=${launch.dispatch.reply?.type} boot=${launch.dispatch.commandBoot}`);

  await post(base, '/api/clock/advance', { to: 12 });
  const inj1 = await post(base, '/api/bench/inject', { device: 'floor-new', kind: 'ack', body: { panel: 'f-new', epoch: 11, slot: 1, group: 'night9', actual: true, noticeIds: ['n9-unknown'], at: 12 } });
  check('C 现场确认事件注入新楼层端（index=1）', inj1.index === 1);
  await post(base, '/api/bench/inject', { device: 'floor-new', kind: 'custody', body: { worker: 'C-new', zone: 'night9', epoch: 11, handoff: 'h9', accepted: true } });
  const plan1 = await post(base, '/api/read-plans', { periodId: 'r-new', strategy: 'custom', targets: [{ deviceId: 'floor-new', slot: 1 }] });
  const exec1 = await post(base, `/api/read-plans/${plan1.id}/execute`, {});
  check('C 经真实 read-slot 取得 n9-unknown 可靠确认', exec1.results[0].outcome === 'verified' &&
    exec1.results[0].evidenceKey === 'slot:floor-new:boot11:idx1');

  const hist = await post(base, '/api/device/read', { deviceId: 'floor-new', boot: 11, after: 0 });
  check('C 新建工位接任可回读同代次局部岗交接观察', hist.gap === false && hist.events.some((e) => e.kind === 'custody' && e.body.worker === 'C-new'),
    `events=${hist.events.length}`);
  const stale = await post(base, '/api/device/read', { deviceId: 'floor-new', boot: 10, after: 0 });
  check('C 跨代次读回判定 gap 且不解释旧口径', stale.gap === true && stale.events.length === 0 && stale.receipts.length === 0);

  // 再通知：新编号、实发、新确认事件
  await post(base, '/api/notices', { periodId: 'r-new', noticeId: 'n9-unknown-2', groupId: 'night9', groupingId: 'g-r-new-night9-v1', deviceId: 'floor-new', slot: 2 });
  const launch2 = await post(base, '/api/dispatch', { noticeId: 'n9-unknown-2' });
  await post(base, '/api/clock/advance', { to: 18 });
  const inj2 = await post(base, '/api/bench/inject', { device: 'floor-new', kind: 'ack', body: { panel: 'f-new', epoch: 11, slot: 2, group: 'night9', actual: true, noticeIds: ['n9-unknown-2'], at: 18 } });
  check('C 第二次通知产生全新确认事件（index=3，两条派发命令不同）', inj2.index === 3 && launch.dispatch.commandId !== launch2.dispatch.commandId);
  const plan2 = await post(base, '/api/read-plans', { periodId: 'r-new', strategy: 'custom', targets: [{ deviceId: 'floor-new', slot: 2 }] });
  await post(base, `/api/read-plans/${plan2.id}/execute`, {});

  // 重放同一历史槽：不新增证据
  const replayPlan = await post(base, '/api/read-plans', { periodId: 'r-new', strategy: 'custom', targets: [{ deviceId: 'floor-new', slot: 1 }] });
  await post(base, `/api/read-plans/${replayPlan.id}/execute`, {});
  const stateC = await get(base, '/api/state');
  const mC = maps(stateC);
  const rNewEvidences = stateC.evidences.filter((e) => e.periodId === 'r-new');
  check('C 重放旧槽不产生新证据（仍为 2 条，旧证据标 replayed）', rNewEvidences.length === 2 &&
    mC.evidences['slot:floor-new:boot11:idx1'].replayed === true, `count=${rNewEvidences.length}`);
  const viewC = await get(base, '/api/sheet?period=r-new');
  check('C 新轮交班单列出资料外告知 n9-unknown 且两组位置均 confirmed',
    viewC.markdown.includes('n9-unknown') && viewC.sheet.rows.every((r) => r.status === 'confirmed'));
  console.log('  --- C 交班单 ---');
  console.log(viewC.markdown.split('\n').filter((l) => l.startsWith('|') || l.startsWith('- **') || l.startsWith('#')).map((l) => '  ' + l.slice(0, 240)).join('\n'));
});

// ---------------------------------------------------------------- 收尾
for (const proc of stack) await proc.stop().catch(() => {});

console.log(`\n========================================`);
console.log(`VERIFY ${failures === 0 ? 'OK ✅' : 'FAILED ❌'}：${checks.length} 项检查，${failures} 项失败`);
console.log(`运行产物目录：${RUNTIME}（台账/收件箱/地址文件，已 gitignore）`);
process.exit(failures === 0 ? 0 : 1);

async function readFileSafe(path) {
  const { readFile } = await import('node:fs/promises');
  return readFile(path, 'utf8');
}
