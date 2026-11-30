import { ANSI, colorizeText, isColorDisabled, measureDisplayWidth, truncateAnsiLine } from './ansi.mjs';
import { resolveHudConfig } from './config.mjs';
import { inspectGitRepository } from './git.mjs';
import { inspectTranscriptActivity } from './transcript.mjs';
import { WIDGET_REGISTRY } from './widgets.mjs';

const COMPACT_ADAPTATION_STEPS = [
  {},
  { showWeeklyReset: false },
  { contextBarWidth: 6, showFiveHourReset: false, showWeeklyReset: false },
  { contextBarWidth: 6, showTokens: false, showFiveHourReset: false, showWeeklyReset: false },
  { contextBarWidth: 5, quotaBarWidth: 4, showTokens: false, showFiveHourReset: false, showWeeklyReset: false, dropLowPriority: true },
];

const LOW_PRIORITY_WIDGETS = new Set(['state', 'mode', 'cache', 'duration']);

function renderLineWithWidgets(widgetNames, baseCtx, overrides, sep) {
  const ctx = { ...baseCtx, overrides };
  const parts = [];
  for (const name of widgetNames) {
    if (overrides.dropLowPriority && LOW_PRIORITY_WIDGETS.has(name)) continue;
    const renderer = WIDGET_REGISTRY[name];
    if (!renderer) continue;
    const rendered = renderer(ctx);
    if (rendered) parts.push(rendered);
  }
  return parts.join(sep);
}

function formatAdaptiveLine(widgetNames, baseCtx, sep) {
  let candidate = '';
  for (const stepOverrides of COMPACT_ADAPTATION_STEPS) {
    candidate = renderLineWithWidgets(widgetNames, baseCtx, stepOverrides, sep);
    if (!candidate || measureDisplayWidth(candidate) <= baseCtx.termWidth) {
      return candidate;
    }
  }
  return truncateAnsiLine(candidate, baseCtx.termWidth, baseCtx.noColor);
}

export function renderStatusLines(payload, userConfig = {}, deps = {}) {
  const config = resolveHudConfig(userConfig);
  const noColor = isColorDisabled(config);
  const termWidth = Number(payload?.terminal_width) || 120;
  const sep = colorizeText(ANSI.gray, config.separator || ' | ', noColor);

  const activeWidgets = new Set(config.lines.flat());
  const currentDir = payload?.workspace?.current_dir || payload?.cwd || process.cwd();

  const needsGit = activeWidgets.has('git');
  const needsTranscript =
    activeWidgets.has('activity') || activeWidgets.has('todos') || activeWidgets.has('duration');

  const gitInfo = needsGit
    ? (deps.inspectGit ? deps.inspectGit(currentDir, config) : inspectGitRepository(currentDir, config))
    : null;
  const transcriptInfo = needsTranscript
    ? (deps.inspectTranscript ? deps.inspectTranscript(payload?.transcript_path) : inspectTranscriptActivity(payload?.transcript_path))
    : null;

  const baseCtx = {
    payload,
    config,
    noColor,
    termWidth,
    gitInfo,
    transcriptInfo,
  };

  const renderedLines = [];
  for (const lineWidgets of config.lines) {
    if (!Array.isArray(lineWidgets) || lineWidgets.length === 0) continue;
    const rendered = formatAdaptiveLine(lineWidgets, baseCtx, sep);
    if (rendered) renderedLines.push(rendered);
  }

  return `${renderedLines.join('\n')}\n`;
}
