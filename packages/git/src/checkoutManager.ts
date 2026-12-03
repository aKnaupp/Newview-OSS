import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { resolveEnvDir } from '@newview/core';
import {
  canonicalizeFsPath,
  getCommonGitDir,
  gitTryText,
  gitTryTextUserWorktree,
  hashWorkingFilesOidsClean,
  isPartialCloneRepo,
  isSafeGitRefInput,
  listTreePathsStrict,
  resolveCommit,
  resolveGitDirFast,
} from './exec.js';

export interface CheckoutSwitchTarget {
  alias: string;
  cwd: string;
  targetRef: string;
}

export type CheckoutJournalPhase =
  | 'pending'
  | 'stashing'
  | 'stashed'
  | 'switching'
  | 'switched'
  | 'restoring-branch'
  | 'restoring-stash'
  | 'stash-applied'
  | 'stash-dropped'
  | 'restored';

export type CheckoutStashState = 'none' | 'stashing' | 'stashed' | 'restoring' | 'applied' | 'dropped';

export interface CheckoutJournalEntry {
  alias: string;
  cwd: string;
  commonGitDir: string;
  originalBranch: string | null;
  originalHead: string;
  targetRef: string;
  targetHead: string;
  stashOid: string | null;
  stashTag: string | null;
  /** Independent stash lifecycle state so `restoring-branch` never clobbers `applied`/`dropped` (R097). */
  stashState?: CheckoutStashState;
  /** Local files ignored on `originalHead` that became untracked solely because the PR edited `.gitignore` (N209). */
  toleratedPreIgnoredPaths?: string[];
  phase: CheckoutJournalPhase;
}

export interface RecoveryJournal {
  version: 1;
  operationId: string;
  createdAt: string;
  entries: CheckoutJournalEntry[];
}

export interface PreflightIssue {
  alias: string;
  code:
    | 'git.operation-in-progress'
    | 'git.status-failed'
    | 'git.branch-checked-out-elsewhere'
    | 'git.target-unavailable'
    | 'git.partial-clone'
    | 'git.switch-incomplete'
    | 'editor.unsaved-buffers'
    | 'worktree.dirty'
    | 'worktree.assume-unchanged-modified'
    | 'worktree.ignored-collision'
    | 'worktree.nested-repo'
    | 'worktree.locked'
    | 'submodule.dirty'
    | 'journal.already-active'
    | 'journal.corrupted'
    | 'journal.operation-changed'
    | 'branch.moved'
    | 'detached.unreachable-commits'
    | 'stash.missing'
    | 'stash.conflict'
    | 'stash.drop-failed'
    | 'stash.reconcile-required';
  message: string;
  paths?: string[];
  commit?: string;
  staleLockSuspected?: boolean;
}

export type JournalInspectionResult =
  | { status: 'missing' }
  | { status: 'corrupted'; error: string }
  | { status: 'completed' }
  | { status: 'active'; journal: RecoveryJournal };

/**
 * Resolves the per-user recovery journal location, ignoring empty or relative environment variables (R082, R056).
 */
export function defaultRecoveryJournalPath(platform = process.platform, env = process.env): string {
  if (platform === 'win32') {
    const localAppData = resolveEnvDir(env.LOCALAPPDATA, join(homedir(), 'AppData', 'Local'));
    return join(localAppData, 'Newview', 'recovery', 'checkout-journal.json');
  }
  if (platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'Newview', 'recovery', 'checkout-journal.json');
  }
  const stateHome = resolveEnvDir(env.XDG_STATE_HOME, join(homedir(), '.local', 'state'));
  return join(stateHome, 'newview', 'recovery', 'checkout-journal.json');
}

/**
 * Writes the recovery journal durably (`0o700` dir, `0o600` temp file, `fsyncSync`, atomic rename,
 * directory fsync on POSIX, and temp cleanup on error — R082).
 */
function writeJournalAtomically(journalPath: string, journal: RecoveryJournal): void {
  const dir = dirname(journalPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${journalPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  let fd: number | null = null;
  try {
    fd = openSync(tmp, 'wx', 0o600);
    writeFileSync(fd, JSON.stringify(journal, null, 2) + '\n', 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(tmp, journalPath);
    if (process.platform !== 'win32') {
      try {
        const dirFd = openSync(dir, 'r');
        try {
          fsyncSync(dirFd);
        } finally {
          closeSync(dirFd);
        }
      } catch {
        // Best-effort directory fsync
      }
    }
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore
      }
    }
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Ignore
    }
    throw err;
  }
}

export function inspectRecoveryJournal(journalPath = defaultRecoveryJournalPath()): JournalInspectionResult {
  if (!existsSync(journalPath)) return { status: 'missing' };
  try {
    const parsed = JSON.parse(readFileSync(journalPath, 'utf8')) as Partial<RecoveryJournal>;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.version !== 1 ||
      typeof parsed.operationId !== 'string' ||
      !parsed.operationId ||
      !Array.isArray(parsed.entries)
    ) {
      return {
        status: 'corrupted',
        error: `Recovery journal "${journalPath}" has an unrecognized or malformed format.`,
      };
    }
    const valid = parsed as RecoveryJournal;
    if (valid.entries.some(e => e.phase !== 'restored')) {
      return { status: 'active', journal: valid };
    }
    return { status: 'completed' };
  } catch (err) {
    return {
      status: 'corrupted',
      error: `Recovery journal "${journalPath}" could not be parsed (${(err as Error).message}).`,
    };
  }
}

export function loadPendingRecoveryJournal(journalPath = defaultRecoveryJournalPath()): RecoveryJournal | null {
  const inspected = inspectRecoveryJournal(journalPath);
  return inspected.status === 'active' ? inspected.journal : null;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

interface LockPayload {
  pid: number;
  operationId: string;
  startedAt: string;
  heartbeatAt: string;
  hostToken: string;
}

interface ExclusiveLockHandle {
  release: () => void;
  touchHeartbeat: () => void;
}

type LockAttemptResult =
  | { ok: true; handle: ExclusiveLockHandle }
  | {
      ok: false;
      ownerPid: number;
      operationId?: string;
      startedAt?: string;
      heartbeatAt?: string;
      staleSuspected: boolean;
    };

const HOST_LOCK_TOKEN = `${process.pid}-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
const LOCK_STALE_HINT_AGE_MS = 10 * 60 * 1000; // Advisory threshold for UI takeover prompt; never auto-reclaims a live PID (R083, N042, N207)
const EMPTY_LOCK_STALE_MS = 30 * 1000;

function formatPathPreview(paths: string[], limit = 10): string {
  if (paths.length <= limit) return paths.join(', ');
  return `${paths.slice(0, limit).join(', ')} (+${paths.length - limit} more)`;
}

function formatLockedMessage(
  scope: string,
  lock: Extract<LockAttemptResult, { ok: false }>,
): string {
  const details: string[] = [];
  if (lock.ownerPid > 0) details.push(`PID ${lock.ownerPid}`);
  if (lock.operationId) details.push(`operation ${lock.operationId}`);
  const ageRef = lock.heartbeatAt ?? lock.startedAt;
  if (ageRef) {
    const mins = Math.max(0, Math.round((Date.now() - Date.parse(ageRef)) / 60_000));
    details.push(`last heartbeat ${mins}m ago`);
  }
  const suffix = details.length > 0 ? ` (${details.join(', ')})` : '';
  return lock.staleSuspected
    ? `${scope} appears locked by an orphaned/stalled process${suffix}. Confirm lock takeover if no other operation is active.`
    : `${scope} is locked by another Newview operation${suffix}.`;
}

/**
 * Acquires an exclusive file lock with live heartbeat updates, explicit user-confirmed takeover
 * for live/PID-reused locks (NEVER auto-reclaiming a live PID — R083, N042, N207),
 * and atomic rename-then-verify + `linkSync` restoration to prevent TOCTOU races (R084).
 */
function acquireExclusiveLock(
  lockFile: string,
  operationId: string,
  options?: { forceTakeOver?: boolean },
): LockAttemptResult {
  mkdirSync(dirname(lockFile), { recursive: true, mode: 0o700 });
  const nowIso = new Date().toISOString();
  const payload: LockPayload = {
    pid: process.pid,
    operationId,
    startedAt: nowIso,
    heartbeatAt: nowIso,
    hostToken: HOST_LOCK_TOKEN,
  };

  let lastContention: Extract<LockAttemptResult, { ok: false }> = {
    ok: false,
    ownerPid: 0,
    staleSuspected: false,
  };

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(lockFile, JSON.stringify(payload) + '\n', { flag: 'wx', mode: 0o600 });
      const touchHeartbeat = () => {
        try {
          if (!existsSync(lockFile)) return;
          const existing = JSON.parse(readFileSync(lockFile, 'utf8')) as Partial<LockPayload>;
          if (
            existing.operationId === operationId &&
            existing.pid === process.pid &&
            existing.hostToken === HOST_LOCK_TOKEN
          ) {
            payload.heartbeatAt = new Date().toISOString();
            const tmp = `${lockFile}.hb.${process.pid}.${randomBytes(3).toString('hex')}`;
            writeFileSync(tmp, JSON.stringify(payload) + '\n', { flag: 'wx', mode: 0o600 });
            try {
              renameSync(tmp, lockFile);
            } catch {
              rmSync(tmp, { force: true });
            }
          }
        } catch {
          // Best-effort heartbeat refresh
        }
      };
      const release = () => {
        try {
          if (existsSync(lockFile)) {
            const existing = JSON.parse(readFileSync(lockFile, 'utf8')) as Partial<LockPayload>;
            if (
              existing.operationId === operationId &&
              existing.pid === process.pid &&
              existing.hostToken === HOST_LOCK_TOKEN
            ) {
              rmSync(lockFile, { force: true });
            }
          }
        } catch {
          // Ignore cleanup errors
        }
      };
      return { ok: true, handle: { release, touchHeartbeat } };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') return lastContention;

      try {
        const st = statSync(lockFile);
        const raw = readFileSync(lockFile, 'utf8').trim();
        let ownerPid = 0;
        let ownerOpId: string | undefined;
        let ownerStartedAt: string | undefined;
        let ownerHeartbeatAt: string | undefined;
        let lastActiveMs = st.mtimeMs;
        if (raw.startsWith('{')) {
          const parsed = JSON.parse(raw) as Partial<LockPayload>;
          ownerPid = typeof parsed.pid === 'number' ? parsed.pid : 0;
          ownerOpId = typeof parsed.operationId === 'string' ? parsed.operationId : undefined;
          ownerStartedAt = typeof parsed.startedAt === 'string' ? parsed.startedAt : undefined;
          ownerHeartbeatAt = typeof parsed.heartbeatAt === 'string' ? parsed.heartbeatAt : undefined;
          const tsRef = ownerHeartbeatAt ?? ownerStartedAt;
          if (tsRef) {
            const parsedTime = Date.parse(tsRef);
            if (!Number.isNaN(parsedTime)) lastActiveMs = parsedTime;
          }
        } else if (raw) {
          ownerPid = Number.parseInt(raw, 10) || 0;
        }

        const heartbeatAgeMs = Date.now() - lastActiveMs;
        const pidDead = ownerPid > 0 && !isPidAlive(ownerPid);
        const emptyOrCorruptExpired = (!raw || ownerPid <= 0) && Date.now() - st.mtimeMs > EMPTY_LOCK_STALE_MS;
        const staleSuspected = heartbeatAgeMs > LOCK_STALE_HINT_AGE_MS;

        lastContention = {
          ok: false,
          ownerPid,
          operationId: ownerOpId,
          startedAt: ownerStartedAt,
          heartbeatAt: ownerHeartbeatAt,
          staleSuspected,
        };

        // Only auto-reclaim when explicitly forced by user confirmation, owner PID is dead, or empty lock timed out!
        // Never auto-reclaim a live PID based on elapsed time alone (N042, N207, 04-decisiones.md:270).
        const shouldReclaim = Boolean(options?.forceTakeOver) || pidDead || emptyOrCorruptExpired;

        if (!shouldReclaim) {
          return lastContention;
        }

        // R084: Atomic rename-then-verify + atomic non-overwriting `linkSync` restore prevents 3-process races
        const claimed = `${lockFile}.reclaim.${process.pid}.${randomBytes(4).toString('hex')}`;
        try {
          renameSync(lockFile, claimed);
        } catch {
          // Another process already claimed or removed the stale lock; retry wx once
          continue;
        }
        try {
          const claimedRaw = readFileSync(claimed, 'utf8').trim();
          if (!options?.forceTakeOver && claimedRaw !== raw) {
            try {
              linkSync(claimed, lockFile);
            } catch {
              // Another process already owns lockFile; do not overwrite it
            }
            return lastContention;
          }
        } finally {
          try {
            rmSync(claimed, { force: true });
          } catch {
            // Ignore
          }
        }
      } catch {
        return lastContention;
      }
    }
  }
  return lastContention;
}

function acquireWorktreeLock(
  cwd: string,
  operationId: string,
  options?: { forceTakeOver?: boolean },
): LockAttemptResult {
  const commonDir = getCommonGitDir(cwd);
  const hash = createHash('sha256').update(canonicalizeFsPath(cwd)).digest('hex').slice(0, 16);
  const lockFile = join(commonDir, `newview-worktree-${hash}.lock`);
  return acquireExclusiveLock(lockFile, operationId, options);
}

export interface WorktreeStatusDetail {
  ok: boolean;
  /** All stashable dirty paths (tracked changes + non-nested untracked files, honoring user's core.excludesFile). */
  paths: string[];
  trackedPaths: string[];
  untrackedPaths: string[];
  /** Dirty or moved submodule paths (not captured by `git stash push` — R090). */
  dirtySubmodules: string[];
  /** Untracked nested Git repositories (cannot be stashed by `git stash push -u` — R090). */
  nestedRepos: string[];
  error?: string;
}

/**
 * Fail-closed worktree status check honoring the user's global `core.excludesFile` (R085),
 * separating stashable paths from submodules/nested repos (R090), and distinguishing
 * untracked-only dirtiness so restore diagnostics offer accurate recovery commands.
 */
export function getWorktreeStatus(cwd: string): WorktreeStatusDetail {
  const res = gitTryTextUserWorktree(cwd, [
    'status',
    '--porcelain=v1',
    '-z',
    '--untracked-files=all',
    '--ignore-submodules=all',
  ]);
  if (!res.ok) {
    return {
      ok: false,
      paths: [],
      trackedPaths: [],
      untrackedPaths: [],
      dirtySubmodules: [],
      nestedRepos: [],
      error: res.stderr.trim() || res.error?.message || 'git status failed',
    };
  }

  const paths: string[] = [];
  const trackedPaths: string[] = [];
  const untrackedPaths: string[] = [];
  const nestedRepos: string[] = [];

  if (res.stdout) {
    const entries = res.stdout.split('\0').filter(Boolean);
    for (let i = 0; i < entries.length; i++) {
      const raw = entries[i];
      if (raw.length < 4) continue;
      const xy = raw.slice(0, 2);
      const p = raw.slice(3);
      if (xy === '??') {
        if (p.endsWith('/') || existsSync(join(cwd, p, '.git'))) {
          nestedRepos.push(p);
        } else {
          untrackedPaths.push(p);
          paths.push(p);
        }
      } else {
        trackedPaths.push(p);
        paths.push(p);
        if (raw[0] === 'R' || raw[1] === 'R' || raw[0] === 'C' || raw[1] === 'C') i++;
      }
    }
  }

  // Separately detect submodule dirtiness (R090) ONLY when repo uses submodules (N208),
  // including linked worktrees whose submodule metadata lives under `<commonGitDir>/modules`!
  // WITHOUT `--ignore-submodules=none` so `.gitmodules` `ignore = untracked|dirty` is respected (N055)!
  const dirtySubmodules: string[] = [];
  const commonGitDir = resolveGitDirFast(cwd)?.commonDir ?? getCommonGitDir(cwd);
  if (
    existsSync(join(cwd, '.gitmodules')) ||
    existsSync(join(cwd, '.git', 'modules')) ||
    (commonGitDir && existsSync(join(commonGitDir, 'modules')))
  ) {
    const subRes = gitTryTextUserWorktree(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=no']);
    if (subRes.ok && subRes.stdout) {
      const subEntries = subRes.stdout.split('\0').filter(Boolean);
      const trackedSet = new Set(trackedPaths);
      for (let i = 0; i < subEntries.length; i++) {
        const raw = subEntries[i];
        if (raw.length < 4) continue;
        const p = raw.slice(3);
        if (raw[0] === 'R' || raw[1] === 'R' || raw[0] === 'C' || raw[1] === 'C') i++;
        if (!trackedSet.has(p) && raw.slice(0, 2) !== '??') {
          dirtySubmodules.push(p);
        }
      }
    }
  }

  return { ok: true, paths, trackedPaths, untrackedPaths, dirtySubmodules, nestedRepos };
}

/**
 * R088 (CRITICAL) + N039/N200/N326 + N201/N040: Detects local modifications in files marked
 * `--assume-unchanged` (lowercase status in `git ls-files -v`), which `git status` hides and
 * `git stash push` would silently destroy via its internal `git reset --hard`.
 * Excludes `--skip-worktree` (`S`, used by sparse-checkout and natively preserved by `git stash` / guarded by `git switch`),
 * and hashes all existing hidden files in ONE batched `git hash-object --stdin-paths` spawn!
 */
export function detectAssumeUnchangedEdits(cwd: string): { ok: boolean; modifiedPaths: string[]; error?: string } {
  const lsRes = gitTryTextUserWorktree(cwd, ['ls-files', '-v', '-z']);
  if (!lsRes.ok) {
    return {
      ok: false,
      modifiedPaths: [],
      error: lsRes.stderr.trim() || 'git ls-files -v failed',
    };
  }
  const hiddenPaths: string[] = [];
  for (const entry of lsRes.stdout.split('\0')) {
    if (entry.length < 3 || entry[1] !== ' ') continue;
    const tag = entry[0];
    // Lowercase tag = assume-unchanged ONLY (NEVER 'S' skip-worktree, which sparse-checkout sets on out-of-cone paths!)
    if (tag >= 'a' && tag <= 'z') {
      hiddenPaths.push(entry.slice(2));
    }
  }
  if (hiddenPaths.length === 0) return { ok: true, modifiedPaths: [] };

  // Read index stage OIDs for all hidden paths in one call
  const stageRes = gitTryTextUserWorktree(cwd, ['ls-files', '--stage', '-z']);
  if (!stageRes.ok) {
    return {
      ok: false,
      modifiedPaths: [],
      error: stageRes.stderr.trim() || 'git ls-files --stage failed',
    };
  }
  const indexOidByPath = new Map<string, string>();
  for (const entry of stageRes.stdout.split('\0')) {
    const tab = entry.indexOf('\t');
    if (tab < 0) continue;
    const meta = entry.slice(0, tab).split(' ');
    const relPath = entry.slice(tab + 1);
    if (meta.length >= 2) {
      indexOidByPath.set(relPath, meta[1]);
    }
  }

  const modifiedPaths: string[] = [];
  const existingToHash: string[] = [];
  for (const relPath of hiddenPaths) {
    if (!indexOidByPath.has(relPath)) continue;
    if (!existsSync(join(cwd, relPath))) {
      modifiedPaths.push(relPath);
    } else {
      existingToHash.push(relPath);
    }
  }

  if (existingToHash.length > 0) {
    let hashed: Map<string, { oid?: string; error?: string }>;
    try {
      hashed = hashWorkingFilesOidsClean(cwd, existingToHash, { allowExternalFilters: false });
    } catch (err) {
      return {
        ok: false,
        modifiedPaths: [],
        error: (err as Error).message,
      };
    }
    for (const relPath of existingToHash) {
      const expectedOid = indexOidByPath.get(relPath);
      const entry = hashed.get(relPath);
      if (!entry || entry.error || entry.oid !== expectedOid) {
        modifiedPaths.push(relPath);
      }
    }
  }

  return { ok: true, modifiedPaths };
}

// Short-lived cache so repeated preflights during Finish Review don't re-enumerate ignored paths 3x (R086)
const ignoredCollisionCache = new Map<string, { at: number; result: { ok: boolean; collisions: string[]; error?: string } }>();
const IGNORED_COLLISION_CACHE_TTL_MS = 2000;

export function clearIgnoredCollisionCache(): void {
  ignoredCollisionCache.clear();
}

/**
 * Checks whether a target tracked file `targetPath` under a collapsed ignored directory `ignoredDir`
 * actually collides with an existing local file or file-vs-dir path on disk (R086, N041, N202).
 */
function targetPathCollidesOnDisk(cwd: string, ignoredDir: string, targetPath: string): boolean {
  // Check exact file/dir at targetPath
  if (existsSync(join(cwd, targetPath))) return true;
  // Also check if any intermediate parent component inside ignoredDir is a non-directory file/symlink on disk
  const relParts = targetPath.slice(ignoredDir.length + 1).split('/');
  let cur = ignoredDir;
  for (let i = 0; i < relParts.length - 1; i++) {
    cur = `${cur}/${relParts[i]}`;
    try {
      const st = lstatSync(join(cwd, cur));
      if (!st.isDirectory()) return true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Detects ignored local files/directories that would actually collide with paths tracked in `targetCommit`.
 * Uses `--directory` (R086) and honors user's `core.excludesFile` (R085) so large ignored dirs like
 * `node_modules/` stay O(1), while probing ONLY target-tracked paths inside overlapping collapsed dirs
 * to eliminate false positives like `build/out.o` vs `build/README.md` (N041, N202)!
 */
export function detectIgnoredCollisions(
  cwd: string,
  targetCommit: string,
): { ok: boolean; collisions: string[]; error?: string } {
  const cacheKey = `${canonicalizeFsPath(cwd)}\0${targetCommit}`;
  const cached = ignoredCollisionCache.get(cacheKey);
  if (cached && Date.now() - cached.at < IGNORED_COLLISION_CACHE_TTL_MS) {
    return cached.result;
  }

  const ignoredRes = gitTryTextUserWorktree(cwd, [
    'ls-files',
    '--others',
    '--ignored',
    '--exclude-standard',
    '--directory',
    '-z',
  ]);
  if (!ignoredRes.ok) {
    return {
      ok: false,
      collisions: [],
      error: ignoredRes.stderr.trim() || 'git ls-files --ignored failed',
    };
  }
  const ignoredPaths = ignoredRes.stdout.split('\0').filter(Boolean);
  if (ignoredPaths.length === 0) {
    const res = { ok: true, collisions: [] as string[] };
    ignoredCollisionCache.set(cacheKey, { at: Date.now(), result: res });
    return res;
  }

  const treeRes = listTreePathsStrict(cwd, targetCommit);
  if (!treeRes.ok) {
    return {
      ok: false,
      collisions: [],
      error: `Unable to inspect target tree ${targetCommit.slice(0, 7)} for ignored-file collisions.`,
    };
  }

  const targetExact = new Set<string>();
  const targetDirs = new Set<string>();
  const targetPathsByDir = new Map<string, string[]>();
  for (const e of treeRes.entries) {
    targetExact.add(e.path);
    const parts = e.path.split('/');
    let prefix = '';
    for (let i = 0; i < parts.length - 1; i++) {
      prefix = prefix ? `${prefix}/${parts[i]}` : parts[i];
      targetDirs.add(prefix);
      let list = targetPathsByDir.get(prefix);
      if (!list) {
        list = [];
        targetPathsByDir.set(prefix, list);
      }
      list.push(e.path);
    }
  }

  const collisions: string[] = [];
  for (const rawIg of ignoredPaths) {
    const isDir = rawIg.endsWith('/');
    const ig = isDir ? rawIg.slice(0, -1) : rawIg;
    if (targetExact.has(ig)) {
      collisions.push(rawIg);
      continue;
    }
    if (isDir) {
      // Only flag a collapsed ignored directory if an actual tracked target path under `ig/` collides on disk (N041, N202)!
      if (targetDirs.has(ig)) {
        for (const tp of targetPathsByDir.get(ig) ?? []) {
          if (targetPathCollidesOnDisk(cwd, ig, tp)) {
            collisions.push(tp);
          }
        }
      }
    } else if (targetDirs.has(ig)) {
      // Local ignored FILE collides with a directory tracked in targetCommit
      collisions.push(rawIg);
      continue;
    }
    const parts = ig.split('/');
    let prefix = '';
    for (let i = 0; i < parts.length - 1; i++) {
      prefix = prefix ? `${prefix}/${parts[i]}` : parts[i];
      if (targetExact.has(prefix)) {
        collisions.push(rawIg);
        break;
      }
    }
  }

  const res = { ok: true, collisions };
  ignoredCollisionCache.set(cacheKey, { at: Date.now(), result: res });
  return res;
}

function detectUnresolvedGitOperation(cwd: string): string | null {
  const gitDirRes = gitTryText(cwd, ['rev-parse', '--path-format=absolute', '--git-dir']);
  if (!gitDirRes.ok) return 'Invalid Git directory';
  const gitDir = gitDirRes.stdout.trim();
  for (const marker of ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG']) {
    if (existsSync(join(gitDir, marker))) return marker;
  }
  if (existsSync(join(gitDir, 'rebase-merge')) || existsSync(join(gitDir, 'rebase-apply'))) {
    return 'REBASE_IN_PROGRESS';
  }
  return null;
}

function isBranchCheckedOutElsewhere(cwd: string, targetBranch: string): boolean {
  const res = gitTryText(cwd, ['worktree', 'list', '--porcelain']);
  if (!res.ok) return false;
  // N076: Canonicalize with realpath so Windows junctions/symlinks/8.3 names match git's physical path!
  const selfPath = canonicalizeFsPath(cwd);
  const blocks = res.stdout.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    let wtPath = '';
    let branch = '';
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) wtPath = canonicalizeFsPath(line.slice('worktree '.length).trim());
      if (line.startsWith('branch refs/heads/')) branch = line.slice('branch refs/heads/'.length).trim();
    }
    if (branch === targetBranch && wtPath && wtPath !== selfPath) {
      return true;
    }
  }
  return false;
}

export function isCommitReachableFromRetainedRefs(cwd: string, commit: string): boolean {
  if (!isSafeGitRefInput(commit)) return false;
  const res = gitTryText(cwd, [
    'for-each-ref',
    '--contains',
    commit,
    '--format=%(refname)',
    '--end-of-options',
    'refs/heads',
    'refs/tags',
    'refs/remotes',
  ]);
  if (!res.ok) return false;
  return (
    res.stdout
      .split(/\r?\n/)
      .map(l => l.trim())
      .filter(Boolean).length > 0
  );
}

export function createRefForDetachedCommit(
  cwd: string,
  commit: string,
  refName: string,
  kind: 'branch' | 'tag' = 'branch',
): { ok: boolean; error?: string } {
  const trimmed = refName.trim();
  if (!trimmed || /\s|\.\.|^[/-]/.test(trimmed)) {
    return { ok: false, error: `Invalid ${kind} name "${refName}".` };
  }
  if (!isSafeGitRefInput(commit)) {
    return { ok: false, error: `Invalid commit "${commit}".` };
  }
  const args = kind === 'tag' ? ['tag', trimmed, commit] : ['branch', trimmed, commit];
  const res = gitTryText(cwd, args);
  return res.ok
    ? { ok: true }
    : { ok: false, error: res.stderr.trim() || `Failed to create ${kind} "${trimmed}".` };
}

function findOwnedStash(
  cwd: string,
  stashOid: string | null,
  stashTag: string | null,
): { ref: string; oid: string; subject: string } | null {
  const list = gitTryText(cwd, ['stash', 'list', '--format=%gd%x09%H%x09%s']);
  if (!list.ok) return null;
  for (const line of list.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [ref, oid, subject = ''] = line.split('\t');
    if (stashOid && oid === stashOid) {
      return { ref, oid, subject };
    }
    if (!stashOid && stashTag && subject.includes(stashTag)) {
      return { ref, oid, subject };
    }
  }
  return null;
}

/**
 * Verifies post-switch HEAD, branch, and working-tree cleanliness (R094 & R095).
 * Catches Windows file-lock partial checkouts (where `git switch` prints `unable to unlink old`
 * yet exits 0) AND recognizes when a switch actually landed even if a hook exited non-zero.
 */
function verifySwitchLanded(
  cwd: string,
  expectedBranch: string | null,
  expectedHead: string,
  toleratedUntrackedPaths?: ReadonlySet<string>,
): { landed: boolean; clean: boolean; dirtyPaths: string[]; actualHead: string | null; actualBranch: string; status: WorktreeStatusDetail } {
  const actualHead = resolveCommit(cwd, 'HEAD');
  const actualBranch = gitTryText(cwd, ['branch', '--show-current']).stdout.trim();
  const landed =
    actualHead === expectedHead &&
    (expectedBranch ? actualBranch === expectedBranch : actualBranch === '');
  const st = getWorktreeStatus(cwd);
  const effectiveDirty = toleratedUntrackedPaths?.size
    ? [
        ...st.trackedPaths,
        ...st.untrackedPaths.filter(p => !toleratedUntrackedPaths.has(p)),
      ]
    : st.paths;
  return {
    landed,
    clean: st.ok && effectiveDirty.length === 0,
    dirtyPaths: effectiveDirty,
    actualHead,
    actualBranch,
    status: st,
  };
}

function getEffectiveStashState(entry: CheckoutJournalEntry): CheckoutStashState {
  if (entry.stashState) return entry.stashState;
  if (entry.phase === 'stash-dropped') return 'dropped';
  if (entry.phase === 'stash-applied') return 'applied';
  if (entry.phase === 'restoring-stash') return 'restoring';
  if (entry.phase === 'stashed') return 'stashed';
  if (entry.phase === 'stashing') return 'stashing';
  return entry.stashOid ? 'stashed' : 'none';
}

function formatDirtyWorktreeMessage(alias: string, st: WorktreeStatusDetail): string {
  if (st.trackedPaths.length === 0 && st.untrackedPaths.length > 0) {
    return `Repository "${alias}" has untracked file(s) (${formatPathPreview(st.untrackedPaths)}). Move, delete, or run "git stash push --include-untracked" before restoring.`;
  }
  return `Repository "${alias}" has uncommitted changes (${formatPathPreview(st.paths)}). Commit or stash them before restoring.`;
}

function getSubmodulePointerChangesBetween(cwd: string, commitA: string, commitB: string): Set<string> {
  if (!isSafeGitRefInput(commitA) || !isSafeGitRefInput(commitB)) return new Set<string>();
  const res = gitTryText(cwd, [
    'diff-tree',
    '-r',
    '--raw',
    '-z',
    '--no-abbrev',
    '--end-of-options',
    commitA,
    commitB,
  ]);
  const changed = new Set<string>();
  if (!res.ok || !res.stdout) return changed;
  const toks = res.stdout.split('\0');
  let i = 0;
  while (i < toks.length) {
    const hdr = toks[i++];
    if (!hdr || !hdr.startsWith(':')) continue;
    const parts = hdr.slice(1).split(' ');
    const oldMode = parts[0] ?? '';
    const newMode = parts[1] ?? '';
    const status = (parts[4] ?? '')[0];
    const p1 = toks[i++] ?? '';
    const p2 = status === 'R' || status === 'C' ? (toks[i++] ?? p1) : p1;
    if (oldMode === '160000' || newMode === '160000') {
      changed.add(p1);
      changed.add(p2);
    }
  }
  return changed;
}

/**
 * Checks whether every dirty path on disk matches its exact Git blob (or absence) in `referenceCommit`
 * (04-decisiones.md:277, N203, N204, N329) so residual checkout artifacts can be repaired safely
 * without ever overwriting genuine user edits!
 */
function checkPathsMatchCommitBlobs(
  cwd: string,
  paths: string[],
  referenceCommit: string,
): {
  allMatch: boolean;
  entries: Map<string, { mode: string; oid: string } | null>;
} {
  const entries = new Map<string, { mode: string; oid: string } | null>();
  if (paths.length === 0) return { allMatch: true, entries };
  const treeRes = listTreePathsStrict(cwd, referenceCommit);
  if (!treeRes.ok) return { allMatch: false, entries };
  const treeMap = new Map<string, { mode: string; oid: string }>();
  for (const e of treeRes.entries) {
    treeMap.set(e.path, { mode: e.mode, oid: e.oid });
  }

  const existing: string[] = [];
  for (const p of paths) {
    const refEntry = treeMap.get(p) ?? null;
    entries.set(p, refEntry);
    if (!existsSync(join(cwd, p))) {
      // Absent on disk matches referenceCommit only if also absent in referenceCommit
      if (refEntry !== null) return { allMatch: false, entries };
    } else {
      if (refEntry === null) return { allMatch: false, entries };
      existing.push(p);
    }
  }

  if (existing.length > 0) {
    let hashed: Map<string, { oid?: string; error?: string }>;
    try {
      hashed = hashWorkingFilesOidsClean(cwd, existing, { allowExternalFilters: false });
    } catch {
      return { allMatch: false, entries };
    }
    for (const p of existing) {
      const refEntry = entries.get(p);
      const h = hashed.get(p);
      if (!refEntry || !h || h.error || h.oid !== refEntry.oid) {
        return { allMatch: false, entries };
      }
    }
  }
  return { allMatch: true, entries };
}

/**
 * Recovers cleanly when `git stash push --include-untracked` created a stash commit and reset tracked files,
 * then failed to unlink a Windows-locked untracked file (N205, R089): restores tracked files, index state,
 * and any already-cleaned untracked files directly from the stash's parent trees without touching the locked file,
 * drops the partial stash, and leaves the user's working tree intact and un-jammed!
 */
function recoverFailedStashPush(entry: CheckoutJournalEntry, tag: string): boolean {
  const partialStash = findOwnedStash(entry.cwd, null, tag);
  const st = getWorktreeStatus(entry.cwd);
  if (!st.ok) return false;

  if (!partialStash) {
    // Nothing was stashed; tree is still at user's original state
    entry.stashOid = null;
    entry.stashTag = null;
    entry.stashState = 'none';
    entry.phase = 'pending';
    return true;
  }

  const stashOid = partialStash.oid;
  const headNow = resolveCommit(entry.cwd, 'HEAD');
  if (headNow !== entry.originalHead) return false;

  // Verify any remaining untracked files on disk match `${stashOid}^3` (the stash's untracked tree)
  const untrackedTreeRes = listTreePathsStrict(entry.cwd, `${stashOid}^3`);
  const stashUntrackedPaths = untrackedTreeRes.ok ? untrackedTreeRes.entries.map(e => e.path) : [];
  if (st.untrackedPaths.length > 0 && untrackedTreeRes.ok) {
    const check = checkPathsMatchCommitBlobs(entry.cwd, st.untrackedPaths, `${stashOid}^3`);
    if (!check.allMatch) return false;
  }

  // Restore any untracked files that `git clean` already deleted before hitting the locked file
  const missingUntracked = stashUntrackedPaths.filter(p => !existsSync(join(entry.cwd, p)));
  if (missingUntracked.length > 0) {
    const coUntracked = gitTryTextUserWorktree(
      entry.cwd,
      ['checkout', `${stashOid}^3`, '--', ...missingUntracked],
      { allowOptionalLocks: true },
    );
    if (!coUntracked.ok) return false;
  }

  // If `git stash push` already reset tracked files (`trackedPaths.length === 0`), restore tracked working tree from `stashOid`
  if (st.trackedPaths.length === 0) {
    const diffRes = gitTryText(entry.cwd, [
      'diff-tree',
      '-r',
      '--raw',
      '-z',
      '--no-abbrev',
      '--end-of-options',
      `${stashOid}^1`,
      stashOid,
    ]);
    if (!diffRes.ok) return false;
    const toCheckout: string[] = [];
    const toDelete: string[] = [];
    const toks = diffRes.stdout.split('\0');
    let i = 0;
    while (i < toks.length) {
      const hdr = toks[i++];
      if (!hdr || !hdr.startsWith(':')) continue;
      const parts = hdr.slice(1).split(' ');
      const status = (parts[4] ?? '')[0];
      const p1 = toks[i++] ?? '';
      const p2 = status === 'R' || status === 'C' ? (toks[i++] ?? p1) : p1;
      if (status === 'D') {
        toDelete.push(p1);
      } else {
        toCheckout.push(p2);
      }
    }
    if (toCheckout.length > 0) {
      const coTracked = gitTryTextUserWorktree(
        entry.cwd,
        ['checkout', stashOid, '--', ...toCheckout],
        { allowOptionalLocks: true },
      );
      if (!coTracked.ok) return false;
    }
    for (const delPath of toDelete) {
      try {
        rmSync(join(entry.cwd, delPath), { force: true });
      } catch {
        return false;
      }
    }
    // Restore exact original staged index state (also unstages any files checked out from `stashOid^3`)
    const rt = gitTryTextUserWorktree(entry.cwd, ['read-tree', `${stashOid}^2`], { allowOptionalLocks: true });
    if (!rt.ok) return false;
  } else if (missingUntracked.length > 0) {
    // Untracked files checked out from `^3` were staged by `git checkout`; restore original index
    const rt = gitTryTextUserWorktree(entry.cwd, ['read-tree', `${stashOid}^2`], { allowOptionalLocks: true });
    if (!rt.ok) return false;
  }

  // Drop the partial stash now that the original working tree & index are 100% restored
  const dropRes = gitTryTextUserWorktree(entry.cwd, ['stash', 'drop', '-q', partialStash.ref], {
    allowOptionalLocks: true,
  });
  if (!dropRes.ok) return false;

  entry.stashOid = null;
  entry.stashTag = null;
  entry.stashState = 'none';
  entry.phase = 'pending';
  return true;
}

function didGitignoreChangeBetween(cwd: string, commitA: string, commitB: string): boolean {
  if (!isSafeGitRefInput(commitA) || !isSafeGitRefInput(commitB)) return false;
  const res = gitTryText(cwd, ['diff-tree', '-r', '--name-only', '-z', '--end-of-options', commitA, commitB]);
  if (!res.ok || !res.stdout) return false;
  for (const p of res.stdout.split('\0')) {
    if (p === '.gitignore' || p.endsWith('/.gitignore')) return true;
  }
  return false;
}

function listAllCurrentIgnoredFiles(cwd: string): Set<string> {
  const res = gitTryTextUserWorktree(cwd, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z']);
  const out = new Set<string>();
  if (!res.ok || !res.stdout) return out;
  for (const p of res.stdout.split('\0')) {
    if (p) out.add(p);
  }
  return out;
}

export function preflightSwitchCheckouts(
  targets: CheckoutSwitchTarget[],
  unsavedPathsByAlias: Record<string, string[]> = {},
  journalPath?: string,
): PreflightIssue[] {
  const issues: PreflightIssue[] = [];

  if (journalPath) {
    const inspected = inspectRecoveryJournal(journalPath);
    if (inspected.status === 'corrupted') {
      issues.push({
        alias: targets[0]?.alias ?? 'workspace',
        code: 'journal.corrupted',
        message: `${inspected.error} Preserve and inspect the recovery journal manually before switching checkouts.`,
      });
    } else if (inspected.status === 'active') {
      const existing = inspected.journal;
      issues.push({
        alias: existing.entries[0]?.alias ?? 'workspace',
        code: 'journal.already-active',
        message: `An active checkout recovery journal (${existing.operationId}) is already pending restoration for ${existing.entries.map(e => e.alias).join(', ')}. Restore it before switching again.`,
      });
    }
  }

  for (const t of targets) {
    const unsaved = unsavedPathsByAlias[t.alias];
    if (unsaved?.length) {
      issues.push({
        alias: t.alias,
        code: 'editor.unsaved-buffers',
        message: `Save or discard unsaved buffers in "${t.alias}" before switching branches.`,
        paths: unsaved,
      });
    }
    const op = detectUnresolvedGitOperation(t.cwd);
    if (op) {
      issues.push({
        alias: t.alias,
        code: 'git.operation-in-progress',
        message: `Repository "${t.alias}" has an unresolved Git operation (${op}).`,
      });
    }
    // 04-decisiones.md:267: Partial clones fail closed BEFORE stashing/switching because lazy fetch is blocked
    if (isPartialCloneRepo(t.cwd)) {
      issues.push({
        alias: t.alias,
        code: 'git.partial-clone',
        message: `Repository "${t.alias}" is a partial clone (promisor remote). Fetch missing objects explicitly before switching review checkouts.`,
      });
    }
    const st = getWorktreeStatus(t.cwd);
    if (!st.ok) {
      issues.push({
        alias: t.alias,
        code: 'git.status-failed',
        message: `Unable to determine working tree status in "${t.alias}": ${st.error}`,
      });
    } else {
      // R090: Report dirty submodules and untracked nested repos explicitly instead of failing stash verification
      if (st.dirtySubmodules.length > 0) {
        issues.push({
          alias: t.alias,
          code: 'submodule.dirty',
          message: `Submodule(s) in "${t.alias}" have uncommitted or pointer changes (${formatPathPreview(st.dirtySubmodules)}) that git stash cannot save. Clean or commit submodule changes before switching.`,
          paths: st.dirtySubmodules,
        });
      }
      if (st.nestedRepos.length > 0) {
        issues.push({
          alias: t.alias,
          code: 'worktree.nested-repo',
          message: `Untracked nested Git repository found in "${t.alias}" (${formatPathPreview(st.nestedRepos)}). Move or ignore it before switching.`,
          paths: st.nestedRepos,
        });
      }
    }

    // R088 (CRITICAL): Block switch if any `--assume-unchanged` file has local edits (N039/N200: excludes skip-worktree)
    const hidden = detectAssumeUnchangedEdits(t.cwd);
    if (!hidden.ok) {
      issues.push({
        alias: t.alias,
        code: 'git.status-failed',
        message: `Unable to verify assume-unchanged files in "${t.alias}": ${hidden.error}`,
      });
    } else if (hidden.modifiedPaths.length > 0) {
      issues.push({
        alias: t.alias,
        code: 'worktree.assume-unchanged-modified',
        message: `Local modifications in --assume-unchanged file(s) in "${t.alias}" (${formatPathPreview(hidden.modifiedPaths)}) would be destroyed by git stash. Run "git update-index --no-assume-unchanged <path>" and save them before switching.`,
        paths: hidden.modifiedPaths,
      });
    }

    const commit = resolveCommit(t.cwd, t.targetRef);
    if (!commit) {
      issues.push({
        alias: t.alias,
        code: 'git.target-unavailable',
        message: `Target ref "${t.targetRef}" is not available locally in "${t.alias}".`,
      });
    } else {
      const ig = detectIgnoredCollisions(t.cwd, commit);
      if (!ig.ok) {
        issues.push({
          alias: t.alias,
          code: 'git.status-failed',
          message: ig.error ?? `Unable to check ignored file collisions in "${t.alias}".`,
        });
      } else if (ig.collisions.length > 0) {
        issues.push({
          alias: t.alias,
          code: 'worktree.ignored-collision',
          message: `Ignored local file(s) in "${t.alias}" collide with tracked files on "${t.targetRef}": ${ig.collisions.join(', ')}. Move or back them up before switching.`,
          paths: ig.collisions,
        });
      }
    }
    if (isBranchCheckedOutElsewhere(t.cwd, t.targetRef)) {
      issues.push({
        alias: t.alias,
        code: 'git.branch-checked-out-elsewhere',
        message: `Branch "${t.targetRef}" is already checked out in another linked worktree.`,
      });
    }
  }
  return issues;
}

export type SwitchFaultBoundary = 'after-stash' | 'after-switch' | 'before-stash-drop' | 'after-stash-drop';

export function switchCheckoutsForReview(
  targets: CheckoutSwitchTarget[],
  options: {
    journalPath?: string;
    unsavedPathsByAlias?: Record<string, string[]>;
    forceTakeOverLock?: boolean;
    faultInject?: (boundary: SwitchFaultBoundary, entry: CheckoutJournalEntry) => void;
  } = {},
): { ok: boolean; journal?: RecoveryJournal; issues: PreflightIssue[]; error?: string } {
  const journalPath = options.journalPath ?? defaultRecoveryJournalPath();
  const operationId = `nv-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;

  const journalLockRes = acquireExclusiveLock(`${journalPath}.lock`, operationId, {
    forceTakeOver: options.forceTakeOverLock,
  });
  if (!journalLockRes.ok) {
    return {
      ok: false,
      issues: [
        {
          alias: targets[0]?.alias ?? 'workspace',
          code: 'worktree.locked',
          message: formatLockedMessage('Checkout recovery journal', journalLockRes),
          staleLockSuspected: journalLockRes.staleSuspected,
        },
      ],
    };
  }

  const lockHandles: ExclusiveLockHandle[] = [journalLockRes.handle];
  const touchAllHeartbeats = () => {
    for (const h of lockHandles) h.touchHeartbeat();
  };

  try {
    clearIgnoredCollisionCache();
    const issues = preflightSwitchCheckouts(targets, options.unsavedPathsByAlias, journalPath);
    if (issues.length > 0) {
      return { ok: false, issues };
    }

    for (const t of targets) {
      const wtLockRes = acquireWorktreeLock(t.cwd, operationId, { forceTakeOver: options.forceTakeOverLock });
      if (!wtLockRes.ok) {
        return {
          ok: false,
          issues: [
            {
              alias: t.alias,
              code: 'worktree.locked',
              message: formatLockedMessage(`Worktree "${t.alias}"`, wtLockRes),
              staleLockSuspected: wtLockRes.staleSuspected,
            },
          ],
        };
      }
      lockHandles.push(wtLockRes.handle);
    }

    const entries: CheckoutJournalEntry[] = [];
    for (const t of targets) {
      const branchRes = gitTryText(t.cwd, ['branch', '--show-current']);
      const head = resolveCommit(t.cwd, 'HEAD');
      const targetHead = resolveCommit(t.cwd, t.targetRef);
      if (!head || !targetHead) {
        throw new Error(`Unable to resolve HEAD or target "${t.targetRef}" in "${t.alias}".`);
      }
      entries.push({
        alias: t.alias,
        cwd: resolve(t.cwd),
        commonGitDir: getCommonGitDir(t.cwd),
        originalBranch: branchRes.ok && branchRes.stdout.trim() ? branchRes.stdout.trim() : null,
        originalHead: head,
        targetRef: t.targetRef,
        targetHead,
        stashOid: null,
        stashTag: null,
        stashState: 'none',
        phase: 'pending',
      });
    }

    const journal: RecoveryJournal = {
      version: 1,
      operationId,
      createdAt: new Date().toISOString(),
      entries,
    };
    writeJournalAtomically(journalPath, journal);

    for (const entry of entries) {
      touchAllHeartbeats();
      const st = getWorktreeStatus(entry.cwd);
      if (!st.ok) {
        throw new Error(`Unable to read status for "${entry.alias}": ${st.error}`);
      }
      if (st.dirtySubmodules.length > 0 || st.nestedRepos.length > 0) {
        throw new Error(
          `Repository "${entry.alias}" has unstashed submodules or nested repos (${formatPathPreview([...st.dirtySubmodules, ...st.nestedRepos])}).`,
        );
      }

      if (st.paths.length > 0) {
        // Re-check assume-unchanged immediately before stashing (R088)
        const hidden = detectAssumeUnchangedEdits(entry.cwd);
        if (!hidden.ok || hidden.modifiedPaths.length > 0) {
          throw new Error(
            `Refusing to stash "${entry.alias}": modified --assume-unchanged paths detected (${formatPathPreview(hidden.modifiedPaths)}).`,
          );
        }

        const tag = `newview-review:${operationId}:${entry.alias}`;
        entry.stashTag = tag;
        entry.stashState = 'stashing';
        entry.phase = 'stashing';
        writeJournalAtomically(journalPath, journal);

        // Uses Profile B (user worktree env: preserves core.excludesFile/autocrlf/LFS, disables hooksPath — R085/R091/R163)
        const stashRes = gitTryTextUserWorktree(
          entry.cwd,
          [
            '-c',
            'user.name=Newview Checkout',
            '-c',
            'user.email=newview@local.invalid',
            '-c',
            'commit.gpgSign=false',
            'stash',
            'push',
            '--include-untracked',
            '-m',
            tag,
          ],
          { allowOptionalLocks: true },
        );
        if (!stashRes.ok) {
          // N205/R089: If git stash created a stash and reset tracked files before failing to unlink a locked untracked file,
          // restore tracked/missing untracked files directly and drop the partial stash so rollback never hits stash.conflict!
          if (recoverFailedStashPush(entry, tag)) {
            writeJournalAtomically(journalPath, journal);
          }
          throw new Error(`Failed to stash changes in "${entry.alias}": ${stashRes.stderr}`);
        }
        options.faultInject?.('after-stash', entry);

        const foundStash = findOwnedStash(entry.cwd, null, tag);
        if (!foundStash) {
          throw new Error(`Unable to verify created stash "${tag}" in "${entry.alias}".`);
        }
        entry.stashOid = foundStash.oid;
        entry.stashState = 'stashed';
        entry.phase = 'stashed';
        writeJournalAtomically(journalPath, journal);

        const postStashStatus = getWorktreeStatus(entry.cwd);
        if (!postStashStatus.ok || postStashStatus.paths.length > 0) {
          if (recoverFailedStashPush(entry, tag)) {
            writeJournalAtomically(journalPath, journal);
          }
          throw new Error(
            `Working tree in "${entry.alias}" remained dirty after stash (${formatPathPreview(postStashStatus.paths) || postStashStatus.error}).`,
          );
        }
      }

      touchAllHeartbeats();
      // N209 (04-decisiones.md:278): Snapshot ignored files ONLY when the PR edits .gitignore so newly un-ignored local files are tolerated!
      const preIgnored = didGitignoreChangeBetween(entry.cwd, entry.originalHead, entry.targetHead)
        ? listAllCurrentIgnoredFiles(entry.cwd)
        : undefined;

      entry.phase = 'switching';
      writeJournalAtomically(journalPath, journal);

      const localBranchExists =
        isSafeGitRefInput(entry.targetRef) &&
        gitTryText(entry.cwd, [
          'show-ref',
          '--verify',
          '--quiet',
          '--end-of-options',
          `refs/heads/${entry.targetRef}`,
        ]).ok;
      if (!isSafeGitRefInput(entry.targetHead) || (localBranchExists && !isSafeGitRefInput(entry.targetRef))) {
        throw new Error(`Refusing unsafe Git ref/head in checkout entry "${entry.alias}".`);
      }
      const expectedBranch = localBranchExists ? entry.targetRef : null;
      const switchArgs = localBranchExists
        ? ['switch', '-q', '--no-overwrite-ignore', entry.targetRef]
        : ['switch', '-q', '--no-overwrite-ignore', '--detach', entry.targetHead];
      // Uses Profile B: preserves core.autocrlf/LFS/longpaths while neutralizing PR post-checkout hooks (R091, R163)
      const sw = gitTryTextUserWorktree(entry.cwd, switchArgs, { allowOptionalLocks: true });
      const verified = verifySwitchLanded(entry.cwd, expectedBranch, entry.targetHead, preIgnored);

      // R095: If exit != 0 (e.g. hook failure) but HEAD+branch landed cleanly, proceed;
      // R094: If exit == 0 (e.g. Windows locked file unable to unlink) but worktree is dirty or HEAD wrong, FAIL!
      if (!verified.landed || !verified.clean) {
        const detail = !sw.ok
          ? sw.stderr.trim()
          : !verified.landed
            ? `HEAD is ${verified.actualHead?.slice(0, 7) ?? 'unknown'} instead of ${entry.targetHead.slice(0, 7)}`
            : `Checkout left dirty/locked files: ${formatPathPreview(verified.dirtyPaths)}`;
        throw new Error(`Failed to cleanly switch "${entry.alias}" to "${entry.targetRef}": ${detail}`);
      }
      if (preIgnored && verified.status.untrackedPaths.length > 0) {
        const tolerated = verified.status.untrackedPaths.filter(p => preIgnored.has(p));
        if (tolerated.length > 0) {
          entry.toleratedPreIgnoredPaths = tolerated;
        }
      }
      options.faultInject?.('after-switch', entry);

      entry.phase = 'switched';
      writeJournalAtomically(journalPath, journal);
    }

    clearIgnoredCollisionCache();
    return { ok: true, journal, issues: [] };
  } catch (err) {
    clearIgnoredCollisionCache();
    touchAllHeartbeats();
    const rollbackRes = restoreJournalUnlocked({
      journalPath,
      allowPartialRollback: true,
      onProgress: touchAllHeartbeats,
    });
    return {
      ok: false,
      issues: rollbackRes.issues,
      error: (err as Error).message,
    };
  } finally {
    for (let i = lockHandles.length - 1; i >= 0; i--) {
      lockHandles[i].release();
    }
  }
}

export function preflightRestoreCheckouts(
  journal: RecoveryJournal,
  unsavedPathsByAlias: Record<string, string[]> = {},
): PreflightIssue[] {
  const issues: PreflightIssue[] = [];
  for (const entry of journal.entries) {
    // R096: Entries in `pending` were NEVER touched before crash/abort — skip unconditionally even if user later moved branches or committed!
    if (entry.phase === 'restored' || entry.phase === 'pending') continue;

    const stashState = getEffectiveStashState(entry);
    // R097: If the checkout was already switched back & stash already applied/dropped before a crash,
    // NEVER force a branch switch or block over the user's new work — only verify stash presence when `applied`!
    if (stashState === 'dropped') {
      continue;
    }
    if (stashState === 'applied') {
      if (entry.stashOid) {
        const owned = findOwnedStash(entry.cwd, entry.stashOid, entry.stashTag);
        if (!owned) {
          issues.push({
            alias: entry.alias,
            code: 'stash.reconcile-required',
            message: `Saved stash ${entry.stashOid.slice(0, 7)} for "${entry.alias}" is no longer in git stash list after a prior interrupted restore (${entry.phase}). Verify your working tree changes and reconcile manually.`,
          });
        }
      }
      continue;
    }

    const unsaved = unsavedPathsByAlias[entry.alias];
    if (unsaved?.length) {
      issues.push({
        alias: entry.alias,
        code: 'editor.unsaved-buffers',
        message: `Save or discard unsaved buffers in "${entry.alias}" before restoring.`,
        paths: unsaved,
      });
    }

    const op = detectUnresolvedGitOperation(entry.cwd);
    if (op) {
      issues.push({
        alias: entry.alias,
        code: 'git.operation-in-progress',
        message: `Repository "${entry.alias}" has an unresolved Git operation (${op}).`,
      });
    }

    const curHead = resolveCommit(entry.cwd, 'HEAD');
    const curBranch = gitTryText(entry.cwd, ['branch', '--show-current']).stdout.trim();
    const alreadyOnOriginal = entry.originalBranch
      ? curBranch === entry.originalBranch && curHead === entry.originalHead
      : curBranch === '' && curHead === entry.originalHead;

    const toleratedSet = new Set(entry.toleratedPreIgnoredPaths ?? []);
    const st = getWorktreeStatus(entry.cwd);
    if (!st.ok) {
      issues.push({
        alias: entry.alias,
        code: 'git.status-failed',
        message: `Unable to determine working tree status in "${entry.alias}": ${st.error}`,
      });
    } else {
      const effectiveUntracked = st.untrackedPaths.filter(p => !toleratedSet.has(p));
      const effectivePaths = [...st.trackedPaths, ...effectiveUntracked];
      const skipDirtyCheck = stashState === 'restoring' || stashState === 'stashing';

      // 04-decisiones.md:277 & R094/N204/N329: After a previous incomplete switch/restore (`restoring-branch` or `switching`),
      // allow automatic repair when ALL dirty files match the residual commit's blobs instead of telling the user to commit/stash!
      let isRepairableSwitchResidual = false;
      if (
        !skipDirtyCheck &&
        effectivePaths.length > 0 &&
        (entry.phase === 'restoring-branch' || entry.phase === 'switching')
      ) {
        if (alreadyOnOriginal && checkPathsMatchCommitBlobs(entry.cwd, effectivePaths, entry.targetHead).allMatch) {
          isRepairableSwitchResidual = true;
        } else if (
          !alreadyOnOriginal &&
          effectiveUntracked.length === 0 &&
          st.trackedPaths.length > 0 &&
          checkPathsMatchCommitBlobs(entry.cwd, st.trackedPaths, entry.originalHead).allMatch
        ) {
          isRepairableSwitchResidual = true;
        }
      }

      if (effectivePaths.length > 0 && !skipDirtyCheck && !isRepairableSwitchResidual) {
        const filteredStatus: WorktreeStatusDetail = {
          ...st,
          untrackedPaths: effectiveUntracked,
          paths: effectivePaths,
        };
        issues.push({
          alias: entry.alias,
          code: 'worktree.dirty',
          message: formatDirtyWorktreeMessage(entry.alias, filteredStatus),
          paths: effectivePaths,
        });
      }

      // Compute submodule pointer/deletion deltas once for both nestedRepos (N206) and dirtySubmodules (R090)
      const needsSubDelta = (st.nestedRepos.length > 0 || st.dirtySubmodules.length > 0) && !skipDirtyCheck;
      const expectedSubPointerDeltas = needsSubDelta
        ? getSubmodulePointerChangesBetween(entry.cwd, entry.originalHead, entry.targetHead)
        : new Set<string>();

      // N206: Exclude populated submodule directories left behind when the PR deleted a submodule!
      if (st.nestedRepos.length > 0 && !skipDirtyCheck) {
        const unexpectedNested = st.nestedRepos.filter(p => {
          const norm = p.endsWith('/') ? p.slice(0, -1) : p;
          return !expectedSubPointerDeltas.has(norm);
        });
        if (unexpectedNested.length > 0) {
          issues.push({
            alias: entry.alias,
            code: 'worktree.nested-repo',
            message: `Untracked nested Git repository found in "${entry.alias}" (${formatPathPreview(unexpectedNested)}). Move or remove it before restoring.`,
            paths: unexpectedNested,
          });
        }
      }
      // R090: Ignore submodule pointer-only deltas caused by switching between originalHead and targetHead!
      if (st.dirtySubmodules.length > 0 && !skipDirtyCheck) {
        const unexpectedDirtySubs = st.dirtySubmodules.filter(sub => !expectedSubPointerDeltas.has(sub));
        if (unexpectedDirtySubs.length > 0) {
          issues.push({
            alias: entry.alias,
            code: 'submodule.dirty',
            message: `Submodule(s) in "${entry.alias}" have uncommitted edits (${formatPathPreview(unexpectedDirtySubs)}). Clean or commit them before restoring.`,
            paths: unexpectedDirtySubs,
          });
        }
      }
    }

    // R088: Also check assume-unchanged modifications before restore switch!
    if (!alreadyOnOriginal) {
      const hidden = detectAssumeUnchangedEdits(entry.cwd);
      if (!hidden.ok) {
        issues.push({
          alias: entry.alias,
          code: 'git.status-failed',
          message: `Unable to verify assume-unchanged files in "${entry.alias}": ${hidden.error}`,
        });
      } else if (hidden.modifiedPaths.length > 0) {
        issues.push({
          alias: entry.alias,
          code: 'worktree.assume-unchanged-modified',
          message: `Modified --assume-unchanged file(s) in "${entry.alias}" (${formatPathPreview(hidden.modifiedPaths)}) block safe restore.`,
          paths: hidden.modifiedPaths,
        });
      }

      const ig = detectIgnoredCollisions(entry.cwd, entry.originalHead);
      if (!ig.ok) {
        issues.push({
          alias: entry.alias,
          code: 'git.status-failed',
          message: ig.error ?? `Unable to check ignored file collisions in "${entry.alias}".`,
        });
      } else if (ig.collisions.length > 0) {
        issues.push({
          alias: entry.alias,
          code: 'worktree.ignored-collision',
          message: `Ignored local file(s) in "${entry.alias}" collide with tracked files on original checkout: ${formatPathPreview(ig.collisions)}. Move or back them up before restoring.`,
          paths: ig.collisions,
        });
      }
    }

    if (entry.originalBranch) {
      const tip = resolveCommit(entry.cwd, `refs/heads/${entry.originalBranch}`);
      if (!tip) {
        issues.push({
          alias: entry.alias,
          code: 'git.target-unavailable',
          message: `Original branch "${entry.originalBranch}" in "${entry.alias}" no longer exists locally.`,
        });
      } else if (tip !== entry.originalHead) {
        issues.push({
          alias: entry.alias,
          code: 'branch.moved',
          message: `Original branch "${entry.originalBranch}" in "${entry.alias}" moved from ${entry.originalHead.slice(0, 7)} to ${tip.slice(0, 7)}.`,
        });
      }
      if (!alreadyOnOriginal && isBranchCheckedOutElsewhere(entry.cwd, entry.originalBranch)) {
        issues.push({
          alias: entry.alias,
          code: 'git.branch-checked-out-elsewhere',
          message: `Original branch "${entry.originalBranch}" in "${entry.alias}" is currently checked out in another linked worktree.`,
        });
      }
    }

    if (!curBranch && curHead && curHead !== entry.targetHead && curHead !== entry.originalHead) {
      if (!isCommitReachableFromRetainedRefs(entry.cwd, curHead)) {
        issues.push({
          alias: entry.alias,
          code: 'detached.unreachable-commits',
          message: `Detached HEAD commit ${curHead.slice(0, 7)} in "${entry.alias}" would become unreachable. Create a branch or tag before restoring.`,
          commit: curHead,
        });
      }
    }

    if (entry.stashOid) {
      const owned = findOwnedStash(entry.cwd, entry.stashOid, entry.stashTag);
      if (!owned) {
        if (stashState === 'restoring') {
          issues.push({
            alias: entry.alias,
            code: 'stash.reconcile-required',
            message: `Saved stash ${entry.stashOid.slice(0, 7)} for "${entry.alias}" is no longer in git stash list after a prior interrupted restore (${entry.phase}). Verify your working tree changes and reconcile manually.`,
          });
        } else {
          issues.push({
            alias: entry.alias,
            code: 'stash.missing',
            message: `Saved stash ${entry.stashOid.slice(0, 7)} for "${entry.alias}" is missing from git stash list. Reconcile manually before restoring.`,
          });
        }
      }
    }
  }
  return issues;
}

function restoreJournalUnlocked(options: {
  journalPath: string;
  expectedOperationId?: string;
  allowPartialRollback?: boolean;
  unsavedPathsByAlias?: Record<string, string[]>;
  onProgress?: () => void;
  faultInject?: (boundary: SwitchFaultBoundary, entry: CheckoutJournalEntry) => void;
}): { ok: boolean; issues: PreflightIssue[]; restoredAliases: string[] } {
  const inspected = inspectRecoveryJournal(options.journalPath);
  if (inspected.status === 'corrupted') {
    return {
      ok: false,
      issues: [
        {
          alias: 'workspace',
          code: 'journal.corrupted',
          message: `${inspected.error} Original journal file was preserved for manual inspection.`,
        },
      ],
      restoredAliases: [],
    };
  }
  if (inspected.status !== 'active') {
    if (options.expectedOperationId) {
      return {
        ok: false,
        issues: [
          {
            alias: 'workspace',
            code: 'journal.operation-changed',
            message: `Recovery journal operation "${options.expectedOperationId}" is no longer active (it may have been restored in another window).`,
          },
        ],
        restoredAliases: [],
      };
    }
    return { ok: true, issues: [], restoredAliases: [] };
  }
  const journal = inspected.journal;

  if (options.expectedOperationId && journal.operationId !== options.expectedOperationId) {
    return {
      ok: false,
      issues: [
        {
          alias: journal.entries[0]?.alias ?? 'workspace',
          code: 'journal.operation-changed',
          message: `Active recovery journal changed from "${options.expectedOperationId}" to "${journal.operationId}" in another window. Re-inspect and confirm the current operation before restoring.`,
        },
      ],
      restoredAliases: [],
    };
  }

  if (!options.allowPartialRollback) {
    const issues = preflightRestoreCheckouts(journal, options.unsavedPathsByAlias);
    if (issues.length > 0) {
      return { ok: false, issues, restoredAliases: [] };
    }
  }

  const restoredAliases: string[] = [];
  const issues: PreflightIssue[] = [];

  for (const entry of journal.entries) {
    options.onProgress?.();
    if (entry.phase === 'restored') continue;

    // R096: `pending` entries were NEVER touched by Newview — mark restored unconditionally without touching the repo!
    if (entry.phase === 'pending') {
      entry.phase = 'restored';
      writeJournalAtomically(options.journalPath, journal);
      restoredAliases.push(entry.alias);
      continue;
    }

    if (
      !isSafeGitRefInput(entry.originalHead) ||
      !isSafeGitRefInput(entry.targetHead) ||
      (entry.originalBranch !== null && !isSafeGitRefInput(entry.originalBranch))
    ) {
      issues.push({
        alias: entry.alias,
        code: 'journal.corrupted',
        message: `Refusing unsafe Git ref/head in recovery journal entry "${entry.alias}"; journal retained.`,
      });
      continue;
    }

    // Crash reconciliation during `'stashing'` (also handles N205/R089 locked untracked file recovery!)
    if (entry.phase === 'stashing' && !entry.stashOid && entry.stashTag) {
      if (recoverFailedStashPush(entry, entry.stashTag)) {
        entry.phase = 'restored';
        writeJournalAtomically(options.journalPath, journal);
        restoredAliases.push(entry.alias);
        continue;
      }
      const recovered = findOwnedStash(entry.cwd, null, entry.stashTag);
      if (recovered) {
        entry.stashOid = recovered.oid;
        entry.stashState = 'stashed';
        entry.phase = 'stashed';
        writeJournalAtomically(options.journalPath, journal);
      }
    }

    // Preserve stashState separately so `restoring-branch` never clobbers `applied`/`dropped` (R097)!
    const stashState = getEffectiveStashState(entry);
    if (!entry.stashState) entry.stashState = stashState;

    // R097: Finalize cleanly without switching the user's current branch if stash was ALREADY dropped!
    if (stashState === 'dropped' || entry.phase === 'stash-dropped') {
      entry.phase = 'restored';
      writeJournalAtomically(options.journalPath, journal);
      restoredAliases.push(entry.alias);
      continue;
    }

    // R097: Drop already-applied stash cleanly without touching HEAD/branch or re-applying!
    if (stashState === 'applied' || entry.phase === 'stash-applied') {
      const dropTarget = findOwnedStash(entry.cwd, entry.stashOid, entry.stashTag);
      if (!dropTarget) {
        issues.push({
          alias: entry.alias,
          code: 'stash.reconcile-required',
          message: `Saved stash ${entry.stashOid?.slice(0, 7) ?? '(unknown)'} for "${entry.alias}" was already applied but is no longer in git stash list; verify working tree and reconcile manually.`,
        });
        continue;
      }
      const dropRes = gitTryTextUserWorktree(entry.cwd, ['stash', 'drop', '-q', dropTarget.ref], {
        allowOptionalLocks: true,
      });
      if (!dropRes.ok) {
        issues.push({
          alias: entry.alias,
          code: 'stash.drop-failed',
          message: `Failed to drop already-applied stash ${dropTarget.oid.slice(0, 7)} in "${entry.alias}": ${dropRes.stderr.trim()}`,
        });
        continue;
      }
      entry.stashState = 'dropped';
      entry.phase = 'stash-dropped';
      writeJournalAtomically(options.journalPath, journal);
      options.faultInject?.('after-stash-drop', entry);

      entry.phase = 'restored';
      writeJournalAtomically(options.journalPath, journal);
      restoredAliases.push(entry.alias);
      continue;
    }

    const curBranch = gitTryText(entry.cwd, ['branch', '--show-current']).stdout.trim();
    const curHead = resolveCommit(entry.cwd, 'HEAD');
    const alreadyOnOriginal = entry.originalBranch
      ? curBranch === entry.originalBranch && curHead === entry.originalHead
      : curBranch === '' && curHead === entry.originalHead;
    const toleratedSet = new Set(entry.toleratedPreIgnoredPaths ?? []);

    if (alreadyOnOriginal) {
      // N054/N203/R094: Even when HEAD is still on original (e.g. switch aborted mid-checkout before moving HEAD,
      // or previous restore moved HEAD yet left a locked file), verify cleanliness and repair ONLY verified residual files!
      if (entry.phase === 'switching' || entry.phase === 'restoring-branch') {
        const st = getWorktreeStatus(entry.cwd);
        if (!st.ok) {
          issues.push({
            alias: entry.alias,
            code: 'git.status-failed',
            message: `Unable to verify worktree cleanliness in "${entry.alias}": ${st.error}`,
          });
          continue;
        }
        const effectiveUntracked = st.untrackedPaths.filter(p => !toleratedSet.has(p));
        const effectiveDirty = [...st.trackedPaths, ...effectiveUntracked];
        if (effectiveDirty.length > 0) {
          const matchTarget = checkPathsMatchCommitBlobs(entry.cwd, effectiveDirty, entry.targetHead);
          let repaired = false;
          if (matchTarget.allMatch) {
            repaired = true;
            if (st.trackedPaths.length > 0) {
              const coOrig = gitTryTextUserWorktree(
                entry.cwd,
                ['checkout', entry.originalHead, '--', ...st.trackedPaths],
                { allowOptionalLocks: true },
              );
              if (!coOrig.ok) repaired = false;
            }
            for (const ut of effectiveUntracked) {
              try {
                rmSync(join(entry.cwd, ut), { force: true });
              } catch {
                repaired = false;
              }
            }
            if (repaired) {
              const recheck = getWorktreeStatus(entry.cwd);
              const stillDirty = [
                ...recheck.trackedPaths,
                ...recheck.untrackedPaths.filter(p => !toleratedSet.has(p)),
              ];
              if (!recheck.ok || stillDirty.length > 0) repaired = false;
            }
          }
          if (!repaired) {
            issues.push({
              alias: entry.alias,
              code: 'git.switch-incomplete',
              message: `Partial checkout in "${entry.alias}" left residual/dirty file(s) (${formatPathPreview(effectiveDirty)}); journal retained without applying stash.`,
              paths: effectiveDirty,
            });
            continue;
          }
        }
      }
    } else {
      entry.phase = 'restoring-branch';
      writeJournalAtomically(options.journalPath, journal);

      // N204/N329 (04-decisiones.md:277): If rollback/restore sees tracked dirty files that ALREADY match
      // `entry.originalHead`'s blobs on disk (e.g. a Windows-locked file that `git switch` couldn't unlink),
      // update ONLY their index entries via `git update-index --cacheinfo` so `git switch` back to `originalHead`
      // never needs to unlink/rewrite the locked file and succeeds cleanly!
      if (options.allowPartialRollback || entry.phase === 'restoring-branch') {
        const preBackSt = getWorktreeStatus(entry.cwd);
        const preBackUntracked = preBackSt.untrackedPaths.filter(p => !toleratedSet.has(p));
        if (preBackSt.ok && preBackSt.trackedPaths.length > 0 && preBackUntracked.length === 0) {
          const origMatch = checkPathsMatchCommitBlobs(entry.cwd, preBackSt.trackedPaths, entry.originalHead);
          if (origMatch.allMatch) {
            for (const p of preBackSt.trackedPaths) {
              const origEntry = origMatch.entries.get(p);
              if (origEntry) {
                gitTryTextUserWorktree(
                  entry.cwd,
                  ['update-index', '--cacheinfo', `${origEntry.mode},${origEntry.oid},${p}`],
                  { allowOptionalLocks: true },
                );
              }
            }
          }
        }
      }

      if (
        !isSafeGitRefInput(entry.originalHead) ||
        (entry.originalBranch !== null && !isSafeGitRefInput(entry.originalBranch))
      ) {
        issues.push({
          alias: entry.alias,
          code: 'journal.corrupted',
          message: `Refusing unsafe original ref/head in recovery journal entry "${entry.alias}"; journal retained.`,
        });
        continue;
      }
      const swArgs = entry.originalBranch
        ? ['switch', '-q', '--no-overwrite-ignore', entry.originalBranch]
        : ['switch', '-q', '--no-overwrite-ignore', '--detach', entry.originalHead];
      const sw = gitTryTextUserWorktree(entry.cwd, swArgs, { allowOptionalLocks: true });
      const verified = verifySwitchLanded(entry.cwd, entry.originalBranch, entry.originalHead, toleratedSet);

      // R095: Re-read HEAD even on exit != 0 (e.g. hook failure); proceed if landed cleanly
      // R094: Refuse to mark restored if switch exited 0 yet left locked/mixed files in worktree!
      if (!verified.landed || !verified.clean) {
        issues.push({
          alias: entry.alias,
          code: verified.landed ? 'git.switch-incomplete' : 'git.operation-in-progress',
          message: !sw.ok
            ? `Failed to switch "${entry.alias}" back to original checkout: ${sw.stderr}`
            : `Switch back in "${entry.alias}" left modified/locked files (${formatPathPreview(verified.dirtyPaths)}); journal retained.`,
          ...(verified.dirtyPaths.length > 0 ? { paths: verified.dirtyPaths } : {}),
        });
        continue;
      }
    }

    // Reapply operation-owned stash preserving index & verify drop
    const expectedStash = Boolean(entry.stashOid);
    const owned = entry.stashOid || entry.stashTag ? findOwnedStash(entry.cwd, entry.stashOid, entry.stashTag) : null;

    if (expectedStash && !owned) {
      issues.push({
        alias: entry.alias,
        code: entry.stashState === 'restoring' ? 'stash.reconcile-required' : 'stash.missing',
        message: `Owned stash ${entry.stashOid!.slice(0, 7)} in "${entry.alias}" was not found in git stash list; recovery journal retained.`,
      });
      continue;
    }

    if (owned) {
      entry.stashOid = owned.oid;
      entry.stashState = 'restoring';
      entry.phase = 'restoring-stash';
      writeJournalAtomically(options.journalPath, journal);

      const st = getWorktreeStatus(entry.cwd);
      if (!st.ok) {
        issues.push({
          alias: entry.alias,
          code: 'git.status-failed',
          message: `Unable to read working tree status in "${entry.alias}" before reapplying stash: ${st.error}`,
        });
        continue;
      }
      const effectiveBeforeApply = [
        ...st.trackedPaths,
        ...st.untrackedPaths.filter(p => !toleratedSet.has(p)),
      ];
      // N203/N205: ALWAYS check worktree cleanliness before `git stash apply`, even during `allowPartialRollback`!
      if (effectiveBeforeApply.length > 0) {
        issues.push({
          alias: entry.alias,
          code: 'worktree.dirty',
          message: `Worktree "${entry.alias}" already has changes (${formatPathPreview(effectiveBeforeApply)}) while stash ${owned.oid.slice(0, 7)} is still present; reconcile manually (stash preserved).`,
          paths: effectiveBeforeApply,
        });
        continue;
      }

      const apply = gitTryTextUserWorktree(entry.cwd, ['stash', 'apply', '--index', owned.oid], {
        allowOptionalLocks: true,
      });
      if (!apply.ok) {
        issues.push({
          alias: entry.alias,
          code: 'stash.conflict',
          message: `Conflict applying saved stash ${owned.oid.slice(0, 7)} in "${entry.alias}"; stash and recovery journal preserved.`,
        });
        continue;
      }

      entry.stashState = 'applied';
      entry.phase = 'stash-applied';
      writeJournalAtomically(options.journalPath, journal);
      options.faultInject?.('before-stash-drop', entry);

      const dropTarget = findOwnedStash(entry.cwd, owned.oid, entry.stashTag);
      if (!dropTarget) {
        issues.push({
          alias: entry.alias,
          code: 'stash.reconcile-required',
          message: `Saved stash ${owned.oid.slice(0, 7)} vanished before drop in "${entry.alias}"; recovery journal retained.`,
        });
        continue;
      }
      const dropRes = gitTryTextUserWorktree(entry.cwd, ['stash', 'drop', '-q', dropTarget.ref], {
        allowOptionalLocks: true,
      });
      if (!dropRes.ok) {
        issues.push({
          alias: entry.alias,
          code: 'stash.drop-failed',
          message: `Failed to drop applied stash ${owned.oid.slice(0, 7)} in "${entry.alias}": ${dropRes.stderr.trim()}`,
        });
        continue;
      }

      entry.stashState = 'dropped';
      entry.phase = 'stash-dropped';
      writeJournalAtomically(options.journalPath, journal);
      options.faultInject?.('after-stash-drop', entry);
    }

    entry.phase = 'restored';
    writeJournalAtomically(options.journalPath, journal);
    restoredAliases.push(entry.alias);
  }

  clearIgnoredCollisionCache();
  const allRestored = journal.entries.every(e => e.phase === 'restored');
  if (allRestored && issues.length === 0) {
    rmSync(options.journalPath, { force: true });
  }
  return { ok: allRestored && issues.length === 0, issues, restoredAliases };
}

export function restoreCheckoutsFromJournal(options: {
  journalPath?: string;
  expectedOperationId?: string;
  allowPartialRollback?: boolean;
  unsavedPathsByAlias?: Record<string, string[]>;
  forceTakeOverLock?: boolean;
  faultInject?: (boundary: SwitchFaultBoundary, entry: CheckoutJournalEntry) => void;
} = {}): { ok: boolean; issues: PreflightIssue[]; restoredAliases: string[] } {
  const journalPath = options.journalPath ?? defaultRecoveryJournalPath();
  const operationId = `nv-restore-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;

  const journalLockRes = acquireExclusiveLock(`${journalPath}.lock`, operationId, {
    forceTakeOver: options.forceTakeOverLock,
  });
  if (!journalLockRes.ok) {
    return {
      ok: false,
      issues: [
        {
          alias: 'workspace',
          code: 'worktree.locked',
          message: formatLockedMessage('Checkout recovery journal', journalLockRes),
          staleLockSuspected: journalLockRes.staleSuspected,
        },
      ],
      restoredAliases: [],
    };
  }

  const lockHandles: ExclusiveLockHandle[] = [journalLockRes.handle];
  const touchAllHeartbeats = () => {
    for (const h of lockHandles) h.touchHeartbeat();
  };
  try {
    const inspected = inspectRecoveryJournal(journalPath);
    if (inspected.status === 'corrupted') {
      return {
        ok: false,
        issues: [
          {
            alias: 'workspace',
            code: 'journal.corrupted',
            message: `${inspected.error} Original journal file was preserved for manual inspection.`,
          },
        ],
        restoredAliases: [],
      };
    }
    if (inspected.status !== 'active') {
      if (options.expectedOperationId) {
        return {
          ok: false,
          issues: [
            {
              alias: 'workspace',
              code: 'journal.operation-changed',
              message: `Recovery journal operation "${options.expectedOperationId}" is no longer active.`,
            },
          ],
          restoredAliases: [],
        };
      }
      return { ok: true, issues: [], restoredAliases: [] };
    }
    const journal = inspected.journal;
    if (options.expectedOperationId && journal.operationId !== options.expectedOperationId) {
      return {
        ok: false,
        issues: [
          {
            alias: journal.entries[0]?.alias ?? 'workspace',
            code: 'journal.operation-changed',
            message: `Active recovery journal changed from "${options.expectedOperationId}" to "${journal.operationId}" in another window. Re-inspect before restoring.`,
          },
        ],
        restoredAliases: [],
      };
    }

    for (const entry of journal.entries) {
      if (entry.phase === 'restored' || entry.phase === 'pending') continue;
      if (existsSync(entry.cwd)) {
        const wtLockRes = acquireWorktreeLock(entry.cwd, operationId, { forceTakeOver: options.forceTakeOverLock });
        if (!wtLockRes.ok) {
          return {
            ok: false,
            issues: [
              {
                alias: entry.alias,
                code: 'worktree.locked',
                message: formatLockedMessage(`Worktree "${entry.alias}"`, wtLockRes),
                staleLockSuspected: wtLockRes.staleSuspected,
              },
            ],
            restoredAliases: [],
          };
        }
        lockHandles.push(wtLockRes.handle);
      }
    }

    return restoreJournalUnlocked({
      journalPath,
      expectedOperationId: options.expectedOperationId,
      allowPartialRollback: options.allowPartialRollback,
      unsavedPathsByAlias: options.unsavedPathsByAlias,
      onProgress: touchAllHeartbeats,
      faultInject: options.faultInject,
    });
  } finally {
    for (let i = lockHandles.length - 1; i >= 0; i--) {
      lockHandles[i].release();
    }
  }
}
