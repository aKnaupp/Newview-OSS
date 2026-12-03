import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { parsePatchFiles } from '@pierre/diffs';

import { stringifyCompactYaml } from '@newview/core';
import { canonicalizeFsPath, selectFromGit } from '../packages/git/dist/index.js';
import {
  NewviewWorkerClient,
  validateWebviewIntent,
  WorkerCancelledError,
} from '../packages/engine/dist/index.js';
import { buildChangedFilesTree } from '../packages/ui/dist/components/ChangedFilesView.js';
import {
  buildPureContextPatch,
  isUnchangedContextCodeBlock,
} from '../packages/ui/dist/components/DiffCard.js';
import {
  buildUnifiedPatchFromHunks,
  computeAlignedFocusWindow,
  splitLinesPreservingEol,
} from '../packages/ui/dist/components/FullFileDiffView.js';
import { MarkdownProse, parseMarkdownAst } from '../packages/ui/dist/markdown.js';
import { DEFAULT_UI_PREFERENCES } from '../packages/ui/dist/preferences.js';
import { startHubServer } from '../packages/cli/dist/index.js';
import { fixtureGitEnv } from './support/git-env.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const CLI_DIST = join(REPO_ROOT, 'packages', 'cli', 'dist');
const WORKER_SCRIPT = join(CLI_DIST, 'newviewWorker.js');
const WEB_ASSETS_DIR = join(CLI_DIST, 'hub-web');
const CLI_ENTRY = join(CLI_DIST, 'cli.js');

function safeRm(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  } catch {
    // ignore Windows cleanup races
  }
}

function git(cwd, args) {
  return execFileSync('git', ['-c', 'core.autocrlf=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...fixtureGitEnv(),
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@newview.dev',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@newview.dev',
    },
  }).trim();
}

function createGitRepo(
  t,
  { prefix = 'nv-4a3-', alias = 'demo', projectId = 'demo-proj', mode = 'code', webUrl } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => safeRm(dir));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  mkdirSync(join(dir, '.newview', 'reviews'), { recursive: true });
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(
    join(dir, '.newview', 'config.yaml'),
    stringifyCompactYaml({
      schemaVersion: 1,
      project: { id: projectId, repositories: { [alias]: webUrl ? { webUrl } : {} } },
      repository: { alias, mode, guidesDir: '.newview/reviews' },
    }),
    'utf8',
  );
  writeFileSync(
    join(dir, 'src', 'service.ts'),
    'export function initService() {\n  return "v1";\n}\n',
    'utf8',
  );
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', 'initial commit']);
  return dir;
}

function getCurrentWalkthroughVm(hub) {
  const msg = hub.controller.getInitialMessagesForClient().find(m => m.type === 'walkthroughState');
  return msg?.model ?? null;
}

async function waitForCondition(fn, timeoutMs = 8000, intervalMs = 40) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val) return val;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  return fn();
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

async function sendIntent(baseUrl, bearer, surface, intent, editorScheme = 'vscode') {
  const res = await fetch(`${baseUrl}/api/intent`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${bearer}`,
      'Content-Type': 'application/json',
      Origin: baseUrl,
      'Sec-Fetch-Site': 'same-origin',
    },
    body: JSON.stringify({ surface, intent, editorScheme }),
  });
  const json = await res.json();
  return { status: res.status, json };
}

async function queryDecisionsApi(baseUrl, bearer, payload) {
  const res = await fetch(`${baseUrl}/api/index/query`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${bearer}`,
      'Content-Type': 'application/json',
      Origin: baseUrl,
      'Sec-Fetch-Site': 'same-origin',
    },
    body: JSON.stringify(payload),
  });
  const json = await res.json();
  return { status: res.status, json };
}

function makeTwoFlowGuide({ repoDir, alias = 'demo', id = 'two-flow', title = 'Two Flow Guide', baseSha, prNumber }) {
  const sel = selectFromGit({
    cwd: repoDir,
    repo: alias,
    revision: 'HEAD',
    side: 'after',
    path: 'src/service.ts',
    firstLine: 1,
    lastLine: 3,
    symbol: { kind: 'function', name: 'initService' },
  }).selection;

  return stringifyCompactYaml({
    schemaVersion: 1,
    id,
    changeId: id,
    repo: alias,
    title,
    purpose: 'Explain service initialization across two flows.',
    tags: ['ergonomics', 'security'],
    ...(prNumber ? { pullRequest: { number: prNumber } } : {}),
    comparison: { base: baseSha },
    entry: 'step-1',
    flows: [
      { id: 'flow-alpha', title: 'Flow Alpha', steps: ['step-1'] },
      { id: 'flow-beta', title: 'Flow Beta', steps: ['step-2'] },
    ],
    refs: {
      r1: {
        path: 'src/service.ts',
        symbol: { kind: 'function', name: 'initService' },
        before: null,
        after: { blob: sel.blob, lines: sel.lines, anchor: sel.anchor },
      },
    },
    steps: [
      {
        id: 'step-1',
        title: 'Alpha Bootstrap',
        body: 'Initializes the **alpha** service.',
        refs: ['r1'],
      },
      {
        id: 'step-2',
        title: 'Beta Verification',
        body: 'Verifies the `initService` return value.',
        refs: ['r1'],
      },
    ],
    decisions: [
      {
        id: 'dec-use-slot-cancel',
        title: 'Isolate interactive worker cancellation slots',
        reason: 'Prevents rapid Ctrl+K typing from aborting active walkthrough loads.',
        steps: ['step-2'],
      },
    ],
  });
}

// ============================================================================
// Group 1: Worker `index.query` RPC & cooperative slot cancellation isolation
// ============================================================================
test('Group 1: Worker interactive slot isolation (slot 2 walkthrough vs slot 3 index.query) & clearMemoryCaches', async t => {
  const repo = createGitRepo(t, { prefix: 'nv-4a3-wslot-' });
  const cacheRoot = mkdtempSync(join(tmpdir(), 'nv-4a3-idx-cache-'));
  t.after(() => safeRm(cacheRoot));

  const baseSha = git(repo, ['rev-parse', 'HEAD']);
  writeFileSync(
    join(repo, 'src', 'service.ts'),
    'export function initService() {\n  return "v2";\n}\n',
    'utf8',
  );
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'update service']);
  const guideYaml = makeTwoFlowGuide({ repoDir: repo, baseSha });
  const guidePath = join(repo, '.newview', 'reviews', 'two-flow.newview.yaml');
  writeFileSync(guidePath, guideYaml, 'utf8');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'add two-flow guide']);

  const client = new NewviewWorkerClient({
    workerScriptPath: WORKER_SCRIPT,
    initialConfig: { isTrusted: true, trustedWorkspaceRoots: [repo], baseBranch: 'main' },
  });
  t.after(async () => {
    await client.shutdown();
  });

  // Build index first
  const built = await client.buildIndex({
    repos: [{ alias: 'demo', cwd: repo, headRef: 'main' }],
    cacheRoot,
  });
  assert.equal(built.results[0].guides, 1);

  // Fire walkthroughPhase1 (slot 2) and index.query (slot 3) concurrently:
  // cancelling a superseded index.query must NOT cancel walkthroughPhase1!
  const pPhase1 = client.walkthroughPhase1({
    cwd: repo,
    documentPath: guidePath,
    guideRelPath: '.newview/reviews/two-flow.newview.yaml',
    source: guideYaml,
    baseBranch: 'main',
    useDiskCache: false,
  });
  const pQuery1 = client.queryIndex(
    { repos: [{ path: repo, alias: 'demo' }], text: 'cancellation', cacheRoot },
    { cancelPrevious: true },
  );
  const pQuery2 = client.queryIndex(
    { repos: [{ path: repo, alias: 'demo' }], text: 'slots', cacheRoot },
    { cancelPrevious: true },
  );

  // Query 1 was superseded by Query 2 on slot 3, while Phase 1 (slot 2) AND Query 2 both succeed!
  await assert.rejects(pQuery1, err => err instanceof WorkerCancelledError);
  const [phase1Res, query2Res] = await Promise.all([pPhase1, pQuery2]);
  assert.equal(phase1Res.kind, 'analysis');
  assert.equal(query2Res.result.repos.length, 1);
  assert.ok(query2Res.result.repos[0].matches.length >= 1);

  // Conversely, cancelWalkthroughInteractive() (slot 2) must NOT cancel an in-flight index.query (slot 3)!
  const pQuery3 = client.queryIndex(
    { repos: [{ path: repo, alias: 'demo' }], text: 'cancellation', cacheRoot },
    { cancelPrevious: true },
  );
  client.cancelWalkthroughInteractive();
  const query3Res = await pQuery3;
  assert.ok(query3Res.result.repos[0].matches.length >= 1);

  // clearMemoryCaches must clear index query cache without error
  await client.clearMemoryCaches();
  const postClear = await client.queryIndex({
    repos: [{ path: repo, alias: 'demo' }],
    text: 'cancellation',
    cacheRoot,
  });
  assert.ok(postClear.result.repos[0].matches.length >= 1);
});

// ============================================================================
// Group 2: Feature-branch buildIndex + /api/index/query & inactive-space discovery
// ============================================================================
test('Group 2: buildIndex aligns with integration ref on feature branches, /api/index/query supports text/path/symbol/tag/empty, and discovers unvisited spaces', async t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'nv-4a3-idx-state-'));
  const cacheRoot = mkdtempSync(join(tmpdir(), 'nv-4a3-idx-hubcache-'));
  t.after(() => {
    safeRm(stateDir);
    safeRm(cacheRoot);
  });

  // Repo A: has an indexed guide on main, then checked out onto a feature branch ahead of main!
  const repoA = createGitRepo(t, {
    prefix: 'nv-4a3-repoA-',
    alias: 'alpha',
    projectId: 'proj-a',
    webUrl: 'https://github.com/example/alpha',
  });
  const baseA = git(repoA, ['rev-parse', 'HEAD']);
  writeFileSync(
    join(repoA, 'src', 'service.ts'),
    'export function initService() {\n  return "alpha-indexed";\n}\n',
    'utf8',
  );
  git(repoA, ['add', '-A']);
  git(repoA, ['commit', '-m', 'update alpha service']);
  writeFileSync(
    join(repoA, '.newview', 'reviews', 'alpha-guide.newview.yaml'),
    makeTwoFlowGuide({
      repoDir: repoA,
      alias: 'alpha',
      id: 'alpha-guide',
      title: 'Alpha Indexed Guide',
      baseSha: baseA,
      prNumber: 42,
    }),
    'utf8',
  );
  git(repoA, ['add', '-A']);
  git(repoA, ['commit', '-m', 'merge alpha guide on main']);
  // Switch to a feature branch ahead of main!
  git(repoA, ['checkout', '-b', 'feat/ahead-of-main']);
  writeFileSync(join(repoA, 'src', 'extra.ts'), 'export const extra = 1;\n', 'utf8');
  git(repoA, ['add', '-A']);
  git(repoA, ['commit', '-m', 'feature branch commit']);

  // Repo B: separate project space, indexed on main, left UNVISITED initially (guidesDirty = true)
  const repoB = createGitRepo(t, { prefix: 'nv-4a3-repoB-', alias: 'beta', projectId: 'proj-b' });
  const baseB = git(repoB, ['rev-parse', 'HEAD']);
  writeFileSync(
    join(repoB, 'src', 'service.ts'),
    'export function initService() {\n  return "beta-indexed";\n}\n',
    'utf8',
  );
  git(repoB, ['add', '-A']);
  git(repoB, ['commit', '-m', 'update beta service']);
  const betaGuidePath = join(repoB, '.newview', 'reviews', 'beta-guide.newview.yaml');
  writeFileSync(
    betaGuidePath,
    makeTwoFlowGuide({
      repoDir: repoB,
      alias: 'beta',
      id: 'beta-guide',
      title: 'Beta Space Guide',
      baseSha: baseB,
    }),
    'utf8',
  );
  git(repoB, ['add', '-A']);
  git(repoB, ['commit', '-m', 'add beta guide']);

  const hub = await startHubServer({
    port: 0,
    writeRuntimeState: false,
    workerScriptPath: WORKER_SCRIPT,
    webAssetsDir: WEB_ASSETS_DIR,
    cliVersion: '0.1.0',
    cliEntryPath: CLI_ENTRY,
    workspaceStateDir: stateDir,
    cacheRoot,
    initialRepos: [{ path: repoA, trusted: true }],
  });
  t.after(async () => {
    await hub.close();
  });

  const bearer = await exchangeAuth(hub.baseUrl, hub.initialAuthCode);

  // Build index for repoA while on feat/ahead-of-main (must index `main`, NOT just feature HEAD!)
  const buildA = await sendIntent(hub.baseUrl, bearer, 'hub', { type: 'buildIndex', repoPath: repoA });
  assert.equal(buildA.json.ok, true);

  // Empty query must NOT falsely report "No local history index built yet"
  const emptyQ = await queryDecisionsApi(hub.baseUrl, bearer, {});
  assert.equal(emptyQ.status, 200);
  assert.equal(emptyQ.json.result.indexedRepos, 1);
  assert.match(emptyQ.json.result.notice ?? '', /History index ready/i);

  // Text query returns verified hit with non-empty reason, stepId, and prNumber from prUrl
  const textQ = await queryDecisionsApi(hub.baseUrl, bearer, { text: 'cancellation' });
  assert.equal(textQ.status, 200);
  assert.ok(textQ.json.result.items.length >= 1);
  const hit = textQ.json.result.items.find(it => it.guideId === 'alpha-guide');
  assert.ok(hit, 'expected alpha-guide decision match');
  assert.equal(hit.stepId, 'step-2');
  assert.match(hit.reason, /Ctrl\+K/i);
  assert.equal(hit.prNumber, 42);
  assert.equal(hit.prUrl, 'https://github.com/example/alpha/pull/42');

  // Symbol, path, and tag queries all work
  const symQ = await queryDecisionsApi(hub.baseUrl, bearer, { symbol: 'initService' });
  assert.equal(symQ.status, 200);
  assert.ok(symQ.json.result.items.some(it => it.guideId === 'alpha-guide'));

  const pathQ = await queryDecisionsApi(hub.baseUrl, bearer, { path: 'src/service.ts' });
  assert.equal(pathQ.status, 200);
  assert.ok(pathQ.json.result.items.some(it => it.guideId === 'alpha-guide'));

  const tagQ = await queryDecisionsApi(hub.baseUrl, bearer, { tag: 'ergonomics' });
  assert.equal(tagQ.status, 200);
  assert.ok(tagQ.json.result.items.some(it => it.guideId === 'alpha-guide'));

  // Conflicting selectors return HTTP 400
  const conflictQ = await queryDecisionsApi(hub.baseUrl, bearer, { text: 'foo', tag: 'bar' });
  assert.equal(conflictQ.status, 400);

  // Add repoB (creates Space B), build its index, switch back to Space A, mark repoB guidesDirty=true via fresh hub restart simulation
  await sendIntent(hub.baseUrl, bearer, 'hub', { type: 'addWorkspaceRepo', path: repoB });
  await sendIntent(hub.baseUrl, bearer, 'hub', { type: 'buildIndex', repoPath: repoB });
  const spaces = hub.controller.getSessionViewModel().spaces;
  const spaceA = spaces.find(s => s.repoPaths.includes(canonicalizeFsPath(repoA)));
  assert.ok(spaceA);
  await sendIntent(hub.baseUrl, bearer, 'hub', { type: 'selectProjectSpace', spaceId: spaceA.id });

  // Simulate cold startup state where inactive Space B hasn't had guides discovered yet
  const internalRepos = hub.controller['repos'];
  const entryB = internalRepos.find(r => r.path === canonicalizeFsPath(repoB));
  assert.ok(entryB);
  entryB.guides = [];
  entryB.guidesDirty = true;

  // Query with allSpaces: true MUST discover Space B guides and populate guidePath + spaceName!
  const allSpacesQ = await queryDecisionsApi(hub.baseUrl, bearer, { text: 'cancellation', allSpaces: true });
  assert.equal(allSpacesQ.status, 200);
  assert.equal(allSpacesQ.json.result.indexedRepos, 2);
  const betaHit = allSpacesQ.json.result.items.find(it => it.guideId === 'beta-guide');
  assert.ok(betaHit, 'expected beta-guide hit under allSpaces');
  assert.ok(betaHit.guidePath && existsSync(betaHit.guidePath), 'unvisited space hit must resolve guidePath');
  assert.ok(betaHit.spaceName, 'cross-space hit must include spaceName');
});

// ============================================================================
// Group 3: selectGuide + initialStepId & protocol intent validation
// ============================================================================
test('Group 3: selectGuide initialStepId works across cold/warm/test-locally/missing-step and protocol validates strictly', async t => {
  // Protocol validation checks
  assert.deepEqual(
    validateWebviewIntent(
      { type: 'selectGuide', path: 'a.newview.yaml', initialStepId: 'step-2.a_b' },
      'sidebar',
    ),
    { type: 'selectGuide', path: 'a.newview.yaml', initialStepId: 'step-2.a_b' },
  );
  assert.equal(
    validateWebviewIntent({ type: 'selectGuide', path: 'a.newview.yaml', initialStepId: '../evil' }, 'sidebar'),
    null,
  );
  assert.equal(
    validateWebviewIntent({ type: 'selectGuide', path: 'a.newview.yaml', initialStepId: '' }, 'sidebar'),
    null,
  );
  assert.deepEqual(validateWebviewIntent({ type: 'openYamlSource', line: 42 }, 'walkthrough'), {
    type: 'openYamlSource',
    line: 42,
  });
  assert.equal(validateWebviewIntent({ type: 'openYamlSource', line: 0 }, 'walkthrough'), null);
  assert.equal(validateWebviewIntent({ type: 'openYamlSource', line: -5 }, 'walkthrough'), null);
  assert.equal(validateWebviewIntent({ type: 'openYamlSource', line: 1.5 }, 'walkthrough'), null);
  assert.equal(validateWebviewIntent({ type: 'openYamlSource', line: 2_000_000 }, 'walkthrough'), null);
  assert.deepEqual(
    validateWebviewIntent(
      { type: 'openLocalCopy', path: '.newview/reviews/g.newview.yaml', line: 10, isActiveGuideYaml: true },
      'walkthrough',
    ),
    { type: 'openLocalCopy', path: '.newview/reviews/g.newview.yaml', line: 10, isActiveGuideYaml: true },
  );
  assert.equal(
    validateWebviewIntent(
      { type: 'openLocalCopy', path: 'x.yaml', isActiveGuideYaml: 'yes' },
      'walkthrough',
    ),
    null,
  );

  const stateDir = mkdtempSync(join(tmpdir(), 'nv-4a3-stepjump-'));
  t.after(() => safeRm(stateDir));
  const repo = createGitRepo(t, { prefix: 'nv-4a3-jump-' });
  const baseSha = git(repo, ['rev-parse', 'HEAD']);
  writeFileSync(join(repo, 'src', 'service.ts'), 'export function initService() {\n  return "v2";\n}\n', 'utf8');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'edit']);
  const guidePath = join(repo, '.newview', 'reviews', 'two-flow.newview.yaml');
  writeFileSync(guidePath, makeTwoFlowGuide({ repoDir: repo, baseSha }), 'utf8');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'add guide']);

  const hub = await startHubServer({
    port: 0,
    writeRuntimeState: false,
    workerScriptPath: WORKER_SCRIPT,
    webAssetsDir: WEB_ASSETS_DIR,
    cliVersion: '0.1.0',
    cliEntryPath: CLI_ENTRY,
    workspaceStateDir: stateDir,
    initialRepos: [{ path: repo, trusted: true }],
  });
  t.after(async () => {
    await hub.close();
  });

  const bearer = await exchangeAuth(hub.baseUrl, hub.initialAuthCode);

  // 1. Cold open with initialStepId pointing to Flow Beta (`step-2`)
  const jumpCold = await sendIntent(hub.baseUrl, bearer, 'sidebar', {
    type: 'selectGuide',
    path: guidePath,
    workspaceRoot: repo,
    initialStepId: 'step-2',
  });
  assert.equal(jumpCold.json.ok, true);
  let vm = getCurrentWalkthroughVm(hub);
  assert.equal(vm?.mode, 'step');
  assert.equal(vm?.activeStep?.id, 'step-2');
  assert.equal(vm?.activeStep?.flowTitle, 'Flow Beta');

  // 2. Navigate to Flow Alpha (`step-1`), then switch to `test-locally`, then warm-reopen with `initialStepId: 'step-2'`
  await sendIntent(hub.baseUrl, bearer, 'walkthrough', {
    type: 'selectStep',
    stepId: 'step-1',
    flowId: 'flow-alpha',
  });
  await sendIntent(hub.baseUrl, bearer, 'walkthrough', { type: 'showTestLocally' });
  assert.equal(getCurrentWalkthroughVm(hub)?.mode, 'test-locally');

  const jumpWarm = await sendIntent(hub.baseUrl, bearer, 'sidebar', {
    type: 'selectGuide',
    path: guidePath,
    workspaceRoot: repo,
    initialStepId: 'step-2',
  });
  assert.equal(jumpWarm.json.ok, true);
  vm = getCurrentWalkthroughVm(hub);
  assert.equal(vm?.mode, 'step');
  assert.equal(vm?.activeStep?.id, 'step-2');
  assert.equal(vm?.activeStep?.flowTitle, 'Flow Beta', 'must clear stale flow-alpha flowId on warm jump');

  // 3. Missing initialStepId gracefully falls back to `intro`
  const jumpMissing = await sendIntent(hub.baseUrl, bearer, 'sidebar', {
    type: 'selectGuide',
    path: guidePath,
    workspaceRoot: repo,
    initialStepId: 'deleted-step-999',
  });
  assert.equal(jumpMissing.json.ok, true);
  vm = getCurrentWalkthroughVm(hub);
  assert.equal(vm?.mode, 'intro');
});

// ============================================================================
// Group 4: computeAlignedFocusWindow (-U0 hunks) & storeDiffModalRecord focusSide
// ============================================================================
test('Group 4: computeAlignedFocusWindow preserves -U0 hunk alignment (BOF/mid-file/before/after) and modal keys distinguish focusSide', async t => {
  // Short file -> unwindowed
  const shortLines = Array.from({ length: 50 }, (_, i) => `line ${i + 1}\n`);
  const shortWin = computeAlignedFocusWindow(shortLines, shortLines, [], 25, 'after');
  assert.equal(shortWin.windowed, false);
  assert.equal(shortWin.beforeStart, 1);
  assert.equal(shortWin.afterStart, 1);

  // Large file with BOF pure insertion (+20 lines at oldStart: 0, oldCount: 0)
  // AND mid-file pure insertion (+10 lines after old line 400: oldStart: 400, oldCount: 0, newStart: 421, newCount: 10)
  const beforeLines = Array.from({ length: 600 }, (_, i) => `orig-${i + 1}\n`);
  const afterLines = [
    ...Array.from({ length: 20 }, (_, i) => `bof-insert-${i + 1}\n`),
    ...beforeLines.slice(0, 400),
    ...Array.from({ length: 10 }, (_, i) => `mid-insert-${i + 1}\n`),
    ...beforeLines.slice(400),
  ];
  const hunks = [
    { oldStart: 0, oldCount: 0, newStart: 1, newCount: 20 },
    { oldStart: 400, oldCount: 0, newStart: 421, newCount: 10 },
  ];

  // Focus on after line 530 (which is orig-500: 530 - 30 = 500) with radius 40 -> after [490..570] maps to before [460..540]!
  const afterWin = computeAlignedFocusWindow(beforeLines, afterLines, hunks, 530, 'after', 40);
  assert.equal(afterWin.windowed, true);
  assert.equal(afterWin.afterStart, 490);
  assert.equal(afterWin.beforeStart, 460);
  assert.equal(afterWin.afterLines[0], 'orig-460\n');
  assert.equal(afterWin.beforeLines[0], 'orig-460\n');
  assert.equal(afterWin.reachesBeforeEof, false);
  assert.equal(afterWin.reachesAfterEof, false);

  // Focus on before line 500 with focusSide: 'before' -> before [460..540] maps to after [490..570]!
  const beforeWin = computeAlignedFocusWindow(beforeLines, afterLines, hunks, 500, 'before', 40);
  assert.equal(beforeWin.windowed, true);
  assert.equal(beforeWin.beforeStart, 460);
  assert.equal(beforeWin.afterStart, 490);
  assert.equal(beforeWin.beforeLines[0], beforeWin.afterLines[0]);

  // BOF pure deletion (newStart: 0, newCount: 0, oldStart: 1, oldCount: 15)
  const delBefore = [...Array.from({ length: 15 }, (_, i) => `del-${i + 1}\n`), ...beforeLines];
  const delAfter = [...beforeLines];
  const delHunks = [{ oldStart: 1, oldCount: 15, newStart: 0, newCount: 0 }];
  const delWin = computeAlignedFocusWindow(delBefore, delAfter, delHunks, 300, 'after', 40);
  assert.equal(delWin.afterStart, 260);
  assert.equal(delWin.beforeStart, 275);
  assert.equal(delWin.beforeLines[0], delWin.afterLines[0]);

  // splitLinesPreservingEol preserves trailing \n and missing-EOF-newline distinction
  assert.deepEqual(splitLinesPreservingEol('a\nb\n'), ['a\n', 'b\n']);
  assert.deepEqual(splitLinesPreservingEol('a\nb'), ['a\n', 'b']);

  // End-to-end modal cache key distinguishes focusSide: 'before' vs 'after' on same focusLine!
  const stateDir = mkdtempSync(join(tmpdir(), 'nv-4a3-modalkey-'));
  t.after(() => safeRm(stateDir));
  const repo = createGitRepo(t, { prefix: 'nv-4a3-mkey-' });
  const baseSha = git(repo, ['rev-parse', 'HEAD']);
  writeFileSync(join(repo, 'src', 'service.ts'), 'export function initService() {\n  return "changed";\n}\n', 'utf8');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'edit service']);
  const guidePath = join(repo, '.newview', 'reviews', 'two-flow.newview.yaml');
  writeFileSync(guidePath, makeTwoFlowGuide({ repoDir: repo, baseSha }), 'utf8');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'add guide']);

  const hub = await startHubServer({
    port: 0,
    writeRuntimeState: false,
    workerScriptPath: WORKER_SCRIPT,
    webAssetsDir: WEB_ASSETS_DIR,
    cliVersion: '0.1.0',
    cliEntryPath: CLI_ENTRY,
    workspaceStateDir: stateDir,
    initialRepos: [{ path: repo, trusted: true }],
  });
  t.after(async () => {
    await hub.close();
  });
  const bearer = await exchangeAuth(hub.baseUrl, hub.initialAuthCode);
  await sendIntent(hub.baseUrl, bearer, 'sidebar', {
    type: 'selectGuide',
    path: guidePath,
    workspaceRoot: repo,
  });
  await waitForCondition(() => {
    const vm = getCurrentWalkthroughVm(hub);
    return vm && vm.changedFiles && vm.changedFiles.length > 0;
  });

  const modalBefore = await sendIntent(hub.baseUrl, bearer, 'walkthrough', {
    type: 'openUnexplained',
    repo: 'demo',
    path: 'src/service.ts',
    side: 'before',
    line: 2,
  });
  const modalAfter = await sendIntent(hub.baseUrl, bearer, 'walkthrough', {
    type: 'openUnexplained',
    repo: 'demo',
    path: 'src/service.ts',
    side: 'after',
    line: 2,
  });
  assert.equal(modalBefore.json.ok, true);
  assert.equal(modalAfter.json.ok, true);
  assert.notEqual(
    modalBefore.json.openDiffModal.key,
    modalAfter.json.openDiffModal.key,
    'modal cache key must include focusSide',
  );
  const recAfter = hub.controller.getSnapshotDiffByKey(modalAfter.json.openDiffModal.key);
  assert.equal(recAfter?.focusSide, 'after');
  assert.ok(Array.isArray(recAfter?.hunks) && recAfter.hunks.length > 0);
});

// ============================================================================
// Group 5: buildPureContextPatch + real @pierre/diffs parsePatchFiles & Code only defaults
// ============================================================================
test('Group 5: buildPureContextPatch parses cleanly with @pierre/diffs parsePatchFiles and detects one-sided context blocks', () => {
  const patch = buildPureContextPatch(
    'src/example.ts',
    ['const a = 1;\n', '\n', 'return a;'],
    50,
  );
  assert.match(patch, /^--- a\/src\/example\.ts\n\+\+\+ b\/src\/example\.ts\n@@ -50,3 \+50,3 @@\n/);
  assert.equal(patch.includes('No newline at end of file'), false);

  const parsed = parsePatchFiles(patch);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].files.length, 1);
  const fileDiff = parsed[0].files[0];
  assert.equal(fileDiff.hunks.length, 1);
  assert.equal(fileDiff.hunks[0].additionStart, 50);
  assert.equal(fileDiff.hunks[0].additionCount, 3);
  assert.equal(fileDiff.hunks[0].deletionStart, 50);
  assert.equal(fileDiff.hunks[0].deletionCount, 3);
  assert.equal(
    fileDiff.hunks[0].hunkContent.every(c => c.type === 'context'),
    true,
    'all lines in pure-context patch must parse as context',
  );

  // One-sided role: 'context' block -> defaults to Code only
  assert.equal(
    isUnchangedContextCodeBlock(
      { kind: 'text', role: 'context', afterLines: ['line 1\n', 'line 2\n'] },
      [],
    ),
    true,
  );
  // Equal before/after role: 'context' block -> defaults to Code only
  assert.equal(
    isUnchangedContextCodeBlock(
      { kind: 'text', role: 'context', afterLines: ['line 1\n'] },
      ['line 1\n'],
    ),
    true,
  );
  // New file with role: 'change' -> stays Unified diff by default (NOT Code only!)
  assert.equal(
    isUnchangedContextCodeBlock(
      { kind: 'text', role: 'change', afterLines: ['new line\n'] },
      [],
    ),
    false,
  );
});

// ============================================================================
// Group 6: MarkdownProse & strict O(n) `*` glob/boundary guard
// ============================================================================
test('Group 6: parseMarkdownAst protects globs/arithmetic from `*` italics and MarkdownProse renders zero L1 gutter chips', () => {
  const hasEm = text => {
    const ast = parseMarkdownAst(text.split(/\r?\n/));
    const walkInline = nodes =>
      nodes.some(n => n.kind === 'em' || ('children' in n && Array.isArray(n.children) && walkInline(n.children)));
    const walkBlock = blocks =>
      blocks.some(b => {
        if (b.kind === 'paragraph' || b.kind === 'heading') return walkInline(b.children);
        if (b.kind === 'blockquote') return walkBlock(b.children);
        if (b.kind === 'list') return b.items.some(it => walkBlock(it.children));
        return false;
      });
    return walkBlock(ast.blocks);
  };

  // Must NOT italicize globs, arithmetic, mid-word stars, or multi-line spaced stars
  assert.equal(hasEm('*.ts,*.js'), false, '*.ts,*.js must not trigger emphasis');
  assert.equal(hasEm('Check src/*.ts and lib/*.ts for matches.'), false, 'src/*.ts and lib/*.ts must not trigger emphasis');
  assert.equal(hasEm('Compute 2 * 3 * 4 here.'), false, '2 * 3 * 4 must not trigger emphasis');
  assert.equal(hasEm('Pattern foo*bar*baz stays literal.'), false, 'foo*bar*baz must not trigger emphasis');
  assert.equal(hasEm('*\nfoo\n*'), false, 'multiline spaced stars must not trigger emphasis');

  // Genuine italics & bold MUST still work
  assert.equal(hasEm('This is *italic* text.'), true);
  assert.equal(hasEm('Single *a* char.'), true);
  assert.equal(hasEm('Ends with *word*.'), true);
  assert.equal(hasEm('Before comma *word*, next.'), true);
  const boldAst = parseMarkdownAst(['Use **bold** and `code`.']);
  assert.equal(
    boldAst.blocks[0].kind === 'paragraph' && boldAst.blocks[0].children.some(c => c.kind === 'strong'),
    true,
  );

  // MarkdownProse renders without `.nv-md-line-chip`, renders safe links as badges (never `<a href>`), blocks external images
  const html = renderToStaticMarkup(
    React.createElement(MarkdownProse, {
      text: 'See [Docs](https://example.com/docs), [Bad](javascript:alert(1)), ![Img](https://evil.test/x.png), and `*.ts,*.js`.',
      onCopyUrl: () => {},
    }),
  );
  assert.equal(html.includes('nv-md-line-chip'), false, 'MarkdownProse must never render L1 line-number gutters');
  assert.equal(html.includes('<a '), false, 'MarkdownProse must render safe links as inert badges, never clickable <a>');
  assert.equal(html.includes('Copy URL'), true);
  assert.equal(html.includes('nv-md-unsafe-link'), true);
  assert.equal(html.includes('external media blocked'), true);
});

// ============================================================================
// Group 7: ChangedFilesView tree compaction & YAML Drawer security/dedicated reviews repo
// ============================================================================
test('Group 7: buildChangedFilesTree compacts single-child chains and YAML Drawer confines Open in IDE on dedicated reviews repos & filters sibling diagnostics', async t => {
  const sampleFiles = [
    {
      repo: 'newview',
      path: 'packages/cli/src/hub/controller.ts',
      change: 'edit',
      coverageStatus: 'explained',
      addedLines: 12,
      removedLines: 3,
      isGuideFile: false,
      linkedSteps: [],
    },
    {
      repo: 'newview',
      path: 'packages/cli/src/hub/server.ts',
      change: 'edit',
      coverageStatus: 'explained',
      addedLines: 5,
      removedLines: 1,
      isGuideFile: false,
      linkedSteps: [],
    },
    {
      repo: 'newview',
      path: 'README.md',
      change: 'edit',
      coverageStatus: 'unexplained',
      addedLines: 2,
      removedLines: 0,
      isGuideFile: false,
      linkedSteps: [],
    },
  ];

  // Single-repo omits redundant repo root & compacts `packages/cli/src/hub` into one folder!
  const singleTree = buildChangedFilesTree(sampleFiles, false);
  assert.equal(singleTree.length, 2);
  assert.equal(singleTree[0].kind, 'folder');
  assert.equal(singleTree[0].label, 'packages/cli/src/hub');
  assert.equal(singleTree[0].fileCount, 2);
  assert.equal(singleTree[0].addedLines, 17);
  assert.equal(singleTree[0].removedLines, 4);
  assert.equal(singleTree[1].kind, 'file');
  assert.equal(singleTree[1].name, 'README.md');

  // Multi-repo preserves top-level repo folder
  const multiTree = buildChangedFilesTree(sampleFiles, true);
  assert.equal(multiTree.length, 1);
  assert.equal(multiTree[0].kind, 'folder');
  assert.equal(multiTree[0].label, 'newview');

  // Dedicated `reviews` storage repo + `openLocalCopy` with `isActiveGuideYaml: true`
  const stateDir = mkdtempSync(join(tmpdir(), 'nv-4a3-revrepo-'));
  t.after(() => safeRm(stateDir));
  const codeRepo = createGitRepo(t, { prefix: 'nv-4a3-code-', alias: 'app', projectId: 'ded-proj', mode: 'code' });
  const baseCode = git(codeRepo, ['rev-parse', 'HEAD']);
  writeFileSync(join(codeRepo, 'src', 'service.ts'), 'export function initService() {\n  return "code-v2";\n}\n', 'utf8');
  git(codeRepo, ['add', '-A']);
  git(codeRepo, ['commit', '-m', 'code change']);
  const headCode = git(codeRepo, ['rev-parse', 'HEAD']);

  const reviewsRepo = createGitRepo(t, {
    prefix: 'nv-4a3-reviews-',
    alias: 'reviews',
    projectId: 'ded-proj',
    mode: 'reviews',
  });
  const selCode = selectFromGit({
    cwd: codeRepo,
    repo: 'app',
    revision: 'HEAD',
    side: 'after',
    path: 'src/service.ts',
    firstLine: 1,
    lastLine: 3,
    symbol: null,
  }).selection;
  const revGuideRel = '.newview/reviews/app-review.newview.yaml';
  const revGuideAbs = join(reviewsRepo, revGuideRel);
  writeFileSync(
    revGuideAbs,
    stringifyCompactYaml({
      schemaVersion: 1,
      id: 'app-review',
      changeId: 'app-review',
      repo: 'app',
      title: 'Dedicated Reviews Repo Guide',
      purpose: 'Stored in reviews repo while targeting app code repo.',
      comparison: { base: baseCode, head: headCode },
      entry: 's1',
      refs: {
        r1: {
          path: 'src/service.ts',
          symbol: null,
          before: null,
          after: { blob: selCode.blob, lines: selCode.lines, anchor: selCode.anchor },
        },
      },
      steps: [{ id: 's1', title: 'Step 1', body: 'Body', refs: ['r1'] }],
    }),
    'utf8',
  );
  git(reviewsRepo, ['add', '-A']);
  git(reviewsRepo, ['commit', '-m', 'add guide in reviews repo']);

  const hub = await startHubServer({
    port: 0,
    writeRuntimeState: false,
    workerScriptPath: WORKER_SCRIPT,
    webAssetsDir: WEB_ASSETS_DIR,
    cliVersion: '0.1.0',
    cliEntryPath: CLI_ENTRY,
    workspaceStateDir: stateDir,
    initialRepos: [{ path: reviewsRepo, trusted: true }],
  });
  t.after(async () => {
    await hub.close();
  });
  const bearer = await exchangeAuth(hub.baseUrl, hub.initialAuthCode);
  await sendIntent(hub.baseUrl, bearer, 'sidebar', {
    type: 'selectGuide',
    path: revGuideAbs,
    workspaceRoot: reviewsRepo,
  });

  // Open YAML source -> exposes repo-relative localFilePath
  const openYamlRes = await sendIntent(hub.baseUrl, bearer, 'walkthrough', {
    type: 'openYamlSource',
    line: 5,
  });
  assert.equal(openYamlRes.json.ok, true);
  assert.deepEqual(openYamlRes.json.openYamlDrawer, { line: 5 });

  // Inject a sibling diagnostic into lastWalkthroughVm and confirm getActiveYamlSource() filters it out!
  const lastVm = getCurrentWalkthroughVm(hub);
  assert.ok(lastVm);
  lastVm.diagnostics.push(
    { severity: 'error', code: 'own.diag', message: 'Own error', repo: lastVm.repo, guide: lastVm.guideId, guideLine: 4 },
    { severity: 'error', code: 'sib.diag', message: 'Sibling error', repo: 'other-repo', guide: 'other-guide', guideLine: 99 },
  );
  const yamlPayload = hub.controller.getActiveYamlSource();
  assert.ok(yamlPayload);
  assert.equal(yamlPayload.localFilePath, revGuideRel);
  assert.ok(yamlPayload.diagnostics.some(d => d.code === 'own.diag'));
  assert.equal(yamlPayload.diagnostics.some(d => d.code === 'sib.diag'), false, 'sibling diagnostics must be excluded');

  // Open in IDE with isActiveGuideYaml: true resolves against reviewsRepo (NOT codeRepo)!
  const ideRes = await sendIntent(hub.baseUrl, bearer, 'walkthrough', {
    type: 'openLocalCopy',
    path: revGuideRel,
    line: 5,
    repo: 'app',
    isActiveGuideYaml: true,
  });
  assert.equal(ideRes.json.ok, true);
  assert.ok(
    ideRes.json.ideLaunch?.copyText?.toLowerCase().includes(canonicalizeFsPath(reviewsRepo).toLowerCase()),
    `expected openLocalCopy to resolve inside reviewsRepo, got: ${ideRes.json.ideLaunch?.copyText}`,
  );

  // Path traversal rejected
  const traversalRes = await sendIntent(hub.baseUrl, bearer, 'walkthrough', {
    type: 'openLocalCopy',
    path: '../escape.yaml',
    line: 1,
    repo: 'app',
    isActiveGuideYaml: true,
  });
  assert.equal(traversalRes.json.ok, false);
});

test('Group 8: FullFileDiffView >400-line patch builder, DiffSyntaxThemePreference, and CSS virtualization/selection tokens', () => {
  // 1. >400-line file patch built from hunks parses cleanly without truncating unchanged middle lines
  const beforeLines = Array.from({ length: 500 }, (_, i) => `export const line_${i + 1} = ${i + 1};\n`);
  const afterLines = [...beforeLines];
  afterLines[9] = 'export const line_10 = 1000;\n';
  afterLines[489] = 'export const line_490 = 49000;\n';
  const built = buildUnifiedPatchFromHunks(
    'src/large.ts',
    'src/large.ts',
    beforeLines,
    afterLines,
    [
      { oldStart: 10, oldCount: 1, newStart: 10, newCount: 1 },
      { oldStart: 490, oldCount: 1, newStart: 490, newCount: 1 },
    ],
  );
  assert.ok(built.patch);
  const parsed = parsePatchFiles(built.patch);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].files.length, 1);
  assert.ok(built.patch.includes('export const line_250 = 250;'), 'Unchanged middle lines in >400-line file must not be dropped');

  // 2. Diff syntax theme preference default & settings toggle
  assert.equal(DEFAULT_UI_PREFERENCES.diffSyntaxTheme, 'pierre');
  const settingsSource = readFileSync(join(REPO_ROOT, 'packages/ui/src/components/hub/HubSettingsPopover.tsx'), 'utf8');
  assert.ok(settingsSource.includes("value: 'pierre'") && settingsSource.includes("value: 'github'") && settingsSource.includes('setDiffSyntaxTheme('));

  // 3. CSS virtualization scoped strictly to `.nv-changed-item.collapsed` (never `.nv-diff-card`) & `--nv-list-active-bg` fixed
  const baseCss = readFileSync(join(REPO_ROOT, 'packages/ui/src/styles/base.css'), 'utf8');
  assert.match(baseCss, /\.nv-changed-item\.collapsed\s*\{[^}]*content-visibility:\s*auto/);
  assert.equal(/\.nv-diff-card\s*\{[^}]*content-visibility:\s*auto/.test(baseCss), false);
  assert.equal(baseCss.includes('--nv-bg-selected'), false);
  assert.ok(baseCss.includes('var(--nv-list-active-bg)'));
});
