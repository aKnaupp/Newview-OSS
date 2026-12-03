import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import {
  lstat as lstatAsync,
  mkdir as mkdirAsync,
  open as openAsync,
  readFile as readFileAsync,
  rename as renameAsync,
  unlink as unlinkAsync,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import {
  loadV1,
  resolveEnvDir,
  type ConfigDoc,
  type LockDoc,
} from '@newview/core';
import { resolveConfinedPath } from '@newview/engine';
import {
  canonicalizeFsPath,
  gitTryText,
  isBareGitRepo,
  readBlobBytes,
  readTreeEntry,
  resolveGitDirFast,
} from '@newview/git';

export interface PersistedTrustedRepo {
  path: string;
  commonGitDir: string;
  rootCommitOid?: string;
  trustedAt: string;
}

export interface PersistedProjectSpace {
  id: string;
  name: string;
  projectId?: string;
  repoPaths: string[];
  activeRepoPath: string | null;
}

export interface PersistedGuideViewState {
  mode: 'intro' | 'step' | 'changed-files' | 'test-locally';
  stepId?: string;
  stepRepo?: string;
  stepGuide?: string;
  flowId?: string;
  occurrenceIndex?: number;
  stage?: 'walkthrough' | 'map' | 'workbench';
  mapTab?: 'walkthrough' | 'architecture';
  introTab?: 'walkthrough' | 'architecture';
}

export interface PersistedHubWorkspace {
  version: 2;
  spaces: PersistedProjectSpace[];
  activeSpaceId: string | null;
  recentRepos: string[];
  lastGuideBySpace: Record<string, { repoPath: string; guidePath: string }>;
  lastGuideByRepo: Record<string, string>;
  lastViewByGuide: Record<string, PersistedGuideViewState>;
  trustedRepos: PersistedTrustedRepo[];
  developerLocalRestartEnabled?: boolean;
  lastBrowseDir?: string;
}

export class UnsupportedWorkspaceVersionError extends Error {
  readonly foundVersion: number;
  constructor(version: number) {
    super(`Unsupported Hub workspace schema version ${version}; refusing to overwrite.`);
    this.name = 'UnsupportedWorkspaceVersionError';
    this.foundVersion = version;
  }
}

const MAX_SPACES = 50;
const MAX_OPEN_REPOS = 50;
const MAX_RECENT_REPOS = 15;
const MAX_LAST_GUIDE_BY_REPO = 100;
const MAX_LAST_VIEW_BY_GUIDE = 200;
const HEX_OID_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/i;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms: number): void {
  try {
    Atomics.wait(SLEEP_BUF, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // Fallback spin
    }
  }
}

function renameSyncWithRetry(src: string, dest: string, maxAttempts = 6): void {
  let lastErr: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      renameSync(src, dest);
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException).code;
      if (
        process.platform === 'win32' &&
        (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') &&
        attempt + 1 < maxAttempts
      ) {
        sleepSyncMs(15 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

export function emptyWorkspaceState(): PersistedHubWorkspace {
  return {
    version: 2,
    spaces: [],
    activeSpaceId: null,
    recentRepos: [],
    lastGuideBySpace: {},
    lastGuideByRepo: {},
    lastViewByGuide: {},
    trustedRepos: [],
    developerLocalRestartEnabled: false,
  };
}

export function generateSpaceId(seed?: string): string {
  if (seed) {
    const digest = createHash('sha256').update(seed, 'utf8').digest('hex').slice(0, 10);
    return `space-${digest}`;
  }
  return `space-${randomBytes(5).toString('hex')}`;
}

/**
 * Produces a stable cross-platform view key `${canonicalRepoPath}\0${posixGuideRelPath}`
 * so Windows path casing and bare virtual paths map identically across reloads and restarts.
 */
export function makeGuideViewKey(repoPath: string, guidePathOrVirtual: string): string {
  const canonRepo = canonicalizeFsPath(repoPath);
  if (guidePathOrVirtual.startsWith('bare://')) {
    return `${canonRepo}\0${guidePathOrVirtual}`;
  }
  try {
    const rel = relative(canonRepo, canonicalizeFsPath(guidePathOrVirtual)).replace(/\\/g, '/');
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
      return `${canonRepo}\0${rel}`;
    }
  } catch {
    // fallback below
  }
  return `${canonRepo}\0${guidePathOrVirtual.replace(/\\/g, '/')}`;
}

export function deriveHumanRepoDisplayName(repoPath: string): { base: string; parent: string } {
  let target = repoPath;
  try {
    if (existsSync(repoPath)) {
      target = realpathSync(repoPath);
    }
  } catch {
    target = repoPath;
  }
  const base = basename(target) || 'Repository';
  const parent = basename(dirname(target)) || '';
  return { base, parent };
}

export function disambiguateSpaceName(
  desiredBase: string,
  repoPath: string,
  existingNames: Iterable<string>,
): string {
  const taken = new Set<string>();
  for (const n of existingNames) {
    taken.add(n.trim().toLowerCase());
  }
  const clean = desiredBase.trim() || 'Repository';
  if (!taken.has(clean.toLowerCase())) return clean;
  const { parent } = deriveHumanRepoDisplayName(repoPath);
  if (parent) {
    const qualified = `${parent}/${clean}`;
    if (!taken.has(qualified.toLowerCase())) return qualified;
  }
  for (let i = 2; i < 100; i++) {
    const cand = `${clean} (${i})`;
    if (!taken.has(cand.toLowerCase())) return cand;
  }
  return `${clean} (${randomBytes(2).toString('hex')})`;
}

/**
 * Resolves the Hub workspace persistence file path with strict test isolation precedence:
 * 1. Explicit `options.workspaceStateDir`
 * 2. `NEWVIEW_HUB_STATE_DIR` (if absolute)
 * 3. Explicit `options.runtimeDir` or `NEWVIEW_HUB_RUNTIME_DIR` (so isolated tests/smoke runs never read/write user state)
 * 4. If `options.writeRuntimeState === false` with no explicit override, returns `null` (persistence disabled)
 * 5. OS default application state directory (`%LOCALAPPDATA%\Newview`, `~/Library/Application Support/Newview`, `~/.config/newview`)
 */
export function resolveWorkspaceStatePath(options: {
  workspaceStateDir?: string;
  runtimeDir?: string;
  writeRuntimeState?: boolean;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
} = {}): string | null {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;

  const explicitStateDir = options.workspaceStateDir?.trim();
  if (explicitStateDir && isAbsolute(explicitStateDir)) {
    return join(explicitStateDir, 'hub-workspace.json');
  }

  const envStateDir = env.NEWVIEW_HUB_STATE_DIR?.trim();
  if (envStateDir && isAbsolute(envStateDir)) {
    return join(envStateDir, 'hub-workspace.json');
  }

  const explicitRuntimeDir = options.runtimeDir?.trim();
  if (explicitRuntimeDir && isAbsolute(explicitRuntimeDir)) {
    return join(explicitRuntimeDir, 'hub-workspace.json');
  }

  const envRuntimeDir = env.NEWVIEW_HUB_RUNTIME_DIR?.trim();
  if (envRuntimeDir && isAbsolute(envRuntimeDir)) {
    return join(envRuntimeDir, 'hub-workspace.json');
  }

  if (options.writeRuntimeState === false) {
    return null;
  }

  if (platform === 'win32') {
    const localAppData = resolveEnvDir(env.LOCALAPPDATA, join(homedir(), 'AppData', 'Local'));
    return join(localAppData, 'Newview', 'hub-workspace.json');
  }
  if (platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'Newview', 'hub-workspace.json');
  }
  const xdgConfig = resolveEnvDir(env.XDG_CONFIG_HOME, join(homedir(), '.config'));
  return join(xdgConfig, 'newview', 'hub-workspace.json');
}

function assertNotSymlinkPath(pathToCheck: string): void {
  if (!existsSync(pathToCheck)) return;
  const st = lstatSync(pathToCheck);
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing to operate on symlink for Hub workspace state: ${pathToCheck}`);
  }
}

function ensureRealParentDir(filePath: string): void {
  const dir = dirname(filePath);
  if (existsSync(dir)) {
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Hub workspace state directory must be a real directory: ${dir}`);
    }
    return;
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function dedupeCanonicalPaths(items: unknown, maxLen: number): string[] {
  if (!Array.isArray(items)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || !isAbsolute(trimmed)) continue;
    const canon = canonicalizeFsPath(trimmed);
    if (seen.has(canon)) continue;
    seen.add(canon);
    out.push(canon);
    if (out.length >= maxLen) break;
  }
  return out;
}

function sanitizeTrustedRepos(raw: unknown): PersistedTrustedRepo[] {
  const trustedRepos: PersistedTrustedRepo[] = [];
  const seenTrusted = new Set<string>();
  if (!Array.isArray(raw)) return trustedRepos;
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as Record<string, unknown>;
    if (
      typeof e.path !== 'string' ||
      !isAbsolute(e.path.trim()) ||
      typeof e.commonGitDir !== 'string' ||
      !isAbsolute(e.commonGitDir.trim()) ||
      typeof e.trustedAt !== 'string' ||
      !e.trustedAt.trim()
    ) {
      continue;
    }
    const canonPath = canonicalizeFsPath(e.path.trim());
    if (seenTrusted.has(canonPath)) continue;
    seenTrusted.add(canonPath);
    const rootCommitOid =
      typeof e.rootCommitOid === 'string' && HEX_OID_RE.test(e.rootCommitOid.trim())
        ? e.rootCommitOid.trim().toLowerCase()
        : undefined;
    trustedRepos.push({
      path: canonPath,
      commonGitDir: canonicalizeFsPath(e.commonGitDir.trim()),
      ...(rootCommitOid ? { rootCommitOid } : {}),
      trustedAt: e.trustedAt.trim(),
    });
  }
  return trustedRepos;
}

function sanitizeGuideViewState(raw: unknown): PersistedGuideViewState | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const mode = r.mode;
  if (mode !== 'intro' && mode !== 'step' && mode !== 'changed-files' && mode !== 'test-locally') {
    return null;
  }
  const out: PersistedGuideViewState = { mode };
  if (typeof r.stepId === 'string' && r.stepId.trim()) out.stepId = r.stepId.trim();
  if (typeof r.stepRepo === 'string' && r.stepRepo.trim()) out.stepRepo = r.stepRepo.trim();
  if (typeof r.stepGuide === 'string' && r.stepGuide.trim()) out.stepGuide = r.stepGuide.trim();
  if (typeof r.flowId === 'string' && r.flowId.trim()) out.flowId = r.flowId.trim();
  if (typeof r.occurrenceIndex === 'number' && Number.isInteger(r.occurrenceIndex) && r.occurrenceIndex >= 0) {
    out.occurrenceIndex = r.occurrenceIndex;
  }
  if (r.stage === 'walkthrough' || r.stage === 'map' || r.stage === 'workbench') {
    out.stage = r.stage;
  }
  if (r.mapTab === 'walkthrough' || r.mapTab === 'architecture') {
    out.mapTab = r.mapTab;
  }
  if (r.introTab === 'walkthrough' || r.introTab === 'architecture') {
    out.introTab = r.introTab;
  }
  return out;
}

export interface RepoProjectIdentity {
  projectId?: string;
  alias?: string;
  catalogAliases: Set<string>;
  commonGitDir?: string;
}

/**
 * Inspects a repository's project identity (inline `.newview/config.yaml` OR verified `policyLock`)
 * and `commonGitDir` to decide whether two repositories belong to the same multi-repo project
 * without letting spoofed `project.id` values or duplicate Git worktrees auto-merge.
 */
export function inspectRepoProjectIdentity(repoPath: string): RepoProjectIdentity {
  const empty: RepoProjectIdentity = { catalogAliases: new Set() };
  try {
    if (!existsSync(repoPath)) return empty;
    const bare = isBareGitRepo(repoPath);
    const gitInfo = resolveGitDirFast(repoPath);
    const commonGitDir = gitInfo ? canonicalizeFsPath(gitInfo.commonDir) : undefined;

    let cfgText: string | null = null;
    if (bare) {
      const entry = readTreeEntry(repoPath, 'HEAD', '.newview/config.yaml');
      const bytes = entry ? readBlobBytes(repoPath, entry.oid) : null;
      cfgText = bytes ? bytes.toString('utf8') : null;
    } else {
      const confined = resolveConfinedPath(repoPath, '.newview/config.yaml');
      if (confined && existsSync(confined) && !lstatSync(confined).isSymbolicLink()) {
        cfgText = readFileSync(confined, 'utf8');
      }
    }
    if (!cfgText) return { catalogAliases: new Set(), ...(commonGitDir ? { commonGitDir } : {}) };

    let cfg: ConfigDoc;
    try {
      cfg = loadV1<ConfigDoc>('config', cfgText);
    } catch {
      return { catalogAliases: new Set(), ...(commonGitDir ? { commonGitDir } : {}) };
    }
    const alias = cfg.repository?.alias?.trim() || undefined;
    let projectId = cfg.project?.id?.trim() || undefined;
    const catalogAliases = new Set<string>(Object.keys(cfg.project?.repositories ?? {}));

    // Repos using `project.from` declare their project catalog inside `policyLock`
    if ((!projectId || catalogAliases.size === 0) && cfg.repository?.policyLock?.lock) {
      const lockRel = cfg.repository.policyLock.lock;
      let lockText: string | null = null;
      if (bare) {
        const entry = readTreeEntry(repoPath, 'HEAD', lockRel);
        const bytes = entry ? readBlobBytes(repoPath, entry.oid) : null;
        lockText = bytes ? bytes.toString('utf8') : null;
      } else {
        const confinedLock = resolveConfinedPath(repoPath, lockRel);
        if (confinedLock && existsSync(confinedLock) && !lstatSync(confinedLock).isSymbolicLink()) {
          lockText = readFileSync(confinedLock, 'utf8');
        }
      }
      if (lockText) {
        try {
          const lockDoc = loadV1<LockDoc>('lock', lockText);
          if (!projectId && lockDoc.project?.id) {
            projectId = lockDoc.project.id.trim() || undefined;
          }
          for (const repoAlias of Object.keys(lockDoc.project?.repositories ?? {})) {
            catalogAliases.add(repoAlias);
          }
        } catch {
          // ignore malformed lock file
        }
      }
    }

    return {
      ...(projectId ? { projectId } : {}),
      ...(alias ? { alias } : {}),
      catalogAliases,
      ...(commonGitDir ? { commonGitDir } : {}),
    };
  } catch {
    return empty;
  }
}

/**
 * Returns true ONLY when two repositories share a non-empty `projectId`, have distinct `alias`es,
 * distinct `commonGitDir`s (preventing Git worktrees from auto-merging), AND reciprocally declare
 * each other's alias in `project.repositories` (preventing spoofed `project.id` merging).
 */
export function areReciprocalProjectPeers(a: RepoProjectIdentity, b: RepoProjectIdentity): boolean {
  if (!a.projectId || !b.projectId || a.projectId !== b.projectId) return false;
  if (!a.alias || !b.alias || a.alias === b.alias) return false;
  if (a.commonGitDir && b.commonGitDir && a.commonGitDir === b.commonGitDir) return false;
  return a.catalogAliases.has(b.alias) && b.catalogAliases.has(a.alias);
}

function migrateV1ToV2(obj: Record<string, unknown>): PersistedHubWorkspace {
  const openRepos = dedupeCanonicalPaths(obj.openRepos, MAX_OPEN_REPOS);
  const recentRepos = dedupeCanonicalPaths(obj.recentRepos, MAX_RECENT_REPOS);
  const activeRepoRaw =
    typeof obj.activeRepoPath === 'string' && isAbsolute(obj.activeRepoPath.trim())
      ? canonicalizeFsPath(obj.activeRepoPath.trim())
      : null;

  const lastGuideByRepo: Record<string, string> = {};
  if (obj.lastGuideByRepo && typeof obj.lastGuideByRepo === 'object' && !Array.isArray(obj.lastGuideByRepo)) {
    for (const [k, v] of Object.entries(obj.lastGuideByRepo as Record<string, unknown>)) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      if (typeof k === 'string' && typeof v === 'string' && k.trim() && v.trim() && isAbsolute(k.trim())) {
        const canonKey = canonicalizeFsPath(k.trim());
        lastGuideByRepo[canonKey] = v.trim();
      }
    }
  }

  const identities = new Map<string, RepoProjectIdentity>();
  for (const repoPath of openRepos) {
    identities.set(repoPath, inspectRepoProjectIdentity(repoPath));
  }

  const spaces: PersistedProjectSpace[] = [];
  const usedNames: string[] = [];

  for (const repoPath of openRepos) {
    const id = identities.get(repoPath) ?? { catalogAliases: new Set<string>() };
    // Try grouping into an existing space ONLY if every existing repo in that space is a reciprocal peer
    let targetSpace: PersistedProjectSpace | null = null;
    if (id.projectId) {
      for (const sp of spaces) {
        if (sp.projectId !== id.projectId) continue;
        const allPeers = sp.repoPaths.every(existingPath => {
          const otherId = identities.get(existingPath);
          return Boolean(otherId && areReciprocalProjectPeers(id, otherId));
        });
        if (allPeers) {
          targetSpace = sp;
          break;
        }
      }
    }

    if (targetSpace) {
      targetSpace.repoPaths.push(repoPath);
      if (activeRepoRaw === repoPath) {
        targetSpace.activeRepoPath = repoPath;
      }
    } else {
      const { base } = deriveHumanRepoDisplayName(repoPath);
      const name = disambiguateSpaceName(base, repoPath, usedNames);
      usedNames.push(name);
      spaces.push({
        id: generateSpaceId(repoPath),
        name,
        ...(id.projectId ? { projectId: id.projectId } : {}),
        repoPaths: [repoPath],
        activeRepoPath: repoPath,
      });
    }
  }

  let activeSpaceId: string | null = null;
  if (activeRepoRaw) {
    const owner = spaces.find(sp => sp.repoPaths.includes(activeRepoRaw));
    if (owner) {
      activeSpaceId = owner.id;
      owner.activeRepoPath = activeRepoRaw;
    }
  }
  if (!activeSpaceId && spaces.length > 0) {
    activeSpaceId = spaces[0].id;
  }

  const lastGuideBySpace: Record<string, { repoPath: string; guidePath: string }> = {};
  for (const sp of spaces) {
    const preferredRepo = sp.activeRepoPath ?? sp.repoPaths[0];
    if (preferredRepo && lastGuideByRepo[preferredRepo]) {
      lastGuideBySpace[sp.id] = { repoPath: preferredRepo, guidePath: lastGuideByRepo[preferredRepo] };
    }
  }

  const lastBrowseDir =
    typeof obj.lastBrowseDir === 'string' && isAbsolute(obj.lastBrowseDir.trim())
      ? obj.lastBrowseDir.trim()
      : undefined;

  return {
    version: 2,
    spaces: spaces.slice(0, MAX_SPACES),
    activeSpaceId,
    recentRepos,
    lastGuideBySpace,
    lastGuideByRepo,
    lastViewByGuide: {},
    trustedRepos: sanitizeTrustedRepos(obj.trustedRepos),
    developerLocalRestartEnabled: false,
    ...(lastBrowseDir ? { lastBrowseDir } : {}),
  };
}

function sanitizeWorkspaceStateV2(obj: Record<string, unknown>): PersistedHubWorkspace {
  const spaces: PersistedProjectSpace[] = [];
  const seenSpaceIds = new Set<string>();
  const ownedRepos = new Set<string>(); // Strict 1:N invariant: each canonical repoPath in <= 1 space

  if (Array.isArray(obj.spaces)) {
    for (const rawSpace of obj.spaces) {
      if (!rawSpace || typeof rawSpace !== 'object' || Array.isArray(rawSpace)) continue;
      const s = rawSpace as Record<string, unknown>;
      const rawId = typeof s.id === 'string' && s.id.trim() && !FORBIDDEN_KEYS.has(s.id.trim())
        ? s.id.trim().slice(0, 80)
        : generateSpaceId();
      if (seenSpaceIds.has(rawId)) continue;
      const rawRepos = dedupeCanonicalPaths(s.repoPaths, MAX_OPEN_REPOS).filter(p => !ownedRepos.has(p));
      if (rawRepos.length === 0) continue;
      for (const p of rawRepos) ownedRepos.add(p);
      seenSpaceIds.add(rawId);

      const fallbackName = deriveHumanRepoDisplayName(rawRepos[0]).base;
      const name = typeof s.name === 'string' && s.name.trim() ? s.name.trim().slice(0, 80) : fallbackName;
      const projectId =
        typeof s.projectId === 'string' && s.projectId.trim() ? s.projectId.trim().slice(0, 120) : undefined;
      const rawActive =
        typeof s.activeRepoPath === 'string' && isAbsolute(s.activeRepoPath.trim())
          ? canonicalizeFsPath(s.activeRepoPath.trim())
          : null;
      const activeRepoPath = rawActive && rawRepos.includes(rawActive) ? rawActive : rawRepos[0];

      spaces.push({
        id: rawId,
        name,
        ...(projectId ? { projectId } : {}),
        repoPaths: rawRepos,
        activeRepoPath,
      });
      if (spaces.length >= MAX_SPACES) break;
    }
  }

  let activeSpaceId =
    typeof obj.activeSpaceId === 'string' && seenSpaceIds.has(obj.activeSpaceId.trim())
      ? obj.activeSpaceId.trim()
      : null;
  if (!activeSpaceId && spaces.length > 0) {
    activeSpaceId = spaces[0].id;
  }

  const recentRepos = dedupeCanonicalPaths(obj.recentRepos, MAX_RECENT_REPOS);

  const lastGuideBySpace: Record<string, { repoPath: string; guidePath: string }> = {};
  if (obj.lastGuideBySpace && typeof obj.lastGuideBySpace === 'object' && !Array.isArray(obj.lastGuideBySpace)) {
    for (const [spaceId, rawVal] of Object.entries(obj.lastGuideBySpace as Record<string, unknown>)) {
      if (FORBIDDEN_KEYS.has(spaceId) || !seenSpaceIds.has(spaceId)) continue;
      if (!rawVal || typeof rawVal !== 'object' || Array.isArray(rawVal)) continue;
      const v = rawVal as Record<string, unknown>;
      if (typeof v.repoPath !== 'string' || !isAbsolute(v.repoPath.trim()) || typeof v.guidePath !== 'string' || !v.guidePath.trim()) {
        continue;
      }
      lastGuideBySpace[spaceId] = {
        repoPath: canonicalizeFsPath(v.repoPath.trim()),
        guidePath: v.guidePath.trim(),
      };
    }
  }

  const lastGuideByRepo: Record<string, string> = {};
  if (obj.lastGuideByRepo && typeof obj.lastGuideByRepo === 'object' && !Array.isArray(obj.lastGuideByRepo)) {
    const entries = Object.entries(obj.lastGuideByRepo as Record<string, unknown>);
    for (const [k, v] of entries.slice(-MAX_LAST_GUIDE_BY_REPO)) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      if (typeof k === 'string' && typeof v === 'string' && isAbsolute(k.trim()) && v.trim()) {
        lastGuideByRepo[canonicalizeFsPath(k.trim())] = v.trim();
      }
    }
  }

  const lastViewByGuide: Record<string, PersistedGuideViewState> = {};
  if (obj.lastViewByGuide && typeof obj.lastViewByGuide === 'object' && !Array.isArray(obj.lastViewByGuide)) {
    const entries = Object.entries(obj.lastViewByGuide as Record<string, unknown>);
    for (const [k, v] of entries.slice(-MAX_LAST_VIEW_BY_GUIDE)) {
      if (FORBIDDEN_KEYS.has(k) || !k.trim()) continue;
      const clean = sanitizeGuideViewState(v);
      if (clean) {
        lastViewByGuide[k] = clean;
      }
    }
  }

  const lastBrowseDir =
    typeof obj.lastBrowseDir === 'string' && isAbsolute(obj.lastBrowseDir.trim())
      ? obj.lastBrowseDir.trim()
      : undefined;

  return {
    version: 2,
    spaces,
    activeSpaceId,
    recentRepos,
    lastGuideBySpace,
    lastGuideByRepo,
    lastViewByGuide,
    trustedRepos: sanitizeTrustedRepos(obj.trustedRepos),
    developerLocalRestartEnabled: obj.developerLocalRestartEnabled === true,
    ...(lastBrowseDir ? { lastBrowseDir } : {}),
  };
}

function sanitizeWorkspaceState(raw: unknown): PersistedHubWorkspace {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyWorkspaceState();
  const obj = raw as Record<string, unknown>;
  const ver = obj.version;
  if (typeof ver === 'number' && ver > 2) {
    throw new UnsupportedWorkspaceVersionError(ver);
  }
  if (ver === 1) {
    return migrateV1ToV2(obj);
  }
  if (ver === 2) {
    return sanitizeWorkspaceStateV2(obj);
  }
  return emptyWorkspaceState();
}

export function loadWorkspaceState(statePath: string | null): PersistedHubWorkspace {
  if (!statePath) return emptyWorkspaceState();
  const dir = dirname(statePath);
  if (existsSync(dir)) {
    const dirSt = lstatSync(dir);
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
      throw new Error(`Hub workspace state directory must be a real directory: ${dir}`);
    }
  }
  if (!existsSync(statePath)) return emptyWorkspaceState();
  assertNotSymlinkPath(statePath);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(statePath, 'utf8'));
  } catch {
    return emptyWorkspaceState();
  }
  return sanitizeWorkspaceState(parsed);
}

function writeOneTimeV1BackupIfNeeded(statePath: string): void {
  if (!existsSync(statePath)) return;
  try {
    assertNotSymlinkPath(statePath);
    const rawText = readFileSync(statePath, 'utf8');
    const parsed = JSON.parse(rawText) as { version?: unknown };
    if (parsed?.version !== 1) return;
    const backupPath = join(dirname(statePath), 'hub-workspace.v1.bak.json');
    if (existsSync(backupPath)) return;
    let fd: number | null = null;
    try {
      fd = openSync(backupPath, 'wx', 0o600);
      writeFileSync(fd, rawText, 'utf8');
      fsyncSync(fd);
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // Best-effort backup; never block save if backup already exists or cannot be written
  }
}

export function saveWorkspaceStateAtomically(statePath: string | null, state: PersistedHubWorkspace): void {
  if (!statePath) return;
  ensureRealParentDir(statePath);
  assertNotSymlinkPath(statePath);

  // One-time rollback backup before overwriting an existing v1 file on disk
  writeOneTimeV1BackupIfNeeded(statePath);

  const normalized = sanitizeWorkspaceState(state);
  const tmpPath = `${statePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  let fd: number | null = null;
  try {
    fd = openSync(tmpPath, 'wx', 0o600);
    writeFileSync(fd, JSON.stringify(normalized, null, 2) + '\n', 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSyncWithRetry(tmpPath, statePath);
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

function sleepAsyncMs(ms: number): Promise<void> {
  return new Promise(resolvePromise => {
    const timer = setTimeout(resolvePromise, ms);
    timer.unref?.();
  });
}

async function renameAsyncWithRetry(src: string, dest: string, maxAttempts = 6): Promise<void> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      await renameAsync(src, dest);
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException).code;
      if (
        process.platform === 'win32' &&
        (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') &&
        attempt + 1 < maxAttempts
      ) {
        await sleepAsyncMs(15 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

async function assertNotSymlinkPathAsync(pathToCheck: string): Promise<void> {
  try {
    const st = await lstatAsync(pathToCheck);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to operate on symlink for Hub workspace state: ${pathToCheck}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
}

async function ensureRealParentDirAsync(filePath: string): Promise<void> {
  const dir = dirname(filePath);
  try {
    const st = await lstatAsync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Hub workspace state directory must be a real directory: ${dir}`);
    }
    return;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err;
    }
  }
  await mkdirAsync(dir, { recursive: true, mode: 0o700 });
}

async function writeOneTimeV1BackupIfNeededAsync(statePath: string): Promise<void> {
  try {
    await assertNotSymlinkPathAsync(statePath);
    const rawText = await readFileAsync(statePath, 'utf8');
    const parsed = JSON.parse(rawText) as { version?: unknown };
    if (parsed?.version !== 1) return;
    const backupPath = join(dirname(statePath), 'hub-workspace.v1.bak.json');
    const handle = await openAsync(backupPath, 'wx', 0o600);
    try {
      await handle.writeFile(rawText, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // Best-effort backup; never block save if backup already exists or cannot be written
  }
}

/**
 * Non-blocking async atomic persistence for Hub HTTP / SSE mutations.
 * Never blocks the Node.js event loop with `Atomics.wait` during Windows AV/indexer rename retries.
 */
export async function saveWorkspaceStateAtomicallyAsync(
  statePath: string | null,
  state: PersistedHubWorkspace,
): Promise<void> {
  if (!statePath) return;
  await ensureRealParentDirAsync(statePath);
  await assertNotSymlinkPathAsync(statePath);
  await writeOneTimeV1BackupIfNeededAsync(statePath);

  const normalized = sanitizeWorkspaceState(state);
  const tmpPath = `${statePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  let handle: Awaited<ReturnType<typeof openAsync>> | null = null;
  try {
    handle = await openAsync(tmpPath, 'wx', 0o600);
    await handle.writeFile(JSON.stringify(normalized, null, 2) + '\n', 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    await renameAsyncWithRetry(tmpPath, statePath);
  } catch (err) {
    if (handle !== null) {
      try {
        await handle.close();
      } catch {
        // ignore
      }
    }
    try {
      await unlinkAsync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

/**
 * Computes a deterministic root commit OID for a repository (`git rev-list --max-parents=0 HEAD`,
 * sorted lexically) to bind persisted opt-in trust against directory-swap attacks.
 */
export function computeRepoRootCommitOid(repoPath: string): string | undefined {
  const res = gitTryText(repoPath, ['rev-list', '--max-parents=0', 'HEAD']);
  if (!res.ok || !res.stdout) return undefined;
  const roots = res.stdout
    .split(/\r?\n/)
    .map(l => l.trim().toLowerCase())
    .filter(l => HEX_OID_RE.test(l))
    .sort();
  return roots[0];
}

/**
 * Constructs a verified `PersistedTrustedRepo` binding for a non-bare, non-symlink repository.
 * Returns `null` if the repository is bare, a symbolic link, or not a valid Git checkout.
 */
export function createPersistedTrustedRepo(repoPath: string): PersistedTrustedRepo | null {
  try {
    if (!existsSync(repoPath)) return null;
    if (lstatSync(repoPath).isSymbolicLink()) return null;
    if (isBareGitRepo(repoPath)) return null;
    const gitInfo = resolveGitDirFast(repoPath);
    if (!gitInfo || gitInfo.isBare) return null;
    const rootCommitOid = computeRepoRootCommitOid(repoPath);
    return {
      path: canonicalizeFsPath(repoPath),
      commonGitDir: canonicalizeFsPath(gitInfo.commonDir),
      ...(rootCommitOid ? { rootCommitOid } : {}),
      trustedAt: new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

/**
 * Verifies a persisted opt-in trusted repository entry on Hub startup:
 * rejects missing paths, symbolic links, bare repositories, mismatched `commonGitDir`,
 * and mismatched `rootCommitOid` (directory-swap defense).
 */
export function verifyPersistedTrustedRepo(entry: PersistedTrustedRepo): boolean {
  try {
    if (!entry.path || !entry.commonGitDir || !existsSync(entry.path)) return false;
    if (lstatSync(entry.path).isSymbolicLink()) return false;
    if (isBareGitRepo(entry.path)) return false;
    const gitInfo = resolveGitDirFast(entry.path);
    if (!gitInfo || gitInfo.isBare) return false;
    if (canonicalizeFsPath(gitInfo.commonDir) !== canonicalizeFsPath(entry.commonGitDir)) {
      return false;
    }
    if (entry.rootCommitOid) {
      const currentRoot = computeRepoRootCommitOid(entry.path);
      if (!currentRoot || currentRoot !== entry.rootCommitOid.toLowerCase()) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}
