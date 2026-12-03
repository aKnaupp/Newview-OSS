import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { deriveDefaultRepoId, redactText, scanGuideSecrets } from '@newview/core';
import {
  canonicalizeFsPath,
  clearActiveBranchGuidesCache,
  clearGuideTimestampsCache,
  cloneParticipantRepositoryAsync,
  collectGuideLastTouchedTimestampsAsync,
  defaultRecoveryJournalPath,
  disposeAllGitBatchSessions,
  getGitMetaRefsSigFast,
  getGitTopLevel,
  inspectActiveBranchGuides,
  isBareGitRepo,
  listGuidesRecursiveConfined,
  listTreeGuides,
  listTreePathsStrict,
  LocalTestRunner,
  readBlobBytes,
  readTreeEntry,
  resolveGitDirFast,
  resolveGitRepoRoot,
  resolveHeadBranchFast,
  resolveHeadFast,
  resolveRefFast,
  resolveTargetBranchInfo,
  saveCloneMapping as saveGitCloneMapping,
  type DiffFileEntry,
} from '@newview/git';
import {
  clearWalkthroughCache,
  computeDraftWorktreeSig,
  computeGuideMemoryCacheKey,
  hydrateAnalyzedSnapshot,
  isAnalyzedSnapshotFreshOnDisk,
  isDirWithinRoots,
  NewviewWorkerClient,
  patchAnalyzedSnapshotWithStep,
  projectWalkthroughFromBundle,
  resolveConfinedPath,
  ReviewSessionState,
  validateWebviewIntent,
  WorkerCancelledError,
  type AnalyzedGuideSnapshot,
  type ExternalParticipantContextInput,
  type HostToWebviewMessage,
  type HubModalViewModel,
  type HubRepoSummary,
  type HubRuntimeModeInfo,
  type HubSessionViewModel,
  type HubSpaceSummary,
  type LocalWorkbenchActionViewModel,
  type RepoWorkbenchViewModel,
  type SidebarGuideItem,
  type SidebarViewModel,
  type WalkthroughViewModel,
  type WebviewIntent,
  type WebviewSurface,
} from '@newview/engine';
import { buildIdeDeepLink, normalizeEditorScheme } from './browser.js';
import {
  prepareDismissSignalOccurrenceAction,
  prepareExplainUnexplainedAction,
  prepareHubRestartAction,
  prepareLocalRunnerConfirmationAction,
  prepareRefreshComparisonAction,
  prepareRepoWorkbenchAction,
  prepareRestorePreviousEnvironmentAction,
  prepareSwitchReviewBranchesAction,
  type ControllerActionContext,
} from './controllerActions.js';
import {
  buildMapViewModel,
  CONFIRM_TTL_MS,
  GUIDE_HEADER_SNIPPET_BYTES,
  makeBareGuideVirtualPath,
  parseBareGuideVirtualPath,
  parseGuideTitleQuick,
  readRepoConfigSafe,
  sha256Hex,
  type FullFileDiffRecord,
  type HubControllerOptions,
  type HubDecisionsResult,
  type HubIntentResponse,
  type HubYamlSourceResult,
  type OpenedGuideTarget,
  type PendingConfirmation,
  type WorkspaceRepoEntry,
} from './controllerTypes.js';
import { executeDecisionsQueryAsync } from './decisionsQuery.js';
import { materializeDiffModalForEntry, storeDiffModalRecordInCache } from './diffMaterializer.js';
import {
  clearGuideSidebarMetaCache,
  scanGuideSidebarMetaFromBareBlob,
  scanGuideSidebarMetaFromWorktree,
} from './guideMetaScanner.js';
import { RepoWatcherManager } from './watchers.js';
import {
  buildParamViewModels,
  inspectNewviewLocalBuildRepo,
  inspectWorkbenchActionRisk,
  loadRepoWorkbenchConfig,
} from './workbenchConfig.js';
import {
  createPersistedTrustedRepo,
  deriveHumanRepoDisplayName,
  disambiguateSpaceName,
  emptyWorkspaceState,
  generateSpaceId,
  inspectRepoProjectIdentity,
  loadWorkspaceState,
  makeGuideViewKey,
  resolveWorkspaceStatePath,
  saveWorkspaceStateAtomically,
  saveWorkspaceStateAtomicallyAsync,
  verifyPersistedTrustedRepo,
  type PersistedGuideViewState,
  type PersistedHubWorkspace,
  type PersistedProjectSpace,
} from './workspaceStore.js';

export type {
  FullFileDiffHunkSummary,
  FullFileDiffRecord,
  HubControllerOptions,
  HubDecisionsResult,
  HubIntentResponse,
  HubYamlSourceResult,
} from './controllerTypes.js';

const MAX_GUIDE_STAT_DIGEST_CACHE = 64;

function isSafeRelRepoPath(p: string): boolean {
  if (!p || p.startsWith('/') || p.endsWith('/') || p.includes('\\') || p.includes('\0')) {
    return false;
  }
  return p.split('/').every(s => s.length > 0 && s !== '.' && s !== '..');
}

function computeRepoRelativePathPreservingSubSymlinks(repoRoot: string, targetPath: string): string | null {
  const absTarget = resolve(targetPath);
  const directRel = relative(repoRoot, absTarget).replace(/\\/g, '/');
  if (isSafeRelRepoPath(directRel)) {
    return directRel;
  }
  // Handle Windows 8.3 short-path prefixes (`C:\Users\RUNNER~1\...` vs `C:\Users\runneradmin\...`),
  // drive-letter casing, or symlinked ancestor roots (`/var` vs `/private/var`) without dereferencing
  // any path segment *beneath* `repoRoot` so `resolveConfinedPath` still rejects sub-root symlinks fail-closed.
  const canonRepoRoot = canonicalizeFsPath(repoRoot);
  const segments: string[] = [];
  let cur = absTarget;
  while (true) {
    const parent = dirname(cur);
    if (!parent || parent === cur) {
      return null;
    }
    segments.push(basename(cur));
    cur = parent;
    if (canonicalizeFsPath(cur) === canonRepoRoot) {
      const candidate = segments.reverse().join('/');
      return isSafeRelRepoPath(candidate) ? candidate : null;
    }
  }
}

export class HubController {
  private readonly cliVersion: string;
  private readonly baseBranch: string;
  private readonly clonesPath?: string;
  private readonly recoveryJournalPath: string;
  private readonly walkthroughCacheRoot?: string;
  private readonly cacheRoot?: string;
  private readonly onBroadcast: (msg: HostToWebviewMessage) => void;
  private readonly workspaceStatePath: string | null;
  private workspaceState: PersistedHubWorkspace;
  private workspaceStateWritable = true;
  private readonly initialStartupRepos: Array<{ path: string; trusted?: boolean }>;
  private readonly fallbackRepoIfEmpty?: string;
  private readonly initialGuidePath?: string;
  private readonly verifiedTrustedSet = new Set<string>();
  private readonly prunedInvalidTrust: boolean;
  private readonly runtimeMode: 'global-cli' | 'local-build';
  private readonly canSelfRestart: boolean;
  private readonly checkInstalledBundleChanged?: () => { changed: boolean; reason?: string };
  private readonly markInstalledUpdateAvailable?: (reason: string) => void;
  private readonly requestHubRestart?: HubControllerOptions['requestHubRestart'];

  private editorScheme: string;
  private readonly workerClient: NewviewWorkerClient;
  private readonly watcherManager: RepoWatcherManager;
  private readonly session = new ReviewSessionState();
  private readonly runner = new LocalTestRunner();

  private spaces: PersistedProjectSpace[] = [];
  private activeSpaceId: string | null = null;
  private repos: WorkspaceRepoEntry[] = [];
  private activeRepoPath: string | null = null;
  private activeGuide: OpenedGuideTarget | null = null;
  private currentHubStage: 'walkthrough' | 'map' | 'workbench' = 'walkthrough';
  private currentMapTab: 'walkthrough' | 'architecture' = 'walkthrough';
  private currentIntroTab: 'walkthrough' | 'architecture' = 'walkthrough';
  private hydratedAnalysis: AnalyzedGuideSnapshot | null = null;
  private lastProjection: ReturnType<typeof projectWalkthroughFromBundle> | null = null;
  private lastWalkthroughVm: WalkthroughViewModel | null = null;
  private lastSidebarVm: SidebarViewModel | null = null;
  private lastWorkbenchVm: RepoWorkbenchViewModel | null = null;
  private lastEmptyState: { title: string; message: string; hasRepos: boolean } | null = null;
  private activeLoadingGuide: { id: string; title: string; repo?: string } | null = null;
  private lastMapDigest = '';
  private lastSyncedWorkerConfigJson = '';
  private lastSyncedTrustRoots = new Set<string>();
  private lastSyncedFilterRepos = new Set<string>();
  private readonly lastObservedWatchSigs = new Map<string, string>();
  private readonly guideDigestByStat = new Map<string, { mtimeMs: number; size: number; sha256: string }>();
  private missingRepoNoticePaths: string[] = [];

  private sessionGeneration = 1;
  private analysisGen = 0;
  private documentVersionCounter = 1;
  private initialized = false;
  private disposed = false;

  private readonly pendingConfirmations = new Map<string, PendingConfirmation>();
  private readonly diffModalCache = new Map<string, FullFileDiffRecord>();
  private runnerDeltaTimer: NodeJS.Timeout | null = null;
  private workspaceSaveTimer: NodeJS.Timeout | null = null;
  private workspaceSavePending = false;
  private workspaceSaveChain: Promise<void> = Promise.resolve();
  private readonly unsubRunner: () => void;

  constructor(options: HubControllerOptions) {
    this.cliVersion = options.cliVersion;
    this.baseBranch = options.baseBranch ?? 'main';
    this.clonesPath = options.clonesPath;
    this.recoveryJournalPath = options.recoveryJournalPath ?? defaultRecoveryJournalPath();
    this.walkthroughCacheRoot = options.walkthroughCacheRoot;
    this.cacheRoot = options.cacheRoot;
    this.editorScheme = normalizeEditorScheme(options.editorScheme);
    this.onBroadcast = options.onBroadcast;
    this.initialStartupRepos = options.initialRepos ?? [];
    this.fallbackRepoIfEmpty = options.fallbackRepoIfEmpty;
    this.initialGuidePath = options.initialGuidePath;
    this.runtimeMode = options.runtimeMode ?? 'global-cli';
    this.canSelfRestart = options.canSelfRestart !== false;
    this.checkInstalledBundleChanged = options.checkInstalledBundleChanged;
    this.markInstalledUpdateAvailable = options.markInstalledUpdateAvailable;
    this.requestHubRestart = options.requestHubRestart;

    this.workspaceStatePath = resolveWorkspaceStatePath({
      workspaceStateDir: options.workspaceStateDir,
      runtimeDir: options.explicitRuntimeDir,
      writeRuntimeState: options.writeRuntimeState,
    });
    try {
      this.workspaceState = loadWorkspaceState(this.workspaceStatePath);
    } catch {
      this.workspaceState = emptyWorkspaceState();
      this.workspaceStateWritable = false;
    }

    const validPersistedTrusted = this.workspaceState.trustedRepos.filter(entry => {
      const ok = verifyPersistedTrustedRepo(entry);
      if (ok) this.verifiedTrustedSet.add(entry.path);
      return ok;
    });
    this.prunedInvalidTrust = validPersistedTrusted.length !== this.workspaceState.trustedRepos.length;
    this.workspaceState.trustedRepos = validPersistedTrusted;

    this.spaces = this.workspaceState.spaces.map(sp => ({
      ...sp,
      repoPaths: [...sp.repoPaths],
    }));
    this.activeSpaceId = this.workspaceState.activeSpaceId;

    this.watcherManager = new RepoWatcherManager({
      onChange: ev => {
        if (this.disposed) return;
        void this.handleWatchedRepoChange(ev.repoPath).catch(() => {
          // Ignore transient watcher refresh errors
        });
      },
    });

    this.workerClient = new NewviewWorkerClient({
      workerScriptPath: options.workerScriptPath,
      initialConfig: {
        gitBinaryPath: null,
        isTrusted: false,
        clonesPath: this.clonesPath,
        baseBranch: this.baseBranch,
        trustedFilterRepos: [],
        trustedWorkspaceRoots: [],
      },
      onWorkerError: (lane, err) => {
        this.broadcast({
          type: 'hubToast',
          level: 'warning',
          message: `Background ${lane} worker restarted: ${err.message}`,
        });
      },
    });
    this.lastSyncedWorkerConfigJson = JSON.stringify({
      isTrusted: false,
      trustedWorkspaceRoots: [],
      trustedFilterRepos: [],
      clonesPath: this.clonesPath ?? null,
      baseBranch: this.baseBranch,
    });

    this.unsubRunner = this.runner.onChange(ev => {
      if (this.runnerDeltaTimer) return;
      this.runnerDeltaTimer = setTimeout(() => {
        this.runnerDeltaTimer = null;
        this.broadcast({
          type: 'runnerState',
          statesByScope: this.runner.getAllScopedStates(),
          runningServicesCount: this.runner.getRunningServiceKeys().length,
        });
        if (ev.scopeKey.startsWith('workbench\0') && this.activeRepoPath) {
          this.broadcastActiveWorkbench();
        }
      }, 60);
      this.runnerDeltaTimer.unref?.();
    });
  }

  async initialize(): Promise<void> {
    if (this.initialized || this.disposed) return;
    this.initialized = true;

    const missingPaths: string[] = [];
    for (const sp of this.spaces) {
      for (const savedPath of sp.repoPaths) {
        if (!existsSync(savedPath)) {
          missingPaths.push(savedPath);
          continue;
        }
        try {
          const canon = canonicalizeFsPath(savedPath);
          await this.addRepoAsync(savedPath, {
            trusted: this.verifiedTrustedSet.has(canon),
            spaceId: sp.id,
            select: false,
            silent: true,
            skipPersist: true,
            deferDiscovery: true,
          });
        } catch {
          missingPaths.push(savedPath);
        }
      }
    }
    this.missingRepoNoticePaths = missingPaths;

    for (const r of this.initialStartupRepos) {
      try {
        const canon = canonicalizeFsPath(resolve(r.path));
        await this.addRepoAsync(r.path, {
          trusted: Boolean(r.trusted) || this.verifiedTrustedSet.has(canon),
          select: true,
          silent: true,
          skipPersist: true,
          deferDiscovery: true,
        });
      } catch {
        // Skip invalid initial repo gracefully
      }
    }

    if (this.spaces.length === 0 && this.fallbackRepoIfEmpty && existsSync(this.fallbackRepoIfEmpty)) {
      try {
        const canon = canonicalizeFsPath(resolve(this.fallbackRepoIfEmpty));
        await this.addRepoAsync(this.fallbackRepoIfEmpty, {
          trusted: this.verifiedTrustedSet.has(canon),
          select: true,
          silent: true,
          skipPersist: true,
          deferDiscovery: true,
        });
      } catch {
        // ignore
      }
    }

    const resolveMountedActive = () => {
      const currentSp = this.spaces.find(s => s.id === this.activeSpaceId) ?? null;
      if (currentSp) {
        const mounted = currentSp.repoPaths
          .map(p => this.repos.find(r => r.path === p))
          .filter((r): r is WorkspaceRepoEntry => Boolean(r));
        if (mounted.length > 0) {
          const preferred = mounted.find(r => r.path === currentSp.activeRepoPath) ?? mounted[0];
          this.activeSpaceId = currentSp.id;
          this.activeRepoPath = preferred.path;
          currentSp.activeRepoPath = preferred.path;
          return;
        }
      }
      for (const sp of this.spaces) {
        const mounted = sp.repoPaths
          .map(p => this.repos.find(r => r.path === p))
          .filter((r): r is WorkspaceRepoEntry => Boolean(r));
        if (mounted.length > 0) {
          this.activeSpaceId = sp.id;
          const preferred = mounted.find(r => r.path === sp.activeRepoPath) ?? mounted[0];
          this.activeRepoPath = preferred.path;
          sp.activeRepoPath = preferred.path;
          return;
        }
      }
      this.activeSpaceId = this.spaces[0]?.id ?? null;
      this.activeRepoPath = null;
    };
    resolveMountedActive();

    for (const r of this.getActiveSpaceRepos()) {
      await this.discoverRepoGuidesAsync(r);
      this.recordRepoWatchSig(r);
    }

    if (this.repos.length > 0 || this.prunedInvalidTrust) {
      await this.persistWorkspaceStateAsync();
    }
    this.broadcastActiveWorkbench();

    const reportStartupOpenErr = (err: unknown) => {
      if (this.disposed) return;
      this.broadcast({
        type: 'hubToast',
        level: 'error',
        message: `Failed to open walkthrough: ${err instanceof Error ? err.message : String(err)}`,
      });
    };

    if (this.initialGuidePath) {
      void this.openGuideFromCli(this.initialGuidePath).catch(reportStartupOpenErr);
    } else if (this.activeRepoPath) {
      const activeSpace = this.getActiveSpace();
      const savedSpaceGuide = activeSpace ? this.workspaceState.lastGuideBySpace[activeSpace.id] : undefined;
      const savedRepo =
        savedSpaceGuide && activeSpace?.repoPaths.includes(savedSpaceGuide.repoPath)
          ? this.repos.find(r => r.path === savedSpaceGuide.repoPath)
          : null;
      const active = savedRepo ?? this.repos.find(r => r.path === this.activeRepoPath) ?? null;
      const chosen = active ? this.pickDefaultGuideForRepo(active) : null;
      if (active && chosen) {
        this.activeRepoPath = active.path;
        if (activeSpace) activeSpace.activeRepoPath = active.path;
        void this.openGuideTarget(chosen.path, active.path, { restoreSavedView: true }).catch(reportStartupOpenErr);
      } else {
        this.emitEmptyWorkspaceState();
      }
    } else {
      this.emitEmptyWorkspaceState();
    }
  }

  getSessionGeneration(): number {
    return this.sessionGeneration;
  }

  getAnalysisGen(): number {
    return this.analysisGen;
  }

  private getActiveSpace(): PersistedProjectSpace | null {
    if (!this.activeSpaceId) return null;
    return this.spaces.find(s => s.id === this.activeSpaceId) ?? null;
  }

  private getSpaceForRepo(repoPath: string): PersistedProjectSpace | null {
    const canon = canonicalizeFsPath(repoPath);
    return this.spaces.find(s => s.repoPaths.includes(canon)) ?? null;
  }

  private getActiveSpaceRepos(): WorkspaceRepoEntry[] {
    const sp = this.getActiveSpace();
    if (!sp) return [];
    const allowed = new Set(sp.repoPaths);
    return this.repos.filter(r => allowed.has(r.path));
  }

  private isDeveloperLocalRestartEnabled(): boolean {
    return (
      this.workspaceState.developerLocalRestartEnabled === true ||
      process.env.NEWVIEW_HUB_DEV_RESTART === '1'
    );
  }

  recordLastBrowseDir(dirPath: string): void {
    const trimmed = dirPath.trim();
    if (!trimmed || trimmed === '__roots__') return;
    if (this.workspaceState.lastBrowseDir === trimmed) return;
    this.workspaceState.lastBrowseDir = trimmed;
    void this.persistWorkspaceStateAsync();
  }

  private recordBrowseParentForConfirmedRepo(repoPath: string): void {
    const parent = dirname(repoPath);
    this.recordLastBrowseDir(parent && parent !== repoPath ? parent : repoPath);
  }

  private addToRecentRepos(repoPath: string): void {
    const canon = canonicalizeFsPath(repoPath);
    const filtered = this.workspaceState.recentRepos.filter(p => canonicalizeFsPath(p) !== canon);
    this.workspaceState.recentRepos = [canon, ...filtered].slice(0, 15);
  }

  private schedulePersistWorkspaceState(): void {
    this.workspaceSavePending = true;
    if (this.workspaceSaveTimer) return;
    this.workspaceSaveTimer = setTimeout(() => {
      this.workspaceSaveTimer = null;
      if (this.workspaceSavePending) {
        this.workspaceSavePending = false;
        void this.persistWorkspaceStateAsync();
      }
    }, 300);
    this.workspaceSaveTimer.unref?.();
  }

  private prepareWorkspaceStateSnapshot(): PersistedHubWorkspace | null {
    if (!this.workspaceStatePath || !this.workspaceStateWritable) return null;
    this.workspaceState.version = 2;
    this.workspaceState.spaces = this.spaces.map(sp => ({
      ...sp,
      repoPaths: [...sp.repoPaths],
    }));
    this.workspaceState.activeSpaceId = this.activeSpaceId;
    for (const r of this.repos) {
      if (!this.workspaceState.recentRepos.some(p => canonicalizeFsPath(p) === r.path)) {
        this.addToRecentRepos(r.path);
      }
    }
    return {
      ...this.workspaceState,
      spaces: this.workspaceState.spaces.map(sp => ({ ...sp, repoPaths: [...sp.repoPaths] })),
      recentRepos: [...this.workspaceState.recentRepos],
      lastGuideBySpace: { ...this.workspaceState.lastGuideBySpace },
      lastGuideByRepo: { ...this.workspaceState.lastGuideByRepo },
      lastViewByGuide: { ...this.workspaceState.lastViewByGuide },
      trustedRepos: [...this.workspaceState.trustedRepos],
    };
  }

  private persistWorkspaceStateAsync(): Promise<void> {
    const snapshot = this.prepareWorkspaceStateSnapshot();
    const statePath = this.workspaceStatePath;
    if (!snapshot || !statePath) return Promise.resolve();
    this.workspaceSaveChain = this.workspaceSaveChain
      .then(() => saveWorkspaceStateAtomicallyAsync(statePath, snapshot))
      .catch(() => {
        // Best-effort workspace persistence; never fail user action
      });
    return this.workspaceSaveChain;
  }

  flushWorkspaceStateSync(): void {
    if (this.workspaceSaveTimer) {
      clearTimeout(this.workspaceSaveTimer);
      this.workspaceSaveTimer = null;
    }
    this.workspaceSavePending = false;
    this.recordLastViewForActiveGuide(false);
    const snapshot = this.prepareWorkspaceStateSnapshot();
    if (!snapshot || !this.workspaceStatePath) return;
    try {
      saveWorkspaceStateAtomically(this.workspaceStatePath, snapshot);
    } catch {
      // Best-effort workspace persistence on shutdown/restart
    }
  }

  private recordLastViewForActiveGuide(scheduleSave = true): void {
    if (!this.activeGuide) return;
    const viewKey = makeGuideViewKey(this.activeGuide.repoPath, this.activeGuide.guidePath);
    const mode = this.session.getMode(this.activeGuide.documentUri);
    const activeSel = this.session.getActiveStepSelection(this.activeGuide.documentUri);
    const nextState: PersistedGuideViewState = {
      mode,
      ...(activeSel
        ? {
            stepId: activeSel.stepId,
            ...(activeSel.repo ? { stepRepo: activeSel.repo } : {}),
            ...(activeSel.guide ? { stepGuide: activeSel.guide } : {}),
            ...(activeSel.flowId ? { flowId: activeSel.flowId } : {}),
            ...(typeof activeSel.occurrenceIndex === 'number' ? { occurrenceIndex: activeSel.occurrenceIndex } : {}),
          }
        : {}),
      stage: this.currentHubStage,
      mapTab: this.currentMapTab,
      introTab: this.currentIntroTab,
    };
    delete this.workspaceState.lastViewByGuide[viewKey];
    this.workspaceState.lastViewByGuide[viewKey] = nextState;
    if (scheduleSave) {
      this.schedulePersistWorkspaceState();
    }
  }

  private buildRuntimeModeInfo(): HubRuntimeModeInfo {
    const active = this.repos.find(r => r.path === this.activeRepoPath) ?? null;
    const devEnabled = this.isDeveloperLocalRestartEnabled();
    const localInspect =
      active && !active.isBare ? inspectNewviewLocalBuildRepo(active.path) : null;
    const canRestartLocalBuild = Boolean(
      this.canSelfRestart &&
        devEnabled &&
        active &&
        active.isTrusted &&
        !active.isBare &&
        localInspect?.isNewviewMonorepo,
    );
    const updateStatus = this.checkInstalledBundleChanged?.() ?? { changed: false };
    return {
      mode: this.runtimeMode,
      ...(this.runtimeMode === 'local-build' && localInspect?.branch ? { branch: localInspect.branch } : {}),
      ...(this.runtimeMode === 'local-build' && localInspect?.shortSha ? { shortSha: localInspect.shortSha } : {}),
      developerLocalRestartEnabled: devEnabled,
      canRestartLocalBuild,
      ...(canRestartLocalBuild && active ? { localBuildRepoPath: active.path } : {}),
      installedUpdateAvailable: updateStatus.changed,
      ...(updateStatus.reason ? { installedUpdateReason: updateStatus.reason } : {}),
    };
  }

  getSessionViewModel(): HubSessionViewModel {
    const active = this.repos.find(r => r.path === this.activeRepoPath) ?? null;
    const spaceSummaries: HubSpaceSummary[] = this.spaces.map(sp => {
      const mounted = sp.repoPaths
        .map(p => this.repos.find(r => r.path === p))
        .filter((r): r is WorkspaceRepoEntry => Boolean(r));
      const missingRepoPaths = sp.repoPaths.filter(p => !this.repos.some(r => r.path === p));
      const spActiveRepo = mounted.find(r => r.path === sp.activeRepoPath) ?? mounted[0] ?? null;
      const guideCount = mounted.reduce(
        (sum, r) => sum + (r.guidesDirty ? r.guideCountFast : r.guides.length),
        0,
      );
      return {
        id: sp.id,
        name: sp.name,
        ...(sp.projectId ? { projectId: sp.projectId } : {}),
        repoPaths: [...sp.repoPaths],
        activeRepoPath: spActiveRepo?.path ?? sp.activeRepoPath,
        active: sp.id === this.activeSpaceId,
        guideCount,
        ...(spActiveRepo?.currentBranch ? { currentBranch: spActiveRepo.currentBranch } : {}),
        hasUntrustedRepo: mounted.some(r => !r.isTrusted),
        ...(missingRepoPaths.length > 0 ? { missingRepoPaths } : {}),
      };
    });

    return {
      repos: this.repos.map<HubRepoSummary>(r => ({
        path: r.path,
        alias: r.alias,
        label: r.label,
        spaceId: r.spaceId,
        isBare: r.isBare,
        isTrusted: r.isTrusted,
        filterTrusted: r.filterTrusted,
        active: r.path === this.activeRepoPath,
        guideCount: r.guidesDirty ? r.guideCountFast : r.guides.length,
        ...(r.currentBranch ? { currentBranch: r.currentBranch } : {}),
      })),
      activeRepoPath: this.activeRepoPath,
      activeRepoTrusted: Boolean(active?.isTrusted),
      activeRepoFilterTrusted: Boolean(active?.filterTrusted),
      editorScheme: this.editorScheme,
      version: this.cliVersion,
      recentRepos: [...this.workspaceState.recentRepos],
      ...(this.workspaceState.lastBrowseDir ? { lastBrowseDir: this.workspaceState.lastBrowseDir } : {}),
      spaces: spaceSummaries,
      activeSpaceId: this.activeSpaceId,
      runtime: this.buildRuntimeModeInfo(),
      initialStage: this.currentHubStage,
      initialMapTab: this.currentMapTab,
      initialIntroTab: this.currentIntroTab,
    };
  }

  getInitialMessagesForClient(): HostToWebviewMessage[] {
    const out: HostToWebviewMessage[] = [{ type: 'hubSessionUpdate', session: this.getSessionViewModel() }];
    if (this.lastSidebarVm) {
      out.push({ type: 'sidebarState', model: this.lastSidebarVm });
    }
    if (this.lastWorkbenchVm) {
      out.push({ type: 'repoWorkbenchState', model: this.lastWorkbenchVm });
    }
    if (this.activeLoadingGuide) {
      out.push({
        type: 'walkthroughLoading',
        guideId: this.activeLoadingGuide.id,
        guideTitle: this.activeLoadingGuide.title,
        ...(this.activeLoadingGuide.repo ? { repo: this.activeLoadingGuide.repo } : {}),
      });
    } else if (this.lastEmptyState) {
      out.push({
        type: 'walkthroughEmpty',
        title: this.lastEmptyState.title,
        message: this.lastEmptyState.message,
        hasRepos: this.lastEmptyState.hasRepos,
      });
    } else if (this.lastWalkthroughVm) {
      out.push({ type: 'walkthroughState', model: this.lastWalkthroughVm });
      out.push({
        type: 'mapState',
        model: buildMapViewModel(this.lastWalkthroughVm),
        initialTab: this.currentMapTab,
      });
    }
    const runnerStates = this.runner.getAllScopedStates();
    const runningCount = this.runner.getRunningServiceKeys().length;
    if (runningCount > 0 || Object.keys(runnerStates).length > 0) {
      out.push({
        type: 'runnerState',
        statesByScope: runnerStates,
        runningServicesCount: runningCount,
      });
    }
    if (this.missingRepoNoticePaths.length > 0) {
      out.push({
        type: 'hubToast',
        level: 'warning',
        message: `Skipped ${this.missingRepoNoticePaths.length} temporarily unavailable repository path(s); saved spaces were preserved.`,
      });
    }
    const now = Date.now();
    for (const pending of this.pendingConfirmations.values()) {
      if (pending.expiresAt > now) {
        out.push({ type: 'hubModal', modal: pending.modal });
      }
    }
    return out;
  }

  private broadcast(msg: HostToWebviewMessage): void {
    if (this.disposed) return;
    this.onBroadcast(msg);
  }

  private async syncWorkerTrustConfig(): Promise<void> {
    const trustedWorkspaceRoots = this.repos.filter(r => r.isTrusted).map(r => r.path).sort();
    const trustedFilterRepos = this.repos.filter(r => r.isTrusted && r.filterTrusted).map(r => r.path).sort();
    const isTrusted = trustedWorkspaceRoots.length > 0;
    const nextJson = JSON.stringify({
      isTrusted,
      trustedWorkspaceRoots,
      trustedFilterRepos,
      clonesPath: this.clonesPath ?? null,
      baseBranch: this.baseBranch,
    });
    if (nextJson === this.lastSyncedWorkerConfigJson) {
      return;
    }

    const nextTrustSet = new Set(trustedWorkspaceRoots);
    const nextFilterSet = new Set(trustedFilterRepos);
    let isSecurityDowngrade = false;
    for (const prev of this.lastSyncedTrustRoots) {
      if (!nextTrustSet.has(prev)) {
        isSecurityDowngrade = true;
        break;
      }
    }
    if (!isSecurityDowngrade) {
      for (const prev of this.lastSyncedFilterRepos) {
        if (!nextFilterSet.has(prev)) {
          isSecurityDowngrade = true;
          break;
        }
      }
    }

    await this.workerClient.updateHostConfig(
      {
        isTrusted,
        trustedWorkspaceRoots,
        trustedFilterRepos,
        clonesPath: this.clonesPath,
        baseBranch: this.baseBranch,
      },
      isSecurityDowngrade
        ? { cancelBackground: true, awaitBackground: true }
        : { awaitBackground: false },
    );

    this.lastSyncedWorkerConfigJson = nextJson;
    this.lastSyncedTrustRoots = nextTrustSet;
    this.lastSyncedFilterRepos = nextFilterSet;
  }

  private sortSidebarGuides(items: SidebarGuideItem[]): SidebarGuideItem[] {
    return [...items].sort((a, b) => {
      if (a.isNew !== b.isNew) return a.isNew ? -1 : 1;
      const ta = a.updatedAtMs ?? 0;
      const tb = b.updatedAtMs ?? 0;
      if (ta !== tb) return tb - ta;
      return a.title.localeCompare(b.title);
    });
  }

  private async discoverRepoGuidesAsync(repo: WorkspaceRepoEntry): Promise<SidebarGuideItem[]> {
    const cfg = readRepoConfigSafe(repo.path, repo.isBare);
    const guidesDir = cfg?.repository?.guidesDir ?? '.newview/reviews';
    repo.guidesDir = guidesDir;
    repo.currentBranch = repo.isBare ? null : resolveHeadBranchFast(repo.path);
    repo.guideMtimes.clear();

    const items: SidebarGuideItem[] = [];

    if (repo.isBare) {
      const treeResult = listTreePathsStrict(repo.path, 'HEAD', guidesDir);
      const guideEntries = treeResult.entries
        .filter(e => e.path.endsWith('.newview.yaml'))
        .sort((a, b) => a.path.localeCompare(b.path));
      const relPaths = guideEntries.map(e => e.path);
      const gitTimes = await collectGuideLastTouchedTimestampsAsync(repo.path, guidesDir, relPaths, {
        isBare: true,
      });

      for (const entry of guideEntries) {
        const meta = scanGuideSidebarMetaFromBareBlob(
          repo.path,
          entry.oid,
          basename(entry.path, '.newview.yaml'),
        );
        const vPath = makeBareGuideVirtualPath(repo.path, entry.path);
        const updatedAtMs = gitTimes.get(entry.path) ?? 0;
        repo.guideMtimes.set(vPath, updatedAtMs);
        items.push({
          id: meta.id,
          title: meta.title,
          path: vPath,
          workspaceRoot: repo.path,
          workspaceLabel: repo.label,
          repo: meta.repo ?? repo.alias,
          isNew: false,
          isActive: this.activeGuide?.guidePath === vPath,
          updatedAtMs,
          hasTests: meta.hasTests,
          testCount: meta.testCount,
          hasLocalPlans: meta.hasLocalPlans,
        });
      }
      const sorted = this.sortSidebarGuides(items);
      repo.guides = sorted;
      repo.guidesDirty = false;
      repo.guideCountFast = sorted.length;
      return sorted;
    }

    const relPaths = listGuidesRecursiveConfined(repo.path, guidesDir);
    const branchInfo = inspectActiveBranchGuides(repo.path, guidesDir, this.baseBranch, relPaths);
    const trackedRelPaths = relPaths.filter(p => !branchInfo.untrackedPaths.has(p));
    const gitTimes = await collectGuideLastTouchedTimestampsAsync(repo.path, guidesDir, trackedRelPaths, {
      isBare: false,
    });

    for (const relPath of relPaths) {
      const scanned = scanGuideSidebarMetaFromWorktree(
        repo.path,
        relPath,
        basename(relPath, '.newview.yaml'),
      );
      const absPath = join(repo.path, ...relPath.split('/'));
      const isDirtyOrUntracked =
        branchInfo.dirtyWorktreePaths.has(relPath) || branchInfo.untrackedPaths.has(relPath);
      const updatedAtMs = isDirtyOrUntracked
        ? scanned.mtimeMs
        : (gitTimes.get(relPath) ?? scanned.mtimeMs);
      repo.guideMtimes.set(absPath, updatedAtMs);
      items.push({
        id: scanned.meta.id,
        title: scanned.meta.title,
        path: absPath,
        workspaceRoot: repo.path,
        workspaceLabel: repo.label,
        repo: scanned.meta.repo ?? repo.alias,
        isNew: branchInfo.activeBranchPaths.has(relPath),
        isActive: this.activeGuide?.guidePath === absPath,
        updatedAtMs,
        hasTests: scanned.meta.hasTests,
        testCount: scanned.meta.testCount,
        hasLocalPlans: scanned.meta.hasLocalPlans,
      });
    }
    const sorted = this.sortSidebarGuides(items);
    repo.guides = sorted;
    repo.guidesDirty = false;
    repo.guideCountFast = sorted.length;
    return sorted;
  }

  private pickDefaultGuideForRepo(repo: WorkspaceRepoEntry): SidebarGuideItem | null {
    if (repo.guides.length === 0) return null;
    const sorted = this.sortSidebarGuides(repo.guides);
    const lastPath = this.workspaceState.lastGuideByRepo[repo.path];
    const newGuides = sorted.filter(g => g.isNew);
    if (newGuides.length > 0) {
      if (lastPath) {
        const matchNew = newGuides.find(g => g.path === lastPath);
        if (matchNew) return matchNew;
      }
      return newGuides[0];
    }
    if (lastPath) {
      const matchAny = sorted.find(g => g.path === lastPath);
      if (matchAny) return matchAny;
    }
    return sorted[0];
  }

  private cacheGuideStatDigest(guidePath: string, mtimeMs: number, size: number, sha256: string): void {
    this.guideDigestByStat.delete(guidePath);
    this.guideDigestByStat.set(guidePath, { mtimeMs, size, sha256 });
    while (this.guideDigestByStat.size > MAX_GUIDE_STAT_DIGEST_CACHE) {
      const oldest = this.guideDigestByStat.keys().next().value;
      if (!oldest) break;
      this.guideDigestByStat.delete(oldest);
    }
  }

  private readActiveGuideDigestFast(guidePath: string): string {
    try {
      const st = statSync(guidePath);
      const cached = this.guideDigestByStat.get(guidePath);
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        return cached.sha256;
      }
      const content = readFileSync(guidePath, 'utf8');
      const digest = sha256Hex(content);
      this.cacheGuideStatDigest(guidePath, st.mtimeMs, st.size, digest);
      return digest;
    } catch {
      this.guideDigestByStat.delete(guidePath);
      return 'missing';
    }
  }

  private computeRepoWatchSig(repo: WorkspaceRepoEntry): string {
    const fastHead = resolveHeadFast(repo.path) ?? 'NO_HEAD';
    const branch = repo.isBare ? '' : (resolveHeadBranchFast(repo.path) ?? '');
    const remoteBaseTip = resolveRefFast(repo.path, `refs/remotes/origin/${this.baseBranch}`) ?? '';
    const localBaseTip = resolveRefFast(repo.path, `refs/heads/${this.baseBranch}`) ?? '';
    const metaRefsSig = getGitMetaRefsSigFast(repo.path);
    let reftableSig = '';
    try {
      const gitInfo = resolveGitDirFast(repo.path);
      if (gitInfo) {
        const tablesList = join(gitInfo.commonDir, 'reftable', 'tables.list');
        if (existsSync(tablesList) && !lstatSync(tablesList).isSymbolicLink()) {
          const rst = statSync(tablesList);
          reftableSig = `${Math.trunc(rst.mtimeMs)}:${rst.size}`;
        }
      }
    } catch {
      // ignore
    }
    const relPaths = repo.isBare
      ? listTreeGuides(repo.path, 'HEAD', repo.guidesDir).paths
      : listGuidesRecursiveConfined(repo.path, repo.guidesDir);
    let workbenchSig = '';
    if (!repo.isBare) {
      try {
        const wbPath = resolveConfinedPath(repo.path, '.newview/workbench.yaml');
        if (wbPath && existsSync(wbPath) && !lstatSync(wbPath).isSymbolicLink()) {
          const st = statSync(wbPath);
          workbenchSig = `${Math.trunc(st.mtimeMs)}:${st.size}`;
        }
      } catch {
        // ignore
      }
    }
    let activeGuideSig = '';
    let activeDraftSig = '';
    if (this.activeGuide && this.activeGuide.repoPath === repo.path && !this.activeGuide.isBare) {
      // Stat (mtimeMs, size) before SHA-256 so multi-MB walkthroughs aren't re-read/hashed on idle watcher ticks!
      activeGuideSig = this.readActiveGuideDigestFast(this.activeGuide.guidePath);
      if (this.hydratedAnalysis?.isDraft) {
        activeDraftSig = computeDraftWorktreeSig(
          this.hydratedAnalysis.codeCwd ?? repo.path,
          this.hydratedAnalysis.watchedPaths,
          repo.isTrusted,
        );
      }
    }
    return [
      fastHead,
      branch,
      remoteBaseTip,
      localBaseTip,
      metaRefsSig,
      reftableSig,
      relPaths.join(','),
      workbenchSig,
      activeGuideSig,
      activeDraftSig,
    ].join('\0');
  }

  private recordRepoWatchSig(repo: WorkspaceRepoEntry): void {
    try {
      this.lastObservedWatchSigs.set(repo.path, this.computeRepoWatchSig(repo));
    } catch {
      // Ignore transient read errors
    }
  }

  private async handleWatchedRepoChange(repoPath: string): Promise<void> {
    if (this.disposed) return;
    const canon = canonicalizeFsPath(repoPath);
    const repo = this.repos.find(r => r.path === canon);
    if (!repo) return;

    const nextSig = this.computeRepoWatchSig(repo);
    const prevSig = this.lastObservedWatchSigs.get(repo.path);
    if (prevSig !== undefined && prevSig === nextSig) {
      return;
    }
    this.lastObservedWatchSigs.set(repo.path, nextSig);

    if (repo.spaceId !== this.activeSpaceId) {
      repo.currentBranch = repo.isBare ? null : resolveHeadBranchFast(repo.path);
      repo.guidesDirty = true;
      repo.guideCountFast = repo.isBare
        ? listTreeGuides(repo.path, 'HEAD', repo.guidesDir).paths.length
        : listGuidesRecursiveConfined(repo.path, repo.guidesDir).length;
      this.broadcast({ type: 'hubSessionUpdate', session: this.getSessionViewModel() });
      return;
    }

    await this.discoverRepoGuidesAsync(repo);
    this.broadcast({ type: 'hubSessionUpdate', session: this.getSessionViewModel() });
    if (this.activeRepoPath === repo.path) {
      this.broadcastActiveWorkbench();
    }

    if (this.activeGuide && this.activeGuide.repoPath === repo.path) {
      if (!this.activeGuide.isBare && !existsSync(this.activeGuide.guidePath)) {
        const fallback = this.pickDefaultGuideForRepo(repo);
        if (fallback) {
          await this.openGuideTarget(fallback.path, repo.path, { preserveMode: false });
        } else {
          this.emitEmptyWorkspaceState();
        }
        return;
      }
      await this.openGuideTarget(this.activeGuide.guidePath, repo.path, {
        preserveMode: true,
        silentLoading: true,
      });
    } else if (
      !this.activeGuide &&
      this.activeRepoPath === repo.path &&
      repo.guides.length > 0 &&
      this.currentHubStage !== 'workbench'
    ) {
      const chosen = this.pickDefaultGuideForRepo(repo);
      if (chosen) {
        await this.openGuideTarget(chosen.path, repo.path, { silentLoading: true });
      }
    } else {
      this.emitSidebarOnly();
    }
  }

  private ensureSpaceForRepo(
    canonPath: string,
    opts: { spaceId?: string; createNewSpace?: boolean; spaceName?: string } = {},
  ): PersistedProjectSpace {
    const existingOwner = this.spaces.find(s => s.repoPaths.includes(canonPath));
    if (existingOwner) {
      if (opts.spaceId && opts.spaceId !== existingOwner.id) {
        const targetSpace = this.spaces.find(s => s.id === opts.spaceId);
        if (targetSpace) {
          existingOwner.repoPaths = existingOwner.repoPaths.filter(p => p !== canonPath);
          if (existingOwner.repoPaths.length === 0) {
            this.spaces = this.spaces.filter(s => s.id !== existingOwner.id);
          } else if (existingOwner.activeRepoPath === canonPath) {
            existingOwner.activeRepoPath = existingOwner.repoPaths[0];
          }
          if (!targetSpace.repoPaths.includes(canonPath)) {
            targetSpace.repoPaths.push(canonPath);
          }
          return targetSpace;
        }
      }
      return existingOwner;
    }

    if (opts.spaceId && !opts.createNewSpace) {
      const targetSpace = this.spaces.find(s => s.id === opts.spaceId);
      if (targetSpace) {
        targetSpace.repoPaths.push(canonPath);
        return targetSpace;
      }
    }

    const identity = inspectRepoProjectIdentity(canonPath);
    const { base } = deriveHumanRepoDisplayName(canonPath);
    const name = disambiguateSpaceName(
      opts.spaceName?.trim() || base,
      canonPath,
      this.spaces.map(s => s.name),
    );
    const created: PersistedProjectSpace = {
      id: generateSpaceId(canonPath),
      name,
      ...(identity.projectId ? { projectId: identity.projectId } : {}),
      repoPaths: [canonPath],
      activeRepoPath: canonPath,
    };
    this.spaces.push(created);
    return created;
  }

  private async addRepoAsync(
    inputPath: string,
    opts: {
      trusted?: boolean;
      select?: boolean;
      silent?: boolean;
      skipPersist?: boolean;
      spaceId?: string;
      createNewSpace?: boolean;
      spaceName?: string;
      deferDiscovery?: boolean;
    } = {},
  ): Promise<WorkspaceRepoEntry> {
    const resolvedInput = resolve(inputPath);
    if (!existsSync(resolvedInput)) {
      throw new Error(`Repository path does not exist: ${resolvedInput}`);
    }
    const gitRoot = resolveGitRepoRoot(resolvedInput);
    if (!gitRoot) {
      throw new Error(`Not a Git repository: ${resolvedInput}`);
    }
    const canonPath = canonicalizeFsPath(gitRoot);
    const space = this.ensureSpaceForRepo(canonPath, {
      spaceId: opts.spaceId,
      createNewSpace: opts.createNewSpace,
      spaceName: opts.spaceName,
    });

    const existing = this.repos.find(r => r.path === canonPath);
    if (existing) {
      existing.spaceId = space.id;
      if (opts.trusted && !existing.isBare) existing.isTrusted = true;
      if (opts.select) {
        this.activeSpaceId = space.id;
        this.activeRepoPath = existing.path;
        space.activeRepoPath = existing.path;
      }
      if (!opts.deferDiscovery) {
        await this.discoverRepoGuidesAsync(existing);
      }
      this.watcherManager.watchRepo(existing.path, existing.guidesDir);
      this.recordRepoWatchSig(existing);
      this.addToRecentRepos(existing.path);
      if (!opts.skipPersist) await this.persistWorkspaceStateAsync();
      if (opts.trusted) void this.syncWorkerTrustConfig();
      if (!opts.silent) {
        this.broadcast({ type: 'hubSessionUpdate', session: this.getSessionViewModel() });
        this.emitSidebarOnly();
        if (this.activeRepoPath === existing.path) {
          this.broadcastActiveWorkbench();
        }
      }
      return existing;
    }

    const bare = isBareGitRepo(canonPath);
    const cfg = readRepoConfigSafe(canonPath, bare);
    const alias = cfg?.repository?.alias ?? deriveDefaultRepoId(basename(canonPath));
    const guidesDir = cfg?.repository?.guidesDir ?? '.newview/reviews';
    const { base: humanLabel } = deriveHumanRepoDisplayName(canonPath);
    const fastCount = bare
      ? listTreeGuides(canonPath, 'HEAD', guidesDir).paths.length
      : listGuidesRecursiveConfined(canonPath, guidesDir).length;

    const entry: WorkspaceRepoEntry = {
      path: canonPath,
      alias,
      label: humanLabel || alias,
      spaceId: space.id,
      isBare: bare,
      isTrusted: Boolean(opts.trusted) && !bare,
      filterTrusted: false,
      guidesDir,
      currentBranch: bare ? null : resolveHeadBranchFast(canonPath),
      guides: [],
      guideMtimes: new Map(),
      guidesDirty: true,
      guideCountFast: fastCount,
    };

    if (!opts.deferDiscovery) {
      await this.discoverRepoGuidesAsync(entry);
    }
    this.repos.push(entry);
    if (opts.select === true || (opts.select !== false && !this.activeRepoPath)) {
      this.activeSpaceId = space.id;
      this.activeRepoPath = entry.path;
      space.activeRepoPath = entry.path;
    }
    this.watcherManager.watchRepo(entry.path, entry.guidesDir);
    this.recordRepoWatchSig(entry);
    this.addToRecentRepos(entry.path);
    if (!opts.skipPersist) await this.persistWorkspaceStateAsync();
    if (entry.isTrusted) void this.syncWorkerTrustConfig();
    if (!opts.silent) {
      this.broadcast({ type: 'hubSessionUpdate', session: this.getSessionViewModel() });
      this.emitSidebarOnly();
      if (this.activeRepoPath === entry.path) {
        this.broadcastActiveWorkbench();
      }
    }
    return entry;
  }

  async openFromCli(params: {
    repoPath?: string;
    fallbackRepoIfEmpty?: string;
    guidePath?: string;
    trust?: boolean;
    editorScheme?: string;
  }): Promise<void> {
    if (params.editorScheme) {
      this.editorScheme = normalizeEditorScheme(params.editorScheme);
    }
    if (params.guidePath) {
      const absGuide = resolve(params.guidePath);
      if (!existsSync(absGuide)) {
        throw new Error(`Walkthrough file not found: ${absGuide}`);
      }
      const repo = await this.addRepoAsync(dirname(absGuide), { trusted: params.trust, select: true });
      void this.openGuideTarget(absGuide, repo.path).catch(err => {
        if (this.disposed) return;
        this.broadcast({
          type: 'hubToast',
          level: 'error',
          message: `Failed to open walkthrough: ${err instanceof Error ? err.message : String(err)}`,
        });
      });
      return;
    }
    const effectiveRepoPath =
      params.repoPath ??
      (this.spaces.length === 0 && params.fallbackRepoIfEmpty ? params.fallbackRepoIfEmpty : undefined);
    if (effectiveRepoPath) {
      const repo = await this.addRepoAsync(effectiveRepoPath, { trusted: params.trust, select: true });
      this.broadcast({ type: 'hubSessionUpdate', session: this.getSessionViewModel() });
      this.broadcastActiveWorkbench();
      const chosen = this.pickDefaultGuideForRepo(repo);
      if (chosen) {
        void this.openGuideTarget(chosen.path, repo.path, { restoreSavedView: true }).catch(err => {
          if (this.disposed) return;
          this.broadcast({
            type: 'hubToast',
            level: 'error',
            message: `Failed to open walkthrough: ${err instanceof Error ? err.message : String(err)}`,
          });
        });
      } else {
        await this.syncWorkerTrustConfig();
        this.emitEmptyWorkspaceState(
          `No .newview.yaml walkthroughs found in "${repo.label}". Run \`newview init\` or draft a walkthrough to get started.`,
        );
      }
    }
  }

  private async openGuideFromCli(guidePathInput: string, opts: { trusted?: boolean } = {}): Promise<void> {
    const absGuide = resolve(guidePathInput);
    if (!existsSync(absGuide)) {
      this.broadcast({
        type: 'hubToast',
        level: 'warning',
        message: `Walkthrough file not found: ${absGuide}`,
      });
      return;
    }
    const repo = await this.addRepoAsync(dirname(absGuide), { trusted: opts.trusted, select: true });
    await this.openGuideTarget(absGuide, repo.path);
  }

  private collectActiveSpaceSidebarGuides(): SidebarGuideItem[] {
    const spaceRepos = this.getActiveSpaceRepos();
    const isMultiRepo = spaceRepos.length > 1;
    const all: SidebarGuideItem[] = [];
    for (const r of spaceRepos) {
      for (const g of r.guides) {
        all.push({
          ...g,
          workspaceLabel: isMultiRepo ? r.label : undefined,
          isActive: this.activeGuide?.guidePath === g.path,
        });
      }
    }
    return this.sortSidebarGuides(all);
  }

  private buildActiveSpaceRepoPills(): SidebarViewModel['activeSpaceRepos'] {
    const spaceRepos = this.getActiveSpaceRepos();
    if (spaceRepos.length < 2) return undefined;
    return spaceRepos.map(r => ({
      path: r.path,
      alias: r.alias,
      label: r.label,
      active: r.path === this.activeRepoPath,
      isTrusted: r.isTrusted,
      guideCount: r.guidesDirty ? r.guideCountFast : r.guides.length,
    }));
  }

  private buildRepoWorkbenchViewModel(repo: WorkspaceRepoEntry | null): RepoWorkbenchViewModel | null {
    if (!repo) return null;
    const loaded = loadRepoWorkbenchConfig(repo.path, repo.isBare);
    const scopeKey = `workbench\0${repo.path}`;
    const runnerStates = this.runner.getStates(scopeKey);
    const actions: LocalWorkbenchActionViewModel[] = loaded.actions.map(action => {
      const risk = inspectWorkbenchActionRisk(repo.path, action, {
        baseBranch: this.baseBranch,
        isTrusted: repo.isTrusted,
        sourcePath: loaded.sourcePath,
      });
      const st = runnerStates[action.id];
      return {
        id: action.id,
        label: action.label,
        ...(action.description ? { description: action.description } : {}),
        group: action.group,
        run: action.run,
        ...(action.cwd ? { cwd: action.cwd } : {}),
        source: action.source,
        params: buildParamViewModels(repo.path, action.params),
        allowAutoRestart: action.allowAutoRestart,
        refreshArtifactsAfter: action.refreshArtifactsAfter,
        modifiedOnBranch: risk.modifiedOnBranch,
        modifiedPaths: risk.modifiedPaths,
        runStatus: st?.status ?? 'idle',
        ...(st?.reason ? { runReason: st.reason } : {}),
        outputTail: st?.outputTail ?? [],
      };
    });

    const localBuildState = runnerStates['__local_build__'];
    if (localBuildState) {
      actions.unshift({
        id: '__local_build__',
        label: 'Local CLI workspace build',
        description: 'Building monorepo packages before local Hub self-restart.',
        group: 'Hub Runtime',
        run: 'node scripts/pack-local-cli.mjs --build-only',
        source: 'workbench',
        params: [],
        allowAutoRestart: false,
        refreshArtifactsAfter: false,
        modifiedOnBranch: false,
        modifiedPaths: [],
        runStatus: localBuildState.status,
        ...(localBuildState.reason ? { runReason: localBuildState.reason } : {}),
        outputTail: localBuildState.outputTail,
      });
    }

    const runtimeInfo = this.buildRuntimeModeInfo();
    return {
      repoPath: repo.path,
      repoAlias: repo.alias,
      repoLabel: repo.label,
      scopeKey,
      isTrusted: repo.isTrusted,
      isBare: repo.isBare,
      ...(loaded.title ? { title: loaded.title } : {}),
      ...(loaded.sourcePath ? { sourcePath: loaded.sourcePath } : {}),
      actions,
      diagnostics: loaded.diagnostics,
      canBuildAndRestartLocal: runtimeInfo.canRestartLocalBuild,
      localBuildActive: this.runtimeMode === 'local-build',
      developerLocalRestartEnabled: runtimeInfo.developerLocalRestartEnabled,
      installedUpdateAvailable: Boolean(runtimeInfo.installedUpdateAvailable),
    };
  }

  private broadcastActiveWorkbench(): void {
    const active = this.repos.find(r => r.path === this.activeRepoPath) ?? null;
    this.lastWorkbenchVm = this.buildRepoWorkbenchViewModel(active);
    this.broadcast({ type: 'repoWorkbenchState', model: this.lastWorkbenchVm });
  }

  private emitEmptyWorkspaceState(message?: string): void {
    const myGen = ++this.analysisGen;
    this.invalidateStaleGuideConfirmations(myGen);
    this.workerClient.cancelWalkthroughInteractive();
    this.workerClient.cancelWalkthroughPhase2();

    this.activeGuide = null;
    this.hydratedAnalysis = null;
    this.lastProjection = null;
    this.lastWalkthroughVm = null;
    this.activeLoadingGuide = null;
    this.lastMapDigest = '';
    if (this.currentHubStage === 'map') {
      this.currentHubStage = 'walkthrough';
    }

    const active = this.repos.find(r => r.path === this.activeRepoPath) ?? null;
    const guides = this.collectActiveSpaceSidebarGuides();
    const activeSpaceRepos = this.buildActiveSpaceRepoPills();
    const hasRepos = this.repos.length > 0;
    const title = hasRepos
      ? `No walkthroughs in ${active?.label ?? 'project space'}`
      : 'Welcome to Newview Hub';
    const resolvedMessage =
      message ??
      (hasRepos
        ? `No .newview.yaml walkthroughs found in ${active?.label ?? 'this space'}. Run \`newview init\`, open Local workbench, or switch Project Space.`
        : 'No project open yet. Click "+ Add" above or run `newview review <path>` to get started.');

    this.lastEmptyState = { title, message: resolvedMessage, hasRepos };

    const sidebar: SidebarViewModel = {
      guides,
      activeGuideId: null,
      activeGuideTitle: null,
      repoLegend: [],
      flows: [],
      viewedCount: 0,
      totalSteps: 0,
      canRestoreCheckout: false,
      isTrusted: Boolean(active?.isTrusted),
      ...(activeSpaceRepos ? { activeSpaceRepos } : {}),
      hasLocalWorkbench: Boolean(active && !active.isBare),
      activeMode: this.currentHubStage === 'workbench' ? 'workbench' : undefined,
      ...(guides.length === 0 ? { emptyWorkspaceMessage: resolvedMessage } : {}),
    };
    this.lastSidebarVm = sidebar;
    this.broadcastActiveWorkbench();
    this.broadcast({ type: 'hubSessionUpdate', session: this.getSessionViewModel() });
    this.broadcast({ type: 'sidebarState', model: sidebar });
    this.broadcast({
      type: 'walkthroughEmpty',
      title,
      message: resolvedMessage,
      hasRepos,
    });
  }

  private emitSidebarOnly(): void {
    const active = this.repos.find(r => r.path === this.activeRepoPath) ?? null;
    const guides = this.collectActiveSpaceSidebarGuides();
    const activeSpaceRepos = this.buildActiveSpaceRepoPills();
    const prev = this.lastSidebarVm;
    const activeMode =
      this.currentHubStage === 'workbench'
        ? 'workbench'
        : this.activeGuide
          ? this.session.getMode(this.activeGuide.documentUri)
          : undefined;
    const next: SidebarViewModel = {
      guides,
      activeGuideId: prev?.activeGuideId ?? null,
      activeGuideTitle: prev?.activeGuideTitle ?? null,
      repoLegend: prev?.repoLegend ?? [],
      flows: prev?.flows ?? [],
      viewedCount: prev?.viewedCount ?? 0,
      totalSteps: prev?.totalSteps ?? 0,
      canRestoreCheckout: prev?.canRestoreCheckout ?? false,
      isTrusted: Boolean(active?.isTrusted),
      ...(activeSpaceRepos ? { activeSpaceRepos } : {}),
      hasLocalWorkbench: Boolean(active && !active.isBare),
      ...(activeMode ? { activeMode } : {}),
      ...(guides.length === 0
        ? {
            emptyWorkspaceMessage:
              this.repos.length === 0
                ? 'No project open. Click "+ Add" above.'
                : `No .newview.yaml walkthroughs found in ${active?.label ?? 'project space'}.`,
          }
        : {}),
    };
    this.lastSidebarVm = next;
    this.broadcast({ type: 'sidebarState', model: next });
  }

  private async refreshWorkspaceAndActiveGuide(opts: { silentLoading?: boolean } = {}): Promise<void> {
    for (const r of this.getActiveSpaceRepos()) {
      await this.discoverRepoGuidesAsync(r);
      this.recordRepoWatchSig(r);
    }
    this.broadcast({ type: 'hubSessionUpdate', session: this.getSessionViewModel() });
    this.broadcastActiveWorkbench();
    if (this.activeGuide) {
      await this.openGuideTarget(this.activeGuide.guidePath, this.activeGuide.repoPath, {
        preserveMode: true,
        silentLoading: opts.silentLoading,
      });
    } else {
      this.emitSidebarOnly();
    }
  }

  async openGuideTarget(
    guidePathOrVirtual: string,
    workspaceRoot?: string,
    opts: {
      preserveMode?: boolean;
      silentLoading?: boolean;
      restoreSavedView?: boolean;
      initialStepId?: string;
    } = {},
  ): Promise<void> {
    const myGen = ++this.analysisGen;
    this.invalidateStaleGuideConfirmations(myGen);

    let repo: WorkspaceRepoEntry | undefined;
    let relPath: string;
    let source: string;
    let isBare = false;
    let diskMtimeMs: number | undefined;
    let diskSha256: string | undefined;
    let documentUri: string;

    const abortOpen = (message: string) => {
      if (this.disposed || myGen !== this.analysisGen) return;
      this.activeLoadingGuide = null;
      this.emitSidebarOnly();
      if (this.lastWalkthroughVm) {
        this.broadcast({ type: 'walkthroughState', model: this.lastWalkthroughVm });
      }
      this.broadcast({ type: 'hubToast', level: 'error', message });
    };

    const bareParsed = parseBareGuideVirtualPath(guidePathOrVirtual);
    if (bareParsed) {
      repo =
        this.repos.find(r => r.path === bareParsed.repoPath) ??
        (await this.addRepoAsync(bareParsed.repoPath, { select: true }));
      if (this.disposed || myGen !== this.analysisGen) return;
      isBare = true;
      relPath = bareParsed.relPath;
      const entry = readTreeEntry(repo.path, 'HEAD', relPath);
      if (!entry) {
        abortOpen(`Bare guide "${relPath}" not found at HEAD.`);
        return;
      }
      const bytes = readBlobBytes(repo.path, entry.oid);
      if (!bytes) {
        abortOpen(`Could not read blob for "${relPath}".`);
        return;
      }
      source = bytes.toString('utf8');
      documentUri = `newview-git://bare/${encodeURIComponent(repo.alias)}/${relPath}`;
    } else {
      const absPath = resolve(guidePathOrVirtual);
      if (!existsSync(absPath)) {
        abortOpen(`Walkthrough not found: ${absPath}`);
        return;
      }
      if (workspaceRoot) {
        const canonRoot = canonicalizeFsPath(workspaceRoot);
        repo = this.repos.find(r => r.path === canonRoot);
      }
      if (!repo) {
        const root = resolveGitRepoRoot(dirname(absPath));
        if (!root) {
          abortOpen(`Walkthrough is not inside a Git repository.`);
          return;
        }
        repo = await this.addRepoAsync(root, { select: true });
        if (this.disposed || myGen !== this.analysisGen) return;
      }
      const relCandidate = computeRepoRelativePathPreservingSubSymlinks(repo.path, absPath);
      const confined = relCandidate ? resolveConfinedPath(repo.path, relCandidate) : null;
      if (!confined) {
        abortOpen(`Walkthrough path escapes repository root.`);
        return;
      }
      const st = statSync(confined);
      relPath = relative(repo.path, confined).replace(/\\/g, '/');
      source = readFileSync(confined, 'utf8');
      diskMtimeMs = st.mtimeMs;
      diskSha256 = sha256Hex(source);
      this.cacheGuideStatDigest(confined, st.mtimeMs, st.size, diskSha256);
      documentUri = `file://${confined.replace(/\\/g, '/')}`;
      guidePathOrVirtual = confined;
    }

    const owningSpace = this.getSpaceForRepo(repo.path);
    const spaceSwitched = Boolean(owningSpace && owningSpace.id !== this.activeSpaceId);
    if (owningSpace) {
      this.activeSpaceId = owningSpace.id;
      owningSpace.activeRepoPath = repo.path;
    }
    if (spaceSwitched) {
      for (const sr of this.getActiveSpaceRepos()) {
        if (sr.guidesDirty) {
          await this.discoverRepoGuidesAsync(sr);
          if (this.disposed || myGen !== this.analysisGen) return;
          this.recordRepoWatchSig(sr);
        }
      }
    }

    const prevRepoPath = this.activeRepoPath;
    this.activeRepoPath = repo.path;
    const prevDocUri = this.activeGuide?.documentUri;
    const nextVersion = ++this.documentVersionCounter;
    this.activeGuide = {
      repoPath: repo.path,
      guidePath: guidePathOrVirtual,
      guideRelPath: relPath,
      documentUri,
      isBare,
      source,
      documentVersion: nextVersion,
      diskMtimeMs,
      diskSha256,
    };

    const prevLastGuide = this.workspaceState.lastGuideByRepo[repo.path];
    const prevSpaceLast = owningSpace ? this.workspaceState.lastGuideBySpace[owningSpace.id] : undefined;
    this.workspaceState.lastGuideByRepo[repo.path] = guidePathOrVirtual;
    if (owningSpace) {
      this.workspaceState.lastGuideBySpace[owningSpace.id] = {
        repoPath: repo.path,
        guidePath: guidePathOrVirtual,
      };
    }
    if (
      prevLastGuide !== guidePathOrVirtual ||
      spaceSwitched ||
      prevRepoPath !== repo.path ||
      prevSpaceLast?.guidePath !== guidePathOrVirtual
    ) {
      await this.persistWorkspaceStateAsync();
      if (this.disposed || myGen !== this.analysisGen) return;
    }

    if (opts.restoreSavedView) {
      const viewKey = makeGuideViewKey(repo.path, guidePathOrVirtual);
      const savedView = this.workspaceState.lastViewByGuide[viewKey];
      if (savedView) {
        if (savedView.mode === 'step' && savedView.stepId) {
          this.session.setActiveStep(
            documentUri,
            savedView.stepId,
            savedView.flowId,
            undefined,
            savedView.stepRepo,
            savedView.stepGuide,
            savedView.occurrenceIndex,
          );
        } else {
          this.session.setMode(documentUri, savedView.mode);
        }
        this.currentHubStage = savedView.stage ?? 'walkthrough';
        this.currentMapTab = savedView.mapTab ?? 'walkthrough';
        this.currentIntroTab = savedView.introTab ?? 'walkthrough';
      } else if (!opts.preserveMode && prevDocUri !== documentUri) {
        this.session.setMode(documentUri, 'intro');
        this.currentHubStage = 'walkthrough';
      }
    } else if (!opts.preserveMode && prevDocUri !== documentUri) {
      this.session.setMode(documentUri, 'intro');
      if (this.currentHubStage === 'workbench') {
        this.currentHubStage = 'walkthrough';
      }
    }

    if (prevRepoPath !== repo.path || !this.lastWorkbenchVm || this.lastWorkbenchVm.repoPath !== repo.path) {
      this.broadcastActiveWorkbench();
    }

    const sourceHash = diskSha256 ?? sha256Hex(source);
    const trustedRoots = this.repos.filter(r => r.isTrusted).map(r => r.path).sort();
    const selectedRefs = this.session.getSelectedParticipantRefs();
    const filterTrusted = Boolean(repo.isTrusted && repo.filterTrusted && this.session.isRepoFilterTrusted(repo.path));
    const cacheKey = computeGuideMemoryCacheKey({
      cwd: repo.path,
      relPath,
      baseBranch: this.baseBranch,
      isTrusted: Boolean(repo.isTrusted),
      filterTrusted,
      sourceHash,
      clonesPath: this.clonesPath,
      selectedRefs,
      trustedWorkspaceRoots: trustedRoots,
    });

    const applyInitialStepIfRequested = (snap: AnalyzedGuideSnapshot | null): void => {
      if (!opts.initialStepId || !snap) return;
      const targetId = opts.initialStepId;
      const primaryMatch = snap.openedGuide.steps.find(s => s.id === targetId);
      if (primaryMatch) {
        this.session.setActiveStep(
          documentUri,
          primaryMatch.id,
          null,
          undefined,
          snap.openedGuide.repo,
          snap.openedGuide.id,
          undefined,
          { resetForkStack: true },
        );
        this.currentHubStage = 'walkthrough';
        return;
      }
      for (const ag of snap.analyzedByGuide.values()) {
        const match = ag.guide.steps.find(s => s.id === targetId);
        if (match) {
          this.session.setActiveStep(
            documentUri,
            match.id,
            null,
            undefined,
            ag.guide.repo,
            ag.guide.id,
            undefined,
            { resetForkStack: true },
          );
          this.currentHubStage = 'walkthrough';
          return;
        }
      }
      this.session.setMode(documentUri, 'intro');
      this.currentHubStage = 'walkthrough';
      this.broadcast({
        type: 'hubToast',
        level: 'warning',
        message: `Step "${targetId}" no longer exists in this guide; opened introduction instead.`,
      });
    };

    const cachedSnap = this.session.getAnalysisCacheEntry<AnalyzedGuideSnapshot>(cacheKey);
    const activeMode = opts.initialStepId ? 'step' : this.session.getMode(documentUri);
    const needsLocalPlans = activeMode === 'test-locally' && cachedSnap?.localPlansResolved === false;
    if (
      cachedSnap &&
      cachedSnap.loadPhase === 'full' &&
      !needsLocalPlans &&
      isAnalyzedSnapshotFreshOnDisk(cachedSnap, repo.path, Boolean(repo.isTrusted))
    ) {
      this.workerClient.cancelWalkthroughInteractive();
      this.workerClient.cancelWalkthroughPhase2();
      this.activeLoadingGuide = null;
      this.lastEmptyState = null;
      this.hydratedAnalysis = cachedSnap;
      applyInitialStepIfRequested(cachedSnap);
      this.projectAndBroadcast(undefined, false);
      this.recordRepoWatchSig(repo);
      return;
    }

    const quickMeta = parseGuideTitleQuick(
      source.slice(0, GUIDE_HEADER_SNIPPET_BYTES),
      basename(relPath, '.newview.yaml'),
    );
    const loadingRepo = quickMeta.repo ?? repo.alias;

    if (!opts.silentLoading) {
      const loadingMsg = `Loading ${quickMeta.title}…`;
      this.activeLoadingGuide = { id: quickMeta.id, title: quickMeta.title, repo: loadingRepo };

      const activeSpaceRepos = this.buildActiveSpaceRepoPills();
      const loadingSidebar: SidebarViewModel = {
        guides: this.collectActiveSpaceSidebarGuides(),
        activeGuideId: quickMeta.id,
        activeGuideTitle: quickMeta.title,
        repoLegend: this.lastSidebarVm?.repoLegend ?? [],
        flows: [],
        viewedCount: 0,
        totalSteps: 0,
        canRestoreCheckout: this.lastSidebarVm?.canRestoreCheckout ?? false,
        isTrusted: Boolean(repo.isTrusted),
        loadingMessage: loadingMsg,
        ...(activeSpaceRepos ? { activeSpaceRepos } : {}),
        hasLocalWorkbench: !repo.isBare,
      };
      this.lastSidebarVm = loadingSidebar;
      this.broadcast({ type: 'sidebarState', model: loadingSidebar });
      this.broadcast({
        type: 'walkthroughLoading',
        guideId: quickMeta.id,
        guideTitle: quickMeta.title,
        repo: loadingRepo,
      });
    }

    await this.syncWorkerTrustConfig();
    if (this.disposed || myGen !== this.analysisGen) return;

    const activeSelection = this.session.getActiveStepSelection(documentUri);
    const rpcParams = {
      cwd: repo.path,
      documentPath: isBare ? relPath : guidePathOrVirtual,
      guideRelPath: relPath,
      source,
      baseBranch: this.baseBranch,
      selectedRefs,
      isHistoricalReadOnly: isBare,
      activeStepId: opts.initialStepId ?? activeSelection?.stepId,
      mode: activeMode,
      useDiskCache: true,
      walkthroughCacheRoot: this.walkthroughCacheRoot,
    };

    try {
      const phase1Bundle = await this.workerClient.walkthroughPhase1(rpcParams, { cancelPrevious: true });
      if (this.disposed || myGen !== this.analysisGen) return;

      if (phase1Bundle.kind === 'analysis' && phase1Bundle.snapshot) {
        this.hydratedAnalysis = hydrateAnalyzedSnapshot(phase1Bundle.snapshot);
        this.hydratedAnalysis.cacheKey = cacheKey;
        if (this.hydratedAnalysis.loadPhase === 'full') {
          this.session.setAnalysisCacheEntry(cacheKey, this.hydratedAnalysis);
        }
      } else {
        this.hydratedAnalysis = null;
      }

      this.activeLoadingGuide = null;
      this.lastEmptyState = null;
      applyInitialStepIfRequested(this.hydratedAnalysis);
      this.projectAndBroadcast(phase1Bundle, false);
      this.recordRepoWatchSig(repo);

      if (phase1Bundle.kind === 'analysis' && phase1Bundle.snapshot && phase1Bundle.snapshot.loadPhase !== 'full') {
        const phase2Params = {
          ...rpcParams,
          ...(this.hydratedAnalysis
            ? {
                preValidatedGuide: this.hydratedAnalysis.openedGuide,
                preValidatedSourceHash: phase1Bundle.sourceHash,
              }
            : {}),
          ...(phase1Bundle.preParsedPointerLocations
            ? { preParsedPointerLocations: phase1Bundle.preParsedPointerLocations }
            : {}),
        };
        void this.workerClient
          .walkthroughPhase2(phase2Params, { cancelPrevious: true })
          .then(phase2Bundle => {
            if (this.disposed || myGen !== this.analysisGen) return;
            if (phase2Bundle.kind === 'analysis' && phase2Bundle.snapshot) {
              this.hydratedAnalysis = hydrateAnalyzedSnapshot(phase2Bundle.snapshot);
              this.hydratedAnalysis.cacheKey = cacheKey;
              if (this.hydratedAnalysis.loadPhase === 'full') {
                this.session.setAnalysisCacheEntry(cacheKey, this.hydratedAnalysis);
              }
            }
            this.projectAndBroadcast(phase2Bundle, true);
            this.recordRepoWatchSig(repo!);
          })
          .catch(err => {
            if (err instanceof WorkerCancelledError) return;
            if (this.disposed || myGen !== this.analysisGen) return;
            this.broadcast({
              type: 'hubToast',
              level: 'warning',
              message: `Background walkthrough analysis failed: ${err instanceof Error ? err.message : String(err)}`,
            });
          });
      }
    } catch (err) {
      if (err instanceof WorkerCancelledError) return;
      if (this.disposed || myGen !== this.analysisGen) return;
      this.activeLoadingGuide = null;
      this.emitSidebarOnly();
      if (this.lastWalkthroughVm) {
        this.broadcast({ type: 'walkthroughState', model: this.lastWalkthroughVm });
      }
      this.broadcast({
        type: 'hubToast',
        level: 'error',
        message: `Failed to load walkthrough: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  private projectAndBroadcast(
    bundle?: Parameters<typeof projectWalkthroughFromBundle>[0]['bundle'],
    isEnrichment = false,
    opts: { revalidateLocalPlans?: boolean } = {},
  ): void {
    const activeGuide = this.activeGuide;
    if (!activeGuide) return;
    this.lastEmptyState = null;
    const repo = this.repos.find(r => r.path === activeGuide.repoPath);
    const trustedRoots = this.repos.filter(r => r.isTrusted).map(r => r.path);

    const projected = projectWalkthroughFromBundle({
      ...(bundle ? { bundle } : {}),
      ...(this.hydratedAnalysis ? { hydratedAnalysis: this.hydratedAnalysis } : {}),
      cwd: activeGuide.repoPath,
      documentUri: activeGuide.documentUri,
      documentPath: activeGuide.isBare ? activeGuide.guideRelPath : activeGuide.guidePath,
      guideRelPath: activeGuide.guideRelPath,
      documentVersion: activeGuide.documentVersion,
      source: activeGuide.source,
      baseBranch: this.baseBranch,
      isTrusted: Boolean(repo?.isTrusted),
      isHistoricalReadOnly: activeGuide.isBare,
      clonesPath: this.clonesPath,
      trustedWorkspaceRoots: trustedRoots,
      runner: this.runner,
      recoveryJournalPath: this.recoveryJournalPath,
      revalidateLocalPlans: opts.revalidateLocalPlans,
      session: this.session,
    });

    if (opts.revalidateLocalPlans && this.hydratedAnalysis) {
      this.hydratedAnalysis.resolvedPlans = projected.resolvedPlans;
      this.hydratedAnalysis.localPlansResolved = true;
    }

    this.lastProjection = projected;
    this.lastWalkthroughVm = projected.viewModel;

    const activeSpaceRepos = this.buildActiveSpaceRepoPills();
    const sidebar: SidebarViewModel = {
      guides: this.collectActiveSpaceSidebarGuides(),
      activeGuideId: projected.viewModel.guideId,
      activeGuideTitle: projected.viewModel.guideTitle,
      repoLegend: projected.sidebar.repoLegend,
      flows: projected.sidebar.flows,
      viewedCount: projected.sidebar.viewedCount,
      totalSteps: projected.sidebar.totalSteps,
      canRestoreCheckout: Boolean(projected.viewModel.pendingRecovery),
      isTrusted: Boolean(repo?.isTrusted),
      ...(activeSpaceRepos ? { activeSpaceRepos } : {}),
      hasLocalWorkbench: Boolean(repo && !repo.isBare),
      activeMode: this.currentHubStage === 'workbench' ? 'workbench' : projected.viewModel.mode,
    };
    this.lastSidebarVm = sidebar;
    this.recordLastViewForActiveGuide(true);

    this.broadcast({ type: 'hubSessionUpdate', session: this.getSessionViewModel() });
    this.broadcast({ type: 'sidebarState', model: sidebar });
    this.broadcast({
      type: isEnrichment ? 'walkthroughEnrichment' : 'walkthroughState',
      model: projected.viewModel,
    });
    const mapModel = buildMapViewModel(projected.viewModel);
    const mapDigest = JSON.stringify({
      id: mapModel.guideId,
      title: mapModel.guideTitle,
      ret: mapModel.returnTarget ?? null,
      wm: mapModel.walkthroughMap,
      am: mapModel.architectureMap,
      legend: mapModel.repoLegend,
    });
    if (mapDigest !== this.lastMapDigest) {
      this.lastMapDigest = mapDigest;
      this.broadcast({ type: 'mapState', model: mapModel });
    }
  }

  private reprojectCurrent(opts: { revalidateLocalPlans?: boolean } = {}): void {
    if (!this.activeGuide) return;
    this.projectAndBroadcast(undefined, false, opts);
  }

  private invalidateStaleGuideConfirmations(newGen: number): void {
    for (const [id, pending] of [...this.pendingConfirmations.entries()]) {
      if (pending.analysisGen !== undefined && pending.analysisGen !== newGen) {
        this.pendingConfirmations.delete(id);
        this.broadcast({ type: 'hubModalDismiss', confirmId: id });
      }
    }
  }

  private createConfirmation(params: {
    kind: string;
    repo: string;
    canonicalActionDigest: string;
    bindAnalysisGen?: boolean;
    title: string;
    message: string;
    detail?: string;
    warning?: string;
    confirmLabel: string;
    cancelLabel?: string;
    danger?: boolean;
    inputSpec?: HubModalViewModel['inputSpec'];
    checkboxSpec?: HubModalViewModel['checkboxSpec'];
    execute: (input?: string, checked?: boolean) => Promise<HubIntentResponse>;
  }): HubIntentResponse {
    const now = Date.now();
    for (const [id, item] of [...this.pendingConfirmations.entries()]) {
      if (item.expiresAt < now) {
        this.pendingConfirmations.delete(id);
      }
    }

    const confirmId = randomBytes(18).toString('base64url');
    const modal: HubModalViewModel = {
      confirmId,
      kind: params.kind,
      title: params.title,
      message: params.message,
      ...(params.detail ? { detail: params.detail } : {}),
      ...(params.warning ? { warning: params.warning } : {}),
      confirmLabel: params.confirmLabel,
      ...(params.cancelLabel ? { cancelLabel: params.cancelLabel } : {}),
      ...(params.danger ? { danger: true } : {}),
      ...(params.inputSpec ? { inputSpec: params.inputSpec } : {}),
      ...(params.checkboxSpec ? { checkboxSpec: params.checkboxSpec } : {}),
    };

    this.pendingConfirmations.set(confirmId, {
      confirmId,
      kind: params.kind,
      repo: params.repo,
      canonicalActionDigest: params.canonicalActionDigest,
      sessionGeneration: this.sessionGeneration,
      ...(params.bindAnalysisGen ? { analysisGen: this.analysisGen } : {}),
      expiresAt: now + CONFIRM_TTL_MS,
      modal,
      execute: params.execute,
    });

    this.broadcast({ type: 'hubModal', modal });
    return { ok: true, confirmModal: modal };
  }

  async resolveConfirmation(
    confirmId: string,
    action: 'confirm' | 'cancel',
    input?: string,
    checked?: boolean,
  ): Promise<HubIntentResponse> {
    const pending = this.pendingConfirmations.get(confirmId);
    if (!pending) {
      return { ok: false, error: 'Confirmation not found, already used, or expired.' };
    }
    this.pendingConfirmations.delete(confirmId);
    this.broadcast({ type: 'hubModalDismiss', confirmId });

    if (Date.now() > pending.expiresAt) {
      return { ok: false, error: 'Confirmation expired (120s TTL exceeded). Please retry the action.' };
    }
    if (pending.sessionGeneration !== this.sessionGeneration) {
      return { ok: false, error: 'Session state changed before confirmation completed. Please retry.' };
    }
    if (pending.analysisGen !== undefined && pending.analysisGen !== this.analysisGen) {
      return { ok: false, error: 'Walkthrough analysis updated before confirmation completed. Please retry.' };
    }
    if (action === 'cancel') {
      return { ok: true };
    }

    try {
      return await pending.execute(input, checked);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.broadcast({ type: 'hubToast', level: 'error', message });
      return { ok: false, error: message };
    }
  }

  private assertActiveGuideDiskContinuity(expectedMtimeMs?: number, expectedSha256?: string): {
    absPath: string;
    currentSource: string;
  } {
    const active = this.activeGuide;
    if (!active || active.isBare) {
      throw new Error('Cannot modify a read-only or bare-repository walkthrough.');
    }
    const repo = this.repos.find(r => r.path === active.repoPath);
    if (!repo || !repo.isTrusted) {
      throw new Error('Enable session trust for this repository before editing walkthrough files.');
    }
    const st = statSync(active.guidePath);
    const currentSource = readFileSync(active.guidePath, 'utf8');
    const currentHash = sha256Hex(currentSource);
    if (
      (expectedMtimeMs !== undefined && Math.abs(st.mtimeMs - expectedMtimeMs) > 1 && currentHash !== expectedSha256) ||
      (expectedSha256 !== undefined && currentHash !== expectedSha256)
    ) {
      throw new Error('Walkthrough file changed on disk while awaiting confirmation. Reload and retry.');
    }
    return { absPath: active.guidePath, currentSource };
  }

  getSnapshotDiffByKey(key: string): FullFileDiffRecord | null {
    if (!/^[a-f0-9]{24}$/.test(key)) return null;
    const rec = this.diffModalCache.get(key);
    if (!rec) return null;
    this.diffModalCache.delete(key);
    this.diffModalCache.set(key, rec);
    return rec;
  }

  getActiveYamlSource(): HubYamlSourceResult | null {
    const active = this.activeGuide;
    if (!active) return null;
    let content = active.source;
    let redacted = false;
    const secrets = scanGuideSecrets(content, { file: active.guideRelPath, kind: 'guide' });
    if (secrets.length > 0) {
      content = redactText(content);
      redacted = true;
    }
    const activeRepoAlias = this.lastWalkthroughVm?.repo ?? basename(active.repoPath);
    const activeGuideId = this.lastWalkthroughVm?.guideId;
    const diagnostics = (this.lastWalkthroughVm?.diagnostics ?? [])
      .filter(d => {
        if (typeof d.guideLine !== 'number' || d.guideLine <= 0) return false;
        if (d.repo && d.repo !== activeRepoAlias) return false;
        if (d.guide && activeGuideId && d.guide !== activeGuideId) return false;
        return true;
      })
      .map(d => ({
        line: d.guideLine!,
        severity: d.severity,
        code: d.code,
        message: d.message,
      }));
    return {
      path: active.guideRelPath,
      repo: activeRepoAlias,
      content,
      ...(redacted ? { redacted: true } : {}),
      ...(!active.isBare ? { localFilePath: active.guideRelPath } : {}),
      diagnostics,
    };
  }

  async queryDecisionsAsync(input: {
    text?: string;
    path?: string;
    symbol?: string;
    tag?: string;
    line?: number;
    repo?: string;
    repoPath?: string;
    allSpaces?: boolean;
    limit?: number;
  }): Promise<HubDecisionsResult> {
    return executeDecisionsQueryAsync({
      input,
      allRepos: this.repos,
      activeSpaceRepos: this.getActiveSpaceRepos(),
      getSpaceForRepo: repoPath => this.getSpaceForRepo(repoPath),
      ensureRepoGuidesDiscovered: async repo => {
        await this.discoverRepoGuidesAsync(repo);
      },
      workerClient: this.workerClient,
      baseBranch: this.baseBranch,
      clonesPath: this.clonesPath,
      cacheRoot: this.cacheRoot,
    });
  }

  private findDiffEntryForRepoPath(repoAlias: string, targetPath: string): {
    cwd: string;
    entry: DiffFileEntry;
    isDraft: boolean;
    isTrusted: boolean;
  } | null {
    const ag = this.lastProjection?.getAnalysisForRepo(repoAlias);
    if (!ag) return null;
    const entry = ag.diffFiles.find(
      f =>
        (f.after?.path ?? f.before?.path) === targetPath ||
        f.after?.path === targetPath ||
        f.before?.path === targetPath,
    );
    if (!entry) return null;
    const trustedRoots = this.repos.filter(r => r.isTrusted).map(r => r.path);
    return {
      cwd: ag.cwd,
      entry,
      isDraft: ag.isDraft,
      isTrusted: isDirWithinRoots(ag.cwd, trustedRoots),
    };
  }

  private buildActionContext(): ControllerActionContext {
    const self = this;
    return {
      baseBranch: this.baseBranch,
      recoveryJournalPath: this.recoveryJournalPath,
      canSelfRestart: this.canSelfRestart,
      watcherManager: this.watcherManager,
      runner: this.runner,
      get repos() {
        return self.repos;
      },
      get activeRepoPath() {
        return self.activeRepoPath;
      },
      get activeGuide() {
        return self.activeGuide;
      },
      get hydratedAnalysis() {
        return self.hydratedAnalysis;
      },
      get lastProjection() {
        return self.lastProjection;
      },
      get lastWalkthroughVm() {
        return self.lastWalkthroughVm;
      },
      isDisposed: () => this.disposed,
      isDeveloperLocalRestartEnabled: () => this.isDeveloperLocalRestartEnabled(),
      checkInstalledBundleChanged: this.checkInstalledBundleChanged,
      markInstalledUpdateAvailable: this.markInstalledUpdateAvailable,
      requestHubRestart: this.requestHubRestart,
      createConfirmation: params => this.createConfirmation(params),
      assertActiveGuideDiskContinuity: (m, s) => this.assertActiveGuideDiskContinuity(m, s),
      refreshWorkspaceAndActiveGuide: opts => this.refreshWorkspaceAndActiveGuide(opts),
      openGuideTarget: (g, w, o) => this.openGuideTarget(g, w, o),
      broadcast: msg => this.broadcast(msg),
      broadcastActiveWorkbench: () => this.broadcastActiveWorkbench(),
      broadcastSessionUpdate: () => this.broadcast({ type: 'hubSessionUpdate', session: this.getSessionViewModel() }),
    };
  }

  async handleIntent(
    surface: WebviewSurface,
    rawIntent: unknown,
    options: { editorScheme?: string } = {},
  ): Promise<HubIntentResponse> {
    const intent = validateWebviewIntent(rawIntent, surface);
    if (!intent) {
      return { ok: false, error: `Invalid or disallowed intent for surface "${surface}".` };
    }

    const effectiveEditor = normalizeEditorScheme(options.editorScheme ?? this.editorScheme);
    const activeDocUri = this.activeGuide?.documentUri;

    switch (intent.type) {
      case 'ready': {
        for (const initMsg of this.getInitialMessagesForClient()) {
          this.broadcast(initMsg);
        }
        return { ok: true };
      }

      case 'addWorkspaceRepo': {
        try {
          const targetSpaceId = intent.createNewSpace ? undefined : intent.spaceId;
          const repo = await this.addRepoAsync(intent.path, {
            select: true,
            spaceId: targetSpaceId,
            createNewSpace: intent.createNewSpace,
            spaceName: intent.spaceName,
          });
          this.recordBrowseParentForConfirmedRepo(repo.path);
          this.broadcast({ type: 'hubSessionUpdate', session: this.getSessionViewModel() });
          this.broadcastActiveWorkbench();
          const chosen = this.pickDefaultGuideForRepo(repo);
          if (chosen) {
            await this.openGuideTarget(chosen.path, repo.path, { restoreSavedView: true });
          } else {
            await this.syncWorkerTrustConfig();
            this.emitEmptyWorkspaceState(`Added "${repo.label}" (0 walkthroughs found).`);
          }
          const ownerSpace = this.getSpaceForRepo(repo.path);
          return {
            ok: true,
            closeMapView: true,
            toast: {
              level: 'info',
              message: ownerSpace
                ? `Opened "${repo.label}" in space "${ownerSpace.name}".`
                : `Added repository "${repo.label}".`,
            },
          };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }

      case 'selectProjectSpace': {
        const space = this.spaces.find(s => s.id === intent.spaceId);
        if (!space) return { ok: false, error: 'Project space not found.' };
        this.activeSpaceId = space.id;
        this.currentHubStage = 'walkthrough';
        const mounted = this.getActiveSpaceRepos();
        for (const r of mounted) {
          if (r.guidesDirty) {
            await this.discoverRepoGuidesAsync(r);
            this.recordRepoWatchSig(r);
          }
        }
        const savedSpaceGuide = this.workspaceState.lastGuideBySpace[space.id];
        const targetRepo =
          (savedSpaceGuide ? mounted.find(r => r.path === savedSpaceGuide.repoPath) : null) ??
          mounted.find(r => r.path === space.activeRepoPath) ??
          mounted[0] ??
          null;
        this.activeRepoPath = targetRepo?.path ?? null;
        if (targetRepo) space.activeRepoPath = targetRepo.path;
        await this.persistWorkspaceStateAsync();
        this.broadcast({ type: 'hubSessionUpdate', session: this.getSessionViewModel() });
        this.broadcastActiveWorkbench();

        if (targetRepo) {
          const chosen = this.pickDefaultGuideForRepo(targetRepo);
          if (chosen) {
            await this.openGuideTarget(chosen.path, targetRepo.path, { restoreSavedView: true });
          } else {
            this.emitEmptyWorkspaceState();
          }
        } else {
          this.emitEmptyWorkspaceState(
            `No accessible repositories in space "${space.name}" (saved paths are currently unavailable on disk).`,
          );
        }
        return { ok: true, closeMapView: true };
      }

      case 'createProjectSpace': {
        try {
          const repo = await this.addRepoAsync(intent.repoPath, {
            select: true,
            createNewSpace: true,
            spaceName: intent.name,
          });
          this.recordBrowseParentForConfirmedRepo(repo.path);
          this.broadcast({ type: 'hubSessionUpdate', session: this.getSessionViewModel() });
          this.broadcastActiveWorkbench();
          const chosen = this.pickDefaultGuideForRepo(repo);
          if (chosen) {
            await this.openGuideTarget(chosen.path, repo.path, { restoreSavedView: true });
          } else {
            await this.syncWorkerTrustConfig();
            this.emitEmptyWorkspaceState(`Created space with "${repo.label}" (0 walkthroughs found).`);
          }
          const owner = this.getSpaceForRepo(repo.path);
          return {
            ok: true,
            closeMapView: true,
            toast: { level: 'info', message: `Opened space "${owner?.name ?? repo.label}".` },
          };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }

      case 'renameProjectSpace': {
        const space = this.spaces.find(s => s.id === intent.spaceId);
        if (!space) return { ok: false, error: 'Project space not found.' };
        const cleanName = intent.name.trim().slice(0, 80);
        if (!cleanName) return { ok: false, error: 'Space name cannot be empty.' };
        space.name = cleanName;
        await this.persistWorkspaceStateAsync();
        this.broadcast({ type: 'hubSessionUpdate', session: this.getSessionViewModel() });
        return { ok: true, toast: { level: 'info', message: `Renamed space to "${cleanName}".` } };
      }

      case 'addRepoToSpace': {
        const space = this.spaces.find(s => s.id === intent.spaceId);
        if (!space) return { ok: false, error: 'Target project space not found.' };
        try {
          const hadTrusted = space.repoPaths.some(p => this.repos.find(r => r.path === p)?.isTrusted);
          const repo = await this.addRepoAsync(intent.path, {
            select: true,
            spaceId: space.id,
          });
          this.recordBrowseParentForConfirmedRepo(repo.path);
          this.broadcast({ type: 'hubSessionUpdate', session: this.getSessionViewModel() });
          this.broadcastActiveWorkbench();
          const chosen = this.pickDefaultGuideForRepo(repo);
          if (chosen) {
            await this.openGuideTarget(chosen.path, repo.path, { restoreSavedView: true });
          } else {
            await this.syncWorkerTrustConfig();
            this.emitEmptyWorkspaceState(`Added "${repo.label}" to "${space.name}" (0 walkthroughs found).`);
          }
          const trustNotice =
            hadTrusted && !repo.isTrusted
              ? ' (Read-only until you explicitly trust this repository.)'
              : '';
          return {
            ok: true,
            closeMapView: true,
            toast: {
              level: hadTrusted && !repo.isTrusted ? 'warning' : 'info',
              message: `Added "${repo.label}" to space "${space.name}".${trustNotice}`,
            },
          };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }

      case 'deleteProjectSpace': {
        const space = this.spaces.find(s => s.id === intent.spaceId);
        if (!space) return { ok: false, error: 'Project space not found.' };
        const spaceRepos = space.repoPaths
          .map(p => this.repos.find(r => r.path === p))
          .filter((r): r is WorkspaceRepoEntry => Boolean(r));
        const runningServices = this.runner
          .getRunningServices()
          .filter(svc => spaceRepos.some(r => svc.scopeKey.split('\0')[0] === r.alias || svc.scopeKey === `workbench\0${r.path}`));

        return this.createConfirmation({
          kind: 'deleteProjectSpace',
          repo: space.name,
          canonicalActionDigest: sha256Hex(`delete-space:${space.id}:${space.repoPaths.join(',')}`),
          title: `Delete project space "${space.name}"?`,
          message: `Removes ${space.repoPaths.length} repository link(s) from Hub, stops any running services/commands for this space, and revokes remembered trust. Files on disk are never touched.`,
          detail: space.repoPaths.join('\n'),
          warning:
            runningServices.length > 0
              ? `${runningServices.length} managed service(s) are currently running in this space and will be stopped.`
              : undefined,
          confirmLabel: 'Delete space',
          danger: true,
          execute: async () => {
            for (const svc of runningServices) {
              await this.runner.stopService(svc.actionKey, svc.scopeKey);
            }
            for (const r of spaceRepos) {
              await this.runner.stopScopeProcesses(`workbench\0${r.path}`);
              this.watcherManager.unwatchRepo(r.path);
              this.lastObservedWatchSigs.delete(r.path);
              this.session.clearAnalysisCacheForRoot(r.path);
              this.session.revokeRepoFilterTrust(r.path);
              this.workspaceState.trustedRepos = this.workspaceState.trustedRepos.filter(t => t.path !== r.path);
            }
            const removedSet = new Set(space.repoPaths);
            this.repos = this.repos.filter(r => !removedSet.has(r.path));
            this.spaces = this.spaces.filter(s => s.id !== space.id);
            delete this.workspaceState.lastGuideBySpace[space.id];

            const wasActive = this.activeSpaceId === space.id;
            if (wasActive) {
              const nextSpace = this.spaces[0] ?? null;
              this.activeSpaceId = nextSpace?.id ?? null;
              const nextMounted = this.getActiveSpaceRepos();
              this.activeRepoPath =
                nextMounted.find(r => r.path === nextSpace?.activeRepoPath)?.path ?? nextMounted[0]?.path ?? null;
              this.currentHubStage = 'walkthrough';
            }
            await this.persistWorkspaceStateAsync();
            await this.syncWorkerTrustConfig();

            if (wasActive) {
              const nextRepo = this.repos.find(r => r.path === this.activeRepoPath) ?? null;
              if (nextRepo) {
                for (const sr of this.getActiveSpaceRepos()) {
                  if (sr.guidesDirty) {
                    await this.discoverRepoGuidesAsync(sr);
                    this.recordRepoWatchSig(sr);
                  }
                }
                this.broadcastActiveWorkbench();
                const chosen = this.pickDefaultGuideForRepo(nextRepo);
                if (chosen) {
                  await this.openGuideTarget(chosen.path, nextRepo.path, { restoreSavedView: true });
                } else {
                  this.emitEmptyWorkspaceState();
                }
              } else {
                this.emitEmptyWorkspaceState();
              }
            } else {
              this.broadcast({ type: 'hubSessionUpdate', session: this.getSessionViewModel() });
              this.emitSidebarOnly();
            }
            return {
              ok: true,
              closeMapView: wasActive,
              toast: { level: 'info', message: `Deleted project space "${space.name}".` },
            };
          },
        });
      }

      case 'selectWorkspaceRepo': {
        const canon = canonicalizeFsPath(intent.path);
        const repo = this.repos.find(r => r.path === canon || r.path === intent.path);
        if (!repo) return { ok: false, error: 'Repository is not open in this Hub session.' };
        const ownerSpace = this.getSpaceForRepo(repo.path);
        if (ownerSpace) {
          this.activeSpaceId = ownerSpace.id;
          ownerSpace.activeRepoPath = repo.path;
        }
        this.activeRepoPath = repo.path;
        this.currentHubStage = 'walkthrough';
        await this.discoverRepoGuidesAsync(repo);
        this.recordRepoWatchSig(repo);
        await this.persistWorkspaceStateAsync();
        this.broadcast({ type: 'hubSessionUpdate', session: this.getSessionViewModel() });
        this.broadcastActiveWorkbench();
        const chosen = this.pickDefaultGuideForRepo(repo);
        if (chosen) {
          await this.openGuideTarget(chosen.path, repo.path, { restoreSavedView: true });
        } else {
          this.emitEmptyWorkspaceState();
        }
        return { ok: true, closeMapView: true };
      }

      case 'removeWorkspaceRepo': {
        const canon = canonicalizeFsPath(intent.path);
        const repo = this.repos.find(r => r.path === canon || r.path === intent.path);
        if (!repo) return { ok: false, error: 'Repository is not open in this Hub session.' };

        const runningForRepo = this.runner
          .getRunningServices()
          .filter(svc => svc.scopeKey.split('\0')[0] === repo.alias || svc.scopeKey === `workbench\0${repo.path}`);

        const performRemove = async (): Promise<HubIntentResponse> => {
          for (const svc of runningForRepo) {
            await this.runner.stopService(svc.actionKey, svc.scopeKey);
          }
          await this.runner.stopScopeProcesses(`workbench\0${repo.path}`);
          this.watcherManager.unwatchRepo(repo.path);
          this.lastObservedWatchSigs.delete(repo.path);
          this.repos = this.repos.filter(r => r.path !== repo.path);
          this.session.clearAnalysisCacheForRoot(repo.path);
          this.session.revokeRepoFilterTrust(repo.path);
          this.workspaceState.trustedRepos = this.workspaceState.trustedRepos.filter(t => t.path !== repo.path);

          const ownerSpace = this.getSpaceForRepo(repo.path);
          if (ownerSpace) {
            ownerSpace.repoPaths = ownerSpace.repoPaths.filter(p => p !== repo.path);
            if (ownerSpace.repoPaths.length === 0) {
              this.spaces = this.spaces.filter(s => s.id !== ownerSpace.id);
              delete this.workspaceState.lastGuideBySpace[ownerSpace.id];
              if (this.activeSpaceId === ownerSpace.id) {
                this.activeSpaceId = this.spaces[0]?.id ?? null;
              }
            } else if (ownerSpace.activeRepoPath === repo.path) {
              ownerSpace.activeRepoPath = ownerSpace.repoPaths[0];
            }
          }

          const wasActive = this.activeRepoPath === repo.path || this.activeGuide?.repoPath === repo.path;
          if (wasActive) {
            const activeSpaceRepos = this.getActiveSpaceRepos();
            const curSpace = this.getActiveSpace();
            this.activeRepoPath =
              activeSpaceRepos.find(r => r.path === curSpace?.activeRepoPath)?.path ??
              activeSpaceRepos[0]?.path ??
              null;
            this.currentHubStage = 'walkthrough';
          }
          await this.persistWorkspaceStateAsync();
          await this.syncWorkerTrustConfig();

          if (wasActive) {
            const nextRepo = this.repos.find(r => r.path === this.activeRepoPath) ?? null;
            if (nextRepo) {
              for (const sr of this.getActiveSpaceRepos()) {
                if (sr.guidesDirty) {
                  await this.discoverRepoGuidesAsync(sr);
                  this.recordRepoWatchSig(sr);
                }
              }
              this.broadcastActiveWorkbench();
              const chosen = this.pickDefaultGuideForRepo(nextRepo);
              if (chosen) {
                await this.openGuideTarget(chosen.path, nextRepo.path, { restoreSavedView: true });
              } else {
                this.emitEmptyWorkspaceState();
              }
            } else {
              this.emitEmptyWorkspaceState();
            }
          } else {
            this.broadcast({ type: 'hubSessionUpdate', session: this.getSessionViewModel() });
            this.emitSidebarOnly();
          }
          return {
            ok: true,
            closeMapView: wasActive,
            toast: { level: 'info', message: `Removed "${repo.label}" from workspace.` },
          };
        };

        if (runningForRepo.length > 0) {
          return this.createConfirmation({
            kind: 'removeWorkspaceRepo',
            repo: repo.alias,
            canonicalActionDigest: sha256Hex(`remove-repo:${repo.path}`),
            title: `Stop ${runningForRepo.length} running service(s) and remove "${repo.label}"?`,
            message: `This repository has ${runningForRepo.length} managed local service(s) running. Removing it from Hub will stop those services and revoke remembered trust.`,
            detail: `Repository: ${repo.path}`,
            confirmLabel: 'Stop & remove',
            danger: true,
            execute: performRemove,
          });
        }
        return await performRemove();
      }

      case 'selectGuide': {
        const prevSpaceId = this.activeSpaceId;
        this.currentHubStage = 'walkthrough';
        await this.openGuideTarget(intent.path, intent.workspaceRoot, {
          ...(intent.initialStepId ? { initialStepId: intent.initialStepId } : {}),
        });
        const nextSpace = this.getActiveSpace();
        const switchedSpaceToast =
          nextSpace && prevSpaceId && nextSpace.id !== prevSpaceId
            ? { level: 'info' as const, message: `Switched to space "${nextSpace.name}".` }
            : undefined;
        return {
          ok: true,
          closeMapView: true,
          ...(switchedSpaceToast ? { toast: switchedSpaceToast } : {}),
        };
      }

      case 'showIntro': {
        if (!activeDocUri) return { ok: true };
        this.currentHubStage = 'walkthrough';
        this.session.setMode(activeDocUri, 'intro');
        this.reprojectCurrent();
        return { ok: true, closeMapView: true };
      }

      case 'showTestLocally': {
        if (activeDocUri) {
          this.currentHubStage = 'walkthrough';
          this.session.setMode(activeDocUri, 'test-locally');
          this.reprojectCurrent({ revalidateLocalPlans: true });
          this.broadcastActiveWorkbench();
          return { ok: true, closeMapView: true };
        }
        if (this.activeRepoPath) {
          this.currentHubStage = 'workbench';
          this.broadcastActiveWorkbench();
          this.emitSidebarOnly();
          this.broadcast({ type: 'hubSessionUpdate', session: this.getSessionViewModel() });
          return { ok: true, openWorkbenchStage: true, closeMapView: true };
        }
        return { ok: false, error: 'Open a repository first to use Local workbench.' };
      }

      case 'showChangedFiles': {
        if (!activeDocUri) return { ok: true };
        this.currentHubStage = 'walkthrough';
        this.session.setMode(activeDocUri, 'changed-files');
        this.reprojectCurrent();
        return { ok: true, closeMapView: true };
      }

      case 'openMap': {
        this.currentHubStage = 'map';
        this.currentMapTab = intent.tab ?? 'walkthrough';
        this.recordLastViewForActiveGuide(true);
        if (this.lastWalkthroughVm) {
          this.broadcast({
            type: 'mapState',
            model: buildMapViewModel(this.lastWalkthroughVm),
            initialTab: this.currentMapTab,
          });
        }
        return { ok: true, openMapView: { tab: this.currentMapTab } };
      }

      case 'setHubStage': {
        this.currentHubStage = intent.stage;
        if (intent.mapTab) this.currentMapTab = intent.mapTab;
        if (intent.introTab) this.currentIntroTab = intent.introTab;
        if (intent.stage === 'workbench') {
          this.broadcastActiveWorkbench();
        }
        this.recordLastViewForActiveGuide(true);
        this.emitSidebarOnly();
        return {
          ok: true,
          ...(intent.stage === 'map' ? { openMapView: { tab: this.currentMapTab } } : { closeMapView: true }),
          ...(intent.stage === 'workbench' ? { openWorkbenchStage: true } : {}),
        };
      }

      case 'setDeveloperMode': {
        this.workspaceState.developerLocalRestartEnabled = intent.enabled;
        await this.persistWorkspaceStateAsync();
        this.broadcast({ type: 'hubSessionUpdate', session: this.getSessionViewModel() });
        this.broadcastActiveWorkbench();
        return {
          ok: true,
          toast: {
            level: 'info',
            message: intent.enabled
              ? 'Developer Mode enabled: local Newview build restart is now available for trusted Newview checkouts.'
              : 'Developer Mode disabled.',
          },
        };
      }

      case 'refreshActionArtifacts': {
        const canon = canonicalizeFsPath(intent.repoPath);
        const repo = this.repos.find(r => r.path === canon || r.path === intent.repoPath);
        if (!repo) return { ok: false, error: 'Repository not found.' };
        if (repo.path === this.activeRepoPath) {
          this.broadcastActiveWorkbench();
        }
        return { ok: true };
      }

      case 'runRepoAction': {
        return prepareRepoWorkbenchAction(this.buildActionContext(), intent);
      }

      case 'stopRepoAction': {
        const canon = canonicalizeFsPath(intent.repoPath);
        const repo = this.repos.find(r => r.path === canon || r.path === intent.repoPath);
        if (!repo) return { ok: false, error: 'Repository not found.' };
        const scopeKey = `workbench\0${repo.path}`;
        const stopRes = await this.runner.stopCommand(scopeKey, intent.actionId);
        this.broadcastActiveWorkbench();
        return stopRes.ok
          ? { ok: true, toast: { level: 'info', message: `Stopped "${intent.actionId}".` } }
          : { ok: false, error: stopRes.failedKeys.map(f => f.reason).join('; ') || 'Failed to stop command.' };
      }

      case 'restartHub': {
        return prepareHubRestartAction(this.buildActionContext(), intent);
      }

      case 'openYamlSource': {
        if (!this.activeGuide) {
          return { ok: false, error: 'No active walkthrough open.' };
        }
        return {
          ok: true,
          openYamlDrawer: intent.line ? { line: intent.line } : true,
        };
      }

      case 'startWalkthrough': {
        if (!activeDocUri || !this.lastProjection) return { ok: true };
        if (intent.updatedOnly && this.lastProjection.updatedOccurrences.length > 0) {
          const firstUpd = this.lastProjection.updatedOccurrences[0];
          this.session.setActiveStep(
            activeDocUri,
            firstUpd.stepId,
            firstUpd.flowId,
            undefined,
            firstUpd.repo,
            firstUpd.guide,
            firstUpd.occurrenceIndex,
          );
          this.session.setMode(activeDocUri, 'step');
          await this.ensureStepResolved(firstUpd.stepId, firstUpd.repo, firstUpd.guide);
          this.reprojectCurrent();
          return { ok: true, closeMapView: true };
        }
        if (this.lastProjection.entryStepId) {
          this.session.setActiveStep(
            activeDocUri,
            this.lastProjection.entryStepId,
            this.lastProjection.entryFlowId,
            undefined,
            this.lastProjection.entryRepo,
            this.lastProjection.entryGuide,
          );
          this.session.setMode(activeDocUri, 'step');
          await this.ensureStepResolved(
            this.lastProjection.entryStepId,
            this.lastProjection.entryRepo,
            this.lastProjection.entryGuide,
          );
          this.reprojectCurrent();
        }
        return { ok: true, closeMapView: true };
      }

      case 'selectStep': {
        if (!activeDocUri || !this.lastProjection) return { ok: true };
        const currentStep = this.lastWalkthroughVm?.activeStep;

        if (intent.markViewedStepId && currentStep) {
          const mRepo = intent.markViewedRepo ?? currentStep.repo;
          const mGuide = intent.markViewedGuide ?? currentStep.guide;
          const snap = this.lastProjection.viewedSnapshotForStep(intent.markViewedStepId, mRepo, mGuide);
          if (snap && (!intent.markViewedFingerprint || snap.fingerprint === intent.markViewedFingerprint)) {
            this.session.markViewed(mRepo, mGuide, intent.markViewedStepId, snap.fingerprint, snap.headCommit, snap.refs);
          }
        }

        if (intent.pushReturn && currentStep) {
          this.session.pushReturn({
            docUri: activeDocUri,
            repo: currentStep.repo,
            guide: currentStep.guide,
            flowId: currentStep.flowId,
            occurrenceIndex: currentStep.occurrenceIndex,
            stepId: currentStep.id,
            label: currentStep.title,
            mode: 'step',
          });
        }

        if (intent.fromForkChoiceId && currentStep?.branch) {
          const navigableIds = currentStep.branch.choices.filter(c => Boolean(c.to)).map(c => c.id);
          const inlineOutcomeCount = currentStep.branch.choices.filter(c => !c.to && Boolean(c.outcome)).length;
          if (navigableIds.length > 0) {
            this.session.enterForkBranch(
              activeDocUri,
              {
                docUri: activeDocUri,
                repo: currentStep.repo,
                guide: currentStep.guide,
                stepId: currentStep.id,
                flowId: currentStep.flowId,
                occurrenceIndex: currentStep.occurrenceIndex,
                label: currentStep.title,
                navigableChoiceIds: navigableIds,
                inlineOutcomeCount,
              },
              intent.fromForkChoiceId,
            );
          }
        } else if (
          currentStep &&
          intent.flowId &&
          currentStep.flowId &&
          intent.flowId !== currentStep.flowId &&
          !intent.pushReturn
        ) {
          this.session.clearForkStack(activeDocUri);
        }

        this.session.setActiveStep(
          activeDocUri,
          intent.stepId,
          intent.flowId,
          intent.blockId,
          intent.repo,
          intent.guide,
          intent.occurrenceIndex,
        );
        this.session.setMode(activeDocUri, 'step');
        await this.ensureStepResolved(intent.stepId, intent.repo, intent.guide);
        this.reprojectCurrent();
        return { ok: true, closeMapView: true };
      }

      case 'returnToFork': {
        if (!activeDocUri) return { ok: true };
        const popped = this.session.popForkCheckpoint(activeDocUri);
        if (!popped) return { ok: true };
        this.session.setActiveStep(
          activeDocUri,
          popped.stepId,
          popped.flowId,
          undefined,
          popped.repo,
          popped.guide,
          popped.occurrenceIndex,
        );
        this.session.setMode(activeDocUri, 'step');
        await this.ensureStepResolved(popped.stepId, popped.repo, popped.guide);
        this.reprojectCurrent();
        return { ok: true, closeMapView: true };
      }

      case 'switchForkBranch': {
        if (!activeDocUri || !this.hydratedAnalysis) return { ok: true };
        const topFork = this.session.peekForkCheckpoint(activeDocUri);
        if (!topFork) return { ok: true };
        const ag = this.hydratedAnalysis.analyzedByGuide.get(`${topFork.repo}\0${topFork.guide}`);
        const forkStep = ag?.guide.steps.find(s => s.id === topFork.stepId);
        const choice = forkStep?.branch?.choices.find(c => c.id === intent.choiceId);
        if (!choice?.to) return { ok: true };

        const targetStepId = typeof choice.to === 'string' ? choice.to : choice.to.step;
        const targetRepo = typeof choice.to === 'string' ? topFork.repo : choice.to.repo;
        const targetGuide = typeof choice.to === 'string' ? topFork.guide : choice.to.guide;

        this.session.recordForkChoiceVisited(
          activeDocUri,
          topFork.repo,
          topFork.guide,
          topFork.stepId,
          intent.choiceId,
        );
        this.session.setActiveStep(
          activeDocUri,
          targetStepId,
          topFork.flowId,
          undefined,
          targetRepo,
          targetGuide,
        );
        this.session.setMode(activeDocUri, 'step');
        await this.ensureStepResolved(targetStepId, targetRepo, targetGuide);
        this.reprojectCurrent();
        return { ok: true, closeMapView: true };
      }

      case 'openRelatedFlow': {
        if (!activeDocUri || !this.lastProjection) return { ok: true };
        const start = this.lastProjection.findFlowStart(
          intent.flowId,
          intent.repo ?? this.lastWalkthroughVm?.repo ?? '',
          intent.guide ?? this.lastWalkthroughVm?.guideId ?? '',
        );
        if (!start) return { ok: false, error: `Related flow "${intent.flowId}" is not available.` };
        const currentStep = this.lastWalkthroughVm?.activeStep;
        if (currentStep) {
          this.session.pushReturn({
            docUri: activeDocUri,
            repo: currentStep.repo,
            guide: currentStep.guide,
            flowId: currentStep.flowId,
            occurrenceIndex: currentStep.occurrenceIndex,
            stepId: currentStep.id,
            label: currentStep.title,
            mode: 'step',
          });
        }
        this.session.clearForkStack(activeDocUri);
        this.session.setActiveStep(
          activeDocUri,
          start.stepId,
          start.flowId,
          undefined,
          start.repo,
          start.guide,
          start.occurrenceIndex,
        );
        this.session.setMode(activeDocUri, 'step');
        await this.ensureStepResolved(start.stepId, start.repo, start.guide);
        this.reprojectCurrent();
        return { ok: true, closeMapView: true };
      }

      case 'returnBack': {
        if (!activeDocUri) return { ok: true };
        const target = this.session.popReturn();
        if (!target) {
          return { ok: true, closeMapView: true };
        }
        if (target.mode === 'test-locally') {
          this.session.setMode(activeDocUri, 'test-locally');
          this.reprojectCurrent({ revalidateLocalPlans: true });
        } else {
          this.session.setActiveStep(
            activeDocUri,
            target.stepId,
            target.flowId,
            target.blockId,
            target.repo,
            target.guide,
            target.occurrenceIndex,
          );
          this.session.setMode(activeDocUri, 'step');
          await this.ensureStepResolved(target.stepId, target.repo, target.guide);
          this.reprojectCurrent();
        }
        return { ok: true, closeMapView: true };
      }

      case 'toggleViewed': {
        if (!this.lastProjection) return { ok: true };
        const repo = intent.repo ?? this.lastWalkthroughVm?.activeStep?.repo ?? this.lastWalkthroughVm?.repo ?? '';
        const guide = intent.guide ?? this.lastWalkthroughVm?.activeStep?.guide ?? this.lastWalkthroughVm?.guideId ?? '';
        if (intent.viewed) {
          const snap = this.lastProjection.viewedSnapshotForStep(intent.stepId, repo, guide);
          if (snap && (!intent.fingerprint || snap.fingerprint === intent.fingerprint)) {
            this.session.markViewed(repo, guide, intent.stepId, snap.fingerprint, snap.headCommit, snap.refs);
          }
        } else {
          this.session.unmarkViewed(repo, guide, intent.stepId);
        }
        this.reprojectCurrent();
        return { ok: true };
      }

      case 'setDiffMode': {
        if (!activeDocUri) return { ok: true };
        this.session.setDiffMode(activeDocUri, intent.mode);
        this.reprojectCurrent();
        return { ok: true };
      }

      case 'expandContext': {
        this.session.expandBlock(intent.blockId, intent.side, intent.delta);
        this.reprojectCurrent();
        return { ok: true };
      }

      case 'openArchitectureTarget':
      case 'openSetupChangeLink': {
        if (!activeDocUri) return { ok: true };
        const currentStep = this.lastWalkthroughVm?.activeStep;
        if (this.session.getMode(activeDocUri) === 'test-locally') {
          this.session.pushReturn({
            docUri: activeDocUri,
            repo: intent.repo,
            guide: intent.guide,
            stepId: currentStep?.id ?? intent.step,
            label: 'Test locally',
            mode: 'test-locally',
          });
        } else if (currentStep) {
          this.session.pushReturn({
            docUri: activeDocUri,
            repo: currentStep.repo,
            guide: currentStep.guide,
            flowId: currentStep.flowId,
            occurrenceIndex: currentStep.occurrenceIndex,
            stepId: currentStep.id,
            label: currentStep.title,
            mode: 'step',
          });
        }
        this.session.setActiveStep(activeDocUri, intent.step, undefined, intent.ref, intent.repo, intent.guide);
        this.session.setMode(activeDocUri, 'step');
        await this.ensureStepResolved(intent.step, intent.repo, intent.guide);
        this.reprojectCurrent();
        return { ok: true, closeMapView: true };
      }

      case 'openSiblingGuide': {
        const targetRepo = this.repos.find(r => r.alias === intent.repo);
        const match = targetRepo?.guides.find(g => g.id === intent.guide);
        if (match) {
          await this.openGuideTarget(match.path, targetRepo!.path);
          return { ok: true, closeMapView: true };
        }
        const cwd = this.lastProjection?.getResolvedGuideCwd(intent.repo, intent.guide);
        if (cwd) {
          const added = await this.addRepoAsync(cwd, {
            select: true,
            ...(this.activeSpaceId ? { spaceId: this.activeSpaceId } : {}),
          });
          const found = added.guides.find(g => g.id === intent.guide);
          if (found) {
            await this.openGuideTarget(found.path, added.path);
            return { ok: true, closeMapView: true };
          }
        }
        return {
          ok: false,
          error: `Sibling guide "${intent.repo}/${intent.guide}" is not currently mapped locally.`,
        };
      }

      case 'openDiff': {
        if (!this.lastProjection) return { ok: false, error: 'No active walkthrough.' };
        const block = this.lastProjection.findBlockById(intent.blockId);
        if (!block) return { ok: false, error: `Block "${intent.blockId}" not found.` };
        const found = this.findDiffEntryForRepoPath(block.repo, block.afterPath ?? block.path);
        if (found) {
          const modal = materializeDiffModalForEntry(this.diffModalCache, {
            repoAlias: block.repo,
            cwd: found.cwd,
            entry: found.entry,
            isDraft: found.isDraft,
            isTrusted: found.isTrusted,
            focusLine: block.afterRange?.[0] ?? block.beforeRange?.[0],
            focusSide: block.afterRange ? 'after' : 'before',
          });
          return { ok: true, openDiffModal: modal };
        }
        const modal = storeDiffModalRecordInCache(this.diffModalCache, {
          title: block.path,
          repo: block.repo,
          path: block.path,
          beforePath: block.beforePath,
          afterPath: block.afterPath,
          beforeText: block.beforeLines.length > 0 ? block.beforeLines.join('\n') + '\n' : null,
          afterText: block.afterLines.length > 0 ? block.afterLines.join('\n') + '\n' : null,
          beforeBlob: block.beforeBlob,
          afterBlob: block.afterBlob,
          change: block.change,
          localFilePath: block.localFilePath,
          focusLine: block.afterRange?.[0] ?? block.beforeRange?.[0],
          focusSide: block.afterRange ? 'after' : 'before',
        });
        return { ok: true, openDiffModal: modal };
      }

      case 'openRegeneratedDiff': {
        const repoAlias = intent.repo ?? this.lastWalkthroughVm?.repo ?? '';
        const found = this.findDiffEntryForRepoPath(repoAlias, intent.path);
        if (!found) return { ok: false, error: `Diff entry for "${intent.path}" not found.` };
        const modal = materializeDiffModalForEntry(this.diffModalCache, {
          repoAlias,
          cwd: found.cwd,
          entry: found.entry,
          isDraft: found.isDraft,
          isTrusted: found.isTrusted,
          titlePrefix: 'Regenerated',
        });
        return { ok: true, openDiffModal: modal };
      }

      case 'openUnexplained': {
        const found = this.findDiffEntryForRepoPath(intent.repo, intent.path);
        if (!found) {
          if (intent.event === 'non-utf8') {
            const modal = materializeDiffModalForEntry(this.diffModalCache, {
              repoAlias: intent.repo,
              cwd: this.activeGuide?.repoPath ?? process.cwd(),
              entry: {
                repo: intent.repo,
                change: 'edit',
                fileEvents: [],
                nonUtf8Path: true,
                before: null,
                after: { path: intent.path, object: '', mode: '100644', lines: [] },
                hunks: [],
              },
              isDraft: false,
              isTrusted: false,
              event: 'non-utf8',
              titlePrefix: 'Unexplained',
            });
            return { ok: true, openDiffModal: modal };
          }
          return { ok: false, error: `Unexplained path "${intent.path}" not found in diff.` };
        }
        const modal = materializeDiffModalForEntry(this.diffModalCache, {
          repoAlias: intent.repo,
          cwd: found.cwd,
          entry: found.entry,
          isDraft: found.isDraft,
          isTrusted: found.isTrusted,
          focusLine: intent.line,
          focusSide: intent.side,
          event: intent.event,
          titlePrefix: 'Unexplained',
        });
        return { ok: true, openDiffModal: modal };
      }

      case 'openChangedFileDiff': {
        const found = this.findDiffEntryForRepoPath(intent.repo, intent.path);
        if (!found) return { ok: false, error: `Changed file "${intent.path}" not found in diff.` };
        const modal = materializeDiffModalForEntry(this.diffModalCache, {
          repoAlias: intent.repo,
          cwd: found.cwd,
          entry: found.entry,
          isDraft: found.isDraft,
          isTrusted: found.isTrusted,
        });
        return { ok: true, openDiffModal: modal };
      }

      case 'loadChangedFileDiff': {
        const ag = this.lastProjection?.getAnalysisForRepo(intent.repo);
        if (!ag) {
          const payload = { repo: intent.repo, path: intent.path, error: `Repository "${intent.repo}" is not loaded.` };
          return { ok: false, error: payload.error, changedFileDiff: payload };
        }
        const matchedEntry = ag.diffFiles.find(
          f => (f.after?.path ?? f.before?.path) === intent.path || f.before?.path === intent.path,
        );
        try {
          const block = await this.workerClient.loadChangedFileDiff({
            cwd: ag.cwd,
            repo: intent.repo,
            path: intent.path,
            diffFiles: matchedEntry ? [matchedEntry] : [],
            isDraft: ag.isDraft,
          });
          return { ok: true, changedFileDiff: { repo: intent.repo, path: intent.path, block } };
        } catch (err) {
          const error = err instanceof Error ? err.message : String(err);
          return { ok: false, error, changedFileDiff: { repo: intent.repo, path: intent.path, error } };
        }
      }

      case 'openSignalOccurrence': {
        const found = this.findDiffEntryForRepoPath(intent.repo, intent.path);
        if (!found) return { ok: false, error: `Signal target "${intent.path}" not found in diff.` };
        const modal = materializeDiffModalForEntry(this.diffModalCache, {
          repoAlias: intent.repo,
          cwd: found.cwd,
          entry: found.entry,
          isDraft: found.isDraft,
          isTrusted: found.isTrusted,
          focusLine: intent.line,
          ...(intent.side ? { focusSide: intent.side } : {}),
          event: intent.event,
          titlePrefix: 'Signal',
        });
        return { ok: true, openDiffModal: modal };
      }

      case 'openClassificationDiff': {
        if (!intent.path) {
          return { ok: false, error: 'Classification entry has no file path to open.' };
        }
        const found = this.findDiffEntryForRepoPath(intent.repo, intent.path);
        if (!found) return { ok: false, error: `Classified path "${intent.path}" not found in diff.` };
        const modal = materializeDiffModalForEntry(this.diffModalCache, {
          repoAlias: intent.repo,
          cwd: found.cwd,
          entry: found.entry,
          isDraft: found.isDraft,
          isTrusted: found.isTrusted,
          focusLine: intent.line,
          ...(intent.side ? { focusSide: intent.side } : {}),
          titlePrefix: 'Classified',
        });
        return { ok: true, openDiffModal: modal };
      }

      case 'openLocalCopy': {
        const repoAlias = intent.repo ?? this.lastWalkthroughVm?.repo ?? '';
        const isActiveYaml =
          intent.isActiveGuideYaml === true &&
          this.activeGuide &&
          !this.activeGuide.isBare &&
          intent.path === this.activeGuide.guideRelPath;
        const repoCwd = isActiveYaml
          ? this.activeGuide!.repoPath
          : (this.lastProjection?.getResolvedGuideCwd(repoAlias) ??
            this.repos.find(r => r.alias === repoAlias)?.path ??
            this.activeGuide?.repoPath);
        if (!repoCwd || isBareGitRepo(repoCwd)) {
          return {
            ok: false,
            error: 'Local copy is unavailable for bare or unmapped repositories.',
          };
        }
        const confined = resolveConfinedPath(repoCwd, intent.path);
        if (!confined) {
          return { ok: false, error: `Refused to open path outside repository root: ${intent.path}` };
        }
        const ideLaunch = buildIdeDeepLink(effectiveEditor, confined, intent.line);
        return {
          ok: true,
          ideLaunch,
          toast: ideLaunch.uri
            ? { level: 'info', message: `Opening ${intent.path} in ${effectiveEditor}…`, copyText: ideLaunch.copyText }
            : { level: 'info', message: `Copied local path: ${ideLaunch.copyText}`, copyText: ideLaunch.copyText },
        };
      }

      case 'copyPreviewUrl': {
        return {
          ok: true,
          clipboardText: intent.url,
          toast: { level: 'info', message: 'Copied link URL to clipboard.', copyText: intent.url },
        };
      }

      case 'requestContextPreview': {
        if (!activeDocUri || !this.lastProjection || !this.activeGuide) {
          return { ok: false, error: 'No active walkthrough.' };
        }
        this.session.setContextPreviewStep(activeDocUri, intent.stepId, intent.repo, intent.guide);
        const repoAlias = intent.repo ?? this.lastWalkthroughVm?.activeStep?.repo ?? this.lastWalkthroughVm?.repo ?? '';
        const guideId = intent.guide ?? this.lastWalkthroughVm?.activeStep?.guide ?? this.lastWalkthroughVm?.guideId ?? '';
        const ag = this.hydratedAnalysis?.analyzedByGuide.get(`${repoAlias}\0${guideId}`);
        let preview = null;
        if (ag) {
          const siblingRepoRoots: Record<string, string> = {};
          for (const r of this.repos) {
            siblingRepoRoots[r.alias] = r.path;
          }
          for (const r of this.getActiveSpaceRepos()) {
            siblingRepoRoots[r.alias] = r.path;
          }
          const externalParticipants: ExternalParticipantContextInput[] = [];
          if (this.hydratedAnalysis) {
            const selfKey = `${ag.guide.repo}\0${ag.guide.id}`;
            for (const [key, other] of this.hydratedAnalysis.analyzedByGuide.entries()) {
              if (key === selfKey) continue;
              externalParticipants.push({
                repo: other.guide.repo,
                guideId: other.guide.id,
                guide: other.guide,
                cwd: other.cwd,
                isDraft: other.isDraft,
                headCommit: other.headCommit,
                baseCommit: other.baseCommit,
                mergeBase: other.mergeBase,
                diffFiles: other.diffFiles,
              });
            }
          }
          preview = await this.workerClient.contextForStep({
            cwd: ag.cwd,
            guide: ag.guide,
            baseBranch: this.baseBranch,
            projectId: this.hydratedAnalysis?.projectId ?? 'local',
            isDraft: ag.isDraft,
            headCommit: ag.headCommit,
            baseCommit: ag.baseCommit,
            mergeBase: ag.mergeBase,
            isIntegratedHistorical: this.hydratedAnalysis?.isIntegratedHistorical,
            stepId: intent.stepId,
            documentVersion: this.activeGuide.documentVersion,
            diffFiles: ag.diffFiles,
            clonesPath: this.clonesPath,
            selectedRefs: this.session.getSelectedParticipantRefs(),
            siblingRepoRoots,
            externalParticipants,
          });
        } else {
          preview = this.lastProjection.contextForStep(intent.stepId, intent.repo, intent.guide);
        }
        if (preview) {
          this.session.setStoredContextPreview(activeDocUri, preview);
        }
        this.reprojectCurrent();
        return { ok: true };
      }

      case 'confirmCopyContext': {
        if (!activeDocUri) return { ok: false, error: 'No active walkthrough.' };
        const stored = this.session.getStoredContextPreview(activeDocUri);
        if (!stored || stored.stepId !== intent.stepId) {
          return { ok: false, error: 'Context preview expired; open Preview AI Context again.' };
        }
        if (intent.payloadId && stored.payloadId !== intent.payloadId) {
          return { ok: false, error: 'Context payload changed before copy; review the refreshed preview.' };
        }
        const text = intent.format === 'toon' ? stored.toon : stored.yaml;
        this.session.setContextPreviewStep(activeDocUri, null);
        this.reprojectCurrent();
        return {
          ok: true,
          clipboardText: text,
          toast: {
            level: 'info',
            message: `Copied ${intent.format.toUpperCase()} step context (${stored.counts[intent.format]} tokens).`,
            copyText: text,
          },
        };
      }

      case 'cancelCopyContext': {
        if (!activeDocUri) return { ok: true };
        this.session.setContextPreviewStep(activeDocUri, null);
        this.reprojectCurrent();
        return { ok: true };
      }

      case 'copyLocalCommand': {
        const text = this.resolveLocalCommandText(intent);
        if (!text) return { ok: false, error: 'Command not available to copy.' };
        return {
          ok: true,
          clipboardText: text,
          toast: { level: 'info', message: 'Copied command to clipboard.', copyText: text },
        };
      }

      case 'openLinkedPlan': {
        if (!activeDocUri) return { ok: true };
        this.session.setSelectedLocalPlan(activeDocUri, {
          repo: intent.repo,
          guide: intent.guide,
          planId: intent.plan,
        });
        this.session.setMode(activeDocUri, 'test-locally');
        this.reprojectCurrent({ revalidateLocalPlans: true });
        return { ok: true };
      }

      case 'confirmManualReady': {
        this.runner.confirmManualReady(intent.key, intent.scopeKey);
        return { ok: true };
      }

      case 'confirmExternalDependency': {
        this.runner.confirmExternalDependency(intent.depKey, intent.scopeKey);
        return { ok: true };
      }

      case 'stopLocalService': {
        await this.runner.stopService(intent.key, intent.scopeKey);
        return { ok: true };
      }

      case 'stopLocalServices': {
        await this.runner.stopControlledServices();
        return { ok: true, toast: { level: 'info', message: 'Stopped managed local services.' } };
      }

      case 'pickParticipantRef': {
        if (!this.lastProjection || !this.activeGuide) return { ok: false, error: 'No active walkthrough.' };
        const guideId = intent.guideId ?? this.lastWalkthroughVm?.participants.find(p => p.repo === intent.repo)?.guideId;
        if (!guideId) return { ok: false, error: `Unknown participant "${intent.repo}".` };
        const key = `${this.lastProjection.projectId ?? ''}\0${this.lastWalkthroughVm?.originGuideId ?? this.lastWalkthroughVm?.guideId ?? ''}\0${intent.repo}\0${guideId}`;
        this.session.setSelectedParticipantRef(key, intent.commit);
        await this.openGuideTarget(this.activeGuide.guidePath, this.activeGuide.repoPath, { preserveMode: true });
        return { ok: true };
      }

      case 'chooseExistingClone': {
        if (!intent.path) {
          return {
            ok: true,
            openFolderPicker: {
              purpose: 'chooseExistingClone',
              repo: intent.repo,
              title: `Choose existing local clone for ${intent.repo}`,
            },
          };
        }
        return this.saveCloneMapping(intent.repo, intent.path);
      }

      case 'cloneRepository': {
        if (!intent.targetDir) {
          return {
            ok: true,
            openFolderPicker: {
              purpose: 'cloneRepository',
              repo: intent.repo,
              remoteUrl: intent.remoteUrl,
              title: `Choose destination parent folder to clone ${intent.repo}`,
            },
          };
        }
        const participant = this.lastWalkthroughVm?.participants.find(p => p.repo === intent.repo);
        const remoteUrl = intent.remoteUrl ?? participant?.remoteUrl;
        if (!remoteUrl) {
          return { ok: false, error: `No remote URL declared for participant "${intent.repo}".` };
        }
        const parentDir = resolve(intent.targetDir);
        const destDir = join(parentDir, intent.repo);
        return this.createConfirmation({
          kind: 'cloneRepository',
          repo: intent.repo,
          canonicalActionDigest: sha256Hex(`clone:${intent.repo}:${remoteUrl}:${destDir}`),
          title: `Clone repository "${intent.repo}"?`,
          message: `Clone remote repository into local folder and save mapping in clones.yaml.`,
          detail: `Remote: ${remoteUrl}\nDestination: ${destDir}`,
          warning: participant?.isProposedRemote
            ? 'This remote URL comes from the PR/worktree config rather than the approved base policy. Verify the host before cloning.'
            : undefined,
          confirmLabel: 'Clone repository',
          execute: async () => {
            const cloneRes = await cloneParticipantRepositoryAsync({
              remoteUrl,
              destinationDir: destDir,
              projectId: this.lastProjection?.projectId,
              alias: intent.repo,
              clonesPath: this.clonesPath,
            });
            if (!cloneRes.ok) {
              throw new Error(cloneRes.error ?? `Failed to clone "${intent.repo}".`);
            }
            this.recordLastBrowseDir(parentDir);
            if (this.activeGuide) {
              await this.openGuideTarget(this.activeGuide.guidePath, this.activeGuide.repoPath, { preserveMode: true });
            }
            return {
              ok: true,
              toast: { level: 'info', message: `Cloned and mapped "${intent.repo}" → ${destDir}.` },
            };
          },
        });
      }

      case 'setSessionTrust': {
        const targetPath = intent.repoPath ? canonicalizeFsPath(intent.repoPath) : this.activeRepoPath;
        const repo = this.repos.find(r => r.path === targetPath);
        if (!repo) return { ok: false, error: 'Repository not found.' };
        if (repo.isBare && intent.trusted) {
          return { ok: false, error: 'Bare repositories are always read-only.' };
        }
        if (!intent.trusted) {
          repo.isTrusted = false;
          repo.filterTrusted = false;
          this.session.revokeRepoFilterTrust(repo.path);
          this.workspaceState.trustedRepos = this.workspaceState.trustedRepos.filter(t => t.path !== repo.path);
          await this.persistWorkspaceStateAsync();
          await this.syncWorkerTrustConfig();
          this.broadcast({ type: 'hubSessionUpdate', session: this.getSessionViewModel() });
          if (this.activeRepoPath === repo.path) {
            this.broadcastActiveWorkbench();
          }
          if (this.activeGuide?.repoPath === repo.path) {
            await this.openGuideTarget(this.activeGuide.guidePath, repo.path, { preserveMode: true });
          }
          return { ok: true, toast: { level: 'info', message: `Switched "${repo.label}" to Read-only mode.` } };
        }
        return this.createConfirmation({
          kind: 'setSessionTrust',
          repo: repo.alias,
          canonicalActionDigest: sha256Hex(`trust:${repo.path}:true`),
          title: `Trust "${repo.label}" for this Hub session?`,
          message:
            'Enabling trust allows local Test-locally commands (with per-action confirmation), checkout switching, and direct walkthrough edits in this repository.',
          detail: `Repository: ${repo.path}`,
          warning:
            'Trust applies ONLY to this repository (Git clean filters are never persisted). Leave the checkbox below unchecked to keep trust session-only.',
          checkboxSpec: {
            label: 'Remember trust for this repository across Hub restarts',
            defaultChecked: false,
          },
          confirmLabel: 'Enable trust',
          execute: async (_input, checked) => {
            repo.isTrusted = true;
            if (checked === true) {
              const persisted = createPersistedTrustedRepo(repo.path);
              if (persisted) {
                this.workspaceState.trustedRepos = [
                  ...this.workspaceState.trustedRepos.filter(t => t.path !== repo.path),
                  persisted,
                ];
                await this.persistWorkspaceStateAsync();
              }
            }
            await this.syncWorkerTrustConfig();
            this.broadcast({ type: 'hubSessionUpdate', session: this.getSessionViewModel() });
            if (this.activeRepoPath === repo.path) {
              this.broadcastActiveWorkbench();
            }
            if (this.activeGuide?.repoPath === repo.path) {
              await this.openGuideTarget(this.activeGuide.guidePath, repo.path, { preserveMode: true });
            }
            return {
              ok: true,
              toast: {
                level: 'info',
                message: checked
                  ? `Trust enabled and remembered for "${repo.label}".`
                  : `Session trust enabled for "${repo.label}".`,
              },
            };
          },
        });
      }

      case 'allowRepoFilters': {
        const targetPath = intent.repoPath ? canonicalizeFsPath(intent.repoPath) : this.activeRepoPath;
        const repo = this.repos.find(r => r.path === targetPath);
        if (!repo) return { ok: false, error: 'Repository not found.' };
        if (!repo.isTrusted) {
          return { ok: false, error: 'Enable session trust for this repository before allowing Git filters.' };
        }
        return this.createConfirmation({
          kind: 'allowRepoFilters',
          repo: repo.alias,
          canonicalActionDigest: sha256Hex(`filters:${repo.path}`),
          title: `Allow repository Git clean filters for "${repo.label}"?`,
          message:
            'This repository configures custom Git clean/smudge/process filters (such as Git LFS). Authorizing them lets Git invoke those configured filter executables during worktree hashing in this session.',
          detail: `Repository: ${repo.path}`,
          warning: 'Only allow Git filters for repositories whose .git/config and filter binaries you trust.',
          confirmLabel: 'Allow filters for session',
          execute: async () => {
            repo.filterTrusted = true;
            this.session.grantRepoFilterTrust(repo.path);
            await this.syncWorkerTrustConfig();
            this.broadcast({ type: 'hubSessionUpdate', session: this.getSessionViewModel() });
            if (this.activeRepoPath === repo.path) {
              this.broadcastActiveWorkbench();
            }
            if (this.activeGuide?.repoPath === repo.path) {
              await this.openGuideTarget(this.activeGuide.guidePath, repo.path, { preserveMode: true });
            }
            return { ok: true, toast: { level: 'info', message: `Allowed Git filters for "${repo.label}" in this session.` } };
          },
        });
      }

      case 'clearWalkthroughCache': {
        clearWalkthroughCache({ walkthroughCacheRoot: this.walkthroughCacheRoot });
        clearActiveBranchGuidesCache();
        clearGuideTimestampsCache();
        clearGuideSidebarMetaCache();
        this.guideDigestByStat.clear();
        await this.workerClient.clearMemoryCaches();
        this.session.analysisCache.clear();
        for (const r of this.getActiveSpaceRepos()) {
          await this.discoverRepoGuidesAsync(r);
          this.recordRepoWatchSig(r);
        }
        if (this.activeGuide) {
          await this.openGuideTarget(this.activeGuide.guidePath, this.activeGuide.repoPath, { preserveMode: true });
        } else {
          this.emitSidebarOnly();
        }
        return { ok: true, toast: { level: 'info', message: 'Cleared walkthrough disk and memory caches.' } };
      }

      case 'buildIndex': {
        const targetPath = intent.repoPath ? canonicalizeFsPath(intent.repoPath) : this.activeRepoPath;
        const repo = this.repos.find(r => r.path === targetPath);
        if (!repo) return { ok: false, error: 'No open repository selected.' };
        try {
          const headRef = resolveTargetBranchInfo(repo.path, this.baseBranch)?.ref ?? 'HEAD';
          const { results } = await this.workerClient.buildIndex(
            {
              repos: [{ alias: repo.alias, cwd: repo.path, headRef }],
              cacheRoot: this.cacheRoot,
            },
            { cancelPrevious: true },
          );
          const first = results[0];
          const msg =
            first && !first.error
              ? `Indexed "${repo.label}" (${first.guides} guides).`
              : first?.error
                ? `Index build failed for "${repo.label}": ${first.error}`
                : `Index build completed for "${repo.label}".`;
          return { ok: true, toast: { level: 'info', message: msg } };
        } catch (err) {
          if (err instanceof WorkerCancelledError) return { ok: true };
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }

      case 'finishReview': {
        this.sessionGeneration++;
        for (const id of [...this.pendingConfirmations.keys()]) {
          this.pendingConfirmations.delete(id);
          this.broadcast({ type: 'hubModalDismiss', confirmId: id });
        }
        await this.runner.resetSession();
        this.session.finishReview();
        this.reprojectCurrent();
        return { ok: true, toast: { level: 'info', message: 'Review session state cleared.' } };
      }

      case 'switchReviewBranches': {
        return prepareSwitchReviewBranchesAction(this.buildActionContext());
      }

      case 'restorePreviousEnvironment': {
        return prepareRestorePreviousEnvironmentAction(this.buildActionContext());
      }

      case 'grantExternalRepo': {
        if (!this.activeGuide || this.activeGuide.isBare || !this.hydratedAnalysis) {
          return { ok: false, error: 'Cannot grant external execution without an active non-bare walkthrough.' };
        }
        const activeRepo = this.repos.find(r => r.path === this.activeGuide!.repoPath);
        if (!activeRepo?.isTrusted) {
          return { ok: false, error: 'Enable session trust for the active repository before granting external checkouts.' };
        }
        const canonDir = canonicalizeFsPath(intent.dir);
        const expectedCwd = this.hydratedAnalysis.planLookupCwds[intent.repo];
        if (!expectedCwd || canonicalizeFsPath(expectedCwd) !== canonDir) {
          return {
            ok: false,
            error: `External checkout "${intent.repo}" (${canonDir}) does not match the active walkthrough's mapped repository path.`,
          };
        }
        return this.createConfirmation({
          kind: 'grantExternalRepo',
          repo: intent.repo,
          canonicalActionDigest: sha256Hex(`grant-ext:${intent.repo}:${canonDir}`),
          bindAnalysisGen: true,
          title: `Allow commands in external checkout "${intent.repo}"?`,
          message: `Grant permission for this Hub session to run Test-locally commands inside the sibling repository checkout.`,
          detail: `Repository: ${intent.repo}\nPath: ${canonDir}`,
          confirmLabel: 'Allow for session',
          execute: async () => {
            this.runner.grantExternalCheckout(intent.repo, canonDir, this.runner.getSessionGeneration());
            this.reprojectCurrent({ revalidateLocalPlans: true });
            return { ok: true, toast: { level: 'info', message: `Granted external execution for "${intent.repo}".` } };
          },
        });
      }

      case 'runLocalAction':
      case 'runLocalGroup':
      case 'runLocalAll':
      case 'runManualDiagnostic': {
        return prepareLocalRunnerConfirmationAction(this.buildActionContext(), intent);
      }

      case 'explainUnexplained': {
        return prepareExplainUnexplainedAction(this.buildActionContext(), intent);
      }

      case 'dismissSignalOccurrence': {
        return prepareDismissSignalOccurrenceAction(this.buildActionContext(), intent);
      }

      case 'refreshComparison': {
        return prepareRefreshComparisonAction(this.buildActionContext());
      }

      case 'openPrUrl': {
        return { ok: true };
      }

      default:
        return { ok: false, error: `Unsupported intent.` };
    }
  }

  private async ensureStepResolved(stepId: string, repo?: string, guide?: string): Promise<void> {
    if (!this.hydratedAnalysis || this.hydratedAnalysis.loadPhase === 'full') return;
    const r = repo ?? this.hydratedAnalysis.openedGuide.repo;
    const g = guide ?? this.hydratedAnalysis.openedGuide.id;
    const ag = this.hydratedAnalysis.analyzedByGuide.get(`${r}\0${g}`);
    if (!ag || ag.fingerprints.has(stepId)) return;
    try {
      const patch = await this.workerClient.resolveStep({
        cwd: ag.cwd,
        guide: ag.guide,
        baseBranch: this.baseBranch,
        projectId: this.hydratedAnalysis.projectId,
        isDraft: ag.isDraft,
        headCommit: ag.headCommit,
        baseCommit: ag.baseCommit,
        mergeBase: ag.mergeBase,
        isIntegratedHistorical: this.hydratedAnalysis.isIntegratedHistorical,
        stepId,
        diffFiles: ag.diffFiles,
      });
      patchAnalyzedSnapshotWithStep(this.hydratedAnalysis, patch);
    } catch {
      // Phase 2 will resolve remaining steps cleanly
    }
  }

  private resolveLocalCommandText(intent: Extract<WebviewIntent, { type: 'copyLocalCommand' }>): string | null {
    if (intent.command) return intent.command;
    const plans = this.lastWalkthroughVm?.localPlans ?? [];
    const plan = plans.find(p => p.planId === intent.planId && (!intent.scopeKey || p.scopeKey === intent.scopeKey));
    const step = plan?.steps.find(s => s.key === intent.key);
    if (!step) return null;
    if (intent.variant === 'diagnostic') return step.manualDiagnosticCommand ?? null;
    return step.resolvedCommand;
  }

  private async saveCloneMapping(repoAlias: string, clonePath: string): Promise<HubIntentResponse> {
    const absClone = resolve(clonePath);
    const gitTop = getGitTopLevel(absClone) ?? resolveGitRepoRoot(absClone);
    if (!gitTop) {
      return { ok: false, error: `Selected folder is not a Git repository: ${absClone}` };
    }
    const canonTop = canonicalizeFsPath(gitTop);
    saveGitCloneMapping(this.lastProjection?.projectId, repoAlias, canonTop, this.clonesPath);
    this.recordBrowseParentForConfirmedRepo(canonTop);
    if (this.activeGuide) {
      await this.openGuideTarget(this.activeGuide.guidePath, this.activeGuide.repoPath, { preserveMode: true });
    }
    return {
      ok: true,
      toast: { level: 'info', message: `Mapped "${repoAlias}" → ${canonTop}.` },
    };
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await this.workspaceSaveChain;
    this.flushWorkspaceStateSync();
    this.unsubRunner();
    if (this.runnerDeltaTimer) clearTimeout(this.runnerDeltaTimer);
    this.watcherManager.dispose();
    await this.runner.stopControlledServices();
    await this.workerClient.shutdown(1500);
    disposeAllGitBatchSessions();
  }
}
