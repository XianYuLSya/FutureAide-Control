# FutureAide Control 参考

## 派发与答复

- `fac_run({ name, message })` 启动成员或继续派发给已有成员。批量派发用 `tasks`，包含 1 至 20 项，每项都指定自己的名称和任务消息。并行成员使用不同名称。
- 用 `worktree: true` 隔离改动。相对 `workdir` 从调用方获授权的工作区起算，绝对路径也须位于该工作区内。指定 `workdir` 和 `worktree: true` 时，会在该工作区内选取一个 Git 检出目录，可用 `baseSha` 将新工作树固定到完整的提交 SHA。向已有工作树的成员指定工作目录时，必须与该成员绑定的目录一致。
- 新成员默认使用 `once`。成员忙碌时，`queue` 将新任务排在当前输入之后，`urgent` 优先投递。现有集成也可指定 `steer`。后端无法确认当前轮次能否安全停止时，可以拒绝请求。
- `fac_answer({ name, message })` 回答最早待答的问题。需要指定问题的集成可传入 `question_id` 或 `questionIds`。
- 派发成功时返回 `name`、`taskKey` 和 `wakeCmd`。批量派发返回各项结果 `items` 和一个统一的 `wakeCmd`。
- 在 CLI 中运行 `fac team run NAME --message TEXT`，按需指定 `--target`、`--model`、`--effort` 或 `--workdir`。运行 `fac team run --help` 查看可用选项。如果 `workdir` 超出授权范围，请选择调用方工作区内的目录，或请上级从获授权的工作区派发。

## 派发预设

在基础 JSON 配置或命名配置档中设置 `presets`。每个键都是区分大小写的非空成员名前缀，不能含斜杠或控制字符。配置档继承基础条目。配置档定义的前缀会替换同前缀的整个条目，将该前缀设为 `null` 可删除继承条目。

```json
{
  "presets": {
    "check": { "target": "codex-cli" },
    "check-deep": { "target": "claude-cli", "worktree": true }
  }
}
```

每个条目至少提供一项 `target`（`codex-cli`、`claude-cli` 或 `agy-cli`）、`model` 或 `effort`（非空字符串）、`lifetime`（`once` 或 `persistent`）或 `worktree`（布尔值）。

新成员只使用一个预设，取成员名最后一段匹配的最长前缀。例如，`check-deep-1` 使用 `check-deep`。优先采用派发时显式提供的值，批量派发中各单项的值优先于共享值。匹配的预设补齐缺省字段，再由运行时默认值补齐其余字段。显式指定 `worktree: false` 或 CLI 的 `--no-worktree` 可覆盖预设中的 `worktree: true`。

请求和匹配的预设均未指定 `target` 时，若已启用 `codex-cli`，派发默认使用它。若 `codex-cli` 已禁用，派发会要求显式指定目标，并列出已配置的前缀（若有）。请指定已启用的目标，或选择匹配已启用目标的预设名称前缀。

已有成员保留其后端、生命周期和工作树绑定。预设只应用于新名称。继续派发时可显式指定 `model` 或 `effort`。

## 可用模型

在 `~/.config/futureaide-control/models.json` 中为 `codex-cli`、`claude-cli` 或 `agy-cli` 设置有序数组。自定义 FutureAide 配置可在 `models` 中内联提供数组，也可用 `modelsConfigPath` 指向相对于该配置文件的路径。FutureAide 使用顺序中的第一个可用来源，依次为 `FUTUREAIDE_MODELS_CONFIG` 指定的文件、内联 `models`、`modelsConfigPath` 指定的文件，以及默认运行时的默认用户文件。

未配置的后端使用原生模型目录。空数组表示禁用所有模型。已配置的后端优先使用列表中的原生默认模型，若列表里没有则使用第一项。状态查询和派发都读取当前列表。

agy 的 `gemini-4-carbon` 可用 `low`、`medium` 或 `high`，`gemini-4-neon` 还可用 `xhigh`。两者默认 `high`。列出模型系列会启用该系列支持的档位 ID，并在状态中显示系列名。只列出完整的档位 ID 时仅允许该档位。Neon 将 `max` 映射为 `xhigh`。

所有者可用 `fac models set <target> m1,m2` 更新单个列表，或用 `fac models reset [target]` 恢复原生模型发现。运行 `fac models` 查看实际生效的列表。`fac_status` 的 `modelCatalog[target]` 提供已配置后端的 `models` 和 `defaultModel`。

## 执行进程的资源限制

在基础配置或命名配置档中设置以下 JSON 数字字段。配置档继承省略的字段。未配置时使用下表的默认值。

| 字段 | 默认值 | 范围与效果 |
| --- | ---: | --- |
| `cpuHardCapPercent` | 85 | 1 至 100 的整数。共享 Windows 作业对象将所有执行进程的 CPU 占用总量限制在配置值与 85% 中的较低值。 |
| `maxGlobalRunning` | `min(192, max(32, floor(total physical memory in GiB × 3)))` | 正安全整数。跨所有者和窗口的共享运行数达到该上限时，新进程须等待。公式中的物理内存总量以 GiB 计。 |
| `minFreePhysicalMemoryMB` | 2048 | 以 MiB（1,048,576 字节）计的非负整数基准值。`normal` 的阈值为基准值（默认 2048 MiB），`low` 为基准值 + 1024 MiB（默认 3072 MiB），`high` 为 `max(512, baseline - 768)` MiB（默认 1280 MiB，其中 `baseline` 为基准值）。可用物理内存低于相应阈值时，新进程须等待。等于阈值即可启动。基准值为 `0` 时，三个优先级都跳过检查。 |
| `workerActiveProcessLimit` | 48 | 1 至 4,294,967,295 的整数。单个执行进程的 Windows 作业中可同时活动的进程数上限，含执行进程自身。 |
| `workerMemoryLimitMB` | 4096 | 以 MiB 计的正整数。单个执行进程的 Windows 作业可提交的内存总量上限。 |

两项内存配置最多接受 8,589,934,591 MiB，以保证换算成字节时精确。共享 Windows 作业设置 CPU 使用率和 `IDLE_PRIORITY_CLASS`。进程数和已提交内存限制分别应用于各执行进程的作业。环境未设置 `UV_THREADPOOL_SIZE` 时，Node 执行进程及其后代继承 `UV_THREADPOOL_SIZE=2`。显式设置的值会保留。

如果无法应用共享 Windows 作业（例如宿主已有外层作业），该执行进程会等待其他正在运行的执行进程退出，并在占用运行名额期间将共享准入上限降为 1。如果单个 Windows 作业支持 CPU 使用率控制，其硬上限百分比为 `max(1, floor(min(cpuHardCapPercent, 85) × 100 / maxGlobalRunning)) / 100`。公式使用准入上限降为 1 前实际生效的名额数，按 0.01 个百分点向下取整，最低为 0.01%。如果宿主拒绝附加作业控制，执行进程按 Windows 已接受的控制运行。新进程启动时仍检查可用内存。

## 等待与查看

- 关闭宿主超时，在后台运行回执的 `wakeCmd` 一次。要覆盖多个回执，用一条 `fac-wait` 命令选择在途成员名或任务键。多个成员默认使用 `all`。有待答问题或失败轮次时，即使还有在途任务也可返回。受管子代理等待自己的下级时，可以收到 `parentAnswers` 条目。
- 启动失败、执行失败，或 CLI 执行进程退出前未调用上级回调，都会唤醒直接上级。在 `events` 中读取 `{ name, type: "failed", taskKey, error }` 失败条目。`error` 说明问题和后续处理方式。
- 仍有在途任务时，CLI 等待会跳过只汇报进度的更新并继续等待。用 `--timeout SECONDS` 限制等待时间。只查看当前状态时，调用 `fac_wait({ timeout_seconds: 0 })`。单次短等最多 45 秒，随后用后台 CLI 等待剩余任务。
- 在 Claude 中，回执可附带 `-c` 来选择会话。如果同一工作区匹配多个会话，用 `-c`（别名 `--conv`）传入至少八个字符的唯一前缀或完整 ID。
- 用 `taskKeys` 等待指定轮次，传入 `followChain: true` 可纳入后续轮次。等待开始时用 `names` 选择成员。要从 MCP 的结果继续等待，将返回的 `nextCursor` 传给 `after`。CLI 用 `fac-wait --raw --after CURSOR` 续接游标。
- 最终汇报不超过 25,000 个 Unicode 码位时原样返回。更长的汇报提供 `reportFile` 和提交引用，也可在 `fac_inspect` 的 `report` 视图中读取。查看历史时也能看到进度汇报。
- `fac_list({ name })` 选择单个成员。省略 `name` 会列出可见团队，也可传 `state` 按成员状态筛选。
- `fac_inspect({ name })` 选择活跃成员，或最近归档的 `once` 成员。`view: "summary"` 查看状态和汇报历史，`view: "messages"` 查看对话和输入回执，`view: "changes"` 查看改动路径，`view: "report"` 读取最新汇报。汇报的偏移量和长度按 UTF-16 码元计。

## 公告板与团队

用 `fac_board({ limit, after_seq })` 读取公告板，提供 `message` 可发帖。可在正文中用 `@parser1` 这样的提及来通知成员。发紧急消息前须有权通知所有目标。

| `fac_team` 操作 | 参数与效果 |
| --- | --- |
| `stop` | 停止指定成员及其后代，保留上下文和工作树。 |
| `merge` | 仅有一个符合条件的工作树时，按 `name` 选择已审查的轮次。有多个符合条件的工作树时，传入原派发的 `taskKey`。回执记录改动应用、工作树移除、成员关闭和仍保留的恢复路径。 |
| `kick` | 移除指定成员。默认 `keep_children: true`，将直属下级上移。显式指定 `discard_worktree` 需要相应权限。 |
| `reparent` | 将指定成员移到 `parent` 下。所有者可用 `parent: null` 移到团队根节点。 |
| `adopt` | 恢复指定成员，或用 `name: "auto"` 接管符合条件的同项目团队。所有者可用 `message` 给指定成员派发后续任务。 |
| `resume` | 恢复指定成员，可附带后续任务消息。切换账户接手时，也可以覆盖后端支持的模型和推理强度。 |
| `strays`, `sweep` | 列出或清理无人认领的成员。仅所有者可用。 |

`fac_status({})` 返回就绪状态、启用的后端和容量。如果连接在明确的写入回执返回前断开，按 `write-outcome-unknown` 处理，先按成员名、任务键或公告板历史核实原操作，再决定是否重试。

## 受管调用方

受管 CLI 子代理可用相同的八个主要工具，以及 `ask_parent`、`report_parent` 和 `feedback`。它们可管理自己的下级，访问其他团队和执行所有者操作仍受所有权限制。用 `report_parent({ message, final: false })` 向直接上级汇报进度，用 `report_parent({ message, final: true })` 提交最终结果并结束任务。需要上级决定时用 `ask_parent` 提问，回复子代理的问题用 `fac_answer`。

## 兼容性

现有集成仍可使用 `futureaide_run_agent`、`futureaide_wait_agents`、`futureaide_answer_agent`、`futureaide_read_report`、`futureaide_cli_proxy` 等旧别名。旧版派发、`resume` 和 `adopt` 调用可携带旧字段 `timeout` 或 `timeout_minutes`，这两个字段会被忽略。现有成员选择器和汇报分页仍接受适用的旧键，例如 `target`、`task_key`、`taskKey` 和 `submission_ref`。旧版 HTTP 客户端继续使用协商的回执格式。已退役的宿主和对等端命令会返回明确错误。

低频操作可使用兼容的团队操作 `proxy`，将无头后端或 `all` 的路由设为端口、URL 或 `"direct"`。`feedback` 操作接受 `kind`（`problem` 或 `friction`）、`message`，以及可选的 `severity` 和 `name`。在支持的调用中，现有调用方可传入 `detail: true` 获取扩展回执。

在 CLI 中，`--keys` 选择固定轮次。用 `--task-keys KEY --follow-chain` 加上原会话绑定可追踪任务链。`--names` 接受逗号分隔的名称，名称本身包含逗号时可传 JSON 字符串数组。运行 `fac --help` 查看可用命令。
