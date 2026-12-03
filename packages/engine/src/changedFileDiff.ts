import { lstatSync, realpathSync } from 'node:fs';
import { scanGuideSecrets } from '@newview/core';
import {
  checkObjectsBatch,
  decodeStrictUtf8Text,
  hashWorkingFileClean,
  isBareGitRepo,
  readBlobsBatchAsync,
  readStagedBlob,
  type DiffFileEntry,
} from '@newview/git';
import { isPathInsideRoot, resolveConfinedPath } from './pathConfinement.js';
import type { CodeBlockViewModel } from './protocol.js';

const MAX_INLINE_CHANGED_FILE_BYTES = 512 * 1024;
const MAX_INLINE_CHANGED_FILE_LINES = 2000;

export interface LoadChangedFileDiffOptions {
  cwd: string;
  repo: string;
  path: string;
  isDraft: boolean;
  isTrusted: boolean;
  allowExternalFilters?: boolean;
  diffFiles: DiffFileEntry[];
  isCancelled?: () => boolean;
}

/**
 * Interactive Worker-side lazy loader for `ChangedFilesView` inline `DiffCard` previews.
 * Security & performance invariants:
 * - Target path MUST match a host-verified entry in `diffFiles` (rejects arbitrary file reads).
 * - Pre-checks Git blob sizes via `checkObjectsBatch` BEFORE reading (`> 512 KiB`, `diffTooLarge`,
 *   binary, submodule `160000`, or `non-utf8` degrade cleanly to metadata-only `kind: 'file'`).
 * - Honors bare repos, Restricted Mode (`!isTrusted`), `D03` (`allowExternalFilters`), and
 *   symlink/realpath confinement on draft worktree reads (Windows + symlinked workspace root safe).
 * - Finding #09: scans BOTH `before` and `after` sides of `.newview.yaml` guides via `scanGuideSecrets`.
 * - Caps inline lines at `2,000` (`isPartialBefore` / `isPartialAfter`) and omits `localFilePath` on
 *   bare repos, deleted files, and `non-utf8` paths.
 */
export async function loadChangedFileDiffAsync(
  options: LoadChangedFileDiffOptions,
): Promise<CodeBlockViewModel> {
  if (options.isCancelled?.()) {
    throw new Error('CANCELLED');
  }
  const entry = options.diffFiles.find(
    f => (f.after?.path ?? f.before?.path) === options.path || f.after?.path === options.path || f.before?.path === options.path,
  );
  if (!entry) {
    throw new Error(`Changed file "${options.path}" is not present in the verified diff for "${options.repo}".`);
  }

  const displayPath = entry.after?.path ?? entry.before?.path ?? options.path;
  const isBare = isBareGitRepo(options.cwd);
  const isNonUtf8 = Boolean(entry.nonUtf8Path);
  const isBinary = entry.change === 'binary' || entry.fileEvents.includes('binary');
  const isSubmodule =
    entry.change === 'submodule' ||
    entry.fileEvents.includes('submodule') ||
    entry.before?.mode === '160000' ||
    entry.after?.mode === '160000';
  const localFilePath = !isBare && Boolean(entry.after) && !isNonUtf8 ? entry.after!.path : undefined;

  const makeMetadataOnly = (reason?: string): CodeBlockViewModel => ({
    id: `changed:${options.repo}:${displayPath}`,
    repo: options.repo,
    kind: 'file',
    role: 'change',
    change: entry.change,
    path: displayPath,
    beforePath: entry.before?.path,
    afterPath: entry.after?.path,
    beforeMode: entry.before?.mode,
    afterMode: entry.after?.mode,
    beforeObject: entry.before?.object,
    afterObject: entry.after?.object,
    beforeBlob: entry.before?.object,
    afterBlob: entry.after?.object,
    symbolLabel: `${entry.change} file`,
    status: 'verified',
    ...(reason ? { statusReason: reason } : {}),
    beforeRange: null,
    afterRange: null,
    beforeLines: [],
    afterLines: [],
    beforeFullLineCount: 0,
    afterFullLineCount: 0,
    beforeStartLine: 1,
    afterStartLine: 1,
    hasSnapshotDiff: !isNonUtf8 && !isSubmodule,
    ...(localFilePath ? { localFilePath } : {}),
  });

  if (isNonUtf8) {
    return makeMetadataOnly('Non-UTF-8 file path cannot be rendered inline.');
  }
  if (isBinary) {
    return makeMetadataOnly('Binary file; open full diff or inspect locally.');
  }
  if (isSubmodule) {
    return makeMetadataOnly(
      `Submodule commit changed: ${(entry.before?.object ?? 'none').slice(0, 7)} → ${(entry.after?.object ?? 'none').slice(0, 7)}.`,
    );
  }
  if (entry.diffTooLarge) {
    return makeMetadataOnly('File diff exceeded the inline preview size limit; open full diff to inspect.');
  }

  // Pre-check Git object sizes BEFORE reading blobs into memory
  const oidsToCheck: string[] = [];
  if (entry.before?.object) oidsToCheck.push(entry.before.object);
  if (entry.after?.object && !options.isDraft) oidsToCheck.push(entry.after.object);
  const metaMap = oidsToCheck.length > 0 ? checkObjectsBatch(options.cwd, oidsToCheck) : new Map();

  for (const oid of oidsToCheck) {
    const meta = metaMap.get(oid);
    if (meta && meta.size > MAX_INLINE_CHANGED_FILE_BYTES) {
      return makeMetadataOnly(
        `File exceeds ${Math.round(MAX_INLINE_CHANGED_FILE_BYTES / 1024)} KiB inline preview limit (${Math.round(meta.size / 1024)} KiB); open full diff to inspect.`,
      );
    }
  }

  let beforeBytes: Buffer | null = null;
  let afterBytes: Buffer | null = null;

  const batchOids: string[] = [];
  if (entry.before?.object) batchOids.push(entry.before.object);
  if (entry.after?.object && !options.isDraft) batchOids.push(entry.after.object);
  const blobMap = batchOids.length > 0 ? await readBlobsBatchAsync(options.cwd, batchOids) : new Map<string, Buffer | null>();

  if (options.isCancelled?.()) {
    throw new Error('CANCELLED');
  }

  if (entry.before?.object) {
    beforeBytes = blobMap.get(entry.before.object) ?? null;
  }

  if (entry.after) {
    if (!options.isDraft) {
      afterBytes = blobMap.get(entry.after.object) ?? null;
    } else if (!isBare) {
      // Draft after-side: respect Restricted Mode (`!isTrusted`), `D03` (`allowExternalFilters`), and realpath confinement!
      if (!options.isTrusted) {
        const staged = readStagedBlob(options.cwd, entry.after.path);
        if (staged && staged.bytes.byteLength <= MAX_INLINE_CHANGED_FILE_BYTES) {
          afterBytes = staged.bytes;
        } else if (staged) {
          return makeMetadataOnly('Staged file exceeds 512 KiB inline preview limit.');
        }
      } else {
        const confined = resolveConfinedPath(options.cwd, entry.after.path);
        if (!confined) {
          return makeMetadataOnly('Working-tree path escapes repository root or traverses a symbolic link.');
        }
        try {
          const lst = lstatSync(confined);
          if (lst.isSymbolicLink()) {
            return makeMetadataOnly('Symbolic link target is not previewed inline.');
          }
          if (!lst.isFile()) {
            return makeMetadataOnly('Non-regular working-tree entry is not previewed inline.');
          }
          if (lst.size > MAX_INLINE_CHANGED_FILE_BYTES) {
            return makeMetadataOnly(
              `Working-tree file exceeds ${Math.round(MAX_INLINE_CHANGED_FILE_BYTES / 1024)} KiB inline preview limit.`,
            );
          }
          const realRoot = realpathSync(options.cwd);
          const realAbs = realpathSync(confined);
          if (!isPathInsideRoot(realRoot, realAbs)) {
            return makeMetadataOnly('Working-tree path resolves outside the repository.');
          }
          const cleaned = hashWorkingFileClean(options.cwd, entry.after.path, undefined, {
            allowExternalFilters: options.allowExternalFilters === true,
          });
          afterBytes = cleaned.bytes;
        } catch {
          const staged = readStagedBlob(options.cwd, entry.after.path);
          if (staged && staged.bytes.byteLength <= MAX_INLINE_CHANGED_FILE_BYTES) {
            afterBytes = staged.bytes;
          }
        }
      }
    }
  }

  const beforeDec = beforeBytes ? decodeStrictUtf8Text(beforeBytes) : null;
  const afterDec = afterBytes ? decodeStrictUtf8Text(afterBytes) : null;
  if ((beforeBytes && !beforeDec?.isText) || (afterBytes && !afterDec?.isText)) {
    return makeMetadataOnly('Binary or non-UTF-8 content; open full diff to inspect.');
  }

  const beforeAllLines = beforeDec?.lines ?? [];
  const afterAllLines = afterDec?.lines ?? [];

  // Finding #09: Scan BOTH sides of `.newview.yaml` guide files before returning inline lines!
  const isGuideFile =
    displayPath.endsWith('.newview.yaml') ||
    Boolean(entry.before?.path.endsWith('.newview.yaml')) ||
    Boolean(entry.after?.path.endsWith('.newview.yaml'));
  if (isGuideFile) {
    const beforeSecrets = beforeAllLines.length > 0
      ? scanGuideSecrets(beforeAllLines.join('\n'), { file: entry.before?.path ?? displayPath, kind: 'guide' })
      : [];
    const afterSecrets = afterAllLines.length > 0
      ? scanGuideSecrets(afterAllLines.join('\n'), { file: entry.after?.path ?? displayPath, kind: 'guide' })
      : [];
    if (beforeSecrets.length > 0 || afterSecrets.length > 0) {
      return {
        ...makeMetadataOnly('Potential credential detected in walkthrough YAML; inline preview redacted.'),
        status: 'unavailable',
      };
    }
  }

  const isPartialBefore = beforeAllLines.length > MAX_INLINE_CHANGED_FILE_LINES;
  const isPartialAfter = afterAllLines.length > MAX_INLINE_CHANGED_FILE_LINES;
  const beforeLines = isPartialBefore ? beforeAllLines.slice(0, MAX_INLINE_CHANGED_FILE_LINES) : beforeAllLines;
  const afterLines = isPartialAfter ? afterAllLines.slice(0, MAX_INLINE_CHANGED_FILE_LINES) : afterAllLines;

  return {
    id: `changed:${options.repo}:${displayPath}`,
    repo: options.repo,
    kind: 'text',
    role: 'change',
    change: entry.change,
    path: displayPath,
    beforePath: entry.before?.path,
    afterPath: entry.after?.path,
    beforeMode: entry.before?.mode,
    afterMode: entry.after?.mode,
    beforeObject: entry.before?.object,
    afterObject: entry.after?.object,
    beforeBlob: entry.before?.object,
    afterBlob: entry.after?.object,
    symbolLabel: 'Full file',
    status: 'verified',
    beforeRange: beforeLines.length > 0 ? [1, beforeLines.length] : null,
    afterRange: afterLines.length > 0 ? [1, afterLines.length] : null,
    beforeLines,
    afterLines,
    beforeFullLineCount: beforeAllLines.length,
    afterFullLineCount: afterAllLines.length,
    beforeStartLine: 1,
    afterStartLine: 1,
    ...(isPartialBefore ? { isPartialBefore: true } : {}),
    ...(isPartialAfter ? { isPartialAfter: true } : {}),
    hasSnapshotDiff: true,
    ...(localFilePath ? { localFilePath } : {}),
  };
}
