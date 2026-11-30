# agy-insights

Zero-dependency, local-first session analytics and 3-stage AI insights report generator for **Google Antigravity CLI & Desktop**.

零第三方依赖、纯本地分析的 Google Antigravity 会话复盘与交互式 HTML 洞察报告插件（对标 Claude Code `/insights`）。

## Features / 核心特性

- **Zero dependencies & Zero extra API keys**: Pure Node.js (`>= 18`); AI stages invoke your locally logged-in `agy -p --json-schema`.
- **Estimate before spending quota**: `--estimate-only` shows substantive session count, facet cache hits, and planned model calls upfront.
- **Batched pipeline with incremental cache (5–10× faster)**:
  1. Scan `~/.gemini/antigravity/brain` & `~/.gemini/antigravity-cli/brain` (deduplicated, substantive filter `≥2 user turns & ≥1 min`, report-self filter).
  2. Pack 6 condensed sessions per `agy -p` call using auto-detected latest fast models from `agy models` (prefers newest `hydrogen` → `flash` → active default, cached 24h) with versioned per-session facet cache.
  3. Run a single unified synthesis call on the balanced fast-high tier (or `--insight-model` override) to produce evidence-backed `project_areas`, `what_works`, `friction_patterns`, ready-to-paste `AGENTS.md` rules, `skill_ideas`, and `At a Glance`.
- **Self-contained interactive HTML + native Markdown Artifact**: Zero external CDN `report.html` (dark/light manual toggle, `Practical` / `Full` tabs, 24h heatmap, expandable source evidence, one-click rule copy) plus `report.md` with Mermaid charts & Alerts for Antigravity Desktop and CLI `/artifact` review.

## Usage / 常用命令

```bash
# 1. Generate 3-stage AI insights report directly (Claude Code /insights style)
node bin/agy-insights.mjs --days 30 --lang zh-CN --profile practical

# 2. Instant offline stats report (0 model calls)
node bin/agy-insights.mjs --days 30 --lang zh-CN --no-llm --no-open

# 3. Optional: estimate scope and planned model calls before running
node bin/agy-insights.mjs --estimate-only --days 30 --lang zh-CN

# 4. English full diagnostic view
node bin/agy-insights.mjs --days 30 --lang en --profile full --no-open
```

## Development / 开发与测试

```bash
npm test
```
