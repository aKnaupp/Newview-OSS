import { existsSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import {
  loadV1,
  type ConfigDoc,
  type Diagnostic,
  type GuideDoc,
  type LocalPlan,
  type SetupAction,
  type SetupDoc,
  type SetupReadiness,
} from '@newview/core';
import {
  buildDisableRepoDriversEnv,
  buildSafeGitEnv,
  gitTryText,
  isBareGitRepo,
  isSafeGitRefInput,
  readBlobBytes,
  readConfinedWorkingFile,
  readTreeEntry,
  resolveCommit,
} from './exec.js';

export interface ResolvedCatalogCommand {
  id: string;
  run: string;
  cwd?: string;
}

export interface ResolvedSetupStep {
  key: string; // `${groupId}:${actionId}`
  groupId: string;
  actionId: string;
  repo: string;
  cwd?: string;
  environment?: string;
  requires: Array<{ file: string; variables?: string[] }>;
  kind: 'command' | 'service';
  catalogId: string;
  resolvedCommand: string | null;
  commandCwd?: string;
  needs: string[]; // keys `${groupId}:${actionId}` or `service:<repo>:<name>`
  missingPrerequisites: string[];
  ready?: SetupReadiness;
  /** Resolved readiness probe command from the owning repository's config catalog (4-16). */
  readyCommand?: ResolvedCatalogCommand | null;
  /** Resolved optional manual diagnostic command from the owning repository's config catalog (4-16). */
  manualDiagnosticCommand?: ResolvedCatalogCommand | null;
  changedInPr: Array<{ repo: string; guide: string; step: string; ref: string }>;
  /** True when the setup recipe, owning config, package.json, or a referenced script changed in this PR (4-10). */
  definitionChangedInPr: boolean;
  /** Changed files that triggered `definitionChangedInPr` or working-copy divergence (4-10). */
  definitionChangedPaths: string[];
  isExternalCheckout: boolean;
  /** True when local checkout HEAD differs from reviewed revision OR has uncommitted edits to setup/scripts (4-10). */
  workingTreeDiffersFromReviewed: boolean;
  workingTreeDiffReason?: string;
  /** Revision from which the owning repository config was loaded (4-09). */
  resolvedConfigRevision?: string;
  /** True when owning config fell back to unreviewed local HEAD because no PR revision existed (R202, D13). */
  configUnreviewedHead?: boolean;
  /** True when the setup recipe itself fell back to unreviewed local HEAD (D13). */
  templateUnreviewedHead?: boolean;
  /** True when `resolvedCommand` spans multiple lines (`04-decisiones.md:269`). */
  isMultilineCommand?: boolean;
  /** Revision from which the setup template was loaded (4-09). */
  resolvedTemplateRevision?: string;
  /** Service dependencies (`service:<repo>:<svc>`) missing from recipe that may be confirmed externally (R205). */
  externalServiceDependencies?: string[];
}

export interface DirtyPathsProbeResult {
  ok: boolean;
  paths: Set<string>;
  reason?: string;
}

export interface LocalPlanResolutionCache {
  headByCwd: Map<string, string | null>;
  pkgScriptsByKey: Map<string, Record<string, string>>;
  dirtyByCwd: Map<string, DirtyPathsProbeResult>;
  configByKey: Map<string, { doc: ConfigDoc | null; error?: string; resolvedRevision?: string; unreviewedHead?: boolean }>;
  treeExistsByKey: Map<string, boolean>;
  treeNameSetByKey: Map<string, Set<string> | null>;
}

export function createLocalPlanResolutionCache(): LocalPlanResolutionCache {
  return {
    headByCwd: new Map(),
    pkgScriptsByKey: new Map(),
    dirtyByCwd: new Map(),
    configByKey: new Map(),
    treeExistsByKey: new Map(),
    treeNameSetByKey: new Map(),
  };
}

export interface LinkedParticipantPlan {
  repo: string;
  guide: string;
  plan: string;
}

export interface ResolvedLocalPlan {
  planId: string;
  scenario: string;
  prerequisites: string[];
  expected?: string;
  recipeId?: string;
  recipeTitle?: string;
  steps: ResolvedSetupStep[];
  /** All recipe steps (including unselected prerequisites) so the UI can offer explicit prerequisite inclusion (4-11). */
  allRecipeSteps: Record<string, ResolvedSetupStep>;
  inlineActions: NonNullable<LocalPlan['actions']>;
  inlineInstructions: string[];
  linkedPlans: LinkedParticipantPlan[];
  diagnostics: Diagnostic[];
  hasGraphError: boolean;
}

/**
 * Reads `.newview/config.yaml` strictly from `revision` when supplied (4-09).
 * NEVER silently substitutes working-copy disk bytes when a reviewed Git revision lacks the file!
 */
function readConfigStrict(
  cwd: string,
  revision?: string,
  allowDiskWhenUnpinned = true,
): { doc: ConfigDoc | null; error?: string; resolvedRevision?: string; cause?: unknown } {
  try {
    if (revision) {
      if (!isSafeGitRefInput(revision)) {
        return { doc: null, error: `Invalid revision "${revision}".` };
      }
      const entry = readTreeEntry(cwd, revision, '.newview/config.yaml');
      if (!entry) {
        return {
          doc: null,
          error: `.newview/config.yaml is absent at reviewed revision ${revision.slice(0, 7)}.`,
        };
      }
      const bytes = readBlobBytes(cwd, entry.oid);
      if (!bytes) {
        return {
          doc: null,
          error: `Blob for .newview/config.yaml at ${revision.slice(0, 7)} is unreadable locally.`,
        };
      }
      return { doc: loadV1<ConfigDoc>('config', bytes), resolvedRevision: revision };
    }
    if (allowDiskWhenUnpinned) {
      const confined = readConfinedWorkingFile(cwd, '.newview/config.yaml');
      if (confined.ok) {
        return { doc: loadV1<ConfigDoc>('config', confined.bytes) };
      }
      if (confined.blocked) {
        return { doc: null, error: confined.reason };
      }
    }
    return { doc: null, error: '.newview/config.yaml not found.' };
  } catch (err) {
    return { doc: null, error: (err as Error).message, cause: err };
  }
}

/**
 * Reads a setup recipe strictly from its pinned Git revision (or reviewed revision) when specified (4-09).
 * NEVER silently falls back to working-copy disk bytes if the requested revision is absent!
 */
function readSetupStrict(
  cwd: string,
  path: string,
  revision?: string,
  allowDiskWhenUnpinned = true,
): { doc: SetupDoc | null; error?: string; resolvedRevision?: string; cause?: unknown } {
  try {
    if (revision) {
      if (!isSafeGitRefInput(revision)) {
        return { doc: null, error: `Invalid setup revision "${revision}".` };
      }
      const commit = resolveCommit(cwd, revision);
      if (!commit) {
        return {
          doc: null,
          error: `Pinned setup revision "${revision}" is unavailable locally.`,
        };
      }
      const entry = readTreeEntry(cwd, commit, path);
      if (!entry) {
        return {
          doc: null,
          error: `Setup recipe "${path}" is absent at revision ${commit.slice(0, 7)}.`,
        };
      }
      const bytes = readBlobBytes(cwd, entry.oid);
      if (!bytes) {
        return {
          doc: null,
          error: `Blob for setup recipe "${path}" at ${commit.slice(0, 7)} is unreadable locally.`,
        };
      }
      return { doc: loadV1<SetupDoc>('setup', bytes), resolvedRevision: commit };
    }
    if (allowDiskWhenUnpinned) {
      const confined = readConfinedWorkingFile(cwd, path);
      if (confined.ok) {
        return { doc: loadV1<SetupDoc>('setup', confined.bytes) };
      }
      if (confined.blocked) {
        return { doc: null, error: confined.reason };
      }
    }
    return { doc: null, error: `Setup recipe "${path}" not found.` };
  } catch (err) {
    return { doc: null, error: (err as Error).message, cause: err };
  }
}

function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function isDirWithinRoots(candidateDir: string | undefined, roots: string[]): boolean {
  if (!candidateDir) return false;
  const canonCand = safeRealpath(candidateDir);
  for (const r of roots) {
    const canonRoot = safeRealpath(r);
    const rel = relative(canonRoot, canonCand);
    if (
      rel === '' ||
      (rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !isAbsolute(rel))
    ) {
      return true;
    }
  }
  return false;
}

function readPackageScripts(
  repoCwd: string | undefined,
  pkgRelPath: string,
  reviewedCommit: string | undefined,
  allowDisk: boolean,
  cache?: LocalPlanResolutionCache,
): Record<string, string> {
  if (!repoCwd || !existsSync(repoCwd)) return {};
  const cacheKey = `${repoCwd}\0${pkgRelPath}\0${reviewedCommit ?? ''}\0${allowDisk ? '1' : '0'}`;
  const cached = cache?.pkgScriptsByKey.get(cacheKey);
  if (cached) return cached;

  const merged: Record<string, string> = {};
  const parseInto = (buf: Buffer | null) => {
    if (!buf) return;
    try {
      const parsed = JSON.parse(buf.toString('utf8')) as { scripts?: Record<string, unknown> };
      if (parsed?.scripts && typeof parsed.scripts === 'object') {
        for (const [k, v] of Object.entries(parsed.scripts)) {
          if (typeof v === 'string') merged[k] = v;
        }
      }
    } catch {
      // Ignore malformed manifest
    }
  };
  if (reviewedCommit) {
    const ent = readTreeEntry(repoCwd, reviewedCommit, pkgRelPath);
    if (ent) parseInto(readBlobBytes(repoCwd, ent.oid));
  }
  if (allowDisk || !reviewedCommit) {
    const confined = readConfinedWorkingFile(repoCwd, pkgRelPath);
    if (confined.ok) {
      parseInto(confined.bytes);
    }
  }
  cache?.pkgScriptsByKey.set(cacheKey, merged);
  return merged;
}

function getCommitTreePathSet(
  repoCwd: string,
  reviewedCommit: string,
  cache?: LocalPlanResolutionCache,
): Set<string> | null {
  if (!isSafeGitRefInput(reviewedCommit)) return null;
  const key = `${repoCwd}\0${reviewedCommit}`;
  if (cache?.treeNameSetByKey.has(key)) {
    return cache.treeNameSetByKey.get(key) ?? null;
  }
  const res = gitTryText(repoCwd, [
    '--literal-pathspecs',
    'ls-tree',
    '-r',
    '--name-only',
    '-z',
    '--full-tree',
    '--end-of-options',
    reviewedCommit,
  ]);
  if (!res.ok) {
    cache?.treeNameSetByKey.set(key, null);
    return null;
  }
  const set = new Set<string>();
  for (const p of res.stdout.split('\0')) {
    if (p) set.add(p);
  }
  cache?.treeNameSetByKey.set(key, set);
  return set;
}

function pathExistsInScope(
  repoCwd: string | undefined,
  relPath: string,
  reviewedCommit: string | undefined,
  allowDisk: boolean,
  cache?: LocalPlanResolutionCache,
): boolean {
  if (!repoCwd || !relPath || relPath.startsWith('..') || relPath.startsWith('/')) return false;
  const key = `${repoCwd}\0${reviewedCommit ?? ''}\0${allowDisk ? '1' : '0'}\0${relPath}`;
  const cached = cache?.treeExistsByKey.get(key);
  if (cached !== undefined) return cached;
  let found = false;
  if (reviewedCommit) {
    // N241 / N088: Check cached commit tree path set (one `ls-tree -r --name-only` per commit) instead of spawning per token!
    const treeSet = getCommitTreePathSet(repoCwd, reviewedCommit, cache);
    found = treeSet ? treeSet.has(relPath) : Boolean(readTreeEntry(repoCwd, reviewedCommit, relPath));
  }
  if (!found && (allowDisk || !reviewedCommit)) {
    found = readConfinedWorkingFile(repoCwd, relPath).ok;
  }
  cache?.treeExistsByKey.set(key, found);
  return found;
}

function normalizeRelSubpath(raw: string): string | null {
  const cleaned = raw.replace(/^['"]|['"]$/g, '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!cleaned || cleaned.startsWith('/') || cleaned.startsWith('..') || cleaned.includes('/../')) return null;
  return cleaned;
}

/**
 * Extracts repository-relative script or package manifest paths referenced by a command string,
 * expanding `npm/pnpm/yarn/bun` script invocations (including workspace/filter/dir flags),
 * `make` (`Makefile`), `docker compose` (`compose*.yml`), and extensionless local scripts (4-10, R195).
 */
export function extractReferencedPaths(
  command: string | null | undefined,
  commandCwd?: string,
  repoCwd?: string,
  reviewedCommit?: string,
  allowDisk = true,
  depth = 0,
  cache?: LocalPlanResolutionCache,
): string[] {
  const paths = new Set<string>(['.newview/config.yaml']);
  if (!command || depth > 3) return [...paths];

  const prefix = commandCwd ? `${commandCwd.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')}/` : '';

  // R195: Package-manager invocations including --filter, -C, --prefix, --cwd, -w / --workspace!
  if (/\b(?:npm|pnpm|yarn|bun)\b/.test(command)) {
    const pkgDirs = new Set<string>([prefix.replace(/\/$/, '')]);
    const dirFlagRe = /(?:^|\s)(?:--prefix|--cwd|-C|--dir)(?:=|\s+)([^\s'"]+|'[^']+'|"[^"]+")/g;
    let dm: RegExpExecArray | null;
    while ((dm = dirFlagRe.exec(command)) !== null) {
      const sub = normalizeRelSubpath(dm[1]);
      if (sub) {
        pkgDirs.add(sub);
        if (prefix && !sub.startsWith(prefix)) pkgDirs.add(`${prefix}${sub}`);
      }
    }
    const wsFlagRe = /(?:^|\s)(?:--filter|-w|--workspace)(?:=|\s+)([^\s'"]+|'[^']+'|"[^"]+")/g;
    let wm: RegExpExecArray | null;
    while ((wm = wsFlagRe.exec(command)) !== null) {
      const rawWs = wm[1].replace(/^['"]|['"]$/g, '').replace(/^\.\.\./, '').replace(/\.\.\.$/, '');
      const sub = normalizeRelSubpath(rawWs);
      if (sub) {
        for (const candDir of [sub, `packages/${sub}`, `apps/${sub}`, `${prefix}${sub}`]) {
          const cleanDir = candDir.replace(/\/+$/, '');
          if (pathExistsInScope(repoCwd, `${cleanDir}/package.json`, reviewedCommit, allowDisk, cache)) {
            pkgDirs.add(cleanDir);
          }
        }
      }
    }

    for (const dir of pkgDirs) {
      paths.add(dir ? `${dir}/package.json` : 'package.json');
    }

    // Parse script name AFTER skipping intermediate flags (`--filter x`, `-w y`, `--prefix z`, `--silent`, etc.)
    const ignoredVerbs = new Set([
      'install', 'ci', 'i', 'add', 'remove', 'exec', 'dlx', 'create', 'init', 'pack', 'publish', 'run',
    ]);
    const pmCallRe = /\b(?:npm|pnpm|yarn|bun)\b([^;&|\n]*)/g;
    let pm: RegExpExecArray | null;
    while ((pm = pmCallRe.exec(command)) !== null) {
      const tokens = pm[1].trim().split(/\s+/).filter(Boolean);
      let scriptName: string | undefined;
      for (let idx = 0; idx < tokens.length; idx++) {
        const t = tokens[idx];
        if (t === '--') break;
        if (t === 'run') {
          if (tokens[idx + 1] && !tokens[idx + 1].startsWith('-')) {
            scriptName = tokens[idx + 1];
          }
          break;
        }
        if (
          t === '--filter' ||
          t === '--prefix' ||
          t === '--cwd' ||
          t === '-C' ||
          t === '--dir' ||
          t === '-w' ||
          t === '--workspace'
        ) {
          idx++;
          continue;
        }
        if (t.startsWith('-')) continue;
        if (ignoredVerbs.has(t)) break;
        scriptName = t;
        break;
      }
      if (!scriptName || scriptName.startsWith('-')) continue;
      for (const dir of pkgDirs) {
        const pkgRel = dir ? `${dir}/package.json` : 'package.json';
        const pkgScripts = readPackageScripts(repoCwd, pkgRel, reviewedCommit, allowDisk, cache);
        for (const candidate of [`pre${scriptName}`, scriptName, `post${scriptName}`]) {
          const body = pkgScripts[candidate];
          if (body) {
            for (const subPath of extractReferencedPaths(body, dir || commandCwd, repoCwd, reviewedCommit, allowDisk, depth + 1, cache)) {
              paths.add(subPath);
            }
          }
        }
      }
    }
  }

  // R195: Watch Makefile when `make` is invoked
  if (/(?:^|[;&|\s])make\b/.test(command)) {
    for (const mk of ['Makefile', 'GNUmakefile', 'makefile']) {
      const rel = `${prefix}${mk}`;
      if (pathExistsInScope(repoCwd, rel, reviewedCommit, allowDisk, cache)) paths.add(rel);
      if (prefix && pathExistsInScope(repoCwd, mk, reviewedCommit, allowDisk, cache)) paths.add(mk);
    }
    const mkFlagRe = /\bmake\b[^;&|\n]*?(?:-f|--file)(?:=|\s+)([^\s'"]+)/g;
    let mm: RegExpExecArray | null;
    while ((mm = mkFlagRe.exec(command)) !== null) {
      const sub = normalizeRelSubpath(mm[1]);
      if (sub) paths.add(prefix && !sub.startsWith(prefix) ? `${prefix}${sub}` : sub);
    }
  }

  // R195: Watch Docker Compose files and Dockerfiles when docker/podman compose or build is invoked
  if (/\b(?:docker\s+compose|docker-compose|podman\s+compose|podman-compose)\b/.test(command)) {
    for (const cf of ['compose.yaml', 'compose.yml', 'docker-compose.yml', 'docker-compose.yaml']) {
      const rel = `${prefix}${cf}`;
      if (pathExistsInScope(repoCwd, rel, reviewedCommit, allowDisk, cache)) paths.add(rel);
      if (prefix && pathExistsInScope(repoCwd, cf, reviewedCommit, allowDisk, cache)) paths.add(cf);
    }
    const cfFlagRe = /(?:-f|--file)(?:=|\s+)([^\s'"]+)/g;
    let cm: RegExpExecArray | null;
    while ((cm = cfFlagRe.exec(command)) !== null) {
      const sub = normalizeRelSubpath(cm[1]);
      if (sub) {
        paths.add(prefix && !sub.startsWith(prefix) ? `${prefix}${sub}` : sub);
        paths.add(sub);
      }
    }
  }
  if (/\b(?:docker|podman)\s+build\b/.test(command)) {
    const dfRel = `${prefix}Dockerfile`;
    if (pathExistsInScope(repoCwd, dfRel, reviewedCommit, allowDisk, cache)) paths.add(dfRel);
    else if (pathExistsInScope(repoCwd, 'Dockerfile', reviewedCommit, allowDisk, cache)) paths.add('Dockerfile');
  }

  const filePattern = /(?:^|[\s"'=])((?:\.\/)?[A-Za-z0-9_./-]+\.(?:mjs|cjs|js|ts|sh|bash|ps1|py|rb|go|yaml|yml|json))\b/g;
  let match: RegExpExecArray | null;
  while ((match = filePattern.exec(command)) !== null) {
    const raw = match[1].replace(/^\.\//, '');
    if (raw && !raw.startsWith('..') && !raw.startsWith('/')) {
      paths.add(prefix && !raw.startsWith(prefix) ? `${prefix}${raw}` : raw);
      paths.add(raw);
    }
  }

  // R195 & N241: Watch extensionless path tokens (e.g. `./scripts/start`, `bin/run`) that exist in the reviewed tree or disk,
  // skipping tokens already added by `filePattern` or having known script/config extensions.
  const extlessRe = /(?:^|[\s"'=])((?:\.\/)?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)(?=[\s"'=;&|]|$)/g;
  let em: RegExpExecArray | null;
  while ((em = extlessRe.exec(command)) !== null) {
    const raw = normalizeRelSubpath(em[1]);
    if (!raw || raw.includes('://')) continue;
    if (/\.(?:mjs|cjs|js|ts|sh|bash|ps1|py|rb|go|yaml|yml|json)$/i.test(raw)) continue;
    const withPref = prefix && !raw.startsWith(prefix) ? `${prefix}${raw}` : raw;
    if (!paths.has(withPref) && pathExistsInScope(repoCwd, withPref, reviewedCommit, allowDisk, cache)) paths.add(withPref);
    if (raw !== withPref && !paths.has(raw) && pathExistsInScope(repoCwd, raw, reviewedCommit, allowDisk, cache)) paths.add(raw);
  }

  return [...paths];
}

export function getUncommittedDirtyPaths(cwd: string): DirtyPathsProbeResult {
  // Neutralize ALL repo-defined clean/process filters and config-based hooks across .git/config,
  // config.worktree, [include], and [includeIf] via GIT_CONFIG_COUNT, plus --ignore-submodules=all
  // so status inspection NEVER executes repo-controlled filters or hooks (R165, N234, R201).
  const driverEnv = buildDisableRepoDriversEnv(cwd, buildSafeGitEnv(), { keepExternalFilters: false });
  if (!driverEnv.ok) {
    return {
      ok: false,
      paths: new Set<string>(),
      reason: `Unable to inspect repository filter configuration safely (${driverEnv.error ?? 'git config failed'}).`,
    };
  }
  const res = gitTryText(
    cwd,
    ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=all'],
    undefined,
    { envOverride: driverEnv.env },
  );
  if (!res.ok) {
    return {
      ok: false,
      paths: new Set<string>(),
      reason: res.stderr.trim() || res.error?.message || `git status exited with code ${res.status}`,
    };
  }
  const out = new Set<string>();
  if (!res.stdout) return { ok: true, paths: out };
  const entries = res.stdout.split('\0').filter(Boolean);
  for (let i = 0; i < entries.length; i++) {
    const raw = entries[i];
    if (raw.length >= 4) {
      out.add(raw.slice(3).replace(/\\/g, '/'));
      if (raw[0] === 'R' || raw[1] === 'R' || raw[0] === 'C' || raw[1] === 'C') i++;
    }
  }
  return { ok: true, paths: out };
}

/**
 * Resolves a `tryLocally` plan's setup recipe, revision pins, selection subset, DAG dependencies
 * (merging `needs` and `services[].dependsOn`), inline runnable actions, linked participant plans,
 * PR/working-copy change warnings, and topological execution order (4-09, 4-10, 4-11, 4-16, 4-18).
 */
export function resolveLocalPlan(options: {
  originRepo: string;
  originGuide: GuideDoc;
  plan: LocalPlan;
  repoCwds: Record<string, string | undefined>;
  reviewedCommits?: Record<string, string | undefined>;
  changedFilesByRepo?: Record<string, Set<string>>;
  /** Actual trusted VS Code workspace roots so sibling checkouts ALWAYS require an explicit grant even when opened via a participant (R2-4-C). */
  trustedWorkspaceRoots?: string[];
  /** When false (VS Code Restricted Mode), NEVER run `git status` against the worktree (R165, N234). */
  isTrusted?: boolean;
  /** When true, unpinned repos may read working-copy files (e.g. draft worktree mode). */
  allowDraftDiskReads?: boolean;
  /** When true (CI static validation — R081), skip worktree dirty checks and HEAD-divergence comparisons. */
  staticOnly?: boolean;
  /** Optional shared per-analysis cache so multiple plans avoid repeated Git spawns (R203). */
  cache?: LocalPlanResolutionCache;
}): ResolvedLocalPlan {
  const diagnostics: Diagnostic[] = [];
  const resolvedSteps: ResolvedSetupStep[] = [];
  const allRecipeSteps: Record<string, ResolvedSetupStep> = {};
  const computedDivergenceKeys = new Set<string>();
  let templateMetaForDivergence: { repo: string; path: string; changed: boolean } | null = null;
  const inlineInstructions: string[] = [];
  const linkedPlans: LinkedParticipantPlan[] = [];
  let hasGraphError = false;
  let recipeId: string | undefined;
  let recipeTitle: string | undefined;

  const allowDisk = options.allowDraftDiskReads ?? true;
  const cache = options.cache ?? createLocalPlanResolutionCache();

  // R203: Cache per-repo HEAD resolution, config reads, and dirty sets across steps & plans!
  const getHead = (repoCwd: string | undefined): string | null => {
    if (!repoCwd || !existsSync(repoCwd)) return null;
    if (cache.headByCwd.has(repoCwd)) return cache.headByCwd.get(repoCwd)!;
    const h = resolveCommit(repoCwd, 'HEAD');
    cache.headByCwd.set(repoCwd, h);
    return h;
  };

  const configByRepo = new Map<
    string,
    { doc: ConfigDoc | null; error?: string; resolvedRevision?: string; unreviewedHead?: boolean }
  >();
  const emittedMissingCfgRepos = new Set<string>();
  const emittedUnreviewedHeadRepos = new Set<string>();

  const getCfg = (
    repo: string,
  ): { doc: ConfigDoc | null; error?: string; resolvedRevision?: string; unreviewedHead?: boolean } => {
    if (configByRepo.has(repo)) return configByRepo.get(repo)!;
    const c = options.repoCwds[repo];
    if (!c || !existsSync(c)) {
      const missing = {
        doc: null,
        error: `Repository "${repo}" is not mapped locally.`,
      };
      configByRepo.set(repo, missing);
      if (!emittedMissingCfgRepos.has(repo)) {
        emittedMissingCfgRepos.add(repo);
        diagnostics.push({
          code: 'setup.config-unavailable',
          severity: 'warning',
          message: `Configuration for "${repo}" is unavailable: ${missing.error}`,
          repo,
          path: '.newview/config.yaml',
        });
      }
      return missing;
    }
    const rev = options.reviewedCommits?.[repo];
    // R202 & D13=A: For mapped non-participant repos with no reviewedCommit and !allowDisk, read committed HEAD
    // with an explicit `setup.config-unreviewed-head` warning and pre-run confirmation flag!
    let effectiveRev = rev;
    let unreviewedHead = false;
    if (!effectiveRev && !allowDisk) {
      const head = getHead(c);
      if (head) {
        effectiveRev = head;
        unreviewedHead = true;
      }
    }
    const cfgCacheKey = `${c}\0${effectiveRev ?? ''}\0${allowDisk ? '1' : '0'}`;
    let loaded = cache.configByKey.get(cfgCacheKey);
    if (!loaded) {
      const raw = readConfigStrict(c, effectiveRev, allowDisk);
      loaded = {
        ...raw,
        ...(unreviewedHead && raw.resolvedRevision
          ? { resolvedRevision: `${raw.resolvedRevision} (HEAD unreviewed)`, unreviewedHead: true }
          : {}),
      };
      cache.configByKey.set(cfgCacheKey, loaded);
    }
    if (loaded.doc && loaded.unreviewedHead && !emittedUnreviewedHeadRepos.has(repo)) {
      emittedUnreviewedHeadRepos.add(repo);
      diagnostics.push({
        code: 'setup.config-unreviewed-head',
        severity: 'warning',
        message: `Configuration for non-participant repository "${repo}" was loaded from unreviewed local HEAD (${effectiveRev?.slice(0, 7) ?? 'HEAD'}); review commands before running.`,
        repo,
        path: '.newview/config.yaml',
      });
    }
    // R202: ALWAYS emit a diagnostic when `loaded.doc` is null!
    if (!loaded.doc && !emittedMissingCfgRepos.has(repo)) {
      emittedMissingCfgRepos.add(repo);
      diagnostics.push({
        code: rev ? 'setup.config-unavailable-at-revision' : 'setup.config-unavailable',
        severity: 'warning',
        message: rev
          ? `Configuration for "${repo}" could not be loaded at reviewed revision ${rev.slice(0, 7)}: ${loaded.error ?? 'not found.'}`
          : `Configuration for "${repo}" could not be loaded: ${loaded.error ?? 'not found.'}`,
        repo,
        path: '.newview/config.yaml',
      });
    }
    configByRepo.set(repo, loaded);
    return loaded;
  };

  const emittedStatusWarnRepos = new Set<string>();
  const getDirtyProbe = (repo: string): DirtyPathsProbeResult => {
    if (options.staticOnly) return { ok: true, paths: new Set<string>() };
    if (options.isTrusted === false) {
      return {
        ok: false,
        paths: new Set<string>(),
        reason: 'Local uncommitted status is unavailable in Restricted Mode.',
      };
    }
    const c = options.repoCwds[repo];
    if (!c || !existsSync(c) || isBareGitRepo(c)) return { ok: true, paths: new Set<string>() };
    const existing = cache.dirtyByCwd.get(c);
    if (existing) return existing;
    const probe = getUncommittedDirtyPaths(c);
    cache.dirtyByCwd.set(c, probe);
    if (!probe.ok && !emittedStatusWarnRepos.has(repo)) {
      emittedStatusWarnRepos.add(repo);
      diagnostics.push({
        code: 'setup.status-unavailable',
        severity: 'warning',
        message: `Unable to verify local uncommitted edits in "${repo}": ${probe.reason ?? 'git status failed'}.`,
        repo,
      });
    }
    return probe;
  };

  const resolveCatalogCmd = (
    cfg: ConfigDoc | null,
    cmdId: string | undefined,
  ): ResolvedCatalogCommand | null => {
    if (!cmdId || !cfg?.repository.commands?.[cmdId]) return null;
    const entry = cfg.repository.commands[cmdId];
    return { id: cmdId, run: entry.run, ...(entry.cwd ? { cwd: entry.cwd } : {}) };
  };

  const isExternalCheckoutFor = (repo: string, repoCwd: string | undefined): boolean => {
    if (options.trustedWorkspaceRoots) {
      return !isDirWithinRoots(repoCwd, options.trustedWorkspaceRoots);
    }
    return repo !== options.originRepo;
  };

  const computeWorkingTreeDivergence = (
    repo: string,
    repoCwd: string | undefined,
    resolvedCommand: string | null,
    commandCwd: string | undefined,
    extraWatchedPaths: string[],
    extraCommands: Array<ResolvedCatalogCommand | null | undefined> = [],
  ): {
    workingTreeDiffers: boolean;
    workingTreeDiffReason?: string;
    definitionChangedInPr: boolean;
    definitionChangedPaths: string[];
  } => {
    const reviewedCommit = options.reviewedCommits?.[repo];
    const watched = new Set<string>([
      ...extractReferencedPaths(resolvedCommand, commandCwd, repoCwd, reviewedCommit, allowDisk, 0, cache),
      ...extraWatchedPaths,
    ]);
    // 4-10: Include referenced paths from readiness & manual diagnostic catalog commands too (with their own independent cwd!)
    for (const extraCmd of extraCommands) {
      if (extraCmd?.run) {
        for (const p of extractReferencedPaths(extraCmd.run, extraCmd.cwd, repoCwd, reviewedCommit, allowDisk, 0, cache)) {
          watched.add(p);
        }
      }
    }
    const changedSet = options.changedFilesByRepo?.[repo];
    const prChangedPaths: string[] = [];
    if (changedSet) {
      for (const p of watched) {
        if (changedSet.has(p)) prChangedPaths.push(p);
      }
      // 04-decisiones.md:268: Also flag when the PR modifies files under the command's declared `cwd`!
      if (commandCwd) {
        const cwdNorm = commandCwd.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
        if (cwdNorm) {
          const cwdPrefix = `${cwdNorm}/`;
          let addedUnderCwd = 0;
          for (const cp of changedSet) {
            if ((cp === cwdNorm || cp.startsWith(cwdPrefix)) && !prChangedPaths.includes(cp)) {
              prChangedPaths.push(cp);
              addedUnderCwd++;
              if (addedUnderCwd >= 5) break;
            }
          }
        }
      }
    }

    const dirtyProbe = getDirtyProbe(repo);
    const dirtyWatched: string[] = [];
    for (const p of watched) {
      if (dirtyProbe.paths.has(p)) dirtyWatched.push(p);
    }

    const currentHead = !options.staticOnly ? getHead(repoCwd) : null;
    const headDiffers = Boolean(reviewedCommit && currentHead && reviewedCommit !== currentHead);
    const reasons: string[] = [];
    if (headDiffers) {
      reasons.push(
        `Local checkout HEAD (${currentHead!.slice(0, 7)}) differs from reviewed revision (${reviewedCommit!.slice(0, 7)}).`,
      );
    }
    if (!dirtyProbe.ok) {
      reasons.push(dirtyProbe.reason ?? 'Local uncommitted status could not be verified.');
    } else if (dirtyWatched.length > 0) {
      reasons.push(`Uncommitted local edits affect ${dirtyWatched.join(', ')}.`);
    }

    const allChanged = [...new Set([...prChangedPaths, ...dirtyWatched])];
    return {
      workingTreeDiffers: headDiffers || !dirtyProbe.ok || dirtyWatched.length > 0,
      workingTreeDiffReason: reasons.length ? reasons.join(' ') : undefined,
      definitionChangedInPr: prChangedPaths.length > 0,
      definitionChangedPaths: allChanged,
    };
  };

  if (options.plan.setup) {
    const { template, select = [], changes = [] } = options.plan.setup;
    const tplCwd = options.repoCwds[template.repo];
    const originCfg = getCfg(options.originRepo).doc;
    const tplRepoCfg = getCfg(template.repo).doc;

    // 4-09: Honor committed `repository.setups` revision pin before falling back to reviewedCommits (or unreviewed HEAD if !allowDisk, R202)!
    const findSetupPin = (cfg: ConfigDoc | null) =>
      Object.values(cfg?.repository.setups ?? {}).find(
        s => s.repo === template.repo && s.path === template.path,
      );
    const setupPin = findSetupPin(originCfg) ?? findSetupPin(tplRepoCfg);
    const tplUsedUnreviewedHead = Boolean(
      !setupPin?.revision && !options.reviewedCommits?.[template.repo] && !allowDisk && getHead(tplCwd),
    );
    const effectiveTplRev =
      setupPin?.revision ?? options.reviewedCommits?.[template.repo] ?? (!allowDisk ? getHead(tplCwd) ?? undefined : undefined);

    if (!tplCwd || !existsSync(tplCwd)) {
      diagnostics.push({
        code: 'setup.template-repo-unavailable',
        severity: 'warning',
        message: `Setup recipe repository "${template.repo}" is not mapped locally.`,
        repo: template.repo,
        path: template.path,
      });
    } else {
      const setupLoaded = readSetupStrict(tplCwd, template.path, effectiveTplRev, allowDisk);
      if (!setupLoaded.doc) {
        diagnostics.push({
          code: setupPin?.revision ? 'setup.template-pin-unavailable' : 'setup.template-invalid',
          severity: 'error',
          message: `Setup recipe "${template.path}" could not be loaded${effectiveTplRev ? ` at revision ${effectiveTplRev.slice(0, 7)}` : ''}: ${setupLoaded.error ?? 'schema validation failed.'}`,
          repo: template.repo,
          path: template.path,
        });
        hasGraphError = true;
      } else {
        if (tplUsedUnreviewedHead) {
          diagnostics.push({
            code: 'setup.config-unreviewed-head',
            severity: 'warning',
            message: `Setup recipe "${template.path}" in non-participant repository "${template.repo}" was loaded from unreviewed local HEAD (${effectiveTplRev?.slice(0, 7) ?? 'HEAD'}); review before running.`,
            repo: template.repo,
            path: template.path,
          });
        }
        const setupDoc = setupLoaded.doc;
        recipeId = setupDoc.id;
        recipeTitle = setupDoc.title;

        // Index all recipe groups & actions in template order
        const groupMap = new Map(setupDoc.groups.map(g => [g.id, g]));
        const allActionKeys = new Set<string>();
        const serviceKeyByRepoAndService = new Map<string, string>();
        for (const g of setupDoc.groups) {
          for (const a of g.actions) {
            const k = `${g.id}:${a.id}`;
            allActionKeys.add(k);
            if (a.service) {
              serviceKeyByRepoAndService.set(`${g.repo}\0${a.service}`, k);
            }
          }
        }

        // Expand `select` into ordered chosen keys
        const selectedKeys: string[] = [];
        const selectedSet = new Set<string>();
        for (const item of select) {
          if (typeof item === 'string') {
            const grp = groupMap.get(item);
            if (!grp) {
              diagnostics.push({
                code: 'setup.unknown-group',
                severity: 'error',
                message: `Selected setup group "${item}" does not exist in "${setupDoc.id}".`,
                repo: template.repo,
                path: template.path,
              });
              hasGraphError = true;
              continue;
            }
            for (const act of grp.actions) {
              const k = `${grp.id}:${act.id}`;
              if (selectedSet.has(k)) {
                diagnostics.push({
                  code: 'setup.duplicate-selection',
                  severity: 'error',
                  message: `Duplicate setup action selection "${k}".`,
                });
                hasGraphError = true;
                continue;
              }
              selectedSet.add(k);
              selectedKeys.push(k);
            }
          } else {
            const grp = groupMap.get(item.group);
            if (!grp) {
              diagnostics.push({
                code: 'setup.unknown-group',
                severity: 'error',
                message: `Selected setup group "${item.group}" does not exist in "${setupDoc.id}".`,
              });
              hasGraphError = true;
              continue;
            }
            for (const actId of item.actions) {
              if (!grp.actions.some(a => a.id === actId)) {
                diagnostics.push({
                  code: 'setup.unknown-action',
                  severity: 'error',
                  message: `Action "${actId}" does not exist in setup group "${item.group}".`,
                });
                hasGraphError = true;
                continue;
              }
              const k = `${grp.id}:${actId}`;
              if (selectedSet.has(k)) {
                diagnostics.push({
                  code: 'setup.duplicate-selection',
                  severity: 'error',
                  message: `Duplicate setup action selection "${k}".`,
                });
                hasGraphError = true;
                continue;
              }
              selectedSet.add(k);
              selectedKeys.push(k);
            }
          }
        }

        // Validate `setup.changes` target selected actions
        const changesByKey = new Map<string, ResolvedSetupStep['changedInPr']>();
        for (const ch of changes) {
          const k = `${ch.group}:${ch.action}`;
          if (!selectedSet.has(k)) {
            diagnostics.push({
              code: 'setup.change-outside-selection',
              severity: 'error',
              message: `setup.changes entry references "${k}", which is not in the selected setup actions.`,
            });
            hasGraphError = true;
            continue;
          }
          const list = changesByKey.get(k) ?? [];
          list.push({
            repo: ch.repo ?? options.originRepo,
            guide: ch.guide ?? options.originGuide.id,
            step: ch.step,
            ref: ch.ref,
          });
          changesByKey.set(k, list);
        }

        // Build ALL recipe step records (so unselected prerequisites can be offered for explicit inclusion — 4-11!)
        const stepByKey = new Map<string, ResolvedSetupStep>();
        const templateOrderedSelectedKeys: string[] = [];

        for (const g of setupDoc.groups) {
          for (const a of g.actions) {
            const k = `${g.id}:${a.id}`;
            const isSelected = selectedSet.has(k);
            if (isSelected) templateOrderedSelectedKeys.push(k);

            const cfgLoaded = getCfg(g.repo);
            const cfg = cfgLoaded.doc;
            const repoCwd = options.repoCwds[g.repo];
            const isService = Boolean(a.service);
            const catalogId = (a.service ?? a.command)!;
            let resolvedCommand: string | null = null;
            let commandCwd: string | undefined;
            const mergedNeeds = new Set<string>();

            // Explicit needs from recipe
            for (const dep of a.needs ?? []) {
              const depKey = `${dep.group}:${dep.action}`;
              if (!allActionKeys.has(depKey)) {
                if (isSelected) {
                  diagnostics.push({
                    code: 'setup.unknown-dependency',
                    severity: 'error',
                    message: `Action "${k}" depends on unknown action "${depKey}".`,
                  });
                  hasGraphError = true;
                }
              } else {
                mergedNeeds.add(depKey);
              }
            }

            if (isService) {
              const svc = cfg?.repository.services?.[catalogId];
              if (svc) {
                const cmd = cfg?.repository.commands?.[svc.startCommand];
                resolvedCommand = cmd?.run ?? null;
                commandCwd = cmd?.cwd;
                // 4-11: Preserve ALL configured service dependencies (never silently drop missing recipe actions!)
                for (const depSvc of svc.dependsOn ?? []) {
                  const mappedKey = serviceKeyByRepoAndService.get(`${g.repo}\0${depSvc}`);
                  if (mappedKey) {
                    mergedNeeds.add(mappedKey);
                  } else {
                    const unresolvedKey = `service:${g.repo}:${depSvc}`;
                    mergedNeeds.add(unresolvedKey);
                    if (isSelected) {
                      diagnostics.push({
                        code: 'setup.missing-service-dependency',
                        severity: 'warning',
                        message: `Service "${catalogId}" in "${g.repo}" depends on configured service "${depSvc}", which has no action in setup recipe "${setupDoc.id}".`,
                        repo: g.repo,
                      });
                    }
                  }
                }
              }
            } else {
              const cmd = cfg?.repository.commands?.[catalogId];
              if (cmd) {
                resolvedCommand = cmd.run;
                commandCwd = cmd.cwd;
              }
            }

            // 4-16: Resolve `ready.command` and `ready.manual.diagnostic` in owning repository's command catalog
            let readyCommand: ResolvedCatalogCommand | null | undefined;
            let manualDiagnosticCommand: ResolvedCatalogCommand | null | undefined;
            if (a.ready && 'command' in a.ready) {
              readyCommand = resolveCatalogCmd(cfg, a.ready.command);
              if (!readyCommand && isSelected && cfg) {
                diagnostics.push({
                  code: 'setup.unknown-readiness-command',
                  severity: 'warning',
                  message: `Readiness command "${a.ready.command}" for "${k}" is not defined in "${g.repo}" config.`,
                  repo: g.repo,
                });
              }
            } else if (a.ready && 'manual' in a.ready && a.ready.manual.diagnostic) {
              manualDiagnosticCommand = resolveCatalogCmd(cfg, a.ready.manual.diagnostic);
            }

            const needsList = [...mergedNeeds];
            const missingPrerequisites = needsList.filter(dep => !selectedSet.has(dep));
            const externalServiceDependencies = needsList.filter(dep => dep.startsWith('service:'));
            if (isSelected) {
              for (const missing of missingPrerequisites) {
                if (!missing.startsWith('service:')) {
                  diagnostics.push({
                    code: 'setup.missing-prerequisite',
                    severity: 'warning',
                    message: `Action "${k}" depends on unselected prerequisite "${missing}".`,
                    repo: g.repo,
                  });
                }
              }
            }

            const prLinks = [...(changesByKey.get(k) ?? [])];
            const resolvedStep: ResolvedSetupStep = {
              key: k,
              groupId: g.id,
              actionId: a.id,
              repo: g.repo,
              cwd: repoCwd,
              environment: g.environment,
              requires: g.requires ?? [],
              kind: isService ? 'service' : 'command',
              catalogId,
              resolvedCommand,
              commandCwd,
              needs: needsList,
              missingPrerequisites,
              ...(externalServiceDependencies.length ? { externalServiceDependencies } : {}),
              ready: a.ready,
              ...(readyCommand !== undefined ? { readyCommand } : {}),
              ...(manualDiagnosticCommand !== undefined ? { manualDiagnosticCommand } : {}),
              changedInPr: prLinks,
              // R195: Author-declared `setup.changes` also mark `definitionChangedInPr: true` for pre-run confirmation!
              definitionChangedInPr: prLinks.length > 0,
              definitionChangedPaths: [],
              isExternalCheckout: isExternalCheckoutFor(g.repo, repoCwd),
              workingTreeDiffersFromReviewed: false,
              ...(cfgLoaded.resolvedRevision ? { resolvedConfigRevision: cfgLoaded.resolvedRevision } : {}),
              ...(cfgLoaded.unreviewedHead ? { configUnreviewedHead: true } : {}),
              ...(tplUsedUnreviewedHead ? { templateUnreviewedHead: true } : {}),
              ...(resolvedCommand && /[\r\n]/.test(resolvedCommand) ? { isMultilineCommand: true } : {}),
              ...(setupLoaded.resolvedRevision
                ? {
                    resolvedTemplateRevision: tplUsedUnreviewedHead
                      ? `${setupLoaded.resolvedRevision} (HEAD unreviewed)`
                      : setupLoaded.resolvedRevision,
                  }
                : {}),
            };
            if (isSelected && resolvedCommand && /[\r\n]/.test(resolvedCommand)) {
              diagnostics.push({
                code: 'setup.multiline-command',
                severity: 'warning',
                message: `Action "${k}" uses a multiline command definition; inspect the full command before running.`,
                repo: g.repo,
                path: '.newview/config.yaml',
              });
            }
            allRecipeSteps[k] = resolvedStep;
            if (isSelected) {
              stepByKey.set(k, resolvedStep);
            }
          }
        }

        // R203: Compute working-tree divergence ONLY for selected steps + their transitive prerequisites!
        const neededForDivergence = new Set<string>(selectedSet);
        const divQueue = [...selectedSet];
        while (divQueue.length > 0) {
          const curKey = divQueue.pop()!;
          const curStep = allRecipeSteps[curKey];
          if (!curStep) continue;
          for (const dep of curStep.needs) {
            if (!neededForDivergence.has(dep) && allRecipeSteps[dep]) {
              neededForDivergence.add(dep);
              divQueue.push(dep);
            }
          }
        }
        const tplChanged = Boolean(options.changedFilesByRepo?.[template.repo]?.has(template.path));
        templateMetaForDivergence = { repo: template.repo, path: template.path, changed: tplChanged };
        for (const k of neededForDivergence) {
          computedDivergenceKeys.add(k);
          const st = allRecipeSteps[k];
          if (!st) continue;
          const div = computeWorkingTreeDivergence(
            st.repo,
            st.cwd,
            st.resolvedCommand,
            st.commandCwd,
            st.repo === template.repo ? [template.path] : [],
            [st.readyCommand, st.manualDiagnosticCommand],
          );
          const autoChangedInPr = div.definitionChangedInPr || tplChanged;
          st.definitionChangedInPr = autoChangedInPr || st.changedInPr.length > 0;
          st.definitionChangedPaths = tplChanged
            ? [...new Set([...div.definitionChangedPaths, template.path])]
            : div.definitionChangedPaths;
          st.workingTreeDiffersFromReviewed = div.workingTreeDiffers;
          if (div.workingTreeDiffReason) {
            st.workingTreeDiffReason = div.workingTreeDiffReason;
          }
          if (selectedSet.has(k) && autoChangedInPr && st.changedInPr.length === 0) {
            diagnostics.push({
              code: 'setup.definition-changed-in-pr',
              severity: 'warning',
              message: `Action "${k}" uses a startup definition modified in this PR (${st.definitionChangedPaths.join(', ')}). Review before running.`,
              repo: st.repo,
            });
          }
        }

        // Cycle detection & deterministic topological sort preserving template order
        const state = new Map<string, 0 | 1 | 2>();
        const ordered: ResolvedSetupStep[] = [];
        const visit = (k: string, trail: string[]) => {
          const st = state.get(k) ?? 0;
          if (st === 2) return;
          if (st === 1) {
            hasGraphError = true;
            diagnostics.push({
              code: 'setup.dependency-cycle',
              severity: 'error',
              message: `Dependency cycle detected in setup recipe: ${[...trail, k].join(' -> ')}.`,
            });
            return;
          }
          state.set(k, 1);
          const node = stepByKey.get(k);
          if (node) {
            for (const dep of node.needs) {
              if (stepByKey.has(dep)) visit(dep, [...trail, k]);
            }
            ordered.push(node);
          }
          state.set(k, 2);
        };

        for (const k of templateOrderedSelectedKeys) {
          visit(k, []);
        }
        resolvedSteps.push(...ordered);
      }
    }
  }

  // 4-11 & 4-18: Resolve inline `plan.actions` into runnable steps preserving configured service `dependsOn`!
  const pendingInline: Array<{
    step: ResolvedSetupStep;
    serviceDeps: string[];
  }> = [];
  const planServiceKeyByRepoAndService = new Map<string, string>();
  for (const s of resolvedSteps) {
    if (s.kind === 'service') {
      planServiceKeyByRepoAndService.set(`${s.repo}\0${s.catalogId}`, s.key);
    }
  }
  const allRecipeServiceKeyByRepoAndService = new Map<string, string>();
  for (const s of Object.values(allRecipeSteps)) {
    if (s.kind === 'service') {
      allRecipeServiceKeyByRepoAndService.set(`${s.repo}\0${s.catalogId}`, s.key);
    }
  }

  let inlineIdx = 0;
  for (const act of options.plan.actions ?? []) {
    if ('instruction' in act) {
      inlineInstructions.push(act.instruction);
      continue;
    }
    if ('plan' in act) {
      linkedPlans.push({ repo: act.repo, guide: act.guide, plan: act.plan });
      continue;
    }

    inlineIdx++;
    const cfgLoaded = getCfg(act.repo);
    const cfg = cfgLoaded.doc;
    const repoCwd = options.repoCwds[act.repo];
    let kind: 'command' | 'service' = 'command';
    let catalogId = '';
    let resolvedCommand: string | null = null;
    let commandCwd: string | undefined;
    let serviceDeps: string[] = [];

    if ('command' in act) {
      catalogId = act.command;
      const cmd = cfg?.repository.commands?.[act.command];
      resolvedCommand = cmd?.run ?? null;
      commandCwd = cmd?.cwd;
    } else if ('service' in act) {
      kind = 'service';
      catalogId = act.service;
      const svc = cfg?.repository.services?.[act.service];
      if (svc) {
        const cmd = cfg?.repository.commands?.[svc.startCommand];
        resolvedCommand = cmd?.run ?? null;
        commandCwd = cmd?.cwd;
        serviceDeps = [...(svc.dependsOn ?? [])];
      }
    } else if ('test' in act) {
      catalogId = act.test;
      const testEntry = cfg?.repository.tests?.[act.test];
      if (testEntry?.command) {
        const cmd = cfg?.repository.commands?.[testEntry.command];
        resolvedCommand = cmd?.run ?? null;
        commandCwd = cmd?.cwd;
      } else if (testEntry?.path) {
        inlineInstructions.push(`Run test "${act.test}" (${act.repo}:${testEntry.path})`);
        continue;
      }
    } else if ('fixture' in act) {
      const fixEntry = cfg?.repository.fixtures?.[act.fixture];
      inlineInstructions.push(
        fixEntry
          ? `Use fixture "${act.fixture}" from ${act.repo}:${fixEntry.path}`
          : `Prepare fixture "${act.fixture}" in repository "${act.repo}"`,
      );
      continue;
    }

    const div = computeWorkingTreeDivergence(act.repo, repoCwd, resolvedCommand, commandCwd, []);
    const actionId = `inline-${inlineIdx}-${catalogId}`;
    const key = `inline:${actionId}`;
    if (kind === 'service' && !planServiceKeyByRepoAndService.has(`${act.repo}\0${catalogId}`)) {
      planServiceKeyByRepoAndService.set(`${act.repo}\0${catalogId}`, key);
    }
    pendingInline.push({
      serviceDeps,
      step: {
        key,
        groupId: 'inline',
        actionId,
        repo: act.repo,
        cwd: repoCwd,
        requires: [],
        kind,
        catalogId,
        resolvedCommand,
        commandCwd,
        needs: [],
        missingPrerequisites: [],
        changedInPr: [],
        definitionChangedInPr: div.definitionChangedInPr,
        definitionChangedPaths: div.definitionChangedPaths,
        isExternalCheckout: isExternalCheckoutFor(act.repo, repoCwd),
        workingTreeDiffersFromReviewed: div.workingTreeDiffers,
        ...(div.workingTreeDiffReason ? { workingTreeDiffReason: div.workingTreeDiffReason } : {}),
        ...(cfgLoaded.resolvedRevision ? { resolvedConfigRevision: cfgLoaded.resolvedRevision } : {}),
        ...(cfgLoaded.unreviewedHead ? { configUnreviewedHead: true } : {}),
        ...(resolvedCommand && /[\r\n]/.test(resolvedCommand) ? { isMultilineCommand: true } : {}),
      },
    });
    if (resolvedCommand && /[\r\n]/.test(resolvedCommand)) {
      diagnostics.push({
        code: 'setup.multiline-command',
        severity: 'warning',
        message: `Inline action "${key}" uses a multiline command definition; inspect the full command before running.`,
        repo: act.repo,
        path: '.newview/config.yaml',
      });
    }
  }

  const allPlanStepKeys = new Set<string>([
    ...resolvedSteps.map(s => s.key),
    ...pendingInline.map(p => p.step.key),
  ]);

  // Wire `dependsOn` for inline services and topologically order inline steps (4-11)
  const inlineByKey = new Map<string, ResolvedSetupStep>();
  for (const { step, serviceDeps } of pendingInline) {
    const mergedNeeds = new Set<string>();
    for (const depSvc of serviceDeps) {
      const mapped =
        planServiceKeyByRepoAndService.get(`${step.repo}\0${depSvc}`) ??
        allRecipeServiceKeyByRepoAndService.get(`${step.repo}\0${depSvc}`);
      if (mapped && mapped !== step.key) {
        mergedNeeds.add(mapped);
      } else {
        const unresolvedKey = `service:${step.repo}:${depSvc}`;
        mergedNeeds.add(unresolvedKey);
        diagnostics.push({
          code: 'setup.missing-service-dependency',
          severity: 'warning',
          message: `Inline service "${step.catalogId}" in "${step.repo}" depends on configured service "${depSvc}", which is not included in plan "${options.plan.id}".`,
          repo: step.repo,
        });
      }
    }
    step.needs = [...mergedNeeds];
    step.missingPrerequisites = step.needs.filter(dep => !allPlanStepKeys.has(dep));
    const extServiceDeps = step.needs.filter(dep => dep.startsWith('service:'));
    if (extServiceDeps.length) step.externalServiceDependencies = extServiceDeps;
    inlineByKey.set(step.key, step);
  }

  // N086 / N237: Also compute working-tree / PR divergence for unselected recipe prerequisites
  // referenced by inline services' `dependsOn` so "Include prerequisites and run" never misses warnings!
  const inlinePrereqQueue: string[] = [];
  for (const { step } of pendingInline) {
    for (const dep of step.needs) {
      if (allRecipeSteps[dep] && !computedDivergenceKeys.has(dep)) {
        computedDivergenceKeys.add(dep);
        inlinePrereqQueue.push(dep);
      }
    }
  }
  while (inlinePrereqQueue.length > 0) {
    const k = inlinePrereqQueue.pop()!;
    const st = allRecipeSteps[k];
    if (!st) continue;
    for (const dep of st.needs) {
      if (allRecipeSteps[dep] && !computedDivergenceKeys.has(dep)) {
        computedDivergenceKeys.add(dep);
        inlinePrereqQueue.push(dep);
      }
    }
    const tplChanged = Boolean(templateMetaForDivergence?.changed);
    const tplExtra =
      templateMetaForDivergence && st.repo === templateMetaForDivergence.repo
        ? [templateMetaForDivergence.path]
        : [];
    const div = computeWorkingTreeDivergence(
      st.repo,
      st.cwd,
      st.resolvedCommand,
      st.commandCwd,
      tplExtra,
      [st.readyCommand, st.manualDiagnosticCommand],
    );
    const autoChangedInPr = div.definitionChangedInPr || tplChanged;
    st.definitionChangedInPr = autoChangedInPr || st.changedInPr.length > 0;
    st.definitionChangedPaths =
      tplChanged && templateMetaForDivergence
        ? [...new Set([...div.definitionChangedPaths, templateMetaForDivergence.path])]
        : div.definitionChangedPaths;
    st.workingTreeDiffersFromReviewed = div.workingTreeDiffers;
    if (div.workingTreeDiffReason) {
      st.workingTreeDiffReason = div.workingTreeDiffReason;
    }
  }

  const inlineVisitState = new Map<string, 0 | 1 | 2>();
  const orderedInline: ResolvedSetupStep[] = [];
  const visitInline = (k: string, trail: string[]) => {
    const st = inlineVisitState.get(k) ?? 0;
    if (st === 2) return;
    if (st === 1) {
      hasGraphError = true;
      diagnostics.push({
        code: 'setup.dependency-cycle',
        severity: 'error',
        message: `Dependency cycle detected in inline services: ${[...trail, k].join(' -> ')}.`,
      });
      return;
    }
    inlineVisitState.set(k, 1);
    const node = inlineByKey.get(k);
    if (node) {
      for (const dep of node.needs) {
        if (inlineByKey.has(dep)) visitInline(dep, [...trail, k]);
      }
      orderedInline.push(node);
    }
    inlineVisitState.set(k, 2);
  };
  for (const { step } of pendingInline) visitInline(step.key, []);
  resolvedSteps.push(...orderedInline);

  return {
    planId: options.plan.id,
    scenario: options.plan.scenario,
    prerequisites: options.plan.prerequisites ?? [],
    expected: options.plan.expected,
    recipeId,
    recipeTitle,
    steps: resolvedSteps,
    allRecipeSteps,
    inlineActions: options.plan.actions ?? [],
    inlineInstructions,
    linkedPlans,
    diagnostics,
    hasGraphError,
  };
}

/**
 * Expands `requestedKeys` to include all transitive recipe prerequisites in topological order (4-11).
 */
export function expandWithPrerequisites(
  plan: ResolvedLocalPlan,
  requestedKeys: string[],
): { steps: ResolvedSetupStep[]; addedPrerequisites: string[]; unresolvedKeys: string[] } {
  const byKey = new Map<string, ResolvedSetupStep>();
  for (const s of Object.values(plan.allRecipeSteps)) byKey.set(s.key, s);
  for (const s of plan.steps) byKey.set(s.key, s);

  const requestedSet = new Set(requestedKeys);
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const ordered: ResolvedSetupStep[] = [];
  const addedPrerequisites: string[] = [];
  const unresolvedKeys: string[] = [];

  const visit = (k: string) => {
    if (visited.has(k) || visiting.has(k)) return;
    const step = byKey.get(k);
    if (!step) {
      if (!unresolvedKeys.includes(k)) unresolvedKeys.push(k);
      return;
    }
    visiting.add(k);
    for (const dep of step.needs) {
      visit(dep);
    }
    visiting.delete(k);
    visited.add(k);
    ordered.push(step);
    if (!requestedSet.has(k)) addedPrerequisites.push(k);
  };

  for (const k of requestedKeys) visit(k);
  return { steps: ordered, addedPrerequisites, unresolvedKeys };
}

export type { SetupAction };
