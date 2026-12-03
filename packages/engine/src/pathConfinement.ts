import { lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { canonicalizeFsPath } from '@newview/core';

export function isSafeRepoPath(p: string): boolean {
  if (!p || p.startsWith('/') || p.endsWith('/') || p.includes('\\') || p.includes('\0')) {
    return false;
  }
  const segments = p.split('/');
  return segments.every(s => s.length > 0 && s !== '.' && s !== '..');
}

export function isPathInsideRoot(rootPath: string, targetPath: string): boolean {
  const canonRoot = canonicalizeFsPath(rootPath);
  const canonTarget = canonicalizeFsPath(targetPath);
  if (canonTarget === canonRoot) return true;
  const rel = relative(canonRoot, canonTarget);
  return (
    rel !== '' &&
    rel !== '..' &&
    !rel.startsWith(`..${sep}`) &&
    !rel.startsWith('../') &&
    !rel.startsWith('..\\') &&
    !isAbsolute(rel)
  );
}

function resolveRealRootFailClosed(absRoot: string): string | null {
  try {
    return realpathSync(absRoot);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT') return null;
  }

  // Walk up non-existent tail segments while rejecting any dangling symlink along the way.
  const tail: string[] = [];
  let cur = absRoot;
  while (true) {
    try {
      const lst = lstatSync(cur);
      if (lst.isSymbolicLink()) {
        // An existing symlink whose realpathSync failed with ENOENT is a dangling symlink -> fail closed.
        return null;
      }
      const realAncestor = realpathSync(cur);
      return tail.length > 0 ? resolve(realAncestor, ...tail.reverse()) : realAncestor;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'ENOENT') return null;
      const parent = dirname(cur);
      if (!parent || parent === cur) return null;
      tail.push(relative(parent, cur));
      cur = parent;
    }
  }
}

/**
 * Resolves a repo-relative path strictly confined within `root`:
 * - Allows `root` itself to be a symlink/junction (preserving logical workspace path per R321 and macOS `/var -> /private/var`).
 * - Fails closed (`null`) on any symlink or dangling symlink segment *beneath* `realpathSync(root)`,
 *   on `ELOOP`/`EACCES` errors, or on any `realpathSync` escape outside `realRoot` (NV3-24).
 */
export function resolveConfinedPath(root: string, relPath: string): string | null {
  if (!isSafeRepoPath(relPath)) return null;
  const absRoot = resolve(root);
  const realRoot = resolveRealRootFailClosed(absRoot);
  if (!realRoot) return null;

  const parts = relPath.split('/');
  let cur = absRoot;
  let deepestExisting = absRoot;
  for (const part of parts) {
    cur = join(cur, part);
    try {
      const lst = lstatSync(cur);
      if (lst.isSymbolicLink()) {
        return null;
      }
      deepestExisting = cur;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') {
        break;
      }
      return null;
    }
  }

  if (deepestExisting !== absRoot) {
    try {
      const realExisting = realpathSync(deepestExisting);
      if (!isPathInsideRoot(realRoot, realExisting)) {
        return null;
      }
    } catch {
      return null;
    }
  }

  const target = resolve(absRoot, relPath);
  if (!isPathInsideRoot(absRoot, target)) {
    return null;
  }
  return target;
}
