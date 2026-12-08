#!/usr/bin/env node
// 值班台命令行：npm run demo 走完整叙事；也可直接查看某期交班单/台账快照。
import { readFile } from 'node:fs/promises';
import { runDemo } from './scenario.mjs';
import { sheetMarkdown } from './model.mjs';

const [command, ...rest] = process.argv.slice(2);

function usage() {
  console.log(`用法：
  node src/cli.mjs demo                 本地完整演示（A 保组合 / B 先独立+补办+停机续接 / C 新楼层端新告知）
  node src/cli.mjs sheet <ledger.json> <periodId> [--md]
  node src/cli.mjs state <ledger.json>
`);
}

async function main() {
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    usage();
    return;
  }
  if (command === 'demo') {
    const result = await runDemo({ verbose: true });
    console.log('\n================ 分支 B：r8 交班单（含迟来复核附记与补办请求） ================');
    console.log(result.views.B.markdown);
    console.log('\n================ 分支 C：新楼层端 · 资料外新轮次交班单 ================');
    console.log(result.views.C.markdown);
    console.log(`\n✅ 演示完成：${result.checks.length} 项端到端检查全部通过。`);
    return;
  }
  if (command === 'state') {
    const file = rest[0] ?? '.runtime/desk-ledger.json';
    const state = JSON.parse(await readFile(file, 'utf8'));
    console.log(JSON.stringify({
      clock: state.clock, policy: state.policy,
      periods: Object.values(state.periods).map((p) => ({ id: p.id, status: p.status, window: p.window, groups: p.catalog.groups.length, notices: p.noticeIds.length })),
      notices: Object.values(state.notices).map((n) => ({ noticeId: n.noticeId, period: n.periodId, group: n.groupId, device: n.deviceId, status: n.status })),
      evidences: Object.values(state.evidences).map((e) => ({ key: e.key, period: e.periodId, group: e.groupId, notice: e.noticeId, source: e.source, at: e.eventAt })),
      sheets: Object.values(state.sheets).map((s) => ({ id: s.id, period: s.periodId, locked: s.locked, summary: s.summary })),
      lateReviews: state.lateReviews.map((l) => ({ id: l.id, period: l.periodId, group: l.groupId, notice: l.noticeId, eventAt: l.eventAt })),
      makeupRequests: Object.values(state.makeupRequests).map((r) => ({ id: r.id, period: r.periodId, status: r.status, targets: r.targets.map((t) => `${t.groupId}:${t.status}`) })),
    }, null, 2));
    return;
  }
  if (command === 'sheet') {
    const [file, periodId, ...flags] = rest;
    const state = JSON.parse(await readFile(file ?? '.runtime/desk-ledger.json', 'utf8'));
    const sheets = Object.values(state.sheets).filter((s) => s.periodId === periodId).sort((a, b) => b.createdAtClock - a.createdAtClock);
    const sheet = sheets[0] ?? null;
    if (!sheet) { console.error(`台账中没有期次 ${periodId} 的交班单（可用 state 查看）`); process.exitCode = 1; return; }
    const lateReviews = state.lateReviews.filter((l) => l.periodId === periodId);
    const makeupRequests = Object.values(state.makeupRequests).filter((r) => r.periodId === periodId);
    if (flags.includes('--json')) console.log(JSON.stringify({ sheet, lateReviews, makeupRequests }, null, 2));
    else console.log(sheetMarkdown({ sheet, lateReviews, makeupRequests }));
    return;
  }
  usage();
  process.exitCode = 1;
}

main().catch((err) => {
  console.error('\n✗ 命令执行失败：', err.message);
  process.exit(1);
});
