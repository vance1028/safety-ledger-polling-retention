// 演练告知与轮值服务的编排层：把领域模型、持久台账与真实终端链路接起来。
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { Ledger } from './ledger.mjs';
import {
  buildScenarioSpec, createInitialState, nextId, classifySlotTarget,
  evidenceKeyForEvent, buildSheet, correlateYardEntry, deriveMakeupTargets,
  findLockedSheet, sheetMarkdown,
} from './model.mjs';
import { buildLinks } from './wire-client.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = join(HERE, '..');
export const DEFAULT_FIXTURE = join(REPO_ROOT, 'fixtures', 'session.json');
export const DEFAULT_ROSTER = join(REPO_ROOT, 'config', 'groups.json');

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const clone = (value) => structuredClone(value);

function refreshNoticeStatus(s, periodId) {
  for (const notice of Object.values(s.notices)) {
    if (notice.periodId !== periodId) continue;
    const has = Object.values(s.evidences).some((e) => e.periodId === periodId &&
      (e.noticeId === notice.noticeId || (Array.isArray(e.body?.noticeIds) && e.body.noticeIds.includes(notice.noticeId))));
    if (has) notice.status = 'confirmed';
    else if (notice.dispatchIds?.length) notice.status = 'sent';
  }
}

function recomputeMakeupRequests(s) {
  for (const req of Object.values(s.makeupRequests)) {
    if (req.status === 'open') continue;
    let all = true;
    let any = false;
    for (const t of req.targets) {
      const has = Object.values(s.evidences).some((e) => e.periodId === t.newPeriodId &&
        (e.noticeId === t.newNoticeId || (Array.isArray(e.body?.noticeIds) && e.body.noticeIds.includes(t.newNoticeId))));
      t.status = has ? 'confirmed' : (t.status === 'confirmed' ? 'dispatched' : t.status);
      if (has) any = true;
      else all = false;
    }
    req.status = all ? 'confirmed' : any ? 'partial' : 'dispatched';
    req.updatedAtWall = new Date().toISOString();
  }
}

export class DrillService {
  constructor({ ledger, fixture, spec, addresses = null, yardUrl = null, roster = {} }) {
    this.ledger = ledger;
    this.fixture = fixture;
    this.spec = spec;
    this.roster = roster;
    this.yardUrl = yardUrl;
    this.addresses = addresses;
    this._links = addresses ? buildLinks(addresses) : { controller: null, devices: new Map() };
  }

  static async create(options = {}) {
    const fixture = options.fixture
      ?? JSON.parse(await readFile(options.fixturePath ?? DEFAULT_FIXTURE, 'utf8'));
    let roster = {};
    try {
      roster = JSON.parse(await readFile(options.rosterPath ?? DEFAULT_ROSTER, 'utf8'));
    } catch { /* 无名册时使用空快照 */ }
    const spec = buildScenarioSpec(fixture, roster);
    const ledger = await Ledger.open(options.ledgerPath ?? join(process.cwd(), '.runtime', 'desk-ledger.json'), createInitialState());
    const svc = new DrillService({
      ledger, fixture, spec,
      addresses: options.addresses ?? null,
      yardUrl: options.yardUrl ?? null,
      roster,
    });
    if (ledger.state.policy == null) ledger.state.policy = spec.policy;
    if (options.seedMaterial !== false && spec.period && !ledger.state.periods[spec.period.id]) {
      await svc.seedMaterialPeriod();
    }
    return svc;
  }

  get state() { return this.ledger.state; }
  get clock() { return this.ledger.state.clock; }

  deviceLink(deviceId) {
    const link = this._links.devices.get(deviceId);
    if (!link) throw new ApiError(503, 'NO_DEVICE_LINK', `没有已连接的终端 ${deviceId}（检查台架地址）`);
    return link;
  }

  controllerLink() {
    if (!this._links.controller) throw new ApiError(503, 'NO_CONTROLLER', '未配置现场控制端地址');
    return this._links.controller;
  }

  async close() {
    for (const link of this._links.devices.values()) link.close();
    this._links.controller?.close();
  }

  // —— 材料期播种 ——
  async seedMaterialPeriod() {
    const sp = this.spec.period;
    await this.ledger.commit((s) => {
      s.policy = this.spec.policy;
      const period = {
        id: sp.id, building: sp.building, mode: 'material', openedAt: sp.openedAt,
        status: 'active', timelinessDeadline: sp.timelinessDeadline, overwriteAt: sp.overwriteAt,
        window: { quota: this.spec.policy.quota, used: 0, readBy: sp.timelinessDeadline, status: 'open' },
        catalog: structuredClone(sp.catalog),
        groupingIds: [], noticeIds: [], sheetId: null,
        createdAtWall: new Date().toISOString(),
        materialIssuance: sp.issuance ? {
          deviceId: sp.issuance.deviceId, at: sp.issuance.at, unit: sp.issuance.unit,
          generation: sp.issuance.generation, round: sp.issuance.round,
          audience: sp.issuance.audience, received: sp.issuance.received,
        } : null,
        priorClosed: sp.priorClosed ? structuredClone(sp.priorClosed) : null,
      };
      s.periods[sp.id] = period;
      for (const g of sp.groupingSeeds) {
        s.groupings[g.id] = { ...structuredClone(g), createdAtWall: new Date().toISOString() };
        period.groupingIds.push(g.id);
      }
      for (const n of sp.noticeSeeds) {
        s.notices[n.noticeId] = { ...structuredClone(n), building: sp.building, status: 'material-issued', dispatchIds: [], createdAtClock: sp.openedAt };
        period.noticeIds.push(n.noticeId);
      }
      this.ledger.audit('period.seed-material', { periodId: sp.id, targets: period.catalog.targets.length });
      return this.periodView(period);
    });
  }

  // —— 时钟与控制端 ——
  async advanceClock(to) {
    if (!Number.isInteger(to)) throw new ApiError(400, 'BAD_REQUEST', 'to 必须是整数模拟时钟');
    const ctl = this.controllerLink();
    await ctl.connect();
    let reply;
    try {
      reply = await ctl.advance(to);
    } catch (err) {
      throw new ApiError(502, 'CONTROLLER_ERROR', `推进时钟失败：${err.message}`);
    }
    return this.ledger.commit((s) => {
      s.clock = typeof reply?.at === 'number' ? reply.at : to;
      this.ledger.audit('clock.advance', { to: s.clock });
      return { clock: s.clock };
    });
  }

  async controllerCommands() {
    const ctl = this.controllerLink();
    await ctl.connect();
    return ctl.commands();
  }

  /** 值班台停机重接后，用控制端当前模拟时钟校准台账时钟（不触发任何回放）。 */
  async resyncClock() {
    const ctl = this.controllerLink();
    await ctl.connect();
    const reply = await ctl.request('clock', { id: `CTL-CLOCK-${Date.now().toString(36)}` });
    return this.ledger.commit((s) => {
      if (typeof reply?.at === 'number') s.clock = reply.at;
      this.ledger.audit('clock.resync', { clock: s.clock });
      return { clock: s.clock };
    });
  }

  async rawReadSlot(deviceId, slot) {
    const link = this.deviceLink(deviceId);
    await link.connect();
    return link.readSlot(slot);
  }

  async deviceReadHistory(deviceId, opts) {
    const link = this.deviceLink(deviceId);
    await link.connect();
    return link.readHistory(opts);
  }

  // —— 新轮次 / 分组冻结 / 告知单 ——
  async createRound({ id = null, building = null, mode = 'live', timelinessDeadline = null, overwriteAt = null, openedAt = null } = {}) {
    return this.ledger.commit((s) => {
      const pid = id ?? `r-live-${nextId(s, 'period', 'P')}`.replace('P-', 'r');
      if (s.periods[pid]) throw new ApiError(409, 'PERIOD_EXISTS', `期次 ${pid} 已存在`);
      const period = {
        id: pid, building: building ?? s.building, mode,
        openedAt: openedAt ?? s.clock, status: 'active',
        timelinessDeadline: timelinessDeadline ?? s.policy?.repeatBy ?? null,
        overwriteAt: overwriteAt ?? s.policy?.overwriteAt ?? null,
        window: { quota: s.policy?.quota ?? 3, used: 0, readBy: timelinessDeadline ?? s.policy?.readBy ?? null, status: 'open' },
        catalog: { groups: [], targets: [], presets: {} },
        groupingIds: [], noticeIds: [], sheetId: null,
        createdAtWall: new Date().toISOString(),
      };
      s.periods[pid] = period;
      this.ledger.audit('round.create', { periodId: pid, mode });
      return this.periodView(period);
    });
  }

  async freezeGrouping({ periodId, groupId, version = 1, members = [], scope = '', id = null }) {
    return this.ledger.commit((s) => {
      const period = s.periods[periodId];
      if (!period) throw new ApiError(404, 'PERIOD_NOT_FOUND', `期次不存在：${periodId}`);
      const gid = id ?? `g-${periodId}-${groupId}-v${version}`;
      if (!s.groupings[gid]) {
        s.groupings[gid] = {
          id: gid, periodId, groupId, version, scope, members: [...members],
          frozenAtClock: s.clock, frozenAtWall: new Date().toISOString(), source: 'officer',
        };
        if (!period.groupingIds.includes(gid)) period.groupingIds.push(gid);
        this.ledger.audit('grouping.freeze', { gid, groupId, version, members: members.length });
      }
      return clone(s.groupings[gid]);
    });
  }

  async addNotice({ periodId, noticeId, groupId, groupingId = null, deviceId = null, slot = null, kind = 'standalone', unit = null, generation = null, groupKind = null }) {
    return this.ledger.commit((s) => {
      const period = s.periods[periodId];
      if (!period) throw new ApiError(404, 'PERIOD_NOT_FOUND', `期次不存在：${periodId}`);
      if (!noticeId) throw new ApiError(400, 'BAD_REQUEST', 'noticeId 必填');
      if (s.notices[noticeId]) throw new ApiError(409, 'NOTICE_EXISTS', `告知 ${noticeId} 已存在（新告知请使用新编号）`);
      let gid = groupingId;
      if (!gid) {
        gid = `g-${periodId}-${groupId}-v1`;
        if (!s.groupings[gid]) {
          s.groupings[gid] = { id: gid, periodId, groupId, version: 1, scope: '值班员建轮时默认分组', members: [], frozenAtClock: s.clock, frozenAtWall: new Date().toISOString(), source: 'officer' };
          period.groupingIds.push(gid);
        }
      }
      if (!s.groupings[gid]) throw new ApiError(400, 'GROUPING_NOT_FOUND', `分组快照不存在：${gid}`);

      let targetKey = null;
      if (deviceId && slot !== null && slot !== undefined) {
        targetKey = `target:${deviceId}:${slot}`;
        if (!period.catalog.targets.some((t) => t.key === targetKey)) {
          period.catalog.targets.push({
            key: targetKey, kind: kind === 'joint-component' ? 'joint-component' : 'ack',
            deviceId, slot, groupId, noticeId,
            label: `${noticeId} 读取位置：${deviceId} 槽 ${slot}`,
          });
        }
      }
      const gKey = `group:${noticeId}`;
      if (!period.catalog.groups.some((g) => g.key === gKey)) {
        period.catalog.groups.push({
          key: gKey, groupId,
          kind: groupKind ?? (kind === 'joint-component' ? 'joint' : 'simple'),
          label: `告知 ${noticeId} → 群组 ${groupId}`,
          groupingId: gid, noticeIds: [noticeId],
          targetKeys: targetKey ? [targetKey] : [],
          componentTargetKeys: [], custodyTargetKey: null,
        });
      }
      const notice = {
        noticeId, periodId, unit: unit ?? noticeId, building: period.building,
        groupId, groupingId: gid, kind, deviceId, slot: slot ?? null, targetKey,
        generation: generation ?? null, status: 'planned', dispatchIds: [],
        createdAtClock: s.clock, createdAtWall: new Date().toISOString(),
      };
      s.notices[noticeId] = notice;
      period.noticeIds.push(noticeId);
      this.ledger.audit('notice.add', { noticeId, periodId, groupId, deviceId, slot });
      return this.noticeView(notice);
    });
  }

  // —— 真实发动告知（走真实终端端口；received 只证明到达）——
  async launchNotice({ noticeId, commandId = null }) {
    const s0 = this.ledger.state;
    const notice0 = s0.notices[noticeId];
    if (!notice0) throw new ApiError(404, 'NOTICE_NOT_FOUND', `告知不存在：${noticeId}`);
    if (!this.addresses) throw new ApiError(503, 'NO_BENCH', '服务未连接终端台架地址');
    if (!notice0.deviceId) throw new ApiError(400, 'NO_DEVICE', `告知 ${noticeId} 未指定发送终端`);

    const cid = commandId ?? `CMD-${noticeId}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const link = this.deviceLink(notice0.deviceId);
    await link.connect();
    const ctl = this.controllerLink();
    await ctl.connect();

    const wire = {
      id: cid,
      op: 'dispatch-notice',
      notice: {
        noticeId, unit: notice0.unit, generation: notice0.generation,
        round: notice0.periodId, building: notice0.building,
        audience: [notice0.groupId], groupingId: notice0.groupingId,
      },
    };
    let reply = null;
    let replyError = null;
    try {
      reply = await link.call(wire, { timeoutMs: 5000 });
    } catch (err) {
      replyError = `${err.name}: ${err.message}`;
    }

    // 用控制端 commands 交叉核实：即使回应被 drop，请求也已真实到达设备并留下代次。
    let verifiedCommands = false;
    let commandBoot = null;
    let commandAt = null;
    try {
      const cmds = await ctl.commands();
      const hit = (cmds.commands ?? []).find((c) => c.request?.id === cid);
      if (hit) {
        verifiedCommands = true;
        commandBoot = hit.boot ?? null;
        commandAt = hit.at ?? null;
      }
    } catch { /* 交叉核实失败不掩盖发送结果 */ }

    return this.ledger.commit((s) => {
      const notice = s.notices[noticeId];
      const dispatchId = nextId(s, 'dispatch', 'DSP');
      const rec = {
        id: dispatchId, commandId: cid, noticeId, periodId: notice.periodId,
        deviceId: notice.deviceId, op: 'dispatch-notice',
        sentAtClock: s.clock, sentAtWall: new Date().toISOString(),
        reply: reply ? { type: reply.type, at: reply.at ?? null, boot: reply.boot ?? null } : null,
        replyError, verifiedCommands, commandBoot, commandAt,
      };
      s.dispatches[dispatchId] = rec;
      notice.dispatchIds.push(dispatchId);
      notice.status = 'sent';
      this.ledger.audit('notice.launch', { noticeId, commandId: cid, deviceId: notice.deviceId, verifiedCommands, reply: reply?.type ?? null });
      return { dispatch: this.dispatchView(rec), notice: this.noticeView(notice) };
    });
  }

  // —— 读窗计划与执行 ——
  async createReadPlan({ periodId, strategy = 'custom', targetKeys = null, targets = null }) {
    return this.ledger.commit((s) => {
      const period = s.periods[periodId];
      if (!period) throw new ApiError(404, 'PERIOD_NOT_FOUND', `期次不存在：${periodId}`);
      let keys = [];
      if (strategy === 'combined' || strategy === 'simple') {
        keys = [...(period.catalog.presets[strategy] ?? [])];
      } else if (targetKeys?.length) {
        keys = [...targetKeys];
      } else if (targets?.length) {
        keys = targets.map((t) => {
          const hit = period.catalog.targets.find((x) => String(x.deviceId) === String(t.deviceId) && String(x.slot) === String(t.slot));
          if (!hit) throw new ApiError(404, 'TARGET_NOT_FOUND', `目录中没有位置 ${t.deviceId}:${t.slot}`);
          return hit.key;
        });
      } else {
        throw new ApiError(400, 'BAD_PLAN', '需要 strategy=combined|simple 或 targetKeys/targets');
      }
      const targetObjs = keys.map((k) => period.catalog.targets.find((t) => t.key === k));
      if (targetObjs.some((t) => !t)) throw new ApiError(400, 'BAD_PLAN', '读取目标不在当期目录中');
      if (keys.length > period.window.quota) {
        throw new ApiError(409, 'READ_QUOTA_EXCEEDED', `计划 ${keys.length} 个读取超过本期配额 ${period.window.quota}`);
      }
      const id = nextId(s, 'plan', 'PLAN');
      const plan = {
        id, periodId, strategy, createdAtClock: s.clock,
        status: 'planned', targets: targetObjs.map((t) => clone(t)), results: [],
      };
      s.plans[id] = plan;
      this.ledger.audit('plan.create', { planId: id, periodId, strategy, keys });
      return this.planView(plan);
    });
  }

  async readTarget({ periodId, targetKey, planId = null }) {
    const s = this.ledger.state;
    const period = s.periods[periodId];
    if (!period) throw new ApiError(404, 'PERIOD_NOT_FOUND', `期次不存在：${periodId}`);
    const target = period.catalog.targets.find((t) => t.key === targetKey);
    if (!target) throw new ApiError(404, 'TARGET_NOT_FOUND', `读取目标不存在：${targetKey}`);

    const link = this.deviceLink(target.deviceId);
    await link.connect();
    const reply = await link.readSlot(target.slot);
    const classification = classifySlotTarget(target, reply);
    const wall = new Date().toISOString();
    let evidenceView = null;

    await this.ledger.commit((st) => {
      const p = st.periods[periodId];
      if (classification.outcome !== 'unavailable') {
        p.window.used += 1;
        if (p.window.used >= p.window.quota) p.window.status = 'exhausted';
      } else if (st.clock > (p.timelinessDeadline ?? Infinity)) {
        p.window.status = 'time-closed';
      } else if (p.window.used >= p.window.quota) {
        p.window.status = 'exhausted';
      }
      const logId = nextId(st, 'readLog', 'RL');
      st.readLogs.push({
        id: logId, atWall: wall, clock: st.clock, planId, periodId,
        targetKey: target.key, deviceId: target.deviceId, slot: target.slot,
        replyType: reply?.type ?? null, outcome: classification.outcome, reason: classification.reason,
      });

      if (classification.outcome === 'verified') {
        const event = classification.event;
        const key = evidenceKeyForEvent(event);
        let ev = st.evidences[key];
        if (!ev) {
          const evId = nextId(st, 'evidence', 'EV');
          ev = {
            key, id: evId, periodId, targetKey: target.key,
            kind: event.kind, source: 'read-slot',
            deviceId: event.device ?? target.deviceId, slot: target.slot,
            boot: event.boot ?? null, eventIndex: event.index ?? null,
            body: clone(event.body), rawEvent: clone(event),
            noticeId: target.noticeId ?? event.body?.noticeIds?.[0] ?? null,
            groupId: target.groupId ?? event.body?.group ?? null,
            groupingId: st.notices[target.noticeId]?.groupingId ?? null,
            worker: event.body?.worker ?? null,
            eventAt: event.body?.at ?? event.at ?? null,
            capturedAtClock: st.clock, capturedAtWall: wall, replayed: false,
          };
          st.evidences[key] = ev;
        } else {
          ev.replayed = true;
        }
        evidenceView = this.evidenceView(ev);
      }
      this.ledger.audit('read-slot', { targetKey, outcome: classification.outcome, reason: classification.reason });
    });

    return { outcome: classification.outcome, reason: classification.reason, replyType: reply?.type ?? null, evidence: evidenceView };
  }

  async executePlan({ planId }) {
    const plan0 = this.ledger.state.plans[planId];
    if (!plan0) throw new ApiError(404, 'PLAN_NOT_FOUND', `读取计划不存在：${planId}`);
    if (plan0.status === 'done') return this.planView(plan0);

    await this.ledger.commit((s) => { s.plans[planId].status = 'executing'; });
    const results = [];
    let blocked = false;
    for (const target of plan0.targets) {
      const r = await this.readTarget({ periodId: plan0.periodId, targetKey: target.key, planId });
      results.push({ key: target.key, outcome: r.outcome, reason: r.reason, evidenceKey: r.evidence?.key ?? null });
      await this.ledger.commit((s) => { s.plans[planId].results = results.slice(); });
      if (r.outcome === 'unavailable' || r.outcome === 'bad' || r.outcome === 'error') {
        blocked = true;
        break;
      }
    }
    return this.ledger.commit((s) => {
      const plan = s.plans[planId];
      plan.results = results;
      plan.status = blocked ? 'blocked' : 'done';
      plan.executedAtWall = new Date().toISOString();
      refreshNoticeStatus(s, plan.periodId);
      this.ledger.audit('plan.execute', { planId, status: plan.status, results: results.length });
      return this.planView(plan);
    });
  }

  async closeWindow({ periodId, status = 'time-closed' }) {
    return this.ledger.commit((s) => {
      const p = s.periods[periodId];
      if (!p) throw new ApiError(404, 'PERIOD_NOT_FOUND', `期次不存在：${periodId}`);
      p.window.status = status;
      this.ledger.audit('window.close', { periodId, status });
      return this.periodView(p);
    });
  }

  // —— 岗位交接与交班单 ——
  async handover({ periodId, fromWorker = null, toWorker = null }) {
    const s = this.ledger.state;
    const period = s.periods[periodId];
    if (!period) throw new ApiError(404, 'PERIOD_NOT_FOUND', `期次不存在：${periodId}`);
    const sheetDraft = buildSheet(s, periodId, { lock: true, fromWorker, toWorker, clock: s.clock });
    return this.ledger.commit((st) => {
      const sheetId = nextId(st, 'sheet', 'SHEET');
      const sheet = { ...clone(sheetDraft), id: sheetId };
      st.sheets[sheetId] = sheet;
      const hoId = nextId(st, 'handover', 'HO');
      const record = {
        id: hoId, periodId, sheetId, fromWorker, toWorker,
        atClock: st.clock, atWall: new Date().toISOString(), accepted: true,
      };
      st.handovers.push(record);
      const p = st.periods[periodId];
      p.status = 'handed';
      p.sheetId = sheetId;
      if (p.window.used >= p.window.quota) p.window.status = 'exhausted';
      this.ledger.audit('handover', { periodId, sheetId, fromWorker, toWorker });
      return this.sheetView(periodId);
    });
  }

  sheetView(periodId) {
    const s = this.ledger.state;
    const period = s.periods[periodId];
    if (!period) throw new ApiError(404, 'PERIOD_NOT_FOUND', `期次不存在：${periodId}`);
    const stored = Object.values(s.sheets)
      .filter((sh) => sh.periodId === periodId)
      .sort((a, b) => (b.createdAtClock ?? 0) - (a.createdAtClock ?? 0))[0] ?? null;
    const lateReviews = s.lateReviews.filter((lr) => lr.periodId === periodId).map((lr) => clone(lr));
    const makeupRequests = Object.values(s.makeupRequests).filter((r) => r.periodId === periodId).map((r) => clone(r));
    const sheet = stored ? clone(stored) : buildSheet(s, periodId, { lock: false, clock: s.clock });
    return { sheet, lateReviews, makeupRequests, markdown: this._markdown({ sheet, lateReviews, makeupRequests }) };
  }

  _markdown(view) {
    return sheetMarkdown(view);
  }

  // —— 外院端收件同步与迟来复核 ——
  async ingestYardEntries(entries = [], { source = 'yard' } = {}) {
    const out = { ingested: [], late: [], confirmed: [], duplicate: [] };
    await this.ledger.commit((st) => {
      for (const entry of entries) {
        const entryId = entry.id ?? `YARD-${entry.seq ?? Math.random().toString(36).slice(2)}`;
        if (st.yard.ingestedEntryIds.includes(entryId)) {
          out.duplicate.push(entryId);
          continue;
        }
        st.yard.ingestedEntryIds.push(entryId);
        if (typeof entry.seq === 'number') st.yard.lastSeq = Math.max(st.yard.lastSeq, entry.seq);
        const correlation = correlateYardEntry(st, entry);
        if (!correlation.matched) {
          st.yard.uncorrelated.push({ entryId, atWall: new Date().toISOString(), entry: clone(entry) });
          out.ingested.push({ entryId, matched: false });
          continue;
        }
        const { notice, action, reason, sheet } = correlation;
        if (action === 'late') {
          const lrId = nextId(st, 'late', 'LR');
          const originalRow = sheet?.rows?.find((r) => r.noticeIds?.includes(notice.noticeId) || r.groupId === notice.groupId);
          st.lateReviews.push({
            id: lrId, source, channel: entry.channel ?? null, entryId, yardSeq: entry.seq ?? null,
            receivedAtWall: entry.receivedAtWall ?? new Date().toISOString(),
            clockAt: st.clock, periodId: notice.periodId, noticeId: notice.noticeId,
            groupId: notice.groupId, groupingId: notice.groupingId,
            eventAt: entry.body?.at ?? null, body: clone(entry.body), reason,
            originalConclusion: originalRow?.verdict ?? '交接单中无对应行',
            originalTimeliness: originalRow?.timeliness ?? null,
          });
          out.late.push(lrId);
        } else {
          const key = `yard:${entryId}`;
          if (!st.evidences[key]) {
            const evId = nextId(st, 'evidence', 'EV');
            st.evidences[key] = {
              key, id: evId, periodId: notice.periodId, targetKey: `notice:${notice.noticeId}`,
              kind: 'yard-ack', source: 'yard-intake', channel: entry.channel ?? null,
              deviceId: notice.deviceId ?? entry.body?.device ?? 'yard',
              slot: entry.body?.slot ?? null, boot: entry.body?.epoch ?? null, eventIndex: null,
              body: clone(entry.body), noticeId: notice.noticeId, groupId: notice.groupId,
              groupingId: notice.groupingId, worker: null,
              eventAt: entry.body?.at ?? null, capturedAtClock: st.clock,
              capturedAtWall: new Date().toISOString(), replayed: false, yardEntryId: entryId,
            };
            out.confirmed.push(evId);
          }
        }
        out.ingested.push({ entryId, matched: true, action });
      }
      for (const pid of new Set(Object.values(st.notices).map((n) => n.periodId))) refreshNoticeStatus(st, pid);
      recomputeMakeupRequests(st);
      this.ledger.audit('yard.ingest', { entries: entries.length, late: out.late.length, confirmed: out.confirmed.length, duplicate: out.duplicate.length });
    });
    return out;
  }

  async syncYard() {
    if (!this.yardUrl) throw new ApiError(400, 'NO_YARD', '未配置外院端地址（--yard-url）');
    const cursor = this.ledger.state.yard.cursors[this.yardUrl] ?? 0;
    let data;
    try {
      const res = await fetch(`${this.yardUrl.replace(/\/$/, '')}/api/inbox?since=${cursor}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      data = await res.json();
    } catch (err) {
      throw new ApiError(502, 'YARD_UPSTREAM', `无法连接外院端：${err.message}`);
    }
    const result = await this.ingestYardEntries(data.entries ?? []);
    await this.ledger.commit((s) => { s.yard.cursors[this.yardUrl] = data.nextSeq ?? cursor; });
    return { ...result, yardNextSeq: data.nextSeq ?? cursor };
  }

  // —— 同一待交班请求驱动补办 ——
  async createMakeupRequest({ periodId, reason = null }) {
    return this.ledger.commit((s) => {
      const period = s.periods[periodId];
      if (!period) throw new ApiError(404, 'PERIOD_NOT_FOUND', `期次不存在：${periodId}`);
      const sheet = findLockedSheet(s, periodId) ?? buildSheet(s, periodId, { lock: false, clock: s.clock });
      const targets0 = deriveMakeupTargets(sheet);
      if (!targets0.length) throw new ApiError(409, 'NO_PENDING', '该期交班单中没有未证实群组，无需补办请求');
      const id = nextId(s, 'makeup', 'MK');
      const req = {
        id, periodId, createdAtClock: s.clock, createdAtWall: new Date().toISOString(),
        reason: reason ?? '交班读取窗口按决策分配后，仍有群组未取得完整对应回执',
        status: 'open',
        targets: targets0.map((t) => ({
          ...t,
          newPeriodId: 'r9',
          newGroupingId: `g-r9-${t.groupId}-v2`,
          newNoticeId: `n9-${t.groupId}-makeup`,
          deviceId: t.preferredDeviceId ?? 'outside',
          channel: 'yard-group',
          status: 'pending',
        })),
        dispatchIds: [], evidenceKeys: [], updatedAtWall: new Date().toISOString(),
      };
      s.makeupRequests[id] = req;
      this.ledger.audit('makeup.create', { requestId: id, targets: req.targets.map((t) => t.groupId) });
      return this.makeupView(req);
    });
  }

  async dispatchMakeup({ requestId }) {
    const req0 = this.ledger.state.makeupRequests[requestId];
    if (!req0) throw new ApiError(404, 'MAKEUP_NOT_FOUND', `补办请求不存在：${requestId}`);
    if (req0.status === 'confirmed') return this.makeupView(req0);

    if (!this.ledger.state.periods.r9) {
      await this.createRound({ id: 'r9', mode: 'live', timelinessDeadline: this.spec.policy.repeatBy ?? 63 });
    }
    const dispatched = [];
    for (const t of req0.targets) {
      const snap = this.roster?.[t.groupId]?.r9 ?? { version: 2, scope: '下一轮重组分组（补办告知）', members: ['接班组员'] };
      await this.freezeGrouping({
        periodId: 'r9', groupId: t.groupId, version: snap.version ?? 2,
        members: snap.members ?? [], scope: snap.scope ?? '', id: t.newGroupingId,
      });
      if (!this.ledger.state.notices[t.newNoticeId]) {
        await this.addNotice({
          periodId: 'r9', noticeId: t.newNoticeId, groupId: t.groupId,
          groupingId: t.newGroupingId, deviceId: t.deviceId, slot: null,
          kind: 'makeup', unit: `n9-${t.groupId}`,
        });
      }
      const launched = await this.launchNotice({ noticeId: t.newNoticeId });
      dispatched.push(launched.dispatch);
      await this.ledger.commit((s) => {
        const r = s.makeupRequests[requestId];
        const tt = r.targets.find((x) => x.newNoticeId === t.newNoticeId);
        if (tt) tt.status = 'dispatched';
        r.dispatchIds.push(launched.dispatch.id);
        r.status = 'dispatched';
        r.updatedAtWall = new Date().toISOString();
      });
    }
    return this.makeupView(this.ledger.state.makeupRequests[requestId]);
  }

  // —— 视图 ——
  periodView(p) {
    return clone({ ...p, catalog: { ...p.catalog, groups: p.catalog.groups.map((g) => ({ ...g })), targets: p.catalog.targets } });
  }
  noticeView(n) { return clone(n); }
  evidenceView(e) { return clone(e); }
  dispatchView(d) { return clone(d); }
  planView(p) { return clone(p); }
  makeupView(r) { return clone(r); }

  stateSnapshot() {
    const s = this.ledger.state;
    return clone({
      version: s.version, building: s.building, clock: s.clock, policy: s.policy,
      periods: Object.values(s.periods),
      groupings: Object.values(s.groupings),
      notices: Object.values(s.notices),
      evidences: Object.values(s.evidences),
      readLogs: s.readLogs,
      plans: Object.values(s.plans),
      sheets: Object.values(s.sheets),
      handovers: s.handovers,
      lateReviews: s.lateReviews,
      makeupRequests: Object.values(s.makeupRequests),
      dispatches: Object.values(s.dispatches),
      yard: s.yard,
      auditTail: s.audit.slice(-40),
    });
  }
}
