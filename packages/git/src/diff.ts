import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { FileSide, ScopeSummary } from '@newview/core';
import {
  buildDisableRepoDriversEnv,
  buildSafeGitEnv,
  decodeStrictUtf8Text,
  emptyBlobOid,
  emptyTreeOid,
  getObjectFormat,
  gitTryBuffer,
  gitTryBufferAsync,
  gitTryText,
  hashWorkingFilesBatchClean,
  inspectRepoExternalDrivers,
  isSafeGitRefInput,
  listTreePaths,
  listUntrackedFiles,
  readBlobsBatch,
  safeRemoveTempDir,
} from './exec.js';
import { readBlobsBatchAsync } from './batchSession.js';
import { computeHistogramHunksPure } from './histogramDiff.js';

export type DiffChangeKind =
  | 'add'
  | 'delete'
  | 'edit'
  | 'rename'
  | 'mode'
  | 'typechange'
  | 'symlink'
  | 'submodule'
  | 'binary'
  | 'empty';

export interface DiffHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  beforeRange: [number, number] | null;
  afterRange: [number, number] | null;
}

export interface DiffFileSide {
  path: string;
  object: string;
  mode: FileSide['mode'];
  lines: Array<[number, number]>;
  textLines?: string[];
  bytes?: Buffer;
  unreadable?: boolean;
}

export interface DiffFileEntry {
  repo: string;
  change: DiffChangeKind;
  fileEvents: Array<'rename' | 'mode' | 'binary' | 'empty' | 'symlink' | 'submodule' | 'typechange' | 'content'>;
  renameAmbiguous?: boolean;
  incomplete?: boolean;
  incompleteReason?: string;
  /** True when a text diff exceeded the unified size/buffer threshold and degraded to a `'content'` file event (D05, R130, N158). */
  diffTooLarge?: boolean;
  nonUtf8Path?: boolean;
  before: DiffFileSide | null;
  after: DiffFileSide | null;
  hunks: DiffHunk[];
}

export interface ComputedDiff {
  scope: ScopeSummary;
  files: DiffFileEntry[];
  ambiguousRenames: Array<{ beforePath: string; afterPath: string; oid: string }>;
  unreadableBlobs: Array<{ path: string; side: 'before' | 'after'; oid: string }>;
  /** Escaped display paths for tree entries whose raw Git path bytes are not valid UTF-8 (R135). */
  nonUtf8Paths?: string[];
  /** True when rename detection could not run (e.g. partial clone missing promisor blobs — R134). */
  renamesUnverified?: boolean;
  /** True when worktree inspection was requested with clean filters disallowed (Restricted Mode) or untrusted repo filters (D03) and fell back to staged snapshot. */
  unstagedUnavailable?: boolean;
  /** True when the repository defines external clean/process filters and explicit filter permission (`--trust-filters` / repo trust) was not granted (D03). */
  filtersRequireApproval?: boolean;
}

interface RawDiffRecord {
  oldMode: string;
  newMode: string;
  oldOid: string;
  newOid: string;
  status: string;
  score?: number;
  oldPath: string;
  newPath: string;
  nonUtf8Path?: boolean;
}

/** Unified text diff size threshold shared identically by CI and local checks (D05, R130, N158). */
export const MAX_DIFF_TEXT_BYTES = 12 * 1024 * 1024;
const MAX_BATCH_DIFF_TEXT_BYTES = 24 * 1024 * 1024;
const MAX_BATCH_DIFF_PATHS = 200;
const MAX_BATCH_CMD_CHARS = 8000;

function buildIsolatedNoIndexEnv(alternateObjectDirectories?: string[]): NodeJS.ProcessEnv {
  // R364 / N134: Point GIT_INDEX_FILE to a nonexistent path so commit-to-commit `git diff-tree`
  // and blob `git diff` NEVER read CRLF files from the working tree instead of ODB blobs!
  const env = buildSafeGitEnv(undefined, alternateObjectDirectories ? { alternateObjectDirectories } : undefined);
  env.GIT_INDEX_FILE = join(tmpdir(), `newview-nonexistent-index-${process.pid}`);
  return env;
}

function isRegularMode(mode: string): boolean {
  return mode === '100644' || mode === '100755' || mode === '100664';
}

function entryTypeOfMode(mode: string): 'regular' | 'symlink' | 'submodule' | 'absent' {
  if (mode === '000000') return 'absent';
  if (mode === '120000') return 'symlink';
  if (mode === '160000') return 'submodule';
  return 'regular';
}

function escapeRawPathBytes(bytes: Buffer): string {
  let out = '';
  for (const b of bytes) {
    if (b >= 0x20 && b <= 0x7e && b !== 0x5c) {
      out += String.fromCharCode(b);
    } else {
      out += `\\x${b.toString(16).padStart(2, '0')}`;
    }
  }
  return out;
}

function decodeRawPathToken(buf: Buffer): { path: string; nonUtf8: boolean } {
  try {
    return {
      path: new TextDecoder('utf-8', { fatal: true }).decode(buf),
      nonUtf8: false,
    };
  } catch {
    // R135: Escape backslashes (\x5c) and non-printable/non-UTF-8 bytes injectively with a dedicated prefix
    return {
      path: `[non-utf8] ${escapeRawPathBytes(buf)}`,
      nonUtf8: true,
    };
  }
}

/**
 * Parses `git diff-tree/diff-index --raw -z` directly from raw `Buffer` bytes so invalid UTF-8
 * paths NEVER collapse onto U+FFFD replacement strings (R135).
 */
function parseRawZBuffer(rawBuf: Buffer): RawDiffRecord[] {
  const tokens: Buffer[] = [];
  let start = 0;
  for (let i = 0; i < rawBuf.length; i++) {
    if (rawBuf[i] === 0x00) {
      tokens.push(rawBuf.subarray(start, i));
      start = i + 1;
    }
  }
  if (start < rawBuf.length) {
    tokens.push(rawBuf.subarray(start));
  }

  const records: RawDiffRecord[] = [];
  let i = 0;
  while (i < tokens.length) {
    const headerBuf = tokens[i];
    if (!headerBuf || headerBuf.length === 0 || headerBuf[0] !== 0x3a /* ':' */) {
      i++;
      continue;
    }
    const header = headerBuf.toString('ascii');
    const parts = header.slice(1).split(' ');
    const [oldMode, newMode, oldOid, newOid, statusRaw] = parts;
    if (!statusRaw) {
      i++;
      continue;
    }
    const status = statusRaw[0];
    const score = statusRaw.length > 1 ? Number(statusRaw.slice(1)) : undefined;
    i++;
    const p1Buf = tokens[i++] ?? Buffer.alloc(0);
    const d1 = decodeRawPathToken(p1Buf);
    let oldPath = d1.path;
    let newPath = d1.path;
    let nonUtf8Path = d1.nonUtf8;
    if (status === 'R' || status === 'C') {
      const p2Buf = tokens[i++] ?? p1Buf;
      const d2 = decodeRawPathToken(p2Buf);
      newPath = d2.path;
      nonUtf8Path = nonUtf8Path || d2.nonUtf8;
    }
    records.push({
      oldMode,
      newMode,
      oldOid,
      newOid,
      status,
      score,
      oldPath,
      newPath,
      ...(nonUtf8Path ? { nonUtf8Path: true } : {}),
    });
  }
  return records;
}

/**
 * Parses `-U0` unified diff hunk headers strictly by LF lines (never `/^/gm`, which falsely matches
 * after bare `\r`, U+2028, or U+2029 inside file content — R127).
 */
export function parseUnifiedZeroHunks(patch: string): DiffHunk[] {
  const hunks: DiffHunk[] = [];
  const hunkRe = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
  let sawFileHeader = false;
  let inHunkSection = false;
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      sawFileHeader = true;
      inHunkSection = false;
      continue;
    }
    if (line.startsWith('+++ ')) {
      sawFileHeader = true;
      inHunkSection = true;
      continue;
    }
    if ((!sawFileHeader || inHunkSection) && line.startsWith('@@ ')) {
      const m = hunkRe.exec(line);
      if (!m) continue;
      const oldStart = Number(m[1]);
      const oldCount = m[2] === undefined ? 1 : Number(m[2]);
      const newStart = Number(m[3]);
      const newCount = m[4] === undefined ? 1 : Number(m[4]);
      hunks.push({
        oldStart,
        oldCount,
        newStart,
        newCount,
        beforeRange: oldCount > 0 ? [oldStart, oldStart + oldCount - 1] : null,
        afterRange: newCount > 0 ? [newStart, newStart + newCount - 1] : null,
      });
    }
  }
  return hunks;
}

/**
 * Computes exact Git histogram `-U0` hunks between two raw byte buffers using our clean-room
 * pure-TypeScript Histogram + deterministic compaction engine (0 temporary files, 0 subprocesses
 * for buffers up to `MAX_DIFF_TEXT_BYTES`). Falls back to isolated `git diff --no-index` only
 * for unusually huge inputs exceeding `MAX_DIFF_TEXT_BYTES`.
 */
export function computeHistogramHunksFromBytes(
  _cwd: string,
  beforeBytes: Buffer,
  afterBytes: Buffer,
): DiffHunk[] {
  if (beforeBytes.length <= MAX_DIFF_TEXT_BYTES && afterBytes.length <= MAX_DIFF_TEXT_BYTES) {
    return computeHistogramHunksPure(beforeBytes, afterBytes);
  }
  const dir = mkdtempSync(join(tmpdir(), 'newview-diff-'));
  try {
    const aPath = join(dir, 'a');
    const bPath = join(dir, 'b');
    writeFileSync(aPath, beforeBytes);
    writeFileSync(bPath, afterBytes);
    const res = gitTryText(
      dir,
      [
        'diff',
        '--no-index',
        '--text',
        '-U0',
        '--no-color',
        '--no-ext-diff',
        '--no-textconv',
        '--diff-algorithm=histogram',
        '--no-indent-heuristic',
        '--inter-hunk-context=0',
        '--',
        'a',
        'b',
      ],
      undefined,
      {
        ceilingDirectories: dirname(dir),
        extraFlags: [
          '-c',
          'core.autocrlf=false',
          '-c',
          'core.eol=lf',
          '-c',
          'core.safecrlf=false',
        ],
      },
    );
    if (res.error || (res.status !== 0 && res.status !== 1)) {
      throw new Error(
        `git diff --no-index failed (status ${res.status}): ${res.error?.message ?? res.stderr}`,
      );
    }
    return parseUnifiedZeroHunks(res.stdout);
  } finally {
    safeRemoveTempDir(dir);
  }
}

/**
 * Computes exact Git histogram `-U0` hunks directly between two blob OIDs in the ODB
 * (never consults `.gitattributes` or worktree clean filters — R131, R129).
 */
export function computeHistogramHunksFromBlobs(
  cwd: string,
  oldOid: string,
  newOid: string,
  alternateObjectDirectories?: string[],
): { ok: boolean; hunks: DiffHunk[]; reason?: string; diffTooLarge?: boolean } {
  if (!isSafeGitRefInput(oldOid) || !isSafeGitRefInput(newOid)) {
    return { ok: false, hunks: [], reason: 'Invalid blob OID.' };
  }
  const res = gitTryText(
    cwd,
    [
      'diff',
      '--text',
      '-U0',
      '--no-color',
      '--no-ext-diff',
      '--no-textconv',
      '--diff-algorithm=histogram',
      '--no-indent-heuristic',
      '--inter-hunk-context=0',
      '--end-of-options',
      oldOid,
      newOid,
      '--',
    ],
    undefined,
    {
      ...(alternateObjectDirectories ? { alternateObjectDirectories } : {}),
      envOverride: buildIsolatedNoIndexEnv(alternateObjectDirectories),
    },
  );
  if (!res.ok) {
    const code = (res.error as NodeJS.ErrnoException | undefined)?.code;
    const isTooLarge = code === 'ENOBUFS';
    return {
      ok: false,
      hunks: [],
      diffTooLarge: isTooLarge,
      reason: isTooLarge
        ? 'Diff output exceeded buffer limit (git.diff-too-large).'
        : `Blob diff failed (status ${res.status}).`,
    };
  }
  return { ok: true, hunks: parseUnifiedZeroHunks(res.stdout) };
}

function parseBatchedPatchOutput(stdout: string, map: Map<string, DiffHunk[]>, failedKeys: Set<string>): void {
  let currentKey: string | null = null;
  let currentHunks: DiffHunk[] | null = null;
  let inHunkSection = false;
  const indexRe = /^index ([0-9a-f]{40,64})\.\.([0-9a-f]{40,64})(?: \d+)?$/;
  const hunkRe = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

  for (const line of stdout.split('\n')) {
    if (line.startsWith('diff --git ')) {
      currentKey = null;
      currentHunks = null;
      inHunkSection = false;
      continue;
    }
    if (!currentKey) {
      const im = indexRe.exec(line);
      if (im) {
        currentKey = `${im[1]}..${im[2]}`;
        currentHunks = [];
        map.set(currentKey, currentHunks);
      }
      continue;
    }
    // R131: If Git still emitted a binary stub despite --text, mark failed so blob diff fallback runs!
    if (!inHunkSection && (line.startsWith('Binary files ') || line.startsWith('GIT binary patch'))) {
      map.delete(currentKey);
      failedKeys.add(currentKey);
      currentKey = null;
      currentHunks = null;
      continue;
    }
    if (line.startsWith('+++ ')) {
      inHunkSection = true;
      continue;
    }
    if (inHunkSection && line.startsWith('@@ ')) {
      const hm = hunkRe.exec(line);
      if (hm && currentHunks) {
        const oldStart = Number(hm[1]);
        const oldCount = hm[2] === undefined ? 1 : Number(hm[2]);
        const newStart = Number(hm[3]);
        const newCount = hm[4] === undefined ? 1 : Number(hm[4]);
        currentHunks.push({
          oldStart,
          oldCount,
          newStart,
          newCount,
          beforeRange: oldCount > 0 ? [oldStart, oldStart + oldCount - 1] : null,
          afterRange: newCount > 0 ? [newStart, newStart + newCount - 1] : null,
        });
      }
    }
  }
}

/**
 * Computes batched histogram hunks ONLY for verified modified/renamed text files within the unified
 * size limit (`MAX_DIFF_TEXT_BYTES`), passing `--text` + isolated nonexistent `GIT_INDEX_FILE`
 * (preventing `.gitattributes -diff` collapse and Windows CRLF worktree leaks — R131, R364, N134)
 * and chunking by both path count and Windows CLI command length!
 */
function computeBatchedHistogramHunks(
  cwd: string,
  effectiveBase: string,
  headCommit: string,
  modifiedTextRecords: Array<{ oldPath: string; newPath: string; oldOid: string; newOid: string; approxBytes: number }>,
): { map: Map<string, DiffHunk[]>; failedKeys: Set<string> } {
  const map = new Map<string, DiffHunk[]>();
  const failedKeys = new Set<string>();
  if (modifiedTextRecords.length === 0) return { map, failedKeys };

  const chunks: Array<typeof modifiedTextRecords> = [];
  let cur: typeof modifiedTextRecords = [];
  let curBytes = 0;
  let curChars = 0;

  for (const rec of modifiedTextRecords) {
    const recChars = rec.oldPath.length + rec.newPath.length + 4;
    if (
      cur.length > 0 &&
      (cur.length >= MAX_BATCH_DIFF_PATHS ||
        curBytes + rec.approxBytes > MAX_BATCH_DIFF_TEXT_BYTES ||
        curChars + recChars > MAX_BATCH_CMD_CHARS)
    ) {
      chunks.push(cur);
      cur = [];
      curBytes = 0;
      curChars = 0;
    }
    cur.push(rec);
    curBytes += rec.approxBytes;
    curChars += recChars;
  }
  if (cur.length > 0) chunks.push(cur);

  const isolatedEnv = buildIsolatedNoIndexEnv();

  for (const chunk of chunks) {
    const pathSet = new Set<string>();
    for (const r of chunk) {
      pathSet.add(r.oldPath);
      pathSet.add(r.newPath);
    }
    const res = gitTryText(
      cwd,
      [
        'diff-tree',
        '-r',
        '--no-commit-id',
        '-p',
        '--text',
        '--diff-filter=MR',
        '-U0',
        '--full-index',
        '--no-color',
        '--no-ext-diff',
        '--no-textconv',
        '--diff-algorithm=histogram',
        '--no-indent-heuristic',
        '--inter-hunk-context=0',
        '--ignore-submodules=none',
        '-M50%',
        '-l0',
        '--end-of-options',
        effectiveBase,
        headCommit,
        '--',
        ...pathSet,
      ],
      undefined,
      { envOverride: isolatedEnv },
    );
    if (res.ok && res.stdout) {
      parseBatchedPatchOutput(res.stdout, map, failedKeys);
      for (const r of chunk) {
        const key = `${r.oldOid}..${r.newOid}`;
        if (!map.has(key)) failedKeys.add(key);
      }
    } else {
      for (const r of chunk) {
        failedKeys.add(`${r.oldOid}..${r.newOid}`);
      }
    }
  }

  return { map, failedKeys };
}

function classifyAndBuildEntry(
  cwd: string,
  repo: string,
  rec: RawDiffRecord,
  emptyBlob: string,
  beforeBytes: Buffer | null,
  afterBytes: Buffer | null,
  renameAmbiguous: boolean,
  unreadableBlobs: ComputedDiff['unreadableBlobs'],
  options: {
    precomputedHunks?: DiffHunk[];
    alternateObjectDirectories?: string[];
    oversizedAfter?: boolean;
    incompleteReason?: string;
    preferBlobDiff?: boolean;
  } = {},
): DiffFileEntry {
  const oldType = entryTypeOfMode(rec.oldMode);
  const newType = entryTypeOfMode(rec.newMode);
  const fileEvents: DiffFileEntry['fileEvents'] = [];

  // Unmerged index conflict entry (R132)
  if (rec.status === 'U') {
    return {
      repo,
      change: 'edit',
      fileEvents: [],
      incomplete: true,
      incompleteReason: 'Unmerged conflict path in Git index.',
      before:
        oldType === 'absent'
          ? null
          : { path: rec.oldPath, object: rec.oldOid, mode: rec.oldMode as FileSide['mode'], lines: [] },
      after: null,
      hunks: [],
    };
  }

  // Non-UTF-8 path bytes: never merge into UTF-8 path maps (R135)
  if (rec.nonUtf8Path) {
    return {
      repo,
      change: oldType === 'absent' ? 'add' : newType === 'absent' ? 'delete' : 'edit',
      fileEvents: [],
      incomplete: true,
      incompleteReason: 'Non-UTF-8 Git path bytes cannot be represented unambiguously.',
      nonUtf8Path: true,
      before:
        oldType === 'absent'
          ? null
          : { path: rec.oldPath, object: rec.oldOid, mode: rec.oldMode as FileSide['mode'], lines: [] },
      after:
        newType === 'absent'
          ? null
          : { path: rec.newPath, object: rec.newOid, mode: rec.newMode as FileSide['mode'], lines: [] },
      hunks: [],
    };
  }

  // Explicitly incomplete entry (e.g. unreadable worktree file — R144)
  if (options.incompleteReason) {
    return {
      repo,
      change: oldType === 'absent' ? 'add' : newType === 'absent' ? 'delete' : 'edit',
      fileEvents: [],
      incomplete: true,
      incompleteReason: options.incompleteReason,
      before:
        oldType === 'absent'
          ? null
          : { path: rec.oldPath, object: rec.oldOid, mode: rec.oldMode as FileSide['mode'], lines: [] },
      after:
        newType === 'absent'
          ? null
          : { path: rec.newPath, object: rec.newOid, mode: rec.newMode as FileSide['mode'], lines: [] },
      hunks: [],
    };
  }

  const beforeMissingBlob = oldType === 'regular' && !beforeBytes && !/^0+$/.test(rec.oldOid);
  const afterMissingBlob =
    newType === 'regular' && !afterBytes && !options.oversizedAfter && !/^0+$/.test(rec.newOid);
  if (beforeMissingBlob) {
    unreadableBlobs.push({ path: rec.oldPath, side: 'before', oid: rec.oldOid });
  }
  if (afterMissingBlob) {
    unreadableBlobs.push({ path: rec.newPath, side: 'after', oid: rec.newOid });
  }

  const beforeSide: DiffFileSide | null =
    oldType === 'absent'
      ? null
      : {
          path: rec.oldPath,
          object: rec.oldOid,
          mode: rec.oldMode as FileSide['mode'],
          lines: [],
          ...(beforeBytes ? { bytes: beforeBytes } : {}),
          ...(beforeMissingBlob ? { unreadable: true } : {}),
        };

  const afterSide: DiffFileSide | null =
    newType === 'absent'
      ? null
      : {
          path: rec.newPath,
          object: rec.newOid,
          mode: rec.newMode as FileSide['mode'],
          lines: [],
          ...(afterBytes ? { bytes: afterBytes } : {}),
          ...(afterMissingBlob ? { unreadable: true } : {}),
        };

  const isRename = rec.status === 'R' && rec.oldPath !== rec.newPath && !renameAmbiguous;

  // Typechange (e.g., symlink <-> regular file, submodule <-> regular file)
  if (oldType !== 'absent' && newType !== 'absent' && oldType !== newType) {
    if (isRename) fileEvents.push('rename');
    fileEvents.push('typechange');
    let hunks: DiffHunk[] = [];
    if (oldType === 'regular' && beforeBytes) {
      const dec = decodeStrictUtf8Text(beforeBytes);
      if (dec.isText && dec.lines && dec.lines.length > 0 && beforeSide) {
        beforeSide.textLines = dec.lines;
        beforeSide.lines = [[1, dec.lines.length]];
        hunks = [
          {
            oldStart: 1,
            oldCount: dec.lines.length,
            newStart: 0,
            newCount: 0,
            beforeRange: [1, dec.lines.length],
            afterRange: null,
          },
        ];
      }
    } else if (newType === 'regular' && afterBytes) {
      const dec = decodeStrictUtf8Text(afterBytes);
      if (dec.isText && dec.lines && dec.lines.length > 0 && afterSide) {
        afterSide.textLines = dec.lines;
        afterSide.lines = [[1, dec.lines.length]];
        hunks = [
          {
            oldStart: 0,
            oldCount: 0,
            newStart: 1,
            newCount: dec.lines.length,
            beforeRange: null,
            afterRange: [1, dec.lines.length],
          },
        ];
      }
    }
    return {
      repo,
      change: 'typechange',
      fileEvents,
      ...(beforeMissingBlob || afterMissingBlob ? { incomplete: true } : {}),
      before: beforeSide,
      after: afterSide,
      hunks,
    };
  }

  // Symlink: separate path rename from symlink payload change (G10)
  if (oldType === 'symlink' || newType === 'symlink') {
    if (isRename) fileEvents.push('rename');
    const payloadChanged =
      oldType === 'absent' || newType === 'absent' || rec.oldOid !== rec.newOid;
    if (payloadChanged) fileEvents.push('symlink');
    const primary: DiffChangeKind = payloadChanged ? 'symlink' : 'rename';
    return {
      repo,
      change: primary,
      fileEvents,
      ...(renameAmbiguous ? { renameAmbiguous: true } : {}),
      before: beforeSide,
      after: afterSide,
      hunks: [],
    };
  }

  // Submodule: separate path rename from gitlink commit change (G10)
  if (oldType === 'submodule' || newType === 'submodule') {
    if (isRename) fileEvents.push('rename');
    const payloadChanged =
      oldType === 'absent' || newType === 'absent' || rec.oldOid !== rec.newOid;
    if (payloadChanged) fileEvents.push('submodule');
    const primary: DiffChangeKind = payloadChanged ? 'submodule' : 'rename';
    return {
      repo,
      change: primary,
      fileEvents,
      ...(renameAmbiguous ? { renameAmbiguous: true } : {}),
      before: beforeSide,
      after: afterSide,
      hunks: [],
    };
  }

  // Regular file(s)
  if (isRename) fileEvents.push('rename');

  const modeChanged =
    isRegularMode(rec.oldMode) && isRegularMode(rec.newMode) && rec.oldMode !== rec.newMode;
  if (modeChanged) fileEvents.push('mode');

  // D05 / R130 / R145 / N158: Unified 12 MiB threshold for BOTH CI and local!
  // Oversized files degrade to an explainable `'content'` file event (NEVER failing open with 0 hunks!).
  const exceedsSizeThreshold =
    Boolean(options.oversizedAfter) ||
    (beforeBytes !== null && beforeBytes.length > MAX_DIFF_TEXT_BYTES) ||
    (afterBytes !== null && afterBytes.length > MAX_DIFF_TEXT_BYTES);
  if (exceedsSizeThreshold) {
    if (rec.oldOid !== rec.newOid || oldType === 'absent' || newType === 'absent') {
      fileEvents.push('content');
    }
    const primary: DiffChangeKind =
      oldType === 'absent' ? 'add' : newType === 'absent' ? 'delete' : isRename ? 'rename' : 'edit';
    return {
      repo,
      change: primary,
      fileEvents,
      diffTooLarge: true,
      ...(renameAmbiguous ? { renameAmbiguous: true } : {}),
      before: beforeSide,
      after: afterSide,
      hunks: [],
    };
  }

  // Empty added or deleted file
  if (
    (oldType === 'absent' && rec.newOid === emptyBlob) ||
    (newType === 'absent' && rec.oldOid === emptyBlob)
  ) {
    fileEvents.push('empty');
    return {
      repo,
      change: 'empty',
      fileEvents,
      ...(renameAmbiguous ? { renameAmbiguous: true } : {}),
      before: beforeSide,
      after: afterSide,
      hunks: [],
    };
  }

  // If either required regular blob is missing locally (partial/filtered clone), NEVER silently return empty hunks (G01)
  if (beforeMissingBlob || afterMissingBlob) {
    const primary: DiffChangeKind =
      oldType === 'absent'
        ? 'add'
        : newType === 'absent'
          ? 'delete'
          : isRename
            ? 'rename'
            : 'edit';
    return {
      repo,
      change: primary,
      fileEvents,
      incomplete: true,
      ...(renameAmbiguous ? { renameAmbiguous: true } : {}),
      before: beforeSide,
      after: afterSide,
      hunks: [],
    };
  }

  // Classify text vs binary strictly: BOTH present sides must be valid UTF-8 with no NUL
  const beforeDec = beforeBytes ? decodeStrictUtf8Text(beforeBytes) : null;
  const afterDec = afterBytes ? decodeStrictUtf8Text(afterBytes) : null;
  const isText =
    (beforeDec === null || beforeDec.isText) && (afterDec === null || afterDec.isText);

  if (!isText) {
    if (rec.oldOid !== rec.newOid || oldType === 'absent' || newType === 'absent') {
      fileEvents.push('binary');
    }
    const primary: DiffChangeKind = fileEvents.includes('binary')
      ? 'binary'
      : isRename
        ? 'rename'
        : 'mode';
    return { repo, change: primary, fileEvents, before: beforeSide, after: afterSide, hunks: [] };
  }

  if (beforeSide && beforeDec?.lines) beforeSide.textLines = beforeDec.lines;
  if (afterSide && afterDec?.lines) afterSide.textLines = afterDec.lines;

  let hunks: DiffHunk[] = [];
  let incomplete = false;
  let incompleteReason: string | undefined;
  let diffTooLarge = false;

  if (oldType === 'absent' && afterDec?.lines?.length) {
    hunks = [
      {
        oldStart: 0,
        oldCount: 0,
        newStart: 1,
        newCount: afterDec.lines.length,
        beforeRange: null,
        afterRange: [1, afterDec.lines.length],
      },
    ];
  } else if (newType === 'absent' && beforeDec?.lines?.length) {
    hunks = [
      {
        oldStart: 1,
        oldCount: beforeDec.lines.length,
        newStart: 0,
        newCount: 0,
        beforeRange: [1, beforeDec.lines.length],
        afterRange: null,
      },
    ];
  } else if (beforeBytes && afterBytes && rec.oldOid !== rec.newOid) {
    if (options.precomputedHunks !== undefined) {
      hunks = options.precomputedHunks;
    } else if (
      beforeBytes.length <= MAX_DIFF_TEXT_BYTES &&
      afterBytes.length <= MAX_DIFF_TEXT_BYTES
    ) {
      // Pure-TS Histogram diff in memory (0 subprocesses, 0 temp files — G05/G06)
      hunks = computeHistogramHunksPure(beforeBytes, afterBytes);
    } else if (options.preferBlobDiff && !/^0+$/.test(rec.oldOid) && !/^0+$/.test(rec.newOid)) {
      const blobDiff = computeHistogramHunksFromBlobs(
        cwd,
        rec.oldOid,
        rec.newOid,
        options.alternateObjectDirectories,
      );
      if (blobDiff.ok) {
        hunks = blobDiff.hunks;
      } else if (blobDiff.diffTooLarge) {
        // D05 / N158: Degrade ENOBUFS text diff to an explainable `'content'` file event (NEVER fail open!)
        diffTooLarge = true;
        if (!fileEvents.includes('content')) fileEvents.push('content');
      } else {
        incomplete = true;
        incompleteReason = blobDiff.reason ?? 'git.diff-failed';
      }
    } else {
      hunks = computeHistogramHunksFromBytes(cwd, beforeBytes, afterBytes);
    }
  }

  if (beforeSide) {
    beforeSide.lines = hunks
      .map(h => h.beforeRange)
      .filter((r): r is [number, number] => r !== null);
  }
  if (afterSide) {
    afterSide.lines = hunks
      .map(h => h.afterRange)
      .filter((r): r is [number, number] => r !== null);
  }

  let change: DiffChangeKind;
  if (oldType === 'absent') change = 'add';
  else if (newType === 'absent') change = 'delete';
  else if (isRename) change = 'rename';
  else if (modeChanged && hunks.length === 0) change = 'mode';
  else change = 'edit';

  return {
    repo,
    change,
    fileEvents,
    ...(renameAmbiguous ? { renameAmbiguous: true } : {}),
    ...(diffTooLarge ? { diffTooLarge: true } : {}),
    ...(incomplete ? { incomplete: true, ...(incompleteReason ? { incompleteReason } : {}) } : {}),
    before: beforeSide,
    after: afterSide,
    hunks,
  };
}

function buildExactRenameTieMaps(noRenameRecords: RawDiffRecord[]): {
  exactDeletedByTypeOid: Map<string, string[]>;
  exactAddedByTypeOid: Map<string, string[]>;
} {
  const exactDeletedByTypeOid = new Map<string, string[]>();
  const exactAddedByTypeOid = new Map<string, string[]>();
  for (const r of noRenameRecords) {
    if (r.nonUtf8Path) continue;
    const oldKind = entryTypeOfMode(r.oldMode);
    const newKind = entryTypeOfMode(r.newMode);
    if (r.status === 'D' && (oldKind === 'regular' || oldKind === 'symlink')) {
      const k = `${oldKind}\0${r.oldOid}`;
      const list = exactDeletedByTypeOid.get(k) ?? [];
      list.push(r.oldPath);
      exactDeletedByTypeOid.set(k, list);
    } else if (r.status === 'A' && (newKind === 'regular' || newKind === 'symlink')) {
      const k = `${newKind}\0${r.newOid}`;
      const list = exactAddedByTypeOid.get(k) ?? [];
      list.push(r.newPath);
      exactAddedByTypeOid.set(k, list);
    }
  }
  return { exactDeletedByTypeOid, exactAddedByTypeOid };
}

function isAmbiguousExactRename(
  rec: RawDiffRecord,
  emptyBlob: string,
  exactDeletedByTypeOid: Map<string, string[]>,
  exactAddedByTypeOid: Map<string, string[]>,
): boolean {
  if (rec.status !== 'R' || rec.score !== 100) return false;
  const oldKind = entryTypeOfMode(rec.oldMode);
  const newKind = entryTypeOfMode(rec.newMode);
  const isEmptyMove = oldKind === 'regular' && newKind === 'regular' && rec.oldOid === emptyBlob;
  const delCount = exactDeletedByTypeOid.get(`${oldKind}\0${rec.oldOid}`)?.length ?? 0;
  const addCount = exactAddedByTypeOid.get(`${newKind}\0${rec.newOid}`)?.length ?? 0;
  return isEmptyMove || delCount > 1 || addCount > 1;
}

export interface TreeInventoryEntry {
  status: string;
  score?: number;
  oldMode: string;
  newMode: string;
  oldOid: string;
  newOid: string;
  oldPath: string;
  newPath: string;
  nonUtf8Path?: boolean;
  renameAmbiguous?: boolean;
}

export interface TreeInventoryDiff {
  records: TreeInventoryEntry[];
  renamesUnverified: boolean;
  nonUtf8Paths: string[];
  ambiguousRenames: Array<{ beforePath: string; afterPath: string; oid: string }>;
  emptyBlob: string;
  exactDeletedByTypeOid: Map<string, string[]>;
  exactAddedByTypeOid: Map<string, string[]>;
}

function finalizeTreeInventoryDiff(
  emptyBlob: string,
  renamesUnverified: boolean,
  rawRecords: RawDiffRecord[],
  noRenameRecords: RawDiffRecord[],
): TreeInventoryDiff {
  const { exactDeletedByTypeOid, exactAddedByTypeOid } = buildExactRenameTieMaps(noRenameRecords);
  const nonUtf8Paths: string[] = [];
  const ambiguousRenames: Array<{ beforePath: string; afterPath: string; oid: string }> = [];
  const records: TreeInventoryEntry[] = rawRecords.map(rec => {
    if (rec.nonUtf8Path) {
      nonUtf8Paths.push(rec.newPath || rec.oldPath);
      return { ...rec };
    }
    const renameAmbiguous = isAmbiguousExactRename(
      rec,
      emptyBlob,
      exactDeletedByTypeOid,
      exactAddedByTypeOid,
    );
    if (renameAmbiguous) {
      ambiguousRenames.push({ beforePath: rec.oldPath, afterPath: rec.newPath, oid: rec.oldOid });
    }
    return { ...rec, renameAmbiguous };
  });

  return {
    records,
    renamesUnverified,
    nonUtf8Paths,
    ambiguousRenames,
    emptyBlob,
    exactDeletedByTypeOid,
    exactAddedByTypeOid,
  };
}

/**
 * Hunk-free v1 tree inventory diff (`I06`, `R1-M4`) preserving `--ignore-submodules=none`, `-l0`,
 * exact R100 rename ambiguity detection (regular files, empty blobs, symlinks), gitlinks, non-UTF-8
 * paths, empty-tree roots, and partial-clone `--no-renames` fallback.
 */
export function computeTreeInventoryDiff(
  cwd: string,
  fromCommitOrEmpty: string | null,
  toCommit: string,
): TreeInventoryDiff {
  if ((fromCommitOrEmpty !== null && !isSafeGitRefInput(fromCommitOrEmpty)) || !isSafeGitRefInput(toCommit)) {
    throw new Error('Invalid revision supplied to computeTreeInventoryDiff.');
  }
  const format = getObjectFormat(cwd);
  const emptyBlob = emptyBlobOid(format);
  const effectiveFrom = fromCommitOrEmpty ?? emptyTreeOid(format);

  let renamesUnverified = false;
  let rawRes = gitTryBuffer(cwd, [
    'diff-tree',
    '-r',
    '--no-commit-id',
    '--raw',
    '-z',
    '--no-abbrev',
    '--no-ext-diff',
    '--no-textconv',
    '--ignore-submodules=none',
    '-M50%',
    '-l0',
    '--end-of-options',
    effectiveFrom,
    toCommit,
    '--',
  ]);

  if (!rawRes.ok) {
    // Partial clone missing promisor blobs during inexact rename detection: retry --no-renames (R134)
    if (!rawRes.error && /promisor|could not fetch|missing|unable to read/i.test(rawRes.stderr)) {
      renamesUnverified = true;
      rawRes = gitTryBuffer(cwd, [
        'diff-tree',
        '-r',
        '--no-commit-id',
        '--raw',
        '-z',
        '--no-abbrev',
        '--no-ext-diff',
        '--no-textconv',
        '--no-renames',
        '--ignore-submodules=none',
        '--end-of-options',
        effectiveFrom,
        toCommit,
        '--',
      ]);
    }
    if (!rawRes.ok) {
      throw new Error(
        `git diff-tree failed (status ${rawRes.status}): ${rawRes.error?.message ?? rawRes.stderr}`,
      );
    }
  }
  const rawRecords = parseRawZBuffer(rawRes.stdout);

  // Detect exact R100 OID ties across deleted/added candidates (regular files AND symlinks, plus empty blobs per G10)
  const rawNoRenameRes = renamesUnverified
    ? rawRes
    : gitTryBuffer(cwd, [
        'diff-tree',
        '-r',
        '--no-commit-id',
        '-z',
        '--raw',
        '--no-abbrev',
        '--no-ext-diff',
        '--no-textconv',
        '--no-renames',
        '--ignore-submodules=none',
        '--end-of-options',
        effectiveFrom,
        toCommit,
        '--',
      ]);
  return finalizeTreeInventoryDiff(
    emptyBlob,
    renamesUnverified,
    rawRecords,
    rawNoRenameRes.ok ? parseRawZBuffer(rawNoRenameRes.stdout) : [],
  );
}

/**
 * True non-blocking async counterpart of `computeTreeInventoryDiff` backed by async `spawn`
 * with `AbortSignal` support so `computeCommitDiffAsync` never blocks the thread on `diff-tree`.
 */
export async function computeTreeInventoryDiffAsync(
  cwd: string,
  fromCommitOrEmpty: string | null,
  toCommit: string,
  options: { signal?: AbortSignal } = {},
): Promise<TreeInventoryDiff> {
  if ((fromCommitOrEmpty !== null && !isSafeGitRefInput(fromCommitOrEmpty)) || !isSafeGitRefInput(toCommit)) {
    throw new Error('Invalid revision supplied to computeTreeInventoryDiffAsync.');
  }
  const format = getObjectFormat(cwd);
  const emptyBlob = emptyBlobOid(format);
  const effectiveFrom = fromCommitOrEmpty ?? emptyTreeOid(format);
  const extra = options.signal ? { signal: options.signal } : undefined;

  let renamesUnverified = false;
  let rawRes = await gitTryBufferAsync(
    cwd,
    [
      'diff-tree',
      '-r',
      '--no-commit-id',
      '--raw',
      '-z',
      '--no-abbrev',
      '--no-ext-diff',
      '--no-textconv',
      '--ignore-submodules=none',
      '-M50%',
      '-l0',
      '--end-of-options',
      effectiveFrom,
      toCommit,
      '--',
    ],
    undefined,
    extra,
  );

  if (!rawRes.ok) {
    if (!rawRes.error && /promisor|could not fetch|missing|unable to read/i.test(rawRes.stderr)) {
      renamesUnverified = true;
      rawRes = await gitTryBufferAsync(
        cwd,
        [
          'diff-tree',
          '-r',
          '--no-commit-id',
          '--raw',
          '-z',
          '--no-abbrev',
          '--no-ext-diff',
          '--no-textconv',
          '--no-renames',
          '--ignore-submodules=none',
          '--end-of-options',
          effectiveFrom,
          toCommit,
          '--',
        ],
        undefined,
        extra,
      );
    }
    if (!rawRes.ok) {
      throw new Error(
        `git diff-tree failed (status ${rawRes.status}): ${rawRes.error?.message ?? rawRes.stderr}`,
      );
    }
  }
  const rawRecords = parseRawZBuffer(rawRes.stdout);

  const rawNoRenameRes = renamesUnverified
    ? rawRes
    : await gitTryBufferAsync(
        cwd,
        [
          'diff-tree',
          '-r',
          '--no-commit-id',
          '-z',
          '--raw',
          '--no-abbrev',
          '--no-ext-diff',
          '--no-textconv',
          '--no-renames',
          '--ignore-submodules=none',
          '--end-of-options',
          effectiveFrom,
          toCommit,
          '--',
        ],
        undefined,
        extra,
      );
  return finalizeTreeInventoryDiff(
    emptyBlob,
    renamesUnverified,
    rawRecords,
    rawNoRenameRes.ok ? parseRawZBuffer(rawNoRenameRes.stdout) : [],
  );
}

function buildCommitDiffFromInventory(
  cwd: string,
  repo: string,
  baseCommit: string,
  headCommit: string,
  inventory: TreeInventoryDiff,
  blobMap: Map<string, Buffer>,
  options: { mergeBase?: string; policyRef?: string; scopeKind?: ScopeSummary['kind'] },
): ComputedDiff {
  const { records, emptyBlob, renamesUnverified } = inventory;
  const effectiveBase = options.mergeBase ?? baseCommit;
  const ambiguousRenames: ComputedDiff['ambiguousRenames'] = [];
  const unreadableBlobs: ComputedDiff['unreadableBlobs'] = [];
  const nonUtf8Paths: string[] = [];
  const files: DiffFileEntry[] = [];

  // Only invoke Git batched patch diff for oversized text blobs (> MAX_DIFF_TEXT_BYTES);
  // normal-sized buffers use pure-TS Histogram diff in memory with 0 extra spawns (`G05`/`R1-A2`).
  const oversizedTextRecords: Array<{
    oldPath: string;
    newPath: string;
    oldOid: string;
    newOid: string;
    approxBytes: number;
  }> = [];
  for (const rec of records) {
    if (rec.nonUtf8Path) continue;
    if (entryTypeOfMode(rec.oldMode) !== 'regular' || entryTypeOfMode(rec.newMode) !== 'regular') continue;
    if (rec.oldOid === rec.newOid) continue;
    const b = blobMap.get(rec.oldOid);
    const a = blobMap.get(rec.newOid);
    if (!b || !a) continue;
    if (b.length > MAX_DIFF_TEXT_BYTES || a.length > MAX_DIFF_TEXT_BYTES) {
      oversizedTextRecords.push({
        oldPath: rec.oldPath,
        newPath: rec.newPath,
        oldOid: rec.oldOid,
        newOid: rec.newOid,
        approxBytes: b.length + a.length,
      });
    }
  }
  const batchedHunks =
    oversizedTextRecords.length > 0
      ? computeBatchedHistogramHunks(cwd, effectiveBase, headCommit, oversizedTextRecords).map
      : new Map<string, DiffHunk[]>();

  for (const rec of records) {
    if (rec.nonUtf8Path) {
      nonUtf8Paths.push(rec.newPath || rec.oldPath);
      files.push(
        classifyAndBuildEntry(cwd, repo, rec, emptyBlob, null, null, false, unreadableBlobs),
      );
      continue;
    }

    if (rec.renameAmbiguous) {
      ambiguousRenames.push({ beforePath: rec.oldPath, afterPath: rec.newPath, oid: rec.oldOid });
      const beforeBytes = isRegularMode(rec.oldMode) ? (blobMap.get(rec.oldOid) ?? null) : null;
      const afterBytes = isRegularMode(rec.newMode) ? (blobMap.get(rec.newOid) ?? null) : null;
      files.push(
        classifyAndBuildEntry(
          cwd,
          repo,
          { ...rec, status: 'D', newMode: '000000', newOid: '0'.repeat(rec.oldOid.length), newPath: rec.oldPath },
          emptyBlob,
          beforeBytes,
          null,
          true,
          unreadableBlobs,
        ),
      );
      files.push(
        classifyAndBuildEntry(
          cwd,
          repo,
          { ...rec, status: 'A', oldMode: '000000', oldOid: '0'.repeat(rec.newOid.length), oldPath: rec.newPath },
          emptyBlob,
          null,
          afterBytes,
          true,
          unreadableBlobs,
        ),
      );
      continue;
    }

    const beforeBytes =
      entryTypeOfMode(rec.oldMode) === 'regular' ? (blobMap.get(rec.oldOid) ?? null) : null;
    const afterBytes =
      entryTypeOfMode(rec.newMode) === 'regular' ? (blobMap.get(rec.newOid) ?? null) : null;

    const precomputed = batchedHunks.get(`${rec.oldOid}..${rec.newOid}`);
    files.push(
      classifyAndBuildEntry(
        cwd,
        repo,
        rec,
        emptyBlob,
        beforeBytes,
        afterBytes,
        false,
        unreadableBlobs,
        {
          precomputedHunks: precomputed,
          preferBlobDiff: true,
        },
      ),
    );
  }

  return {
    scope: {
      kind: options.scopeKind ?? 'commits',
      base: baseCommit,
      head: headCommit,
      ...(options.mergeBase ? { mergeBase: options.mergeBase } : {}),
      ...(options.policyRef ? { policyRef: options.policyRef } : {}),
    },
    files,
    ambiguousRenames,
    unreadableBlobs,
    ...(nonUtf8Paths.length > 0 ? { nonUtf8Paths } : {}),
    ...(renamesUnverified ? { renamesUnverified: true } : {}),
  };
}

function collectInventoryRegularOids(records: TreeInventoryEntry[]): string[] {
  const oids: string[] = [];
  for (const rec of records) {
    if (rec.nonUtf8Path) continue;
    if (entryTypeOfMode(rec.oldMode) === 'regular') oids.push(rec.oldOid);
    if (entryTypeOfMode(rec.newMode) === 'regular') oids.push(rec.newOid);
  }
  return oids;
}

export function computeCommitDiff(
  cwd: string,
  repo: string,
  baseCommit: string,
  headCommit: string,
  options: {
    mergeBase?: string;
    policyRef?: string;
    scopeKind?: ScopeSummary['kind'];
    preloadedBlobs?: Map<string, Buffer>;
  } = {},
): ComputedDiff {
  const effectiveBase = options.mergeBase ?? baseCommit;
  const inventory = computeTreeInventoryDiff(cwd, effectiveBase, headCommit);
  const oidsToRead = collectInventoryRegularOids(inventory.records);
  let blobMap: Map<string, Buffer>;
  if (options.preloadedBlobs) {
    const missingOids = oidsToRead.filter(o => o && !/^0+$/.test(o) && !options.preloadedBlobs!.has(o));
    blobMap = new Map(options.preloadedBlobs);
    if (missingOids.length > 0) {
      for (const [k, v] of readBlobsBatch(cwd, missingOids)) {
        blobMap.set(k, v);
      }
    }
  } else {
    blobMap = readBlobsBatch(cwd, oidsToRead);
  }
  return buildCommitDiffFromInventory(cwd, repo, baseCommit, headCommit, inventory, blobMap, options);
}

/**
 * Async variant of `computeCommitDiff` backed by `GitBatchSession` (`R1-C1`).
 */
export async function computeCommitDiffAsync(
  cwd: string,
  repo: string,
  baseCommit: string,
  headCommit: string,
  options: {
    mergeBase?: string;
    policyRef?: string;
    scopeKind?: ScopeSummary['kind'];
    preloadedBlobs?: Map<string, Buffer>;
    signal?: AbortSignal;
  } = {},
): Promise<ComputedDiff> {
  const effectiveBase = options.mergeBase ?? baseCommit;
  const inventory = await computeTreeInventoryDiffAsync(cwd, effectiveBase, headCommit, {
    signal: options.signal,
  });
  const oidsToRead = collectInventoryRegularOids(inventory.records);
  const missingOids = options.preloadedBlobs
    ? oidsToRead.filter(o => o && !/^0+$/.test(o) && !options.preloadedBlobs!.has(o))
    : oidsToRead;
  const blobMap = new Map<string, Buffer>(options.preloadedBlobs ?? []);
  if (missingOids.length > 0) {
    const fetched = await readBlobsBatchAsync(cwd, missingOids, { signal: options.signal });
    for (const [k, v] of fetched) {
      blobMap.set(k, v);
    }
  }
  return buildCommitDiffFromInventory(cwd, repo, baseCommit, headCommit, inventory, blobMap, options);
}

export function computeDraftDiff(
  cwd: string,
  repo: string,
  baseCommit: string,
  draftKind: 'staged' | 'worktree',
  options: { allowCleanFilter?: boolean; allowExternalFilters?: boolean } = {},
): ComputedDiff {
  const allowCleanFilter = options.allowCleanFilter !== false;
  const allowExternalFilters = options.allowExternalFilters === true;

  let restrictedFallback = draftKind === 'worktree' && !allowCleanFilter;
  let filtersRequireApproval = false;
  let driverEnvOverride: NodeJS.ProcessEnv | undefined;

  // D03 / N212 / N317 / R136: Never touch worktree attributes/filters without explicit permission when
  // the repo defines external clean/process filters (including via include/includeIf/config.worktree).
  if (draftKind === 'worktree' && !restrictedFallback && !allowExternalFilters) {
    const inspected = inspectRepoExternalDrivers(cwd);
    if (!inspected.ok || inspected.hasExternalCleanFilter) {
      restrictedFallback = true;
      filtersRequireApproval = true;
    } else {
      const neutralized = buildDisableRepoDriversEnv(cwd, buildSafeGitEnv(), { keepExternalFilters: false });
      driverEnvOverride = neutralized.env;
    }
  } else if (draftKind === 'worktree' && !restrictedFallback && allowExternalFilters) {
    const neutralizedHooks = buildDisableRepoDriversEnv(cwd, buildSafeGitEnv(), { keepExternalFilters: true });
    driverEnvOverride = neutralizedHooks.env;
  }

  const effectiveKind: 'staged' | 'worktree' = restrictedFallback ? 'staged' : draftKind;

  const format = getObjectFormat(cwd);
  const emptyBlob = emptyBlobOid(format);
  const baseTree = baseCommit || emptyTreeOid(format);

  const baseFlags =
    effectiveKind === 'staged'
      ? ['diff-index', '--cached', '-z', '--raw', '--no-abbrev', '--ignore-submodules=none']
      : ['diff-index', '-z', '--raw', '--no-abbrev', '--ignore-submodules=none'];

  const diffExtra = driverEnvOverride ? { envOverride: driverEnvOverride } : undefined;
  const rawRes = gitTryBuffer(cwd, [...baseFlags, '-M50%', '-l0', baseTree], undefined, diffExtra);
  if (!rawRes.ok) {
    throw new Error(
      `git diff-index failed (status ${rawRes.status}): ${rawRes.error?.message ?? rawRes.stderr}`,
    );
  }
  const records = parseRawZBuffer(rawRes.stdout);

  // Apply the exact same exact-R100 rename tie-breaking as computeCommitDiff (R137)
  const rawNoRenameRes = gitTryBuffer(cwd, [...baseFlags, '--no-renames', baseTree], undefined, diffExtra);
  const { exactDeletedByTypeOid, exactAddedByTypeOid } = buildExactRenameTieMaps(
    rawNoRenameRes.ok ? parseRawZBuffer(rawNoRenameRes.stdout) : [],
  );

  const files: DiffFileEntry[] = [];
  const ambiguousRenames: ComputedDiff['ambiguousRenames'] = [];
  const unreadableBlobs: ComputedDiff['unreadableBlobs'] = [];
  const nonUtf8Paths: string[] = [];

  const beforeOids = records
    .filter(r => !r.nonUtf8Path && r.status !== 'U' && entryTypeOfMode(r.oldMode) === 'regular')
    .map(r => r.oldOid);
  const stagedAfterOids =
    effectiveKind === 'staged'
      ? records
          .filter(r => !r.nonUtf8Path && r.status !== 'U' && entryTypeOfMode(r.newMode) === 'regular')
          .map(r => r.newOid)
      : [];
  const blobMap = readBlobsBatch(cwd, [...beforeOids, ...stagedAfterOids]);

  // For worktree mode, use ONE shared temp object directory and batch-hash all worktree + untracked files (R139, R144, R145, R171, R-WIN-EPERM)
  let tempObjDir: string | undefined;
  try {
    let worktreeHashes = new Map<string, ReturnType<typeof hashWorkingFilesBatchClean> extends Map<string, infer V> ? V : never>();
    let untrackedList: string[] = [];

    if (effectiveKind === 'worktree') {
      const trackedRegularPaths = records
        .filter(r => !r.nonUtf8Path && r.status !== 'U' && entryTypeOfMode(r.newMode) === 'regular')
        .map(r => r.newPath);
      const basePaths = new Set(listTreePaths(cwd, baseTree).map(e => e.path));
      const trackedAfterSet = new Set(records.map(r => r.newPath));
      untrackedList = listUntrackedFiles(cwd).filter(
        u => u && !u.endsWith('/') && !basePaths.has(u) && !trackedAfterSet.has(u),
      );
      const allToHash = [...new Set([...trackedRegularPaths, ...untrackedList])];
      if (allToHash.length > 0) {
        tempObjDir = mkdtempSync(join(tmpdir(), 'newview-obj-'));
        worktreeHashes = hashWorkingFilesBatchClean(cwd, allToHash, tempObjDir, {
          allowExternalFilters,
        });
      }
    }

    const altDirs = tempObjDir ? [tempObjDir] : undefined;

    for (const rec of records) {
      if (rec.nonUtf8Path) {
        nonUtf8Paths.push(rec.newPath || rec.oldPath);
        files.push(classifyAndBuildEntry(cwd, repo, rec, emptyBlob, null, null, false, unreadableBlobs));
        continue;
      }
      if (rec.status === 'U') {
        files.push(classifyAndBuildEntry(cwd, repo, rec, emptyBlob, null, null, false, unreadableBlobs));
        continue;
      }

      const renameAmbiguous = isAmbiguousExactRename(
        rec,
        emptyBlob,
        exactDeletedByTypeOid,
        exactAddedByTypeOid,
      );

      const beforeBytes =
        entryTypeOfMode(rec.oldMode) === 'regular' ? (blobMap.get(rec.oldOid) ?? null) : null;
      let afterBytes: Buffer | null = null;
      let actualAfterOid = rec.newOid;
      let actualNewMode = rec.newMode;
      let oversizedAfter = false;
      let incompleteReason: string | undefined;

      if (entryTypeOfMode(rec.newMode) === 'regular') {
        if (effectiveKind === 'staged') {
          afterBytes = blobMap.get(rec.newOid) ?? null;
        } else {
          const hashed = worktreeHashes.get(rec.newPath);
          if (!hashed || hashed.error) {
            incompleteReason = `Unable to read worktree file (${hashed?.error ?? 'unavailable'}).`;
          } else {
            actualAfterOid = hashed.oid;
            afterBytes = hashed.bytes ?? null;
            oversizedAfter = Boolean(hashed.oversized);
            // Preserve Git's tracked mode (honoring core.filemode=false on Windows per G18); only override if type changed to symlink.
            actualNewMode =
              hashed.mode === '120000'
                ? '120000'
                : rec.newMode === '100664'
                  ? '100644'
                  : rec.newMode;
          }
        }
      }

      // Discard stale stat-cache worktree entries whose re-hashed OID and mode match base identically (R138)
      if (
        effectiveKind === 'worktree' &&
        !incompleteReason &&
        rec.status === 'M' &&
        rec.oldPath === rec.newPath &&
        actualAfterOid === rec.oldOid &&
        actualNewMode === rec.oldMode
      ) {
        continue;
      }

      if (renameAmbiguous) {
        ambiguousRenames.push({ beforePath: rec.oldPath, afterPath: rec.newPath, oid: rec.oldOid });
        files.push(
          classifyAndBuildEntry(
            cwd,
            repo,
            { ...rec, status: 'D', newMode: '000000', newOid: '0'.repeat(rec.oldOid.length), newPath: rec.oldPath },
            emptyBlob,
            beforeBytes,
            null,
            true,
            unreadableBlobs,
          ),
        );
        files.push(
          classifyAndBuildEntry(
            cwd,
            repo,
            {
              ...rec,
              status: 'A',
              oldMode: '000000',
              oldOid: '0'.repeat(actualAfterOid.length),
              oldPath: rec.newPath,
              newMode: actualNewMode,
              newOid: actualAfterOid,
            },
            emptyBlob,
            null,
            afterBytes,
            true,
            unreadableBlobs,
            { oversizedAfter, incompleteReason },
          ),
        );
        continue;
      }

      files.push(
        classifyAndBuildEntry(
          cwd,
          repo,
          { ...rec, newMode: actualNewMode, newOid: actualAfterOid },
          emptyBlob,
          beforeBytes,
          afterBytes,
          false,
          unreadableBlobs,
          {
            alternateObjectDirectories: altDirs,
            oversizedAfter,
            incompleteReason,
            preferBlobDiff: true,
          },
        ),
      );
    }

    if (effectiveKind === 'worktree') {
      for (const untracked of untrackedList) {
        const hashed = worktreeHashes.get(untracked);
        if (!hashed) continue; // Skipped nested git repo / directory (R144)
        const zeroOid = '0'.repeat(hashed.oid.length);
        files.push(
          classifyAndBuildEntry(
            cwd,
            repo,
            {
              oldMode: '000000',
              newMode: hashed.mode,
              oldOid: zeroOid,
              newOid: hashed.oid,
              status: 'A',
              oldPath: untracked,
              newPath: untracked,
            },
            emptyBlob,
            null,
            hashed.mode === '120000' ? null : (hashed.bytes ?? null),
            false,
            unreadableBlobs,
            {
              oversizedAfter: Boolean(hashed.oversized),
              ...(hashed.error ? { incompleteReason: `Unable to read untracked file (${hashed.error}).` } : {}),
            },
          ),
        );
      }
    }
  } finally {
    if (tempObjDir) safeRemoveTempDir(tempObjDir);
  }

  return {
    scope: {
      kind: effectiveKind,
      base: baseCommit,
    },
    files,
    ambiguousRenames,
    unreadableBlobs,
    ...(nonUtf8Paths.length > 0 ? { nonUtf8Paths } : {}),
    ...(restrictedFallback ? { unstagedUnavailable: true } : {}),
    ...(filtersRequireApproval ? { filtersRequireApproval: true } : {}),
  };
}
