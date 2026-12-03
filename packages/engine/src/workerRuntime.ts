import { parentPort, workerData } from 'node:worker_threads';
import {
  canonicalizeFsPath,
  parseAndScanV1,
  type GuideDoc,
} from '@newview/core';
import {
  disposeAllGitBatchSessions,
  getGitSpawnCount,
  resolveTargetBranchInfo,
  setConfiguredGitBinary,
  type DiffFileEntry,
} from '@newview/git';
import {
  buildIndexGeneration,
  clearIndexQuerySessionCache,
  defaultIndexCacheRoot,
  partitionDirForRepo,
  resolveCanonicalRepoIdentity,
  selectPublishedGenerationCandidates,
  type IndexQueryHit,
} from '@newview/index';
import type { CodeBlockViewModel, ContextPreviewModel, HostRuntimeConfig, WalkthroughMode } from './protocol.js';
import { queryFederatedRelatedDecisions } from './federatedIndex.js';
import {
  buildWalkthroughBundleAsync,
  clearWalkthroughWorkerMemoryCaches,
  contextForStepInBundleAsync,
  isDirWithinRoots,
  loadChangedFileDiffAsync,
  resolveStepInBundleAsync,
  type BuildWalkthroughBundleOptions,
  type ExternalParticipantContextInput,
  type StepResolutionPatch,
  type WalkthroughAnalysisBundle,
} from './walkthroughModel.js';

export type WorkerLane = 'interactive' | 'background';

export interface WorkerBootstrapData {
  lane: WorkerLane;
  cancelBuffer?: SharedArrayBuffer;
  initialConfig?: HostRuntimeConfig;
}

export interface WalkthroughRpcParams {
  cwd: string;
  documentPath?: string;
  guideRelPath?: string;
  source: string;
  baseBranch?: string;
  selectedRefs?: Record<string, string>;
  historicalCommit?: string;
  isHistoricalReadOnly?: boolean;
  activeStepId?: string;
  mode?: WalkthroughMode;
  useDiskCache?: boolean;
  walkthroughCacheRoot?: string;
  /** Optional Phase 1-validated GuideDoc forwarded by trusted host into Phase 2 (requires matching sourceHash). */
  preValidatedGuide?: GuideDoc;
  preValidatedSourceHash?: string;
  preParsedPointerLocations?: Record<string, { line?: number; column?: number }>;
}

export interface LoadChangedFileDiffRpcParams {
  cwd: string;
  repo: string;
  path: string;
  isDraft: boolean;
  diffFiles: DiffFileEntry[];
}

export interface ResolveStepRpcParams {
  cwd: string;
  guide: GuideDoc;
  baseBranch?: string;
  projectId: string;
  isDraft: boolean;
  headCommit?: string;
  baseCommit?: string;
  mergeBase?: string;
  isIntegratedHistorical?: boolean;
  stepId: string;
  diffFiles?: DiffFileEntry[];
}

export interface ContextForStepRpcParams extends ResolveStepRpcParams {
  documentVersion: number;
  clonesPath?: string;
  selectedRefs?: Record<string, string>;
  siblingRepoRoots?: Record<string, string>;
  externalParticipants?: ExternalParticipantContextInput[];
}

export interface IndexBuildRepoTarget {
  alias: string;
  cwd: string;
  headRef?: string;
}

export interface IndexBuildRpcParams {
  repos: IndexBuildRepoTarget[];
  projectId?: string;
  cacheRoot?: string;
}

export interface IndexBuildRepoResult {
  repo: string;
  guides: number;
  tip: string;
  error?: string;
}

export interface IndexQueryRepoTarget {
  path: string;
  alias: string;
  spaceName?: string;
}

export interface IndexQueryRpcParams {
  repos: IndexQueryRepoTarget[];
  text?: string;
  path?: string;
  symbol?: string;
  tag?: string;
  line?: number;
  baseBranch?: string;
  clonesPath?: string;
  cacheRoot?: string;
}

export interface IndexQueryRepoResult {
  workspaceRoot: string;
  alias: string;
  spaceName?: string;
  indexed: boolean;
  indexedCanonicalPaths: string[];
  repoCwdsByAlias: Record<string, string>;
  matches: IndexQueryHit[];
  error?: string;
}

export interface IndexQueryRpcResult {
  repos: IndexQueryRepoResult[];
}

export interface ValidateGuideRpcParams {
  source: string;
  file?: string;
}

export type WorkerRequest =
  | { id: number; cancelGen: number; op: 'ping' }
  | { id: number; cancelGen: number; op: 'updateHostConfig'; config: HostRuntimeConfig }
  | { id: number; cancelGen: number; op: 'shutdown' }
  | { id: number; cancelGen: number; opCancelSlot?: number; opCancelGen?: number; op: 'walkthrough.phase1'; params: WalkthroughRpcParams }
  | { id: number; cancelGen: number; opCancelSlot?: number; opCancelGen?: number; op: 'walkthrough.phase2'; params: WalkthroughRpcParams }
  | { id: number; cancelGen: number; opCancelSlot?: number; opCancelGen?: number; op: 'walkthrough.resolveStep'; params: ResolveStepRpcParams }
  | { id: number; cancelGen: number; opCancelSlot?: number; opCancelGen?: number; op: 'walkthrough.contextForStep'; params: ContextForStepRpcParams }
  | { id: number; cancelGen: number; opCancelSlot?: number; opCancelGen?: number; op: 'walkthrough.loadChangedFileDiff'; params: LoadChangedFileDiffRpcParams }
  | { id: number; cancelGen: number; op: 'walkthrough.clearMemoryCache' }
  | { id: number; cancelGen: number; opCancelSlot?: number; opCancelGen?: number; op: 'index.build'; params: IndexBuildRpcParams }
  | { id: number; cancelGen: number; opCancelSlot?: number; opCancelGen?: number; op: 'index.query'; params: IndexQueryRpcParams }
  | { id: number; cancelGen: number; op: 'validateGuide'; params: ValidateGuideRpcParams };

export type WorkerResponse =
  | {
      id: number;
      ok: true;
      configEpoch: number;
      gitSpawnsUsed: number;
      result: unknown;
    }
  | {
      id: number;
      ok: false;
      configEpoch: number;
      cancelled?: boolean;
      error: string;
    };

export const DEFAULT_HOST_RUNTIME_CONFIG: HostRuntimeConfig = {
  gitBinaryPath: null,
  isTrusted: true,
  clonesPath: undefined,
  baseBranch: 'main',
  trustedFilterRepos: [],
  trustedWorkspaceRoots: [],
  configEpoch: 0,
};

function yieldToEventLoop(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve));
}

/**
 * Starts the 2-lane Newview Worker Runtime inside a `worker_threads` Worker (`V03`, `V05`, `R2-A4`).
 * Supports `SharedArrayBuffer` (`Int32Array`) cooperative cancellation, persistent `GitBatchSession`
 * reuse across RPCs, synchronized `HostRuntimeConfig`, and clean `shutdown` disposing child `git` processes.
 */
export function startNewviewWorkerRuntime(): void {
  const port = parentPort;
  if (!port) {
    throw new Error('startNewviewWorkerRuntime() must be executed inside a worker_threads Worker.');
  }

  const bootstrap = (workerData ?? {}) as WorkerBootstrapData;
  const lane: WorkerLane = bootstrap.lane ?? 'interactive';
  const cancelView = bootstrap.cancelBuffer ? new Int32Array(bootstrap.cancelBuffer) : null;

  let hostConfig: HostRuntimeConfig = {
    ...DEFAULT_HOST_RUNTIME_CONFIG,
    ...(bootstrap.initialConfig ?? {}),
  };
  let trustedFilterRepoSet = new Set(hostConfig.trustedFilterRepos.map(p => canonicalizeFsPath(p)));
  if (hostConfig.gitBinaryPath !== undefined) {
    setConfiguredGitBinary(hostConfig.gitBinaryPath);
  }

  let shuttingDown = false;

  const isCancelled = (expectedCancelGen: number, opSlot?: number, expectedOpGen?: number): boolean => {
    if (shuttingDown) return true;
    if (!cancelView) return false;
    if (Atomics.load(cancelView, 1) !== 0) return true;
    if (Atomics.load(cancelView, 0) !== expectedCancelGen) return true;
    if (
      opSlot !== undefined &&
      expectedOpGen !== undefined &&
      cancelView.length >= 4 &&
      opSlot < cancelView.length &&
      Atomics.load(cancelView, opSlot) !== expectedOpGen
    ) {
      return true;
    }
    return false;
  };

  // Per-repo trust isolation (H5): trusting Repo A never grants worktree/filter trust to untrusted Repo B!
  const isRepoTrusted = (cwd: string): boolean =>
    Boolean(hostConfig.isTrusted && isDirWithinRoots(cwd, hostConfig.trustedWorkspaceRoots));

  const isRepoFilterTrusted = (cwd: string): boolean =>
    Boolean(isRepoTrusted(cwd) && trustedFilterRepoSet.has(canonicalizeFsPath(cwd)));

  const handleRequest = async (req: WorkerRequest): Promise<void> => {
    const spawnsBefore = getGitSpawnCount();

    const replyOk = (result: unknown) => {
      const msg: WorkerResponse = {
        id: req.id,
        ok: true,
        configEpoch: hostConfig.configEpoch,
        gitSpawnsUsed: getGitSpawnCount() - spawnsBefore,
        result,
      };
      port.postMessage(msg);
    };

    const replyErr = (err: unknown, cancelled = false) => {
      const msg: WorkerResponse = {
        id: req.id,
        ok: false,
        configEpoch: hostConfig.configEpoch,
        ...(cancelled ? { cancelled: true } : {}),
        error: err instanceof Error ? err.message : String(err),
      };
      port.postMessage(msg);
    };

    try {
      if (req.op === 'ping') {
        replyOk({ lane, pid: process.pid, configEpoch: hostConfig.configEpoch });
        return;
      }

      if (req.op === 'updateHostConfig') {
        const prevGit = hostConfig.gitBinaryPath;
        hostConfig = { ...req.config };
        trustedFilterRepoSet = new Set(hostConfig.trustedFilterRepos.map(p => canonicalizeFsPath(p)));
        if (prevGit !== hostConfig.gitBinaryPath) {
          setConfiguredGitBinary(hostConfig.gitBinaryPath);
        }
        replyOk({ configEpoch: hostConfig.configEpoch });
        return;
      }

      if (req.op === 'shutdown') {
        shuttingDown = true;
        disposeAllGitBatchSessions();
        replyOk({ shutdown: true });
        return;
      }

      const reqOpSlot = 'opCancelSlot' in req ? req.opCancelSlot : undefined;
      const reqOpGen = 'opCancelGen' in req ? req.opCancelGen : undefined;
      if (isCancelled(req.cancelGen, reqOpSlot, reqOpGen)) {
        replyErr('Request cancelled', true);
        return;
      }

      switch (req.op) {
        case 'walkthrough.clearMemoryCache': {
          clearWalkthroughWorkerMemoryCaches();
          clearIndexQuerySessionCache();
          replyOk({ cleared: true });
          return;
        }

        case 'walkthrough.phase1':
        case 'walkthrough.phase2': {
          const p = req.params;
          const checkCancelled = () => isCancelled(req.cancelGen, req.opCancelSlot, req.opCancelGen);
          if (checkCancelled()) {
            replyErr('Request cancelled', true);
            return;
          }
          const opts: BuildWalkthroughBundleOptions = {
            cwd: p.cwd,
            documentPath: p.documentPath,
            guideRelPath: p.guideRelPath,
            source: p.source,
            baseBranch: p.baseBranch ?? hostConfig.baseBranch,
            isTrusted: isRepoTrusted(p.cwd),
            allowExternalFilters: isRepoFilterTrusted(p.cwd),
            clonesPath: hostConfig.clonesPath,
            selectedRefs: p.selectedRefs,
            trustedWorkspaceRoots: hostConfig.trustedWorkspaceRoots,
            historicalCommit: p.historicalCommit,
            isHistoricalReadOnly: p.isHistoricalReadOnly,
            phase: req.op === 'walkthrough.phase1' ? 'initial' : 'full',
            activeStepId: p.activeStepId,
            mode: p.mode,
            useDiskCache: p.useDiskCache,
            walkthroughCacheRoot: p.walkthroughCacheRoot,
            ...(p.preValidatedGuide && p.preValidatedSourceHash
              ? {
                  preValidatedGuide: p.preValidatedGuide,
                  preValidatedSourceHash: p.preValidatedSourceHash,
                  ...(p.preParsedPointerLocations ? { preParsedPointerLocations: p.preParsedPointerLocations } : {}),
                }
              : {}),
            isCancelled: checkCancelled,
          };
          const bundle: WalkthroughAnalysisBundle = await buildWalkthroughBundleAsync(opts);
          if (checkCancelled()) {
            replyErr('Request cancelled', true);
            return;
          }
          replyOk(bundle);
          return;
        }

        case 'walkthrough.resolveStep': {
          const p = req.params;
          const checkCancelled = () => isCancelled(req.cancelGen, req.opCancelSlot, req.opCancelGen);
          const patch: StepResolutionPatch = await resolveStepInBundleAsync({
            cwd: p.cwd,
            guide: p.guide,
            baseBranch: p.baseBranch ?? hostConfig.baseBranch,
            projectId: p.projectId,
            isTrusted: isRepoTrusted(p.cwd),
            allowExternalFilters: isRepoFilterTrusted(p.cwd),
            isDraft: p.isDraft,
            headCommit: p.headCommit,
            baseCommit: p.baseCommit,
            mergeBase: p.mergeBase,
            isIntegratedHistorical: p.isIntegratedHistorical,
            stepId: p.stepId,
            diffFiles: p.diffFiles,
            isCancelled: checkCancelled,
          });
          if (checkCancelled()) {
            replyErr('Request cancelled', true);
            return;
          }
          replyOk(patch);
          return;
        }

        case 'walkthrough.contextForStep': {
          const p = req.params;
          const checkCancelled = () => isCancelled(req.cancelGen, req.opCancelSlot, req.opCancelGen);
          const preview: ContextPreviewModel | null = await contextForStepInBundleAsync({
            cwd: p.cwd,
            guide: p.guide,
            baseBranch: p.baseBranch ?? hostConfig.baseBranch,
            projectId: p.projectId,
            isTrusted: isRepoTrusted(p.cwd),
            allowExternalFilters: isRepoFilterTrusted(p.cwd),
            isRepoTrusted,
            isRepoFilterTrusted,
            clonesPath: p.clonesPath ?? hostConfig.clonesPath,
            selectedRefs: p.selectedRefs,
            siblingRepoRoots: p.siblingRepoRoots,
            externalParticipants: p.externalParticipants,
            isDraft: p.isDraft,
            headCommit: p.headCommit,
            baseCommit: p.baseCommit,
            mergeBase: p.mergeBase,
            isIntegratedHistorical: p.isIntegratedHistorical,
            stepId: p.stepId,
            documentVersion: p.documentVersion,
            diffFiles: p.diffFiles,
            isCancelled: checkCancelled,
          });
          if (checkCancelled()) {
            replyErr('Request cancelled', true);
            return;
          }
          replyOk(preview);
          return;
        }

        case 'walkthrough.loadChangedFileDiff': {
          const p = req.params;
          const checkCancelled = () => isCancelled(req.cancelGen, req.opCancelSlot, req.opCancelGen);
          const block: CodeBlockViewModel = await loadChangedFileDiffAsync({
            cwd: p.cwd,
            repo: p.repo,
            path: p.path,
            isDraft: p.isDraft,
            isTrusted: isRepoTrusted(p.cwd),
            allowExternalFilters: isRepoFilterTrusted(p.cwd),
            diffFiles: p.diffFiles,
            isCancelled: checkCancelled,
          });
          if (checkCancelled()) {
            replyErr('Request cancelled', true);
            return;
          }
          replyOk(block);
          return;
        }

        case 'index.build': {
          const p = req.params;
          const checkCancelled = () => isCancelled(req.cancelGen, req.opCancelSlot, req.opCancelGen);
          const results: IndexBuildRepoResult[] = [];
          for (const repo of p.repos ?? []) {
            if (checkCancelled()) {
              replyErr('Request cancelled', true);
              return;
            }
            try {
              const built = buildIndexGeneration({
                cwd: repo.cwd,
                repoAlias: repo.alias,
                headRef: repo.headRef ?? 'HEAD',
                projectId: p.projectId,
                cacheRoot: p.cacheRoot,
              });
              results.push({
                repo: built.manifest.storageAlias,
                guides: built.manifest.guideCount,
                tip: built.manifest.tip,
              });
            } catch (err) {
              results.push({
                repo: repo.alias,
                guides: 0,
                tip: '',
                error: (err as Error).message,
              });
            }
            // Cooperative slice between repositories (`R2-C1`)
            await yieldToEventLoop();
          }
          if (checkCancelled()) {
            replyErr('Request cancelled', true);
            return;
          }
          replyOk({ results });
          return;
        }

        case 'index.query': {
          const p = req.params;
          const checkCancelled = () => isCancelled(req.cancelGen, req.opCancelSlot, req.opCancelGen);
          const baseBranch = p.baseBranch ?? hostConfig.baseBranch;
          const clonesPath = p.clonesPath ?? hostConfig.clonesPath;
          const cacheRoot = p.cacheRoot;
          const hasSelector = Boolean(p.text || p.path || p.symbol || p.tag);
          const reposOut: IndexQueryRepoResult[] = [];

          for (const repo of p.repos ?? []) {
            if (checkCancelled()) {
              replyErr('Request cancelled', true);
              return;
            }
            if (!hasSelector) {
              try {
                const integrationRef = resolveTargetBranchInfo(repo.path, baseBranch)?.ref ?? 'HEAD';
                const identity = resolveCanonicalRepoIdentity({ cwd: repo.path, headRef: integrationRef });
                let indexed = false;
                if (identity) {
                  const partDir = partitionDirForRepo(
                    identity.projectId,
                    identity.storageAlias,
                    identity.commonGitDir,
                    cacheRoot ?? defaultIndexCacheRoot(),
                  );
                  indexed = selectPublishedGenerationCandidates(partDir, identity.tip).length > 0;
                }
                const canon = canonicalizeFsPath(repo.path);
                reposOut.push({
                  workspaceRoot: repo.path,
                  alias: repo.alias,
                  ...(repo.spaceName ? { spaceName: repo.spaceName } : {}),
                  indexed,
                  indexedCanonicalPaths: indexed ? [canon] : [],
                  repoCwdsByAlias: { [repo.alias]: repo.path },
                  matches: [],
                });
              } catch (err) {
                reposOut.push({
                  workspaceRoot: repo.path,
                  alias: repo.alias,
                  ...(repo.spaceName ? { spaceName: repo.spaceName } : {}),
                  indexed: false,
                  indexedCanonicalPaths: [],
                  repoCwdsByAlias: {},
                  matches: [],
                  error: (err as Error).message,
                });
              }
            } else {
              try {
                const res = queryFederatedRelatedDecisions({
                  workspaceRoot: repo.path,
                  ...(p.text ? { text: p.text } : {}),
                  ...(p.path ? { relPath: p.path } : {}),
                  ...(p.symbol ? { symbol: p.symbol } : {}),
                  ...(p.tag ? { tag: p.tag } : {}),
                  ...(p.line ? { line: p.line } : {}),
                  baseBranch,
                  clonesPath,
                  cacheRoot,
                });
                const indexedCanonicalPaths: string[] = [];
                for (const alias of Object.keys(res.query.indexedTips)) {
                  const mappedCwd = res.repoCwdsByAlias[alias];
                  if (mappedCwd) {
                    indexedCanonicalPaths.push(canonicalizeFsPath(mappedCwd));
                  }
                }
                reposOut.push({
                  workspaceRoot: repo.path,
                  alias: repo.alias,
                  ...(repo.spaceName ? { spaceName: repo.spaceName } : {}),
                  indexed: indexedCanonicalPaths.length > 0,
                  indexedCanonicalPaths,
                  repoCwdsByAlias: res.repoCwdsByAlias,
                  matches: res.query.matches,
                });
              } catch (err) {
                reposOut.push({
                  workspaceRoot: repo.path,
                  alias: repo.alias,
                  ...(repo.spaceName ? { spaceName: repo.spaceName } : {}),
                  indexed: false,
                  indexedCanonicalPaths: [],
                  repoCwdsByAlias: {},
                  matches: [],
                  error: (err as Error).message,
                });
              }
            }
            await yieldToEventLoop();
          }
          if (checkCancelled()) {
            replyErr('Request cancelled', true);
            return;
          }
          const result: IndexQueryRpcResult = { repos: reposOut };
          replyOk(result);
          return;
        }

        case 'validateGuide': {
          const scanned = parseAndScanV1<GuideDoc>('guide', req.params.source, {
            file: req.params.file ?? 'guide.newview.yaml',
          });
          replyOk({
            valid: Boolean(scanned.document && scanned.secrets.length === 0),
            guideId: scanned.document?.id ?? null,
            secretCount: scanned.secrets.length,
            diagnostics: scanned.diagnostics,
          });
          return;
        }
      }
    } catch (err) {
      if (err instanceof Error && err.message === 'CANCELLED') {
        replyErr('Request cancelled', true);
        return;
      }
      replyErr(err, false);
    }
  };

  // Serialize execution per Worker thread so FIFO ordering and cooperative slices stay deterministic
  let queue: Promise<void> = Promise.resolve();
  port.on('message', (msg: WorkerRequest) => {
    if (!msg || typeof msg !== 'object') return;
    // Allow `shutdown` to set the flag immediately even while a long op is running
    if (msg.op === 'shutdown') {
      shuttingDown = true;
    }
    queue = queue.then(() => handleRequest(msg));
  });
}
