import React from 'react';
import type {
  ManualExclusionSummary,
  SignalDismissalSummary,
  SignalEvaluationSummary,
} from '@newview/core';
import { useHostTransport } from '../transport.js';

function formatRequirementSummary(req: SignalEvaluationSummary['require']): string {
  const parts: string[] = [];
  if (req.section) parts.push(`section "${req.section}"`);
  if (req.scenarioTag) {
    parts.push(
      `scenario tagged "${req.scenarioTag}"${req.fields?.length ? ` (${req.fields.join(', ')})` : ''}`,
    );
  }
  if (req.evidenceKind) parts.push(`evidence kind "${req.evidenceKind}"`);
  return parts.length > 0 ? `Requires ${parts.join(' + ')}` : 'Policy check';
}

function statusPillClass(status: string): string {
  if (status === 'satisfied' || status === 'valid' || status === 'dismissed') return 'nv-pill-ok';
  if (status === 'unsatisfied' || status === 'forbidden' || status === 'unknown-rule' || status === 'path-mismatch') {
    return 'nv-pill-err';
  }
  if (status === 'stale' || status === 'unresolved' || status === 'orphan') return 'nv-pill-warn';
  return '';
}

function formatRefTarget(ref: SignalDismissalSummary['ref']): string {
  return typeof ref === 'string' ? ref : `${ref.repo}/${ref.guide}#${ref.ref}`;
}

export function SignalsPanel({
  signals,
  signalDismissals,
  manualExclusions,
  activeRepo,
  activeGuideId,
  canAuthorEdits,
  section,
}: {
  signals: SignalEvaluationSummary[];
  signalDismissals: SignalDismissalSummary[];
  manualExclusions: ManualExclusionSummary[];
  activeRepo: string;
  activeGuideId: string | null;
  canAuthorEdits: boolean;
  section: 'signals' | 'dismissals';
}) {
  const transport = useHostTransport();

  if (section === 'signals') {
    if (signals.length === 0) {
      return (
        <div style={{ marginTop: 10, fontSize: 12.5, color: 'var(--nv-muted)' }}>
          No policy signal rules are active for this walkthrough.
        </div>
      );
    }

    return (
      <div className="nv-panel-stack" aria-label="Policy signals">
        {signals.map(sig => {
          const isSibling = sig.repo !== activeRepo || sig.guide !== activeGuideId;
          const canDismissRule = Boolean(
            sig.signalId && sig.allowDismissal && canAuthorEdits && !isSibling,
          );
          return (
            <div key={`${sig.repo}:${sig.guide}:${sig.ruleId}`} className="nv-signal-card">
              <div className="nv-signal-head">
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <strong>{sig.ruleId}</strong>
                  {sig.signalId && <span className="nv-pill">signal: {sig.signalId}</span>}
                  <span className="nv-pill">{sig.ruleOrigin}</span>
                  <span className="nv-pill">{sig.severity}</span>
                  <span className={`nv-pill ${statusPillClass(sig.status)}`}>{sig.status}</span>
                  {isSibling && <span className="nv-pill">{sig.repo}/{sig.guide}</span>}
                </div>
                {isSibling && (
                  <button
                    type="button"
                    className="nv-btn-ghost"
                    onClick={() =>
                      transport.sendIntent({ type: 'openSiblingGuide', repo: sig.repo, guide: sig.guide })
                    }
                  >
                    Open sibling guide
                  </button>
                )}
              </div>

              <div style={{ fontSize: 12, color: 'var(--nv-muted)' }}>
                {formatRequirementSummary(sig.require)}
                {sig.totalOccurrences > 0
                  ? ` · ${sig.undismissedCount} active / ${sig.totalOccurrences} total occurrence${sig.totalOccurrences === 1 ? '' : 's'}`
                  : sig.signalId
                    ? ' · 0 matching occurrences in this diff'
                    : ''}
              </div>

              {sig.occurrences.length > 0 && (
                <div className="nv-occ-list">
                  {sig.occurrences.map((occ, oi) => (
                    <div key={`${occ.path}:${occ.side ?? ''}:${occ.line ?? 0}:${occ.event ?? ''}:${oi}`} className="nv-occ-row">
                      <button
                        type="button"
                        className="nv-guide-row"
                        style={{ flex: 1 }}
                        onClick={() =>
                          transport.sendIntent({
                            type: 'openSignalOccurrence',
                            repo: sig.repo,
                            path: occ.path,
                            ...(occ.side ? { side: occ.side } : {}),
                            ...(occ.line ? { line: occ.line } : {}),
                            ...(occ.event ? { event: occ.event } : {}),
                          })
                        }
                      >
                        <span className="nv-diff-path" style={{ fontSize: 12 }}>
                          {occ.path}
                          {occ.event
                            ? ` (${occ.event})`
                            : occ.line
                              ? `:${occ.line} (${occ.side ?? 'after'})`
                              : ''}
                        </span>
                        <span style={{ color: 'var(--nv-accent)', fontSize: 11.5 }}>Inspect →</span>
                      </button>

                      {occ.dismissed ? (
                        <span className="nv-pill nv-pill-ok">
                          Does not apply{occ.dismissalId ? ` (${occ.dismissalId})` : ''}
                        </span>
                      ) : canDismissRule ? (
                        <button
                          type="button"
                          className="nv-btn-ghost"
                          onClick={() =>
                            transport.sendIntent({
                              type: 'dismissSignalOccurrence',
                              repo: sig.repo,
                              guide: sig.guide,
                              ruleId: sig.ruleId,
                              signalId: sig.signalId!,
                              path: occ.path,
                              ...(occ.side ? { side: occ.side } : {}),
                              ...(occ.line ? { line: occ.line } : {}),
                              ...(occ.event ? { event: occ.event } : {}),
                              ...(occ.beforePath ? { beforePath: occ.beforePath } : {}),
                              ...(occ.afterPath ? { afterPath: occ.afterPath } : {}),
                            })
                          }
                        >
                          Mark does not apply…
                        </button>
                      ) : null}
                    </div>
                  ))}
                  {sig.totalOccurrences > sig.occurrences.length && (
                    <div style={{ fontSize: 11.5, color: 'var(--nv-muted)', paddingLeft: 6 }}>
                      Showing first {sig.occurrences.length} of {sig.totalOccurrences} occurrences.
                    </div>
                  )}
                </div>
              )}

              {sig.evidence.length > 0 && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 4 }}>
                  {sig.evidence.map(ev => (
                    <span key={ev.id} className="nv-pill">
                      {ev.kind}: {ev.label}
                    </span>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
    );
  }

  const totalDismissals = signalDismissals.length + manualExclusions.length;
  if (totalDismissals === 0) {
    return (
      <div style={{ marginTop: 10, fontSize: 12.5, color: 'var(--nv-muted)' }}>
        No signal dismissals or manual exclusions recorded in this walkthrough.
      </div>
    );
  }

  return (
    <div className="nv-panel-stack" aria-label="Does not apply and manual exclusions">
      {signalDismissals.length > 0 && (
        <div className="nv-panel-stack">
          <div className="nv-sidebar-section-title" style={{ margin: 0 }}>
            Signal dismissals ({signalDismissals.length})
          </div>
          {signalDismissals.map(sd => {
            const isSibling = sd.repo !== activeRepo || sd.guide !== activeGuideId;
            return (
              <div key={`${sd.repo}:${sd.guide}:${sd.id}`} className="nv-signal-card">
                <div className="nv-signal-head">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <strong>{sd.id}</strong>
                    <span className="nv-pill">signal: {sd.rule}</span>
                    <span className="nv-pill">ref: {formatRefTarget(sd.ref)}</span>
                    <span className={`nv-pill ${statusPillClass(sd.status)}`}>{sd.status}</span>
                    {sd.guideLine &&
                      (!isSibling ? (
                        <button
                          type="button"
                          className="nv-pill nv-pill-link"
                          title={`Jump to line ${sd.guideLine} in walkthrough YAML`}
                          onClick={() => transport.sendIntent({ type: 'openYamlSource', line: sd.guideLine })}
                        >
                          YAML L{sd.guideLine}
                        </button>
                      ) : (
                        <span className="nv-pill">YAML L{sd.guideLine}</span>
                      ))}
                    {isSibling && <span className="nv-pill">{sd.repo}/{sd.guide}</span>}
                  </div>
                  {isSibling && (
                    <button
                      type="button"
                      className="nv-btn-ghost"
                      onClick={() =>
                        transport.sendIntent({ type: 'openSiblingGuide', repo: sd.repo, guide: sd.guide })
                      }
                    >
                      Open sibling guide
                    </button>
                  )}
                </div>
                {sd.reason && <div style={{ fontSize: 12.5 }}>{sd.reason}</div>}
              </div>
            );
          })}
        </div>
      )}

      {manualExclusions.length > 0 && (
        <div className="nv-panel-stack">
          <div className="nv-sidebar-section-title" style={{ margin: 0 }}>
            Manual exclusions ({manualExclusions.length})
          </div>
          {manualExclusions.map((me, idx) => {
            const isSibling = me.repo !== activeRepo || me.guide !== activeGuideId;
            return (
              <div key={`${me.repo}:${me.guide}:${me.rule}:${me.ref}:${idx}`} className="nv-signal-card">
                <div className="nv-signal-head">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <strong>{me.rule}</strong>
                    {me.ruleOrigin && <span className="nv-pill">{me.ruleOrigin}</span>}
                    <span className="nv-pill">ref: {me.ref}</span>
                    <span className={`nv-pill ${statusPillClass(me.status)}`}>{me.status}</span>
                    <span className="nv-pill">{me.linesRemoved} lines excluded</span>
                    {me.guideLine &&
                      (!isSibling ? (
                        <button
                          type="button"
                          className="nv-pill nv-pill-link"
                          title={`Jump to line ${me.guideLine} in walkthrough YAML`}
                          onClick={() => transport.sendIntent({ type: 'openYamlSource', line: me.guideLine })}
                        >
                          YAML L{me.guideLine}
                        </button>
                      ) : (
                        <span className="nv-pill">YAML L{me.guideLine}</span>
                      ))}
                    {isSibling && <span className="nv-pill">{me.repo}/{me.guide}</span>}
                  </div>
                  {isSibling && (
                    <button
                      type="button"
                      className="nv-btn-ghost"
                      onClick={() =>
                        transport.sendIntent({ type: 'openSiblingGuide', repo: me.repo, guide: me.guide })
                      }
                    >
                      Open sibling guide
                    </button>
                  )}
                </div>
                <div style={{ fontSize: 12.5 }}>{me.reason}</div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
