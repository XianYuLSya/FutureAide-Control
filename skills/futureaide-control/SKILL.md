---
name: futureaide-control
description: 调度子代理。
---

调度子代理。工具前缀 `FAC_`，直接调用；改配置或预设时读 [REFERENCE.md](REFERENCE.md)。

- 派发：`FAC_run({ name, message })` 或 `{ tasks: [{ name, message }] }`；`name` 用预设名或「预设名+数字」套用配置，同 `name` 续用，并行换 `name`。
- 等待：派发后关宿主超时，后台跑一次回执里的 `wakeCmd`；多批在途时合并成一条覆盖全部的等待命令。
- 查管：`FAC_team({})` 列成员，按需传 `action` 查状态/详情或控队；答问用 `FAC_answer`。
- 子代理：遇阻调 `FAC_ask({ message })` 停步，完工调 `FAC_report({ message, final: true })`。
