# agy-kit

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 22](https://img.shields.io/badge/Node.js-%3E%3D22-339933.svg)](https://nodejs.org/)
[![MCP Compatible](https://img.shields.io/badge/MCP-Antigravity%20%26%20Codex-6366f1.svg)](https://modelcontextprotocol.io/)
[![i18n](https://img.shields.io/badge/UI-中文%20%7C%20English-0ea5e9.svg)](#included-plugins--插件一览)

**Stop losing context across AI coding sessions.** Every time you start a new chat on a multi-iteration feature, AI forgets past decisions and you repeat the same background — **agy-kit** fixes that with **Storyline** (feature Kanban + auto Context Pack + self-hosted sync & Web UI), alongside a zero-dependency **Statusline HUD** and local-first **Session Insights** for **Google Antigravity (`agy`) & Codex**.

**解决 AI 编程多轮迭代“新开会话就失忆、反复重述背景与约束”的痛点。**面向 **Google Antigravity (`agy`) 与 Codex** 的开源插件与 MCP 工具集：核心 **Storyline** 以功能故事线沉淀规格、决策与历史摘要，一键注入 Context Pack（支持本地私有 + 自建同步共存、独立浏览器网页版、中英双语），同时内置零依赖终端状态栏 HUD 与本地会话洞察报告。

![Storyline Kanban & Web UI Preview](./plugins/storyline/assets/preview-board-en.png)

---

## Included Plugins / 插件一览

| Plugin | What Problem It Solves / 解决什么问题 | Docs |
| :--- | :--- | :--- |
| **[`storyline`](./plugins/storyline)** | **Stop losing context across AI coding sessions.** Organizes long-lived features (`Storyline -> Task -> Conversation Run`), auto-builds Context Packs, precipitates iteration summaries, supports **Local + Self-Hosted HTTP/SQLite Sync coexistence**, **standalone Browser Web UI (SSE live refresh)**, **Product/Release quick filters**, **zh/en UI**, and **Codex MCP** interoperability.<br/>解决多轮 AI 迭代新开会话断片问题：三层故事线看板 + Context Pack 一键注入 + AI 自动沉淀 + 本地私有/自建同步共存 + 独立浏览器网页版 + 产品/版本筛选 + 中英双语 + Codex 互通。 | [中文](./plugins/storyline/README.md) · [English](./plugins/storyline/README.en.md) |
| **[`agy-hud`](./plugins/agy-hud)** | **Always see model, context & quota at a glance.** Zero-dependency modular CLI statusline HUD showing active model, context/5h/weekly quota bars, cache hit rate, session title, Git branch/dirty state, and step progress.<br/>零依赖模块化终端状态栏 HUD，实时展示模型、上下文/配额进度条、缓存命中率、会话标题与 Git 状态。 | [README](./plugins/agy-hud/README.md) |
| **[`agy-insights`](./plugins/agy-insights)** | **Turn coding history into actionable insights.** Local-first session analytics & 3-stage AI insights report generator (`report.html` + `report.json`) via `/insights`.<br/>本地优先会话分析与三阶段 AI 洞察报告生成器，一键产出可视化 `report.html`。 | [README](./plugins/agy-insights/README.md) |

---

## Quick Start / 30 秒快速上手

### 1. Storyline — Antigravity Plugin / Codex / Standalone Web UI

**Install in Antigravity (`agy`):**

```bash
agy plugin install https://github.com/tohnHui/agy-kit/tree/main/plugins/storyline
```

**Or run the standalone Web Kanban in any browser (no Antigravity required):**

```bash
git clone https://github.com/tohnHui/agy-kit.git
cd agy-kit/plugins/storyline
node dist/sync-server.mjs --port=8787 --data-dir=./sync-data
# Open http://127.0.0.1:8787/ in your browser
```

**Share the same Storyline board with Codex:**

```bash
cd agy-kit/plugins/storyline
npm run setup:codex
```

### 2. `agy-hud` — Statusline HUD

```bash
# Install via agy plugin
agy plugin install https://github.com/tohnHui/agy-kit/tree/main/plugins/agy-hud

# Or initialize directly from local checkout
node plugins/agy-hud/bin/agy-hud.mjs init standard
node plugins/agy-hud/bin/agy-hud.mjs preview full
```

### 3. `agy-insights` — Session Insights Report

```bash
agy plugin install https://github.com/tohnHui/agy-kit/tree/main/plugins/agy-insights
# Then run `/insights` inside Antigravity
```

---

## Architecture / 仓库结构

```text
agy-kit/
├── .agents/plugins.json       # Local workspace plugin registration
├── marketplace.json           # Remote plugin catalog
└── plugins/
    ├── storyline/             # Feature Storyline Kanban MCP App + HTTP/SQLite Sync Server + Web UI
    ├── agy-hud/               # Zero-dependency Statusline HUD + /hud-setup skill
    └── agy-insights/          # Local session analytics & /insights report generator
```

Validate any plugin locally before submitting a PR:

```bash
agy plugin validate --strict ./plugins/<plugin-name>
```

## Contributing / 参与贡献

Issues, feature ideas, and Pull Requests are welcome! See [CONTRIBUTING.md](./CONTRIBUTING.md) for local testing and plugin validation steps.

If this toolkit saves you time, a Star on GitHub helps more Antigravity & MCP developers discover it.

## License

[MIT](./LICENSE)
