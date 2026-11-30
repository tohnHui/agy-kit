---
name: insights
description: >-
  Generate local Antigravity usage and session insight reports (report.html,
  report.md, and report.json) from ~/.gemini/antigravity and
  ~/.gemini/antigravity-cli session history. Use when the user asks to analyze
  Antigravity sessions, review usage patterns, find recurring friction or
  AGENTS.md improvements, or run /insights.
---

# Antigravity Session Insights

Use the bundled zero-dependency CLI at `bin/agy-insights.mjs` (two directories
above this `SKILL.md` file) to analyze local `transcript.jsonl` history and
generate `report.html`, `report.md`, and `report.json`.

## Workflow (Claude Code `/insights` Direct Execution + Antigravity CLI/Desktop UI)

1. **Show live checklist progress via `update_steps`** (works natively in both
   Antigravity CLI and Antigravity Desktop):
   - Step 1 (`in_progress`): Scan history & run batched AI insights
   - Step 2 (`pending`): Publish Artifact preview & deliver report links

2. **Run directly without asking for confirmation first** (unless the user
   explicitly asks to estimate first), writing outputs into the current
   conversation's artifact directory so `read_file` is never blocked by the
   `~/.gemini/antigravity-cli` system protection boundary:
   ```bash
   node "<plugin-root>/bin/agy-insights.mjs" --days 30 --lang zh-CN --profile practical --no-open --out-dir "<artifact-directory>/insights-report"
   ```
   - While the command runs, keep any interim status message to one plain
     sentence (e.g., "正在分析最近 30 天会话并生成洞察报告…"). Do NOT mention
     internal model IDs, batch counts, cache counts, or raw script logs unless
     the user explicitly asks for diagnostics.
   - If the command exits with a non-zero status (e.g., `agy` is missing,
     unauthenticated, or all AI batches failed), report the error from stderr
     directly to the user and do NOT present the fallback stats output as a
     completed AI insights report.
   - Existing per-session facets are cached automatically; subsequent runs only
     extract new sessions incrementally.
   - Respect explicit user overrides:
     - Days window: `--days 7` / `--days 30` / `--days all`
     - Language: `--lang zh-CN` or `--lang en`
     - View tab: `--profile practical` or `--profile full`
     - Zero-quota stats only (when asked): `--no-llm`
     - Estimate only (only when explicitly asked): `--estimate-only`
     - Custom output folder: `--out-dir <path>`

3. **Publish native Artifact preview & respond in crisp Claude Code `/insights` 3-line style**:
   - Mark step 1 `done` and step 2 `in_progress`.
   - Read the generated `report.md` (this also brings the full structured
     insights into the active conversation so the user can immediately follow up
     or ask you to apply any rule/workflow) and write it as a `UserFacing`
     Artifact (`insights_report.md`) in the conversation's artifact directory.
   - Mark all steps `done`, then reply concisely in 3 short lines (do NOT dump
     long summaries when the Artifact and HTML are already ready):
     1. Clickable links to the timestamped HTML snapshot (and `insights_report.md` Artifact), with a brief note to check private paths before sharing.
     2. One tailored `Tip` (from the CLI's `Tip:` output / `environment_tip`, if present).
     3. One follow-up prompt inviting the user to dig into any section or apply one of the `AGENTS.md` / Skill suggestions right now.
