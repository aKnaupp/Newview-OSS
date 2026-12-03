import React, { useEffect, useRef, useState } from 'react';
import type {
  ContextPreviewModel,
  RepoWorkbenchViewModel,
  WalkthroughViewModel,
} from '@newview/engine/protocol';
import { DiffCard } from './DiffCard.js';
import { WalkthroughMap } from './WalkthroughMap.js';
import { ArchitectureMap } from './ArchitectureMap.js';
import { TestLocallyPanel } from './TestLocallyPanel.js';
import { SignalsPanel } from './SignalsPanel.js';
import { ChangedFilesView } from './ChangedFilesView.js';
import { useHostTransport } from '../transport.js';
import { useUiPreferences } from '../preferences.js';
import { MarkdownProse } from '../markdown.js';
import { SpinnerIcon } from '../icons.js';

export interface WalkthroughViewMeta {
  documentUri: string;
  mode: WalkthroughViewModel['mode'];
  stepId?: string;
  loading: boolean;
  hasOpenModal: boolean;
  hasActiveGuide: boolean;
  hasSteps: boolean;
  updatedQueueCount: number;
  activeStepSummary?: {
    id: string;
    repo: string;
    guide: string;
    viewed: boolean;
    fingerprint: string;
    hasBranch: boolean;
    nextStep?: {
      step: string;
      flowId?: string;
      occurrenceIndex?: number;
      repo: string;
      guide: string;
      label: string;
    };
    prevStep?: {
      step: string;
      flowId?: string;
      occurrenceIndex?: number;
      repo: string;
      guide: string;
      label: string;
    };
  };
}

export interface PendingScrollRestore {
  documentUri: string;
  mode: WalkthroughViewModel['mode'];
  stepId?: string;
  scrollTop: number;
}

function ContextChooserModal({ preview }: { preview: ContextPreviewModel }) {
  const transport = useHostTransport();
  const [selected, setSelected] = useState<'yaml' | 'toon'>(
    preview.fewest === 'toon' ? 'toon' : 'yaml',
  );
  const modalRef = useRef<HTMLDivElement | null>(null);
  const primaryBtnRef = useRef<HTMLButtonElement | null>(null);
  const text = selected === 'toon' ? preview.toon : preview.yaml;

  useEffect(() => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    primaryBtnRef.current?.focus();

    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        if (ev.defaultPrevented) return;
        ev.preventDefault();
        transport.sendIntent({ type: 'cancelCopyContext' });
        return;
      }
      if (ev.key === 'Tab' && modalRef.current) {
        const focusables = modalRef.current.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        );
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (ev.shiftKey && document.activeElement === first) {
          ev.preventDefault();
          last.focus();
        } else if (!ev.shiftKey && document.activeElement === last) {
          ev.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      previousFocus?.focus();
    };
  }, [transport]);

  return (
    <div
      className="nv-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`Copy context for step ${preview.stepTitle ?? preview.stepId}`}
    >
      <div className="nv-modal" ref={modalRef}>
        <div className="nv-modal-head">
          <div>
            <strong>Copy context for a question</strong>
            <div style={{ fontSize: 12, color: 'var(--nv-muted)' }}>
              Step: {preview.stepTitle ?? preview.stepId}
              {preview.repo ? ` (${preview.repo})` : ''}
            </div>
          </div>
          <span style={{ fontSize: 12, color: 'var(--nv-muted)' }}>
            Tokenizer: {preview.tokenizer} ·{' '}
            {preview.fewest === 'tie' ? 'Tie' : `Fewest tokens: ${preview.fewest.toUpperCase()}`}
          </span>
        </div>
        <div className="nv-modal-body">
          <div className="nv-actions">
            <button
              className={`nv-btn ${selected === 'yaml' ? '' : 'nv-btn-secondary'}`}
              onClick={() => setSelected('yaml')}
            >
              YAML · {preview.counts.yaml} tokens {preview.fewest === 'yaml' ? '(fewest)' : ''}
            </button>
            <button
              className={`nv-btn ${selected === 'toon' ? '' : 'nv-btn-secondary'}`}
              onClick={() => setSelected('toon')}
            >
              TOON · {preview.counts.toon} tokens {preview.fewest === 'toon' ? '(fewest)' : ''}
            </button>
          </div>
          <pre className="nv-code-preview">{text}</pre>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button
              className="nv-btn nv-btn-secondary"
              onClick={() => transport.sendIntent({ type: 'cancelCopyContext' })}
            >
              Cancel
            </button>
            <button
              ref={primaryBtnRef}
              className="nv-btn"
              onClick={() =>
                transport.sendIntent({
                  type: 'confirmCopyContext',
                  stepId: preview.stepId,
                  repo: preview.repo,
                  guide: preview.guide,
                  format: selected,
                  documentVersion: preview.documentVersion,
                  payloadId: preview.payloadId,
                })
              }
            >
              Copy {selected.toUpperCase()}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export function WalkthroughApp({
  onAddRepository,
  onOpenWorkbench,
  initialIntroTab,
  onIntroTabChange,
  onViewMetaChange,
  consumeInitialScrollRestore,
}: {
  onAddRepository?: () => void;
  onOpenWorkbench?: () => void;
  initialIntroTab?: 'walkthrough' | 'architecture';
  onIntroTabChange?: (tab: 'walkthrough' | 'architecture') => void;
  onViewMetaChange?: (meta: WalkthroughViewMeta | null) => void;
  consumeInitialScrollRestore?: (meta: {
    documentUri: string;
    mode: WalkthroughViewModel['mode'];
    stepId?: string;
  }) => number | null;
} = {}) {
  const transport = useHostTransport();
  const { prefs } = useUiPreferences();
  const [model, setModel] = useState<WalkthroughViewModel | null>(null);
  const [workbench, setWorkbench] = useState<RepoWorkbenchViewModel | null>(null);
  const [emptyState, setEmptyState] = useState<{ title: string; message: string; hasRepos: boolean } | null>(null);
  const [testsOpen, setTestsOpen] = useState(false);
  const [unexplainedOpen, setUnexplainedOpen] = useState(false);
  const [regenOpen, setRegenOpen] = useState(false);
  const [signalsOpen, setSignalsOpen] = useState(false);
  const [dismissalsOpen, setDismissalsOpen] = useState(false);
  const [classificationsOpen, setClassificationsOpen] = useState(false);
  const [stepCoverageExpanded, setStepCoverageExpanded] = useState(false);
  const [stepReposExpanded, setStepReposExpanded] = useState(false);
  const [collapsedBlocks, setCollapsedBlocks] = useState<Record<string, boolean>>({});
  const [introTab, setIntroTab] = useState<'walkthrough' | 'architecture'>(
    initialIntroTab === 'architecture' ? 'architecture' : 'walkthrough',
  );
  const [busyMessage, setBusyMessage] = useState<string | null>(null);
  const [loadingGuide, setLoadingGuide] = useState<{ title: string; repo?: string } | null>(null);
  const stepHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const shellRef = useRef<HTMLElement | null>(null);
  const consumeScrollRef = useRef(consumeInitialScrollRestore);
  consumeScrollRef.current = consumeInitialScrollRestore;

  useEffect(() => {
    if (initialIntroTab === 'architecture' || initialIntroTab === 'walkthrough') {
      setIntroTab(initialIntroTab);
    }
  }, [initialIntroTab]);

  const selectIntroTab = (next: 'walkthrough' | 'architecture') => {
    setIntroTab(next);
    onIntroTabChange?.(next);
    if (transport.platform === 'web') {
      transport.sendIntent({ type: 'setHubStage', stage: 'walkthrough', introTab: next });
    }
  };

  useEffect(() => {
    const unsubscribe = transport.subscribe(msg => {
      if (msg.type === 'walkthroughLoading') {
        setEmptyState(null);
        setLoadingGuide({ title: msg.guideTitle, repo: msg.repo });
        setBusyMessage(null);
      } else if (msg.type === 'walkthroughEmpty') {
        setLoadingGuide(null);
        setModel(null);
        setBusyMessage(null);
        setEmptyState({ title: msg.title, message: msg.message, hasRepos: msg.hasRepos });
      } else if (msg.type === 'walkthroughState' || msg.type === 'walkthroughEnrichment') {
        setEmptyState(null);
        setLoadingGuide(null);
        setModel(msg.model);
        setBusyMessage(null);
      } else if (msg.type === 'repoWorkbenchState') {
        setWorkbench(msg.model);
      } else if (msg.type === 'runnerState') {
        setWorkbench(prevWb => {
          if (!prevWb) return prevWb;
          const wbScope = msg.statesByScope[prevWb.scopeKey];
          if (!wbScope) return prevWb;
          return {
            ...prevWb,
            actions: prevWb.actions.map(act => {
              const rs = wbScope[act.id];
              return rs
                ? { ...act, runStatus: rs.status, runReason: rs.reason, outputTail: rs.outputTail }
                : act;
            }),
          };
        });
        setModel(prev => {
          if (!prev) return prev;
          return {
            ...prev,
            runningServicesCount: msg.runningServicesCount,
            localPlans: prev.localPlans.map(plan => {
              const scopeStates = msg.statesByScope[plan.scopeKey] ?? {};
              return {
                ...plan,
                steps: plan.steps.map(st => {
                  const rs = scopeStates[st.key];
                  return rs
                    ? { ...st, runStatus: rs.status, runReason: rs.reason, outputTail: rs.outputTail }
                    : { ...st, runStatus: 'idle', runReason: undefined, outputTail: [] };
                }),
              };
            }),
          };
        });
      }
    });
    transport.sendIntent({ type: 'ready' });
    return unsubscribe;
  }, [transport]);

  useEffect(() => {
    if (!onViewMetaChange) return;
    if (!model) {
      onViewMetaChange(null);
      return;
    }
    const step = model.activeStep;
    onViewMetaChange({
      documentUri: model.documentUri,
      mode: model.mode,
      stepId: step?.id,
      loading: Boolean(loadingGuide),
      hasOpenModal: Boolean(model.contextPreview),
      hasActiveGuide: true,
      hasSteps: model.walkthroughMap.nodes.length > 0,
      updatedQueueCount: model.updatedQueueCount,
      ...(step
        ? {
            activeStepSummary: {
              id: step.id,
              repo: step.repo,
              guide: step.guide,
              viewed: step.viewed,
              fingerprint: step.fingerprint,
              hasBranch: Boolean(step.branch && step.branch.choices.some(ch => Boolean(ch.to))),
              ...(step.nextStep ? { nextStep: step.nextStep } : {}),
              ...(step.prevStep ? { prevStep: step.prevStep } : {}),
            },
          }
        : {}),
    });
  }, [model, loadingGuide, onViewMetaChange]);

  // Collapse tests/blocks, scroll cleanly, and move focus to the step heading ONLY on actual step/mode transitions
  // (never resetting scroll or open drawers when Phase 2 enrichment arrives for the same step,
  // and preserving restored .nv-hub-stage scroll position after a seamless Hub self-restart!)
  useEffect(() => {
    setTestsOpen(false);
    setCollapsedBlocks({});
    setStepCoverageExpanded(false);
    setStepReposExpanded(false);
    if (!model) return;
    const scrollParent = shellRef.current?.closest('.nv-hub-stage') as HTMLElement | null;
    const restoreTop =
      consumeScrollRef.current?.({
        documentUri: model.documentUri,
        mode: model.mode,
        stepId: model.activeStep?.id,
      }) ?? null;

    if (restoreTop !== null && restoreTop > 0 && scrollParent) {
      let cancelled = false;
      let rafId = 0;
      const targetTop = restoreTop;
      const deadline = Date.now() + 1400;
      const abort = () => {
        cancelled = true;
        if (rafId) window.cancelAnimationFrame(rafId);
      };
      const events: Array<keyof WindowEventMap> = ['wheel', 'pointerdown', 'touchstart', 'keydown'];
      for (const ev of events) {
        window.addEventListener(ev, abort, { passive: true, once: true });
      }
      const applyScroll = () => {
        if (cancelled) return;
        const maxScroll = Math.max(0, scrollParent.scrollHeight - scrollParent.clientHeight);
        scrollParent.scrollTop = Math.min(targetTop, maxScroll);
        if (maxScroll >= targetTop || Date.now() >= deadline) {
          for (const ev of events) window.removeEventListener(ev, abort);
          return;
        }
        rafId = window.requestAnimationFrame(applyScroll);
      };
      rafId = window.requestAnimationFrame(applyScroll);
      return () => {
        cancelled = true;
        if (rafId) window.cancelAnimationFrame(rafId);
        for (const ev of events) window.removeEventListener(ev, abort);
      };
    }

    if (model.focusedBlockId) {
      const el = document.getElementById(`nv-block-${model.focusedBlockId}`);
      if (el) {
        el.scrollIntoView({ block: 'center', behavior: 'instant' as ScrollBehavior });
        return;
      }
    }
    if (scrollParent) {
      scrollParent.scrollTop = 0;
    } else {
      window.scrollTo({ top: 0, left: 0, behavior: 'instant' as ScrollBehavior });
      document.documentElement.scrollTop = 0;
      document.body.scrollTop = 0;
    }
    if (model.mode === 'step' && model.activeStep && !model.contextPreview) {
      stepHeadingRef.current?.focus();
    }
  }, [
    model?.documentUri,
    model?.mode,
    model?.activeStep?.repo,
    model?.activeStep?.guide,
    model?.activeStep?.id,
    model?.activeStep?.occurrenceIndex,
    model?.focusedBlockId,
  ]);

  useEffect(() => {
    if (!loadingGuide) return;
    const scrollParent = shellRef.current?.closest('.nv-hub-stage') as HTMLElement | null;
    if (scrollParent) {
      scrollParent.scrollTop = 0;
    } else {
      window.scrollTo({ top: 0, left: 0, behavior: 'instant' as ScrollBehavior });
    }
  }, [loadingGuide]);

  const shellClassName = prefs.wideMode ? 'nv-shell nv-shell-wide' : 'nv-shell';

  if (!loadingGuide && !model && emptyState) {
    return (
      <main className={shellClassName} ref={shellRef}>
        <section className="nv-empty-card" aria-label={emptyState.title}>
          <h2 style={{ margin: 0, fontSize: 19 }}>{emptyState.title}</h2>
          <p style={{ margin: 0, color: 'var(--nv-muted)', lineHeight: 1.6 }}>
            {emptyState.message}
          </p>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 4 }}>
            {emptyState.hasRepos && onOpenWorkbench && (
              <button type="button" className="nv-btn" onClick={onOpenWorkbench}>
                Open Local workbench
              </button>
            )}
            {onAddRepository && (
              <button
                type="button"
                className={emptyState.hasRepos && onOpenWorkbench ? 'nv-btn nv-btn-secondary' : 'nv-btn'}
                onClick={onAddRepository}
              >
                + Add repository
              </button>
            )}
          </div>
        </section>
      </main>
    );
  }

  if (loadingGuide || !model) {
    return (
      <main className={shellClassName} ref={shellRef}>
        <div className="nv-loading-strip" role="status" aria-live="polite">
          <div className="nv-loading-bar" />
        </div>
        <div className="nv-loader-card" role="status" aria-live="polite">
          <SpinnerIcon size={18} />
          <div>
            <strong>
              {loadingGuide
                ? `Loading ${loadingGuide.title}…`
                : 'Loading Newview walkthrough…'}
            </strong>
            <div style={{ color: 'var(--nv-muted)', fontSize: 12 }}>
              {loadingGuide?.repo ? `${loadingGuide.repo} · ` : ''}
              Verifying Git anchors, coverage, and flow graph
            </div>
          </div>
        </div>
      </main>
    );
  }

  const colorByRepo = new Map(model.repoLegend.map(r => [r.alias, r.color]));
  const cov = model.coverage;
  const isCoveragePending = model.coverageStatus === 'pending' || (model.loadPhase === 'initial' && !cov);
  const pct = cov && cov.eligible > 0 ? Math.round((cov.linked / cov.eligible) * 100) : 100;
  const hasStaleComparison = model.diagnostics.some(
    d => d.code === 'comparison.stale' || d.code === 'comparison.mismatch',
  );

  const stepPrLink =
    model.mode === 'step' && model.activeStep
      ? model.activeStep.prUrl
        ? {
            url: model.activeStep.prUrl,
            label: model.activeStep.prNumber ? `PR #${model.activeStep.prNumber}` : `Open ${model.activeStep.repo} PR`,
            stepScope: true,
          }
        : model.activeStep.repo === model.repo && model.prUrl
          ? {
              url: model.prUrl,
              label: model.prNumber ? `PR #${model.prNumber}` : 'Open PR',
              stepScope: false,
            }
          : null
      : model.prUrl
        ? {
            url: model.prUrl,
            label: model.prNumber ? `PR #${model.prNumber}` : 'Open PR',
            stepScope: false,
          }
        : null;

  const firstNavigableBranchChoice = model.activeStep?.branch?.choices.find(ch => Boolean(ch.to));
  const seenBlockIds = new Set<string>();
  const signals = model.signals ?? [];
  const signalDismissals = model.signalDismissals ?? [];
  const manualExclusions = model.manualExclusions ?? [];
  const classifications = model.classifications ?? [];
  const changedFiles = model.changedFiles ?? [];
  const nonGuideChangedCount = changedFiles.filter(f => !f.isGuideFile).length;
  const totalDoesNotApply = signalDismissals.length + manualExclusions.length;
  const unexplainedFileEvents = (cov?.unexplained ?? []).filter(u => Boolean(u.event));
  const unexplainedCodeLines = (cov?.unexplained ?? []).filter(u => !u.event);
  const guideByRepo = new Map<string, string>();
  if (model.guideId) guideByRepo.set(model.repo, model.guideId);
  for (const p of model.participants) {
    if (p.state === 'resolved' && p.guideId) guideByRepo.set(p.repo, p.guideId);
  }

  const renderForkReturnBanner = () => {
    const fr = model.activeForkReturn;
    if (!fr) return null;
    return (
      <div className="nv-fork-return-bar" role="region" aria-label="Fork branch return navigation">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="nv-btn nv-btn-secondary"
            onClick={() => {
              setBusyMessage(`Returning to fork "${fr.label}"…`);
              transport.sendIntent({ type: 'returnToFork' });
            }}
          >
            ⑂ Back to fork: {fr.label} ({fr.visitedCount}/{fr.totalNavigableChoices})
          </button>
          {fr.unvisitedChoices.length > 0 && (
            <span style={{ fontSize: 12, color: 'var(--nv-muted)' }}>Unvisited branches:</span>
          )}
          {fr.unvisitedChoices.map(ch => (
            <button
              key={ch.id}
              type="button"
              className="nv-chip"
              onClick={() => {
                setBusyMessage(`Switching branch to "${ch.to.label}"…`);
                transport.sendIntent({ type: 'switchForkBranch', choiceId: ch.id });
              }}
              title={`Switch to branch "${ch.when}" → ${ch.to.label}`}
            >
              {ch.to.label} →
            </button>
          ))}
        </div>
      </div>
    );
  };

  const isStepCompact = model.mode === 'step' && Boolean(model.activeStep);
  const hasCoordinatedRepos =
    model.participants.length > 0 ||
    model.coordinationDependencies.length > 0 ||
    model.recommendedMergeOrder.length > 0 ||
    model.unresolvedTargets.length > 0;
  const unresolvedReposCount =
    model.participants.filter(p => p.state !== 'resolved').length + model.unresolvedTargets.length;
  const unsatisfiedSignalsCount = signals.filter(s => s.status === 'unsatisfied').length;
  const hasCoverageAlert = Boolean(
    cov && (cov.unexplained.length > 0 || cov.partial || pct < 100 || unsatisfiedSignalsCount > 0),
  );
  const handleCopyPreviewUrl = (url: string) => transport.sendIntent({ type: 'copyPreviewUrl', url });

  // Precompute step parts + unique domIds for Step File TOC (>= 4 code blocks)
  const stepPartEntries =
    model.mode === 'step' && model.activeStep
      ? model.activeStep.parts.map((part, idx) => {
          if (part.kind !== 'block' || !part.block) {
            return { part, idx, domId: undefined as string | undefined, isFirstOcc: false };
          }
          const isFirstOcc = !seenBlockIds.has(part.block.id);
          seenBlockIds.add(part.block.id);
          const domId = isFirstOcc ? `nv-block-${part.block.id}` : `nv-occ-${idx}@${part.block.id}`;
          return { part, idx, domId, isFirstOcc };
        })
      : [];
  const stepBlockEntries = stepPartEntries.filter(e => e.part.kind === 'block' && Boolean(e.part.block) && Boolean(e.domId));
  const allStepBlocksCollapsed =
    stepBlockEntries.length > 0 && stepBlockEntries.every(e => Boolean(collapsedBlocks[e.domId!]));

  const toggleAllStepBlocks = () => {
    if (allStepBlocksCollapsed) {
      setCollapsedBlocks({});
    } else {
      const next: Record<string, boolean> = {};
      for (const e of stepBlockEntries) next[e.domId!] = true;
      setCollapsedBlocks(next);
    }
  };

  const renderTopbarActions = () => (
    <div className="nv-actions">
      {model.returnTarget && (
        <button
          type="button"
          className="nv-btn nv-btn-secondary"
          onClick={() => {
            setBusyMessage(`Returning to ${model.returnTarget!.label}…`);
            transport.sendIntent({ type: 'returnBack' });
          }}
        >
          ← Return to {model.returnTarget.label}
        </button>
      )}
      {model.canSwitchCheckout && model.isTrusted && !model.pendingRecovery && (
        <button
          type="button"
          className="nv-btn-ghost"
          onClick={() => transport.sendIntent({ type: 'switchReviewBranches' })}
        >
          Switch checkout
        </button>
      )}
      <button
        type="button"
        className={`nv-btn-ghost ${model.mode === 'changed-files' ? 'nv-pill-ok' : ''}`}
        onClick={() => transport.sendIntent({ type: 'showChangedFiles' })}
      >
        Changed files{nonGuideChangedCount > 0 ? ` (${nonGuideChangedCount})` : ''}
      </button>
      <button
        type="button"
        className={`nv-btn-ghost ${model.mode === 'test-locally' ? 'nv-pill-ok' : ''}`}
        onClick={() => transport.sendIntent({ type: 'showTestLocally' })}
      >
        Test locally
        {model.localPlans.length + (workbench?.actions.length ?? 0) > 0
          ? ` (${model.localPlans.length + (workbench?.actions.length ?? 0)})`
          : ''}
      </button>
      <button
        type="button"
        className="nv-btn-ghost"
        onClick={() => transport.sendIntent({ type: 'openMap', tab: 'walkthrough' })}
      >
        Open map
      </button>
      <button
        type="button"
        className="nv-btn-ghost"
        onClick={() => transport.sendIntent({ type: 'openYamlSource' })}
      >
        YAML
      </button>
      {stepPrLink &&
        (transport.platform === 'web' && /^https?:\/\/[^\s]+$/.test(stepPrLink.url) ? (
          <a
            className="nv-btn-ghost nv-link-btn"
            href={stepPrLink.url}
            target="_blank"
            rel="noopener noreferrer"
          >
            {stepPrLink.label}
          </a>
        ) : (
          <button
            type="button"
            className="nv-btn-ghost"
            onClick={() =>
              transport.sendIntent({
                type: 'openPrUrl',
                url: stepPrLink.url,
                stepScope: stepPrLink.stepScope,
              })
            }
          >
            {stepPrLink.label}
          </button>
        ))}
    </div>
  );

  return (
    <main className={shellClassName} ref={shellRef}>
      {busyMessage && (
        <div className="nv-loading-strip" role="status" aria-live="polite">
          <div className="nv-loading-bar" />
          <div className="nv-loading-pill">
            <SpinnerIcon size={13} />
            <span>{busyMessage}</span>
          </div>
        </div>
      )}

      {model.contextPreview && <ContextChooserModal preview={model.contextPreview} />}

      {isStepCompact ? (
        <header className="nv-topbar-compact" aria-label="Walkthrough step context bar">
          <div className="nv-topbar-compact-left">
            <button
              type="button"
              className="nv-btn-ghost"
              onClick={() => transport.sendIntent({ type: 'showIntro' })}
              title="Back to introduction and full coverage"
            >
              ← Intro
            </button>
            <span className="nv-pill">{model.repo}</span>
            <span className="nv-topbar-compact-title" title={`${model.guideTitle}${model.guidePurpose ? `\n${model.guidePurpose}` : ''}`}>
              {model.guideTitle}
            </span>
            <span className="nv-topbar-compact-scope">{model.scopeLabel}</span>
            {!model.isTrusted && <span className="nv-pill nv-pill-warn">Restricted Mode</span>}
            {model.isHistoricalReadOnly && <span className="nv-pill">Historical</span>}
            {model.enteredViaParticipant && (
              <span className="nv-pill">
                Via {model.enteredViaParticipant.repo}/{model.enteredViaParticipant.guide}
              </span>
            )}
            {model.updatedQueueCount > 0 && (
              <span className="nv-pill nv-pill-warn">{model.updatedQueueCount} updated</span>
            )}
            {isCoveragePending && !cov && (
              <span className="nv-pill" role="status" aria-live="polite">
                <SpinnerIcon size={11} />
                Coverage…
              </span>
            )}
            {cov && (
              <button
                type="button"
                className={`nv-pill nv-pill-link ${hasCoverageAlert ? 'nv-pill-warn' : 'nv-pill-ok'}`}
                aria-expanded={stepCoverageExpanded}
                title="Toggle coverage, signals, classifications & unexplained details"
                onClick={() => setStepCoverageExpanded(prev => !prev)}
              >
                Coverage {pct}%{cov.unexplained.length > 0 ? ` · ${cov.unexplained.length} unexp.` : ''}
              </button>
            )}
            {signals.length > 0 && (
              <button
                type="button"
                className={`nv-pill nv-pill-link ${unsatisfiedSignalsCount > 0 ? 'nv-pill-warn' : ''}`}
                onClick={() => {
                  setStepCoverageExpanded(true);
                  setSignalsOpen(true);
                }}
                title="Inspect signals"
              >
                Signals ({signals.length})
              </button>
            )}
            {cov && cov.unexplained.length > 0 && (
              <button
                type="button"
                className="nv-pill nv-pill-warn nv-pill-link"
                onClick={() => {
                  setStepCoverageExpanded(true);
                  setUnexplainedOpen(true);
                }}
                title="Inspect unexplained items"
              >
                Unexplained ({cov.unexplained.length})
              </button>
            )}
            {hasCoordinatedRepos && (
              <button
                type="button"
                className={`nv-pill nv-pill-link ${unresolvedReposCount > 0 ? 'nv-pill-warn' : ''}`}
                aria-expanded={stepReposExpanded}
                onClick={() => setStepReposExpanded(prev => !prev)}
                title="Toggle coordinated repositories details"
              >
                {unresolvedReposCount > 0
                  ? `⚠ Repos (${unresolvedReposCount} unresolved)`
                  : `Repos (${model.participants.length})`}
              </button>
            )}
          </div>
          {renderTopbarActions()}
        </header>
      ) : (
        <header className="nv-topbar">
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span className="nv-pill">{model.repo}</span>
              <span style={{ fontSize: 12, color: 'var(--nv-muted)' }}>{model.scopeLabel}</span>
              {!model.isTrusted && <span className="nv-pill nv-pill-warn">Restricted Mode</span>}
              {model.isHistoricalReadOnly && <span className="nv-pill">Historical (Read-only)</span>}
              {model.enteredViaParticipant && (
                <span className="nv-pill">
                  Opened via {model.enteredViaParticipant.repo}/{model.enteredViaParticipant.guide}
                </span>
              )}
              {model.updatedQueueCount > 0 && (
                <span className="nv-pill nv-pill-warn">
                  {model.updatedQueueCount} updated since last review
                </span>
              )}
              {model.tags.map(t => (
                <span key={t} className="nv-pill">#{t}</span>
              ))}
            </div>
            <h1 className="nv-title">{model.guideTitle}</h1>
            <p className="nv-subtitle">{model.guidePurpose}</p>
          </div>
          {renderTopbarActions()}
        </header>
      )}

      {model.errorState && (
        <section className="nv-card" style={{ borderLeft: '3px solid var(--nv-err)' }} role="alert">
          <h2 style={{ margin: '0 0 6px', fontSize: 16 }}>{model.errorState.title}</h2>
          <p style={{ margin: '0 0 6px' }}>{model.errorState.message}</p>
          {model.errorState.suggestion && (
            <p style={{ margin: 0, color: 'var(--nv-muted)', fontSize: 12.5 }}>{model.errorState.suggestion}</p>
          )}
        </section>
      )}

      {model.comparisonFallbackNotice && (
        <section className="nv-diag-list" aria-label="Comparison endpoint notice">
          <div className="nv-diag-item" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <div>
              <strong>Comparison notice:</strong> {model.comparisonFallbackNotice}
            </div>
            {hasStaleComparison && (
              <button
                className="nv-btn-ghost"
                onClick={() => {
                  setBusyMessage('Refreshing comparison against target branch…');
                  transport.sendIntent({ type: 'refreshComparison' });
                }}
              >
                Refresh comparison
              </button>
            )}
          </div>
        </section>
      )}

      {model.diagnostics.length > 0 && (
        <section className="nv-diag-list" aria-label="Validation diagnostics">
          {model.diagnostics.map((d, idx) => {
            const isSiblingDiag = Boolean(
              (d.repo && d.repo !== model.repo) || (d.guide && model.guideId && d.guide !== model.guideId),
            );
            return (
              <div key={idx} className={`nv-diag-item ${d.severity === 'error' ? 'error' : ''}`}>
                <strong>{d.code}</strong>
                {d.path ? ` (${d.path}${d.line ? `:${d.line}` : ''})` : ''}
                {d.guideLine &&
                  (!isSiblingDiag ? (
                    <>
                      {' '}
                      <button
                        type="button"
                        className="nv-pill nv-pill-link"
                        title={`Jump to line ${d.guideLine} in walkthrough YAML`}
                        onClick={() => transport.sendIntent({ type: 'openYamlSource', line: d.guideLine })}
                      >
                        YAML L{d.guideLine}
                      </button>
                    </>
                  ) : (
                    ` [YAML L${d.guideLine}]`
                  ))}
                : {d.message}
              </div>
            );
          })}
        </section>
      )}

      {!isStepCompact && isCoveragePending && !cov && (
        <section className="nv-card" aria-label="Newview coverage loading" role="status" aria-live="polite">
          <div className="nv-coverage-bar">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5 }}>
              <SpinnerIcon size={14} />
              <span>
                <strong>Newview coverage:</strong> Computing full coverage and verifying remaining steps…
              </span>
            </div>
            <span className="nv-pill">Phase 1 ready</span>
          </div>
        </section>
      )}

      {cov && (!isStepCompact || stepCoverageExpanded) && (
        <section className="nv-card" aria-label="Newview coverage">
          <div className="nv-coverage-bar">
            <div>
              <strong>Newview coverage:</strong> {cov.percentageLabel}
              {cov.fileEvents > 0 && ` · ${cov.linkedFileEvents}/${cov.fileEvents} file events`}
              {cov.excluded.length > 0 && (
                <span style={{ color: 'var(--nv-muted)' }}>
                  {' · '}
                  {cov.excluded.map(e => `${e.lines} ${e.reason}`).join(', ')}
                </span>
              )}
            </div>
            <div className="nv-actions">
              <div className="nv-progress-track" aria-hidden="true">
                <div className="nv-progress-fill" style={{ width: `${pct}%` }} />
              </div>
              {signals.length > 0 && (
                <button
                  type="button"
                  className={`nv-btn-ghost ${signalsOpen ? 'nv-pill-ok' : ''}`}
                  onClick={() => setSignalsOpen(o => !o)}
                >
                  Signals ({signals.length})
                </button>
              )}
              {totalDoesNotApply > 0 && (
                <button
                  type="button"
                  className={`nv-btn-ghost ${dismissalsOpen ? 'nv-pill-ok' : ''}`}
                  onClick={() => setDismissalsOpen(o => !o)}
                >
                  Does not apply ({totalDoesNotApply})
                </button>
              )}
              {classifications.length > 0 && (
                <button
                  type="button"
                  className={`nv-btn-ghost ${classificationsOpen ? 'nv-pill-ok' : ''}`}
                  onClick={() => setClassificationsOpen(o => !o)}
                >
                  Classifications ({classifications.length})
                </button>
              )}
              {cov.regeneratedFiles.length > 0 && (
                <button type="button" className="nv-btn-ghost" onClick={() => setRegenOpen(o => !o)}>
                  Regenerated outputs ({cov.regeneratedFiles.length})
                </button>
              )}
              {cov.unexplained.length > 0 && (
                <button type="button" className="nv-btn-ghost" onClick={() => setUnexplainedOpen(o => !o)}>
                  Unexplained ({cov.unexplained.length})
                </button>
              )}
            </div>
          </div>

          {cov.partial && cov.coverageUnavailableReason && (
            <div className="nv-diag-item" style={{ marginTop: 8, fontSize: 12 }}>
              {cov.coverageUnavailableReason}
            </div>
          )}

          {cov.participants && cov.participants.length > 1 && (
            <div style={{ marginTop: 8, display: 'flex', flexWrap: 'wrap', gap: 6, fontSize: 12 }}>
              {cov.participants.map(pc => (
                <span
                  key={`${pc.repo}:${pc.guide}`}
                  className={`nv-pill ${pc.unexplained.length > 0 || pc.state === 'partial' ? 'nv-pill-warn' : 'nv-pill-ok'}`}
                >
                  {pc.repo}: {pc.percentageLabel}
                  {pc.unexplained.length > 0 ? ` · ${pc.unexplained.length} unexplained` : ''}
                </span>
              ))}
            </div>
          )}

          {signalsOpen && (
            <SignalsPanel
              signals={signals}
              signalDismissals={signalDismissals}
              manualExclusions={manualExclusions}
              activeRepo={model.repo}
              activeGuideId={model.guideId}
              canAuthorEdits={model.canAuthorEdits}
              section="signals"
            />
          )}

          {dismissalsOpen && (
            <SignalsPanel
              signals={signals}
              signalDismissals={signalDismissals}
              manualExclusions={manualExclusions}
              activeRepo={model.repo}
              activeGuideId={model.guideId}
              canAuthorEdits={model.canAuthorEdits}
              section="dismissals"
            />
          )}

          {classificationsOpen && classifications.length > 0 && (
            <div className="nv-panel-stack" aria-label="Classifications">
              {classifications.map((cl, idx) => {
                const isSibling = cl.repo !== model.repo || cl.guide !== model.guideId;
                const primaryRange = cl.ranges[0];
                return (
                  <div key={`${cl.repo}:${cl.guide}:${cl.ref}:${idx}`} className="nv-signal-card">
                    <div className="nv-signal-head">
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <span className="nv-pill">{cl.kind}</span>
                        <strong>{cl.ref}</strong>
                        <span className={`nv-pill ${cl.status === 'verified' ? 'nv-pill-ok' : 'nv-pill-warn'}`}>
                          {cl.status}
                        </span>
                        <span className="nv-pill">{cl.linesExcluded} lines excluded</span>
                        {cl.guideLine &&
                          (!isSibling ? (
                            <button
                              type="button"
                              className="nv-pill nv-pill-link"
                              title={`Jump to line ${cl.guideLine} in walkthrough YAML`}
                              onClick={() => transport.sendIntent({ type: 'openYamlSource', line: cl.guideLine })}
                            >
                              YAML L{cl.guideLine}
                            </button>
                          ) : (
                            <span className="nv-pill">YAML L{cl.guideLine}</span>
                          ))}
                        {isSibling && <span className="nv-pill">{cl.repo}/{cl.guide}</span>}
                      </div>
                      <div className="nv-actions">
                        {cl.linkedStepIds.map(sid => (
                          <button
                            key={sid}
                            type="button"
                            className="nv-chip"
                            onClick={() =>
                              transport.sendIntent({
                                type: 'selectStep',
                                stepId: sid,
                                repo: cl.repo,
                                guide: cl.guide,
                              })
                            }
                          >
                            Step: {sid}
                          </button>
                        ))}
                        {primaryRange && (
                          <button
                            type="button"
                            className="nv-btn-ghost"
                            onClick={() =>
                              transport.sendIntent({
                                type: 'openClassificationDiff',
                                repo: cl.repo,
                                ref: cl.ref,
                                path: primaryRange.path,
                                side: primaryRange.side,
                                line: primaryRange.lines?.[0] ?? 1,
                              })
                            }
                          >
                            Open diff →
                          </button>
                        )}
                        {isSibling && (
                          <button
                            type="button"
                            className="nv-btn-ghost"
                            onClick={() =>
                              transport.sendIntent({ type: 'openSiblingGuide', repo: cl.repo, guide: cl.guide })
                            }
                          >
                            Open sibling guide
                          </button>
                        )}
                      </div>
                    </div>
                    {cl.ranges.length > 0 && (
                      <div style={{ fontSize: 12, color: 'var(--nv-muted)' }}>
                        {cl.ranges
                          .map(r => `${r.path} (${r.side}${r.lines ? ` L${r.lines[0]}–${r.lines[1]}` : ''})`)
                          .join(' · ')}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {(regenOpen || (model.walkthroughMap.nodes.length === 0 && cov.regeneratedFiles.length > 0)) &&
            cov.regeneratedFiles.length > 0 && (
              <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 4 }}>
                {cov.regeneratedFiles.map((rf, idx) => (
                  <button
                    key={idx}
                    className="nv-guide-row"
                    onClick={() =>
                      transport.sendIntent({ type: 'openRegeneratedDiff', repo: rf.repo, path: rf.path })
                    }
                  >
                    <span>
                      <strong>{rf.repo}</strong> · {rf.path} ({rf.change}
                      {rf.rule ? ` · rule ${rf.rule}` : ''})
                    </span>
                    <span style={{ color: 'var(--nv-accent)', fontSize: 12 }}>Full diff →</span>
                  </button>
                ))}
              </div>
            )}

          {unexplainedOpen && cov.unexplained.length > 0 && (
            <div className="nv-panel-stack">
              {unexplainedFileEvents.length > 0 && (
                <div className="nv-panel-stack">
                  <div className="nv-sidebar-section-title" style={{ margin: 0 }}>
                    Pending whole-file events ({unexplainedFileEvents.length})
                  </div>
                  {unexplainedFileEvents.map((u, idx) => {
                    const isSibling = u.repo !== model.repo;
                    const siblingGuideId = guideByRepo.get(u.repo);
                    const canExplain = Boolean(
                      model.canAuthorEdits && !isSibling && u.event !== 'non-utf8' && !u.isNonUtf8,
                    );
                    return (
                      <div key={`fe:${idx}`} className="nv-occ-row">
                        <button
                          type="button"
                          className="nv-guide-row"
                          style={{ flex: 1 }}
                          onClick={() =>
                            transport.sendIntent({
                              type: 'openUnexplained',
                              repo: u.repo,
                              path: u.path,
                              side: u.side ?? (u.beforePath && !u.afterPath ? 'before' : 'after'),
                              line: 1,
                              ...(u.event ? { event: u.event } : {}),
                            })
                          }
                        >
                          <span>
                            <strong>{u.repo}</strong> · <span className="nv-diff-path">{u.path}</span>{' '}
                            <span className="nv-pill">{u.event}</span>
                            {u.beforePath && u.afterPath && u.beforePath !== u.afterPath
                              ? ` (${u.beforePath} → ${u.afterPath})`
                              : ''}
                            {u.beforeMode || u.afterMode
                              ? ` · mode ${u.beforeMode ?? 'none'} → ${u.afterMode ?? 'none'}`
                              : ''}
                          </span>
                          <span style={{ color: 'var(--nv-accent)', fontSize: 12 }}>Inspect →</span>
                        </button>
                        {canExplain && (
                          <button
                            type="button"
                            className="nv-btn-ghost"
                            onClick={() =>
                              transport.sendIntent({
                                type: 'explainUnexplained',
                                repo: u.repo,
                                path: u.path,
                                ...(u.event ? { event: u.event } : {}),
                                ...(u.beforePath ? { beforePath: u.beforePath } : {}),
                                ...(u.afterPath ? { afterPath: u.afterPath } : {}),
                              })
                            }
                          >
                            Explain
                          </button>
                        )}
                        {isSibling && siblingGuideId && (
                          <button
                            type="button"
                            className="nv-btn-ghost"
                            onClick={() =>
                              transport.sendIntent({ type: 'openSiblingGuide', repo: u.repo, guide: siblingGuideId })
                            }
                          >
                            Open sibling guide
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {unexplainedCodeLines.length > 0 && (
                <div className="nv-panel-stack">
                  <div className="nv-sidebar-section-title" style={{ margin: 0 }}>
                    Unexplained code lines ({unexplainedCodeLines.length})
                  </div>
                  {unexplainedCodeLines.map((u, idx) => {
                    const isSibling = u.repo !== model.repo;
                    const siblingGuideId = guideByRepo.get(u.repo);
                    const canExplain = Boolean(model.canAuthorEdits && !isSibling);
                    return (
                      <div key={`ln:${idx}`} className="nv-occ-row">
                        <button
                          type="button"
                          className="nv-guide-row"
                          style={{ flex: 1 }}
                          onClick={() =>
                            transport.sendIntent({
                              type: 'openUnexplained',
                              repo: u.repo,
                              path: u.path,
                              side: u.side ?? 'after',
                              line: u.lines ? u.lines[0] : 1,
                            })
                          }
                        >
                          <span>
                            <strong>{u.repo}</strong> · <span className="nv-diff-path">{u.path}</span>{' '}
                            ({u.side ?? 'after'}) lines {u.lines?.[0] ?? 1}–{u.lines?.[1] ?? 1}
                          </span>
                          <span style={{ color: 'var(--nv-accent)', fontSize: 12 }}>Open diff →</span>
                        </button>
                        {canExplain && (
                          <button
                            type="button"
                            className="nv-btn-ghost"
                            onClick={() =>
                              transport.sendIntent({
                                type: 'explainUnexplained',
                                repo: u.repo,
                                path: u.path,
                                side: u.side ?? 'after',
                                ...(u.lines ? { lines: u.lines } : {}),
                              })
                            }
                          >
                            Explain
                          </button>
                        )}
                        {isSibling && siblingGuideId && (
                          <button
                            type="button"
                            className="nv-btn-ghost"
                            onClick={() =>
                              transport.sendIntent({ type: 'openSiblingGuide', repo: u.repo, guide: siblingGuideId })
                            }
                          >
                            Open sibling guide
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </section>
      )}

      {model.pendingRecovery && (
        <section className="nv-card" style={{ borderLeft: '3px solid var(--nv-warn)' }} aria-label="Checkout recovery">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
            <div>
              <strong>Previous checkout awaiting restoration:</strong>{' '}
              {model.pendingRecovery.entries
                .map(e => `${e.alias} (${e.originalBranch ?? e.originalHead.slice(0, 7)}${e.hasStash ? ' + stash' : ''})`)
                .join(', ')}
            </div>
            <button
              className="nv-btn"
              disabled={!model.isTrusted}
              title={!model.isTrusted ? 'Trust this workspace to restore checkouts' : undefined}
              onClick={() => transport.sendIntent({ type: 'restorePreviousEnvironment' })}
            >
              Restore my previous environment
            </button>
          </div>
        </section>
      )}

      {hasCoordinatedRepos && (!isStepCompact || stepReposExpanded) && (
        <section className="nv-card" aria-label="Coordinated repositories">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8, flexWrap: 'wrap', gap: 8 }}>
            <strong>Coordinated repositories</strong>
            {model.canSwitchCheckout && model.isTrusted && !model.pendingRecovery && (
              <button className="nv-btn-ghost" onClick={() => transport.sendIntent({ type: 'switchReviewBranches' })}>
                Switch to review branches
              </button>
            )}
          </div>

          {model.participants.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {model.participants.map(p => (
                <div key={`${p.repo}:${p.guideId}`} className="nv-choice-row">
                  <div>
                    <strong>{p.repo}</strong> · {p.guideId}{' '}
                    <span className={`nv-pill ${p.state === 'resolved' ? 'nv-pill-ok' : 'nv-pill-warn'}`}>{p.state}</span>
                    {p.selectedCommit && (
                      <span style={{ fontSize: 11.5, color: 'var(--nv-muted)', marginLeft: 6 }}>
                        @ {p.selectedRef ? `${p.selectedRef.replace(/^refs\/heads\//, '')} (` : ''}
                        {p.selectedCommit.slice(0, 7)}
                        {p.selectedRef ? ')' : ''}
                      </span>
                    )}
                    {p.reason && (
                      <div style={{ fontSize: 12, color: 'var(--nv-muted)', marginTop: 2 }}>{p.reason}</div>
                    )}
                  </div>
                  <div className="nv-actions">
                    {(p.state === 'missing-clone' || p.state === 'invalid-mapping') && (
                      <>
                        <button className="nv-btn-ghost" onClick={() => transport.sendIntent({ type: 'chooseExistingClone', repo: p.repo })}>
                          Choose existing clone
                        </button>
                        {p.remoteUrl && model.isTrusted && (
                          <button
                            className={`nv-btn-ghost ${p.isProposedRemote ? 'nv-pill-warn' : ''}`}
                            onClick={() => transport.sendIntent({ type: 'cloneRepository', repo: p.repo })}
                          >
                            {p.isProposedRemote ? 'Clone proposed remote (from PR)' : 'Clone repository'}
                          </button>
                        )}
                      </>
                    )}
                    {(p.state === 'ambiguous' || (p.state === 'resolved' && (p.candidates?.length ?? 0) > 1)) &&
                      p.candidates?.map(c => (
                        <button
                          key={c.commit}
                          className={`nv-btn-ghost ${p.selectedCommit === c.commit ? 'nv-pill-ok' : ''}`}
                          onClick={() =>
                            transport.sendIntent({
                              type: 'pickParticipantRef',
                              repo: p.repo,
                              guideId: p.guideId,
                              commit: c.commit,
                              ...(c.refs[0] ? { refName: c.refs[0] } : {}),
                            })
                          }
                        >
                          Use {c.refs[0]?.replace(/^refs\/heads\//, '') ?? c.commit.slice(0, 7)}
                        </button>
                      ))}
                  </div>
                </div>
              ))}
            </div>
          )}

          {model.coordinationDependencies.length > 0 && (
            <div style={{ marginTop: 10, fontSize: 12.5 }}>
              <strong>Dependencies:</strong>
              <ul style={{ margin: '4px 0 0 18px', padding: 0 }}>
                {model.coordinationDependencies.map((dep, idx) => (
                  <li key={idx}>
                    <strong>{dep.participant.repo}/{dep.participant.guide}</strong>{' '}
                    <span className="nv-pill">{dep.participantState}</span> depends on{' '}
                    <strong>{dep.dependsOn.repo}/{dep.dependsOn.guide}</strong>{' '}
                    <span className="nv-pill">{dep.dependsOnState}</span>: {dep.reason}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {model.recommendedMergeOrder.length > 0 && (
            <div style={{ marginTop: 10, fontSize: 12.5 }}>
              <strong>Recommended merge order:</strong>
              <ol style={{ margin: '4px 0 0 18px', padding: 0 }}>
                {model.recommendedMergeOrder.map((m, idx) => (
                  <li key={`${m.repo}:${m.guide}:${idx}`}>
                    <strong>{m.repo}</strong>/{m.guide}{' '}
                    <span className={`nv-pill ${m.state === 'resolved' || m.state === 'origin' ? 'nv-pill-ok' : 'nv-pill-warn'}`}>
                      {m.state}
                    </span>
                  </li>
                ))}
              </ol>
            </div>
          )}

          {model.unresolvedTargets.length > 0 && (
            <div style={{ marginTop: 10 }} className="nv-diag-list">
              {model.unresolvedTargets.map((u, idx) => (
                <div key={idx} className="nv-diag-item">
                  <strong>Unresolved flow target ({u.repo}/{u.guide}{u.flow ? `#${u.flow}` : ''}{u.step ? `:${u.step}` : ''}):</strong>{' '}
                  {u.reason}
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {model.mode === 'changed-files' ? (
        <ChangedFilesView
          files={changedFiles}
          repoLegend={model.repoLegend}
          documentKey={`${model.documentUri}:${model.documentVersion}:${model.comparisonHead ?? ''}`}
        />
      ) : model.mode === 'test-locally' ? (
        <TestLocallyPanel
          plans={model.localPlans}
          isTrusted={model.isTrusted}
          runningServicesCount={model.runningServicesCount}
          selectedLocalPlan={model.selectedLocalPlan}
          workbench={workbench}
        />
      ) : model.mode === 'intro' || !model.activeStep ? (
        <section className="nv-card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 12 }}>
            <div className="nv-actions">
              <button
                className={`nv-chip ${introTab === 'walkthrough' ? 'active' : ''}`}
                onClick={() => selectIntroTab('walkthrough')}
              >
                Walkthrough map ({model.walkthroughMap.flows.length} {model.walkthroughMap.flows.length === 1 ? 'flow' : 'flows'})
              </button>
              {model.architectureMap && (
                <button
                  className={`nv-chip ${introTab === 'architecture' ? 'active' : ''}`}
                  onClick={() => selectIntroTab('architecture')}
                >
                  Architecture map ({model.architectureMap.nodes.length} nodes)
                </button>
              )}
            </div>

            {model.walkthroughMap.nodes.length > 0 && (
              <button
                className="nv-btn"
                onClick={() => {
                  const updatedOnly = model.updatedQueueCount > 0;
                  setBusyMessage(updatedOnly ? 'Opening first updated step…' : 'Opening first step…');
                  transport.sendIntent({ type: 'startWalkthrough', updatedOnly });
                }}
              >
                {model.updatedQueueCount > 0 ? 'Review updated steps →' : 'Start walkthrough →'}
              </button>
            )}
          </div>

          {introTab === 'architecture' && model.architectureMap ? (
            <ArchitectureMap graph={model.architectureMap} />
          ) : (
            <WalkthroughMap
              graph={model.walkthroughMap}
              repoLegend={model.repoLegend}
              onNavigate={msg => setBusyMessage(msg)}
            />
          )}
        </section>
      ) : (
        <article style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {renderForkReturnBanner()}

          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
            <div>
              <div style={{ fontSize: 12, color: 'var(--nv-muted)', display: 'flex', alignItems: 'center', gap: 6 }}>
                <span className="nv-pill">{model.activeStep.repo}</span>
                <span>
                  {model.activeStep.flowTitle} · Step {model.activeStep.indexInFlow + 1} of {model.activeStep.totalInFlow}
                </span>
              </div>
              <h2 ref={stepHeadingRef} tabIndex={-1} style={{ margin: '2px 0 0', fontSize: 18 }}>
                {model.activeStep.title}{' '}
                {model.activeStep.updated && <span className="nv-pill nv-pill-warn">Updated</span>}
              </h2>
            </div>

            <div className="nv-actions">
              <button
                className="nv-btn-ghost"
                onClick={() =>
                  transport.sendIntent({
                    type: 'setDiffMode',
                    mode: model.diffMode === 'full' ? 'since-last-review' : 'full',
                  })
                }
              >
                {model.diffMode === 'since-last-review' ? 'Showing: Since my last review' : 'Showing: Full PR diff'}
              </button>
              <button
                className="nv-btn-ghost"
                onClick={() =>
                  transport.sendIntent({
                    type: 'requestContextPreview',
                    stepId: model.activeStep!.id,
                    repo: model.activeStep!.repo,
                    guide: model.activeStep!.guide,
                  })
                }
              >
                Copy context
              </button>
              <button
                className={`nv-btn ${model.activeStep.viewed ? 'nv-btn-secondary' : ''}`}
                onClick={() =>
                  transport.sendIntent({
                    type: 'toggleViewed',
                    stepId: model.activeStep!.id,
                    repo: model.activeStep!.repo,
                    guide: model.activeStep!.guide,
                    viewed: !model.activeStep!.viewed,
                    fingerprint: model.activeStep!.fingerprint,
                  })
                }
              >
                {model.activeStep.viewed ? '✓ Viewed' : 'Mark viewed'}
              </button>
            </div>
          </div>

          {model.sinceLastReviewNotice && model.diffMode === 'since-last-review' && (
            <div className="nv-diag-item">{model.sinceLastReviewNotice}</div>
          )}

          {stepBlockEntries.length >= 4 && (
            <nav className="nv-step-toc" aria-label="Files in this step">
              <div className="nv-step-toc-head">
                <strong>Files in this step ({stepBlockEntries.length})</strong>
                <button
                  type="button"
                  className="nv-btn-ghost"
                  onClick={toggleAllStepBlocks}
                >
                  {allStepBlocksCollapsed ? 'Expand all' : 'Collapse all'}
                </button>
              </div>
              <div className="nv-step-toc-chips">
                {stepBlockEntries.map(({ part, domId }) => {
                  const block = part.block!;
                  const fileName = block.path.split(/[\\/]/).pop() ?? block.path;
                  const isFolded = Boolean(collapsedBlocks[domId!]);
                  return (
                    <button
                      key={domId}
                      type="button"
                      className={`nv-chip ${isFolded ? '' : 'nv-step-toc-chip-open'}`}
                      title={`${block.path}${block.symbolLabel ? ` · ${block.symbolLabel}` : ''}`}
                      onClick={() => {
                        if (isFolded) {
                          setCollapsedBlocks(prev => ({ ...prev, [domId!]: false }));
                        }
                        window.requestAnimationFrame(() => {
                          const targetEl = document.getElementById(domId!);
                          targetEl?.scrollIntoView({ behavior: 'auto', block: 'start' });
                          window.setTimeout(() => {
                            const settled = document.getElementById(domId!);
                            if (!settled) return;
                            const top = settled.getBoundingClientRect().top;
                            if (top < 0 || top > 180) {
                              settled.scrollIntoView({ behavior: 'auto', block: 'start' });
                            }
                          }, 120);
                        });
                      }}
                    >
                      <span>{fileName}</span>
                      {block.symbolLabel && block.symbolLabel !== 'file' && (
                        <span style={{ opacity: 0.7 }}>· {block.symbolLabel}</span>
                      )}
                    </button>
                  );
                })}
              </div>
            </nav>
          )}

          {stepPartEntries.map(({ part, idx, domId, isFirstOcc }) => {
            if (part.kind === 'text') {
              return (
                <MarkdownProse
                  key={`text:${idx}`}
                  text={part.text ?? ''}
                  onCopyUrl={handleCopyPreviewUrl}
                />
              );
            }
            if (!part.block || !domId) return null;
            return (
              <DiffCard
                key={`block:${idx}:${part.block.id}`}
                domId={domId}
                block={part.block}
                repoColor={colorByRepo.get(part.block.repo) ?? '#3b82f6'}
                diffMode={model.diffMode}
                focused={isFirstOcc && model.focusedBlockId === part.block.id}
                collapsed={Boolean(collapsedBlocks[domId])}
                onToggleCollapsed={() =>
                  setCollapsedBlocks(prev => ({ ...prev, [domId]: !prev[domId] }))
                }
              />
            );
          })}

          {model.activeStep.relatedFlows.length > 0 && (
            <section className="nv-card" aria-label="Related flows">
              <strong style={{ display: 'block', marginBottom: 8 }}>Related flows</strong>
              <div className="nv-actions">
                {model.activeStep.relatedFlows.map(rf => (
                  <button
                    key={`${rf.repo}:${rf.guide}:${rf.flow}`}
                    className="nv-btn nv-btn-secondary"
                    onClick={() => {
                      setBusyMessage(`Opening flow "${rf.label}"…`);
                      transport.sendIntent({
                        type: 'openRelatedFlow',
                        flowId: rf.flow,
                        repo: rf.repo,
                        guide: rf.guide,
                      });
                    }}
                  >
                    Explore: {rf.label} →
                  </button>
                ))}
              </div>
            </section>
          )}

          {model.activeStep.branch && (
            <section className="nv-branch-box" aria-label="Decision branch">
              <strong>⑂ Branch choices</strong>
              {model.activeStep.branch.choices.map((ch, cIdx) => (
                <div key={ch.id} className="nv-choice-row">
                  <div>
                    <strong>When:</strong> {ch.when}
                    {ch.outcome && <div style={{ color: 'var(--nv-muted)', fontSize: 12 }}>Outcome: {ch.outcome}</div>}
                  </div>
                  {ch.to && (
                    <button
                      className={`nv-btn ${cIdx === 0 ? '' : 'nv-btn-secondary'}`}
                      onClick={() => {
                        setBusyMessage(`Opening "${ch.to!.label}"…`);
                        transport.sendIntent({
                          type: 'selectStep',
                          stepId: ch.to!.step,
                          flowId: ch.to!.flowId,
                          occurrenceIndex: ch.to!.occurrenceIndex,
                          repo: ch.to!.repo,
                          guide: ch.to!.guide,
                          fromForkChoiceId: ch.id,
                          markViewedStepId: model.activeStep!.id,
                          markViewedRepo: model.activeStep!.repo,
                          markViewedGuide: model.activeStep!.guide,
                          markViewedFingerprint: model.activeStep!.fingerprint,
                        });
                      }}
                    >
                      Go to {ch.to.label} →
                    </button>
                  )}
                </div>
              ))}
            </section>
          )}

          {model.activeStep.outcome && (
            <div className="nv-card" style={{ borderLeft: '3px solid var(--nv-ok)', display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div>
                <strong>Outcome:</strong> {model.activeStep.outcome}
              </div>
              {renderForkReturnBanner()}
            </div>
          )}

          {model.activeStep.tests.length > 0 && (
            <section aria-label="Linked tests">
              <button
                className="nv-accordion-trigger"
                onClick={() => setTestsOpen(o => !o)}
                aria-expanded={testsOpen}
              >
                <span>Tests · {model.activeStep.tests.length}</span>
                <span>{testsOpen ? '▾ Hide' : '▸ Show'}</span>
              </button>
              {testsOpen && (
                <div className="nv-accordion-body">
                  {model.activeStep.testNote && (
                    <MarkdownProse text={model.activeStep.testNote} onCopyUrl={handleCopyPreviewUrl} />
                  )}
                  {model.activeStep.tests.map(tc => (
                    <div key={tc.id} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                      <div>
                        <strong>{tc.label}</strong>
                        {tc.description && <div style={{ color: 'var(--nv-muted)', fontSize: 12.5 }}>{tc.description}</div>}
                      </div>
                      {tc.block && (
                        <DiffCard
                          domId={`nv-test-block-${tc.id}-${tc.block.id}`}
                          block={tc.block}
                          repoColor={colorByRepo.get(tc.block.repo) ?? '#3b82f6'}
                          diffMode="full"
                        />
                      )}
                      {tc.setupBlocks.length > 0 && (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                          <span style={{ fontSize: 12, color: 'var(--nv-muted)' }}>Associated setup:</span>
                          <div className="nv-actions">
                            {tc.setupBlocks.map(sb => (
                              <button
                                key={sb.id}
                                className="nv-btn-ghost"
                                onClick={() => transport.sendIntent({ type: 'openDiff', blockId: sb.id })}
                              >
                                {sb.path} · Full diff →
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                      {tc.generatedFiles.length > 0 && (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                          <span style={{ fontSize: 12, color: 'var(--nv-muted)' }}>Generated snapshots:</span>
                          <div className="nv-actions">
                            {tc.generatedFiles.map(gf => (
                              <button
                                key={gf.ref}
                                className="nv-btn-ghost"
                                onClick={() => transport.sendIntent({ type: 'openDiff', blockId: gf.ref })}
                              >
                                {gf.path} ({gf.change ?? 'file'}) · Full diff →
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}

          {model.activeStep.otherEvidence.length > 0 && (
            <section className="nv-card" aria-label="Additional evidence">
              <strong style={{ display: 'block', marginBottom: 8 }}>Additional evidence</strong>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {model.activeStep.otherEvidence.map(ev => (
                  <div key={ev.id} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span className="nv-pill">{ev.kind}</span>
                      <strong>{ev.label}</strong>
                    </div>
                    {ev.textSummary && (
                      <div style={{ color: 'var(--nv-muted)', fontSize: 12.5 }}>{ev.textSummary}</div>
                    )}
                    {ev.block && (
                      <DiffCard
                        domId={`nv-ev-block-${ev.id}-${ev.block.id}`}
                        block={ev.block}
                        repoColor={colorByRepo.get(ev.block.repo) ?? '#3b82f6'}
                        diffMode="full"
                      />
                    )}
                  </div>
                ))}
              </div>
            </section>
          )}

          {model.activeStep.decisions.length > 0 && (
            <section className="nv-card" aria-label="Recorded decisions">
              <strong style={{ display: 'block', marginBottom: 6 }}>Decisions</strong>
              {model.activeStep.decisions.map(d => (
                <div key={d.id} style={{ marginBottom: 8 }}>
                  <div style={{ fontWeight: 600 }}>{d.title}</div>
                  <div style={{ color: 'var(--nv-muted)', fontSize: 12.5 }}>
                    <MarkdownProse text={d.reason} onCopyUrl={handleCopyPreviewUrl} />
                  </div>
                </div>
              ))}
            </section>
          )}

          <footer className="nv-footer-nav">
            <div>
              {model.activeStep.prevStep ? (
                <button
                  className="nv-btn nv-btn-secondary"
                  onClick={() => {
                    setBusyMessage(`Opening "${model.activeStep!.prevStep!.label}"…`);
                    transport.sendIntent({
                      type: 'selectStep',
                      stepId: model.activeStep!.prevStep!.step,
                      flowId: model.activeStep!.prevStep!.flowId,
                      occurrenceIndex: model.activeStep!.prevStep!.occurrenceIndex,
                      repo: model.activeStep!.prevStep!.repo,
                      guide: model.activeStep!.prevStep!.guide,
                    });
                  }}
                >
                  ← {model.activeStep.prevStep.label}
                </button>
              ) : (
                <button
                  className="nv-btn nv-btn-secondary"
                  onClick={() => {
                    setBusyMessage('Returning to introduction…');
                    transport.sendIntent({ type: 'showIntro' });
                  }}
                >
                  ← Introduction
                </button>
              )}
            </div>

            <div className="nv-actions">
              {model.activeStep.nextStep ? (
                <button
                  className="nv-btn"
                  onClick={() => {
                    setBusyMessage(`Loading "${model.activeStep!.nextStep!.label}"…`);
                    transport.sendIntent({
                      type: 'selectStep',
                      stepId: model.activeStep!.nextStep!.step,
                      flowId: model.activeStep!.nextStep!.flowId,
                      occurrenceIndex: model.activeStep!.nextStep!.occurrenceIndex,
                      repo: model.activeStep!.nextStep!.repo,
                      guide: model.activeStep!.nextStep!.guide,
                      markViewedStepId: model.activeStep!.id,
                      markViewedRepo: model.activeStep!.repo,
                      markViewedGuide: model.activeStep!.guide,
                      markViewedFingerprint: model.activeStep!.fingerprint,
                    });
                  }}
                >
                  Next: {model.activeStep.nextStep.label} →
                </button>
              ) : model.activeStep.branch ? (
                <span style={{ fontSize: 12, color: 'var(--nv-muted)' }}>
                  {firstNavigableBranchChoice ? 'Choose a branch above to continue' : 'Select a branch outcome above'}
                </span>
              ) : (
                <button
                  className="nv-btn"
                  onClick={() => {
                    transport.sendIntent({
                      type: 'toggleViewed',
                      stepId: model.activeStep!.id,
                      repo: model.activeStep!.repo,
                      guide: model.activeStep!.guide,
                      viewed: true,
                      fingerprint: model.activeStep!.fingerprint,
                    });
                    transport.sendIntent({ type: 'openMap', tab: 'walkthrough' });
                  }}
                >
                  Finish &amp; open map →
                </button>
              )}
            </div>
          </footer>
        </article>
      )}
    </main>
  );
}
