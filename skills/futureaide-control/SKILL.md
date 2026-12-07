---
name: futureaide-control
description: 调度子代理。
---

调度子代理。工具前缀 `FAC_`，直接调用；改配置预设时读 [REFERENCE.md](REFERENCE.md)。

- 派发：`FAC_run({ name, message })`，`name` 用预设名加可选数字编号（如 `worker1`）套用预设；同 `name` 续用，并行换 `name` 并发调用。
- 等待：派发后关宿主超时，后台跑一次回执里的 `wakeCmd`。
- 查管：`FAC_team({})` 列成员，按需传 `action` 查状态/详情/控队；答问用 `FAC_answer`。
- 子代理：遇阻调 `FAC_ask({ message })` 停步，完工调 `FAC_report({ message, final: true })`。
