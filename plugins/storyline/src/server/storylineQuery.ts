import type {
  BoardSnapshot,
  ContextPackMode,
  FeatureRecord,
  RunRecord,
  StorylineSearchFilter,
  StorylineSearchHit,
  TaskRecord,
} from './types.js';

const DEFAULT_SEARCH_LIMIT = 15;
const MAX_SEARCH_LIMIT = 50;
const MAX_SNIPPET_LENGTH = 160;
const MAX_FOCUS_INDEX_TEXT_LENGTH = 200;

export function normalizeSearchLimit(rawLimit?: number): number {
  if (typeof rawLimit !== 'number' || !Number.isFinite(rawLimit)) {
    return DEFAULT_SEARCH_LIMIT;
  }
  return Math.max(1, Math.min(MAX_SEARCH_LIMIT, Math.trunc(rawLimit)));
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function truncateCompactText(text: string, maxLength: number): string {
  const clean = collapseWhitespace(text);
  if (clean.length <= maxLength) return clean;
  return `${clean.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
}

function extractMatchingSnippet(candidates: string[], tokens: string[]): string {
  const normalizedCandidates = candidates
    .map((item) => collapseWhitespace(item))
    .filter((item) => item.length > 0);

  for (const candidate of normalizedCandidates) {
    const lower = candidate.toLowerCase();
    let firstMatchIndex = -1;
    for (const token of tokens) {
      const idx = lower.indexOf(token);
      if (idx !== -1 && (firstMatchIndex === -1 || idx < firstMatchIndex)) {
        firstMatchIndex = idx;
      }
    }
    if (firstMatchIndex !== -1) {
      if (candidate.length <= MAX_SNIPPET_LENGTH) {
        return candidate;
      }
      const leadPadding = 40;
      const start = Math.max(0, firstMatchIndex - leadPadding);
      const end = Math.min(candidate.length, start + MAX_SNIPPET_LENGTH - (start > 0 ? 3 : 0));
      const prefix = start > 0 ? '...' : '';
      const suffix = end < candidate.length ? '...' : '';
      const sliceLimit = MAX_SNIPPET_LENGTH - prefix.length - suffix.length;
      const body = candidate.slice(start, start + Math.max(0, sliceLimit)).trim();
      return `${prefix}${body}${suffix}`;
    }
  }

  return normalizedCandidates.length > 0
    ? truncateCompactText(normalizedCandidates[0], MAX_SNIPPET_LENGTH)
    : '';
}

function countMatchedTokens(haystackLower: string, tokens: string[]): number {
  if (!haystackLower) return 0;
  let matched = 0;
  for (const token of tokens) {
    if (haystackLower.includes(token)) {
      matched += 1;
    }
  }
  return matched;
}

export function formatFeatureContextPack(input: {
  feature: FeatureRecord;
  tasks: TaskRecord[];
  runs: RunRecord[];
  focusTaskId?: string;
  maxDoneTasks?: number;
  mode?: ContextPackMode;
}): string {
  const { feature, tasks: allTasks, runs, focusTaskId } = input;
  const maxDoneTasks = input.maxDoneTasks ?? 5;
  const mode: ContextPackMode = input.mode ?? 'full';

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
  for (const run of runs) {
    if (run.deletedAt !== null || run.featureId !== feature.id) continue;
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
  ];

  if (mode === 'index') {
    lines.push('## 历史迭代索引 (Iterations Index)');
    if (tasksToRender.length === 0) {
      lines.push('- （暂无迭代任务）');
    } else {
      for (const task of tasksToRender) {
        const releasePart = task.release ? ` | ${task.release}` : '';
        const commitPart = task.commitHash ? ` | commit:${task.commitHash}` : '';
        const hasSummary = task.summary.trim().length > 0;
        const summaryPart = hasSummary ? ' | 有摘要' : '';
        const focusBadge = task.id === focusTaskId ? ' **[当前迭代]**' : '';
        lines.push(
          `- [${task.status}] **${task.title}** (\`${task.id}\`${releasePart}${commitPart}${summaryPart})${focusBadge}`,
        );
        if (task.id === focusTaskId) {
          if (task.description) {
            lines.push(`  - 目标: ${truncateCompactText(task.description, MAX_FOCUS_INDEX_TEXT_LENGTH)}`);
          }
          if (task.summary) {
            lines.push(
              `  - 迭代摘要: ${truncateCompactText(task.summary, MAX_FOCUS_INDEX_TEXT_LENGTH)}`,
            );
          }
        }
      }
      if (omittedDoneCount > 0) {
        lines.push('');
        lines.push(
          `> 注：为控制上下文体积，已省略 ${omittedDoneCount} 条更早的已完成迭代（传 \`maxDoneTasks=0\` 可查看全部索引）。`,
        );
      }
    }
    lines.push('');
    lines.push(
      '> 如需查看某条历史迭代的详细产出摘要与关联会话，请调用 get_task_detail({ taskId }) 按需拉取。',
    );
    lines.push('');
  } else {
    lines.push('## 历史迭代与任务记录 (Iterations)');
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
  }

  lines.push('---');
  lines.push(
    '完成本次迭代后，请调用 MCP 工具 `record_iteration_summary` 写回改动摘要、关键决策与 commitHash，便于后续迭代无缝衔接。',
  );

  return lines.join('\n');
}

export function searchBoardSnapshot(
  snapshot: BoardSnapshot,
  filter: StorylineSearchFilter,
): StorylineSearchHit[] {
  const normalizedQuery = filter.query.trim().toLowerCase();
  const tokens = normalizedQuery.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) {
    return [];
  }

  const projectFilter = filter.project?.trim() || '';
  const releaseFilter = filter.release?.trim() || '';
  const limit = normalizeSearchLimit(filter.limit);

  const activeFeatures = snapshot.features.filter((feature) => {
    if (feature.deletedAt !== null) return false;
    if (projectFilter && feature.project !== projectFilter) return false;
    return true;
  });

  const featureById = new Map<string, FeatureRecord>();
  for (const feature of activeFeatures) {
    featureById.set(feature.id, feature);
  }

  const hits: StorylineSearchHit[] = [];

  if (!releaseFilter) {
    for (const feature of activeFeatures) {
      const titleLower = feature.title.toLowerCase();
      const specLower = feature.spec.toLowerCase();
      const decisionsText = feature.decisions.join(' | ');
      const decisionsLower = decisionsText.toLowerCase();
      const keyFilesText = feature.keyFiles.join(', ');
      const keyFilesLower = keyFilesText.toLowerCase();
      const projectLower = feature.project.toLowerCase();

      const combined = `${titleLower}\n${decisionsLower}\n${projectLower}\n${keyFilesLower}\n${specLower}`;
      if (!tokens.every((token) => combined.includes(token))) {
        continue;
      }

      let score = 0;
      score += countMatchedTokens(titleLower, tokens) * 10;
      score += countMatchedTokens(decisionsLower, tokens) * 8;
      score += countMatchedTokens(projectLower, tokens) * 6;
      score += countMatchedTokens(keyFilesLower, tokens) * 5;
      score += countMatchedTokens(specLower, tokens) * 3;
      if (titleLower.includes(normalizedQuery)) score += 5;
      if (decisionsLower.includes(normalizedQuery)) score += 4;

      const snippet = extractMatchingSnippet(
        [...feature.decisions, feature.spec, keyFilesText, feature.title],
        tokens,
      );

      hits.push({
        entityType: 'feature',
        ...(feature.scope ? { scope: feature.scope } : {}),
        featureId: feature.id,
        featureTitle: feature.title,
        project: feature.project,
        snippet,
        score,
        updatedAt: feature.updatedAt,
      });
    }
  }

  for (const task of snapshot.tasks) {
    if (task.deletedAt !== null) continue;
    const parentFeature = featureById.get(task.featureId);
    if (!parentFeature) continue;
    if (releaseFilter && task.release !== releaseFilter) continue;

    const titleLower = task.title.toLowerCase();
    const descriptionLower = task.description.toLowerCase();
    const summaryLower = task.summary.toLowerCase();
    const commitLower = task.commitHash.toLowerCase();
    const releaseLower = task.release.toLowerCase();
    const ownerLower = task.owner.toLowerCase();

    const combined = `${titleLower}\n${commitLower}\n${releaseLower}\n${ownerLower}\n${summaryLower}\n${descriptionLower}`;
    if (!tokens.every((token) => combined.includes(token))) {
      continue;
    }

    let score = 0;
    score += countMatchedTokens(titleLower, tokens) * 10;
    score += countMatchedTokens(commitLower, tokens) * 8;
    score += countMatchedTokens(releaseLower, tokens) * 6;
    score += countMatchedTokens(ownerLower, tokens) * 5;
    score += countMatchedTokens(summaryLower, tokens) * 4;
    score += countMatchedTokens(descriptionLower, tokens) * 3;
    if (titleLower.includes(normalizedQuery)) score += 5;
    if (summaryLower.includes(normalizedQuery)) score += 3;

    const snippet = extractMatchingSnippet(
      [task.summary, task.description, task.title],
      tokens,
    );

    hits.push({
      entityType: 'task',
      ...(task.scope ? { scope: task.scope } : {}),
      featureId: parentFeature.id,
      featureTitle: parentFeature.title,
      project: parentFeature.project,
      taskId: task.id,
      taskTitle: task.title,
      ...(task.release ? { release: task.release } : {}),
      status: task.status,
      ...(task.commitHash ? { commitHash: task.commitHash } : {}),
      snippet,
      score,
      updatedAt: task.updatedAt,
    });
  }

  hits.sort((a, b) => b.score - a.score || b.updatedAt.localeCompare(a.updatedAt));
  return hits.slice(0, limit);
}
