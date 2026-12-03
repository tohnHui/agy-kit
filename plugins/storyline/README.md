# Storyline

简体中文 | [English](./README.en.md)

Antigravity MCP App 插件：以**功能故事线（Storyline）**串联多轮迭代任务与 AI 会话，自动沉淀与注入 Context Pack，解决新开会话上下文断片问题。支持本地私有 + 自建服务共享共存、脱离 Antigravity 的独立浏览器网页版、Codex 互通与中英双语界面。

![Storyline 界面预览（中文）](./assets/preview-board-zh.png)

## 核心能力

- **三层结构管理**
  - **L1 Storyline / Feature**：长期功能档案（规格说明、关键设计决策、核心文件清单、所属项目标签、归档状态）。
  - **L2 Iteration / Task**：可拖拽 5 列看板（Backlog / Todo / In Progress / In Review / Done，可选显示 Blocked），支持跨列流转与同列拖拽排序，以及故事线时间线视图。
  - **L3 Run / Conversation**：记录每次迭代关联的 Antigravity 会话 ID 与运行状态，支持一键复制 ID、在 Aux Pane 发送可点击的会话跳转链接、解除关联以及通过本地 `ConversationService` 自动同步已结束会话状态。
- **上下文无缝衔接**
  - **Context Pack（含极简索引模式）**：自动汇总档案、未完成任务与最近 N 条已完成迭代摘要（支持极简索引 `index` 省 Token 按需展开 / 精简 / 扩展 / 全部历史切换），可一键挂载到当前对话或新开后台迭代会话；支持跨故事线全文检索（`search_storyline`）。
  - **AI 后台静默沉淀**：任务拖入 Done（且尚未填写摘要）或手动触发时，支持**后台静默生成迭代摘要**（读取关联会话自动提炼摘要、决策、核心文件与 `commitHash`，无需新开对话），也支持向当前对话发送沉淀指令写回 `record_iteration_summary`。
  - **未关联会话发现与智能归类**：顶栏「待归档」自动扫描未绑定看板的本地会话，支持一键「AI 后台智能归类」（自动匹配已有故事线、提议新建故事线或跳过杂谈）并批量归档或忽略。
- **本地私有 + 远端共享共存**
  - **界面「同步设置」**：点击顶部同步状态/「同步设置」即可启用或切换远端共享服务器（地址、Bearer Token、协作显示名/用户 ID），支持「测试连接」与保存后热重载（无需重启 MCP）。
  - **本地转共享**：新建故事线可选「本地私有」或「团队共享」，也可在本地故事线详情中一键「发布到共享」（连同任务与会话记录上传至远端并清理本地私有副本），顶栏支持按「全部 / 仅本地 / 仅共享」筛选。
  - **离线降级**：远端服务不可达或鉴权失败时自动标记离线并在顶部提示，本地私有故事线的读写与看板操作完全不受影响。
- **多项目与数据安全**
  - 支持按产品/项目标签（带已有值自动补全）、任务可选版本（`release`，带已有值自动补全）、关键字搜索与归档管理快速筛选；窄屏 Aux Pane 下自动折叠左侧栏并切换顶部下拉选择器。
  - **中英双语切换**：顶栏一键切换 `中文 / EN`，自动记忆偏好。
  - 危险删除均有二次确认，支持 JSON 导出备份与合并/覆盖导入恢复。
  - 零运行时依赖单文件服务端（`dist/server.mjs`）与单文件前端（`dist/app.html`），本地数据持久化在 `${PLUGIN_DATA}/board-store.json`，同步配置保存在 `${PLUGIN_DATA}/sync-config.json`。

## 安装与入口

通过 `agy` 安装本插件（或从 `agy-kit` 市场安装）：

```bash
agy plugin install ./plugins/storyline
```

安装后提供三个使用入口：
- **Global 全页**：在 Antigravity 左侧插件栏打开 Storyline。
- **Aux Pane（推荐）**：在任意对话右侧辅助面板打开 Storyline，支持「挂载上下文」「新开迭代会话」「AI 自动沉淀」等对话联动能力。
- **`/storyline` 快捷斜杠命令**（内置 Skill）：在 Antigravity 输入框或 CLI 中直接敲 `/storyline`、`/storyline 搜 <关键词>`、`/storyline 继续 <功能名>`、`/storyline 沉淀`，让 AI 自动路由到对应 MCP 工具。

## 与 Codex 互通（共享同一份看板数据）

Storyline 的服务端是标准 stdio MCP Server，可与 Codex 共用同一份 `board-store.json`：

```bash
cd plugins/storyline
npm run setup:codex
```

脚本会自动检测 Antigravity 的 `plugin_data/storyline` 目录，并在 `~/.codex/config.toml` 中写入 `[mcp_servers.storyline]`。重启 Codex 后，即可在 Codex 中直接读取 `Context Pack`、创建/更新任务并在完成后调用 `record_iteration_summary` 写回，Antigravity 看板切回即自动刷新。

## 自建轻量同步服务端（团队共享）

内置零第三方依赖的 HTTP + SQLite（Node 22 `node:sqlite` WAL）同步服务端，用于多人共享故事线与乐观锁协作：

```bash
cd plugins/storyline
npm run build:sync-server
npm run start:sync-server -- --port=8787 --data-dir=./sync-data --token=your-team-token
```

支持的 CLI 参数与环境变量（CLI 优先）：

| CLI 参数 | 环境变量 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `--port=<num>` | `STORYLINE_SYNC_PORT` | `8787` | 监听端口 |
| `--host=<addr>` | `STORYLINE_SYNC_HOST` | `0.0.0.0` | 监听地址 |
| `--data-dir=<path>` | `STORYLINE_SYNC_DATA_DIR` | `./sync-data` | SQLite 数据目录（`storyline-sync.sqlite`） |
| `--token=<secret>` | `STORYLINE_SYNC_TOKEN` | 空（不鉴权） | Bearer Token 鉴权密钥 |

启动后在 Storyline 界面顶部打开「同步设置」填入服务地址与 Token（或通过 `STORYLINE_SERVER_URL` / `STORYLINE_SERVER_TOKEN` 环境变量初始化默认配置）。

## 浏览器直接访问（脱离 Antigravity）

同步服务端同时直接托管单文件前端（`dist/app.html`），无需安装或打开 Antigravity，任意浏览器即可直接协作看板：

```bash
cd plugins/storyline
npm run build
node dist/sync-server.mjs --host=0.0.0.0 --port=8787 --data-dir=./sync-data --token=your-team-token
```

- **访问地址**：在浏览器打开 `http://<host>:8787/`（本机为 `http://127.0.0.1:8787/`）。
- **Token 与昵称配置**：若服务端启用了 `--token`，首次打开时按提示填入访问 Token 与协作昵称/用户 ID（仅保存在当前浏览器本地，后续可在顶栏设置中修改）。
- **SSE 实时同步**：页面自动通过 `/api/v1/events` 建立 SSE 长连接，团队成员（含 Antigravity / Codex / 其他浏览器）新建、更新或拖拽任务时看板自动实时刷新。
- **能力边界**：支持完整的故事线、任务看板、Context Pack 复制与 JSON 导入/导出；依赖 Antigravity 宿主的能力（如「挂载上下文到对话」「新开迭代会话」「同步本地会话状态」）在纯浏览器模式下自动隐藏。

## 本地开发与构建

```bash
cd plugins/storyline
npm ci
npm run build             # 构建 UI (dist/app.html)、MCP 服务端 (dist/server.mjs) 与同步服务端 (dist/sync-server.mjs)
npm run build:sync-server # 单独构建轻量同步服务端 (dist/sync-server.mjs)
npm run smoke             # 跑本地 MCP 全链路冒烟测试
npm run test:sync         # 跑多用户远端同步、乐观锁冲突与离线降级端到端测试
```

- 仅修改 UI 时只跑 `npm run build:ui`，在 Antigravity App 中关闭重开 Storyline 面板即可生效（无需重启 MCP）。
- 修改服务端后跑 `npm run build && npm run smoke && npm run test:sync`，再在 App 中刷新 Storyline MCP。
