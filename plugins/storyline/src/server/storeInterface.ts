import os from 'node:os';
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
  StorageScope,
  StorylineSearchFilter,
  StorylineSearchHit,
  TaskDetailResult,
  TaskRecord,
  TaskStatus,
  VersionConflictDetails,
} from './types.js';

export class VersionConflictError extends Error {
  public readonly code = 'VERSION_CONFLICT' as const;
  public readonly entityType: EntityType;
  public readonly entityId: string;
  public readonly expectedVersion: number;
  public readonly actualVersion: number;

  constructor(
    entityType: EntityType,
    entityId: string,
    expectedVersion: number,
    actualVersion: number,
  ) {
    super(
      `Version conflict on ${entityType} ${entityId}: expected version ${expectedVersion}, actual version ${actualVersion}`,
    );
    this.name = 'VersionConflictError';
    this.entityType = entityType;
    this.entityId = entityId;
    this.expectedVersion = expectedVersion;
    this.actualVersion = actualVersion;
  }

  public toDetails(): VersionConflictDetails {
    return {
      code: this.code,
      entityType: this.entityType,
      entityId: this.entityId,
      expectedVersion: this.expectedVersion,
      actualVersion: this.actualVersion,
    };
  }
}

function resolveOsUsername(): string {
  try {
    const username = os.userInfo().username?.trim();
    if (username) return username;
  } catch {
    // Fallback to environment variables when os.userInfo() is unavailable.
  }
  return (process.env.USER ?? process.env.USERNAME ?? '').trim();
}

function resolveOsHostname(): string {
  try {
    return os.hostname().trim();
  } catch {
    return '';
  }
}

export function resolveLocalActorContext(): ActorContext {
  const userId = process.env.STORYLINE_USER_ID?.trim() || resolveOsUsername() || 'local';
  const displayName = process.env.STORYLINE_USER_NAME?.trim() || userId;
  const machineId =
    process.env.STORYLINE_MACHINE_ID?.trim() || resolveOsHostname() || 'local-machine';

  return { userId, displayName, machineId };
}

export interface IBoardStore {
  getActorContext(): ActorContext;

  getBoardSnapshot(query?: BoardSnapshotQuery): Promise<BoardSnapshot>;

  createFeatureRecord(input: {
    title: string;
    project?: string;
    archived?: boolean;
    spec?: string;
    decisions?: string[];
    keyFiles?: string[];
    scope?: StorageScope;
  }): Promise<FeatureRecord>;

  updateFeatureRecord(input: {
    featureId: string;
    title?: string;
    project?: string;
    archived?: boolean;
    spec?: string;
    decisions?: string[];
    keyFiles?: string[];
    expectedVersion?: number;
  }): Promise<FeatureRecord>;

  deleteFeatureRecord(featureId: string): Promise<{
    deleted: boolean;
    deletedFeatureId: string;
    deletedTaskIds: string[];
    deletedRunIds: string[];
  }>;

  createTaskRecord(input: {
    featureId: string;
    title: string;
    description?: string;
    status?: TaskStatus;
    assignee?: AssigneeKind;
    owner?: string;
    release?: string;
  }): Promise<{ task: TaskRecord; feature: FeatureRecord }>;

  updateTaskRecord(input: {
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
  }): Promise<TaskRecord>;

  reorderTaskRecord(input: {
    taskId: string;
    status: TaskStatus;
    beforeTaskId?: string | null;
    expectedVersion?: number;
  }): Promise<{ task: TaskRecord; reindexedTasks: TaskRecord[] }>;

  deleteTaskRecord(taskId: string): Promise<{
    deleted: boolean;
    deletedTaskId: string;
    deletedRunIds: string[];
  }>;

  recordIterationSummary(input: {
    taskId: string;
    summary: string;
    commitHash?: string;
    newDecisions?: string[];
    newKeyFiles?: string[];
    nextStatus?: TaskStatus;
    expectedVersion?: number;
  }): Promise<{ task: TaskRecord; feature: FeatureRecord; updatedRuns: RunRecord[] }>;

  linkConversationRun(input: {
    taskId: string;
    conversationId: string;
    conversationTitle?: string;
    status?: RunStatus;
    note?: string;
  }): Promise<{ run: RunRecord; task: TaskRecord }>;

  updateRunRecord(input: {
    runId: string;
    status?: RunStatus;
    note?: string;
    expectedVersion?: number;
  }): Promise<RunRecord>;

  deleteRunRecord(runId: string): Promise<{ deleted: boolean; deletedRunId: string }>;

  exportBoardBackup(): Promise<{
    version: number;
    exportedAt: string;
    features: FeatureRecord[];
    tasks: TaskRecord[];
    runs: RunRecord[];
  }>;

  importBoardBackup(
    payload: unknown,
    mode?: 'merge' | 'replace',
  ): Promise<{
    featuresCount: number;
    tasksCount: number;
    runsCount: number;
    snapshot: BoardSnapshot;
  }>;

  buildFeatureContextPack(
    featureId: string,
    focusTaskId?: string,
    maxDoneTasks?: number,
    mode?: ContextPackMode,
  ): Promise<string>;

  getTaskDetail(taskId: string): Promise<TaskDetailResult>;

  searchStoryline(filter: StorylineSearchFilter): Promise<StorylineSearchHit[]>;
}
