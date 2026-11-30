import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function shortenDirectoryPath(dirPath, maxLength) {
  if (!dirPath) return '(no cwd)';
  if (dirPath.length <= maxLength) return dirPath;

  const parsed = path.parse(dirPath);
  const relative = dirPath.slice(parsed.root.length);
  const segments = relative.split(/[\\/]+/).filter(Boolean);
  if (segments.length <= 2) return dirPath;

  const tail = segments.slice(-2).join(path.sep);
  const compact = `${parsed.root}...${path.sep}${tail}`;
  if (compact.length <= maxLength) return compact;
  return `...${path.sep}${segments[segments.length - 1]}`;
}

export function buildGitCachePath(targetDir, platform = process.platform) {
  const normalized = platform === 'win32' ? targetDir.toLowerCase() : targetDir;
  const hash = crypto.createHash('md5').update(normalized).digest('hex').slice(0, 12);
  return path.join(os.tmpdir(), `agy-hud-git-${hash}.json`);
}

function readGitCacheEntry(cacheFile, ttlMs) {
  try {
    const stat = fs.statSync(cacheFile);
    if (Date.now() - stat.mtimeMs > ttlMs) return null;
    return JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  } catch {
    return null;
  }
}

function writeGitCacheEntry(cacheFile, entry) {
  try {
    fs.writeFileSync(cacheFile, JSON.stringify(entry), 'utf8');
  } catch {
    // ignore cache write failure
  }
}

export function findGitEntryPath(startDir) {
  let current = path.resolve(startDir);
  while (true) {
    const candidate = path.join(current, '.git');
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

export function readBranchFallbackFromHead(gitEntryPath) {
  try {
    let headPath = path.join(gitEntryPath, 'HEAD');
    if (fs.statSync(gitEntryPath).isFile()) {
      const pointer = fs.readFileSync(gitEntryPath, 'utf8').trim();
      const match = pointer.match(/^gitdir:\s*(.+)$/i);
      if (match) {
        const resolvedGitDir = path.resolve(path.dirname(gitEntryPath), match[1].trim());
        headPath = path.join(resolvedGitDir, 'HEAD');
      }
    }
    const content = fs.readFileSync(headPath, 'utf8').trim();
    if (content.startsWith('ref:')) {
      return { branch: content.replace(/^ref:\s*refs\/heads\//, ''), commit: '' };
    }
    return { branch: 'detached', commit: content.slice(0, 7) };
  } catch {
    return null;
  }
}

export function parseGitPorcelainV2(output) {
  let branch = '';
  let commit = '';
  let ahead = 0;
  let behind = 0;
  let staged = 0;
  let modified = 0;
  let untracked = 0;

  for (const line of String(output ?? '').split(/\r?\n/)) {
    if (!line) continue;
    if (line.startsWith('# branch.oid ')) {
      const oid = line.slice('# branch.oid '.length).trim();
      commit = oid === '(initial)' ? 'init' : oid.slice(0, 7);
    } else if (line.startsWith('# branch.head ')) {
      branch = line.slice('# branch.head '.length).trim();
    } else if (line.startsWith('# branch.ab ')) {
      const match = line.match(/\+(\d+)\s+-(\d+)/);
      if (match) {
        ahead = Number(match[1]) || 0;
        behind = Number(match[2]) || 0;
      }
    } else if (line.startsWith('1 ') || line.startsWith('2 ') || line.startsWith('u ')) {
      const xy = line.slice(2, 4);
      if (xy[0] && xy[0] !== '.') staged += 1;
      if (xy[1] && xy[1] !== '.') modified += 1;
    } else if (line.startsWith('? ')) {
      untracked += 1;
    }
  }

  return {
    isRepo: true,
    branch: branch === '(detached)' ? 'detached' : branch || 'HEAD',
    commit,
    ahead,
    behind,
    staged,
    modified,
    untracked,
  };
}

export function inspectGitRepository(targetDir, options = {}) {
  if (!targetDir) return { isRepo: false };
  const ttlMs = Number(options.gitCacheTtlMs) || 3000;
  const timeoutMs = Number(options.gitExecTimeoutMs) || 1200;

  const cacheFile = buildGitCachePath(targetDir);
  if (ttlMs > 0) {
    const cached = readGitCacheEntry(cacheFile, ttlMs);
    if (cached) return cached;
  }

  const gitEntry = findGitEntryPath(targetDir);
  if (!gitEntry) {
    const emptyInfo = { isRepo: false };
    writeGitCacheEntry(cacheFile, emptyInfo);
    return emptyInfo;
  }

  try {
    const stdout = execFileSync('git', ['status', '--porcelain=v2', '--branch'], {
      cwd: targetDir,
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const info = parseGitPorcelainV2(stdout);
    writeGitCacheEntry(cacheFile, info);
    return info;
  } catch {
    const fallback = readBranchFallbackFromHead(gitEntry);
    const info = fallback
      ? {
          isRepo: true,
          branch: fallback.branch,
          commit: fallback.commit,
          ahead: 0,
          behind: 0,
          staged: 0,
          modified: 0,
          untracked: 0,
          fallback: true,
        }
      : { isRepo: false };
    writeGitCacheEntry(cacheFile, info);
    return info;
  }
}
