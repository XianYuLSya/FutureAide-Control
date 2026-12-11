---
name: futureaide-control
description: 调度子代理。
---

调度子代理。工具前缀 `FAC_`，直接调用；改配置预设时读 [REFERENCE.md](REFERENCE.md)。

- 建团队：`FAC_new_T({ root })`，`root` 为项目根目录绝对路径，只有最上层主控能建；之后本对话及全部下级新建的子代理都归这个团队，各有 `<root>/.agents/teamN/<name>/` 目录，公用的放 `<root>/.agents/teamN/teams/`，删成员时同步删它的目录。
- 新建：`FAC_new_A({ name, message })`，`name` 用预设名加可选数字编号（如 `worker1`）套用预设，可另传 `target`/`model`/`effort` 直接指定执行端、模型、推理强度；同名自动编号，后续用回执里的 `name`。
- 常规续派加 `ifIdle:true`，忙时拒绝且保留当前任务。`FAC_run({ name, message })` 省略保护时给已有成员紧急续派，忙时插队打断当前轮。指定提交的隔离审查见 [参考](REFERENCE.md)。
- 常驻：成员默认常驻，做完保留；`name` 前加 `once:`（如 `once:worker1`）则这一轮做完即回收，`FAC_new_A` 与 `FAC_run` 都可用。
- 等待：派发后关宿主超时，后台跑一次回执里的 `wakeCmd`。多项任一交回能推进时加 `--barrier any`。
- 查管：`FAC_team({})` 默认列成员，传 `action` 做 `inspect`/`stop`/`delete`/`merge`/`reparent`；答问用 `FAC_answer`。
- 子代理先完成能独立做的事。只在上级必须决定时调 `FAC_ask({ message })` 并停步。进度用 `final:false`，完工调 `FAC_report({ message, final: true })`。
