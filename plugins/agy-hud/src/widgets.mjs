import { ANSI, colorizeText, truncatePlainText } from './ansi.mjs';
import { shortenDirectoryPath } from './git.mjs';

export function formatCompactCount(count) {
  if (!Number.isFinite(count) || count <= 0) return '0';
  if (count >= 1_000_000) {
    const millions = count / 1_000_000;
    return `${millions >= 10 ? Math.round(millions) : Number(millions.toFixed(1))}M`;
  }
  if (count >= 1_000) {
    const thousands = count / 1_000;
    return `${thousands >= 100 ? Math.round(thousands) : Number(thousands.toFixed(1))}k`;
  }
  return String(Math.round(count));
}

export function formatDurationBrief(totalSeconds) {
  if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) return '';
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  if (days > 0) return `${days}d${hours}h`;
  if (hours > 0) return `${hours}h${minutes}m`;
  return `${Math.max(1, minutes)}m`;
}

export function buildProgressBar(percent, width) {
  const clamped = Math.max(0, Math.min(100, percent));
  const filled = Math.round((clamped / 100) * width);
  return `${'█'.repeat(filled)}${'░'.repeat(width - filled)}`;
}

function pickThresholdColor(percent, warnPct, dangerPct, invert = false) {
  if (invert) {
    if (percent <= 100 - dangerPct) return ANSI.red;
    if (percent <= 100 - warnPct) return ANSI.yellow;
    return ANSI.green;
  }
  if (percent >= dangerPct) return ANSI.red;
  if (percent >= warnPct) return ANSI.yellow;
  return ANSI.green;
}

export function extractConversationTitle(payload) {
  const candidates = [
    payload?.conversation_title,
    payload?.session_title,
    payload?.session_name,
    payload?.title,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim().replace(/\s+/g, ' ');
    }
  }
  return '';
}

export function computeContextUsedTokens(contextWindow) {
  const current = contextWindow?.current_usage;
  if (current && typeof current === 'object') {
    const exact =
      (Number(current.input_tokens) || 0) +
      (Number(current.cache_read_input_tokens) || 0) +
      (Number(current.cache_creation_input_tokens) || 0);
    if (exact > 0) return exact;
  }
  const size = Number(contextWindow?.context_window_size) || 0;
  const usedPct = Number(contextWindow?.used_percentage) || 0;
  if (size > 0 && usedPct > 0) return Math.round((usedPct / 100) * size);
  return Number(contextWindow?.total_input_tokens) || 0;
}

export function computeCacheHitRate(contextWindow) {
  const current = contextWindow?.current_usage;
  if (!current || typeof current !== 'object') return null;
  const cacheRead = Number(current.cache_read_input_tokens) || 0;
  const uncachedInput = Number(current.input_tokens) || 0;
  const cacheCreate = Number(current.cache_creation_input_tokens) || 0;
  const total = cacheRead + uncachedInput + cacheCreate;
  if (total <= 0) return null;
  return Math.round((cacheRead / total) * 100);
}

function renderModelWidget(ctx) {
  const modelName = ctx.payload?.model?.display_name || ctx.payload?.model?.id || 'unknown-model';
  return colorizeText(ANSI.cyan + ANSI.bold, `[${modelName}]`, ctx.noColor);
}

function renderContextWidget(ctx) {
  const cw = ctx.payload?.context_window;
  const size = Number(cw?.context_window_size) || 0;
  let usedPct = Number(cw?.used_percentage);
  if (!Number.isFinite(usedPct)) usedPct = 0;
  usedPct = Math.max(0, Math.min(100, usedPct));

  const barWidth = ctx.overrides?.contextBarWidth ?? ctx.config.contextBarWidth ?? 8;
  const showTokens = ctx.overrides?.showTokens ?? ctx.config.showTokens ?? true;
  const bar = buildProgressBar(usedPct, barWidth);
  const barColor = pickThresholdColor(usedPct, ctx.config.contextWarnPct, ctx.config.contextDangerPct, false);
  const pctLabel = `${Math.round(usedPct)}%`;

  const prefix = `${colorizeText(ANSI.gray, 'CTX', ctx.noColor)} ${colorizeText(barColor, bar, ctx.noColor)} ${colorizeText(barColor, pctLabel, ctx.noColor)}`;
  if (!showTokens) return prefix;

  const usedTokens = computeContextUsedTokens(cw);
  const ratioLabel = size > 0 ? `${formatCompactCount(usedTokens)}/${formatCompactCount(size)}` : formatCompactCount(usedTokens);
  return `${prefix} ${colorizeText(ANSI.gray, `(${ratioLabel})`, ctx.noColor)}`;
}

function renderCacheWidget(ctx) {
  const hitRate = computeCacheHitRate(ctx.payload?.context_window);
  if (hitRate === null) return '';
  const color = hitRate >= 70 ? ANSI.green : hitRate >= 30 ? ANSI.yellow : ANSI.gray;
  return `${colorizeText(ANSI.gray, 'CACHE', ctx.noColor)} ${colorizeText(color, `${hitRate}%`, ctx.noColor)}`;
}

function formatSingleQuota(label, bucket, ctx, showReset) {
  if (!bucket || typeof bucket.remaining_fraction !== 'number') return '';
  const isRemainingMode = ctx.config.quotaMode === 'remaining';
  const pct = isRemainingMode
    ? Math.max(0, Math.min(100, Math.round(bucket.remaining_fraction * 100)))
    : Math.max(0, Math.min(100, Math.round((1 - bucket.remaining_fraction) * 100)));

  const color = pickThresholdColor(pct, ctx.config.quotaWarnPct, ctx.config.quotaDangerPct, isRemainingMode);
  const barWidth = ctx.overrides?.quotaBarWidth ?? ctx.config.quotaBarWidth ?? 5;
  const bar = buildProgressBar(pct, barWidth);
  const resetLabel = showReset ? formatDurationBrief(bucket.reset_in_seconds) : '';
  const resetSuffix = resetLabel ? colorizeText(ANSI.gray, `(${resetLabel})`, ctx.noColor) : '';

  return `${colorizeText(ANSI.gray, `${label}:`, ctx.noColor)}${colorizeText(color, bar, ctx.noColor)} ${colorizeText(color, `${pct}%`, ctx.noColor)}${resetSuffix}`;
}

function renderQuotaWidget(ctx) {
  const quota = ctx.payload?.quota;
  if (!quota || typeof quota !== 'object') return '';

  const modelInfo = ctx.payload?.model;
  const modelText = `${modelInfo?.id || ''} ${modelInfo?.display_name || ''}`.toLowerCase();
  const isGeminiModel = !modelText.trim() || modelText.includes('gemini');
  const fiveHourBucket = isGeminiModel
    ? (quota['gemini-5h'] || quota['3p-5h'])
    : (quota['3p-5h'] || quota['gemini-5h']);
  const weeklyBucket = isGeminiModel
    ? (quota['gemini-weekly'] || quota['3p-weekly'])
    : (quota['3p-weekly'] || quota['gemini-weekly']);

  const show5hReset = ctx.overrides?.showFiveHourReset ?? ctx.config.showFiveHourReset ?? true;
  const showWkReset = ctx.overrides?.showWeeklyReset ?? ctx.config.showWeeklyReset ?? true;

  return [
    formatSingleQuota('5h', fiveHourBucket, ctx, show5hReset),
    formatSingleQuota('wk', weeklyBucket, ctx, showWkReset),
  ].filter(Boolean).join(' ');
}

function renderModeWidget(ctx) {
  const badges = [];
  const mode = ctx.payload?.cycle_mode;
  if (mode) {
    const modeColor = mode === 'plan' ? ANSI.yellow : mode === 'auto' ? ANSI.cyan : ANSI.blue;
    badges.push(colorizeText(modeColor, mode, ctx.noColor));
  }
  if (ctx.payload?.sandbox?.enabled) {
    badges.push(colorizeText(ANSI.magenta, 'sandbox', ctx.noColor));
  }
  return badges.join(colorizeText(ANSI.gray, '+', ctx.noColor));
}

function renderStateWidget(ctx) {
  const state = ctx.payload?.agent_state;
  if (!state) return '';
  const stateColor = state === 'idle' ? ANSI.gray : state === 'error' ? ANSI.red : ANSI.green;
  return colorizeText(stateColor, state, ctx.noColor);
}

function renderTitleWidget(ctx) {
  const rawTitle = extractConversationTitle(ctx.payload);
  if (!rawTitle) return '';
  const maxWidth = Math.min(28, Math.max(12, Math.floor(ctx.termWidth * 0.24)));
  const displayTitle = truncatePlainText(rawTitle, maxWidth);
  return colorizeText(ANSI.yellow + ANSI.bold, `# ${displayTitle}`, ctx.noColor);
}

function renderDirectoryWidget(ctx) {
  const currentDir = ctx.payload?.workspace?.current_dir || ctx.payload?.cwd || process.cwd();
  const hasTitle = Boolean(extractConversationTitle(ctx.payload));
  const maxDirLen = Math.max(20, Math.floor(ctx.termWidth * (hasTitle ? 0.34 : 0.45)));
  const shortDir = shortenDirectoryPath(currentDir, maxDirLen);
  return `${colorizeText(ANSI.gray, 'DIR', ctx.noColor)} ${colorizeText(ANSI.blue + ANSI.bold, shortDir, ctx.noColor)}`;
}

function renderGitWidget(ctx) {
  const gitInfo = ctx.gitInfo;
  if (!gitInfo?.isRepo) {
    return colorizeText(ANSI.gray, 'GIT (no repo)', ctx.noColor);
  }

  const branchPart = colorizeText(ANSI.magenta + ANSI.bold, gitInfo.branch, ctx.noColor);
  const commitPart = gitInfo.commit ? ` ${colorizeText(ANSI.gray, `@${gitInfo.commit}`, ctx.noColor)}` : '';

  const syncParts = [];
  if (gitInfo.ahead > 0) syncParts.push(colorizeText(ANSI.cyan, `↑${gitInfo.ahead}`, ctx.noColor));
  if (gitInfo.behind > 0) syncParts.push(colorizeText(ANSI.yellow, `↓${gitInfo.behind}`, ctx.noColor));
  const syncText = syncParts.length ? ` ${syncParts.join('')}` : '';

  const changeParts = [];
  if (gitInfo.staged > 0) changeParts.push(colorizeText(ANSI.green, `+${gitInfo.staged}`, ctx.noColor));
  if (gitInfo.modified > 0) changeParts.push(colorizeText(ANSI.yellow, `~${gitInfo.modified}`, ctx.noColor));
  if (gitInfo.untracked > 0) changeParts.push(colorizeText(ANSI.red, `?${gitInfo.untracked}`, ctx.noColor));

  let dirtyText = '';
  if (gitInfo.fallback) {
    dirtyText = ` ${colorizeText(ANSI.gray, '(fast)', ctx.noColor)}`;
  } else if (changeParts.length > 0) {
    dirtyText = ` ${changeParts.join(' ')}`;
  } else {
    dirtyText = ` ${colorizeText(ANSI.green, 'clean', ctx.noColor)}`;
  }

  return `${colorizeText(ANSI.gray, 'GIT', ctx.noColor)} ${branchPart}${commitPart}${syncText}${dirtyText}`;
}

function renderActivityWidget(ctx) {
  const transcript = ctx.transcriptInfo;
  if (!transcript) return '';
  const parts = [];
  if (transcript.lastToolName) {
    parts.push(`${colorizeText(ANSI.gray, 'TOOL', ctx.noColor)} ${colorizeText(ANSI.cyan, transcript.lastToolName, ctx.noColor)}`);
  }
  if (transcript.subagentCount > 0) {
    parts.push(colorizeText(ANSI.magenta, `sub:${transcript.subagentCount}`, ctx.noColor));
  }
  return parts.join(' ');
}

function renderTodosWidget(ctx) {
  const steps = ctx.transcriptInfo?.steps;
  if (!steps || !steps.total) return '';
  const progressColor = steps.done >= steps.total ? ANSI.green : ANSI.yellow;
  const countText = colorizeText(progressColor, `${steps.done}/${steps.total}`, ctx.noColor);
  const activePart = steps.activeTitle
    ? ` ${colorizeText(ANSI.gray, truncatePlainText(steps.activeTitle, 24), ctx.noColor)}`
    : '';
  return `${colorizeText(ANSI.gray, 'STEPS', ctx.noColor)} ${countText}${activePart}`;
}

function renderDurationWidget(ctx) {
  const seconds = ctx.transcriptInfo?.durationSeconds;
  const label = formatDurationBrief(seconds);
  if (!label) return '';
  return `${colorizeText(ANSI.gray, 'TIME', ctx.noColor)} ${colorizeText(ANSI.gray, label, ctx.noColor)}`;
}

export const WIDGET_REGISTRY = {
  model: renderModelWidget,
  context: renderContextWidget,
  cache: renderCacheWidget,
  quota: renderQuotaWidget,
  mode: renderModeWidget,
  state: renderStateWidget,
  title: renderTitleWidget,
  dir: renderDirectoryWidget,
  git: renderGitWidget,
  activity: renderActivityWidget,
  todos: renderTodosWidget,
  duration: renderDurationWidget,
};
