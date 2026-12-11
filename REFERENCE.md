# FutureAide Control 参考

调度子代理的运行时配置与工具说明。日常直接调 `FAC_new_T`、`FAC_new_A`、`FAC_run`、`FAC_answer`、`FAC_team`（子代理另加 `FAC_ask`、`FAC_report`，没有 `FAC_new_T`）。

## 团队

- `FAC_new_T({ root })` 在 `<root>/.agents/` 下取最小空闲编号建 `teamN` 目录及其公用目录 `teams`，并把调用的对话绑定为这个团队的主控；回执 `teamN 创建成功`。只有最上层主控能建，受管子代理调用报 `permission-denied`。同一对话用同一 `root` 再调回 `teamN 已存在`，换 `root` 报 `team-exists`。
- 绑定后，该对话及全部下级用 `FAC_new_A` 新建的成员都在这个团队：每人一个 `<root>/.agents/teamN/<name>/` 目录，首轮提示告诉成员自己的目录与公用目录。成员名即目录名，不能含 `<>:"/\|?*`、结尾点或空格，也不能是设备名。成员被删除（`FAC_team` 的 `delete` 或自动回收）时同步删除它的目录；删不掉的（文件被占用、路径上有链接）保留。
- 建团队前已有的成员没有目录；没建团队时 FAC 照常工作，只是不建目录。

## 新建、续派与答复

- 要在指定版本独立工作，给 `FAC_new_A` 同时传 `worktree:true` 和完整的 `baseSha`（40 或 64 位提交 SHA）。未传两项时仍按预设。隔离失败先查明原因，不能在另一份代码上验收。
- 常规续派用 `FAC_run({name, message, ifIdle:true})`。成员尚在工作或等答复时返回 `member-active`，不改任务、不排队、不打断。答疑用 `FAC_answer`。只有明确需要抢占时才用默认的紧急续派。
- `FAC_new_A({ name, message, target?, model?, effort?, worktree?, baseSha? })` 新建成员并发首个任务。`target` 取 `codex-cli`/`claude-cli`/`agy-cli`，`model` 为模型名，`effort` 为推理强度（如 `low`/`medium`/`high`/`xhigh`）；传了的覆盖预设，没传的按预设补，都没有走默认。名字在本对话团队树里已被占用、或团队里已有同名目录时自动编号：`worker` 依次取 `worker2`、`worker3`，`worker1` 取 `worker2`。回执 `name` 为实际名字，另带 `result`（`<name> 创建成功`）、`taskKey` 与 `wakeCmd`；并发新建同名成员各得一个编号。
- `FAC_run({ name, message })` 默认插队（`urgent`）直接发给已有成员：运行中抢占当前轮次优先投递（后端无法确认当前轮次能否安全停止时，可以拒绝请求），空闲/已停/失败成员立即高优续发；成员不存在报 `agent-not-found`，不自动创建。
- 后端、模型、推理强度、隔离工作树与附带提示词在配置 `presets` 预设；前三项也可在 `FAC_new_A` 直接传。成员默认常驻（`persistent`），做完保留，可继续用 `FAC_run` 派活；`name` 前加 `once:`（如 `once:worker1`）为一次性：`FAC_new_A` 新建一次性成员，`FAC_run` 把已有成员改为一次性，这一轮做完即回收。预设的 `lifetime` 也可设 `once`。受管 CLI 底层仍支持 `queue`（将新任务排在当前输入之后）与 `steer`。
- `FAC_answer({ name, message, question_id? })` 答复提问，省略 `question_id` 答最早一条。
- 派发成功返回 `name`、`taskKey` 与 `wakeCmd`。每个受管 CLI 都须绑定代理端口/URL，支持显式选择 `direct`。
- 本机代理可按端口在配置 `proxyLaunch` 登记启动命令，如 `"proxyLaunch": { "7890": { "command": "proxy/mihomo.exe", "args": ["-d", "proxy"] } }`（相对路径按配置文件目录解析，`cwd` 默认命令所在目录）。绑定 `127.0.0.1`/`localhost` 的端口没有监听时，FAC 在首次查路由时隐藏拉起它，独立于 FAC 进程，所有派发等它就绪（`startupTimeoutMs`，默认 15000）；端口被别的程序占着则不拉。

## Claude CLI 订阅目录

`claudeConfigDir` 指定主号目录，省略时取 `CLAUDE_CONFIG_DIR` 或 `~/.claude`。在基础配置或命名配置档中设置 `claudeFallbackHomes`，即可在主号之后按顺序使用备用订阅。要显式列出整个池，使用 `claudeHomes`。配置档可覆盖基础配置的列表和冷却时间。

```json
{
  "claudeFallbackHomes": [
    { "claudeConfigDir": "accounts/backup", "label": "backup", "proxyPort": 8080 }
  ],
  "claudeHomeCooldownMs": 1800000
}
```

每项可以是目录字符串，也可以是对象。目录字段兼容 `home` 和 `path`，相对路径以配置文件所在目录为准。`enabled: false` 停用条目。`proxy`（代理 URL）或 `proxyPort` 可覆盖该订阅的代理。`FUTUREAIDE_CLAUDE_FALLBACK_HOMES` 可用 JSON 数组或分号分隔路径覆盖配置中的列表。

首次登录备用目录可运行 `fac auth login claude-cli --claude-home backup`。选择器接受标签或目录路径。启用了多个目录时，请显式选择登录目标。某个订阅额度耗尽时，尚未发起可能产生副作用的工具调用且未取消的回合可切到健康订阅重试。耗尽目录默认冷却 30 分钟，后续回合优先使用当前健康目录。目标目录没有原生会话时，FAC 分配新的 Claude 会话 ID。

## CLI 瞬态重试

Codex、Claude 和 Antigravity 的受管 CLI 遇到上游过载、临时限流或连接中断时，会在同一账户目录自动重试。默认最多重试 5 次，连首次尝试共 6 次，每次等待 10000 毫秒。等待时回合保持运行，可随时取消。

在 `config.json` 的基础配置或命名配置档中设置 `cliTransientRetries`（整数 0 至 20，0 表示关闭）和 `cliTransientRetryDelayMs`（非负整数）。环境变量 `FUTUREAIDE_CLI_TRANSIENT_RETRIES` 和 `FUTUREAIDE_CLI_TRANSIENT_RETRY_DELAY_MS` 覆盖配置。

如果还没调用工具，新会话用原任务重新尝试，原生续会话保留会话 ID。调用过工具后，只有在同一账户目录能恢复原生会话、未调用 `FAC_ask` 或 `FAC_report` 且没有已接收回执时，才在原会话用简短续跑提示继续。后续瞬态重试沿用原会话。明确的额度或登录错误由可用的账户池处理，切换仍受工具副作用和回执约束，且整个回合共享一个瞬态重试预算。

## 派发预设

在基础 JSON 配置与命名配置档中设置 `presets` 对象，键即预设名称（区分大小写、非空，不含斜杠与控制字符）；配置档继承基础条目，同名称整条覆盖，设为 `null` 可删继承条目。

```json
{
  "presets": {
    "check": { "target": "codex-cli", "model": "gpt-6.2-sol", "effort": "high", "prompt": "只读核查并给出证据。" },
    "dev": { "target": "claude-cli", "model": "claude-opus-5-5", "effort": "high" }
  }
}
```

字段均为可选：`target`（`codex-cli`/`claude-cli`/`agy-cli`）、`model`（非空串）、`effort`（非空串）、`prompt`（非空提示词，首轮与系统提示自动注入）、`worktree`（布尔）、`lifetime`（`once`/`persistent`）。派发新成员时按成员名最后一段匹配：精确同名优先，其次「预设名 + 数字编号」（如 `check1`、`check2`、`check-1`、`check_02`），再退回最长前缀匹配。未指定 `target` 时默认 `codex-cli`（禁用则要求显式指定）。预设仅作用于新名称。

## 可用模型

在 `~/.config/futureaide-control/models.json` 为 `codex-cli`/`claude-cli`/`agy-cli` 设序数组；优先级依次为 `FUTUREAIDE_MODELS_CONFIG`、配置内联 `models`、`modelsConfigPath`、默认用户文件。未配置用原生目录，空数组禁用全部模型。

agy 的 `gemini-4-carbon` 支持 `low`/`medium`/`high`，`gemini-4-neon` 另支持 `xhigh`（`max` 映为 `xhigh`），默认 `high`。所有者用 `fac models set <target> m1,m2` / `fac models reset [target]` / `fac models` 查看与维护。

## 执行进程的资源限制

在基础配置与命名配置档中设以下 JSON 数字字段（省略走默认）：

| 字段 | 默认值 | 范围与效果 |
| --- | ---: | --- |
| `cpuHardCapPercent` | 85 | 1–100 整数。共享 Windows 作业将总 CPU 上限钉在配置值与 85% 中较低者。 |
| `maxGlobalRunning` | `min(192, max(32, floor(total physical memory in GiB × 3)))` | 正安全整数。全局运行数达上限时新进程排队。 |
| `minFreePhysicalMemoryMB` | 2048 | MiB 基准值：`normal`=基准（2048），`low`=基准+1024（3072），`high`=max(512, 基准-768)（1280）；0 关闭检查。 |
| `workerActiveProcessLimit` | 48 | 1–4,294,967,295 整数。单执行进程作业内最大并发进程数。 |
| `workerMemoryLimitMB` | 4096 | MiB 正整数。单执行进程作业可提交内存上限。 |

两项内存上限最高 8,589,934,591 MiB。共享作业使用 `IDLE_PRIORITY_CLASS`，未显式设 `UV_THREADPOOL_SIZE` 时默认 `2`。宿主外层作业阻止共享作业时，新进程串行等待并将准入上限降为 1，单作业 CPU 限为 `max(1, floor(min(cpuHardCapPercent, 85) × 100 / maxGlobalRunning)) / 100`。

## 等待与查管

- 等待：派发后关宿主超时，后台跑一次回执里的 `wakeCmd`；多批在途时用一条 `fac-wait` 覆盖全部成员名与任务键（多成员默认 `all`，遇提问与失败提前返回）。Claude 多会话工作区用 `-c`（`--conv`）传 ≥8 位唯一前缀。受管子代理等下级时可收 `parentAnswers`。
- 需要中途放行时，给当前回执的 `wakeCmd` 追加 `--reports`，或用 `fac-wait --task-keys K1,K2 --barrier any --reports`。收到本轮未读的 `FAC_report({ message, final: false })` 时立即返回，`results` 含成员名、任务键及消息摘要（最多 500 个 UTF-16 码元后加省略号）。此时 `done: false`，成员仍在执行。用原命令继续等，同一进度只返回一次。已有终态时优先返回终态。省略该选项时进度保持静默。`--reports` 不能与 `--raw`、`--keys` 或 `--follow-chain` 同用。
- 异常唤醒：启动/执行失败以及子代理退出未调回调，都会在 `events` 返回 `{ name, type: "failed", taskKey, error }`。
- 查管 `FAC_team`：省略 `action` 时，带 `view`/`task`/`max_messages`/`offset`/`limit` 走 `inspect`，否则默认 `list`。

| `FAC_team` `action` | 用法与效果 |
| --- | --- |
| `list`（默认） | 列出可见成员；可传 `name`、`state` 筛选。 |
| `inspect` | 查活跃与最近归档成员：`view` 取 `summary`（默认）/`messages`（`max_messages`）/`changes`（`task`）/`report`（`task`/`offset`/`limit`，UTF-16 码元）。长汇报（>25,000 码位）分页读取。 |
| `stop` | 停指定成员及后代，保留上下文与工作树；后续可用 `FAC_run` 续派恢复。 |
| `delete` | 删除成员（`name` 支持单个名称与名称数组）；默认 `keep_children: true`，`discard_worktree: true` 删工作树。 |
| `merge` | 先 `inspect(view="changes")` 审查隔离改动，再按 `name` 合并。 |
| `reparent` | 移到 `parent` 下（所有者传 `null` 移回根）。 |

连接在写回执返回前断开会报 `write-outcome-unknown`，先用 `FAC_team` 核实原操作，再决定是否重试。

## 受管子代理

受管 CLI 子代理持有 `FAC_ask`、`FAC_report` 与 `FAC_new_A`、`FAC_run`、`FAC_answer`、`FAC_team`（只管自身子树，禁止越权与所有者操作，不能建团队）。必须请上级作决定时才调 `FAC_ask({ message })` 停步，进度调 `FAC_report({ message, final: false })`，完工调 `FAC_report({ message, final: true })`。

## MCP 表面与命令行

MCP 严格只开放 5 个主工具（`FAC_new_T`、`FAC_new_A`、`FAC_run`、`FAC_answer`、`FAC_team`）与 2 个子代理回调工具（`FAC_ask`、`FAC_report`），不保留任何隐藏旧工具名、旧动作与多余入参。命令行保留 `fac-wait`、`fac models`、`fac proxy`、`fac auth login`、`fac cleanup`、`fac profiles` 等运维命令（`fac --help` 查看）。
