import {
  resolveJsonPointerLocation,
  type GuideDoc,
  type ParsedYamlResult,
  type UnexplainedSpan,
} from '@newview/core';
import type { DiffFileEntry } from '../diff.js';

export const VALID_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/**
 * Compact sorted, merged 1-based inclusive line interval set (`Array<[start, end]>`) replacing
 * per-line `${path}\0${side}\0${ln}` Set/Map string allocations on large multi-hundred-thousand-line diffs.
 */
export class LineIntervalSet {
  private ranges: Array<[number, number]> = [];

  static fromRange(start: number, end: number): LineIntervalSet {
    const set = new LineIntervalSet();
    if (start <= end) {
      set.ranges.push([start, end]);
    }
    return set;
  }

  isEmpty(): boolean {
    return this.ranges.length === 0;
  }

  toRanges(): Array<[number, number]> {
    return this.ranges.map(([a, b]) => [a, b]);
  }

  countLines(): number {
    let total = 0;
    for (let i = 0; i < this.ranges.length; i++) {
      const [a, b] = this.ranges[i];
      total += b - a + 1;
    }
    return total;
  }

  has(line: number): boolean {
    let lo = 0;
    let hi = this.ranges.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const [a, b] = this.ranges[mid];
      if (line < a) {
        hi = mid - 1;
      } else if (line > b) {
        lo = mid + 1;
      } else {
        return true;
      }
    }
    return false;
  }

  intersectsRange(start: number, end: number): boolean {
    if (start > end || this.ranges.length === 0) return false;
    let lo = 0;
    let hi = this.ranges.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const [a, b] = this.ranges[mid];
      if (b < start) {
        lo = mid + 1;
      } else if (a > end) {
        hi = mid - 1;
      } else {
        return true;
      }
    }
    return false;
  }

  /**
   * Inserts `[start, end]` (merging overlapping or adjacent intervals) and returns the exact count
   * of lines that were NOT previously present in this set.
   */
  addRangeCountNew(start: number, end: number): number {
    if (start > end) return 0;
    const r = this.ranges;
    if (r.length === 0) {
      r.push([start, end]);
      return end - start + 1;
    }

    // Binary search first index whose `end >= start - 1`
    let lo = 0;
    let hi = r.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (r[mid][1] < start - 1) lo = mid + 1;
      else hi = mid;
    }

    if (lo === r.length) {
      r.push([start, end]);
      return end - start + 1;
    }
    if (r[lo][0] > end + 1) {
      r.splice(lo, 0, [start, end]);
      return end - start + 1;
    }

    let mergedStart = Math.min(start, r[lo][0]);
    let mergedEnd = Math.max(end, r[lo][1]);
    let alreadyCovered = 0;
    let idx = lo;
    while (idx < r.length && r[idx][0] <= end + 1) {
      const [a, b] = r[idx];
      const ovStart = Math.max(start, a);
      const ovEnd = Math.min(end, b);
      if (ovStart <= ovEnd) {
        alreadyCovered += ovEnd - ovStart + 1;
      }
      if (b > mergedEnd) mergedEnd = b;
      idx++;
    }

    r.splice(lo, idx - lo, [mergedStart, mergedEnd]);
    return end - start + 1 - alreadyCovered;
  }

  addRange(start: number, end: number): void {
    this.addRangeCountNew(start, end);
  }

  addSet(other: LineIntervalSet | undefined): void {
    if (!other || other.ranges.length === 0) return;
    for (let i = 0; i < other.ranges.length; i++) {
      const [a, b] = other.ranges[i];
      this.addRangeCountNew(a, b);
    }
  }

  addSetCountNew(other: LineIntervalSet | undefined): number {
    if (!other || other.ranges.length === 0) return 0;
    let added = 0;
    for (let i = 0; i < other.ranges.length; i++) {
      const [a, b] = other.ranges[i];
      added += this.addRangeCountNew(a, b);
    }
    return added;
  }

  /**
   * Intersects `[start, end]` against `allowed`, adds only those intersected sub-intervals to `this`,
   * and returns the count of newly added lines.
   */
  addRangeIntersectionCountNew(allowed: LineIntervalSet | undefined, start: number, end: number): number {
    if (!allowed || start > end || allowed.ranges.length === 0) return 0;
    const ar = allowed.ranges;
    let lo = 0;
    let hi = ar.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (ar[mid][1] < start) lo = mid + 1;
      else hi = mid;
    }
    let added = 0;
    for (let i = lo; i < ar.length; i++) {
      const [a, b] = ar[i];
      if (a > end) break;
      const is = Math.max(start, a);
      const ie = Math.min(end, b);
      if (is <= ie) {
        added += this.addRangeCountNew(is, ie);
      }
    }
    return added;
  }

  /**
   * Returns a new `LineIntervalSet` containing lines in `this` that are NOT in `excluded`.
   */
  subtract(excluded: LineIntervalSet | undefined): LineIntervalSet {
    const out = new LineIntervalSet();
    if (this.ranges.length === 0) return out;
    if (!excluded || excluded.ranges.length === 0) {
      out.ranges = this.ranges.map(([a, b]) => [a, b]);
      return out;
    }
    const ex = excluded.ranges;
    let j = 0;
    for (let i = 0; i < this.ranges.length; i++) {
      let curStart = this.ranges[i][0];
      const curEnd = this.ranges[i][1];
      while (j < ex.length && ex[j][1] < curStart) {
        j++;
      }
      let k = j;
      while (k < ex.length && ex[k][0] <= curEnd) {
        const [exStart, exEnd] = ex[k];
        if (exStart > curStart) {
          out.ranges.push([curStart, exStart - 1]);
        }
        curStart = exEnd + 1;
        if (curStart > curEnd) break;
        k++;
      }
      if (curStart <= curEnd) {
        out.ranges.push([curStart, curEnd]);
      }
    }
    return out;
  }
}

export class FileSideIntervals {
  private readonly byKey = new Map<string, { path: string; side: 'before' | 'after'; set: LineIntervalSet }>();

  get(path: string, side: 'before' | 'after'): LineIntervalSet | undefined {
    return this.byKey.get(`${path}\0${side}`)?.set;
  }

  getOrCreate(path: string, side: 'before' | 'after'): LineIntervalSet {
    const key = `${path}\0${side}`;
    let entry = this.byKey.get(key);
    if (!entry) {
      entry = { path, side, set: new LineIntervalSet() };
      this.byKey.set(key, entry);
    }
    return entry.set;
  }

  totalLines(): number {
    let sum = 0;
    for (const { set } of this.byKey.values()) {
      sum += set.countLines();
    }
    return sum;
  }

  entries(): IterableIterator<{ path: string; side: 'before' | 'after'; set: LineIntervalSet }> {
    return this.byKey.values();
  }
}

/**
 * Tracks classification kinds across `(path, side)` intervals in `O(intervals)` on non-conflicting
 * guides while reporting exact per-line conflicts (`line: ln`) whenever two distinct kinds overlap.
 */
export class ClassificationConflictTracker {
  private readonly spansByKey = new Map<string, Array<{ start: number; end: number; kind: string }>>();

  applyClassificationRange(
    path: string,
    side: 'before' | 'after',
    start: number,
    end: number,
    kind: string,
    rawChanged: LineIntervalSet | undefined,
    excludedChanged: LineIntervalSet,
    onConflict: (line: number, prevKind: string) => void,
  ): number {
    if (start > end) return 0;
    const key = `${path}\0${side}`;
    let list = this.spansByKey.get(key);
    if (!list) {
      list = [];
      this.spansByKey.set(key, list);
    }

    const hasConflict = list.some(s => s.kind !== kind && s.start <= end && start <= s.end);
    if (!hasConflict) {
      list.push({ start, end, kind });
      return excludedChanged.addRangeIntersectionCountNew(rawChanged, start, end);
    }

    let newlyExcluded = 0;
    for (let ln = start; ln <= end; ln++) {
      let prevKind: string | undefined;
      for (let i = 0; i < list.length; i++) {
        const sp = list[i];
        if (sp.start <= ln && ln <= sp.end) {
          prevKind = sp.kind;
          break;
        }
      }
      if (prevKind && prevKind !== kind) {
        onConflict(ln, prevKind);
        continue;
      }
      if (!prevKind) {
        const last = list.at(-1);
        if (last && last.kind === kind && last.end + 1 === ln) {
          last.end = ln;
        } else {
          list.push({ start: ln, end: ln, kind });
        }
      }
      if (rawChanged?.has(ln)) {
        newlyExcluded += excludedChanged.addRangeCountNew(ln, ln);
      }
    }
    return newlyExcluded;
  }
}

export function escapeJsonPointerSeg(seg: string): string {
  return seg.replace(/~/g, '~0').replace(/\//g, '~1');
}

export function resolveGuidePointerLoc(
  guideAst: { doc: ParsedYamlResult['doc']; lineCounter: ParsedYamlResult['lineCounter'] } | undefined,
  pointer: string,
  preParsedPointerLocations?: Record<string, { line?: number; column?: number }>,
): { guideLine?: number; guideColumn?: number } {
  if (guideAst) {
    const loc = resolveJsonPointerLocation(guideAst.doc, guideAst.lineCounter, pointer);
    return {
      ...(loc.line ? { guideLine: loc.line } : {}),
      ...(loc.column ? { guideColumn: loc.column } : {}),
    };
  }
  const cached = preParsedPointerLocations?.[pointer];
  if (!cached) return {};
  return {
    ...(cached.line ? { guideLine: cached.line } : {}),
    ...(cached.column ? { guideColumn: cached.column } : {}),
  };
}

/**
 * Extracts a compact structured-clone-safe map of all JSON pointers queried by `runCheck`
 * so Phase 2 in a separate Worker thread can reuse a Phase 1 `preParsedGuide` without losing
 * `guideLine`/`guideColumn` locations on diagnostics, classifications, exclusions, or signals.
 */
export function extractGuidePointerLocations(
  guide: GuideDoc,
  guideAst?: { doc: ParsedYamlResult['doc']; lineCounter: ParsedYamlResult['lineCounter'] },
): Record<string, { line?: number; column?: number }> {
  const out: Record<string, { line?: number; column?: number }> = {};
  if (!guideAst) return out;
  const record = (pointer: string) => {
    const loc = resolveJsonPointerLocation(guideAst.doc, guideAst.lineCounter, pointer);
    if (loc.line || loc.column) {
      out[pointer] = {
        ...(loc.line ? { line: loc.line } : {}),
        ...(loc.column ? { column: loc.column } : {}),
      };
    }
  };
  record('/repo');
  record('/comparison/base');
  for (const refId of Object.keys(guide.refs ?? {})) {
    const seg = escapeJsonPointerSeg(refId);
    record(`/refs/${seg}`);
    record(`/refs/${seg}/before`);
    record(`/refs/${seg}/after`);
  }
  for (let i = 0; i < (guide.steps?.length ?? 0); i++) record(`/steps/${i}`);
  for (let i = 0; i < (guide.questions?.length ?? 0); i++) record(`/questions/${i}`);
  for (let i = 0; i < (guide.classifications?.length ?? 0); i++) record(`/classifications/${i}`);
  for (let i = 0; i < (guide.exclusions?.length ?? 0); i++) record(`/exclusions/${i}`);
  for (let i = 0; i < (guide.signals?.length ?? 0); i++) record(`/signals/${i}`);
  return out;
}

export function buildUnexplainedFileEventSpan(
  repo: string,
  f: DiffFileEntry,
  event: string,
): UnexplainedSpan {
  const path = f.after?.path ?? f.before?.path ?? '<unknown>';
  const isNonUtf8 = event === 'non-utf8' || Boolean(f.nonUtf8Path);
  const isBinary = f.change === 'binary' || f.fileEvents.includes('binary');
  return {
    repo,
    path,
    event,
    ...(f.before?.path ? { beforePath: f.before.path } : {}),
    ...(f.after?.path ? { afterPath: f.after.path } : {}),
    ...(f.before?.mode ? { beforeMode: f.before.mode } : {}),
    ...(f.after?.mode ? { afterMode: f.after.mode } : {}),
    ...(f.before?.object && VALID_OID_RE.test(f.before.object) ? { beforeObject: f.before.object } : {}),
    ...(f.after?.object && VALID_OID_RE.test(f.after.object) ? { afterObject: f.after.object } : {}),
    ...(isBinary ? { isBinary: true } : {}),
    ...(isNonUtf8 ? { isNonUtf8: true } : {}),
  };
}
