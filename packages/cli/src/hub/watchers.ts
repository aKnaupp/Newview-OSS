import { existsSync, lstatSync, readdirSync, watch, type FSWatcher } from 'node:fs';
import { dirname, join } from 'node:path';
import { canonicalizeFsPath, resolveGitDirFast } from '@newview/git';

export interface RepoWatchChangeEvent {
  repoPath: string;
  reason: 'git' | 'guides' | 'config';
}

interface RepoWatchRecord {
  repoPath: string;
  guidesRelDir: string;
  watchers: FSWatcher[];
  watchedDirs: string[];
  debounceTimer: ReturnType<typeof setTimeout> | null;
  pendingReason: RepoWatchChangeEvent['reason'] | null;
}

const WATCHED_GIT_DIR_FILES = new Set(['HEAD', 'index', 'MERGE_HEAD', 'REBASE_HEAD']);
const WATCHED_NEWVIEW_CONFIG_FILES = new Set(['config.yaml', 'workbench.yaml', 'local-setup.yaml', 'policy.lock.yaml']);
const MAX_WATCH_DEPTH = 6;
const MAX_REF_SUBDIRS = 48;
const MAX_GUIDE_SUBDIRS = 64;

function isSafeRealDir(dirPath: string): boolean {
  try {
    if (!existsSync(dirPath)) return false;
    const st = lstatSync(dirPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

function collectConfinedSubdirs(rootDir: string, maxDepth: number, maxDirs: number): string[] {
  const result: string[] = [];
  if (!isSafeRealDir(rootDir)) return result;

  const queue: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];
  while (queue.length > 0 && result.length < maxDirs) {
    const current = queue.shift()!;
    result.push(current.dir);
    if (current.depth >= maxDepth) continue;
    let entries: string[];
    try {
      entries = readdirSync(current.dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (result.length + queue.length >= maxDirs) break;
      if (name === '.git' || name === 'node_modules') continue;
      const child = join(current.dir, name);
      if (isSafeRealDir(child)) {
        queue.push({ dir: child, depth: current.depth + 1 });
      }
    }
  }
  return result;
}

function isIgnoredTransientFile(filename: string | null): boolean {
  if (!filename) return false;
  const lower = filename.toLowerCase();
  if (lower.endsWith('.lock') || lower.endsWith('.tmp') || lower.endsWith('.swp') || lower.endsWith('~')) {
    return true;
  }
  if (lower === 'fetch_head' || lower === 'commit_editmsg' || lower === 'orig_head' || lower === 'auto_merge') {
    return true;
  }
  return false;
}

/**
 * Surgical, worktree-aware, symlink-safe repository file watcher for Newview Hub:
 * - Watches `gitInfo.gitDir` (filtering `HEAD`, `index`, `MERGE_HEAD`, `REBASE_HEAD`),
 *   `gitInfo.commonDir` (`packed-refs`), and bounded nested `refs/heads` + `refs/remotes`
 *   directories so linked worktrees and slash-namespaced branches (`feat/foo`) refresh reliably
 *   while ignoring noisy `.lock` / `FETCH_HEAD` / `COMMIT_EDITMSG` churn.
 * - Watches `.newview` config files and a confined recursive walk of `.newview/reviews` (skipping symlinks).
 * - Provides ref-counted self-write suppression so Hub's own YAML/Git mutations never cause refresh flashes.
 */
export class RepoWatcherManager {
  private readonly records = new Map<string, RepoWatchRecord>();
  private readonly debounceMs: number;
  private readonly onChange: (event: RepoWatchChangeEvent) => void;
  private activeSelfWrites = 0;
  private suppressUntil = 0;

  constructor(options: {
    onChange: (event: RepoWatchChangeEvent) => void;
    debounceMs?: number;
  }) {
    this.onChange = options.onChange;
    this.debounceMs = options.debounceMs ?? 350;
  }

  beginSelfWrite(): void {
    this.activeSelfWrites++;
  }

  endSelfWrite(cooldownMs = 1200): void {
    this.activeSelfWrites = Math.max(0, this.activeSelfWrites - 1);
    this.suppressUntil = Math.max(this.suppressUntil, Date.now() + cooldownMs);
  }

  isSuppressed(): boolean {
    return this.activeSelfWrites > 0 || Date.now() < this.suppressUntil;
  }

  async withSelfWriteSuppression<T>(fn: () => Promise<T> | T, cooldownMs = 1200): Promise<T> {
    this.beginSelfWrite();
    try {
      return await fn();
    } finally {
      this.endSelfWrite(cooldownMs);
    }
  }

  watchRepo(repoPath: string, guidesRelDir: string): void {
    const key = canonicalizeFsPath(repoPath);
    const existing = this.records.get(key);
    if (existing && existing.guidesRelDir === guidesRelDir) {
      return;
    }
    this.unwatchRepo(repoPath);

    const record: RepoWatchRecord = {
      repoPath,
      guidesRelDir,
      watchers: [],
      watchedDirs: [],
      debounceTimer: null,
      pendingReason: null,
    };
    this.records.set(key, record);
    this.attachWatchers(record);
  }

  unwatchRepo(repoPath: string): void {
    const key = canonicalizeFsPath(repoPath);
    const existing = this.records.get(key);
    if (!existing) return;
    this.closeRecordWatchers(existing);
    this.records.delete(key);
  }

  getWatchedDirs(repoPath: string): string[] {
    const key = canonicalizeFsPath(repoPath);
    return [...(this.records.get(key)?.watchedDirs ?? [])];
  }

  dispose(): void {
    for (const rec of this.records.values()) {
      this.closeRecordWatchers(rec);
    }
    this.records.clear();
  }

  private closeRecordWatchers(record: RepoWatchRecord): void {
    if (record.debounceTimer) {
      clearTimeout(record.debounceTimer);
      record.debounceTimer = null;
    }
    for (const w of record.watchers) {
      try {
        w.close();
      } catch {
        // Ignore close errors
      }
    }
    record.watchers = [];
    record.watchedDirs = [];
  }

  private reattachWatchers(record: RepoWatchRecord): void {
    const key = canonicalizeFsPath(record.repoPath);
    if (this.records.get(key) !== record) return;
    const savedReason = record.pendingReason;
    const savedTimer = record.debounceTimer;
    for (const w of record.watchers) {
      try {
        w.close();
      } catch {
        // Ignore
      }
    }
    record.watchers = [];
    record.watchedDirs = [];
    record.pendingReason = savedReason;
    record.debounceTimer = savedTimer;
    this.attachWatchers(record);
  }

  private scheduleChange(record: RepoWatchRecord, reason: RepoWatchChangeEvent['reason']): void {
    if (this.isSuppressed()) return;
    record.pendingReason = reason;
    if (record.debounceTimer) clearTimeout(record.debounceTimer);
    record.debounceTimer = setTimeout(() => {
      record.debounceTimer = null;
      const fireReason = record.pendingReason ?? reason;
      record.pendingReason = null;
      if (this.isSuppressed()) return;
      const key = canonicalizeFsPath(record.repoPath);
      if (this.records.get(key) !== record) return;
      this.onChange({ repoPath: record.repoPath, reason: fireReason });
    }, this.debounceMs);
    record.debounceTimer.unref?.();
  }

  private addWatcher(
    record: RepoWatchRecord,
    dirPath: string,
    handler: (eventType: string, filename: string | null) => void,
  ): void {
    if (!isSafeRealDir(dirPath)) return;
    if (record.watchedDirs.includes(dirPath)) return;
    try {
      const watcher = watch(dirPath, { persistent: false }, (eventType, fname) => {
        const name = typeof fname === 'string' ? fname : fname ? String(fname) : null;
        handler(eventType, name);
      });
      watcher.on('error', () => {
        // Ignore transient watcher errors (e.g. deleted subdir during rebase)
      });
      record.watchers.push(watcher);
      record.watchedDirs.push(dirPath);
    } catch {
      // Ignore platform watcher limits or missing dir
    }
  }

  private attachWatchers(record: RepoWatchRecord): void {
    const gitInfo = resolveGitDirFast(record.repoPath);
    if (gitInfo) {
      const sameDir = canonicalizeFsPath(gitInfo.gitDir) === canonicalizeFsPath(gitInfo.commonDir);
      // 1. Primary gitDir watcher: HEAD, index, MERGE_HEAD, REBASE_HEAD (and packed-refs / reftable if sameDir)
      this.addWatcher(record, gitInfo.gitDir, (eventType, filename) => {
        if (isIgnoredTransientFile(filename)) return;
        if (!filename) {
          this.scheduleChange(record, 'git');
          return;
        }
        if (sameDir && filename === 'reftable' && eventType === 'rename' && isSafeRealDir(join(gitInfo.gitDir, 'reftable'))) {
          this.reattachWatchers(record);
          this.scheduleChange(record, 'git');
          return;
        }
        if (WATCHED_GIT_DIR_FILES.has(filename) || (sameDir && filename === 'packed-refs')) {
          this.scheduleChange(record, 'git');
        }
      });

      // 2. Linked worktree commonDir watcher: packed-refs + reftable creation
      if (!sameDir) {
        this.addWatcher(record, gitInfo.commonDir, (eventType, filename) => {
          if (isIgnoredTransientFile(filename)) return;
          if (filename === 'reftable' && eventType === 'rename' && isSafeRealDir(join(gitInfo.commonDir, 'reftable'))) {
            this.reattachWatchers(record);
            this.scheduleChange(record, 'git');
            return;
          }
          if (!filename || filename === 'packed-refs') {
            this.scheduleChange(record, 'git');
          }
        });
      }

      // 2b. Git 2.45+ reftable backend watcher: <commonDir>/reftable/tables.list
      const reftableDir = join(gitInfo.commonDir, 'reftable');
      if (isSafeRealDir(reftableDir)) {
        this.addWatcher(record, reftableDir, (_eventType, filename) => {
          if (isIgnoredTransientFile(filename)) return;
          if (!filename || filename === 'tables.list' || filename.endsWith('.ref')) {
            this.scheduleChange(record, 'git');
          }
        });
      }

      // 3. Nested refs/heads and refs/remotes under commonDir (handles linked worktrees & slash branches like feat/foo)
      const refsRoots = [
        join(gitInfo.commonDir, 'refs', 'heads'),
        join(gitInfo.commonDir, 'refs', 'remotes'),
      ];
      let refBudget = MAX_REF_SUBDIRS;
      for (const refsRoot of refsRoots) {
        if (refBudget <= 0) break;
        const refDirs = collectConfinedSubdirs(refsRoot, MAX_WATCH_DEPTH, refBudget);
        refBudget -= refDirs.length;
        for (const rDir of refDirs) {
          this.addWatcher(record, rDir, (eventType, filename) => {
            if (isIgnoredTransientFile(filename)) return;
            if (eventType === 'rename' && filename && isSafeRealDir(join(rDir, filename))) {
              this.reattachWatchers(record);
            }
            this.scheduleChange(record, 'git');
          });
        }
      }
    }

    // 4. Confined .newview/reviews watcher + .newview parent config/directory watcher
    const guidesAbs = join(record.repoPath, record.guidesRelDir);
    const guidesParent = dirname(guidesAbs);
    const guidesBaseName = guidesAbs.slice(guidesParent.length).replace(/^[/\\]+/, '');

    if (isSafeRealDir(guidesParent)) {
      this.addWatcher(record, guidesParent, (eventType, filename) => {
        if (isIgnoredTransientFile(filename)) return;
        if (filename && filename === guidesBaseName && eventType === 'rename') {
          this.reattachWatchers(record);
          this.scheduleChange(record, 'guides');
          return;
        }
        if (!filename || WATCHED_NEWVIEW_CONFIG_FILES.has(filename)) {
          this.scheduleChange(record, 'config');
        }
      });
    }

    if (isSafeRealDir(guidesAbs)) {
      const guideDirs = collectConfinedSubdirs(guidesAbs, MAX_WATCH_DEPTH, MAX_GUIDE_SUBDIRS);
      for (const gDir of guideDirs) {
        this.addWatcher(record, gDir, (eventType, filename) => {
          if (isIgnoredTransientFile(filename)) return;
          if (eventType === 'rename' && filename && isSafeRealDir(join(gDir, filename))) {
            this.reattachWatchers(record);
          }
          if (!filename || filename.endsWith('.newview.yaml') || eventType === 'rename') {
            this.scheduleChange(record, 'guides');
          }
        });
      }
    }
  }
}
