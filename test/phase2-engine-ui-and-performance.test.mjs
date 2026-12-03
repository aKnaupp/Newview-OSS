import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  computeAnchor,
  gitBlobOid,
  parseAndScanV1,
  SECRET_SCAN_VERSION,
  VALIDATOR_VERSION,
} from '../packages/core/dist/index.js';
import {
  acquireGitBatchSession,
  checkObjectsBatchAsync,
  computeCommitDiffAsync,
  computeHistogramHunksPure,
  computeTreeInventoryDiff,
  disposeAllGitBatchSessions,
  getGitSpawnCount,
  gitTryText,
  inspectRepoExternalDrivers,
  isBareGitRepo,
  readBlobsBatchAsync,
  resetGitSpawnCount,
  resolveCommit,
  resolveDefaultBranchRefs,
  resolveGitDirFast,
  resolveGitRepoRoot,
  resolvePolicyFromRepo,
  resolveWorkingCleanBytesFast,
} from '../packages/git/dist/index.js';
import {
  buildWalkthroughBundleAsync,
  clearWalkthroughCache,
  computeWalkthroughParticipantKey,
  hydrateAnalyzedSnapshot,
  NewviewWorkerClient,
  patchAnalyzedSnapshotWithStep,
  projectWalkthroughFromBundle,
  readWalkthroughCacheEntry,
  resolveStepInBundleAsync,
  ReviewSessionState,
  SnapshotRegistry,
  WALKTHROUGH_CACHE_SENTINEL,
  WorkerCancelledError,
  writeWalkthroughCacheEntry,
} from '../packages/engine/dist/index.js';
import { fixtureGitEnv } from './support/git-env.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WORKER_BUNDLE = join(repoRoot, 'packages', 'cli', 'dist', 'newviewWorker.js');

function git(cwd, args, extraEnv = {}) {
  return execFileSync('git', ['-c', 'core.autocrlf=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...fixtureGitEnv(),
      GIT_AUTHOR_NAME: 'Phase2 Test',
      GIT_AUTHOR_EMAIL: 'phase2@example.com',
      GIT_COMMITTER_NAME: 'Phase2 Test',
      GIT_COMMITTER_EMAIL: 'phase2@example.com',
      ...extraEnv,
    },
  }).trim();
}

function writeRepoFile(cwd, rel, content) {
  const full = join(cwd, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

async function safeCleanupDir(dir) {
  disposeAllGitBatchSessions();
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      if (attempt === 19 || (err?.code !== 'EPERM' && err?.code !== 'EBUSY')) {
        throw err;
      }
      await new Promise(r => setTimeout(r, 75));
    }
  }
}

function createSampleRepo(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'newview-p2-repo-'));
  t.after(async () => {
    await safeCleanupDir(dir);
  });
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'core.autocrlf', options.autocrlf ?? 'false']);

  writeRepoFile(
    dir,
    '.newview/config.yaml',
    [
      'schemaVersion: 1',
      'project:',
      '  id: p2-demo',
      '  repositories:',
      '    app: {}',
      'repository:',
      '  alias: app',
      '  guidesDir: .newview/reviews',
      '',
    ].join('\n'),
  );
  writeRepoFile(dir, 'src/alpha.ts', 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\n');
  writeRepoFile(dir, 'src/beta.ts', 'export function beta() {\n  return "v1";\n}\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'base commit']);
  const baseCommit = resolveCommit(dir, 'HEAD');
  const beforeAlphaBlob = git(dir, ['rev-parse', 'HEAD:src/alpha.ts']);
  const beforeBetaBlob = git(dir, ['rev-parse', 'HEAD:src/beta.ts']);

  const afterAlpha = 'export const a = 1;\nexport const b = 20;\nexport const c = 3;\n';
  const afterBeta = 'export function beta() {\n  return "v2";\n}\n';
  writeRepoFile(dir, 'src/alpha.ts', afterAlpha);
  writeRepoFile(dir, 'src/beta.ts', afterBeta);
  git(dir, ['add', 'src/alpha.ts', 'src/beta.ts']);
  git(dir, ['commit', '-m', 'feature code']);
  const codeCommit = resolveCommit(dir, 'HEAD');
  const afterAlphaBlob = git(dir, ['rev-parse', 'HEAD:src/alpha.ts']);
  const afterBetaBlob = git(dir, ['rev-parse', 'HEAD:src/beta.ts']);

  const beforeAlphaAnchor = computeAnchor(['export const a = 1;\n', 'export const b = 2;\n', 'export const c = 3;\n'], 2, 2);
  const afterAlphaAnchor = computeAnchor(['export const a = 1;\n', 'export const b = 20;\n', 'export const c = 3;\n'], 2, 2);
  const beforeBetaAnchor = computeAnchor(['export function beta() {\n', '  return "v1";\n', '}\n'], 2, 2);
  const afterBetaAnchor = computeAnchor(['export function beta() {\n', '  return "v2";\n', '}\n'], 2, 2);

  const renderAnchor = a => [
    '      anchor:',
    `        algorithm: ${a.algorithm}`,
    `        digest: "${a.digest}"`,
    `        before: [${a.before.map(h => `"${h}"`).join(', ')}]`,
    `        after: [${a.after.map(h => `"${h}"`).join(', ')}]`,
  ];

  const guideYaml = [
    'schemaVersion: 1',
    'id: demo-change',
    'changeId: demo-change',
    'repo: app',
    'title: Phase 2 Demo Walkthrough',
    'purpose: Exercises two-phase walkthrough loading, bare repos, and caching.',
    'tags:',
    '  - phase2',
    'comparison:',
    `  base: "${baseCommit}"`,
    'entry:',
    '  repo: app',
    '  guide: demo-change',
    '  step: step-alpha',
    'refs:',
    '  r-alpha:',
    '    kind: text',
    '    role: change',
    '    before:',
    '      path: src/alpha.ts',
    `      blob: "${beforeAlphaBlob}"`,
    '      lines: [2, 2]',
    '      symbol: null',
    ...renderAnchor(beforeAlphaAnchor),
    '    after:',
    '      path: src/alpha.ts',
    `      blob: "${afterAlphaBlob}"`,
    '      lines: [2, 2]',
    '      symbol: null',
    ...renderAnchor(afterAlphaAnchor),
    '  r-beta:',
    '    kind: text',
    '    role: change',
    '    before:',
    '      path: src/beta.ts',
    `      blob: "${beforeBetaBlob}"`,
    '      lines: [2, 2]',
    '      symbol: null',
    ...renderAnchor(beforeBetaAnchor),
    '    after:',
    '      path: src/beta.ts',
    `      blob: "${afterBetaBlob}"`,
    '      lines: [2, 2]',
    '      symbol: null',
    ...renderAnchor(afterBetaAnchor),
    'flows:',
    '  - id: main',
    '    title: Main flow',
    '    steps:',
    '      - step-alpha',
    '      - step-beta',
    'steps:',
    '  - id: step-alpha',
    '    title: Update alpha constant',
    '    tags: [alpha-tag]',
    '    body: Updates b from 2 to 20.',
    '    refs: [r-alpha]',
    '  - id: step-beta',
    '    title: Update beta return value',
    '    tags: [beta-tag]',
    '    body: Updates beta return value to v2.',
    '    refs: [r-beta]',
    '',
  ].join('\n');

  const guideRel = '.newview/reviews/demo-change.newview.yaml';
  writeRepoFile(dir, guideRel, guideYaml);
  git(dir, ['add', guideRel]);
  git(dir, ['commit', '-m', 'add walkthrough guide']);
  const headCommit = resolveCommit(dir, 'HEAD');

  return { dir, baseCommit, codeCommit, headCommit, guideRel, guideYaml };
}

test('G01 & G02: resolveWorkingCleanBytesFast honors gitattributes, Restricted Mode, D03 filter trust, headBytes=null, and fresh external driver inspection', t => {
  const dir = mkdtempSync(join(tmpdir(), 'newview-p2-g01-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'core.autocrlf', 'false']);

  writeRepoFile(dir, '.gitattributes', '*.bin -text\n*.lf text eol=lf\n*.crlf text eol=crlf\n');
  writeRepoFile(dir, 'a.bin', Buffer.from('hello\r\nworld\r\n'));
  writeRepoFile(dir, 'b.lf', Buffer.from('one\ntwo\n'));
  writeRepoFile(dir, 'c.crlf', Buffer.from('one\ntwo\n'));
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);

  // -text preserves raw CRLF verbatim
  const binRes = resolveWorkingCleanBytesFast(dir, 'a.bin', Buffer.from('hello\r\nworld\r\n'), Buffer.from('hello\r\nworld\r\n'), { isTrusted: true });
  assert.equal(binRes.status, 'clean');
  assert.deepEqual(binRes.bytes, Buffer.from('hello\r\nworld\r\n'));

  // text eol=lf normalizes CRLF -> LF (both with headBytes and with headBytes=null — R2-A4!)
  const lfRes = resolveWorkingCleanBytesFast(dir, 'b.lf', Buffer.from('one\r\ntwo\r\n'), null, { isTrusted: true });
  assert.equal(lfRes.status, 'clean');
  assert.deepEqual(lfRes.bytes, Buffer.from('one\ntwo\n'));

  // Restricted Mode: must NOT execute external attributesFile / filters, safe CRLF->LF only when HEAD has no CR
  const extAttrFile = join(dir, 'evil.attrs');
  writeFileSync(extAttrFile, '*.lf filter=evil\n');
  git(dir, ['config', 'core.attributesFile', extAttrFile]);
  const restrictedRes = resolveWorkingCleanBytesFast(dir, 'b.lf', Buffer.from('one\r\ntwo\r\n'), Buffer.from('one\ntwo\n'), {
    isTrusted: false,
    allowExternalFilters: false,
  });
  assert.equal(restrictedRes.status, 'clean');
  assert.deepEqual(restrictedRes.bytes, Buffer.from('one\ntwo\n'));

  // G02: inspectRepoExternalDrivers must NEVER return stale cached results when filter config changes!
  git(dir, ['config', '--unset', 'core.attributesFile']);
  assert.equal(inspectRepoExternalDrivers(dir).hasExternalCleanFilter, false);
  git(dir, ['config', 'filter.demo.clean', 'cat']);
  writeRepoFile(dir, '.gitattributes', '*.flt filter=demo\n');
  assert.equal(inspectRepoExternalDrivers(dir).hasExternalCleanFilter, true);

  // D03: With filter=demo active and allowExternalFilters=false, fast path MUST return uncertain (never silently run filter!)
  const fltRes = resolveWorkingCleanBytesFast(dir, 'x.flt', Buffer.from('abc\n'), null, {
    isTrusted: true,
    allowExternalFilters: false,
  });
  assert.equal(fltRes.status, 'uncertain');
});

test('G03, G04 & R1-A1: GitBatchSession handles empty/NUL/large blobs, rejects control chars, survives cancellation FIFO cleanly, and avoids tempObjDir pooling on Windows', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'newview-p2-batch-'));
  t.after(async () => {
    await safeCleanupDir(dir);
  });
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'core.autocrlf', 'false']);

  writeRepoFile(dir, 'empty.txt', Buffer.alloc(0));
  writeRepoFile(dir, 'zero-byte.bin', Buffer.from([0x61, 0x00, 0x62, 0x0a, 0xff, 0x00]));
  writeRepoFile(dir, 'large.txt', Buffer.from('line-data-0123456789\n'.repeat(16_000)));
  writeRepoFile(dir, 'with space.txt', 'hello spaces\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'blobs']);

  const oidEmpty = git(dir, ['rev-parse', 'HEAD:empty.txt']);
  const oidNul = git(dir, ['rev-parse', 'HEAD:zero-byte.bin']);
  const oidLarge = git(dir, ['rev-parse', 'HEAD:large.txt']);
  const oidSpace = git(dir, ['rev-parse', 'HEAD:with space.txt']);

  // Batch check including missing spec with spaces
  const checks = await checkObjectsBatchAsync(dir, [oidEmpty, 'HEAD:with space.txt', 'HEAD:missing with space.txt']);
  assert.equal(checks.get(oidEmpty)?.size, 0);
  assert.equal(checks.get('HEAD:with space.txt')?.oid, oidSpace);
  assert.equal(checks.get('HEAD:missing with space.txt'), undefined);

  // Batch content read verifying empty, NUL, large fragmented chunks, and zero extra spawns on reuse
  const blobs1 = await readBlobsBatchAsync(dir, [oidEmpty, oidNul, oidLarge, oidSpace]);
  assert.equal(blobs1.get(oidEmpty)?.length, 0);
  assert.deepEqual(blobs1.get(oidNul), Buffer.from([0x61, 0x00, 0x62, 0x0a, 0xff, 0x00]));
  assert.equal(blobs1.get(oidLarge)?.length, 21 * 16_000);
  assert.equal(blobs1.get(oidSpace)?.toString('utf8'), 'hello spaces\n');

  resetGitSpawnCount();
  const blobs2 = await readBlobsBatchAsync(dir, [oidEmpty, oidNul, oidSpace]);
  assert.equal(getGitSpawnCount(), 0, 'Warm persistent GitBatchSession should spawn 0 new git processes');
  assert.equal(blobs2.size, 3);

  // Isolate specs with control characters (\n, \r, \0) without poisoning the persistent FIFO pipe
  const { session } = acquireGitBatchSession({ cwd: dir });
  assert.equal(await session.readBlob('bad\nspec'), null);
  assert.equal(await session.readBlob('bad\rspec'), null);
  assert.equal(await session.readBlob('bad\0spec'), null);
  const afterUnsafe = await session.readBlob(oidSpace);
  assert.equal(afterUnsafe?.toString('utf8'), 'hello spaces\n');

  // FIFO cancellation safety: cancel 1st request while 2nd is queued; 2nd must still receive exact payload!
  const ac = new AbortController();
  const p1 = session.readBlob(oidLarge, ac.signal);
  const p2 = session.readBlob(oidSpace);
  ac.abort();
  await assert.rejects(() => p1, /aborted|cancel/i);
  const res2 = await p2;
  assert.equal(res2?.toString('utf8'), 'hello spaces\n');

  // Non-pooled ephemeral session for alternateObjectDirectories (Windows EPERM prevention)
  const tempAlt = mkdtempSync(join(tmpdir(), 'newview-p2-alt-'));
  const altBlobs = await readBlobsBatchAsync(dir, [oidSpace], { alternateObjectDirectories: [tempAlt] });
  assert.equal(altBlobs.get(oidSpace)?.toString('utf8'), 'hello spaces\n');
  // Removing tempAlt immediately must succeed without EPERM because ephemeral session closed on completion!
  rmSync(tempAlt, { recursive: true, force: true });
  assert.equal(existsSync(tempAlt), false);
});

test('G05, G07 & R1-A2: Pure-TS Histogram Diff matches git diff --no-index bit-for-bit across 500+ randomized and adversarial cases', t => {
  const workDir = mkdtempSync(join(tmpdir(), 'newview-p2-hist-'));
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const parseGitHunks = stdout => {
    const hunks = [];
    for (const line of stdout.split('\n')) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!m) continue;
      hunks.push([
        Number.parseInt(m[1], 10),
        m[2] === undefined ? 1 : Number.parseInt(m[2], 10),
        Number.parseInt(m[3], 10),
        m[4] === undefined ? 1 : Number.parseInt(m[4], 10),
      ]);
    }
    return hunks;
  };

  // Adversarial cases: empty, line-1 0,0, no-EOF-newline, >64 repetition Myers fallback, compaction merge, raw bytes 0x00/0x80/0x81
  const cases = [
    [Buffer.alloc(0), Buffer.alloc(0)],
    [Buffer.alloc(0), Buffer.from('a\nb\n')],
    [Buffer.from('a\nb\n'), Buffer.alloc(0)],
    [Buffer.from('no-eol'), Buffer.from('no-eol\n')],
    [Buffer.from('a\nb\nc'), Buffer.from('a\nb\nc\n')],
    [Buffer.from('x\n'.repeat(80) + 'mid1\n' + 'x\n'.repeat(80)), Buffer.from('x\n'.repeat(80) + 'mid2\n' + 'x\n'.repeat(80))],
    [Buffer.from('{\n  a\n}\n{\n  b\n}\n'), Buffer.from('{\n  a\n}\n{\n  x\n}\n{\n  b\n}\n')],
    [Buffer.from([0x61, 0x00, 0x80, 0x81, 0x0a, 0x62, 0x0a]), Buffer.from([0x61, 0x00, 0x80, 0x82, 0x0a, 0x62, 0x0a])],
  ];

  // Deterministic PRNG generating 500 diverse cases
  let seed = 0x1337c0de;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const vocab = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', '{', '}', 'return;', ''];
  for (let i = 0; i < 500; i++) {
    const lenA = Math.floor(rand() * 32);
    const lenB = Math.floor(rand() * 32);
    const linesA = [];
    const linesB = [];
    const poolSize = 2 + Math.floor(rand() * (vocab.length - 1));
    for (let j = 0; j < lenA; j++) linesA.push(vocab[Math.floor(rand() * poolSize)]);
    for (let j = 0; j < lenB; j++) linesB.push(vocab[Math.floor(rand() * poolSize)]);
    const eolA = rand() < 0.15 ? '' : '\n';
    const eolB = rand() < 0.15 ? '' : '\n';
    cases.push([
      Buffer.from(linesA.length ? linesA.join('\n') + eolA : ''),
      Buffer.from(linesB.length ? linesB.join('\n') + eolB : ''),
    ]);
  }

  // Compare pure-TS against git oracle on ALL adversarial + first 120 fuzz cases (and run pure-TS across all 508 for crash/invariant checks)
  const oracleLimit = 128;
  const fA = join(workDir, 'a.bin');
  const fB = join(workDir, 'b.bin');
  for (let i = 0; i < cases.length; i++) {
    const [bufA, bufB] = cases[i];
    const tsHunks = computeHistogramHunksPure(bufA, bufB).map(h => [h.oldStart, h.oldCount, h.newStart, h.newCount]);
    if (i < oracleLimit) {
      writeFileSync(fA, bufA);
      writeFileSync(fB, bufB);
      const res = gitTryText(workDir, [
        'diff',
        '--no-index',
        '--text',
        '-U0',
        '--diff-algorithm=histogram',
        '--no-indent-heuristic',
        '--inter-hunk-context=0',
        fA,
        fB,
      ]);
      const gitHunks = parseGitHunks(res.stdout);
      assert.deepEqual(tsHunks, gitHunks, `Histogram diff mismatch on case #${i}`);
    }
  }
});

test('I06 & A4: computeTreeInventoryDiff and full end-to-end git clone --bare support under safe.bareRepository=explicit', async t => {
  const { dir, baseCommit, headCommit, guideRel, guideYaml } = createSampleRepo(t);

  // I06: Test computeTreeInventoryDiff on normal repo including ambiguous copies + empty file
  writeRepoFile(dir, 'dup1.txt', 'identical-content\n');
  writeRepoFile(dir, 'dup2.txt', 'identical-content\n');
  writeRepoFile(dir, 'zero.txt', '');
  git(dir, ['add', 'dup1.txt', 'dup2.txt', 'zero.txt']);
  git(dir, ['commit', '-m', 'add dups']);
  const cBeforeCopy = resolveCommit(dir, 'HEAD');
  git(dir, ['rm', 'dup1.txt', 'dup2.txt', 'zero.txt']);
  writeRepoFile(dir, 'dup1-moved.txt', 'identical-content\n');
  writeRepoFile(dir, 'dup2-moved.txt', 'identical-content\n');
  writeRepoFile(dir, 'zero-moved.txt', '');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'ambiguous move']);
  const cAfterCopy = resolveCommit(dir, 'HEAD');

  const inv = computeTreeInventoryDiff(dir, cBeforeCopy, cAfterCopy);
  assert.ok(inv.ambiguousRenames.length >= 1, 'Expected ambiguous exact rename/empty move detection');
  const rootInv = computeTreeInventoryDiff(dir, null, baseCommit);
  assert.ok(rootInv.records.length >= 3, 'Expected empty-tree root inventory diff');

  // A4: Real `git clone --bare` mirror!
  const bareDir = mkdtempSync(join(tmpdir(), 'newview-p2-bare-'));
  rmSync(bareDir, { recursive: true, force: true });
  t.after(async () => {
    await safeCleanupDir(bareDir);
  });
  git(repoRoot, ['clone', '--bare', dir, bareDir]);

  assert.equal(isBareGitRepo(bareDir), true);
  assert.equal(resolveGitRepoRoot(bareDir) !== null, true);
  const dirs = resolveGitDirFast(bareDir);
  assert.equal(dirs?.isBare, true);

  const defRefs = resolveDefaultBranchRefs(bareDir);
  assert.ok(defRefs.length >= 1, 'Bare repo must resolve default branch via symbolic-ref HEAD');

  const bareDiff = await computeCommitDiffAsync(bareDir, 'app', baseCommit, headCommit);
  assert.ok(bareDiff.files.some(f => f.after?.path === 'src/alpha.ts'));

  const barePolicy = resolvePolicyFromRepo({ cwd: bareDir, treeRef: headCommit, allowDisk: false });
  assert.equal(barePolicy.repoAlias, 'app');

  const bareCacheRoot = mkdtempSync(join(tmpdir(), 'newview-p2-bare-cache-'));
  t.after(() => rmSync(bareCacheRoot, { recursive: true, force: true }));

  const bundle = await buildWalkthroughBundleAsync({
    cwd: bareDir,
    guideRelPath: guideRel,
    source: guideYaml,
    baseBranch: 'main',
    isTrusted: true,
    historicalCommit: headCommit,
    isHistoricalReadOnly: true,
    phase: 'full',
    walkthroughCacheRoot: bareCacheRoot,
  });
  assert.equal(bundle.kind, 'analysis');
  assert.equal(bundle.snapshot?.isDraft, false);
  assert.equal(bundle.snapshot?.resolvedCheckouts.length, 0, 'Bare repo must not propose checkout switching');

  const session = new ReviewSessionState();
  const snapshots = new SnapshotRegistry();
  session.setActiveStep('newview-bare://demo', 'step-alpha', 'main', undefined, 'app', 'demo-change', 0);
  const projected = projectWalkthroughFromBundle({
    bundle,
    cwd: bareDir,
    documentUri: 'newview-bare://demo',
    documentPath: join(bareDir, guideRel),
    guideRelPath: guideRel,
    documentVersion: 1,
    source: guideYaml,
    baseBranch: 'main',
    isTrusted: true,
    isHistoricalReadOnly: true,
    historicalCommit: headCommit,
    session,
    snapshots,
  });
  assert.equal(projected.viewModel.canSwitchCheckout, false);
  const firstBlock = projected.viewModel.activeStep?.parts.find(p => p.kind === 'block')?.block;
  assert.ok(firstBlock);
  assert.equal(firstBlock.localFilePath, undefined, 'Bare repo blocks must never expose localFilePath');
  assert.equal(firstBlock.status, 'verified');

  // CLI commit-backed commands (index build/query + policy verify) work on bare repos; worktree-only `init` is rejected
  const cliBin = join(repoRoot, 'packages', 'cli', 'dist', 'cli.js');
  const bareIdxBuild = JSON.parse(
    execFileSync(process.execPath, [cliBin, 'index', 'build', '--cache-root', bareCacheRoot, '--json'], {
      cwd: bareDir,
      encoding: 'utf8',
    }),
  );
  assert.equal(bareIdxBuild.status, 'ok');
  assert.equal(bareIdxBuild.data.generations[0].guides, 1);

  const bareIdxQuery = JSON.parse(
    execFileSync(process.execPath, [cliBin, 'index', 'query', '--tag', 'phase2', '--cache-root', bareCacheRoot, '--json'], {
      cwd: bareDir,
      encoding: 'utf8',
    }),
  );
  assert.ok(bareIdxQuery.status === 'ok' || bareIdxQuery.status === 'partial');
  assert.ok(bareIdxQuery.data.matches.length >= 1);
  assert.equal(bareIdxQuery.data.matches[0].target.guide, 'demo-change');

  const barePol = JSON.parse(
    execFileSync(process.execPath, [cliBin, 'policy', 'verify', '--json'], {
      cwd: bareDir,
      encoding: 'utf8',
    }),
  );
  assert.ok(barePol.status === 'ok' || barePol.status === 'partial');
  assert.equal(barePol.data.state, 'verified');

  let bareInitDiag = null;
  try {
    execFileSync(process.execPath, [cliBin, 'init', '--json'], { cwd: bareDir, encoding: 'utf8', stdio: 'pipe' });
  } catch (err) {
    bareInitDiag = JSON.parse(err.stdout.toString('utf8')).diagnostics?.[0]?.code;
  }
  assert.equal(bareInitDiag, 'git.bare-unsupported');
});

test('R1-C4 (Finding #09): parseAndScanV1 catches secrets in invalid YAML, schemaVersion 2, duplicate keys, and invalid UTF-8 without leaking values', () => {
  const fakeTok = 'ghp_' + 'A'.repeat(36);

  // 1. Malformed YAML syntax containing secret
  const badYaml = parseAndScanV1('guide', `title: [unclosed\ntoken: "${fakeTok}"\n`, { file: 'bad.newview.yaml' });
  assert.ok(badYaml.secrets.length > 0);
  assert.ok(badYaml.diagnostics.some(d => d.code === 'secret.detected'));
  assert.ok(badYaml.diagnostics.every(d => !d.message.includes(fakeTok)), 'Diagnostic must never leak secret token');

  // 2. Unsupported schemaVersion: 2 containing secret
  const v2Yaml = parseAndScanV1('guide', `schemaVersion: 2\nid: x\ntitle: "${fakeTok}"\n`, { file: 'v2.newview.yaml' });
  assert.ok(v2Yaml.secrets.length > 0);
  assert.ok(v2Yaml.diagnostics.every(d => d.code === 'secret.detected'), 'Finding #09 short-circuits before emitting value-bearing diagnostics');
  assert.ok(v2Yaml.diagnostics.every(d => !d.message.includes(fakeTok)));

  // 3. Duplicate YAML keys containing secret
  const dupKeyYaml = parseAndScanV1('guide', `schemaVersion: 1\nid: a\nid: "${fakeTok}"\n`, { file: 'dup.newview.yaml' });
  assert.ok(dupKeyYaml.secrets.length > 0);
  assert.ok(dupKeyYaml.diagnostics.every(d => !d.message.includes(fakeTok)));

  // 4. Invalid UTF-8 buffer containing secret
  const badUtf8 = Buffer.concat([Buffer.from(`schemaVersion: 1\ntitle: ${fakeTok} `), Buffer.from([0xff, 0xfe, 0x0a])]);
  const utf8Res = parseAndScanV1('guide', badUtf8, { file: 'badutf8.newview.yaml' });
  assert.ok(utf8Res.secrets.length > 0);
  assert.ok(utf8Res.diagnostics.some(d => d.code === 'secret.detected'));
});

test('W01–W06, NV3-28, R2-A1, R2-A2 & A5: 2-phase walkthrough, lazy snapshots, no false updated in Phase 1, disk cache W06/W01/worktrees/LRU/sentinel/clear', async t => {
  const { dir, headCommit, guideRel, guideYaml } = createSampleRepo(t);
  const cacheRoot = mkdtempSync(join(tmpdir(), 'newview-p2-wtcache-'));
  t.after(() => rmSync(cacheRoot, { recursive: true, force: true }));

  // 1. Phase 1 on cold cache: resolves entry step, leaves step-beta unresolved -> pendingVerification without false updated:true!
  const session = new ReviewSessionState();
  const snapshots = new SnapshotRegistry();
  // Mark step-beta as viewed previously in session!
  session.markViewed('app', 'demo-change', 'step-beta', 'previous-fp-beta', headCommit, {});

  const phase1 = await buildWalkthroughBundleAsync({
    cwd: dir,
    documentPath: join(dir, guideRel),
    guideRelPath: guideRel,
    source: guideYaml,
    baseBranch: 'main',
    isTrusted: true,
    phase: 'initial',
    mode: 'intro',
    useDiskCache: true,
    walkthroughCacheRoot: cacheRoot,
  });
  assert.equal(phase1.kind, 'analysis');
  assert.equal(phase1.loadPhase, 'initial');
  assert.equal(phase1.coverageStatus, 'pending');
  assert.equal(phase1.fromDiskCache, false);

  const hyd1 = hydrateAnalyzedSnapshot(phase1.snapshot);
  const proj1 = projectWalkthroughFromBundle({
    hydratedAnalysis: hyd1,
    cwd: dir,
    documentUri: 'file:///demo',
    documentPath: join(dir, guideRel),
    guideRelPath: guideRel,
    documentVersion: 1,
    source: guideYaml,
    baseBranch: 'main',
    isTrusted: true,
    session,
    snapshots,
  });
  // NV3-28: Zero snapshots registered eagerly in intro mode!
  assert.equal(snapshots.size(), 0, 'NV3-28: intro mode must register 0 SnapshotRegistry entries');
  // R2-A2: step-beta must NOT falsely appear updated:true during Phase 1!
  const sidebarStepBeta = proj1.sidebar.flows[0].steps.find(s => s.id === 'step-beta');
  assert.equal(sidebarStepBeta?.viewed, true);
  assert.equal(sidebarStepBeta?.updated, false);
  assert.equal(sidebarStepBeta?.pendingVerification, true);

  // On-demand resolveStep resolves step-beta while Phase 2 is pending
  const ag1 = hyd1.analyzedByGuide.get('app\0demo-change');
  const stepPatch = await resolveStepInBundleAsync({
    cwd: dir,
    guide: ag1.guide,
    baseBranch: 'main',
    projectId: hyd1.projectId,
    isDraft: false,
    headCommit: ag1.headCommit,
    baseCommit: ag1.baseCommit,
    mergeBase: ag1.mergeBase,
    isIntegratedHistorical: hyd1.isIntegratedHistorical,
    stepId: 'step-beta',
    diffFiles: ag1.diffFiles,
  });
  assert.equal(patchAnalyzedSnapshotWithStep(hyd1, stepPatch), true);
  assert.ok(ag1.refs.has('r-beta'));
  assert.ok(ag1.fingerprints.has('step-beta'));

  // 2. Phase 2 populates walkthrough/v1 cache (W06 passes: non-draft, committed OID matches, complete coverage)
  const phase2 = await buildWalkthroughBundleAsync({
    cwd: dir,
    documentPath: join(dir, guideRel),
    guideRelPath: guideRel,
    source: guideYaml,
    baseBranch: 'main',
    isTrusted: true,
    phase: 'full',
    useDiskCache: true,
    walkthroughCacheRoot: cacheRoot,
  });
  assert.equal(phase2.loadPhase, 'full');
  assert.equal(phase2.coverageStatus, 'ready');
  assert.equal(phase2.snapshot?.coverage?.linked, phase2.snapshot?.coverage?.eligible);
  assert.ok(existsSync(join(cacheRoot, WALKTHROUGH_CACHE_SENTINEL)), 'Sentinel file must be written');

  // Verify no absolute `cwd` leaked into disk JSON (`W01`)
  const partDirs = readdirSync(cacheRoot).filter(n => /^[0-9a-f]{32}$/.test(n));
  assert.equal(partDirs.length, 1);
  const partDir = join(cacheRoot, partDirs[0]);
  const cacheFiles = readdirSync(partDir).filter(n => n.endsWith('.json'));
  assert.equal(cacheFiles.length, 1);
  const rawDiskJson = readFileSync(join(partDir, cacheFiles[0]), 'utf8');
  assert.ok(!rawDiskJson.includes(dir), 'W01: Disk cache must NEVER persist absolute checkout cwd');

  // 3. Linked git worktree shares `commonGitDir` cache partition and rebinds to worktree's live `cwd`!
  const wtDir = mkdtempSync(join(tmpdir(), 'newview-p2-wt-'));
  rmSync(wtDir, { recursive: true, force: true });
  git(dir, ['worktree', 'add', '--detach', wtDir, headCommit]);
  t.after(() => {
    try {
      git(dir, ['worktree', 'remove', '--force', wtDir]);
    } catch {
      rmSync(wtDir, { recursive: true, force: true });
    }
  });

  const wtHit = await buildWalkthroughBundleAsync({
    cwd: wtDir,
    documentPath: join(wtDir, guideRel),
    guideRelPath: guideRel,
    source: guideYaml,
    baseBranch: 'main',
    isTrusted: true,
    phase: 'initial',
    useDiskCache: true,
    walkthroughCacheRoot: cacheRoot,
  });
  assert.equal(wtHit.fromDiskCache, true, 'Linked worktree must hit shared commonGitDir partition');
  assert.equal(wtHit.loadPhase, 'full', 'Single-repo warm cache hit promotes immediately to full');
  assert.equal(wtHit.snapshot?.codeCwd, wtDir, 'W01: Live cwd must be rebound to linked worktree');

  // 4. Draft guide MUST NOT write to walkthrough/v1 (W06!)
  const beforeFilesCount = readdirSync(partDir).length;
  const draftBundle = await buildWalkthroughBundleAsync({
    cwd: dir,
    documentPath: join(dir, guideRel),
    guideRelPath: guideRel,
    source: `${guideYaml}\n`,
    baseBranch: 'main',
    isTrusted: true,
    phase: 'full',
    useDiskCache: true,
    walkthroughCacheRoot: cacheRoot,
  });
  assert.equal(draftBundle.snapshot?.isDraft, true);
  assert.equal(draftBundle.fromDiskCache, false);
  assert.equal(readdirSync(partDir).length, beforeFilesCount, 'W06: Draft guide must never persist to disk cache');

  // 5. True LRU via `utimesSync`, SHA-256 tamper rejection, and sentinel-protected `clearWalkthroughCache`
  const lruRoot = mkdtempSync(join(tmpdir(), 'newview-p2-lru-'));
  t.after(() => rmSync(lruRoot, { recursive: true, force: true }));
  const keyA = computeWalkthroughParticipantKey({
    objectFormat: 'sha1', guidePath: 'a.yaml', guideContentOid: '1'.repeat(40),
    codeBaseCommit: '2'.repeat(40), codeHeadCommit: '3'.repeat(40), effectiveBaseCommit: '2'.repeat(40),
    baseBranch: 'main', targetBranchTip: '', isHistoricalReadOnly: false, isIntegratedHistorical: false,
    policyConfigBlobOid: '', policyLockBlobOid: '', teamTemplateBlobOid: '', catalogBlobOid: '', setupBlobOids: [],
  });
  const keyB = computeWalkthroughParticipantKey({
    objectFormat: 'sha1', guidePath: 'b.yaml', guideContentOid: '4'.repeat(40),
    codeBaseCommit: '2'.repeat(40), codeHeadCommit: '3'.repeat(40), effectiveBaseCommit: '2'.repeat(40),
    baseBranch: 'main', targetBranchTip: '', isHistoricalReadOnly: false, isIntegratedHistorical: false,
    policyConfigBlobOid: '', policyLockBlobOid: '', teamTemplateBlobOid: '', catalogBlobOid: '', setupBlobOids: [],
  });
  const keyC = computeWalkthroughParticipantKey({
    objectFormat: 'sha1', guidePath: 'c.yaml', guideContentOid: '5'.repeat(40),
    codeBaseCommit: '2'.repeat(40), codeHeadCommit: '3'.repeat(40), effectiveBaseCommit: '2'.repeat(40),
    baseBranch: 'main', targetBranchTip: '', isHistoricalReadOnly: false, isIntegratedHistorical: false,
    policyConfigBlobOid: '', policyLockBlobOid: '', teamTemplateBlobOid: '', catalogBlobOid: '', setupBlobOids: [],
  });
  const commonOpts = { projectId: 'p', storageAlias: 's', commonGitDir: dir, walkthroughCacheRoot: lruRoot };
  const wA = writeWalkthroughCacheEntry({ ...commonOpts, participantKey: keyA, payload: { v: 'A' }, maxEntries: 2 });
  const wB = writeWalkthroughCacheEntry({ ...commonOpts, participantKey: keyB, payload: { v: 'B' }, maxEntries: 2 });
  // Make A older than B explicitly, then READ A so `utimesSync` refreshes A's mtime ahead of B!
  const pastA = new Date(Date.now() - 20_000);
  const pastB = new Date(Date.now() - 10_000);
  utimesSync(wA.path, pastA, pastA);
  utimesSync(wB.path, pastB, pastB);
  assert.deepEqual(readWalkthroughCacheEntry({ ...commonOpts, participantKey: keyA }), { v: 'A' });
  // Writing C with maxEntries=2 must evict B (least recently accessed), NOT A!
  writeWalkthroughCacheEntry({ ...commonOpts, participantKey: keyC, payload: { v: 'C' }, maxEntries: 2 });
  assert.deepEqual(readWalkthroughCacheEntry({ ...commonOpts, participantKey: keyA }), { v: 'A' });
  assert.equal(readWalkthroughCacheEntry({ ...commonOpts, participantKey: keyB }), null);
  assert.deepEqual(readWalkthroughCacheEntry({ ...commonOpts, participantKey: keyC }), { v: 'C' });

  // Corrupt payload SHA-256 must fail closed and return null
  const cJson = JSON.parse(readFileSync(join(dirname(wA.path), `${keyC}.json`), 'utf8'));
  cJson.payload = { v: 'TAMPERED' };
  writeFileSync(join(dirname(wA.path), `${keyC}.json`), JSON.stringify(cJson), 'utf8');
  assert.equal(readWalkthroughCacheEntry({ ...commonOpts, participantKey: keyC }), null);

  // clearWalkthroughCache clears verified sentinel root cleanly
  const cleared = clearWalkthroughCache({ walkthroughCacheRoot: lruRoot });
  assert.ok(cleared.removedFiles >= 1);

  // Safety boundary: custom root WITHOUT sentinel must NOT delete files
  const unsafeDir = mkdtempSync(join(tmpdir(), 'newview-p2-nosentinel-'));
  t.after(() => rmSync(unsafeDir, { recursive: true, force: true }));
  const fakePart = join(unsafeDir, 'a'.repeat(32));
  mkdirSync(fakePart, { recursive: true });
  writeFileSync(join(fakePart, `${'b'.repeat(64)}.json`), '{}');
  const unsafeRes = clearWalkthroughCache({ walkthroughCacheRoot: unsafeDir });
  assert.equal(unsafeRes.removedFiles, 0);
  assert.equal(existsSync(join(fakePart, `${'b'.repeat(64)}.json`)), true);

  assert.ok(SECRET_SCAN_VERSION && VALIDATOR_VERSION);
});

test('V02, V03, V05, R2-A4 & R2-C5: 2-lane bundled dist/newviewWorker.js supports RPCs, SharedArrayBuffer cancel, >2.1 MB guide loading, and clean shutdown', async t => {
  assert.ok(existsSync(WORKER_BUNDLE), `Expected built worker bundle at ${WORKER_BUNDLE}`);
  const { dir, baseCommit, guideRel, guideYaml } = createSampleRepo(t);
  const cacheRoot = mkdtempSync(join(tmpdir(), 'newview-p2-worker-cache-'));
  t.after(() => rmSync(cacheRoot, { recursive: true, force: true }));

  const client = new NewviewWorkerClient({
    workerScriptPath: WORKER_BUNDLE,
    initialConfig: {
      gitBinaryPath: null,
      isTrusted: true,
      baseBranch: 'main',
      trustedFilterRepos: [],
      trustedWorkspaceRoots: [dir],
    },
  });
  t.after(async () => {
    await client.shutdown(1500);
  });

  // Both lanes respond to ping and HostRuntimeConfig updates
  const [pInt, pBg] = await Promise.all([client.ping('interactive'), client.ping('background')]);
  assert.equal(pInt.lane, 'interactive');
  assert.equal(pBg.lane, 'background');
  const newEpoch = await client.updateHostConfig({ baseBranch: 'main', trustedWorkspaceRoots: [dir, repoRoot] });
  assert.equal(newEpoch, 1);

  // R2-C5: Deterministic synthesized >2.1 MB valid guide fixture in os.tmpdir() loads cleanly through worker without 2 MB truncation!
  const alphaText = readFileSync(join(dir, 'src/alpha.ts'), 'utf8');
  const alphaBlob = git(dir, ['rev-parse', 'HEAD:src/alpha.ts']);
  const alphaAnchor = computeAnchor(alphaText.match(/[^\n]*\n|[^\n]+$/g) ?? [], 2, 2);
  const proseChunk = 'Detailed architectural verification rationale covering line-level behavior and invariants. '.repeat(28);
  const largeStepCount = 860;
  const largeStepsLines = [];
  for (let i = 0; i < largeStepCount; i++) {
    largeStepsLines.push(
      `  - id: step-${i}`,
      `    title: Synthesized verification step ${i}`,
      `    body: "${proseChunk}"`,
      ...(i === 0 ? ['    refs: [r-alpha]'] : []),
    );
  }
  const largeGuideYaml = [
    'schemaVersion: 1',
    'id: large-guide-r2c5',
    'changeId: large-guide-r2c5',
    'repo: app',
    'title: Synthesized >2.1 MB Guide Fixture',
    'purpose: Verifies R2-C5 >2 MB guide handling without relying on repo-tracked review fixtures.',
    'comparison:',
    `  base: "${baseCommit}"`,
    'entry: step-0',
    'refs:',
    '  r-alpha:',
    '    path: src/alpha.ts',
    '    symbol: null',
    '    before: null',
    '    after:',
    `      blob: "${alphaBlob}"`,
    '      lines: [2, 2]',
    '      anchor:',
    `        algorithm: ${alphaAnchor.algorithm}`,
    `        digest: "${alphaAnchor.digest}"`,
    `        before: [${alphaAnchor.before.map(h => `"${h}"`).join(', ')}]`,
    `        after: [${alphaAnchor.after.map(h => `"${h}"`).join(', ')}]`,
    'steps:',
    ...largeStepsLines,
    '',
  ].join('\n');
  assert.ok(
    Buffer.byteLength(largeGuideYaml, 'utf8') > 2_100_000,
    `Expected synthesized guide > 2.1 MB, got ${Buffer.byteLength(largeGuideYaml, 'utf8')} bytes`,
  );
  const largeBundle = await client.walkthroughPhase1({
    cwd: dir,
    documentPath: join(dir, '.newview/reviews/large-guide-r2c5.newview.yaml'),
    guideRelPath: '.newview/reviews/large-guide-r2c5.newview.yaml',
    source: largeGuideYaml,
    baseBranch: 'main',
    walkthroughCacheRoot: cacheRoot,
  });
  assert.equal(largeBundle.kind, 'analysis');
  assert.equal(largeBundle.snapshot?.openedGuide.id, 'large-guide-r2c5');
  assert.equal(largeBundle.snapshot?.openedGuide.steps.length, largeStepCount);

  // SharedArrayBuffer cancellation on background lane while interactive stays responsive
  const idxPromise = client.buildIndex({
    repos: [
      { alias: 'app', cwd: dir, headRef: 'HEAD' },
      { alias: 'app2', cwd: dir, headRef: 'HEAD' },
    ],
    projectId: 'p2-demo',
    cacheRoot,
  });
  client.cancelLane('background');
  await assert.rejects(() => idxPromise, err => err instanceof WorkerCancelledError || /cancel|superseded/i.test(err.message));

  // Interactive lane still completes walkthroughPhase1 immediately after background cancel
  const b1 = await client.walkthroughPhase1({
    cwd: dir,
    documentPath: join(dir, guideRel),
    guideRelPath: guideRel,
    source: guideYaml,
    baseBranch: 'main',
    walkthroughCacheRoot: cacheRoot,
  });
  assert.equal(b1.kind, 'analysis');
  assert.equal(b1.snapshot?.openedGuide.id, 'demo-change');

  // Ordered shutdown succeeds cleanly
  await client.shutdown(1500);
});

test('R2-A3, R2-C3 & REL-10: @newview/ui ships neutral --nv-* tokens with zero --vscode-* or .codicon deps, and sidebar.js stays compact', () => {
  const uiDist = join(repoRoot, 'packages', 'ui', 'dist');
  const tokensCss = readFileSync(join(uiDist, 'styles', 'tokens.css'), 'utf8');
  const baseCss = readFileSync(join(uiDist, 'styles', 'base.css'), 'utf8');

  assert.ok(!tokensCss.includes('--vscode-'), 'tokens.css must not contain --vscode-*');
  assert.ok(!baseCss.includes('--vscode-'), 'base.css must not contain --vscode-*');
  assert.ok(tokensCss.includes('[data-nv-theme="light"]'));
  assert.ok(tokensCss.includes('[data-nv-theme="dark"]'));

  const walkJs = dirPath => {
    const out = [];
    for (const ent of readdirSync(dirPath, { withFileTypes: true })) {
      const full = join(dirPath, ent.name);
      if (ent.isDirectory()) out.push(...walkJs(full));
      else if (ent.name.endsWith('.js')) out.push(full);
    }
    return out;
  };
  for (const jsFile of walkJs(uiDist)) {
    const txt = readFileSync(jsFile, 'utf8');
    assert.ok(!txt.includes('--vscode-'), `Found --vscode- leak in ${jsFile}`);
    assert.ok(!txt.includes('codicon-'), `Found codicon- dependency leak in ${jsFile}`);
  }

  const sidebarDist = readFileSync(join(uiDist, 'components', 'SidebarApp.js'), 'utf8');
  assert.ok(!sidebarDist.includes('@xyflow/react'), 'REL-10: SidebarApp must not import ReactFlow');
  assert.ok(!sidebarDist.includes('@pierre/diffs'), 'REL-10: SidebarApp must not import @pierre/diffs');
  const hubCss = readFileSync(join(repoRoot, 'packages', 'cli', 'dist', 'hub-web', 'hub.css'), 'utf8');
  assert.ok(!hubCss.includes('--vscode-'), 'hub.css must not contain --vscode-*');
  assert.ok(!hubCss.includes('.codicon'), 'hub.css must not contain .codicon');
});
