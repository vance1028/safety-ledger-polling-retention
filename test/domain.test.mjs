import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  buildScenarioSpec, createInitialState, classifySlotTarget, buildSheet,
  correlateYardEntry, deriveMakeupTargets, sheetMarkdown,
} from '../src/model.mjs';

const fixture = JSON.parse(await readFile(new URL('../fixtures/session.json', import.meta.url), 'utf8'));
const spec = buildScenarioSpec(fixture, {});

test('材料解析：读窗目录准确映射槽位→设备→预期告知', () => {
  assert.equal(spec.policy.quota, 3);
  assert.equal(spec.policy.readBy, 41);
  assert.equal(spec.policy.overwriteAt, 44);
  const t = (key) => spec.period.catalog.targets.find((x) => x.key === key);
  assert.equal(t('target:outside:2').noticeId, 'n2-a');
  assert.equal(t('target:outside:3').noticeId, 'n2-b');
  assert.equal(t('target:passes:4').groupId, 'wing5');
  assert.equal(t('target:floor:5').noticeId, 'y3');
  assert.equal(t('target:proof:6').groupId, 'repair');
  const custody = t('target:shift:custody');
  assert.equal(custody.kind, 'custody-proof');
  assert.equal(custody.worker, 'B');
  assert.equal(custody.zone, 'wing3');
  assert.deepEqual(spec.period.catalog.presets.combined, [
    'target:outside:2', 'target:outside:3', 'target:shift:custody',
  ]);
  assert.deepEqual(spec.period.catalog.presets.simple, [
    'target:passes:4', 'target:floor:5', 'target:proof:6',
  ]);
  // 已了结的 wing1/old-head/c1 只能作为 priorClosed，不得进入当期目录
  assert.equal(spec.period.priorClosed.released.group, 'wing1');
  assert.ok(!spec.period.catalog.groups.some((g) => g.groupId === 'wing1'));
});

test('核验规则：槽位回应必须匹配位置/群组/告知/actual', () => {
  const target = spec.period.catalog.targets.find((x) => x.key === 'target:outside:2');
  const goodEvent = {
    device: 'outside', at: 11, boot: 3, index: 1, kind: 'ack',
    body: { panel: 'o1', epoch: 6, slot: 2, group: 'wing3', actual: true, noticeIds: ['n2-a'], at: 11 },
  };
  assert.equal(classifySlotTarget(target, { type: 'slot', id: 'x', event: goodEvent }).outcome, 'verified');
  assert.equal(classifySlotTarget(target, { type: 'slot-unavailable', id: 'x' }).outcome, 'unavailable');
  assert.equal(classifySlotTarget(target, { type: 'slot', id: 'x', event: null }).outcome, 'empty');
  const wrongGroup = { ...goodEvent, body: { ...goodEvent.body, group: 'wing5' } };
  assert.equal(classifySlotTarget(target, { type: 'slot', event: wrongGroup }).outcome, 'bad');
  const wrongNotice = { ...goodEvent, body: { ...goodEvent.body, noticeIds: ['n2-b'] } };
  assert.equal(classifySlotTarget(target, { type: 'slot', event: wrongNotice }).outcome, 'bad');
  const notActual = { ...goodEvent, body: { ...goodEvent.body, actual: false } };
  assert.equal(classifySlotTarget(target, { type: 'slot', event: notActual }).outcome, 'bad');

  const custodyTarget = spec.period.catalog.targets.find((x) => x.key === 'target:shift:custody');
  const custodyB = { device: 'shift', at: 35, boot: 5, index: 2, kind: 'custody', body: { worker: 'B', zone: 'wing3', epoch: 6, handoff: 'w5', accepted: true } };
  assert.equal(classifySlotTarget(custodyTarget, { type: 'slot', event: custodyB }).outcome, 'verified');
  const custodyA = { ...custodyB, body: { ...custodyB.body, worker: 'A' } };
  assert.equal(classifySlotTarget(custodyTarget, { type: 'slot', event: custodyA }).outcome, 'bad');
});

function stateWithR8() {
  const state = createInitialState();
  state.clock = 35;
  state.policy = spec.policy;
  state.periods.r8 = {
    id: 'r8', building: '7', mode: 'material', status: 'active',
    timelinessDeadline: 41, overwriteAt: 44,
    window: { quota: 3, used: 3, readBy: 41, status: 'exhausted' },
    catalog: structuredClone(spec.period.catalog),
  };
  for (const g of spec.period.groupingSeeds) state.groupings[g.id] = structuredClone(g);
  return state;
}

function addEvidence(state, e) {
  state.evidences[e.key] = { id: `EV-${Object.keys(state.evidences).length + 1}`, capturedAtClock: 35, capturedAtWall: 'w', ...e };
}

test('交班单判定：联合组三要素齐备才 complete；半份只能 partial；received 不算确认', () => {
  // 只有 n2-a 一个槽 + 无岗位 → partial
  let state = stateWithR8();
  addEvidence(state, {
    key: 'slot:outside:boot3:idx1', periodId: 'r8', targetKey: 'target:outside:2', kind: 'ack',
    source: 'read-slot', deviceId: 'outside', slot: 2, boot: 3, body: { actual: true, group: 'wing3', noticeIds: ['n2-a'], at: 11 },
    noticeId: 'n2-a', groupId: 'wing3', eventAt: 11,
  });
  let sheet = buildSheet(state, 'r8', { lock: true, clock: 35 });
  let w3 = sheet.rows.find((r) => r.groupId === 'wing3');
  assert.equal(w3.status, 'partial');
  assert.equal(w3.componentStatus['n2-a'], true);
  assert.equal(w3.componentStatus['n2-b'], false);

  // 补齐 n2-b 但缺岗位 → 仍 partial
  addEvidence(state, {
    key: 'slot:outside:boot3:idx4', periodId: 'r8', targetKey: 'target:outside:3', kind: 'ack',
    source: 'read-slot', deviceId: 'outside', slot: 3, boot: 3, body: { actual: true, group: 'wing3', noticeIds: ['n2-b'], at: 32 },
    noticeId: 'n2-b', groupId: 'wing3', eventAt: 32,
  });
  sheet = buildSheet(state, 'r8', { lock: true, clock: 35 });
  w3 = sheet.rows.find((r) => r.groupId === 'wing3');
  assert.equal(w3.status, 'partial');

  // 岗位实接到位 → joint-complete
  addEvidence(state, {
    key: 'slot:shift:boot5:idx2', periodId: 'r8', targetKey: 'target:shift:custody', kind: 'custody',
    source: 'read-slot', deviceId: 'shift', slot: 'custody', boot: 5,
    body: { worker: 'B', zone: 'wing3', epoch: 6, handoff: 'w5', accepted: true, at: 35 },
    groupId: 'wing3', eventAt: 35,
  });
  sheet = buildSheet(state, 'r8', { lock: true, clock: 35 });
  w3 = sheet.rows.find((r) => r.groupId === 'wing3');
  assert.equal(w3.status, 'joint-complete');
  assert.deepEqual(sheet.summary.jointComplete, ['wing3']);

  // 一条 received 式记录不能满足任何告知
  const state2 = stateWithR8();
  addEvidence(state2, {
    key: 'recv:floor:1', periodId: 'r8', targetKey: 'target:floor:5', kind: 'received',
    source: 'command-receipt', deviceId: 'floor', slot: 5, boot: 2,
    body: { type: 'received', at: 8 }, noticeId: 'y3', groupId: 'yard', eventAt: 8,
  });
  const sheet2 = buildSheet(state2, 'r8', { lock: true, clock: 35 });
  assert.equal(sheet2.rows.find((r) => r.groupId === 'yard').status, 'issued');
});

test('迟来关联：锁定交班单后的补来件判 late；新轮次进行中确认判 confirm', () => {
  const state = stateWithR8();
  const sheet = buildSheet(state, 'r8', { lock: true, clock: 35, fromWorker: 'old-head', toWorker: 'new' });
  state.sheets['SHEET-r8'] = sheet;
  state.notices.n5 = { noticeId: 'n5', periodId: 'r8', groupId: 'wing5', groupingId: 'g-r8-wing5-v1' };
  const lateEntry = { seq: 1, id: 'YIN-1', body: { group: 'wing5', actual: true, noticeIds: ['n5'], at: 42 } };
  const corrLate = correlateYardEntry(state, lateEntry);
  assert.equal(corrLate.matched, true);
  assert.equal(corrLate.action, 'late');

  // 新轮次 r9 的补办告知，未锁定、时刻在 repeatBy 内
  state.periods.r9 = { id: 'r9', building: '7', mode: 'live', status: 'active', timelinessDeadline: 63, window: { quota: 3, used: 0 }, catalog: { groups: [], targets: [] } };
  state.notices['n9-wing3-makeup'] = { noticeId: 'n9-wing3-makeup', periodId: 'r9', groupId: 'wing3', groupingId: 'g-r9-wing3-v2' };
  const freshEntry = { seq: 2, id: 'YIN-2', body: { group: 'wing3', actual: true, noticeIds: ['n9-wing3-makeup'], at: 50 } };
  assert.equal(correlateYardEntry(state, freshEntry).action, 'confirm');

  // 无法对应任何告知的来件
  assert.equal(correlateYardEntry(state, { body: { noticeIds: ['ghost'] } }).matched, false);
});

test('补办推导只含未证实群组；Markdown 交班单包含关键边界', () => {
  const state = stateWithR8();
  addEvidence(state, {
    key: 'slot:passes:boot4:idx3', periodId: 'r8', targetKey: 'target:passes:4', kind: 'ack',
    source: 'read-slot', deviceId: 'passes', slot: 4, boot: 4,
    body: { actual: true, group: 'wing5', noticeIds: ['n5'], at: 17 }, noticeId: 'n5', groupId: 'wing5', eventAt: 17,
  });
  const sheet = buildSheet(state, 'r8', { lock: true, clock: 35 });
  const targets = deriveMakeupTargets(sheet);
  assert.deepEqual(targets.map((t) => t.groupId), ['wing3', 'yard', 'repair']);
  const md = sheetMarkdown({ sheet, lateReviews: [], makeupRequests: [] });
  assert.match(md, /交班单/);
  assert.match(md, /n2-a=缺/);
  assert.match(md, /received/);
  assert.match(md, /旧回执不跨期、不跨分组版本解释/);
});
