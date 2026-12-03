import type {
  ClassificationSummary,
  Diagnostic,
  GuideDoc,
  ManualExclusionSummary,
  SignalDismissalSummary,
  SignalEvaluationSummary,
  UnexplainedSpan,
} from '@newview/core';

export type WebviewSurface = 'walkthrough' | 'sidebar' | 'map' | 'hub';

export type WalkthroughMode = 'intro' | 'step' | 'test-locally' | 'changed-files';

export type WalkthroughLoadPhase = 'initial' | 'full';

export interface HostRuntimeConfig {
  gitBinaryPath: string | null;
  isTrusted: boolean;
  clonesPath?: string;
  baseBranch: string;
  trustedFilterRepos: string[];
  trustedWorkspaceRoots: string[];
  configEpoch: number;
}

/**
 * Pure helper selecting the default diff layout for a code block:
 * new / pure-addition blocks (`beforeCount === 0 && afterCount > 0`) open in `unified` view
 * to avoid an empty left pane, while modifications and deletions default to `split`.
 */
export function getDefaultDiffStyle(beforeCount: number, afterCount: number): 'split' | 'unified' {
  return beforeCount === 0 && afterCount > 0 ? 'unified' : 'split';
}

export interface RepoLegendEntry {
  alias: string;
  color: string;
  isCurrent: boolean;
  isAvailable: boolean;
}

export interface SidebarGuideItem {
  id: string;
  title: string;
  path: string;
  workspaceRoot?: string;
  workspaceLabel?: string;
  repo: string;
  isNew: boolean;
  isActive: boolean;
  updatedAtMs?: number;
  hasTests?: boolean;
  testCount?: number;
  hasLocalPlans?: boolean;
}

export interface SidebarStepItem {
  id: string;
  title: string;
  repo: string;
  guide: string;
  flowId: string;
  occurrenceIndex: number;
  hasBranch: boolean;
  isTerminal: boolean;
  isExternal: boolean;
  viewed: boolean;
  updated: boolean;
  pendingVerification?: boolean;
  isCurrent: boolean;
}

export interface SidebarFlowGroup {
  id: string;
  title: string;
  steps: SidebarStepItem[];
  /** R379: True when expanded from an optional/participant subflow rather than top-level origin flows. */
  isSubflow?: boolean;
}

export interface SidebarViewModel {
  guides: SidebarGuideItem[];
  activeGuideId: string | null;
  activeGuideTitle: string | null;
  repoLegend: RepoLegendEntry[];
  flows: SidebarFlowGroup[];
  viewedCount: number;
  totalSteps: number;
  canRestoreCheckout: boolean;
  isTrusted: boolean;
  /** Explicit loading status shown while switching walkthroughs or repositories. */
  loadingMessage?: string;
  /** R337: Explicit message when no workspace folder is open so the sidebar never hangs on "Loading…". */
  emptyWorkspaceMessage?: string;
  /** Repositories in the active Project Space when a space contains >= 2 repos. */
  activeSpaceRepos?: Array<{
    path: string;
    alias: string;
    label: string;
    active: boolean;
    isTrusted: boolean;
    guideCount: number;
  }>;
  /** True when the active repository can open the Local Testing Workbench (even with 0 guides). */
  hasLocalWorkbench?: boolean;
  /** Current Hub/Walkthrough mode for highlighting active sidebar controls. */
  activeMode?: WalkthroughMode | 'workbench';
}

export interface CodeBlockViewModel {
  id: string;
  repo: string;
  guide?: string;
  kind: 'text' | 'file';
  role: 'change' | 'context';
  change?: string;
  path: string;
  beforePath?: string;
  afterPath?: string;
  beforeMode?: string;
  afterMode?: string;
  beforeObject?: string;
  afterObject?: string;
  symbolLabel: string;
  beforeSymbolLabel?: string;
  afterSymbolLabel?: string;
  status: 'verified' | 'ambiguous' | 'stale' | 'unavailable';
  statusReason?: string;
  beforeRange: [number, number] | null;
  afterRange: [number, number] | null;
  beforeLines: string[];
  afterLines: string[];
  beforeFullLineCount: number;
  afterFullLineCount: number;
  beforeStartLine: number;
  afterStartLine: number;
  beforeSnapshotUri?: string;
  afterSnapshotUri?: string;
  hasSnapshotDiff?: boolean;
  beforeBlob?: string;
  afterBlob?: string;
  incrementalBeforeBlob?: string;
  isPartialBefore?: boolean;
  isPartialAfter?: boolean;
  beforeStartsInCodeFence?: boolean;
  afterStartsInCodeFence?: boolean;
  localFilePath?: string;
  prUrl?: string;
  incrementalBeforeLines?: string[];
  incrementalBeforeStartLine?: number;
  incrementalNotice?: string;
}

export interface ChangedFileViewModel {
  repo: string;
  path: string;
  beforePath?: string;
  afterPath?: string;
  change: string;
  fileEvents: string[];
  addedLines: number;
  removedLines: number;
  coverageStatus: 'explained' | 'partial' | 'unexplained' | 'excluded' | 'regenerated' | 'guide';
  linkedSteps: Array<{ repo: string; guide: string; stepId: string; title: string }>;
  isGuideFile: boolean;
  isBinary?: boolean;
  isNonUtf8?: boolean;
  diffTooLarge?: boolean;
  beforeObject?: string;
  afterObject?: string;
  beforeMode?: string;
  afterMode?: string;
  localFilePath?: string;
}

export interface ForkReturnViewModel {
  repo: string;
  guide: string;
  stepId: string;
  flowId?: string;
  occurrenceIndex?: number;
  label: string;
  visitedCount: number;
  totalNavigableChoices: number;
  unvisitedChoices: Array<{
    id: string;
    when: string;
    to: { repo: string; guide: string; step: string; flowId?: string; occurrenceIndex?: number; label: string };
  }>;
  inlineOutcomeCount: number;
}

export interface HubModalViewModel {
  confirmId: string;
  kind: string;
  title: string;
  message: string;
  detail?: string;
  warning?: string;
  confirmLabel: string;
  cancelLabel?: string;
  danger?: boolean;
  inputSpec?: {
    label: string;
    placeholder?: string;
    defaultValue?: string;
    required?: boolean;
    multiline?: boolean;
  };
  checkboxSpec?: {
    label: string;
    defaultChecked?: boolean;
  };
}

export interface HubRepoSummary {
  path: string;
  alias: string;
  label: string;
  isBare: boolean;
  isTrusted: boolean;
  filterTrusted: boolean;
  active: boolean;
  guideCount: number;
  currentBranch?: string;
  spaceId?: string;
}

export interface HubSpaceSummary {
  id: string;
  name: string;
  projectId?: string;
  repoPaths: string[];
  activeRepoPath: string | null;
  active: boolean;
  guideCount: number;
  currentBranch?: string;
  hasUntrustedRepo?: boolean;
  missingRepoPaths?: string[];
}

export interface HubRuntimeModeInfo {
  mode: 'global-cli' | 'local-build';
  branch?: string;
  shortSha?: string;
  developerLocalRestartEnabled: boolean;
  canRestartLocalBuild: boolean;
  localBuildRepoPath?: string;
  installedUpdateAvailable?: boolean;
  installedUpdateReason?: string;
}

export interface LocalWorkbenchArtifactItem {
  name: string;
  sizeBytes: number;
  mtimeMs: number;
  sha256?: string;
}

export interface LocalWorkbenchParamViewModel {
  id: string;
  label: string;
  kind: 'artifact-file' | 'enum';
  dir?: string;
  options?: string[];
  artifacts?: LocalWorkbenchArtifactItem[];
  required?: boolean;
}

export interface LocalWorkbenchActionViewModel {
  id: string;
  label: string;
  description?: string;
  group: string;
  run: string;
  cwd?: string;
  source: 'workbench' | 'config';
  params: LocalWorkbenchParamViewModel[];
  allowAutoRestart?: boolean;
  refreshArtifactsAfter?: boolean;
  modifiedOnBranch: boolean;
  modifiedPaths: string[];
  runStatus: string;
  runReason?: string;
  outputTail: string[];
}

export interface RepoWorkbenchViewModel {
  repoPath: string;
  repoAlias: string;
  repoLabel: string;
  scopeKey: string;
  isTrusted: boolean;
  isBare: boolean;
  title?: string;
  sourcePath?: string;
  actions: LocalWorkbenchActionViewModel[];
  diagnostics: string[];
  canBuildAndRestartLocal: boolean;
  localBuildActive: boolean;
  developerLocalRestartEnabled: boolean;
  installedUpdateAvailable: boolean;
}

export interface HubSessionViewModel {
  repos: HubRepoSummary[];
  activeRepoPath: string | null;
  activeRepoTrusted: boolean;
  activeRepoFilterTrusted: boolean;
  editorScheme: string;
  version: string;
  recentRepos?: string[];
  lastBrowseDir?: string;
  spaces?: HubSpaceSummary[];
  activeSpaceId?: string | null;
  runtime?: HubRuntimeModeInfo;
  initialStage?: 'walkthrough' | 'map' | 'workbench';
  initialMapTab?: 'walkthrough' | 'architecture';
  initialIntroTab?: 'walkthrough' | 'architecture';
}

export interface TestCaseViewModel {
  id: string;
  label: string;
  description?: string;
  block?: CodeBlockViewModel;
  setupBlocks: CodeBlockViewModel[];
  generatedFiles: Array<{
    path: string;
    ref: string;
    change?: string;
    beforeSnapshotUri?: string;
    afterSnapshotUri?: string;
  }>;
}

export interface OtherEvidenceViewModel {
  id: string;
  kind: string;
  label: string;
  description?: string;
  textSummary?: string;
  block?: CodeBlockViewModel;
}

export interface StepContentPart {
  kind: 'text' | 'block';
  text?: string;
  block?: CodeBlockViewModel;
}

export interface StepBranchChoiceViewModel {
  id: string;
  when: string;
  to?: { repo: string; guide: string; step: string; flowId?: string; occurrenceIndex?: number; label: string };
  outcome?: string;
}

export interface StepViewModel {
  id: string;
  repo: string;
  guide: string;
  title: string;
  section?: string;
  prNumber?: number;
  prUrl?: string;
  flowId: string;
  flowTitle: string;
  indexInFlow: number;
  occurrenceIndex: number;
  totalInFlow: number;
  viewed: boolean;
  updated: boolean;
  fingerprint: string;
  tags: string[];
  parts: StepContentPart[];
  branch?: {
    atRef: string;
    choices: StepBranchChoiceViewModel[];
  };
  nextStep?: { repo: string; guide: string; step: string; flowId?: string; occurrenceIndex?: number; label: string };
  prevStep?: { repo: string; guide: string; step: string; flowId?: string; occurrenceIndex?: number; label: string };
  outcome?: string;
  relatedFlows: Array<{ repo: string; guide: string; flow: string; label: string }>;
  testNote?: string;
  tests: TestCaseViewModel[];
  otherEvidence: OtherEvidenceViewModel[];
  decisions: Array<{ id: string; title: string; reason: string; thread?: string }>;
}

export interface WalkthroughMapNode {
  id: string;
  stepId: string;
  repo: string;
  guide: string;
  title: string;
  lane: number;
  row: number;
  stepNumber: number;
  occurrenceIndex: number;
  fileCount: number;
  testCount: number;
  hasBranch: boolean;
  isTerminal: boolean;
  isOutcomeNode?: boolean;
  isExternal: boolean;
  viewed: boolean;
  updated: boolean;
  isCurrent: boolean;
  flowId: string;
}

export interface WalkthroughMapEdge {
  from: string;
  to: string;
  label?: string;
  kind: 'spine' | 'branch' | 'rejoin' | 'subflow';
}

export interface WalkthroughMapGraph {
  flows: Array<{
    id: string;
    title: string;
    stepCount: number;
    viewedCount: number;
  }>;
  nodes: WalkthroughMapNode[];
  edges: WalkthroughMapEdge[];
  laneCount: number;
}

export interface ArchitectureMapGraph {
  nodes: Array<{
    id: string;
    label: string;
    target: { repo: string; guide: string; step: string; ref: string };
  }>;
  edges: Array<{
    from: string;
    to: string;
    label: string;
  }>;
}

export interface ContextPreviewModel {
  stepId: string;
  stepTitle?: string;
  repo?: string;
  guide?: string;
  documentVersion: number;
  payloadId: string;
  tokenizer: string;
  counts: { yaml: number; toon: number };
  fewest: 'yaml' | 'toon' | 'tie';
  yaml: string;
  toon: string;
  unavailable?: { yaml?: string; toon?: string };
}

export interface RegeneratedFileEntry {
  repo: string;
  path: string;
  change: string;
  rule?: string;
  beforeSnapshotUri?: string;
  afterSnapshotUri?: string;
}

export interface ParticipantCoverageSummary {
  repo: string;
  guide: string;
  state: string;
  eligible: number;
  linked: number;
  percentageLabel: string;
  fileEvents: number;
  linkedFileEvents: number;
  unexplained: UnexplainedSpan[];
}

export interface CoverageViewModel {
  eligible: number;
  linked: number;
  percentageLabel: string;
  fileEvents: number;
  linkedFileEvents: number;
  excluded: Array<{ reason: string; lines: number; rule?: string }>;
  unexplained: UnexplainedSpan[];
  regeneratedFiles: RegeneratedFileEntry[];
  /** Per-participant coverage summaries for coordinated multi-repo walkthroughs (Nav-1 Item #3). */
  participants?: ParticipantCoverageSummary[];
  /** R370: True when one or more Git blobs were missing locally (partial clone). */
  partial?: boolean;
  coverageUnavailableReason?: string;
}

export interface ParticipantStatusViewModel {
  repo: string;
  guideId: string;
  state: 'resolved' | 'missing-clone' | 'invalid-mapping' | 'ambiguous' | 'not-found';
  mappedPath?: string;
  remoteUrl?: string;
  /** R353: True when `remoteUrl` comes from worktree/PR config rather than approved base policy. */
  isProposedRemote?: boolean;
  selectedCommit?: string;
  /** R153: Symbolic ref currently selected when available (allows changing revision even when resolved). */
  selectedRef?: string;
  reason?: string;
  candidates?: Array<{ commit: string; refs: string[] }>;
}

export interface CoordinationDependencyViewModel {
  participant: { repo: string; guide: string };
  dependsOn: { repo: string; guide: string };
  reason: string;
  participantState: string;
  dependsOnState: string;
}

export interface MergeOrderItemViewModel {
  repo: string;
  guide: string;
  state: string;
}

export interface UnresolvedTargetViewModel {
  repo: string;
  guide: string;
  flow?: string;
  step?: string;
  reason: string;
}

export interface LocalPlanStepViewModel {
  key: string;
  groupId: string;
  actionId: string;
  repo: string;
  cwd?: string;
  environment?: string;
  requires: Array<{ file: string; variables?: string[] }>;
  kind: 'command' | 'service';
  catalogId: string;
  resolvedCommand: string | null;
  commandCwd?: string;
  needs: string[];
  missingPrerequisites: string[];
  readyKind?: 'log' | 'command' | 'manual';
  readyLabel?: string;
  readyCommandPreview?: string;
  manualDiagnostic?: string;
  manualDiagnosticCommand?: string;
  changedInPr: Array<{ repo: string; guide: string; step: string; ref: string }>;
  definitionChangedInPr: boolean;
  definitionChangedPaths: string[];
  isExternalCheckout: boolean;
  externalGrantActive: boolean;
  workingTreeDiffersFromReviewed: boolean;
  workingTreeDiffReason?: string;
  /** D13: True when owning config or setup recipe fell back to unreviewed local HEAD. */
  configUnreviewedHead?: boolean;
  templateUnreviewedHead?: boolean;
  /** 04-decisiones.md:269: True when command spans multiple lines. */
  isMultilineCommand?: boolean;
  /** R205: External services declared via `dependsOn` not managed by this recipe. */
  externalServiceDependencies?: string[];
  runStatus: string;
  runReason?: string;
  outputTail: string[];
}

export interface LocalPlanViewModel {
  planId: string;
  ownerRepo?: string;
  ownerGuide?: string;
  scopeKey: string;
  scenario: string;
  prerequisites: string[];
  expected?: string;
  recipeId?: string;
  recipeTitle?: string;
  steps: LocalPlanStepViewModel[];
  inlineInstructions: string[];
  linkedPlans: Array<{ repo: string; guide: string; plan: string }>;
  diagnostics: Diagnostic[];
  hasGraphError: boolean;
}

export interface RunnerStateDeltaMessage {
  type: 'runnerState';
  statesByScope: Record<
    string,
    Record<string, { status: string; reason?: string; outputTail: string[] }>
  >;
  runningServicesCount: number;
}

export interface PendingRecoverySummary {
  operationId: string;
  createdAt: string;
  entries: Array<{
    alias: string;
    originalBranch: string | null;
    originalHead: string;
    targetRef: string;
    hasStash: boolean;
    phase: string;
  }>;
}

export interface WalkthroughViewModel {
  surface: WebviewSurface;
  isTrusted: boolean;
  canAuthorEdits: boolean;
  documentUri: string;
  documentVersion: number;
  isHistoricalReadOnly: boolean;
  guideId: string | null;
  guideTitle: string;
  guidePurpose: string;
  repo: string;
  originRepo?: string;
  originGuideId?: string;
  enteredViaParticipant?: { repo: string; guide: string; originState: string };
  tags: string[];
  prNumber?: number;
  prUrl?: string;
  scopeLabel: string;
  authoredBase?: string;
  authoredHead?: string;
  comparisonBase?: string;
  comparisonHead?: string;
  comparisonFallbackNotice?: string;
  canSwitchCheckout: boolean;
  mode: WalkthroughMode;
  selectedLocalPlan?: { repo?: string; guide?: string; planId: string };
  diffMode: 'full' | 'since-last-review';
  hasPreviousReview: boolean;
  sinceLastReviewNotice?: string;
  updatedQueueCount: number;
  focusedBlockId?: string;
  returnTarget?: { label: string; stepId: string; mode?: 'step' | 'test-locally' };
  activeForkReturn?: ForkReturnViewModel;
  repoLegend: RepoLegendEntry[];
  participants: ParticipantStatusViewModel[];
  coordinationDependencies: CoordinationDependencyViewModel[];
  recommendedMergeOrder: MergeOrderItemViewModel[];
  unresolvedTargets: UnresolvedTargetViewModel[];
  pendingRecovery: PendingRecoverySummary | null;
  runningServicesCount: number;
  localPlans: LocalPlanViewModel[];
  coverage: CoverageViewModel | null;
  signals?: SignalEvaluationSummary[];
  signalDismissals?: SignalDismissalSummary[];
  manualExclusions?: ManualExclusionSummary[];
  classifications?: ClassificationSummary[];
  changedFiles?: ChangedFileViewModel[];
  diagnostics: Diagnostic[];
  activeStep: StepViewModel | null;
  walkthroughMap: WalkthroughMapGraph;
  architectureMap: ArchitectureMapGraph | null;
  contextPreview: ContextPreviewModel | null;
  rawGuideSummary?: Pick<GuideDoc, 'id' | 'repo' | 'title' | 'purpose'>;
  /** Progressive loading phase (`initial` Phase 1 skeleton/entry vs `full` Phase 2 complete coverage — `W02`, `W04`). */
  loadPhase?: WalkthroughLoadPhase;
  /** Explicit coverage readiness state so UI shows a pending indicator during Phase 1 instead of hiding coverage (`R2-A2`). */
  coverageStatus?: 'pending' | 'ready' | 'unavailable';
  /** R330/R340: Explicit host error or expired-snapshot state rendered cleanly instead of a blank webview. */
  errorState?: { title: string; message: string; suggestion?: string };
}

/**
 * Typed union of all host-to-webview messages across the UI surfaces (`walkthrough`, `sidebar`, `map`, `hub`),
 * shared by the Local Review Hub web transport (`R2-A3`).
 */
export type HostToWebviewMessage =
  | { type: 'walkthroughState'; model: WalkthroughViewModel }
  | { type: 'walkthroughEnrichment'; model: WalkthroughViewModel }
  | { type: 'walkthroughLoading'; guideId: string; guideTitle: string; repo?: string }
  | { type: 'walkthroughEmpty'; title: string; message: string; hasRepos: boolean }
  | RunnerStateDeltaMessage
  | { type: 'sidebarState'; model: SidebarViewModel }
  | { type: 'mapState'; model: WalkthroughViewModel; initialTab?: 'walkthrough' | 'architecture' }
  | { type: 'changedFileDiffLoaded'; repo: string; path: string; block?: CodeBlockViewModel; error?: string }
  | { type: 'hubModal'; modal: HubModalViewModel }
  | { type: 'hubModalDismiss'; confirmId?: string }
  | { type: 'hubToast'; level: 'info' | 'warning' | 'error'; message: string; copyText?: string }
  | { type: 'hubSessionUpdate'; session: HubSessionViewModel }
  | { type: 'repoWorkbenchState'; model: RepoWorkbenchViewModel | null }
  | { type: 'hubRestarting'; previousBootId: string; target: 'installed' | 'local-build'; message?: string }
  | { type: 'hubUpdateAvailable'; reason: string; message: string };

export type WebviewIntent =
  | { type: 'ready' }
  | { type: 'selectGuide'; path: string; workspaceRoot?: string; initialStepId?: string }
  | { type: 'startWalkthrough'; updatedOnly?: boolean }
  | { type: 'showIntro' }
  | { type: 'showTestLocally' }
  | { type: 'showChangedFiles' }
  | {
      type: 'selectStep';
      stepId: string;
      flowId?: string;
      occurrenceIndex?: number;
      repo?: string;
      guide?: string;
      blockId?: string;
      pushReturn?: boolean;
      fromForkChoiceId?: string;
      markViewedStepId?: string;
      markViewedRepo?: string;
      markViewedGuide?: string;
      /** R349: Fingerprint visible in webview when marking viewed, preventing stale marks after push. */
      markViewedFingerprint?: string;
    }
  | { type: 'openRelatedFlow'; flowId: string; repo?: string; guide?: string }
  | { type: 'returnBack' }
  | { type: 'returnToFork' }
  | { type: 'switchForkBranch'; choiceId: string }
  | { type: 'toggleViewed'; stepId: string; viewed: boolean; repo?: string; guide?: string; fingerprint?: string }
  | { type: 'setDiffMode'; mode: 'full' | 'since-last-review' }
  | { type: 'expandContext'; blockId: string; side: 'before' | 'after'; delta: number | 'all' }
  | { type: 'openDiff'; blockId: string }
  | { type: 'openRegeneratedDiff'; path: string; repo?: string }
  | { type: 'openLocalCopy'; blockId?: string; path: string; line?: number; repo?: string; isActiveGuideYaml?: boolean }
  | { type: 'openUnexplained'; repo: string; path: string; side: 'before' | 'after'; line: number; event?: string }
  | { type: 'loadChangedFileDiff'; repo: string; path: string }
  | { type: 'openChangedFileDiff'; repo: string; path: string }
  | { type: 'openSignalOccurrence'; repo: string; path: string; side?: 'before' | 'after'; line?: number; event?: string }
  | {
      type: 'dismissSignalOccurrence';
      repo: string;
      guide: string;
      ruleId: string;
      signalId: string;
      path: string;
      side?: 'before' | 'after';
      line?: number;
      event?: string;
      beforePath?: string;
      afterPath?: string;
      reason?: string;
    }
  | {
      type: 'explainUnexplained';
      repo: string;
      path: string;
      side?: 'before' | 'after';
      lines?: [number, number];
      event?: string;
      beforePath?: string;
      afterPath?: string;
    }
  | { type: 'openClassificationDiff'; repo: string; ref: string; path?: string; side?: 'before' | 'after'; line?: number }
  | { type: 'openSiblingGuide'; repo: string; guide: string }
  | { type: 'copyPreviewUrl'; url: string }
  | { type: 'openMap'; tab?: 'walkthrough' | 'architecture' }
  | { type: 'openArchitectureTarget'; repo: string; guide: string; step: string; ref: string }
  | { type: 'openPrUrl'; url?: string; blockId?: string; stepScope?: boolean }
  | { type: 'openYamlSource'; line?: number }
  | { type: 'requestContextPreview'; stepId: string; repo?: string; guide?: string }
  | {
      type: 'confirmCopyContext';
      stepId: string;
      format: 'yaml' | 'toon';
      documentVersion?: number;
      payloadId?: string;
      repo?: string;
      guide?: string;
    }
  | { type: 'cancelCopyContext' }
  | { type: 'chooseExistingClone'; repo: string; path?: string }
  | { type: 'cloneRepository'; repo: string; remoteUrl?: string; targetDir?: string }
  | { type: 'pickParticipantRef'; repo: string; guideId?: string; commit: string; refName?: string }
  | { type: 'switchReviewBranches' }
  | { type: 'restorePreviousEnvironment' }
  | { type: 'copyLocalCommand'; command?: string; scopeKey?: string; planId?: string; key?: string; variant?: 'command' | 'diagnostic' }
  | { type: 'runLocalAction'; scopeKey?: string; planId: string; key: string }
  | { type: 'runLocalGroup'; scopeKey?: string; planId: string; groupId: string }
  | { type: 'runLocalAll'; scopeKey?: string; planId: string }
  | { type: 'runManualDiagnostic'; scopeKey?: string; planId: string; key: string }
  | { type: 'openLinkedPlan'; repo: string; guide: string; plan: string }
  | { type: 'grantExternalRepo'; repo: string; dir: string; scopeKey?: string; planId?: string; actionKey?: string }
  | { type: 'confirmManualReady'; scopeKey?: string; planId?: string; key: string }
  | { type: 'confirmExternalDependency'; scopeKey?: string; planId?: string; depKey: string }
  | { type: 'stopLocalService'; scopeKey?: string; planId?: string; key: string }
  | { type: 'stopLocalServices' }
  | { type: 'openSetupChangeLink'; repo: string; guide: string; step: string; ref: string }
  | { type: 'refreshComparison' }
  | { type: 'finishReview' }
  | { type: 'clearWalkthroughCache' }
  | { type: 'setSessionTrust'; trusted: boolean; repoPath?: string }
  | { type: 'allowRepoFilters'; repoPath?: string }
  | { type: 'addWorkspaceRepo'; path: string; spaceId?: string; createNewSpace?: boolean; spaceName?: string }
  | { type: 'removeWorkspaceRepo'; path: string }
  | { type: 'selectWorkspaceRepo'; path: string }
  | { type: 'selectProjectSpace'; spaceId: string }
  | { type: 'createProjectSpace'; repoPath: string; name?: string }
  | { type: 'renameProjectSpace'; spaceId: string; name: string }
  | { type: 'deleteProjectSpace'; spaceId: string }
  | { type: 'addRepoToSpace'; spaceId: string; path: string }
  | {
      type: 'setHubStage';
      stage: 'walkthrough' | 'map' | 'workbench';
      mapTab?: 'walkthrough' | 'architecture';
      introTab?: 'walkthrough' | 'architecture';
    }
  | { type: 'setDeveloperMode'; enabled: boolean }
  | {
      type: 'runRepoAction';
      repoPath: string;
      actionId: string;
      params?: Record<string, string>;
      autoRestartAfter?: boolean;
    }
  | { type: 'stopRepoAction'; repoPath: string; actionId: string }
  | { type: 'refreshActionArtifacts'; repoPath: string }
  | { type: 'restartHub'; target: 'installed' | 'local-build'; repoPath?: string; buildFirst?: boolean }
  | { type: 'buildIndex'; repoPath?: string };

const HUB_ONLY_INTENT_TYPES = [
  'clearWalkthroughCache',
  'setSessionTrust',
  'addWorkspaceRepo',
  'removeWorkspaceRepo',
  'selectWorkspaceRepo',
  'selectProjectSpace',
  'createProjectSpace',
  'renameProjectSpace',
  'deleteProjectSpace',
  'addRepoToSpace',
  'buildIndex',
] as const;

const WALKTHROUGH_INTENT_TYPES = [
  'ready',
  'selectGuide',
  'startWalkthrough',
  'showIntro',
  'showTestLocally',
  'showChangedFiles',
  'selectStep',
  'openRelatedFlow',
  'returnBack',
  'returnToFork',
  'switchForkBranch',
  'toggleViewed',
  'setDiffMode',
  'expandContext',
  'openDiff',
  'openRegeneratedDiff',
  'openLocalCopy',
  'openUnexplained',
  'loadChangedFileDiff',
  'openChangedFileDiff',
  'openSignalOccurrence',
  'dismissSignalOccurrence',
  'explainUnexplained',
  'openClassificationDiff',
  'openSiblingGuide',
  'copyPreviewUrl',
  'openMap',
  'openArchitectureTarget',
  'openPrUrl',
  'openYamlSource',
  'requestContextPreview',
  'confirmCopyContext',
  'cancelCopyContext',
  'chooseExistingClone',
  'cloneRepository',
  'pickParticipantRef',
  'switchReviewBranches',
  'restorePreviousEnvironment',
  'copyLocalCommand',
  'runLocalAction',
  'runLocalGroup',
  'runLocalAll',
  'runManualDiagnostic',
  'openLinkedPlan',
  'grantExternalRepo',
  'confirmManualReady',
  'confirmExternalDependency',
  'stopLocalService',
  'stopLocalServices',
  'openSetupChangeLink',
  'refreshComparison',
  'finishReview',
  'allowRepoFilters',
  'setHubStage',
  'setDeveloperMode',
  'runRepoAction',
  'stopRepoAction',
  'refreshActionArtifacts',
  'restartHub',
] as const;

const ALLOWED_INTENT_TYPES = new Set<string>([
  ...WALKTHROUGH_INTENT_TYPES,
  ...HUB_ONLY_INTENT_TYPES,
]);

// R317: Surface-scoped intent allowlists prevent sidebar/map webviews from invoking unrelated host actions.
const ALLOWED_INTENTS_BY_SURFACE: Record<WebviewSurface, Set<string>> = {
  sidebar: new Set([
    'ready',
    'selectGuide',
    'selectWorkspaceRepo',
    'showIntro',
    'showTestLocally',
    'showChangedFiles',
    'selectStep',
    'openMap',
    'setHubStage',
    'restorePreviousEnvironment',
    'finishReview',
  ]),
  map: new Set([
    'ready',
    'selectStep',
    'returnBack',
    'openArchitectureTarget',
    'setHubStage',
  ]),
  walkthrough: new Set(WALKTHROUGH_INTENT_TYPES),
  hub: new Set([
    'ready',
    'showChangedFiles',
    'showTestLocally',
    'openYamlSource',
    'allowRepoFilters',
    'setHubStage',
    'setDeveloperMode',
    'runRepoAction',
    'stopRepoAction',
    'refreshActionArtifacts',
    'restartHub',
    'stopLocalServices',
    ...HUB_ONLY_INTENT_TYPES,
  ]),
};

/**
 * R350 & N077: Escapes Markdown link syntax (`[label](command:...)`) in untrusted repo/guide text
 * before passing it to non-modal `vscode.window.show*Message(...)` without corrupting Windows `\` paths.
 */
export function escapeNotificationMarkdown(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').replace(/([\[\]()])/g, '\\$1');
}

function isValidCloneRemoteFormat(url: string): boolean {
  if (!url || /\s/.test(url)) return false;
  if (/^(?:javascript|data|vbscript|file):/i.test(url)) return false;
  if (/^(?:https?|ssh):\/\/[^\s]+$/i.test(url)) return true;
  // Nav-12: Accept valid SCP remotes including single-component paths (`git@internal.example:api.git`)!
  if (/^(?:[^@\s/:]+@)?(?:\[[0-9A-Fa-f:]+\]|[A-Za-z0-9.-]+):[^\s/()][^\s()]*$/.test(url)) return true;
  return false;
}

const PREVIEW_URL_BIDI_RE = /[\u061C\u202A-\u202E\u2066-\u2069]/;
const PREVIEW_URL_CTRL_RE = /[\x00-\x1F\x7F\\]/;

export function isValidSafePreviewUrl(raw: string): boolean {
  if (!raw || raw.length > 2048) return false;
  if (raw.startsWith('//') || PREVIEW_URL_CTRL_RE.test(raw) || PREVIEW_URL_BIDI_RE.test(raw)) return false;
  if (/^\s|\s$/.test(raw) || /\s/.test(raw)) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' || parsed.protocol === 'mailto:';
  } catch {
    return false;
  }
}

export function validateWebviewIntent(raw: unknown, surface?: WebviewSurface): WebviewIntent | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const msg = raw as Record<string, unknown>;
  if (typeof msg.type !== 'string' || !ALLOWED_INTENT_TYPES.has(msg.type)) return null;
  if (surface && !ALLOWED_INTENTS_BY_SURFACE[surface].has(msg.type)) return null;

  switch (msg.type) {
    case 'ready':
    case 'showIntro':
    case 'showTestLocally':
    case 'showChangedFiles':
    case 'returnBack':
    case 'returnToFork':
    case 'cancelCopyContext':
    case 'switchReviewBranches':
    case 'restorePreviousEnvironment':
    case 'stopLocalServices':
    case 'refreshComparison':
    case 'finishReview':
    case 'clearWalkthroughCache':
      return { type: msg.type };
    case 'openYamlSource': {
      if (msg.line !== undefined) {
        if (
          typeof msg.line !== 'number' ||
          !Number.isSafeInteger(msg.line) ||
          msg.line < 1 ||
          msg.line > 1_000_000
        ) {
          return null;
        }
        return { type: 'openYamlSource', line: msg.line };
      }
      return { type: 'openYamlSource' };
    }
    case 'startWalkthrough':
      return {
        type: 'startWalkthrough',
        ...(typeof msg.updatedOnly === 'boolean' ? { updatedOnly: msg.updatedOnly } : {}),
      };
    case 'selectGuide': {
      if (typeof msg.path !== 'string' || msg.path.length === 0) return null;
      let initialStepId: string | undefined;
      if (msg.initialStepId !== undefined) {
        if (
          typeof msg.initialStepId !== 'string' ||
          msg.initialStepId.length === 0 ||
          msg.initialStepId.length > 200 ||
          !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(msg.initialStepId)
        ) {
          return null;
        }
        initialStepId = msg.initialStepId;
      }
      return {
        type: 'selectGuide',
        path: msg.path,
        ...(typeof msg.workspaceRoot === 'string' && msg.workspaceRoot.length > 0
          ? { workspaceRoot: msg.workspaceRoot }
          : {}),
        ...(initialStepId ? { initialStepId } : {}),
      };
    }
    case 'selectStep':
      return typeof msg.stepId === 'string' && msg.stepId.length > 0
        ? {
            type: 'selectStep',
            stepId: msg.stepId,
            ...(typeof msg.flowId === 'string' ? { flowId: msg.flowId } : {}),
            ...(typeof msg.occurrenceIndex === 'number' && Number.isInteger(msg.occurrenceIndex) && msg.occurrenceIndex >= 0
              ? { occurrenceIndex: msg.occurrenceIndex }
              : {}),
            ...(typeof msg.repo === 'string' ? { repo: msg.repo } : {}),
            ...(typeof msg.guide === 'string' ? { guide: msg.guide } : {}),
            ...(typeof msg.blockId === 'string' ? { blockId: msg.blockId } : {}),
            ...(typeof msg.pushReturn === 'boolean' ? { pushReturn: msg.pushReturn } : {}),
            ...(typeof msg.fromForkChoiceId === 'string' && msg.fromForkChoiceId.length > 0
              ? { fromForkChoiceId: msg.fromForkChoiceId }
              : {}),
            ...(typeof msg.markViewedStepId === 'string' ? { markViewedStepId: msg.markViewedStepId } : {}),
            ...(typeof msg.markViewedRepo === 'string' ? { markViewedRepo: msg.markViewedRepo } : {}),
            ...(typeof msg.markViewedGuide === 'string' ? { markViewedGuide: msg.markViewedGuide } : {}),
            ...(typeof msg.markViewedFingerprint === 'string'
              ? { markViewedFingerprint: msg.markViewedFingerprint }
              : {}),
          }
        : null;
    case 'switchForkBranch':
      return typeof msg.choiceId === 'string' && msg.choiceId.length > 0
        ? { type: 'switchForkBranch', choiceId: msg.choiceId }
        : null;
    case 'openRelatedFlow':
      return typeof msg.flowId === 'string' && msg.flowId.length > 0
        ? {
            type: 'openRelatedFlow',
            flowId: msg.flowId,
            ...(typeof msg.repo === 'string' ? { repo: msg.repo } : {}),
            ...(typeof msg.guide === 'string' ? { guide: msg.guide } : {}),
          }
        : null;
    case 'toggleViewed':
      return typeof msg.stepId === 'string' && typeof msg.viewed === 'boolean'
        ? {
            type: 'toggleViewed',
            stepId: msg.stepId,
            viewed: msg.viewed,
            ...(typeof msg.repo === 'string' ? { repo: msg.repo } : {}),
            ...(typeof msg.guide === 'string' ? { guide: msg.guide } : {}),
            ...(typeof msg.fingerprint === 'string' ? { fingerprint: msg.fingerprint } : {}),
          }
        : null;
    case 'setDiffMode':
      return msg.mode === 'full' || msg.mode === 'since-last-review'
        ? { type: 'setDiffMode', mode: msg.mode }
        : null;
    case 'expandContext':
      return typeof msg.blockId === 'string' &&
        (msg.side === 'before' || msg.side === 'after') &&
        (msg.delta === 'all' || (typeof msg.delta === 'number' && Number.isInteger(msg.delta) && msg.delta > 0 && msg.delta <= 500))
        ? { type: 'expandContext', blockId: msg.blockId, side: msg.side, delta: msg.delta }
        : null;
    case 'openDiff':
      return typeof msg.blockId === 'string' ? { type: 'openDiff', blockId: msg.blockId } : null;
    case 'openRegeneratedDiff':
      return typeof msg.path === 'string' && msg.path.length > 0
        ? {
            type: 'openRegeneratedDiff',
            path: msg.path,
            ...(typeof msg.repo === 'string' ? { repo: msg.repo } : {}),
          }
        : null;
    case 'openLocalCopy':
      if (msg.isActiveGuideYaml !== undefined && typeof msg.isActiveGuideYaml !== 'boolean') return null;
      return typeof msg.path === 'string'
        ? {
            type: 'openLocalCopy',
            ...(typeof msg.blockId === 'string' ? { blockId: msg.blockId } : {}),
            path: msg.path,
            ...(typeof msg.line === 'number' && Number.isInteger(msg.line) && msg.line >= 1 ? { line: msg.line } : {}),
            ...(typeof msg.repo === 'string' ? { repo: msg.repo } : {}),
            ...(msg.isActiveGuideYaml === true ? { isActiveGuideYaml: true } : {}),
          }
        : null;
    case 'openUnexplained':
      return typeof msg.repo === 'string' &&
        typeof msg.path === 'string' &&
        (msg.side === 'before' || msg.side === 'after') &&
        typeof msg.line === 'number' &&
        Number.isInteger(msg.line) &&
        msg.line >= 1 &&
        (msg.event === undefined || typeof msg.event === 'string')
        ? {
            type: 'openUnexplained',
            repo: msg.repo,
            path: msg.path,
            side: msg.side,
            line: msg.line,
            ...(typeof msg.event === 'string' && msg.event.length > 0 ? { event: msg.event } : {}),
          }
        : null;
    case 'openMap':
      return {
        type: 'openMap',
        ...(msg.tab === 'walkthrough' || msg.tab === 'architecture' ? { tab: msg.tab } : {}),
      };
    case 'openArchitectureTarget':
      return typeof msg.repo === 'string' &&
        typeof msg.guide === 'string' &&
        typeof msg.step === 'string' &&
        typeof msg.ref === 'string'
        ? { type: 'openArchitectureTarget', repo: msg.repo, guide: msg.guide, step: msg.step, ref: msg.ref }
        : null;
    case 'openSetupChangeLink':
      return typeof msg.repo === 'string' &&
        typeof msg.guide === 'string' &&
        typeof msg.step === 'string' &&
        typeof msg.ref === 'string'
        ? { type: 'openSetupChangeLink', repo: msg.repo, guide: msg.guide, step: msg.step, ref: msg.ref }
        : null;
    case 'openPrUrl': {
      const hasValidUrl = typeof msg.url === 'string' && /^https?:\/\/[^\s]+$/.test(msg.url);
      const hasBlockId = typeof msg.blockId === 'string' && msg.blockId.length > 0;
      const hasStepScope = typeof msg.stepScope === 'boolean';
      if (msg.url !== undefined && !hasValidUrl) return null;
      if (!hasValidUrl && !hasBlockId && !hasStepScope) return null;
      return {
        type: 'openPrUrl',
        ...(hasValidUrl ? { url: msg.url as string } : {}),
        ...(hasBlockId ? { blockId: msg.blockId as string } : {}),
        ...(hasStepScope ? { stepScope: msg.stepScope as boolean } : {}),
      };
    }
    case 'requestContextPreview':
      return typeof msg.stepId === 'string'
        ? {
            type: 'requestContextPreview',
            stepId: msg.stepId,
            ...(typeof msg.repo === 'string' ? { repo: msg.repo } : {}),
            ...(typeof msg.guide === 'string' ? { guide: msg.guide } : {}),
          }
        : null;
    case 'confirmCopyContext':
      return typeof msg.stepId === 'string' && (msg.format === 'yaml' || msg.format === 'toon')
        ? {
            type: 'confirmCopyContext',
            stepId: msg.stepId,
            format: msg.format,
            ...(typeof msg.documentVersion === 'number' && Number.isInteger(msg.documentVersion)
              ? { documentVersion: msg.documentVersion }
              : {}),
            ...(typeof msg.payloadId === 'string' && msg.payloadId.length > 0 ? { payloadId: msg.payloadId } : {}),
            ...(typeof msg.repo === 'string' ? { repo: msg.repo } : {}),
            ...(typeof msg.guide === 'string' ? { guide: msg.guide } : {}),
          }
        : null;
    case 'chooseExistingClone':
      return typeof msg.repo === 'string' && msg.repo.length > 0
        ? {
            type: 'chooseExistingClone',
            repo: msg.repo,
            ...(typeof msg.path === 'string' && msg.path.length > 0 ? { path: msg.path } : {}),
          }
        : null;
    case 'cloneRepository':
      if (typeof msg.repo !== 'string' || !msg.repo) return null;
      if (msg.remoteUrl !== undefined) {
        if (typeof msg.remoteUrl !== 'string' || !isValidCloneRemoteFormat(msg.remoteUrl)) return null;
      }
      if (msg.targetDir !== undefined && (typeof msg.targetDir !== 'string' || msg.targetDir.length === 0)) {
        return null;
      }
      return {
        type: 'cloneRepository',
        repo: msg.repo,
        ...(typeof msg.remoteUrl === 'string' ? { remoteUrl: msg.remoteUrl } : {}),
        ...(typeof msg.targetDir === 'string' ? { targetDir: msg.targetDir } : {}),
      };
    case 'loadChangedFileDiff':
      return typeof msg.repo === 'string' && msg.repo.length > 0 && typeof msg.path === 'string' && msg.path.length > 0
        ? { type: 'loadChangedFileDiff', repo: msg.repo, path: msg.path }
        : null;
    case 'openChangedFileDiff':
      return typeof msg.repo === 'string' && msg.repo.length > 0 && typeof msg.path === 'string' && msg.path.length > 0
        ? { type: 'openChangedFileDiff', repo: msg.repo, path: msg.path }
        : null;
    case 'openSignalOccurrence':
      if (typeof msg.repo !== 'string' || !msg.repo || typeof msg.path !== 'string' || !msg.path) return null;
      if (msg.side !== undefined && msg.side !== 'before' && msg.side !== 'after') return null;
      if (msg.line !== undefined && (typeof msg.line !== 'number' || !Number.isInteger(msg.line) || msg.line < 1)) return null;
      return {
        type: 'openSignalOccurrence',
        repo: msg.repo,
        path: msg.path,
        ...(msg.side === 'before' || msg.side === 'after' ? { side: msg.side } : {}),
        ...(typeof msg.line === 'number' ? { line: msg.line } : {}),
        ...(typeof msg.event === 'string' && msg.event.length > 0 ? { event: msg.event } : {}),
      };
    case 'dismissSignalOccurrence':
      if (
        typeof msg.repo !== 'string' || !msg.repo ||
        typeof msg.guide !== 'string' || !msg.guide ||
        typeof msg.ruleId !== 'string' || !msg.ruleId ||
        typeof msg.signalId !== 'string' || !msg.signalId ||
        typeof msg.path !== 'string' || !msg.path
      ) return null;
      if (msg.side !== undefined && msg.side !== 'before' && msg.side !== 'after') return null;
      if (msg.line !== undefined && (typeof msg.line !== 'number' || !Number.isInteger(msg.line) || msg.line < 1)) return null;
      return {
        type: 'dismissSignalOccurrence',
        repo: msg.repo,
        guide: msg.guide,
        ruleId: msg.ruleId,
        signalId: msg.signalId,
        path: msg.path,
        ...(msg.side === 'before' || msg.side === 'after' ? { side: msg.side } : {}),
        ...(typeof msg.line === 'number' ? { line: msg.line } : {}),
        ...(typeof msg.event === 'string' && msg.event.length > 0 ? { event: msg.event } : {}),
        ...(typeof msg.beforePath === 'string' && msg.beforePath.length > 0 ? { beforePath: msg.beforePath } : {}),
        ...(typeof msg.afterPath === 'string' && msg.afterPath.length > 0 ? { afterPath: msg.afterPath } : {}),
        ...(typeof msg.reason === 'string' && msg.reason.length > 0 ? { reason: msg.reason } : {}),
      };
    case 'explainUnexplained': {
      if (typeof msg.repo !== 'string' || !msg.repo || typeof msg.path !== 'string' || !msg.path) return null;
      if (msg.side !== undefined && msg.side !== 'before' && msg.side !== 'after') return null;
      let validLines: [number, number] | undefined;
      if (msg.lines !== undefined) {
        if (
          !Array.isArray(msg.lines) ||
          msg.lines.length !== 2 ||
          typeof msg.lines[0] !== 'number' ||
          typeof msg.lines[1] !== 'number' ||
          !Number.isInteger(msg.lines[0]) ||
          !Number.isInteger(msg.lines[1]) ||
          msg.lines[0] < 1 ||
          msg.lines[1] < msg.lines[0]
        ) {
          return null;
        }
        validLines = [msg.lines[0], msg.lines[1]];
      }
      return {
        type: 'explainUnexplained',
        repo: msg.repo,
        path: msg.path,
        ...(msg.side === 'before' || msg.side === 'after' ? { side: msg.side } : {}),
        ...(validLines ? { lines: validLines } : {}),
        ...(typeof msg.event === 'string' && msg.event.length > 0 ? { event: msg.event } : {}),
        ...(typeof msg.beforePath === 'string' && msg.beforePath.length > 0 ? { beforePath: msg.beforePath } : {}),
        ...(typeof msg.afterPath === 'string' && msg.afterPath.length > 0 ? { afterPath: msg.afterPath } : {}),
      };
    }
    case 'openClassificationDiff':
      if (typeof msg.repo !== 'string' || !msg.repo || typeof msg.ref !== 'string' || !msg.ref) return null;
      if (msg.side !== undefined && msg.side !== 'before' && msg.side !== 'after') return null;
      if (msg.line !== undefined && (typeof msg.line !== 'number' || !Number.isInteger(msg.line) || msg.line < 1)) return null;
      return {
        type: 'openClassificationDiff',
        repo: msg.repo,
        ref: msg.ref,
        ...(typeof msg.path === 'string' && msg.path.length > 0 ? { path: msg.path } : {}),
        ...(msg.side === 'before' || msg.side === 'after' ? { side: msg.side } : {}),
        ...(typeof msg.line === 'number' ? { line: msg.line } : {}),
      };
    case 'openSiblingGuide':
      return typeof msg.repo === 'string' && msg.repo.length > 0 && typeof msg.guide === 'string' && msg.guide.length > 0
        ? { type: 'openSiblingGuide', repo: msg.repo, guide: msg.guide }
        : null;
    case 'copyPreviewUrl':
      return typeof msg.url === 'string' && isValidSafePreviewUrl(msg.url)
        ? { type: 'copyPreviewUrl', url: msg.url }
        : null;
    case 'setSessionTrust':
      return typeof msg.trusted === 'boolean'
        ? {
            type: 'setSessionTrust',
            trusted: msg.trusted,
            ...(typeof msg.repoPath === 'string' && msg.repoPath.length > 0 ? { repoPath: msg.repoPath } : {}),
          }
        : null;
    case 'allowRepoFilters':
      return {
        type: 'allowRepoFilters',
        ...(typeof msg.repoPath === 'string' && msg.repoPath.length > 0 ? { repoPath: msg.repoPath } : {}),
      };
    case 'addWorkspaceRepo':
      return typeof msg.path === 'string' && msg.path.length > 0
        ? {
            type: 'addWorkspaceRepo',
            path: msg.path,
            ...(typeof msg.spaceId === 'string' && msg.spaceId.length > 0 ? { spaceId: msg.spaceId } : {}),
            ...(typeof msg.createNewSpace === 'boolean' ? { createNewSpace: msg.createNewSpace } : {}),
            ...(typeof msg.spaceName === 'string' && msg.spaceName.trim().length > 0 ? { spaceName: msg.spaceName.trim().slice(0, 80) } : {}),
          }
        : null;
    case 'removeWorkspaceRepo':
      return typeof msg.path === 'string' && msg.path.length > 0
        ? { type: 'removeWorkspaceRepo', path: msg.path }
        : null;
    case 'selectWorkspaceRepo':
      return typeof msg.path === 'string' && msg.path.length > 0
        ? { type: 'selectWorkspaceRepo', path: msg.path }
        : null;
    case 'selectProjectSpace':
      return typeof msg.spaceId === 'string' && msg.spaceId.length > 0
        ? { type: 'selectProjectSpace', spaceId: msg.spaceId }
        : null;
    case 'createProjectSpace':
      return typeof msg.repoPath === 'string' && msg.repoPath.length > 0
        ? {
            type: 'createProjectSpace',
            repoPath: msg.repoPath,
            ...(typeof msg.name === 'string' && msg.name.trim().length > 0 ? { name: msg.name.trim().slice(0, 80) } : {}),
          }
        : null;
    case 'renameProjectSpace':
      return typeof msg.spaceId === 'string' &&
        msg.spaceId.length > 0 &&
        typeof msg.name === 'string' &&
        msg.name.trim().length > 0
        ? { type: 'renameProjectSpace', spaceId: msg.spaceId, name: msg.name.trim().slice(0, 80) }
        : null;
    case 'deleteProjectSpace':
      return typeof msg.spaceId === 'string' && msg.spaceId.length > 0
        ? { type: 'deleteProjectSpace', spaceId: msg.spaceId }
        : null;
    case 'addRepoToSpace':
      return typeof msg.spaceId === 'string' &&
        msg.spaceId.length > 0 &&
        typeof msg.path === 'string' &&
        msg.path.length > 0
        ? { type: 'addRepoToSpace', spaceId: msg.spaceId, path: msg.path }
        : null;
    case 'setHubStage':
      if (msg.stage !== 'walkthrough' && msg.stage !== 'map' && msg.stage !== 'workbench') return null;
      if (msg.mapTab !== undefined && msg.mapTab !== 'walkthrough' && msg.mapTab !== 'architecture') return null;
      if (msg.introTab !== undefined && msg.introTab !== 'walkthrough' && msg.introTab !== 'architecture') return null;
      return {
        type: 'setHubStage',
        stage: msg.stage,
        ...(msg.mapTab ? { mapTab: msg.mapTab } : {}),
        ...(msg.introTab ? { introTab: msg.introTab } : {}),
      };
    case 'setDeveloperMode':
      return typeof msg.enabled === 'boolean' ? { type: 'setDeveloperMode', enabled: msg.enabled } : null;
    case 'runRepoAction': {
      if (typeof msg.repoPath !== 'string' || !msg.repoPath || typeof msg.actionId !== 'string' || !msg.actionId) {
        return null;
      }
      let cleanParams: Record<string, string> | undefined;
      if (msg.params !== undefined) {
        if (!msg.params || typeof msg.params !== 'object' || Array.isArray(msg.params)) return null;
        cleanParams = {};
        const entries = Object.entries(msg.params as Record<string, unknown>);
        if (entries.length > 16) return null;
        for (const [k, v] of entries) {
          if (k === '__proto__' || k === 'constructor' || k === 'prototype') return null;
          if (!/^[A-Za-z][A-Za-z0-9_]{0,47}$/.test(k) || typeof v !== 'string' || v.length > 512) return null;
          cleanParams[k] = v;
        }
      }
      return {
        type: 'runRepoAction',
        repoPath: msg.repoPath,
        actionId: msg.actionId,
        ...(cleanParams ? { params: cleanParams } : {}),
        ...(typeof msg.autoRestartAfter === 'boolean' ? { autoRestartAfter: msg.autoRestartAfter } : {}),
      };
    }
    case 'stopRepoAction':
      return typeof msg.repoPath === 'string' &&
        msg.repoPath.length > 0 &&
        typeof msg.actionId === 'string' &&
        msg.actionId.length > 0
        ? { type: 'stopRepoAction', repoPath: msg.repoPath, actionId: msg.actionId }
        : null;
    case 'refreshActionArtifacts':
      return typeof msg.repoPath === 'string' && msg.repoPath.length > 0
        ? { type: 'refreshActionArtifacts', repoPath: msg.repoPath }
        : null;
    case 'restartHub':
      if (msg.target !== 'installed' && msg.target !== 'local-build') return null;
      return {
        type: 'restartHub',
        target: msg.target,
        ...(typeof msg.repoPath === 'string' && msg.repoPath.length > 0 ? { repoPath: msg.repoPath } : {}),
        ...(typeof msg.buildFirst === 'boolean' ? { buildFirst: msg.buildFirst } : {}),
      };
    case 'buildIndex':
      return {
        type: 'buildIndex',
        ...(typeof msg.repoPath === 'string' && msg.repoPath.length > 0 ? { repoPath: msg.repoPath } : {}),
      };
    case 'pickParticipantRef':
      return typeof msg.repo === 'string' && typeof msg.commit === 'string' && msg.commit.length > 0
        ? {
            type: 'pickParticipantRef',
            repo: msg.repo,
            ...(typeof msg.guideId === 'string' ? { guideId: msg.guideId } : {}),
            commit: msg.commit,
            ...(typeof msg.refName === 'string' && msg.refName.length > 0 ? { refName: msg.refName } : {}),
          }
        : null;
    case 'copyLocalCommand':
      if (msg.variant !== undefined && msg.variant !== 'command' && msg.variant !== 'diagnostic') {
        return null;
      }
      return typeof msg.command === 'string' || (typeof msg.key === 'string' && msg.key.length > 0)
        ? {
            type: 'copyLocalCommand',
            ...(typeof msg.command === 'string' ? { command: msg.command } : {}),
            ...(typeof msg.scopeKey === 'string' && msg.scopeKey.length > 0 ? { scopeKey: msg.scopeKey } : {}),
            ...(typeof msg.planId === 'string' && msg.planId.length > 0 ? { planId: msg.planId } : {}),
            ...(typeof msg.key === 'string' && msg.key.length > 0 ? { key: msg.key } : {}),
            ...(msg.variant === 'command' || msg.variant === 'diagnostic' ? { variant: msg.variant } : {}),
          }
        : null;
    case 'runLocalAction':
      return typeof msg.planId === 'string' && typeof msg.key === 'string'
        ? {
            type: 'runLocalAction',
            ...(typeof msg.scopeKey === 'string' && msg.scopeKey.length > 0 ? { scopeKey: msg.scopeKey } : {}),
            planId: msg.planId,
            key: msg.key,
          }
        : null;
    case 'runLocalGroup':
      return typeof msg.planId === 'string' && typeof msg.groupId === 'string'
        ? {
            type: 'runLocalGroup',
            ...(typeof msg.scopeKey === 'string' && msg.scopeKey.length > 0 ? { scopeKey: msg.scopeKey } : {}),
            planId: msg.planId,
            groupId: msg.groupId,
          }
        : null;
    case 'runLocalAll':
      return typeof msg.planId === 'string'
        ? {
            type: 'runLocalAll',
            ...(typeof msg.scopeKey === 'string' && msg.scopeKey.length > 0 ? { scopeKey: msg.scopeKey } : {}),
            planId: msg.planId,
          }
        : null;
    case 'runManualDiagnostic':
      return typeof msg.planId === 'string' && typeof msg.key === 'string'
        ? {
            type: 'runManualDiagnostic',
            ...(typeof msg.scopeKey === 'string' && msg.scopeKey.length > 0 ? { scopeKey: msg.scopeKey } : {}),
            planId: msg.planId,
            key: msg.key,
          }
        : null;
    case 'openLinkedPlan':
      return typeof msg.repo === 'string' && typeof msg.guide === 'string' && typeof msg.plan === 'string'
        ? { type: 'openLinkedPlan', repo: msg.repo, guide: msg.guide, plan: msg.plan }
        : null;
    case 'grantExternalRepo':
      return typeof msg.repo === 'string' && typeof msg.dir === 'string'
        ? {
            type: 'grantExternalRepo',
            repo: msg.repo,
            dir: msg.dir,
            ...(typeof msg.scopeKey === 'string' && msg.scopeKey.length > 0 ? { scopeKey: msg.scopeKey } : {}),
            ...(typeof msg.planId === 'string' && msg.planId.length > 0 ? { planId: msg.planId } : {}),
            ...(typeof msg.actionKey === 'string' && msg.actionKey.length > 0 ? { actionKey: msg.actionKey } : {}),
          }
        : null;
    case 'confirmManualReady':
      return typeof msg.key === 'string'
        ? {
            type: 'confirmManualReady',
            ...(typeof msg.scopeKey === 'string' && msg.scopeKey.length > 0 ? { scopeKey: msg.scopeKey } : {}),
            ...(typeof msg.planId === 'string' ? { planId: msg.planId } : {}),
            key: msg.key,
          }
        : null;
    case 'confirmExternalDependency':
      return typeof msg.depKey === 'string' && msg.depKey.length > 0
        ? {
            type: 'confirmExternalDependency',
            ...(typeof msg.scopeKey === 'string' && msg.scopeKey.length > 0 ? { scopeKey: msg.scopeKey } : {}),
            ...(typeof msg.planId === 'string' ? { planId: msg.planId } : {}),
            depKey: msg.depKey,
          }
        : null;
    case 'stopLocalService':
      return typeof msg.key === 'string' && msg.key.length > 0
        ? {
            type: 'stopLocalService',
            ...(typeof msg.scopeKey === 'string' && msg.scopeKey.length > 0 ? { scopeKey: msg.scopeKey } : {}),
            ...(typeof msg.planId === 'string' ? { planId: msg.planId } : {}),
            key: msg.key,
          }
        : null;
    default:
      return null;
  }
}
