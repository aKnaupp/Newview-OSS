import { existsSync, lstatSync } from 'node:fs';
import { basename } from 'node:path';
import {
  computeDismissalFingerprint,
  parseAndScanV1,
  patchYamlDocument,
  type GuideDoc,
  type RefEntry,
} from '@newview/core';
import {
  canonicalizeFsPath,
  detectAssumeUnchangedEdits,
  getUncommittedDirtyPaths,
  isSignalRuleDismissible,
  LocalTestRunner,
  preflightSwitchCheckouts,
  resolveCommit,
  resolveGuideRefForFingerprint,
  resolveMergeBase,
  resolveTargetBranchInfo,
  resolveTargetPolicyForCheck,
  restoreCheckoutsFromJournal,
  switchCheckoutsForReview,
} from '@newview/git';
import {
  appendSelectionToGuideYaml,
  appendSignalDismissalToGuideYaml,
  buildVerifiedFileEventRef,
  buildVerifiedTextRef,
  projectWalkthroughFromBundle,
  resolveConfinedPath,
  type AnalyzedGuideSnapshot,
  type HostToWebviewMessage,
  type HubModalViewModel,
  type WalkthroughViewModel,
  type WebviewIntent,
} from '@newview/engine';
import type { RepoWatcherManager } from './watchers.js';
import {
  inspectNewviewLocalBuildRepo,
  inspectWorkbenchActionRisk,
  loadRepoWorkbenchConfig,
  resolveSafeRelativeSubdir,
  validateAndHashArtifactParam,
} from './workbenchConfig.js';
import {
  sha256Hex,
  writeFileAtomicallyAsync,
  type HubControllerOptions,
  type HubIntentResponse,
  type OpenedGuideTarget,
  type WorkspaceRepoEntry,
} from './controllerTypes.js';

export interface ControllerActionContext {
  readonly baseBranch: string;
  readonly recoveryJournalPath: string;
  readonly canSelfRestart: boolean;
  readonly watcherManager: RepoWatcherManager;
  readonly runner: LocalTestRunner;
  readonly repos: WorkspaceRepoEntry[];
  readonly activeRepoPath: string | null;
  readonly activeGuide: OpenedGuideTarget | null;
  readonly hydratedAnalysis: AnalyzedGuideSnapshot | null;
  readonly lastProjection: ReturnType<typeof projectWalkthroughFromBundle> | null;
  readonly lastWalkthroughVm: WalkthroughViewModel | null;
  readonly isDisposed: () => boolean;
  readonly isDeveloperLocalRestartEnabled: () => boolean;
  readonly checkInstalledBundleChanged?: () => { changed: boolean; reason?: string };
  readonly markInstalledUpdateAvailable?: (reason: string) => void;
  readonly requestHubRestart?: HubControllerOptions['requestHubRestart'];
  createConfirmation: (params: {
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
  }) => HubIntentResponse;
  assertActiveGuideDiskContinuity: (expectedMtimeMs?: number, expectedSha256?: string) => {
    absPath: string;
    currentSource: string;
  };
  refreshWorkspaceAndActiveGuide: (opts?: { silentLoading?: boolean }) => Promise<void>;
  openGuideTarget: (
    guidePathOrVirtual: string,
    workspaceRoot?: string,
    opts?: { preserveMode?: boolean; silentLoading?: boolean; restoreSavedView?: boolean; initialStepId?: string },
  ) => Promise<void>;
  broadcast: (msg: HostToWebviewMessage) => void;
  broadcastActiveWorkbench: () => void;
  broadcastSessionUpdate: () => void;
}

export function prepareSwitchReviewBranchesAction(ctx: ControllerActionContext): HubIntentResponse {
  if (!ctx.lastProjection || !ctx.activeGuide) {
    return { ok: false, error: 'No active walkthrough.' };
  }
  const repo = ctx.repos.find(r => r.path === ctx.activeGuide!.repoPath);
  if (!repo?.isTrusted) {
    return { ok: false, error: 'Enable session trust before switching Git checkouts.' };
  }
  const targets = ctx.lastProjection.resolvedCheckouts;
  if (targets.length === 0) {
    return { ok: false, error: 'No review checkouts available to switch.' };
  }
  const issues = preflightSwitchCheckouts(targets, {}, ctx.recoveryJournalPath);
  const assumeWarnings = targets.flatMap(t => detectAssumeUnchangedEdits(t.cwd));
  const summaryLines = targets.map(t => `${t.alias}: ${t.cwd} → ${t.targetRef}`);
  return ctx.createConfirmation({
    kind: 'switchReviewBranches',
    repo: repo.alias,
    canonicalActionDigest: sha256Hex(`switch:${summaryLines.join('|')}`),
    bindAnalysisGen: true,
    title: 'Switch local Git checkouts to reviewed revisions?',
    message:
      'This will switch the checked-out revision(s) in your local repository(s) and record a recovery journal so you can restore afterward.',
    detail:
      summaryLines.join('\n') +
      (issues.length > 0 ? `\n\nPreflight notes:\n${issues.map(i => `- ${i.message}`).join('\n')}` : ''),
    warning:
      'Save or close any unsaved files in your IDE before switching Git checkouts!' +
      (assumeWarnings.length > 0 ? ` (${assumeWarnings.length} assume-unchanged file(s) detected.)` : ''),
    confirmLabel: 'Switch checkouts',
    danger: issues.length > 0,
    execute: async () => {
      return await ctx.watcherManager.withSelfWriteSuppression(async () => {
        const res = switchCheckoutsForReview(targets, { journalPath: ctx.recoveryJournalPath });
        if (!res.ok) {
          throw new Error(res.issues.map(i => i.message).join('; ') || 'Checkout switch failed.');
        }
        await ctx.refreshWorkspaceAndActiveGuide();
        return { ok: true, toast: { level: 'info', message: 'Switched checkouts to reviewed revision(s).' } };
      });
    },
  });
}

export function prepareRestorePreviousEnvironmentAction(ctx: ControllerActionContext): HubIntentResponse {
  const recovery = ctx.lastWalkthroughVm?.pendingRecovery;
  if (!recovery) {
    return { ok: false, error: 'No pending checkout recovery journal found.' };
  }
  const detail = recovery.entries
    .map(e => `${e.alias}: restore ${e.originalBranch ?? e.originalHead.slice(0, 12)}${e.hasStash ? ' (+ stash)' : ''}`)
    .join('\n');
  return ctx.createConfirmation({
    kind: 'restorePreviousEnvironment',
    repo: recovery.entries[0]?.alias ?? 'workspace',
    canonicalActionDigest: sha256Hex(`restore:${recovery.operationId}`),
    title: 'Restore previous Git branches and stashes?',
    message: 'Stops managed local services and restores every repository recorded in the checkout recovery journal.',
    detail,
    warning: 'Save or close any unsaved files in your IDE before restoring Git checkouts!',
    confirmLabel: 'Restore environment',
    execute: async () => {
      return await ctx.watcherManager.withSelfWriteSuppression(async () => {
        await ctx.runner.stopControlledServices();
        const res = restoreCheckoutsFromJournal({
          journalPath: ctx.recoveryJournalPath,
          expectedOperationId: recovery.operationId,
        });
        if (!res.ok) {
          throw new Error(res.issues.map(i => i.message).join('; ') || 'Restore failed.');
        }
        await ctx.refreshWorkspaceAndActiveGuide();
        return { ok: true, toast: { level: 'info', message: 'Restored previous Git environment.' } };
      });
    },
  });
}

export function prepareLocalRunnerConfirmationAction(
  ctx: ControllerActionContext,
  intent: Extract<WebviewIntent, { type: 'runLocalAction' | 'runLocalGroup' | 'runLocalAll' | 'runManualDiagnostic' }>,
): HubIntentResponse {
  if (!ctx.lastProjection || !ctx.activeGuide) {
    return { ok: false, error: 'No active walkthrough.' };
  }
  const repo = ctx.repos.find(r => r.path === ctx.activeGuide!.repoPath);
  if (!repo?.isTrusted) {
    return { ok: false, error: 'Enable session trust for this repository before running local commands.' };
  }
  const planVm = ctx.lastWalkthroughVm?.localPlans.find(
    p => p.planId === intent.planId && (!intent.scopeKey || p.scopeKey === intent.scopeKey),
  );
  if (!planVm) {
    return { ok: false, error: `Local plan "${intent.planId}" not found.` };
  }

  const previewSteps =
    intent.type === 'runLocalAction' || intent.type === 'runManualDiagnostic'
      ? planVm.steps.filter(s => s.key === intent.key)
      : intent.type === 'runLocalGroup'
        ? planVm.steps.filter(s => s.groupId === intent.groupId)
        : planVm.steps;
  const cmdLines = previewSteps.map(s => {
    const cmd = intent.type === 'runManualDiagnostic' ? s.manualDiagnosticCommand : s.resolvedCommand;
    return `[${s.repo}${s.cwd ? `/${s.cwd}` : ''}] ${cmd ?? '(unavailable)'}`;
  });
  const anyChangedInPr = previewSteps.some(
    s => s.definitionChangedInPr || s.configUnreviewedHead || s.templateUnreviewedHead,
  );

  return ctx.createConfirmation({
    kind: intent.type,
    repo: repo.alias,
    canonicalActionDigest: sha256Hex(`${intent.type}:${planVm.scopeKey}:${planVm.planId}:${cmdLines.join('\n')}`),
    bindAnalysisGen: true,
    title: `Run local ${intent.type === 'runManualDiagnostic' ? 'diagnostic' : 'command(s)'}?`,
    message: `Execute approved catalog command(s) for plan "${planVm.scenario}".`,
    detail: cmdLines.join('\n'),
    warning: anyChangedInPr
      ? 'Warning: one or more command definitions changed in this PR or fell back to unreviewed HEAD. Inspect the command text above carefully.'
      : undefined,
    confirmLabel: 'Run command(s)',
    danger: anyChangedInPr,
    execute: async () => {
      const freshPlans = ctx.lastProjection!.revalidateLocalPlansFresh();
      const freshEntry =
        freshPlans.find(p => p.plan.planId === intent.planId && p.scopeKey === planVm.scopeKey) ??
        freshPlans.find(p => p.plan.planId === intent.planId);
      const freshPlan = freshEntry?.plan;
      if (!freshPlan) {
        throw new Error(`Local plan "${intent.planId}" is no longer available after fresh revalidation.`);
      }
      const expectedGeneration = ctx.runner.getSessionGeneration();
      if (intent.type === 'runManualDiagnostic') {
        const targetStep = freshPlan.steps.find(s => s.key === intent.key);
        const diagCmd = targetStep?.manualDiagnosticCommand;
        const diagRepoCwd = targetStep
          ? (ctx.lastProjection!.getResolvedGuideCwd(targetStep.repo) ?? ctx.activeGuide?.repoPath)
          : undefined;
        if (!targetStep || !diagCmd || !diagRepoCwd) {
          throw new Error('Diagnostic command is unavailable.');
        }
        await ctx.runner.runDiagnosticCommand(diagCmd, diagRepoCwd, {
          isTrusted: true,
          scopeKey: planVm.scopeKey,
          actionKey: targetStep.key,
          expectedGeneration,
        });
        return { ok: true };
      }
      const targetKeys =
        intent.type === 'runLocalAction'
          ? [intent.key]
          : intent.type === 'runLocalGroup'
            ? freshPlan.steps.filter(s => s.groupId === intent.groupId).map(s => s.key)
            : freshPlan.steps.map(s => s.key);
      const runRes = await ctx.runner.runSteps(freshPlan, targetKeys, {
        isTrusted: true,
        scopeKey: planVm.scopeKey,
        expectedGeneration,
      });
      if (!runRes.ok && runRes.grantRequired) {
        return {
          ok: false,
          error: `External checkout "${runRes.grantRequired.alias}" requires an explicit session grant before running commands.`,
        };
      }
      return { ok: runRes.ok };
    },
  });
}

export function prepareExplainUnexplainedAction(
  ctx: ControllerActionContext,
  intent: Extract<WebviewIntent, { type: 'explainUnexplained' }>,
): HubIntentResponse {
  if (!ctx.activeGuide || !ctx.lastProjection || !ctx.hydratedAnalysis) {
    return { ok: false, error: 'No active walkthrough.' };
  }
  if (intent.event === 'non-utf8') {
    return {
      ok: false,
      error: 'Non-UTF-8 file paths cannot be anchored in v1 guides; rename the path to valid UTF-8 first.',
    };
  }
  const repo = ctx.repos.find(r => r.path === ctx.activeGuide!.repoPath);
  if (!repo?.isTrusted || ctx.activeGuide.isBare) {
    return { ok: false, error: 'Enable session trust on a worktree repository to edit this walkthrough.' };
  }
  if (intent.repo !== ctx.hydratedAnalysis.openedGuide.repo) {
    return {
      ok: false,
      error: `This change belongs to sibling repository "${intent.repo}". Open that repository's guide to explain it.`,
    };
  }

  const expectedMtime = ctx.activeGuide.diskMtimeMs;
  const expectedSha = ctx.activeGuide.diskSha256;
  const guideRelPath = ctx.activeGuide.guideRelPath;
  const isFileEvent = Boolean(intent.event && !intent.lines);
  const desc = isFileEvent
    ? `file event "${intent.event}" on ${intent.path}`
    : `${intent.path} (${intent.side ?? 'after'} L${intent.lines?.[0] ?? 1}–${intent.lines?.[1] ?? 1})`;

  return ctx.createConfirmation({
    kind: 'explainUnexplained',
    repo: intent.repo,
    canonicalActionDigest: sha256Hex(
      `explain:${intent.repo}:${intent.path}:${intent.event ?? ''}:${JSON.stringify(intent.lines ?? [])}`,
    ),
    bindAnalysisGen: true,
    title: `Explain ${isFileEvent ? 'file change' : 'lines'} in walkthrough?`,
    message: `Append a verified reference and new step to ${guideRelPath} for ${desc}.`,
    inputSpec: {
      label: 'Explanation / Step description',
      placeholder: 'Explain why this change is needed…',
      defaultValue: isFileEvent
        ? `Explain ${intent.event} change on ${intent.path}.`
        : `Explain changes in ${intent.path}.`,
      required: true,
      multiline: true,
    },
    confirmLabel: 'Save to walkthrough',
    execute: async explanationInput => {
      const explanation = (explanationInput ?? '').trim();
      if (!explanation) throw new Error('Explanation text is required.');
      const { absPath, currentSource } = ctx.assertActiveGuideDiskContinuity(expectedMtime, expectedSha);
      const ag = ctx.lastProjection!.getAnalysisForRepo(intent.repo);
      if (!ag) throw new Error(`Analysis for repository "${intent.repo}" is unavailable.`);

      let refValue: Record<string, unknown>;
      if (isFileEvent && intent.event) {
        const entry = ag.diffFiles.find(
          f =>
            (f.after?.path ?? f.before?.path) === intent.path ||
            f.after?.path === intent.path ||
            f.before?.path === intent.path,
        );
        if (!entry) throw new Error(`File "${intent.path}" not found in current diff.`);
        refValue = buildVerifiedFileEventRef(entry, intent.event) as unknown as Record<string, unknown>;
      } else {
        const [firstLine, lastLine] = intent.lines ?? [1, 1];
        const built = buildVerifiedTextRef({
          cwd: ag.cwd,
          repoAlias: intent.repo,
          baseRef: ctx.hydratedAnalysis!.authoredBase,
          headRef: ag.isDraft ? undefined : ag.comparisonHead,
          useWorktree: ag.isDraft,
          allowCleanFilter: repo.isTrusted,
          allowExternalFilters: repo.isTrusted && repo.filterTrusted,
          selectionSide: intent.side ?? 'after',
          path: intent.path,
          firstLine,
          lastLine,
          symbol: null,
        });
        refValue = built;
      }

      const slug = `${basename(intent.path).replace(/[^A-Za-z0-9]+/g, '-').toLowerCase()}-${Date.now().toString(36).slice(-4)}`;
      const refId = `ref-${slug}`.replace(/^-+/, 'r');
      const stepId = `step-${slug}`.replace(/^-+/, 's');
      const updated = appendSelectionToGuideYaml(currentSource, {
        refId,
        refValue,
        stepId,
        createNewStep: true,
        newStepTitle: isFileEvent ? `Handle ${intent.event}: ${basename(intent.path)}` : `Update ${basename(intent.path)}`,
        newStepBody: explanation,
      });
      await ctx.watcherManager.withSelfWriteSuppression(async () => {
        await writeFileAtomicallyAsync(absPath, updated);
        await ctx.openGuideTarget(absPath, repo.path, { preserveMode: true });
      });
      return { ok: true, toast: { level: 'info', message: `Saved step "${stepId}" to ${guideRelPath}.` } };
    },
  });
}

export function prepareDismissSignalOccurrenceAction(
  ctx: ControllerActionContext,
  intent: Extract<WebviewIntent, { type: 'dismissSignalOccurrence' }>,
): HubIntentResponse {
  if (!ctx.activeGuide || !ctx.lastProjection || !ctx.hydratedAnalysis) {
    return { ok: false, error: 'No active walkthrough.' };
  }
  const repo = ctx.repos.find(r => r.path === ctx.activeGuide!.repoPath);
  if (!repo?.isTrusted || ctx.activeGuide.isBare) {
    return { ok: false, error: 'Enable session trust on a worktree repository to dismiss signals.' };
  }
  if (intent.repo !== ctx.hydratedAnalysis.openedGuide.repo || intent.guide !== ctx.hydratedAnalysis.openedGuide.id) {
    return {
      ok: false,
      error: `This signal belongs to sibling guide "${intent.repo}/${intent.guide}". Open that guide to dismiss it.`,
    };
  }

  const expectedMtime = ctx.activeGuide.diskMtimeMs;
  const expectedSha = ctx.activeGuide.diskSha256;

  return ctx.createConfirmation({
    kind: 'dismissSignalOccurrence',
    repo: intent.repo,
    canonicalActionDigest: sha256Hex(
      `dismiss:${intent.repo}:${intent.guide}:${intent.signalId}:${intent.path}:${intent.line ?? 0}`,
    ),
    bindAnalysisGen: true,
    title: `Mark signal "${intent.signalId}" as does not apply?`,
    message: `Record a fingerprinted dismissal in ${ctx.activeGuide.guideRelPath} for ${intent.path}${intent.line ? `:${intent.line}` : ''}.`,
    inputSpec: {
      label: 'Dismissal reason',
      placeholder: 'Why does this policy signal not apply here?',
      defaultValue: intent.reason ?? '',
      required: true,
      multiline: true,
    },
    confirmLabel: 'Save dismissal',
    execute: async reasonInput => {
      const reason = (reasonInput ?? '').trim();
      if (!reason) throw new Error('Dismissal reason is required.');
      const { absPath, currentSource } = ctx.assertActiveGuideDiskContinuity(expectedMtime, expectedSha);
      const ag = ctx.hydratedAnalysis!.analyzedByGuide.get(`${intent.repo}\0${intent.guide}`);
      if (!ag) throw new Error(`Analysis for guide "${intent.repo}/${intent.guide}" is unavailable.`);

      const policyRes = resolveTargetPolicyForCheck({
        cwd: ag.cwd,
        baseRef: ag.baseCommit ?? ag.mergeBase ?? ctx.baseBranch,
        repoAlias: intent.repo,
      });
      const policyRule = (policyRes.policy?.effective.rules ?? []).find(
        r => r.id === intent.ruleId || r.when?.signal === intent.signalId,
      );
      if (policyRule && policyRes.policy && !isSignalRuleDismissible(policyRule, policyRes.teamRuleIds, policyRes.policy)) {
        throw new Error(`Signal rule "${policyRule.id}" does not allow dismissals.`);
      }

      const entry = ag.diffFiles.find(
        f =>
          (f.after?.path ?? f.before?.path) === intent.path ||
          f.after?.path === intent.path ||
          f.before?.path === intent.path,
      );
      if (!entry) throw new Error(`File "${intent.path}" not found in current diff.`);

      let refId: string;
      let refValue: Record<string, unknown> | undefined;

      const existingMatch = Object.entries(ag.guide.refs ?? {}).find(([, r]) => {
        if (r.kind === 'file') {
          return (r.after?.path ?? r.before?.path) === intent.path;
        }
        const rPath = r.after?.path ?? r.before?.path ?? r.path;
        if (rPath !== intent.path) return false;
        if (!intent.line) return true;
        const lines = intent.side === 'before' ? r.before?.lines : (r.after?.lines ?? r.before?.lines);
        return Boolean(lines && intent.line >= lines[0] && intent.line <= lines[1]);
      });

      if (existingMatch) {
        refId = existingMatch[0];
      } else {
        const slug = `sig-${intent.signalId}-${basename(intent.path)}`
          .toLowerCase()
          .replace(/[^a-z0-9._-]+/g, '-')
          .slice(0, 48);
        refId = `${slug}-${Date.now().toString(36).slice(-4)}`;
        if (intent.event || !intent.line) {
          const eventKind = intent.event && intent.event !== 'non-utf8' ? intent.event : 'content';
          const fref = buildVerifiedFileEventRef(entry, eventKind);
          refValue = fref as unknown as Record<string, unknown>;
        } else {
          refValue = buildVerifiedTextRef({
            cwd: ag.cwd,
            repoAlias: intent.repo,
            baseRef: ctx.hydratedAnalysis!.authoredBase,
            headRef: ag.isDraft ? undefined : ag.headCommit,
            useWorktree: ag.isDraft,
            allowCleanFilter: repo.isTrusted,
            allowExternalFilters: repo.isTrusted && repo.filterTrusted,
            selectionSide: intent.side ?? 'after',
            path: intent.path,
            firstLine: intent.line,
            lastLine: intent.line,
            symbol: null,
          });
        }
      }

      const guideForFingerprint: GuideDoc = refValue
        ? {
            ...ag.guide,
            refs: {
              ...(ag.guide.refs ?? {}),
              [refId]: refValue as unknown as RefEntry,
            },
          }
        : ag.guide;
      const fp = resolveGuideRefForFingerprint({
        cwd: ag.cwd,
        repoAlias: intent.repo,
        guide: guideForFingerprint,
        refId,
        baseRef: ag.baseCommit ?? ag.mergeBase ?? ctx.hydratedAnalysis!.authoredBase,
        headRef: ag.isDraft ? undefined : ag.headCommit,
        draft: ag.isDraft ? 'worktree' : undefined,
        allowCleanFilter: repo.isTrusted,
        allowExternalFilters: repo.isTrusted && repo.filterTrusted,
      });
      if (!fp.ok || !fp.projected) {
        throw new Error(
          fp.diagnostics[0]?.message ?? `Could not compute deterministic fingerprint for ref "${refId}".`,
        );
      }
      const fingerprint = computeDismissalFingerprint(intent.signalId, reason, fp.projected);

      const { yaml: updated, id } = appendSignalDismissalToGuideYaml(currentSource, {
        rule: intent.signalId,
        ref: refId,
        ...(refValue ? { refValue } : {}),
        reason,
        fingerprint,
      });
      await ctx.watcherManager.withSelfWriteSuppression(async () => {
        await writeFileAtomicallyAsync(absPath, updated);
        await ctx.openGuideTarget(absPath, repo.path, { preserveMode: true });
      });
      return { ok: true, toast: { level: 'info', message: `Saved signal dismissal "${id}".` } };
    },
  });
}

export function prepareRefreshComparisonAction(ctx: ControllerActionContext): HubIntentResponse {
  if (!ctx.activeGuide || !ctx.hydratedAnalysis) {
    return { ok: false, error: 'No active walkthrough.' };
  }
  const repo = ctx.repos.find(r => r.path === ctx.activeGuide!.repoPath);
  if (!repo?.isTrusted || ctx.activeGuide.isBare) {
    return { ok: false, error: 'Enable session trust on a worktree repository to refresh comparison metadata.' };
  }
  const headCommit = resolveCommit(repo.path, 'HEAD');
  const targetInfo = resolveTargetBranchInfo(repo.path, ctx.baseBranch);
  const baseRef = targetInfo?.ref ?? ctx.baseBranch;
  const baseCommit = resolveCommit(repo.path, baseRef);
  const mergeBase =
    baseCommit && headCommit ? (resolveMergeBase(repo.path, baseCommit, headCommit).unique ?? baseCommit) : baseCommit;
  if (!headCommit || !mergeBase) {
    return { ok: false, error: 'Could not resolve current Git base/HEAD commits.' };
  }

  const expectedMtime = ctx.activeGuide.diskMtimeMs;
  const expectedSha = ctx.activeGuide.diskSha256;
  const guideRelPath = ctx.activeGuide.guideRelPath;

  return ctx.createConfirmation({
    kind: 'refreshComparison',
    repo: repo.alias,
    canonicalActionDigest: sha256Hex(`refreshComparison:${mergeBase}:${headCommit}`),
    bindAnalysisGen: true,
    title: 'Update walkthrough comparison commits?',
    message: `Update comparison.base and comparison.head in ${guideRelPath} to current Git revisions.`,
    detail: `base: ${mergeBase}\nhead: ${headCommit}`,
    confirmLabel: 'Update comparison',
    execute: async () => {
      const { absPath, currentSource } = ctx.assertActiveGuideDiskContinuity(expectedMtime, expectedSha);
      const pre = parseAndScanV1<GuideDoc>('guide', currentSource, { file: guideRelPath });
      if (pre.secrets.length > 0) {
        throw new Error(`Guide contains potential secret (${pre.secrets[0].rule}); resolve before editing.`);
      }
      const updated = patchYamlDocument(currentSource, doc => {
        doc.setIn(['comparison', 'base'], mergeBase);
        doc.setIn(['comparison', 'head'], headCommit);
      });
      await ctx.watcherManager.withSelfWriteSuppression(async () => {
        await writeFileAtomicallyAsync(absPath, updated);
        await ctx.openGuideTarget(absPath, repo.path, { preserveMode: true });
      });
      return { ok: true, toast: { level: 'info', message: 'Updated walkthrough comparison commits.' } };
    },
  });
}

export function prepareRepoWorkbenchAction(
  ctx: ControllerActionContext,
  intent: Extract<WebviewIntent, { type: 'runRepoAction' }>,
): HubIntentResponse {
  const canon = canonicalizeFsPath(intent.repoPath);
  const repo = ctx.repos.find(r => r.path === canon || r.path === intent.repoPath);
  if (!repo) return { ok: false, error: 'Repository not found.' };
  if (repo.isBare) return { ok: false, error: 'Local workbench actions are unavailable for bare repositories.' };
  if (!repo.isTrusted) {
    return { ok: false, error: 'Enable trust for this repository before running local workbench actions.' };
  }

  const loaded = loadRepoWorkbenchConfig(repo.path, repo.isBare);
  const action = loaded.actions.find(a => a.id === intent.actionId);
  if (!action) {
    return { ok: false, error: `Workbench action "${intent.actionId}" not found in "${repo.label}".` };
  }

  const resolvedCwd = action.cwd
    ? (() => {
        const safe = resolveSafeRelativeSubdir(repo.path, action.cwd, { allowMissing: false });
        return safe.ok ? safe.absDir : null;
      })()
    : repo.path;
  if (!resolvedCwd) {
    return { ok: false, error: `Action working directory "${action.cwd}" is invalid or missing.` };
  }

  const submittedParams = intent.params ?? {};
  const extraEnv: Record<string, string> = {};
  const paramSummaryLines: string[] = [];
  const expectedArtifacts: Array<{ param: (typeof action.params)[number]; name: string; sha256: string }> = [];

  for (const p of action.params) {
    const rawVal = submittedParams[p.id];
    if (rawVal === undefined || rawVal === '') {
      if (p.required) {
        return { ok: false, error: `Select a value for "${p.label}" before running "${action.label}".` };
      }
      continue;
    }
    if (p.kind === 'artifact-file') {
      const checked = validateAndHashArtifactParam(repo.path, p, rawVal);
      if (!checked.ok) {
        return { ok: false, error: checked.error };
      }
      extraEnv[p.envKey] = rawVal.trim();
      extraEnv[`${p.envKey}_PATH`] = checked.absPath;
      extraEnv[`${p.envKey}_SHA256`] = checked.sha256;
      expectedArtifacts.push({ param: p, name: rawVal, sha256: checked.sha256 });
      paramSummaryLines.push(`${p.label}: ${rawVal} (${checked.sha256.slice(0, 19)}…)`);
    } else if (p.kind === 'enum') {
      if (!p.options?.includes(rawVal)) {
        return { ok: false, error: `Invalid option "${rawVal}" for "${p.label}".` };
      }
      extraEnv[p.envKey] = rawVal;
      paramSummaryLines.push(`${p.label}: ${rawVal}`);
    }
  }

  const risk = inspectWorkbenchActionRisk(repo.path, action, {
    baseBranch: ctx.baseBranch,
    isTrusted: repo.isTrusted,
    sourcePath: loaded.sourcePath,
  });
  const willAutoRestart = Boolean(intent.autoRestartAfter && action.allowAutoRestart && ctx.canSelfRestart);

  const detailLines = [
    `[${repo.label}${action.cwd ? `/${action.cwd}` : ''}] ${action.run}`,
    ...paramSummaryLines,
    ...(risk.modifiedPaths.length > 0 ? [`Modified paths: ${risk.modifiedPaths.join(', ')}`] : []),
    ...(willAutoRestart ? ['After exit 0: Hub will restart automatically on the same port and reload open tabs.'] : []),
  ];

  return ctx.createConfirmation({
    kind: 'runRepoAction',
    repo: repo.alias,
    canonicalActionDigest: sha256Hex(
      `workbench:${repo.path}:${action.id}:${loaded.definitionDigest}:${risk.referencedDigest}:${JSON.stringify(extraEnv)}:${willAutoRestart}`,
    ),
    title: `Run "${action.label}"?`,
    message: action.description ?? `Execute repository workbench action "${action.id}" in "${repo.label}".`,
    detail: detailLines.join('\n'),
    warning: risk.modifiedOnBranch
      ? 'Warning: this workbench definition or one of its referenced scripts is modified on the current branch or uncommitted. Inspect the command and paths above carefully.'
      : undefined,
    confirmLabel: willAutoRestart ? 'Run & restart Hub' : 'Run action',
    danger: risk.modifiedOnBranch,
    execute: async () => {
      if (!repo.isTrusted) {
        throw new Error('Repository trust was revoked before execution.');
      }
      const freshLoaded = loadRepoWorkbenchConfig(repo.path, repo.isBare);
      const freshAction = freshLoaded.actions.find(a => a.id === action.id);
      if (!freshAction || freshLoaded.definitionDigest !== loaded.definitionDigest) {
        throw new Error('Workbench configuration changed after confirmation; please review and retry.');
      }
      const freshRisk = inspectWorkbenchActionRisk(repo.path, freshAction, {
        baseBranch: ctx.baseBranch,
        isTrusted: repo.isTrusted,
        sourcePath: freshLoaded.sourcePath,
      });
      if (freshRisk.referencedDigest !== risk.referencedDigest) {
        throw new Error('Referenced script or manifest changed after confirmation (SHA-256 mismatch); please retry.');
      }
      for (const art of expectedArtifacts) {
        const recheck = validateAndHashArtifactParam(repo.path, art.param, art.name);
        if (!recheck.ok || recheck.sha256 !== art.sha256) {
          throw new Error(`Artifact "${art.name}" changed on disk after confirmation (SHA-256 mismatch).`);
        }
      }
      const freshCwd = freshAction.cwd
        ? (() => {
            const s = resolveSafeRelativeSubdir(repo.path, freshAction.cwd, { allowMissing: false });
            return s.ok ? s.absDir : null;
          })()
        : repo.path;
      if (!freshCwd) {
        throw new Error('Action working directory is no longer valid.');
      }

      const scopeKey = `workbench\0${repo.path}`;
      void ctx.runner
        .runStandaloneCommand({
          scopeKey,
          key: freshAction.id,
          command: freshAction.run,
          cwd: freshCwd,
          isTrusted: true,
          extraEnv,
          maxLogLines: 200,
        })
        .then(async res => {
          if (ctx.isDisposed()) return;
          ctx.broadcastActiveWorkbench();
          if (!res.ok) {
            if (!res.stopped) {
              ctx.broadcast({
                type: 'hubToast',
                level: 'error',
                message: `"${freshAction.label}" failed (exit ${res.exitCode ?? 'unknown'}). Check the output log in Local workbench.`,
              });
            }
            return;
          }

          if (freshAction.refreshArtifactsAfter) {
            ctx.broadcastActiveWorkbench();
          }

          const updateStatus = ctx.checkInstalledBundleChanged?.() ?? { changed: false };
          const installChanged = updateStatus.changed || freshAction.allowAutoRestart;
          if (installChanged) {
            if (!updateStatus.changed && freshAction.allowAutoRestart) {
              ctx.markInstalledUpdateAvailable?.('Global @newview/cli package was installed from Local workbench.');
            }
            ctx.broadcastSessionUpdate();
            ctx.broadcastActiveWorkbench();
            if (willAutoRestart && ctx.requestHubRestart) {
              const restartRes = await ctx.requestHubRestart({ target: 'installed' });
              if (!restartRes.ok) {
                ctx.broadcast({
                  type: 'hubToast',
                  level: 'error',
                  message: `Install succeeded, but automatic restart failed: ${restartRes.error}`,
                });
              }
              return;
            }
            ctx.broadcast({
              type: 'hubUpdateAvailable',
              reason: 'installed-changed',
              message: 'Installed Newview CLI updated — restart & reload Hub to use the new version.',
            });
          }

          ctx.broadcast({
            type: 'hubToast',
            level: 'info',
            message: `"${freshAction.label}" succeeded.`,
          });
        })
        .catch(err => {
          if (ctx.isDisposed()) return;
          ctx.broadcastActiveWorkbench();
          ctx.broadcast({
            type: 'hubToast',
            level: 'error',
            message: `"${freshAction.label}" failed: ${err instanceof Error ? err.message : String(err)}`,
          });
        });

      return {
        ok: true,
        toast: { level: 'info', message: `Started "${freshAction.label}"…` },
      };
    },
  });
}

export function prepareHubRestartAction(
  ctx: ControllerActionContext,
  intent: Extract<WebviewIntent, { type: 'restartHub' }>,
): HubIntentResponse {
  if (!ctx.canSelfRestart || !ctx.requestHubRestart) {
    return { ok: false, error: 'Hub self-restart is unavailable in this runtime mode.' };
  }
  const activeProcs = ctx.runner.getActiveProcessCount();
  const procWarning =
    activeProcs > 0
      ? `${activeProcs} running local process(es)/service(s) will be stopped during restart. `
      : '';

  if (intent.target === 'installed') {
    return ctx.createConfirmation({
      kind: 'restartHub',
      repo: 'hub',
      canonicalActionDigest: sha256Hex(`restart-hub:installed:${Date.now()}`),
      title: 'Restart Newview Hub with installed CLI?',
      message:
        'Restarts the Hub daemon on the exact same port using the globally installed @newview/cli package and reloads open browser tabs without losing your current space, guide, or step.',
      detail:
        'Target: globally installed @newview/cli\nForeground sessions transition cleanly into a detached background daemon.',
      warning: procWarning || undefined,
      confirmLabel: 'Restart & reload',
      execute: async () => {
        const res = await ctx.requestHubRestart!({ target: 'installed' });
        if (!res.ok) {
          throw new Error(res.error);
        }
        return { ok: true, restarting: true };
      },
    });
  }

  if (!ctx.isDeveloperLocalRestartEnabled()) {
    return {
      ok: false,
      error: 'Enable Developer Mode in Local workbench before restarting Hub from a local repository build.',
    };
  }
  const targetPath = intent.repoPath ? canonicalizeFsPath(intent.repoPath) : ctx.activeRepoPath;
  const repo = ctx.repos.find(r => r.path === targetPath);
  if (!repo || repo.isBare || !repo.isTrusted) {
    return { ok: false, error: 'Trust the local Newview repository checkout before restarting from its local build.' };
  }

  const localInspect = inspectNewviewLocalBuildRepo(repo.path);
  if (!localInspect.isNewviewMonorepo) {
    return {
      ok: false,
      error: localInspect.reason ?? 'Active repository is not a valid @newview/cli monorepo checkout.',
    };
  }

  if (intent.buildFirst) {
    const buildScript = resolveConfinedPath(repo.path, 'scripts/pack-local-cli.mjs');
    if (!buildScript || !existsSync(buildScript) || lstatSync(buildScript).isSymbolicLink()) {
      return {
        ok: false,
        error: 'Missing non-symlink scripts/pack-local-cli.mjs in this checkout.',
      };
    }
    const scopeKey = `workbench\0${repo.path}`;
    return ctx.createConfirmation({
      kind: 'buildLocalHub',
      repo: repo.alias,
      canonicalActionDigest: sha256Hex(`build-local-hub:${repo.path}`),
      title: 'Step 1/2: Build local Newview CLI before restart?',
      message:
        'Compiles all workspace packages in this repository first. If the build fails, your current Hub stays untouched; if it succeeds, a second confirmation will show the post-build SHA-256 hashes before restarting.',
      detail: `[${repo.label}] node scripts/pack-local-cli.mjs --build-only`,
      confirmLabel: 'Build workspace',
      danger: true,
      execute: async () => {
        void ctx.runner
          .runStandaloneCommand({
            scopeKey,
            key: '__local_build__',
            command: 'node scripts/pack-local-cli.mjs --build-only',
            cwd: repo.path,
            isTrusted: true,
            maxLogLines: 200,
          })
          .then(res => {
            if (ctx.isDisposed()) return;
            ctx.broadcastActiveWorkbench();
            if (!res.ok) {
              if (!res.stopped) {
                ctx.broadcast({
                  type: 'hubToast',
                  level: 'error',
                  message: `Local build failed (exit ${res.exitCode ?? 'unknown'}). Hub was NOT restarted.`,
                });
              }
              return;
            }
            const step2 = prepareHubRestartAction(ctx, {
              type: 'restartHub',
              target: 'local-build',
              repoPath: repo.path,
              buildFirst: false,
            });
            if (!step2.ok) {
              ctx.broadcast({
                type: 'hubToast',
                level: 'error',
                message: step2.error ?? 'Post-build verification failed.',
              });
            }
          });
        return { ok: true, toast: { level: 'info', message: 'Building local Newview CLI…' } };
      },
    });
  }

  if (!localInspect.hasBuiltDist || !localInspect.cliEntryPath || !localInspect.bundleDigest) {
    return {
      ok: false,
      error: localInspect.reason ?? 'Local packages/cli/dist build is missing; run Build first.',
    };
  }

  const onNonBase = Boolean(localInspect.branch && localInspect.branch !== ctx.baseBranch);
  const dirtyInfo = getUncommittedDirtyPaths(repo.path);
  const hasDirty = !dirtyInfo.ok || dirtyInfo.paths.size > 0;
  const pinnedDigest = localInspect.bundleDigest;
  const pinnedEntry = localInspect.cliEntryPath;

  return ctx.createConfirmation({
    kind: 'restartHubLocalBuild',
    repo: repo.alias,
    canonicalActionDigest: sha256Hex(`restart-hub:local-build:${pinnedEntry}:${pinnedDigest}`),
    title: 'Step 2/2: Replace Hub process with local repo build?',
    message:
      'Replaces the running Newview Hub daemon across ALL Project Spaces with the built CLI from this checkout on the same port and reloads open browser tabs.',
    detail: [
      `Binary: node ${pinnedEntry}`,
      `Branch: ${localInspect.branch ?? 'detached'}${localInspect.shortSha ? ` @ ${localInspect.shortSha}` : ''}`,
      `dist/cli.js:   ${localInspect.cliJsSha256}`,
      `dist/index.js: ${localInspect.indexJsSha256}`,
      `Bundle digest: ${pinnedDigest}`,
    ].join('\n'),
    warning:
      `${procWarning}DANGER: This executes local repository code as the Hub process itself (access to all open Project Spaces).` +
      `${onNonBase ? ` Active branch "${localInspect.branch}" differs from "${ctx.baseBranch}".` : ''}` +
      `${hasDirty ? ' Working tree has uncommitted changes.' : ''}`,
    confirmLabel: 'Replace Hub & reload',
    danger: true,
    execute: async () => {
      const res = await ctx.requestHubRestart!({
        target: 'local-build',
        localCliEntryPath: pinnedEntry,
        expectedBundleDigest: pinnedDigest,
      });
      if (!res.ok) {
        throw new Error(res.error);
      }
      return { ok: true, restarting: true };
    },
  });
}
