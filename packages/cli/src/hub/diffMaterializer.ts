import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import {
  checkObjectsBatch,
  computeHistogramHunksPure,
  isBareGitRepo,
  readBlobBytes,
  readStagedBlob,
  type DiffFileEntry,
} from '@newview/git';
import { resolveConfinedPath } from '@newview/engine';
import {
  decodeTextForModal,
  MAX_DIFF_MODAL_ENTRIES,
  MAX_MODAL_BLOB_BYTES,
  sha256Hex,
  type FullFileDiffRecord,
} from './controllerTypes.js';

export function storeDiffModalRecordInCache(
  cache: Map<string, FullFileDiffRecord>,
  record: FullFileDiffRecord,
): { key: string; title: string } {
  const key = createHash('sha256')
    .update(
      JSON.stringify([
        record.repo,
        record.path,
        record.beforeBlob ?? '',
        record.afterBlob ?? '',
        record.beforeText ? sha256Hex(record.beforeText) : '',
        record.afterText ? sha256Hex(record.afterText) : '',
        record.notice ?? '',
        record.focusLine ?? 0,
        record.focusSide ?? '',
      ]),
    )
    .digest('hex')
    .slice(0, 24);

  cache.delete(key);
  cache.set(key, record);
  while (cache.size > MAX_DIFF_MODAL_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (!oldest) break;
    cache.delete(oldest);
  }
  return { key, title: record.title };
}

/**
 * Shared draft-safe snapshot materializer for all Hub diff modal intents (`openDiff`,
 * `openRegeneratedDiff`, `openUnexplained`, `openChangedFileDiff`, `openSignalOccurrence`,
 * `openClassificationDiff`). Handles all 9 whole-file events (`non-utf8` safe synthetic notice),
 * bare repos, Restricted Mode, realpath confinement, and secret scanning on `.newview.yaml`
 * without retaining unbounded duplicate text in an unused `SnapshotRegistry`.
 */
export function materializeDiffModalForEntry(
  cache: Map<string, FullFileDiffRecord>,
  params: {
    repoAlias: string;
    cwd: string;
    entry: DiffFileEntry;
    isDraft: boolean;
    isTrusted: boolean;
    focusLine?: number;
    focusSide?: 'before' | 'after';
    event?: string;
    titlePrefix?: string;
  },
): { key: string; title: string } {
  const { repoAlias, cwd, entry, isDraft, isTrusted, focusLine, focusSide, event, titlePrefix } = params;
  const displayPath = entry.after?.path ?? entry.before?.path ?? '<unknown>';
  const isBare = isBareGitRepo(cwd);
  const isNonUtf8 = Boolean(entry.nonUtf8Path) || event === 'non-utf8';
  const isBinary = entry.change === 'binary' || entry.fileEvents.includes('binary') || event === 'binary';
  const isSubmodule =
    entry.change === 'submodule' ||
    entry.fileEvents.includes('submodule') ||
    entry.before?.mode === '160000' ||
    entry.after?.mode === '160000' ||
    event === 'submodule';
  const title = titlePrefix ? `${titlePrefix}: ${displayPath}` : displayPath;

  if (isNonUtf8) {
    const notice =
      'Non-UTF-8 file path cannot be rendered as a normal Git snapshot diff or anchored in v1 guides. Rename the path to valid UTF-8 to explain it.';
    return storeDiffModalRecordInCache(cache, {
      title,
      repo: repoAlias,
      path: 'non-utf8-path-notice.txt',
      beforeText: `${notice}\nPath label: ${displayPath}\n`,
      afterText: `${notice}\nPath label: ${displayPath}\n`,
      change: 'non-utf8',
      notice,
    });
  }

  const localFilePath = !isBare && entry.after ? entry.after.path : undefined;

  if (isBinary) {
    return storeDiffModalRecordInCache(cache, {
      title,
      repo: repoAlias,
      path: displayPath,
      beforePath: entry.before?.path,
      afterPath: entry.after?.path,
      beforeBlob: entry.before?.object,
      afterBlob: entry.after?.object,
      beforeMode: entry.before?.mode,
      afterMode: entry.after?.mode,
      beforeText: null,
      afterText: null,
      change: 'binary',
      notice: 'Binary file changed. Inspect locally in your IDE or external diff tool.',
      localFilePath,
    });
  }

  if (isSubmodule) {
    const bObj = entry.before?.object ?? '(none)';
    const aObj = entry.after?.object ?? '(none)';
    return storeDiffModalRecordInCache(cache, {
      title,
      repo: repoAlias,
      path: displayPath,
      beforePath: entry.before?.path,
      afterPath: entry.after?.path,
      beforeBlob: entry.before?.object,
      afterBlob: entry.after?.object,
      beforeMode: entry.before?.mode,
      afterMode: entry.after?.mode,
      beforeText: `Subproject commit ${bObj}\n`,
      afterText: `Subproject commit ${aObj}\n`,
      change: 'submodule',
      notice: `Submodule pointer changed: ${bObj.slice(0, 12)} → ${aObj.slice(0, 12)}.`,
      localFilePath,
    });
  }

  const oidsToCheck: string[] = [];
  if (entry.before?.object) oidsToCheck.push(entry.before.object);
  if (entry.after?.object && !isDraft) oidsToCheck.push(entry.after.object);
  const metaMap = oidsToCheck.length > 0 ? checkObjectsBatch(cwd, oidsToCheck) : new Map();

  let beforeBytes: Buffer | null = null;
  let afterBytes: Buffer | null = null;
  const notices: string[] = [];

  if (entry.before?.object) {
    const meta = metaMap.get(entry.before.object);
    if (meta && meta.size > MAX_MODAL_BLOB_BYTES) {
      notices.push(`Before blob exceeds ${Math.round(MAX_MODAL_BLOB_BYTES / 1024)} KiB browser preview cap.`);
    } else {
      beforeBytes = readBlobBytes(cwd, entry.before.object);
    }
  }

  if (entry.after) {
    if (!isDraft) {
      const meta = metaMap.get(entry.after.object);
      if (meta && meta.size > MAX_MODAL_BLOB_BYTES) {
        notices.push(`After blob exceeds ${Math.round(MAX_MODAL_BLOB_BYTES / 1024)} KiB browser preview cap.`);
      } else {
        afterBytes = readBlobBytes(cwd, entry.after.object);
      }
    } else if (!isBare) {
      if (!isTrusted) {
        const staged = readStagedBlob(cwd, entry.after.path);
        if (staged && staged.bytes.byteLength <= MAX_MODAL_BLOB_BYTES) {
          afterBytes = staged.bytes;
        } else {
          afterBytes = readBlobBytes(cwd, entry.after.object);
        }
      } else {
        const confined = resolveConfinedPath(cwd, entry.after.path);
        if (confined && existsSync(confined)) {
          const st = lstatSync(confined);
          if (!st.isSymbolicLink() && st.isFile() && st.size <= MAX_MODAL_BLOB_BYTES) {
            afterBytes = readFileSync(confined);
          } else if (st.size > MAX_MODAL_BLOB_BYTES) {
            notices.push(`Working file exceeds ${Math.round(MAX_MODAL_BLOB_BYTES / 1024)} KiB browser preview cap.`);
          }
        }
      }
    }
  }

  const decodedBefore = decodeTextForModal(beforeBytes, entry.before?.path ?? displayPath);
  const decodedAfter = decodeTextForModal(afterBytes, entry.after?.path ?? displayPath);
  if (decodedBefore.notice) notices.push(decodedBefore.notice);
  if (decodedAfter.notice) notices.push(decodedAfter.notice);

  const effectiveHunks =
    entry.hunks.length > 0
      ? entry.hunks
      : beforeBytes && afterBytes && decodedBefore.text !== null && decodedAfter.text !== null
        ? computeHistogramHunksPure(beforeBytes, afterBytes)
        : [];

  return storeDiffModalRecordInCache(cache, {
    title,
    repo: repoAlias,
    path: displayPath,
    beforePath: entry.before?.path,
    afterPath: entry.after?.path,
    beforeBlob: entry.before?.object,
    afterBlob: entry.after?.object,
    beforeMode: entry.before?.mode,
    afterMode: entry.after?.mode,
    beforeText: decodedBefore.text,
    afterText: decodedAfter.text,
    change: event ?? entry.change,
    ...(notices.length > 0 ? { notice: notices.join(' ') } : {}),
    localFilePath,
    focusLine,
    ...(focusSide ? { focusSide } : {}),
    ...(effectiveHunks.length > 0
      ? {
          hunks: effectiveHunks.map(h => ({
            oldStart: h.oldStart,
            oldCount: h.oldCount,
            newStart: h.newStart,
            newCount: h.newCount,
          })),
        }
      : {}),
  });
}
