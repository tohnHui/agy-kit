---
name: storyline
description: Quick entrypoint and routing guide for the Storyline MCP plugin (feature storylines, Kanban tasks, Context Packs, cross-storyline search, and iteration summary precipitation). Trigger when the user invokes `/storyline` or asks to open/search/continue/create/summarize a feature storyline, check past design decisions, or sync tasks to Storyline.
---

# Storyline Quick Routing Skill (`/storyline`)

Use the `storyline_storyline` MCP server tools directly so the user can manage feature storylines, load Context Packs, search history, and record iteration summaries from chat or CLI without hunting for menus.

## Intent → Tool Routing

| User Intent (Examples) | Action & MCP Tool(s) |
| :--- | :--- |
| `/storyline` / "打开 Storyline" / "看看当前进度" | Call `open_feature_board({})` (in desktop App) or `get_board_snapshot({})` (in CLI) and list active storylines & in-progress tasks concisely. |
| `/storyline 搜 <关键词>` / "查一下之前关于 XX 的决策" | Call `search_storyline({ query, project?, release? })`. If the user needs full details of a matched task, follow up with `get_task_detail({ taskId })`. |
| `/storyline 继续 <功能名>` / "接上这个功能继续做" | Locate the feature via `search_storyline` or `get_board_snapshot`, then call `get_feature_context_pack({ featureId, mode: 'index' })` first to save tokens. Only call `get_task_detail({ taskId })` for older tasks that are directly relevant. Strictly follow the feature's **Decisions**. |
| `/storyline 沉淀` / "把这次改动记录到 Storyline" | Inspect current conversation changes + recent git commit (`git log -1 --oneline` if applicable), then call `record_iteration_summary({ taskId, summary, commitHash?, newDecisions?, newKeyFiles?, nextStatus? })`. If no `taskId` is known, match the active task first and confirm only when ambiguous. |
| `/storyline 新建 <产品> <功能>` / "新建一条故事线" | Call `create_feature({ title, project?, spec?, decisions?, keyFiles?, scope? })` and optionally `create_task({ featureId, title, release?, owner?, status? })`. |

## Key Principles

1. **Prefer progressive disclosure**: Use `search_storyline` and `get_feature_context_pack({ mode: 'index' })` first instead of dumping the full board snapshot, keeping context lean.
2. **Respect Decisions**: Treat a feature's `decisions` list as binding architectural constraints unless the user explicitly approves changing them.
3. **Never modify unrelated tasks**: Only update or transition the task the user is working on.
4. **Stay concise**: Reply in the user's language (Chinese or English) with clear next actions.
