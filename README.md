# FutureAide Control v3.0.0

FutureAide lets a Codex, Claude, or Antigravity chat delegate work to local headless helpers. It keeps each task’s reports and replies together and can isolate edits in a Git worktree.

## Install and dispatch

You need Windows, Node 24.14 or later, and the CLI for each backend you intend to use. Git is required for worktrees. Run the installer from the distribution root.

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

```js
FAC_new_T({ root: "D:/work/my-project" })   // → team1 创建成功
FAC_new_A({ name: "parser", message: "Fix the parser and run its tests." })
```

`FAC_new_T` creates the team folder `<root>/.agents/team<N>` (the lowest free number) with a shared `teams` folder and binds the calling chat to it. Only a top-level chat can create a team. Every helper that chat or its descendants then create with `FAC_new_A` gets its own `<root>/.agents/team<N>/<name>` folder, named in its first prompt, and the folder is deleted with the helper. Without a team, helpers work as before, without folders.

`FAC_new_A` always creates a new helper. A name already in use gets the next number (`parser`, `parser2`, `parser3`), and the receipt's `name` is the one to use afterwards. Use `FAC_run({ name, message })` to continue an existing helper or resume stopped/failed work; it preempts a running turn. Configure reusable presets under `presets` in `config.json` (each key is the preset name, with optional `target`, `model`, `effort`, `prompt`, `worktree`, `lifetime`); a numbered name such as `parser2` uses the `parser` preset. `FAC_new_A` also takes optional `target` (`codex-cli`, `claude-cli` or `agy-cli`), `model` and `effort`, which override the preset for that helper. Tasks run until they finish or are stopped. Helpers stay after their round until they are removed; prefix the name with `once:` (`once:parser`) in `FAC_new_A` or `FAC_run` to make that helper one-shot, so it is removed when that round ends. Use `FAC_team({ action: "stop", name })` to stop a member or `FAC_team({ action: "delete", name })` to remove it.

Run the receipt’s `wakeCmd` in the background to collect final reports, questions, and failures. The installer writes `.cmd` and extensionless launchers for `fac` and `fac-wait` under `~/.local/bin` for Windows shells and Git Bash. Add that directory to your shell’s PATH. Existing scripts can keep using `futureaide` and `futureaide-wait` with the same arguments, output, and exit codes.

Answer a helper’s question with `FAC_answer({ name, message })`. Managed helpers use `FAC_ask` for decisions, `FAC_report({ message, final: false })` for progress updates to their parent, and `FAC_report({ message, final: true })` to finish. Use `FAC_team({ action: "inspect", name })` to read a helper’s progress reports.

After review, merge an isolated worktree.

```js
FAC_team({ action: "merge", name: "parser" })
```

Check the receipt for applied files and any retained tree or recovery path.

### Managed CLI accounts and proxy routes

Set a route for each managed backend in the runtime configuration. A manually bound proxy (port or URL) must pass the readiness check before launch. To allow a direct connection for a specific backend, set its `cliRoutes` entry to `"direct"`.

FutureAide can start a proxy on this machine when nothing listens on its bound port. Register the command under the port in `proxyLaunch`, for example `"proxyLaunch": { "7890": { "command": "proxy/mihomo.exe", "args": ["-d", "proxy"] } }`. Relative paths resolve from the configuration file's directory, and `cwd` defaults to the command's folder. The first route check for a `127.0.0.1` or `localhost` binding starts the command hidden and independent of FutureAide's processes, then every launch waits for the readiness check, up to `startupTimeoutMs` (default 15000). A port that another program already holds is left alone.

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
| `FAC_new_T` | (Top-level chats) Create the chat's team folder under a project root (`root`). |
| `FAC_new_A` | Create a helper and send its first task (`name`, `message`, optional `target`, `model`, `effort` that override the preset). Pair `worktree:true` with a full `baseSha` to check out a specific commit. A taken name gets the next number. |
| `FAC_run` | Set `ifIdle:true` for a follow-up that leaves an active turn alone. The default `name`, `message` call preempts a running turn. |
| `FAC_answer` | Reply to a member’s question. |
| `FAC_team` | Query (`list`, `inspect`) and manage (`stop`, `delete`, `merge`, `reparent`) team members. |
| `FAC_ask` | (Managed helpers) Ask the direct parent for decisions outside the assigned scope. |
| `FAC_report` | (Managed helpers) Send progress (`final: false`) or final result (`final: true`) to the parent. |

See the [reference](REFERENCE.md) for configuration and arguments. Release history is in the [change log](CHANGELOG.md).

## Development checks

From the plugin source directory, run `npm run test:core` for the quick baseline. Pass changed files to `scripts/test-impact-map.mjs` to print a focused test command. Add `--run` before the paths to execute it. The map accepts plugin-relative and repository-relative paths and reports files with no mapping.

```sh
node scripts/test-impact-map.mjs --run src/scoped-wait.mjs src/scoped-reports.mjs
```

## License

[MIT](LICENSE). See the [third-party notices](THIRD_PARTY_NOTICES.md).
