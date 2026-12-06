# 分层告知终端的回执耐久性与轮值交接

供回执捕获和实际人员交班使用的本机合成台架。从 [终端通讯](docs/terminals.md) 可以查来件格式、操作端，以及现有材料各自的作用。

使用 Node.js 22.14.0，无第三方依赖。运行 `npm test` 检查本机端口和设备通信。`npm run fixture` 启动终端并在首行公布各端口。用 Ctrl+C 停止。`fixtures/session.json` 描述现场配置和原始来件。
