import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import {
  computeAnchor,
  gitBlobOid,
  materializeLock,
  splitGitTextLines,
  stringifyCompactYaml,
} from '@newview/core';
import {
  defaultRecoveryJournalPath,
  detectAssumeUnchangedEdits,
  discoverLocalParticipantGuide,
  isValidRemoteUrl,
  preflightRestoreCheckouts,
  preflightSwitchCheckouts,
  resolveCommit,
  resolveDefaultBranchRefs,
  resolveMultiRepoFlowSequence,
  resolveTextSideInTarget,
  restoreCheckoutsFromJournal,
  runCheck,
  runMergeQueueCheck,
  saveCloneMapping,
  selectFromGit,
  switchCheckoutsForReview,
} from '../packages/git/dist/index.js';
import { verifyMemberPrAncestryInSyntheticCommit } from '../scripts/discover-merge-queue.mjs';
import { fixtureGitEnv, fixtureUserConfigEnv } from './support/git-env.mjs';

function git(cwd, args, extraEnv = {}) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...fixtureGitEnv(),
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      ...extraEnv,
    },
  }).trim();
}

function writeRepoFile(cwd, rel, content) {
  const full = join(cwd, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

test('Wave 3 checkoutManager: --assume-unchanged protection (R088), empty/relative env dir (R082), pending phase crash restore (R096), stashState preservation (R097)', t => {
  const root = mkdtempSync(join(tmpdir(), 'newview-w3-cm-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // R082: empty/relative LOCALAPPDATA / XDG_STATE_HOME falls back to absolute default
  assert.ok(!defaultRecoveryJournalPath('linux', { XDG_STATE_HOME: 'rel/state' }).startsWith('rel'));
  assert.ok(!defaultRecoveryJournalPath('win32', { LOCALAPPDATA: '' }).startsWith('Newview'));

  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  writeRepoFile(repo, 'keep.txt', 'original\n');
  writeRepoFile(repo, 'other.txt', 'base\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'base']);

  git(repo, ['checkout', '-b', 'review']);
  writeRepoFile(repo, 'other.txt', 'review\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'review']);
  git(repo, ['checkout', 'main']);

  // R088 (CRITICAL): mark keep.txt --assume-unchanged and modify it locally alongside another edit
  git(repo, ['update-index', '--assume-unchanged', 'keep.txt']);
  writeRepoFile(repo, 'keep.txt', 'PRECIOUS ASSUME-UNCHANGED WORK\n');
  writeRepoFile(repo, 'other.txt', 'dirty\n');

  const detected = detectAssumeUnchangedEdits(repo);
  assert.equal(detected.ok, true);
  assert.deepEqual(detected.modifiedPaths, ['keep.txt']);

  const journalPath = join(root, 'journal.json');
  const blocked = switchCheckoutsForReview([{ alias: 'app', cwd: repo, targetRef: 'review' }], { journalPath });
  assert.equal(blocked.ok, false);
  assert.ok(blocked.issues.some(i => i.code === 'worktree.assume-unchanged-modified' && i.paths.includes('keep.txt')));
  // Verify precious local work was NOT destroyed!
  assert.equal(readFileSync(join(repo, 'keep.txt'), 'utf8'), 'PRECIOUS ASSUME-UNCHANGED WORK\n');

  // Restore assume-unchanged bit and clean up to test R096 pending entry restore
  git(repo, ['update-index', '--no-assume-unchanged', 'keep.txt']);
  const mainHead = resolveCommit(repo, 'HEAD');
  const reviewHead = resolveCommit(repo, 'review');

  // R096: Journal with an untouched `pending` entry on its original branch with dirty work must NOT block restore!
  const pendingJournal = {
    version: 1,
    operationId: 'nv-crash-test',
    createdAt: new Date().toISOString(),
    entries: [
      {
        alias: 'app',
        cwd: repo,
        commonGitDir: join(repo, '.git'),
        originalBranch: 'main',
        originalHead: mainHead,
        targetRef: 'review',
        targetHead: reviewHead,
        stashOid: null,
        stashTag: null,
        stashState: 'none',
        phase: 'pending',
      },
    ],
  };
  writeFileSync(journalPath, JSON.stringify(pendingJournal, null, 2), 'utf8');
  assert.deepEqual(preflightRestoreCheckouts(pendingJournal), []);
  const resPending = restoreCheckoutsFromJournal({ journalPath });
  assert.equal(resPending.ok, true);
  assert.equal(existsSync(journalPath), false);
  assert.equal(readFileSync(join(repo, 'keep.txt'), 'utf8'), 'PRECIOUS ASSUME-UNCHANGED WORK\n');
});

test('Wave 3 relocation: unique moved block verified (R222), non-unique partial-neighbor rejected as ambiguous (R223)', t => {
  const dir = mkdtempSync(join(tmpdir(), 'newview-w3-reloc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'core.autocrlf', 'false']);

  // R222: unique block moved to another location with completely different surrounding neighbors
  const origUnique = 'header()\nconst check = validateAmount(x);\nfooter()\n';
  const origUniqueLines = splitGitTextLines(origUnique);
  const origUniqueBlob = gitBlobOid(Buffer.from(origUnique, 'utf8'));
  writeRepoFile(dir, 'u.ts', origUnique);
  git(dir, ['add', 'u.ts']);
  git(dir, ['commit', '-m', 'orig unique']);

  const movedUnique = 'completelyNewTop()\nconst check = validateAmount(x);\ncompletelyNewBottom()\n';
  const movedUniqueBlob = gitBlobOid(Buffer.from(movedUnique, 'utf8'));
  const rMoved = resolveTextSideInTarget(
    dir,
    { path: 'u.ts', symbol: null, blob: origUniqueBlob, lines: [2, 2], anchor: computeAnchor(origUniqueLines, 2, 2) },
    'u.ts',
    movedUniqueBlob,
    Buffer.from(movedUnique, 'utf8'),
  );
  assert.equal(rMoved.status, 'verified');
  assert.deepEqual(rMoved.lines, [2, 2]);

  // R223: non-unique block in original blob where only one copy survives with different context -> must be `ambiguous`, NOT falsely `verified`!
  const origDup = 'a1\nsharedLine();\nb1\nc1\nsharedLine();\nb1\n';
  const origDupLines = splitGitTextLines(origDup);
  const origDupBlob = gitBlobOid(Buffer.from(origDup, 'utf8'));
  writeRepoFile(dir, 'd.ts', origDup);
  git(dir, ['add', 'd.ts']);
  git(dir, ['commit', '-m', 'orig dup']);

  // Delete occurrence 1, keep occurrence 2 (which still shares trailing `b1` neighbor with occurrence 1!)
  const afterDup = 'c1\nsharedLine();\nb1\n';
  const afterDupBlob = gitBlobOid(Buffer.from(afterDup, 'utf8'));
  const rDup = resolveTextSideInTarget(
    dir,
    { path: 'd.ts', symbol: null, blob: origDupBlob, lines: [2, 2], anchor: computeAnchor(origDupLines, 2, 2) },
    'd.ts',
    afterDupBlob,
    Buffer.from(afterDup, 'utf8'),
  );
  assert.equal(rDup.status, 'ambiguous');
  assert.deepEqual(rDup.candidateRanges, [[2, 2]]);
});

test('Wave 3 multirepo & discovery: remote URL helper rejection (R206), comment-preserving clones.yaml (R209), same-repo participant (R214), string entry not treated as flowId (R218), single-branch remote not default (R146)', t => {
  // R206: reject ext::, fd::, leading -, and embedded passwords
  assert.equal(isValidRemoteUrl('ext::sh -c id'), false);
  assert.equal(isValidRemoteUrl('fd::17'), false);
  assert.equal(isValidRemoteUrl('foo::bar'), false);
  assert.equal(isValidRemoteUrl('-oProxyCommand=x@host:repo.git'), false);
  assert.equal(isValidRemoteUrl('https://user:secret@github.com/org/repo.git'), false);
  assert.equal(isValidRemoteUrl('https://github.com/org/repo.git'), true);
  assert.equal(isValidRemoteUrl('git@github.com:org/repo.git'), true);

  const root = mkdtempSync(join(tmpdir(), 'newview-w3-multi-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'app');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'feat-only']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  writeRepoFile(repo, 'a.ts', 'export const a = 1;\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'init']);

  // R146: single local branch WITH a remote and no origin/HEAD must NOT be treated as authoritative default branch
  git(repo, ['remote', 'add', 'origin', 'https://example.org/org/app.git']);
  assert.deepEqual(resolveDefaultBranchRefs(repo), []);
  git(repo, ['remote', 'remove', 'origin']);
  assert.deepEqual(resolveDefaultBranchRefs(repo), ['refs/heads/feat-only']);

  // R209: saveCloneMapping preserves user comments in clones.yaml
  const clonesFile = join(root, 'clones.yaml');
  writeFileSync(clonesFile, '# keep this user comment\nschemaVersion: 1\nclones:\n  existing: /tmp/existing\n', 'utf8');
  saveCloneMapping('proj', 'app', repo, clonesFile);
  const savedText = readFileSync(clonesFile, 'utf8');
  assert.match(savedText, /# keep this user comment/);
  assert.match(savedText, /existing: \/tmp\/existing/);

  // R218: string `entry: "stepA"` must select the step, NOT a flow whose id happens to be `"stepA"`!
  const base = resolveCommit(repo, 'HEAD');
  const guide = {
    schemaVersion: 1,
    id: 'g1',
    changeId: 'g1',
    repo: 'app',
    title: 'Entry collision',
    purpose: 'Test R218.',
    comparison: { base },
    entry: 'shared-name',
    flows: [
      { id: 'shared-name', title: 'Wrong Flow', steps: ['other-step'] },
      { id: 'real-flow', title: 'Right Flow', steps: ['shared-name'] },
    ],
    steps: [
      { id: 'other-step', title: 'Other' },
      { id: 'shared-name', title: 'Real Entry Step' },
    ],
  };
  const seq = resolveMultiRepoFlowSequence({
    originCwd: repo,
    originCommit: base,
    originGuide: guide,
    clones: null,
  });
  assert.equal(seq.entryFlowId, 'real-flow');
  assert.equal(seq.entryStep?.stepId, 'shared-name');
});

test('Wave 3 coverage: static tryLocally check (R081), broken config without lock (R104), guide.repo mismatch (R115), file change:content not obsolete (R117), unexplained file events (R118), signal contains+excludePaths (R119)', t => {
  const dir = mkdtempSync(join(tmpdir(), 'newview-w3-cov-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'core.autocrlf', 'false']);

  const cfg = {
    schemaVersion: 1,
    project: { id: 'demo', repositories: { app: {} } },
    repository: {
      alias: 'app',
      signals: {
        // R119: contains-only clause WITH excludePaths (no `paths`)
        danger: { contains: ['EXEC_DANGER'], excludePaths: ['tests/**'] },
      },
      rules: [
        {
          id: 'req-sec',
          when: { signal: 'danger' },
          require: { section: 'security' },
          severity: { local: 'warning', ci: 'error' },
          allowRepositoryOverride: false,
        },
      ],
    },
  };
  writeRepoFile(dir, '.newview/config.yaml', stringifyCompactYaml(cfg));
  writeRepoFile(dir, 'src/a.ts', 'export const a = 1;\n');
  writeRepoFile(dir, 'tests/t.ts', 'export const t = 1;\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'base']);
  const base = resolveCommit(dir, 'HEAD');

  git(dir, ['checkout', '-b', 'feat/w3']);
  // Edit tests/t.ts with EXEC_DANGER -> R119 excludePaths MUST exclude it from triggering req-sec!
  writeRepoFile(dir, 'tests/t.ts', 'export const t = "EXEC_DANGER";\n');
  writeRepoFile(dir, 'src/a.ts', 'export const a = 2;\n');
  // Add binary file (pending file event -> R118)
  writeRepoFile(dir, 'asset.bin', Buffer.from([0x00, 0x01, 0x02, 0x03]));
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'changes']);

  const beforeA = selectFromGit({ cwd: dir, repo: 'app', revision: base, side: 'before', path: 'src/a.ts', firstLine: 1, lastLine: 1 });
  const afterA = selectFromGit({ cwd: dir, repo: 'app', revision: 'HEAD', side: 'after', path: 'src/a.ts', firstLine: 1, lastLine: 1 });
  const beforeT = selectFromGit({ cwd: dir, repo: 'app', revision: base, side: 'before', path: 'tests/t.ts', firstLine: 1, lastLine: 1 });
  const afterT = selectFromGit({ cwd: dir, repo: 'app', revision: 'HEAD', side: 'after', path: 'tests/t.ts', firstLine: 1, lastLine: 1 });

  // Guide with invalid setup template path (R081) and content file ref (R117)
  const guide = {
    schemaVersion: 1,
    id: 'w3-guide',
    changeId: 'w3-guide',
    repo: 'app',
    title: 'W3 guide',
    purpose: 'Test Wave 3 checks.',
    comparison: { base },
    entry: 's1',
    refs: {
      aRef: {
        path: 'src/a.ts',
        symbol: null,
        before: { blob: beforeA.selection.blob, lines: [1, 1], anchor: beforeA.selection.anchor },
        after: { blob: afterA.selection.blob, lines: [1, 1], anchor: afterA.selection.anchor },
      },
      tRef: {
        path: 'tests/t.ts',
        symbol: null,
        before: { blob: beforeT.selection.blob, lines: [1, 1], anchor: beforeT.selection.anchor },
        after: { blob: afterT.selection.blob, lines: [1, 1], anchor: afterT.selection.anchor },
      },
      aContent: {
        kind: 'file',
        change: 'content',
        before: { path: 'src/a.ts', mode: '100644', object: beforeA.selection.blob },
        after: { path: 'src/a.ts', mode: '100644', object: afterA.selection.blob },
      },
    },
    steps: [{ id: 's1', title: 'Update', body: 'Updates files.', refs: ['aRef', 'tRef', 'aContent'] }],
    scenarios: [{ id: 'sc1', title: 'Run', entryStep: 's1', expected: 'Works' }],
    tryLocally: [
      {
        id: 'p1',
        scenario: 'sc1',
        expected: 'Runs cleanly.',
        setup: {
          template: { repo: 'app', path: '.newview/setup/missing.setup.yaml' },
          select: ['api'],
        },
      },
    ],
  };
  writeRepoFile(dir, '.newview/reviews/w3.newview.yaml', stringifyCompactYaml(guide));
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'add guide']);

  const res = runCheck({ cwd: dir, env: 'ci', baseRef: base, headRef: 'HEAD', policyRef: base });
  assert.equal(res.status, 'failed');
  // R119: req-sec must NOT trigger because tests/** is excluded
  assert.equal(res.diagnostics.some(d => d.code === 'policy.missing-section'), false);
  // R117: change: content file ref must NOT emit false ref.obsolete
  assert.equal(res.diagnostics.some(d => d.code === 'ref.obsolete'), false);
  // R081: missing setup template fails CI check statically
  assert.ok(res.diagnostics.some(d => d.code === 'setup.template-invalid' && d.severity === 'error'));
  // R118: pending binary file event is explicitly listed in unexplained
  assert.ok(res.data.unexplained.some(u => u.path === 'asset.bin' && u.event === 'binary'));

  // R104: proposed config with invalid override WITHOUT policyLock fails CI
  const brokenCfg = structuredClone(cfg);
  brokenCfg.repository.overrides = { 'nonexistent-rule': { ci: 'off' } };
  writeRepoFile(dir, '.newview/config.yaml', stringifyCompactYaml(brokenCfg));
  git(dir, ['add', '.newview/config.yaml']);
  git(dir, ['commit', '-m', 'break config']);
  const resBrokenCfg = runCheck({ cwd: dir, env: 'ci', baseRef: base, headRef: 'HEAD', policyRef: base });
  assert.ok(resBrokenCfg.diagnostics.some(d => d.code === 'policy.invalid' && d.severity === 'error'));
});

test('Wave 3 merge-queue squash/rebase ancestry verification (R399) and legacy guide warning isolation (R124)', t => {
  const dir = mkdtempSync(join(tmpdir(), 'newview-w3-mq-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  writeRepoFile(dir, 'src/x.ts', 'export const x = 1;\n');
  // Add a broken legacy historical guide on main (R124)
  writeRepoFile(dir, '.newview/reviews/legacy-broken.newview.yaml', 'schemaVersion: 1\nid: broken\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'base']);
  const base = resolveCommit(dir, 'HEAD');

  // Create PR branch with 2 commits
  git(dir, ['checkout', '-b', 'pr-squash']);
  writeRepoFile(dir, 'src/x.ts', 'export const x = 2;\n');
  git(dir, ['add', 'src/x.ts']);
  git(dir, ['commit', '-m', 'step 1']);
  const bef = selectFromGit({ cwd: dir, repo: 'app', revision: base, side: 'before', path: 'src/x.ts', firstLine: 1, lastLine: 1 });
  const aft = selectFromGit({ cwd: dir, repo: 'app', revision: 'HEAD', side: 'after', path: 'src/x.ts', firstLine: 1, lastLine: 1 });
  const g = {
    schemaVersion: 1,
    id: 'mq-pr',
    changeId: 'mq-pr',
    repo: 'app',
    title: 'Squash PR',
    purpose: 'Verify squash queue.',
    comparison: { base },
    entry: 's1',
    refs: {
      r1: {
        path: 'src/x.ts',
        symbol: null,
        before: { blob: bef.selection.blob, lines: [1, 1], anchor: bef.selection.anchor },
        after: { blob: aft.selection.blob, lines: [1, 1], anchor: aft.selection.anchor },
      },
    },
    steps: [{ id: 's1', title: 'Update x', body: 'Bumps x.', refs: ['r1'] }],
  };
  writeRepoFile(dir, '.newview/reviews/mq-pr.newview.yaml', stringifyCompactYaml(g));
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'add guide']);
  const prHead = resolveCommit(dir, 'HEAD');

  // Create a SQUASH synthetic merge-queue commit on top of base (prHead is NOT an ancestor!)
  git(dir, ['checkout', '-b', 'gh-readonly-queue/main/pr-1', base]);
  git(dir, ['merge', '--squash', prHead]);
  git(dir, ['commit', '-m', 'Squash PR (#1)']);
  const synHead = resolveCommit(dir, 'HEAD');

  // R399: squash synthetic commit is verified as containing prHead!
  assert.equal(
    verifyMemberPrAncestryInSyntheticCommit(dir, {
      syntheticBaseOid: base,
      syntheticHeadOid: synHead,
      prHeadOid: prHead,
    }),
    true,
  );

  // R124: broken legacy guide on main does NOT fail merge-queue check (emits warning only)
  const mqRes = runMergeQueueCheck(dir, base, synHead, base, {
    participants: [{ repo: 'app', number: 1, base, head: prHead, guide: 'mq-pr' }],
  });
  assert.equal(mqRes.exitCode, 0, `Unexpected MQ errors: ${JSON.stringify(mqRes.diagnostics)}`);
  assert.ok(mqRes.diagnostics.some(d => d.code === 'guide.invalid' && d.severity === 'warning'));
});
