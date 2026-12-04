# FutureAide Control v2.7.1

FutureAide lets a Codex, Claude, or Antigravity chat delegate work to local headless helpers. It keeps each task’s reports and replies together and can isolate edits in a Git worktree.

## Install and dispatch

You need Windows, Node 24.14 or later, and the CLI for each backend you intend to use. Git is required for worktrees. Run the installer from the distribution root.

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

```js
futureaide_run({ name: "parser", message: "Fix the parser and run its tests.", worktree: true })
```

Give each helper a name and reuse it to continue work. For parallel helpers, assign distinct names such as `parser1` and `parser2`. Set `timeout` to `"low"` (30 minutes by default), `"medium"` (2 hours), `"max"` (unlimited), or a positive integer in minutes. Set it on `futureaide_run`, individual `tasks` entries, or `futureaide_team` with `resume` or `adopt`. When adopting an archived member, the limit applies to the continuation message or is saved for the next dispatch. Omit it to inherit the saved limit.

Run the receipt’s `wakeCmd` in the background to collect final reports, questions, and failures. The installer writes `.cmd` and extensionless launchers under `~/.local/bin` for Windows shells and Git Bash. Add that directory to your shell’s PATH. For an MCP wait of up to 45 seconds, call `futureaide_wait({})` once. If it returns with work still pending, use the receipt’s `wakeCmd`.

Answer a helper’s question with `futureaide_answer({ name, message })`. Managed helpers use `ask_parent` for decisions, `report_parent({ message, final: false })` for progress updates to their parent, and `report_parent({ message, final: true })` to finish. Use `futureaide_inspect` to read a helper’s progress reports.

After review, merge an isolated worktree.

```js
futureaide_team({ action: "merge", name: "parser" })
```

Use the original dispatch `taskKey` to select the reviewed round if that member has several eligible worktrees. Check the receipt for applied files and any retained tree or recovery path.

### Visible models

Run `futureaide models` to view your lists and `futureaide models set <target> m1,m2` to update one backend. Use `futureaide models reset [target]` to return to native discovery. Changes apply to the next status call or dispatch.

### Compact-switch for managed CLI workers

After installing the official compact-switch package, bind its managed stdio entry from the FutureAide distribution root. Use the stable installed entry path and the same FutureAide configuration file your monitor uses.

```powershell
node .\scripts\install-plugin.mjs --config "<FutureAide config.json>" --compact-switch-mcp "<installed compact-switch MCP entry.mjs>"
```

FutureAide records the entry as `compactSwitchMcpEntry`. It uses that entry in the Codex and Claude turn configurations and registers it in `%USERPROFILE%\.gemini\config\mcp_config.json` for agy. Claude pre-allows `mcp__compact-switch__compact_switch_status` and `mcp__compact-switch__compact_switch_compact` alongside the FutureAide tools and callbacks. The installer saves the existing files it changes for this binding as `futureaide-config.json` and `agy-mcp_config.json` under `.runtime/rollback/<timestamp>-compact-switch/`. Keep the previous runtime package if upgrading an installation. Restart the FutureAide monitor with the updated runtime and configuration before dispatching.

A finished worker's bound v1 request can schedule up to five fresh native sessions for that task. Each continuation uses the same member, worktree and working directory. Its first prompt carries the task goal, verbatim keep and bound role card supplied in the request. The existing final report still closes the task, and a final report or cancellation recorded before the replacement worker's launch takes precedence.

## Tools

| Tool | Use |
| --- | --- |
| `futureaide_run` | Dispatch or continue work by name, or submit 1–20 named tasks. |
| `futureaide_wait` | Receive questions, final reports, and failures. |
| `futureaide_answer` | Reply to a member’s question. |
| `futureaide_list` | See the team, one member, or the teams visible to the owner. |
| `futureaide_board` | Read recent messages or post with an authorized `@mention`. |
| `futureaide_team` | Stop, merge, or manage members in your team. |
| `futureaide_status` | Check readiness, active backends, and capacity. |
| `futureaide_inspect` | Get a summary, messages, changes, or an exact report page. |

Managed helpers can use ordinary board mentions for descendants and active siblings with the same parent. Urgent board mentions target descendants.

See the [reference](REFERENCE.md) for configuration, arguments, and compatibility. Release history is in the [change log](CHANGELOG.md).

## Development checks

From the plugin source directory, run `npm run test:core` for the quick baseline. Pass changed files to `scripts/test-impact-map.mjs` to print a focused test command. Add `--run` before the paths to execute it. The map accepts plugin-relative and repository-relative paths and reports files with no mapping.

```sh
node scripts/test-impact-map.mjs --run src/scoped-wait.mjs src/scoped-reports.mjs
```

## License

[MIT](LICENSE). See the [third-party notices](THIRD_PARTY_NOTICES.md).
