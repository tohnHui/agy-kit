# Storyline

[简体中文](./README.md) | English

**Stop losing context across AI coding sessions.** Storyline is an MCP App plugin for **Google Antigravity (`agy`)**, **Codex**, and **standalone web browsers** that links long-lived feature dossiers, draggable iteration Kanban tasks, and AI conversation runs — automatically building compact Context Packs so every new session starts with full architectural continuity.

![Storyline Board & Web UI Preview](./assets/preview-board-en.png)

## Key Capabilities

- **Three-Layer Structure**
  - **L1 Storyline / Feature**: Long-lived feature dossier (spec, architectural decisions, key files, optional product/project tag, archive status).
  - **L2 Iteration / Task**: Draggable 5-column Kanban board (`Backlog / Todo / In Progress / In Review / Done`, optional `Blocked`), timeline view, sparse midpoint ordering, optional human owner (`owner`), executor (`agy / codex / claude / human`), and optional target release (`release`).
  - **L3 Run / Conversation**: Links Antigravity conversation IDs & execution status per task, with local vs. remote machine ownership isolation and automatic status syncing via local `ConversationService`.
- **Seamless Context Continuity**
  - **Context Pack & Cross-Storyline Search**: Generates a Markdown briefing (spec, decisions, key files, active tasks, and iteration history) with a token-saving **Index-Only (`index`)** mode for on-demand expansion (`get_task_detail`), plus cross-storyline full-text search (`search_storyline`).
  - **Silent Background AI Precipitation**: Dragging a task to `Done` (or clicking precipitate) can silently draft the iteration summary, `commitHash`, decisions, and key files in the background without opening a new chat — or send a prompt to the active chat to call `record_iteration_summary`.
  - **Unlinked Conversation Discovery & AI Auto-Triage**: The topbar **Inbox** automatically discovers unlinked local conversations and supports one-click **AI Auto-Triage in Background** to classify them into existing storylines, propose new storylines, or dismiss noise in batch.
- **Local Private + Self-Hosted Shared Coexistence**
  - **Zero-config local mode by default**: Works out of the box with `${PLUGIN_DATA}/board-store.json`.
  - **Hot-switchable Sync Settings**: Open Sync Settings in the topbar to connect a self-hosted sync server (`serverUrl`, Bearer `token`, collaborator identity), test connectivity, and reload live without restarting MCP.
  - **Publish Local to Shared**: Create stories directly as Local Private or Team Shared, or publish any local story to the shared server in one click.
  - **Graceful Offline Degradation**: If the remote server is unreachable, local private stories remain 100% usable.
- **Standalone Browser Web UI (No Antigravity Required)**
  - The built-in sync server directly serves the single-file frontend (`dist/app.html`) at `GET /` with real-time **SSE (`/api/v1/events`)** updates and optimistic-locking conflict protection (`409 VERSION_CONFLICT`).
- **Fast Filtering & Bilingual UI**
  - Optional product (`project`) and release (`release`) fields with autocomplete datalists and side-by-side quick filters.
  - Instant **Chinese / English (`中文 / EN`)** UI toggle in the topbar with automatic preference persistence.

## Installation (Antigravity)

```bash
agy plugin install https://github.com/tohnHui/agy-kit/tree/main/plugins/storyline
```

Or from a local checkout:

```bash
agy plugin install ./plugins/storyline
```

Entrypoints inside Antigravity:
- **Global Sidebar**: Full-page Storyline board.
- **Aux Pane (Recommended)**: Side-by-side with any conversation for one-click Context Pack mounting, starting new iteration chats, and AI summary precipitation.
- **`/storyline` Slash Command (Built-in Skill)**: Type `/storyline`, `/storyline search <keyword>`, `/storyline continue <feature>`, or `/storyline summarize` in chat or CLI to let AI route directly to the right Storyline MCP tools.

## Codex Interoperability (Shared Board)

Storyline's MCP server is standard stdio MCP and can share the exact same `board-store.json` with Codex:

```bash
cd plugins/storyline
npm run setup:codex
```

Restart Codex to read `Context Pack`, create/update tasks, and call `record_iteration_summary` directly from Codex sessions.

## Self-Hosted Sync Server & Browser Web UI

Built solely on Node.js 22+ built-ins (`node:http` + `node:sqlite` WAL mode, zero external runtime dependencies):

```bash
cd plugins/storyline
npm run build
node dist/sync-server.mjs --host=0.0.0.0 --port=8787 --data-dir=./sync-data --token=your-team-token
```

Supported CLI flags and environment variables (CLI flags take precedence):

| CLI Flag | Env Var | Default | Description |
| :--- | :--- | :--- | :--- |
| `--port=<num>` | `STORYLINE_SYNC_PORT` | `8787` | Listen port |
| `--host=<addr>` | `STORYLINE_SYNC_HOST` | `0.0.0.0` | Bind address |
| `--data-dir=<path>` | `STORYLINE_SYNC_DATA_DIR` | `./sync-data` | SQLite data directory (`storyline-sync.sqlite`) |
| `--token=<secret>` | `STORYLINE_SYNC_TOKEN` | empty (no auth) | Optional Bearer token |

- **Browser Access**: Open `http://<host>:8787/` (or `http://127.0.0.1:8787/` locally). Enter the token & display name if auth is enabled.
- **Real-Time Sync**: Browser tabs subscribe to `/api/v1/events` (SSE) and automatically refresh whenever teammates update tasks from Antigravity, Codex, or other browsers.
- **Connect from Antigravity**: Click the topbar Sync Status button → enter server URL & token → **Test Connection** → **Save & Sync**.

## Development & Testing

```bash
cd plugins/storyline
npm ci
npm run build             # Builds dist/app.html, dist/server.mjs, and dist/sync-server.mjs
npm run smoke             # Runs local MCP end-to-end smoke suite
npm run test:sync         # Runs two-user sync server, optimistic locking, SSE & offline degradation E2E suite
```
