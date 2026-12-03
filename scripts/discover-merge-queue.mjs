#!/usr/bin/env node
/**
 * Trusted CI helper that discovers the GitHub merge-queue manifest bound strictly to
 * `(eventBaseSha, eventHeadSha)` and observed Git ancestry (or squash/rebase tree & patch-id
 * equivalence — R399), writing it to `--out` for `newview check --merge-queue`.
 */
import { realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const core = await import(pathToFileURL(join(root, 'packages/core/dist/index.js')).href);
const gitPkg = await import(pathToFileURL(join(root, 'packages/git/dist/index.js')).href);
const ghPkg = await import(pathToFileURL(join(root, 'packages/github/dist/index.js')).href);

function parseArg(argv, name) {
  const idx = argv.indexOf(`--${name}`);
  return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : undefined;
}

function isGitAncestor(cwd, ancestor, descendant) {
  const res = gitPkg.gitTryText(cwd, ['merge-base', '--is-ancestor', ancestor, descendant]);
  return res.ok;
}

function computePatchId(cwd, diffText) {
  if (!diffText || !diffText.trim()) return null;
  // N012 / N247: Pass `undefined` for `objectDirectory` and `{ input: diffText }` as the 4th `extra` argument!
  const res = gitPkg.gitTryText(cwd, ['patch-id', '--stable'], undefined, { input: diffText });
  if (!res.ok) return null;
  const first = res.stdout.trim().split(/\s+/)[0];
  return first && /^[0-9a-f]{40,64}$/.test(first) ? first : null;
}

function safeRealpath(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

/**
 * Resolves the single newly added walkthrough guide ID for one member PR using the SAME
 * net-PR merge-base comparison and `'add'` discriminator as the individual checker.
 */
export function resolveAddedGuideIdForPr(cwd, repoAlias, guidesDir, baseSha, headSha) {
  const mb = gitPkg.resolveMergeBase(cwd, baseSha, headSha);
  const effectiveBase = mb.unique ?? baseSha;
  const diff = gitPkg.computeCommitDiff(cwd, repoAlias, effectiveBase, headSha);
  const addedGuides = diff.files
    .filter(
      f =>
        f.change === 'add' &&
        f.after?.path?.startsWith(`${guidesDir}/`) &&
        f.after.path.endsWith('.newview.yaml'),
    )
    .map(f => f.after);
  if (addedGuides.length !== 1) {
    throw new Error(
      `Expected exactly one added guide under ${guidesDir}/ between ${effectiveBase.slice(0, 7)} and ${headSha.slice(0, 7)}, found ${addedGuides.length}.`,
    );
  }
  const bytes = addedGuides[0].bytes ?? gitPkg.readBlobBytes(cwd, addedGuides[0].object);
  if (!bytes) {
    throw new Error(`Unable to read guide blob ${addedGuides[0].object} for ${addedGuides[0].path}.`);
  }
  const doc = core.loadV1('guide', bytes);
  return doc.id;
}

/**
 * Verifies that both the synthetic base AND the member PR's `prHeadOid` actually appear in
 * the observed Git commit `syntheticHeadOid`, supporting all three GitHub merge-queue methods:
 * - Merge commits (direct ancestry check)
 * - Squash and merge (tree equivalence via `git merge-tree --write-tree` or stable `patch-id` match)
 * - Rebase and merge (per-commit stable `patch-id` match or merged tree match) (R399)
 */
export function verifyMemberPrAncestryInSyntheticCommit(cwd, check) {
  const synHead = gitPkg.resolveCommit(cwd, check.syntheticHeadOid);
  const synBase = gitPkg.resolveCommit(cwd, check.syntheticBaseOid);
  const prHead = gitPkg.resolveCommit(cwd, check.prHeadOid);
  if (!synHead || !synBase || !prHead) {
    return false;
  }
  if (!isGitAncestor(cwd, synBase, synHead)) {
    return false;
  }
  // 1. Standard merge-commit queue: direct ancestry
  if (isGitAncestor(cwd, prHead, synHead)) {
    return true;
  }

  // 2. Squash or rebase merge queue: verify content equivalence (R399)
  const synHeadTreeRes = gitPkg.gitTryText(cwd, ['rev-parse', `${synHead}^{tree}`]);
  const synHeadTree = synHeadTreeRes.ok ? synHeadTreeRes.stdout.trim() : '';

  // 2a. Exact single-PR squash/rebase tree check via `git merge-tree --write-tree`
  if (synHeadTree) {
    const mt = gitPkg.gitTryText(cwd, ['merge-tree', '--write-tree', synBase, prHead]);
    if (mt.ok) {
      const mergedTree = mt.stdout.trim().split(/\r?\n/)[0]?.trim();
      if (mergedTree && mergedTree === synHeadTree) {
        return true;
      }
    }
  }

  // 2b. Multi-PR squash/rebase check via stable patch-id comparison
  const mb = gitPkg.resolveMergeBase(cwd, synBase, prHead);
  const prBase = mb.unique ?? synBase;
  const prRangeDiff = gitPkg.gitTryText(cwd, ['diff', '--no-ext-diff', '--no-textconv', prBase, prHead]);
  const prSquashPatchId = prRangeDiff.ok ? computePatchId(cwd, prRangeDiff.stdout) : null;

  // Collect patch-ids of all commits in `synBase..synHead`
  const synCommitsRes = gitPkg.gitTryText(cwd, ['rev-list', `${synBase}..${synHead}`]);
  if (!synCommitsRes.ok) return false;
  const synCommits = synCommitsRes.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  if (synCommits.length === 0) return false;

  const synPatchIds = new Set();
  for (const c of synCommits) {
    const cDiff = gitPkg.gitTryText(cwd, ['diff-tree', '-p', '--no-commit-id', '--no-ext-diff', '--no-textconv', c]);
    if (cDiff.ok) {
      const pid = computePatchId(cwd, cDiff.stdout);
      if (pid) synPatchIds.add(pid);
    }
  }

  // Squash match: a single commit in synBase..synHead carries the PR's combined diff
  if (prSquashPatchId && synPatchIds.has(prSquashPatchId)) {
    return true;
  }

  // Rebase match: every non-empty commit in prBase..prHead has a matching stable patch-id in synBase..synHead
  const prCommitsRes = gitPkg.gitTryText(cwd, ['rev-list', '--no-merges', `${prBase}..${prHead}`]);
  if (prCommitsRes.ok) {
    const prCommits = prCommitsRes.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    if (prCommits.length > 0) {
      let matchedAny = false;
      let allMatched = true;
      for (const pc of prCommits) {
        const pcDiff = gitPkg.gitTryText(cwd, ['diff-tree', '-p', '--no-commit-id', '--no-ext-diff', '--no-textconv', pc]);
        const pid = pcDiff.ok ? computePatchId(cwd, pcDiff.stdout) : null;
        if (!pid) continue;
        matchedAny = true;
        if (!synPatchIds.has(pid)) {
          allMatched = false;
          break;
        }
      }
      if (matchedAny && allMatched) {
        return true;
      }
    }
  }

  return false;
}

export async function runDiscoverMergeQueue(argv, options = {}) {
  const env = options.env ?? process.env;
  const cwd = resolve(parseArg(argv, 'cwd') ?? process.cwd());
  const branch = (parseArg(argv, 'branch') ?? parseArg(argv, 'base-ref') ?? 'main').replace(/^refs\/heads\//, '');
  const eventBaseSha = parseArg(argv, 'base');
  const eventHeadSha = parseArg(argv, 'head');
  const outPath = parseArg(argv, 'out');
  const repoSlug = parseArg(argv, 'repository') ?? env.GH_REPOSITORY ?? '';
  const token = env.GITHUB_TOKEN ?? '';

  if (!eventBaseSha || !eventHeadSha || !outPath) {
    throw new Error('Usage: discover-merge-queue.mjs --cwd DIR --branch BRANCH --base SHA --head SHA --out FILE');
  }
  const [owner, repo] = repoSlug.split('/');
  if (!owner || !repo || !token) {
    throw new Error('GH_REPOSITORY (owner/repo) and GITHUB_TOKEN are required for merge-queue discovery.');
  }

  // Resolve repo alias and guidesDir from committed config at base
  let repoAlias = repo;
  let guidesDir = '.newview/reviews';
  const cfgEnt = gitPkg.readTreeEntry(cwd, eventBaseSha, '.newview/config.yaml');
  if (cfgEnt) {
    const bytes = gitPkg.readBlobBytes(cwd, cfgEnt.oid);
    if (bytes) {
      const cfg = core.loadV1('config', bytes);
      repoAlias = cfg.repository.alias;
      guidesDir = cfg.repository.guidesDir ?? guidesDir;
    }
  }

  const config = ghPkg.normalizeGitHubOrigins({
    webOrigin: env.GITHUB_SERVER_URL || 'https://github.com',
    apiOrigin: env.GITHUB_API_URL || undefined,
    clientId: 'ci-merge-queue',
    allowSeparateApiOrigin: Boolean(env.GITHUB_API_URL),
  });

  const manifest = await ghPkg.discoverMergeQueueManifest({
    config,
    token,
    owner,
    repo,
    repoAlias,
    branch,
    eventBaseSha,
    eventHeadSha,
    resolveGuideIdForPr: (baseSha, headSha) =>
      resolveAddedGuideIdForPr(cwd, repoAlias, guidesDir, baseSha, headSha),
    verifyPrInSyntheticCommit: check => verifyMemberPrAncestryInSyntheticCommit(cwd, check),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.retryDelayMs !== undefined ? { retryDelayMs: options.retryDelayMs } : {}),
    ...(options.maxSnapshotRetries !== undefined ? { maxSnapshotRetries: options.maxSnapshotRetries } : {}),
  });

  writeFileSync(outPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return manifest;
}

// Compare canonical realpaths so symlinks/junctions still trigger CLI execution (R401)
if (process.argv[1] && safeRealpath(process.argv[1]) === safeRealpath(fileURLToPath(import.meta.url))) {
  const manifest = await runDiscoverMergeQueue(process.argv.slice(2));
  const outPath = parseArg(process.argv.slice(2), 'out');
  console.log(`Discovered merge-queue manifest with ${manifest.participants.length} PR(s): ${outPath}`);
}
