# agy-kit

Personal open-source toolkit & plugin marketplace for **Google Antigravity CLI (`agy`)**, designed as a clean Monorepo that grows over time with custom HUDs, Skills, Rules, Hooks, and MCP servers.

面向 **Google Antigravity CLI (`agy`)** 的个人开源插件工具箱（Monorepo 结构），便于持续沉淀与分发自定义 HUD、Skills、Rules、Hooks 与 MCP Server。

## Included Plugins / 已包含插件

| Plugin | Path | Description |
| :--- | :--- | :--- |
| **`agy-hud`** | [`plugins/agy-hud`](./plugins/agy-hud) | Zero-dependency modular statusline HUD (model, context/quota bars, cache hit rate, session title, directory, Git branch/commit/dirty state, transcript activity & step progress). |
| **`agy-insights`** | [`plugins/agy-insights`](./plugins/agy-insights) | Local-first session analytics & 3-stage AI insights report generator (`report.html` + `report.json`) via local `agy -p --json-schema`, with `/insights` skill. |
| **`storyline`** | [`plugins/storyline`](./plugins/storyline) | MCP App plugin organizing work into `Storyline (L1) -> Iteration Task (L2) -> Conversation Run (L3)` with a draggable Kanban/timeline UI, Context Pack injection, AI iteration summary precipitation, and shared-store Codex MCP interoperability. |

## Quick Start / 快速上手

### 1. Wire up `agy-hud` locally / 本地一键启用 `agy-hud`

```bash
# Default 2-line standard preset (model + context + 5h/wk quota + title + dir + git)
node plugins/agy-hud/bin/agy-hud.mjs init standard

# Or preview layouts without changing settings.json
node plugins/agy-hud/bin/agy-hud.mjs preview standard
node plugins/agy-hud/bin/agy-hud.mjs preview full
```

### 2. Install as an `agy` Plugin / 作为 `agy` 插件安装

```bash
# Local plugin validation (strict)
agy plugin validate --strict ./plugins/agy-hud

# Install after pushing to GitHub
agy plugin install https://github.com/tohnHui/agy-kit/tree/main/plugins/agy-hud
```

## Extending This Repository / 如何扩展新插件

Add any new Skill bundle, Rule pack, Hook set, or MCP server under `plugins/<plugin-name>/`:

```text
agy-kit/
├── .agents/plugins.json  # Local workspace plugin registration
├── marketplace.json      # Remote catalog for tohnHui/agy-kit
└── plugins/
    ├── agy-hud/          # Statusline HUD + /hud-setup skill
    ├── <my-skills>/      # Future: plugin.json + rules/AGENTS.md + skills/*/SKILL.md
    └── <my-mcp>/         # Future: plugin.json + mcp_config.json
```

Validate each plugin locally before pushing:

```bash
agy plugin validate --strict ./plugins/<plugin-name>
```

## Contributing / 参与贡献

Issues and Pull Requests are welcome — see [CONTRIBUTING.md](./CONTRIBUTING.md) for local test and plugin validation steps.

## License

[MIT](./LICENSE)
