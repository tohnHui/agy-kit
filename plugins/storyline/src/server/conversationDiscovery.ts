import fs from 'node:fs';
import path from 'node:path';
import { clipText, invokeHeadlessAgyStructured } from './backgroundSummarizer.js';
import {
  normalizeDbRunState,
  normalizeDbTimestamp,
  resolveCandidateSummaryDbPaths,
} from './conversationSync.js';
import type { IBoardStore } from './storeInterface.js';
import type { BoardSnapshot, FeatureRecord, TaskRecord, TaskStatus } from './types.js';

export interface UnlinkedConversationItem {
  id: string;
  title: string;
  preview: string;
  detectedProduct: string;
  status: string;
  updatedAt: string;
}

export interface ConversationAssignmentSuggestion {
  conversationId: string;
  action: 'attach_feature' | 'new_feature' | 'skip';
  featureId?: string;
  suggestedFeatureTitle?: string;
  suggestedProject?: string;
  suggestedTaskTitle: string;
  reason: string;
}

interface LocalSummaryDiscoveryRow {
  conversation_id: string;
  title: string;
  preview: string;
  status: string;
  last_modified_time: string;
  workspace_uris: string;
}

const IGNORED_CONVERSATIONS_FILENAME = 'ignored-conversations.json';
const MAX_TRIAGE_CONVERSATIONS = 15;
const TEMP_ISOLATED_DIR_MARKERS = ['agy-insights-isolated-cwd', 'storyline-summarizer-cwd'];

const NOISE_CONVERSATION_TITLES = new Set([
  'hi',
  'hello',
  'general greeting',
  'casual greeting',
  'new conversation greeting',
]);

const SUBAGENT_PROMPT_PREVIEW_REGEX =
  /^(You are |Analyze this single|Analyze the following|Fix the following|Write the At a Glance)/i;

const CONVERSATION_ASSIGNMENT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['suggestions'],
  properties: {
    suggestions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'conversationId',
          'action',
          'featureId',
          'suggestedFeatureTitle',
          'suggestedProject',
          'suggestedTaskTitle',
          'reason',
        ],
        properties: {
          conversationId: {
            type: 'string',
            description: 'Exact conversation ID from the input list.',
          },
          action: {
            type: 'string',
            enum: ['attach_feature', 'new_feature', 'skip'],
            description:
              'attach_feature to map to an existing feature, new_feature to propose a new feature, or skip for noise/non-trackable chats.',
          },
          featureId: {
            type: 'string',
            description:
              'Existing active feature ID when action is attach_feature; otherwise empty string "".',
          },
          suggestedFeatureTitle: {
            type: 'string',
            description:
              'Proposed feature title when action is new_feature (reuse the exact same title for conversations belonging to the same new feature); otherwise empty string "".',
          },
          suggestedProject: {
            type: 'string',
            description:
              'Proposed project/product name when action is new_feature (prefer detectedProduct when appropriate); otherwise empty string "".',
          },
          suggestedTaskTitle: {
            type: 'string',
            description:
              'Concise iteration task title describing the work in this conversation (empty string "" if action is skip).',
          },
          reason: {
            type: 'string',
            description: 'One concise sentence explaining why this classification was chosen.',
          },
        },
      },
    },
  },
} as const;

function resolveIgnoredConversationsPath(dataDir: string): string {
  return path.join(dataDir, IGNORED_CONVERSATIONS_FILENAME);
}

function readIgnoredConversationIds(dataDir?: string): Set<string> {
  if (!dataDir) return new Set<string>();
  const filePath = resolveIgnoredConversationsPath(dataDir);
  if (!fs.existsSync(filePath)) return new Set<string>();

  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return new Set<string>();
    const ids = new Set<string>();
    for (const item of parsed) {
      if (typeof item === 'string') {
        const trimmed = item.trim();
        if (trimmed) ids.add(trimmed);
      }
    }
    return ids;
  } catch {
    return new Set<string>();
  }
}

function writeIgnoredConversationIdsAtomic(dataDir: string, ids: string[]): void {
  fs.mkdirSync(dataDir, { recursive: true });
  const filePath = resolveIgnoredConversationsPath(dataDir);
  const serialized = JSON.stringify(ids, null, 2);
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;

  fs.writeFileSync(tempPath, serialized, 'utf8');
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.renameSync(tempPath, filePath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EPERM' && code !== 'EBUSY') {
        try {
          fs.rmSync(tempPath, { force: true });
        } catch {
          // Ignore temp cleanup error.
        }
        throw err;
      }
    }
  }
  // Windows fallback when AV/indexer transiently locks target during atomic rename.
  fs.writeFileSync(filePath, serialized, 'utf8');
  fs.rmSync(tempPath, { force: true });
}

export function dismissLocalConversations(dataDir: string, conversationIds: string[]): number {
  const merged = readIgnoredConversationIds(dataDir);
  for (const rawId of conversationIds) {
    const id = (rawId ?? '').trim();
    if (id) {
      merged.add(id);
    }
  }
  const ordered = Array.from(merged);
  writeIgnoredConversationIdsAtomic(dataDir, ordered);
  return ordered.length;
}

function safeDecodeUriSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function extractDetectedProductFromWorkspaceUris(rawWorkspaceUris: string): string {
  const trimmed = (rawWorkspaceUris ?? '').trim();
  if (!trimmed) return '';

  let firstUri = '';
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          if (typeof entry === 'string' && entry.trim()) {
            firstUri = entry.trim();
            break;
          }
        }
      }
    } catch {
      // Fall through to delimiter parsing.
    }
  }

  if (!firstUri) {
    const parts = trimmed
      .split(/[\r\n,;]+/)
      .map((part) => part.trim())
      .filter(Boolean);
    firstUri = parts[0] ?? '';
  }

  if (!firstUri) return '';

  const decoded = safeDecodeUriSegment(firstUri)
    .replace(/^file:\/\//i, '')
    .replace(/[\\/]+$/, '');
  const segments = decoded
    .split(/[\\/]+/)
    .map((seg) => seg.trim())
    .filter(Boolean);

  return segments.length > 0 ? segments[segments.length - 1]! : '';
}

function isTempIsolatedWorkspace(workspaceUris: string): boolean {
  const lower = (workspaceUris ?? '').toLowerCase();
  if (!lower) return false;
  return TEMP_ISOLATED_DIR_MARKERS.some((marker) => lower.includes(marker));
}

function isNoiseConversationTitle(title: string): boolean {
  const normalized = title
    .trim()
    .toLowerCase()
    .replace(/[.!?。！？]+$/g, '')
    .trim();
  return normalized.length > 0 && NOISE_CONVERSATION_TITLES.has(normalized);
}

function isSubagentPromptPreview(preview: string): boolean {
  const trimmed = (preview ?? '').trim();
  if (!trimmed) return false;
  return SUBAGENT_PROMPT_PREVIEW_REGEX.test(trimmed);
}

function readChildConversationIdsFromDb(
  db: InstanceType<typeof import('node:sqlite').DatabaseSync>,
): Set<string> {
  const childIds = new Set<string>();
  try {
    const tableRow = db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'conversation_parents' LIMIT 1`,
      )
      .get() as { name?: string } | undefined;
    if (!tableRow?.name) return childIds;

    const columns = db
      .prepare(`PRAGMA table_info(conversation_parents)`)
      .all() as Array<{ name?: string }>;
    const colNames = new Set(columns.map((c) => (c.name ?? '').trim()));

    const childColumn = colNames.has('child_conversation_id')
      ? 'child_conversation_id'
      : colNames.has('conversation_id')
        ? 'conversation_id'
        : null;
    if (!childColumn) return childIds;

    const rows = db.prepare(`SELECT ${childColumn} AS child_id FROM conversation_parents`).all() as Array<{
      child_id?: string;
    }>;
    for (const row of rows) {
      const id = (row.child_id ?? '').trim();
      if (id) childIds.add(id);
    }
  } catch {
    // Ignore schema differences or unreadable parent table.
  }
  return childIds;
}

export async function listUnlinkedLocalConversations(options: {
  store: IBoardStore;
  dataDir?: string;
  limit?: number;
}): Promise<{ available: boolean; reason?: string; unlinked: UnlinkedConversationItem[] }> {
  const dbPaths = resolveCandidateSummaryDbPaths(options.dataDir);
  if (dbPaths.length === 0) {
    return {
      available: false,
      reason: '未找到本地 conversation_summaries.db，无法扫描未关联会话。',
      unlinked: [],
    };
  }

  let DatabaseSyncCtor: typeof import('node:sqlite').DatabaseSync;
  try {
    const sqliteMod = await import('node:sqlite');
    DatabaseSyncCtor = sqliteMod.DatabaseSync;
  } catch (err) {
    return {
      available: false,
      reason: `当前 Node 运行时不支持 node:sqlite (${err instanceof Error ? err.message : String(err)})。`,
      unlinked: [],
    };
  }

  const snapshot = await options.store.getBoardSnapshot({ includeDeleted: true });
  const linkedIds = new Set<string>();
  for (const run of snapshot.runs) {
    const convId = (run.conversationId ?? '').trim();
    if (convId) linkedIds.add(convId);
  }
  const ignoredIds = readIgnoredConversationIds(options.dataDir);

  const byId = new Map<string, UnlinkedConversationItem>();
  const allChildIds = new Set<string>();

  for (const dbPath of dbPaths) {
    let db: InstanceType<typeof DatabaseSyncCtor> | null = null;
    try {
      db = new DatabaseSyncCtor(dbPath, { readOnly: true });
      const childIds = readChildConversationIdsFromDb(db);
      for (const childId of childIds) {
        allChildIds.add(childId);
      }

      const rows = db
        .prepare(
          `SELECT conversation_id, title, preview, status, last_modified_time, workspace_uris
           FROM conversation_summaries
           WHERE (parent_conversation_id IS NULL OR parent_conversation_id = '')
             AND (nesting_depth IS NULL OR nesting_depth = 0)
           ORDER BY last_modified_time DESC
           LIMIT 500`,
        )
        .all() as unknown as LocalSummaryDiscoveryRow[];

      for (const row of rows) {
        const id = (row.conversation_id ?? '').trim();
        if (!id) continue;
        if (linkedIds.has(id) || ignoredIds.has(id) || childIds.has(id)) continue;

        const workspaceUris = (row.workspace_uris ?? '').trim();
        if (isTempIsolatedWorkspace(workspaceUris)) continue;

        const cleanTitle = (row.title ?? '').trim();
        const cleanPreview = (row.preview ?? '').trim();
        if (!cleanTitle && !cleanPreview) continue;
        if (cleanTitle && isNoiseConversationTitle(cleanTitle)) continue;
        if (isSubagentPromptPreview(cleanPreview)) continue;

        const updatedAt = normalizeDbTimestamp(row.last_modified_time);
        const existing = byId.get(id);
        if (existing && existing.updatedAt >= updatedAt) continue;

        byId.set(id, {
          id,
          title: cleanTitle || cleanPreview.slice(0, 80),
          preview: cleanPreview,
          detectedProduct: extractDetectedProductFromWorkspaceUris(workspaceUris),
          status: normalizeDbRunState(row.status ?? ''),
          updatedAt,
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

  // Remove any conversation that appeared as a child in another candidate DB.
  for (const childId of allChildIds) {
    byId.delete(childId);
  }

  const maxItems = Math.max(1, Math.min(options.limit ?? 30, 200));
  const sorted = Array.from(byId.values()).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  return {
    available: true,
    unlinked: sorted.slice(0, maxItems),
  };
}

function buildAssignmentTriagePrompt(params: {
  locale: 'zh' | 'en';
  features: Array<{ id: string; title: string; project: string; spec: string }>;
  conversations: UnlinkedConversationItem[];
}): string {
  const isZh = params.locale === 'zh';
  const instructions = isZh
    ? [
        '你是一个研发看板分诊助手。请根据下方已有的活跃 Feature 列表和未关联的本地 AI 会话列表，为每条会话建议最合适的归属方案。',
        '请使用简体中文撰写 suggestedFeatureTitle、suggestedTaskTitle 和 reason（代码、产品名、文件路径保持原文）。',
        '规则：',
        '1. attach_feature：如果会话明确属于某个已有 Feature，设置 action="attach_feature"，填写该 Feature 的准确 featureId，并给出简洁的 suggestedTaskTitle；suggestedFeatureTitle 和 suggestedProject 留空 ""。',
        '2. new_feature：如果会话是有价值的研发/功能/修复工作，但不属于任何已有 Feature，设置 action="new_feature"，填写 suggestedFeatureTitle、suggestedProject（优先沿用 detectedProduct）和 suggestedTaskTitle；featureId 留空 ""。若多条会话属于同一个新主题，请复用完全相同的 suggestedFeatureTitle 和 suggestedProject 以便合并。',
        '3. skip：如果是杂谈、临时问答、无实质产出的测试/噪声会话，设置 action="skip"，featureId/suggestedFeatureTitle/suggestedProject/suggestedTaskTitle 均留空 ""。',
        '4. 为输入列表中的每一条会话都返回一条建议，且 conversationId 必须与输入完全一致。',
        '5. 仅输出符合 JSON Schema 的 JSON 对象。',
      ].join('\n')
    : [
        'You are an engineering board triage assistant. Given the active Features and unlinked local AI conversations below, suggest the best assignment for each conversation.',
        'Write suggestedFeatureTitle, suggestedTaskTitle, and reason in concise English (keep code, product names, and identifiers verbatim).',
        'Rules:',
        '1. attach_feature: If a conversation clearly belongs to an existing Feature, set action="attach_feature", supply its exact featureId, and provide a concise suggestedTaskTitle; leave suggestedFeatureTitle and suggestedProject as "".',
        '2. new_feature: If a conversation represents meaningful engineering/product work not covered by any existing Feature, set action="new_feature", supply suggestedFeatureTitle, suggestedProject (prefer detectedProduct when appropriate), and suggestedTaskTitle; leave featureId as "". Reuse the exact same suggestedFeatureTitle and suggestedProject for multiple conversations belonging to the same new topic so they group together.',
        '3. skip: If a conversation is casual chat, one-off Q&A, or noise not worth tracking, set action="skip" and leave featureId, suggestedFeatureTitle, suggestedProject, and suggestedTaskTitle as "".',
        '4. Return one suggestion per input conversation with the exact conversationId.',
        '5. Output only a JSON object matching the JSON Schema.',
      ].join('\n');

  const featuresBlock =
    params.features.length > 0
      ? params.features
          .map((f) => {
            const specSnippet = f.spec ? ` | spec: ${clipText(f.spec, 240).replace(/\n+/g, ' ')}` : '';
            return `- id: ${f.id} | project: ${f.project || '(none)'} | title: ${f.title}${specSnippet}`;
          })
          .join('\n')
      : '(no active features yet)';

  const conversationsBlock = params.conversations
    .map((conv) => {
      const previewSnippet = conv.preview ? clipText(conv.preview, 320).replace(/\n+/g, ' ') : '';
      return [
        `- conversationId: ${conv.id}`,
        `  title: ${conv.title}`,
        `  detectedProduct: ${conv.detectedProduct || '(none)'}`,
        `  updatedAt: ${conv.updatedAt}`,
        previewSnippet ? `  preview: ${previewSnippet}` : '',
      ]
        .filter(Boolean)
        .join('\n');
    })
    .join('\n');

  return [
    instructions,
    '',
    '## Active Features',
    featuresBlock,
    '',
    '## Unlinked Conversations',
    conversationsBlock,
  ].join('\n');
}

function coerceAssignmentSuggestions(
  raw: unknown,
  validConversationIds: Set<string>,
  validFeatureIds: Set<string>,
): ConversationAssignmentSuggestion[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Structured triage output is not a JSON object');
  }
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.suggestions)) {
    throw new Error('Structured triage output missing suggestions array');
  }

  const results: ConversationAssignmentSuggestion[] = [];
  const seenConvIds = new Set<string>();

  for (const item of obj.suggestions) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const conversationId = typeof rec.conversationId === 'string' ? rec.conversationId.trim() : '';
    if (!conversationId || !validConversationIds.has(conversationId) || seenConvIds.has(conversationId)) {
      continue;
    }

    const rawAction = typeof rec.action === 'string' ? rec.action.trim() : '';
    let action: 'attach_feature' | 'new_feature' | 'skip' =
      rawAction === 'attach_feature' || rawAction === 'new_feature' || rawAction === 'skip'
        ? rawAction
        : 'skip';

    const rawFeatureId = typeof rec.featureId === 'string' ? rec.featureId.trim() : '';
    const rawFeatureTitle =
      typeof rec.suggestedFeatureTitle === 'string' ? rec.suggestedFeatureTitle.trim() : '';
    const rawProject =
      typeof rec.suggestedProject === 'string' ? rec.suggestedProject.trim() : '';
    const suggestedTaskTitle =
      typeof rec.suggestedTaskTitle === 'string' ? rec.suggestedTaskTitle.trim() : '';
    const reason = typeof rec.reason === 'string' ? rec.reason.trim() : '';

    if (action === 'attach_feature' && !validFeatureIds.has(rawFeatureId)) {
      action = rawFeatureTitle ? 'new_feature' : 'skip';
    }

    seenConvIds.add(conversationId);
    const suggestion: ConversationAssignmentSuggestion = {
      conversationId,
      action,
      ...(action === 'attach_feature' && rawFeatureId ? { featureId: rawFeatureId } : {}),
      ...(action === 'new_feature' && rawFeatureTitle
        ? { suggestedFeatureTitle: rawFeatureTitle }
        : {}),
      ...(action === 'new_feature' && rawProject ? { suggestedProject: rawProject } : {}),
      suggestedTaskTitle: action === 'skip' ? '' : suggestedTaskTitle,
      reason,
    };
    results.push(suggestion);
  }

  return results;
}

export async function suggestConversationAssignmentsWithAgy(options: {
  store: IBoardStore;
  conversations: UnlinkedConversationItem[];
  locale?: 'zh' | 'en';
}): Promise<{
  available: boolean;
  suggestions: ConversationAssignmentSuggestion[];
  reason?: string;
}> {
  const locale: 'zh' | 'en' = options.locale === 'en' ? 'en' : 'zh';
  const batch = options.conversations.slice(0, MAX_TRIAGE_CONVERSATIONS);
  if (batch.length === 0) {
    return { available: true, suggestions: [] };
  }

  const snapshot = await options.store.getBoardSnapshot();
  const activeFeatures = snapshot.features
    .filter((f) => f.deletedAt === null && !f.archived)
    .map((f) => ({
      id: f.id,
      title: f.title,
      project: f.project,
      spec: f.spec,
    }));

  const validConversationIds = new Set(batch.map((c) => c.id));
  const validFeatureIds = new Set(activeFeatures.map((f) => f.id));

  const prompt = buildAssignmentTriagePrompt({
    locale,
    features: activeFeatures,
    conversations: batch,
  });

  try {
    const rawResult = await invokeHeadlessAgyStructured(prompt, CONVERSATION_ASSIGNMENT_SCHEMA);
    const suggestions = coerceAssignmentSuggestions(
      rawResult,
      validConversationIds,
      validFeatureIds,
    );
    return {
      available: true,
      suggestions,
    };
  } catch (err) {
    const errCode = (err as NodeJS.ErrnoException | null)?.code;
    const message = err instanceof Error ? err.message : String(err);
    const reason =
      errCode === 'ENOENT'
        ? locale === 'zh'
          ? '未找到本地 agy CLI 可执行文件，无法执行后台 AI 归类建议。'
          : 'Local agy CLI binary not found (ENOENT); background AI triage unavailable.'
        : message;

    return {
      available: false,
      suggestions: [],
      reason,
    };
  }
}

export async function applyConversationAssignments(options: {
  store: IBoardStore;
  dataDir?: string;
  assignments: Array<{
    conversationId: string;
    conversationTitle: string;
    action: 'attach_feature' | 'new_feature' | 'skip';
    featureId?: string;
    featureTitle?: string;
    project?: string;
    taskTitle?: string;
    taskStatus?: TaskStatus;
  }>;
}): Promise<{
  createdFeatures: number;
  createdTasks: number;
  linkedRuns: number;
  dismissed: number;
  snapshot: BoardSnapshot;
}> {
  const initialSnapshot = await options.store.getBoardSnapshot();
  const tasksByFeatureAndTitle = new Map<string, Map<string, TaskRecord>>();

  const registerTaskLookup = (task: TaskRecord): void => {
    const titleKey = task.title.trim().toLowerCase();
    if (!titleKey) return;
    let mapForFeature = tasksByFeatureAndTitle.get(task.featureId);
    if (!mapForFeature) {
      mapForFeature = new Map<string, TaskRecord>();
      tasksByFeatureAndTitle.set(task.featureId, mapForFeature);
    }
    if (!mapForFeature.has(titleKey)) {
      mapForFeature.set(titleKey, task);
    }
  };

  for (const task of initialSnapshot.tasks) {
    if (task.deletedAt === null) {
      registerTaskLookup(task);
    }
  }

  const createdFeaturesByBatchKey = new Map<string, FeatureRecord>();
  const skippedIds: string[] = [];

  let createdFeatures = 0;
  let createdTasks = 0;
  let linkedRuns = 0;

  for (const assignment of options.assignments) {
    const conversationId = (assignment.conversationId ?? '').trim();
    if (!conversationId) continue;
    const conversationTitle = (assignment.conversationTitle ?? '').trim() || conversationId;

    if (assignment.action === 'skip') {
      skippedIds.push(conversationId);
      continue;
    }

    if (assignment.action === 'new_feature') {
      const featureTitle = (assignment.featureTitle ?? '').trim() || conversationTitle;
      const project = (assignment.project ?? '').trim();
      const batchKey = `${project.toLowerCase()}::${featureTitle.toLowerCase()}`;

      let targetFeature = createdFeaturesByBatchKey.get(batchKey);
      if (!targetFeature) {
        targetFeature = await options.store.createFeatureRecord({
          title: featureTitle,
          project,
        });
        createdFeaturesByBatchKey.set(batchKey, targetFeature);
        createdFeatures += 1;
      }

      const taskTitle = (assignment.taskTitle ?? '').trim() || conversationTitle;
      const { task } = await options.store.createTaskRecord({
        featureId: targetFeature.id,
        title: taskTitle,
        status: assignment.taskStatus,
      });
      registerTaskLookup(task);
      createdTasks += 1;

      await options.store.linkConversationRun({
        taskId: task.id,
        conversationId,
        conversationTitle,
        status: 'completed',
      });
      linkedRuns += 1;
      continue;
    }

    if (assignment.action === 'attach_feature') {
      const featureId = (assignment.featureId ?? '').trim();
      if (!featureId) {
        throw new Error(`Missing featureId for attach_feature assignment (${conversationId})`);
      }

      const taskTitle = (assignment.taskTitle ?? '').trim() || conversationTitle;
      const existingTask = tasksByFeatureAndTitle
        .get(featureId)
        ?.get(taskTitle.toLowerCase());

      let targetTaskId: string;
      if (existingTask) {
        targetTaskId = existingTask.id;
      } else {
        const { task } = await options.store.createTaskRecord({
          featureId,
          title: taskTitle,
          status: assignment.taskStatus,
        });
        registerTaskLookup(task);
        createdTasks += 1;
        targetTaskId = task.id;
      }

      await options.store.linkConversationRun({
        taskId: targetTaskId,
        conversationId,
        conversationTitle,
        status: 'completed',
      });
      linkedRuns += 1;
    }
  }

  let dismissed = 0;
  if (skippedIds.length > 0 && options.dataDir) {
    dismissLocalConversations(options.dataDir, skippedIds);
    dismissed = new Set(skippedIds).size;
  }

  const snapshot = await options.store.getBoardSnapshot();
  return {
    createdFeatures,
    createdTasks,
    linkedRuns,
    dismissed,
    snapshot,
  };
}
