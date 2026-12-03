import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeAnchor, gitBlobOid, loadV1, splitGitTextLines } from '../packages/core/dist/index.js';
import {
  inspectRepoExternalDrivers,
  resolveLocalPlan,
  resolveTextSideInTarget,
  safeRemoveTempDir,
} from '../packages/git/dist/index.js';

function cleanGitEnv() {
  const env = { ...process.env };
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
  env.GIT_AUTHOR_NAME = 'Test';
  env.GIT_AUTHOR_EMAIL = 'test@example.com';
  env.GIT_COMMITTER_NAME = 'Test';
  env.GIT_COMMITTER_EMAIL = 'test@example.com';
  return env;
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: cleanGitEnv() }).trim();
}

test('Stage 7 N148: O(n) uniqueItems validates 5,000 object step.refs fast and rejects duplicates', () => {
  const refs = {};
  const foreignTargets = [];
  for (let i = 0; i < 5000; i++) {
    foreignTargets.push({ repo: 'web', guide: 'other', ref: `r-${i}` });
  }
  const docObj = {
    schemaVersion: 1,
    id: 'perf-unique-items',
    changeId: 'perf-unique-items',
    repo: 'app',
    title: 'Perf uniqueItems check',
    purpose: 'Validates many object refs quickly.',
    comparison: { base: 'a'.repeat(40) },
    entry: 's1',
    steps: [
      {
        id: 's1',
        title: 'Many foreign refs',
        body: 'All distinct foreign refs.',
        refs: foreignTargets,
      },
    ],
    flows: [{ id: 'f1', title: 'Main', steps: ['s1'] }],
  };
  const yaml = JSON.stringify(docObj);
  const t0 = Date.now();
  const loaded = loadV1('guide', yaml);
  const elapsed = Date.now() - t0;
  assert.equal(loaded.id, 'perf-unique-items');
  assert.ok(elapsed < 4000, `Expected O(n) validation under 4s, took ${elapsed}ms`);

  // Verify duplicate object ref is still rejected!
  docObj.steps[0].refs.push({ repo: 'web', guide: 'other', ref: 'r-42' });
  assert.throws(
    () => loadV1('guide', JSON.stringify(docObj)),
    /duplicate|uniqueItems/i,
    'Duplicate object item in step.refs must fail schema validation',
  );
});

test('Stage 7 N162/N165/N160: relocate work budgets bound periodic files and rename-with-edits requires context', t => {
  const dir = mkdtempSync(join(tmpdir(), 'nv-stage7-reloc-'));
  t.after(() => safeRemoveTempDir(dir));
  git(dir, ['init', '-b', 'main']);

  // N162: Missing original blob on a large periodic file must hit budget rapidly instead of stalling
  const periodicLines = Array.from({ length: 40_000 }, () => 'const x = 1;\n');
  const periodicBuf = Buffer.from(periodicLines.join(''), 'utf8');
  const periodicOid = gitBlobOid(periodicBuf);
  const fakeMissingBlob = 'a'.repeat(40);
  const anchor = computeAnchor(periodicLines, 2, 20_001);

  const t3b = Date.now();
  const r3b = resolveTextSideInTarget(
    dir,
    { path: 'src/periodic.ts', blob: fakeMissingBlob, lines: [2, 20_001], anchor },
    'src/periodic.ts',
    periodicOid,
    periodicBuf,
  );
  const elapsed3b = Date.now() - t3b;
  assert.equal(r3b.status, 'unavailable');
  assert.match(r3b.reason ?? '', /budget/i);
  assert.ok(elapsed3b < 3000, `Expected Rule 3b budget to abort in <3s, took ${elapsed3b}ms`);

  // N165: Rule 2 exact scan on repetitive file with modified target must also respect budget rapidly
  writeFileSync(join(dir, 'periodic.ts'), periodicBuf);
  git(dir, ['add', 'periodic.ts']);
  git(dir, ['commit', '-m', 'add periodic']);
  const origPeriodicOid = git(dir, ['rev-parse', 'HEAD:periodic.ts']);
  const editedPeriodic = [...periodicLines];
  editedPeriodic[10_000] = 'const changed = 2;\n';
  const editedBuf = Buffer.from(editedPeriodic.join(''), 'utf8');
  const editedOid = gitBlobOid(editedBuf);

  const t2 = Date.now();
  const r2 = resolveTextSideInTarget(
    dir,
    { path: 'periodic.ts', blob: origPeriodicOid, lines: [2, 20_001], anchor },
    'periodic.ts',
    editedOid,
    editedBuf,
  );
  const elapsed2 = Date.now() - t2;
  assert.ok(r2.status === 'ambiguous' || r2.status === 'stale');
  assert.ok(elapsed2 < 3000, `Expected Rule 2 budget to finish in <3s, took ${elapsed2}ms`);

  // N160: Rename with edits must NOT verify an identical line moved to different neighbors solely via origWasUnique
  const origA = [
    'function pay(amount: number) {\n',
    '  const a = 1;\n',
    '  validate(amount);\n',
    '  return charge(amount);\n',
    '}\n',
    'function other(amount: number) {\n',
    '  return amount;\n',
    '}\n',
  ].join('');
  writeFileSync(join(dir, 'a.ts'), origA);
  git(dir, ['add', 'a.ts']);
  git(dir, ['commit', '-m', 'add a.ts']);
  const origAOid = git(dir, ['rev-parse', 'HEAD:a.ts']);
  const origALines = splitGitTextLines(origA);
  const anchorA = computeAnchor(origALines, 3, 3);

  const renamedB = [
    'function pay(amount: number) {\n',
    '  const a = 1;\n',
    '  return charge(amount);\n',
    '}\n',
    'function other(amount: number) {\n',
    '  logStart();\n',
    '  validate(amount);\n',
    '  logEnd();\n',
    '  return amount;\n',
    '}\n',
  ].join('');
  const renamedBBuf = Buffer.from(renamedB, 'utf8');
  const renamedBOid = gitBlobOid(renamedBBuf);

  const rRename = resolveTextSideInTarget(
    dir,
    { path: 'a.ts', blob: origAOid, lines: [3, 3], anchor: anchorA },
    'b.ts',
    renamedBOid,
    renamedBBuf,
  );
  assert.equal(rRename.status, 'ambiguous', 'Rename with edits without matching neighbors must not auto-verify');
  assert.deepEqual(rRename.candidateRanges, [[7, 7]]);
});

test('Stage 7 N220 & N086/N237: driver inspection caches direct config and inline prereqs compute PR divergence', t => {
  const dir = mkdtempSync(join(tmpdir(), 'nv-stage7-setup-'));
  t.after(() => safeRemoveTempDir(dir));
  git(dir, ['init', '-b', 'main']);

  mkdirSync(join(dir, '.newview', 'setups'), { recursive: true });
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  writeFileSync(join(dir, 'scripts', 'db.mjs'), 'console.log("db v1");\n');
  writeFileSync(join(dir, 'scripts', 'api.mjs'), 'console.log("api v1");\n');
  writeFileSync(
    join(dir, '.newview', 'config.yaml'),
    [
      'schemaVersion: 1',
      'project:',
      '  id: stage7',
      '  repositories:',
      '    app: {}',
      'repository:',
      '  alias: app',
      '  guidesDir: .newview/reviews',
      '  commands:',
      '    start-db:',
      '      run: node scripts/db.mjs',
      '    start-api:',
      '      run: node scripts/api.mjs',
      '    check:',
      '      run: node -e "process.exit(0)"',
      '  services:',
      '    db:',
      '      startCommand: start-db',
      '    api:',
      '      startCommand: start-api',
      '      dependsOn: [db]',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(dir, '.newview', 'setups', 'stack.setup.yaml'),
    [
      'schemaVersion: 1',
      'id: stack',
      'title: Local Stack',
      'groups:',
      '  - id: data',
      '    repo: app',
      '    actions:',
      '      - id: db',
      '        service: db',
      '  - id: checks',
      '    repo: app',
      '    actions:',
      '      - id: run',
      '        command: check',
      '',
    ].join('\n'),
  );
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init setup']);

  // N220: inspectRepoExternalDrivers returns identical result across repeated calls & detects config edits
  const d1 = inspectRepoExternalDrivers(dir);
  const d2 = inspectRepoExternalDrivers(dir);
  assert.equal(d1.ok, true);
  assert.deepEqual(d1, d2);
  git(dir, ['config', 'filter.custom.clean', 'cat']);
  const d3 = inspectRepoExternalDrivers(dir);
  assert.equal(d3.ok, true);
  assert.equal(d3.hasExternalCleanFilter, true);
  assert.ok(d3.filterDrivers.includes('custom'));

  // N086/N237: Inline service depends on unselected recipe service whose script changed in PR
  const head = git(dir, ['rev-parse', 'HEAD']);
  const originGuide = {
    schemaVersion: 1,
    id: 'g1',
    changeId: 'g1',
    repo: 'app',
    title: 'Test setup',
    purpose: 'Test inline prereqs',
    comparison: { base: head },
    entry: 's1',
    steps: [{ id: 's1', title: 'S1', body: 'Body' }],
  };
  const plan = resolveLocalPlan({
    originRepo: 'app',
    originGuide,
    plan: {
      id: 'p1',
      scenario: 'Inline API depends on unselected recipe DB',
      expected: 'Starts DB then API',
      setup: { template: { repo: 'app', path: '.newview/setups/stack.setup.yaml' }, select: ['checks'] },
      actions: [{ repo: 'app', service: 'api' }],
    },
    repoCwds: { app: dir },
    reviewedCommits: { app: head },
    changedFilesByRepo: { app: new Set(['scripts/db.mjs']) },
    trustedWorkspaceRoots: [dir],
  });

  const dbPrereq = plan.allRecipeSteps['data:db'];
  assert.ok(dbPrereq, 'Expected unselected recipe prerequisite data:db');
  assert.equal(
    dbPrereq.definitionChangedInPr,
    true,
    'Unselected recipe prerequisite reached via inline service dependsOn must flag definitionChangedInPr',
  );
  assert.ok(dbPrereq.definitionChangedPaths.includes('scripts/db.mjs'));
});
