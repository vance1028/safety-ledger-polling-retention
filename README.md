# 分层告知演练 · 本地值班告知与轮值服务

在 [合成终端台架](docs/terminals.md) 之上构建的 Node.js 本地演练服务：值班员可以建轮次、向楼层端与外院端**真实发起告知**、在唯一回执读窗内做取舍、办理岗位交接、复核迟来确认、从同一个待交班请求驱动补办。全部通信只走 `127.0.0.1` 本机端口与合成报文，**不连接任何真实告警或外部服务**。

- 运行时：Node.js 22.14.0（见 `.nvmrc`），**零第三方依赖**，纯 ESM。
- 既有台架 `tools/fixture.mjs` 提供五类终端（`floor` 楼层旧端 / `outside` 外院面板 / `passes` UDP 通行端 / `shift` 岗位终端 / `proof` 举证端）与现场控制端；本服务通过真实 TCP 行帧、二进制长度帧、UDP 与它们通信。
- 领域规则、接口与验收映射见 [docs/service.md](docs/service.md)。

## 一键验证

```bash
npm test          # node:test 全套：台架协议、领域不变量、读窗时间边界、完整叙事、HTTP/外院闭环
npm run verify    # 真实子进程验收：启动台架/外院端/值班台，跑完 A/B/C 三条路径，36 项检查
npm run demo      # 进程内完整叙事，打印两份交班单与全部检查结果
```

`npm run verify` 会在 `.runtime/verify/` 下保留每次运行的台账、外院收件箱与地址文件（已 gitignore），退出码非 0 表示有检查失败。

## 分别启动三个本地进程

两个现场端与值班台可以独立启动、分别启停；值班台停机期间，外院端仍持久化群组确认，台架也继续保存已送达的来件，值班台重接后再同步复核。

```bash
# 终端 1：合成终端台架（所有设备 + 控制端）。首行打印端口 JSON，
# 并把地址写入 .runtime/bench.addresses.json 供下面两个进程自动发现。
npm run bench            # 等价于原 npm run fixture

# 终端 2：外院端（纸卡/按钮按人员群组登记确认的独立服务 + 小控制台）
npm run yard             # http://127.0.0.1:8788

# 终端 3：值班台（JSON API + 中文控制台）。
# 自动发现 .runtime/bench.addresses.json；若台架未运行，会自动托管一个台架子进程。
YARD_URL=http://127.0.0.1:8788 npm run desk
# 控制台：http://127.0.0.1:8787
```

也可以显式指定地址（验收脚本就是这样做的）：

```bash
node src/desk-server.mjs --port 8787 \
  --ledger .runtime/my-ledger.json \
  --fixture fixtures/session.json \
  --bench-state .runtime/bench.addresses.json \
  --yard-url http://127.0.0.1:8788
node src/yard-server.mjs --port 8788 --data-dir .runtime/yard \
  --bench-state .runtime/bench.addresses.json
```

值班台控制台覆盖：推进模拟时钟、两种读窗方案一键执行、生成/下载 Markdown 交班单、岗位交接、创建并派发补办、同步外院收件、新建轮次/分组/告知并真实实发、模拟现场确认注入与回读、查看派发与证据台账。

命令行也可直接查看台账：

```bash
node src/cli.mjs demo
node src/cli.mjs state .runtime/desk-ledger.json
node src/cli.mjs sheet .runtime/desk-ledger.json r8
```

## 当前材料期 r8 的关键事实（来自 `fixtures/session.json`）

模拟时钟与读窗策略：配额 `slots.available = 3`（下一轮覆盖前全部终端合计只能真实读出 3 个 slot）、`readBy = 41`（之后 `read-slot` 返回 `slot-unavailable`）、`overwrittenAt = 44`；迟来收件起点 `intake.at = 42`，补办截止 `intake.repeatBy = 63`。

| 群组 | 告知/组成 | 真实读取位置 | 证实条件 |
| --- | --- | --- | --- |
| `wing3`（联合组） | `n2-a`、`n2-b` 两份组成 | `outside` 槽 **2**、槽 **3**（两个连续位置） | 两个 ack 都核实 **且** `shift` 的 `slot=custody` 取得 worker **B** 对 zone `wing3` / handoff `w5` 的实接凭据 —— 共消耗 3 次读配额，才判定 `joint-complete` |
| `wing5`（独立） | `n5` | `passes`（UDP）槽 4 | 单条 `actual:true` 且 noticeId/群组匹配 |
| `yard`（独立） | `y3` | `floor`（楼层旧端）槽 5 | 同上；ack epoch=9 对应楼层签发代次 |
| `repair`（独立） | `r8` | `proof`（binary）槽 6 | 同上 |

另有 `wing1 / old-head / proof c1` 是**上一期已了结**的无关材料（`parameters.prior`、`released`），不得充作本期 wing3 的岗位证据。

### 唯一读窗的两种取舍（服务都提供并由验收覆盖）

- **方案 A `combined` —— 保住组合回执**：依次读 `outside:2 → outside:3 → shift:custody`。同一份锁定交班单明确列出 `wing3 已收到完整提示`，证据带期次/岗位/终端 boot 与 epoch/实际时刻；`wing5、yard、repair` 因配额用尽保持「仅已发」。时钟过 41 后补到的 `wing5` 纸卡只写迟来复核，不回改锁定结论。
- **方案 B `simple` —— 先搬三条独立回执**：依次读 `passes:4 → floor:5 → proof:6`，三个小组各自得到可靠确认并可交班；`wing3` 没有任何当期槽位证据（连半份都不采作结论），从交班单派生**唯一一个待交班补办请求 `MK-001`**（对象仅 wing3）。值班台停机期间外院端仍收到 r8 的迟来 `n2-a`（at=42）并持久化；值班台用同一台账重启、同步后只记迟来复核，r8 wing3 原结论不变。重接后从 `MK-001` 在 **r9 新分组快照 v2**（人员与 r8 v1 不同）下对 `n9-wing3-makeup` 真实派发，外院产生全新按钮确认（at=50），回读入账后请求 `confirmed`，下一班才可继续；重复同步/历史重放不产生新确认。楼层端同时可独立发送不冲突的 `n9-floor-patrol`，它不在补办请求的收件名单内。
- **方案 C —— 新楼层端 + 资料外新告知**：用只含新设备 `floor-new`（binary，boot 11）、`events: []` 的生成夹具启动第二个台架；值班台建 `r-new` 期与 `night9` 分组、发资料中不存在的告知 `n9-unknown`，真实收到 `received` 且控制端 `commands` 交叉核实到 boot=11；注入槽 1 ack 与新工位 `C-new` 的 custody 后经 `read-slot` 核实；新工位同代次 `read` 可回读局部岗交接，旧 boot 读回 `gap:true` 且无 receipts（跨代次不解释）。再次通知 `n9-unknown-2` 产生新命令与新设备事件（index 递增）；重放旧槽去重，不冒充新确认。

## 核心不变量（代码强制 + 测试锁定）

1. `received`/`notice` 签发材料只证明请求到达终端；群组是否收到只由匹配的 `ack`（`actual:true` + noticeId + group + slot/device）或外院按群组的持久确认证明。
2. 联合组是纯合取：两个连续位置 + 一条岗位实接缺一不可；半份证据只能是 `partial`，不得推测已通知谁。
3. 每条证据都绑定 `期次 periodId / 交班群组与冻结分组 groupingId / 岗位与终端（device、boot、slot、epoch、当时已知范围）/ 字段实际时刻 eventAt 与读入时钟`。
4. 告知单的当时分组在交接时深存为锁定快照；下一轮采用不同分组后，r8 旧回执永远不能满足 r9 新告知或新成员。
5. 迟来确认按 `body.at` 实际时刻写入 `lateReviews`；锁定交班单的结论不可变，迟来件只进附记。
6. 读窗配额与 `readBy` 由真实台架强制执行；服务侧计划成本不得超过配额，`slot-unavailable` 后不继续当作可读。
7. 每次再通知使用全新命令 id 并经控制端 `commands` 核对；确认事件按设备事件 `(device,boot,index)` 或外院条目 seq 去重，历史回放不生成新确认。
8. 台账原子落盘（`.runtime/*.json`），外院收件 JSONL 追加；进程重启后可续接。

## HTTP API（值班台）

| 方法与路径 | 作用 |
| --- | --- |
| `GET /api/health`、`GET /api/state` | 健康检查 / 全量台账快照 |
| `GET /api/sheet?period=r8` | 交班单视图（锁定快照 + 迟来附记 + 补办请求 + Markdown） |
| `POST /api/clock/advance` `{to}` / `POST /api/clock/resync` | 推进台架模拟时钟 / 重连后校准 |
| `POST /api/rounds` | 建新轮次 `{id,mode,timelinessDeadline}` |
| `POST /api/groupings` | 冻结某期某群组的当时分组 `{periodId,groupId,version,members,scope}` |
| `POST /api/notices` | 登记告知单条目（含目标终端与物理槽） |
| `POST /api/dispatch` `{noticeId}` | 向真实终端实发告知并交叉核实 commands |
| `POST /api/read-plans` | 建读窗计划 `{periodId,strategy:'combined'|'simple'}` 或 `{targets:[{deviceId,slot}]}` |
| `POST /api/read-plans/:id/execute` | 逐目标真实 `read-slot` 并核验入账 |
| `POST /api/handover` `{periodId,fromWorker,toWorker}` | 锁定并生成交班单、登记岗位交接 |
| `POST /api/window/close` | 关闭读窗 |
| `POST /api/makeup` `{periodId}` | 从锁定交班单派生**唯一**待交班补办请求 |
| `POST /api/makeup/:id/dispatch` | 在下一轮按请求目标实发补办 |
| `POST /api/yard/sync` | 从外院端拉取新收件并分类（迟来 / 新一轮确认） |
| `POST /api/bench/inject`、`POST /api/bench/restart`、`GET /api/bench/commands` | 演练控制：注入现场观察 / 重启设备代次 / 核对设备已收请求 |
| `POST /api/device/read-slot`、`POST /api/device/read` | 诊断级直读 |

外院端 API：`GET /api/health`、`GET /api/inbox?since=N`、`POST /api/confirm`（`{group,channel:'paper'|'button',noticeIds,at,slot,epoch,device}`）。

## 目录

```
src/model.mjs          纯领域：材料解析、读计划、核验、交班单、迟来关联、补办推导、Markdown
src/wire-client.mjs    真实协议客户端（line/binary/udp；设备按 id 配对，控制端 FIFO）
src/ledger.mjs         原子 JSON 台账 + 审计
src/service.mjs        编排门面：发送/读窗/交接/迟来/补办/同步/视图
src/desk-server.mjs    值班台 HTTP 服务与参数入口
src/yard-server.mjs     外院端独立进程（JSONL 收件箱 + 注入台架）
src/bench-process.mjs  台架子进程托管/地址文件
src/scenario.mjs        三分支端到端叙事（demo 与测试共用）
src/cli.mjs            demo/state/sheet 命令
web/desk.html          值班台中文控制台
config/groups.json     各期群组冻结名册（r8 v1 / r9 v2 等）
test/                  原有台架测试 + 领域/场景/HTTP 测试
scripts/verify.mjs     真实子进程验收（npm run verify）
tools/fixture.mjs      合成终端台架（仅新增只读 clock 控制 op 与标准启动地址文件）
fixtures/session.json  现场配置与原始来件材料
```
