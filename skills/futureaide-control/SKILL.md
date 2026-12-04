---
name: futureaide-control
description: Dispatch, wait for, and manage local subagents.
---

# FutureAide Control

- Call tools directly without reading `REFERENCE.md` or individual tool schema JSON files. Read [REFERENCE.md](REFERENCE.md) only when editing runtime configuration.
- After dispatch, run the returned `wakeCmd` once in the background with the host timeout disabled. Replace it with one wait covering all pending work if later dispatches fall outside it.
- Review isolated changes before using `action: "merge"` with the member `name`.
- `futureaide_run({ name, message, ...options } | { tasks: [{ name, message, ...options }], ...options })` Use an explicit `name` and a nonempty `message` per task. Reuse the same name to keep its binding. Give parallel tasks distinct names. Options are `target?`, `model?`, `effort?`, `timeout?`, `lifetime?`, `priority?`, `worktree?`, `workdir?`, and `baseSha?` (requires a worktree). Managed CLI runs also accept `mode` (queue, urgent, or steer).
- `futureaide_wait({ name?: string | string[], after?, barrier?: "any" | "all", timeout_seconds? })` Use `timeout_seconds` from 0 to 45. Pass `nextCursor` as `after` to continue.
- `futureaide_answer({ name, message, question_id? })` Without `question_id`, answer the oldest pending question.
- `futureaide_list({ name?, state? })`
- `futureaide_board({ limit?, after_seq? } | { message, mentions?, urgent? })`
- `futureaide_team({ name, ...actionArgs })` `actionArgs` is `{ action: "stop" | "merge" }`, `{ action: "kick", keep_children?, discard_worktree? }`, `{ action: "reparent", parent }`, `{ action: "resume", message?, model?, effort?, timeout? }`, `{ action: "adopt", parent?, message?, timeout? }`, or `{ action: "priority", priority, subtree? }`.
- `futureaide_status({})`
- `futureaide_inspect({ name, view?, max_messages?, task?, offset?, limit? })` Use `view` `summary`, `messages` (`max_messages?`), `changes` (`task?`), or `report` (`offset?`, `limit?`).
- `ask_parent({ message })` Ask your parent when blocked.
- `report_parent({ message, final?: boolean })` Use `report_parent({ message, final: true })` to finish an assigned task. Omit `final` or pass `false` for progress.
