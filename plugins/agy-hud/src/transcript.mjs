import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HEAD_READ_BYTES = 2048;
const TAIL_READ_BYTES = 65536;

function buildTranscriptCachePath(transcriptPath) {
  const hash = crypto.createHash('md5').update(transcriptPath).digest('hex').slice(0, 12);
  return path.join(os.tmpdir(), `agy-hud-transcript-${hash}.json`);
}

function readTranscriptSlice(fd, startOffset, length) {
  const buffer = Buffer.alloc(length);
  const bytesRead = fs.readSync(fd, buffer, 0, length, startOffset);
  return buffer.subarray(0, bytesRead).toString('utf8');
}

function parseJsonLineSafely(line) {
  const trimmed = String(line ?? '').trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function parseStepListFromToolCall(toolCall) {
  if (!toolCall || toolCall.name !== 'update_steps') return null;
  const rawSteps = toolCall.args?.steps;
  if (!rawSteps) return null;

  let steps = rawSteps;
  if (typeof rawSteps === 'string') {
    try {
      steps = JSON.parse(rawSteps);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(steps) || steps.length === 0) return null;

  let doneCount = 0;
  let activeTitle = '';
  for (const step of steps) {
    if (step?.status === 'done') doneCount += 1;
    if (!activeTitle && step?.status === 'in_progress' && typeof step.title === 'string') {
      activeTitle = step.title.trim();
    }
  }

  return {
    done: doneCount,
    total: steps.length,
    activeTitle,
  };
}

export function parseTranscriptSummary(firstLineText, tailText, nowMs = Date.now()) {
  let startedAtMs = null;
  const firstEntry = parseJsonLineSafely(String(firstLineText ?? '').split(/\r?\n/)[0]);
  if (firstEntry?.created_at) {
    const parsedTime = Date.parse(firstEntry.created_at);
    if (Number.isFinite(parsedTime)) startedAtMs = parsedTime;
  }

  let lastToolName = '';
  let recentToolCount = 0;
  let subagentCount = 0;
  let latestSteps = null;

  const tailLines = String(tailText ?? '').split(/\r?\n/);
  for (const line of tailLines) {
    const entry = parseJsonLineSafely(line);
    if (!entry) continue;

    if (startedAtMs === null && entry.created_at) {
      const parsedTime = Date.parse(entry.created_at);
      if (Number.isFinite(parsedTime)) startedAtMs = parsedTime;
    }

    if (Array.isArray(entry.tool_calls)) {
      for (const call of entry.tool_calls) {
        if (!call?.name) continue;
        recentToolCount += 1;
        lastToolName = call.name;
        if (call.name === 'invoke_subagent') {
          subagentCount += 1;
        }
        const parsedSteps = parseStepListFromToolCall(call);
        if (parsedSteps) {
          latestSteps = parsedSteps;
        }
      }
    }
  }

  const durationSeconds = startedAtMs !== null && nowMs >= startedAtMs
    ? Math.floor((nowMs - startedAtMs) / 1000)
    : null;

  return {
    startedAtMs,
    durationSeconds,
    lastToolName,
    recentToolCount,
    subagentCount,
    steps: latestSteps,
  };
}

export function inspectTranscriptActivity(transcriptPath, nowMs = Date.now()) {
  if (!transcriptPath || typeof transcriptPath !== 'string') return null;

  let stat;
  try {
    stat = fs.statSync(transcriptPath);
    if (!stat.isFile() || stat.size === 0) return null;
  } catch {
    return null;
  }

  const cacheFile = buildTranscriptCachePath(transcriptPath);
  try {
    const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs && cached.summary) {
      const summary = { ...cached.summary };
      if (typeof summary.startedAtMs === 'number' && nowMs >= summary.startedAtMs) {
        summary.durationSeconds = Math.floor((nowMs - summary.startedAtMs) / 1000);
      }
      return summary;
    }
  } catch {
    // cache miss
  }

  let fd;
  try {
    fd = fs.openSync(transcriptPath, 'r');
    const headLen = Math.min(HEAD_READ_BYTES, stat.size);
    const headText = readTranscriptSlice(fd, 0, headLen);

    let tailText = headText;
    if (stat.size > headLen) {
      const tailLen = Math.min(TAIL_READ_BYTES, stat.size);
      const tailOffset = Math.max(0, stat.size - tailLen);
      const rawTail = readTranscriptSlice(fd, tailOffset, tailLen);
      // Drop partial first line when reading from middle of file
      const firstNewline = tailOffset > 0 ? rawTail.indexOf('\n') : -1;
      tailText = firstNewline >= 0 ? rawTail.slice(firstNewline + 1) : rawTail;
    }

    const summary = parseTranscriptSummary(headText, tailText, nowMs);
    try {
      fs.writeFileSync(
        cacheFile,
        JSON.stringify({ size: stat.size, mtimeMs: stat.mtimeMs, summary }),
        'utf8',
      );
    } catch {
      // ignore cache write failure
    }
    return summary;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
  }
}
