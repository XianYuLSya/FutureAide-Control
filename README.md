# FutureAide Control

FutureAide lets a Codex, Claude, or Antigravity chat delegate work to local headless helpers. It keeps each task’s reports and replies together and can isolate edits in a Git worktree.

## Install and dispatch

You need Windows, Node 24.14 or later, and the CLI for each backend you intend to use. Git is required for worktrees. Run the installer from the distribution root.

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

```js
futureaide_run({ role: "backend", message: "Fix the parser and run its tests.", worktree: true })
```

The receipt includes the numbered name, backend, original `taskKey`, and `wakeCmd`. Run `wakeCmd` in the background or call `futureaide_wait({ taskKeys: [taskKey], followChain: true })`. If the helper sends a question with `ask_parent`, reply with `futureaide_answer({ name, message, question_id })`. The helper finishes with `report_parent({ message, final: true })`.

After review, merge an isolated worktree using the key from the dispatch.

```js
futureaide_team({ action: "merge", target: "backend1", taskKey })
```

Check the receipt for applied files, worktree removal, and name closure. If cleanup cannot finish, the receipt identifies the retained tree or recovery path.

## Tools

| Tool | Use |
| --- | --- |
| `futureaide_run` | Reserve by name or role, dispatch with a message, supplement existing work, or submit 1–20 tasks. |
| `futureaide_wait` | Receive questions and results by name or task key. |
| `futureaide_answer` | Reply to the oldest pending question or select exact question IDs. |
| `futureaide_list` | See the team, one member, or the teams visible to the owner. |
| `futureaide_board` | Read recent messages or post with an authorized `@mention`. |
| `futureaide_team` | Stop, merge, manage members, bind CLI proxies, or save feedback. |
| `futureaide_status` | Check caller verification, backend readiness, models, and routes. |
| `futureaide_inspect` | Get a summary, messages, changes, or an exact report page. |

See the [reference](REFERENCE.md) for parameters, role permissions, and compatibility. Release history is in the [change log](CHANGELOG.md).

## License

[MIT](LICENSE). See the [third-party notices](THIRD_PARTY_NOTICES.md).
