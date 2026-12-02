import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import type {
  ActorContext,
  AssigneeKind,
  BoardSnapshot,
  FeatureRecord,
  PublicSyncServerConfig,
  RemoteConnectionStatus,
  RunRecord,
  RunStatus,
  StorageScope,
  TaskRecord,
  TaskStatus,
} from '../server/types.js';
import {
  BrowserHttpClient,
  detectRuntimeMode,
  isBrowserAuthRequiredError,
  subscribeBoardEvents,
} from './browserTransport.js';

const STATUS_META: Record<TaskStatus, { label: string; short: string }> = {
  backlog: { label: 'Backlog 待办', short: 'Backlog' },
  todo: { label: 'Todo 待启动', short: 'Todo' },
  in_progress: { label: 'In Progress 进行中', short: 'In Progress' },
  in_review: { label: 'In Review 待验收', short: 'In Review' },
  done: { label: 'Done 已完成', short: 'Done' },
  blocked: { label: 'Blocked 阻塞', short: 'Blocked' },
};

const MAIN_FLOW_STATUSES: TaskStatus[] = [
  'backlog',
  'todo',
  'in_progress',
  'in_review',
  'done',
];

const ALL_STATUSES: TaskStatus[] = [...MAIN_FLOW_STATUSES, 'blocked'];
const ASSIGNEES: AssigneeKind[] = ['agy', 'codex', 'claude', 'human'];
const RUN_STATUS_OPTIONS: RunStatus[] = ['queued', 'running', 'completed', 'failed'];
const RUN_STATUS_LABELS: Record<RunStatus, string> = {
  queued: '排队中',
  running: '运行中',
  completed: '已完成',
  failed: '失败',
};

interface UiState {
  snapshot: BoardSnapshot;
  actor: ActorContext | null;
  syncConfig: PublicSyncServerConfig | null;
  remoteStatus: RemoteConnectionStatus | null;
  scopeFilter: 'all' | 'local' | 'remote';
  selectedFeatureId: string | null;
  selectedTaskId: string | null;
  viewMode: 'kanban' | 'timeline';
  showDossier: boolean;
  showBlockedCol: boolean;
  railCollapsed: boolean;
  searchQuery: string;
  projectFilter: string;
  releaseFilter: string;
  showArchived: boolean;
  canSendMessage: boolean;
  canUpdateContext: boolean;
  hasAttachedContext: boolean;
}

const state: UiState = {
  snapshot: { features: [], tasks: [], runs: [] },
  actor: null,
  syncConfig: null,
  remoteStatus: null,
  scopeFilter: 'all',
  selectedFeatureId: null,
  selectedTaskId: null,
  viewMode: 'kanban',
  showDossier: false,
  showBlockedCol: false,
  railCollapsed: false,
  searchQuery: '',
  projectFilter: '',
  releaseFilter: '',
  showArchived: false,
  canSendMessage: false,
  canUpdateContext: false,
  hasAttachedContext: false,
};

let draggingTaskId: string | null = null;
const runtimeMode = detectRuntimeMode();
const isBrowserMode = runtimeMode === 'browser';
const app = isBrowserMode ? null : new App({ name: 'Storyline', version: '1.0.0' }, {});
const browserClient = isBrowserMode ? new BrowserHttpClient() : null;

let browserAuthRequired = false;
let browserServerAuthRequired = false;
let browserSseConnected = false;
let browserConnectionError: string | null = null;
let browserSessionModalOpen = false;
let unsubscribeBrowserEvents: (() => void) | null = null;

function stopBrowserEventSubscription(): void {
  if (unsubscribeBrowserEvents) {
    unsubscribeBrowserEvents();
    unsubscribeBrowserEvents = null;
  }
  browserSseConnected = false;
}

function restartBrowserEventSubscription(): void {
  if (!isBrowserMode || !browserClient) return;
  stopBrowserEventSubscription();
  const session = browserClient.getSessionConfig();
  unsubscribeBrowserEvents = subscribeBoardEvents(
    () => {
      if (!browserAuthRequired) {
        void reloadBoardSnapshot();
      }
    },
    {
      token: session.token,
      debounceMs: 300,
      onStatusChange: (connected) => {
        if (browserSseConnected !== connected) {
          browserSseConnected = connected;
          renderTopbarSyncStatus();
        }
      },
    },
  );
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function splitLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

let toastTimer: number | null = null;
function showToastMessage(message: string): void {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = message;
  el.classList.remove('hidden');
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.classList.add('hidden'), 3200);
}

function fallbackCopyWithExecCommand(text: string): boolean {
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', 'true');
  textarea.style.position = 'fixed';
  textarea.style.left = '-9999px';
  textarea.style.top = '0';
  document.body.appendChild(textarea);
  textarea.focus();
  textarea.select();
  let copied = false;
  try {
    copied = document.execCommand('copy');
  } catch {
    copied = false;
  }
  document.body.removeChild(textarea);
  return copied;
}

function openManualCopyFallbackModal(text: string, label: string): void {
  const dialog = openModalDialog(`
    <h3 class="modal-title">${escapeHtml(label)}</h3>
    <p style="color:var(--text-2);margin:0 0 8px;">当前沙箱禁止自动写入剪贴板，已为你全选下方内容，直接按 <code>Ctrl+C</code> 复制：</p>
    <div class="form-field" style="margin-bottom:0;">
      <textarea id="manual-copy-box" readonly style="min-height:84px;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;">${escapeHtml(text)}</textarea>
    </div>
    <div class="modal-actions">
      <button id="m-close" class="btn btn-primary">关闭</button>
    </div>
  `);
  const box = dialog.querySelector('#manual-copy-box') as HTMLTextAreaElement | null;
  if (box) {
    box.focus();
    box.select();
  }
  dialog.querySelector('#m-close')?.addEventListener('click', closeModalDialog);
}

async function copyTextToClipboard(
  text: string,
  okMessage: string,
  fallbackTitle = '手动复制内容',
): Promise<void> {
  if (isBrowserMode) {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        showToastMessage(okMessage);
        return;
      }
    } catch {
      // Fall through to execCommand fallback (e.g., non-HTTPS LAN IP).
    }
    if (fallbackCopyWithExecCommand(text)) {
      showToastMessage(okMessage);
      return;
    }
    openManualCopyFallbackModal(text, fallbackTitle);
    return;
  }

  // Try execCommand synchronously first while still inside user gesture stack (works in many sandboxed iframes).
  if (fallbackCopyWithExecCommand(text)) {
    showToastMessage(okMessage);
    return;
  }
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      showToastMessage(okMessage);
      return;
    }
  } catch {
    // Fall through to manual copy modal.
  }
  openManualCopyFallbackModal(text, fallbackTitle);
}

function getFeatureScope(feature: FeatureRecord): StorageScope {
  return feature.scope === 'remote' ? 'remote' : 'local';
}

function isRemoteConfigured(): boolean {
  return Boolean(
    state.remoteStatus?.configured || (state.syncConfig?.enabled && state.syncConfig?.serverUrl),
  );
}

function isRemoteConnected(): boolean {
  return Boolean(state.remoteStatus?.configured && state.remoteStatus.connected);
}

function collectDistinctTaskReleases(): string[] {
  return Array.from(
    new Set(
      state.snapshot.tasks
        .map((task) => (task.release ?? '').trim())
        .filter(Boolean),
    ),
  ).sort((a, b) => b.localeCompare(a, undefined, { numeric: true, sensitivity: 'base' }));
}

function getVisibleFeatureTasks(featureId: string): TaskRecord[] {
  const releaseFilter = state.releaseFilter;
  return state.snapshot.tasks.filter((task) => {
    if (task.featureId !== featureId) return false;
    if (releaseFilter && (task.release ?? '') !== releaseFilter) return false;
    return true;
  });
}

function getFilteredFeatures(): FeatureRecord[] {
  const q = state.searchQuery.trim().toLowerCase();
  const releaseFilter = state.releaseFilter;
  const featureIdsMatchingRelease = releaseFilter
    ? new Set(
        state.snapshot.tasks
          .filter((task) => (task.release ?? '') === releaseFilter)
          .map((task) => task.featureId),
      )
    : null;

  return state.snapshot.features.filter((feature) => {
    if (!state.showArchived && feature.archived) return false;
    if (state.scopeFilter !== 'all' && getFeatureScope(feature) !== state.scopeFilter) return false;
    if (state.projectFilter && feature.project !== state.projectFilter) return false;
    if (featureIdsMatchingRelease && !featureIdsMatchingRelease.has(feature.id)) return false;
    if (!q) return true;
    return (
      feature.title.toLowerCase().includes(q) ||
      feature.project.toLowerCase().includes(q) ||
      feature.spec.toLowerCase().includes(q)
    );
  });
}

function getSelectedFeature(): FeatureRecord | null {
  const visible = getFilteredFeatures();
  const exact = state.snapshot.features.find((item) => item.id === state.selectedFeatureId);
  if (exact && visible.some((item) => item.id === exact.id)) {
    return exact;
  }
  return visible[0] ?? null;
}

function getRunsForTask(taskId: string): RunRecord[] {
  return state.snapshot.runs.filter((run) => run.taskId === taskId);
}

function sortColumnTasks(tasks: TaskRecord[]): TaskRecord[] {
  return [...tasks].sort(
    (a, b) => a.order - b.order || b.updatedAt.localeCompare(a.updatedAt),
  );
}

function isLocalRun(run: RunRecord): boolean {
  return (
    (!run.machineId || run.machineId === state.actor?.machineId) &&
    (!run.ownerId || run.ownerId === state.actor?.userId)
  );
}

function isActorContext(value: unknown): value is ActorContext {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    typeof (value as { userId?: unknown }).userId === 'string'
  );
}

function isPublicSyncServerConfig(value: unknown): value is PublicSyncServerConfig {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    typeof (value as { enabled?: unknown }).enabled === 'boolean' &&
    typeof (value as { serverUrl?: unknown }).serverUrl === 'string' &&
    typeof (value as { hasToken?: unknown }).hasToken === 'boolean'
  );
}

function isRemoteConnectionStatus(value: unknown): value is RemoteConnectionStatus {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    typeof (value as { configured?: unknown }).configured === 'boolean' &&
    typeof (value as { connected?: unknown }).connected === 'boolean' &&
    typeof (value as { serverUrl?: unknown }).serverUrl === 'string'
  );
}

function upsertEntityById<T extends { id: string; deletedAt?: string | null }>(
  list: T[],
  item: T,
  prepend = false,
): void {
  const idx = list.findIndex((existing) => existing.id === item.id);
  if (item.deletedAt) {
    if (idx >= 0) list.splice(idx, 1);
    return;
  }
  if (idx >= 0) {
    list[idx] = item;
  } else if (prepend) {
    list.unshift(item);
  } else {
    list.push(item);
  }
}

function validateUiSelection(requestedFeatureId?: string | null): void {
  if (
    requestedFeatureId &&
    state.snapshot.features.some((item) => item.id === requestedFeatureId)
  ) {
    state.selectedFeatureId = requestedFeatureId;
  } else if (
    !state.selectedFeatureId ||
    !state.snapshot.features.some((item) => item.id === state.selectedFeatureId)
  ) {
    const firstActive =
      state.snapshot.features.find((f) => !f.archived) ?? state.snapshot.features[0];
    state.selectedFeatureId = firstActive?.id ?? null;
  }
  if (
    state.selectedTaskId &&
    !state.snapshot.tasks.some((item) => item.id === state.selectedTaskId)
  ) {
    state.selectedTaskId = null;
  }
}

function applyServerPayload(data: unknown): void {
  if (!data || typeof data !== 'object') return;
  const obj = data as Record<string, unknown>;
  let metaMutated = false;

  if (isActorContext(obj.actor)) {
    state.actor = obj.actor;
    metaMutated = true;
  }

  if (isPublicSyncServerConfig(obj.syncConfig)) {
    state.syncConfig = obj.syncConfig;
    metaMutated = true;
  }

  if (isRemoteConnectionStatus(obj.remoteStatus)) {
    state.remoteStatus = obj.remoteStatus;
    metaMutated = true;
  }

  const snap = (obj.snapshot as BoardSnapshot | undefined) ?? (obj as unknown as BoardSnapshot);
  if (Array.isArray(snap.features) && Array.isArray(snap.tasks) && Array.isArray(snap.runs)) {
    state.snapshot = snap;
    const requestedId =
      typeof obj.selectedFeatureId === 'string' ? obj.selectedFeatureId : null;
    validateUiSelection(requestedId);
    renderStorylineApp();
    return;
  }

  let mutated = false;

  if (typeof obj.deletedLocalFeatureId === 'string') {
    const deletedLocalFeatureId = obj.deletedLocalFeatureId;
    state.snapshot.features = state.snapshot.features.filter((f) => f.id !== deletedLocalFeatureId);
    state.snapshot.tasks = state.snapshot.tasks.filter((t) => t.featureId !== deletedLocalFeatureId);
    state.snapshot.runs = state.snapshot.runs.filter((r) => r.featureId !== deletedLocalFeatureId);
    if (state.selectedFeatureId === deletedLocalFeatureId) {
      const publishedFeature =
        obj.feature &&
        typeof obj.feature === 'object' &&
        typeof (obj.feature as FeatureRecord).id === 'string'
          ? (obj.feature as FeatureRecord)
          : null;
      state.selectedFeatureId = publishedFeature?.id ?? null;
      state.selectedTaskId = null;
    }
    mutated = true;
  }

  if (
    obj.feature &&
    typeof obj.feature === 'object' &&
    typeof (obj.feature as FeatureRecord).id === 'string'
  ) {
    upsertEntityById(state.snapshot.features, obj.feature as FeatureRecord, true);
    mutated = true;
  }

  if (
    obj.task &&
    typeof obj.task === 'object' &&
    typeof (obj.task as TaskRecord).id === 'string'
  ) {
    upsertEntityById(state.snapshot.tasks, obj.task as TaskRecord, true);
    mutated = true;
  }

  if (Array.isArray(obj.tasks)) {
    for (const item of obj.tasks) {
      if (item && typeof item === 'object' && typeof (item as TaskRecord).id === 'string') {
        upsertEntityById(state.snapshot.tasks, item as TaskRecord, false);
        mutated = true;
      }
    }
  }

  if (Array.isArray(obj.reindexedTasks)) {
    for (const item of obj.reindexedTasks) {
      if (item && typeof item === 'object' && typeof (item as TaskRecord).id === 'string') {
        upsertEntityById(state.snapshot.tasks, item as TaskRecord, false);
        mutated = true;
      }
    }
  }

  if (
    obj.run &&
    typeof obj.run === 'object' &&
    typeof (obj.run as RunRecord).id === 'string'
  ) {
    upsertEntityById(state.snapshot.runs, obj.run as RunRecord, true);
    mutated = true;
  }

  if (Array.isArray(obj.runs)) {
    for (const item of obj.runs) {
      if (item && typeof item === 'object' && typeof (item as RunRecord).id === 'string') {
        upsertEntityById(state.snapshot.runs, item as RunRecord, false);
        mutated = true;
      }
    }
  }

  if (Array.isArray(obj.updatedRuns)) {
    for (const item of obj.updatedRuns) {
      if (item && typeof item === 'object' && typeof (item as RunRecord).id === 'string') {
        upsertEntityById(state.snapshot.runs, item as RunRecord, false);
        mutated = true;
      }
    }
  }

  if (obj.deleted === true) {
    if (typeof obj.deletedFeatureId === 'string') {
      const deletedFeatureId = obj.deletedFeatureId;
      state.snapshot.features = state.snapshot.features.filter((f) => f.id !== deletedFeatureId);
      state.snapshot.tasks = state.snapshot.tasks.filter((t) => t.featureId !== deletedFeatureId);
      state.snapshot.runs = state.snapshot.runs.filter((r) => r.featureId !== deletedFeatureId);
      mutated = true;
    }
    if (typeof obj.deletedTaskId === 'string') {
      const deletedTaskId = obj.deletedTaskId;
      state.snapshot.tasks = state.snapshot.tasks.filter((t) => t.id !== deletedTaskId);
      state.snapshot.runs = state.snapshot.runs.filter((r) => r.taskId !== deletedTaskId);
      mutated = true;
    }
    if (typeof obj.deletedRunId === 'string') {
      const deletedRunId = obj.deletedRunId;
      state.snapshot.runs = state.snapshot.runs.filter((r) => r.id !== deletedRunId);
      mutated = true;
    }
  }

  if (mutated || metaMutated) {
    validateUiSelection();
    renderStorylineApp();
  }
}

async function invokeStorylineTool(
  name: string,
  args: Record<string, unknown> = {},
): Promise<Record<string, unknown> | null> {
  if (isBrowserMode) {
    if (!browserClient) return null;
    try {
      const result = await browserClient.callTool(name, args);
      if (result.isError) {
        const errObj = (
          result.structuredContent as { error?: { code?: string; message?: string } } | undefined
        )?.error;
        if (errObj?.code === 'VERSION_CONFLICT') {
          showToastMessage('数据已被其他会话更新，正在自动刷新看板…');
          await reloadBoardSnapshot();
          return null;
        }
        showToastMessage(errObj?.message || `调用失败: ${name}`);
        return null;
      }
      browserAuthRequired = false;
      browserConnectionError = null;
      const structured = (result.structuredContent ?? null) as Record<string, unknown> | null;
      if (structured) applyServerPayload(structured);
      return structured;
    } catch (err) {
      if (isBrowserAuthRequiredError(err)) {
        browserAuthRequired = true;
        browserConnectionError = null;
        stopBrowserEventSubscription();
        renderStorylineApp();
        showToastMessage('需要有效的访问令牌 Token');
        if (!browserSessionModalOpen) {
          openBrowserSessionModal('auth_required');
        }
        return null;
      }
      browserConnectionError = err instanceof Error ? err.message : String(err);
      renderStorylineApp();
      showToastMessage(`请求异常: ${browserConnectionError}`);
      return null;
    }
  }

  if (!app) return null;
  try {
    const result = await app.callServerTool({ name, arguments: args });
    if (result.isError) {
      const errCode = (
        result.structuredContent as { error?: { code?: string } } | undefined
      )?.error?.code;
      if (errCode === 'VERSION_CONFLICT') {
        showToastMessage('数据已被其他会话更新，正在自动刷新看板…');
        await reloadBoardSnapshot();
        return null;
      }
      showToastMessage(`调用失败: ${name}`);
      return null;
    }
    const structured = (result.structuredContent ?? null) as Record<string, unknown> | null;
    if (structured) applyServerPayload(structured);
    return structured;
  } catch (err) {
    showToastMessage(`工具异常: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

async function reloadBoardSnapshot(): Promise<void> {
  await invokeStorylineTool('get_board_snapshot', {});
}

async function triggerRunsStatusSync(): Promise<void> {
  const res = await invokeStorylineTool('sync_runs_status', {});
  const report = res?.syncReport as
    | { available?: boolean; checked?: number; updated?: number; reason?: string }
    | undefined;
  if (!report) return;
  if (!report.available) {
    showToastMessage(report.reason || '当前宿主未提供本地会话状态接口');
    return;
  }
  if (report.checked === 0) {
    showToastMessage('当前没有 running 状态的会话需要同步');
  } else {
    showToastMessage(`已检查 ${report.checked} 个会话，自动完成 ${report.updated} 个`);
  }
}

function openModalDialog(html: string): HTMLElement {
  const backdrop = document.getElementById('modal-backdrop')!;
  const dialog = document.getElementById('modal-dialog')!;
  dialog.innerHTML = html;
  backdrop.classList.remove('hidden');
  backdrop.onclick = (event) => {
    if (event.target === backdrop) closeModalDialog();
  };
  return dialog;
}

function closeModalDialog(): void {
  browserSessionModalOpen = false;
  document.getElementById('modal-backdrop')?.classList.add('hidden');
}

function openConfirmDangerModal(options: {
  title: string;
  bodyHtml: string;
  confirmLabel: string;
  onConfirm: () => Promise<void>;
}): void {
  const dialog = openModalDialog(`
    <h3 class="modal-title">${escapeHtml(options.title)}</h3>
    <p style="color:var(--text-2);margin:0 0 12px;">${options.bodyHtml}</p>
    <div class="modal-actions">
      <button id="m-cancel" class="btn btn-ghost">取消</button>
      <button id="m-confirm" class="btn btn-primary" style="background:var(--danger);border-color:var(--danger);">${escapeHtml(options.confirmLabel)}</button>
    </div>
  `);
  dialog.querySelector('#m-cancel')?.addEventListener('click', closeModalDialog);
  dialog.querySelector('#m-confirm')?.addEventListener('click', async () => {
    closeModalDialog();
    await options.onConfirm();
  });
}

function openFeatureEditorModal(existing?: FeatureRecord): void {
  const isEdit = Boolean(existing);
  const canUseRemote = isRemoteConnected();
  const defaultScope: StorageScope =
    state.scopeFilter === 'remote' && canUseRemote ? 'remote' : 'local';
  const distinctProjects = Array.from(
    new Set(state.snapshot.features.map((f) => f.project).filter(Boolean)),
  ).sort((a, b) => a.localeCompare(b));
  const projectDatalist = distinctProjects
    .map((p) => `<option value="${escapeHtml(p)}"></option>`)
    .join('');

  const scopeSelectorHtml =
    isEdit || isBrowserMode
      ? ''
      : `
      <div class="form-field">
        <label>存储范围</label>
        <div class="scope-choice-group">
          <label class="scope-choice-option">
            <input type="radio" name="f-scope" value="local" ${defaultScope === 'local' ? 'checked' : ''} />
            <span>
              <span class="scope-choice-title">本地私有</span>
              <span class="scope-choice-desc">仅保存在本机，随时可发布到共享</span>
            </span>
          </label>
          <label class="scope-choice-option ${canUseRemote ? '' : 'disabled'}">
            <input type="radio" name="f-scope" value="remote" ${defaultScope === 'remote' ? 'checked' : ''} ${canUseRemote ? '' : 'disabled'} />
            <span>
              <span class="scope-choice-title">团队共享</span>
              <span class="scope-choice-desc">同步至远端共享服务器</span>
            </span>
          </label>
        </div>
        ${
          canUseRemote
            ? ''
            : `<div class="scope-hint">未连接共享服务器，暂不可直接创建共享故事线（可先在顶部「同步设置」中配置）。</div>`
        }
      </div>
    `;

  const dialog = openModalDialog(`
    <h3 class="modal-title">${isEdit ? '编辑故事线档案 (L1)' : '新建功能故事线 (L1)'}</h3>
    ${scopeSelectorHtml}
    <div class="form-field">
      <label>功能名称</label>
      <input id="f-title" placeholder="例如：订单退款与风控校验" value="${escapeHtml(existing?.title ?? '')}" />
    </div>
    <div class="form-field">
      <label>产品 / 项目（可选）</label>
      <input id="f-project" list="project-suggestions" placeholder="例如：web-app / cli-tool" value="${escapeHtml(existing?.project ?? state.projectFilter)}" />
      <datalist id="project-suggestions">${projectDatalist}</datalist>
    </div>
    <div class="form-field">
      <label>当前规格说明 (Spec)</label>
      <textarea id="f-spec" placeholder="一句话说清核心目标与边界...">${escapeHtml(existing?.spec ?? '')}</textarea>
    </div>
    <div class="form-field">
      <label>关键设计决策（每行一条，后续迭代自动注入）</label>
      <textarea id="f-decisions">${escapeHtml((existing?.decisions ?? []).join('\n'))}</textarea>
    </div>
    <div class="form-field">
      <label>核心文件清单（每行一个路径）</label>
      <textarea id="f-files">${escapeHtml((existing?.keyFiles ?? []).join('\n'))}</textarea>
    </div>
    <div class="modal-actions" style="justify-content:${isEdit ? 'space-between' : 'flex-end'};">
      ${isEdit ? `<button id="m-delete-feature" class="btn btn-danger">删除故事线</button>` : ''}
      <div style="display:flex;gap:8px;">
        <button id="m-cancel" class="btn btn-ghost">取消</button>
        <button id="m-save" class="btn btn-primary">保存</button>
      </div>
    </div>
  `);

  dialog.querySelector('#m-cancel')?.addEventListener('click', closeModalDialog);
  dialog.querySelector('#m-delete-feature')?.addEventListener('click', () => {
    if (!existing) return;
    closeModalDialog();
    openDeleteFeatureConfirmModal(existing);
  });
  dialog.querySelector('#m-save')?.addEventListener('click', async () => {
    const title = (dialog.querySelector('#f-title') as HTMLInputElement).value.trim();
    if (!title) {
      showToastMessage('请填写功能名称');
      return;
    }
    const project = (dialog.querySelector('#f-project') as HTMLInputElement).value.trim();
    const spec = (dialog.querySelector('#f-spec') as HTMLTextAreaElement).value;
    const decisions = splitLines(
      (dialog.querySelector('#f-decisions') as HTMLTextAreaElement).value,
    );
    const keyFiles = splitLines((dialog.querySelector('#f-files') as HTMLTextAreaElement).value);
    const chosenScopeInput = dialog.querySelector(
      'input[name="f-scope"]:checked',
    ) as HTMLInputElement | null;
    const scope: StorageScope = isBrowserMode
      ? 'remote'
      : chosenScopeInput?.value === 'remote' && canUseRemote
        ? 'remote'
        : 'local';
    closeModalDialog();

    if (existing) {
      const res = await invokeStorylineTool('update_feature', {
        featureId: existing.id,
        title,
        project,
        spec,
        decisions,
        keyFiles,
        expectedVersion: existing.version,
      });
      if (res) showToastMessage('已更新故事线档案');
    } else {
      const res = await invokeStorylineTool('create_feature', {
        title,
        project,
        spec,
        decisions,
        keyFiles,
        scope,
      });
      if (res) {
        const created = res.feature as FeatureRecord | undefined;
        if (created?.id) {
          if (state.scopeFilter !== 'all' && state.scopeFilter !== getFeatureScope(created)) {
            state.scopeFilter = 'all';
          }
          state.selectedFeatureId = created.id;
          renderStorylineApp();
        }
        showToastMessage(
          isBrowserMode
            ? '已新建故事线'
            : scope === 'remote'
              ? '已新建团队共享故事线'
              : '已新建本地私有故事线',
        );
      }
    }
  });
}

function openPublishFeatureConfirmModal(feature: FeatureRecord): void {
  const taskCount = state.snapshot.tasks.filter((t) => t.featureId === feature.id).length;
  const runCount = state.snapshot.runs.filter((r) => r.featureId === feature.id).length;
  const dialog = openModalDialog(`
    <h3 class="modal-title">发布故事线到团队共享？</h3>
    <p style="color:var(--text-2);margin:0 0 12px;">
      将把本地故事线 <strong>${escapeHtml(feature.title)}</strong> 及其下 <strong>${taskCount}</strong> 个迭代任务与 <strong>${runCount}</strong> 条会话记录上传到远端共享服务器，并移除本地私有副本。
    </p>
    <div class="modal-actions">
      <button id="m-cancel" class="btn btn-ghost">取消</button>
      <button id="m-publish" class="btn btn-primary">确认发布</button>
    </div>
  `);
  dialog.querySelector('#m-cancel')?.addEventListener('click', closeModalDialog);
  dialog.querySelector('#m-publish')?.addEventListener('click', async () => {
    const publishBtn = dialog.querySelector('#m-publish') as HTMLButtonElement | null;
    if (publishBtn) {
      publishBtn.disabled = true;
      publishBtn.textContent = '发布中…';
    }
    const res = await invokeStorylineTool('publish_feature_to_remote', {
      featureId: feature.id,
    });
    closeModalDialog();
    if (res) {
      const published = res.feature as FeatureRecord | undefined;
      if (state.scopeFilter === 'local') {
        state.scopeFilter = 'all';
      }
      if (published?.id) {
        state.selectedFeatureId = published.id;
        state.selectedTaskId = null;
      }
      renderStorylineApp();
      showToastMessage(`已发布到团队共享：${feature.title}`);
    }
  });
}

function openBrowserSessionModal(reason: 'manual' | 'auth_required' = 'manual'): void {
  if (!browserClient) return;
  const session = browserClient.getSessionConfig();
  const hasSavedToken = Boolean(session.token);
  const needAuthNotice = reason === 'auth_required' || browserAuthRequired;
  const statusBannerHtml = needAuthNotice
    ? `<div class="sync-test-result error">此同步服务器开启了访问验证，请输入有效的访问令牌 Token 后保存。</div>`
    : browserServerAuthRequired
      ? `<div class="sync-test-result ok">已连接到同步服务器（服务端已开启 Token 鉴权）。</div>`
      : `<div class="sync-test-result">当前服务地址：${escapeHtml(window.location.origin)}（服务端未开启鉴权）</div>`;

  browserSessionModalOpen = true;
  const dialog = openModalDialog(`
    <h3 class="modal-title">连接与身份设置</h3>
    ${statusBannerHtml}
    <div class="form-field">
      <label>访问令牌 Token${browserServerAuthRequired || needAuthNotice ? '（必填）' : '（可选）'}</label>
      <input
        id="web-token"
        type="password"
        autocomplete="off"
        placeholder="${hasSavedToken ? '已保存（留空保持不变）' : '若服务端开启鉴权，请填写 Bearer Token'}"
      />
      ${
        hasSavedToken
          ? `<label class="sync-inline-check">
               <input id="web-clear-token" type="checkbox" />
               <span>清除已保存的 Token</span>
             </label>`
          : ''
      }
    </div>
    <div class="sync-form-row">
      <div class="form-field">
        <label>协作昵称</label>
        <input id="web-display-name" placeholder="例如：Alice" value="${escapeHtml(session.displayName)}" />
      </div>
      <div class="form-field">
        <label>用户 ID（可选）</label>
        <input id="web-user-id" placeholder="留空自动使用昵称或设备 ID" value="${escapeHtml(session.userId)}" />
      </div>
    </div>
    <div class="modal-actions">
      <button id="m-cancel" type="button" class="btn btn-ghost">取消</button>
      <button id="m-web-save" type="button" class="btn btn-primary">保存并连接</button>
    </div>
  `);

  const tokenInput = dialog.querySelector('#web-token') as HTMLInputElement;
  const clearTokenInput = dialog.querySelector('#web-clear-token') as HTMLInputElement | null;
  const displayNameInput = dialog.querySelector('#web-display-name') as HTMLInputElement;
  const userIdInput = dialog.querySelector('#web-user-id') as HTMLInputElement;
  const saveBtn = dialog.querySelector('#m-web-save') as HTMLButtonElement;

  if (clearTokenInput) {
    tokenInput.addEventListener('input', () => {
      if (tokenInput.value.trim()) {
        clearTokenInput.checked = false;
      }
    });
  }

  dialog.querySelector('#m-cancel')?.addEventListener('click', closeModalDialog);

  const handleSaveSession = async (): Promise<void> => {
    const enteredToken = tokenInput.value.trim();
    const clearToken = Boolean(clearTokenInput?.checked);
    const nextToken = clearToken ? '' : enteredToken || session.token;
    const nextDisplayName = displayNameInput.value.trim();
    const nextUserId = userIdInput.value.trim();

    saveBtn.disabled = true;
    saveBtn.textContent = '连接中…';
    try {
      browserClient.setSessionConfig({
        token: nextToken,
        displayName: nextDisplayName,
        userId: nextUserId,
      });
      state.actor = browserClient.getActorContext();
      closeModalDialog();
      await reloadBoardSnapshot();
      if (!browserAuthRequired && !browserConnectionError) {
        restartBrowserEventSubscription();
        showToastMessage('已保存连接与身份设置');
      }
    } finally {
      saveBtn.disabled = false;
      saveBtn.textContent = '保存并连接';
    }
  };

  saveBtn.addEventListener('click', () => {
    void handleSaveSession();
  });
  tokenInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      void handleSaveSession();
    }
  });

  if (needAuthNotice) {
    tokenInput.focus();
  } else {
    displayNameInput.focus();
  }
}

async function openSyncSettingsModal(): Promise<void> {
  if (!state.syncConfig) {
    await invokeStorylineTool('get_sync_config', {});
  }
  const cfg = state.syncConfig;
  const enabled = Boolean(cfg?.enabled);
  const serverUrl = cfg?.serverUrl ?? '';
  const hasToken = Boolean(cfg?.hasToken);
  const displayName = cfg?.displayName ?? state.actor?.displayName ?? '';
  const userId = cfg?.userId ?? '';

  const dialog = openModalDialog(`
    <h3 class="modal-title">同步设置</h3>
    <label class="sync-toggle-row">
      <span style="font-weight:600;">启用远端共享服务器</span>
      <input id="sync-enabled" type="checkbox" ${enabled ? 'checked' : ''} />
    </label>
    <div class="form-field">
      <label>服务器地址</label>
      <input id="sync-server-url" placeholder="http://127.0.0.1:8787" value="${escapeHtml(serverUrl)}" />
    </div>
    <div class="form-field">
      <label>访问令牌 Token</label>
      <input
        id="sync-token"
        type="password"
        autocomplete="off"
        placeholder="${hasToken ? '已保存（留空保持不变）' : '可选，若服务端开启鉴权请填写 Bearer Token'}"
      />
      ${
        hasToken
          ? `<label class="sync-inline-check">
               <input id="sync-clear-token" type="checkbox" />
               <span>清除已保存的 Token</span>
             </label>`
          : ''
      }
    </div>
    <div class="sync-form-row">
      <div class="form-field">
        <label>协作显示名</label>
        <input id="sync-display-name" placeholder="${escapeHtml(state.actor?.displayName || 'alice')}" value="${escapeHtml(displayName)}" />
      </div>
      <div class="form-field">
        <label>用户 ID（可选）</label>
        <input id="sync-user-id" placeholder="${escapeHtml(state.actor?.userId || '留空自动使用本机账号')}" value="${escapeHtml(userId)}" />
      </div>
    </div>
    <div id="sync-test-result" class="sync-test-result hidden"></div>
    <div class="modal-actions" style="justify-content:space-between;">
      <button id="m-sync-test" type="button" class="btn">测试连接</button>
      <div style="display:flex;gap:8px;">
        <button id="m-cancel" type="button" class="btn btn-ghost">取消</button>
        <button id="m-sync-save" type="button" class="btn btn-primary">保存并同步</button>
      </div>
    </div>
  `);

  const enabledInput = dialog.querySelector('#sync-enabled') as HTMLInputElement;
  const serverUrlInput = dialog.querySelector('#sync-server-url') as HTMLInputElement;
  const tokenInput = dialog.querySelector('#sync-token') as HTMLInputElement;
  const clearTokenInput = dialog.querySelector('#sync-clear-token') as HTMLInputElement | null;
  const displayNameInput = dialog.querySelector('#sync-display-name') as HTMLInputElement;
  const userIdInput = dialog.querySelector('#sync-user-id') as HTMLInputElement;
  const testResultEl = dialog.querySelector('#sync-test-result') as HTMLDivElement;
  const testBtn = dialog.querySelector('#m-sync-test') as HTMLButtonElement;
  const saveBtn = dialog.querySelector('#m-sync-save') as HTMLButtonElement;

  const setTestResult = (kind: 'ok' | 'error' | 'info', message: string): void => {
    testResultEl.classList.remove('hidden', 'ok', 'error');
    if (kind === 'ok' || kind === 'error') {
      testResultEl.classList.add(kind);
    }
    testResultEl.textContent = message;
  };

  if (clearTokenInput) {
    tokenInput.addEventListener('input', () => {
      if (tokenInput.value.trim()) {
        clearTokenInput.checked = false;
      }
    });
  }

  dialog.querySelector('#m-cancel')?.addEventListener('click', closeModalDialog);

  testBtn.addEventListener('click', async () => {
    const urlVal = serverUrlInput.value.trim();
    const tokenVal = tokenInput.value.trim();
    if (!urlVal) {
      setTestResult('error', '请先填写服务器地址');
      return;
    }
    testBtn.disabled = true;
    testBtn.textContent = '测试中…';
    setTestResult('info', '正在测试连接…');
    try {
      const payload: Record<string, unknown> = { serverUrl: urlVal };
      if (tokenVal) {
        payload.token = tokenVal;
      }
      const res = await invokeStorylineTool('test_sync_connection', payload);
      if (res && res.ok === true) {
        const authHint = res.authRequired ? '（已通过 Token 鉴权）' : '（服务端未开启鉴权）';
        setTestResult('ok', `连接成功 ${authHint}`);
      } else {
        const errMsg = typeof res?.error === 'string' && res.error ? res.error : '无法连接服务器';
        setTestResult('error', `连接失败：${errMsg}`);
      }
    } finally {
      testBtn.disabled = false;
      testBtn.textContent = '测试连接';
    }
  });

  saveBtn.addEventListener('click', async () => {
    const nextEnabled = enabledInput.checked;
    const nextServerUrl = serverUrlInput.value.trim();
    const nextToken = tokenInput.value.trim();
    const clearToken = Boolean(clearTokenInput?.checked);
    const nextDisplayName = displayNameInput.value.trim();
    const nextUserId = userIdInput.value.trim();

    if (nextEnabled && !nextServerUrl) {
      setTestResult('error', '启用远端共享服务器时请填写服务器地址');
      return;
    }

    saveBtn.disabled = true;
    saveBtn.textContent = '保存中…';
    try {
      const updatePayload: Record<string, unknown> = {
        enabled: nextEnabled,
        serverUrl: nextServerUrl,
        displayName: nextDisplayName,
        userId: nextUserId,
      };
      if (clearToken) {
        updatePayload.clearToken = true;
      } else if (nextToken) {
        updatePayload.token = nextToken;
      }
      const res = await invokeStorylineTool('update_sync_config', updatePayload);
      if (!res) return;
      await reloadBoardSnapshot();
      closeModalDialog();
      if (!nextEnabled) {
        showToastMessage('已切换为仅本地模式');
      } else if (isRemoteConnected()) {
        showToastMessage('已保存同步设置并完成同步');
      } else {
        showToastMessage('已保存同步设置，但远端服务器暂不可达');
      }
    } finally {
      saveBtn.disabled = false;
      saveBtn.textContent = '保存并同步';
    }
  });
}

function openDeleteFeatureConfirmModal(feature: FeatureRecord): void {
  const taskCount = state.snapshot.tasks.filter((t) => t.featureId === feature.id).length;
  const runCount = state.snapshot.runs.filter((r) => r.featureId === feature.id).length;
  openConfirmDangerModal({
    title: '确认删除这条故事线？',
    bodyHtml: `将永久删除 <strong>${escapeHtml(feature.title)}</strong>，连同其下 <strong>${taskCount}</strong> 个迭代任务与 <strong>${runCount}</strong> 条关联会话记录。此操作不可撤销（建议先用顶部「备份」导出 JSON）。`,
    confirmLabel: '确认删除',
    onConfirm: async () => {
      if (state.selectedFeatureId === feature.id) {
        state.selectedFeatureId = null;
        state.selectedTaskId = null;
      }
      await invokeStorylineTool('delete_feature', { featureId: feature.id });
      showToastMessage(`已删除故事线：${feature.title}`);
    },
  });
}

function openTaskEditorModal(
  feature: FeatureRecord,
  options: { existing?: TaskRecord; defaultStatus?: TaskStatus } = {},
): void {
  const existing = options.existing;
  const isEdit = Boolean(existing);
  const selectedStatus = existing?.status ?? options.defaultStatus ?? 'todo';
  const selectedAssignee = existing?.assignee ?? 'agy';

  const statusOptions = ALL_STATUSES.map(
    (s) =>
      `<option value="${s}" ${s === selectedStatus ? 'selected' : ''}>${STATUS_META[s].label}</option>`,
  ).join('');
  const assigneeOptions = ASSIGNEES.map(
    (a) => `<option value="${a}" ${a === selectedAssignee ? 'selected' : ''}>${a}</option>`,
  ).join('');
  const releaseDatalist = collectDistinctTaskReleases()
    .map((r) => `<option value="${escapeHtml(r)}"></option>`)
    .join('');

  const dialog = openModalDialog(`
    <h3 class="modal-title">${isEdit ? `编辑迭代任务 (L2) · ${escapeHtml(existing!.id)}` : `新建迭代任务 (L2) · ${escapeHtml(feature.title)}`}</h3>
    <div class="form-field">
      <label>迭代标题</label>
      <input id="t-title" placeholder="例如：v2 支持按状态筛选导出" value="${escapeHtml(existing?.title ?? '')}" />
    </div>
    <div class="form-field">
      <label>需求描述</label>
      <textarea id="t-desc" placeholder="本次迭代具体目标与验收标准...">${escapeHtml(existing?.description ?? '')}</textarea>
    </div>
    <div class="form-field">
      <label>放入列</label>
      <select id="t-status">${statusOptions}</select>
    </div>
    <div class="form-field">
      <label>指派对象</label>
      <select id="t-assignee">${assigneeOptions}</select>
    </div>
    <div class="form-field">
      <label>负责人（可选）</label>
      <input id="t-owner" placeholder="例如：${escapeHtml(state.actor?.displayName || 'alice')}（留空不指定）" value="${escapeHtml(existing?.owner ?? '')}" />
    </div>
    <div class="form-field">
      <label>版本（可选）</label>
      <input id="t-release" list="release-suggestions" placeholder="可选，如 v7.1.0" value="${escapeHtml(existing?.release ?? state.releaseFilter)}" />
      <datalist id="release-suggestions">${releaseDatalist}</datalist>
    </div>
    <div class="modal-actions">
      <button id="m-cancel" class="btn btn-ghost">取消</button>
      <button id="m-save" class="btn btn-primary">${isEdit ? '保存修改' : '创建任务'}</button>
    </div>
  `);

  dialog.querySelector('#m-cancel')?.addEventListener('click', closeModalDialog);
  dialog.querySelector('#m-save')?.addEventListener('click', async () => {
    const title = (dialog.querySelector('#t-title') as HTMLInputElement).value.trim();
    if (!title) {
      showToastMessage('请填写迭代标题');
      return;
    }
    const description = (dialog.querySelector('#t-desc') as HTMLTextAreaElement).value;
    const status = (dialog.querySelector('#t-status') as HTMLSelectElement).value as TaskStatus;
    const assignee = (dialog.querySelector('#t-assignee') as HTMLSelectElement).value as AssigneeKind;
    const owner = (dialog.querySelector('#t-owner') as HTMLInputElement).value.trim();
    const release = (dialog.querySelector('#t-release') as HTMLInputElement).value.trim();
    closeModalDialog();

    if (existing) {
      const res = await invokeStorylineTool('update_task', {
        taskId: existing.id,
        title,
        description,
        status,
        assignee,
        owner,
        release,
        expectedVersion: existing.version,
      });
      if (res) showToastMessage('已更新迭代任务');
    } else {
      const res = await invokeStorylineTool('create_task', {
        featureId: feature.id,
        title,
        description,
        status,
        assignee,
        owner,
        release,
      });
      if (res) showToastMessage('已创建迭代任务');
    }
  });
}

function openRecordSummaryModal(
  task: TaskRecord,
  presetStatus: TaskStatus = 'done',
  isTransitionPrompt = false,
): void {
  const statusOptions = ALL_STATUSES.map(
    (s) =>
      `<option value="${s}" ${s === presetStatus ? 'selected' : ''}>${STATUS_META[s].label}</option>`,
  ).join('');

  const dialog = openModalDialog(`
    <h3 class="modal-title">${isTransitionPrompt ? `进入「${STATUS_META[presetStatus].short}」· 沉淀本次迭代摘要` : `记录迭代摘要 · ${escapeHtml(task.title)}`}</h3>
    <div class="form-field">
      <label>本次改动摘要（将自动注入下次迭代的 Context Pack）</label>
      <textarea id="s-summary" placeholder="改了什么逻辑、验证结果、注意事项...">${escapeHtml(task.summary)}</textarea>
    </div>
    <div class="form-field">
      <label>关联 Git Commit（可选）</label>
      <input id="s-commit" placeholder="例如：9f3c2a1" value="${escapeHtml(task.commitHash)}" />
    </div>
    <div class="form-field">
      <label>追加新设计决策到 Storyline（每行一条，可选）</label>
      <textarea id="s-decisions" placeholder="例如：退款幂等键必须使用 orderId + attemptNo"></textarea>
    </div>
    <div class="form-field">
      <label>追加核心文件到 Storyline（每行一个，可选）</label>
      <textarea id="s-files" placeholder="src/orders/refund.ts"></textarea>
    </div>
    <div class="form-field">
      <label>任务状态</label>
      <select id="s-status">${statusOptions}</select>
    </div>
    <div class="modal-actions">
      <button id="m-cancel" class="btn btn-ghost">${isTransitionPrompt ? '跳过，仅移动' : '取消'}</button>
      <button id="m-save" class="btn btn-primary">保存摘要</button>
    </div>
  `);

  dialog.querySelector('#m-cancel')?.addEventListener('click', closeModalDialog);
  dialog.querySelector('#m-save')?.addEventListener('click', async () => {
    const summary = (dialog.querySelector('#s-summary') as HTMLTextAreaElement).value.trim();
    if (!summary) {
      showToastMessage('请填写本次改动摘要');
      return;
    }
    const commitHash = (dialog.querySelector('#s-commit') as HTMLInputElement).value.trim();
    const newDecisions = splitLines(
      (dialog.querySelector('#s-decisions') as HTMLTextAreaElement).value,
    );
    const newKeyFiles = splitLines(
      (dialog.querySelector('#s-files') as HTMLTextAreaElement).value,
    );
    const nextStatus = (dialog.querySelector('#s-status') as HTMLSelectElement).value;
    closeModalDialog();
    const res = await invokeStorylineTool('record_iteration_summary', {
      taskId: task.id,
      summary,
      commitHash,
      newDecisions,
      newKeyFiles,
      nextStatus,
      expectedVersion: task.version,
    });
    if (res) showToastMessage('已沉淀迭代摘要');
  });
}

function buildAiPrecipitationPrompt(
  feature: FeatureRecord,
  task: TaskRecord,
  nextStatus: TaskStatus,
  extraHint = '',
): string {
  return [
    `请帮我把本次迭代结果自动沉淀到 Storyline：`,
    `- Storyline: ${feature.title} (\`${feature.id}\`)`,
    `- Task: ${task.title} (\`${task.id}\`)`,
    `- 目标状态: \`${nextStatus}\``,
    extraHint ? `- 补充关注点: ${extraHint}` : '',
    '',
    `请结合当前对话上下文以及本地 Git 变更（如 \`git status\` / \`git log -1\`），自动提炼并调用 \`storyline_storyline\` 的 \`record_iteration_summary\` 写回：`,
    `1. \`summary\`：精炼改动摘要（改了什么、验证结果、后续迭代注意事项）`,
    `2. \`commitHash\`：关联提交哈希（如有）`,
    `3. \`newDecisions\` / \`newKeyFiles\`：值得长期保留的新设计决策与核心文件（如有）`,
    `4. \`nextStatus\`：设为 \`${nextStatus}\``,
  ]
    .filter(Boolean)
    .join('\n');
}

async function sendAiPrecipitationRequest(
  feature: FeatureRecord,
  task: TaskRecord,
  nextStatus: TaskStatus,
  extraHint = '',
): Promise<void> {
  if (!app || !state.canSendMessage) {
    showToastMessage('当前为 Global 全页，请在右侧 Aux Pane 使用或复制指令');
    return;
  }
  const prompt = buildAiPrecipitationPrompt(feature, task, nextStatus, extraHint);
  try {
    const result = await app.sendMessage({
      role: 'user',
      content: [{ type: 'text', text: prompt }],
    });
    if (result.isError) {
      showToastMessage('宿主拒绝发送自动沉淀指令');
      return;
    }
    showToastMessage('已发给当前对话 AI 自动沉淀，完成后切回看板自动刷新');
  } catch (err) {
    showToastMessage(`发送失败: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function openAiPrecipitateModal(
  feature: FeatureRecord,
  task: TaskRecord,
  presetStatus: TaskStatus = 'done',
  fromDragHandoff = false,
): void {
  const statusOptions = ALL_STATUSES.map(
    (s) =>
      `<option value="${s}" ${s === presetStatus ? 'selected' : ''}>${STATUS_META[s].label}</option>`,
  ).join('');

  const heading = fromDragHandoff
    ? `已移入「${STATUS_META[presetStatus].short}」· 让 AI 自动沉淀？`
    : `AI 自动沉淀 · ${escapeHtml(task.title)}`;

  const dialog = openModalDialog(`
    <h3 class="modal-title">${heading}</h3>
    <p style="color:var(--text-2);margin:0 0 10px;">
      ${
        state.canSendMessage
          ? `点击确认后，会直接向<strong>当前对话</strong>发送沉淀指令，由 AI 自动总结本次改动、Git Commit、关键决策与核心文件并写回 Storyline（请确认当前对话即该任务会话，避免串上下文）。`
          : `当前为 Global 全页无所属对话，可点击下方「复制沉淀指令」粘贴给任意 AI，或切到右侧 Aux Pane 一键触发。`
      }
    </p>
    <div class="form-field">
      <label>沉淀后状态</label>
      <select id="ai-p-status">${statusOptions}</select>
    </div>
    <div class="form-field">
      <label>给 AI 的补充提示（可选）</label>
      <input id="ai-p-hint" placeholder="例如：重点记录一下为什么选了单胶囊方案" />
    </div>
    <div class="modal-actions" style="justify-content:space-between;">
      <button id="m-manual" class="btn btn-ghost btn-sm">改为手动填写</button>
      <div style="display:flex;gap:8px;">
        <button id="m-cancel" class="btn btn-ghost">${fromDragHandoff ? '跳过，仅移动' : '取消'}</button>
        ${
          state.canSendMessage
            ? `<button id="m-ai-run" class="btn btn-primary">让当前对话 AI 自动沉淀</button>`
            : `<button id="m-ai-copy" class="btn btn-primary">复制沉淀指令</button>`
        }
      </div>
    </div>
  `);

  dialog.querySelector('#m-cancel')?.addEventListener('click', closeModalDialog);
  dialog.querySelector('#m-manual')?.addEventListener('click', () => {
    const chosenStatus = (dialog.querySelector('#ai-p-status') as HTMLSelectElement)
      .value as TaskStatus;
    closeModalDialog();
    openRecordSummaryModal(task, chosenStatus, fromDragHandoff);
  });
  dialog.querySelector('#m-ai-run')?.addEventListener('click', async () => {
    const chosenStatus = (dialog.querySelector('#ai-p-status') as HTMLSelectElement)
      .value as TaskStatus;
    const extraHint = (dialog.querySelector('#ai-p-hint') as HTMLInputElement).value.trim();
    closeModalDialog();
    await sendAiPrecipitationRequest(feature, task, chosenStatus, extraHint);
  });
  dialog.querySelector('#m-ai-copy')?.addEventListener('click', async () => {
    const chosenStatus = (dialog.querySelector('#ai-p-status') as HTMLSelectElement)
      .value as TaskStatus;
    const extraHint = (dialog.querySelector('#ai-p-hint') as HTMLInputElement).value.trim();
    const prompt = buildAiPrecipitationPrompt(feature, task, chosenStatus, extraHint);
    closeModalDialog();
    await copyTextToClipboard(prompt, '已复制 AI 沉淀指令');
  });
}

function openLaunchConversationConfirmModal(
  feature: FeatureRecord,
  task: TaskRecord,
  fromDragHandoff = false,
): void {
  if (!state.canSendMessage) {
    showToastMessage('左侧全页无法直启对话，请在右侧 Aux Pane 使用或复制 Context Pack');
    return;
  }

  const titleText = fromDragHandoff
    ? '已移入「In Progress」· 确认新开迭代会话？'
    : '确认新开迭代会话？';

  const dialog = openModalDialog(`
    <h3 class="modal-title">${titleText}</h3>
    <p style="color:var(--text-2);margin:0 0 10px;">
      将在当前项目下新建一个独立后台会话，自动带入 <strong>${escapeHtml(feature.title)}</strong> 的历史 Context Pack，并把新会话 ID 绑定到任务 <strong>${escapeHtml(task.title)}</strong>（<code>${escapeHtml(task.id)}</code>）。
    </p>
    <div class="form-field">
      <label>补充本轮要求（可选，会拼在首条消息里）</label>
      <textarea id="launch-extra" placeholder="例如：先看下现有 session.ts，给出方案后再动手改"></textarea>
    </div>
    <div class="modal-actions">
      <button id="m-skip" class="btn btn-ghost">${fromDragHandoff ? '稍后手动' : '取消'}</button>
      <button id="m-launch" class="btn btn-primary">确认新开会话</button>
    </div>
  `);

  dialog.querySelector('#m-skip')?.addEventListener('click', closeModalDialog);
  dialog.querySelector('#m-launch')?.addEventListener('click', async () => {
    const extraInstruction = (
      dialog.querySelector('#launch-extra') as HTMLTextAreaElement
    ).value.trim();
    closeModalDialog();
    await launchIterationConversation(feature, task, extraInstruction);
  });
}

interface ConversationSearchItem {
  id: string;
  title: string;
  summary: string;
  runState: string;
  updatedAt: string;
  projectId: string;
}

function formatShortConversationTime(iso: string): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const mi = String(date.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

function openLinkRunModal(task: TaskRecord): void {
  if (isBrowserMode) {
    const dialog = openModalDialog(`
      <h3 class="modal-title">关联会话记录 (L3) · ${escapeHtml(task.title)}</h3>
      <div class="form-field">
        <label>Conversation ID（必填）</label>
        <input id="r-conv" placeholder="粘贴会话 ID，例如 conv_123456" autocomplete="off" />
      </div>
      <div class="form-field">
        <label>会话标题（可选）</label>
        <input id="r-conv-title" placeholder="例如：实现 Web 独立模式适配" />
      </div>
      <div class="form-field">
        <label>备注（可选）</label>
        <input id="r-note" placeholder="例如：初版开发 / Review 修复" />
      </div>
      <div class="modal-actions">
        <button id="m-cancel" class="btn btn-ghost">取消</button>
        <button id="m-save-manual" class="btn btn-primary">关联会话</button>
      </div>
    `);

    const convInput = dialog.querySelector('#r-conv') as HTMLInputElement;
    const convTitleInput = dialog.querySelector('#r-conv-title') as HTMLInputElement;
    const noteInput = dialog.querySelector('#r-note') as HTMLInputElement;

    dialog.querySelector('#m-cancel')?.addEventListener('click', closeModalDialog);
    dialog.querySelector('#m-save-manual')?.addEventListener('click', async () => {
      const conversationId = convInput.value.trim();
      if (!conversationId) {
        showToastMessage('请输入 Conversation ID');
        return;
      }
      const conversationTitle = convTitleInput.value.trim();
      const note = noteInput.value.trim();
      closeModalDialog();
      const res = await invokeStorylineTool('link_conversation_run', {
        taskId: task.id,
        conversationId,
        ...(conversationTitle ? { conversationTitle } : {}),
        status: 'running',
        note,
      });
      if (res) {
        showToastMessage(`已关联会话：${conversationTitle || conversationId.slice(0, 8)}`);
      }
    });

    convInput.focus();
    return;
  }

  const existingConvIds = new Set(getRunsForTask(task.id).map((run) => run.conversationId));

  const dialog = openModalDialog(`
    <h3 class="modal-title">关联会话记录 (L3) · ${escapeHtml(task.title)}</h3>
    <div class="form-field">
      <label>搜索本地会话（按标题 / 摘要 / ID）</label>
      <input id="r-search" placeholder="输入关键词搜索，留空显示最近会话..." autocomplete="off" />
    </div>
    <div id="r-results" class="conv-search-list">
      <div class="conv-search-empty">正在加载最近会话...</div>
    </div>
    <div class="form-field">
      <label>备注（可选，绑定时一起保存）</label>
      <input id="r-note" placeholder="例如：初版开发 / Review 修复" />
    </div>
    <details id="r-manual-details" class="conv-manual-details">
      <summary>手动输入 Conversation ID（兜底）</summary>
      <div class="form-field" style="margin-top:6px;">
        <input id="r-conv" placeholder="粘贴 AGY 会话 ID" />
      </div>
      <div style="display:flex;justify-content:flex-end;">
        <button id="m-save-manual" class="btn btn-sm btn-primary">按 ID 绑定</button>
      </div>
    </details>
    <div class="modal-actions" style="margin-top:10px;">
      <button id="m-cancel" class="btn btn-ghost">关闭</button>
    </div>
  `);

  const searchInput = dialog.querySelector('#r-search') as HTMLInputElement;
  const resultsEl = dialog.querySelector('#r-results') as HTMLDivElement;
  const noteInput = dialog.querySelector('#r-note') as HTMLInputElement;
  const manualDetails = dialog.querySelector('#r-manual-details') as HTMLDetailsElement;
  const manualConvInput = dialog.querySelector('#r-conv') as HTMLInputElement;

  let searchSeq = 0;
  let debounceTimer: number | null = null;

  const renderSearchResults = (
    available: boolean,
    items: ConversationSearchItem[],
    reason?: string,
  ): void => {
    if (!available) {
      manualDetails.open = true;
      resultsEl.innerHTML = `<div class="conv-search-empty">${escapeHtml(
        reason || '当前环境无法自动列出本地会话，请使用下方手动输入。',
      )}</div>`;
      return;
    }
    if (items.length === 0) {
      resultsEl.innerHTML = `<div class="conv-search-empty">没有匹配的会话，试试换个关键词，或展开下方手动输入 ID。</div>`;
      return;
    }
    resultsEl.innerHTML = items
      .map((item) => {
        const linked = existingConvIds.has(item.id);
        const timeStr = formatShortConversationTime(item.updatedAt);
        const stateTag =
          item.runState === 'RUN_STATE_RUNNING'
            ? 'running'
            : item.runState === 'RUN_STATE_IDLE'
              ? 'idle'
              : '';
        const metaParts = [item.id.slice(0, 8), timeStr, stateTag].filter(Boolean).join(' · ');
        return `
          <div class="conv-search-item">
            <div class="conv-search-main">
              <span class="conv-search-title" title="${escapeHtml(item.title)}">${escapeHtml(item.title)}</span>
              <span class="conv-search-sub" title="${escapeHtml(item.summary || item.id)}">${escapeHtml(metaParts)}${item.summary && item.summary !== item.title ? ` · ${escapeHtml(item.summary)}` : ''}</span>
            </div>
            <button
              class="btn btn-sm ${linked ? 'btn-ghost' : 'btn-primary'}"
              data-bind-conv-id="${escapeHtml(item.id)}"
              data-bind-conv-title="${escapeHtml(item.title)}"
              data-bind-conv-state="${escapeHtml(item.runState)}"
              ${linked ? 'disabled' : ''}
            >${linked ? '已绑定' : '绑定'}</button>
          </div>
        `;
      })
      .join('');

    resultsEl.querySelectorAll<HTMLButtonElement>('[data-bind-conv-id]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const conversationId = btn.dataset.bindConvId ?? '';
        const conversationTitle = btn.dataset.bindConvTitle ?? '';
        const runState = btn.dataset.bindConvState ?? '';
        if (!conversationId) return;
        const note = noteInput.value.trim();
        const status: RunStatus = runState === 'RUN_STATE_IDLE' ? 'completed' : 'running';
        closeModalDialog();
        await invokeStorylineTool('link_conversation_run', {
          taskId: task.id,
          conversationId,
          conversationTitle,
          status,
          note,
        });
        showToastMessage(`已关联会话：${conversationTitle || conversationId.slice(0, 8)}`);
      });
    });
  };

  const executeConversationSearch = async (query: string): Promise<void> => {
    const seq = ++searchSeq;
    resultsEl.innerHTML = `<div class="conv-search-empty">正在搜索会话...</div>`;
    const res = await invokeStorylineTool('search_conversations', {
      query,
      limit: 20,
    });
    if (seq !== searchSeq) return;
    if (!res) {
      renderSearchResults(false, [], '搜索接口调用失败，请使用下方手动输入。');
      return;
    }
    const available = Boolean(res.available);
    const reason = typeof res.reason === 'string' ? res.reason : undefined;
    const conversations = Array.isArray(res.conversations)
      ? (res.conversations as ConversationSearchItem[])
      : [];
    renderSearchResults(available, conversations, reason);
  };

  searchInput.addEventListener('input', () => {
    if (debounceTimer !== null) window.clearTimeout(debounceTimer);
    debounceTimer = window.setTimeout(() => {
      void executeConversationSearch(searchInput.value.trim());
    }, 220);
  });

  dialog.querySelector('#m-cancel')?.addEventListener('click', closeModalDialog);
  dialog.querySelector('#m-save-manual')?.addEventListener('click', async () => {
    const conversationId = manualConvInput.value.trim();
    if (!conversationId) {
      showToastMessage('请输入 Conversation ID');
      return;
    }
    const note = noteInput.value.trim();
    closeModalDialog();
    await invokeStorylineTool('link_conversation_run', {
      taskId: task.id,
      conversationId,
      status: 'running',
      note,
    });
    showToastMessage('已关联会话记录');
  });

  void executeConversationSearch('');
  searchInput.focus();
}

async function openContextPackPreviewModal(
  feature: FeatureRecord,
  task?: TaskRecord,
): Promise<void> {
  let maxDoneTasks = 5;
  const fetchPackMarkdown = async (limit: number): Promise<string> => {
    const res = await invokeStorylineTool('get_feature_context_pack', {
      featureId: feature.id,
      focusTaskId: task?.id,
      maxDoneTasks: limit,
    });
    return String(res?.markdown ?? '');
  };

  let currentMarkdown = await fetchPackMarkdown(maxDoneTasks);
  const dialog = openModalDialog(`
    <div class="modal-header-row">
      <h3 class="modal-title" style="margin:0;">Context Pack · ${escapeHtml(feature.title)}</h3>
      <select id="pack-limit" class="inline-select">
        <option value="5" selected>精简（最近 5 条已完成）</option>
        <option value="15">扩展（最近 15 条已完成）</option>
        <option value="0">全部历史</option>
      </select>
    </div>
    <pre id="pack-code" class="code-preview">${escapeHtml(currentMarkdown)}</pre>
    <div class="modal-actions">
      <button id="m-copy" class="btn btn-primary">复制 Markdown</button>
      <button id="m-close" class="btn btn-ghost">关闭</button>
    </div>
  `);

  dialog.querySelector('#m-close')?.addEventListener('click', closeModalDialog);
  dialog.querySelector('#pack-limit')?.addEventListener('change', async (e) => {
    maxDoneTasks = Number((e.target as HTMLSelectElement).value);
    currentMarkdown = await fetchPackMarkdown(maxDoneTasks);
    const codeEl = dialog.querySelector('#pack-code');
    if (codeEl) codeEl.textContent = currentMarkdown;
  });
  dialog.querySelector('#m-copy')?.addEventListener('click', () => {
    void copyTextToClipboard(currentMarkdown, '已复制 Context Pack');
  });
}

async function openBackupRestoreModal(): Promise<void> {
  const res = await invokeStorylineTool('export_board_json', {});
  const exportedJson = String(res?.json ?? '');
  const dialog = openModalDialog(`
    <h3 class="modal-title">数据备份与恢复 (JSON)</h3>
    <div class="backup-section">
      <div class="section-label" style="margin-bottom:6px;">导出当前看板数据</div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <button id="b-download" class="btn btn-sm btn-primary">下载 JSON 文件</button>
        <button id="b-copy" class="btn btn-sm">复制 JSON</button>
      </div>
    </div>
    <div class="backup-section" style="margin-bottom:0;">
      <div class="section-label" style="margin-bottom:6px;">导入 JSON 备份</div>
      <div class="form-field">
        <label>选择本地 .json 文件（或直接粘贴到下方）</label>
        <input id="b-file" type="file" accept=".json,application/json" />
      </div>
      <div class="form-field">
        <label>备份 JSON 内容</label>
        <textarea id="b-json" placeholder='{"features":[...],"tasks":[...],"runs":[...]}'></textarea>
      </div>
      <div class="form-field" style="margin-bottom:0;">
        <label>导入模式</label>
        <select id="b-mode">
          <option value="merge" selected>合并导入（按 ID 更新并保留现有其他记录）</option>
          <option value="replace">覆盖替换（清空当前数据并用备份完全替换）</option>
        </select>
      </div>
    </div>
    <div class="modal-actions">
      <button id="m-close" class="btn btn-ghost">关闭</button>
      <button id="b-import" class="btn btn-primary">执行导入</button>
    </div>
  `);

  dialog.querySelector('#m-close')?.addEventListener('click', closeModalDialog);
  dialog.querySelector('#b-copy')?.addEventListener('click', () => {
    void copyTextToClipboard(exportedJson, '已复制备份 JSON');
  });
  dialog.querySelector('#b-download')?.addEventListener('click', () => {
    const blob = new Blob([exportedJson], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    const stamp = new Date().toISOString().slice(0, 10);
    link.href = url;
    link.download = `storyline-backup-${stamp}.json`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToastMessage('已开始下载备份文件');
  });
  dialog.querySelector('#b-file')?.addEventListener('change', async (e) => {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (!file) return;
    const text = await file.text();
    const textarea = dialog.querySelector('#b-json') as HTMLTextAreaElement;
    textarea.value = text;
  });
  dialog.querySelector('#b-import')?.addEventListener('click', async () => {
    const rawJson = (dialog.querySelector('#b-json') as HTMLTextAreaElement).value.trim();
    const mode = (dialog.querySelector('#b-mode') as HTMLSelectElement).value as 'merge' | 'replace';
    if (!rawJson) {
      showToastMessage('请先选择备份文件或粘贴 JSON 内容');
      return;
    }
    try {
      JSON.parse(rawJson);
    } catch {
      showToastMessage('JSON 格式无效，请检查内容');
      return;
    }
    const runImport = async (): Promise<void> => {
      const importRes = await invokeStorylineTool('import_board_json', { json: rawJson, mode });
      if (importRes) {
        showToastMessage(
          `导入完成（${mode === 'replace' ? '覆盖' : '合并'}）：${importRes.featuresCount} 条故事线`,
        );
      }
    };
    closeModalDialog();
    if (mode === 'replace') {
      openConfirmDangerModal({
        title: '确认覆盖现有看板数据？',
        bodyHtml: '覆盖模式会<strong>清空</strong>当前所有故事线、任务与会话记录，并替换为导入的备份内容。',
        confirmLabel: '确认覆盖导入',
        onConfirm: runImport,
      });
    } else {
      await runImport();
    }
  });
}

async function attachFeatureContextToChat(
  feature: FeatureRecord,
  task?: TaskRecord,
): Promise<void> {
  if (!app || !state.canUpdateContext) {
    showToastMessage('左侧全页无对话上下文，请在右侧 Aux Pane 使用此按钮');
    return;
  }
  const res = await invokeStorylineTool('get_feature_context_pack', {
    featureId: feature.id,
    focusTaskId: task?.id,
    maxDoneTasks: 5,
  });
  const markdown = String(res?.markdown ?? '');
  await app.updateModelContext({
    content: [{ type: 'text', text: markdown }],
  });
  state.hasAttachedContext = true;
  renderStorylineApp();
  showToastMessage(
    task ? `已挂载上下文（聚焦任务 ${task.title}）` : `已挂载 ${feature.title} 上下文`,
  );
}

async function clearAttachedModelContext(): Promise<void> {
  if (!app || !state.canUpdateContext) return;
  await app.updateModelContext({ content: [] });
  state.hasAttachedContext = false;
  renderStorylineApp();
  showToastMessage('已清空挂载的上下文');
}

async function launchIterationConversation(
  feature: FeatureRecord,
  task: TaskRecord,
  extraInstruction = '',
): Promise<void> {
  if (!app || !state.canSendMessage) {
    showToastMessage('左侧全页无法直启对话，请在右侧 Aux Pane 使用或复制 Context Pack');
    return;
  }
  const res = await invokeStorylineTool('get_feature_context_pack', {
    featureId: feature.id,
    focusTaskId: task.id,
    maxDoneTasks: 5,
  });
  const markdown = String(res?.markdown ?? '');
  const prompt = [
    `请基于以下 Storyline 历史档案继续本次迭代任务：`,
    '',
    `### 本次迭代任务`,
    `- Task ID: \`${task.id}\``,
    `- 标题: ${task.title}`,
    task.description ? `- 目标: ${task.description}` : '',
    extraInstruction ? `- 本轮补充要求: ${extraInstruction}` : '',
    '',
    markdown,
  ]
    .filter(Boolean)
    .join('\n');

  try {
    const result = (await app.sendMessage({
      role: 'user',
      content: [{ type: 'text', text: prompt }],
      _meta: {
        'com.google.antigravity/message': { target: 'new' },
      },
    } as Parameters<typeof app.sendMessage>[0])) as {
      isError?: boolean;
      _meta?: Record<string, { conversationId?: string }>;
    };

    if (result.isError) {
      showToastMessage('宿主拒绝新建会话');
      return;
    }

    const newConversationId =
      result._meta?.['com.google.antigravity/message']?.conversationId;
    if (newConversationId) {
      const linkRes = await invokeStorylineTool('link_conversation_run', {
        taskId: task.id,
        conversationId: newConversationId,
        status: 'running',
        note: `一键启动迭代：${task.title}`,
      });
      if (linkRes) showToastMessage(`已新开迭代会话并绑定: ${newConversationId.slice(0, 8)}…`);
    } else {
      const updateRes = await invokeStorylineTool('update_task', {
        taskId: task.id,
        status: 'in_progress',
        expectedVersion: task.version,
      });
      if (updateRes) showToastMessage('已发送迭代消息并切至 In Progress');
    }
  } catch (err) {
    showToastMessage(`启动会话失败: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function moveOrReorderTask(
  taskId: string,
  nextStatus: TaskStatus,
  beforeTaskId: string | null = null,
): Promise<void> {
  const task = state.snapshot.tasks.find((item) => item.id === taskId);
  if (!task) return;
  if (beforeTaskId === taskId) return;

  const statusChanged = task.status !== nextStatus;
  const feature = state.snapshot.features.find((item) => item.id === task.featureId) ?? null;

  const res = await invokeStorylineTool('reorder_task', {
    taskId,
    status: nextStatus,
    beforeTaskId,
    expectedVersion: task.version,
  });
  if (!res) return;

  if (!statusChanged) {
    showToastMessage('已调整任务顺序');
    return;
  }

  showToastMessage(`已移动到 ${STATUS_META[nextStatus].short}`);

  // Workflow handoffs on status transition
  const updatedTask = state.snapshot.tasks.find((item) => item.id === taskId);
  if (!updatedTask || !feature) return;

  if (nextStatus === 'in_progress' && state.canSendMessage) {
    const hasRunning = getRunsForTask(taskId).some((run) => run.status === 'running');
    if (!hasRunning) {
      openLaunchConversationConfirmModal(feature, updatedTask, true);
    }
  } else if (nextStatus === 'done' && !updatedTask.summary.trim()) {
    if (isBrowserMode) {
      openRecordSummaryModal(updatedTask, nextStatus, true);
    } else {
      openAiPrecipitateModal(feature, updatedTask, nextStatus, true);
    }
  }
}

function renderTopbarSyncStatus(): void {
  const btn = document.getElementById('btn-sync-settings');
  const dot = document.getElementById('sync-status-dot');
  const label = document.getElementById('sync-status-label');
  if (!btn || !dot || !label) return;

  if (isBrowserMode) {
    if (browserAuthRequired) {
      dot.className = 'sync-status-dot sync-dot-offline';
      label.textContent = '需要验证';
      btn.title = '服务端已开启鉴权，点击输入访问令牌 Token 与身份设置';
    } else if (browserConnectionError) {
      dot.className = 'sync-status-dot sync-dot-offline';
      label.textContent = '连接异常';
      btn.title = `无法连接到同步服务器（${browserConnectionError}），点击查看连接设置`;
    } else {
      dot.className = 'sync-status-dot sync-dot-connected';
      label.textContent = 'Web 实时同步';
      const actorHint = state.actor?.displayName ? ` · 当前身份：${state.actor.displayName}` : '';
      const sseHint = browserSseConnected ? '实时事件流已连接' : '已连接同步服务器';
      btn.title = `${sseHint}${actorHint}，点击修改连接与身份设置`;
    }
    return;
  }

  if (!isRemoteConfigured()) {
    dot.className = 'sync-status-dot sync-dot-local';
    label.textContent = '仅本地';
    btn.title = '当前仅本地存储，点击配置远端共享服务器';
  } else if (isRemoteConnected()) {
    dot.className = 'sync-status-dot sync-dot-connected';
    label.textContent = '已共享';
    const url = state.remoteStatus?.serverUrl || state.syncConfig?.serverUrl || '';
    btn.title = url ? `已连接共享服务器：${url}` : '已连接共享服务器';
  } else {
    dot.className = 'sync-status-dot sync-dot-offline';
    label.textContent = '共享离线';
    const err = state.remoteStatus?.error ? `（${state.remoteStatus.error}）` : '';
    btn.title = `远端共享服务器离线${err}，点击查看或修改同步设置`;
  }
}

function renderOfflineBanner(): void {
  const banner = document.getElementById('offline-banner');
  if (!banner) return;

  if (isBrowserMode) {
    if (browserAuthRequired) {
      banner.classList.remove('hidden');
      banner.innerHTML = `
        <div class="offline-banner-text">
          <span class="sync-status-dot sync-dot-offline"></span>
          <span>此同步服务器开启了访问验证，请填写访问令牌 Token 以加载团队看板</span>
        </div>
        <div class="offline-banner-actions">
          <button id="btn-web-auth-open" type="button" class="btn btn-sm btn-primary">输入 Token</button>
        </div>
      `;
      banner.querySelector('#btn-web-auth-open')?.addEventListener('click', () => {
        openBrowserSessionModal('auth_required');
      });
      return;
    }

    if (browserConnectionError) {
      banner.classList.remove('hidden');
      banner.innerHTML = `
        <div class="offline-banner-text" title="${escapeHtml(browserConnectionError)}">
          <span class="sync-status-dot sync-dot-offline"></span>
          <span>无法连接到同步服务器 · ${escapeHtml(browserConnectionError)}</span>
        </div>
        <div class="offline-banner-actions">
          <button id="btn-offline-retry" type="button" class="btn btn-sm">重试连接</button>
          <button id="btn-offline-settings" type="button" class="btn btn-sm btn-ghost">连接设置</button>
        </div>
      `;
      const retryBtn = banner.querySelector('#btn-offline-retry') as HTMLButtonElement | null;
      retryBtn?.addEventListener('click', async () => {
        retryBtn.disabled = true;
        retryBtn.textContent = '重试中…';
        await reloadBoardSnapshot();
        if (!browserAuthRequired && !browserConnectionError) {
          restartBrowserEventSubscription();
          showToastMessage('已重新连接同步服务器');
        }
      });
      banner.querySelector('#btn-offline-settings')?.addEventListener('click', () => {
        openBrowserSessionModal('manual');
      });
      return;
    }

    banner.classList.add('hidden');
    banner.innerHTML = '';
    return;
  }

  const isOffline = Boolean(state.remoteStatus?.configured && !state.remoteStatus.connected);
  if (!isOffline) {
    banner.classList.add('hidden');
    banner.innerHTML = '';
    return;
  }

  const errDetail = state.remoteStatus?.error ? ` · ${state.remoteStatus.error}` : '';
  banner.classList.remove('hidden');
  banner.innerHTML = `
    <div class="offline-banner-text" title="${escapeHtml(state.remoteStatus?.error || '')}">
      <span class="sync-status-dot sync-dot-offline"></span>
      <span>远端共享服务器暂不可达，本地私有故事线仍可正常使用${escapeHtml(errDetail)}</span>
    </div>
    <div class="offline-banner-actions">
      <button id="btn-offline-retry" type="button" class="btn btn-sm">重试连接</button>
      <button id="btn-offline-settings" type="button" class="btn btn-sm btn-ghost">同步设置</button>
    </div>
  `;

  const retryBtn = banner.querySelector('#btn-offline-retry') as HTMLButtonElement | null;
  retryBtn?.addEventListener('click', async () => {
    retryBtn.disabled = true;
    retryBtn.textContent = '重试中…';
    await reloadBoardSnapshot();
    if (isRemoteConnected()) {
      showToastMessage('已重新连接远端共享服务器');
    } else {
      showToastMessage('仍无法连接远端共享服务器');
    }
  });

  banner.querySelector('#btn-offline-settings')?.addEventListener('click', () => {
    void openSyncSettingsModal();
  });
}

function renderStorylineRailAndSwitcher(): void {
  const workspace = document.getElementById('workspace')!;
  const compactSwitcher = document.getElementById('compact-switcher')!;
  workspace.classList.toggle('rail-collapsed', state.railCollapsed);
  compactSwitcher.classList.toggle('hidden', !state.railCollapsed);

  // Sync scope filter pills and compact select
  const railScopeFilter = document.getElementById('rail-scope-filter');
  if (railScopeFilter) {
    railScopeFilter.classList.toggle('hidden', isBrowserMode);
  }
  document.querySelectorAll<HTMLButtonElement>('[data-scope-filter]').forEach((btn) => {
    const val = btn.dataset.scopeFilter;
    btn.classList.toggle('active', val === state.scopeFilter);
  });
  const hasRemoteFeatures = state.snapshot.features.some((f) => getFeatureScope(f) === 'remote');
  const showCompactScope = !isBrowserMode && (isRemoteConfigured() || hasRemoteFeatures);
  const compactScopeSelect = document.getElementById(
    'compact-scope-filter',
  ) as HTMLSelectElement | null;
  if (compactScopeSelect) {
    compactScopeSelect.classList.toggle('hidden', !showCompactScope);
    compactScopeSelect.value = state.scopeFilter;
  }

  // Sync project (product) filter options
  const projectSelect = document.getElementById('rail-project-filter') as HTMLSelectElement | null;
  const projects = Array.from(
    new Set(state.snapshot.features.map((f) => f.project).filter(Boolean)),
  ).sort();
  if (projectSelect) {
    if (state.projectFilter && !projects.includes(state.projectFilter)) {
      state.projectFilter = '';
    }
    projectSelect.innerHTML = [
      `<option value="">全部产品 (${state.snapshot.features.length})</option>`,
      ...projects.map(
        (p) =>
          `<option value="${escapeHtml(p)}" ${p === state.projectFilter ? 'selected' : ''}>${escapeHtml(p)}</option>`,
      ),
    ].join('');
  }

  // Sync release filter options (sorted descending so newer versions appear first)
  const releases = collectDistinctTaskReleases();
  if (state.releaseFilter && !releases.includes(state.releaseFilter)) {
    state.releaseFilter = '';
  }
  const releaseOptionsHtml = [
    `<option value="">全部版本</option>`,
    ...releases.map(
      (r) =>
        `<option value="${escapeHtml(r)}" ${r === state.releaseFilter ? 'selected' : ''}>${escapeHtml(r)}</option>`,
    ),
  ].join('');
  const releaseSelect = document.getElementById('rail-release-filter') as HTMLSelectElement | null;
  if (releaseSelect) {
    releaseSelect.innerHTML = releaseOptionsHtml;
  }
  const compactReleaseSelect = document.getElementById(
    'compact-release-filter',
  ) as HTMLSelectElement | null;
  if (compactReleaseSelect) {
    compactReleaseSelect.classList.toggle('hidden', releases.length === 0 && !state.releaseFilter);
    compactReleaseSelect.innerHTML = releaseOptionsHtml;
  }

  const archivedCount = state.snapshot.features.filter((f) => f.archived).length;
  const archivedBtn = document.getElementById('btn-toggle-archived');
  if (archivedBtn) {
    archivedBtn.textContent = state.showArchived
      ? `隐藏归档 (${archivedCount})`
      : `归档 (${archivedCount})`;
    archivedBtn.classList.toggle('badge-accent', state.showArchived);
  }
  const compactArchivedCheckbox = document.getElementById(
    'compact-show-archived',
  ) as HTMLInputElement | null;
  if (compactArchivedCheckbox) {
    compactArchivedCheckbox.checked = state.showArchived;
  }

  const filteredFeatures = getFilteredFeatures();
  const activeFeature = getSelectedFeature();
  if (activeFeature && state.selectedFeatureId !== activeFeature.id) {
    state.selectedFeatureId = activeFeature.id;
  }

  // Update compact switcher select
  const compactSelect = document.getElementById(
    'compact-feature-select',
  ) as HTMLSelectElement | null;
  if (compactSelect) {
    compactSelect.innerHTML =
      filteredFeatures.length > 0
        ? filteredFeatures
            .map((f) => {
              const scopeTag = showCompactScope
                ? getFeatureScope(f) === 'remote'
                  ? '[共享] '
                  : '[本地] '
                : '';
              return `<option value="${escapeHtml(f.id)}" ${f.id === activeFeature?.id ? 'selected' : ''}>${scopeTag}${f.project ? `[${escapeHtml(f.project)}] ` : ''}${escapeHtml(f.title)}${f.archived ? '（已归档）' : ''}</option>`;
            })
            .join('')
        : `<option value="">暂无匹配故事线</option>`;
  }

  // Render full rail list
  const container = document.getElementById('feature-list')!;
  if (filteredFeatures.length === 0) {
    container.innerHTML = `<div class="empty-state">${
      state.snapshot.features.length === 0
        ? '还没有故事线，点右上角新建'
        : '没有匹配的故事线，试试切换范围、清空筛选或显示已归档'
    }</div>`;
    return;
  }

  container.innerHTML = filteredFeatures
    .map((feature) => {
      const fTasks = getVisibleFeatureTasks(feature.id);
      const doneCount = fTasks.filter((t) => t.status === 'done').length;
      const pct = fTasks.length > 0 ? Math.round((doneCount / fTasks.length) * 100) : 0;
      const isActive = feature.id === activeFeature?.id;
      const scope = getFeatureScope(feature);
      return `
        <button class="feature-item ${isActive ? 'active' : ''} ${feature.archived ? 'archived' : ''}" data-feature-id="${escapeHtml(feature.id)}">
          <span class="feature-item-title">${escapeHtml(feature.title)}</span>
          <div class="feature-item-tags">
            <span class="badge scope-badge scope-${scope}">${scope === 'remote' ? '共享' : '本地'}</span>
            ${feature.project ? `<span class="chip">${escapeHtml(feature.project)}</span>` : ''}
            ${feature.archived ? `<span class="badge badge-muted">已归档</span>` : ''}
          </div>
          <div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>
          <span class="feature-item-meta">
            <span>${doneCount}/${fTasks.length} Done</span>
            <span>${feature.decisions.length} 决策</span>
          </span>
        </button>
      `;
    })
    .join('');

  container.querySelectorAll<HTMLButtonElement>('[data-feature-id]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.selectedFeatureId = btn.dataset.featureId ?? null;
      state.selectedTaskId = null;
      renderStorylineApp();
    });
  });
}

function renderStorylineBanner(feature: FeatureRecord | null): void {
  const banner = document.getElementById('storyline-banner')!;
  if (!feature) {
    banner.innerHTML = `<div class="empty-state">选择或新建一条 Storyline 开始规划迭代</div>`;
    return;
  }

  const featureRuns = state.snapshot.runs.filter((r) => r.featureId === feature.id);
  const visibleTasks = getVisibleFeatureTasks(feature.id);
  const blockedCount = visibleTasks.filter((t) => t.status === 'blocked').length;

  const dossierHtml = state.showDossier
    ? `
      <div class="dossier-expand">
        <div class="dossier-box">
          <div class="section-label">关键设计决策 (${feature.decisions.length})</div>
          ${
            feature.decisions.length > 0
              ? `<ul>${feature.decisions.map((d) => `<li>${escapeHtml(d)}</li>`).join('')}</ul>`
              : `<div style="color:var(--text-3);margin-top:4px;">暂无决策</div>`
          }
        </div>
        <div class="dossier-box">
          <div class="section-label">核心文件 (${feature.keyFiles.length})</div>
          ${
            feature.keyFiles.length > 0
              ? `<div class="chip-row">${feature.keyFiles.map((f) => `<span class="chip">${escapeHtml(f)}</span>`).join('')}</div>`
              : `<div style="color:var(--text-3);margin-top:4px;">暂无文件</div>`
          }
        </div>
      </div>
    `
    : '';

  const featureScope = getFeatureScope(feature);
  const canPublishToShared = !isBrowserMode && featureScope === 'local' && isRemoteConnected();

  banner.innerHTML = `
    <div class="banner-row">
      <div class="banner-title-group">
        <span class="layer-tag">L1</span>
        <h2 class="banner-title">${escapeHtml(feature.title)}</h2>
        <span class="badge scope-badge scope-${featureScope}">${featureScope === 'remote' ? '共享' : '本地'}</span>
        ${feature.project ? `<span class="chip">${escapeHtml(feature.project)}</span>` : ''}
        ${feature.archived ? `<span class="badge badge-muted">已归档</span>` : ''}
      </div>
      <div class="topbar-actions" style="flex-wrap:wrap;">
        ${
          canPublishToShared
            ? `<button id="btn-publish-feature" class="btn btn-sm" title="将此本地故事线上传到远端共享服务器">发布到共享</button>`
            : ''
        }
        <button id="btn-toggle-dossier" class="btn btn-sm btn-ghost">${state.showDossier ? '收起档案' : `档案 (${feature.decisions.length}决策 · ${feature.keyFiles.length}文件)`}</button>
        <button id="btn-edit-feature" class="btn btn-sm">编辑</button>
        <button id="btn-archive-feature" class="btn btn-sm btn-ghost">${feature.archived ? '取消归档' : '归档'}</button>
        <button id="btn-delete-feature" class="btn btn-sm btn-danger">删除</button>
        <button id="btn-preview-pack" class="btn btn-sm">Context Pack</button>
        ${
          isBrowserMode
            ? ''
            : `<button id="btn-attach-feature" class="btn btn-sm" ${state.canUpdateContext ? '' : 'disabled title="仅在右侧 Aux Pane / 对话内可用"'}>挂载上下文</button>`
        }
        ${
          !isBrowserMode && state.hasAttachedContext && state.canUpdateContext
            ? `<button id="btn-clear-attach" class="btn btn-sm btn-ghost">清空挂载</button>`
            : ''
        }
        <button id="btn-new-task" class="btn btn-sm btn-primary">+ 新建迭代</button>
      </div>
    </div>
    ${feature.spec ? `<div class="banner-spec">${escapeHtml(feature.spec)}</div>` : ''}
    <div class="banner-subbar">
      <div class="view-switcher">
        <button class="view-tab ${state.viewMode === 'kanban' ? 'active' : ''}" data-view="kanban">拖拽看板 (L2)</button>
        <button class="view-tab ${state.viewMode === 'timeline' ? 'active' : ''}" data-view="timeline">故事线时间线 (${featureRuns.length} 次会话)</button>
      </div>
      <div class="banner-pills">
        ${
          state.releaseFilter
            ? `<span class="release-filter-pill" title="已按版本筛选，隐藏其他版本任务">版本: ${escapeHtml(state.releaseFilter)} <button id="btn-clear-release-filter" type="button" class="release-filter-clear" title="清除版本筛选">×</button></span>`
            : ''
        }
        ${
          state.viewMode === 'kanban'
            ? `<button id="btn-toggle-blocked" class="btn btn-sm btn-ghost">${state.showBlockedCol ? '隐藏 Blocked 列' : `显示 Blocked 列 (${blockedCount})`}</button>`
            : ''
        }
        <span style="font-size:11px;color:var(--text-3);">支持跨列流转与同列拖拽排序 · 点击卡片查看 L3 会话</span>
      </div>
    </div>
    ${dossierHtml}
  `;

  banner.querySelector('#btn-publish-feature')?.addEventListener('click', () => {
    openPublishFeatureConfirmModal(feature);
  });
  banner.querySelector('#btn-toggle-dossier')?.addEventListener('click', () => {
    state.showDossier = !state.showDossier;
    renderStorylineApp();
  });
  banner.querySelector('#btn-edit-feature')?.addEventListener('click', () => {
    openFeatureEditorModal(feature);
  });
  banner.querySelector('#btn-archive-feature')?.addEventListener('click', async () => {
    const nextArchived = !feature.archived;
    const res = await invokeStorylineTool('update_feature', {
      featureId: feature.id,
      archived: nextArchived,
      expectedVersion: feature.version,
    });
    if (res) showToastMessage(nextArchived ? '已归档故事线' : '已恢复故事线');
  });
  banner.querySelector('#btn-delete-feature')?.addEventListener('click', () => {
    openDeleteFeatureConfirmModal(feature);
  });
  banner.querySelector('#btn-preview-pack')?.addEventListener('click', () => {
    void openContextPackPreviewModal(feature);
  });
  banner.querySelector('#btn-attach-feature')?.addEventListener('click', () => {
    void attachFeatureContextToChat(feature);
  });
  banner.querySelector('#btn-clear-attach')?.addEventListener('click', () => {
    void clearAttachedModelContext();
  });
  banner.querySelector('#btn-new-task')?.addEventListener('click', () => {
    openTaskEditorModal(feature);
  });
  banner.querySelector('#btn-toggle-blocked')?.addEventListener('click', () => {
    state.showBlockedCol = !state.showBlockedCol;
    renderStorylineApp();
  });
  banner.querySelector('#btn-clear-release-filter')?.addEventListener('click', () => {
    state.releaseFilter = '';
    state.selectedTaskId = null;
    renderStorylineApp();
  });
  banner.querySelectorAll<HTMLButtonElement>('[data-view]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.viewMode = btn.dataset.view === 'timeline' ? 'timeline' : 'kanban';
      renderStorylineApp();
    });
  });
}

function renderTaskCardHtml(task: TaskRecord, runs: RunRecord[]): string {
  const latestRun = runs[0];
  const runDotClass = latestRun ? latestRun.status : '';
  const snippet = task.summary || task.description;
  const owner = task.owner.trim();
  const release = (task.release ?? '').trim();
  return `
    <article class="task-card" draggable="true" data-task-id="${escapeHtml(task.id)}" data-task-status="${task.status}">
      <div class="task-card-top">
        <div class="task-title">${escapeHtml(task.title)}</div>
        <span class="drag-grip" title="按住拖动排序或切换阶段">⋮⋮</span>
      </div>
      ${snippet ? `<div class="task-snippet">${escapeHtml(snippet)}</div>` : ''}
      <div class="task-card-footer">
        <span class="badge badge-accent">${escapeHtml(task.assignee)}</span>
        ${release ? `<span class="badge release-badge" title="版本">${escapeHtml(release)}</span>` : ''}
        ${owner ? `<span class="badge badge-muted" title="负责人">@${escapeHtml(owner)}</span>` : ''}
        <span class="run-indicator">
          <span class="run-dot ${runDotClass}"></span>
          <span>${runs.length > 0 ? `${runs.length} 次会话` : '未关联会话'}</span>
        </span>
        ${task.commitHash ? `<span class="chip">${escapeHtml(task.commitHash.slice(0, 7))}</span>` : ''}
      </div>
    </article>
  `;
}

function clearCardDropIndicators(stage: HTMLElement): void {
  stage
    .querySelectorAll('.task-card.drop-before, .task-card.drop-after')
    .forEach((el) => el.classList.remove('drop-before', 'drop-after'));
}

function renderKanbanStage(feature: FeatureRecord): void {
  const stage = document.getElementById('board-stage')!;
  const featureTasks = getVisibleFeatureTasks(feature.id);
  const columns: TaskStatus[] = state.showBlockedCol
    ? ALL_STATUSES
    : MAIN_FLOW_STATUSES;

  stage.innerHTML = `
    <div class="kanban-lane-wrap">
      ${columns
        .map((status) => {
          const colTasks = sortColumnTasks(featureTasks.filter((t) => t.status === status));
          return `
            <div class="kanban-col" data-col-status="${status}">
              <div class="kanban-col-head">
                <div class="col-title-wrap">
                  <span class="status-dot dot-${status}"></span>
                  <span>${STATUS_META[status].label}</span>
                </div>
                <div style="display:flex;align-items:center;gap:4px;">
                  <span class="badge badge-muted">${colTasks.length}</span>
                  <button class="btn btn-sm btn-ghost" data-add-in-col="${status}" title="在此列新建任务">+</button>
                </div>
              </div>
              <div class="kanban-cards">
                ${
                  colTasks.length > 0
                    ? colTasks.map((task) => renderTaskCardHtml(task, getRunsForTask(task.id))).join('')
                    : `<div class="drop-hint">拖入任务到此阶段</div>`
                }
              </div>
            </div>
          `;
        })
        .join('')}
    </div>
  `;

  // Quick add in column
  stage.querySelectorAll<HTMLButtonElement>('[data-add-in-col]').forEach((btn) => {
    btn.addEventListener('click', () => {
      openTaskEditorModal(feature, { defaultStatus: btn.dataset.addInCol as TaskStatus });
    });
  });

  // Card click, dragstart/dragend, and fine-grained card-level drop for reordering
  stage.querySelectorAll<HTMLElement>('.task-card').forEach((card) => {
    const cardTaskId = card.dataset.taskId!;
    const cardStatus = card.dataset.taskStatus as TaskStatus;

    card.addEventListener('click', () => {
      state.selectedTaskId = cardTaskId;
      renderTaskDrawer();
    });
    card.addEventListener('dragstart', (event) => {
      draggingTaskId = cardTaskId;
      card.classList.add('dragging');
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', cardTaskId);
      }
    });
    card.addEventListener('dragend', () => {
      draggingTaskId = null;
      card.classList.remove('dragging');
      clearCardDropIndicators(stage);
      stage.querySelectorAll('.kanban-col.drag-over').forEach((c) => c.classList.remove('drag-over'));
    });

    card.addEventListener('dragover', (event) => {
      if (!draggingTaskId || draggingTaskId === cardTaskId) return;
      event.preventDefault();
      event.stopPropagation();
      clearCardDropIndicators(stage);
      const rect = card.getBoundingClientRect();
      const placeBefore = event.clientY < rect.top + rect.height / 2;
      card.classList.add(placeBefore ? 'drop-before' : 'drop-after');
      card.closest('.kanban-col')?.classList.add('drag-over');
    });

    card.addEventListener('drop', (event) => {
      const draggedId = event.dataTransfer?.getData('text/plain') || draggingTaskId;
      if (!draggedId || draggedId === cardTaskId) return;
      event.preventDefault();
      event.stopPropagation();
      const rect = card.getBoundingClientRect();
      const placeBefore = event.clientY < rect.top + rect.height / 2;
      clearCardDropIndicators(stage);
      stage.querySelectorAll('.kanban-col.drag-over').forEach((c) => c.classList.remove('drag-over'));
      draggingTaskId = null;

      let beforeTaskId: string | null = cardTaskId;
      if (!placeBefore) {
        const nextCard = card.nextElementSibling as HTMLElement | null;
        beforeTaskId = nextCard?.dataset.taskId ?? null;
      }
      void moveOrReorderTask(draggedId, cardStatus, beforeTaskId);
    });
  });

  // Column drop targets (append to bottom of column)
  stage.querySelectorAll<HTMLElement>('.kanban-col').forEach((col) => {
    const targetStatus = col.dataset.colStatus as TaskStatus;
    col.addEventListener('dragover', (event) => {
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
      clearCardDropIndicators(stage);
      col.classList.add('drag-over');
    });
    col.addEventListener('dragleave', (event) => {
      if (!col.contains(event.relatedTarget as Node | null)) {
        col.classList.remove('drag-over');
      }
    });
    col.addEventListener('drop', (event) => {
      event.preventDefault();
      col.classList.remove('drag-over');
      clearCardDropIndicators(stage);
      const taskId = event.dataTransfer?.getData('text/plain') || draggingTaskId;
      draggingTaskId = null;
      if (taskId) {
        void moveOrReorderTask(taskId, targetStatus, null);
      }
    });
  });
}

function renderTimelineStage(feature: FeatureRecord): void {
  const stage = document.getElementById('board-stage')!;
  const featureTasks = getVisibleFeatureTasks(feature.id).sort((a, b) =>
    b.updatedAt.localeCompare(a.updatedAt),
  );

  if (featureTasks.length === 0) {
    stage.innerHTML = state.releaseFilter
      ? `<div class="empty-state">当前故事线在版本 <strong>${escapeHtml(state.releaseFilter)}</strong> 下暂无迭代记录。 <button id="btn-empty-clear-release" class="btn btn-sm btn-ghost">清除版本筛选</button></div>`
      : `<div class="empty-state">这条 Storyline 还没有迭代记录，点右上角“+ 新建迭代”开始。</div>`;
    stage.querySelector('#btn-empty-clear-release')?.addEventListener('click', () => {
      state.releaseFilter = '';
      state.selectedTaskId = null;
      renderStorylineApp();
    });
    return;
  }

  stage.innerHTML = `
    <div class="timeline-list">
      ${featureTasks
        .map((task) => {
          const runs = getRunsForTask(task.id);
          const release = (task.release ?? '').trim();
          return `
            <div class="timeline-item" data-open-task="${escapeHtml(task.id)}">
              <span class="timeline-node dot-${task.status}"></span>
              <div class="timeline-head">
                <strong>${escapeHtml(task.title)}</strong>
                <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
                  <span class="badge badge-muted">${STATUS_META[task.status].short}</span>
                  <span class="badge badge-accent">${escapeHtml(task.assignee)}</span>
                  ${release ? `<span class="badge release-badge" title="版本">${escapeHtml(release)}</span>` : ''}
                  ${task.owner.trim() ? `<span class="badge badge-muted" title="负责人">@${escapeHtml(task.owner.trim())}</span>` : ''}
                  ${task.commitHash ? `<span class="chip">${escapeHtml(task.commitHash)}</span>` : ''}
                </div>
              </div>
              ${task.description ? `<div style="margin-top:4px;color:var(--text-2);font-size:12px;">${escapeHtml(task.description)}</div>` : ''}
              ${task.summary ? `<div class="timeline-summary">${escapeHtml(task.summary)}</div>` : ''}
              <div style="margin-top:8px;font-size:11.5px;color:var(--text-2);">
                关联会话 (L3): ${
                  runs.length > 0
                    ? runs.map((r) => `<span class="chip">${escapeHtml(r.conversationTitle || r.conversationId.slice(0, 12))} · ${RUN_STATUS_LABELS[r.status]}</span>`).join(' ')
                    : '暂无'
                }
              </div>
            </div>
          `;
        })
        .join('')}
    </div>
  `;

  stage.querySelectorAll<HTMLElement>('[data-open-task]').forEach((item) => {
    item.addEventListener('click', () => {
      state.selectedTaskId = item.dataset.openTask ?? null;
      renderTaskDrawer();
    });
  });
}

function renderTaskDrawer(): void {
  const backdrop = document.getElementById('drawer-backdrop')!;
  const drawer = document.getElementById('task-drawer')!;
  if (!state.selectedTaskId) {
    backdrop.classList.add('hidden');
    return;
  }

  const task = state.snapshot.tasks.find((t) => t.id === state.selectedTaskId);
  const feature = task
    ? state.snapshot.features.find((f) => f.id === task.featureId) ?? null
    : null;
  if (!task || !feature) {
    backdrop.classList.add('hidden');
    return;
  }

  const runs = getRunsForTask(task.id);
  const statusOptions = ALL_STATUSES.map(
    (s) => `<option value="${s}" ${s === task.status ? 'selected' : ''}>${STATUS_META[s].label}</option>`,
  ).join('');
  const assigneeOptions = ASSIGNEES.map(
    (a) => `<option value="${a}" ${a === task.assignee ? 'selected' : ''}>${a}</option>`,
  ).join('');
  const releaseDatalist = collectDistinctTaskReleases()
    .map((r) => `<option value="${escapeHtml(r)}"></option>`)
    .join('');

  drawer.innerHTML = `
    <div class="drawer-header">
      <div>
        <div style="display:flex;align-items:center;gap:6px;margin-bottom:4px;">
          <span class="layer-tag">L2</span>
          <span style="font-size:11px;color:var(--text-3);">${escapeHtml(task.id)}</span>
        </div>
        <h3 style="margin:0;font-size:15px;">${escapeHtml(task.title)}</h3>
      </div>
      <div style="display:flex;gap:6px;">
        <button id="d-edit-task" class="btn btn-sm">编辑</button>
        <button id="d-close" class="btn btn-sm btn-ghost">关闭</button>
      </div>
    </div>

    <div class="drawer-section">
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <label style="font-size:11.5px;color:var(--text-2);display:flex;align-items:center;gap:6px;">
          阶段
          <select id="d-status" class="inline-select">${statusOptions}</select>
        </label>
        <label style="font-size:11.5px;color:var(--text-2);display:flex;align-items:center;gap:6px;">
          指派
          <select id="d-assignee" class="inline-select">${assigneeOptions}</select>
        </label>
        <label style="font-size:11.5px;color:var(--text-2);display:flex;align-items:center;gap:6px;">
          负责人
          <input id="d-owner" class="inline-input" placeholder="未指定" value="${escapeHtml(task.owner)}" />
        </label>
        <label style="font-size:11.5px;color:var(--text-2);display:flex;align-items:center;gap:6px;">
          版本
          <input id="d-release" class="inline-input" list="drawer-release-suggestions" placeholder="可选，如 v7.1.0" value="${escapeHtml(task.release ?? '')}" />
          <datalist id="drawer-release-suggestions">${releaseDatalist}</datalist>
        </label>
      </div>
      ${task.description ? `<div style="color:var(--text-2);white-space:pre-wrap;">${escapeHtml(task.description)}</div>` : ''}
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:4px;">
        ${
          isBrowserMode
            ? `<button id="d-preview-pack" class="btn btn-sm">预览 Context Pack</button>`
            : `<button id="d-launch" class="btn btn-sm btn-primary" ${state.canSendMessage ? '' : 'disabled title="仅在右侧 Aux Pane / 对话内可用"'}>新开迭代会话</button>
               <button id="d-attach" class="btn btn-sm" ${state.canUpdateContext ? '' : 'disabled title="仅在右侧 Aux Pane / 对话内可用"'}>挂载上下文</button>
               <button id="d-ai-summary" class="btn btn-sm">AI 自动沉淀</button>`
        }
        <button id="d-delete" class="btn btn-sm btn-danger">删除任务</button>
      </div>
    </div>

    <div class="drawer-section">
      <div class="drawer-section-head">
        <span class="section-label">迭代产出摘要</span>
        <div style="display:flex;align-items:center;gap:6px;">
          ${task.commitHash ? `<span class="chip">commit: ${escapeHtml(task.commitHash)}</span>` : ''}
          <button id="d-manual-summary" class="btn btn-sm btn-ghost">手动编辑</button>
        </div>
      </div>
      <div style="color:${task.summary ? 'var(--text-1)' : 'var(--text-3)'};white-space:pre-wrap;font-size:12px;">
        ${escapeHtml(task.summary || '尚未记录摘要。完成开发或拖入 In Review 时建议沉淀，供后续迭代继承。')}
      </div>
    </div>

    <div class="drawer-section">
      <div class="drawer-section-head">
        <div style="display:flex;align-items:center;gap:6px;">
          <span class="layer-tag">L3</span>
          <span class="section-label">关联会话记录 (Runs · ${runs.length})</span>
        </div>
        <div style="display:flex;gap:4px;">
          ${
            isBrowserMode
              ? ''
              : `<button id="d-sync-runs" class="btn btn-sm btn-ghost" title="向本地宿主查询 running 会话最新状态">同步</button>`
          }
          <button id="d-link-run" class="btn btn-sm">+ 关联会话</button>
        </div>
      </div>
      ${
        runs.length > 0
          ? runs
              .map((run) => {
                const local = isLocalRun(run);
                const remoteOwnerLabel = run.ownerId || run.machineId || '远端';
                const remoteTooltip = [run.ownerId, run.machineId].filter(Boolean).join(' @ ');
                return `
                  <div class="run-row">
                    <div class="run-info">
                      ${
                        run.conversationTitle
                          ? `<div class="run-title-row">
                               <span class="run-conv-title" title="${escapeHtml(run.conversationTitle)}">${escapeHtml(run.conversationTitle)}</span>
                               ${!local ? `<span class="badge badge-muted run-remote-badge" title="非本机/非本人会话（${escapeHtml(remoteTooltip)}），无法在本机直接打开">@${escapeHtml(remoteOwnerLabel)}</span>` : ''}
                             </div>
                             <span class="run-note" title="${escapeHtml(run.conversationId)}">${escapeHtml(run.conversationId.slice(0, 8))}${run.note ? ` · ${escapeHtml(run.note)}` : ''}</span>`
                          : `<div class="run-title-row">
                               <span class="run-conv-id" title="${escapeHtml(run.conversationId)}">${escapeHtml(run.conversationId)}</span>
                               ${!local ? `<span class="badge badge-muted run-remote-badge" title="非本机/非本人会话（${escapeHtml(remoteTooltip)}），无法在本机直接打开">@${escapeHtml(remoteOwnerLabel)}</span>` : ''}
                             </div>
                             ${run.note ? `<span class="run-note">${escapeHtml(run.note)}</span>` : ''}`
                      }
                    </div>
                    <div class="run-actions">
                      ${
                        local || isBrowserMode
                          ? `<button class="btn btn-sm btn-ghost" data-copy-conv="${escapeHtml(run.conversationId)}" title="复制会话 ID">复制 ID</button>`
                          : ''
                      }
                      <select class="inline-select" data-run-status="${escapeHtml(run.id)}" title="会话执行状态">
                        ${RUN_STATUS_OPTIONS.map(
                          (rs) => `<option value="${rs}" ${rs === run.status ? 'selected' : ''}>${RUN_STATUS_LABELS[rs]}</option>`,
                        ).join('')}
                      </select>
                      <button class="btn btn-sm btn-danger" data-delete-run="${escapeHtml(run.id)}" title="解除关联">×</button>
                    </div>
                  </div>
                `;
              })
              .join('')
          : `<div style="color:var(--text-3);font-size:12px;">${
              isBrowserMode
                ? '暂无关联会话。点击上方“+ 关联会话”手动绑定。'
                : '暂无关联会话。点击上方“新开迭代会话”会自动绑定。'
            }</div>`
      }
    </div>
  `;

  backdrop.classList.remove('hidden');
  backdrop.onclick = (event) => {
    if (event.target === backdrop) {
      state.selectedTaskId = null;
      backdrop.classList.add('hidden');
    }
  };

  drawer.querySelector('#d-close')?.addEventListener('click', () => {
    state.selectedTaskId = null;
    backdrop.classList.add('hidden');
  });
  drawer.querySelector('#d-edit-task')?.addEventListener('click', () => {
    openTaskEditorModal(feature, { existing: task });
  });
  drawer.querySelector('#d-status')?.addEventListener('change', (e) => {
    const val = (e.target as HTMLSelectElement).value as TaskStatus;
    void moveOrReorderTask(task.id, val, null);
  });
  drawer.querySelector('#d-assignee')?.addEventListener('change', async (e) => {
    const val = (e.target as HTMLSelectElement).value;
    const res = await invokeStorylineTool('update_task', {
      taskId: task.id,
      assignee: val,
      expectedVersion: task.version,
    });
    if (res) showToastMessage(`已指派给 ${val}`);
  });
  drawer.querySelector('#d-owner')?.addEventListener('change', async (e) => {
    const val = (e.target as HTMLInputElement).value.trim();
    if (val === task.owner) return;
    const res = await invokeStorylineTool('update_task', {
      taskId: task.id,
      owner: val,
      expectedVersion: task.version,
    });
    if (res) showToastMessage(val ? `已设置负责人：${val}` : '已清空负责人');
  });
  drawer.querySelector('#d-release')?.addEventListener('change', async (e) => {
    const val = (e.target as HTMLInputElement).value.trim();
    if (val === (task.release ?? '')) return;
    const res = await invokeStorylineTool('update_task', {
      taskId: task.id,
      release: val,
      expectedVersion: task.version,
    });
    if (res) showToastMessage(val ? `已设置版本：${val}` : '已清空版本');
  });
  drawer.querySelector('#d-preview-pack')?.addEventListener('click', () => {
    void openContextPackPreviewModal(feature, task);
  });
  drawer.querySelector('#d-launch')?.addEventListener('click', () => {
    openLaunchConversationConfirmModal(feature, task, false);
  });
  drawer.querySelector('#d-attach')?.addEventListener('click', () => {
    void attachFeatureContextToChat(feature, task);
  });
  drawer.querySelector('#d-ai-summary')?.addEventListener('click', () => {
    openAiPrecipitateModal(feature, task, 'done', false);
  });
  drawer.querySelector('#d-manual-summary')?.addEventListener('click', () => {
    openRecordSummaryModal(task, 'done');
  });
  drawer.querySelector('#d-sync-runs')?.addEventListener('click', () => {
    void triggerRunsStatusSync();
  });
  drawer.querySelector('#d-link-run')?.addEventListener('click', () => {
    openLinkRunModal(task);
  });
  drawer.querySelector('#d-delete')?.addEventListener('click', () => {
    openConfirmDangerModal({
      title: '确认删除迭代任务？',
      bodyHtml: `将永久删除任务 <strong>${escapeHtml(task.title)}</strong> 及其下 <strong>${runs.length}</strong> 条关联会话记录。`,
      confirmLabel: '确认删除',
      onConfirm: async () => {
        state.selectedTaskId = null;
        await invokeStorylineTool('delete_task', { taskId: task.id });
        showToastMessage('已删除任务');
      },
    });
  });

  drawer.querySelectorAll<HTMLButtonElement>('[data-copy-conv]').forEach((btn) => {
    btn.addEventListener('click', () => {
      void copyTextToClipboard(btn.dataset.copyConv!, '已复制会话 ID', '复制会话 ID');
    });
  });
  drawer.querySelectorAll<HTMLSelectElement>('[data-run-status]').forEach((select) => {
    select.addEventListener('change', async () => {
      const runId = select.dataset.runStatus!;
      const nextRunStatus = select.value as RunStatus;
      const targetRun = state.snapshot.runs.find((r) => r.id === runId);
      const res = await invokeStorylineTool('update_run', {
        runId,
        status: nextRunStatus,
        expectedVersion: targetRun?.version,
      });
      if (res) showToastMessage(`会话状态已更新为「${RUN_STATUS_LABELS[nextRunStatus]}」`);
    });
  });
  drawer.querySelectorAll<HTMLButtonElement>('[data-delete-run]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const runId = btn.dataset.deleteRun!;
      await invokeStorylineTool('delete_run', { runId });
      showToastMessage('已解除会话关联');
    });
  });
}

function renderStorylineApp(): void {
  const badge = document.getElementById('surface-badge');
  if (badge) {
    if (isBrowserMode) {
      const actorLabel = state.actor?.displayName;
      badge.textContent = actorLabel ? `Web · ${actorLabel}` : 'Web 独立模式';
      badge.className = 'badge badge-accent';
    } else {
      badge.textContent = state.canSendMessage
        ? 'Aux Pane（支持直启会话）'
        : 'Global 全页';
      badge.className = state.canSendMessage ? 'badge badge-accent' : 'badge badge-muted';
    }
  }

  renderTopbarSyncStatus();
  renderOfflineBanner();
  renderStorylineRailAndSwitcher();
  const activeFeature = getSelectedFeature();
  renderStorylineBanner(activeFeature);

  if (activeFeature) {
    if (state.viewMode === 'timeline') {
      renderTimelineStage(activeFeature);
    } else {
      renderKanbanStage(activeFeature);
    }
  } else {
    const stage = document.getElementById('board-stage');
    if (stage) stage.innerHTML = '';
  }

  renderTaskDrawer();
}

async function initializeStorylineApp(): Promise<void> {
  document.getElementById('btn-toggle-rail')?.addEventListener('click', () => {
    state.railCollapsed = !state.railCollapsed;
    renderStorylineApp();
  });
  document.getElementById('btn-sync-settings')?.addEventListener('click', () => {
    if (isBrowserMode) {
      openBrowserSessionModal('manual');
    } else {
      void openSyncSettingsModal();
    }
  });
  document.getElementById('btn-sync-runs')?.addEventListener('click', () => {
    void triggerRunsStatusSync();
  });
  document.getElementById('btn-backup')?.addEventListener('click', () => {
    void openBackupRestoreModal();
  });
  document.getElementById('btn-refresh')?.addEventListener('click', () => {
    void reloadBoardSnapshot();
  });
  document.getElementById('btn-new-feature')?.addEventListener('click', () => {
    openFeatureEditorModal();
  });

  document.getElementById('rail-search')?.addEventListener('input', (e) => {
    state.searchQuery = (e.target as HTMLInputElement).value;
    renderStorylineApp();
  });
  document.querySelectorAll<HTMLButtonElement>('[data-scope-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.scopeFilter;
      if (next === 'all' || next === 'local' || next === 'remote') {
        state.scopeFilter = next;
        state.selectedTaskId = null;
        renderStorylineApp();
      }
    });
  });
  document.getElementById('compact-scope-filter')?.addEventListener('change', (e) => {
    const next = (e.target as HTMLSelectElement).value;
    if (next === 'all' || next === 'local' || next === 'remote') {
      state.scopeFilter = next;
      state.selectedTaskId = null;
      renderStorylineApp();
    }
  });
  document.getElementById('rail-project-filter')?.addEventListener('change', (e) => {
    state.projectFilter = (e.target as HTMLSelectElement).value;
    state.selectedTaskId = null;
    renderStorylineApp();
  });
  document.getElementById('rail-release-filter')?.addEventListener('change', (e) => {
    state.releaseFilter = (e.target as HTMLSelectElement).value;
    state.selectedTaskId = null;
    renderStorylineApp();
  });
  document.getElementById('compact-release-filter')?.addEventListener('change', (e) => {
    state.releaseFilter = (e.target as HTMLSelectElement).value;
    state.selectedTaskId = null;
    renderStorylineApp();
  });
  document.getElementById('btn-toggle-archived')?.addEventListener('click', () => {
    state.showArchived = !state.showArchived;
    renderStorylineApp();
  });
  document.getElementById('compact-feature-select')?.addEventListener('change', (e) => {
    state.selectedFeatureId = (e.target as HTMLSelectElement).value || null;
    state.selectedTaskId = null;
    renderStorylineApp();
  });
  document.getElementById('compact-show-archived')?.addEventListener('change', (e) => {
    state.showArchived = (e.target as HTMLInputElement).checked;
    renderStorylineApp();
  });

  // Default to collapsed rail in narrow viewports so kanban has maximum width.
  if (window.innerWidth <= 760) {
    state.railCollapsed = true;
  }

  // Auto-refresh when returning to the board so remote/agent writes appear automatically.
  let lastAutoRefreshAt = 0;
  const triggerThrottledRefresh = (): void => {
    if (isBrowserMode && browserAuthRequired) return;
    const now = Date.now();
    if (now - lastAutoRefreshAt < 2500) return;
    lastAutoRefreshAt = now;
    void reloadBoardSnapshot();
  };
  window.addEventListener('focus', triggerThrottledRefresh);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') triggerThrottledRefresh();
  });

  if (isBrowserMode && browserClient) {
    document.getElementById('btn-sync-runs')?.classList.add('hidden');
    state.canSendMessage = false;
    state.canUpdateContext = false;
    state.actor = browserClient.getActorContext();
    renderStorylineApp();

    try {
      const health = await browserClient.probeHealth();
      browserServerAuthRequired = health.authRequired;
    } catch (err) {
      browserConnectionError = err instanceof Error ? err.message : String(err);
      renderStorylineApp();
    }

    await reloadBoardSnapshot();
    if (!browserAuthRequired && !browserConnectionError) {
      restartBrowserEventSubscription();
    }
    window.addEventListener('beforeunload', stopBrowserEventSubscription);
    return;
  }

  if (!app) return;

  app.ontoolinput = () => {
    const badge = document.getElementById('surface-badge');
    if (badge) badge.textContent = '加载中…';
  };

  app.ontoolresult = (result) => {
    if (result.structuredContent) {
      applyServerPayload(result.structuredContent);
    }
  };

  app.onhostcontextchanged = (ctx) => {
    if (ctx.theme) applyDocumentTheme(ctx.theme);
    if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  };

  await app.connect();

  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

  const caps = app.getHostCapabilities();
  state.canSendMessage = Boolean(caps?.message);
  state.canUpdateContext = Boolean(caps?.updateModelContext);

  if (state.snapshot.features.length === 0) {
    await reloadBoardSnapshot();
  } else {
    renderStorylineApp();
  }
}

void initializeStorylineApp();
