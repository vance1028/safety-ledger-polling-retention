// 纯领域逻辑：场景材料解析、读取计划、回执核验、交班单、迟来复核、补办推导。
// 本文件不碰网络与磁盘，便于 node:test 直接验证不变量。

export const STATUS = Object.freeze({
  ISSUED: 'issued', // 仅证明告知已签发/到达终端，不能代替群组确认
  CONFIRMED: 'confirmed', // 单条独立小组回执核实
  JOINT_COMPLETE: 'joint-complete', // 联合组：两个连续位置 + 一条岗位实接齐备
  PARTIAL: 'partial', // 联合组只有部分组成/岗位证据
  LATE: 'late-recorded', // 超时后补来，已留痕但不改原结论
});

export const SHEET_CONCLUSION = Object.freeze({
  JOINT_COMPLETE: '联合组两份组成均有现场确认，且岗位实接成立：该组已收到完整提示',
  CONFIRMED: '该人员群组的回执与本期告知、岗位范围对应：已可靠确认收到',
  PARTIAL: '仅取得联合告知的部分组成/岗位证据：不能推定整组已看，不得据此点名已通知人员',
  ISSUED: '仅证实告知已实发到终端（received/签发材料）：手头群组尚未取得可核对确认',
  LATE_APPEND: '迟来确认已按实际时刻补录复核；原超时/未核结论不回溯改变',
});

export function createInitialState() {
  return {
    version: 1,
    building: '7',
    clock: 0,
    seq: { period: 0, grouping: 0, notice: 0, dispatch: 0, plan: 0, evidence: 0, readLog: 0, sheet: 0, handover: 0, late: 0, makeup: 0 },
    policy: null,
    periods: {},
    groupings: {},
    notices: {},
    evidences: {},
    readLogs: [],
    plans: {},
    sheets: {},
    handovers: [],
    lateReviews: [],
    makeupRequests: {},
    dispatches: {},
    yard: { cursors: {}, ingestedEntryIds: [], uncorrelated: [] },
    audit: [],
  };
}

export function nextId(state, key, prefix) {
  state.seq[key] = (state.seq[key] ?? 0) + 1;
  return `${prefix}-${String(state.seq[key]).padStart(3, '0')}`;
}

const rosterOf = (roster, groupId, periodId) =>
  roster?.[groupId]?.[periodId] ?? { version: 1, scope: '', members: [] };

/**
 * 把 fixtures/session.json 的参数与原始来件解释成「读取目录」。
 * 注意：events 只是现有材料（去哪台设备、哪个物理槽、预期哪条告知），
 * 真正的确认只能由后续 read-slot 回应或外院收件产生。
 */
export function buildScenarioSpec(fixture, roster = {}) {
  const p = fixture?.parameters ?? {};
  const events = (fixture?.events ?? []).map(([at, device, kind, body]) => ({ at, device, kind, body }));
  const policy = {
    quota: p.slots?.available ?? 3,
    readBy: p.slots?.readBy ?? null,
    overwriteAt: p.slots?.overwrittenAt ?? null,
    lateAt: p.intake?.at ?? null,
    repeatBy: p.intake?.repeatBy ?? null,
  };
  const periodId = events.find((e) => e.kind === 'notice')?.body?.round ?? 'r8';
  const building = '7'; // 两组提示贴着的同一楼号
  const targets = [];
  const groups = [];
  const presets = { combined: [], simple: [] };
  const groupingSeeds = [];
  const noticeSeeds = [];

  const ackAtSlot = (slot) => events.find((e) => e.kind === 'ack' && e.body?.slot === slot);
  const groupingIdFor = (gid, pid, version) => `g-${pid}-${gid}-v${version}`;

  // —— 联合组 wing3：两个连续位置（n2-a@2、n2-b@3）+ 一条岗位实接（shift custody B）——
  let joint = null;
  if (p.mixed?.group && Array.isArray(p.combined?.twoSlots)) {
    const gid = p.mixed.group;
    const snap = rosterOf(roster, gid, periodId);
    const version = snap.version ?? 1;
    const groupingId = groupingIdFor(gid, periodId, version);
    groupingSeeds.push({ id: groupingId, periodId, groupId: gid, version, scope: snap.scope ?? '', members: snap.members ?? [], frozenAtClock: 0 });

    const components = p.combined.twoSlots.map((slot) => {
      const ev = ackAtSlot(slot);
      const noticeId = ev?.body?.noticeIds?.[0] ?? null;
      const key = `target:${ev?.device ?? 'unknown'}:${slot}`;
      const target = {
        key, kind: 'joint-component', deviceId: ev?.device ?? null, slot,
        groupId: gid, noticeId,
        label: `联合组成 ${noticeId ?? `slot${slot}`}：${ev?.device ?? '?'} 物理槽 ${slot}（连续位置）`,
        expectedAt: ev?.at ?? null, panel: ev?.body?.panel ?? null, epoch: ev?.body?.epoch ?? null,
      };
      targets.push(target);
      presets.combined.push(key);
      return { noticeId, targetKey: key, slot, deviceId: target.deviceId };
    }).sort((a, b) => a.slot - b.slot);

    const custodyEvents = events.filter((e) => e.kind === 'custody');
    const cEv = custodyEvents.find((e) => e.body?.worker === 'B') ?? custodyEvents.at(-1) ?? null;
    let custodyTargetKey = null;
    if (cEv) {
      const key = `target:${cEv.device}:custody`;
      custodyTargetKey = key;
      targets.push({
        key, kind: 'custody-proof', deviceId: cEv.device, slot: 'custody',
        groupId: cEv.body?.zone ?? gid, worker: cEv.body?.worker,
        zone: cEv.body?.zone ?? gid, handoff: cEv.body?.handoff ?? null,
        epoch: cEv.body?.epoch ?? null, at: cEv.at,
        label: `岗位实接凭据：${cEv.device} 终端 slot=custody，worker ${cEv.body?.worker} / handoff ${cEv.body?.handoff}`,
      });
      presets.combined.push(key);
    }

    groups.push({
      key: `group:${gid}`, groupId: gid, kind: 'joint',
      label: `联合告知组 ${gid}（一份组合回执 = 两个连续位置 + 一条岗位实接）`,
      groupingId, noticeIds: components.map((c) => c.noticeId).filter(Boolean),
      componentTargetKeys: components.map((c) => c.targetKey),
      custodyTargetKey, roster: snap,
    });
    for (const c of components) {
      noticeSeeds.push({
        noticeId: c.noticeId, unit: 'n2', periodId, groupId: gid, groupingId,
        kind: 'joint-component', deviceId: c.deviceId, slot: c.slot, targetKey: c.targetKey,
        generation: null, source: 'material',
      });
    }
    joint = { groupId: gid, components, custodyTargetKey };
  }

  // —— 三条大小相近的独立回执：wing5@4(passes/udp)、yard@5(floor/line)、repair@6(proof/binary) ——
  if (Array.isArray(p.simple?.groups) && Array.isArray(p.simple?.slots)) {
    p.simple.groups.forEach((groupId, i) => {
      const slot = p.simple.slots[i];
      const ev = ackAtSlot(slot) ?? events.find((e) => e.kind === 'ack' && e.body?.group === groupId);
      const snap = rosterOf(roster, groupId, periodId);
      const version = snap.version ?? 1;
      const groupingId = groupingIdFor(groupId, periodId, version);
      groupingSeeds.push({ id: groupingId, periodId, groupId, version, scope: snap.scope ?? '', members: snap.members ?? [], frozenAtClock: ev?.at ?? 0 });
      const noticeId = ev?.body?.noticeIds?.[0] ?? null;
      const key = `target:${ev?.device ?? 'unknown'}:${slot}`;
      targets.push({
        key, kind: 'ack', deviceId: ev?.device ?? null, slot, groupId, noticeId,
        label: `独立回执 ${groupId} / ${noticeId ?? '?'}：${ev?.device ?? '?'} 物理槽 ${slot}`,
        expectedAt: ev?.at ?? null, panel: ev?.body?.panel ?? null, epoch: ev?.body?.epoch ?? null,
      });
      presets.simple.push(key);
      groups.push({
        key: `group:${groupId}`, groupId, kind: 'simple',
        label: `独立小组 ${groupId}（告知 ${noticeId ?? '?'}，单槽回执）`,
        groupingId, noticeIds: noticeId ? [noticeId] : [], targetKeys: [key], roster: snap,
      });
      noticeSeeds.push({
        noticeId, unit: noticeId ?? groupId, periodId, groupId, groupingId,
        kind: 'standalone', deviceId: ev?.device ?? null, slot, targetKey: key,
        generation: ev?.body?.epoch ?? null, source: 'material',
      });
    });
  }

  const issuanceEvent = events.find((e) => e.kind === 'notice');
  const issuance = issuanceEvent ? { deviceId: issuanceEvent.device, at: issuanceEvent.at, ...issuanceEvent.body } : null;
  const priorClosed = p.prior || p.released ? { prior: p.prior ?? null, released: p.released ?? null } : null;
  const hasMaterial = groups.length > 0 || issuance;

  return {
    building,
    policy,
    devices: fixture?.devices ?? [],
    period: hasMaterial ? {
      id: periodId, building, mode: 'material',
      openedAt: issuance?.at ?? 0,
      timelinessDeadline: policy.readBy,
      overwriteAt: policy.overwriteAt,
      catalog: { groups, targets, presets },
      groupingSeeds,
      noticeSeeds,
      issuance,
      priorClosed,
      joint,
    } : null,
  };
}

export function evidenceKeyForEvent(event) {
  return `slot:${event.device}:boot${event.boot}:idx${event.index}`;
}

/** 核验一次 read-slot 回应是否确实匹配计划位置与预期来件。 */
export function classifySlotTarget(target, reply) {
  if (!reply || reply.type === 'slot-unavailable') {
    return { outcome: 'unavailable', reason: 'slot-unavailable（超过 readBy 或本轮读配额用尽）', reply };
  }
  if (reply.type !== 'slot') return { outcome: 'error', reason: `意外回应类型 ${reply.type}`, reply };
  const event = reply.event ?? null;
  if (!event) return { outcome: 'empty', reason: '目标槽没有相应内容（仍消耗一次读配额）', reply };

  const body = event.body ?? {};
  if (target.kind === 'custody-proof') {
    if (event.kind !== 'custody') return { outcome: 'bad', reason: `槽位内容是 ${event.kind}，不是岗交凭据`, reply, event };
    if (target.worker && body.worker !== target.worker) {
      return { outcome: 'bad', reason: `岗交 worker=${body.worker}，与目标实接人 ${target.worker} 不符`, reply, event };
    }
    if (body.accepted !== true) return { outcome: 'bad', reason: '岗交凭据 accepted 不为 true', reply, event };
    if (target.zone && body.zone !== target.zone) {
      return { outcome: 'bad', reason: `岗交 zone=${body.zone} 与目标岗位 ${target.zone} 不符`, reply, event };
    }
    return { outcome: 'verified', event, reply };
  }

  if (event.kind !== 'ack') return { outcome: 'bad', reason: `槽位内容是 ${event.kind}，不是 ack`, reply, event };
  if (body.actual !== true) return { outcome: 'bad', reason: 'ack.actual 不为 true', reply, event };
  if (target.slot != null && target.slot !== 'custody' && body.slot !== target.slot) {
    return { outcome: 'bad', reason: `ack 槽位 ${body.slot} 与读取位置 ${target.slot} 不一致`, reply, event };
  }
  if (target.groupId && body.group !== target.groupId) {
    return { outcome: 'bad', reason: `ack 群组 ${body.group} 与目标群组 ${target.groupId} 不一致`, reply, event };
  }
  if (target.noticeId && !(Array.isArray(body.noticeIds) && body.noticeIds.includes(target.noticeId))) {
    return { outcome: 'bad', reason: `ack noticeIds=${JSON.stringify(body.noticeIds)} 不含预期 ${target.noticeId}`, reply, event };
  }
  return { outcome: 'verified', event, reply };
}

export function findLockedSheet(state, periodId) {
  const sheets = Object.values(state.sheets)
    .filter((s) => s.periodId === periodId && s.locked)
    .sort((a, b) => (b.lockedAtClock ?? b.createdAtClock ?? 0) - (a.lockedAtClock ?? a.createdAtClock ?? 0));
  return sheets[0] ?? null;
}

function evidenceMatchesNotice(ev, noticeId) {
  if (ev.noticeId === noticeId) return true;
  return Array.isArray(ev.body?.noticeIds) && ev.body.noticeIds.includes(noticeId);
}

/** 计算某一期每个交班群组行的当前核验状态（纯派生）。 */
export function evaluateCatalogGroups(state, period) {
  const allEv = Object.values(state.evidences).filter((e) => e.periodId === period.id);
  return period.catalog.groups.map((group) => {
    const related = allEv.filter((e) => {
      if (group.noticeIds?.some((nid) => evidenceMatchesNotice(e, nid))) return true;
      if (group.targetKeys?.includes(e.targetKey)) return true;
      if (group.componentTargetKeys?.includes(e.targetKey)) return true;
      if (group.custodyTargetKey && e.targetKey === group.custodyTargetKey) return true;
      return false;
    });

    const component = {};
    for (const nid of group.noticeIds ?? []) {
      component[nid] = related.some((e) => e.kind === 'ack' && e.body?.actual === true && evidenceMatchesNotice(e, nid));
    }
    const custodyEv = group.custodyTargetKey
      ? related.find((e) => e.targetKey === group.custodyTargetKey && e.kind === 'custody' && e.body?.accepted === true)
      : null;

    const componentCount = Object.values(component).filter(Boolean).length;
    const allComponents = (group.noticeIds ?? []).length > 0 && group.noticeIds.every((nid) => component[nid]);

    let status;
    let verdict;
    if (group.kind === 'joint') {
      if (allComponents && custodyEv) {
        status = STATUS.JOINT_COMPLETE;
        verdict = SHEET_CONCLUSION.JOINT_COMPLETE;
      } else if (componentCount > 0 || custodyEv) {
        status = STATUS.PARTIAL;
        verdict = SHEET_CONCLUSION.PARTIAL;
      } else {
        status = STATUS.ISSUED;
        verdict = SHEET_CONCLUSION.ISSUED;
      }
    } else {
      status = allComponents ? STATUS.CONFIRMED : STATUS.ISSUED;
      verdict = allComponents ? SHEET_CONCLUSION.CONFIRMED : SHEET_CONCLUSION.ISSUED;
    }

    return { group, relatedEvidences: related, component, custodyEv, status, verdict };
  });
}

function provenanceOf(ev) {
  return {
    evidenceKey: ev.key,
    source: ev.source,
    deviceId: ev.deviceId,
    slot: ev.slot ?? ev.body?.slot ?? null,
    boot: ev.boot ?? null,
    panel: ev.body?.panel ?? null,
    epoch: ev.body?.epoch ?? null,
    group: ev.groupId ?? ev.body?.group ?? null,
    noticeIds: ev.body?.noticeIds ?? (ev.noticeId ? [ev.noticeId] : []),
    worker: ev.body?.worker ?? null,
    eventAt: ev.eventAt ?? ev.body?.at ?? null,
    capturedAtClock: ev.capturedAtClock ?? null,
    capturedAtWall: ev.capturedAtWall ?? null,
  };
}

/** 生成交班单 DTO（锁定时由 service 深存为快照；之后的迟来记录只进附记）。 */
export function buildSheet(state, periodId, opts = {}) {
  const period = state.periods[periodId];
  if (!period) throw new Error(`期次不存在：${periodId}`);
  const clock = opts.clock ?? state.clock;
  const evaluations = evaluateCatalogGroups(state, period);
  const rows = evaluations.map(({ group, relatedEvidences, component, custodyEv, status, verdict }) => {
    const grouping = state.groupings[group.groupingId] ?? null;
    const provenance = relatedEvidences.map(provenanceOf);
    const confirmed = status === STATUS.CONFIRMED || status === STATUS.JOINT_COMPLETE;
    let timeliness;
    let lockedConclusion = null;
    if (confirmed) {
      const late = relatedEvidences.some((e) => e.capturedAtClock != null && period.timelinessDeadline != null && e.capturedAtClock > period.timelinessDeadline);
      timeliness = late ? 'confirmed-after-deadline' : 'timely';
    } else if (opts.lock) {
      if (clock > (period.timelinessDeadline ?? Infinity)) {
        timeliness = 'timeout-locked';
        lockedConclusion = `超过读取截止 ${period.timelinessDeadline}，当期超时结论锁定：未取得可核对确认`;
      } else if (period.window?.used >= period.window?.quota) {
        timeliness = 'window-allocation-spent';
        lockedConclusion = `本期唯一读窗配额 ${period.window.quota} 次已按交接决策用完，该组未列入本次读取，结论锁定为仅已发`;
      } else {
        timeliness = 'unverified-at-handover';
        lockedConclusion = '交接时该组尚无对应回执';
      }
    } else {
      timeliness = 'pending';
    }
    return {
      key: group.key,
      groupId: group.groupId,
      kind: group.kind,
      label: group.label,
      groupingId: group.groupingId,
      grouping: grouping ? { id: grouping.id, version: grouping.version, scope: grouping.scope, members: grouping.members } : null,
      noticeIds: group.noticeIds ?? [],
      componentStatus: component,
      custody: custodyEv ? provenanceOf(custodyEv) : null,
      deviceSlots: (group.targetKeys ?? []).concat(group.componentTargetKeys ?? [], group.custodyTargetKey ? [group.custodyTargetKey] : [])
        .map((k) => period.catalog.targets.find((t) => t.key === k))
        .filter(Boolean)
        .map((t) => ({ deviceId: t.deviceId, slot: t.slot, kind: t.kind, label: t.label })),
      status,
      verdict,
      timeliness,
      lockedConclusion,
      evidenceKeys: relatedEvidences.map((e) => e.key),
      provenance,
      lateReviewIds: state.lateReviews.filter((lr) => lr.periodId === periodId && (lr.groupId === group.groupId || (lr.noticeId && group.noticeIds?.includes(lr.noticeId)))).map((lr) => lr.id),
    };
  });

  const lateReviews = state.lateReviews.filter((lr) => lr.periodId === periodId);
  const makeupRequests = Object.values(state.makeupRequests).filter((r) => r.periodId === periodId);
  return {
    id: opts.sheetId ?? `SHEET-${periodId}`,
    periodId,
    building: state.building,
    mode: period.mode,
    locked: !!opts.lock,
    createdAtClock: clock,
    lockedAtClock: opts.lock ? clock : null,
    createdAtWall: new Date().toISOString(),
    fromWorker: opts.fromWorker ?? null,
    toWorker: opts.toWorker ?? null,
    handedAtClock: opts.lock ? clock : null,
    window: { ...period.window, readBy: period.timelinessDeadline, overwriteAt: period.overwriteAt },
    rows,
    lateReviewIds: lateReviews.map((lr) => lr.id),
    makeupRequestIds: makeupRequests.map((r) => r.id),
    summary: {
      jointComplete: rows.filter((r) => r.status === STATUS.JOINT_COMPLETE).map((r) => r.groupId),
      confirmed: rows.filter((r) => r.status === STATUS.CONFIRMED).map((r) => r.groupId),
      partial: rows.filter((r) => r.status === STATUS.PARTIAL).map((r) => r.groupId),
      issued: rows.filter((r) => r.status === STATUS.ISSUED).map((r) => r.groupId),
    },
    boundaryNote: 'received/notice 签发材料只证明到达终端；任何确认都必须对应期次、岗位与终端当时知道的分组范围；旧回执不跨期、不跨分组版本解释。',
  };
}

/** 外院收件与已知告知的关联判定：决定走「迟来复核」还是「新一轮补办确认」。 */
export function correlateYardEntry(state, entry) {
  const body = entry.body ?? {};
  const ids = Array.isArray(body.noticeIds) ? body.noticeIds : [];
  let notice = ids.map((id) => state.notices[id]).find(Boolean);
  if (!notice && body.noticeId) notice = state.notices[body.noticeId];
  if (!notice) return { matched: false };
  const period = state.periods[notice.periodId];
  const sheet = findLockedSheet(state, notice.periodId);
  const deadline = period?.timelinessDeadline ?? null;
  const eventAt = typeof body.at === 'number' ? body.at : null;
  const lateByTime = deadline != null && eventAt != null && eventAt > deadline;
  const rowDone = sheet?.rows?.some((r) => r.noticeIds?.includes(notice.noticeId) &&
    (r.status === STATUS.CONFIRMED || r.status === STATUS.JOINT_COMPLETE));
  const frozenUnresolved = !!sheet?.locked && !rowDone;
  const action = frozenUnresolved || lateByTime ? 'late' : 'confirm';
  return {
    matched: true, action, notice, period, sheet,
    reason: action === 'late'
      ? (frozenUnresolved ? '该期交班单已锁定且此告知未获确认，补来件只能作迟来复核' : `实际时刻 ${eventAt} 已超过当期截止 ${deadline}`)
      : '属于进行中的新一轮告知，作为当期真实群组确认入账',
  };
}

/** 从已锁定交班单推导唯一的待交班补办请求目标（只含仍未证实的群组）。 */
export function deriveMakeupTargets(sheet) {
  return sheet.rows
    .filter((r) => r.status === STATUS.ISSUED || r.status === STATUS.PARTIAL)
    .map((r) => ({
      groupId: r.groupId,
      groupingId: r.groupingId,
      periodId: sheet.periodId,
      noticeIds: r.noticeIds,
      kind: r.kind,
      reason: r.status === STATUS.PARTIAL ? '联合组证据不全，需新的补通知重新取得群组确认' : '当期仅已发、窗口内未取得对应回执，需补办',
      preferredDeviceId: r.deviceSlots?.find((d) => d.kind === 'ack' || d.kind === 'joint-component')?.deviceId
        ?? r.deviceSlots?.[0]?.deviceId ?? null,
    }));
}

function esc(s) {
  return String(s ?? '').replace(/[|]/g, '\\|').replace(/\n/g, ' ');
}

/** 把交班单渲染成安全办公室可读的 Markdown 交班信息。 */
export function sheetMarkdown(view) {
  const sheet = view.sheet ?? view;
  const lateReviews = view.lateReviews ?? [];
  const requests = view.makeupRequests ?? [];
  const lines = [];
  lines.push(`# 巡查演练交班单 · 楼号 ${sheet.building} · 第 ${sheet.periodId} 期`);
  lines.push('');
  lines.push(`- 交班状态：${sheet.locked ? `已锁定交接（时钟 ${sheet.handedAtClock}）` : '草稿（尚未正式交接）'}`);
  if (sheet.fromWorker || sheet.toWorker) {
    lines.push(`- 岗位交接：${sheet.fromWorker ?? '（未填交班人）'} → ${sheet.toWorker ?? '（未填接班人）'}`);
  }
  lines.push(`- 读取窗口：配额 ${sheet.window.used}/${sheet.window.quota}，读取截止 readBy=${sheet.window.readBy}，覆盖点 overwrittenAt=${sheet.window.overwriteAt}，窗口状态=${sheet.window.status}`);
  lines.push('');
  lines.push('## 一、告知单当时分组（按真实交接冻结，下轮换组不回溯）');
  for (const row of sheet.rows) {
    const g = row.grouping;
    lines.push(`- **${row.groupId}**（${row.kind === 'joint' ? '联合组' : '独立组'}，分组版本 ${g?.version ?? '?'}）：${g?.scope ?? row.label}`);
    if (g?.members?.length) lines.push(`  - 当时范围人员：${g.members.join('、')}`);
  }
  lines.push('');
  lines.push('## 二、逐组实际接收结论');
  lines.push('| 群组 | 当时分组 | 渠道/物理位置 | 状态 | 结论 | 证据来源（期/岗/终端代次/实际时刻） |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const row of sheet.rows) {
    const places = row.deviceSlots.map((d) => `${d.deviceId}:${d.slot}`).join('、') || '—';
    const noticeLabel = (row.noticeIds ?? []).length ? `告知 ${row.noticeIds.join('、')}` : '无对应告知编号';
    const prov = row.provenance.map((p) =>
      `${p.source}/${p.deviceId} slot${p.slot} boot${p.boot ?? '?'} epoch${p.epoch ?? '?'} 实际@${p.eventAt ?? '?'} 读入@${p.capturedAtClock ?? '?'}`).join('<br>') || '无（仅有签发/收件到达）';
    lines.push(`| ${esc(row.groupId)}<br><span class="muted">${esc(noticeLabel)}</span> | v${row.grouping?.version ?? '?'} | ${esc(places)} | ${row.status} | ${esc(row.verdict)} | ${esc(prov)} |`);
    if (row.kind === 'joint') {
      const comps = Object.entries(row.componentStatus).map(([nid, ok]) => `${nid}=${ok ? '已确认' : '缺'}`).join('，');
      lines.push(`| └ 组成核对 | | ${esc(comps)}；岗位实接=${row.custody ? '已取得' : '未取得'} | | | |`);
    }
    if (row.lockedConclusion) lines.push(`| └ 锁定结论 | | | ${esc(row.timeliness)} | ${esc(row.lockedConclusion)} | |`);
  }
  lines.push('');
  lines.push('## 三、迟来确认复核（按实际时刻写入，不改变原超时结论）');
  if (!lateReviews.length) lines.push('（无）');
  for (const lr of lateReviews) {
    lines.push(`- [${lr.id}] ${lr.source} 来件：${lr.groupId} / ${lr.noticeId ?? '?'}，字段实际时刻 at=${lr.eventAt ?? '?'}，复核入账时钟=${lr.clockAt ?? '?'}；关联判定：${lr.reason}`);
    lines.push(`  - 原交班结论保持：${lr.originalConclusion ?? '（见锁定交班单）'}`);
  }
  lines.push('');
  lines.push('## 四、待交班补办请求（同一请求核对谁接到补办）');
  if (!requests.length) lines.push('（无）');
  for (const req of requests) {
    lines.push(`- **${req.id}**（源于 ${req.periodId}，状态 ${req.status}）：${req.reason}`);
    for (const t of req.targets) {
      lines.push(`  - 补办对象：${t.groupId}（新分组 ${t.groupingId} → 新期 ${t.newPeriodId} / 新告知 ${t.newNoticeId}，渠道 ${t.deviceId}）状态=${t.status}`);
    }
  }
  lines.push('');
  lines.push(`> 边界：${sheet.boundaryNote}`);
  return lines.join('\n');
}
