# FutureAide Control 参考

调度子代理的运行时配置与兼容细节。日常直接调 `FAC_run`、`FAC_answer`、`FAC_team`（子代理另加 `FAC_ask`、`FAC_report`）。

## 派发与答复

- `FAC_run({ name, message })` 启动成员或续派给已有成员；批量用 `tasks`（1–20 项，每项仅填 `name` 和非空 `message`）。同 `name` 保留绑定，并行换 `name`（如 `worker1`、`worker2`）。
- 后端、模型、推理强度、隔离工作树与附带提示词统一在配置 `presets` 预设；新成员默认 `once`。成员忙碌时，受管 CLI 底层兼容 `mode`：`queue` 将新任务排在当前输入之后，`urgent` 优先投递，也可用 `steer`（后端无法确认当前轮次能否安全停止时，可以拒绝请求）。
- `FAC_answer({ name, message, question_id? })` 答复提问，省略 `question_id` 答最早一条。
- 派发成功返回 `name`、`taskKey` 与 `wakeCmd`（批量返回 `items` 与统一 `wakeCmd`）。CLI 用 `fac team run NAME --message TEXT`（`--help` 查选项）。每个受管 CLI 都须绑定代理端口或 URL，或显式选择 `direct`。

## 派发预设

在基础 JSON 配置或命名配置档中设置 `presets`，支持对象映射或对象数组两种写法。每个预设名称区分大小写、非空（不含斜杠或控制字符）；配置档继承基础条目，同名称整条覆盖，对象写法中设为 `null` 可删继承条目。

```json
{
  "presets": {
    "check": { "target": "codex-cli", "model": "gpt-6.2-sol", "effort": "high", "prompt": "只读核查并给出证据。" },
    "dev": { "target": "claude-cli", "model": "claude-opus-5-5", "effort": "high" }
  }
}
```

也可写成数组形式：`[{ "name": "check", "target": "codex-cli", "model": "gpt-6.2-sol", "effort": "high", "prompt": "..." }]`。

常用字段均为可选：`target`（`codex-cli`/`claude-cli`/`agy-cli`）、`model`（非空串）、`effort`（非空串）、`prompt`（非空提示词，首轮或系统提示自动注入）；另兼容可选 `worktree`（布尔）与 `lifetime`（`once`/`persistent`）。派发新成员时按成员名最后一段匹配：精确同名优先，其次「预设名 + 数字编号」（如 `check1`、`check2`、`check-1`、`check_02`），再退回最长前缀匹配。未指定 `target` 时默认 `codex-cli`（禁用则要求显式指定）。预设仅作用于新名称。

## 可用模型

在 `~/.config/futureaide-control/models.json` 为 `codex-cli`/`claude-cli`/`agy-cli` 设序数组；优先级依次为 `FUTUREAIDE_MODELS_CONFIG`、配置内联 `models`、`modelsConfigPath`、默认用户文件。未配置用原生目录，空数组禁用全部模型。

agy 的 `gemini-4-carbon` 支持 `low`/`medium`/`high`，`gemini-4-neon` 另支持 `xhigh`（`max` 映为 `xhigh`），默认 `high`。所有者用 `fac models set <target> m1,m2` / `fac models reset [target]` / `fac models` 维护；`FAC_team({ action: "status" })` 的 `modelCatalog[target]` 返回生效目录。

## 执行进程的资源限制

在基础配置或命名配置档中设以下 JSON 数字字段（省略走默认）：

| 字段 | 默认值 | 范围与效果 |
| --- | ---: | --- |
| `cpuHardCapPercent` | 85 | 1–100 整数。共享 Windows 作业将总 CPU 上限钉在配置值与 85% 中较低者。 |
| `maxGlobalRunning` | `min(192, max(32, floor(total physical memory in GiB × 3)))` | 正安全整数。全局运行数达上限时新进程排队。 |
| `minFreePhysicalMemoryMB` | 2048 | MiB 基准值：`normal`=基准（2048），`low`=基准+1024（3072），`high`=max(512, 基准-768)（1280）；0 关闭检查。 |
| `workerActiveProcessLimit` | 48 | 1–4,294,967,295 整数。单执行进程作业内最大并发进程数。 |
| `workerMemoryLimitMB` | 4096 | MiB 正整数。单执行进程作业可提交内存上限。 |

两项内存上限最高 8,589,934,591 MiB。共享作业使用 `IDLE_PRIORITY_CLASS`，未显式设 `UV_THREADPOOL_SIZE` 时默认 `2`。宿主外层作业阻止共享作业时，新进程串行等待并将准入上限降为 1，单作业 CPU 限为 `max(1, floor(min(cpuHardCapPercent, 85) × 100 / maxGlobalRunning)) / 100`。

## 等待与查管

- 等待：派发后关宿主超时，后台跑一次回执里的 `wakeCmd`；多批在途时用一条 `fac-wait` 覆盖全部成员名或任务键（多成员默认 `all`，遇提问或失败提前返回）。Claude 多会话工作区用 `-c`（`--conv`）传 ≥8 位唯一前缀。受管子代理等下级时可收 `parentAnswers`。
- 异常唤醒：启动/执行失败或子代理退出未调回调，都会在 `events` 返回 `{ name, type: "failed", taskKey, error }`。
- 查管 `FAC_team`：省略 `action` 时，带 `view`/`task`/`max_messages`/`offset`/`limit` 走 `inspect`，否则默认 `list`。

| `FAC_team` `action` | 用法与效果 |
| --- | --- |
| `list`（默认） | 列出可见成员；可传 `name` 或 `state` 筛选。 |
| `status` | 查服务就绪、后端状态、模型目录与容量。 |
| `inspect` | 查活跃或最近归档成员：`view` 取 `summary`（默认）/`messages`（`max_messages`）/`changes`（`task`）/`report`（`task`/`offset`/`limit`，UTF-16 码元）。长汇报（>25,000 码位）分页读取。 |
| `stop` | 停指定成员及后代，保留上下文与工作树。 |
| `merge` | 先 `inspect(view="changes")` 审查隔离改动，再按 `name`（多工作树补 `taskKey`）合并。 |
| `kick` | 移除成员（`name` 支持数组）；默认 `keep_children: true`，`discard_worktree: true` 删工作树。 |
| `reparent` | 移到 `parent` 下（所有者传 `null` 移回根）。 |
| `resume` | 恢复成员，可附 `message` 与覆盖 `model`/`effort`。 |
| `adopt` | 恢复成员，或 `name: "auto"` 接管同项目团队（所有者可附 `message`）。 |
| `priority` | 改优先级（`high`/`normal`/`low`，`subtree: true` 含下级）。 |

连接在写回执返回前断开会报 `write-outcome-unknown`，先用 `FAC_team` 核实原操作，再决定是否重试。

## 受管子代理

受管 CLI 子代理持有 `FAC_ask`、`FAC_report` 与 `FAC_run`、`FAC_answer`、`FAC_team`（只管自身子树，禁止越权与所有者操作）。遇阻调 `FAC_ask({ message })` 停步，进度调 `FAC_report({ message, final: false })`，完工调 `FAC_report({ message, final: true })`。

## 兼容性

底层静默保留旧工具名与旧参数调用（不出现在公开工具目录或精简 Schema 中）：`fac_run`/`fac_wait`/`fac_answer`/`fac_list`/`fac_board`/`fac_team`/`fac_status`/`fac_inspect`、`ask_parent`/`report_parent`/`feedback`，以及 `futureaide_*` v2.5/v2.4 别名；兼容 `target`/`model`/`effort`/`worktree`/`workdir`/`baseSha`/`lifetime`/`priority`/`mode` 显式传参、团队操作 `strays`/`sweep`/`proxy`/`feedback`、`detail: true`、旧字段 `timeout`/`timeout_minutes`（静默忽略）与旧选择器 `target`/`task_key`/`taskKey`/`submission_ref`。CLI 保留 `fac-wait`、`fac wait`、`fac board`、`fac team run` 等命令（`fac --help` 查看）。
