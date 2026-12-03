import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix, resolve, win32 } from 'node:path';

/**
 * Canonicalizes a filesystem path by resolving symlinks (`realpathSync.native`) and normalizing
 * drive/case folding on Windows so two spellings of the same directory share one cache key.
 */
export function canonicalizeFsPath(dir: string): string {
  const abs = resolve(dir);
  let real = abs;
  try {
    real = realpathSync.native ? realpathSync.native(abs) : realpathSync(abs);
  } catch {
    real = abs;
  }
  const normalized =
    real.length > 1 && !/^[A-Za-z]:[\\/]$/.test(real) ? real.replace(/[\\/]+$/, '') : real;
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * Platform-aware absolute path check rejecting drive-relative Windows paths like `\foo`
 * and honoring an explicit `platform` parameter during cross-platform tests.
 */
export function isAbsoluteForPlatform(raw: string, platform: NodeJS.Platform = process.platform): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (platform === 'win32') {
    return /^[A-Za-z]:[\\/]/.test(trimmed) || /^\\\\[^\\/?*]+\\[^\\/?*]+/.test(trimmed);
  }
  return trimmed.startsWith('/');
}

function joinForPlatform(platform: NodeJS.Platform, ...parts: string[]): string {
  return platform === 'win32' ? win32.join(...parts) : posix.join(...parts);
}

function resolveEnvDirForPlatform(
  val: string | undefined,
  fallback: string,
  platform: NodeJS.Platform,
): string {
  const trimmed = val?.trim();
  return trimmed && isAbsoluteForPlatform(trimmed, platform) ? trimmed : fallback;
}

export interface NewviewCachePathsOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  indexCacheRoot?: string;
  walkthroughCacheRoot?: string;
  projectId?: string;
  storageAlias?: string;
  commonGitDir?: string;
}

export interface ResolvedNewviewCachePaths {
  cacheBase: string;
  indexRoot: string;
  walkthroughRoot: string;
  isCustomIndexRoot: boolean;
  isCustomWalkthroughRoot: boolean;
  partitionKey?: string;
  indexPartitionDir?: string;
  walkthroughPartitionDir?: string;
}

/**
 * Computes the canonical 32-hex partition key for a repository cache directory.
 * Always hashes the canonicalized `commonGitDir` so linked worktrees and symlinked paths
 * converge onto a single partition across CLI, VS Code, and `newview hub`.
 */
export function computeCachePartitionKey(
  projectId: string,
  storageAlias: string,
  commonGitDir: string,
): string {
  const canonicalDir = canonicalizeFsPath(commonGitDir);
  return createHash('sha256')
    .update(JSON.stringify([projectId, storageAlias, canonicalDir]))
    .digest('hex')
    .slice(0, 32);
}

/**
 * Single canonical OS cache path resolver shared across `@newview/index` and `@newview/engine`.
 * Honors `NEWVIEW_INDEX_CACHE_ROOT`, `NEWVIEW_WALKTHROUGH_CACHE_ROOT`, `LOCALAPPDATA`,
 * `XDG_CACHE_HOME`, and `~/Library/Caches`.
 */
export function resolveNewviewCachePaths(
  options: NewviewCachePathsOptions = {},
): ResolvedNewviewCachePaths {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home = options.homeDir ?? homedir();

  let cacheBase: string;
  if (platform === 'win32') {
    const localAppData = resolveEnvDirForPlatform(
      env.LOCALAPPDATA,
      joinForPlatform(platform, home, 'AppData', 'Local'),
      platform,
    );
    cacheBase = joinForPlatform(platform, localAppData, 'Newview', 'Cache');
  } else if (platform === 'darwin') {
    cacheBase = joinForPlatform(platform, home, 'Library', 'Caches', 'Newview');
  } else {
    const xdg = resolveEnvDirForPlatform(
      env.XDG_CACHE_HOME,
      joinForPlatform(platform, home, '.cache'),
      platform,
    );
    cacheBase = joinForPlatform(platform, xdg, 'newview');
  }

  const defaultIndexRoot = joinForPlatform(platform, cacheBase, 'index', 'v3');
  const defaultWalkthroughRoot = joinForPlatform(platform, cacheBase, 'walkthrough', 'v1');

  const explicitIndex = options.indexCacheRoot?.trim();
  const envIndex = env.NEWVIEW_INDEX_CACHE_ROOT?.trim();
  let indexRoot = defaultIndexRoot;
  let isCustomIndexRoot = false;
  if (explicitIndex && isAbsoluteForPlatform(explicitIndex, platform)) {
    indexRoot = explicitIndex;
    isCustomIndexRoot = true;
  } else if (envIndex && isAbsoluteForPlatform(envIndex, platform)) {
    indexRoot = envIndex;
    isCustomIndexRoot = true;
  }

  const explicitWalkthrough = options.walkthroughCacheRoot?.trim();
  const envWalkthrough = env.NEWVIEW_WALKTHROUGH_CACHE_ROOT?.trim();
  let walkthroughRoot = defaultWalkthroughRoot;
  let isCustomWalkthroughRoot = false;
  if (explicitWalkthrough && isAbsoluteForPlatform(explicitWalkthrough, platform)) {
    walkthroughRoot = explicitWalkthrough;
    isCustomWalkthroughRoot = true;
  } else if (envWalkthrough && isAbsoluteForPlatform(envWalkthrough, platform)) {
    walkthroughRoot = envWalkthrough;
    isCustomWalkthroughRoot = true;
  }

  let partitionKey: string | undefined;
  let indexPartitionDir: string | undefined;
  let walkthroughPartitionDir: string | undefined;
  if (options.projectId && options.storageAlias && options.commonGitDir) {
    partitionKey = computeCachePartitionKey(
      options.projectId,
      options.storageAlias,
      options.commonGitDir,
    );
    indexPartitionDir = joinForPlatform(platform, indexRoot, partitionKey);
    walkthroughPartitionDir = joinForPlatform(platform, walkthroughRoot, partitionKey);
  }

  return {
    cacheBase,
    indexRoot,
    walkthroughRoot,
    isCustomIndexRoot,
    isCustomWalkthroughRoot,
    ...(partitionKey ? { partitionKey, indexPartitionDir, walkthroughPartitionDir } : {}),
  };
}
