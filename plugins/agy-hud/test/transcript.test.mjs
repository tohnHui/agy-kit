import assert from 'node:assert/strict';
import test from 'node:test';
import { parseTranscriptSummary } from '../src/transcript.mjs';

test('parseTranscriptSummary extracts duration, latest tool, subagents, and step progress', () => {
  const firstLine = JSON.stringify({
    step_index: 0,
    type: 'USER_INPUT',
    created_at: '2026-11-30T02:00:00Z',
  });

  const tailText = [
    JSON.stringify({
      step_index: 5,
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'research' } }],
    }),
    JSON.stringify({
      step_index: 8,
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        {
          name: 'update_steps',
          args: {
            steps: [
              { title: '搭建骨架', status: 'done' },
              { title: '编写单测', status: 'in_progress' },
              { title: '发布文档', status: 'pending' },
            ],
          },
        },
        { name: 'edit_file', args: { Path: 'src/render.mjs' } },
      ],
    }),
  ].join('\n');

  const nowMs = Date.parse('2026-11-30T02:35:00Z');
  const summary = parseTranscriptSummary(firstLine, tailText, nowMs);

  assert.equal(summary.durationSeconds, 2100);
  assert.equal(summary.lastToolName, 'edit_file');
  assert.equal(summary.recentToolCount, 3);
  assert.equal(summary.subagentCount, 1);
  assert.deepEqual(summary.steps, {
    done: 1,
    total: 3,
    activeTitle: '编写单测',
  });
});

test('parseTranscriptSummary handles malformed lines safely', () => {
  const summary = parseTranscriptSummary('not-json', 'broken\n{"tool_calls":[]}', Date.now());
  assert.equal(summary.durationSeconds, null);
  assert.equal(summary.lastToolName, '');
  assert.equal(summary.steps, null);
});
