import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  HubSessionViewModel,
  SidebarViewModel,
  WalkthroughViewModel,
} from '@newview/engine/protocol';
import type { HubClientApi, HubDecisionResultItem, HubDecisionsQueryResult } from './HubApp.js';
import { useUiPreferences } from '../preferences.js';
import { SearchIcon, SpinnerIcon } from '../icons.js';

export type CommandPaletteTab = 'jump' | 'decisions';
type DecisionSearchMode = 'text' | 'path' | 'symbol' | 'tag';

interface QuickJumpItem {
  id: string;
  category: 'Steps' | 'Changed files' | 'Guides' | 'Spaces & Repos' | 'Actions';
  title: string;
  subtitle?: string;
  badge?: string;
  keywords: string;
  run: () => void;
}

function rankMatch(item: QuickJumpItem, queryLower: string): number {
  if (!queryLower) return 10;
  const titleLower = item.title.toLowerCase();
  const subLower = (item.subtitle ?? '').toLowerCase();
  const keyLower = item.keywords.toLowerCase();
  if (titleLower === queryLower) return 100;
  if (titleLower.startsWith(queryLower)) return 85;
  if (titleLower.includes(queryLower)) return 70;
  if (subLower.includes(queryLower)) return 50;
  if (keyLower.includes(queryLower)) return 35;
  // Subsequence fallback across title + subtitle
  const combined = `${titleLower} ${subLower}`;
  let qi = 0;
  for (let i = 0; i < combined.length && qi < queryLower.length; i++) {
    if (combined[i] === queryLower[qi]) qi++;
  }
  return qi === queryLower.length ? 20 : 0;
}

export function CommandPalette({
  api,
  session,
  initialTab,
  themePref,
  onClose,
  onSetStage,
  onToggleSidebar,
  onCycleTheme,
  onOpenYamlDrawer,
  onOpenShortcuts,
}: {
  api: HubClientApi;
  session: HubSessionViewModel | null;
  initialTab: CommandPaletteTab;
  themePref: 'system' | 'dark' | 'light';
  onClose: () => void;
  onSetStage: (stage: 'walkthrough' | 'map' | 'workbench') => void;
  onToggleSidebar: () => void;
  onCycleTheme: () => void;
  onOpenYamlDrawer: () => void;
  onOpenShortcuts: () => void;
}) {
  const { prefs, toggleWideMode, toggleWrapLines, cycleDefaultDiffStyle } = useUiPreferences();
  const [tab, setTab] = useState<CommandPaletteTab>(initialTab);
  const [jumpQuery, setJumpQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);

  const [sidebarModel, setSidebarModel] = useState<SidebarViewModel | null>(null);
  const [walkthroughModel, setWalkthroughModel] = useState<WalkthroughViewModel | null>(null);

  // Decisions tab state
  const [decisionMode, setDecisionMode] = useState<DecisionSearchMode>('text');
  const [decisionsQuery, setDecisionsQuery] = useState('');
  const [decisionsAllSpaces, setDecisionsAllSpaces] = useState(false);
  const [decisionsRepoPath, setDecisionsRepoPath] = useState('');
  const [decisionsLoading, setDecisionsLoading] = useState(false);
  const [decisionsResult, setDecisionsResult] = useState<HubDecisionsQueryResult | null>(null);
  const [decisionsError, setDecisionsError] = useState<string | null>(null);

  const modalRef = useRef<HTMLDivElement | null>(null);
  const jumpInputRef = useRef<HTMLInputElement | null>(null);
  const decisionInputRef = useRef<HTMLInputElement | null>(null);
  const decisionsSeqRef = useRef(0);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  // Focus trap & previousFocus restoration (WCAG 2.1.2: NEVER hijack Tab for tab-switching!)
  useEffect(() => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const onKeyDown = (ev: KeyboardEvent) => {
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
  }, []);

  // Auto-focus active tab input when switching tabs
  useEffect(() => {
    window.requestAnimationFrame(() => {
      if (tab === 'jump') jumpInputRef.current?.focus();
      else decisionInputRef.current?.focus();
    });
  }, [tab]);

  // Subscribe to cached sidebar & walkthrough state directly from scoped transports
  useEffect(() => {
    const unsubSidebar = api.sidebarTransport.subscribe(msg => {
      if (msg.type === 'sidebarState') {
        setSidebarModel(msg.model);
      }
    });
    const unsubWalkthrough = api.walkthroughTransport.subscribe(msg => {
      if (msg.type === 'walkthroughState' || msg.type === 'walkthroughEnrichment') {
        setWalkthroughModel(msg.model);
      } else if (msg.type === 'walkthroughEmpty') {
        setWalkthroughModel(null);
      }
    });
    return () => {
      unsubSidebar();
      unsubWalkthrough();
    };
  }, [api]);

  const spaces = session?.spaces ?? [];
  const activeSpace = useMemo(
    () => spaces.find(s => s.id === session?.activeSpaceId) ?? null,
    [spaces, session?.activeSpaceId],
  );
  const selectableRepos = useMemo(() => {
    if (!session) return [];
    if (decisionsAllSpaces || !activeSpace) return session.repos;
    const set = new Set(activeSpace.repoPaths);
    return session.repos.filter(r => set.has(r.path));
  }, [session, decisionsAllSpaces, activeSpace]);

  // Reset repo filter automatically whenever active space changes or selected repo is no longer in scope
  useEffect(() => {
    setDecisionsRepoPath('');
  }, [session?.activeSpaceId]);

  useEffect(() => {
    if (decisionsRepoPath && !selectableRepos.some(r => r.path === decisionsRepoPath)) {
      setDecisionsRepoPath('');
    }
  }, [decisionsRepoPath, selectableRepos]);

  const runDecisionsQuery = useCallback(
    async (
      mode: DecisionSearchMode,
      rawQuery: string,
      repoPath: string,
      allSpaces: boolean,
    ) => {
      const seq = ++decisionsSeqRef.current;
      setDecisionsLoading(true);
      setDecisionsError(null);
      const q = rawQuery.trim();
      try {
        const result = await api.queryDecisions({
          ...(q && mode === 'text' ? { text: q } : {}),
          ...(q && mode === 'path' ? { path: q } : {}),
          ...(q && mode === 'symbol' ? { symbol: q } : {}),
          ...(q && mode === 'tag' ? { tag: q } : {}),
          ...(repoPath ? { repoPath } : {}),
          allSpaces,
          limit: 50,
        });
        if (seq !== decisionsSeqRef.current || result.cancelled) return;
        setDecisionsResult(result);
      } catch (err) {
        if (seq !== decisionsSeqRef.current) return;
        setDecisionsError(err instanceof Error ? err.message : String(err));
      } finally {
        if (seq === decisionsSeqRef.current) {
          setDecisionsLoading(false);
        }
      }
    },
    [api],
  );

  useEffect(() => {
    if (tab !== 'decisions') return;
    const handle = window.setTimeout(() => {
      void runDecisionsQuery(decisionMode, decisionsQuery, decisionsRepoPath, decisionsAllSpaces);
    }, 150);
    return () => window.clearTimeout(handle);
  }, [tab, decisionMode, decisionsQuery, decisionsRepoPath, decisionsAllSpaces, runDecisionsQuery]);

  // Build Quick Jump candidate list
  const quickJumpItems = useMemo<QuickJumpItem[]>(() => {
    const items: QuickJumpItem[] = [];
    const hasActiveGuide = Boolean(sidebarModel?.activeGuideId);

    // 1. Steps in active walkthrough
    if (sidebarModel && !sidebarModel.loadingMessage) {
      for (const flow of sidebarModel.flows) {
        for (const step of flow.steps) {
          items.push({
            id: `step:${flow.id}:${step.occurrenceIndex}:${step.repo}:${step.guide}:${step.id}`,
            category: 'Steps',
            title: step.title,
            subtitle: `${flow.title} · ${step.repo}`,
            badge: step.isCurrent ? 'Current' : step.viewed ? 'Viewed' : undefined,
            keywords: `${step.id} ${step.repo} ${flow.title}`,
            run: () => {
              onSetStage('walkthrough');
              api.walkthroughTransport.sendIntent({
                type: 'selectStep',
                stepId: step.id,
                flowId: flow.id,
                occurrenceIndex: step.occurrenceIndex,
                repo: step.repo,
                guide: step.guide,
              });
              onClose();
            },
          });
        }
      }
    }

    // 2. Changed files (strictly guarded against stale mid-load walkthroughModel!)
    const wtMatchesActiveSidebar = Boolean(
      walkthroughModel &&
        sidebarModel?.activeGuideId &&
        walkthroughModel.guideId === sidebarModel.activeGuideId &&
        !sidebarModel.loadingMessage,
    );
    if (wtMatchesActiveSidebar && walkthroughModel?.changedFiles) {
      for (const cf of walkthroughModel.changedFiles) {
        if (cf.isGuideFile) continue;
        items.push({
          id: `file:${cf.repo}:${cf.path}`,
          category: 'Changed files',
          title: cf.path,
          subtitle: `${cf.repo} · ${cf.change} (+${cf.addedLines} -${cf.removedLines})`,
          badge: cf.coverageStatus,
          keywords: `${cf.repo} ${cf.path} ${cf.beforePath ?? ''} ${cf.coverageStatus}`,
          run: () => {
            // Approved UX decision #4: open directly in Full-File Diff Modal so Escape returns to current step!
            api.walkthroughTransport.sendIntent({
              type: 'openChangedFileDiff',
              repo: cf.repo,
              path: cf.path,
            });
            onClose();
          },
        });
      }
    }

    // 3. Guides in active space
    if (sidebarModel) {
      for (const g of sidebarModel.guides) {
        const fileName = g.path.split(/[\\/]/).pop() ?? g.path;
        items.push({
          id: `guide:${g.workspaceRoot ?? ''}:${g.path}`,
          category: 'Guides',
          title: g.title,
          subtitle: `${fileName}${g.workspaceLabel ? ` · ${g.workspaceLabel}` : ''}`,
          badge: g.isActive ? 'Active' : g.isNew ? 'New' : undefined,
          keywords: `${g.id} ${fileName} ${g.workspaceLabel ?? ''}`,
          run: () => {
            onSetStage('walkthrough');
            api.sidebarTransport.sendIntent({
              type: 'selectGuide',
              path: g.path,
              workspaceRoot: g.workspaceRoot,
            });
            onClose();
          },
        });
      }
    }

    // 4. Spaces & Repos
    for (const sp of spaces) {
      items.push({
        id: `space:${sp.id}`,
        category: 'Spaces & Repos',
        title: `Space: ${sp.name}`,
        subtitle: sp.currentBranch ? `${sp.currentBranch} · ${sp.guideCount} guides` : `${sp.repoPaths.length} repos · ${sp.guideCount} guides`,
        badge: sp.id === session?.activeSpaceId ? 'Active' : undefined,
        keywords: `${sp.name} ${sp.currentBranch ?? ''} space`,
        run: () => {
          api.hubTransport.sendIntent({ type: 'selectProjectSpace', spaceId: sp.id });
          onClose();
        },
      });
    }
    if (sidebarModel?.activeSpaceRepos && sidebarModel.activeSpaceRepos.length > 1) {
      for (const repo of sidebarModel.activeSpaceRepos) {
        items.push({
          id: `repo:${repo.path}`,
          category: 'Spaces & Repos',
          title: `Repo: ${repo.label}`,
          subtitle: repo.path,
          badge: repo.active ? 'Active' : undefined,
          keywords: `${repo.label} ${repo.path} repo`,
          run: () => {
            api.sidebarTransport.sendIntent({ type: 'selectWorkspaceRepo', path: repo.path });
            onClose();
          },
        });
      }
    }

    // 5. Actions (all settings + navigation actions accessible via Ctrl+K!)
    items.push({
      id: 'act:toggle-sidebar',
      category: 'Actions',
      title: 'Toggle sidebar',
      subtitle: 'Show or hide the left navigation sidebar',
      badge: 'b',
      keywords: 'sidebar collapse hide show panel',
      run: () => {
        onToggleSidebar();
        onClose();
      },
    });
    items.push({
      id: 'act:toggle-wide',
      category: 'Actions',
      title: prefs.wideMode ? 'Disable wide reading mode' : 'Enable wide reading mode',
      subtitle: 'Expand walkthrough content width for split diffs',
      badge: 'w',
      keywords: 'wide width layout split diff',
      run: () => {
        toggleWideMode();
        onClose();
      },
    });
    items.push({
      id: 'act:toggle-wrap',
      category: 'Actions',
      title: prefs.wrapLines ? 'Disable wrap long lines' : 'Enable wrap long lines',
      subtitle: 'Toggle line wrapping inside diff cards',
      keywords: 'wrap lines overflow code diff',
      run: () => {
        toggleWrapLines();
        onClose();
      },
    });
    items.push({
      id: 'act:cycle-diff-style',
      category: 'Actions',
      title: `Switch default diff layout (currently: ${prefs.defaultDiffStyle})`,
      subtitle: 'Cycle Auto → Split → Unified',
      keywords: 'diff split unified layout auto',
      run: () => {
        cycleDefaultDiffStyle();
        onClose();
      },
    });
    items.push({
      id: 'act:cycle-theme',
      category: 'Actions',
      title: `Switch color theme (currently: ${themePref})`,
      subtitle: 'Cycle System → Dark → Light',
      keywords: 'theme dark light system appearance color',
      run: () => {
        onCycleTheme();
        onClose();
      },
    });
    if (hasActiveGuide) {
      items.push({
        id: 'act:open-map',
        category: 'Actions',
        title: 'Open Walkthrough / Architecture map',
        subtitle: 'Switch to the visual flow & architecture map',
        badge: 'm',
        keywords: 'map architecture graph flow',
        run: () => {
          api.walkthroughTransport.sendIntent({ type: 'openMap', tab: 'walkthrough' });
          onClose();
        },
      });
      items.push({
        id: 'act:open-changed-files',
        category: 'Actions',
        title: 'Open Changed files view',
        subtitle: 'Browse all modified files in this walkthrough',
        badge: 'f',
        keywords: 'changed files tree flat diff',
        run: () => {
          onSetStage('walkthrough');
          api.walkthroughTransport.sendIntent({ type: 'showChangedFiles' });
          onClose();
        },
      });
      items.push({
        id: 'act:open-yaml',
        category: 'Actions',
        title: 'Open YAML source drawer',
        subtitle: 'Inspect walkthrough .newview.yaml source & diagnostics',
        badge: 'y',
        keywords: 'yaml source drawer diagnostics',
        run: () => {
          onClose();
          onOpenYamlDrawer();
        },
      });
    }
    if (sidebarModel?.hasLocalWorkbench) {
      items.push({
        id: 'act:open-workbench',
        category: 'Actions',
        title: 'Open Local workbench',
        subtitle: 'Run repository workbench actions, pack/install CLI, or restart Hub',
        keywords: 'workbench test locally pack install restart',
        run: () => {
          api.walkthroughTransport.sendIntent({ type: 'showTestLocally' });
          onClose();
        },
      });
    }
    items.push({
      id: 'act:clear-cache',
      category: 'Actions',
      title: 'Clear walkthrough cache',
      subtitle: 'Clear Hub disk and worker memory caches and re-verify',
      keywords: 'clear cache refresh reload',
      run: () => {
        api.hubTransport.sendIntent({ type: 'clearWalkthroughCache' });
        onClose();
      },
    });
    items.push({
      id: 'act:shortcuts',
      category: 'Actions',
      title: 'Show keyboard shortcuts',
      subtitle: 'View all Newview Hub navigation & reading shortcuts',
      badge: '?',
      keywords: 'keyboard shortcuts help keys',
      run: () => {
        onClose();
        onOpenShortcuts();
      },
    });

    return items;
  }, [
    sidebarModel,
    walkthroughModel,
    spaces,
    session?.activeSpaceId,
    prefs.wideMode,
    prefs.wrapLines,
    prefs.defaultDiffStyle,
    themePref,
    api,
    onClose,
    onSetStage,
    onToggleSidebar,
    toggleWideMode,
    toggleWrapLines,
    cycleDefaultDiffStyle,
    onCycleTheme,
    onOpenYamlDrawer,
    onOpenShortcuts,
  ]);

  const filteredJumpItems = useMemo(() => {
    const q = jumpQuery.trim().toLowerCase();
    const ranked = quickJumpItems
      .map((item, idx) => ({ item, score: rankMatch(item, q), idx }))
      .filter(entry => entry.score > 0);
    if (q) {
      ranked.sort((a, b) => b.score - a.score || a.idx - b.idx);
    }
    return ranked.slice(0, 40).map(r => r.item);
  }, [quickJumpItems, jumpQuery]);

  useEffect(() => {
    setActiveIndex(0);
  }, [jumpQuery, tab]);

  useEffect(() => {
    if (tab !== 'jump') return;
    const active = filteredJumpItems[activeIndex];
    if (!active) return;
    const el = document.getElementById(`nv-cp-opt-${activeIndex}`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, filteredJumpItems, tab]);

  const handleOpenDecision = (item: HubDecisionResultItem, jumpToStep: boolean) => {
    if (!item.guidePath) return;
    onSetStage('walkthrough');
    api.sidebarTransport.sendIntent({
      type: 'selectGuide',
      path: item.guidePath,
      ...(item.workspaceRoot ? { workspaceRoot: item.workspaceRoot } : {}),
      ...(jumpToStep && item.stepId ? { initialStepId: item.stepId } : {}),
    });
    onClose();
  };

  const decisionPlaceholder =
    decisionMode === 'path'
      ? 'Filter by file path (e.g. packages/cli/src/hub/server.ts)…'
      : decisionMode === 'symbol'
        ? 'Filter by symbol name (e.g. startHubServer)…'
        : decisionMode === 'tag'
          ? 'Filter by guide or step tag (e.g. security)…'
          : 'Search decision titles, reasons, steps…';

  return (
    <div
      className="nv-modal-backdrop nv-z-palette"
      role="dialog"
      aria-modal="true"
      aria-label="Command palette and decisions search"
      onClick={e => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="nv-modal nv-palette-modal" ref={modalRef} style={{ maxWidth: 780 }}>
        <div className="nv-modal-head">
          <div
            className="nv-palette-tabs"
            role="tablist"
            aria-label="Command palette sections"
            onKeyDown={e => {
              if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
                e.preventDefault();
                setTab(prev => (prev === 'jump' ? 'decisions' : 'jump'));
              }
            }}
          >
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'jump'}
              className={`nv-chip ${tab === 'jump' ? 'active' : ''}`}
              onClick={() => setTab('jump')}
            >
              Quick Jump
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'decisions'}
              className={`nv-chip ${tab === 'decisions' ? 'active' : ''}`}
              onClick={() => setTab('decisions')}
            >
              Decisions &amp; History
            </button>
          </div>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            {tab === 'decisions' && (
              <button
                type="button"
                className="nv-btn nv-btn-secondary"
                onClick={() =>
                  api.hubTransport.sendIntent({
                    type: 'buildIndex',
                    repoPath: session?.activeRepoPath ?? undefined,
                  })
                }
              >
                Build / Refresh Index
              </button>
            )}
            <button type="button" className="nv-btn nv-btn-secondary" onClick={onClose}>
              Close
            </button>
          </div>
        </div>

        {tab === 'jump' ? (
          <div className="nv-modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div className="nv-palette-input-wrap">
              <SearchIcon size={14} />
              <input
                ref={jumpInputRef}
                type="text"
                role="combobox"
                aria-expanded="true"
                aria-controls="nv-cp-listbox"
                aria-activedescendant={
                  filteredJumpItems[activeIndex] ? `nv-cp-opt-${activeIndex}` : undefined
                }
                aria-label="Quick jump to steps, changed files, guides, spaces, or actions"
                className="nv-palette-input"
                placeholder="Jump to step, changed file, guide, space, or action…"
                value={jumpQuery}
                onChange={e => setJumpQuery(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setActiveIndex(i => (filteredJumpItems.length > 0 ? (i + 1) % filteredJumpItems.length : 0));
                  } else if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setActiveIndex(i =>
                      filteredJumpItems.length > 0
                        ? (i - 1 + filteredJumpItems.length) % filteredJumpItems.length
                        : 0,
                    );
                  } else if (e.key === 'Enter') {
                    const selected = filteredJumpItems[activeIndex];
                    if (selected) {
                      e.preventDefault();
                      selected.run();
                    }
                  }
                }}
              />
            </div>

            {filteredJumpItems.length === 0 ? (
              <div style={{ padding: '12px 4px', color: 'var(--nv-muted)', fontSize: 12.5 }}>
                No matching steps, files, guides, or actions. Switch to{' '}
                <button
                  type="button"
                  className="nv-btn-ghost"
                  onClick={() => {
                    setDecisionsQuery(jumpQuery);
                    setTab('decisions');
                  }}
                >
                  Decisions &amp; History
                </button>{' '}
                to search indexed PR history.
              </div>
            ) : (
              <div id="nv-cp-listbox" role="listbox" className="nv-palette-list">
                {filteredJumpItems.map((item, idx) => {
                  const prevCat = idx > 0 ? filteredJumpItems[idx - 1].category : null;
                  const showHeading = !jumpQuery.trim() && item.category !== prevCat;
                  const isActive = idx === activeIndex;
                  return (
                    <React.Fragment key={item.id}>
                      {showHeading && (
                        <div className="nv-palette-group-label">{item.category}</div>
                      )}
                      <button
                        id={`nv-cp-opt-${idx}`}
                        type="button"
                        role="option"
                        aria-selected={isActive}
                        className={`nv-palette-row ${isActive ? 'active' : ''}`}
                        onMouseEnter={() => setActiveIndex(idx)}
                        onClick={() => item.run()}
                      >
                        <div className="nv-palette-row-main">
                          <span className="nv-palette-row-title">{item.title}</span>
                          {item.subtitle && (
                            <span className="nv-palette-row-sub">{item.subtitle}</span>
                          )}
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                          {jumpQuery.trim() && <span className="nv-pill">{item.category}</span>}
                          {item.badge && <span className="nv-pill">{item.badge}</span>}
                        </div>
                      </button>
                    </React.Fragment>
                  );
                })}
              </div>
            )}
          </div>
        ) : (
          <div className="nv-modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <select
                className="nv-select"
                aria-label="Decisions search mode"
                value={decisionMode}
                onChange={e => setDecisionMode(e.target.value as DecisionSearchMode)}
              >
                <option value="text">Text</option>
                <option value="path">File path</option>
                <option value="symbol">Symbol</option>
                <option value="tag">Tag</option>
              </select>
              <input
                ref={decisionInputRef}
                type="search"
                className="nv-select"
                style={{ flex: 1, minWidth: 200, padding: '6px 10px' }}
                placeholder={decisionPlaceholder}
                value={decisionsQuery}
                onChange={e => setDecisionsQuery(e.target.value)}
              />
              {spaces.length > 1 && (
                <label
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                    fontSize: 12,
                    cursor: 'pointer',
                    userSelect: 'none',
                  }}
                >
                  <input
                    type="checkbox"
                    checked={decisionsAllSpaces}
                    onChange={e => {
                      setDecisionsAllSpaces(e.target.checked);
                      setDecisionsRepoPath('');
                    }}
                  />
                  <span>All spaces</span>
                </label>
              )}
              {selectableRepos.length > 1 && (
                <select
                  className="nv-select"
                  aria-label="Filter decisions by repository"
                  value={decisionsRepoPath}
                  onChange={e => setDecisionsRepoPath(e.target.value)}
                >
                  <option value="">{decisionsAllSpaces ? 'All repos' : 'All space repos'}</option>
                  {selectableRepos.map(r => (
                    <option key={r.path} value={r.path}>
                      {r.label}
                    </option>
                  ))}
                </select>
              )}
            </div>

            {decisionsLoading && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5 }}>
                <SpinnerIcon size={14} />
                <span>Querying history index…</span>
              </div>
            )}
            {decisionsError && <div className="nv-banner err">{decisionsError}</div>}
            {decisionsResult?.notice && <div className="nv-banner info">{decisionsResult.notice}</div>}

            {decisionsResult && decisionsResult.items.length === 0 && !decisionsLoading && decisionsQuery.trim() && (
              <div style={{ color: 'var(--nv-muted)', fontSize: 12.5 }}>
                No matching decisions found in{' '}
                {decisionsAllSpaces
                  ? 'any open space'
                  : activeSpace
                    ? `space "${activeSpace.name}"`
                    : 'this repository'}.
              </div>
            )}

            {decisionsResult && decisionsResult.items.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {decisionsResult.items.map(item => {
                  const safePrUrl =
                    item.prUrl && /^https?:\/\/[^\s]+$/i.test(item.prUrl) ? item.prUrl : undefined;
                  const isDifferentSpace = Boolean(
                    item.spaceName && activeSpace && item.spaceName !== activeSpace.name,
                  );
                  return (
                    <div
                      key={`${item.workspaceRoot ?? ''}:${item.repo}:${item.guideId}:${item.stepId ?? ''}:${item.id}`}
                      style={{
                        padding: 10,
                        border: '1px solid var(--nv-border)',
                        borderRadius: 'var(--nv-radius)',
                        background: 'var(--nv-subtle)',
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                        <strong>{item.title}</strong>
                        <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', alignItems: 'center' }}>
                          {isDifferentSpace && (
                            <span className="nv-pill nv-pill-warn">Space: {item.spaceName}</span>
                          )}
                          <span className="nv-pill">
                            {item.repo}/{item.guideId}
                            {item.prNumber ? ` · PR #${item.prNumber}` : ''}
                          </span>
                          {item.basis && <span className="nv-pill">{item.basis}</span>}
                          {item.resolution && item.resolution !== 'verified' && (
                            <span className="nv-pill nv-pill-warn">{item.resolution}</span>
                          )}
                        </div>
                      </div>
                      {item.path && (
                        <div style={{ marginTop: 4, fontSize: 11.5, color: 'var(--nv-muted)', fontFamily: 'var(--nv-font-mono)' }}>
                          {item.path}
                          {item.line ? `:${item.line}` : ''}
                        </div>
                      )}
                      {item.reason && (
                        <p style={{ margin: '6px 0 0', fontSize: 12.5, lineHeight: 1.5 }}>{item.reason}</p>
                      )}
                      {item.edges && item.edges.length > 0 && (
                        <div style={{ marginTop: 6, display: 'flex', gap: 6, flexWrap: 'wrap', fontSize: 11.5 }}>
                          {item.edges.map((edge, eIdx) => (
                            <span key={eIdx} className="nv-pill">
                              {edge.kind} {edge.repo}/{edge.guide}
                            </span>
                          ))}
                        </div>
                      )}
                      <div style={{ marginTop: 8, display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                        {item.guidePath && item.stepId ? (
                          <button
                            type="button"
                            className="nv-btn nv-btn-secondary"
                            onClick={() => handleOpenDecision(item, true)}
                          >
                            Open step ({item.stepId})
                          </button>
                        ) : item.guidePath ? (
                          <button
                            type="button"
                            className="nv-btn nv-btn-secondary"
                            onClick={() => handleOpenDecision(item, false)}
                          >
                            Open walkthrough
                          </button>
                        ) : safePrUrl ? (
                          <a
                            className="nv-btn nv-btn-secondary nv-link-btn"
                            href={safePrUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            Open PR
                          </a>
                        ) : (
                          <span style={{ fontSize: 11.5, color: 'var(--nv-muted)' }}>
                            Not in current checkout
                          </span>
                        )}
                        {item.guidePath && safePrUrl && (
                          <a
                            className="nv-btn-ghost nv-link-btn"
                            href={safePrUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            Open PR
                          </a>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
