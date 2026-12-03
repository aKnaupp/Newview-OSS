import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  defaultClonesPath,
  gitBlobOid,
  loadV1,
  NAVIGATION_BUDGET,
  normalizeGitRemote,
  patchYamlDocument,
  resolveClonePath,
  stringifyCompactYaml,
  type ClonesDoc,
  type ConfigDoc,
  type Diagnostic,
  type GuideDoc,
  type LockDoc,
  type RepositoryIdentity,
} from '@newview/core';
import {
  canonicalizeFsPath,
  getGitTopLevel,
  getObjectFormat,
  getRepoRemotes,
  gitTryTextWithUserTransport,
  gitTryTextWithUserTransportAsync,
  isBareGitRepo,
  readBlobBytes,
  readTreeEntry,
  resolveCommit,
  resolveGitRepoRoot,
} from './exec.js';
import { discoverLocalParticipantGuide, type DiscoveredGuideCandidate } from './discovery.js';

export interface ParticipantResolution {
  repo: string;
  guideId: string;
  state: 'resolved' | 'missing-clone' | 'invalid-mapping' | 'ambiguous' | 'not-found';
  /** Verified code repository working directory (ONLY populated when usable!). */
  cwd?: string;
  /** Mapped directory even when invalid/ambiguous/not-found (for display only, never promoted as verified checkout). */
  mappedPath?: string;
  /** Dedicated review-storage checkout when guide lives in a separate reviews repository. */
  storageCwd?: string;
  remoteUrl?: string;
  reason?: string;
  selected?: DiscoveredGuideCandidate;
  candidates?: DiscoveredGuideCandidate[];
  /** Redacted secret diagnostics if the discovered participant guide contained credentials. */
  diagnostics?: Diagnostic[];
}

export interface CrossRepoStepNode {
  repo: string;
  guide: string;
  cwd: string;
  /** Commit where the guide YAML was read. */
  discoveryCommit: string;
  /** Verified immutable code commit for reading diff/code blocks. */
  commit: string;
  flowId: string;
  flowTitle: string;
  /** 0-based position inside the owning CrossRepoFlowGroup. */
  occurrenceIndex: number;
  stepId: string;
  title: string;
  hasBranch: boolean;
  isTerminal: boolean;
  isExternal: boolean;
  transitionFromRepo?: string;
}

export interface CrossRepoFlowGroup {
  id: string;
  title: string;
  isComposed: boolean;
  steps: CrossRepoStepNode[];
}

export interface ResolvedFlowSequence {
  originRepo: string;
  originGuide: string;
  originGuideDoc: GuideDoc;
  originCwd: string;
  originCommit: string;
  /** Set when entered via a participant guide whose `coordination.origin` resolved to a different origin. */
  enteredViaParticipant?: { repo: string; guide: string; originState: ParticipantResolution['state'] };
  participants: ParticipantResolution[];
  flows: CrossRepoFlowGroup[];
  entryFlowId: string;
  entryStep?: { repo: string; guide: string; flowId: string; stepId: string };
  steps: CrossRepoStepNode[];
  unresolvedTargets: Array<{ repo: string; guide: string; flow?: string; step?: string; reason: string }>;
  diagnostics: Diagnostic[];
}

/**
 * Strict Git remote validator aligned with `spec/v1/config.schema.json` (R206):
 * - Rejects Git remote helper syntax (`ext::`, `fd::`, `<helper>::`, SCP paths starting with `:`).
 * - Rejects leading `-` option injection in user/host/URL.
 * - Rejects embedded URL passwords (`user:pass@`) and non-https/http/ssh schemes.
 */
export function isValidRemoteUrl(url: string): boolean {
  if (!url || /\s/.test(url)) return false;
  if (url.startsWith('-') || url.includes('::')) return false;
  if (/^(?:javascript|data|vbscript|file):/i.test(url)) return false;

  if (url.includes('://')) {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:' && parsed.protocol !== 'ssh:') {
        return false;
      }
      if (!parsed.hostname || parsed.hostname.startsWith('-')) return false;
      if (parsed.username.startsWith('-') || parsed.password !== '') return false;
      if (!parsed.pathname || parsed.pathname === '/') return false;
      return true;
    } catch {
      return false;
    }
  }

  // SCP syntax: [user@]host:path — reject leading `-` in user/host and reject path starting with `:` or `/` or `(`
  return /^(?:(?![-])[A-Za-z0-9._-]+@)?(?:\[[0-9A-Fa-f:]+\]|(?![-])[A-Za-z0-9.-]+):(?![:/()\s])[^\s()]+$/.test(url);
}

const CLONE_PROTOCOL_FLAGS = [
  '-c',
  'protocol.allow=never',
  '-c',
  'protocol.https.allow=always',
  '-c',
  'protocol.http.allow=always',
  '-c',
  'protocol.ssh.allow=always',
] as const;

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const CLONES_LOCK_EXPIRE_MS = 30_000;
const CLONES_EMPTY_LOCK_EXPIRE_MS = 5_000;

/**
 * Lock acquisition with mtime-based expiry + atomic rename reclamation (R208)
 * so empty or crashed/PID-reused `.lock` files never deadlock `clones.yaml` writes forever.
 */
function tryAcquireClonesLockOnce(lockFile: string, token: string): (() => void) | null {
  try {
    writeFileSync(lockFile, token + '\n', { flag: 'wx', mode: 0o600 });
    return () => {
      try {
        if (existsSync(lockFile) && readFileSync(lockFile, 'utf8').trim() === token) {
          rmSync(lockFile, { force: true });
        }
      } catch {
        // Ignore
      }
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw err;
    }
    try {
      const st = statSync(lockFile);
      const ageMs = Date.now() - st.mtimeMs;
      const raw = readFileSync(lockFile, 'utf8').trim();
      const ownerPid = Number.parseInt(raw.split(':')[0] ?? '0', 10);
      const pidDead = ownerPid > 0 && !isPidAlive(ownerPid);
      const expired =
        ageMs > CLONES_LOCK_EXPIRE_MS || ((!raw || Number.isNaN(ownerPid) || ownerPid <= 0) && ageMs > CLONES_EMPTY_LOCK_EXPIRE_MS);

      if (pidDead || expired) {
        // R084: Rename-then-verify prevents unlinking a fresh lock created by another process between read and rename
        const claimed = `${lockFile}.stale.${process.pid}.${randomBytes(4).toString('hex')}`;
        try {
          renameSync(lockFile, claimed);
        } catch {
          // Another process beat us to reclaiming it
          return null;
        }
        try {
          const claimedRaw = readFileSync(claimed, 'utf8').trim();
          if (claimedRaw !== raw) {
            try {
              linkSync(claimed, lockFile);
            } catch {
              // Another process already holds lockFile
            }
          }
        } catch {
          // Ignore verification read failure
        } finally {
          try {
            rmSync(claimed, { force: true });
          } catch {
            // Ignore cleanup failure
          }
        }
      }
    } catch {
      // Retry briefly
    }
    return null;
  }
}

function acquireClonesLock(targetPath: string): () => void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const lockFile = `${targetPath}.lock`;
  const token = `${process.pid}:${randomBytes(4).toString('hex')}`;
  const deadline = Date.now() + 5000;
  const sleepArr = new Int32Array(new SharedArrayBuffer(4));

  while (Date.now() < deadline) {
    const release = tryAcquireClonesLockOnce(lockFile, token);
    if (release) return release;
    Atomics.wait(sleepArr, 0, 0, 25);
  }
  throw new Error(`Timed out waiting for lock file "${lockFile}" while updating "${targetPath}".`);
}

async function acquireClonesLockAsync(targetPath: string, timeoutMs = 5000): Promise<() => void> {
  mkdirSync(dirname(targetPath), { recursive: true });
  const lockFile = `${targetPath}.lock`;
  const token = `${process.pid}:${randomBytes(4).toString('hex')}`;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const release = tryAcquireClonesLockOnce(lockFile, token);
    if (release) return release;
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for lock file "${lockFile}" while updating "${targetPath}".`);
}

export function safeLoadClonesFile(customPath?: string): {
  clones: ClonesDoc | null;
  diagnostic?: Diagnostic;
  path: string;
} {
  const target = customPath || defaultClonesPath();
  if (!existsSync(target)) {
    return { clones: null, path: target };
  }
  try {
    const raw = readFileSync(target);
    return { clones: loadV1<ClonesDoc>('clones', raw), path: target };
  } catch (err) {
    return {
      clones: null,
      path: target,
      diagnostic: {
        code: 'clones.unreadable',
        severity: 'warning',
        path: target,
        message: `Private clone map "${target}" could not be loaded (${(err as Error).message}). Original file was preserved; repair or upgrade before editing clone mappings.`,
      },
    };
  }
}

/**
 * Targeted comment-preserving writer for `clones.yaml` using `patchYamlDocument` (R209),
 * validating existing & resulting documents with `loadV1` (never clobbering future editions)
 * and cleaning up temp files on error (R208).
 */
function writeCloneMappingUnlocked(
  targetPath: string,
  projectId: string | undefined,
  alias: string,
  absDir: string,
): string {
  let nextYaml: string;
  if (existsSync(targetPath)) {
    const existingRaw = readFileSync(targetPath);
    // Validate existing document first (refuses future-edition or malformed files without overwriting)
    loadV1<ClonesDoc>('clones', existingRaw);
    const existingText = existingRaw.toString('utf8');
    nextYaml = patchYamlDocument(existingText, doc => {
      if (projectId) {
        doc.setIn(['projects', projectId, 'clones', alias], absDir);
      } else {
        doc.setIn(['clones', alias], absDir);
      }
    });
    // Validate patched output before writing to disk
    loadV1<ClonesDoc>('clones', nextYaml);
  } else {
    const doc: ClonesDoc = { schemaVersion: 1 };
    if (projectId) {
      doc.projects = { [projectId]: { clones: { [alias]: absDir } } };
    } else {
      doc.clones = { [alias]: absDir };
    }
    nextYaml = stringifyCompactYaml(doc);
  }

  mkdirSync(dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
  try {
    const fd = openSync(tmp, 'w', 0o600);
    try {
      writeFileSync(fd, nextYaml, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(tmp, targetPath);
        break;
      } catch (renameErr) {
        const code = (renameErr as NodeJS.ErrnoException)?.code;
        if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && attempt < 5) {
          Atomics.wait(sleepBuf, 0, 0, 10 * (1 << attempt));
          continue;
        }
        throw renameErr;
      }
    }
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Ignore cleanup failure
    }
    throw err;
  }
  return targetPath;
}

function validateGitRootForCloneMapping(localDir: string): string {
  const absDir = resolve(localDir);
  if (!existsSync(absDir)) {
    throw new Error(`Directory "${absDir}" does not exist.`);
  }
  const topLevel = getGitTopLevel(absDir);
  // R212: Compare canonicalized realpaths so symlinks/junctions/case-insensitive drive letters work
  if (!topLevel || canonicalizeFsPath(topLevel) !== canonicalizeFsPath(absDir)) {
    throw new Error(
      !topLevel
        ? `Selected folder "${absDir}" is not a Git repository root.`
        : `Selected folder "${absDir}" is a subdirectory of Git repository root "${topLevel}".`,
    );
  }
  return absDir;
}

export function saveCloneMapping(
  projectId: string | undefined,
  alias: string,
  localDir: string,
  customClonesPath?: string,
): string {
  const absDir = validateGitRootForCloneMapping(localDir);
  const targetPath = customClonesPath || defaultClonesPath();
  const release = acquireClonesLock(targetPath);
  try {
    return writeCloneMappingUnlocked(targetPath, projectId, alias, absDir);
  } finally {
    release();
  }
}

export async function saveCloneMappingAsync(
  projectId: string | undefined,
  alias: string,
  localDir: string,
  customClonesPath?: string,
  lockTimeoutMs = 5000,
): Promise<string> {
  const absDir = validateGitRootForCloneMapping(localDir);
  const targetPath = customClonesPath || defaultClonesPath();
  const release = await acquireClonesLockAsync(targetPath, lockTimeoutMs);
  try {
    return writeCloneMappingUnlocked(targetPath, projectId, alias, absDir);
  } finally {
    release();
  }
}

export function cloneParticipantRepository(options: {
  remoteUrl: string;
  destinationDir: string;
  projectId?: string;
  alias: string;
  clonesPath?: string;
}): { ok: boolean; cwd?: string; error?: string } {
  if (!isValidRemoteUrl(options.remoteUrl)) {
    return { ok: false, error: `Invalid Git remote URL "${options.remoteUrl}".` };
  }
  const dest = resolve(options.destinationDir);
  if (existsSync(dest)) {
    return { ok: false, error: `Destination "${dest}" already exists.` };
  }
  mkdirSync(dirname(dest), { recursive: true });
  const res = gitTryTextWithUserTransport(dirname(dest), [
    ...CLONE_PROTOCOL_FLAGS,
    'clone',
    '--no-recurse-submodules',
    '--',
    options.remoteUrl,
    dest,
  ]);
  if (!res.ok) {
    return { ok: false, error: res.stderr.trim() || 'git clone failed.' };
  }
  try {
    saveCloneMapping(options.projectId, options.alias, dest, options.clonesPath);
  } catch (err) {
    return {
      ok: false,
      cwd: dest,
      error: `Cloned to ${dest}, but failed to update clones.yaml: ${(err as Error).message}`,
    };
  }
  return { ok: true, cwd: dest };
}

export async function cloneParticipantRepositoryAsync(options: {
  remoteUrl: string;
  destinationDir: string;
  projectId?: string;
  alias: string;
  clonesPath?: string;
}): Promise<{ ok: boolean; cwd?: string; error?: string }> {
  if (!isValidRemoteUrl(options.remoteUrl)) {
    return { ok: false, error: `Invalid Git remote URL "${options.remoteUrl}".` };
  }
  const dest = resolve(options.destinationDir);
  if (existsSync(dest)) {
    return { ok: false, error: `Destination "${dest}" already exists.` };
  }
  mkdirSync(dirname(dest), { recursive: true });
  const res = await gitTryTextWithUserTransportAsync(dirname(dest), [
    ...CLONE_PROTOCOL_FLAGS,
    'clone',
    '--no-recurse-submodules',
    '--',
    options.remoteUrl,
    dest,
  ]);
  if (!res.ok) {
    return { ok: false, error: res.stderr.trim() || 'git clone failed.' };
  }
  try {
    await saveCloneMappingAsync(options.projectId, options.alias, dest, options.clonesPath);
  } catch (err) {
    return {
      ok: false,
      cwd: dest,
      error: `Cloned to ${dest}, but failed to update clones.yaml: ${(err as Error).message}`,
    };
  }
  return { ok: true, cwd: dest };
}

/**
 * Resolves the effective project catalog (`id` and `repositories`), honoring imported `project.from`
 * via the verified policy-tree lock (with fallback to HEAD/disk when a PR introduces or refreshes
 * a policy lock — R215) or a mapped source catalog repository.
 */
export function resolveEffectiveProjectCatalog(
  originCwd: string,
  config?: ConfigDoc | null,
  clones?: ClonesDoc | null,
  options: { treeRef?: string; allowDiskLock?: boolean } = {},
): { projectId?: string; repositories: Record<string, RepositoryIdentity>; introducedByChange?: boolean } {
  if (!config) return { projectId: undefined, repositories: {} };
  if (config.project.id && config.project.repositories) {
    return { projectId: config.project.id, repositories: config.project.repositories };
  }

  const policyLock = config.repository.policyLock;
  if (policyLock?.lock && policyLock?.blob) {
    const readLockAtRef = (refName: string): Buffer | null => {
      const commit = resolveCommit(originCwd, refName);
      if (!commit) return null;
      const ent = readTreeEntry(originCwd, commit, policyLock.lock);
      if (ent && ent.type === 'blob' && ent.oid === policyLock.blob) {
        return readBlobBytes(originCwd, ent.oid);
      }
      return null;
    };

    const readVerifiedLockBytes = (): { bytes: Buffer | null; introducedByChange: boolean } => {
      if (options.treeRef) {
        const atTarget = readLockAtRef(options.treeRef);
        if (atTarget) return { bytes: atTarget, introducedByChange: false };
      }
      // R215: If the PR introduces or updates `policyLock`, fall back to HEAD (or verified disk bytes)
      // marking the catalog as `introducedByChange` for local inspection.
      const atHead = readLockAtRef('HEAD');
      if (atHead) return { bytes: atHead, introducedByChange: Boolean(options.treeRef) };

      if (options.allowDiskLock !== false) {
        const lockAbs = join(originCwd, policyLock.lock);
        if (existsSync(lockAbs)) {
          const diskBytes = readFileSync(lockAbs);
          const actualOid = gitBlobOid(diskBytes, getObjectFormat(originCwd));
          if (actualOid === policyLock.blob) {
            return { bytes: diskBytes, introducedByChange: Boolean(options.treeRef) };
          }
        }
      }
      return { bytes: null, introducedByChange: false };
    };

    try {
      const { bytes: verifiedBytes, introducedByChange } = readVerifiedLockBytes();
      if (verifiedBytes) {
        const lock = loadV1<LockDoc>('lock', verifiedBytes);
        if (lock.project?.id && lock.project?.repositories) {
          return {
            projectId: config.project.id ?? lock.project.id,
            repositories: { ...lock.project.repositories, ...(config.project.repositories ?? {}) },
            ...(introducedByChange ? { introducedByChange: true } : {}),
          };
        }
      }
    } catch {
      // Fall through to project.from lookup
    }
  }

  const from = config.project.from;
  if (from && clones) {
    let sourceCwd: string | undefined;
    if (from.repo) {
      sourceCwd = resolveClonePath(clones, config.project.id, from.repo);
    }
    if (!sourceCwd && from.remote) {
      const targetNorm = normalizeGitRemote(from.remote);
      const allCandidateDirs = new Set<string>(Object.values(clones.clones ?? {}));
      for (const proj of Object.values(clones.projects ?? {})) {
        for (const dir of Object.values(proj.clones ?? {})) allCandidateDirs.add(dir);
      }
      for (const dir of allCandidateDirs) {
        if (!existsSync(dir)) continue;
        const remotes = getRepoRemotes(dir);
        if (remotes.some(r => normalizeGitRemote(r.url) === targetNorm)) {
          sourceCwd = dir;
          break;
        }
      }
    }
    if (sourceCwd && existsSync(sourceCwd)) {
      const commit = resolveCommit(sourceCwd, from.revision);
      const ent = commit ? readTreeEntry(sourceCwd, commit, from.path) : null;
      const bytes = ent ? readBlobBytes(sourceCwd, ent.oid) : null;
      if (bytes) {
        try {
          const imported = loadV1<ConfigDoc>('config', bytes);
          return {
            projectId: config.project.id ?? imported.project.id,
            repositories: { ...(imported.project.repositories ?? {}), ...(config.project.repositories ?? {}) },
          };
        } catch {
          // Ignore malformed imported catalog
        }
      }
    }
  }

  return {
    projectId: config.project.id,
    repositories: config.project.repositories ?? {},
  };
}

export function participantRefSelectionKey(
  projectId: string | undefined,
  originGuideId: string,
  participantRepo: string,
  participantGuideId: string,
): string {
  return `${projectId ?? 'default'}\0${originGuideId}\0${participantRepo}\0${participantGuideId}`;
}

function findDedicatedReviewStorageCwd(
  clones: ClonesDoc | null,
  projectId: string | undefined,
  repositories: Record<string, RepositoryIdentity>,
  originCwd: string,
): string | undefined {
  const aliases = new Set<string>(Object.keys(repositories));
  if (projectId && clones?.projects?.[projectId]?.clones) {
    for (const a of Object.keys(clones.projects[projectId].clones)) aliases.add(a);
  }
  for (const a of Object.keys(clones?.clones ?? {})) aliases.add(a);

  const canonOrigin = canonicalizeFsPath(originCwd);
  for (const alias of aliases) {
    const dir = resolveClonePath(clones, projectId, alias);
    if (!dir || canonicalizeFsPath(dir) === canonOrigin || !existsSync(dir)) continue;
    try {
      let cfgBytes: Buffer | null = null;
      if (isBareGitRepo(dir)) {
        const entry = readTreeEntry(dir, 'HEAD', '.newview/config.yaml');
        if (entry) cfgBytes = readBlobBytes(dir, entry.oid);
      } else {
        const cfgFile = join(dir, '.newview/config.yaml');
        if (existsSync(cfgFile)) cfgBytes = readFileSync(cfgFile);
      }
      if (!cfgBytes) continue;
      const cfg = loadV1<ConfigDoc>('config', cfgBytes);
      if (cfg.repository.mode === 'reviews') return dir;
    } catch {
      continue;
    }
  }
  return undefined;
}

function resolveSingleParticipant(options: {
  repo: string;
  guideId: string;
  expectedChangeId: string;
  projectId: string | undefined;
  originGuideId: string;
  originRepoAlias?: string;
  originCwd?: string;
  repositories: Record<string, RepositoryIdentity>;
  clones: ClonesDoc | null;
  storageCwd?: string;
  selectedRefs?: Record<string, string>;
}): ParticipantResolution {
  const {
    repo,
    guideId,
    expectedChangeId,
    projectId,
    originGuideId,
    originRepoAlias,
    originCwd,
    repositories,
    clones,
    storageCwd,
    selectedRefs,
  } = options;

  // R214: If the participant lives in the SAME repository as the opened guide, use `originCwd` directly!
  const isSelfRepo = Boolean(originCwd && originRepoAlias && repo === originRepoAlias);
  const mapped = isSelfRepo ? originCwd : resolveClonePath(clones, projectId, repo);
  const remoteUrl = repositories[repo]?.remote;

  if (!mapped) {
    return { repo, guideId, state: 'missing-clone', remoteUrl };
  }
  if (!existsSync(mapped)) {
    return {
      repo,
      guideId,
      state: 'invalid-mapping',
      mappedPath: mapped,
      remoteUrl,
      reason: `Mapped directory "${mapped}" does not exist on disk.`,
    };
  }
  const topLevel = resolveGitRepoRoot(mapped);
  // R212: Canonicalize both paths via realpathSync.native before comparing Git roots
  if (!topLevel || canonicalizeFsPath(topLevel) !== canonicalizeFsPath(mapped)) {
    return {
      repo,
      guideId,
      state: 'invalid-mapping',
      mappedPath: mapped,
      remoteUrl,
      reason: !topLevel
        ? `Mapped directory "${mapped}" is not a valid Git repository.`
        : `Mapped directory "${mapped}" is a subdirectory, not the Git repository root ("${topLevel}").`,
    };
  }

  const scopedKey = participantRefSelectionKey(projectId, originGuideId, repo, guideId);
  const explicitRef = selectedRefs?.[scopedKey] ?? selectedRefs?.[repo];

  let candidates = discoverLocalParticipantGuide(mapped, guideId, {
    explicitRef,
    expectedRepo: repo,
    expectedChangeId,
  });
  let usedStorageCwd: string | undefined;

  if (candidates.length === 0 && storageCwd && existsSync(storageCwd)) {
    candidates = discoverLocalParticipantGuide(storageCwd, guideId, {
      explicitRef,
      expectedRepo: repo,
      expectedChangeId,
      codeCwd: mapped,
    });
    if (candidates.length > 0) usedStorageCwd = storageCwd;
  }

  if (candidates.length === 0) {
    return {
      repo,
      guideId,
      state: 'not-found',
      mappedPath: mapped,
      remoteUrl,
      reason: `Guide "${guideId}" for change "${expectedChangeId}" was not found in "${repo}".`,
    };
  }
  if (candidates.length > 1) {
    return {
      repo,
      guideId,
      state: 'ambiguous',
      mappedPath: mapped,
      remoteUrl,
      candidates,
      reason: `Multiple local commits contain "${guideId}" in "${repo}"; pick one.`,
    };
  }

  const chosen = candidates[0];
  if (chosen.duplicatePaths?.length) {
    return {
      repo,
      guideId,
      state: 'ambiguous',
      mappedPath: mapped,
      remoteUrl,
      candidates,
      reason: `Duplicate guide ID "${guideId}" found in ${chosen.duplicatePaths.join(', ')}.`,
    };
  }
  if (chosen.unreadableTree || !chosen.guide) {
    return {
      repo,
      guideId,
      state: 'not-found',
      mappedPath: mapped,
      remoteUrl,
      candidates,
      reason: chosen.codeRevisionReason ?? `Guide "${guideId}" could not be read reliably in "${repo}".`,
    };
  }
  if (chosen.secretFindings && chosen.secretFindings.length > 0) {
    const secretDiagnostics: Diagnostic[] = chosen.secretFindings.map(f => ({
      code: 'secret.detected',
      severity: 'error',
      message: `Potential credential matched rule "${f.rule}" in participant guide "${repo}/${guideId}". Remove before sharing.`,
      repo,
      guide: guideId,
      path: chosen.path,
      line: f.line,
      column: f.column,
      rule: f.rule,
    }));
    return {
      repo,
      guideId,
      state: 'not-found',
      mappedPath: mapped,
      remoteUrl,
      reason: `Participant guide "${repo}/${guideId}" was blocked due to detected potential credential(s).`,
      diagnostics: secretDiagnostics,
    };
  }
  if (!chosen.codeRevision) {
    return {
      repo,
      guideId,
      state: 'not-found',
      mappedPath: mapped,
      remoteUrl,
      candidates,
      reason: chosen.codeRevisionReason ?? `Reviewed code revision for "${guideId}" is unavailable locally.`,
    };
  }

  return {
    repo,
    guideId,
    state: 'resolved',
    cwd: mapped,
    mappedPath: mapped,
    ...(usedStorageCwd ? { storageCwd: usedStorageCwd } : {}),
    remoteUrl,
    selected: chosen,
    candidates,
  };
}

export function resolveParticipants(options: {
  originCwd: string;
  originGuide: GuideDoc;
  config?: ConfigDoc | null;
  clones?: ClonesDoc | null;
  clonesPath?: string;
  selectedRefsByRepo?: Record<string, string>;
}): ParticipantResolution[] {
  const loadedClones =
    options.clones !== undefined
      ? { clones: options.clones, diagnostic: undefined }
      : safeLoadClonesFile(options.clonesPath);
  const clones = loadedClones.clones;
  const catalog = resolveEffectiveProjectCatalog(options.originCwd, options.config, clones);
  const storageCwd = findDedicatedReviewStorageCwd(clones, catalog.projectId, catalog.repositories, options.originCwd);
  const originRepoAlias = options.config?.repository.alias ?? options.originGuide.repo;

  const wanted = new Map<string, { repo: string; guideId: string }>();

  const coordOrigin = options.originGuide.coordination?.origin;
  if (
    coordOrigin &&
    (coordOrigin.repo !== options.originGuide.repo || coordOrigin.guide !== options.originGuide.id)
  ) {
    wanted.set(`${coordOrigin.repo}\0${coordOrigin.guide}`, {
      repo: coordOrigin.repo,
      guideId: coordOrigin.guide,
    });
  }

  if (
    options.originGuide.entry &&
    typeof options.originGuide.entry === 'object' &&
    (options.originGuide.entry.repo !== options.originGuide.repo ||
      options.originGuide.entry.guide !== options.originGuide.id)
  ) {
    wanted.set(`${options.originGuide.entry.repo}\0${options.originGuide.entry.guide}`, {
      repo: options.originGuide.entry.repo,
      guideId: options.originGuide.entry.guide,
    });
  }

  for (const p of options.originGuide.coordination?.participants ?? []) {
    if (p.repo !== options.originGuide.repo || p.guide !== options.originGuide.id) {
      wanted.set(`${p.repo}\0${p.guide}`, { repo: p.repo, guideId: p.guide });
    }
  }
  for (const flow of options.originGuide.flows ?? []) {
    for (const member of flow.sequence ?? []) {
      if (typeof member === 'object' && (member.repo !== options.originGuide.repo || member.guide !== options.originGuide.id)) {
        wanted.set(`${member.repo}\0${member.guide}`, { repo: member.repo, guideId: member.guide });
      }
    }
    for (const stepRef of flow.steps ?? []) {
      if (typeof stepRef === 'object' && (stepRef.repo !== options.originGuide.repo || stepRef.guide !== options.originGuide.id)) {
        wanted.set(`${stepRef.repo}\0${stepRef.guide}`, { repo: stepRef.repo, guideId: stepRef.guide });
      }
    }
  }

  const results: ParticipantResolution[] = [];
  for (const { repo, guideId } of wanted.values()) {
    results.push(
      resolveSingleParticipant({
        repo,
        guideId,
        expectedChangeId: options.originGuide.changeId,
        projectId: catalog.projectId,
        originGuideId: options.originGuide.id,
        originRepoAlias,
        originCwd: options.originCwd,
        repositories: catalog.repositories,
        clones,
        storageCwd,
        selectedRefs: options.selectedRefsByRepo,
      }),
    );
  }
  return results;
}

export function resolveMultiRepoFlowSequence(options: {
  originCwd: string;
  originCommit: string;
  originDiscoveryCommit?: string;
  originStorageCwd?: string;
  policyTreeRef?: string;
  /** Optional pre-resolved project catalog so callers avoid redundant or inconsistent dual lookups (R215). */
  resolvedCatalog?: { projectId?: string; repositories: Record<string, RepositoryIdentity> };
  originGuide: GuideDoc;
  config?: ConfigDoc | null;
  clones?: ClonesDoc | null;
  clonesPath?: string;
  selectedRefsByRepo?: Record<string, string>;
}): ResolvedFlowSequence {
  const diagnostics: Diagnostic[] = [];
  const loadedClones =
    options.clones !== undefined
      ? { clones: options.clones, diagnostic: undefined }
      : safeLoadClonesFile(options.clonesPath);
  if (loadedClones.diagnostic) {
    diagnostics.push(loadedClones.diagnostic);
  }
  const clones = loadedClones.clones;
  const catalogCwd = options.originStorageCwd ?? options.originCwd;
  const catalog =
    options.resolvedCatalog ??
    resolveEffectiveProjectCatalog(catalogCwd, options.config, clones, {
      treeRef: options.policyTreeRef,
    });
  const storageCwd =
    options.originStorageCwd ??
    findDedicatedReviewStorageCwd(clones, catalog.projectId, catalog.repositories, options.originCwd);
  const openedRepoAlias = options.config?.repository.alias ?? options.originGuide.repo;

  let effectiveOriginGuide = options.originGuide;
  let effectiveOriginCwd = options.originCwd;
  let effectiveOriginCommit = options.originCommit;
  let enteredViaParticipant: ResolvedFlowSequence['enteredViaParticipant'];
  const extraResolvedGuides = new Map<string, { guide: GuideDoc; cwd: string; discoveryCommit: string; codeRevision: string }>();

  const backlink = options.originGuide.coordination?.origin;
  let originBacklinkRes: ParticipantResolution | undefined;
  if (backlink && (backlink.repo !== options.originGuide.repo || backlink.guide !== options.originGuide.id)) {
    originBacklinkRes = resolveSingleParticipant({
      repo: backlink.repo,
      guideId: backlink.guide,
      expectedChangeId: options.originGuide.changeId,
      projectId: catalog.projectId,
      originGuideId: options.originGuide.id,
      originRepoAlias: openedRepoAlias,
      originCwd: options.originCwd,
      repositories: catalog.repositories,
      clones,
      storageCwd,
      selectedRefs: options.selectedRefsByRepo,
    });
    if (originBacklinkRes.diagnostics?.length) {
      diagnostics.push(...originBacklinkRes.diagnostics);
    }
    enteredViaParticipant = {
      repo: options.originGuide.repo,
      guide: options.originGuide.id,
      originState: originBacklinkRes.state,
    };
    if (
      originBacklinkRes.state === 'resolved' &&
      originBacklinkRes.selected?.codeRevision &&
      originBacklinkRes.selected.guide &&
      originBacklinkRes.cwd
    ) {
      extraResolvedGuides.set(`${options.originGuide.repo}\0${options.originGuide.id}`, {
        guide: options.originGuide,
        cwd: options.originCwd,
        discoveryCommit: options.originDiscoveryCommit ?? options.originCommit,
        codeRevision: options.originCommit,
      });
      effectiveOriginGuide = originBacklinkRes.selected.guide;
      effectiveOriginCwd = originBacklinkRes.cwd;
      effectiveOriginCommit = originBacklinkRes.selected.codeRevision;
    }
  }

  const participants: ParticipantResolution[] = [];
  if (originBacklinkRes) {
    participants.push(originBacklinkRes);
  }

  const wanted = new Map<string, { repo: string; guideId: string }>();
  // R217: Include qualified foreign `entry` target even when the guide defines no `flows`
  if (
    effectiveOriginGuide.entry &&
    typeof effectiveOriginGuide.entry === 'object' &&
    (effectiveOriginGuide.entry.repo !== effectiveOriginGuide.repo ||
      effectiveOriginGuide.entry.guide !== effectiveOriginGuide.id)
  ) {
    wanted.set(`${effectiveOriginGuide.entry.repo}\0${effectiveOriginGuide.entry.guide}`, {
      repo: effectiveOriginGuide.entry.repo,
      guideId: effectiveOriginGuide.entry.guide,
    });
  }
  for (const p of effectiveOriginGuide.coordination?.participants ?? []) {
    if (p.repo !== effectiveOriginGuide.repo || p.guide !== effectiveOriginGuide.id) {
      wanted.set(`${p.repo}\0${p.guide}`, { repo: p.repo, guideId: p.guide });
    }
  }
  for (const flow of effectiveOriginGuide.flows ?? []) {
    for (const member of flow.sequence ?? []) {
      if (typeof member === 'object' && (member.repo !== effectiveOriginGuide.repo || member.guide !== effectiveOriginGuide.id)) {
        wanted.set(`${member.repo}\0${member.guide}`, { repo: member.repo, guideId: member.guide });
      }
    }
    for (const stepRef of flow.steps ?? []) {
      if (typeof stepRef === 'object' && (stepRef.repo !== effectiveOriginGuide.repo || stepRef.guide !== effectiveOriginGuide.id)) {
        wanted.set(`${stepRef.repo}\0${stepRef.guide}`, { repo: stepRef.repo, guideId: stepRef.guide });
      }
    }
  }

  for (const { repo, guideId } of wanted.values()) {
    const preloaded = extraResolvedGuides.get(`${repo}\0${guideId}`);
    if (preloaded) {
      participants.push({
        repo,
        guideId,
        state: 'resolved',
        cwd: preloaded.cwd,
        mappedPath: preloaded.cwd,
        remoteUrl: catalog.repositories[repo]?.remote,
        selected: {
          commit: preloaded.discoveryCommit,
          discoveryCommit: preloaded.discoveryCommit,
          codeRevision: preloaded.codeRevision,
          refs: [],
          path: '',
          guide: preloaded.guide,
          fromDefaultBranch: false,
        },
      });
      continue;
    }
    if (participants.some(p => p.repo === repo && p.guideId === guideId)) continue;
    const resolvedPart = resolveSingleParticipant({
      repo,
      guideId,
      expectedChangeId: effectiveOriginGuide.changeId,
      projectId: catalog.projectId,
      originGuideId: effectiveOriginGuide.id,
      originRepoAlias: effectiveOriginGuide.repo,
      originCwd: effectiveOriginCwd,
      repositories: catalog.repositories,
      clones,
      storageCwd,
      selectedRefs: options.selectedRefsByRepo,
    });
    if (resolvedPart.diagnostics?.length) {
      diagnostics.push(...resolvedPart.diagnostics);
    }
    participants.push(resolvedPart);
  }

  const participantMap = new Map(participants.map(p => [`${p.repo}\0${p.guideId}`, p]));
  const unresolvedTargets: ResolvedFlowSequence['unresolvedTargets'] = [];

  const lookupGuideContext = (
    repo: string,
    guideId: string,
    fallbackGuide: GuideDoc,
    fallbackCwd: string,
    fallbackCommit: string,
  ): { guide: GuideDoc; cwd: string; discoveryCommit: string; codeRevision: string } | { reason: string } => {
    if (repo === fallbackGuide.repo && guideId === fallbackGuide.id) {
      return {
        guide: fallbackGuide,
        cwd: fallbackCwd,
        discoveryCommit: fallbackCommit,
        codeRevision: fallbackCommit,
      };
    }
    if (repo === effectiveOriginGuide.repo && guideId === effectiveOriginGuide.id) {
      return {
        guide: effectiveOriginGuide,
        cwd: effectiveOriginCwd,
        discoveryCommit: effectiveOriginCommit,
        codeRevision: effectiveOriginCommit,
      };
    }
    const part = participantMap.get(`${repo}\0${guideId}`);
    if (part?.state === 'resolved' && part.selected?.codeRevision && part.selected.guide && part.cwd) {
      return {
        guide: part.selected.guide,
        cwd: part.cwd,
        discoveryCommit: part.selected.discoveryCommit,
        codeRevision: part.selected.codeRevision,
      };
    }
    return {
      reason:
        part?.reason ??
        (part?.state === 'missing-clone'
          ? `Repository "${repo}" is not mapped locally.`
          : part?.state === 'invalid-mapping'
            ? `Mapped path for "${repo}" is invalid.`
            : part?.state === 'ambiguous'
              ? `Multiple local commits contain "${guideId}" in "${repo}"; pick one.`
              : `Guide "${guideId}" not found in "${repo}".`),
    };
  };

  // Bounded expansion enforcing NAVIGATION_BUDGET across composed flows (R216)
  let totalExpandedOccurrences = 0;
  let budgetExceeded = false;

  const expandFlowInto = (
    guide: GuideDoc,
    cwd: string,
    discoveryCommit: string,
    codeRevision: string,
    flowId: string,
    activeStack: Set<string>,
    outSteps: CrossRepoStepNode[],
    displayFlowId: string,
    displayFlowTitle: string,
  ): void => {
    if (budgetExceeded) return;
    if (++totalExpandedOccurrences > NAVIGATION_BUDGET) {
      budgetExceeded = true;
      unresolvedTargets.push({
        repo: guide.repo,
        guide: guide.id,
        flow: flowId,
        reason: `Flow expansion exceeded navigation budget (${NAVIGATION_BUDGET} occurrences).`,
      });
      return;
    }

    const visitKey = `${guide.repo}\0${guide.id}\0${flowId}`;
    if (activeStack.has(visitKey)) {
      unresolvedTargets.push({
        repo: guide.repo,
        guide: guide.id,
        flow: flowId,
        reason: `Cycle detected while expanding flow "${guide.repo}/${guide.id}#${flowId}".`,
      });
      return;
    }

    const flow = guide.flows?.find(f => f.id === flowId);
    if (!flow) {
      unresolvedTargets.push({
        repo: guide.repo,
        guide: guide.id,
        flow: flowId,
        reason: `Flow "${flowId}" not found in "${guide.repo}/${guide.id}".`,
      });
      return;
    }

    const nextStack = new Set(activeStack);
    nextStack.add(visitKey);

    if (flow.sequence) {
      for (const member of flow.sequence) {
        if (budgetExceeded) return;
        if (typeof member === 'string') {
          expandFlowInto(guide, cwd, discoveryCommit, codeRevision, member, nextStack, outSteps, displayFlowId, displayFlowTitle);
          continue;
        }
        const resolved = lookupGuideContext(member.repo, member.guide, guide, cwd, codeRevision);
        if ('reason' in resolved) {
          unresolvedTargets.push({
            repo: member.repo,
            guide: member.guide,
            flow: member.flow,
            reason: resolved.reason,
          });
          continue;
        }
        expandFlowInto(
          resolved.guide,
          resolved.cwd,
          resolved.discoveryCommit,
          resolved.codeRevision,
          member.flow,
          nextStack,
          outSteps,
          displayFlowId,
          displayFlowTitle,
        );
      }
      return;
    }

    for (const target of flow.steps ?? []) {
      if (++totalExpandedOccurrences > NAVIGATION_BUDGET) {
        budgetExceeded = true;
        unresolvedTargets.push({
          repo: guide.repo,
          guide: guide.id,
          flow: flow.id,
          reason: `Flow expansion exceeded navigation budget (${NAVIGATION_BUDGET} occurrences).`,
        });
        return;
      }

      const targetRepo = typeof target === 'string' ? guide.repo : target.repo;
      const targetGuideId = typeof target === 'string' ? guide.id : target.guide;
      const targetStepId = typeof target === 'string' ? target : target.step;

      const resolved = lookupGuideContext(targetRepo, targetGuideId, guide, cwd, codeRevision);
      if ('reason' in resolved) {
        unresolvedTargets.push({
          repo: targetRepo,
          guide: targetGuideId,
          flow: flow.id,
          step: targetStepId,
          reason: resolved.reason,
        });
        continue;
      }

      const step = resolved.guide.steps.find(s => s.id === targetStepId);
      if (!step) {
        unresolvedTargets.push({
          repo: targetRepo,
          guide: targetGuideId,
          flow: flow.id,
          step: targetStepId,
          reason: `Step "${targetStepId}" not found in "${targetRepo}/${targetGuideId}".`,
        });
        continue;
      }

      const prevRepo = outSteps.at(-1)?.repo;
      outSteps.push({
        repo: resolved.guide.repo,
        guide: resolved.guide.id,
        cwd: resolved.cwd,
        discoveryCommit: resolved.discoveryCommit,
        commit: resolved.codeRevision,
        flowId: displayFlowId,
        flowTitle: displayFlowTitle,
        occurrenceIndex: outSteps.length,
        stepId: step.id,
        title: step.title,
        hasBranch: Boolean(step.branch),
        isTerminal: Boolean(step.outcome),
        isExternal: resolved.guide.repo !== options.originGuide.repo || resolved.guide.id !== options.originGuide.id,
        ...(prevRepo && prevRepo !== resolved.guide.repo ? { transitionFromRepo: prevRepo } : {}),
      });
    }
  };

  const flows: CrossRepoFlowGroup[] = [];
  if (effectiveOriginGuide.flows?.length) {
    const localSequenceMembers = new Set<string>();
    for (const f of effectiveOriginGuide.flows) {
      for (const m of f.sequence ?? []) {
        if (typeof m === 'string') localSequenceMembers.add(m);
        else if (m.repo === effectiveOriginGuide.repo && m.guide === effectiveOriginGuide.id) {
          localSequenceMembers.add(m.flow);
        }
      }
    }

    for (const f of effectiveOriginGuide.flows) {
      if (!f.sequence && localSequenceMembers.has(f.id)) continue;
      const outSteps: CrossRepoStepNode[] = [];
      expandFlowInto(
        effectiveOriginGuide,
        effectiveOriginCwd,
        effectiveOriginCommit,
        effectiveOriginCommit,
        f.id,
        new Set(),
        outSteps,
        f.id,
        f.title,
      );
      flows.push({
        id: f.id,
        title: f.title,
        isComposed: Boolean(f.sequence),
        steps: outSteps,
      });
    }
    if (flows.length === 0) {
      for (const f of effectiveOriginGuide.flows) {
        const outSteps: CrossRepoStepNode[] = [];
        expandFlowInto(
          effectiveOriginGuide,
          effectiveOriginCwd,
          effectiveOriginCommit,
          effectiveOriginCommit,
          f.id,
          new Set(),
          outSteps,
          f.id,
          f.title,
        );
        flows.push({ id: f.id, title: f.title, isComposed: Boolean(f.sequence), steps: outSteps });
      }
    }
  } else {
    const defaultSteps: CrossRepoStepNode[] = [];
    // R217: When a guide has NO named flows and a foreign step `entry: { repo, guide, step }`,
    // resolve that foreign step and prepend it (or record in `unresolvedTargets`).
    const rawEntry = effectiveOriginGuide.entry;
    if (
      rawEntry &&
      typeof rawEntry === 'object' &&
      'step' in rawEntry &&
      (rawEntry.repo !== effectiveOriginGuide.repo || rawEntry.guide !== effectiveOriginGuide.id)
    ) {
      const resolved = lookupGuideContext(
        rawEntry.repo,
        rawEntry.guide,
        effectiveOriginGuide,
        effectiveOriginCwd,
        effectiveOriginCommit,
      );
      if ('reason' in resolved) {
        unresolvedTargets.push({
          repo: rawEntry.repo,
          guide: rawEntry.guide,
          step: rawEntry.step,
          reason: resolved.reason,
        });
      } else {
        const step = resolved.guide.steps.find(s => s.id === rawEntry.step);
        if (!step) {
          unresolvedTargets.push({
            repo: rawEntry.repo,
            guide: rawEntry.guide,
            step: rawEntry.step,
            reason: `Entry step "${rawEntry.step}" not found in "${rawEntry.repo}/${rawEntry.guide}".`,
          });
        } else {
          defaultSteps.push({
            repo: resolved.guide.repo,
            guide: resolved.guide.id,
            cwd: resolved.cwd,
            discoveryCommit: resolved.discoveryCommit,
            commit: resolved.codeRevision,
            flowId: 'default',
            flowTitle: effectiveOriginGuide.title,
            occurrenceIndex: 0,
            stepId: step.id,
            title: step.title,
            hasBranch: Boolean(step.branch),
            isTerminal: Boolean(step.outcome),
            isExternal: resolved.guide.repo !== options.originGuide.repo || resolved.guide.id !== options.originGuide.id,
          });
        }
      }
    }

    for (const step of effectiveOriginGuide.steps) {
      const prevRepo = defaultSteps.at(-1)?.repo;
      defaultSteps.push({
        repo: effectiveOriginGuide.repo,
        guide: effectiveOriginGuide.id,
        cwd: effectiveOriginCwd,
        discoveryCommit: effectiveOriginCommit,
        commit: effectiveOriginCommit,
        flowId: 'default',
        flowTitle: effectiveOriginGuide.title,
        occurrenceIndex: defaultSteps.length,
        stepId: step.id,
        title: step.title,
        hasBranch: Boolean(step.branch),
        isTerminal: Boolean(step.outcome),
        isExternal: effectiveOriginGuide.repo !== options.originGuide.repo || effectiveOriginGuide.id !== options.originGuide.id,
        ...(prevRepo && prevRepo !== effectiveOriginGuide.repo ? { transitionFromRepo: prevRepo } : {}),
      });
    }

    flows.push({
      id: 'default',
      title: effectiveOriginGuide.title,
      isComposed: false,
      steps: defaultSteps,
    });
  }

  let entryFlowId = flows[0]?.id ?? 'default';
  let entryStep: ResolvedFlowSequence['entryStep'] = flows[0]?.steps[0]
    ? {
        repo: flows[0].steps[0].repo,
        guide: flows[0].steps[0].guide,
        flowId: flows[0].id,
        stepId: flows[0].steps[0].stepId,
      }
    : undefined;

  const entry = effectiveOriginGuide.entry;
  if (entry) {
    if (typeof entry === 'object' && 'flow' in entry) {
      const seqOwner = (effectiveOriginGuide.flows ?? []).find(f => {
        const first = f.sequence?.[0];
        if (!first) return false;
        if (typeof first === 'string') {
          return entry.repo === effectiveOriginGuide.repo && entry.guide === effectiveOriginGuide.id && first === entry.flow;
        }
        return first.repo === entry.repo && first.guide === entry.guide && first.flow === entry.flow;
      });
      const match =
        (seqOwner ? flows.find(fl => fl.id === seqOwner.id) : undefined) ??
        flows.find(fl => fl.id === entry.flow);
      if (match) {
        entryFlowId = match.id;
        if (match.steps[0]) {
          entryStep = {
            repo: match.steps[0].repo,
            guide: match.steps[0].guide,
            flowId: match.id,
            stepId: match.steps[0].stepId,
          };
        }
      } else {
        const resolved = lookupGuideContext(
          entry.repo,
          entry.guide,
          effectiveOriginGuide,
          effectiveOriginCwd,
          effectiveOriginCommit,
        );
        if (!('reason' in resolved)) {
          const targetFlowDef = resolved.guide.flows?.find(f => f.id === entry.flow);
          if (targetFlowDef) {
            const outSteps: CrossRepoStepNode[] = [];
            expandFlowInto(
              resolved.guide,
              resolved.cwd,
              resolved.discoveryCommit,
              resolved.codeRevision,
              targetFlowDef.id,
              new Set(),
              outSteps,
              targetFlowDef.id,
              targetFlowDef.title,
            );
            if (outSteps.length > 0) {
              flows.unshift({
                id: targetFlowDef.id,
                title: targetFlowDef.title,
                isComposed: Boolean(targetFlowDef.sequence),
                steps: outSteps,
              });
              entryFlowId = targetFlowDef.id;
              entryStep = {
                repo: outSteps[0].repo,
                guide: outSteps[0].guide,
                flowId: targetFlowDef.id,
                stepId: outSteps[0].stepId,
              };
            }
          }
        }
      }
    } else {
      // R218: A string `entry` is ALWAYS a stepTarget per schema (never interpret as a flow ID!).
      const targetRepo = typeof entry === 'string' ? effectiveOriginGuide.repo : entry.repo;
      const targetGuide = typeof entry === 'string' ? effectiveOriginGuide.id : entry.guide;
      const targetId = typeof entry === 'string' ? entry : entry.step;
      const containing =
        flows.find(fl => fl.steps[0]?.repo === targetRepo && fl.steps[0]?.guide === targetGuide && fl.steps[0]?.stepId === targetId) ??
        flows.find(fl => fl.steps.some(s => s.repo === targetRepo && s.guide === targetGuide && s.stepId === targetId));
      if (containing) {
        entryFlowId = containing.id;
        entryStep = { repo: targetRepo, guide: targetGuide, flowId: containing.id, stepId: targetId };
      }
    }
  }

  const entryIdx = flows.findIndex(f => f.id === entryFlowId);
  if (entryIdx > 0) {
    const [picked] = flows.splice(entryIdx, 1);
    flows.unshift(picked);
  }

  const allSteps = flows.flatMap(f => f.steps);

  return {
    originRepo: effectiveOriginGuide.repo,
    originGuide: effectiveOriginGuide.id,
    originGuideDoc: effectiveOriginGuide,
    originCwd: effectiveOriginCwd,
    originCommit: effectiveOriginCommit,
    ...(enteredViaParticipant ? { enteredViaParticipant } : {}),
    participants,
    flows,
    entryFlowId,
    entryStep,
    steps: allSteps,
    unresolvedTargets,
    diagnostics,
  };
}
