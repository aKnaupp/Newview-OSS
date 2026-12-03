import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { stringifyCompactYaml } from '@newview/core';
import { resolveCommit, selectFromGit } from '@newview/git';
import {
  buildIndexGeneration,
  clearIndexQuerySessionCache,
  defaultIndexCacheRoot,
  INDEX_CACHE_FORMAT_VERSION,
  INDEX_TOKENIZER_VERSION,
  partitionDirForRepo,
  pruneIndexCache,
  publishGenerationAtomically,
  queryIndex,
  resolveCanonicalRepoIdentity,
  validateIndexQuerySelectors,
} from '../dist/index.js';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const CLI_BIN = join(REPO_ROOT, 'packages/cli/dist/cli.js');
const DEMO_SCRIPT = join(REPO_ROOT, 'examples/report-export-demo/setup-demo.mjs');

function git(cwd, args) {
  const cleanEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!/^GIT_/i.test(k)) cleanEnv[k] = v;
  }
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...cleanEnv,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Index Author',
      GIT_AUTHOR_EMAIL: 'index@example.invalid',
      GIT_COMMITTER_NAME: 'Index Author',
      GIT_COMMITTER_EMAIL: 'index@example.invalid',
    },
  }).trim();
}

function write(dir, rel, content) {
  const full = join(dir, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

function listAllFiles(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name);
    if (ent.isDirectory()) out.push(...listAllFiles(p));
    else out.push(p);
  }
  return out.sort();
}

test('IDX-01, IDX-02, IDX-04, IDX-11: squash merge, shifted-line negative control, read-only cache reuse, and CLI cross-repo federation', t => {
  clearIndexQuerySessionCache();
  const root = mkdtempSync(join(tmpdir(), 'newview-idx-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cacheRoot = join(root, 'cache');
  const apiDir = join(root, 'api');
  const webDir = join(root, 'web');

  for (const [alias, dir] of [['api', apiDir], ['web', webDir]]) {
    mkdirSync(dir, { recursive: true });
    git(dir, ['init', '-b', 'main']);
    git(dir, ['config', 'core.autocrlf', 'false']);
    write(
      dir,
      '.newview/config.yaml',
      stringifyCompactYaml({
        schemaVersion: 1,
        project: {
          id: 'billing',
          repositories: {
            api: { provider: 'github', webUrl: 'https://github.com/example/api' },
            web: { provider: 'github', webUrl: 'https://github.com/example/web' },
          },
        },
        repository: { alias, guidesDir: '.newview/reviews' },
      }),
    );
  }

  // 1. api PR squashed to main, feature branch deleted, then guarded line shifted down 5 lines
  write(apiDir, 'src/auth.ts', 'export function authorize(role: string) {\n  return true;\n}\n');
  git(apiDir, ['add', '.']);
  git(apiDir, ['commit', '-m', 'api base']);
  const apiBase = resolveCommit(apiDir, 'HEAD');

  git(apiDir, ['checkout', '-b', 'feat/perm']);
  write(apiDir, 'src/auth.ts', 'export function authorize(role: string) {\n  return role === "admin";\n}\n');
  git(apiDir, ['add', 'src/auth.ts']);
  git(apiDir, ['commit', '-m', 'guard']);

  const b = selectFromGit({ cwd: apiDir, repo: 'api', revision: apiBase, side: 'before', path: 'src/auth.ts', firstLine: 2, lastLine: 2 });
  const a = selectFromGit({ cwd: apiDir, repo: 'api', revision: 'HEAD', side: 'after', path: 'src/auth.ts', firstLine: 2, lastLine: 2 });

  const apiGuide = {
    schemaVersion: 1,
    id: 'api-export-permission',
    changeId: 'export-perm',
    repo: 'api',
    title: 'Require admin role for export',
    purpose: 'Block non-admins from exporting.',
    comparison: { base: apiBase },
    pullRequest: { number: 12 },
    tags: ['permissions'],
    entry: 'authorize',
    refs: {
      guard: {
        path: 'src/auth.ts',
        symbol: { kind: 'function', name: 'authorize' },
        before: { blob: b.selection.blob, lines: [2, 2], anchor: b.selection.anchor },
        after: { blob: a.selection.blob, lines: [2, 2], anchor: a.selection.anchor },
      },
    },
    steps: [{ id: 'authorize', title: 'Check admin role', body: 'Only admins pass.', refs: ['guard'] }],
    decisions: [{ id: 'admin-only', title: 'Admin-only export', reason: 'Billing data is restricted.', steps: ['authorize'] }],
  };
  write(apiDir, '.newview/reviews/api-export-permission.newview.yaml', stringifyCompactYaml(apiGuide));
  git(apiDir, ['add', '.']);
  git(apiDir, ['commit', '-m', 'add guide']);

  git(apiDir, ['checkout', 'main']);
  git(apiDir, ['merge', '--squash', 'feat/perm']);
  git(apiDir, ['commit', '-m', 'squash perm PR']);
  const squashCommit = resolveCommit(apiDir, 'HEAD');
  git(apiDir, ['branch', '-D', 'feat/perm']);

  // Shift line 2 down by 5 lines (now on line 7!) — line 2 is now `// 2`!
  write(
    apiDir,
    'src/auth.ts',
    '// 1\n// 2\n// 3\n// 4\n// 5\nexport function authorize(role: string) {\n  return role === "admin";\n}\n',
  );
  git(apiDir, ['add', 'src/auth.ts']);
  git(apiDir, ['commit', '-m', 'shift header']);

  // 2. web repo merges a follow-up guide that corrects api step, supersedes api decision, and reverts api guide
  write(webDir, 'src/ui.ts', 'export const ui = 1;\n');
  git(webDir, ['add', '.']);
  git(webDir, ['commit', '-m', 'web base']);
  const webBase = resolveCommit(webDir, 'HEAD');

  const followupGuide = {
    schemaVersion: 1,
    id: 'web-export-clarification',
    changeId: 'clarify',
    repo: 'web',
    title: 'Clarify analyst role support',
    purpose: 'Explain follow-up role clarification.',
    comparison: { base: webBase },
    pullRequest: { number: 34 },
    entry: 'clarify',
    steps: [
      {
        id: 'clarify',
        title: 'Clarify analyst support',
        body: 'Analysts were added in follow-up rollout.',
        corrects: { repo: 'api', guide: 'api-export-permission', step: 'authorize' },
      },
    ],
    decisions: [
      {
        id: 'allow-analysts',
        title: 'Allow analysts to export',
        reason: 'Analysts need monthly billing CSVs.',
        supersedes: { repo: 'api', guide: 'api-export-permission', decision: 'admin-only' },
      },
    ],
    reverts: [{ repo: 'api', guide: 'api-export-permission', reason: 'Replaced by role matrix.' }],
  };
  write(webDir, '.newview/reviews/web-export-clarification.newview.yaml', stringifyCompactYaml(followupGuide));
  git(webDir, ['add', '.']);
  git(webDir, ['commit', '-m', 'add web follow-up']);

  // IDX-04: Query BEFORE explicit build is strictly read-only (writes ZERO files and returns missing-generation diagnostic)!
  const coldQuery = queryIndex({
    repos: [{ alias: 'api', cwd: apiDir }],
    cacheRoot,
    targetRepo: 'api',
    path: 'src/auth.ts',
    line: 7,
  });
  assert.equal(coldQuery.matches.length, 0);
  assert.ok(coldQuery.diagnostics.some(d => d.code === 'index.generation-missing'));
  assert.deepEqual(listAllFiles(cacheRoot), [], 'Read-only query must NOT write cache files');

  // Build explicitly (no projectId passed -> canonical config project.id `billing` is shared by build & query!)
  const b1 = buildIndexGeneration({ cwd: apiDir, repoAlias: 'api', cacheRoot });
  const b2 = buildIndexGeneration({ cwd: apiDir, repoAlias: 'api', cacheRoot });
  assert.equal(b1.manifest.generationKey, b2.manifest.generationKey);
  assert.equal(b1.records[0].integrationCommit, squashCommit);
  buildIndexGeneration({ cwd: webDir, repoAlias: 'web', cacheRoot });

  const filesAfterBuild = listAllFiles(cacheRoot);

  // IDX-01 SHIFTED-LINE NEGATIVE CONTROL: Line 2 (`// 2`) MUST return 0 hits (NEVER a bogus before-side verified hit!)
  const negRes = queryIndex({
    repos: [
      { alias: 'api', cwd: apiDir },
      { alias: 'web', cwd: webDir },
    ],
    cacheRoot,
    targetRepo: 'api',
    path: 'src/auth.ts',
    line: 2,
  });
  assert.equal(negRes.matches.length, 0, 'Unrelated line 2 at HEAD must not match historical before-side line 2');

  // Line 7 matches ONLY the verified after-side hit AND joins rich cross-repo edges (IDX-01, IDX-11)
  const lineRes = queryIndex({
    repos: [
      { alias: 'api', cwd: apiDir },
      { alias: 'web', cwd: webDir },
    ],
    cacheRoot,
    targetRepo: 'api',
    path: 'src/auth.ts',
    line: 7,
  });
  assert.equal(lineRes.matches.length, 1);
  assert.equal(lineRes.matches[0].target.guide, 'api-export-permission');
  assert.equal(lineRes.matches[0].target.step, 'authorize');
  assert.equal(lineRes.matches[0].target.side, 'after');
  assert.deepEqual(lineRes.matches[0].target.lines, [7, 7]);
  assert.equal(lineRes.matches[0].target.integration, squashCommit);
  const corrEdge = lineRes.matches[0].edges.find(e => e.kind === 'corrects' && e.source.repo === 'web');
  assert.ok(corrEdge);
  assert.match(corrEdge.reason, /Analysts were added/);
  assert.equal(corrEdge.prUrl, 'https://github.com/example/web/pull/34');
  assert.ok(lineRes.matches[0].edges.some(e => e.kind === 'reverts' && e.source.repo === 'web'));

  // IDX-04: Zero extra cache files/partitions were created by querying!
  assert.deepEqual(listAllFiles(cacheRoot), filesAfterBuild, 'Querying must reuse exact build partition without creating files');

  // IDX-02: Real CLI `index query` federates sibling clones via `--clones` (and reports partial when sibling unavailable!)
  const clonesFile = join(root, 'clones.yaml');
  writeFileSync(
    clonesFile,
    stringifyCompactYaml({ schemaVersion: 1, projects: { billing: { clones: { api: apiDir, web: webDir } } } }),
    'utf8',
  );
  // Build in default cache for CLI test (using isolated XDG_CACHE_HOME/LOCALAPPDATA)
  const cliEnv = { ...process.env, XDG_CACHE_HOME: join(root, 'cli-cache'), LOCALAPPDATA: join(root, 'cli-cache') };
  const cliBuildApi = spawnSync(process.execPath, [CLI_BIN, 'index', 'build', '--json'], { cwd: apiDir, env: cliEnv, encoding: 'utf8' });
  assert.equal(cliBuildApi.status, 0, cliBuildApi.stderr);
  const cliBuildWeb = spawnSync(process.execPath, [CLI_BIN, 'index', 'build', '--json'], { cwd: webDir, env: cliEnv, encoding: 'utf8' });
  assert.equal(cliBuildWeb.status, 0, cliBuildWeb.stderr);

  const cliQueryMapped = spawnSync(
    process.execPath,
    [CLI_BIN, 'index', 'query', '--clones', clonesFile, '--path', 'src/auth.ts', '--line', '7', '--json'],
    { cwd: apiDir, env: cliEnv, encoding: 'utf8' },
  );
  assert.equal(cliQueryMapped.status, 0, cliQueryMapped.stdout);
  const mappedJson = JSON.parse(cliQueryMapped.stdout);
  assert.equal(mappedJson.status, 'ok');
  assert.equal(mappedJson.data.matches.length, 1);
  assert.ok(
    mappedJson.data.matches[0].edges.some(e => e.kind === 'corrects' && e.source.repo === 'web'),
    'CLI index query must join cross-repo correction edge from mapped sibling clone',
  );

  // Without sibling `web` mapped -> reports partial with index.sibling-unmapped!
  const apiOnlyClones = join(root, 'api-only-clones.yaml');
  writeFileSync(apiOnlyClones, stringifyCompactYaml({ schemaVersion: 1, projects: { billing: { clones: { api: apiDir } } } }), 'utf8');
  const cliQueryUnmapped = spawnSync(
    process.execPath,
    [CLI_BIN, 'index', 'query', '--clones', apiOnlyClones, '--path', 'src/auth.ts', '--line', '7', '--json'],
    { cwd: apiDir, env: cliEnv, encoding: 'utf8' },
  );
  const unmappedJson = JSON.parse(cliQueryUnmapped.stdout);
  assert.equal(unmappedJson.status, 'partial');
  assert.ok(unmappedJson.diagnostics.some(d => d.code === 'index.sibling-unmapped'));
});

test('IDX-05: dedicated review storage separates code owner checkout and suppresses unmapped content', t => {
  clearIndexQuerySessionCache();
  const root = mkdtempSync(join(tmpdir(), 'newview-idx-storage-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cacheRoot = join(root, 'cache');
  const codeDir = join(root, 'code-api');
  const revDir = join(root, 'reviews-store');
  mkdirSync(codeDir, { recursive: true });
  mkdirSync(revDir, { recursive: true });

  git(codeDir, ['init', '-b', 'main']);
  git(codeDir, ['config', 'core.autocrlf', 'false']);
  write(codeDir, 'src/shared.ts', 'export const realCode = 1;\n');
  git(codeDir, ['add', '.']);
  git(codeDir, ['commit', '-m', 'code base']);
  const codeBase = resolveCommit(codeDir, 'HEAD');
  write(codeDir, 'src/shared.ts', 'export const realCode = 2;\n');
  git(codeDir, ['add', '.']);
  git(codeDir, ['commit', '-m', 'code change']);
  const codeHead = resolveCommit(codeDir, 'HEAD');
  const bSel = selectFromGit({ cwd: codeDir, repo: 'api', revision: codeBase, side: 'before', path: 'src/shared.ts', firstLine: 1, lastLine: 1 });
  const aSel = selectFromGit({ cwd: codeDir, repo: 'api', revision: codeHead, side: 'after', path: 'src/shared.ts', firstLine: 1, lastLine: 1 });

  git(revDir, ['init', '-b', 'main']);
  git(revDir, ['config', 'core.autocrlf', 'false']);
  // Same path `src/shared.ts` with DIFFERENT content inside storage repo!
  write(revDir, 'src/shared.ts', '// decoy file inside review storage repo\n');
  write(
    revDir,
    '.newview/config.yaml',
    stringifyCompactYaml({
      schemaVersion: 1,
      project: { id: 'sec', repositories: { api: {}, reviews: {} } },
      repository: { alias: 'reviews', mode: 'reviews', guidesDir: 'guides' },
    }),
  );
  const guide = {
    schemaVersion: 1,
    id: 'api-dedicated',
    changeId: 'api-dedicated',
    repo: 'api',
    title: 'Sensitive internal change',
    purpose: 'Explains realCode update.',
    comparison: { base: codeBase, head: codeHead },
    entry: 'step1',
    refs: {
      r1: {
        path: 'src/shared.ts',
        symbol: null,
        before: { blob: bSel.selection.blob, lines: [1, 1], anchor: bSel.selection.anchor },
        after: { blob: aSel.selection.blob, lines: [1, 1], anchor: aSel.selection.anchor },
      },
    },
    steps: [{ id: 'step1', title: 'Update realCode constant', body: 'Changed from 1 to 2.', refs: ['r1'] }],
  };
  write(revDir, 'guides/api-dedicated.newview.yaml', stringifyCompactYaml(guide));
  git(revDir, ['add', '.']);
  git(revDir, ['commit', '-m', 'store guide']);

  const built = buildIndexGeneration({ cwd: revDir, repoAlias: 'reviews', cacheRoot });
  assert.equal(built.records[0].boundaryKind, 'storage-event');
  assert.equal(built.records[0].codeRepo, 'api');

  // With code checkout mapped -> resolves strictly against codeDir!
  const withCode = queryIndex({
    repos: [{ alias: 'reviews', cwd: revDir }],
    codeCwdsByRepo: { api: codeDir },
    cacheRoot,
    atRef: codeHead,
    path: 'src/shared.ts',
    line: 1,
  });
  assert.equal(withCode.matches.length, 1);
  assert.equal(withCode.matches[0].resolution, 'verified');
  assert.equal(withCode.matches[0].target.codeRevision, codeHead);
  assert.equal(withCode.matches[0].target.boundaryKind, 'storage-event');

  // Without code checkout mapped -> suppresses cached guide prose and marks unavailable (IDX-05)!
  const withoutCode = queryIndex({
    repos: [{ alias: 'reviews', cwd: revDir }],
    codeCwdsByRepo: {},
    cacheRoot,
    text: 'realCode',
  });
  assert.equal(withoutCode.matches.length, 1);
  assert.equal(withoutCode.matches[0].resolution, 'unavailable');
  assert.ok(!withoutCode.matches[0].summary.includes('realCode'), 'Must suppress cached guide text when code owner is unmapped');
  assert.equal(withoutCode.historyIncomplete, true);
});

test('IDX-06, IDX-08, IDX-09, IDX-10, IDX-12: blob dedup, version preservation, resolved duplicates, future-edition diagnostics, qualified/file-event/tag indexing, and selector checks', t => {
  clearIndexQuerySessionCache();
  const root = mkdtempSync(join(tmpdir(), 'newview-idx-deep-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cacheRoot = join(root, 'cache');
  const dir = join(root, 'repo');
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  write(dir, '.newview/config.yaml', stringifyCompactYaml({
    schemaVersion: 1,
    project: { id: 'deep', repositories: { app: {} } },
    repository: { alias: 'app', guidesDir: '.newview/reviews' },
  }));
  write(dir, 'src/old.ts', 'export const v = 1;\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'base']);
  const base = resolveCommit(dir, 'HEAD');

  // Rename + edit file and author guide with qualified local ref, file-event ref, and ref-level tag (IDX-10)
  git(dir, ['mv', 'src/old.ts', 'src/new.ts']);
  write(dir, 'src/new.ts', 'export const v = 2;\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'rename and update']);
  const selAfter = selectFromGit({ cwd: dir, repo: 'app', revision: 'HEAD', side: 'after', path: 'src/new.ts', firstLine: 1, lastLine: 1 });
  const oldOid = git(dir, ['rev-parse', `${base}:src/old.ts`]);
  const newOid = git(dir, ['rev-parse', 'HEAD:src/new.ts']);

  const guideV1 = {
    schemaVersion: 1,
    id: 'rename-guide',
    changeId: 'rename-guide',
    repo: 'app',
    title: 'Rename module v1',
    purpose: 'Initial explanation.',
    comparison: { base },
    entry: 's1',
    refs: {
      textRef: {
        path: 'src/new.ts',
        symbol: null,
        before: null,
        after: { blob: selAfter.selection.blob, lines: [1, 1], anchor: selAfter.selection.anchor },
        tags: ['ref-only-tag'],
      },
      renameEv: {
        kind: 'file',
        change: 'rename',
        before: { path: 'src/old.ts', mode: '100644', object: oldOid },
        after: { path: 'src/new.ts', mode: '100644', object: newOid },
      },
    },
    steps: [
      {
        id: 's1',
        title: 'Qualified ref and rename step',
        body: 'Uses expanded local ref object.',
        refs: [{ repo: 'app', guide: 'rename-guide', ref: 'textRef' }, 'renameEv'],
      },
    ],
  };
  write(dir, '.newview/reviews/rename-guide.newview.yaml', stringifyCompactYaml(guideV1));
  // Introduce a temporary duplicate ID in the same commit
  write(dir, '.newview/reviews/rename-guide-dup.newview.yaml', stringifyCompactYaml(guideV1));
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'add guide v1 with duplicate']);

  // Next commit resolves the duplicate and amends guide to v2 (IDX-08)
  rmSync(join(dir, '.newview/reviews/rename-guide-dup.newview.yaml'));
  const guideV2 = { ...guideV1, title: 'Rename module v2 amended' };
  write(dir, '.newview/reviews/rename-guide.newview.yaml', stringifyCompactYaml(guideV2));
  // Also add a future-edition schemaVersion: 2 guide (IDX-09)
  write(dir, '.newview/reviews/future.newview.yaml', 'schemaVersion: 2\nid: future-guide\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', 'resolve duplicate and amend v2']);

  // 8 fast-forward unrelated commits where guides don't change (IDX-06)
  for (let i = 1; i <= 8; i++) {
    write(dir, 'README.md', `Commit ${i}\n`);
    git(dir, ['add', 'README.md']);
    git(dir, ['commit', '-m', `docs ${i}`]);
  }

  const built = buildIndexGeneration({ cwd: dir, repoAlias: 'app', cacheRoot });
  // IDX-06: Only 3 distinct blobs exist (v1, v2, future) across 11 commits!
  assert.ok(built.blobsReadCount <= 3, `Expected blob dedup (<=3 reads), got ${built.blobsReadCount}`);
  // IDX-08: Both v1 and v2 versions are preserved, and latest version has NO ambiguous duplicate!
  const versions = built.records.filter(r => r.guideId === 'rename-guide');
  assert.equal(versions.length, 2, 'Both historical guide versions must be preserved');
  const latest = versions.find(v => v.isLatestVersion);
  assert.equal(latest.title, 'Rename module v2 amended');
  assert.equal(latest.ambiguousDuplicatePaths, undefined, 'Resolving duplicate must clear ambiguity on latest version');
  // IDX-09: Future-edition guide emits explicit diagnostic and sets historyIncomplete
  assert.equal(built.manifest.historyIncomplete, true);
  assert.ok(built.manifest.diagnostics.some(d => d.code === 'index.future-edition'));

  // IDX-10: Ref-level tag matches AND qualified local ref & rename file-event enter location index!
  const tagRes = queryIndex({ repos: [{ alias: 'app', cwd: dir }], cacheRoot, tag: 'ref-only-tag' });
  assert.ok(tagRes.matches.length >= 1, 'Expected ref-level tag to produce at least one match');
  assert.ok(tagRes.matches.every(m => m.target.guide === 'rename-guide'));

  const pathRes = queryIndex({ repos: [{ alias: 'app', cwd: dir }], cacheRoot, path: 'src/old.ts' });
  assert.ok(pathRes.matches.some(m => m.target.ref === 'renameEv'));

  const lineRes = queryIndex({ repos: [{ alias: 'app', cwd: dir }], cacheRoot, path: 'src/new.ts', line: 1 });
  assert.ok(lineRes.matches.some(m => m.target.ref === 'textRef' && m.resolution === 'verified'));

  // IDX-12: Invalid query selectors rejected strictly
  assert.ok(validateIndexQuerySelectors({ repos: [], path: 'a.ts', line: Number.NaN }));
  assert.ok(validateIndexQuerySelectors({ repos: [], line: 5 }));
  assert.ok(validateIndexQuerySelectors({ repos: [], guide: 'g', step: 's', decision: 'd' }));
  assert.ok(validateIndexQuerySelectors({ repos: [], text: '' }));
  assert.throws(() => queryIndex({ repos: [{ alias: 'app', cwd: dir }], cacheRoot, path: 'src/new.ts', line: 0 }));
});

test('IDX-03, IDX-13, IDX-14, REL-01, REL-05: report-export demo handles spaces, isolates caller Git env, refuses occupied target, passes CLI check, and serves live HTTP 403/200', async t => {
  const root = mkdtempSync(join(tmpdir(), 'newview demo space '));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // Create a separate caller repo and point hostile GIT_DIR/GIT_INDEX_FILE/GIT_WORK_TREE at it (REL-05)
  const callerRepo = join(root, 'caller repo');
  mkdirSync(callerRepo, { recursive: true });
  git(callerRepo, ['init', '-b', 'main']);
  git(callerRepo, ['config', 'core.autocrlf', 'false']);
  write(callerRepo, 'important.txt', 'untouched caller file\n');
  git(callerRepo, ['add', '.']);
  git(callerRepo, ['commit', '-m', 'caller initial']);
  const callerHeadBefore = resolveCommit(callerRepo, 'HEAD');

  const demoTarget = join(root, 'generated demo dir');
  const runDemo = spawnSync(process.execPath, [DEMO_SCRIPT, demoTarget], {
    cwd: callerRepo,
    encoding: 'utf8',
    env: {
      ...process.env,
      // R2-REL-09: Test BOTH uppercase AND mixed-case GIT_* overrides on Windows!
      GIT_DIR: join(callerRepo, '.git'),
      git_dir: join(callerRepo, '.git'),
      Git_Work_Tree: callerRepo,
      Git_Index_File: join(callerRepo, '.git/index'),
    },
  });
  assert.equal(runDemo.status, 0, `Demo script failed:\nSTDOUT:\n${runDemo.stdout}\nSTDERR:\n${runDemo.stderr}`);

  // Retired VS Code .code-workspace is NOT emitted; Hub/CLI instructions and clones.yaml are produced instead
  const wsFile = join(demoTarget, 'report-export-demo.code-workspace');
  assert.equal(existsSync(wsFile), false, 'Demo must not generate retired report-export-demo.code-workspace');
  assert.equal(existsSync(join(demoTarget, 'clones.yaml')), true, 'Demo must generate clones.yaml');
  assert.match(runDemo.stdout, /newview hub/);
  assert.match(runDemo.stdout, /newview check/);

  // REL-05: Caller repo is 100% untouched!
  assert.equal(resolveCommit(callerRepo, 'HEAD'), callerHeadBefore);
  assert.equal(git(callerRepo, ['status', '--porcelain']), '');

  // REL-01: Re-running against non-empty directory refuses without deleting sentinel file!
  const sentinel = join(demoTarget, 'user-notes.txt');
  writeFileSync(sentinel, 'do not delete me', 'utf8');
  const rerun = spawnSync(process.execPath, [DEMO_SCRIPT, demoTarget], { encoding: 'utf8' });
  assert.notEqual(rerun.status, 0, 'Demo script must refuse non-empty destination');
  assert.equal(existsSync(sentinel), true, 'Existing files in destination must stay untouched');

  // IDX-03: Validate ALL 3 produced guides via public CLI (`check --env ci --offline`)!
  const clonesPath = join(demoTarget, 'clones.yaml');
  const checksToRun = [
    { name: 'web', base: 'main', head: 'HEAD' },
    { name: 'worker', base: 'main', head: 'HEAD' },
    { name: 'api', base: 'HEAD~2', head: 'HEAD~1' }, // api PR was squash-merged at HEAD~1, then header shifted at HEAD
  ];
  for (const spec of checksToRun) {
    const repoDir = join(demoTarget, spec.name);
    const check = spawnSync(
      process.execPath,
      [CLI_BIN, 'check', '--env', 'ci', '--base', spec.base, '--head', spec.head, '--policy-ref', spec.base, '--clones', clonesPath, '--offline', '--json'],
      { cwd: repoDir, encoding: 'utf8' },
    );
    assert.equal(check.status, 0, `CLI check failed for demo repo "${spec.name}": ${check.stdout}\n${check.stderr}`);
    const parsed = JSON.parse(check.stdout);
    assert.equal(parsed.exitCode, 0);
    assert.ok(parsed.status === 'ok' || parsed.status === 'partial', `Unexpected status ${parsed.status} for ${spec.name}: ${check.stdout}`);
    assert.equal(parsed.data.unexplained.length, 0);
  }

  // IDX-13: Boot real demo HTTP server on an OS-assigned ephemeral port (0) and verify viewer 403 + admin 200 -> worker handoff!
  const queueFile = join(root, 'demo-queue.jsonl');
  const serverProc = spawn(process.execPath, [join(demoTarget, 'api/src/server.mjs')], {
    cwd: join(demoTarget, 'api'),
    env: { ...process.env, EXPORT_API_PORT: '0', EXPORT_QUEUE_FILE: queueFile },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    const boundPort = await new Promise((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => reject(new Error('Timed out waiting for demo API server')), 10_000);
      serverProc.stdout.on('data', chunk => {
        out += chunk.toString('utf8');
        const m = /API ready on http:\/\/127\.0\.0\.1:(\d+)/.exec(out);
        if (m) {
          clearTimeout(timer);
          resolve(Number(m[1]));
        }
      });
      serverProc.once('error', err => {
        clearTimeout(timer);
        reject(err);
      });
      serverProc.once('exit', code => {
        clearTimeout(timer);
        if (!/API ready/.test(out)) reject(new Error(`Demo API server exited (${code}) before ready`));
      });
    });

    const smoke = spawnSync(process.execPath, [join(demoTarget, 'api/src/smoke-check.mjs')], {
      cwd: join(demoTarget, 'api'),
      env: { ...process.env, EXPORT_API_PORT: String(boundPort), EXPORT_QUEUE_FILE: queueFile },
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(smoke.status, 0, `Demo HTTP smoke-check failed:\n${smoke.stdout}\n${smoke.stderr}`);
    const smokeRes = JSON.parse(smoke.stdout.trim());
    assert.equal(smokeRes.viewerStatus, 403);
    assert.equal(smokeRes.adminStatus, 200);
    assert.equal(smokeRes.auditScope, 'authorized-only');
    assert.equal(smokeRes.workerRecorded, true, 'Admin export must be handed off to worker/src/queue.mjs');
    assert.ok(smokeRes.jobId);
  } finally {
    serverProc.stdout.destroy();
    serverProc.stderr.destroy();
    serverProc.kill();
    await new Promise(r => {
      const done = setTimeout(r, 1500);
      serverProc.once('exit', () => {
        clearTimeout(done);
        r();
      });
    });
  }
});

test('index builder rejects guides containing detected credentials before indexing', t => {
  const dir = mkdtempSync(join(tmpdir(), 'newview-idx-sec-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  const leaked = 'ghp_' + 'Z'.repeat(36);
  write(dir, '.newview/reviews/leaked.newview.yaml', `# ${leaked}\nschemaVersion: 1\n`);
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'leaked guide']);

  const built = buildIndexGeneration({ cwd: dir, repoAlias: 'app', cacheRoot: join(dir, 'cache') });
  assert.equal(built.manifest.guideCount, 0);
  assert.equal(built.skippedSecretPaths.length, 1);
});

test('Round 2 PR #5 index: whole-file object+mode verification, CLI --at historical commit + full projection, verified checkout guard, fast-forward boundary & reintroduction, malformed config completeness, and --symbol --line rejection', t => {
  clearIndexQuerySessionCache();
  const root = mkdtempSync(join(tmpdir(), 'newview-idx-r2-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cacheRoot = join(root, 'cache');

  // 1. Whole-file rename followed by complete file replacement MUST be marked `stale`, NOT `verified`!
  //    AND linear amendment -> delete -> reintroduce identical path+blob MUST record 3 occurrences with `uncertain` boundaries!
  const repoDir = join(root, 'repo');
  mkdirSync(repoDir, { recursive: true });
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'core.autocrlf', 'false']);
  write(repoDir, '.newview/config.yaml', stringifyCompactYaml({
    schemaVersion: 1,
    project: { id: 'r2-idx', repositories: { app: { provider: 'github', webUrl: 'https://github.com/org/app' } } },
    repository: { alias: 'app', guidesDir: '.newview/reviews' },
  }));
  write(repoDir, 'src/orig.ts', 'export const orig = 1;\n');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'base']);
  const base = resolveCommit(repoDir, 'HEAD');

  git(repoDir, ['mv', 'src/orig.ts', 'src/dest.ts']);
  git(repoDir, ['commit', '-m', 'rename file']);
  const oldOid = git(repoDir, ['rev-parse', `${base}:src/orig.ts`]);
  const destOid = git(repoDir, ['rev-parse', 'HEAD:src/dest.ts']);
  const renameGuideV1 = stringifyCompactYaml({
    schemaVersion: 1,
    id: 'ren-1',
    changeId: 'ren-1',
    repo: 'app',
    title: 'Rename orig to dest v1',
    purpose: 'Moves module.',
    comparison: { base },
    pullRequest: { number: 50 },
    entry: 's1',
    refs: {
      mv: {
        kind: 'file',
        change: 'rename',
        before: { path: 'src/orig.ts', mode: '100644', object: oldOid },
        after: { path: 'src/dest.ts', mode: '100644', object: destOid },
      },
    },
    steps: [{ id: 's1', title: 'Move file', refs: ['mv'] }],
  });
  write(repoDir, '.newview/reviews/ren-1.newview.yaml', renameGuideV1);
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'add rename guide v1']);

  // Amend linearly on main (fast-forward unproven boundary!)
  const renameGuideV2 = renameGuideV1.replace('v1', 'v2');
  write(repoDir, '.newview/reviews/ren-1.newview.yaml', renameGuideV2);
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'amend rename guide v2']);

  // Delete guide, then reintroduce IDENTICAL path + blob!
  rmSync(join(repoDir, '.newview/reviews/ren-1.newview.yaml'));
  git(repoDir, ['add', '-A']);
  git(repoDir, ['commit', '-m', 'delete rename guide']);
  write(repoDir, '.newview/reviews/ren-1.newview.yaml', renameGuideV2);
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'reintroduce identical rename guide']);
  const reintroCommit = resolveCommit(repoDir, 'HEAD');

  // Completely replace `src/dest.ts` in a later commit!
  write(repoDir, 'src/dest.ts', 'export const completelyDifferent = 999;\n');
  git(repoDir, ['add', 'src/dest.ts']);
  git(repoDir, ['commit', '-m', 'replace dest.ts completely']);

  const built = buildIndexGeneration({ cwd: repoDir, repoAlias: 'app', cacheRoot });
  const renRecords = built.records.filter(r => r.guideId === 'ren-1');
  assert.equal(renRecords.length, 3, 'Must record v1, v2, AND identical-blob reintroduction after deletion');
  assert.equal(renRecords[2].guideRevision, reintroCommit);
  assert.ok(
    renRecords.every(r => r.boundaryKind === 'first-appearance' && r.boundaryConfidence === 'uncertain' && r.boundaryUnknown),
    'Linear fast-forward amended/reintroduced versions must be labeled first-appearance / uncertain',
  );

  // Query replaced `src/dest.ts` at HEAD -> MUST be `stale`, NEVER `verified`!
  const afterReplace = queryIndex({ repos: [{ alias: 'app', cwd: repoDir }], cacheRoot, path: 'src/dest.ts' });
  assert.ok(afterReplace.matches.length > 0);
  assert.ok(
    afterReplace.matches.every(m => m.resolution === 'stale'),
    `Expected stale after file replacement, got ${JSON.stringify(afterReplace.matches.map(m => m.resolution))}`,
  );

  // 2. Empty non-Git directory mapped as code owner MUST NOT unlock cached prose!
  const emptyDir = join(root, 'not-a-git-repo');
  mkdirSync(emptyDir, { recursive: true });
  const revDir = join(root, 'rev-store');
  mkdirSync(revDir, { recursive: true });
  git(revDir, ['init', '-b', 'main']);
  git(revDir, ['config', 'core.autocrlf', 'false']);
  write(revDir, '.newview/config.yaml', stringifyCompactYaml({
    schemaVersion: 1,
    project: { id: 'sec2', repositories: { secretapp: {}, revstore: {} } },
    repository: { alias: 'revstore', mode: 'reviews', guidesDir: 'guides' },
  }));
  write(revDir, 'guides/s.newview.yaml', stringifyCompactYaml({
    schemaVersion: 1,
    id: 'secret-guide',
    changeId: 'secret-guide',
    repo: 'secretapp',
    title: 'Confidential Payroll Fix',
    purpose: 'Secret explanation text.',
    comparison: { base: 'a'.repeat(40), head: 'b'.repeat(40) },
    entry: 's1',
    steps: [{ id: 's1', title: 'Confidential Step' }],
  }));
  git(revDir, ['add', '.']);
  git(revDir, ['commit', '-m', 'store secret guide']);
  buildIndexGeneration({ cwd: revDir, repoAlias: 'revstore', cacheRoot });
  const spoofedQuery = queryIndex({
    repos: [{ alias: 'revstore', cwd: revDir }],
    codeCwdsByRepo: { secretapp: emptyDir },
    cacheRoot,
    text: 'Payroll',
  });
  assert.equal(spoofedQuery.matches.length, 1);
  assert.equal(spoofedQuery.matches[0].resolution, 'unavailable');
  assert.ok(!spoofedQuery.matches[0].summary.includes('Payroll'), 'Empty non-Git directory must not unlock cached prose');

  // 3. Malformed config sets `historyIncomplete: true` and records skippedScopes in manifest!
  const badCfgDir = join(root, 'bad-cfg');
  mkdirSync(badCfgDir, { recursive: true });
  git(badCfgDir, ['init', '-b', 'main']);
  git(badCfgDir, ['config', 'core.autocrlf', 'false']);
  write(badCfgDir, '.newview/config.yaml', 'schemaVersion: 99\nbroken: [');
  git(badCfgDir, ['add', '.']);
  git(badCfgDir, ['commit', '-m', 'bad config']);
  const badBuilt = buildIndexGeneration({ cwd: badCfgDir, repoAlias: 'bad', cacheRoot });
  assert.equal(badBuilt.manifest.historyIncomplete, true, 'Invalid config must set historyIncomplete: true');
  assert.ok(badBuilt.manifest.skippedScopes.some(s => s.includes('.newview/config.yaml')));

  // 4. CLI `--at <historicalCommit>` keeps branch-tip index and projects boundaryKind/boundaryConfidence/guidePath/prUrl!
  const histDir = join(root, 'hist-cli');
  mkdirSync(histDir, { recursive: true });
  git(histDir, ['init', '-b', 'main']);
  git(histDir, ['config', 'core.autocrlf', 'false']);
  write(histDir, '.newview/config.yaml', stringifyCompactYaml({
    schemaVersion: 1,
    project: { id: 'hist-cli', repositories: { hist: { provider: 'github', webUrl: 'https://github.com/org/hist' } } },
    repository: { alias: 'hist', guidesDir: '.newview/reviews' },
  }));
  write(histDir, 'src/flag.ts', 'export const f = 1;\n');
  git(histDir, ['add', '.']);
  git(histDir, ['commit', '-m', 'base']);
  const hBase = resolveCommit(histDir, 'HEAD');
  write(histDir, 'src/flag.ts', 'export const f = 2;\n');
  git(histDir, ['add', 'src/flag.ts']);
  git(histDir, ['commit', '-m', 'change f']);
  const hb = selectFromGit({ cwd: histDir, repo: 'hist', revision: hBase, side: 'before', path: 'src/flag.ts', firstLine: 1, lastLine: 1 });
  const ha = selectFromGit({ cwd: histDir, repo: 'hist', revision: 'HEAD', side: 'after', path: 'src/flag.ts', firstLine: 1, lastLine: 1 });
  write(histDir, '.newview/reviews/h1.newview.yaml', stringifyCompactYaml({
    schemaVersion: 1,
    id: 'h1',
    changeId: 'h1',
    repo: 'hist',
    title: 'Change flag',
    purpose: 'Updates f.',
    comparison: { base: hBase },
    pullRequest: { number: 88 },
    entry: 's1',
    refs: { r1: { path: 'src/flag.ts', symbol: null, before: { blob: hb.selection.blob, lines: [1, 1], anchor: hb.selection.anchor }, after: { blob: ha.selection.blob, lines: [1, 1], anchor: ha.selection.anchor } } },
    steps: [{ id: 's1', title: 'Set f to 2', refs: ['r1'] }],
  }));
  git(histDir, ['add', '.']);
  // Amend so the guide and code change share one verified squash integration commit (spec/v1/INDEX.md §3, R237)
  git(histDir, ['commit', '--amend', '--no-edit']);
  const histTargetCommit = resolveCommit(histDir, 'HEAD');
  // Later commit shifts and edits src/flag.ts on main
  write(histDir, 'src/flag.ts', '// moved\n// moved\nexport const f = 3;\n');
  git(histDir, ['add', 'src/flag.ts']);
  git(histDir, ['commit', '-m', 'later change on main']);

  const cliEnv = { ...process.env, XDG_CACHE_HOME: join(root, 'cli-cache-r2'), LOCALAPPDATA: join(root, 'cli-cache-r2') };
  const bRes = spawnSync(process.execPath, [CLI_BIN, 'index', 'build', '--json'], { cwd: histDir, env: cliEnv, encoding: 'utf8' });
  assert.equal(bRes.status, 0, bRes.stdout);

  const qHist = spawnSync(
    process.execPath,
    [CLI_BIN, 'index', 'query', '--at', histTargetCommit, '--path', 'src/flag.ts', '--line', '1', '--json'],
    { cwd: histDir, env: cliEnv, encoding: 'utf8' },
  );
  assert.equal(qHist.status, 0, qHist.stdout);
  const qHistJson = JSON.parse(qHist.stdout);
  assert.equal(qHistJson.status, 'ok', qHist.stdout);
  assert.equal(qHistJson.data.matches.length, 1);
  assert.equal(qHistJson.data.matches[0].resolution, 'verified');
  assert.equal(qHistJson.data.matches[0].target.codeRevision, histTargetCommit);
  assert.equal(qHistJson.data.matches[0].target.guidePath, '.newview/reviews/h1.newview.yaml');
  assert.equal(qHistJson.data.matches[0].target.boundaryKind, 'integrated');
  assert.equal(qHistJson.data.matches[0].target.boundaryConfidence, 'verified');
  assert.equal(qHistJson.data.matches[0].target.prUrl, 'https://github.com/org/hist/pull/88');

  // 5. `--path a.ts --symbol demo --line 1` MUST be rejected before touching index (IDX-12)!
  assert.ok(validateIndexQuerySelectors({ repos: [], path: 'a.ts', symbol: 'demo', line: 1 }));
  const badSel = spawnSync(
    process.execPath,
    [CLI_BIN, 'index', 'query', '--path', 'src/flag.ts', '--symbol', 'f', '--line', '1', '--json'],
    { cwd: histDir, env: cliEnv, encoding: 'utf8' },
  );
  assert.equal(badSel.status, 2);
  const badSelJson = JSON.parse(badSel.stdout);
  assert.equal(badSelJson.status, 'input-error');
});

test('Wave 2 index hardening: remote-only prUrl derivation, leading-dash ref rejection, unmounted-drive prune guard, and corrupt generation rename-aside', t => {
  const root = mkdtempSync(join(tmpdir(), 'nv-idx-w2-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cacheRoot = join(root, 'cache');

  // 1. Remote-only SSH SCP & GitLab HTTPS config derives prUrl via @newview/core resolveProviderReviewUrl
  const repoDir = join(root, 'remote-only-repo');
  mkdirSync(repoDir, { recursive: true });
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'core.autocrlf', 'false']);
  write(
    repoDir,
    '.newview/config.yaml',
    stringifyCompactYaml({
      schemaVersion: 1,
      project: {
        id: 'remote-url-proj',
        repositories: {
          api: { remote: 'git@github.com:acme/remote-api.git' },
          gl: { remote: 'https://gitlab.example.com/group/sub/gl-svc.git' },
        },
      },
      repository: { alias: 'api', guidesDir: '.newview/reviews' },
    }),
  );
  write(repoDir, 'src/index.ts', 'export const v = 1;\n');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'base']);
  const base = resolveCommit(repoDir, 'HEAD');

  write(repoDir, 'src/index.ts', 'export const v = 2;\n');
  git(repoDir, ['add', 'src/index.ts']);
  git(repoDir, ['commit', '-m', 'update v']);
  const sb = selectFromGit({ cwd: repoDir, repo: 'api', revision: base, side: 'before', path: 'src/index.ts', firstLine: 1, lastLine: 1 });
  const sa = selectFromGit({ cwd: repoDir, repo: 'api', revision: 'HEAD', side: 'after', path: 'src/index.ts', firstLine: 1, lastLine: 1 });
  write(
    repoDir,
    '.newview/reviews/ssh-pr.newview.yaml',
    stringifyCompactYaml({
      schemaVersion: 1,
      id: 'ssh-pr',
      changeId: 'ssh-pr',
      repo: 'api',
      title: 'SSH remote PR URL test',
      purpose: 'Verify prUrl from SSH remote without webUrl.',
      comparison: { base },
      pullRequest: { number: 77 },
      entry: 's1',
      refs: {
        r1: {
          path: 'src/index.ts',
          symbol: null,
          before: { blob: sb.selection.blob, lines: [1, 1], anchor: sb.selection.anchor },
          after: { blob: sa.selection.blob, lines: [1, 1], anchor: sa.selection.anchor },
        },
      },
      steps: [{ id: 's1', title: 'Update v', refs: ['r1'] }],
    }),
  );
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '--amend', '--no-edit']);

  const built = buildIndexGeneration({ cwd: repoDir, repoAlias: 'api', cacheRoot });
  assert.equal(built.records.length, 1);
  assert.equal(built.records[0].prUrl, 'https://github.com/acme/remote-api/pull/77');

  const textRes = queryIndex({
    repos: [{ cwd: repoDir, alias: 'api' }],
    text: 'SSH remote',
    cacheRoot,
  });
  assert.equal(textRes.matches.length, 1);
  assert.equal(textRes.matches[0].target.prUrl, 'https://github.com/acme/remote-api/pull/77');

  // 2. Leading `-` option injection on headRef is rejected cleanly
  assert.equal(resolveCanonicalRepoIdentity({ cwd: repoDir, headRef: '--all' }), null);
  const badRefQuery = queryIndex({
    repos: [{ cwd: repoDir, alias: 'api', headRef: '--reverse' }],
    text: 'SSH remote',
    cacheRoot,
  });
  assert.equal(badRefQuery.historyIncomplete, true);
  assert.ok(badRefQuery.diagnostics.some(d => d.code === 'index.tip-unavailable'));

  // 3. Corrupt generation directory is atomically renamed aside and replaced by publishGenerationAtomically
  const partDir = partitionDirForRepo('corrupt-proj', 'api', join(repoDir, '.git'), cacheRoot);
  const baseManifestFields = {
    formatVersion: INDEX_CACHE_FORMAT_VERSION,
    tokenizerVersion: INDEX_TOKENIZER_VERSION,
    storageMode: 'code',
    guidesDir: '.newview/reviews',
    createdAt: new Date().toISOString(),
    firstParentCount: 1,
    historyIncomplete: false,
    oldestVerifiedCommit: 'a'.repeat(40),
    guideCount: 0,
    distinctBlobCount: 0,
    skippedScopes: [],
    skippedSecretPaths: [],
    diagnostics: [],
  };
  const firstMan = publishGenerationAtomically({
    partitionDir: partDir,
    manifestInput: {
      ...baseManifestFields,
      projectId: 'corrupt-proj',
      storageAlias: 'api',
      commonGitDir: join(repoDir, '.git'),
      tip: 'a'.repeat(40),
    },
    recordsJson: '[]\n',
    minisearchJson: '{"documentCount":0}\n',
  });
  // Corrupt the published records.json and re-publish the exact same generationKey
  writeFileSync(join(partDir, `gen-${firstMan.generationKey}`, 'records.json'), '{corrupted', 'utf8');
  const republished = publishGenerationAtomically({
    partitionDir: partDir,
    manifestInput: {
      ...baseManifestFields,
      projectId: 'corrupt-proj',
      storageAlias: 'api',
      commonGitDir: join(repoDir, '.git'),
      tip: 'a'.repeat(40),
    },
    recordsJson: '[]\n',
    minisearchJson: '{"documentCount":0}\n',
  });
  assert.equal(republished.generationKey, firstMan.generationKey);
  assert.equal(readFileSync(join(partDir, `gen-${republished.generationKey}`, 'records.json'), 'utf8'), '[]\n');

  // 4. Safe prune guard preserves cached partitions for unmounted drives while pruning deleted local repos
  const unmountedCache = join(root, 'unmounted-cache');
  const unmountedPosixPart = join(unmountedCache, 'part-unmounted-posix');
  publishGenerationAtomically({
    partitionDir: unmountedPosixPart,
    manifestInput: {
      ...baseManifestFields,
      projectId: 'ext-proj',
      storageAlias: 'ext',
      commonGitDir: '/Volumes/UnmountedExternalSSD-NewviewTest/work/repo/.git',
      tip: 'b'.repeat(40),
    },
    recordsJson: '[]\n',
    minisearchJson: '{"documentCount":0}\n',
  });

  const unmountedUncPart = join(unmountedCache, 'part-unmounted-unc');
  publishGenerationAtomically({
    partitionDir: unmountedUncPart,
    manifestInput: {
      ...baseManifestFields,
      projectId: 'unc-proj',
      storageAlias: 'unc',
      commonGitDir: '\\\\unmounted-newview-test.invalid\\share\\repo\\.git',
      tip: 'd'.repeat(40),
    },
    recordsJson: '[]\n',
    minisearchJson: '{"documentCount":0}\n',
  });

  const deletedLocalGitDir = join(root, 'deleted-local-repo', '.git');
  const deletedPart = join(unmountedCache, 'part-deleted-local');
  publishGenerationAtomically({
    partitionDir: deletedPart,
    manifestInput: {
      ...baseManifestFields,
      projectId: 'del-proj',
      storageAlias: 'del',
      commonGitDir: deletedLocalGitDir,
      tip: 'c'.repeat(40),
    },
    recordsJson: '[]\n',
    minisearchJson: '{"documentCount":0}\n',
  });

  const pruneRes = pruneIndexCache(unmountedCache);
  assert.equal(pruneRes.removedPartitions, 1, 'Only the deleted local volume partition should be pruned');
  assert.equal(existsSync(unmountedPosixPart), true, 'Unmounted POSIX volume partition MUST be preserved');
  assert.equal(existsSync(unmountedUncPart), true, 'Unmounted UNC share partition MUST be preserved');
  assert.equal(existsSync(deletedPart), false, 'Deleted local repo partition should be pruned');
});
