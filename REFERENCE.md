# FutureAide Control v2.7 reference

## Dispatch and answers

- `futureaide_run({ name, message })` starts or continues a member. A batch uses `tasks` with 1–20 items, each with its own name and message. Give distinct names to parallel members.
- Use `worktree: true` to isolate edits. Relative `workdir` starts at the caller’s authorized workspace. An absolute path must stay within it. An explicit `workdir` with `worktree: true` selects a Git checkout inside that workspace, and `baseSha` can pin a new worktree to a full commit SHA. If you supply a working directory for an existing worktree member, it must match that member’s binding.
- New members default to `once`. For a busy member, `queue` adds work after current inputs. `urgent` prioritizes the input. Existing integrations may also specify `steer`. The backend may refuse when it cannot verify that the active turn can be stopped safely.
- `futureaide_answer({ name, message })` answers the oldest pending question. Integrations that select exact questions can pass `question_id` or `questionIds`.
- A successful dispatch returns `name`, `taskKey`, and `wakeCmd`. A batch returns `items` with the individual outcomes and a combined `wakeCmd`.
- On the CLI, use `futureaide team run NAME --message TEXT` with `--target`, `--model`, `--effort`, or `--workdir` as needed. Run `futureaide team run --help` for the available options. For an out-of-scope `workdir`, select a directory within the caller workspace or ask the parent to dispatch from an authorized workspace.

## Dispatch presets

Set `presets` in the base JSON config or a named profile. Each key is a nonempty, case-sensitive name prefix without slashes or control characters. A profile inherits the base entries, replaces the entire entry for each prefix it defines, and removes an inherited entry by setting that prefix to `null`.

```json
{
  "presets": {
    "check": { "target": "codex-cli" },
    "check-deep": { "target": "claude-cli", "worktree": true, "timeout": 60 }
  }
}
```

Each entry supplies at least one of `target` (`codex-cli`, `claude-cli`, or `agy-cli`), `model` or `effort` (nonempty strings), `lifetime` (`once` or `persistent`), `worktree` (boolean), and `timeout` (a tier or a positive integer in minutes).

For a new member, the longest matching prefix of its leaf name (the last segment) provides the only preset. In the example, `check-deep-1` uses `check-deep`. Explicit dispatch values fill fields first, with per-task values taking precedence over shared batch values. The matching preset fills omitted fields, and runtime defaults fill any remaining fields. An explicit `worktree: false` or CLI `--no-worktree` overrides `worktree: true` in a preset.

When both the request and the matching preset leave `target` unset, dispatch uses the default `codex-cli` if enabled. If `codex-cli` is disabled, dispatch asks for an explicit target and lists configured prefixes when available. Supply an enabled target or choose a name matching a preset with an enabled target.

An existing member keeps its backend, lifetime, and worktree binding. Presets apply only to new names. A continuation can set `model`, `effort`, and `timeout` explicitly.

## Visible models

Set ordered arrays for `codex-cli`, `claude-cli`, or `agy-cli` in `~/.config/futureaide-control/models.json`. A custom FutureAide config can supply the arrays under `models` or point to a file with `modelsConfigPath`, relative to that config. FutureAide uses the first available source in this order. The `FUTUREAIDE_MODELS_CONFIG` file, inline `models`, the file at `modelsConfigPath`, then the default user file for the default runtime.

An omitted backend uses its native catalog. An empty array allows no models. A configured backend uses the first model unless the user's native default is in its list. Status and dispatch read the current lists.

For agy, use `gemini-4-carbon` with `low`, `medium`, or `high`, and `gemini-4-neon` with those tiers or `xhigh`. Both default to `high`. Listing a family enables its supported tier IDs and shows the family in status. Listing a full tier ID by itself allows that tier only. Neon maps `max` to `xhigh`.

The owner can update one list with `futureaide models set <target> m1,m2` or restore native discovery with `futureaide models reset [target]`. Running `futureaide models` shows the effective lists. In `futureaide_status`, `modelCatalog[target]` gives the configured backend’s `models` and `defaultModel`.

## Turn time limits

| `timeout` | Default limit |
| --- | --- |
| `"low"` or omitted for a new member | 30 minutes |
| `"medium"` | 120 minutes |
| `"max"` | Unlimited |
| Positive integer | That many minutes |

Set `timeoutTiers` in the configuration or profile to override individual limits. Each value is a positive integer in minutes, or `0` or `null` for unlimited. For example, `{"timeoutTiers":{"low":45,"medium":180}}` sets the short and medium tiers and retains unlimited `max`. Set `timeout` on `futureaide_run`, a `tasks` entry, or `futureaide_team` with `resume` or `adopt`. Same-name dispatch, resume, and adoption inherit the member’s saved time limit if `timeout` is omitted. Same-name dispatch and resume also inherit model and effort when omitted.

After `turn-timeout`, resume the member with `futureaide team resume NAME --timeout LIMIT` or `futureaide_team({ action: "resume", name, timeout })`. Choose a limit that gives the remaining work enough time.

## Worker resource limits

Set these numeric JSON fields in the base configuration or a named profile. A profile inherits any fields it leaves out. Missing configuration uses the defaults below.

| Field | Default | Range and effect |
| --- | ---: | --- |
| `cpuHardCapPercent` | 85 | Integer from 1 to 100. The shared Windows Job Object caps aggregate worker CPU at the configured percentage or 85%, whichever is lower. |
| `maxGlobalRunning` | `min(192, max(32, floor(total physical memory in GiB × 3)))` | Positive safe integer. New worker starts wait when the shared running count across owners and windows has reached this limit. |
| `minFreePhysicalMemoryMB` | 2048 | Nonnegative integer baseline in MiB (1,048,576 bytes). The threshold is the baseline for `normal` (default 2048 MiB), baseline + 1024 MiB for `low` (default 3072 MiB), and `max(512, baseline - 768)` MiB for `high` (default 1280 MiB). New worker starts wait while available physical memory is below the applicable threshold. Available memory equal to the threshold permits the start. A baseline of `0` disables the check for all three priorities. |
| `workerActiveProcessLimit` | 48 | Integer from 1 to 4,294,967,295. Maximum active processes in one worker's Windows job, including the worker itself. |
| `workerMemoryLimitMB` | 4096 | Positive integer in MiB. Maximum total committed memory in one worker's Windows job. |

Both memory settings accept up to 8,589,934,591 MiB so conversion to bytes remains exact. The shared Windows job sets CPU rate and `IDLE_PRIORITY_CLASS`. Process count and committed memory limits apply to the individual worker jobs. Node workers and their descendants inherit `UV_THREADPOOL_SIZE=2` when the environment leaves it unset. An explicit value is preserved.

If the shared Windows job cannot be applied, including under an enclosing host job, the worker waits for other executing workers to exit and lowers the shared admission limit to one while it holds its slot. If an individual Windows job accepts CPU rate control, its hard cap in percent is `max(1, floor(min(cpuHardCapPercent, 85) × 100 / maxGlobalRunning)) / 100`. The formula uses the effective slot setting before admission drops to one, rounds down to a hundredth of a percentage point, and has a minimum of 0.01%. If the host declines further job controls, the worker runs with the controls Windows accepted. The available-memory check still applies to new worker starts.

## Wait and inspect

- Run the receipt’s `wakeCmd` once in the background with the host timeout disabled. For a wait that covers several receipts, select the pending names or task keys in one `futureaide-wait` command. The default barrier for multiple members is `all`. A pending question or failed round can return while other work remains. A managed helper can receive a `parentAnswers` entry while waiting on its children.
- Startup and execution failures, timeouts, and a CLI worker exiting without a parent callback wake the direct parent. Read the failure in `events` as `{ name, type: "failed", taskKey, error }`. The error identifies the problem and how to proceed.
- CLI waits follow the selected tasks’ time limits, including unlimited tasks, and continue through progress-only updates while work remains in flight. For a snapshot call `futureaide_wait({ timeout_seconds: 0 })`. For a single short wait use up to 45 seconds, then use a background CLI wait for any pending work.
- In Claude, the receipt can include `-c` to pick the conversation. When several sessions match the workspace, use a unique prefix of at least eight characters or the full ID with `-c` (alias `--conv`).
- Use `taskKeys` to wait for specific rounds and `followChain: true` to include their continuations. Use `names` to select members when the wait starts. To continue from an MCP result, pass its `nextCursor` as `after`. For CLI cursor handling, use `futureaide-wait --raw --after CURSOR`.
- Final reports up to 25,000 Unicode code points are returned verbatim. Longer reports supply `reportFile` and a submission reference. The inspect report view can also read the report. The inspect history includes progress reports.
- `futureaide_list({ scope: "agent", name })` selects one member. `scope: "team"` selects the visible team and `scope: "all"` is owner-only.
- `futureaide_inspect({ name })` selects the active member or the most recent archived once member. Use `view: "summary"` for status and report history, `view: "messages"` for conversation and input receipts, `view: "changes"` for changed paths, and `view: "report"` for the latest report. Report offsets and lengths count UTF-16 code units.

## Board and team

Read with `futureaide_board({ limit, after_seq })`. Supply `message` to post. A post can route text mentions such as `@parser1`. An urgent post requires authority over every target.

| `futureaide_team` action | Arguments and effect |
| --- | --- |
| `stop` | Stops the named member and its descendants while retaining context and worktrees. |
| `merge` | Selects the reviewed round by `name` when one worktree is eligible. If several are eligible, pass its original dispatch `taskKey`. The receipt records apply, tree removal, member closure, and any retained recovery path. |
| `kick` | Removes the named member. The default `keep_children: true` promotes children. Explicit `discard_worktree` requires authority. |
| `reparent` | Moves the named member under `parent`. Owners can use `parent: null` for the team root. |
| `adopt` | Recovers the selected member or, with `name: "auto"`, eligible same-project teams. Owners can send a continuation `message` to a named member. An explicit `timeout` applies to that continuation for an archived member, or is saved for its next dispatch when `message` is omitted. Team recovery saves the limit for the recovered members. Any running round keeps its original limit. |
| `resume` | Resumes the named member with an optional continuation message. Supported overrides for model, effort, and time limit also apply through an account handoff. |
| `strays`, `sweep` | List or clean up unclaimed members. Owner-only. |

`futureaide_status({})` reports readiness, active backends, and capacity. If a connection closes before giving a definitive write receipt, treat it as `write-outcome-unknown` and check the original operation by member name, task key, or board history before retrying.

## Managed callers

Managed CLI helpers have the same eight main tools plus `ask_parent`, `report_parent`, and `feedback`. They can manage their own subtrees, and ownership still controls access to other teams and owner operations. Send progress to the direct parent with `report_parent({ message, final: false })` and close the assigned task with `report_parent({ message, final: true })`. Use `ask_parent` for a decision and `futureaide_answer` to reply to a helper’s question.

## Compatibility

Existing integrations can still use the legacy callable aliases, including `futureaide_run_agent`, `futureaide_wait_agents`, `futureaide_answer_agent`, `futureaide_read_report`, and `futureaide_cli_proxy`. `futureaide_run` and `futureaide_team` with `resume` or `adopt` also accept `timeout_minutes`. Existing member selectors and report pagination accept the applicable legacy keys, such as `target`, `task_key`, `taskKey`, and `submission_ref`. Legacy HTTP clients retain their negotiated receipt formats. DSH and peer commands return retirement errors.

For low-frequency operations, the compatible team `proxy` action sets a port, URL, `"faswitch"`, or `"direct"` for a headless backend or `all`. The `feedback` action accepts `kind` (`problem` or `friction`), `message`, and optional `severity` and `name`. Existing callers can request expanded receipts with `detail: true` where supported.

On the CLI, `--keys` selects fixed rounds. Use `--task-keys KEY --follow-chain` with the original conversation binding to follow a chain. `--names` accepts comma-separated names or a JSON string array for names that contain commas. Run `futureaide --help` for available commands.
