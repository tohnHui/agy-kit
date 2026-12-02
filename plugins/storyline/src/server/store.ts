import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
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
} from './types.js';
import { ASSIGNEE_KINDS, RUN_STATUSES, TASK_STATUSES } from './types.js';
import {
  type IBoardStore,
  resolveLocalActorContext,
  VersionConflictError,
} from './storeInterface.js';

const ORDER_STEP = 1024;
const MIN_ORDER_GAP = 0.0001;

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

function isActiveRecord(record: { deletedAt: string | null }): boolean {
  return record.deletedAt === null;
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

function createSeedSnapshot(): BoardSnapshot {
  const now = new Date().toISOString();
  const featureId = 'feat_demo_auth';
  const task1Id = 'task_demo_v1';
  const task2Id = 'task_demo_v2';

  return {
    features: [
      {
        id: featureId,
        title: '示例功能：账号登录与会话管理',
        project: 'demo',
        archived: false,
        spec: '支持邮箱/密码登录、Token 自动刷新与多端退出；这是内置示例，你可以直接修改、删除或新建自己的 Feature。',
        decisions: [
          'Refresh Token 仅存 HttpOnly Cookie，禁止落盘到 localStorage',
          '所有登录状态变更必须写审计日志',
        ],
        keyFiles: ['src/auth/session.ts', 'src/auth/tokenRefresh.ts'],
        version: 1,
        deletedAt: null,
        createdBy: '',
        updatedBy: '',
        createdAt: now,
        updatedAt: now,
      },
    ],
    tasks: [
      {
        id: task1Id,
        featureId,
        title: 'v1 基础登录与 Token 刷新',
        description: '完成登录接口、JWT 签发与静默刷新逻辑。',
        status: 'done',
        assignee: 'agy',
        owner: '',
        release: '',
        order: ORDER_STEP,
        summary: '已实现登录与静默刷新，单测通过；注意并发 401 时复用同一个刷新 Promise。',
        commitHash: 'a1b2c3d',
        version: 1,
        deletedAt: null,
        createdBy: '',
        updatedBy: '',
        createdAt: now,
        updatedAt: now,
      },
      {
        id: task2Id,
        featureId,
        title: 'v2 增加多设备会话踢下线',
        description: '允许用户在设置页查看已登录设备并远程注销指定会话。',
        status: 'todo',
        assignee: 'agy',
        owner: '',
        release: '',
        order: ORDER_STEP,
        summary: '',
        commitHash: '',
        version: 1,
        deletedAt: null,
        createdBy: '',
        updatedBy: '',
        createdAt: now,
        updatedAt: now,
      },
    ],
    runs: [
      {
        id: 'run_demo_01',
        taskId: task1Id,
        featureId,
        conversationId: 'demo-conv-v1',
        status: 'completed',
        note: 'v1 初版开发会话记录（示例）',
        ownerId: '',
        machineId: '',
        version: 1,
        deletedAt: null,
        createdAt: now,
        updatedAt: now,
      },
    ],
  };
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

export class LocalJsonBoardStore implements IBoardStore {
  private readonly storeFilePath: string;
  private readonly actor: ActorContext;
  private snapshot: BoardSnapshot;

  constructor(dataDir: string, actor: ActorContext = resolveLocalActorContext()) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.storeFilePath = path.join(dataDir, 'board-store.json');
    this.actor = { ...actor };
    this.snapshot = this.loadBoardStore();
  }

  public getActorContext(): ActorContext {
    return { ...this.actor };
  }

  private loadBoardStore(): BoardSnapshot {
    if (!fs.existsSync(this.storeFilePath)) {
      const seeded = createSeedSnapshot();
      this.writeBoardStore(seeded);
      return seeded;
    }
    const raw = fs.readFileSync(this.storeFilePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<BoardSnapshot>;
    return normalizeSnapshotData(parsed);
  }

  private writeBoardStore(data: BoardSnapshot): void {
    const serialized = JSON.stringify(data, null, 2);
    const tempPath = `${this.storeFilePath}.tmp`;
    fs.writeFileSync(tempPath, serialized, 'utf8');
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        fs.renameSync(tempPath, this.storeFilePath);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'EPERM' && code !== 'EBUSY') {
          throw err;
        }
      }
    }
    // Windows fallback when AV/indexer transiently locks target during atomic rename.
    fs.writeFileSync(this.storeFilePath, serialized, 'utf8');
    fs.rmSync(tempPath, { force: true });
  }

  private computeTopColumnOrder(featureId: string, status: TaskStatus): number {
    const existingCol = this.snapshot.tasks.filter(
      (t) => isActiveRecord(t) && t.featureId === featureId && t.status === status,
    );
    if (existingCol.length === 0) return ORDER_STEP;
    const minOrder = existingCol.reduce((min, t) => Math.min(min, t.order), existingCol[0].order);
    return minOrder - ORDER_STEP;
  }

  private computeBottomColumnOrder(
    featureId: string,
    status: TaskStatus,
    excludeTaskId?: string,
  ): number {
    const targetCol = this.snapshot.tasks.filter(
      (t) =>
        isActiveRecord(t) &&
        t.featureId === featureId &&
        t.status === status &&
        t.id !== excludeTaskId,
    );
    if (targetCol.length === 0) return ORDER_STEP;
    const maxOrder = targetCol.reduce((max, t) => Math.max(max, t.order), targetCol[0].order);
    return maxOrder + ORDER_STEP;
  }

  public async getBoardSnapshot(query?: BoardSnapshotQuery): Promise<BoardSnapshot> {
    // Re-read from disk so external edits or concurrent processes stay visible.
    this.snapshot = this.loadBoardStore();

    const includeDeleted = query?.includeDeleted === true;
    let features = includeDeleted
      ? this.snapshot.features
      : this.snapshot.features.filter(isActiveRecord);
    let tasks = includeDeleted
      ? this.snapshot.tasks
      : this.snapshot.tasks.filter(isActiveRecord);
    let runs = includeDeleted
      ? this.snapshot.runs
      : this.snapshot.runs.filter(isActiveRecord);

    const featureIdFilter = query?.featureId?.trim();
    const projectFilter = query?.project?.trim();
    if (featureIdFilter || projectFilter) {
      features = features.filter((feature) => {
        if (featureIdFilter && feature.id !== featureIdFilter) return false;
        if (projectFilter && feature.project !== projectFilter) return false;
        return true;
      });
      const allowedFeatureIds = new Set(features.map((feature) => feature.id));
      tasks = tasks.filter((task) => allowedFeatureIds.has(task.featureId));
      runs = runs.filter((run) => allowedFeatureIds.has(run.featureId));
    }

    const updatedSince = query?.updatedSince?.trim();
    if (updatedSince) {
      features = features.filter((feature) => feature.updatedAt > updatedSince);
      tasks = tasks.filter((task) => task.updatedAt > updatedSince);
      runs = runs.filter((run) => run.updatedAt > updatedSince);
    }

    return structuredClone({ features, tasks, runs });
  }

  public async createFeatureRecord(input: {
    title: string;
    project?: string;
    archived?: boolean;
    spec?: string;
    decisions?: string[];
    keyFiles?: string[];
  }): Promise<FeatureRecord> {
    this.snapshot = this.loadBoardStore();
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
    this.snapshot.features.unshift(feature);
    this.writeBoardStore(this.snapshot);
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
    this.snapshot = this.loadBoardStore();
    const target = this.snapshot.features.find(
      (item) => item.id === input.featureId && isActiveRecord(item),
    );
    if (!target) {
      throw new Error(`Feature not found: ${input.featureId}`);
    }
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
    this.writeBoardStore(this.snapshot);
    return structuredClone(target);
  }

  public async deleteFeatureRecord(featureId: string): Promise<{
    deleted: boolean;
    deletedFeatureId: string;
    deletedTaskIds: string[];
    deletedRunIds: string[];
  }> {
    this.snapshot = this.loadBoardStore();
    const target = this.snapshot.features.find(
      (item) => item.id === featureId && isActiveRecord(item),
    );
    if (!target) {
      return {
        deleted: false,
        deletedFeatureId: featureId,
        deletedTaskIds: [],
        deletedRunIds: [],
      };
    }

    const now = new Date().toISOString();
    target.deletedAt = now;
    target.updatedAt = now;
    target.updatedBy = this.actor.userId;
    target.version += 1;

    const deletedTaskIds: string[] = [];
    for (const task of this.snapshot.tasks) {
      if (task.featureId === featureId && isActiveRecord(task)) {
        task.deletedAt = now;
        task.updatedAt = now;
        task.updatedBy = this.actor.userId;
        task.version += 1;
        deletedTaskIds.push(task.id);
      }
    }

    const deletedRunIds: string[] = [];
    for (const run of this.snapshot.runs) {
      if (run.featureId === featureId && isActiveRecord(run)) {
        run.deletedAt = now;
        run.updatedAt = now;
        run.version += 1;
        deletedRunIds.push(run.id);
      }
    }

    this.writeBoardStore(this.snapshot);
    return {
      deleted: true,
      deletedFeatureId: featureId,
      deletedTaskIds,
      deletedRunIds,
    };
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
    this.snapshot = this.loadBoardStore();
    const parent = this.snapshot.features.find(
      (item) => item.id === input.featureId && isActiveRecord(item),
    );
    if (!parent) {
      throw new Error(`Feature not found: ${input.featureId}`);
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
    this.snapshot.tasks.unshift(task);
    parent.version += 1;
    parent.updatedAt = now;
    parent.updatedBy = this.actor.userId;
    this.writeBoardStore(this.snapshot);
    return { task: structuredClone(task), feature: structuredClone(parent) };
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
    this.snapshot = this.loadBoardStore();
    const task = this.snapshot.tasks.find(
      (item) => item.id === input.taskId && isActiveRecord(item),
    );
    if (!task) {
      throw new Error(`Task not found: ${input.taskId}`);
    }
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
    this.writeBoardStore(this.snapshot);
    return structuredClone(task);
  }

  public async reorderTaskRecord(input: {
    taskId: string;
    status: TaskStatus;
    beforeTaskId?: string | null;
    expectedVersion?: number;
  }): Promise<{ task: TaskRecord; reindexedTasks: TaskRecord[] }> {
    this.snapshot = this.loadBoardStore();
    const task = this.snapshot.tasks.find(
      (item) => item.id === input.taskId && isActiveRecord(item),
    );
    if (!task) {
      throw new Error(`Task not found: ${input.taskId}`);
    }
    assertExpectedVersion('task', task.id, task.version, input.expectedVersion);

    const now = new Date().toISOString();
    task.status = input.status;

    const siblings = this.snapshot.tasks
      .filter(
        (t) =>
          isActiveRecord(t) &&
          t.featureId === task.featureId &&
          t.status === input.status &&
          t.id !== task.id,
      )
      .sort((a, b) => a.order - b.order || b.updatedAt.localeCompare(a.updatedAt));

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
    this.writeBoardStore(this.snapshot);
    return { task: structuredClone(task), reindexedTasks };
  }

  public async deleteTaskRecord(taskId: string): Promise<{
    deleted: boolean;
    deletedTaskId: string;
    deletedRunIds: string[];
  }> {
    this.snapshot = this.loadBoardStore();
    const target = this.snapshot.tasks.find(
      (item) => item.id === taskId && isActiveRecord(item),
    );
    if (!target) {
      return {
        deleted: false,
        deletedTaskId: taskId,
        deletedRunIds: [],
      };
    }

    const now = new Date().toISOString();
    target.deletedAt = now;
    target.updatedAt = now;
    target.updatedBy = this.actor.userId;
    target.version += 1;

    const deletedRunIds: string[] = [];
    for (const run of this.snapshot.runs) {
      if (run.taskId === taskId && isActiveRecord(run)) {
        run.deletedAt = now;
        run.updatedAt = now;
        run.version += 1;
        deletedRunIds.push(run.id);
      }
    }

    this.writeBoardStore(this.snapshot);
    return {
      deleted: true,
      deletedTaskId: taskId,
      deletedRunIds,
    };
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
    this.snapshot = this.loadBoardStore();
    const task = this.snapshot.tasks.find(
      (item) => item.id === input.taskId && isActiveRecord(item),
    );
    if (!task) {
      throw new Error(`Task not found: ${input.taskId}`);
    }
    assertExpectedVersion('task', task.id, task.version, input.expectedVersion);

    const feature = this.snapshot.features.find(
      (item) => item.id === task.featureId && isActiveRecord(item),
    );
    if (!feature) {
      throw new Error(`Feature not found: ${task.featureId}`);
    }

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

    const updatedRuns: RunRecord[] = [];
    for (const run of this.snapshot.runs) {
      if (isActiveRecord(run) && run.taskId === task.id && run.status === 'running') {
        run.status = 'completed';
        run.version += 1;
        run.updatedAt = now;
        updatedRuns.push(structuredClone(run));
      }
    }

    feature.version += 1;
    feature.updatedBy = this.actor.userId;
    feature.updatedAt = now;
    this.writeBoardStore(this.snapshot);
    return {
      task: structuredClone(task),
      feature: structuredClone(feature),
      updatedRuns,
    };
  }

  public async linkConversationRun(input: {
    taskId: string;
    conversationId: string;
    conversationTitle?: string;
    status?: RunStatus;
    note?: string;
  }): Promise<{ run: RunRecord; task: TaskRecord }> {
    this.snapshot = this.loadBoardStore();
    const task = this.snapshot.tasks.find(
      (item) => item.id === input.taskId && isActiveRecord(item),
    );
    if (!task) {
      throw new Error(`Task not found: ${input.taskId}`);
    }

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
    this.snapshot.runs.unshift(run);

    if (task.status === 'backlog' || task.status === 'todo') {
      task.status = 'in_progress';
      task.order = this.computeBottomColumnOrder(task.featureId, task.status, task.id);
      task.version += 1;
      task.updatedBy = this.actor.userId;
      task.updatedAt = now;
    }

    this.writeBoardStore(this.snapshot);
    return { run: structuredClone(run), task: structuredClone(task) };
  }

  public async updateRunRecord(input: {
    runId: string;
    status?: RunStatus;
    note?: string;
    expectedVersion?: number;
  }): Promise<RunRecord> {
    this.snapshot = this.loadBoardStore();
    const run = this.snapshot.runs.find(
      (item) => item.id === input.runId && isActiveRecord(item),
    );
    if (!run) {
      throw new Error(`Run not found: ${input.runId}`);
    }
    assertExpectedVersion('run', run.id, run.version, input.expectedVersion);

    if (input.status !== undefined) run.status = input.status;
    if (input.note !== undefined) run.note = input.note.trim();
    run.version += 1;
    run.updatedAt = new Date().toISOString();
    this.writeBoardStore(this.snapshot);
    return structuredClone(run);
  }

  public async deleteRunRecord(
    runId: string,
  ): Promise<{ deleted: boolean; deletedRunId: string }> {
    this.snapshot = this.loadBoardStore();
    const target = this.snapshot.runs.find(
      (item) => item.id === runId && isActiveRecord(item),
    );
    if (!target) {
      return { deleted: false, deletedRunId: runId };
    }

    const now = new Date().toISOString();
    target.deletedAt = now;
    target.updatedAt = now;
    target.version += 1;
    this.writeBoardStore(this.snapshot);
    return { deleted: true, deletedRunId: runId };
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
    if (mode === 'replace') {
      this.snapshot = incoming;
      this.writeBoardStore(this.snapshot);
      return {
        featuresCount: incoming.features.length,
        tasksCount: incoming.tasks.length,
        runsCount: incoming.runs.length,
        snapshot: await this.getBoardSnapshot(),
      };
    }

    this.snapshot = this.loadBoardStore();

    const featureMap = new Map(this.snapshot.features.map((f) => [f.id, f]));
    for (const f of incoming.features) {
      const existing = featureMap.get(f.id);
      if (!existing || shouldReplaceMergedRecord(existing, f)) {
        featureMap.set(f.id, f);
      }
    }

    const taskMap = new Map(this.snapshot.tasks.map((t) => [t.id, t]));
    for (const t of incoming.tasks) {
      const existing = taskMap.get(t.id);
      if (!existing || shouldReplaceMergedRecord(existing, t)) {
        taskMap.set(t.id, t);
      }
    }

    const runMap = new Map(this.snapshot.runs.map((r) => [r.id, r]));
    for (const r of incoming.runs) {
      const existing = runMap.get(r.id);
      if (!existing || shouldReplaceMergedRecord(existing, r)) {
        runMap.set(r.id, r);
      }
    }

    this.snapshot = {
      features: Array.from(featureMap.values()),
      tasks: Array.from(taskMap.values()),
      runs: Array.from(runMap.values()),
    };
    this.writeBoardStore(this.snapshot);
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
    this.snapshot = this.loadBoardStore();
    const feature = this.snapshot.features.find(
      (item) => item.id === featureId && isActiveRecord(item),
    );
    if (!feature) {
      throw new Error(`Feature not found: ${featureId}`);
    }

    const allTasks = this.snapshot.tasks.filter(
      (item) => item.featureId === featureId && isActiveRecord(item),
    );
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

    const runsByTask = new Map<string, RunRecord[]>();
    for (const run of this.snapshot.runs) {
      if (!isActiveRecord(run) || run.featureId !== featureId) continue;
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

export { LocalJsonBoardStore as BoardStore };
export { VersionConflictError } from './storeInterface.js';
