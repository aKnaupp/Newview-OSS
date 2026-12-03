import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  buildStepContextPayload,
  buildTextSideSnippetFromResolution,
  computeStepFingerprint,
  defaultClonesPath,
  digestLines,
  encodeContextCandidates,
  expandRef,
  gitBlobOid,
  loadV1,
  matchGlob,
  parseAndScanV1,
  resolveClonePath,
  extractProjectSettingsFromLock,
  resolveEffectivePolicy,
  resolveProviderReviewUrl,
  scanGuideSecrets,
  stringifyCompactYaml,
  validateDocumentDiagnostics,
  type ClassificationSummary,
  type ConfigDoc,
  type Diagnostic,
  type ExpandedFileRef,
  type ExpandedRef,
  type ExpandedTextRef,
  type GuideDoc,
  type ManualExclusionSummary,
  type ParsedYamlResult,
  type RepositoryIdentity,
  type ResolvedBlockInput,
  type SignalDismissalSummary,
  type SignalEvaluationSummary,
  type StepCodeSnippet,
  type SymbolInfo,
} from '@newview/core';
import {
  canonicalizeFsPath,
  checkObjectsBatch,
  computeCommitDiff,
  computeCommitDiffAsync,
  computeDraftDiff,
  computeTreeInventoryDiff,
  createLocalPlanResolutionCache,
  decodeStrictUtf8Text,
  discoverLocalParticipantGuide,
  extractGuidePointerLocations,
  getGitMetaRefsSigFast,
  getGitSpawnCount,
  getObjectFormat,
  gitTryText,
  hashWorkingBytesClean,
  hashWorkingFileClean,
  isBareGitRepo,
  isCommitOnDefaultBranch,
  isPartialCloneRepo,
  loadPendingRecoveryJournal,
  participantRefSelectionKey,
  probeGitCapabilities,
  readBlobBytes,
  readBlobsBatch,
  readBlobsBatchAsync,
  readStagedBlob,
  readTreeEntry,
  resolveCommit,
  resolveDefaultBranchRefs,
  resolveEffectiveProjectCatalog,
  resolveFileRefInDiff,
  resolveGitDirFast,
  resolveGitRepoRoot,
  resolveHeadBranchFast,
  resolveHeadFast,
  resolveHistoricalCodeRevisionForGuide,
  resolveLocalPlan,
  resolveMergeBase,
  resolveMultiRepoFlowSequence,
  resolvePolicyFromRepo,
  resolveRefFast,
  resolveTargetBranchInfo,
  resolveTextSideInTarget,
  runCheck,
  safeLoadClonesFile,
  type CheckOutcome,
  type ComputedDiff,
  type CrossRepoFlowGroup,
  type CrossRepoStepNode,
  type DiffFileEntry,
  type TargetBranchResolution,
  type LocalTestRunner,
  type ResolvedFlowSequence,
  type ResolvedLocalPlan,
} from '@newview/git';
import {
  computeWalkthroughParticipantKey,
  readWalkthroughCacheEntry,
  writeWalkthroughCacheEntry,
} from './walkthroughCache.js';
import {
  buildWalkthroughMapGraph,
  colorForRepo,
  isDirWithinRoots,
  isLineInsideMarkdownFence,
  resolveGuideOccurrences,
  type FlowOccurrenceGroup,
} from './walkthroughGraph.js';
import {
  computeDraftWorktreeSig,
  computeExternalReposSig,
  materializeSnapshotPair,
  type SnapshotDescriptor,
} from './walkthroughSnapshots.js';
import {
  loadChangedFileDiffAsync,
  type LoadChangedFileDiffOptions,
} from './changedFileDiff.js';
import type {
  ArchitectureMapGraph,
  ChangedFileViewModel,
  CodeBlockViewModel,
  ContextPreviewModel,
  CoordinationDependencyViewModel,
  CoverageViewModel,
  ForkReturnViewModel,
  LocalPlanViewModel,
  MergeOrderItemViewModel,
  OtherEvidenceViewModel,
  ParticipantCoverageSummary,
  ParticipantStatusViewModel,
  PendingRecoverySummary,
  RegeneratedFileEntry,
  RepoLegendEntry,
  SidebarFlowGroup,
  SidebarViewModel,
  StepContentPart,
  StepViewModel,
  TestCaseViewModel,
  WalkthroughLoadPhase,
  WalkthroughMode,
  WalkthroughViewModel,
} from './protocol.js';
import type { ReturnPosition, ReviewSessionState, ViewedRefSnapshot } from './sessionState.js';
import { resolveConfinedPath, type SnapshotRegistry } from './virtualDocs.js';

export {
  buildWalkthroughMapGraph,
  colorForRepo,
  computeDraftWorktreeSig,
  computeExternalReposSig,
  isDirWithinRoots,
  isLineInsideMarkdownFence,
  loadChangedFileDiffAsync,
  materializeSnapshotPair,
  resolveGuideOccurrences,
  type FlowOccurrenceGroup,
  type LoadChangedFileDiffOptions,
  type SnapshotDescriptor,
};

const MARKDOWN_EXT_RE = /\.(?:md|markdown|mdx)$/i;
const PARSED_GUIDE_WORKER_CACHE_MAX = 8;
const HISTORICAL_RES_WORKER_CACHE_MAX = 32;

interface ParsedGuideCacheEntry {
  document: GuideDoc;
  pointerLocations: Record<string, { line?: number; column?: number }>;
}

interface HistoricalResolutionCacheEntry {
  headCommit: string;
  isIntegratedHistorical: boolean;
  historicalBase?: string;
}

const parsedGuideWorkerCache = new Map<string, ParsedGuideCacheEntry>();
const historicalResolutionWorkerCache = new Map<string, HistoricalResolutionCacheEntry>();

function getParsedGuideWorkerCache(key: string): ParsedGuideCacheEntry | undefined {
  const hit = parsedGuideWorkerCache.get(key);
  if (hit !== undefined) {
    parsedGuideWorkerCache.delete(key);
    parsedGuideWorkerCache.set(key, hit);
  }
  return hit;
}

function setParsedGuideWorkerCache(key: string, value: ParsedGuideCacheEntry): void {
  if (parsedGuideWorkerCache.has(key)) {
    parsedGuideWorkerCache.delete(key);
  }
  parsedGuideWorkerCache.set(key, value);
  while (parsedGuideWorkerCache.size > PARSED_GUIDE_WORKER_CACHE_MAX) {
    const oldest = parsedGuideWorkerCache.keys().next().value;
    if (oldest !== undefined) parsedGuideWorkerCache.delete(oldest);
    else break;
  }
}

function getHistoricalResolutionWorkerCache(key: string): HistoricalResolutionCacheEntry | undefined {
  const hit = historicalResolutionWorkerCache.get(key);
  if (hit !== undefined) {
    historicalResolutionWorkerCache.delete(key);
    historicalResolutionWorkerCache.set(key, hit);
  }
  return hit;
}

function setHistoricalResolutionWorkerCache(key: string, value: HistoricalResolutionCacheEntry): void {
  if (historicalResolutionWorkerCache.has(key)) {
    historicalResolutionWorkerCache.delete(key);
  }
  historicalResolutionWorkerCache.set(key, value);
  while (historicalResolutionWorkerCache.size > HISTORICAL_RES_WORKER_CACHE_MAX) {
    const oldest = historicalResolutionWorkerCache.keys().next().value;
    if (oldest !== undefined) historicalResolutionWorkerCache.delete(oldest);
    else break;
  }
}

/**
 * Clears all worker-local in-memory walkthrough caches (parsed guides and historical revision resolutions).
 * Invoked by `walkthrough.clearMemoryCache` RPC so "Clear cache" truly resets worker state.
 */
export function clearWalkthroughWorkerMemoryCaches(): void {
  parsedGuideWorkerCache.clear();
  historicalResolutionWorkerCache.clear();
}

function getRepoConfig(cwd: string, treeRef?: string): ConfigDoc | null {
  if (isBareGitRepo(cwd)) {
    const ref = treeRef ?? 'HEAD';
    const entry = readTreeEntry(cwd, ref, '.newview/config.yaml');
    if (!entry) return null;
    const bytes = readBlobBytes(cwd, entry.oid);
    if (!bytes) return null;
    try {
      return loadV1<ConfigDoc>('config', bytes);
    } catch {
      return null;
    }
  }
  const cfgFile = join(cwd, '.newview/config.yaml');
  if (!existsSync(cfgFile)) return null;
  try {
    return loadV1<ConfigDoc>('config', readFileSync(cfgFile));
  } catch {
    return null;
  }
}

function formatSymbol(sym: SymbolInfo | null | undefined): string {
  return sym ? `${sym.kind} ${sym.name}` : 'File scope';
}

function guideKeyOf(repo: string, guideId: string): string {
  return `${repo}\0${guideId}`;
}

function normalizeRefTarget(
  guide: GuideDoc,
  target: string | { repo: string; guide: string; ref: string },
): { repo: string; guideId: string; refId: string; isLocal: boolean } {
  if (typeof target === 'string') {
    return { repo: guide.repo, guideId: guide.id, refId: target, isLocal: true };
  }
  return {
    repo: target.repo,
    guideId: target.guide,
    refId: target.ref,
    isLocal: target.repo === guide.repo && target.guide === guide.id,
  };
}

interface AnalyzedRefRecord {
  id: string;
  expanded: ExpandedRef;
  status: CodeBlockViewModel['status'];
  statusReason?: string;
  beforePath?: string;
  afterPath?: string;
  beforeOid?: string;
  afterOid?: string;
  beforeMode?: string;
  afterMode?: string;
  beforeRange: [number, number] | null;
  afterRange: [number, number] | null;
  beforeAllLines: string[];
  afterAllLines: string[];
  beforeSelectedLines: string[];
  afterSelectedLines: string[];
  beforeSnap?: SnapshotDescriptor;
  afterSnap?: SnapshotDescriptor;
  fpInput: ResolvedBlockInput;
}

interface AnalyzedRegeneratedRecord {
  repo: string;
  path: string;
  change: string;
  rule?: string;
  beforeSnap?: SnapshotDescriptor;
  afterSnap?: SnapshotDescriptor;
}

interface AnalyzedSingleGuide {
  repo: string;
  guideId: string;
  guide: GuideDoc;
  cwd: string;
  authoredBase: string;
  authoredHead?: string;
  baseCommit?: string;
  mergeBase?: string;
  headCommit?: string;
  comparisonFallbackNotice?: string;
  endpointDiagnostics: Diagnostic[];
  isDraft: boolean;
  isRestrictedDraft: boolean;
  watchedPaths: string[];
  refs: Map<string, AnalyzedRefRecord>;
  fingerprints: Map<string, string>;
  diffFiles: DiffFileEntry[];
  changedPaths: Set<string>;
  regeneratedRecords: AnalyzedRegeneratedRecord[];
  /** Preserved commit/draft diff so `runCheck` avoids recomputing it (`R2-C1`). */
  diff?: ComputedDiff | null;
  /** True when any referenced Git blob or diff side was missing locally (blocks `W06` disk caching). */
  hasMissingLocalBlobs?: boolean;
  /** True when `cwd` is a bare Git repository (no worktree / no local checkout switching). */
  isBare?: boolean;
}

function collectLocalRefIdsForStep(guide: GuideDoc, stepId: string): Set<string> {
  const out = new Set<string>();
  const step = guide.steps.find(s => s.id === stepId);
  if (!step) return out;
  const addTarget = (t: string | { repo: string; guide: string; ref: string }) => {
    const norm = normalizeRefTarget(guide, t);
    if (norm.isLocal) out.add(norm.refId);
  };
  if (step.refs) {
    for (const r of step.refs) addTarget(r);
  }
  if (step.content) {
    for (const c of step.content) {
      if ('ref' in c) addTarget(c.ref);
    }
  }
  const evMap = new Map((guide.evidence ?? []).map(e => [e.id, e]));
  for (const evId of step.evidence ?? []) {
    const ev = evMap.get(evId);
    if (!ev) continue;
    addTarget(ev.ref);
    if (ev.kind === 'test') {
      for (const cls of guide.classifications ?? []) {
        if (!cls.test) continue;
        const ids = Array.isArray(cls.test) ? cls.test : [cls.test];
        if (ids.includes(ev.id)) out.add(cls.ref);
      }
    }
  }
  return out;
}

export interface ResolvedCheckoutTarget {
  alias: string;
  cwd: string;
  targetRef: string;
  guideId: string;
  /** R354: True when the checkout HEAD already matches `targetRef` (no switch/stash needed). */
  alreadyAtTarget?: boolean;
  currentHead?: string;
  currentBranch?: string | null;
}

export interface ResolvedLocalPlanEntry {
  ownerRepo: string;
  ownerGuide: string;
  scopeKey: string;
  plan: ResolvedLocalPlan;
}

export interface AnalyzedGuideSnapshot {
  cacheKey: string;
  openedGuide: GuideDoc;
  effectiveOriginGuide: GuideDoc;
  config: ConfigDoc | null;
  projectId: string;
  /** R362: Exact catalog projectId (possibly undefined when no project.id is configured). */
  rawProjectId?: string;
  approvedRepositories: Record<string, RepositoryIdentity>;
  /** R353: Repositories whose remote was introduced or modified in worktree/PR config rather than approved base policy. */
  proposedRepositories: Record<string, RepositoryIdentity>;
  codeCwd?: string;
  authoredBase: string;
  authoredHead?: string;
  baseCommit?: string;
  mergeBase?: string;
  headCommit?: string;
  isIntegratedHistorical?: boolean;
  comparisonFallbackNotice?: string;
  isDraft: boolean;
  isRestrictedDraft: boolean;
  watchedPaths: string[];
  draftSig?: string;
  externalDirsToWatch: string[];
  externalReposSig: string;
  diagnostics: Diagnostic[];
  coverage: CoverageViewModel | null;
  signals?: SignalEvaluationSummary[];
  signalDismissals?: SignalDismissalSummary[];
  manualExclusions?: ManualExclusionSummary[];
  classifications?: ClassificationSummary[];
  openedIsBare?: boolean;
  regeneratedRecords: AnalyzedRegeneratedRecord[];
  repoLegend: RepoLegendEntry[];
  multiSeq: ResolvedFlowSequence;
  analyzedByGuide: Map<string, AnalyzedSingleGuide>;
  analyzedByRepo: Map<string, AnalyzedSingleGuide>;
  resolvedParticipantCwds: Record<string, string | undefined>;
  planLookupCwds: Record<string, string | undefined>;
  reviewedCommits: Record<string, string | undefined>;
  changedFilesByRepo: Record<string, Set<string>>;
  resolvedCheckouts: ResolvedCheckoutTarget[];
  resolvedPlans: ResolvedLocalPlanEntry[];
  localPlansResolved?: boolean;
  loadPhase?: WalkthroughLoadPhase;
  coverageStatus?: 'pending' | 'ready' | 'unavailable';
  fromDiskCache?: boolean;
  guideMatchesCommittedOid?: boolean;
  hasMissingLocalBlobs?: boolean;
}

/**
 * R358: Targeted `git ls-tree -z <commit> -- <paths...>` for ONLY the referenced paths not already
 * present in `diffFiles`, avoiding O(repo_size) full recursive `ls-tree -r` on large repositories!
 */
function lookupTreeEntriesTargeted(
  cwd: string,
  commit: string,
  paths: Iterable<string>,
): Map<string, { path: string; mode: string; type: string; oid: string }> {
  const uniquePaths = [...new Set(paths)].filter(Boolean);
  const out = new Map<string, { path: string; mode: string; type: string; oid: string }>();
  if (uniquePaths.length === 0) return out;

  const CHUNK_SIZE = 100;
  for (let i = 0; i < uniquePaths.length; i += CHUNK_SIZE) {
    const chunk = uniquePaths.slice(i, i + CHUNK_SIZE);
    const res = gitTryText(cwd, ['--literal-pathspecs', 'ls-tree', '-z', commit, '--', ...chunk]);
    if (!res.ok || !res.stdout) continue;
    for (const rec of res.stdout.split('\0')) {
      if (!rec) continue;
      const tab = rec.indexOf('\t');
      if (tab < 0) continue;
      const meta = rec.slice(0, tab).split(/\s+/);
      const p = rec.slice(tab + 1);
      if (meta.length >= 3 && p) {
        out.set(p, { mode: meta[0], type: meta[1], oid: meta[2], path: p });
      }
    }
  }
  return out;
}

function isGitAncestor(cwd: string, ancestor: string, descendant: string): boolean {
  if (ancestor === descendant) return true;
  return gitTryText(cwd, ['merge-base', '--is-ancestor', ancestor, descendant]).ok;
}

function resolveTargetBranchWithDiagnostics(cwd: string, baseBranch: string): TargetBranchResolution | null {
  return resolveTargetBranchInfo(cwd, baseBranch);
}

/**
 * D08 = B (N304, R356): Resolves the historical base commit for an integrated guide across ALL merge methods:
 * - Pinned `comparison.head`: uses `comparison.base` when valid ancestor (never collapses to `head^1`).
 * - Merge commit (`S^2` exists): `S^1..S`.
 * - Single-commit squash (`S` changed local code paths & `S^1` matches before blobs): `S^1..S`.
 * - Linear fast-forward / rebase-and-merge (guide in a separate commit after code commits):
 *   finds the full PR base commit whose tree matches the guide's `before` blobs (or `comparison.base` if ancestor),
 *   so linear merges NEVER degrade to `S^1..S` with 0 eligible lines and hundreds of stale refs!
 */
function resolveIntegratedHistoricalBase(
  codeCwd: string,
  guide: GuideDoc,
  headCommit: string,
  hasExplicitPinnedHead: boolean,
): string | undefined {
  const resolvedAuthoredBase = resolveCommit(codeCwd, guide.comparison.base);
  if (hasExplicitPinnedHead) {
    if (resolvedAuthoredBase && resolvedAuthoredBase !== headCommit && isGitAncestor(codeCwd, resolvedAuthoredBase, headCommit)) {
      return resolvedAuthoredBase;
    }
    return resolveCommit(codeCwd, `${headCommit}^1`) ?? resolvedAuthoredBase ?? undefined;
  }

  const firstParent = resolveCommit(codeCwd, `${headCommit}^1`);
  if (!firstParent) return resolvedAuthoredBase ?? undefined;

  // True 2+-parent merge commit has exact PR diff at S^1..S
  if (resolveCommit(codeCwd, `${headCommit}^2`)) {
    return firstParent;
  }

  // Collect local change-ref before/after blobs to distinguish single-commit squash from linear/fast-forward/rebase PRs
  const beforeChecks: Array<{ path: string; oid: string }> = [];
  const allChangePaths = new Set<string>();
  for (const rawRef of Object.values(guide.refs ?? {})) {
    const exp = expandRef(guide, rawRef);
    if (exp.repo !== guide.repo || exp.role === 'context') continue;
    if (exp.kind === 'text') {
      if (exp.before) {
        beforeChecks.push({ path: exp.before.path, oid: exp.before.blob });
        allChangePaths.add(exp.before.path);
      }
      if (exp.after) allChangePaths.add(exp.after.path);
    } else if (exp.kind === 'file') {
      if (exp.before) {
        beforeChecks.push({ path: exp.before.path, oid: exp.before.object });
        allChangePaths.add(exp.before.path);
      }
      if (exp.after) allChangePaths.add(exp.after.path);
    }
  }

  if (allChangePaths.size === 0) return firstParent;

  const commitMatchesBefore = (baseCand: string): boolean => {
    const specs: string[] = [];
    for (const chk of beforeChecks) {
      if (!chk.path.includes('\n') && !chk.path.includes('\r')) {
        specs.push(`${baseCand}:${chk.path}`);
      }
    }
    const batch = specs.length > 0 ? checkObjectsBatch(codeCwd, specs) : new Map();
    for (const chk of beforeChecks) {
      if (chk.path.includes('\n') || chk.path.includes('\r')) {
        const ent = readTreeEntry(codeCwd, baseCand, chk.path);
        if (!ent || ent.oid !== chk.oid) return false;
      } else {
        const meta = batch.get(`${baseCand}:${chk.path}`);
        if (!meta || meta.oid !== chk.oid) return false;
      }
    }
    return true;
  };

  // Check if `firstParent..headCommit` actually touched code AND matches all `before` blobs (single-commit squash!)
  const squashSpecs: string[] = [];
  for (const p of allChangePaths) {
    if (!p.includes('\n') && !p.includes('\r')) {
      squashSpecs.push(`${firstParent}:${p}`, `${headCommit}:${p}`);
    }
  }
  const squashBatch = squashSpecs.length > 0 ? checkObjectsBatch(codeCwd, squashSpecs) : new Map();
  let singleCommitChangedCode = false;
  for (const p of allChangePaths) {
    if (p.includes('\n') || p.includes('\r')) continue;
    if (squashBatch.get(`${firstParent}:${p}`)?.oid !== squashBatch.get(`${headCommit}:${p}`)?.oid) {
      singleCommitChangedCode = true;
      break;
    }
  }
  const beforeMatchesFirstParent = beforeChecks.every(chk =>
    chk.path.includes('\n') || chk.path.includes('\r')
      ? readTreeEntry(codeCwd, firstParent, chk.path)?.oid === chk.oid
      : squashBatch.get(`${firstParent}:${chk.path}`)?.oid === chk.oid,
  );
  if (singleCommitChangedCode && beforeMatchesFirstParent) {
    return firstParent;
  }

  // Linear / fast-forward / rebase-and-merge PR:
  // If `authoredBase` is an ancestor of `headCommit` and matches before blobs (or no before checks), prefer it when close,
  // or walk first-parent commits to find the exact start of the rebased linear PR!
  const authoredIsAnc = Boolean(
    resolvedAuthoredBase && resolvedAuthoredBase !== headCommit && isGitAncestor(codeCwd, resolvedAuthoredBase, headCommit),
  );
  if (authoredIsAnc && resolvedAuthoredBase) {
    // Check if any commit between authoredBase and headCommit is a linear PR start matching before blobs
    // (on fast-forward merge, `authoredBase` itself is immediately before commit 1 of the PR; on rebase onto newer main,
    // a newer commit `C^1` on main matches before blobs without mixing unrelated commits between authoredBase and M!)
    const walkArgs = ['rev-list', '--first-parent', '-n', '64', `${resolvedAuthoredBase}..${headCommit}`];
    const walkRes = gitTryText(codeCwd, walkArgs);
    if (walkRes.ok && walkRes.stdout.trim()) {
      const chain = walkRes.stdout.trim().split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      // Walk newest -> oldest looking for the earliest parent where all change paths were touched
      for (let i = 0; i < chain.length; i++) {
        const parentCand = i + 1 < chain.length ? chain[i + 1] : resolvedAuthoredBase;
        if (beforeChecks.length > 0 && commitMatchesBefore(parentCand)) {
          // Verify parentCand != headCommit and that parentCand..headCommit actually changed code
          if (parentCand !== firstParent || singleCommitChangedCode) {
            return parentCand;
          }
        }
      }
    }
    return resolvedAuthoredBase;
  }

  // Fallback when rebased and authoredBase is NOT an ancestor of headCommit: walk up to 64 first-parent commits
  if (beforeChecks.length > 0) {
    const walkRes = gitTryText(codeCwd, ['rev-list', '--first-parent', '-n', '64', headCommit]);
    if (walkRes.ok && walkRes.stdout.trim()) {
      const chain = walkRes.stdout.trim().split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      for (let i = 1; i < chain.length; i++) {
        if (commitMatchesBefore(chain[i])) {
          return chain[i];
        }
      }
    }
  }

  return firstParent;
}

function analyzeSingleGuide(options: {
  cwd: string;
  guide: GuideDoc;
  baseBranch: string;
  projectId: string;
  isTrusted: boolean;
  allowExternalFilters?: boolean;
  isDraft: boolean;
  headCommit?: string;
  forcedBaseCommit?: string;
  isIntegratedHistorical?: boolean;
  policyTreeRef?: string;
  explicitHeadUnavailable?: boolean;
  relPathForDiag?: string;
  precomputedDiff?: ComputedDiff | null;
  preloadedBlobs?: Map<string, Buffer | null>;
  onlyRefIds?: Set<string>;
  skipRegenerated?: boolean;
}): AnalyzedSingleGuide {
  const {
    cwd,
    guide,
    baseBranch,
    projectId,
    isTrusted,
    allowExternalFilters,
    isDraft,
    explicitHeadUnavailable,
    onlyRefIds,
  } = options;
  const isBare = isBareGitRepo(cwd);

  // PR-3.md New P1, R356, R357, R367, R369, D06 (N303): Track authored, resolved, target-branch (preferring remote/newer), and historical endpoints!
  const authoredBase = guide.comparison.base;
  const authoredHead = guide.comparison.head;
  const resolvedAuthoredBase = resolveCommit(cwd, authoredBase);
  const targetInfo = !options.isIntegratedHistorical ? resolveTargetBranchWithDiagnostics(cwd, baseBranch) : null;
  const targetTip = targetInfo?.commit ?? null;
  const targetDisplayName = targetInfo?.ref?.replace(/^refs\/(?:remotes|heads)\//, '') ?? baseBranch;
  const fallbackBase = !resolvedAuthoredBase ? targetTip : null;

  const endpointDiagnostics: Diagnostic[] = [];
  const fallbackNotices: string[] = [];

  if (targetInfo?.diverged) {
    const msg = `Local target branch "${targetInfo.localRef}" (${targetInfo.localCommit?.slice(0, 7)}) and remote "${targetInfo.remoteRef}" (${targetInfo.remoteCommit?.slice(0, 7)}) have diverged; using remote target "${targetDisplayName}" to match CI.`;
    fallbackNotices.push(msg);
    endpointDiagnostics.push({
      code: 'comparison.target-diverged',
      severity: 'warning',
      message: msg,
      repo: guide.repo,
      path: options.relPathForDiag,
      guide: guide.id,
    });
  }

  if (!options.isIntegratedHistorical && !resolvedAuthoredBase) {
    if (fallbackBase) {
      const msg = `Authored comparison.base "${authoredBase}" is unavailable locally; displaying fallback "${baseBranch}" (${fallbackBase.slice(0, 7)}).`;
      fallbackNotices.push(msg);
      endpointDiagnostics.push({
        code: 'comparison.base-fallback',
        severity: 'warning',
        message: msg,
        repo: guide.repo,
        path: options.relPathForDiag,
        guide: guide.id,
      });
    } else {
      const msg = `Authored comparison.base "${authoredBase}" and fallback branch "${baseBranch}" are unavailable locally.`;
      fallbackNotices.push(msg);
      endpointDiagnostics.push({
        code: 'comparison.base-unavailable',
        severity: 'warning',
        message: msg,
        repo: guide.repo,
        path: options.relPathForDiag,
        guide: guide.id,
      });
    }
  }

  let headCommit: string | undefined;
  let headMissing = Boolean(explicitHeadUnavailable);
  if (options.headCommit !== undefined) {
    headCommit = options.headCommit;
  } else if (authoredHead) {
    headCommit = resolveCommit(cwd, authoredHead) ?? undefined;
    if (!headCommit) headMissing = true;
  } else if (!headMissing) {
    headCommit = resolveCommit(cwd, 'HEAD') ?? undefined;
  }

  if (headMissing && authoredHead) {
    const msg = `Authored comparison.head "${authoredHead}" is unavailable locally; comparison diff and coverage cannot substitute an unrelated HEAD.`;
    fallbackNotices.push(msg);
    endpointDiagnostics.push({
      code: 'comparison.head-unavailable',
      severity: 'warning',
      message: msg,
      repo: guide.repo,
      path: options.relPathForDiag,
      guide: guide.id,
    });
  }

  let baseCommit: string | undefined;
  let mergeBase: string | undefined;
  if (options.isIntegratedHistorical && options.forcedBaseCommit) {
    // R356: Integrated/historical view compares S^1..S so unrelated PRs are never mixed into the diff!
    baseCommit = options.forcedBaseCommit;
    mergeBase = options.forcedBaseCommit;
  } else if (targetTip && headCommit && !headMissing) {
    const mbTarget = resolveMergeBase(cwd, targetTip, headCommit).unique ?? targetTip;
    if (mbTarget === headCommit && !isDraft) {
      // Head is already merged into targetTip (e.g. merged participant PR or historical commit):
      // never collapse base..head to an empty head..head diff!
      const historicalBase =
        resolvedAuthoredBase &&
        resolvedAuthoredBase !== headCommit &&
        isGitAncestor(cwd, resolvedAuthoredBase, headCommit)
          ? resolvedAuthoredBase
          : (resolveCommit(cwd, `${headCommit}^1`) ?? resolvedAuthoredBase ?? targetTip);
      baseCommit = historicalBase;
      mergeBase = historicalBase;
    } else {
      baseCommit = resolvedAuthoredBase ?? targetTip;
      if (resolvedAuthoredBase && resolvedAuthoredBase !== mbTarget) {
        if (isGitAncestor(cwd, resolvedAuthoredBase, targetTip)) {
          // R357: Target branch moved ahead & was merged/rebased ("Update branch") -> align with CI merge-base(target, head)!
          mergeBase = mbTarget;
          const msg = `Authored comparison.base (${resolvedAuthoredBase.slice(0, 7)}) is older than current merge-base (${mbTarget.slice(0, 7)}) with "${baseBranch}". Using current merge-base to match CI.`;
          fallbackNotices.push(msg);
          endpointDiagnostics.push({
            code: 'comparison.stale',
            severity: 'warning',
            message: msg,
            repo: guide.repo,
            path: options.relPathForDiag,
            guide: guide.id,
          });
        } else {
          // R367: Declared comparison.base is NOT an ancestor of target branch -> warn & never trust it as base/policy!
          mergeBase = mbTarget;
          const msg = `Authored comparison.base (${resolvedAuthoredBase.slice(0, 7)}) is not an ancestor of target "${baseBranch}" (${targetTip.slice(0, 7)}); using merge-base ${mbTarget.slice(0, 7)} instead.`;
          fallbackNotices.push(msg);
          endpointDiagnostics.push({
            code: 'comparison.mismatch',
            severity: 'warning',
            message: msg,
            repo: guide.repo,
            path: options.relPathForDiag,
            guide: guide.id,
          });
        }
      } else {
        mergeBase = mbTarget;
      }
    }
  } else {
    baseCommit = resolvedAuthoredBase ?? fallbackBase ?? undefined;
    mergeBase =
      baseCommit && headCommit
        ? (resolveMergeBase(cwd, baseCommit, headCommit).unique ?? baseCommit)
        : baseCommit;
  }
  const effectiveBase = mergeBase ?? baseCommit;
  const effectivePolicyRef = options.policyTreeRef ?? targetTip ?? effectiveBase;

  let diff: ComputedDiff | null = null;
  if (options.precomputedDiff !== undefined) {
    diff = options.precomputedDiff;
  } else if (effectiveBase && !headMissing) {
    try {
      diff = isDraft
        ? computeDraftDiff(cwd, guide.repo, effectiveBase, 'worktree', {
            allowCleanFilter: isTrusted,
            allowExternalFilters: Boolean(isTrusted && allowExternalFilters),
          })
        : headCommit
          ? computeCommitDiff(cwd, guide.repo, effectiveBase, headCommit, {
              preloadedBlobs: options.preloadedBlobs
                ? new Map(
                    [...options.preloadedBlobs.entries()].filter(
                      (e): e is [string, Buffer] => e[1] !== null,
                    ),
                  )
                : undefined,
            })
          : null;
    } catch {
      diff = null;
    }
  }
  const isRestrictedDraft = Boolean(isDraft && (diff?.unstagedUnavailable || !isTrusted));

  const diffFiles = diff?.files ?? [];
  let hasMissingLocalBlobs = Boolean(
    diff && (diff.unreadableBlobs.length > 0 || diff.renamesUnverified || diff.files.some(f => f.incomplete)),
  );
  const changedPaths = new Set<string>();
  const diffByBeforePath = new Map<string, DiffFileEntry>();
  const diffByAfterPath = new Map<string, DiffFileEntry>();
  const renamedFromBefore = new Map<string, DiffFileEntry>();
  for (const f of diffFiles) {
    if (f.before) {
      diffByBeforePath.set(f.before.path, f);
      changedPaths.add(f.before.path);
    }
    if (f.after) {
      diffByAfterPath.set(f.after.path, f);
      changedPaths.add(f.after.path);
    }
    if (f.before && f.after && f.before.path !== f.after.path) {
      renamedFromBefore.set(f.before.path, f);
    }
  }

  const expandedList = Object.entries(guide.refs ?? {})
    .filter(([refId]) => !onlyRefIds || onlyRefIds.has(refId))
    .map(([refId, rawRef]) => ({
      refId,
      expanded: expandRef(guide, rawRef),
    }));

  // R358: Only look up tree entries for paths actually referenced outside `diffFiles`!
  const basePathsNeeded = new Set<string>();
  const headPathsNeeded = new Set<string>();
  for (const { expanded } of expandedList) {
    if (expanded.repo !== guide.repo) continue;
    if (expanded.before && !diffByBeforePath.has(expanded.before.path)) {
      basePathsNeeded.add(expanded.before.path);
    }
    if (expanded.after) {
      const targetPath = diffByAfterPath.has(expanded.after.path)
        ? expanded.after.path
        : (renamedFromBefore.get(expanded.after.path)?.after?.path ?? expanded.after.path);
      if (!diffByAfterPath.has(targetPath)) {
        if (isDraft) {
          basePathsNeeded.add(targetPath);
        } else {
          headPathsNeeded.add(targetPath);
        }
      }
    }
  }

  const baseTreeMap = effectiveBase
    ? lookupTreeEntriesTargeted(cwd, effectiveBase, basePathsNeeded)
    : new Map<string, { path: string; mode: string; type: string; oid: string }>();
  const headTreeMap =
    !isDraft && headCommit
      ? lookupTreeEntriesTargeted(cwd, headCommit, headPathsNeeded)
      : new Map<string, { path: string; mode: string; type: string; oid: string }>();

  const blobCache = new Map<string, Buffer | null>();
  if (options.preloadedBlobs) {
    for (const [oid, buf] of options.preloadedBlobs.entries()) {
      blobCache.set(oid, buf);
    }
  }
  for (const f of diffFiles) {
    if (f.before?.bytes) blobCache.set(f.before.object, f.before.bytes);
    if (f.after?.bytes) blobCache.set(f.after.object, f.after.bytes);
  }

  const watchedPathSet = new Set<string>(['.newview/config.yaml']);
  for (const p of changedPaths) watchedPathSet.add(p);

  const oidsNeeded = new Set<string>();
  for (const { expanded } of expandedList) {
    if (expanded.repo !== guide.repo) continue;
    if (expanded.kind === 'file') {
      if (expanded.before?.path) watchedPathSet.add(expanded.before.path);
      if (expanded.after?.path) watchedPathSet.add(expanded.after.path);
      continue;
    }
    if (expanded.before) {
      watchedPathSet.add(expanded.before.path);
      const targetOid =
        diffByBeforePath.get(expanded.before.path)?.before?.object ??
        baseTreeMap.get(expanded.before.path)?.oid;
      if (targetOid && !blobCache.has(targetOid)) oidsNeeded.add(targetOid);
      if (!blobCache.has(expanded.before.blob)) oidsNeeded.add(expanded.before.blob);
    }
    if (expanded.after) {
      watchedPathSet.add(expanded.after.path);
      const targetPath = diffByAfterPath.has(expanded.after.path)
        ? expanded.after.path
        : (renamedFromBefore.get(expanded.after.path)?.after?.path ?? expanded.after.path);
      watchedPathSet.add(targetPath);
      const targetOid =
        diffByAfterPath.get(targetPath)?.after?.object ??
        (isDraft ? baseTreeMap.get(targetPath)?.oid : headTreeMap.get(targetPath)?.oid);
      if (targetOid && !blobCache.has(targetOid)) oidsNeeded.add(targetOid);
      if (!blobCache.has(expanded.after.blob)) oidsNeeded.add(expanded.after.blob);
    }
  }
  if (oidsNeeded.size > 0) {
    // R359: Never crash with an uncaught error when `cwd` is not a Git repository or git is missing!
    try {
      const batch = readBlobsBatch(cwd, oidsNeeded);
      for (const oid of oidsNeeded) blobCache.set(oid, batch.get(oid) ?? null);
    } catch {
      for (const oid of oidsNeeded) blobCache.set(oid, null);
    }
  }

  const decodedLinesCache = new Map<string, string[] | null>();
  const getDecodedLines = (oid: string): string[] | null => {
    if (decodedLinesCache.has(oid)) return decodedLinesCache.get(oid)!;
    let bytes: Buffer | null = null;
    if (blobCache.has(oid)) {
      bytes = blobCache.get(oid)!;
    } else {
      try {
        bytes = readBlobBytes(cwd, oid);
      } catch {
        bytes = null;
      }
      blobCache.set(oid, bytes);
    }
    if (!bytes) {
      decodedLinesCache.set(oid, null);
      return null;
    }
    const dec = decodeStrictUtf8Text(bytes);
    const result = dec.isText && dec.lines ? dec.lines : null;
    decodedLinesCache.set(oid, result);
    return result;
  };

  // PR-3.md New P2 & R369: Derive regenerated files strictly from the target branch tip policy commit!
  const regeneratedRecords: AnalyzedRegeneratedRecord[] = [];
  let regeneratedRules: Array<{ id: string; paths: string[]; excludePaths?: string[] }> = [];
  if (effectivePolicyRef && !options.skipRegenerated) {
    try {
      const targetPolicy = resolvePolicyFromRepo({ cwd, treeRef: effectivePolicyRef, allowDisk: false });
      const effCfg = targetPolicy.config;
      const effLock = targetPolicy.lock;
      const effTeamTpl = effLock
        ? ('builtin' in effLock.source ? undefined : (effLock.teamTemplate ?? effLock.effective))
        : targetPolicy.teamTemplate;
      const effCatalogSettings =
        targetPolicy.catalogSettings ??
        (effCfg?.project.from && targetPolicy.sourceUnavailable && effLock
          ? extractProjectSettingsFromLock(effLock)
          : undefined);
      const pol = effCfg
        ? resolveEffectivePolicy(effCfg, effTeamTpl, { catalogSettings: effCatalogSettings })
        : resolveEffectivePolicy({
            schemaVersion: 1,
            project: { id: guide.repo, repositories: { [guide.repo]: {} } },
            repository: { alias: guide.repo },
          });
      regeneratedRules = pol.exclusions
        .filter(e => e.kind === 'regenerated')
        .map(e => ({ id: e.id, paths: e.paths, excludePaths: e.excludePaths }));
    } catch {
      regeneratedRules = [];
    }
  }
  for (const f of diffFiles) {
    const p = f.after?.path ?? f.before?.path ?? '';
    if (!p || p.endsWith('.newview.yaml')) continue;
    const matched = regeneratedRules.find(r => matchGlob(p, r.paths, r.excludePaths));
    if (!matched) continue;
    const beforeSnap: SnapshotDescriptor | undefined =
      f.before && effectiveBase
        ? {
            scheme: 'newview-git',
            project: projectId,
            alias: guide.repo,
            cwd,
            commit: effectiveBase,
            path: f.before.path,
            blob: f.before.object,
            mode: f.before.mode,
            bytes: f.before.bytes,
          }
        : undefined;
    const afterSnap: SnapshotDescriptor | undefined =
      f.after && (headCommit || isDraft)
        ? {
            scheme: 'newview-git',
            project: projectId,
            alias: guide.repo,
            cwd,
            commit: isDraft ? f.after.object : (headCommit ?? f.after.object),
            path: f.after.path,
            blob: f.after.object,
            mode: f.after.mode,
            bytes: f.after.bytes,
            isDraftBytes: isDraft,
          }
        : undefined;
    regeneratedRecords.push({
      repo: guide.repo,
      path: p,
      change: f.change,
      rule: matched.id,
      beforeSnap,
      afterSnap,
    });
  }

  const refs = new Map<string, AnalyzedRefRecord>();
  const fpInputMap = new Map<string, ResolvedBlockInput>();

  for (const { refId, expanded } of expandedList) {
    if (expanded.kind === 'file') {
      const fexp = expanded as ExpandedFileRef;
      if (fexp.repo !== guide.repo) {
        refs.set(refId, {
          id: refId,
          expanded: fexp,
          status: 'unavailable',
          statusReason: `External repository "${fexp.repo}" is not mapped in this window.`,
          beforePath: fexp.before?.path,
          afterPath: fexp.after?.path,
          beforeMode: fexp.before?.mode,
          afterMode: fexp.after?.mode,
          beforeOid: fexp.before?.object,
          afterOid: fexp.after?.object,
          beforeRange: null,
          afterRange: null,
          beforeAllLines: [],
          afterAllLines: [],
          beforeSelectedLines: [],
          afterSelectedLines: [],
          fpInput: { before: null, after: null },
        });
        fpInputMap.set(refId, { before: null, after: null });
        continue;
      }

      const fres =
        effectiveBase && !headMissing && (isDraft || headCommit)
          ? resolveFileRefInDiff(cwd, fexp, diffFiles, effectiveBase, isDraft ? undefined : headCommit)
          : {
              status: 'unavailable' as const,
              reason: 'Comparison endpoints could not be resolved locally.',
              matchedEvents: [],
            };

      let beforeSnap: SnapshotDescriptor | undefined;
      let afterSnap: SnapshotDescriptor | undefined;
      if (fexp.before && effectiveBase) {
        const bDiff = diffByBeforePath.get(fexp.before.path)?.before;
        const bTree = baseTreeMap.get(fexp.before.path);
        const bOid = bDiff?.object ?? bTree?.oid;
        const bMode = bDiff?.mode ?? bTree?.mode ?? fexp.before.mode;
        if (bOid) {
          beforeSnap = {
            scheme: 'newview-git',
            project: projectId,
            alias: guide.repo,
            cwd,
            commit: effectiveBase,
            path: fexp.before.path,
            blob: bOid,
            mode: bMode,
            bytes: bDiff?.bytes,
          };
        }
      }
      if (fexp.after && !headMissing && (isDraft || headCommit)) {
        const aDiff = diffByAfterPath.get(fexp.after.path)?.after;
        const deletedInDraft =
          isDraft && Boolean(diffByBeforePath.get(fexp.after.path) && !diffByBeforePath.get(fexp.after.path)?.after);
        const aTree = isDraft
          ? (!deletedInDraft ? baseTreeMap.get(fexp.after.path) : undefined)
          : headTreeMap.get(fexp.after.path);
        const aOid = aDiff?.object ?? aTree?.oid;
        const aMode = aDiff?.mode ?? aTree?.mode ?? fexp.after.mode;
        if (aOid) {
          afterSnap = {
            scheme: 'newview-git',
            project: projectId,
            alias: guide.repo,
            cwd,
            commit: isDraft ? aOid : (headCommit ?? aOid),
            path: fexp.after.path,
            blob: aOid,
            mode: aMode,
            bytes: aDiff?.bytes,
            isDraftBytes: isDraft,
          };
        }
      }

      refs.set(refId, {
        id: refId,
        expanded: fexp,
        status: fres.status,
        statusReason: fres.reason,
        beforePath: fexp.before?.path,
        afterPath: fexp.after?.path,
        beforeOid: fexp.before?.object,
        afterOid: fexp.after?.object,
        beforeMode: fexp.before?.mode,
        afterMode: fexp.after?.mode,
        beforeRange: null,
        afterRange: null,
        beforeAllLines: [],
        afterAllLines: [],
        beforeSelectedLines: [],
        afterSelectedLines: [],
        beforeSnap,
        afterSnap,
        fpInput: { before: null, after: null },
      });
      fpInputMap.set(refId, { before: null, after: null });
      continue;
    }

    const texp = expanded as ExpandedTextRef;
    if (texp.repo !== guide.repo) {
      refs.set(refId, {
        id: refId,
        expanded: texp,
        status: 'unavailable',
        statusReason: `External repository "${texp.repo}" is not mapped in this window.`,
        beforePath: texp.before?.path,
        afterPath: texp.after?.path,
        beforeRange: texp.before?.lines ?? null,
        afterRange: texp.after?.lines ?? null,
        beforeAllLines: [],
        afterAllLines: [],
        beforeSelectedLines: [],
        afterSelectedLines: [],
        fpInput: { before: null, after: null },
      });
      fpInputMap.set(refId, { before: null, after: null });
      continue;
    }

    let status: CodeBlockViewModel['status'] = 'verified';
    let statusReason: string | undefined;
    let bAllLines: string[] = [];
    let bSelectedLines: string[] = [];
    let bRange: [number, number] | null = texp.before?.lines ?? null;
    let bOid: string | undefined;
    let beforeSnap: SnapshotDescriptor | undefined;
    let fpBefore: ResolvedBlockInput['before'] = null;

    if (texp.before) {
      const baseDiffSide = diffByBeforePath.get(texp.before.path)?.before;
      const baseTreeEnt = baseTreeMap.get(texp.before.path);
      const targetOid = baseDiffSide?.object ?? baseTreeEnt?.oid ?? null;
      const targetBytes = targetOid
        ? (baseDiffSide?.bytes ?? (blobCache.has(targetOid) ? blobCache.get(targetOid)! : readBlobBytes(cwd, targetOid)))
        : null;

      const res = resolveTextSideInTarget(cwd, texp.before, texp.before.path, targetOid, targetBytes, blobCache);
      if (res.status !== 'verified') {
        status = res.status;
        statusReason = res.reason;
      }

      if (res.status === 'verified' && targetOid && res.lines) {
        const lines = getDecodedLines(targetOid) ?? [];
        bAllLines = lines;
        bRange = res.lines;
        bSelectedLines = lines.slice(res.lines[0] - 1, res.lines[1]);
        bOid = targetOid;
        fpBefore = { digest: digestLines(bSelectedLines), occurrence: res.occurrence ?? 1, path: texp.before.path };
        beforeSnap = {
          scheme: 'newview-git',
          project: projectId,
          alias: guide.repo,
          cwd,
          commit: effectiveBase ?? targetOid,
          path: texp.before.path,
          blob: targetOid,
          mode: baseDiffSide?.mode ?? baseTreeEnt?.mode,
          bytes: targetBytes,
        };
      } else {
        const fallbackOid = targetOid ?? texp.before.blob;
        const fallbackLines = getDecodedLines(fallbackOid);
        if (fallbackLines) {
          bAllLines = fallbackLines;
          const displayRange = res.projectedRange ?? texp.before.lines;
          bRange = displayRange;
          bSelectedLines = fallbackLines.slice(
            Math.max(0, displayRange[0] - 1),
            Math.min(fallbackLines.length, displayRange[1]),
          );
          bOid = fallbackOid;
          if (!targetOid) {
            status = 'stale';
            statusReason = `Before path "${texp.before.path}" is absent in comparison base; showing recorded historical snapshot.`;
          }
        } else if (!targetOid) {
          status = 'unavailable';
          statusReason = `Before path "${texp.before.path}" is absent in comparison base and original blob is unavailable.`;
        } else if (!targetBytes) {
          // R370: Path exists in tree, but Git blob is missing locally (partial/promisor clone)
          status = 'unavailable';
          hasMissingLocalBlobs = true;
          statusReason = `Before blob ${targetOid.slice(0, 7)} for "${texp.before.path}" is not available locally (partial clone).`;
        }
        // R361: Unverified required side of a local change ref MUST change the step fingerprint so stale pushes never stay 'viewed'!
        if (texp.role === 'change') {
          fpBefore = {
            digest: `unresolved:${status}:${digestLines(bSelectedLines)}`,
            occurrence: 0,
            path: texp.before.path,
          };
        }
      }
    }

    let aAllLines: string[] = [];
    let aSelectedLines: string[] = [];
    let aRange: [number, number] | null = texp.after?.lines ?? null;
    let aOid: string | undefined;
    let afterSnap: SnapshotDescriptor | undefined;
    let resolvedAfterPath = texp.after?.path;
    let fpAfter: ResolvedBlockInput['after'] = null;

    if (texp.after) {
      const targetPath = diffByAfterPath.has(texp.after.path)
        ? texp.after.path
        : (renamedFromBefore.get(texp.after.path)?.after?.path ?? texp.after.path);
      resolvedAfterPath = targetPath;

      // NV3-05: Resolve strictly from compared target (worktree/staged draft diff or head tree).
      // When a path has NO base-to-draft diff entry in draft mode, it matches `effectiveBase` (if present) or is absent — NEVER read HEAD!
      let targetOid: string | null = null;
      let targetBytes: Buffer | null = null;
      let targetMode: string | undefined;
      if (!headMissing) {
        const afterDiffSide = diffByAfterPath.get(targetPath)?.after;
        if (afterDiffSide) {
          targetOid = afterDiffSide.object;
          targetMode = afterDiffSide.mode;
          targetBytes =
            afterDiffSide.bytes ??
            (blobCache.has(targetOid) ? blobCache.get(targetOid)! : readBlobBytes(cwd, targetOid));
        } else if (isDraft) {
          const deletedEntry = diffByBeforePath.get(targetPath);
          if (deletedEntry && !deletedEntry.after) {
            targetOid = null;
            targetBytes = null;
          } else {
            const baseEnt = baseTreeMap.get(targetPath);
            const presentInWorktree = isRestrictedDraft || existsSync(join(cwd, targetPath));
            if (baseEnt && presentInWorktree) {
              targetOid = baseEnt.oid;
              targetMode = baseEnt.mode;
              targetBytes = blobCache.has(targetOid) ? blobCache.get(targetOid)! : readBlobBytes(cwd, targetOid);
            }
          }
        } else if (headCommit) {
          const headEnt = headTreeMap.get(targetPath);
          if (headEnt) {
            targetOid = headEnt.oid;
            targetMode = headEnt.mode;
            targetBytes = blobCache.has(targetOid) ? blobCache.get(targetOid)! : readBlobBytes(cwd, targetOid);
          }
        }
      }

      const res = resolveTextSideInTarget(cwd, texp.after, targetPath, targetOid, targetBytes, blobCache);
      if (res.status !== 'verified' && status === 'verified') {
        status = res.status;
        statusReason = res.reason;
      }

      if (res.status === 'verified' && targetOid && res.lines) {
        const lines = targetBytes
          ? (decodeStrictUtf8Text(targetBytes).lines ?? [])
          : (getDecodedLines(targetOid) ?? []);
        aAllLines = lines;
        aRange = res.lines;
        aSelectedLines = lines.slice(res.lines[0] - 1, res.lines[1]);
        aOid = targetOid;
        // R360: Always fingerprint with the authored path (`texp.after.path`) so pure renames don't invalidate viewed steps!
        fpAfter = { digest: digestLines(aSelectedLines), occurrence: res.occurrence ?? 1, path: texp.after.path };
        afterSnap = {
          scheme: 'newview-git',
          project: projectId,
          alias: guide.repo,
          cwd,
          commit: isDraft ? targetOid : (headCommit ?? targetOid),
          path: targetPath,
          blob: targetOid,
          mode: targetMode,
          bytes: targetBytes,
          isDraftBytes: isDraft,
        };
      } else {
        const fallbackBytes = targetBytes ?? blobCache.get(texp.after.blob) ?? readBlobBytes(cwd, texp.after.blob);
        const fallbackDec = fallbackBytes ? decodeStrictUtf8Text(fallbackBytes) : null;
        if (fallbackDec?.isText && fallbackDec.lines) {
          aAllLines = fallbackDec.lines;
          const displayRange = res.projectedRange ?? texp.after.lines;
          aRange = displayRange;
          aSelectedLines = fallbackDec.lines.slice(
            Math.max(0, displayRange[0] - 1),
            Math.min(fallbackDec.lines.length, displayRange[1]),
          );
          aOid = targetOid ?? texp.after.blob;
          if (!targetOid) {
            status = 'stale';
            statusReason = `Path "${targetPath}" is absent in the compared revision; showing recorded historical snapshot.`;
          }
        } else if (!targetOid) {
          status = 'unavailable';
          statusReason = `Path "${targetPath}" is absent in the compared revision and original blob is unavailable.`;
        } else if (!targetBytes) {
          // R370: Distinguish locally-missing blob (partial clone) from absent path!
          status = 'unavailable';
          hasMissingLocalBlobs = true;
          statusReason = `Blob ${targetOid.slice(0, 7)} for "${targetPath}" is not available locally (partial clone).`;
        }
        // R361: Unverified required side of a local change ref MUST mutate step fingerprint so stale pushes reopen as updated!
        if (texp.role === 'change') {
          fpAfter = {
            digest: `unresolved:${status}:${digestLines(aSelectedLines)}`,
            occurrence: 0,
            path: texp.after.path,
          };
        }
      }
    }

    const fpInput: ResolvedBlockInput = { before: fpBefore, after: fpAfter };
    fpInputMap.set(refId, fpInput);
    refs.set(refId, {
      id: refId,
      expanded: texp,
      status,
      statusReason,
      beforePath: texp.before?.path,
      afterPath: resolvedAfterPath,
      beforeOid: bOid,
      afterOid: aOid,
      beforeRange: bRange,
      afterRange: aRange,
      beforeAllLines: bAllLines,
      afterAllLines: aAllLines,
      beforeSelectedLines: bSelectedLines,
      afterSelectedLines: aSelectedLines,
      beforeSnap,
      afterSnap,
      fpInput,
    });
  }

  const fingerprints = new Map<string, string>();
  for (const s of guide.steps) {
    if (onlyRefIds) {
      const needed = collectLocalRefIdsForStep(guide, s.id);
      let allResolved = true;
      for (const rid of needed) {
        if (!onlyRefIds.has(rid)) {
          allResolved = false;
          break;
        }
      }
      if (!allResolved) continue;
    }
    fingerprints.set(s.id, computeStepFingerprint(guide, s, fpInputMap));
  }

  return {
    repo: guide.repo,
    guideId: guide.id,
    guide,
    cwd,
    authoredBase,
    authoredHead,
    baseCommit,
    mergeBase,
    headCommit,
    comparisonFallbackNotice: fallbackNotices.length > 0 ? fallbackNotices.join(' ') : undefined,
    endpointDiagnostics,
    isDraft,
    isRestrictedDraft,
    watchedPaths: [...watchedPathSet].sort(),
    refs,
    fingerprints,
    diffFiles,
    changedPaths,
    regeneratedRecords,
    diff,
    hasMissingLocalBlobs,
    isBare,
  };
}

interface DiskSnapshotSpec {
  scheme: 'newview-git' | 'newview-remote';
  project: string;
  alias: string;
  commit: string;
  path: string;
  blob: string;
  mode?: string;
}

interface DiskRefRecord extends Omit<AnalyzedRefRecord, 'beforeSnap' | 'afterSnap' | 'beforeAllLines' | 'afterAllLines'> {
  beforeAllLines?: string[];
  afterAllLines?: string[];
  beforeLinesIdx?: number;
  afterLinesIdx?: number;
  beforeSnap?: DiskSnapshotSpec;
  afterSnap?: DiskSnapshotSpec;
}

interface DiskRegeneratedRecord {
  repo: string;
  path: string;
  change: string;
  rule?: string;
  beforeSnap?: DiskSnapshotSpec;
  afterSnap?: DiskSnapshotSpec;
}

interface CachedSingleParticipantPayload {
  authoredBase: string;
  authoredHead?: string;
  baseCommit?: string;
  mergeBase?: string;
  headCommit?: string;
  comparisonFallbackNotice?: string;
  endpointDiagnostics: Diagnostic[];
  watchedPaths: string[];
  linesPool?: string[][];
  refs: DiskRefRecord[];
  fingerprints: Array<[string, string]>;
  diffFiles: DiffFileEntry[];
  changedPaths: string[];
  regeneratedRecords: DiskRegeneratedRecord[];
  checkOutcome: {
    diagnostics: Diagnostic[];
    data?: CheckOutcome['data'];
  };
}

function createLinesPool(): {
  pool: string[][];
  intern: (lines: string[], keyHint?: string) => number;
} {
  const pool: string[][] = [];
  const byRef = new Map<string[], number>();
  const byKey = new Map<string, number>();
  const intern = (lines: string[], keyHint?: string): number => {
    if (lines.length === 0) return -1;
    const existingRef = byRef.get(lines);
    if (existingRef !== undefined) return existingRef;
    if (keyHint) {
      const existingKey = byKey.get(keyHint);
      if (existingKey !== undefined && pool[existingKey].length === lines.length) {
        byRef.set(lines, existingKey);
        return existingKey;
      }
    }
    const idx = pool.length;
    pool.push(lines);
    byRef.set(lines, idx);
    if (keyHint) byKey.set(keyHint, idx);
    return idx;
  };
  return { pool, intern };
}

function stripSnapshotForDisk(snap: SnapshotDescriptor | undefined): DiskSnapshotSpec | undefined {
  if (!snap || snap.isDraftBytes) return undefined;
  return {
    scheme: snap.scheme,
    project: snap.project,
    alias: snap.alias,
    commit: snap.commit,
    path: snap.path,
    blob: snap.blob,
    ...(snap.mode ? { mode: snap.mode } : {}),
  };
}

function hydrateDiskSnapshot(spec: DiskSnapshotSpec | undefined, liveCwd: string): SnapshotDescriptor | undefined {
  if (!spec) return undefined;
  return {
    scheme: spec.scheme,
    project: spec.project,
    alias: spec.alias,
    cwd: liveCwd,
    commit: spec.commit,
    path: spec.path,
    blob: spec.blob,
    ...(spec.mode ? { mode: spec.mode } : {}),
  };
}

function stripDiffFilesForSerialization(files: DiffFileEntry[]): DiffFileEntry[] {
  return files.map(f => ({
    ...f,
    before: f.before
      ? {
          path: f.before.path,
          object: f.before.object,
          mode: f.before.mode,
          lines: [],
          ...(f.before.unreadable ? { unreadable: true } : {}),
        }
      : null,
    after: f.after
      ? {
          path: f.after.path,
          object: f.after.object,
          mode: f.after.mode,
          lines: [],
          ...(f.after.unreadable ? { unreadable: true } : {}),
        }
      : null,
  }));
}

function computeParticipantDiskCacheContext(options: {
  codeCwd: string;
  projectId: string;
  storageAlias: string;
  guidePath: string;
  guideContentOid: string;
  codeBaseCommit: string;
  codeHeadCommit: string;
  effectiveBaseCommit: string;
  baseBranch: string;
  targetBranchTip: string;
  policyTreeRef: string;
  isHistoricalReadOnly: boolean;
  isIntegratedHistorical: boolean;
  config: ConfigDoc | null;
  catalogRepositories?: Record<string, RepositoryIdentity>;
  walkthroughCacheRoot?: string;
}): {
  commonGitDir: string;
  participantKey: string;
  projectId: string;
  storageAlias: string;
  walkthroughCacheRoot?: string;
} | null {
  const gitDirs = resolveGitDirFast(options.codeCwd);
  if (!gitDirs) return null;
  const format = getObjectFormat(options.codeCwd);
  const lockPath = options.config?.repository.policyLock?.lock ?? '.newview/policy.lock.yaml';
  const specs = [
    `${options.policyTreeRef}:.newview/config.yaml`,
    `${options.policyTreeRef}:${lockPath}`,
    `${options.policyTreeRef}:.newview/team-template.yaml`,
    `${options.codeHeadCommit}:.newview/local-setup.yaml`,
    `${options.policyTreeRef}:.newview/local-setup.yaml`,
  ];
  const checked = checkObjectsBatch(options.codeCwd, specs);
  const policyConfigBlobOid = checked.get(`${options.policyTreeRef}:.newview/config.yaml`)?.oid ?? '';
  const policyLockBlobOid = checked.get(`${options.policyTreeRef}:${lockPath}`)?.oid ?? '';
  const teamTemplateBlobOid =
    checked.get(`${options.policyTreeRef}:.newview/team-template.yaml`)?.oid ??
    options.config?.repository.policyLock?.blob ??
    '';
  const catalogBlobOid = createHash('sha256')
    .update(JSON.stringify(options.catalogRepositories ?? {}), 'utf8')
    .digest('hex');
  const setupBlobOids: string[] = [];
  const headSetup = checked.get(`${options.codeHeadCommit}:.newview/local-setup.yaml`)?.oid;
  const polSetup = checked.get(`${options.policyTreeRef}:.newview/local-setup.yaml`)?.oid;
  if (headSetup) setupBlobOids.push(`head:${headSetup}`);
  if (polSetup) setupBlobOids.push(`policy:${polSetup}`);

  const participantKey = computeWalkthroughParticipantKey({
    objectFormat: format,
    guidePath: options.guidePath,
    guideContentOid: options.guideContentOid,
    codeBaseCommit: options.codeBaseCommit,
    codeHeadCommit: options.codeHeadCommit,
    effectiveBaseCommit: options.effectiveBaseCommit,
    baseBranch: options.baseBranch,
    targetBranchTip: options.targetBranchTip,
    isHistoricalReadOnly: options.isHistoricalReadOnly,
    isIntegratedHistorical: options.isIntegratedHistorical,
    policyConfigBlobOid,
    policyLockBlobOid,
    teamTemplateBlobOid,
    catalogBlobOid,
    setupBlobOids,
  });

  return {
    commonGitDir: gitDirs.commonDir,
    participantKey,
    projectId: options.projectId,
    storageAlias: options.storageAlias,
    walkthroughCacheRoot: options.walkthroughCacheRoot,
  };
}

function serializeParticipantForDisk(
  ag: AnalyzedSingleGuide,
  checkOutcome: { diagnostics: Diagnostic[]; data?: CheckOutcome['data'] },
): CachedSingleParticipantPayload {
  const { pool, intern } = createLinesPool();
  const refs: DiskRefRecord[] = [];
  for (const r of ag.refs.values()) {
    const { beforeAllLines, afterAllLines, beforeSnap, afterSnap, ...rest } = r;
    const beforeKey = beforeSnap?.blob ? `b:${beforeSnap.blob}` : r.beforePath ? `bp:${r.beforePath}:${beforeAllLines.length}` : undefined;
    const afterKey = afterSnap?.blob ? `a:${afterSnap.blob}` : r.afterPath ? `ap:${r.afterPath}:${afterAllLines.length}` : undefined;
    refs.push({
      ...rest,
      beforeLinesIdx: intern(beforeAllLines, beforeKey),
      afterLinesIdx: intern(afterAllLines, afterKey),
      beforeSnap: stripSnapshotForDisk(beforeSnap),
      afterSnap: stripSnapshotForDisk(afterSnap),
    });
  }
  return {
    authoredBase: ag.authoredBase,
    authoredHead: ag.authoredHead,
    baseCommit: ag.baseCommit,
    mergeBase: ag.mergeBase,
    headCommit: ag.headCommit,
    comparisonFallbackNotice: ag.comparisonFallbackNotice,
    endpointDiagnostics: ag.endpointDiagnostics,
    watchedPaths: ag.watchedPaths,
    linesPool: pool,
    refs,
    fingerprints: [...ag.fingerprints.entries()],
    diffFiles: stripDiffFilesForSerialization(ag.diffFiles),
    changedPaths: [...ag.changedPaths],
    regeneratedRecords: ag.regeneratedRecords.map(rec => ({
      repo: rec.repo,
      path: rec.path,
      change: rec.change,
      ...(rec.rule ? { rule: rec.rule } : {}),
      beforeSnap: stripSnapshotForDisk(rec.beforeSnap),
      afterSnap: stripSnapshotForDisk(rec.afterSnap),
    })),
    checkOutcome: {
      diagnostics: checkOutcome.diagnostics,
      data: checkOutcome.data,
    },
  };
}

function hydrateParticipantFromDisk(
  payload: CachedSingleParticipantPayload,
  guide: GuideDoc,
  liveCwd: string,
): {
  analyzed: AnalyzedSingleGuide;
  checkOutcome: { diagnostics: Diagnostic[]; data?: CheckOutcome['data'] };
} {
  const isBare = isBareGitRepo(liveCwd);
  const pool = payload.linesPool ?? [];
  const refs = new Map<string, AnalyzedRefRecord>();
  for (const r of payload.refs) {
    const { beforeLinesIdx, afterLinesIdx, beforeAllLines, afterAllLines, beforeSnap, afterSnap, ...rest } = r;
    refs.set(r.id, {
      ...rest,
      beforeAllLines:
        beforeAllLines ?? (beforeLinesIdx !== undefined && beforeLinesIdx >= 0 ? (pool[beforeLinesIdx] ?? []) : []),
      afterAllLines:
        afterAllLines ?? (afterLinesIdx !== undefined && afterLinesIdx >= 0 ? (pool[afterLinesIdx] ?? []) : []),
      beforeSnap: hydrateDiskSnapshot(beforeSnap, liveCwd),
      afterSnap: hydrateDiskSnapshot(afterSnap, liveCwd),
    });
  }
  const analyzed: AnalyzedSingleGuide = {
    repo: guide.repo,
    guideId: guide.id,
    guide,
    cwd: liveCwd,
    authoredBase: payload.authoredBase,
    authoredHead: payload.authoredHead,
    baseCommit: payload.baseCommit,
    mergeBase: payload.mergeBase,
    headCommit: payload.headCommit,
    comparisonFallbackNotice: payload.comparisonFallbackNotice,
    endpointDiagnostics: payload.endpointDiagnostics,
    isDraft: false,
    isRestrictedDraft: false,
    watchedPaths: payload.watchedPaths,
    refs,
    fingerprints: new Map(payload.fingerprints),
    diffFiles: payload.diffFiles,
    changedPaths: new Set(payload.changedPaths),
    regeneratedRecords: payload.regeneratedRecords.map(rec => ({
      repo: rec.repo,
      path: rec.path,
      change: rec.change,
      ...(rec.rule ? { rule: rec.rule } : {}),
      beforeSnap: hydrateDiskSnapshot(rec.beforeSnap, liveCwd),
      afterSnap: hydrateDiskSnapshot(rec.afterSnap, liveCwd),
    })),
    hasMissingLocalBlobs: false,
    isBare,
  };
  return { analyzed, checkOutcome: payload.checkOutcome };
}

interface OpenedGuidePreamble {
  rawStorageHead?: string;
  config: ConfigDoc | null;
  loadedClones: ReturnType<typeof safeLoadClonesFile>;
  catalog: ReturnType<typeof resolveEffectiveProjectCatalog>;
  rawProjectId?: string;
  projectId: string;
  isDedicatedStorage: boolean;
  extraDiagnostics: Diagnostic[];
  codeCwd?: string;
  isStorageBare: boolean;
  isCodeBare: boolean;
  headGuideEntry: ReturnType<typeof readTreeEntry>;
  guideMatchesHead: boolean;
  authoredBase: string;
  authoredHead?: string;
  isDraft: boolean;
  headCommit?: string;
  explicitHeadUnavailable: boolean;
  isIntegratedHistorical: boolean;
  historicalBase?: string;
  targetBranchTip: string | null;
  preResolvedAuthoredBase: string | null;
  preEffectiveBaseForCache?: string;
  openedDiskCacheCtx: ReturnType<typeof computeParticipantDiskCacheContext>;
  cachedPayload: CachedSingleParticipantPayload | null;
}

function resolveOpenedGuidePreamble(options: {
  cwd: string;
  relPath: string;
  source: string;
  baseBranch: string;
  isTrusted: boolean;
  guide: GuideDoc;
  clonesPath?: string;
  historicalCommit?: string;
  isHistoricalReadOnly?: boolean;
  useDiskCache: boolean;
  walkthroughCacheRoot?: string;
}): OpenedGuidePreamble {
  const { cwd, relPath, source, baseBranch, isTrusted, guide, clonesPath, historicalCommit, useDiskCache } = options;
  const rawStorageHead =
    (historicalCommit ? resolveCommit(cwd, historicalCommit) : null) ??
    resolveHeadFast(cwd) ??
    resolveCommit(cwd, 'HEAD') ??
    undefined;
  const config = getRepoConfig(cwd, rawStorageHead);

  // Nav-3 & Nav-4 Item #5: Load private clones safely & resolve project catalog via verified policy-tree lock!
  const loadedClones = safeLoadClonesFile(clonesPath);
  const catalog = resolveEffectiveProjectCatalog(cwd, config, loadedClones.clones, {
    treeRef: rawStorageHead,
  });
  // R362: Preserve exact `rawProjectId` (undefined when no project.id exists) separate from display fallback!
  const rawProjectId = catalog.projectId;
  const projectId = rawProjectId ?? guide.repo;

  // Nav-5/Nav-7 Item #1: Resolve code repository separately when the opened guide lives in a `mode: reviews` store!
  const isDedicatedStorage = config?.repository.mode === 'reviews';
  const extraDiagnostics: Diagnostic[] = [];
  let codeCwd: string | undefined = cwd;

  if (isDedicatedStorage) {
    const mappedCode = resolveClonePath(loadedClones.clones, rawProjectId, guide.repo);
    const validRoot =
      mappedCode &&
      existsSync(mappedCode) &&
      (() => {
        const tl = resolveGitRepoRoot(mappedCode);
        return Boolean(tl && canonicalizeFsPath(tl) === canonicalizeFsPath(mappedCode));
      })();
    if (validRoot && mappedCode) {
      codeCwd = mappedCode;
    } else {
      codeCwd = undefined;
      extraDiagnostics.push({
        code: 'multirepo.code-checkout-unavailable',
        severity: 'warning',
        message: `Guide "${guide.id}" is stored in a dedicated reviews repository, and code checkout for "${guide.repo}" is not mapped to a valid Git repository root.`,
        repo: guide.repo,
        guide: guide.id,
        path: relPath,
      });
    }
  }

  // R364 & Phase 4A-1: Compare guide source against storage HEAD OID in-process (SHA-1 & SHA-256, 0 `readBlobBytes` spawns!)
  const isStorageBare = isBareGitRepo(cwd);
  const isCodeBare = Boolean(codeCwd && isBareGitRepo(codeCwd));
  const headGuideEntry = rawStorageHead ? readTreeEntry(cwd, rawStorageHead, relPath) : null;
  const guideMatchesHead = (() => {
    if (!headGuideEntry) return false;
    const fmt: 'sha1' | 'sha256' = headGuideEntry.oid.length === 64 ? 'sha256' : 'sha1';
    const rawBuf = Buffer.from(source, 'utf8');
    if (gitBlobOid(rawBuf, fmt) === headGuideEntry.oid) return true;
    if (source.includes('\r\n')) {
      if (gitBlobOid(Buffer.from(source.replace(/\r\n/g, '\n'), 'utf8'), fmt) === headGuideEntry.oid) {
        return true;
      }
    }
    if (isTrusted && !isStorageBare) {
      try {
        if (hashWorkingBytesClean(cwd, relPath, rawBuf).oid === headGuideEntry.oid) return true;
      } catch {
        // Fallback: treat as non-matching draft
      }
    }
    return false;
  })();

  const authoredBase = guide.comparison.base;
  const authoredHead = guide.comparison.head;
  const isDraft =
    !historicalCommit && !isDedicatedStorage && !isStorageBare && !isCodeBare && !guideMatchesHead && !authoredHead;

  // Nav-5/Nav-7 Item #1, R356, R365: Determine whether this committed guide is already integrated on the default branch
  // (even when HEAD is on a feature branch or detached!) and resolve its integrating commit S + parent S^1!
  let headCommit: string | undefined;
  let explicitHeadUnavailable = false;
  let isIntegratedHistorical = Boolean(historicalCommit) && !authoredHead;
  let historicalBase: string | undefined;

  const histCacheKey =
    codeCwd && !isDraft && !isDedicatedStorage && rawStorageHead && headGuideEntry && !authoredHead && !historicalCommit
      ? [
          cwd,
          codeCwd,
          rawStorageHead,
          relPath,
          headGuideEntry.oid,
          baseBranch,
          resolveRefFast(codeCwd, `refs/remotes/origin/${baseBranch}`) ?? '',
          resolveRefFast(codeCwd, `refs/heads/${baseBranch}`) ?? '',
          resolveRefFast(codeCwd, 'refs/remotes/origin/HEAD') ?? '',
          resolveRefFast(codeCwd, 'refs/heads/main') ?? '',
          resolveRefFast(codeCwd, 'refs/heads/master') ?? '',
          authoredBase,
          authoredHead ?? '',
          historicalCommit ?? '',
          getGitMetaRefsSigFast(codeCwd),
        ].join('\0')
      : null;

  const cachedHist = histCacheKey ? getHistoricalResolutionWorkerCache(histCacheKey) : undefined;
  if (cachedHist) {
    headCommit = cachedHist.headCommit;
    isIntegratedHistorical = cachedHist.isIntegratedHistorical;
    historicalBase = cachedHist.historicalBase;
  } else {
    if (!codeCwd) {
      headCommit = undefined;
      explicitHeadUnavailable = Boolean(authoredHead);
    } else if (authoredHead) {
      const resolved = resolveCommit(codeCwd, authoredHead);
      if (resolved) {
        headCommit = resolved;
      } else {
        headCommit = undefined;
        explicitHeadUnavailable = true;
      }
    } else if (isDedicatedStorage) {
      headCommit = undefined;
      explicitHeadUnavailable = true;
      extraDiagnostics.push({
        code: 'comparison.head-unavailable',
        severity: 'warning',
        message: `Guide "${guide.id}" lives in dedicated review storage without a pinned comparison.head for "${guide.repo}".`,
        repo: guide.repo,
        guide: guide.id,
        path: relPath,
      });
    } else if (historicalCommit) {
      const resolved = resolveCommit(codeCwd, historicalCommit);
      if (resolved) {
        headCommit = resolved;
      } else {
        headCommit = undefined;
        explicitHeadUnavailable = true;
      }
    } else if (guideMatchesHead && rawStorageHead) {
      const onDefaultTip = isCommitOnDefaultBranch(codeCwd, rawStorageHead);
      // R365: Also detect an already-integrated guide when HEAD is on a feature branch or detached by checking merge-base(HEAD, default)!
      let defaultBranchTipForLookup: string | null = null;
      if (onDefaultTip) {
        defaultBranchTipForLookup = rawStorageHead;
      } else {
        const defTip =
          resolveTargetBranchInfo(codeCwd, baseBranch)?.commit ??
          resolveDefaultBranchRefs(codeCwd)
            .map(r => resolveCommit(codeCwd, r))
            .find((c): c is string => Boolean(c)) ??
          null;
        if (defTip && headGuideEntry) {
          const mb = resolveMergeBase(codeCwd, defTip, rawStorageHead).unique;
          if (mb && readTreeEntry(cwd, mb, relPath)?.oid === headGuideEntry.oid) {
            defaultBranchTipForLookup = defTip;
          }
        }
      }

      if (defaultBranchTipForLookup) {
        isIntegratedHistorical = true;
        const hist = resolveHistoricalCodeRevisionForGuide({
          storageCwd: cwd,
          codeCwd,
          discoveryCommit: defaultBranchTipForLookup,
          guidePath: relPath,
          guide,
          fromDefaultBranch: true,
        });
        if (hist.codeRevision) {
          headCommit = hist.codeRevision;
        } else {
          headCommit = undefined;
          extraDiagnostics.push({
            code: 'comparison.head-unavailable',
            severity: 'warning',
            message: hist.codeRevisionReason ?? `Unable to determine historical integrating revision for "${guide.id}".`,
            repo: guide.repo,
            guide: guide.id,
            path: relPath,
          });
        }
      } else {
        headCommit = resolveHeadFast(codeCwd) ?? resolveCommit(codeCwd, 'HEAD') ?? undefined;
      }
    } else {
      headCommit = resolveHeadFast(codeCwd) ?? resolveCommit(codeCwd, 'HEAD') ?? undefined;
    }

    // D08 = B (R356, N304): Resolve integrated historical base across squash, merge commit, fast-forward, rebase-merge, and pinned head!
    historicalBase =
      isIntegratedHistorical && codeCwd && headCommit
        ? resolveIntegratedHistoricalBase(codeCwd, guide, headCommit, Boolean(authoredHead))
        : undefined;

    // Never cache negative results (`headCommit === undefined`) or error states!
    if (histCacheKey && headCommit && !explicitHeadUnavailable && extraDiagnostics.length === 0) {
      setHistoricalResolutionWorkerCache(histCacheKey, {
        headCommit,
        isIntegratedHistorical,
        historicalBase,
      });
    }
  }

  // D06 (R369, N303): Resolve remote-preferred target branch tip so policy & regenerated checks match CI `--policy-ref TARGET`!
  const targetBranchInfo = codeCwd && !isIntegratedHistorical ? resolveTargetBranchInfo(codeCwd, baseBranch) : null;
  const targetBranchTip = targetBranchInfo?.commit ?? null;

  // Analyze the opened guide strictly against `codeCwd` (if mapped)
  if (codeCwd && isPartialCloneRepo(codeCwd) && !probeGitCapabilities().supportsNoLazyFetch) {
    extraDiagnostics.push({
      code: 'git.unsupported',
      severity: 'error',
      message:
        'Installed Git version does not reliably support GIT_NO_LAZY_FETCH on partial/promisor clones (Git >= 2.45 required).',
      repo: guide.repo,
      guide: guide.id,
      path: relPath,
    });
  }

  // Compute disk cache key candidate for opened guide BEFORE expensive analysis (`W01`/`W06`).
  const canUseOpenedDiskCache = Boolean(
    useDiskCache && !isDraft && guideMatchesHead && headGuideEntry && codeCwd && headCommit && !explicitHeadUnavailable,
  );
  const preResolvedAuthoredBase = codeCwd ? resolveCommit(codeCwd, authoredBase) : null;
  const preEffectiveBaseForCache = (() => {
    if (!codeCwd || !headCommit) return undefined;
    if (isIntegratedHistorical && historicalBase) return historicalBase;
    if (targetBranchTip) {
      const mb = resolveMergeBase(codeCwd, targetBranchTip, headCommit).unique ?? targetBranchTip;
      if (mb === headCommit) {
        return preResolvedAuthoredBase &&
          preResolvedAuthoredBase !== headCommit &&
          isGitAncestor(codeCwd, preResolvedAuthoredBase, headCommit)
          ? preResolvedAuthoredBase
          : (resolveCommit(codeCwd, `${headCommit}^1`) ?? preResolvedAuthoredBase ?? targetBranchTip);
      }
      return mb;
    }
    const baseCand = preResolvedAuthoredBase ?? undefined;
    return baseCand ? (resolveMergeBase(codeCwd, baseCand, headCommit).unique ?? baseCand) : undefined;
  })();
  const prePolicyRefForCache = targetBranchTip ?? preEffectiveBaseForCache ?? authoredBase;

  const openedDiskCacheCtx =
    canUseOpenedDiskCache && codeCwd && headCommit && preEffectiveBaseForCache && headGuideEntry
      ? computeParticipantDiskCacheContext({
          codeCwd,
          projectId,
          storageAlias: config?.repository.alias ?? guide.repo,
          guidePath: relPath,
          guideContentOid: headGuideEntry.oid,
          codeBaseCommit: preResolvedAuthoredBase ?? preEffectiveBaseForCache,
          codeHeadCommit: headCommit,
          effectiveBaseCommit: preEffectiveBaseForCache,
          baseBranch,
          targetBranchTip: targetBranchTip ?? '',
          policyTreeRef: prePolicyRefForCache,
          isHistoricalReadOnly: Boolean(options.isHistoricalReadOnly),
          isIntegratedHistorical: Boolean(isIntegratedHistorical && historicalBase),
          config,
          catalogRepositories: catalog.repositories,
          walkthroughCacheRoot: options.walkthroughCacheRoot,
        })
      : null;

  const cachedPayload =
    openedDiskCacheCtx && codeCwd
      ? readWalkthroughCacheEntry<CachedSingleParticipantPayload>(openedDiskCacheCtx)
      : null;

  return {
    rawStorageHead,
    config,
    loadedClones,
    catalog,
    rawProjectId,
    projectId,
    isDedicatedStorage,
    extraDiagnostics,
    codeCwd,
    isStorageBare,
    isCodeBare,
    headGuideEntry,
    guideMatchesHead,
    authoredBase,
    authoredHead,
    isDraft,
    headCommit,
    explicitHeadUnavailable,
    isIntegratedHistorical,
    historicalBase,
    targetBranchTip,
    preResolvedAuthoredBase,
    preEffectiveBaseForCache,
    openedDiskCacheCtx,
    cachedPayload,
  };
}

function buildColdAnalysis(options: {
  cwd: string;
  relPath: string;
  source: string;
  baseBranch: string;
  isTrusted: boolean;
  allowExternalFilters?: boolean;
  guide: GuideDoc;
  preParsedAst?: { doc: ParsedYamlResult['doc']; lineCounter: ParsedYamlResult['lineCounter'] };
  preParsedPointerLocations?: Record<string, { line?: number; column?: number }>;
  clonesPath?: string;
  selectedRefs: Record<string, string>;
  trustedWorkspaceRoots?: string[];
  historicalCommit?: string;
  isHistoricalReadOnly?: boolean;
  phase?: WalkthroughLoadPhase;
  onlyRefIds?: Set<string>;
  precomputedOpenedDiff?: ComputedDiff | null;
  preloadedOpenedBlobs?: Map<string, Buffer | null>;
  preResolvedPreamble?: OpenedGuidePreamble;
  useDiskCache?: boolean;
  walkthroughCacheRoot?: string;
  skipLocalPlans?: boolean;
  isCancelled?: () => boolean;
}): AnalyzedGuideSnapshot {
  const {
    cwd,
    relPath,
    source,
    baseBranch,
    isTrusted,
    allowExternalFilters,
    guide,
    clonesPath,
    selectedRefs,
    trustedWorkspaceRoots,
    historicalCommit,
  } = options;
  const requestedPhase: WalkthroughLoadPhase = options.phase ?? 'full';
  const useDiskCache = options.useDiskCache !== false;

  const preamble =
    options.preResolvedPreamble ??
    resolveOpenedGuidePreamble({
      cwd,
      relPath,
      source,
      baseBranch,
      isTrusted,
      guide,
      clonesPath,
      historicalCommit,
      isHistoricalReadOnly: options.isHistoricalReadOnly,
      useDiskCache,
      walkthroughCacheRoot: options.walkthroughCacheRoot,
    });

  const {
    rawStorageHead,
    config,
    loadedClones,
    catalog,
    rawProjectId,
    projectId,
    isDedicatedStorage,
    extraDiagnostics,
    codeCwd,
    isStorageBare,
    isCodeBare,
    guideMatchesHead,
    authoredBase,
    authoredHead,
    isDraft,
    headCommit,
    explicitHeadUnavailable,
    isIntegratedHistorical,
    historicalBase,
    targetBranchTip,
    openedDiskCacheCtx,
  } = preamble;

  let openedFromDiskCache = false;
  let openedHydrated: { analyzed: AnalyzedSingleGuide; checkOutcome: { diagnostics: Diagnostic[]; data?: CheckOutcome['data'] } } | null = null;
  if (preamble.cachedPayload && codeCwd) {
    openedHydrated = hydrateParticipantFromDisk(preamble.cachedPayload, guide, codeCwd);
    openedFromDiskCache = true;
  }

  const isPhase1Partial = requestedPhase === 'initial' && !openedFromDiskCache;

  if (options.isCancelled?.()) {
    throw new Error('CANCELLED');
  }

  const openedAnalyzed: AnalyzedSingleGuide = openedHydrated
    ? openedHydrated.analyzed
    : codeCwd
      ? analyzeSingleGuide({
          cwd: codeCwd,
          guide,
          baseBranch,
          projectId,
          isTrusted,
          allowExternalFilters,
          isDraft,
          headCommit,
          forcedBaseCommit: historicalBase,
          isIntegratedHistorical: Boolean(isIntegratedHistorical && historicalBase),
          policyTreeRef: targetBranchTip ?? undefined,
          explicitHeadUnavailable,
          relPathForDiag: relPath,
          precomputedDiff: options.precomputedOpenedDiff,
          preloadedBlobs: options.preloadedOpenedBlobs,
          onlyRefIds: isPhase1Partial ? options.onlyRefIds : undefined,
          skipRegenerated: isPhase1Partial,
        })
      : {
          repo: guide.repo,
          guideId: guide.id,
          guide,
          cwd,
          authoredBase,
          authoredHead,
          comparisonFallbackNotice: `Code repository "${guide.repo}" is not mapped locally.`,
          endpointDiagnostics: [],
          isDraft: false,
          isRestrictedDraft: false,
          watchedPaths: ['.newview/config.yaml'],
          refs: new Map(),
          fingerprints: new Map(guide.steps.map(s => [s.id, computeStepFingerprint(guide, s, new Map())])),
          diffFiles: [],
          changedPaths: new Set(),
          regeneratedRecords: [],
          isBare: isStorageBare,
        };

  const effectiveBase = openedAnalyzed.mergeBase ?? openedAnalyzed.baseCommit;
  const effectivePolicyRef = targetBranchTip ?? effectiveBase ?? authoredBase;

  // R353: Separate policy-approved remotes (from policy tree) from worktree/PR-proposed remotes!
  let approvedRepositories: Record<string, RepositoryIdentity> = {};
  const proposedRepositories: Record<string, RepositoryIdentity> = {};
  if (effectivePolicyRef) {
    try {
      const policyRepoCfg = resolvePolicyFromRepo({
        cwd,
        treeRef: effectivePolicyRef,
        allowDisk: false,
      }).config;
      const policyCat = resolveEffectiveProjectCatalog(cwd, policyRepoCfg, loadedClones.clones, {
        treeRef: effectivePolicyRef,
      });
      approvedRepositories = { ...policyCat.repositories };
    } catch {
      approvedRepositories = {};
    }
  }
  const candidateRepos: Record<string, RepositoryIdentity> = {
    ...catalog.repositories,
    ...(config?.project.repositories ?? {}),
  };
  for (const [alias, ident] of Object.entries(candidateRepos)) {
    const approved = approvedRepositories[alias];
    if (!approved || (ident.remote && ident.remote !== approved.remote)) {
      proposedRepositories[alias] = ident;
    }
  }
  // If no committed policy tree exists at all (e.g. brand-new initial bootstrap repo), keep non-remote metadata readable while marking remotes proposed
  if (Object.keys(approvedRepositories).length === 0 && Object.keys(catalog.repositories).length > 0 && !effectivePolicyRef) {
    for (const [alias, ident] of Object.entries(catalog.repositories)) {
      proposedRepositories[alias] = ident;
    }
  }

  if (options.isCancelled?.()) {
    throw new Error('CANCELLED');
  }

  const checkOutcome: { diagnostics: Diagnostic[]; data?: CheckOutcome['data'] } = openedHydrated
    ? openedHydrated.checkOutcome
    : !isPhase1Partial && codeCwd && !explicitHeadUnavailable && (isDraft || headCommit)
      ? runCheck({
          cwd: codeCwd,
          env: 'local',
          baseRef: effectiveBase ?? authoredBase,
          policyRef: effectivePolicyRef,
          headRef: isDraft ? undefined : headCommit,
          draft: isDraft ? 'worktree' : undefined,
          allowCleanFilter: isTrusted,
          allowExternalFilters: Boolean(isTrusted && allowExternalFilters),
          suppressComparisonStale: Boolean(isIntegratedHistorical),
          guidePath: relPath,
          guideSource: source,
          preParsedGuide: guide,
          preParsedAst: options.preParsedAst,
          preParsedPointerLocations: options.preParsedPointerLocations,
          precomputedDiff: openedAnalyzed.diff ?? undefined,
          repoAlias: guide.repo,
          clones: loadedClones.clones,
        })
      : { diagnostics: [] as Diagnostic[], data: undefined };

  // W06 strict immutability gate: persist opened participant to `walkthrough/v1` only when full, non-draft,
  // matching committed OID, complete coverage (not partial), and no missing local blobs!
  const openedOwnerPartial = checkOutcome.data?.owners.some(o => o.repo === guide.repo && o.state === 'partial') ?? false;
  if (
    !openedFromDiskCache &&
    !isPhase1Partial &&
    openedDiskCacheCtx &&
    !isDraft &&
    guideMatchesHead &&
    !openedOwnerPartial &&
    !openedAnalyzed.hasMissingLocalBlobs &&
    effectiveBase &&
    headCommit
  ) {
    writeWalkthroughCacheEntry({
      ...openedDiskCacheCtx,
      payload: serializeParticipantForDisk(openedAnalyzed, checkOutcome),
    });
  }

  if (options.isCancelled?.()) {
    throw new Error('CANCELLED');
  }

  // Nav-1, Nav-2, Nav-4..8, Nav-11: Resolve multi-repo participants & FULL ordered cross-repo sequence ONCE in cold analysis!
  // Policy isolation (R215/R353): only pass pre-resolved `catalog` when inline or when policyTreeRef === rawStorageHead!
  const canReusePreambleCatalog = Boolean(
    (config?.project.id && config?.project.repositories) ||
      (rawStorageHead && (effectivePolicyRef ?? rawStorageHead) === rawStorageHead),
  );
  const multiSeq = resolveMultiRepoFlowSequence({
    originCwd: codeCwd ?? cwd,
    originCommit: headCommit ?? rawStorageHead ?? 'HEAD',
    originDiscoveryCommit: rawStorageHead,
    originStorageCwd: isDedicatedStorage ? cwd : undefined,
    policyTreeRef: effectivePolicyRef ?? rawStorageHead,
    ...(canReusePreambleCatalog ? { resolvedCatalog: catalog } : {}),
    originGuide: guide,
    config,
    clones: loadedClones.clones,
    selectedRefsByRepo: selectedRefs,
  });

  const analyzedByGuide = new Map<string, AnalyzedSingleGuide>();
  const analyzedByRepo = new Map<string, AnalyzedSingleGuide>();
  analyzedByGuide.set(guideKeyOf(guide.repo, guide.id), openedAnalyzed);
  if (codeCwd) analyzedByRepo.set(guide.repo, openedAnalyzed);

  // Nav-1, Nav-6, Nav-7: Analyze ONLY verified `state === 'resolved'` participants at their immutable `codeRevision`!
  const resolvedParticipantCwds: Record<string, string | undefined> = codeCwd ? { [guide.repo]: codeCwd } : {};
  const reviewedCommits: Record<string, string | undefined> = codeCwd ? { [guide.repo]: headCommit } : {};
  const changedFilesByRepo: Record<string, Set<string>> = codeCwd
    ? { [guide.repo]: new Set(openedAnalyzed.changedPaths) }
    : {};
  const resolvedCheckouts: ResolvedCheckoutTarget[] = [];
  const inspectCheckoutState = (targetCwd: string, targetRef: string): { alreadyAtTarget: boolean; currentHead?: string; currentBranch?: string | null } => {
    const curHead = resolveHeadFast(targetCwd) ?? resolveCommit(targetCwd, 'HEAD') ?? undefined;
    let curBranch: string | null = resolveHeadBranchFast(targetCwd);
    if (curBranch === null) {
      // Only spawn `git symbolic-ref` if `.git/HEAD` isn't a plain detached commit SHA (e.g. Git 2.45+ reftable `.invalid`).
      let isPlainDetached = false;
      try {
        const dirs = resolveGitDirFast(targetCwd);
        if (dirs) {
          const headFile = join(dirs.gitDir, 'HEAD');
          if (existsSync(headFile)) {
            const raw = readFileSync(headFile, 'utf8').trim();
            if (/^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(raw)) isPlainDetached = true;
          }
        }
      } catch {
        // Fallback below
      }
      if (!isPlainDetached) {
        const brRes = gitTryText(targetCwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
        curBranch = brRes.ok ? brRes.stdout.trim() : null;
      }
    }
    return {
      alreadyAtTarget: Boolean(curHead && curHead === targetRef),
      currentHead: curHead,
      currentBranch: curBranch,
    };
  };
  // R354 & A4: Never include draft worktree guides OR bare repos in `resolvedCheckouts`!
  if (!isDraft && codeCwd && !isCodeBare && headCommit && !explicitHeadUnavailable) {
    const curState = inspectCheckoutState(codeCwd, headCommit);
    resolvedCheckouts.push({
      alias: guide.repo,
      cwd: codeCwd,
      targetRef: headCommit,
      guideId: guide.id,
      ...curState,
    });
  }

  // Collect per-PR coverage summaries (Nav-1 Item #3 & R370 partial-clone propagation!)
  const participantCoverageList: ParticipantCoverageSummary[] = [];
  const allUnexplained: CoverageViewModel['unexplained'] = [];
  const allSignals: SignalEvaluationSummary[] = [];
  const allSignalDismissals: SignalDismissalSummary[] = [];
  const allManualExclusions: ManualExclusionSummary[] = [];
  const allClassifications: ClassificationSummary[] = [];
  const allExcludedMap = new Map<string, { reason: string; lines: number; rule?: string }>();
  const allRegeneratedRecords: AnalyzedRegeneratedRecord[] = [...openedAnalyzed.regeneratedRecords];
  let totalEligible = 0;
  let totalLinked = 0;
  let totalFileEvents = 0;
  let totalLinkedFileEvents = 0;
  let hasAnyCoverage = false;
  let hasPartialCoverage = false;
  let anyMissingLocalBlobs = Boolean(openedAnalyzed.hasMissingLocalBlobs);

  const mergeOwnerCoverage = (
    repo: string,
    gId: string,
    state: string,
    ownerOutcome: {
      data?: CheckOutcome['data'];
    },
  ) => {
    const owner = ownerOutcome.data?.owners.find(o => o.repo === repo);
    const cov = owner?.coverage;
    if (!cov) return;
    hasAnyCoverage = true;
    const ownerIsPartial = owner?.state === 'partial';
    if (ownerIsPartial) hasPartialCoverage = true;
    totalEligible += cov.eligible;
    totalLinked += cov.linked;
    totalFileEvents += cov.fileEvents;
    totalLinkedFileEvents += cov.linkedFileEvents;
    for (const ex of cov.excluded) {
      const k = `${ex.reason}\0${ex.rule ?? ''}`;
      const prev = allExcludedMap.get(k);
      if (prev) prev.lines += ex.lines;
      else allExcludedMap.set(k, { ...ex });
    }
    const repoUnexplained = (ownerOutcome.data?.unexplained ?? []).filter(u => u.repo === repo);
    allUnexplained.push(...repoUnexplained);
    for (const s of ownerOutcome.data?.signals ?? []) {
      if (s.repo === repo && s.guide === gId) allSignals.push(s);
    }
    for (const sd of ownerOutcome.data?.signalDismissals ?? []) {
      if (sd.repo === repo && sd.guide === gId) allSignalDismissals.push(sd);
    }
    for (const me of ownerOutcome.data?.manualExclusions ?? []) {
      if (me.repo === repo && me.guide === gId) allManualExclusions.push(me);
    }
    for (const cl of ownerOutcome.data?.classifications ?? []) {
      if (cl.repo === repo && cl.guide === gId) allClassifications.push(cl);
    }
    participantCoverageList.push({
      repo,
      guide: gId,
      state: ownerIsPartial ? 'partial' : state,
      eligible: cov.eligible,
      linked: cov.linked,
      percentageLabel:
        cov.eligible === 0
          ? ownerIsPartial
            ? 'Coverage unavailable · missing Git objects'
            : 'N/A · 0 changed code lines'
          : `${Math.round((cov.linked / cov.eligible) * 100)}% · ${cov.linked} of ${cov.eligible} code lines`,
      fileEvents: cov.fileEvents,
      linkedFileEvents: cov.linkedFileEvents,
      unexplained: repoUnexplained,
    });
  };

  if (!isPhase1Partial) {
    mergeOwnerCoverage(guide.repo, guide.id, 'opened', checkOutcome);
  }

  let hasUncachedResolvedParticipants = false;
  const participantDiagnostics: Diagnostic[] = [];
  for (const p of multiSeq.participants) {
    if (options.isCancelled?.()) {
      throw new Error('CANCELLED');
    }
    if (p.state !== 'resolved' || !p.cwd || !p.selected?.codeRevision || !p.selected.guide) continue;
    const gk = guideKeyOf(p.repo, p.guideId);
    resolvedParticipantCwds[p.repo] = p.cwd;
    reviewedCommits[p.repo] = p.selected.codeRevision;
    if (!isBareGitRepo(p.cwd) && !resolvedCheckouts.some(rc => rc.alias === p.repo)) {
      const curState = inspectCheckoutState(p.cwd, p.selected.codeRevision);
      resolvedCheckouts.push({
        alias: p.repo,
        cwd: p.cwd,
        targetRef: p.selected.codeRevision,
        guideId: p.guideId,
        ...curState,
      });
    }
    if (!analyzedByGuide.has(gk)) {
      if (requestedPhase === 'initial') {
        // In Phase 1, keep the skeleton guide available for sidebar/map/navigation while deferring heavy participant analysis to Phase 2!
        hasUncachedResolvedParticipants = true;
        analyzedByGuide.set(gk, {
          repo: p.repo,
          guideId: p.guideId,
          guide: p.selected.guide,
          cwd: p.cwd,
          authoredBase: p.selected.guide.comparison.base,
          authoredHead: p.selected.guide.comparison.head,
          headCommit: p.selected.codeRevision,
          endpointDiagnostics: [],
          isDraft: false,
          isRestrictedDraft: false,
          watchedPaths: ['.newview/config.yaml'],
          refs: new Map(),
          fingerprints: new Map(),
          diffFiles: [],
          changedPaths: new Set(),
          regeneratedRecords: [],
          isBare: isBareGitRepo(p.cwd),
        });
        continue;
      }

      const partTargetTip = resolveTargetBranchInfo(p.cwd, baseBranch)?.commit ?? null;
      const partGuidePath = p.selected.path || `.newview/reviews/${p.guideId}.newview.yaml`;
      const partGuideSource = p.selected.rawSource ?? stringifyCompactYaml(p.selected.guide);
      const partFormat = getObjectFormat(p.cwd);
      const partContentOid = gitBlobOid(Buffer.from(partGuideSource, 'utf8'), partFormat);
      const partAuthoredBase = resolveCommit(p.cwd, p.selected.guide.comparison.base);
      const partEffectiveBaseHint =
        partTargetTip && p.selected.codeRevision
          ? (() => {
              const mb = resolveMergeBase(p.cwd, partTargetTip, p.selected.codeRevision).unique ?? partTargetTip;
              if (mb === p.selected.codeRevision) {
                return partAuthoredBase &&
                  partAuthoredBase !== p.selected.codeRevision &&
                  isGitAncestor(p.cwd, partAuthoredBase, p.selected.codeRevision)
                  ? partAuthoredBase
                  : (resolveCommit(p.cwd, `${p.selected.codeRevision}^1`) ?? partAuthoredBase ?? partTargetTip);
              }
              return mb;
            })()
          : (partAuthoredBase ?? p.selected.guide.comparison.base);

      const partDiskCtx = useDiskCache
        ? computeParticipantDiskCacheContext({
            codeCwd: p.cwd,
            projectId,
            storageAlias: p.repo,
            guidePath: partGuidePath,
            guideContentOid: partContentOid,
            codeBaseCommit: partAuthoredBase ?? partEffectiveBaseHint,
            codeHeadCommit: p.selected.codeRevision,
            effectiveBaseCommit: partEffectiveBaseHint,
            baseBranch,
            targetBranchTip: partTargetTip ?? '',
            policyTreeRef: partTargetTip ?? partEffectiveBaseHint,
            isHistoricalReadOnly: Boolean(options.isHistoricalReadOnly),
            isIntegratedHistorical: false,
            config: getRepoConfig(p.cwd, p.selected.codeRevision),
            catalogRepositories: catalog.repositories,
            walkthroughCacheRoot: options.walkthroughCacheRoot,
          })
        : null;

      let partAnalyzed: AnalyzedSingleGuide;
      let partCheck: { diagnostics: Diagnostic[]; data?: CheckOutcome['data'] };
      let partFromCache = false;
      if (partDiskCtx) {
        const cachedPart = readWalkthroughCacheEntry<CachedSingleParticipantPayload>(partDiskCtx);
        if (cachedPart) {
          const hyd = hydrateParticipantFromDisk(cachedPart, p.selected.guide, p.cwd);
          partAnalyzed = hyd.analyzed;
          partCheck = hyd.checkOutcome;
          partFromCache = true;
        }
      }
      if (!partFromCache) {
        // Per-participant trust isolation (H5): trusting Repo A never leaks clean-filter trust onto untrusted sibling Repo B!
        const partTrusted = Boolean(
          isTrusted && (!trustedWorkspaceRoots || isDirWithinRoots(p.cwd, trustedWorkspaceRoots)),
        );
        partAnalyzed = analyzeSingleGuide({
          cwd: p.cwd,
          guide: p.selected.guide,
          baseBranch,
          projectId,
          isTrusted: partTrusted,
          isDraft: false,
          headCommit: p.selected.codeRevision,
          policyTreeRef: partTargetTip ?? undefined,
          relPathForDiag: p.selected.path || undefined,
        });
        const partEffectiveBase = partAnalyzed.mergeBase ?? partAnalyzed.baseCommit;
        partCheck = runCheck({
          cwd: p.cwd,
          env: 'local',
          baseRef: partEffectiveBase ?? p.selected.guide.comparison.base,
          policyRef: partTargetTip ?? partEffectiveBase ?? p.selected.guide.comparison.base,
          headRef: p.selected.codeRevision,
          allowCleanFilter: partTrusted,
          guidePath: partGuidePath,
          guideSource: partGuideSource,
          preParsedGuide: p.selected.guide,
          precomputedDiff: partAnalyzed.diff ?? undefined,
          repoAlias: p.repo,
          clones: loadedClones.clones,
        });
        const partOwnerPartial = partCheck.data?.owners.some(o => o.repo === p.repo && o.state === 'partial') ?? false;
        if (partDiskCtx && !partOwnerPartial && !partAnalyzed.hasMissingLocalBlobs) {
          writeWalkthroughCacheEntry({
            ...partDiskCtx,
            payload: serializeParticipantForDisk(partAnalyzed, partCheck),
          });
        }
      }
      if (partAnalyzed!.hasMissingLocalBlobs) anyMissingLocalBlobs = true;
      analyzedByGuide.set(gk, partAnalyzed!);
      if (!analyzedByRepo.has(p.repo)) analyzedByRepo.set(p.repo, partAnalyzed!);
      allRegeneratedRecords.push(...partAnalyzed!.regeneratedRecords);
      const existingSet = changedFilesByRepo[p.repo] ?? new Set<string>();
      for (const cp of partAnalyzed!.changedPaths) existingSet.add(cp);
      changedFilesByRepo[p.repo] = existingSet;

      mergeOwnerCoverage(p.repo, p.guideId, 'resolved', partCheck!);
      for (const d of partCheck!.diagnostics) {
        if (d.severity === 'error' || d.code === 'secret.detected') {
          participantDiagnostics.push({
            ...d,
            repo: d.repo ?? p.repo,
            guide: d.guide ?? p.guideId,
          });
        }
      }
    }
  }

  const regeneratedFiles: RegeneratedFileEntry[] = allRegeneratedRecords.map(r => ({
    repo: r.repo,
    path: r.path,
    change: r.change,
    rule: r.rule,
  }));

  const coverage: CoverageViewModel | null = hasAnyCoverage
    ? {
        eligible: totalEligible,
        linked: totalLinked,
        percentageLabel:
          totalEligible === 0
            ? hasPartialCoverage
              ? 'Coverage unavailable · missing Git objects'
              : 'N/A · 0 changed code lines'
            : `${Math.round((totalLinked / totalEligible) * 100)}% · ${totalLinked} of ${totalEligible} code lines`,
        fileEvents: totalFileEvents,
        linkedFileEvents: totalLinkedFileEvents,
        excluded: [...allExcludedMap.values()],
        unexplained: allUnexplained,
        regeneratedFiles,
        ...(participantCoverageList.length > 0 ? { participants: participantCoverageList } : {}),
        ...(hasPartialCoverage
          ? {
              partial: true,
              coverageUnavailableReason: 'One or more Git objects are unavailable locally (partial clone).',
            }
          : {}),
      }
    : null;

  // Build repo legend reflecting ALL repos in effective origin guide & resolved participants
  const effectiveOrigin = multiSeq.originGuideDoc;
  const repoSet = new Set<string>([guide.repo, effectiveOrigin.repo]);
  for (const p of effectiveOrigin.coordination?.participants ?? []) repoSet.add(p.repo);
  for (const p of multiSeq.participants) repoSet.add(p.repo);
  for (const r of Object.values(guide.refs ?? {})) {
    if (r.repo) repoSet.add(r.repo);
  }
  const orderedRepos = [...repoSet];
  const repoLegend: RepoLegendEntry[] = orderedRepos.map(alias => ({
    alias,
    color: colorForRepo(alias, orderedRepos),
    isCurrent: alias === guide.repo,
    isAvailable: Boolean(resolvedParticipantCwds[alias]),
  }));

  // R2-4-D: Include ALL explicitly mapped repositories (including recipe-only tooling repos!) in read-only plan lookup!
  const planLookupCwds: Record<string, string | undefined> = { ...resolvedParticipantCwds };
  const allMappedAliases = new Set<string>(Object.keys(catalog.repositories));
  if (rawProjectId && loadedClones.clones?.projects?.[rawProjectId]?.clones) {
    for (const a of Object.keys(loadedClones.clones.projects[rawProjectId].clones)) allMappedAliases.add(a);
  }
  for (const a of Object.keys(loadedClones.clones?.clones ?? {})) allMappedAliases.add(a);

  const externalDirSet = new Set<string>();
  const normSelfCwd = canonicalizeFsPath(cwd);
  if (codeCwd && canonicalizeFsPath(codeCwd) !== normSelfCwd) {
    externalDirSet.add(resolve(codeCwd));
  }
  for (const p of multiSeq.participants) {
    if (p.mappedPath && canonicalizeFsPath(p.mappedPath) !== normSelfCwd) {
      externalDirSet.add(resolve(p.mappedPath));
    }
    if (p.storageCwd && canonicalizeFsPath(p.storageCwd) !== normSelfCwd) {
      externalDirSet.add(resolve(p.storageCwd));
    }
  }
  for (const alias of allMappedAliases) {
    const mapped = resolveClonePath(loadedClones.clones, rawProjectId, alias);
    if (!mapped) continue;
    if (canonicalizeFsPath(mapped) !== normSelfCwd) {
      externalDirSet.add(resolve(mapped));
    }
    if (!planLookupCwds[alias] && existsSync(mapped)) {
      const tl = resolveGitRepoRoot(mapped);
      if (tl && canonicalizeFsPath(tl) === canonicalizeFsPath(mapped)) {
        planLookupCwds[alias] = mapped;
      }
    }
  }

  // R2-4-C & 4-18 & Phase 4A-1: Resolve plans across ALL resolved guides (preserving ownerRepo/ownerGuide & trustedWorkspaceRoots!)
  // Always computed live (W01 — never cached to disk). On disk-cache hits with declared `tryLocally` plans, resolve
  // immediately even in Phase 1 so the `Test locally (N)` badge is never empty when Phase 2 is skipped.
  let anyGuideHasLocalPlans = Boolean(
    (guide.tryLocally?.length ?? 0) > 0 || (effectiveOrigin.tryLocally?.length ?? 0) > 0,
  );
  if (!anyGuideHasLocalPlans) {
    for (const ag of analyzedByGuide.values()) {
      if ((ag.guide.tryLocally?.length ?? 0) > 0) {
        anyGuideHasLocalPlans = true;
        break;
      }
    }
  }
  const shouldResolvePlans = !options.skipLocalPlans || (openedFromDiskCache && anyGuideHasLocalPlans);
  const resolvedPlans = shouldResolvePlans
    ? resolveAllGuideLocalPlans({
        openedGuide: guide,
        effectiveOriginGuide: effectiveOrigin,
        analyzedByGuide,
        planLookupCwds,
        reviewedCommits,
        changedFilesByRepo,
        trustedWorkspaceRoots,
        isTrusted,
        allowDraftDiskReads: isDraft,
      })
    : [];

  const externalDirsToWatch = [...externalDirSet].sort();
  const externalReposSig = computeExternalReposSig(externalDirsToWatch);
  const draftSig = isDraft ? computeDraftWorktreeSig(codeCwd ?? cwd, openedAnalyzed.watchedPaths, isTrusted) : undefined;

  const combinedDiagnostics: Diagnostic[] = [
    ...extraDiagnostics,
    ...openedAnalyzed.endpointDiagnostics,
    ...checkOutcome.diagnostics,
    ...multiSeq.diagnostics,
    ...participantDiagnostics,
  ];
  if (loadedClones.diagnostic && !combinedDiagnostics.some(d => d.code === loadedClones.diagnostic!.code)) {
    combinedDiagnostics.push(loadedClones.diagnostic);
  }

  const effectiveLoadPhase: WalkthroughLoadPhase =
    isPhase1Partial || hasUncachedResolvedParticipants ? 'initial' : 'full';
  const effectiveCoverageStatus: 'pending' | 'ready' | 'unavailable' =
    effectiveLoadPhase === 'initial' ? 'pending' : coverage ? 'ready' : 'unavailable';
  const localPlansResolved = shouldResolvePlans || (effectiveLoadPhase === 'full' && !anyGuideHasLocalPlans);

  return {
    cacheKey: '',
    openedGuide: guide,
    effectiveOriginGuide: effectiveOrigin,
    config,
    projectId,
    rawProjectId,
    approvedRepositories,
    proposedRepositories,
    codeCwd,
    authoredBase,
    authoredHead,
    baseCommit: openedAnalyzed.baseCommit,
    mergeBase: openedAnalyzed.mergeBase,
    headCommit: openedAnalyzed.headCommit,
    isIntegratedHistorical: Boolean(isIntegratedHistorical && historicalBase),
    comparisonFallbackNotice: openedAnalyzed.comparisonFallbackNotice,
    isDraft,
    isRestrictedDraft: openedAnalyzed.isRestrictedDraft,
    watchedPaths: openedAnalyzed.watchedPaths,
    draftSig,
    externalDirsToWatch,
    externalReposSig,
    diagnostics: combinedDiagnostics,
    coverage,
    signals: allSignals,
    signalDismissals: allSignalDismissals,
    manualExclusions: allManualExclusions,
    classifications: allClassifications,
    openedIsBare: Boolean(isStorageBare || isCodeBare),
    regeneratedRecords: allRegeneratedRecords,
    repoLegend,
    multiSeq,
    analyzedByGuide,
    analyzedByRepo,
    resolvedParticipantCwds,
    planLookupCwds,
    reviewedCommits,
    changedFilesByRepo,
    resolvedCheckouts,
    resolvedPlans,
    localPlansResolved,
    loadPhase: effectiveLoadPhase,
    coverageStatus: effectiveCoverageStatus,
    fromDiskCache: openedFromDiskCache,
    guideMatchesCommittedOid: guideMatchesHead,
    hasMissingLocalBlobs: anyMissingLocalBlobs,
  };
}

function resolveAllGuideLocalPlans(options: {
  openedGuide: GuideDoc;
  effectiveOriginGuide: GuideDoc;
  analyzedByGuide: Map<string, AnalyzedSingleGuide>;
  planLookupCwds: Record<string, string | undefined>;
  reviewedCommits: Record<string, string | undefined>;
  changedFilesByRepo: Record<string, Set<string>>;
  trustedWorkspaceRoots?: string[];
  isTrusted: boolean;
  allowDraftDiskReads: boolean;
}): ResolvedLocalPlanEntry[] {
  const orderedGuides: GuideDoc[] = [];
  const seenGuideKeys = new Set<string>();
  const addGuide = (g: GuideDoc) => {
    const k = guideKeyOf(g.repo, g.id);
    if (seenGuideKeys.has(k)) return;
    seenGuideKeys.add(k);
    orderedGuides.push(g);
  };
  // Put opened guide first if it defines its own plans, then effective origin, then any other resolved participants
  addGuide(options.openedGuide);
  addGuide(options.effectiveOriginGuide);
  for (const ag of options.analyzedByGuide.values()) addGuide(ag.guide);

  // R203: Share one memoized LocalPlanResolutionCache across every plan in the walkthrough!
  const sharedPlanCache = createLocalPlanResolutionCache();
  const out: ResolvedLocalPlanEntry[] = [];
  for (const g of orderedGuides) {
    for (const plan of g.tryLocally ?? []) {
      const resolved = resolveLocalPlan({
        originRepo: g.repo,
        originGuide: g,
        plan,
        repoCwds: options.planLookupCwds,
        reviewedCommits: options.reviewedCommits,
        changedFilesByRepo: options.changedFilesByRepo,
        trustedWorkspaceRoots: options.trustedWorkspaceRoots,
        isTrusted: options.isTrusted,
        allowDraftDiskReads: options.allowDraftDiskReads && g === options.openedGuide,
        cache: sharedPlanCache,
      });
      out.push({
        ownerRepo: g.repo,
        ownerGuide: g.id,
        scopeKey: `${g.repo}\0${g.id}\0${resolved.planId}`,
        plan: resolved,
      });
    }
  }
  return out;
}

function getClonesMtimeSig(clonesPath?: string): string {
  const target = clonesPath || defaultClonesPath();
  try {
    return existsSync(target) ? `${target}:${statSync(target).mtimeMs}:${statSync(target).size}` : `${target}:missing`;
  } catch {
    return `${target}:err`;
  }
}

/**
 * Pure-FS in-memory analysis cache key (~0.1 ms, 0 Git spawns) preserving `${cwd}\0${relPath}\0...`
 * prefix compatibility with `ReviewSessionState.setAnalysisCacheEntry` / `clearAnalysisCacheForRoot`,
 * while also incorporating base-branch remote/local tips and `packed-refs`/`shallow` signatures so
 * `git fetch` invalidates cached analyses immediately.
 */
export function computeGuideMemoryCacheKey(params: {
  cwd: string;
  relPath: string;
  baseBranch: string;
  isTrusted: boolean;
  filterTrusted: boolean;
  sourceHash: string;
  clonesPath?: string;
  selectedRefs: Record<string, string>;
  trustedWorkspaceRoots?: string[];
  historicalCommit?: string;
}): string {
  const fastHead = resolveHeadFast(params.cwd) ?? 'NO_HEAD';
  const remoteBaseTip = resolveRefFast(params.cwd, `refs/remotes/origin/${params.baseBranch}`) ?? '';
  const localBaseTip = resolveRefFast(params.cwd, `refs/heads/${params.baseBranch}`) ?? '';
  const metaRefsSig = getGitMetaRefsSigFast(params.cwd);
  const clonesSig = getClonesMtimeSig(params.clonesPath);
  const selectedRefsSig = JSON.stringify(params.selectedRefs);
  const rootsSig = params.trustedWorkspaceRoots ? params.trustedWorkspaceRoots.join(';') : '';
  const histSig = params.historicalCommit ?? '';
  return `${params.cwd}\0${params.relPath}\0${params.baseBranch}\0${params.isTrusted ? 'T' : 'R'}\0${params.filterTrusted ? 'F1' : 'F0'}\0${fastHead}\0${remoteBaseTip}\0${localBaseTip}\0${metaRefsSig}\0${params.sourceHash}\0${clonesSig}\0${selectedRefsSig}\0${rootsSig}\0${histSig}`;
}

/**
 * Validates pure-FS worktree draft and external/sibling repository signatures for a cached
 * `AnalyzedGuideSnapshot` (~0.1 ms, 0 Git spawns).
 */
export function isAnalyzedSnapshotFreshOnDisk(
  analyzed: AnalyzedGuideSnapshot,
  cwd: string,
  isTrusted: boolean,
): boolean {
  if (analyzed.isDraft) {
    const curDraftSig = computeDraftWorktreeSig(analyzed.codeCwd ?? cwd, analyzed.watchedPaths, isTrusted);
    if (curDraftSig !== analyzed.draftSig) return false;
  }
  if (analyzed.externalDirsToWatch.length > 0) {
    const curExtSig = computeExternalReposSig(analyzed.externalDirsToWatch);
    if (curExtSig !== analyzed.externalReposSig) return false;
  }
  return true;
}

export function buildWalkthroughViewModel(options: {
  cwd: string;
  documentUri: string;
  documentPath: string;
  /** Optional explicit repo-relative guide path (used by bare repos and virtual snapshots — A4). */
  guideRelPath?: string;
  documentVersion: number;
  source: string;
  baseBranch: string;
  isTrusted: boolean;
  isHistoricalReadOnly?: boolean;
  /** Pinned Git storage commit when opening a historical `newview-git://` walkthrough snapshot (IDX-11). */
  historicalCommit?: string;
  clonesPath?: string;
  trustedWorkspaceRoots?: string[];
  runner?: LocalTestRunner;
  recoveryJournalPath?: string;
  /** Re-evaluates local test plans against live disk/HEAD state (used by showTestLocally & pre-run validation — 4-10). */
  revalidateLocalPlans?: boolean;
  /** Optional precomputed analysis hydrated from Worker (`R2-C2`). Skips sync Git analysis on Host! */
  precomputedAnalysis?: AnalyzedGuideSnapshot;
  /** Enable persistent `walkthrough/v1` disk caching for immutable committed guides (defaults to true). */
  useDiskCache?: boolean;
  walkthroughCacheRoot?: string;
  session: ReviewSessionState;
  snapshots?: SnapshotRegistry;
}): {
  viewModel: WalkthroughViewModel;
  sidebar: Pick<SidebarViewModel, 'repoLegend' | 'flows' | 'viewedCount' | 'totalSteps'>;
  guide?: GuideDoc;
  projectId?: string;
  approvedRepositories?: Record<string, RepositoryIdentity>;
  proposedRepositories?: Record<string, RepositoryIdentity>;
  entryStepId?: string;
  entryFlowId?: string;
  entryRepo?: string;
  entryGuide?: string;
  updatedOccurrences: Array<{ repo: string; guide: string; flowId: string; stepId: string; occurrenceIndex: number }>;
  participantReturnTarget?: ReturnPosition;
  resolvedCheckouts: ResolvedCheckoutTarget[];
  resolvedPlans: ResolvedLocalPlanEntry[];
  hasResolvedGuide: (repo: string, guideId: string) => boolean;
  getResolvedGuideCwd: (repo: string, guideId?: string) => string | undefined;
  findFlowStart: (
    repo: string,
    guideId: string,
    flowId: string,
  ) => { repo: string; guide: string; flowId: string; stepId: string; occurrenceIndex: number } | null;
  getAnalysisForRepo: (repo: string) => {
    cwd: string;
    comparisonBase?: string;
    comparisonHead?: string;
    isDraft: boolean;
    diffFiles: DiffFileEntry[];
  } | null;
  revalidateLocalPlansFresh: () => ResolvedLocalPlanEntry[];
  contextForStep: (stepId: string, repo?: string, guide?: string) => ContextPreviewModel | null;
  findBlockById: (blockId: string) => CodeBlockViewModel | undefined;
  registerBlockSnapshots: (blockId: string) => { beforeUri?: string; afterUri?: string };
  registerRegeneratedSnapshots: (repo: string | undefined, path: string) => { beforeUri?: string; afterUri?: string };
  viewedSnapshotForStep: (
    stepId: string,
    repo?: string,
    guide?: string,
  ) => {
    fingerprint: string;
    headCommit?: string;
    refs: Record<string, ViewedRefSnapshot>;
  } | null;
} {
  const relPath = (options.guideRelPath ?? relative(options.cwd, options.documentPath)).replace(/\\/g, '/');
  const diagnostics: Diagnostic[] = [];

  const pendingJournal = loadPendingRecoveryJournal(options.recoveryJournalPath);
  const pendingRecovery: PendingRecoverySummary | null = pendingJournal
    ? {
        operationId: pendingJournal.operationId,
        createdAt: pendingJournal.createdAt,
        entries: pendingJournal.entries.map(e => ({
          alias: e.alias,
          originalBranch: e.originalBranch,
          originalHead: e.originalHead,
          targetRef: e.targetRef,
          hasStash: Boolean(e.stashOid),
          phase: e.phase,
        })),
      }
    : null;

  // Fast-path: when `precomputedAnalysis` is already supplied (Worker hydration / memory cache hit),
  // skip HEAD lookup, multi-MB source SHA-256 hashing, and clones/worktree stat calls completely!
  let analyzed = options.precomputedAnalysis;
  let cacheKey = '';
  let selectedRefs: Record<string, string> = {};
  let filterTrusted = false;

  if (!analyzed) {
    const sourceHash = createHash('sha256').update(options.source, 'utf8').digest('hex');
    selectedRefs = options.session.getSelectedParticipantRefs();
    filterTrusted = Boolean(
      options.isTrusted && options.session.isRepoFilterTrusted(canonicalizeFsPath(options.cwd)),
    );
    cacheKey = computeGuideMemoryCacheKey({
      cwd: options.cwd,
      relPath,
      baseBranch: options.baseBranch,
      isTrusted: options.isTrusted,
      filterTrusted,
      sourceHash,
      clonesPath: options.clonesPath,
      selectedRefs,
      trustedWorkspaceRoots: options.trustedWorkspaceRoots,
      historicalCommit: options.historicalCommit,
    });
    analyzed = options.session.getAnalysisCacheEntry<AnalyzedGuideSnapshot>(cacheKey);
    if (analyzed && !isAnalyzedSnapshotFreshOnDisk(analyzed, options.cwd, options.isTrusted)) {
      analyzed = undefined;
    }
  }

  if (!analyzed) {
    // M01 & R1-C4 (Finding #09): Single-pass parse + secret scan!
    const scanned = parseAndScanV1<GuideDoc>('guide', options.source, { file: relPath });
    diagnostics.push(...scanned.diagnostics);

    if (!scanned.document || scanned.secrets.length > 0) {
      return {
        viewModel: {
          surface: 'walkthrough',
          isTrusted: options.isTrusted,
          canAuthorEdits: false,
          documentUri: options.documentUri,
          documentVersion: options.documentVersion,
          isHistoricalReadOnly: Boolean(options.isHistoricalReadOnly),
          loadPhase: 'full',
          coverageStatus: 'unavailable',
          guideId: null,
          guideTitle: relPath,
          guidePurpose: 'Fix the validation diagnostics below to view this walkthrough.',
          repo: 'unknown',
          tags: [],
          scopeLabel: 'Validation failed',
          canSwitchCheckout: false,
          mode: 'intro',
          diffMode: 'full',
          hasPreviousReview: false,
          updatedQueueCount: 0,
          repoLegend: [],
          participants: [],
          coordinationDependencies: [],
          recommendedMergeOrder: [],
          unresolvedTargets: [],
          pendingRecovery,
          runningServicesCount: options.runner?.getRunningServiceKeys().length ?? 0,
          localPlans: [],
          coverage: null,
          signals: [],
          signalDismissals: [],
          manualExclusions: [],
          classifications: [],
          changedFiles: [],
          diagnostics,
          activeStep: null,
          walkthroughMap: { flows: [], nodes: [], edges: [], laneCount: 1 },
          architectureMap: null,
          contextPreview: null,
        },
        sidebar: { repoLegend: [], flows: [], viewedCount: 0, totalSteps: 0 },
        updatedOccurrences: [],
        resolvedCheckouts: [],
        resolvedPlans: [],
        hasResolvedGuide: () => false,
        getResolvedGuideCwd: () => undefined,
        findFlowStart: () => null,
        getAnalysisForRepo: () => null,
        revalidateLocalPlansFresh: () => [],
        contextForStep: () => null,
        findBlockById: () => undefined,
        registerBlockSnapshots: () => ({}),
        registerRegeneratedSnapshots: () => ({}),
        viewedSnapshotForStep: () => null,
      };
    }

    analyzed = buildColdAnalysis({
      cwd: options.cwd,
      relPath,
      source: options.source,
      baseBranch: options.baseBranch,
      isTrusted: options.isTrusted,
      allowExternalFilters: filterTrusted,
      guide: scanned.document,
      preParsedAst: scanned.doc && scanned.lineCounter ? { doc: scanned.doc, lineCounter: scanned.lineCounter } : undefined,
      clonesPath: options.clonesPath,
      selectedRefs,
      trustedWorkspaceRoots: options.trustedWorkspaceRoots,
      historicalCommit: options.historicalCommit,
      isHistoricalReadOnly: options.isHistoricalReadOnly,
      useDiskCache: options.useDiskCache,
      walkthroughCacheRoot: options.walkthroughCacheRoot,
    });
    analyzed.cacheKey = cacheKey;
    options.session.setAnalysisCacheEntry(cacheKey, analyzed);
  }

  const {
    openedGuide: guide,
    effectiveOriginGuide,
    approvedRepositories,
    proposedRepositories,
    authoredBase,
    authoredHead,
    headCommit,
    mergeBase,
    baseCommit,
    isIntegratedHistorical,
    comparisonFallbackNotice,
    isDraft,
    isRestrictedDraft,
    coverage,
    regeneratedRecords,
    repoLegend,
    multiSeq,
    analyzedByGuide,
    analyzedByRepo,
    resolvedParticipantCwds,
    planLookupCwds,
    reviewedCommits,
    changedFilesByRepo,
    resolvedCheckouts,
  } = analyzed;

  for (const d of analyzed.diagnostics) {
    if (!diagnostics.some(e => e.code === d.code && e.message === d.message && e.line === d.line)) {
      diagnostics.push(d);
    }
  }

  for (const ag of analyzedByGuide.values()) {
    options.session.recordObservedRevision(ag.repo, ag.guideId, ag.headCommit);
  }

  // Revalidate local plans fresh on explicit request (showTestLocally / pre-run — 4-10)
  const revalidateLocalPlansFresh = (): ResolvedLocalPlanEntry[] =>
    resolveAllGuideLocalPlans({
      openedGuide: guide,
      effectiveOriginGuide,
      analyzedByGuide,
      planLookupCwds,
      reviewedCommits,
      changedFilesByRepo,
      trustedWorkspaceRoots: options.trustedWorkspaceRoots,
      isTrusted: options.isTrusted,
      allowDraftDiskReads: analyzed!.isDraft,
    });
  const resolvedPlans = options.revalidateLocalPlans ? revalidateLocalPlansFresh() : analyzed.resolvedPlans;

  // Build lookup maps across ALL resolved guides (origin + participants)
  const guidesByKey = new Map<string, GuideDoc>();
  const fingerprintsByGuide = new Map<string, Map<string, string>>();
  for (const [gk, ag] of analyzedByGuide.entries()) {
    guidesByKey.set(gk, ag.guide);
    fingerprintsByGuide.set(gk, ag.fingerprints);
  }

  // Nav-1: Count unique reachable steps across the FULL cross-repo flow sequence!
  const uniqueTupleSet = new Set<string>();
  const uniqueOccurrences: CrossRepoStepNode[] = [];
  for (const flow of multiSeq.flows) {
    for (const occ of flow.steps) {
      const tk = `${occ.repo}\0${occ.guide}\0${occ.stepId}`;
      if (!uniqueTupleSet.has(tk)) {
        uniqueTupleSet.add(tk);
        uniqueOccurrences.push(occ);
      }
    }
  }

  const isInitialPhase = analyzed.loadPhase === 'initial';
  const lookupStepFingerprint = (repo: string, gId: string, stepId: string): string | null => {
    const map = fingerprintsByGuide.get(guideKeyOf(repo, gId));
    const val = map?.get(stepId);
    if (val === undefined) return isInitialPhase ? null : '';
    return val;
  };

  let viewedCount = 0;
  const updatedOccurrences: CrossRepoStepNode[] = [];
  for (const occ of uniqueOccurrences) {
    const fp = lookupStepFingerprint(occ.repo, occ.guide, occ.stepId);
    const st = options.session.getStepStatus(occ.repo, occ.guide, occ.stepId, fp);
    if (st.viewed) viewedCount++;
    if (st.updated) updatedOccurrences.push(occ);
  }
  const totalSteps = uniqueOccurrences.length;

  const currentMode = options.session.getMode(options.documentUri);
  const sel = options.session.getActiveStepSelection(options.documentUri);
  const selectedLocalPlan = options.session.getSelectedLocalPlan(options.documentUri);

  // R379: Expand non-top-level optional/participant flows referenced via `relatedFlows` (or currently selected)
  // into full navigable CrossRepoFlowGroup subflows so multi-step subflows never collapse into a 1-step dead-end!
  const subflowIdFor = (repo: string, gId: string, fId: string): string => `${repo}/${gId}#${fId}`;
  const subflows: Array<CrossRepoFlowGroup & { isSubflow: true; ownerRepo: string; ownerGuide: string; localFlowId: string }> = [];
  const subflowSeen = new Set<string>();
  const registerSubflow = (targetRepo: string, targetGuide: string, targetFlowId: string): string | null => {
    if (
      targetRepo === effectiveOriginGuide.repo &&
      targetGuide === effectiveOriginGuide.id &&
      multiSeq.flows.some(f => f.id === targetFlowId)
    ) {
      return targetFlowId;
    }
    const subId = subflowIdFor(targetRepo, targetGuide, targetFlowId);
    if (subflowSeen.has(subId)) return subId;
    const ag = analyzedByGuide.get(guideKeyOf(targetRepo, targetGuide));
    if (!ag) return null;
    const occ = resolveGuideOccurrences(ag.guide);
    const grp = occ.orderedFlows.find(f => f.id === targetFlowId) ?? occ.allLocalFlows.find(f => f.id === targetFlowId);
    if (!grp || grp.stepIds.length === 0) return null;

    // Only materialize as a separate subflow if its steps are NOT already represented consecutively in multiSeq.flows
    const alreadyInMultiSeq = multiSeq.flows.some(
      fl =>
        fl.id === targetFlowId &&
        fl.steps.length === grp.stepIds.length &&
        fl.steps.every((s, i) => s.repo === targetRepo && s.guide === targetGuide && s.stepId === grp.stepIds[i]),
    );
    if (alreadyInMultiSeq) return targetFlowId;

    const steps: CrossRepoStepNode[] = [];
    for (let i = 0; i < grp.stepIds.length; i++) {
      const sid = grp.stepIds[i];
      const stepDoc = ag.guide.steps.find(s => s.id === sid);
      if (!stepDoc) continue;
      steps.push({
        repo: ag.repo,
        guide: ag.guideId,
        cwd: ag.cwd,
        discoveryCommit: ag.headCommit ?? 'HEAD',
        commit: ag.headCommit ?? 'HEAD',
        flowId: subId,
        flowTitle: grp.title,
        occurrenceIndex: i,
        stepId: stepDoc.id,
        title: stepDoc.title,
        hasBranch: Boolean(stepDoc.branch),
        isTerminal: Boolean(stepDoc.outcome),
        isExternal: ag.repo !== guide.repo || ag.guideId !== guide.id,
      });
    }
    if (steps.length === 0) return null;
    subflowSeen.add(subId);
    subflows.push({
      id: subId,
      title: `${grp.title} (${targetRepo}/${targetGuide})`,
      isComposed: grp.isComposed,
      steps,
      isSubflow: true,
      ownerRepo: targetRepo,
      ownerGuide: targetGuide,
      localFlowId: targetFlowId,
    });
    return subId;
  };

  for (const ag of analyzedByGuide.values()) {
    for (const s of ag.guide.steps) {
      for (const rf of s.relatedFlows ?? []) {
        const rRepo = typeof rf === 'object' ? rf.repo : ag.repo;
        const rGuide = typeof rf === 'object' ? rf.guide : ag.guideId;
        const rFlow = typeof rf === 'string' ? rf : rf.flow;
        registerSubflow(rRepo, rGuide, rFlow);
      }
    }
  }
  if (sel?.flowId && !multiSeq.flows.some(f => f.id === sel.flowId) && sel.repo && sel.guide) {
    const rawLocalFlow = sel.flowId.includes('#') ? sel.flowId.slice(sel.flowId.indexOf('#') + 1) : sel.flowId;
    registerSubflow(sel.repo, sel.guide, rawLocalFlow);
  }
  const allNavigableFlows: CrossRepoFlowGroup[] = [...multiSeq.flows, ...subflows];

  // Nav-8 Item #2, NV3-06 & R379: Resolve exact occurrence index in composed flows AND optional subflows!
  const findOccurrence = (
    stepId?: string,
    flowId?: string,
    repo?: string,
    gId?: string,
    occurrenceIndex?: number,
  ): { flow: CrossRepoFlowGroup; occ: CrossRepoStepNode; idx: number } | undefined => {
    if (!stepId) return undefined;
    const matchStep = (s: CrossRepoStepNode) =>
      s.stepId === stepId && (!repo || s.repo === repo) && (!gId || s.guide === gId);
    if (flowId) {
      const qualifiedFlowId = repo && gId ? subflowIdFor(repo, gId, flowId) : undefined;
      const f =
        allNavigableFlows.find(fl => fl.id === flowId) ??
        (qualifiedFlowId ? allNavigableFlows.find(fl => fl.id === qualifiedFlowId) : undefined);
      if (f) {
        if (
          occurrenceIndex !== undefined &&
          occurrenceIndex >= 0 &&
          occurrenceIndex < f.steps.length &&
          matchStep(f.steps[occurrenceIndex])
        ) {
          return { flow: f, occ: f.steps[occurrenceIndex], idx: occurrenceIndex };
        }
        const idx = f.steps.findIndex(matchStep);
        if (idx >= 0) return { flow: f, occ: f.steps[idx], idx };
      }
    }
    for (const f of allNavigableFlows) {
      if (
        occurrenceIndex !== undefined &&
        occurrenceIndex >= 0 &&
        occurrenceIndex < f.steps.length &&
        matchStep(f.steps[occurrenceIndex])
      ) {
        return { flow: f, occ: f.steps[occurrenceIndex], idx: occurrenceIndex };
      }
      const idx = f.steps.findIndex(matchStep);
      if (idx >= 0) return { flow: f, occ: f.steps[idx], idx };
    }
    return undefined;
  };

  let activeHit = findOccurrence(sel?.stepId, sel?.flowId, sel?.repo, sel?.guide, sel?.occurrenceIndex);
  if (!activeHit && sel?.stepId) {
    // Allow direct jump to an un-sequenced step in any analyzed guide (e.g. architecture map target or participant return)
    const targetAg =
      (sel.repo && sel.guide ? analyzedByGuide.get(guideKeyOf(sel.repo, sel.guide)) : undefined) ??
      analyzedByGuide.get(guideKeyOf(guide.repo, guide.id));
    const directStep = targetAg?.guide.steps.find(s => s.id === sel.stepId);
    if (targetAg && directStep) {
      const synthOcc: CrossRepoStepNode = {
        repo: targetAg.repo,
        guide: targetAg.guideId,
        cwd: targetAg.cwd,
        discoveryCommit: targetAg.headCommit ?? 'HEAD',
        commit: targetAg.headCommit ?? 'HEAD',
        flowId: 'direct',
        flowTitle: targetAg.guide.title,
        occurrenceIndex: 0,
        stepId: directStep.id,
        title: directStep.title,
        hasBranch: Boolean(directStep.branch),
        isTerminal: Boolean(directStep.outcome),
        isExternal: targetAg.repo !== guide.repo || targetAg.guideId !== guide.id,
      };
      activeHit = {
        flow: { id: 'direct', title: targetAg.guide.title, isComposed: false, steps: [synthOcc] },
        occ: synthOcc,
        idx: 0,
      };
    }
  }
  if (!activeHit) {
    if (updatedOccurrences.length > 0) {
      const u = updatedOccurrences[0];
      activeHit = findOccurrence(u.stepId, u.flowId, u.repo, u.guide, u.occurrenceIndex);
    } else if (multiSeq.entryStep) {
      activeHit = findOccurrence(
        multiSeq.entryStep.stepId,
        multiSeq.entryStep.flowId,
        multiSeq.entryStep.repo,
        multiSeq.entryStep.guide,
      );
    }
  }
  if (!activeHit && multiSeq.flows[0]?.steps[0]) {
    activeHit = { flow: multiSeq.flows[0], occ: multiSeq.flows[0].steps[0], idx: 0 };
  }

  // R319: Decide `since-last-review` per active step so never-viewed steps do not claim "Since my last review"!
  const activeStepHasSnapshot = Boolean(
    activeHit &&
      options.session.getLastViewedStepState(activeHit.occ.repo, activeHit.occ.guide, activeHit.occ.stepId),
  );
  const diffMode = options.session.getDiffMode(
    options.documentUri,
    updatedOccurrences.length > 0,
    activeStepHasSnapshot,
  );

  // R373: Memoize decoded blob lines for `since-last-review` across warm refreshes in session!
  const getSessionBlobLines = (repoCwd: string, oid: string): string[] | null => {
    const cached = options.session.getCachedBlobLines(repoCwd, oid);
    if (cached !== undefined) return cached;
    const raw = readBlobBytes(repoCwd, oid);
    const dec = raw ? decodeStrictUtf8Text(raw) : null;
    const lines = dec?.isText && dec.lines ? dec.lines : null;
    options.session.setCachedBlobLines(repoCwd, oid, lines);
    return lines;
  };

  const focusedBlockId = options.session.getFocusedBlock(options.documentUri);
  let sinceLastReviewNotice: string | undefined;
  const materializedBlocks = new Map<string, CodeBlockViewModel>();

  const sliceLines = (
    allLines: string[],
    range: [number, number] | null,
    extra: number,
    showAll: boolean,
  ): { lines: string[]; startLine: number; fullCount: number } => {
    if (!range || allLines.length === 0) {
      return { lines: [], startLine: 1, fullCount: allLines.length };
    }
    const total = allLines.length;
    const startLine = showAll ? 1 : Math.max(1, range[0] - extra);
    const endLine = showAll ? total : Math.min(total, range[1] + extra);
    return {
      lines: allLines.slice(startLine - 1, endLine),
      startLine,
      fullCount: total,
    };
  };

  const materializeBlockFrom = (
    ownerRepo: string,
    ownerGuideId: string,
    refId: string,
    forStepId?: string,
  ): CodeBlockViewModel | undefined => {
    const gk = guideKeyOf(ownerRepo, ownerGuideId);
    const ag = analyzedByGuide.get(gk);
    if (!ag) return undefined;
    const rec = ag.refs.get(refId);
    if (!rec) return undefined;

    const isPrimaryGuide = ownerRepo === guide.repo && ownerGuideId === guide.id;
    const blockId = isPrimaryGuide ? refId : `${ownerRepo}/${ownerGuideId}#${refId}`;
    const cacheId = `${blockId}\0${forStepId ?? ''}`;
    if (materializedBlocks.has(cacheId)) return materializedBlocks.get(cacheId)!;

    const blockKey = `${options.documentUri}:${blockId}`;
    const expansion = options.session.getBlockExpansion(blockKey);

    if (rec.expanded.kind === 'file') {
      const fexp = rec.expanded as ExpandedFileRef;
      const p = fexp.after?.path ?? fexp.before?.path ?? refId;
      const vm: CodeBlockViewModel = {
        id: blockId,
        repo: fexp.repo,
        guide: fexp.guide,
        kind: 'file',
        role: fexp.role,
        change: fexp.change,
        path: p,
        beforePath: fexp.before?.path,
        afterPath: fexp.after?.path,
        beforeMode: fexp.before?.mode,
        afterMode: fexp.after?.mode,
        beforeObject: fexp.before?.object,
        afterObject: fexp.after?.object,
        symbolLabel: `${fexp.change} event`,
        status: rec.status,
        statusReason: rec.statusReason,
        beforeRange: null,
        afterRange: null,
        beforeLines: [],
        afterLines: [],
        beforeFullLineCount: 0,
        afterFullLineCount: 0,
        beforeStartLine: 1,
        afterStartLine: 1,
        hasSnapshotDiff: Boolean(rec.beforeSnap || rec.afterSnap),
        localFilePath: !ag.isBare && fexp.repo === ag.repo ? p : undefined,
        prUrl: resolveProviderReviewUrl({
          explicitUrl: ag.guide.pullRequest?.url,
          reviewNumber: ag.guide.pullRequest?.number,
          identity: approvedRepositories[ag.repo],
        }),
      };
      materializedBlocks.set(cacheId, vm);
      return vm;
    }

    const texp = rec.expanded as ExpandedTextRef;
    const bSlice = sliceLines(rec.beforeAllLines, rec.beforeRange, expansion.beforeExtra, expansion.beforeAll);
    const aSlice = sliceLines(rec.afterAllLines, rec.afterRange, expansion.afterExtra, expansion.afterAll);

    let incrementalBeforeLines: string[] | undefined;
    let incrementalBeforeStartLine: number | undefined;
    let incrementalBeforeBlob: string | undefined;
    let incrementalNotice: string | undefined;

    if (diffMode === 'since-last-review' && forStepId) {
      const lastViewed = options.session.getLastViewedStepState(ag.repo, ag.guideId, forStepId);
      if (!lastViewed) {
        incrementalNotice = 'You have not marked this step viewed yet in this session; showing full PR diff.';
        sinceLastReviewNotice = incrementalNotice;
      } else {
        const prevRefSnap = lastViewed.refs[refId];
        if (texp.after) {
          if (prevRefSnap?.blob && prevRefSnap.lines) {
            const prevLines = getSessionBlobLines(ag.cwd, prevRefSnap.blob);
            if (prevLines) {
              const prevSlice = sliceLines(prevLines, prevRefSnap.lines, expansion.beforeExtra, expansion.beforeAll);
              incrementalBeforeLines = prevSlice.lines;
              incrementalBeforeStartLine = prevSlice.startLine;
              incrementalBeforeBlob = prevRefSnap.blob;
            } else {
              incrementalNotice = `Previously viewed blob for ${prevRefSnap.path} is unavailable locally; showing full PR diff.`;
              sinceLastReviewNotice = incrementalNotice;
            }
          } else if (lastViewed.headCommit) {
            const prevEntry = readTreeEntry(ag.cwd, lastViewed.headCommit, rec.afterPath ?? texp.after.path);
            const prevLines = prevEntry ? getSessionBlobLines(ag.cwd, prevEntry.oid) : null;
            if (prevEntry && prevLines) {
              const prevBytes = readBlobBytes(ag.cwd, prevEntry.oid);
              const reloc = resolveTextSideInTarget(
                ag.cwd,
                texp.after,
                rec.afterPath ?? texp.after.path,
                prevEntry.oid,
                prevBytes,
              );
              const prevRange = reloc.lines ?? reloc.projectedRange;
              if (prevRange) {
                const prevSlice = sliceLines(prevLines, prevRange, expansion.beforeExtra, expansion.beforeAll);
                incrementalBeforeLines = prevSlice.lines;
                incrementalBeforeStartLine = prevSlice.startLine;
                incrementalBeforeBlob = prevEntry.oid;
              } else {
                incrementalNotice = 'Block was newly introduced or moved since your last review; showing full PR diff.';
                sinceLastReviewNotice = incrementalNotice;
              }
            } else {
              incrementalNotice = `File "${rec.afterPath ?? texp.after.path}" did not exist when you last reviewed this step; showing full PR diff.`;
              sinceLastReviewNotice = incrementalNotice;
            }
          } else {
            incrementalNotice = 'Previous reviewed revision is not available in this session; showing full PR diff.';
            sinceLastReviewNotice = incrementalNotice;
          }
        } else if (texp.before) {
          if (prevRefSnap?.blob && prevRefSnap.lines) {
            const prevLines = getSessionBlobLines(ag.cwd, prevRefSnap.blob);
            if (prevLines) {
              const prevSlice = sliceLines(prevLines, prevRefSnap.lines, expansion.beforeExtra, expansion.beforeAll);
              incrementalBeforeLines = prevSlice.lines;
              incrementalBeforeStartLine = prevSlice.startLine;
              incrementalBeforeBlob = prevRefSnap.blob;
            } else {
              incrementalNotice = `Previously viewed blob for deleted ${prevRefSnap.path} is unavailable locally; showing full PR before side.`;
              sinceLastReviewNotice = incrementalNotice;
            }
          } else {
            incrementalNotice = 'This deletion has no separate incremental previous snapshot; showing full PR before side.';
            sinceLastReviewNotice = incrementalNotice;
          }
        }
      }
    }

    const beforeSymLabel = texp.before ? formatSymbol(texp.before.symbol) : undefined;
    const afterSymLabel = texp.after ? formatSymbol(texp.after.symbol) : undefined;
    const combinedSymbolLabel =
      beforeSymLabel && afterSymLabel && beforeSymLabel !== afterSymLabel
        ? `${beforeSymLabel} → ${afterSymLabel}`
        : (afterSymLabel ?? beforeSymLabel ?? 'File scope');

    const displayPath = rec.afterPath ?? rec.beforePath ?? refId;
    const isMarkdownFile = MARKDOWN_EXT_RE.test(displayPath);
    const isPartialBefore =
      bSlice.fullCount > 0 && (bSlice.startLine > 1 || bSlice.startLine + bSlice.lines.length - 1 < bSlice.fullCount);
    const isPartialAfter =
      aSlice.fullCount > 0 && (aSlice.startLine > 1 || aSlice.startLine + aSlice.lines.length - 1 < aSlice.fullCount);
    const beforeStartsInCodeFence =
      isMarkdownFile && bSlice.startLine > 1 ? isLineInsideMarkdownFence(rec.beforeAllLines, bSlice.startLine) : undefined;
    const afterStartsInCodeFence =
      isMarkdownFile && aSlice.startLine > 1 ? isLineInsideMarkdownFence(rec.afterAllLines, aSlice.startLine) : undefined;

    const vm: CodeBlockViewModel = {
      id: blockId,
      repo: texp.repo,
      guide: texp.guide,
      kind: 'text',
      role: texp.role,
      path: displayPath,
      beforePath: rec.beforePath,
      afterPath: rec.afterPath,
      symbolLabel: combinedSymbolLabel,
      beforeSymbolLabel: beforeSymLabel,
      afterSymbolLabel: afterSymLabel,
      status: rec.status,
      statusReason: rec.statusReason,
      beforeRange: rec.beforeRange,
      afterRange: rec.afterRange,
      beforeLines: bSlice.lines,
      afterLines: aSlice.lines,
      beforeFullLineCount: bSlice.fullCount,
      afterFullLineCount: aSlice.fullCount,
      beforeStartLine: bSlice.startLine,
      afterStartLine: aSlice.startLine,
      hasSnapshotDiff: Boolean(rec.beforeSnap || rec.afterSnap),
      beforeBlob: rec.beforeOid,
      afterBlob: rec.afterOid,
      ...(incrementalBeforeBlob ? { incrementalBeforeBlob } : {}),
      ...(isPartialBefore ? { isPartialBefore: true } : {}),
      ...(isPartialAfter ? { isPartialAfter: true } : {}),
      ...(beforeStartsInCodeFence ? { beforeStartsInCodeFence: true } : {}),
      ...(afterStartsInCodeFence ? { afterStartsInCodeFence: true } : {}),
      localFilePath: !ag.isBare && texp.repo === ag.repo ? displayPath : undefined,
      prUrl: resolveProviderReviewUrl({
        explicitUrl: ag.guide.pullRequest?.url,
        reviewNumber: ag.guide.pullRequest?.number,
        identity: approvedRepositories[ag.repo],
      }),
      incrementalBeforeLines,
      incrementalBeforeStartLine,
      incrementalNotice,
    };
    materializedBlocks.set(cacheId, vm);
    return vm;
  };

  const makeUnavailableForeignBlock = (repo: string, targetGuide: string, refId: string): CodeBlockViewModel => ({
    id: `${repo}/${targetGuide}#${refId}`,
    repo,
    guide: targetGuide,
    kind: 'text',
    role: 'context',
    path: `${repo}/${targetGuide}#${refId}`,
    symbolLabel: 'External reference',
    status: 'unavailable',
    statusReason: `External repository "${repo}" (${targetGuide}) is not mapped or verified in this window.`,
    beforeRange: null,
    afterRange: null,
    beforeLines: [],
    afterLines: [],
    beforeFullLineCount: 0,
    afterFullLineCount: 0,
    beforeStartLine: 1,
    afterStartLine: 1,
  });

  const resolveBlockForTarget = (
    ownerGuide: GuideDoc,
    target: string | { repo: string; guide: string; ref: string },
    forStepId?: string,
  ): CodeBlockViewModel | undefined => {
    const norm = normalizeRefTarget(ownerGuide, target);
    const resolved = materializeBlockFrom(norm.repo, norm.guideId, norm.refId, forStepId);
    if (resolved) return resolved;
    if (!norm.isLocal) {
      return makeUnavailableForeignBlock(norm.repo, norm.guideId, norm.refId);
    }
    return undefined;
  };

  // Nav-1, Nav-8 Item #2 & R379: Build Sidebar flows from `multiSeq.flows` + expanded optional subflows!
  const mapFlowToSidebar = (flow: CrossRepoFlowGroup, isSubflow?: boolean): SidebarFlowGroup => ({
    id: flow.id,
    title: flow.title,
    ...(isSubflow ? { isSubflow: true } : {}),
    steps: flow.steps.map((occ, occIdx) => {
      const fp = lookupStepFingerprint(occ.repo, occ.guide, occ.stepId);
      const st = options.session.getStepStatus(occ.repo, occ.guide, occ.stepId, fp);
      const isCurrent =
        currentMode === 'step' &&
        activeHit?.occ.stepId === occ.stepId &&
        activeHit?.occ.repo === occ.repo &&
        activeHit?.occ.guide === occ.guide &&
        activeHit?.flow.id === flow.id &&
        activeHit?.idx === occIdx;
      return {
        id: occ.stepId,
        title: occ.title,
        repo: occ.repo,
        guide: occ.guide,
        flowId: flow.id,
        occurrenceIndex: occIdx,
        hasBranch: occ.hasBranch,
        isTerminal: occ.isTerminal,
        isExternal: occ.isExternal,
        viewed: st.viewed,
        updated: st.updated,
        ...(st.pendingVerification ? { pendingVerification: true } : {}),
        isCurrent,
      };
    }),
  });
  const sidebarFlows: SidebarFlowGroup[] = [
    ...multiSeq.flows.map(f => mapFlowToSidebar(f)),
    ...subflows.map(f => mapFlowToSidebar(f, true)),
  ];

  // Build active step VM for ANY resolved occurrence (origin OR participant — Nav-1, Nav-8 Item #2!)
  const buildStepVm = (flow: CrossRepoFlowGroup, occ: CrossRepoStepNode, idxInFlow: number): StepViewModel | null => {
    const ag = analyzedByGuide.get(guideKeyOf(occ.repo, occ.guide));
    if (!ag) return null;
    const ownerGuide = ag.guide;
    const step = ownerGuide.steps.find(s => s.id === occ.stepId);
    if (!step) return null;

    const fpRaw = lookupStepFingerprint(ag.repo, ag.guideId, step.id);
    const fp = fpRaw ?? '';
    const st = options.session.getStepStatus(ag.repo, ag.guideId, step.id, fpRaw);

    const parts: StepContentPart[] = [];
    if (step.body) {
      parts.push({ kind: 'text', text: step.body });
    }
    if (step.content) {
      for (const item of step.content) {
        if ('text' in item) {
          parts.push({ kind: 'text', text: item.text });
        } else {
          const block = resolveBlockForTarget(ownerGuide, item.ref, step.id);
          if (block) parts.push({ kind: 'block', block });
        }
      }
    } else {
      for (const target of step.refs ?? []) {
        const block = resolveBlockForTarget(ownerGuide, target, step.id);
        if (block) parts.push({ kind: 'block', block });
      }
    }

    const evMap = new Map((ownerGuide.evidence ?? []).map(e => [e.id, e]));
    const tests: TestCaseViewModel[] = [];
    const otherEvidence: OtherEvidenceViewModel[] = [];

    for (const evId of step.evidence ?? []) {
      const ev = evMap.get(evId);
      if (!ev) continue;
      const evBlock = resolveBlockForTarget(ownerGuide, ev.ref, step.id);

      if (ev.kind === 'test') {
        const relatedMarks = (ownerGuide.classifications ?? []).filter(c => {
          if (!c.test) return false;
          const ids = Array.isArray(c.test) ? c.test : [c.test];
          return ids.includes(ev.id);
        });
        const setupBlocks = relatedMarks
          .filter(m => m.kind === 'test-setup')
          .map(m => materializeBlockFrom(ownerGuide.repo, ownerGuide.id, m.ref, step.id))
          .filter((b): b is CodeBlockViewModel => Boolean(b));
        const generatedFiles = relatedMarks
          .filter(m => m.kind === 'test-generated')
          .map(m => {
            const b = materializeBlockFrom(ownerGuide.repo, ownerGuide.id, m.ref, step.id);
            return {
              path: b?.path ?? m.ref,
              ref: b?.id ?? m.ref,
              change: b?.change,
            };
          });
        tests.push({
          id: ev.id,
          label: ev.label,
          description: ev.description,
          block: evBlock,
          setupBlocks,
          generatedFiles,
        });
      } else {
        const evExt = (ev as unknown as { extensions?: Record<string, unknown> }).extensions;
        const extSummary = evExt ? JSON.stringify(evExt) : undefined;
        otherEvidence.push({
          id: ev.id,
          kind: ev.kind,
          label: ev.label,
          description: ev.description,
          textSummary: ev.description ?? extSummary,
          block: evBlock,
        });
      }
    }

    const findTargetOccInFlow = (
      targetRepo: string,
      targetGuide: string,
      targetStepId: string,
      afterIdx: number,
    ): number | undefined => {
      for (let i = afterIdx + 1; i < flow.steps.length; i++) {
        const s = flow.steps[i];
        if (s.repo === targetRepo && s.guide === targetGuide && s.stepId === targetStepId) return i;
      }
      const any = flow.steps.findIndex(
        s => s.repo === targetRepo && s.guide === targetGuide && s.stepId === targetStepId,
      );
      return any >= 0 ? any : undefined;
    };

    // Nav-1, Nav-8 Item #2 & R375: Prefer recorded navigation origin (branch decision / explicit jump) for prevStep!
    const navOrigin = options.session.peekNavOrigin(options.documentUri);
    const prevOcc = idxInFlow > 0 ? flow.steps[idxInFlow - 1] : undefined;
    const prevOccDoc = prevOcc
      ? guidesByKey.get(guideKeyOf(prevOcc.repo, prevOcc.guide))?.steps.find(s => s.id === prevOcc.stepId)
      : undefined;
    const prevNextMatchesCurrent =
      prevOccDoc?.next !== undefined &&
      (typeof prevOccDoc.next === 'string'
        ? prevOcc?.repo === occ.repo && prevOcc?.guide === occ.guide && prevOccDoc.next === occ.stepId
        : prevOccDoc.next.repo === occ.repo &&
          prevOccDoc.next.guide === occ.guide &&
          prevOccDoc.next.step === occ.stepId);
    const prevIsDisconnectedSibling = Boolean(
      prevOccDoc?.outcome || prevOccDoc?.branch || (prevOccDoc?.next && !prevNextMatchesCurrent),
    );
    const resolvedPrevStep: StepViewModel['prevStep'] =
      navOrigin &&
      !(navOrigin.repo === occ.repo && navOrigin.guide === occ.guide && navOrigin.stepId === occ.stepId)
        ? {
            repo: navOrigin.repo,
            guide: navOrigin.guide,
            step: navOrigin.stepId,
            flowId: navOrigin.flowId,
            occurrenceIndex: navOrigin.occurrenceIndex,
            label: navOrigin.label,
          }
        : prevOcc && !prevIsDisconnectedSibling
          ? {
              repo: prevOcc.repo,
              guide: prevOcc.guide,
              step: prevOcc.stepId,
              flowId: flow.id,
              occurrenceIndex: idxInFlow - 1,
              label: prevOcc.title,
            }
          : undefined;
    let nextTarget: StepViewModel['nextStep'];
    if (step.next) {
      const targetRepo = typeof step.next === 'object' ? step.next.repo : ownerGuide.repo;
      const targetGuide = typeof step.next === 'object' ? step.next.guide : ownerGuide.id;
      const targetId = typeof step.next === 'object' ? step.next.step : step.next;
      const targetDoc = guidesByKey.get(guideKeyOf(targetRepo, targetGuide));
      nextTarget = {
        repo: targetRepo,
        guide: targetGuide,
        step: targetId,
        flowId: flow.id,
        occurrenceIndex: findTargetOccInFlow(targetRepo, targetGuide, targetId, idxInFlow),
        label: targetDoc?.steps.find(s => s.id === targetId)?.title ?? targetId,
      };
    } else if (!step.branch && !step.outcome && idxInFlow + 1 < flow.steps.length) {
      const nextOcc = flow.steps[idxInFlow + 1];
      nextTarget = {
        repo: nextOcc.repo,
        guide: nextOcc.guide,
        step: nextOcc.stepId,
        flowId: flow.id,
        occurrenceIndex: idxInFlow + 1,
        label: nextOcc.title,
      };
    }

    const decisions = (ownerGuide.decisions ?? [])
      .filter(d => !d.steps || d.steps.includes(step.id))
      .map(d => ({ id: d.id, title: d.title, reason: d.reason, thread: d.thread }));

    const stepPrUrl = resolveProviderReviewUrl({
      explicitUrl: ownerGuide.pullRequest?.url,
      reviewNumber: ownerGuide.pullRequest?.number,
      identity: approvedRepositories[ownerGuide.repo],
    });

    return {
      id: step.id,
      repo: ownerGuide.repo,
      guide: ownerGuide.id,
      title: step.title,
      section: step.section,
      ...(ownerGuide.pullRequest?.number ? { prNumber: ownerGuide.pullRequest.number } : {}),
      ...(stepPrUrl ? { prUrl: stepPrUrl } : {}),
      flowId: flow.id,
      flowTitle: flow.title,
      indexInFlow: idxInFlow,
      occurrenceIndex: idxInFlow,
      totalInFlow: flow.steps.length,
      viewed: st.viewed,
      updated: st.updated,
      fingerprint: fp,
      tags: step.tags ?? [],
      parts,
      branch: step.branch
        ? {
            atRef: typeof step.branch.at === 'string' ? step.branch.at : step.branch.at.ref,
            choices: step.branch.choices.map(c => {
              const targetRepo = c.to && typeof c.to === 'object' ? c.to.repo : ownerGuide.repo;
              const targetGuide = c.to && typeof c.to === 'object' ? c.to.guide : ownerGuide.id;
              const targetStepId = c.to ? (typeof c.to === 'string' ? c.to : c.to.step) : undefined;
              const targetDoc = targetStepId ? guidesByKey.get(guideKeyOf(targetRepo, targetGuide)) : undefined;
              return {
                id: c.id,
                when: c.when,
                to: targetStepId
                  ? {
                      repo: targetRepo,
                      guide: targetGuide,
                      step: targetStepId,
                      flowId: flow.id,
                      occurrenceIndex: findTargetOccInFlow(targetRepo, targetGuide, targetStepId, idxInFlow),
                      label: targetDoc?.steps.find(s => s.id === targetStepId)?.title ?? targetStepId,
                    }
                  : undefined,
                outcome: c.outcome,
              };
            }),
          }
        : undefined,
      prevStep: resolvedPrevStep,
      nextStep: nextTarget,
      outcome: step.outcome,
      relatedFlows: (step.relatedFlows ?? []).map(f => {
        const tRepo = typeof f === 'object' ? f.repo : ownerGuide.repo;
        const tGuide = typeof f === 'object' ? f.guide : ownerGuide.id;
        const flowId = typeof f === 'string' ? f : f.flow;
        const found = guidesByKey.get(guideKeyOf(tRepo, tGuide))?.flows?.find(fl => fl.id === flowId);
        return {
          repo: tRepo,
          guide: tGuide,
          flow: flowId,
          label: found?.title ?? flowId,
        };
      }),
      testNote: step.testNote,
      tests,
      otherEvidence,
      decisions,
    };
  };

  // NV3-12, NV3-23, R376 & R377: Canonical StepCodeSnippet matching CLI key order & `scope`, plus cross-repo `readExternalSnippet`!
  const buildCanonicalSnippet = (targetAg: AnalyzedSingleGuide, refId: string): StepCodeSnippet => {
    const ownerG = targetAg.guide;
    const afterCommitRevision = targetAg.isDraft ? undefined : targetAg.headCommit;
    const rec = targetAg.refs.get(refId);
    if (!rec) {
      return {
        repo: ownerG.repo,
        ref: refId,
        role: 'context',
        path: refId,
        symbol: null,
        before: null,
        after: null,
        unavailable: 'Reference is unavailable.',
      };
    }
    if (rec.expanded.kind === 'file') {
      const fexp = rec.expanded as ExpandedFileRef;
      return {
        repo: fexp.repo,
        ref: refId,
        kind: 'file',
        role: fexp.role,
        change: fexp.change,
        path: fexp.after?.path ?? fexp.before?.path ?? refId,
        symbol: null,
        before: fexp.before
          ? {
              path: fexp.before.path,
              mode: fexp.before.mode,
              object: fexp.before.object,
              ...(targetAg.mergeBase ?? targetAg.baseCommit ? { revision: targetAg.mergeBase ?? targetAg.baseCommit } : {}),
            }
          : null,
        after: fexp.after
          ? {
              path: fexp.after.path,
              mode: fexp.after.mode,
              object: fexp.after.object,
              ...(afterCommitRevision ? { revision: afterCommitRevision } : {}),
              ...(targetAg.isDraft ? { scope: 'worktree' as const } : {}),
            }
          : null,
        ...(rec.status !== 'verified' ? { unavailable: rec.statusReason ?? rec.status } : {}),
      };
    }
    const texp = rec.expanded as ExpandedTextRef;
    const beforeRev = targetAg.mergeBase ?? targetAg.baseCommit;
    const sideStatus = rec.status === 'verified' ? 'verified' : rec.status;
    // D15=B: Use shared `buildTextSideSnippetFromResolution` helper so stale/ambiguous/unavailable sides omit source code!
    return {
      repo: texp.repo,
      ref: refId,
      kind: 'text',
      role: texp.role,
      path: rec.afterPath ?? rec.beforePath ?? refId,
      symbol: texp.after?.symbol ?? texp.before?.symbol ?? null,
      before: texp.before
        ? buildTextSideSnippetFromResolution({
            status: rec.beforeRange && rec.status === 'verified' ? 'verified' : sideStatus,
            path: rec.beforePath ?? texp.before.path,
            ...(beforeRev ? { revision: beforeRev, scope: 'commits' as const } : {}),
            symbol: texp.before.symbol ?? null,
            lines: rec.beforeRange ?? undefined,
            selectedLines: rec.beforeSelectedLines,
            reason: rec.statusReason ?? `Selection is ${sideStatus}.`,
          })
        : null,
      after: texp.after
        ? buildTextSideSnippetFromResolution({
            status: rec.afterRange && rec.status === 'verified' ? 'verified' : sideStatus,
            path: rec.afterPath ?? texp.after.path,
            ...(afterCommitRevision
              ? { revision: afterCommitRevision, scope: 'commits' as const }
              : targetAg.isDraft
                ? { scope: 'worktree' as const }
                : {}),
            symbol: texp.after.symbol ?? null,
            lines: rec.afterRange ?? undefined,
            selectedLines: rec.afterSelectedLines,
            reason: rec.statusReason ?? `Selection is ${sideStatus}.`,
          })
        : null,
      ...(rec.status !== 'verified' ? { unavailable: rec.statusReason ?? rec.status } : {}),
    };
  };

  const contextForStep = (stepId: string, targetRepo?: string, targetGuide?: string): ContextPreviewModel | null => {
    const ag =
      (targetRepo && targetGuide ? analyzedByGuide.get(guideKeyOf(targetRepo, targetGuide)) : undefined) ??
      (activeHit && activeHit.occ.stepId === stepId
        ? analyzedByGuide.get(guideKeyOf(activeHit.occ.repo, activeHit.occ.guide))
        : undefined) ??
      analyzedByGuide.get(guideKeyOf(guide.repo, guide.id));
    if (!ag) return null;
    const ownerGuide = ag.guide;
    const step = ownerGuide.steps.find(s => s.id === stepId);
    if (!step) return null;

    const readSnippet = (refId: string): StepCodeSnippet => buildCanonicalSnippet(ag, refId);
    // R377: Resolve verified cross-repo ref snippets from `analyzedByGuide` so Copy context matches `newview context`!
    const readExternalSnippet = (target: { repo: string; guide: string; ref: string }): StepCodeSnippet => {
      const extAg = analyzedByGuide.get(guideKeyOf(target.repo, target.guide));
      if (!extAg || !extAg.refs.has(target.ref)) {
        return {
          repo: target.repo,
          ref: target.ref,
          role: 'context',
          path: `${target.repo}/${target.guide}#${target.ref}`,
          symbol: null,
          before: null,
          after: null,
          unavailable: `Referenced block "${target.repo}/${target.guide}#${target.ref}" is unavailable locally.`,
        };
      }
      return buildCanonicalSnippet(extAg, target.ref);
    };
    const payload = buildStepContextPayload(ownerGuide, step, readSnippet, readExternalSnippet);
    const encoded = encodeContextCandidates(payload);
    const payloadId = createHash('sha256')
      .update(`${encoded.yaml}\0${encoded.toon}`, 'utf8')
      .digest('hex')
      .slice(0, 16);
    return {
      stepId,
      stepTitle: step.title,
      repo: ownerGuide.repo,
      guide: ownerGuide.id,
      documentVersion: options.documentVersion,
      payloadId,
      tokenizer: encoded.tokenizer,
      counts: encoded.counts,
      fewest: encoded.fewest,
      yaml: encoded.yaml,
      toon: encoded.toon,
      ...(encoded.unavailable ? { unavailable: encoded.unavailable } : {}),
    };
  };

  // NV3-07: Capture verified ref snapshots across step refs/content, linked evidence, AND associated test-setup classifications!
  const viewedSnapshotForStep = (stepId: string, targetRepo?: string, targetGuide?: string) => {
    const ag =
      (targetRepo && targetGuide ? analyzedByGuide.get(guideKeyOf(targetRepo, targetGuide)) : undefined) ??
      (activeHit && activeHit.occ.stepId === stepId
        ? analyzedByGuide.get(guideKeyOf(activeHit.occ.repo, activeHit.occ.guide))
        : undefined) ??
      analyzedByGuide.get(guideKeyOf(guide.repo, guide.id));
    if (!ag) return null;
    const ownerGuide = ag.guide;
    const step = ownerGuide.steps.find(s => s.id === stepId);
    if (!step) return null;

    const fp = ag.fingerprints.get(stepId) ?? '';
    const refSnapshots: Record<string, ViewedRefSnapshot> = {};
    const recordLocalRef = (localId: string) => {
      if (refSnapshots[localId]) return;
      const rec = ag.refs.get(localId);
      if (!rec || rec.expanded.kind !== 'text') return;
      if (rec.afterOid && rec.afterRange && rec.afterPath) {
        refSnapshots[localId] = {
          path: rec.afterPath,
          blob: rec.afterOid,
          lines: rec.afterRange,
          ...(rec.beforeOid && rec.beforeRange && rec.beforePath
            ? { beforePath: rec.beforePath, beforeBlob: rec.beforeOid, beforeLines: rec.beforeRange }
            : {}),
        };
      } else if (rec.beforeOid && rec.beforeRange && rec.beforePath) {
        refSnapshots[localId] = {
          path: rec.beforePath,
          blob: rec.beforeOid,
          lines: rec.beforeRange,
        };
      }
    };

    const targets = step.refs
      ? step.refs
      : (step.content ?? [])
          .filter((c): c is { ref: string | { repo: string; guide: string; ref: string } } => 'ref' in c)
          .map(c => c.ref);
    for (const t of targets) {
      const norm = normalizeRefTarget(ownerGuide, t);
      if (norm.isLocal) recordLocalRef(norm.refId);
    }
    const evMap = new Map((ownerGuide.evidence ?? []).map(e => [e.id, e]));
    for (const evId of step.evidence ?? []) {
      const ev = evMap.get(evId);
      if (!ev) continue;
      const norm = normalizeRefTarget(ownerGuide, ev.ref);
      if (norm.isLocal) recordLocalRef(norm.refId);
      if (ev.kind === 'test') {
        for (const cls of ownerGuide.classifications ?? []) {
          if (!cls.test) continue;
          const ids = Array.isArray(cls.test) ? cls.test : [cls.test];
          if (ids.includes(ev.id)) recordLocalRef(cls.ref);
        }
      }
    }
    return { fingerprint: fp, headCommit: ag.isDraft ? undefined : ag.headCommit, refs: refSnapshots };
  };

  const resolveRefRecordByBlockId = (blockId: string): AnalyzedRefRecord | undefined => {
    const hashIdx = blockId.indexOf('#');
    if (hashIdx > 0) {
      const prefix = blockId.slice(0, hashIdx);
      const slashIdx = prefix.indexOf('/');
      if (slashIdx > 0) {
        const bRepo = prefix.slice(0, slashIdx);
        const bGuide = prefix.slice(slashIdx + 1);
        const bRef = blockId.slice(hashIdx + 1);
        return analyzedByGuide.get(guideKeyOf(bRepo, bGuide))?.refs.get(bRef);
      }
    }
    return analyzedByGuide.get(guideKeyOf(guide.repo, guide.id))?.refs.get(blockId);
  };

  const findBlockById = (blockId: string): CodeBlockViewModel | undefined => {
    const hashIdx = blockId.indexOf('#');
    if (hashIdx > 0) {
      const prefix = blockId.slice(0, hashIdx);
      const slashIdx = prefix.indexOf('/');
      if (slashIdx > 0) {
        const bRepo = prefix.slice(0, slashIdx);
        const bGuide = prefix.slice(slashIdx + 1);
        const bRef = blockId.slice(hashIdx + 1);
        return materializeBlockFrom(bRepo, bGuide, bRef, activeHit?.occ.stepId);
      }
    }
    return materializeBlockFrom(guide.repo, guide.id, blockId, activeHit?.occ.stepId);
  };

  // NV3-14 & NV3-28: Lazily register virtual snapshots ONLY when opening a diff!
  const registerBlockSnapshots = (blockId: string): { beforeUri?: string; afterUri?: string } => {
    const rec = resolveRefRecordByBlockId(blockId);
    if (!rec) return {};
    return materializeSnapshotPair(rec.beforeSnap, rec.afterSnap, options.snapshots);
  };

  const registerRegeneratedSnapshots = (
    repo: string | undefined,
    path: string,
  ): { beforeUri?: string; afterUri?: string } => {
    const rec = regeneratedRecords.find(r => r.path === path && (!repo || r.repo === repo));
    if (!rec) return {};
    return materializeSnapshotPair(rec.beforeSnap, rec.afterSnap, options.snapshots);
  };

  // Nav-9 Item #4: Resolve related flows against the ALREADY-VERIFIED Git guide revision by full (repo, guide, flowId)!
  const findFlowStart = (
    targetRepo: string,
    targetGuide: string,
    targetFlowId: string,
  ): { repo: string; guide: string; flowId: string; stepId: string; occurrenceIndex: number } | null => {
    // 1. Check top-level multiSeq flow ONLY when owned by (targetRepo, targetGuide)
    if (targetRepo === effectiveOriginGuide.repo && targetGuide === effectiveOriginGuide.id) {
      const topFlow = multiSeq.flows.find(f => f.id === targetFlowId);
      if (topFlow?.steps[0]) {
        return {
          repo: topFlow.steps[0].repo,
          guide: topFlow.steps[0].guide,
          flowId: topFlow.id,
          stepId: topFlow.steps[0].stepId,
          occurrenceIndex: 0,
        };
      }
    }
    // 2. Check the verified resolved guide revision for (targetRepo, targetGuide) (works for member flows & non-checked-out branches!)
    const ag = analyzedByGuide.get(guideKeyOf(targetRepo, targetGuide));
    if (!ag) return null;
    const occ = resolveGuideOccurrences(ag.guide);
    const flowGrp =
      occ.orderedFlows.find(f => f.id === targetFlowId) ?? occ.allLocalFlows.find(f => f.id === targetFlowId);
    const firstStepId = flowGrp?.stepIds[0];
    if (!firstStepId) return null;

    // R379: Locate in composed `multiSeq.flows` OR registered optional subflow so multi-step subflows stay navigable!
    for (const fl of multiSeq.flows) {
      const idx = fl.steps.findIndex(
        s => s.repo === targetRepo && s.guide === targetGuide && s.stepId === firstStepId,
      );
      if (idx >= 0) {
        return { repo: targetRepo, guide: targetGuide, flowId: fl.id, stepId: firstStepId, occurrenceIndex: idx };
      }
    }
    const expandedSubId = registerSubflow(targetRepo, targetGuide, targetFlowId);
    return {
      repo: targetRepo,
      guide: targetGuide,
      flowId: expandedSubId ?? targetFlowId,
      stepId: firstStepId,
      occurrenceIndex: 0,
    };
  };

  const getAnalysisForRepo = (repo: string) => {
    const ag = analyzedByRepo.get(repo);
    if (!ag) return null;
    return {
      cwd: ag.cwd,
      comparisonBase: ag.mergeBase ?? ag.baseCommit,
      comparisonHead: ag.isDraft ? undefined : ag.headCommit,
      isDraft: ag.isDraft,
      diffFiles: ag.diffFiles,
    };
  };

  // NV3-23: Never silently overwrite an already-open stored preview on background refreshes!
  const previewTarget = options.session.getContextPreviewTarget(options.documentUri);
  let activePreview: ContextPreviewModel | null = null;
  if (previewTarget) {
    const existingStored = options.session.getStoredContextPreview(options.documentUri);
    if (
      existingStored &&
      existingStored.stepId === previewTarget.stepId &&
      (!previewTarget.repo || existingStored.repo === previewTarget.repo) &&
      (!previewTarget.guide || existingStored.guide === previewTarget.guide)
    ) {
      activePreview = existingStored;
    } else {
      const fresh = contextForStep(previewTarget.stepId, previewTarget.repo, previewTarget.guide);
      if (fresh) {
        options.session.setStoredContextPreview(options.documentUri, fresh);
        activePreview = fresh;
      }
    }
  }

  const primaryFingerprints = fingerprintsByGuide.get(guideKeyOf(guide.repo, guide.id)) ?? new Map();
  const walkthroughMap = buildWalkthroughMapGraph(
    guide,
    options.session,
    primaryFingerprints,
    currentMode === 'step' ? activeHit?.occ.stepId : undefined,
    activeHit?.flow.id,
    currentMode === 'step' ? activeHit?.idx : undefined,
    {
      flows: allNavigableFlows,
      guidesByKey,
      fingerprintsByGuide,
      activeRepo: currentMode === 'step' ? activeHit?.occ.repo : undefined,
      activeGuide: currentMode === 'step' ? activeHit?.occ.guide : undefined,
      isInitialPhase,
    },
  );

  const archGuide = effectiveOriginGuide.architecture ? effectiveOriginGuide : guide;
  const architectureMap: ArchitectureMapGraph | null = archGuide.architecture
    ? {
        nodes: archGuide.architecture.nodes.map(n => {
          // R380: GUIDE.md fallback order: explicit label -> resolved target step title -> qualified step ID!
          const targetStepTitle = guidesByKey
            .get(guideKeyOf(n.target.repo, n.target.guide))
            ?.steps.find(s => s.id === n.target.step)?.title;
          return {
            id: n.id,
            label: n.label ?? targetStepTitle ?? `${n.target.repo}/${n.target.guide}#${n.target.step}`,
            target: n.target,
          };
        }),
        edges: (archGuide.architecture.edges ?? []).map(e => ({
          from: e.from,
          to: e.to,
          label: e.label,
        })),
      }
    : null;

  // Nav-2: When opened via a participant whose `coordination.origin` resolved, expose an immediate return target back to the opening participant!
  let participantReturnTarget: ReturnPosition | undefined;
  if (multiSeq.enteredViaParticipant?.originState === 'resolved') {
    const partOcc = resolveGuideOccurrences(guide);
    const partStepId = partOcc.entryStepId ?? guide.steps[0]?.id;
    if (partStepId) {
      let retFlowId: string | undefined;
      let retOccIdx: number | undefined;
      for (const fl of multiSeq.flows) {
        const idx = fl.steps.findIndex(
          s => s.repo === guide.repo && s.guide === guide.id && s.stepId === partStepId,
        );
        if (idx >= 0) {
          retFlowId = fl.id;
          retOccIdx = idx;
          break;
        }
      }
      participantReturnTarget = {
        docUri: options.documentUri,
        repo: guide.repo,
        guide: guide.id,
        flowId: retFlowId,
        occurrenceIndex: retOccIdx,
        stepId: partStepId,
        label: `${guide.repo}/${guide.id}`,
        mode: 'step',
      };
    }
  }

  const ret = options.session.peekReturn();
  const activeStepVm = currentMode === 'step' && activeHit ? buildStepVm(activeHit.flow, activeHit.occ, activeHit.idx) : null;
  const effectiveReturn =
    ret ??
    (participantReturnTarget &&
    !(
      currentMode === 'step' &&
      activeHit?.occ.repo === participantReturnTarget.repo &&
      activeHit?.occ.guide === participantReturnTarget.guide &&
      activeHit?.occ.stepId === participantReturnTarget.stepId
    )
      ? participantReturnTarget
      : undefined);

  const hasPreviousReview = Boolean(
    activeHit
      ? options.session.getLastViewedStepState(activeHit.occ.repo, activeHit.occ.guide, activeHit.occ.stepId)
      : options.session.getPreviousRevision(guide.repo, guide.id),
  );

  const participants: ParticipantStatusViewModel[] = multiSeq.participants.map(p => {
    const approvedRemote = approvedRepositories[p.repo]?.remote;
    const proposedRemote = proposedRepositories[p.repo]?.remote;
    const isProposedRemote = Boolean(
      (p.remoteUrl && p.remoteUrl !== approvedRemote) || (!approvedRemote && proposedRemote),
    );
    return {
      repo: p.repo,
      guideId: p.guideId,
      state: p.state,
      ...(p.mappedPath ? { mappedPath: p.mappedPath } : {}),
      ...(p.remoteUrl ? { remoteUrl: p.remoteUrl } : proposedRemote ? { remoteUrl: proposedRemote } : {}),
      ...(isProposedRemote ? { isProposedRemote: true } : {}),
      ...(p.selected?.codeRevision ? { selectedCommit: p.selected.codeRevision } : {}),
      ...(p.selected?.refs?.[0] ? { selectedRef: p.selected.refs[0] } : {}),
      ...(p.reason ? { reason: p.reason } : {}),
      candidates: p.candidates?.map(c => ({ commit: c.commit, refs: c.refs })),
    };
  });

  // Nav-10: Build offline coordination dependencies and recommended merge order!
  const stateOfParticipant = (ref: { repo: string; guide: string }): string => {
    if (ref.repo === effectiveOriginGuide.repo && ref.guide === effectiveOriginGuide.id) return 'origin';
    if (ref.repo === guide.repo && ref.guide === guide.id) return 'resolved';
    const p = multiSeq.participants.find(x => x.repo === ref.repo && x.guideId === ref.guide);
    return p?.state ?? 'unverified';
  };

  const coordinationDependencies: CoordinationDependencyViewModel[] = (
    effectiveOriginGuide.coordination?.dependencies ?? []
  ).map(dep => ({
    participant: dep.participant,
    dependsOn: dep.dependsOn,
    reason: dep.reason,
    participantState: stateOfParticipant(dep.participant),
    dependsOnState: stateOfParticipant(dep.dependsOn),
  }));

  const recommendedMergeOrder: MergeOrderItemViewModel[] = (
    effectiveOriginGuide.coordination?.recommendedMergeOrder ?? []
  ).map(item => ({
    repo: item.repo,
    guide: item.guide,
    state: stateOfParticipant(item),
  }));

  // 4-12, 4-16, 4-18, R2-4-C: Build owner-qualified LocalPlanViewModels!
  const localPlans: LocalPlanViewModel[] = resolvedPlans.map(({ ownerRepo, ownerGuide, scopeKey, plan: rp }) => {
    const runStates = options.runner?.getStates(scopeKey) ?? {};
    return {
      planId: rp.planId,
      ownerRepo,
      ownerGuide,
      scopeKey,
      scenario: rp.scenario,
      prerequisites: rp.prerequisites,
      expected: rp.expected,
      recipeId: rp.recipeId,
      recipeTitle: rp.recipeTitle,
      diagnostics: rp.diagnostics,
      hasGraphError: rp.hasGraphError,
      inlineInstructions: rp.inlineInstructions,
      linkedPlans: rp.linkedPlans,
      steps: rp.steps.map(st => {
        const rs = runStates[st.key];
        const readyKind = st.ready
          ? 'log' in st.ready
            ? 'log'
            : 'command' in st.ready
              ? 'command'
              : 'manual'
          : st.kind === 'service'
            ? 'manual'
            : undefined;
        const readyLabel = st.ready
          ? 'log' in st.ready
            ? `Wait for log "${st.ready.log}"`
            : 'command' in st.ready
              ? `Run readiness command "${st.ready.command}"`
              : st.ready.manual.expected
          : st.kind === 'service'
            ? 'Confirm service is ready manually'
            : undefined;
        return {
          key: st.key,
          groupId: st.groupId,
          actionId: st.actionId,
          repo: st.repo,
          cwd: st.cwd,
          environment: st.environment,
          requires: st.requires,
          kind: st.kind,
          catalogId: st.catalogId,
          resolvedCommand: st.resolvedCommand,
          commandCwd: st.commandCwd,
          needs: st.needs,
          missingPrerequisites: st.missingPrerequisites,
          readyKind,
          readyLabel,
          ...(st.readyCommand ? { readyCommandPreview: st.readyCommand.run } : {}),
          manualDiagnostic: st.ready && 'manual' in st.ready ? st.ready.manual.diagnostic : undefined,
          ...(st.manualDiagnosticCommand ? { manualDiagnosticCommand: st.manualDiagnosticCommand.run } : {}),
          changedInPr: st.changedInPr,
          definitionChangedInPr: st.definitionChangedInPr,
          definitionChangedPaths: st.definitionChangedPaths,
          isExternalCheckout: st.isExternalCheckout,
          externalGrantActive:
            !st.isExternalCheckout ||
            Boolean(st.cwd && options.runner?.hasExternalGrant(st.repo, st.cwd)),
          workingTreeDiffersFromReviewed: st.workingTreeDiffersFromReviewed,
          ...(st.workingTreeDiffReason ? { workingTreeDiffReason: st.workingTreeDiffReason } : {}),
          ...(st.configUnreviewedHead ? { configUnreviewedHead: true } : {}),
          ...(st.templateUnreviewedHead ? { templateUnreviewedHead: true } : {}),
          ...(st.isMultilineCommand ? { isMultilineCommand: true } : {}),
          ...(st.externalServiceDependencies?.length
            ? { externalServiceDependencies: st.externalServiceDependencies }
            : {}),
          runStatus: rs?.status ?? 'idle',
          runReason: rs?.reason,
          outputTail: rs?.outputTail ?? [],
        };
      }),
    };
  });

  const scopeLabel = isDraft
    ? isRestrictedDraft
      ? 'Draft (staged · Restricted Mode)'
      : 'Draft (worktree)'
    : isIntegratedHistorical && headCommit
      ? `Integrated change (${(mergeBase ?? baseCommit ?? authoredBase).slice(0, 7)}..${headCommit.slice(0, 7)})`
      : headCommit
        ? `${(mergeBase ?? baseCommit ?? authoredBase).slice(0, 7)}..${headCommit.slice(0, 7)}`
        : `${(mergeBase ?? baseCommit ?? authoredBase).slice(0, 7)}..${(authoredHead ?? 'unavailable').slice(0, 12)}`;

  // Compute lightweight ChangedFilesViewModel[] across resolved repos without reading blobs eagerly (NV3-28)
  const linkedStepsByRepoPath = new Map<string, Array<{ repo: string; guide: string; stepId: string; title: string }>>();
  const addLinkedStep = (r: string, p: string, item: { repo: string; guide: string; stepId: string; title: string }) => {
    const k = `${r}\0${p}`;
    const list = linkedStepsByRepoPath.get(k) ?? [];
    if (!list.some(e => e.repo === item.repo && e.guide === item.guide && e.stepId === item.stepId)) {
      list.push(item);
      linkedStepsByRepoPath.set(k, list);
    }
  };
  for (const ag of analyzedByGuide.values()) {
    for (const step of ag.guide.steps) {
      const targets = step.refs
        ? step.refs
        : (step.content ?? [])
            .filter((i): i is { ref: string | { repo: string; guide: string; ref: string } } => 'ref' in i)
            .map(i => i.ref);
      for (const t of targets) {
        const norm = normalizeRefTarget(ag.guide, t);
        if (!norm.isLocal) continue;
        const rec = ag.refs.get(norm.refId);
        const rawRef = ag.guide.refs?.[norm.refId];
        const bPath = rec?.beforePath ?? (rawRef?.kind === 'file' ? rawRef.before?.path : rawRef?.before?.path ?? rawRef?.path);
        const aPath = rec?.afterPath ?? (rawRef?.kind === 'file' ? rawRef.after?.path : rawRef?.after?.path ?? rawRef?.path);
        const stepInfo = { repo: ag.repo, guide: ag.guideId, stepId: step.id, title: step.title };
        if (aPath) addLinkedStep(ag.repo, aPath, stepInfo);
        if (bPath && bPath !== aPath) addLinkedStep(ag.repo, bPath, stepInfo);
      }
    }
  }

  const unexplainedRepoPaths = new Set<string>();
  for (const u of coverage?.unexplained ?? []) {
    unexplainedRepoPaths.add(`${u.repo}\0${u.path}`);
    if (u.beforePath) unexplainedRepoPaths.add(`${u.repo}\0${u.beforePath}`);
    if (u.afterPath) unexplainedRepoPaths.add(`${u.repo}\0${u.afterPath}`);
  }
  const regeneratedRepoPaths = new Set<string>(regeneratedRecords.map(r => `${r.repo}\0${r.path}`));
  const classifiedRepoPaths = new Set<string>();
  for (const cl of analyzed.classifications ?? []) {
    if (cl.status === 'verified') {
      for (const rg of cl.ranges) classifiedRepoPaths.add(`${cl.repo}\0${rg.path}`);
    }
  }

  const changedFiles: ChangedFileViewModel[] = [];
  const seenChangedKeys = new Set<string>();
  for (const ag of analyzedByRepo.values()) {
    for (const f of ag.diffFiles) {
      const displayPath = f.after?.path ?? f.before?.path ?? '<unknown>';
      const ck = `${ag.repo}\0${displayPath}`;
      if (seenChangedKeys.has(ck)) continue;
      seenChangedKeys.add(ck);

      const isGuideFile = displayPath.endsWith('.newview.yaml');
      let addedLines = 0;
      let removedLines = 0;
      for (const h of f.hunks) {
        addedLines += h.newCount;
        removedLines += h.oldCount;
      }
      const linkedSteps =
        linkedStepsByRepoPath.get(ck) ??
        (f.before?.path ? linkedStepsByRepoPath.get(`${ag.repo}\0${f.before.path}`) : undefined) ??
        [];
      const hasUnexplained =
        unexplainedRepoPaths.has(ck) ||
        Boolean(f.before?.path && unexplainedRepoPaths.has(`${ag.repo}\0${f.before.path}`));
      const isRegen =
        regeneratedRepoPaths.has(ck) ||
        Boolean(f.before?.path && regeneratedRepoPaths.has(`${ag.repo}\0${f.before.path}`));
      const isClassified =
        classifiedRepoPaths.has(ck) ||
        Boolean(f.before?.path && classifiedRepoPaths.has(`${ag.repo}\0${f.before.path}`));

      let coverageStatus: ChangedFileViewModel['coverageStatus'];
      if (isGuideFile) coverageStatus = 'guide';
      else if (isRegen) coverageStatus = 'regenerated';
      else if (hasUnexplained && linkedSteps.length > 0) coverageStatus = 'partial';
      else if (hasUnexplained) coverageStatus = 'unexplained';
      else if (linkedSteps.length > 0) coverageStatus = 'explained';
      else if (isClassified) coverageStatus = 'excluded';
      else coverageStatus = 'explained';

      const isBinary = f.change === 'binary' || f.fileEvents.includes('binary');
      const isNonUtf8 = Boolean(f.nonUtf8Path);
      const localFilePath = !ag.isBare && Boolean(f.after) && !isNonUtf8 ? f.after!.path : undefined;

      changedFiles.push({
        repo: ag.repo,
        path: displayPath,
        ...(f.before?.path ? { beforePath: f.before.path } : {}),
        ...(f.after?.path ? { afterPath: f.after.path } : {}),
        change: f.change,
        fileEvents: [...f.fileEvents],
        addedLines,
        removedLines,
        coverageStatus,
        linkedSteps,
        isGuideFile,
        ...(isBinary ? { isBinary: true } : {}),
        ...(isNonUtf8 ? { isNonUtf8: true } : {}),
        ...(f.diffTooLarge ? { diffTooLarge: true } : {}),
        ...(f.before?.object ? { beforeObject: f.before.object } : {}),
        ...(f.after?.object ? { afterObject: f.after.object } : {}),
        ...(f.before?.mode ? { beforeMode: f.before.mode } : {}),
        ...(f.after?.mode ? { afterMode: f.after.mode } : {}),
        ...(localFilePath ? { localFilePath } : {}),
      });
    }
  }

  // Compute Fork Return state (D7): navigable-only X/Y, auto-hiding once all X/X navigable branches are visited!
  let activeForkReturn: ForkReturnViewModel | undefined;
  const topFork = options.session.peekForkCheckpoint(options.documentUri);
  if (
    topFork &&
    currentMode === 'step' &&
    activeHit &&
    !(activeHit.occ.repo === topFork.repo && activeHit.occ.guide === topFork.guide && activeHit.occ.stepId === topFork.stepId)
  ) {
    const forkGuide = guidesByKey.get(guideKeyOf(topFork.repo, topFork.guide));
    const forkStep = forkGuide?.steps.find(s => s.id === topFork.stepId);
    const rawChoices = forkStep?.branch?.choices ?? [];
    const navigableChoices = rawChoices.filter(c => Boolean(c.to));
    const inlineOutcomeCount = rawChoices.filter(c => !c.to && Boolean(c.outcome)).length;
    const visitedSet = options.session.getVisitedForkChoices(
      options.documentUri,
      topFork.repo,
      topFork.guide,
      topFork.stepId,
    );
    const visitedCount = navigableChoices.filter(c => visitedSet.has(c.id)).length;
    const totalNavigableChoices = navigableChoices.length;

    if (totalNavigableChoices > 0 && visitedCount < totalNavigableChoices && forkGuide) {
      const forkFlow = allNavigableFlows.find(fl => fl.id === (topFork.flowId ?? activeHit.flow.id)) ?? activeHit.flow;
      const unvisitedChoices: ForkReturnViewModel['unvisitedChoices'] = [];
      for (const c of navigableChoices) {
        if (visitedSet.has(c.id) || !c.to) continue;
        const targetRepo = typeof c.to === 'object' ? c.to.repo : forkGuide.repo;
        const targetGuide = typeof c.to === 'object' ? c.to.guide : forkGuide.id;
        const targetStepId = typeof c.to === 'string' ? c.to : c.to.step;
        const targetDoc = guidesByKey.get(guideKeyOf(targetRepo, targetGuide));
        const occIdx = forkFlow.steps.findIndex(
          s => s.repo === targetRepo && s.guide === targetGuide && s.stepId === targetStepId,
        );
        unvisitedChoices.push({
          id: c.id,
          when: c.when,
          to: {
            repo: targetRepo,
            guide: targetGuide,
            step: targetStepId,
            flowId: forkFlow.id,
            ...(occIdx >= 0 ? { occurrenceIndex: occIdx } : {}),
            label: targetDoc?.steps.find(s => s.id === targetStepId)?.title ?? targetStepId,
          },
        });
      }
      activeForkReturn = {
        repo: topFork.repo,
        guide: topFork.guide,
        stepId: topFork.stepId,
        ...(topFork.flowId ? { flowId: topFork.flowId } : {}),
        ...(topFork.occurrenceIndex !== undefined ? { occurrenceIndex: topFork.occurrenceIndex } : {}),
        label: topFork.label,
        visitedCount,
        totalNavigableChoices,
        unvisitedChoices,
        inlineOutcomeCount,
      };
    }
  }

  const canAuthorEdits = Boolean(
    options.isTrusted &&
      !options.isHistoricalReadOnly &&
      !analyzed.openedIsBare &&
      !options.documentUri.startsWith('newview-git://') &&
      !options.documentUri.startsWith('newview-remote://'),
  );

  return {
    viewModel: {
      surface: 'walkthrough',
      isTrusted: options.isTrusted,
      canAuthorEdits,
      documentUri: options.documentUri,
      documentVersion: options.documentVersion,
      isHistoricalReadOnly: Boolean(options.isHistoricalReadOnly),
      loadPhase: analyzed.loadPhase ?? 'full',
      coverageStatus: analyzed.coverageStatus ?? (coverage ? 'ready' : 'unavailable'),
      guideId: guide.id,
      guideTitle: effectiveOriginGuide.title,
      guidePurpose: effectiveOriginGuide.purpose,
      repo: guide.repo,
      originRepo: effectiveOriginGuide.repo,
      originGuideId: effectiveOriginGuide.id,
      ...(multiSeq.enteredViaParticipant ? { enteredViaParticipant: multiSeq.enteredViaParticipant } : {}),
      tags: guide.tags ?? [],
      prNumber: guide.pullRequest?.number ?? effectiveOriginGuide.pullRequest?.number,
      prUrl:
        resolveProviderReviewUrl({
          explicitUrl: guide.pullRequest?.url,
          reviewNumber: guide.pullRequest?.number,
          identity: approvedRepositories[guide.repo] ?? proposedRepositories[guide.repo],
        }) ??
        resolveProviderReviewUrl({
          explicitUrl: effectiveOriginGuide.pullRequest?.url,
          reviewNumber: effectiveOriginGuide.pullRequest?.number,
          identity: approvedRepositories[effectiveOriginGuide.repo] ?? proposedRepositories[effectiveOriginGuide.repo],
        }),
      scopeLabel,
      authoredBase,
      authoredHead,
      comparisonBase: mergeBase ?? baseCommit,
      comparisonHead: isDraft ? undefined : headCommit,
      comparisonFallbackNotice,
      canSwitchCheckout: !options.isHistoricalReadOnly && !isDraft && resolvedCheckouts.some(c => !c.alreadyAtTarget),
      mode: currentMode,
      ...(selectedLocalPlan ? { selectedLocalPlan } : {}),
      diffMode,
      hasPreviousReview,
      sinceLastReviewNotice,
      updatedQueueCount: updatedOccurrences.length,
      focusedBlockId,
      returnTarget: effectiveReturn
        ? { label: effectiveReturn.label, stepId: effectiveReturn.stepId, mode: effectiveReturn.mode }
        : undefined,
      ...(activeForkReturn ? { activeForkReturn } : {}),
      repoLegend,
      participants,
      coordinationDependencies,
      recommendedMergeOrder,
      unresolvedTargets: multiSeq.unresolvedTargets,
      pendingRecovery,
      runningServicesCount: options.runner?.getRunningServiceKeys().length ?? 0,
      localPlans,
      coverage,
      signals: analyzed.signals ?? [],
      signalDismissals: analyzed.signalDismissals ?? [],
      manualExclusions: analyzed.manualExclusions ?? [],
      classifications: analyzed.classifications ?? [],
      changedFiles,
      diagnostics,
      activeStep: activeStepVm,
      walkthroughMap,
      architectureMap,
      contextPreview: activePreview,
      rawGuideSummary: {
        id: guide.id,
        repo: guide.repo,
        title: guide.title,
        purpose: guide.purpose,
      },
    },
    sidebar: {
      repoLegend,
      flows: sidebarFlows,
      viewedCount,
      totalSteps,
    },
    guide,
    // R362: Expose exact `rawProjectId` (undefined if unconfigured) so clones.yaml & ref selections match resolver!
    projectId: analyzed.rawProjectId,
    approvedRepositories,
    proposedRepositories,
    entryStepId: multiSeq.entryStep?.stepId,
    entryFlowId: multiSeq.entryFlowId,
    entryRepo: multiSeq.entryStep?.repo,
    entryGuide: multiSeq.entryStep?.guide,
    updatedOccurrences: updatedOccurrences.map(u => ({
      repo: u.repo,
      guide: u.guide,
      flowId: u.flowId,
      stepId: u.stepId,
      occurrenceIndex: u.occurrenceIndex,
    })),
    participantReturnTarget,
    resolvedCheckouts,
    resolvedPlans,
    hasResolvedGuide: (r: string, g: string) => analyzedByGuide.has(guideKeyOf(r, g)),
    getResolvedGuideCwd: (r: string, g?: string) => {
      if (g) {
        const ag = analyzedByGuide.get(guideKeyOf(r, g));
        if (ag) return ag.cwd;
      }
      return resolvedParticipantCwds[r] ?? planLookupCwds[r];
    },
    findFlowStart,
    getAnalysisForRepo,
    revalidateLocalPlansFresh,
    contextForStep,
    findBlockById,
    registerBlockSnapshots,
    registerRegeneratedSnapshots,
    viewedSnapshotForStep,
  };
}

export { participantRefSelectionKey };

// ---------------------------------------------------------------------------
// Serializable Async Worker Pipeline (`W02`–`W05`, `R2-C2`, `R2-A2`, `NV3-28`)
// ---------------------------------------------------------------------------

export interface SerializedSnapshotDescriptor {
  scheme: 'newview-git' | 'newview-remote';
  project: string;
  alias: string;
  cwd: string;
  commit: string;
  path: string;
  blob: string;
  mode?: string;
  isDraftBytes?: boolean;
  draftText?: string;
  draftBinarySize?: number;
}

export interface SerializedAnalyzedRefRecord
  extends Omit<AnalyzedRefRecord, 'beforeSnap' | 'afterSnap' | 'beforeAllLines' | 'afterAllLines'> {
  beforeAllLines?: string[];
  afterAllLines?: string[];
  beforeLinesIdx?: number;
  afterLinesIdx?: number;
  beforeSnap?: SerializedSnapshotDescriptor;
  afterSnap?: SerializedSnapshotDescriptor;
}

export interface SerializedAnalyzedRegeneratedRecord {
  repo: string;
  path: string;
  change: string;
  rule?: string;
  beforeSnap?: SerializedSnapshotDescriptor;
  afterSnap?: SerializedSnapshotDescriptor;
}

export interface SerializedAnalyzedSingleGuide {
  repo: string;
  guideId: string;
  guide: GuideDoc;
  cwd: string;
  authoredBase: string;
  authoredHead?: string;
  baseCommit?: string;
  mergeBase?: string;
  headCommit?: string;
  comparisonFallbackNotice?: string;
  endpointDiagnostics: Diagnostic[];
  isDraft: boolean;
  isRestrictedDraft: boolean;
  watchedPaths: string[];
  linesPool?: string[][];
  refs: SerializedAnalyzedRefRecord[];
  fingerprints: Array<[string, string]>;
  diffFiles: DiffFileEntry[];
  changedPaths: string[];
  regeneratedRecords: SerializedAnalyzedRegeneratedRecord[];
  hasMissingLocalBlobs?: boolean;
  isBare?: boolean;
}

export interface SerializedAnalyzedGuideSnapshot {
  cacheKey: string;
  openedGuide: GuideDoc;
  effectiveOriginGuide: GuideDoc;
  config: ConfigDoc | null;
  projectId: string;
  rawProjectId?: string;
  approvedRepositories: Record<string, RepositoryIdentity>;
  proposedRepositories: Record<string, RepositoryIdentity>;
  codeCwd?: string;
  authoredBase: string;
  authoredHead?: string;
  baseCommit?: string;
  mergeBase?: string;
  headCommit?: string;
  isIntegratedHistorical?: boolean;
  comparisonFallbackNotice?: string;
  isDraft: boolean;
  isRestrictedDraft: boolean;
  watchedPaths: string[];
  draftSig?: string;
  externalDirsToWatch: string[];
  externalReposSig: string;
  diagnostics: Diagnostic[];
  coverage: CoverageViewModel | null;
  signals?: SignalEvaluationSummary[];
  signalDismissals?: SignalDismissalSummary[];
  manualExclusions?: ManualExclusionSummary[];
  classifications?: ClassificationSummary[];
  openedIsBare?: boolean;
  regeneratedRecords: SerializedAnalyzedRegeneratedRecord[];
  repoLegend: RepoLegendEntry[];
  multiSeq: ResolvedFlowSequence;
  analyzedByGuide: Array<[string, SerializedAnalyzedSingleGuide]>;
  analyzedByRepoKeys: Array<[string, string]>;
  resolvedParticipantCwds: Record<string, string | undefined>;
  planLookupCwds: Record<string, string | undefined>;
  reviewedCommits: Record<string, string | undefined>;
  changedFilesByRepo: Record<string, string[]>;
  resolvedCheckouts: ResolvedCheckoutTarget[];
  resolvedPlans: ResolvedLocalPlanEntry[];
  localPlansResolved?: boolean;
  loadPhase: WalkthroughLoadPhase;
  coverageStatus: 'pending' | 'ready' | 'unavailable';
  fromDiskCache?: boolean;
  guideMatchesCommittedOid?: boolean;
  hasMissingLocalBlobs?: boolean;
}

export interface WalkthroughAnalysisBundle {
  kind: 'diagnostic' | 'analysis';
  loadPhase: WalkthroughLoadPhase;
  coverageStatus: 'pending' | 'ready' | 'unavailable';
  relPath: string;
  sourceHash: string;
  diagnostics: Diagnostic[];
  fromDiskCache?: boolean;
  gitSpawnsUsed: number;
  snapshot?: SerializedAnalyzedGuideSnapshot;
  /** Compact JSON-pointer -> line/column map extracted during Phase 1 parse so Phase 2 skips redundant YAML parsing while preserving diagnostic line numbers. */
  preParsedPointerLocations?: Record<string, { line?: number; column?: number }>;
}

export interface StepResolutionPatch {
  repo: string;
  guideId: string;
  stepId: string;
  refs: SerializedAnalyzedRefRecord[];
  fingerprint: string;
  gitSpawnsUsed: number;
}

function serializeSnapshotDescriptor(
  snap: SnapshotDescriptor | undefined,
): SerializedSnapshotDescriptor | undefined {
  if (!snap) return undefined;
  let draftText = snap.draftText;
  let draftBinarySize = snap.draftBinarySize;
  if (snap.isDraftBytes && draftText === undefined && draftBinarySize === undefined && snap.bytes) {
    const dec = decodeStrictUtf8Text(snap.bytes);
    if (dec.isText) {
      draftText = new TextDecoder('utf-8', { fatal: false }).decode(snap.bytes);
    } else {
      draftBinarySize = snap.bytes.length;
    }
  }
  return {
    scheme: snap.scheme,
    project: snap.project,
    alias: snap.alias,
    cwd: snap.cwd,
    commit: snap.commit,
    path: snap.path,
    blob: snap.blob,
    ...(snap.mode ? { mode: snap.mode } : {}),
    ...(snap.isDraftBytes ? { isDraftBytes: true } : {}),
    ...(draftText !== undefined ? { draftText } : {}),
    ...(draftBinarySize !== undefined ? { draftBinarySize } : {}),
  };
}

function hydrateSnapshotDescriptor(
  snap: SerializedSnapshotDescriptor | undefined,
): SnapshotDescriptor | undefined {
  if (!snap) return undefined;
  return {
    scheme: snap.scheme,
    project: snap.project,
    alias: snap.alias,
    cwd: snap.cwd,
    commit: snap.commit,
    path: snap.path,
    blob: snap.blob,
    ...(snap.mode ? { mode: snap.mode } : {}),
    ...(snap.isDraftBytes ? { isDraftBytes: true } : {}),
    ...(snap.draftText !== undefined ? { draftText: snap.draftText } : {}),
    ...(snap.draftBinarySize !== undefined ? { draftBinarySize: snap.draftBinarySize } : {}),
  };
}

export function serializeAnalyzedSnapshot(snap: AnalyzedGuideSnapshot): SerializedAnalyzedGuideSnapshot {
  const analyzedByGuide: Array<[string, SerializedAnalyzedSingleGuide]> = [];
  for (const [gk, ag] of snap.analyzedByGuide.entries()) {
    const { pool, intern } = createLinesPool();
    const refs: SerializedAnalyzedRefRecord[] = [];
    for (const r of ag.refs.values()) {
      const { beforeAllLines, afterAllLines, beforeSnap, afterSnap, ...rest } = r;
      const beforeKey = beforeSnap?.blob ? `b:${beforeSnap.blob}` : r.beforePath ? `bp:${r.beforePath}:${beforeAllLines.length}` : undefined;
      const afterKey = afterSnap?.blob ? `a:${afterSnap.blob}` : r.afterPath ? `ap:${r.afterPath}:${afterAllLines.length}` : undefined;
      refs.push({
        ...rest,
        beforeLinesIdx: intern(beforeAllLines, beforeKey),
        afterLinesIdx: intern(afterAllLines, afterKey),
        beforeSnap: serializeSnapshotDescriptor(beforeSnap),
        afterSnap: serializeSnapshotDescriptor(afterSnap),
      });
    }
    analyzedByGuide.push([
      gk,
      {
        repo: ag.repo,
        guideId: ag.guideId,
        guide: ag.guide,
        cwd: ag.cwd,
        authoredBase: ag.authoredBase,
        authoredHead: ag.authoredHead,
        baseCommit: ag.baseCommit,
        mergeBase: ag.mergeBase,
        headCommit: ag.headCommit,
        comparisonFallbackNotice: ag.comparisonFallbackNotice,
        endpointDiagnostics: ag.endpointDiagnostics,
        isDraft: ag.isDraft,
        isRestrictedDraft: ag.isRestrictedDraft,
        watchedPaths: ag.watchedPaths,
        linesPool: pool,
        refs,
        fingerprints: [...ag.fingerprints.entries()],
        diffFiles: stripDiffFilesForSerialization(ag.diffFiles),
        changedPaths: [...ag.changedPaths],
        regeneratedRecords: ag.regeneratedRecords.map(rec => ({
          repo: rec.repo,
          path: rec.path,
          change: rec.change,
          ...(rec.rule ? { rule: rec.rule } : {}),
          beforeSnap: serializeSnapshotDescriptor(rec.beforeSnap),
          afterSnap: serializeSnapshotDescriptor(rec.afterSnap),
        })),
        hasMissingLocalBlobs: ag.hasMissingLocalBlobs,
        isBare: ag.isBare,
      },
    ]);
  }

  const analyzedByRepoKeys: Array<[string, string]> = [];
  for (const [repo, ag] of snap.analyzedByRepo.entries()) {
    analyzedByRepoKeys.push([repo, guideKeyOf(ag.repo, ag.guideId)]);
  }

  const changedFilesByRepo: Record<string, string[]> = {};
  for (const [repo, set] of Object.entries(snap.changedFilesByRepo)) {
    changedFilesByRepo[repo] = [...set];
  }

  return {
    cacheKey: snap.cacheKey,
    openedGuide: snap.openedGuide,
    effectiveOriginGuide: snap.effectiveOriginGuide,
    config: snap.config,
    projectId: snap.projectId,
    rawProjectId: snap.rawProjectId,
    approvedRepositories: snap.approvedRepositories,
    proposedRepositories: snap.proposedRepositories,
    codeCwd: snap.codeCwd,
    authoredBase: snap.authoredBase,
    authoredHead: snap.authoredHead,
    baseCommit: snap.baseCommit,
    mergeBase: snap.mergeBase,
    headCommit: snap.headCommit,
    isIntegratedHistorical: snap.isIntegratedHistorical,
    comparisonFallbackNotice: snap.comparisonFallbackNotice,
    isDraft: snap.isDraft,
    isRestrictedDraft: snap.isRestrictedDraft,
    watchedPaths: snap.watchedPaths,
    draftSig: snap.draftSig,
    externalDirsToWatch: snap.externalDirsToWatch,
    externalReposSig: snap.externalReposSig,
    diagnostics: snap.diagnostics,
    coverage: snap.coverage,
    signals: snap.signals,
    signalDismissals: snap.signalDismissals,
    manualExclusions: snap.manualExclusions,
    classifications: snap.classifications,
    openedIsBare: snap.openedIsBare,
    regeneratedRecords: snap.regeneratedRecords.map(rec => ({
      repo: rec.repo,
      path: rec.path,
      change: rec.change,
      ...(rec.rule ? { rule: rec.rule } : {}),
      beforeSnap: serializeSnapshotDescriptor(rec.beforeSnap),
      afterSnap: serializeSnapshotDescriptor(rec.afterSnap),
    })),
    repoLegend: snap.repoLegend,
    multiSeq: snap.multiSeq,
    analyzedByGuide,
    analyzedByRepoKeys,
    resolvedParticipantCwds: snap.resolvedParticipantCwds,
    planLookupCwds: snap.planLookupCwds,
    reviewedCommits: snap.reviewedCommits,
    changedFilesByRepo,
    resolvedCheckouts: snap.resolvedCheckouts,
    resolvedPlans: snap.resolvedPlans,
    localPlansResolved: snap.localPlansResolved,
    loadPhase: snap.loadPhase ?? 'full',
    coverageStatus: snap.coverageStatus ?? (snap.coverage ? 'ready' : 'unavailable'),
    fromDiskCache: snap.fromDiskCache,
    guideMatchesCommittedOid: snap.guideMatchesCommittedOid,
    hasMissingLocalBlobs: snap.hasMissingLocalBlobs,
  };
}

/**
 * Hydrates a serialized Worker snapshot back into an in-memory `AnalyzedGuideSnapshot`
 * without eagerly registering any `SnapshotRegistry` entries (preserving `NV3-28`).
 */
export function hydrateAnalyzedSnapshot(ser: SerializedAnalyzedGuideSnapshot): AnalyzedGuideSnapshot {
  const analyzedByGuide = new Map<string, AnalyzedSingleGuide>();
  for (const [gk, sag] of ser.analyzedByGuide) {
    const pool = sag.linesPool ?? [];
    const refs = new Map<string, AnalyzedRefRecord>();
    for (const r of sag.refs) {
      const { beforeLinesIdx, afterLinesIdx, beforeAllLines, afterAllLines, beforeSnap, afterSnap, ...rest } = r;
      refs.set(r.id, {
        ...rest,
        beforeAllLines:
          beforeAllLines ?? (beforeLinesIdx !== undefined && beforeLinesIdx >= 0 ? (pool[beforeLinesIdx] ?? []) : []),
        afterAllLines:
          afterAllLines ?? (afterLinesIdx !== undefined && afterLinesIdx >= 0 ? (pool[afterLinesIdx] ?? []) : []),
        beforeSnap: hydrateSnapshotDescriptor(beforeSnap),
        afterSnap: hydrateSnapshotDescriptor(afterSnap),
      });
    }
    analyzedByGuide.set(gk, {
      repo: sag.repo,
      guideId: sag.guideId,
      guide: sag.guide,
      cwd: sag.cwd,
      authoredBase: sag.authoredBase,
      authoredHead: sag.authoredHead,
      baseCommit: sag.baseCommit,
      mergeBase: sag.mergeBase,
      headCommit: sag.headCommit,
      comparisonFallbackNotice: sag.comparisonFallbackNotice,
      endpointDiagnostics: sag.endpointDiagnostics,
      isDraft: sag.isDraft,
      isRestrictedDraft: sag.isRestrictedDraft,
      watchedPaths: sag.watchedPaths,
      refs,
      fingerprints: new Map(sag.fingerprints),
      diffFiles: sag.diffFiles,
      changedPaths: new Set(sag.changedPaths),
      regeneratedRecords: sag.regeneratedRecords.map(rec => ({
        repo: rec.repo,
        path: rec.path,
        change: rec.change,
        ...(rec.rule ? { rule: rec.rule } : {}),
        beforeSnap: hydrateSnapshotDescriptor(rec.beforeSnap),
        afterSnap: hydrateSnapshotDescriptor(rec.afterSnap),
      })),
      hasMissingLocalBlobs: sag.hasMissingLocalBlobs,
      isBare: sag.isBare,
    });
  }

  const analyzedByRepo = new Map<string, AnalyzedSingleGuide>();
  for (const [repo, gk] of ser.analyzedByRepoKeys) {
    const ag = analyzedByGuide.get(gk);
    if (ag) analyzedByRepo.set(repo, ag);
  }

  const changedFilesByRepo: Record<string, Set<string>> = {};
  for (const [repo, list] of Object.entries(ser.changedFilesByRepo)) {
    changedFilesByRepo[repo] = new Set(list);
  }

  return {
    cacheKey: ser.cacheKey,
    openedGuide: ser.openedGuide,
    effectiveOriginGuide: ser.effectiveOriginGuide,
    config: ser.config,
    projectId: ser.projectId,
    rawProjectId: ser.rawProjectId,
    approvedRepositories: ser.approvedRepositories,
    proposedRepositories: ser.proposedRepositories,
    codeCwd: ser.codeCwd,
    authoredBase: ser.authoredBase,
    authoredHead: ser.authoredHead,
    baseCommit: ser.baseCommit,
    mergeBase: ser.mergeBase,
    headCommit: ser.headCommit,
    isIntegratedHistorical: ser.isIntegratedHistorical,
    comparisonFallbackNotice: ser.comparisonFallbackNotice,
    isDraft: ser.isDraft,
    isRestrictedDraft: ser.isRestrictedDraft,
    watchedPaths: ser.watchedPaths,
    draftSig: ser.draftSig,
    externalDirsToWatch: ser.externalDirsToWatch,
    externalReposSig: ser.externalReposSig,
    diagnostics: ser.diagnostics,
    coverage: ser.coverage,
    signals: ser.signals,
    signalDismissals: ser.signalDismissals,
    manualExclusions: ser.manualExclusions,
    classifications: ser.classifications,
    openedIsBare: ser.openedIsBare,
    regeneratedRecords: ser.regeneratedRecords.map(rec => ({
      repo: rec.repo,
      path: rec.path,
      change: rec.change,
      ...(rec.rule ? { rule: rec.rule } : {}),
      beforeSnap: hydrateSnapshotDescriptor(rec.beforeSnap),
      afterSnap: hydrateSnapshotDescriptor(rec.afterSnap),
    })),
    repoLegend: ser.repoLegend,
    multiSeq: ser.multiSeq,
    analyzedByGuide,
    analyzedByRepo,
    resolvedParticipantCwds: ser.resolvedParticipantCwds,
    planLookupCwds: ser.planLookupCwds,
    reviewedCommits: ser.reviewedCommits,
    changedFilesByRepo,
    resolvedCheckouts: ser.resolvedCheckouts,
    resolvedPlans: ser.resolvedPlans,
    localPlansResolved: ser.localPlansResolved,
    loadPhase: ser.loadPhase,
    coverageStatus: ser.coverageStatus,
    fromDiskCache: ser.fromDiskCache,
    guideMatchesCommittedOid: ser.guideMatchesCommittedOid,
    hasMissingLocalBlobs: ser.hasMissingLocalBlobs,
  };
}

/**
 * Merges an on-demand `walkthrough.resolveStep` patch from the interactive Worker lane
 * into a hydrated in-memory `AnalyzedGuideSnapshot` without losing existing Phase 1 data.
 */
export function patchAnalyzedSnapshotWithStep(
  snapshot: AnalyzedGuideSnapshot,
  patch: StepResolutionPatch,
): boolean {
  const ag = snapshot.analyzedByGuide.get(guideKeyOf(patch.repo, patch.guideId));
  if (!ag) return false;
  for (const r of patch.refs) {
    const { beforeLinesIdx: _bi, afterLinesIdx: _ai, beforeAllLines, afterAllLines, beforeSnap, afterSnap, ...rest } = r;
    ag.refs.set(r.id, {
      ...rest,
      beforeAllLines: beforeAllLines ?? [],
      afterAllLines: afterAllLines ?? [],
      beforeSnap: hydrateSnapshotDescriptor(beforeSnap),
      afterSnap: hydrateSnapshotDescriptor(afterSnap),
    });
  }
  if (patch.fingerprint) {
    ag.fingerprints.set(patch.stepId, patch.fingerprint);
  }
  return true;
}

export interface BuildWalkthroughBundleOptions {
  cwd: string;
  documentPath?: string;
  guideRelPath?: string;
  source: string;
  baseBranch: string;
  isTrusted: boolean;
  allowExternalFilters?: boolean;
  clonesPath?: string;
  selectedRefs?: Record<string, string>;
  trustedWorkspaceRoots?: string[];
  historicalCommit?: string;
  isHistoricalReadOnly?: boolean;
  phase?: WalkthroughLoadPhase;
  activeStepId?: string;
  mode?: WalkthroughMode;
  useDiskCache?: boolean;
  walkthroughCacheRoot?: string;
  preValidatedGuide?: GuideDoc;
  preValidatedSourceHash?: string;
  preParsedPointerLocations?: Record<string, { line?: number; column?: number }>;
  isCancelled?: () => boolean;
}

function buildInventoryComputedDiffForPhase1(
  cwd: string,
  repo: string,
  effectiveBase: string,
  headCommit: string,
): ComputedDiff {
  const inv = computeTreeInventoryDiff(cwd, effectiveBase, headCommit);
  const files: DiffFileEntry[] = inv.records.map(rec => {
    const beforeMode = rec.oldMode !== '000000' ? (rec.oldMode as '100644' | '100755' | '120000' | '160000') : null;
    const afterMode = rec.newMode !== '000000' ? (rec.newMode as '100644' | '100755' | '120000' | '160000') : null;
    const isAdd = !beforeMode;
    const isDel = !afterMode;
    const isRename = rec.status === 'R' || rec.oldPath !== rec.newPath;
    return {
      repo,
      change: isAdd ? 'add' : isDel ? 'delete' : isRename ? 'rename' : 'edit',
      fileEvents: [],
      ...(rec.renameAmbiguous ? { renameAmbiguous: true } : {}),
      before: beforeMode
        ? { path: rec.oldPath, object: rec.oldOid, mode: beforeMode, lines: [] }
        : null,
      after: afterMode
        ? { path: rec.newPath, object: rec.newOid, mode: afterMode, lines: [] }
        : null,
      hunks: [],
    };
  });
  return {
    scope: { kind: 'commits', base: effectiveBase, head: headCommit },
    files,
    ambiguousRenames: inv.ambiguousRenames,
    unreadableBlobs: [],
    ...(inv.nonUtf8Paths.length > 0 ? { nonUtf8Paths: inv.nonUtf8Paths } : {}),
    ...(inv.renamesUnverified ? { renamesUnverified: true } : {}),
  };
}

/**
 * Async Worker-ready walkthrough analysis pipeline (`W02`–`W06`, `R1-C1`, `R2-C1`, `R2-C2`):
 * - Uses single-pass `parseAndScanV1` (short-circuiting secrets cleanly per Finding #09).
 * - Checks persistent `walkthrough/v1` cache before computing commit diffs or reading blobs.
 * - Uses `GitBatchSession` (`computeCommitDiffAsync` / `readBlobsBatchAsync`) + pure-TS Histogram Diff.
 * - Phase 1 (`phase: 'initial'`) resolves only the active + entry step's refs via inventory diff + targeted batch read.
 * - Phase 2 (`phase: 'full'`) computes full diff, coverage (`runCheck` with `preParsedGuide` + `precomputedDiff`), and persists valid immutable entries.
 */
export async function buildWalkthroughBundleAsync(
  options: BuildWalkthroughBundleOptions,
): Promise<WalkthroughAnalysisBundle> {
  const spawnsBefore = getGitSpawnCount();
  const relPath = (
    options.guideRelPath ??
    (options.documentPath ? relative(options.cwd, options.documentPath) : 'guide.newview.yaml')
  ).replace(/\\/g, '/');
  const sourceHash = createHash('sha256').update(options.source, 'utf8').digest('hex');

  if (options.isCancelled?.()) {
    throw new Error('CANCELLED');
  }

  let guide: GuideDoc;
  let preParsedAst: { doc: ParsedYamlResult['doc']; lineCounter: ParsedYamlResult['lineCounter'] } | undefined;
  let preParsedPointerLocations: Record<string, { line?: number; column?: number }> | undefined;

  if (options.preValidatedGuide && options.preValidatedSourceHash === sourceHash) {
    guide = options.preValidatedGuide;
    preParsedPointerLocations = options.preParsedPointerLocations;
  } else {
    const parseKey = `${relPath}\0${sourceHash}`;
    const cachedParse = getParsedGuideWorkerCache(parseKey);
    if (cachedParse) {
      guide = cachedParse.document;
      preParsedPointerLocations = cachedParse.pointerLocations;
    } else {
      const scanned = parseAndScanV1<GuideDoc>('guide', options.source, { file: relPath });
      if (!scanned.document || scanned.secrets.length > 0) {
        return {
          kind: 'diagnostic',
          loadPhase: 'full',
          coverageStatus: 'unavailable',
          relPath,
          sourceHash,
          diagnostics: scanned.diagnostics,
          gitSpawnsUsed: getGitSpawnCount() - spawnsBefore,
        };
      }
      guide = scanned.document;
      preParsedAst =
        scanned.doc && scanned.lineCounter ? { doc: scanned.doc, lineCounter: scanned.lineCounter } : undefined;
      preParsedPointerLocations = extractGuidePointerLocations(guide, preParsedAst);
      setParsedGuideWorkerCache(parseKey, {
        document: guide,
        pointerLocations: preParsedPointerLocations,
      });
    }
  }
  const phase: WalkthroughLoadPhase = options.phase ?? 'full';
  const useDiskCache = options.useDiskCache !== false;

  // Determine ref subset for Phase 1 fast path (active step + entry step)
  let onlyRefIds: Set<string> | undefined;
  if (phase === 'initial') {
    onlyRefIds = new Set<string>();
    const occ = resolveGuideOccurrences(guide);
    const stepIds = new Set<string>();
    if (options.activeStepId) stepIds.add(options.activeStepId);
    if (occ.entryStepId) stepIds.add(occ.entryStepId);
    else if (guide.steps[0]?.id) stepIds.add(guide.steps[0].id);
    for (const sid of stepIds) {
      for (const rid of collectLocalRefIdsForStep(guide, sid)) {
        onlyRefIds.add(rid);
      }
    }
  }

  // Resolve opened guide preamble ONCE (including `walkthrough/v1` disk cache lookup)
  // so neither Git metadata nor disk cache reads are duplicated inside `buildColdAnalysis`.
  const preamble = resolveOpenedGuidePreamble({
    cwd: options.cwd,
    relPath,
    source: options.source,
    baseBranch: options.baseBranch,
    isTrusted: options.isTrusted,
    guide,
    clonesPath: options.clonesPath,
    historicalCommit: options.historicalCommit,
    isHistoricalReadOnly: options.isHistoricalReadOnly,
    useDiskCache,
    walkthroughCacheRoot: options.walkthroughCacheRoot,
  });

  // Pre-accelerate commit diff & blob reads via persistent async `GitBatchSession`
  // (skipped immediately if `walkthrough/v1` disk cache already hit!).
  let precomputedOpenedDiff: ComputedDiff | null | undefined;
  let preloadedOpenedBlobs: Map<string, Buffer | null> | undefined;

  const { codeCwd, isDraft, headCommit, preEffectiveBaseForCache: effectiveBase } = preamble;
  if (codeCwd && !isDraft && headCommit && effectiveBase && !preamble.cachedPayload && !options.isCancelled?.()) {
    if (phase === 'initial') {
      precomputedOpenedDiff = buildInventoryComputedDiffForPhase1(
        codeCwd,
        guide.repo,
        effectiveBase,
        headCommit,
      );
    } else {
      precomputedOpenedDiff = await computeCommitDiffAsync(
        codeCwd,
        guide.repo,
        effectiveBase,
        headCommit,
      );
    }

    if (options.isCancelled?.()) {
      throw new Error('CANCELLED');
    }

    // Collect all blob OIDs needed for refs (either `onlyRefIds` in Phase 1 or all refs in Phase 2)
    // and fetch them in ONE async `GitBatchSession` call!
    const diffByBefore = new Map<string, DiffFileEntry>();
    const diffByAfter = new Map<string, DiffFileEntry>();
    const renamed = new Map<string, DiffFileEntry>();
    const alreadyLoaded = new Map<string, Buffer | null>();
    for (const f of precomputedOpenedDiff.files) {
      if (f.before) {
        diffByBefore.set(f.before.path, f);
        if (f.before.bytes) alreadyLoaded.set(f.before.object, f.before.bytes);
      }
      if (f.after) {
        diffByAfter.set(f.after.path, f);
        if (f.after.bytes) alreadyLoaded.set(f.after.object, f.after.bytes);
      }
      if (f.before && f.after && f.before.path !== f.after.path) {
        renamed.set(f.before.path, f);
      }
    }

    const refEntries = Object.entries(guide.refs ?? {})
      .filter(([rid]) => !onlyRefIds || onlyRefIds.has(rid))
      .map(([, raw]) => expandRef(guide, raw))
      .filter((e): e is ExpandedTextRef => e.repo === guide.repo && e.kind === 'text');

    const basePathsNeeded = new Set<string>();
    const headPathsNeeded = new Set<string>();
    for (const exp of refEntries) {
      if (exp.before && !diffByBefore.has(exp.before.path)) basePathsNeeded.add(exp.before.path);
      if (exp.after) {
        const tp = diffByAfter.has(exp.after.path)
          ? exp.after.path
          : (renamed.get(exp.after.path)?.after?.path ?? exp.after.path);
        if (!diffByAfter.has(tp)) headPathsNeeded.add(tp);
      }
    }
    const baseTree = lookupTreeEntriesTargeted(codeCwd, effectiveBase, basePathsNeeded);
    const headTree = lookupTreeEntriesTargeted(codeCwd, headCommit, headPathsNeeded);

    const oidsNeeded = new Set<string>();
    for (const exp of refEntries) {
      if (exp.before) {
        const tOid = diffByBefore.get(exp.before.path)?.before?.object ?? baseTree.get(exp.before.path)?.oid;
        if (tOid && !alreadyLoaded.has(tOid)) oidsNeeded.add(tOid);
        if (!alreadyLoaded.has(exp.before.blob)) oidsNeeded.add(exp.before.blob);
      }
      if (exp.after) {
        const tp = diffByAfter.has(exp.after.path)
          ? exp.after.path
          : (renamed.get(exp.after.path)?.after?.path ?? exp.after.path);
        const tOid = diffByAfter.get(tp)?.after?.object ?? headTree.get(tp)?.oid;
        if (tOid && !alreadyLoaded.has(tOid)) oidsNeeded.add(tOid);
        if (!alreadyLoaded.has(exp.after.blob)) oidsNeeded.add(exp.after.blob);
      }
    }

    if (oidsNeeded.size > 0) {
      if (options.isCancelled?.()) throw new Error('CANCELLED');
      const fetched = await readBlobsBatchAsync(codeCwd, oidsNeeded);
      if (options.isCancelled?.()) throw new Error('CANCELLED');
      for (const oid of oidsNeeded) {
        alreadyLoaded.set(oid, fetched.get(oid) ?? null);
      }
    }
    preloadedOpenedBlobs = alreadyLoaded;
  }

  if (options.isCancelled?.()) {
    throw new Error('CANCELLED');
  }

  const analyzed = buildColdAnalysis({
    cwd: options.cwd,
    relPath,
    source: options.source,
    baseBranch: options.baseBranch,
    isTrusted: options.isTrusted,
    allowExternalFilters: options.allowExternalFilters,
    guide,
    preParsedAst,
    preParsedPointerLocations,
    clonesPath: options.clonesPath,
    selectedRefs: options.selectedRefs ?? {},
    trustedWorkspaceRoots: options.trustedWorkspaceRoots,
    historicalCommit: options.historicalCommit,
    isHistoricalReadOnly: options.isHistoricalReadOnly,
    phase,
    onlyRefIds,
    precomputedOpenedDiff,
    preloadedOpenedBlobs,
    preResolvedPreamble: preamble,
    useDiskCache,
    walkthroughCacheRoot: options.walkthroughCacheRoot,
    skipLocalPlans: phase === 'initial' && options.mode !== 'test-locally',
    isCancelled: options.isCancelled,
  });

  return {
    kind: 'analysis',
    loadPhase: analyzed.loadPhase ?? 'full',
    coverageStatus: analyzed.coverageStatus ?? (analyzed.coverage ? 'ready' : 'unavailable'),
    relPath,
    sourceHash,
    diagnostics: analyzed.diagnostics,
    fromDiskCache: analyzed.fromDiskCache,
    gitSpawnsUsed: getGitSpawnCount() - spawnsBefore,
    snapshot: serializeAnalyzedSnapshot(analyzed),
    ...(analyzed.loadPhase === 'initial' && preParsedPointerLocations ? { preParsedPointerLocations } : {}),
  };
}

/**
 * On-demand single-step resolver invoked on the `interactive` Worker lane when a user jumps
 * to a step whose refs have not yet been resolved by Phase 2 (`W03`).
 */
export async function resolveStepInBundleAsync(options: {
  cwd: string;
  guide: GuideDoc;
  baseBranch: string;
  projectId: string;
  isTrusted: boolean;
  allowExternalFilters?: boolean;
  isDraft: boolean;
  headCommit?: string;
  baseCommit?: string;
  mergeBase?: string;
  isIntegratedHistorical?: boolean;
  stepId: string;
  diffFiles?: DiffFileEntry[];
  isCancelled?: () => boolean;
}): Promise<StepResolutionPatch> {
  const spawnsBefore = getGitSpawnCount();
  const onlyRefIds = collectLocalRefIdsForStep(options.guide, options.stepId);
  const effectiveBase = options.mergeBase ?? options.baseCommit;
  const precomputedDiff: ComputedDiff | undefined =
    options.diffFiles && effectiveBase
      ? {
          scope: {
            kind: options.isDraft ? 'worktree' : 'commits',
            base: effectiveBase,
            ...(options.isDraft ? {} : options.headCommit ? { head: options.headCommit } : {}),
          },
          files: options.diffFiles,
          ambiguousRenames: [],
          unreadableBlobs: [],
        }
      : undefined;

  let preloadedBlobs: Map<string, Buffer | null> | undefined;
  if (!options.isDraft && effectiveBase && options.headCommit && onlyRefIds.size > 0) {
    const oids = new Set<string>();
    const diffByBefore = new Map<string, DiffFileEntry>();
    const diffByAfter = new Map<string, DiffFileEntry>();
    for (const f of options.diffFiles ?? []) {
      if (f.before) diffByBefore.set(f.before.path, f);
      if (f.after) diffByAfter.set(f.after.path, f);
    }
    const basePaths = new Set<string>();
    const headPaths = new Set<string>();
    const expanded = [...onlyRefIds]
      .map(id => options.guide.refs?.[id])
      .filter((r): r is NonNullable<typeof r> => Boolean(r))
      .map(r => expandRef(options.guide, r))
      .filter((e): e is ExpandedTextRef => e.repo === options.guide.repo && e.kind === 'text');
    for (const e of expanded) {
      if (e.before && !diffByBefore.has(e.before.path)) basePaths.add(e.before.path);
      if (e.after && !diffByAfter.has(e.after.path)) headPaths.add(e.after.path);
    }
    const baseTree = lookupTreeEntriesTargeted(options.cwd, effectiveBase, basePaths);
    const headTree = lookupTreeEntriesTargeted(options.cwd, options.headCommit, headPaths);
    for (const e of expanded) {
      if (e.before) {
        const oid = diffByBefore.get(e.before.path)?.before?.object ?? baseTree.get(e.before.path)?.oid;
        if (oid) oids.add(oid);
        oids.add(e.before.blob);
      }
      if (e.after) {
        const oid = diffByAfter.get(e.after.path)?.after?.object ?? headTree.get(e.after.path)?.oid;
        if (oid) oids.add(oid);
        oids.add(e.after.blob);
      }
    }
    if (oids.size > 0) {
      if (options.isCancelled?.()) throw new Error('CANCELLED');
      const fetched = await readBlobsBatchAsync(options.cwd, oids);
      if (options.isCancelled?.()) throw new Error('CANCELLED');
      preloadedBlobs = new Map<string, Buffer | null>();
      for (const oid of oids) preloadedBlobs.set(oid, fetched.get(oid) ?? null);
    }
  }

  const single = analyzeSingleGuide({
    cwd: options.cwd,
    guide: options.guide,
    baseBranch: options.baseBranch,
    projectId: options.projectId,
    isTrusted: options.isTrusted,
    allowExternalFilters: options.allowExternalFilters,
    isDraft: options.isDraft,
    headCommit: options.headCommit,
    forcedBaseCommit: options.isIntegratedHistorical ? effectiveBase : undefined,
    isIntegratedHistorical: options.isIntegratedHistorical,
    precomputedDiff,
    preloadedBlobs,
    onlyRefIds,
    skipRegenerated: true,
  });

  const refs: SerializedAnalyzedRefRecord[] = [...single.refs.values()].map(r => ({
    ...r,
    beforeSnap: serializeSnapshotDescriptor(r.beforeSnap),
    afterSnap: serializeSnapshotDescriptor(r.afterSnap),
  }));

  return {
    repo: options.guide.repo,
    guideId: options.guide.id,
    stepId: options.stepId,
    refs,
    fingerprint: single.fingerprints.get(options.stepId) ?? '',
    gitSpawnsUsed: getGitSpawnCount() - spawnsBefore,
  };
}

export interface ExternalParticipantContextInput {
  repo: string;
  guideId: string;
  cwd: string;
  guide: GuideDoc;
  isDraft: boolean;
  headCommit?: string;
  baseCommit?: string;
  mergeBase?: string;
  isIntegratedHistorical?: boolean;
  diffFiles?: DiffFileEntry[];
}

function buildSnippetFromAnalyzedRecord(
  ownerRepo: string,
  refId: string,
  rec: AnalyzedRefRecord | undefined,
  beforeRev: string | undefined,
  afterCommitRevision: string | undefined,
  isDraft: boolean,
): StepCodeSnippet {
  if (!rec) {
    return {
      repo: ownerRepo,
      ref: refId,
      role: 'context',
      path: refId,
      symbol: null,
      before: null,
      after: null,
      unavailable: 'Reference is unavailable.',
    };
  }
  if (rec.expanded.kind === 'file') {
    const fexp = rec.expanded as ExpandedFileRef;
    return {
      repo: fexp.repo,
      ref: refId,
      kind: 'file',
      role: fexp.role,
      change: fexp.change,
      path: fexp.after?.path ?? fexp.before?.path ?? refId,
      symbol: null,
      before: fexp.before
        ? {
            path: fexp.before.path,
            mode: fexp.before.mode,
            object: fexp.before.object,
            ...(beforeRev ? { revision: beforeRev } : {}),
          }
        : null,
      after: fexp.after
        ? {
            path: fexp.after.path,
            mode: fexp.after.mode,
            object: fexp.after.object,
            ...(afterCommitRevision ? { revision: afterCommitRevision } : {}),
            ...(isDraft ? { scope: 'worktree' as const } : {}),
          }
        : null,
      ...(rec.status !== 'verified' ? { unavailable: rec.statusReason ?? rec.status } : {}),
    };
  }
  const texp = rec.expanded as ExpandedTextRef;
  const sideStatus = rec.status === 'verified' ? 'verified' : rec.status;
  return {
    repo: texp.repo,
    ref: refId,
    kind: 'text',
    role: texp.role,
    path: rec.afterPath ?? rec.beforePath ?? refId,
    symbol: texp.after?.symbol ?? texp.before?.symbol ?? null,
    before: texp.before
      ? buildTextSideSnippetFromResolution({
          status: rec.beforeRange && rec.status === 'verified' ? 'verified' : sideStatus,
          path: rec.beforePath ?? texp.before.path,
          ...(beforeRev ? { revision: beforeRev, scope: 'commits' as const } : {}),
          symbol: texp.before.symbol ?? null,
          lines: rec.beforeRange ?? undefined,
          selectedLines: rec.beforeSelectedLines,
          reason: rec.statusReason ?? `Selection is ${sideStatus}.`,
        })
      : null,
    after: texp.after
      ? buildTextSideSnippetFromResolution({
          status: rec.afterRange && rec.status === 'verified' ? 'verified' : sideStatus,
          path: rec.afterPath ?? texp.after.path,
          ...(afterCommitRevision
            ? { revision: afterCommitRevision, scope: 'commits' as const }
            : isDraft
              ? { scope: 'worktree' as const }
              : {}),
          symbol: texp.after.symbol ?? null,
          lines: rec.afterRange ?? undefined,
          selectedLines: rec.afterSelectedLines,
          reason: rec.statusReason ?? `Selection is ${sideStatus}.`,
        })
      : null,
    ...(rec.status !== 'verified' ? { unavailable: rec.statusReason ?? rec.status } : {}),
  };
}

/**
 * Computes a `ContextPreviewModel` for a step on demand (used by the interactive Worker lane),
 * resolving both local refs and cross-repo foreign step blocks (`R377`).
 */
export async function contextForStepInBundleAsync(options: {
  cwd: string;
  guide: GuideDoc;
  baseBranch: string;
  projectId: string;
  isTrusted: boolean;
  allowExternalFilters?: boolean;
  isRepoTrusted?: (cwd: string) => boolean;
  isRepoFilterTrusted?: (cwd: string) => boolean;
  clonesPath?: string;
  selectedRefs?: Record<string, string>;
  siblingRepoRoots?: Record<string, string>;
  externalParticipants?: ExternalParticipantContextInput[];
  isDraft: boolean;
  headCommit?: string;
  baseCommit?: string;
  mergeBase?: string;
  isIntegratedHistorical?: boolean;
  stepId: string;
  documentVersion: number;
  diffFiles?: DiffFileEntry[];
  isCancelled?: () => boolean;
}): Promise<ContextPreviewModel | null> {
  const step = options.guide.steps.find(s => s.id === options.stepId);
  if (!step) return null;
  const patch = await resolveStepInBundleAsync(options);
  const refMap = new Map<string, AnalyzedRefRecord>();
  for (const r of patch.refs) {
    const { beforeLinesIdx: _bi, afterLinesIdx: _ai, beforeAllLines, afterAllLines, beforeSnap, afterSnap, ...rest } = r;
    refMap.set(r.id, {
      ...rest,
      beforeAllLines: beforeAllLines ?? [],
      afterAllLines: afterAllLines ?? [],
      beforeSnap: hydrateSnapshotDescriptor(beforeSnap),
      afterSnap: hydrateSnapshotDescriptor(afterSnap),
    });
  }
  const beforeRev = options.mergeBase ?? options.baseCommit;
  const afterCommitRevision = options.isDraft ? undefined : options.headCommit;
  const readSnippet = (refId: string): StepCodeSnippet =>
    buildSnippetFromAnalyzedRecord(
      options.guide.repo,
      refId,
      refMap.get(refId),
      beforeRev,
      afterCommitRevision,
      options.isDraft,
    );

  // Pre-resolve any foreign cross-repo step blocks referenced by `step` (`R377`).
  const rawTargets = step.refs
    ? step.refs
    : (step.content ?? [])
        .filter((item): item is { ref: string | { repo: string; guide: string; ref: string } } => 'ref' in item)
        .map(item => item.ref);
  const foreignByGuide = new Map<string, { repo: string; guideId: string; refIds: Set<string> }>();
  for (const target of rawTargets) {
    if (
      typeof target === 'object' &&
      !(target.repo === options.guide.repo && target.guide === options.guide.id)
    ) {
      const gk = `${target.repo}\0${target.guide}`;
      let entry = foreignByGuide.get(gk);
      if (!entry) {
        entry = { repo: target.repo, guideId: target.guide, refIds: new Set() };
        foreignByGuide.set(gk, entry);
      }
      entry.refIds.add(target.ref);
    }
  }

  const externalSnippets = new Map<string, StepCodeSnippet>();
  if (foreignByGuide.size > 0) {
    const clones = safeLoadClonesFile(options.clonesPath).clones;
    for (const fg of foreignByGuide.values()) {
      let extInput = options.externalParticipants?.find(
        p => p.repo === fg.repo && p.guideId === fg.guideId,
      );
      if (!extInput) {
        const extCwd =
          options.siblingRepoRoots?.[fg.repo] ??
          resolveClonePath(clones, options.projectId, fg.repo);
        if (extCwd && existsSync(extCwd)) {
          const candidates = discoverLocalParticipantGuide(extCwd, fg.guideId, {
            expectedRepo: fg.repo,
            expectedChangeId: options.guide.changeId,
          });
          const selKey = participantRefSelectionKey(options.projectId, options.guide.id, fg.repo, fg.guideId);
          const selectedRef = options.selectedRefs?.[selKey];
          const chosen =
            selectedRef && candidates.length > 1
              ? candidates.find(c => c.codeRevision === selectedRef || c.refs?.includes(selectedRef))
              : candidates.length === 1
                ? candidates[0]
                : undefined;
          if (
            chosen?.guide &&
            chosen.codeRevision &&
            !chosen.duplicatePaths?.length &&
            !chosen.secretFindings?.length &&
            !chosen.unreadableTree
          ) {
            const extBase = resolveCommit(extCwd, chosen.guide.comparison.base) ?? undefined;
            const extMergeBase =
              extBase && chosen.codeRevision
                ? resolveMergeBase(extCwd, extBase, chosen.codeRevision).unique ?? extBase
                : extBase;
            extInput = {
              repo: fg.repo,
              guideId: fg.guideId,
              cwd: extCwd,
              guide: chosen.guide,
              isDraft: false,
              headCommit: chosen.codeRevision,
              baseCommit: extBase,
              mergeBase: extMergeBase,
            };
          }
        }
      }

      if (extInput) {
        const validRefIds = [...fg.refIds].filter(id => Boolean(extInput!.guide.refs?.[id]));
        if (validRefIds.length > 0) {
          const syntheticGuide: GuideDoc = {
            ...extInput.guide,
            steps: [{ id: '__ext_ctx__', title: 'External context', refs: validRefIds }],
          };
          const extPatch = await resolveStepInBundleAsync({
            cwd: extInput.cwd,
            guide: syntheticGuide,
            baseBranch: options.baseBranch,
            projectId: options.projectId,
            isTrusted: options.isRepoTrusted ? options.isRepoTrusted(extInput.cwd) : options.isTrusted,
            allowExternalFilters: options.isRepoFilterTrusted
              ? options.isRepoFilterTrusted(extInput.cwd)
              : options.allowExternalFilters,
            isDraft: extInput.isDraft,
            headCommit: extInput.headCommit,
            baseCommit: extInput.baseCommit,
            mergeBase: extInput.mergeBase,
            isIntegratedHistorical: extInput.isIntegratedHistorical,
            stepId: '__ext_ctx__',
            diffFiles: extInput.diffFiles,
            isCancelled: options.isCancelled,
          });
          const extBeforeRev = extInput.mergeBase ?? extInput.baseCommit;
          const extAfterRev = extInput.isDraft ? undefined : extInput.headCommit;
          for (const r of extPatch.refs) {
            const {
              beforeLinesIdx: _bi,
              afterLinesIdx: _ai,
              beforeAllLines,
              afterAllLines,
              beforeSnap,
              afterSnap,
              ...rest
            } = r;
            const hydratedRec: AnalyzedRefRecord = {
              ...rest,
              beforeAllLines: beforeAllLines ?? [],
              afterAllLines: afterAllLines ?? [],
              beforeSnap: hydrateSnapshotDescriptor(beforeSnap),
              afterSnap: hydrateSnapshotDescriptor(afterSnap),
            };
            externalSnippets.set(
              `${fg.repo}\0${fg.guideId}\0${r.id}`,
              buildSnippetFromAnalyzedRecord(
                extInput.guide.repo,
                r.id,
                hydratedRec,
                extBeforeRev,
                extAfterRev,
                extInput.isDraft,
              ),
            );
          }
        }
      }
    }
  }

  const readExternalSnippet = (target: { repo: string; guide: string; ref: string }): StepCodeSnippet => {
    const key = `${target.repo}\0${target.guide}\0${target.ref}`;
    const hit = externalSnippets.get(key);
    if (hit) return hit;
    return {
      repo: target.repo,
      ref: target.ref,
      role: 'context',
      path: `${target.repo}/${target.guide}#${target.ref}`,
      symbol: null,
      before: null,
      after: null,
      unavailable: `Referenced block "${target.repo}/${target.guide}#${target.ref}" is unavailable locally.`,
    };
  };

  const payload = buildStepContextPayload(options.guide, step, readSnippet, readExternalSnippet);
  const encoded = encodeContextCandidates(payload);
  const payloadId = createHash('sha256')
    .update(`${encoded.yaml}\0${encoded.toon}`, 'utf8')
    .digest('hex')
    .slice(0, 16);

  return {
    stepId: options.stepId,
    stepTitle: step.title,
    repo: options.guide.repo,
    guide: options.guide.id,
    documentVersion: options.documentVersion,
    payloadId,
    tokenizer: encoded.tokenizer,
    counts: encoded.counts,
    fewest: encoded.fewest,
    yaml: encoded.yaml,
    toon: encoded.toon,
    ...(encoded.unavailable ? { unavailable: encoded.unavailable } : {}),
  };
}

/**
 * Host-side fast projection (< 2 ms) from a Worker `WalkthroughAnalysisBundle` or already-hydrated
 * `AnalyzedGuideSnapshot`. Guarantees lazy `SnapshotRegistry` materialization (`NV3-28`).
 */
export function projectWalkthroughFromBundle(options: {
  bundle?: WalkthroughAnalysisBundle;
  hydratedAnalysis?: AnalyzedGuideSnapshot;
  cwd: string;
  documentUri: string;
  documentPath: string;
  guideRelPath?: string;
  documentVersion: number;
  source: string;
  baseBranch: string;
  isTrusted: boolean;
  isHistoricalReadOnly?: boolean;
  historicalCommit?: string;
  clonesPath?: string;
  trustedWorkspaceRoots?: string[];
  runner?: LocalTestRunner;
  recoveryJournalPath?: string;
  revalidateLocalPlans?: boolean;
  session: ReviewSessionState;
  snapshots?: SnapshotRegistry;
}): ReturnType<typeof buildWalkthroughViewModel> {
  if (options.bundle?.kind === 'diagnostic') {
    const pendingJournal = loadPendingRecoveryJournal(options.recoveryJournalPath);
    const pendingRecovery: PendingRecoverySummary | null = pendingJournal
      ? {
          operationId: pendingJournal.operationId,
          createdAt: pendingJournal.createdAt,
          entries: pendingJournal.entries.map(e => ({
            alias: e.alias,
            originalBranch: e.originalBranch,
            originalHead: e.originalHead,
            targetRef: e.targetRef,
            hasStash: Boolean(e.stashOid),
            phase: e.phase,
          })),
        }
      : null;
    return {
      viewModel: {
        surface: 'walkthrough',
        isTrusted: options.isTrusted,
        canAuthorEdits: false,
        documentUri: options.documentUri,
        documentVersion: options.documentVersion,
        isHistoricalReadOnly: Boolean(options.isHistoricalReadOnly),
        loadPhase: 'full',
        coverageStatus: 'unavailable',
        guideId: null,
        guideTitle: options.bundle.relPath,
        guidePurpose: 'Fix the validation diagnostics below to view this walkthrough.',
        repo: 'unknown',
        tags: [],
        scopeLabel: 'Validation failed',
        canSwitchCheckout: false,
        mode: 'intro',
        diffMode: 'full',
        hasPreviousReview: false,
        updatedQueueCount: 0,
        repoLegend: [],
        participants: [],
        coordinationDependencies: [],
        recommendedMergeOrder: [],
        unresolvedTargets: [],
        pendingRecovery,
        runningServicesCount: options.runner?.getRunningServiceKeys().length ?? 0,
        localPlans: [],
        coverage: null,
        signals: [],
        signalDismissals: [],
        manualExclusions: [],
        classifications: [],
        changedFiles: [],
        diagnostics: options.bundle.diagnostics,
        activeStep: null,
        walkthroughMap: { flows: [], nodes: [], edges: [], laneCount: 1 },
        architectureMap: null,
        contextPreview: null,
      },
      sidebar: { repoLegend: [], flows: [], viewedCount: 0, totalSteps: 0 },
      updatedOccurrences: [],
      resolvedCheckouts: [],
      resolvedPlans: [],
      hasResolvedGuide: () => false,
      getResolvedGuideCwd: () => undefined,
      findFlowStart: () => null,
      getAnalysisForRepo: () => null,
      revalidateLocalPlansFresh: () => [],
      contextForStep: () => null,
      findBlockById: () => undefined,
      registerBlockSnapshots: () => ({}),
      registerRegeneratedSnapshots: () => ({}),
      viewedSnapshotForStep: () => null,
    };
  }

  const hydrated =
    options.hydratedAnalysis ??
    (options.bundle?.snapshot ? hydrateAnalyzedSnapshot(options.bundle.snapshot) : undefined);

  return buildWalkthroughViewModel({
    cwd: options.cwd,
    documentUri: options.documentUri,
    documentPath: options.documentPath,
    guideRelPath: options.guideRelPath ?? options.bundle?.relPath,
    documentVersion: options.documentVersion,
    source: options.source,
    baseBranch: options.baseBranch,
    isTrusted: options.isTrusted,
    isHistoricalReadOnly: options.isHistoricalReadOnly,
    historicalCommit: options.historicalCommit,
    clonesPath: options.clonesPath,
    trustedWorkspaceRoots: options.trustedWorkspaceRoots,
    runner: options.runner,
    recoveryJournalPath: options.recoveryJournalPath,
    revalidateLocalPlans: options.revalidateLocalPlans,
    precomputedAnalysis: hydrated,
    session: options.session,
    snapshots: options.snapshots,
  });
}
