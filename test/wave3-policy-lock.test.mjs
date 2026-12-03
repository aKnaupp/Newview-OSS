import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  digestLines,
  gitBlobOid,
  loadV1,
  materializeLock,
  stringifyCompactYaml,
  validateCliResult,
  verifyLockConsistency,
  verifyLockConsistencyDetailed,
} from '../packages/core/dist/index.js';
import { runCheck } from '../packages/git/dist/index.js';
import { runCli } from '../packages/cli/dist/index.js';
import { fixtureGitEnv } from './support/git-env.mjs';

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: fixtureGitEnv(),
  }).trim();
}

function initRepo(dir) {
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.name', 'Test User']);
  git(dir, ['config', 'user.email', 'test@example.com']);
}

function commitAll(dir, msg) {
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', msg]);
  return git(dir, ['rev-parse', 'HEAD']);
}

test('Stage 3 R046/N017/N136: pre-upgrade locks with coarse override origins or omitted anyOf allowDismissal pass CI with warning', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nv-s3-r046-'));
  try {
    initRepo(dir);
    mkdirSync(join(dir, '.newview', 'locks'), { recursive: true });
    mkdirSync(join(dir, '.newview', 'reviews'), { recursive: true });
    mkdirSync(join(dir, 'src'), { recursive: true });

    const cfgObj = {
      schemaVersion: 1,
      project: { id: 'acme', repositories: { api: {} } },
      repository: {
        alias: 'api',
        overrides: { 'coverage.pending': { ci: 'warning' } },
      },
    };
    const modern = materializeLock(cfgObj);
    // Simulate a pre-PR lock emitted by main: coarse `/effective/coverage: repository` instead of `/effective/coverage/severity/ci: repository`
    const legacyLock = structuredClone(modern.lock);
    delete legacyLock.origins['/effective/coverage/severity/ci'];
    legacyLock.origins['/effective/coverage'] = 'repository';
    const legacyYaml = stringifyCompactYaml(legacyLock);
    const legacyBlob = gitBlobOid(Buffer.from(legacyYaml, 'utf8'));

    writeFileSync(join(dir, '.newview', 'locks', 'v1.yaml'), legacyYaml, 'utf8');
    writeFileSync(
      join(dir, '.newview', 'config.yaml'),
      stringifyCompactYaml({
        ...cfgObj,
        repository: {
          ...cfgObj.repository,
          policyLock: { lock: '.newview/locks/v1.yaml', blob: legacyBlob },
        },
      }),
      'utf8',
    );
    writeFileSync(join(dir, 'src', 'app.ts'), 'export const v = 1;\n', 'utf8');
    const baseSha = commitAll(dir, 'init with legacy lock');

    // Ordinary PR touching src/app.ts (uncovered, but coverage.pending is ci: warning!)
    git(dir, ['checkout', '-b', 'feat']);
    writeFileSync(join(dir, 'src', 'app.ts'), 'export const v = 2;\n', 'utf8');
    const afterBlob = gitBlobOid(Buffer.from('export const v = 2;\n', 'utf8'));
    const beforeBlob = gitBlobOid(Buffer.from('export const v = 1;\n', 'utf8'));
    writeFileSync(
      join(dir, '.newview', 'reviews', 'feat.newview.yaml'),
      stringifyCompactYaml({
        schemaVersion: 1,
        id: 'feat',
        changeId: 'feat',
        repo: 'api',
        title: 'Bump v',
        purpose: 'Bump version constant.',
        comparison: { base: baseSha },
        entry: 's1',
        steps: [{ id: 's1', title: 'Update version', body: 'Bump constant to 2.', refs: ['r1'] }],
        refs: {
          r1: {
            path: 'src/app.ts',
            symbol: null,
            before: { blob: beforeBlob, lines: [1, 1], anchor: { algorithm: 'lines-v1', digest: digestLines(['export const v = 1;\n']) } },
            after: { blob: afterBlob, lines: [1, 1], anchor: { algorithm: 'lines-v1', digest: digestLines(['export const v = 2;\n']) } },
          },
        },
      }),
      'utf8',
    );
    const headSha = commitAll(dir, 'ordinary PR');

    const res = runCheck({ cwd: dir, env: 'ci', baseRef: baseSha, headRef: headSha, policyRef: baseSha });
    assert.equal(res.exitCode, 0, JSON.stringify(res.diagnostics, null, 2));
    assert.ok(
      res.diagnostics.some(d => d.code === 'policy.lock-legacy-origins' && d.severity === 'warning'),
      `expected policy.lock-legacy-origins warning, got ${JSON.stringify(res.diagnostics)}`,
    );
    assert.equal(
      res.diagnostics.some(d => d.code === 'policy.lock-inconsistent'),
      false,
    );

    // Also test a lock refresh PR (updating to v2 while target still pins legacy v1)
    git(dir, ['checkout', '-b', 'refresh-lock', baseSha]);
    writeFileSync(join(dir, '.newview', 'locks', 'v2.yaml'), modern.yaml, 'utf8');
    const newCfgYaml = stringifyCompactYaml({
      ...cfgObj,
      repository: {
        ...cfgObj.repository,
        policyLock: { lock: '.newview/locks/v2.yaml', blob: modern.blob },
      },
    });
    writeFileSync(join(dir, '.newview', 'config.yaml'), newCfgYaml, 'utf8');
    const oldCfgLines = readFileSync(join(dir, '.newview', 'config.yaml'), 'utf8');
    assert.ok(oldCfgLines.includes('v2.yaml'));
    const refreshHead = commitAll(dir, 'refresh lock to v2');

    // Run check on refresh PR: target legacy lock must NOT emit blocking policy.lock-inconsistent
    const refreshCheck = runCheck({ cwd: dir, env: 'ci', baseRef: baseSha, headRef: refreshHead, policyRef: baseSha });
    assert.equal(
      refreshCheck.diagnostics.some(d => d.code === 'policy.lock-inconsistent'),
      false,
      `refresh PR must not fail target lock check: ${JSON.stringify(refreshCheck.diagnostics)}`,
    );

    // Omitted allowDismissal origin on multi-clause anyOf signal introduced by team
    const teamTpl = loadV1(
      'template',
      [
        'schemaVersion: 1',
        'id: team-std',
        'version: "1"',
        'signals:',
        '  acl:',
        '    paths: ["src/acl/**"]',
        '    allowDismissal: true',
      ].join('\n'),
    );
    const tplSrc = { remote: 'https://example.org/tpl.git', revision: '2'.repeat(40), path: 'tpl.yaml' };
    const anyOfCfg = loadV1(
      'config',
      [
        'schemaVersion: 1',
        'project:',
        '  id: acme',
        '  repositories: { api: {} }',
        '  templates:',
        '    std:',
        '      remote: https://example.org/tpl.git',
        `      revision: "${'2'.repeat(40)}"`,
        '      path: tpl.yaml',
        'repository:',
        '  alias: api',
        '  defaultTemplate: std',
        '  signals:',
        '    acl: { paths: ["src/extra/**"] }',
      ].join('\n'),
    );
    const anyOfModern = materializeLock(anyOfCfg, { teamTemplate: teamTpl, source: tplSrc });
    assert.equal(anyOfModern.lock.origins['/repository/signals/acl/allowDismissal'], 'team');
    const anyOfLegacy = structuredClone(anyOfModern.lock);
    delete anyOfLegacy.origins['/repository/signals/acl/allowDismissal'];
    const anyOfRes = verifyLockConsistencyDetailed(anyOfCfg, anyOfLegacy, { sourceTemplate: teamTpl });
    assert.deepEqual(anyOfRes.errors, []);
    assert.ok(anyOfRes.warnings.some(w => w.code === 'policy.lock-legacy-origins'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Stage 3 R047 & R048: full repo snapshot staleness, effective project guideNaming, and strictSourceBinding', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nv-s3-r047-r048-'));
  try {
    initRepo(dir);
    mkdirSync(join(dir, '.newview', 'locks'), { recursive: true });

    // R047: effective guideNaming inherited from project.settings is materialized and accepted (never falsely rejected as stale)
    const cfgWithProjNaming = loadV1(
      'config',
      [
        'schemaVersion: 1',
        'project:',
        '  id: acme',
        '  repositories: { api: {} }',
        '  settings:',
        '    guideNaming:',
        '      mode: enforce',
        '      pattern: "^NV-[0-9]+$"',
        'repository:',
        '  alias: api',
        '  commands:',
        '    unit: { run: "npm test" }',
        '  services:',
        '    db: { startCommand: unit }',
        '  tests:',
        '    smoke: { path: test/smoke.mjs }',
        '  fixtures:',
        '    seed: { path: test/seed.json }',
      ].join('\n'),
    );
    const mat = materializeLock(cfgWithProjNaming);
    assert.deepEqual(mat.lock.repository.guideNaming, { mode: 'enforce', pattern: '^NV-[0-9]+$' });
    assert.equal(mat.lock.origins['/repository/guideNaming'], 'project');
    assert.deepEqual(verifyLockConsistency(cfgWithProjNaming, mat.lock), []);

    // Mutating project.settings.guideNaming, commands, services, tests, or fixtures MUST trigger policy.lock-stale
    for (const [label, mutate] of [
      ['project.settings.guideNaming', c => { c.project.settings.guideNaming.pattern = '^JIRA-[0-9]+$'; }],
      ['commands', c => { c.repository.commands.unit.run = 'npm run test:ci'; }],
      ['services', c => { c.repository.services.web = { startCommand: 'unit' }; }],
      ['tests', c => { c.repository.tests.e2e = { path: 'test/e2e.mjs' }; }],
      ['fixtures', c => { c.repository.fixtures.extra = { path: 'test/extra.json' }; }],
    ]) {
      const mutated = structuredClone(cfgWithProjNaming);
      mutate(mutated);
      const res = verifyLockConsistencyDetailed(mutated, mat.lock);
      assert.ok(
        res.errors.some(e => e.code === 'policy.lock-stale'),
        `expected policy.lock-stale when mutating ${label}, got ${JSON.stringify(res)}`,
      );
    }

    // R048 (1): inline catalog WITHOUT defaultTemplate rejects forged Git lock.source + lax teamTemplate
    const inlineNoTplCfg = loadV1(
      'config',
      [
        'schemaVersion: 1',
        'project:',
        '  id: acme',
        '  repositories: { api: {} }',
        'repository:',
        '  alias: api',
      ].join('\n'),
    );
    const laxTpl = loadV1(
      'template',
      [
        'schemaVersion: 1',
        'id: lax',
        'version: "1"',
        'coverage:',
        '  severity: { local: off, ci: off }',
      ].join('\n'),
    );
    const forgedLock = materializeLock(inlineNoTplCfg, {
      teamTemplate: laxTpl,
      source: { remote: 'https://evil.example/tpl.git', revision: '3'.repeat(40), path: 'lax.yaml' },
    });
    assert.ok(
      verifyLockConsistency(inlineNoTplCfg, forgedLock.lock).some(e => /builtin v1/i.test(e)),
      'verifyLockConsistency must reject forged Git lock.source when defaultTemplate is unset',
    );

    // Verify CLI `policy verify` rejects it AND returns snapshot with explicit `failed` state (04-decisiones.md:262)
    writeFileSync(join(dir, '.newview', 'locks', 'forged.yaml'), forgedLock.yaml, 'utf8');
    writeFileSync(
      join(dir, '.newview', 'config.yaml'),
      stringifyCompactYaml({
        ...inlineNoTplCfg,
        repository: {
          ...inlineNoTplCfg.repository,
          policyLock: { lock: '.newview/locks/forged.yaml', blob: forgedLock.blob },
        },
      }),
      'utf8',
    );
    commitAll(dir, 'commit forged lock');
    const cliVerify = runCli(['policy', 'verify', '--json'], dir);
    assert.equal(cliVerify.exitCode, 1);
    assert.equal(cliVerify.status, 'failed');
    assert.equal(cliVerify.data?.state, 'failed');
    assert.ok(cliVerify.data?.snapshot);
    assert.equal(validateCliResult(cliVerify), true);

    // R048 (2): CLI `policy verify` with inline catalog & offline template detects mismatched revision AND reports partial when matching
    const revB = 'b'.repeat(40);
    const revC = 'c'.repeat(40);
    const tplCfg = loadV1(
      'config',
      [
        'schemaVersion: 1',
        'project:',
        '  id: acme',
        '  repositories: { api: {}, std: {} }',
        '  templates:',
        '    api-review:',
        '      repo: std',
        `      revision: "${revB}"`,
        '      path: tpl.yaml',
        'repository:',
        '  alias: api',
        '  defaultTemplate: api-review',
      ].join('\n'),
    );
    const wrongRevLock = materializeLock(tplCfg, {
      teamTemplate: laxTpl,
      source: { repo: 'std', revision: revC, path: 'tpl.yaml' },
    });
    writeFileSync(join(dir, '.newview', 'locks', 'wrong-rev.yaml'), wrongRevLock.yaml, 'utf8');
    writeFileSync(
      join(dir, '.newview', 'config.yaml'),
      stringifyCompactYaml({
        ...tplCfg,
        repository: {
          ...tplCfg.repository,
          policyLock: { lock: '.newview/locks/wrong-rev.yaml', blob: wrongRevLock.blob },
        },
      }),
      'utf8',
    );
    const cliWrongRev = runCli(['policy', 'verify', '--json'], dir);
    assert.equal(cliWrongRev.exitCode, 1, `mismatched revision must fail even offline: ${JSON.stringify(cliWrongRev)}`);
    assert.ok(cliWrongRev.diagnostics.some(d => d.code === 'policy.lock-inconsistent'));

    const rightRevLock = materializeLock(tplCfg, {
      teamTemplate: laxTpl,
      source: { repo: 'std', revision: revB, path: 'tpl.yaml' },
    });
    writeFileSync(join(dir, '.newview', 'locks', 'right-rev.yaml'), rightRevLock.yaml, 'utf8');
    writeFileSync(
      join(dir, '.newview', 'config.yaml'),
      stringifyCompactYaml({
        ...tplCfg,
        repository: {
          ...tplCfg.repository,
          policyLock: { lock: '.newview/locks/right-rev.yaml', blob: rightRevLock.blob },
        },
      }),
      'utf8',
    );
    const cliOfflineMatch = runCli(['policy', 'verify', '--json'], dir);
    assert.equal(cliOfflineMatch.exitCode, 0, JSON.stringify(cliOfflineMatch));
    assert.equal(cliOfflineMatch.status, 'partial');
    assert.equal(cliOfflineMatch.data?.state, 'partial');
    assert.ok(cliOfflineMatch.diagnostics.some(d => d.code === 'policy.source-unverified' && d.severity === 'warning'));
    assert.equal(validateCliResult(cliOfflineMatch), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Stage 3 R102/N023/N137/N177: imported project.from with project.settings works offline in CI and enforces committed settings', () => {
  const root = mkdtempSync(join(tmpdir(), 'nv-s3-r102-'));
  const catDir = join(root, 'catalog');
  const workerDir = join(root, 'worker');
  try {
    mkdirSync(catDir, { recursive: true });
    mkdirSync(workerDir, { recursive: true });
    initRepo(catDir);
    initRepo(workerDir);

    // 1. Create external catalog repo with project.settings (guideNaming, signals, overrides)
    mkdirSync(join(catDir, 'templates'), { recursive: true });
    writeFileSync(
      join(catDir, 'templates', 'std.yaml'),
      [
        'schemaVersion: 1',
        'id: acme-std',
        'version: "1.0"',
        'coverage:',
        '  severity: { local: warning, ci: error }',
        '  allowRepositoryOverride: true',
        'rules:',
        '  - id: require-acl-section',
        '    when: { signal: acl-change }',
        '    require: { section: security }',
        '    severity: { local: warning, ci: error }',
        '    allowRepositoryOverride: true',
      ].join('\n') + '\n',
      'utf8',
    );
    const tplSha = commitAll(catDir, 'add team template');
    writeFileSync(
      join(catDir, 'catalog.yaml'),
      [
        'schemaVersion: 1',
        'project:',
        '  id: acme',
        '  repositories:',
        '    catalog: {}',
        '    worker: {}',
        '  templates:',
        '    std:',
        '      repo: catalog',
        `      revision: "${tplSha}"`,
        '      path: templates/std.yaml',
        '  settings:',
        '    guideNaming:',
        '      mode: enforce',
        '      pattern: "^WRK-[0-9]+$"',
        '    signals:',
        '      acl-change:',
        '        paths: ["src/acl/**"]',
        '    overrides:',
        '      coverage.pending: { ci: warning }',
        'repository:',
        '  alias: catalog',
      ].join('\n') + '\n',
      'utf8',
    );
    const catSha = commitAll(catDir, 'add catalog');

    // 2. Configure worker repo with `project.from` and materialize lock WITH clones.yaml
    mkdirSync(join(workerDir, '.newview', 'locks'), { recursive: true });
    mkdirSync(join(workerDir, '.newview', 'reviews'), { recursive: true });
    mkdirSync(join(workerDir, 'src', 'acl'), { recursive: true });
    const clonesFile = join(root, 'clones.yaml');
    writeFileSync(
      clonesFile,
      stringifyCompactYaml({
        schemaVersion: 1,
        clones: { catalog: catDir, worker: workerDir },
      }),
      'utf8',
    );
    const workerCfgBase = {
      schemaVersion: 1,
      project: {
        from: { repo: 'catalog', revision: catSha, path: 'catalog.yaml' },
      },
      repository: {
        alias: 'worker',
        defaultTemplate: 'std',
        policyLock: { lock: '.newview/locks/v1.yaml', blob: '0'.repeat(40) },
      },
    };
    writeFileSync(join(workerDir, '.newview', 'config.yaml'), stringifyCompactYaml(workerCfgBase), 'utf8');
    writeFileSync(join(workerDir, 'src', 'acl', 'guard.ts'), 'export const allow = true;\n', 'utf8');
    commitAll(workerDir, 'initial worker without lock');

    const lockCmd = runCli(['policy', 'lock', '--out', '.newview/locks/v1.yaml', '--clones', clonesFile, '--json'], workerDir);
    assert.equal(lockCmd.exitCode, 0, JSON.stringify(lockCmd));
    const lockBlob = lockCmd.data.blob;

    writeFileSync(
      join(workerDir, '.newview', 'config.yaml'),
      stringifyCompactYaml({
        ...workerCfgBase,
        repository: {
          ...workerCfgBase.repository,
          policyLock: { lock: '.newview/locks/v1.yaml', blob: lockBlob },
        },
      }),
      'utf8',
    );
    const baseSha = commitAll(workerDir, 'pin v1 lock');

    // 3. Offline `policy verify` (NO --clones!) must return partial (exit 0), ZERO lock-inconsistent errors!
    const verifyOffline = runCli(['policy', 'verify', '--json'], workerDir);
    assert.equal(verifyOffline.exitCode, 0, JSON.stringify(verifyOffline, null, 2));
    assert.equal(verifyOffline.status, 'partial');
    assert.equal(verifyOffline.data?.state, 'partial');
    assert.ok(verifyOffline.diagnostics.some(d => d.code === 'policy.catalog-unverified' && d.severity === 'warning'));
    assert.equal(verifyOffline.diagnostics.some(d => d.code === 'policy.lock-inconsistent'), false);
    assert.equal(validateCliResult(verifyOffline), true);

    // 4. Create PR touching src/acl/guard.ts with a bad guide filename (violates project guideNaming) and missing security section (violates project signal acl-change)
    git(workerDir, ['checkout', '-b', 'feat']);
    writeFileSync(join(workerDir, 'src', 'acl', 'guard.ts'), 'export const allow = false;\n', 'utf8');
    const beforeBlob = gitBlobOid(Buffer.from('export const allow = true;\n', 'utf8'));
    const afterBlob = gitBlobOid(Buffer.from('export const allow = false;\n', 'utf8'));
    writeFileSync(
      join(workerDir, '.newview', 'reviews', 'bad-name.newview.yaml'),
      stringifyCompactYaml({
        schemaVersion: 1,
        id: 'bad-name',
        changeId: 'bad-name',
        repo: 'worker',
        title: 'Flip allow',
        purpose: 'Flip default allow flag.',
        comparison: { base: baseSha },
        entry: 's1',
        steps: [{ id: 's1', title: 'Update flag', body: 'Change allow to false.', refs: ['r1'] }],
        refs: {
          r1: {
            path: 'src/acl/guard.ts',
            symbol: null,
            before: { blob: beforeBlob, lines: [1, 1], anchor: { algorithm: 'lines-v1', digest: digestLines(['export const allow = true;\n']) } },
            after: { blob: afterBlob, lines: [1, 1], anchor: { algorithm: 'lines-v1', digest: digestLines(['export const allow = false;\n']) } },
          },
        },
      }),
      'utf8',
    );
    const headSha = commitAll(workerDir, 'feat PR');

    // Offline CI check (NO --clones): MUST NOT emit policy.lock-inconsistent, AND MUST enforce guideNaming + acl-change from the lock!
    const checkOffline = runCli(
      ['check', '--env', 'ci', '--base', baseSha, '--head', headSha, '--policy-ref', baseSha, '--json'],
      workerDir,
    );
    assert.equal(
      checkOffline.diagnostics.some(d => d.code === 'policy.lock-inconsistent'),
      false,
      `offline check must not fail lock consistency: ${JSON.stringify(checkOffline.diagnostics)}`,
    );
    assert.ok(
      checkOffline.diagnostics.some(d => d.code === 'policy.catalog-unverified' && d.severity === 'warning'),
      'offline check must warn that external catalog was unverified',
    );
    assert.ok(
      checkOffline.diagnostics.some(d => d.code === 'policy.guide-naming' && d.severity === 'error'),
      `offline check must enforce project.settings.guideNaming from lock: ${JSON.stringify(checkOffline.diagnostics)}`,
    );
    assert.ok(
      checkOffline.diagnostics.some(d => d.rule === 'require-acl-section' && d.severity === 'error'),
      `offline check must enforce project.settings.signals (acl-change) from lock: ${JSON.stringify(checkOffline.diagnostics)}`,
    );

    // 5. Now fix filename to WRK-42 and add section: security, leaving an extra uncovered file to verify `coverage.pending: { ci: warning }` override ALSO works offline!
    git(workerDir, ['rm', '.newview/reviews/bad-name.newview.yaml']);
    mkdirSync(join(workerDir, '.newview', 'reviews'), { recursive: true });
    writeFileSync(join(workerDir, 'src', 'extra.ts'), 'export const extra = 1;\n', 'utf8');
    writeFileSync(
      join(workerDir, '.newview', 'reviews', 'WRK-42.newview.yaml'),
      stringifyCompactYaml({
        schemaVersion: 1,
        id: 'wrk-42',
        changeId: 'wrk-42',
        repo: 'worker',
        title: 'Flip allow',
        purpose: 'Flip default allow flag.',
        comparison: { base: baseSha },
        entry: 's1',
        steps: [{ id: 's1', title: 'Update flag', section: 'security', body: 'Change allow to false.', refs: ['r1'] }],
        refs: {
          r1: {
            path: 'src/acl/guard.ts',
            symbol: null,
            before: { blob: beforeBlob, lines: [1, 1], anchor: { algorithm: 'lines-v1', digest: digestLines(['export const allow = true;\n']) } },
            after: { blob: afterBlob, lines: [1, 1], anchor: { algorithm: 'lines-v1', digest: digestLines(['export const allow = false;\n']) } },
          },
        },
      }),
      'utf8',
    );
    const headSha2 = commitAll(workerDir, 'fix guide name and section');
    const checkOfflinePass = runCli(
      ['check', '--env', 'ci', '--base', baseSha, '--head', headSha2, '--policy-ref', baseSha, '--json'],
      workerDir,
    );
    assert.equal(checkOfflinePass.exitCode, 0, JSON.stringify(checkOfflinePass.diagnostics, null, 2));
    assert.ok(
      checkOfflinePass.diagnostics.some(d => d.code === 'coverage.pending' && d.severity === 'warning'),
      `project override coverage.pending=warning must be enforced offline: ${JSON.stringify(checkOfflinePass.diagnostics)}`,
    );
    assert.equal(validateCliResult(checkOfflinePass), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
