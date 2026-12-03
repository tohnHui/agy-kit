import type {
  ActorContext,
  AssigneeKind,
  BoardSnapshot,
  BoardSnapshotQuery,
  ContextPackMode,
  EntityType,
  FeatureRecord,
  RunRecord,
  RunStatus,
  StorylineSearchFilter,
  StorylineSearchHit,
  TaskDetailResult,
  TaskRecord,
  TaskStatus,
} from './types.js';
import { type IBoardStore, VersionConflictError } from './storeInterface.js';
import { normalizeSyncServerUrl } from './syncConfig.js';
import { normalizeSearchLimit } from './storylineQuery.js';

const DEFAULT_REQUEST_TIMEOUT_MS = 5_000;

interface RemoteErrorPayload {
  error?: {
    code?: string;
    message?: string;
    entityType?: EntityType;
    entityId?: string;
    expectedVersion?: number;
    actualVersion?: number;
  };
}

interface RemoteHealthResponse {
  ok?: boolean;
  service?: string;
  version?: string;
  authRequired?: boolean;
  serverTime?: string;
}

interface RemoteImportResponse {
  featuresCount: number;
  tasksCount: number;
  runsCount: number;
  features: FeatureRecord[];
  tasks: TaskRecord[];
  runs: RunRecord[];
}

export interface RemoteHealthResult {
  ok: boolean;
  error?: string;
  authRequired?: boolean;
  serverTime?: string;
}

export interface RemoteHttpBoardStoreOptions {
  serverUrl: string;
  token?: string;
  actor: ActorContext;
  timeoutMs?: number;
}

function tagRemoteFeature(feature: FeatureRecord): FeatureRecord {
  return { ...feature, scope: 'remote' };
}

function tagRemoteTask(task: TaskRecord): TaskRecord {
  return { ...task, scope: 'remote' };
}

function tagRemoteRun(run: RunRecord): RunRecord {
  return { ...run, scope: 'remote' };
}

function tagRemoteSnapshot(snapshot: BoardSnapshot): BoardSnapshot {
  return {
    features: (Array.isArray(snapshot.features) ? snapshot.features : []).map(tagRemoteFeature),
    tasks: (Array.isArray(snapshot.tasks) ? snapshot.tasks : []).map(tagRemoteTask),
    runs: (Array.isArray(snapshot.runs) ? snapshot.runs : []).map(tagRemoteRun),
  };
}

function isEntityTypeValue(value: unknown): value is EntityType {
  return value === 'feature' || value === 'task' || value === 'run';
}

export class RemoteHttpBoardStore implements IBoardStore {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly actor: ActorContext;
  private readonly timeoutMs: number;

  constructor(options: RemoteHttpBoardStoreOptions) {
    this.baseUrl = normalizeSyncServerUrl(options.serverUrl);
    this.token = (options.token ?? '').trim();
    this.actor = { ...options.actor };
    this.timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  public getActorContext(): ActorContext {
    return { ...this.actor };
  }

  public getServerUrl(): string {
    return this.baseUrl;
  }

  private buildRequestHeaders(hasJsonBody: boolean): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'X-Storyline-User-Id': encodeURIComponent(this.actor.userId),
      'X-Storyline-User-Name': encodeURIComponent(this.actor.displayName),
      'X-Storyline-Machine-Id': encodeURIComponent(this.actor.machineId),
    };
    if (hasJsonBody) {
      headers['Content-Type'] = 'application/json';
    }
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    return headers;
  }

  private async requestJson<T>(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    apiPath: string,
    body?: unknown,
  ): Promise<T> {
    if (!this.baseUrl) {
      throw new Error('Remote sync server URL is not configured');
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const hasBody = body !== undefined;

    try {
      const response = await fetch(`${this.baseUrl}${apiPath}`, {
        method,
        headers: this.buildRequestHeaders(hasBody),
        body: hasBody ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });

      const rawText = await response.text();
      let parsed: unknown = null;
      if (rawText.trim().length > 0) {
        try {
          parsed = JSON.parse(rawText);
        } catch {
          parsed = null;
        }
      }

      if (!response.ok) {
        const errorPayload = (parsed ?? {}) as RemoteErrorPayload;
        const errInfo = errorPayload.error;

        if (
          response.status === 409 &&
          errInfo?.code === 'VERSION_CONFLICT' &&
          isEntityTypeValue(errInfo.entityType) &&
          typeof errInfo.entityId === 'string' &&
          typeof errInfo.expectedVersion === 'number' &&
          typeof errInfo.actualVersion === 'number'
        ) {
          throw new VersionConflictError(
            errInfo.entityType,
            errInfo.entityId,
            errInfo.expectedVersion,
            errInfo.actualVersion,
          );
        }

        const detail =
          errInfo?.message ||
          (rawText.trim().length > 0 ? rawText.trim().slice(0, 200) : response.statusText);
        throw new Error(`Remote sync server HTTP ${response.status}: ${detail}`);
      }

      return parsed as T;
    } catch (err) {
      if (err instanceof VersionConflictError) {
        throw err;
      }
      if (err instanceof Error && err.name === 'AbortError') {
        throw new Error(`Remote sync server request timed out after ${this.timeoutMs}ms`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  public async testRemoteHealth(): Promise<RemoteHealthResult> {
    if (!this.baseUrl) {
      return { ok: false, error: 'Sync server URL is empty' };
    }

    try {
      const health = await this.requestJson<RemoteHealthResponse>('GET', '/api/v1/health');
      if (!health || health.ok !== true) {
        return {
          ok: false,
          error: 'Sync server health check did not return ok=true',
        };
      }

      const authRequired = Boolean(health.authRequired);
      if (authRequired) {
        try {
          await this.requestJson<BoardSnapshot>(
            'GET',
            '/api/v1/snapshot?featureId=__ping__',
          );
        } catch (authErr) {
          return {
            ok: false,
            authRequired: true,
            serverTime: health.serverTime,
            error:
              authErr instanceof Error
                ? authErr.message
                : 'Authentication validation failed',
          };
        }
      }

      return {
        ok: true,
        authRequired,
        serverTime: health.serverTime,
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  public async getBoardSnapshot(query?: BoardSnapshotQuery): Promise<BoardSnapshot> {
    const params = new URLSearchParams();
    if (query?.project?.trim()) params.set('project', query.project.trim());
    if (query?.featureId?.trim()) params.set('featureId', query.featureId.trim());
    if (query?.updatedSince?.trim()) params.set('updatedSince', query.updatedSince.trim());
    if (query?.includeDeleted === true) params.set('includeDeleted', 'true');

    const qs = params.toString();
    const endpoint = qs ? `/api/v1/snapshot?${qs}` : '/api/v1/snapshot';
    const raw = await this.requestJson<BoardSnapshot>('GET', endpoint);
    return tagRemoteSnapshot(raw);
  }

  public async createFeatureRecord(input: {
    title: string;
    project?: string;
    archived?: boolean;
    spec?: string;
    decisions?: string[];
    keyFiles?: string[];
  }): Promise<FeatureRecord> {
    const { feature } = await this.requestJson<{ feature: FeatureRecord }>(
      'POST',
      '/api/v1/features',
      {
        title: input.title,
        project: input.project,
        archived: input.archived,
        spec: input.spec,
        decisions: input.decisions,
        keyFiles: input.keyFiles,
      },
    );
    return tagRemoteFeature(feature);
  }

  public async updateFeatureRecord(input: {
    featureId: string;
    title?: string;
    project?: string;
    archived?: boolean;
    spec?: string;
    decisions?: string[];
    keyFiles?: string[];
    expectedVersion?: number;
  }): Promise<FeatureRecord> {
    const { featureId, ...payload } = input;
    const { feature } = await this.requestJson<{ feature: FeatureRecord }>(
      'PATCH',
      `/api/v1/features/${encodeURIComponent(featureId)}`,
      payload,
    );
    return tagRemoteFeature(feature);
  }

  public async deleteFeatureRecord(featureId: string): Promise<{
    deleted: boolean;
    deletedFeatureId: string;
    deletedTaskIds: string[];
    deletedRunIds: string[];
  }> {
    return this.requestJson<{
      deleted: boolean;
      deletedFeatureId: string;
      deletedTaskIds: string[];
      deletedRunIds: string[];
    }>('DELETE', `/api/v1/features/${encodeURIComponent(featureId)}`);
  }

  public async createTaskRecord(input: {
    featureId: string;
    title: string;
    description?: string;
    status?: TaskStatus;
    assignee?: AssigneeKind;
    owner?: string;
    release?: string;
  }): Promise<{ task: TaskRecord; feature: FeatureRecord }> {
    const result = await this.requestJson<{ task: TaskRecord; feature: FeatureRecord }>(
      'POST',
      '/api/v1/tasks',
      input,
    );
    return {
      task: tagRemoteTask(result.task),
      feature: tagRemoteFeature(result.feature),
    };
  }

  public async updateTaskRecord(input: {
    taskId: string;
    title?: string;
    description?: string;
    status?: TaskStatus;
    assignee?: AssigneeKind;
    owner?: string;
    release?: string;
    summary?: string;
    commitHash?: string;
    expectedVersion?: number;
  }): Promise<TaskRecord> {
    const { taskId, ...payload } = input;
    const { task } = await this.requestJson<{ task: TaskRecord }>(
      'PATCH',
      `/api/v1/tasks/${encodeURIComponent(taskId)}`,
      payload,
    );
    return tagRemoteTask(task);
  }

  public async reorderTaskRecord(input: {
    taskId: string;
    status: TaskStatus;
    beforeTaskId?: string | null;
    expectedVersion?: number;
  }): Promise<{ task: TaskRecord; reindexedTasks: TaskRecord[] }> {
    const { taskId, ...payload } = input;
    const result = await this.requestJson<{ task: TaskRecord; reindexedTasks: TaskRecord[] }>(
      'POST',
      `/api/v1/tasks/${encodeURIComponent(taskId)}/reorder`,
      payload,
    );
    return {
      task: tagRemoteTask(result.task),
      reindexedTasks: (Array.isArray(result.reindexedTasks) ? result.reindexedTasks : []).map(
        tagRemoteTask,
      ),
    };
  }

  public async deleteTaskRecord(taskId: string): Promise<{
    deleted: boolean;
    deletedTaskId: string;
    deletedRunIds: string[];
  }> {
    return this.requestJson<{
      deleted: boolean;
      deletedTaskId: string;
      deletedRunIds: string[];
    }>('DELETE', `/api/v1/tasks/${encodeURIComponent(taskId)}`);
  }

  public async recordIterationSummary(input: {
    taskId: string;
    summary: string;
    commitHash?: string;
    newDecisions?: string[];
    newKeyFiles?: string[];
    nextStatus?: TaskStatus;
    expectedVersion?: number;
  }): Promise<{ task: TaskRecord; feature: FeatureRecord; updatedRuns: RunRecord[] }> {
    const { taskId, ...payload } = input;
    const result = await this.requestJson<{
      task: TaskRecord;
      feature: FeatureRecord;
      updatedRuns: RunRecord[];
    }>('POST', `/api/v1/tasks/${encodeURIComponent(taskId)}/summary`, payload);
    return {
      task: tagRemoteTask(result.task),
      feature: tagRemoteFeature(result.feature),
      updatedRuns: (Array.isArray(result.updatedRuns) ? result.updatedRuns : []).map(
        tagRemoteRun,
      ),
    };
  }

  public async linkConversationRun(input: {
    taskId: string;
    conversationId: string;
    conversationTitle?: string;
    status?: RunStatus;
    note?: string;
  }): Promise<{ run: RunRecord; task: TaskRecord }> {
    const result = await this.requestJson<{ run: RunRecord; task: TaskRecord }>(
      'POST',
      '/api/v1/runs',
      input,
    );
    return {
      run: tagRemoteRun(result.run),
      task: tagRemoteTask(result.task),
    };
  }

  public async updateRunRecord(input: {
    runId: string;
    status?: RunStatus;
    note?: string;
    expectedVersion?: number;
  }): Promise<RunRecord> {
    const { runId, ...payload } = input;
    const { run } = await this.requestJson<{ run: RunRecord }>(
      'PATCH',
      `/api/v1/runs/${encodeURIComponent(runId)}`,
      payload,
    );
    return tagRemoteRun(run);
  }

  public async deleteRunRecord(
    runId: string,
  ): Promise<{ deleted: boolean; deletedRunId: string }> {
    return this.requestJson<{ deleted: boolean; deletedRunId: string }>(
      'DELETE',
      `/api/v1/runs/${encodeURIComponent(runId)}`,
    );
  }

  public async exportBoardBackup(): Promise<{
    version: number;
    exportedAt: string;
    features: FeatureRecord[];
    tasks: TaskRecord[];
    runs: RunRecord[];
  }> {
    const snapshot = await this.getBoardSnapshot();
    return {
      version: 1,
      exportedAt: new Date().toISOString(),
      ...snapshot,
    };
  }

  public async importBoardBackup(
    payload: unknown,
    mode: 'merge' | 'replace' = 'merge',
  ): Promise<{
    featuresCount: number;
    tasksCount: number;
    runsCount: number;
    snapshot: BoardSnapshot;
  }> {
    const result = await this.requestJson<RemoteImportResponse>('POST', '/api/v1/import', {
      mode,
      payload,
    });
    return {
      featuresCount: result.featuresCount,
      tasksCount: result.tasksCount,
      runsCount: result.runsCount,
      snapshot: tagRemoteSnapshot({
        features: result.features,
        tasks: result.tasks,
        runs: result.runs,
      }),
    };
  }

  public async buildFeatureContextPack(
    featureId: string,
    focusTaskId?: string,
    maxDoneTasks = 5,
    mode: ContextPackMode = 'full',
  ): Promise<string> {
    const params = new URLSearchParams();
    if (focusTaskId?.trim()) params.set('focusTaskId', focusTaskId.trim());
    params.set('maxDoneTasks', String(maxDoneTasks));
    params.set('mode', mode);
    const { markdown } = await this.requestJson<{ featureId: string; markdown: string }>(
      'GET',
      `/api/v1/features/${encodeURIComponent(featureId)}/context-pack?${params.toString()}`,
    );
    return markdown;
  }

  public async getTaskDetail(taskId: string): Promise<TaskDetailResult> {
    const result = await this.requestJson<TaskDetailResult>(
      'GET',
      `/api/v1/tasks/${encodeURIComponent(taskId)}`,
    );
    return {
      task: tagRemoteTask(result.task),
      feature: tagRemoteFeature(result.feature),
      runs: (Array.isArray(result.runs) ? result.runs : []).map(tagRemoteRun),
    };
  }

  public async searchStoryline(filter: StorylineSearchFilter): Promise<StorylineSearchHit[]> {
    const params = new URLSearchParams();
    params.set('q', filter.query.trim());
    if (filter.project?.trim()) params.set('project', filter.project.trim());
    if (filter.release?.trim()) params.set('release', filter.release.trim());
    params.set('limit', String(normalizeSearchLimit(filter.limit)));
    const result = await this.requestJson<{ query: string; hits: StorylineSearchHit[] }>(
      'GET',
      `/api/v1/search?${params.toString()}`,
    );
    return (Array.isArray(result.hits) ? result.hits : []).map((hit) => ({
      ...hit,
      scope: 'remote',
    }));
  }
}
