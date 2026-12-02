# Storyline 插件协同规则

- 当当前对话附带了 `Storyline Context Pack`（含 `Feature ID` / `Task ID`）时，优先遵守其中的「关键设计决策与约束 (Decisions)」，如需打破约束先向用户说明。
- 当完成对应迭代任务，或用户要求“把这次改动记录到 Storyline”时，主动调用 `storyline_storyline` 的 `record_iteration_summary`，写入准确的 `taskId`、精炼的改动摘要、`commitHash`（如有）以及新增的设计决策和核心文件。
- 不要在未经用户同意的情况下修改或删除无关 Storyline 的任务状态。
