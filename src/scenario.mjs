// 端到端叙事编排：在真实台架端口上重演任务规定的完整路径。
// 被 `src/cli.mjs demo`、`test/scenario.test.mjs` 共用；scripts/verify.mjs 另走真实子进程 HTTP 拓扑。
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { createBench } from '../tools/fixture.mjs';
import { DrillService, REPO_ROOT, DEFAULT_FIXTURE } from './service.mjs';
import { DeviceLink, ControllerLink } from './wire-client.mjs';

export class ScenarioFailure extends Error {}

export async function runDemo({ verbose = true, keep = false } = {}) {
  const fixture = JSON.parse(await readFile(DEFAULT_FIXTURE, 'utf8'));
  const checks = [];
  const check = (name, cond, detail = '') => {
    checks.push({ name, ok: !!cond, detail: String(detail) });
    if (verbose) console.log(`${cond ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`);
    if (!cond) throw new ScenarioFailure(`${name}${detail ? `：${detail}` : ''}`);
  };
  const runtimeRoot = join(REPO_ROOT, '.runtime');
  await mkdir(runtimeRoot, { recursive: true });
  const dirA = await mkdtemp(join(runtimeRoot, 'demo-a-'));
  const dirB = await mkdtemp(join(runtimeRoot, 'demo-b-'));
  const dirC = await mkdtemp(join(runtimeRoot, 'demo-c-'));
  const benches = [];
  let svcA = null;
  let svcB = null;
  let svcB2 = null;
  let svcC = null;
  try {
    // ============ 分支 A：保住联合组合回执 ============
    const benchA = await createBench(fixture);
    benches.push(benchA);
    svcA = await DrillService.create({ ledgerPath: join(dirA, 'ledger.json'), fixture, addresses: benchA.addresses });
    await svcA.advanceClock(35);
    const planA = await svcA.createReadPlan({ periodId: 'r8', strategy: 'combined' });
    const execA = await svcA.executePlan({ planId: planA.id });
    check('A 组合方案 3 个读取全部核实', execA.results.every((r) => r.outcome === 'verified'),
      execA.results.map((r) => `${r.key}=${r.outcome}`).join(', '));
    const handA = await svcA.handover({ periodId: 'r8', fromWorker: 'old-head', toWorker: '值班员·接班A' });
    const sheetA = handA.sheet;
    check('A 交班单认定 wing3 联合完整', sheetA.summary.jointComplete.includes('wing3'), JSON.stringify(sheetA.summary));
    check('A 三条独立组保持已发（未读）', sheetA.summary.issued.sort().join(',') === 'repair,wing5,yard', JSON.stringify(sheetA.summary.issued));
    const wing3RowA = sheetA.rows.find((r) => r.groupId === 'wing3');
    check('A wing3 证据含两槽+岗位共 3 条', wing3RowA.provenance.length === 3, `${wing3RowA.provenance.length} 条`);
    check('A 岗位实接为 worker B / zone wing3', wing3RowA.custody?.worker === 'B' && wing3RowA.custody?.group === 'wing3');
    check('A 旧材料 wing1/c1 未混入当期', !JSON.stringify(sheetA).includes('"wing1"') || sheetA.rows.every((r) => r.groupId !== 'wing1'));
    // 时钟越过 readBy 后，迟到的 wing5 纸卡只能作迟来复核
    await svcA.advanceClock(42);
    await svcA.ingestYardEntries([{
      seq: 1, id: 'YIN-A-LATE-1', receivedAtWall: new Date().toISOString(),
      body: { panel: 'yard-wing5', epoch: 3, slot: 9, group: 'wing5', actual: true, noticeIds: ['n5'], at: 42, channel: 'paper' },
    }]);
    const viewA = svcA.sheetView('r8');
    check('A 迟来 wing5 已写复核记录（实际时刻 42）', viewA.lateReviews.length === 1 && viewA.lateReviews[0].eventAt === 42);
    const frozenWing5 = viewA.sheet.rows.find((r) => r.groupId === 'wing5');
    check('A 锁定交班单中 wing5 原结论仍为 issued', frozenWing5.status === 'issued', frozenWing5.status);

    // ============ 分支 B：先搬三条独立回执 → 补办 → 停机重接 ============
    const benchB = await createBench(fixture);
    benches.push(benchB);
    const ledgerBPath = join(dirB, 'ledger.json');
    svcB = await DrillService.create({ ledgerPath: ledgerBPath, fixture, addresses: benchB.addresses });
    await svcB.advanceClock(35);
    const planB = await svcB.createReadPlan({ periodId: 'r8', strategy: 'simple' });
    const execB = await svcB.executePlan({ planId: planB.id });
    check('B 独立方案 3 个读取全部核实', execB.results.every((r) => r.outcome === 'verified'),
      execB.results.map((r) => `${r.key}=${r.outcome}`).join(', '));
    const handB = await svcB.handover({ periodId: 'r8', fromWorker: 'old-head', toWorker: '值班员·接班B' });
    const sheetB = handB.sheet;
    check('B 三个独立组全部可靠确认', sheetB.summary.confirmed.sort().join(',') === 'repair,wing5,yard', JSON.stringify(sheetB.summary.confirmed));
    const expectProv = { wing5: { device: 'passes', slot: 4, at: 17 }, yard: { device: 'floor', slot: 5, at: 24 }, repair: { device: 'proof', slot: 6, at: 27 } };
    for (const [g, exp] of Object.entries(expectProv)) {
      const row = sheetB.rows.find((r) => r.groupId === g);
      const p = row.provenance[0];
      check(`B ${g} 证据对应 ${exp.device}:${exp.slot} 实际@${exp.at}`, p.deviceId === exp.device && p.slot === exp.slot && p.eventAt === exp.at,
        `${p.deviceId}:${p.slot}@${p.eventAt}`);
    }
    const wing3RowB = sheetB.rows.find((r) => r.groupId === 'wing3');
    check('B wing3 无任何当期槽位证据（仅已发）', wing3RowB.status === 'issued' && wing3RowB.evidenceKeys.length === 0);
    const mk = await svcB.createMakeupRequest({ periodId: 'r8' });
    check('B 只有一个待交班补办请求且对象仅 wing3', Object.keys(svcB.state.makeupRequests).length === 1 && mk.targets.length === 1 && mk.targets[0].groupId === 'wing3',
      mk.targets.map((t) => t.groupId).join(','));
    const mkId = mk.id;

    // —— 值班室停机：关掉值班台链路/进程语义；台架与外院收件仍在 ——
    await svcB.close();
    svcB = null;
    const ctlDown = new ControllerLink({ port: benchB.addresses.controller });
    await ctlDown.connect();
    await ctlDown.advance(42); // 停机期间现场时钟走到 readBy 之后
    ctlDown.close();
    // 停机期间外院端收到前一轮 r8 的新确认（wing3 组成 n2-a 的迟来纸卡），由外院持久化；
    // 值班台重启后用同一台账文件重新接回并同步。
    svcB2 = await DrillService.create({ ledgerPath: ledgerBPath, fixture, addresses: benchB.addresses });
    check('B 重启后台账恢复：交班单与补办请求仍在', !!svcB2.state.sheets[sheetB.id] && !!svcB2.state.makeupRequests[mkId]);
    await svcB2.advanceClock(42); // 重接后把台账时钟校准到停机期间台架已走到的 42
    const lateIngest = await svcB2.ingestYardEntries([{
      seq: 2, id: 'YIN-B-LATE-W3', receivedAtWall: new Date().toISOString(),
      body: { panel: 'o1', epoch: 6, slot: 2, group: 'wing3', actual: true, noticeIds: ['n2-a'], at: 42, channel: 'paper' },
    }]);
    check('B 停机期间的 wing3 迟来件入复核', lateIngest.late.length === 1);
    const viewBAfterLate = svcB2.sheetView('r8');
    const frozenWing3B = viewBAfterLate.sheet.rows.find((r) => r.groupId === 'wing3');
    check('B r8 wing3 原结论不被迟来半份回执改写（仍 issued，不判完整）', frozenWing3B.status === 'issued');
    check('B 迟来记录标明原锁定结论', viewBAfterLate.lateReviews[0]?.originalTimeliness === 'window-allocation-spent');

    // —— 重新接回后：从同一请求派发 r9 补办（新分组），实发并取得全新确认 ——
    await svcB2.advanceClock(50);
    const dispatched = await svcB2.dispatchMakeup({ requestId: mkId });
    const mkRec = svcB2.state.makeupRequests[mkId];
    check('B 补办在 r9 以 v2 新分组实发', !!svcB2.state.periods.r9 && svcB2.state.groupings['g-r9-wing3-v2']?.version === 2);
    check('B r9 wing3 新分组人员不同于 r8',
      JSON.stringify(svcB2.state.groupings['g-r8-wing3-v1'].members) !== JSON.stringify(svcB2.state.groupings['g-r9-wing3-v2'].members));
    check('B 补办派发真实到达设备（commands 交叉核实）', mkRec.dispatchIds.length === 1 &&
      svcB2.state.dispatches[mkRec.dispatchIds[0]].verifiedCommands === true,
      mkRec.dispatchIds.map((id) => svcB2.state.dispatches[id].commandId).join(','));
    const makeupCid = svcB2.state.dispatches[mkRec.dispatchIds[0]].commandId;

    const mkConfirm = await svcB2.ingestYardEntries([{
      seq: 3, id: 'YIN-B-MK-CONF', receivedAtWall: new Date().toISOString(),
      body: { panel: 'o1', epoch: 6, slot: 7, group: 'wing3', actual: true, noticeIds: ['n9-wing3-makeup'], at: 50, channel: 'button' },
    }]);
    check('B 补办新告知产生全新群组确认', mkConfirm.confirmed.length === 1);
    const mkAfter = svcB2.state.makeupRequests[mkId];
    check('B 回读后同一补办请求全部目标 confirmed，可继续下一班', mkAfter.status === 'confirmed' && mkAfter.targets[0].status === 'confirmed', mkAfter.status);
    const replay = await svcB2.ingestYardEntries([{
      seq: 3, id: 'YIN-B-MK-CONF', body: { group: 'wing3', actual: true, noticeIds: ['n9-wing3-makeup'], at: 50 },
    }]);
    check('B 历史/重复同步不产生新确认事件', replay.duplicate.length === 1 &&
      Object.values(svcB2.state.evidences).filter((e) => e.noticeId === 'n9-wing3-makeup').length === 1);

    // 两个现场可独立发送此前不冲突的内容（楼层端另发一条，不属于 wing3 补办请求）
    await svcB2.freezeGrouping({ periodId: 'r9', groupId: 'patrol-f', version: 1, members: ['楼层巡更员'], scope: '楼层端独立巡查内容' });
    await svcB2.addNotice({ periodId: 'r9', noticeId: 'n9-floor-patrol', groupId: 'patrol-f', groupingId: 'g-r9-patrol-f-v1', deviceId: 'floor', kind: 'standalone' });
    const extra = await svcB2.launchNotice({ noticeId: 'n9-floor-patrol' });
    check('B 楼层端独立内容实发且与补办请求互不混同', extra.dispatch.verifiedCommands === true &&
      !mkRec.targets.some((t) => t.newNoticeId === 'n9-floor-patrol'));

    // 旧楼层端只记编号与最后一次成功签发的本地代次（receipts 容量 1）
    const floorLink = new DeviceLink({ id: 'floor-check', mode: 'line', port: benchB.addresses.devices.floor.port });
    await floorLink.connect();
    await floorLink.request('ping-old-a', { id: 'OLD-CMD-A' });
    await floorLink.request('ping-old-b', { id: 'OLD-CMD-B' });
    const floorRead = await floorLink.readHistory();
    check('B 旧楼层端近期收件只留最后一个编号', floorRead.receipts.length === 1 && floorRead.receipts[0].id === 'OLD-CMD-B',
      floorRead.receipts.map((r) => r.id).join(','));
    floorLink.close();
    const cmds = await svcB2.controllerCommands();
    const cmdIds = new Set(cmds.commands.map((c) => c.request?.id));
    check('B 控制端 commands 可核对补办与独立发送均为新请求', cmdIds.has(makeupCid) && cmdIds.has(extra.dispatch.commandId) && cmdIds.has('OLD-CMD-B'));

    const viewB = svcB2.sheetView('r8');
    const viewB9 = svcB2.sheetView('r9');

    // ============ 分支 C：新楼层端 + 资料中不存在的新一轮告知 ============
    const customFixture = {
      parameters: { slots: { available: 8, readBy: 500, overwrittenAt: 510 }, intake: { at: 42, repeatBy: 63 } },
      devices: [{ id: 'floor-new', mode: 'binary', boot: 11, history: 8, receipts: 3 }],
      events: [],
    };
    check('C 新终端与新告知确实不在原始资料中',
      !fixture.devices.some((d) => d.id === 'floor-new') && !JSON.stringify(fixture).includes('n9-unknown'));
    const benchC = await createBench(customFixture);
    benches.push(benchC);
    svcC = await DrillService.create({ ledgerPath: join(dirC, 'ledger.json'), fixture: customFixture, addresses: benchC.addresses, seedMaterial: false });
    await svcC.createRound({ id: 'r-new', mode: 'live', timelinessDeadline: 500 });
    await svcC.freezeGrouping({ periodId: 'r-new', groupId: 'night9', version: 1, members: ['周新·新楼层端', '陈值·夜巡'], scope: '新楼层端夜巡组' });
    await svcC.addNotice({ periodId: 'r-new', noticeId: 'n9-unknown', groupId: 'night9', groupingId: 'g-r-new-night9-v1', deviceId: 'floor-new', slot: 1, generation: 11 });
    const launchC = await svcC.launchNotice({ noticeId: 'n9-unknown' });
    check('C 新楼层端真实收到新告知（received + commands boot=11）',
      launchC.dispatch.reply?.type === 'received' && launchC.dispatch.commandBoot === 11 && launchC.dispatch.verifiedCommands);

    await svcC.advanceClock(12);
    const ctlC = svcC.controllerLink();
    await ctlC.connect();
    await ctlC.inject('floor-new', 'ack', { panel: 'f-new', epoch: 11, slot: 1, group: 'night9', actual: true, noticeIds: ['n9-unknown'], at: 12 });
    await ctlC.inject('floor-new', 'custody', { worker: 'C-new', zone: 'night9', epoch: 11, handoff: 'h9', accepted: true });
    const planC = await svcC.createReadPlan({ periodId: 'r-new', strategy: 'custom', targets: [{ deviceId: 'floor-new', slot: 1 }] });
    const execC = await svcC.executePlan({ planId: planC.id });
    check('C 新楼层端槽1回执经真实 read-slot 核实', execC.results[0].outcome === 'verified' &&
      svcC.state.evidences['slot:floor-new:boot11:idx1']?.noticeId === 'n9-unknown');

    // 新建工位接任：同代次可回读局部普通观察（岗交接）；跨代次读回给 gap 且无 receipts
    const hist = await svcC.deviceReadHistory('floor-new', { boot: 11, after: 0 });
    check('C 新工位同代次回读到局部岗交接观察', hist.gap === false && hist.events.some((e) => e.kind === 'custody' && e.body.worker === 'C-new'),
      `events=${hist.events.length} gap=${hist.gap}`);
    const stale = await svcC.deviceReadHistory('floor-new', { boot: 10, after: 0 });
    check('C 旧代次口径不可解释新代次历史（gap + 无 receipts）', stale.gap === true && stale.events.length === 0 && stale.receipts.length === 0);

    // 再次通知必须实发并产生新的确认事件（新告知编号 + 新槽位 + 新 device index）
    await svcC.addNotice({ periodId: 'r-new', noticeId: 'n9-unknown-2', groupId: 'night9', groupingId: 'g-r-new-night9-v1', deviceId: 'floor-new', slot: 2 });
    const launchC2 = await svcC.launchNotice({ noticeId: 'n9-unknown-2' });
    await svcC.advanceClock(18);
    const inj2 = await ctlC.inject('floor-new', 'ack', { panel: 'f-new', epoch: 11, slot: 2, group: 'night9', actual: true, noticeIds: ['n9-unknown-2'], at: 18 });
    check('C 第二次现场确认是全新设备事件（index 递增）', inj2.index === 3, `inject index=${inj2.index}`); // idx1=ack, idx2=custody, idx3=ack2
    const planC2 = await svcC.createReadPlan({ periodId: 'r-new', strategy: 'custom', targets: [{ deviceId: 'floor-new', slot: 2 }] });
    await svcC.executePlan({ planId: planC2.id });
    const evCountBeforeReplay = Object.keys(svcC.state.evidences).length;
    await svcC.readTarget({ periodId: 'r-new', targetKey: 'target:floor-new:1' }); // 重放同一历史槽
    check('C 重放旧槽不产生新证据', Object.keys(svcC.state.evidences).length === evCountBeforeReplay &&
      svcC.state.evidences['slot:floor-new:boot11:idx1'].replayed === true);
    const stateC = svcC.state;
    check('C 新轮次交班单认定 night9 已确认', svcC.sheetView('r-new').sheet.summary.confirmed.includes('n9-unknown') ||
      svcC.sheetView('r-new').sheet.rows.some((r) => r.groupId === 'night9' && r.status === 'confirmed'));
    check('C 两次再通知对应两条不同真实派发命令', launchC.dispatch.commandId !== launchC2.dispatch.commandId &&
      Object.values(stateC.dispatches).filter((d) => d.periodId === 'r-new').length === 2);

    return {
      checks,
      views: { A: viewA, B: viewB, B9: viewB9, C: svcC.sheetView('r-new') },
      dirs: { A: dirA, B: dirB, C: dirC },
    };
  } finally {
    await svcA?.close().catch(() => {});
    await svcB?.close().catch(() => {});
    await svcB2?.close().catch(() => {});
    await svcC?.close().catch(() => {});
    await Promise.all(benches.map((b) => b.close().catch(() => {})));
    if (!keep) await Promise.all([dirA, dirB, dirC].map((d) => rm(d, { recursive: true, force: true }).catch(() => {})));
  }
}
