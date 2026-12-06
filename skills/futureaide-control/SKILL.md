---
name: futureaide-control
description: 调度子代理。
---

调度子代理。全部工具前缀 `FAC_`，直接调用；仅改运行时配置时读 [REFERENCE.md](REFERENCE.md)。

- 派发：`FAC_run({ name, message, target?, model?, effort?, worktree?, workdir?, baseSha? })` 或 `{ tasks }`；同 `name` 续用，并行换 `name`。
- 等待：派发后关宿主超时，后台跑一次回执里的 `wakeCmd`；多批在途时合并成一条覆盖全部的等待命令。
- 查管：`FAC_team({})` 查成员，`action` 可选 `status`/`inspect`/`stop`/`kick`/`merge`/`resume`/`reparent`/`adopt`/`priority`；先 `inspect(view="changes")` 审查隔离改动再 `merge`；答问用 `FAC_answer`。
- 子代理：遇阻调 `FAC_ask({ message })` 停步，完工调 `FAC_report({ message, final: true })`。
