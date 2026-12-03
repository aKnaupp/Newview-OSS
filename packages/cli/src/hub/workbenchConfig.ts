import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  canonicalizeFsPath,
  loadV1,
  matchGlob,
  parseYamlDocument,
  validateGuideNamingPattern,
  type ConfigDoc,
} from '@newview/core';
import { resolveConfinedPath } from '@newview/engine';
import {
  extractReferencedPaths,
  getUncommittedDirtyPaths,
  gitTryText,
  isSafeGitRefInput,
  MAX_CONFINED_FILE_BYTES,
  resolveCommit,
  resolveHeadBranchFast,
  resolveHeadFast,
  resolveRefFast,
} from '@newview/git';
import type {
  LocalWorkbenchArtifactItem,
  LocalWorkbenchParamViewModel,
} from '@newview/engine/protocol';

const ACTION_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const PARAM_ID_RE = /^[A-Za-z][A-Za-z0-9_]{0,47}$/;
const UNSAFE_CMD_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const SHELL_PARAM_INTERP_RE = /(?:%NEWVIEW_ACTION_PARAM_[A-Z0-9_]+%|\$\{?NEWVIEW_ACTION_PARAM_[A-Z0-9_]+\}?)/i;
const MAX_ARTIFACTS_LISTED = 50;
const MAX_ACTIONS = 40;
const MAX_PARAMS_PER_ACTION = 8;

export interface WorkbenchActionParamSpec {
  id: string;
  envKey: string; // `NEWVIEW_ACTION_PARAM_<UPPER_ID>`
  label: string;
  kind: 'artifact-file' | 'enum';
  dir?: string; // POSIX relative dir for artifact-file
  glob?: string; // Linear glob matched against basename
  options?: string[]; // Enum choices
  required: boolean;
}

export interface WorkbenchActionSpec {
  id: string;
  label: string;
  description?: string;
  group: string;
  run: string;
  cwd?: string;
  source: 'workbench' | 'config';
  params: WorkbenchActionParamSpec[];
  allowAutoRestart: boolean;
  refreshArtifactsAfter: boolean;
}

export interface LoadedRepoWorkbench {
  title?: string;
  sourcePath?: string;
  actions: WorkbenchActionSpec[];
  diagnostics: string[];
  definitionDigest: string;
}

export interface WorkbenchActionRiskInfo {
  modifiedOnBranch: boolean;
  modifiedPaths: string[];
  referencedDigest: string;
}

export interface NewviewLocalBuildInspection {
  isNewviewMonorepo: boolean;
  hasBuiltDist: boolean;
  cliEntryPath?: string;
  cliJsSha256?: string;
  indexJsSha256?: string;
  bundleDigest?: string;
  branch?: string;
  shortSha?: string;
  reason?: string;
}

function sha256File(filePath: string): string | null {
  let fd: number | null = null;
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    fd = openSync(filePath, 'r');
    const fSt = fstatSync(fd);
    if (!fSt.isFile() || fSt.size > 64 * 1024 * 1024) return null;
    const buf = readFileSync(fd);
    return `sha256:${createHash('sha256').update(buf).digest('hex')}`;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function isConfinedWithinRoot(rootRealCanon: string, targetPath: string): boolean {
  const targetRealCanon = canonicalizeFsPath(realpathSync(targetPath));
  if (targetRealCanon === rootRealCanon) return false;
  const prefix = rootRealCanon.endsWith(sep) ? rootRealCanon : `${rootRealCanon}${sep}`;
  return targetRealCanon.startsWith(prefix);
}

/**
 * Walks every path segment of a relative directory under `repoRoot` verifying no segment is a
 * symbolic link, no traversal (`..`), and no `.git` access. Returns `{ ok, absDir, exists }`.
 */
export function resolveSafeRelativeSubdir(
  repoRoot: string,
  relDir: string,
  options: { allowMissing?: boolean } = {},
): { ok: true; absDir: string; exists: boolean; normalizedRel: string } | { ok: false; error: string } {
  const trimmed = relDir.trim().replace(/\\/g, '/').replace(/\/+$/g, '');
  if (!trimmed || trimmed === '.' || trimmed.startsWith('/') || isAbsolute(trimmed)) {
    return { ok: false, error: `Invalid relative directory "${relDir}".` };
  }
  const segments = trimmed.split('/').filter(Boolean);
  if (segments.length === 0) {
    return { ok: false, error: `Empty directory path "${relDir}".` };
  }
  for (const seg of segments) {
    if (seg === '.' || seg === '..' || seg.toLowerCase() === '.git' || UNSAFE_CMD_CONTROL_RE.test(seg)) {
      return { ok: false, error: `Disallowed path segment "${seg}" in "${relDir}".` };
    }
  }

  let rootReal: string;
  try {
    if (lstatSync(repoRoot).isSymbolicLink()) {
      return { ok: false, error: 'Repository root cannot be a symbolic link.' };
    }
    rootReal = canonicalizeFsPath(realpathSync(repoRoot));
  } catch {
    return { ok: false, error: 'Unable to resolve repository root.' };
  }

  let current = repoRoot;
  for (const seg of segments) {
    current = join(current, seg);
    if (!existsSync(current)) {
      if (options.allowMissing) {
        return { ok: true, absDir: join(repoRoot, ...segments), exists: false, normalizedRel: segments.join('/') };
      }
      return { ok: false, error: `Directory "${segments.join('/')}" does not exist.` };
    }
    let st;
    try {
      st = lstatSync(current);
    } catch {
      return { ok: false, error: `Unable to inspect "${seg}".` };
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { ok: false, error: `Path segment "${seg}" must be a real directory (not a symlink).` };
    }
  }

  try {
    if (!isConfinedWithinRoot(rootReal, current)) {
      return { ok: false, error: `Directory "${segments.join('/')}" escapes repository root.` };
    }
  } catch {
    return { ok: false, error: `Failed to verify confinement for "${segments.join('/')}".` };
  }

  return { ok: true, absDir: current, exists: true, normalizedRel: segments.join('/') };
}

function readConfinedTextSmall(repoRoot: string, relPath: string): { ok: true; text: string; absPath: string } | { ok: false } {
  const confined = resolveConfinedPath(repoRoot, relPath);
  if (!confined || !existsSync(confined)) return { ok: false };
  let fd: number | null = null;
  try {
    const lst = lstatSync(confined);
    if (lst.isSymbolicLink() || !lst.isFile()) return { ok: false };
    fd = openSync(confined, 'r');
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_CONFINED_FILE_BYTES) return { ok: false };
    const text = readFileSync(fd, 'utf8');
    return { ok: true, text, absPath: confined };
  } catch {
    return { ok: false };
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

export function loadRepoWorkbenchConfig(repoRoot: string, isBare: boolean): LoadedRepoWorkbench {
  if (isBare) {
    return { actions: [], diagnostics: [], definitionDigest: '' };
  }

  const wbFile = readConfinedTextSmall(repoRoot, '.newview/workbench.yaml');
  if (wbFile.ok) {
    const diagnostics: string[] = [];
    const actions: WorkbenchActionSpec[] = [];
    const definitionDigest = `sha256:${createHash('sha256').update(wbFile.text, 'utf8').digest('hex')}`;
    const parsed = parseYamlDocument(wbFile.text);
    if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
      return {
        sourcePath: '.newview/workbench.yaml',
        actions: [],
        diagnostics: [`Invalid .newview/workbench.yaml: ${parsed.error ?? 'expected YAML object'}`],
        definitionDigest,
      };
    }

    const doc = parsed.value as Record<string, unknown>;
    if (doc.schemaVersion !== 1) {
      diagnostics.push(`Unsupported .newview/workbench.yaml schemaVersion "${String(doc.schemaVersion)}" (expected 1).`);
      return { sourcePath: '.newview/workbench.yaml', actions: [], diagnostics, definitionDigest };
    }

    const title = typeof doc.title === 'string' && doc.title.trim() ? doc.title.trim().slice(0, 120) : undefined;
    const rawActions = Array.isArray(doc.actions) ? doc.actions : [];
    const seenIds = new Set<string>();

    for (let i = 0; i < Math.min(rawActions.length, MAX_ACTIONS); i++) {
      const raw = rawActions[i];
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        diagnostics.push(`actions[${i}]: expected an object.`);
        continue;
      }
      const a = raw as Record<string, unknown>;
      const id = typeof a.id === 'string' ? a.id.trim() : '';
      if (!ACTION_ID_RE.test(id)) {
        diagnostics.push(`actions[${i}]: invalid id "${id}" (expected /^[a-z0-9][a-z0-9._-]{0,63}$/).`);
        continue;
      }
      if (seenIds.has(id)) {
        diagnostics.push(`actions[${i}]: duplicate action id "${id}".`);
        continue;
      }

      const run = typeof a.run === 'string' ? a.run.trim() : '';
      if (!run || UNSAFE_CMD_CONTROL_RE.test(run)) {
        diagnostics.push(`actions.${id}: missing or unsafe "run" command.`);
        continue;
      }
      if (SHELL_PARAM_INTERP_RE.test(run)) {
        diagnostics.push(
          `actions.${id}: refusing shell interpolation of NEWVIEW_ACTION_PARAM_* in "run"; read process.env inside your script instead.`,
        );
        continue;
      }

      let cwd: string | undefined;
      if (a.cwd !== undefined) {
        if (typeof a.cwd !== 'string' || !a.cwd.trim()) {
          diagnostics.push(`actions.${id}: invalid "cwd".`);
          continue;
        }
        const safeCwd = resolveSafeRelativeSubdir(repoRoot, a.cwd, { allowMissing: false });
        if (!safeCwd.ok) {
          diagnostics.push(`actions.${id}: unsafe cwd — ${safeCwd.error}`);
          continue;
        }
        cwd = safeCwd.normalizedRel;
      }

      const params: WorkbenchActionParamSpec[] = [];
      const seenEnvKeys = new Set<string>();
      let paramsValid = true;
      if (a.params !== undefined) {
        if (!Array.isArray(a.params)) {
          diagnostics.push(`actions.${id}: "params" must be an array.`);
          continue;
        }
        for (let pi = 0; pi < Math.min(a.params.length, MAX_PARAMS_PER_ACTION); pi++) {
          const rp = a.params[pi];
          if (!rp || typeof rp !== 'object' || Array.isArray(rp)) {
            diagnostics.push(`actions.${id}.params[${pi}]: expected object.`);
            paramsValid = false;
            continue;
          }
          const p = rp as Record<string, unknown>;
          const pid = typeof p.id === 'string' ? p.id.trim() : '';
          if (!PARAM_ID_RE.test(pid)) {
            diagnostics.push(`actions.${id}.params[${pi}]: invalid param id "${pid}".`);
            paramsValid = false;
            continue;
          }
          const envKey = `NEWVIEW_ACTION_PARAM_${pid.toUpperCase()}`;
          if (seenEnvKeys.has(envKey)) {
            diagnostics.push(`actions.${id}.params.${pid}: duplicate environment variable "${envKey}".`);
            paramsValid = false;
            continue;
          }
          const label = typeof p.label === 'string' && p.label.trim() ? p.label.trim().slice(0, 80) : pid;
          const required = p.required !== false;

          if (p.kind === 'artifact-file') {
            const rawDir = typeof p.dir === 'string' ? p.dir.trim() : '';
            const safeDir = resolveSafeRelativeSubdir(repoRoot, rawDir, { allowMissing: true });
            if (!safeDir.ok) {
              diagnostics.push(`actions.${id}.params.${pid}: invalid artifact dir — ${safeDir.error}`);
              paramsValid = false;
              continue;
            }
            const glob = typeof p.glob === 'string' && p.glob.trim() ? p.glob.trim() : '*';
            if (glob.includes('/') || glob.includes('\\') || UNSAFE_CMD_CONTROL_RE.test(glob)) {
              diagnostics.push(`actions.${id}.params.${pid}: glob must match a single filename segment.`);
              paramsValid = false;
              continue;
            }
            if (typeof p.pattern === 'string' && p.pattern.trim()) {
              const patCheck = validateGuideNamingPattern(p.pattern.trim());
              if (!patCheck.ok) {
                diagnostics.push(`actions.${id}.params.${pid}: unsafe pattern — ${patCheck.message}`);
                paramsValid = false;
                continue;
              }
            }
            seenEnvKeys.add(envKey);
            params.push({
              id: pid,
              envKey,
              label,
              kind: 'artifact-file',
              dir: safeDir.normalizedRel,
              glob,
              required,
            });
          } else if (p.kind === 'enum') {
            if (!Array.isArray(p.options) || p.options.length === 0) {
              diagnostics.push(`actions.${id}.params.${pid}: enum requires non-empty "options".`);
              paramsValid = false;
              continue;
            }
            const opts = p.options
              .filter((o): o is string => typeof o === 'string' && o.length > 0 && o.length <= 128 && !UNSAFE_CMD_CONTROL_RE.test(o));
            if (opts.length === 0) {
              diagnostics.push(`actions.${id}.params.${pid}: enum has no valid string options.`);
              paramsValid = false;
              continue;
            }
            seenEnvKeys.add(envKey);
            params.push({
              id: pid,
              envKey,
              label,
              kind: 'enum',
              options: [...new Set(opts)].slice(0, 50),
              required,
            });
          } else {
            diagnostics.push(`actions.${id}.params.${pid}: unsupported param kind "${String(p.kind)}".`);
            paramsValid = false;
          }
        }
      }
      if (!paramsValid) continue;

      seenIds.add(id);
      actions.push({
        id,
        label: typeof a.label === 'string' && a.label.trim() ? a.label.trim().slice(0, 100) : id,
        ...(typeof a.description === 'string' && a.description.trim()
          ? { description: a.description.trim().slice(0, 300) }
          : {}),
        group: typeof a.group === 'string' && a.group.trim() ? a.group.trim().slice(0, 60) : 'Repository',
        run,
        ...(cwd ? { cwd } : {}),
        source: 'workbench',
        params,
        allowAutoRestart: a.allowAutoRestart === true,
        refreshArtifactsAfter: a.refreshArtifactsAfter === true,
      });
    }

    return {
      ...(title ? { title } : {}),
      sourcePath: '.newview/workbench.yaml',
      actions,
      diagnostics,
      definitionDigest,
    };
  }

  // Fallback: surface plain `repository.commands` from `.newview/config.yaml` automatically
  const cfgFile = readConfinedTextSmall(repoRoot, '.newview/config.yaml');
  if (!cfgFile.ok) {
    return { actions: [], diagnostics: [], definitionDigest: '' };
  }
  let loadedCfg: ConfigDoc;
  try {
    loadedCfg = loadV1<ConfigDoc>('config', cfgFile.text);
  } catch {
    return { actions: [], diagnostics: [], definitionDigest: '' };
  }
  if (!loadedCfg.repository?.commands) {
    return { actions: [], diagnostics: [], definitionDigest: '' };
  }
  const definitionDigest = `sha256:${createHash('sha256').update(cfgFile.text, 'utf8').digest('hex')}`;
  const actions: WorkbenchActionSpec[] = [];
  for (const [cmdId, spec] of Object.entries(loadedCfg.repository.commands)) {
    if (!ACTION_ID_RE.test(cmdId) || !spec?.run || UNSAFE_CMD_CONTROL_RE.test(spec.run)) continue;
    let cwd: string | undefined;
    if (spec.cwd) {
      const safeCwd = resolveSafeRelativeSubdir(repoRoot, spec.cwd, { allowMissing: false });
      if (!safeCwd.ok) continue;
      cwd = safeCwd.normalizedRel;
    }
    actions.push({
      id: cmdId,
      label: cmdId,
      group: 'Config commands',
      run: spec.run,
      ...(cwd ? { cwd } : {}),
      source: 'config',
      params: [],
      allowAutoRestart: false,
      refreshArtifactsAfter: false,
    });
  }
  return {
    sourcePath: '.newview/config.yaml',
    actions,
    diagnostics: [],
    definitionDigest,
  };
}

export function listConfinedArtifacts(
  repoRoot: string,
  param: WorkbenchActionParamSpec,
): LocalWorkbenchArtifactItem[] {
  if (param.kind !== 'artifact-file' || !param.dir) return [];
  const safeDir = resolveSafeRelativeSubdir(repoRoot, param.dir, { allowMissing: true });
  if (!safeDir.ok || !safeDir.exists) return [];

  const glob = param.glob || '*';
  let entries: string[];
  try {
    entries = readdirSync(safeDir.absDir);
  } catch {
    return [];
  }

  const rootReal = canonicalizeFsPath(realpathSync(repoRoot));
  const items: LocalWorkbenchArtifactItem[] = [];
  for (const name of entries) {
    if (!name || name.startsWith('.') || name.includes('/') || name.includes('\\')) continue;
    if (!matchGlob(name, [glob])) continue;
    const full = join(safeDir.absDir, name);
    try {
      const st = lstatSync(full);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      if (!isConfinedWithinRoot(rootReal, full)) continue;
      items.push({
        name,
        sizeBytes: st.size,
        mtimeMs: st.mtimeMs,
      });
    } catch {
      // skip unreadable file
    }
  }

  items.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
  return items.slice(0, MAX_ARTIFACTS_LISTED);
}

export function buildParamViewModels(
  repoRoot: string,
  params: WorkbenchActionParamSpec[],
): LocalWorkbenchParamViewModel[] {
  return params.map(p => ({
    id: p.id,
    label: p.label,
    kind: p.kind,
    ...(p.dir ? { dir: p.dir } : {}),
    ...(p.options ? { options: p.options } : {}),
    ...(p.kind === 'artifact-file' ? { artifacts: listConfinedArtifacts(repoRoot, p) } : {}),
    required: p.required,
  }));
}

export function validateAndHashArtifactParam(
  repoRoot: string,
  param: WorkbenchActionParamSpec,
  selectedName: string,
): { ok: true; absPath: string; sha256: string } | { ok: false; error: string } {
  if (param.kind !== 'artifact-file' || !param.dir) {
    return { ok: false, error: `Parameter "${param.id}" is not an artifact-file.` };
  }
  const name = selectedName.trim();
  if (!name || name.startsWith('.') || name.includes('/') || name.includes('\\') || name.includes('..') || UNSAFE_CMD_CONTROL_RE.test(name)) {
    return { ok: false, error: `Invalid artifact filename "${selectedName}".` };
  }
  if (!matchGlob(name, [param.glob || '*'])) {
    return { ok: false, error: `Artifact "${name}" does not match allowed pattern "${param.glob ?? '*'}".` };
  }
  const safeDir = resolveSafeRelativeSubdir(repoRoot, param.dir, { allowMissing: false });
  if (!safeDir.ok) {
    return { ok: false, error: safeDir.error };
  }
  const full = join(safeDir.absDir, name);
  if (!existsSync(full)) {
    return { ok: false, error: `Artifact "${name}" does not exist in "${param.dir}".` };
  }
  try {
    const st = lstatSync(full);
    if (st.isSymbolicLink() || !st.isFile()) {
      return { ok: false, error: `Artifact "${name}" must be a regular non-symlink file.` };
    }
    const rootReal = canonicalizeFsPath(realpathSync(repoRoot));
    if (!isConfinedWithinRoot(rootReal, full)) {
      return { ok: false, error: `Artifact "${name}" escapes repository root.` };
    }
  } catch {
    return { ok: false, error: `Failed to verify artifact "${name}".` };
  }
  const digest = sha256File(full);
  if (!digest) {
    return { ok: false, error: `Unable to hash artifact "${name}".` };
  }
  return { ok: true, absPath: realpathSync(full), sha256: digest };
}

/**
 * Computes whether a workbench action's definition file or any referenced script/manifest was
 * modified on the active branch or has uncommitted edits (skipping dirty probes in Restricted Mode
 * per `R165`/`N234`) plus a combined SHA-256 digest for TOCTOU verification before spawn.
 */
export function inspectWorkbenchActionRisk(
  repoRoot: string,
  action: WorkbenchActionSpec,
  options: { baseBranch: string; isTrusted: boolean; sourcePath?: string },
): WorkbenchActionRiskInfo {
  const refPaths = new Set<string>(extractReferencedPaths(action.run, action.cwd, repoRoot, undefined, true));
  if (options.sourcePath) refPaths.add(options.sourcePath);
  if (action.source === 'workbench') refPaths.add('.newview/workbench.yaml');

  const headTip = resolveHeadFast(repoRoot);
  const baseTip = isSafeGitRefInput(options.baseBranch)
    ? resolveRefFast(repoRoot, `refs/remotes/origin/${options.baseBranch}`) ??
      resolveRefFast(repoRoot, `refs/heads/${options.baseBranch}`) ??
      resolveRefFast(repoRoot, options.baseBranch) ??
      resolveCommit(repoRoot, `refs/remotes/origin/${options.baseBranch}`) ??
      resolveCommit(repoRoot, `refs/heads/${options.baseBranch}`) ??
      resolveCommit(repoRoot, options.baseBranch) ??
      null
    : null;

  const modifiedPaths = new Set<string>();
  let noBaseBranch = false;

  if (!baseTip || !headTip) {
    noBaseBranch = true;
  } else if (headTip !== baseTip) {
    const diffRes = gitTryText(repoRoot, [
      '--literal-pathspecs',
      'diff',
      '--name-only',
      '-z',
      '--end-of-options',
      `${baseTip}...${headTip}`,
    ]);
    if (diffRes.ok && diffRes.stdout) {
      const changed = new Set(diffRes.stdout.split('\0').filter(Boolean).map(p => p.replace(/\\/g, '/')));
      for (const rp of refPaths) {
        if (changed.has(rp)) modifiedPaths.add(rp);
      }
    }
  }

  // R165 / N234: NEVER probe working-tree dirty paths in Restricted Mode!
  if (options.isTrusted) {
    const dirty = getUncommittedDirtyPaths(repoRoot);
    if (!dirty.ok) {
      modifiedPaths.add('(unverified-worktree)');
    } else {
      for (const rp of refPaths) {
        if (dirty.paths.has(rp)) modifiedPaths.add(rp);
      }
    }
  }

  const hash = createHash('sha256');
  hash.update(`run:${action.run}\0cwd:${action.cwd ?? ''}\0`);
  for (const rp of [...refPaths].sort()) {
    const confined = resolveConfinedPath(repoRoot, rp);
    const fileHash = confined ? (sha256File(confined) ?? 'missing') : 'unconfined';
    hash.update(`${rp}=${fileHash}\0`);
  }

  return {
    modifiedOnBranch: noBaseBranch || modifiedPaths.size > 0,
    modifiedPaths: [...modifiedPaths].sort(),
    referencedDigest: `sha256:${hash.digest('hex')}`,
  };
}

const CLI_BUNDLE_RELATIVE_FILES = [
  'cli.js',
  'index.js',
  'newviewWorker.js',
  'hub-web/index.html',
  'hub-web/hub.js',
  'hub-web/hub.css',
] as const;

function listRuntimeChunkFiles(distDir: string): string[] {
  try {
    return readdirSync(distDir)
      .filter(name => /^chunk-[A-Za-z0-9_-]+\.js$/.test(name))
      .sort();
  } catch {
    return [];
  }
}

/**
 * Validates that a candidate CLI entry path (`.../dist/cli.js`) is a real non-symlink file inside
 * a genuine `@newview/cli` layout with all required Hub runtime/web assets, and computes a combined
 * SHA-256 digest across those bundle files (including shared flat runtime `chunk-*.js` modules,
 * excluding unshipped test helpers and build metafiles).
 */
export function computeCliBundleDigest(cliEntryPath: string): {
  ok: true;
  cliEntryRealPath: string;
  bundleDigest: string;
  cliJsSha256: string;
  indexJsSha256: string;
} | { ok: false; reason: string } {
  try {
    if (!cliEntryPath || !isAbsolute(cliEntryPath) || !existsSync(cliEntryPath)) {
      return { ok: false, reason: 'CLI entry path does not exist.' };
    }
    const entrySt = lstatSync(cliEntryPath);
    if (entrySt.isSymbolicLink() || !entrySt.isFile()) {
      return { ok: false, reason: 'CLI entry must be a regular non-symlink file.' };
    }
    const cliEntryRealPath = realpathSync(cliEntryPath);
    const distDir = dirname(cliEntryRealPath);
    const pkgDir = dirname(distDir);
    const pkgJsonPath = join(pkgDir, 'package.json');
    if (!existsSync(pkgJsonPath) || lstatSync(pkgJsonPath).isSymbolicLink()) {
      return { ok: false, reason: 'Missing non-symlink package.json adjacent to dist/.' };
    }
    const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as {
      name?: unknown;
      bin?: Record<string, unknown> | string;
    };
    if (pkg.name !== '@newview/cli') {
      return { ok: false, reason: `Expected @newview/cli package, found "${String(pkg.name)}".` };
    }
    const binNewview =
      typeof pkg.bin === 'string'
        ? pkg.bin
        : pkg.bin && typeof pkg.bin === 'object'
          ? pkg.bin.newview
          : undefined;
    if (typeof binNewview !== 'string' || !binNewview.replace(/^\.\//, '').endsWith('dist/cli.js')) {
      return { ok: false, reason: 'Package bin.newview does not target dist/cli.js.' };
    }

    const combined = createHash('sha256');
    let cliJsSha256 = '';
    let indexJsSha256 = '';
    const filesToHash = [...CLI_BUNDLE_RELATIVE_FILES, ...listRuntimeChunkFiles(distDir)];
    for (const rel of filesToHash) {
      const target = join(distDir, ...rel.split('/'));
      const digest = sha256File(target);
      if (!digest) {
        return { ok: false, reason: `Missing or symlinked CLI bundle asset: dist/${rel}` };
      }
      if (rel === 'cli.js') cliJsSha256 = digest;
      if (rel === 'index.js') indexJsSha256 = digest;
      combined.update(`${rel}=${digest}\n`);
    }

    return {
      ok: true,
      cliEntryRealPath,
      bundleDigest: `sha256:${combined.digest('hex')}`,
      cliJsSha256,
      indexJsSha256,
    };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Inspects whether `repoPath` is a genuine, non-symlink Newview CLI monorepo checkout capable of
 * running Action B ("Build & restart Hub from local repo build"), verifying confinement and
 * computing post-build SHA-256 digests of `packages/cli/dist/*`.
 */
export function inspectNewviewLocalBuildRepo(repoPath: string): NewviewLocalBuildInspection {
  try {
    if (!repoPath || !existsSync(repoPath) || lstatSync(repoPath).isSymbolicLink()) {
      return { isNewviewMonorepo: false, hasBuiltDist: false, reason: 'Repository path unavailable or symlink.' };
    }
    const safeCliDir = resolveSafeRelativeSubdir(repoPath, 'packages/cli', { allowMissing: false });
    if (!safeCliDir.ok) {
      return { isNewviewMonorepo: false, hasBuiltDist: false, reason: safeCliDir.error };
    }
    const pkgJsonPath = join(safeCliDir.absDir, 'package.json');
    if (!existsSync(pkgJsonPath) || lstatSync(pkgJsonPath).isSymbolicLink()) {
      return { isNewviewMonorepo: false, hasBuiltDist: false, reason: 'Missing packages/cli/package.json.' };
    }
    const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as {
      name?: unknown;
      bin?: Record<string, unknown> | string;
    };
    const binNewview =
      typeof pkg.bin === 'string'
        ? pkg.bin
        : pkg.bin && typeof pkg.bin === 'object'
          ? pkg.bin.newview
          : undefined;
    if (
      pkg.name !== '@newview/cli' ||
      typeof binNewview !== 'string' ||
      !binNewview.replace(/^\.\//, '').endsWith('dist/cli.js')
    ) {
      return { isNewviewMonorepo: false, hasBuiltDist: false, reason: 'Not a @newview/cli monorepo checkout.' };
    }

    const branch = resolveHeadBranchFast(repoPath) ?? undefined;
    const head = resolveHeadFast(repoPath);
    const shortSha = head ? head.slice(0, 7) : undefined;
    const cliEntryCandidate = join(safeCliDir.absDir, 'dist', 'cli.js');
    const distCheck = computeCliBundleDigest(cliEntryCandidate);

    if (!distCheck.ok) {
      return {
        isNewviewMonorepo: true,
        hasBuiltDist: false,
        ...(branch ? { branch } : {}),
        ...(shortSha ? { shortSha } : {}),
        reason: distCheck.reason,
      };
    }

    const rootReal = canonicalizeFsPath(realpathSync(repoPath));
    if (!isConfinedWithinRoot(rootReal, distCheck.cliEntryRealPath)) {
      return {
        isNewviewMonorepo: false,
        hasBuiltDist: false,
        reason: 'packages/cli/dist/cli.js escapes repository root.',
      };
    }

    return {
      isNewviewMonorepo: true,
      hasBuiltDist: true,
      cliEntryPath: distCheck.cliEntryRealPath,
      cliJsSha256: distCheck.cliJsSha256,
      indexJsSha256: distCheck.indexJsSha256,
      bundleDigest: distCheck.bundleDigest,
      ...(branch ? { branch } : {}),
      ...(shortSha ? { shortSha } : {}),
    };
  } catch (err) {
    return {
      isNewviewMonorepo: false,
      hasBuiltDist: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

export function getCliBundleMtimeSig(cliEntryPath: string): string {
  try {
    const distDir = dirname(realpathSync(cliEntryPath));
    const parts: string[] = [];
    for (const rel of [...CLI_BUNDLE_RELATIVE_FILES, ...listRuntimeChunkFiles(distDir)]) {
      const st = statSync(join(distDir, ...rel.split('/')));
      parts.push(`${rel}:${Math.trunc(st.mtimeMs)}:${st.size}`);
    }
    return parts.join('|');
  } catch {
    return '';
  }
}

export function formatRelativePathPosix(repoRoot: string, absPath: string): string {
  return relative(resolve(repoRoot), resolve(absPath)).replace(/\\/g, '/');
}
