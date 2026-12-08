import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createBench } from '../tools/fixture.mjs';
import { DrillService, REPO_ROOT } from '../src/service.mjs';

const fixture = JSON.parse(await readFile(new URL('../fixtures/session.json', import.meta.url), 'utf8'));

test('读窗时间边界：clock=readBy 仍可读，超过 readBy 一律 slot-unavailable', async () => {
  const bench = await createBench(fixture);
  await mkdir(join(REPO_ROOT, '.runtime'), { recursive: true });
  const dir = await mkdtemp(join(REPO_ROOT, '.runtime', 'window-test-'));
  const svc = await DrillService.create({
    ledgerPath: join(dir, 'ledger.json'), fixture, addresses: bench.addresses, seedMaterial: false,
  });
  try {
    await svc.advanceClock(41); // 边界值：台架判定是 sceneTime > readBy(41)
    const atDeadline = await svc.rawReadSlot('outside', 2);
    assert.equal(atDeadline.type, 'slot');
    assert.ok(atDeadline.event, 'readBy 当刻仍应读到槽 2 的 n2-a');
    assert.equal(atDeadline.event.body.noticeIds[0], 'n2-a');

    await svc.advanceClock(42); // 越过截止（与 intput.at=42 的迟来起点一致）
    const afterDeadline = await svc.rawReadSlot('outside', 3);
    assert.equal(afterDeadline.type, 'slot-unavailable', '超过 readBy 后有限槽位不再可读');

    // 配额独立于时间：未用满 3 次也一样被时间门拦住
    const another = await svc.rawReadSlot('passes', 4);
    assert.equal(another.type, 'slot-unavailable');
  } finally {
    await svc.close().catch(() => {});
    await bench.close();
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('联合组缺岗位凭据时即使两个槽都读到也不判完整（服务层合取）', async () => {
  const bench = await createBench(fixture);
  await mkdir(join(REPO_ROOT, '.runtime'), { recursive: true });
  const dir = await mkdtemp(join(REPO_ROOT, '.runtime', 'window-test2-'));
  const svc = await DrillService.create({
    ledgerPath: join(dir, 'ledger.json'), fixture, addresses: bench.addresses,
  });
  try {
    await svc.advanceClock(32); // n2-a@11、n2-b@32 已在缓存；custody B@35 尚未回放
    const plan = await svc.createReadPlan({ periodId: 'r8', strategy: 'custom', targets: [
      { deviceId: 'outside', slot: 2 }, { deviceId: 'outside', slot: 3 },
    ] });
    const exec = await svc.executePlan({ planId: plan.id });
    assert.equal(exec.results.every((r) => r.outcome === 'verified'), true);
    const sheet = svc.sheetView('r8').sheet;
    const w3 = sheet.rows.find((r) => r.groupId === 'wing3');
    assert.equal(w3.status, 'partial');
    assert.equal(w3.custody, null);
  } finally {
    await svc.close().catch(() => {});
    await bench.close();
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});
