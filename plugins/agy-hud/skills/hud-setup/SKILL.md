---
name: hud-setup
description: >-
  Configure, customize, preview, or reset the agy-hud statusline for Google
  Antigravity CLI (agy). Use when the user wants to enable agy-hud, switch
  between compact/standard/full presets, toggle used vs remaining quota bars,
  reorder statusline widgets, or reset back to the default statusline.
---

# agy-hud Setup & Customization

This skill guides configuration of the `agy-hud` statusline shipped with this
plugin.

## Locate the CLI Entrypoint

Resolve `bin/agy-hud.mjs` relative to the plugin root (two directories above
this `SKILL.md` file).

## Common Actions

1. **Enable / Wire up `agy-hud`**:
   Run:
   ```bash
   node "<plugin-root>/bin/agy-hud.mjs" init standard
   ```
   This backs up `~/.gemini/antigravity-cli/settings.json` to
   `settings.json.bak`, sets `statusLine.command`, and writes default user
   settings to `~/.gemini/antigravity-cli/agy-hud.json`.

2. **Switch Layout Presets**:
   - `compact`: 1 line (`model`, `context`, `quota`, `git`)
   - `standard`: 2 lines (`model`, `context`, `quota`, `mode`, `state` + `title`, `dir`, `git`)
   - `full`: 3 lines (adds `cache` hit rate and `transcript.jsonl` `activity`, `todos`, `duration`)

   Run:
   ```bash
   node "<plugin-root>/bin/agy-hud.mjs" preset <compact|standard|full>
   ```

3. **Switch Quota Bar Direction**:
   ```bash
   node "<plugin-root>/bin/agy-hud.mjs" quota <used|remaining>
   ```

4. **Custom Widget Layout**:
   Edit `~/.gemini/antigravity-cli/agy-hud.json` and set `lines` to any array of
   widget rows. Available widgets:
   `model`, `context`, `cache`, `quota`, `mode`, `state`, `title`, `dir`,
   `git`, `activity`, `todos`, `duration`.

5. **Preview or Reset**:
   - Preview: `node "<plugin-root>/bin/agy-hud.mjs" preview <preset> [width]`
   - Reset: `node "<plugin-root>/bin/agy-hud.mjs" reset` (or run `/statusline reset` in `agy`)
