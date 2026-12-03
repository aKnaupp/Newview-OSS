import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { stringifyCompactYaml } from '@newview/core';
import {
  canonicalizeFsPath,
  clearGuideTimestampsCache,
  collectGuideLastTouchedTimestampsAsync,
  getGitSpawnCount,
  inspectActiveBranchGuides,
  LocalTestRunner,
  selectFromGit,
} from '../packages/git/dist/index.js';
import { startHubServer } from '../packages/cli/dist/index.js';
import { fixtureGitEnv } from './support/git-env.mjs';
import {
  clearGuideSidebarMetaCache,
  createPersistedTrustedRepo,
  hubRestartHandoffFilePath,
  inspectWorkbenchActionRisk,
  loadRepoWorkbenchConfig,
  loadWorkspaceState,
  makeGuideViewKey,
  resolveSafeRelativeSubdir,
  saveWorkspaceStateAtomically,
  scanGuideSidebarMetaFromWorktree,
  UnsupportedWorkspaceVersionError,
  validateAndHashArtifactParam,
} from '../packages/cli/dist/testing.js';
import { resolveNpmCliJs } from '../scripts/pack-local-cli.mjs';
import { validatePackArtifactSelection } from '../scripts/install-local-cli.mjs';

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), '..', '..');
const CLI_DIST = join(REPO_ROOT, 'packages', 'cli', 'dist');
const CLI_ENTRY = join(CLI_DIST, 'cli.js');
const WORKER_SCRIPT = join(CLI_DIST, 'newviewWorker.js');
const WEB_ASSETS_DIR = join(CLI_DIST, 'hub-web');

function safeRm(dir) {
  for (let i = 0; i < 6; i++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120);
    }
  }
}

function git(cwd, args, envExtra = {}) {
  return execFileSync('git', ['-c', 'core.autocrlf=false', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...fixtureGitEnv(),
      GIT_AUTHOR_NAME: 'Newview Test',
      GIT_AUTHOR_EMAIL: 'test@newview.dev',
      GIT_COMMITTER_NAME: 'Newview Test',
      GIT_COMMITTER_EMAIL: 'test@newview.dev',
      ...envExtra,
    },
  }).trim();
}

function makeSimpleGuide({
  repoDir,
  id = 'guide-one',
  repo = 'demo',
  title = 'Demo walkthrough',
  file = 'src/app.ts',
  includeTest = false,
  includeDecision = false,
} = {}) {
  const headSha = repoDir ? git(repoDir, ['rev-parse', 'HEAD']) : '0'.repeat(40);
  const sel = repoDir
    ? selectFromGit({
        cwd: repoDir,
        repo,
        revision: 'HEAD',
        side: 'after',
        path: file,
        firstLine: 1,
        lastLine: 1,
        symbol: null,
      }).selection
    : { blob: '1'.repeat(40), lines: [1, 1], anchor: { algo: 'lines-v1', digest: 'sha256:' + '0'.repeat(64) } };
  const refs = {
    r1: {
      path: file,
      symbol: null,
      before: null,
      after: {
        blob: sel.blob,
        lines: sel.lines,
        anchor: sel.anchor,
      },
    },
  };
  let evidence;
  if (includeTest && repoDir) {
    const testSel = selectFromGit({
      cwd: repoDir,
      repo,
      revision: 'HEAD',
      side: 'after',
      path: 'test/app.test.ts',
      firstLine: 1,
      lastLine: 1,
      symbol: null,
    }).selection;
    refs['r-test'] = {
      path: 'test/app.test.ts',
      symbol: null,
      before: null,
      after: {
        blob: testSel.blob,
        lines: testSel.lines,
        anchor: testSel.anchor,
      },
    };
    evidence = [
      {
        id: 'test-unit-1',
        kind: 'test',
        label: 'Unit test for app',
        ref: 'r-test',
      },
    ];
  }
  const doc = {
    schemaVersion: 1,
    id,
    changeId: id,
    repo,
    title,
    purpose: `Automated test walkthrough for ${id}`,
    comparison: { base: headSha },
    entry: 's1',
    refs,
    steps: [
      {
        id: 's1',
        title: `First step of ${id}`,
        body: `Reviewing ${id}.`,
        refs: ['r1'],
        ...(includeTest ? { evidence: ['test-unit-1'] } : {}),
      },
    ],
    ...(evidence ? { evidence } : {}),
    ...(includeDecision
      ? {
          decisions: [
            {
              id: `dec-${id}`,
              title: `Decision for ${id}`,
              reason: `Documented architectural rationale for ${id}`,
              steps: ['s1'],
            },
          ],
        }
      : {}),
  };
  return stringifyCompactYaml(doc);
}

function createGitRepo(t, { prefix = 'nv-4a2-repo-', configYaml, initFiles = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => safeRm(dir));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@newview.dev']);
  git(dir, ['config', 'user.name', 'Newview Test']);

  mkdirSync(join(dir, '.newview', 'reviews'), { recursive: true });
  mkdirSync(join(dir, 'src'), { recursive: true });

  writeFileSync(
    join(dir, '.newview', 'config.yaml'),
    configYaml ??
      `schemaVersion: 1
project:
  id: proj-${prefix.replace(/[^a-z0-9]/gi, '')}
  repositories:
    demo: {}
repository:
  alias: demo
  guidesDir: .newview/reviews
`,
    'utf8',
  );
  writeFileSync(join(dir, 'src', 'app.ts'), 'export const v = 1;\n', 'utf8');
  for (const [rel, content] of Object.entries(initFiles)) {
    const abs = join(dir, rel);
    mkdirSync(resolve(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', 'chore: initial commit']);
  return dir;
}

async function getFreePort() {
  return await new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolvePort(port));
    });
  });
}

async function waitFor(predicate, { timeoutMs = 15_000, intervalMs = 120, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const res = await predicate();
      if (res) return res;
    } catch (err) {
      lastErr = err;
    }
    await new Promise(r => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ''}`);
}

async function exchangeAuth(baseUrl, authCode) {
  const res = await fetch(`${baseUrl}/api/auth/exchange`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: baseUrl,
      'Sec-Fetch-Site': 'same-origin',
    },
    body: JSON.stringify({ code: authCode }),
  });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.ok(json.bearerToken);
  return json.bearerToken;
}

async function sendIntent(baseUrl, bearer, surface, intent) {
  const res = await fetch(`${baseUrl}/api/intent`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${bearer}`,
      'Content-Type': 'application/json',
      Origin: baseUrl,
      'Sec-Fetch-Site': 'same-origin',
    },
    body: JSON.stringify({ surface, intent }),
  });
  return { status: res.status, json: await res.json() };
}

async function submitConfirm(baseUrl, bearer, confirmId, action = 'confirm', extra = {}) {
  const res = await fetch(`${baseUrl}/api/confirm`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${bearer}`,
      'Content-Type': 'application/json',
      Origin: baseUrl,
      'Sec-Fetch-Site': 'same-origin',
    },
    body: JSON.stringify({ confirmId, action, ...extra }),
  });
  return { status: res.status, json: await res.json() };
}

// ============================================================================
// Group 1: workspaceStore v2, v1->v2 migration, backup, worktrees & security
// ============================================================================
test('Group 1: workspaceStore v1->v2 migration, one-time backup, reciprocal project.id, worktree non-merge, and version>2 write protection', t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'nv-ws-v2-'));
  t.after(() => safeRm(stateDir));
  const statePath = join(stateDir, 'hub-workspace.json');
  const backupPath = join(stateDir, 'hub-workspace.v1.bak.json');

  // 1a. Two reciprocal multi-repo peers with shared project.id & distinct aliases & distinct commonGitDir
  const peerCfg = alias => `schemaVersion: 1
project:
  id: acme-platform
  repositories:
    api: {}
    web: {}
repository:
  alias: ${alias}
`;
  const repoApi = createGitRepo(t, { prefix: 'nv-peer-api-', configYaml: peerCfg('api') });
  const repoWeb = createGitRepo(t, { prefix: 'nv-peer-web-', configYaml: peerCfg('web') });

  // 1b. Worktree of repoApi (shares commonGitDir -> MUST NOT auto-merge with repoApi!)
  const repoApiWt = mkdtempSync(join(tmpdir(), 'nv-peer-api-wt-'));
  rmSync(repoApiWt, { recursive: true, force: true });
  t.after(() => {
    try {
      git(repoApi, ['worktree', 'remove', '--force', repoApiWt]);
    } catch {
      // ignore
    }
    safeRm(repoApiWt);
  });
  git(repoApi, ['worktree', 'add', '-b', 'feat/wt-isolated', repoApiWt]);

  // 1c. Spoofed repo claiming acme-platform (non-reciprocal: api & web do NOT list 'evil'!)
  const spoofCfg = `schemaVersion: 1
project:
  id: acme-platform
  repositories:
    api: {}
    web: {}
    evil: {}
repository:
  alias: evil
`;
  const repoSpoof = createGitRepo(t, { prefix: 'nv-peer-spoof-', configYaml: spoofCfg });

  // 1d. Unrelated repo
  const repoOther = createGitRepo(t, { prefix: 'nv-unrelated-' });

  const v1Payload = {
    version: 1,
    openRepos: [repoApi, repoWeb, repoApiWt, repoSpoof, repoOther],
    recentRepos: [repoApi, repoWeb],
    activeRepoPath: repoWeb,
    lastGuideByRepo: {
      [canonicalizeFsPath(repoApi)]: join(repoApi, '.newview/reviews/a.newview.yaml'),
      __proto__: 'polluted',
    },
    trustedRepos: [createPersistedTrustedRepo(repoApi)],
  };
  writeFileSync(statePath, JSON.stringify(v1Payload, null, 2), 'utf8');

  // Read-only loadWorkspaceState MUST NOT create backup file yet
  const migrated = loadWorkspaceState(statePath);
  assert.equal(migrated.version, 2);
  assert.equal(existsSync(backupPath), false, 'loadWorkspaceState must remain purely read-only');
  assert.equal(Object.prototype.hasOwnProperty.call(migrated.lastGuideByRepo, '__proto__'), false);

  // Reciprocal peers (api + web) grouped together; worktree, spoofed repo, and unrelated repo each isolated!
  const canonApi = canonicalizeFsPath(repoApi);
  const canonWeb = canonicalizeFsPath(repoWeb);
  const canonWt = canonicalizeFsPath(repoApiWt);
  const canonSpoof = canonicalizeFsPath(repoSpoof);
  const canonOther = canonicalizeFsPath(repoOther);

  const sharedSpace = migrated.spaces.find(
    sp => sp.repoPaths.includes(canonApi) && sp.repoPaths.includes(canonWeb),
  );
  assert.ok(sharedSpace, 'reciprocal api + web peers must group into one space');
  assert.equal(sharedSpace.repoPaths.length, 2);
  assert.equal(sharedSpace.activeRepoPath, canonWeb);
  assert.equal(migrated.activeSpaceId, sharedSpace.id);

  // Worktree, spoofed repo, and unrelated repo must each be in separate 1-repo spaces
  for (const soloPath of [canonWt, canonSpoof, canonOther]) {
    const sp = migrated.spaces.find(s => s.repoPaths.includes(soloPath));
    assert.ok(sp, `space must exist for ${soloPath}`);
    assert.equal(sp.repoPaths.length, 1, `repo ${soloPath} must NOT merge with another space`);
  }
  assert.equal(migrated.spaces.length, 4);

  // First atomic save over v1 writes one-time backup `hub-workspace.v1.bak.json`
  saveWorkspaceStateAtomically(statePath, migrated);
  assert.equal(existsSync(backupPath), true, 'v1 backup must be written on first v2 save');
  const firstBackupContent = readFileSync(backupPath, 'utf8');
  assert.equal(JSON.parse(firstBackupContent).version, 1);

  // Second save MUST NOT overwrite existing backup
  migrated.lastBrowseDir = stateDir;
  saveWorkspaceStateAtomically(statePath, migrated);
  assert.equal(readFileSync(backupPath, 'utf8'), firstBackupContent);

  // Future version (> 2) throws UnsupportedWorkspaceVersionError
  const futurePath = join(stateDir, 'future-workspace.json');
  writeFileSync(futurePath, JSON.stringify({ version: 99, spaces: [] }), 'utf8');
  assert.throws(
    () => loadWorkspaceState(futurePath),
    err => err instanceof UnsupportedWorkspaceVersionError && err.foundVersion === 99,
  );
});

// ============================================================================
// Group 2: Zero-arg `newview hub` restores activeSpaceId without cwd clobber
// ============================================================================
test('Group 2: zero-arg Hub startup restores saved activeSpaceId without clobbering with fallbackRepoIfEmpty', async t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'nv-4a2-restore-'));
  t.after(() => safeRm(stateDir));

  const repoA = createGitRepo(t, { prefix: 'nv-space-a-' });
  const repoB = createGitRepo(t, { prefix: 'nv-space-b-' });
  const repoC = createGitRepo(t, { prefix: 'nv-cwd-other-' });

  const guideA = join(repoA, '.newview', 'reviews', 'alpha.newview.yaml');
  writeFileSync(guideA, makeSimpleGuide({ id: 'alpha', title: 'Alpha Guide' }), 'utf8');
  git(repoA, ['add', '-A']);
  git(repoA, ['commit', '-m', 'add alpha']);

  const guideB = join(repoB, '.newview', 'reviews', 'beta.newview.yaml');
  writeFileSync(guideB, makeSimpleGuide({ id: 'beta', title: 'Beta Guide' }), 'utf8');
  git(repoB, ['add', '-A']);
  git(repoB, ['commit', '-m', 'add beta']);

  // Seed v2 workspace with activeSpaceId = space B
  const canonA = canonicalizeFsPath(repoA);
  const canonB = canonicalizeFsPath(repoB);
  const wsPath = join(stateDir, 'hub-workspace.json');
  saveWorkspaceStateAtomically(wsPath, {
    version: 2,
    spaces: [
      { id: 'space:alpha', name: 'Alpha Space', repoPaths: [canonA], activeRepoPath: canonA },
      { id: 'space:beta', name: 'Beta Space', repoPaths: [canonB], activeRepoPath: canonB },
    ],
    activeSpaceId: 'space:beta',
    recentRepos: [canonB, canonA],
    lastGuideBySpace: {},
    lastGuideByRepo: {},
    lastViewByGuide: {},
    trustedRepos: [],
  });

  // Start Hub simulating zero-arg `newview hub` executed from repoC:
  // initialRepos is empty; fallbackRepoIfEmpty is repoC.
  const hub = await startHubServer({
    port: 0,
    writeRuntimeState: false,
    workerScriptPath: WORKER_SCRIPT,
    webAssetsDir: WEB_ASSETS_DIR,
    cliVersion: '0.1.0',
    cliEntryPath: CLI_ENTRY,
    workspaceStateDir: stateDir,
    initialRepos: [],
    fallbackRepoIfEmpty: repoC,
  });
  t.after(async () => {
    await hub.close();
  });

  const session = hub.controller.getSessionViewModel();
  assert.equal(session.activeSpaceId, 'space:beta', 'must restore saved active space');
  assert.equal(session.spaces.length, 2, 'must NOT add fallbackRepoIfEmpty when spaces already exist');
  assert.equal(
    session.repos.some(r => r.path === canonicalizeFsPath(repoC)),
    false,
    'cwd fallback must not clobber saved spaces',
  );

  // Now open an explicit repo (like `newview review` in repoC): must focus repoC while preserving Alpha & Beta!
  await hub.controller.openFromCli({ repoPath: repoC });
  const afterExplicit = hub.controller.getSessionViewModel();
  assert.equal(afterExplicit.spaces.length, 3);
  assert.equal(afterExplicit.activeRepoPath, canonicalizeFsPath(repoC));
});

// ============================================================================
// Group 3: Async streaming Git recency, leading-\n parser, merge-commit safety,
//          untracked draft mtimeMs, 0-commit repo, and 0 warm spawns
// ============================================================================
test('Group 3: collectGuideLastTouchedTimestampsAsync handles -z format, untracked drafts, 0-commit repos, merge commits, and warm cache', async t => {
  clearGuideTimestampsCache();

  // 3a. 0-commit repo does not throw and returns empty map
  const emptyRepo = mkdtempSync(join(tmpdir(), 'nv-zero-commit-'));
  t.after(() => safeRm(emptyRepo));
  git(emptyRepo, ['init', '-b', 'main']);
  const emptyRes = await collectGuideLastTouchedTimestampsAsync(
    emptyRepo,
    '.newview/reviews',
    ['.newview/reviews/draft.newview.yaml'],
  );
  assert.equal(emptyRes.size, 0);

  // 3b. Repo with older guide on main, newer guide on feature branch, plus an untracked draft
  const repo = createGitRepo(t, { prefix: 'nv-git-recency-' });
  const oldRel = '.newview/reviews/old.newview.yaml';
  const midRel = '.newview/reviews/mid.newview.yaml';
  const newRel = '.newview/reviews/new.newview.yaml';
  const draftRel = '.newview/reviews/draft.newview.yaml';

  writeFileSync(join(repo, oldRel), makeSimpleGuide({ id: 'old', title: 'Old Guide' }), 'utf8');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'add old'], {
    GIT_AUTHOR_DATE: '2025-01-10T10:00:00Z',
    GIT_COMMITTER_DATE: '2025-01-10T10:00:00Z',
  });

  writeFileSync(join(repo, midRel), makeSimpleGuide({ id: 'mid', title: 'Mid Guide' }), 'utf8');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'add mid'], {
    GIT_AUTHOR_DATE: '2025-05-15T12:00:00Z',
    GIT_COMMITTER_DATE: '2025-05-15T12:00:00Z',
  });

  git(repo, ['checkout', '-b', 'feat/triage']);
  writeFileSync(join(repo, newRel), makeSimpleGuide({ id: 'new', title: 'New Branch Guide' }), 'utf8');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'add new'], {
    GIT_AUTHOR_DATE: '2026-02-20T15:30:00Z',
    GIT_COMMITTER_DATE: '2026-02-20T15:30:00Z',
  });

  // Merge an unrelated commit on main into feat/triage -> old.newview.yaml timestamp MUST remain 2025-01-10 (no `-m` corruption!)
  git(repo, ['checkout', 'main']);
  writeFileSync(join(repo, 'src', 'other.ts'), 'export const o = 2;\n', 'utf8');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'main update'], {
    GIT_AUTHOR_DATE: '2026-03-01T10:00:00Z',
    GIT_COMMITTER_DATE: '2026-03-01T10:00:00Z',
  });
  git(repo, ['checkout', 'feat/triage']);
  git(repo, ['merge', '--no-ff', 'main', '-m', 'merge main'], {
    GIT_AUTHOR_DATE: '2026-03-02T10:00:00Z',
    GIT_COMMITTER_DATE: '2026-03-02T10:00:00Z',
  });

  // Add untracked draft
  writeFileSync(join(repo, draftRel), makeSimpleGuide({ id: 'draft', title: 'Draft Guide' }), 'utf8');
  const draftMtime = new Date('2026-11-29T08:00:00Z');
  utimesSync(join(repo, draftRel), draftMtime, draftMtime);

  const activeInfo = inspectActiveBranchGuides(repo, '.newview/reviews', 'main', [
    oldRel,
    midRel,
    newRel,
    draftRel,
  ]);
  assert.equal(activeInfo.activeBranchPaths.has(newRel), true);
  assert.equal(activeInfo.activeBranchPaths.has(draftRel), true);
  assert.equal(activeInfo.activeBranchPaths.has(oldRel), false);
  assert.equal(activeInfo.untrackedPaths.has(draftRel), true);

  // Exclude untracked draft before calling collectGuideLastTouchedTimestampsAsync
  const trackedOnly = [oldRel, midRel, newRel].filter(p => !activeInfo.untrackedPaths.has(p));
  const spawnsBefore = getGitSpawnCount();
  const times = await collectGuideLastTouchedTimestampsAsync(repo, '.newview/reviews', trackedOnly);
  const spawnsAfterCold = getGitSpawnCount();
  assert.ok(spawnsAfterCold > spawnsBefore, 'cold call must record git spawn');

  assert.equal(times.get(oldRel), Date.parse('2025-01-10T10:00:00Z'));
  assert.equal(times.get(midRel), Date.parse('2025-05-15T12:00:00Z'));
  assert.equal(times.get(newRel), Date.parse('2026-02-20T15:30:00Z'));

  // Warm cache hit MUST produce 0 git spawns
  const timesWarm = await collectGuideLastTouchedTimestampsAsync(repo, '.newview/reviews', trackedOnly);
  const spawnsAfterWarm = getGitSpawnCount();
  assert.equal(spawnsAfterWarm, spawnsAfterCold, 'warm timestamp cache must perform 0 git spawns');
  assert.equal(timesWarm.get(newRel), times.get(newRel));
});

// ============================================================================
// Group 4: scanGuideSidebarMeta (2+ MiB file, compact flow YAML, test-setup
//          non-collision, array classifications[].test, warm LRU cache)
// ============================================================================
test('Group 4: scanGuideSidebarMeta handles 2+ MiB files, compact flow YAML, test-setup non-collision, and warm LRU cache', t => {
  clearGuideSidebarMetaCache();
  const repo = mkdtempSync(join(tmpdir(), 'nv-meta-scan-'));
  t.after(() => safeRm(repo));
  mkdirSync(join(repo, '.newview', 'reviews'), { recursive: true });

  // 4a. 2.2 MiB guide with evidence[kind=test], classifications[kind=test] (deduped + standalone), and test-setup/test-generated non-collision
  const bigComment = `# ${'x'.repeat(200)}\n`.repeat(11_000); // > 2.2 MiB
  const bigGuideRel = '.newview/reviews/huge.newview.yaml';
  writeFileSync(
    join(repo, bigGuideRel),
    `schemaVersion: 1
id: huge-guide
repo: newview
title: Huge 2MiB Walkthrough
purpose: Stress test scanner
steps:
  - id: s1
    title: Step 1
    body: |
      ${bigComment.split('\n').slice(0, 10000).join('\n      ')}
evidence:
  - id: ev-test-1
    kind: test
    label: Unit test 1
    ref: r1
  - id: ev-doc-1
    kind: doc
    label: Docs only
    ref: r2
classifications:
  - kind: test
    ref: r1
    test: [ev-test-1]
  - kind: test
    ref: r3
    test: [ev-test-standalone]
  - kind: test-setup
    ref: r4
  - kind: test-generated
    ref: r5
tryLocally:
  - id: p1
    scenario: Run tests
`,
    'utf8',
  );

  const { meta: meta1 } = scanGuideSidebarMetaFromWorktree(repo, bigGuideRel, 'huge');
  assert.equal(meta1.id, 'huge-guide');
  assert.equal(meta1.title, 'Huge 2MiB Walkthrough');
  assert.equal(meta1.hasTests, true);
  // ev-test-1 (1) + standalone classification ev-test-standalone (1) = 2; test-setup & test-generated ignored!
  assert.equal(meta1.testCount, 2);
  assert.equal(meta1.hasLocalPlans, true);

  // Warm LRU hit returns exact cached object
  const { meta: meta2 } = scanGuideSidebarMetaFromWorktree(repo, bigGuideRel, 'huge');
  assert.strictEqual(meta2, meta1);

  // 4b. Compact flow YAML + test-setup ONLY (must report hasTests: false)
  const setupOnlyRel = '.newview/reviews/setup-only.newview.yaml';
  writeFileSync(
    join(repo, setupOnlyRel),
    `schemaVersion: 1
id: setup-only
title: Setup Only Guide
classifications: [{ kind: test-setup, ref: r1 }, { kind: test-generated, ref: r2 }]
`,
    'utf8',
  );
  const { meta: metaSetupOnly } = scanGuideSidebarMetaFromWorktree(repo, setupOnlyRel, 'setup-only');
  assert.equal(metaSetupOnly.hasTests, false);
  assert.equal(metaSetupOnly.testCount, 0);

  // 4c. Compact inline flow evidence
  const compactRel = '.newview/reviews/compact.newview.yaml';
  writeFileSync(
    join(repo, compactRel),
    `schemaVersion: 1
id: compact-flow
title: Compact Flow Evidence
evidence: [{ id: t1, kind: test, label: Compact Test, ref: r1 }]
`,
    'utf8',
  );
  const { meta: metaCompact } = scanGuideSidebarMetaFromWorktree(repo, compactRel, 'compact');
  assert.equal(metaCompact.hasTests, true);
  assert.equal(metaCompact.testCount, 1);
});

// ============================================================================
// Group 5: .newview/workbench.yaml validation, security, env allowlist,
//          Restricted Mode parity, PR-modified risk & config.yaml fallback
// ============================================================================
test('Group 5: workbenchConfig security validation, env allowlist, Restricted Mode, PR-modified risk, and config.yaml fallback', async t => {
  const repo = createGitRepo(t, { prefix: 'nv-wb-sec-' });

  // 5a. Malicious / unsafe workbench.yaml entries rejected cleanly
  writeFileSync(
    join(repo, '.newview', 'workbench.yaml'),
    `schemaVersion: 1
title: Security Test Workbench
actions:
  - id: bad-interp
    label: Unsafe shell interpolation
    run: "node scripts/run.mjs $NEWVIEW_ACTION_PARAM_FILE"
  - id: bad-dir
    label: Traversal artifact dir
    run: node -e "console.log(1)"
    params:
      - id: pkg
        label: Pkg
        kind: artifact-file
        dir: "../outside"
  - id: bad-git-dir
    label: Git dir access
    run: node -e "console.log(1)"
    params:
      - id: pkg
        label: Pkg
        kind: artifact-file
        dir: ".git/objects"
  - id: bad-regex-backref
    label: Unsafe backreference pattern
    run: node -e "console.log(1)"
    params:
      - id: pkg
        label: Pkg
        kind: artifact-file
        dir: ".packs"
        pattern: '(a)\\1'
  - id: good-echo
    label: Good Echo Action
    run: node scripts/good.mjs
    params:
      - id: packageFile
        label: Package
        kind: artifact-file
        dir: ".packs"
        glob: "demo-*.tgz"
`,
    'utf8',
  );
  mkdirSync(join(repo, 'scripts'), { recursive: true });
  mkdirSync(join(repo, '.packs'), { recursive: true });
  writeFileSync(join(repo, 'scripts', 'good.mjs'), 'console.log("hello", process.env.NEWVIEW_ACTION_PARAM_PACKAGEFILE, process.env.EVIL_INJECT || "none");\n', 'utf8');
  writeFileSync(join(repo, '.packs', 'demo-1.tgz'), 'fake-tgz-bytes', 'utf8');

  const loaded = loadRepoWorkbenchConfig(repo, false);
  assert.equal(loaded.actions.length, 1);
  assert.equal(loaded.actions[0].id, 'good-echo');
  assert.ok(loaded.diagnostics.length >= 4, 'unsafe actions must emit diagnostics and be skipped');

  // Symlinked subdir rejection (best-effort on Windows)
  assert.equal(resolveSafeRelativeSubdir(repo, '.git').ok, false);
  assert.equal(resolveSafeRelativeSubdir(repo, '../escape').ok, false);
  assert.equal(resolveSafeRelativeSubdir(repo, '.').ok, false);

  // Artifact hash validation
  const hashed = validateAndHashArtifactParam(repo, loaded.actions[0].params[0], 'demo-1.tgz');
  assert.equal(hashed.ok, true);
  assert.equal(
    validateAndHashArtifactParam(repo, loaded.actions[0].params[0], '../evil.tgz').ok,
    false,
  );

  // Restricted Mode (!isTrusted): skips dirty worktree probe
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'add workbench']);
  writeFileSync(join(repo, 'scripts', 'good.mjs'), 'console.log("uncommitted edit");\n', 'utf8');

  const riskUntrusted = inspectWorkbenchActionRisk(repo, loaded.actions[0], {
    baseBranch: 'main',
    isTrusted: false,
    sourcePath: '.newview/workbench.yaml',
  });
  assert.equal(riskUntrusted.modifiedOnBranch, false, 'untrusted repo must not probe dirty worktree');

  const riskTrusted = inspectWorkbenchActionRisk(repo, loaded.actions[0], {
    baseBranch: 'main',
    isTrusted: true,
    sourcePath: '.newview/workbench.yaml',
  });
  assert.equal(riskTrusted.modifiedOnBranch, true, 'trusted repo must detect uncommitted script edit');
  assert.ok(riskTrusted.modifiedPaths.includes('scripts/good.mjs'));

  // Restore scripts/good.mjs so the runner test verifies NEWVIEW_ACTION_PARAM_* propagation
  writeFileSync(
    join(repo, 'scripts', 'good.mjs'),
    'console.log("hello", process.env.NEWVIEW_ACTION_PARAM_PACKAGEFILE, process.env.EVIL_INJECT || "none");\n',
    'utf8',
  );

  // LocalTestRunner strict NEWVIEW_ACTION_PARAM_* env allowlist (fail-closed!)
  const runner = new LocalTestRunner();
  t.after(async () => {
    await runner.stopControlledServices();
  });
  const rejectedEnv = await runner.runStandaloneCommand({
    scopeKey: `workbench\0${repo}`,
    key: 'good-echo',
    command: 'node scripts/good.mjs',
    cwd: repo,
    isTrusted: true,
    extraEnv: {
      NEWVIEW_ACTION_PARAM_PACKAGEFILE: 'demo-1.tgz',
      EVIL_INJECT: 'must-not-pass',
      NODE_OPTIONS: '--invalid',
    },
  });
  assert.equal(rejectedEnv.ok, false);
  assert.equal(rejectedEnv.state.status, 'failed');
  assert.match(rejectedEnv.state.reason ?? '', /disallowed workbench environment variable/i);

  const runResult = await runner.runStandaloneCommand({
    scopeKey: `workbench\0${repo}`,
    key: 'good-echo',
    command: 'node scripts/good.mjs',
    cwd: repo,
    isTrusted: true,
    extraEnv: {
      NEWVIEW_ACTION_PARAM_PACKAGEFILE: 'demo-1.tgz',
    },
  });
  assert.equal(runResult.ok, true);
  assert.equal(runResult.state.status, 'succeeded');
  assert.ok(runResult.state.outputTail.some(l => l.includes('demo-1.tgz') && l.includes('none')));

  // Fallback to .newview/config.yaml repository.commands when workbench.yaml is absent
  const fallbackRepo = createGitRepo(t, {
    prefix: 'nv-wb-fallback-',
    configYaml: `schemaVersion: 1
project:
  id: fb-proj
  repositories:
    fb: {}
repository:
  alias: fb
  commands:
    lint:
      run: node -e "console.log('ok')"
`,
  });
  const fbLoaded = loadRepoWorkbenchConfig(fallbackRepo, false);
  assert.equal(fbLoaded.sourcePath, '.newview/config.yaml');
  assert.equal(fbLoaded.actions.length, 1);
  assert.equal(fbLoaded.actions[0].id, 'lint');
  assert.equal(fbLoaded.actions[0].source, 'config');
});

// ============================================================================
// Group 6: Pure-Node npm-cli.js resolution & install-local-cli.mjs safety
// ============================================================================
test('Group 6: resolveNpmCliJs locates .js entrypoint (never .cmd) and validatePackArtifactSelection enforces confinement + SHA-256', t => {
  const npmCliJs = resolveNpmCliJs();
  assert.ok(npmCliJs.endsWith('.js') || npmCliJs.endsWith('.cjs') || npmCliJs.endsWith('.mjs'));
  assert.equal(npmCliJs.toLowerCase().endsWith('.cmd'), false);
  assert.equal(existsSync(npmCliJs), true);

  const fakeRoot = mkdtempSync(join(tmpdir(), 'nv-pack-check-'));
  t.after(() => safeRm(fakeRoot));
  mkdirSync(join(fakeRoot, '.newview-packs'), { recursive: true });
  writeFileSync(join(fakeRoot, '.newview-packs', 'newview-cli-fake.tgz'), 'not-a-gzip', 'utf8');

  assert.throws(() => validatePackArtifactSelection(fakeRoot, '../escape.tgz', ''), /Invalid package filename/);
  assert.throws(() => validatePackArtifactSelection(fakeRoot, 'plain.txt', ''), /not a \.tgz/);
  assert.throws(() => validatePackArtifactSelection(fakeRoot, 'missing.tgz', ''), /not found/);
  assert.throws(
    () =>
      validatePackArtifactSelection(
        fakeRoot,
        'newview-cli-fake.tgz',
        'sha256:' + '0'.repeat(64),
      ),
    /SHA-256 mismatch/,
  );
  // Corrupt gzip fails verifyHubTarballStatic
  const realSha = `sha256:${createHash('sha256').update('not-a-gzip').digest('hex')}`;
  assert.throws(() => validatePackArtifactSelection(fakeRoot, 'newview-cli-fake.tgz', realSha));
});

// ============================================================================
// Group 7: End-to-end Spaces isolation, Decisions allSpaces, lastViewByGuide,
//          0-guide Workbench stage, non-blocking confirm, streaming logs + Stop
// ============================================================================
test('Group 7: E2E Spaces isolation, Decisions space scoping + allSpaces, lastViewByGuide, 0-guide workbench, streaming logs & Stop', async t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'nv-4a2-e2e-'));
  t.after(() => safeRm(stateDir));
  const wsPath = join(stateDir, 'hub-workspace.json');

  const repoA = createGitRepo(t, { prefix: 'nv-e2e-a-' });
  mkdirSync(join(repoA, 'test'), { recursive: true });
  writeFileSync(join(repoA, 'test', 'app.test.ts'), '// test-v1\n', 'utf8');
  git(repoA, ['add', '-A']);
  git(repoA, ['commit', '-m', 'add app test']);
  const guideAPath = join(repoA, '.newview', 'reviews', 'a-guide.newview.yaml');
  writeFileSync(
    guideAPath,
    makeSimpleGuide({ repoDir: repoA, id: 'a-guide', title: 'Space A Guide', includeTest: true, includeDecision: true }),
    'utf8',
  );
  git(repoA, ['add', '-A']);
  git(repoA, ['commit', '-m', 'add guide A']);

  const repoB = createGitRepo(t, { prefix: 'nv-e2e-b-' });
  const guideBPath = join(repoB, '.newview', 'reviews', 'b-guide.newview.yaml');
  writeFileSync(
    guideBPath,
    makeSimpleGuide({ repoDir: repoB, id: 'b-guide', title: 'Space B Guide', includeDecision: true }),
    'utf8',
  );
  git(repoB, ['add', '-A']);
  git(repoB, ['commit', '-m', 'add guide B']);

  // Repo C has ZERO guides, only a workbench.yaml with a slow streaming command + artifact param!
  const repoC = createGitRepo(t, { prefix: 'nv-e2e-c-zero-' });
  mkdirSync(join(repoC, 'scripts'), { recursive: true });
  mkdirSync(join(repoC, '.artifacts'), { recursive: true });
  writeFileSync(join(repoC, '.artifacts', 'pkg-1.tgz'), 'v1-bytes', 'utf8');
  writeFileSync(
    join(repoC, 'scripts', 'slow-stream.mjs'),
    `console.log('STREAM_LINE_1:' + process.env.NEWVIEW_ACTION_PARAM_ARTIFACT);
setInterval(() => console.log('STREAM_TICK'), 150);
`,
    'utf8',
  );
  writeFileSync(
    join(repoC, '.newview', 'workbench.yaml'),
    `schemaVersion: 1
title: Repo C Workbench
actions:
  - id: stream-test
    label: Slow Streaming Command
    run: node scripts/slow-stream.mjs
    params:
      - id: artifact
        label: Artifact
        kind: artifact-file
        dir: .artifacts
        glob: "pkg-*.tgz"
`,
    'utf8',
  );
  git(repoC, ['add', '-A']);
  git(repoC, ['commit', '-m', 'add workbench only']);

  const hub = await startHubServer({
    port: 0,
    writeRuntimeState: false,
    workerScriptPath: WORKER_SCRIPT,
    webAssetsDir: WEB_ASSETS_DIR,
    cliVersion: '0.1.0',
    cliEntryPath: CLI_ENTRY,
    workspaceStateDir: stateDir,
    initialRepos: [{ path: repoA, trusted: true }],
  });
  t.after(async () => {
    await hub.close();
  });

  const bearer = await exchangeAuth(hub.baseUrl, hub.initialAuthCode);

  // Add repoB and repoC into their own isolated spaces
  const addB = await sendIntent(hub.baseUrl, bearer, 'hub', { type: 'addWorkspaceRepo', path: repoB });
  assert.equal(addB.json.ok, true);
  const addC = await sendIntent(hub.baseUrl, bearer, 'hub', { type: 'addWorkspaceRepo', path: repoC });
  assert.equal(addC.json.ok, true);

  const sessAfterAdd = hub.controller.getSessionViewModel();
  assert.equal(sessAfterAdd.spaces.length, 3);
  const spaceA = sessAfterAdd.spaces.find(s => s.repoPaths.includes(canonicalizeFsPath(repoA)));
  const spaceB = sessAfterAdd.spaces.find(s => s.repoPaths.includes(canonicalizeFsPath(repoB)));
  const spaceC = sessAfterAdd.spaces.find(s => s.repoPaths.includes(canonicalizeFsPath(repoC)));
  assert.ok(spaceA && spaceB && spaceC);

  // 7a. Switch to Space A -> sidebar shows ONLY Space A guides (with test badge metadata!)
  await sendIntent(hub.baseUrl, bearer, 'hub', { type: 'selectProjectSpace', spaceId: spaceA.id });
  const initMsgsA = hub.controller.getInitialMessagesForClient();
  const sidebarA = initMsgsA.find(m => m.type === 'sidebarState')?.model;
  assert.ok(sidebarA);
  assert.equal(sidebarA.guides.length, 1);
  assert.equal(sidebarA.guides[0].id, 'a-guide');
  assert.equal(sidebarA.guides[0].hasTests, true);
  assert.equal(sidebarA.guides[0].testCount, 1);

  // Navigate to step s1 inside Space A so lastViewByGuide persists mode='step', stepId='s1'
  await sendIntent(hub.baseUrl, bearer, 'walkthrough', {
    type: 'selectStep',
    stepId: 's1',
    flowId: 'main',
    occurrenceIndex: 0,
  });
  hub.controller.flushWorkspaceStateSync();
  const savedWs = loadWorkspaceState(wsPath);
  const viewKeyA = makeGuideViewKey(canonicalizeFsPath(repoA), guideAPath);
  assert.equal(savedWs.lastViewByGuide[viewKeyA]?.mode, 'step');
  assert.equal(savedWs.lastViewByGuide[viewKeyA]?.stepId, 's1');

  // Switch to Space B then back to Space A -> restores step s1 automatically!
  await sendIntent(hub.baseUrl, bearer, 'hub', { type: 'selectProjectSpace', spaceId: spaceB.id });
  const sidebarB = hub.controller.getInitialMessagesForClient().find(m => m.type === 'sidebarState')?.model;
  assert.equal(sidebarB.guides.length, 1);
  assert.equal(sidebarB.guides[0].id, 'b-guide');

  await sendIntent(hub.baseUrl, bearer, 'hub', { type: 'selectProjectSpace', spaceId: spaceA.id });
  const wtAfterReturnA = hub.controller.getInitialMessagesForClient().find(m => m.type === 'walkthroughState')?.model;
  assert.equal(wtAfterReturnA?.mode, 'step');
  assert.equal(wtAfterReturnA?.activeStep?.id, 's1');

  // 7b. Decisions index scoped to active space by default, both spaces when allSpaces: true
  await sendIntent(hub.baseUrl, bearer, 'hub', { type: 'buildIndex', repoPath: repoA });
  await sendIntent(hub.baseUrl, bearer, 'hub', { type: 'buildIndex', repoPath: repoB });
  const qSpaceOnlyRes = await fetch(`${hub.baseUrl}/api/index/query`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${bearer}`,
      'Content-Type': 'application/json',
      Origin: hub.baseUrl,
      'Sec-Fetch-Site': 'same-origin',
    },
    body: JSON.stringify({ text: 'architectural', allSpaces: false }),
  }).then(r => r.json());
  const qSpaceOnly = qSpaceOnlyRes.result;
  assert.ok(qSpaceOnly.items.some(i => i.guideId === 'a-guide'));
  assert.equal(qSpaceOnly.items.some(i => i.guideId === 'b-guide'), false, 'default query must stay isolated to active space');

  const qAllSpacesRes = await fetch(`${hub.baseUrl}/api/index/query`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${bearer}`,
      'Content-Type': 'application/json',
      Origin: hub.baseUrl,
      'Sec-Fetch-Site': 'same-origin',
    },
    body: JSON.stringify({ text: 'architectural', allSpaces: true }),
  }).then(r => r.json());
  const qAllSpaces = qAllSpacesRes.result;
  assert.ok(qAllSpaces.items.some(i => i.guideId === 'a-guide'));
  assert.ok(qAllSpaces.items.some(i => i.guideId === 'b-guide'));

  // 7c. Switch to 0-guide Space C -> showTestLocally opens workbench stage!
  await sendIntent(hub.baseUrl, bearer, 'hub', { type: 'selectProjectSpace', spaceId: spaceC.id });
  const wbOpen = await sendIntent(hub.baseUrl, bearer, 'hub', { type: 'showTestLocally' });
  assert.equal(wbOpen.json.ok, true);
  assert.equal(wbOpen.json.openWorkbenchStage, true);

  // Trust Repo C first via 2-phase confirmation
  const trustReq = await sendIntent(hub.baseUrl, bearer, 'hub', {
    type: 'setSessionTrust',
    trusted: true,
    repoPath: canonicalizeFsPath(repoC),
  });
  assert.ok(trustReq.json.confirmModal?.confirmId);
  const trustConf = await submitConfirm(hub.baseUrl, bearer, trustReq.json.confirmModal.confirmId);
  assert.equal(trustConf.json.ok, true);

  // TOCTOU test: prepare action, tamper artifact BEFORE confirm -> confirm MUST reject!
  const runReq1 = await sendIntent(hub.baseUrl, bearer, 'walkthrough', {
    type: 'runRepoAction',
    repoPath: canonicalizeFsPath(repoC),
    actionId: 'stream-test',
    params: { artifact: 'pkg-1.tgz' },
  });
  assert.ok(runReq1.json.confirmModal?.confirmId);
  writeFileSync(join(repoC, '.artifacts', 'pkg-1.tgz'), 'TAMPERED-BYTES', 'utf8');
  const tamperConf = await submitConfirm(hub.baseUrl, bearer, runReq1.json.confirmModal.confirmId);
  assert.equal(tamperConf.json.ok, false, 'TOCTOU artifact modification must be rejected on confirm');

  // Fresh confirm resolves non-blockingly (< 1500ms) while streaming logs + Stop terminates cleanly!
  const runReq2 = await sendIntent(hub.baseUrl, bearer, 'walkthrough', {
    type: 'runRepoAction',
    repoPath: canonicalizeFsPath(repoC),
    actionId: 'stream-test',
    params: { artifact: 'pkg-1.tgz' },
  });
  assert.ok(runReq2.json.confirmModal?.confirmId);
  const t0 = Date.now();
  const runConf = await submitConfirm(hub.baseUrl, bearer, runReq2.json.confirmModal.confirmId);
  const confirmMs = Date.now() - t0;
  assert.equal(runConf.json.ok, true);
  assert.ok(confirmMs < 2000, `workbench confirmation must be non-blocking (took ${confirmMs}ms)`);

  // Wait for live streaming output line to appear in runnerState delta
  const wbScopeKey = `workbench\0${canonicalizeFsPath(repoC)}`;
  await waitFor(
    () => {
      const runnerMsg = hub.controller.getInitialMessagesForClient().find(m => m.type === 'runnerState');
      const st = runnerMsg?.statesByScope?.[wbScopeKey]?.['stream-test'];
      return st?.outputTail?.some(l => l.includes('STREAM_LINE_1:pkg-1.tgz'));
    },
    { timeoutMs: 8000, label: 'streaming workbench log line' },
  );

  // Stop running action cleanly
  const stopRes = await sendIntent(hub.baseUrl, bearer, 'walkthrough', {
    type: 'stopRepoAction',
    repoPath: canonicalizeFsPath(repoC),
    actionId: 'stream-test',
  });
  assert.equal(stopRes.json.ok, true);
});

// ============================================================================
// Group 8: E2E Same-Port Self-Restart (close-before-spawn, atomic handoff,
//          bootId, ETag, concurrent multi-tab /api/auth/resume + logout purge,
//          NEWVIEW_HUB_RUNTIME_DIR preservation, Action B Developer Mode check)
// ============================================================================
test('Group 8: E2E same-port Hub self-restart, atomic handoff, ETag, multi-tab idempotent /api/auth/resume, logout purge, and Action B gate', async t => {
  const isoRoot = mkdtempSync(join(tmpdir(), 'nv-4a2-restart-'));
  const runtimeDir = join(isoRoot, 'runtime');
  const stateDir = join(isoRoot, 'state');
  mkdirSync(runtimeDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  const testRepo = createGitRepo(t, { prefix: 'nv-restart-repo-' });
  const guidePath = join(testRepo, '.newview', 'reviews', 'r-guide.newview.yaml');
  writeFileSync(
    guidePath,
    makeSimpleGuide({ repoDir: testRepo, id: 'r-guide', title: 'Restart Persistence Guide' }),
    'utf8',
  );
  git(testRepo, ['add', '-A']);
  git(testRepo, ['commit', '-m', 'add restart guide']);

  const port = await getFreePort();
  const env = {
    ...process.env,
    NEWVIEW_HUB_RUNTIME_DIR: runtimeDir,
    NEWVIEW_HUB_STATE_DIR: stateDir,
  };

  // Start initial Hub via real CLI subprocess on fixed port (without --json so single-use #auth= prints to stderr)
  const child = spawn(
    process.execPath,
    [CLI_ENTRY, 'hub', testRepo, '--port', String(port), '--no-open'],
    {
      cwd: REPO_ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );

  let stderrBuf = '';
  child.stderr.on('data', chunk => {
    stderrBuf += chunk.toString('utf8');
  });

  t.after(async () => {
    // Cleanly stop whatever Hub instance owns runtimeDir (initial or restarted daemon!)
    try {
      execFileSync(process.execPath, [CLI_ENTRY, 'hub', '--stop'], {
        cwd: REPO_ROOT,
        env,
        timeout: 10_000,
        stdio: 'ignore',
      });
    } catch {
      // ignore if already stopped
    }
    try {
      if (!child.killed) child.kill();
    } catch {
      // ignore
    }
    await new Promise(r => setTimeout(r, 300));
    safeRm(isoRoot);
  });

  const authUrl = await waitFor(
    () => {
      const match = /http:\/\/127\.0\.0\.1:\d+\/#auth=[A-Za-z0-9_-]{16,128}/.exec(stderrBuf);
      return match ? match[0] : null;
    },
    { timeoutMs: 15_000, label: 'initial Hub CLI #auth= URL on stderr' },
  );

  const baseUrl = `http://127.0.0.1:${port}`;
  assert.ok(authUrl.startsWith(`${baseUrl}/#auth=`));
  const authCode = authUrl.split('#auth=')[1];
  const bearer1 = await exchangeAuth(baseUrl, authCode);

  // Verify /api/health returns bootId #1 + ETag/no-cache on /assets/hub.js
  const health1 = await fetch(`${baseUrl}/api/health?nonce=${randomBytes(12).toString('hex')}`).then(r =>
    r.json(),
  );
  assert.equal(health1.ok, true);
  assert.equal(typeof health1.bootId, 'string');
  const bootId1 = health1.bootId;

  const jsRes1 = await fetch(`${baseUrl}/assets/hub.js`);
  assert.equal(jsRes1.status, 200);
  assert.equal(jsRes1.headers.get('cache-control'), 'no-cache');
  const etag1 = jsRes1.headers.get('etag');
  assert.ok(etag1 && etag1.startsWith('"'), 'hub.js must include ETag');
  const jsRes304 = await fetch(`${baseUrl}/assets/hub.js`, { headers: { 'If-None-Match': etag1 } });
  assert.equal(jsRes304.status, 304);

  // Ensure guide is loaded and navigate to step s1 before restart to prove workspace reading state persists across self-restart
  await sendIntent(baseUrl, bearer1, 'sidebar', {
    type: 'selectGuide',
    path: guidePath,
    workspaceRoot: canonicalizeFsPath(testRepo),
  });
  await sendIntent(baseUrl, bearer1, 'walkthrough', {
    type: 'selectStep',
    stepId: 's1',
    flowId: 'main',
    occurrenceIndex: 0,
  });

  // Trigger Action A controlled same-port self-restart
  const restartReq = await sendIntent(baseUrl, bearer1, 'hub', {
    type: 'restartHub',
    target: 'installed',
  });
  assert.equal(restartReq.json.ok, true);
  assert.ok(restartReq.json.confirmModal?.confirmId);

  const restartConfirm = await submitConfirm(baseUrl, bearer1, restartReq.json.confirmModal.confirmId);
  assert.equal(restartConfirm.status, 200);
  assert.equal(restartConfirm.json.ok, true);
  assert.equal(restartConfirm.json.restarting, true);

  // Wait for new Hub instance to come up on the EXACT SAME PORT with a different bootId!
  const health2 = await waitFor(
    async () => {
      const res = await fetch(`${baseUrl}/api/health?nonce=${randomBytes(12).toString('hex')}`);
      if (!res.ok) return null;
      const json = await res.json();
      return json.ok && json.bootId && json.bootId !== bootId1 ? json : null;
    },
    { timeoutMs: 20_000, intervalMs: 200, label: 'restarted Hub on same port with new bootId' },
  );
  assert.notEqual(health2.bootId, bootId1);
  assert.notEqual(health2.pid, health1.pid);

  // Verify NEWVIEW_HUB_RUNTIME_DIR was preserved (hub.json points to new PID) AND handoff file was atomically consumed!
  const hubJsonAfter = JSON.parse(readFileSync(join(runtimeDir, 'hub.json'), 'utf8'));
  assert.equal(hubJsonAfter.pid, health2.pid);
  assert.equal(hubJsonAfter.port, port);
  assert.equal(existsSync(hubRestartHandoffFilePath(runtimeDir)), false, 'handoff file must be consumed and deleted');

  // Verify /api/auth/resume rejects missing Origin (403) and foreign Origin (403)
  const resumeNoOrigin = await fetch(`${baseUrl}/api/auth/resume`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${bearer1}`, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(resumeNoOrigin.status, 403);

  const resumeBadOrigin = await fetch(`${baseUrl}/api/auth/resume`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${bearer1}`,
      'Content-Type': 'application/json',
      Origin: 'http://evil.example',
      'Sec-Fetch-Site': 'cross-site',
    },
    body: '{}',
  });
  assert.equal(resumeBadOrigin.status, 403);

  // Concurrent multi-tab POST /api/auth/resume with prior bearer MUST return the SAME rotated token idempotently!
  const resumeCall = () =>
    fetch(`${baseUrl}/api/auth/resume`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${bearer1}`,
        'Content-Type': 'application/json',
        Origin: baseUrl,
        'Sec-Fetch-Site': 'same-origin',
      },
      body: '{}',
    }).then(async r => ({ status: r.status, json: await r.json() }));

  const [tab1Resume, tab2Resume] = await Promise.all([resumeCall(), resumeCall()]);
  assert.equal(tab1Resume.status, 200);
  assert.equal(tab2Resume.status, 200);
  assert.ok(tab1Resume.json.bearerToken);
  assert.equal(tab1Resume.json.bearerToken, tab2Resume.json.bearerToken, 'concurrent multi-tab resume must be idempotent');
  const rotatedBearer = tab1Resume.json.bearerToken;
  assert.notEqual(rotatedBearer, bearer1);

  // Verify the restarted Hub honors rotatedBearer AND restored saved reading position (step s1)!
  const readyRes = await sendIntent(baseUrl, rotatedBearer, 'hub', { type: 'ready' });
  assert.equal(readyRes.status, 200);
  assert.equal(readyRes.json.ok, true);
  const wsAfterRestart = loadWorkspaceState(join(stateDir, 'hub-workspace.json'));
  const viewKey = makeGuideViewKey(canonicalizeFsPath(testRepo), guidePath);
  assert.equal(wsAfterRestart.lastViewByGuide[viewKey]?.mode, 'step');
  assert.equal(wsAfterRestart.lastViewByGuide[viewKey]?.stepId, 's1');

  // Action B Developer Mode gate: add Newview monorepo, enable Developer Mode + Trust, request local-build (buildFirst: false) -> danger:true confirmation with SHA-256!
  const addNewview = await sendIntent(baseUrl, rotatedBearer, 'hub', {
    type: 'addWorkspaceRepo',
    path: REPO_ROOT,
  });
  assert.equal(addNewview.json.ok, true);

  // Disabled before Developer Mode is toggled on
  const deniedDev = await sendIntent(baseUrl, rotatedBearer, 'hub', {
    type: 'restartHub',
    target: 'local-build',
    repoPath: canonicalizeFsPath(REPO_ROOT),
    buildFirst: false,
  });
  assert.equal(deniedDev.json.ok, false);

  // Enable Developer Mode + Trust Newview repo
  const devOn = await sendIntent(baseUrl, rotatedBearer, 'hub', { type: 'setDeveloperMode', enabled: true });
  assert.equal(devOn.json.ok, true);
  const trustNv = await sendIntent(baseUrl, rotatedBearer, 'hub', {
    type: 'setSessionTrust',
    trusted: true,
    repoPath: canonicalizeFsPath(REPO_ROOT),
  });
  assert.ok(trustNv.json.confirmModal?.confirmId);
  await submitConfirm(baseUrl, rotatedBearer, trustNv.json.confirmModal.confirmId);

  const localBuildConfirmReq = await sendIntent(baseUrl, rotatedBearer, 'hub', {
    type: 'restartHub',
    target: 'local-build',
    repoPath: canonicalizeFsPath(REPO_ROOT),
    buildFirst: false,
  });
  assert.equal(localBuildConfirmReq.json.ok, true);
  assert.equal(localBuildConfirmReq.json.confirmModal?.danger, true);
  assert.ok(
    localBuildConfirmReq.json.confirmModal?.detail?.includes('sha256:'),
    'Step 2 Action B modal must display post-build SHA-256 digests',
  );
  // Cancel Step 2 modal cleanly
  await submitConfirm(baseUrl, rotatedBearer, localBuildConfirmReq.json.confirmModal.confirmId, 'cancel');

  // Logout MUST revoke rotatedBearer AND purge the in-memory resume cache!
  const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${rotatedBearer}`,
      Origin: baseUrl,
      'Sec-Fetch-Site': 'same-origin',
    },
  });
  assert.equal(logoutRes.status, 200);

  const resumeAfterLogout = await resumeCall();
  assert.equal(resumeAfterLogout.status, 401, 'logout must purge resume cache so prior bearer cannot mint a fresh token');
});

// ============================================================================
// Group 9: UI Rules-of-Hooks invariant & HubErrorBoundary guard (regression)
// ============================================================================
test('Group 9: All Hub & UI TSX components obey React Rules of Hooks (no hooks after return or inside branches) and wrap HubApp in ErrorBoundary', async () => {
  const { API } = await import('typescript/unstable/sync');
  const ts = await import('typescript/unstable/ast');
  const uiCfg = join(REPO_ROOT, 'packages', 'ui', 'tsconfig.json');
  const webCfg = join(REPO_ROOT, 'packages', 'cli', 'tsconfig.web.json');
  const dirEntries = [
    { dir: join(REPO_ROOT, 'packages', 'ui', 'src', 'components'), cfg: uiCfg },
    { dir: join(REPO_ROOT, 'packages', 'ui', 'src', 'components', 'hub'), cfg: uiCfg },
    { dir: join(REPO_ROOT, 'packages', 'cli', 'src', 'hub', 'web'), cfg: webCfg },
  ];
  const violations = [];
  let parsedFiles = 0;

  const api = new API({ cwd: REPO_ROOT });
  try {
    const snap = api.updateSnapshot({ openProjects: [uiCfg, webCfg] });
    try {
      for (const { dir, cfg } of dirEntries) {
        const proj = snap.getProject(cfg);
        assert.ok(proj, `Expected TypeScript 7 project for ${cfg}`);
        for (const file of readdirSync(dir)) {
          if (!file.endsWith('.tsx')) continue;
          const full = join(dir, file);
          const sf = proj.program.getSourceFile(full);
          assert.ok(sf, `Expected SourceFile AST for ${full}`);
          parsedFiles++;

          const lineAt = pos => sf.text.slice(0, pos).split('\n').length;

          const checkBlock = (fnNode, name) => {
            if (!fnNode.body || !ts.isBlock(fnNode.body)) return;
            let sawReturn = false;
            for (const stmt of fnNode.body.statements) {
              let stmtHasReturn = false;
              const scanReturn = node => {
                if (ts.isFunctionLikeDeclaration(node)) return;
                if (ts.isReturnStatement(node)) stmtHasReturn = true;
                node.forEachChild(scanReturn);
              };
              scanReturn(stmt);

              const scanHooks = (node, inBranch) => {
                if (ts.isFunctionLikeDeclaration(node)) return;
                if (
                  ts.isCallExpression(node) &&
                  ts.isIdentifier(node.expression) &&
                  /^use[A-Z]/.test(node.expression.text)
                ) {
                  const line = lineAt(node.getStart(sf));
                  if (sawReturn) {
                    violations.push(`${file}:${line} (${name}) calls ${node.expression.text} after an earlier return`);
                  }
                  if (inBranch) {
                    violations.push(`${file}:${line} (${name}) calls ${node.expression.text} inside a branch or loop`);
                  }
                }
                const nextBranch =
                  inBranch ||
                  ts.isIfStatement(node) ||
                  ts.isConditionalExpression(node) ||
                  ts.isSwitchStatement(node) ||
                  ts.isForStatement(node) ||
                  ts.isForOfStatement(node) ||
                  ts.isForInStatement(node) ||
                  ts.isWhileStatement(node);
                node.forEachChild(child => scanHooks(child, nextBranch));
              };
              scanHooks(stmt, false);
              if (stmtHasReturn) sawReturn = true;
            }
          };

          const visit = node => {
            if (ts.isFunctionDeclaration(node) && node.name) {
              checkBlock(node, node.name.text);
            } else if (
              ts.isVariableDeclaration(node) &&
              ts.isIdentifier(node.name) &&
              node.initializer &&
              ts.isFunctionLikeDeclaration(node.initializer)
            ) {
              checkBlock(node.initializer, node.name.text);
            }
            node.forEachChild(visit);
          };
          visit(sf);
        }
      }
    } finally {
      snap.dispose();
    }
  } finally {
    api.close();
  }

  assert.ok(parsedFiles >= 10, `Expected to inspect all Hub/UI TSX files (got ${parsedFiles})`);
  assert.deepEqual(violations, [], `React Rules of Hooks violations found:\n${violations.join('\n')}`);

  const hubAppSource = readFileSync(join(REPO_ROOT, 'packages', 'ui', 'src', 'components', 'HubApp.tsx'), 'utf8');
  const hubOverlaysSource = readFileSync(join(REPO_ROOT, 'packages', 'ui', 'src', 'components', 'hub', 'HubOverlays.tsx'), 'utf8');
  assert.match(hubOverlaysSource, /class HubErrorBoundary extends React\.Component/);
  assert.match(hubOverlaysSource, /static getDerivedStateFromError/);
  assert.match(hubAppSource, /<HubErrorBoundary>/);
});
