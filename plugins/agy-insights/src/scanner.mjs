import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseTranscriptJsonl } from './parser.mjs';

const META_CACHE_SCHEMA_VERSION = 4;

export function getDefaultBrainRoots() {
  const home = os.homedir();
  return [
    { surface: 'antigravity', dir: path.join(home, '.gemini', 'antigravity', 'brain') },
    { surface: 'antigravity-cli', dir: path.join(home, '.gemini', 'antigravity-cli', 'brain') },
  ];
}

export function getDefaultCacheRoot() {
  if (process.env.AGY_INSIGHTS_CACHE_DIR && process.env.AGY_INSIGHTS_CACHE_DIR.trim()) {
    return path.resolve(process.env.AGY_INSIGHTS_CACHE_DIR.trim());
  }
  return path.join(os.homedir(), '.gemini', 'antigravity-cli', 'insights-cache');
}

function buildMetaCachePath(cacheRoot, sessionId, transcriptPath) {
  const hash = crypto.createHash('md5').update(`${sessionId}:${transcriptPath}`).digest('hex').slice(0, 10);
  return path.join(cacheRoot, 'session-meta', `${sessionId}-${hash}.json`);
}

function readCachedSessionMeta(cacheFile, size, mtimeMs) {
  try {
    const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    if (
      parsed &&
      parsed.schemaVersion === META_CACHE_SCHEMA_VERSION &&
      parsed.size === size &&
      parsed.mtimeMs === mtimeMs &&
      parsed.meta &&
      typeof parsed.meta.sessionId === 'string'
    ) {
      return parsed.meta;
    }
  } catch {
    // cache miss
  }
  return null;
}

function writeCachedSessionMeta(cacheFile, size, mtimeMs, meta) {
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    fs.writeFileSync(
      cacheFile,
      JSON.stringify({ schemaVersion: META_CACHE_SCHEMA_VERSION, size, mtimeMs, meta }),
      'utf8',
    );
  } catch {
    // ignore cache write failure
  }
}

export function discoverTranscriptFiles(brainRoots = getDefaultBrainRoots()) {
  const bySessionId = new Map();
  const warnings = [];

  for (const root of brainRoots) {
    if (!root?.dir || !fs.existsSync(root.dir)) continue;

    let entries;
    try {
      entries = fs.readdirSync(root.dir, { withFileTypes: true });
    } catch (err) {
      warnings.push(`Cannot read ${root.dir}: ${err?.message || err}`);
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const sessionId = entry.name;
      const transcriptPath = path.join(root.dir, sessionId, '.system_generated', 'logs', 'transcript.jsonl');
      let stat;
      try {
        stat = fs.statSync(transcriptPath);
        if (!stat.isFile() || stat.size === 0) continue;
      } catch {
        continue;
      }

      const existing = bySessionId.get(sessionId);
      // Keep the freshest/largest copy if a session appears in both roots
      if (!existing || stat.mtimeMs > existing.mtimeMs || (stat.mtimeMs === existing.mtimeMs && stat.size > existing.size)) {
        bySessionId.set(sessionId, {
          sessionId,
          sourceSurface: root.surface,
          transcriptPath,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
        });
      }
    }
  }

  const discovered = [...bySessionId.values()].sort((a, b) => b.mtimeMs - a.mtimeMs);
  return { discovered, warnings };
}

export function scanLocalSessions(options = {}) {
  const brainRoots = options.brainRoots || getDefaultBrainRoots();
  const cacheRoot = options.cacheRoot || getDefaultCacheRoot();
  const days = options.days === 'all' ? null : Number(options.days ?? 30);
  const nowMs = Number(options.nowMs) || Date.now();
  const includeReportSelf = Boolean(options.includeReportSelf);
  const maxSessions = Number(options.maxSessions) || 200;

  const { discovered, warnings } = discoverTranscriptFiles(brainRoots);
  const cutoffMs = days && Number.isFinite(days) && days > 0 ? nowMs - days * 86400 * 1000 : null;

  const inDateWindow = cutoffMs !== null
    ? discovered.filter((item) => item.mtimeMs >= cutoffMs)
    : discovered;

  const allParsed = [];
  let cacheHits = 0;

  for (const item of inDateWindow) {
    const cacheFile = buildMetaCachePath(cacheRoot, item.sessionId, item.transcriptPath);
    let meta = options.disableCache ? null : readCachedSessionMeta(cacheFile, item.size, item.mtimeMs);
    if (meta) {
      cacheHits += 1;
    } else {
      try {
        const raw = fs.readFileSync(item.transcriptPath, 'utf8');
        meta = parseTranscriptJsonl(raw, item);
        if (!options.disableCache) {
          writeCachedSessionMeta(cacheFile, item.size, item.mtimeMs, meta);
        }
      } catch (err) {
        warnings.push(`Failed reading ${item.transcriptPath}: ${err?.message || err}`);
        continue;
      }
    }
    allParsed.push(meta);
  }

  let skippedShortCount = 0;
  let skippedReportSelfCount = 0;
  let subagentSessionCount = 0;
  const subagentSessions = [];
  const substantive = [];

  for (const session of allParsed) {
    if (session.isSubagentSession) {
      subagentSessionCount += 1;
      subagentSessions.push(session);
      continue;
    }
    if (!includeReportSelf && session.isReportSelf) {
      skippedReportSelfCount += 1;
      continue;
    }
    if (!session.isSubstantive) {
      skippedShortCount += 1;
      continue;
    }
    substantive.push(session);
  }

  const selected = substantive.slice(0, maxSessions);

  return {
    selected,
    subagentSessions,
    stats: {
      totalDiscovered: discovered.length,
      inDateWindow: inDateWindow.length,
      metaCacheHits: cacheHits,
      skippedShortCount,
      skippedReportSelfCount,
      subagentSessionCount,
      substantiveCount: substantive.length,
      selectedCount: selected.length,
      truncatedByLimit: Math.max(0, substantive.length - selected.length),
      days: days ?? 'all',
    },
    warnings,
  };
}
