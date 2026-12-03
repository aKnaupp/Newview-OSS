import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { materializeLock, stringifyCompactYaml, validateCliResult } from '@newview/core';
import { fixtureGitEnv } from '../../../test/support/git-env.mjs';

const CLI_BIN = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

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

function runCliJson(cwd, args) {
  const res = spawnSync(process.execPath, [CLI_BIN, ...args, '--json'], {
    cwd,
    encoding: 'utf8',
  });
  const parsed = JSON.parse(res.stdout);
  assert.equal(
    validateCliResult(parsed),
    true,
    `CLI JSON output for [${args.join(' ')}] failed urn:newview:protocol:v1:result schema: ${res.stdout}`,
  );
  assert.equal(res.status, parsed.exitCode);
  return parsed;
}

function setupSampleRepo(t) {
  const dir = mkdtempSync(join(tmpdir(), 'newview-cli-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'core.autocrlf', 'false']);

  const config = {
    schemaVersion: 1,
    project: { id: 'demo', repositories: { api: {} } },
    repository: { alias: 'api', guidesDir: '.newview/reviews' },
  };
  const mat = materializeLock(config);
  config.repository.policyLock = { lock: '.newview/locks/v1.yaml', blob: mat.blob };

  mkdirSync(join(dir, '.newview/locks'), { recursive: true });
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, '.newview/locks/v1.yaml'), mat.yaml);
  writeFileSync(join(dir, '.newview/config.yaml'), stringifyCompactYaml(config));
  writeFileSync(join(dir, 'src/retry.ts'), 'export const MAX_RETRIES = 3;\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'initial']);
  const base = git(dir, ['rev-parse', 'HEAD']);

  git(dir, ['checkout', '-b', 'feat/retries']);
  writeFileSync(join(dir, 'src/retry.ts'), 'export const MAX_RETRIES = 5;\n');
  git(dir, ['add', 'src/retry.ts']);
  git(dir, ['commit', '-m', 'bump retries']);

  return { dir, base };
}

test('unknown and missing commands conform to protocol v1 input-error with command: null', t => {
  const { dir } = setupSampleRepo(t);
  const missing = runCliJson(dir, []);
  assert.equal(missing.command, null);
  assert.equal(missing.status, 'input-error');
  assert.equal(missing.exitCode, 2);
  assert.equal('data' in missing, false);

  const unknown = runCliJson(dir, ['not-a-command']);
  assert.equal(unknown.command, null);
  assert.equal(unknown.status, 'input-error');
  assert.equal(unknown.exitCode, 2);
});

test('end-to-end CLI workflow: diff, select, policy, check, outline, step, context, index', t => {
  const { dir, base } = setupSampleRepo(t);

  // 1. diff
  const diffRes = runCliJson(dir, ['diff', '--base', base, '--head', 'HEAD']);
  assert.equal(diffRes.status, 'ok');
  assert.equal(diffRes.data.files.length, 1);
  assert.equal(diffRes.data.files[0].after.path, 'src/retry.ts');

  // 2. select (before & after + invalid range)
  const selBefore = runCliJson(dir, [
    'select',
    '--base',
    base,
    '--head',
    'HEAD',
    '--path',
    'src/retry.ts',
    '--side',
    'before',
    '--lines',
    '1:1',
    '--file-scope',
  ]);
  const selAfter = runCliJson(dir, [
    'select',
    '--base',
    base,
    '--head',
    'HEAD',
    '--path',
    'src/retry.ts',
    '--side',
    'after',
    '--lines',
    '1:1',
    '--file-scope',
  ]);
  assert.equal(selAfter.status, 'ok');
  assert.equal(selAfter.data.selection.symbol, null);

  const badSelect = runCliJson(dir, [
    'select',
    '--base',
    base,
    '--head',
    'HEAD',
    '--path',
    'src/retry.ts',
    '--side',
    'after',
    '--lines',
    '1:99',
  ]);
  assert.equal(badSelect.status, 'input-error');
  assert.equal(badSelect.exitCode, 2);

  // Author guide
  const guide = {
    schemaVersion: 1,
    id: 'bump-retries',
    changeId: 'bump-retries',
    repo: 'api',
    title: 'Raise retry cap to 5',
    purpose: 'Give transient export jobs more headroom.',
    comparison: { base },
    tags: ['retries'],
    entry: 'bump',
    refs: {
      cap: {
        path: 'src/retry.ts',
        symbol: null,
        before: {
          blob: selBefore.data.selection.blob,
          lines: selBefore.data.selection.lines,
          anchor: selBefore.data.selection.anchor,
        },
        after: {
          blob: selAfter.data.selection.blob,
          lines: selAfter.data.selection.lines,
          anchor: selAfter.data.selection.anchor,
        },
      },
    },
    steps: [{ id: 'bump', title: 'Update retry constant', body: 'Raises cap from 3 to 5.', refs: ['cap'] }],
  };
  const guideRel = '.newview/reviews/bump-retries.newview.yaml';
  mkdirSync(dirname(join(dir, guideRel)), { recursive: true });
  writeFileSync(join(dir, guideRel), stringifyCompactYaml(guide));

  // Draft check before committing guide
  const draftCheck = runCliJson(dir, ['check', guideRel, '--base', base, '--draft', 'worktree']);
  assert.equal(draftCheck.status, 'ok');
  assert.equal(draftCheck.data.owners[0].coverage.linked, 1);

  // CI mode rejects --draft
  const ciDraft = runCliJson(dir, ['check', guideRel, '--env', 'ci', '--base', base, '--draft', 'worktree']);
  assert.equal(ciDraft.status, 'input-error');
  assert.equal(ciDraft.exitCode, 2);

  git(dir, ['add', guideRel]);
  git(dir, ['commit', '--amend', '--no-edit']);

  // 3. check --env ci
  const ciCheck = runCliJson(dir, [
    'check',
    '--env',
    'ci',
    '--base',
    base,
    '--head',
    'HEAD',
    '--policy-ref',
    base,
    '--offline',
  ]);
  assert.equal(ciCheck.status, 'ok');
  assert.equal(ciCheck.data.owners[0].coverage.eligible, 1);
  assert.equal(ciCheck.data.owners[0].coverage.linked, 1);

  // 4. outline, step, context
  const outline = runCliJson(dir, ['outline', guideRel, '--head', 'HEAD']);
  assert.equal(outline.status, 'ok');
  assert.equal(outline.data.steps.length, 1);

  const stepRes = runCliJson(dir, ['step', guideRel, '--step', 'bump', '--head', 'HEAD', '--base', base]);
  assert.equal(stepRes.status, 'ok');
  assert.equal(stepRes.data.blocks[0].status, 'verified');

  const ctxCompare = runCliJson(dir, ['context', guideRel, '--step', 'bump', '--head', 'HEAD']);
  assert.equal(ctxCompare.status, 'ok');
  assert.equal(ctxCompare.data.tokenizer, 'o200k_base');
  assert.equal('text' in ctxCompare.data, false);

  const ctxToon = runCliJson(dir, ['context', guideRel, '--step', 'bump', '--head', 'HEAD', '--format', 'toon']);
  assert.equal(ctxToon.status, 'ok');
  assert.equal(ctxToon.data.format, 'toon');
  assert.match(ctxToon.data.text, /^Format: TOON/);

  // 5. policy inspect, verify, lock (idempotent retry + different bytes failure)
  const pInspect = runCliJson(dir, ['policy', 'inspect']);
  assert.equal(pInspect.status, 'ok');
  const pVerify = runCliJson(dir, ['policy', 'verify']);
  assert.equal(pVerify.status, 'ok');

  const lock1 = runCliJson(dir, ['policy', 'lock', '--out', '.newview/locks/v2.yaml']);
  assert.equal(lock1.status, 'ok');
  const lockRetry = runCliJson(dir, ['policy', 'lock', '--out', '.newview/locks/v2.yaml']);
  assert.equal(lockRetry.status, 'ok');
  assert.equal(lockRetry.data.blob, lock1.data.blob);

  writeFileSync(join(dir, '.newview/locks/v2.yaml'), 'schemaVersion: 1\n');
  const lockDiff = runCliJson(dir, ['policy', 'lock', '--out', '.newview/locks/v2.yaml']);
  assert.equal(lockDiff.status, 'failed');
  assert.equal(lockDiff.exitCode, 1);

  // 6. index build & index query
  const idxBuild = runCliJson(dir, ['index', 'build', '--head', 'HEAD']);
  assert.equal(idxBuild.status, 'ok');
  assert.equal(idxBuild.data.generations[0].guides, 1);

  const idxQuery = runCliJson(dir, ['index', 'query', '--at', 'HEAD', '--path', 'src/retry.ts', '--line', '1']);
  assert.equal(idxQuery.status, 'ok');
  assert.equal(idxQuery.data.matches.length, 1);
  assert.equal(idxQuery.data.matches[0].target.guide, 'bump-retries');

  // Invalid --line returns input-error (exit 2)
  const badLine = runCliJson(dir, ['index', 'query', '--at', 'HEAD', '--path', 'src/retry.ts', '--line', 'abc']);
  assert.equal(badLine.status, 'input-error');
  assert.equal(badLine.exitCode, 2);

  // select --draft worktree works on uncommitted edits (#18)
  writeFileSync(join(dir, 'src/retry.ts'), 'export const MAX_RETRIES = 7;\n');
  const draftSelect = runCliJson(dir, [
    'select',
    '--draft',
    'worktree',
    '--path',
    'src/retry.ts',
    '--side',
    'after',
    '--lines',
    '1:1',
    '--file-scope',
  ]);
  assert.equal(draftSelect.status, 'ok');

  // Human output (without --json) formats rich output for outline, step, select, context (#28)
  for (const args of [
    ['outline', guideRel, '--head', 'HEAD'],
    ['step', guideRel, '--step', 'bump', '--head', 'HEAD', '--base', base],
    ['select', '--draft', 'worktree', '--path', 'src/retry.ts', '--side', 'after', '--lines', '1:1', '--file-scope'],
    ['context', guideRel, '--step', 'bump', '--head', 'HEAD'],
  ]) {
    const human = spawnSync(process.execPath, [CLI_BIN, ...args], { cwd: dir, encoding: 'utf8' });
    assert.equal(human.status, 0, `Human command [${args.join(' ')}] failed: ${human.stderr}`);
    assert.notEqual(human.stdout.trim(), 'OK', `Human command [${args.join(' ')}] must print rich output`);
    assert.ok(human.stdout.trim().length > 10);
  }
});

test('policy lock refuses to substitute builtin v1 when a pinned non-builtin template is unavailable (#07)', t => {
  const { dir } = setupSampleRepo(t);
  const cfg = {
    schemaVersion: 1,
    project: {
      id: 'demo',
      repositories: { api: {} },
      templates: {
        strict: { repo: 'standards', revision: '1'.repeat(40), path: 'templates/strict.yaml' },
      },
    },
    repository: {
      alias: 'api',
      guidesDir: '.newview/reviews',
      defaultTemplate: 'strict',
    },
  };
  writeFileSync(join(dir, '.newview/config.yaml'), stringifyCompactYaml(cfg));
  const res = runCliJson(dir, ['policy', 'lock', '--out', '.newview/locks/v9.yaml']);
  assert.equal(res.status, 'failed');
  assert.equal(res.exitCode, 1);
  assert.ok(res.diagnostics.some(d => d.code === 'policy.source-unavailable'));

  // policy inspect and policy verify must NOT return verified builtin when template source is unavailable!
  const insp = runCliJson(dir, ['policy', 'inspect']);
  assert.equal(insp.status, 'partial');
  assert.equal(insp.data.state, 'partial');
  assert.equal(insp.data.snapshot, undefined);
  assert.ok(insp.diagnostics.some(d => d.code === 'policy.source-unavailable'));
});

test('Round 2 CLI regressions: #07 unified inline template inspection, #28 human inspect output, #22 draft worktree & stale file-event context, select unknown head', t => {
  const { dir, base } = setupSampleRepo(t);

  // 1. #07: Accessible inline non-builtin template without lock resolves same template across inspect/verify/lock!
  mkdirSync(join(dir, 'templates'), { recursive: true });
  writeFileSync(
    join(dir, 'templates/strict.yaml'),
    stringifyCompactYaml({
      schemaVersion: 1,
      id: 'strict-team',
      version: '2.0.0',
      coverage: { severity: { local: 'error', ci: 'error' }, allowRepositoryOverride: false },
    }),
  );
  git(dir, ['add', 'templates/strict.yaml']);
  git(dir, ['commit', '-m', 'add strict template']);
  const tplRev = git(dir, ['rev-parse', 'HEAD']);

  const cfgNoLock = {
    schemaVersion: 1,
    project: {
      id: 'demo',
      repositories: { api: {} },
      templates: {
        strict: { repo: 'api', revision: tplRev, path: 'templates/strict.yaml' },
      },
    },
    repository: {
      alias: 'api',
      guidesDir: '.newview/reviews',
      defaultTemplate: 'strict',
    },
  };
  writeFileSync(join(dir, '.newview/config.yaml'), stringifyCompactYaml(cfgNoLock));

  const insp = runCliJson(dir, ['policy', 'inspect']);
  assert.equal(insp.status, 'ok');
  assert.equal(insp.data.state, 'verified');
  assert.equal(insp.data.snapshot.effective.id, 'strict-team');

  const ver = runCliJson(dir, ['policy', 'verify']);
  assert.equal(ver.status, 'ok');
  assert.equal(ver.data.snapshot.effective.id, 'strict-team');

  // #28: Human policy inspect prints template, coverage, and origins
  const humanInspect = spawnSync(process.execPath, [CLI_BIN, 'policy', 'inspect'], { cwd: dir, encoding: 'utf8' });
  assert.equal(humanInspect.status, 0);
  assert.match(humanInspect.stdout, /strict-team@2\.0\.0/);
  assert.match(humanInspect.stdout, /Coverage:/);
  assert.match(humanInspect.stdout, /Origins:/);

  // 2. P2 select --side before rejects unknown --head
  const badHeadSel = runCliJson(dir, [
    'select',
    '--base',
    base,
    '--head',
    'nonexistent-ref-xyz',
    '--path',
    'src/retry.ts',
    '--side',
    'before',
    '--lines',
    '1:1',
    '--file-scope',
  ]);
  assert.equal(badHeadSel.status, 'input-error');
  assert.equal(badHeadSel.exitCode, 2);
  assert.ok(badHeadSel.diagnostics.some(d => d.code === 'git.head-unavailable'));

  // 3. #22: context --draft worktree reads actual uncommitted worktree bytes (NOT HEAD bytes!) & verifies file events!
  writeFileSync(join(dir, 'src/retry.ts'), 'export const MAX_RETRIES = 4;\n');
  const selWorktree = runCliJson(dir, [
    'select',
    '--draft',
    'worktree',
    '--path',
    'src/retry.ts',
    '--side',
    'after',
    '--lines',
    '1:1',
    '--file-scope',
  ]);
  const selBefore = runCliJson(dir, [
    'select',
    '--base',
    base,
    '--head',
    'HEAD',
    '--path',
    'src/retry.ts',
    '--side',
    'before',
    '--lines',
    '1:1',
    '--file-scope',
  ]);
  const guideRel = '.newview/reviews/draft-ctx.newview.yaml';
  mkdirSync(join(dir, '.newview/reviews'), { recursive: true });
  writeFileSync(
    join(dir, guideRel),
    stringifyCompactYaml({
      schemaVersion: 1,
      id: 'draft-ctx',
      changeId: 'draft-ctx',
      repo: 'api',
      title: 'Draft context check',
      purpose: 'Verify worktree context and stale mode event.',
      comparison: { base },
      entry: 's1',
      refs: {
        retry: {
          path: 'src/retry.ts',
          symbol: null,
          before: { blob: selBefore.data.selection.blob, lines: [1, 1], anchor: selBefore.data.selection.anchor },
          after: { blob: selWorktree.data.selection.blob, lines: [1, 1], anchor: selWorktree.data.selection.anchor },
        },
        fakeMode: {
          kind: 'file',
          change: 'mode',
          before: { path: 'src/retry.ts', mode: '100644', object: selBefore.data.selection.blob },
          after: { path: 'src/retry.ts', mode: '100755', object: selWorktree.data.selection.blob },
        },
      },
      steps: [
        { id: 's1', title: 'Worktree edit', refs: ['retry'] },
        { id: 's2', title: 'Stale mode', refs: ['fakeMode'] },
      ],
    }),
  );

  const ctxDraft = runCliJson(dir, ['context', guideRel, '--step', 's1', '--draft', 'worktree', '--base', base, '--format', 'yaml']);
  assert.equal(ctxDraft.status, 'ok');
  assert.match(ctxDraft.data.text, /MAX_RETRIES = 4/);
  assert.doesNotMatch(ctxDraft.data.text, /MAX_RETRIES = 5/);

  const stepStale = runCliJson(dir, ['step', guideRel, '--step', 's2', '--draft', 'worktree', '--base', base]);
  assert.equal(stepStale.status, 'partial');
  const ctxStale = runCliJson(dir, ['context', guideRel, '--step', 's2', '--draft', 'worktree', '--base', base, '--format', 'yaml']);
  assert.equal(ctxStale.status, 'partial');
  assert.doesNotMatch(ctxStale.data.text, /100755/);
});
