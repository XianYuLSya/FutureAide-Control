# FutureAide Control v2.6 reference

## Dispatch and answers

- Choose `codex-cli` (default), `claude-cli`, or `agy-cli` to run headlessly. Use `codex-desktop` for a configured desktop integration. Omit model and effort to use the target CLI's configured defaults.
- Role labels are stateless: they auto-number member names (for example `backend` -> `backend1`), infer brand targets when the role is a CLI name (`codex`, `claude`, `agy`), and classify generic English managed tiers (`lead`, `reviewer`, `scout`, or `base`).
- `futureaide_run({ role, message, workdir, worktree: true })` numbers members by their role. Omit `message` and `tasks` to reserve. For `tasks`, give 1–20 items with one message per item. An item can override the common `workdir`. Relative paths start at the direct caller's authorized workspace, and absolute paths must stay within it. An explicit `workdir` with `worktree: true` selects a Git checkout within that workspace. A new worktree can use a full `baseSha` in that checkout. Existing members keep their backend and worktree binding, and an explicit `workdir` must match their recorded source. Omitting `workdir` retains the workspace's existing checkout selection.
- New names default to `once` unless an explicit lifetime chooses otherwise. For a busy member, `queue` adds work after current inputs. Use `urgent` or `steer` to prioritize an input. The backend may refuse when it cannot verify that the active turn can be stopped safely.
- `futureaide_answer({ name, message })` answers the oldest pending question. Use `question_id` for a specific question or `questionIds` for several distinct questions.
- The compact dispatch receipt carries the member `name`, effective `spec` and `timeoutMinutes`, a copyable `wakeCmd`, and the original `taskKey` when available. Copy the answer receipt's `wakeCmd` to wait for continued work. Batch receipts keep each item's success or failure, task key when available, and error details on failure. Use `detail: true` for the expanded receipt.

## Worker resource limits

Set these numeric JSON fields in the base configuration or a named profile. A profile inherits any fields it leaves out. Missing configuration uses the defaults below.

| Field | Default | Range and effect |
| --- | ---: | --- |
| `cpuHardCapPercent` | 85 | Integer from 1 to 100. Aggregate CPU hard cap for workers assigned to the shared Windows Job Object. |
| `maxGlobalRunning` | 64 | Positive safe integer. New worker starts wait when the shared running count across owners and windows has reached this limit. |
| `minFreePhysicalMemoryMB` | 4096 | Nonnegative integer in MiB (1,048,576 bytes). New worker starts wait when available physical memory falls below this amount. Equality meets the threshold. Use `0` to disable this check. |
| `workerActiveProcessLimit` | 48 | Integer from 1 to 4,294,967,295. Maximum active processes in one worker's Windows job, including the worker itself. |
| `workerMemoryLimitMB` | 4096 | Positive integer in MiB. Maximum total committed memory in one worker's Windows job. |

Both memory settings accept up to 8,589,934,591 MiB so conversion to bytes remains exact. The shared Windows job sets CPU rate and `IDLE_PRIORITY_CLASS`. Process count and committed memory limits apply to the individual worker jobs. Node workers and their descendants inherit `UV_THREADPOOL_SIZE=2` when the environment leaves it unset. An explicit value is preserved.

If the shared Windows job cannot be applied, including under an enclosing host job, the worker waits for other executing workers to exit and lowers the shared admission limit to one while it holds its slot. If an individual Windows job accepts CPU rate control, its hard cap is the configured percentage divided by the configured worker count, rounded down to a hundredth of a percentage point with a minimum of 0.01%. The defaults give 1.32% in this mode. If the host declines further job controls, the worker runs with the controls Windows accepted. The available-memory check still applies to new worker starts.

## Wait and inspect

- Run `futureaide-wait` or call `futureaide_wait({})` to wait for the work and unclaimed final reports visible to the caller when the wait begins. The default barrier is `all`. A pending question or a failed round whose descendants have stopped can return before other rounds settle. Call wait again to collect the rest. A managed helper waiting on its own children can receive a `parentAnswers` entry for its current round.
- Use the returned `wakeCmd` to select the correct session. In Claude, it can include `-c` with an unambiguous session prefix. If several sessions match a workspace, rerun with `-c` (alias `--conv`) and a unique prefix of at least eight characters or the full ID.
- Each final report of up to 25,000 Unicode code points is returned verbatim. Longer reports return `reportFile` and `submissionRef`. Open the file to read the full text. Progress reports are available in member history.
- To choose specific work, use `futureaide_wait({ taskKeys, followChain: true })` to follow the chain of the original receipts. `taskKeys` without `followChain` selects those rounds. `names` binds member identities when the wait starts. MCP returns a `nextCursor` for `after`. On the CLI, include `--raw` to get the cursor and resume with `futureaide-wait --raw --after CURSOR`.
- `futureaide_list({ scope: "agent", name })` returns one member. `scope: "team"` shows active users of the team and `scope: "all"` is owner-only. The default task summary is at most 80 Unicode code points. Activity can include the last meaningful step, round, pending supplements, and the latest progress report.
- `futureaide_inspect({ name })` opens the active member, or the latest archived once member of that name if there is no active match. Use `view: "summary"` for the report index (`reports.items`, with `submission_ref`, `final`, and `characters`). Use `view: "messages"` for conversation and input receipts, with optional `node` and `max_messages`. Use `view: "changes"` to read paths from the latest task (`task: 0`) or earlier tasks. An authorized read of a failed member includes the member's error.
- `futureaide_inspect({ name, view: "report" })` reads the latest report. To read an exact submission or continue a long report, use `futureaide_inspect({ view: "report", task_key, submission_ref, offset, limit })`. The page's `offset`, `limit`, `characters`, and `nextOffset` count UTF-16 code units. The default page size is 8,000.

## Board and team

Read with `futureaide_board({ limit, after_seq })`. Supply `message` to post. A post can route text mentions such as `@backend1` or an explicit `mentions` array. `urgent: true` requires authority over every target.

Inspect, answer, stop, kick, merge, resume, and reparent accept a member selector through `name`, `target`, or `task_key`. Select by member name, team path, agent ID, or original task key. Where `taskKey` is already accepted, it remains an alias. A member and key supplied together must refer to the same member and applicable round. Use `parent` for the destination of reparenting.

| `futureaide_team` action | Arguments and effect |
| --- | --- |
| `stop` | Stops the member and its descendants while retaining context and worktrees. |
| `merge` | With one eligible worktree round, a member name selects that round. If several rounds are eligible, supply the original `taskKey` of the reviewed round. The receipt records apply, tree removal, member closure, and any retained recovery path. |
| `kick` | Removes a member. The default `keep_children: true` promotes the children. Explicit `discard_worktree` requires authority. |
| `reparent` | Moves a member under `parent`. Owners can use `parent: null` for the team root. |
| `adopt` | Recover a same-project team and optionally supply a continuation message. |
| `resume` | Resume an interrupted member with an optional continuation `message`, `model`, and `effort`. A managed lead can select options allowed by its `run` permissions for a member in its own subtree. Overrides must be supported by the member's bound backend and also apply when resuming through an account handoff. |
| `strays`, `sweep` | List or clean up unclaimed members. Owner-only. |
| `proxy` | Set `proxy` to a port, URL, `"faswitch"`, or `"direct"`. `target` defaults to `all` and can select one headless backend. |
| `feedback` | Supply `kind` (`problem` or `friction`) and `message`, with optional `severity` and `name`. |

`futureaide_status({ detail: true })` reads caller context, return-channel readiness, models, and routes. If a connection closes before you receive a definitive receipt, treat the write as `write-outcome-unknown` and check the original operation. Use its member name or original task key to inspect the task and input receipts, or read the board for a board post. Confirm the outcome before retrying the same write.

## Managed callers

Headless helpers can ask, report, send feedback, and post ordinary board messages. Leads can manage their authorized descendants. Reviewers can dispatch fresh read-only once Codex scouts, read their reports, answer questions, and stop their scouts. Reviewer urgent posts are restricted to eligible scouts they directly own. Proxy writes and aggregate team views require an owner.

## Compatibility

Current desktop discovery exposes `futureaide_run`, `futureaide_wait`, `futureaide_answer`, `futureaide_list`, `futureaide_board`, `futureaide_team`, `futureaide_status`, and `futureaide_inspect`. The v2.5 HTTP surface without the 2.6 contract retains its original argument and receipt formats, including both references for `view: "report"`. Frozen managed bridges retain their role-specific names and Claude allowlists. [Legacy scoped calls](skills/futureaide-control/references/legacy-workflows.md)

On the CLI, `--keys` retains the original fixed wait. Use `--task-keys KEY --follow-chain` with the original conversation binding to follow a chain. `--names` accepts comma-separated names or a JSON string array for names that contain commas.
