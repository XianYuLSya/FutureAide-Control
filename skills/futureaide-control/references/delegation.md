# Dispatch and review

Use `futureaide_run({ role: "backend", message, worktree: true })` for a named isolated helper. The returned `taskKey` binds the receipt to the dispatch. Run its `wakeCmd` or call `futureaide_wait({ taskKeys: [taskKey], followChain: true })`. Pass its cursor back as `after` to continue.

Answer a helper’s question by passing its exact `question_id` to `futureaide_answer`. The helper sends `report_parent({ message, final: true })` when its report is complete. Use `futureaide_inspect` to review messages, changes, and exact report pages.

After review, call `futureaide_team({ action: "merge", target: name, taskKey })`. Check the apply, worktree removal, and recovery fields in the receipt. The `stop` action keeps the member, its context, and its worktree available.
