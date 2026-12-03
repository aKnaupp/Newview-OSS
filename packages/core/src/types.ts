export type DocumentKind = 'guide' | 'config' | 'clones' | 'template' | 'lock' | 'setup';
export type Severity = 'info' | 'warning' | 'error';
export type PolicySeverity = 'off' | 'warning' | 'error';
export type DiffSide = 'before' | 'after';

export interface Anchor {
  algorithm: 'lines-v1';
  digest: string;
  before?: string[];
  after?: string[];
  atStart?: boolean;
  atEnd?: boolean;
}

export interface SymbolInfo {
  kind: string;
  name: string;
}

export interface TextSide {
  path?: string;
  symbol?: SymbolInfo | null;
  blob: string;
  revision?: string;
  lines: [number, number];
  anchor?: Anchor;
}

export interface FileSide {
  path: string;
  mode: '100644' | '100755' | '120000' | '160000' | '100664';
  object: string;
  revision?: string;
}

export interface TextRef {
  kind?: 'text';
  role?: 'change' | 'context';
  repo?: string;
  guide?: string;
  path?: string;
  symbol?: SymbolInfo | null;
  before: TextSide | null;
  after: TextSide | null;
  tags?: string[];
}

export type FileChangeKind =
  | 'rename'
  | 'mode'
  | 'binary'
  | 'empty'
  | 'symlink'
  | 'submodule'
  | 'typechange'
  | 'content';

export interface FileRef {
  kind: 'file';
  role?: 'change' | 'context';
  repo?: string;
  guide?: string;
  change: FileChangeKind;
  before: FileSide | null;
  after: FileSide | null;
  tags?: string[];
}

export type RefEntry = TextRef | FileRef;

export type RefTarget = string | { repo: string; guide: string; ref: string };
export type StepTarget = string | { repo: string; guide: string; step: string };
export type FlowTarget = string | { repo: string; guide: string; flow: string };

export interface BranchChoice {
  id: string;
  when: string;
  to?: StepTarget;
  outcome?: string;
}

export interface StepBranch {
  at: RefTarget;
  choices: BranchChoice[];
}

export type StepContentItem = { text: string } | { ref: RefTarget };

export interface Step {
  id: string;
  title: string;
  section?: string;
  body?: string;
  refs?: RefTarget[];
  content?: StepContentItem[];
  branch?: StepBranch;
  next?: StepTarget;
  outcome?: string;
  relatedFlows?: FlowTarget[];
  evidence?: string[];
  testNote?: string;
  corrects?: { repo: string; guide: string; step: string };
  tags?: string[];
}

export interface Flow {
  id: string;
  title: string;
  steps?: StepTarget[];
  sequence?: FlowTarget[];
}

export interface Evidence {
  id: string;
  kind: string;
  label: string;
  ref: RefTarget;
  description?: string;
  data?: Record<string, unknown>;
}

export interface Classification {
  kind: 'test' | 'test-setup' | 'comment' | 'test-generated';
  ref: string;
  side?: DiffSide;
  test?: string | string[];
}

export interface ScenarioChoice {
  repo?: string;
  guide?: string;
  step: string;
  choice: string;
}

export interface Scenario {
  id: string;
  title?: string;
  entryStep: StepTarget;
  entryFlow?: FlowTarget;
  entryCondition?: string;
  inputs?: Record<string, string>;
  choices?: ScenarioChoice[];
  expected: string;
  tags?: string[];
  evidence?: string[];
}

export interface Signal {
  id: string;
  rule: string;
  ref: RefTarget;
  status: 'detected' | 'confirmed' | 'dismissed';
  reason?: string;
  fingerprint?: string;
  evidence?: string[];
}

export interface Exclusion {
  ref: string;
  rule: string;
  reason: string;
  fingerprint: string;
}

export interface Question {
  id: string;
  prompt: string;
  step?: string;
  recommendation?: string;
}

export interface Decision {
  id: string;
  title: string;
  reason: string;
  steps?: string[];
  thread?: string;
  supersedes?: { repo: string; guide: string; decision: string };
}

export interface ArchitectureNode {
  id: string;
  label?: string;
  target: { repo: string; guide: string; step: string; ref: string };
}

export interface ArchitectureEdge {
  from: string;
  to: string;
  label: string;
}

export interface LocalPlanSetupChange {
  group: string;
  action: string;
  step: string;
  ref: string;
  repo?: string;
  guide?: string;
}

export interface LocalPlan {
  id: string;
  scenario: string;
  prerequisites?: string[];
  settings?: Record<string, string>;
  setup?: {
    template: { repo: string; path: string };
    select?: Array<string | { group: string; actions: string[] }>;
    changes?: LocalPlanSetupChange[];
  };
  actions?: Array<
    | { repo: string; command: string }
    | { repo: string; service: string }
    | { repo: string; test: string }
    | { repo: string; fixture: string }
    | { instruction: string }
    | { repo: string; guide: string; plan: string }
  >;
  expected?: string;
}

export interface GuideDoc {
  schemaVersion: 1;
  id: string;
  changeId: string;
  repo: string;
  title: string;
  purpose: string;
  template?: { lock: string; blob: string };
  comparison: { base: string; head?: string };
  pullRequest?: { number: number; url?: string };
  coordination?: {
    origin: { repo: string; guide: string };
    participants?: Array<{ repo: string; guide: string }>;
    dependencies?: Array<{
      participant: { repo: string; guide: string };
      dependsOn: { repo: string; guide: string };
      reason: string;
    }>;
    recommendedMergeOrder?: Array<{ repo: string; guide: string }>;
  };
  provenance?: {
    author?: string;
    draftedBy?: { kind: 'human' | 'agent'; name: string };
  };
  tags?: string[];
  entry?: StepTarget | FlowTarget;
  flows?: Flow[];
  steps: Step[];
  refs?: Record<string, RefEntry>;
  scenarios?: Scenario[];
  signals?: Signal[];
  evidence?: Evidence[];
  classifications?: Classification[];
  architecture?: {
    nodes: ArchitectureNode[];
    edges?: ArchitectureEdge[];
  };
  tryLocally?: LocalPlan[];
  questions?: Question[];
  decisions?: Decision[];
  exclusions?: Exclusion[];
  reverts?: Array<{ repo: string; guide: string; reason: string }>;
  extensions?: Record<string, unknown>;
}

export interface SignalClause {
  paths?: string[];
  excludePaths?: string[];
  contains?: string[];
  allowDismissal?: boolean;
}

export type SignalDetector = SignalClause | { anyOf: SignalClause[]; allowDismissal?: boolean };

export interface PolicyRule {
  id: string;
  when?: { signal: string };
  require: {
    section?: string;
    scenarioTag?: string;
    fields?: string[];
    evidenceKind?: string;
  };
  severity: { local: PolicySeverity; ci: PolicySeverity };
  allowRepositoryOverride: boolean;
  allowDismissal?: boolean;
}

export interface ExclusionRule {
  id: string;
  kind: 'regenerated' | 'manual' | 'test' | 'test-setup' | 'comment' | 'test-generated';
  paths: string[];
  excludePaths?: string[];
  reason: string;
}

export interface TemplateDoc {
  schemaVersion: 1;
  id: string;
  version: string;
  suggestedOrder?: string[];
  sections?: Record<string, { title: string }>;
  signals?: Record<string, SignalDetector>;
  rules?: PolicyRule[];
  exclusions?: ExclusionRule[];
  coverage?: {
    severity: { local: PolicySeverity; ci: PolicySeverity };
    allowRepositoryOverride?: boolean;
  };
  allowAuthorClassifications?: boolean;
  allowRepositoryExclusions?: boolean;
  openQuestions?: {
    ci: 'warning' | 'error';
  };
  extensions?: Record<string, unknown>;
}

export interface RepositoryIdentity {
  remote?: string;
  provider?: 'github' | 'gitlab' | 'azure-devops' | 'generic';
  webUrl?: string;
}

export interface GuideNamingConfig {
  mode: 'free' | 'suggest' | 'enforce';
  template?: string;
  pattern?: string;
}

export interface ConfigDoc {
  schemaVersion: 1;
  project: {
    id?: string;
    from?: { remote?: string; repo?: string; revision: string; path: string };
    repositories?: Record<string, RepositoryIdentity>;
    templates?: Record<string, { remote?: string; repo?: string; revision?: string; path?: string; builtin?: 'v1' }>;
    settings?: {
      guideNaming?: GuideNamingConfig;
      signals?: Record<string, SignalDetector>;
      exclusions?: ExclusionRule[];
      overrides?: Record<string, { local?: PolicySeverity; ci?: PolicySeverity }>;
    };
  };
  repository: {
    alias: string;
    mode?: 'code' | 'reviews';
    guidesDir?: string;
    defaultTemplate?: string;
    policyLock?: { lock: string; blob: string };
    guideNaming?: GuideNamingConfig;
    signals?: Record<string, SignalDetector>;
    exclusions?: ExclusionRule[];
    rules?: PolicyRule[];
    overrides?: Record<string, { local?: PolicySeverity; ci?: PolicySeverity }>;
    commands?: Record<string, { run: string; cwd?: string }>;
    services?: Record<string, { startCommand: string; dependsOn?: string[] }>;
    tests?: Record<string, { path?: string; command?: string }>;
    fixtures?: Record<string, { path: string }>;
    setups?: Record<string, { repo: string; path: string; revision?: string }>;
  };
  extensions?: Record<string, unknown>;
}

export interface ClonesDoc {
  schemaVersion: 1;
  clones?: Record<string, string>;
  projects?: Record<string, { clones: Record<string, string> }>;
  extensions?: Record<string, unknown>;
}

export interface LockDoc {
  schemaVersion: 1;
  source: { builtin: 'v1' } | { remote?: string; repo?: string; revision: string; path: string };
  catalogSource?: { remote?: string; repo?: string; revision: string; path: string };
  project: {
    id: string;
    repositories: Record<string, RepositoryIdentity>;
  };
  repository: ConfigDoc['repository'];
  teamTemplate?: TemplateDoc;
  effective: TemplateDoc;
  appliedOverrides?: Array<{
    layer: 'project' | 'repository';
    rule: string;
    severity: { local?: PolicySeverity; ci?: PolicySeverity };
  }>;
  origins: Record<string, 'builtin' | 'team' | 'project' | 'repository'>;
  extensions?: Record<string, unknown>;
}

export type SetupReadiness =
  | { log: string; timeoutSeconds?: number }
  | { command: string; timeoutSeconds?: number }
  | { manual: { expected: string; diagnostic?: string } };

export interface SetupAction {
  id: string;
  command?: string;
  service?: string;
  needs?: Array<{ group: string; action: string }>;
  ready?: SetupReadiness;
}

export interface SetupGroup {
  id: string;
  repo: string;
  environment?: string;
  requires?: Array<{ file: string; variables?: string[] }>;
  actions: SetupAction[];
}

export interface SetupDoc {
  schemaVersion: 1;
  id: string;
  title: string;
  groups: SetupGroup[];
  extensions?: Record<string, unknown>;
}

export interface MergeQueueParticipant {
  repo: string;
  number: number;
  base: string;
  head: string;
  guide: string;
}

export interface MergeQueueManifest {
  participants: MergeQueueParticipant[];
}

export type CliCommandName =
  | 'check'
  | 'init'
  | 'dismiss'
  | 'hub'
  | 'review'
  | 'policy inspect'
  | 'policy verify'
  | 'policy lock'
  | 'index build'
  | 'index query'
  | 'index prune'
  | 'diff'
  | 'select'
  | 'outline'
  | 'step'
  | 'context'
  | 'help'
  | null;

export type PolicyLayerOrigin = 'builtin' | 'team' | 'project' | 'repository';

export interface SemanticFinding {
  code: string;
  message: string;
  pointer?: string;
}

export interface Diagnostic {
  code: string;
  severity: Severity;
  message: string;
  repo?: string;
  path?: string;
  line?: number;
  column?: number;
  endLine?: number;
  guideLine?: number;
  guideColumn?: number;
  side?: DiffSide;
  guide?: string;
  step?: string;
  rule?: string;
}

export interface CoverageSummary {
  eligible: number;
  linked: number;
  fileEvents: number;
  linkedFileEvents: number;
  excluded: Array<{ reason: string; lines: number; rule?: string }>;
}

export interface ScopeSummary {
  kind: 'commits' | 'staged' | 'worktree' | 'integrated';
  base: string;
  head?: string;
  mergeBase?: string;
  policyRef?: string;
}

export interface OwnerCheckSummary {
  repo: string;
  guide?: string;
  state: 'verified' | 'partial' | 'unavailable';
  scope?: ScopeSummary;
  coverage?: CoverageSummary;
}

export interface UnexplainedSpan {
  repo: string;
  path: string;
  side?: DiffSide;
  lines?: [number, number];
  step?: string;
  /** Present when this entry represents a pending whole-file event (R118). */
  event?: string;
  beforePath?: string;
  afterPath?: string;
  beforeMode?: string;
  afterMode?: string;
  beforeObject?: string;
  afterObject?: string;
  isBinary?: boolean;
  isNonUtf8?: boolean;
}

export interface SignalOccurrenceSummary {
  path: string;
  side?: DiffSide;
  line?: number;
  event?: string;
  beforePath?: string;
  afterPath?: string;
  dismissed: boolean;
  dismissalId?: string;
}

export interface DismissalEvaluationSummary {
  id: string;
  rule: string;
  ref: RefTarget;
  reason?: string;
  status: 'valid' | 'stale' | 'forbidden' | 'unresolved' | 'orphan';
  guideLine?: number;
}

export interface SignalDismissalSummary extends DismissalEvaluationSummary {
  repo: string;
  guide: string;
}

export interface SignalEvaluationSummary {
  repo: string;
  guide: string;
  ruleId: string;
  signalId?: string;
  ruleOrigin: PolicyLayerOrigin;
  severity: PolicySeverity;
  allowDismissal: boolean;
  status: 'satisfied' | 'unsatisfied' | 'dismissed' | 'inactive' | 'off';
  require: PolicyRule['require'];
  occurrences: SignalOccurrenceSummary[];
  totalOccurrences: number;
  undismissedCount: number;
  evidence: Array<{ id: string; kind: string; label: string; ref: RefTarget }>;
}

export interface ManualExclusionSummary {
  repo: string;
  guide: string;
  ref: string;
  rule: string;
  ruleOrigin?: PolicyLayerOrigin;
  reason: string;
  status: 'valid' | 'stale' | 'unknown-rule' | 'path-mismatch' | 'unresolved';
  linesRemoved: number;
  guideLine?: number;
}

export interface ClassificationSummary {
  repo: string;
  guide: string;
  ref: string;
  kind: Classification['kind'];
  side?: DiffSide;
  test?: string[];
  status: 'verified' | 'stale' | 'unresolved' | 'disallowed';
  ranges: Array<{ path: string; side: DiffSide; lines?: [number, number] }>;
  linkedStepIds: string[];
  linesExcluded: number;
  guideLine?: number;
}

export interface CheckData {
  owners: OwnerCheckSummary[];
  unexplained: UnexplainedSpan[];
  signals?: SignalEvaluationSummary[];
  signalDismissals?: SignalDismissalSummary[];
  manualExclusions?: ManualExclusionSummary[];
  classifications?: ClassificationSummary[];
}

export interface CliResult<T = Record<string, unknown>> {
  apiVersion: 1;
  command: CliCommandName;
  status: 'ok' | 'partial' | 'failed' | 'input-error' | 'internal-error';
  exitCode: 0 | 1 | 2 | 3;
  diagnostics: Diagnostic[];
  data?: T;
}
