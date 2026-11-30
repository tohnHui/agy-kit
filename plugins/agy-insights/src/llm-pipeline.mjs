import fs from 'node:fs';
import path from 'node:path';
import { getDefaultCacheRoot } from './scanner.mjs';

export const FACET_SCHEMA_VERSION = 4;
export const DEFAULT_FACET_BATCH_SIZE = 6;
const MAX_BATCH_SESSION_CHARS = 3600;

const AGY_NATIVE_CAPABILITIES = [
  'AGENTS.md / GEMINI.md (project-scoped & global persistent rules loaded automatically up to repository root)',
  'Custom Skills (.agents/skills/<name>/SKILL.md with progressive disclosure)',
  'Lifecycle Hooks (.agents/hooks.json: SessionStart, PreToolUse, PostToolUse, PreInvocation, PostInvocation, Stop)',
  'Terminal Sandbox (--sandbox: safe auto-execution inside restricted workspace boundary)',
  'Slash Commands (/plan for step-by-step design before edits, /grill-me for requirement alignment interview, /goal for long autonomous verification loops, /teamwork for multi-agent parallel work, /compact for long sessions)',
  'Non-interactive CLI (agy -p --output-format json --json-schema for repeatable automation & CI scripts)',
];

export const FACET_ITEM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    session_id: { type: 'string' },
    underlying_goal: { type: 'string' },
    goal_categories: { type: 'array', items: { type: 'string' } },
    outcome: {
      type: 'string',
      enum: ['fully_achieved', 'mostly_achieved', 'partially_achieved', 'not_achieved', 'unclear'],
    },
    session_type: {
      type: 'string',
      enum: ['single_task', 'multi_task', 'iterative_refinement', 'debugging', 'exploration', 'other'],
    },
    assistant_helpfulness: {
      type: 'string',
      enum: ['very_helpful', 'moderately_helpful', 'slightly_helpful', 'unhelpful'],
    },
    friction_categories: { type: 'array', items: { type: 'string' } },
    friction_detail: { type: 'string' },
    primary_success: { type: 'string' },
    brief_summary: { type: 'string' },
    prompt_context_score: { type: 'integer', minimum: 1, maximum: 5 },
    corrections: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          type: { type: 'string' },
          quote: { type: 'string' },
          reason: { type: 'string' },
        },
        required: ['type', 'quote', 'reason'],
      },
    },
    boundary_constraints: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          rule: { type: 'string' },
          quote: { type: 'string' },
        },
        required: ['rule', 'quote'],
      },
    },
  },
  required: [
    'session_id',
    'underlying_goal',
    'goal_categories',
    'outcome',
    'session_type',
    'assistant_helpfulness',
    'friction_categories',
    'friction_detail',
    'primary_success',
    'brief_summary',
    'prompt_context_score',
    'corrections',
    'boundary_constraints',
  ],
};

export const FACET_BATCH_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    facets: {
      type: 'array',
      items: FACET_ITEM_SCHEMA,
    },
  },
  required: ['facets'],
};

export const SYNTHESIS_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    at_a_glance: {
      type: 'object',
      additionalProperties: false,
      properties: {
        whats_working: { type: 'string' },
        whats_hindering: { type: 'string' },
        quick_wins: { type: 'string' },
        next_horizon: { type: 'string' },
      },
      required: ['whats_working', 'whats_hindering', 'quick_wins', 'next_horizon'],
    },
    usage_style: {
      type: 'object',
      additionalProperties: false,
      properties: {
        signature_pattern: { type: 'string' },
        summary_paragraphs: { type: 'array', items: { type: 'string' } },
      },
      required: ['signature_pattern', 'summary_paragraphs'],
    },
    project_areas: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string' },
          session_count: { type: 'integer' },
          summary: { type: 'string' },
        },
        required: ['name', 'session_count', 'summary'],
      },
    },
    what_works: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          title: { type: 'string' },
          detail: { type: 'string' },
          examples: { type: 'array', items: { type: 'string' } },
          evidence_session_ids: { type: 'array', items: { type: 'string' } },
        },
        required: ['title', 'detail', 'examples', 'evidence_session_ids'],
      },
    },
    friction_patterns: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          title: { type: 'string' },
          root_cause: { type: 'string' },
          mitigation: { type: 'string' },
          examples: { type: 'array', items: { type: 'string' } },
          evidence_session_ids: { type: 'array', items: { type: 'string' } },
        },
        required: ['title', 'root_cause', 'mitigation', 'examples', 'evidence_session_ids'],
      },
    },
    agents_md_suggestions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          title: { type: 'string' },
          target_path: { type: 'string' },
          rule_markdown: { type: 'string' },
          why: { type: 'string' },
        },
        required: ['title', 'target_path', 'rule_markdown', 'why'],
      },
    },
    agy_features_to_try: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          feature: { type: 'string' },
          why: { type: 'string' },
          example_usage: { type: 'string' },
        },
        required: ['feature', 'why', 'example_usage'],
      },
    },
    next_workflows: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          title: { type: 'string' },
          description: { type: 'string' },
          copyable_prompt: { type: 'string' },
        },
        required: ['title', 'description', 'copyable_prompt'],
      },
    },
    skill_ideas: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string' },
          trigger: { type: 'string' },
          benefit: { type: 'string' },
        },
        required: ['name', 'trigger', 'benefit'],
      },
    },
    fun_ending: {
      type: 'object',
      additionalProperties: false,
      properties: {
        headline: { type: 'string' },
        detail: { type: 'string' },
      },
      required: ['headline', 'detail'],
    },
    environment_tip: { type: 'string' },
  },
  required: [
    'at_a_glance',
    'usage_style',
    'project_areas',
    'what_works',
    'friction_patterns',
    'agents_md_suggestions',
    'agy_features_to_try',
    'next_workflows',
    'skill_ideas',
    'fun_ending',
    'environment_tip',
  ],
};

function buildFacetCachePath(cacheRoot, sessionId) {
  return path.join(cacheRoot, 'facets', `${sessionId}.json`);
}

function getSessionFingerprint(session) {
  return `${session.endTime || ''}|${session.userMessageCount || 0}|${session.totalToolCalls || 0}`;
}

export function readCachedFacet(cacheRoot, session) {
  const filePath = buildFacetCachePath(cacheRoot, session.sessionId);
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (
      parsed &&
      parsed.schemaVersion === FACET_SCHEMA_VERSION &&
      parsed.fingerprint === getSessionFingerprint(session) &&
      parsed.facet &&
      typeof parsed.facet.underlying_goal === 'string'
    ) {
      return parsed.facet;
    }
  } catch {
    // cache miss
  }
  return null;
}

export function writeCachedFacet(cacheRoot, session, facet) {
  const filePath = buildFacetCachePath(cacheRoot, session.sessionId);
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(
      filePath,
      JSON.stringify(
        {
          schemaVersion: FACET_SCHEMA_VERSION,
          fingerprint: getSessionFingerprint(session),
          sessionId: session.sessionId,
          facet,
        },
        null,
        2,
      ),
      'utf8',
    );
  } catch {
    // ignore cache write failure
  }
}

export function inspectFacetCacheStatus(sessions, cacheRoot = getDefaultCacheRoot()) {
  let cachedCount = 0;
  let uncachedCount = 0;
  for (const session of sessions) {
    if (readCachedFacet(cacheRoot, session)) cachedCount += 1;
    else uncachedCount += 1;
  }
  return { cachedCount, uncachedCount };
}

export function chunkSessionsIntoBatches(sessions, batchSize = DEFAULT_FACET_BATCH_SIZE) {
  const safeSize = Math.max(1, Number(batchSize) || DEFAULT_FACET_BATCH_SIZE);
  const batches = [];
  for (let i = 0; i < sessions.length; i += safeSize) {
    batches.push(sessions.slice(i, i + safeSize));
  }
  return batches;
}

function condenseTranscriptForBatch(rawTranscript, maxChars = MAX_BATCH_SESSION_CHARS) {
  const text = String(rawTranscript ?? '').trim();
  if (text.length <= maxChars) return text;
  const head = Math.floor(maxChars * 0.58);
  const tail = Math.floor(maxChars * 0.38);
  return `${text.slice(0, head)}\n...[omitted]...\n${text.slice(-tail)}`;
}

function buildFacetBatchPrompt(batchSessions, lang) {
  const languageDirective =
    lang === 'en'
      ? 'Write all descriptive fields in concrete, concise English.'
      : '使用具体、简洁的简体中文填写所有描述字段（文件名、报错码、工具名和代码标识符保留原文）。';

  const sessionBlocks = batchSessions.map((session, idx) => {
    const excerpt = condenseTranscriptForBatch(session.analysisTranscript || session.firstPrompt || '(empty)');
    return [
      `=== SESSION ${idx + 1} ===`,
      `session_id: ${session.sessionId}`,
      `project: ${session.projectPath}`,
      `metrics: duration=${session.durationMinutes}m, user_turns=${session.userMessageCount}, tool_calls=${session.totalToolCalls}, tool_errors=${session.toolErrors}`,
      excerpt,
    ].join('\n');
  });

  return [
    `Analyze the following ${batchSessions.length} Antigravity coding sessions and return one facet object per session in the "facets" array.`,
    'Rules for high-signal extraction:',
    '1. Preserve every session_id verbatim.',
    '2. Be concrete: in friction_detail, primary_success, and brief_summary, cite actual modules, files, error codes, or concrete user constraints seen in the transcript — NEVER write vague summaries like "some environment issues occurred".',
    '3. Extract real user corrections (when the user pushed back on scope, wrong edits, or unverified claims) and explicit boundary constraints (rules the user enforced). Leave arrays empty if none happened.',
    '4. Score prompt_context_score (1-5) strictly on observable clarity of goal, context, boundaries, and acceptance criteria in user prompts.',
    '5. Do not flatter or invent events not present in the transcript.',
    languageDirective,
    '',
    sessionBlocks.join('\n\n'),
  ].join('\n');
}

export function aggregateFacetMetrics(facetsWithSessions) {
  const outcomeCounts = {};
  const goalCategoryCounts = {};
  const frictionCategoryCounts = {};
  const helpfulnessCounts = {};
  const sessionTypeCounts = {};
  const correctionTypeCounts = {};
  const promptScoreDistribution = { '5': 0, '4': 0, '3': 0, '2': 0, '1': 0 };

  let scoreSum = 0;
  let scoreCount = 0;
  let sessionsWithCorrections = 0;
  let sessionsWithBoundaries = 0;
  const allCorrections = [];
  const allBoundaries = [];

  for (const { session, facet } of facetsWithSessions) {
    if (!facet) continue;
    if (facet.outcome) outcomeCounts[facet.outcome] = (outcomeCounts[facet.outcome] || 0) + 1;
    if (facet.assistant_helpfulness) {
      helpfulnessCounts[facet.assistant_helpfulness] = (helpfulnessCounts[facet.assistant_helpfulness] || 0) + 1;
    }
    if (facet.session_type) {
      sessionTypeCounts[facet.session_type] = (sessionTypeCounts[facet.session_type] || 0) + 1;
    }
    for (const cat of facet.goal_categories || []) {
      goalCategoryCounts[cat] = (goalCategoryCounts[cat] || 0) + 1;
    }
    for (const cat of facet.friction_categories || []) {
      frictionCategoryCounts[cat] = (frictionCategoryCounts[cat] || 0) + 1;
    }
    if (typeof facet.prompt_context_score === 'number') {
      const clamped = Math.max(1, Math.min(5, Math.round(facet.prompt_context_score)));
      scoreSum += clamped;
      scoreCount += 1;
      promptScoreDistribution[String(clamped)] += 1;
    }
    if (Array.isArray(facet.corrections) && facet.corrections.length > 0) {
      sessionsWithCorrections += 1;
      for (const corr of facet.corrections) {
        if (corr?.type) correctionTypeCounts[corr.type] = (correctionTypeCounts[corr.type] || 0) + 1;
        allCorrections.push({ sessionId: session.sessionId, project: session.projectPath, ...corr });
      }
    }
    if (Array.isArray(facet.boundary_constraints) && facet.boundary_constraints.length > 0) {
      sessionsWithBoundaries += 1;
      for (const bound of facet.boundary_constraints) {
        allBoundaries.push({ sessionId: session.sessionId, project: session.projectPath, ...bound });
      }
    }
  }

  const total = facetsWithSessions.length;
  const sortMap = (map, limit = 10) =>
    Object.entries(map)
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([name, count]) => ({ name, count }));

  return {
    facetsAnalyzed: total,
    avgPromptContextScore: scoreCount > 0 ? Number((scoreSum / scoreCount).toFixed(2)) : 0,
    promptScoreDistribution,
    correctionRatePct: total > 0 ? Math.round((sessionsWithCorrections / total) * 100) : 0,
    boundaryRatePct: total > 0 ? Math.round((sessionsWithBoundaries / total) * 100) : 0,
    sessionsWithCorrections,
    sessionsWithBoundaries,
    outcomes: sortMap(outcomeCounts),
    goalCategories: sortMap(goalCategoryCounts),
    frictionCategories: sortMap(frictionCategoryCounts),
    correctionTypes: sortMap(correctionTypeCounts),
    helpfulness: sortMap(helpfulnessCounts),
    sessionTypes: sortMap(sessionTypeCounts),
    correctionsSample: allCorrections.slice(0, 15),
    boundaryConstraintsSample: allBoundaries.slice(0, 12),
  };
}

function buildUnifiedSynthesisPrompt(report, facetMetrics, facetsWithSessions, lang) {
  const languageDirective =
    lang === 'en'
      ? 'Write all prose in concrete, diagnostic second-person English. Be specific with project/module names and real cases. No flattery, no raw token totals in prose.'
      : '使用具体、诊断式、第二人称的简体中文（代码、路径、文件名、报错码和工具名保留原文）。禁止空泛套话与奉承，禁止用 Token 总数或报错总数硬凑建议。';

  const compactFacets = facetsWithSessions.slice(0, 30).map(({ session, facet }) => ({
    session_id: session.sessionId,
    project: session.projectPath,
    outcome: facet.outcome,
    goal: facet.underlying_goal,
    summary: facet.brief_summary,
    friction: facet.friction_detail,
    success: facet.primary_success,
    corrections: (facet.corrections || []).slice(0, 2),
    boundaries: (facet.boundary_constraints || []).slice(0, 2),
  }));

  return [
    'You are generating a high-signal diagnostic Google Antigravity usage insights report (modeled after Claude Code /insights and evidence-backed engineering reviews).',
    'Requirements:',
    '1. Ground EVERY claim strictly in the provided session facets. Cite real session_ids in evidence_session_ids.',
    '2. usage_style: Write 2-3 sharp paragraphs portraying HOW the user drives Antigravity (e.g., scoping discipline, verification rigor, delegation habits) plus a 1-sentence signature_pattern.',
    '3. what_works & friction_patterns: Each item MUST include 1-2 concrete factual examples (citing real project/module/error details from facets), never generic advice.',
    '4. agents_md_suggestions: Specify exact target_path (e.g., "D:\\_work\\QiYouBooster\\AGENTS.md" or "~/.gemini/config/AGENTS.md") and provide ready-to-paste Markdown rules directly addressing recurring corrections/frictions.',
    '5. agy_features_to_try: Check capabilityAdoption below BEFORE recommending. NEVER recommend a feature already marked "strong" as if the user has not tried it; prioritize "none" or "light" capabilities that directly solve observed friction (or advanced upgrades for "moderate" ones), with concrete usage/config examples.',
    '6. next_workflows: Propose 2-3 high-leverage workflows the user can adopt next, each with a ready-to-paste copyable_prompt they can drop straight into agy.',
    '7. fun_ending: Write one witty, memorable, lighthearted closing anecdote (headline + 2-3 sentence detail) grounded in a real recurring quirk or battle from the sessions (like a stubborn build lock or funny debugging twist). Never fabricate facts.',
    '8. environment_tip: One concise single-sentence tip tailored to the user\'s observed capabilityAdoption (e.g. suggesting a specific /permissions allow rule, hooks.json guard, or /plan habit).',
    '9. Do NOT treat report-generation sessions themselves as a user workflow pattern.',
    languageDirective,
    '',
    'Available Antigravity native capabilities:',
    AGY_NATIVE_CAPABILITIES.map((c) => `- ${c}`).join('\n'),
    '',
    'Observed capability adoption (strong/moderate/light/none):',
    JSON.stringify(report.capabilityAdoption || {}),
    '',
    'Subagent rollup:',
    JSON.stringify(report.subagentRollup || {}),
    '',
    'Project distribution:',
    JSON.stringify(report.breakdowns.projects.slice(0, 8)),
    '',
    'Facet aggregates:',
    JSON.stringify({
      facetsAnalyzed: facetMetrics.facetsAnalyzed,
      avgPromptContextScore: facetMetrics.avgPromptContextScore,
      promptScoreDistribution: facetMetrics.promptScoreDistribution,
      correctionRatePct: facetMetrics.correctionRatePct,
      boundaryRatePct: facetMetrics.boundaryRatePct,
      outcomes: facetMetrics.outcomes,
      goalCategories: facetMetrics.goalCategories,
      frictionCategories: facetMetrics.frictionCategories,
      correctionTypes: facetMetrics.correctionTypes,
    }),
    '',
    'Session facets:',
    JSON.stringify(compactFacets),
  ].join('\n');
}

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function runWorker() {
    while (nextIndex < items.length) {
      const idx = nextIndex;
      nextIndex += 1;
      results[idx] = await worker(items[idx], idx);
    }
  }

  const workers = Array.from({ length: Math.min(limit, items.length) }, () => runWorker());
  await Promise.all(workers);
  return results;
}

export async function runInsightsLlmPipeline({
  sessions,
  report,
  provider,
  cacheRoot = getDefaultCacheRoot(),
  facetLimit = 30,
  batchSize = DEFAULT_FACET_BATCH_SIZE,
  concurrency = 3,
  lang = 'zh-CN',
  facetEffort = 'low',
  insightEffort = 'medium',
  facetModel = '',
  insightModel = '',
  model = '',
  onProgress = () => {},
}) {
  const effectiveFacetModel = model || facetModel;
  const effectiveInsightModel = model || insightModel;

  const facetsWithSessions = [];
  const toExtract = [];

  for (const session of sessions) {
    const cached = readCachedFacet(cacheRoot, session);
    if (cached) {
      facetsWithSessions.push({ session, facet: cached, fromCache: true });
    } else if (toExtract.length < facetLimit) {
      toExtract.push(session);
    }
  }

  const batches = chunkSessionsIntoBatches(toExtract, batchSize);
  onProgress({
    stage: 'facets-start',
    cached: facetsWithSessions.length,
    toExtract: toExtract.length,
    batches: batches.length,
  });

  const extractionErrors = [];
  let completedBatches = 0;

  await mapWithConcurrency(batches, concurrency, async (batchSessions) => {
    const sessionById = new Map(batchSessions.map((s) => [s.sessionId, s]));
    try {
      const response = await provider.invokeStructured({
        prompt: buildFacetBatchPrompt(batchSessions, lang),
        schema: FACET_BATCH_JSON_SCHEMA,
        effort: facetEffort,
        model: effectiveFacetModel,
        allowModelFallback: !model,
      });

      const returnedFacets = Array.isArray(response?.facets) ? response.facets : [];
      const matchedIds = new Set();

      for (const item of returnedFacets) {
        const sid = item?.session_id;
        const targetSession = sid ? sessionById.get(sid) : null;
        if (!targetSession || matchedIds.has(sid)) continue;
        matchedIds.add(sid);
        writeCachedFacet(cacheRoot, targetSession, item);
        facetsWithSessions.push({ session: targetSession, facet: item, fromCache: false });
      }

      for (const missingSession of batchSessions) {
        if (!matchedIds.has(missingSession.sessionId)) {
          extractionErrors.push({
            sessionId: missingSession.sessionId,
            error: 'Missing from batch facet response',
          });
        }
      }
    } catch (err) {
      for (const failedSession of batchSessions) {
        extractionErrors.push({
          sessionId: failedSession.sessionId,
          error: err?.message || String(err),
        });
      }
    } finally {
      completedBatches += 1;
      onProgress({
        stage: 'facets-progress',
        completedBatches,
        totalBatches: batches.length,
        extractedTotal: facetsWithSessions.length,
      });
    }
  });

  if (facetsWithSessions.length === 0) {
    return {
      provider: provider.name,
      facetModel: effectiveFacetModel || '(default)',
      insightModel: effectiveInsightModel || '(default)',
      facetMetrics: aggregateFacetMetrics([]),
      sections: null,
      atAGlance: null,
      extractionErrors,
    };
  }

  const facetMetrics = aggregateFacetMetrics(facetsWithSessions);
  const validSessionIds = new Set(facetsWithSessions.map((item) => item.session.sessionId));

  onProgress({ stage: 'synthesis-start' });
  const unified = await provider.invokeStructured({
    prompt: buildUnifiedSynthesisPrompt(report, facetMetrics, facetsWithSessions, lang),
    schema: SYNTHESIS_JSON_SCHEMA,
    effort: insightEffort,
    model: effectiveInsightModel,
    allowModelFallback: !model,
  });

  const sections = {
    usage_style: unified.usage_style || null,
    project_areas: unified.project_areas || [],
    what_works: unified.what_works || [],
    friction_patterns: unified.friction_patterns || [],
    agents_md_suggestions: unified.agents_md_suggestions || [],
    agy_features_to_try: unified.agy_features_to_try || [],
    next_workflows: unified.next_workflows || [],
    skill_ideas: unified.skill_ideas || [],
    fun_ending: unified.fun_ending || null,
    environment_tip: unified.environment_tip || '',
  };

  for (const list of [sections.what_works, sections.friction_patterns]) {
    for (const item of list) {
      item.evidence_session_ids = (item.evidence_session_ids || []).filter((id) => validSessionIds.has(id));
    }
  }

  const evidenceLookup = {};
  for (const { session, facet } of facetsWithSessions) {
    evidenceLookup[session.sessionId] = {
      projectPath: session.projectPath,
      startTime: session.startTime,
      outcome: facet.outcome,
      briefSummary: facet.brief_summary,
    };
  }

  return {
    provider: provider.name,
    facetModel: effectiveFacetModel || '(default)',
    insightModel: effectiveInsightModel || '(default)',
    facetMetrics,
    sections,
    atAGlance: unified.at_a_glance || null,
    evidenceLookup,
    extractionErrors,
  };
}
