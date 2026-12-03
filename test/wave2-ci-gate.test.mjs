import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeAnchor } from '../packages/core/dist/index.js';
import {
  computeCommitDiff,
  MAX_DIFF_TEXT_BYTES,
  resolveCommit,
  runCheck,
  safeRemoveTempDir,
} from '../packages/git/dist/index.js';
import { fixtureGitEnv } from './support/git-env.mjs';

function mkTmp(t, prefix = 'nv-s2-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => safeRemoveTempDir(dir));
  return dir;
}

function runGit(cwd, args, extraEnv = {}, input) {
  return execFileSync('git', args, {
    cwd,
    env: {
      ...fixtureGitEnv(),
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 't@example.test',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 't@example.test',
      ...extraEnv,
    },
    input,
    encoding: 'utf8',
    windowsHide: true,
  });
}

function initRepo(t) {
  const dir = mkTmp(t, 'nv-s2-repo-');
  runGit(dir, ['init', '-b', 'main']);
  runGit(dir, ['config', 'user.name', 'Test']);
  runGit(dir, ['config', 'user.email', 't@example.test']);
  runGit(dir, ['config', 'core.autocrlf', 'false']);
  return dir;
}

test('Stage 2 N134 / R131 / R364: diff-tree --text ignores .gitattributes -diff/binary and isolated GIT_INDEX_FILE ignores CRLF worktree', t => {
  const dir = initRepo(t);
  writeFileSync(join(dir, '.gitattributes'), 'code.txt -diff\n');
  writeFileSync(join(dir, 'code.txt'), 'line1\nline2\nline3\n');
  runGit(dir, ['add', '.gitattributes', 'code.txt']);
  runGit(dir, ['commit', '-m', 'base']);
  const base = resolveCommit(dir, 'HEAD');

  writeFileSync(join(dir, 'code.txt'), 'line1\nline2-changed\nline3\n');
  runGit(dir, ['add', 'code.txt']);
  runGit(dir, ['commit', '-m', 'edit']);
  const head = resolveCommit(dir, 'HEAD');

  // Dirty worktree with CRLF + core.autocrlf=true must NEVER corrupt commit-to-commit diff-tree hunks (R364 / N134)!
  runGit(dir, ['config', 'core.autocrlf', 'true']);
  writeFileSync(join(dir, 'code.txt'), 'line1\r\nline2-changed\r\nline3\r\n');

  const diff = computeCommitDiff(dir, 'app', base, head);
  const entry = diff.files.find(f => f.after?.path === 'code.txt');
  assert.ok(entry, 'code.txt must appear in diff');
  assert.equal(entry.hunks.length, 1, 'R131 / R364: must have exactly 1 hunk (line 2), not 0 (-diff) or whole-file (CRLF worktree)');
  assert.deepEqual(entry.hunks[0].afterRange, [2, 2]);
});

test('Stage 2 N026 / R135: non-UTF-8 Git path fails CI check with git.unrepresentable-path and unexplained entry', t => {
  const dir = initRepo(t);
  writeFileSync(join(dir, 'ok.txt'), 'hello\n');
  runGit(dir, ['add', 'ok.txt']);
  runGit(dir, ['commit', '-m', 'base']);
  const base = resolveCommit(dir, 'HEAD');

  // Commit the guide in the head tree alongside the non-UTF-8 path so CI evaluates full coverage!
  const emptyGuide = [
    'schemaVersion: 1',
    'id: g-nonutf8',
    'changeId: pr-nonutf8',
    'title: Non UTF8 Check',
    'repo: app',
    'purpose: Test',
    'comparison:',
    `  base: ${base}`,
    'entry: s1',
    'steps:',
    '  - id: s1',
    '    title: Step 1',
    '    body: No code',
    '',
  ].join('\n');
  const guideBlob = runGit(dir, ['hash-object', '-w', '--stdin'], {}, emptyGuide).trim();
  const reviewsTree = runGit(dir, ['mktree'], {}, `100644 blob ${guideBlob}\tg-nonutf8.newview.yaml\n`).trim();
  const newviewTree = runGit(dir, ['mktree'], {}, `040000 tree ${reviewsTree}\treviews\n`).trim();

  // Create a tree containing a raw non-UTF-8 filename (0xff) directly via git mktree (works on Windows too!)
  const okBlob = runGit(dir, ['rev-parse', 'HEAD:ok.txt']).trim();
  const badBlob = runGit(dir, ['hash-object', '-w', '--stdin'], {}, 'secret line\n').trim();
  const mktreeInput = Buffer.concat([
    Buffer.from(`040000 tree ${newviewTree}\t.newview\0`, 'utf8'),
    Buffer.from(`100644 blob ${okBlob}\tok.txt\0`, 'utf8'),
    Buffer.from(`100644 blob ${badBlob}\t`, 'utf8'),
    Buffer.from([0x62, 0x61, 0x64, 0xff, 0x2e, 0x74, 0x78, 0x74, 0x00]),
  ]);
  const badTree = execFileSync('git', ['mktree', '-z'], {
    cwd: dir,
    env: fixtureGitEnv(),
    input: mktreeInput,
    encoding: 'utf8',
    windowsHide: true,
  }).trim();
  const head = runGit(dir, ['commit-tree', badTree, '-p', base, '-m', 'add non-utf8 + guide']).trim();
  runGit(dir, ['update-ref', 'refs/heads/main', head]);

  const res = runCheck({
    cwd: dir,
    env: 'ci',
    baseRef: base,
    headRef: head,
    policyRef: base,
    repoAlias: 'app',
  });
  assert.notEqual(res.status, 'ok', 'N026 / R135: CI must NOT pass ok with non-UTF-8 path');
  assert.equal(res.exitCode, 1);
  assert.ok(res.diagnostics.some(d => d.code === 'git.unrepresentable-path' && d.severity === 'error'));
  assert.ok(res.data?.unexplained.some(u => u.event === 'non-utf8'));
});

test('Stage 2 N158 / R130 / D05: text diff > 12 MiB degrades to explainable content file event (blocks CI if unexplained, passes if explained)', t => {
  const dir = initRepo(t);
  const bigLine = 'x'.repeat(100) + '\n';
  const count = Math.ceil((MAX_DIFF_TEXT_BYTES + 4096) / bigLine.length);
  const bigContentA = bigLine.repeat(count);
  const bigContentB = 'y'.repeat(100) + '\n' + bigContentA.slice(101);

  const blobA = runGit(dir, ['hash-object', '-w', '--stdin'], {}, bigContentA).trim();
  const blobB = runGit(dir, ['hash-object', '-w', '--stdin'], {}, bigContentB).trim();
  const treeA = runGit(dir, ['mktree'], {}, `100644 blob ${blobA}\thuge.txt\n`).trim();
  const base = runGit(dir, ['commit-tree', treeA, '-m', 'base huge']).trim();

  const commitWithGuide = (guideYaml, msg) => {
    const gBlob = runGit(dir, ['hash-object', '-w', '--stdin'], {}, guideYaml).trim();
    const revTree = runGit(dir, ['mktree'], {}, `100644 blob ${gBlob}\tg-huge.newview.yaml\n`).trim();
    const nvTree = runGit(dir, ['mktree'], {}, `040000 tree ${revTree}\treviews\n`).trim();
    const rootTree = runGit(dir, ['mktree'], {}, `040000 tree ${nvTree}\t.newview\n100644 blob ${blobB}\thuge.txt\n`).trim();
    return runGit(dir, ['commit-tree', rootTree, '-p', base, '-m', msg]).trim();
  };

  // 1. Unexplained huge diff MUST fail CI (NEVER fail open!)
  const unexplainedGuide = [
    'schemaVersion: 1',
    'id: g-huge',
    'changeId: pr-huge',
    'title: Huge Diff',
    'repo: app',
    'purpose: Test D05',
    'comparison:',
    `  base: ${base}`,
    'entry: s1',
    'steps:',
    '  - id: s1',
    '    title: Step 1',
    '    body: Missing ref',
    '',
  ].join('\n');
  const headFail = commitWithGuide(unexplainedGuide, 'unexplained huge');

  const resFail = runCheck({
    cwd: dir,
    env: 'ci',
    baseRef: base,
    headRef: headFail,
    policyRef: base,
    repoAlias: 'app',
  });
  assert.equal(resFail.status, 'failed', 'D05 / N158: unexplained >12 MiB text diff must fail CI');
  assert.ok(resFail.data?.unexplained.some(u => u.path === 'huge.txt' && u.event === 'content'));

  // 2. Explained via a `kind: file, change: content` ref MUST pass CI!
  const explainedGuide = [
    'schemaVersion: 1',
    'id: g-huge',
    'changeId: pr-huge',
    'title: Huge Diff',
    'repo: app',
    'purpose: Test D05 explained',
    'comparison:',
    `  base: ${base}`,
    'entry: s1',
    'refs:',
    '  r-huge:',
    '    kind: file',
    '    change: content',
    '    before:',
    '      path: huge.txt',
    '      mode: "100644"',
    `      object: ${blobA}`,
    '    after:',
    '      path: huge.txt',
    '      mode: "100644"',
    `      object: ${blobB}`,
    'steps:',
    '  - id: s1',
    '    title: Explain huge file',
    '    body: Updated generated huge data file.',
    '    refs: [r-huge]',
    '',
  ].join('\n');
  const headPass = commitWithGuide(explainedGuide, 'explained huge');

  const resPass = runCheck({
    cwd: dir,
    env: 'ci',
    baseRef: base,
    headRef: headPass,
    policyRef: base,
    repoAlias: 'app',
  });
  assert.equal(resPass.status, 'ok', `D05: file ref for >12 MiB diff must pass CI, got: ${JSON.stringify(resPass.diagnostics)}`);
  assert.equal(resPass.data?.unexplained.length, 0);
});
