# agy-hud

Zero-dependency, cross-platform, modular statusline HUD for **Google Antigravity CLI (`agy`)**.

零第三方依赖、跨平台、模块化小组件架构的 `agy` CLI 底部状态栏 HUD。

## Features / 核心特性

- **Zero dependencies**: Pure Node.js (`>= 18`), runs directly without `npm install`.
- **Modular widgets**: 12 built-in widgets arranged freely across 1, 2, or 3+ lines.
- **Multi-project friendly**: Directory auto-shortening + Git branch, short commit hash, ahead/behind, and staged/modified/untracked counters with 3s temp cache & `.git/HEAD` fallback.
- **Unified progress bars**: Context window, 5-hour quota, and weekly quota bars (configurable `used` or `remaining` mode) with threshold coloring and reset countdowns.
- **Session insight (optional `full` preset)**: Prompt cache hit rate + incremental `transcript.jsonl` tail reader (latest tool call, subagent count, step progress, and session duration).
- **Terminal-safe**: CJK/Emoji width-aware truncation, automatic narrow-window adaptation, and `NO_COLOR` support.

## Preview / 效果示例

**`standard` preset (2 lines, default):**

```text
[Gemini 4 Neon (High)] | CTX █░░░░░░░ 10% (86.8k/1M) | 5h:░░░░░ 6%(3h46m) wk:░░░░░ 2%(6d21h) | auto | idle
# Qt登录页重构 | DIR D:\_work\Study | GIT main @a1b2c3d ↑1 +2 ~1
```

**`full` preset (3 lines):**

```text
[Gemini 4 Neon (High)] | CTX ██░░░░░░ 25% (256k/1M) | CACHE 93% | 5h:█░░░░ 18%(3h26m) wk:░░░░░ 6%(6d0h) | auto | working
# Qt登录页重构 | DIR D:\TH\agy-kit | GIT main @a1b2c3d clean
TOOL edit_file sub:1 | STEPS 3/5 编写单元测试 | TIME 27m
```

## CLI Commands / 命令说明

```bash
# Auto-configure ~/.gemini/antigravity-cli/settings.json (creates settings.json.bak)
node bin/agy-hud.mjs init [compact|standard|full]

# Switch layout presets
node bin/agy-hud.mjs preset compact    # 1 line
node bin/agy-hud.mjs preset standard   # 2 lines (default)
node bin/agy-hud.mjs preset full       # 3 lines (with cache & transcript activity)

# Switch quota bar direction
node bin/agy-hud.mjs quota used        # Default: filled = used %
node bin/agy-hud.mjs quota remaining   # Inverted: filled = remaining %

# Preview locally without touching settings.json
node bin/agy-hud.mjs preview standard 116

# Restore default agy statusline
node bin/agy-hud.mjs reset
```

## Configuration / 配置文件

User configuration lives at `~/.gemini/antigravity-cli/agy-hud.json` (override path with `AGY_HUD_CONFIG`):

```json
{
  "preset": "standard",
  "quotaMode": "used",
  "contextWarnPct": 60,
  "contextDangerPct": 80,
  "quotaWarnPct": 60,
  "quotaDangerPct": 80,
  "gitCacheTtlMs": 3000,
  "noColor": false,
  "lines": [
    ["model", "context", "cache", "quota", "mode", "state"],
    ["title", "dir", "git"]
  ]
}
```

### Available Widgets / 可用小组件

| Widget | Description |
| :--- | :--- |
| `model` | Active model display name |
| `context` | Context window bar, percentage, and token ratio |
| `cache` | Prompt cache read hit rate (`cache_read / total_input`) |
| `quota` | 5-hour and weekly quota bars + reset countdowns (auto-selects `gemini-*` or `3p-*`) |
| `mode` | Execution mode (`auto`, `plan`, `accept-edits`) + `sandbox` flag |
| `state` | Agent state (`idle`, `working`, `thinking`, `error`) |
| `title` | Session title set via `/rename` (`conversation_title`) |
| `dir` | Shortened working directory |
| `git` | Branch, short commit hash, ahead/behind, staged/modified/untracked counters |
| `activity` | Latest tool call and subagent count from `transcript.jsonl` |
| `todos` | Latest `update_steps` checklist progress from `transcript.jsonl` |
| `duration` | Elapsed session duration from `transcript.jsonl` |

## Development / 开发与测试

```bash
npm test
npm run preview
```
