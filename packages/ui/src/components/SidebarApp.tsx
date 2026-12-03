import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { SidebarGuideItem, SidebarViewModel } from '@newview/engine/protocol';
import { useHostTransport } from '../transport.js';
import { ChevronDownIcon, HomeIcon, SearchIcon, SpinnerIcon, TestBadgeIcon, WrenchIcon } from '../icons.js';

const HISTORY_COLLAPSED_KEY = 'newview.ui.sidebarHistoryCollapsed';

function loadHistoryCollapsed(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(HISTORY_COLLAPSED_KEY) === 'true';
  } catch {
    return false;
  }
}

function formatRelativeTime(timestampMs?: number): string {
  if (!timestampMs || !Number.isFinite(timestampMs) || timestampMs <= 0) return '';
  const diffMs = Date.now() - timestampMs;
  if (diffMs < 60_000) return 'Just now';
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days === 1) return 'Yesterday';
  if (days < 7) return `${days}d ago`;
  try {
    const d = new Date(timestampMs);
    const sameYear = d.getFullYear() === new Date().getFullYear();
    return d.toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric',
      ...(sameYear ? {} : { year: 'numeric' }),
    });
  } catch {
    return '';
  }
}

function buildGuideTooltip(g: SidebarGuideItem): string {
  const parts: string[] = [g.title];
  const fileName = g.path.split(/[\\/]/).pop();
  if (fileName) parts.push(`File: ${fileName}`);
  if (g.updatedAtMs && Number.isFinite(g.updatedAtMs)) {
    try {
      parts.push(`Updated: ${new Date(g.updatedAtMs).toLocaleString()}`);
    } catch {
      // ignore invalid date
    }
  }
  if (g.hasTests) {
    const count = g.testCount ?? 1;
    parts.push(`Tests: ${count} linked ${count === 1 ? 'test' : 'tests'}`);
  }
  return parts.join('\n');
}

export function SidebarApp({
  activeStage = 'walkthrough',
  activeSpaceKey,
}: {
  activeStage?: 'walkthrough' | 'map' | 'workbench';
  activeSpaceKey?: string;
} = {}) {
  const transport = useHostTransport();
  const [model, setModel] = useState<SidebarViewModel | null>(null);
  const [loadingTarget, setLoadingTarget] = useState<string | null>(null);
  const [historyCollapsed, setHistoryCollapsed] = useState<boolean>(loadHistoryCollapsed);
  const [filterQuery, setFilterQuery] = useState('');
  const [collapsedFlowsByGuide, setCollapsedFlowsByGuide] = useState<Record<string, Record<string, boolean>>>({});
  const optimisticTimerRef = useRef<number | null>(null);
  const prevSpaceKeyRef = useRef<string | undefined>(activeSpaceKey);

  // Reset sidebar search filter when switching Project Spaces so Space A's filter never hides Space B
  useEffect(() => {
    if (prevSpaceKeyRef.current !== undefined && prevSpaceKeyRef.current !== activeSpaceKey) {
      setFilterQuery('');
    }
    prevSpaceKeyRef.current = activeSpaceKey;
  }, [activeSpaceKey]);

  const activeGuideKey = useMemo(() => {
    if (!model) return '';
    const active = model.guides.find(g => g.isActive);
    if (active) return `${active.workspaceRoot ?? ''}:${active.path}`;
    return model.activeGuideId ?? '';
  }, [model]);

  // Auto-expand any flow containing the current active step so keyboard navigation never hides the active step
  useEffect(() => {
    if (!model || !activeGuideKey) return;
    const activeFlowIds = model.flows
      .filter(flow => flow.steps.some(st => st.isCurrent))
      .map(flow => flow.id);
    if (activeFlowIds.length === 0) return;
    setCollapsedFlowsByGuide(prev => {
      const currentMap = prev[activeGuideKey];
      if (!currentMap) return prev;
      let changed = false;
      const nextMap = { ...currentMap };
      for (const fid of activeFlowIds) {
        if (nextMap[fid]) {
          delete nextMap[fid];
          changed = true;
        }
      }
      return changed ? { ...prev, [activeGuideKey]: nextMap } : prev;
    });
  }, [model, activeGuideKey]);

  const toggleHistoryCollapsed = () => {
    setHistoryCollapsed(prev => {
      const next = !prev;
      try {
        window.localStorage.setItem(HISTORY_COLLAPSED_KEY, String(next));
      } catch {
        // ignore storage errors
      }
      return next;
    });
  };

  const toggleFlowCollapsed = (flowId: string) => {
    if (!activeGuideKey) return;
    setCollapsedFlowsByGuide(prev => {
      const currentMap = prev[activeGuideKey] ?? {};
      return {
        ...prev,
        [activeGuideKey]: {
          ...currentMap,
          [flowId]: !currentMap[flowId],
        },
      };
    });
  };

  const clearOptimisticTimer = () => {
    if (optimisticTimerRef.current !== null) {
      window.clearTimeout(optimisticTimerRef.current);
      optimisticTimerRef.current = null;
    }
  };

  const scheduleOptimisticLoading = (label: string) => {
    clearOptimisticTimer();
    optimisticTimerRef.current = window.setTimeout(() => {
      optimisticTimerRef.current = null;
      setLoadingTarget(label);
    }, 100);
  };

  useEffect(() => {
    const unsubscribe = transport.subscribe(msg => {
      if (msg.type === 'sidebarState') {
        clearOptimisticTimer();
        setModel(msg.model);
        setLoadingTarget(msg.model.loadingMessage ?? null);
      } else if (msg.type === 'walkthroughLoading') {
        clearOptimisticTimer();
        setLoadingTarget(`Loading ${msg.guideTitle}…`);
      }
    });
    transport.sendIntent({ type: 'ready' });
    return () => {
      clearOptimisticTimer();
      unsubscribe();
    };
  }, [transport]);

  const trimmedQuery = filterQuery.trim().toLowerCase();
  const isFiltering = trimmedQuery.length > 0;

  const filteredGuides = useMemo(() => {
    if (!model) return [];
    if (!isFiltering) return model.guides;
    return model.guides.filter(g => {
      const fileName = g.path.split(/[\\/]/).pop() ?? g.path;
      const haystack = `${g.title} ${g.id} ${fileName} ${g.workspaceLabel ?? ''}`.toLowerCase();
      return haystack.includes(trimmedQuery);
    });
  }, [model, isFiltering, trimmedQuery]);

  const filteredFlows = useMemo(() => {
    if (!model) return [];
    if (!isFiltering) return model.flows;
    return model.flows
      .map(flow => {
        const flowTitleMatches = flow.title.toLowerCase().includes(trimmedQuery);
        const matchingSteps = flowTitleMatches
          ? flow.steps
          : flow.steps.filter(step => {
              const hay = `${step.title} ${step.id} ${step.repo}`.toLowerCase();
              return hay.includes(trimmedQuery);
            });
        return matchingSteps.length > 0 ? { ...flow, steps: matchingSteps } : null;
      })
      .filter((f): f is NonNullable<typeof f> => f !== null);
  }, [model, isFiltering, trimmedQuery]);

  if (!model) {
    return (
      <div className="nv-sidebar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, color: 'var(--nv-muted)', fontSize: 12 }}>
          <SpinnerIcon size={14} />
          <span>Loading walkthroughs…</span>
        </div>
      </div>
    );
  }

  const colorByRepo = new Map(model.repoLegend.map(r => [r.alias, r.color]));
  const activeBranchGuides = filteredGuides.filter(g => g.isNew);
  const historyGuides = filteredGuides.filter(g => !g.isNew);
  const showGroupedSections = activeBranchGuides.length > 0 && historyGuides.length > 0;
  const effectiveHistoryCollapsed = isFiltering ? false : historyCollapsed;
  const isMapStage = activeStage === 'map';
  const isWorkbenchActive =
    !isMapStage &&
    (activeStage === 'workbench' || model.activeMode === 'workbench' || model.activeMode === 'test-locally');
  const isChangedFilesActive = !isMapStage && model.activeMode === 'changed-files';
  const isIntroActive = !isMapStage && model.activeMode === 'intro';
  const showSearchBox = model.guides.length > 0 || model.flows.length > 0;
  const currentCollapsedFlowMap = collapsedFlowsByGuide[activeGuideKey] ?? {};
  const zeroMatchesEverywhere =
    isFiltering && !loadingTarget && filteredGuides.length === 0 && filteredFlows.length === 0;

  const renderGuideRow = (g: SidebarGuideItem) => {
    const relTime = formatRelativeTime(g.updatedAtMs);
    const testCount = g.testCount ?? 0;
    const hasMeta = Boolean(g.isNew || relTime || g.hasTests || g.workspaceLabel);
    return (
      <button
        key={`${g.workspaceRoot ?? ''}:${g.path}`}
        type="button"
        className={`nv-guide-row nv-guide-row-v2 ${g.isActive ? 'active' : ''}`}
        title={buildGuideTooltip(g)}
        onClick={() => {
          scheduleOptimisticLoading(`Loading ${g.title}…`);
          transport.sendIntent({ type: 'selectGuide', path: g.path, workspaceRoot: g.workspaceRoot });
        }}
        aria-current={g.isActive ? 'page' : undefined}
      >
        <span className="nv-guide-title">{g.title}</span>
        {hasMeta && (
          <span className="nv-guide-meta">
            {g.isNew && <span className="nv-pill nv-pill-new nv-pill-xs">New</span>}
            {relTime && <span className="nv-guide-time">{relTime}</span>}
            {g.hasTests && (
              <span
                className="nv-test-badge"
                title={`${testCount > 0 ? testCount : 'Has'} linked ${testCount === 1 ? 'test' : 'tests'}`}
                aria-label={`${testCount > 0 ? testCount : 'Has'} linked tests`}
              >
                <TestBadgeIcon size={11} />
                {testCount > 0 && <span>{testCount}</span>}
              </span>
            )}
            {g.workspaceLabel && <span className="nv-guide-repo-tag">[{g.workspaceLabel}]</span>}
          </span>
        )}
      </button>
    );
  };

  return (
    <nav className="nv-sidebar" aria-label="Newview walkthrough navigation">
      {showSearchBox && (
        <div className="nv-sidebar-search">
          <SearchIcon size={12} />
          <input
            type="text"
            className="nv-sidebar-search-input"
            placeholder="Filter guides & steps…"
            aria-label="Filter guides and steps"
            value={filterQuery}
            onChange={e => setFilterQuery(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Escape' && filterQuery) {
                e.preventDefault();
                e.stopPropagation();
                setFilterQuery('');
              }
            }}
          />
          {filterQuery && (
            <button
              type="button"
              className="nv-sidebar-search-clear"
              aria-label="Clear sidebar filter"
              onClick={() => setFilterQuery('')}
            >
              ×
            </button>
          )}
        </div>
      )}

      {loadingTarget && (
        <div className="nv-loading-pill" role="status" aria-live="polite" style={{ alignSelf: 'stretch', justifyContent: 'center' }}>
          <SpinnerIcon size={13} />
          <span>{loadingTarget}</span>
        </div>
      )}

      {zeroMatchesEverywhere ? (
        <div style={{ padding: '8px 6px', fontSize: 12, color: 'var(--nv-muted)', display: 'flex', flexDirection: 'column', gap: 6 }}>
          <span>No matching guides or steps for “{filterQuery.trim()}”.</span>
          <div>
            <button type="button" className="nv-btn-ghost" onClick={() => setFilterQuery('')}>
              Clear filter
            </button>
          </div>
        </div>
      ) : (
        <>
          {model.activeSpaceRepos && model.activeSpaceRepos.length >= 2 && (
            <div>
              <div className="nv-sidebar-section-title">Repositories ({model.activeSpaceRepos.length})</div>
              <div className="nv-space-repos" role="group" aria-label="Space repositories">
                {model.activeSpaceRepos.map(repo => (
                  <button
                    key={repo.path}
                    type="button"
                    className={`nv-space-repo-pill ${repo.active ? 'active' : ''}`}
                    title={`${repo.label} — ${repo.path}${repo.isTrusted ? ' (Trusted)' : ' (Read-only)'}`}
                    aria-pressed={repo.active}
                    onClick={() => {
                      scheduleOptimisticLoading(`Switching to ${repo.label}…`);
                      transport.sendIntent({ type: 'selectWorkspaceRepo', path: repo.path });
                    }}
                  >
                    <span
                      className="nv-dot"
                      style={{
                        background: repo.isTrusted ? 'var(--nv-ok)' : 'var(--nv-muted)',
                        width: 6,
                        height: 6,
                      }}
                    />
                    <span>{repo.label}</span>
                    <span style={{ opacity: 0.7 }}>({repo.guideCount})</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          <div>
            {model.guides.length === 0 ? (
              <>
                <div className="nv-sidebar-section-title">Guides</div>
                <div style={{ padding: '4px 6px', color: 'var(--nv-muted)', fontSize: 12 }}>
                  {model.emptyWorkspaceMessage ?? 'No *.newview.yaml guides found yet.'}
                </div>
              </>
            ) : filteredGuides.length === 0 ? (
              <>
                <div className="nv-sidebar-section-title">Guides (0)</div>
                <div style={{ padding: '4px 6px', color: 'var(--nv-muted)', fontSize: 12 }}>
                  No matching guides
                </div>
              </>
            ) : showGroupedSections ? (
              <>
                <div className="nv-sidebar-section-title">Active branch ({activeBranchGuides.length})</div>
                <div className="nv-guide-list">{activeBranchGuides.map(renderGuideRow)}</div>
                <button
                  type="button"
                  className="nv-sidebar-section-toggle"
                  aria-expanded={!effectiveHistoryCollapsed}
                  onClick={toggleHistoryCollapsed}
                >
                  <span>History ({historyGuides.length})</span>
                  <ChevronDownIcon rotated={effectiveHistoryCollapsed} />
                </button>
                {!effectiveHistoryCollapsed && (
                  <div className="nv-guide-list">{historyGuides.map(renderGuideRow)}</div>
                )}
              </>
            ) : (
              <>
                <div className="nv-sidebar-section-title">
                  {activeBranchGuides.length > 0
                    ? `Active branch (${activeBranchGuides.length})`
                    : `History (${historyGuides.length})`}
                </div>
                <div className="nv-guide-list">{filteredGuides.map(renderGuideRow)}</div>
              </>
            )}
          </div>

          {model.hasLocalWorkbench && (
            <div>
              <button
                type="button"
                className={`nv-step-row nv-workbench-nav-btn ${isWorkbenchActive ? 'current' : ''}`}
                aria-current={isWorkbenchActive ? 'page' : undefined}
                onClick={() => transport.sendIntent({ type: 'showTestLocally' })}
              >
                <WrenchIcon size={13} />
                <span className="nv-step-title">Local workbench</span>
              </button>
            </div>
          )}

          {model.repoLegend.length > 0 && (
            <div className="nv-legend" aria-label="Repository color legend">
              {model.repoLegend.map(r => (
                <span key={r.alias} className="nv-legend-item">
                  <span className="nv-dot" style={{ background: r.color }} />
                  <span>{r.alias}</span>
                  {!r.isAvailable && <span style={{ color: 'var(--nv-muted)' }}>(unmapped)</span>}
                </span>
              ))}
            </div>
          )}

          {model.activeGuideId && (
            <div>
              <div className="nv-sidebar-section-title" style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span>Walkthrough</span>
                <span>{model.viewedCount}/{model.totalSteps} viewed</span>
              </div>

              <button
                type="button"
                className={`nv-step-row ${isIntroActive ? 'current' : ''}`}
                onClick={() => {
                  scheduleOptimisticLoading('Opening intro…');
                  transport.sendIntent({ type: 'showIntro' });
                }}
                style={{ marginBottom: 6 }}
              >
                <HomeIcon />
                <span className="nv-step-title">Introduction &amp; coverage</span>
              </button>

              {filteredFlows.map(flow => {
                const isFlowCollapsed = !isFiltering && Boolean(currentCollapsedFlowMap[flow.id]);
                const viewedInFlow = flow.steps.filter(s => s.viewed).length;
                return (
                  <div key={flow.id} className="nv-flow-group">
                    <button
                      type="button"
                      className="nv-flow-heading nv-flow-heading-btn"
                      aria-expanded={!isFlowCollapsed}
                      title={`${flow.title} (${viewedInFlow}/${flow.steps.length} viewed)`}
                      onClick={() => toggleFlowCollapsed(flow.id)}
                    >
                      <ChevronDownIcon rotated={isFlowCollapsed} />
                      <span className="nv-flow-title-text">{flow.title}</span>
                      {flow.isSubflow && <span className="nv-pill">Subflow</span>}
                      <span className="nv-flow-count">
                        {viewedInFlow}/{flow.steps.length}
                      </span>
                    </button>
                    {!isFlowCollapsed &&
                      flow.steps.map(step => {
                        const color = colorByRepo.get(step.repo) ?? '#3b82f6';
                        const isStepCurrent = !isMapStage && step.isCurrent;
                        return (
                          <button
                            key={`${flow.id}:${step.occurrenceIndex}:${step.repo}:${step.guide}:${step.id}`}
                            type="button"
                            className={`nv-step-row ${isStepCurrent ? 'current' : ''}`}
                            aria-current={isStepCurrent ? 'step' : undefined}
                            title={`${step.title} (${step.repo})`}
                            onClick={() => {
                              scheduleOptimisticLoading(`Loading ${step.title}…`);
                              transport.sendIntent({
                                type: 'selectStep',
                                stepId: step.id,
                                flowId: flow.id,
                                occurrenceIndex: step.occurrenceIndex,
                                repo: step.repo,
                                guide: step.guide,
                              });
                            }}
                            aria-label={`${step.title}, repo ${step.repo}${step.isExternal ? ', external' : ''}${step.hasBranch ? ', decision branch' : ''}${step.isTerminal ? ', end' : ''}${step.updated ? ', updated' : ''}${step.viewed ? ', viewed' : ''}${isStepCurrent ? ', current step' : ''}`}
                          >
                            <span className="nv-dot" style={{ background: color }} />
                            {step.isExternal && (
                              <span style={{ color, fontWeight: 700 }} title={`External repo: ${step.repo}`}>↑</span>
                            )}
                            {step.hasBranch && <span title="Branching decision">⑂</span>}
                            <span className="nv-step-title">{step.title}</span>
                            {step.updated && <span className="nv-pill nv-pill-warn">Updated</span>}
                            {step.viewed && <span style={{ color: 'var(--nv-ok)', fontWeight: 700 }} aria-label="Viewed">✓</span>}
                          </button>
                        );
                      })}
                  </div>
                );
              })}

              <div className="nv-actions" style={{ marginTop: 10 }}>
                <button
                  type="button"
                  className={`nv-btn-ghost ${isChangedFilesActive ? 'nv-pill-ok' : ''}`}
                  onClick={() => transport.sendIntent({ type: 'showChangedFiles' })}
                >
                  Changed files
                </button>
                {!model.hasLocalWorkbench && (
                  <button
                    type="button"
                    className={`nv-btn-ghost ${!isMapStage && model.activeMode === 'test-locally' ? 'nv-pill-ok' : ''}`}
                    onClick={() => transport.sendIntent({ type: 'showTestLocally' })}
                  >
                    Test locally
                  </button>
                )}
                <button
                  type="button"
                  className={`nv-btn-ghost ${isMapStage ? 'nv-pill-ok' : ''}`}
                  onClick={() => transport.sendIntent({ type: 'openMap' })}
                >
                  Open map
                </button>
                {model.canRestoreCheckout && (
                  <button type="button" className="nv-btn-ghost" onClick={() => transport.sendIntent({ type: 'restorePreviousEnvironment' })}>
                    Restore checkout
                  </button>
                )}
                <button type="button" className="nv-btn-ghost" onClick={() => transport.sendIntent({ type: 'finishReview' })}>
                  Finish review
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </nav>
  );
}
