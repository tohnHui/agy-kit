import assert from 'node:assert/strict';
import test from 'node:test';
import { measureDisplayWidth, stripAnsiCodes, truncateAnsiLine } from '../src/ansi.mjs';
import { renderStatusLines } from '../src/render.mjs';
import { computeCacheHitRate, computeContextUsedTokens } from '../src/widgets.mjs';

function buildSamplePayload(overrides = {}) {
  return {
    cwd: 'D:\\_work\\Study',
    conversation_title: 'Qt登录页重构',
    model: { id: 'Gemini 4 Neon (High)', display_name: 'Gemini 4 Neon (High)', effort: 'high' },
    workspace: { current_dir: 'D:\\_work\\Study', project_dir: 'D:\\_work\\Study' },
    context_window: {
      context_window_size: 1048576,
      used_percentage: 10,
      current_usage: { input_tokens: 2567, cache_read_input_tokens: 84231, cache_creation_input_tokens: 0 },
    },
    quota: {
      'gemini-5h': { remaining_fraction: 0.94, reset_in_seconds: 13600 },
      'gemini-weekly': { remaining_fraction: 0.98, reset_in_seconds: 597000 },
    },
    agent_state: 'idle',
    cycle_mode: 'auto',
    sandbox: { enabled: false },
    terminal_width: 116,
    ...overrides,
  };
}

test('standard preset renders two lines with used quota bars and title', () => {
  const output = renderStatusLines(
    buildSamplePayload(),
    { preset: 'standard', noColor: true },
    { inspectGit: () => ({ isRepo: true, branch: 'main', commit: 'a1b2c3d', ahead: 1, behind: 0, staged: 2, modified: 1, untracked: 0 }) },
  );

  const lines = output.trimEnd().split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[0], /\[Gemini 4 Neon \(High\)\]/);
  assert.match(lines[0], /CTX █░░░░░░░ 10% \(86\.8k\/1M\)/);
  assert.match(lines[0], /5h:░░░░░ 6%\(3h46m\)/);
  assert.match(lines[0], /wk:░░░░░ 2%\(6d21h\)/);
  assert.equal(lines[1], '# Qt登录页重构 | DIR D:\\_work\\Study | GIT main @a1b2c3d ↑1 +2 ~1');
});

test('remaining quota mode inverts quota percentage', () => {
  const output = renderStatusLines(
    buildSamplePayload(),
    { preset: 'standard', quotaMode: 'remaining', noColor: true },
    { inspectGit: () => ({ isRepo: false }) },
  );

  assert.match(output, /5h:█████ 94%/);
  assert.match(output, /wk:█████ 98%/);
});

test('full preset renders three lines including cache hit rate and transcript widgets', () => {
  const output = renderStatusLines(
    buildSamplePayload({ terminal_width: 130 }),
    { preset: 'full', noColor: true },
    {
      inspectGit: () => ({ isRepo: false }),
      inspectTranscript: () => ({
        durationSeconds: 1500,
        lastToolName: 'edit_file',
        recentToolCount: 8,
        subagentCount: 2,
        steps: { done: 2, total: 4, activeTitle: '补全单测' },
      }),
    },
  );

  const lines = output.trimEnd().split('\n');
  assert.equal(lines.length, 3);
  assert.match(lines[0], /CACHE 97%/);
  assert.match(lines[2], /TOOL edit_file sub:2 \| STEPS 2\/4 补全单测 \| TIME 25m/);
});

test('narrow terminal adapts without overflowing width', () => {
  const output = renderStatusLines(
    buildSamplePayload({ terminal_width: 72 }),
    { preset: 'standard', noColor: false },
    { inspectGit: () => ({ isRepo: true, branch: 'feat/long-branch-name', commit: '1234567', ahead: 0, behind: 0, staged: 0, modified: 0, untracked: 0 }) },
  );

  for (const line of output.trimEnd().split('\n')) {
    assert.ok(measureDisplayWidth(line) <= 72, `Line exceeded width 72: ${stripAnsiCodes(line)}`);
  }
});

test('width helpers handle CJK, ANSI codes, and truncation', () => {
  assert.equal(measureDisplayWidth('\x1b[32m测试ABC\x1b[0m'), 7);
  const truncated = truncateAnsiLine('\x1b[33m一二三四五六七八\x1b[0m', 10, false);
  assert.ok(measureDisplayWidth(truncated) <= 10);
  assert.ok(truncated.endsWith('…\x1b[0m'));
});

test('context token and cache hit rate helpers compute accurately', () => {
  const cw = {
    context_window_size: 1000000,
    used_percentage: 10,
    current_usage: { input_tokens: 1000, cache_read_input_tokens: 9000, cache_creation_input_tokens: 0 },
  };
  assert.equal(computeContextUsedTokens(cw), 10000);
  assert.equal(computeCacheHitRate(cw), 90);
});
