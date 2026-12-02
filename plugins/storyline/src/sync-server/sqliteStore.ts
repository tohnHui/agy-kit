import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  ActorContext,
  AssigneeKind,
  BoardSnapshot,
  BoardSnapshotQuery,
  EntityType,
  FeatureRecord,
  RunRecord,
  RunStatus,
  TaskRecord,
  TaskStatus,
} from '../server/types.js';
import { ASSIGNEE_KINDS, RUN_STATUSES, TASK_STATUSES } from '../server/types.js';
import {
  type IBoardStore,
  resolveLocalActorContext,
  VersionConflictError,
} from '../server/storeInterface.js';

const ORDER_STEP = 1024;
const MIN_ORDER_GAP = 0.0001;

interface FeatureRow {
  id: string;
  title: string;
  project: string;
  archived: number;
  spec: string;
  decisions: string;
  keyFiles: string;
  version: number;
  deletedAt: string | null;
  createdBy: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
}

interface TaskRow {
  id: string;
  featureId: string;
  title: string;
  description: string;
  status: string;
  assignee: string;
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
}

interface RunRow {
  id: string;
  taskId: string;
  featureId: string;
  conversationId: string;
  conversationTitle: string | null;
  status: string;
  note: string;
  ownerId: string;
  machineId: string;
  version: number;
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export class EntityNotFoundError extends Error {
  public readonly entityType: EntityType;
  public readonly entityId: string;

  constructor(entityType: EntityType, entityId: string) {
    const label =
      entityType === 'feature' ? 'Feature' : entityType === 'task' ? 'Task' : 'Run';
    super(`${label} not found: ${entityId}`);
    this.name = 'EntityNotFoundError';
    this.entityType = entityType;
    this.entityId = entityId;
  }
}

function createEntityId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}

function normalizeRecordVersion(raw: unknown): number {
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 ? raw : 1;
}

function normalizeDeletedAt(raw: unknown): string | null {
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null;
}

function normalizeOptionalActorField(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim() : '';
}

function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

function assertExpectedVersion(
  entityType: EntityType,
  entityId: string,
  actualVersion: number,
  expectedVersion?: number,
): void {
  if (expectedVersion !== undefined && actualVersion !== expectedVersion) {
    throw new VersionConflictError(entityType, entityId, expectedVersion, actualVersion);
  }
}

function shouldReplaceMergedRecord(
  existing: { version: number; updatedAt: string },
  incoming: { version: number; updatedAt: string },
): boolean {
  if (incoming.version !== existing.version) {
    return incoming.version > existing.version;
  }
  return incoming.updatedAt >= existing.updatedAt;
}

function normalizeSnapshotData(raw: Partial<BoardSnapshot>): BoardSnapshot {
  const now = new Date().toISOString();
  const features: FeatureRecord[] = (Array.isArray(raw.features) ? raw.features : [])
    .filter((item): item is FeatureRecord => Boolean(item && typeof item.id === 'string'))
    .map((item) => ({
      id: item.id,
      title: typeof item.title === 'string' ? item.title : '未命名故事线',
      project: typeof item.project === 'string' ? item.project.trim() : '',
      archived: Boolean(item.archived),
      spec: typeof item.spec === 'string' ? item.spec : '',
      decisions: Array.isArray(item.decisions)
        ? item.decisions.filter((d): d is string => typeof d === 'string')
        : [],
      keyFiles: Array.isArray(item.keyFiles)
        ? item.keyFiles.filter((f): f is string => typeof f === 'string')
        : [],
      version: normalizeRecordVersion(item.version),
      deletedAt: normalizeDeletedAt(item.deletedAt),
      createdBy: normalizeOptionalActorField(item.createdBy),
      updatedBy: normalizeOptionalActorField(item.updatedBy),
      createdAt: typeof item.createdAt === 'string' ? item.createdAt : now,
      updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : now,
    }));

  const taskStatusSet = new Set<string>(TASK_STATUSES);
  const assigneeSet = new Set<string>(ASSIGNEE_KINDS);
  const runStatusSet = new Set<string>(RUN_STATUSES);

  const tasks: TaskRecord[] = (Array.isArray(raw.tasks) ? raw.tasks : [])
    .filter(
      (item): item is TaskRecord =>
        Boolean(item && typeof item.id === 'string' && typeof item.featureId === 'string'),
    )
    .map((item, idx) => ({
      id: item.id,
      featureId: item.featureId,
      title: typeof item.title === 'string' ? item.title : '未命名任务',
      description: typeof item.description === 'string' ? item.description : '',
      status: taskStatusSet.has(item.status) ? item.status : 'todo',
      assignee: assigneeSet.has(item.assignee) ? item.assignee : 'agy',
      owner: normalizeOptionalActorField(item.owner),
      release: normalizeOptionalActorField(item.release),
      order:
        typeof item.order === 'number' && Number.isFinite(item.order)
          ? item.order
          : (idx + 1) * ORDER_STEP,
      summary: typeof item.summary === 'string' ? item.summary : '',
      commitHash: typeof item.commitHash === 'string' ? item.commitHash : '',
      version: normalizeRecordVersion(item.version),
      deletedAt: normalizeDeletedAt(item.deletedAt),
      createdBy: normalizeOptionalActorField(item.createdBy),
      updatedBy: normalizeOptionalActorField(item.updatedBy),
      createdAt: typeof item.createdAt === 'string' ? item.createdAt : now,
      updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : now,
    }));

  const runs: RunRecord[] = (Array.isArray(raw.runs) ? raw.runs : [])
    .filter(
      (item): item is RunRecord =>
        Boolean(
          item &&
            typeof item.id === 'string' &&
            typeof item.taskId === 'string' &&
            typeof item.conversationId === 'string',
        ),
    )
    .map((item) => ({
      id: item.id,
      taskId: item.taskId,
      featureId: typeof item.featureId === 'string' ? item.featureId : '',
      conversationId: item.conversationId,
      ...(typeof item.conversationTitle === 'string' && item.conversationTitle.trim()
        ? { conversationTitle: item.conversationTitle.trim() }
        : {}),
      status: runStatusSet.has(item.status) ? item.status : 'running',
      note: typeof item.note === 'string' ? item.note : '',
      ownerId: normalizeOptionalActorField(item.ownerId),
      machineId: normalizeOptionalActorField(item.machineId),
      version: normalizeRecordVersion(item.version),
      deletedAt: normalizeDeletedAt(item.deletedAt),
      createdAt: typeof item.createdAt === 'string' ? item.createdAt : now,
      updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : now,
    }));

  return { features, tasks, runs };
}

function mapRowToFeatureRecord(row: FeatureRow): FeatureRecord {
  return {
    id: row.id,
    title: row.title,
    project: row.project,
    archived: row.archived !== 0,
    spec: row.spec,
    decisions: parseJsonStringArray(row.decisions),
    keyFiles: parseJsonStringArray(row.keyFiles),
    version: row.version,
    deletedAt: row.deletedAt ?? null,
    createdBy: row.createdBy,
    updatedBy: row.updatedBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapRowToTaskRecord(row: TaskRow): TaskRecord {
  return {
    id: row.id,
    featureId: row.featureId,
    title: row.title,
    description: row.description,
    status: row.status as TaskStatus,
    assignee: row.assignee as AssigneeKind,
    owner: row.owner,
    release: typeof row.release === 'string' ? row.release : '',
    order: row.order,
    summary: row.summary,
    commitHash: row.commitHash,
    version: row.version,
    deletedAt: row.deletedAt ?? null,
    createdBy: row.createdBy,
    updatedBy: row.updatedBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapRowToRunRecord(row: RunRow): RunRecord {
  const cleanTitle = row.conversationTitle?.trim();
  return {
    id: row.id,
    taskId: row.taskId,
    featureId: row.featureId,
    conversationId: row.conversationId,
    ...(cleanTitle ? { conversationTitle: cleanTitle } : {}),
    status: row.status as RunStatus,
    note: row.note,
    ownerId: row.ownerId,
    machineId: row.machineId,
    version: row.version,
    deletedAt: row.deletedAt ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function initializeSqliteSchema(db: DatabaseSync): void {
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA synchronous = NORMAL;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS features (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      project TEXT NOT NULL DEFAULT '',
      archived INTEGER NOT NULL DEFAULT 0,
      spec TEXT NOT NULL DEFAULT '',
      decisions TEXT NOT NULL DEFAULT '[]',
      keyFiles TEXT NOT NULL DEFAULT '[]',
      version INTEGER NOT NULL DEFAULT 1,
      deletedAt TEXT,
      createdBy TEXT NOT NULL DEFAULT '',
      updatedBy TEXT NOT NULL DEFAULT '',
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      featureId TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'todo',
      assignee TEXT NOT NULL DEFAULT 'agy',
      owner TEXT NOT NULL DEFAULT '',
      release TEXT NOT NULL DEFAULT '',
      "order" REAL NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      commitHash TEXT NOT NULL DEFAULT '',
      version INTEGER NOT NULL DEFAULT 1,
      deletedAt TEXT,
      createdBy TEXT NOT NULL DEFAULT '',
      updatedBy TEXT NOT NULL DEFAULT '',
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY,
      taskId TEXT NOT NULL,
      featureId TEXT NOT NULL,
      conversationId TEXT NOT NULL,
      conversationTitle TEXT,
      status TEXT NOT NULL DEFAULT 'running',
      note TEXT NOT NULL DEFAULT '',
      ownerId TEXT NOT NULL DEFAULT '',
      machineId TEXT NOT NULL DEFAULT '',
      version INTEGER NOT NULL DEFAULT 1,
      deletedAt TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_features_project ON features(project);
    CREATE INDEX IF NOT EXISTS idx_features_updatedAt ON features(updatedAt);
    CREATE INDEX IF NOT EXISTS idx_features_deletedAt ON features(deletedAt);

    CREATE INDEX IF NOT EXISTS idx_tasks_featureId ON tasks(featureId);
    CREATE INDEX IF NOT EXISTS idx_tasks_updatedAt ON tasks(updatedAt);
    CREATE INDEX IF NOT EXISTS idx_tasks_deletedAt ON tasks(deletedAt);

    CREATE INDEX IF NOT EXISTS idx_runs_featureId ON runs(featureId);
    CREATE INDEX IF NOT EXISTS idx_runs_taskId ON runs(taskId);
    CREATE INDEX IF NOT EXISTS idx_runs_updatedAt ON runs(updatedAt);
    CREATE INDEX IF NOT EXISTS idx_runs_deletedAt ON runs(deletedAt);
  `);

  // Safe schema migration for existing SQLite databases created before `tasks.release` existed.
  const taskColumns = db.prepare('PRAGMA table_info(tasks)').all() as unknown as Array<{
    name: string;
  }>;
  if (!taskColumns.some((col) => col.name === 'release')) {
    db.exec("ALTER TABLE tasks ADD COLUMN release TEXT NOT NULL DEFAULT ''");
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_release ON tasks(release);');
}

export class SqliteBoardStore implements IBoardStore {
  private readonly db: DatabaseSync;
  private readonly ownsDatabase: boolean;
  private readonly actor: ActorContext;
  private closed = false;

  constructor(
    dataDirOrDb: string | DatabaseSync,
    actor: ActorContext = resolveLocalActorContext(),
  ) {
    if (typeof dataDirOrDb === 'string') {
      fs.mkdirSync(dataDirOrDb, { recursive: true });
      const dbPath = path.join(dataDirOrDb, 'storyline-sync.sqlite');
      this.db = new DatabaseSync(dbPath);
      this.ownsDatabase = true;
      initializeSqliteSchema(this.db);
    } else {
      this.db = dataDirOrDb;
      this.ownsDatabase = false;
    }
    this.actor = { ...actor };
  }

  public withActorContext(actor: ActorContext): SqliteBoardStore {
    return new SqliteBoardStore(this.db, actor);
  }

  public getActorContext(): ActorContext {
    return { ...this.actor };
  }

  public closeDatabase(): void {
    if (this.ownsDatabase && !this.closed) {
      this.closed = true;
      this.db.close();
    }
  }

  private runInTransaction<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure when transaction is already closed.
      }
      throw err;
    }
  }

  private selectActiveFeatureRow(featureId: string): FeatureRow | undefined {
    return this.db
      .prepare('SELECT * FROM features WHERE id = ? AND deletedAt IS NULL')
      .get(featureId) as FeatureRow | undefined;
  }

  private selectActiveTaskRow(taskId: string): TaskRow | undefined {
    return this.db
      .prepare('SELECT * FROM tasks WHERE id = ? AND deletedAt IS NULL')
      .get(taskId) as TaskRow | undefined;
  }

  private selectActiveRunRow(runId: string): RunRow | undefined {
    return this.db
      .prepare('SELECT * FROM runs WHERE id = ? AND deletedAt IS NULL')
      .get(runId) as RunRow | undefined;
  }

  private computeTopColumnOrder(featureId: string, status: TaskStatus): number {
    const row = this.db
      .prepare(
        'SELECT MIN("order") AS minOrder FROM tasks WHERE featureId = ? AND status = ? AND deletedAt IS NULL',
      )
      .get(featureId, status) as { minOrder: number | null } | undefined;
    if (row?.minOrder === null || row?.minOrder === undefined) {
      return ORDER_STEP;
    }
    return row.minOrder - ORDER_STEP;
  }

  private computeBottomColumnOrder(
    featureId: string,
    status: TaskStatus,
    excludeTaskId?: string,
  ): number {
    const row = excludeTaskId
      ? (this.db
          .prepare(
            'SELECT MAX("order") AS maxOrder FROM tasks WHERE featureId = ? AND status = ? AND deletedAt IS NULL AND id != ?',
          )
          .get(featureId, status, excludeTaskId) as { maxOrder: number | null } | undefined)
      : (this.db
          .prepare(
            'SELECT MAX("order") AS maxOrder FROM tasks WHERE featureId = ? AND status = ? AND deletedAt IS NULL',
          )
          .get(featureId, status) as { maxOrder: number | null } | undefined);
    if (row?.maxOrder === null || row?.maxOrder === undefined) {
      return ORDER_STEP;
    }
    return row.maxOrder + ORDER_STEP;
  }

  private upsertFeatureRecord(feature: FeatureRecord): void {
    this.db
      .prepare(
        `INSERT INTO features (
          id, title, project, archived, spec, decisions, keyFiles,
          version, deletedAt, createdBy, updatedBy, createdAt, updatedAt
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          title = excluded.title,
          project = excluded.project,
          archived = excluded.archived,
          spec = excluded.spec,
          decisions = excluded.decisions,
          keyFiles = excluded.keyFiles,
          version = excluded.version,
          deletedAt = excluded.deletedAt,
          createdBy = excluded.createdBy,
          updatedBy = excluded.updatedBy,
          createdAt = excluded.createdAt,
          updatedAt = excluded.updatedAt`,
      )
      .run(
        feature.id,
        feature.title,
        feature.project,
        feature.archived ? 1 : 0,
        feature.spec,
        JSON.stringify(feature.decisions),
        JSON.stringify(feature.keyFiles),
        feature.version,
        feature.deletedAt,
        feature.createdBy,
        feature.updatedBy,
        feature.createdAt,
        feature.updatedAt,
      );
  }

  private upsertTaskRecord(task: TaskRecord): void {
    this.db
      .prepare(
        `INSERT INTO tasks (
          id, featureId, title, description, status, assignee, owner, release,
          "order", summary, commitHash, version, deletedAt, createdBy,
          updatedBy, createdAt, updatedAt
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          featureId = excluded.featureId,
          title = excluded.title,
          description = excluded.description,
          status = excluded.status,
          assignee = excluded.assignee,
          owner = excluded.owner,
          release = excluded.release,
          "order" = excluded."order",
          summary = excluded.summary,
          commitHash = excluded.commitHash,
          version = excluded.version,
          deletedAt = excluded.deletedAt,
          createdBy = excluded.createdBy,
          updatedBy = excluded.updatedBy,
          createdAt = excluded.createdAt,
          updatedAt = excluded.updatedAt`,
      )
      .run(
        task.id,
        task.featureId,
        task.title,
        task.description,
        task.status,
        task.assignee,
        task.owner,
        task.release,
        task.order,
        task.summary,
        task.commitHash,
        task.version,
        task.deletedAt,
        task.createdBy,
        task.updatedBy,
        task.createdAt,
        task.updatedAt,
      );
  }

  private upsertRunRecord(run: RunRecord): void {
    this.db
      .prepare(
        `INSERT INTO runs (
          id, taskId, featureId, conversationId, conversationTitle,
          status, note, ownerId, machineId, version, deletedAt,
          createdAt, updatedAt
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          taskId = excluded.taskId,
          featureId = excluded.featureId,
          conversationId = excluded.conversationId,
          conversationTitle = excluded.conversationTitle,
          status = excluded.status,
          note = excluded.note,
          ownerId = excluded.ownerId,
          machineId = excluded.machineId,
          version = excluded.version,
          deletedAt = excluded.deletedAt,
          createdAt = excluded.createdAt,
          updatedAt = excluded.updatedAt`,
      )
      .run(
        run.id,
        run.taskId,
        run.featureId,
        run.conversationId,
        run.conversationTitle ?? null,
        run.status,
        run.note,
        run.ownerId,
        run.machineId,
        run.version,
        run.deletedAt,
        run.createdAt,
        run.updatedAt,
      );
  }

  public async getBoardSnapshot(query?: BoardSnapshotQuery): Promise<BoardSnapshot> {
    const includeDeleted = query?.includeDeleted === true;
    const featureIdFilter = query?.featureId?.trim() || '';
    const projectFilter = query?.project?.trim() || '';
    const updatedSince = query?.updatedSince?.trim() || '';

    const featureClauses: string[] = [];
    const featureParams: string[] = [];
    if (!includeDeleted) featureClauses.push('deletedAt IS NULL');
    if (featureIdFilter) {
      featureClauses.push('id = ?');
      featureParams.push(featureIdFilter);
    }
    if (projectFilter) {
      featureClauses.push('project = ?');
      featureParams.push(projectFilter);
    }

    const featureWhere = featureClauses.length > 0 ? `WHERE ${featureClauses.join(' AND ')}` : '';
    const matchedFeatureRows = this.db
      .prepare(`SELECT * FROM features ${featureWhere} ORDER BY createdAt DESC, rowid DESC`)
      .all(...featureParams) as unknown as FeatureRow[];

    let features = matchedFeatureRows.map(mapRowToFeatureRecord);

    const hasFeatureScopeFilter = Boolean(featureIdFilter || projectFilter);
    const allowedFeatureIds = hasFeatureScopeFilter
      ? new Set(features.map((feature) => feature.id))
      : null;

    const taskClauses: string[] = [];
    const taskParams: string[] = [];
    if (!includeDeleted) taskClauses.push('deletedAt IS NULL');
    if (updatedSince) {
      taskClauses.push('updatedAt > ?');
      taskParams.push(updatedSince);
    }
    const taskWhere = taskClauses.length > 0 ? `WHERE ${taskClauses.join(' AND ')}` : '';
    let tasks = (
      this.db
        .prepare(`SELECT * FROM tasks ${taskWhere} ORDER BY createdAt DESC, rowid DESC`)
        .all(...taskParams) as unknown as TaskRow[]
    ).map(mapRowToTaskRecord);

    const runClauses: string[] = [];
    const runParams: string[] = [];
    if (!includeDeleted) runClauses.push('deletedAt IS NULL');
    if (updatedSince) {
      runClauses.push('updatedAt > ?');
      runParams.push(updatedSince);
    }
    const runWhere = runClauses.length > 0 ? `WHERE ${runClauses.join(' AND ')}` : '';
    let runs = (
      this.db
        .prepare(`SELECT * FROM runs ${runWhere} ORDER BY createdAt DESC, rowid DESC`)
        .all(...runParams) as unknown as RunRow[]
    ).map(mapRowToRunRecord);

    if (allowedFeatureIds) {
      tasks = tasks.filter((task) => allowedFeatureIds.has(task.featureId));
      runs = runs.filter((run) => allowedFeatureIds.has(run.featureId));
    }

    if (updatedSince) {
      features = features.filter((feature) => feature.updatedAt > updatedSince);
    }

    return { features, tasks, runs };
  }

  public async createFeatureRecord(input: {
    title: string;
    project?: string;
    archived?: boolean;
    spec?: string;
    decisions?: string[];
    keyFiles?: string[];
  }): Promise<FeatureRecord> {
    const now = new Date().toISOString();
    const feature: FeatureRecord = {
      id: createEntityId('feat'),
      title: input.title.trim(),
      project: (input.project ?? '').trim(),
      archived: Boolean(input.archived),
      spec: (input.spec ?? '').trim(),
      decisions: (input.decisions ?? []).map((item) => item.trim()).filter(Boolean),
      keyFiles: (input.keyFiles ?? []).map((item) => item.trim()).filter(Boolean),
      version: 1,
      deletedAt: null,
      createdBy: this.actor.userId,
      updatedBy: this.actor.userId,
      createdAt: now,
      updatedAt: now,
    };
    this.upsertFeatureRecord(feature);
    return structuredClone(feature);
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
    return this.runInTransaction(() => {
      const existingRow = this.selectActiveFeatureRow(input.featureId);
      if (!existingRow) {
        throw new EntityNotFoundError('feature', input.featureId);
      }
      const target = mapRowToFeatureRecord(existingRow);
      assertExpectedVersion('feature', target.id, target.version, input.expectedVersion);

      if (input.title !== undefined) target.title = input.title.trim();
      if (input.project !== undefined) target.project = input.project.trim();
      if (input.archived !== undefined) target.archived = Boolean(input.archived);
      if (input.spec !== undefined) target.spec = input.spec.trim();
      if (input.decisions !== undefined) {
        target.decisions = input.decisions.map((item) => item.trim()).filter(Boolean);
      }
      if (input.keyFiles !== undefined) {
        target.keyFiles = input.keyFiles.map((item) => item.trim()).filter(Boolean);
      }
      target.version += 1;
      target.updatedBy = this.actor.userId;
      target.updatedAt = new Date().toISOString();

      this.upsertFeatureRecord(target);
      return structuredClone(target);
    });
  }

  public async deleteFeatureRecord(featureId: string): Promise<{
    deleted: boolean;
    deletedFeatureId: string;
    deletedTaskIds: string[];
    deletedRunIds: string[];
  }> {
    return this.runInTransaction(() => {
      const existingRow = this.selectActiveFeatureRow(featureId);
      if (!existingRow) {
        return {
          deleted: false,
          deletedFeatureId: featureId,
          deletedTaskIds: [],
          deletedRunIds: [],
        };
      }

      const now = new Date().toISOString();
      this.db
        .prepare(
          'UPDATE features SET deletedAt = ?, updatedAt = ?, updatedBy = ?, version = version + 1 WHERE id = ? AND deletedAt IS NULL',
        )
        .run(now, now, this.actor.userId, featureId);

      const taskRows = this.db
        .prepare('SELECT id FROM tasks WHERE featureId = ? AND deletedAt IS NULL')
        .all(featureId) as unknown as Array<{ id: string }>;
      const deletedTaskIds = taskRows.map((row) => row.id);
      if (deletedTaskIds.length > 0) {
        this.db
          .prepare(
            'UPDATE tasks SET deletedAt = ?, updatedAt = ?, updatedBy = ?, version = version + 1 WHERE featureId = ? AND deletedAt IS NULL',
          )
          .run(now, now, this.actor.userId, featureId);
      }

      const runRows = this.db
        .prepare('SELECT id FROM runs WHERE featureId = ? AND deletedAt IS NULL')
        .all(featureId) as unknown as Array<{ id: string }>;
      const deletedRunIds = runRows.map((row) => row.id);
      if (deletedRunIds.length > 0) {
        this.db
          .prepare(
            'UPDATE runs SET deletedAt = ?, updatedAt = ?, version = version + 1 WHERE featureId = ? AND deletedAt IS NULL',
          )
          .run(now, now, featureId);
      }

      return {
        deleted: true,
        deletedFeatureId: featureId,
        deletedTaskIds,
        deletedRunIds,
      };
    });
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
    return this.runInTransaction(() => {
      const parentRow = this.selectActiveFeatureRow(input.featureId);
      if (!parentRow) {
        throw new EntityNotFoundError('feature', input.featureId);
      }

      const status = input.status ?? 'todo';
      const order = this.computeTopColumnOrder(input.featureId, status);
      const now = new Date().toISOString();
      const task: TaskRecord = {
        id: createEntityId('task'),
        featureId: input.featureId,
        title: input.title.trim(),
        description: (input.description ?? '').trim(),
        status,
        assignee: input.assignee ?? 'agy',
        owner: (input.owner ?? '').trim(),
        release: (input.release ?? '').trim(),
        order,
        summary: '',
        commitHash: '',
        version: 1,
        deletedAt: null,
        createdBy: this.actor.userId,
        updatedBy: this.actor.userId,
        createdAt: now,
        updatedAt: now,
      };
      this.upsertTaskRecord(task);

      const parent = mapRowToFeatureRecord(parentRow);
      parent.version += 1;
      parent.updatedAt = now;
      parent.updatedBy = this.actor.userId;
      this.upsertFeatureRecord(parent);

      return { task: structuredClone(task), feature: structuredClone(parent) };
    });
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
    return this.runInTransaction(() => {
      const existingRow = this.selectActiveTaskRow(input.taskId);
      if (!existingRow) {
        throw new EntityNotFoundError('task', input.taskId);
      }
      const task = mapRowToTaskRecord(existingRow);
      assertExpectedVersion('task', task.id, task.version, input.expectedVersion);

      const prevStatus = task.status;
      if (input.title !== undefined) task.title = input.title.trim();
      if (input.description !== undefined) task.description = input.description.trim();
      if (input.status !== undefined) task.status = input.status;
      if (input.assignee !== undefined) task.assignee = input.assignee;
      if (input.owner !== undefined) task.owner = input.owner.trim();
      if (input.release !== undefined) task.release = input.release.trim();
      if (input.summary !== undefined) task.summary = input.summary.trim();
      if (input.commitHash !== undefined) task.commitHash = input.commitHash.trim();

      if (prevStatus !== task.status) {
        task.order = this.computeBottomColumnOrder(task.featureId, task.status, task.id);
      }
      task.version += 1;
      task.updatedBy = this.actor.userId;
      task.updatedAt = new Date().toISOString();

      this.upsertTaskRecord(task);
      return structuredClone(task);
    });
  }

  public async reorderTaskRecord(input: {
    taskId: string;
    status: TaskStatus;
    beforeTaskId?: string | null;
    expectedVersion?: number;
  }): Promise<{ task: TaskRecord; reindexedTasks: TaskRecord[] }> {
    return this.runInTransaction(() => {
      const existingRow = this.selectActiveTaskRow(input.taskId);
      if (!existingRow) {
        throw new EntityNotFoundError('task', input.taskId);
      }
      const task = mapRowToTaskRecord(existingRow);
      assertExpectedVersion('task', task.id, task.version, input.expectedVersion);

      const now = new Date().toISOString();
      task.status = input.status;

      const siblingRows = this.db
        .prepare(
          'SELECT * FROM tasks WHERE featureId = ? AND status = ? AND deletedAt IS NULL AND id != ? ORDER BY "order" ASC, updatedAt DESC',
        )
        .all(task.featureId, input.status, task.id) as unknown as TaskRow[];
      const siblings = siblingRows.map(mapRowToTaskRecord);

      const targetIndex = input.beforeTaskId
        ? siblings.findIndex((t) => t.id === input.beforeTaskId)
        : -1;
      const insertAt = targetIndex >= 0 ? targetIndex : siblings.length;
      const prevTask = insertAt > 0 ? siblings[insertAt - 1] : null;
      const nextTask = insertAt < siblings.length ? siblings[insertAt] : null;

      const reindexedTasks: TaskRecord[] = [];
      if (!prevTask && !nextTask) {
        task.order = ORDER_STEP;
      } else if (!prevTask && nextTask) {
        task.order = nextTask.order - ORDER_STEP;
      } else if (prevTask && !nextTask) {
        task.order = prevTask.order + ORDER_STEP;
      } else if (prevTask && nextTask) {
        if (nextTask.order - prevTask.order < MIN_ORDER_GAP) {
          siblings.splice(insertAt, 0, task);
          siblings.forEach((item, index) => {
            const nextOrder = (index + 1) * ORDER_STEP;
            if (item.id === task.id) {
              item.order = nextOrder;
            } else if (item.order !== nextOrder) {
              item.order = nextOrder;
              item.version += 1;
              item.updatedAt = now;
              item.updatedBy = this.actor.userId;
              this.upsertTaskRecord(item);
              reindexedTasks.push(structuredClone(item));
            }
          });
        } else {
          task.order = (prevTask.order + nextTask.order) / 2;
        }
      }

      task.version += 1;
      task.updatedAt = now;
      task.updatedBy = this.actor.userId;
      this.upsertTaskRecord(task);

      return { task: structuredClone(task), reindexedTasks };
    });
  }

  public async deleteTaskRecord(taskId: string): Promise<{
    deleted: boolean;
    deletedTaskId: string;
    deletedRunIds: string[];
  }> {
    return this.runInTransaction(() => {
      const existingRow = this.selectActiveTaskRow(taskId);
      if (!existingRow) {
        return {
          deleted: false,
          deletedTaskId: taskId,
          deletedRunIds: [],
        };
      }

      const now = new Date().toISOString();
      this.db
        .prepare(
          'UPDATE tasks SET deletedAt = ?, updatedAt = ?, updatedBy = ?, version = version + 1 WHERE id = ? AND deletedAt IS NULL',
        )
        .run(now, now, this.actor.userId, taskId);

      const runRows = this.db
        .prepare('SELECT id FROM runs WHERE taskId = ? AND deletedAt IS NULL')
        .all(taskId) as unknown as Array<{ id: string }>;
      const deletedRunIds = runRows.map((row) => row.id);
      if (deletedRunIds.length > 0) {
        this.db
          .prepare(
            'UPDATE runs SET deletedAt = ?, updatedAt = ?, version = version + 1 WHERE taskId = ? AND deletedAt IS NULL',
          )
          .run(now, now, taskId);
      }

      return {
        deleted: true,
        deletedTaskId: taskId,
        deletedRunIds,
      };
    });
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
    return this.runInTransaction(() => {
      const taskRow = this.selectActiveTaskRow(input.taskId);
      if (!taskRow) {
        throw new EntityNotFoundError('task', input.taskId);
      }
      const task = mapRowToTaskRecord(taskRow);
      assertExpectedVersion('task', task.id, task.version, input.expectedVersion);

      const featureRow = this.selectActiveFeatureRow(task.featureId);
      if (!featureRow) {
        throw new EntityNotFoundError('feature', task.featureId);
      }
      const feature = mapRowToFeatureRecord(featureRow);

      const now = new Date().toISOString();
      const prevStatus = task.status;
      task.summary = input.summary.trim();
      if (input.commitHash !== undefined) task.commitHash = input.commitHash.trim();
      task.status = input.nextStatus ?? 'in_review';
      if (prevStatus !== task.status) {
        task.order = this.computeBottomColumnOrder(task.featureId, task.status, task.id);
      }
      task.version += 1;
      task.updatedBy = this.actor.userId;
      task.updatedAt = now;
      this.upsertTaskRecord(task);

      if (input.newDecisions && input.newDecisions.length > 0) {
        const existing = new Set(feature.decisions);
        for (const item of input.newDecisions) {
          const clean = item.trim();
          if (clean && !existing.has(clean)) {
            feature.decisions.push(clean);
            existing.add(clean);
          }
        }
      }

      if (input.newKeyFiles && input.newKeyFiles.length > 0) {
        const existing = new Set(feature.keyFiles);
        for (const item of input.newKeyFiles) {
          const clean = item.trim();
          if (clean && !existing.has(clean)) {
            feature.keyFiles.push(clean);
            existing.add(clean);
          }
        }
      }

      const runningRows = this.db
        .prepare(
          'SELECT * FROM runs WHERE taskId = ? AND status = ? AND deletedAt IS NULL',
        )
        .all(task.id, 'running') as unknown as RunRow[];
      const updatedRuns: RunRecord[] = [];
      for (const row of runningRows) {
        const run = mapRowToRunRecord(row);
        run.status = 'completed';
        run.version += 1;
        run.updatedAt = now;
        this.upsertRunRecord(run);
        updatedRuns.push(structuredClone(run));
      }

      feature.version += 1;
      feature.updatedBy = this.actor.userId;
      feature.updatedAt = now;
      this.upsertFeatureRecord(feature);

      return {
        task: structuredClone(task),
        feature: structuredClone(feature),
        updatedRuns,
      };
    });
  }

  public async linkConversationRun(input: {
    taskId: string;
    conversationId: string;
    conversationTitle?: string;
    status?: RunStatus;
    note?: string;
  }): Promise<{ run: RunRecord; task: TaskRecord }> {
    return this.runInTransaction(() => {
      const taskRow = this.selectActiveTaskRow(input.taskId);
      if (!taskRow) {
        throw new EntityNotFoundError('task', input.taskId);
      }
      const task = mapRowToTaskRecord(taskRow);

      const now = new Date().toISOString();
      const cleanTitle = input.conversationTitle?.trim();
      const run: RunRecord = {
        id: createEntityId('run'),
        taskId: task.id,
        featureId: task.featureId,
        conversationId: input.conversationId.trim(),
        ...(cleanTitle ? { conversationTitle: cleanTitle } : {}),
        status: input.status ?? 'running',
        note: (input.note ?? '').trim(),
        ownerId: this.actor.userId,
        machineId: this.actor.machineId,
        version: 1,
        deletedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      this.upsertRunRecord(run);

      if (task.status === 'backlog' || task.status === 'todo') {
        task.status = 'in_progress';
        task.order = this.computeBottomColumnOrder(task.featureId, task.status, task.id);
        task.version += 1;
        task.updatedBy = this.actor.userId;
        task.updatedAt = now;
        this.upsertTaskRecord(task);
      }

      return { run: structuredClone(run), task: structuredClone(task) };
    });
  }

  public async updateRunRecord(input: {
    runId: string;
    status?: RunStatus;
    note?: string;
    expectedVersion?: number;
  }): Promise<RunRecord> {
    return this.runInTransaction(() => {
      const runRow = this.selectActiveRunRow(input.runId);
      if (!runRow) {
        throw new EntityNotFoundError('run', input.runId);
      }
      const run = mapRowToRunRecord(runRow);
      assertExpectedVersion('run', run.id, run.version, input.expectedVersion);

      if (input.status !== undefined) run.status = input.status;
      if (input.note !== undefined) run.note = input.note.trim();
      run.version += 1;
      run.updatedAt = new Date().toISOString();
      this.upsertRunRecord(run);
      return structuredClone(run);
    });
  }

  public async deleteRunRecord(
    runId: string,
  ): Promise<{ deleted: boolean; deletedRunId: string }> {
    return this.runInTransaction(() => {
      const runRow = this.selectActiveRunRow(runId);
      if (!runRow) {
        return { deleted: false, deletedRunId: runId };
      }
      const now = new Date().toISOString();
      this.db
        .prepare(
          'UPDATE runs SET deletedAt = ?, updatedAt = ?, version = version + 1 WHERE id = ? AND deletedAt IS NULL',
        )
        .run(now, now, runId);
      return { deleted: true, deletedRunId: runId };
    });
  }

  public async exportBoardBackup(): Promise<{
    version: number;
    exportedAt: string;
    features: FeatureRecord[];
    tasks: TaskRecord[];
    runs: RunRecord[];
  }> {
    const snap = await this.getBoardSnapshot();
    return {
      version: 1,
      exportedAt: new Date().toISOString(),
      ...snap,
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
    if (!payload || typeof payload !== 'object') {
      throw new Error('Invalid backup payload: expected JSON object');
    }
    const incoming = normalizeSnapshotData(payload as Partial<BoardSnapshot>);

    this.runInTransaction(() => {
      if (mode === 'replace') {
        this.db.exec('DELETE FROM runs; DELETE FROM tasks; DELETE FROM features;');
        for (const feature of incoming.features) {
          this.upsertFeatureRecord(feature);
        }
        for (const task of incoming.tasks) {
          this.upsertTaskRecord(task);
        }
        for (const run of incoming.runs) {
          this.upsertRunRecord(run);
        }
        return;
      }

      const selectFeatureVersionStmt = this.db.prepare(
        'SELECT version, updatedAt FROM features WHERE id = ?',
      );
      for (const feature of incoming.features) {
        const existing = selectFeatureVersionStmt.get(feature.id) as
          | { version: number; updatedAt: string }
          | undefined;
        if (!existing || shouldReplaceMergedRecord(existing, feature)) {
          this.upsertFeatureRecord(feature);
        }
      }

      const selectTaskVersionStmt = this.db.prepare(
        'SELECT version, updatedAt FROM tasks WHERE id = ?',
      );
      for (const task of incoming.tasks) {
        const existing = selectTaskVersionStmt.get(task.id) as
          | { version: number; updatedAt: string }
          | undefined;
        if (!existing || shouldReplaceMergedRecord(existing, task)) {
          this.upsertTaskRecord(task);
        }
      }

      const selectRunVersionStmt = this.db.prepare(
        'SELECT version, updatedAt FROM runs WHERE id = ?',
      );
      for (const run of incoming.runs) {
        const existing = selectRunVersionStmt.get(run.id) as
          | { version: number; updatedAt: string }
          | undefined;
        if (!existing || shouldReplaceMergedRecord(existing, run)) {
          this.upsertRunRecord(run);
        }
      }
    });

    return {
      featuresCount: incoming.features.length,
      tasksCount: incoming.tasks.length,
      runsCount: incoming.runs.length,
      snapshot: await this.getBoardSnapshot(),
    };
  }

  public async buildFeatureContextPack(
    featureId: string,
    focusTaskId?: string,
    maxDoneTasks = 5,
  ): Promise<string> {
    const featureRow = this.selectActiveFeatureRow(featureId);
    if (!featureRow) {
      throw new EntityNotFoundError('feature', featureId);
    }
    const feature = mapRowToFeatureRecord(featureRow);

    const taskRows = this.db
      .prepare('SELECT * FROM tasks WHERE featureId = ? AND deletedAt IS NULL')
      .all(featureId) as unknown as TaskRow[];
    const allTasks = taskRows.map(mapRowToTaskRecord);

    const activeTasks = allTasks
      .filter((t) => t.status !== 'done')
      .sort((a, b) => a.order - b.order || b.updatedAt.localeCompare(a.updatedAt));
    const allDoneTasks = allTasks
      .filter((t) => t.status === 'done')
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

    let includedDoneTasks = allDoneTasks;
    let omittedDoneCount = 0;
    if (maxDoneTasks > 0 && allDoneTasks.length > maxDoneTasks) {
      includedDoneTasks = allDoneTasks.slice(0, maxDoneTasks);
      if (focusTaskId) {
        const focusDone = allDoneTasks.find((t) => t.id === focusTaskId);
        if (focusDone && !includedDoneTasks.some((t) => t.id === focusDone.id)) {
          includedDoneTasks.push(focusDone);
        }
      }
      omittedDoneCount = allDoneTasks.length - includedDoneTasks.length;
    }

    const tasksToRender = [...activeTasks, ...includedDoneTasks];

    const runRows = this.db
      .prepare(
        'SELECT * FROM runs WHERE featureId = ? AND deletedAt IS NULL ORDER BY createdAt DESC, rowid DESC',
      )
      .all(featureId) as unknown as RunRow[];
    const runsByTask = new Map<string, RunRecord[]>();
    for (const row of runRows) {
      const run = mapRowToRunRecord(row);
      const list = runsByTask.get(run.taskId) ?? [];
      list.push(run);
      runsByTask.set(run.taskId, list);
    }

    const focusTask = focusTaskId
      ? allTasks.find((item) => item.id === focusTaskId) ?? null
      : null;

    const lines: string[] = [
      `# Storyline Context Pack: ${feature.title}`,
      `- Feature ID: \`${feature.id}\`${feature.project ? ` | Project: \`${feature.project}\`` : ''}`,
      ...(focusTask
        ? [
            `- 当前聚焦任务: **${focusTask.title}** (Task ID: \`${focusTask.id}\`, 状态: \`${focusTask.status}\`)`,
          ]
        : []),
      '',
      '## 当前规格说明 (Spec)',
      feature.spec || '（暂无说明）',
      '',
      '## 关键设计决策与约束 (Decisions)',
      ...(feature.decisions.length > 0
        ? feature.decisions.map((decision) => `- ${decision}`)
        : ['- （暂无记录）']),
      '',
      '## 核心文件清单 (Key Files)',
      ...(feature.keyFiles.length > 0
        ? feature.keyFiles.map((file) => `- \`${file}\``)
        : ['- （暂无记录）']),
      '',
      '## 历史迭代与任务记录 (Iterations)',
    ];

    if (tasksToRender.length === 0) {
      lines.push('- （暂无迭代任务）');
    } else {
      for (const task of tasksToRender) {
        const linkedRuns = runsByTask.get(task.id) ?? [];
        const convList = linkedRuns
          .map((run) =>
            run.conversationTitle
              ? `${run.conversationTitle} (\`${run.conversationId}\`, ${run.status})`
              : `\`${run.conversationId}\`(${run.status})`,
          )
          .join(', ');
        const ownerInfo = task.owner ? ` | Owner: \`${task.owner}\`` : '';
        const releaseInfo = task.release ? ` | Release: \`${task.release}\`` : '';
        const commitInfo = task.commitHash ? ` | commit: \`${task.commitHash}\`` : '';
        const focusBadge = task.id === focusTaskId ? ' **[当前迭代]**' : '';
        lines.push(`### [${task.status}] ${task.title}${focusBadge}`);
        lines.push(
          `- Task ID: \`${task.id}\` | Assignee: \`${task.assignee}\`${ownerInfo}${releaseInfo}${commitInfo}`,
        );
        if (task.description) lines.push(`- 目标: ${task.description}`);
        if (task.summary) lines.push(`- 迭代摘要: ${task.summary}`);
        if (convList) lines.push(`- 关联会话: ${convList}`);
        lines.push('');
      }
      if (omittedDoneCount > 0) {
        lines.push(
          `> 注：为控制上下文体积，已省略 ${omittedDoneCount} 条更早的已完成迭代（可在 Storyline 面板选择「全部历史」查看完整内容）。`,
        );
        lines.push('');
      }
    }

    lines.push('---');
    lines.push(
      '完成本次迭代后，请调用 MCP 工具 `record_iteration_summary` 写回改动摘要、关键决策与 commitHash，便于后续迭代无缝衔接。',
    );

    return lines.join('\n');
  }
}
