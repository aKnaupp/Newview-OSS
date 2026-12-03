import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { stringifyCompactYaml, validateCliResult } from '@newview/core';
import {
  LocalTestRunner,
  resolveCommit,
  resolveLocalPlan,
  selectFromGit,
} from '@newview/git';
import {
  buildIndexGeneration,
  clearIndexQuerySessionCache,
  isVerifiedGitCheckout,
  partitionDirForRepo,
  pruneIndexCache,
  queryIndex,
  readGenerationManifestOnly,
} from '@newview/index';
import {
  createPullRequestWithRecheck,
  ensureFreshAccessToken,
  normalizeGitHubOrigins,
  pollDeviceToken,
  resolveProviderReviewUrl,
  startDeviceFlow,
  withCredentialMutex,
} from '@newview/github';
import { formatHumanResult, runCli } from '@newview/cli';
import { fixtureGitEnv } from './support/git-env.mjs';

const CLI_BIN = fileURLToPath(new URL('../packages/cli/dist/cli.js', import.meta.url));

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...fixtureGitEnv(),
      GIT_AUTHOR_NAME: 'Wave4 Test',
      GIT_AUTHOR_EMAIL: 'wave4@example.invalid',
      GIT_COMMITTER_NAME: 'Wave4 Test',
      GIT_COMMITTER_EMAIL: 'wave4@example.invalid',
    },
  }).trim();
}

function writeRepoFile(dir, rel, content) {
  const full = join(dir, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, typeof content === 'string' ? 'utf8' : undefined);
}

function initRepo(dir) {
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'core.autocrlf', 'false']);
}

test('Wave 4 localRunner: boundary redaction (R183), unterminated PEM (R184), diag idle state (R187), non-blocking manual DAG (R188), spawn try/catch (R189), timeout clamp & kill-retry (R191/R192), NUL scopeKey stop (R194), external dep confirm (R205)', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'newview-w4-runner-'));
  const runner = new LocalTestRunner();
  // N357: Stop controlled services BEFORE removing `dir` (node:test runs t.after in FIFO order -> prevents Windows EPERM hang!)
  t.after(async () => {
    await runner.stopControlledServices();
    rmSync(dir, { recursive: true, force: true });
  });
  initRepo(dir);

  const secretToken = 'ghp_' + '9'.repeat(36);
  // R183: Token straddling the 64 KiB - 512 cut boundary on a newline-free line (over 64 KiB total)
  writeRepoFile(
    dir,
    'scripts/boundary-secret.mjs',
    `process.stdout.write('A'.repeat(65020) + ' ' + ${JSON.stringify(secretToken)} + ' ' + 'B'.repeat(600) + '\\n');\n`,
  );
  // R184: Unterminated PEM block followed by normal log line
  writeRepoFile(
    dir,
    'scripts/unterminated-pem.mjs',
    `console.log('-----BEGIN RSA PRIVATE KEY-----');\nconsole.log('MIIEowIBAAKCAQEAnormalBase64Line==');\nconsole.log('Server ready on port 3000');\n`,
  );
  // Long-running dummy service
  writeRepoFile(dir, 'scripts/srv.mjs', `console.log('booting'); setInterval(() => {}, 10000);\n`);

  const makeStep = overrides => ({
    key: 'g:a',
    groupId: 'g',
    actionId: 'a',
    repo: 'app',
    cwd: dir,
    requires: [],
    kind: 'command',
    catalogId: 'c',
    resolvedCommand: 'node -e "console.log(1)"',
    needs: [],
    missingPrerequisites: [],
    changedInPr: [],
    definitionChangedInPr: false,
    definitionChangedPaths: [],
    isExternalCheckout: false,
    workingTreeDiffersFromReviewed: false,
    ...overrides,
  });

  const makePlan = steps => ({
    planId: 'p1',
    scenario: 's',
    prerequisites: [],
    steps,
    allRecipeSteps: Object.fromEntries(steps.map(s => [s.key, s])),
    inlineActions: [],
    inlineInstructions: [],
    linkedPlans: [],
    diagnostics: [],
    hasGraphError: false,
  });

  // R183: Boundary-spanning token is redacted
  const sBoundary = makeStep({ key: 'g:b', actionId: 'b', resolvedCommand: 'node scripts/boundary-secret.mjs' });
  const rBoundary = await runner.runSteps(makePlan([sBoundary]), ['g:b'], { isTrusted: true });
  assert.equal(rBoundary.ok, true);
  const outB = rBoundary.states['g:b'].outputTail.join('\n');
  assert.ok(!outB.includes(secretToken), 'Secret straddling 64KiB cut must NEVER leak');
  assert.ok(outB.includes('[REDACTED'), 'Redaction marker must appear');

  // R184: Unterminated PEM exits on normal log line and resumes output
  const sPem = makeStep({ key: 'g:pem', actionId: 'pem', resolvedCommand: 'node scripts/unterminated-pem.mjs' });
  const rPem = await runner.runSteps(makePlan([sPem]), ['g:pem'], { isTrusted: true });
  assert.equal(rPem.ok, true);
  const outPem = rPem.states['g:pem'].outputTail.join('\n');
  assert.ok(!outPem.includes('MIIEowIBAAKCAQEA'), 'PEM base64 body must stay redacted');
  assert.ok(outPem.includes('[REDACTED:private-key-truncated]'));
  assert.ok(outPem.includes('Server ready on port 3000'), 'Normal log line after unterminated PEM must resume');

  // R187: Diagnostic command before starting service leaves status idle (NOT starting!)
  const diagScope = 'app\0guide\0plan1';
  const diagRes = await runner.runDiagnosticCommand(
    { id: 'd1', run: 'node -e "console.log(\'diag-ok\')"' },
    dir,
    { isTrusted: true, scopeKey: diagScope, actionKey: 'g:svc' },
  );
  assert.equal(diagRes.ok, true);
  assert.equal(runner.getStates(diagScope)['g:svc']?.status, 'idle');

  // R189: Synchronous spawn failure (NUL byte in command) sets failed and clears inFlightKeys
  const sNul = makeStep({ key: 'g:nul', actionId: 'nul', resolvedCommand: 'echo \0 bad' });
  const rNul = await runner.runSteps(makePlan([sNul]), ['g:nul'], { isTrusted: true });
  assert.equal(rNul.ok, false);
  assert.equal(rNul.states['g:nul'].status, 'failed');

  // R191 & R192: Timeout kills timed-out service so retry works; huge timeoutSeconds is clamped (does not instant-fail)
  const sShortTo = makeStep({
    key: 'g:short-to',
    actionId: 'short-to',
    kind: 'service',
    resolvedCommand: 'node scripts/srv.mjs',
    ready: { log: 'NEVER_APPEARS', timeoutSeconds: 1 },
  });
  const rTo = await runner.runSteps(makePlan([sShortTo]), ['g:short-to'], { isTrusted: true });
  assert.equal(rTo.ok, false);
  assert.equal(rTo.states['g:short-to'].status, 'failed');
  assert.equal(runner.getRunningServiceKeys().length, 0, 'Timed-out service must be terminated & removed');

  // R191 + R194: Huge timeoutSeconds clamped (stays starting, then Stop with VS Code NUL scopeKey marks stopped!)
  const sHugeTo = makeStep({
    key: 'g:huge',
    actionId: 'huge',
    kind: 'service',
    resolvedCommand: 'node scripts/srv.mjs',
    ready: { log: 'NEVER_APPEARS', timeoutSeconds: 9_999_999 },
  });
  const hugePromise = runner.runSteps(makePlan([sHugeTo]), ['g:huge'], { isTrusted: true, scopeKey: diagScope });
  await new Promise(r => setTimeout(r, 150));
  assert.equal(runner.getStates(diagScope)['g:huge']?.status, 'starting', 'Huge timeoutSeconds must not overflow to 1ms');
  const stopRes = await runner.stopControlledServices();
  assert.equal(stopRes.ok, true);
  await hugePromise;
  assert.equal(runner.getStates(diagScope)['g:huge']?.status, 'stopped', 'VS Code NUL-containing scopeKey must transition to stopped');

  // R188: Manual readiness service does NOT block independent command; dependent waits for confirmManualReady
  const sManual = makeStep({
    key: 'g:manual',
    actionId: 'manual',
    kind: 'service',
    resolvedCommand: 'node scripts/srv.mjs',
    ready: { manual: { expected: 'Confirm' } },
  });
  const sIndep = makeStep({
    key: 'g:indep',
    actionId: 'indep',
    kind: 'command',
    resolvedCommand: 'node -e "console.log(\'indep-ran\')"',
  });
  const sDep = makeStep({
    key: 'g:dep',
    actionId: 'dep',
    kind: 'command',
    resolvedCommand: 'node -e "console.log(\'dep-ran\')"',
    needs: ['g:manual'],
  });
  const dagPlan = makePlan([sManual, sIndep, sDep]);
  const dagPromise = runner.runSteps(dagPlan, ['g:manual', 'g:indep', 'g:dep'], { isTrusted: true, scopeKey: 'dag' });
  const dagDeadline = Date.now() + 10_000;
  while (Date.now() < dagDeadline) {
    const cur = runner.getStates('dag');
    if (cur['g:manual']?.status === 'awaiting-manual' && cur['g:indep']?.status === 'succeeded') break;
    await new Promise(r => setTimeout(r, 50));
  }
  const midStates = runner.getStates('dag');
  assert.equal(midStates['g:manual']?.status, 'awaiting-manual');
  assert.equal(midStates['g:indep']?.status, 'succeeded', 'Independent step must finish without waiting for manual service');
  assert.equal(midStates['g:dep'], undefined, 'Dependent step must wait until manual service is confirmed');
  runner.confirmManualReady('g:manual', 'dag');
  const dagRes = await dagPromise;
  assert.equal(dagRes.ok, true);
  assert.equal(dagRes.states['g:dep'].status, 'succeeded');
  await runner.stopControlledServices();

  // R205: External service dependency confirmed by reviewer unblocks dependent step
  const sExtDep = makeStep({
    key: 'g:ext',
    actionId: 'ext',
    needs: ['service:app:db'],
    missingPrerequisites: ['service:app:db'],
    externalServiceDependencies: ['service:app:db'],
  });
  const blocked = await runner.runSteps(makePlan([sExtDep]), ['g:ext'], { isTrusted: true, scopeKey: 'ext' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.states['g:ext'].status, 'blocked');
  runner.confirmExternalDependency('service:app:db', 'ext');
  const unblocked = await runner.runSteps(makePlan([sExtDep]), ['g:ext'], { isTrusted: true, scopeKey: 'ext' });
  assert.equal(unblocked.ok, true);
  assert.equal(unblocked.states['g:ext'].status, 'succeeded');
});

test('Wave 4 localSetup: launcher detection & setup.changes modal trigger (R195) and unreviewed HEAD fallback for mapped repos (R202)', t => {
  const root = mkdtempSync(join(tmpdir(), 'newview-w4-setup-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const appDir = join(root, 'app');
  const toolsDir = join(root, 'tools');
  initRepo(appDir);
  initRepo(toolsDir);

  writeRepoFile(appDir, 'packages/svc/package.json', JSON.stringify({ scripts: { start: './bin/boot' } }));
  writeRepoFile(appDir, 'packages/svc/bin/boot', '#!/bin/sh\necho ok\n');
  writeRepoFile(appDir, 'Makefile', 'dev:\n\techo dev\n');
  writeRepoFile(appDir, 'compose.yaml', 'services: {}\n');
  writeRepoFile(
    appDir,
    '.newview/config.yaml',
    stringifyCompactYaml({
      schemaVersion: 1,
      project: { id: 'p', repositories: { app: {}, tools: {} } },
      repository: {
        alias: 'app',
        commands: {
          ws: { run: 'pnpm --filter svc run start' },
          mk: { run: 'make dev' },
          dc: { run: 'docker compose up' },
          plain: { run: 'echo hi' },
        },
      },
    }),
  );
  writeRepoFile(
    appDir,
    '.newview/setup/dev.setup.yaml',
    stringifyCompactYaml({
      schemaVersion: 1,
      id: 'dev',
      title: 'Dev',
      groups: [
        {
          id: 'app',
          repo: 'app',
          actions: [
            { id: 'ws', command: 'ws' },
            { id: 'mk', command: 'mk' },
            { id: 'dc', command: 'dc' },
            { id: 'plain', command: 'plain' },
          ],
        },
        {
          id: 'tools',
          repo: 'tools',
          actions: [{ id: 'check', command: 'lint' }],
        },
      ],
    }),
  );
  git(appDir, ['add', '.']);
  git(appDir, ['commit', '-m', 'init app']);
  const appHead = resolveCommit(appDir, 'HEAD');

  writeRepoFile(
    toolsDir,
    '.newview/config.yaml',
    stringifyCompactYaml({
      schemaVersion: 1,
      project: { id: 'p', repositories: { app: {}, tools: {} } },
      repository: { alias: 'tools', commands: { lint: { run: 'echo lint' } } },
    }),
  );
  git(toolsDir, ['add', '.']);
  git(toolsDir, ['commit', '-m', 'init tools']);

  const res = resolveLocalPlan({
    originRepo: 'app',
    originGuide: { id: 'g', repo: 'app', schemaVersion: 1, changeId: 'c', title: 'T', purpose: 'P', comparison: { base: appHead }, steps: [] },
    plan: {
      id: 'p1',
      scenario: 's',
      setup: {
        template: { repo: 'app', path: '.newview/setup/dev.setup.yaml' },
        select: ['app', 'tools'],
        changes: [{ group: 'app', action: 'plain', step: 's1', ref: 'r1' }],
      },
    },
    repoCwds: { app: appDir, tools: toolsDir },
    reviewedCommits: { app: appHead }, // tools has NO reviewed commit!
    changedFilesByRepo: { app: new Set(['packages/svc/bin/boot', 'Makefile', 'compose.yaml']) },
    allowDraftDiskReads: false,
  });

  const byKey = Object.fromEntries(res.steps.map(s => [s.key, s]));
  assert.equal(byKey['app:ws'].definitionChangedInPr, true, 'pnpm --filter + extensionless bin/boot must be detected');
  assert.equal(byKey['app:mk'].definitionChangedInPr, true, 'Makefile change must be detected');
  assert.equal(byKey['app:dc'].definitionChangedInPr, true, 'compose.yaml change must be detected');
  assert.equal(byKey['app:plain'].definitionChangedInPr, true, 'Author-declared setup.changes must set definitionChangedInPr');
  // R202: tools repo without reviewedCommit still resolves committed HEAD catalog labeled unreviewed!
  assert.equal(byKey['tools:check'].resolvedCommand, 'echo lint');
  assert.equal(byKey['tools:check'].configUnreviewedHead, true);
  assert.match(byKey['tools:check'].resolvedConfigRevision ?? '', /HEAD unreviewed/);
});

test('Wave 4 index: pure guide rename (R236), linear boundary & codeBase fallback (R237), dedup skippedScopes (R235), foreign ref repo (R239), cache pruning & manifest validation (R240/R242), Windows drive casing (R244), post-merge code rename (R252), ambiguous line filter (R256)', t => {
  clearIndexQuerySessionCache();
  const root = mkdtempSync(join(tmpdir(), 'newview-w4-idx-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cacheRoot = join(root, 'cache');
  const dir = join(root, 'repo');
  const extDir = join(root, 'ext');
  initRepo(dir);
  initRepo(extDir);

  // R244: Lowercase Windows drive letter matches verified git checkout
  if (process.platform === 'win32') {
    const lowerDrive = dir[0].toLowerCase() + dir.slice(1);
    writeRepoFile(dir, 'init.txt', '1\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'init']);
    assert.equal(isVerifiedGitCheckout(lowerDrive), true);
  }

  writeRepoFile(
    extDir,
    '.newview/config.yaml',
    stringifyCompactYaml({
      schemaVersion: 1,
      project: { id: 'w4', repositories: { app: {}, ext: {} } },
      repository: { alias: 'ext', guidesDir: '.newview/reviews' },
    }),
  );
  writeRepoFile(extDir, 'src/ext.ts', 'export const EXT = 1;\n');
  git(extDir, ['add', '.']);
  git(extDir, ['commit', '-m', 'ext init']);
  const extHead = resolveCommit(extDir, 'HEAD');
  const extSel = selectFromGit({ cwd: extDir, repo: 'ext', revision: extHead, side: 'after', path: 'src/ext.ts', firstLine: 1, lastLine: 1 });

  writeRepoFile(
    dir,
    '.newview/config.yaml',
    stringifyCompactYaml({
      schemaVersion: 1,
      project: { id: 'w4', repositories: { app: {}, ext: {} } },
      repository: { alias: 'app', guidesDir: '.newview/reviews' },
    }),
  );
  writeRepoFile(dir, 'src/mod.ts', 'export function calc() {\n  return 1;\n}\n');
  writeRepoFile(dir, 'src/dup.ts', 'const tag = "X";\nconst mid = 0;\nconst tail = "Z";\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'base']);
  const base = resolveCommit(dir, 'HEAD');

  // Linear commit 1: change code ONLY
  writeRepoFile(dir, 'src/mod.ts', 'export function calc() {\n  return 2;\n}\n');
  writeRepoFile(dir, 'src/dup.ts', 'const tag = "X";\nconst mid = 1;\nconst tail = "Z";\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'linear code change']);
  const selModBefore = selectFromGit({ cwd: dir, repo: 'app', revision: base, side: 'before', path: 'src/mod.ts', firstLine: 2, lastLine: 2 });
  const selModAfter = selectFromGit({ cwd: dir, repo: 'app', revision: 'HEAD', side: 'after', path: 'src/mod.ts', firstLine: 2, lastLine: 2 });
  const selDupAfter = selectFromGit({ cwd: dir, repo: 'app', revision: 'HEAD', side: 'after', path: 'src/dup.ts', firstLine: 2, lastLine: 2 });

  // Linear commit 2: add guide SEPARATELY (R237: single-parent commit whose S^1 already has `return 2;`) + invalid guide persisting across commits (R235)
  const guideYaml = stringifyCompactYaml({
    schemaVersion: 1,
    id: 'calc-guide',
    changeId: 'calc-guide',
    repo: 'app',
    title: 'Update calc',
    purpose: 'Returns 2.',
    comparison: { base },
    entry: 's1',
    refs: {
      mod: {
        path: 'src/mod.ts',
        symbol: { kind: 'function', name: 'calc' },
        before: { blob: selModBefore.selection.blob, lines: [2, 2], anchor: selModBefore.selection.anchor },
        after: { blob: selModAfter.selection.blob, lines: [2, 2], anchor: selModAfter.selection.anchor },
      },
      dup: {
        path: 'src/dup.ts',
        symbol: null,
        before: null,
        // Use unavailable original blob OID so anchor-based relocation runs across both duplicate copies (R256)
        after: { blob: '1'.repeat(40), lines: [2, 2], anchor: selDupAfter.selection.anchor },
      },
      extCtx: {
        repo: 'ext',
        role: 'context',
        path: 'src/ext.ts',
        symbol: null,
        before: null,
        after: { revision: extHead, blob: extSel.selection.blob, lines: [1, 1], anchor: extSel.selection.anchor },
      },
    },
    steps: [{ id: 's1', title: 'Calc update', refs: ['mod', 'dup', 'extCtx'] }],
  });
  writeRepoFile(dir, '.newview/reviews/calc-guide.newview.yaml', guideYaml);
  writeRepoFile(dir, '.newview/reviews/broken.newview.yaml', 'schemaVersion: 99\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'add guide separately']);

  // R236: Pure rename of the guide file (same ID and blob!)
  git(dir, ['mv', '.newview/reviews/calc-guide.newview.yaml', '.newview/reviews/renamed-calc-guide.newview.yaml']);
  git(dir, ['commit', '-m', 'rename guide file']);

  // R252: Post-merge rename of code file `src/mod.ts` -> `src/calc-renamed.ts`
  git(dir, ['mv', 'src/mod.ts', 'src/calc-renamed.ts']);
  // R256: Duplicate the anchored line in `src/dup.ts` without matching neighbors/edges (lines 2 and 5 match, line 4 does NOT)
  writeRepoFile(dir, 'src/dup.ts', 'const a = 0;\nconst mid = 1;\nconst sep = 99;\nconst unrelated = 42;\nconst mid = 1;\nconst end = 77;\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'rename code and duplicate line']);

  const built = buildIndexGeneration({ cwd: dir, repoAlias: 'app', cacheRoot });
  // R236: Pure guide rename updates path without creating 2 versions
  const calcRecs = built.records.filter(r => r.guideId === 'calc-guide');
  assert.equal(calcRecs.length, 1, 'Pure guide rename must not duplicate guide versions');
  assert.equal(calcRecs[0].path, '.newview/reviews/renamed-calc-guide.newview.yaml');
  // R237: Linear separate guide commit is first-appearance/uncertain (not integrated/verified!)
  assert.equal(calcRecs[0].boundaryKind, 'first-appearance');
  assert.equal(calcRecs[0].boundaryConfidence, 'uncertain');
  // R235: Persisting invalid guide produces only ONE skippedScope entry
  const futureScopes = built.manifest.skippedScopes.filter(s => s.includes('broken.newview.yaml'));
  assert.equal(futureScopes.length, 1, `Expected 1 deduplicated skippedScope, got ${futureScopes.length}`);

  // R252: File-only and symbol queries follow post-merge rename `src/mod.ts` -> `src/calc-renamed.ts`!
  const renamedFileHit = queryIndex({ repos: [{ alias: 'app', cwd: dir }], cacheRoot, path: 'src/calc-renamed.ts' });
  assert.ok(renamedFileHit.matches.some(m => m.target.ref === 'mod' && m.resolution === 'verified'));
  const renamedSymHit = queryIndex({ repos: [{ alias: 'app', cwd: dir }], cacheRoot, symbol: 'calc' });
  assert.ok(renamedSymHit.matches.some(m => m.target.ref === 'mod' && m.resolution === 'verified' && m.target.path === 'src/calc-renamed.ts'));

  // R256 & R254: Ambiguous relocation excludes unrelated line 4 AND post-guide copy line 5, while matching original ambiguous line 2 with range [2, 2]!
  const ambigMiss = queryIndex({ repos: [{ alias: 'app', cwd: dir }], cacheRoot, path: 'src/dup.ts', line: 4 });
  assert.equal(ambigMiss.matches.length, 0, 'Unrelated line 4 must NOT produce an ambiguous hit');
  const postGuideCopyMiss = queryIndex({ repos: [{ alias: 'app', cwd: dir }], cacheRoot, path: 'src/dup.ts', line: 5 });
  assert.equal(postGuideCopyMiss.matches.length, 0, 'R254: Newly pasted duplicate line after guide must be excluded by blame');
  const ambigHit = queryIndex({ repos: [{ alias: 'app', cwd: dir }], cacheRoot, path: 'src/dup.ts', line: 2 });
  assert.equal(ambigHit.matches.length, 1);
  assert.equal(ambigHit.matches[0].resolution, 'ambiguous');
  assert.deepEqual(ambigHit.matches[0].target.lines, [2, 2]);

  // R239 & N099 (04-decisiones.md:285): Foreign context ref (`refs.extCtx.repo = ext`) keeps guide owner in `target.repo` and puts code repo in `target.codeRepo`!
  const extHit = queryIndex({
    repos: [{ alias: 'app', cwd: dir }],
    codeCwdsByRepo: { app: dir, ext: extDir },
    cacheRoot,
    targetRepo: 'ext',
    path: 'src/ext.ts',
    line: 1,
  });
  assert.equal(extHit.matches.length, 1);
  assert.equal(extHit.matches[0].target.repo, 'app');
  assert.equal(extHit.matches[0].target.codeRepo, 'ext');
  assert.equal(extHit.matches[0].resolution, 'verified');

  // R242: Incomplete manifest is rejected cleanly by readGenerationManifestOnly
  const badGenDir = join(root, 'bad-gen');
  mkdirSync(badGenDir, { recursive: true });
  writeFileSync(join(badGenDir, 'manifest.json'), JSON.stringify({ formatVersion: 3, tokenizerVersion: 'minisearch-v7-default', digests: { records: 'a', minisearch: 'b' } }));
  assert.equal(readGenerationManifestOnly(badGenDir), null);

  // R240 & 04-decisiones.md:281: Post-publish pruning removes dead staging dirs and caps unpinned generations to 5 (+ protected tip)!
  const partDir = partitionDirForRepo('w4', 'app', built.manifest.commonGitDir, cacheRoot);
  mkdirSync(join(partDir, '.staging-999999-dead'), { recursive: true });
  for (let i = 0; i < 7; i++) {
    writeRepoFile(dir, 'README.md', `v${i}\n`);
    git(dir, ['add', 'README.md']);
    git(dir, ['commit', '-m', `c${i}`]);
    buildIndexGeneration({ cwd: dir, repoAlias: 'app', cacheRoot });
  }
  const remainingEntries = readdirSync(partDir);
  assert.equal(remainingEntries.some(e => e.startsWith('.staging-999999-')), false, 'Dead staging dir must be pruned');
  assert.ok(remainingEntries.filter(e => e.startsWith('gen-')).length <= 6, 'Partition must keep at most 5 unpinned + 1 protected generation');
  const pruned = pruneIndexCache(cacheRoot);
  assert.equal(typeof pruned.removedGenerations, 'number');
});

test('Wave 4 GitHub: atomic reclaim (R226), OAuth error & transient poll retry (R227), refresh transient vs reauth + redirect:error (R228/R229), no 422 recheck (R230), GitLab/Azure/generic URLs (R231)', async t => {
  const lockDir = mkdtempSync(join(tmpdir(), 'newview-w4-gh-'));
  t.after(() => rmSync(lockDir, { recursive: true, force: true }));
  const cfg = normalizeGitHubOrigins({ clientId: 'Iv1.test' });

  // R227: HTTP 200 OAuth error payload in startDeviceFlow gives clear message (not Invalid URL)
  await assert.rejects(
    () =>
      startDeviceFlow(cfg, async (_u, init) => {
        assert.equal(init?.redirect, 'error', 'R229: startDeviceFlow must pass redirect: error');
        return {
          ok: true,
          status: 200,
          async json() {
            return { error: 'unauthorized_client', error_description: 'Device flow disabled' };
          },
        };
      }),
    /unauthorized_client.*Device flow disabled/i,
  );

  // R227: pollDeviceToken retries transient network error, 502, and non-JSON HTML before succeeding
  let pollAttempt = 0;
  const tok = await pollDeviceToken(
    cfg,
    { device_code: 'd1', user_code: 'U1', verification_uri: 'https://github.com/login/device', expires_in: 30, interval: 0.01, issuedAt: Date.now() },
    {
      fetchImpl: async (_u, init) => {
        assert.equal(init?.redirect, 'error', 'R229: pollDeviceToken must pass redirect: error');
        pollAttempt++;
        if (pollAttempt === 1) throw new Error('ECONNRESET');
        if (pollAttempt === 2) return { ok: false, status: 502, async json() { throw new SyntaxError('html'); } };
        if (pollAttempt === 3) return { ok: true, status: 200, async json() { throw new SyntaxError('not json'); } };
        return { ok: true, status: 200, async json() { return { access_token: 'ghu_recovered', expires_in: 3600 }; } };
      },
    },
  );
  assert.equal(tok.accessToken, 'ghu_recovered');
  assert.equal(pollAttempt, 4);

  // R228: ensureFreshAccessToken returns transient:true, reauthRequired:false on HTTP 503
  const mem = new Map();
  const store = {
    async get(k) { return mem.get(k); },
    async set(k, v) { mem.set(k, v); },
    async delete(k) { mem.delete(k); },
  };
  mem.set(
    'k1',
    JSON.stringify({
      host: 'github.com',
      apiOrigin: cfg.apiOrigin,
      clientId: cfg.clientId,
      accountId: '1',
      login: 'u',
      accessToken: 'old',
      accessTokenExpiresAt: Date.now() - 10_000,
      refreshToken: 'ghr_1',
      generation: 1,
    }),
  );
  const res503 = await ensureFreshAccessToken({
    config: cfg,
    store,
    storageKey: 'k1',
    lockDir,
    fetchImpl: async (_u, init) => {
      assert.equal(init?.redirect, 'error', 'R229: refresh must pass redirect: error');
      return { ok: false, status: 503, async json() { return {}; } };
    },
  });
  assert.equal(res503.ok, false);
  assert.equal(res503.reauthRequired, false);
  assert.equal(res503.transient, true);

  // R226: Concurrent waiters reclaiming an expired lock maintain mutual exclusion
  let active = 0;
  let maxActive = 0;
  await Promise.all(
    Array.from({ length: 4 }, () =>
      withCredentialMutex(
        'race-key',
        async () => {
          active++;
          maxActive = Math.max(maxActive, active);
          await new Promise(r => setTimeout(r, 25));
          active--;
        },
        { lockDir, leaseMs: 300 },
      ),
    ),
  );
  assert.equal(maxActive, 1);

  // R230: createPullRequestWithRecheck does NOT recheck on definitive HTTP 422
  let fetchCalls = 0;
  await assert.rejects(
    () =>
      createPullRequestWithRecheck(
        cfg,
        'tok',
        { owner: 'o', repo: 'r', headOwner: 'o', headBranch: 'feat', title: 'T', base: 'main', body: 'B' },
        async () => {
          fetchCalls++;
          return new Response(JSON.stringify({ message: 'Validation Failed' }), {
            status: 422,
            headers: { 'content-type': 'application/json' },
          });
        },
      ),
  );
  assert.equal(fetchCalls, 1, 'HTTP 422 must NOT trigger findOpenPullRequest recheck');

  // R231: GitLab subgroups, Azure DevOps HTTPS/SSH, and generic provider handling
  assert.equal(
    resolveProviderReviewUrl({ reviewNumber: 12, identity: { remote: 'https://gitlab.example.com/org/sub/app.git' } }),
    'https://gitlab.example.com/org/sub/app/-/merge_requests/12',
  );
  assert.equal(
    resolveProviderReviewUrl({ reviewNumber: 7, identity: { remote: 'git@ssh.dev.azure.com:v3/myorg/myproj/myrepo' } }),
    'https://dev.azure.com/myorg/myproj/_git/myrepo/pullrequest/7',
  );
  assert.equal(
    resolveProviderReviewUrl({ reviewNumber: 9, identity: { remote: 'https://dev.azure.com/myorg/myproj/_git/myrepo' } }),
    'https://dev.azure.com/myorg/myproj/_git/myrepo/pullrequest/9',
  );
  assert.equal(
    resolveProviderReviewUrl({ reviewNumber: 5, identity: { provider: 'generic', remote: 'https://git.local/team/app.git' } }),
    undefined,
  );
});

test('Wave 4 CLI: strict arg parsing & command preservation (R012/R019/R031), safe clones warning (R014), subdir cwd (R016), non-UTF8 & 0-byte guides (R018/R025), unified missing config & no verified-on-fail (R020/R021), non-git error (R022), step rename & explicit base check (R026/R027), Windows path & hit reason (R028/R030), terminal sanitization (R034)', t => {
  const root = mkdtempSync(join(tmpdir(), 'newview-w4-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const nonGit = join(root, 'not-git');
  mkdirSync(nonGit, { recursive: true });

  // R022: Non-Git directory reports git.not-a-repository
  const nonGitRes = runCli(['diff'], nonGit);
  assert.equal(nonGitRes.exitCode, 2);
  assert.equal(nonGitRes.diagnostics[0].code, 'git.not-a-repository');
  assert.equal(validateCliResult(nonGitRes), true);

  const dir = join(root, 'repo');
  initRepo(dir);
  writeRepoFile(dir, 'src/a.ts', 'export const a = 1;\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);
  const base = resolveCommit(dir, 'HEAD');

  // R020: Unified missing config across policy inspect / verify / lock (all failed, exit 1)
  for (const sub of [['policy', 'inspect'], ['policy', 'verify'], ['policy', 'lock', '--out', '.newview/locks/v1.yaml']]) {
    const r = runCli(sub, dir);
    assert.equal(r.status, 'failed', `Expected failed for ${sub.join(' ')}`);
    assert.equal(r.exitCode, 1);
    assert.equal(r.diagnostics[0].code, 'config.not-found');
    assert.equal(validateCliResult(r), true);
  }

  // R012, R019, R031: Reject unknown -x, extra positionals, duplicate flags, empty --merge-queue=, preserving command!
  const badShort = runCli(['diff', '-x'], dir);
  assert.equal(badShort.command, 'diff');
  assert.equal(badShort.exitCode, 2);
  assert.equal(validateCliResult(badShort), true);

  const extraPos = runCli(['diff', 'main', 'HEAD'], dir);
  assert.equal(extraPos.command, 'diff');
  assert.equal(extraPos.diagnostics[0].code, 'cli.unexpected-positional');
  assert.equal(validateCliResult(extraPos), true);

  const dupFlag = runCli(['diff', '--base', 'main', '--base', 'HEAD'], dir);
  assert.equal(dupFlag.command, 'diff');
  assert.equal(dupFlag.exitCode, 2);

  const emptyMq = runCli(['check', '--merge-queue='], dir);
  assert.equal(emptyMq.command, 'check');
  assert.equal(emptyMq.diagnostics[0].code, 'merge-queue.missing');
  assert.equal(emptyMq.exitCode, 2);

  // Add config with mismatched lock to test R021 (never report data.state: "verified" when failed!)
  writeRepoFile(
    dir,
    '.newview/config.yaml',
    stringifyCompactYaml({
      schemaVersion: 1,
      project: { id: 'w4', repositories: { app: {} } },
      repository: { alias: 'app', guidesDir: '.newview/reviews', policyLock: { lock: '.newview/locks/v1.yaml', blob: '0'.repeat(40) } },
    }),
  );
  writeRepoFile(dir, '.newview/locks/v1.yaml', 'schemaVersion: 1\n');
  const badVerify = runCli(['policy', 'verify'], dir);
  assert.equal(badVerify.status, 'failed');
  assert.notEqual(badVerify.data?.state, 'verified', 'R021: Failed policy verify must not return state: verified');
  assert.equal(validateCliResult(badVerify), true);

  // Clean config for remaining tests
  writeRepoFile(
    dir,
    '.newview/config.yaml',
    stringifyCompactYaml({
      schemaVersion: 1,
      project: { id: 'w4', repositories: { app: {} } },
      repository: { alias: 'app', guidesDir: '.newview/reviews' },
    }),
  );

  // R014: Malformed clones.yaml warns instead of failing `diff` when --repo is unused
  const badClones = join(root, 'bad-clones.yaml');
  writeFileSync(badClones, 'schemaVersion: 99\n');
  const diffWithBadClones = runCli(['diff', '--base', base, '--clones', badClones], dir);
  assert.equal(diffWithBadClones.exitCode, 0);
  assert.equal(diffWithBadClones.status, 'partial');
  assert.ok(diffWithBadClones.diagnostics.some(d => d.code === 'clones.unreadable'));
  assert.equal(validateCliResult(diffWithBadClones), true);

  // R016: Running from subdirectory detects repo root and config
  const subDir = join(dir, 'src');
  const subInspect = runCli(['policy', 'inspect'], subDir);
  assert.equal(subInspect.status, 'ok');
  assert.equal(subInspect.data.snapshot.repository.alias, 'app');

  // R018 & R025: 0-byte and non-UTF-8 guides return schema-valid `failed` (never diagnostics:[null] or command:null exit 3)
  writeRepoFile(dir, '.newview/reviews/empty.newview.yaml', '');
  const emptyRes = runCli(['outline', '.newview/reviews/empty.newview.yaml'], dir);
  assert.equal(emptyRes.command, 'outline');
  assert.equal(emptyRes.status, 'failed');
  assert.equal(emptyRes.exitCode, 1);
  assert.ok(emptyRes.diagnostics.every(d => d && typeof d.code === 'string'));
  assert.equal(validateCliResult(emptyRes), true);
  assert.ok(formatHumanResult(emptyRes).includes('yaml.parse-error'));

  writeRepoFile(dir, '.newview/reviews/nonutf8.newview.yaml', Buffer.from([0xff, 0xfe, 0x00, 0x80]));
  const nonUtfRes = runCli(['outline', '.newview/reviews/nonutf8.newview.yaml'], dir);
  assert.equal(nonUtfRes.command, 'outline');
  assert.equal(nonUtfRes.status, 'failed');
  assert.equal(nonUtfRes.exitCode, 1);
  assert.equal(validateCliResult(nonUtfRes), true);

  // R026 & R027: `step` follows file renames and rejects unresolvable explicit `--base`
  git(dir, ['mv', 'src/a.ts', 'src/b.ts']);
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'rename a to b']);
  const bSel = selectFromGit({ cwd: dir, repo: 'app', revision: base, side: 'before', path: 'src/a.ts', firstLine: 1, lastLine: 1 });
  const aSel = selectFromGit({ cwd: dir, repo: 'app', revision: 'HEAD', side: 'after', path: 'src/b.ts', firstLine: 1, lastLine: 1 });
  // Author ref with pre-rename path `src/a.ts` on after side -> `step` follows rename via diff!
  writeRepoFile(
    dir,
    '.newview/reviews/ren.newview.yaml',
    stringifyCompactYaml({
      schemaVersion: 1,
      id: 'ren',
      changeId: 'ren',
      repo: 'app',
      title: 'Rename \x1b[31mred\x1b[0m',
      purpose: 'P',
      comparison: { base },
      entry: 's1',
      refs: {
        r1: {
          path: 'src/a.ts',
          symbol: null,
          before: { blob: bSel.selection.blob, lines: [1, 1], anchor: bSel.selection.anchor },
          after: { blob: aSel.selection.blob, lines: [1, 1], anchor: aSel.selection.anchor },
        },
        r2: {
          path: 'src/b.ts',
          symbol: null,
          before: null,
          after: { blob: aSel.selection.blob, lines: [1, 1], anchor: aSel.selection.anchor },
        },
      },
      steps: [{ id: 's1', title: 'Step \x1b[31mESC\x1b[0m', refs: ['r1', 'r2'] }],
    }),
  );
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'add guide']);

  const stepRenamed = runCli(['step', '.newview/reviews/ren.newview.yaml', '--step', 's1', '--head', 'HEAD', '--base', base], dir);
  assert.equal(stepRenamed.status, 'ok');
  assert.equal(stepRenamed.data.blocks[0].status, 'verified');

  // R027: Explicit unresolvable --base fails with git.base-unavailable (exit 2)
  const stepBadBase = runCli(['step', '.newview/reviews/ren.newview.yaml', '--step', 's1', '--base', 'no-such-ref'], dir);
  assert.equal(stepBadBase.exitCode, 2);
  assert.equal(stepBadBase.diagnostics[0].code, 'git.base-unavailable');
  assert.equal(validateCliResult(stepBadBase), true);

  // R034: Human formatting escapes ANSI control sequences (`\x1b`)
  const human = formatHumanResult(stepRenamed);
  assert.ok(!human.includes('\x1b'), 'Human output must never emit raw ESC bytes');
  assert.ok(human.includes('\\x1b'));

  // R028 & R030: `index query --path .\src\b.ts` normalizes Windows slashes and projects `reason`
  const cacheDir = join(root, 'cli-idx-cache');
  const ib = runCli(['index', 'build', '--cache-root', cacheDir], dir);
  assert.equal(ib.exitCode, 0);
  // Make `src/b.ts` stale so reason is emitted
  writeRepoFile(dir, 'src/b.ts', 'export const completelyDifferent = true;\n');
  git(dir, ['add', 'src/b.ts']);
  git(dir, ['commit', '-m', 'break anchor']);
  runCli(['index', 'build', '--cache-root', cacheDir], dir);
  const iq = runCli(['index', 'query', '--path', '.\\src\\b.ts', '--cache-root', cacheDir], dir);
  assert.equal(iq.exitCode, 0);
  assert.equal(validateCliResult(iq), true);
  assert.ok(iq.data.matches.length >= 1, 'Windows backslash --path must normalize and match');
  assert.ok(iq.data.matches.some(m => typeof m.reason === 'string' && m.reason.length > 0), 'R030: indexHit must project reason');

  // R012 & N199 (04-decisiones.md:261): `--help --json` via CLI binary returns a schema-valid CliResult!
  const helpJson = spawnSync(process.execPath, [CLI_BIN, '--help', '--json'], { cwd: dir, encoding: 'utf8' });
  assert.equal(helpJson.status, 0);
  const parsedHelp = JSON.parse(helpJson.stdout);
  assert.equal(parsedHelp.command, 'help');
  assert.equal(parsedHelp.status, 'ok');
  assert.equal(typeof parsedHelp.data?.usage, 'string');
  assert.equal(validateCliResult(parsedHelp), true);
});
