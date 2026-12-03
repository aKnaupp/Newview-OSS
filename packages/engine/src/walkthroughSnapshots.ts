import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  decodeStrictUtf8Text,
  readBlobBytes,
  resolveGitDirFast,
  resolveRefFast,
} from '@newview/git';
import type { SnapshotRegistry } from './virtualDocs.js';

export interface SnapshotDescriptor {
  scheme: 'newview-git' | 'newview-remote';
  project: string;
  alias: string;
  cwd: string;
  commit: string;
  path: string;
  blob: string;
  mode?: string;
  bytes?: Buffer | null;
  isDraftBytes?: boolean;
  /** Pre-decoded inline text for draft snapshots hydrated across worker boundaries (`R2-C2`). */
  draftText?: string;
  /** Raw byte length for binary draft snapshots hydrated across worker boundaries. */
  draftBinarySize?: number;
}

/**
 * Lazily materializes a before/after virtual snapshot URI pair (NV3-14, NV3-28):
 * - Formats gitlink (`160000`), symlink (`120000`), and binary blobs truthfully instead of corrupt UTF-8 decode.
 * - Registers an empty virtual document on the absent side for added or removed files so diff markers render.
 */
export function materializeSnapshotPair(
  before: SnapshotDescriptor | undefined,
  after: SnapshotDescriptor | undefined,
  snapshots: SnapshotRegistry | undefined,
): { beforeUri?: string; afterUri?: string } {
  if (!snapshots || (!before && !after)) return {};

  const registerSide = (desc: SnapshotDescriptor, side: 'before' | 'after'): string => {
    const scope: 'commit' | 'draft' = desc.isDraftBytes ? 'draft' : 'commit';
    if (desc.mode === '160000') {
      return snapshots.register({
        scheme: desc.scheme,
        project: desc.project,
        alias: desc.alias,
        cwd: desc.cwd,
        commit: desc.commit,
        path: desc.path,
        blob: desc.blob,
        side,
        scope,
        inlineText: `Gitlink submodule\nPath: ${desc.path}\nCommit: ${desc.blob}\nMode: 160000\n`,
      }).uriString;
    }

    if (desc.isDraftBytes && desc.draftBinarySize !== undefined) {
      return snapshots.register({
        scheme: desc.scheme,
        project: desc.project,
        alias: desc.alias,
        cwd: desc.cwd,
        commit: desc.commit,
        path: desc.path,
        blob: desc.blob,
        side,
        scope,
        inlineText: `Binary file\nPath: ${desc.path}\nSize: ${desc.draftBinarySize} bytes\nMode: ${desc.mode ?? '100644'}\nObject: ${desc.blob}\n`,
      }).uriString;
    }

    if (desc.isDraftBytes && desc.draftText !== undefined) {
      return snapshots.register({
        scheme: desc.scheme,
        project: desc.project,
        alias: desc.alias,
        cwd: desc.cwd,
        commit: desc.commit,
        path: desc.path,
        blob: desc.blob,
        side,
        scope,
        inlineText: desc.draftText,
      }).uriString;
    }

    const rawBytes = desc.bytes !== undefined ? desc.bytes : readBlobBytes(desc.cwd, desc.blob);
    if (desc.mode === '120000') {
      const target = rawBytes ? new TextDecoder('utf-8', { fatal: false }).decode(rawBytes) : '(unavailable)';
      return snapshots.register({
        scheme: desc.scheme,
        project: desc.project,
        alias: desc.alias,
        cwd: desc.cwd,
        commit: desc.commit,
        path: desc.path,
        blob: desc.blob,
        side,
        scope,
        inlineText: `Symbolic link\nPath: ${desc.path}\nTarget: ${target}\nMode: 120000\nObject: ${desc.blob}\n`,
      }).uriString;
    }

    if (rawBytes && !decodeStrictUtf8Text(rawBytes).isText) {
      return snapshots.register({
        scheme: desc.scheme,
        project: desc.project,
        alias: desc.alias,
        cwd: desc.cwd,
        commit: desc.commit,
        path: desc.path,
        blob: desc.blob,
        side,
        scope,
        inlineText: `Binary file\nPath: ${desc.path}\nSize: ${rawBytes.length} bytes\nMode: ${desc.mode ?? '100644'}\nObject: ${desc.blob}\n`,
      }).uriString;
    }

    return snapshots.register({
      scheme: desc.scheme,
      project: desc.project,
      alias: desc.alias,
      cwd: desc.cwd,
      commit: desc.commit,
      path: desc.path,
      blob: desc.blob,
      side,
      scope: desc.isDraftBytes ? 'draft' : 'commit',
      ...(desc.isDraftBytes && rawBytes
        ? { inlineText: new TextDecoder('utf-8', { fatal: false }).decode(rawBytes) }
        : {}),
    }).uriString;
  };

  let beforeUri = before ? registerSide(before, 'before') : undefined;
  let afterUri = after ? registerSide(after, 'after') : undefined;

  if (before && !afterUri) {
    afterUri = snapshots.register({
      scheme: before.scheme,
      project: before.project,
      alias: before.alias,
      cwd: before.cwd,
      commit: before.commit,
      path: before.path,
      blob: '0'.repeat(before.blob.length || 40),
      side: 'after',
      scope: before.isDraftBytes ? 'draft' : 'commit',
      inlineText: '',
    }).uriString;
  } else if (after && !beforeUri) {
    beforeUri = snapshots.register({
      scheme: after.scheme,
      project: after.project,
      alias: after.alias,
      cwd: after.cwd,
      commit: after.commit,
      path: after.path,
      blob: '0'.repeat(after.blob.length || 40),
      side: 'before',
      scope: after.isDraftBytes ? 'draft' : 'commit',
      inlineText: '',
    }).uriString;
  }

  return { beforeUri, afterUri };
}

/**
 * Pure-FS draft cache validation signature (~0.1ms, 0 Git calls!) tracking `.git/index` and watched paths
 * so unchanged draft step navigation reuses cached analysis while any worktree/index edit invalidates immediately.
 */
export function computeDraftWorktreeSig(cwd: string, watchedPaths: string[], isTrusted: boolean): string {
  const parts: string[] = [isTrusted ? 'T' : 'R'];
  const dirs = resolveGitDirFast(cwd);
  if (dirs) {
    const indexPath = join(dirs.gitDir, 'index');
    try {
      const st = statSync(indexPath);
      parts.push(`idx:${st.mtimeMs}:${st.size}`);
    } catch {
      parts.push('idx:missing');
    }
  }
  if (isTrusted) {
    for (const rel of watchedPaths) {
      try {
        const st = statSync(join(cwd, rel));
        parts.push(`${rel}:${st.mtimeMs}:${st.size}`);
      } catch {
        parts.push(`${rel}:missing`);
      }
    }
  }
  return parts.join('|');
}

function collectLooseRefValuesFast(baseDir: string, prefix: string, out: string[], depth = 0): void {
  if (depth > 6 || !existsSync(baseDir)) return;
  let entries: string[];
  try {
    entries = readdirSync(baseDir).sort();
  } catch {
    return;
  }
  for (const name of entries) {
    const full = join(baseDir, name);
    try {
      const st = statSync(full);
      if (st.isDirectory()) {
        collectLooseRefValuesFast(full, `${prefix}${name}/`, out, depth + 1);
      } else if (st.isFile() && st.size <= 256) {
        const val = readFileSync(full, 'utf8').trim();
        out.push(`${prefix}${name}=${val}`);
      }
    } catch {
      // Ignore transient ref lock
    }
  }
}

/**
 * Pure-FS signature for external/sibling checkouts referenced by a coordinated walkthrough (~0.1ms, 0 Git calls!):
 * detects newly created sibling checkouts, HEAD switches, AND branch/ref updates (including `reftable/tables.list`).
 */
export function computeExternalReposSig(dirs: string[]): string {
  if (dirs.length === 0) return '';
  const parts: string[] = [];
  for (const dir of dirs) {
    if (!existsSync(dir)) {
      parts.push(`${dir}:missing`);
      continue;
    }
    const gitDirs = resolveGitDirFast(dir);
    if (!gitDirs) {
      parts.push(`${dir}:nogit`);
      continue;
    }
    const head = resolveRefFast(dir, 'HEAD') ?? 'NO_HEAD';
    let packedSig = 'none';
    const packedPath = join(gitDirs.commonDir, 'packed-refs');
    try {
      if (existsSync(packedPath)) {
        const st = statSync(packedPath);
        packedSig = `${st.mtimeMs}:${st.size}`;
      }
    } catch {
      packedSig = 'err';
    }
    let reftableSig = 'none';
    const reftablePath = join(gitDirs.commonDir, 'reftable', 'tables.list');
    try {
      if (existsSync(reftablePath)) {
        const st = statSync(reftablePath);
        reftableSig = `${st.mtimeMs}:${st.size}`;
      }
    } catch {
      reftableSig = 'err';
    }
    const refs: string[] = [];
    collectLooseRefValuesFast(join(gitDirs.commonDir, 'refs', 'heads'), 'h/', refs);
    collectLooseRefValuesFast(join(gitDirs.commonDir, 'refs', 'remotes'), 'r/', refs);
    parts.push(`${dir}:${head}:${packedSig}:${reftableSig}:${refs.join(',')}`);
  }
  return parts.join('|');
}
