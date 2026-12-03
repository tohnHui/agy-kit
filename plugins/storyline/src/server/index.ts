import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { searchHostConversations, syncActiveRunsWithHost } from './conversationSync.js';
import { generateBackgroundIterationSummary } from './backgroundSummarizer.js';
import {
  applyConversationAssignments,
  dismissLocalConversations,
  listUnlinkedLocalConversations,
  suggestConversationAssignmentsWithAgy,
} from './conversationDiscovery.js';
import { CompositeBoardStore } from './compositeStore.js';
import { VersionConflictError } from './storeInterface.js';
import { ASSIGNEE_KINDS, RUN_STATUSES, STORAGE_SCOPES, TASK_STATUSES } from './types.js';

const APP_URI = 'ui://feature-board/app.html';
const APP_MIME = 'text/html;profile=mcp-app';

function resolveDataDirectory(): string {
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith('--data-dir=')) {
      return arg.slice('--data-dir='.length);
    }
  }
  if (process.env.STORYLINE_DATA_DIR) {
    return process.env.STORYLINE_DATA_DIR;
  }
  if (process.env.PLUGIN_DATA) {
    return process.env.PLUGIN_DATA;
  }
  return path.join(os.homedir(), '.storyline');
}

function readBundledAppHtml(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const htmlPath =
    process.env.FEATURE_BOARD_APP_HTML || path.resolve(currentDir, 'app.html');
  if (!fs.existsSync(htmlPath)) {
    return `<!doctype html><html><body><p>Missing bundled UI at ${htmlPath}. Run npm run build:ui.</p></body></html>`;
  }
  return fs.readFileSync(htmlPath, 'utf8');
}

type McpToolSuccessResponse = {
  [x: string]: unknown;
  content: Array<{ type: 'text'; text: string }>;
  structuredContent: Record<string, unknown>;
};

type McpToolErrorResponse = {
  [x: string]: unknown;
  isError: true;
  content: Array<{ type: 'text'; text: string }>;
  structuredContent: Record<string, unknown>;
};

async function executeMutatingToolHandler(
  action: () => Promise<McpToolSuccessResponse>,
): Promise<McpToolSuccessResponse | McpToolErrorResponse> {
  try {
    return await action();
  } catch (err) {
    if (err instanceof VersionConflictError) {
      return {
        isError: true,
        content: [{ type: 'text', text: err.message }],
        structuredContent: {
          error: err.toDetails(),
        },
      };
    }
    throw err;
  }
}

const dataDir = resolveDataDirectory();
const store = new CompositeBoardStore(dataDir);

const server = new McpServer({
  name: 'storyline',
  version: '1.0.0',
});

// 1. UI HTML resource (re-read on every open for instant dev hot-reload)
server.registerResource(
  'feature-board-ui',
  APP_URI,
  {
    title: 'Feature Board App',
    description: 'Interactive Feature -> Iteration -> Conversation board UI',
    mimeType: APP_MIME,
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  async () => ({
    contents: [
      {
        uri: APP_URI,
        mimeType: APP_MIME,
        text: readBundledAppHtml(),
      },
    ],
  }),
);

// 2. Context Pack resource template (readable by model via resource_link)
server.registerResource(
  'feature-context-pack',
  new ResourceTemplate('feature://context/{featureId}', { list: undefined }),
  {
    title: 'Feature Context Pack',
    description: 'Structured Feature spec, decisions, and iteration history',
    mimeType: 'text/markdown',
  },
  async (uri, variables) => {
    const featureId = String(variables.featureId ?? '');
    const markdown = await store.buildFeatureContextPack(featureId);
    return {
      contents: [
        {
          uri: uri.href,
          mimeType: 'text/markdown',
          text: markdown,
        },
      ],
    };
  },
);

// 3. Entrypoint tool: opens the MCP App in inline, aux_pane, or global sidebar
server.registerTool(
  'open_feature_board',
  {
    title: 'Storyline',
    description:
      'Open the Storyline UI to manage feature storylines, iteration tasks, status flows, and linked conversation runs.',
    inputSchema: {
      featureId: z.string().optional().describe('Optional feature ID to pre-select'),
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Storyline' },
          { type: 'global', title: 'Storyline' },
        ],
      },
    },
  },
  async ({ featureId }) => {
    await syncActiveRunsWithHost(store, dataDir);
    const snapshot = await store.getBoardSnapshot();
    const summaryText = `Feature Board loaded: ${snapshot.features.length} features, ${snapshot.tasks.length} tasks, ${snapshot.runs.length} linked runs.`;
    return {
      content: [{ type: 'text', text: summaryText }],
      structuredContent: {
        snapshot,
        actor: store.getActorContext(),
        selectedFeatureId: featureId ?? snapshot.features[0]?.id ?? null,
        remoteStatus: store.getRemoteStatus(),
        syncConfig: store.getPublicSyncConfig(),
      } as unknown as Record<string, unknown>,
    };
  },
);

// 4. Snapshot & CRUD tools (accessible to both model and UI)
server.registerTool(
  'get_board_snapshot',
  {
    title: 'Get Board Snapshot',
    description: 'Return Features, Iteration Tasks, and linked Runs with optional query filters.',
    inputSchema: {
      project: z.string().optional(),
      featureId: z.string().optional(),
      updatedSince: z.string().optional(),
      includeDeleted: z.boolean().optional(),
      scope: z.enum(['all', 'local', 'remote']).optional(),
    },
  },
  async (args) => {
    const snapshot = await store.getBoardSnapshot(args);
    return {
      content: [{ type: 'text', text: JSON.stringify(snapshot, null, 2) }],
      structuredContent: {
        ...snapshot,
        actor: store.getActorContext(),
        remoteStatus: store.getRemoteStatus(),
        syncConfig: store.getPublicSyncConfig(),
      } as unknown as Record<string, unknown>,
    };
  },
);

server.registerTool(
  'create_feature',
  {
    title: 'Create Feature',
    description: 'Create a long-lived Feature dossier to group future iterations and conversations.',
    inputSchema: {
      title: z.string().min(1),
      project: z.string().optional(),
      archived: z.boolean().optional(),
      spec: z.string().optional(),
      decisions: z.array(z.string()).optional(),
      keyFiles: z.array(z.string()).optional(),
      scope: z.enum(STORAGE_SCOPES).optional(),
    },
  },
  async (args) =>
    executeMutatingToolHandler(async () => {
      const feature = await store.createFeatureRecord(args);
      return {
        content: [{ type: 'text', text: `Created feature ${feature.id}: ${feature.title}` }],
        structuredContent: { feature } as unknown as Record<string, unknown>,
      };
    }),
);

server.registerTool(
  'update_feature',
  {
    title: 'Update Feature',
    description: 'Update Feature title, project, archived state, spec, design decisions, or key files.',
    inputSchema: {
      featureId: z.string().min(1),
      title: z.string().optional(),
      project: z.string().optional(),
      archived: z.boolean().optional(),
      spec: z.string().optional(),
      decisions: z.array(z.string()).optional(),
      keyFiles: z.array(z.string()).optional(),
      expectedVersion: z.number().int().min(1).optional(),
    },
  },
  async (args) =>
    executeMutatingToolHandler(async () => {
      const feature = await store.updateFeatureRecord(args);
      return {
        content: [{ type: 'text', text: `Updated feature ${feature.id}` }],
        structuredContent: { feature } as unknown as Record<string, unknown>,
      };
    }),
);

server.registerTool(
  'create_task',
  {
    title: 'Create Iteration Task',
    description: 'Create a new iteration/task under an existing Feature.',
    inputSchema: {
      featureId: z.string().min(1),
      title: z.string().min(1),
      description: z.string().optional(),
      status: z.enum(TASK_STATUSES).optional(),
      assignee: z.enum(ASSIGNEE_KINDS).optional(),
      owner: z.string().optional(),
      release: z.string().optional(),
    },
  },
  async (args) =>
    executeMutatingToolHandler(async () => {
      const { task, feature } = await store.createTaskRecord(args);
      return {
        content: [{ type: 'text', text: `Created task ${task.id}: ${task.title}` }],
        structuredContent: { task, feature } as unknown as Record<string, unknown>,
      };
    }),
);

server.registerTool(
  'update_task',
  {
    title: 'Update Task',
    description:
      'Move task status or edit its title, assignee, owner, release, description, summary, or commitHash.',
    inputSchema: {
      taskId: z.string().min(1),
      title: z.string().optional(),
      description: z.string().optional(),
      status: z.enum(TASK_STATUSES).optional(),
      assignee: z.enum(ASSIGNEE_KINDS).optional(),
      owner: z.string().optional(),
      release: z.string().optional(),
      summary: z.string().optional(),
      commitHash: z.string().optional(),
      expectedVersion: z.number().int().min(1).optional(),
    },
  },
  async (args) =>
    executeMutatingToolHandler(async () => {
      const task = await store.updateTaskRecord(args);
      return {
        content: [{ type: 'text', text: `Updated task ${task.id} -> ${task.status}` }],
        structuredContent: { task } as unknown as Record<string, unknown>,
      };
    }),
);

server.registerTool(
  'record_iteration_summary',
  {
    title: 'Record Iteration Summary',
    description:
      'Save the outcome of an iteration (summary, commitHash, new decisions/keyFiles) and transition task status.',
    inputSchema: {
      taskId: z.string().min(1),
      summary: z.string().min(1),
      commitHash: z.string().optional(),
      newDecisions: z.array(z.string()).optional(),
      newKeyFiles: z.array(z.string()).optional(),
      nextStatus: z.enum(TASK_STATUSES).optional(),
      expectedVersion: z.number().int().min(1).optional(),
    },
  },
  async (args) =>
    executeMutatingToolHandler(async () => {
      const { task, feature, updatedRuns } = await store.recordIterationSummary(args);
      return {
        content: [
          {
            type: 'text',
            text: `Recorded summary for ${task.id} (${task.status}) under feature ${feature.id}.`,
          },
        ],
        structuredContent: { task, feature, updatedRuns } as unknown as Record<string, unknown>,
      };
    }),
);

server.registerTool(
  'link_conversation_run',
  {
    title: 'Link Conversation Run',
    description: 'Attach an Antigravity conversationId to a Task as a Run record.',
    inputSchema: {
      taskId: z.string().min(1),
      conversationId: z.string().min(1),
      conversationTitle: z.string().optional(),
      status: z.enum(RUN_STATUSES).optional(),
      note: z.string().optional(),
    },
  },
  async (args) =>
    executeMutatingToolHandler(async () => {
      const { run, task } = await store.linkConversationRun(args);
      return {
        content: [{ type: 'text', text: `Linked conversation ${run.conversationId} to ${run.taskId}` }],
        structuredContent: { run, task } as unknown as Record<string, unknown>,
      };
    }),
);

server.registerTool(
  'search_conversations',
  {
    title: 'Search Local Conversations',
    description:
      'Search local Antigravity conversations by title, summary, project, or ID so they can be linked to a Task.',
    inputSchema: {
      query: z.string().optional().describe('Keyword to match title, summary, or ID'),
      limit: z.number().int().min(1).max(100).optional(),
      includeArchived: z.boolean().optional(),
    },
  },
  async (args) => {
    const result = await searchHostConversations({ ...args, dataDir });
    const summaryText = result.available
      ? `Found ${result.total} conversation(s) matching "${args.query ?? ''}" (showing ${result.conversations.length}).`
      : result.reason ?? 'Host ConversationService unavailable.';
    return {
      content: [{ type: 'text', text: summaryText }],
      structuredContent: result as unknown as Record<string, unknown>,
    };
  },
);

server.registerTool(
  'update_run',
  {
    title: 'Update Run Status',
    description: 'Update the execution status (queued/running/completed/failed) or note of a Run.',
    inputSchema: {
      runId: z.string().min(1),
      status: z.enum(RUN_STATUSES).optional(),
      note: z.string().optional(),
      expectedVersion: z.number().int().min(1).optional(),
    },
  },
  async (args) =>
    executeMutatingToolHandler(async () => {
      const run = await store.updateRunRecord(args);
      return {
        content: [{ type: 'text', text: `Updated run ${run.id} -> ${run.status}` }],
        structuredContent: { run } as unknown as Record<string, unknown>,
      };
    }),
);

server.registerTool(
  'get_feature_context_pack',
  {
    title: 'Get Feature Context Pack',
    description:
      'Build a compact Markdown Context Pack (spec, decisions, key files, and recent iteration summaries) for starting a new iteration. Supports mode="index" for progressive disclosure.',
    inputSchema: {
      featureId: z.string().min(1),
      focusTaskId: z.string().optional(),
      maxDoneTasks: z
        .number()
        .int()
        .min(0)
        .max(100)
        .optional()
        .describe('Max completed tasks to include (default 5; 0 means all)'),
      mode: z
        .enum(['full', 'index'])
        .optional()
        .describe('Context pack verbosity: "full" (default) or "index" (compact 1-line iteration index)'),
    },
  },
  async ({ featureId, focusTaskId, maxDoneTasks, mode }) => {
    const resolvedMode = mode ?? 'full';
    const markdown = await store.buildFeatureContextPack(
      featureId,
      focusTaskId,
      maxDoneTasks ?? 5,
      resolvedMode,
    );
    return {
      content: [{ type: 'text', text: markdown }],
      structuredContent: {
        featureId,
        mode: resolvedMode,
        resourceUri: `feature://context/${featureId}`,
        markdown,
      },
    };
  },
);

server.registerTool(
  'get_task_detail',
  {
    title: 'Get Task Detail',
    description:
      'Fetch full details of a single iteration Task, including its parent Feature and linked Conversation Runs.',
    inputSchema: {
      taskId: z.string().min(1),
    },
  },
  async ({ taskId }) => {
    const detail = await store.getTaskDetail(taskId);
    const { task, feature, runs } = detail;
    const lines = [
      `# [${task.status}] ${task.title}`,
      `- Task ID: \`${task.id}\` | Feature: **${feature.title}** (\`${feature.id}\`)`,
      `- Assignee: \`${task.assignee}\`${task.owner ? ` | Owner: \`${task.owner}\`` : ''}${task.release ? ` | Release: \`${task.release}\`` : ''}${task.commitHash ? ` | Commit: \`${task.commitHash}\`` : ''}`,
      '',
      '## 目标 (Description)',
      task.description || '（暂无描述）',
      '',
      '## 迭代摘要 (Summary)',
      task.summary || '（暂无摘要）',
      '',
      '## 关联会话 (Runs)',
      ...(runs.length > 0
        ? runs.map((run) =>
            `- \`${run.conversationId}\` (${run.status})${run.conversationTitle ? ` — ${run.conversationTitle}` : ''}${run.note ? `: ${run.note}` : ''}`,
          )
        : ['- （暂无关联会话）']),
    ];
    return {
      content: [{ type: 'text', text: lines.join('\n') }],
      structuredContent: detail as unknown as Record<string, unknown>,
    };
  },
);

server.registerTool(
  'search_storyline',
  {
    title: 'Search Storyline',
    description:
      'Search across Storyline Features and Iteration Tasks by keywords, with optional project, release, scope, and limit filters.',
    inputSchema: {
      query: z.string().min(1).describe('Search keywords across features and tasks'),
      project: z.string().optional(),
      release: z.string().optional(),
      scope: z.enum(['all', 'local', 'remote']).optional(),
      limit: z.number().int().min(1).max(50).optional(),
    },
  },
  async (args) => {
    const hits = await store.searchStoryline(args);
    const summaryText =
      hits.length === 0
        ? `No Storyline matches found for "${args.query}".`
        : [
            `Found ${hits.length} match(es) for "${args.query}":`,
            ...hits.map((hit, idx) => {
              if (hit.entityType === 'task') {
                return `${idx + 1}. [task/${hit.status ?? 'todo'}] **${hit.taskTitle ?? ''}** (\`${hit.taskId ?? ''}\`) in ${hit.featureTitle} (\`${hit.featureId}\`)${hit.release ? ` | ${hit.release}` : ''} — ${hit.snippet}`;
              }
              return `${idx + 1}. [feature] **${hit.featureTitle}** (\`${hit.featureId}\`)${hit.project ? ` | ${hit.project}` : ''} — ${hit.snippet}`;
            }),
          ].join('\n');
    return {
      content: [{ type: 'text', text: summaryText }],
      structuredContent: {
        query: args.query,
        total: hits.length,
        hits,
      } as unknown as Record<string, unknown>,
    };
  },
);

// 5. App-only tools (UI operations hidden from the model)
server.registerTool(
  'reorder_task',
  {
    title: 'Reorder Task',
    description: 'Move a task across columns or reorder it within the same column (app-only).',
    inputSchema: {
      taskId: z.string().min(1),
      status: z.enum(TASK_STATUSES),
      beforeTaskId: z.string().nullable().optional(),
      expectedVersion: z.number().int().min(1).optional(),
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  async (args) =>
    executeMutatingToolHandler(async () => {
      const { task, reindexedTasks } = await store.reorderTaskRecord(args);
      return {
        content: [{ type: 'text', text: `Reordered task ${task.id} in ${task.status}` }],
        structuredContent: { task, reindexedTasks } as unknown as Record<string, unknown>,
      };
    }),
);

server.registerTool(
  'delete_run',
  {
    title: 'Delete Run',
    description: 'Unlink/delete a conversation Run record (app-only).',
    inputSchema: { runId: z.string().min(1) },
    _meta: { ui: { visibility: ['app'] } },
  },
  async ({ runId }) =>
    executeMutatingToolHandler(async () => {
      const result = await store.deleteRunRecord(runId);
      return {
        content: [
          { type: 'text', text: result.deleted ? `Deleted run ${runId}` : `Not found: ${runId}` },
        ],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    }),
);

server.registerTool(
  'delete_task',
  {
    title: 'Delete Task',
    description: 'Delete a task and its run records (app-only).',
    inputSchema: { taskId: z.string().min(1) },
    _meta: { ui: { visibility: ['app'] } },
  },
  async ({ taskId }) =>
    executeMutatingToolHandler(async () => {
      const result = await store.deleteTaskRecord(taskId);
      return {
        content: [
          { type: 'text', text: result.deleted ? `Deleted ${taskId}` : `Not found: ${taskId}` },
        ],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    }),
);

server.registerTool(
  'delete_feature',
  {
    title: 'Delete Feature',
    description: 'Delete a feature and its tasks/runs (app-only).',
    inputSchema: { featureId: z.string().min(1) },
    _meta: { ui: { visibility: ['app'] } },
  },
  async ({ featureId }) =>
    executeMutatingToolHandler(async () => {
      const result = await store.deleteFeatureRecord(featureId);
      return {
        content: [
          {
            type: 'text',
            text: result.deleted ? `Deleted ${featureId}` : `Not found: ${featureId}`,
          },
        ],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    }),
);

server.registerTool(
  'export_board_json',
  {
    title: 'Export Board Backup JSON',
    description: 'Export the full Storyline board data as JSON (app-only).',
    inputSchema: {},
    _meta: { ui: { visibility: ['app'] } },
  },
  async () => {
    const backup = await store.exportBoardBackup();
    const json = JSON.stringify(backup, null, 2);
    return {
      content: [{ type: 'text', text: json }],
      structuredContent: { backup, json } as unknown as Record<string, unknown>,
    };
  },
);

server.registerTool(
  'import_board_json',
  {
    title: 'Import Board Backup JSON',
    description: 'Import Storyline board data in merge or replace mode (app-only).',
    inputSchema: {
      json: z.string().min(2),
      mode: z.enum(['merge', 'replace']).optional(),
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  async ({ json, mode }) =>
    executeMutatingToolHandler(async () => {
      const parsed = JSON.parse(json) as unknown;
      const result = await store.importBoardBackup(parsed, mode ?? 'merge');
      return {
        content: [
          {
            type: 'text',
            text: `Imported (${mode ?? 'merge'}): ${result.featuresCount} features, ${result.tasksCount} tasks, ${result.runsCount} runs.`,
          },
        ],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    }),
);

server.registerTool(
  'sync_runs_status',
  {
    title: 'Sync Active Runs Status',
    description: 'Query local Antigravity ConversationService to update completed runs (app-only).',
    inputSchema: {},
    _meta: { ui: { visibility: ['app'] } },
  },
  async () => {
    const { syncReport, updatedRuns } = await syncActiveRunsWithHost(store, dataDir);
    return {
      content: [
        {
          type: 'text',
          text: syncReport.available
            ? `Synced ${syncReport.checked} running run(s), updated ${syncReport.updated}.`
            : syncReport.reason ?? 'Host ConversationService unavailable.',
        },
      ],
      structuredContent: { syncReport, updatedRuns } as unknown as Record<string, unknown>,
    };
  },
);

server.registerTool(
  'get_sync_config',
  {
    title: 'Get Sync Server Config',
    description:
      'Return current public remote Sync Server configuration, connection status, and effective actor (app-only).',
    inputSchema: {},
    _meta: { ui: { visibility: ['app'] } },
  },
  async () => {
    const syncConfig = store.getPublicSyncConfig();
    const remoteStatus = store.getRemoteStatus();
    const actor = store.getActorContext();
    return {
      content: [
        {
          type: 'text',
          text: syncConfig.enabled
            ? `Sync server configured: ${syncConfig.serverUrl || '(empty)'} (connected=${remoteStatus.connected})`
            : 'Remote sync server is disabled.',
        },
      ],
      structuredContent: {
        syncConfig,
        remoteStatus,
        actor,
      } as unknown as Record<string, unknown>,
    };
  },
);

server.registerTool(
  'update_sync_config',
  {
    title: 'Update Sync Server Config',
    description:
      'Update remote Sync Server settings and hot-reload the remote store without restarting MCP (app-only).',
    inputSchema: {
      enabled: z.boolean().optional(),
      serverUrl: z.string().optional(),
      token: z.string().optional(),
      clearToken: z.boolean().optional(),
      userId: z.string().optional(),
      displayName: z.string().optional(),
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  async (args) => {
    const result = store.updateSyncConfig(args);
    return {
      content: [
        {
          type: 'text',
          text: result.syncConfig.enabled
            ? `Updated sync config: enabled (${result.syncConfig.serverUrl || 'no URL'})`
            : 'Updated sync config: disabled',
        },
      ],
      structuredContent: result as unknown as Record<string, unknown>,
    };
  },
);

server.registerTool(
  'test_sync_connection',
  {
    title: 'Test Sync Server Connection',
    description:
      'Test connectivity and Bearer token auth against the configured or overridden Sync Server URL (app-only).',
    inputSchema: {
      serverUrl: z.string().optional(),
      token: z.string().optional(),
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  async (args) => {
    const result = await store.testRemoteConnection(args);
    return {
      content: [
        {
          type: 'text',
          text: result.ok
            ? `Sync server reachable (authRequired=${Boolean(result.authRequired)}).`
            : `Sync server connection failed: ${result.error ?? 'Unknown error'}`,
        },
      ],
      structuredContent: result as unknown as Record<string, unknown>,
    };
  },
);

server.registerTool(
  'publish_feature_to_remote',
  {
    title: 'Publish Feature To Remote',
    description:
      'Publish a local Feature (with its active tasks and runs) to the remote Sync Server and soft-delete the local copy (app-only).',
    inputSchema: {
      featureId: z.string().min(1),
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  async ({ featureId }) =>
    executeMutatingToolHandler(async () => {
      const result = await store.publishFeatureToRemote(featureId);
      return {
        content: [
          {
            type: 'text',
            text: `Published feature ${result.feature.id} (${result.tasks.length} tasks, ${result.runs.length} runs) to remote sync server.`,
          },
        ],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    }),
);

server.registerTool(
  'generate_iteration_summary_draft',
  {
    title: 'Generate Iteration Summary Draft',
    description:
      'Run a headless background agy CLI call over linked conversation transcripts to draft an iteration summary, optionally auto-applying it to the task (app-only).',
    inputSchema: {
      taskId: z.string().min(1),
      extraHint: z.string().optional(),
      locale: z.enum(['zh', 'en']).optional(),
      autoApply: z.boolean().optional(),
      nextStatus: z.enum(TASK_STATUSES).optional(),
      expectedVersion: z.number().int().min(1).optional(),
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  async (args) =>
    executeMutatingToolHandler(async () => {
      const result = await generateBackgroundIterationSummary({
        store,
        taskId: args.taskId,
        extraHint: args.extraHint,
        locale: args.locale,
        dataDir,
      });

      if (result.available && result.draft && args.autoApply) {
        const { task, feature, updatedRuns } = await store.recordIterationSummary({
          taskId: args.taskId,
          summary: result.draft.summary,
          commitHash: result.draft.commitHash || undefined,
          newDecisions: result.draft.newDecisions,
          newKeyFiles: result.draft.newKeyFiles,
          nextStatus: args.nextStatus,
          expectedVersion: args.expectedVersion,
        });
        return {
          content: [
            {
              type: 'text',
              text: `Generated and applied iteration summary for ${task.id} (${task.status}) from ${result.usedConversationIds.length} conversation(s).`,
            },
          ],
          structuredContent: {
            ...result,
            applied: true,
            task,
            feature,
            updatedRuns,
          } as unknown as Record<string, unknown>,
        };
      }

      const summaryText = result.available
        ? `Generated iteration summary draft for ${args.taskId} from ${result.usedConversationIds.length} conversation(s).`
        : result.reason ?? 'Background iteration summarizer unavailable.';

      return {
        content: [{ type: 'text', text: summaryText }],
        structuredContent: {
          ...result,
          applied: false,
        } as unknown as Record<string, unknown>,
      };
    }),
);

server.registerTool(
  'list_unlinked_conversations',
  {
    title: 'List Unlinked Local Conversations',
    description:
      'Scan local conversation_summaries.db and return recent non-noise, non-subagent conversations not yet linked or dismissed (app-only).',
    inputSchema: {
      limit: z.number().int().min(1).max(200).optional(),
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  async (args) => {
    const result = await listUnlinkedLocalConversations({
      store,
      dataDir,
      limit: args.limit,
    });
    const summaryText = result.available
      ? `Found ${result.unlinked.length} unlinked local conversation(s).`
      : result.reason ?? 'Local conversation discovery unavailable.';
    return {
      content: [{ type: 'text', text: summaryText }],
      structuredContent: result as unknown as Record<string, unknown>,
    };
  },
);

server.registerTool(
  'dismiss_unlinked_conversations',
  {
    title: 'Dismiss Unlinked Conversations',
    description:
      'Persistently ignore one or more local conversation IDs so they no longer appear in unlinked discovery (app-only).',
    inputSchema: {
      conversationIds: z.array(z.string().min(1)).min(1),
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  async ({ conversationIds }) => {
    const totalDismissed = dismissLocalConversations(dataDir, conversationIds);
    return {
      content: [
        {
          type: 'text',
          text: `Dismissed ${conversationIds.length} conversation(s) (${totalDismissed} total ignored).`,
        },
      ],
      structuredContent: {
        dismissedCount: conversationIds.length,
        totalDismissed,
      } as unknown as Record<string, unknown>,
    };
  },
);

server.registerTool(
  'suggest_conversation_assignments',
  {
    title: 'Suggest Conversation Assignments',
    description:
      'Run a headless background agy CLI call to classify unlinked local conversations into existing features, new features, or skip (app-only).',
    inputSchema: {
      conversationIds: z.array(z.string()).optional(),
      locale: z.enum(['zh', 'en']).optional(),
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  async (args) => {
    const listed = await listUnlinkedLocalConversations({
      store,
      dataDir,
      limit: 100,
    });
    if (!listed.available) {
      const result = {
        available: false,
        suggestions: [],
        reason: listed.reason,
      };
      return {
        content: [{ type: 'text', text: listed.reason ?? 'Local conversation discovery unavailable.' }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    }

    const requestedIds =
      args.conversationIds && args.conversationIds.length > 0
        ? new Set(args.conversationIds.map((id) => id.trim()).filter(Boolean))
        : null;
    const targetConversations = requestedIds
      ? listed.unlinked.filter((conv) => requestedIds.has(conv.id))
      : listed.unlinked;

    const result = await suggestConversationAssignmentsWithAgy({
      store,
      conversations: targetConversations,
      locale: args.locale,
    });
    const summaryText = result.available
      ? `Generated ${result.suggestions.length} conversation assignment suggestion(s).`
      : result.reason ?? 'Background AI triage unavailable.';
    return {
      content: [{ type: 'text', text: summaryText }],
      structuredContent: result as unknown as Record<string, unknown>,
    };
  },
);

server.registerTool(
  'apply_conversation_assignments',
  {
    title: 'Apply Conversation Assignments',
    description:
      'Batch apply triage decisions: attach conversations to existing features, create new grouped features/tasks, or dismiss skipped conversations (app-only).',
    inputSchema: {
      assignments: z
        .array(
          z.object({
            conversationId: z.string().min(1),
            conversationTitle: z.string(),
            action: z.enum(['attach_feature', 'new_feature', 'skip']),
            featureId: z.string().optional(),
            featureTitle: z.string().optional(),
            project: z.string().optional(),
            taskTitle: z.string().optional(),
            taskStatus: z.enum(TASK_STATUSES).optional(),
          }),
        )
        .min(1),
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  async ({ assignments }) =>
    executeMutatingToolHandler(async () => {
      const result = await applyConversationAssignments({
        store,
        dataDir,
        assignments,
      });
      return {
        content: [
          {
            type: 'text',
            text: `Applied assignments: ${result.createdFeatures} feature(s), ${result.createdTasks} task(s), ${result.linkedRuns} linked run(s), ${result.dismissed} dismissed.`,
          },
        ],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    }),
);

async function startMcpServer(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

startMcpServer().catch((err) => {
  console.error('feature-board MCP server failed:', err);
  process.exit(1);
});
