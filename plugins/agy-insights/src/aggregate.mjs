function incrementMap(map, key, delta = 1) {
  if (!key) return;
  map[key] = (map[key] || 0) + delta;
}

function sortEntriesDescending(map, limit = 12) {
  return Object.entries(map)
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([name, count]) => ({ name, count }));
}

export function classifyCapabilityAdoption(count, totalSessions) {
  const safeTotal = Math.max(1, Number(totalSessions) || 0);
  const share = (Number(count) || 0) / safeTotal;
  if (count >= 8 || share >= 0.25) return 'strong';
  if (count >= 3 || share >= 0.1) return 'moderate';
  if (count > 0) return 'light';
  return 'none';
}

export function buildCapabilityAdoption(sessions) {
  const total = sessions.length;
  const counts = {
    agents_md: 0,
    skills: 0,
    hooks: 0,
    subagents: 0,
    mcp_servers: 0,
    sandbox: 0,
    web_search: 0,
  };

  for (const s of sessions) {
    if (s.usesAgentsRules) counts.agents_md += 1;
    if (s.usesSkills) counts.skills += 1;
    if (s.usesHooks) counts.hooks += 1;
    if (s.usesSubagent) counts.subagents += 1;
    if (s.usesMcp) counts.mcp_servers += 1;
    if (s.usesSandbox) counts.sandbox += 1;
    if (s.usesWebSearch) counts.web_search += 1;
  }

  return Object.fromEntries(
    Object.entries(counts).map(([key, count]) => [
      key,
      {
        count,
        status: classifyCapabilityAdoption(count, total),
      },
    ]),
  );
}

export function buildSubagentRollup(subagentSessions = []) {
  const byProject = {};
  const byModel = {};
  let totalToolCalls = 0;

  for (const s of subagentSessions) {
    incrementMap(byProject, s.projectPath || '(workspace)');
    incrementMap(byModel, s.primaryModel || '(unknown)');
    totalToolCalls += s.totalToolCalls || 0;
  }

  return {
    totalSubagentSessions: subagentSessions.length,
    totalToolCalls,
    byProject: sortEntriesDescending(byProject, 6),
    byModel: sortEntriesDescending(byModel, 6),
  };
}

export function buildAggregatedReport(sessions, scanStats, options = {}) {
  const reportProfile = options.reportProfile === 'full' ? 'full' : 'practical';
  const lang = options.lang === 'en' ? 'en' : 'zh-CN';
  const subagentSessions = Array.isArray(options.subagentSessions) ? options.subagentSessions : [];

  const projectCounts = {};
  const modelCounts = {};
  const toolCounts = {};
  const toolErrorCategories = {};
  const languageCounts = {};
  const surfaceCounts = {};
  const dailyActivity = {};
  const hourlyActivity = Array.from({ length: 24 }, (_, hour) => ({ hour, count: 0 }));

  let totalDurationMinutes = 0;
  let totalUserMessages = 0;
  let totalAssistantMessages = 0;
  let totalToolCalls = 0;
  let totalToolErrors = 0;
  let totalInputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalOutputTokens = 0;
  let totalFilesModified = 0;
  let estimatedLinesAdded = 0;
  let estimatedLinesRemoved = 0;
  let totalGitCommits = 0;
  let sessionsUsingSubagent = 0;
  let sessionsUsingMcp = 0;
  let sessionsUsingWebSearch = 0;
  let maxAutonomousToolRun = 0;
  let earliestDate = '';
  let latestDate = '';
  const responseSamples = [];

  for (const s of sessions) {
    incrementMap(projectCounts, s.projectPath || '(workspace)');
    incrementMap(surfaceCounts, s.sourceSurface || 'antigravity');

    for (const [model, count] of Object.entries(s.modelCounts || {})) {
      incrementMap(modelCounts, model, count);
    }
    for (const [tool, count] of Object.entries(s.toolCounts || {})) {
      incrementMap(toolCounts, tool, count);
    }
    for (const [cat, count] of Object.entries(s.toolErrorCategories || {})) {
      incrementMap(toolErrorCategories, cat, count);
    }
    for (const [language, count] of Object.entries(s.languages || {})) {
      incrementMap(languageCounts, language, count);
    }
    for (const h of s.activeHours || []) {
      if (h >= 0 && h < 24) hourlyActivity[h].count += 1;
    }

    const startDay = (s.startTime || '').slice(0, 10);
    const endDay = (s.endTime || s.startTime || '').slice(0, 10);
    if (startDay && (!earliestDate || startDay < earliestDate)) earliestDate = startDay;
    if (endDay && (!latestDate || endDay > latestDate)) latestDate = endDay;

    if (endDay) {
      if (!dailyActivity[endDay]) {
        dailyActivity[endDay] = { date: endDay, sessions: 0, messages: 0, toolCalls: 0 };
      }
      dailyActivity[endDay].sessions += 1;
      dailyActivity[endDay].messages += s.userMessageCount || 0;
      dailyActivity[endDay].toolCalls += s.totalToolCalls || 0;
    }

    totalDurationMinutes += s.durationMinutes || 0;
    totalUserMessages += s.userMessageCount || 0;
    totalAssistantMessages += s.assistantMessageCount || 0;
    totalToolCalls += s.totalToolCalls || 0;
    totalToolErrors += s.toolErrors || 0;
    totalInputTokens += s.inputTokens || 0;
    totalCacheReadTokens += s.cacheReadTokens || 0;
    totalOutputTokens += s.outputTokens || 0;
    totalFilesModified += s.filesModifiedCount || 0;
    estimatedLinesAdded += s.estimatedLinesAdded || 0;
    estimatedLinesRemoved += s.estimatedLinesRemoved || 0;
    totalGitCommits += s.gitCommits || 0;
    if (s.usesSubagent) sessionsUsingSubagent += 1;
    if (s.usesMcp) sessionsUsingMcp += 1;
    if (s.usesWebSearch) sessionsUsingWebSearch += 1;
    if ((s.maxAutonomousToolRun || 0) > maxAutonomousToolRun) {
      maxAutonomousToolRun = s.maxAutonomousToolRun;
    }
    if ((s.avgResponseSeconds || 0) > 0) {
      responseSamples.push(s.avgResponseSeconds);
    }
  }

  const totalPromptTokens = totalInputTokens + totalCacheReadTokens;
  const cacheHitRatePct =
    totalPromptTokens > 0 ? Math.round((totalCacheReadTokens / totalPromptTokens) * 100) : 0;
  const avgAutonomySteps =
    totalUserMessages > 0 ? Number((totalToolCalls / totalUserMessages).toFixed(1)) : 0;
  const avgResponseSeconds =
    responseSamples.length > 0
      ? Number((responseSamples.reduce((a, b) => a + b, 0) / responseSamples.length).toFixed(1))
      : 0;

  const dailyTimeline = Object.values(dailyActivity).sort((a, b) => a.date.localeCompare(b.date));
  const capabilityAdoption = buildCapabilityAdoption(sessions);
  const subagentRollup = buildSubagentRollup(subagentSessions);

  const highFrictionSessions = [...sessions]
    .filter((s) => (s.toolErrors || 0) >= 3)
    .sort((a, b) => (b.toolErrors || 0) - (a.toolErrors || 0))
    .slice(0, 8)
    .map((s) => ({
      sessionId: s.sessionId,
      projectPath: s.projectPath,
      durationMinutes: s.durationMinutes,
      userMessageCount: s.userMessageCount,
      toolErrors: s.toolErrors,
      toolErrorCategories: s.toolErrorCategories,
      firstPrompt: s.firstPrompt,
    }));

  const topSessions = [...sessions]
    .sort((a, b) => (b.totalToolCalls || 0) - (a.totalToolCalls || 0))
    .slice(0, 12)
    .map((s) => ({
      sessionId: s.sessionId,
      sourceSurface: s.sourceSurface,
      projectPath: s.projectPath,
      primaryModel: s.primaryModel,
      startTime: s.startTime,
      durationMinutes: s.durationMinutes,
      userMessageCount: s.userMessageCount,
      totalToolCalls: s.totalToolCalls,
      toolErrors: s.toolErrors,
      cacheHitRatePct: s.cacheHitRatePct,
      firstPrompt: s.firstPrompt,
    }));

  const dateRangeText = earliestDate && latestDate ? `${earliestDate} to ${latestDate}` : '';
  const totalInWindow = scanStats?.inDateWindow ?? scanStats?.totalDiscovered ?? sessions.length;

  return {
    generatedAt: new Date().toISOString(),
    reportProfile,
    lang,
    scope: {
      ...scanStats,
      dateRange: { start: earliestDate, end: latestDate },
      headlineScope:
        lang === 'en'
          ? `${totalUserMessages} messages across ${sessions.length} substantive sessions (${totalInWindow} total)${dateRangeText ? ` | ${dateRangeText}` : ''}`
          : `${totalUserMessages} 条消息 · ${sessions.length} 个有效会话（共扫描 ${totalInWindow} 个）${dateRangeText ? ` | ${dateRangeText}` : ''}`,
      note:
        scanStats.days === 'all'
          ? 'All available local sessions'
          : `Sessions updated in the last ${scanStats.days} days (full available history of selected sessions)`,
    },
    summary: {
      sessionsAnalyzed: sessions.length,
      totalDurationHours: Number((totalDurationMinutes / 60).toFixed(1)),
      totalUserMessages,
      totalAssistantMessages,
      totalToolCalls,
      totalToolErrors,
      avgAutonomySteps,
      maxAutonomousToolRun,
      avgResponseSeconds,
      totalFilesModified,
      estimatedLinesAdded,
      estimatedLinesRemoved,
      totalGitCommits,
      totalInputTokens,
      totalCacheReadTokens,
      totalOutputTokens,
      cacheHitRatePct,
      sessionsUsingSubagent,
      sessionsUsingMcp,
      sessionsUsingWebSearch,
    },
    capabilityAdoption,
    subagentRollup,
    breakdowns: {
      projects: sortEntriesDescending(projectCounts, 10),
      models: sortEntriesDescending(modelCounts, 10),
      tools: sortEntriesDescending(toolCounts, 12),
      toolErrorCategories: sortEntriesDescending(toolErrorCategories, 8),
      languages: sortEntriesDescending(languageCounts, 10),
      surfaces: sortEntriesDescending(surfaceCounts, 4),
    },
    dailyTimeline,
    hourlyActivity,
    highFrictionSessions,
    topSessions,
    llmInsights: null,
  };
}

export function buildExecutionEstimate(scanResult, facetCacheStatus, options = {}) {
  const facetLimit = Number(options.facetLimit) || 30;
  const batchSize = Math.max(1, Number(options.batchSize) || 6);
  const uncachedNeeded = Math.min(facetCacheStatus.uncachedCount, facetLimit);
  const stage1BatchCalls = options.noLlm ? 0 : Math.ceil(uncachedNeeded / batchSize);
  const stage2SynthesisCalls = options.noLlm ? 0 : uncachedNeeded > 0 || facetCacheStatus.cachedCount > 0 ? 1 : 0;
  const totalModelCalls = stage1BatchCalls + stage2SynthesisCalls;

  return {
    scope: scanResult.stats,
    warnings: scanResult.warnings,
    facets: {
      eligibleSessions: scanResult.selected.length,
      cachedFacets: facetCacheStatus.cachedCount,
      uncachedSessions: facetCacheStatus.uncachedCount,
      plannedNewFacets: options.noLlm ? 0 : uncachedNeeded,
      facetLimit,
      batchSize,
    },
    modelCalls: {
      mode: options.noLlm ? 'offline-stats-only' : 'agy-cli-batched',
      stage1BatchCalls,
      stage2SynthesisCalls,
      totalCalls: totalModelCalls,
      facetModel: options.resolvedFacetModel || options.model || options.facetModel || '(auto)',
      insightModel: options.resolvedInsightModel || options.model || options.insightModel || '(auto)',
      facetEffort: options.facetEffort || 'low',
      insightEffort: options.insightEffort || 'medium',
    },
  };
}
