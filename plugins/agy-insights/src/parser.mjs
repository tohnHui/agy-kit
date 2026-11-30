import path from 'node:path';

const EXTENSION_LANGUAGE_MAP = {
  '.cpp': 'C++',
  '.cc': 'C++',
  '.cxx': 'C++',
  '.c': 'C',
  '.h': 'C/C++',
  '.hpp': 'C++',
  '.qml': 'QML',
  '.js': 'JavaScript',
  '.mjs': 'JavaScript',
  '.cjs': 'JavaScript',
  '.ts': 'TypeScript',
  '.tsx': 'TypeScript',
  '.jsx': 'JavaScript',
  '.py': 'Python',
  '.go': 'Go',
  '.rs': 'Rust',
  '.java': 'Java',
  '.kt': 'Kotlin',
  '.cs': 'C#',
  '.swift': 'Swift',
  '.json': 'JSON',
  '.yaml': 'YAML',
  '.yml': 'YAML',
  '.md': 'Markdown',
  '.html': 'HTML',
  '.css': 'CSS',
  '.ps1': 'PowerShell',
  '.sh': 'Shell',
  '.cmake': 'CMake',
  '.sql': 'SQL',
  '.xml': 'XML',
};

const MAX_TRANSCRIPT_EXCERPT_CHARS = 18000;
const MAX_TOOL_LINES_PER_BURST = 3;
const REPORT_SELF_PATTERN = /\b(agy-insights|codex-session-insights|insights-report\.html|--estimate-only)\b/i;

const LOW_SIGNAL_ASSISTANT_PATTERNS = [
  /^(好的|收到|明白|没问题|了解|行|可以)[，。！!.,\s]*(我|现在|马上|立刻|先)?.*(看看|查一下|检查|处理|开始|继续|执行)?[。！!.]*$/,
  /^(ok|okay|sure|got it|sounds good|let me check|checking|looking into)[.!,\s]*$/i,
];

export function extractCleanUserRequest(rawContent) {
  const text = String(rawContent ?? '');
  const matches = [...text.matchAll(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/g)];
  if (matches.length > 0) {
    return matches
      .map((m) => m[1].trim())
      .filter(Boolean)
      .join('\n')
      .trim();
  }
  return text
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/g, '')
    .trim();
}

function unquoteArgString(rawValue) {
  if (typeof rawValue !== 'string') return '';
  const trimmed = rawValue.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function countTextLines(text) {
  if (!text) return 0;
  return String(text).split(/\r?\n/).length;
}

export function estimateEditLineDelta(toolName, args = {}) {
  if (toolName === 'write_file') {
    const content = unquoteArgString(args.Content || args.content || '');
    return { added: countTextLines(content), removed: 0 };
  }
  if (toolName === 'edit_file') {
    const target = unquoteArgString(args.Target || args.target || '');
    const replacement = unquoteArgString(args.Replacement || args.replacement || '');
    const targetLines = target ? target.split(/\r?\n/) : [];
    const replacementLines = replacement ? replacement.split(/\r?\n/) : [];

    let prefix = 0;
    while (
      prefix < targetLines.length &&
      prefix < replacementLines.length &&
      targetLines[prefix] === replacementLines[prefix]
    ) {
      prefix += 1;
    }

    let suffix = 0;
    while (
      suffix < targetLines.length - prefix &&
      suffix < replacementLines.length - prefix &&
      targetLines[targetLines.length - 1 - suffix] === replacementLines[replacementLines.length - 1 - suffix]
    ) {
      suffix += 1;
    }

    return {
      removed: Math.max(0, targetLines.length - prefix - suffix),
      added: Math.max(0, replacementLines.length - prefix - suffix),
    };
  }
  return { added: 0, removed: 0 };
}

export function isLowSignalAssistantLine(line) {
  const text = String(line ?? '');
  if (!text.startsWith('ASSISTANT: ')) return false;
  const body = text.slice('ASSISTANT: '.length).trim();
  if (!body) return true;
  if (body.length > 60) return false;
  return LOW_SIGNAL_ASSISTANT_PATTERNS.some((pattern) => pattern.test(body));
}

export function compactTranscriptExcerptLines(lines, maxBurst = MAX_TOOL_LINES_PER_BURST) {
  const compacted = [];
  let toolBurst = [];

  const flushToolBurst = () => {
    if (toolBurst.length === 0) return;
    compacted.push(...toolBurst.slice(0, maxBurst));
    const dropped = toolBurst.length - maxBurst;
    if (dropped > 0) {
      compacted.push(`[+${dropped} more tool call turns omitted]`);
    }
    toolBurst = [];
  };

  for (const line of lines) {
    if (isLowSignalAssistantLine(line)) continue;
    if (line.startsWith('ASSISTANT_TOOLS: ')) {
      toolBurst.push(line);
      continue;
    }
    flushToolBurst();
    if (compacted.length === 0 || compacted[compacted.length - 1] !== line) {
      compacted.push(line);
    }
  }
  flushToolBurst();
  return compacted;
}

function detectLanguageFromPath(filePath) {
  if (!filePath) return '';
  const base = path.basename(filePath).toLowerCase();
  if (base === 'cmakelists.txt') return 'CMake';
  const ext = path.extname(base);
  return EXTENSION_LANGUAGE_MAP[ext] || '';
}

const WORKSPACE_CONTAINER_DIRS = new Set([
  'projects',
  'project',
  'work',
  '_work',
  'workspace',
  'workspaces',
  'code',
  'dev',
  'repos',
  'repo',
  'src',
  'github',
  'gitlab',
  'gitee',
  'documents',
  'desktop',
  'sites',
  'apps',
]);

const IN_REPO_SUBDIRS = new Set([
  'src',
  'lib',
  'libs',
  'test',
  'tests',
  '__tests__',
  'spec',
  'specs',
  'docs',
  'doc',
  'bin',
  'cmd',
  'pkg',
  'internal',
  'include',
  'scripts',
  'build',
  'dist',
  'out',
  'public',
  'assets',
  'resources',
  'config',
  'configs',
  'packages',
  'plugins',
  'node_modules',
  '.git',
  '.github',
]);

export function inferProjectRootFromPath(filePath) {
  if (!filePath) return '';
  const normalized = filePath.replace(/\//g, '\\');
  if (
    /[\\/]\.gemini[\\/]/i.test(normalized) ||
    /[\\/]\.agents[\\/]/i.test(normalized) ||
    /[\\/]\.claude[\\/]/i.test(normalized) ||
    /[\\/]\.codex[\\/]/i.test(normalized) ||
    /[\\/]AppData[\\/]/i.test(normalized)
  ) {
    return '';
  }
  const winMatch = normalized.match(/^([A-Za-z]):\\((?:[^\\]+\\){1,2})/);
  if (winMatch) {
    return `${winMatch[1].toUpperCase()}:\\${winMatch[2].replace(/\\$/, '')}`;
  }
  const unixPath = filePath.replace(/\\/g, '/');
  const unixHomeMatch = unixPath.match(/^(\/(?:Users|home)\/[^/]+)\/(.+)$/);
  if (unixHomeMatch) {
    const homePrefix = unixHomeMatch[1];
    const parts = unixHomeMatch[2].split('/').filter(Boolean);
    const dirParts = unixPath.endsWith('/') ? parts : parts.slice(0, -1);
    if (dirParts.length === 0) return '';
    const [seg1, seg2] = dirParts;
    if (
      dirParts.length >= 2 &&
      (WORKSPACE_CONTAINER_DIRS.has(seg1.toLowerCase()) || !IN_REPO_SUBDIRS.has(seg2.toLowerCase()))
    ) {
      return `${homePrefix}/${seg1}/${seg2}`;
    }
    return `${homePrefix}/${seg1}`;
  }
  return '';
}

function classifyToolError(content) {
  const text = String(content ?? '');
  if (!text) return '';
  if (/Encountered error in tool execution:/i.test(text)) {
    if (/Permission denied|Access is denied/i.test(text)) return 'Permission Denied';
    if (/not found|ENOENT|does not exist/i.test(text)) return 'File Not Found';
    return 'Tool Error';
  }
  if (/Command exited with code [1-9]\d*/.test(text)) {
    if (/Access is denied|EPERM/i.test(text)) return 'Permission Denied';
    return 'Command Failed';
  }
  return '';
}

function incrementCount(map, key, delta = 1) {
  if (!key) return;
  map[key] = (map[key] || 0) + delta;
}

export function isReportSelfSession(firstPrompt, userPrompts) {
  const combined = `${firstPrompt}\n${userPrompts.slice(0, 3).join('\n')}`;
  if (REPORT_SELF_PATTERN.test(combined)) return true;
  if (/生成.*insights.*报告|跑一下.*insights|agy-insights/i.test(combined)) return true;
  return false;
}

export function parseTranscriptJsonl(rawJsonl, meta = {}) {
  const sessionId = meta.sessionId || 'unknown';
  const sourceSurface = meta.sourceSurface || 'antigravity';
  const lines = String(rawJsonl ?? '').split(/\r?\n/);

  let startTimeMs = null;
  let endTimeMs = null;
  let userMessageCount = 0;
  let nonExplicitInputCount = 0;
  let assistantMessageCount = 0;
  let totalInputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalOutputTokens = 0;
  let totalToolCalls = 0;
  let toolErrors = 0;
  let fileEditToolCount = 0;
  let estimatedLinesAdded = 0;
  let estimatedLinesRemoved = 0;
  let gitCommits = 0;
  let gitPushes = 0;
  let usesSubagent = false;
  let usesMcp = false;
  let usesWebSearch = false;
  let usesAgentsRules = false;
  let usesSkills = false;
  let usesHooks = false;
  let usesSandbox = false;
  let maxAutonomousToolRun = 0;
  let currentToolRun = 0;

  const modelCounts = {};
  const toolCounts = {};
  const toolErrorCategories = {};
  const languages = {};
  const projectCandidates = {};
  const touchedFiles = new Set();
  const activeHours = [];
  const userMessageTimestamps = [];
  const userResponseTimes = [];
  const userPrompts = [];
  const rawExcerptLines = [];

  let lastAssistantTimestampMs = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith('{')) continue;

    let entry;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }

    const tsMs = entry.created_at ? Date.parse(entry.created_at) : NaN;
    if (Number.isFinite(tsMs)) {
      if (startTimeMs === null || tsMs < startTimeMs) startTimeMs = tsMs;
      if (endTimeMs === null || tsMs > endTimeMs) endTimeMs = tsMs;
    }

    if (entry.type === 'USER_INPUT') {
      if (entry.source !== 'USER_EXPLICIT') {
        nonExplicitInputCount += 1;
        continue;
      }
      const cleanText = extractCleanUserRequest(entry.content);
      if (!cleanText) continue;

      userMessageCount += 1;
      currentToolRun = 0;
      userPrompts.push(cleanText);

      if (/\b(AGENTS\.md|GEMINI\.md)\b/i.test(cleanText)) usesAgentsRules = true;
      if (/\bskills?\b|\/[a-z0-9_-]+:[a-z0-9_-]+/i.test(cleanText)) usesSkills = true;
      if (/\bhooks?\.json\b|PreToolUse|PostToolUse/i.test(cleanText)) usesHooks = true;
      if (/--sandbox|\bsandbox\b/i.test(cleanText)) usesSandbox = true;

      if (Number.isFinite(tsMs)) {
        const dateObj = new Date(tsMs);
        activeHours.push(dateObj.getHours());
        userMessageTimestamps.push(new Date(tsMs).toISOString());
        if (lastAssistantTimestampMs !== null && tsMs >= lastAssistantTimestampMs) {
          const deltaSec = (tsMs - lastAssistantTimestampMs) / 1000;
          if (deltaSec > 0 && deltaSec < 7200) {
            userResponseTimes.push(Number(deltaSec.toFixed(1)));
          }
        }
      }

      rawExcerptLines.push(`USER: ${cleanText.slice(0, 600)}`);
      continue;
    }

    if (entry.type === 'PLANNER_RESPONSE') {
      assistantMessageCount += 1;
      if (Number.isFinite(tsMs)) lastAssistantTimestampMs = tsMs;

      if (typeof entry.model === 'string' && entry.model.trim()) {
        incrementCount(modelCounts, entry.model.trim());
      }
      totalInputTokens += Number(entry.input_tokens) || 0;
      totalCacheReadTokens += Number(entry.cache_read_tokens) || 0;
      totalOutputTokens += Number(entry.output_tokens) || 0;

      if (Array.isArray(entry.tool_calls) && entry.tool_calls.length > 0) {
        currentToolRun += entry.tool_calls.length;
        if (currentToolRun > maxAutonomousToolRun) {
          maxAutonomousToolRun = currentToolRun;
        }
        for (const call of entry.tool_calls) {
          const name = call?.name;
          if (!name) continue;
          totalToolCalls += 1;
          incrementCount(toolCounts, name);

          if (name === 'invoke_subagent') usesSubagent = true;
          if (name === 'call_mcp_tool') usesMcp = true;
          if (name === 'search_web') usesWebSearch = true;
          if (name === 'write_file' || name === 'edit_file') {
            fileEditToolCount += 1;
            const delta = estimateEditLineDelta(name, call.args || {});
            estimatedLinesAdded += delta.added;
            estimatedLinesRemoved += delta.removed;
          }

          const args = call.args || {};
          const rawPath = unquoteArgString(args.Path || args.path || '');
          if (rawPath) {
            if (/[\\/](AGENTS|GEMINI)\.md$/i.test(rawPath)) usesAgentsRules = true;
            if (/[\\/]SKILL\.md$/i.test(rawPath)) usesSkills = true;
            if (/[\\/]hooks\.json$/i.test(rawPath)) usesHooks = true;
            if (name === 'write_file' || name === 'edit_file') {
              touchedFiles.add(rawPath);
            }
            const lang = detectLanguageFromPath(rawPath);
            if (lang) incrementCount(languages, lang);
            const projRoot = inferProjectRootFromPath(rawPath);
            if (projRoot) incrementCount(projectCandidates, projRoot);
          }

          if (name === 'run_command') {
            const cmdLine = unquoteArgString(args.CommandLine || '');
            if (/\bgit\b.*\bcommit\b/i.test(cmdLine)) gitCommits += 1;
            if (/\bgit\b.*\bpush\b/i.test(cmdLine)) gitPushes += 1;
            if (/--sandbox/i.test(cmdLine)) usesSandbox = true;
          }
        }
        const toolSummary = entry.tool_calls.map((c) => c?.name).filter(Boolean).join(', ');
        rawExcerptLines.push(`ASSISTANT_TOOLS: ${toolSummary}`);
      }

      if (typeof entry.content === 'string' && entry.content.trim()) {
        rawExcerptLines.push(`ASSISTANT: ${entry.content.trim().slice(0, 420)}`);
      }
      continue;
    }

    if (entry.type === 'GENERIC' && typeof entry.content === 'string') {
      const errorCat = classifyToolError(entry.content);
      if (errorCat) {
        toolErrors += 1;
        incrementCount(toolErrorCategories, errorCat);
        const firstErrLine = entry.content.split(/\r?\n/).find((l) => l.trim()) || '';
        rawExcerptLines.push(`TOOL_ERROR (${errorCat}): ${firstErrLine.slice(0, 220)}`);
      }
    }
  }

  const durationMinutes =
    startTimeMs !== null && endTimeMs !== null && endTimeMs >= startTimeMs
      ? Number(((endTimeMs - startTimeMs) / 60000).toFixed(1))
      : 0;

  const primaryModel = Object.entries(modelCounts).sort((a, b) => b[1] - a[1])[0]?.[0] || '(unknown)';
  const projectPath = Object.entries(projectCandidates).sort((a, b) => b[1] - a[1])[0]?.[0] || '(workspace)';
  const firstPrompt = (userPrompts[0] || '').replace(/\s+/g, ' ').slice(0, 240);

  const avgResponseSeconds =
    userResponseTimes.length > 0
      ? Number((userResponseTimes.reduce((sum, v) => sum + v, 0) / userResponseTimes.length).toFixed(1))
      : 0;

  const totalPromptTokens = totalInputTokens + totalCacheReadTokens;
  const cacheHitRatePct =
    totalPromptTokens > 0 ? Math.round((totalCacheReadTokens / totalPromptTokens) * 100) : 0;

  const compactedLines = compactTranscriptExcerptLines(rawExcerptLines);
  const fullExcerpt = compactedLines.join('\n');
  const analysisTranscript =
    fullExcerpt.length <= MAX_TRANSCRIPT_EXCERPT_CHARS
      ? fullExcerpt
      : `${fullExcerpt.slice(0, Math.floor(MAX_TRANSCRIPT_EXCERPT_CHARS * 0.6))}\n...[truncated]...\n${fullExcerpt.slice(-Math.floor(MAX_TRANSCRIPT_EXCERPT_CHARS * 0.35))}`;

  const isSubagentSession = userMessageCount === 0 && nonExplicitInputCount > 0 && assistantMessageCount > 0;
  const isReportSelf = isReportSelfSession(firstPrompt, userPrompts);
  const isSubstantive = !isSubagentSession && userMessageCount >= 2 && durationMinutes >= 1;

  return {
    sessionId,
    sourceSurface,
    transcriptPath: meta.transcriptPath || '',
    projectPath,
    primaryModel,
    modelCounts,
    startTime: startTimeMs !== null ? new Date(startTimeMs).toISOString() : null,
    endTime: endTimeMs !== null ? new Date(endTimeMs).toISOString() : null,
    durationMinutes,
    userMessageCount,
    assistantMessageCount,
    totalToolCalls,
    toolCounts,
    toolErrors,
    toolErrorCategories,
    fileEditToolCount,
    filesModifiedCount: touchedFiles.size,
    estimatedLinesAdded,
    estimatedLinesRemoved,
    languages,
    gitCommits,
    gitPushes,
    usesSubagent,
    usesMcp,
    usesWebSearch,
    usesAgentsRules,
    usesSkills,
    usesHooks,
    usesSandbox,
    maxAutonomousToolRun,
    inputTokens: totalInputTokens,
    cacheReadTokens: totalCacheReadTokens,
    outputTokens: totalOutputTokens,
    cacheHitRatePct,
    activeHours,
    userMessageTimestamps,
    avgResponseSeconds,
    firstPrompt,
    isSubagentSession,
    isReportSelf,
    isSubstantive,
    analysisTranscript,
  };
}
