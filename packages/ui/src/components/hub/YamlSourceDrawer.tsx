import React, { useEffect, useMemo } from 'react';
import { SpinnerIcon } from '../../icons.js';
import {
  computeInitialYamlWindow,
  YAML_WINDOW_STEP,
  YAML_WINDOW_THRESHOLD,
  type HubYamlDiagnosticLine,
  type YamlDrawerState,
} from './hubTypes.js';

export function YamlSourceDrawer({
  yamlDrawer,
  editorScheme,
  onClose,
  onCopyYaml,
  onOpenInIde,
  onUpdateDrawer,
}: {
  yamlDrawer: YamlDrawerState;
  editorScheme: string;
  onClose: () => void;
  onCopyYaml: () => void;
  onOpenInIde: (path: string, line: number, repo: string) => void;
  onUpdateDrawer: React.Dispatch<React.SetStateAction<YamlDrawerState | null>>;
}) {
  const yamlAllLines = useMemo(
    () => (yamlDrawer.payload ? yamlDrawer.payload.content.split('\n') : []),
    [yamlDrawer.payload],
  );

  const yamlDiagnosticsByLine = useMemo(() => {
    const map = new Map<number, HubYamlDiagnosticLine[]>();
    for (const d of yamlDrawer.payload?.diagnostics ?? []) {
      const list = map.get(d.line) ?? [];
      list.push(d);
      map.set(d.line, list);
    }
    return map;
  }, [yamlDrawer.payload]);

  useEffect(() => {
    if (!yamlDrawer.payload || !yamlDrawer.focusLine) return;
    const targetLine = yamlDrawer.focusLine;
    const rafId = window.requestAnimationFrame(() => {
      const el = document.getElementById(`nv-yaml-line-${targetLine}`);
      el?.scrollIntoView({ block: 'center', behavior: 'instant' as ScrollBehavior });
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [yamlDrawer.payload, yamlDrawer.focusLine, yamlDrawer.windowStart, yamlDrawer.showAll]);

  const totalLines = yamlAllLines.length;
  const isWindowed = !yamlDrawer.showAll && totalLines > YAML_WINDOW_THRESHOLD;
  const startLine = isWindowed ? Math.max(1, yamlDrawer.windowStart) : 1;
  const endLine = isWindowed ? Math.min(totalLines, yamlDrawer.windowEnd) : totalLines;
  const visibleSlice = yamlAllLines.slice(startLine - 1, endLine);
  const outOfWindowDiags =
    isWindowed && yamlDrawer.payload
      ? yamlDrawer.payload.diagnostics.filter(d => d.line < startLine || d.line > endLine)
      : [];

  return (
    <div
      className="nv-drawer-backdrop nv-z-yaml"
      role="dialog"
      aria-modal="true"
      aria-label="Walkthrough YAML source"
      onClick={e => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="nv-drawer">
        <div className="nv-modal-head">
          <div>
            <strong>Walkthrough YAML source</strong>
            {yamlDrawer.payload && (
              <div style={{ fontSize: 12, color: 'var(--nv-muted)' }}>
                {yamlDrawer.payload.repo} · {yamlDrawer.payload.path}
                {yamlAllLines.length > 0 ? ` · ${yamlAllLines.length} lines` : ''}
              </div>
            )}
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
            {yamlDrawer.payload && (
              <button type="button" className="nv-btn nv-btn-secondary" onClick={onCopyYaml}>
                {yamlDrawer.copiedLabel ?? (yamlDrawer.payload.redacted ? 'Copy redacted YAML' : 'Copy YAML')}
              </button>
            )}
            {yamlDrawer.payload?.localFilePath && (
              <button
                type="button"
                className="nv-btn nv-btn-secondary"
                onClick={() =>
                  onOpenInIde(
                    yamlDrawer.payload!.localFilePath!,
                    yamlDrawer.focusLine ?? 1,
                    yamlDrawer.payload!.repo,
                  )
                }
              >
                {editorScheme === 'copy-only' ? 'Copy path' : 'Open in IDE'}
              </button>
            )}
            <button type="button" className="nv-btn nv-btn-secondary" onClick={onClose}>
              Close
            </button>
          </div>
        </div>
        {yamlDrawer.loading && (
          <div className="nv-modal-body" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <SpinnerIcon size={18} />
            <span>Loading walkthrough source…</span>
          </div>
        )}
        {yamlDrawer.error && (
          <div className="nv-modal-body">
            <div className="nv-banner err">{yamlDrawer.error}</div>
          </div>
        )}
        {yamlDrawer.payload && (
          <>
            {yamlDrawer.payload.redacted && (
              <div className="nv-banner warn" style={{ margin: '10px 12px 0' }}>
                Secret-like strings were redacted before rendering in the browser.
              </div>
            )}
            {isWindowed && (
              <div className="nv-yaml-window-bar">
                <span>
                  Showing lines L{startLine}–L{endLine} of {totalLines}
                </span>
                <div className="nv-actions">
                  {startLine > 1 && (
                    <button
                      type="button"
                      className="nv-btn-ghost"
                      onClick={() =>
                        onUpdateDrawer(prev =>
                          prev
                            ? { ...prev, windowStart: Math.max(1, prev.windowStart - YAML_WINDOW_STEP) }
                            : prev,
                        )
                      }
                    >
                      Load earlier (+{YAML_WINDOW_STEP})
                    </button>
                  )}
                  {endLine < totalLines && (
                    <button
                      type="button"
                      className="nv-btn-ghost"
                      onClick={() =>
                        onUpdateDrawer(prev =>
                          prev
                            ? { ...prev, windowEnd: Math.min(totalLines, prev.windowEnd + YAML_WINDOW_STEP) }
                            : prev,
                        )
                      }
                    >
                      Load more (+{YAML_WINDOW_STEP})
                    </button>
                  )}
                  <button
                    type="button"
                    className="nv-btn-ghost"
                    onClick={() => onUpdateDrawer(prev => (prev ? { ...prev, showAll: true } : prev))}
                  >
                    Show all {totalLines} lines
                  </button>
                </div>
              </div>
            )}
            {outOfWindowDiags.length > 0 && (
              <div className="nv-yaml-diag-jumps">
                <span style={{ fontSize: 11.5, color: 'var(--nv-muted)' }}>Diagnostics outside window:</span>
                {outOfWindowDiags.slice(0, 12).map((d, idx) => (
                  <button
                    key={`${d.line}:${d.code}:${idx}`}
                    type="button"
                    className={`nv-pill nv-pill-link ${d.severity === 'error' ? 'nv-pill-err' : 'nv-pill-warn'}`}
                    title={d.message}
                    onClick={() => {
                      const win = computeInitialYamlWindow(totalLines, d.line);
                      onUpdateDrawer(prev =>
                        prev
                          ? {
                              ...prev,
                              focusLine: d.line,
                              windowStart: win.start,
                              windowEnd: win.end,
                              showAll: !win.windowed,
                            }
                          : prev,
                      );
                    }}
                  >
                    L{d.line} ({d.code})
                  </button>
                ))}
              </div>
            )}
            <div className="nv-yaml-lines">
              {visibleSlice.map((lineText, idx) => {
                const lineNo = startLine + idx;
                const diags = yamlDiagnosticsByLine.get(lineNo);
                const hasErr = diags?.some(d => d.severity === 'error');
                const diagClass = diags ? (hasErr ? 'diag-err' : 'diag-warn') : '';
                const isFocusedLine = yamlDrawer.focusLine === lineNo;
                return (
                  <div
                    key={lineNo}
                    id={`nv-yaml-line-${lineNo}`}
                    className={`nv-yaml-line ${diagClass} ${isFocusedLine ? 'focused' : ''}`}
                    title={diags?.map(d => `[${d.code}] ${d.message}`).join('\n')}
                  >
                    <span
                      style={{
                        width: 50,
                        flexShrink: 0,
                        color: 'var(--nv-muted)',
                        textAlign: 'right',
                        paddingRight: 10,
                        userSelect: 'none',
                      }}
                    >
                      {lineNo}
                    </span>
                    <span>{lineText}</span>
                  </div>
                );
              })}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
