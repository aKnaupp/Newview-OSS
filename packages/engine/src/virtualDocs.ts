import { createHash } from 'node:crypto';
import { readBlobBytes, type DiffHunk } from '@newview/git';
import { isSafeRepoPath, isPathInsideRoot, resolveConfinedPath } from './pathConfinement.js';

export { isSafeRepoPath, isPathInsideRoot, resolveConfinedPath };

export interface SnapshotRecord {
  scheme: 'newview-git' | 'newview-remote';
  key: string;
  project: string;
  alias: string;
  cwd: string;
  commit: string;
  path: string;
  blob: string;
  /** R268: Authoritative diff side (`before` vs `after`) recorded by the host when registering the snapshot. */
  side?: 'before' | 'after';
  /** R268: Authoritative snapshot scope (`commit` vs `draft`). */
  scope?: 'commit' | 'draft';
  /** Optional inline UTF-8 content for synthetic empty/absent diff sides or in-memory drafts. */
  inlineText?: string;
}

const MAX_SNAPSHOT_REGISTRY_ENTRIES = 200;
const MAX_SNAPSHOT_INLINE_BYTES = 64 * 1024 * 1024;

/**
 * Host-issued opaque lookup table for virtual read-only Git documents (spec/v1/HUB.md).
 * Rejects unknown keys, traversal, and mismatched paths or schemes without fetching or writing.
 * Preserves literal percent characters in filenames (NV3-26) and enforces a bounded LRU cap
 * so long-lived Hub sessions never leak memory on inline draft snapshots.
 */
export class SnapshotRegistry {
  private records = new Map<string, SnapshotRecord>();
  private inlineBytesByKey = new Map<string, number>();
  private totalInlineBytes = 0;

  register(input: Omit<SnapshotRecord, 'key'>): { key: string; uriString: string } {
    if (!isSafeRepoPath(input.path)) {
      throw new Error(`Refusing to register unsafe snapshot path "${input.path}"`);
    }
    const key = createHash('sha256')
      .update(
        JSON.stringify([
          input.scheme,
          input.project,
          input.alias,
          input.commit,
          input.path,
          input.blob,
          ...(input.side ? [input.side] : []),
          ...(input.scope ? [input.scope] : []),
          input.inlineText !== undefined
            ? `inline:${createHash('sha256').update(input.inlineText, 'utf8').digest('hex').slice(0, 16)}`
            : 'blob',
        ]),
      )
      .digest('hex')
      .slice(0, 24);

    const record: SnapshotRecord = { ...input, key };
    const prevBytes = this.inlineBytesByKey.get(key) ?? 0;
    if (prevBytes > 0) {
      this.totalInlineBytes = Math.max(0, this.totalInlineBytes - prevBytes);
      this.inlineBytesByKey.delete(key);
    }
    this.records.delete(key);
    this.records.set(key, record);
    const nextBytes = record.inlineText !== undefined ? Buffer.byteLength(record.inlineText, 'utf8') : 0;
    if (nextBytes > 0) {
      this.inlineBytesByKey.set(key, nextBytes);
      this.totalInlineBytes += nextBytes;
    }
    this.evictIfNeeded(key);

    const encodedPath = input.path
      .split('/')
      .map(seg => encodeURIComponent(seg))
      .join('/');
    return {
      key,
      uriString: `${input.scheme}://snapshot/${key}/${encodedPath}`,
    };
  }

  private evictIfNeeded(keepKey: string): void {
    while (
      (this.records.size > MAX_SNAPSHOT_REGISTRY_ENTRIES ||
        this.totalInlineBytes > MAX_SNAPSHOT_INLINE_BYTES) &&
      this.records.size > 1
    ) {
      let evicted = false;
      for (const oldestKey of this.records.keys()) {
        if (oldestKey === keepKey) continue;
        this.records.delete(oldestKey);
        const b = this.inlineBytesByKey.get(oldestKey) ?? 0;
        if (b > 0) {
          this.totalInlineBytes = Math.max(0, this.totalInlineBytes - b);
          this.inlineBytesByKey.delete(oldestKey);
        }
        evicted = true;
        break;
      }
      if (!evicted) break;
    }
  }

  getByKey(key: string): SnapshotRecord | null {
    const rec = this.records.get(key);
    if (!rec) return null;
    // Touch LRU order
    this.records.delete(key);
    this.records.set(key, rec);
    return rec;
  }

  /**
   * Resolves a virtual snapshot URI whose `decodedUriPath` is already decoded once.
   */
  resolveUri(scheme: string, authority: string, decodedUriPath: string): SnapshotRecord | null {
    if (scheme !== 'newview-git' && scheme !== 'newview-remote') return null;
    if (authority !== 'snapshot') return null;
    const trimmed = decodedUriPath.startsWith('/') ? decodedUriPath.slice(1) : decodedUriPath;
    const slash = trimmed.indexOf('/');
    if (slash <= 0) return null;
    const key = trimmed.slice(0, slash);
    const canonicalPath = trimmed.slice(slash + 1);

    if (!isSafeRepoPath(canonicalPath)) return null;
    const record = this.getByKey(key);
    if (!record) return null;
    if (record.scheme !== scheme) return null;
    if (record.path !== canonicalPath) return null;
    return record;
  }

  /**
   * Resolves a raw RFC 3986 encoded URI string by decoding path segments exactly once.
   */
  resolveUriString(uriString: string): SnapshotRecord | null {
    let parsed: URL;
    try {
      parsed = new URL(uriString);
    } catch {
      return null;
    }
    const scheme = parsed.protocol.replace(/:$/, '');
    const authority = parsed.host;
    let decodedPath: string;
    try {
      decodedPath = parsed.pathname
        .split('/')
        .map(seg => decodeURIComponent(seg))
        .join('/');
    } catch {
      return null;
    }
    return this.resolveUri(scheme, authority, decodedPath);
  }

  readTextContentByKey(key: string): { record: SnapshotRecord; text: string } {
    const rec = this.getByKey(key);
    if (!rec) {
      throw new Error('Unknown or expired Newview snapshot key.');
    }
    if (rec.inlineText !== undefined) {
      return { record: rec, text: rec.inlineText };
    }
    const bytes = readBlobBytes(rec.cwd, rec.blob);
    if (!bytes) {
      throw new Error(`Git blob ${rec.blob} for "${rec.path}" is not available locally.`);
    }
    return { record: rec, text: new TextDecoder('utf-8', { fatal: false }).decode(bytes) };
  }

  readTextContent(scheme: string, authority: string, decodedUriPath: string): string {
    const rec = this.resolveUri(scheme, authority, decodedUriPath);
    if (!rec) {
      throw new Error('Unknown, mismatched, or invalid Newview snapshot URI.');
    }
    if (rec.inlineText !== undefined) {
      return rec.inlineText;
    }
    const bytes = readBlobBytes(rec.cwd, rec.blob);
    if (!bytes) {
      throw new Error(`Git blob ${rec.blob} for "${rec.path}" is not available locally.`);
    }
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }

  size(): number {
    return this.records.size;
  }

  clear(): void {
    this.records.clear();
    this.inlineBytesByKey.clear();
    this.totalInlineBytes = 0;
  }
}

/**
 * R351: Projects a 1-based line number from the `before` side of a diff to its corresponding
 * 1-based line number on the `after` side using Git diff hunks.
 */
export function projectBeforeLineToAfterLine(hunks: DiffHunk[] | undefined, beforeLine: number): number {
  if (!hunks || hunks.length === 0) return Math.max(1, beforeLine);
  let delta = 0;
  for (const h of hunks) {
    const oldStart = h.oldCount > 0 ? h.oldStart : h.oldStart + 1;
    const oldEnd = h.oldCount > 0 ? h.oldStart + h.oldCount - 1 : h.oldStart;
    if (h.oldCount > 0 && beforeLine >= oldStart && beforeLine <= oldEnd) {
      return Math.max(1, h.newStart);
    }
    if (oldEnd < beforeLine || (h.oldCount === 0 && h.oldStart < beforeLine)) {
      delta += h.newCount - h.oldCount;
    } else {
      break;
    }
  }
  return Math.max(1, beforeLine + delta);
}
