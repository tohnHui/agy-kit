import assert from 'node:assert/strict';
import test from 'node:test';
import { buildAggregatedReport, buildCapabilityAdoption } from '../src/aggregate.mjs';
import {
  compactTranscriptExcerptLines,
  estimateEditLineDelta,
  extractCleanUserRequest,
  inferProjectRootFromPath,
  isReportSelfSession,
  parseTranscriptJsonl,
} from '../src/parser.mjs';

test('compactTranscriptExcerptLines collapses tool bursts and drops low-signal filler', () => {
  const compacted = compactTranscriptExcerptLines([
    'USER: 查下问题',
    'ASSISTANT: 好的，我先来看看。',
    'ASSISTANT_TOOLS: read_file',
    'ASSISTANT_TOOLS: read_file',
    'ASSISTANT_TOOLS: run_command',
    'ASSISTANT_TOOLS: read_file',
    'ASSISTANT_TOOLS: edit_file',
    'ASSISTANT: 已定位根因是空指针越界，修复在 Login.qml:42。',
  ]);

  assert.equal(compacted.includes('ASSISTANT: 好的，我先来看看。'), false);
  assert.ok(compacted.some((l) => l.includes('+2 more tool call turns omitted')));
  assert.ok(compacted.some((l) => l.includes('Login.qml:42')));
});

test('estimateEditLineDelta computes approximate added and removed lines', () => {
  const editDelta = estimateEditLineDelta('edit_file', {
    Target: '"line1\\nold2\\nline3"',
    Replacement: '"line1\\nnew2a\\nnew2b\\nline3"',
  });
  assert.deepEqual(editDelta, { added: 2, removed: 1 });

  const writeDelta = estimateEditLineDelta('write_file', { Content: '"a\\nb\\nc"' });
  assert.deepEqual(writeDelta, { added: 3, removed: 0 });
});

test('buildCapabilityAdoption classifies adoption levels cleanly', () => {
  const adoption = buildCapabilityAdoption([
    { usesSkills: true, usesMcp: true, usesHooks: false, usesAgentsRules: true, usesSubagent: false, usesSandbox: false, usesWebSearch: false },
    { usesSkills: true, usesMcp: false, usesHooks: false, usesAgentsRules: true, usesSubagent: false, usesSandbox: false, usesWebSearch: false },
  ]);
  assert.equal(adoption.skills.status, 'strong');
  assert.equal(adoption.hooks.status, 'none');
});

test('extractCleanUserRequest strips metadata wrappers cleanly', () => {
  const raw = '<USER_REQUEST>\n修复 Qt 登录页闪烁\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n2026\n</ADDITIONAL_METADATA>';
  assert.equal(extractCleanUserRequest(raw), '修复 Qt 登录页闪烁');
});

test('parseTranscriptJsonl extracts tokens, tools, errors, languages, and project root', () => {
  const jsonl = [
    JSON.stringify({
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      created_at: '2026-11-30T02:00:00Z',
      content: '<USER_REQUEST>\n检查 D:\\_work\\QiYouBooster\\Login.qml 的配色\n</USER_REQUEST>',
    }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-30T02:01:00Z',
      model: 'gemini-4-neon-high',
      input_tokens: 1000,
      cache_read_tokens: 9000,
      output_tokens: 300,
      tool_calls: [
        { name: 'read_file', args: { Path: '"D:\\\\_work\\\\QiYouBooster\\\\Login.qml"' } },
        { name: 'run_command', args: { CommandLine: '"git commit -m fix"' } },
      ],
    }),
    JSON.stringify({
      type: 'GENERIC',
      created_at: '2026-11-30T02:01:10Z',
      content: 'Command exited with code 1.\nAccess is denied.',
    }),
    JSON.stringify({
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      created_at: '2026-11-30T02:03:00Z',
      content: '<USER_REQUEST>\n改成浅色主题再试一次\n</USER_REQUEST>',
    }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-30T02:04:00Z',
      model: 'gemini-4-neon-high',
      input_tokens: 500,
      cache_read_tokens: 9500,
      output_tokens: 200,
      tool_calls: [{ name: 'edit_file', args: { Path: '"D:\\\\_work\\\\QiYouBooster\\\\Login.qml"' } }],
      content: '已修改完成',
    }),
  ].join('\n');

  const meta = parseTranscriptJsonl(jsonl, { sessionId: 'sess-1', sourceSurface: 'antigravity-cli' });
  assert.equal(meta.userMessageCount, 2);
  assert.equal(meta.durationMinutes, 4);
  assert.equal(meta.isSubstantive, true);
  assert.equal(meta.primaryModel, 'gemini-4-neon-high');
  assert.equal(meta.projectPath, 'D:\\_work\\QiYouBooster');
  assert.equal(meta.cacheHitRatePct, 93);
  assert.equal(meta.toolErrors, 1);
  assert.equal(meta.toolErrorCategories['Permission Denied'], 1);
  assert.equal(meta.languages.QML, 2);
  assert.equal(meta.gitCommits, 1);
  assert.equal(meta.filesModifiedCount, 1);

  const report = buildAggregatedReport([meta], { days: 30, selectedCount: 1 }, { lang: 'zh-CN' });
  assert.equal(report.summary.sessionsAnalyzed, 1);
  assert.equal(report.summary.cacheHitRatePct, 93);
  assert.equal(report.breakdowns.projects[0].name, 'D:\\_work\\QiYouBooster');
});

test('isReportSelfSession detects self-referential insights runs', () => {
  assert.equal(isReportSelfSession('运行 agy-insights --estimate-only', []), true);
  assert.equal(isReportSelfSession('修复 Qt 登录按钮对齐问题', ['检查样式']), false);
});

test('inferProjectRootFromPath separates projects on macOS, Linux, and Windows', () => {
  assert.equal(inferProjectRootFromPath('/Users/alice/Projects/AppA/src/main.ts'), '/Users/alice/Projects/AppA');
  assert.equal(inferProjectRootFromPath('/Users/alice/Projects/AppB/src/main.ts'), '/Users/alice/Projects/AppB');
  assert.equal(inferProjectRootFromPath('/Users/alice/Projects/AppA/README.md'), '/Users/alice/Projects/AppA');
  assert.equal(inferProjectRootFromPath('/Users/alice/Projects/docs/index.md'), '/Users/alice/Projects/docs');
  assert.equal(inferProjectRootFromPath('/Users/alice/code/AppB/main.go'), '/Users/alice/code/AppB');
  assert.equal(inferProjectRootFromPath('/Users/alice/qy/AppC/src/a.ts'), '/Users/alice/qy/AppC');
  assert.equal(inferProjectRootFromPath('/Users/alice/my-app/src/index.ts'), '/Users/alice/my-app');
  assert.equal(inferProjectRootFromPath('/Users/alice/my-app/README.md'), '/Users/alice/my-app');
  assert.equal(inferProjectRootFromPath('/home/bob/work/service-a/cmd/main.go'), '/home/bob/work/service-a');
  assert.equal(inferProjectRootFromPath('/Users/alice/.zshrc'), '');
  assert.equal(inferProjectRootFromPath('D:\\_work\\QiYouBooster\\src\\a.cpp'), 'D:\\_work\\QiYouBooster');
});
