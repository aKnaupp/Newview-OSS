/**
 * Clean-room Apache-2.0 Histogram Diff + deterministic hunk boundary compaction in pure TypeScript.
 *
 * Designed from the public algorithmic specification (Histogram LCS with minimum-frequency tie-breaking,
 * linear-space Myers O(ND) fallback, and deterministic `--no-indent-heuristic` hunk shifting) without
 * translating any third-party LGPL/EDL source code.
 *
 * Operates on raw byte lines (`latin1` 1-to-1 byte slices retaining trailing `0x0a`) so opaque non-UTF-8
 * sequences such as `0x80 0x0a` vs `0x81 0x0a` never collide via Unicode replacement characters, and
 * emits `-U0` hunks matching Git's exact `(oldStart, oldCount, newStart, newCount)` conventions.
 */

export interface HistogramDiffHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  beforeRange: [number, number] | null;
  afterRange: [number, number] | null;
}

const MAX_CHAIN_LENGTH = 64;
const MYERS_MAX_COST_MIN = 256;

interface EncodedLines {
  a: Int32Array;
  b: Int32Array;
  uniqueCount: number;
}

/**
 * Splits a raw byte buffer into lines retaining trailing LF (`0x0a`) so `"foo\n"` and `"foo"`
 * remain distinct tokens, matching Git's `--text` line comparison semantics.
 */
function splitRawByteLines(buf: Buffer): string[] {
  const len = buf.length;
  if (len === 0) return [];
  const lines: string[] = [];
  let start = 0;
  while (start < len) {
    const nl = buf.indexOf(0x0a, start);
    if (nl < 0) {
      lines.push(buf.toString('latin1', start, len));
      break;
    }
    lines.push(buf.toString('latin1', start, nl + 1));
    start = nl + 1;
  }
  return lines;
}

function encodeByteLines(beforeBuf: Buffer, afterBuf: Buffer): EncodedLines {
  const aRaw = splitRawByteLines(beforeBuf);
  const bRaw = splitRawByteLines(afterBuf);
  const intern = new Map<string, number>();
  let nextId = 0;

  const a = new Int32Array(aRaw.length);
  for (let i = 0; i < aRaw.length; i++) {
    const line = aRaw[i];
    let id = intern.get(line);
    if (id === undefined) {
      id = nextId++;
      intern.set(line, id);
    }
    a[i] = id;
  }

  const b = new Int32Array(bRaw.length);
  for (let i = 0; i < bRaw.length; i++) {
    const line = bRaw[i];
    let id = intern.get(line);
    if (id === undefined) {
      id = nextId++;
      intern.set(line, id);
    }
    b[i] = id;
  }

  return { a, b, uniqueCount: nextId };
}

/**
 * Reduced-alphabet linear-space divide-and-conquer Myers O(ND) solver (Eugene W. Myers, 1986, Section 4b)
 * with a bounded search cost cutoff so pathological high-divergence files complete in linear memory.
 *
 * Marks all lines in `[aStart..aEnd)` and `[bStart..bEnd)` as changed first, restricts the search to
 * lines present on both sides (in O(range) time using reusable epoch arrays), and clears `aChanged`/`bChanged`
 * back to `0` for every matched line.
 */
function myersReducedSolve(
  a: Int32Array,
  aStart: number,
  aEnd: number,
  b: Int32Array,
  bStart: number,
  bEnd: number,
  aChanged: Uint8Array,
  bChanged: Uint8Array,
  seenA: Int32Array,
  seenB: Int32Array,
  epoch: number,
): void {
  for (let i = aStart; i < aEnd; i++) {
    aChanged[i] = 1;
    seenA[a[i]] = epoch;
  }
  for (let j = bStart; j < bEnd; j++) {
    bChanged[j] = 1;
    seenB[b[j]] = epoch;
  }

  let aKeepLen = 0;
  for (let i = aStart; i < aEnd; i++) {
    if (seenB[a[i]] === epoch) aKeepLen++;
  }
  if (aKeepLen === 0) return;

  let bKeepLen = 0;
  for (let j = bStart; j < bEnd; j++) {
    if (seenA[b[j]] === epoch) bKeepLen++;
  }
  if (bKeepLen === 0) return;

  const aMap = new Int32Array(aKeepLen);
  const aa = new Int32Array(aKeepLen);
  let ak = 0;
  for (let i = aStart; i < aEnd; i++) {
    const id = a[i];
    if (seenB[id] === epoch) {
      aMap[ak] = i;
      aa[ak] = id;
      ak++;
    }
  }

  const bMap = new Int32Array(bKeepLen);
  const bb = new Int32Array(bKeepLen);
  let bk = 0;
  for (let j = bStart; j < bEnd; j++) {
    const id = b[j];
    if (seenA[id] === epoch) {
      bMap[bk] = j;
      bb[bk] = id;
      bk++;
    }
  }

  // Iterative stack avoids recursion depth overflow on large files
  const stack: Array<[number, number, number, number]> = [[0, aKeepLen, 0, bKeepLen]];

  while (stack.length > 0) {
    let [as, ae, bs, be] = stack.pop()!;

    // Trim matching prefix and suffix, marking matched lines unchanged
    while (as < ae && bs < be && aa[as] === bb[bs]) {
      aChanged[aMap[as]] = 0;
      bChanged[bMap[bs]] = 0;
      as++;
      bs++;
    }
    while (as < ae && bs < be && aa[ae - 1] === bb[be - 1]) {
      ae--;
      be--;
      aChanged[aMap[ae]] = 0;
      bChanged[bMap[be]] = 0;
    }

    const n = ae - as;
    const m = be - bs;
    if (n === 0 || m === 0) continue;

    const maxD = Math.ceil((n + m) / 2);
    const cutoffD = Math.min(maxD, Math.max(MYERS_MAX_COST_MIN, Math.ceil(Math.sqrt(n + m)) * 4));
    const size = 2 * cutoffD + 3;
    const offset = cutoffD + 1;
    const vf = new Int32Array(size);
    const vb = new Int32Array(size);
    vf.fill(-1);
    vb.fill(-1);
    vf[offset + 1] = 0;
    vb[offset + 1] = 0;

    const delta = n - m;
    const odd = (delta & 1) !== 0;

    let splitFound = false;
    let midX = 0;
    let midY = 0;
    let midU = 0;
    let midV = 0;

    let bestFwdScore = -1;
    let bestFwdX = 0;
    let bestFwdY = 0;
    let bestBwdScore = -1;
    let bestBwdX = n;
    let bestBwdY = m;

    outer: for (let d = 0; d <= cutoffD; d++) {
      // Forward step (descending diagonal order matches standard tie-breaking)
      for (let k = d; k >= -d; k -= 2) {
        let x: number;
        if (k === -d || (k !== d && vf[offset + k - 1] < vf[offset + k + 1])) {
          x = vf[offset + k + 1];
        } else {
          x = vf[offset + k - 1] + 1;
        }
        let y = x - k;
        const startX = x;
        const startY = y;
        while (x < n && y < m && aa[as + x] === bb[bs + y]) {
          x++;
          y++;
        }
        vf[offset + k] = x;

        if (x <= n && y <= m && x + y > bestFwdScore) {
          bestFwdScore = x + y;
          bestFwdX = x;
          bestFwdY = y;
        }

        if (odd && k >= delta - (d - 1) && k <= delta + (d - 1)) {
          const bkDiag = delta - k;
          const bx = vb[offset + bkDiag];
          if (bx >= 0 && x + bx >= n) {
            midX = startX;
            midY = startY;
            midU = x;
            midV = y;
            splitFound = true;
            break outer;
          }
        }
      }

      // Backward step (descending diagonal order)
      for (let k = d; k >= -d; k -= 2) {
        let bx: number;
        if (k === -d || (k !== d && vb[offset + k - 1] < vb[offset + k + 1])) {
          bx = vb[offset + k + 1];
        } else {
          bx = vb[offset + k - 1] + 1;
        }
        let by = bx - k;
        const revStartX = n - bx;
        const revStartY = m - by;
        while (bx < n && by < m && aa[ae - 1 - bx] === bb[be - 1 - by]) {
          bx++;
          by++;
        }
        vb[offset + k] = bx;

        const rx = n - bx;
        const ry = m - by;
        if (rx >= 0 && ry >= 0 && bx + by > bestBwdScore) {
          bestBwdScore = bx + by;
          bestBwdX = rx;
          bestBwdY = ry;
        }

        if (!odd && k >= delta - d && k <= delta + d) {
          const fkDiag = delta - k;
          const fx = vf[offset + fkDiag];
          if (fx >= 0 && fx + bx >= n) {
            midX = rx;
            midY = ry;
            midU = revStartX;
            midV = revStartY;
            splitFound = true;
            break outer;
          }
        }
      }
    }

    if (splitFound) {
      const x1 = Math.max(0, Math.min(n, midX));
      const y1 = Math.max(0, Math.min(m, midY));
      const x2 = Math.max(x1, Math.min(n, midU));
      const y2 = Math.max(y1, Math.min(m, midV));
      if ((x1 === 0 && y1 === 0 && x2 === 0 && y2 === 0) || (x1 === n && y1 === m && x2 === n && y2 === m)) {
        continue;
      }
      for (let x = x1, y = y1; x < x2 && y < y2; x++, y++) {
        aChanged[aMap[as + x]] = 0;
        bChanged[bMap[bs + y]] = 0;
      }
      stack.push([as + x2, ae, bs + y2, be]);
      stack.push([as, as + x1, bs, bs + y1]);
    } else if (bestFwdScore >= bestBwdScore && (bestFwdX > 0 || bestFwdY > 0) && (bestFwdX < n || bestFwdY < m)) {
      stack.push([as + bestFwdX, ae, bs + bestFwdY, be]);
      stack.push([as, as + bestFwdX, bs, bs + bestFwdY]);
    } else if ((bestBwdX > 0 || bestBwdY > 0) && (bestBwdX < n || bestBwdY < m)) {
      stack.push([as + bestBwdX, ae, bs + bestBwdY, be]);
      stack.push([as, as + bestBwdX, bs, bs + bestBwdY]);
    }
  }
}

/**
 * Histogram LCS solver selecting the longest/lowest-frequency matching region in `a[as..ae)`
 * (capped at `MAX_CHAIN_LENGTH = 64`) while scanning `b[bs..be)` ascending without pre-trimming
 * common prefix/suffix, falling back to linear-space Myers when no low-frequency common line exists.
 */
function histogramSolve(
  a: Int32Array,
  b: Int32Array,
  uniqueCount: number,
  aChanged: Uint8Array,
  bChanged: Uint8Array,
  seenA: Int32Array,
  seenB: Int32Array,
  epochState: { value: number },
): void {
  const head = new Int32Array(uniqueCount);
  const count = new Int32Array(uniqueCount);
  const next = new Int32Array(a.length);
  const touched = new Int32Array(a.length);

  head.fill(-1);

  const stack: Array<[number, number, number, number]> = [[0, a.length, 0, b.length]];

  while (stack.length > 0) {
    const [as, ae, bs, be] = stack.pop()!;

    if (as === ae) {
      for (let j = bs; j < be; j++) bChanged[j] = 1;
      continue;
    }
    if (bs === be) {
      for (let i = as; i < ae; i++) aChanged[i] = 1;
      continue;
    }

    // Build occurrence histogram for a[as..ae) in reverse so chains iterate ascending
    let touchedLen = 0;
    for (let i = ae - 1; i >= as; i--) {
      const id = a[i];
      const prevCount = count[id];
      if (prevCount === 0) {
        touched[touchedLen++] = id;
      }
      if (prevCount <= MAX_CHAIN_LENGTH) {
        next[i] = head[id];
        head[id] = i;
      }
      count[id] = prevCount + 1;
    }

    let hasCommon = false;
    let foundLowFreq = false;
    let bestMinCount = MAX_CHAIN_LENGTH + 1;
    let bestLen = 0;
    let bestAs = as;
    let bestAe = as;
    let bestBs = bs;
    let bestBe = bs;

    let bIdx = bs;
    while (bIdx < be) {
      const id = b[bIdx];
      const c = count[id];
      if (c === 0) {
        bIdx++;
        continue;
      }
      hasCommon = true;
      if (c > bestMinCount) {
        bIdx++;
        continue;
      }

      let bNext = bIdx + 1;
      let aPos = head[id];
      while (aPos !== -1) {
        let aLo = aPos;
        let bLo = bIdx;
        let regionMin = c;

        while (aLo > as && bLo > bs && a[aLo - 1] === b[bLo - 1]) {
          aLo--;
          bLo--;
          const rc = count[a[aLo]];
          if (rc < regionMin) regionMin = rc;
        }

        let aHi = aPos + 1;
        let bHi = bIdx + 1;
        while (aHi < ae && bHi < be && a[aHi] === b[bHi]) {
          const rc = count[a[aHi]];
          if (rc < regionMin) regionMin = rc;
          aHi++;
          bHi++;
        }

        if (bNext < bHi) bNext = bHi;

        const regionLen = aHi - aLo;
        if (!foundLowFreq || regionLen > bestLen || regionMin < bestMinCount) {
          foundLowFreq = true;
          if (regionMin < bestMinCount) bestMinCount = regionMin;
          bestLen = regionLen;
          bestAs = aLo;
          bestAe = aHi;
          bestBs = bLo;
          bestBe = bHi;
        }

        aPos = next[aPos];
        while (aPos !== -1 && aPos < aHi) {
          aPos = next[aPos];
        }
      }
      bIdx = bNext;
    }

    for (let t = 0; t < touchedLen; t++) {
      const id = touched[t];
      head[id] = -1;
      count[id] = 0;
    }

    if (!hasCommon) {
      for (let i = as; i < ae; i++) aChanged[i] = 1;
      for (let j = bs; j < be; j++) bChanged[j] = 1;
      continue;
    }

    if (!foundLowFreq) {
      myersReducedSolve(a, as, ae, b, bs, be, aChanged, bChanged, seenA, seenB, ++epochState.value);
      continue;
    }

    stack.push([bestAe, ae, bestBe, be]);
    stack.push([as, bestAs, bs, bestBs]);
  }
}

/**
 * Deterministic single-side hunk compaction matching `--no-indent-heuristic`:
 * 1. Repeatedly shifts each contiguous change group up (absorbing earlier groups) and maximally
 *    down (absorbing later groups) until no further same-side merges are possible.
 * 2. Tracks whether the gap in `otherChanged` at each valid slide position contains opposite-side
 *    changes, preferring the lowest boundary aligned with an opposite-side change so adjacent
 *    delete/insert hunks coalesce into a single replace hunk.
 */
function compactSide(
  lines: Int32Array,
  changed: Uint8Array,
  otherLen: number,
  otherChanged: Uint8Array,
): void {
  const len = lines.length;

  // Build mapping from each unchanged ordinal k in `changed` to the gap [gapStart[k], gapEnd[k]) in `otherChanged`
  // Actually even simpler: advance `otherGapHasChange` directly along synchronized unchanged lines!
  let i = 0;
  let otherIdx = 0;

  while (true) {
    // Advance past unchanged lines while keeping `otherIdx` at the start of the gap after the last matched line
    while (i < len && changed[i] === 0) {
      while (otherIdx < otherLen && otherChanged[otherIdx] === 1) {
        otherIdx++;
      }
      // Step over the synchronized matching line in `other`
      otherIdx++;
      i++;
    }
    if (i >= len) break;

    let start = i;
    let end = i;
    while (end < len && changed[end] === 1) {
      end++;
    }

    // `otherIdx` is positioned at the start of the gap in `other` facing `[start, end)`.
    // The gap has an opposite-side change iff `otherIdx < otherLen && otherChanged[otherIdx] === 1`.
    const gapHasOtherChange = (oStart: number): boolean =>
      oStart < otherLen && otherChanged[oStart] === 1;

    const stepOtherBack = (oStart: number): number => {
      // Move back over the 1 matched line immediately before `oStart`, then to the start of the preceding gap
      let p = oStart - 1;
      while (p > 0 && otherChanged[p - 1] === 1) {
        p--;
      }
      return p;
    };

    const stepOtherForward = (oStart: number): number => {
      // Skip any changes in the current gap, then step over the 1 matched line into the next gap
      let p = oStart;
      while (p < otherLen && otherChanged[p] === 1) {
        p++;
      }
      return p + 1;
    };

    let merged: boolean;
    let bestAlignedStart = -1;
    let bestAlignedEnd = -1;
    let bestAlignedOther = -1;

    do {
      merged = false;
      bestAlignedStart = -1;
      bestAlignedEnd = -1;
      bestAlignedOther = -1;

      // 1. Slide group maximally upward while preceding unchanged line equals last line of group
      while (start > 0 && lines[start - 1] === lines[end - 1]) {
        changed[--start] = 1;
        changed[--end] = 0;
        while (start > 0 && changed[start - 1] === 1) {
          start--;
        }
        otherIdx = stepOtherBack(otherIdx);
      }

      if (gapHasOtherChange(otherIdx)) {
        bestAlignedStart = start;
        bestAlignedEnd = end;
        bestAlignedOther = otherIdx;
      }

      const endOfFile = end === len;

      // 2. Slide group maximally downward while following line equals first line of group
      while (end < len && lines[start] === lines[end]) {
        changed[start++] = 0;
        changed[end++] = 1;
        let hitSameSide = false;
        while (end < len && changed[end] === 1) {
          end++;
          hitSameSide = true;
          merged = true;
        }
        otherIdx = stepOtherForward(otherIdx);
        if (!hitSameSide && gapHasOtherChange(otherIdx)) {
          bestAlignedStart = start;
          bestAlignedEnd = end;
          bestAlignedOther = otherIdx;
        }
      }

      if (endOfFile) break;
    } while (merged);

    if (!gapHasOtherChange(otherIdx) && bestAlignedStart >= 0 && bestAlignedStart !== start) {
      for (let k = start; k < end; k++) changed[k] = 0;
      for (let k = bestAlignedStart; k < bestAlignedEnd; k++) changed[k] = 1;
      start = bestAlignedStart;
      end = bestAlignedEnd;
      otherIdx = bestAlignedOther;
    }

    i = end;
  }
}

/**
 * Computes exact `-U0` histogram diff hunks between two raw byte buffers in pure TypeScript.
 * Produces zero temporary files and zero subprocesses.
 */
export function computeHistogramHunksPure(
  beforeBytes: Buffer,
  afterBytes: Buffer,
): HistogramDiffHunk[] {
  if (beforeBytes.equals(afterBytes)) return [];

  const { a, b, uniqueCount } = encodeByteLines(beforeBytes, afterBytes);
  const n = a.length;
  const m = b.length;

  const aChanged = new Uint8Array(n);
  const bChanged = new Uint8Array(m);
  const seenA = new Int32Array(uniqueCount);
  const seenB = new Int32Array(uniqueCount);
  const epochState = { value: 0 };

  histogramSolve(a, b, uniqueCount, aChanged, bChanged, seenA, seenB, epochState);

  // Compact both sides deterministically (matching `--no-indent-heuristic`)
  compactSide(a, aChanged, m, bChanged);
  compactSide(b, bChanged, n, aChanged);

  // If independent side compaction aligned previously separated common lines inside
  // the same replace hunk, resolve those hunks with reduced-alphabet linear-space Myers.
  {
    let ri = 0;
    let rj = 0;
    while (ri < n || rj < m) {
      while (ri < n && rj < m && aChanged[ri] === 0 && bChanged[rj] === 0) {
        ri++;
        rj++;
      }
      const ri0 = ri;
      const rj0 = rj;
      while (ri < n && aChanged[ri] === 1) ri++;
      while (rj < m && bChanged[rj] === 1) rj++;
      if (ri > ri0 && rj > rj0) {
        myersReducedSolve(a, ri0, ri, b, rj0, rj, aChanged, bChanged, seenA, seenB, ++epochState.value);
      }
    }
  }

  const hunks: HistogramDiffHunk[] = [];
  let i = 0;
  let j = 0;

  while (i < n || j < m) {
    while (i < n && j < m && aChanged[i] === 0 && bChanged[j] === 0) {
      i++;
      j++;
    }
    if (i >= n && j >= m) break;

    const i0 = i;
    const j0 = j;
    while (i < n && aChanged[i] === 1) i++;
    while (j < m && bChanged[j] === 1) j++;

    const oldCount = i - i0;
    const newCount = j - j0;
    if (oldCount === 0 && newCount === 0) continue;

    // Git `-U0` convention: 0-count anchor sits immediately before the insertion/deletion
    // (0 when at line 1).
    const oldStart = oldCount > 0 ? i0 + 1 : i0;
    const newStart = newCount > 0 ? j0 + 1 : j0;

    hunks.push({
      oldStart,
      oldCount,
      newStart,
      newCount,
      beforeRange: oldCount > 0 ? [oldStart, oldStart + oldCount - 1] : null,
      afterRange: newCount > 0 ? [newStart, newStart + newCount - 1] : null,
    });
  }

  return hunks;
}
