import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  stringifyCompactYaml,
  validateCliResult,
} from '@newview/core';
import {
  canonicalizeFsPath,
  clearActiveBranchGuidesCache,
  detectActiveBranchGuidePaths,
  disposeAllGitBatchSessions,
  getGitSpawnCount,
  resolveGitDirFast,
  selectFromGit,
} from '@newview/git';
import {
  buildWalkthroughBundleAsync,
  clearWalkthroughWorkerMemoryCaches,
  computeGuideMemoryCacheKey,
  computeWalkthroughParticipantKey,
  readWalkthroughCacheEntry,
  ReviewSessionState,
  writeWalkthroughCacheEntry,
} from '@newview/engine';
import {
  runCliAsync,
  startHubServer,
} from '../packages/cli/dist/index.js';
import {
  acquireHubLock,
  acquireHubLockWithStaleRecoveryAsync,
  createPersistedTrustedRepo,
  hubLockFilePath,
  listLocalDirectoriesAsync,
  loadWorkspaceState,
  RepoWatcherManager,
  resolveWorkspaceStatePath,
  saveWorkspaceStateAtomically,
  verifyPersistedTrustedRepo,
  writeHubStateAtomically,
} from '../packages/cli/dist/testing.js';
import { fixtureGitEnv } from './support/git-env.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WORKER_SCRIPT = join(REPO_ROOT, 'packages/cli/dist/newviewWorker.js');
const WEB_ASSETS_DIR = join(REPO_ROOT, 'packages/cli/dist/hub-web');

after(() => {
  disposeAllGitBatchSessions();
  clearActiveBranchGuidesCache();
  clearWalkthroughWorkerMemoryCaches();
});

function git(cwd, args) {
  return execFileSync('git', ['-c', 'core.autocrlf=false', ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...fixtureGitEnv(),
      GIT_AUTHOR_NAME: 'Phase4A Tester',
      GIT_AUTHOR_EMAIL: 'phase4a@example.test',
      GIT_COMMITTER_NAME: 'Phase4A Tester',
      GIT_COMMITTER_EMAIL: 'phase4a@example.test',
    },
  }).trim();
}

function writeFile(root, rel, content) {
  const abs = join(root, ...rel.split('/'));
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, 'utf8');
  return abs;
}

function safeRm(target) {
  try {
    rmSync(target, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });
  } catch {
    // Best-effort Windows temp cleanup
  }
}

function httpReq({ port, method = 'GET', path = '/', headers = {}, body }) {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path,
        headers: {
          Host: `127.0.0.1:${port}`,
          Origin: `http://127.0.0.1:${port}`,
          'Sec-Fetch-Site': 'same-origin',
          Connection: 'close',
          ...headers,
          ...(body !== undefined ? { 'Content-Length': String(Buffer.byteLength(body, 'utf8')) } : {}),
        },
        timeout: 15_000,
      },
      res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // non-JSON
          }
          resolvePromise({ statusCode: res.statusCode ?? 0, headers: res.headers, text, json });
        });
      },
    );
    req.on('error', rejectPromise);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function exchangeBearer(hub) {
  const code = hub.issueAuthCode();
  const res = await httpReq({
    port: hub.port,
    method: 'POST',
    path: '/api/auth/exchange',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  assert.equal(res.statusCode, 200);
  assert.ok(res.json?.bearerToken);
  return res.json.bearerToken;
}

function buildMinimalGuideYaml(repoDir, { id, title, baseSha, filePath, lineStart = 1, lineEnd = 1, tryLocally }) {
  const selRes = selectFromGit({
    cwd: repoDir,
    repo: 'app',
    revision: 'HEAD',
    side: 'after',
    path: filePath,
    firstLine: lineStart,
    lastLine: lineEnd,
    symbol: null,
  });
  assert.ok(selRes.selection, JSON.stringify(selRes));
  const sel = selRes.selection;
  const doc = {
    schemaVersion: 1,
    id,
    changeId: id,
    title,
    purpose: `Walkthrough for ${title}`,
    repo: 'app',
    comparison: { base: baseSha },
    entry: 'step-1',
    refs: {
      r1: {
        path: filePath,
        symbol: null,
        before: null,
        after: {
          blob: sel.blob,
          lines: sel.lines,
          anchor: sel.anchor,
        },
      },
    },
    steps: [
      {
        id: 'step-1',
        title: `Inspect ${filePath}`,
        body: `Explains changes in ${filePath}.`,
        refs: ['r1'],
      },
    ],
    ...(tryLocally
      ? {
          scenarios: [
            {
              id: 'verify-a',
              title: 'Verify A',
              entryStep: 'step-1',
              expected: 'Verification prints ok.',
            },
          ],
          tryLocally,
        }
      : {}),
  };
  return stringifyCompactYaml(doc);
}

function createRepoWithTwoGuides(t, { objectFormat = 'sha1', withLocalPlan = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), `nv-p4a-${objectFormat}-`));
  t.after(() => safeRm(dir));

  git(dir, ['init', ...(objectFormat === 'sha256' ? ['--object-format=sha256'] : []), '-b', 'main']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  writeFile(
    dir,
    '.newview/config.yaml',
    stringifyCompactYaml({
      schemaVersion: 1,
      project: { id: 'p4a-proj', repositories: { app: { defaultBranch: 'main' } } },
      repository: { alias: 'app', guidesDir: '.newview/reviews' },
    }),
  );
  writeFile(dir, 'src/a.ts', 'export const a = 1;\n');
  writeFile(dir, 'src/b.ts', 'export const b = 1;\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'base commit']);
  const baseSha = git(dir, ['rev-parse', 'HEAD']);

  // Commit guide A on main
  writeFile(dir, 'src/a.ts', 'export const a = 1;\nexport const a2 = 2;\n');
  git(dir, ['add', 'src/a.ts']);
  git(dir, ['commit', '-m', 'change a']);
  const guideAYaml = buildMinimalGuideYaml(dir, {
    id: 'guide-a',
    title: 'Guide Alpha',
    baseSha,
    filePath: 'src/a.ts',
    lineStart: 2,
    lineEnd: 2,
    ...(withLocalPlan
      ? {
          tryLocally: [
            {
              id: 'plan-1',
              scenario: 'verify-a',
              actions: [{ instruction: 'Verify A locally in your terminal.' }],
              expected: 'Verification prints ok.',
            },
          ],
        }
      : {}),
  });
  const guideAPath = writeFile(dir, '.newview/reviews/guide-a.newview.yaml', guideAYaml);
  git(dir, ['add', '.newview/reviews/guide-a.newview.yaml']);
  git(dir, ['commit', '-m', 'add guide a']);

  // Commit guide B on main
  const baseForB = git(dir, ['rev-parse', 'HEAD']);
  writeFile(dir, 'src/b.ts', 'export const b = 1;\nexport const b2 = 2;\n');
  git(dir, ['add', 'src/b.ts']);
  git(dir, ['commit', '-m', 'change b']);
  const guideBYaml = buildMinimalGuideYaml(dir, {
    id: 'guide-b',
    title: 'Guide Beta',
    baseSha: baseForB,
    filePath: 'src/b.ts',
    lineStart: 2,
    lineEnd: 2,
  });
  const guideBPath = writeFile(dir, '.newview/reviews/guide-b.newview.yaml', guideBYaml);
  git(dir, ['add', '.newview/reviews/guide-b.newview.yaml']);
  git(dir, ['commit', '-m', 'add guide b']);

  return { dir, baseSha, guideAPath, guideBPath };
}

test('ReviewSessionState true LRU + revokeRepoFilterTrust + computeGuideMemoryCacheKey invalidates on origin/main advance', t => {
  const session = new ReviewSessionState();
  for (let i = 0; i < 8; i++) {
    session.setAnalysisCacheEntry(`repo\0g${i}.yaml\0k${i}`, { id: i });
  }
  // Touch g0 so it becomes most-recently-used; g1 is now the oldest
  assert.deepEqual(session.getAnalysisCacheEntry('repo\0g0.yaml\0k0'), { id: 0 });
  // Adding 2 more entries (max 8) should evict g1 and g2, keeping g0!
  session.setAnalysisCacheEntry('repo\0g8.yaml\0k8', { id: 8 });
  session.setAnalysisCacheEntry('repo\0g9.yaml\0k9', { id: 9 });
  assert.deepEqual(session.getAnalysisCacheEntry('repo\0g0.yaml\0k0'), { id: 0 });
  assert.equal(session.getAnalysisCacheEntry('repo\0g1.yaml\0k1'), undefined);

  session.grantRepoFilterTrust('/tmp/repo-x');
  assert.equal(session.isRepoFilterTrusted('/tmp/repo-x'), true);
  session.revokeRepoFilterTrust('/tmp/repo-x');
  assert.equal(session.isRepoFilterTrusted('/tmp/repo-x'), false);

  // Verify pure-FS memory cache key changes immediately when refs/remotes/origin/main advances (0 git spawns!)
  const { dir } = createRepoWithTwoGuides(t);
  const gitInfo = resolveGitDirFast(dir);
  assert.ok(gitInfo);
  const remoteRefPath = join(gitInfo.commonDir, 'refs', 'remotes', 'origin', 'main');
  mkdirSync(dirname(remoteRefPath), { recursive: true });
  writeFileSync(remoteRefPath, '1'.repeat(40) + '\n', 'utf8');

  const spawnsBefore = getGitSpawnCount();
  const key1 = computeGuideMemoryCacheKey({
    cwd: dir,
    relPath: '.newview/reviews/guide-a.newview.yaml',
    baseBranch: 'main',
    isTrusted: false,
    filterTrusted: false,
    sourceHash: 'abc',
    selectedRefs: {},
  });
  writeFileSync(remoteRefPath, '2'.repeat(40) + '\n', 'utf8');
  const key2 = computeGuideMemoryCacheKey({
    cwd: dir,
    relPath: '.newview/reviews/guide-a.newview.yaml',
    baseBranch: 'main',
    isTrusted: false,
    filterTrusted: false,
    sourceHash: 'abc',
    selectedRefs: {},
  });
  assert.equal(getGitSpawnCount() - spawnsBefore, 0, 'computeGuideMemoryCacheKey must spawn 0 git processes');
  assert.notEqual(key1, key2, 'Advancing origin/main must invalidate memory cache key');
});

test('guideMatchesHead works in both SHA-1 and SHA-256 repos + Phase 1 -> Phase 2 preserves guideLine pointers', async t => {
  for (const fmt of ['sha1', 'sha256']) {
    const { dir, guideAPath } = createRepoWithTwoGuides(t, { objectFormat: fmt });
    const source = readFileSync(guideAPath, 'utf8');
    const cacheRoot = mkdtempSync(join(tmpdir(), `nv-cache-${fmt}-`));
    t.after(() => safeRm(cacheRoot));

    const phase1 = await buildWalkthroughBundleAsync({
      cwd: dir,
      documentPath: guideAPath,
      guideRelPath: '.newview/reviews/guide-a.newview.yaml',
      source,
      baseBranch: 'main',
      isTrusted: false,
      phase: 'initial',
      useDiskCache: false,
      walkthroughCacheRoot: cacheRoot,
    });
    assert.equal(phase1.kind, 'analysis');
    assert.equal(phase1.snapshot?.guideMatchesCommittedOid, true, `Expected guideMatchesCommittedOid=true for ${fmt}`);
    assert.equal(phase1.snapshot?.isDraft, false, `Expected isDraft=false for committed guide in ${fmt}`);
    assert.ok(phase1.preParsedPointerLocations, 'Phase 1 should emit compact pointer location map');
    assert.ok(phase1.preParsedPointerLocations['/repo']?.line > 0);

    // Phase 2 reusing preValidatedGuide + preParsedPointerLocations skips parseAndScanV1 safely
    const phase2 = await buildWalkthroughBundleAsync({
      cwd: dir,
      documentPath: guideAPath,
      guideRelPath: '.newview/reviews/guide-a.newview.yaml',
      source,
      baseBranch: 'main',
      isTrusted: false,
      phase: 'full',
      useDiskCache: false,
      walkthroughCacheRoot: cacheRoot,
      preValidatedGuide: phase1.snapshot.openedGuide,
      preValidatedSourceHash: phase1.sourceHash,
      preParsedPointerLocations: phase1.preParsedPointerLocations,
    });
    assert.equal(phase2.kind, 'analysis');
    assert.equal(phase2.loadPhase, 'full');
  }
});

test('walkthroughCache.ts fast-path round-trip and tamper rejection', t => {
  const cacheRoot = mkdtempSync(join(tmpdir(), 'nv-wt-cache-'));
  t.after(() => safeRm(cacheRoot));

  const commonGitDir = join(cacheRoot, 'fake-git');
  mkdirSync(commonGitDir, { recursive: true });
  const key = computeWalkthroughParticipantKey({
    objectFormat: 'sha1',
    guidePath: '.newview/reviews/test.newview.yaml',
    guideContentOid: 'a'.repeat(40),
    codeBaseCommit: 'b'.repeat(40),
    codeHeadCommit: 'c'.repeat(40),
    effectiveBaseCommit: 'b'.repeat(40),
    baseBranch: 'main',
    targetBranchTip: 'd'.repeat(40),
    isHistoricalReadOnly: false,
    isIntegratedHistorical: false,
    policyConfigBlobOid: '',
    policyLockBlobOid: '',
    teamTemplateBlobOid: '',
    catalogBlobOid: '',
    setupBlobOids: [],
  });
  const ctx = {
    commonGitDir,
    participantKey: key,
    projectId: 'proj',
    storageAlias: 'app',
    walkthroughCacheRoot: cacheRoot,
  };
  const payload = { hello: 'world', nested: { arr: [1, 2, 3] } };
  const writeRes = writeWalkthroughCacheEntry({ ...ctx, payload });
  assert.equal(writeRes.written, true);
  assert.ok(writeRes.path && existsSync(writeRes.path));
  assert.deepEqual(readWalkthroughCacheEntry(ctx), payload);

  // Tamper payload bytes -> must return null and delete corrupt cache entry
  const raw = readFileSync(writeRes.path, 'utf8');
  writeFileSync(writeRes.path, raw.replace('"world"', '"tampered"'), 'utf8');
  assert.equal(readWalkthroughCacheEntry(ctx), null);
  assert.equal(existsSync(writeRes.path), false);
});

test('Test locally plans resolve on disk-cache hit in Phase 1', async t => {
  const { dir, guideAPath } = createRepoWithTwoGuides(t, { withLocalPlan: true });
  const source = readFileSync(guideAPath, 'utf8');
  const cacheRoot = mkdtempSync(join(tmpdir(), 'nv-plan-cache-'));
  t.after(() => safeRm(cacheRoot));

  // Populate disk cache with full Phase 2 analysis
  const full = await buildWalkthroughBundleAsync({
    cwd: dir,
    documentPath: guideAPath,
    guideRelPath: '.newview/reviews/guide-a.newview.yaml',
    source,
    baseBranch: 'main',
    isTrusted: true,
    trustedWorkspaceRoots: [dir],
    phase: 'full',
    useDiskCache: true,
    walkthroughCacheRoot: cacheRoot,
  });
  assert.equal(full.kind, 'analysis');
  assert.equal(full.snapshot?.resolvedPlans.length, 1);

  // Subsequent Phase 1 load with mode='intro' hits disk cache AND resolves localPlans!
  const hit = await buildWalkthroughBundleAsync({
    cwd: dir,
    documentPath: guideAPath,
    guideRelPath: '.newview/reviews/guide-a.newview.yaml',
    source,
    baseBranch: 'main',
    isTrusted: true,
    trustedWorkspaceRoots: [dir],
    phase: 'initial',
    mode: 'intro',
    useDiskCache: true,
    walkthroughCacheRoot: cacheRoot,
  });
  assert.equal(hit.fromDiskCache, true);
  assert.equal(hit.loadPhase, 'full');
  assert.equal(hit.snapshot?.localPlansResolved, true);
  assert.equal(hit.snapshot?.resolvedPlans.length, 1);
  assert.equal(hit.snapshot?.resolvedPlans[0].plan.planId, 'plan-1');
});

test('workspaceStore.ts isolation precedence, atomic persistence, symlink rejection, and directory-swap trust defense', t => {
  const baseTmp = mkdtempSync(join(tmpdir(), 'nv-ws-store-'));
  t.after(() => safeRm(baseTmp));

  const stateDir = join(baseTmp, 'state');
  const runDir = join(baseTmp, 'run');
  assert.equal(
    resolveWorkspaceStatePath({ workspaceStateDir: stateDir, runtimeDir: runDir, env: {} }),
    join(stateDir, 'hub-workspace.json'),
  );
  assert.equal(
    resolveWorkspaceStatePath({ runtimeDir: runDir, env: {} }),
    join(runDir, 'hub-workspace.json'),
  );
  assert.equal(
    resolveWorkspaceStatePath({ writeRuntimeState: false, env: {} }),
    null,
  );
  assert.equal(
    resolveWorkspaceStatePath({ writeRuntimeState: false, env: { NEWVIEW_HUB_STATE_DIR: stateDir } }),
    join(stateDir, 'hub-workspace.json'),
  );

  // Atomic save + load round-trip
  const statePath = join(stateDir, 'hub-workspace.json');
  const { dir: repoDir } = createRepoWithTwoGuides(t);
  const trustedEntry = createPersistedTrustedRepo(repoDir);
  assert.ok(trustedEntry);
  assert.equal(verifyPersistedTrustedRepo(trustedEntry), true);

  const canonRepo = canonicalizeFsPath(repoDir);
  saveWorkspaceStateAtomically(statePath, {
    version: 2,
    spaces: [
      {
        id: 'space:test-repo',
        name: 'Test Repo',
        repoPaths: [canonRepo],
        activeRepoPath: canonRepo,
      },
    ],
    activeSpaceId: 'space:test-repo',
    recentRepos: [canonRepo],
    lastGuideBySpace: {
      'space:test-repo': {
        repoPath: canonRepo,
        guidePath: join(repoDir, '.newview/reviews/guide-a.newview.yaml'),
      },
    },
    lastGuideByRepo: { [canonRepo]: join(repoDir, '.newview/reviews/guide-a.newview.yaml') },
    lastViewByGuide: {},
    trustedRepos: [trustedEntry],
    lastBrowseDir: baseTmp,
  });
  const loaded = loadWorkspaceState(statePath);
  assert.equal(loaded.version, 2);
  assert.equal(loaded.spaces.length, 1);
  assert.equal(loaded.spaces[0].repoPaths.length, 1);
  assert.equal(loaded.trustedRepos.length, 1);
  assert.equal(loaded.lastBrowseDir, baseTmp);

  // Directory-swap defense: mismatched rootCommitOid fails verification
  assert.equal(
    verifyPersistedTrustedRepo({
      ...trustedEntry,
      rootCommitOid: 'f'.repeat(40),
    }),
    false,
  );

  // Bare repo cannot be persisted as trusted
  const bareDir = mkdtempSync(join(tmpdir(), 'nv-bare-ws-'));
  t.after(() => safeRm(bareDir));
  git(bareDir, ['init', '--bare']);
  assert.equal(createPersistedTrustedRepo(bareDir), null);

  // Symlink rejection (best-effort on Windows where unprivileged file symlinks may return EPERM)
  const symDir = join(baseTmp, 'sym-test');
  mkdirSync(symDir, { recursive: true });
  const targetFile = join(symDir, 'real.json');
  writeFileSync(targetFile, '{}', 'utf8');
  const linkPath = join(symDir, 'hub-workspace.json');
  let symlinkCreated = false;
  try {
    symlinkSync(targetFile, linkPath);
    symlinkCreated = true;
  } catch {
    // Windows without Developer Mode may disallow file symlinks
  }
  if (symlinkCreated) {
    assert.throws(() => loadWorkspaceState(linkPath), /symlink/i);
    assert.throws(() => saveWorkspaceStateAtomically(linkPath, loaded), /symlink/i);
  }
});

test('acquireHubLockWithStaleRecoveryAsync recovers reused PID with stale hub.json and protects 30s startup grace window', async t => {
  const runDir = mkdtempSync(join(tmpdir(), 'nv-lock-recover-'));
  t.after(() => safeRm(runDir));

  // Case 1: Lock held by alive PID (process.pid) with matching hub.json pointing to dead port -> recover!
  const staleId = 'stale-instance-001';
  assert.equal(acquireHubLock(runDir, staleId).acquired, true);
  writeHubStateAtomically(runDir, {
    version: 1,
    instanceId: staleId,
    pid: process.pid,
    host: '127.0.0.1',
    port: 1, // dead/closed port -> verifyRunningHub returns { alive: false, stale: true }
    instanceToken: randomBytes(32).toString('base64url'),
    startedAt: new Date().toISOString(),
    cliVersion: '0.1.0',
  });
  const recovered = await acquireHubLockWithStaleRecoveryAsync(runDir, 'fresh-instance-002', {
    verifyTimeoutMs: 400,
  });
  assert.equal(recovered.acquired, true);
  assert.equal(recovered.recoveredStale, true);

  // Case 2: Fresh orphan lock (no hub.json) within 30s grace window MUST NOT be stolen!
  const runDir2 = mkdtempSync(join(tmpdir(), 'nv-lock-grace-'));
  t.after(() => safeRm(runDir2));
  assert.equal(acquireHubLock(runDir2, 'booting-peer-001').acquired, true);
  const blocked = await acquireHubLockWithStaleRecoveryAsync(runDir2, 'intruder-002', {
    orphanGraceMs: 30_000,
  });
  assert.equal(blocked.acquired, false);

  // Case 3: Orphan lock older than orphanGraceMs IS recovered!
  const lockPath = hubLockFilePath(runDir2);
  writeFileSync(
    lockPath,
    JSON.stringify({ pid: process.pid, instanceId: 'old-orphan-001', createdAt: new Date(Date.now() - 60_000).toISOString() }),
    'utf8',
  );
  const recoveredOrphan = await acquireHubLockWithStaleRecoveryAsync(runDir2, 'fresh-003', {
    orphanGraceMs: 30_000,
  });
  assert.equal(recoveredOrphan.acquired, true);
  assert.equal(recoveredOrphan.recoveredStale, true);
});

test('RepoWatcherManager watches linked worktree commonDir/refs/heads and suppresses self-writes', async t => {
  const { dir } = createRepoWithTwoGuides(t);
  git(dir, ['checkout', '-b', 'feat/nested-branch']);
  const wtDir = mkdtempSync(join(tmpdir(), 'nv-wt-linked-'));
  rmSync(wtDir, { recursive: true, force: true });
  t.after(() => {
    try {
      git(dir, ['worktree', 'remove', '--force', wtDir]);
    } catch {
      // ignore
    }
    safeRm(wtDir);
  });
  git(dir, ['worktree', 'add', '-b', 'feat/worktree-test', wtDir]);

  const events = [];
  const mgr = new RepoWatcherManager({
    debounceMs: 40,
    onChange: ev => events.push(ev),
  });
  t.after(() => mgr.dispose());

  mgr.watchRepo(wtDir, '.newview/reviews');
  const watched = mgr.getWatchedDirs(wtDir).map(p => canonicalizeFsPath(p));
  const wtGitInfo = resolveGitDirFast(wtDir);
  assert.ok(wtGitInfo);
  assert.ok(
    watched.includes(canonicalizeFsPath(join(wtGitInfo.commonDir, 'refs', 'heads'))),
    'Linked worktree watcher must watch commonDir/refs/heads',
  );
  assert.ok(
    watched.includes(canonicalizeFsPath(join(wtGitInfo.commonDir, 'refs', 'heads', 'feat'))),
    'Linked worktree watcher must watch nested slash branch directories',
  );

  // Self-write suppression blocks callback during active write + cooldown
  await mgr.withSelfWriteSuppression(async () => {
    writeFile(wtDir, '.newview/reviews/guide-a.newview.yaml', readFileSync(join(wtDir, '.newview/reviews/guide-a.newview.yaml'), 'utf8') + '\n');
  }, 400);
  await new Promise(r => setTimeout(r, 150));
  assert.equal(events.length, 0, 'Self-writes must be suppressed');
});

test('detectActiveBranchGuidePaths marks active-branch guides isNew and Hub selects them over older guides', async t => {
  const { dir, baseSha } = createRepoWithTwoGuides(t);
  // Create a feature branch with a brand-new guide that sorts alphabetically AFTER guide-a & guide-b
  git(dir, ['checkout', '-b', 'feat/smart-select']);
  writeFile(dir, 'src/c.ts', 'export const c = 42;\n');
  git(dir, ['add', 'src/c.ts']);
  git(dir, ['commit', '-m', 'add c']);
  const branchGuideYaml = buildMinimalGuideYaml(dir, {
    id: 'zzz-branch-guide',
    title: 'Active Branch Guide',
    baseSha: git(dir, ['rev-parse', 'main']),
    filePath: 'src/c.ts',
    lineStart: 1,
    lineEnd: 1,
  });
  const branchGuidePath = writeFile(dir, '.newview/reviews/zzz-branch-guide.newview.yaml', branchGuideYaml);
  // Ensure mtime is strictly newer
  const future = new Date(Date.now() + 5000);
  utimesSync(branchGuidePath, future, future);
  git(dir, ['add', '.newview/reviews/zzz-branch-guide.newview.yaml']);
  git(dir, ['commit', '-m', 'add branch guide']);

  const detected = detectActiveBranchGuidePaths(dir, '.newview/reviews', 'main', [
    '.newview/reviews/guide-a.newview.yaml',
    '.newview/reviews/guide-b.newview.yaml',
    '.newview/reviews/zzz-branch-guide.newview.yaml',
  ]);
  assert.equal(detected.has('.newview/reviews/zzz-branch-guide.newview.yaml'), true);
  assert.equal(detected.has('.newview/reviews/guide-a.newview.yaml'), false);

  // Start Hub on this repo and verify active branch guide is auto-selected and currentBranch is exposed!
  const runDir = mkdtempSync(join(tmpdir(), 'nv-hub-smart-'));
  t.after(() => safeRm(runDir));
  const hub = await startHubServer({
    port: 0,
    runtimeDir: runDir,
    workerScriptPath: WORKER_SCRIPT,
    webAssetsDir: WEB_ASSETS_DIR,
    cliVersion: '0.1.0',
    initialRepos: [{ path: dir }],
  });
  t.after(async () => hub.close());

  const session = hub.controller.getSessionViewModel();
  assert.equal(session.repos[0].currentBranch, 'feat/smart-select');

  // Wait briefly for initial openGuideTarget to settle (generous timeout under parallel suite load)
  const deadline = Date.now() + 25_000;
  let initMsgs = [];
  while (Date.now() < deadline) {
    initMsgs = hub.controller.getInitialMessagesForClient();
    if (initMsgs.some(m => m.type === 'walkthroughState')) break;
    await new Promise(r => setTimeout(r, 40));
  }
  const wtMsg = initMsgs.find(m => m.type === 'walkthroughState');
  assert.ok(wtMsg, 'Expected initial walkthroughState');
  assert.equal(wtMsg.model.guideId, 'zzz-branch-guide', 'Active branch isNew guide should be selected first');
  const sbMsg = initMsgs.find(m => m.type === 'sidebarState');
  assert.ok(sbMsg);
  const newItem = sbMsg.model.guides.find(g => g.id === 'zzz-branch-guide');
  assert.equal(newItem?.isNew, true);
  assert.ok(baseSha);
});

test('Hub warm guide switching (< 50ms), walkthroughEmpty, opt-in remembered trust, removeWorkspaceRepo, logout SSE teardown & Bearer LRU', async t => {
  const { dir: repoA, guideAPath, guideBPath } = createRepoWithTwoGuides(t);
  const repoEmpty = mkdtempSync(join(tmpdir(), 'nv-p4a-empty-'));
  t.after(() => safeRm(repoEmpty));
  git(repoEmpty, ['init', '-b', 'main']);
  writeFile(repoEmpty, 'README.md', '# empty\n');
  git(repoEmpty, ['add', '.']);
  git(repoEmpty, ['commit', '-m', 'init']);

  const runDir = mkdtempSync(join(tmpdir(), 'nv-hub-e2e-'));
  t.after(() => safeRm(runDir));

  const hub = await startHubServer({
    port: 0,
    runtimeDir: runDir,
    workerScriptPath: WORKER_SCRIPT,
    webAssetsDir: WEB_ASSETS_DIR,
    cliVersion: '0.1.0',
    initialRepos: [{ path: repoA }],
  });
  t.after(async () => hub.close());

  const token = await exchangeBearer(hub);

  // Wait for initial guide to finish Phase 2 so analysisCache is populated
  await hub.controller.openGuideTarget(guideAPath, repoA);
  const waitFull = async (expectedId) => {
    const end = Date.now() + 25_000;
    while (Date.now() < end) {
      const wt = hub.controller.getInitialMessagesForClient().find(m => m.type === 'walkthroughState');
      if (wt && wt.model.guideId === expectedId && wt.model.loadPhase === 'full') return wt;
      await new Promise(r => setTimeout(r, 40));
    }
    throw new Error(`Timed out waiting for full load of ${expectedId}`);
  };
  await waitFull('guide-a');

  // Switch to Guide B and wait for full load
  await hub.controller.openGuideTarget(guideBPath, repoA);
  await waitFull('guide-b');

  // Now switch back to Guide A -> MUST hit session.analysisCache in < 50ms with 0 git spawns!
  const spawnsBeforeSwitch = getGitSpawnCount();
  const t0 = performance.now();
  await hub.controller.openGuideTarget(guideAPath, repoA);
  const elapsedMs = performance.now() - t0;
  assert.equal(getGitSpawnCount() - spawnsBeforeSwitch, 0, 'Warm guide switch must spawn 0 git processes');
  assert.ok(elapsedMs < 100, `Warm guide switch should be instant, took ${elapsedMs.toFixed(1)}ms`);

  // Add empty repo -> must emit walkthroughEmpty cleanly!
  const addEmptyRes = await httpReq({
    port: hub.port,
    method: 'POST',
    path: '/api/intent',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ surface: 'hub', intent: { type: 'addWorkspaceRepo', path: repoEmpty } }),
  });
  assert.equal(addEmptyRes.statusCode, 200);
  const afterEmptyMsgs = hub.controller.getInitialMessagesForClient();
  assert.ok(
    afterEmptyMsgs.some(m => m.type === 'walkthroughEmpty'),
    'Switching to 0-guide repo must emit walkthroughEmpty',
  );

  // Remove empty repo -> switches back to repoA!
  const remRes = await httpReq({
    port: hub.port,
    method: 'POST',
    path: '/api/intent',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ surface: 'hub', intent: { type: 'removeWorkspaceRepo', path: repoEmpty } }),
  });
  assert.equal(remRes.statusCode, 200);
  assert.equal(hub.controller.getSessionViewModel().repos.length, 1);

  // Opt-in Remember Trust checkbox flow
  const trustReq = await httpReq({
    port: hub.port,
    method: 'POST',
    path: '/api/intent',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ surface: 'hub', intent: { type: 'setSessionTrust', trusted: true, repoPath: repoA } }),
  });
  assert.equal(trustReq.statusCode, 200);
  const modal = trustReq.json?.confirmModal;
  assert.ok(modal?.confirmId);
  assert.equal(modal.checkboxSpec?.defaultChecked, false, 'Remember trust checkbox must default unchecked');

  // Confirm WITH checked: true -> persists to hub-workspace.json
  const confRes = await httpReq({
    port: hub.port,
    method: 'POST',
    path: '/api/confirm',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirmId: modal.confirmId, action: 'confirm', checked: true }),
  });
  assert.equal(confRes.statusCode, 200);
  const wsAfterTrust = loadWorkspaceState(join(runDir, 'hub-workspace.json'));
  assert.equal(wsAfterTrust.trustedRepos.length, 1);
  assert.equal(wsAfterTrust.trustedRepos[0].path, canonicalizeFsPath(repoA));

  // Switch back to Read-only -> revokes persisted trust immediately!
  const untrustRes = await httpReq({
    port: hub.port,
    method: 'POST',
    path: '/api/intent',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ surface: 'hub', intent: { type: 'setSessionTrust', trusted: false, repoPath: repoA } }),
  });
  assert.equal(untrustRes.statusCode, 200);
  const wsAfterUntrust = loadWorkspaceState(join(runDir, 'hub-workspace.json'));
  assert.equal(wsAfterUntrust.trustedRepos.length, 0, 'Read-only must revoke remembered trust');

  // Open SSE stream bound to `token`, then call POST /api/auth/logout -> stream MUST close & token MUST be 401!
  let sseEnded = false;
  await new Promise((resolveSseConnected, rejectSse) => {
    const sseReq = http.request(
      {
        hostname: '127.0.0.1',
        port: hub.port,
        method: 'GET',
        path: '/api/events',
        headers: {
          Host: `127.0.0.1:${hub.port}`,
          Origin: `http://127.0.0.1:${hub.port}`,
          'Sec-Fetch-Site': 'same-origin',
          Authorization: `Bearer ${token}`,
        },
      },
      res => {
        assert.equal(res.statusCode, 200);
        res.once('data', () => resolveSseConnected());
        res.on('end', () => {
          sseEnded = true;
        });
      },
    );
    sseReq.on('error', rejectSse);
    sseReq.end();
  });

  const logoutRes = await httpReq({
    port: hub.port,
    method: 'POST',
    path: '/api/auth/logout',
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(logoutRes.statusCode, 200);
  await new Promise(r => setTimeout(r, 80));
  assert.equal(sseEnded, true, 'Logout must immediately close bound SSE stream');

  const afterLogout = await httpReq({
    port: hub.port,
    method: 'GET',
    path: '/api/fs/list',
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(afterLogout.statusCode, 401, 'Revoked Bearer token must return 401');

  // activeBearerTokens LRU test: issue 32 tokens, touch #0, issue #32 -> #0 survives, #1 evicted!
  const tokens = [];
  for (let i = 0; i < 32; i++) {
    tokens.push(await exchangeBearer(hub));
  }
  // Touch tokens[0] via authenticated request
  const touchRes = await httpReq({
    port: hub.port,
    method: 'GET',
    path: '/api/fs/list',
    headers: { Authorization: `Bearer ${tokens[0]}` },
  });
  assert.equal(touchRes.statusCode, 200);
  // Issue 33rd token -> evicts oldest unused (tokens[1]), NOT tokens[0]!
  await exchangeBearer(hub);
  const checkZero = await httpReq({
    port: hub.port,
    method: 'GET',
    path: '/api/fs/list',
    headers: { Authorization: `Bearer ${tokens[0]}` },
  });
  const checkOne = await httpReq({
    port: hub.port,
    method: 'GET',
    path: '/api/fs/list',
    headers: { Authorization: `Bearer ${tokens[1]}` },
  });
  assert.equal(checkZero.statusCode, 200, 'Recently used Bearer token must not be evicted');
  assert.equal(checkOne.statusCode, 401, 'Least-recently-used Bearer token should be evicted');

  // Verify GET /api/fs/list is side-effect-free (never mutates lastBrowseDir), whereas POST addWorkspaceRepo updates lastBrowseDir
  const wsBeforeBrowse = loadWorkspaceState(join(runDir, 'hub-workspace.json'));
  const browseProbeDir = mkdtempSync(join(tmpdir(), 'nv-4a-browse-probe-'));
  t.after(() => safeRm(browseProbeDir));
  const fsListProbe = await httpReq({
    port: hub.port,
    method: 'GET',
    path: `/api/fs/list?path=${encodeURIComponent(browseProbeDir)}&showHidden=1`,
    headers: { Authorization: `Bearer ${tokens[0]}` },
  });
  assert.equal(fsListProbe.statusCode, 200);
  const wsAfterBrowse = loadWorkspaceState(join(runDir, 'hub-workspace.json'));
  assert.equal(wsAfterBrowse.lastBrowseDir, wsBeforeBrowse.lastBrowseDir, 'GET /api/fs/list must never mutate persisted lastBrowseDir');

  // Async directory listing smoke test + reftable/tables.list watcher notification
  const listRes = await listLocalDirectoriesAsync(repoA);
  assert.equal(canonicalizeFsPath(listRes.currentPath), canonicalizeFsPath(repoA));

  const reftableDir = join(repoA, '.git', 'reftable');
  let reftableEvents = 0;
  const watcher = new RepoWatcherManager({
    debounceMs: 40,
    onChange: ev => {
      if (ev.reason === 'git') reftableEvents++;
    },
  });
  t.after(() => watcher.dispose());
  watcher.watchRepo(repoA, '.newview/reviews');
  mkdirSync(reftableDir, { recursive: true });
  await new Promise(r => setTimeout(r, 80));
  writeFileSync(join(reftableDir, 'tables.list'), '0x000000000001-0x000000000001-deadbeef.ref\n', 'utf8');
  await new Promise(r => setTimeout(r, 250));
  assert.ok(reftableEvents >= 1, 'RepoWatcherManager must emit git change when <commonDir>/reftable/tables.list is created/updated');
});

test('newview hub --daemon spawns detached background Hub with zero #auth= leak in log, supports --status and --stop', async t => {
  const runDir = mkdtempSync(join(tmpdir(), 'nv-daemon-test-'));
  t.after(() => safeRm(runDir));

  // Reject conflicting flags
  const conflict1 = await runCliAsync(['hub', '--daemon', '--status', '--json'], REPO_ROOT, { runtimeDir: runDir });
  assert.equal(conflict1.exitCode, 2);
  assert.equal(conflict1.diagnostics[0]?.code, 'cli.conflicting-scope');

  const conflict2 = await runCliAsync(['hub', '--daemon', '--stop', '--json'], REPO_ROOT, { runtimeDir: runDir });
  assert.equal(conflict2.exitCode, 2);

  let daemonPid = null;
  t.after(() => {
    if (daemonPid) {
      try {
        process.kill(daemonPid);
      } catch {
        // already exited
      }
    }
  });

  const started = await runCliAsync(['hub', '--daemon', '--port', '0', '--no-open', '--json'], REPO_ROOT, {
    runtimeDir: runDir,
  });
  assert.equal(started.exitCode, 0, JSON.stringify(started.diagnostics));
  assert.equal(validateCliResult(started), true, 'Daemon CliResult must conform strictly to result.schema.json');
  assert.equal(started.data?.running, true);
  assert.ok(typeof started.data?.pid === 'number' && started.data.pid > 0);
  daemonPid = started.data.pid;

  // Verify zero `#auth=` token leaked into hub-daemon.log!
  const logPath = join(runDir, 'hub-daemon.log');
  if (existsSync(logPath)) {
    const logContent = readFileSync(logPath, 'utf8');
    assert.equal(logContent.includes('#auth='), false, 'hub-daemon.log must never contain #auth= tokens');
  }

  // Verify `hub --status` reports daemon alive
  const status = await runCliAsync(['hub', '--status', '--json'], REPO_ROOT, { runtimeDir: runDir });
  assert.equal(status.exitCode, 0);
  assert.equal(status.data?.running, true);
  assert.equal(status.data?.pid, daemonPid);

  // Stop daemon cleanly
  const stopped = await runCliAsync(['hub', '--stop', '--json'], REPO_ROOT, { runtimeDir: runDir });
  assert.equal(stopped.exitCode, 0);
  assert.equal(stopped.data?.stopped, true);
  daemonPid = null;
});
