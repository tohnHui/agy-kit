import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IBoardStore } from './storeInterface.js';
import { VersionConflictError } from './storeInterface.js';
import type { ActorContext, RunRecord } from './types.js';

export interface RunSyncReport {
  available: boolean;
  checked: number;
  updated: number;
  reason?: string;
}

export interface RunSyncResult {
  syncReport: RunSyncReport;
  updatedRuns: RunRecord[];
}

interface HostConversationResponse {
  state?: {
    runState?: string;
    summary?: string;
  };
}

export interface HostConversationSummary {
  id: string;
  title: string;
  summary: string;
  runState: string;
  updatedAt: string;
  projectId: string;
}

export interface ConversationSearchResult {
  available: boolean;
  source?: 'host_api' | 'local_db';
  reason?: string;
  total: number;
  conversations: HostConversationSummary[];
}

interface HostConversationListItem {
  id?: string;
  annotations?: {
    title?: string;
  };
  state?: {
    runState?: string;
    summary?: string;
    updateTime?: string;
  };
  metadata?: {
    projectId?: string;
  };
}

interface HostListConversationsResponse {
  conversations?: HostConversationListItem[];
}

interface LocalSummaryRow {
  conversation_id: string;
  title: string;
  preview: string;
  status: string;
  last_modified_time: string;
  project_id: string;
  workspace_uris: string;
}

export function normalizeDbTimestamp(raw: string): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '';
  // Convert "2026-12-01 08:23:01.3421442+00:00" -> ISO-friendly string
  return trimmed.replace(' ', 'T');
}

export function normalizeDbRunState(status: string): string {
  if (status === 'CASCADE_RUN_STATUS_RUNNING') return 'RUN_STATE_RUNNING';
  if (status === 'CASCADE_RUN_STATUS_IDLE') return 'RUN_STATE_IDLE';
  return status || '';
}

export function resolveCandidateSummaryDbPaths(dataDir?: string): string[] {
  const candidates: string[] = [];
  if (dataDir) {
    // Typical PLUGIN_DATA: <appDataDir>/plugin_data/storyline
    candidates.push(path.resolve(dataDir, '..', '..', 'conversation_summaries.db'));
  }
  const home = os.homedir();
  candidates.push(path.join(home, '.gemini', 'antigravity', 'conversation_summaries.db'));
  candidates.push(path.join(home, '.gemini', 'antigravity-cli', 'conversation_summaries.db'));

  const seen = new Set<string>();
  const existing: string[] = [];
  for (const candidate of candidates) {
    const normalized = path.normalize(candidate).toLowerCase();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    if (fs.existsSync(candidate)) {
      existing.push(candidate);
    }
  }
  return existing;
}

async function queryConversationsFromLocalDb(options: {
  query?: string;
  limit?: number;
  dataDir?: string;
}): Promise<ConversationSearchResult> {
  const dbPaths = resolveCandidateSummaryDbPaths(options.dataDir);
  if (dbPaths.length === 0) {
    return {
      available: false,
      reason: '未找到本地 conversation_summaries.db，且未注入宿主环境变量，请展开下方手动输入会话 ID。',
      total: 0,
      conversations: [],
    };
  }

  let DatabaseSyncCtor: typeof import('node:sqlite').DatabaseSync;
  try {
    const sqliteMod = await import('node:sqlite');
    DatabaseSyncCtor = sqliteMod.DatabaseSync;
  } catch (err) {
    return {
      available: false,
      reason: `当前 Node 运行时不支持 node:sqlite (${err instanceof Error ? err.message : String(err)})，请展开下方手动输入会话 ID。`,
      total: 0,
      conversations: [],
    };
  }

  const byId = new Map<string, HostConversationSummary & { workspaceUris: string }>();
  for (const dbPath of dbPaths) {
    let db: InstanceType<typeof DatabaseSyncCtor> | null = null;
    try {
      db = new DatabaseSyncCtor(dbPath, { readOnly: true });
      const rows = db
        .prepare(
          `SELECT conversation_id, title, preview, status, last_modified_time, project_id, workspace_uris
           FROM conversation_summaries
           WHERE parent_conversation_id = '' AND nesting_depth = 0
           ORDER BY last_modified_time DESC
           LIMIT 300`,
        )
        .all() as unknown as LocalSummaryRow[];

      for (const row of rows) {
        const id = (row.conversation_id ?? '').trim();
        if (!id) continue;
        const updatedAt = normalizeDbTimestamp(row.last_modified_time);
        const existing = byId.get(id);
        if (existing && existing.updatedAt >= updatedAt) continue;

        const cleanTitle = (row.title ?? '').trim();
        const cleanPreview = (row.preview ?? '').trim();
        byId.set(id, {
          id,
          title: cleanTitle || cleanPreview || '未命名会话',
          summary: cleanPreview,
          runState: normalizeDbRunState(row.status ?? ''),
          updatedAt,
          projectId: (row.project_id ?? '').trim(),
          workspaceUris: (row.workspace_uris ?? '').trim(),
        });
      }
    } catch {
      // Ignore unreadable DB files and continue with remaining candidates.
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close errors.
      }
    }
  }

  const allItems = Array.from(byId.values());
  const q = (options.query ?? '').trim().toLowerCase();
  const matched = q
    ? allItems.filter(
        (item) =>
          item.title.toLowerCase().includes(q) ||
          item.summary.toLowerCase().includes(q) ||
          item.id.toLowerCase().includes(q) ||
          item.projectId.toLowerCase().includes(q) ||
          item.workspaceUris.toLowerCase().includes(q),
      )
    : allItems;

  matched.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const maxItems = Math.max(1, Math.min(options.limit ?? 20, 100));
  return {
    available: true,
    source: 'local_db',
    total: matched.length,
    conversations: matched.slice(0, maxItems).map(({ workspaceUris: _ws, ...rest }) => rest),
  };
}

export async function searchHostConversations(options: {
  query?: string;
  limit?: number;
  includeArchived?: boolean;
  dataDir?: string;
}): Promise<ConversationSearchResult> {
  const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS?.trim();
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN?.trim();
  if (!lsAddress || !csrfToken) {
    return queryConversationsFromLocalDb(options);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const resp = await fetch(
      `http://${lsAddress}/product.v1.ConversationService/ListConversations`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrfToken,
        },
        body: JSON.stringify({
          pageSize: 100,
          includeArchived: Boolean(options.includeArchived),
        }),
        signal: controller.signal,
      },
    );
    if (!resp.ok) {
      return queryConversationsFromLocalDb(options);
    }
    const data = (await resp.json()) as HostListConversationsResponse;
    const rawList = Array.isArray(data.conversations) ? data.conversations : [];
    const normalized: HostConversationSummary[] = rawList
      .filter((item): item is HostConversationListItem & { id: string } =>
        Boolean(item && typeof item.id === 'string' && item.id.trim()),
      )
      .map((item) => ({
        id: item.id.trim(),
        title: (item.annotations?.title ?? '').trim() || (item.state?.summary ?? '').trim() || '未命名会话',
        summary: (item.state?.summary ?? '').trim(),
        runState: (item.state?.runState ?? '').trim(),
        updatedAt: (item.state?.updateTime ?? '').trim(),
        projectId: (item.metadata?.projectId ?? '').trim(),
      }));

    const q = (options.query ?? '').trim().toLowerCase();
    const matched = q
      ? normalized.filter(
          (item) =>
            item.title.toLowerCase().includes(q) ||
            item.summary.toLowerCase().includes(q) ||
            item.id.toLowerCase().includes(q) ||
            item.projectId.toLowerCase().includes(q),
        )
      : normalized;

    matched.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const maxItems = Math.max(1, Math.min(options.limit ?? 20, 100));
    return {
      available: true,
      source: 'host_api',
      total: matched.length,
      conversations: matched.slice(0, maxItems),
    };
  } catch {
    return queryConversationsFromLocalDb(options);
  } finally {
    clearTimeout(timer);
  }
}

function isLocalSyncableRunningRun(run: RunRecord, actor: ActorContext): boolean {
  return (
    run.deletedAt === null &&
    run.status === 'running' &&
    (!run.machineId || run.machineId === actor.machineId) &&
    (!run.ownerId || run.ownerId === actor.userId)
  );
}

async function syncActiveRunsFromLocalDb(
  store: IBoardStore,
  dataDir?: string,
): Promise<RunSyncResult> {
  const dbPaths = resolveCandidateSummaryDbPaths(dataDir);
  if (dbPaths.length === 0) {
    return {
      syncReport: {
        available: false,
        checked: 0,
        updated: 0,
        reason: '未找到本地 conversation_summaries.db，无法同步运行状态',
      },
      updatedRuns: [],
    };
  }

  let DatabaseSyncCtor: typeof import('node:sqlite').DatabaseSync;
  try {
    const sqliteMod = await import('node:sqlite');
    DatabaseSyncCtor = sqliteMod.DatabaseSync;
  } catch {
    return {
      syncReport: {
        available: false,
        checked: 0,
        updated: 0,
        reason: '当前 Node 运行时不支持 node:sqlite',
      },
      updatedRuns: [],
    };
  }

  const actor = store.getActorContext();
  const snapshot = await store.getBoardSnapshot();
  const runningRuns = snapshot.runs.filter((run) => isLocalSyncableRunningRun(run, actor));
  if (runningRuns.length === 0) {
    return {
      syncReport: { available: true, checked: 0, updated: 0 },
      updatedRuns: [],
    };
  }

  const statusById = new Map<string, { status: string; preview: string }>();
  for (const dbPath of dbPaths) {
    let db: InstanceType<typeof DatabaseSyncCtor> | null = null;
    try {
      db = new DatabaseSyncCtor(dbPath, { readOnly: true });
      const stmt = db.prepare(
        `SELECT status, preview FROM conversation_summaries WHERE conversation_id = ? LIMIT 1`,
      );
      for (const run of runningRuns) {
        if (statusById.has(run.conversationId)) continue;
        const row = stmt.get(run.conversationId) as { status?: string; preview?: string } | undefined;
        if (row?.status) {
          statusById.set(run.conversationId, {
            status: row.status,
            preview: (row.preview ?? '').trim(),
          });
        }
      }
    } catch {
      // Ignore unreadable DB files.
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close errors.
      }
    }
  }

  const updatedRuns: RunRecord[] = [];
  for (const run of runningRuns) {
    const found = statusById.get(run.conversationId);
    if (found && found.status === 'CASCADE_RUN_STATUS_IDLE') {
      const nextNote = run.note || found.preview || '';
      try {
        const updatedRun = await store.updateRunRecord({
          runId: run.id,
          status: 'completed',
          note: nextNote,
          expectedVersion: run.version,
        });
        updatedRuns.push(updatedRun);
      } catch (err) {
        if (!(err instanceof VersionConflictError)) {
          // Ignore transient remote/network errors for individual runs so sync stays resilient.
        }
      }
    }
  }
  return {
    syncReport: {
      available: true,
      checked: runningRuns.length,
      updated: updatedRuns.length,
    },
    updatedRuns,
  };
}

export async function syncActiveRunsWithHost(
  store: IBoardStore,
  dataDir?: string,
): Promise<RunSyncResult> {
  const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS?.trim();
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN?.trim();
  if (!lsAddress || !csrfToken) {
    return syncActiveRunsFromLocalDb(store, dataDir);
  }

  const actor = store.getActorContext();
  const snapshot = await store.getBoardSnapshot();
  const runningRuns = snapshot.runs.filter((run) => isLocalSyncableRunningRun(run, actor));
  if (runningRuns.length === 0) {
    return {
      syncReport: { available: true, checked: 0, updated: 0 },
      updatedRuns: [],
    };
  }

  const updatedRuns: RunRecord[] = [];
  for (const run of runningRuns) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    try {
      const resp = await fetch(
        `http://${lsAddress}/product.v1.ConversationService/GetConversation`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Connect-Protocol-Version': '1',
            'x-antigravity-csrf-token': csrfToken,
          },
          body: JSON.stringify({ conversationId: run.conversationId }),
          signal: controller.signal,
        },
      );
      if (!resp.ok) continue;
      const data = (await resp.json()) as HostConversationResponse;
      const runState = data.state?.runState;
      if (runState === 'RUN_STATE_IDLE') {
        const nextNote = run.note || data.state?.summary || '';
        try {
          const updatedRun = await store.updateRunRecord({
            runId: run.id,
            status: 'completed',
            note: nextNote,
            expectedVersion: run.version,
          });
          updatedRuns.push(updatedRun);
        } catch (err) {
          if (!(err instanceof VersionConflictError)) {
            throw err;
          }
        }
      }
    } catch {
      // Ignore transient network or timeout errors for individual runs.
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    syncReport: {
      available: true,
      checked: runningRuns.length,
      updated: updatedRuns.length,
    },
    updatedRuns,
  };
}
