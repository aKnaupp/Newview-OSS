import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { digestLines, gitBlobOid, stringifyCompactYaml, validateCliResult } from '../packages/core/dist/index.js';
import { readTreeEntry, resolveHistoricalCodeRevisionForGuide, resolveTargetBranchInfo } from '../packages/git/dist/index.js';
import { buildIndexGeneration, INDEX_CACHE_FORMAT_VERSION, pruneIndexCache, queryIndex } from '../packages/index/dist/index.js';
import { runCli } from '../packages/cli/dist/index.js';
import {
  buildWalkthroughViewModel,
  ReviewSessionState,
  SnapshotRegistry,
} from '../packages/engine/dist/index.js';
import { fixtureGitEnv } from './support/git-env.mjs';

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: fixtureGitEnv(),
  }).trim();
}

function initRepo(dir, branch = 'main') {
  git(dir, ['init', '-b', branch]);
  git(dir, ['config', 'user.name', 'Test User']);
  git(dir, ['config', 'user.email', 'test@example.com']);
}

function commitAll(dir, msg) {
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', msg]);
  return git(dir, ['rev-parse', 'HEAD']);
}

function makeSimpleGuide({ id, repo = 'app', base, head, filePath, beforeText, afterText, extra = {} }) {
  const beforeBlob = beforeText !== undefined ? gitBlobOid(Buffer.from(beforeText, 'utf8')) : null;
  const afterBlob = afterText !== undefined ? gitBlobOid(Buffer.from(afterText, 'utf8')) : null;
  return stringifyCompactYaml({
    schemaVersion: 1,
    id,
    changeId: id,
    repo,
    title: `Guide ${id}`,
    purpose: `Explain ${id}.`,
    comparison: { base, ...(head ? { head } : {}) },
    entry: 's1',
    steps: [{ id: 's1', title: `Step ${id}`, body: `Details for ${id}.`, refs: ['r1'] }],
    refs: {
      r1: {
        path: filePath,
        symbol: null,
        before: beforeBlob
          ? { blob: beforeBlob, lines: [1, 1], anchor: { algorithm: 'lines-v1', digest: digestLines([beforeText]) } }
          : null,
        after: afterBlob
          ? { blob: afterBlob, lines: [1, 1], anchor: { algorithm: 'lines-v1', digest: digestLines([afterText]) } }
          : null,
      },
    },
    ...extra,
  });
}

test('Stage 5 N115/R252/R254/N095/N096/N098/N097/N295: index cross-file fix, squash+head, diffMerges, pure rename, rebase-merge uncertain, safe prune', () => {
  const root = mkdtempSync(join(tmpdir(), 'nv-s5-index-'));
  const dir = join(root, 'repo');
  const cacheRoot = join(root, 'cache', 'v2');
  const foreignV1 = join(root, 'cache', 'v1');
  try {
    mkdirSync(dir, { recursive: true });
    mkdirSync(foreignV1, { recursive: true });
    writeFileSync(join(foreignV1, 'sentinel.txt'), 'do-not-delete', 'utf8');

    initRepo(dir);
    mkdirSync(join(dir, '.newview', 'reviews'), { recursive: true });
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(
      join(dir, '.newview', 'config.yaml'),
      stringifyCompactYaml({
        schemaVersion: 1,
        project: { id: 'acme', repositories: { app: {} } },
        repository: { alias: 'app' },
      }),
      'utf8',
    );
    writeFileSync(join(dir, 'src', 'a.ts'), 'export const shared = 1;\n', 'utf8');
    writeFileSync(join(dir, 'src', 'b.ts'), 'export const shared = 1;\n', 'utf8');
    const baseSha = commitAll(dir, 'init');

    // 1. Squash commit editing ONLY src/b.ts with pinned comparison.head (R254 S6) & identical line in src/a.ts (N115)
    git(dir, ['checkout', '-b', 'feat-b']);
    writeFileSync(join(dir, 'src', 'b.ts'), 'export const shared = 2;\n', 'utf8');
    const featBHead = commitAll(dir, 'feat b code');
    git(dir, ['checkout', 'main']);
    writeFileSync(join(dir, 'src', 'b.ts'), 'export const shared = 2;\n', 'utf8');
    writeFileSync(
      join(dir, '.newview', 'reviews', 'g-b.newview.yaml'),
      makeSimpleGuide({
        id: 'g-b',
        base: baseSha,
        head: featBHead,
        filePath: 'src/b.ts',
        beforeText: 'export const shared = 1;\n',
        afterText: 'export const shared = 2;\n',
      }),
      'utf8',
    );
    const squashB = commitAll(dir, 'squash b with guide');

    // 2. Pure rename of guide file (R236 & N098): `(guideRevision, guidePath)` must stay readable!
    git(dir, ['mv', '.newview/reviews/g-b.newview.yaml', '.newview/reviews/g-b-renamed.newview.yaml']);
    const renameCommit = commitAll(dir, 'pure rename guide');

    // 3. Rebase-merge where c1 adds src/new.ts and c2 adds ONLY guide (R237 V1 -> must be first-appearance/uncertain!)
    writeFileSync(join(dir, 'src', 'new.ts'), 'export const fresh = 1;\n', 'utf8');
    const c1New = commitAll(dir, 'add src/new.ts alone');
    writeFileSync(
      join(dir, '.newview', 'reviews', 'g-rebase.newview.yaml'),
      makeSimpleGuide({
        id: 'g-rebase',
        base: renameCommit,
        filePath: 'src/new.ts',
        afterText: 'export const fresh = 1;\n',
      }),
      'utf8',
    );
    commitAll(dir, 'add guide alone after code');

    // 4. Merge commit under hostile repo-local `log.diffMerges=combined` (N095/R233)
    git(dir, ['config', 'log.diffMerges', 'combined']);
    git(dir, ['checkout', '-b', 'feat-merge']);
    writeFileSync(join(dir, 'src', 'm.ts'), 'export const merged = 1;\n', 'utf8');
    writeFileSync(
      join(dir, '.newview', 'reviews', 'g-merge.newview.yaml'),
      makeSimpleGuide({
        id: 'g-merge',
        base: c1New,
        filePath: 'src/m.ts',
        afterText: 'export const merged = 1;\n',
      }),
      'utf8',
    );
    commitAll(dir, 'feat merge branch');
    git(dir, ['checkout', 'main']);
    git(dir, ['merge', '--no-ff', '-m', 'merge feat-merge', 'feat-merge']);
    const tipSha = git(dir, ['rev-parse', 'HEAD']);

    // Build index
    assert.equal(INDEX_CACHE_FORMAT_VERSION, 3);
    const built = buildIndexGeneration({ cwd: dir, headRef: tipSha, cacheRoot });

    // N095: merge commit guide MUST be indexed despite `log.diffMerges=combined`!
    const recMerge = built.records.find(r => r.guideId === 'g-merge');
    assert.ok(recMerge, 'merge-commit guide must be discovered under log.diffMerges=combined');
    assert.equal(recMerge.boundaryKind, 'integrated');

    // N098/R236: pure rename keeps `integrationCommit === squashB` (integrated/verified) AND readable `(guideRevision, path)`!
    const recB = built.records.find(r => r.guideId === 'g-b');
    assert.ok(recB);
    assert.equal(recB.boundaryKind, 'integrated');
    assert.equal(recB.boundaryConfidence, 'verified');
    assert.equal(recB.integrationCommit, squashB);
    assert.equal(recB.path, '.newview/reviews/g-b-renamed.newview.yaml');
    assert.equal(recB.guideRevision, renameCommit);
    assert.ok(readTreeEntry(dir, recB.guideRevision, recB.path), '(guideRevision, path) must exist in Git!');

    // R237 V1: separate guide-only commit after code MUST be first-appearance/uncertain!
    const recRebase = built.records.find(r => r.guideId === 'g-rebase');
    assert.ok(recRebase);
    assert.equal(recRebase.boundaryKind, 'first-appearance');
    assert.equal(recRebase.boundaryConfidence, 'uncertain');

    // N115: querying `src/a.ts:1` (identical text `export const shared = 1;`) MUST NOT match `g-b` from `src/b.ts`!
    const crossFile = queryIndex({
      repos: [{ alias: 'app', cwd: dir, headRef: tipSha }],
      cacheRoot,
      path: 'src/a.ts',
      line: 1,
    });
    assert.equal(crossFile.matches.length, 0, `N115 cross-file false hit: ${JSON.stringify(crossFile.matches)}`);

    // R254 S6: querying `src/b.ts:1` on squash commit with pinned `comparison.head` MUST return verified hit!
    const pinnedSquash = queryIndex({
      repos: [{ alias: 'app', cwd: dir, headRef: tipSha }],
      cacheRoot,
      path: 'src/b.ts',
      line: 1,
    });
    assert.equal(pinnedSquash.matches.length, 1, JSON.stringify(pinnedSquash));
    assert.equal(pinnedSquash.matches[0].target.guide, 'g-b');
    assert.equal(pinnedSquash.matches[0].resolution, 'verified');

    // R314/N300: CLI `index build` / `index query` defaults to integration branch even from a feature branch!
    git(dir, ['checkout', '-b', 'local-feature']);
    writeFileSync(join(dir, 'src', 'local.ts'), 'export const unmerged = 1;\n', 'utf8');
    commitAll(dir, 'unmerged feature commit');
    const cliBuild = runCli(['index', 'build', '--cache-root', cacheRoot, '--json'], dir);
    assert.equal(cliBuild.exitCode, 0, JSON.stringify(cliBuild));
    assert.equal(cliBuild.data.generations[0].tip, tipSha, 'CLI index build must default to main, not feature HEAD');
    const cliQuery = runCli(['index', 'query', '--path', 'src/b.ts', '--line', '1', '--cache-root', cacheRoot, '--json'], dir);
    assert.equal(cliQuery.exitCode, 0, JSON.stringify(cliQuery));
    assert.equal(cliQuery.data.matches.length, 1);
    assert.equal(validateCliResult(cliQuery), true);

    // 04-decisiones.md:282-283: `newview index prune` works AND NEVER deletes sibling `v1` dir!
    const cliPrune = runCli(['index', 'prune', '--cache-root', cacheRoot, '--keep', '5', '--json'], dir);
    assert.equal(cliPrune.exitCode, 0, JSON.stringify(cliPrune));
    assert.equal(validateCliResult(cliPrune), true);
    assert.equal(existsSync(join(foreignV1, 'sentinel.txt')), true, 'pruneIndexCache must NEVER delete sibling v1 directory!');
    pruneIndexCache(cacheRoot, { keepLatest: 5 });
    assert.equal(existsSync(join(foreignV1, 'sentinel.txt')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Stage 5 N303/D06 & N304/D08 & R356: remote target preferred, diverged warning, fast-forward/rebase integrated view & typo fix', () => {
  const root = mkdtempSync(join(tmpdir(), 'nv-s5-model-'));
  const bareOrigin = join(root, 'origin.git');
  const dir = join(root, 'clone');
  try {
    mkdirSync(bareOrigin, { recursive: true });
    git(bareOrigin, ['init', '--bare', '-b', 'main']);

    git(root, ['clone', bareOrigin, dir]);
    git(dir, ['config', 'user.name', 'Test User']);
    git(dir, ['config', 'user.email', 'test@example.com']);
    mkdirSync(join(dir, '.newview', 'reviews'), { recursive: true });
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src', 'app.ts'), 'export const a = 1;\n', 'utf8');
    const c0 = commitAll(dir, 'initial');
    git(dir, ['push', '-u', 'origin', 'main']);

    // Advance origin/main ahead of stale local main (simulating another PR merged on remote!)
    git(dir, ['checkout', '-b', 'other-pr']);
    writeFileSync(join(dir, 'src', 'other.ts'), 'export const other = 1;\n', 'utf8');
    const cRemote = commitAll(dir, 'remote advance');
    git(dir, ['push', 'origin', 'HEAD:refs/heads/main']);
    git(dir, ['fetch', 'origin']);
    git(dir, ['checkout', 'main']); // local main is STILL at c0, origin/main is at cRemote!

    // D06/N303: resolveTargetBranchInfo MUST pick newer origin/main over stale local main!
    const targetInfo = resolveTargetBranchInfo(dir, 'main');
    assert.ok(targetInfo);
    assert.equal(targetInfo.commit, cRemote);
    assert.equal(targetInfo.diverged, false);

    // Create a local commit on main so local main and origin/main DIVERGE -> must pick remote & flag diverged: true!
    writeFileSync(join(dir, 'src', 'local-only.ts'), 'export const l = 1;\n', 'utf8');
    commitAll(dir, 'diverge local main');
    const divergedInfo = resolveTargetBranchInfo(dir, 'main');
    assert.ok(divergedInfo);
    assert.equal(divergedInfo.commit, cRemote);
    assert.equal(divergedInfo.diverged, true);

    // Reset local main to origin/main for D08 fast-forward & typo-fix integrated view test
    git(dir, ['reset', '--hard', 'origin/main']);

    // D08/N304: Fast-forward PR with code in c1 and guide in c2 (separate commit!)
    writeFileSync(join(dir, 'src', 'app.ts'), 'export const a = 2;\n', 'utf8');
    commitAll(dir, 'pr code commit');
    const guideSource = makeSimpleGuide({
      id: 'ff-pr',
      repo: 'app',
      base: cRemote,
      filePath: 'src/app.ts',
      beforeText: 'export const a = 1;\n',
      afterText: 'export const a = 2;\n',
    });
    const guideRel = '.newview/reviews/ff-pr.newview.yaml';
    writeFileSync(join(dir, guideRel), guideSource, 'utf8');
    const cGuide = commitAll(dir, 'pr guide commit');
    git(dir, ['push', 'origin', 'main']);

    // Build walkthrough view model on integrated fast-forward guide -> MUST resolve full PR range cRemote..cGuide with 1/1 coverage!
    const built = buildWalkthroughViewModel({
      cwd: dir,
      documentUri: 'file:///ff-pr.newview.yaml',
      documentPath: join(dir, guideRel),
      documentVersion: 1,
      source: readFileSync(join(dir, guideRel), 'utf8'),
      baseBranch: 'main',
      isTrusted: true,
      session: new ReviewSessionState(),
      snapshots: new SnapshotRegistry(),
    });
    const vm = built.viewModel;
    assert.equal(vm.coverage?.eligible, 1, `D08 fast-forward integrated view must not collapse to 0 eligible lines: ${JSON.stringify(vm.coverage)}`);
    assert.equal(vm.coverage?.linked, 1);
    assert.equal(vm.diagnostics.some(d => d.code === 'comparison.stale'), false, 'integrated view must suppress comparison.stale');

    // R356 typo.mjs: squash commit S followed by a guide-only typo fix commit T on main -> resolveHistoricalCodeRevisionForGuide must pick S, not T!
    writeFileSync(join(dir, 'src', 'typo.ts'), 'export const t = 1;\n', 'utf8');
    const beforeTypo = commitAll(dir, 'add typo.ts');
    writeFileSync(join(dir, 'src', 'typo.ts'), 'export const t = 2;\n', 'utf8');
    const typoGuideRel = '.newview/reviews/typo-pr.newview.yaml';
    const typoGuideV1 = makeSimpleGuide({
      id: 'typo-pr',
      repo: 'app',
      base: beforeTypo,
      filePath: 'src/typo.ts',
      beforeText: 'export const t = 1;\n',
      afterText: 'export const t = 2;\n',
    });
    writeFileSync(join(dir, typoGuideRel), typoGuideV1, 'utf8');
    const squashS = commitAll(dir, 'squash typo-pr');
    // Typo fix T edits only the guide prose (no code change!)
    const typoGuideV2 = typoGuideV1.replace('Details for typo-pr.', 'Fixed typo in details for typo-pr.');
    writeFileSync(join(dir, typoGuideRel), typoGuideV2, 'utf8');
    const typoT = commitAll(dir, 'fix guide typo on main');
    const parsedV2 = {
      schemaVersion: 1,
      id: 'typo-pr',
      changeId: 'typo-pr',
      repo: 'app',
      title: 'Guide typo-pr',
      purpose: 'Explain typo-pr.',
      comparison: { base: beforeTypo },
      steps: [],
      refs: {
        r1: {
          path: 'src/typo.ts',
          symbol: null,
          before: { blob: gitBlobOid(Buffer.from('export const t = 1;\n', 'utf8')), lines: [1, 1] },
          after: { blob: gitBlobOid(Buffer.from('export const t = 2;\n', 'utf8')), lines: [1, 1] },
        },
      },
    };
    const hist = resolveHistoricalCodeRevisionForGuide({
      storageCwd: dir,
      codeCwd: dir,
      discoveryCommit: typoT,
      guidePath: typoGuideRel,
      guide: parsedV2,
      fromDefaultBranch: true,
    });
    assert.equal(hist.codeRevision, squashS, `R356 typo.mjs: expected squash S (${squashS.slice(0, 7)}), got ${hist.codeRevision?.slice(0, 7)}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
