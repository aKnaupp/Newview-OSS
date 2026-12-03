import React from 'react';
import type { HubModalViewModel } from '@newview/engine/protocol';
import { SpinnerIcon } from '../../icons.js';
import { NewviewBrandMark, type ThemePreference, type ToastEntry } from './hubTypes.js';

export class HubErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { error: Error | null }
> {
  override state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: unknown): { error: Error } {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  override componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error('[Newview Hub] Uncaught render error:', error, info.componentStack);
  }

  override render(): React.ReactNode {
    if (!this.state.error) return this.props.children;
    const message = this.state.error.message || 'An unexpected rendering error occurred.';
    return (
      <div className="nv-hub-root">
        <header className="nv-hub-header">
          <div className="nv-hub-brand">
            <NewviewBrandMark />
            <span>Newview Review Hub</span>
          </div>
        </header>
        <main style={{ flex: 1, overflowY: 'auto', padding: 16 }}>
          <section className="nv-auth-recovery" role="alert">
            <h2 style={{ margin: 0, fontSize: 18 }}>Newview Hub encountered a UI error</h2>
            <p style={{ margin: 0, color: 'var(--nv-muted)', lineHeight: 1.5 }}>{message}</p>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button type="button" className="nv-btn" onClick={() => window.location.reload()}>
                Reload Hub
              </button>
              <button
                type="button"
                className="nv-btn nv-btn-secondary"
                onClick={() => {
                  try {
                    window.localStorage.removeItem('newview.hub.bearerToken');
                  } catch {
                    // ignore storage errors
                  }
                  window.location.reload();
                }}
              >
                Clear saved session &amp; reload
              </button>
            </div>
          </section>
        </main>
      </div>
    );
  }
}

export function HubAuthRecoveryView({
  reason,
  themePref,
  onSetThemePref,
  authCodeInput,
  onChangeAuthCode,
  authError,
  authSubmitting,
  onSubmit,
}: {
  reason?: string;
  themePref: ThemePreference;
  onSetThemePref: (next: ThemePreference) => void;
  authCodeInput: string;
  onChangeAuthCode: (next: string) => void;
  authError: string | null;
  authSubmitting: boolean;
  onSubmit: (e: React.FormEvent) => void;
}) {
  return (
    <div className="nv-hub-root">
      <header className="nv-hub-header">
        <div className="nv-hub-brand">
          <NewviewBrandMark />
          <span>Newview Review Hub</span>
        </div>
        <select
          className="nv-select"
          aria-label="Color theme"
          value={themePref}
          onChange={e => onSetThemePref(e.target.value as ThemePreference)}
        >
          <option value="system">Theme: System</option>
          <option value="dark">Theme: Dark</option>
          <option value="light">Theme: Light</option>
        </select>
      </header>
      <main style={{ flex: 1, overflowY: 'auto', padding: 16 }}>
        <section className="nv-auth-recovery" role="alert">
          <h2 style={{ margin: 0, fontSize: 18 }}>Session authentication required</h2>
          <p style={{ margin: 0, color: 'var(--nv-muted)', lineHeight: 1.5 }}>
            {reason || 'Your browser tab does not hold an active session token for this Local Review Hub instance.'}
          </p>
          <p style={{ margin: 0, fontSize: 13 }}>
            Open the single-use <code>#auth=</code> URL printed in your terminal (or run <code>newview review</code>{' '}
            again to mint a fresh link), or paste the URL / one-time auth code below:
          </p>
          <form onSubmit={onSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <input
              type="password"
              className="nv-select"
              style={{ padding: '8px 10px' }}
              placeholder="Paste #auth= URL or one-time auth code"
              value={authCodeInput}
              onChange={e => onChangeAuthCode(e.target.value)}
              autoFocus
            />
            {authError && <div className="nv-banner err">{authError}</div>}
            <div>
              <button type="submit" className="nv-btn" disabled={authSubmitting}>
                {authSubmitting ? 'Connecting…' : 'Connect to Hub'}
              </button>
            </div>
          </form>
        </section>
      </main>
    </div>
  );
}

export function HubShortcutsModal({ onClose }: { onClose: () => void }) {
  return (
    <div
      className="nv-modal-backdrop nv-z-shortcuts"
      role="dialog"
      aria-modal="true"
      aria-label="Keyboard shortcuts"
      onClick={e => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="nv-modal" style={{ maxWidth: 520 }}>
        <div className="nv-modal-head">
          <strong>Keyboard Shortcuts</strong>
          <button type="button" className="nv-btn nv-btn-secondary" onClick={onClose}>
            Close
          </button>
        </div>
        <div className="nv-modal-body">
          <div className="nv-shortcuts-grid">
            <div className="nv-shortcut-row"><span>Command Palette (Quick Jump)</span><span><kbd className="nv-kbd">Ctrl</kbd>+<kbd className="nv-kbd">K</kbd></span></div>
            <div className="nv-shortcut-row"><span>Search Decisions &amp; History</span><span><kbd className="nv-kbd">Ctrl</kbd>+<kbd className="nv-kbd">Shift</kbd>+<kbd className="nv-kbd">K</kbd></span></div>
            <div className="nv-shortcut-row"><span>Next step / Focus branch</span><span><kbd className="nv-kbd">j</kbd> or <kbd className="nv-kbd">]</kbd></span></div>
            <div className="nv-shortcut-row"><span>Previous step / Intro</span><span><kbd className="nv-kbd">k</kbd> or <kbd className="nv-kbd">[</kbd></span></div>
            <div className="nv-shortcut-row"><span>Toggle current step viewed</span><span><kbd className="nv-kbd">v</kbd></span></div>
            <div className="nv-shortcut-row"><span>Toggle collapsible sidebar</span><span><kbd className="nv-kbd">b</kbd></span></div>
            <div className="nv-shortcut-row"><span>Toggle wide reading mode</span><span><kbd className="nv-kbd">w</kbd></span></div>
            <div className="nv-shortcut-row"><span>Toggle Map / Walkthrough</span><span><kbd className="nv-kbd">m</kbd></span></div>
            <div className="nv-shortcut-row"><span>Open Changed files</span><span><kbd className="nv-kbd">f</kbd></span></div>
            <div className="nv-shortcut-row"><span>Open / close YAML source drawer</span><span><kbd className="nv-kbd">y</kbd></span></div>
            <div className="nv-shortcut-row"><span>Toggle this shortcuts guide</span><span><kbd className="nv-kbd">?</kbd></span></div>
            <div className="nv-shortcut-row"><span>Close topmost overlay</span><span><kbd className="nv-kbd">Esc</kbd></span></div>
          </div>
        </div>
      </div>
    </div>
  );
}

export function HubConfirmModal({
  activeModal,
  containerRef,
  cancelBtnRef,
  modalInput,
  onChangeInput,
  modalChecked,
  onChangeChecked,
  modalSubmitting,
  modalError,
  onAction,
}: {
  activeModal: HubModalViewModel;
  containerRef: React.RefObject<HTMLDivElement | null>;
  cancelBtnRef: React.RefObject<HTMLButtonElement | null>;
  modalInput: string;
  onChangeInput: (next: string) => void;
  modalChecked: boolean;
  onChangeChecked: (next: boolean) => void;
  modalSubmitting: boolean;
  modalError: string | null;
  onAction: (action: 'confirm' | 'cancel') => void;
}) {
  return (
    <div className="nv-modal-backdrop nv-z-confirm" role="dialog" aria-modal="true" aria-label={activeModal.title}>
      <div className="nv-modal" ref={containerRef} style={{ maxWidth: 560 }}>
        <div className="nv-modal-head">
          <strong>{activeModal.title}</strong>
        </div>
        <div className="nv-modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <p style={{ margin: 0, lineHeight: 1.5 }}>{activeModal.message}</p>
          {activeModal.detail && (
            <pre
              style={{
                margin: 0,
                padding: 10,
                borderRadius: 'var(--nv-radius)',
                background: 'var(--nv-subtle)',
                border: '1px solid var(--nv-border)',
                fontFamily: 'var(--nv-font-mono)',
                fontSize: 12,
                whiteSpace: 'pre-wrap',
                overflowX: 'auto',
              }}
            >
              {activeModal.detail}
            </pre>
          )}
          {activeModal.warning && <div className="nv-banner warn">{activeModal.warning}</div>}
          {activeModal.inputSpec && (
            <label style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12.5 }}>
              <strong>{activeModal.inputSpec.label}</strong>
              {activeModal.inputSpec.multiline ? (
                <textarea
                  className="nv-select"
                  rows={3}
                  style={{ padding: 8, fontFamily: 'inherit' }}
                  placeholder={activeModal.inputSpec.placeholder}
                  value={modalInput}
                  onChange={e => onChangeInput(e.target.value)}
                  autoFocus
                />
              ) : (
                <input
                  type="text"
                  className="nv-select"
                  style={{ padding: '7px 10px' }}
                  placeholder={activeModal.inputSpec.placeholder}
                  value={modalInput}
                  onChange={e => onChangeInput(e.target.value)}
                  autoFocus
                />
              )}
            </label>
          )}
          {activeModal.checkboxSpec && (
            <label
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                fontSize: 12.5,
                cursor: 'pointer',
                userSelect: 'none',
              }}
            >
              <input
                type="checkbox"
                checked={modalChecked}
                onChange={e => onChangeChecked(e.target.checked)}
                disabled={modalSubmitting}
              />
              <span>{activeModal.checkboxSpec.label}</span>
            </label>
          )}
          {modalError && <div className="nv-banner err">{modalError}</div>}
        </div>
        <div className="nv-modal-foot">
          <button
            ref={cancelBtnRef}
            type="button"
            className="nv-btn nv-btn-secondary"
            disabled={modalSubmitting}
            onClick={() => onAction('cancel')}
          >
            {activeModal.cancelLabel ?? 'Cancel'}
          </button>
          <button
            type="button"
            className="nv-btn"
            style={activeModal.danger ? { background: 'var(--nv-err)' } : undefined}
            disabled={modalSubmitting}
            onClick={() => onAction('confirm')}
          >
            {modalSubmitting ? 'Working…' : activeModal.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

export function HubRenameSpaceModal({
  renameModal,
  onChangeValue,
  onClose,
  onSave,
}: {
  renameModal: { spaceId: string; value: string };
  onChangeValue: (next: string) => void;
  onClose: () => void;
  onSave: (spaceId: string, trimmedName: string) => void;
}) {
  return (
    <div
      className="nv-modal-backdrop nv-z-rename"
      role="dialog"
      aria-modal="true"
      aria-label="Rename project space"
      onClick={e => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <form
        className="nv-modal"
        style={{ maxWidth: 440 }}
        onSubmit={e => {
          e.preventDefault();
          const trimmed = renameModal.value.trim();
          if (!trimmed) return;
          onSave(renameModal.spaceId, trimmed);
        }}
      >
        <div className="nv-modal-head">
          <strong>Rename project space</strong>
        </div>
        <div className="nv-modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12.5 }}>
            <span>Space name</span>
            <input
              type="text"
              className="nv-select"
              style={{ padding: '7px 10px' }}
              value={renameModal.value}
              maxLength={80}
              onChange={e => onChangeValue(e.target.value)}
              autoFocus
            />
          </label>
        </div>
        <div className="nv-modal-foot">
          <button type="button" className="nv-btn nv-btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="nv-btn" disabled={!renameModal.value.trim()}>
            Save name
          </button>
        </div>
      </form>
    </div>
  );
}

export function HubRestartOverlay({ message }: { message: string }) {
  return (
    <div className="nv-restart-overlay" role="status" aria-live="polite" aria-label="Restarting Hub">
      <div className="nv-restart-card">
        <SpinnerIcon size={22} />
        <div>
          <strong>Restarting Newview Hub…</strong>
          <div style={{ fontSize: 12.5, color: 'var(--nv-muted)', marginTop: 3 }}>{message}</div>
        </div>
      </div>
    </div>
  );
}

export function HubToastStack({
  toasts,
  onDismiss,
}: {
  toasts: ToastEntry[];
  onDismiss: (id: number) => void;
}) {
  if (toasts.length === 0) return null;
  return (
    <div className="nv-toast-stack" role="status" aria-live="polite">
      {toasts.map(toast => (
        <div key={toast.id} className={`nv-toast ${toast.level}`}>
          <span>{toast.message}</span>
          <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
            {toast.copyText && (
              <button
                type="button"
                className="nv-btn nv-btn-secondary"
                onClick={() => {
                  void navigator.clipboard?.writeText(toast.copyText!);
                }}
              >
                Copy
              </button>
            )}
            <button
              type="button"
              className="nv-btn nv-btn-secondary"
              aria-label="Dismiss notification"
              onClick={() => onDismiss(toast.id)}
            >
              ×
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}
