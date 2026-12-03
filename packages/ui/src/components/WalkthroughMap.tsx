import React, { useMemo, useState } from 'react';
import type { RepoLegendEntry, WalkthroughMapGraph, WalkthroughMapNode } from '@newview/engine/protocol';
import { useHostTransport } from '../transport.js';
import { ChevronDownIcon } from '../icons.js';

type MapFilter = 'all' | 'pending' | 'branches';

export function WalkthroughMap({
  graph,
  repoLegend,
  onNavigate,
}: {
  graph: WalkthroughMapGraph;
  repoLegend: RepoLegendEntry[];
  onNavigate?: (label: string) => void;
}) {
  const transport = useHostTransport();
  const [filter, setFilter] = useState<MapFilter>('all');
  const [compact, setCompact] = useState(false);
  const [collapsedFlows, setCollapsedFlows] = useState<Record<string, boolean>>({});

  const colorByRepo = useMemo(
    () => new Map(repoLegend.map(r => [r.alias, r.color])),
    [repoLegend],
  );

  const nodeById = useMemo(
    () => new Map(graph.nodes.map(n => [n.id, n])),
    [graph.nodes],
  );

  const flowGroups = useMemo(() => {
    const byFlow = new Map<string, WalkthroughMapNode[]>();
    for (const node of graph.nodes) {
      const list = byFlow.get(node.flowId) ?? [];
      list.push(node);
      byFlow.set(node.flowId, list);
    }
    return graph.flows.map((flow, idx) => {
      const allNodes = byFlow.get(flow.id) ?? [];
      const primaryNodes = allNodes.filter(n => !n.isOutcomeNode);
      const outcomeNodesByRow = new Map<number, WalkthroughMapNode[]>();
      for (const n of allNodes) {
        if (n.isOutcomeNode) {
          const list = outcomeNodesByRow.get(n.row) ?? [];
          list.push(n);
          outcomeNodesByRow.set(n.row, list);
        }
      }
      for (const list of outcomeNodesByRow.values()) {
        list.sort((a, b) => a.lane - b.lane);
      }

      const filteredPrimary = primaryNodes.filter(n => {
        if (filter === 'pending') return !n.viewed;
        if (filter === 'branches') return n.hasBranch || n.isTerminal || n.lane > 0;
        return true;
      });
      return {
        index: idx + 1,
        ...flow,
        primaryNodes: filteredPrimary,
        outcomeNodesByRow,
      };
    });
  }, [graph, filter]);

  const anyBranches = useMemo(
    () => graph.nodes.some(n => n.hasBranch || n.isTerminal || n.lane > 0),
    [graph.nodes],
  );

  const allCollapsed =
    flowGroups.length > 0 && flowGroups.every(fg => Boolean(collapsedFlows[fg.id]));

  const toggleAllFlows = () => {
    if (allCollapsed) {
      setCollapsedFlows({});
    } else {
      const next: Record<string, boolean> = {};
      for (const fg of flowGroups) next[fg.id] = true;
      setCollapsedFlows(next);
    }
  };

  if (graph.nodes.length === 0) {
    return (
      <div style={{ padding: 12, color: 'var(--nv-muted)', fontSize: 12.5 }}>
        No walkthrough steps found in this guide.
      </div>
    );
  }

  return (
    <div className="nv-map-container" role="region" aria-label="Walkthrough flow map">
      <div className="nv-map-toolbar">
        <div className="nv-actions" role="group" aria-label="Filter steps">
          <button
            className={`nv-chip ${filter === 'all' ? 'active' : ''}`}
            onClick={() => setFilter('all')}
          >
            All ({graph.nodes.filter(n => !n.isOutcomeNode).length})
          </button>
          <button
            className={`nv-chip ${filter === 'pending' ? 'active' : ''}`}
            onClick={() => setFilter('pending')}
          >
            Unviewed ({graph.nodes.filter(n => !n.isOutcomeNode && !n.viewed).length})
          </button>
          {anyBranches && (
            <button
              className={`nv-chip ${filter === 'branches' ? 'active' : ''}`}
              onClick={() => setFilter('branches')}
            >
              Branches &amp; outcomes
            </button>
          )}
        </div>

        <div className="nv-actions">
          <button className="nv-btn-ghost" onClick={() => setCompact(c => !c)}>
            {compact ? 'Detailed view' : 'Compact view'}
          </button>
          {flowGroups.length > 1 && (
            <button className="nv-btn-ghost" onClick={toggleAllFlows}>
              {allCollapsed ? 'Expand flows' : 'Collapse flows'}
            </button>
          )}
        </div>
      </div>

      <div className="nv-flow-cards">
        {flowGroups.map(fg => {
          const isCollapsed = Boolean(collapsedFlows[fg.id]);
          const pct = fg.stepCount > 0 ? Math.round((fg.viewedCount / fg.stepCount) * 100) : 0;

          return (
            <section key={fg.id} className="nv-flow-card">
              <button
                className="nv-flow-card-head"
                onClick={() =>
                  setCollapsedFlows(prev => ({ ...prev, [fg.id]: !prev[fg.id] }))
                }
                aria-expanded={!isCollapsed}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <ChevronDownIcon rotated={isCollapsed} />
                  <span className="nv-flow-num">Flow {fg.index}</span>
                  <strong>{fg.title}</strong>
                </div>
                <div className="nv-actions" style={{ fontSize: 11.5, color: 'var(--nv-muted)' }}>
                  <span>
                    {fg.viewedCount}/{fg.stepCount} viewed
                  </span>
                  <span className="nv-mini-bar" aria-hidden="true">
                    <span className="nv-mini-bar-fill" style={{ width: `${pct}%` }} />
                  </span>
                </div>
              </button>

              {!isCollapsed && (
                <div className="nv-spine-list">
                  {fg.primaryNodes.length === 0 ? (
                    <div style={{ padding: '6px 12px', color: 'var(--nv-muted)', fontSize: 12 }}>
                      No steps match the current filter in this flow.
                    </div>
                  ) : (
                    fg.primaryNodes.map((node, sIdx) => {
                      const color = colorByRepo.get(node.repo) ?? '#3b82f6';
                      const outcomes = fg.outcomeNodesByRow.get(node.row) ?? [];
                      const isLast = sIdx === fg.primaryNodes.length - 1;
                      const incomingBranches = graph.edges.filter(e => e.to === node.id && e.kind === 'branch' && e.label);
                      const incomingBranchLabel = incomingBranches.length > 0
                        ? [...new Set(incomingBranches.map(e => e.label!))].join(' / ')
                        : undefined;
                      const outgoingRejoins = graph.edges.filter(e => e.from === node.id && e.kind === 'rejoin');
                      const outgoingExplicitSkip = graph.edges.find(
                        e =>
                          e.from === node.id &&
                          e.kind === 'spine' &&
                          sIdx + 1 < fg.primaryNodes.length &&
                          e.to !== fg.primaryNodes[sIdx + 1].id,
                      );

                      return (
                        <div key={node.id} className="nv-spine-row">
                          <div className="nv-spine-rail" aria-hidden="true">
                            <span
                              className={`nv-spine-badge ${node.viewed ? 'viewed' : ''} ${node.isCurrent ? 'current' : ''}`}
                              style={{ borderColor: node.viewed ? 'var(--nv-ok)' : color }}
                            >
                              {node.viewed ? '✓' : node.stepNumber}
                            </span>
                            {!isLast && <span className="nv-spine-line" />}
                          </div>

                          <div
                            className="nv-spine-content"
                            style={node.lane > 0 ? { paddingLeft: Math.min(node.lane * 22, 66) } : undefined}
                          >
                            {incomingBranchLabel && (
                              <span className="nv-branch-cond">↳ when: {incomingBranchLabel}</span>
                            )}
                            <button
                              className={`nv-map-step-card ${node.isCurrent ? 'current' : ''} ${compact ? 'compact' : ''}`}
                              aria-current={node.isCurrent ? 'step' : undefined}
                              onClick={() => {
                                onNavigate?.(`Loading "${node.title}"…`);
                                transport.sendIntent({
                                  type: 'selectStep',
                                  stepId: node.stepId,
                                  flowId: node.flowId,
                                  occurrenceIndex: node.occurrenceIndex,
                                  repo: node.repo,
                                  guide: node.guide,
                                  pushReturn: true,
                                });
                              }}
                              aria-label={`Step ${node.stepNumber}: ${node.title}, repo ${node.repo}${node.isExternal ? ', external' : ''}${node.hasBranch ? ', decision branch' : ''}${node.isTerminal ? ', end' : ''}${node.updated ? ', updated' : ''}${node.viewed ? ', viewed' : ''}${node.isCurrent ? ', current step' : ''}`}
                            >
                              <div className="nv-map-step-main">
                                <span className="nv-dot" style={{ background: color }} />
                                {node.isExternal && (
                                  <span style={{ color, fontWeight: 700 }} aria-label="External repo">
                                    ↑
                                  </span>
                                )}
                                {node.hasBranch && <span className="nv-pill">⑂ Branch</span>}
                                <span className="nv-map-step-title">{node.title}</span>
                                {node.updated && <span className="nv-pill nv-pill-warn">Updated</span>}
                                {node.isTerminal && <span className="nv-pill nv-pill-ok">End</span>}
                              </div>

                              {!compact && (
                                <div className="nv-map-step-meta">
                                  <span>{node.repo}</span>
                                  {node.fileCount > 0 && (
                                    <span>· {node.fileCount} {node.fileCount === 1 ? 'block' : 'blocks'}</span>
                                  )}
                                  {node.testCount > 0 && (
                                    <span>· {node.testCount} {node.testCount === 1 ? 'test' : 'tests'}</span>
                                  )}
                                </div>
                              )}
                            </button>

                            {outcomes.length > 0 && (
                              <div className="nv-branch-lanes">
                                {outcomes.map(bn => {
                                  const edge = graph.edges.find(e => e.to === bn.id);
                                  return (
                                    <div key={bn.id} className="nv-branch-lane-item">
                                      {edge?.label && (
                                        <span className="nv-branch-cond">↳ when: {edge.label}</span>
                                      )}
                                      <span className="nv-map-outcome-chip" role="note">
                                        Outcome: {bn.title}
                                      </span>
                                    </div>
                                  );
                                })}
                              </div>
                            )}

                            {/* NV3-11: Explicitly render rejoin and explicit-skip transitions */}
                            {outgoingRejoins.map((re, rIdx) => {
                              const target = nodeById.get(re.to);
                              if (!target) return null;
                              return (
                                <button
                                  key={`${re.from}-${re.to}-${rIdx}`}
                                  className="nv-btn-ghost"
                                  style={{ alignSelf: 'flex-start', fontSize: 11.5 }}
                                  onClick={() =>
                                    transport.sendIntent({
                                      type: 'selectStep',
                                      stepId: target.stepId,
                                      flowId: target.flowId,
                                      occurrenceIndex: target.occurrenceIndex,
                                      repo: target.repo,
                                      guide: target.guide,
                                      pushReturn: true,
                                    })
                                  }
                                >
                                  ↪ Rejoins: {target.title}
                                </button>
                              );
                            })}
                            {outgoingExplicitSkip && nodeById.get(outgoingExplicitSkip.to) && (
                              <button
                                className="nv-btn-ghost"
                                style={{ alignSelf: 'flex-start', fontSize: 11.5 }}
                                onClick={() => {
                                  const target = nodeById.get(outgoingExplicitSkip.to)!;
                                  transport.sendIntent({
                                    type: 'selectStep',
                                    stepId: target.stepId,
                                    flowId: target.flowId,
                                    occurrenceIndex: target.occurrenceIndex,
                                    repo: target.repo,
                                    guide: target.guide,
                                    pushReturn: true,
                                  });
                                }}
                              >
                                → Continues to: {nodeById.get(outgoingExplicitSkip.to)!.title}
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
}
