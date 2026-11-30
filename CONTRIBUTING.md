# Contributing to agy-kit / 贡献指南

Welcome! Pull Requests (PRs) and Issues are warmly appreciated.

欢迎通过 Issue 反馈问题或通过 Pull Request（PR）贡献新功能、Skill、Rule、Hook 或 MCP 插件。

## Workflow / 协作流程

1. **Fork** this repository to your own GitHub account.
2. Create a feature branch from `main` (e.g. `git checkout -b feat/my-widget`).
3. Make your changes and run local checks before opening a PR.
4. Open a **Pull Request** against `main` and describe what changed and how you verified it.

## Adding a New Plugin / 新增插件规范

Place new plugins under `plugins/<plugin-name>/` with a valid `plugin.json`:

```text
plugins/<plugin-name>/
├── plugin.json
├── README.md
├── skills/        # Optional
├── rules/         # Optional
├── hooks.json     # Optional (must be at plugin root)
└── mcp_config.json # Optional
```

Register the plugin in `.agents/plugins.json` and `marketplace.json` if it is ready for distribution.

## Pre-PR Checklist / 提交前检查

- Keep `plugins/agy-hud` zero-dependency (Node.js `>= 18` built-in modules only) and cross-platform (Windows / macOS / Linux).
- Run unit tests:
  ```bash
  cd plugins/agy-hud
  npm test
  ```
- Validate plugin manifests with `agy`:
  ```bash
  agy plugin validate --strict ./plugins/<plugin-name>
  ```
- Never commit personal credentials, API tokens, or private repository data.
