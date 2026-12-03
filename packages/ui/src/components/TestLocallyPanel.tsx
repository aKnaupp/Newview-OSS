import React, { useEffect, useRef, useState } from 'react';
import type {
  LocalPlanViewModel,
  LocalWorkbenchActionViewModel,
  RepoWorkbenchViewModel,
} from '@newview/engine/protocol';
import { useHostTransport } from '../transport.js';
import { SpinnerIcon, WrenchIcon } from '../icons.js';

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatArtifactTime(mtimeMs: number): string {
  if (!mtimeMs || !Number.isFinite(mtimeMs)) return '';
  const diffMs = Date.now() - mtimeMs;
  if (diffMs < 60_000) return 'just now';
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  try {
    return new Date(mtimeMs).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  } catch {
    return '';
  }
}

function WorkbenchLogStream({
  lines,
  status,
}: {
  lines: string[];
  status: string;
}) {
  const [open, setOpen] = useState(status === 'starting' || status === 'failed' || lines.length > 0);
  const preRef = useRef<HTMLPreElement | null>(null);
  const stickyRef = useRef(true);

  useEffect(() => {
    if (status === 'starting' || status === 'failed') {
      setOpen(true);
      stickyRef.current = true;
    }
  }, [status]);

  useEffect(() => {
    if (!open) return;
    const el = preRef.current;
    if (!el) return;
    if (stickyRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [lines, open]);

  if (lines.length === 0 && status !== 'starting') return null;

  return (
    <div className="nv-log-stream">
      <button
        type="button"
        className="nv-log-stream-head"
        aria-expanded={open}
        onClick={() => setOpen(prev => !prev)}
      >
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          {status === 'starting' && <SpinnerIcon size={12} />}
          <span>
            Live output ({lines.length} {lines.length === 1 ? 'line' : 'lines'}, redacted)
          </span>
        </span>
        <span>{open ? '▾ Hide' : '▸ Show'}</span>
      </button>
      {open && (
        <pre
          ref={preRef}
          className="nv-code-preview nv-log-stream-body"
          onScroll={e => {
            const el = e.currentTarget;
            const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
            stickyRef.current = distanceFromBottom <= 28;
          }}
        >
          {lines.length > 0 ? lines.join('\n') : 'Waiting for command output…'}
        </pre>
      )}
    </div>
  );
}

function isStepBusy(status: string, kind: 'command' | 'service'): boolean {
  if (status === 'starting' || status === 'awaiting-manual') return true;
  if (kind === 'service' && (status === 'ready' || status === 'confirmed-manually')) return true;
  return false;
}

function renderSafeCommandPreview(text: string): React.ReactNode {
  const parts: React.ReactNode[] = [];
  let buf = '';
  let keyIdx = 0;

  const flushBuf = () => {
    if (buf) {
      parts.push(<React.Fragment key={`t-${keyIdx++}`}>{buf}</React.Fragment>);
      buf = '';
    }
  };

  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x0d && text.charCodeAt(i + 1) === 0x0a) {
      flushBuf();
      parts.push(
        <span key={`m-${keyIdx++}`} className="nv-ctrl-marker" title="CRLF newline">
          ⏎
        </span>,
      );
      parts.push('\n');
      i++;
    } else if (code === 0x0a) {
      flushBuf();
      parts.push(
        <span key={`m-${keyIdx++}`} className="nv-ctrl-marker" title="LF newline">
          ⏎
        </span>,
      );
      parts.push('\n');
    } else if (
      (code >= 0x00 && code <= 0x08) ||
      (code >= 0x0b && code <= 0x1f) ||
      code === 0x7f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069) ||
      code === 0x200e ||
      code === 0x200f
    ) {
      flushBuf();
      const hex = code.toString(16).toUpperCase().padStart(4, '0');
      parts.push(
        <span key={`m-${keyIdx++}`} className="nv-ctrl-marker" title={`Control/bidi character U+${hex}`}>
          [U+{hex}]
        </span>,
      );
    } else {
      buf += text[i];
    }
  }
  flushBuf();
  return parts;
}

export function TestLocallyPanel({
  plans,
  isTrusted,
  runningServicesCount,
  selectedLocalPlan,
  workbench,
}: {
  plans: LocalPlanViewModel[];
  isTrusted: boolean;
  runningServicesCount: number;
  selectedLocalPlan?: { repo?: string; guide?: string; planId: string };
  workbench?: RepoWorkbenchViewModel | null;
}) {
  const transport = useHostTransport();
  const [paramValuesByAction, setParamValuesByAction] = useState<Record<string, Record<string, string>>>({});
  const [autoRestartByAction, setAutoRestartByAction] = useState<Record<string, boolean>>({});

  const effectiveTrusted = workbench ? workbench.isTrusted : isTrusted;

  const getSelectedParamValue = (
    wbRepoPath: string,
    action: LocalWorkbenchActionViewModel,
    paramId: string,
  ): string => {
    const key = `${wbRepoPath}\0${action.id}`;
    const saved = paramValuesByAction[key]?.[paramId];
    const spec = action.params.find(p => p.id === paramId);
    if (!spec) return saved ?? '';
    if (spec.kind === 'artifact-file') {
      const names = (spec.artifacts ?? []).map(a => a.name);
      if (saved && names.includes(saved)) return saved;
      return names[0] ?? '';
    }
    const opts = spec.options ?? [];
    if (saved && opts.includes(saved)) return saved;
    return opts[0] ?? '';
  };

  const setSelectedParamValue = (wbRepoPath: string, actionId: string, paramId: string, value: string) => {
    const key = `${wbRepoPath}\0${actionId}`;
    setParamValuesByAction(prev => ({
      ...prev,
      [key]: {
        ...(prev[key] ?? {}),
        [paramId]: value,
      },
    }));
  };

  if (plans.length === 0 && !workbench) {
    return (
      <section className="nv-card">
        <h2 style={{ margin: '0 0 6px', fontSize: 15 }}>Test locally</h2>
        <p style={{ margin: 0, color: 'var(--nv-muted)' }}>
          This walkthrough has no `tryLocally` plans defined.
        </p>
      </section>
    );
  }

  const matchesSelected = (p: LocalPlanViewModel) =>
    Boolean(
      selectedLocalPlan &&
        p.planId === selectedLocalPlan.planId &&
        (!selectedLocalPlan.repo || p.ownerRepo === selectedLocalPlan.repo) &&
        (!selectedLocalPlan.guide || p.ownerGuide === selectedLocalPlan.guide),
    );
  const orderedPlans = selectedLocalPlan
    ? [...plans].sort((a, b) => Number(matchesSelected(b)) - Number(matchesSelected(a)))
    : plans;

  const workbenchGroups = (() => {
    const map = new Map<string, LocalWorkbenchActionViewModel[]>();
    if (!workbench) return map;
    for (const action of workbench.actions) {
      const list = map.get(action.group) ?? [];
      list.push(action);
      map.set(action.group, list);
    }
    return map;
  })();

  const anyWorkbenchBuildRunning = Boolean(
    workbench?.actions.some(a => a.id === '__local_build__' && a.runStatus === 'starting'),
  );

  return (
    <section style={{ display: 'flex', flexDirection: 'column', gap: 14 }} aria-label="Test locally and workbench">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
        <div>
          <h2 style={{ margin: 0, fontSize: 17 }}>
            {plans.length > 0 ? 'Test locally' : 'Local workbench'}
          </h2>
          <span style={{ fontSize: 12, color: 'var(--nv-muted)' }}>
            Commands never execute automatically. Preview exact invocations and working directories before running.
          </span>
        </div>
        {runningServicesCount > 0 && (
          <button type="button" className="nv-btn nv-btn-secondary" onClick={() => transport.sendIntent({ type: 'stopLocalServices' })}>
            Stop all controlled services ({runningServicesCount})
          </button>
        )}
      </div>

      {!effectiveTrusted && (
        <div className="nv-diag-item">
          <strong>Restricted Mode:</strong> You can inspect recipes and copy commands safely. Trust this repository to run local commands, start services, or restart Hub from local changes.
        </div>
      )}

      {workbench && (
        <div className="nv-card nv-workbench-card" aria-label="Repository Local Workbench">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: 10 }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                <WrenchIcon size={15} />
                <strong style={{ fontSize: 15 }}>
                  {workbench.title ?? `${workbench.repoLabel} — Local Workbench`}
                </strong>
                <span className="nv-pill">{workbench.repoAlias}</span>
                {workbench.sourcePath && <span className="nv-pill">{workbench.sourcePath}</span>}
                <span className={`nv-pill ${workbench.localBuildActive ? 'nv-pill-warn' : 'nv-pill-ok'}`}>
                  {workbench.localBuildActive ? 'Local build' : 'Global CLI'}
                </span>
              </div>
              <span style={{ fontSize: 12, color: 'var(--nv-muted)' }}>
                Repeatable repository-level pack, install, and verification actions.
              </span>
            </div>

            <div className="nv-actions">
              <button
                type="button"
                className="nv-btn-ghost"
                onClick={() => transport.sendIntent({ type: 'refreshActionArtifacts', repoPath: workbench.repoPath })}
                title="Rescan artifact directories for newly generated packages"
              >
                Refresh artifacts
              </button>
              {(workbench.installedUpdateAvailable || workbench.localBuildActive) && (
                <button
                  type="button"
                  className="nv-btn nv-btn-secondary"
                  onClick={() => transport.sendIntent({ type: 'restartHub', target: 'installed' })}
                  title="Restart Hub using the globally installed CLI bundle on this same port"
                >
                  Restart Hub (global CLI)
                </button>
              )}
              {workbench.canBuildAndRestartLocal && (
                <button
                  type="button"
                  className="nv-btn"
                  disabled={!workbench.isTrusted || anyWorkbenchBuildRunning}
                  title={
                    !workbench.isTrusted
                      ? 'Trust this repository to build and restart Hub from local changes'
                      : anyWorkbenchBuildRunning
                        ? 'Local CLI build is currently running'
                        : 'Build monorepo and confirm restarting Hub from packages/cli/dist/cli.js'
                  }
                  onClick={() =>
                    transport.sendIntent({
                      type: 'restartHub',
                      target: 'local-build',
                      repoPath: workbench.repoPath,
                      buildFirst: true,
                    })
                  }
                >
                  {anyWorkbenchBuildRunning ? 'Building local Hub…' : 'Build & restart Hub from local changes'}
                </button>
              )}
            </div>
          </div>

          <div className="nv-workbench-dev-row">
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 7, fontSize: 12, cursor: 'pointer', userSelect: 'none' }}>
              <input
                type="checkbox"
                checked={workbench.developerLocalRestartEnabled}
                onChange={e => transport.sendIntent({ type: 'setDeveloperMode', enabled: e.target.checked })}
              />
              <span>
                <strong>Developer Mode:</strong> Enable building &amp; restarting Hub from a local <code>@newview/cli</code> checkout
              </span>
            </label>
          </div>

          {workbench.diagnostics.length > 0 && (
            <div className="nv-diag-list">
              {workbench.diagnostics.map((d, idx) => (
                <div key={idx} className="nv-diag-item">
                  {d}
                </div>
              ))}
            </div>
          )}

          {workbench.actions.length === 0 ? (
            <p style={{ margin: 0, fontSize: 12.5, color: 'var(--nv-muted)' }}>
              No local workbench actions configured for <strong>{workbench.repoLabel}</strong> yet. Add a{' '}
              <code>.newview/workbench.yaml</code> file (or <code>repository.commands</code> in{' '}
              <code>.newview/config.yaml</code>) to run repeatable local packaging, install, or test commands here.
            </p>
          ) : (
            [...workbenchGroups.entries()].map(([groupName, groupActions]) => (
              <div key={groupName} className="nv-workbench-group">
                <div className="nv-sidebar-section-title" style={{ margin: 0 }}>
                  {groupName}
                </div>

                {groupActions.map(action => {
                  const actionKey = `${workbench.repoPath}\0${action.id}`;
                  const isRunning = action.runStatus === 'starting';
                  const isSyntheticBuild = action.id === '__local_build__';
                  const resolvedParams: Record<string, string> = {};
                  let missingRequiredParam: string | null = null;
                  for (const param of action.params) {
                    const val = getSelectedParamValue(workbench.repoPath, action, param.id);
                    if (val) {
                      resolvedParams[param.id] = val;
                    } else if (param.required !== false) {
                      missingRequiredParam = param.label;
                    }
                  }
                  const runDisabledReason = !workbench.isTrusted
                    ? 'Trust this repository to run local workbench actions'
                    : isRunning
                      ? 'This action is currently running'
                      : missingRequiredParam
                        ? `Select a value for "${missingRequiredParam}" first`
                        : undefined;
                  const autoRestartChecked = Boolean(autoRestartByAction[actionKey]);

                  return (
                    <div key={action.id} className="nv-workbench-action">
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <strong>{action.label}</strong>
                          <span
                            className={`nv-pill ${
                              action.runStatus === 'succeeded'
                                ? 'nv-pill-ok'
                                : action.runStatus === 'failed'
                                  ? 'nv-pill-err'
                                  : action.runStatus === 'starting' || action.runStatus === 'blocked'
                                    ? 'nv-pill-warn'
                                    : ''
                            }`}
                          >
                            {action.runStatus}
                          </span>
                          {action.source === 'config' && <span className="nv-pill">config.yaml</span>}
                          {action.modifiedOnBranch && (
                            <span
                              className="nv-pill nv-pill-warn"
                              title={
                                action.modifiedPaths.length > 0
                                  ? `Modified paths: ${action.modifiedPaths.join(', ')}`
                                  : 'Command or referenced script differs from base branch or has uncommitted edits'
                              }
                            >
                              Modified on branch / uncommitted
                            </span>
                          )}
                        </div>

                        <div className="nv-actions">
                          <button
                            type="button"
                            className="nv-btn-ghost"
                            onClick={() =>
                              transport.sendIntent({
                                type: 'copyLocalCommand',
                                command: action.run,
                              })
                            }
                          >
                            Copy
                          </button>
                          {!isSyntheticBuild && (
                            <button
                              type="button"
                              className="nv-btn"
                              disabled={Boolean(runDisabledReason)}
                              title={runDisabledReason}
                              onClick={() =>
                                transport.sendIntent({
                                  type: 'runRepoAction',
                                  repoPath: workbench.repoPath,
                                  actionId: action.id,
                                  ...(Object.keys(resolvedParams).length > 0 ? { params: resolvedParams } : {}),
                                  ...(action.allowAutoRestart ? { autoRestartAfter: autoRestartChecked } : {}),
                                })
                              }
                            >
                              {isRunning ? 'Running…' : 'Run'}
                            </button>
                          )}
                          {isRunning && (
                            <button
                              type="button"
                              className="nv-btn nv-btn-secondary"
                              onClick={() =>
                                transport.sendIntent({
                                  type: 'stopRepoAction',
                                  repoPath: workbench.repoPath,
                                  actionId: action.id,
                                })
                              }
                            >
                              Stop
                            </button>
                          )}
                        </div>
                      </div>

                      {action.description && (
                        <div style={{ fontSize: 12.5, color: 'var(--nv-muted)' }}>{action.description}</div>
                      )}

                      <div style={{ fontSize: 12, color: 'var(--nv-muted)', fontFamily: 'var(--nv-font-mono)' }}>
                        <div className="nv-cmd-preview">cmd: {renderSafeCommandPreview(action.run)}</div>
                        <div className="nv-cmd-preview">
                          cwd: {action.cwd ? `${workbench.repoPath}/${action.cwd}` : workbench.repoPath}
                        </div>
                      </div>

                      {action.params.length > 0 && (
                        <div className="nv-workbench-params">
                          {action.params.map(param => {
                            const val = getSelectedParamValue(workbench.repoPath, action, param.id);
                            if (param.kind === 'artifact-file') {
                              const artifacts = param.artifacts ?? [];
                              return (
                                <label key={param.id} className="nv-workbench-param-field">
                                  <span style={{ fontSize: 12, fontWeight: 600 }}>
                                    {param.label}
                                    {param.dir ? (
                                      <span style={{ fontWeight: 400, color: 'var(--nv-muted)' }}> ({param.dir}/)</span>
                                    ) : null}
                                  </span>
                                  {artifacts.length === 0 ? (
                                    <div style={{ fontSize: 12, color: 'var(--nv-muted)' }}>
                                      No matching packages found in <code>{param.dir ?? '.'}</code> yet. Run pack first or click <strong>Refresh artifacts</strong>.
                                    </div>
                                  ) : (
                                    <select
                                      className="nv-select"
                                      aria-label={param.label}
                                      value={val}
                                      disabled={isRunning}
                                      onChange={e =>
                                        setSelectedParamValue(workbench.repoPath, action.id, param.id, e.target.value)
                                      }
                                    >
                                      {artifacts.map(art => (
                                        <option key={art.name} value={art.name}>
                                          {art.name} · {formatBytes(art.sizeBytes)} · {formatArtifactTime(art.mtimeMs)}
                                        </option>
                                      ))}
                                    </select>
                                  )}
                                </label>
                              );
                            }
                            const opts = param.options ?? [];
                            return (
                              <label key={param.id} className="nv-workbench-param-field">
                                <span style={{ fontSize: 12, fontWeight: 600 }}>{param.label}</span>
                                <select
                                  className="nv-select"
                                  aria-label={param.label}
                                  value={val}
                                  disabled={isRunning}
                                  onChange={e =>
                                    setSelectedParamValue(workbench.repoPath, action.id, param.id, e.target.value)
                                  }
                                >
                                  {opts.map(opt => (
                                    <option key={opt} value={opt}>
                                      {opt}
                                    </option>
                                  ))}
                                </select>
                              </label>
                            );
                          })}
                        </div>
                      )}

                      {action.allowAutoRestart && (
                        <label
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 7,
                            fontSize: 12,
                            cursor: 'pointer',
                            userSelect: 'none',
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={autoRestartChecked}
                            disabled={isRunning}
                            onChange={e =>
                              setAutoRestartByAction(prev => ({ ...prev, [actionKey]: e.target.checked }))
                            }
                          />
                          <span>Restart &amp; reload Hub automatically after install (only on exit code 0)</span>
                        </label>
                      )}

                      {action.runReason && (
                        <div style={{ fontSize: 12, color: action.runStatus === 'failed' ? 'var(--nv-err)' : 'var(--nv-muted)' }}>
                          {action.runReason}
                        </div>
                      )}

                      <WorkbenchLogStream lines={action.outputTail} status={action.runStatus} />
                    </div>
                  );
                })}
              </div>
            ))
          )}
        </div>
      )}

      {orderedPlans.map(plan => {
        const isSelectedPlan = matchesSelected(plan);
        const groups = new Map<string, typeof plan.steps>();
        for (const step of plan.steps) {
          const list = groups.get(step.groupId) ?? [];
          list.push(step);
          groups.set(step.groupId, list);
        }
        const anyPlanStarting = plan.steps.some(s => s.runStatus === 'starting' || s.runStatus === 'awaiting-manual');
        const planRunDisabledReason = !isTrusted
          ? 'Trust this workspace to run local commands'
          : plan.hasGraphError
            ? 'Fix setup graph errors before running'
            : anyPlanStarting
              ? 'An action in this plan is already running'
              : undefined;

        return (
          <div
            key={plan.scopeKey}
            className="nv-card"
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 12,
              ...(isSelectedPlan ? { borderLeft: '3px solid var(--nv-accent)' } : {}),
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
              <div>
                <strong>{plan.recipeTitle ?? plan.planId}</strong>{' '}
                {plan.ownerRepo && (
                  <span className="nv-pill">
                    {plan.ownerRepo}
                    {plan.ownerGuide ? `/${plan.ownerGuide}` : ''}
                  </span>
                )}{' '}
                <span className="nv-pill">scenario: {plan.scenario}</span>
                {isSelectedPlan && <span className="nv-pill nv-pill-ok">Selected plan</span>}
              </div>
              {plan.steps.length > 0 && (
                <button
                  className="nv-btn"
                  disabled={Boolean(planRunDisabledReason)}
                  title={planRunDisabledReason}
                  onClick={() => transport.sendIntent({ type: 'runLocalAll', scopeKey: plan.scopeKey, planId: plan.planId })}
                >
                  Run all
                </button>
              )}
            </div>

            {plan.prerequisites.length > 0 && (
              <div style={{ fontSize: 12.5 }}>
                <strong>Prerequisites:</strong>
                <ul style={{ margin: '4px 0 0 18px', padding: 0 }}>
                  {plan.prerequisites.map((p, i) => (
                    <li key={i}>{p}</li>
                  ))}
                </ul>
              </div>
            )}

            {plan.diagnostics.length > 0 && (
              <div className="nv-diag-list">
                {plan.diagnostics.map((d, i) => (
                  <div key={i} className={`nv-diag-item ${d.severity === 'error' ? 'error' : ''}`}>
                    <strong>{d.code}:</strong> {d.message}
                  </div>
                ))}
              </div>
            )}

            {[...groups.entries()].map(([groupId, groupSteps]) => {
              const groupRequires = groupSteps[0]?.requires ?? [];
              const anyGroupStarting = groupSteps.some(
                s => s.runStatus === 'starting' || s.runStatus === 'awaiting-manual',
              );
              const groupDisabledReason = !isTrusted
                ? 'Trust this workspace to run local commands'
                : plan.hasGraphError
                  ? 'Fix setup graph errors before running'
                  : anyGroupStarting
                    ? 'An action in this group is already running'
                    : undefined;

              return (
                <div
                  key={groupId}
                  style={{
                    border: '1px solid var(--nv-border)',
                    borderRadius: 6,
                    padding: 12,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 10,
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                    <div>
                      <strong>Group: {groupId}</strong>{' '}
                      <span className="nv-pill">{groupSteps[0].repo}</span>
                      {groupSteps[0].environment && <span className="nv-pill">{groupSteps[0].environment}</span>}
                    </div>
                    <button
                      className="nv-btn-ghost"
                      disabled={Boolean(groupDisabledReason)}
                      title={groupDisabledReason}
                      onClick={() =>
                        transport.sendIntent({
                          type: 'runLocalGroup',
                          scopeKey: plan.scopeKey,
                          planId: plan.planId,
                          groupId,
                        })
                      }
                    >
                      Run group
                    </button>
                  </div>

                  {groupRequires.length > 0 && (
                    <div style={{ fontSize: 12, color: 'var(--nv-muted)', background: 'rgba(127,127,127,0.08)', padding: '6px 8px', borderRadius: 4 }}>
                      <strong>Required local files &amp; env names (values never read):</strong>
                      <ul style={{ margin: '4px 0 0 18px', padding: 0 }}>
                        {groupRequires.map((req, rIdx) => (
                          <li key={rIdx}>
                            <code>{req.file}</code>
                            {req.variables?.length ? (
                              <>
                                {' — variables: '}
                                {req.variables.map((v, vIdx) => (
                                  <React.Fragment key={v}>
                                    {vIdx > 0 ? ', ' : ''}
                                    <code>{v}</code>
                                  </React.Fragment>
                                ))}
                              </>
                            ) : null}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {groupSteps.map(st => {
                    const busy = isStepBusy(st.runStatus, st.kind);
                    const isRunningService =
                      st.kind === 'service' &&
                      (st.runStatus === 'starting' ||
                        st.runStatus === 'ready' ||
                        st.runStatus === 'awaiting-manual' ||
                        st.runStatus === 'confirmed-manually');
                    const runDisabledReason = !isTrusted
                      ? 'Trust this workspace to run local commands'
                      : plan.hasGraphError
                        ? 'Fix setup graph errors before running'
                        : !st.resolvedCommand
                          ? 'Command is not resolved in repository config'
                          : busy
                            ? 'Action is already running'
                            : undefined;

                    return (
                      <div
                        key={st.key}
                        style={{
                          borderTop: '1px solid var(--nv-border)',
                          paddingTop: 10,
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 6,
                        }}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                            <strong>{st.actionId}</strong>
                            <span className="nv-pill">{st.kind}: {st.catalogId}</span>
                            <span
                              className={`nv-pill ${
                                st.runStatus === 'ready' || st.runStatus === 'succeeded' || st.runStatus === 'confirmed-manually'
                                  ? 'nv-pill-ok'
                                  : st.runStatus === 'failed'
                                    ? 'nv-pill-err'
                                    : st.runStatus === 'awaiting-manual' || st.runStatus === 'starting' || st.runStatus === 'blocked'
                                      ? 'nv-pill-warn'
                                      : ''
                              }`}
                            >
                              {st.runStatus}
                            </span>

                            {st.isMultilineCommand && (
                              <span className="nv-pill nv-pill-warn" title="Command spans multiple lines — inspect before running">
                                ⏎ Multiline
                              </span>
                            )}

                            {(st.configUnreviewedHead || st.templateUnreviewedHead) && (
                              <span className="nv-pill nv-pill-warn" title="Loaded from unreviewed local HEAD of non-participant repository">
                                Unreviewed HEAD
                              </span>
                            )}

                            {st.definitionChangedInPr && st.changedInPr.length === 0 && (
                              <span className="nv-pill nv-pill-warn" title={st.definitionChangedPaths.join(', ')}>
                                Modified in PR ({st.definitionChangedPaths.join(', ')})
                              </span>
                            )}

                            {st.changedInPr.map((link, lIdx) => (
                              <button
                                key={`${link.repo}:${link.guide}:${link.step}:${link.ref}:${lIdx}`}
                                className="nv-pill nv-pill-warn"
                                style={{ border: 'none' }}
                                onClick={() => transport.sendIntent({ type: 'openSetupChangeLink', ...link })}
                              >
                                Changed in PR{st.changedInPr.length > 1 ? ` #${lIdx + 1}` : ''} ({link.step}) →
                              </button>
                            ))}
                          </div>

                          <div className="nv-actions">
                            {st.resolvedCommand && (
                              <button
                                className="nv-btn-ghost"
                                onClick={() =>
                                  transport.sendIntent({
                                    type: 'copyLocalCommand',
                                    scopeKey: plan.scopeKey,
                                    planId: plan.planId,
                                    key: st.key,
                                    command: st.resolvedCommand!,
                                  })
                                }
                              >
                                Copy
                              </button>
                            )}
                            {st.isExternalCheckout && !st.externalGrantActive && st.cwd ? (
                              <button
                                className="nv-btn nv-btn-secondary"
                                disabled={!isTrusted || busy}
                                title={!isTrusted ? 'Trust this workspace to grant external checkouts' : undefined}
                                onClick={() =>
                                  transport.sendIntent({
                                    type: 'grantExternalRepo',
                                    repo: st.repo,
                                    dir: st.cwd!,
                                    scopeKey: plan.scopeKey,
                                    planId: plan.planId,
                                    actionKey: st.key,
                                  })
                                }
                              >
                                Include {st.repo} and run
                              </button>
                            ) : (
                              <button
                                className="nv-btn-ghost"
                                disabled={Boolean(runDisabledReason)}
                                title={runDisabledReason}
                                onClick={() =>
                                  transport.sendIntent({
                                    type: 'runLocalAction',
                                    scopeKey: plan.scopeKey,
                                    planId: plan.planId,
                                    key: st.key,
                                  })
                                }
                              >
                                {busy ? (st.runStatus === 'ready' || st.runStatus === 'confirmed-manually' ? 'Running' : 'Starting…') : 'Run'}
                              </button>
                            )}

                            {isRunningService && (
                              <button
                                className="nv-btn-ghost"
                                disabled={!isTrusted}
                                title={!isTrusted ? 'Trust this workspace to manage local services' : `Stop ${st.actionId}`}
                                onClick={() =>
                                  transport.sendIntent({
                                    type: 'stopLocalService',
                                    scopeKey: plan.scopeKey,
                                    planId: plan.planId,
                                    key: st.key,
                                  })
                                }
                              >
                                Stop
                              </button>
                            )}

                            {st.manualDiagnosticCommand && (
                              <>
                                <button
                                  className="nv-btn-ghost"
                                  onClick={() =>
                                    transport.sendIntent({
                                      type: 'copyLocalCommand',
                                      scopeKey: plan.scopeKey,
                                      planId: plan.planId,
                                      key: st.key,
                                      variant: 'diagnostic',
                                      command: st.manualDiagnosticCommand!,
                                    })
                                  }
                                >
                                  Copy diagnostic
                                </button>
                                <button
                                  className="nv-btn-ghost"
                                  disabled={!isTrusted}
                                  title={!isTrusted ? 'Trust this workspace to run diagnostic commands' : undefined}
                                  onClick={() =>
                                    transport.sendIntent({
                                      type: 'runManualDiagnostic',
                                      scopeKey: plan.scopeKey,
                                      planId: plan.planId,
                                      key: st.key,
                                    })
                                  }
                                >
                                  Run diagnostic
                                </button>
                              </>
                            )}

                            {st.runStatus === 'awaiting-manual' && (
                              <button
                                className="nv-btn"
                                onClick={() =>
                                  transport.sendIntent({
                                    type: 'confirmManualReady',
                                    scopeKey: plan.scopeKey,
                                    planId: plan.planId,
                                    key: st.key,
                                  })
                                }
                              >
                                Confirm ready
                              </button>
                            )}
                          </div>
                        </div>

                        <div style={{ fontSize: 12, color: 'var(--nv-muted)', fontFamily: 'var(--nv-font-mono)' }}>
                          <div className="nv-cmd-preview">
                            cmd: {st.resolvedCommand ? renderSafeCommandPreview(st.resolvedCommand) : '(unresolved command in repository config)'}
                          </div>
                          <div className="nv-cmd-preview">
                            cwd: {st.cwd ? (st.commandCwd ? `${st.cwd}/${st.commandCwd}` : st.cwd) : '(unmapped or unverified clone)'}
                          </div>
                          {st.readyCommandPreview && (
                            <div className="nv-cmd-preview">probe: {renderSafeCommandPreview(st.readyCommandPreview)}</div>
                          )}
                          {st.manualDiagnosticCommand && (
                            <div className="nv-cmd-preview">
                              diagnostic ({st.manualDiagnostic}): {renderSafeCommandPreview(st.manualDiagnosticCommand)}
                            </div>
                          )}
                        </div>

                        {st.externalServiceDependencies && st.externalServiceDependencies.length > 0 && (
                          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, fontSize: 12 }}>
                            <span style={{ color: 'var(--nv-fg)' }}>External dependencies:</span>
                            {st.externalServiceDependencies.map(depName => {
                              const displayService = depName.replace(/^service:[^:]+:/, '');
                              return (
                                <button
                                  key={depName}
                                  className="nv-btn-ghost"
                                  onClick={() =>
                                    transport.sendIntent({
                                      type: 'confirmExternalDependency',
                                      scopeKey: plan.scopeKey,
                                      planId: plan.planId,
                                      depKey: depName,
                                    })
                                  }
                                >
                                  Confirm {displayService} is running
                                </button>
                              );
                            })}
                          </div>
                        )}

                        {(st.configUnreviewedHead || st.templateUnreviewedHead) && (
                          <div className="nv-diag-item" style={{ fontSize: 12 }}>
                            Unreviewed HEAD: {st.configUnreviewedHead ? 'command catalog' : 'setup recipe'} for "{st.repo}" was loaded from local HEAD (no reviewed PR revision). Confirm before running.
                          </div>
                        )}

                        {st.workingTreeDiffersFromReviewed && (
                          <div style={{ fontSize: 12, color: 'var(--nv-warn)' }}>
                            Warning: {st.workingTreeDiffReason ?? 'Local checkout differs from the reviewed commit.'}
                          </div>
                        )}

                        {st.missingPrerequisites.length > 0 && (
                          <div style={{ fontSize: 12, color: 'var(--nv-warn)' }}>
                            Unselected prerequisites: {st.missingPrerequisites.join(', ')}
                          </div>
                        )}

                        {st.readyLabel && (
                          <div style={{ fontSize: 12, color: 'var(--nv-muted)' }}>
                            Readiness ({st.readyKind}): {st.readyLabel}
                          </div>
                        )}

                        {st.runReason && (
                          <div style={{ fontSize: 12, color: st.runStatus === 'failed' ? 'var(--nv-err)' : 'var(--nv-muted)' }}>
                            {st.runReason}
                          </div>
                        )}

                        {st.outputTail.length > 0 && (
                          <details>
                            <summary style={{ fontSize: 12, cursor: 'pointer', color: 'var(--nv-muted)' }}>
                              Session output ({st.outputTail.length} lines, redacted)
                            </summary>
                            <pre className="nv-code-preview">{st.outputTail.join('\n')}</pre>
                          </details>
                        )}
                      </div>
                    );
                  })}
                </div>
              );
            })}

            {plan.linkedPlans.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <strong style={{ fontSize: 12.5 }}>Linked participant plans:</strong>
                <div className="nv-actions">
                  {plan.linkedPlans.map((lp, idx) => (
                    <button
                      key={`${lp.repo}:${lp.guide}:${lp.plan}:${idx}`}
                      className="nv-btn nv-btn-secondary"
                      onClick={() => transport.sendIntent({ type: 'openLinkedPlan', ...lp })}
                    >
                      Open {lp.repo}/{lp.guide} · {lp.plan} →
                    </button>
                  ))}
                </div>
              </div>
            )}

            {plan.inlineInstructions.length > 0 && (
              <div style={{ fontSize: 13 }}>
                <strong>Manual verification steps:</strong>
                <ol style={{ margin: '4px 0 0 18px', padding: 0 }}>
                  {plan.inlineInstructions.map((ins, i) => (
                    <li key={i}>{ins}</li>
                  ))}
                </ol>
              </div>
            )}

            {plan.expected && (
              <div style={{ fontSize: 13, borderLeft: '3px solid var(--nv-ok)', paddingLeft: 10 }}>
                <strong>Expected result:</strong> {plan.expected}
              </div>
            )}
          </div>
        );
      })}
    </section>
  );
}
