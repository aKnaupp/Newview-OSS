import { access, lstat, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

export interface LocalDirEntry {
  name: string;
  path: string;
  isGitRepo: boolean;
  isBareRepo: boolean;
}

export interface LocalDirListResult {
  currentPath: string;
  parentPath: string | null;
  hasDriveRoots: boolean;
  entries: LocalDirEntry[];
  truncated: boolean;
}

export interface ListLocalDirectoriesOptions {
  showHidden?: boolean;
}

const MAX_DIR_ENTRIES = 500;
const DRIVE_CACHE_TTL_MS = 30_000;
const DRIVE_PROBE_TIMEOUT_MS = 400;

/**
 * Sensitive credential/key directories and internal `.git` metadata directories are ALWAYS
 * hidden from the Hub folder picker — even when `showHidden` is enabled — while preserving
 * bare repository directories such as `foo.git` (`name !== '.git'`).
 */
const ALWAYS_HIDDEN_DIR_NAMES = new Set(['.git', '.ssh', '.aws', '.gnupg', '.kube', '.azure']);

let cachedDriveRoots: { expiresAt: number; entries: LocalDirEntry[] } | null = null;
const negativeDriveCache = new Map<string, number>();

function shouldHideDirectoryEntry(name: string, showHidden: boolean): boolean {
  const lower = name.toLowerCase();
  if (ALWAYS_HIDDEN_DIR_NAMES.has(lower)) {
    return true;
  }
  if (!showHidden && name.startsWith('.')) {
    return true;
  }
  return false;
}

function sanitizeFsBrowseError(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOENT') return 'Requested directory does not exist.';
  if (code === 'EACCES' || code === 'EPERM') return 'Permission denied accessing directory.';
  if (code === 'ENOTDIR') return 'Requested path is not a directory.';
  return 'Unable to access the requested directory.';
}

async function pathExistsAsync(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function detectGitMarkersPureFsAsync(dirPath: string): Promise<{ isGitRepo: boolean; isBareRepo: boolean }> {
  try {
    if (await pathExistsAsync(join(dirPath, '.git'))) {
      return { isGitRepo: true, isBareRepo: false };
    }
    const [hasHead, hasObjects, hasRefs] = await Promise.all([
      pathExistsAsync(join(dirPath, 'HEAD')),
      pathExistsAsync(join(dirPath, 'objects')),
      pathExistsAsync(join(dirPath, 'refs')),
    ]);
    if (hasHead && hasObjects && hasRefs) {
      return { isGitRepo: true, isBareRepo: true };
    }
    const hasReftable = hasHead && hasObjects && (await pathExistsAsync(join(dirPath, 'reftable')));
    if (hasReftable) {
      return { isGitRepo: true, isBareRepo: true };
    }
  } catch {
    // Ignore permission errors on individual folders
  }
  return { isGitRepo: false, isBareRepo: false };
}

async function probeSingleDriveAsync(drive: string, now: number): Promise<LocalDirEntry | null> {
  const negUntil = negativeDriveCache.get(drive);
  if (negUntil && negUntil > now) return null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const ok = await Promise.race<boolean>([
      stat(drive)
        .then(st => st.isDirectory())
        .catch(() => false),
      new Promise<boolean>(resolvePromise => {
        timer = setTimeout(() => resolvePromise(false), DRIVE_PROBE_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
    if (ok) {
      negativeDriveCache.delete(drive);
      return { name: drive, path: drive, isGitRepo: false, isBareRepo: false };
    }
    negativeDriveCache.set(drive, now + DRIVE_CACHE_TTL_MS);
    return null;
  } catch {
    negativeDriveCache.set(drive, now + DRIVE_CACHE_TTL_MS);
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function enumerateWindowsDriveRootsAsync(): Promise<LocalDirEntry[]> {
  const now = Date.now();
  if (cachedDriveRoots && cachedDriveRoots.expiresAt > now) {
    return cachedDriveRoots.entries;
  }
  const letters: string[] = [];
  for (let code = 65; code <= 90; code++) {
    letters.push(`${String.fromCharCode(code)}:\\`);
  }
  const probed = await Promise.all(letters.map(d => probeSingleDriveAsync(d, now)));
  const entries = probed.filter((e): e is LocalDirEntry => e !== null);
  cachedDriveRoots = { expiresAt: now + DRIVE_CACHE_TTL_MS, entries };
  return entries;
}

/**
 * Pure-FS non-blocking local directory browser for Hub HTTP `/api/fs/list`.
 * Spawns zero `git` processes, returns directories only (capped at 500), hides dot-directories
 * by default unless `options.showHidden` is true, always hides sensitive directories (`.ssh`,
 * `.aws`, `.gnupg`, `.kube`, `.azure`, exact `.git`), sanitizes OS errors, and caches Windows
 * drive roots for 30s with per-drive timeout + negative caching.
 */
export async function listLocalDirectoriesAsync(
  dirPath?: string,
  options?: ListLocalDirectoriesOptions,
): Promise<LocalDirListResult> {
  const isWin = process.platform === 'win32';
  const requested = typeof dirPath === 'string' ? dirPath.trim() : '';
  const showHidden = options?.showHidden === true;

  if (isWin && requested === '__roots__') {
    return {
      currentPath: '__roots__',
      parentPath: null,
      hasDriveRoots: true,
      entries: await enumerateWindowsDriveRootsAsync(),
      truncated: false,
    };
  }

  if (requested && !isAbsolute(requested)) {
    throw new Error('Directory path must be an absolute path.');
  }

  const target = requested ? resolve(requested) : homedir();
  if (!isAbsolute(target)) {
    throw new Error('Directory path must be an absolute path.');
  }

  let targetStat;
  try {
    targetStat = await stat(target);
  } catch (err) {
    throw new Error(sanitizeFsBrowseError(err));
  }
  if (!targetStat.isDirectory()) {
    throw new Error('Requested path is not a directory.');
  }

  let dirents;
  try {
    dirents = await readdir(target, { withFileTypes: true });
  } catch (err) {
    throw new Error(sanitizeFsBrowseError(err));
  }

  const collected: LocalDirEntry[] = [];
  let truncated = false;

  for (const dirent of dirents) {
    if (shouldHideDirectoryEntry(dirent.name, showHidden)) {
      continue;
    }
    if (collected.length >= MAX_DIR_ENTRIES) {
      truncated = true;
      break;
    }
    const fullPath = join(target, dirent.name);
    let isDir = dirent.isDirectory();
    if (!isDir && dirent.isSymbolicLink()) {
      try {
        isDir = (await stat(fullPath)).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (!isDir) continue;
    try {
      await lstat(fullPath);
    } catch {
      continue;
    }
    const markers = await detectGitMarkersPureFsAsync(fullPath);
    collected.push({
      name: dirent.name,
      path: fullPath,
      isGitRepo: markers.isGitRepo,
      isBareRepo: markers.isBareRepo,
    });
  }

  collected.sort((a, b) => {
    if (a.isGitRepo !== b.isGitRepo) return a.isGitRepo ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });

  const parent = dirname(target);
  let parentPath: string | null = parent !== target ? parent : null;
  if (isWin && parentPath === null) {
    parentPath = '__roots__';
  }

  return {
    currentPath: target,
    parentPath,
    hasDriveRoots: isWin,
    entries: collected,
    truncated,
  };
}
