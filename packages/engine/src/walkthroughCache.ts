import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  resolveNewviewCachePaths,
  SECRET_SCAN_VERSION,
  VALIDATOR_VERSION,
} from '@newview/core';

export const WALKTHROUGH_CACHE_VERSION = 'v2-2026-05-01';
export const WALKTHROUGH_CACHE_SENTINEL = '.newview-walkthrough-cache-v1';
const DEFAULT_MAX_ENTRIES_PER_PARTITION = 50;
const DEFAULT_MAX_BYTES_PER_PARTITION = 100 * 1024 * 1024;
const TMP_PREFIX = '.tmp-';
const HEX64_JSON_RE = /^[0-9a-f]{64}\.json$/;
const HEX32_DIR_RE = /^[0-9a-f]{32}$/;

export interface WalkthroughParticipantCacheKeyInput {
  objectFormat: 'sha1' | 'sha256';
  guidePath: string;
  guideContentOid: string;
  codeBaseCommit: string;
  codeHeadCommit: string;
  effectiveBaseCommit: string;
  baseBranch: string;
  targetBranchTip: string;
  isHistoricalReadOnly: boolean;
  isIntegratedHistorical: boolean;
  policyConfigBlobOid: string;
  policyLockBlobOid: string;
  teamTemplateBlobOid: string;
  catalogBlobOid: string;
  setupBlobOids: string[];
}

export interface WalkthroughCacheEnvelope<T = unknown> {
  cacheVersion: string;
  secretScanVersion: string;
  validatorVersion: string;
  participantKey: string;
  payloadSha256: string;
  writtenAt: string;
  payload: T;
}

export function computeWalkthroughParticipantKey(
  input: WalkthroughParticipantCacheKeyInput,
): string {
  const sortedSetups = [...input.setupBlobOids].sort();
  return createHash('sha256')
    .update(
      JSON.stringify([
        WALKTHROUGH_CACHE_VERSION,
        SECRET_SCAN_VERSION,
        VALIDATOR_VERSION,
        input.objectFormat,
        input.guidePath,
        input.guideContentOid,
        input.codeBaseCommit,
        input.codeHeadCommit,
        input.effectiveBaseCommit,
        input.baseBranch,
        input.targetBranchTip,
        input.isHistoricalReadOnly,
        input.isIntegratedHistorical,
        input.policyConfigBlobOid,
        input.policyLockBlobOid,
        input.teamTemplateBlobOid,
        input.catalogBlobOid,
        sortedSetups,
      ]),
    )
    .digest('hex');
}

function sha256Json(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex');
}

function ensureSentinel(walkthroughRoot: string): void {
  mkdirSync(walkthroughRoot, { recursive: true });
  const sentinelPath = join(walkthroughRoot, WALKTHROUGH_CACHE_SENTINEL);
  if (!existsSync(sentinelPath)) {
    try {
      writeFileSync(sentinelPath, `${WALKTHROUGH_CACHE_VERSION}\n`, { flag: 'wx' });
    } catch {
      // Concurrent creator won; ignore
    }
  }
}

export function resolveWalkthroughPartitionDir(options: {
  projectId: string;
  storageAlias: string;
  commonGitDir: string;
  walkthroughCacheRoot?: string;
}): { walkthroughRoot: string; partitionDir: string; partitionKey: string } {
  const resolved = resolveNewviewCachePaths({
    projectId: options.projectId,
    storageAlias: options.storageAlias,
    commonGitDir: options.commonGitDir,
    walkthroughCacheRoot: options.walkthroughCacheRoot,
  });
  return {
    walkthroughRoot: resolved.walkthroughRoot,
    partitionDir: resolved.walkthroughPartitionDir!,
    partitionKey: resolved.partitionKey!,
  };
}

/**
 * Reads and verifies an immutable participant cache entry from `walkthrough/v1`.
 * Validates cache/security/validator versions and payload SHA-256, and touches `mtime`
 * best-effort so LRU eviction reflects true access recency rather than FIFO write order (`R2-A1`).
 */
export function readWalkthroughCacheEntry<T>(options: {
  projectId: string;
  storageAlias: string;
  commonGitDir: string;
  participantKey: string;
  walkthroughCacheRoot?: string;
}): T | null {
  if (!/^[0-9a-f]{64}$/.test(options.participantKey)) return null;
  const { partitionDir } = resolveWalkthroughPartitionDir(options);
  const entryPath = join(partitionDir, `${options.participantKey}.json`);
  if (!existsSync(entryPath)) return null;

  try {
    const raw = readFileSync(entryPath, 'utf8');
    const trimmed = raw.trim();
    const unlinkCorrupt = () => {
      try {
        rmSync(entryPath, { force: true });
      } catch {
        // Ignore
      }
    };
    const touchLru = () => {
      try {
        const now = new Date();
        utimesSync(entryPath, now, now);
      } catch {
        // Ignore
      }
    };

    // Fast path: verify header metadata & raw payload SHA-256 BEFORE JSON.parse on multi-MB payloads
    // (100% compatible with the exact existing JSON envelope and tamper detection).
    const payloadMarker = ',"payload":';
    const markerIdx = trimmed.indexOf(payloadMarker);
    if (markerIdx > 0 && markerIdx < 512 && trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const header = JSON.parse(trimmed.slice(0, markerIdx) + '}') as Partial<WalkthroughCacheEnvelope<unknown>>;
        if (
          header &&
          typeof header === 'object' &&
          header.cacheVersion === WALKTHROUGH_CACHE_VERSION &&
          header.secretScanVersion === SECRET_SCAN_VERSION &&
          header.validatorVersion === VALIDATOR_VERSION &&
          header.participantKey === options.participantKey &&
          typeof header.payloadSha256 === 'string'
        ) {
          const payloadRaw = trimmed.slice(markerIdx + payloadMarker.length, -1);
          const rawDigest = createHash('sha256').update(payloadRaw, 'utf8').digest('hex');
          if (rawDigest === header.payloadSha256) {
            const payload = JSON.parse(payloadRaw) as T;
            touchLru();
            return payload;
          }
          // Fall through to canonical check in case file was pretty-printed or re-serialized; if still mismatched, unlink!
        }
      } catch {
        // Fall back to full JSON parse below
      }
    }

    const parsed = JSON.parse(raw) as Partial<WalkthroughCacheEnvelope<T>>;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.cacheVersion !== WALKTHROUGH_CACHE_VERSION ||
      parsed.secretScanVersion !== SECRET_SCAN_VERSION ||
      parsed.validatorVersion !== VALIDATOR_VERSION ||
      parsed.participantKey !== options.participantKey ||
      typeof parsed.payloadSha256 !== 'string' ||
      parsed.payload === undefined
    ) {
      return null;
    }
    if (sha256Json(parsed.payload) !== parsed.payloadSha256) {
      unlinkCorrupt();
      return null;
    }
    touchLru();
    return parsed.payload;
  } catch {
    return null;
  }
}

/**
 * Atomically persists an immutable participant cache entry and runs lightweight LRU pruning
 * (default: max 50 entries and 100 MiB per partition). Tolerates concurrent Windows `EPERM`/`EACCES`.
 * Callers MUST enforce the `W06` immutability gate before invoking this function.
 */
export function writeWalkthroughCacheEntry<T>(options: {
  projectId: string;
  storageAlias: string;
  commonGitDir: string;
  participantKey: string;
  payload: T;
  walkthroughCacheRoot?: string;
  maxEntries?: number;
  maxBytes?: number;
}): { written: boolean; path?: string; prunedCount: number } {
  if (!/^[0-9a-f]{64}$/.test(options.participantKey)) {
    return { written: false, prunedCount: 0 };
  }
  const { walkthroughRoot, partitionDir } = resolveWalkthroughPartitionDir(options);
  const entryPath = join(partitionDir, `${options.participantKey}.json`);
  const tmpName = `${TMP_PREFIX}${process.pid}-${randomBytes(6).toString('hex')}.json`;
  const tmpPath = join(partitionDir, tmpName);

  const payloadStr = JSON.stringify(options.payload);
  if (typeof payloadStr !== 'string') {
    return { written: false, prunedCount: 0 };
  }
  const payloadSha256 = createHash('sha256').update(payloadStr, 'utf8').digest('hex');
  const headerJson = JSON.stringify({
    cacheVersion: WALKTHROUGH_CACHE_VERSION,
    secretScanVersion: SECRET_SCAN_VERSION,
    validatorVersion: VALIDATOR_VERSION,
    participantKey: options.participantKey,
    payloadSha256,
    writtenAt: new Date().toISOString(),
  });
  const serializedEnvelope = `${headerJson.slice(0, -1)},"payload":${payloadStr}}`;

  try {
    ensureSentinel(walkthroughRoot);
    mkdirSync(partitionDir, { recursive: true });
    writeFileSync(tmpPath, serializedEnvelope, 'utf8');
    try {
      renameSync(tmpPath, entryPath);
    } catch (renameErr) {
      const code = (renameErr as NodeJS.ErrnoException).code;
      // On Windows concurrent readers/writers on the identical immutable key can raise EPERM/EACCES/EEXIST
      if (code === 'EPERM' || code === 'EACCES' || code === 'EEXIST') {
        try {
          rmSync(tmpPath, { force: true });
        } catch {
          // Ignore
        }
        return { written: existsSync(entryPath), path: entryPath, prunedCount: 0 };
      }
      throw renameErr;
    }
  } catch {
    try {
      if (existsSync(tmpPath)) rmSync(tmpPath, { force: true });
    } catch {
      // Ignore
    }
    return { written: false, prunedCount: 0 };
  }

  const prunedCount = pruneWalkthroughPartitionLru(partitionDir, {
    keepKey: options.participantKey,
    maxEntries: options.maxEntries ?? DEFAULT_MAX_ENTRIES_PER_PARTITION,
    maxBytes: options.maxBytes ?? DEFAULT_MAX_BYTES_PER_PARTITION,
  });

  return { written: true, path: entryPath, prunedCount };
}

export function pruneWalkthroughPartitionLru(
  partitionDir: string,
  options: { keepKey?: string; maxEntries?: number; maxBytes?: number } = {},
): number {
  const maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_ENTRIES_PER_PARTITION);
  const maxBytes = Math.max(1024, options.maxBytes ?? DEFAULT_MAX_BYTES_PER_PARTITION);
  const keepFile = options.keepKey ? `${options.keepKey}.json` : undefined;
  let pruned = 0;

  try {
    const names = readdirSync(partitionDir);
    const nowMs = Date.now();
    const files: Array<{ name: string; fullPath: string; mtimeMs: number; size: number }> = [];

    for (const name of names) {
      const fullPath = join(partitionDir, name);
      try {
        const st = statSync(fullPath);
        if (!st.isFile()) continue;
        // Clean up stale orphaned temp files older than 10 minutes
        if (name.startsWith(TMP_PREFIX)) {
          if (nowMs - st.mtimeMs > 10 * 60 * 1000) {
            try {
              rmSync(fullPath, { force: true });
            } catch {
              // Ignore
            }
          }
          continue;
        }
        if (!HEX64_JSON_RE.test(name)) continue;
        files.push({ name, fullPath, mtimeMs: st.mtimeMs, size: st.size });
      } catch {
        // Ignore racing entries
      }
    }

    // Sort newest-accessed first (LRU order)
    files.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.name < b.name ? -1 : 1));

    let keptCount = 0;
    let keptBytes = 0;
    for (const entry of files) {
      const isKeptPin = keepFile !== undefined && entry.name === keepFile;
      if (isKeptPin || (keptCount < maxEntries && keptBytes + entry.size <= maxBytes)) {
        keptCount++;
        keptBytes += entry.size;
      } else {
        try {
          rmSync(entry.fullPath, { force: true });
          pruned++;
        } catch {
          // Best-effort on Windows locked files
        }
      }
    }
  } catch {
    // Ignore FS errors
  }

  return pruned;
}

/**
 * Clears verified Newview walkthrough cache entries (`walkthrough/v1`) without ever deleting
 * unrelated sibling folders under custom `NEWVIEW_WALKTHROUGH_CACHE_ROOT` overrides (`R2-A1`, A5).
 */
export function clearWalkthroughCache(options: {
  walkthroughCacheRoot?: string;
} = {}): { removedFiles: number; removedBytes: number; walkthroughRoot: string } {
  const resolved = resolveNewviewCachePaths({
    walkthroughCacheRoot: options.walkthroughCacheRoot,
  });
  const walkthroughRoot = resolved.walkthroughRoot;
  let removedFiles = 0;
  let removedBytes = 0;

  if (!existsSync(walkthroughRoot)) {
    return { removedFiles, removedBytes, walkthroughRoot };
  }

  // Safety boundary: custom roots MUST bear our sentinel marker before any deletion occurs
  const hasSentinel = existsSync(join(walkthroughRoot, WALKTHROUGH_CACHE_SENTINEL));
  if (resolved.isCustomWalkthroughRoot && !hasSentinel) {
    return { removedFiles, removedBytes, walkthroughRoot };
  }

  try {
    for (const partName of readdirSync(walkthroughRoot)) {
      if (!HEX32_DIR_RE.test(partName)) continue;
      const partDir = join(walkthroughRoot, partName);
      try {
        if (!statSync(partDir).isDirectory()) continue;
        let remainingOtherEntries = 0;
        for (const entryName of readdirSync(partDir)) {
          const entryPath = join(partDir, entryName);
          if (HEX64_JSON_RE.test(entryName) || entryName.startsWith(TMP_PREFIX)) {
            try {
              const st = statSync(entryPath);
              const size = st.isFile() ? st.size : 0;
              rmSync(entryPath, { force: true });
              removedFiles++;
              removedBytes += size;
            } catch {
              remainingOtherEntries++;
            }
          } else {
            remainingOtherEntries++;
          }
        }
        if (remainingOtherEntries === 0) {
          try {
            rmSync(partDir, { recursive: true, force: true });
          } catch {
            // Ignore locked directory on Windows
          }
        }
      } catch {
        // Ignore
      }
    }
  } catch {
    // Ignore
  }

  return { removedFiles, removedBytes, walkthroughRoot };
}
