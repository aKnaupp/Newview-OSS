import type { ContextPreviewModel, WalkthroughMode } from './protocol.js';

export interface ReturnPosition {
  docUri?: string;
  repo: string;
  guide: string;
  flowId?: string;
  occurrenceIndex?: number;
  stepId: string;
  label: string;
  blockId?: string;
  mode?: 'step' | 'test-locally';
}

export interface ForkCheckpoint {
  docUri: string;
  repo: string;
  guide: string;
  stepId: string;
  flowId?: string;
  occurrenceIndex?: number;
  label: string;
  navigableChoiceIds: string[];
  inlineOutcomeCount: number;
}

export interface ActiveStepSelection {
  stepId: string;
  repo?: string;
  guide?: string;
  flowId?: string;
  occurrenceIndex?: number;
}

export interface ExpandedContextRange {
  beforeExtra: number;
  afterExtra: number;
  beforeAll: boolean;
  afterAll: boolean;
}

export interface ViewedRefSnapshot {
  path: string;
  blob: string;
  lines: [number, number];
  beforePath?: string;
  beforeBlob?: string;
  beforeLines?: [number, number];
}

export interface ViewedStepSnapshot {
  fingerprint: string;
  headCommit?: string;
  refs: Record<string, ViewedRefSnapshot>;
}

/**
 * Strictly in-memory review session state (spec/v1/HUB.md).
 * Never persisted into guides, Git, or disk. Cleared on Finish review or Hub shutdown.
 */
export class ReviewSessionState {
  private viewedSteps = new Map<string, ViewedStepSnapshot>();
  private currentHeadByGuide = new Map<string, string>();
  private returnStack: ReturnPosition[] = [];
  private forkStackByDoc = new Map<string, ForkCheckpoint[]>();
  private visitedForkChoicesByDoc = new Map<string, Map<string, Set<string>>>();
  private activeModeByDoc = new Map<string, WalkthroughMode>();
  private activeStepByDoc = new Map<string, ActiveStepSelection>();
  private selectedLocalPlanByDoc = new Map<string, { repo?: string; guide?: string; planId: string }>();
  private focusedBlockByDoc = new Map<string, string | undefined>();
  private diffModeByDoc = new Map<string, 'full' | 'since-last-review'>();
  private explicitDiffModeByDoc = new Set<string>();
  private expandedByBlock = new Map<string, ExpandedContextRange>();
  private activeContextPreviewTarget = new Map<string, { stepId: string; repo?: string; guide?: string } | null>();
  private storedContextPreview = new Map<string, ContextPreviewModel>();
  /** Scoped manual participant ref choices keyed by (projectId, originGuideId, participantRepo, participantGuideId) (Nav-11). */
  private selectedParticipantRefs = new Map<string, string>();
  /** In-memory bounded LRU analysis cache shared across warm navigation calls (cleared on finishReview — R324). */
  public readonly analysisCache = new Map<string, unknown>();
  /** Per-session decoded blob lines cache for `since-last-review` incremental diffs (cleared on finishReview — R373). */
  public readonly blobLinesCache = new Map<string, string[] | null>();
  /** Per-document navigation history stack for branch-aware Back navigation (R375). */
  private navHistoryByDoc = new Map<string, ReturnPosition[]>();
  /** D03: Explicit per-repository session grants authorizing repo-defined Git clean/process filters (requires Workspace Trust). */
  private trustedFilterRepos = new Set<string>();

  private static readonly MAX_ANALYSIS_CACHE_ENTRIES = 8;
  private static readonly MAX_BLOB_LINES_CACHE_ENTRIES = 64;

  getAnalysisCacheEntry<T = unknown>(key: string): T | undefined {
    if (!this.analysisCache.has(key)) return undefined;
    const val = this.analysisCache.get(key) as T;
    // Touch for true LRU recency
    this.analysisCache.delete(key);
    this.analysisCache.set(key, val);
    return val;
  }

  setAnalysisCacheEntry(key: string, value: unknown): void {
    const parts = key.split('\0');
    const docPrefix = parts.length >= 2 ? `${parts[0]}\0${parts[1]}\0` : undefined;
    if (docPrefix) {
      for (const existingKey of [...this.analysisCache.keys()]) {
        if (existingKey !== key && existingKey.startsWith(docPrefix)) {
          this.analysisCache.delete(existingKey);
        }
      }
    }
    this.analysisCache.delete(key);
    this.analysisCache.set(key, value);
    while (this.analysisCache.size > ReviewSessionState.MAX_ANALYSIS_CACHE_ENTRIES) {
      const oldest = this.analysisCache.keys().next().value;
      if (!oldest) break;
      this.analysisCache.delete(oldest);
    }
  }

  getCachedBlobLines(cwd: string, oid: string): string[] | null | undefined {
    const k = `${cwd}\0${oid}`;
    if (!this.blobLinesCache.has(k)) return undefined;
    const val = this.blobLinesCache.get(k)!;
    this.blobLinesCache.delete(k);
    this.blobLinesCache.set(k, val);
    return val;
  }

  setCachedBlobLines(cwd: string, oid: string, lines: string[] | null): void {
    const k = `${cwd}\0${oid}`;
    this.blobLinesCache.delete(k);
    this.blobLinesCache.set(k, lines);
    while (this.blobLinesCache.size > ReviewSessionState.MAX_BLOB_LINES_CACHE_ENTRIES) {
      const oldest = this.blobLinesCache.keys().next().value;
      if (!oldest) break;
      this.blobLinesCache.delete(oldest);
    }
  }

  stepKey(repo: string, guideId: string, stepId: string): string {
    return `${repo}\0${guideId}\0${stepId}`;
  }

  guideKey(repo: string, guideId: string): string {
    return `${repo}\0${guideId}`;
  }

  recordObservedRevision(repo: string, guideId: string, headCommit: string | undefined): void {
    if (!headCommit) return;
    const gk = this.guideKey(repo, guideId);
    this.currentHeadByGuide.set(gk, headCommit);
  }

  getLastViewedStepState(repo: string, guideId: string, stepId: string): ViewedStepSnapshot | undefined {
    return this.viewedSteps.get(this.stepKey(repo, guideId, stepId));
  }

  getPreviousRevision(repo: string, guideId: string, stepId?: string): string | undefined {
    if (stepId) {
      const snap = this.viewedSteps.get(this.stepKey(repo, guideId, stepId));
      return snap?.headCommit;
    }
    const prefix = `${repo}\0${guideId}\0`;
    const curHead = this.currentHeadByGuide.get(this.guideKey(repo, guideId));
    for (const [key, snap] of this.viewedSteps.entries()) {
      if (key.startsWith(prefix) && snap.headCommit && snap.headCommit !== curHead) {
        return snap.headCommit;
      }
    }
    return undefined;
  }

  markViewed(
    repo: string,
    guideId: string,
    stepId: string,
    fingerprint: string,
    headCommit?: string,
    refs: Record<string, ViewedRefSnapshot> = {},
  ): void {
    this.viewedSteps.set(this.stepKey(repo, guideId, stepId), {
      fingerprint,
      headCommit: headCommit ?? this.currentHeadByGuide.get(this.guideKey(repo, guideId)),
      refs,
    });
  }

  unmarkViewed(repo: string, guideId: string, stepId: string): void {
    this.viewedSteps.delete(this.stepKey(repo, guideId, stepId));
  }

  /**
   * Computes viewed/updated status for a step. When `currentFingerprint` is `null` (during Phase 1
   * progressive loading before Phase 2 computes full step fingerprints), preserves `viewed` state
   * without falsely flagging `updated: true` (`R2-A2`).
   */
  getStepStatus(
    repo: string,
    guideId: string,
    stepId: string,
    currentFingerprint: string | null,
  ): { viewed: boolean; updated: boolean; pendingVerification?: boolean } {
    const prev = this.viewedSteps.get(this.stepKey(repo, guideId, stepId));
    if (currentFingerprint === null) {
      return {
        viewed: prev !== undefined,
        updated: false,
        pendingVerification: true,
      };
    }
    if (!prev) return { viewed: false, updated: false };
    if (prev.fingerprint === currentFingerprint) return { viewed: true, updated: false };
    return { viewed: false, updated: true };
  }

  getMode(docUri: string): WalkthroughMode {
    return this.activeModeByDoc.get(docUri) ?? 'intro';
  }

  setMode(docUri: string, mode: WalkthroughMode): void {
    this.activeModeByDoc.set(docUri, mode);
    if (mode === 'intro') {
      this.focusedBlockByDoc.delete(docUri);
      this.forkStackByDoc.delete(docUri);
    }
  }

  setSelectedParticipantRef(scopedKey: string, commit: string): void {
    this.selectedParticipantRefs.set(scopedKey, commit);
  }

  getSelectedParticipantRefs(): Record<string, string> {
    return Object.fromEntries(this.selectedParticipantRefs.entries());
  }

  getActiveStepSelection(docUri: string): ActiveStepSelection | undefined {
    return this.activeStepByDoc.get(docUri);
  }

  getActiveStep(docUri: string): string | undefined {
    return this.activeStepByDoc.get(docUri)?.stepId;
  }

  getActiveFlow(docUri: string): string | undefined {
    return this.activeStepByDoc.get(docUri)?.flowId;
  }

  getActiveOccurrence(docUri: string): number | undefined {
    return this.activeStepByDoc.get(docUri)?.occurrenceIndex;
  }

  getSelectedLocalPlan(docUri: string): { repo?: string; guide?: string; planId: string } | undefined {
    return this.selectedLocalPlanByDoc.get(docUri);
  }

  setSelectedLocalPlan(docUri: string, target: { repo?: string; guide?: string; planId: string } | undefined): void {
    if (target) this.selectedLocalPlanByDoc.set(docUri, target);
    else this.selectedLocalPlanByDoc.delete(docUri);
  }

  getFocusedBlock(docUri: string): string | undefined {
    return this.focusedBlockByDoc.get(docUri);
  }

  setActiveStep(
    docUri: string,
    stepId: string,
    flowId?: string | null,
    blockId?: string,
    repo?: string,
    guide?: string,
    occurrenceIndex?: number,
    options?: { resetForkStack?: boolean },
  ): void {
    const prev = this.activeStepByDoc.get(docUri);
    this.activeStepByDoc.set(docUri, {
      stepId,
      flowId: flowId === null ? undefined : (flowId ?? prev?.flowId),
      repo,
      guide,
      occurrenceIndex,
    });
    if (options?.resetForkStack) {
      this.forkStackByDoc.delete(docUri);
    }
    this.focusedBlockByDoc.set(docUri, blockId);
    this.activeModeByDoc.set(docUri, 'step');
  }

  clearAnalysisCacheForRoot(rootPrefix: string): void {
    const normalizeRoot = (p: string): string =>
      p.replace(/\\/g, '/').replace(/\/+$/g, '').toLowerCase();
    const normalized = normalizeRoot(rootPrefix);
    for (const key of [...this.analysisCache.keys()]) {
      const keyRoot = normalizeRoot(key.split('\0')[0] ?? '');
      if (keyRoot === normalized) {
        this.analysisCache.delete(key);
      }
    }
  }

  getDiffMode(
    docUri: string,
    hasUpdatedSteps = false,
    currentStepHasSnapshot?: boolean,
  ): 'full' | 'since-last-review' {
    const explicit = this.diffModeByDoc.get(docUri);
    if (explicit) {
      if (explicit === 'since-last-review' && currentStepHasSnapshot === false) {
        return 'full';
      }
      return explicit;
    }
    if (currentStepHasSnapshot === false) return 'full';
    return hasUpdatedSteps ? 'since-last-review' : 'full';
  }

  setDiffMode(docUri: string, mode: 'full' | 'since-last-review'): void {
    this.diffModeByDoc.set(docUri, mode);
    this.explicitDiffModeByDoc.add(docUri);
  }

  hasExplicitDiffMode(docUri: string): boolean {
    return this.explicitDiffModeByDoc.has(docUri);
  }

  getContextPreviewStep(docUri: string): string | null {
    return this.activeContextPreviewTarget.get(docUri)?.stepId ?? null;
  }

  getContextPreviewTarget(docUri: string): { stepId: string; repo?: string; guide?: string } | null {
    return this.activeContextPreviewTarget.get(docUri) ?? null;
  }

  setContextPreviewStep(docUri: string, stepId: string | null, repo?: string, guide?: string): void {
    if (!stepId) {
      this.activeContextPreviewTarget.set(docUri, null);
      this.storedContextPreview.delete(docUri);
    } else {
      this.activeContextPreviewTarget.set(docUri, { stepId, repo, guide });
    }
  }

  setStoredContextPreview(docUri: string, preview: ContextPreviewModel | null): void {
    if (preview) {
      this.storedContextPreview.set(docUri, preview);
    } else {
      this.storedContextPreview.delete(docUri);
    }
  }

  getStoredContextPreview(docUri: string): ContextPreviewModel | undefined {
    return this.storedContextPreview.get(docUri);
  }

  pushReturn(pos: ReturnPosition): void {
    this.returnStack.push(pos);
  }

  popReturn(): ReturnPosition | undefined {
    return this.returnStack.pop();
  }

  peekReturn(): ReturnPosition | undefined {
    return this.returnStack.at(-1);
  }

  expandBlock(blockKey: string, side: 'before' | 'after', delta: number | 'all'): void {
    const cur = this.expandedByBlock.get(blockKey) ?? {
      beforeExtra: 0,
      afterExtra: 0,
      beforeAll: false,
      afterAll: false,
    };
    if (side === 'before') {
      if (delta === 'all') cur.beforeAll = true;
      else cur.beforeExtra += delta;
    } else {
      if (delta === 'all') cur.afterAll = true;
      else cur.afterExtra += delta;
    }
    this.expandedByBlock.set(blockKey, cur);
  }

  getBlockExpansion(blockKey: string): ExpandedContextRange {
    return (
      this.expandedByBlock.get(blockKey) ?? {
        beforeExtra: 0,
        afterExtra: 0,
        beforeAll: false,
        afterAll: false,
      }
    );
  }

  finishReview(): void {
    this.viewedSteps.clear();
    this.currentHeadByGuide.clear();
    this.returnStack = [];
    this.forkStackByDoc.clear();
    this.visitedForkChoicesByDoc.clear();
    this.activeModeByDoc.clear();
    this.activeStepByDoc.clear();
    this.selectedLocalPlanByDoc.clear();
    this.focusedBlockByDoc.clear();
    this.diffModeByDoc.clear();
    this.explicitDiffModeByDoc.clear();
    this.expandedByBlock.clear();
    this.activeContextPreviewTarget.clear();
    this.storedContextPreview.clear();
    this.selectedParticipantRefs.clear();
    this.analysisCache.clear();
    this.blobLinesCache.clear();
    this.navHistoryByDoc.clear();
    this.trustedFilterRepos.clear();
  }

  private static readonly MAX_FORK_STACK_DEPTH = 16;

  private forkKey(repo: string, guide: string, stepId: string): string {
    return `${repo}\0${guide}\0${stepId}`;
  }

  enterForkBranch(docUri: string, checkpoint: ForkCheckpoint, choiceId: string): void {
    if (choiceId) {
      this.recordForkChoiceVisited(docUri, checkpoint.repo, checkpoint.guide, checkpoint.stepId, choiceId);
    }
    const stack = this.forkStackByDoc.get(docUri) ?? [];
    const existingIdx = stack.findIndex(
      cp => cp.repo === checkpoint.repo && cp.guide === checkpoint.guide && cp.stepId === checkpoint.stepId,
    );
    if (existingIdx >= 0) {
      stack.splice(existingIdx + 1);
      stack[existingIdx] = checkpoint;
    } else {
      stack.push(checkpoint);
      if (stack.length > ReviewSessionState.MAX_FORK_STACK_DEPTH) {
        stack.shift();
      }
    }
    this.forkStackByDoc.set(docUri, stack);
  }

  recordForkChoiceVisited(docUri: string, repo: string, guide: string, stepId: string, choiceId: string): void {
    let byFork = this.visitedForkChoicesByDoc.get(docUri);
    if (!byFork) {
      byFork = new Map();
      this.visitedForkChoicesByDoc.set(docUri, byFork);
    }
    const fk = this.forkKey(repo, guide, stepId);
    let visited = byFork.get(fk);
    if (!visited) {
      visited = new Set();
      byFork.set(fk, visited);
    }
    visited.add(choiceId);
  }

  getVisitedForkChoices(docUri: string, repo: string, guide: string, stepId: string): ReadonlySet<string> {
    return this.visitedForkChoicesByDoc.get(docUri)?.get(this.forkKey(repo, guide, stepId)) ?? new Set();
  }

  peekForkCheckpoint(docUri: string): ForkCheckpoint | undefined {
    return this.forkStackByDoc.get(docUri)?.at(-1);
  }

  popForkCheckpoint(docUri: string): ForkCheckpoint | undefined {
    const stack = this.forkStackByDoc.get(docUri);
    if (!stack || stack.length === 0) return undefined;
    const popped = stack.pop();
    if (stack.length === 0) this.forkStackByDoc.delete(docUri);
    return popped;
  }

  /**
   * Prunes nested fork checkpoints when jumping across flows/maps/sidebar without erasing
   * previously visited branch counts (`visitedForkChoicesByDoc` persists until `finishReview`).
   */
  clearForkStack(docUri: string): void {
    this.forkStackByDoc.delete(docUri);
  }

  grantRepoFilterTrust(canonicalRepoCwd: string): void {
    this.trustedFilterRepos.add(canonicalRepoCwd);
  }

  revokeRepoFilterTrust(canonicalRepoCwd: string): void {
    this.trustedFilterRepos.delete(canonicalRepoCwd);
  }

  isRepoFilterTrusted(canonicalRepoCwd: string): boolean {
    return this.trustedFilterRepos.has(canonicalRepoCwd);
  }

  getTrustedFilterRepos(): string[] {
    return [...this.trustedFilterRepos];
  }

  pushNavOrigin(docUri: string, origin: ReturnPosition): void {
    const list = this.navHistoryByDoc.get(docUri) ?? [];
    list.push(origin);
    if (list.length > 64) list.shift();
    this.navHistoryByDoc.set(docUri, list);
  }

  peekNavOrigin(docUri: string): ReturnPosition | undefined {
    return this.navHistoryByDoc.get(docUri)?.at(-1);
  }

  popNavOrigin(docUri: string): ReturnPosition | undefined {
    return this.navHistoryByDoc.get(docUri)?.pop();
  }
}
