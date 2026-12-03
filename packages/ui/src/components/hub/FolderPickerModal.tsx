import React from 'react';
import type { HubSpaceSummary } from '@newview/engine/protocol';
import { SpinnerIcon } from '../../icons.js';
import type { FolderPickerState } from './hubTypes.js';

export function FolderPickerModal({
  folderPicker,
  recentRepos,
  spaces,
  onClose,
  onSetPicker,
  onLoadFolderPath,
  onConfirmFolderPath,
  onSelectSpace,
}: {
  folderPicker: FolderPickerState;
  recentRepos?: string[];
  spaces: HubSpaceSummary[];
  onClose: () => void;
  onSetPicker: React.Dispatch<React.SetStateAction<FolderPickerState | null>>;
  onLoadFolderPath: (dirPath?: string, fallbackToHome?: boolean, showHiddenOverride?: boolean) => void;
  onConfirmFolderPath: (selectedPath: string) => void;
  onSelectSpace: (spaceId: string) => void;
}) {
  return (
    <div
      className="nv-modal-backdrop nv-z-folder"
      role="dialog"
      aria-modal="true"
      aria-label={folderPicker.title}
      onClick={e => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="nv-modal" style={{ maxWidth: 680 }}>
        <div className="nv-modal-head">
          <strong>{folderPicker.title}</strong>
          <button type="button" className="nv-btn nv-btn-secondary" onClick={onClose}>
            Close
          </button>
        </div>
        <div className="nv-modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'flex', gap: 6 }}>
            <input
              type="text"
              className="nv-select"
              style={{ flex: 1, padding: '6px 10px' }}
              placeholder="Enter local folder path…"
              value={folderPicker.manualPath}
              onChange={e => onSetPicker(prev => (prev ? { ...prev, manualPath: e.target.value } : prev))}
            />
            <button
              type="button"
              className="nv-btn nv-btn-secondary"
              onClick={() => onLoadFolderPath(folderPicker.manualPath || undefined)}
            >
              Browse
            </button>
            <button
              type="button"
              className="nv-btn"
              disabled={!folderPicker.manualPath.trim()}
              onClick={() => onConfirmFolderPath(folderPicker.manualPath)}
            >
              Select
            </button>
          </div>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between' }}>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
              {folderPicker.data?.parentPath !== null && folderPicker.data?.parentPath !== undefined && (
                <button
                  type="button"
                  className="nv-btn nv-btn-secondary"
                  onClick={() => onLoadFolderPath(folderPicker.data!.parentPath!)}
                >
                  ↑ Parent folder
                </button>
              )}
              {folderPicker.data?.hasDriveRoots && folderPicker.data.currentPath !== '__roots__' && (
                <button
                  type="button"
                  className="nv-btn nv-btn-secondary"
                  onClick={() => onLoadFolderPath('__roots__')}
                >
                  Drives
                </button>
              )}
              {folderPicker.data && (
                <span style={{ fontSize: 12, color: 'var(--nv-muted)', fontFamily: 'var(--nv-font-mono)' }}>
                  {folderPicker.data.currentPath === '__roots__'
                    ? 'Available Drives'
                    : folderPicker.data.currentPath}
                </span>
              )}
            </div>
            <label
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                fontSize: 12,
                color: 'var(--nv-muted)',
                cursor: 'pointer',
                userSelect: 'none',
              }}
            >
              <input
                type="checkbox"
                checked={folderPicker.showHidden}
                onChange={e => {
                  const nextHidden = e.target.checked;
                  onSetPicker(prev => (prev ? { ...prev, showHidden: nextHidden } : prev));
                  onLoadFolderPath(folderPicker.data?.currentPath, false, nextHidden);
                }}
              />
              <span>Show hidden folders</span>
            </label>
          </div>

          {(folderPicker.purpose === 'addRepo' || folderPicker.purpose === 'addRepoToSpace') &&
            recentRepos &&
            recentRepos.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ fontSize: 11.5, fontWeight: 700, textTransform: 'uppercase', color: 'var(--nv-muted)' }}>
                  Recent repositories
                </div>
                <div
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 4,
                    maxHeight: 145,
                    overflowY: 'auto',
                    border: '1px solid var(--nv-border)',
                    borderRadius: 'var(--nv-radius)',
                    padding: 4,
                  }}
                >
                  {recentRepos.map(recentPath => {
                    const ownerSpace = spaces.find(sp => sp.repoPaths.includes(recentPath));
                    const alreadyInTargetSpace =
                      folderPicker.purpose === 'addRepoToSpace' &&
                      Boolean(ownerSpace && ownerSpace.id === folderPicker.spaceId);
                    return (
                      <div
                        key={recentPath}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 8,
                          padding: '4px 6px',
                          borderRadius: 4,
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flex: 1 }}>
                          <span
                            style={{
                              fontSize: 12,
                              fontFamily: 'var(--nv-font-mono)',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                            title={recentPath}
                          >
                            {recentPath}
                          </span>
                          {ownerSpace && (
                            <span className="nv-pill" style={{ flexShrink: 0 }}>
                              In space: {ownerSpace.name}
                            </span>
                          )}
                        </div>
                        {folderPicker.purpose === 'addRepo' && ownerSpace ? (
                          <button
                            type="button"
                            className="nv-btn nv-btn-secondary"
                            onClick={() => {
                              onSelectSpace(ownerSpace.id);
                              onClose();
                            }}
                          >
                            Switch
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="nv-btn nv-btn-secondary"
                            disabled={alreadyInTargetSpace}
                            onClick={() => onConfirmFolderPath(recentPath)}
                          >
                            {alreadyInTargetSpace
                              ? 'In space'
                              : folderPicker.purpose === 'addRepoToSpace'
                                ? 'Add'
                                : 'Reopen'}
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

          {folderPicker.loading && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <SpinnerIcon size={14} />
              <span>Listing folders…</span>
            </div>
          )}
          {folderPicker.error && <div className="nv-banner err">{folderPicker.error}</div>}
          {folderPicker.data?.truncated && (
            <div className="nv-banner info">Showing first 500 directories. Type a path above to narrow down.</div>
          )}

          {folderPicker.data && (
            <>
              <input
                type="search"
                className="nv-select"
                style={{ padding: '6px 10px' }}
                placeholder="Filter folders in current directory…"
                aria-label="Filter folders"
                value={folderPicker.filterQuery}
                onChange={e => onSetPicker(prev => (prev ? { ...prev, filterQuery: e.target.value } : prev))}
              />
              <div
                style={{
                  maxHeight: 340,
                  overflowY: 'auto',
                  border: '1px solid var(--nv-border)',
                  borderRadius: 'var(--nv-radius)',
                }}
              >
                {(() => {
                  const q = folderPicker.filterQuery.trim().toLowerCase();
                  const filtered = q
                    ? folderPicker.data.entries.filter(entry => entry.name.toLowerCase().includes(q))
                    : folderPicker.data.entries;
                  if (filtered.length === 0) {
                    return (
                      <div style={{ padding: 12, color: 'var(--nv-muted)', fontSize: 12.5 }}>
                        {q ? 'No folders match that filter.' : 'No subdirectories found.'}
                      </div>
                    );
                  }
                  return filtered.map(entry => (
                    <div
                      key={entry.path}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        padding: '6px 10px',
                        borderBottom: '1px solid var(--nv-border)',
                      }}
                    >
                      <button
                        type="button"
                        style={{
                          background: 'transparent',
                          border: 'none',
                          color: 'var(--nv-fg)',
                          textAlign: 'left',
                          flex: 1,
                          display: 'flex',
                          alignItems: 'center',
                          gap: 8,
                        }}
                        onClick={() => onLoadFolderPath(entry.path)}
                      >
                        <span>📁 {entry.name}</span>
                        {entry.isGitRepo && <span className="nv-pill nv-pill-ok">git</span>}
                        {entry.isBareRepo && <span className="nv-pill nv-pill-warn">bare</span>}
                      </button>
                      <button
                        type="button"
                        className="nv-btn nv-btn-secondary"
                        onClick={() => onConfirmFolderPath(entry.path)}
                      >
                        Use
                      </button>
                    </div>
                  ));
                })()}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
