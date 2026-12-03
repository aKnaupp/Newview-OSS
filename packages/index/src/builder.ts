import { existsSync } from 'node:fs';
import { join } from 'node:path';
import MiniSearch from 'minisearch';
import {
  expandRef,
  loadV1,
  parseAndScanV1,
  resolveProviderReviewUrl,
  type ConfigDoc,
  type GuideDoc,
  type LockDoc,
  type RefTarget,
  type RepositoryIdentity,
} from '@newview/core';
import {
  checkObjectsBatch,
  getCommonGitDir,
  gitTryText,
  listTreePathsStrict,
  readBlobBytes,
  readBlobsBatch,
  readTreeEntry,
  resolveCommit,
  resolveDefaultBranchRefs,
  resolveTargetBranchInfo,
  resolveTextSideInTarget,
} from '@newview/git';
import {
  defaultIndexCacheRoot,
  INDEX_CACHE_FORMAT_VERSION,
  INDEX_TOKENIZER_VERSION,
  partitionDirForRepo,
  publishGenerationAtomically,
  type BoundaryConfidence,
  type BoundaryKind,
  type IndexDiagnosticRecord,
  type IndexedGuideRecord,
  type IndexedStepRef,
  type IndexGenerationManifest,
} from './cache.js';

export interface SearchDocument {
  id: string;
  repo: string;
  guide: string;
  step?: string;
  decision?: string;
  guideRevision: string;
  title: string;
  text: string;
  tags: string;
  symbols: string;
}

export const MINISEARCH_OPTIONS = {
  fields: ['title', 'text', 'tags', 'symbols'],
  storeFields: ['repo', 'guide', 'step', 'decision', 'guideRevision', 'title'],
};

export interface BuildIndexOptions {
  cwd: string;
  repoAlias?: string;
  headRef?: string;
  cacheRoot?: string;
  projectId?: string;
}

export interface BuildIndexResult {
  manifest: IndexGenerationManifest;
  records: IndexedGuideRecord[];
  skippedSecretPaths: string[];
  /** Number of distinct guide blobs read via Git cat-file during this pass (IDX-06). */
  blobsReadCount: number;
}

export interface CanonicalRepoIdentity {
  tip: string;
  projectId: string;
  storageAlias: string;
  storageMode: 'code' | 'reviews';
  guidesDir: string;
  commonGitDir: string;
  repositories: Record<string, RepositoryIdentity>;
  diagnostics: IndexDiagnosticRecord[];
  skippedScopes: string[];
}

export function resolveCanonicalRepoIdentity(options: {
  cwd: string;
  headRef?: string;
  repoAlias?: string;
  projectId?: string;
}): CanonicalRepoIdentity | null {
  const rawHeadRef = options.headRef ?? 'HEAD';
  if (!rawHeadRef || rawHeadRef.startsWith('-') || rawHeadRef.includes('\0') || /[\r\n]/.test(rawHeadRef)) {
    return null;
  }
  const tip = resolveCommit(options.cwd, rawHeadRef);
  if (!tip || tip.startsWith('-')) return null;

  let guidesDir = '.newview/reviews';
  let storageAlias = options.repoAlias ?? 'default';
  let projectId = options.projectId;
  let storageMode: 'code' | 'reviews' = 'code';
  let repositories: Record<string, RepositoryIdentity> = {};
  const diagnostics: IndexDiagnosticRecord[] = [];
  const skippedScopes: string[] = [];

  const cfgEntry = readTreeEntry(options.cwd, tip, '.newview/config.yaml');
  if (cfgEntry) {
    const bytes = readBlobBytes(options.cwd, cfgEntry.oid);
    if (!bytes) {
      skippedScopes.push(`config:${tip.slice(0, 7)}:.newview/config.yaml`);
      diagnostics.push({
        code: 'index.config-unreadable',
        severity: 'warning',
        path: '.newview/config.yaml',
        commit: tip,
        message: 'Unable to read .newview/config.yaml blob at tip; falling back to default guidesDir.',
      });
    } else {
      try {
        const cfg = loadV1<ConfigDoc>('config', bytes);
        guidesDir = cfg.repository.guidesDir ?? guidesDir;
        storageAlias = options.repoAlias ?? cfg.repository.alias;
        storageMode = cfg.repository.mode === 'reviews' ? 'reviews' : 'code';
        if (cfg.project.repositories) repositories = { ...cfg.project.repositories };
        let cfgProjectId = cfg.project.id;
        // Honor imported project catalog via committed policy lock (Nav-4 / IDX-04 / IDX-09)
        if ((!cfgProjectId || Object.keys(repositories).length === 0) && cfg.repository.policyLock?.lock) {
          const lockPath = cfg.repository.policyLock.lock;
          const expectedBlob = cfg.repository.policyLock.blob;
          const lockEnt = readTreeEntry(options.cwd, tip, lockPath);
          if (!lockEnt) {
            skippedScopes.push(`policy-lock:${tip.slice(0, 7)}:${lockPath}`);
            diagnostics.push({
              code: 'index.policy-lock-invalid',
              severity: 'warning',
              path: lockPath,
              commit: tip,
              message: `Configured policy lock "${lockPath}" is missing at ${tip.slice(0, 7)}.`,
            });
          } else if (expectedBlob && lockEnt.oid !== expectedBlob) {
            skippedScopes.push(`policy-lock:${tip.slice(0, 7)}:${lockPath}`);
            diagnostics.push({
              code: 'index.policy-lock-invalid',
              severity: 'warning',
              path: lockPath,
              commit: tip,
              message: `Policy lock "${lockPath}" blob ${lockEnt.oid.slice(0, 7)} does not match pinned ${expectedBlob.slice(0, 7)}.`,
            });
          } else {
            const lockBytes = readBlobBytes(options.cwd, lockEnt.oid);
            if (!lockBytes) {
              skippedScopes.push(`policy-lock:${tip.slice(0, 7)}:${lockPath}`);
              diagnostics.push({
                code: 'index.policy-lock-invalid',
                severity: 'warning',
                path: lockPath,
                commit: tip,
                message: `Unable to read policy lock blob "${lockPath}" at ${tip.slice(0, 7)}.`,
              });
            } else {
              try {
                const lockDoc = loadV1<LockDoc>('lock', lockBytes);
                cfgProjectId = cfgProjectId ?? lockDoc.project.id;
                if (Object.keys(repositories).length === 0 && lockDoc.project.repositories) {
                  repositories = { ...lockDoc.project.repositories };
                }
              } catch (lockErr) {
                skippedScopes.push(`policy-lock:${tip.slice(0, 7)}:${lockPath}`);
                diagnostics.push({
                  code: 'index.policy-lock-invalid',
                  severity: 'warning',
                  path: lockPath,
                  commit: tip,
                  message: `Malformed imported catalog lock "${lockPath}" at ${tip.slice(0, 7)}: ${(lockErr as Error).message}`,
                });
              }
            }
          }
        }
        projectId = projectId ?? cfgProjectId;
      } catch (err) {
        skippedScopes.push(`config:${tip.slice(0, 7)}:.newview/config.yaml`);
        diagnostics.push({
          code: 'index.config-invalid',
          severity: 'warning',
          path: '.newview/config.yaml',
          commit: tip,
          message: `Malformed .newview/config.yaml at ${tip.slice(0, 7)}: ${(err as Error).message}`,
        });
      }
    }
  }

  return {
    tip,
    projectId: projectId ?? storageAlias,
    storageAlias,
    storageMode,
    guidesDir,
    commonGitDir: getCommonGitDir(options.cwd),
    repositories,
    diagnostics,
    skippedScopes,
  };
}

function isShallowRepo(cwd: string): boolean {
  const res = gitTryText(cwd, ['rev-parse', '--is-shallow-repository']);
  if (res.ok && res.stdout.trim() === 'true') return true;
  const common = getCommonGitDir(cwd);
  return existsSync(join(common, 'shallow'));
}

function normalizeStepRefTarget(doc: GuideDoc, target: RefTarget): string | null {
  if (typeof target === 'string') return target;
  // IDX-10: Accept qualified local ref spelling `{ repo, guide, ref }` denoting a local ref!
  if (target.repo === doc.repo && target.guide === doc.id) return target.ref;
  return null;
}

/**
 * Builds an immutable offline history index generation from first-parent integration history (IDX-04..IDX-10).
 * - Uses OID caching + `readBlobsBatch` so each distinct guide blob is read, scanned, and parsed ONCE (IDX-06).
 * - Preserves EVERY distinct historical version of each guide and scopes duplicate-ID ambiguity to its tree (IDX-08).
 * - Records malformed configs, failed rev walks, future-edition guides, and missing blobs in `diagnostics`/`skippedScopes` (IDX-09).
 * - Indexes qualified local refs, file-event refs, and ref-level tags (IDX-10).
 */
export function buildIndexGeneration(options: BuildIndexOptions): BuildIndexResult {
  const identity = resolveCanonicalRepoIdentity(options);
  if (!identity) {
    throw new Error(`Unable to resolve revision "${options.headRef ?? 'HEAD'}" for indexing.`);
  }
  const { tip, projectId, storageAlias, storageMode, guidesDir, commonGitDir } = identity;
  const diagnostics: IndexDiagnosticRecord[] = [...identity.diagnostics];
  const skippedScopes: string[] = [...identity.skippedScopes];
  const skippedSecretPaths: string[] = [];

  // Walk first-parent integration history oldest -> newest with parent map in ONE git rev-list call!
  const revList = gitTryText(options.cwd, ['rev-list', '--first-parent', '--parents', '--reverse', tip]);
  const commits: string[] = [];
  const firstParentByCommit = new Map<string, string | null>();
  const parentCountByCommit = new Map<string, number>();
  let historyWalkFailed = false;

  if (revList.ok) {
    for (const raw of revList.stdout.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      const parts = line.split(' ');
      const sha = parts[0];
      commits.push(sha);
      firstParentByCommit.set(sha, parts.length >= 2 ? parts[1] : null);
      parentCountByCommit.set(sha, Math.max(0, parts.length - 1));
    }
  } else {
    historyWalkFailed = true;
    commits.push(tip);
    firstParentByCommit.set(tip, null);
    parentCountByCommit.set(tip, 0);
    skippedScopes.push(`rev-list:${tip}`);
    diagnostics.push({
      code: 'index.history-walk-failed',
      severity: 'warning',
      commit: tip,
      message: `Unable to walk first-parent history from ${tip.slice(0, 7)}: ${revList.stderr.trim() || 'git rev-list failed'}`,
    });
  }

  const shallow = isShallowRepo(options.cwd);
  const oldestCommit = commits[0] ?? null;

  type ParsedBlobOutcome =
    | { ok: true; guide: GuideDoc }
    | { ok: false; kind: 'missing' | 'secret' | 'future-edition' | 'invalid'; message: string };

  // IDX-06: Process each distinct guide blob OID at most ONCE across the entire commit walk!
  const parsedByOid = new Map<string, ParsedBlobOutcome>();
  let blobsReadCount = 0;

  interface VersionOccurrence {
    codeRepo: string;
    guideId: string;
    /** Commit where this version integrated into first-parent history (preserved across pure renames — R236). */
    integrationCommit: string;
    /** Commit where `path` exists with `blob` (updated on pure renames so `(guideRevision, path)` is always readable — N098). */
    guideRevision: string;
    path: string;
    blob: string;
    guide: GuideDoc;
    duplicatePaths?: string[];
  }

  // R233 & N095: Single first-parent `git log --diff-merges=first-parent --raw -z` pass over `guidesDir`
  // (explicitly overrides repo-local `log.diffMerges` so merge commits never drop guide entries!).
  const parseLogGuideTimeline = (): {
    ok: boolean;
    snapshots: Array<{ commit: string; entries: Array<{ path: string; oid: string }> }>;
  } => {
    if (historyWalkFailed) return { ok: false, snapshots: [] };
    const logRes = gitTryText(options.cwd, [
      '-c',
      'log.diffMerges=first-parent',
      '--literal-pathspecs',
      'log',
      '--first-parent',
      '--diff-merges=first-parent',
      '--root',
      '--reverse',
      '--raw',
      '--no-abbrev',
      '-z',
      '--no-renames',
      '--no-textconv',
      '--format=%x00COMMIT:%H%x00',
      tip,
      '--',
      guidesDir,
    ]);
    if (!logRes.ok) return { ok: false, snapshots: [] };

    const snapshots: Array<{ commit: string; entries: Array<{ path: string; oid: string }> }> = [];
    const currentTree = new Map<string, string>(); // path -> blob oid
    const tokens = logRes.stdout.split('\0');
    let activeCommit: string | null = null;
    let commitDirty = false;

    const flushCommit = () => {
      if (activeCommit && commitDirty) {
        const entries = [...currentTree.entries()]
          .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
          .map(([path, oid]) => ({ path, oid }));
        snapshots.push({ commit: activeCommit, entries });
      }
      commitDirty = false;
    };

    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i].replace(/^\r?\n+/, '');
      if (!tok) continue;
      if (tok.startsWith('COMMIT:')) {
        flushCommit();
        activeCommit = tok.slice('COMMIT:'.length).trim();
        commitDirty = false;
        continue;
      }
      if (tok.startsWith(':') && activeCommit) {
        const pathTok = tokens[++i];
        if (!pathTok) continue;
        // Format: `:<oldMode> <newMode> <oldOid> <newOid> <status>`
        const parts = tok.slice(1).split(' ');
        if (parts.length < 5) continue;
        const newMode = parts[1];
        const newOid = parts[3];
        const status = parts[4][0];
        if (!pathTok.endsWith('.newview.yaml')) continue;
        if (status === 'D' || (newMode !== '100644' && newMode !== '100755')) {
          if (currentTree.delete(pathTok)) commitDirty = true;
        } else if (/^[0-9a-f]{40,64}$/i.test(newOid) && !/^0+$/.test(newOid)) {
          if (currentTree.get(pathTok) !== newOid) {
            currentTree.set(pathTok, newOid);
            commitDirty = true;
          }
        }
      }
    }
    flushCommit();
    return { ok: true, snapshots };
  };

  const timeline = parseLogGuideTimeline();
  const commitSnapshots: Array<{ commit: string; entries: Array<{ path: string; oid: string }> }> = [];

  if (timeline.ok) {
    commitSnapshots.push(...timeline.snapshots);
  } else {
    // Fallback when git log --raw fails (e.g., partial clone missing tree or rev-list failure)
    for (const commit of commits) {
      const listed = listTreePathsStrict(options.cwd, commit, guidesDir);
      if (!listed.ok) {
        skippedScopes.push(`tree:${commit}:${guidesDir}`);
        diagnostics.push({
          code: 'index.tree-unreadable',
          severity: 'warning',
          commit,
          path: guidesDir,
          message: `Unable to list "${guidesDir}" at commit ${commit.slice(0, 7)}.`,
        });
        continue;
      }
      commitSnapshots.push({
        commit,
        entries: listed.entries
          .filter(e => e.path.endsWith('.newview.yaml'))
          .map(e => ({ path: e.path, oid: e.oid })),
      });
    }
  }

  // R233: Read ALL distinct unseen guide blobs across the entire timeline in ONE `git cat-file --batch` call!
  const allUnseenOids = new Set<string>();
  for (const snap of commitSnapshots) {
    for (const e of snap.entries) {
      if (!parsedByOid.has(e.oid)) allUnseenOids.add(e.oid);
    }
  }
  if (allUnseenOids.size > 0) {
    const batch = readBlobsBatch(options.cwd, allUnseenOids);
    blobsReadCount += allUnseenOids.size;
    for (const oid of allUnseenOids) {
      const bytes = batch.get(oid);
      if (!bytes) {
        parsedByOid.set(oid, {
          ok: false,
          kind: 'missing',
          message: `Blob ${oid} is unavailable locally (partial/promisor clone).`,
        });
        continue;
      }
      const scanned = parseAndScanV1<GuideDoc>('guide', bytes, { file: oid });
      if (scanned.secrets.length > 0) {
        parsedByOid.set(oid, {
          ok: false,
          kind: 'secret',
          message: 'Guide contains a detected credential and was skipped from indexing.',
        });
        continue;
      }
      if (!scanned.document) {
        const isFuture = scanned.diagnostics.some(d => d.code === 'edition.unsupported');
        const msg = scanned.diagnostics[0]?.message ?? 'Invalid guide document.';
        parsedByOid.set(oid, {
          ok: false,
          kind: isFuture ? 'future-edition' : 'invalid',
          message: msg,
        });
        continue;
      }
      parsedByOid.set(oid, { ok: true, guide: scanned.document });
    }
  }

  // IDX-08: Preserve every distinct historical occurrence `(codeRepo, guideId, blob)` with its commit & tree-scoped duplicates!
  const versionsByIdentity = new Map<string, VersionOccurrence[]>();
  const latestStateByIdentity = new Map<string, { blob: string; path: string; hadDuplicates: boolean }>();
  // R235: Deduplicate skipped scopes and skipped secret paths per `(kind, oid, path)` so persistent blobs never scale O(commits)!
  const recordedSkippedKeys = new Set<string>();
  const recordedSecretKeys = new Set<string>();

  for (const { commit, entries } of commitSnapshots) {
    if (entries.length === 0) {
      // Track complete absence so later reintroduction with identical path & blob is recorded! (IDX-08)
      latestStateByIdentity.clear();
      continue;
    }

    // Group valid guides in THIS commit's tree to detect tree-scoped duplicate IDs (IDX-08)
    const inThisTree = new Map<string, Array<{ path: string; oid: string; guide: GuideDoc }>>();
    for (const entry of entries) {
      const outcome = parsedByOid.get(entry.oid)!;
      if (!outcome.ok) {
        const dedupKey = `${outcome.kind}\0${entry.oid}\0${entry.path}`;
        if (outcome.kind === 'secret') {
          // R235 V2: Deduplicate secret-bearing guides by path so repeated edits never duplicate `secret:<path>` scopes!
          const secretPathKey = `secret\0${entry.path}`;
          if (!recordedSecretKeys.has(secretPathKey)) {
            recordedSecretKeys.add(secretPathKey);
            skippedSecretPaths.push(`${commit}:${entry.path}`);
            skippedScopes.push(`secret:${entry.path}`);
          }
        } else if (!recordedSkippedKeys.has(dedupKey)) {
          recordedSkippedKeys.add(dedupKey);
          skippedScopes.push(`${outcome.kind}:${commit.slice(0, 7)}:${entry.path}`);
          const code =
            outcome.kind === 'missing'
              ? 'index.missing-blob'
              : outcome.kind === 'future-edition'
                ? 'index.future-edition'
                : 'index.invalid-guide';
          if (!diagnostics.some(d => d.code === code && d.path === entry.path)) {
            diagnostics.push({
              code,
              severity: 'warning',
              commit,
              path: entry.path,
              message: `${entry.path} @ ${commit.slice(0, 7)}: ${outcome.message}`,
            });
          }
        }
        continue;
      }

      const idKey = `${outcome.guide.repo}\0${outcome.guide.id}`;
      const list = inThisTree.get(idKey) ?? [];
      list.push({ path: entry.path, oid: entry.oid, guide: outcome.guide });
      inThisTree.set(idKey, list);
    }

    // Record a new version occurrence when introduced, blob changed, or duplicate status changed;
    // R236 & N098: Pure guide rename updates BOTH `path` AND `guideRevision` to the rename commit
    // while preserving original `integrationCommit` (`integrated/verified`) so `(guideRevision, path)` is always readable!
    for (const [idKey, group] of inThisTree.entries()) {
      const primary = group[0];
      const dupPaths = group.length > 1 ? group.map(g => g.path).sort() : undefined;
      const prev = latestStateByIdentity.get(idKey);
      const isPureRename =
        Boolean(prev) &&
        prev!.blob === primary.oid &&
        prev!.hadDuplicates === Boolean(dupPaths) &&
        prev!.path !== primary.path;

      if (isPureRename) {
        const versions = versionsByIdentity.get(idKey);
        if (versions && versions.length > 0) {
          versions[versions.length - 1].path = primary.path;
          versions[versions.length - 1].guideRevision = commit;
        }
        latestStateByIdentity.set(idKey, {
          blob: primary.oid,
          path: primary.path,
          hadDuplicates: Boolean(dupPaths),
        });
        continue;
      }

      const changed =
        !prev ||
        prev.blob !== primary.oid ||
        prev.hadDuplicates !== Boolean(dupPaths);

      if (changed) {
        const versions = versionsByIdentity.get(idKey) ?? [];
        versions.push({
          codeRepo: primary.guide.repo,
          guideId: primary.guide.id,
          integrationCommit: commit,
          guideRevision: commit,
          path: primary.path,
          blob: primary.oid,
          guide: primary.guide,
          ...(dupPaths ? { duplicatePaths: dupPaths } : {}),
        });
        versionsByIdentity.set(idKey, versions);
        latestStateByIdentity.set(idKey, {
          blob: primary.oid,
          path: primary.path,
          hadDuplicates: Boolean(dupPaths),
        });
      }
    }

    // Track absence of any previously present guide ID that disappeared in this tree so a later
    // reintroduction with the identical path and blob is recorded as a distinct occurrence! (IDX-08)
    for (const prevKey of [...latestStateByIdentity.keys()]) {
      if (!inThisTree.has(prevKey)) {
        latestStateByIdentity.delete(prevKey);
      }
    }
  }

  // R237 & N096 & 04-decisiones.md:287: Batch-verify single-parent integration commits in ONE `cat-file --batch-check`
  // per guide (instead of O(refs) `ls-tree` spawns!), confirm `S` actually changed at least one local change-ref path
  // relative to `S^1` (preventing false `integrated/verified` on rebase-merge guide-only commits!),
  // and mark guides with 0 local change refs as `uncertain` (`first-appearance`).
  const verifySingleParentIntegrationBoundary = (
    doc: GuideDoc,
    commit: string,
    parentCommit: string | null,
  ): boolean => {
    if (!parentCommit) return false;
    const refsObj = doc.refs ?? {};
    const localChangeRefs: Array<ReturnType<typeof expandRef>> = [];
    for (const raw of Object.values(refsObj)) {
      const exp = expandRef(doc, raw);
      if (exp.repo !== doc.repo) continue;
      if (exp.role !== 'change') continue;
      localChangeRefs.push(exp);
    }
    // 04-decisiones.md:287: A guide without change refs cannot verify a single-parent integration boundary -> uncertain
    if (localChangeRefs.length === 0) return false;

    const batchSpecs = new Set<string>();
    for (const exp of localChangeRefs) {
      if (exp.before && !exp.before.path.includes('\n') && !exp.before.path.includes('\r')) {
        batchSpecs.add(`${parentCommit}:${exp.before.path}`);
        batchSpecs.add(`${commit}:${exp.before.path}`);
      }
      if (exp.after && !exp.after.path.includes('\n') && !exp.after.path.includes('\r')) {
        batchSpecs.add(`${parentCommit}:${exp.after.path}`);
        batchSpecs.add(`${commit}:${exp.after.path}`);
      }
    }
    const objBatch = batchSpecs.size > 0 ? checkObjectsBatch(options.cwd, batchSpecs) : new Map();

    const lookupOid = (rev: string, p: string): { oid: string; mode?: string } | null => {
      if (p.includes('\n') || p.includes('\r')) {
        const ent = readTreeEntry(options.cwd, rev, p);
        return ent ? { oid: ent.oid, mode: ent.mode } : null;
      }
      const meta = objBatch.get(`${rev}:${p}`);
      return meta ? { oid: meta.oid } : null;
    };

    const mismatchBlobOids = new Set<string>();
    const pendingRelocs: Array<{
      side: NonNullable<Extract<ReturnType<typeof expandRef>, { kind: 'text' }>['before']>;
      path: string;
      targetOid: string;
    }> = [];
    let anyChangePathDiffers = false;

    for (const exp of localChangeRefs) {
      const beforePath = exp.before?.path;
      const afterPath = exp.after?.path;
      const beforeAtParent = beforePath ? lookupOid(parentCommit, beforePath) : null;
      const afterAtCommit = afterPath ? lookupOid(commit, afterPath) : null;
      const afterAtParent = afterPath ? lookupOid(parentCommit, afterPath) : null;
      const beforeAtCommit = beforePath ? lookupOid(commit, beforePath) : null;

      if (afterPath && afterAtParent?.oid !== afterAtCommit?.oid) anyChangePathDiffers = true;
      if (beforePath && beforeAtParent?.oid !== beforeAtCommit?.oid) anyChangePathDiffers = true;

      if (exp.kind === 'file') {
        if (exp.before) {
          if (!beforeAtParent) return false;
          if (exp.before.object && beforeAtParent.oid !== exp.before.object) return false;
          if (exp.before.mode) {
            const ent = readTreeEntry(options.cwd, parentCommit, exp.before.path);
            if (!ent || ent.mode !== exp.before.mode) return false;
          }
        }
        if (exp.after) {
          if (!afterAtCommit) return false;
          if (exp.after.object && afterAtCommit.oid !== exp.after.object) return false;
          if (exp.after.mode) {
            const ent = readTreeEntry(options.cwd, commit, exp.after.path);
            if (!ent || ent.mode !== exp.after.mode) return false;
          }
        }
        continue;
      }

      if (exp.before) {
        if (!beforeAtParent) return false;
        if (beforeAtParent.oid !== exp.before.blob) {
          mismatchBlobOids.add(beforeAtParent.oid);
          pendingRelocs.push({ side: exp.before, path: exp.before.path, targetOid: beforeAtParent.oid });
        }
      }
      if (exp.after) {
        if (!afterAtCommit) return false;
        if (afterAtCommit.oid !== exp.after.blob) {
          mismatchBlobOids.add(afterAtCommit.oid);
          pendingRelocs.push({ side: exp.after, path: exp.after.path, targetOid: afterAtCommit.oid });
        }
      }
    }

    if (!anyChangePathDiffers) return false;

    if (pendingRelocs.length > 0) {
      const mismatchBlobs = readBlobsBatch(options.cwd, mismatchBlobOids);
      for (const item of pendingRelocs) {
        const bytes = mismatchBlobs.get(item.targetOid) ?? null;
        const reloc = resolveTextSideInTarget(options.cwd, item.side, item.path, item.targetOid, bytes);
        if (reloc.status !== 'verified') return false;
      }
    }
    return true;
  };

  const records: IndexedGuideRecord[] = [];
  const searchDocs: SearchDocument[] = [];

  for (const versions of versionsByIdentity.values()) {
    versions.forEach((item, idx) => {
      const isLatestVersion = idx === versions.length - 1;
      const doc = item.guide;
      const integrationParent = firstParentByCommit.get(item.integrationCommit) ?? null;
      const parentCount = parentCountByCommit.get(item.integrationCommit) ?? 0;
      const isDedicatedStorage = storageMode === 'reviews' || doc.repo !== storageAlias;
      const isShallowOrigin = shallow && item.integrationCommit === oldestCommit && integrationParent === null;

      // R236 & R237: Determine boundary from THIS commit itself (never from `versions.length`!)
      let boundaryKind: BoundaryKind;
      let boundaryConfidence: BoundaryConfidence;
      let boundaryUnknown = isShallowOrigin;
      if (isDedicatedStorage) {
        boundaryKind = 'storage-event';
        boundaryConfidence = doc.comparison.head ? 'verified' : 'uncertain';
        boundaryUnknown = !doc.comparison.head;
      } else if (isShallowOrigin) {
        boundaryKind = 'shallow-boundary';
        boundaryConfidence = 'uncertain';
        boundaryUnknown = true;
      } else if (parentCount >= 2) {
        // True multi-parent merge commit supplies an intrinsic PR integration boundary
        boundaryKind = 'integrated';
        boundaryConfidence = 'verified';
      } else if (idx === 0 && verifySingleParentIntegrationBoundary(doc, item.integrationCommit, integrationParent)) {
        // Verified squash integration commit: before-side matches S^1 AND after-side matches S AND S changed code (spec/v1/INDEX.md §3)
        boundaryKind = 'integrated';
        boundaryConfidence = 'verified';
      } else {
        // Linear/fast-forward separate commits, amendments, prose-only, or reintroductions have no verified PR boundary
        boundaryKind = 'first-appearance';
        boundaryConfidence = 'uncertain';
        boundaryUnknown = true;
      }

      const indexedSteps = doc.steps.map(s => {
        const rawTargets: RefTarget[] = s.refs
          ? s.refs
          : (s.content ?? [])
              .filter((c): c is { ref: RefTarget } => 'ref' in c)
              .map(c => c.ref);

        const refs: IndexedStepRef[] = [];
        const symbolNames: string[] = [];
        const refTags: string[] = [];

        for (const target of rawTargets) {
          const refId = normalizeStepRefTarget(doc, target);
          if (!refId) continue;
          const raw = doc.refs?.[refId];
          if (!raw) continue;
          const ownTags = raw.tags ?? [];
          refTags.push(...ownTags);

          const exp = expandRef(doc, raw);
          // R239: Record owning repository when a ref points to another repository (`refs.<id>.repo`)
          const refRepoAttr = exp.repo !== doc.repo ? { refRepo: exp.repo } : {};
          if (exp.kind === 'file') {
            // IDX-10: Index file-event refs (rename, mode, binary, empty, symlink, submodule, etc.)!
            refs.push({
              kind: 'file',
              id: refId,
              ...refRepoAttr,
              role: exp.role,
              change: exp.change,
              ...(exp.before
                ? {
                    beforePath: exp.before.path,
                    beforeMode: exp.before.mode,
                    beforeObject: exp.before.object,
                    ...(exp.before.revision ? { beforeRevision: exp.before.revision } : {}),
                  }
                : {}),
              ...(exp.after
                ? {
                    afterPath: exp.after.path,
                    afterMode: exp.after.mode,
                    afterObject: exp.after.object,
                    ...(exp.after.revision ? { afterRevision: exp.after.revision } : {}),
                  }
                : {}),
              tags: ownTags,
            });
            continue;
          }

          for (const [sideName, side] of [
            ['after', exp.after],
            ['before', exp.before],
          ] as const) {
            if (!side) continue;
            if (side.symbol?.name) symbolNames.push(side.symbol.name);
            refs.push({
              kind: 'text',
              id: refId,
              ...refRepoAttr,
              ...(side.revision ? { revision: side.revision } : {}),
              role: exp.role,
              side: sideName,
              path: side.path,
              blob: side.blob,
              lines: side.lines,
              symbol: side.symbol,
              tags: ownTags,
              ...(side.anchor ? { anchor: side.anchor } : {}),
            });
          }
        }

        const bodyParts = [
          s.body ?? '',
          ...(s.content ?? []).filter((c): c is { text: string } => 'text' in c).map(c => c.text),
        ].filter(Boolean);

        const allStepTags = [...new Set([...(doc.tags ?? []), ...(s.tags ?? []), ...refTags])];

        searchDocs.push({
          id: `step:${doc.repo}:${doc.id}:${s.id}:${item.guideRevision}`,
          repo: doc.repo,
          guide: doc.id,
          step: s.id,
          guideRevision: item.guideRevision,
          title: `${doc.title} — ${s.title}`,
          text: `${doc.purpose} ${bodyParts.join(' ')}`,
          tags: allStepTags.join(' '),
          symbols: symbolNames.join(' '),
        });

        return {
          id: s.id,
          title: s.title,
          ...(bodyParts.length ? { body: bodyParts.join('\n') } : {}),
          tags: allStepTags,
          refs,
          ...(s.corrects ? { corrects: s.corrects } : {}),
        };
      });

      const indexedDecisions = (doc.decisions ?? []).map(d => {
        searchDocs.push({
          id: `decision:${doc.repo}:${doc.id}:${d.id}:${item.guideRevision}`,
          repo: doc.repo,
          guide: doc.id,
          decision: d.id,
          guideRevision: item.guideRevision,
          title: d.title,
          text: d.reason,
          tags: (doc.tags ?? []).join(' '),
          symbols: '',
        });
        return {
          id: d.id,
          title: d.title,
          reason: d.reason,
          ...(d.steps ? { steps: d.steps } : {}),
          ...(d.thread ? { thread: d.thread } : {}),
          ...(d.supersedes ? { supersedes: d.supersedes } : {}),
        };
      });

      records.push({
        storageRepo: storageAlias,
        codeRepo: doc.repo,
        guideId: doc.id,
        path: item.path,
        blob: item.blob,
        guideRevision: item.guideRevision,
        isLatestVersion,
        integrationCommit: item.integrationCommit,
        integrationParent,
        codeBase: doc.comparison.base,
        ...(doc.comparison.head ? { codeHead: doc.comparison.head } : {}),
        boundaryKind,
        boundaryConfidence,
        boundaryUnknown,
        ...(item.duplicatePaths ? { ambiguousDuplicatePaths: item.duplicatePaths } : {}),
        title: doc.title,
        purpose: doc.purpose,
        tags: doc.tags ?? [],
        prNumber: doc.pullRequest?.number,
        prUrl: resolveProviderReviewUrl({
          explicitUrl: doc.pullRequest?.url,
          reviewNumber: doc.pullRequest?.number,
          identity: identity.repositories[doc.repo],
        }),
        steps: indexedSteps,
        decisions: indexedDecisions,
        reverts: doc.reverts ?? [],
      });
    });
  }

  const mini = new MiniSearch<SearchDocument>(MINISEARCH_OPTIONS);
  mini.addAll(searchDocs);

  const partitionDir = partitionDirForRepo(
    projectId,
    storageAlias,
    commonGitDir,
    options.cacheRoot ?? defaultIndexCacheRoot(),
  );

  // N295 & 04-decisiones.md:281: Protect every linked worktree's HEAD and the repo's integration branch tip from pruning!
  const protectedTips = new Set<string>([tip]);
  const wtListRes = gitTryText(options.cwd, ['worktree', 'list', '--porcelain']);
  if (wtListRes.ok) {
    for (const line of wtListRes.stdout.split(/\r?\n/)) {
      if (line.startsWith('HEAD ')) {
        const h = line.slice('HEAD '.length).trim();
        if (/^[0-9a-f]{40,64}$/i.test(h)) protectedTips.add(h);
      }
    }
  }
  const targetTip = resolveTargetBranchInfo(options.cwd);
  if (targetTip) protectedTips.add(targetTip.commit);
  for (const defRef of resolveDefaultBranchRefs(options.cwd)) {
    const c = resolveCommit(options.cwd, defRef);
    if (c) protectedTips.add(c);
  }

  const manifest = publishGenerationAtomically({
    partitionDir,
    manifestInput: {
      formatVersion: INDEX_CACHE_FORMAT_VERSION,
      tokenizerVersion: INDEX_TOKENIZER_VERSION,
      projectId,
      storageAlias,
      storageMode,
      commonGitDir,
      guidesDir,
      tip,
      firstParentCount: commits.length,
      historyIncomplete: shallow || historyWalkFailed || skippedScopes.length > 0,
      oldestVerifiedCommit: oldestCommit,
      skippedScopes,
      diagnostics,
      guideCount: records.length,
      distinctBlobCount: parsedByOid.size,
    },
    recordsJson: JSON.stringify(records),
    minisearchJson: JSON.stringify(mini.toJSON()),
    protectedTips,
  });

  return { manifest, records, skippedSecretPaths, blobsReadCount };
}
