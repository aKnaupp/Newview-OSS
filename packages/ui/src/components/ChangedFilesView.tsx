import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChangedFileViewModel, CodeBlockViewModel, RepoLegendEntry } from '@newview/engine/protocol';
import { useHostTransport } from '../transport.js';
import { copyTextToClipboard } from '../clipboard.js';
import { ChevronDownIcon, CopyIcon, FolderIcon, SpinnerIcon } from '../icons.js';
import { DiffCard } from './DiffCard.js';

type StatusFilter = 'all' | 'unexplained' | 'partial' | 'explained' | 'excluded';
type ChangedFilesLayout = 'tree' | 'flat';

const LAYOUT_STORAGE_KEY = 'newview.ui.changedFilesLayout';
const MAX_BULK_EXPAND = 10;
const MAX_CONCURRENT_DIFF_LOADS = 3;

function loadSavedLayout(): ChangedFilesLayout {
  if (typeof window === 'undefined') return 'tree';
  try {
    return window.localStorage.getItem(LAYOUT_STORAGE_KEY) === 'flat' ? 'flat' : 'tree';
  } catch {
    return 'tree';
  }
}

function fileKey(repo: string, path: string): string {
  return `${repo}\0${path}`;
}

function statusPillClass(status: ChangedFileViewModel['coverageStatus']): string {
  if (status === 'explained') return 'nv-pill-ok';
  if (status === 'unexplained' || status === 'partial') return 'nv-pill-warn';
  return '';
}

export interface ChangedFilesTreeFolderNode {
  kind: 'folder';
  id: string;
  label: string;
  repo?: string;
  fileCount: number;
  addedLines: number;
  removedLines: number;
  children: ChangedFilesTreeNode[];
}

export interface ChangedFilesTreeFileNode {
  kind: 'file';
  id: string;
  name: string;
  file: ChangedFileViewModel;
  ancestorFolderIds: string[];
}

export type ChangedFilesTreeNode = ChangedFilesTreeFolderNode | ChangedFilesTreeFileNode;

interface MutableFolder {
  id: string;
  name: string;
  repo?: string;
  subfolders: Map<string, MutableFolder>;
  files: Array<{ name: string; file: ChangedFileViewModel }>;
}

/**
 * Pure tree builder for `ChangedFilesView` grouping changed files into directories with
 * single-child folder chain compaction (e.g. `packages/cli/src/hub`), cumulative `+A/-R` stats,
 * and automatic omission of redundant top-level repo roots when only 1 repo is present.
 */
export function buildChangedFilesTree(
  files: ChangedFileViewModel[],
  multiRepo: boolean,
): ChangedFilesTreeNode[] {
  const root: MutableFolder = {
    id: '',
    name: '',
    subfolders: new Map(),
    files: [],
  };

  for (const f of files) {
    const cleanPath = f.path.replace(/\\/g, '/').replace(/^\/+/, '');
    const segments = cleanPath.split('/').filter(Boolean);
    const fileName = segments.pop() ?? cleanPath;
    const dirSegments = multiRepo ? [f.repo, ...segments] : segments;

    let cursor = root;
    for (let i = 0; i < dirSegments.length; i++) {
      const seg = dirSegments[i];
      const nextId = cursor.id ? `${cursor.id}/${seg}` : seg;
      let child = cursor.subfolders.get(seg);
      if (!child) {
        child = {
          id: nextId,
          name: seg,
          repo: multiRepo && i === 0 ? f.repo : cursor.repo,
          subfolders: new Map(),
          files: [],
        };
        cursor.subfolders.set(seg, child);
      }
      cursor = child;
    }
    cursor.files.push({ name: fileName, file: f });
  }

  const finalizeFolder = (
    node: MutableFolder,
    ancestorIds: string[],
  ): ChangedFilesTreeFolderNode => {
    // Compact single-child directory chains (never compacting across a top-level multi-repo boundary if avoidable)
    let current = node;
    const labels: string[] = [current.name];
    while (current.files.length === 0 && current.subfolders.size === 1) {
      const onlyChild = current.subfolders.values().next().value!;
      labels.push(onlyChild.name);
      current = onlyChild;
    }

    const folderId = current.id;
    const nextAncestors = [...ancestorIds, folderId];

    const subNodes: ChangedFilesTreeFolderNode[] = [...current.subfolders.values()]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(sub => finalizeFolder(sub, nextAncestors));

    const fileNodes: ChangedFilesTreeFileNode[] = [...current.files]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(entry => ({
        kind: 'file',
        id: fileKey(entry.file.repo, entry.file.path),
        name: entry.name,
        file: entry.file,
        ancestorFolderIds: nextAncestors,
      }));

    let fileCount = fileNodes.length;
    let addedLines = 0;
    let removedLines = 0;
    for (const fn of fileNodes) {
      addedLines += fn.file.addedLines;
      removedLines += fn.file.removedLines;
    }
    for (const sf of subNodes) {
      fileCount += sf.fileCount;
      addedLines += sf.addedLines;
      removedLines += sf.removedLines;
    }

    return {
      kind: 'folder',
      id: folderId,
      label: labels.join('/'),
      ...(node.repo ? { repo: node.repo } : {}),
      fileCount,
      addedLines,
      removedLines,
      children: [...subNodes, ...fileNodes],
    };
  };

  const topFolders = [...root.subfolders.values()]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(sub => finalizeFolder(sub, []));

  const topFiles: ChangedFilesTreeFileNode[] = [...root.files]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(entry => ({
      kind: 'file',
      id: fileKey(entry.file.repo, entry.file.path),
      name: entry.name,
      file: entry.file,
      ancestorFolderIds: [],
    }));

  return [...topFolders, ...topFiles];
}

function collectAncestorMap(nodes: ChangedFilesTreeNode[], out: Map<string, string[]>): void {
  for (const n of nodes) {
    if (n.kind === 'file') {
      out.set(n.id, n.ancestorFolderIds);
    } else {
      collectAncestorMap(n.children, out);
    }
  }
}

export function ChangedFilesView({
  files,
  repoLegend,
  documentKey,
}: {
  files: ChangedFileViewModel[];
  repoLegend: RepoLegendEntry[];
  documentKey: string;
}) {
  const transport = useHostTransport();
  const [search, setSearch] = useState('');
  const [repoFilter, setRepoFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [showGuideFiles, setShowGuideFiles] = useState(false);
  const [layout, setLayout] = useState<ChangedFilesLayout>(loadSavedLayout);
  const [collapsedFolders, setCollapsedFolders] = useState<Set<string>>(() => new Set());
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set());
  const [loadedBlocks, setLoadedBlocks] = useState<
    Record<string, { block?: CodeBlockViewModel; error?: string; loading?: boolean }>
  >({});
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const copiedTimerRef = useRef<number | null>(null);

  // Bounded concurrency queue (max 3 in-flight) so bulk expand never saturates HTTP/1.1 connection pool!
  const pendingLoadQueueRef = useRef<Array<{ repo: string; path: string; key: string }>>([]);
  const inFlightKeysRef = useRef<Set<string>>(new Set());

  const drainLoadQueue = useCallback(() => {
    while (inFlightKeysRef.current.size < MAX_CONCURRENT_DIFF_LOADS && pendingLoadQueueRef.current.length > 0) {
      const next = pendingLoadQueueRef.current.shift()!;
      if (inFlightKeysRef.current.has(next.key)) continue;
      inFlightKeysRef.current.add(next.key);
      transport.sendIntent({ type: 'loadChangedFileDiff', repo: next.repo, path: next.path });
    }
  }, [transport]);

  const enqueueDiffLoad = useCallback(
    (repo: string, path: string) => {
      const key = fileKey(repo, path);
      if (inFlightKeysRef.current.has(key)) return;
      if (pendingLoadQueueRef.current.some(item => item.key === key)) return;
      setLoadedBlocks(prev => ({ ...prev, [key]: { loading: true } }));
      pendingLoadQueueRef.current.push({ repo, path, key });
      drainLoadQueue();
    },
    [drainLoadQueue],
  );

  // Reset cached inline diffs and queue when switching guides or commits
  useEffect(() => {
    setExpandedKeys(new Set());
    setLoadedBlocks({});
    setCollapsedFolders(new Set());
    pendingLoadQueueRef.current = [];
    inFlightKeysRef.current.clear();
  }, [documentKey]);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    };
  }, []);

  useEffect(() => {
    return transport.subscribe(msg => {
      if (msg.type === 'changedFileDiffLoaded') {
        const key = fileKey(msg.repo, msg.path);
        inFlightKeysRef.current.delete(key);
        setLoadedBlocks(prev => ({
          ...prev,
          [key]: { block: msg.block, error: msg.error, loading: false },
        }));
        drainLoadQueue();
      }
    });
  }, [transport, drainLoadQueue]);

  const setPersistedLayout = (next: ChangedFilesLayout) => {
    setLayout(next);
    try {
      window.localStorage.setItem(LAYOUT_STORAGE_KEY, next);
    } catch {
      // ignore storage errors
    }
  };

  const colorByRepo = useMemo(
    () => new Map(repoLegend.map(r => [r.alias, r.color])),
    [repoLegend],
  );
  const repos = useMemo(() => [...new Set(files.map(f => f.repo))], [files]);
  const guideFileCount = useMemo(() => files.filter(f => f.isGuideFile).length, [files]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return files.filter(f => {
      if (!showGuideFiles && f.isGuideFile) return false;
      if (repoFilter !== 'all' && f.repo !== repoFilter) return false;
      if (statusFilter === 'unexplained' && f.coverageStatus !== 'unexplained') return false;
      if (statusFilter === 'partial' && f.coverageStatus !== 'partial') return false;
      if (statusFilter === 'explained' && f.coverageStatus !== 'explained') return false;
      if (statusFilter === 'excluded' && f.coverageStatus !== 'excluded' && f.coverageStatus !== 'regenerated') {
        return false;
      }
      if (q) {
        const haystack = `${f.repo}/${f.path} ${f.beforePath ?? ''}`.toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
  }, [files, showGuideFiles, repoFilter, statusFilter, search]);

  const multiRepoTree = repos.length > 1 && repoFilter === 'all';
  const treeNodes = useMemo(
    () => (layout === 'tree' ? buildChangedFilesTree(filtered, multiRepoTree) : []),
    [layout, filtered, multiRepoTree],
  );
  const ancestorFoldersByFile = useMemo(() => {
    const map = new Map<string, string[]>();
    if (layout === 'tree') collectAncestorMap(treeNodes, map);
    return map;
  }, [layout, treeNodes]);

  const toggleExpand = (f: ChangedFileViewModel) => {
    const key = fileKey(f.repo, f.path);
    const next = new Set(expandedKeys);
    if (next.has(key)) {
      next.delete(key);
      setExpandedKeys(next);
      return;
    }
    next.add(key);
    setExpandedKeys(next);
    const existing = loadedBlocks[key];
    if (!existing || existing.error) {
      enqueueDiffLoad(f.repo, f.path);
    }
  };

  const handleBulkExpand = () => {
    const batch = filtered.slice(0, MAX_BULK_EXPAND);
    if (batch.length === 0) return;
    const nextExpanded = new Set(expandedKeys);
    const nextCollapsedFolders = new Set(collapsedFolders);
    for (const f of batch) {
      const key = fileKey(f.repo, f.path);
      nextExpanded.add(key);
      const ancestors = ancestorFoldersByFile.get(key);
      if (ancestors) {
        for (const fid of ancestors) nextCollapsedFolders.delete(fid);
      }
      const existing = loadedBlocks[key];
      if (!existing || existing.error) {
        enqueueDiffLoad(f.repo, f.path);
      }
    }
    setExpandedKeys(nextExpanded);
    setCollapsedFolders(nextCollapsedFolders);
  };

  const handleCollapseAll = () => {
    setExpandedKeys(new Set());
    pendingLoadQueueRef.current = [];
  };

  const handleCopyFilePath = async (f: ChangedFileViewModel) => {
    const key = fileKey(f.repo, f.path);
    const target = f.afterPath ?? f.path;
    const ok = await copyTextToClipboard(target);
    if (!ok) return;
    setCopiedKey(key);
    if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = window.setTimeout(() => {
      copiedTimerRef.current = null;
      setCopiedKey(null);
    }, 1500);
  };

  const toggleFolder = (folderId: string) => {
    setCollapsedFolders(prev => {
      const next = new Set(prev);
      if (next.has(folderId)) next.delete(folderId);
      else next.add(folderId);
      return next;
    });
  };

  const isSearching = search.trim().length > 0;
  const bulkTargetCount = Math.min(filtered.length, MAX_BULK_EXPAND);
  const allBatchExpanded =
    bulkTargetCount > 0 && filtered.slice(0, bulkTargetCount).every(f => expandedKeys.has(fileKey(f.repo, f.path)));

  const renderFileItem = (f: ChangedFileViewModel, displayName?: string, depth = 0) => {
    const key = fileKey(f.repo, f.path);
    const expanded = expandedKeys.has(key);
    const state = loadedBlocks[key];
    const fullPathDisplay =
      f.beforePath && f.afterPath && f.beforePath !== f.afterPath
        ? `${f.beforePath} → ${f.afterPath}`
        : f.path;
    const labelText = displayName ?? fullPathDisplay;
    const renameSuffix =
      displayName && f.beforePath && f.afterPath && f.beforePath !== f.afterPath
        ? ` ← ${f.beforePath}`
        : '';
    const repoColor = colorByRepo.get(f.repo) ?? '#3b82f6';
    const isCopied = copiedKey === key;

    return (
      <div
        key={key}
        className={`nv-changed-item ${expanded ? 'expanded' : 'collapsed'}`}
        style={depth > 0 ? { marginLeft: Math.min(depth * 14, 70) } : undefined}
      >
        <div className="nv-changed-row">
          <button
            type="button"
            className="nv-changed-toggle"
            onClick={() => toggleExpand(f)}
            aria-expanded={expanded}
            title={fullPathDisplay}
          >
            <span className="nv-changed-caret" aria-hidden="true">
              {expanded ? '▾' : '▸'}
            </span>
            <span className="nv-dot" style={{ background: repoColor }} />
            {(layout === 'flat' || repos.length > 1) && <span className="nv-pill">{f.repo}</span>}
            <span className="nv-diff-path">
              {labelText}
              {renameSuffix && <span style={{ color: 'var(--nv-muted)', fontWeight: 400 }}>{renameSuffix}</span>}
            </span>
            <span className="nv-pill">{f.change}</span>
            <span className={`nv-pill ${statusPillClass(f.coverageStatus)}`}>{f.coverageStatus}</span>
            {(f.addedLines > 0 || f.removedLines > 0) && (
              <span style={{ fontSize: 11.5, color: 'var(--nv-muted)' }}>
                <span style={{ color: 'var(--nv-ok)' }}>+{f.addedLines}</span>{' '}
                <span style={{ color: 'var(--nv-err)' }}>-{f.removedLines}</span>
              </span>
            )}
          </button>

          <div className="nv-actions">
            <button
              type="button"
              className="nv-copy-path-btn"
              onClick={() => void handleCopyFilePath(f)}
              title={`Copy path: ${f.afterPath ?? f.path}`}
              aria-label={`Copy path ${f.afterPath ?? f.path}`}
            >
              <CopyIcon size={11} />
              {isCopied && <span>Copied</span>}
            </button>
            {f.linkedSteps.map(ls => (
              <button
                key={`${ls.repo}:${ls.guide}:${ls.stepId}`}
                type="button"
                className="nv-chip"
                onClick={() =>
                  transport.sendIntent({
                    type: 'selectStep',
                    stepId: ls.stepId,
                    repo: ls.repo,
                    guide: ls.guide,
                  })
                }
                title={`Jump to step "${ls.title}"`}
              >
                Step: {ls.title}
              </button>
            ))}
            <button
              type="button"
              className="nv-btn-ghost"
              onClick={() =>
                transport.sendIntent({ type: 'openChangedFileDiff', repo: f.repo, path: f.path })
              }
            >
              Full diff
            </button>
            {f.localFilePath && (
              <button
                type="button"
                className="nv-btn-ghost"
                onClick={() =>
                  transport.sendIntent({
                    type: 'openLocalCopy',
                    path: f.localFilePath!,
                    line: 1,
                    repo: f.repo,
                  })
                }
              >
                Open in IDE
              </button>
            )}
          </div>
        </div>

        {expanded && (
          <div className="nv-changed-body">
            {state?.loading ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: 10, fontSize: 12, color: 'var(--nv-muted)' }}>
                <SpinnerIcon size={14} />
                <span>Loading diff for {f.path}…</span>
              </div>
            ) : state?.error ? (
              <div className="nv-diag-item error" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <span>{state.error}</span>
                <button
                  type="button"
                  className="nv-btn-ghost"
                  onClick={() => enqueueDiffLoad(f.repo, f.path)}
                >
                  Retry
                </button>
              </div>
            ) : state?.block ? (
              <DiffCard
                block={state.block}
                repoColor={repoColor}
                diffMode="full"
                allowContextExpand={false}
                onOpenFullDiff={() =>
                  transport.sendIntent({ type: 'openChangedFileDiff', repo: f.repo, path: f.path })
                }
              />
            ) : null}
          </div>
        )}
      </div>
    );
  };

  const renderTreeNodes = (nodes: ChangedFilesTreeNode[], depth = 0): React.ReactNode =>
    nodes.map(node => {
      if (node.kind === 'file') {
        return renderFileItem(node.file, node.name, depth);
      }
      const isCollapsed = !isSearching && collapsedFolders.has(node.id);
      return (
        <div key={`folder:${node.id}`} className="nv-tree-folder-group">
          <button
            type="button"
            className="nv-tree-folder-row"
            style={depth > 0 ? { marginLeft: Math.min(depth * 14, 70) } : undefined}
            aria-expanded={!isCollapsed}
            onClick={() => toggleFolder(node.id)}
          >
            <ChevronDownIcon rotated={isCollapsed} />
            <FolderIcon size={13} open={!isCollapsed} />
            <span className="nv-tree-folder-label">{node.label}</span>
            <span className="nv-pill">{node.fileCount}</span>
            {(node.addedLines > 0 || node.removedLines > 0) && (
              <span style={{ fontSize: 11.5, color: 'var(--nv-muted)', marginLeft: 'auto' }}>
                <span style={{ color: 'var(--nv-ok)' }}>+{node.addedLines}</span>{' '}
                <span style={{ color: 'var(--nv-err)' }}>-{node.removedLines}</span>
              </span>
            )}
          </button>
          {!isCollapsed && <div className="nv-tree-folder-children">{renderTreeNodes(node.children, depth + 1)}</div>}
        </div>
      );
    });

  return (
    <section className="nv-card" aria-label="Changed files in pull request">
      <div className="nv-changed-toolbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', flex: 1 }}>
          <input
            type="search"
            className="nv-input"
            placeholder="Filter changed files by path…"
            value={search}
            onChange={e => setSearch(e.target.value)}
            aria-label="Filter changed files by path"
          />
          <div className="nv-segmented" role="group" aria-label="Changed files view layout">
            <button
              type="button"
              className={`nv-chip ${layout === 'tree' ? 'active' : ''}`}
              aria-pressed={layout === 'tree'}
              onClick={() => setPersistedLayout('tree')}
            >
              Tree
            </button>
            <button
              type="button"
              className={`nv-chip ${layout === 'flat' ? 'active' : ''}`}
              aria-pressed={layout === 'flat'}
              onClick={() => setPersistedLayout('flat')}
            >
              Flat
            </button>
          </div>
          {repos.length > 1 && (
            <div className="nv-actions">
              <button
                type="button"
                className={`nv-chip ${repoFilter === 'all' ? 'active' : ''}`}
                onClick={() => setRepoFilter('all')}
              >
                All repos ({repos.length})
              </button>
              {repos.map(r => (
                <button
                  key={r}
                  type="button"
                  className={`nv-chip ${repoFilter === r ? 'active' : ''}`}
                  onClick={() => setRepoFilter(r)}
                >
                  {r}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="nv-actions">
          {(['all', 'unexplained', 'partial', 'explained', 'excluded'] as StatusFilter[]).map(st => (
            <button
              key={st}
              type="button"
              className={`nv-chip ${statusFilter === st ? 'active' : ''}`}
              onClick={() => setStatusFilter(st)}
            >
              {st === 'all'
                ? 'All'
                : st === 'excluded'
                  ? 'Excluded / Regen'
                  : st[0].toUpperCase() + st.slice(1)}
            </button>
          ))}
          {guideFileCount > 0 && (
            <button
              type="button"
              className={`nv-chip ${showGuideFiles ? 'active' : ''}`}
              onClick={() => setShowGuideFiles(s => !s)}
              aria-pressed={showGuideFiles}
            >
              Show guide files ({guideFileCount})
            </button>
          )}
          {filtered.length > 0 && !allBatchExpanded && (
            <button
              type="button"
              className="nv-btn-ghost"
              onClick={handleBulkExpand}
              title={
                filtered.length > MAX_BULK_EXPAND
                  ? `Expands the first ${MAX_BULK_EXPAND} visible files (batched to keep browser responsive)`
                  : 'Expand all visible changed files'
              }
            >
              {filtered.length > MAX_BULK_EXPAND
                ? `Expand first ${MAX_BULK_EXPAND} (of ${filtered.length})`
                : `Expand all (${filtered.length})`}
            </button>
          )}
          {expandedKeys.size > 0 && (
            <button type="button" className="nv-btn-ghost" onClick={handleCollapseAll}>
              Collapse all
            </button>
          )}
        </div>
      </div>

      {filtered.length === 0 ? (
        <div style={{ padding: '16px 4px', fontSize: 12.5, color: 'var(--nv-muted)' }}>
          No changed files match the current filter.
        </div>
      ) : layout === 'tree' ? (
        <div className="nv-changed-list">{renderTreeNodes(treeNodes, 0)}</div>
      ) : (
        <div className="nv-changed-list">{filtered.map(f => renderFileItem(f))}</div>
      )}
    </section>
  );
}
