import { spawn } from 'node:child_process';
import { lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  canonicalizeFsPath,
  computeAnchor,
  expandRef,
  getBoundedCacheEntry,
  loadV1,
  MAX_V1_DOCUMENT_BYTES,
  parseAndScanV1,
  scanGuideSecrets,
  setBoundedCacheEntry,
  type Anchor,
  type ConfigDoc,
  type GuideDoc,
  type SecretFinding,
  type SymbolInfo,
} from '@newview/core';
import {
  buildBareGitDirPrefix,
  buildSafeConfigFlags,
  buildSafeGitEnv,
  checkObjectsBatch,
  decodeStrictUtf8Text,
  getRepoRemotes,
  gitTryText,
  hashWorkingFileClean,
  isBareGitRepo,
  isInsideRoot,
  isSafeGitRefInput,
  listTreePaths,
  listTreePathsStrict,
  readBlobBytes,
  readBlobsBatch,
  readConfinedWorkingFile,
  readStagedBlob,
  readTreeEntry,
  recordGitSpawn,
  resolveCommit,
  resolveGitBinary,
  resolveGitDirFast,
  resolveHeadFast,
  resolveRefFast,
} from './exec.js';

/** Unified confined-file limit matching `@newview/core`'s `MAX_V1_DOCUMENT_BYTES` (16 MiB). */
export const MAX_CONFINED_FILE_BYTES = MAX_V1_DOCUMENT_BYTES;
export const MAX_GUIDE_DISCOVERY_DEPTH = 16;
export const MAX_GUIDE_DISCOVERY_FILES = 5000;

function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

/**
 * Safely reads a file strictly confined inside `root` (walking every path segment beneath
 * `realpathSync(root)` to reject `..`, escaping/dangling symlinks, non-regular files, and files
 * exceeding `maxBytes`, while preserving symlinked/junctioned `root` directories per `R321`).
 */
export function safeReadConfinedFile(
  root: string,
  relPath: string,
  maxBytes = MAX_CONFINED_FILE_BYTES,
): Buffer | null {
  const res = readConfinedWorkingFile(root, relPath, maxBytes);
  return res.ok ? res.bytes : null;
}

/**
 * Recursively discovers `*.newview.yaml` files under `guidesDir` strictly confined inside `root`.
 * Consistently skips ALL symbolic links (both `guidesDir` itself and nested files/directories),
 * ignores non-directory `guidesDir` (`ENOTDIR`), bounds depth (`16`), file count (`5,000`), and
 * size (`16 MiB`), and returns sorted POSIX repo-relative paths.
 */
export function listGuidesRecursiveConfined(root: string, guidesDir: string): string[] {
  const out: string[] = [];
  let canonRoot: string;
  try {
    canonRoot = safeRealpath(root);
  } catch {
    return out;
  }
  const startAbs = resolve(canonRoot, guidesDir);
  if (!isInsideRoot(canonRoot, startAbs)) return out;
  try {
    // Verify no ancestor segment between canonRoot and startAbs is a symlink either
    const relStart = relative(canonRoot, startAbs).split(sep).filter(Boolean);
    let cursor = canonRoot;
    for (const seg of relStart) {
      cursor = join(cursor, seg);
      const segStat = lstatSync(cursor);
      if (segStat.isSymbolicLink()) return out;
    }
    const startLstat = lstatSync(startAbs);
    if (startLstat.isSymbolicLink() || !startLstat.isDirectory()) return out;
  } catch {
    return out;
  }

  const visitedDirs = new Set<string>();
  const walk = (absDir: string, depth: number): void => {
    if (depth > MAX_GUIDE_DISCOVERY_DEPTH || out.length >= MAX_GUIDE_DISCOVERY_FILES) return;
    let realDir: string;
    try {
      realDir = realpathSync(absDir);
      if (!isInsideRoot(canonRoot, realDir) || visitedDirs.has(realDir)) return;
      visitedDirs.add(realDir);
    } catch {
      return;
    }
    let entries: string[];
    try {
      entries = readdirSync(realDir).sort();
    } catch {
      return;
    }
    for (const name of entries) {
      if (out.length >= MAX_GUIDE_DISCOVERY_FILES) break;
      const childAbs = join(realDir, name);
      try {
        const lst = lstatSync(childAbs);
        if (lst.isSymbolicLink()) {
          continue;
        }
        if (lst.isDirectory()) {
          walk(childAbs, depth + 1);
        } else if (lst.isFile() && name.endsWith('.newview.yaml') && lst.size <= MAX_CONFINED_FILE_BYTES) {
          out.push(relative(canonRoot, childAbs).replace(/\\/g, '/'));
        }
      } catch {
        // Skip unreadable entries
      }
    }
  };

  walk(startAbs, 0);
  return out.sort();
}

/**
 * Worktree-only helper returning the repository's configured `guidesDir` (falling back to `.newview/reviews`).
 */
export function resolveConfiguredGuidesDir(root: string): string {
  const bytes = safeReadConfinedFile(root, '.newview/config.yaml');
  if (bytes) {
    try {
      const cfg = loadV1<ConfigDoc>('config', bytes);
      return cfg.repository.guidesDir ?? '.newview/reviews';
    } catch {
      // Fallback
    }
  }
  return '.newview/reviews';
}

/**
 * Pure-Git tree discovery of `*.newview.yaml` guides at `ref` (supports bare repositories and
 * read-only ref inspection without touching the working tree). Skips symlinks (`120000`) and
 * submodules (`160000`) and caps results at `MAX_GUIDE_DISCOVERY_FILES`.
 */
export function listTreeGuides(
  cwd: string,
  ref = 'HEAD',
  guidesDir?: string,
): { commit: string | null; guidesDir: string; paths: string[] } {
  const commit = resolveCommit(cwd, ref);
  if (!commit) {
    return { commit: null, guidesDir: guidesDir ?? '.newview/reviews', paths: [] };
  }
  let targetDir = guidesDir;
  if (!targetDir) {
    const cfgEntry = readTreeEntry(cwd, commit, '.newview/config.yaml');
    if (cfgEntry && (cfgEntry.mode === '100644' || cfgEntry.mode === '100755')) {
      const cfgBytes = readBlobBytes(cwd, cfgEntry.oid);
      if (cfgBytes) {
        try {
          const cfg = loadV1<ConfigDoc>('config', cfgBytes);
          targetDir = cfg.repository.guidesDir ?? '.newview/reviews';
        } catch {
          // Fallback
        }
      }
    }
    targetDir ??= '.newview/reviews';
  }
  const listed = listTreePathsStrict(cwd, commit, targetDir);
  const entries = listed.ok ? listed.entries : listTreePaths(cwd, commit, targetDir);
  const paths = entries
    .filter(
      e =>
        (e.mode === '100644' || e.mode === '100755' || e.mode === '100664') &&
        e.path.endsWith('.newview.yaml'),
    )
    .map(e => e.path)
    .sort()
    .slice(0, MAX_GUIDE_DISCOVERY_FILES);
  return { commit, guidesDir: targetDir, paths };
}

export interface ActiveBranchGuidesInspection {
  /** All guides added/modified on the active branch relative to base OR dirty/untracked in worktree. */
  activeBranchPaths: Set<string>;
  /** Guides modified/staged/untracked in the working tree (should use live `mtimeMs`). */
  dirtyWorktreePaths: Set<string>;
  /** Untracked guides in the working tree (excluded from `git log` targets to avoid full-history scans). */
  untrackedPaths: Set<string>;
}

const activeBranchGuidesCache = new Map<string, ActiveBranchGuidesInspection>();
const MAX_ACTIVE_BRANCH_GUIDES_CACHE = 64;

function cloneActiveBranchInspection(src: ActiveBranchGuidesInspection): ActiveBranchGuidesInspection {
  return {
    activeBranchPaths: new Set(src.activeBranchPaths),
    dirtyWorktreePaths: new Set(src.dirtyWorktreePaths),
    untrackedPaths: new Set(src.untrackedPaths),
  };
}

/**
 * Inspects `*.newview.yaml` guides under `guidesDir` splitting committed branch additions/modifications
 * from local dirty/staged/untracked drafts so timestamp lookups never conflate committed branch
 * guides with working-tree edits and never scan full Git history for untracked files.
 */
export function inspectActiveBranchGuides(
  repoRoot: string,
  guidesDir: string,
  baseBranch = 'main',
  discoveredRelPaths?: string[],
): ActiveBranchGuidesInspection {
  const empty: ActiveBranchGuidesInspection = {
    activeBranchPaths: new Set(),
    dirtyWorktreePaths: new Set(),
    untrackedPaths: new Set(),
  };
  if (isBareGitRepo(repoRoot)) return empty;

  const gitDirs = resolveGitDirFast(repoRoot);
  // Fall back to `resolveCommit` when `resolveRefFast` returns `null` (e.g. Git 2.45+ reftable backend)
  const headTip = resolveHeadFast(repoRoot) ?? '';
  const baseTip = isSafeGitRefInput(baseBranch)
    ? resolveRefFast(repoRoot, `refs/remotes/origin/${baseBranch}`) ??
      resolveRefFast(repoRoot, `refs/heads/${baseBranch}`) ??
      resolveRefFast(repoRoot, baseBranch) ??
      resolveCommit(repoRoot, `refs/remotes/origin/${baseBranch}`) ??
      resolveCommit(repoRoot, `refs/heads/${baseBranch}`) ??
      resolveCommit(repoRoot, baseBranch) ??
      ''
    : '';

  let indexTag = '0';
  if (gitDirs) {
    try {
      const idxSt = statSync(join(gitDirs.gitDir, 'index'));
      indexTag = `${Math.trunc(idxSt.mtimeMs)}:${idxSt.size}`;
    } catch {
      // ignore
    }
  }

  const guidePaths = discoveredRelPaths ?? listGuidesRecursiveConfined(repoRoot, guidesDir);
  const sigParts: string[] = [];
  for (const rel of guidePaths) {
    try {
      const st = lstatSync(join(repoRoot, ...rel.split('/')));
      sigParts.push(`${rel}:${Math.trunc(st.mtimeMs)}:${st.size}`);
    } catch {
      sigParts.push(`${rel}:missing`);
    }
  }
  const cacheKey = `${repoRoot}\0${guidesDir}\0${baseBranch}\0${headTip}\0${baseTip}\0${indexTag}\0${sigParts.join('|')}`;
  const cached = activeBranchGuidesCache.get(cacheKey);
  if (cached) {
    return cloneActiveBranchInspection(cached);
  }

  const result = empty;

  // 1. Committed branch additions/modifications relative to base tip (skipped if on same commit)
  if (headTip && baseTip && headTip !== baseTip && isSafeGitRefInput(baseTip) && isSafeGitRefInput(headTip)) {
    const diffRes = gitTryText(repoRoot, [
      '--literal-pathspecs',
      'diff',
      '--name-only',
      '-z',
      '--diff-filter=ACMRT',
      '--end-of-options',
      `${baseTip}...${headTip}`,
      '--',
      guidesDir,
    ]);
    if (diffRes.ok && diffRes.stdout) {
      for (const p of diffRes.stdout.split('\0')) {
        if (p && p.endsWith('.newview.yaml')) {
          result.activeBranchPaths.add(p.replace(/\\/g, '/'));
        }
      }
    }
  }

  // 2. Local staged, modified, or untracked draft guides under guidesDir
  const statusRes = gitTryText(repoRoot, [
    '--literal-pathspecs',
    'status',
    '--porcelain=v1',
    '-z',
    '--untracked-files=all',
    '--',
    guidesDir,
  ]);
  if (statusRes.ok && statusRes.stdout) {
    const tokens = statusRes.stdout.split('\0');
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!tok || tok.length < 4) continue;
      const x = tok[0];
      const y = tok[1];
      const pathPart = tok.slice(3).replace(/\\/g, '/');
      if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
        // NUL porcelain format emits `XY <newPath>\0<oldPath>\0`; skip oldPath token
        i++;
      }
      if (x === 'D' && y === ' ') continue;
      if (pathPart.endsWith('.newview.yaml')) {
        result.activeBranchPaths.add(pathPart);
        result.dirtyWorktreePaths.add(pathPart);
        if (x === '?' && y === '?') {
          result.untrackedPaths.add(pathPart);
        }
      }
    }
  }

  if (activeBranchGuidesCache.size >= MAX_ACTIVE_BRANCH_GUIDES_CACHE) {
    const oldest = activeBranchGuidesCache.keys().next().value;
    if (oldest) activeBranchGuidesCache.delete(oldest);
  }
  activeBranchGuidesCache.set(cacheKey, cloneActiveBranchInspection(result));
  return result;
}

/**
 * Detects `*.newview.yaml` guides under `guidesDir` that are added/modified on the active branch
 * relative to `baseBranch` (`origin/<baseBranch>` preferred) or uncommitted/untracked in the
 * working tree. Uses pure-FS ref checks and an in-memory cache keyed on `(repoRoot, headTip,
 * baseTip, gitIndexMtime, discoveredGuidesSig)` so repeated sidebar ticks incur 0 Git spawns.
 */
export function detectActiveBranchGuidePaths(
  repoRoot: string,
  guidesDir: string,
  baseBranch = 'main',
  discoveredRelPaths?: string[],
): Set<string> {
  return inspectActiveBranchGuides(repoRoot, guidesDir, baseBranch, discoveredRelPaths).activeBranchPaths;
}

export function clearActiveBranchGuidesCache(): void {
  activeBranchGuidesCache.clear();
}

interface CachedGuideTimestamps {
  timestampsMs: Map<string, number>;
  complete: boolean;
}

const guideTimestampsCache = new Map<string, CachedGuideTimestamps>();
const MAX_GUIDE_TIMESTAMPS_CACHE = 64;
const DEFAULT_GUIDE_LOG_BUDGET_MS = 1500;

export function clearGuideTimestampsCache(): void {
  guideTimestampsCache.clear();
}

function normalizePosixRelPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+|\/+$/g, '');
}

/**
 * Streams a single batched `git log` under Profile A to determine the most recent commit timestamp
 * (in epoch ms) for each tracked guide path under `guidesDir`. Excludes untracked files before
 * spawning, kills `git` immediately once all targets are resolved (or when `budgetMs` elapses),
 * and caches results by `(canonRepoRoot, headTip, posixGuidesDir)` for 0 warm spawns.
 */
export async function collectGuideLastTouchedTimestampsAsync(
  repoRoot: string,
  guidesDir: string,
  trackedRelPaths: string[],
  options: { isBare?: boolean; budgetMs?: number } = {},
): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  if (trackedRelPaths.length === 0) return result;

  const isBare = options.isBare ?? isBareGitRepo(repoRoot);
  const headTip = resolveHeadFast(repoRoot);
  if (!headTip) return result;

  const posixGuidesDir = normalizePosixRelPath(guidesDir) || '.newview/reviews';
  const canonRoot = canonicalizeFsPath(repoRoot);
  const cacheKey = `${canonRoot}\0${headTip}\0${posixGuidesDir}`;

  // Map normalized target key -> canonical requested relPath(s)
  const isWin = process.platform === 'win32';
  const lookupByKey = new Map<string, string[]>();
  const normalizedTargets: string[] = [];
  for (const rel of trackedRelPaths) {
    const norm = normalizePosixRelPath(rel);
    if (!norm) continue;
    const matchKey = isWin ? norm.toLowerCase() : norm;
    let bucket = lookupByKey.get(matchKey);
    if (!bucket) {
      bucket = [];
      lookupByKey.set(matchKey, bucket);
      normalizedTargets.push(matchKey);
    }
    bucket.push(rel);
  }
  if (normalizedTargets.length === 0) return result;

  const cached = guideTimestampsCache.get(cacheKey);
  if (cached) {
    let allFound = true;
    for (const key of normalizedTargets) {
      const ts = cached.timestampsMs.get(key);
      if (ts !== undefined) {
        for (const orig of lookupByKey.get(key)!) {
          result.set(orig, ts);
        }
      } else if (!cached.complete) {
        allFound = false;
      }
    }
    if (allFound) {
      return result;
    }
    result.clear();
  }

  const remaining = new Set<string>(normalizedTargets);
  const resolvedByKey = new Map<string, number>();
  const budgetMs = Math.max(100, options.budgetMs ?? DEFAULT_GUIDE_LOG_BUDGET_MS);

  const prefixArgs = isBare ? buildBareGitDirPrefix(repoRoot) : [];
  const args = [
    ...prefixArgs,
    ...buildSafeConfigFlags(),
    '-c',
    'core.quotepath=false',
    '--literal-pathspecs',
    'log',
    '-z',
    '--no-renames',
    '--format=tformat:@@%ct',
    '--name-only',
    '--max-count=500',
    'HEAD',
    '--',
    posixGuidesDir,
  ];

  recordGitSpawn();
  let completedNormally = false;

  await new Promise<void>(resolvePromise => {
    let settled = false;
    let currentEpochMs: number | null = null;
    let carry = '';
    let killedEarly = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      resolvePromise();
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(resolveGitBinary(), args, {
        cwd: repoRoot,
        env: buildSafeGitEnv(),
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      });
    } catch {
      finish();
      return;
    }

    let timer: NodeJS.Timeout | null = setTimeout(() => {
      killedEarly = true;
      try {
        child.kill();
      } catch {
        // ignore
      }
      finish();
    }, budgetMs);
    timer.unref?.();

    const processToken = (rawToken: string) => {
      if (!rawToken) return;
      // Git emits `@@<epoch>\0\n<firstPath>\0<secondPath>\0@@<nextEpoch>...`
      const stripped = rawToken.startsWith('\n') ? rawToken.slice(1) : rawToken;
      if (!stripped) return;
      if (stripped.startsWith('@@')) {
        const sec = Number.parseInt(stripped.slice(2).trim(), 10);
        currentEpochMs = Number.isFinite(sec) && sec > 0 ? sec * 1000 : null;
        return;
      }
      if (currentEpochMs === null) return;
      const norm = normalizePosixRelPath(stripped);
      const matchKey = isWin ? norm.toLowerCase() : norm;
      if (!resolvedByKey.has(matchKey)) {
        resolvedByKey.set(matchKey, currentEpochMs);
      }
      if (remaining.delete(matchKey) && remaining.size === 0) {
        killedEarly = true;
        completedNormally = true;
        try {
          child.kill();
        } catch {
          // ignore
        }
        finish();
      }
    };

    const stdoutDecoder = new StringDecoder('utf8');
    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return;
      carry += stdoutDecoder.write(chunk);
      let nulIdx = carry.indexOf('\0');
      while (nulIdx >= 0 && !settled) {
        const tok = carry.slice(0, nulIdx);
        carry = carry.slice(nulIdx + 1);
        processToken(tok);
        nulIdx = carry.indexOf('\0');
      }
    });

    child.on('error', () => finish());
    child.on('close', code => {
      if (!settled) {
        carry += stdoutDecoder.end();
        if (carry.length > 0) {
          let nulIdx = carry.indexOf('\0');
          while (nulIdx >= 0 && !settled) {
            const tok = carry.slice(0, nulIdx);
            carry = carry.slice(nulIdx + 1);
            processToken(tok);
            nulIdx = carry.indexOf('\0');
          }
          if (!settled && carry.length > 0) {
            processToken(carry);
            carry = '';
          }
        }
      }
      if (!killedEarly && code === 0) {
        completedNormally = true;
      }
      finish();
    });
  });

  if (guideTimestampsCache.size >= MAX_GUIDE_TIMESTAMPS_CACHE) {
    const oldest = guideTimestampsCache.keys().next().value;
    if (oldest) guideTimestampsCache.delete(oldest);
  }
  guideTimestampsCache.set(cacheKey, {
    timestampsMs: resolvedByKey,
    complete: completedNormally,
  });

  for (const key of normalizedTargets) {
    const ts = resolvedByKey.get(key);
    if (ts !== undefined) {
      for (const orig of lookupByKey.get(key)!) {
        result.set(orig, ts);
      }
    }
  }
  return result;
}

export interface SelectionResult {
  repo: string;
  side: 'before' | 'after';
  role?: 'change' | 'context';
  selection: {
    path: string;
    blob: string;
    lines: [number, number];
    anchor: Anchor;
    symbol?: SymbolInfo | null;
    revision?: string;
  };
}

export function selectFromGit(options: {
  cwd: string;
  repo: string;
  revision?: string;
  draft?: 'staged' | 'worktree';
  side: 'before' | 'after';
  role?: 'change' | 'context';
  path: string;
  firstLine: number;
  lastLine: number;
  symbol?: SymbolInfo | null;
  allowExternalFilters?: boolean;
}): SelectionResult {
  let oid: string;
  let bytes: Buffer | null;
  let commit: string | undefined;

  if (options.draft && options.side === 'after') {
    if (options.draft === 'staged') {
      const staged = readStagedBlob(options.cwd, options.path);
      if (!staged) {
        throw new Error(`Path "${options.path}" is not staged in the Git index`);
      }
      oid = staged.oid;
      bytes = staged.bytes;
    } else {
      const cleaned = hashWorkingFileClean(options.cwd, options.path, undefined, {
        allowExternalFilters: options.allowExternalFilters === true,
      });
      if (cleaned.mode === '120000') {
        throw new Error(`Path "${options.path}" is a symbolic link, not a text file`);
      }
      oid = cleaned.oid;
      bytes = cleaned.bytes;
    }
  } else {
    const rev = options.revision ?? 'HEAD';
    const resolved = resolveCommit(options.cwd, rev);
    if (!resolved) {
      throw new Error(`Unable to resolve revision "${rev}"`);
    }
    commit = resolved;
    const entry = readTreeEntry(options.cwd, commit, options.path);
    if (!entry || entry.type !== 'blob') {
      throw new Error(`Path "${options.path}" not found as a blob at ${commit}`);
    }
    oid = entry.oid;
    bytes = readBlobBytes(options.cwd, entry.oid);
  }

  if (!bytes) {
    throw new Error(`Unable to read blob ${oid} locally`);
  }
  const dec = decodeStrictUtf8Text(bytes);
  if (!dec.isText || !dec.lines) {
    throw new Error(`Path "${options.path}" is binary or invalid UTF-8`);
  }
  if (
    options.firstLine < 1 ||
    options.lastLine < options.firstLine ||
    options.lastLine > dec.lines.length
  ) {
    throw new Error(
      `Line range ${options.firstLine}:${options.lastLine} exceeds blob line count ${dec.lines.length}`,
    );
  }
  const anchor = computeAnchor(dec.lines, options.firstLine, options.lastLine);
  return {
    repo: options.repo,
    side: options.side,
    ...(options.role ? { role: options.role } : {}),
    selection: {
      path: options.path,
      blob: oid,
      lines: [options.firstLine, options.lastLine],
      anchor,
      ...(options.symbol !== undefined ? { symbol: options.symbol } : {}),
      ...(commit ? { revision: commit } : {}),
    },
  };
}

export interface DiscoveredGuideCandidate {
  /** Commit in the storage repository where the guide YAML was discovered. */
  commit: string;
  /** Alias for `commit`, kept distinct from `codeRevision`. */
  discoveryCommit: string;
  /**
   * Verified immutable code commit for reviewing code blocks and local test plans.
   * Resolved from `guide.comparison.head` when pinned, or the first-parent integrating commit
   * when discovered on a default branch, rather than substituting a moving branch tip.
   * Null when the pinned code commit is absent locally.
   */
  codeRevision: string | null;
  codeRevisionReason?: string;
  refs: string[];
  path: string;
  guide?: GuideDoc;
  /** Raw UTF-8 YAML source of the discovered guide blob (for participant coverage & secret scanning). */
  rawSource?: string;
  /** Potential secret findings detected in the discovered guide YAML. */
  secretFindings?: SecretFinding[];
  fromDefaultBranch: boolean;
  /** Non-empty when two or more files in the same revision claim the same (repo, guideId) identity. */
  duplicatePaths?: string[];
  /** True when the candidate tree or one or more guide blobs could not be read reliably. */
  unreadableTree?: boolean;
  /** Count of unrelated ref tips that had unreadable guide blobs (partial/blobless clone — R151). */
  unreadableOtherRefsCount?: number;
}

/**
 * Resolves the repository's actual default branch refs ONLY when established authoritatively
 * (explicit override, remote symbolic HEAD, or a single local branch ONLY when the repo has NO remotes — R146).
 */
export function resolveDefaultBranchRefs(cwd: string, explicitDefaultBranch?: string): string[] {
  const refs: string[] = [];
  const addUnique = (ref: string) => {
    if (ref && !refs.includes(ref)) refs.push(ref);
  };

  if (explicitDefaultBranch?.trim()) {
    const clean = explicitDefaultBranch.trim();
    if (clean.startsWith('refs/')) {
      addUnique(clean);
    } else {
      addUnique(`refs/remotes/origin/${clean}`);
      addUnique(`refs/heads/${clean}`);
    }
    return refs;
  }

  // 1. Check remote symbolic HEAD (e.g. refs/remotes/origin/HEAD -> refs/remotes/origin/trunk)
  const originSym = gitTryText(cwd, ['symbolic-ref', '-q', 'refs/remotes/origin/HEAD']);
  if (originSym.ok && originSym.stdout.trim()) {
    const remoteRef = originSym.stdout.trim();
    addUnique(remoteRef);
    const shortName = remoteRef.replace(/^refs\/remotes\/origin\//, '');
    if (shortName && shortName !== remoteRef) {
      addUnique(`refs/heads/${shortName}`);
    }
  }

  // 2. Check any other remote's symbolic HEAD (preferring upstream before origin/others — D06, R314)
  const allRemotes = gitTryText(cwd, ['for-each-ref', '--format=%(refname)\t%(symref)', 'refs/remotes']);
  if (allRemotes.ok) {
    for (const line of allRemotes.stdout.split(/\r?\n/)) {
      const [name, sym] = line.split('\t');
      if (name?.endsWith('/HEAD') && sym) {
        addUnique(sym);
        const m = /^refs\/remotes\/[^/]+\/(.+)$/.exec(sym);
        if (m) addUnique(`refs/heads/${m[1]}`);
      }
    }
  }

  // 3. Bare repository mirrors (`git clone --bare`) have `origin` but no `refs/remotes/*`;
  // their authoritative default branch is recorded in symbolic `HEAD` (`R1-C2`).
  if (refs.length === 0 && isBareGitRepo(cwd)) {
    const bareHead = gitTryText(cwd, ['symbolic-ref', '-q', 'HEAD']);
    if (bareHead.ok && bareHead.stdout.trim()) {
      addUnique(bareHead.stdout.trim());
    }
  }

  // 4. R146: Infer from a single local branch ONLY when the repo has NO configured remotes
  // (prevents `git clone --single-branch -b feature` or CI single-branch checkouts from being misclassified).
  if (refs.length === 0 && getRepoRemotes(cwd).length === 0) {
    const locals = gitTryText(cwd, ['for-each-ref', '--format=%(refname)', 'refs/heads']);
    if (locals.ok) {
      const names = locals.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      if (names.length === 1) addUnique(names[0]);
    }
  }

  return refs;
}

export interface TargetBranchResolution {
  ref: string;
  commit: string;
  localRef?: string;
  localCommit?: string;
  remoteRef?: string;
  remoteCommit?: string;
  diverged: boolean;
}

function isGitAncestorQuick(cwd: string, ancestor: string, descendant: string): boolean {
  if (!isSafeGitRefInput(ancestor) || !isSafeGitRefInput(descendant)) return false;
  if (ancestor === descendant) return true;
  return gitTryText(cwd, ['merge-base', '--is-ancestor', '--end-of-options', ancestor, descendant]).ok;
}

/**
 * D06 (B + C): Resolves the authoritative target/integration branch tip for a repository.
 * - Compares the configured/default branch's remote upstream ref against its local branch ref:
 *   - If one is an ancestor of the other, selects the newer commit (fixes stale local `main` N303/R367/R369 and ahead local/upstream forks R314!).
 *   - If they genuinely diverge, prefers the remote ref and marks `diverged: true` so callers emit `comparison.target-diverged`.
 * - If `preferredBaseBranch` (e.g. default `"main"`) does not exist in this repo (e.g. repo uses `master` or `trunk`),
 *   falls back to the repo's authoritative default branch refs or well-known integration branch names (`master`/`main`/`trunk`) instead of returning null!
 */
export function resolveTargetBranchInfo(
  cwd: string,
  preferredBaseBranch?: string,
): TargetBranchResolution | null {
  const resolvePair = (
    branchName: string,
  ): TargetBranchResolution | null => {
    const clean = branchName.trim();
    if (!isSafeGitRefInput(clean)) return null;

    if (clean.startsWith('refs/')) {
      const c = resolveCommit(cwd, clean);
      if (!c) return null;
      return { ref: clean, commit: c, diverged: false };
    }

    const localRef = `refs/heads/${clean}`;
    const localCommit = resolveCommit(cwd, localRef) ?? undefined;

    // Discover remote tracking ref: configured upstream first, then upstream/<branch>, origin/<branch>, or unique remote
    let remoteRef: string | undefined;
    let remoteCommit: string | undefined;
    const upRes = gitTryText(cwd, ['for-each-ref', '--format=%(upstream)', '--end-of-options', localRef]);
    const configuredUp = upRes.ok ? upRes.stdout.trim() : '';
    const remoteCandidates: string[] = [];
    if (configuredUp && configuredUp.startsWith('refs/remotes/')) remoteCandidates.push(configuredUp);
    remoteCandidates.push(`refs/remotes/upstream/${clean}`, `refs/remotes/origin/${clean}`);

    const allRemoteMatches = gitTryText(cwd, [
      'for-each-ref',
      '--format=%(refname)',
      '--end-of-options',
      `refs/remotes/*/${clean}`,
    ]);
    if (allRemoteMatches.ok) {
      for (const r of allRemoteMatches.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean)) {
        if (!remoteCandidates.includes(r)) remoteCandidates.push(r);
      }
    }

    for (const cand of remoteCandidates) {
      const c = resolveCommit(cwd, cand);
      if (c) {
        remoteRef = cand;
        remoteCommit = c;
        break;
      }
    }

    if (!remoteCommit && !localCommit) {
      const direct = resolveCommit(cwd, clean);
      if (direct) return { ref: clean, commit: direct, diverged: false };
      return null;
    }
    if (remoteCommit && !localCommit) {
      return { ref: remoteRef!, commit: remoteCommit, remoteRef, remoteCommit, diverged: false };
    }
    if (localCommit && !remoteCommit) {
      return { ref: localRef, commit: localCommit, localRef, localCommit, diverged: false };
    }
    // Both remoteCommit and localCommit exist!
    if (remoteCommit === localCommit) {
      return { ref: remoteRef!, commit: remoteCommit!, localRef, localCommit, remoteRef, remoteCommit, diverged: false };
    }
    if (isGitAncestorQuick(cwd, localCommit!, remoteCommit!)) {
      // Remote is strictly ahead of stale local branch (normal after `git fetch`) -> pick remote!
      return { ref: remoteRef!, commit: remoteCommit!, localRef, localCommit, remoteRef, remoteCommit, diverged: false };
    }
    if (isGitAncestorQuick(cwd, remoteCommit!, localCommit!)) {
      // Local branch is strictly ahead of remote -> pick newer local!
      return { ref: localRef, commit: localCommit!, localRef, localCommit, remoteRef, remoteCommit, diverged: false };
    }
    // Truly diverged: prefer remote (D06 = B) and flag `diverged: true`!
    return { ref: remoteRef!, commit: remoteCommit!, localRef, localCommit, remoteRef, remoteCommit, diverged: true };
  };

  // 1. Try preferred base branch if supplied
  if (preferredBaseBranch?.trim()) {
    const direct = resolvePair(preferredBaseBranch.trim());
    if (direct) return direct;
  }

  // 2. Try authoritative default branch refs (remote symbolic HEAD, etc.)
  const defRefs = resolveDefaultBranchRefs(cwd);
  for (const r of defRefs) {
    const m = /^refs\/(?:remotes\/[^/]+|heads)\/(.+)$/.exec(r);
    if (m) {
      const pair = resolvePair(m[1]);
      if (pair) return pair;
    }
    const c = resolveCommit(cwd, r);
    if (c) return { ref: r, commit: c, diverged: false };
  }

  // 3. Fallback to well-known integration branches when remote lacks symbolic HEAD (R314 master-noremotehead, R367 V-A)
  for (const commonName of ['main', 'master', 'trunk']) {
    if (commonName === preferredBaseBranch?.trim()) continue;
    const pair = resolvePair(commonName);
    if (pair) return pair;
  }

  return null;
}

/**
 * Returns true when `commit` is the tip of one of the repository's authoritative default branch refs.
 */
export function isCommitOnDefaultBranch(
  cwd: string,
  commit: string,
  explicitDefaultBranch?: string,
): boolean {
  for (const def of resolveDefaultBranchRefs(cwd, explicitDefaultBranch)) {
    const resolved = resolveCommit(cwd, def);
    if (resolved && resolved === commit) return true;
  }
  const target = resolveTargetBranchInfo(cwd, explicitDefaultBranch);
  if (target && (target.commit === commit || target.localCommit === commit || target.remoteCommit === commit)) {
    return true;
  }
  return false;
}

/**
 * N353: Verifies all recorded local change-ref `after` blobs against `commit` in ONE
 * `git cat-file --batch-check` call (reducing 790 `git ls-tree` spawns / ~40 s to ~30 ms!).
 * Also checks whether `commit` actually introduced a code change relative to `commit^1` when requested (R356 typo.mjs).
 */
function inspectGuideCandidateCommit(
  codeCwd: string,
  commit: string,
  guide: GuideDoc,
): { afterMatches: boolean; changedCodeAtCommit: boolean; hasLocalChangeRefs: boolean } {
  const afterByPath = new Map<string, string>();
  const beforeByPath = new Map<string, string>();
  const allChangePaths = new Set<string>();
  for (const rawRef of Object.values(guide.refs ?? {})) {
    const exp = expandRef(guide, rawRef);
    if (exp.repo !== guide.repo || exp.role === 'context') continue;
    if (exp.kind === 'text') {
      if (exp.after) {
        allChangePaths.add(exp.after.path);
        const prev = afterByPath.get(exp.after.path);
        if (prev && prev !== exp.after.blob) {
          return { afterMatches: false, changedCodeAtCommit: false, hasLocalChangeRefs: true };
        }
        afterByPath.set(exp.after.path, exp.after.blob);
      }
      if (exp.before) {
        allChangePaths.add(exp.before.path);
        beforeByPath.set(exp.before.path, exp.before.blob);
      }
    } else if (exp.kind === 'file') {
      if (exp.after) {
        allChangePaths.add(exp.after.path);
        const prev = afterByPath.get(exp.after.path);
        if (prev && prev !== exp.after.object) {
          return { afterMatches: false, changedCodeAtCommit: false, hasLocalChangeRefs: true };
        }
        afterByPath.set(exp.after.path, exp.after.object);
      }
      if (exp.before) {
        allChangePaths.add(exp.before.path);
        beforeByPath.set(exp.before.path, exp.before.object);
      }
    }
  }
  if (allChangePaths.size === 0) {
    return { afterMatches: true, changedCodeAtCommit: false, hasLocalChangeRefs: false };
  }

  const parent = resolveCommit(codeCwd, `${commit}^1`);
  const specs: string[] = [];
  const specialAfter: Array<[string, string]> = [];
  for (const [p, oid] of afterByPath.entries()) {
    if (p.includes('\n') || p.includes('\r')) {
      specialAfter.push([p, oid]);
    } else {
      specs.push(`${commit}:${p}`);
    }
  }
  if (parent) {
    for (const p of allChangePaths) {
      if (!p.includes('\n') && !p.includes('\r')) {
        specs.push(`${parent}:${p}`);
        if (!afterByPath.has(p)) specs.push(`${commit}:${p}`);
      }
    }
  }

  const batch = specs.length > 0 ? checkObjectsBatch(codeCwd, specs) : new Map();

  for (const [p, expectedOid] of afterByPath.entries()) {
    if (p.includes('\n') || p.includes('\r')) continue;
    const meta = batch.get(`${commit}:${p}`);
    if (!meta || meta.oid !== expectedOid) {
      return { afterMatches: false, changedCodeAtCommit: false, hasLocalChangeRefs: true };
    }
  }
  for (const [p, expectedOid] of specialAfter) {
    const ent = readTreeEntry(codeCwd, commit, p);
    if (!ent || ent.oid !== expectedOid) {
      return { afterMatches: false, changedCodeAtCommit: false, hasLocalChangeRefs: true };
    }
  }

  let changedCodeAtCommit = !parent;
  if (parent) {
    for (const p of allChangePaths) {
      if (p.includes('\n') || p.includes('\r')) continue;
      const beforeMeta = batch.get(`${parent}:${p}`);
      const afterMeta = batch.get(`${commit}:${p}`);
      if (beforeMeta?.oid !== afterMeta?.oid) {
        changedCodeAtCommit = true;
        break;
      }
    }
  }
  return { afterMatches: true, changedCodeAtCommit, hasLocalChangeRefs: true };
}

/**
 * Shared historical code-revision selector used by BOTH participant discovery and directly-opened
 * merged/separately-stored guides so every entry point resolves the exact same code revision.
 * Uses plumbing `rev-list --first-parent --find-object=<blob>` (R147, R148) and validates that
 * recorded local `after` blobs match the integrating commit tree.
 */
export function resolveHistoricalCodeRevisionForGuide(options: {
  storageCwd: string;
  codeCwd: string;
  discoveryCommit: string;
  guidePath: string;
  guide: GuideDoc;
  fromDefaultBranch: boolean;
}): { codeRevision: string | null; codeRevisionReason?: string } {
  const { storageCwd, codeCwd, discoveryCommit, guidePath, guide, fromDefaultBranch } = options;
  const isDedicatedStorage = codeCwd !== storageCwd;

  // 1. Explicit comparison.head always pins the reviewed code revision
  if (guide.comparison.head) {
    const resolved = resolveCommit(codeCwd, guide.comparison.head);
    if (resolved) {
      return { codeRevision: resolved };
    }
    return {
      codeRevision: null,
      codeRevisionReason: `Pinned code revision ${guide.comparison.head.slice(0, 7)} is not available locally in "${guide.repo}".`,
    };
  }

  // 2. Dedicated review storage without an explicit comparison.head cannot substitute the storage commit as code
  if (isDedicatedStorage) {
    return {
      codeRevision: null,
      codeRevisionReason: `Guide "${guide.id}" lives in dedicated review storage without a pinned comparison.head for "${guide.repo}".`,
    };
  }

  // 3. On the default branch, resolve the first-parent commit that introduced the guide blob/path (R147, R148)
  if (fromDefaultBranch) {
    const candidates: string[] = [];
    const seen = new Set<string>();
    const addCandidate = (c: string) => {
      if (c && !seen.has(c)) {
        seen.add(c);
        candidates.push(c);
      }
    };

    // 3a. Oldest first-parent commit introducing the current guide blob OID (immune to later renames — R147)
    const curGuideEntry = readTreeEntry(storageCwd, discoveryCommit, guidePath);
    if (curGuideEntry?.oid) {
      const findObjRes = gitTryText(storageCwd, [
        'rev-list',
        '--first-parent',
        `--find-object=${curGuideEntry.oid}`,
        discoveryCommit,
      ]);
      if (findObjRes.ok && findObjRes.stdout.trim()) {
        const list = findObjRes.stdout.trim().split(/\r?\n/).map(s => s.trim()).filter(Boolean);
        // Oldest commit in the list first (where this blob originally entered first-parent history)
        for (let i = list.length - 1; i >= 0; i--) {
          addCandidate(list[i]);
        }
      }
    }

    // 3b. First-parent commits touching guidePath (up to 32) so later typo fixes on main can fall back to the actual integrating PR commit
    const pathHistRes = gitTryText(storageCwd, [
      '--literal-pathspecs',
      'rev-list',
      '--first-parent',
      '-n',
      '32',
      discoveryCommit,
      '--',
      guidePath,
    ]);
    if (pathHistRes.ok && pathHistRes.stdout.trim()) {
      for (const c of pathHistRes.stdout.trim().split(/\r?\n/).map(s => s.trim()).filter(Boolean)) {
        addCandidate(c);
      }
    }

    if (candidates.length === 0) {
      return {
        codeRevision: null,
        codeRevisionReason: `Unable to determine the integrating commit for "${guide.id}" on the default branch.`,
      };
    }

    const shallowRes = gitTryText(storageCwd, ['rev-parse', '--is-shallow-repository']);
    const isShallow = shallowRes.ok && shallowRes.stdout.trim() === 'true';

    // Pick the candidate whose tree matches recorded local `after` blobs AND actually changed code (R147, R356 typo.mjs)!
    // Prefer a candidate that changed code (so a later guide-only typo fix T never shadows the real squash commit S!).
    let chosenWithCodeChange: string | null = null;
    let chosenFallback: string | null = null;
    for (const cand of candidates) {
      const check = inspectGuideCandidateCommit(codeCwd, cand, guide);
      if (!check.afterMatches) continue;
      if (check.changedCodeAtCommit) {
        chosenWithCodeChange = cand;
        break;
      }
      if (!chosenFallback) chosenFallback = cand;
    }
    const chosen = chosenWithCodeChange ?? chosenFallback;

    if (!chosen) {
      return {
        codeRevision: null,
        codeRevisionReason: `Could not verify the original integrating commit for "${guide.id}" on the default branch (recorded after-side blobs do not match candidate history commits).`,
      };
    }

    if (isShallow) {
      const parentsRes = gitTryText(storageCwd, ['rev-list', '--parents', '-n', '1', chosen]);
      const parts = parentsRes.ok ? parentsRes.stdout.trim().split(/\s+/) : [];
      if (parts.length === 1) {
        return {
          codeRevision: null,
          codeRevisionReason: `Shallow clone boundary reached at ${chosen.slice(0, 7)}; integrating commit for "${guide.id}" cannot be verified.`,
        };
      }
    }
    return { codeRevision: chosen };
  }

  // 4. Feature branch / explicit commit tip
  return { codeRevision: discoveryCommit };
}

// Lightweight blob header cache so Step 3 doesn't re-parse unchanged guide blobs across tips (R155)
const MAX_BLOB_IDENTITY_CACHE = 8192;
const blobIdentityCache = new Map<string, { id?: string; repo?: string; changeId?: string } | null>();

function extractGuideIdentityFast(oid: string, bytes: Buffer): { id?: string; repo?: string; changeId?: string } | null {
  if (blobIdentityCache.has(oid)) return blobIdentityCache.get(oid) ?? null;
  const text = bytes.toString('utf8');
  // Fast top-level YAML scalar scan for `id`, `repo`, `changeId`
  const idMatch = /^(?:id)\s*:\s*["']?([^"'\r\n#]+?)["']?\s*(?:#.*)?$/m.exec(text);
  const repoMatch = /^(?:repo)\s*:\s*["']?([^"'\r\n#]+?)["']?\s*(?:#.*)?$/m.exec(text);
  const changeMatch = /^(?:changeId)\s*:\s*["']?([^"'\r\n#]+?)["']?\s*(?:#.*)?$/m.exec(text);
  let res: { id?: string; repo?: string; changeId?: string } | null;
  if (idMatch && repoMatch) {
    res = {
      id: idMatch[1].trim(),
      repo: repoMatch[1].trim(),
      ...(changeMatch ? { changeId: changeMatch[1].trim() } : {}),
    };
  } else {
    // Fall back to full parse only when top-level flow/multiline syntax prevented regex match
    try {
      const doc = loadV1<GuideDoc>('guide', bytes);
      res = { id: doc.id, repo: doc.repo, changeId: doc.changeId };
    } catch {
      res = null;
    }
  }
  setBoundedCacheEntry(blobIdentityCache, oid, res, MAX_BLOB_IDENTITY_CACHE);
  return res;
}

const configGuidesDirCache = new Map<string, string>();

/**
 * 4-step local participant discovery (GUIDE.md):
 * 1) Explicit ref if supplied (evaluating `fromDefaultBranch` accurately — R152)
 * 2) Authoritative default branch (via explicit override, remote symref, or single local branch with no remotes — R146)
 * 3) Tips of all local and remote-tracking refs deduplicated by commit OID and guides-tree OID (R155)
 * Separates unreadable partial-clone tips from valid matches so blobless clones never create phantom ambiguity (R151).
 */
export function discoverLocalParticipantGuide(
  cwd: string,
  guideId: string,
  options: {
    guidesDir?: string;
    explicitRef?: string;
    expectedRepo?: string;
    expectedChangeId?: string;
    defaultBranch?: string;
    /** Separate code repository checkout when `cwd` is a dedicated review-storage repository. */
    codeCwd?: string;
  } = {},
): DiscoveredGuideCandidate[] {
  const codeRepoCwd = options.codeCwd ?? cwd;

  const resolveCodeRevisionForMatch = (
    discoveryCommit: string,
    guidePath: string,
    guide: GuideDoc,
    fromDefaultBranch: boolean,
  ): { codeRevision: string | null; codeRevisionReason?: string } =>
    resolveHistoricalCodeRevisionForGuide({
      storageCwd: cwd,
      codeCwd: codeRepoCwd,
      discoveryCommit,
      guidePath,
      guide,
      fromDefaultBranch,
    });

  interface InspectedResult {
    allIdMatches: Array<{ path: string; guide: GuideDoc; rawSource: string; secretFindings: SecretFinding[] }>;
    changeMatches: Array<{ path: string; guide: GuideDoc; rawSource: string; secretFindings: SecretFinding[] }>;
    unreadableTree: boolean;
    targetDir: string;
  }

  const inspectedTreeCache = new Map<string, InspectedResult>();

  const inspectCommit = (commit: string, preloadedConfigOid?: string | null, preloadedDirTreeOid?: string | null): InspectedResult => {
    // Honor the participant tree's own configured guidesDir unless explicitly overridden
    let dir = options.guidesDir;
    let cfgOid = preloadedConfigOid;
    if (!dir) {
      if (cfgOid === undefined) {
        const cfgEntry = readTreeEntry(cwd, commit, '.newview/config.yaml');
        cfgOid = cfgEntry?.oid ?? null;
      }
      if (cfgOid) {
        const cachedDir = getBoundedCacheEntry(configGuidesDirCache, cfgOid);
        if (cachedDir) {
          dir = cachedDir;
        } else {
          const cfgBytes = readBlobBytes(cwd, cfgOid);
          if (cfgBytes) {
            try {
              const cfg = loadV1<ConfigDoc>('config', cfgBytes);
              const resolvedDir = cfg.repository.guidesDir || '.newview/reviews';
              dir = resolvedDir;
              setBoundedCacheEntry(configGuidesDirCache, cfgOid, resolvedDir, 1024);
            } catch {
              // Fall back to default and cache to avoid repeated failing parses
              dir = '.newview/reviews';
              setBoundedCacheEntry(configGuidesDirCache, cfgOid, '.newview/reviews', 1024);
            }
          }
        }
      }
    }
    const targetDir = dir ?? '.newview/reviews';

    // R155: Reuse inspection across tips sharing the exact same guidesDir tree OID
    let treeOid = preloadedDirTreeOid;
    if (treeOid === undefined && (!options.guidesDir || targetDir === '.newview/reviews')) {
      const dirEntry = readTreeEntry(cwd, commit, targetDir);
      treeOid = dirEntry?.type === 'tree' ? dirEntry.oid : null;
    }
    if (treeOid) {
      const cacheKey = `${targetDir}\0${treeOid}`;
      const cached = inspectedTreeCache.get(cacheKey);
      if (cached) return cached;
    }

    const listed = listTreePathsStrict(cwd, commit, targetDir);
    if (!listed.ok) return { allIdMatches: [], changeMatches: [], unreadableTree: true, targetDir };

    const entries = listed.entries.filter(e => e.path.endsWith('.newview.yaml'));
    if (entries.length === 0) {
      const empty: InspectedResult = { allIdMatches: [], changeMatches: [], unreadableTree: false, targetDir };
      if (treeOid) inspectedTreeCache.set(`${targetDir}\0${treeOid}`, empty);
      return empty;
    }

    // R155: Skip reading blobs whose fast identity is already cached and doesn't match guideId
    const oidsToRead: string[] = [];
    for (const entry of entries) {
      const cachedIdent = blobIdentityCache.get(entry.oid);
      if (cachedIdent !== undefined) {
        if (cachedIdent === null) continue;
        if (cachedIdent.id !== guideId) continue;
        if (options.expectedRepo && cachedIdent.repo !== options.expectedRepo) continue;
      }
      oidsToRead.push(entry.oid);
    }

    let blobMap = new Map<string, Buffer>();
    if (oidsToRead.length > 0) {
      try {
        blobMap = readBlobsBatch(cwd, oidsToRead);
      } catch {
        return { allIdMatches: [], changeMatches: [], unreadableTree: true, targetDir };
      }
    }

    let missingAnyBlob = false;
    const allIdMatches: Array<{ path: string; guide: GuideDoc; rawSource: string; secretFindings: SecretFinding[] }> = [];
    const changeMatches: Array<{ path: string; guide: GuideDoc; rawSource: string; secretFindings: SecretFinding[] }> = [];
    for (const entry of entries) {
      const cachedIdent = blobIdentityCache.get(entry.oid);
      if (cachedIdent !== undefined) {
        if (cachedIdent === null || cachedIdent.id !== guideId) continue;
        if (options.expectedRepo && cachedIdent.repo !== options.expectedRepo) continue;
      }

      const bytes = blobMap.get(entry.oid);
      if (!bytes) {
        missingAnyBlob = true;
        continue;
      }

      const ident = extractGuideIdentityFast(entry.oid, bytes);
      if (!ident || ident.id !== guideId) continue;
      if (options.expectedRepo && ident.repo !== options.expectedRepo) continue;

      try {
        const scanned = parseAndScanV1<GuideDoc>('guide', bytes, { file: entry.path });
        if (scanned.secrets.length > 0) {
          // Preserve secret findings on sibling guides so callers still surface redacted secret.detected diagnostics!
          const rawSource = scanned.text ?? bytes.toString('utf8');
          const placeholderGuide = {
            schemaVersion: 1,
            id: ident.id,
            changeId: ident.changeId ?? ident.id,
            repo: ident.repo,
            title: ident.id,
            purpose: '',
            comparison: { base: '0'.repeat(40) },
            entry: '',
            steps: [],
          } as unknown as GuideDoc;
          const rec = { path: entry.path, guide: placeholderGuide, rawSource, secretFindings: scanned.secrets };
          allIdMatches.push(rec);
          if (!options.expectedChangeId || placeholderGuide.changeId === options.expectedChangeId) {
            changeMatches.push(rec);
          }
          continue;
        }
        if (!scanned.document) continue;
        const doc = scanned.document;
        if (doc.id !== guideId) continue;
        if (options.expectedRepo && doc.repo !== options.expectedRepo) continue;
        const rawSource = scanned.text ?? bytes.toString('utf8');
        const rec = { path: entry.path, guide: doc, rawSource, secretFindings: scanned.secrets };
        allIdMatches.push(rec);
        if (!options.expectedChangeId || doc.changeId === options.expectedChangeId) {
          changeMatches.push(rec);
        }
      } catch {
        continue;
      }
    }

    const result: InspectedResult = { allIdMatches, changeMatches, unreadableTree: missingAnyBlob, targetDir };
    if (treeOid && !missingAnyBlob) {
      inspectedTreeCache.set(`${targetDir}\0${treeOid}`, result);
    }
    return result;
  };

  const toCandidates = (
    commit: string,
    refs: string[],
    fromDefaultBranch: boolean,
    inspected: InspectedResult,
  ): { matches: DiscoveredGuideCandidate[]; unreadableOnly?: { commit: string; refs: string[]; targetDir: string; fromDefaultBranch: boolean } } => {
    if (inspected.allIdMatches.length > 1) {
      const primary = inspected.changeMatches[0] ?? inspected.allIdMatches[0];
      const codeRev = resolveCodeRevisionForMatch(commit, primary.path, primary.guide, fromDefaultBranch);
      return {
        matches: [
          {
            commit,
            discoveryCommit: commit,
            codeRevision: codeRev.codeRevision,
            ...(codeRev.codeRevisionReason ? { codeRevisionReason: codeRev.codeRevisionReason } : {}),
            refs,
            path: primary.path,
            guide: primary.guide,
            rawSource: primary.rawSource,
            ...(primary.secretFindings.length > 0 ? { secretFindings: primary.secretFindings } : {}),
            fromDefaultBranch,
            duplicatePaths: inspected.allIdMatches.map(m => m.path),
            ...(inspected.unreadableTree ? { unreadableTree: true } : {}),
          },
        ],
      };
    }

    if (inspected.changeMatches.length > 0) {
      const primary = inspected.changeMatches[0];
      const codeRev = resolveCodeRevisionForMatch(commit, primary.path, primary.guide, fromDefaultBranch);
      return {
        matches: [
          {
            commit,
            discoveryCommit: commit,
            codeRevision: codeRev.codeRevision,
            ...(codeRev.codeRevisionReason ? { codeRevisionReason: codeRev.codeRevisionReason } : {}),
            refs,
            path: primary.path,
            guide: primary.guide,
            rawSource: primary.rawSource,
            ...(primary.secretFindings.length > 0 ? { secretFindings: primary.secretFindings } : {}),
            fromDefaultBranch,
            ...(inspected.unreadableTree ? { unreadableTree: true } : {}),
          },
        ],
      };
    }

    // R151: Separate unreadable tips with NO match instead of emitting phantom candidates that trigger ambiguity!
    if (inspected.unreadableTree) {
      return {
        matches: [],
        unreadableOnly: { commit, refs, targetDir: inspected.targetDir, fromDefaultBranch },
      };
    }

    return { matches: [] };
  };

  // Step 1: Explicit ref — compute `fromDefaultBranch` accurately (R152)
  if (options.explicitRef) {
    const commit = resolveCommit(cwd, options.explicitRef);
    if (!commit) return [];
    const onDefault = isCommitOnDefaultBranch(cwd, commit, options.defaultBranch);
    const inspected = inspectCommit(commit);
    const { matches, unreadableOnly } = toCandidates(commit, [options.explicitRef], onDefault, inspected);
    if (matches.length > 0) return matches;
    if (unreadableOnly) {
      return [
        {
          commit,
          discoveryCommit: commit,
          codeRevision: null,
          codeRevisionReason: `Candidate tree or guide blobs under "${unreadableOnly.targetDir}" could not be read locally; fetch blobs to inspect "${guideId}".`,
          refs: unreadableOnly.refs,
          path: unreadableOnly.targetDir,
          fromDefaultBranch: onDefault,
          unreadableTree: true,
        },
      ];
    }
    return [];
  }

  // Step 2: Actual default branch
  const unreadableTips: Array<{ commit: string; refs: string[]; targetDir: string; fromDefaultBranch: boolean }> = [];
  for (const def of resolveDefaultBranchRefs(cwd, options.defaultBranch)) {
    const commit = resolveCommit(cwd, def);
    if (!commit) continue;
    const inspected = inspectCommit(commit);
    const { matches, unreadableOnly } = toCandidates(commit, [def], true, inspected);
    if (matches.length > 0) return matches;
    if (unreadableOnly) unreadableTips.push(unreadableOnly);
  }

  // Step 3: All local & remote-tracking ref tips, deduplicated by commit OID & guidesDir tree OID (R155)
  const refList = gitTryText(cwd, [
    'for-each-ref',
    '--format=%(objectname)\t%(refname)',
    '--end-of-options',
    'refs/heads',
    'refs/remotes',
  ]);
  if (!refList.ok) return [];

  const refsByCommit = new Map<string, string[]>();
  for (const line of refList.stdout.split(/\r?\n/)) {
    if (!line) continue;
    const [oid, refname] = line.split('\t');
    if (!oid || !refname || refname.endsWith('/HEAD')) continue;
    const list = refsByCommit.get(oid) ?? [];
    list.push(refname);
    refsByCommit.set(oid, list);
  }

  // R155: Batch-resolve `<commit>:.newview/config.yaml` and `<commit>:<defaultDir>` in one cat-file call,
  // then batch-read all unique uncached config blobs once and batch-check any custom guidesDirs once!
  const defaultDir = options.guidesDir ?? '.newview/reviews';
  const tipCommits = [...refsByCommit.keys()];
  const batchSpecs: string[] = [];
  for (const c of tipCommits) {
    if (!options.guidesDir) batchSpecs.push(`${c}:.newview/config.yaml`);
    batchSpecs.push(`${c}:${defaultDir}`);
  }
  const batchInfo = batchSpecs.length > 0 ? checkObjectsBatch(cwd, batchSpecs) : new Map();

  if (!options.guidesDir) {
    const uncachedCfgOids = new Set<string>();
    for (const c of tipCommits) {
      const cfgInfo = batchInfo.get(`${c}:.newview/config.yaml`);
      if (cfgInfo?.type === 'blob' && !configGuidesDirCache.has(cfgInfo.oid)) {
        uncachedCfgOids.add(cfgInfo.oid);
      }
    }
    if (uncachedCfgOids.size > 0) {
      try {
        const cfgBlobs = readBlobsBatch(cwd, uncachedCfgOids);
        for (const [oid, bytes] of cfgBlobs) {
          let resolvedDir = '.newview/reviews';
          try {
            const cfg = loadV1<ConfigDoc>('config', bytes);
            if (cfg.repository.guidesDir) resolvedDir = cfg.repository.guidesDir;
          } catch {
            // Fall back to default
          }
          setBoundedCacheEntry(configGuidesDirCache, oid, resolvedDir, 1024);
        }
      } catch {
        // Fallback to per-commit inspection if batch read fails
      }
    }
  }

  const customDirSpecs: string[] = [];
  for (const c of tipCommits) {
    if (options.guidesDir) continue;
    const cfgInfo = batchInfo.get(`${c}:.newview/config.yaml`);
    const cfgDir = cfgInfo?.type === 'blob' ? configGuidesDirCache.get(cfgInfo.oid) : undefined;
    if (cfgDir && cfgDir !== defaultDir) {
      customDirSpecs.push(`${c}:${cfgDir}`);
    }
  }
  const customDirInfo = customDirSpecs.length > 0 ? checkObjectsBatch(cwd, customDirSpecs) : new Map();

  const candidates: DiscoveredGuideCandidate[] = [];
  for (const [commit, refs] of refsByCommit) {
    const cfgInfo = !options.guidesDir ? batchInfo.get(`${commit}:.newview/config.yaml`) : undefined;
    const preConfigOid = !options.guidesDir ? (cfgInfo?.type === 'blob' ? cfgInfo.oid : null) : undefined;
    const resolvedDir =
      options.guidesDir ??
      (preConfigOid ? configGuidesDirCache.get(preConfigOid) : undefined) ??
      defaultDir;
    const dirInfo =
      resolvedDir === defaultDir
        ? batchInfo.get(`${commit}:${defaultDir}`)
        : customDirInfo.get(`${commit}:${resolvedDir}`);
    const preDirOid = dirInfo?.type === 'tree' ? dirInfo.oid : null;

    // Fast skip: if the resolved guidesDir tree does not exist at this tip, skip immediately!
    if (!preDirOid && (!preConfigOid || configGuidesDirCache.has(preConfigOid))) continue;

    const inspected = inspectCommit(commit, preConfigOid, preDirOid ?? undefined);
    const { matches, unreadableOnly } = toCandidates(commit, refs, false, inspected);
    candidates.push(...matches);
    if (unreadableOnly) unreadableTips.push(unreadableOnly);
  }

  // R151: Never let unreadable blobless-clone tips without a match displace real matches or fabricate ambiguity!
  if (candidates.length > 0) {
    if (unreadableTips.length > 0) {
      for (const c of candidates) {
        c.unreadableOtherRefsCount = unreadableTips.length;
      }
    }
    return candidates;
  }

  if (unreadableTips.length > 0) {
    const first = unreadableTips[0];
    const allRefs = unreadableTips.flatMap(u => u.refs);
    return [
      {
        commit: first.commit,
        discoveryCommit: first.commit,
        codeRevision: null,
        codeRevisionReason: `${unreadableTips.length} ref(s) had unreadable guide blobs under "${first.targetDir}" locally (partial/blobless clone); fetch blobs for "${first.targetDir}" to discover "${guideId}".`,
        refs: allRefs,
        path: first.targetDir,
        fromDefaultBranch: first.fromDefaultBranch,
        unreadableTree: true,
        unreadableOtherRefsCount: unreadableTips.length,
      },
    ];
  }

  return [];
}
