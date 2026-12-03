import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  buildMinimalConfigYaml,
  deriveDefaultRepoId,
  gitBlobOid,
  loadV1,
  pinPolicyLockInConfigYaml,
  validateCliResult,
  validateDocumentDiagnostics,
  validateGuideSemantics,
} from '../packages/core/dist/index.js';
import { resolveCommit, runCheck, safeRemoveTempDir } from '../packages/git/dist/index.js';
import { formatHumanResult, runCli } from '../packages/cli/dist/index.js';
import { initializeRepositoryWorkspace } from '../packages/engine/dist/index.js';
import { fixtureGitEnv } from './support/git-env.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const BASE_OID = '1'.repeat(40);
const BLOB_A = gitBlobOid(Buffer.from('export const a = 1;\n', 'utf8'));

function mkTmp(t, prefix = 'nv-p1-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => safeRemoveTempDir(dir));
  return dir;
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...fixtureGitEnv(),
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'author@example.test',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'author@example.test',
    },
  }).trim();
}

function initGitRepo(t, folderName = 'sample-repo') {
  const parent = mkTmp(t, 'nv-p1-parent-');
  const dir = join(parent, folderName);
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(dir, 'README.md'), '# Sample\n', 'utf8');
  git(dir, ['add', 'README.md']);
  git(dir, ['commit', '-m', 'init']);
  return { parent, dir };
}

test('Phase 1 bootstrap helpers: deriveDefaultRepoId, buildMinimalConfigYaml, and formatting-preserving pinPolicyLockInConfigYaml', () => {
  assert.equal(deriveDefaultRepoId('My Service (v2)!'), 'My-Service-v2');
  assert.equal(deriveDefaultRepoId('...___---'), 'app');
  assert.equal(deriveDefaultRepoId('web_frontend'), 'web_frontend');

  const yaml = buildMinimalConfigYaml({ projectId: 'acme', alias: 'api', guidesDir: '.newview/reviews' });
  const parsed = loadV1('config', yaml);
  assert.equal(parsed.project.id, 'acme');
  assert.deepEqual(parsed.project.repositories, { api: {} });
  assert.equal(parsed.repository.alias, 'api');
  assert.equal(parsed.repository.policyLock, undefined);

  // pinPolicyLockInConfigYaml preserves comments, key order, and CRLF line endings
  const commentedCfg = [
    '# Team repository configuration',
    'schemaVersion: 1',
    'project:',
    '  id: acme',
    '  repositories:',
    '    api: {}',
    'repository:',
    '  alias: api',
    '  guidesDir: .newview/reviews',
    '',
  ].join('\r\n');
  const pinned = pinPolicyLockInConfigYaml(commentedCfg, {
    lock: '.newview/locks/api-v1.yaml',
    blob: BASE_OID,
  });
  assert.ok(pinned.includes('\r\n'), 'CRLF line endings must be preserved');
  assert.ok(pinned.startsWith('# Team repository configuration\r\n'), 'Leading comment must be preserved');
  const reparsed = loadV1('config', pinned);
  assert.deepEqual(reparsed.repository.policyLock, {
    lock: '.newview/locks/api-v1.yaml',
    blob: BASE_OID,
  });
});

test('Phase 1 CLI `newview init`: minimal config without remote inference, --with-lock, --with-skills targets, and non-overwrite guard', t => {
  const { dir } = initGitRepo(t, 'Payments API');
  // Add a Git remote to verify CONFIGURATION.md:74 — init must NEVER infer remote/provider/webUrl!
  git(dir, ['remote', 'add', 'origin', 'https://github.com/acme/private-payments.git']);

  const res = runCli(['init', '--json'], dir);
  assert.equal(res.command, 'init');
  assert.equal(res.status, 'ok');
  assert.equal(res.exitCode, 0);
  assert.equal(validateCliResult(res), true);
  assert.equal(res.data.projectId, 'Payments-API');
  assert.equal(res.data.alias, 'Payments-API');
  assert.equal(res.data.lock, undefined);
  assert.ok(existsSync(join(dir, '.newview/config.yaml')));
  assert.ok(existsSync(join(dir, '.newview/reviews')));

  const cfg = loadV1('config', readFileSync(join(dir, '.newview/config.yaml')));
  assert.deepEqual(cfg.project.repositories, { 'Payments-API': {} });
  assert.equal(cfg.repository.policyLock, undefined);

  // Human output guides the adopter on covering .newview/config.yaml
  const human = formatHumanResult(res);
  assert.match(human, /\.newview\/config\.yaml/);
  assert.match(human, /--draft worktree/);

  // Re-running without --force refuses to overwrite
  const dup = runCli(['init'], dir);
  assert.equal(dup.status, 'failed');
  assert.equal(dup.exitCode, 1);
  assert.equal(dup.diagnostics[0].code, 'init.config-exists');
  assert.equal(validateCliResult(dup), true);

  // Re-running with --force --with-lock --lock-name pay-v1 --skills-target both creates lock, pins it, and installs both skill trees
  const forced = runCli(
    ['init', '--project', 'billing', '--alias', 'payments', '--lock-name', 'pay-v1', '--skills-target', 'both', '--force'],
    dir,
  );
  assert.equal(forced.status, 'ok');
  assert.equal(forced.exitCode, 0);
  assert.equal(validateCliResult(forced), true);
  assert.equal(forced.data.lock.path, '.newview/locks/pay-v1.yaml');
  assert.equal(forced.data.lock.pinned, true);
  assert.ok(existsSync(join(dir, '.newview/locks/pay-v1.yaml')));
  assert.ok(existsSync(join(dir, '.agents/skills/newview-author/SKILL.md')));
  assert.ok(existsSync(join(dir, '.agents/skills/newview-review/SKILL.md')));
  assert.ok(existsSync(join(dir, '.claude/skills/newview-author/SKILL.md')));
  assert.ok(existsSync(join(dir, '.claude/skills/newview-review/SKILL.md')));

  // Offline policy verify succeeds immediately against the initialized config + pinned lock
  const verified = runCli(['policy', 'verify'], dir);
  assert.equal(verified.status, 'ok');
  assert.equal(verified.data.state, 'verified');
});

test('Phase 1 CLI `policy lock --pin` pins atomically while preserving comments, and without --pin prints snippet', t => {
  const { dir } = initGitRepo(t, 'lock-pin-demo');
  mkdirSync(join(dir, '.newview'), { recursive: true });
  writeFileSync(
    join(dir, '.newview/config.yaml'),
    [
      '# Preserve this header comment',
      'schemaVersion: 1',
      'project:',
      '  id: acme',
      '  repositories:',
      '    api: {}',
      'repository:',
      '  alias: api',
      '  guidesDir: .newview/reviews',
      '',
    ].join('\n'),
    'utf8',
  );

  // Without --pin: writes lock and emits copy-pasteable snippet in human output
  const lockOnly = runCli(['policy', 'lock', '--out', '.newview/locks/api-v1.yaml'], dir);
  assert.equal(lockOnly.status, 'ok');
  assert.equal(validateCliResult(lockOnly), true);
  assert.equal(lockOnly.data.pinned, undefined);
  const humanSnippet = formatHumanResult(lockOnly);
  assert.match(humanSnippet, /policyLock:/);
  assert.match(humanSnippet, /\.newview\/locks\/api-v1\.yaml/);
  assert.equal(loadV1('config', readFileSync(join(dir, '.newview/config.yaml'))).repository.policyLock, undefined);

  // Retry with --pin on byte-identical lock: pins into config.yaml while keeping comments
  const pinnedRes = runCli(['policy', 'lock', '--out', '.newview/locks/api-v1.yaml', '--pin'], dir);
  assert.equal(pinnedRes.status, 'ok');
  assert.equal(pinnedRes.data.pinned, true);
  assert.equal(pinnedRes.data.configPath, '.newview/config.yaml');
  assert.equal(validateCliResult(pinnedRes), true);

  const cfgText = readFileSync(join(dir, '.newview/config.yaml'), 'utf8');
  assert.ok(cfgText.includes('# Preserve this header comment'));
  const cfg = loadV1('config', cfgText);
  assert.equal(cfg.repository.policyLock.lock, '.newview/locks/api-v1.yaml');
  assert.equal(cfg.repository.policyLock.blob, pinnedRes.data.blob);

  const verifyRes = runCli(['policy', 'verify'], dir);
  assert.equal(verifyRes.status, 'ok');
  assert.equal(verifyRes.data.state, 'verified');
});

test('Phase 1 VS Code initializeRepositoryWorkspace creates minimal & locked configs safely without remote inference', t => {
  const { dir } = initGitRepo(t, 'vscode-init-repo');
  git(dir, ['remote', 'add', 'origin', 'https://example.org/private/repo.git']);

  const res = initializeRepositoryWorkspace({
    cwd: dir,
    projectId: 'suite',
    alias: 'web',
    guidesDir: '.newview/reviews',
    withLock: true,
  });
  assert.equal(res.configPath, '.newview/config.yaml');
  assert.equal(res.lock?.path, '.newview/locks/web-v1.yaml');
  assert.equal(res.lock?.pinned, true);
  const cfg = loadV1('config', readFileSync(join(dir, '.newview/config.yaml')));
  assert.deepEqual(cfg.project.repositories, { web: {} });
  assert.throws(
    () =>
      initializeRepositoryWorkspace({
        cwd: dir,
        projectId: 'suite',
        alias: 'web',
      }),
    /already exists/i,
  );
});

test('Phase 1 diagnostics (G13): exact YAML profile locations, readable syntax errors, and oneOf/anyOf best-match collapsing', () => {
  // 1. Control character on line 4 reports exact line 4 + specific yaml.control-char code
  const ctrlYaml = 'schemaVersion: 1\nid: demo\nchangeId: demo\ntitle: Bad\x07Title\n';
  const rCtrl = validateDocumentDiagnostics('guide', ctrlYaml, 'g.newview.yaml');
  assert.equal(rCtrl.diagnostics.length, 1);
  assert.equal(rCtrl.diagnostics[0].code, 'yaml.control-char');
  assert.equal(rCtrl.diagnostics[0].line, 4);

  // 2. Duplicate schemaVersion reports exact line of second declaration
  const dupVer = 'schemaVersion: 1\nid: demo\nschemaVersion: 1\n';
  const rDupVer = validateDocumentDiagnostics('guide', dupVer, 'g.newview.yaml');
  assert.equal(rDupVer.diagnostics[0].code, 'schema.missing-edition');
  assert.equal(rDupVer.diagnostics[0].line, 3);

  // 3. Unsupported %TAG directive reports line 1 with yaml.directive-or-tag
  const tagDir = '%TAG !e! tag:example.com,2000:app/\n---\nschemaVersion: 1\n';
  const rTag = validateDocumentDiagnostics('guide', tagDir, 'g.newview.yaml');
  assert.equal(rTag.diagnostics[0].code, 'yaml.directive-or-tag');
  assert.equal(rTag.diagnostics[0].line, 1);

  // 4. Tab indentation syntax error reports specific yaml.parse-error message (not generic root-mapping text)
  const tabYaml = 'schemaVersion: 1\nsteps:\n\t- id: s1\n';
  const rTab = validateDocumentDiagnostics('guide', tabYaml, 'g.newview.yaml');
  assert.equal(rTab.diagnostics[0].code, 'yaml.parse-error');
  assert.equal(rTab.diagnostics[0].line, 3);
  assert.match(rTab.diagnostics[0].message, /tab/i);

  // 5. Cross-branch oneOf/anyOf collapse: 1-element `lines: [1]` emits 1 pinpoint error at the exact line (not 20-30!)
  const badLinesGuide = [
    'schemaVersion: 1',
    'id: demo',
    'changeId: demo',
    'repo: api',
    'title: Demo',
    'purpose: Check union collapsing.',
    `comparison: { base: "${BASE_OID}" }`,
    'entry: s1',
    'steps:',
    '  - id: s1',
    '    title: Step 1',
    '    refs: [r1]',
    'refs:',
    '  r1:',
    '    path: src/a.ts',
    '    symbol: null',
    '    before: null',
    '    after:',
    `      blob: "${BLOB_A}"`,
    '      lines: [1]',
    '',
  ].join('\n');
  const rLines = validateDocumentDiagnostics('guide', badLinesGuide, 'g.newview.yaml');
  assert.equal(rLines.document, undefined);
  assert.equal(rLines.diagnostics.length, 1, `Expected 1 collapsed error, got ${JSON.stringify(rLines.diagnostics)}`);
  assert.equal(rLines.diagnostics[0].code, 'guide.invalid');
  assert.equal(rLines.diagnostics[0].line, 20);
  assert.match(rLines.diagnostics[0].message, /\/refs\/r1\/after\/lines/);

  // 6. Discriminator-aware collapse: file ref missing `change` picks fileRef branch and names "change"
  const badFileRef = [
    'schemaVersion: 1',
    'id: demo',
    'changeId: demo',
    'repo: api',
    'title: Demo',
    'purpose: Check fileRef branch selection.',
    `comparison: { base: "${BASE_OID}" }`,
    'entry: s1',
    'steps:',
    '  - id: s1',
    '    title: Step 1',
    '    refs: [f1]',
    'refs:',
    '  f1:',
    '    kind: file',
    '    before: null',
    `    after: { path: bin.dat, mode: "100644", object: "${BLOB_A}" }`,
    '',
  ].join('\n');
  const rFile = validateDocumentDiagnostics('guide', badFileRef, 'g.newview.yaml');
  assert.equal(rFile.diagnostics.length, 1, `Expected 1 fileRef error, got ${JSON.stringify(rFile.diagnostics)}`);
  assert.match(rFile.diagnostics[0].message, /"change"/);
});

test('Phase 1 diagnostics (G14): multi-error semantic collection with AST line numbers, readable bounded cycles, and dotted codes', () => {
  // 1. Multiple independent semantic errors in one guide all surface in a single pass at exact YAML lines
  const multiErrGuide = [
    'schemaVersion: 1',
    'id: multi',
    'changeId: multi',
    'repo: api',
    'title: Multi semantic errors',
    'purpose: Test multi-error accumulation.',
    `comparison: { base: "${BASE_OID}" }`,
    'entry: s1',
    'refs:',
    '  r1:',
    '    path: src/a.ts',
    '    symbol: null',
    '    before: null',
    '    after:',
    `      blob: "${BLOB_A}"`,
    '      lines: [5, 2]',
    'steps:',
    '  - id: s1',
    '    title: First',
    '    refs: [missing-ref]',
    '    next: missing-step',
    '  - id: s2',
    '    title: Second',
    '    refs: [r1]',
    '    next: also-missing',
    '',
  ].join('\n');
  const rMulti = validateDocumentDiagnostics('guide', multiErrGuide, 'multi.newview.yaml');
  assert.equal(rMulti.document, undefined);
  assert.ok(rMulti.diagnostics.length >= 4, `Expected >= 4 accumulated errors, got ${rMulti.diagnostics.length}`);
  const reversedDiag = rMulti.diagnostics.find(d => /reversed inclusive range/i.test(d.message));
  const missingRefDiag = rMulti.diagnostics.find(d => /unknown local ref "missing-ref"/i.test(d.message));
  const missingNext1 = rMulti.diagnostics.find(d => /unknown local step "missing-step"/i.test(d.message));
  const missingNext2 = rMulti.diagnostics.find(d => /unknown local step "also-missing"/i.test(d.message));
  assert.ok(reversedDiag && reversedDiag.line === 16 && reversedDiag.code === 'semantic.invalid');
  assert.ok(missingRefDiag && missingRefDiag.line === 20 && missingRefDiag.code === 'semantic.invalid');
  assert.ok(missingNext1 && missingNext1.line === 21 && missingNext1.code === 'semantic.invalid');
  assert.ok(missingNext2 && missingNext2.line === 25 && missingNext2.code === 'semantic.invalid');

  // 2. Navigation cycle emits specific `navigation.cycle` code, exact line, and readable step labels (no JSON tuples)
  const cycleGuide = [
    'schemaVersion: 1',
    'id: cyc',
    'changeId: cyc',
    'repo: api',
    'title: Cycle',
    'purpose: Cycle test.',
    `comparison: { base: "${BASE_OID}" }`,
    'entry: a',
    'steps:',
    '  - id: a',
    '    title: Step A',
    '    next: b',
    '  - id: b',
    '    title: Step B',
    '    next: a',
    '',
  ].join('\n');
  const rCycle = validateDocumentDiagnostics('guide', cycleGuide, 'cyc.newview.yaml');
  const cycDiag = rCycle.diagnostics.find(d => d.code === 'navigation.cycle');
  assert.ok(cycDiag, `Expected navigation.cycle diagnostic, got ${JSON.stringify(rCycle.diagnostics)}`);
  assert.equal(cycDiag.line, 10);
  assert.ok(!cycDiag.message.includes('["'), `Cycle message must not contain raw JSON tuples: ${cycDiag.message}`);
  assert.match(cycDiag.message, /step "a" -> step "b" -> step "a"/);

  // 3. Large 2,500-step cycle is cleanly bounded in length (< 500 chars)
  const bigSteps = Array.from({ length: 2500 }, (_, i) => ({
    id: `s${i}`,
    title: `Step ${i}`,
    next: `s${(i + 1) % 2500}`,
  }));
  const bigGuideObj = {
    schemaVersion: 1,
    id: 'big-cyc',
    changeId: 'big-cyc',
    repo: 'api',
    title: 'Big cycle',
    purpose: 'Bounded cycle formatting test.',
    comparison: { base: BASE_OID },
    entry: 's0',
    steps: bigSteps,
  };
  assert.throws(
    () => validateGuideSemantics(bigGuideObj),
    err => {
      assert.equal(err.code, 'navigation.cycle');
      assert.ok(err.message.length < 500, `Cycle message too long (${err.message.length} chars)`);
      assert.match(err.message, /\+\d+ more/);
      return true;
    },
  );

  // 4. Exponential diamond maps INCONCLUSIVE_NAVIGATION_BUDGET -> schema-valid `navigation.budget-exceeded` in diagnostics
  const diamondLines = [
    'schemaVersion: 1',
    'id: diamond',
    'changeId: diamond',
    'repo: api',
    'title: Diamond',
    'purpose: Budget test.',
    `comparison: { base: "${BASE_OID}" }`,
    'entry: s1',
    'flows:',
    '  - { id: leafA, title: Leaf A, steps: [s1] }',
    '  - { id: leafB, title: Leaf B, steps: [s1] }',
  ];
  for (let i = 1; i <= 20; i++) {
    const prevA = i === 1 ? 'leafA' : `l${i - 1}a`;
    const prevB = i === 1 ? 'leafB' : `l${i - 1}b`;
    diamondLines.push(
      `  - { id: l${i}a, title: A${i}, sequence: [{ repo: api, guide: diamond, flow: ${prevA} }, { repo: api, guide: diamond, flow: ${prevB} }] }`,
    );
    diamondLines.push(
      `  - { id: l${i}b, title: B${i}, sequence: [{ repo: api, guide: diamond, flow: ${prevA} }, { repo: api, guide: diamond, flow: ${prevB} }] }`,
    );
  }
  diamondLines.push('steps:', '  - { id: s1, title: S1 }', '');
  const rDiamond = validateDocumentDiagnostics('guide', diamondLines.join('\n'), 'diamond.newview.yaml');
  assert.ok(rDiamond.diagnostics.some(d => d.code === 'navigation.budget-exceeded'));

  // 5. Multi-error config semantics reports all issues with specific config.* codes and exact YAML lines
  const badCfg = [
    'schemaVersion: 1',
    'project:',
    '  id: acme',
    '  repositories:',
    '    web: {}',
    'repository:',
    '  alias: api',
    '  signals:',
    '    bad-sig:',
    '      paths: ["src/**bad**/a.ts"]',
    '  services:',
    '    srv:',
    '      startCommand: missing-cmd',
    '',
  ].join('\n');
  const rCfg = validateDocumentDiagnostics('config', badCfg, '.newview/config.yaml');
  assert.ok(rCfg.diagnostics.some(d => d.code === 'config.missing-alias' && d.line === 7));
  assert.ok(rCfg.diagnostics.some(d => d.code === 'config.invalid-glob' && d.line === 10));
  assert.ok(rCfg.diagnostics.some(d => d.code === 'config.unknown-command' && d.line === 13));
});

test('Phase 1 environment & adoption hints: shallow clone, untracked local guide, and minimal-config.yaml verification', t => {
  // 1. Minimal published config example verifies with bootstrap verifier and offline policy inspect
  const verifyScript = spawnSync(
    process.execPath,
    [join(REPO_ROOT, 'scripts/verify-files.mjs'), 'config', join(REPO_ROOT, 'spec/v1/examples/minimal-config.yaml')],
    { encoding: 'utf8' },
  );
  assert.equal(verifyScript.status, 0, verifyScript.stderr);

  // 2. Local check with untracked guide suggests `--draft worktree`
  const { dir } = initGitRepo(t, 'draft-hint-repo');
  const base = resolveCommit(dir, 'HEAD');
  git(dir, ['checkout', '-b', 'feat/work']);
  writeFileSync(join(dir, 'src.ts'), 'export const x = 1;\n', 'utf8');
  git(dir, ['add', 'src.ts']);
  git(dir, ['commit', '-m', 'add src']);
  mkdirSync(join(dir, '.newview/reviews'), { recursive: true });
  writeFileSync(join(dir, '.newview/reviews/draft.newview.yaml'), 'schemaVersion: 1\n', 'utf8');

  const localMissing = runCheck({ cwd: dir, env: 'local', baseRef: base, headRef: 'HEAD' });
  const missingDiag = localMissing.diagnostics.find(d => d.code === 'guide.missing');
  assert.ok(missingDiag, 'Expected guide.missing warning');
  assert.match(missingDiag.message, /--draft worktree/);

  // 3. Shallow clone with disjoint history includes shallow / fetch-depth hint on git.no-merge-base
  const upstream = initGitRepo(t, 'upstream-shallow').dir;
  writeFileSync(join(upstream, 'a.txt'), 'v2\n', 'utf8');
  git(upstream, ['add', 'a.txt']);
  git(upstream, ['commit', '-m', 'second']);
  git(upstream, ['checkout', '--orphan', 'other']);
  git(upstream, ['rm', '-rf', '.']);
  writeFileSync(join(upstream, 'b.txt'), 'orphan\n', 'utf8');
  git(upstream, ['add', 'b.txt']);
  git(upstream, ['commit', '-m', 'orphan root']);
  const orphanSha = resolveCommit(upstream, 'HEAD');
  git(upstream, ['checkout', 'main']);

  const shallowParent = mkTmp(t, 'nv-p1-shallow-');
  const shallowDir = join(shallowParent, 'clone');
  git(shallowParent, ['clone', '--depth', '1', `file://${upstream.replace(/\\/g, '/')}`, shallowDir]);
  git(shallowDir, ['fetch', '--depth', '1', 'origin', orphanSha]);
  const shallowRes = runCheck({ cwd: shallowDir, env: 'ci', baseRef: 'HEAD', headRef: orphanSha });
  assert.equal(shallowRes.exitCode, 2);
  const noMb = shallowRes.diagnostics.find(d => d.code === 'git.no-merge-base');
  assert.ok(noMb);
  assert.match(noMb.message, /shallow clone|fetch-depth: 0/i);
});

test('Phase 1 CLI `newview init` rejects symlink escape on .newview directory', t => {
  const { parent, dir } = initGitRepo(t, 'symlink-escape');
  const outside = join(parent, 'outside');
  mkdirSync(outside, { recursive: true });
  try {
    symlinkSync(outside, join(dir, '.newview'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch {
    t.skip('Symlink/junction creation not permitted in this environment');
    return;
  }
  const res = runCli(['init'], dir);
  assert.equal(res.status, 'input-error');
  assert.equal(res.exitCode, 2);
  assert.equal(res.diagnostics[0].code, 'cli.path-outside-repo');
});

test('Phase 1 CLI `newview init --skills-only` installs and updates bundled skills without touching config.yaml or .gitattributes', t => {
  const EXPECTED_SKILL_REL_FILES = [
    'newview-author/SKILL.md',
    'newview-author/references/git-workflow.md',
    'newview-author/references/guide-format.md',
    'newview-author/scripts/anchor.mjs',
    'newview-review/SKILL.md',
    'newview-review/references/evidence.md',
  ];

  // 1. Uninitialized repository (neither .newview/config.yaml nor .gitattributes exists)
  const { dir: uninitDir } = initGitRepo(t, 'skills-only-uninit');
  const uninitRes = runCli(['init', '--skills-only', '--skills-target', 'both'], uninitDir);
  assert.equal(uninitRes.status, 'ok');
  assert.equal(uninitRes.exitCode, 0);
  assert.equal(validateCliResult(uninitRes), true);
  assert.equal(existsSync(join(uninitDir, '.newview/config.yaml')), false, '--skills-only must not create .newview/config.yaml');
  assert.equal(existsSync(join(uninitDir, '.gitattributes')), false, '--skills-only must not create .gitattributes');
  assert.equal(uninitRes.data.createdFiles.length, EXPECTED_SKILL_REL_FILES.length * 2);
  for (const rootPrefix of ['.agents/skills', '.claude/skills']) {
    for (const rel of EXPECTED_SKILL_REL_FILES) {
      assert.equal(existsSync(join(uninitDir, rootPrefix, rel)), true, `Missing ${rootPrefix}/${rel}`);
    }
  }

  // 2. Existing repository WITH custom .newview/config.yaml and .gitattributes
  const { dir: existingDir } = initGitRepo(t, 'skills-only-existing');
  mkdirSync(join(existingDir, '.newview'), { recursive: true });
  const customConfig = [
    '# Custom team config — must never be modified by --skills-only',
    'schemaVersion: 1',
    'project:',
    '  id: custom-proj',
    '  repositories:',
    '    custom-svc: {}',
    'repository:',
    '  alias: custom-svc',
    '  guidesDir: docs/reviews',
    '',
  ].join('\n');
  const customGitattrs = '*.bin binary\n# keep custom gitattributes untouched\n';
  writeFileSync(join(existingDir, '.newview/config.yaml'), customConfig, 'utf8');
  writeFileSync(join(existingDir, '.gitattributes'), customGitattrs, 'utf8');

  const installExisting = runCli(['init', '--skills-only'], existingDir);
  assert.equal(installExisting.status, 'ok');
  assert.equal(installExisting.exitCode, 0);
  assert.equal(validateCliResult(installExisting), true);
  assert.equal(installExisting.data.projectId, 'custom-proj');
  assert.equal(installExisting.data.alias, 'custom-svc');
  assert.equal(installExisting.data.guidesDir, 'docs/reviews');
  assert.equal(installExisting.data.createdFiles.length, EXPECTED_SKILL_REL_FILES.length);
  assert.equal(readFileSync(join(existingDir, '.newview/config.yaml'), 'utf8'), customConfig);
  assert.equal(readFileSync(join(existingDir, '.gitattributes'), 'utf8'), customGitattrs);

  // Customize one skill file; re-run without --force skips it, re-run with --force overwrites ONLY skill files
  const authorSkillFile = join(existingDir, '.agents/skills/newview-author/SKILL.md');
  const canonicalSkillContent = readFileSync(authorSkillFile, 'utf8');
  writeFileSync(authorSkillFile, '# Local edit\n', 'utf8');

  const skipRes = runCli(['init', '--skills-only'], existingDir);
  assert.equal(skipRes.status, 'ok');
  assert.equal(validateCliResult(skipRes), true);
  assert.ok(skipRes.data.skippedFiles.includes('.agents/skills/newview-author/SKILL.md'));
  assert.equal(readFileSync(authorSkillFile, 'utf8'), '# Local edit\n');

  const forceSkillsRes = runCli(['init', '--skills-only', '--force'], existingDir);
  assert.equal(forceSkillsRes.status, 'ok');
  assert.equal(validateCliResult(forceSkillsRes), true);
  assert.ok(forceSkillsRes.data.updatedFiles?.includes('.agents/skills/newview-author/SKILL.md'));
  assert.equal(readFileSync(authorSkillFile, 'utf8'), canonicalSkillContent);
  assert.equal(readFileSync(join(existingDir, '.newview/config.yaml'), 'utf8'), customConfig);
  assert.equal(readFileSync(join(existingDir, '.gitattributes'), 'utf8'), customGitattrs);
});
