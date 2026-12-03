import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import type {
  ConversationAssignmentSuggestion,
  UnlinkedConversationItem,
} from '../server/conversationDiscovery.js';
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
import {
  renderInlineMarkdownToSafeHtml,
  renderMarkdownToSafeHtml,
} from './markdown.js';
import {
  persistUiLocale,
  resolveInitialLocale,
  translateUi,
  type UiLocale,
  type UiMessageKey,
} from './i18n.js';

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

interface UiState {
  locale: UiLocale;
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
  unlinkedConversations: UnlinkedConversationItem[];
  unlinkedAvailable: boolean;
  unlinkedUnavailableReason: string;
}

const state: UiState = {
  locale: resolveInitialLocale(),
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
  unlinkedConversations: [],
  unlinkedAvailable: true,
  unlinkedUnavailableReason: '',
};

function t(key: UiMessageKey, vars?: Record<string, string | number>): string {
  return translateUi(state.locale, key, vars);
}

function getTaskStatusLabel(status: TaskStatus): string {
  return t(`status.${status}.label` as UiMessageKey);
}

function getTaskStatusShort(status: TaskStatus): string {
  return t(`status.${status}.short` as UiMessageKey);
}

function getRunStatusLabel(status: RunStatus): string {
  return t(`runStatus.${status}` as UiMessageKey);
}

function applyStaticShellTranslations(): void {
  document.documentElement.lang = state.locale === 'zh' ? 'zh-CN' : 'en';

  const toggleRailBtn = document.getElementById('btn-toggle-rail');
  if (toggleRailBtn) toggleRailBtn.title = t('topbar.toggleRailTitle');

  renderUnlinkedInboxButton();

  const syncRunsBtn = document.getElementById('btn-sync-runs');
  if (syncRunsBtn) {
    syncRunsBtn.textContent = t('topbar.syncRuns');
    syncRunsBtn.title = t('topbar.syncRunsTitle');
  }

  const backupBtn = document.getElementById('btn-backup');
  if (backupBtn) {
    backupBtn.textContent = t('topbar.backup');
    backupBtn.title = t('topbar.backupTitle');
  }

  const refreshBtn = document.getElementById('btn-refresh');
  if (refreshBtn) {
    refreshBtn.textContent = t('topbar.refresh');
    refreshBtn.title = t('topbar.refreshTitle');
  }

  const localeBtn = document.getElementById('btn-toggle-locale');
  if (localeBtn) {
    const label = t('topbar.localeSwitchLabel');
    const title = t('topbar.localeSwitchTitle');
    localeBtn.textContent = label;
    localeBtn.title = title;
    localeBtn.setAttribute('aria-label', title);
  }

  const newFeatureBtn = document.getElementById('btn-new-feature');
  if (newFeatureBtn) newFeatureBtn.textContent = t('topbar.newStoryline');

  const compactScopeSelect = document.getElementById(
    'compact-scope-filter',
  ) as HTMLSelectElement | null;
  if (compactScopeSelect) {
    compactScopeSelect.title = t('rail.scopeFilterTitle');
    const scopeMap: Record<string, UiMessageKey> = {
      all: 'rail.scopeAll',
      local: 'rail.scopeLocal',
      remote: 'rail.scopeRemote',
    };
    Array.from(compactScopeSelect.options).forEach((opt) => {
      const msgKey = scopeMap[opt.value];
      if (msgKey) opt.textContent = t(msgKey);
    });
  }

  const compactReleaseSelect = document.getElementById(
    'compact-release-filter',
  ) as HTMLSelectElement | null;
  if (compactReleaseSelect) {
    compactReleaseSelect.title = t('rail.releaseFilterTitle');
    const allOpt = compactReleaseSelect.querySelector<HTMLOptionElement>('option[value=""]');
    if (allOpt) allOpt.textContent = t('rail.allReleases');
  }

  const compactArchivedLabel = document.getElementById('compact-archived-label');
  if (compactArchivedLabel) compactArchivedLabel.textContent = t('rail.compactArchived');

  const railSectionLabel = document.getElementById('rail-section-label');
  if (railSectionLabel) railSectionLabel.textContent = t('rail.title');

  const archivedBtn = document.getElementById('btn-toggle-archived');
  if (archivedBtn) {
    const archivedCount = state.snapshot.features.filter((f) => f.archived).length;
    archivedBtn.title = t('rail.archivedToggleTitle');
    archivedBtn.textContent = state.showArchived
      ? t('rail.hideArchived', { count: archivedCount })
      : t('rail.showArchived', { count: archivedCount });
  }

  const railSearch = document.getElementById('rail-search') as HTMLInputElement | null;
  if (railSearch) railSearch.placeholder = t('rail.searchPlaceholder');

  const railScopeFilter = document.getElementById('rail-scope-filter');
  if (railScopeFilter) {
    railScopeFilter.setAttribute('aria-label', t('rail.scopeFilterAria'));
  }
  document.querySelectorAll<HTMLButtonElement>('[data-scope-filter]').forEach((btn) => {
    const val = btn.dataset.scopeFilter;
    if (val === 'all') btn.textContent = t('rail.scopeAll');
    else if (val === 'local') btn.textContent = t('rail.scopeLocal');
    else if (val === 'remote') btn.textContent = t('rail.scopeRemote');
  });

  const projectSelect = document.getElementById('rail-project-filter') as HTMLSelectElement | null;
  if (projectSelect) {
    projectSelect.title = t('rail.projectFilterTitle');
    const allOpt = projectSelect.querySelector<HTMLOptionElement>('option[value=""]');
    if (allOpt) allOpt.textContent = t('rail.allProducts');
  }

  const releaseSelect = document.getElementById('rail-release-filter') as HTMLSelectElement | null;
  if (releaseSelect) {
    releaseSelect.title = t('rail.releaseFilterTitle');
    const allOpt = releaseSelect.querySelector<HTMLOptionElement>('option[value=""]');
    if (allOpt) allOpt.textContent = t('rail.allReleases');
  }
}

function toggleUiLocale(): void {
  state.locale = state.locale === 'zh' ? 'en' : 'zh';
  persistUiLocale(state.locale);
  applyStaticShellTranslations();
  renderStorylineApp();
}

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
    <p style="color:var(--text-2);margin:0 0 8px;">${t('manualCopy.hint')}</p>
    <div class="form-field" style="margin-bottom:0;">
      <textarea id="manual-copy-box" readonly style="min-height:84px;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;">${escapeHtml(text)}</textarea>
    </div>
    <div class="modal-actions">
      <button id="m-close" class="btn btn-primary">${escapeHtml(t('common.close'))}</button>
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
  fallbackTitle = t('manualCopy.defaultTitle'),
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

function collectDistinctTaskReleases(options?: {
  project?: string;
  scope?: 'all' | StorageScope;
  includeArchived?: boolean;
}): string[] {
  const project = options?.project ?? '';
  const scope = options?.scope ?? 'all';
  const includeArchived = options?.includeArchived ?? true;

  const allowedFeatureIds =
    project || scope !== 'all' || !includeArchived
      ? new Set(
          state.snapshot.features
            .filter((feature) => {
              if (!includeArchived && feature.archived) return false;
              if (scope !== 'all' && getFeatureScope(feature) !== scope) return false;
              if (project && feature.project !== project) return false;
              return true;
            })
            .map((feature) => feature.id),
        )
      : null;

  return Array.from(
    new Set(
      state.snapshot.tasks
        .filter((task) => !allowedFeatureIds || allowedFeatureIds.has(task.featureId))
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
          showToastMessage(t('toast.versionConflict'));
          await reloadBoardSnapshot();
          return null;
        }
        showToastMessage(errObj?.message || t('toast.callFailed', { name }));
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
        showToastMessage(t('toast.authRequired'));
        if (!browserSessionModalOpen) {
          openBrowserSessionModal('auth_required');
        }
        return null;
      }
      browserConnectionError = err instanceof Error ? err.message : String(err);
      renderStorylineApp();
      showToastMessage(t('toast.requestError', { error: browserConnectionError }));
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
        showToastMessage(t('toast.versionConflict'));
        await reloadBoardSnapshot();
        return null;
      }
      showToastMessage(t('toast.callFailed', { name }));
      return null;
    }
    const structured = (result.structuredContent ?? null) as Record<string, unknown> | null;
    if (structured) applyServerPayload(structured);
    return structured;
  } catch (err) {
    showToastMessage(
      t('toast.toolError', { error: err instanceof Error ? err.message : String(err) }),
    );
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
    showToastMessage(report.reason || t('toast.syncRunsUnavailable'));
    return;
  }
  if (report.checked === 0) {
    showToastMessage(t('toast.syncRunsNone'));
  } else {
    showToastMessage(
      t('toast.syncRunsResult', {
        checked: report.checked ?? 0,
        updated: report.updated ?? 0,
      }),
    );
  }
}

function renderUnlinkedInboxButton(): void {
  const btn = document.getElementById('btn-unlinked-inbox');
  if (!btn) return;
  if (isBrowserMode) {
    btn.classList.add('hidden');
    return;
  }
  btn.classList.remove('hidden');
  btn.title = t('topbar.unlinkedInboxTitle');
  const label = document.getElementById('unlinked-inbox-label');
  if (label) label.textContent = t('topbar.unlinkedInbox');
  const badge = document.getElementById('unlinked-inbox-badge');
  if (badge) {
    const count = state.unlinkedConversations.length;
    badge.textContent = String(count);
    badge.classList.toggle('hidden', count <= 0);
  }
}

async function refreshUnlinkedConversations(options?: { silent?: boolean }): Promise<boolean> {
  if (isBrowserMode || !app) return false;
  try {
    const result = await app.callServerTool({
      name: 'list_unlinked_conversations',
      arguments: { limit: 30 },
    });
    if (result.isError) {
      if (!options?.silent) {
        showToastMessage(t('toast.callFailed', { name: 'list_unlinked_conversations' }));
      }
      return false;
    }
    const structured = (result.structuredContent ?? null) as Record<string, unknown> | null;
    if (!structured) return false;
    state.unlinkedAvailable = Boolean(structured.available);
    state.unlinkedUnavailableReason =
      typeof structured.reason === 'string' ? structured.reason : '';
    state.unlinkedConversations = Array.isArray(structured.unlinked)
      ? (structured.unlinked as UnlinkedConversationItem[])
      : [];
    renderUnlinkedInboxButton();
    return true;
  } catch (err) {
    if (!options?.silent) {
      showToastMessage(
        t('toast.toolError', { error: err instanceof Error ? err.message : String(err) }),
      );
    }
    return false;
  }
}

function openModalDialog(html: string, options?: { wide?: boolean }): HTMLElement {
  const backdrop = document.getElementById('modal-backdrop')!;
  const dialog = document.getElementById('modal-dialog')!;
  dialog.classList.toggle('modal-wide', Boolean(options?.wide));
  dialog.innerHTML = html;
  backdrop.classList.remove('hidden');
  backdrop.onclick = (event) => {
    if (event.target === backdrop) closeModalDialog();
  };
  return dialog;
}

function closeModalDialog(): void {
  browserSessionModalOpen = false;
  document.getElementById('modal-dialog')?.classList.remove('modal-wide');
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
      <button id="m-cancel" class="btn btn-ghost">${escapeHtml(t('common.cancel'))}</button>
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
        <label>${escapeHtml(t('featureModal.scopeLabel'))}</label>
        <div class="scope-choice-group">
          <label class="scope-choice-option">
            <input type="radio" name="f-scope" value="local" ${defaultScope === 'local' ? 'checked' : ''} />
            <span>
              <span class="scope-choice-title">${escapeHtml(t('featureModal.scopeLocalTitle'))}</span>
              <span class="scope-choice-desc">${escapeHtml(t('featureModal.scopeLocalDesc'))}</span>
            </span>
          </label>
          <label class="scope-choice-option ${canUseRemote ? '' : 'disabled'}">
            <input type="radio" name="f-scope" value="remote" ${defaultScope === 'remote' ? 'checked' : ''} ${canUseRemote ? '' : 'disabled'} />
            <span>
              <span class="scope-choice-title">${escapeHtml(t('featureModal.scopeRemoteTitle'))}</span>
              <span class="scope-choice-desc">${escapeHtml(t('featureModal.scopeRemoteDesc'))}</span>
            </span>
          </label>
        </div>
        ${
          canUseRemote
            ? ''
            : `<div class="scope-hint">${escapeHtml(t('featureModal.scopeOfflineHint'))}</div>`
        }
      </div>
    `;

  const dialog = openModalDialog(`
    <h3 class="modal-title">${escapeHtml(isEdit ? t('featureModal.editTitle') : t('featureModal.createTitle'))}</h3>
    ${scopeSelectorHtml}
    <div class="form-field">
      <label>${escapeHtml(t('featureModal.titleLabel'))}</label>
      <input id="f-title" placeholder="${escapeHtml(t('featureModal.titlePlaceholder'))}" value="${escapeHtml(existing?.title ?? '')}" />
    </div>
    <div class="form-field">
      <label>${escapeHtml(t('featureModal.projectLabel'))}</label>
      <input id="f-project" list="project-suggestions" placeholder="${escapeHtml(t('featureModal.projectPlaceholder'))}" value="${escapeHtml(existing?.project ?? state.projectFilter)}" />
      <datalist id="project-suggestions">${projectDatalist}</datalist>
    </div>
    <div class="form-field">
      <label>${escapeHtml(t('featureModal.specLabel'))}</label>
      <textarea id="f-spec" placeholder="${escapeHtml(t('featureModal.specPlaceholder'))}">${escapeHtml(existing?.spec ?? '')}</textarea>
    </div>
    <div class="form-field">
      <label>${escapeHtml(t('featureModal.decisionsLabel'))}</label>
      <textarea id="f-decisions">${escapeHtml((existing?.decisions ?? []).join('\n'))}</textarea>
    </div>
    <div class="form-field">
      <label>${escapeHtml(t('featureModal.keyFilesLabel'))}</label>
      <textarea id="f-files">${escapeHtml((existing?.keyFiles ?? []).join('\n'))}</textarea>
    </div>
    <div class="modal-actions" style="justify-content:${isEdit ? 'space-between' : 'flex-end'};">
      ${isEdit ? `<button id="m-delete-feature" class="btn btn-danger">${escapeHtml(t('featureModal.deleteBtn'))}</button>` : ''}
      <div style="display:flex;gap:8px;">
        <button id="m-cancel" class="btn btn-ghost">${escapeHtml(t('common.cancel'))}</button>
        <button id="m-save" class="btn btn-primary">${escapeHtml(t('common.save'))}</button>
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
      showToastMessage(t('featureModal.toastTitleRequired'));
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
      if (res) showToastMessage(t('featureModal.toastUpdated'));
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
            ? t('featureModal.toastCreated')
            : scope === 'remote'
              ? t('featureModal.toastCreatedRemote')
              : t('featureModal.toastCreatedLocal'),
        );
      }
    }
  });
}

function openPublishFeatureConfirmModal(feature: FeatureRecord): void {
  const taskCount = state.snapshot.tasks.filter((t) => t.featureId === feature.id).length;
  const runCount = state.snapshot.runs.filter((r) => r.featureId === feature.id).length;
  const bodyHtml = t('publishModal.body', {
    title: `<strong>${escapeHtml(feature.title)}</strong>`,
    taskCount: `<strong>${taskCount}</strong>`,
    runCount: `<strong>${runCount}</strong>`,
  });
  const dialog = openModalDialog(`
    <h3 class="modal-title">${escapeHtml(t('publishModal.title'))}</h3>
    <p style="color:var(--text-2);margin:0 0 12px;">${bodyHtml}</p>
    <div class="modal-actions">
      <button id="m-cancel" class="btn btn-ghost">${escapeHtml(t('common.cancel'))}</button>
      <button id="m-publish" class="btn btn-primary">${escapeHtml(t('publishModal.confirm'))}</button>
    </div>
  `);
  dialog.querySelector('#m-cancel')?.addEventListener('click', closeModalDialog);
  dialog.querySelector('#m-publish')?.addEventListener('click', async () => {
    const publishBtn = dialog.querySelector('#m-publish') as HTMLButtonElement | null;
    if (publishBtn) {
      publishBtn.disabled = true;
      publishBtn.textContent = t('publishModal.publishing');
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
      showToastMessage(t('publishModal.toastPublished', { title: feature.title }));
    }
  });
}

function openBrowserSessionModal(reason: 'manual' | 'auth_required' = 'manual'): void {
  if (!browserClient) return;
  const session = browserClient.getSessionConfig();
  const hasSavedToken = Boolean(session.token);
  const needAuthNotice = reason === 'auth_required' || browserAuthRequired;
  const statusBannerHtml = needAuthNotice
    ? `<div class="sync-test-result error">${escapeHtml(t('browserSessionModal.bannerAuthRequired'))}</div>`
    : browserServerAuthRequired
      ? `<div class="sync-test-result ok">${escapeHtml(t('browserSessionModal.bannerAuthOk'))}</div>`
      : `<div class="sync-test-result">${escapeHtml(t('browserSessionModal.bannerNoAuth', { origin: window.location.origin }))}</div>`;

  browserSessionModalOpen = true;
  const dialog = openModalDialog(`
    <h3 class="modal-title">${escapeHtml(t('browserSessionModal.title'))}</h3>
    ${statusBannerHtml}
    <div class="form-field">
      <label>${escapeHtml(browserServerAuthRequired || needAuthNotice ? t('browserSessionModal.tokenRequired') : t('browserSessionModal.tokenOptional'))}</label>
      <input
        id="web-token"
        type="password"
        autocomplete="off"
        placeholder="${escapeHtml(hasSavedToken ? t('browserSessionModal.tokenPlaceholderSaved') : t('browserSessionModal.tokenPlaceholderNew'))}"
      />
      ${
        hasSavedToken
          ? `<label class="sync-inline-check">
               <input id="web-clear-token" type="checkbox" />
               <span>${escapeHtml(t('browserSessionModal.clearToken'))}</span>
             </label>`
          : ''
      }
    </div>
    <div class="sync-form-row">
      <div class="form-field">
        <label>${escapeHtml(t('browserSessionModal.displayName'))}</label>
        <input id="web-display-name" placeholder="${escapeHtml(t('browserSessionModal.displayNamePlaceholder'))}" value="${escapeHtml(session.displayName)}" />
      </div>
      <div class="form-field">
        <label>${escapeHtml(t('browserSessionModal.userId'))}</label>
        <input id="web-user-id" placeholder="${escapeHtml(t('browserSessionModal.userIdPlaceholder'))}" value="${escapeHtml(session.userId)}" />
      </div>
    </div>
    <div class="modal-actions">
      <button id="m-cancel" type="button" class="btn btn-ghost">${escapeHtml(t('common.cancel'))}</button>
      <button id="m-web-save" type="button" class="btn btn-primary">${escapeHtml(t('browserSessionModal.saveBtn'))}</button>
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
    saveBtn.textContent = t('browserSessionModal.connecting');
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
        showToastMessage(t('browserSessionModal.toastSaved'));
      }
    } finally {
      saveBtn.disabled = false;
      saveBtn.textContent = t('browserSessionModal.saveBtn');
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
    <h3 class="modal-title">${escapeHtml(t('syncModal.title'))}</h3>
    <label class="sync-toggle-row">
      <span style="font-weight:600;">${escapeHtml(t('syncModal.enableLabel'))}</span>
      <input id="sync-enabled" type="checkbox" ${enabled ? 'checked' : ''} />
    </label>
    <div class="form-field">
      <label>${escapeHtml(t('syncModal.serverUrl'))}</label>
      <input id="sync-server-url" placeholder="http://127.0.0.1:8787" value="${escapeHtml(serverUrl)}" />
    </div>
    <div class="form-field">
      <label>${escapeHtml(t('syncModal.token'))}</label>
      <input
        id="sync-token"
        type="password"
        autocomplete="off"
        placeholder="${escapeHtml(hasToken ? t('browserSessionModal.tokenPlaceholderSaved') : t('syncModal.tokenPlaceholderNew'))}"
      />
      ${
        hasToken
          ? `<label class="sync-inline-check">
               <input id="sync-clear-token" type="checkbox" />
               <span>${escapeHtml(t('browserSessionModal.clearToken'))}</span>
             </label>`
          : ''
      }
    </div>
    <div class="sync-form-row">
      <div class="form-field">
        <label>${escapeHtml(t('syncModal.displayName'))}</label>
        <input id="sync-display-name" placeholder="${escapeHtml(state.actor?.displayName || 'alice')}" value="${escapeHtml(displayName)}" />
      </div>
      <div class="form-field">
        <label>${escapeHtml(t('browserSessionModal.userId'))}</label>
        <input id="sync-user-id" placeholder="${escapeHtml(state.actor?.userId || t('syncModal.userIdFallbackPlaceholder'))}" value="${escapeHtml(userId)}" />
      </div>
    </div>
    <div id="sync-test-result" class="sync-test-result hidden"></div>
    <div class="modal-actions" style="justify-content:space-between;">
      <button id="m-sync-test" type="button" class="btn">${escapeHtml(t('syncModal.testBtn'))}</button>
      <div style="display:flex;gap:8px;">
        <button id="m-cancel" type="button" class="btn btn-ghost">${escapeHtml(t('common.cancel'))}</button>
        <button id="m-sync-save" type="button" class="btn btn-primary">${escapeHtml(t('syncModal.saveBtn'))}</button>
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
      setTestResult('error', t('syncModal.testUrlRequired'));
      return;
    }
    testBtn.disabled = true;
    testBtn.textContent = t('syncModal.testing');
    setTestResult('info', t('syncModal.testInProgress'));
    try {
      const payload: Record<string, unknown> = { serverUrl: urlVal };
      if (tokenVal) {
        payload.token = tokenVal;
      }
      const res = await invokeStorylineTool('test_sync_connection', payload);
      if (res && res.ok === true) {
        const authHint = res.authRequired
          ? t('syncModal.testAuthVerified')
          : t('syncModal.testNoAuth');
        setTestResult('ok', t('syncModal.testSuccess', { hint: authHint }));
      } else {
        const errMsg =
          typeof res?.error === 'string' && res.error
            ? res.error
            : t('syncModal.testFallbackError');
        setTestResult('error', t('syncModal.testFailed', { error: errMsg }));
      }
    } finally {
      testBtn.disabled = false;
      testBtn.textContent = t('syncModal.testBtn');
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
      setTestResult('error', t('syncModal.saveUrlRequired'));
      return;
    }

    saveBtn.disabled = true;
    saveBtn.textContent = t('syncModal.saving');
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
        showToastMessage(t('syncModal.toastLocalMode'));
      } else if (isRemoteConnected()) {
        showToastMessage(t('syncModal.toastSynced'));
      } else {
        showToastMessage(t('syncModal.toastSavedOffline'));
      }
    } finally {
      saveBtn.disabled = false;
      saveBtn.textContent = t('syncModal.saveBtn');
    }
  });
}

function openDeleteFeatureConfirmModal(feature: FeatureRecord): void {
  const taskCount = state.snapshot.tasks.filter((t) => t.featureId === feature.id).length;
  const runCount = state.snapshot.runs.filter((r) => r.featureId === feature.id).length;
  openConfirmDangerModal({
    title: t('deleteFeatureModal.title'),
    bodyHtml: t('deleteFeatureModal.body', {
      title: `<strong>${escapeHtml(feature.title)}</strong>`,
      taskCount: `<strong>${taskCount}</strong>`,
      runCount: `<strong>${runCount}</strong>`,
    }),
    confirmLabel: t('common.confirmDelete'),
    onConfirm: async () => {
      if (state.selectedFeatureId === feature.id) {
        state.selectedFeatureId = null;
        state.selectedTaskId = null;
      }
      await invokeStorylineTool('delete_feature', { featureId: feature.id });
      showToastMessage(t('deleteFeatureModal.toastDeleted', { title: feature.title }));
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
      `<option value="${s}" ${s === selectedStatus ? 'selected' : ''}>${escapeHtml(getTaskStatusLabel(s))}</option>`,
  ).join('');
  const assigneeOptions = ASSIGNEES.map(
    (a) => `<option value="${a}" ${a === selectedAssignee ? 'selected' : ''}>${a}</option>`,
  ).join('');
  const releaseDatalist = collectDistinctTaskReleases({
    project: feature.project || undefined,
  })
    .map((r) => `<option value="${escapeHtml(r)}"></option>`)
    .join('');

  const modalTitle = isEdit
    ? t('taskModal.editTitle', { id: existing!.id })
    : t('taskModal.createTitle', { featureTitle: feature.title });

  const dialog = openModalDialog(`
    <h3 class="modal-title">${escapeHtml(modalTitle)}</h3>
    <div class="form-field">
      <label>${escapeHtml(t('taskModal.titleLabel'))}</label>
      <input id="t-title" placeholder="${escapeHtml(t('taskModal.titlePlaceholder'))}" value="${escapeHtml(existing?.title ?? '')}" />
    </div>
    <div class="form-field">
      <label>${escapeHtml(t('taskModal.descLabel'))}</label>
      <textarea id="t-desc" placeholder="${escapeHtml(t('taskModal.descPlaceholder'))}">${escapeHtml(existing?.description ?? '')}</textarea>
    </div>
    <div class="form-field">
      <label>${escapeHtml(t('taskModal.statusLabel'))}</label>
      <select id="t-status">${statusOptions}</select>
    </div>
    <div class="form-field">
      <label>${escapeHtml(t('taskModal.assigneeLabel'))}</label>
      <select id="t-assignee">${assigneeOptions}</select>
    </div>
    <div class="form-field">
      <label>${escapeHtml(t('taskModal.ownerLabel'))}</label>
      <input id="t-owner" placeholder="${escapeHtml(t('taskModal.ownerPlaceholder', { name: state.actor?.displayName || 'alice' }))}" value="${escapeHtml(existing?.owner ?? '')}" />
    </div>
    <div class="form-field">
      <label>${escapeHtml(t('taskModal.releaseLabel'))}</label>
      <input id="t-release" list="release-suggestions" placeholder="${escapeHtml(t('drawer.releasePlaceholder'))}" value="${escapeHtml(existing?.release ?? state.releaseFilter)}" />
      <datalist id="release-suggestions">${releaseDatalist}</datalist>
    </div>
    <div class="modal-actions">
      <button id="m-cancel" class="btn btn-ghost">${escapeHtml(t('common.cancel'))}</button>
      <button id="m-save" class="btn btn-primary">${escapeHtml(isEdit ? t('taskModal.saveEdit') : t('taskModal.createBtn'))}</button>
    </div>
  `);

  dialog.querySelector('#m-cancel')?.addEventListener('click', closeModalDialog);
  dialog.querySelector('#m-save')?.addEventListener('click', async () => {
    const title = (dialog.querySelector('#t-title') as HTMLInputElement).value.trim();
    if (!title) {
      showToastMessage(t('taskModal.toastTitleRequired'));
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
      if (res) showToastMessage(t('taskModal.toastUpdated'));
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
      if (res) showToastMessage(t('taskModal.toastCreated'));
    }
  });
}

interface SummaryDraftPrefill {
  summary?: string;
  commitHash?: string;
  newDecisions?: string[];
  newKeyFiles?: string[];
}

function openRecordSummaryModal(
  task: TaskRecord,
  presetStatus: TaskStatus = 'done',
  isTransitionPrompt = false,
  prefill?: SummaryDraftPrefill,
): void {
  const statusOptions = ALL_STATUSES.map(
    (s) =>
      `<option value="${s}" ${s === presetStatus ? 'selected' : ''}>${escapeHtml(getTaskStatusLabel(s))}</option>`,
  ).join('');

  const heading = isTransitionPrompt
    ? t('summaryModal.transitionTitle', { status: getTaskStatusShort(presetStatus) })
    : t('summaryModal.manualTitle', { title: task.title });

  const initialSummary = prefill?.summary ?? task.summary;
  const initialCommit = prefill?.commitHash ?? task.commitHash;
  const initialDecisions = (prefill?.newDecisions ?? []).join('\n');
  const initialKeyFiles = (prefill?.newKeyFiles ?? []).join('\n');

  const dialog = openModalDialog(`
    <h3 class="modal-title">${escapeHtml(heading)}</h3>
    <div class="form-field">
      <label>${escapeHtml(t('summaryModal.summaryLabel'))}</label>
      <textarea id="s-summary" placeholder="${escapeHtml(t('summaryModal.summaryPlaceholder'))}">${escapeHtml(initialSummary)}</textarea>
    </div>
    <div class="form-field">
      <label>${escapeHtml(t('summaryModal.commitLabel'))}</label>
      <input id="s-commit" placeholder="${escapeHtml(t('summaryModal.commitPlaceholder'))}" value="${escapeHtml(initialCommit)}" />
    </div>
    <div class="form-field">
      <label>${escapeHtml(t('summaryModal.decisionsLabel'))}</label>
      <textarea id="s-decisions" placeholder="${escapeHtml(t('summaryModal.decisionsPlaceholder'))}">${escapeHtml(initialDecisions)}</textarea>
    </div>
    <div class="form-field">
      <label>${escapeHtml(t('summaryModal.keyFilesLabel'))}</label>
      <textarea id="s-files" placeholder="src/orders/refund.ts">${escapeHtml(initialKeyFiles)}</textarea>
    </div>
    <div class="form-field">
      <label>${escapeHtml(t('summaryModal.statusLabel'))}</label>
      <select id="s-status">${statusOptions}</select>
    </div>
    <div class="modal-actions">
      <button id="m-cancel" class="btn btn-ghost">${escapeHtml(isTransitionPrompt ? t('summaryModal.skipMoveOnly') : t('common.cancel'))}</button>
      <button id="m-save" class="btn btn-primary">${escapeHtml(t('summaryModal.saveBtn'))}</button>
    </div>
  `);

  dialog.querySelector('#m-cancel')?.addEventListener('click', closeModalDialog);
  dialog.querySelector('#m-save')?.addEventListener('click', async () => {
    const summary = (dialog.querySelector('#s-summary') as HTMLTextAreaElement).value.trim();
    if (!summary) {
      showToastMessage(t('summaryModal.toastSummaryRequired'));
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
    if (res) showToastMessage(t('summaryModal.toastSaved'));
  });
}

function buildAiPrecipitationPrompt(
  feature: FeatureRecord,
  task: TaskRecord,
  nextStatus: TaskStatus,
  extraHint = '',
): string {
  return [
    t('aiPrecipitate.promptIntro'),
    `- Storyline: ${feature.title} (\`${feature.id}\`)`,
    `- Task: ${task.title} (\`${task.id}\`)`,
    t('aiPrecipitate.promptTargetStatus', { status: nextStatus }),
    extraHint ? t('aiPrecipitate.promptExtraHint', { hint: extraHint }) : '',
    '',
    t('aiPrecipitate.promptInstruction'),
    t('aiPrecipitate.promptStep1'),
    t('aiPrecipitate.promptStep2'),
    t('aiPrecipitate.promptStep3'),
    t('aiPrecipitate.promptStep4', { status: nextStatus }),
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
    showToastMessage(t('aiPrecipitate.toastNoSend'));
    return;
  }
  const prompt = buildAiPrecipitationPrompt(feature, task, nextStatus, extraHint);
  try {
    const result = await app.sendMessage({
      role: 'user',
      content: [{ type: 'text', text: prompt }],
    });
    if (result.isError) {
      showToastMessage(t('aiPrecipitate.toastRejected'));
      return;
    }
    showToastMessage(t('aiPrecipitate.toastSent'));
  } catch (err) {
    showToastMessage(
      t('aiPrecipitate.toastSendFailed', {
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }
}

function openAiPrecipitateModal(
  feature: FeatureRecord,
  task: TaskRecord,
  presetStatus: TaskStatus = 'done',
  fromDragHandoff = false,
): void {
  if (isBrowserMode) {
    openRecordSummaryModal(task, presetStatus, fromDragHandoff);
    return;
  }

  const statusOptions = ALL_STATUSES.map(
    (s) =>
      `<option value="${s}" ${s === presetStatus ? 'selected' : ''}>${escapeHtml(getTaskStatusLabel(s))}</option>`,
  ).join('');

  const heading = fromDragHandoff
    ? t('aiPrecipitate.dragTitle', { status: getTaskStatusShort(presetStatus) })
    : t('aiPrecipitate.manualTitle', { title: task.title });

  const dialog = openModalDialog(`
    <h3 class="modal-title">${escapeHtml(heading)}</h3>
    <p style="color:var(--text-2);margin:0 0 10px;">
      ${t('aiPrecipitate.descBg')}
    </p>
    <div class="form-field">
      <label>${escapeHtml(t('aiPrecipitate.statusLabel'))}</label>
      <select id="ai-p-status">${statusOptions}</select>
    </div>
    <div class="form-field">
      <label>${escapeHtml(t('aiPrecipitate.hintLabel'))}</label>
      <input id="ai-p-hint" placeholder="${escapeHtml(t('aiPrecipitate.hintPlaceholder'))}" />
    </div>
    <div class="modal-actions" style="justify-content:space-between;flex-wrap:wrap;gap:8px;">
      <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
        <button id="m-manual" class="btn btn-ghost btn-sm">${escapeHtml(t('aiPrecipitate.switchManual'))}</button>
        ${
          state.canSendMessage
            ? `<button id="m-ai-run" class="btn btn-sm">${escapeHtml(t('aiPrecipitate.sendBtn'))}</button>`
            : ''
        }
        <button id="m-ai-copy" class="btn btn-sm">${escapeHtml(t('aiPrecipitate.copyBtn'))}</button>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
        <button id="m-cancel" class="btn btn-ghost">${escapeHtml(fromDragHandoff ? t('summaryModal.skipMoveOnly') : t('common.cancel'))}</button>
        <button id="m-ai-bg" class="btn btn-primary">${escapeHtml(t('aiPrecipitate.bgGenerateBtn'))}</button>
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
    await copyTextToClipboard(prompt, t('aiPrecipitate.toastCopied'));
  });
  dialog.querySelector('#m-ai-bg')?.addEventListener('click', async () => {
    const bgBtn = dialog.querySelector('#m-ai-bg') as HTMLButtonElement | null;
    if (!bgBtn || bgBtn.disabled) return;

    const chosenStatus = (dialog.querySelector('#ai-p-status') as HTMLSelectElement)
      .value as TaskStatus;
    const extraHint = (dialog.querySelector('#ai-p-hint') as HTMLInputElement).value.trim();

    bgBtn.disabled = true;
    bgBtn.textContent = t('aiPrecipitate.bgGenerating');

    const res = await invokeStorylineTool('generate_iteration_summary_draft', {
      taskId: task.id,
      ...(extraHint ? { extraHint } : {}),
      locale: state.locale,
    });

    const draftObj =
      res && res.available === true && res.draft && typeof res.draft === 'object'
        ? (res.draft as Record<string, unknown>)
        : null;

    if (draftObj) {
      const prefill: SummaryDraftPrefill = {
        summary: typeof draftObj.summary === 'string' ? draftObj.summary : '',
        commitHash: typeof draftObj.commitHash === 'string' ? draftObj.commitHash : '',
        newDecisions: Array.isArray(draftObj.newDecisions)
          ? draftObj.newDecisions.filter((item): item is string => typeof item === 'string')
          : [],
        newKeyFiles: Array.isArray(draftObj.newKeyFiles)
          ? draftObj.newKeyFiles.filter((item): item is string => typeof item === 'string')
          : [],
      };
      const latestTask = state.snapshot.tasks.find((item) => item.id === task.id) ?? task;
      closeModalDialog();
      openRecordSummaryModal(latestTask, chosenStatus, fromDragHandoff, prefill);
      showToastMessage(t('aiPrecipitate.toastBgGenerated'));
      return;
    }

    bgBtn.disabled = false;
    bgBtn.textContent = t('aiPrecipitate.bgGenerateBtn');
    const reason =
      res && typeof res.reason === 'string' && res.reason.trim() ? res.reason.trim() : '';
    if (reason) {
      showToastMessage(reason);
    } else if (res !== null) {
      showToastMessage(t('aiPrecipitate.toastBgUnavailable'));
    }
  });
}

function openLaunchConversationConfirmModal(
  feature: FeatureRecord,
  task: TaskRecord,
  fromDragHandoff = false,
): void {
  if (!state.canSendMessage) {
    showToastMessage(t('launchModal.toastNoSend'));
    return;
  }

  const titleText = fromDragHandoff ? t('launchModal.dragTitle') : t('launchModal.manualTitle');
  const bodyHtml = t('launchModal.body', {
    featureTitle: `<strong>${escapeHtml(feature.title)}</strong>`,
    taskTitle: `<strong>${escapeHtml(task.title)}</strong>`,
    taskId: escapeHtml(task.id),
  });

  const dialog = openModalDialog(`
    <h3 class="modal-title">${escapeHtml(titleText)}</h3>
    <p style="color:var(--text-2);margin:0 0 10px;">${bodyHtml}</p>
    <div class="form-field">
      <label>${escapeHtml(t('launchModal.extraLabel'))}</label>
      <textarea id="launch-extra" placeholder="${escapeHtml(t('launchModal.extraPlaceholder'))}"></textarea>
    </div>
    <div class="modal-actions">
      <button id="m-skip" class="btn btn-ghost">${escapeHtml(fromDragHandoff ? t('launchModal.later') : t('common.cancel'))}</button>
      <button id="m-launch" class="btn btn-primary">${escapeHtml(t('launchModal.confirmBtn'))}</button>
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
      <h3 class="modal-title">${escapeHtml(t('linkRunModal.title', { title: task.title }))}</h3>
      <div class="form-field">
        <label>${escapeHtml(t('linkRunModal.convIdRequired'))}</label>
        <input id="r-conv" placeholder="${escapeHtml(t('linkRunModal.convIdPlaceholder'))}" autocomplete="off" />
      </div>
      <div class="form-field">
        <label>${escapeHtml(t('linkRunModal.convTitleLabel'))}</label>
        <input id="r-conv-title" placeholder="${escapeHtml(t('linkRunModal.convTitlePlaceholder'))}" />
      </div>
      <div class="form-field">
        <label>${escapeHtml(t('linkRunModal.noteLabel'))}</label>
        <input id="r-note" placeholder="${escapeHtml(t('linkRunModal.notePlaceholder'))}" />
      </div>
      <div class="modal-actions">
        <button id="m-cancel" class="btn btn-ghost">${escapeHtml(t('common.cancel'))}</button>
        <button id="m-save-manual" class="btn btn-primary">${escapeHtml(t('linkRunModal.linkBtn'))}</button>
      </div>
    `);

    const convInput = dialog.querySelector('#r-conv') as HTMLInputElement;
    const convTitleInput = dialog.querySelector('#r-conv-title') as HTMLInputElement;
    const noteInput = dialog.querySelector('#r-note') as HTMLInputElement;

    dialog.querySelector('#m-cancel')?.addEventListener('click', closeModalDialog);
    dialog.querySelector('#m-save-manual')?.addEventListener('click', async () => {
      const conversationId = convInput.value.trim();
      if (!conversationId) {
        showToastMessage(t('linkRunModal.toastConvIdRequired'));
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
        showToastMessage(
          t('linkRunModal.toastLinked', {
            name: conversationTitle || conversationId.slice(0, 8),
          }),
        );
      }
    });

    convInput.focus();
    return;
  }

  const existingConvIds = new Set(getRunsForTask(task.id).map((run) => run.conversationId));

  const dialog = openModalDialog(`
    <h3 class="modal-title">${escapeHtml(t('linkRunModal.title', { title: task.title }))}</h3>
    <div class="form-field">
      <label>${escapeHtml(t('linkRunModal.searchLabel'))}</label>
      <input id="r-search" placeholder="${escapeHtml(t('linkRunModal.searchPlaceholder'))}" autocomplete="off" />
    </div>
    <div id="r-results" class="conv-search-list">
      <div class="conv-search-empty">${escapeHtml(t('linkRunModal.loading'))}</div>
    </div>
    <div class="form-field">
      <label>${escapeHtml(t('linkRunModal.noteBindLabel'))}</label>
      <input id="r-note" placeholder="${escapeHtml(t('linkRunModal.notePlaceholder'))}" />
    </div>
    <details id="r-manual-details" class="conv-manual-details">
      <summary>${escapeHtml(t('linkRunModal.manualSummary'))}</summary>
      <div class="form-field" style="margin-top:6px;">
        <input id="r-conv" placeholder="${escapeHtml(t('linkRunModal.manualPlaceholder'))}" />
      </div>
      <div style="display:flex;justify-content:flex-end;">
        <button id="m-save-manual" class="btn btn-sm btn-primary">${escapeHtml(t('linkRunModal.bindById'))}</button>
      </div>
    </details>
    <div class="modal-actions" style="margin-top:10px;">
      <button id="m-cancel" class="btn btn-ghost">${escapeHtml(t('common.close'))}</button>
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
        reason || t('linkRunModal.unavailable'),
      )}</div>`;
      return;
    }
    if (items.length === 0) {
      resultsEl.innerHTML = `<div class="conv-search-empty">${escapeHtml(t('linkRunModal.noMatch'))}</div>`;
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
            >${escapeHtml(linked ? t('linkRunModal.linked') : t('linkRunModal.bind'))}</button>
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
        showToastMessage(
          t('linkRunModal.toastLinked', {
            name: conversationTitle || conversationId.slice(0, 8),
          }),
        );
      });
    });
  };

  const executeConversationSearch = async (query: string): Promise<void> => {
    const seq = ++searchSeq;
    resultsEl.innerHTML = `<div class="conv-search-empty">${escapeHtml(t('linkRunModal.searching'))}</div>`;
    const res = await invokeStorylineTool('search_conversations', {
      query,
      limit: 20,
    });
    if (seq !== searchSeq) return;
    if (!res) {
      renderSearchResults(false, [], t('linkRunModal.searchFailed'));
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
      showToastMessage(t('linkRunModal.toastConvIdRequired'));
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
    showToastMessage(t('linkRunModal.toastLinkedGeneric'));
  });

  void executeConversationSearch('');
  searchInput.focus();
}

interface UnlinkedTriageRowDraft {
  checked: boolean;
  action: 'attach_feature' | 'new_feature';
  featureId: string;
  newFeatureTitle: string;
  newFeatureProject: string;
  taskTitle: string;
  reason: string;
  aiSkipped: boolean;
}

function openUnlinkedInboxModal(): void {
  if (isBrowserMode) return;

  const NEW_FEATURE_VALUE = '__new__';
  const drafts = new Map<string, UnlinkedTriageRowDraft>();
  let isLoading = state.unlinkedConversations.length === 0;
  let isAnalyzing = false;
  let isArchiving = false;

  const getActiveFeatures = (): FeatureRecord[] =>
    state.snapshot.features.filter((f) => !f.archived);

  const ensureRowDraft = (item: UnlinkedConversationItem): UnlinkedTriageRowDraft => {
    const existing = drafts.get(item.id);
    if (existing) return existing;
    const activeFeatures = getActiveFeatures();
    const preferredFeatureId =
      state.selectedFeatureId && activeFeatures.some((f) => f.id === state.selectedFeatureId)
        ? state.selectedFeatureId
        : activeFeatures[0]?.id ?? '';
    const draft: UnlinkedTriageRowDraft = {
      checked: false,
      action: preferredFeatureId ? 'attach_feature' : 'new_feature',
      featureId: preferredFeatureId,
      newFeatureTitle: item.title,
      newFeatureProject: item.detectedProduct || '',
      taskTitle: item.title,
      reason: '',
      aiSkipped: false,
    };
    drafts.set(item.id, draft);
    return draft;
  };

  const dialog = openModalDialog(
    `
    <div class="inbox-modal-header">
      <div style="display:flex;align-items:center;gap:8px;">
        <h3 class="modal-title" style="margin:0;">${escapeHtml(t('inboxModal.title'))}</h3>
        <span id="inbox-modal-count" class="badge badge-muted">0</span>
      </div>
      <div class="inbox-modal-header-actions">
        <button id="inbox-ai-triage" class="btn btn-sm btn-primary">${escapeHtml(t('inboxModal.aiTriageBtn'))}</button>
        <button id="inbox-refresh" class="btn btn-sm btn-ghost">${escapeHtml(t('inboxModal.refreshBtn'))}</button>
      </div>
    </div>
    <div id="inbox-select-bar" class="inbox-select-bar hidden">
      <label class="inbox-select-all">
        <input id="inbox-check-all" type="checkbox" />
        <span>${escapeHtml(t('inboxModal.selectAll'))}</span>
      </label>
      <span id="inbox-selected-summary"></span>
    </div>
    <div id="inbox-list" class="inbox-list"></div>
    <div class="inbox-modal-footer">
      <span id="inbox-footer-hint" style="font-size:12px;color:var(--text-2);"></span>
      <div style="display:flex;gap:8px;">
        <button id="inbox-close" class="btn btn-ghost">${escapeHtml(t('common.close'))}</button>
        <button id="inbox-archive" class="btn btn-primary" disabled>${escapeHtml(t('inboxModal.archiveSelected'))}</button>
      </div>
    </div>
  `,
    { wide: true },
  );

  const countBadge = dialog.querySelector('#inbox-modal-count') as HTMLSpanElement;
  const aiBtn = dialog.querySelector('#inbox-ai-triage') as HTMLButtonElement;
  const refreshBtn = dialog.querySelector('#inbox-refresh') as HTMLButtonElement;
  const selectBar = dialog.querySelector('#inbox-select-bar') as HTMLDivElement;
  const checkAllInput = dialog.querySelector('#inbox-check-all') as HTMLInputElement;
  const selectedSummaryEl = dialog.querySelector('#inbox-selected-summary') as HTMLSpanElement;
  const listEl = dialog.querySelector('#inbox-list') as HTMLDivElement;
  const footerHintEl = dialog.querySelector('#inbox-footer-hint') as HTMLSpanElement;
  const archiveBtn = dialog.querySelector('#inbox-archive') as HTMLButtonElement;

  const isModalStillOpen = (): boolean => {
    const backdrop = document.getElementById('modal-backdrop');
    return Boolean(dialog.isConnected && backdrop && !backdrop.classList.contains('hidden'));
  };

  const syncSelectionControls = (): void => {
    const items = state.unlinkedConversations;
    let checkedCount = 0;
    for (const item of items) {
      if (drafts.get(item.id)?.checked) checkedCount += 1;
    }
    countBadge.textContent = String(items.length);
    const summaryText = t('inboxModal.selectedCount', { count: checkedCount });
    selectedSummaryEl.textContent = summaryText;
    footerHintEl.textContent = items.length > 0 ? summaryText : '';
    checkAllInput.checked = items.length > 0 && checkedCount === items.length;
    checkAllInput.indeterminate = checkedCount > 0 && checkedCount < items.length;
    aiBtn.disabled = isAnalyzing || isLoading || isArchiving || items.length === 0;
    aiBtn.textContent = isAnalyzing ? t('inboxModal.aiTriaging') : t('inboxModal.aiTriageBtn');
    refreshBtn.disabled = isAnalyzing || isLoading || isArchiving;
    refreshBtn.textContent = isLoading ? t('inboxModal.refreshing') : t('inboxModal.refreshBtn');
    archiveBtn.disabled = isAnalyzing || isLoading || isArchiving || checkedCount === 0;
    archiveBtn.textContent = isArchiving
      ? t('inboxModal.archiving')
      : t('inboxModal.archiveSelected');
  };

  const renderInboxList = (): void => {
    const items = state.unlinkedConversations;
    const activeFeatures = getActiveFeatures();

    if (isLoading) {
      selectBar.classList.add('hidden');
      listEl.innerHTML = `<div class="conv-search-empty">${escapeHtml(t('inboxModal.loading'))}</div>`;
      syncSelectionControls();
      return;
    }

    if (!state.unlinkedAvailable) {
      selectBar.classList.add('hidden');
      listEl.innerHTML = `<div class="conv-search-empty">${escapeHtml(
        state.unlinkedUnavailableReason || t('inboxModal.unavailable'),
      )}</div>`;
      syncSelectionControls();
      return;
    }

    if (items.length === 0) {
      selectBar.classList.add('hidden');
      listEl.innerHTML = `<div class="conv-search-empty">${escapeHtml(t('inboxModal.empty'))}</div>`;
      syncSelectionControls();
      return;
    }

    selectBar.classList.remove('hidden');

    const featureOptionsHtml = activeFeatures
      .map((f) => {
        const label = f.project ? `[${f.project}] ${f.title}` : f.title;
        return `<option value="${escapeHtml(f.id)}">${escapeHtml(label)}</option>`;
      })
      .join('');

    listEl.innerHTML = items
      .map((item) => {
        const draft = ensureRowDraft(item);
        const selectedVal =
          draft.action === 'attach_feature' &&
          draft.featureId &&
          activeFeatures.some((f) => f.id === draft.featureId)
            ? draft.featureId
            : NEW_FEATURE_VALUE;
        const isNewFeature = selectedVal === NEW_FEATURE_VALUE;
        const dateText = formatShortConversationTime(item.updatedAt);
        const reasonText = draft.reason
          ? draft.aiSkipped
            ? `${t('inboxModal.skipHintPrefix')}${draft.reason}`
            : draft.reason
          : '';

        return `
          <div class="inbox-row ${draft.aiSkipped && !draft.checked ? 'inbox-row-skipped' : ''}" data-inbox-id="${escapeHtml(item.id)}">
            <div class="inbox-row-top">
              <label class="inbox-row-title-wrap">
                <input type="checkbox" data-row-check="${escapeHtml(item.id)}" ${draft.checked ? 'checked' : ''} />
                <span class="inbox-row-title" title="${escapeHtml(item.preview || item.title)}">${escapeHtml(item.title)}</span>
              </label>
              <div class="inbox-row-meta">
                ${item.detectedProduct ? `<span class="badge badge-muted inbox-product-badge" title="${escapeHtml(item.detectedProduct)}">${escapeHtml(item.detectedProduct)}</span>` : ''}
                ${dateText ? `<span class="inbox-row-date">${escapeHtml(dateText)}</span>` : ''}
                <button class="btn btn-sm btn-ghost" data-row-dismiss="${escapeHtml(item.id)}">${escapeHtml(t('inboxModal.dismissBtn'))}</button>
              </div>
            </div>
            <div class="inbox-row-controls">
              <select data-row-target="${escapeHtml(item.id)}">
                ${featureOptionsHtml}
                <option value="${NEW_FEATURE_VALUE}">${escapeHtml(t('inboxModal.newStorylineOpt'))}</option>
              </select>
              <input
                type="text"
                data-row-task-title="${escapeHtml(item.id)}"
                placeholder="${escapeHtml(t('inboxModal.taskTitlePlaceholder'))}"
                value="${escapeHtml(draft.taskTitle)}"
              />
            </div>
            ${
              isNewFeature
                ? `
                  <div class="inbox-new-feature-fields">
                    <input
                      type="text"
                      data-row-new-feature="${escapeHtml(item.id)}"
                      placeholder="${escapeHtml(t('inboxModal.newFeaturePlaceholder'))}"
                      value="${escapeHtml(draft.newFeatureTitle)}"
                    />
                    <input
                      type="text"
                      data-row-new-project="${escapeHtml(item.id)}"
                      placeholder="${escapeHtml(t('inboxModal.projectPlaceholder'))}"
                      value="${escapeHtml(draft.newFeatureProject)}"
                    />
                  </div>
                `
                : ''
            }
            ${
              reasonText
                ? `<div class="inbox-reason ${draft.aiSkipped ? 'is-skip' : ''}">${escapeHtml(reasonText)}</div>`
                : ''
            }
          </div>
        `;
      })
      .join('');

    // Set selected values on <select> elements and bind listeners
    items.forEach((item) => {
      const draft = ensureRowDraft(item);
      const rowEl = listEl.querySelector<HTMLElement>(
        `.inbox-row[data-inbox-id="${CSS.escape(item.id)}"]`,
      );
      if (!rowEl) return;

      const selectEl = rowEl.querySelector<HTMLSelectElement>('[data-row-target]');
      if (selectEl) {
        const selectedVal =
          draft.action === 'attach_feature' &&
          draft.featureId &&
          activeFeatures.some((f) => f.id === draft.featureId)
            ? draft.featureId
            : NEW_FEATURE_VALUE;
        selectEl.value = selectedVal;
        selectEl.addEventListener('change', () => {
          const val = selectEl.value;
          if (val === NEW_FEATURE_VALUE) {
            draft.action = 'new_feature';
            draft.featureId = '';
            if (!draft.newFeatureTitle) draft.newFeatureTitle = item.title;
            if (!draft.newFeatureProject && item.detectedProduct) {
              draft.newFeatureProject = item.detectedProduct;
            }
          } else {
            draft.action = 'attach_feature';
            draft.featureId = val;
          }
          draft.checked = true;
          draft.aiSkipped = false;
          renderInboxList();
        });
      }

      const checkEl = rowEl.querySelector<HTMLInputElement>('[data-row-check]');
      checkEl?.addEventListener('change', () => {
        draft.checked = checkEl.checked;
        rowEl.classList.toggle('inbox-row-skipped', draft.aiSkipped && !draft.checked);
        syncSelectionControls();
      });

      const taskInput = rowEl.querySelector<HTMLInputElement>('[data-row-task-title]');
      taskInput?.addEventListener('input', () => {
        draft.taskTitle = taskInput.value;
        if (!draft.checked && taskInput.value.trim()) {
          draft.checked = true;
          if (checkEl) checkEl.checked = true;
          syncSelectionControls();
        }
      });

      const newFeatInput = rowEl.querySelector<HTMLInputElement>('[data-row-new-feature]');
      newFeatInput?.addEventListener('input', () => {
        draft.newFeatureTitle = newFeatInput.value;
        if (!draft.checked && newFeatInput.value.trim()) {
          draft.checked = true;
          if (checkEl) checkEl.checked = true;
          syncSelectionControls();
        }
      });

      const newProjInput = rowEl.querySelector<HTMLInputElement>('[data-row-new-project]');
      newProjInput?.addEventListener('input', () => {
        draft.newFeatureProject = newProjInput.value;
      });

      const dismissBtn = rowEl.querySelector<HTMLButtonElement>('[data-row-dismiss]');
      dismissBtn?.addEventListener('click', async () => {
        dismissBtn.disabled = true;
        const res = await invokeStorylineTool('dismiss_unlinked_conversations', {
          conversationIds: [item.id],
        });
        if (!res) {
          dismissBtn.disabled = false;
          return;
        }
        state.unlinkedConversations = state.unlinkedConversations.filter((c) => c.id !== item.id);
        drafts.delete(item.id);
        renderUnlinkedInboxButton();
        showToastMessage(t('inboxModal.toastDismissed'));
        if (isModalStillOpen()) {
          renderInboxList();
        }
      });
    });

    syncSelectionControls();
  };

  checkAllInput.addEventListener('change', () => {
    const next = checkAllInput.checked;
    for (const item of state.unlinkedConversations) {
      const draft = ensureRowDraft(item);
      draft.checked = next;
    }
    renderInboxList();
  });

  refreshBtn.addEventListener('click', async () => {
    isLoading = true;
    renderInboxList();
    await refreshUnlinkedConversations({ silent: false });
    isLoading = false;
    if (isModalStillOpen()) {
      renderInboxList();
    }
  });

  aiBtn.addEventListener('click', async () => {
    const targetIds = state.unlinkedConversations.slice(0, 15).map((c) => c.id);
    if (targetIds.length === 0) return;

    isAnalyzing = true;
    syncSelectionControls();
    const res = await invokeStorylineTool('suggest_conversation_assignments', {
      conversationIds: targetIds,
      locale: state.locale,
    });
    isAnalyzing = false;

    if (!isModalStillOpen()) return;

    if (!res || !res.available) {
      const reason = typeof res?.reason === 'string' && res.reason ? res.reason : '';
      showToastMessage(reason || t('inboxModal.toastAiUnavailable'));
      syncSelectionControls();
      return;
    }

    const suggestions = Array.isArray(res.suggestions)
      ? (res.suggestions as ConversationAssignmentSuggestion[])
      : [];
    const activeFeatureIds = new Set(getActiveFeatures().map((f) => f.id));

    for (const sug of suggestions) {
      const item = state.unlinkedConversations.find((c) => c.id === sug.conversationId);
      if (!item) continue;
      const draft = ensureRowDraft(item);
      draft.reason = sug.reason || '';

      if (sug.action === 'attach_feature' && sug.featureId && activeFeatureIds.has(sug.featureId)) {
        draft.action = 'attach_feature';
        draft.featureId = sug.featureId;
        draft.taskTitle = sug.suggestedTaskTitle || item.title;
        draft.checked = true;
        draft.aiSkipped = false;
      } else if (sug.action === 'new_feature') {
        draft.action = 'new_feature';
        draft.featureId = '';
        draft.newFeatureTitle = sug.suggestedFeatureTitle || item.title;
        draft.newFeatureProject = sug.suggestedProject || item.detectedProduct || '';
        draft.taskTitle = sug.suggestedTaskTitle || item.title;
        draft.checked = true;
        draft.aiSkipped = false;
      } else {
        draft.checked = false;
        draft.aiSkipped = true;
      }
    }

    renderInboxList();
    showToastMessage(t('inboxModal.toastAiDone', { count: suggestions.length }));
  });

  dialog.querySelector('#inbox-close')?.addEventListener('click', closeModalDialog);

  archiveBtn.addEventListener('click', async () => {
    const activeFeatureIds = new Set(getActiveFeatures().map((f) => f.id));
    const assignments: Array<{
      conversationId: string;
      conversationTitle: string;
      action: 'attach_feature' | 'new_feature';
      featureId?: string;
      featureTitle?: string;
      project?: string;
      taskTitle?: string;
    }> = [];

    for (const item of state.unlinkedConversations) {
      const draft = drafts.get(item.id);
      if (!draft?.checked) continue;
      const taskTitle = draft.taskTitle.trim() || item.title;
      if (draft.action === 'attach_feature' && draft.featureId && activeFeatureIds.has(draft.featureId)) {
        assignments.push({
          conversationId: item.id,
          conversationTitle: item.title,
          action: 'attach_feature',
          featureId: draft.featureId,
          taskTitle,
        });
      } else {
        assignments.push({
          conversationId: item.id,
          conversationTitle: item.title,
          action: 'new_feature',
          featureTitle: draft.newFeatureTitle.trim() || item.title,
          project: draft.newFeatureProject.trim() || item.detectedProduct || '',
          taskTitle,
        });
      }
    }

    if (assignments.length === 0) {
      showToastMessage(t('inboxModal.toastNoneSelected'));
      return;
    }

    isArchiving = true;
    syncSelectionControls();
    const res = await invokeStorylineTool('apply_conversation_assignments', { assignments });
    isArchiving = false;

    if (!res) {
      if (isModalStillOpen()) syncSelectionControls();
      return;
    }

    const createdFeatures = typeof res.createdFeatures === 'number' ? res.createdFeatures : 0;
    const createdTasks = typeof res.createdTasks === 'number' ? res.createdTasks : 0;
    const linkedRuns = typeof res.linkedRuns === 'number' ? res.linkedRuns : assignments.length;

    await refreshUnlinkedConversations({ silent: true });
    showToastMessage(
      t('inboxModal.toastArchived', {
        runs: linkedRuns,
        features: createdFeatures,
        tasks: createdTasks,
      }),
    );
    closeModalDialog();
  });

  renderInboxList();
  if (isLoading) {
    void (async () => {
      await refreshUnlinkedConversations({ silent: true });
      isLoading = false;
      if (isModalStillOpen()) {
        renderInboxList();
      }
    })();
  }
}

async function openContextPackPreviewModal(
  feature: FeatureRecord,
  task?: TaskRecord,
): Promise<void> {
  const fetchPackMarkdown = async (preset: string): Promise<string> => {
    const isIndex = preset === 'index';
    const res = await invokeStorylineTool('get_feature_context_pack', {
      featureId: feature.id,
      focusTaskId: task?.id,
      maxDoneTasks: isIndex ? 50 : Number(preset),
      mode: isIndex ? 'index' : 'full',
    });
    return String(res?.markdown ?? '');
  };

  let currentMarkdown = await fetchPackMarkdown('5');
  let viewMode: 'rendered' | 'raw' = 'rendered';
  const dialog = openModalDialog(`
    <div class="modal-header-row">
      <h3 class="modal-title" style="margin:0;">${escapeHtml(t('contextPackModal.title', { title: feature.title }))}</h3>
      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
        <div class="view-switcher" style="margin:0;">
          <button id="pack-mode-rendered" class="view-tab active" type="button">${escapeHtml(t('contextPackModal.modeRendered'))}</button>
          <button id="pack-mode-raw" class="view-tab" type="button">${escapeHtml(t('contextPackModal.modeRaw'))}</button>
        </div>
        <select id="pack-limit" class="inline-select">
          <option value="index">${escapeHtml(t('contextPackModal.optIndex'))}</option>
          <option value="5" selected>${escapeHtml(t('contextPackModal.optCompact'))}</option>
          <option value="15">${escapeHtml(t('contextPackModal.optExtended'))}</option>
          <option value="0">${escapeHtml(t('contextPackModal.optAll'))}</option>
        </select>
      </div>
    </div>
    <div id="pack-rendered" class="md-preview md-content">${renderMarkdownToSafeHtml(currentMarkdown)}</div>
    <pre id="pack-code" class="code-preview hidden">${escapeHtml(currentMarkdown)}</pre>
    <div class="modal-actions">
      <button id="m-copy" class="btn btn-primary">${escapeHtml(t('contextPackModal.copyBtn'))}</button>
      <button id="m-close" class="btn btn-ghost">${escapeHtml(t('common.close'))}</button>
    </div>
  `);

  const syncPackView = (): void => {
    const renderedEl = dialog.querySelector('#pack-rendered');
    const codeEl = dialog.querySelector('#pack-code');
    const btnRendered = dialog.querySelector('#pack-mode-rendered');
    const btnRaw = dialog.querySelector('#pack-mode-raw');
    if (renderedEl) {
      renderedEl.innerHTML = renderMarkdownToSafeHtml(currentMarkdown);
      renderedEl.classList.toggle('hidden', viewMode !== 'rendered');
    }
    if (codeEl) {
      codeEl.textContent = currentMarkdown;
      codeEl.classList.toggle('hidden', viewMode !== 'raw');
    }
    btnRendered?.classList.toggle('active', viewMode === 'rendered');
    btnRaw?.classList.toggle('active', viewMode === 'raw');
  };

  dialog.querySelector('#pack-mode-rendered')?.addEventListener('click', () => {
    viewMode = 'rendered';
    syncPackView();
  });
  dialog.querySelector('#pack-mode-raw')?.addEventListener('click', () => {
    viewMode = 'raw';
    syncPackView();
  });
  dialog.querySelector('#m-close')?.addEventListener('click', closeModalDialog);
  dialog.querySelector('#pack-limit')?.addEventListener('change', async (e) => {
    const preset = (e.target as HTMLSelectElement).value;
    currentMarkdown = await fetchPackMarkdown(preset);
    syncPackView();
  });
  dialog.querySelector('#m-copy')?.addEventListener('click', () => {
    void copyTextToClipboard(currentMarkdown, t('contextPackModal.toastCopied'));
  });
}

async function openBackupRestoreModal(): Promise<void> {
  const res = await invokeStorylineTool('export_board_json', {});
  const exportedJson = String(res?.json ?? '');
  const dialog = openModalDialog(`
    <h3 class="modal-title">${escapeHtml(t('backupModal.title'))}</h3>
    <div class="backup-section">
      <div class="section-label" style="margin-bottom:6px;">${escapeHtml(t('backupModal.exportTitle'))}</div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <button id="b-download" class="btn btn-sm btn-primary">${escapeHtml(t('backupModal.downloadBtn'))}</button>
        <button id="b-copy" class="btn btn-sm">${escapeHtml(t('backupModal.copyBtn'))}</button>
      </div>
    </div>
    <div class="backup-section" style="margin-bottom:0;">
      <div class="section-label" style="margin-bottom:6px;">${escapeHtml(t('backupModal.importTitle'))}</div>
      <div class="form-field">
        <label>${escapeHtml(t('backupModal.fileLabel'))}</label>
        <input id="b-file" type="file" accept=".json,application/json" />
      </div>
      <div class="form-field">
        <label>${escapeHtml(t('backupModal.jsonLabel'))}</label>
        <textarea id="b-json" placeholder='{"features":[...],"tasks":[...],"runs":[...]}'></textarea>
      </div>
      <div class="form-field" style="margin-bottom:0;">
        <label>${escapeHtml(t('backupModal.modeLabel'))}</label>
        <select id="b-mode">
          <option value="merge" selected>${escapeHtml(t('backupModal.modeMergeOpt'))}</option>
          <option value="replace">${escapeHtml(t('backupModal.modeReplaceOpt'))}</option>
        </select>
      </div>
    </div>
    <div class="modal-actions">
      <button id="m-close" class="btn btn-ghost">${escapeHtml(t('common.close'))}</button>
      <button id="b-import" class="btn btn-primary">${escapeHtml(t('backupModal.importBtn'))}</button>
    </div>
  `);

  dialog.querySelector('#m-close')?.addEventListener('click', closeModalDialog);
  dialog.querySelector('#b-copy')?.addEventListener('click', () => {
    void copyTextToClipboard(exportedJson, t('backupModal.toastCopied'));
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
    showToastMessage(t('backupModal.toastDownloaded'));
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
      showToastMessage(t('backupModal.toastEmpty'));
      return;
    }
    try {
      JSON.parse(rawJson);
    } catch {
      showToastMessage(t('backupModal.toastInvalid'));
      return;
    }
    const runImport = async (): Promise<void> => {
      const importRes = await invokeStorylineTool('import_board_json', { json: rawJson, mode });
      if (importRes) {
        showToastMessage(
          t('backupModal.toastImported', {
            mode: mode === 'replace' ? t('backupModal.modeReplace') : t('backupModal.modeMerge'),
            count: Number(importRes.featuresCount ?? 0),
          }),
        );
      }
    };
    closeModalDialog();
    if (mode === 'replace') {
      openConfirmDangerModal({
        title: t('backupModal.replaceConfirmTitle'),
        bodyHtml: t('backupModal.replaceConfirmBody'),
        confirmLabel: t('backupModal.replaceConfirmBtn'),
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
    showToastMessage(t('contextPack.toastNoContext'));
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
    task
      ? t('contextPack.toastMountedTask', { title: task.title })
      : t('contextPack.toastMountedFeature', { title: feature.title }),
  );
}

async function clearAttachedModelContext(): Promise<void> {
  if (!app || !state.canUpdateContext) return;
  await app.updateModelContext({ content: [] });
  state.hasAttachedContext = false;
  renderStorylineApp();
  showToastMessage(t('contextPack.toastCleared'));
}

async function launchIterationConversation(
  feature: FeatureRecord,
  task: TaskRecord,
  extraInstruction = '',
): Promise<void> {
  if (!app || !state.canSendMessage) {
    showToastMessage(t('launchModal.toastNoSend'));
    return;
  }
  const res = await invokeStorylineTool('get_feature_context_pack', {
    featureId: feature.id,
    focusTaskId: task.id,
    maxDoneTasks: 5,
  });
  const markdown = String(res?.markdown ?? '');
  const prompt = [
    t('launchModal.promptIntro'),
    '',
    t('launchModal.promptHeading'),
    `- Task ID: \`${task.id}\``,
    t('launchModal.promptTitle', { title: task.title }),
    task.description ? t('launchModal.promptGoal', { description: task.description }) : '',
    extraInstruction ? t('launchModal.promptExtra', { extra: extraInstruction }) : '',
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
      showToastMessage(t('launchModal.toastRejected'));
      return;
    }

    const newConversationId =
      result._meta?.['com.google.antigravity/message']?.conversationId;
    if (newConversationId) {
      const linkRes = await invokeStorylineTool('link_conversation_run', {
        taskId: task.id,
        conversationId: newConversationId,
        status: 'running',
        note: t('launchModal.runNote', { title: task.title }),
      });
      if (linkRes) {
        showToastMessage(t('launchModal.toastLinked', { id: newConversationId.slice(0, 8) }));
      }
    } else {
      const updateRes = await invokeStorylineTool('update_task', {
        taskId: task.id,
        status: 'in_progress',
        expectedVersion: task.version,
      });
      if (updateRes) showToastMessage(t('launchModal.toastSentFallback'));
    }
  } catch (err) {
    showToastMessage(
      t('launchModal.toastFailed', {
        error: err instanceof Error ? err.message : String(err),
      }),
    );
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
    showToastMessage(t('toast.taskReordered'));
    return;
  }

  showToastMessage(t('toast.taskMoved', { status: getTaskStatusShort(nextStatus) }));

  // Workflow handoffs on status transition
  const updatedTask = state.snapshot.tasks.find((item) => item.id === taskId);
  if (!updatedTask || !feature) return;

  if (nextStatus === 'in_progress' && state.canSendMessage) {
    const hasRunning = getRunsForTask(taskId).some((run) => run.status === 'running');
    if (!hasRunning) {
      openLaunchConversationConfirmModal(feature, updatedTask, true);
    }
  } else if ((nextStatus === 'done' || nextStatus === 'in_review') && !updatedTask.summary.trim()) {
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
      label.textContent = t('syncStatus.authRequired');
      btn.title = t('syncStatus.authRequiredTitle');
    } else if (browserConnectionError) {
      dot.className = 'sync-status-dot sync-dot-offline';
      label.textContent = t('syncStatus.connectionError');
      btn.title = t('syncStatus.connectionErrorTitle', { error: browserConnectionError });
    } else {
      dot.className = 'sync-status-dot sync-dot-connected';
      label.textContent = t('syncStatus.webLiveSync');
      const actorHint = state.actor?.displayName
        ? t('syncStatus.webActorSuffix', { name: state.actor.displayName })
        : '';
      const sseHint = browserSseConnected
        ? t('syncStatus.webSseConnected')
        : t('syncStatus.webConnected');
      btn.title = t('syncStatus.webLiveTitle', { sse: sseHint, actor: actorHint });
    }
    return;
  }

  if (!isRemoteConfigured()) {
    dot.className = 'sync-status-dot sync-dot-local';
    label.textContent = t('syncStatus.localOnly');
    btn.title = t('syncStatus.localOnlyTitle');
  } else if (isRemoteConnected()) {
    dot.className = 'sync-status-dot sync-dot-connected';
    label.textContent = t('syncStatus.shared');
    const url = state.remoteStatus?.serverUrl || state.syncConfig?.serverUrl || '';
    btn.title = url ? t('syncStatus.sharedTitleWithUrl', { url }) : t('syncStatus.sharedTitle');
  } else {
    dot.className = 'sync-status-dot sync-dot-offline';
    label.textContent = t('syncStatus.offline');
    const err = state.remoteStatus?.error
      ? state.locale === 'zh'
        ? `（${state.remoteStatus.error}）`
        : ` (${state.remoteStatus.error})`
      : '';
    btn.title = t('syncStatus.offlineTitle', { error: err });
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
          <span>${escapeHtml(t('offlineBanner.authRequiredText'))}</span>
        </div>
        <div class="offline-banner-actions">
          <button id="btn-web-auth-open" type="button" class="btn btn-sm btn-primary">${escapeHtml(t('offlineBanner.enterToken'))}</button>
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
          <span>${escapeHtml(t('offlineBanner.browserErrorText', { error: browserConnectionError }))}</span>
        </div>
        <div class="offline-banner-actions">
          <button id="btn-offline-retry" type="button" class="btn btn-sm">${escapeHtml(t('offlineBanner.retry'))}</button>
          <button id="btn-offline-settings" type="button" class="btn btn-sm btn-ghost">${escapeHtml(t('offlineBanner.connectionSettings'))}</button>
        </div>
      `;
      const retryBtn = banner.querySelector('#btn-offline-retry') as HTMLButtonElement | null;
      retryBtn?.addEventListener('click', async () => {
        retryBtn.disabled = true;
        retryBtn.textContent = t('offlineBanner.retrying');
        await reloadBoardSnapshot();
        if (!browserAuthRequired && !browserConnectionError) {
          restartBrowserEventSubscription();
          showToastMessage(t('offlineBanner.toastBrowserReconnected'));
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
      <span>${escapeHtml(t('offlineBanner.hostOfflineText', { detail: errDetail }))}</span>
    </div>
    <div class="offline-banner-actions">
      <button id="btn-offline-retry" type="button" class="btn btn-sm">${escapeHtml(t('offlineBanner.retry'))}</button>
      <button id="btn-offline-settings" type="button" class="btn btn-sm btn-ghost">${escapeHtml(t('offlineBanner.syncSettings'))}</button>
    </div>
  `;

  const retryBtn = banner.querySelector('#btn-offline-retry') as HTMLButtonElement | null;
  retryBtn?.addEventListener('click', async () => {
    retryBtn.disabled = true;
    retryBtn.textContent = t('offlineBanner.retrying');
    await reloadBoardSnapshot();
    if (isRemoteConnected()) {
      showToastMessage(t('offlineBanner.toastHostReconnected'));
    } else {
      showToastMessage(t('offlineBanner.toastHostStillOffline'));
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
      `<option value="">${escapeHtml(t('rail.allProductsCount', { count: state.snapshot.features.length }))}</option>`,
      ...projects.map(
        (p) =>
          `<option value="${escapeHtml(p)}" ${p === state.projectFilter ? 'selected' : ''}>${escapeHtml(p)}</option>`,
      ),
    ].join('');
  }

  // Sync release filter options dynamically scoped by selected product/scope/archived state
  const releases = collectDistinctTaskReleases({
    project: state.projectFilter,
    scope: state.scopeFilter,
    includeArchived: state.showArchived,
  });
  if (state.releaseFilter && !releases.includes(state.releaseFilter)) {
    state.releaseFilter = '';
  }
  const releaseOptionsHtml = [
    `<option value="">${escapeHtml(t('rail.allReleases'))}</option>`,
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
      ? t('rail.hideArchived', { count: archivedCount })
      : t('rail.showArchived', { count: archivedCount });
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
                  ? t('rail.compactScopeRemote')
                  : t('rail.compactScopeLocal')
                : '';
              return `<option value="${escapeHtml(f.id)}" ${f.id === activeFeature?.id ? 'selected' : ''}>${escapeHtml(scopeTag)}${f.project ? `[${escapeHtml(f.project)}] ` : ''}${escapeHtml(f.title)}${f.archived ? escapeHtml(t('rail.compactArchivedSuffix')) : ''}</option>`;
            })
            .join('')
        : `<option value="">${escapeHtml(t('rail.compactNoMatch'))}</option>`;
  }

  // Render full rail list
  const container = document.getElementById('feature-list')!;
  if (filteredFeatures.length === 0) {
    container.innerHTML = `<div class="empty-state">${escapeHtml(
      state.snapshot.features.length === 0
        ? t('rail.emptyNoFeatures')
        : t('rail.emptyNoMatch'),
    )}</div>`;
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
            <span class="badge scope-badge scope-${scope}">${escapeHtml(scope === 'remote' ? t('rail.badgeRemote') : t('rail.badgeLocal'))}</span>
            ${feature.project ? `<span class="chip">${escapeHtml(feature.project)}</span>` : ''}
            ${feature.archived ? `<span class="badge badge-muted">${escapeHtml(t('rail.badgeArchived'))}</span>` : ''}
          </div>
          <div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>
          <span class="feature-item-meta">
            <span>${escapeHtml(t('rail.metaDone', { done: doneCount, total: fTasks.length }))}</span>
            <span>${escapeHtml(t('rail.metaDecisions', { count: feature.decisions.length }))}</span>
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
    banner.innerHTML = `<div class="empty-state">${escapeHtml(t('banner.empty'))}</div>`;
    return;
  }

  const featureRuns = state.snapshot.runs.filter((r) => r.featureId === feature.id);
  const visibleTasks = getVisibleFeatureTasks(feature.id);
  const blockedCount = visibleTasks.filter((t) => t.status === 'blocked').length;

  const dossierHtml = state.showDossier
    ? `
      <div class="dossier-expand">
        <div class="dossier-box">
          <div class="section-label">${escapeHtml(t('banner.decisionsTitle', { count: feature.decisions.length }))}</div>
          ${
            feature.decisions.length > 0
              ? `<ul>${feature.decisions.map((d) => `<li>${renderInlineMarkdownToSafeHtml(d)}</li>`).join('')}</ul>`
              : `<div style="color:var(--text-3);margin-top:4px;">${escapeHtml(t('banner.noDecisions'))}</div>`
          }
        </div>
        <div class="dossier-box">
          <div class="section-label">${escapeHtml(t('banner.keyFilesTitle', { count: feature.keyFiles.length }))}</div>
          ${
            feature.keyFiles.length > 0
              ? `<div class="chip-row">${feature.keyFiles.map((f) => `<span class="chip">${escapeHtml(f)}</span>`).join('')}</div>`
              : `<div style="color:var(--text-3);margin-top:4px;">${escapeHtml(t('banner.noKeyFiles'))}</div>`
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
        <span class="badge scope-badge scope-${featureScope}">${escapeHtml(featureScope === 'remote' ? t('rail.badgeRemote') : t('rail.badgeLocal'))}</span>
        ${feature.project ? `<span class="chip">${escapeHtml(feature.project)}</span>` : ''}
        ${feature.archived ? `<span class="badge badge-muted">${escapeHtml(t('rail.badgeArchived'))}</span>` : ''}
      </div>
      <div class="topbar-actions" style="flex-wrap:wrap;">
        ${
          canPublishToShared
            ? `<button id="btn-publish-feature" class="btn btn-sm" title="${escapeHtml(t('banner.publishToSharedTitle'))}">${escapeHtml(t('banner.publishToShared'))}</button>`
            : ''
        }
        <button id="btn-toggle-dossier" class="btn btn-sm btn-ghost">${escapeHtml(state.showDossier ? t('banner.hideDossier') : t('banner.showDossier', { decisions: feature.decisions.length, files: feature.keyFiles.length }))}</button>
        <button id="btn-edit-feature" class="btn btn-sm">${escapeHtml(t('common.edit'))}</button>
        <button id="btn-archive-feature" class="btn btn-sm btn-ghost">${escapeHtml(feature.archived ? t('banner.unarchive') : t('banner.archive'))}</button>
        <button id="btn-delete-feature" class="btn btn-sm btn-danger">${escapeHtml(t('common.delete'))}</button>
        <button id="btn-preview-pack" class="btn btn-sm">${escapeHtml(t('banner.contextPack'))}</button>
        ${
          isBrowserMode
            ? ''
            : `<button id="btn-attach-feature" class="btn btn-sm" ${state.canUpdateContext ? '' : `disabled title="${escapeHtml(t('banner.auxOnlyTitle'))}"`}>${escapeHtml(t('banner.mountContext'))}</button>`
        }
        ${
          !isBrowserMode && state.hasAttachedContext && state.canUpdateContext
            ? `<button id="btn-clear-attach" class="btn btn-sm btn-ghost">${escapeHtml(t('banner.clearMount'))}</button>`
            : ''
        }
        <button id="btn-new-task" class="btn btn-sm btn-primary">${escapeHtml(t('banner.newTask'))}</button>
      </div>
    </div>
    ${feature.spec ? `<div class="banner-spec md-inline">${renderInlineMarkdownToSafeHtml(feature.spec)}</div>` : ''}
    <div class="banner-subbar">
      <div class="view-switcher">
        <button class="view-tab ${state.viewMode === 'kanban' ? 'active' : ''}" data-view="kanban">${escapeHtml(t('banner.tabKanban'))}</button>
        <button class="view-tab ${state.viewMode === 'timeline' ? 'active' : ''}" data-view="timeline">${escapeHtml(t('banner.tabTimeline', { count: featureRuns.length }))}</button>
      </div>
      <div class="banner-pills">
        ${
          state.releaseFilter
            ? `<span class="release-filter-pill" title="${escapeHtml(t('banner.releasePillTitle'))}">${escapeHtml(t('banner.releasePillLabel', { release: state.releaseFilter }))} <button id="btn-clear-release-filter" type="button" class="release-filter-clear" title="${escapeHtml(t('banner.releasePillClearTitle'))}">×</button></span>`
            : ''
        }
        ${
          state.viewMode === 'kanban'
            ? `<button id="btn-toggle-blocked" class="btn btn-sm btn-ghost">${escapeHtml(state.showBlockedCol ? t('banner.hideBlocked') : t('banner.showBlocked', { count: blockedCount }))}</button>`
            : ''
        }
        <span style="font-size:11px;color:var(--text-3);">${escapeHtml(t('banner.boardHint'))}</span>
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
    if (res) {
      showToastMessage(nextArchived ? t('banner.toastArchived') : t('banner.toastRestored'));
    }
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
        <span class="drag-grip" title="${escapeHtml(t('card.dragGripTitle'))}">⋮⋮</span>
      </div>
      ${snippet ? `<div class="task-snippet">${escapeHtml(snippet)}</div>` : ''}
      <div class="task-card-footer">
        <span class="badge badge-accent">${escapeHtml(task.assignee)}</span>
        ${release ? `<span class="badge release-badge" title="${escapeHtml(t('card.releaseTitle'))}">${escapeHtml(release)}</span>` : ''}
        ${owner ? `<span class="badge badge-muted" title="${escapeHtml(t('card.ownerTitle'))}">@${escapeHtml(owner)}</span>` : ''}
        <span class="run-indicator">
          <span class="run-dot ${runDotClass}"></span>
          <span>${escapeHtml(runs.length > 0 ? t('card.runsCount', { count: runs.length }) : t('card.noRuns'))}</span>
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
                  <span>${escapeHtml(getTaskStatusLabel(status))}</span>
                </div>
                <div style="display:flex;align-items:center;gap:4px;">
                  <span class="badge badge-muted">${colTasks.length}</span>
                  <button class="btn btn-sm btn-ghost" data-add-in-col="${status}" title="${escapeHtml(t('kanban.addInColumnTitle'))}">+</button>
                </div>
              </div>
              <div class="kanban-cards">
                ${
                  colTasks.length > 0
                    ? colTasks.map((task) => renderTaskCardHtml(task, getRunsForTask(task.id))).join('')
                    : `<div class="drop-hint">${escapeHtml(t('kanban.dropHint'))}</div>`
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
      ? `<div class="empty-state">${t('timeline.emptyForRelease', { release: `<strong>${escapeHtml(state.releaseFilter)}</strong>` })} <button id="btn-empty-clear-release" class="btn btn-sm btn-ghost">${escapeHtml(t('timeline.clearReleaseFilter'))}</button></div>`
      : `<div class="empty-state">${escapeHtml(t('timeline.emptyNoTasks'))}</div>`;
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
                  <span class="badge badge-muted">${escapeHtml(getTaskStatusShort(task.status))}</span>
                  <span class="badge badge-accent">${escapeHtml(task.assignee)}</span>
                  ${release ? `<span class="badge release-badge" title="${escapeHtml(t('card.releaseTitle'))}">${escapeHtml(release)}</span>` : ''}
                  ${task.owner.trim() ? `<span class="badge badge-muted" title="${escapeHtml(t('card.ownerTitle'))}">@${escapeHtml(task.owner.trim())}</span>` : ''}
                  ${task.commitHash ? `<span class="chip">${escapeHtml(task.commitHash)}</span>` : ''}
                </div>
              </div>
              ${task.description ? `<div class="md-content md-compact" style="margin-top:4px;color:var(--text-2);">${renderMarkdownToSafeHtml(task.description)}</div>` : ''}
              ${task.summary ? `<div class="timeline-summary md-content md-compact">${renderMarkdownToSafeHtml(task.summary)}</div>` : ''}
              <div style="margin-top:8px;font-size:11.5px;color:var(--text-2);">
                ${escapeHtml(t('timeline.linkedRunsLabel'))}${
                  runs.length > 0
                    ? runs.map((r) => `<span class="chip">${escapeHtml(r.conversationTitle || r.conversationId.slice(0, 12))} · ${escapeHtml(getRunStatusLabel(r.status))}</span>`).join(' ')
                    : escapeHtml(t('common.none'))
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
    (s) =>
      `<option value="${s}" ${s === task.status ? 'selected' : ''}>${escapeHtml(getTaskStatusLabel(s))}</option>`,
  ).join('');
  const assigneeOptions = ASSIGNEES.map(
    (a) => `<option value="${a}" ${a === task.assignee ? 'selected' : ''}>${a}</option>`,
  ).join('');
  const releaseDatalist = collectDistinctTaskReleases({
    project: feature.project || undefined,
  })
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
        <button id="d-edit-task" class="btn btn-sm">${escapeHtml(t('common.edit'))}</button>
        <button id="d-close" class="btn btn-sm btn-ghost">${escapeHtml(t('common.close'))}</button>
      </div>
    </div>

    <div class="drawer-section">
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <label style="font-size:11.5px;color:var(--text-2);display:flex;align-items:center;gap:6px;">
          ${escapeHtml(t('drawer.status'))}
          <select id="d-status" class="inline-select">${statusOptions}</select>
        </label>
        <label style="font-size:11.5px;color:var(--text-2);display:flex;align-items:center;gap:6px;">
          ${escapeHtml(t('drawer.assignee'))}
          <select id="d-assignee" class="inline-select">${assigneeOptions}</select>
        </label>
        <label style="font-size:11.5px;color:var(--text-2);display:flex;align-items:center;gap:6px;">
          ${escapeHtml(t('drawer.owner'))}
          <input id="d-owner" class="inline-input" placeholder="${escapeHtml(t('drawer.ownerPlaceholder'))}" value="${escapeHtml(task.owner)}" />
        </label>
        <label style="font-size:11.5px;color:var(--text-2);display:flex;align-items:center;gap:6px;">
          ${escapeHtml(t('drawer.release'))}
          <input id="d-release" class="inline-input" list="drawer-release-suggestions" placeholder="${escapeHtml(t('drawer.releasePlaceholder'))}" value="${escapeHtml(task.release ?? '')}" />
          <datalist id="drawer-release-suggestions">${releaseDatalist}</datalist>
        </label>
      </div>
      ${task.description ? `<div class="md-content md-compact" style="color:var(--text-2);">${renderMarkdownToSafeHtml(task.description)}</div>` : ''}
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:4px;">
        ${
          isBrowserMode
            ? `<button id="d-preview-pack" class="btn btn-sm">${escapeHtml(t('drawer.previewPack'))}</button>`
            : `<button id="d-launch" class="btn btn-sm btn-primary" ${state.canSendMessage ? '' : `disabled title="${escapeHtml(t('banner.auxOnlyTitle'))}"`}>${escapeHtml(t('drawer.startIteration'))}</button>
               <button id="d-attach" class="btn btn-sm" ${state.canUpdateContext ? '' : `disabled title="${escapeHtml(t('banner.auxOnlyTitle'))}"`}>${escapeHtml(t('drawer.mountContext'))}</button>
               <button id="d-ai-summary" class="btn btn-sm">${escapeHtml(t('drawer.aiPrecipitate'))}</button>`
        }
        <button id="d-delete" class="btn btn-sm btn-danger">${escapeHtml(t('drawer.deleteTask'))}</button>
      </div>
    </div>

    <div class="drawer-section">
      <div class="drawer-section-head">
        <span class="section-label">${escapeHtml(t('drawer.summarySection'))}</span>
        <div style="display:flex;align-items:center;gap:6px;">
          ${task.commitHash ? `<span class="chip">commit: ${escapeHtml(task.commitHash)}</span>` : ''}
          <button id="d-manual-summary" class="btn btn-sm btn-ghost">${escapeHtml(t('drawer.editManually'))}</button>
        </div>
      </div>
      ${
        task.summary
          ? `<div class="md-content md-compact" style="color:var(--text-1);">${renderMarkdownToSafeHtml(task.summary)}</div>`
          : `<div style="color:var(--text-3);font-size:12px;">${escapeHtml(t('drawer.emptySummary'))}</div>`
      }
    </div>

    <div class="drawer-section">
      <div class="drawer-section-head">
        <div style="display:flex;align-items:center;gap:6px;">
          <span class="layer-tag">L3</span>
          <span class="section-label">${escapeHtml(t('drawer.runsSection', { count: runs.length }))}</span>
        </div>
        <div style="display:flex;gap:4px;">
          ${
            isBrowserMode
              ? ''
              : `<button id="d-sync-runs" class="btn btn-sm btn-ghost" title="${escapeHtml(t('drawer.syncRunsTitle'))}">${escapeHtml(t('drawer.syncRunsShort'))}</button>`
          }
          <button id="d-link-run" class="btn btn-sm">${escapeHtml(t('drawer.linkRun'))}</button>
        </div>
      </div>
      ${
        runs.length > 0
          ? runs
              .map((run) => {
                const local = isLocalRun(run);
                const remoteOwnerLabel = run.ownerId || run.machineId || t('drawer.remoteFallback');
                const remoteTooltip = [run.ownerId, run.machineId].filter(Boolean).join(' @ ');
                const remoteBadgeTitle = t('drawer.remoteRunTooltip', { info: remoteTooltip });
                return `
                  <div class="run-row">
                    <div class="run-info">
                      ${
                        run.conversationTitle
                          ? `<div class="run-title-row">
                               <span class="run-conv-title" title="${escapeHtml(run.conversationTitle)}">${escapeHtml(run.conversationTitle)}</span>
                               ${!local ? `<span class="badge badge-muted run-remote-badge" title="${escapeHtml(remoteBadgeTitle)}">@${escapeHtml(remoteOwnerLabel)}</span>` : ''}
                             </div>
                             <span class="run-note" title="${escapeHtml(run.conversationId)}">${escapeHtml(run.conversationId.slice(0, 8))}${run.note ? ` · ${escapeHtml(run.note)}` : ''}</span>`
                          : `<div class="run-title-row">
                               <span class="run-conv-id" title="${escapeHtml(run.conversationId)}">${escapeHtml(run.conversationId)}</span>
                               ${!local ? `<span class="badge badge-muted run-remote-badge" title="${escapeHtml(remoteBadgeTitle)}">@${escapeHtml(remoteOwnerLabel)}</span>` : ''}
                             </div>
                             ${run.note ? `<span class="run-note">${escapeHtml(run.note)}</span>` : ''}`
                      }
                    </div>
                    <div class="run-actions">
                      ${
                        local || isBrowserMode
                          ? `<button class="btn btn-sm btn-ghost" data-copy-conv="${escapeHtml(run.conversationId)}" title="${escapeHtml(t('drawer.copyIdTitle'))}">${escapeHtml(t('drawer.copyId'))}</button>`
                          : ''
                      }
                      <select class="inline-select" data-run-status="${escapeHtml(run.id)}" title="${escapeHtml(t('drawer.runStatusTitle'))}">
                        ${RUN_STATUS_OPTIONS.map(
                          (rs) => `<option value="${rs}" ${rs === run.status ? 'selected' : ''}>${escapeHtml(getRunStatusLabel(rs))}</option>`,
                        ).join('')}
                      </select>
                      <button class="btn btn-sm btn-danger" data-delete-run="${escapeHtml(run.id)}" title="${escapeHtml(t('drawer.unlinkRunTitle'))}">×</button>
                    </div>
                  </div>
                `;
              })
              .join('')
          : `<div style="color:var(--text-3);font-size:12px;">${escapeHtml(
              isBrowserMode ? t('drawer.emptyRunsBrowser') : t('drawer.emptyRunsHost'),
            )}</div>`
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
    if (res) showToastMessage(t('drawer.toastAssigned', { assignee: val }));
  });
  drawer.querySelector('#d-owner')?.addEventListener('change', async (e) => {
    const val = (e.target as HTMLInputElement).value.trim();
    if (val === task.owner) return;
    const res = await invokeStorylineTool('update_task', {
      taskId: task.id,
      owner: val,
      expectedVersion: task.version,
    });
    if (res) {
      showToastMessage(
        val ? t('drawer.toastOwnerSet', { owner: val }) : t('drawer.toastOwnerCleared'),
      );
    }
  });
  drawer.querySelector('#d-release')?.addEventListener('change', async (e) => {
    const val = (e.target as HTMLInputElement).value.trim();
    if (val === (task.release ?? '')) return;
    const res = await invokeStorylineTool('update_task', {
      taskId: task.id,
      release: val,
      expectedVersion: task.version,
    });
    if (res) {
      showToastMessage(
        val ? t('drawer.toastReleaseSet', { release: val }) : t('drawer.toastReleaseCleared'),
      );
    }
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
      title: t('drawer.deleteTaskTitle'),
      bodyHtml: t('drawer.deleteTaskBody', {
        title: `<strong>${escapeHtml(task.title)}</strong>`,
        count: `<strong>${runs.length}</strong>`,
      }),
      confirmLabel: t('common.confirmDelete'),
      onConfirm: async () => {
        state.selectedTaskId = null;
        await invokeStorylineTool('delete_task', { taskId: task.id });
        showToastMessage(t('drawer.toastTaskDeleted'));
      },
    });
  });

  drawer.querySelectorAll<HTMLButtonElement>('[data-copy-conv]').forEach((btn) => {
    btn.addEventListener('click', () => {
      void copyTextToClipboard(
        btn.dataset.copyConv!,
        t('drawer.toastCopiedConvId'),
        t('drawer.copyIdTitle'),
      );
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
      if (res) {
        showToastMessage(
          t('drawer.toastRunStatusUpdated', { status: getRunStatusLabel(nextRunStatus) }),
        );
      }
    });
  });
  drawer.querySelectorAll<HTMLButtonElement>('[data-delete-run]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const runId = btn.dataset.deleteRun!;
      await invokeStorylineTool('delete_run', { runId });
      showToastMessage(t('drawer.toastRunUnlinked'));
    });
  });
}

function renderStorylineApp(): void {
  const badge = document.getElementById('surface-badge');
  if (badge) {
    if (isBrowserMode) {
      const actorLabel = state.actor?.displayName;
      badge.textContent = actorLabel ? `Web · ${actorLabel}` : t('surface.webStandalone');
      badge.className = 'badge badge-accent';
    } else {
      badge.textContent = state.canSendMessage ? t('surface.auxPane') : t('surface.global');
      badge.className = state.canSendMessage ? 'badge badge-accent' : 'badge badge-muted';
    }
  }

  renderTopbarSyncStatus();
  renderUnlinkedInboxButton();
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
  applyStaticShellTranslations();
  const initialBadge = document.getElementById('surface-badge');
  if (initialBadge) initialBadge.textContent = t('topbar.connecting');
  renderTopbarSyncStatus();

  document.getElementById('btn-toggle-rail')?.addEventListener('click', () => {
    state.railCollapsed = !state.railCollapsed;
    renderStorylineApp();
  });
  document.getElementById('btn-toggle-locale')?.addEventListener('click', () => {
    toggleUiLocale();
  });
  document.getElementById('btn-sync-settings')?.addEventListener('click', () => {
    if (isBrowserMode) {
      openBrowserSessionModal('manual');
    } else {
      void openSyncSettingsModal();
    }
  });
  document.getElementById('btn-unlinked-inbox')?.addEventListener('click', () => {
    openUnlinkedInboxModal();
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
    document.getElementById('btn-unlinked-inbox')?.classList.add('hidden');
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
    if (badge) badge.textContent = t('topbar.loading');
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
  void refreshUnlinkedConversations({ silent: true });
}

void initializeStorylineApp();
