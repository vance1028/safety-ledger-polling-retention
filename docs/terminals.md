# 合成终端通讯

台架只开放本机地址。JSON 行用 UTF-8 换行分隔，binary 以前置两字节大端长度分隔，udp 以一个 UDP 报文承载一条 UTF-8 JSON。最大载荷 16384 字节。TCP 数据块不代表消息边界。

设备端可用 hello，UDP 用 listen 注册接收推送；请求以 id 配对收件回应。received 只证明接到请求，真实观测单独推送。设备事件外层是 device、at、boot、index、kind、body，设备重启后 index 重新起算。read 可带 boot 和 after，结果给剩余 events、近期 receipts 和 gap。同一条历史读回口径不能跨代次解释。body 中各设备的真实时间应按下面的现场字段解释。

现场控制端用 JSON 行。advance 带 to 时钟发送已有观察；inject 指定 device、kind 和 body 可送入新的观察；isolate、resume、restart、drop-reply 可作用在单一设备。commands 查询设备已经收到的请求及收到时的设备代次。params 使用台架 fixtures/session.json 的 parameters，已有来件仅用于本地合成联调。

## 现场来件

notice 报 unit、generation、round、audience、received；ack 报 panel、epoch、slot、group、actual、noticeIds、at；custody 报 worker、zone、epoch、handoff、accepted。readSlots 是下一轮覆盖前可以真正读出的 slot 合计。旧终端没有跨代次的历史回读。台架的 injection 来件为模拟现场反馈。

有限回执不经推送或通用 history 交出。向对应终端发 op=read-slot、id 和 slot 可读取指定的物理位置，岗交凭据采用 slot=custody。每次接收读请求消耗一个本轮配额，即使目标槽没有相应内容。普通观察与命令收件事件仍可回读。模拟时钟超过 readBy 以后，读上述位置返回 slot-unavailable。硬件来件只是当时的材料，不生成作业签收。

联合组需要收到 n2-a、n2-b 两个组成消息，单个槽 actual 只表示这个组成消息有现场确认。两个位置和实际接任都可组合时才可能确定完整轮次。
