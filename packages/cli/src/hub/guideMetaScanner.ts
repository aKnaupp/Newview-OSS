import { closeSync, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { parseYamlDocument } from '@newview/core';
import { resolveConfinedPath } from '@newview/engine';
import { MAX_CONFINED_FILE_BYTES, readBlobBytes } from '@newview/git';

export interface ScannedGuideSidebarMeta {
  id: string;
  title: string;
  repo?: string;
  hasTests: boolean;
  testCount: number;
  hasLocalPlans: boolean;
}

const SIDEBAR_META_KEYS = new Set(['id', 'title', 'repo', 'evidence', 'classifications', 'tryLocally']);
const TOP_LEVEL_KEY_RE = /^([A-Za-z0-9_-]+)\s*:/;
const MAX_SIDEBAR_META_CACHE = 512;

const sidebarMetaCache = new Map<string, ScannedGuideSidebarMeta>();

export function clearGuideSidebarMetaCache(): void {
  sidebarMetaCache.clear();
}

function getCachedMeta(key: string): ScannedGuideSidebarMeta | undefined {
  const hit = sidebarMetaCache.get(key);
  if (!hit) return undefined;
  sidebarMetaCache.delete(key);
  sidebarMetaCache.set(key, hit);
  return hit;
}

function setCachedMeta(key: string, value: ScannedGuideSidebarMeta): void {
  if (sidebarMetaCache.has(key)) {
    sidebarMetaCache.delete(key);
  } else if (sidebarMetaCache.size >= MAX_SIDEBAR_META_CACHE) {
    const oldest = sidebarMetaCache.keys().next().value;
    if (oldest) sidebarMetaCache.delete(oldest);
  }
  sidebarMetaCache.set(key, value);
}

/**
 * Extracts only top-level column-0 sections needed for sidebar metadata (`id`, `title`, `repo`,
 * `evidence`, `classifications`, `tryLocally`) in a single linear pass so 2+ MiB walkthroughs
 * skip parsing massive `refs:` and `steps:` maps.
 */
function sliceTopLevelMetaSections(source: string): string | null {
  const trimmedStart = source.trimStart();
  if (!trimmedStart || trimmedStart.startsWith('{') || trimmedStart.startsWith('[')) {
    return null;
  }
  const lines = source.split(/\r?\n/);
  const kept: string[] = [];
  let keeping = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === '---' || line === '...') continue;
    const firstChar = line[0];
    if (firstChar && firstChar !== ' ' && firstChar !== '\t' && firstChar !== '#') {
      const m = TOP_LEVEL_KEY_RE.exec(line);
      if (m) {
        keeping = SIDEBAR_META_KEYS.has(m[1]);
      } else {
        keeping = false;
      }
    }
    if (keeping) {
      kept.push(line);
    }
  }
  return kept.join('\n');
}

function extractMetaFromParsedObject(
  raw: unknown,
  fallbackId: string,
): ScannedGuideSidebarMeta {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { id: fallbackId, title: fallbackId, hasTests: false, testCount: 0, hasLocalPlans: false };
  }
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : fallbackId;
  const title = typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim() : id;
  const repo = typeof obj.repo === 'string' && obj.repo.trim() ? obj.repo.trim() : undefined;

  const evidenceTestIds = new Set<string>();
  let evidenceTestCount = 0;
  if (Array.isArray(obj.evidence)) {
    for (const item of obj.evidence) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const ev = item as Record<string, unknown>;
      if (ev.kind === 'test') {
        evidenceTestCount++;
        if (typeof ev.id === 'string' && ev.id.trim()) {
          evidenceTestIds.add(ev.id.trim());
        }
      }
    }
  }

  let standaloneClassificationTests = 0;
  if (Array.isArray(obj.classifications)) {
    for (const item of obj.classifications) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const cl = item as Record<string, unknown>;
      // Strict equality so `test-setup` and `test-generated` are NEVER counted as test cases
      if (cl.kind !== 'test') continue;
      const linkedTestIds: string[] =
        typeof cl.test === 'string' && cl.test.trim()
          ? [cl.test.trim()]
          : Array.isArray(cl.test)
            ? cl.test.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map(x => x.trim())
            : [];
      const alreadyCounted = linkedTestIds.some(tid => evidenceTestIds.has(tid));
      if (!alreadyCounted) {
        standaloneClassificationTests++;
      }
    }
  }

  const testCount = evidenceTestCount + standaloneClassificationTests;
  const hasLocalPlans = Array.isArray(obj.tryLocally) && obj.tryLocally.length > 0;

  return {
    id,
    title,
    ...(repo ? { repo } : {}),
    hasTests: testCount > 0,
    testCount,
    hasLocalPlans,
  };
}

export function parseGuideSidebarMetaFromSource(
  source: string,
  fallbackId: string,
): ScannedGuideSidebarMeta {
  const sliced = sliceTopLevelMetaSections(source);
  if (sliced !== null) {
    const parsedSlice = parseYamlDocument(sliced);
    if (parsedSlice.ok && parsedSlice.value && typeof parsedSlice.value === 'object') {
      return extractMetaFromParsedObject(parsedSlice.value, fallbackId);
    }
  }
  const parsedFull = parseYamlDocument(source);
  if (parsedFull.ok && parsedFull.value && typeof parsedFull.value === 'object') {
    return extractMetaFromParsedObject(parsedFull.value, fallbackId);
  }
  return { id: fallbackId, title: fallbackId, hasTests: false, testCount: 0, hasLocalPlans: false };
}

/**
 * Confined, LRU-cached sidebar metadata scan for a worktree `.newview.yaml` guide
 * supporting up to `MAX_CONFINED_FILE_BYTES` (16 MiB).
 */
export function scanGuideSidebarMetaFromWorktree(
  repoRoot: string,
  relPath: string,
  fallbackId: string,
): { meta: ScannedGuideSidebarMeta; mtimeMs: number } {
  const fallbackMeta: ScannedGuideSidebarMeta = {
    id: fallbackId,
    title: fallbackId,
    hasTests: false,
    testCount: 0,
    hasLocalPlans: false,
  };
  const confined = resolveConfinedPath(repoRoot, relPath);
  if (!confined) return { meta: fallbackMeta, mtimeMs: 0 };

  let fd: number | null = null;
  try {
    const lst = lstatSync(confined);
    if (lst.isSymbolicLink() || !lst.isFile()) return { meta: fallbackMeta, mtimeMs: 0 };
    const cacheKey = `file:${confined}:${Math.trunc(lst.mtimeMs)}:${lst.size}`;
    const hit = getCachedMeta(cacheKey);
    if (hit) {
      return { meta: hit, mtimeMs: lst.mtimeMs };
    }
    if (lst.size <= 0 || lst.size > MAX_CONFINED_FILE_BYTES) {
      return { meta: fallbackMeta, mtimeMs: lst.mtimeMs };
    }
    fd = openSync(confined, 'r');
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_CONFINED_FILE_BYTES) {
      return { meta: fallbackMeta, mtimeMs: st.mtimeMs };
    }
    const source = readFileSync(fd, 'utf8');
    const meta = parseGuideSidebarMetaFromSource(source, fallbackId);
    setCachedMeta(`file:${confined}:${Math.trunc(st.mtimeMs)}:${st.size}`, meta);
    return { meta, mtimeMs: st.mtimeMs };
  } catch {
    return { meta: fallbackMeta, mtimeMs: 0 };
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * LRU-cached sidebar metadata scan for a bare-repository `.newview.yaml` blob keyed by `(repoRoot, blobOid)`.
 */
export function scanGuideSidebarMetaFromBareBlob(
  repoRoot: string,
  blobOid: string,
  fallbackId: string,
): ScannedGuideSidebarMeta {
  const cacheKey = `blob:${repoRoot}:${blobOid}`;
  const hit = getCachedMeta(cacheKey);
  if (hit) return hit;
  const bytes = readBlobBytes(repoRoot, blobOid);
  if (!bytes || bytes.byteLength === 0 || bytes.byteLength > MAX_CONFINED_FILE_BYTES) {
    return { id: fallbackId, title: fallbackId, hasTests: false, testCount: 0, hasLocalPlans: false };
  }
  const meta = parseGuideSidebarMetaFromSource(bytes.toString('utf8'), fallbackId);
  setCachedMeta(cacheKey, meta);
  return meta;
}
