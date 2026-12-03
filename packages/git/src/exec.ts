import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  canonicalizeFsPath,
  getBoundedCacheEntry,
  gitBlobOid,
  MAX_V1_DOCUMENT_BYTES,
  setBoundedCacheEntry,
  splitGitTextLines,
  type FileSide,
} from '@newview/core';
export { canonicalizeFsPath };

/**
 * Validates that a Git ref, OID, branch, or remote argument is non-empty, contains no NUL/newline
 * control characters, and does NOT start with `-` (preventing option injection even on subcommands
 * that lack `--end-of-options`).
 */
export function isSafeGitRefInput(value: string | undefined | null): value is string {
  return Boolean(
    typeof value === 'string' &&
      value.length > 0 &&
      !value.startsWith('-') &&
      !value.includes('\0') &&
      !/[\r\n]/.test(value),
  );
}

/**
 * Verifies that `canonTarget` is strictly beneath `canonRoot` (normalizing Windows drive-letter
 * casing so mixed `c:\` vs `C:\` realpaths compare accurately).
 */
export function isInsideRoot(canonRoot: string, canonTarget: string): boolean {
  const normRoot =
    process.platform === 'win32' ? canonRoot.replace(/^[a-z]:/, m => m.toUpperCase()) : canonRoot;
  const normTarget =
    process.platform === 'win32' ? canonTarget.replace(/^[a-z]:/, m => m.toUpperCase()) : canonTarget;
  const rel = relative(normRoot, normTarget);
  return (
    rel !== '' &&
    rel !== '..' &&
    !rel.startsWith(`..${sep}`) &&
    !rel.startsWith('../') &&
    !rel.startsWith('..\\') &&
    !isAbsolute(rel)
  );
}

export type ConfinedWorkingFileReadResult =
  | { ok: true; bytes: Buffer }
  | { ok: false; missing: boolean; blocked: boolean; reason: string };

/**
 * Reads a working-tree file strictly confined beneath `realpathSync(root)`:
 * - Allows `root` itself to be a symlink or Windows junction (`R321`).
 * - Rejects `..`, absolute paths, NUL bytes, non-regular files, oversized files, and escaping or
 *   dangling symbolic links / junctions on ANY path segment beneath `canonRoot` (fail-closed).
 */
export function readConfinedWorkingFile(
  root: string,
  relPath: string,
  maxBytes = MAX_V1_DOCUMENT_BYTES,
): ConfinedWorkingFileReadResult {
  if (!root || !relPath || relPath.includes('\0')) {
    return { ok: false, missing: false, blocked: true, reason: `Invalid path "${relPath}".` };
  }
  if (isAbsolute(relPath) || /^[A-Za-z]:/.test(relPath) || relPath.startsWith('/') || relPath.startsWith('\\')) {
    return {
      ok: false,
      missing: false,
      blocked: true,
      reason: `Refused non-relative working-tree path "${relPath}".`,
    };
  }
  let canonRoot: string;
  try {
    canonRoot = realpathSync(root);
  } catch {
    return { ok: false, missing: true, blocked: false, reason: `Repository root "${root}" is unavailable.` };
  }
  const targetAbs = resolve(canonRoot, relPath);
  if (!isInsideRoot(canonRoot, targetAbs)) {
    return {
      ok: false,
      missing: false,
      blocked: true,
      reason: `Refused working-tree path "${relPath}" escaping repository root.`,
    };
  }

  const segments = relative(canonRoot, targetAbs).split(sep).filter(Boolean);
  if (segments.length === 0) {
    return { ok: false, missing: false, blocked: true, reason: `Invalid file path "${relPath}".` };
  }

  let cursor = canonRoot;
  for (let i = 0; i < segments.length; i++) {
    cursor = join(cursor, segments[i]);
    let lst;
    try {
      lst = lstatSync(cursor);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return { ok: false, missing: true, blocked: false, reason: `Path "${relPath}" not found.` };
      }
      return {
        ok: false,
        missing: false,
        blocked: true,
        reason: `Unable to inspect working-tree path "${relPath}".`,
      };
    }

    const isLast = i === segments.length - 1;
    if (lst.isSymbolicLink()) {
      let realSeg: string;
      try {
        realSeg = realpathSync(cursor);
      } catch {
        return {
          ok: false,
          missing: false,
          blocked: true,
          reason: `Refused dangling symbolic link at "${relPath}".`,
        };
      }
      if (!isInsideRoot(canonRoot, realSeg)) {
        return {
          ok: false,
          missing: false,
          blocked: true,
          reason: `Refused symbolic link "${relPath}" escaping repository root.`,
        };
      }
      let realStat;
      try {
        realStat = statSync(realSeg);
      } catch {
        return {
          ok: false,
          missing: false,
          blocked: true,
          reason: `Unable to stat symbolic link target at "${relPath}".`,
        };
      }
      if (!isLast) {
        if (!realStat.isDirectory()) {
          return { ok: false, missing: true, blocked: false, reason: `Path "${relPath}" not found.` };
        }
        cursor = realSeg;
      } else {
        if (!realStat.isFile()) {
          return {
            ok: false,
            missing: false,
            blocked: true,
            reason: `Working-tree path "${relPath}" is not a regular file.`,
          };
        }
        if (realStat.size > maxBytes) {
          return {
            ok: false,
            missing: false,
            blocked: true,
            reason: `Working-tree file "${relPath}" exceeds the ${maxBytes}-byte limit.`,
          };
        }
        try {
          return { ok: true, bytes: readFileSync(realSeg) };
        } catch {
          return { ok: false, missing: false, blocked: true, reason: `Unable to read "${relPath}".` };
        }
      }
    } else if (!isLast) {
      if (!lst.isDirectory()) {
        return { ok: false, missing: true, blocked: false, reason: `Path "${relPath}" not found.` };
      }
    } else {
      if (!lst.isFile()) {
        return {
          ok: false,
          missing: false,
          blocked: true,
          reason: `Working-tree path "${relPath}" is not a regular file.`,
        };
      }
      if (lst.size > maxBytes) {
        return {
          ok: false,
          missing: false,
          blocked: true,
          reason: `Working-tree file "${relPath}" exceeds the ${maxBytes}-byte limit.`,
        };
      }
      try {
        return { ok: true, bytes: readFileSync(cursor) };
      } catch {
        return { ok: false, missing: false, blocked: true, reason: `Unable to read "${relPath}".` };
      }
    }
  }
  return { ok: false, missing: true, blocked: false, reason: `Path "${relPath}" not found.` };
}

let gitSpawnCounter = 0;

/** Records a Git subprocess spawn for reproducible performance benchmarks (`M02`). */
export function recordGitSpawn(): void {
  gitSpawnCounter++;
}

/** Returns the cumulative Git subprocess spawn count in this thread since startup or reset. */
export function getGitSpawnCount(): number {
  return gitSpawnCounter;
}

/** Resets the Git subprocess spawn counter in this thread. */
export function resetGitSpawnCount(): void {
  gitSpawnCounter = 0;
}

const gitBinaryChangeListeners = new Set<() => void>();

/**
 * Registers a callback invoked whenever the configured Git binary changes (`setConfiguredGitBinary`
 * or `resetGitBinaryCache`), allowing `batchSession.ts` to dispose stale processes without a circular import.
 */
export function onGitBinaryChange(listener: () => void): () => void {
  gitBinaryChangeListeners.add(listener);
  return () => {
    gitBinaryChangeListeners.delete(listener);
  };
}

function notifyGitBinaryChange(): void {
  for (const listener of gitBinaryChangeListeners) {
    try {
      listener();
    } catch {
      // Best-effort listener notification
    }
  }
}

export interface GitEnvOptions {
  cwd: string;
  objectDirectory?: string;
}

export interface GitCapabilities {
  available: boolean;
  binary: string | null;
  version: string | null;
  major: number;
  minor: number;
  patch: number;
  supportsNoLazyFetch: boolean;
  error?: string;
}

export interface GitRunResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  status: number;
  error?: Error;
}

export interface GitBufferResult {
  ok: boolean;
  stdout: Buffer;
  stderr: string;
  status: number;
  error?: Error;
}

const MAX_GIT_BUFFER = 128 * 1024 * 1024;
const BLOB_BATCH_CHUNK_BYTES = 64 * 1024 * 1024;

// R168 / N214: Protect the parent Node process on Windows against CWD git.exe hijacking immediately on load.
if (process.platform === 'win32') {
  process.env.NoDefaultCurrentDirectoryInExePath = '1';
}

export class GitNotFoundError extends Error {
  readonly code = 'ENOENT';
  constructor(message = 'Git executable not found in PATH or standard installation paths.') {
    super(message);
    this.name = 'GitNotFoundError';
  }
}

let configuredGitBinary: string | null = null;
let cachedGitBinary: { pathEnv: string; binary: string | null } | null = null;
let cachedCapabilities: { binary: string | null; caps: GitCapabilities } | null = null;
let cachedEmptyHooksDir: string | null = null;
let cachedSafeDirs: { key: string; dirs: string[] } | null = null;
const objectFormatCache = new Map<string, 'sha1' | 'sha256'>();

/**
 * Safely removes a temporary directory, clearing Windows read-only attributes (e.g. Git loose objects
 * created with 0444 permissions) and retrying transient locks so temp cleanup NEVER throws EPERM
 * out of an editor or analysis call path (R-WIN-EPERM).
 */
export function safeRemoveTempDir(dir: string): void {
  if (!dir) return;
  const clearReadOnly = (target: string) => {
    let st;
    try {
      st = lstatSync(target);
    } catch {
      return;
    }
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      try {
        chmodSync(target, 0o777);
      } catch {
        // Best-effort permission relaxation
      }
      let entries: string[] = [];
      try {
        entries = readdirSync(target);
      } catch {
        return;
      }
      for (const name of entries) {
        clearReadOnly(join(target, name));
      }
    } else {
      try {
        chmodSync(target, 0o666);
      } catch {
        // Best-effort permission relaxation
      }
    }
  };

  try {
    if (process.platform === 'win32') {
      clearReadOnly(dir);
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // Best-effort cleanup; never crash analysis or VS Code custom editor over a locked temp dir
  }
}

/**
 * Allows hosts (such as VS Code reading `git.path` / `newview.git.path`) to pin an explicit
 * absolute Git executable path.
 */
export function setConfiguredGitBinary(absPath: string | null): void {
  configuredGitBinary = absPath && isAbsolute(absPath) && existsSync(absPath) ? absPath : null;
  cachedGitBinary = null;
  cachedCapabilities = null;
  cachedSafeDirs = null;
  notifyGitBinaryChange();
}

/** Resets cached Git binary / capability / safe.directory snapshots (primarily for tests). */
export function resetGitBinaryCache(): void {
  cachedGitBinary = null;
  cachedCapabilities = null;
  cachedSafeDirs = null;
  objectFormatCache.clear();
  notifyGitBinaryChange();
}

/**
 * Resolves the absolute path to `git` using ONLY absolute entries in `PATH` (never `cwd` or relative
 * entries, neutralizing Windows cwd binary hijacking of a committed `git.exe`/`git.com` — R168, N214).
 * Returns `null` if no verified absolute Git executable exists on this machine (NEVER returns bare `'git.exe'`).
 */
export function resolveGitBinaryStrict(): string | null {
  if (configuredGitBinary && existsSync(configuredGitBinary)) {
    return configuredGitBinary;
  }
  const pathEnv = process.env.PATH ?? process.env.Path ?? '';
  if (cachedGitBinary && cachedGitBinary.pathEnv === pathEnv) {
    return cachedGitBinary.binary;
  }

  const exeName = process.platform === 'win32' ? 'git.exe' : 'git';
  const dirs = pathEnv.split(delimiter).filter(Boolean);
  for (const rawDir of dirs) {
    const cleaned = rawDir.trim().replace(/^"(.*)"$/, '$1');
    if (!cleaned || !isAbsolute(cleaned)) continue;
    const candidate = join(cleaned, exeName);
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        cachedGitBinary = { pathEnv, binary: candidate };
        return candidate;
      }
    } catch {
      // Skip unreadable PATH entry
    }
  }

  const fallbacks =
    process.platform === 'win32'
      ? [
          'C:\\Program Files\\Git\\cmd\\git.exe',
          'C:\\Program Files\\Git\\bin\\git.exe',
          'C:\\Program Files (x86)\\Git\\cmd\\git.exe',
        ]
      : ['/usr/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git'];
  for (const fb of fallbacks) {
    try {
      if (existsSync(fb) && statSync(fb).isFile()) {
        cachedGitBinary = { pathEnv, binary: fb };
        return fb;
      }
    } catch {
      // Continue
    }
  }

  cachedGitBinary = { pathEnv, binary: null };
  return null;
}

/**
 * Resolves the absolute path to `git`, failing closed with `GitNotFoundError` (`ENOENT`) rather than
 * ever falling back to a bare `git.exe` that Windows could resolve inside an untrusted repository `cwd` (R168, N214).
 */
export function resolveGitBinary(): string {
  const bin = resolveGitBinaryStrict();
  if (!bin) {
    throw new GitNotFoundError();
  }
  return bin;
}

/**
 * Resolves Windows `taskkill.exe` via `%SystemRoot%\System32\taskkill.exe` so a committed
 * `taskkill.exe` in a repository root can never be executed (R168).
 */
export function resolveTaskkillBinary(): string {
  const sysRoot = process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows';
  return join(sysRoot, 'System32', 'taskkill.exe');
}

/**
 * Lazily provisions a process-scoped empty directory used for `-c core.hooksPath=<empty>` so
 * repo-configured hooks never fire during read or automated checkout operations (R165, R091).
 */
export function getEmptyHooksDir(): string {
  if (cachedEmptyHooksDir && existsSync(cachedEmptyHooksDir)) {
    return cachedEmptyHooksDir;
  }
  const dir = mkdtempSync(join(tmpdir(), 'newview-hooks-'));
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Best-effort on Windows
  }
  cachedEmptyHooksDir = dir;
  process.once('exit', () => {
    if (cachedEmptyHooksDir) {
      safeRemoveTempDir(cachedEmptyHooksDir);
      cachedEmptyHooksDir = null;
    }
  });
  return dir;
}

function buildUserConfigReadEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      /^(GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|GIT_COMMON_DIR|GIT_OBJECT_DIRECTORY|GIT_ALTERNATE_OBJECT_DIRECTORIES|GIT_CONFIG_PARAMETERS|GIT_CONFIG_COUNT|GIT_CONFIG_KEY_|GIT_CONFIG_VALUE_)/i.test(
        key,
      )
    ) {
      delete env[key];
    }
  }
  env.GIT_TERMINAL_PROMPT = '0';
  env.LC_ALL = 'C';
  if (process.platform === 'win32') {
    env.NoDefaultCurrentDirectoryInExePath = '1';
  }
  return env;
}

/**
 * Reads user/system `safe.directory` entries ONCE from outside any repository (`cwd = tmpdir()`)
 * so Profile A (`safeRead`) honors the user's explicit ownership exemptions without loading
 * arbitrary global filters, hooks, or aliases (R161, R166).
 */
export function getUserSafeDirectories(): string[] {
  const key = [
    process.env.GIT_CONFIG_GLOBAL ?? '',
    process.env.GIT_CONFIG_SYSTEM ?? '',
    process.env.GIT_CONFIG_NOSYSTEM ?? '',
    process.env.HOME ?? '',
    process.env.USERPROFILE ?? '',
    process.env.XDG_CONFIG_HOME ?? '',
  ].join('\0');
  if (cachedSafeDirs && cachedSafeDirs.key === key) {
    return cachedSafeDirs.dirs;
  }

  const gitBin = resolveGitBinaryStrict();
  if (!gitBin) {
    cachedSafeDirs = { key, dirs: [] };
    return [];
  }
  const env = buildUserConfigReadEnv();
  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const scopeFlag of ['--system', '--global']) {
    if (scopeFlag === '--system' && process.env.GIT_CONFIG_NOSYSTEM === '1') continue;
    const res = spawnSync(gitBin, ['config', scopeFlag, '--get-all', 'safe.directory'], {
      cwd: tmpdir(),
      env,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    });
    if (!res.error && res.status === 0 && res.stdout) {
      for (const rawLine of res.stdout.split(/\r?\n/)) {
        const val = rawLine.trim();
        if (val && !seen.has(val)) {
          seen.add(val);
          dirs.push(val);
        }
      }
    }
  }
  cachedSafeDirs = { key, dirs };
  return dirs;
}

/**
 * Probes the installed Git binary and version once (cached per binary path) so callers can
 * distinguish missing Git (`ENOENT`), unsupported Git versions lacking `GIT_NO_LAZY_FETCH`
 * (`< 2.44`), and non-repository paths cleanly (R157, R170).
 */
export function probeGitCapabilities(): GitCapabilities {
  const gitBin = resolveGitBinaryStrict();
  if (cachedCapabilities && cachedCapabilities.binary === gitBin) {
    return cachedCapabilities.caps;
  }
  if (!gitBin) {
    const caps: GitCapabilities = {
      available: false,
      binary: null,
      version: null,
      major: 0,
      minor: 0,
      patch: 0,
      supportsNoLazyFetch: false,
      error: 'Git executable not found in PATH or standard installation directories.',
    };
    cachedCapabilities = { binary: null, caps };
    return caps;
  }
  const res = spawnSync(gitBin, ['--version'], {
    cwd: tmpdir(),
    env: buildSafeGitEnv(),
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 1024 * 1024,
  });
  if (res.error || res.status !== 0) {
    const caps: GitCapabilities = {
      available: false,
      binary: gitBin,
      version: null,
      major: 0,
      minor: 0,
      patch: 0,
      supportsNoLazyFetch: false,
      error: res.error?.message ?? (res.stderr || 'git --version failed').trim(),
    };
    cachedCapabilities = { binary: gitBin, caps };
    return caps;
  }
  const raw = (res.stdout ?? '').trim();
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(raw);
  const major = m ? Number(m[1]) : 0;
  const minor = m ? Number(m[2]) : 0;
  const patch = m && m[3] ? Number(m[3]) : 0;
  // R157: GIT_NO_LAZY_FETCH plumbing support is complete from Git 2.45+ (and backported builds can be probed).
  const supportsNoLazyFetch = major > 2 || (major === 2 && minor >= 45);
  const caps: GitCapabilities = {
    available: true,
    binary: gitBin,
    version: m ? `${major}.${minor}.${patch}` : raw,
    major,
    minor,
    patch,
    supportsNoLazyFetch,
  };
  cachedCapabilities = { binary: gitBin, caps };
  return caps;
}

/**
 * Detects whether a repository is configured as a partial/promisor clone (R157).
 */
export function isPartialCloneRepo(cwd: string): boolean {
  const res = gitTryText(cwd, ['config', '--includes', '--get-regexp', '^(remote\\..*\\.promisor|extensions\\.partialclone)$']);
  if (res.ok && res.stdout.trim().length > 0) return true;
  try {
    const common = getCommonGitDir(cwd);
    const infoDir = join(common, 'objects', 'pack');
    if (existsSync(infoDir)) {
      for (const name of readdirSync(infoDir)) {
        if (name.endsWith('.promisor')) return true;
      }
    }
  } catch {
    // Ignore
  }
  return false;
}

/**
 * Profile A (`safeRead`): deterministic, zero-network, zero-repo-code-execution Git environment
 * suitable for ALL object/tree/diff/history reads including VS Code Restricted Mode (R148, R165, R166, R168, R177).
 */
export function buildSafeGitEnv(
  objectDirectory?: string,
  extra?: { alternateObjectDirectories?: string[]; ceilingDirectories?: string },
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!/^GIT_/i.test(key)) {
      env[key] = value;
    }
  }
  env.GIT_NO_LAZY_FETCH = '1';
  env.GIT_NO_REPLACE_OBJECTS = '1';
  env.GIT_OPTIONAL_LOCKS = '0';
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
  env.GIT_TEMPLATE_DIR = '';
  env.GIT_TERMINAL_PROMPT = '0';
  env.LC_ALL = 'C';
  if (process.platform === 'win32') {
    env.NoDefaultCurrentDirectoryInExePath = '1';
  }
  if (objectDirectory) {
    env.GIT_OBJECT_DIRECTORY = objectDirectory;
  }
  if (extra?.alternateObjectDirectories?.length) {
    env.GIT_ALTERNATE_OBJECT_DIRECTORIES = extra.alternateObjectDirectories.join(delimiter);
  }
  if (extra?.ceilingDirectories) {
    env.GIT_CEILING_DIRECTORIES = extra.ceilingDirectories;
  }
  return env;
}

/**
 * Profile B (`userWorktree`): preserves the user's global/system `core.autocrlf`, `core.eol`,
 * `core.excludesFile`, `core.longpaths`, `filter.lfs.*`, and `safe.directory` for worktree
 * materialization and trusted worktree hashing, while still stripping ambient repo overrides
 * and neutralizing repo hooks by default (R160, R161, R163, R085, R091).
 */
export function buildUserWorktreeGitEnv(
  objectDirectory?: string,
  extra?: { alternateObjectDirectories?: string[]; allowOptionalLocks?: boolean },
): NodeJS.ProcessEnv {
  const env = buildUserConfigReadEnv();
  env.GIT_NO_LAZY_FETCH = '1';
  env.GIT_NO_REPLACE_OBJECTS = '1';
  env.GIT_TEMPLATE_DIR = '';
  if (!extra?.allowOptionalLocks) {
    env.GIT_OPTIONAL_LOCKS = '0';
  }
  if (objectDirectory) {
    env.GIT_OBJECT_DIRECTORY = objectDirectory;
  }
  if (extra?.alternateObjectDirectories?.length) {
    env.GIT_ALTERNATE_OBJECT_DIRECTORIES = extra.alternateObjectDirectories.join(delimiter);
  }
  return env;
}

const BLOCK_ALL_PROTOCOLS_FLAGS: readonly string[] = [
  '-c',
  'protocol.allow=never',
  '-c',
  'protocol.file.allow=never',
  '-c',
  'protocol.ssh.allow=never',
  '-c',
  'protocol.git.allow=never',
  '-c',
  'protocol.http.allow=never',
  '-c',
  'protocol.https.allow=never',
  '-c',
  'protocol.ext.allow=never',
  '-c',
  'protocol.fd.allow=never',
];

export function buildSafeConfigFlags(): string[] {
  const flags: string[] = [
    '-c',
    'core.quotepath=false',
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.attributesFile=',
    '-c',
    `core.hooksPath=${getEmptyHooksDir()}`,
    '-c',
    'log.showSignature=false',
    '-c',
    'safe.bareRepository=explicit',
    ...BLOCK_ALL_PROTOCOLS_FLAGS,
    '-c',
    'diff.noprefix=false',
    '-c',
    'diff.mnemonicPrefix=false',
  ];
  for (const dir of getUserSafeDirectories()) {
    flags.push('-c', `safe.directory=${dir}`);
  }
  return flags;
}

export function buildUserWorktreeConfigFlags(options: { allowHooks?: boolean } = {}): string[] {
  const flags: string[] = [
    '-c',
    'core.quotepath=false',
    '-c',
    'core.fsmonitor=false',
    '-c',
    'safe.bareRepository=explicit',
    ...BLOCK_ALL_PROTOCOLS_FLAGS,
  ];
  if (!options.allowHooks) {
    flags.push('-c', `core.hooksPath=${getEmptyHooksDir()}`);
  }
  return flags;
}

export interface RepoExternalDriversInspection {
  ok: boolean;
  filterDrivers: string[];
  hookNames: string[];
  hasExternalCleanFilter: boolean;
  error?: string;
}

/**
 * Safely appends arbitrary Git config overrides via `GIT_CONFIG_COUNT`/`KEY`/`VALUE`,
 * which handles subsection names containing `=` or special characters that `-c key=val` cannot express (R136, R165).
 */
export function applyConfigOverridesToEnv(
  baseEnv: NodeJS.ProcessEnv,
  overrides: ReadonlyArray<readonly [string, string]>,
): NodeJS.ProcessEnv {
  if (overrides.length === 0) return baseEnv;
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  const existing = Number.parseInt(env.GIT_CONFIG_COUNT ?? '0', 10);
  let idx = Number.isFinite(existing) && existing > 0 ? existing : 0;
  for (const [key, value] of overrides) {
    env[`GIT_CONFIG_KEY_${idx}`] = key;
    env[`GIT_CONFIG_VALUE_${idx}`] = value;
    idx++;
  }
  env.GIT_CONFIG_COUNT = String(idx);
  return env;
}

/**
 * Inspects ALL repository-effective filter and config-based hook drivers across `.git/config`,
 * `config.worktree`, `[include]`, and `[includeIf]` (using `--includes` under Profile A env, NEVER `--local`!)
 * without executing any filter or hook (R136, R165, N234, D03, G02).
 *
 * Re-enumerates fresh on every invocation by default (no stale module-level cache); callers running
 * a tight batch may pass an explicit short-lived `ephemeralCache` scoped strictly to that batch.
 * Fails closed (`ok: false`) if config inspection fails.
 */
export function inspectRepoExternalDrivers(
  cwd: string,
  ephemeralCache?: Map<string, RepoExternalDriversInspection>,
): RepoExternalDriversInspection {
  const gitBin = resolveGitBinaryStrict();
  if (!gitBin) {
    return {
      ok: false,
      filterDrivers: [],
      hookNames: [],
      hasExternalCleanFilter: false,
      error: 'Git executable not found.',
    };
  }
  const cacheKey = ephemeralCache ? canonicalizeFsPath(cwd) : null;
  if (cacheKey && ephemeralCache?.has(cacheKey)) {
    return ephemeralCache.get(cacheKey)!;
  }
  recordGitSpawn();
  const res = spawnSync(
    gitBin,
    [
      ...buildBareGitDirPrefix(cwd),
      ...buildSafeConfigFlags(),
      'config',
      '--includes',
      '-z',
      '--get-regexp',
      '^(filter\\..*\\.(clean|process|smudge|required)|hook\\..*\\.(command|event))$',
    ],
    {
      cwd,
      env: buildSafeGitEnv(),
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    },
  );
  // git config --get-regexp exits 0 when matches found, 1 when zero keys match, >1 or error on failure.
  if (res.error || (res.status !== 0 && res.status !== 1)) {
    return {
      ok: false,
      filterDrivers: [],
      hookNames: [],
      hasExternalCleanFilter: false,
      error: res.error?.message ?? (res.stderr || `git config exited with status ${res.status}`).trim(),
    };
  }
  if (res.status === 1 || !res.stdout) {
    const emptyRes: RepoExternalDriversInspection = {
      ok: true,
      filterDrivers: [],
      hookNames: [],
      hasExternalCleanFilter: false,
    };
    if (cacheKey && ephemeralCache) {
      ephemeralCache.set(cacheKey, emptyRes);
    }
    return emptyRes;
  }

  const filterDrivers = new Set<string>();
  const hookNames = new Set<string>();
  const activeCleanByDriver = new Map<string, boolean>();

  for (const entry of res.stdout.split('\0')) {
    if (!entry) continue;
    const nl = entry.indexOf('\n');
    const key = nl >= 0 ? entry.slice(0, nl) : entry;
    const val = nl >= 0 ? entry.slice(nl + 1).trim() : '';

    const fm = /^filter\.(.+)\.(clean|process|smudge|required)$/i.exec(key);
    if (fm && fm[1]) {
      const driver = fm[1];
      const field = fm[2].toLowerCase();
      filterDrivers.add(driver);
      if (field === 'clean' || field === 'process') {
        // Last value wins in Git config output order
        activeCleanByDriver.set(`${driver}\0${field}`, val.length > 0);
      }
      continue;
    }

    const hm = /^hook\.(.+)\.(command|event)$/i.exec(key);
    if (hm && hm[1]) {
      hookNames.add(hm[1]);
    }
  }

  let hasExternalCleanFilter = false;
  for (const active of activeCleanByDriver.values()) {
    if (active) {
      hasExternalCleanFilter = true;
      break;
    }
  }

  const finalRes: RepoExternalDriversInspection = {
    ok: true,
    filterDrivers: [...filterDrivers],
    hookNames: [...hookNames],
    hasExternalCleanFilter,
  };
  if (cacheKey && ephemeralCache) {
    ephemeralCache.set(cacheKey, finalRes);
  }
  return finalRes;
}

/**
 * Builds a neutralized environment using `GIT_CONFIG_COUNT`/`KEY`/`VALUE` overriding all
 * repository-effective `filter.*` (unless `keepExternalFilters: true`) and `hook.*` config keys
 * discovered via `--includes` (R136, R165, N234).
 */
export function buildDisableRepoDriversEnv(
  cwd: string,
  baseEnv: NodeJS.ProcessEnv,
  options: { keepExternalFilters?: boolean; allowHooks?: boolean } = {},
): RepoExternalDriversInspection & { env: NodeJS.ProcessEnv } {
  const inspected = inspectRepoExternalDrivers(cwd);
  if (!inspected.ok) {
    return { ...inspected, env: baseEnv };
  }
  const overrides: Array<[string, string]> = [];
  if (!options.keepExternalFilters) {
    for (const driver of inspected.filterDrivers) {
      overrides.push(
        [`filter.${driver}.clean`, ''],
        [`filter.${driver}.process`, ''],
        [`filter.${driver}.smudge`, ''],
        [`filter.${driver}.required`, 'false'],
      );
    }
  }
  if (!options.allowHooks) {
    for (const hookName of inspected.hookNames) {
      overrides.push([`hook.${hookName}.command`, ''], [`hook.${hookName}.event`, '']);
    }
  }
  return {
    ...inspected,
    env: applyConfigOverridesToEnv(baseEnv, overrides),
  };
}

/**
 * Legacy flag helper returning `-c` overrides for drivers without `=` in their subsection name.
 * Internal code should prefer `buildDisableRepoDriversEnv` (via `GIT_CONFIG_COUNT`).
 */
export function buildDisableRepoFilterFlags(cwd: string): string[] {
  const inspected = inspectRepoExternalDrivers(cwd);
  if (!inspected.ok) return [];
  const flags: string[] = [];
  for (const driver of inspected.filterDrivers) {
    if (driver.includes('=')) continue;
    flags.push(
      '-c',
      `filter.${driver}.clean=`,
      '-c',
      `filter.${driver}.process=`,
      '-c',
      `filter.${driver}.smudge=`,
      '-c',
      `filter.${driver}.required=false`,
    );
  }
  for (const hookName of inspected.hookNames) {
    if (hookName.includes('=')) continue;
    flags.push('-c', `hook.${hookName}.command=`, '-c', `hook.${hookName}.event=`);
  }
  return flags;
}

export function gitText(cwd: string, args: string[], objectDirectory?: string): string {
  recordGitSpawn();
  return execFileSync(resolveGitBinary(), [...buildBareGitDirPrefix(cwd), ...buildSafeConfigFlags(), ...args], {
    cwd,
    env: buildSafeGitEnv(objectDirectory),
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: MAX_GIT_BUFFER,
  });
}

export function gitBuffer(cwd: string, args: string[], objectDirectory?: string): Buffer {
  recordGitSpawn();
  return execFileSync(resolveGitBinary(), [...buildBareGitDirPrefix(cwd), ...buildSafeConfigFlags(), ...args], {
    cwd,
    env: buildSafeGitEnv(objectDirectory),
    windowsHide: true,
    maxBuffer: MAX_GIT_BUFFER,
  });
}

export function gitTryText(
  cwd: string,
  args: string[],
  objectDirectory?: string,
  extra?: {
    alternateObjectDirectories?: string[];
    ceilingDirectories?: string;
    extraFlags?: string[];
    envOverride?: NodeJS.ProcessEnv;
    input?: string | Buffer;
  },
): GitRunResult {
  const gitBin = resolveGitBinaryStrict();
  if (!gitBin) {
    return { ok: false, stdout: '', stderr: 'Git executable not found.', status: -1, error: new GitNotFoundError() };
  }
  recordGitSpawn();
  const res = spawnSync(
    gitBin,
    [...buildBareGitDirPrefix(cwd), ...buildSafeConfigFlags(), ...(extra?.extraFlags ?? []), ...args],
    {
      cwd,
      env: extra?.envOverride ?? buildSafeGitEnv(objectDirectory, extra),
      ...(extra?.input !== undefined ? { input: extra.input } : {}),
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: MAX_GIT_BUFFER,
    },
  );
  return {
    ok: !res.error && res.status === 0,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    status: res.error ? -1 : (res.status ?? -1),
    ...(res.error ? { error: res.error } : {}),
  };
}

export function gitTryBuffer(
  cwd: string,
  args: string[],
  objectDirectory?: string,
  extra?: {
    alternateObjectDirectories?: string[];
    ceilingDirectories?: string;
    extraFlags?: string[];
    envOverride?: NodeJS.ProcessEnv;
  },
): GitBufferResult {
  const gitBin = resolveGitBinaryStrict();
  if (!gitBin) {
    return {
      ok: false,
      stdout: Buffer.alloc(0),
      stderr: 'Git executable not found.',
      status: -1,
      error: new GitNotFoundError(),
    };
  }
  recordGitSpawn();
  const res = spawnSync(
    gitBin,
    [...buildBareGitDirPrefix(cwd), ...buildSafeConfigFlags(), ...(extra?.extraFlags ?? []), ...args],
    {
      cwd,
      env: extra?.envOverride ?? buildSafeGitEnv(objectDirectory, extra),
      windowsHide: true,
      maxBuffer: MAX_GIT_BUFFER,
    },
  );
  return {
    ok: !res.error && res.status === 0,
    stdout: Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout ?? ''),
    stderr: Buffer.isBuffer(res.stderr) ? res.stderr.toString('utf8') : String(res.stderr ?? ''),
    status: res.error ? -1 : (res.status ?? -1),
    ...(res.error ? { error: res.error } : {}),
  };
}

export function gitTryBufferAsync(
  cwd: string,
  args: string[],
  objectDirectory?: string,
  extra?: {
    alternateObjectDirectories?: string[];
    ceilingDirectories?: string;
    extraFlags?: string[];
    envOverride?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
  },
): Promise<GitBufferResult> {
  if (extra?.signal?.aborted) {
    return Promise.resolve({
      ok: false,
      stdout: Buffer.alloc(0),
      stderr: 'Aborted.',
      status: -1,
      error: new Error('Aborted'),
    });
  }
  const gitBin = resolveGitBinaryStrict();
  if (!gitBin) {
    return Promise.resolve({
      ok: false,
      stdout: Buffer.alloc(0),
      stderr: 'Git executable not found.',
      status: -1,
      error: new GitNotFoundError(),
    });
  }
  recordGitSpawn();
  return new Promise(resolvePromise => {
    let settled = false;
    let totalBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const child = spawn(
      gitBin,
      [...buildBareGitDirPrefix(cwd), ...buildSafeConfigFlags(), ...(extra?.extraFlags ?? []), ...args],
      {
        cwd,
        env: extra?.envOverride ?? buildSafeGitEnv(objectDirectory, extra),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    const finish = (res: GitBufferResult) => {
      if (settled) return;
      settled = true;
      if (extra?.signal) extra.signal.removeEventListener('abort', onAbort);
      resolvePromise(res);
    };
    const onAbort = () => {
      try {
        child.kill();
      } catch {
        // Ignore
      }
      finish({
        ok: false,
        stdout: Buffer.alloc(0),
        stderr: 'Aborted.',
        status: -1,
        error: new Error('Aborted'),
      });
    };
    if (extra?.signal) {
      extra.signal.addEventListener('abort', onAbort, { once: true });
    }
    child.stdout?.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_GIT_BUFFER) {
        try {
          child.kill();
        } catch {
          // Ignore
        }
        finish({
          ok: false,
          stdout: Buffer.alloc(0),
          stderr: `git stdout exceeded ${MAX_GIT_BUFFER} bytes.`,
          status: -1,
          error: new Error('MAX_GIT_BUFFER exceeded'),
        });
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrChunks.length < 64) stderrChunks.push(chunk);
    });
    child.on('error', err => {
      finish({
        ok: false,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        status: -1,
        error: err,
      });
    });
    child.on('close', code => {
      finish({
        ok: code === 0,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        status: code ?? -1,
      });
    });
  });
}

/**
 * Executes a worktree-facing Git command under Profile B (`userWorktree`), preserving the user's
 * global/system `core.autocrlf`, `core.excludesFile`, `filter.lfs.*`, and `safe.directory` while
 * disabling repo hooks (both hooksPath and config hooks) and setting `GIT_OPTIONAL_LOCKS=0` on
 * read-only probes by default (R085, R091, R160, R163).
 */
export function gitTryTextUserWorktree(
  cwd: string,
  args: string[],
  options: {
    allowHooks?: boolean;
    allowOptionalLocks?: boolean;
    objectDirectory?: string;
    extraFlags?: string[];
    keepExternalFilters?: boolean;
  } = {},
): GitRunResult {
  const gitBin = resolveGitBinaryStrict();
  if (!gitBin) {
    return { ok: false, stdout: '', stderr: 'Git executable not found.', status: -1, error: new GitNotFoundError() };
  }
  const baseEnv = buildUserWorktreeGitEnv(
    options.objectDirectory,
    options.allowOptionalLocks ? { allowOptionalLocks: true } : undefined,
  );
  const driverEnv = buildDisableRepoDriversEnv(cwd, baseEnv, {
    keepExternalFilters: options.keepExternalFilters ?? true,
    allowHooks: Boolean(options.allowHooks),
  });
  const res = spawnSync(
    gitBin,
    [...buildUserWorktreeConfigFlags({ allowHooks: options.allowHooks }), ...(options.extraFlags ?? []), ...args],
    {
      cwd,
      env: driverEnv.ok ? driverEnv.env : baseEnv,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: MAX_GIT_BUFFER,
    },
  );
  return {
    ok: !res.error && res.status === 0,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    status: res.error ? -1 : (res.status ?? -1),
    ...(res.error ? { error: res.error } : {}),
  };
}

/**
 * Executes an explicit opt-in network/transport Git command (e.g. user-initiated `git clone`)
 * while preserving the user's normal system/global credential helpers and URL rewrites (Nav-12),
 * stripping ambient worktree/index overrides and blocking dangerous transport helpers (`ext::`, `fd::` — R206).
 */
export function gitTryTextWithUserTransport(cwd: string, args: string[]): GitRunResult {
  const env = buildUserConfigReadEnv();
  const res = spawnSync(
    resolveGitBinary(),
    [
      '-c',
      'protocol.allow=never',
      '-c',
      'protocol.https.allow=always',
      '-c',
      'protocol.ssh.allow=always',
      '-c',
      'protocol.file.allow=user',
      '-c',
      'safe.bareRepository=explicit',
      ...args,
    ],
    {
      cwd,
      env,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: MAX_GIT_BUFFER,
    },
  );
  return {
    ok: !res.error && res.status === 0,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    status: res.error ? -1 : (res.status ?? -1),
    ...(res.error ? { error: res.error } : {}),
  };
}

/**
 * Asynchronous counterpart of `gitTryTextWithUserTransport` so user-initiated `git clone`
 * never blocks the VS Code extension host event loop.
 */
export function gitTryTextWithUserTransportAsync(cwd: string, args: string[]): Promise<GitRunResult> {
  const env = buildUserConfigReadEnv();
  return new Promise(resolvePromise => {
    const child = spawn(
      resolveGitBinary(),
      [
        '-c',
        'protocol.allow=never',
        '-c',
        'protocol.https.allow=always',
        '-c',
        'protocol.ssh.allow=always',
        '-c',
        'protocol.file.allow=user',
        '-c',
        'safe.bareRepository=explicit',
        ...args,
      ],
      {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    child.stdout?.on('data', (d: Buffer) => stdoutChunks.push(d));
    child.stderr?.on('data', (d: Buffer) => stderrChunks.push(d));
    child.on('error', err => {
      if (settled) return;
      settled = true;
      resolvePromise({
        ok: false,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        status: -1,
        error: err,
      });
    });
    child.on('close', code => {
      if (settled) return;
      settled = true;
      resolvePromise({
        ok: code === 0,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        status: code ?? -1,
      });
    });
  });
}

/**
 * Pure-FS check verifying whether `cwd` itself is the root of a bare Git repository
 * (`HEAD` file + `objects/` directory + `config` declaring `bare = true`, with no `.git` entry).
 * Allows read-only helpers to pass an explicit `--git-dir=<cwd>` while keeping
 * `-c safe.bareRepository=explicit` enabled everywhere to block embedded bare repositories.
 */
export function isBareGitRepo(cwd: string): boolean {
  try {
    if (!cwd || !existsSync(cwd)) return false;
    if (existsSync(join(cwd, '.git'))) return false;
    const headPath = join(cwd, 'HEAD');
    const objPath = join(cwd, 'objects');
    const cfgPath = join(cwd, 'config');
    if (!existsSync(headPath) || !existsSync(objPath) || !existsSync(cfgPath)) return false;
    if (!statSync(headPath).isFile() || !statSync(objPath).isDirectory() || !statSync(cfgPath).isFile()) {
      return false;
    }
    const cfgSt = statSync(cfgPath);
    if (cfgSt.size > 1024 * 1024) return false;
    const cfgText = readFileSync(cfgPath, 'utf8');
    // Match `bare = true` inside the `[core]` section
    let inCore = false;
    for (const rawLine of cfgText.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || line.startsWith(';')) continue;
      if (line.startsWith('[')) {
        inCore = /^\[core\]/i.test(line);
        continue;
      }
      if (inCore && /^bare\s*=\s*true(?:\s|[#;]|$)/i.test(line)) {
        return true;
      }
    }
  } catch {
    // Ignore FS errors
  }
  return false;
}

/**
 * Returns `['--git-dir', cwd]` when `cwd` is an explicitly verified bare Git repository root,
 * or `[]` for standard working-tree repositories (preserving `-c safe.bareRepository=explicit`).
 */
export function buildBareGitDirPrefix(cwd: string): string[] {
  return isBareGitRepo(cwd) ? ['--git-dir', resolve(cwd)] : [];
}

export function getGitTopLevel(cwd: string): string | null {
  const res = gitTryText(cwd, ['rev-parse', '--show-toplevel']);
  return res.ok && res.stdout.trim() ? res.stdout.trim() : null;
}

/**
 * Resolves the canonical Git repository root for BOTH working-tree checkouts (`--show-toplevel`)
 * and verified bare repositories (`isBareGitRepo`), returning `null` for non-repositories.
 * Callers requiring an actual working tree MUST continue using `getGitTopLevel`.
 */
export function resolveGitRepoRoot(cwd: string): string | null {
  if (isBareGitRepo(cwd)) {
    return resolve(cwd);
  }
  return getGitTopLevel(cwd);
}

export function getObjectFormat(cwd: string): 'sha1' | 'sha256' {
  const dirs = resolveGitDirFast(cwd);
  const cacheKey = canonicalizeFsPath(dirs?.commonDir ?? cwd);
  const cached = getBoundedCacheEntry(objectFormatCache, cacheKey);
  if (cached) return cached;
  const res = gitTryText(cwd, ['rev-parse', '--show-object-format']);
  const fmt: 'sha1' | 'sha256' = res.ok && res.stdout.trim() === 'sha256' ? 'sha256' : 'sha1';
  if (res.ok) {
    setBoundedCacheEntry(objectFormatCache, cacheKey, fmt, 256);
  }
  return fmt;
}

export function emptyTreeOid(format: 'sha1' | 'sha256'): string {
  return format === 'sha256'
    ? '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321'
    : '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
}

export function emptyBlobOid(format: 'sha1' | 'sha256'): string {
  return createHash(format).update('blob 0\0').digest('hex');
}

export function resolveCommit(cwd: string, ref: string): string | null {
  if (!isSafeGitRefInput(ref)) return null;
  const res = gitTryText(cwd, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]);
  return res.ok ? res.stdout.trim() : null;
}

/**
 * Pure-FS Git directory resolver handling standard `.git/` directories, linked worktree `.git` files,
 * AND verified bare repository roots without spawning `git.exe`.
 */
export function resolveGitDirFast(
  cwd: string,
): { gitDir: string; commonDir: string; isBare: boolean } | null {
  try {
    const dotGit = join(cwd, '.git');
    if (existsSync(dotGit)) {
      const st = statSync(dotGit);
      if (st.isDirectory()) {
        return { gitDir: dotGit, commonDir: dotGit, isBare: false };
      }
      if (st.isFile()) {
        const raw = readFileSync(dotGit, 'utf8').trim();
        const match = /^gitdir:\s*(.+)$/i.exec(raw);
        if (!match) return null;
        const gitDir = resolve(cwd, match[1].trim());
        if (!existsSync(gitDir)) return null;
        const commonFile = join(gitDir, 'commondir');
        const commonDir = existsSync(commonFile)
          ? resolve(gitDir, readFileSync(commonFile, 'utf8').trim())
          : gitDir;
        return { gitDir, commonDir, isBare: false };
      }
    } else if (isBareGitRepo(cwd)) {
      const absBare = resolve(cwd);
      return { gitDir: absBare, commonDir: absBare, isBare: true };
    }
  } catch {
    // Ignore FS error
  }
  return null;
}

function lookupRefInDirsFast(gitDir: string, commonDir: string, refName: string): string | null {
  if (!refName || refName.includes('..')) return null;
  const parts = refName.split('/');
  for (const dir of gitDir === commonDir ? [gitDir] : [gitDir, commonDir]) {
    const refPath = join(dir, ...parts);
    if (existsSync(refPath)) {
      const sha = readFileSync(refPath, 'utf8').trim();
      if (/^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(sha)) {
        return sha.toLowerCase();
      }
    }
  }
  const packedPath = join(commonDir, 'packed-refs');
  if (existsSync(packedPath)) {
    const packed = readFileSync(packedPath, 'utf8');
    for (const line of packed.split(/\r?\n/)) {
      if (!line || line.startsWith('#') || line.startsWith('^')) continue;
      const space = line.indexOf(' ');
      if (space <= 0) continue;
      if (line.slice(space + 1).trim() === refName) {
        const sha = line.slice(0, space).trim();
        if (/^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(sha)) {
          return sha.toLowerCase();
        }
      }
    }
  }
  return null;
}

/**
 * Pure-FS ref resolver for branch/full ref names (checks loose refs & packed-refs in ~0.1ms, 0 Git calls).
 * Returns `null` without spawning Git if the ref cannot be resolved purely from disk.
 */
export function resolveRefFast(cwd: string, ref: string): string | null {
  if (!isSafeGitRefInput(ref)) return null;
  try {
    if (/^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(ref)) return ref.toLowerCase();
    const dirs = resolveGitDirFast(cwd);
    if (!dirs) return null;
    if (ref === 'HEAD') {
      const headPath = join(dirs.gitDir, 'HEAD');
      if (!existsSync(headPath)) return null;
      const headRaw = readFileSync(headPath, 'utf8').trim();
      if (/^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(headRaw)) return headRaw.toLowerCase();
      if (headRaw.startsWith('ref: ')) {
        return lookupRefInDirsFast(dirs.gitDir, dirs.commonDir, headRaw.slice(5).trim());
      }
      return null;
    }
    const candidates = ref.startsWith('refs/')
      ? [ref]
      : [`refs/heads/${ref}`, `refs/remotes/${ref}`, `refs/tags/${ref}`, ref];
    for (const cand of candidates) {
      const found = lookupRefInDirsFast(dirs.gitDir, dirs.commonDir, cand);
      if (found) return found;
    }
  } catch {
    // Ignore FS error
  }
  return null;
}

/**
 * Pure-FS current branch name lookup (0 Git spawns). Returns `null` on detached HEAD,
 * unborn/missing HEAD, or Git 2.45+ reftable placeholder (`refs/heads/.invalid`).
 */
export function resolveHeadBranchFast(cwd: string): string | null {
  try {
    const dirs = resolveGitDirFast(cwd);
    if (!dirs) return null;
    const headPath = join(dirs.gitDir, 'HEAD');
    if (!existsSync(headPath)) return null;
    const headRaw = readFileSync(headPath, 'utf8').trim();
    if (!headRaw.startsWith('ref: refs/heads/')) return null;
    const branch = headRaw.slice('ref: refs/heads/'.length).trim();
    if (!branch || branch === '.invalid') return null;
    return branch;
  } catch {
    return null;
  }
}

/**
 * Pure-FS mtime/size signature for `packed-refs`, `shallow`, and Git 2.45+ `reftable/tables.list` metadata (0 Git spawns).
 */
export function getGitMetaRefsSigFast(cwd: string): string {
  try {
    const dirs = resolveGitDirFast(cwd);
    if (!dirs) return '';
    const statTag = (p: string): string => {
      try {
        const st = statSync(p);
        return `${Math.trunc(st.mtimeMs)}:${st.size}`;
      } catch {
        return '0';
      }
    };
    return `${statTag(join(dirs.commonDir, 'packed-refs'))}|${statTag(join(dirs.commonDir, 'shallow'))}|${statTag(join(dirs.commonDir, 'reftable', 'tables.list'))}`;
  } catch {
    return '';
  }
}

/**
 * Fast-path HEAD commit resolution by reading `.git/HEAD`, loose ref files, and `.git/packed-refs`
 * directly (~0.1ms) instead of spawning `git.exe`. Falls back to `resolveCommit(cwd, 'HEAD')` if needed.
 */
export function resolveHeadFast(cwd: string): string | null {
  const fast = resolveRefFast(cwd, 'HEAD');
  if (fast) return fast;
  return resolveCommit(cwd, 'HEAD');
}

export function resolveMergeBase(
  cwd: string,
  targetCommit: string,
  headCommit: string,
): { bases: string[]; unique: string | null } {
  if (!isSafeGitRefInput(targetCommit) || !isSafeGitRefInput(headCommit)) {
    return { bases: [], unique: null };
  }
  const res = gitTryText(cwd, ['merge-base', '--all', '--end-of-options', targetCommit, headCommit]);
  if (!res.ok) return { bases: [], unique: null };
  const bases = res.stdout
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean);
  return { bases, unique: bases.length === 1 ? bases[0] : null };
}

export function hasLocalObject(cwd: string, oid: string, objectDirectory?: string): boolean {
  if (!isSafeGitRefInput(oid)) return false;
  const res = gitTryText(cwd, ['cat-file', '-e', '--end-of-options', oid], objectDirectory);
  return res.ok;
}

export function getObjectType(cwd: string, oid: string, objectDirectory?: string): string | null {
  if (!isSafeGitRefInput(oid)) return null;
  const res = gitTryText(cwd, ['cat-file', '-t', '--end-of-options', oid], objectDirectory);
  return res.ok ? res.stdout.trim() : null;
}

function isMissingPromisorError(stderr: string): boolean {
  return /promisor|could not fetch|missing object|unable to read|bad object/i.test(stderr);
}

function readBlobsBatchChunk(
  cwd: string,
  chunkOids: string[],
  maxBuffer: number,
  objectDirectory?: string,
  alternateObjectDirectories?: string[],
): Map<string, Buffer> {
  const result = new Map<string, Buffer>();
  if (chunkOids.length === 0) return result;

  recordGitSpawn();
  const res = spawnSync(
    resolveGitBinary(),
    [...buildBareGitDirPrefix(cwd), ...buildSafeConfigFlags(), 'cat-file', '--batch'],
    {
    cwd,
    env: buildSafeGitEnv(objectDirectory, alternateObjectDirectories ? { alternateObjectDirectories } : undefined),
    input: Buffer.from(chunkOids.join('\n') + '\n', 'utf8'),
    windowsHide: true,
    maxBuffer,
  });
  if (res.error || res.status !== 0 || !res.stdout) {
    const stderrText = Buffer.isBuffer(res.stderr) ? res.stderr.toString('utf8') : String(res.stderr ?? '');
    if (!res.error && isMissingPromisorError(stderrText) && chunkOids.length > 1) {
      // Partial clone on older Git (<2.44): isolate missing promisor objects instead of aborting the batch (R170)
      for (const oid of chunkOids) {
        if (!isSafeGitRefInput(oid)) continue;
        recordGitSpawn();
        const one = spawnSync(
          resolveGitBinary(),
          [...buildBareGitDirPrefix(cwd), ...buildSafeConfigFlags(), 'cat-file', '--end-of-options', 'blob', oid],
          {
          cwd,
          env: buildSafeGitEnv(objectDirectory, alternateObjectDirectories ? { alternateObjectDirectories } : undefined),
          windowsHide: true,
          maxBuffer,
        });
        if (!one.error && one.status === 0 && one.stdout) {
          result.set(oid, Buffer.isBuffer(one.stdout) ? one.stdout : Buffer.from(one.stdout));
        }
      }
      return result;
    }
    throw new Error(
      `git cat-file --batch failed (status ${res.status ?? -1}): ${(res.error?.message ?? stderrText) || 'unknown error'}`,
    );
  }

  const buf = Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout);
  let offset = 0;
  while (offset < buf.length) {
    const nl = buf.indexOf(0x0a, offset);
    if (nl < 0) break;
    const header = buf.subarray(offset, nl).toString('utf8').replace(/\r$/, '');
    offset = nl + 1;
    if (!header || header.endsWith(' missing')) continue;

    const parts = header.split(' ');
    if (parts.length < 3) continue;
    const [oid, type, sizeStr] = parts;
    const size = Number(sizeStr);
    if (!Number.isFinite(size) || size < 0 || offset + size > buf.length) break;

    if (type === 'blob') {
      result.set(oid, Buffer.from(buf.subarray(offset, offset + size)));
    }
    offset += size;
    if (offset < buf.length && buf[offset] === 0x0a) offset++;
  }
  return result;
}

/**
 * Checks object existence & types in a SINGLE `git cat-file --batch-check` call (used by index, discovery & batch readers).
 * Accepts raw OIDs OR rev/tree specs like `<commit>:<path>` and returns a Map keyed by the INPUT spec -> `{ oid, type, size }`.
 */
export function checkObjectsBatch(
  cwd: string,
  specs: Iterable<string>,
  objectDirectory?: string,
  alternateObjectDirectories?: string[],
): Map<string, { oid: string; type: string; size: number }> {
  const unique = [...new Set([...specs].filter(o => isSafeGitRefInput(o) && !/^0+$/.test(o)))];
  const out = new Map<string, { oid: string; type: string; size: number }>();
  if (unique.length === 0) return out;

  const extra = alternateObjectDirectories ? { alternateObjectDirectories } : undefined;
  recordGitSpawn();
  const checkRes = spawnSync(
    resolveGitBinary(),
    [
      ...buildBareGitDirPrefix(cwd),
      ...buildSafeConfigFlags(),
      'cat-file',
      '--batch-check=%(objectname) %(objecttype) %(objectsize)',
    ],
    {
      cwd,
      env: buildSafeGitEnv(objectDirectory, extra),
      input: Buffer.from(unique.join('\n') + '\n', 'utf8'),
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: MAX_GIT_BUFFER,
    },
  );

  if (checkRes.error || checkRes.status !== 0) {
    const stderrText = checkRes.stderr ?? '';
    if (!checkRes.error && isMissingPromisorError(stderrText)) {
      // Partial clone fallback for Git <2.44 where batch-check aborts on missing promisor objects (R170)
      for (const spec of unique) {
        recordGitSpawn();
        const one = spawnSync(
          resolveGitBinary(),
          [
            ...buildBareGitDirPrefix(cwd),
            ...buildSafeConfigFlags(),
            'cat-file',
            '--batch-check=%(objectname) %(objecttype) %(objectsize)',
          ],
          {
            cwd,
            env: buildSafeGitEnv(objectDirectory, extra),
            input: Buffer.from(spec + '\n', 'utf8'),
            encoding: 'utf8',
            windowsHide: true,
            maxBuffer: 1024 * 1024,
          },
        );
        if (!one.error && one.status === 0 && one.stdout) {
          const line = one.stdout.trim();
          if (line && !line.endsWith(' missing')) {
            const parts = line.split(' ');
            if (parts.length >= 3) {
              const size = Number(parts[2]);
              if (Number.isFinite(size) && size >= 0) {
                out.set(spec, { oid: parts[0], type: parts[1], size });
              }
            }
          }
        }
      }
      return out;
    }
    throw new Error(
      `git cat-file --batch-check failed (status ${checkRes.status ?? -1}): ${(checkRes.error?.message ?? stderrText) || 'unknown error'}`,
    );
  }

  const lines = (checkRes.stdout ?? '').split(/\r?\n/);
  for (let i = 0; i < unique.length && i < lines.length; i++) {
    const line = lines[i];
    if (!line || line.endsWith(' missing')) continue;
    const parts = line.split(' ');
    if (parts.length < 3) continue;
    const [oid, type, sizeStr] = parts;
    const size = Number(sizeStr);
    if (!Number.isFinite(size) || size < 0) continue;
    out.set(unique[i], { oid, type, size });
  }
  return out;
}

/**
 * Reads many Git blobs in bounded `git cat-file --batch` chunks (binary-safe, per G19).
 * Uses `--batch-check` first to partition requests into safe byte chunks and throws on Git tool failures
 * instead of silently returning an empty map that disguises readable objects as missing.
 */
export function readBlobsBatch(
  cwd: string,
  oids: Iterable<string>,
  objectDirectory?: string,
  alternateObjectDirectories?: string[],
): Map<string, Buffer> {
  const unique = [...new Set([...oids].filter(o => isSafeGitRefInput(o) && !/^0+$/.test(o)))];
  const result = new Map<string, Buffer>();
  if (unique.length === 0) return result;

  const metaMap = checkObjectsBatch(cwd, unique, objectDirectory, alternateObjectDirectories);

  const chunks: Array<{ oids: string[]; bytes: number }> = [];
  let curOids: string[] = [];
  let curBytes = 0;

  for (const [oid, meta] of metaMap.entries()) {
    if (meta.type !== 'blob') continue;
    const entryBytes = meta.size + 128;

    if (curOids.length > 0 && curBytes + entryBytes > BLOB_BATCH_CHUNK_BYTES) {
      chunks.push({ oids: curOids, bytes: curBytes });
      curOids = [];
      curBytes = 0;
    }
    curOids.push(oid);
    curBytes += entryBytes;
    if (curBytes >= BLOB_BATCH_CHUNK_BYTES) {
      chunks.push({ oids: curOids, bytes: curBytes });
      curOids = [];
      curBytes = 0;
    }
  }
  if (curOids.length > 0) {
    chunks.push({ oids: curOids, bytes: curBytes });
  }

  for (const chunk of chunks) {
    const maxBuf = Math.max(128 * 1024 * 1024, chunk.bytes + 1024 * 1024);
    const partial = readBlobsBatchChunk(
      cwd,
      chunk.oids,
      maxBuf,
      objectDirectory,
      alternateObjectDirectories,
    );
    for (const [oid, bytes] of partial) {
      result.set(oid, bytes);
    }
  }
  return result;
}

export function readBlobBytes(
  cwd: string,
  oid: string,
  objectDirectory?: string,
  alternateObjectDirectories?: string[],
): Buffer | null {
  return readBlobsBatch(cwd, [oid], objectDirectory, alternateObjectDirectories).get(oid) ?? null;
}

export function readTreeEntry(
  cwd: string,
  commitOrTree: string,
  repoPath: string,
): { mode: string; type: string; oid: string; path: string } | null {
  if (!isSafeGitRefInput(commitOrTree) || !repoPath || repoPath.includes('\0')) return null;
  const res = gitTryText(cwd, [
    '--literal-pathspecs',
    'ls-tree',
    '-z',
    '--full-tree',
    '--end-of-options',
    commitOrTree,
    '--',
    repoPath,
  ]);
  if (!res.ok || !res.stdout) return null;
  const entry = res.stdout.split('\0').filter(Boolean)[0];
  if (!entry) return null;
  const tab = entry.indexOf('\t');
  if (tab < 0) return null;
  const meta = entry.slice(0, tab).split(' ');
  const path = entry.slice(tab + 1);
  if (meta.length < 3 || path !== repoPath) return null;
  return { mode: meta[0], type: meta[1], oid: meta[2], path };
}

export function listTreePaths(
  cwd: string,
  commitOrTree: string,
  dirPrefix?: string,
): Array<{ mode: string; type: string; oid: string; path: string }> {
  if (!isSafeGitRefInput(commitOrTree)) return [];
  const args = ['--literal-pathspecs', 'ls-tree', '-r', '-z', '--full-tree', '--end-of-options', commitOrTree];
  if (dirPrefix) args.push('--', dirPrefix);
  const res = gitTryText(cwd, args);
  if (!res.ok || !res.stdout) return [];
  const entries: Array<{ mode: string; type: string; oid: string; path: string }> = [];
  for (const raw of res.stdout.split('\0')) {
    if (!raw) continue;
    const tab = raw.indexOf('\t');
    if (tab < 0) continue;
    const [mode, type, oid] = raw.slice(0, tab).split(' ');
    entries.push({ mode, type, oid, path: raw.slice(tab + 1) });
  }
  return entries;
}

export function listTreePathsStrict(
  cwd: string,
  commitOrTree: string,
  dirPrefix?: string,
): { ok: boolean; entries: Array<{ mode: string; type: string; oid: string; path: string }> } {
  if (!isSafeGitRefInput(commitOrTree)) return { ok: false, entries: [] };
  const args = ['--literal-pathspecs', 'ls-tree', '-r', '-z', '--full-tree', '--end-of-options', commitOrTree];
  if (dirPrefix) args.push('--', dirPrefix);
  const res = gitTryText(cwd, args);
  if (!res.ok) return { ok: false, entries: [] };
  const entries: Array<{ mode: string; type: string; oid: string; path: string }> = [];
  for (const raw of res.stdout.split('\0')) {
    if (!raw) continue;
    const tab = raw.indexOf('\t');
    if (tab < 0) continue;
    const [mode, type, oid] = raw.slice(0, tab).split(' ');
    entries.push({ mode, type, oid, path: raw.slice(tab + 1) });
  }
  return { ok: true, entries };
}

export function decodeStrictUtf8Text(bytes: Buffer): { isText: boolean; text?: string; lines?: string[] } {
  if (bytes.includes(0)) return { isText: false };
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    return { isText: true, text, lines: splitGitTextLines(text) };
  } catch {
    return { isText: false };
  }
}

export interface CleanHashOptions {
  /**
   * When true, allows executing external `filter.<driver>.clean`/`process` commands from `.git/config`
   * (only for explicitly trusted workspaces or CLI `--trust-filters`). Defaults to `false`, which still
   * honors safe built-in Git EOL conversion (`core.autocrlf`, `.gitattributes` `text`/`eol`) (R136, R160).
   */
  allowExternalFilters?: boolean;
  /** When true, skips all filters including EOL conversion (`git hash-object --no-filters`). */
  noFilters?: boolean;
}

/**
 * Applies Git clean normalization (respecting user `core.autocrlf`/`core.eol` via Profile B while
 * neutralizing repo-defined external clean filters unless `allowExternalFilters: true`) in a private
 * temporary object directory so returned OID and byte buffer ALWAYS agree byte-for-byte without
 * touching `.git/objects` or crashing on Windows read-only loose objects (R136, R160, R-WIN-EPERM).
 */
export function hashWorkingBytesClean(
  cwd: string,
  repoPath: string,
  rawBytes: Buffer,
  writeToObjectDir?: string,
  options: CleanHashOptions = {},
): { oid: string; bytes: Buffer } {
  const tempObjDir = writeToObjectDir ? undefined : mkdtempSync(join(tmpdir(), 'newview-obj-'));
  const targetObjDir = writeToObjectDir ?? tempObjDir!;
  try {
    const baseEnv = buildUserWorktreeGitEnv(targetObjDir);
    const keepExternalFilters = Boolean(options.noFilters || options.allowExternalFilters);
    const driverEnv = buildDisableRepoDriversEnv(cwd, baseEnv, { keepExternalFilters });
    if (!driverEnv.ok && !keepExternalFilters) {
      throw new Error(
        `Refusing to hash working bytes for ${repoPath}: unable to verify repository filter configuration (${driverEnv.error ?? 'git config failed'}).`,
      );
    }
    const configFlags = buildUserWorktreeConfigFlags();
    const hashArgs = options.noFilters
      ? ['hash-object', '-w', '--no-filters', '--stdin']
      : ['hash-object', '-w', '--stdin', `--path=${repoPath}`];
    recordGitSpawn();
    const res = spawnSync(resolveGitBinary(), [...configFlags, ...hashArgs], {
      cwd,
      env: driverEnv.ok ? driverEnv.env : baseEnv,
      input: rawBytes,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: MAX_GIT_BUFFER,
    });
    if (res.error || res.status !== 0) {
      throw new Error(`git hash-object failed for ${repoPath}: ${res.error?.message ?? res.stderr}`);
    }
    const oid = res.stdout.trim();
    const cleanBytes = readBlobBytes(cwd, oid, targetObjDir);
    if (!cleanBytes) {
      throw new Error(`Unable to read cleaned Git blob ${oid} for ${repoPath}`);
    }
    return { oid, bytes: cleanBytes };
  } finally {
    if (tempObjDir) safeRemoveTempDir(tempObjDir);
  }
}

export interface WorkingCleanFastResult {
  status: 'clean' | 'uncertain';
  bytes?: Buffer;
  method?: 'identity' | 'crlf-to-lf' | 'git-hash-object';
  reason?: string;
}

function isAttrSpecified(val: string | undefined): boolean {
  return Boolean(val && val !== 'unspecified' && val !== 'unset');
}

function parseCheckAttrZ(stdout: string): Map<string, string> {
  const attrs = new Map<string, string>();
  const parts = stdout.split('\0');
  for (let i = 0; i + 2 < parts.length; i += 3) {
    const attrName = parts[i + 1];
    const attrVal = parts[i + 2];
    if (attrName) attrs.set(attrName, attrVal);
  }
  return attrs;
}

function hasLoneCrOrBinaryBytes(buf: Buffer): boolean {
  const checkLen = Math.min(buf.length, 8192);
  for (let i = 0; i < checkLen; i++) {
    const b = buf[i];
    if (b === 0x00) return true;
  }
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0d && (i + 1 >= buf.length || buf[i + 1] !== 0x0a)) {
      return true;
    }
  }
  return false;
}

function stripCrlfToLf(buf: Buffer): Buffer {
  const out = Buffer.allocUnsafe(buf.length);
  let w = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0d && i + 1 < buf.length && buf[i + 1] === 0x0a) {
      continue;
    }
    out[w++] = buf[i];
  }
  return out.subarray(0, w);
}

/**
 * Attribute-verified working-tree clean-bytes fast path (`G01`, `D03`, `R1-C3`, `R2-A4`).
 *
 * - Never runs Profile B with repository `core.attributesfile` when `isTrusted === false`
 *   (prevents untrusted SMB/NTLMv2/DoS leaks via `.git/config`).
 * - Honors `D03`: when a repository clean/process filter applies and `allowExternalFilters` is false,
 *   fails closed with `{ status: 'uncertain', reason: 'external-filter-untrusted' }` instead of
 *   silently returning unfiltered bytes.
 * - Avoids `git hash-object` + temp object directories whenever `git check-attr` proves identity
 *   (in a single `check-attr` spawn when `rawBuf` has no CR) or pure CRLF->LF conversion (supporting
 *   `headBytes === null` for live edited editor buffers).
 */
export function resolveWorkingCleanBytesFast(
  cwd: string,
  relPath: string,
  rawBuf: Buffer,
  headBytes: Buffer | null,
  options: { isTrusted: boolean; allowExternalFilters?: boolean },
): WorkingCleanFastResult {
  const gitBin = resolveGitBinaryStrict();
  if (!gitBin) {
    return { status: 'uncertain', reason: 'git-not-found' };
  }

  const hasCr = rawBuf.includes(0x0d);

  // Restricted Mode: NEVER run Profile B allowing repo-local `core.attributesfile`!
  if (!options.isTrusted) {
    recordGitSpawn();
    const res = spawnSync(
      gitBin,
      [
        ...buildSafeConfigFlags(),
        'check-attr',
        '-z',
        'text',
        'eol',
        'crlf',
        'ident',
        'filter',
        'working-tree-encoding',
        '--',
        relPath,
      ],
      {
        cwd,
        env: buildSafeGitEnv(),
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      },
    );
    if (res.error || res.status !== 0) {
      return { status: 'uncertain', reason: 'untrusted-check-attr-failed' };
    }
    const attrs = parseCheckAttrZ(res.stdout ?? '');
    if (
      isAttrSpecified(attrs.get('filter')) ||
      isAttrSpecified(attrs.get('ident')) ||
      isAttrSpecified(attrs.get('working-tree-encoding'))
    ) {
      return { status: 'uncertain', reason: 'untrusted-transform-attr' };
    }
    if (!hasCr) {
      return { status: 'clean', bytes: rawBuf, method: 'identity' };
    }
    if (headBytes !== null && rawBuf.equals(headBytes)) {
      return { status: 'clean', bytes: rawBuf, method: 'identity' };
    }
    if (
      headBytes !== null &&
      !headBytes.includes(0x0d) &&
      attrs.get('text') !== 'unset' &&
      !rawBuf.includes(0x00)
    ) {
      return { status: 'clean', bytes: stripCrlfToLf(rawBuf), method: 'crlf-to-lf' };
    }
    return { status: 'uncertain', reason: 'untrusted-crlf-normalization' };
  }

  // Trusted Mode: query effective attributes once under Profile B (hooks disabled, filters not executed).
  const baseEnv = buildUserWorktreeGitEnv();
  recordGitSpawn();
  const attrRes = spawnSync(
    gitBin,
    [
      ...buildUserWorktreeConfigFlags(),
      'check-attr',
      '-z',
      'text',
      'eol',
      'crlf',
      'ident',
      'filter',
      'working-tree-encoding',
      '--',
      relPath,
    ],
    {
      cwd,
      env: baseEnv,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    },
  );
  if (attrRes.error || attrRes.status !== 0) {
    return { status: 'uncertain', reason: 'check-attr-failed' };
  }

  const attrs = parseCheckAttrZ(attrRes.stdout ?? '');
  const filterAttr = attrs.get('filter');
  const identAttr = attrs.get('ident');
  const encodingAttr = attrs.get('working-tree-encoding');
  const textAttr = attrs.get('text') ?? 'unspecified';
  const eolAttr = attrs.get('eol') ?? 'unspecified';
  const crlfAttr = attrs.get('crlf') ?? 'unspecified';

  // D03: check active clean/process filters BEFORE attempting fast path or silent neutralization
  if (isAttrSpecified(filterAttr)) {
    const inspected = inspectRepoExternalDrivers(cwd);
    if (!inspected.ok) {
      return { status: 'uncertain', reason: 'driver-inspection-failed' };
    }
    const driverActive = inspected.filterDrivers.includes(filterAttr!) && inspected.hasExternalCleanFilter;
    if (driverActive && !options.allowExternalFilters) {
      return { status: 'uncertain', reason: 'external-filter-untrusted' };
    }
    try {
      const hashed = hashWorkingBytesClean(cwd, relPath, rawBuf, undefined, {
        allowExternalFilters: Boolean(options.allowExternalFilters),
      });
      return { status: 'clean', bytes: hashed.bytes, method: 'git-hash-object' };
    } catch {
      return { status: 'uncertain', reason: 'hash-object-failed' };
    }
  }

  // Non-trivial ident or working-tree-encoding always delegates to Git's clean pipeline
  if (isAttrSpecified(identAttr) || isAttrSpecified(encodingAttr)) {
    try {
      const hashed = hashWorkingBytesClean(cwd, relPath, rawBuf, undefined, {
        allowExternalFilters: Boolean(options.allowExternalFilters),
      });
      return { status: 'clean', bytes: hashed.bytes, method: 'git-hash-object' };
    } catch {
      return { status: 'uncertain', reason: 'hash-object-failed' };
    }
  }

  // Fast Path 1: No CR byte (`0x0d`) in `rawBuf` and no filter/ident/encoding -> guaranteed identity in 1 check-attr!
  if (!hasCr) {
    return { status: 'clean', bytes: rawBuf, method: 'identity' };
  }

  // Fast Path 2: Explicit binary / `-text` / `-crlf` -> identity
  if (textAttr === 'unset' || (textAttr === 'unspecified' && crlfAttr === 'unset')) {
    return { status: 'clean', bytes: rawBuf, method: 'identity' };
  }

  // Fast Path 3: Explicit text / eol=lf / eol=crlf / crlf=set|input -> pure CRLF->LF in clean direction
  const explicitTextClean =
    eolAttr === 'lf' ||
    eolAttr === 'crlf' ||
    textAttr === 'set' ||
    (textAttr === 'unspecified' && (crlfAttr === 'set' || crlfAttr === 'input'));

  // Query core.autocrlf + core.safecrlf ONLY when needed (CR present and not explicit -text)
  recordGitSpawn();
  const cfgRes = spawnSync(
    gitBin,
    [...buildUserWorktreeConfigFlags(), 'config', '--includes', '--get-regexp', '^core\\.(autocrlf|safecrlf)$'],
    {
      cwd,
      env: baseEnv,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 256 * 1024,
    },
  );
  let autoCrlf = 'false';
  let safeCrlf = 'false';
  if (!cfgRes.error && cfgRes.status === 0 && cfgRes.stdout) {
    for (const line of cfgRes.stdout.split(/\r?\n/)) {
      const sp = line.indexOf(' ');
      if (sp < 0) continue;
      const k = line.slice(0, sp).toLowerCase();
      const v = line.slice(sp + 1).trim().toLowerCase();
      if (k === 'core.autocrlf') autoCrlf = v;
      if (k === 'core.safecrlf') safeCrlf = v;
    }
  }

  if (safeCrlf === 'true') {
    // safecrlf=true can reject mixed endings; delegate to Git
    try {
      const hashed = hashWorkingBytesClean(cwd, relPath, rawBuf, undefined, {
        allowExternalFilters: Boolean(options.allowExternalFilters),
      });
      return { status: 'clean', bytes: hashed.bytes, method: 'git-hash-object' };
    } catch {
      return { status: 'uncertain', reason: 'safecrlf-rejected' };
    }
  }

  if (explicitTextClean) {
    if (!hasLoneCrOrBinaryBytes(rawBuf)) {
      return { status: 'clean', bytes: stripCrlfToLf(rawBuf), method: 'crlf-to-lf' };
    }
  } else if (textAttr === 'unspecified' && crlfAttr === 'unspecified' && autoCrlf === 'false') {
    return { status: 'clean', bytes: rawBuf, method: 'identity' };
  } else if (
    (textAttr === 'auto' || autoCrlf === 'true' || autoCrlf === 'input') &&
    !hasLoneCrOrBinaryBytes(rawBuf)
  ) {
    // Only apply JS CRLF->LF fast path when buffer is cleanly UTF-8 text (matches Git binary sniff)
    if (decodeStrictUtf8Text(rawBuf).isText) {
      return { status: 'clean', bytes: stripCrlfToLf(rawBuf), method: 'crlf-to-lf' };
    }
  }

  // Fallback to Git's authoritative clean pipeline
  try {
    const hashed = hashWorkingBytesClean(cwd, relPath, rawBuf, undefined, {
      allowExternalFilters: Boolean(options.allowExternalFilters),
    });
    return { status: 'clean', bytes: hashed.bytes, method: 'git-hash-object' };
  } catch {
    return { status: 'uncertain', reason: 'hash-object-failed' };
  }
}

/**
 * Hashes a working-tree entry using clean Git normalization, preserving symlink targets (`120000`)
 * and POSIX executable bits (`100755`) without following symlinks outside the repository.
 */
export function hashWorkingFileClean(
  cwd: string,
  repoPath: string,
  writeToObjectDir?: string,
  options: CleanHashOptions = {},
): { oid: string; bytes: Buffer; mode: FileSide['mode'] } {
  const fullPath = join(cwd, repoPath);
  const st = lstatSync(fullPath);
  if (st.isSymbolicLink()) {
    const target = readlinkSync(fullPath);
    const linkBytes = Buffer.from(target, 'utf8');
    const oid = gitBlobOid(linkBytes, getObjectFormat(cwd));
    return { oid, bytes: linkBytes, mode: '120000' };
  }
  // Per spec/v1/FRAGMENTS.md & G11: Git projects canonical executable bit from the owner execute bit (0o100) only.
  const mode: FileSide['mode'] =
    process.platform !== 'win32' && (st.mode & 0o100) !== 0 ? '100755' : '100644';
  const rawBytes = readFileSync(fullPath);
  const cleaned = hashWorkingBytesClean(cwd, repoPath, rawBytes, writeToObjectDir, options);
  return { ...cleaned, mode };
}

export interface BatchedWorktreeHashEntry {
  oid: string;
  mode: FileSide['mode'];
  /** Present for regular files <= maxBytesToLoadInMemory; omitted for oversized binary/large files (R145). */
  bytes?: Buffer;
  oversized?: boolean;
  error?: string;
}

/**
 * Batches working-tree hashing across many files using a SINGLE `git hash-object -w --stdin-paths`
 * into a shared temporary object directory plus ONE `readBlobsBatch` (instead of 3 spawns + 1 temp dir
 * per file — fixing R139, R144, R145, R171, and R-WIN-EPERM!).
 */
export function hashWorkingFilesBatchClean(
  cwd: string,
  repoPaths: string[],
  targetObjDir: string,
  options: CleanHashOptions & { maxBytesToLoadInMemory?: number } = {},
): Map<string, BatchedWorktreeHashEntry> {
  const results = new Map<string, BatchedWorktreeHashEntry>();
  if (repoPaths.length === 0) return results;

  const maxMemBytes = options.maxBytesToLoadInMemory ?? 12 * 1024 * 1024;
  const format = getObjectFormat(cwd);
  const regularPaths: Array<{ path: string; mode: FileSide['mode']; oversized: boolean }> = [];

  for (const repoPath of repoPaths) {
    if (!repoPath || repoPath.endsWith('/')) continue;
    const fullPath = join(cwd, repoPath);
    let st;
    try {
      st = lstatSync(fullPath);
    } catch (err) {
      results.set(repoPath, {
        oid: '0'.repeat(format === 'sha256' ? 64 : 40),
        mode: '100644',
        error: (err as NodeJS.ErrnoException).code ?? 'ENOENT',
      });
      continue;
    }
    if (st.isDirectory()) {
      // Nested Git repository or untracked directory — never crash with EISDIR (R144)
      continue;
    }
    if (st.isSymbolicLink()) {
      try {
        const target = readlinkSync(fullPath);
        const linkBytes = Buffer.from(target, 'utf8');
        const oid = gitBlobOid(linkBytes, format);
        results.set(repoPath, { oid, bytes: linkBytes, mode: '120000' });
      } catch (err) {
        results.set(repoPath, {
          oid: '0'.repeat(format === 'sha256' ? 64 : 40),
          mode: '120000',
          error: (err as NodeJS.ErrnoException).code ?? 'EIO',
        });
      }
      continue;
    }
    const mode: FileSide['mode'] =
      process.platform !== 'win32' && (st.mode & 0o100) !== 0 ? '100755' : '100644';
    regularPaths.push({ path: repoPath, mode, oversized: st.size > maxMemBytes });
  }

  if (regularPaths.length === 0) return results;

  const baseEnv = buildUserWorktreeGitEnv(targetObjDir);
  const keepExternalFilters = Boolean(options.noFilters || options.allowExternalFilters);
  const driverEnv = buildDisableRepoDriversEnv(cwd, baseEnv, { keepExternalFilters });
  if (!driverEnv.ok && !keepExternalFilters) {
    throw new Error(
      `Refusing to batch-hash working files: unable to verify repository filter configuration (${driverEnv.error ?? 'git config failed'}).`,
    );
  }
  const effectiveEnv = driverEnv.ok ? driverEnv.env : baseEnv;
  const configFlags = buildUserWorktreeConfigFlags();

  // Partition paths containing newlines/quotes/backslashes into individual stdin calls
  const batchable = regularPaths.filter(
    p => !p.path.includes('\n') && !p.path.includes('\r') && !p.path.includes('"') && !p.path.includes('\\'),
  );
  const special = regularPaths.filter(
    p => p.path.includes('\n') || p.path.includes('\r') || p.path.includes('"') || p.path.includes('\\'),
  );

  const oidsToRead: string[] = [];
  const hashedOidByPath = new Map<string, { oid: string; mode: FileSide['mode']; oversized: boolean }>();

  if (batchable.length > 0) {
    const hashArgs = options.noFilters
      ? ['hash-object', '-w', '--no-filters', '--stdin-paths']
      : ['hash-object', '-w', '--stdin-paths'];
    const res = spawnSync(resolveGitBinary(), [...configFlags, ...hashArgs], {
      cwd,
      env: effectiveEnv,
      input: Buffer.from(batchable.map(p => p.path).join('\n') + '\n', 'utf8'),
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: MAX_GIT_BUFFER,
    });
    if (!res.error && res.status === 0 && res.stdout) {
      const oids = res.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      if (oids.length === batchable.length) {
        for (let i = 0; i < batchable.length; i++) {
          const item = batchable[i];
          const oid = oids[i];
          hashedOidByPath.set(item.path, { oid, mode: item.mode, oversized: item.oversized });
          if (!item.oversized) oidsToRead.push(oid);
        }
      } else {
        // Fallback per-file if output length mismatched
        special.push(...batchable);
      }
    } else {
      // Isolate individual unreadable files instead of failing the whole diff (R144)
      special.push(...batchable);
    }
  }

  for (const item of special) {
    try {
      const fullPath = join(cwd, item.path);
      if (item.oversized) {
        const hashArgs = options.noFilters
          ? ['hash-object', '-w', '--no-filters', '--', item.path]
          : ['hash-object', '-w', `--path=${item.path}`, '--', item.path];
        const res = spawnSync(resolveGitBinary(), [...configFlags, ...hashArgs], {
          cwd,
          env: effectiveEnv,
          encoding: 'utf8',
          windowsHide: true,
          maxBuffer: 4 * 1024 * 1024,
        });
        if (!res.error && res.status === 0 && res.stdout.trim()) {
          hashedOidByPath.set(item.path, { oid: res.stdout.trim(), mode: item.mode, oversized: true });
        } else {
          results.set(item.path, {
            oid: '0'.repeat(format === 'sha256' ? 64 : 40),
            mode: item.mode,
            error: 'HASH_FAILED',
          });
        }
      } else {
        // N220: Reuse already-computed `effectiveEnv` and `configFlags`, and batch-read all resulting blobs once below.
        const rawBytes = readFileSync(fullPath);
        const hashArgs = options.noFilters
          ? ['hash-object', '-w', '--no-filters', '--stdin']
          : ['hash-object', '-w', '--stdin', `--path=${item.path}`];
        const res = spawnSync(resolveGitBinary(), [...configFlags, ...hashArgs], {
          cwd,
          env: effectiveEnv,
          input: rawBytes,
          encoding: 'utf8',
          windowsHide: true,
          maxBuffer: MAX_GIT_BUFFER,
        });
        if (!res.error && res.status === 0 && res.stdout.trim()) {
          const oid = res.stdout.trim();
          hashedOidByPath.set(item.path, { oid, mode: item.mode, oversized: false });
          oidsToRead.push(oid);
        } else {
          results.set(item.path, {
            oid: '0'.repeat(format === 'sha256' ? 64 : 40),
            mode: item.mode,
            error: 'HASH_FAILED',
          });
        }
      }
    } catch (err) {
      results.set(item.path, {
        oid: '0'.repeat(format === 'sha256' ? 64 : 40),
        mode: item.mode,
        error: (err as NodeJS.ErrnoException).code ?? 'EIO',
      });
    }
  }

  const blobBytes = oidsToRead.length > 0 ? readBlobsBatch(cwd, oidsToRead, targetObjDir) : new Map<string, Buffer>();
  for (const [repoPath, info] of hashedOidByPath.entries()) {
    if (info.oversized) {
      results.set(repoPath, { oid: info.oid, mode: info.mode, oversized: true });
    } else {
      const bytes = blobBytes.get(info.oid);
      results.set(repoPath, {
        oid: info.oid,
        mode: info.mode,
        ...(bytes ? { bytes } : { error: 'BLOB_UNREADABLE' }),
      });
    }
  }

  return results;
}

/**
 * Computes clean working-tree Git blob OIDs for many paths in ONE `git hash-object --stdin-paths`
 * spawn WITHOUT `-w`, temporary object directories, or blob readback (fixes N201/N040: 200 files
 * in ~40 ms instead of 155 s, with zero Windows temp-dir cleanup races!).
 */
export function hashWorkingFilesOidsClean(
  cwd: string,
  repoPaths: string[],
  options: CleanHashOptions = {},
): Map<string, { oid?: string; error?: string }> {
  const results = new Map<string, { oid?: string; error?: string }>();
  if (repoPaths.length === 0) return results;

  const format = getObjectFormat(cwd);
  const regularPaths: string[] = [];

  for (const repoPath of repoPaths) {
    if (!repoPath || repoPath.endsWith('/')) continue;
    const fullPath = join(cwd, repoPath);
    let st;
    try {
      st = lstatSync(fullPath);
    } catch (err) {
      results.set(repoPath, { error: (err as NodeJS.ErrnoException).code ?? 'ENOENT' });
      continue;
    }
    if (st.isDirectory()) {
      results.set(repoPath, { error: 'EISDIR' });
      continue;
    }
    if (st.isSymbolicLink()) {
      try {
        const target = readlinkSync(fullPath);
        results.set(repoPath, { oid: gitBlobOid(Buffer.from(target, 'utf8'), format) });
      } catch (err) {
        results.set(repoPath, { error: (err as NodeJS.ErrnoException).code ?? 'EIO' });
      }
      continue;
    }
    regularPaths.push(repoPath);
  }

  if (regularPaths.length === 0) return results;

  const baseEnv = buildUserWorktreeGitEnv();
  const keepExternalFilters = Boolean(options.noFilters || options.allowExternalFilters);
  const driverEnv = buildDisableRepoDriversEnv(cwd, baseEnv, { keepExternalFilters });
  if (!driverEnv.ok && !keepExternalFilters) {
    throw new Error(
      `Refusing to hash working files: unable to verify repository filter configuration (${driverEnv.error ?? 'git config failed'}).`,
    );
  }
  const effectiveEnv = driverEnv.ok ? driverEnv.env : baseEnv;
  const configFlags = buildUserWorktreeConfigFlags();

  const batchable = regularPaths.filter(
    p => !p.includes('\n') && !p.includes('\r') && !p.includes('"') && !p.includes('\\'),
  );
  const special = regularPaths.filter(
    p => p.includes('\n') || p.includes('\r') || p.includes('"') || p.includes('\\'),
  );

  if (batchable.length > 0) {
    const hashArgs = options.noFilters
      ? ['hash-object', '--no-filters', '--stdin-paths']
      : ['hash-object', '--stdin-paths'];
    const res = spawnSync(resolveGitBinary(), [...configFlags, ...hashArgs], {
      cwd,
      env: effectiveEnv,
      input: Buffer.from(batchable.join('\n') + '\n', 'utf8'),
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: MAX_GIT_BUFFER,
    });
    if (!res.error && res.status === 0 && res.stdout) {
      const oids = res.stdout
        .split(/\r?\n/)
        .map(s => s.trim())
        .filter(Boolean);
      if (oids.length === batchable.length) {
        for (let i = 0; i < batchable.length; i++) {
          results.set(batchable[i], { oid: oids[i] });
        }
      } else {
        special.push(...batchable);
      }
    } else {
      special.push(...batchable);
    }
  }

  for (const repoPath of special) {
    try {
      const rawBytes = readFileSync(join(cwd, repoPath));
      const hashArgs = options.noFilters
        ? ['hash-object', '--no-filters', '--stdin']
        : ['hash-object', '--stdin', '--path', repoPath];
      const res = spawnSync(resolveGitBinary(), [...configFlags, ...hashArgs], {
        cwd,
        env: effectiveEnv,
        input: rawBytes,
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: MAX_GIT_BUFFER,
      });
      if (!res.error && res.status === 0 && res.stdout.trim()) {
        results.set(repoPath, { oid: res.stdout.trim() });
      } else {
        results.set(repoPath, { error: res.stderr?.trim() || 'hash-object failed' });
      }
    } catch (err) {
      results.set(repoPath, { error: (err as NodeJS.ErrnoException).code ?? 'EIO' });
    }
  }

  return results;
}

export function readStagedBlob(
  cwd: string,
  repoPath: string,
): { mode: string; oid: string; bytes: Buffer } | null {
  const res = gitTryText(cwd, ['--literal-pathspecs', 'ls-files', '--stage', '-z', '--', repoPath]);
  if (!res.ok || !res.stdout) return null;
  for (const entry of res.stdout.split('\0')) {
    if (!entry) continue;
    const tab = entry.indexOf('\t');
    if (tab < 0) continue;
    const entryPath = entry.slice(tab + 1);
    if (entryPath !== repoPath) continue;
    const parts = entry.slice(0, tab).split(' ');
    const [mode, oid, stage] = parts;
    if (stage && stage !== '0') continue;
    const bytes = readBlobBytes(cwd, oid);
    if (!bytes) return null;
    return { mode, oid, bytes };
  }
  return null;
}

export function listUntrackedFiles(cwd: string): string[] {
  const res = gitTryTextUserWorktree(cwd, ['ls-files', '--others', '--exclude-standard', '-z']);
  if (!res.ok || !res.stdout) return [];
  return res.stdout.split('\0').filter(Boolean);
}

export function getRepoRemotes(cwd: string): Array<{ name: string; url: string }> {
  const res = gitTryText(cwd, ['config', '--includes', '-z', '--get-regexp', '^remote\\..*\\.url$']);
  if (!res.ok || !res.stdout) return [];
  const seen = new Set<string>();
  const out: Array<{ name: string; url: string }> = [];
  for (const record of res.stdout.split('\0')) {
    if (!record) continue;
    const nl = record.indexOf('\n');
    if (nl <= 0) continue;
    const key = record.slice(0, nl);
    const url = record.slice(nl + 1).trim();
    const match = /^remote\.(.+)\.url$/i.exec(key);
    if (!match) continue;
    const name = match[1];
    if (!isSafeGitRefInput(name) || seen.has(name) || !url) continue;
    seen.add(name);
    out.push({ name, url });
  }
  return out;
}

export function getCommonGitDir(cwd: string): string {
  const fast = resolveGitDirFast(cwd);
  if (fast?.commonDir) {
    return resolve(fast.commonDir);
  }
  return gitText(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim();
}
