# FutureAide Control v3.0.0

FutureAide lets a Codex, Claude, or Antigravity chat delegate work to local headless helpers. It keeps each task’s reports and replies together and can isolate edits in a Git worktree.

## Install and dispatch

You need Windows, Node 24.14 or later, and the CLI for each backend you intend to use. Git is required for worktrees. Run the installer from the distribution root.

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

```js
fac_run({ name: "parser", message: "Fix the parser and run its tests.", worktree: true })
```

Give each helper a name and reuse it to continue work. For parallel helpers, assign distinct names such as `parser1` and `parser2`. Tasks run until they finish or are stopped. Use `fac_team({ action: "stop", name })` to stop a member.

Run the receipt’s `wakeCmd` in the background to collect final reports, questions, and failures. The installer writes `.cmd` and extensionless launchers for `fac` and `fac-wait` under `~/.local/bin` for Windows shells and Git Bash. Add that directory to your shell’s PATH. Existing scripts can keep using `futureaide` and `futureaide-wait` with the same arguments, output, and exit codes. For an MCP wait of up to 45 seconds, call `fac_wait({})` once. If it returns with work still pending, use the receipt’s `wakeCmd`.

Answer a helper’s question with `fac_answer({ name, message })`. Managed helpers use `ask_parent` for decisions, `report_parent({ message, final: false })` for progress updates to their parent, and `report_parent({ message, final: true })` to finish. Use `fac_inspect` to read a helper’s progress reports.

After review, merge an isolated worktree.

```js
fac_team({ action: "merge", name: "parser" })
```

Use the original dispatch `taskKey` to select the reviewed round if that member has several eligible worktrees. Check the receipt for applied files and any retained tree or recovery path.

### Managed CLI accounts and proxy routes

Set a route for each managed backend in the runtime configuration. A manually bound proxy (port or URL) must pass the readiness check before launch. To allow a direct connection for a specific backend, set its `cliRoutes` entry to `"direct"`.

For a separate Claude account, set `claudeConfigDir` to a dedicated directory in the configuration or selected profile. Relative paths resolve from the configuration file's directory. Run `fac auth login claude-cli` with that configuration to sign in. Managed Claude turns, model discovery and status probes use the same directory. The desktop app keeps its own credentials.


### Upgrade or uninstall

For an upgrade, keep the previous runtime package and rerun `install.ps1` with the same configuration path. Restart the monitor and open a new host chat so it loads the updated plugin. The installer refreshes all four launcher names.

To uninstall, remove the `futureaide-control@futureaide-control` plugin in Codex and the `futureaide-control@futureaide` plugin at user scope in Claude. With Antigravity closed, remove the `futureaide-control` plugin directory recorded in the installer receipt as `antigravity.pluginRoot`. Then remove `fac`, `fac-wait`, `futureaide`, and `futureaide-wait` and their `.cmd` counterparts from the receipt’s `shims.binDir`. Keep the runtime configuration and task state if you plan to reinstall.

### Visible models

Run `fac models` to view your lists and `fac models set <target> m1,m2` to update one backend. Use `fac models reset [target]` to return to native discovery. Changes apply to the next status call or dispatch.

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
| `fac_run` | Dispatch or continue work by name, or submit 1–20 named tasks. |
| `fac_wait` | Receive questions, final reports, and failures. |
| `fac_answer` | Reply to a member’s question. |
| `fac_list` | See the team, one member, or the teams visible to the owner. |
| `fac_board` | Read recent messages or post with an authorized `@mention`. |
| `fac_team` | Stop, merge, or manage members in your team. |
| `fac_status` | Check readiness, active backends, and capacity. |
| `fac_inspect` | Get a summary, messages, changes, or an exact report page. |

Managed helpers can use ordinary board mentions for descendants and active siblings with the same parent. Urgent board mentions target descendants.

See the [reference](REFERENCE.md) for configuration, arguments, and compatibility. Release history is in the [change log](CHANGELOG.md).

## Development checks

From the plugin source directory, run `npm run test:core` for the quick baseline. Pass changed files to `scripts/test-impact-map.mjs` to print a focused test command. Add `--run` before the paths to execute it. The map accepts plugin-relative and repository-relative paths and reports files with no mapping.

```sh
node scripts/test-impact-map.mjs --run src/scoped-wait.mjs src/scoped-reports.mjs
```

## License

[MIT](LICENSE). See the [third-party notices](THIRD_PARTY_NOTICES.md).
