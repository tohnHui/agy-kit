import type {
  ActorContext,
  BoardSnapshot,
  FeatureRecord,
  RemoteConnectionStatus,
  RunRecord,
  StorylineSearchHit,
  TaskRecord,
} from '../server/types.js';

export type RuntimeMode = 'mcp' | 'browser';

export interface BrowserSessionConfig {
  token: string;
  userId: string;
  displayName: string;
}

export interface SyncHealthInfo {
  ok: boolean;
  service: string;
  version: string;
  authRequired: boolean;
  serverTime: string;
}

export interface BrowserToolCallResult {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
}

const SESSION_STORAGE_KEY = 'storyline_web_session_v1';
const MACHINE_ID_STORAGE_KEY = 'storyline_web_machine_id_v1';

export class BrowserAuthRequiredError extends Error {
  readonly code = 'AUTH_REQUIRED' as const;

  constructor(message = '需要有效的访问令牌 Token') {
    super(message);
    this.name = 'BrowserAuthRequiredError';
  }
}

export function isBrowserAuthRequiredError(err: unknown): err is BrowserAuthRequiredError {
  return (
    err instanceof BrowserAuthRequiredError ||
    (Boolean(err) &&
      typeof err === 'object' &&
      (err as { code?: unknown }).code === 'AUTH_REQUIRED')
  );
}

export function detectRuntimeMode(): RuntimeMode {
  if (typeof window === 'undefined') return 'mcp';
  const protocol = window.location?.protocol;
  if (protocol !== 'http:' && protocol !== 'https:') return 'mcp';
  try {
    return window.parent === window ? 'browser' : 'mcp';
  } catch {
    return 'mcp';
  }
}

function readLocalStorageSafely(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeLocalStorageSafely(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore storage quota or private mode restrictions.
  }
}

function generateRandomIdSuffix(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().slice(0, 8);
  }
  return Math.random().toString(16).slice(2, 10).padEnd(8, '0');
}

export function getOrCreateBrowserMachineId(): string {
  const existing = readLocalStorageSafely(MACHINE_ID_STORAGE_KEY)?.trim();
  if (existing) return existing;
  const generated = `web-${generateRandomIdSuffix()}`;
  writeLocalStorageSafely(MACHINE_ID_STORAGE_KEY, generated);
  return generated;
}

export function loadBrowserSessionConfig(): BrowserSessionConfig {
  const raw = readLocalStorageSafely(SESSION_STORAGE_KEY);
  if (!raw) {
    return { token: '', userId: '', displayName: '' };
  }
  try {
    const parsed = JSON.parse(raw) as Partial<BrowserSessionConfig>;
    return {
      token: typeof parsed.token === 'string' ? parsed.token.trim() : '',
      userId: typeof parsed.userId === 'string' ? parsed.userId.trim() : '',
      displayName: typeof parsed.displayName === 'string' ? parsed.displayName.trim() : '',
    };
  } catch {
    return { token: '', userId: '', displayName: '' };
  }
}

export function saveBrowserSessionConfig(config: BrowserSessionConfig): BrowserSessionConfig {
  const normalized: BrowserSessionConfig = {
    token: config.token.trim(),
    userId: config.userId.trim(),
    displayName: config.displayName.trim(),
  };
  writeLocalStorageSafely(SESSION_STORAGE_KEY, JSON.stringify(normalized));
  return normalized;
}

export function buildBrowserActorContext(
  session: BrowserSessionConfig = loadBrowserSessionConfig(),
): ActorContext {
  const machineId = getOrCreateBrowserMachineId();
  const userId = session.userId || session.displayName || machineId;
  const displayName = session.displayName || session.userId || 'Web User';
  return { userId, displayName, machineId };
}

function tagEntityRemote<T extends object>(item: T): T & { scope: 'remote' } {
  return { ...item, scope: 'remote' };
}

function tagSnapshotRemote(snapshot: BoardSnapshot): BoardSnapshot {
  return {
    features: (snapshot.features ?? []).map((item) => tagEntityRemote(item)),
    tasks: (snapshot.tasks ?? []).map((item) => tagEntityRemote(item)),
    runs: (snapshot.runs ?? []).map((item) => tagEntityRemote(item)),
  };
}

function omitUndefinedFields(record: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

function buildErrorToolResult(
  code: string,
  message: string,
  extra?: Record<string, unknown>,
): BrowserToolCallResult {
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
    structuredContent: {
      error: {
        code,
        message,
        ...extra,
      },
    },
  };
}

function buildOkToolResult(
  structuredContent: Record<string, unknown>,
): BrowserToolCallResult {
  return {
    isError: false,
    structuredContent,
  };
}

interface HttpJsonOutcome {
  ok: boolean;
  status: number;
  data: Record<string, unknown> | null;
  errorResult?: BrowserToolCallResult;
}

export class BrowserHttpClient {
  private readonly baseUrl: string;
  private session: BrowserSessionConfig;

  constructor(baseUrl = '') {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.session = loadBrowserSessionConfig();
  }

  getSessionConfig(): BrowserSessionConfig {
    return { ...this.session };
  }

  setSessionConfig(config: BrowserSessionConfig): BrowserSessionConfig {
    this.session = saveBrowserSessionConfig(config);
    return this.getSessionConfig();
  }

  getActorContext(): ActorContext {
    return buildBrowserActorContext(this.session);
  }

  private buildRequestHeaders(hasJsonBody: boolean): Record<string, string> {
    const actor = this.getActorContext();
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'X-Storyline-User-Id': encodeURIComponent(actor.userId),
      'X-Storyline-User-Name': encodeURIComponent(actor.displayName),
      'X-Storyline-Machine-Id': encodeURIComponent(actor.machineId),
    };
    if (hasJsonBody) {
      headers['Content-Type'] = 'application/json';
    }
    if (this.session.token) {
      headers.Authorization = `Bearer ${this.session.token}`;
    }
    return headers;
  }

  async probeHealth(): Promise<SyncHealthInfo> {
    const response = await fetch(`${this.baseUrl}/api/v1/health`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) {
      throw new Error(`健康检查失败 (HTTP ${response.status})`);
    }
    const data = (await response.json()) as Partial<SyncHealthInfo>;
    return {
      ok: Boolean(data.ok),
      service: typeof data.service === 'string' ? data.service : 'storyline-sync-server',
      version: typeof data.version === 'string' ? data.version : '1.0.0',
      authRequired: Boolean(data.authRequired),
      serverTime: typeof data.serverTime === 'string' ? data.serverTime : new Date().toISOString(),
    };
  }

  private async requestJson(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    apiPath: string,
    body?: Record<string, unknown>,
  ): Promise<HttpJsonOutcome> {
    const hasBody = body !== undefined;
    const response = await fetch(`${this.baseUrl}${apiPath}`, {
      method,
      headers: this.buildRequestHeaders(hasBody),
      body: hasBody ? JSON.stringify(body) : undefined,
    });

    let parsed: Record<string, unknown> | null = null;
    try {
      const text = await response.text();
      if (text.trim()) {
        const json = JSON.parse(text) as unknown;
        if (json && typeof json === 'object' && !Array.isArray(json)) {
          parsed = json as Record<string, unknown>;
        }
      }
    } catch {
      parsed = null;
    }

    const errorObj =
      parsed?.error && typeof parsed.error === 'object'
        ? (parsed.error as Record<string, unknown>)
        : null;
    const errorMessage =
      (typeof errorObj?.message === 'string' && errorObj.message) ||
      `HTTP ${response.status}`;

    if (response.status === 401) {
      throw new BrowserAuthRequiredError(errorMessage);
    }

    if (response.status === 409) {
      return {
        ok: false,
        status: 409,
        data: parsed,
        errorResult: {
          isError: true,
          content: [{ type: 'text', text: errorMessage }],
          structuredContent: {
            error: errorObj ?? {
              code: 'VERSION_CONFLICT',
              message: errorMessage,
            },
          },
        },
      };
    }

    if (!response.ok) {
      const errCode =
        typeof errorObj?.code === 'string' ? errorObj.code : `HTTP_${response.status}`;
      return {
        ok: false,
        status: response.status,
        data: parsed,
        errorResult: buildErrorToolResult(errCode, errorMessage),
      };
    }

    return { ok: true, status: response.status, data: parsed ?? {} };
  }

  async callTool(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<BrowserToolCallResult> {
    switch (name) {
      case 'open_feature_board':
      case 'get_board_snapshot': {
        const params = new URLSearchParams();
        if (typeof args.project === 'string' && args.project.trim()) {
          params.set('project', args.project.trim());
        }
        if (typeof args.featureId === 'string' && args.featureId.trim()) {
          params.set('featureId', args.featureId.trim());
        }
        if (typeof args.updatedSince === 'string' && args.updatedSince.trim()) {
          params.set('updatedSince', args.updatedSince.trim());
        }
        if (args.includeDeleted === true) {
          params.set('includeDeleted', 'true');
        }
        const query = params.toString();
        const outcome = await this.requestJson(
          'GET',
          `/api/v1/snapshot${query ? `?${query}` : ''}`,
        );
        if (!outcome.ok) return outcome.errorResult!;
        const snapshot = tagSnapshotRemote(outcome.data as unknown as BoardSnapshot);
        const actor = this.getActorContext();
        const serverUrl =
          this.baseUrl || (typeof window !== 'undefined' ? window.location.origin : '');
        const remoteStatus: RemoteConnectionStatus = {
          configured: true,
          connected: true,
          serverUrl,
          lastCheckedAt: new Date().toISOString(),
        };
        return buildOkToolResult({
          features: snapshot.features,
          tasks: snapshot.tasks,
          runs: snapshot.runs,
          actor,
          remoteStatus,
          ...(typeof args.featureId === 'string' && args.featureId
            ? { selectedFeatureId: args.featureId }
            : {}),
        });
      }

      case 'create_feature': {
        const payload = omitUndefinedFields({
          title: args.title,
          project: args.project,
          archived: args.archived,
          spec: args.spec,
          decisions: args.decisions,
          keyFiles: args.keyFiles,
        });
        const outcome = await this.requestJson('POST', '/api/v1/features', payload);
        if (!outcome.ok) return outcome.errorResult!;
        const feature = outcome.data?.feature as FeatureRecord | undefined;
        return buildOkToolResult({
          ...(outcome.data ?? {}),
          ...(feature ? { feature: tagEntityRemote(feature) } : {}),
        });
      }

      case 'update_feature': {
        const featureId = String(args.featureId ?? '');
        if (!featureId) return buildErrorToolResult('BAD_REQUEST', 'Missing featureId');
        const payload = omitUndefinedFields({
          title: args.title,
          project: args.project,
          archived: args.archived,
          spec: args.spec,
          decisions: args.decisions,
          keyFiles: args.keyFiles,
          expectedVersion: args.expectedVersion,
        });
        const outcome = await this.requestJson(
          'PATCH',
          `/api/v1/features/${encodeURIComponent(featureId)}`,
          payload,
        );
        if (!outcome.ok) return outcome.errorResult!;
        const feature = outcome.data?.feature as FeatureRecord | undefined;
        return buildOkToolResult({
          ...(outcome.data ?? {}),
          ...(feature ? { feature: tagEntityRemote(feature) } : {}),
        });
      }

      case 'delete_feature': {
        const featureId = String(args.featureId ?? '');
        if (!featureId) return buildErrorToolResult('BAD_REQUEST', 'Missing featureId');
        const outcome = await this.requestJson(
          'DELETE',
          `/api/v1/features/${encodeURIComponent(featureId)}`,
        );
        if (!outcome.ok) return outcome.errorResult!;
        return buildOkToolResult({
          ...(outcome.data ?? {}),
          deleted: outcome.data?.deleted !== false,
          deletedFeatureId:
            typeof outcome.data?.deletedFeatureId === 'string'
              ? outcome.data.deletedFeatureId
              : featureId,
        });
      }

      case 'create_task': {
        const payload = omitUndefinedFields({
          featureId: args.featureId,
          title: args.title,
          description: args.description,
          status: args.status,
          assignee: args.assignee,
          owner: args.owner,
          release: args.release,
        });
        const outcome = await this.requestJson('POST', '/api/v1/tasks', payload);
        if (!outcome.ok) return outcome.errorResult!;
        const task = outcome.data?.task as TaskRecord | undefined;
        return buildOkToolResult({
          ...(outcome.data ?? {}),
          ...(task ? { task: tagEntityRemote(task) } : {}),
        });
      }

      case 'update_task': {
        const taskId = String(args.taskId ?? '');
        if (!taskId) return buildErrorToolResult('BAD_REQUEST', 'Missing taskId');
        const payload = omitUndefinedFields({
          title: args.title,
          description: args.description,
          status: args.status,
          assignee: args.assignee,
          owner: args.owner,
          release: args.release,
          summary: args.summary,
          commitHash: args.commitHash,
          expectedVersion: args.expectedVersion,
        });
        const outcome = await this.requestJson(
          'PATCH',
          `/api/v1/tasks/${encodeURIComponent(taskId)}`,
          payload,
        );
        if (!outcome.ok) return outcome.errorResult!;
        const task = outcome.data?.task as TaskRecord | undefined;
        return buildOkToolResult({
          ...(outcome.data ?? {}),
          ...(task ? { task: tagEntityRemote(task) } : {}),
        });
      }

      case 'reorder_task': {
        const taskId = String(args.taskId ?? '');
        if (!taskId) return buildErrorToolResult('BAD_REQUEST', 'Missing taskId');
        const payload = omitUndefinedFields({
          status: args.status,
          beforeTaskId: args.beforeTaskId ?? null,
          expectedVersion: args.expectedVersion,
        });
        const outcome = await this.requestJson(
          'POST',
          `/api/v1/tasks/${encodeURIComponent(taskId)}/reorder`,
          payload,
        );
        if (!outcome.ok) return outcome.errorResult!;
        const task = outcome.data?.task as TaskRecord | undefined;
        const reindexedTasks = Array.isArray(outcome.data?.reindexedTasks)
          ? (outcome.data?.reindexedTasks as TaskRecord[]).map((item) => tagEntityRemote(item))
          : undefined;
        return buildOkToolResult({
          ...(outcome.data ?? {}),
          ...(task ? { task: tagEntityRemote(task) } : {}),
          ...(reindexedTasks ? { reindexedTasks } : {}),
        });
      }

      case 'delete_task': {
        const taskId = String(args.taskId ?? '');
        if (!taskId) return buildErrorToolResult('BAD_REQUEST', 'Missing taskId');
        const outcome = await this.requestJson(
          'DELETE',
          `/api/v1/tasks/${encodeURIComponent(taskId)}`,
        );
        if (!outcome.ok) return outcome.errorResult!;
        return buildOkToolResult({
          ...(outcome.data ?? {}),
          deleted: outcome.data?.deleted !== false,
          deletedTaskId:
            typeof outcome.data?.deletedTaskId === 'string'
              ? outcome.data.deletedTaskId
              : taskId,
        });
      }

      case 'record_iteration_summary': {
        const taskId = String(args.taskId ?? '');
        if (!taskId) return buildErrorToolResult('BAD_REQUEST', 'Missing taskId');
        const payload = omitUndefinedFields({
          summary: args.summary,
          commitHash: args.commitHash,
          newDecisions: args.newDecisions,
          newKeyFiles: args.newKeyFiles,
          nextStatus: args.nextStatus,
          expectedVersion: args.expectedVersion,
        });
        const outcome = await this.requestJson(
          'POST',
          `/api/v1/tasks/${encodeURIComponent(taskId)}/summary`,
          payload,
        );
        if (!outcome.ok) return outcome.errorResult!;
        const task = outcome.data?.task as TaskRecord | undefined;
        const feature = outcome.data?.feature as FeatureRecord | undefined;
        return buildOkToolResult({
          ...(outcome.data ?? {}),
          ...(task ? { task: tagEntityRemote(task) } : {}),
          ...(feature ? { feature: tagEntityRemote(feature) } : {}),
        });
      }

      case 'link_conversation_run': {
        const payload = omitUndefinedFields({
          taskId: args.taskId,
          conversationId: args.conversationId,
          conversationTitle: args.conversationTitle,
          status: args.status,
          note: args.note,
        });
        const outcome = await this.requestJson('POST', '/api/v1/runs', payload);
        if (!outcome.ok) return outcome.errorResult!;
        const run = outcome.data?.run as RunRecord | undefined;
        const task = outcome.data?.task as TaskRecord | undefined;
        return buildOkToolResult({
          ...(outcome.data ?? {}),
          ...(run ? { run: tagEntityRemote(run) } : {}),
          ...(task ? { task: tagEntityRemote(task) } : {}),
        });
      }

      case 'update_run': {
        const runId = String(args.runId ?? '');
        if (!runId) return buildErrorToolResult('BAD_REQUEST', 'Missing runId');
        const payload = omitUndefinedFields({
          status: args.status,
          note: args.note,
          expectedVersion: args.expectedVersion,
        });
        const outcome = await this.requestJson(
          'PATCH',
          `/api/v1/runs/${encodeURIComponent(runId)}`,
          payload,
        );
        if (!outcome.ok) return outcome.errorResult!;
        const run = outcome.data?.run as RunRecord | undefined;
        return buildOkToolResult({
          ...(outcome.data ?? {}),
          ...(run ? { run: tagEntityRemote(run) } : {}),
        });
      }

      case 'delete_run': {
        const runId = String(args.runId ?? '');
        if (!runId) return buildErrorToolResult('BAD_REQUEST', 'Missing runId');
        const outcome = await this.requestJson(
          'DELETE',
          `/api/v1/runs/${encodeURIComponent(runId)}`,
        );
        if (!outcome.ok) return outcome.errorResult!;
        return buildOkToolResult({
          ...(outcome.data ?? {}),
          deleted: outcome.data?.deleted !== false,
          deletedRunId:
            typeof outcome.data?.deletedRunId === 'string'
              ? outcome.data.deletedRunId
              : runId,
        });
      }

      case 'get_feature_context_pack': {
        const featureId = String(args.featureId ?? '');
        if (!featureId) return buildErrorToolResult('BAD_REQUEST', 'Missing featureId');
        const params = new URLSearchParams();
        if (typeof args.focusTaskId === 'string' && args.focusTaskId.trim()) {
          params.set('focusTaskId', args.focusTaskId.trim());
        }
        if (typeof args.maxDoneTasks === 'number' && Number.isInteger(args.maxDoneTasks)) {
          params.set('maxDoneTasks', String(args.maxDoneTasks));
        }
        if (args.mode === 'index' || args.mode === 'full') {
          params.set('mode', args.mode);
        }
        const query = params.toString();
        const outcome = await this.requestJson(
          'GET',
          `/api/v1/features/${encodeURIComponent(featureId)}/context-pack${query ? `?${query}` : ''}`,
        );
        if (!outcome.ok) return outcome.errorResult!;
        return buildOkToolResult(outcome.data ?? {});
      }

      case 'get_task_detail': {
        const taskId = String(args.taskId ?? '');
        if (!taskId) return buildErrorToolResult('BAD_REQUEST', 'Missing taskId');
        const outcome = await this.requestJson(
          'GET',
          `/api/v1/tasks/${encodeURIComponent(taskId)}`,
        );
        if (!outcome.ok) return outcome.errorResult!;
        const task = outcome.data?.task as TaskRecord | undefined;
        const feature = outcome.data?.feature as FeatureRecord | undefined;
        const runs = Array.isArray(outcome.data?.runs)
          ? (outcome.data?.runs as RunRecord[]).map((item) => tagEntityRemote(item))
          : [];
        return buildOkToolResult({
          ...(outcome.data ?? {}),
          ...(task ? { task: tagEntityRemote(task) } : {}),
          ...(feature ? { feature: tagEntityRemote(feature) } : {}),
          runs,
        });
      }

      case 'search_storyline': {
        const params = new URLSearchParams();
        if (typeof args.query === 'string' && args.query.trim()) {
          params.set('q', args.query.trim());
        }
        if (typeof args.project === 'string' && args.project.trim()) {
          params.set('project', args.project.trim());
        }
        if (typeof args.release === 'string' && args.release.trim()) {
          params.set('release', args.release.trim());
        }
        if (typeof args.limit === 'number' && Number.isInteger(args.limit)) {
          params.set('limit', String(args.limit));
        }
        const qs = params.toString();
        const outcome = await this.requestJson(
          'GET',
          `/api/v1/search${qs ? `?${qs}` : ''}`,
        );
        if (!outcome.ok) return outcome.errorResult!;
        const hits = Array.isArray(outcome.data?.hits)
          ? (outcome.data?.hits as StorylineSearchHit[]).map((hit) => tagEntityRemote(hit))
          : [];
        return buildOkToolResult({
          query: typeof outcome.data?.query === 'string' ? outcome.data.query : String(args.query ?? ''),
          total: hits.length,
          hits,
        });
      }

      case 'export_board_json': {
        const outcome = await this.requestJson('GET', '/api/v1/export');
        if (!outcome.ok) return outcome.errorResult!;
        const backup = outcome.data ?? {};
        return buildOkToolResult({
          backup,
          json: JSON.stringify(backup, null, 2),
        });
      }

      case 'import_board_json': {
        const mode = args.mode === 'replace' ? 'replace' : 'merge';
        let parsedPayload: unknown = args.payload;
        if (parsedPayload === undefined && typeof args.json === 'string') {
          try {
            parsedPayload = JSON.parse(args.json);
          } catch {
            return buildErrorToolResult('BAD_REQUEST', '无效的 JSON 备份内容');
          }
        }
        if (!parsedPayload || typeof parsedPayload !== 'object' || Array.isArray(parsedPayload)) {
          return buildErrorToolResult('BAD_REQUEST', '备份内容必须是 JSON 对象');
        }
        const outcome = await this.requestJson('POST', '/api/v1/import', {
          mode,
          payload: parsedPayload,
        });
        if (!outcome.ok) return outcome.errorResult!;
        const raw = outcome.data ?? {};
        const tagged = tagSnapshotRemote({
          features: Array.isArray(raw.features) ? (raw.features as FeatureRecord[]) : [],
          tasks: Array.isArray(raw.tasks) ? (raw.tasks as TaskRecord[]) : [],
          runs: Array.isArray(raw.runs) ? (raw.runs as RunRecord[]) : [],
        });
        return buildOkToolResult({
          featuresCount: raw.featuresCount ?? tagged.features.length,
          tasksCount: raw.tasksCount ?? tagged.tasks.length,
          runsCount: raw.runsCount ?? tagged.runs.length,
          features: tagged.features,
          tasks: tagged.tasks,
          runs: tagged.runs,
        });
      }

      default:
        return buildErrorToolResult(
          'UNSUPPORTED_IN_BROWSER',
          `浏览器独立模式不支持工具：${name}`,
        );
    }
  }
}

export interface BoardEventSubscriptionOptions {
  token?: string;
  baseUrl?: string;
  debounceMs?: number;
  onStatusChange?: (connected: boolean) => void;
}

export function subscribeBoardEvents(
  onChange: () => void,
  options: BoardEventSubscriptionOptions = {},
): () => void {
  if (typeof EventSource === 'undefined') {
    return () => {};
  }

  const baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '');
  const debounceMs = options.debounceMs ?? 300;
  let disposed = false;
  let eventSource: EventSource | null = null;
  let debounceTimer: number | null = null;
  let reconnectTimer: number | null = null;
  let reconnectDelayMs = 2000;

  const scheduleDebouncedChange = (): void => {
    if (disposed) return;
    if (debounceTimer !== null) {
      window.clearTimeout(debounceTimer);
    }
    debounceTimer = window.setTimeout(() => {
      debounceTimer = null;
      if (!disposed) {
        onChange();
      }
    }, debounceMs);
  };

  const closeCurrentSource = (): void => {
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
  };

  const connectEventSource = (): void => {
    if (disposed) return;
    closeCurrentSource();

    const token =
      options.token !== undefined ? options.token.trim() : loadBrowserSessionConfig().token;
    const url = `${baseUrl}/api/v1/events${token ? `?token=${encodeURIComponent(token)}` : ''}`;

    const es = new EventSource(url);
    eventSource = es;

    es.onopen = () => {
      if (disposed) return;
      reconnectDelayMs = 2000;
      options.onStatusChange?.(true);
    };

    es.addEventListener('change', scheduleDebouncedChange);
    es.onmessage = scheduleDebouncedChange;

    es.onerror = () => {
      if (disposed) return;
      options.onStatusChange?.(false);
      closeCurrentSource();
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
      }
      const delay = reconnectDelayMs;
      reconnectDelayMs = Math.min(reconnectDelayMs * 2, 10000);
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        connectEventSource();
      }, delay);
    };
  };

  connectEventSource();

  return () => {
    disposed = true;
    if (debounceTimer !== null) {
      window.clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (reconnectTimer !== null) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    closeCurrentSource();
    options.onStatusChange?.(false);
  };
}
