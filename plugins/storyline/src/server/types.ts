export const TASK_STATUSES = [
  'backlog',
  'todo',
  'in_progress',
  'in_review',
  'done',
  'blocked',
] as const;

export type TaskStatus = (typeof TASK_STATUSES)[number];

export const ASSIGNEE_KINDS = ['agy', 'codex', 'claude', 'human'] as const;

export type AssigneeKind = (typeof ASSIGNEE_KINDS)[number];

export const RUN_STATUSES = ['queued', 'running', 'completed', 'failed'] as const;

export type RunStatus = (typeof RUN_STATUSES)[number];

export const STORAGE_SCOPES = ['local', 'remote'] as const;

export type StorageScope = (typeof STORAGE_SCOPES)[number];

export interface SyncServerConfig {
  enabled: boolean;
  serverUrl: string;
  token: string;
  userId?: string;
  displayName?: string;
}

export interface PublicSyncServerConfig {
  enabled: boolean;
  serverUrl: string;
  hasToken: boolean;
  userId?: string;
  displayName?: string;
}

export interface RemoteConnectionStatus {
  configured: boolean;
  connected: boolean;
  serverUrl: string;
  error?: string;
  lastCheckedAt?: string;
}

export interface ActorContext {
  userId: string;
  displayName: string;
  machineId: string;
}

export type EntityType = 'feature' | 'task' | 'run';

export interface VersionConflictDetails {
  code: 'VERSION_CONFLICT';
  entityType: EntityType;
  entityId: string;
  expectedVersion: number;
  actualVersion: number;
}

export interface BoardSnapshotQuery {
  project?: string;
  featureId?: string;
  updatedSince?: string;
  includeDeleted?: boolean;
  scope?: 'all' | StorageScope;
}

export type BoardQueryFilter = BoardSnapshotQuery;

export interface FeatureRecord {
  id: string;
  title: string;
  project: string;
  archived: boolean;
  spec: string;
  decisions: string[];
  keyFiles: string[];
  version: number;
  deletedAt: string | null;
  createdBy: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
  scope?: StorageScope;
}

export interface TaskRecord {
  id: string;
  featureId: string;
  title: string;
  description: string;
  status: TaskStatus;
  assignee: AssigneeKind;
  owner: string;
  release: string;
  order: number;
  summary: string;
  commitHash: string;
  version: number;
  deletedAt: string | null;
  createdBy: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
  scope?: StorageScope;
}

export interface RunRecord {
  id: string;
  taskId: string;
  featureId: string;
  conversationId: string;
  conversationTitle?: string;
  status: RunStatus;
  note: string;
  ownerId: string;
  machineId: string;
  version: number;
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
  scope?: StorageScope;
}

export interface BoardSnapshot {
  features: FeatureRecord[];
  tasks: TaskRecord[];
  runs: RunRecord[];
}

export type ContextPackMode = 'full' | 'index';

export interface StorylineSearchHit {
  entityType: 'feature' | 'task';
  scope?: StorageScope;
  featureId: string;
  featureTitle: string;
  project: string;
  taskId?: string;
  taskTitle?: string;
  release?: string;
  status?: TaskStatus;
  commitHash?: string;
  snippet: string;
  score: number;
  updatedAt: string;
}

export interface StorylineSearchFilter {
  query: string;
  project?: string;
  release?: string;
  scope?: 'all' | StorageScope;
  limit?: number;
}

export interface TaskDetailResult {
  task: TaskRecord;
  feature: FeatureRecord;
  runs: RunRecord[];
}
