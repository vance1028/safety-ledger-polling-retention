# 值班告知与轮值服务 · 设计与核对

本服务是 [终端通讯](terminals.md) 台架之上的业务层，回答安全办公室关心的三件事：**发给谁、值守期内是否真的收到、下一班还能继续核实什么**。全部为本地合成，不接真实告警。

## 1. 进程与端口

| 进程 | 入口 | 默认端口 | 职责 |
| --- | --- | --- | --- |
| 终端台架 | `tools/fixture.mjs`（`npm run bench`） | 随机，首行 JSON 公布 | 5 个合成终端 + 现场控制端；真实 TCP/UDP 报文与读槽配额 |
| 外院端 | `src/yard-server.mjs`（`npm run yard`） | 8788（`--port 0` 随机） | 按人员群组登记纸卡/按钮确认；JSONL 持久化收件箱；可选把来件 `inject` 进台架 |
| 值班台 | `src/desk-server.mjs`（`npm run desk`） | 8787（`--port 0` 随机） | 轮次/告知/读窗计划/核验/交班单/迟来复核/补办；HTTP API + `web/desk.html`；原子台账 |

地址发现顺序：`--bench-state` / `--bench-addresses` / `BENCH_STATE` / `BENCH_ADDRESSES` → `.runtime/bench.addresses.json`（`npm run bench` 标准启动写出）→ `--spawn-bench` 或默认自动托管台架子进程。`scripts/verify.mjs` 与测试一律使用 `--port 0` 与隔离的 `.runtime/verify/*`、临时台账，互不干扰。

## 2. 状态模型（`src/model.mjs` + `src/ledger.mjs`）

- **Period（期次/轮次）**：如材料期 `r8`、下轮 `r9`、验收新期 `r-new`。持有 `timelinessDeadline`（r8=41 读截止；r9 补办=63 repeatBy）与 `window {quota, used, status}`。
- **GroupingSnapshot（当时分组冻结）**：`g-<期>-<群组>-v<版本>`，含 scope 与成员名册（`config/groups.json`）。告知单只绑定自己那份；r8 `wing3` 是 v1 三人，r9 `wing3` 是 v2 两人，证据与结论不跨快照。
- **Notice（告知条目）**：全局唯一 `noticeId`（`n2-a`、`n5`、`n9-wing3-makeup`、`n9-unknown`…），绑定期、群组快照、目标终端与物理槽、签发代次。
- **Target（读取目录）**：`target:<device>:<slot>`；`slot='custody'` 是岗位实接凭据。材料期目录由 `buildScenarioSpec(fixture)` 从参数与原始来件**解释**得到（只决定“去哪读、预期什么”，不充当确认）。
- **Evidence（证据）**：只来自真实 `read-slot` 核验通过（键 `slot:<device>:boot<boot>:idx<index>`，天然去重）或外院同步的群组收件（键 `yard:<entryId>`）。每条带 `periodId / noticeId / groupId / groupingId / deviceId / slot / boot / epoch / body / eventAt(字段实际时刻) / capturedAtClock(读入时钟)`。
- **ReadPlan / ReadLog**：计划是有序目标列表，成本=目标数，不得超过窗口配额；每次读（含空槽、不可用）留日志。
- **Sheet（交班单）**：`handover` 时由 `buildSheet` 生成并**深存为锁定快照**；之后新增的迟来记录只进 `lateReviews` 附记与视图，不改快照行结论。
- **LateReview（迟来复核）**：外院来件若关联到已锁定且该行未证实的期，或 `body.at > timelinessDeadline`，记为 late，保留 `originalConclusion/originalTimeliness`。
- **MakeupRequest（待交班补办请求）**：从锁定交班单中所有 `issued/partial` 行派生，**一个请求包含全部补办目标**（r8 分支只有 wing3）。派发时才创建 r9 期与 v2 分组、新告知并逐条真实发送；回读确认后目标与请求状态 `pending→dispatched→confirmed/partial`，全 confirmed 即 `canContinue`。
- **Dispatch**：每次实发生成唯一命令 id，保存设备 `received` 回应，并以控制端 `commands` 中 `request.id` 交叉核实设备收到时的 boot；`drop-reply` 导致无回应也能被 commands 证实。

台账 JSON 每次变更原子落盘（tmp+rename）；外院收件箱是追加 JSONL。值班台进程被杀/重启后状态完整恢复。

## 3. 判定规则

- 单组告知：存在匹配 `noticeId` 且 `body.actual===true`、群组/槽位/设备一致的 ack 证据 → `confirmed`。
- 联合组（wing3）：`n2-a@outside:2` 与 `n2-b@outside:3` 两个连续位置都确认，**且** `shift:custody` 返回 worker B / zone wing3 / accepted 的岗位实接 → `joint-complete`；仅有部分 → `partial`；否则 `issued`。
- 设备 `received`、材料里的 `notice.received`、命令收件回执都**不是**群组确认。
- 读窗：台架在 `sceneTime > readBy` 或全局读配额耗尽时对 `read-slot` 回 `slot-unavailable`（不扣配额）；每次正常 slot 回应扣一次配额（即使 event 为空）。服务按同一口径记账并在计划层拦截超额。
- 跨代次：`read` 带旧 `boot` 时台架回 `gap:true`、events/receipts 为空；旧楼层端 `receipts` 容量为 1，只留最后一个命令编号——服务测试用真实端口验证。

## 4. 需求 → 验证追溯

| 任务要求 | 落点 | 自动验证 |
| --- | --- | --- |
| 建轮次、发动两端真实告知 | `createRound/addNotice/launchNotice` + `wire-client` 真实端口 | `test/scenario.test.mjs`、`scripts/verify.mjs` A/B/C |
| 唯一读窗三回执 vs 联合三要素取舍 | `buildScenarioSpec` presets、`createReadPlan`、`executePlan` | `test/domain.test.mjs`、verify A/B |
| 组合完整才证明收到；半份不推测 | `evaluateCatalogGroups` 合取 | domain “交班单判定”、verify A/B |
| 已证实可交班；待看回执可对应期/岗/范围 | `buildSheet` provenance + 锁定快照 | scenario 37 项检查、HTTP 测试 |
| 当时分组冻结、换组后旧回执不算新人 | GroupingSnapshot v1/v2 + 证据绑定 | scenario B 分组断言、domain 关联测试 |
| 迟来按实际时刻写入、不改超时结论 | `correlateYardEntry` + `LateReview` | domain “迟来关联”、verify A/B |
| 同一待交班请求核对补办对象与回读续办 | `createMakeupRequest/dispatchMakeup` + yard sync | scenario B、verify B |
| 两现场独立发送不冲突内容 | 通用 `addNotice/launchNotice`（r9 floor patrol） | scenario B、verify B commands 断言 |
| 分别启动值班台/外院端；停机收确认/给待交；重接 | 两个 server 入口 + JSON/JSONL 持久化 + 重启同一台账 | `scripts/verify.mjs` B 段杀进程/重启 |
| 再通知实发并产生新确认；回放不算 | 唯一命令 id + commands 核实 + 事件 index/证据键去重 | scenario B/C、verify B/C |
| 新楼层端 + 资料外告知完整路径 | 生成 `floor-new` 夹具 + `n9-unknown` | scenario C、verify C（36 项全过） |
| 不连真实告警 | 仅绑定 127.0.0.1，无外部依赖/外联 | 代码审查；`npm test`/`npm run verify` 全本地 |

## 5. 对既有台架的兼容改动

`tools/fixture.mjs` 仅两处增量，不改变既有协议与三个原测试：

1. 控制端新增只读 `{op:'clock'}` → `{type:'clock', at:sceneTime}`，供值班台重连校准时钟。
2. 直接以无参数方式运行（`npm run bench`）时，除首行地址 JSON 外，额外写 `.runtime/bench.addresses.json`；带显式夹具参数的隔离实例（验收/测试）不写。
