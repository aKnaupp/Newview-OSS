import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { loadV1 } from '@newview/core';
import { readBlobBytes, resolveCommit } from '@newview/git';
import { isAllowedSpdxLicense } from '../scripts/generate-notices.mjs';
import {
  appendSelectionToGuideYaml,
  buildVerifiedTextRef,
  buildWholeFileRef,
  checkStepReachabilityInYaml,
  createGuideSkeletonYaml,
  inspectAfterToBeforeMapping,
  materializeSnapshotPair,
  reorderGuideStepsYaml,
  selectionIntersectsNetDiff,
  SnapshotRegistry,
} from '../packages/engine/dist/index.js';
import { fixtureGitEnv } from './support/git-env.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    env: {
      ...fixtureGitEnv(),
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'author@example.test',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'author@example.test',
    },
    encoding: 'utf8',
  }).trim();
}

function writeRepoFile(cwd, rel, content) {
  const abs = join(cwd, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content);
}

test('R402: generate-notices SPDX allowlist accepts strictly OSI-approved permissive licenses (no CC-BY-4.0 exception)', () => {
  for (const ok of [
    'MIT',
    'ISC',
    'Apache-2.0',
    'apache-2.0',
    'BSD-2-Clause',
    'BSD-3-Clause',
    '0BSD',
    'BlueOak-1.0.0',
    'MIT OR GPL-3.0-only',
    '(Apache-2.0 OR BSD-3-Clause) AND MIT',
    'Apache-2.0 WITH LLVM-exception',
  ]) {
    assert.equal(isAllowedSpdxLicense(ok), true, `Expected "${ok}" to be allowed`);
  }
  assert.equal(isAllowedSpdxLicense('CC-BY-4.0', '@vscode/codicons'), false);
  assert.equal(isAllowedSpdxLicense('CC-BY-4.0', 'some-code-dep'), false);
  assert.equal(isAllowedSpdxLicense('CC-BY-4.0'), false);
  for (const bad of [
    '',
    'UNLICENSED',
    'BUSL-1.1',
    'GPL-3.0-only',
    'AGPL-3.0-or-later',
    'LGPL-2.1-only',
    'SSPL-1.0',
    'Elastic-2.0',
    'SEE LICENSE IN LICENSE.md',
    'MIT AND GPL-3.0-only',
    'MIT OR',
    '(MIT',
  ]) {
    assert.equal(isAllowedSpdxLicense(bad), false, `Expected "${bad}" to be rejected`);
  }
});

test('R001-R009, R401: CI, release hardening, README order, self-contained @newview/cli manifest, and brand icon', () => {
  // R001: CODEOWNERS protects .github workflows and verification scripts
  const codeowners = readFileSync(join(repoRoot, '.github/CODEOWNERS'), 'utf8');
  assert.match(codeowners, /\/\.github\//);
  assert.match(codeowners, /discover-merge-queue\.mjs/);
  assert.match(codeowners, /verify-hub-bundle\.mjs/);

  // R009 & R401: CI checks THIRD_PARTY_NOTICES diff, Hub tarball smoke tests, and non-empty manifest
  const ciYml = readFileSync(join(repoRoot, '.github/workflows/ci.yml'), 'utf8');
  assert.match(ciYml, /git diff --exit-code THIRD_PARTY_NOTICES\.txt/);
  assert.match(ciYml, /verify-hub-bundle\.mjs/);
  assert.match(ciYml, /\[ ! -s "\$MANIFEST_FILE" \]/);

  // R002-R008: Release workflow isolates build vs attest-publish, checks ancestry, handles empty release, uses OIDC provenance
  const relYml = readFileSync(join(repoRoot, '.github/workflows/release.yml'), 'utf8');
  assert.match(relYml, /concurrency:/);
  assert.match(relYml, /attest-publish:/);
  assert.match(relYml, /environment:\s*release/);
  assert.match(relYml, /git merge-base --is-ancestor/);
  assert.match(relYml, /gh release upload/);
  assert.match(relYml, /asset_exists == 'false'/);
  assert.match(relYml, /scripts\/verify-hub-bundle\.mjs/);
  assert.match(relYml, /npm publish "\$TGZ_ABS_PATH" --access public --provenance/);

  // R009: README builds before notices
  const readme = readFileSync(join(repoRoot, 'README.md'), 'utf8');
  assert.ok(readme.indexOf('npm run build') < readme.indexOf('npm run notices'));

  // Self-contained @newview/cli manifest: zero runtime dependencies, ships Hub & ESM worker bundles, excludes testing.js
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'packages/cli/package.json'), 'utf8'));
  assert.equal(pkg.dependencies, undefined, '@newview/cli must ship with zero runtime dependencies');
  assert.equal(pkg.bin.newview, './dist/cli.js');
  assert.ok(pkg.files.includes('README.md'));
  assert.ok(pkg.files.includes('dist/index.d.ts'));
  assert.ok(!pkg.files.includes('dist/hub/*.d.ts'));
  assert.ok(!pkg.files.includes('dist/testing.js'));
  assert.ok(pkg.files.includes('dist/newviewWorker.js'));
  assert.ok(pkg.files.includes('dist/chunk-*.js'));
  assert.ok(pkg.files.includes('dist/o200kTokenizer.cjs'));
  assert.ok(pkg.files.includes('dist/hub-web'));
  assert.ok(pkg.files.includes('THIRD_PARTY_NOTICES.txt'));

  // Newview brand SVG icon in @newview/ui uses 24x24 currentColor geometry
  const iconSvg = readFileSync(join(repoRoot, 'packages/ui/src/assets/newview-icon.svg'), 'utf8');
  assert.match(iconSvg, /viewBox="0 0 24 24"/);
  assert.match(iconSvg, /M5\.5 2\.75H3v18\.5h2\.5/);
  assert.match(iconSvg, /currentColor/);
});

test('R-SKILL-SELF-CONTAINED: newview-author skill ships a self-contained v1 guide format reference with valid example', () => {
  const skillText = readFileSync(join(repoRoot, 'skills/newview-author/SKILL.md'), 'utf8');
  assert.match(skillText, /references\/guide-format\.md/);
  const refPath = join(repoRoot, 'skills/newview-author/references/guide-format.md');
  assert.equal(existsSync(refPath), true);
  const refText = readFileSync(refPath, 'utf8');
  assert.match(refText, /schemaVersion: 1/);
  assert.match(refText, /newview select/);
  assert.match(refText, /newview check/);

  // Extract worked example YAML block and validate it with loadV1!
  const yamlMatch = /## 6\. Complete Minimal Worked Example[\s\S]*?```yaml\r?\n([\s\S]*?)```/.exec(refText);
  assert.ok(yamlMatch, 'Expected complete worked YAML example in guide-format.md');
  const parsed = loadV1('guide', yamlMatch[1]);
  assert.equal(parsed.id, 'retry-limit');
});

test('R268, R272, R273, R274, R276, R277, R278, R280, R282, R283, R320: Authoring core fixes and invariants', t => {
  const dir = mkdtempSync(join(tmpdir(), 'newview-w6-auth-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, ['init', '--quiet', '-b', 'feat/only-branch']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  writeRepoFile(dir, 'src/bom.ts', Buffer.from('\uFEFFconst a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;\nconst e = 5;\nconst f = 6;\n', 'utf8'));
  writeRepoFile(dir, 'src/old-name.ts', 'export const renameMe = 1;\nexport const stayOne = 2;\nexport const stayTwo = 3;\nexport const stayThree = 4;\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'base commit']);
  const baseCommit = resolveCommit(dir, 'HEAD');

  // R274: When baseRef ('main') does not exist and only branch is HEAD, refuse silently falling back to HEAD!
  assert.throws(
    () => createGuideSkeletonYaml({ cwd: dir, id: 'g1', title: 'T', purpose: 'P', baseRef: 'main' }),
    /distinct from HEAD|baseBranch/i,
  );

  // Create main at baseCommit and commit changes on feat/only-branch
  git(dir, ['branch', 'main', baseCommit]);
  writeRepoFile(dir, 'src/bom.ts', Buffer.from('\uFEFFconst a = 10;\nconst b = 20;\nconst c = 3;\nconst d = 40;\nconst e = 50;\nconst f = 6;\n', 'utf8'));
  git(dir, ['mv', 'src/old-name.ts', 'src/new-name.ts']);
  writeRepoFile(dir, 'src/new-name.ts', 'export const renameMe = 2;\nexport const stayOne = 2;\nexport const stayTwo = 3;\nexport const stayThree = 4;\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'feat changes']);
  const headCommit = resolveCommit(dir, 'HEAD');

  // R272: Inspect selection spanning TWO ambiguous multi-line replacement hunks + unchanged line 3!
  const beforeBytes = readBlobBytes(dir, git(dir, ['rev-parse', `${baseCommit}:src/bom.ts`]));
  const afterBytes = readBlobBytes(dir, git(dir, ['rev-parse', `${headCommit}:src/bom.ts`]));
  const insp = inspectAfterToBeforeMapping(dir, beforeBytes, afterBytes, 2, 4);
  assert.equal(insp.range, null);
  assert.equal(insp.ambiguousPartialHunks.length, 2, 'Must report BOTH ambiguous partial replacement hunks');
  assert.deepEqual(insp.unambiguousBeforeLines, [3], 'Must preserve unambiguous context line 3');

  // R278: selectionIntersectsNetDiff distinguishes unchanged line 6 vs changed line 1, and role:'context' is emitted!
  assert.equal(selectionIntersectsNetDiff(dir, beforeBytes, afterBytes, 6, 6), false);
  assert.equal(selectionIntersectsNetDiff(dir, beforeBytes, afterBytes, 1, 1), true);
  const ctxRef = buildVerifiedTextRef({
    cwd: dir,
    repoAlias: 'app',
    baseRef: baseCommit,
    role: 'context',
    path: 'src/bom.ts',
    firstLine: 6,
    lastLine: 6,
    symbol: null,
  });
  assert.equal(ctxRef.role, 'context');

  // R320: sourceBlobOid preserves UTF-8 BOM byte-for-byte directly from Git blob!
  const headBomOid = git(dir, ['rev-parse', `${headCommit}:src/bom.ts`]);
  const bomRef = buildVerifiedTextRef({
    cwd: dir,
    repoAlias: 'app',
    baseRef: baseCommit,
    sourceBlobOid: headBomOid,
    path: 'src/bom.ts',
    firstLine: 1,
    lastLine: 2,
    symbol: null,
  });
  assert.equal(bomRef.after.blob, headBomOid);

  // R277: Lightweight rename lookup resolves `src/new-name.ts` -> `before.path = 'src/old-name.ts'`!
  const renamedRef = buildVerifiedTextRef({
    cwd: dir,
    repoAlias: 'app',
    baseRef: baseCommit,
    path: 'src/new-name.ts',
    firstLine: 1,
    lastLine: 1,
    symbol: null,
  });
  assert.equal(renamedRef.before.path, 'src/old-name.ts');
  assert.equal(renamedRef.after.path, 'src/new-name.ts');

  // R273 & R276: Staged mode hashes staged blob instead of modified worktree, and Restricted Mode rejects untracked worktree!
  writeRepoFile(dir, 'src/staged.txt', 'v1-staged\n');
  git(dir, ['add', 'src/staged.txt']);
  const stagedOid = git(dir, ['rev-parse', ':src/staged.txt']);
  writeRepoFile(dir, 'src/staged.txt', 'v2-worktree-unsaved\r\n');
  const wholeStaged = buildWholeFileRef(dir, baseCommit, 'src/staged.txt', 'staged', false);
  assert.equal(wholeStaged.after.object, stagedOid);

  writeRepoFile(dir, 'src/untracked.txt', 'hello\r\n');
  assert.throws(
    () => buildWholeFileRef(dir, baseCommit, 'src/untracked.txt', 'worktree', false),
    /Restricted Mode/i,
  );
  assert.throws(
    () =>
      buildVerifiedTextRef({
        cwd: dir,
        repoAlias: 'app',
        baseRef: baseCommit,
        useWorktree: true,
        allowCleanFilter: false,
        path: 'src/untracked.txt',
        firstLine: 1,
        lastLine: 1,
        symbol: null,
      }),
    /Restricted Mode/i,
  );

  // R268: SnapshotRegistry & materializeSnapshotPair record explicit side & scope!
  const snaps = new SnapshotRegistry();
  const pair = materializeSnapshotPair(
    { scheme: 'newview-git', project: 'p', alias: 'app', cwd: dir, commit: baseCommit, path: 'src/bom.ts', blob: git(dir, ['rev-parse', `${baseCommit}:src/bom.ts`]) },
    { scheme: 'newview-git', project: 'p', alias: 'app', cwd: dir, commit: headCommit, path: 'src/bom.ts', blob: headBomOid, isDraftBytes: true, bytes: afterBytes },
    snaps,
  );
  const bRec = snaps.resolveUriString(pair.beforeUri);
  const aRec = snaps.resolveUriString(pair.afterUri);
  assert.equal(bRec.side, 'before');
  assert.equal(bRec.scope, 'commit');
  assert.equal(aRec.side, 'after');
  assert.equal(aRec.scope, 'draft');

  // R264, R280, R282, R283: Step reachability, createNewStep:false error, entry invariant on reorder, comment preservation!
  const terminalGuide = [
    'schemaVersion: 1',
    'id: term-test',
    'changeId: term-test',
    'repo: app',
    'title: Terminal test',
    'purpose: Test insertion before terminal step and reordering.',
    `comparison: { base: "${baseCommit}" }`,
    'entry: s1',
    'flows:',
    '  - id: f1',
    '    title: Flow 1',
    '    steps: [s1, s2]',
    'refs:',
    `  r1: ${JSON.stringify(bomRef)}`,
    'steps:',
    '  # comment belonging to s1',
    '  - id: s1',
    '    title: First step',
    '    # comment on refs key',
    '    refs:',
    '      - r1',
    '  - id: s2',
    '    title: Terminal step',
    '    outcome: Done',
    '',
  ].join('\n');

  // R264: Targeting missing step with createNewStep:false throws!
  assert.throws(
    () =>
      appendSelectionToGuideYaml(terminalGuide, {
        refId: 'r2',
        refValue: ctxRef,
        stepId: 'missing-step',
        createNewStep: false,
      }),
    /no longer exists/i,
  );

  // R283: Promoting refs -> content preserves the `# comment on refs key` comment!
  const promoted = appendSelectionToGuideYaml(terminalGuide, {
    refId: 'r2',
    refValue: ctxRef,
    stepId: 's1',
    createNewStep: false,
    proseBefore: 'Explain context',
  });
  assert.match(promoted, /# comment on refs key/);

  // R280: Adding a new step to flow ending in terminal `s2` inserts BEFORE `s2` so new step is reachable!
  const withNew = appendSelectionToGuideYaml(terminalGuide, {
    refId: 'r2',
    refValue: ctxRef,
    stepId: 's-mid',
    createNewStep: true,
    targetFlowId: 'f1',
    newStepTitle: 'Middle step',
  });
  const reach = checkStepReachabilityInYaml(withNew, 's-mid');
  assert.equal(reach.reachable, true, 'New step inserted into flow ending in terminal step must stay reachable');
  const parsedWithNew = loadV1('guide', withNew);
  assert.deepEqual(parsedWithNew.flows[0].steps, ['s1', 's-mid', 's2']);

  // R282: Reordering `s-mid` up to position 0 of first flow updates `entry` to `s-mid` and stays valid!
  const reorderedFlow = reorderGuideStepsYaml(withNew, { stepId: 's-mid', direction: 'up', flowId: 'f1' });
  const parsedReorderedFlow = loadV1('guide', reorderedFlow);
  assert.equal(parsedReorderedFlow.entry, 's-mid');
  assert.deepEqual(parsedReorderedFlow.flows[0].steps, ['s-mid', 's1', 's2']);

  // R282: Reordering a terminal step (`s2` with `outcome`) above `s1` would orphan `s1` -> MUST throw!
  assert.throws(
    () => reorderGuideStepsYaml(terminalGuide, { stepId: 's2', direction: 'up', flowId: 'f1' }),
    /unreachable/i,
  );

  // R283: Swapping index 0 down keeps `# comment belonging to s1` attached to `s1` (not stuck on slot 0)!
  const noFlowGuide = [
    'schemaVersion: 1',
    'id: cmt-reorder',
    'changeId: cmt-reorder',
    'repo: app',
    'title: Reorder comment',
    'purpose: Keep step 0 comment traveling with step 0.',
    `comparison: { base: "${baseCommit}" }`,
    'entry: s1',
    'steps:',
    '  # comment belonging to s1',
    '  - id: s1',
    '    title: Step 1',
    '  - id: s2',
    '    title: Step 2',
    '',
  ].join('\n');
  const swapped = reorderGuideStepsYaml(noFlowGuide, { stepId: 's1', direction: 'down' });
  const parsedSwapped = loadV1('guide', swapped);
  assert.equal(parsedSwapped.entry, 's2');
  const idxS2 = swapped.indexOf('id: s2');
  const idxCmt = swapped.indexOf('# comment belonging to s1');
  const idxS1 = swapped.indexOf('id: s1');
  assert.ok(idxS2 < idxCmt && idxCmt < idxS1, 'Comment for s1 must travel with s1 after moving down from index 0');
});
