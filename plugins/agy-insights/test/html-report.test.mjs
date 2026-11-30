import assert from 'node:assert/strict';
import test from 'node:test';
import { escapeHtmlText, renderHtmlReport } from '../src/html-report.mjs';
import { renderMarkdownReport } from '../src/markdown-report.mjs';

test('escapeHtmlText prevents HTML/XSS injection', () => {
  assert.equal(escapeHtmlText('<script>alert("x")</script>'), '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;');
});

test('renderHtmlReport outputs self-contained HTML with practical/full tabs, theme toggle, and escaped content', () => {
  const html = renderHtmlReport({
    generatedAt: '2026-11-30T01:30:00Z',
    reportProfile: 'practical',
    lang: 'zh-CN',
    scope: { note: 'Last 30 days' },
    summary: {
      sessionsAnalyzed: 12,
      totalDurationHours: 6.5,
      totalUserMessages: 88,
      avgAutonomySteps: 4.2,
      cacheHitRatePct: 86,
    },
    breakdowns: {
      projects: [{ name: 'D:\\_work\\App<1>', count: 10 }],
      tools: [{ name: 'read_file', count: 55 }],
      models: [{ name: 'gemini-4-neon-high', count: 40 }],
      languages: [{ name: 'QML', count: 22 }],
      toolErrorCategories: [{ name: 'Command Failed', count: 3 }],
    },
    dailyTimeline: [{ date: '2026-11-30', sessions: 3, messages: 20, toolCalls: 40 }],
    hourlyActivity: Array.from({ length: 24 }, (_, hour) => ({ hour, count: hour === 10 ? 5 : 0 })),
    highFrictionSessions: [],
    llmInsights: null,
  });

  assert.match(html, /<!doctype html>/i);
  assert.match(html, /Antigravity 使用洞察报告/);
  assert.match(html, /panel-practical/);
  assert.match(html, /panel-full/);
  assert.match(html, /theme-toggle-btn/);
  assert.match(html, /D:\\_work\\App&lt;1&gt;/);
  assert.doesNotMatch(html, /https?:\/\/cdn\./i);
});

test('renderMarkdownReport outputs Mermaid chart, Alerts, and AGENTS.md suggestions', () => {
  const md = renderMarkdownReport(
    {
      generatedAt: '2026-11-30T02:30:00Z',
      lang: 'zh-CN',
      scope: { note: 'Last 30 days' },
      summary: {
        sessionsAnalyzed: 10,
        totalDurationHours: 4.2,
        totalUserMessages: 60,
        avgAutonomySteps: 3.5,
        cacheHitRatePct: 88,
      },
      breakdowns: {
        projects: [{ name: 'D:\\TH\\agy-kit', count: 6 }],
        tools: [{ name: 'read_file', count: 40 }],
      },
      dailyTimeline: [
        { date: '2026-11-29', sessions: 4 },
        { date: '2026-11-30', sessions: 6 },
      ],
      llmInsights: {
        facetMetrics: {
          facetsAnalyzed: 10,
          avgPromptContextScore: 4.1,
          promptScoreDistribution: { '5': 4, '4': 4, '3': 2, '2': 0, '1': 0 },
          boundaryRatePct: 60,
          correctionRatePct: 30,
          sessionsWithBoundaries: 6,
          sessionsWithCorrections: 3,
          goalCategories: [{ name: 'bug_fix', count: 5 }],
          outcomes: [{ name: 'fully_achieved', count: 8 }],
        },
        atAGlance: {
          whats_working: '范围清晰',
          whats_hindering: '偶发文件锁',
          quick_wins: '构建前关进程',
          next_horizon: '沉淀 Qt Skill',
        },
        sections: {
          usage_style: {
            signature_pattern: '先查根因、再限定边界、最后实机验收',
            summary_paragraphs: ['你倾向先核对证据再授权改代码。'],
          },
          project_areas: [{ name: 'agy-kit', session_count: 6, summary: '插件开发' }],
          what_works: [{ title: '先单测后发版', detail: '提前拦 Bug', examples: ['单测拦截了 maxWidth 边界'], evidence_session_ids: ['12345678-abcd'] }],
          friction_patterns: [{ title: '进程锁', root_cause: '应用未退出', mitigation: '先关进程', examples: ['LNK1104 锁住 exe'], evidence_session_ids: ['12345678-abcd'] }],
          agents_md_suggestions: [{ title: '关闭占用', target_path: 'D:\\_work\\App\\AGENTS.md', rule_markdown: '- 构建前结束占用进程', why: '避免链接失败' }],
          agy_features_to_try: [{ feature: 'hooks.json', why: '构建前自动检测', example_usage: 'PreToolUse run_command' }],
          next_workflows: [{ title: '自动构建守卫', description: '先检锁再编', copyable_prompt: '构建前先检查占用进程' }],
          skill_ideas: [{ name: 'safe-build', trigger: '构建前', benefit: '减少失败' }],
          fun_ending: { headline: '应用开着就编不出新版本', detail: '反复和进程锁斗智斗勇。' },
        },
      },
    },
    { htmlPath: 'C:\\tmp\\report.html', jsonPath: 'C:\\tmp\\report.json' },
  );

  assert.match(md, /```mermaid\nxychart-beta/);
  assert.match(md, /## AI 使用质量量化分析/);
  assert.match(md, /## 你是怎么用 Antigravity 的/);
  assert.match(md, /## 轻松一刻（Fun Ending）/);
  assert.match(md, /应用开着就编不出新版本/);
  assert.match(md, /D:\\_work\\App\\AGENTS\.md/);
  assert.match(md, /值得尝试的 agy 原生能力/);
  assert.match(md, /构建前先检查占用进程/);
  assert.match(md, /> \[!TIP\]/);
  assert.match(md, /> \[!IMPORTANT\]/);
  assert.match(md, /构建前结束占用进程/);
  assert.match(md, /report\.html/);
});

test('renderHtmlReport and renderMarkdownReport show AI failure banner instead of --no-llm when all batches fail', () => {
  const failedReport = {
    generatedAt: '2026-11-30T04:00:00Z',
    reportProfile: 'practical',
    lang: 'zh-CN',
    scope: { note: 'Last 30 days' },
    summary: { sessionsAnalyzed: 3 },
    breakdowns: { projects: [], tools: [], models: [], languages: [], toolErrorCategories: [] },
    dailyTimeline: [],
    hourlyActivity: Array.from({ length: 24 }, (_, hour) => ({ hour, count: 0 })),
    highFrictionSessions: [],
    llmInsights: {
      provider: 'agy-cli',
      sections: null,
      atAGlance: null,
      extractionErrors: [{ sessionId: 's1', error: 'spawn /nonexistent/agy ENOENT' }],
    },
  };

  const html = renderHtmlReport(failedReport);
  assert.match(html, /AI 深度分析失败/);
  assert.match(html, /spawn \/nonexistent\/agy ENOENT/);
  assert.doesNotMatch(html, /当前为离线统计模式（--no-llm）/);

  const md = renderMarkdownReport(failedReport);
  assert.match(md, /> \[!WARNING\]/);
  assert.match(md, /AI 深度分析失败/);
  assert.match(md, /spawn \/nonexistent\/agy ENOENT/);
  assert.doesNotMatch(md, /当前为离线统计模式（`--no-llm`）/);
});
