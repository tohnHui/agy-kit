import assert from 'node:assert/strict';
import test from 'node:test';
import { buildGitCachePath, parseGitPorcelainV2, shortenDirectoryPath } from '../src/git.mjs';

test('parseGitPorcelainV2 extracts branch, short commit, sync counts, and file states', () => {
  const sample = [
    '# branch.oid 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b',
    '# branch.head feature/hud-v2',
    '# branch.upstream origin/feature/hud-v2',
    '# branch.ab +3 -1',
    '1 M. N... 100644 100644 100644 aaa bbb src/a.mjs',
    '1 .M N... 100644 100644 100644 aaa bbb src/b.mjs',
    '1 MM N... 100644 100644 100644 aaa bbb src/c.mjs',
    '? notes.txt',
  ].join('\n');

  const parsed = parseGitPorcelainV2(sample);
  assert.deepEqual(parsed, {
    isRepo: true,
    branch: 'feature/hud-v2',
    commit: '9f86d08',
    ahead: 3,
    behind: 1,
    staged: 2,
    modified: 2,
    untracked: 1,
  });
});

test('parseGitPorcelainV2 handles detached HEAD and initial repo', () => {
  const detached = parseGitPorcelainV2('# branch.oid abcdef123456\n# branch.head (detached)\n');
  assert.equal(detached.branch, 'detached');
  assert.equal(detached.commit, 'abcdef1');

  const initial = parseGitPorcelainV2('# branch.oid (initial)\n# branch.head main\n');
  assert.equal(initial.branch, 'main');
  assert.equal(initial.commit, 'init');
});

test('buildGitCachePath normalizes case only on win32', () => {
  assert.equal(
    buildGitCachePath('D:\\Work\\App', 'win32'),
    buildGitCachePath('d:\\work\\app', 'win32'),
  );
  assert.notEqual(
    buildGitCachePath('/Work/App', 'linux'),
    buildGitCachePath('/work/app', 'linux'),
  );
});

test('shortenDirectoryPath keeps root and tail segments when exceeding limit', () => {
  const shortened = shortenDirectoryPath('D:\\projects\\company\\desktop\\qiyou-client', 26);
  assert.ok(shortened.includes('qiyou-client'));
  assert.ok(shortened.length <= 26);
});
