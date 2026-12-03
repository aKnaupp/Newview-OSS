import { createHash } from 'node:crypto';
import {
  digestLines,
  getBoundedCacheEntry,
  gitBlobOid,
  setBoundedCacheEntry,
  splitGitTextLines,
  type Anchor,
  type ExpandedFileRef,
  type ExpandedTextSide,
} from '@newview/core';
import {
  decodeStrictUtf8Text,
  getObjectFormat,
  hasLocalObject,
  readBlobBytes,
  readTreeEntry,
} from './exec.js';
import { computeHistogramHunksFromBytes, type DiffFileEntry, type DiffHunk } from './diff.js';

export type ResolutionStatus = 'verified' | 'ambiguous' | 'stale' | 'unavailable';

export interface TextSideResolution {
  status: ResolutionStatus;
  reason?: string;
  path: string;
  lines?: [number, number];
  occurrence?: number;
  selectedLines?: string[];
  currentBlob?: string;
  /** True when the original selection was edited in place and projected onto a bounded range for display only. */
  modified?: boolean;
  /** Display-only projected line range when status is stale/modified (never credited for coverage). */
  projectedRange?: [number, number];
  /** Candidate 1-based inclusive line ranges when status is ambiguous. */
  candidateRanges?: Array<[number, number]>;
  /** How a `verified` match was established (`exact` blob, untouched `hunk` projection, or `anchor` relocation). */
  method?: 'exact' | 'hunk' | 'anchor';
}

export interface FileRefResolution {
  status: ResolutionStatus;
  reason?: string;
  matchedEvents: Array<'rename' | 'mode' | 'binary' | 'empty' | 'symlink' | 'submodule' | 'typechange' | 'content'>;
}

const MAX_HUNK_PAIR_CACHE = 1024;
const hunkPairCache = new Map<string, DiffHunk[]>();
const MAX_FALLBACK_WINDOW_OPS = 2_000_000;
const MAX_EXACT_WINDOW_OPS = 2_000_000;
const MAX_FALLBACK_HASH_BYTES = 64 * 1024 * 1024;

function getCachedHistogramHunks(
  cwd: string,
  origBlob: string,
  origBytes: Buffer,
  targetBlob: string,
  targetBytes: Buffer,
  hunkCache?: Map<string, DiffHunk[]>,
): DiffHunk[] {
  const key = `${origBlob}\0${targetBlob}`;
  const local = hunkCache?.get(key);
  if (local) return local;
  const globalCached = getBoundedCacheEntry(hunkPairCache, key);
  if (globalCached) {
    hunkCache?.set(key, globalCached);
    return globalCached;
  }
  const computed = computeHistogramHunksFromBytes(cwd, origBytes, targetBytes);
  hunkCache?.set(key, computed);
  setBoundedCacheEntry(hunkPairCache, key, computed, MAX_HUNK_PAIR_CACHE);
  return computed;
}

function findExactLineWindows(
  lines: string[],
  needle: string[],
  maxMatches?: number,
): { matches: number[]; budgetExceeded: boolean } {
  const width = needle.length;
  const matches: number[] = [];
  if (width <= 0 || width > lines.length) return { matches, budgetExceeded: false };
  const firstLine = needle[0];
  const lastLine = needle[width - 1];
  const limit = lines.length - width;
  let ops = 0;
  for (let start = 0; start <= limit; start++) {
    ops++;
    if (ops > MAX_EXACT_WINDOW_OPS) {
      return { matches: [], budgetExceeded: true };
    }
    if (lines[start] !== firstLine) continue;
    if (width > 1 && lines[start + width - 1] !== lastLine) continue;
    let ok = true;
    for (let k = 1; k < width - 1; k++) {
      ops++;
      if (ops > MAX_EXACT_WINDOW_OPS) {
        return { matches: [], budgetExceeded: true };
      }
      if (lines[start + k] !== needle[k]) {
        ok = false;
        break;
      }
    }
    if (ok) {
      matches.push(start);
      if (maxMatches !== undefined && matches.length >= maxMatches) {
        break;
      }
    }
  }
  return { matches, budgetExceeded: false };
}

/**
 * Computes the 1-based occurrence ordinal of `needle` at `targetStart` without scanning past `targetStart`.
 */
function exactOccurrenceOrdinal(lines: string[], needle: string[], targetStart: number): number {
  const width = needle.length;
  if (width <= 0 || targetStart < 0 || targetStart + width > lines.length) return 1;
  const firstLine = needle[0];
  const lastLine = needle[width - 1];
  let countBefore = 0;
  for (let start = 0; start < targetStart; start++) {
    if (lines[start] !== firstLine) continue;
    if (width > 1 && lines[start + width - 1] !== lastLine) continue;
    let ok = true;
    for (let k = 1; k < width - 1; k++) {
      if (lines[start + k] !== needle[k]) {
        ok = false;
        break;
      }
    }
    if (ok) countBefore++;
  }
  return countBefore + 1;
}

/**
 * Streaming, pre-encoded sliding-window digest matcher with rolling-hash deduplication
 * and an explicit O(n*w) work budget so large files never stall when the original blob is missing (R225).
 */
function findOverlappingWindowsByDigest(
  lines: string[],
  width: number,
  targetDigest: string,
): { matches: number[]; budgetExceeded: boolean } {
  const matches: number[] = [];
  if (width <= 0 || width > lines.length) return { matches, budgetExceeded: false };

  const numWindows = lines.length - width + 1;
  // Pre-encode each line's JSON representation once and assign compact integer IDs for rolling dedup
  const lineIdMap = new Map<string, number>();
  const lineIds = new Int32Array(lines.length);
  const jsonLineBufs: Buffer[] = new Array(lines.length);
  let nextId = 1;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    let id = lineIdMap.get(l);
    if (id === undefined) {
      id = nextId++;
      lineIdMap.set(l, id);
    }
    lineIds[i] = id;
    jsonLineBufs[i] = Buffer.from(JSON.stringify(l), 'utf8');
  }

  const targetHex = targetDigest.startsWith('sha256:') ? targetDigest.slice('sha256:'.length) : targetDigest;
  const openBracket = Buffer.from('["newview",1,"lines-v1",[');
  const comma = Buffer.from(',');
  const closeBracket = Buffer.from(']]');

  // Rolling 64-bit hash over line IDs to skip recomputing SHA-256 on identical repeated windows
  const BASE = 1000003n;
  const MASK = (1n << 64n) - 1n;
  let highPow = 1n;
  for (let i = 1; i < width; i++) highPow = (highPow * BASE) & MASK;

  let roll = 0n;
  for (let i = 0; i < width; i++) {
    roll = (roll * BASE + BigInt(lineIds[i])) & MASK;
  }

  const seenByHash = new Map<bigint, Array<{ start: number; matched: boolean }>>();
  let ops = 0;

  for (let start = 0; start < numWindows; start++) {
    if (start > 0) {
      const outId = BigInt(lineIds[start - 1]);
      const inId = BigInt(lineIds[start + width - 1]);
      roll = ((roll - ((outId * highPow) & MASK)) & MASK);
      roll = (roll * BASE + inId) & MASK;
    }

    const bucket = seenByHash.get(roll);
    let reused: boolean | null = null;
    if (bucket) {
      for (const prev of bucket) {
        ops++;
        if (ops > MAX_FALLBACK_WINDOW_OPS) {
          return { matches: [], budgetExceeded: true };
        }
        let same = true;
        for (let k = 0; k < width; k++) {
          ops++;
          if (ops > MAX_FALLBACK_WINDOW_OPS) {
            return { matches: [], budgetExceeded: true };
          }
          if (lineIds[prev.start + k] !== lineIds[start + k]) {
            same = false;
            break;
          }
        }
        if (same) {
          reused = prev.matched;
          break;
        }
      }
    }

    if (reused !== null) {
      if (reused) matches.push(start);
      continue;
    }

    ops += width;
    if (ops > MAX_FALLBACK_WINDOW_OPS) {
      return { matches: [], budgetExceeded: true };
    }

    const hash = createHash('sha256');
    hash.update(openBracket);
    for (let k = 0; k < width; k++) {
      if (k > 0) hash.update(comma);
      hash.update(jsonLineBufs[start + k]);
    }
    hash.update(closeBracket);
    const matched = hash.digest('hex') === targetHex;
    if (matched) matches.push(start);

    if (bucket) bucket.push({ start, matched });
    else seenByHash.set(roll, [{ start, matched }]);
  }

  return { matches, budgetExceeded: false };
}

/**
 * Rule 3b corroboration per spec/v1/FRAGMENTS.md: accept a unique missing-blob match when ANY
 * recorded corroborating witness survives (`atStart`, `atEnd`, or at least one exact-offset neighbor).
 */
function anchorEvidencePasses(
  lines: string[],
  startIdx: number,
  width: number,
  anchor: Anchor,
): boolean {
  const endIdx = startIdx + width;
  if (anchor.atStart && startIdx === 0) return true;
  if (anchor.atEnd && endIdx === lines.length) return true;

  const before = anchor.before ?? [];
  for (let k = 0; k < before.length; k++) {
    const pos = startIdx - 1 - k;
    if (pos >= 0 && digestLines([lines[pos]]) === before[k]) return true;
  }
  const after = anchor.after ?? [];
  for (let k = 0; k < after.length; k++) {
    const pos = endIdx + k;
    if (pos < lines.length && digestLines([lines[pos]]) === after[k]) return true;
  }
  return false;
}

/**
 * Strict full-context verification for Rule 2 non-unique / multi-candidate disambiguation (R223):
 * requires ALL derived boundary flags (`atStart`/`atEnd`) and ALL derived before/after neighbors to match.
 */
function allDerivedAnchorHintsPass(
  lines: string[],
  startIdx: number,
  width: number,
  anchor: Anchor,
): boolean {
  const endIdx = startIdx + width;
  if (anchor.atStart && startIdx !== 0) return false;
  if (anchor.atEnd && endIdx !== lines.length) return false;

  const before = anchor.before ?? [];
  for (let k = 0; k < before.length; k++) {
    const pos = startIdx - 1 - k;
    if (pos < 0 || digestLines([lines[pos]]) !== before[k]) return false;
  }
  const after = anchor.after ?? [];
  for (let k = 0; k < after.length; k++) {
    const pos = endIdx + k;
    if (pos >= lines.length || digestLines([lines[pos]]) !== after[k]) return false;
  }
  return true;
}

function verifyStoredAnchorAgainstOriginal(
  origLines: string[],
  startIdx: number,
  endIdx: number,
  anchor: Anchor | undefined,
): boolean {
  if (!anchor) return true;
  const slice = origLines.slice(startIdx, endIdx);
  if (digestLines(slice) !== anchor.digest) return false;
  if (anchor.atStart && startIdx !== 0) return false;
  if (anchor.atEnd && endIdx !== origLines.length) return false;
  const before = anchor.before ?? [];
  for (let k = 0; k < before.length; k++) {
    const pos = startIdx - 1 - k;
    if (pos < 0 || digestLines([origLines[pos]]) !== before[k]) return false;
  }
  const after = anchor.after ?? [];
  for (let k = 0; k < after.length; k++) {
    const pos = endIdx + k;
    if (pos >= origLines.length || digestLines([origLines[pos]]) !== after[k]) return false;
  }
  return true;
}

/**
 * Exact cut-boundary projection per spec/v1/FRAGMENTS.md.
 */
function projectModifiedBounds(
  first: number,
  last: number,
  hunks: DiffHunk[],
  targetLength: number,
): [number, number] | undefined {
  if (targetLength <= 0) return undefined;

  const mapCut = (cut: number): number | undefined => {
    let delta = 0;
    for (const h of hunks) {
      if (h.oldCount === 0) {
        const insCut = h.oldStart + 1;
        if (insCut < cut) {
          delta += h.newCount;
        } else if (insCut === cut) {
          return undefined;
        }
      } else {
        const hOldLo = h.oldStart;
        const hOldHi = h.oldStart + h.oldCount;
        if (hOldHi <= cut) {
          delta += h.newCount - h.oldCount;
        } else if (hOldLo === cut) {
          // Exact replacement start boundary -> delta unchanged
        } else if (hOldLo < cut && cut < hOldHi) {
          return undefined;
        }
      }
    }
    return cut + delta;
  };

  const mappedStart = mapCut(first);
  const mappedAfter = mapCut(last + 1);
  if (mappedStart === undefined || mappedAfter === undefined) return undefined;
  const mappedEnd = mappedAfter - 1;
  if (mappedEnd < mappedStart) return undefined;
  if (mappedStart < 1 || mappedEnd > targetLength) return undefined;
  return [mappedStart, mappedEnd];
}

function computeLineByteOffsets(bytes: Buffer): number[] {
  const offsets: number[] = [0];
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0x0a) {
      offsets.push(i + 1);
    }
  }
  if (offsets[offsets.length - 1] !== bytes.length) {
    offsets.push(bytes.length);
  }
  return offsets;
}

export function resolveTextSideInTarget(
  cwd: string,
  side: ExpandedTextSide,
  targetPath: string,
  targetBlobOid: string | null,
  targetBytes: Buffer | null,
  blobCache?: Map<string, Buffer | null>,
  hunkCache?: Map<string, DiffHunk[]>,
): TextSideResolution {
  const [first, last] = side.lines;
  const width = last - first + 1;

  if (!targetBytes || !targetBlobOid) {
    return {
      status: 'unavailable',
      reason: `Target file "${targetPath}" is absent in the compared revision.`,
      path: targetPath,
    };
  }

  const targetDec = decodeStrictUtf8Text(targetBytes);
  if (!targetDec.isText || !targetDec.lines) {
    return {
      status: 'stale',
      reason: `Target file "${targetPath}" is no longer valid UTF-8 text.`,
      path: targetPath,
      currentBlob: targetBlobOid,
    };
  }
  const targetLines = targetDec.lines;

  // Rule 1: Exact blob match
  if (side.blob === targetBlobOid) {
    if (first < 1 || last > targetLines.length) {
      return {
        status: 'stale',
        reason: `Recorded range [${first}, ${last}] exceeds blob line count ${targetLines.length}.`,
        path: targetPath,
        currentBlob: targetBlobOid,
      };
    }
    if (!verifyStoredAnchorAgainstOriginal(targetLines, first - 1, last, side.anchor)) {
      return {
        status: 'stale',
        reason: 'Stored anchor does not match the recorded blob bytes.',
        path: targetPath,
        currentBlob: targetBlobOid,
      };
    }
    const selected = targetLines.slice(first - 1, last);
    const occurrence = exactOccurrenceOrdinal(targetLines, selected, first - 1);
    return {
      status: 'verified',
      method: 'exact',
      path: targetPath,
      lines: [first, last],
      occurrence,
      selectedLines: selected,
      currentBlob: targetBlobOid,
    };
  }

  // Rule 2: Original blob available locally (without lazy fetch)
  let origBytes: Buffer | null = null;
  if (blobCache && blobCache.has(side.blob)) {
    origBytes = blobCache.get(side.blob) ?? null;
  } else if (hasLocalObject(cwd, side.blob)) {
    origBytes = readBlobBytes(cwd, side.blob);
    blobCache?.set(side.blob, origBytes);
  } else {
    blobCache?.set(side.blob, null);
  }

  if (origBytes) {
    const origDec = decodeStrictUtf8Text(origBytes);
    if (origDec.isText && origDec.lines) {
      const origLines = origDec.lines;
      if (first < 1 || last > origLines.length) {
        return {
          status: 'stale',
          reason: 'Recorded range exceeds original blob line count.',
          path: targetPath,
          currentBlob: targetBlobOid,
        };
      }
      if (!verifyStoredAnchorAgainstOriginal(origLines, first - 1, last, side.anchor)) {
        return {
          status: 'stale',
          reason: 'Stored anchor contradicts original blob.',
          path: targetPath,
          currentBlob: targetBlobOid,
        };
      }
      const origSlice = origLines.slice(first - 1, last);

      // Project through cached histogram diff hunks (R220)
      const hunks = getCachedHistogramHunks(cwd, side.blob, origBytes, targetBlobOid, targetBytes, hunkCache);
      let delta = 0;
      let touchedByHunk = false;
      for (const h of hunks) {
        const hOldStart = h.oldCount > 0 ? h.oldStart : h.oldStart + 1;
        const hOldEnd = h.oldCount > 0 ? h.oldStart + h.oldCount - 1 : h.oldStart;
        if (h.oldCount === 0) {
          if (h.oldStart < first) {
            delta += h.newCount;
          } else if (h.oldStart >= first && h.oldStart < last) {
            touchedByHunk = true;
          }
        } else if (hOldEnd < first) {
          delta += h.newCount - h.oldCount;
        } else if (hOldStart <= last && hOldEnd >= first) {
          touchedByHunk = true;
        }
      }

      if (!touchedByHunk) {
        const shiftedFirst = first + delta;
        const shiftedLast = last + delta;
        if (
          shiftedFirst >= 1 &&
          shiftedLast <= targetLines.length &&
          origSlice.every((line, idx) => targetLines[shiftedFirst - 1 + idx] === line)
        ) {
          const occurrence = exactOccurrenceOrdinal(targetLines, origSlice, shiftedFirst - 1);
          return {
            status: 'verified',
            method: 'hunk',
            path: targetPath,
            lines: [shiftedFirst, shiftedLast],
            occurrence,
            selectedLines: targetLines.slice(shiftedFirst - 1, shiftedLast),
            currentBlob: targetBlobOid,
          };
        }
      }

      // Check exact content matches with uniqueness, work budget, & strict derived-context rules (R222, R223, N160, N165)
      const origOccRes = findExactLineWindows(origLines, origSlice, 2);
      const origWasUnique = !origOccRes.budgetExceeded && origOccRes.matches.length === 1;
      const isRenamedWithEdits = Boolean(side.path && side.path !== targetPath);
      const targetDigest = digestLines(origSlice);
      const derivedAnchor: Anchor = {
        algorithm: 'lines-v1',
        digest: targetDigest,
        ...(first > 1
          ? {
              before: origLines
                .slice(Math.max(0, first - 4), first - 1)
                .reverse()
                .map(l => digestLines([l])),
            }
          : { atStart: true }),
        ...(last < origLines.length
          ? { after: origLines.slice(last, last + 3).map(l => digestLines([l])) }
          : { atEnd: true }),
      };

      const candRes = findExactLineWindows(targetLines, origSlice);
      if (candRes.budgetExceeded) {
        return {
          status: 'ambiguous',
          reason: `Relocation scan for "${targetPath}" exceeded the exact-window safety budget.`,
          path: targetPath,
          currentBlob: targetBlobOid,
        };
      }
      const candidates = candRes.matches;
      if (candidates.length === 1) {
        const idx = candidates[0];
        // R222: Within the same file, accept a unique candidate when the original selection was also unique.
        // N160 / FRAGMENTS.md:46: For a rename with edits (`targetPath !== side.path`), require matching neighboring
        // context (`allDerivedAnchorHintsPass`) rather than accepting solely on `origWasUnique`.
        // R223: When the original selection was NOT unique, require ALL derived hints to match; otherwise return ambiguous.
        if (
          (!isRenamedWithEdits && origWasUnique) ||
          origLines.length === width ||
          allDerivedAnchorHintsPass(targetLines, idx, width, derivedAnchor)
        ) {
          return {
            status: 'verified',
            method: 'anchor',
            path: targetPath,
            lines: [idx + 1, idx + width],
            occurrence: 1,
            selectedLines: targetLines.slice(idx, idx + width),
            currentBlob: targetBlobOid,
          };
        }
        return {
          status: 'ambiguous',
          reason: isRenamedWithEdits
            ? `Renamed file "${targetPath}" was edited and the matching occurrence lacks corroborating neighboring context.`
            : `Original selection was not unique in its source blob and the remaining occurrence in "${targetPath}" lacks full matching context.`,
          path: targetPath,
          currentBlob: targetBlobOid,
          candidateRanges: [[idx + 1, idx + width]],
        };
      } else if (candidates.length > 1) {
        // R223: Disambiguate multiple candidates ONLY when a unique candidate satisfies ALL derived hints
        const verified = candidates.filter(idx =>
          allDerivedAnchorHintsPass(targetLines, idx, width, derivedAnchor),
        );
        if (verified.length === 1) {
          const idx = verified[0];
          return {
            status: 'verified',
            method: 'anchor',
            path: targetPath,
            lines: [idx + 1, idx + width],
            occurrence: candidates.indexOf(idx) + 1,
            selectedLines: targetLines.slice(idx, idx + width),
            currentBlob: targetBlobOid,
          };
        }
        return {
          status: 'ambiguous',
          reason: `Multiple matching occurrences (${candidates.length}) of the selected block exist in "${targetPath}".`,
          path: targetPath,
          currentBlob: targetBlobOid,
          candidateRanges: candidates.map(idx => [idx + 1, idx + width]),
        };
      }

      // Rule 4: Original lines were modified or deleted; return display-only projected range
      const projectedRange = projectModifiedBounds(first, last, hunks, targetLines.length);
      return {
        status: 'stale',
        modified: true,
        ...(projectedRange ? { projectedRange } : {}),
        reason: `Selected block in "${targetPath}" was modified or removed since the guide was written.`,
        path: targetPath,
        currentBlob: targetBlobOid,
      };
    }
  }

  // Rule 3: Original blob is unavailable locally
  // Per spec/v1/FRAGMENTS.md: absent original blob never authorizes cross-path search
  if (targetPath !== side.path) {
    return {
      status: 'unavailable',
      reason: `Original blob for "${side.path}" is unavailable locally; cannot relocate across paths to "${targetPath}".`,
      path: targetPath,
      currentBlob: targetBlobOid,
    };
  }

  // 3a. Whole-file Git blob proof using zero-copy Buffer subarrays with an explicit work budget (R225)
  if (first === 1 && width <= targetLines.length) {
    const format = getObjectFormat(cwd);
    const offsets = computeLineByteOffsets(targetBytes);
    const matchingStarts: number[] = [];
    let hashedBytes = 0;
    let ops = 0;
    let budgetExceeded = false;

    if (offsets.length - 1 === targetLines.length) {
      for (let start = 0; start <= targetLines.length - width; start++) {
        const sub = targetBytes.subarray(offsets[start], offsets[start + width]);
        hashedBytes += sub.length;
        ops += width;
        if (hashedBytes > MAX_FALLBACK_HASH_BYTES || ops > MAX_FALLBACK_WINDOW_OPS) {
          budgetExceeded = true;
          break;
        }
        if (gitBlobOid(sub, format) === side.blob) {
          matchingStarts.push(start);
        }
      }
    }

    if (budgetExceeded) {
      return {
        status: 'unavailable',
        reason: `Target file "${targetPath}" exceeds the missing-blob whole-file scan budget; fetch original Git blob ${side.blob.slice(0, 7)} to verify.`,
        path: targetPath,
        currentBlob: targetBlobOid,
      };
    }

    if (matchingStarts.length === 1) {
      const idx = matchingStarts[0];
      if (!verifyStoredAnchorAgainstOriginal(targetLines.slice(idx, idx + width), 0, width, side.anchor)) {
        return {
          status: 'stale',
          reason: 'Stored anchor contradicts matched whole-file blob bytes.',
          path: targetPath,
          currentBlob: targetBlobOid,
        };
      }
      return {
        status: 'verified',
        path: targetPath,
        lines: [idx + 1, idx + width],
        occurrence: 1,
        selectedLines: targetLines.slice(idx, idx + width),
        currentBlob: targetBlobOid,
      };
    }
    if (matchingStarts.length > 1) {
      return {
        status: 'ambiguous',
        reason: 'Whole-file blob content appears multiple times in the target file.',
        path: targetPath,
        currentBlob: targetBlobOid,
        candidateRanges: matchingStarts.map(idx => [idx + 1, idx + width]),
      };
    }
  }

  // 3b. Partial selection anchor-backed relocation with bounded sliding digest scan (R225)
  if (side.anchor) {
    const scan = findOverlappingWindowsByDigest(targetLines, width, side.anchor.digest);
    if (scan.budgetExceeded) {
      return {
        status: 'unavailable',
        reason: `Target file "${targetPath}" exceeds the missing-blob anchor scan budget; fetch original Git blob ${side.blob.slice(0, 7)} to verify.`,
        path: targetPath,
        currentBlob: targetBlobOid,
      };
    }
    const candidates = scan.matches;
    if (candidates.length === 0) {
      return {
        status: 'stale',
        reason: 'Recorded anchor digest was not found in the current file.',
        path: targetPath,
        currentBlob: targetBlobOid,
      };
    }
    if (candidates.length > 1) {
      return {
        status: 'ambiguous',
        reason: `Multiple overlapping occurrences (${candidates.length}) match the recorded anchor digest.`,
        path: targetPath,
        currentBlob: targetBlobOid,
        candidateRanges: candidates.map(idx => [idx + 1, idx + width]),
      };
    }
    const idx = candidates[0];
    if (anchorEvidencePasses(targetLines, idx, width, side.anchor)) {
      return {
        status: 'verified',
        path: targetPath,
        lines: [idx + 1, idx + width],
        occurrence: 1,
        selectedLines: targetLines.slice(idx, idx + width),
        currentBlob: targetBlobOid,
      };
    }
    return {
      status: 'unavailable',
      reason: 'Unique digest match lacks corroborating boundary or offset-neighbor proof.',
      path: targetPath,
      currentBlob: targetBlobOid,
    };
  }

  return {
    status: 'unavailable',
    reason: 'Original Git blob is unavailable locally and no recovery anchor was recorded.',
    path: targetPath,
    currentBlob: targetBlobOid,
  };
}

export function resolveFileRefInDiff(
  cwd: string,
  ref: ExpandedFileRef,
  diffFiles: DiffFileEntry[],
  baseCommit: string,
  headCommit?: string,
  afterFallbackTree?: Map<string, { oid: string; mode: string }> | null,
): FileRefResolution {
  const match = diffFiles.find(entry => {
    const beforeOk =
      (ref.before === null && entry.before === null) ||
      (ref.before !== null && entry.before !== null && ref.before.path === entry.before.path);
    const afterOk =
      (ref.after === null && entry.after === null) ||
      (ref.after !== null && entry.after !== null && ref.after.path === entry.after.path);
    return beforeOk && afterOk;
  });

  if (!match) {
    // Allow context fileRef verification directly against base/head trees (or draft fallback tree — R114)
    if (ref.role === 'context') {
      const bEntry = ref.before ? readTreeEntry(cwd, baseCommit, ref.before.path) : null;
      const aEntry = ref.after
        ? headCommit
          ? readTreeEntry(cwd, headCommit, ref.after.path)
          : (afterFallbackTree?.get(ref.after.path) ?? readTreeEntry(cwd, baseCommit, ref.after.path))
        : null;
      const beforeMatches = !ref.before || (bEntry?.oid === ref.before.object && bEntry?.mode === ref.before.mode);
      const afterMatches = !ref.after || (aEntry?.oid === ref.after.object && aEntry?.mode === ref.after.mode);
      if (beforeMatches && afterMatches) {
        return { status: 'verified', matchedEvents: [] };
      }
    }
    return {
      status: 'stale',
      reason: 'Recorded file change is not present in the compared diff.',
      matchedEvents: [],
    };
  }

  if (ref.change === 'rename') {
    if (match.fileEvents.includes('rename')) {
      return { status: 'verified', matchedEvents: ['rename'] };
    }
    return { status: 'stale', reason: 'File rename no longer holds in the net diff.', matchedEvents: [] };
  }

  if (ref.change === 'mode') {
    if (
      match.fileEvents.includes('mode') &&
      (!ref.before || match.before?.mode === ref.before.mode) &&
      (!ref.after || match.after?.mode === ref.after.mode)
    ) {
      return { status: 'verified', matchedEvents: ['mode'] };
    }
    return { status: 'stale', reason: 'File mode change no longer matches the net diff.', matchedEvents: [] };
  }

  if (ref.change === 'content') {
    const beforeOk = !ref.before || match.before?.object === ref.before.object;
    const afterOk = !ref.after || match.after?.object === ref.after.object;
    if (beforeOk && afterOk) {
      return { status: 'verified', matchedEvents: ['content'] };
    }
    return { status: 'stale', reason: 'File snapshot object changed in the net diff.', matchedEvents: [] };
  }

  // Payload/type events: binary, empty, symlink, submodule, typechange
  if (!match.fileEvents.includes(ref.change)) {
    return {
      status: 'stale',
      reason: `Expected "${ref.change}" event not present in the net diff.`,
      matchedEvents: [],
    };
  }
  const beforeOk = !ref.before || (match.before?.object === ref.before.object && match.before?.mode === ref.before.mode);
  const afterOk = !ref.after || (match.after?.object === ref.after.object && match.after?.mode === ref.after.mode);
  if (!beforeOk || !afterOk) {
    return {
      status: 'stale',
      reason: `File "${ref.change}" metadata changed since the guide was written.`,
      matchedEvents: [],
    };
  }

  return { status: 'verified', matchedEvents: [ref.change] };
}

export { splitGitTextLines };
