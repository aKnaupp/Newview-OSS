import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, parse, resolve } from 'node:path';
import { computeCachePartitionKey, resolveNewviewCachePaths } from '@newview/core';

const SYNC_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function writeAndFsyncFile(filePath: string, content: string): void {
  const fd = openSync(filePath, 'w', 0o600);
  try {
    writeFileSync(fd, content, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function renameWithWindowsRetry(src: string, dest: string, maxRetries = 5): void {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(src, dest);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const retryable = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
      if (!retryable || attempt >= maxRetries) {
        throw err;
      }
      Atomics.wait(SYNC_SLEEP_BUF, 0, 0, 10 * (1 << attempt));
    }
  }
}

function hasExistingAncestorStrictlyInsideBoundary(targetPath: string, boundaryRoot: string): boolean {
  const normBoundary = boundaryRoot.replace(/[\\/]+$/, '').toLowerCase();
  let cur = dirname(targetPath);
  while (cur && cur !== dirname(cur)) {
    const normCur = cur.replace(/[\\/]+$/, '').toLowerCase();
    if (normCur === normBoundary || normCur.length <= normBoundary.length) {
      break;
    }
    try {
      if (existsSync(cur)) return true;
    } catch {
      return false;
    }
    cur = dirname(cur);
  }
  return false;
}

/**
 * Returns `true` only when `commonGitDir` does not exist AND its enclosing drive/mount volume
 * is confirmed mounted and accessible, preventing `pruneIndexCache` from wiping cached index
 * partitions for repositories located on temporarily unmounted removable or network volumes.
 */
function isCommonGitDirDeletedOnMountedVolume(commonGitDir: string): boolean {
  if (!commonGitDir || existsSync(commonGitDir)) return false;

  // Explicit Windows drive (`D:\...`) or UNC share (`\\server\share\...`) guard even across platforms
  const winDriveMatch = /^([A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+[\\/]?)/.exec(commonGitDir);
  if (winDriveMatch) {
    const driveRoot = winDriveMatch[1];
    if (hasExistingAncestorStrictlyInsideBoundary(commonGitDir, driveRoot)) {
      return true;
    }
    try {
      if (!existsSync(driveRoot)) return false;
      readdirSync(driveRoot);
    } catch {
      return false;
    }
    return true;
  }

  // POSIX removable/network mount roots (`/Volumes/<vol>`, `/mnt/<vol>`, `/media/[<u>/]<vol>`, `/run/media/<u>/<vol>`)
  const normalized = commonGitDir.replace(/\\/g, '/');
  const posixMount =
    /^(\/(?:Volumes|mnt|net)\/[^/]+|\/media\/[^/]+(?:\/[^/]+)?|\/run\/media\/[^/]+\/[^/]+)(?:\/|$)/.exec(normalized);
  if (posixMount) {
    const mountPoint = posixMount[1];
    if (hasExistingAncestorStrictlyInsideBoundary(normalized, mountPoint)) {
      return true;
    }
    try {
      if (!existsSync(mountPoint)) return false;
      const entries = readdirSync(mountPoint);
      if (entries.length === 0) return false;
    } catch {
      return false;
    }
    return true;
  }

  const parsedRoot = parse(commonGitDir).root;
  if (parsedRoot) {
    if (hasExistingAncestorStrictlyInsideBoundary(commonGitDir, parsedRoot)) {
      return true;
    }
    try {
      if (!existsSync(parsedRoot)) return false;
    } catch {
      return false;
    }
  }

  return true;
}

export const INDEX_CACHE_FORMAT_VERSION = 3;
export const INDEX_TOKENIZER_VERSION = 'minisearch-v7-default';
const DEFAULT_KEEP_GENERATIONS = 5;
const DEFAULT_STAGING_MAX_AGE_MS = 10 * 60 * 1000;

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export interface IndexedTextRef {
  kind: 'text';
  id: string;
  /** Owning repository alias when the ref points to a different repository than `rec.codeRepo` (R239). */
  refRepo?: string;
  /** Explicit revision recorded on the ref side (e.g. foreign context ref, R239). */
  revision?: string;
  role: 'change' | 'context';
  side: 'before' | 'after';
  path: string;
  blob: string;
  lines: [number, number];
  symbol?: { kind: string; name: string } | null;
  tags: string[];
  anchor?: {
    algorithm: 'lines-v1';
    digest: string;
    before?: string[];
    after?: string[];
    atStart?: boolean;
    atEnd?: boolean;
  };
}

export interface IndexedFileRef {
  kind: 'file';
  id: string;
  /** Owning repository alias when the ref points to a different repository than `rec.codeRepo` (R239). */
  refRepo?: string;
  role: 'change' | 'context';
  change: string;
  beforePath?: string;
  afterPath?: string;
  beforeMode?: string;
  afterMode?: string;
  beforeObject?: string;
  afterObject?: string;
  beforeRevision?: string;
  afterRevision?: string;
  tags: string[];
}

export type IndexedStepRef = IndexedTextRef | IndexedFileRef;

export type BoundaryKind = 'integrated' | 'first-appearance' | 'storage-event' | 'shallow-boundary';
export type BoundaryConfidence = 'verified' | 'uncertain';

export interface IndexedGuideRecord {
  storageRepo: string;
  codeRepo: string;
  guideId: string;
  path: string;
  blob: string;
  guideRevision: string;
  /** True for the newest historical occurrence of (codeRepo, guideId) at this tip (IDX-08). */
  isLatestVersion: boolean;
  integrationCommit: string;
  integrationParent: string | null;
  /** Guide's comparison.base (useful for before-side lookups & deletions). */
  codeBase?: string;
  /** Guide's explicit comparison.head when pinned (required for dedicated review storage — IDX-05). */
  codeHead?: string;
  boundaryKind: BoundaryKind;
  boundaryConfidence: BoundaryConfidence;
  boundaryUnknown: boolean;
  ambiguousDuplicatePaths?: string[];
  title: string;
  purpose: string;
  tags: string[];
  prNumber?: number;
  prUrl?: string;
  steps: Array<{
    id: string;
    title: string;
    body?: string;
    tags: string[];
    refs: IndexedStepRef[];
    corrects?: { repo: string; guide: string; step: string };
  }>;
  decisions: Array<{
    id: string;
    title: string;
    reason: string;
    steps?: string[];
    thread?: string;
    supersedes?: { repo: string; guide: string; decision: string };
  }>;
  reverts: Array<{ repo: string; guide: string; reason: string }>;
}

export interface IndexDiagnosticRecord {
  code: string;
  severity: 'warning' | 'error';
  message: string;
  path?: string;
  commit?: string;
}

export interface IndexGenerationManifest {
  formatVersion: number;
  tokenizerVersion: string;
  projectId: string;
  storageAlias: string;
  storageMode: 'code' | 'reviews';
  commonGitDir: string;
  guidesDir: string;
  tip: string;
  firstParentCount: number;
  historyIncomplete: boolean;
  oldestVerifiedCommit: string | null;
  skippedScopes: string[];
  diagnostics: IndexDiagnosticRecord[];
  guideCount: number;
  distinctBlobCount: number;
  generationKey: string;
  digests: {
    records: string;
    minisearch: string;
  };
}

export function defaultIndexCacheRoot(platform = process.platform, env = process.env): string {
  return resolveNewviewCachePaths({ platform, env }).indexRoot;
}

export function partitionDirForRepo(
  projectId: string,
  storageAlias: string,
  commonGitDir: string,
  cacheRoot = defaultIndexCacheRoot(),
): string {
  const key = computeCachePartitionKey(projectId, storageAlias, commonGitDir);
  return join(cacheRoot, key);
}

function sha256Hex(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

/**
 * Reads ONLY the small `manifest.json` metadata without touching or hashing data files (IDX-07, R242).
 * Strictly validates every required field and type so incomplete/corrupted manifests are discarded cleanly.
 */
export function readGenerationManifestOnly(genDir: string): IndexGenerationManifest | null {
  try {
    const manifestPath = join(genDir, 'manifest.json');
    if (!existsSync(manifestPath)) return null;
    const raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const m = raw as Partial<IndexGenerationManifest>;
    if (
      m.formatVersion !== INDEX_CACHE_FORMAT_VERSION ||
      m.tokenizerVersion !== INDEX_TOKENIZER_VERSION ||
      typeof m.projectId !== 'string' ||
      !m.projectId ||
      typeof m.storageAlias !== 'string' ||
      !m.storageAlias ||
      (m.storageMode !== 'code' && m.storageMode !== 'reviews') ||
      typeof m.commonGitDir !== 'string' ||
      typeof m.guidesDir !== 'string' ||
      typeof m.tip !== 'string' ||
      !/^[0-9a-f]{40,64}$/i.test(m.tip) ||
      typeof m.firstParentCount !== 'number' ||
      !Number.isInteger(m.firstParentCount) ||
      m.firstParentCount < 0 ||
      typeof m.historyIncomplete !== 'boolean' ||
      (m.oldestVerifiedCommit !== null && typeof m.oldestVerifiedCommit !== 'string') ||
      !Array.isArray(m.skippedScopes) ||
      !m.skippedScopes.every(s => typeof s === 'string') ||
      !Array.isArray(m.diagnostics) ||
      !m.diagnostics.every(
        d =>
          Boolean(d) &&
          typeof d === 'object' &&
          !Array.isArray(d) &&
          typeof (d as IndexDiagnosticRecord).code === 'string' &&
          (d as IndexDiagnosticRecord).code.length > 0 &&
          ((d as IndexDiagnosticRecord).severity === 'warning' || (d as IndexDiagnosticRecord).severity === 'error') &&
          typeof (d as IndexDiagnosticRecord).message === 'string',
      ) ||
      typeof m.guideCount !== 'number' ||
      !Number.isInteger(m.guideCount) ||
      m.guideCount < 0 ||
      typeof m.distinctBlobCount !== 'number' ||
      !Number.isInteger(m.distinctBlobCount) ||
      m.distinctBlobCount < 0 ||
      typeof m.generationKey !== 'string' ||
      !m.generationKey ||
      !m.digests ||
      typeof m.digests !== 'object' ||
      typeof m.digests.records !== 'string' ||
      !m.digests.records ||
      typeof m.digests.minisearch !== 'string' ||
      !m.digests.minisearch
    ) {
      return null;
    }
    return m as IndexGenerationManifest;
  } catch {
    return null;
  }
}

/**
 * Verifies a single generation's digests and returns the verified payload strings so callers
 * never have to reread the files from disk (IDX-07).
 */
export function verifyAndReadGeneration(genDir: string): {
  manifest: IndexGenerationManifest;
  recordsJson: string;
  minisearchJson: string;
} | null {
  try {
    const manifest = readGenerationManifestOnly(genDir);
    if (!manifest) return null;
    const recordsPath = join(genDir, 'records.json');
    const searchPath = join(genDir, 'minisearch.json');
    if (!existsSync(recordsPath) || !existsSync(searchPath)) return null;
    const recordsJson = readFileSync(recordsPath, 'utf8');
    if (sha256Hex(recordsJson) !== manifest.digests.records) return null;
    const minisearchJson = readFileSync(searchPath, 'utf8');
    if (sha256Hex(minisearchJson) !== manifest.digests.minisearch) return null;
    return { manifest, recordsJson, minisearchJson };
  } catch {
    return null;
  }
}

export function verifyPublishedGeneration(genDir: string): IndexGenerationManifest | null {
  return verifyAndReadGeneration(genDir)?.manifest ?? null;
}

/**
 * Updates a generation's manifest mtime as a lightweight last-used timestamp (04-decisiones.md:281).
 */
export function touchGenerationLastUsed(genDir: string): void {
  try {
    const manifestPath = join(genDir, 'manifest.json');
    if (existsSync(manifestPath)) {
      const now = new Date();
      utimesSync(manifestPath, now, now);
    }
  } catch {
    // Best-effort LRU touch
  }
}

function isForeignVersionManifest(genDir: string): boolean {
  try {
    const manifestPath = join(genDir, 'manifest.json');
    if (!existsSync(manifestPath)) return false;
    const raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as Partial<IndexGenerationManifest>;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
    return (
      (typeof raw.formatVersion === 'number' && raw.formatVersion !== INDEX_CACHE_FORMAT_VERSION) ||
      (typeof raw.tokenizerVersion === 'string' && raw.tokenizerVersion !== INDEX_TOKENIZER_VERSION)
    );
  } catch {
    return false;
  }
}

export function publishGenerationAtomically(options: {
  partitionDir: string;
  manifestInput: Omit<IndexGenerationManifest, 'generationKey' | 'digests'>;
  recordsJson: string;
  minisearchJson: string;
  protectedTips?: ReadonlySet<string>;
}): IndexGenerationManifest {
  mkdirSync(options.partitionDir, { recursive: true });
  const recordsDigest = sha256Hex(options.recordsJson);
  const searchDigest = sha256Hex(options.minisearchJson);
  const generationKey = sha256Hex(
    JSON.stringify([
      options.manifestInput.formatVersion,
      options.manifestInput.tokenizerVersion,
      options.manifestInput.tip,
      options.manifestInput.guidesDir,
      options.manifestInput.firstParentCount,
      options.manifestInput.historyIncomplete,
      recordsDigest,
      searchDigest,
    ]),
  ).slice(0, 24);

  const manifest: IndexGenerationManifest = {
    ...options.manifestInput,
    generationKey,
    digests: { records: recordsDigest, minisearch: searchDigest },
  };

  const finalDir = join(options.partitionDir, `gen-${generationKey}`);
  const stageDir = join(options.partitionDir, `.staging-${process.pid}-${randomBytes(4).toString('hex')}`);

  mkdirSync(stageDir, { recursive: true });
  try {
    writeAndFsyncFile(join(stageDir, 'records.json'), options.recordsJson);
    writeAndFsyncFile(join(stageDir, 'minisearch.json'), options.minisearchJson);
    writeAndFsyncFile(join(stageDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

    const pruneOpts = {
      keepLatest: DEFAULT_KEEP_GENERATIONS,
      preserveDirs: new Set([finalDir]),
      protectedTips: options.protectedTips,
    };

    let corruptAside: string | null = null;
    if (existsSync(finalDir)) {
      if (verifyPublishedGeneration(finalDir)) {
        rmSync(stageDir, { recursive: true, force: true });
        touchGenerationLastUsed(finalDir);
        prunePartition(options.partitionDir, pruneOpts);
        return manifest;
      }
      // Rename corrupt target aside first so we never delete in-place before replacement is ready
      const asideCandidate = join(
        options.partitionDir,
        `.corrupt-${process.pid}-${randomBytes(4).toString('hex')}`,
      );
      try {
        renameWithWindowsRetry(finalDir, asideCandidate);
        corruptAside = asideCandidate;
      } catch {
        if (verifyPublishedGeneration(finalDir)) {
          rmSync(stageDir, { recursive: true, force: true });
          touchGenerationLastUsed(finalDir);
          prunePartition(options.partitionDir, pruneOpts);
          return manifest;
        }
        rmSync(finalDir, { recursive: true, force: true });
      }
    }

    try {
      renameWithWindowsRetry(stageDir, finalDir);
    } catch (renameErr) {
      if (verifyPublishedGeneration(finalDir)) {
        rmSync(stageDir, { recursive: true, force: true });
        if (corruptAside) rmSync(corruptAside, { recursive: true, force: true });
        touchGenerationLastUsed(finalDir);
        prunePartition(options.partitionDir, pruneOpts);
        return manifest;
      }
      throw new Error(`Failed to atomically publish index generation ${generationKey}`, { cause: renameErr });
    }
    if (corruptAside) {
      rmSync(corruptAside, { recursive: true, force: true });
    }
    prunePartition(options.partitionDir, pruneOpts);
    return manifest;
  } catch (err) {
    rmSync(stageDir, { recursive: true, force: true });
    throw err;
  }
}

/**
 * Prunes obsolete `gen-*` generations by last-use time (retaining `keepLatest` = 5 + protecting
 * worktree HEADs and integration tips in `protectedTips`, while NEVER deleting foreign-version
 * generations belonging to another Newview installation — R240, N295, 04-decisiones.md:281).
 */
export function prunePartition(
  partitionDir: string,
  options: {
    keepLatest?: number;
    stagingMaxAgeMs?: number;
    preserveDirs?: Set<string>;
    protectedTips?: ReadonlySet<string>;
  } = {},
): { removedGenerations: number; removedStaging: number } {
  let removedGenerations = 0;
  let removedStaging = 0;
  if (!existsSync(partitionDir)) return { removedGenerations, removedStaging };

  const keepLatest = Math.max(1, options.keepLatest ?? DEFAULT_KEEP_GENERATIONS);
  const stagingMaxAgeMs = options.stagingMaxAgeMs ?? DEFAULT_STAGING_MAX_AGE_MS;
  const preserve = options.preserveDirs ?? new Set<string>();
  const protectedTips = options.protectedTips;
  const now = Date.now();
  const validGens: Array<{ dir: string; tip: string; lastUsedMs: number }> = [];

  let entries: string[];
  try {
    entries = readdirSync(partitionDir);
  } catch {
    return { removedGenerations, removedStaging };
  }

  for (const name of entries) {
    const full = join(partitionDir, name);
    if (name.startsWith('.staging-') || name.startsWith('.corrupt-')) {
      try {
        const m = /^\.(?:staging|corrupt)-(\d+)-/.exec(name);
        const pid = m ? Number.parseInt(m[1], 10) : 0;
        const st = statSync(full);
        const dead = pid > 0 && !isPidAlive(pid);
        const aged = now - st.mtimeMs >= stagingMaxAgeMs;
        if (dead || aged) {
          rmSync(full, { recursive: true, force: true });
          removedStaging++;
        }
      } catch {
        // Ignore concurrent removal
      }
      continue;
    }

    if (name.startsWith('gen-')) {
      const manifest = readGenerationManifestOnly(full);
      if (!manifest && !preserve.has(full)) {
        // N295: Never delete valid generations belonging to another Newview formatVersion/tokenizerVersion!
        if (isForeignVersionManifest(full)) {
          continue;
        }
        try {
          rmSync(full, { recursive: true, force: true });
          removedGenerations++;
        } catch {
          // Ignore
        }
        continue;
      }
      if (!manifest) continue;
      try {
        const manifestStat = statSync(join(full, 'manifest.json'));
        const dirStat = statSync(full);
        validGens.push({
          dir: full,
          tip: manifest.tip,
          lastUsedMs: Math.max(manifestStat.mtimeMs, dirStat.mtimeMs),
        });
      } catch {
        // Ignore
      }
    }
  }

  validGens.sort((a, b) => b.lastUsedMs - a.lastUsedMs);
  let unpinnedKept = 0;
  for (const g of validGens) {
    if (preserve.has(g.dir) || (protectedTips && protectedTips.has(g.tip))) {
      continue;
    }
    if (unpinnedKept < keepLatest) {
      unpinnedKept++;
      continue;
    }
    try {
      rmSync(g.dir, { recursive: true, force: true });
      removedGenerations++;
    } catch {
      // Ignore
    }
  }

  return { removedGenerations, removedStaging };
}

/**
 * Prunes every partition under `cacheRoot` and drops orphaned partitions whose `commonGitDir` no longer exists.
 * NEVER touches sibling `v1` directories outside `cacheRoot` (04-decisiones.md:283, C03)!
 */
export function pruneIndexCache(
  cacheRoot = defaultIndexCacheRoot(),
  options: { keepLatest?: number; stagingMaxAgeMs?: number; protectedTips?: ReadonlySet<string> } = {},
): { removedGenerations: number; removedStaging: number; removedPartitions: number } {
  let removedGenerations = 0;
  let removedStaging = 0;
  let removedPartitions = 0;

  if (!existsSync(cacheRoot)) {
    return { removedGenerations, removedStaging, removedPartitions };
  }

  let partNames: string[];
  try {
    partNames = readdirSync(cacheRoot);
  } catch {
    return { removedGenerations, removedStaging, removedPartitions };
  }

  for (const name of partNames) {
    const partDir = join(cacheRoot, name);
    try {
      if (!statSync(partDir).isDirectory()) continue;
    } catch {
      continue;
    }
    const r = prunePartition(partDir, options);
    removedGenerations += r.removedGenerations;
    removedStaging += r.removedStaging;

    // Remove partition if empty or if every remaining manifest points to a deleted commonGitDir
    try {
      const remaining = readdirSync(partDir);
      if (remaining.length === 0) {
        rmSync(partDir, { recursive: true, force: true });
        removedPartitions++;
        continue;
      }
      const manifests = remaining
        .filter(n => n.startsWith('gen-'))
        .map(n => readGenerationManifestOnly(join(partDir, n)))
        .filter((m): m is IndexGenerationManifest => Boolean(m));
      if (
        manifests.length > 0 &&
        manifests.length === remaining.filter(n => n.startsWith('gen-')).length &&
        manifests.every(m => isCommonGitDirDeletedOnMountedVolume(m.commonGitDir))
      ) {
        rmSync(partDir, { recursive: true, force: true });
        removedPartitions++;
      }
    } catch {
      // Ignore
    }
  }

  return { removedGenerations, removedStaging, removedPartitions };
}

export interface GenerationPayloadStat {
  recordsMtimeMs: number;
  recordsSize: number;
  searchMtimeMs: number;
  searchSize: number;
}

/**
 * Lightweight metadata-only stat check for a published generation's payload files so a warm
 * in-memory session cache can reuse verified payloads without rereading or rehashing them (IDX-07).
 */
export function statGenerationPayloads(genDir: string): GenerationPayloadStat | null {
  try {
    const rs = statSync(join(genDir, 'records.json'));
    const ms = statSync(join(genDir, 'minisearch.json'));
    return {
      recordsMtimeMs: rs.mtimeMs,
      recordsSize: rs.size,
      searchMtimeMs: ms.mtimeMs,
      searchSize: ms.size,
    };
  } catch {
    return null;
  }
}

/**
 * Lists matching published generation candidates sorted by preference using ONLY tiny `manifest.json`
 * files without reading or hashing `records.json` / `minisearch.json` (IDX-07).
 */
export function selectPublishedGenerationCandidates(
  partitionDir: string,
  preferredTip?: string,
): Array<{ dir: string; manifest: IndexGenerationManifest }> {
  if (!existsSync(partitionDir)) return [];
  const matchedMeta: Array<{ dir: string; manifest: IndexGenerationManifest }> = [];

  for (const name of readdirSync(partitionDir)) {
    if (!name.startsWith('gen-')) continue;
    const dir = join(partitionDir, name);
    const manifest = readGenerationManifestOnly(dir);
    if (!manifest) continue;
    if (preferredTip && manifest.tip !== preferredTip) continue;
    matchedMeta.push({ dir, manifest });
  }
  matchedMeta.sort((a, b) => {
    if (b.manifest.firstParentCount !== a.manifest.firstParentCount) {
      return b.manifest.firstParentCount - a.manifest.firstParentCount;
    }
    if (a.manifest.skippedScopes.length !== b.manifest.skippedScopes.length) {
      return a.manifest.skippedScopes.length - b.manifest.skippedScopes.length;
    }
    return a.manifest.generationKey < b.manifest.generationKey ? -1 : 1;
  });
  return matchedMeta;
}

/**
 * Selects the best published generation by filtering small `manifest.json` files FIRST,
 * verifying digests lazily ONLY for matching candidates, and returning already-read data (IDX-07).
 */
export function selectPublishedGeneration(
  partitionDir: string,
  preferredTip?: string,
): {
  dir: string;
  manifest: IndexGenerationManifest;
  recordsJson: string;
  minisearchJson: string;
  hasOtherTips?: boolean;
} | null {
  const matchedMeta = selectPublishedGenerationCandidates(partitionDir, preferredTip);
  if (!matchedMeta.length) return null;

  // Verify digests lazily ONLY for the chosen candidate (falling back if corrupted)
  for (const cand of matchedMeta) {
    const verified = verifyAndReadGeneration(cand.dir);
    if (verified) {
      return {
        dir: cand.dir,
        manifest: verified.manifest,
        recordsJson: verified.recordsJson,
        minisearchJson: verified.minisearchJson,
      };
    }
  }
  return null;
}

export function hasAnyPublishedGeneration(partitionDir: string): boolean {
  if (!existsSync(partitionDir)) return false;
  for (const name of readdirSync(partitionDir)) {
    if (!name.startsWith('gen-')) continue;
    if (readGenerationManifestOnly(join(partitionDir, name))) return true;
  }
  return false;
}
