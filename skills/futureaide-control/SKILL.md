---
name: futureaide-control
description: 派发任务、等待结果并管理本地子代理。
---

# FutureAide Control

- 直接调用工具，无需读取 `REFERENCE.md` 或单个工具的 JSON schema。仅修改运行时配置时阅读 [REFERENCE.md](REFERENCE.md)。每个受管 CLI 都须绑定代理端口或 URL，或显式选择 `direct`。
- 派发后关闭宿主超时，在后台运行返回的 `wakeCmd` 一次。后续派发超出等待范围时，改用一条覆盖全部在途任务的等待命令。
- 先审查隔离改动，再按成员 `name` 调用 `action: "merge"` 合并。
- `fac_run({ name, message, ...options } | { tasks: [{ name, message, ...options }], ...options })` 每项任务都要显式指定 name 和非空 message。沿用同一 name 可保留绑定，并行任务使用不同的 name。可选项有 target?、model?、effort?、lifetime?、priority?、worktree?、workdir? 和 baseSha?（需启用工作树）。受管 CLI 还可指定 mode（queue、urgent 或 steer）。
- `fac_wait({ name?: string | string[], after?, barrier?: "any" | "all", timeout_seconds? })` timeout_seconds 取 0 至 45。继续等待时将 nextCursor 传给 after。
- `fac_answer({ name, message, question_id? })` 省略 question_id 时，回答最早待答的问题。
- `fac_list({ name?, state? })`
- `fac_board({ limit?, after_seq? } | { message, mentions?, urgent? })`
- `fac_team({ action: "kick", name: string | string[], keep_children?, discard_worktree? } | { name, ...actionArgs })` 其余 actionArgs 可取 { action: "stop" | "merge" }、{ action: "reparent", parent }、{ action: "resume", message?, model?, effort? }、{ action: "adopt", parent?, message? } 或 { action: "priority", priority, subtree? }。
- `fac_status({})`
- `fac_inspect({ name, view?, max_messages?, task?, offset?, limit? })` view 可取 summary、messages (max_messages?)、changes (task?) 或 report (task?, offset?, limit?)。
- `ask_parent({ message })` 遇阻需要上级决定时提问。
- `report_parent({ message, final?: boolean })` 完成任务时调用 report_parent({ message, final: true })。汇报进度时省略 final 或传 false。
