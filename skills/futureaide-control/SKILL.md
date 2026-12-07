---
name: futureaide-control
description: 调度子代理。
---

调度子代理。工具前缀 `FAC_`，直接调用；改配置预设时读 [REFERENCE.md](REFERENCE.md)。

- 派发：`FAC_run({ name, message })`，`name` 用预设名加可选数字编号（如 `worker1`）套用预设；同 `name` 续用（含恢复已停成员），并行换 `name` 并发调用。
- 插队：`FAC_say({ name, message })` 直接插队发给已有成员。
- 等待：派发后关宿主超时，后台跑一次回执里的 `wakeCmd`。
- 查管：`FAC_team({})` 默认列成员，传 `action` 做 `inspect`/`stop`/`delete`/`merge`/`reparent`；答问用 `FAC_answer`。
- 子代理：遇阻调 `FAC_ask({ message })` 停步，完工调 `FAC_report({ message, final: true })`。
