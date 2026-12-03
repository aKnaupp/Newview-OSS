import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildTextSideSnippetFromResolution,
  encodeContextCandidates,
  patchYamlDocument,
  resolveEnvDir,
  stringifyCompactYaml,
  validateCliResult,
  validateDocumentDiagnostics,
} from '../packages/core/dist/index.js';
import {
  LocalTestRunner,
  resolveLocalPlan,
  runCheck,
  safeRemoveTempDir,
  selectFromGit,
} from '../packages/git/dist/index.js';
import { formatHumanResult, runCli } from '../packages/cli/dist/index.js';
import { escapeNotificationMarkdown, validateWebviewIntent } from '../packages/engine/dist/index.js';
import { fixtureGitEnv } from './support/git-env.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...fixtureGitEnv(),
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.test',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.test',
    },
    windowsHide: true,
  }).trim();
}

function writeRepoFile(cwd, rel, content) {
  const abs = join(cwd, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content);
}

test('Stage 10 Core: R068 surgical patchYamlDocument, N145 resolveEnvDir, D15 shared snippet helper, schema diag redaction', () => {
  // R068 / N149: Mutating one top-level key preserves untouched folded scalars, 4-space indentation, flow spacing, and comments!
  const original = [
    '# Leading header comment',
    'schemaVersion: 1',
    'id: my-guide',
    'purpose: >',
    '    Keep this folded scalar',
    '    and four-space indentation untouched.',
    'tags: [ alpha, beta ]',
    'steps:',
    '    - id: s1',
    '      title: First',
    '      body: Keep me intact',
    '',
  ].join('\n');

  const patched = patchYamlDocument(original, doc => {
    doc.set('title', 'Added title');
  });
  assert.ok(patched.includes('# Leading header comment'), 'Must keep leading comments');
  assert.ok(patched.includes('purpose: >\n    Keep this folded scalar\n'), 'Must preserve untouched folded scalar');
  assert.ok(patched.includes('tags: [ alpha, beta ]'), 'Must preserve flow spacing');
  assert.ok(patched.includes('title: Added title'), 'Must include new key');

  // N145: resolveEnvDir never trims leading whitespace before checking absoluteness and checks platform syntax
  assert.equal(resolveEnvDir(' /etc/xdg', '/fallback', 'linux'), '/fallback');
  assert.equal(resolveEnvDir('C:\\Users\\a', '/fallback', 'linux'), '/fallback');
  assert.equal(resolveEnvDir('/etc/xdg', '/fallback', 'linux'), '/etc/xdg');
  assert.equal(resolveEnvDir('C:\\Users\\a', 'C:\\fallback', 'win32'), 'C:\\Users\\a');
  assert.equal(resolveEnvDir('   ', '/fallback', 'linux'), '/fallback');

  // D15=B: Shared snippet helper omits code for stale/ambiguous/unavailable sides
  const staleSnip = buildTextSideSnippetFromResolution({
    status: 'stale',
    path: 'src/a.ts',
    lines: [1, 2],
    selectedLines: ['secret();\n'],
    reason: 'Original lines changed.',
  });
  assert.equal(staleSnip.code, undefined);
  assert.equal(staleSnip.unavailable, 'Original lines changed.');
  const okSnip = buildTextSideSnippetFromResolution({
    status: 'verified',
    path: 'src/a.ts',
    lines: [1, 1],
    selectedLines: ['const a = 1;\n'],
  });
  assert.equal(okSnip.code, 'const a = 1;\n');

  // 04-decisiones.md:264: Schema diagnostics redact secret-bearing unknown property names
  const fakeTok = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2';
  const badYaml = `schemaVersion: 1\n${fakeTok}: true\n`;
  const diagRes = validateDocumentDiagnostics('guide', badYaml, 'g.newview.yaml');
  assert.ok(diagRes.diagnostics.length > 0);
  assert.equal(
    diagRes.diagnostics.some(d => d.message.includes(fakeTok)),
    false,
    'Schema diagnostics must redact credential-bearing property names',
  );

  // R035: Tokenizer chunk exists alongside @newview/cli bundle and real o200k_base counts succeed
  assert.equal(
    existsSync(join(REPO_ROOT, 'packages/cli/dist/o200kTokenizer.cjs')),
    true,
    'Expected lazy CLI/Hub tokenizer chunk dist/o200kTokenizer.cjs',
  );
  const enc = encodeContextCandidates({
    guide: { id: 'g', repo: 'app', title: 'T', purpose: 'P' },
    step: { id: 's', title: 'S', body: 'Hello world' },
    blocks: [],
  });
  assert.ok(enc.counts.yaml > 0 && enc.counts.toon > 0);
  assert.equal(enc.unavailable, undefined);
});

test('Stage 10 Git: D09=C history-modified warning, N028 draft deleted after-side, D04/N235/N236 runner, D13/268/269 localSetup', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'nv-stage10-git-'));
  const runner = new LocalTestRunner();
  t.after(async () => {
    await runner.stopControlledServices();
    safeRemoveTempDir(dir);
  });

  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  writeRepoFile(
    dir,
    '.newview/config.yaml',
    stringifyCompactYaml({
      schemaVersion: 1,
      project: { id: 's10', repositories: { app: {} } },
      repository: {
        alias: 'app',
        guidesDir: '.newview/reviews',
        commands: {
          multi: { run: 'echo line1\necho line2', cwd: 'sub' },
          badctl: { run: 'echo hi\u0007' },
        },
      },
    }),
  );
  writeRepoFile(dir, 'src/a.ts', 'export const a = 1;\n');
  writeRepoFile(dir, 'src/del.ts', 'export const gone = 1;\n');
  writeRepoFile(dir, 'sub/tool.js', 'console.log(1);\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'base']);
  const base0 = git(dir, ['rev-parse', 'HEAD']);

  // Commit a merged historical guide on main
  writeRepoFile(
    dir,
    '.newview/reviews/old.newview.yaml',
    stringifyCompactYaml({
      schemaVersion: 1,
      id: 'old',
      changeId: 'old',
      repo: 'app',
      title: 'Old merged guide',
      purpose: 'Merged previously',
      comparison: { base: base0 },
      entry: 's1',
      steps: [{ id: 's1', title: 'S1', body: 'Done' }],
    }),
  );
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'merge old guide']);
  const mainTip = git(dir, ['rev-parse', 'HEAD']);

  // Branch: edit old merged guide AND add a new guide + change src/a.ts
  git(dir, ['checkout', '-b', 'feat/s10']);
  writeRepoFile(
    dir,
    '.newview/reviews/old.newview.yaml',
    stringifyCompactYaml({
      schemaVersion: 1,
      id: 'old',
      changeId: 'old',
      repo: 'app',
      title: 'Edited merged guide',
      purpose: 'Tampered',
      comparison: { base: base0 },
      entry: 's1',
      steps: [{ id: 's1', title: 'S1', body: 'Changed' }],
    }),
  );
  writeRepoFile(dir, 'src/a.ts', 'export const a = 2;\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'edit a and old guide']);

  const beforeSel = selectFromGit({ cwd: dir, repo: 'app', revision: mainTip, side: 'before', path: 'src/a.ts', firstLine: 1, lastLine: 1 });
  const afterSel = selectFromGit({ cwd: dir, repo: 'app', revision: 'HEAD', side: 'after', path: 'src/a.ts', firstLine: 1, lastLine: 1 });
  writeRepoFile(
    dir,
    '.newview/reviews/new.newview.yaml',
    stringifyCompactYaml({
      schemaVersion: 1,
      id: 'new',
      changeId: 'new',
      repo: 'app',
      title: 'New change',
      purpose: 'Explains a.ts',
      comparison: { base: mainTip },
      entry: 's1',
      refs: {
        r1: {
          path: 'src/a.ts',
          symbol: null,
          before: { blob: beforeSel.selection.blob, lines: [1, 1], anchor: beforeSel.selection.anchor },
          after: { blob: afterSel.selection.blob, lines: [1, 1], anchor: afterSel.selection.anchor },
        },
      },
      steps: [{ id: 's1', title: 'Change a', body: 'Updated a', refs: ['r1'] }],
    }),
  );
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'add new guide']);

  // D09=C: Editing merged guide emits `guide.history-modified` warning!
  const chk = runCheck({ cwd: dir, env: 'ci', baseRef: mainTip, headRef: 'HEAD', policyRef: mainTip });
  assert.ok(
    chk.diagnostics.some(d => d.code === 'guide.history-modified' && d.severity === 'warning'),
    'Expected guide.history-modified warning when editing a merged guide',
  );

  // D13=A, 04-decisiones.md:268 (PR changes under cwd), 04-decisiones.md:269 (multiline warning)
  const guideDoc = {
    schemaVersion: 1,
    id: 'g',
    changeId: 'g',
    repo: 'app',
    title: 'T',
    purpose: 'P',
    comparison: { base: mainTip },
    entry: 's1',
    steps: [{ id: 's1', title: 'S1', body: 'B' }],
  };
  const planUnreviewed = resolveLocalPlan({
    originRepo: 'other',
    originGuide: guideDoc,
    plan: {
      id: 'p1',
      scenario: 'Test',
      expected: 'Ok',
      actions: [{ repo: 'app', command: 'multi' }],
    },
    repoCwds: { app: dir },
    reviewedCommits: {},
    changedFilesByRepo: { app: new Set(['sub/new-file.js']) },
    allowDraftDiskReads: false,
    trustedWorkspaceRoots: [dir],
  });
  assert.ok(planUnreviewed.diagnostics.some(d => d.code === 'setup.config-unreviewed-head'));
  assert.ok(planUnreviewed.diagnostics.some(d => d.code === 'setup.multiline-command'));
  assert.equal(planUnreviewed.steps[0].configUnreviewedHead, true);
  assert.equal(planUnreviewed.steps[0].isMultilineCommand, true);
  assert.equal(planUnreviewed.steps[0].definitionChangedInPr, true, 'PR changes under command cwd must flag definitionChangedInPr');

  // D04: Runner rejects command containing raw ASCII control characters (BEL \u0007)
  const badPlan = resolveLocalPlan({
    originRepo: 'app',
    originGuide: guideDoc,
    plan: { id: 'p-bad', scenario: 'Bad', expected: 'Fail', actions: [{ repo: 'app', command: 'badctl' }] },
    repoCwds: { app: dir },
    reviewedCommits: { app: git(dir, ['rev-parse', 'HEAD']) },
    trustedWorkspaceRoots: [dir],
  });
  const badRun = await runner.runSteps(badPlan, [badPlan.steps[0].key], { isTrusted: true, scopeKey: 's10' });
  assert.equal(badRun.ok, false);
  assert.match(badRun.states[badPlan.steps[0].key]?.reason ?? '', /control characters/i);

  // N235: Prefixed PEM private key lines (docker compose / concurrently style) stay redacted!
  const pemPlan = {
    planId: 'p-pem',
    scenario: 'PEM',
    prerequisites: [],
    expected: 'Redacted',
    steps: [
      {
        key: 'g:pem',
        groupId: 'g',
        actionId: 'pem',
        repo: 'app',
        cwd: dir,
        requires: [],
        kind: 'command',
        catalogId: 'pem',
        resolvedCommand: `node -e "console.log('api-1 | -----BEGIN PRIVATE KEY-----'); console.log('api-1 | MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQC7'); console.log('api-1 | -----END PRIVATE KEY-----'); console.log('api-1 | ready');"`,
        needs: [],
        missingPrerequisites: [],
        changedInPr: [],
        definitionChangedInPr: false,
        definitionChangedPaths: [],
        isExternalCheckout: false,
        workingTreeDiffersFromReviewed: false,
      },
    ],
    allRecipeSteps: {},
    inlineActions: [],
    inlineInstructions: [],
    linkedPlans: [],
    diagnostics: [],
    hasGraphError: false,
  };
  const pemRes = await runner.runSteps(pemPlan, ['g:pem'], { isTrusted: true, scopeKey: 's10-pem' });
  assert.equal(pemRes.ok, true);
  const outJoined = (pemRes.states['g:pem']?.outputTail ?? []).join('\n');
  assert.equal(outJoined.includes('MIIEvgIBADAN'), false, 'Prefixed PEM body line must be redacted');
  assert.ok(outJoined.includes('[REDACTED:private-key]'));
});

test('Stage 10 CLI & VS Code contracts: --help --json schema, clones.unreadable redaction, --cwd file, webview intents (N254/N255/N151/N077)', t => {
  const dir = mkdtempSync(join(tmpdir(), 'nv-stage10-cli-'));
  t.after(() => safeRemoveTempDir(dir));
  git(dir, ['init', '-b', 'main']);
  writeRepoFile(dir, 'src/x.ts', 'export const x = 1;\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);

  // 04-decisiones.md:261 / N343: `--help --json` via real cli.js emits schema-valid CliResult!
  const cliBin = join(REPO_ROOT, 'packages/cli/dist/cli.js');
  const helpRun = spawnSync(process.execPath, [cliBin, '--help', '--json'], {
    cwd: dir,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(helpRun.status, 0);
  const helpJson = JSON.parse(helpRun.stdout);
  assert.equal(helpJson.command, 'help');
  assert.equal(helpJson.status, 'ok');
  assert.equal(validateCliResult(helpJson), true, '--help --json output must satisfy result.schema.json');

  // N193: `--cwd` pointing to a file returns input-error exit 2 (cli.invalid-cwd)
  const cwdFileRes = runCli(['diff', '--cwd', join(dir, 'src/x.ts')], dir);
  assert.equal(cwdFileRes.exitCode, 2);
  assert.equal(cwdFileRes.diagnostics[0]?.code, 'cli.invalid-cwd');

  // N022/N187: `clones.unreadable` never exposes absolute clones.yaml path in `path` or `message`
  const badClones = join(dir, 'secret-user-clones.yaml');
  writeFileSync(badClones, 'schemaVersion: 99\n');
  const badClonesRes = runCli(['diff', '--base', 'HEAD', '--clones', badClones], dir);
  const cloneDiag = badClonesRes.diagnostics.find(d => d.code === 'clones.unreadable');
  assert.ok(cloneDiag);
  assert.equal(cloneDiag.path, undefined, 'clones.unreadable must omit machine-local path');
  assert.equal(cloneDiag.message.includes('secret-user-clones.yaml'), false, 'clones.unreadable must not leak filename/path');

  // N195: Human step body indents continuation lines so `::error::` cannot sit at column 0
  const humanStep = formatHumanResult({
    apiVersion: 1,
    command: 'step',
    status: 'ok',
    exitCode: 0,
    diagnostics: [],
    data: {
      step: { id: 's1', title: 'T', body: 'Line1\n::error::injected' },
      blocks: [],
    },
  });
  assert.equal(
    humanStep.split('\n').some(line => line.startsWith('::error::')),
    false,
    'Continuation lines of step body must be indented to prevent CI workflow command injection',
  );

  // N254, N255, N151, N263: Webview intent contract validation
  const diagCopy = validateWebviewIntent(
    { type: 'copyLocalCommand', scopeKey: 'app:g:p1', planId: 'p1', key: 'api:start', variant: 'diagnostic', command: 'echo ok' },
    'walkthrough',
  );
  assert.equal(diagCopy?.type, 'copyLocalCommand');
  assert.equal(diagCopy?.variant, 'diagnostic');
  assert.equal(
    validateWebviewIntent({ type: 'copyLocalCommand', key: 'api:start', variant: 'bogus' }, 'walkthrough'),
    null,
  );

  const extDep = validateWebviewIntent(
    { type: 'confirmExternalDependency', scopeKey: 'app:g:p1', planId: 'p1', depKey: 'service:app:db' },
    'walkthrough',
  );
  assert.equal(extDep?.type, 'confirmExternalDependency');
  assert.equal(extDep?.depKey, 'service:app:db');

  const unexpEv = validateWebviewIntent(
    { type: 'openUnexplained', repo: 'app', path: 'bin/run.sh', side: 'after', line: 1, event: 'mode' },
    'walkthrough',
  );
  assert.equal(unexpEv?.type, 'openUnexplained');
  assert.equal(unexpEv?.event, 'mode');

  // N077: escapeNotificationMarkdown escapes markdown links without doubling Windows backslashes
  assert.equal(
    escapeNotificationMarkdown('C:\\work\\repo [click](command:evil)'),
    'C:\\work\\repo \\[click\\]\\(command:evil\\)',
  );

  // D21=A & N002/N252: release.yml publishes draft release, uses Hub tarball verifier, and has no --depth=0
  const relYml = readFileSync(join(REPO_ROOT, '.github/workflows/release.yml'), 'utf8');
  assert.match(relYml, /gh release edit "\$\{GITHUB_REF_NAME\}" --draft=false/);
  assert.match(relYml, /scripts\/verify-hub-bundle\.mjs/);
  assert.doesNotMatch(relYml, /--depth=0/);
});

test('Public @newview/cli index.js exports only supported CLI/Hub entrypoints without internal test helpers', async () => {
  const cliPublic = await import('../packages/cli/dist/index.js');
  assert.deepEqual(
    Object.keys(cliPublic).sort(),
    [
      'formatHumanResult',
      'formatUsageText',
      'main',
      'parseCliArgs',
      'resolveEffectivePolicy',
      'runCli',
      'runCliAsync',
      'startHubServer',
    ],
  );
  const indexDts = readFileSync(join(REPO_ROOT, 'packages/cli/dist/index.d.ts'), 'utf8');
  assert.equal(indexDts.includes('acquireHubLock'), false, 'Internal Hub lock helper must not leak into public dist/index.d.ts');
  assert.equal(indexDts.includes('buildBrowserLaunchSpec'), false, 'Internal browser helper must not leak into public dist/index.d.ts');
});
