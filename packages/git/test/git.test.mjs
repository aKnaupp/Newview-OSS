import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import {
  computeAnchor,
  computeDismissalFingerprint,
  computeExclusionFingerprint,
  digestLines,
  gitBlobOid,
  materializeLock,
  projectSelectedRef,
  splitGitTextLines,
  stringifyCompactYaml,
} from '@newview/core';
import {
  acquireGitBatchSession,
  buildUserWorktreeGitEnv,
  collectGuideLastTouchedTimestampsAsync,
  computeCommitDiff,
  computeCommitDiffAsync,
  computeDraftDiff,
  computeTreeInventoryDiff,
  computeTreeInventoryDiffAsync,
  discoverLocalParticipantGuide,
  FileSideIntervals,
  getGitMetaRefsSigFast,
  getGitSpawnCount,
  getRepoRemotes,
  getWorktreeStatus,
  hashWorkingFileClean,
  inspectActiveBranchGuides,
  isCommitReachableFromRetainedRefs,
  LineIntervalSet,
  LocalTestRunner,
  readConfinedWorkingFile,
  readTreeEntry,
  resetGitSpawnCount,
  resolveCommit,
  resolveLocalPlan,
  resolveMergeBase,
  resolvePolicyFromRepo,
  resolveTextSideInTarget,
  runCheck,
  runMergeQueueCheck,
  selectFromGit,
} from '../dist/index.js';
import { fixtureGitEnv } from '../../../test/support/git-env.mjs';

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...fixtureGitEnv(),
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

function writeRepoFile(cwd, rel, content) {
  const full = join(cwd, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function initRepo(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'newview-git-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'core.autocrlf', 'false']);

  const teamSource = options.teamTemplate
    ? { remote: 'https://github.com/example/standards.git', revision: '1'.repeat(40), path: 'templates/strict.yaml' }
    : undefined;
  const config = {
    schemaVersion: 1,
    project: {
      id: 'demo',
      repositories: { app: {}, ...(options.extraRepos ?? {}) },
      ...(teamSource ? { templates: { strict: teamSource } } : {}),
    },
    repository: {
      alias: 'app',
      guidesDir: '.newview/reviews',
      ...(teamSource ? { defaultTemplate: 'strict' } : {}),
    },
  };
  const mat = materializeLock(config, {
    ...(options.teamTemplate
      ? {
          teamTemplate: options.teamTemplate,
          source: teamSource,
        }
      : {}),
  });
  config.repository.policyLock = { lock: '.newview/locks/v1.yaml', blob: mat.blob };
  writeRepoFile(dir, '.newview/locks/v1.yaml', mat.yaml);
  writeRepoFile(dir, '.newview/config.yaml', stringifyCompactYaml(config));
  return dir;
}

test('computeCommitDiff + runCheck handles partial coverage, unpaired removals, and full coverage', t => {
  const dir = initRepo(t);
  const v1 = [
    'function build(amount) {\n',
    '  const allowed = amount > 0;\n',
    '  return format(amount);\n',
    '}\n',
  ].join('');
  writeRepoFile(dir, 'src/build.ts', v1);
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'base']);
  const base = resolveCommit(dir, 'HEAD');

  git(dir, ['checkout', '-b', 'feat/zero']);
  const v2 = [
    'function build(amount) {\n',
    '  const allowed = amount >= 0;\n',
    '  return formatV2(amount);\n',
    '}\n',
  ].join('');
  writeRepoFile(dir, 'src/build.ts', v2);
  git(dir, ['add', 'src/build.ts']);
  git(dir, ['commit', '-m', 'edit two lines']);

  const diff = computeCommitDiff(dir, 'app', base, resolveCommit(dir, 'HEAD'));
  assert.equal(diff.files.length, 1);
  assert.equal(diff.files[0].change, 'edit');
  assert.deepEqual(diff.files[0].before.lines, [[2, 3]]);
  assert.deepEqual(diff.files[0].after.lines, [[2, 3]]);

  const selBefore2 = selectFromGit({ cwd: dir, repo: 'app', revision: base, side: 'before', path: 'src/build.ts', firstLine: 2, lastLine: 2 });
  const selAfter2 = selectFromGit({ cwd: dir, repo: 'app', revision: 'HEAD', side: 'after', path: 'src/build.ts', firstLine: 2, lastLine: 2 });

  // Guide covering only line 2 (1 of 2 lines)
  const partialGuide = {
    schemaVersion: 1,
    id: 'accept-zero',
    changeId: 'accept-zero',
    repo: 'app',
    title: 'Allow zero',
    purpose: 'Accept zero.',
    comparison: { base },
    entry: 's1',
    refs: {
      r1: {
        path: 'src/build.ts',
        symbol: { kind: 'function', name: 'build' },
        before: { blob: selBefore2.selection.blob, lines: [2, 2], anchor: selBefore2.selection.anchor },
        after: { blob: selAfter2.selection.blob, lines: [2, 2], anchor: selAfter2.selection.anchor },
      },
    },
    steps: [{ id: 's1', title: 'Allow zero', body: 'Changes comparison.', refs: ['r1'] }],
  };
  writeRepoFile(dir, '.newview/reviews/accept-zero.newview.yaml', stringifyCompactYaml(partialGuide));
  git(dir, ['add', '.newview/reviews/accept-zero.newview.yaml']);
  git(dir, ['commit', '-m', 'add partial guide']);

  const ciPartial = runCheck({ cwd: dir, env: 'ci', baseRef: base, headRef: 'HEAD', policyRef: base });
  assert.equal(ciPartial.status, 'failed');
  assert.equal(ciPartial.exitCode, 1);
  assert.equal(ciPartial.data.owners[0].coverage.eligible, 2);
  assert.equal(ciPartial.data.owners[0].coverage.linked, 1);
  assert.ok(ciPartial.diagnostics.some(d => d.code === 'coverage.pending' && d.severity === 'error'));

  const localPartial = runCheck({ cwd: dir, env: 'local', baseRef: base, headRef: 'HEAD', policyRef: base });
  assert.equal(localPartial.status, 'ok');
  assert.equal(localPartial.exitCode, 0);
  assert.ok(localPartial.diagnostics.some(d => d.code === 'coverage.pending' && d.severity === 'warning'));

  // Now cover line 3 as well
  const selBefore3 = selectFromGit({ cwd: dir, repo: 'app', revision: base, side: 'before', path: 'src/build.ts', firstLine: 3, lastLine: 3 });
  const selAfter3 = selectFromGit({ cwd: dir, repo: 'app', revision: 'HEAD', side: 'after', path: 'src/build.ts', firstLine: 3, lastLine: 3 });
  const fullGuide = {
    ...partialGuide,
    refs: {
      ...partialGuide.refs,
      r2: {
        path: 'src/build.ts',
        symbol: { kind: 'function', name: 'build' },
        before: { blob: selBefore3.selection.blob, lines: [3, 3], anchor: selBefore3.selection.anchor },
        after: { blob: selAfter3.selection.blob, lines: [3, 3], anchor: selAfter3.selection.anchor },
      },
    },
    steps: [
      { id: 's1', title: 'Allow zero', body: 'Changes comparison.', refs: ['r1'], next: 's2' },
      { id: 's2', title: 'Use v2 formatter', body: 'Switches formatter.', refs: ['r2'] },
    ],
  };
  writeRepoFile(dir, '.newview/reviews/accept-zero.newview.yaml', stringifyCompactYaml(fullGuide));
  git(dir, ['add', '.newview/reviews/accept-zero.newview.yaml']);
  git(dir, ['commit', '-m', 'complete guide']);

  const ciFull = runCheck({ cwd: dir, env: 'ci', baseRef: base, headRef: 'HEAD', policyRef: base });
  assert.equal(ciFull.status, 'ok');
  assert.equal(ciFull.exitCode, 0);
  assert.equal(ciFull.data.owners[0].coverage.linked, 2);
  assert.deepEqual(ciFull.data.unexplained, []);
});

test('mixed-file author test-setup classification respects default vs strict team policy', t => {
  const dirDefault = initRepo(t);
  writeRepoFile(dirDefault, 'src/mod.ts', 'export const a = 1;\n');
  git(dirDefault, ['add', '.']);
  git(dirDefault, ['commit', '-m', 'base']);
  const base1 = resolveCommit(dirDefault, 'HEAD');

  git(dirDefault, ['checkout', '-b', 'feat/setup']);
  writeRepoFile(
    dirDefault,
    'src/mod.ts',
    'export const a = 2;\nfunction makeFixture() {\n  return { id: 1 };\n}\n',
  );
  git(dirDefault, ['add', 'src/mod.ts']);
  git(dirDefault, ['commit', '-m', 'prod + fixture']);

  const before1 = selectFromGit({ cwd: dirDefault, repo: 'app', revision: base1, side: 'before', path: 'src/mod.ts', firstLine: 1, lastLine: 1 });
  const after1 = selectFromGit({ cwd: dirDefault, repo: 'app', revision: 'HEAD', side: 'after', path: 'src/mod.ts', firstLine: 1, lastLine: 1 });
  const setup24 = selectFromGit({ cwd: dirDefault, repo: 'app', revision: 'HEAD', side: 'after', path: 'src/mod.ts', firstLine: 2, lastLine: 4 });

  const guide = {
    schemaVersion: 1,
    id: 'mixed',
    changeId: 'mixed',
    repo: 'app',
    title: 'Mixed file',
    purpose: 'Separate fixture from prod.',
    comparison: { base: base1 },
    entry: 's1',
    refs: {
      prod: {
        path: 'src/mod.ts',
        symbol: null,
        before: { blob: before1.selection.blob, lines: [1, 1], anchor: before1.selection.anchor },
        after: { blob: after1.selection.blob, lines: [1, 1], anchor: after1.selection.anchor },
      },
      fixture: {
        path: 'src/mod.ts',
        symbol: { kind: 'function', name: 'makeFixture' },
        before: null,
        after: { blob: setup24.selection.blob, lines: [2, 4], anchor: setup24.selection.anchor },
      },
    },
    classifications: [{ kind: 'test-setup', ref: 'fixture', side: 'after' }],
    steps: [{ id: 's1', title: 'Update constant', body: 'Bumps a.', refs: ['prod'] }],
  };
  writeRepoFile(dirDefault, '.newview/reviews/mixed.newview.yaml', stringifyCompactYaml(guide));
  git(dirDefault, ['add', '.']);
  git(dirDefault, ['commit', '-m', 'guide']);

  const resDefault = runCheck({ cwd: dirDefault, env: 'ci', baseRef: base1, headRef: 'HEAD', policyRef: base1 });
  assert.equal(resDefault.status, 'ok');
  assert.equal(resDefault.data.owners[0].coverage.eligible, 1);
  assert.equal(resDefault.data.owners[0].coverage.linked, 1);
  assert.deepEqual(resDefault.data.owners[0].coverage.excluded, [{ reason: 'test-setup', lines: 3 }]);

  // Strict policy: allowAuthorClassifications: false
  const dirStrict = initRepo(t, {
    teamTemplate: {
      schemaVersion: 1,
      id: 'strict',
      version: '1',
      coverage: { severity: { local: 'warning', ci: 'error' }, allowRepositoryOverride: false },
      allowAuthorClassifications: false,
    },
  });
  writeRepoFile(dirStrict, 'src/mod.ts', 'export const a = 1;\n');
  git(dirStrict, ['add', '.']);
  git(dirStrict, ['commit', '-m', 'base']);
  const base2 = resolveCommit(dirStrict, 'HEAD');
  git(dirStrict, ['checkout', '-b', 'feat/setup']);
  writeRepoFile(
    dirStrict,
    'src/mod.ts',
    'export const a = 2;\nfunction makeFixture() {\n  return { id: 1 };\n}\n',
  );
  writeRepoFile(dirStrict, '.newview/reviews/mixed.newview.yaml', stringifyCompactYaml({ ...guide, comparison: { base: base2 } }));
  git(dirStrict, ['add', '.']);
  git(dirStrict, ['commit', '-m', 'strict']);

  const resStrict = runCheck({ cwd: dirStrict, env: 'ci', baseRef: base2, headRef: 'HEAD', policyRef: base2 });
  assert.equal(resStrict.status, 'failed');
  assert.equal(resStrict.data.owners[0].coverage.eligible, 4);
  assert.equal(resStrict.data.owners[0].coverage.linked, 1);
});

test('relocation handles shifted lines, missing-blob anchor with atStart, and ambiguity', t => {
  const dir = initRepo(t);
  const orig = 'line1\nline2\nline3\n';
  const origLines = splitGitTextLines(orig);
  const origBlob = gitBlobOid(Buffer.from(orig, 'utf8'));
  writeRepoFile(dir, 'f.txt', orig);
  git(dir, ['add', 'f.txt']);
  git(dir, ['commit', '-m', 'v1']);

  // Case 1: Original blob present, lines shifted down by 2
  const shifted = 'hdr1\nhdr2\nline1\nline2\nline3\n';
  const shiftedBlob = gitBlobOid(Buffer.from(shifted, 'utf8'));
  const rShifted = resolveTextSideInTarget(
    dir,
    { path: 'f.txt', symbol: null, blob: origBlob, lines: [2, 2], anchor: computeAnchor(origLines, 2, 2) },
    'f.txt',
    shiftedBlob,
    Buffer.from(shifted, 'utf8'),
  );
  assert.equal(rShifted.status, 'verified');
  assert.deepEqual(rShifted.lines, [4, 4]);

  // Case 2: Original blob missing, atStart anchor verifies unique top selection
  const fakeMissingBlob = 'f'.repeat(40);
  const topChanged = 'line1\nline2\nCHANGED\n';
  const rStart = resolveTextSideInTarget(
    dir,
    { path: 'f.txt', symbol: null, blob: fakeMissingBlob, lines: [1, 2], anchor: computeAnchor(origLines, 1, 2) },
    'f.txt',
    gitBlobOid(Buffer.from(topChanged, 'utf8')),
    Buffer.from(topChanged, 'utf8'),
  );
  assert.equal(rStart.status, 'verified');
  assert.deepEqual(rStart.lines, [1, 2]);

  // Case 3: Duplicate occurrence with missing blob is ambiguous even if one is atStart
  const duplicated = 'line1\nline2\nsep\nline1\nline2\n';
  const rAmb = resolveTextSideInTarget(
    dir,
    { path: 'f.txt', symbol: null, blob: fakeMissingBlob, lines: [1, 2], anchor: computeAnchor(origLines, 1, 2) },
    'f.txt',
    gitBlobOid(Buffer.from(duplicated, 'utf8')),
    Buffer.from(duplicated, 'utf8'),
  );
  assert.equal(rAmb.status, 'ambiguous');
});

test('file events: rename+edit, binary, empty, and worktree draft diff', t => {
  const dir = initRepo(t);
  writeRepoFile(dir, 'old.txt', 'alpha\nbeta\ngamma\ndelta\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'base']);
  const base = resolveCommit(dir, 'HEAD');

  git(dir, ['checkout', '-b', 'feat/events']);
  git(dir, ['mv', 'old.txt', 'new.txt']);
  writeRepoFile(dir, 'new.txt', 'alpha\nbeta\ngamma\ndelta2\n');
  writeRepoFile(dir, 'empty.txt', '');
  writeRepoFile(dir, 'icon.bin', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'events']);

  const diff = computeCommitDiff(dir, 'app', base, resolveCommit(dir, 'HEAD'));
  const renamed = diff.files.find(f => f.after?.path === 'new.txt');
  assert.equal(renamed.change, 'rename');
  assert.ok(renamed.fileEvents.includes('rename'));
  assert.deepEqual(renamed.after.lines, [[4, 4]]);

  assert.equal(diff.files.find(f => f.after?.path === 'empty.txt').change, 'empty');
  assert.equal(diff.files.find(f => f.after?.path === 'icon.bin').change, 'binary');

  // Untracked file appears in worktree draft diff
  writeRepoFile(dir, 'untracked.ts', 'export const x = 1;\n');
  const draft = computeDraftDiff(dir, 'app', base, 'worktree');
  assert.ok(draft.files.some(f => f.after?.path === 'untracked.ts'));
});

test('merge queue validation and 4-step participant discovery', t => {
  const dir = initRepo(t);
  writeRepoFile(dir, 'a.txt', 'one\n');
  writeRepoFile(dir, 'b.txt', 'two\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'base']);
  const base = resolveCommit(dir, 'HEAD');

  const mkPr = (branch, file, id) => {
    git(dir, ['checkout', '-b', branch, base]);
    writeRepoFile(dir, file, `${id}\n`);
    git(dir, ['add', file]);
    git(dir, ['commit', '-m', `edit ${file}`]);
    const bef = selectFromGit({ cwd: dir, repo: 'app', revision: base, side: 'before', path: file, firstLine: 1, lastLine: 1 });
    const aft = selectFromGit({ cwd: dir, repo: 'app', revision: 'HEAD', side: 'after', path: file, firstLine: 1, lastLine: 1 });
    const g = {
      schemaVersion: 1,
      id,
      changeId: id,
      repo: 'app',
      title: `PR ${id}`,
      purpose: `Purpose ${id}.`,
      comparison: { base },
      entry: 's1',
      refs: {
        r1: {
          path: file,
          symbol: null,
          before: { blob: bef.selection.blob, lines: [1, 1], anchor: bef.selection.anchor },
          after: { blob: aft.selection.blob, lines: [1, 1], anchor: aft.selection.anchor },
        },
      },
      steps: [{ id: 's1', title: 'Edit', body: 'Updated.', refs: ['r1'] }],
    };
    writeRepoFile(dir, `.newview/reviews/${id}.newview.yaml`, stringifyCompactYaml(g));
    git(dir, ['add', `.newview/reviews/${id}.newview.yaml`]);
    git(dir, ['commit', '-m', `guide ${id}`]);
    return resolveCommit(dir, 'HEAD');
  };

  const pr1 = mkPr('pr-1', 'a.txt', 'pr-one');
  const pr2 = mkPr('pr-2', 'b.txt', 'pr-two');

  // Create combined merge-queue tree
  git(dir, ['checkout', '-b', 'mq-group', pr1]);
  git(dir, ['merge', '--no-ff', pr2, '-m', 'combine queue']);
  const groupHead = resolveCommit(dir, 'HEAD');

  const mqOk = runMergeQueueCheck(dir, base, groupHead, base, {
    participants: [
      { repo: 'app', number: 1, base, head: pr1, guide: 'pr-one' },
      { repo: 'app', number: 2, base, head: pr2, guide: 'pr-two' },
    ],
  });
  assert.equal(mqOk.status, 'ok');
  assert.equal(mqOk.exitCode, 0);

  // Local participant discovery finds pr-one via ref tip
  const found = discoverLocalParticipantGuide(dir, 'pr-one', { expectedRepo: 'app' });
  assert.ok(found.length >= 1);
  assert.equal(found[0].guide.id, 'pr-one');

  // Mismatched member.guide is rejected by runMergeQueueCheck (#03)
  const mqWrongId = runMergeQueueCheck(dir, base, groupHead, base, {
    participants: [
      { repo: 'app', number: 1, base, head: pr1, guide: 'pr-two' },
      { repo: 'app', number: 2, base, head: pr2, guide: 'pr-two' },
    ],
  });
  assert.equal(mqWrongId.status, 'failed');
  assert.ok(mqWrongId.diagnostics.some(d => d.code === 'merge-queue.guide-mismatch'));

  // Combined tree mutation breaking a member ref is caught at groupHead (#03)
  writeRepoFile(dir, 'a.txt', 'MUTATED-IN-COMBINED-TREE\n');
  git(dir, ['add', 'a.txt']);
  git(dir, ['commit', '-m', 'mutate combined tree']);
  const brokenGroupHead = resolveCommit(dir, 'HEAD');
  const mqBroken = runMergeQueueCheck(dir, base, brokenGroupHead, base, {
    participants: [
      { repo: 'app', number: 1, base, head: pr1, guide: 'pr-one' },
      { repo: 'app', number: 2, base, head: pr2, guide: 'pr-two' },
    ],
  });
  assert.equal(mqBroken.status, 'failed');

  // 5-H2: Two PRs that are each individually valid on separate files, but collide on guide ID when merged!
  const mkColliding = (branch, file, guideFile) => {
    git(dir, ['checkout', '-b', branch, base]);
    writeRepoFile(dir, file, `colliding-${branch}\n`);
    git(dir, ['add', file]);
    git(dir, ['commit', '-m', `edit ${file}`]);
    const bef = selectFromGit({ cwd: dir, repo: 'app', revision: base, side: 'before', path: file, firstLine: 1, lastLine: 1 });
    const aft = selectFromGit({ cwd: dir, repo: 'app', revision: 'HEAD', side: 'after', path: file, firstLine: 1, lastLine: 1 });
    const g = {
      schemaVersion: 1,
      id: 'shared-guide-id',
      changeId: branch,
      repo: 'app',
      title: `Colliding ${branch}`,
      purpose: 'Individually valid PR.',
      comparison: { base },
      entry: 's1',
      refs: {
        r1: {
          path: file,
          symbol: null,
          before: { blob: bef.selection.blob, lines: [1, 1], anchor: bef.selection.anchor },
          after: { blob: aft.selection.blob, lines: [1, 1], anchor: aft.selection.anchor },
        },
      },
      steps: [{ id: 's1', title: 'Edit', body: 'Updated.', refs: ['r1'] }],
    };
    writeRepoFile(dir, `.newview/reviews/${guideFile}.newview.yaml`, stringifyCompactYaml(g));
    git(dir, ['add', `.newview/reviews/${guideFile}.newview.yaml`]);
    git(dir, ['commit', '-m', `guide ${branch}`]);
    return resolveCommit(dir, 'HEAD');
  };
  const col1 = mkColliding('col-1', 'a.txt', 'col-a');
  const col2 = mkColliding('col-2', 'b.txt', 'col-b');
  assert.equal(runCheck({ cwd: dir, env: 'ci', baseRef: base, headRef: col1, policyRef: base }).status, 'ok');
  assert.equal(runCheck({ cwd: dir, env: 'ci', baseRef: base, headRef: col2, policyRef: base }).status, 'ok');
  git(dir, ['checkout', '-b', 'mq-collide', col1]);
  git(dir, ['merge', '--no-ff', col2, '-m', 'merge colliding guide IDs']);
  const colGroupHead = resolveCommit(dir, 'HEAD');
  const mqCollide = runMergeQueueCheck(dir, base, colGroupHead, base, {
    participants: [
      { repo: 'app', number: 10, base, head: col1, guide: 'shared-guide-id' },
      { repo: 'app', number: 11, base, head: col2, guide: 'shared-guide-id' },
    ],
  });
  assert.equal(mqCollide.status, 'failed');
  assert.ok(mqCollide.diagnostics.some(d => d.code === 'merge-queue.guide-id-collision'));
  assert.ok(mqBroken.diagnostics.some(d => d.code === 'merge-queue.combined-ref-broken'));
});

test('all 20 published spec/v1/fixtures/fragment-relocations.json vectors match resolveTextSideInTarget (G04)', t => {
  const dir = initRepo(t);
  writeRepoFile(dir, 'seed.txt', 'seed\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'seed']);

  const vectors = JSON.parse(
    readFileSync(new URL('../../../spec/v1/fixtures/fragment-relocations.json', import.meta.url), 'utf8'),
  );
  assert.equal(vectors.length, 20);

  for (const vec of vectors) {
    const srcLines = splitGitTextLines(vec.source);
    const srcBlob = gitBlobOid(Buffer.from(vec.source, 'utf8'));
    const curBuf = Buffer.from(vec.current, 'utf8');
    const curBlob = gitBlobOid(curBuf);

    let anchor;
    if (!vec.omitAnchor) {
      anchor = computeAnchor(srcLines, vec.lines[0], vec.lines[1]);
      if (vec.omitBoundaries) {
        delete anchor.atStart;
        delete anchor.atEnd;
      }
    }

    const res = resolveTextSideInTarget(
      dir,
      { path: 'src/a.ts', symbol: null, blob: srcBlob, lines: vec.lines, ...(anchor ? { anchor } : {}) },
      vec.samePath === false ? 'src/b.ts' : 'src/a.ts',
      curBlob,
      curBuf,
    );

    if (vec.expected.status === 'original' || vec.expected.status === 'anchor' || vec.expected.status === 'whole-blob') {
      assert.equal(res.status, 'verified', `Vector "${vec.name}" should verify, got ${res.status}: ${res.reason}`);
      assert.deepEqual(res.lines, vec.expected.ranges[0], `Vector "${vec.name}" lines mismatch`);
    } else if (vec.expected.status === 'ambiguous') {
      assert.equal(res.status, 'ambiguous', `Vector "${vec.name}" should be ambiguous, got ${res.status}`);
      assert.deepEqual(res.candidateRanges, vec.expected.ranges, `Vector "${vec.name}" candidateRanges mismatch`);
    } else if (vec.expected.status === 'unavailable') {
      assert.equal(res.status, 'unavailable', `Vector "${vec.name}" should be unavailable, got ${res.status}`);
    } else {
      assert.ok(
        res.status === 'stale' || res.status === 'unavailable',
        `Vector "${vec.name}" should stay unverified (stale/unavailable), got ${res.status}`,
      );
    }
  }
});

test('G02 team test auto-exclusion, G03 one-sided replacement deletion promotion, and G13 modified projection', t => {
  const dir = initRepo(t, {
    teamTemplate: {
      schemaVersion: 1,
      id: 'strict-auto',
      version: '1',
      coverage: { severity: { local: 'warning', ci: 'error' }, allowRepositoryOverride: false },
      allowAuthorClassifications: true,
      exclusions: [{ id: 'team-tests', kind: 'test', paths: ['tests/**'], reason: 'Automated unit tests' }],
    },
  });
  writeRepoFile(dir, 'src/logic.ts', 'export const keep = 1;\nexport const oldProd = 2;\n');
  writeRepoFile(dir, 'tests/logic.test.ts', 'test("old", () => {});\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'base']);
  const base = resolveCommit(dir, 'HEAD');

  git(dir, ['checkout', '-b', 'feat/replace-with-comment']);
  // Replace oldProd line 2 with a comment classified as `comment` on `after` side only -> oldProd deletion becomes eligible!
  writeRepoFile(dir, 'src/logic.ts', 'export const keep = 1;\n// removed oldProd\n');
  writeRepoFile(dir, 'tests/logic.test.ts', 'test("new", () => {});\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'replace prod with comment + edit test']);

  const afterComment = selectFromGit({
    cwd: dir,
    repo: 'app',
    revision: 'HEAD',
    side: 'after',
    path: 'src/logic.ts',
    firstLine: 2,
    lastLine: 2,
  });
  const beforeDeleted = selectFromGit({
    cwd: dir,
    repo: 'app',
    revision: base,
    side: 'before',
    path: 'src/logic.ts',
    firstLine: 2,
    lastLine: 2,
  });

  // Guide classifies only the comment on `after`, without explaining the removed oldProd line -> must fail 0/1!
  const guideUnexplainedDel = {
    schemaVersion: 1,
    id: 'del-check',
    changeId: 'del-check',
    repo: 'app',
    title: 'Deletion promotion',
    purpose: 'Ensure surviving deletion stays eligible.',
    comparison: { base },
    entry: 's1',
    refs: {
      cmt: {
        path: 'src/logic.ts',
        symbol: null,
        before: null,
        after: { blob: afterComment.selection.blob, lines: [2, 2], anchor: afterComment.selection.anchor },
      },
      keepCtx: {
        role: 'context',
        path: 'src/logic.ts',
        symbol: null,
        before: null,
        after: {
          blob: afterComment.selection.blob,
          lines: [1, 1],
          anchor: selectFromGit({
            cwd: dir,
            repo: 'app',
            revision: 'HEAD',
            side: 'after',
            path: 'src/logic.ts',
            firstLine: 1,
            lastLine: 1,
          }).selection.anchor,
        },
      },
    },
    classifications: [{ kind: 'comment', ref: 'cmt', side: 'after' }],
    steps: [{ id: 's1', title: 'Context only', body: 'Does not explain deletion.', refs: ['keepCtx'] }],
  };
  writeRepoFile(dir, '.newview/reviews/del-check.newview.yaml', stringifyCompactYaml(guideUnexplainedDel));
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'guide missing deletion']);

  const checkFail = runCheck({ cwd: dir, env: 'ci', baseRef: base, headRef: 'HEAD', policyRef: base });
  assert.equal(checkFail.status, 'failed');
  // tests/logic.test.ts was auto-excluded by team rule (G02), leaving ONLY the promoted oldProd deletion (1 line)!
  assert.equal(checkFail.data.owners[0].coverage.eligible, 1);
  assert.equal(checkFail.data.owners[0].coverage.linked, 0);
  assert.equal(checkFail.data.unexplained[0].side, 'before');
  assert.deepEqual(checkFail.data.unexplained[0].lines, [2, 2]);

  // Explain the deletion -> passes 1/1!
  const guideFixed = {
    ...guideUnexplainedDel,
    refs: {
      ...guideUnexplainedDel.refs,
      removedProd: {
        path: 'src/logic.ts',
        symbol: null,
        before: { blob: beforeDeleted.selection.blob, lines: [2, 2], anchor: beforeDeleted.selection.anchor },
        after: null,
      },
    },
    steps: [{ id: 's1', title: 'Remove oldProd', body: 'Deletes unused export.', refs: ['removedProd'] }],
  };
  writeRepoFile(dir, '.newview/reviews/del-check.newview.yaml', stringifyCompactYaml(guideFixed));
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'explain deletion']);

  const checkPass = runCheck({ cwd: dir, env: 'ci', baseRef: base, headRef: 'HEAD', policyRef: base });
  assert.equal(checkPass.status, 'ok');
  assert.equal(checkPass.data.owners[0].coverage.eligible, 1);
  assert.equal(checkPass.data.owners[0].coverage.linked, 1);

  // G13: modified selection returns modified: true + projectedRange
  const modRes = resolveTextSideInTarget(
    dir,
    { path: 'src/logic.ts', symbol: null, blob: beforeDeleted.selection.blob, lines: [2, 2], anchor: beforeDeleted.selection.anchor },
    'src/logic.ts',
    afterComment.selection.blob,
    Buffer.from('export const keep = 1;\n// removed oldProd\n', 'utf8'),
  );
  assert.equal(modRes.status, 'stale');
  assert.equal(modRes.modified, true);
  assert.deepEqual(modRes.projectedRange, [2, 2]);
});

test('G05 CRLF clean-filter bytes, G08 duplicate guide IDs, #13 manual exclusion fingerprint, and #14 signal dismissal', t => {
  const dir = initRepo(t, {
    teamTemplate: {
      schemaVersion: 1,
      id: 'sig-policy',
      version: '1',
      sections: { security: { title: 'Security' } },
      coverage: { severity: { local: 'warning', ci: 'error' }, allowRepositoryOverride: false },
      exclusions: [{ id: 'manual-gen', kind: 'manual', paths: ['src/gen/**'], reason: 'Manual gen' }],
      signals: {
        danger: { paths: ['src/**'], contains: ['DANGER'] },
      },
      rules: [
        {
          id: 'explain-danger',
          when: { signal: 'danger' },
          severity: { local: 'warning', ci: 'error' },
          allowDismissal: true,
          require: { section: 'security' },
        },
      ],
    },
  });
  writeRepoFile(dir, '.gitattributes', '*.ts text eol=lf\n');
  writeRepoFile(dir, 'src/a.ts', 'export const a = 1;\n');
  writeRepoFile(dir, 'src/gen/out.ts', 'export const g = 1;\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'base']);
  const base = resolveCommit(dir, 'HEAD');

  // G05: CRLF on disk with text eol=lf cleans to LF bytes matching oid
  git(dir, ['checkout', '-b', 'feat/crlf-signals']);
  writeRepoFile(dir, 'src/a.ts', 'export const a = "DANGER";\r\n');
  writeRepoFile(dir, 'src/gen/out.ts', 'export const g = 2;\n');
  const cleaned = hashWorkingFileClean(dir, 'src/a.ts');
  assert.equal(cleaned.bytes.toString('utf8'), 'export const a = "DANGER";\n');
  assert.equal(cleaned.oid, gitBlobOid(cleaned.bytes));
  const draftSel = selectFromGit({
    cwd: dir,
    repo: 'app',
    draft: 'worktree',
    side: 'after',
    path: 'src/a.ts',
    firstLine: 1,
    lastLine: 1,
  });
  assert.equal(draftSel.selection.blob, cleaned.oid);

  git(dir, ['add', 'src/a.ts', 'src/gen/out.ts']);
  git(dir, ['commit', '-m', 'add danger + gen']);
  const aBefore = selectFromGit({ cwd: dir, repo: 'app', revision: base, side: 'before', path: 'src/a.ts', firstLine: 1, lastLine: 1 });
  const aAfter = selectFromGit({ cwd: dir, repo: 'app', revision: 'HEAD', side: 'after', path: 'src/a.ts', firstLine: 1, lastLine: 1 });
  const gBefore = selectFromGit({ cwd: dir, repo: 'app', revision: base, side: 'before', path: 'src/gen/out.ts', firstLine: 1, lastLine: 1 });
  const gAfter = selectFromGit({ cwd: dir, repo: 'app', revision: 'HEAD', side: 'after', path: 'src/gen/out.ts', firstLine: 1, lastLine: 1 });

  const guide = {
    schemaVersion: 1,
    id: 'sig-test',
    changeId: 'sig-test',
    repo: 'app',
    title: 'Signal & exclusion check',
    purpose: 'Verify manual exclusion and signal dismissal digests.',
    comparison: { base },
    entry: 's1',
    refs: {
      aRef: {
        path: 'src/a.ts',
        symbol: null,
        before: { blob: aBefore.selection.blob, lines: [1, 1], anchor: aBefore.selection.anchor },
        after: { blob: aAfter.selection.blob, lines: [1, 1], anchor: aAfter.selection.anchor },
      },
      gRef: {
        path: 'src/gen/out.ts',
        symbol: null,
        before: { blob: gBefore.selection.blob, lines: [1, 1], anchor: gBefore.selection.anchor },
        after: { blob: gAfter.selection.blob, lines: [1, 1], anchor: gAfter.selection.anchor },
      },
    },
    exclusions: [
      {
        rule: 'manual-gen',
        ref: 'gRef',
        reason: 'Regenerated fixture',
        fingerprint: 'sha256:' + '0'.repeat(64),
      },
    ],
    signals: [
      {
        id: 'dismiss-1',
        rule: 'danger',
        ref: 'aRef',
        status: 'dismissed',
        reason: 'Literal label only',
        fingerprint: 'sha256:' + '0'.repeat(64),
      },
    ],
    steps: [{ id: 's1', title: 'Update constant', body: 'Updates label.', refs: ['aRef'] }],
  };

  // Wrong fingerprints must fail both exclusion and dismissal!
  writeRepoFile(dir, '.newview/reviews/sig-test.newview.yaml', stringifyCompactYaml(guide));
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'stale fingerprints']);
  const badFp = runCheck({ cwd: dir, env: 'ci', baseRef: base, headRef: 'HEAD', policyRef: base });
  assert.equal(badFp.status, 'failed');
  assert.ok(
    badFp.diagnostics.some(d => d.code === 'exclusion.stale-fingerprint'),
    `Expected exclusion.stale-fingerprint, got: ${JSON.stringify(badFp.diagnostics)}`,
  );
  assert.ok(badFp.diagnostics.some(d => d.code === 'policy.missing-section'));

  // Compute exact valid fingerprints -> passes cleanly!
  const resolvedFpMap = new Map([
    [
      'aRef',
      {
        before: { digest: digestLines(['export const a = 1;\n']), occurrence: 1 },
        after: { digest: digestLines(['export const a = "DANGER";\n']), occurrence: 1 },
      },
    ],
    [
      'gRef',
      {
        before: { digest: digestLines(['export const g = 1;\n']), occurrence: 1 },
        after: { digest: digestLines(['export const g = 2;\n']), occurrence: 1 },
      },
    ],
  ]);
  guide.exclusions[0].fingerprint = computeExclusionFingerprint(
    'manual-gen',
    'Regenerated fixture',
    projectSelectedRef(guide, 'gRef', resolvedFpMap),
  );
  guide.signals[0].fingerprint = computeDismissalFingerprint(
    'danger',
    'Literal label only',
    projectSelectedRef(guide, 'aRef', resolvedFpMap),
  );
  writeRepoFile(dir, '.newview/reviews/sig-test.newview.yaml', stringifyCompactYaml(guide));
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'valid fingerprints']);

  const okFp = runCheck({ cwd: dir, env: 'ci', baseRef: base, headRef: 'HEAD', policyRef: base });
  assert.equal(okFp.status, 'ok');

  // G08: Duplicate guide ID inside the same commit tree is surfaced via duplicatePaths
  writeRepoFile(dir, '.newview/reviews/sig-test-dup.newview.yaml', stringifyCompactYaml(guide));
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'duplicate guide id']);
  const dupFound = discoverLocalParticipantGuide(dir, 'sig-test', { explicitRef: 'HEAD' });
  assert.equal(dupFound.length, 1);
  assert.equal(dupFound[0].duplicatePaths.length, 2);
});

test('#04 bootstrap PR cannot self-approve policy overrides in CI and #10 positional guidePath enforces one-new-guide', t => {
  const dir = mkdtempSync(join(tmpdir(), 'newview-boot-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  writeRepoFile(dir, 'src/app.ts', 'export const x = 1;\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'base without newview config']);
  const base = resolveCommit(dir, 'HEAD');

  git(dir, ['checkout', '-b', 'feat/bootstrap']);
  // Candidate PR tries to turn coverage.pending off in its own newly added config!
  const relaxedCfg = {
    schemaVersion: 1,
    project: { id: 'boot', repositories: { app: {} } },
    repository: {
      alias: 'app',
      guidesDir: '.newview/reviews',
      overrides: { 'coverage.pending': { local: 'off', ci: 'off' } },
    },
  };
  const mat = materializeLock(relaxedCfg);
  relaxedCfg.repository.policyLock = { lock: '.newview/locks/v1.yaml', blob: mat.blob };
  writeRepoFile(dir, '.newview/locks/v1.yaml', mat.yaml);
  writeRepoFile(dir, '.newview/config.yaml', stringifyCompactYaml(relaxedCfg));
  writeRepoFile(dir, 'src/app.ts', 'export const x = 2;\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'relaxed bootstrap without guide']);

  const res = runCheck({ cwd: dir, env: 'ci', baseRef: base, headRef: 'HEAD', policyRef: base });
  assert.equal(res.status, 'failed');
  assert.ok(res.diagnostics.some(d => d.code === 'guide.missing'));

  // Even passing an unrelated positional guide path in CI cannot bypass the one-new-guide rule (#10)
  const posRes = runCheck({
    cwd: dir,
    env: 'ci',
    baseRef: base,
    headRef: 'HEAD',
    policyRef: base,
    guidePath: '.newview/reviews/nonexistent.newview.yaml',
  });
  assert.equal(posRes.status, 'failed');
  assert.ok(posRes.diagnostics.some(d => d.code === 'guide.missing' || d.code === 'guide.not-found'));
});

test('Round 2 git regressions: G16 whole-file precedence, G13 pure deletion & partial replacement bounds, G10 empty move & symlink ties', t => {
  const dir = initRepo(t);
  writeRepoFile(dir, 'src/a.txt', 'hello\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'base']);

  // G16: missing original blob at line 1 where whole-file Git blob matches line 2 while stale anchor points to line 1 -> stale!
  const targetBytes = Buffer.from('unrelated line 1\nreal original line 2\n', 'utf8');
  const targetOid = gitBlobOid(targetBytes);
  const origLine2Blob = gitBlobOid(Buffer.from('real original line 2\n', 'utf8'));
  const staleAnchorForLine1 = {
    algorithm: 'lines-v1',
    digest: digestLines(['unrelated line 1\n']),
    atStart: true,
  };
  const g16Res = resolveTextSideInTarget(
    dir,
    { path: 'src/a.txt', blob: origLine2Blob, lines: [1, 1], anchor: staleAnchorForLine1, symbol: null },
    'src/a.txt',
    targetOid,
    targetBytes,
  );
  assert.equal(g16Res.status, 'stale');

  // G13: pure deletion between survivors omits projectedRange; middle line inside 3->2 replacement omits projectedRange
  const orig3 = Buffer.from('keep1\ndel2\nkeep3\n', 'utf8');
  const orig3Oid = gitBlobOid(orig3);
  writeRepoFile(dir, 'src/g13.txt', orig3);
  git(dir, ['add', 'src/g13.txt']);
  git(dir, ['commit', '-m', 'g13 orig']);
  const afterDel = Buffer.from('keep1\nkeep3\n', 'utf8');
  const delRes = resolveTextSideInTarget(
    dir,
    { path: 'src/g13.txt', blob: orig3Oid, lines: [2, 2], symbol: null },
    'src/g13.txt',
    gitBlobOid(afterDel),
    afterDel,
  );
  assert.equal(delRes.status, 'stale');
  assert.equal(delRes.projectedRange, undefined);

  const origRepl = Buffer.from('r1\nr2\nr3\n', 'utf8');
  const origReplOid = gitBlobOid(origRepl);
  writeRepoFile(dir, 'src/g13r.txt', origRepl);
  git(dir, ['add', 'src/g13r.txt']);
  git(dir, ['commit', '-m', 'g13 repl orig']);
  const afterRepl = Buffer.from('n1\nn2\n', 'utf8');
  const midRes = resolveTextSideInTarget(
    dir,
    { path: 'src/g13r.txt', blob: origReplOid, lines: [2, 2], symbol: null },
    'src/g13r.txt',
    gitBlobOid(afterRepl),
    afterRepl,
  );
  assert.equal(midRes.status, 'stale');
  assert.equal(midRes.projectedRange, undefined);
  // Full boundary [1, 3] DOES project cleanly to [1, 2]
  const fullBoundary = resolveTextSideInTarget(
    dir,
    { path: 'src/g13r.txt', blob: origReplOid, lines: [1, 3], symbol: null },
    'src/g13r.txt',
    gitBlobOid(afterRepl),
    afterRepl,
  );
  assert.equal(fullBoundary.status, 'stale');
  assert.deepEqual(fullBoundary.projectedRange, [1, 2]);

  // G10: single empty-file move is flagged ambiguous!
  writeRepoFile(dir, 'empty-old.txt', '');
  git(dir, ['add', 'empty-old.txt']);
  git(dir, ['commit', '-m', 'add empty']);
  const emptyBase = resolveCommit(dir, 'HEAD');
  git(dir, ['mv', 'empty-old.txt', 'empty-new.txt']);
  git(dir, ['commit', '-m', 'move empty']);
  const emptyDiff = computeCommitDiff(dir, 'app', emptyBase, resolveCommit(dir, 'HEAD'));
  assert.equal(emptyDiff.ambiguousRenames.length, 1);
  assert.ok(emptyDiff.files.every(f => f.renameAmbiguous === true));
});

test('Round 2 git regressions: G17 test-only PR, G02 per-side rename & overlapping rules, G06 rename after authoring, G08 CI duplicate ID, G09 competing branches, G14 & G18', t => {
  // G17 + G02 + overlapping rules + G08 CI duplicate ID
  const teamTemplate = {
    schemaVersion: 1,
    id: 'team-r2',
    version: '1',
    coverage: { severity: { local: 'off', ci: 'error' }, allowRepositoryOverride: false },
    exclusions: [
      { id: 'team-tests', kind: 'test', paths: ['tests/**'], reason: 'Tests' },
      { id: 'team-regen', kind: 'regenerated', paths: ['tests/gen/**'], reason: 'Generated test fixtures' },
    ],
  };
  const dir = initRepo(t, { teamTemplate });
  writeRepoFile(dir, 'tests/old.js', 'const t = 1;\nconst keep = 2;\nconst keep2 = 3;\nconst keep3 = 4;\n');
  writeRepoFile(dir, 'scripts/run.sh', '#!/bin/sh\necho hi\n');
  git(dir, ['add', '.']);
  git(dir, ['update-index', '--chmod=+x', 'scripts/run.sh']);
  git(dir, ['commit', '-m', 'base']);
  const base = resolveCommit(dir, 'HEAD');

  // G18: editing a 100755 file with core.filemode=false preserves 100755 (no fabricated mode event!)
  git(dir, ['config', 'core.filemode', 'false']);
  writeRepoFile(dir, 'scripts/run.sh', '#!/bin/sh\necho hi 2\n');
  const wtDiff = computeDraftDiff(dir, 'app', base, 'worktree');
  const scriptEntry = wtDiff.files.find(f => f.after?.path === 'scripts/run.sh');
  assert.ok(scriptEntry);
  assert.equal(scriptEntry.after.mode, '100755');
  assert.equal(scriptEntry.fileEvents.includes('mode'), false);

  // G14 + P2 guide-less draft: preserves before spans independently AND respects coverage.severity.local: 'off'
  const noGuideDraft = runCheck({ cwd: dir, env: 'local', baseRef: base, draft: 'worktree' });
  assert.ok(noGuideDraft.data.unexplained.some(u => u.path === 'scripts/run.sh' && u.side === 'after'));
  assert.ok(noGuideDraft.data.unexplained.some(u => u.path === 'scripts/run.sh' && u.side === 'before'));
  assert.equal(noGuideDraft.diagnostics.some(d => d.code === 'coverage.pending'), false);
  git(dir, ['checkout', '--', 'scripts/run.sh']);

  // G17: Test-only PR explaining tests/smoke.js must pass CI with zero ref.obsolete errors!
  git(dir, ['checkout', '-b', 'feat/test-only']);
  writeRepoFile(dir, 'tests/smoke.js', 'assert(true);\n');
  git(dir, ['add', 'tests/smoke.js']);
  git(dir, ['commit', '-m', 'add smoke test']);
  const smokeSel = selectFromGit({ cwd: dir, repo: 'app', revision: 'HEAD', side: 'after', path: 'tests/smoke.js', firstLine: 1, lastLine: 1, symbol: null });
  const testOnlyGuide = {
    schemaVersion: 1,
    id: 'smoke-pr',
    changeId: 'smoke-pr',
    repo: 'app',
    title: 'Smoke test',
    purpose: 'Add smoke test.',
    comparison: { base },
    entry: 's1',
    refs: {
      r1: { path: 'tests/smoke.js', symbol: null, before: null, after: { blob: smokeSel.selection.blob, lines: [1, 1], anchor: smokeSel.selection.anchor } },
    },
    steps: [{ id: 's1', title: 'Smoke', refs: ['r1'] }],
  };
  writeRepoFile(dir, '.newview/reviews/smoke-pr.newview.yaml', stringifyCompactYaml(testOnlyGuide));
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'add guide']);
  const g17Res = runCheck({ cwd: dir, env: 'ci', baseRef: base, headRef: 'HEAD', policyRef: base });
  assert.equal(g17Res.status, 'ok', JSON.stringify(g17Res.diagnostics));
  assert.equal(g17Res.diagnostics.some(d => d.code === 'ref.obsolete'), false);

  // G02 overlapping rules: tests/gen/out.js matches BOTH test (first!) and regenerated (second!) -> steps: [] allowed!
  git(dir, ['checkout', base]);
  git(dir, ['checkout', '-b', 'feat/regen-overlap']);
  writeRepoFile(dir, 'tests/gen/out.js', 'export const gen = 1;\n');
  const zeroGuide = {
    schemaVersion: 1,
    id: 'regen-overlap',
    changeId: 'regen-overlap',
    repo: 'app',
    title: 'Regen',
    purpose: 'Regenerated test fixture.',
    comparison: { base },
    steps: [],
  };
  writeRepoFile(dir, '.newview/reviews/regen-overlap.newview.yaml', stringifyCompactYaml(zeroGuide));
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'regen']);
  const overlapRes = runCheck({ cwd: dir, env: 'ci', baseRef: base, headRef: 'HEAD', policyRef: base });
  assert.equal(overlapRes.status, 'ok', JSON.stringify(overlapRes.diagnostics));

  // G02 per-side rename: move tests/old.js -> src/new.js editing line 1
  git(dir, ['checkout', base]);
  git(dir, ['checkout', '-b', 'feat/test-to-prod']);
  mkdirSync(join(dir, 'src'), { recursive: true });
  git(dir, ['mv', 'tests/old.js', 'src/new.js']);
  writeRepoFile(dir, 'src/new.js', 'const t = 99;\nconst keep = 2;\nconst keep2 = 3;\nconst keep3 = 4;\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'move test to prod']);
  const prodSel = selectFromGit({ cwd: dir, repo: 'app', revision: 'HEAD', side: 'after', path: 'src/new.js', firstLine: 1, lastLine: 1, symbol: null });
  const oldOid = git(dir, ['rev-parse', `${base}:tests/old.js`]);
  const newOid = git(dir, ['rev-parse', 'HEAD:src/new.js']);
  const moveGuide = {
    schemaVersion: 1,
    id: 'test-to-prod',
    changeId: 'test-to-prod',
    repo: 'app',
    title: 'Move to prod',
    purpose: 'Promote helper to src.',
    comparison: { base },
    entry: 's1',
    refs: {
      mv: { kind: 'file', change: 'rename', before: { path: 'tests/old.js', mode: '100644', object: oldOid }, after: { path: 'src/new.js', mode: '100644', object: newOid } },
      ed: { path: 'src/new.js', symbol: null, before: null, after: { blob: prodSel.selection.blob, lines: [1, 1], anchor: prodSel.selection.anchor } },
    },
    steps: [{ id: 's1', title: 'Move & edit', refs: ['mv', 'ed'] }],
  };
  writeRepoFile(dir, '.newview/reviews/test-to-prod.newview.yaml', stringifyCompactYaml(moveGuide));
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'guide']);
  const g02Res = runCheck({ cwd: dir, env: 'ci', baseRef: base, headRef: 'HEAD', policyRef: base });
  assert.equal(g02Res.status, 'ok', JSON.stringify(g02Res.diagnostics));

  // G06: PR-added file authored as old-added.js then renamed to new-added.js in next push resolves cleanly!
  git(dir, ['checkout', base]);
  git(dir, ['checkout', '-b', 'feat/rename-after-author']);
  writeRepoFile(dir, 'src/old-added.js', 'export const added = 42;\n');
  git(dir, ['add', 'src/old-added.js']);
  git(dir, ['commit', '-m', 'add old-added']);
  const authoredRev = resolveCommit(dir, 'HEAD');
  const oldAddedSel = selectFromGit({ cwd: dir, repo: 'app', revision: authoredRev, side: 'after', path: 'src/old-added.js', firstLine: 1, lastLine: 1, symbol: null });
  const g06Guide = {
    schemaVersion: 1,
    id: 'g06-guide',
    changeId: 'g06-guide',
    repo: 'app',
    title: 'Rename after authoring',
    purpose: 'Track added file across push rename.',
    comparison: { base },
    entry: 's1',
    refs: {
      r1: {
        path: 'src/old-added.js',
        symbol: null,
        before: null,
        after: { blob: oldAddedSel.selection.blob, revision: authoredRev, lines: [1, 1], anchor: oldAddedSel.selection.anchor },
      },
    },
    steps: [{ id: 's1', title: 'Added', refs: ['r1'] }],
  };
  writeRepoFile(dir, '.newview/reviews/g06-guide.newview.yaml', stringifyCompactYaml(g06Guide));
  git(dir, ['mv', 'src/old-added.js', 'src/new-added.js']);
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'rename added file']);
  const g06Res = runCheck({ cwd: dir, env: 'ci', baseRef: base, headRef: 'HEAD', policyRef: base });
  assert.equal(g06Res.status, 'ok', JSON.stringify(g06Res.diagnostics));

  // G08: Ordinary CI rejects a new guide sharing an existing guide's ID!
  const dupBase = resolveCommit(dir, 'HEAD');
  git(dir, ['checkout', '-b', 'feat/dup-id']);
  writeRepoFile(dir, '.newview/reviews/g06-guide-copy.newview.yaml', stringifyCompactYaml(g06Guide));
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'colliding guide id']);
  const dupCiRes = runCheck({ cwd: dir, env: 'ci', baseRef: dupBase, headRef: 'HEAD', policyRef: dupBase });
  assert.equal(dupCiRes.status, 'failed');
  assert.ok(dupCiRes.diagnostics.some(d => d.code === 'guide.duplicate-id'));

  // G09: Competing local branches (main vs trunk) with no remote symbolic HEAD must NOT assume main is default!
  const g09Dir = initRepo(t);
  writeRepoFile(g09Dir, '.newview/reviews/shared.newview.yaml', stringifyCompactYaml({
    schemaVersion: 1, id: 'shared', changeId: 'c1', repo: 'app', title: 'On main', purpose: 'Main.', comparison: { base: '1'.repeat(40) }, steps: [],
  }));
  git(g09Dir, ['add', '.']);
  git(g09Dir, ['commit', '-m', 'main guide']);
  git(g09Dir, ['checkout', '-b', 'trunk']);
  writeRepoFile(g09Dir, '.newview/reviews/shared.newview.yaml', stringifyCompactYaml({
    schemaVersion: 1, id: 'shared', changeId: 'c1', repo: 'app', title: 'On trunk', purpose: 'Trunk.', comparison: { base: '1'.repeat(40) }, steps: [],
  }));
  git(g09Dir, ['add', '.']);
  git(g09Dir, ['commit', '-m', 'trunk guide']);
  const g09Cands = discoverLocalParticipantGuide(g09Dir, 'shared', { expectedRepo: 'app' });
  assert.equal(g09Cands.length, 2);
  assert.ok(g09Cands.every(c => c.fromDefaultBranch === false));
});

test('Round 2 git regressions: #03 merge queue cross-guide relatedFlows + integration edit, G07 local criss-cross merge bases', t => {
  const dir = initRepo(t);
  writeRepoFile(dir, 'src/f1.ts', 'export const f1 = 1;\n');
  writeRepoFile(dir, 'src/f2.ts', 'export const f2 = 1;\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'base']);
  const base = resolveCommit(dir, 'HEAD');

  // PR 1
  git(dir, ['checkout', '-b', 'mq-pr-1']);
  writeRepoFile(dir, 'src/f1.ts', 'export const f1 = 2;\n');
  git(dir, ['add', 'src/f1.ts']);
  git(dir, ['commit', '-m', 'pr1']);
  const s1b = selectFromGit({ cwd: dir, repo: 'app', revision: base, side: 'before', path: 'src/f1.ts', firstLine: 1, lastLine: 1, symbol: null });
  const s1a = selectFromGit({ cwd: dir, repo: 'app', revision: 'HEAD', side: 'after', path: 'src/f1.ts', firstLine: 1, lastLine: 1, symbol: null });
  writeRepoFile(dir, '.newview/reviews/pr-1.newview.yaml', stringifyCompactYaml({
    schemaVersion: 1, id: 'pr-1', changeId: 'pr-1', repo: 'app', title: 'PR 1', purpose: 'PR 1.', comparison: { base },
    entry: 's1',
    refs: { r1: { path: 'src/f1.ts', symbol: null, before: { blob: s1b.selection.blob, lines: [1, 1], anchor: s1b.selection.anchor }, after: { blob: s1a.selection.blob, lines: [1, 1], anchor: s1a.selection.anchor } } },
    steps: [{ id: 's1', title: 'S1', refs: ['r1'] }],
  }));
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'pr1 guide']);
  const pr1Head = resolveCommit(dir, 'HEAD');

  // PR 2
  git(dir, ['checkout', base]);
  git(dir, ['checkout', '-b', 'mq-pr-2']);
  writeRepoFile(dir, 'src/f2.ts', 'export const f2 = 2;\n');
  git(dir, ['add', 'src/f2.ts']);
  git(dir, ['commit', '-m', 'pr2']);
  const s2b = selectFromGit({ cwd: dir, repo: 'app', revision: base, side: 'before', path: 'src/f2.ts', firstLine: 1, lastLine: 1, symbol: null });
  const s2a = selectFromGit({ cwd: dir, repo: 'app', revision: 'HEAD', side: 'after', path: 'src/f2.ts', firstLine: 1, lastLine: 1, symbol: null });
  const pr2Guide = {
    schemaVersion: 1, id: 'pr-2', changeId: 'pr-2', repo: 'app', title: 'PR 2', purpose: 'PR 2.', comparison: { base },
    entry: 's2',
    refs: { r2: { path: 'src/f2.ts', symbol: null, before: { blob: s2b.selection.blob, lines: [1, 1], anchor: s2b.selection.anchor }, after: { blob: s2a.selection.blob, lines: [1, 1], anchor: s2a.selection.anchor } } },
    steps: [{ id: 's2', title: 'S2', refs: ['r2'] }],
  };
  writeRepoFile(dir, '.newview/reviews/pr-2.newview.yaml', stringifyCompactYaml(pr2Guide));
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'pr2 guide']);
  const pr2Head = resolveCommit(dir, 'HEAD');

  // Combined merge-queue head with a broken relatedFlows cross-guide link AND an extra uncovered integration edit!
  git(dir, ['checkout', '-b', 'mq-combined', pr1Head]);
  git(dir, ['merge', '--no-ff', '-m', 'merge pr2', pr2Head]);
  pr2Guide.steps[0].relatedFlows = [{ repo: 'app', guide: 'pr-1', flow: 'nonexistent-flow' }];
  writeRepoFile(dir, '.newview/reviews/pr-2.newview.yaml', stringifyCompactYaml(pr2Guide));
  writeRepoFile(dir, 'src/integration-only.ts', 'export const extra = 999;\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'broken cross-guide + uncovered integration edit']);
  const groupHead = resolveCommit(dir, 'HEAD');

  const mqRes = runMergeQueueCheck(dir, base, groupHead, base, {
    participants: [
      { repo: 'app', number: 1, base, head: pr1Head, guide: 'pr-1' },
      { repo: 'app', number: 2, base, head: pr2Head, guide: 'pr-2' },
    ],
  });
  assert.equal(mqRes.status, 'failed');
  assert.ok(mqRes.diagnostics.some(d => d.code === 'merge-queue.cross-guide-broken' && d.path?.endsWith('pr-2.newview.yaml')));
  assert.ok(mqRes.diagnostics.some(d => d.code === 'coverage.pending'));
  assert.ok(mqRes.data.unexplained.some(u => u.path === 'src/integration-only.ts'));

  // G07: Criss-cross multiple best merge bases fail consistently in local env as well as CI
  const ccDir = initRepo(t);
  writeRepoFile(ccDir, 'a.txt', '0\n');
  git(ccDir, ['add', '.']);
  git(ccDir, ['commit', '-m', 'root']);
  git(ccDir, ['checkout', '-b', 'b1']);
  writeRepoFile(ccDir, 'b1.txt', '1\n');
  git(ccDir, ['add', '.']);
  git(ccDir, ['commit', '-m', 'c1']);
  const c1 = resolveCommit(ccDir, 'HEAD');
  git(ccDir, ['checkout', 'main']);
  git(ccDir, ['checkout', '-b', 'b2']);
  writeRepoFile(ccDir, 'b2.txt', '2\n');
  git(ccDir, ['add', '.']);
  git(ccDir, ['commit', '-m', 'c2']);
  const c2 = resolveCommit(ccDir, 'HEAD');
  git(ccDir, ['checkout', 'b1']);
  git(ccDir, ['merge', '--no-ff', '-m', 'm1', c2]);
  const m1 = resolveCommit(ccDir, 'HEAD');
  git(ccDir, ['checkout', 'b2']);
  git(ccDir, ['merge', '--no-ff', '-m', 'm2', c1]);
  const m2 = resolveCommit(ccDir, 'HEAD');
  const localAmbig = runCheck({ cwd: ccDir, env: 'local', baseRef: m1, headRef: m2, policyRef: m1 });
  assert.equal(localAmbig.status, 'input-error');
  assert.equal(localAmbig.exitCode, 2);
  assert.ok(localAmbig.diagnostics.some(d => d.code === 'git.ambiguous-merge-base'));
});

test('Wave 2 git security & optimizations: runner cwd confinement, 64 KiB redactor lookahead, StringDecoder UTF-8 pipes, worktree read confinement, leading-dash guards, reftable, GIT_OPTIONAL_LOCKS=0, single-spawn remotes, linked worktree submodules, async inventory diff, LineIntervalSet, and 0-guide verify-files', async t => {
  const parent = mkdtempSync(join(tmpdir(), 'nv-git-w2-'));
  t.after(() => {
    try {
      rmSync(join(parent, 'repo-junction'), { recursive: true, force: true });
    } catch {
      // Ignore
    }
    try {
      rmSync(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Best-effort Windows temp cleanup
    }
  });
  const outsideDir = join(parent, 'outside');
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(outsideDir, 'secret.yaml'), 'schemaVersion: 1\n', 'utf8');

  const repoDir = join(parent, 'repo');
  mkdirSync(repoDir, { recursive: true });
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'core.autocrlf', 'false']);
  writeRepoFile(repoDir, 'src/a.ts', 'export const a = 1;\n');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'init']);
  const base = resolveCommit(repoDir, 'HEAD');

  // 1. [CRITICAL] LocalTestRunner CWD confinement on diagnostic, command step, and readiness probe (including symlink/junction escape)
  let hasOutsideJunction = false;
  const escapeLink = join(repoDir, 'escape-dir');
  try {
    symlinkSync(outsideDir, escapeLink, process.platform === 'win32' ? 'junction' : 'dir');
    hasOutsideJunction = true;
  } catch {
    // Optional if platform forbids directory link creation
  }
  const runner = new LocalTestRunner();
  t.after(async () => {
    await runner.stopControlledServices();
  });

  const sentinelDiag = join(outsideDir, 'pwned-diag.txt');
  const diagDotDot = await runner.runDiagnosticCommand(
    { id: 'd1', run: `node -e "require('fs').writeFileSync('pwned-diag.txt','x')"`, cwd: '../outside' },
    repoDir,
    { isTrusted: true },
  );
  assert.equal(diagDotDot.ok, false);
  assert.equal(existsSync(sentinelDiag), false, 'runDiagnosticCommand must block ../outside before spawn()');

  if (hasOutsideJunction) {
    const diagSym = await runner.runDiagnosticCommand(
      { id: 'd2', run: `node -e "require('fs').writeFileSync('pwned-diag.txt','x')"`, cwd: 'escape-dir' },
      repoDir,
      { isTrusted: true },
    );
    assert.equal(diagSym.ok, false);
    assert.equal(existsSync(sentinelDiag), false, 'runDiagnosticCommand must block escaping symlink/junction before spawn()');
  }

  const sentinelStep = join(outsideDir, 'pwned-step.txt');
  const escapePlan = {
    planId: 'p1',
    scenario: 's1',
    prerequisites: [],
    steps: [
      {
        key: 'g:cmd',
        groupId: 'g',
        actionId: 'cmd',
        repo: 'app',
        cwd: repoDir,
        requires: [],
        kind: 'command',
        catalogId: 'build',
        resolvedCommand: `node -e "require('fs').writeFileSync('pwned-step.txt','x')"`,
        commandCwd: hasOutsideJunction ? 'escape-dir' : '../outside',
        needs: [],
        missingPrerequisites: [],
        changedInPr: [],
        definitionChangedInPr: false,
        definitionChangedPaths: [],
        isExternalCheckout: false,
        workingTreeDiffersFromReviewed: false,
      },
      {
        key: 'g:svc',
        groupId: 'g',
        actionId: 'svc',
        repo: 'app',
        cwd: repoDir,
        requires: [],
        kind: 'service',
        catalogId: 'serve',
        resolvedCommand: `node -e "setTimeout(()=>{}, 5000)"`,
        needs: [],
        missingPrerequisites: [],
        ready: { command: 'probe', timeoutSeconds: 3 },
        readyCommand: {
          id: 'probe',
          run: `node -e "require('fs').writeFileSync('pwned-step.txt','x')"`,
          cwd: hasOutsideJunction ? 'escape-dir' : '../outside',
        },
        changedInPr: [],
        definitionChangedInPr: false,
        definitionChangedPaths: [],
        isExternalCheckout: false,
        workingTreeDiffersFromReviewed: false,
      },
    ],
    allRecipeSteps: {},
    inlineActions: [],
    inlineInstructions: [],
    linkedPlans: [],
    diagnostics: [],
    hasGraphError: false,
  };
  const stepRunRes = await runner.runSteps(escapePlan, ['g:cmd', 'g:svc'], { isTrusted: true });
  assert.equal(stepRunRes.ok, false);
  assert.equal(stepRunRes.states['g:cmd'].status, 'failed');
  assert.equal(stepRunRes.states['g:svc'].status, 'failed');
  assert.equal(existsSync(sentinelStep), false, 'Step & readiness probe must block escaping cwd before spawn()');
  await runner.stopControlledServices();

  // 2. [HIGH] 1 KiB sliding lookahead window across 64 KiB boundary + [MEDIUM] StringDecoder split multibyte UTF-8
  const jwtSecret = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
  const assignedSecret = 'MyHighEntropySecretValue_1234567890AbCdEf';
  const boundaryScript = join(repoDir, 'emit-boundary.mjs');
  writeFileSync(
    boundaryScript,
    [
      `const jwt = ${JSON.stringify(jwtSecret)};`,
      `const sec = ${JSON.stringify(assignedSecret)};`,
      // Split 1: >64 KiB chunk ending right after ' Bearer ' triggers MAX_PENDING_LINE_BYTES flush; JWT arrives in next chunk
      `process.stdout.write('A'.repeat(66000) + ' Bearer ');`,
      `await new Promise(r => setTimeout(r, 20));`,
      `process.stdout.write(jwt + '\\n');`,
      // Split 2: >64 KiB chunk ending right after ' api_key = "' triggers MAX_PENDING_LINE_BYTES flush; secret arrives in next chunk
      `process.stdout.write('B'.repeat(66000) + ' api_key = "');`,
      `await new Promise(r => setTimeout(r, 20));`,
      `process.stdout.write(sec + '"\\n');`,
      // Split 3: ' Bearer <jwt>' straddling rawCut (pending.length - 1024) inside a >64 KiB non-newline chunk
      `process.stdout.write('C'.repeat(65504) + ' Bearer ' + jwt + ' ' + 'D'.repeat(950) + '\\n');`,
      // Split 4: 4-byte UTF-8 rocket emoji split mid-codepoint across two Buffer writes
      `process.stdout.write(Buffer.from([0x55, 0x54, 0x46, 0x38, 0x3a, 0xf0, 0x9f]));`,
      `await new Promise(r => setTimeout(r, 20));`,
      `process.stdout.write(Buffer.from([0x9a, 0x80, 0x0a]));`,
    ].join('\n'),
    'utf8',
  );
  t.after(() => rmSync(boundaryScript, { force: true }));

  const streamRes = await runner.runStandaloneCommand({
    scopeKey: 'w2-stream',
    key: 'boundary-check',
    command: `"${process.execPath}" "${boundaryScript}"`,
    cwd: repoDir,
    isTrusted: true,
    maxLogLines: 50,
  });
  assert.equal(streamRes.ok, true, JSON.stringify(streamRes.state));
  const combinedLogs = streamRes.state.outputTail.join('\n');
  assert.equal(combinedLogs.includes(jwtSecret), false, 'Split 64 KiB Bearer JWT MUST be redacted');
  assert.equal(combinedLogs.includes(assignedSecret), false, 'Split 64 KiB api_key assignment MUST be redacted');
  assert.ok(combinedLogs.includes('[REDACTED]'), 'Expected [REDACTED] marker in streamed logs');
  assert.ok(combinedLogs.includes('UTF8:🚀'), `Expected clean StringDecoder emoji without U+FFFD, got: ${combinedLogs.slice(-40)}`);
  assert.equal(combinedLogs.includes('\uFFFD'), false);

  // 3. [HIGH] Working-tree file read confinement (blocking ../, escaping symlinks, dangling symlinks; preserving symlinked cwd root per R321)
  assert.equal(readConfinedWorkingFile(repoDir, '../outside/secret.yaml').blocked, true);
  if (hasOutsideJunction) {
    assert.equal(readConfinedWorkingFile(repoDir, 'escape-dir/secret.yaml').blocked, true);
    const blockedCheck = runCheck({
      cwd: repoDir,
      env: 'local',
      baseRef: base,
      draft: 'worktree',
      guidePath: 'escape-dir/secret.yaml',
    });
    assert.equal(blockedCheck.status, 'input-error');
    assert.equal(blockedCheck.exitCode, 2);

    const blockedPlan = resolveLocalPlan({
      originRepo: 'app',
      originGuide: {
        schemaVersion: 1,
        id: 'g',
        changeId: 'g',
        repo: 'app',
        title: 'T',
        purpose: 'P',
        comparison: { base },
        steps: [],
      },
      plan: {
        id: 'p',
        scenario: 'sc',
        setup: { template: { repo: 'app', path: 'escape-dir/secret.yaml' }, select: ['g'] },
      },
      repoCwds: { app: repoDir },
      reviewedCommits: {},
      allowDraftDiskReads: true,
      staticOnly: true,
    });
    assert.ok(
      blockedPlan.diagnostics.some(d => d.code === 'setup.template-invalid' && /escaping repository root/i.test(d.message)),
      JSON.stringify(blockedPlan.diagnostics),
    );
  }

  // R321: Symlinked/junctioned repository root itself IS allowed
  const junctionRoot = join(parent, 'repo-junction');
  let rootJunctionCreated = false;
  try {
    symlinkSync(repoDir, junctionRoot, process.platform === 'win32' ? 'junction' : 'dir');
    rootJunctionCreated = true;
  } catch {
    // Optional
  }
  if (rootJunctionCreated) {
    const viaJunction = readConfinedWorkingFile(junctionRoot, 'src/a.ts');
    assert.equal(viaJunction.ok, true);
    assert.equal(viaJunction.bytes.toString('utf8'), 'export const a = 1;\n');
    const polViaJunction = resolvePolicyFromRepo({ cwd: junctionRoot, allowDisk: true });
    assert.equal(polViaJunction.diagnostics.length, 0);
  }

  // 4. [HIGH] Leading `-` option injection rejected across packages/git
  assert.equal(resolveCommit(repoDir, '--all'), null);
  assert.equal(resolveCommit(repoDir, '-n'), null);
  assert.deepEqual(resolveMergeBase(repoDir, '--all', base), { bases: [], unique: null });
  assert.equal(readTreeEntry(repoDir, '--all', 'src/a.ts'), null);
  assert.equal(isCommitReachableFromRetainedRefs(repoDir, '--all'), false);
  assert.throws(() => computeTreeInventoryDiff(repoDir, '--all', base), /Invalid revision/);
  await assert.rejects(() => computeTreeInventoryDiffAsync(repoDir, base, '--all'), /Invalid revision/);

  // 5. [HIGH] Git 2.45+ reftable support: tables.list stat signature & inspectActiveBranchGuides fallback
  const sigBefore = getGitMetaRefsSigFast(repoDir);
  mkdirSync(join(repoDir, '.git', 'reftable'), { recursive: true });
  writeFileSync(join(repoDir, '.git', 'reftable', 'tables.list'), '000000000001-000000000001-deadbeef.ref\n', 'utf8');
  const sigAfter = getGitMetaRefsSigFast(repoDir);
  assert.notEqual(sigAfter, sigBefore, 'getGitMetaRefsSigFast must incorporate reftable/tables.list');
  rmSync(join(repoDir, '.git', 'reftable'), { recursive: true, force: true });

  // Test real --ref-format=reftable repository when supported by installed Git
  const reftableDir = join(parent, 'reftable-repo');
  mkdirSync(reftableDir, { recursive: true });
  const tryReftable = spawnSync('git', ['init', '--ref-format=reftable', '-b', 'main'], {
    cwd: reftableDir,
    env: fixtureGitEnv(),
    encoding: 'utf8',
  });
  if (tryReftable.status === 0) {
    git(reftableDir, ['config', 'core.autocrlf', 'false']);
    writeRepoFile(reftableDir, 'a.txt', '1\n');
    git(reftableDir, ['add', '.']);
    git(reftableDir, ['commit', '-m', 'base']);
    git(reftableDir, ['checkout', '-b', 'feat/reftable']);
    writeRepoFile(reftableDir, '.newview/reviews/rt.newview.yaml', 'schemaVersion: 1\n');
    git(reftableDir, ['add', '.']);
    git(reftableDir, ['commit', '-m', 'add guide on reftable']);
    const inspected = inspectActiveBranchGuides(reftableDir, '.newview/reviews', 'main');
    assert.equal(inspected.activeBranchPaths.has('.newview/reviews/rt.newview.yaml'), true);
    const tsMap = await collectGuideLastTouchedTimestampsAsync(reftableDir, '.newview/reviews', [
      '.newview/reviews/rt.newview.yaml',
    ]);
    assert.equal(tsMap.has('.newview/reviews/rt.newview.yaml'), true);
  }

  // 6. [MEDIUM] GIT_OPTIONAL_LOCKS=0 default on read-only Profile B env vs allowOptionalLocks: true
  assert.equal(buildUserWorktreeGitEnv().GIT_OPTIONAL_LOCKS, '0');
  assert.equal(buildUserWorktreeGitEnv(undefined, { allowOptionalLocks: true }).GIT_OPTIONAL_LOCKS, undefined);

  // 7. Single-spawn getRepoRemotes
  git(repoDir, ['remote', 'add', 'origin', 'https://github.com/acme/one.git']);
  git(repoDir, ['remote', 'add', 'upstream', 'https://github.com/acme/two.git']);
  git(repoDir, ['remote', 'add', 'mirror', 'git@github.com:acme/three.git']);
  resetGitSpawnCount();
  const remotes = getRepoRemotes(repoDir);
  assert.equal(getGitSpawnCount(), 1, 'getRepoRemotes must resolve all remotes in a single git config spawn');
  assert.equal(remotes.length, 3);

  // 8. Linked worktree submodule detection via <commonGitDir>/modules
  const subOrigin = initRepo(t);
  writeRepoFile(subOrigin, 'mod.txt', 'v1\n');
  git(subOrigin, ['add', '.']);
  git(subOrigin, ['commit', '-m', 'sub v1']);
  const subV1 = resolveCommit(subOrigin, 'HEAD');
  writeRepoFile(subOrigin, 'mod.txt', 'v2\n');
  git(subOrigin, ['add', '.']);
  git(subOrigin, ['commit', '-m', 'sub v2']);

  mkdirSync(join(repoDir, '.git', 'modules', 'sub-dummy'), { recursive: true });
  git(repoDir, ['update-index', '--add', '--cacheinfo', `160000,${subV1},sub-dummy`]);
  git(repoDir, ['commit', '-m', 'add gitlink without .gitmodules']);
  const linkedWt = join(parent, 'linked-wt');
  git(repoDir, ['worktree', 'add', '-b', 'wt-branch', linkedWt, 'HEAD']);
  git(parent, ['clone', subOrigin, join(linkedWt, 'sub-dummy')]);
  const wtStatus = getWorktreeStatus(linkedWt);
  assert.equal(wtStatus.ok, true);
  assert.deepEqual(wtStatus.dirtySubmodules, ['sub-dummy'], 'Linked worktree must detect dirty submodule via <commonGitDir>/modules');

  // 9. True async computeTreeInventoryDiffAsync + computeCommitDiffAsync
  writeRepoFile(repoDir, 'src/a.ts', 'export const a = 2;\nexport const b = 3;\n');
  if (hasOutsideJunction) rmSync(escapeLink, { recursive: true, force: true });
  git(repoDir, ['add', 'src/a.ts']);
  git(repoDir, ['commit', '-m', 'update a']);
  const head2 = resolveCommit(repoDir, 'HEAD');
  const asyncDiff = await computeCommitDiffAsync(repoDir, 'app', base, head2);
  const syncDiff = computeCommitDiff(repoDir, 'app', base, head2);
  assert.equal(asyncDiff.files.length, syncDiff.files.length);
  assert.deepEqual(asyncDiff.files[0].hunks, syncDiff.files[0].hunks);

  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(() => computeTreeInventoryDiffAsync(repoDir, base, head2, { signal: preAborted.signal }));

  // 10. Compact LineIntervalSet & FileSideIntervals arithmetic on 200k-line ranges
  const largeSet = new LineIntervalSet();
  assert.equal(largeSet.addRangeCountNew(1, 200_000), 200_000);
  assert.equal(largeSet.addRangeCountNew(50_000, 250_000), 50_000);
  assert.deepEqual(largeSet.toRanges(), [[1, 250_000]]);
  const excl = LineIntervalSet.fromRange(100_001, 200_000);
  const remaining = largeSet.subtract(excl);
  assert.deepEqual(remaining.toRanges(), [
    [1, 100_000],
    [200_001, 250_000],
  ]);
  assert.equal(remaining.countLines(), 150_000);
  const fsIntervals = new FileSideIntervals();
  assert.equal(fsIntervals.getOrCreate('src/big.ts', 'after').addRangeIntersectionCountNew(remaining, 99_990, 200_010), 21);

  // 11. scripts/verify-files.mjs validates .newview/config.yaml and .newview/locks/*.yaml cleanly with 0 guides
  const zeroGuidesRepo = join(parent, 'zero-guides-repo');
  mkdirSync(join(zeroGuidesRepo, '.newview', 'locks'), { recursive: true });
  mkdirSync(join(zeroGuidesRepo, '.newview', 'reviews'), { recursive: true });
  const repoRootPath = fileURLToPath(new URL('../../..', import.meta.url));
  writeFileSync(
    join(zeroGuidesRepo, '.newview', 'config.yaml'),
    readFileSync(join(repoRootPath, '.newview', 'config.yaml')),
  );
  writeFileSync(
    join(zeroGuidesRepo, '.newview', 'locks', 'builtin-v1.yaml'),
    readFileSync(join(repoRootPath, '.newview', 'locks', 'builtin-v1.yaml')),
  );
  const verifyScriptPath = join(repoRootPath, 'scripts', 'verify-files.mjs');
  const zeroArgRun = spawnSync(process.execPath, [verifyScriptPath], { cwd: zeroGuidesRepo, encoding: 'utf8' });
  assert.equal(zeroArgRun.status, 0, `Expected 0-guide verify-files to exit 0:\n${zeroArgRun.stderr}`);
  assert.match(zeroArgRun.stdout, /Verified config:/);
  assert.match(zeroArgRun.stdout, /Verified lock:/);

  const unmatchedGlobRun = spawnSync(
    process.execPath,
    [verifyScriptPath, 'guide', '.newview/reviews/*.newview.yaml'],
    { cwd: zeroGuidesRepo, encoding: 'utf8' },
  );
  assert.equal(unmatchedGlobRun.status, 0, `Expected unmatched guide glob to exit 0:\n${unmatchedGlobRun.stderr}`);

  // 12. GitBatchSession rejects leading-hyphen specs in both batch and newline-unsafe fallback paths
  const { session: batchSess } = acquireGitBatchSession({ cwd: repoDir, ephemeral: true });
  try {
    const checked = await batchSess.checkObjects(['-t\nHEAD', '--batch', '-e', 'HEAD']);
    assert.equal(checked.has('-t\nHEAD'), false);
    assert.equal(checked.has('--batch'), false);
    assert.equal(checked.has('-e'), false);
    assert.equal(checked.has('HEAD'), true);
    const blobs = await batchSess.readBlobs(['-p', '--batch', '-t\nHEAD']);
    assert.equal(blobs.size, 0);
  } finally {
    batchSess.dispose();
  }
});
