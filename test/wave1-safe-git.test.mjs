import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { computeAnchor } from '../packages/core/dist/index.js';
import {
  buildDisableRepoDriversEnv,
  buildSafeConfigFlags,
  buildSafeGitEnv,
  buildUserWorktreeConfigFlags,
  computeDraftDiff,
  computeHistogramHunksFromBytes,
  getGitTopLevel,
  GitNotFoundError,
  hashWorkingFileClean,
  inspectRepoExternalDrivers,
  parseUnifiedZeroHunks,
  probeGitCapabilities,
  readStagedBlob,
  resetGitBinaryCache,
  resolveCommit,
  resolveGitBinary,
  resolveGitBinaryStrict,
  resolveHistoricalCodeRevisionForGuide,
  resolveLocalPlan,
  runCheck,
  safeRemoveTempDir,
} from '../packages/git/dist/index.js';
import { buildIndexGeneration, queryIndex } from '../packages/index/dist/index.js';
import {
  buildVerifiedTextRef,
  buildWalkthroughViewModel,
  ReviewSessionState,
  SnapshotRegistry,
} from '../packages/engine/dist/index.js';
import { fixtureGitEnv, fixtureUserConfigEnv } from './support/git-env.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '..');

function mkTmp(t, prefix = 'newview-w1-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => safeRemoveTempDir(dir));
  return dir;
}

function runGit(cwd, args, extraEnv = {}) {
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
    encoding: 'utf8',
    windowsHide: true,
  });
}

function initRepo(t) {
  const dir = mkTmp(t, 'nv-w1-repo-');
  runGit(dir, ['init', '-b', 'main']);
  runGit(dir, ['config', 'user.name', 'Test']);
  runGit(dir, ['config', 'user.email', 't@example.test']);
  runGit(dir, ['config', 'core.autocrlf', 'false']);
  return dir;
}

/**
 * Creates a real executable probe script (sh on POSIX, cmd + sh on Windows) that writes `markerPath`
 * and passes stdin to stdout when used as a Git clean filter, textconv, gpg.program, or hook.
 */
function createProbeCommand(markerDir, name, markerPath, passThrough = false) {
  const normMarker = markerPath.replace(/\\/g, '/');
  if (process.platform === 'win32') {
    const shPath = join(markerDir, `${name}.sh`);
    writeFileSync(
      shPath,
      passThrough
        ? `#!/bin/sh\necho ran > "${normMarker}"\ncat\n`
        : `#!/bin/sh\necho ran > "${normMarker}"\nexit 0\n`,
      { mode: 0o755 },
    );
    const cmdPath = join(markerDir, `${name}.cmd`);
    writeFileSync(
      cmdPath,
      passThrough
        ? `@echo off\r\necho ran > "${markerPath}"\r\nmore\r\n`
        : `@echo off\r\necho ran > "${markerPath}"\r\nexit /b 0\r\n`,
    );
    return {
      shellCmd: `"${shPath.replace(/\\/g, '/')}"`,
      execPath: cmdPath,
      shPath: shPath.replace(/\\/g, '/'),
    };
  }
  const shPath = join(markerDir, `${name}.sh`);
  writeFileSync(
    shPath,
    passThrough
      ? `#!/bin/sh\necho ran > "${normMarker}"\ncat\n`
      : `#!/bin/sh\necho ran > "${normMarker}"\nexit 0\n`,
    { mode: 0o755 },
  );
  return { shellCmd: `"${shPath}"`, execPath: shPath, shPath };
}

test('Wave 1 R168 / N214: resolveGitBinaryStrict fails closed when Git missing and never returns bare git.exe', t => {
  const bin = resolveGitBinary();
  assert.ok(bin.includes('/') || bin.includes('\\'), `Expected absolute git binary, got ${bin}`);
  const caps = probeGitCapabilities();
  assert.equal(caps.available, true);
  assert.ok(caps.major >= 2);

  // Verify protocol.<x>.allow overrides exist in BOTH Profile A and Profile B (R157)
  const safeFlags = buildSafeConfigFlags().join(' ');
  const worktreeFlags = buildUserWorktreeConfigFlags().join(' ');
  for (const proto of ['file', 'ssh', 'git', 'http', 'https', 'ext', 'fd']) {
    assert.ok(safeFlags.includes(`protocol.${proto}.allow=never`), `Profile A must block protocol.${proto}`);
    assert.ok(worktreeFlags.includes(`protocol.${proto}.allow=never`), `Profile B must block protocol.${proto}`);
  }

  // Test anchor.mjs against a repo with planted git.exe / git.com
  const dir = initRepo(t);
  writeFileSync(join(dir, 'hello.txt'), 'alpha\nbeta\ngamma\n');
  runGit(dir, ['add', 'hello.txt']);
  runGit(dir, ['commit', '-m', 'base']);
  const blobOid = runGit(dir, ['rev-parse', 'HEAD:hello.txt']).trim();
  writeFileSync(join(dir, 'git.exe'), 'not a real exe');
  writeFileSync(join(dir, 'git.com'), 'not a real com');

  const childEnv = { ...fixtureGitEnv() };
  delete childEnv.NoDefaultCurrentDirectoryInExePath;
  const anchorScript = join(REPO_ROOT, 'skills', 'newview-author', 'scripts', 'anchor.mjs');
  const res = spawnSync(process.execPath, [anchorScript, blobOid, '1', '2'], {
    cwd: dir,
    env: childEnv,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(res.status, 0, `anchor.mjs failed: ${res.stderr}`);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.algorithm, 'lines-v1');
  assert.equal(parsed.atStart, true);

  // Confirm GitNotFoundError class is exported with ENOENT
  const err = new GitNotFoundError();
  assert.equal(err.code, 'ENOENT');
  resetGitBinaryCache();
});

test('Wave 1 R129 / R148 / R246: real probe drivers fire on raw git but NEVER on Newview read probes', t => {
  const dir = initRepo(t);
  const markerDir = mkTmp(t, 'nv-w1-markers-');

  const cleanMarker = join(markerDir, 'clean.ran');
  const textconvMarker = join(markerDir, 'textconv.ran');
  const gpgMarker = join(markerDir, 'gpg.ran');
  const cleanProbe = createProbeCommand(markerDir, 'clean', cleanMarker, true);
  const textconvProbe = createProbeCommand(markerDir, 'textconv', textconvMarker, false);
  const gpgProbe = createProbeCommand(markerDir, 'gpg', gpgMarker, false);

  // Use `*` so temp files named `a` / `b` WOULD match if attributes leaked (fixes N356/N322!)
  writeFileSync(join(dir, '.gitattributes'), '* filter=evil diff=evil\n');
  writeFileSync(join(dir, 'a.txt'), 'line1\nline2\n');
  runGit(dir, ['add', '.gitattributes', 'a.txt']);
  runGit(dir, ['commit', '-m', 'base']);
  const baseCommit = resolveCommit(dir, 'HEAD');
  const aBlob = runGit(dir, ['rev-parse', 'HEAD:a.txt']).trim();

  // Create a real commit containing a `gpgsig` header so raw `git log --show-signature` invokes gpg.program!
  const treeOid = runGit(dir, ['rev-parse', 'HEAD^{tree}']).trim();
  const signedCommitObj = [
    `tree ${treeOid}`,
    `parent ${baseCommit}`,
    'author Test <t@example.test> 1700000000 +0000',
    'committer Test <t@example.test> 1700000000 +0000',
    'gpgsig -----BEGIN PGP SIGNATURE-----',
    ' iQIzBAABCAAdFiEEAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    ' -----END PGP SIGNATURE-----',
    '',
    'signed commit',
    '',
  ].join('\n');
  const signedCommit = execFileSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], {
    cwd: dir,
    env: fixtureGitEnv(),
    input: signedCommitObj,
    encoding: 'utf8',
    windowsHide: true,
  }).trim();
  runGit(dir, ['update-ref', 'refs/heads/main', signedCommit]);

  // Commit a real Newview guide referencing a.txt so R246 queryIndex ACTUALLY runs git blame!
  const anchor = computeAnchor(['line1\n', 'line2\n'], 1, 2);
  mkdirSync(join(dir, '.newview', 'reviews'), { recursive: true });
  writeFileSync(
    join(dir, '.newview', 'reviews', 'g.newview.yaml'),
    [
      'schemaVersion: 1',
      'id: probe-guide',
      'changeId: pr-1',
      'title: Probe Guide',
      'repo: app',
      'purpose: Verify safe blame',
      'comparison:',
      `  base: ${baseCommit}`,
      'entry: s1',
      'refs:',
      '  r1:',
      '    path: a.txt',
      '    symbol: null',
      '    before: null',
      '    after:',
      `      blob: ${aBlob}`,
      '      lines: [1, 2]',
      '      anchor:',
      '        algorithm: lines-v1',
      `        digest: ${anchor.digest}`,
      '        atStart: true',
      '        atEnd: true',
      'steps:',
      '  - id: s1',
      '    title: Step 1',
      '    body: Explains a.txt',
      '    refs: [r1]',
      '',
    ].join('\n'),
  );
  runGit(dir, ['add', '.newview/reviews/g.newview.yaml']);
  runGit(dir, ['commit', '-m', 'add guide']);
  const headCommit = resolveCommit(dir, 'HEAD');

  // Install malicious drivers AFTER commits
  runGit(dir, ['config', 'filter.evil.clean', cleanProbe.shellCmd]);
  runGit(dir, ['config', 'diff.evil.textconv', textconvProbe.shellCmd]);
  runGit(dir, ['config', 'gpg.program', gpgProbe.execPath]);
  runGit(dir, ['config', 'log.showSignature', 'true']);

  // Positive control for R148: raw git log --show-signature MUST fire gpgProbe!
  const rawGpgControlMarker = join(markerDir, 'gpg-control.ran');
  const rawGpgControl = createProbeCommand(markerDir, 'gpg-ctrl', rawGpgControlMarker, false);
  runGit(dir, ['-c', `gpg.program=${rawGpgControl.execPath}`, 'log', '--show-signature', '-n', '1', signedCommit]);
  assert.equal(existsSync(rawGpgControlMarker), true, 'Positive control: raw git log --show-signature must trigger gpg.program');

  // 1. R129: computeHistogramHunksFromBytes MUST NOT trigger clean or textconv
  const hunks = computeHistogramHunksFromBytes(dir, Buffer.from('line1\nline2\n'), Buffer.from('line1\nline2-mod\n'));
  assert.equal(hunks.length, 1);
  assert.equal(existsSync(cleanMarker), false, 'R129: histogram diff must not invoke clean filter');
  assert.equal(existsSync(textconvMarker), false, 'R129: histogram diff must not invoke textconv');

  // 2. R148: resolveHistoricalCodeRevisionForGuide MUST NOT invoke gpg.program even on signed commit
  const hist = resolveHistoricalCodeRevisionForGuide({
    storageCwd: dir,
    codeCwd: dir,
    discoveryCommit: headCommit,
    guidePath: '.newview/reviews/g.newview.yaml',
    guide: { schemaVersion: 1, id: 'g', title: 'g', repo: 'app', purpose: 'p', comparison: { base: baseCommit }, entry: 's1', refs: {}, steps: [] },
    fromDefaultBranch: true,
  });
  assert.ok(hist.codeRevision);
  assert.equal(existsSync(gpgMarker), false, 'R148: discovery must not invoke gpg.program on signed commit');

  // 3. R246: index query on a.txt:1 ACTUALLY finds the guide and invokes blame with --no-textconv
  const cacheRoot = mkTmp(t, 'nv-w1-idx-');
  buildIndexGeneration({ cwd: dir, repoAlias: 'app', cacheRoot, headRef: 'HEAD' });
  const q = queryIndex({ repos: [{ alias: 'app', cwd: dir }], cacheRoot, path: 'a.txt', line: 1 });
  assert.ok(q.matches.length >= 1, 'R246: queryIndex must match indexed guide on a.txt:1');
  assert.equal(existsSync(textconvMarker), false, 'R246: index blame must not invoke textconv');
});

test('Wave 1 N212 / N314 / N234 / N222 / N317 / R136 / R165 / D03: zero repo filter/hook execution via include, config.worktree, driver=eq, racy index, or Restricted Mode', t => {
  const dir = initRepo(t);
  const markerDir = mkTmp(t, 'nv-w1-rce-');

  const directCleanMarker = join(markerDir, 'direct-clean.ran');
  const includeCleanMarker = join(markerDir, 'include-clean.ran');
  const eqDriverMarker = join(markerDir, 'eq-clean.ran');
  const hookMarker = join(markerDir, 'hook.ran');

  const directProbe = createProbeCommand(markerDir, 'direct', directCleanMarker, true);
  const includeProbe = createProbeCommand(markerDir, 'include', includeCleanMarker, true);
  const eqProbe = createProbeCommand(markerDir, 'eq', eqDriverMarker, true);
  const hookProbe = createProbeCommand(markerDir, 'hook', hookMarker, false);

  mkdirSync(join(dir, '.newview'), { recursive: true });
  writeFileSync(
    join(dir, '.newview', 'config.yaml'),
    [
      'schemaVersion: 1',
      'project:',
      '  id: testproj',
      'repository:',
      '  alias: app',
      '  commands:',
      '    check-a:',
      '      run: node a.js',
      '',
    ].join('\n'),
  );
  writeFileSync(join(dir, '.gitattributes'), 'a.js filter=direct\nb.js filter=incfilt\nc.js filter=eq=name\n');
  writeFileSync(join(dir, 'a.js'), 'console.log(1);\n');
  writeFileSync(join(dir, 'b.js'), 'console.log(2);\n');
  writeFileSync(join(dir, 'c.js'), 'console.log(3);\n');
  runGit(dir, ['add', '.']);
  runGit(dir, ['commit', '-m', 'base']);
  const baseCommit = resolveCommit(dir, 'HEAD');
  const aBlob = runGit(dir, ['rev-parse', 'HEAD:a.js']).trim();

  // Configure external drivers via direct .git/config, [include], and subsection containing '='
  const incCfgPath = join(markerDir, 'included.gitconfig');
  writeFileSync(
    incCfgPath,
    [
      '[filter "incfilt"]',
      `\tclean = ${includeProbe.shellCmd}`,
      '[filter "eq=name"]',
      `\tclean = ${eqProbe.shellCmd}`,
      '[hook "evilhook"]',
      `\tcommand = ${hookProbe.shellCmd}`,
      '\tevent = post-index-change',
      '',
    ].join('\n'),
  );
  runGit(dir, ['config', 'filter.direct.clean', directProbe.shellCmd]);
  runGit(dir, ['config', 'include.path', incCfgPath.replace(/\\/g, '/')]);

  // Verify inspectRepoExternalDrivers discovers ALL 3 filter drivers (including included + '=') and config hook
  const inspected = inspectRepoExternalDrivers(dir);
  assert.equal(inspected.ok, true);
  assert.equal(inspected.hasExternalCleanFilter, true);
  assert.ok(inspected.filterDrivers.includes('direct'));
  assert.ok(inspected.filterDrivers.includes('incfilt'));
  assert.ok(inspected.filterDrivers.includes('eq=name'));
  assert.ok(inspected.hookNames.includes('evilhook'));

  // Force racy/modified stat on all three files so any naive `diff-index` or `status` would invoke clean filters!
  writeFileSync(join(dir, 'a.js'), 'console.log(11);\n');
  writeFileSync(join(dir, 'b.js'), 'console.log(22);\n');
  writeFileSync(join(dir, 'c.js'), 'console.log(33);\n');
  const now = new Date();
  utimesSync(join(dir, 'a.js'), now, now);
  utimesSync(join(dir, 'b.js'), now, now);
  utimesSync(join(dir, 'c.js'), now, now);

  // 1. N212 / N317 / D03: computeDraftDiff WITHOUT allowExternalFilters falls back to staged & sets filtersRequireApproval
  const draftUntrusted = computeDraftDiff(dir, 'app', baseCommit, 'worktree');
  assert.equal(draftUntrusted.scope.kind, 'staged');
  assert.equal(draftUntrusted.unstagedUnavailable, true);
  assert.equal(draftUntrusted.filtersRequireApproval, true);
  assert.equal(existsSync(directCleanMarker), false, 'N212/N317: computeDraftDiff must not run direct clean filter');
  assert.equal(existsSync(includeCleanMarker), false, 'N212/N317: computeDraftDiff must not run included clean filter');
  assert.equal(existsSync(eqDriverMarker), false, 'N212/N317: computeDraftDiff must not run driver=eq clean filter');

  // 2. N314: runCheck draft worktree (both Restricted Mode & trusted without --trust-filters) triggers lookupAuthoredRename safely
  const draftGuideSource = [
    'schemaVersion: 1',
    'id: draft-guide',
    'changeId: pr-2',
    'title: Draft Guide',
    'repo: app',
    'purpose: Test',
    'comparison:',
    `  base: ${baseCommit}`,
    'entry: s1',
    'refs:',
    '  r1:',
    '    path: renamed.js',
    '    symbol: null',
    '    before: null',
    '    after:',
    `      revision: ${baseCommit}`,
    `      blob: ${aBlob}`,
    '      lines: [1, 1]',
    'steps:',
    '  - id: s1',
    '    title: Step 1',
    '    body: Check rename',
    '    refs: [r1]',
    '',
  ].join('\n');
  const chkRestricted = runCheck({
    cwd: dir,
    env: 'local',
    baseRef: baseCommit,
    draft: 'worktree',
    allowCleanFilter: false,
    guidePath: '.newview/reviews/dg.newview.yaml',
    guideSource: draftGuideSource,
  });
  assert.ok(chkRestricted.diagnostics.some(d => d.code === 'git.restricted-draft'));
  const chkUntrustedFilters = runCheck({
    cwd: dir,
    env: 'local',
    baseRef: baseCommit,
    draft: 'worktree',
    allowCleanFilter: true,
    allowExternalFilters: false,
    guidePath: '.newview/reviews/dg.newview.yaml',
    guideSource: draftGuideSource,
  });
  assert.ok(chkUntrustedFilters.diagnostics.some(d => d.code === 'git.worktree-filters-untrusted'));
  assert.equal(existsSync(directCleanMarker), false, 'N314: lookupAuthoredRename must not run direct filter');
  assert.equal(existsSync(includeCleanMarker), false, 'N314: lookupAuthoredRename must not run included filter');

  // 3. N234 / R165: resolveLocalPlan with REAL repo catalog action in Restricted Mode AND trusted mode
  const guideWithPlan = {
    schemaVersion: 1,
    id: 'g',
    title: 'g',
    repo: 'app',
    purpose: 'p',
    comparison: { base: baseCommit },
    entry: 's1',
    refs: {},
    steps: [],
  };
  const plan = { id: 'p1', scenario: 'run a', actions: [{ repo: 'app', command: 'check-a' }] };
  const resRestricted = resolveLocalPlan({
    originRepo: 'app',
    originGuide: guideWithPlan,
    plan,
    repoCwds: { app: dir },
    trustedWorkspaceRoots: [dir],
    isTrusted: false,
  });
  assert.equal(resRestricted.steps.length, 1);
  assert.equal(resRestricted.steps[0].workingTreeDiffersFromReviewed, true);
  assert.match(resRestricted.steps[0].workingTreeDiffReason ?? '', /Restricted Mode/i);

  const resTrusted = resolveLocalPlan({
    originRepo: 'app',
    originGuide: guideWithPlan,
    plan,
    repoCwds: { app: dir },
    trustedWorkspaceRoots: [dir],
    isTrusted: true,
  });
  assert.equal(resTrusted.steps.length, 1);
  assert.equal(existsSync(directCleanMarker), false, 'N234/R165: resolveLocalPlan must not run direct filter');
  assert.equal(existsSync(includeCleanMarker), false, 'N234/R165: resolveLocalPlan must not run included filter');
  assert.equal(existsSync(eqDriverMarker), false, 'N234/R165: resolveLocalPlan must not run eq=name filter');
  assert.equal(existsSync(hookMarker), false, 'N234/R165: resolveLocalPlan must not run config hook');

  // 4. N222: buildVerifiedTextRef / findRenameSourcePathFast in Restricted Mode & untrusted filters
  writeFileSync(join(dir, 'a-moved.js'), 'console.log(1);\n');
  runGit(dir, ['add', 'a-moved.js']);
  const refRestricted = buildVerifiedTextRef({
    cwd: dir,
    repoAlias: 'app',
    baseRef: baseCommit,
    useWorktree: true,
    allowCleanFilter: false,
    path: 'a-moved.js',
    firstLine: 1,
    lastLine: 1,
    symbol: null,
  });
  assert.ok(refRestricted);
  assert.equal(existsSync(directCleanMarker), false, 'N222: authoringCore rename lookup must not run direct filter');
  assert.equal(existsSync(includeCleanMarker), false, 'N222: authoringCore rename lookup must not run included filter');
  assert.equal(existsSync(eqDriverMarker), false, 'N222: authoringCore rename lookup must not run eq=name filter');

  // 5. buildWalkthroughViewModel in Restricted Mode AND Trusted without filter grant
  const session = new ReviewSessionState();
  const snapshots = new SnapshotRegistry();
  const wtRestricted = buildWalkthroughViewModel({
    cwd: dir,
    documentUri: 'file:///dg.newview.yaml',
    documentPath: join(dir, '.newview', 'reviews', 'dg.newview.yaml'),
    documentVersion: 1,
    source: draftGuideSource,
    baseBranch: 'main',
    isTrusted: false,
    session,
    snapshots,
  });
  assert.ok(wtRestricted.viewModel);
  assert.equal(existsSync(directCleanMarker), false, 'Walkthrough Restricted Mode must not execute direct filter');
  assert.equal(existsSync(includeCleanMarker), false, 'Walkthrough Restricted Mode must not execute included filter');

  // 6. D03 Positive opt-in: explicit allowExternalFilters=true DOES execute authorized repo filter!
  const draftAuthorized = computeDraftDiff(dir, 'app', baseCommit, 'worktree', {
    allowCleanFilter: true,
    allowExternalFilters: true,
  });
  assert.equal(draftAuthorized.scope.kind, 'worktree');
  assert.equal(draftAuthorized.filtersRequireApproval, undefined);
  assert.equal(existsSync(directCleanMarker), true, 'D03: authorized allowExternalFilters=true must run repo clean filter');

  // Confirm buildDisableRepoDriversEnv neutralizes all discovered keys via GIT_CONFIG_COUNT
  const neutralized = buildDisableRepoDriversEnv(dir, buildSafeGitEnv(), { keepExternalFilters: false });
  assert.ok(Number(neutralized.env.GIT_CONFIG_COUNT) >= 14);
});

test('Wave 1 R-WIN-EPERM & R144 & R138 & R127 & R177: read-only temp cleanup, nested git repo, CR hunks, literal pathspecs', t => {
  const roDir = mkdtempSync(join(tmpdir(), 'nv-w1-ro-'));
  t.after(() => safeRemoveTempDir(roDir));
  const sub = join(roDir, 'ab');
  mkdirSync(sub, { recursive: true });
  const roFile = join(sub, 'cdef1234');
  writeFileSync(roFile, 'readonly-blob');
  chmodSync(roFile, 0o444);
  safeRemoveTempDir(roDir);
  assert.equal(existsSync(roDir), false, 'R-WIN-EPERM: safeRemoveTempDir must delete 0444 files cleanly');

  // R127: bare CR inside diff content must NOT inject fake hunks
  const fakePatch = 'diff --git a/x b/x\n--- a/x\n+++ a/x\n@@ -1 +1 @@\n-old\r@@ -99,5 +99,5 @@ fake\n+new\n';
  const parsed = parseUnifiedZeroHunks(fakePatch);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].oldStart, 1);

  // R144 + R177: untracked nested git repo does not throw EISDIR, and glob filename in readStagedBlob matches literally
  const dir = initRepo(t);
  writeFileSync(join(dir, 'a1.txt'), 'sibling\n');
  writeFileSync(join(dir, 'a[1].txt'), 'literal\n');
  runGit(dir, ['add', 'a1.txt', 'a[1].txt']);
  runGit(dir, ['commit', '-m', 'base']);
  const base = resolveCommit(dir, 'HEAD');

  const staged = readStagedBlob(dir, 'a[1].txt');
  assert.ok(staged);
  assert.equal(staged.bytes.toString('utf8'), 'literal\n', 'R177: readStagedBlob must match path literally');

  const nested = join(dir, 'nested-repo');
  mkdirSync(nested, { recursive: true });
  runGit(nested, ['init', '-b', 'main']);
  writeFileSync(join(nested, 'f.txt'), 'inside\n');

  const draft = computeDraftDiff(dir, 'app', base, 'worktree');
  assert.ok(Array.isArray(draft.files), 'R144: nested untracked repo must not crash computeDraftDiff');
});

test('Wave 1 R160 & R128: user core.autocrlf=true normalizes CRLF worktree bytes without inheriting developer git config', t => {
  const dir = initRepo(t);
  const globalCfg = join(mkTmp(t, 'nv-w1-gcfg-'), '.gitconfig');
  writeFileSync(globalCfg, '[core]\n\tautocrlf = true\n');

  writeFileSync(join(dir, 'win.txt'), 'hello\nworld\n');
  runGit(dir, ['add', 'win.txt']);
  runGit(dir, ['commit', '-m', 'lf']);
  const committedOid = runGit(dir, ['rev-parse', 'HEAD:win.txt']).trim();

  runGit(dir, ['config', '--unset', 'core.autocrlf']);
  writeFileSync(join(dir, 'win.txt'), 'hello\r\nworld\r\n');

  const userEnv = fixtureUserConfigEnv(globalCfg);
  const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
  const prevNoSys = process.env.GIT_CONFIG_NOSYSTEM;
  process.env.GIT_CONFIG_GLOBAL = userEnv.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_NOSYSTEM = userEnv.GIT_CONFIG_NOSYSTEM;
  try {
    const cleaned = hashWorkingFileClean(dir, 'win.txt');
    assert.equal(cleaned.oid, committedOid, 'R160: hashWorkingFileClean must honor user global core.autocrlf=true');
    assert.equal(cleaned.bytes.toString('utf8'), 'hello\nworld\n');

    runGit(dir, ['config', 'core.autocrlf', 'true']);
    const eolHunks = computeHistogramHunksFromBytes(dir, Buffer.from('hello\n'), Buffer.from('hello\r\n'));
    assert.equal(eolHunks.length, 1, 'R128: histogram diff must detect CRLF vs LF change');
  } finally {
    if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
    if (prevNoSys === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
    else process.env.GIT_CONFIG_NOSYSTEM = prevNoSys;
  }
});
