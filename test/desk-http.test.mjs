import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createBench } from '../tools/fixture.mjs';
import { DrillService, REPO_ROOT } from '../src/service.mjs';
import { createDeskServer } from '../src/desk-server.mjs';
import { createYardServer, YardInbox } from '../src/yard-server.mjs';

const fixture = JSON.parse(await readFile(new URL('../fixtures/session.json', import.meta.url), 'utf8'));

async function listenEphemeral(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server.address().port;
}

async function post(base, path, body) {
  const res = await fetch(`${base}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}),
  });
  const json = await res.json().catch(() => null);
  assert.ok(res.ok, `${path} 失败 ${res.status}: ${JSON.stringify(json)}`);
  return json;
}

test('值班台 HTTP API 与外院端 HTTP 收件经真实端口闭环', async () => {
  const bench = await createBench(fixture);
  await mkdir(join(REPO_ROOT, '.runtime'), { recursive: true });
  const dir = await mkdtemp(join(REPO_ROOT, '.runtime', 'http-test-'));
  const inbox = new YardInbox(join(dir, 'yard'));
  await inbox.load();
  const yard = createYardServer({ inbox, addresses: bench.addresses, port: 0 });
  const yardPort = await listenEphemeral(yard);
  const yardUrl = `http://127.0.0.1:${yardPort}`;

  const svc = await DrillService.create({
    ledgerPath: join(dir, 'desk.json'), fixture, addresses: bench.addresses, yardUrl,
  });
  const desk = createDeskServer(svc);
  const deskPort = await listenEphemeral(desk);
  const base = `http://127.0.0.1:${deskPort}`;

  try {
    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.role, 'desk');
    assert.equal(health.yardUrl, yardUrl);

    const page = await (await fetch(`${base}/`)).text();
    assert.match(page, /值班台/);

    await post(base, '/api/clock/advance', { to: 35 });
    const plan = await post(base, '/api/read-plans', { periodId: 'r8', strategy: 'combined' });
    assert.equal(plan.targets.length, 3);
    const exec = await post(base, `/api/read-plans/${plan.id}/execute`, {});
    assert.equal(exec.status, 'done');
    assert.equal(exec.results.every((r) => r.outcome === 'verified'), true);

    const handover = await post(base, '/api/handover', { periodId: 'r8', fromWorker: '值班员甲', toWorker: '值班员乙' });
    assert.deepEqual(handover.sheet.summary.jointComplete, ['wing3']);
    assert.equal(handover.sheet.rows.find((r) => r.groupId === 'wing3').custody.worker, 'B');

    // 时钟越过 readBy；外院端收到一条 wing5 纸卡（同时注入台架 outside）
    await post(base, '/api/clock/advance', { to: 42 });
    const confirm = await post(yardUrl, '/api/confirm', {
      group: 'wing5', channel: 'paper', noticeIds: ['n5'], at: 42,
    });
    assert.equal(confirm.entry.seq, 1);
    assert.ok(confirm.injection && confirm.injection.index >= 1);

    const sync = await post(base, '/api/yard/sync', {});
    assert.equal(sync.late.length, 1);
    assert.deepEqual(sync.confirmed, []);

    const sheetView = await (await fetch(`${base}/api/sheet?period=r8`)).json();
    assert.match(sheetView.markdown, /迟来确认复核/);
    assert.equal(sheetView.lateReviews[0].eventAt, 42);
    // 锁定快照不被迟来件改写
    assert.equal(sheetView.sheet.rows.find((r) => r.groupId === 'wing5').status, 'issued');

    const inboxResp = await (await fetch(`${yardUrl}/api/inbox?since=0`)).json();
    assert.equal(inboxResp.entries.length, 1);

    // 错误路径：未知期次 404
    const missing = await fetch(`${base}/api/sheet?period=nope`);
    assert.equal(missing.status, 404);
  } finally {
    desk.closeAllConnections?.();
    yard.closeAllConnections?.();
    await new Promise((r) => desk.close(r));
    await new Promise((r) => yard.close(r));
    await svc.close().catch(() => {});
    await bench.close();
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});
