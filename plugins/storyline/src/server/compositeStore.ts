import { LocalJsonBoardStore } from './store.js';
import type { IBoardStore } from './storeInterface.js';
import { RemoteHttpBoardStore, type RemoteHealthResult } from './remoteStore.js';
import {
  loadSyncConfig,
  normalizeSyncServerUrl,
  resolveEffectiveActorContext,
  saveSyncConfig,
  toPublicSyncConfig,
} from './syncConfig.js';
import type {
  ActorContext,
  AssigneeKind,
  BoardSnapshot,
  BoardSnapshotQuery,
  ContextPackMode,
  EntityType,
  FeatureRecord,
  PublicSyncServerConfig,
  RemoteConnectionStatus,
  RunRecord,
  RunStatus,
  StorageScope,
  StorylineSearchFilter,
  StorylineSearchHit,
  SyncServerConfig,
  TaskDetailResult,
  TaskRecord,
  TaskStatus,
} from './types.js';
import { normalizeSearchLimit } from './storylineQuery.js';

export interface UpdateSyncConfigInput {
  enabled?: boolean;
  serverUrl?: string;
  token?: string;
  clearToken?: boolean;
  userId?: string;
  displayName?: string;
}

export interface TestRemoteConnectionInput {
  serverUrl?: string;
  token?: string;
}

export interface PublishFeatureToRemoteResult {
  feature: FeatureRecord;
  tasks: TaskRecord[];
  runs: RunRecord[];
  deletedLocalFeatureId: string;
}

function tagFeatureScope(feature: FeatureRecord, scope: StorageScope): FeatureRecord {
  return { ...feature, scope };
}

function tagTaskScope(task: TaskRecord, scope: StorageScope): TaskRecord {
  return { ...task, scope };
}

function tagRunScope(run: RunRecord, scope: StorageScope): RunRecord {
  return { ...run, scope };
}

function tagSnapshotScope(snapshot: BoardSnapshot, scope: StorageScope): BoardSnapshot {
  return {
    features: snapshot.features.map((item) => tagFeatureScope(item, scope)),
    tasks: snapshot.tasks.map((item) => tagTaskScope(item, scope)),
    runs: snapshot.runs.map((item) => tagRunScope(item, scope)),
  };
}

function mergeScopedRecordsById<T extends { id: string; version: number; updatedAt: string }>(
  localItems: T[],
  remoteItems: T[],
): T[] {
  const byId = new Map<string, T>();
  for (const item of localItems) {
    byId.set(item.id, item);
  }
  for (const item of remoteItems) {
    const existing = byId.get(item.id);
    if (
      !existing ||
      item.version > existing.version ||
      (item.version === existing.version && item.updatedAt >= existing.updatedAt)
    ) {
      byId.set(item.id, item);
    }
  }
  return Array.from(byId.values());
}

function formatErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class CompositeBoardStore implements IBoardStore {
  private readonly dataDir: string;
  private syncConfig: SyncServerConfig;
  private actor: ActorContext;
  private localStore: LocalJsonBoardStore;
  private remoteStore: RemoteHttpBoardStore | null = null;
  private remoteStatus: RemoteConnectionStatus;

  private readonly featureScopeCache = new Map<string, StorageScope>();
  private readonly taskScopeCache = new Map<string, StorageScope>();
  private readonly runScopeCache = new Map<string, StorageScope>();

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.syncConfig = loadSyncConfig(dataDir);
    this.actor = resolveEffectiveActorContext(this.syncConfig);
    this.localStore = new LocalJsonBoardStore(this.dataDir, this.actor);
    this.remoteStatus = this.createInitialRemoteStatus(this.syncConfig);
    this.rebuildRemoteStore();
  }

  private createInitialRemoteStatus(config: SyncServerConfig): RemoteConnectionStatus {
    const configured = Boolean(config.enabled && config.serverUrl);
    return {
      configured,
      connected: false,
      serverUrl: config.serverUrl,
    };
  }

  private rebuildRemoteStore(): void {
    this.featureScopeCache.clear();
    this.taskScopeCache.clear();
    this.runScopeCache.clear();

    if (this.syncConfig.enabled && this.syncConfig.serverUrl) {
      this.remoteStore = new RemoteHttpBoardStore({
        serverUrl: this.syncConfig.serverUrl,
        token: this.syncConfig.token,
        actor: this.actor,
      });
      this.remoteStatus = {
        configured: true,
        connected: false,
        serverUrl: this.syncConfig.serverUrl,
      };
    } else {
      this.remoteStore = null;
      this.remoteStatus = {
        configured: false,
        connected: false,
        serverUrl: this.syncConfig.serverUrl,
      };
    }
  }

  private markRemoteConnected(): void {
    this.remoteStatus = {
      configured: Boolean(this.syncConfig.enabled && this.syncConfig.serverUrl),
      connected: true,
      serverUrl: this.syncConfig.serverUrl,
      lastCheckedAt: new Date().toISOString(),
    };
  }

  private markRemoteDisconnected(err: unknown): void {
    this.remoteStatus = {
      configured: Boolean(this.syncConfig.enabled && this.syncConfig.serverUrl),
      connected: false,
      serverUrl: this.syncConfig.serverUrl,
      error: formatErrorMessage(err),
      lastCheckedAt: new Date().toISOString(),
    };
  }

  private cacheSnapshotScopes(snapshot: BoardSnapshot, scope: StorageScope): void {
    for (const feature of snapshot.features) {
      this.featureScopeCache.set(feature.id, scope);
    }
    for (const task of snapshot.tasks) {
      this.taskScopeCache.set(task.id, scope);
    }
    for (const run of snapshot.runs) {
      this.runScopeCache.set(run.id, scope);
    }
  }

  private getScopeCache(entityType: EntityType): Map<string, StorageScope> {
    if (entityType === 'feature') return this.featureScopeCache;
    if (entityType === 'task') return this.taskScopeCache;
    return this.runScopeCache;
  }

  private snapshotContainsEntity(
    snapshot: BoardSnapshot,
    entityType: EntityType,
    entityId: string,
  ): boolean {
    if (entityType === 'feature') {
      return snapshot.features.some((item) => item.id === entityId);
    }
    if (entityType === 'task') {
      return snapshot.tasks.some((item) => item.id === entityId);
    }
    return snapshot.runs.some((item) => item.id === entityId);
  }

  private async resolveEntityScope(
    entityType: EntityType,
    entityId: string,
  ): Promise<StorageScope> {
    const cache = this.getScopeCache(entityType);
    const cached = cache.get(entityId);
    if (cached === 'local') {
      return 'local';
    }
    if (cached === 'remote' && this.remoteStore) {
      return 'remote';
    }

    const localSnapshot = await this.localStore.getBoardSnapshot();
    this.cacheSnapshotScopes(localSnapshot, 'local');
    if (this.snapshotContainsEntity(localSnapshot, entityType, entityId)) {
      return 'local';
    }

    if (this.remoteStore) {
      try {
        const remoteSnapshot = await this.remoteStore.getBoardSnapshot();
        this.cacheSnapshotScopes(remoteSnapshot, 'remote');
        this.markRemoteConnected();
        if (this.snapshotContainsEntity(remoteSnapshot, entityType, entityId)) {
          return 'remote';
        }
      } catch (err) {
        this.markRemoteDisconnected(err);
      }
    }

    return 'local';
  }

  private getStoreForScope(scope: StorageScope): IBoardStore {
    if (scope === 'remote') {
      if (!this.remoteStore) {
        throw new Error('Remote sync server is not enabled or configured');
      }
      return this.remoteStore;
    }
    return this.localStore;
  }

  public getActorContext(): ActorContext {
    return { ...this.actor };
  }

  public getPublicSyncConfig(): PublicSyncServerConfig {
    return toPublicSyncConfig(this.syncConfig);
  }

  public getRemoteStatus(): RemoteConnectionStatus {
    return { ...this.remoteStatus };
  }

  public updateSyncConfig(partial: UpdateSyncConfigInput): {
    syncConfig: PublicSyncServerConfig;
    remoteStatus: RemoteConnectionStatus;
    actor: ActorContext;
  } {
    const nextToken =
      partial.clearToken === true
        ? ''
        : partial.token !== undefined && partial.token.trim().length > 0
          ? partial.token.trim()
          : this.syncConfig.token;

    const nextServerUrl =
      partial.serverUrl !== undefined
        ? normalizeSyncServerUrl(partial.serverUrl)
        : this.syncConfig.serverUrl;

    const nextEnabled =
      partial.enabled !== undefined ? Boolean(partial.enabled) : this.syncConfig.enabled;

    const nextUserId =
      partial.userId !== undefined ? partial.userId.trim() || undefined : this.syncConfig.userId;

    const nextDisplayName =
      partial.displayName !== undefined
        ? partial.displayName.trim() || undefined
        : this.syncConfig.displayName;

    this.syncConfig = saveSyncConfig(this.dataDir, {
      enabled: nextEnabled,
      serverUrl: nextServerUrl,
      token: nextToken,
      ...(nextUserId ? { userId: nextUserId } : {}),
      ...(nextDisplayName ? { displayName: nextDisplayName } : {}),
    });

    this.actor = resolveEffectiveActorContext(this.syncConfig);
    this.localStore = new LocalJsonBoardStore(this.dataDir, this.actor);
    this.rebuildRemoteStore();

    return {
      syncConfig: this.getPublicSyncConfig(),
      remoteStatus: this.getRemoteStatus(),
      actor: this.getActorContext(),
    };
  }

  public async testRemoteConnection(
    override?: TestRemoteConnectionInput,
  ): Promise<RemoteHealthResult & { remoteStatus: RemoteConnectionStatus }> {
    const hasOverride =
      override !== undefined &&
      (override.serverUrl !== undefined || override.token !== undefined);

    const serverUrl =
      override?.serverUrl !== undefined
        ? normalizeSyncServerUrl(override.serverUrl)
        : this.syncConfig.serverUrl;

    const token =
      override?.token !== undefined && override.token.trim().length > 0
        ? override.token.trim()
        : this.syncConfig.token;

    if (!serverUrl) {
      const error = 'Remote sync server URL is not configured';
      if (!hasOverride) {
        this.markRemoteDisconnected(error);
      }
      return {
        ok: false,
        error,
        remoteStatus: this.getRemoteStatus(),
      };
    }

    const probeStore = hasOverride
      ? new RemoteHttpBoardStore({
          serverUrl,
          token,
          actor: this.actor,
        })
      : this.remoteStore ??
        new RemoteHttpBoardStore({
          serverUrl,
          token,
          actor: this.actor,
        });

    const result = await probeStore.testRemoteHealth();
    if (!hasOverride) {
      if (result.ok) {
        this.markRemoteConnected();
      } else {
        this.markRemoteDisconnected(result.error ?? 'Connection check failed');
      }
    }

    return {
      ...result,
      remoteStatus: this.getRemoteStatus(),
    };
  }

  public async getBoardSnapshot(query?: BoardSnapshotQuery): Promise<BoardSnapshot> {
    const scopeFilter = query?.scope ?? 'all';

    if (scopeFilter === 'local') {
      const localRaw = await this.localStore.getBoardSnapshot(query);
      const localTagged = tagSnapshotScope(localRaw, 'local');
      this.cacheSnapshotScopes(localTagged, 'local');
      return localTagged;
    }

    if (scopeFilter === 'remote') {
      if (!this.remoteStore) {
        return { features: [], tasks: [], runs: [] };
      }
      try {
        const remoteRaw = await this.remoteStore.getBoardSnapshot(query);
        const remoteTagged = tagSnapshotScope(remoteRaw, 'remote');
        this.cacheSnapshotScopes(remoteTagged, 'remote');
        this.markRemoteConnected();
        return remoteTagged;
      } catch (err) {
        this.markRemoteDisconnected(err);
        return { features: [], tasks: [], runs: [] };
      }
    }

    const localPromise = this.localStore
      .getBoardSnapshot(query)
      .then((snap) => tagSnapshotScope(snap, 'local'));

    const remotePromise: Promise<BoardSnapshot | null> = this.remoteStore
      ? this.remoteStore
          .getBoardSnapshot(query)
          .then((snap) => {
            const tagged = tagSnapshotScope(snap, 'remote');
            this.markRemoteConnected();
            return tagged;
          })
          .catch((err) => {
            this.markRemoteDisconnected(err);
            return null;
          })
      : Promise.resolve(null);

    const [localTagged, remoteTagged] = await Promise.all([localPromise, remotePromise]);
    this.cacheSnapshotScopes(localTagged, 'local');

    if (!remoteTagged) {
      return localTagged;
    }

    this.cacheSnapshotScopes(remoteTagged, 'remote');
    return {
      features: mergeScopedRecordsById(localTagged.features, remoteTagged.features),
      tasks: mergeScopedRecordsById(localTagged.tasks, remoteTagged.tasks),
      runs: mergeScopedRecordsById(localTagged.runs, remoteTagged.runs),
    };
  }

  public async createFeatureRecord(input: {
    title: string;
    project?: string;
    archived?: boolean;
    spec?: string;
    decisions?: string[];
    keyFiles?: string[];
    scope?: StorageScope;
  }): Promise<FeatureRecord> {
    const targetScope: StorageScope = input.scope ?? 'local';
    const targetStore = this.getStoreForScope(targetScope);
    try {
      const feature = await targetStore.createFeatureRecord(input);
      if (targetScope === 'remote') {
        this.markRemoteConnected();
      }
      const tagged = tagFeatureScope(feature, targetScope);
      this.featureScopeCache.set(tagged.id, targetScope);
      return tagged;
    } catch (err) {
      if (targetScope === 'remote') {
        this.markRemoteDisconnected(err);
      }
      throw err;
    }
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
    const scope = await this.resolveEntityScope('feature', input.featureId);
    const targetStore = this.getStoreForScope(scope);
    const feature = await targetStore.updateFeatureRecord(input);
    if (scope === 'remote') {
      this.markRemoteConnected();
    }
    const tagged = tagFeatureScope(feature, scope);
    this.featureScopeCache.set(tagged.id, scope);
    return tagged;
  }

  public async deleteFeatureRecord(featureId: string): Promise<{
    deleted: boolean;
    deletedFeatureId: string;
    deletedTaskIds: string[];
    deletedRunIds: string[];
  }> {
    const scope = await this.resolveEntityScope('feature', featureId);
    const targetStore = this.getStoreForScope(scope);
    const result = await targetStore.deleteFeatureRecord(featureId);
    if (scope === 'remote') {
      this.markRemoteConnected();
    }
    if (result.deleted) {
      this.featureScopeCache.delete(featureId);
      for (const taskId of result.deletedTaskIds) {
        this.taskScopeCache.delete(taskId);
      }
      for (const runId of result.deletedRunIds) {
        this.runScopeCache.delete(runId);
      }
    }
    return result;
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
    const scope = await this.resolveEntityScope('feature', input.featureId);
    const targetStore = this.getStoreForScope(scope);
    const result = await targetStore.createTaskRecord(input);
    if (scope === 'remote') {
      this.markRemoteConnected();
    }
    const taggedTask = tagTaskScope(result.task, scope);
    const taggedFeature = tagFeatureScope(result.feature, scope);
    this.taskScopeCache.set(taggedTask.id, scope);
    this.featureScopeCache.set(taggedFeature.id, scope);
    return { task: taggedTask, feature: taggedFeature };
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
    const scope = await this.resolveEntityScope('task', input.taskId);
    const targetStore = this.getStoreForScope(scope);
    const task = await targetStore.updateTaskRecord(input);
    if (scope === 'remote') {
      this.markRemoteConnected();
    }
    const tagged = tagTaskScope(task, scope);
    this.taskScopeCache.set(tagged.id, scope);
    return tagged;
  }

  public async reorderTaskRecord(input: {
    taskId: string;
    status: TaskStatus;
    beforeTaskId?: string | null;
    expectedVersion?: number;
  }): Promise<{ task: TaskRecord; reindexedTasks: TaskRecord[] }> {
    const scope = await this.resolveEntityScope('task', input.taskId);
    const targetStore = this.getStoreForScope(scope);
    const result = await targetStore.reorderTaskRecord(input);
    if (scope === 'remote') {
      this.markRemoteConnected();
    }
    const taggedTask = tagTaskScope(result.task, scope);
    const taggedReindexed = result.reindexedTasks.map((item) => tagTaskScope(item, scope));
    this.taskScopeCache.set(taggedTask.id, scope);
    for (const item of taggedReindexed) {
      this.taskScopeCache.set(item.id, scope);
    }
    return { task: taggedTask, reindexedTasks: taggedReindexed };
  }

  public async deleteTaskRecord(taskId: string): Promise<{
    deleted: boolean;
    deletedTaskId: string;
    deletedRunIds: string[];
  }> {
    const scope = await this.resolveEntityScope('task', taskId);
    const targetStore = this.getStoreForScope(scope);
    const result = await targetStore.deleteTaskRecord(taskId);
    if (scope === 'remote') {
      this.markRemoteConnected();
    }
    if (result.deleted) {
      this.taskScopeCache.delete(taskId);
      for (const runId of result.deletedRunIds) {
        this.runScopeCache.delete(runId);
      }
    }
    return result;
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
    const scope = await this.resolveEntityScope('task', input.taskId);
    const targetStore = this.getStoreForScope(scope);
    const result = await targetStore.recordIterationSummary(input);
    if (scope === 'remote') {
      this.markRemoteConnected();
    }
    const taggedTask = tagTaskScope(result.task, scope);
    const taggedFeature = tagFeatureScope(result.feature, scope);
    const taggedRuns = result.updatedRuns.map((item) => tagRunScope(item, scope));
    this.taskScopeCache.set(taggedTask.id, scope);
    this.featureScopeCache.set(taggedFeature.id, scope);
    for (const run of taggedRuns) {
      this.runScopeCache.set(run.id, scope);
    }
    return { task: taggedTask, feature: taggedFeature, updatedRuns: taggedRuns };
  }

  public async linkConversationRun(input: {
    taskId: string;
    conversationId: string;
    conversationTitle?: string;
    status?: RunStatus;
    note?: string;
  }): Promise<{ run: RunRecord; task: TaskRecord }> {
    const scope = await this.resolveEntityScope('task', input.taskId);
    const targetStore = this.getStoreForScope(scope);
    const result = await targetStore.linkConversationRun(input);
    if (scope === 'remote') {
      this.markRemoteConnected();
    }
    const taggedRun = tagRunScope(result.run, scope);
    const taggedTask = tagTaskScope(result.task, scope);
    this.runScopeCache.set(taggedRun.id, scope);
    this.taskScopeCache.set(taggedTask.id, scope);
    return { run: taggedRun, task: taggedTask };
  }

  public async updateRunRecord(input: {
    runId: string;
    status?: RunStatus;
    note?: string;
    expectedVersion?: number;
  }): Promise<RunRecord> {
    const scope = await this.resolveEntityScope('run', input.runId);
    const targetStore = this.getStoreForScope(scope);
    const run = await targetStore.updateRunRecord(input);
    if (scope === 'remote') {
      this.markRemoteConnected();
    }
    const tagged = tagRunScope(run, scope);
    this.runScopeCache.set(tagged.id, scope);
    return tagged;
  }

  public async deleteRunRecord(
    runId: string,
  ): Promise<{ deleted: boolean; deletedRunId: string }> {
    const scope = await this.resolveEntityScope('run', runId);
    const targetStore = this.getStoreForScope(scope);
    const result = await targetStore.deleteRunRecord(runId);
    if (scope === 'remote') {
      this.markRemoteConnected();
    }
    if (result.deleted) {
      this.runScopeCache.delete(runId);
    }
    return result;
  }

  public async publishFeatureToRemote(featureId: string): Promise<PublishFeatureToRemoteResult> {
    if (!this.remoteStore) {
      throw new Error('Remote sync server is not enabled or configured');
    }

    const localSnapshot = await this.localStore.getBoardSnapshot({ featureId });
    const feature = localSnapshot.features.find(
      (item) => item.id === featureId && item.deletedAt === null,
    );
    if (!feature) {
      throw new Error(`Local feature not found: ${featureId}`);
    }

    const tasks = localSnapshot.tasks.filter(
      (item) => item.featureId === featureId && item.deletedAt === null,
    );
    const runs = localSnapshot.runs.filter(
      (item) => item.featureId === featureId && item.deletedAt === null,
    );

    try {
      await this.remoteStore.importBoardBackup({ features: [feature], tasks, runs }, 'merge');
      this.markRemoteConnected();
    } catch (err) {
      this.markRemoteDisconnected(err);
      throw err;
    }

    await this.localStore.deleteFeatureRecord(featureId);

    const remoteFeature = tagFeatureScope(feature, 'remote');
    const remoteTasks = tasks.map((item) => tagTaskScope(item, 'remote'));
    const remoteRuns = runs.map((item) => tagRunScope(item, 'remote'));

    this.featureScopeCache.set(remoteFeature.id, 'remote');
    for (const task of remoteTasks) {
      this.taskScopeCache.set(task.id, 'remote');
    }
    for (const run of remoteRuns) {
      this.runScopeCache.set(run.id, 'remote');
    }

    return {
      feature: remoteFeature,
      tasks: remoteTasks,
      runs: remoteRuns,
      deletedLocalFeatureId: featureId,
    };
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
    const imported = await this.localStore.importBoardBackup(payload, mode);
    const mergedSnapshot = await this.getBoardSnapshot();
    return {
      featuresCount: imported.featuresCount,
      tasksCount: imported.tasksCount,
      runsCount: imported.runsCount,
      snapshot: mergedSnapshot,
    };
  }

  public async buildFeatureContextPack(
    featureId: string,
    focusTaskId?: string,
    maxDoneTasks = 5,
    mode: ContextPackMode = 'full',
  ): Promise<string> {
    const scope = await this.resolveEntityScope('feature', featureId);
    const targetStore = this.getStoreForScope(scope);
    const markdown = await targetStore.buildFeatureContextPack(
      featureId,
      focusTaskId,
      maxDoneTasks,
      mode,
    );
    if (scope === 'remote') {
      this.markRemoteConnected();
    }
    return markdown;
  }

  public async getTaskDetail(taskId: string): Promise<TaskDetailResult> {
    const scope = await this.resolveEntityScope('task', taskId);
    const targetStore = this.getStoreForScope(scope);
    const detail = await targetStore.getTaskDetail(taskId);
    if (scope === 'remote') {
      this.markRemoteConnected();
    }
    const taggedTask = tagTaskScope(detail.task, scope);
    const taggedFeature = tagFeatureScope(detail.feature, scope);
    const taggedRuns = detail.runs.map((run) => tagRunScope(run, scope));
    this.taskScopeCache.set(taggedTask.id, scope);
    this.featureScopeCache.set(taggedFeature.id, scope);
    for (const run of taggedRuns) {
      this.runScopeCache.set(run.id, scope);
    }
    return {
      task: taggedTask,
      feature: taggedFeature,
      runs: taggedRuns,
    };
  }

  public async searchStoryline(filter: StorylineSearchFilter): Promise<StorylineSearchHit[]> {
    const scopeFilter = filter.scope ?? 'all';
    const limit = normalizeSearchLimit(filter.limit);
    const normalizedFilter: StorylineSearchFilter = { ...filter, limit };

    if (scopeFilter === 'local') {
      const localHits = await this.localStore.searchStoryline(normalizedFilter);
      return localHits.map((hit) => ({ ...hit, scope: 'local' }));
    }

    if (scopeFilter === 'remote') {
      if (!this.remoteStore) {
        return [];
      }
      try {
        const remoteHits = await this.remoteStore.searchStoryline(normalizedFilter);
        this.markRemoteConnected();
        return remoteHits.map((hit) => ({ ...hit, scope: 'remote' }));
      } catch (err) {
        this.markRemoteDisconnected(err);
        return [];
      }
    }

    const localPromise = this.localStore
      .searchStoryline(normalizedFilter)
      .then((hits) => hits.map((hit): StorylineSearchHit => ({ ...hit, scope: 'local' })));

    const remotePromise: Promise<StorylineSearchHit[]> = this.remoteStore
      ? this.remoteStore
          .searchStoryline(normalizedFilter)
          .then((hits) => {
            this.markRemoteConnected();
            return hits.map((hit): StorylineSearchHit => ({ ...hit, scope: 'remote' }));
          })
          .catch((err) => {
            this.markRemoteDisconnected(err);
            return [];
          })
      : Promise.resolve([]);

    const [localHits, remoteHits] = await Promise.all([localPromise, remotePromise]);
    const mergedByKey = new Map<string, StorylineSearchHit>();
    for (const hit of [...localHits, ...remoteHits]) {
      const key = `${hit.entityType}:${hit.taskId ?? hit.featureId}`;
      const existing = mergedByKey.get(key);
      if (
        !existing ||
        hit.score > existing.score ||
        (hit.score === existing.score && hit.updatedAt > existing.updatedAt)
      ) {
        mergedByKey.set(key, hit);
      }
    }

    return Array.from(mergedByKey.values())
      .sort((a, b) => b.score - a.score || b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, limit);
  }
}
