---
name: futureaide-control
description: Dispatch and coordinate named helpers across Codex CLI, Claude CLI, and Antigravity CLI with optional Git worktrees, reports, and a shared team board.
---

# FutureAide Control

Use FutureAide when the user requests it or asks to delegate work across headless CLI clients. Follow the user’s existing project workflow and native subagent instructions.

1. Call `futureaide_run({ role: "researcher", message: "Check the latest failure" })`. Add `worktree: true` for isolated edits and `baseSha` when the user pins the revision. Use `tasks` for 1–20 helpers. Omit the message to reserve a name.
2. Copy the returned `wakeCmd`. It is usually `futureaide-wait`. In a Claude session that needs an explicit identity, copy the full command with its `-c` value. The tool equivalent is `futureaide_wait({})`.
3. If a helper asks a question, call `futureaide_answer({ name: "researcher1", message: "Use the original logs" })` and wait again. Include `question_id` to choose a specific question.
4. Read final reports in the wait result. For a long report, open its `reportFile`. Use `futureaide_inspect({ name: "researcher1", view: "report" })` to read the latest report again.
5. After review, call `futureaide_team({ action: "merge", name })`. If the member has several rounds ready to merge, select the original `taskKey` of the reviewed round.

```sh
futureaide-wait
```

Use `futureaide_list` for member status and `futureaide_inspect` for summary, messages, and changes. Use the same name in `futureaide_run` for a supplement. The busy default is queue. Use `mode: "urgent"` when the instruction needs priority.

`futureaide_board({ message: "@backend1 Please check the fixture." })` posts. Omit the message to read. Use urgent mentions only when you have authority over every target. The `stop` action stops a member’s work and preserves the worktree. Use `futureaide_status` for readiness and route information.

## Team scheduling

Set a one-time dispatch priority with `futureaide_run({ name: "backend1", message: "Check the fixture.", priority: "high" })`. If `priority` is omitted, `mode: "urgent"` uses `high`. An ordinary dispatch by name reuses the existing member’s priority set via `futureaide_team`, including settings applied with `subtree: true`. Dispatches without any of these settings inherit the parent’s priority when available and use `normal` otherwise.

Use `futureaide_team({ action: "priority", name: "backend1", priority: "high" })` to tune one member. Set `subtree: true` to apply the change to that member and its descendants. `subtree` defaults to `false`, and the existing `target` selector works in place of `name`.

The default minimum available-memory watermarks are 3072 MiB for `low`, 2048 MiB for `normal`, and 1280 MiB for `high`. As available memory falls, `low` queues first, followed by `normal` and then `high`. The shared running limit applies at every priority. Reserve `high` for time-sensitive work and use `low` for work that can wait.

`futureaide_run` and `futureaide_status` return top-level `freeMemoryMB`, `runningCount`, `maxRunning`, and `queuedCount`. Check these fields when adjusting priority or deciding when to submit more work. If telemetry is temporarily unavailable, `futureaide_run` still returns a `taskKey` for a submitted task.

If a write returns an uncertain outcome, inspect the original operation before sending another write. [Reference](../../REFERENCE.md) · [Delegation](references/delegation.md) · [Legacy scoped calls](references/legacy-workflows.md)
