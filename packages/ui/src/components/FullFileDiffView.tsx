import React, { useEffect, useMemo, useState } from 'react';
import type { CodeBlockViewModel } from '@newview/engine/protocol';
import { DiffCard, type PrecomputedDiffPatch } from './DiffCard.js';

export interface FullFileDiffHunkSummary {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
}

export interface FullFileDiffPayload {
  title: string;
  repo: string;
  path: string;
  beforePath?: string;
  afterPath?: string;
  beforeText: string | null;
  afterText: string | null;
  beforeBlob?: string;
  afterBlob?: string;
  beforeMode?: string;
  afterMode?: string;
  change?: string;
  notice?: string;
  localFilePath?: string;
  focusLine?: number;
  focusSide?: 'before' | 'after';
  hunks?: FullFileDiffHunkSummary[];
}

export interface AlignedFocusWindow {
  beforeLines: string[];
  afterLines: string[];
  beforeStart: number;
  afterStart: number;
  windowed: boolean;
  reachesBeforeEof: boolean;
  reachesAfterEof: boolean;
}

const FOCUS_WINDOW_THRESHOLD = 400;
const FOCUS_WINDOW_RADIUS = 140;
const MAX_WINDOW_SIDE_LINES = 380;

function stripLineEol(s: string): string {
  return s.replace(/\r?\n$/, '');
}

function eolOf(s: string): string {
  return s.endsWith('\r\n') ? '\r\n' : s.endsWith('\n') ? '\n' : '';
}

/**
 * Splits text into lines while preserving each line's original trailing newline (`\n` / `\r\n`)
 * so diff rendering distinguishes true missing-EOF-newline from mid-file slices.
 */
export function splitLinesPreservingEol(text: string | null): string[] {
  if (!text) return [];
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') {
      out.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < text.length) {
    out.push(text.slice(start));
  }
  return out;
}

/**
 * Constructs an exact unified diff patch in O(M + N) linear time directly from server-computed
 * `-U0` Histogram `hunks`, avoiding browser main-thread O(M * N) LCS allocation and ensuring
 * full-file diffs (>400 lines) never collapse unchanged middle lines into a giant +/- block.
 */
export function buildUnifiedPatchFromHunks(
  beforePath: string,
  afterPath: string,
  allBeforeLines: string[],
  allAfterLines: string[],
  hunks: FullFileDiffHunkSummary[],
  windowOpts?: {
    beforeStart: number;
    beforeCount: number;
    afterStart: number;
    afterCount: number;
    suppressBeforeNoNewline?: boolean;
    suppressAfterNoNewline?: boolean;
  },
): PrecomputedDiffPatch {
  const m = allBeforeLines.length;
  const n = allAfterLines.length;
  const winBStart = windowOpts ? windowOpts.beforeStart : 1;
  const winBCount = windowOpts ? windowOpts.beforeCount : m;
  const winBEnd = winBStart + winBCount - 1;
  const winAStart = windowOpts ? windowOpts.afterStart : 1;
  const winACount = windowOpts ? windowOpts.afterCount : n;
  const winAEnd = winAStart + winACount - 1;

  const inB = (ln: number) => winBCount > 0 && ln >= winBStart && ln <= winBEnd && ln >= 1 && ln <= m;
  const inA = (ln: number) => winACount > 0 && ln >= winAStart && ln <= winAEnd && ln >= 1 && ln <= n;

  const beforeChangedOffsets = new Set<number>();
  const afterChangedOffsets = new Set<number>();
  const bodyLines: string[] = [];
  let emittedOld = 0;
  let emittedNew = 0;
  let addedCount = 0;
  let removedCount = 0;
  let hasEolOnlyChange = false;

  const pushRemoved = (bLn: number) => {
    if (!inB(bLn)) return;
    const raw = allBeforeLines[bLn - 1] ?? '';
    bodyLines.push(`-${stripLineEol(raw)}`);
    if (!windowOpts?.suppressBeforeNoNewline && bLn === m && eolOf(raw) === '') {
      bodyLines.push('\\ No newline at end of file');
    }
    beforeChangedOffsets.add(bLn - winBStart);
    removedCount++;
    emittedOld++;
  };

  const pushAdded = (aLn: number) => {
    if (!inA(aLn)) return;
    const raw = allAfterLines[aLn - 1] ?? '';
    bodyLines.push(`+${stripLineEol(raw)}`);
    if (!windowOpts?.suppressAfterNoNewline && aLn === n && eolOf(raw) === '') {
      bodyLines.push('\\ No newline at end of file');
    }
    afterChangedOffsets.add(aLn - winAStart);
    addedCount++;
    emittedNew++;
  };

  const pushContextPair = (bLn: number, aLn: number) => {
    const bVis = inB(bLn);
    const aVis = inA(aLn);
    if (bVis && aVis) {
      bodyLines.push(` ${stripLineEol(allAfterLines[aLn - 1] ?? '')}`);
      emittedOld++;
      emittedNew++;
    } else if (bVis) {
      pushRemoved(bLn);
    } else if (aVis) {
      pushAdded(aLn);
    }
  };

  const sortedHunks = [...hunks].sort((x, y) => x.oldStart - y.oldStart || x.newStart - y.newStart);
  let bPos = 1;
  let aPos = 1;

  for (const h of sortedHunks) {
    const oldBeforeEnd = h.oldCount === 0 ? h.oldStart : h.oldStart - 1;
    const newBeforeEnd = h.newCount === 0 ? h.newStart : h.newStart - 1;
    const ctxCount = Math.max(
      0,
      Math.min(oldBeforeEnd - bPos + 1, newBeforeEnd - aPos + 1, m - bPos + 1, n - aPos + 1),
    );
    for (let k = 0; k < ctxCount; k++) {
      pushContextPair(bPos + k, aPos + k);
    }
    bPos += ctxCount;
    aPos += ctxCount;

    while (bPos <= oldBeforeEnd && bPos <= m) {
      pushRemoved(bPos++);
    }
    while (aPos <= newBeforeEnd && aPos <= n) {
      pushAdded(aPos++);
    }

    if (h.oldCount > 0 && h.oldCount === h.newCount) {
      for (let k = 0; k < h.oldCount; k++) {
        const bRaw = allBeforeLines[h.oldStart + k - 1];
        const aRaw = allAfterLines[h.newStart + k - 1];
        if (bRaw !== undefined && aRaw !== undefined && bRaw !== aRaw && stripLineEol(bRaw) === stripLineEol(aRaw)) {
          hasEolOnlyChange = true;
          break;
        }
      }
    }

    for (let k = 0; k < h.oldCount; k++) {
      const bLn = h.oldStart + k;
      if (bLn >= bPos && bLn <= m) {
        pushRemoved(bLn);
      }
    }
    if (h.oldCount > 0) {
      bPos = Math.max(bPos, h.oldStart + h.oldCount);
    }

    for (let k = 0; k < h.newCount; k++) {
      const aLn = h.newStart + k;
      if (aLn >= aPos && aLn <= n) {
        pushAdded(aLn);
      }
    }
    if (h.newCount > 0) {
      aPos = Math.max(aPos, h.newStart + h.newCount);
    }
  }

  while (bPos <= m && aPos <= n) {
    pushContextPair(bPos++, aPos++);
  }
  while (bPos <= m) {
    pushRemoved(bPos++);
  }
  while (aPos <= n) {
    pushAdded(aPos++);
  }

  if (emittedOld === 0 && emittedNew === 0) {
    return {
      patch: '',
      hasEolOnlyChange: false,
      beforeChangedOffsets,
      afterChangedOffsets,
      addedCount: 0,
      removedCount: 0,
    };
  }

  const oldHdr = emittedOld === 0 ? `${Math.max(0, winBStart - 1)},0` : `${winBStart},${emittedOld}`;
  const newHdr = emittedNew === 0 ? `${Math.max(0, winAStart - 1)},0` : `${winAStart},${emittedNew}`;
  const oldLabel = emittedOld === 0 ? '/dev/null' : `a/${beforePath}`;
  const newLabel = emittedNew === 0 ? '/dev/null' : `b/${afterPath}`;

  return {
    patch: [`--- ${oldLabel}`, `+++ ${newLabel}`, `@@ -${oldHdr} +${newHdr} @@`, ...bodyLines, ''].join('\n'),
    hasEolOnlyChange,
    beforeChangedOffsets,
    afterChangedOffsets,
    addedCount,
    removedCount,
  };
}

function clampLine(n: number, len: number): number {
  if (len <= 0) return 1;
  return Math.max(1, Math.min(len, n));
}

function hunkSideRange(start: number, count: number): { min: number; max: number; pureZero: boolean } {
  if (count === 0) {
    return { min: start, max: start, pureZero: true };
  }
  return { min: start, max: start + count - 1, pureZero: false };
}

/**
 * Computes a hunk-aligned before/after slice centered around `(focusLine, focusSide)` so large
 * files render immediately with accurate alignment, exact line offsets, and without splitting
 * `-U0` hunks (including BOF `start: 0, count: 0` pure insertions/deletions).
 */
export function computeAlignedFocusWindow(
  beforeLines: string[],
  afterLines: string[],
  hunks: FullFileDiffHunkSummary[] | undefined,
  focusLine: number | undefined,
  focusSide: 'before' | 'after' = 'after',
  radius = FOCUS_WINDOW_RADIUS,
): AlignedFocusWindow {
  const bLen = beforeLines.length;
  const aLen = afterLines.length;
  const total = bLen + aLen;

  if (!focusLine || focusLine < 1 || total <= FOCUS_WINDOW_THRESHOLD) {
    return {
      beforeLines,
      afterLines,
      beforeStart: 1,
      afterStart: 1,
      windowed: false,
      reachesBeforeEof: true,
      reachesAfterEof: true,
    };
  }

  const effectiveSide: 'before' | 'after' =
    focusSide === 'before' && bLen > 0 ? 'before' : aLen > 0 ? 'after' : 'before';

  if (bLen === 0) {
    const clampedFocus = clampLine(focusLine, aLen);
    const aStart = Math.max(1, clampedFocus - radius);
    const aEnd = Math.min(aLen, clampedFocus + radius);
    return {
      beforeLines: [],
      afterLines: afterLines.slice(aStart - 1, aEnd),
      beforeStart: 1,
      afterStart: aStart,
      windowed: aStart > 1 || aEnd < aLen,
      reachesBeforeEof: true,
      reachesAfterEof: aEnd >= aLen,
    };
  }
  if (aLen === 0) {
    const clampedFocus = clampLine(focusLine, bLen);
    const bStart = Math.max(1, clampedFocus - radius);
    const bEnd = Math.min(bLen, clampedFocus + radius);
    return {
      beforeLines: beforeLines.slice(bStart - 1, bEnd),
      afterLines: [],
      beforeStart: bStart,
      afterStart: 1,
      windowed: bStart > 1 || bEnd < bLen,
      reachesBeforeEof: bEnd >= bLen,
      reachesAfterEof: true,
    };
  }

  const sortedHunks = [...(hunks ?? [])].sort((x, y) => x.oldStart - y.oldStart || x.newStart - y.newStart);
  const primaryLen = effectiveSide === 'after' ? aLen : bLen;
  const clampedFocus = clampLine(focusLine, primaryLen);
  let pStart = Math.max(1, clampedFocus - radius);
  let pEnd = Math.min(primaryLen, clampedFocus + radius);

  for (const h of sortedHunks) {
    const r = effectiveSide === 'after' ? hunkSideRange(h.newStart, h.newCount) : hunkSideRange(h.oldStart, h.oldCount);
    if (r.pureZero) continue;
    const overlaps = r.max >= pStart && r.min <= pEnd;
    if (overlaps) {
      const nextStart = Math.min(pStart, r.min);
      const nextEnd = Math.max(pEnd, r.max);
      if (nextEnd - nextStart + 1 <= MAX_WINDOW_SIDE_LINES) {
        pStart = Math.max(1, nextStart);
        pEnd = Math.min(primaryLen, nextEnd);
      }
    }
  }

  const mapPointToOpposite = (line: number, isEnd: boolean): number => {
    let deltaBefore = 0;
    for (const h of sortedHunks) {
      const pRange =
        effectiveSide === 'after' ? hunkSideRange(h.newStart, h.newCount) : hunkSideRange(h.oldStart, h.oldCount);
      const oRange =
        effectiveSide === 'after' ? hunkSideRange(h.oldStart, h.oldCount) : hunkSideRange(h.newStart, h.newCount);
      const hunkDelta = effectiveSide === 'after' ? h.oldCount - h.newCount : h.newCount - h.oldCount;

      if (pRange.pureZero) {
        const strictlyBefore = isEnd ? pRange.min <= line : pRange.min < line;
        if (strictlyBefore) {
          deltaBefore += hunkDelta;
        }
        continue;
      }

      if (pRange.max < line) {
        deltaBefore += hunkDelta;
      } else if (pRange.min <= line && line <= pRange.max) {
        if (oRange.pureZero) {
          return isEnd ? oRange.min : oRange.min + 1;
        }
        return isEnd ? oRange.max : oRange.min;
      } else {
        break;
      }
    }
    return line + deltaBefore;
  };

  let bStart: number;
  let bEnd: number;
  let aStart: number;
  let aEnd: number;

  if (effectiveSide === 'after') {
    aStart = pStart;
    aEnd = pEnd;
    const rawBStart = mapPointToOpposite(aStart, false);
    const rawBEnd = mapPointToOpposite(aEnd, true);
    bStart = clampLine(rawBStart, bLen);
    bEnd = clampLine(Math.max(rawBStart, rawBEnd), bLen);
    if (bEnd - bStart + 1 > MAX_WINDOW_SIDE_LINES) {
      bEnd = Math.min(bLen, bStart + MAX_WINDOW_SIDE_LINES - 1);
    }
  } else {
    bStart = pStart;
    bEnd = pEnd;
    const rawAStart = mapPointToOpposite(bStart, false);
    const rawAEnd = mapPointToOpposite(bEnd, true);
    aStart = clampLine(rawAStart, aLen);
    aEnd = clampLine(Math.max(rawAStart, rawAEnd), aLen);
    if (aEnd - aStart + 1 > MAX_WINDOW_SIDE_LINES) {
      aEnd = Math.min(aLen, aStart + MAX_WINDOW_SIDE_LINES - 1);
    }
  }

  const windowed = bStart > 1 || bEnd < bLen || aStart > 1 || aEnd < aLen;
  return {
    beforeLines: beforeLines.slice(bStart - 1, bEnd),
    afterLines: afterLines.slice(aStart - 1, aEnd),
    beforeStart: bStart,
    afterStart: aStart,
    windowed,
    reachesBeforeEof: bEnd >= bLen,
    reachesAfterEof: aEnd >= aLen,
  };
}

/**
 * Reusable full-file diff viewer mounted inside Hub's tab-local Full-File Diff Modal.
 * Builds unified patches directly from `payload.hunks` (when available) with `disableLargeTruncation={true}`
 * so >400-line files never truncate or collapse unchanged lines into a single +/- block.
 */
export function FullFileDiffView({
  payload,
  repoColor = '#3b82f6',
  onClose,
  onOpenLocalCopy,
  localCopyLabel,
}: {
  payload: FullFileDiffPayload;
  repoColor?: string;
  onClose?: () => void;
  onOpenLocalCopy?: (block: CodeBlockViewModel) => void;
  localCopyLabel?: string;
}) {
  const [showEntireFile, setShowEntireFile] = useState(false);

  const payloadKey = `${payload.repo}:${payload.path}:${payload.beforeBlob ?? ''}:${payload.afterBlob ?? ''}:${payload.focusLine ?? ''}:${payload.focusSide ?? ''}`;
  useEffect(() => {
    setShowEntireFile(false);
  }, [payloadKey]);

  const allBeforeLines = useMemo(() => splitLinesPreservingEol(payload.beforeText), [payload.beforeText]);
  const allAfterLines = useMemo(() => splitLinesPreservingEol(payload.afterText), [payload.afterText]);

  const windowSlice = useMemo(() => {
    if (showEntireFile) {
      return {
        beforeLines: allBeforeLines,
        afterLines: allAfterLines,
        beforeStart: 1,
        afterStart: 1,
        windowed: false,
        reachesBeforeEof: true,
        reachesAfterEof: true,
      };
    }
    return computeAlignedFocusWindow(
      allBeforeLines,
      allAfterLines,
      payload.hunks,
      payload.focusLine,
      payload.focusSide ?? 'after',
    );
  }, [showEntireFile, allBeforeLines, allAfterLines, payload.hunks, payload.focusLine, payload.focusSide]);

  const suppressBeforeNoNewline = windowSlice.windowed && !windowSlice.reachesBeforeEof;
  const suppressAfterNoNewline = windowSlice.windowed && !windowSlice.reachesAfterEof;

  const precomputedPatch = useMemo<PrecomputedDiffPatch | undefined>(() => {
    if (!payload.hunks || (allBeforeLines.length === 0 && allAfterLines.length === 0)) {
      return undefined;
    }
    return buildUnifiedPatchFromHunks(
      payload.beforePath ?? payload.path,
      payload.afterPath ?? payload.path,
      allBeforeLines,
      allAfterLines,
      payload.hunks,
      windowSlice.windowed
        ? {
            beforeStart: windowSlice.beforeStart,
            beforeCount: windowSlice.beforeLines.length,
            afterStart: windowSlice.afterStart,
            afterCount: windowSlice.afterLines.length,
            suppressBeforeNoNewline,
            suppressAfterNoNewline,
          }
        : undefined,
    );
  }, [
    payload.hunks,
    payload.beforePath,
    payload.afterPath,
    payload.path,
    allBeforeLines,
    allAfterLines,
    windowSlice,
    suppressBeforeNoNewline,
    suppressAfterNoNewline,
  ]);

  const block = useMemo<CodeBlockViewModel>(() => {
    const beforeLines = windowSlice.beforeLines;
    const afterLines = windowSlice.afterLines;
    const isFileOnly = allBeforeLines.length === 0 && allAfterLines.length === 0;
    const bEnd = windowSlice.beforeStart + Math.max(0, beforeLines.length - 1);
    const aEnd = windowSlice.afterStart + Math.max(0, afterLines.length - 1);
    return {
      id: `full-diff:${payload.repo}:${payload.path}:${showEntireFile ? 'all' : `${windowSlice.beforeStart}-${windowSlice.afterStart}`}`,
      repo: payload.repo,
      kind: isFileOnly ? 'file' : 'text',
      role: 'change',
      change: payload.change ?? 'edit',
      path: payload.path,
      beforePath: payload.beforePath,
      afterPath: payload.afterPath,
      beforeMode: payload.beforeMode,
      afterMode: payload.afterMode,
      beforeObject: payload.beforeBlob,
      afterObject: payload.afterBlob,
      beforeBlob: payload.beforeBlob,
      afterBlob: payload.afterBlob,
      symbolLabel: payload.focusLine ? `Full file (focus L${payload.focusLine})` : 'Full file',
      status: 'verified',
      ...(payload.notice ? { statusReason: payload.notice } : {}),
      beforeRange: beforeLines.length > 0 ? [windowSlice.beforeStart, bEnd] : null,
      afterRange: afterLines.length > 0 ? [windowSlice.afterStart, aEnd] : null,
      beforeLines,
      afterLines,
      beforeFullLineCount: allBeforeLines.length,
      afterFullLineCount: allAfterLines.length,
      beforeStartLine: windowSlice.beforeStart,
      afterStartLine: windowSlice.afterStart,
      hasSnapshotDiff: false,
      ...(payload.localFilePath ? { localFilePath: payload.localFilePath } : {}),
    };
  }, [payload, windowSlice, allBeforeLines.length, allAfterLines.length, showEntireFile]);

  const totalFullLines = Math.max(allBeforeLines.length, allAfterLines.length);

  return (
    <div className="nv-full-diff-wrap">
      <div className="nv-modal-head">
        <div>
          <strong>{payload.title}</strong>
          <div style={{ fontSize: 12, color: 'var(--nv-muted)' }}>
            {payload.repo} · {payload.beforePath && payload.afterPath && payload.beforePath !== payload.afterPath
              ? `${payload.beforePath} → ${payload.afterPath}`
              : payload.path}
          </div>
        </div>
        {onClose && (
          <button type="button" className="nv-btn nv-btn-secondary" onClick={onClose}>
            Close
          </button>
        )}
      </div>
      <div className="nv-modal-body">
        {(windowSlice.windowed || (showEntireFile && payload.focusLine && allBeforeLines.length + allAfterLines.length > FOCUS_WINDOW_THRESHOLD)) && (
          <div className="nv-large-banner" style={{ marginBottom: 8, borderRadius: 'var(--nv-radius)', border: '1px solid var(--nv-border)' }}>
            <span>
              {windowSlice.windowed
                ? `Aligned window around L${payload.focusLine} (${payload.focusSide ?? 'after'}): ` +
                  `${windowSlice.beforeLines.length > 0 ? `Before L${windowSlice.beforeStart}–${windowSlice.beforeStart + windowSlice.beforeLines.length - 1}` : 'Before empty'}` +
                  ` / ${windowSlice.afterLines.length > 0 ? `After L${windowSlice.afterStart}–${windowSlice.afterStart + windowSlice.afterLines.length - 1}` : 'After empty'}`
                : `Showing entire file (${totalFullLines} lines).`}
            </span>
            <button
              type="button"
              className="nv-btn-ghost"
              onClick={() => setShowEntireFile(prev => !prev)}
            >
              {windowSlice.windowed ? `Show entire file (${totalFullLines} lines)` : `Back to aligned window around L${payload.focusLine}`}
            </button>
          </div>
        )}
        <DiffCard
          block={block}
          repoColor={repoColor}
          diffMode="full"
          focused={true}
          allowContextExpand={false}
          onOpenLocalCopy={onOpenLocalCopy}
          localCopyLabel={localCopyLabel}
          focusLine={payload.focusLine}
          focusSide={payload.focusSide}
          disableLargeTruncation={true}
          suppressBeforeNoNewline={suppressBeforeNoNewline}
          suppressAfterNoNewline={suppressAfterNoNewline}
          precomputedPatch={precomputedPatch}
        />
      </div>
    </div>
  );
}
