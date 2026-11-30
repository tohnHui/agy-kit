import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildAggregatedReport, buildExecutionEstimate } from '../src/aggregate.mjs';
import {
  extractJsonFromModelOutput,
  parseAgyModelsOutput,
  selectModelByTier,
} from '../src/agy-provider.mjs';
import { executeInsightsCli, parseCliArguments } from '../src/cli.mjs';
import {
  chunkSessionsIntoBatches,
  inspectFacetCacheStatus,
  runInsightsLlmPipeline,
} from '../src/llm-pipeline.mjs';

test('selectModelByTier dynamically picks newest fast family and degrades gracefully', () => {
  const sampleOutput = [
    'Fetching available models...',
    'gemini-4-neon-high\tGemini 4 Neon (High)',
    'gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)',
    'gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)',
    'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)',
    'gemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)',
  ].join('\n');

  const parsed = parseAgyModelsOutput(sampleOutput);
  assert.equal(selectModelByTier(parsed, 'facet'), 'gemini-4-hydrogen-medium');
  assert.equal(selectModelByTier(parsed, 'insight'), 'gemini-4-hydrogen-high');

  // Future model rename/upgrade: automatically prefers newer generation
  const futureModels = ['gemini-4-hydrogen-medium', 'gemini-5-hydrogen-medium', 'gemini-5-hydrogen-high'];
  assert.equal(selectModelByTier(futureModels, 'facet'), 'gemini-5-hydrogen-medium');
  assert.equal(selectModelByTier(futureModels, 'insight'), 'gemini-5-hydrogen-high');

  // Fallback to flash family when hydrogen is absent
  assert.equal(selectModelByTier(['gemini-4.5-flash-low', 'gemini-4.5-flash-medium'], 'facet'), 'gemini-4.5-flash-medium');
  // Fallback to active default when no fast family matches
  assert.equal(selectModelByTier(['custom-model-v1'], 'facet'), '');
});

test('parseCliArguments parses all flag values accurately', () => {
  const opts = parseCliArguments([
    '--days', '7',
    '--facet-limit', '12',
    '--batch-size', '6',
    '--concurrency', '4',
    '--profile', 'full',
    '--lang', 'en',
    '--facet-model', 'gemini-3.8-flash-medium',
    '--insight-model', 'gemini-4-neon-medium',
    '--no-open',
    '--estimate-only',
  ]);
  assert.equal(opts.days, 7);
  assert.equal(opts.facetLimit, 12);
  assert.equal(opts.batchSize, 6);
  assert.equal(opts.concurrency, 4);
  assert.equal(opts.reportProfile, 'full');
  assert.equal(opts.lang, 'en');
  assert.equal(opts.facetModel, 'gemini-3.8-flash-medium');
  assert.equal(opts.insightModel, 'gemini-4-neon-medium');
  assert.equal(opts.noOpen, true);
  assert.equal(opts.estimateOnly, true);
});

test('extractJsonFromModelOutput handles raw JSON, fenced JSON, and agy envelope', () => {
  assert.deepEqual(extractJsonFromModelOutput('{"ok":true}'), { ok: true });
  assert.deepEqual(extractJsonFromModelOutput('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(extractJsonFromModelOutput('{"result":"{\\"b\\":2}"}'), { b: 2 });
  assert.deepEqual(
    extractJsonFromModelOutput(
      JSON.stringify({
        conversation_id: 'cid-1',
        status: 'SUCCESS',
        response: '{"c":3}',
        structured_output: { c: 3 },
      }),
    ),
    { c: 3 },
  );
  assert.deepEqual(
    extractJsonFromModelOutput(JSON.stringify({ status: 'SUCCESS', response: '{"d":4}' })),
    { d: 4 },
  );
});

test('chunkSessionsIntoBatches and buildExecutionEstimate compute batched call counts', () => {
  const dummy = Array.from({ length: 13 }, (_, idx) => ({ sessionId: `s-${idx}` }));
  const batches = chunkSessionsIntoBatches(dummy, 6);
  assert.deepEqual(
    batches.map((b) => b.length),
    [6, 6, 1],
  );

  const estimate = buildExecutionEstimate(
    { selected: dummy, stats: { days: 30 }, warnings: [] },
    { cachedCount: 1, uncachedCount: 12 },
    { facetLimit: 30, batchSize: 6 },
  );
  assert.equal(estimate.modelCalls.stage1BatchCalls, 2);
  assert.equal(estimate.modelCalls.stage2SynthesisCalls, 1);
  assert.equal(estimate.modelCalls.totalCalls, 3);
});

test('runInsightsLlmPipeline extracts facets in batches, caches them, and validates evidence IDs', async () => {
  const tmpCache = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-insights-test-'));
  try {
    const sessions = ['sess-alpha', 'sess-beta'].map((id) => ({
      sessionId: id,
      projectPath: 'D:\\_work\\App',
      startTime: '2026-11-30T01:00:00Z',
      endTime: '2026-11-30T01:10:00Z',
      durationMinutes: 10,
      userMessageCount: 3,
      totalToolCalls: 6,
      toolErrors: 1,
      analysisTranscript: `USER: Fix crash in ${id}\nASSISTANT: Done`,
    }));
    const report = buildAggregatedReport(sessions, { days: 30, selectedCount: 2 });

    let callCount = 0;
    const mockProvider = {
      name: 'mock-provider',
      async invokeStructured({ schema }) {
        callCount += 1;
        if (schema.properties.facets) {
          return {
            facets: sessions.map((s) => ({
              session_id: s.sessionId,
              underlying_goal: `Fix startup crash (${s.sessionId})`,
              goal_categories: ['bug_fix'],
              outcome: 'fully_achieved',
              session_type: 'debugging',
              assistant_helpfulness: 'very_helpful',
              friction_categories: ['environment_blocker'],
              friction_detail: 'Locked exe during rebuild',
              primary_success: 'Root cause fixed quickly',
              brief_summary: 'Fixed startup crash cleanly.',
              prompt_context_score: 4,
              corrections: [{ type: 'scope', quote: '不要改公共组件', reason: 'Keep diff minimal' }],
              boundary_constraints: [{ rule: 'Do not run git push', quote: '禁止 push' }],
            })),
          };
        }
        return {
          at_a_glance: {
            whats_working: 'Clear scoping',
            whats_hindering: 'Running exe locks',
            quick_wins: 'Add pre-build check',
            next_horizon: 'Automate UI smoke',
          },
          usage_style: {
            signature_pattern: 'Scope first, verify on real runtime',
            summary_paragraphs: ['You define explicit boundaries before edits.'],
          },
          project_areas: [{ name: 'App', session_count: 2, summary: 'Crash fix' }],
          what_works: [{ title: 'Targeted repro', detail: 'Verified locally', examples: ['Login.qml fix verified'], evidence_session_ids: ['sess-alpha', 'fake-id'] }],
          friction_patterns: [{ title: 'File lock', root_cause: 'App running', mitigation: 'Stop process first', examples: ['LNK1104 on App.exe'], evidence_session_ids: ['sess-beta'] }],
          agents_md_suggestions: [{ title: 'Close app before build', target_path: 'D:\\_work\\App\\AGENTS.md', rule_markdown: '- 构建前先结束占用进程', why: 'Avoid LNK1104' }],
          agy_features_to_try: [{ feature: 'hooks.json', why: 'Catch locked exe before build', example_usage: 'PreToolUse matcher run_command' }],
          next_workflows: [{ title: 'Automated build guard', description: 'Check locks first', copyable_prompt: '在构建前检查是否有占用进程并提示我' }],
          skill_ideas: [{ name: 'safe-rebuild', trigger: 'Before MSVC build', benefit: 'Prevents lock errors' }],
          fun_ending: { headline: 'App.exe kept locking its own rebuild', detail: 'Classic Windows build ritual.' },
          environment_tip: 'Consider adding a /permissions allow rule for your build check script.',
        };
      },
    };

    const firstRun = await runInsightsLlmPipeline({
      sessions,
      report,
      provider: mockProvider,
      cacheRoot: tmpCache,
      batchSize: 6,
      lang: 'zh-CN',
    });

    // 1 batch call for 2 sessions + 1 unified synthesis call = 2 calls total
    assert.equal(callCount, 2);
    assert.deepEqual(firstRun.sections.what_works[0].evidence_session_ids, ['sess-alpha']);
    assert.equal(firstRun.sections.usage_style.signature_pattern, 'Scope first, verify on real runtime');
    assert.equal(firstRun.sections.agy_features_to_try.length, 1);
    assert.equal(firstRun.sections.next_workflows.length, 1);
    assert.equal(firstRun.sections.fun_ending.headline, 'App.exe kept locking its own rebuild');
    assert.match(firstRun.sections.environment_tip, /permissions/);
    assert.equal(firstRun.facetMetrics.correctionRatePct, 100);
    assert.equal(firstRun.facetMetrics.boundaryRatePct, 100);
    assert.equal(firstRun.atAGlance.quick_wins, 'Add pre-build check');

    const cacheStatus = inspectFacetCacheStatus(sessions, tmpCache);
    assert.deepEqual(cacheStatus, { cachedCount: 2, uncachedCount: 0 });

    // Second run should reuse cached facets (only 1 unified synthesis call)
    callCount = 0;
    await runInsightsLlmPipeline({
      sessions,
      report,
      provider: mockProvider,
      cacheRoot: tmpCache,
      batchSize: 6,
      lang: 'zh-CN',
    });
    assert.equal(callCount, 1);
  } finally {
    fs.rmSync(tmpCache, { recursive: true, force: true });
  }
});

test('executeInsightsCli exits non-zero and prints first error to stderr when all AI batches fail', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-insights-fail-'));
  const brainRoot = path.join(tmpDir, 'brain');
  const sessionDir = path.join(brainRoot, 'sess-fail-1', '.system_generated', 'logs');
  const cacheRoot = path.join(tmpDir, 'cache');
  const outDir = path.join(tmpDir, 'out');
  fs.mkdirSync(sessionDir, { recursive: true });

  const jsonl = [
    JSON.stringify({
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      created_at: '2026-11-30T02:00:00Z',
      content: '<USER_REQUEST>\n分析 /Users/alice/Projects/AppA/src/main.ts 的构建错误\n</USER_REQUEST>',
    }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-30T02:01:00Z',
      model: 'gemini-4-neon-high',
      tool_calls: [{ name: 'read_file', args: { Path: '"/Users/alice/Projects/AppA/src/main.ts"' } }],
    }),
    JSON.stringify({
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      created_at: '2026-11-30T02:03:00Z',
      content: '<USER_REQUEST>\n再看下测试输出\n</USER_REQUEST>',
    }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-30T02:04:00Z',
      model: 'gemini-4-neon-high',
      content: '已完成排查',
    }),
  ].join('\n');
  fs.writeFileSync(path.join(sessionDir, 'transcript.jsonl'), jsonl, 'utf8');

  const stderrChunks = [];
  const stdoutChunks = [];
  const origStderrWrite = process.stderr.write.bind(process.stderr);
  const origStdoutWrite = process.stdout.write.bind(process.stdout);
  process.stderr.write = (chunk) => {
    stderrChunks.push(String(chunk));
    return true;
  };
  process.stdout.write = (chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  };

  try {
    const res = await executeInsightsCli(['--days', 'all', '--no-open', '--out-dir', outDir], {
      brainRoots: [{ dir: brainRoot, surface: 'antigravity-cli' }],
      cacheRoot,
      availableModels: [],
      disableOpen: true,
      provider: {
        name: 'failing-provider',
        async invokeStructured() {
          throw new Error('spawn /nonexistent/agy ENOENT');
        },
      },
    });

    assert.equal(res.exitCode, 1);
    assert.equal(res.outputSummary.failed, true);
    assert.equal(res.outputSummary.firstError, 'spawn /nonexistent/agy ENOENT');
    assert.match(stderrChunks.join(''), /spawn \/nonexistent\/agy ENOENT/);

    const html = fs.readFileSync(path.join(outDir, 'report.html'), 'utf8');
    const md = fs.readFileSync(path.join(outDir, 'report.md'), 'utf8');
    assert.match(html, /AI 深度分析失败/);
    assert.match(html, /spawn \/nonexistent\/agy ENOENT/);
    assert.doesNotMatch(html, /当前为离线统计模式（--no-llm）/);
    assert.match(md, /AI 深度分析失败/);
    assert.doesNotMatch(md, /当前为离线统计模式（`--no-llm`）/);
  } finally {
    process.stderr.write = origStderrWrite;
    process.stdout.write = origStdoutWrite;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
