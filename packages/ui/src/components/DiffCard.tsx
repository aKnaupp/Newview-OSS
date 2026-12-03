import React, { Component, type ErrorInfo, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PatchDiff } from '@pierre/diffs/react';
import { getDefaultDiffStyle, type CodeBlockViewModel } from '@newview/engine/protocol';
import { useHostTransport } from '../transport.js';
import { useNvThemeType } from '../theme.js';
import { useUiPreferences } from '../preferences.js';
import { copyTextToClipboard } from '../clipboard.js';
import { ChevronDownIcon, CopyIcon } from '../icons.js';
import { isMarkdownPath, MarkdownPreviewView } from '../markdown.js';

export { getDefaultDiffStyle };

const LARGE_DIFF_LINE_LIMIT = 400;
const PATCH_DIFF_MAX_CELLS = 160_000;

// Stagger `<PatchDiff>` Shiki/Shadow-DOM mounts across animation frames so multi-block
// walkthrough steps never block the browser main thread on step navigation.
const pendingPatchMountQueue: Array<() => void> = [];
let patchMountDrainScheduled = false;

function schedulePatchMountDrain(): void {
  if (patchMountDrainScheduled || pendingPatchMountQueue.length === 0) return;
  patchMountDrainScheduled = true;
  const runNext = () => {
    patchMountDrainScheduled = false;
    const cb = pendingPatchMountQueue.shift();
    if (cb) cb();
    if (pendingPatchMountQueue.length > 0) {
      schedulePatchMountDrain();
    }
  };
  if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
    window.requestAnimationFrame(() => {
      window.setTimeout(runNext, 0);
    });
  } else {
    setTimeout(runNext, 0);
  }
}

function enqueuePatchMount(cb: () => void, prioritize = false): () => void {
  if (prioritize) {
    pendingPatchMountQueue.unshift(cb);
  } else {
    pendingPatchMountQueue.push(cb);
  }
  schedulePatchMountDrain();
  return () => {
    const idx = pendingPatchMountQueue.indexOf(cb);
    if (idx >= 0) pendingPatchMountQueue.splice(idx, 1);
  };
}

class DiffErrorBoundary extends Component<
  { fallback: ReactNode; children: ReactNode },
  { hasError: boolean }
> {
  constructor(props: { fallback: ReactNode; children: ReactNode }) {
    super(props);
    this.state = { hasError: false };
  }
  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true };
  }
  override componentDidCatch(_err: Error, _info: ErrorInfo): void {
    // Fallback renders cleanly
  }
  override render(): ReactNode {
    return this.state.hasError ? this.props.fallback : this.props.children;
  }
}

interface BuiltPatchResult {
  patch: string;
  hasEolOnlyChange: boolean;
}

function stripLineEol(s: string): string {
  return s.replace(/\r?\n$/, '');
}

function linesEqualText(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Determines whether a text block represents unchanged context code that should default to
 * `Code only` reading mode (including one-sided `role: 'context'` blocks where `beforeLines` is empty).
 */
export function isUnchangedContextCodeBlock(
  block: Pick<CodeBlockViewModel, 'kind' | 'role' | 'afterLines'>,
  effectiveBeforeLines: string[],
): boolean {
  if (block.kind !== 'text' || block.role !== 'context' || block.afterLines.length === 0) {
    return false;
  }
  return effectiveBeforeLines.length === 0 || linesEqualText(effectiveBeforeLines, block.afterLines);
}

/**
 * Builds an offset-preserving pure-context unified patch (`' '` prefix on every line) for
 * syntax-highlighted `Code only` rendering inside `@pierre/diffs` `<PatchDiff>` without +/- noise.
 */
export function buildPureContextPatch(filePath: string, lines: string[], startLine: number): string {
  if (lines.length === 0) return '';
  const safeStart = Math.max(1, Math.floor(startLine || 1));
  const safePath = filePath || 'file.txt';
  const body = lines.map(line => ` ${stripLineEol(line)}`);
  return [
    `--- a/${safePath}`,
    `+++ b/${safePath}`,
    `@@ -${safeStart},${lines.length} +${safeStart},${lines.length} @@`,
    ...body,
    '',
  ].join('\n');
}

function buildOffsetUnifiedPatch(
  beforePath: string,
  afterPath: string,
  beforeLines: string[],
  afterLines: string[],
  beforeStart: number,
  afterStart: number,
  opts: { suppressBeforeNoNewline?: boolean; suppressAfterNoNewline?: boolean } = {},
): BuiltPatchResult {
  const eolOf = (s: string) => (s.endsWith('\r\n') ? '\r\n' : s.endsWith('\n') ? '\n' : '');
  const aRaw = beforeLines;
  const bRaw = afterLines;
  const a = aRaw.map(stripLineEol);
  const b = bRaw.map(stripLineEol);
  const m = a.length;
  const n = b.length;

  let hasEolOnlyChange = false;
  const bodyLines: string[] = [];

  const pushRemoved = (idx: number) => {
    bodyLines.push(`-${a[idx]}`);
    if (!opts.suppressBeforeNoNewline && idx === m - 1 && eolOf(aRaw[idx]) === '') {
      bodyLines.push('\\ No newline at end of file');
    }
  };
  const pushAdded = (idx: number) => {
    bodyLines.push(`+${b[idx]}`);
    if (!opts.suppressAfterNoNewline && idx === n - 1 && eolOf(bRaw[idx]) === '') {
      bodyLines.push('\\ No newline at end of file');
    }
  };

  if (m === 0 && n > 0) {
    for (let j = 0; j < n; j++) pushAdded(j);
  } else if (n === 0 && m > 0) {
    for (let i = 0; i < m; i++) pushRemoved(i);
  } else if (m * n <= PATCH_DIFF_MAX_CELLS) {
    const dp: Int32Array[] = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      const row = dp[i];
      const nextRow = dp[i + 1];
      for (let j = n - 1; j >= 0; j--) {
        if (aRaw[i] === bRaw[j]) row[j] = nextRow[j + 1] + 1;
        else row[j] = nextRow[j] >= row[j + 1] ? nextRow[j] : row[j + 1];
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (aRaw[i] === bRaw[j]) {
        bodyLines.push(` ${a[i]}`);
        i++;
        j++;
      } else if (a[i] === b[j] && eolOf(aRaw[i]) !== eolOf(bRaw[j])) {
        hasEolOnlyChange = true;
        pushRemoved(i);
        pushAdded(j);
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        pushRemoved(i);
        i++;
      } else {
        pushAdded(j);
        j++;
      }
    }
    while (i < m) pushRemoved(i++);
    while (j < n) pushAdded(j++);
  } else {
    let prefix = 0;
    while (prefix < m && prefix < n && aRaw[prefix] === bRaw[prefix]) prefix++;
    let suffix = 0;
    while (
      suffix < m - prefix &&
      suffix < n - prefix &&
      aRaw[m - 1 - suffix] === bRaw[n - 1 - suffix]
    ) {
      suffix++;
    }
    for (let i = 0; i < prefix; i++) bodyLines.push(` ${a[i]}`);
    for (let i = prefix; i < m - suffix; i++) pushRemoved(i);
    for (let j = prefix; j < n - suffix; j++) pushAdded(j);
    for (let i = m - suffix; i < m; i++) bodyLines.push(` ${a[i]}`);
    if (prefix + suffix < m && prefix + suffix < n) {
      const remSame = m - prefix - suffix === n - prefix - suffix;
      if (remSame) {
        let onlyEol = true;
        for (let k = 0; k < m - prefix - suffix; k++) {
          if (a[prefix + k] !== b[prefix + k]) {
            onlyEol = false;
            break;
          }
        }
        if (onlyEol) hasEolOnlyChange = true;
      }
    }
  }

  const oldHdr = m === 0 ? `${Math.max(0, beforeStart - 1)},0` : `${beforeStart},${m}`;
  const newHdr = n === 0 ? `${Math.max(0, afterStart - 1)},0` : `${afterStart},${n}`;
  const oldLabel = m === 0 ? '/dev/null' : `a/${beforePath}`;
  const newLabel = n === 0 ? '/dev/null' : `b/${afterPath}`;

  return {
    patch: [
      `--- ${oldLabel}`,
      `+++ ${newLabel}`,
      `@@ -${oldHdr} +${newHdr} @@`,
      ...bodyLines,
      '',
    ].join('\n'),
    hasEolOnlyChange,
  };
}

function estimateLineChangeCounts(beforeLines: string[], afterLines: string[]): { added: number; removed: number } {
  const m = beforeLines.length;
  const n = afterLines.length;
  if (m === 0) return { added: n, removed: 0 };
  if (n === 0) return { added: 0, removed: m };
  let prefix = 0;
  while (prefix < m && prefix < n && beforeLines[prefix] === afterLines[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < m - prefix &&
    suffix < n - prefix &&
    beforeLines[m - 1 - suffix] === afterLines[n - 1 - suffix]
  ) {
    suffix++;
  }
  return {
    removed: Math.max(0, m - prefix - suffix),
    added: Math.max(0, n - prefix - suffix),
  };
}

export interface PrecomputedDiffPatch {
  patch: string;
  hasEolOnlyChange: boolean;
  beforeChangedOffsets: Set<number>;
  afterChangedOffsets: Set<number>;
  addedCount: number;
  removedCount: number;
}

function FallbackDiffView({
  beforeLines,
  afterLines,
  beforeStart,
  afterStart,
  beforeLabel,
  afterLabel,
  codeOnly = false,
  wrapLines = false,
  focusLine,
  focusSide,
  precomputedBeforeChanged,
  precomputedAfterChanged,
}: {
  beforeLines: string[];
  afterLines: string[];
  beforeStart: number;
  afterStart: number;
  beforeLabel: string;
  afterLabel: string;
  codeOnly?: boolean;
  wrapLines?: boolean;
  focusLine?: number;
  focusSide?: 'before' | 'after';
  precomputedBeforeChanged?: Set<number>;
  precomputedAfterChanged?: Set<number>;
}) {
  const hasBefore = !codeOnly && beforeLines.length > 0;
  const hasAfter = afterLines.length > 0;
  const wrapRef = useRef<HTMLDivElement | null>(null);

  const { beforeChanged, afterChanged } = useMemo(() => {
    const bSet = new Set<number>();
    const aSet = new Set<number>();
    if (codeOnly) return { beforeChanged: bSet, afterChanged: aSet };
    if (precomputedBeforeChanged && precomputedAfterChanged) {
      return { beforeChanged: precomputedBeforeChanged, afterChanged: precomputedAfterChanged };
    }
    const m = beforeLines.length;
    const n = afterLines.length;
    if (m === 0) {
      for (let j = 0; j < n; j++) aSet.add(j);
      return { beforeChanged: bSet, afterChanged: aSet };
    }
    if (n === 0) {
      for (let i = 0; i < m; i++) bSet.add(i);
      return { beforeChanged: bSet, afterChanged: aSet };
    }
    if (m * n <= PATCH_DIFF_MAX_CELLS) {
      const dp: Int32Array[] = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
      for (let i = m - 1; i >= 0; i--) {
        const row = dp[i];
        const nextRow = dp[i + 1];
        for (let j = n - 1; j >= 0; j--) {
          if (beforeLines[i] === afterLines[j]) row[j] = nextRow[j + 1] + 1;
          else row[j] = nextRow[j] >= row[j + 1] ? nextRow[j] : row[j + 1];
        }
      }
      let i = 0;
      let j = 0;
      while (i < m && j < n) {
        if (beforeLines[i] === afterLines[j]) {
          i++;
          j++;
        } else if (dp[i + 1][j] >= dp[i][j + 1]) {
          bSet.add(i++);
        } else {
          aSet.add(j++);
        }
      }
      while (i < m) bSet.add(i++);
      while (j < n) aSet.add(j++);
    } else {
      let prefix = 0;
      while (prefix < m && prefix < n && beforeLines[prefix] === afterLines[prefix]) prefix++;
      let suffix = 0;
      while (
        suffix < m - prefix &&
        suffix < n - prefix &&
        beforeLines[m - 1 - suffix] === afterLines[n - 1 - suffix]
      ) {
        suffix++;
      }
      for (let i = prefix; i < m - suffix; i++) bSet.add(i);
      for (let j = prefix; j < n - suffix; j++) aSet.add(j);
    }
    return { beforeChanged: bSet, afterChanged: aSet };
  }, [beforeLines, afterLines, codeOnly, precomputedBeforeChanged, precomputedAfterChanged]);

  useEffect(() => {
    if (!focusLine || !wrapRef.current) return;
    const el = wrapRef.current.querySelector('.nv-code-line-focus') as HTMLElement | null;
    if (el) {
      el.scrollIntoView({ block: 'center', behavior: 'instant' as ScrollBehavior });
    }
  }, [focusLine, focusSide, codeOnly]);

  const effectiveFocusSide = focusSide === 'before' && hasBefore ? 'before' : 'after';

  return (
    <div
      ref={wrapRef}
      className={`nv-code-fallback ${hasBefore && hasAfter ? '' : 'single'} ${wrapLines ? 'nv-wrap-lines' : ''}`}
    >
      {hasBefore && (
        <div className="nv-code-pane">
          <div className="nv-code-pane-label">{beforeLabel}</div>
          {beforeLines.map((line, i) => {
            const lineNo = beforeStart + i;
            const isFocus = focusLine === lineNo && effectiveFocusSide === 'before';
            return (
              <div
                key={i}
                className={`nv-code-line ${beforeChanged.has(i) ? 'before' : ''} ${isFocus ? 'nv-code-line-focus' : ''}`}
              >
                <span className="nv-ln">{lineNo}</span>
                <span>{stripLineEol(line)}</span>
              </div>
            );
          })}
        </div>
      )}
      {hasAfter && (
        <div className="nv-code-pane">
          <div className="nv-code-pane-label">{codeOnly ? 'Code' : afterLabel}</div>
          {afterLines.map((line, i) => {
            const lineNo = afterStart + i;
            const isFocus = focusLine === lineNo && effectiveFocusSide === 'after';
            return (
              <div
                key={i}
                className={`nv-code-line ${!codeOnly && afterChanged.has(i) ? 'after' : ''} ${isFocus ? 'nv-code-line-focus' : ''}`}
              >
                <span className="nv-ln">{lineNo}</span>
                <span>{stripLineEol(line)}</span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function DiffCard({
  block,
  repoColor,
  diffMode,
  focused = false,
  domId,
  onOpenFullDiff,
  onOpenLocalCopy,
  onOpenPrUrl,
  allowContextExpand = true,
  localCopyLabel,
  collapsed,
  onToggleCollapsed,
  focusLine,
  focusSide,
  disableLargeTruncation = false,
  suppressBeforeNoNewline = false,
  suppressAfterNoNewline = false,
  precomputedPatch,
}: {
  block: CodeBlockViewModel;
  repoColor: string;
  diffMode: 'full' | 'since-last-review';
  focused?: boolean;
  domId?: string;
  onOpenFullDiff?: (block: CodeBlockViewModel) => void;
  onOpenLocalCopy?: (block: CodeBlockViewModel) => void;
  onOpenPrUrl?: (url: string, block: CodeBlockViewModel) => void;
  allowContextExpand?: boolean;
  localCopyLabel?: string;
  collapsed?: boolean;
  onToggleCollapsed?: () => void;
  focusLine?: number;
  focusSide?: 'before' | 'after';
  disableLargeTruncation?: boolean;
  suppressBeforeNoNewline?: boolean;
  suppressAfterNoNewline?: boolean;
  precomputedPatch?: PrecomputedDiffPatch;
}) {
  const transport = useHostTransport();
  const themeType = useNvThemeType();
  const { prefs } = useUiPreferences();

  const effectiveBeforeLines =
    diffMode === 'since-last-review' && block.incrementalBeforeLines
      ? block.incrementalBeforeLines
      : block.beforeLines;
  const effectiveBeforeStart =
    diffMode === 'since-last-review' && block.incrementalBeforeStartLine !== undefined
      ? block.incrementalBeforeStartLine
      : block.beforeStartLine;
  const effectiveBeforeBlob =
    diffMode === 'since-last-review' && block.incrementalBeforeBlob
      ? block.incrementalBeforeBlob
      : block.beforeBlob;

  const isNewFileBlock = effectiveBeforeLines.length === 0 && block.afterLines.length > 0;
  const defaultViewStyle: 'split' | 'unified' = isNewFileBlock
    ? 'unified'
    : prefs.defaultDiffStyle === 'auto'
      ? getDefaultDiffStyle(effectiveBeforeLines.length, block.afterLines.length)
      : prefs.defaultDiffStyle;
  const defaultRenderMode: 'diff' | 'code' = isUnchangedContextCodeBlock(block, effectiveBeforeLines)
    ? 'code'
    : 'diff';

  const [viewStyle, setViewStyle] = useState<'split' | 'unified'>(defaultViewStyle);
  const [showFullLarge, setShowFullLarge] = useState(false);
  const [renderMode, setRenderMode] = useState<'diff' | 'code' | 'preview'>(defaultRenderMode);
  const [previewSide, setPreviewSide] = useState<'side-by-side' | 'after' | 'before'>('side-by-side');
  const [localCollapsed, setLocalCollapsed] = useState(false);
  const [copiedPath, setCopiedPath] = useState(false);
  const copiedTimerRef = useRef<number | null>(null);

  const effectiveCollapsed = collapsed !== undefined ? collapsed : localCollapsed;
  const handleToggleCollapse = () => {
    if (onToggleCollapsed) onToggleCollapsed();
    else setLocalCollapsed(c => !c);
  };

  const cardRef = useRef<HTMLElement | null>(null);
  const noIntersectionObserver = typeof IntersectionObserver === 'undefined';
  const [nearViewport, setNearViewport] = useState<boolean>(() => focused || noIntersectionObserver);
  const [patchReady, setPatchReady] = useState<boolean>(() => noIntersectionObserver);

  const didScrollFocusKeyRef = useRef<string | null>(null);
  const userAbortedFocusScrollRef = useRef(false);

  const supportsMarkdownPreview = block.kind === 'text' && isMarkdownPath(block.path);
  const supportsCodeOnly = block.kind === 'text' && block.afterLines.length > 0;

  useEffect(() => {
    setViewStyle(defaultViewStyle);
    setShowFullLarge(false);
  }, [block.id, diffMode, defaultViewStyle]);

  // Reset renderMode, preview side, and lazy mount state ONLY when switching to a different block
  useEffect(() => {
    setRenderMode(defaultRenderMode);
    const hasB = block.beforeLines.length > 0;
    const hasA = block.afterLines.length > 0;
    setPreviewSide(hasB && hasA ? 'side-by-side' : hasA ? 'after' : 'before');
    setNearViewport(focused || noIntersectionObserver);
    setPatchReady(noIntersectionObserver);
    setLocalCollapsed(false);
    didScrollFocusKeyRef.current = null;
    userAbortedFocusScrollRef.current = false;
  }, [block.id, noIntersectionObserver, defaultRenderMode]);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (focused) {
      setNearViewport(true);
    }
  }, [focused]);

  // Abort automatic focusLine scroll if the user scrolls or interacts manually
  useEffect(() => {
    if (!focusLine) return;
    userAbortedFocusScrollRef.current = false;
    didScrollFocusKeyRef.current = null;
    const onUserInput = () => {
      userAbortedFocusScrollRef.current = true;
    };
    window.addEventListener('wheel', onUserInput, { passive: true, once: true });
    window.addEventListener('pointerdown', onUserInput, { passive: true, once: true });
    return () => {
      window.removeEventListener('wheel', onUserInput);
      window.removeEventListener('pointerdown', onUserInput);
    };
  }, [block.id, focusLine, focusSide]);

  useEffect(() => {
    if (nearViewport || noIntersectionObserver) return;
    const node = cardRef.current;
    if (!node) return;
    const observer = new IntersectionObserver(
      entries => {
        if (entries.some(e => e.isIntersecting)) {
          setNearViewport(true);
          observer.disconnect();
        }
      },
      { rootMargin: '350px 0px' },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [nearViewport, noIntersectionObserver, block.id]);

  const totalRenderedLines = effectiveBeforeLines.length + block.afterLines.length;
  const isLargeBlock = !disableLargeTruncation && totalRenderedLines > LARGE_DIFF_LINE_LIMIT;
  const displayBeforeLines =
    isLargeBlock && !showFullLarge
      ? effectiveBeforeLines.slice(0, Math.floor(LARGE_DIFF_LINE_LIMIT / 2))
      : effectiveBeforeLines;
  const displayAfterLines =
    isLargeBlock && !showFullLarge
      ? block.afterLines.slice(0, Math.floor(LARGE_DIFF_LINE_LIMIT / 2))
      : block.afterLines;

  const lineChangeSummary = useMemo(
    () =>
      precomputedPatch
        ? { added: precomputedPatch.addedCount, removed: precomputedPatch.removedCount }
        : estimateLineChangeCounts(effectiveBeforeLines, block.afterLines),
    [precomputedPatch, effectiveBeforeLines, block.afterLines],
  );

  const rangeLabel = [
    block.beforeRange ? `Before L${block.beforeRange[0]}–${block.beforeRange[1]}` : null,
    block.afterRange ? `After L${block.afterRange[0]}–${block.afterRange[1]}` : null,
  ]
    .filter(Boolean)
    .join(' → ');

  const canExpandBefore =
    allowContextExpand &&
    block.beforeRange !== null &&
    block.beforeFullLineCount > block.beforeLines.length;
  const canExpandAfter =
    allowContextExpand &&
    block.afterRange !== null &&
    block.afterFullLineCount > block.afterLines.length;

  const pathDisplay =
    block.beforePath && block.afterPath && block.beforePath !== block.afterPath
      ? `${block.beforePath} → ${block.afterPath}`
      : block.path;

  const copyTargetPath = block.afterPath ?? block.path;

  const canOpenSnapshotDiff = Boolean(
    onOpenFullDiff || block.hasSnapshotDiff || block.beforeSnapshotUri || block.afterSnapshotUri,
  );

  const handleOpenFullDiff = () => {
    if (onOpenFullDiff) {
      onOpenFullDiff(block);
    } else {
      transport.sendIntent({ type: 'openDiff', blockId: block.id });
    }
  };

  const handleOpenLocalCopy = () => {
    if (onOpenLocalCopy) {
      onOpenLocalCopy(block);
    } else if (block.localFilePath) {
      transport.sendIntent({
        type: 'openLocalCopy',
        blockId: block.id,
        path: block.localFilePath,
        line: block.afterRange?.[0] ?? block.beforeRange?.[0] ?? 1,
        repo: block.repo,
      });
    }
  };

  const handleExpandFullFile = () => {
    if (canExpandBefore || canExpandAfter) {
      if (canExpandBefore) transport.sendIntent({ type: 'expandContext', blockId: block.id, side: 'before', delta: 'all' });
      if (canExpandAfter) transport.sendIntent({ type: 'expandContext', blockId: block.id, side: 'after', delta: 'all' });
    } else if (canOpenSnapshotDiff) {
      handleOpenFullDiff();
    }
  };

  const handleCopyPath = async () => {
    const ok = await copyTextToClipboard(copyTargetPath);
    if (!ok) return;
    setCopiedPath(true);
    if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = window.setTimeout(() => {
      copiedTimerRef.current = null;
      setCopiedPath(false);
    }, 1500);
  };

  const activeLineBudget =
    renderMode === 'code'
      ? displayAfterLines.length
      : displayBeforeLines.length + displayAfterLines.length;

  const maxPatchLineBudget = precomputedPatch ? 20_000 : 1600;
  const supportsPatchDiff =
    block.kind === 'text' &&
    activeLineBudget > 0 &&
    activeLineBudget <= maxPatchLineBudget;

  useEffect(() => {
    if (effectiveCollapsed || !nearViewport || !supportsPatchDiff || renderMode === 'preview' || patchReady) return;
    return enqueuePatchMount(() => setPatchReady(true), focused);
  }, [effectiveCollapsed, nearViewport, supportsPatchDiff, renderMode, patchReady, focused, block.id]);

  const patchResult = useMemo((): BuiltPatchResult => {
    if (effectiveCollapsed || !nearViewport || block.kind !== 'text') {
      return { patch: '', hasEolOnlyChange: false };
    }
    if (renderMode === 'code') {
      return {
        patch: buildPureContextPatch(
          block.afterPath ?? block.path,
          displayAfterLines,
          block.afterStartLine,
        ),
        hasEolOnlyChange: false,
      };
    }
    if (precomputedPatch && (!isLargeBlock || showFullLarge)) {
      return {
        patch: precomputedPatch.patch,
        hasEolOnlyChange: precomputedPatch.hasEolOnlyChange,
      };
    }
    if (displayBeforeLines.length === 0 && displayAfterLines.length === 0) {
      return { patch: '', hasEolOnlyChange: false };
    }
    return buildOffsetUnifiedPatch(
      block.beforePath ?? block.path,
      block.afterPath ?? block.path,
      displayBeforeLines,
      displayAfterLines,
      effectiveBeforeStart,
      block.afterStartLine,
      { suppressBeforeNoNewline, suppressAfterNoNewline },
    );
  }, [
    effectiveCollapsed,
    nearViewport,
    block.kind,
    renderMode,
    precomputedPatch,
    isLargeBlock,
    showFullLarge,
    block.beforePath,
    block.afterPath,
    block.path,
    displayBeforeLines,
    displayAfterLines,
    effectiveBeforeStart,
    block.afterStartLine,
    suppressBeforeNoNewline,
    suppressAfterNoNewline,
  ]);

  const resolvedFocusSide: 'deletions' | 'additions' =
    renderMode === 'code'
      ? 'additions'
      : focusSide === 'before' || (displayAfterLines.length === 0 && displayBeforeLines.length > 0)
        ? 'deletions'
        : 'additions';

  // Strictly bounds-check selectedLines so @pierre/diffs InteractionManager never throws or clamps to line 0
  const selectedLines = useMemo(() => {
    if (!focusLine || renderMode === 'preview' || !patchResult.patch.includes('@@')) return undefined;
    if (resolvedFocusSide === 'deletions') {
      if (displayBeforeLines.length === 0) return undefined;
      const min = effectiveBeforeStart;
      const max = effectiveBeforeStart + displayBeforeLines.length - 1;
      if (focusLine < min || focusLine > max) return undefined;
      return { start: focusLine, end: focusLine, side: 'deletions' as const };
    }
    if (displayAfterLines.length === 0) return undefined;
    const min = block.afterStartLine;
    const max = block.afterStartLine + displayAfterLines.length - 1;
    if (focusLine < min || focusLine > max) return undefined;
    return { start: focusLine, end: focusLine, side: 'additions' as const };
  }, [
    focusLine,
    renderMode,
    patchResult.patch,
    resolvedFocusSide,
    displayBeforeLines.length,
    effectiveBeforeStart,
    displayAfterLines.length,
    block.afterStartLine,
  ]);

  const focusScrollKey = focusLine ? `${block.id}:${focusLine}:${resolvedFocusSide}:${renderMode}` : null;

  const handlePatchPostRender = useCallback(
    (fileContainer: HTMLElement, _instance?: unknown, phase?: string) => {
      if (phase === 'unmount' || !focusLine || !focusScrollKey) return;
      if (userAbortedFocusScrollRef.current || didScrollFocusKeyRef.current === focusScrollKey) return;
      // Schedule after microtask + rAF because useFileDiffInstance applies setSelectedLines immediately after render()
      queueMicrotask(() => {
        window.requestAnimationFrame(() => {
          if (userAbortedFocusScrollRef.current || didScrollFocusKeyRef.current === focusScrollKey) return;
          const root: ParentNode = fileContainer.shadowRoot ?? fileContainer;
          let target = root.querySelector('[data-selected-line]') as HTMLElement | null;
          if (!target) {
            if (resolvedFocusSide === 'deletions') {
              target =
                (root.querySelector(`code[data-deletions] [data-line="${focusLine}"]`) as HTMLElement | null) ??
                (root.querySelector(
                  `code[data-unified] [data-line-type="change-deletion"][data-line="${focusLine}"], code[data-unified] [data-alt-line="${focusLine}"]`,
                ) as HTMLElement | null);
            } else {
              target =
                (root.querySelector(`code[data-additions] [data-line="${focusLine}"]`) as HTMLElement | null) ??
                (root.querySelector(
                  `code[data-unified] [data-line="${focusLine}"]:not([data-line-type="change-deletion"])`,
                ) as HTMLElement | null);
            }
          }
          if (target) {
            didScrollFocusKeyRef.current = focusScrollKey;
            target.scrollIntoView({ block: 'center', behavior: 'instant' as ScrollBehavior });
          }
        });
      });
    },
    [focusLine, focusScrollKey, resolvedFocusSide],
  );

  const patchOptions = useMemo(() => {
    const theme =
      prefs.diffSyntaxTheme === 'github'
        ? { dark: 'github-dark', light: 'github-light' }
        : { dark: 'pierre-dark', light: 'pierre-light' };
    const base = {
      disableFileHeader: true,
      overflow: (prefs.wrapLines ? 'wrap' : 'scroll') as 'wrap' | 'scroll',
      theme,
      themeType,
      ...(focusLine ? { onPostRender: handlePatchPostRender } : {}),
    };
    if (renderMode === 'code') {
      return {
        ...base,
        diffStyle: 'unified' as const,
        diffIndicators: 'none' as const,
        disableBackground: true,
        hunkSeparators: 'simple' as const,
      };
    }
    return {
      ...base,
      diffStyle: viewStyle,
    };
  }, [prefs.diffSyntaxTheme, prefs.wrapLines, themeType, focusLine, handlePatchPostRender, renderMode, viewStyle]);

  const usePatchDiff = supportsPatchDiff && patchResult.patch.length > 0;

  const fallback = (
    <FallbackDiffView
      beforeLines={displayBeforeLines}
      afterLines={displayAfterLines}
      beforeStart={effectiveBeforeStart}
      afterStart={block.afterStartLine}
      beforeLabel={diffMode === 'since-last-review' && block.incrementalBeforeLines ? 'Previous review' : 'Before'}
      afterLabel="After"
      codeOnly={renderMode === 'code'}
      wrapLines={prefs.wrapLines}
      focusLine={focusLine}
      focusSide={focusSide}
      precomputedBeforeChanged={precomputedPatch?.beforeChangedOffsets}
      precomputedAfterChanged={precomputedPatch?.afterChangedOffsets}
    />
  );

  const openFullDiffLabel = 'Open full file diff';
  const resolvedLocalLabel = localCopyLabel ?? (transport.platform === 'web' ? 'Open in IDE' : 'My local copy');
  const safeExternalPrUrl = block.prUrl && /^https?:\/\/[^\s]+$/.test(block.prUrl) ? block.prUrl : undefined;
  const placeholderMinHeight = Math.min(
    320,
    Math.max(48, Math.max(displayBeforeLines.length, displayAfterLines.length) * 18),
  );

  return (
    <section
      ref={cardRef}
      id={domId ?? `nv-block-${block.id}`}
      className={`nv-diff-card ${focused ? 'focused' : ''} ${effectiveCollapsed ? 'collapsed' : ''}`}
      aria-label={`Code block ${block.path}`}
    >
      <header className="nv-diff-header">
        <div className="nv-diff-meta">
          <button
            type="button"
            className="nv-diff-collapse-btn"
            onClick={handleToggleCollapse}
            aria-expanded={!effectiveCollapsed}
            aria-label={effectiveCollapsed ? `Expand ${block.path}` : `Collapse ${block.path}`}
            title={effectiveCollapsed ? 'Expand code block' : 'Collapse code block'}
          >
            <ChevronDownIcon rotated={effectiveCollapsed} />
          </button>
          <span
            className="nv-pill"
            style={{
              background: 'var(--nv-surface)',
              color: 'var(--nv-fg)',
              border: `1px solid ${repoColor}`,
            }}
          >
            <span className="nv-dot" style={{ background: repoColor }} aria-hidden="true" />
            {block.repo}
          </span>
          <span className="nv-diff-path" title={pathDisplay}>
            {pathDisplay}
          </span>
          <button
            type="button"
            className="nv-copy-path-btn"
            onClick={() => void handleCopyPath()}
            title={`Copy path: ${copyTargetPath}`}
            aria-label={`Copy path ${copyTargetPath}`}
          >
            <CopyIcon size={11} />
            {copiedPath && <span>Copied</span>}
          </button>
          <span style={{ color: 'var(--nv-muted)' }}>· {block.symbolLabel}</span>
          {rangeLabel && <span style={{ color: 'var(--nv-muted)' }}>· {rangeLabel}</span>}
          {effectiveCollapsed && block.kind === 'text' && (lineChangeSummary.added > 0 || lineChangeSummary.removed > 0) && (
            <span className="nv-diff-stat-compact">
              {lineChangeSummary.added > 0 && <span style={{ color: 'var(--nv-ok)' }}>+{lineChangeSummary.added}</span>}
              {lineChangeSummary.removed > 0 && (
                <span style={{ color: 'var(--nv-err)', marginLeft: lineChangeSummary.added > 0 ? 4 : 0 }}>
                  -{lineChangeSummary.removed}
                </span>
              )}
            </span>
          )}
          {block.role === 'context' && <span className="nv-pill">Context</span>}
          {patchResult.hasEolOnlyChange && (
            <span className="nv-pill nv-pill-warn" title="Lines differ only in line ending (CRLF vs LF) or trailing newline">
              EOL / newline change
            </span>
          )}
          {block.status !== 'verified' && (
            <span className={`nv-pill ${block.status === 'stale' ? 'nv-pill-err' : 'nv-pill-warn'}`}>
              {block.status}
            </span>
          )}
        </div>

        <div className="nv-actions">
          {!effectiveCollapsed && block.kind === 'text' && (
            <>
              {supportsMarkdownPreview && (
                <button
                  type="button"
                  className={`nv-btn-ghost ${renderMode === 'preview' ? 'nv-pill-ok' : ''}`}
                  onClick={() => setRenderMode(m => (m === 'preview' ? defaultRenderMode : 'preview'))}
                  title="Toggle sanitized Markdown preview"
                >
                  {renderMode === 'preview' ? 'Source' : 'Preview'}
                </button>
              )}
              {supportsCodeOnly && renderMode !== 'preview' && (
                <button
                  type="button"
                  className={`nv-btn-ghost ${renderMode === 'code' ? 'nv-pill-ok' : ''}`}
                  onClick={() => setRenderMode(m => (m === 'code' ? 'diff' : 'code'))}
                  title={renderMode === 'code' ? 'Switch back to diff view' : 'Show clean code only (After)'}
                >
                  {renderMode === 'code' ? 'Diff' : 'Code'}
                </button>
              )}
              {renderMode === 'diff' && supportsPatchDiff && (
                <button
                  type="button"
                  className="nv-btn-ghost"
                  onClick={() => setViewStyle(s => (s === 'split' ? 'unified' : 'split'))}
                  title="Toggle split or unified diff layout"
                >
                  {viewStyle === 'split' ? 'Unified' : 'Split'}
                </button>
              )}
              {(canExpandBefore || canExpandAfter) && (
                <>
                  <button
                    type="button"
                    className="nv-btn-ghost"
                    onClick={() => {
                      if (canExpandBefore) transport.sendIntent({ type: 'expandContext', blockId: block.id, side: 'before', delta: 10 });
                      if (canExpandAfter) transport.sendIntent({ type: 'expandContext', blockId: block.id, side: 'after', delta: 10 });
                    }}
                  >
                    More context (+10)
                  </button>
                  <button
                    type="button"
                    className="nv-btn-ghost"
                    onClick={handleExpandFullFile}
                  >
                    Full file
                  </button>
                </>
              )}
            </>
          )}
          {canOpenSnapshotDiff && (
            <button
              type="button"
              className="nv-btn-ghost"
              onClick={handleOpenFullDiff}
            >
              Full diff
            </button>
          )}
          {block.localFilePath && (
            <button
              type="button"
              className="nv-btn-ghost"
              onClick={handleOpenLocalCopy}
            >
              {resolvedLocalLabel}
            </button>
          )}
          {safeExternalPrUrl &&
            (transport.platform === 'web' && !onOpenPrUrl ? (
              <a
                className="nv-btn-ghost nv-link-btn"
                href={safeExternalPrUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                Open PR
              </a>
            ) : (
              <button
                type="button"
                className="nv-btn-ghost"
                onClick={() => {
                  if (onOpenPrUrl) onOpenPrUrl(safeExternalPrUrl, block);
                  else transport.sendIntent({ type: 'openPrUrl', url: safeExternalPrUrl, blockId: block.id });
                }}
              >
                Open PR
              </button>
            ))}
        </div>
      </header>

      {!effectiveCollapsed && (
        <>
          {block.statusReason && (
            <div style={{ padding: '6px 12px', fontSize: 12, color: 'var(--nv-warn)', borderBottom: '1px solid var(--nv-border)' }}>
              {block.statusReason}
            </div>
          )}

          {block.incrementalNotice && (
            <div style={{ padding: '6px 12px', fontSize: 12, color: 'var(--nv-muted)', borderBottom: '1px solid var(--nv-border)' }}>
              {block.incrementalNotice}
            </div>
          )}

          {block.kind === 'file' ? (
            <div style={{ padding: '10px 12px', fontSize: 12.5, color: 'var(--nv-muted)' }}>
              File event: <strong>{block.change}</strong> ({pathDisplay})
              {block.beforeMode || block.afterMode
                ? ` · mode ${block.beforeMode ?? 'none'} → ${block.afterMode ?? 'none'}`
                : ''}
              {block.beforeObject || block.afterObject
                ? ` · object ${(block.beforeObject ?? 'none').slice(0, 7)} → ${(block.afterObject ?? 'none').slice(0, 7)}`
                : ''}
            </div>
          ) : effectiveBeforeLines.length === 0 && block.afterLines.length === 0 ? (
            <div style={{ padding: '10px 12px', fontSize: 12.5, color: 'var(--nv-muted)' }}>
              Snapshot unavailable locally.
            </div>
          ) : renderMode === 'preview' && supportsMarkdownPreview ? (
            <div>
              <div className="nv-md-toolbar">
                <span style={{ fontSize: 11.5, color: 'var(--nv-muted)' }}>Preview layout:</span>
                <div className="nv-actions">
                  <button
                    type="button"
                    className={`nv-chip ${previewSide === 'side-by-side' ? 'active' : ''}`}
                    onClick={() => setPreviewSide('side-by-side')}
                  >
                    Side-by-side
                  </button>
                  <button
                    type="button"
                    className={`nv-chip ${previewSide === 'after' ? 'active' : ''}`}
                    onClick={() => setPreviewSide('after')}
                  >
                    After
                  </button>
                  <button
                    type="button"
                    className={`nv-chip ${previewSide === 'before' ? 'active' : ''}`}
                    onClick={() => setPreviewSide('before')}
                  >
                    Before
                  </button>
                </div>
              </div>
              <div className={`nv-md-grid ${previewSide === 'side-by-side' ? 'split' : 'single'}`}>
                {(previewSide === 'side-by-side' || previewSide === 'before') && (
                  <MarkdownPreviewView
                    lines={effectiveBeforeLines}
                    startLine={effectiveBeforeStart}
                    blob={effectiveBeforeBlob}
                    label={diffMode === 'since-last-review' && block.incrementalBeforeLines ? 'Previous review' : 'Before'}
                    isPartial={block.isPartialBefore}
                    startsInCodeFence={block.beforeStartsInCodeFence}
                    onCopyUrl={url => transport.sendIntent({ type: 'copyPreviewUrl', url })}
                    onExpandFullFile={canExpandBefore || canOpenSnapshotDiff ? handleExpandFullFile : undefined}
                  />
                )}
                {(previewSide === 'side-by-side' || previewSide === 'after') && (
                  <MarkdownPreviewView
                    lines={block.afterLines}
                    startLine={block.afterStartLine}
                    blob={block.afterBlob}
                    label="After"
                    isPartial={block.isPartialAfter}
                    startsInCodeFence={block.afterStartsInCodeFence}
                    onCopyUrl={url => transport.sendIntent({ type: 'copyPreviewUrl', url })}
                    onExpandFullFile={canExpandAfter || canOpenSnapshotDiff ? handleExpandFullFile : undefined}
                  />
                )}
              </div>
            </div>
          ) : (
            <>
              {isLargeBlock && (
                <div className="nv-large-banner">
                  <span>
                    Large selection ({totalRenderedLines} lines).{' '}
                    {showFullLarge ? 'Showing full selection.' : `Showing first ${LARGE_DIFF_LINE_LIMIT} lines with diff semantics.`}
                  </span>
                  <div className="nv-actions">
                    <button type="button" className="nv-btn-ghost" onClick={() => setShowFullLarge(s => !s)}>
                      {showFullLarge ? `Show first ${LARGE_DIFF_LINE_LIMIT} lines` : `Expand all ${totalRenderedLines} lines`}
                    </button>
                    {canOpenSnapshotDiff && (
                      <button
                        type="button"
                        className="nv-btn-ghost"
                        onClick={handleOpenFullDiff}
                      >
                        {openFullDiffLabel}
                      </button>
                    )}
                  </div>
                </div>
              )}
              {!nearViewport ? (
                <div
                  style={{
                    padding: '10px 12px',
                    fontSize: 12,
                    color: 'var(--nv-muted)',
                    minHeight: placeholderMinHeight,
                  }}
                >
                  Diff ready ({displayBeforeLines.length} before / {displayAfterLines.length} after lines) — scroll into view to highlight.
                </div>
              ) : usePatchDiff && patchReady ? (
                <DiffErrorBoundary fallback={fallback}>
                  <PatchDiff
                    disableWorkerPool
                    patch={patchResult.patch}
                    selectedLines={selectedLines ?? null}
                    options={patchOptions}
                  />
                </DiffErrorBoundary>
              ) : (
                fallback
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}
