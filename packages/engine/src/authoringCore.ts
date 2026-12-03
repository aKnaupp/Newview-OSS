import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  buildMinimalConfigYaml,
  computeAnchor,
  computeReachableSteps,
  deriveDefaultRepoId,
  ensureNewviewGitattributes,
  formatCompactYamlNode,
  gitBlobOid,
  loadV1,
  materializeLock,
  parseAndScanV1,
  patchYamlDocument,
  scanGuideSecrets,
  splitGitTextLines,
  stringifyCompactYaml,
  VALID_V1_ID_RE,
  validateNavigation,
  type ConfigDoc,
  type FileChangeKind,
  type FileRef,
  type GuideDoc,
  type RefTarget,
  type SymbolInfo,
} from '@newview/core';
import {
  buildDisableRepoDriversEnv,
  buildSafeGitEnv,
  computeHistogramHunksFromBytes,
  decodeStrictUtf8Text,
  getObjectFormat,
  gitTryText,
  hashWorkingBytesClean,
  hashWorkingFileClean,
  inspectRepoExternalDrivers,
  readBlobBytes,
  readStagedBlob,
  readTreeEntry,
  resolveCommit,
  resolveDefaultBranchRefs,
  resolveMergeBase,
  selectFromGit,
  type DiffFileEntry,
} from '@newview/git';

export interface AuthorSelectionInput {
  cwd: string;
  repoAlias: string;
  baseRef: string;
  headRef?: string;
  useWorktree?: boolean;
  /** Optional staged index scope when authoring from the staged diff editor. */
  draftScope?: 'worktree' | 'staged';
  /** R278: Authoritative role (`change` default, or `context` for unchanged callers/code). */
  role?: 'change' | 'context';
  /** R320: Exact Git blob OID when authoring directly from a verified Git snapshot (`newview-git://`). */
  sourceBlobOid?: string;
  /** Optional exact in-memory editor document text so dirty buffers match coordinates and anchor bytes (NV3-03). */
  documentText?: string;
  /** Optional exact raw document bytes (preserves UTF-8 BOM on clean files per NV3-03). */
  documentBytes?: Buffer;
  /** Preserve a leading UTF-8 BOM when encoding `documentText` (NV3-03). */
  preserveUtf8Bom?: boolean;
  /** Explicit revision displayed in the source editor (used to detect before-side revision mismatches per NV3-21). */
  sourceRevision?: string;
  /** Explicit before-side range confirmed by the author when a partial multi-line replacement hunk is ambiguous (NV3-02). */
  beforeRangeOverride?: [number, number] | null;
  /** Set false in Restricted Mode so Git clean filters are never executed on untrusted repos (NV3-24, R276). */
  allowCleanFilter?: boolean;
  /** Explicit per-repository external filter permission (D03). Defaults to false. */
  allowExternalFilters?: boolean;
  /** Select `before` for pure-deletion selections from base/diff editors, `after` for additions/edits (NV3-21). */
  selectionSide?: 'before' | 'after';
  path: string;
  firstLine: number;
  lastLine: number;
  symbol: SymbolInfo | null;
}

export interface AmbiguousPartialHunk {
  beforeRange: [number, number];
  afterRange: [number, number];
}

export interface AfterToBeforeMappingInspection {
  range: [number, number] | null;
  ambiguousPartialHunk?: AmbiguousPartialHunk;
  /** R272: Every ambiguous partial replacement hunk overlapped by the selection (not just the last one). */
  ambiguousPartialHunks: AmbiguousPartialHunk[];
  /** R272: All unambiguous before-side line numbers mapped outside ambiguous hunks (for union merging). */
  unambiguousBeforeLines: number[];
}

/**
 * Converts a 0-based VS Code editor selection into a 1-based inclusive line range (NV3-17).
 * When a multi-line selection ends at column 0 of the following line, that trailing line is excluded.
 */
export function normalizeEditorLineRange(
  startLineZero: number,
  endLineZero: number,
  endCharZero: number,
  totalLines?: number,
): [number, number] {
  const firstLine = Math.max(1, startLineZero + 1);
  let lastLine =
    endLineZero > startLineZero && endCharZero === 0
      ? endLineZero
      : endLineZero + 1;
  if (totalLines !== undefined && totalLines >= 1) {
    lastLine = Math.min(lastLine, totalLines);
  }
  return [firstLine, Math.max(firstLine, lastLine)];
}

/**
 * R274: Resolves the comparison base commit without silently falling back to the author's own HEAD.
 */
function resolveComparisonBaseCommit(cwd: string, baseRef: string): string {
  const headCommit = resolveCommit(cwd, 'HEAD');
  const explicit = resolveCommit(cwd, baseRef);
  if (explicit) return explicit;
  for (const fallback of resolveDefaultBranchRefs(cwd)) {
    const resolved = resolveCommit(cwd, fallback);
    if (resolved && (!headCommit || resolved !== headCommit)) {
      return resolved;
    }
  }
  throw new Error(
    `Unable to resolve a base revision distinct from HEAD for "${baseRef}". Configure "newview.baseBranch" to your target branch or commit before creating a guide.`,
  );
}

function assertConfinedWritePath(repoRoot: string, relPath: string): string | null {
  const norm = relPath.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!norm || norm.startsWith('/') || /^[A-Za-z]:/.test(norm)) return null;
  const parts = norm.split('/');
  if (parts.some(p => !p || p === '.' || p === '..')) return null;
  const realRoot = realpathSync(repoRoot);
  const abs = resolve(repoRoot, norm);
  const rel = relative(repoRoot, abs);
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || isAbsolute(rel)) return null;
  let cur = repoRoot;
  let deepestExisting = repoRoot;
  for (const part of parts) {
    cur = join(cur, part);
    if (existsSync(cur)) {
      const lst = lstatSync(cur);
      if (lst.isSymbolicLink()) return null;
      deepestExisting = cur;
    } else {
      break;
    }
  }
  const realExisting = realpathSync(deepestExisting);
  const realRel = relative(realRoot, realExisting);
  if (realRel === '..' || realRel.startsWith(`..${sep}`) || realRel.startsWith('../') || isAbsolute(realRel)) {
    return null;
  }
  return abs;
}

function writeConfinedAtomic(repoRoot: string, relPath: string, bytes: Buffer, overwrite: boolean): void {
  const abs = assertConfinedWritePath(repoRoot, relPath);
  if (!abs) {
    throw new Error(`Target path "${relPath}" resolves outside the repository or traverses a symbolic link.`);
  }
  mkdirSync(dirname(abs), { recursive: true });
  if (!assertConfinedWritePath(repoRoot, relPath)) {
    throw new Error(`Target path "${relPath}" resolves outside the repository or traverses a symbolic link.`);
  }
  const tmp = join(
    dirname(abs),
    `.newview-init-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`,
  );
  try {
    writeFileSync(tmp, bytes, { flag: 'wx' });
    if (overwrite) {
      renameSync(tmp, abs);
    } else {
      linkSync(tmp, abs);
    }
  } finally {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      // Best-effort cleanup
    }
  }
}

export interface InitializeRepositoryResult {
  configPath: string;
  projectId: string;
  alias: string;
  guidesDir: string;
  mode: 'code' | 'reviews';
  createdFiles: string[];
  updatedFiles: string[];
  lock?: { path: string; blob: string; pinned: boolean };
}

/**
 * Bootstraps `.newview/config.yaml` (and optional versioned policy lock + pin + `.gitattributes`)
 * inside a local Git repository without inspecting remotes (spec/v1/CONFIGURATION.md).
 */
export function initializeRepositoryWorkspace(options: {
  cwd: string;
  projectId: string;
  alias: string;
  guidesDir?: string;
  mode?: 'code' | 'reviews';
  withLock?: boolean;
  lockName?: string;
  overwrite?: boolean;
  skipGitattributes?: boolean;
}): InitializeRepositoryResult {
  const projectId = options.projectId.trim();
  const alias = options.alias.trim();
  const guidesDir = (options.guidesDir ?? '.newview/reviews').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  const mode = options.mode ?? 'code';
  const overwrite = options.overwrite === true;
  if (!VALID_V1_ID_RE.test(projectId)) {
    throw new Error(`Project ID "${options.projectId}" must match [A-Za-z0-9][A-Za-z0-9._-]*.`);
  }
  if (!VALID_V1_ID_RE.test(alias)) {
    throw new Error(`Repository alias "${options.alias}" must match [A-Za-z0-9][A-Za-z0-9._-]*.`);
  }

  const configPath = '.newview/config.yaml';
  const absConfig = assertConfinedWritePath(options.cwd, configPath);
  if (!absConfig) {
    throw new Error('Configuration path ".newview/config.yaml" resolves outside the repository or traverses a symbolic link.');
  }
  if (existsSync(absConfig) && !overwrite) {
    throw new Error('Repository .newview/config.yaml already exists.');
  }

  // Validate .gitattributes confinement & regular-file status upfront BEFORE writing config or lock
  let absGitattributes: string | null = null;
  let existingGitattributesBytes: Buffer | null = null;
  if (!options.skipGitattributes) {
    absGitattributes = assertConfinedWritePath(options.cwd, '.gitattributes');
    if (!absGitattributes) {
      throw new Error('Target path ".gitattributes" resolves outside the repository or traverses a symbolic link.');
    }
    if (existsSync(absGitattributes)) {
      const lst = lstatSync(absGitattributes);
      if (lst.isSymbolicLink() || !lst.isFile()) {
        throw new Error('Target path ".gitattributes" must be a regular file inside the repository.');
      }
      existingGitattributesBytes = readFileSync(absGitattributes);
    }
  }

  let configYaml = buildMinimalConfigYaml({ projectId, alias, guidesDir, mode });
  const createdFiles: string[] = [];
  const updatedFiles: string[] = [];
  let lockInfo: { path: string; blob: string; pinned: boolean } | undefined;

  if (options.withLock) {
    const rawStem =
      options.lockName?.trim() ||
      `${alias.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '') || 'repo'}-v1`;
    const stem = rawStem.endsWith('.yaml') ? rawStem.slice(0, -'.yaml'.length) : rawStem;
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(stem)) {
      throw new Error(`Lock name "${rawStem}" must match [a-z0-9][a-z0-9._-]{0,63}.`);
    }
    const lockRel = `.newview/locks/${stem}.yaml`;
    const parsed = loadV1<ConfigDoc>('config', configYaml);
    const mat = materializeLock(parsed, {
      source: { builtin: 'v1' },
      hashFormat: getObjectFormat(options.cwd),
    });
    loadV1('lock', mat.yaml);
    writeConfinedAtomic(options.cwd, lockRel, Buffer.from(mat.yaml, 'utf8'), overwrite);
    createdFiles.push(lockRel);
    configYaml = buildMinimalConfigYaml({
      projectId,
      alias,
      guidesDir,
      mode,
      policyLock: { lock: lockRel, blob: mat.blob },
    });
    lockInfo = { path: lockRel, blob: mat.blob, pinned: true };
  }

  writeConfinedAtomic(options.cwd, configPath, Buffer.from(configYaml, 'utf8'), overwrite);
  createdFiles.push(configPath);

  const absGuides = assertConfinedWritePath(options.cwd, guidesDir);
  if (absGuides) {
    mkdirSync(absGuides, { recursive: true });
  }

  if (!options.skipGitattributes && absGitattributes) {
    const merged = ensureNewviewGitattributes(existingGitattributesBytes);
    if (merged.changed) {
      writeConfinedAtomic(
        options.cwd,
        '.gitattributes',
        Buffer.from(merged.content, 'utf8'),
        existingGitattributesBytes !== null,
      );
      if (existingGitattributesBytes === null) {
        createdFiles.push('.gitattributes');
      } else {
        updatedFiles.push('.gitattributes');
      }
    }
  }

  return {
    configPath,
    projectId,
    alias,
    guidesDir,
    mode,
    createdFiles,
    updatedFiles,
    ...(lockInfo ? { lock: lockInfo } : {}),
  };
}

export { deriveDefaultRepoId };

/**
 * Emits a schema-valid v1 guide skeleton with `entry: overview` and a resolved comparison base (NV3-01, R274).
 */
export function createGuideSkeletonYaml(options: {
  cwd: string;
  id: string;
  title: string;
  purpose: string;
  baseRef: string;
  repoAlias?: string;
}): string {
  const id = options.id.trim();
  const title = options.title.trim();
  const purpose = options.purpose.trim();
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id)) {
    throw new Error(`Invalid guide ID "${options.id}". Use lowercase letters, digits, '.', '_', or '-'.`);
  }
  if (!title) {
    throw new Error('Walkthrough title must not be empty or whitespace-only.');
  }
  if (!purpose) {
    throw new Error('Walkthrough purpose must not be empty or whitespace-only.');
  }

  let repoAlias = options.repoAlias ?? 'default';
  let templatePin: { lock: string; blob: string } | undefined;
  const cfgPath = join(options.cwd, '.newview/config.yaml');
  if (existsSync(cfgPath)) {
    try {
      const cfg = loadV1<ConfigDoc>('config', readFileSync(cfgPath));
      repoAlias = options.repoAlias ?? cfg.repository.alias;
      templatePin = cfg.repository.policyLock;
    } catch {
      // Fallback
    }
  }
  const baseCommit = resolveComparisonBaseCommit(options.cwd, options.baseRef);
  const headCommit = resolveCommit(options.cwd, 'HEAD');
  let resolvedBase = baseCommit;
  if (headCommit) {
    const mbRes = resolveMergeBase(options.cwd, baseCommit, headCommit);
    if (mbRes.bases.length > 1) {
      throw new Error(
        `Multiple merge-bases found between "${options.baseRef}" and HEAD (${mbRes.bases.map(c => c.slice(0, 7)).join(', ')}). Specify an explicit base commit in "newview.baseBranch".`,
      );
    }
    if (mbRes.unique) {
      resolvedBase = mbRes.unique;
    }
  }

  const doc: GuideDoc = {
    schemaVersion: 1,
    id,
    changeId: id,
    repo: repoAlias,
    title,
    purpose,
    ...(templatePin ? { template: templatePin } : {}),
    comparison: { base: resolvedBase },
    entry: 'overview',
    steps: [
      {
        id: 'overview',
        title,
        body: purpose,
      },
    ],
  };
  const yaml = stringifyCompactYaml(doc);
  // NV3-01: Always validate emitted skeleton against v1 schema before returning!
  loadV1<GuideDoc>('guide', yaml);
  return yaml;
}

/**
 * R278: Checks whether an after-side selection `[firstLine, lastLine]` intersects at least one
 * net diff hunk between `baseBytes` and `afterBytes` (returns false for completely unchanged selections).
 */
export function selectionIntersectsNetDiff(
  cwd: string,
  baseBytes: Buffer,
  afterBytes: Buffer,
  firstLine: number,
  lastLine: number,
): boolean {
  if (baseBytes.equals(afterBytes)) return false;
  const hunks = computeHistogramHunksFromBytes(cwd, baseBytes, afterBytes);
  for (const h of hunks) {
    if (h.newCount > 0) {
      const hStart = h.newStart;
      const hEnd = h.newStart + h.newCount - 1;
      if (hStart <= lastLine && hEnd >= firstLine) return true;
    }
  }
  return false;
}

/**
 * Inspects how an after-side 1-based inclusive line selection maps back to its before-side range through
 * Git histogram diff hunks (NV3-02, R272). Collects ALL ambiguous partial replacement hunks AND all
 * unambiguous matched before lines so callers can merge user choices per hunk without dropping other hunks.
 */
export function inspectAfterToBeforeMapping(
  cwd: string,
  beforeBytes: Buffer,
  afterBytes: Buffer,
  afterFirst: number,
  afterLast: number,
): AfterToBeforeMappingInspection {
  const hunks = computeHistogramHunksFromBytes(cwd, beforeBytes, afterBytes);
  const beforeDec = decodeStrictUtf8Text(beforeBytes);
  if (!beforeDec.isText || !beforeDec.lines || beforeDec.lines.length === 0) {
    return { range: null, ambiguousPartialHunks: [], unambiguousBeforeLines: [] };
  }

  const matchedBeforeLines: number[] = [];
  const ambiguousPartialHunks: AmbiguousPartialHunk[] = [];

  for (const h of hunks) {
    const hNewStart = h.newCount > 0 ? h.newStart : h.newStart + 1;
    const hNewEnd = h.newCount > 0 ? h.newStart + h.newCount - 1 : h.newStart;
    if (h.newCount > 0 && hNewStart <= afterLast && hNewEnd >= afterFirst) {
      if (h.oldCount > 0) {
        const coversEntireNewHunk = afterFirst <= hNewStart && afterLast >= hNewEnd;
        const isOneToOne = h.oldCount === 1 && h.newCount === 1;
        if (coversEntireNewHunk || isOneToOne) {
          for (let ln = h.oldStart; ln < h.oldStart + h.oldCount; ln++) {
            matchedBeforeLines.push(ln);
          }
        } else {
          // NV3-02 & R272: Record EVERY ambiguous partial multi-line replacement hunk!
          ambiguousPartialHunks.push({
            beforeRange: [h.oldStart, h.oldStart + h.oldCount - 1],
            afterRange: [hNewStart, hNewEnd],
          });
        }
      }
    }
  }

  // Also map any unchanged lines inside [afterFirst, afterLast] back through hunk deltas
  for (let aLn = afterFirst; aLn <= afterLast; aLn++) {
    let insideHunk = false;
    let curDelta = 0;
    for (const h of hunks) {
      const hNewStart = h.newCount > 0 ? h.newStart : h.newStart + 1;
      const hNewEnd = h.newCount > 0 ? h.newStart + h.newCount - 1 : h.newStart;
      if (h.newCount > 0 && aLn >= hNewStart && aLn <= hNewEnd) {
        insideHunk = true;
        break;
      }
      if (hNewEnd < aLn || (h.newCount === 0 && h.newStart < aLn)) {
        curDelta += h.newCount - h.oldCount;
      }
    }
    if (!insideHunk) {
      const mapped = aLn - curDelta;
      if (mapped >= 1 && mapped <= beforeDec.lines.length) {
        matchedBeforeLines.push(mapped);
      }
    }
  }

  const unambiguousBeforeLines = [...new Set(matchedBeforeLines)].sort((a, b) => a - b);
  const firstAmbiguous = ambiguousPartialHunks[0];

  if (ambiguousPartialHunks.length > 0) {
    return {
      range: null,
      ambiguousPartialHunk: firstAmbiguous,
      ambiguousPartialHunks,
      unambiguousBeforeLines,
    };
  }
  if (unambiguousBeforeLines.length === 0) {
    return { range: null, ambiguousPartialHunks: [], unambiguousBeforeLines: [] };
  }
  return {
    range: [unambiguousBeforeLines[0], unambiguousBeforeLines[unambiguousBeforeLines.length - 1]],
    ambiguousPartialHunks: [],
    unambiguousBeforeLines,
  };
}

/**
 * Maps an after-side 1-based inclusive line selection back to its exact before-side range through
 * Git histogram diff hunks (NV3-02). Pure insertions and ambiguous partial multi-line replacement
 * selections return `null` instead of overclaiming removed lines.
 */
export function mapAfterRangeToBeforeRange(
  cwd: string,
  beforeBytes: Buffer,
  afterBytes: Buffer,
  afterFirst: number,
  afterLast: number,
): [number, number] | null {
  return inspectAfterToBeforeMapping(cwd, beforeBytes, afterBytes, afterFirst, afterLast).range;
}

/**
 * R277 / N222 / D03: Lightweight O(1)-blob rename source lookup via plumbing (`diff-index` / `diff-tree`
 * with `--raw --no-abbrev -M50% -l0 --ignore-submodules=none -z`), NEVER touching worktree attributes/filters
 * in Restricted Mode or when untrusted repo filters exist!
 */
function findRenameSourcePathFast(
  cwd: string,
  mergeBase: string,
  headCommit: string | null,
  afterPath: string,
  useWorktree: boolean,
  draftScope?: 'worktree' | 'staged',
  allowCleanFilter = true,
  allowExternalFilters = false,
): string | null {
  let args: string[];
  let envOverride: NodeJS.ProcessEnv | undefined;

  if (draftScope === 'staged') {
    args = ['--literal-pathspecs', 'diff-index', '--cached', '--raw', '--no-abbrev', '--ignore-submodules=none', '-M50%', '-l0', '-z', mergeBase];
  } else if (useWorktree || draftScope === 'worktree') {
    if (!allowCleanFilter) {
      // Restricted Mode (N222): strictly inspect staged index only, never worktree!
      args = ['--literal-pathspecs', 'diff-index', '--cached', '--raw', '--no-abbrev', '--ignore-submodules=none', '-M50%', '-l0', '-z', mergeBase];
    } else if (!allowExternalFilters) {
      const inspected = inspectRepoExternalDrivers(cwd);
      if (!inspected.ok || inspected.hasExternalCleanFilter) {
        // D03: repo defines external clean filters without explicit permission -> staged index only!
        args = ['--literal-pathspecs', 'diff-index', '--cached', '--raw', '--no-abbrev', '--ignore-submodules=none', '-M50%', '-l0', '-z', mergeBase];
      } else {
        const neutralized = buildDisableRepoDriversEnv(cwd, buildSafeGitEnv(), { keepExternalFilters: false });
        envOverride = neutralized.env;
        args = ['--literal-pathspecs', 'diff-index', '--raw', '--no-abbrev', '--ignore-submodules=none', '-M50%', '-l0', '-z', mergeBase];
      }
    } else {
      const neutralizedHooks = buildDisableRepoDriversEnv(cwd, buildSafeGitEnv(), { keepExternalFilters: true });
      envOverride = neutralizedHooks.env;
      args = ['--literal-pathspecs', 'diff-index', '--raw', '--no-abbrev', '--ignore-submodules=none', '-M50%', '-l0', '-z', mergeBase];
    }
  } else if (headCommit) {
    args = ['--literal-pathspecs', 'diff-tree', '-r', '--no-commit-id', '--raw', '--no-abbrev', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '-M50%', '-l0', '-z', mergeBase, headCommit];
  } else {
    return null;
  }

  const res = gitTryText(cwd, args, undefined, envOverride ? { envOverride } : undefined);
  if (!res.ok) return null;

  const tokens = res.stdout.split('\0');
  let i = 0;
  while (i < tokens.length) {
    const meta = tokens[i++];
    if (!meta || !meta.startsWith(':')) continue;
    const status = meta.split(/\s+/).pop() ?? '';
    if (status.startsWith('R') || status.startsWith('C')) {
      const oldPath = tokens[i++] ?? '';
      const newPath = tokens[i++] ?? '';
      if (status.startsWith('R') && newPath === afterPath && oldPath) {
        return oldPath;
      }
    } else {
      i++; // Skip single path token
    }
  }
  return null;
}

export function buildVerifiedTextRef(input: AuthorSelectionInput): Record<string, unknown> {
  const baseCommit = resolveCommit(input.cwd, input.baseRef);
  const headCommit = resolveCommit(input.cwd, input.headRef ?? 'HEAD');
  const mergeBase =
    baseCommit && headCommit ? (resolveMergeBase(input.cwd, baseCommit, headCommit).unique ?? baseCommit) : baseCommit;
  const allowClean = input.allowCleanFilter !== false;
  const allowExternalFilters = input.allowExternalFilters === true;
  // D03: When repo defines external clean filters without explicit permission, worktree clean prediction is unavailable
  const untrustedExternalFilters =
    allowClean &&
    !allowExternalFilters &&
    !input.sourceBlobOid &&
    input.draftScope !== 'staged' &&
    (input.useWorktree || input.draftScope === 'worktree' || input.documentBytes !== undefined || input.documentText !== undefined) &&
    (() => {
      const inspected = inspectRepoExternalDrivers(input.cwd);
      return !inspected.ok || inspected.hasExternalCleanFilter;
    })();
  const effectiveAllowWorktreeClean = allowClean && !untrustedExternalFilters;
  const format = getObjectFormat(input.cwd);
  const roleField = input.role === 'context' ? { role: 'context' as const } : {};

  // Support selecting deleted/before-side lines directly (NV3-02, NV3-21)
  if (input.selectionSide === 'before') {
    if (!mergeBase) {
      throw new Error(`Unable to resolve comparison base "${input.baseRef}" for before-side selection.`);
    }
    const baseEntry = readTreeEntry(input.cwd, mergeBase, input.path);
    const baseBytes = baseEntry ? readBlobBytes(input.cwd, baseEntry.oid) : null;
    if (!baseEntry || !baseBytes) {
      throw new Error(
        `Path "${input.path}" does not exist in guide comparison base ${mergeBase.slice(0, 7)}.`,
      );
    }

    // R320: When exact sourceBlobOid is supplied from a Git snapshot, verify OID directly without losing BOM!
    if (input.sourceBlobOid) {
      if (input.sourceBlobOid !== baseEntry.oid) {
        throw new Error(
          `Selected snapshot blob (${input.sourceBlobOid.slice(0, 7)}) for "${input.path}" differs from guide comparison base ${mergeBase.slice(0, 7)} (${baseEntry.oid.slice(0, 7)}).`,
        );
      }
    } else if (input.sourceRevision) {
      // NV3-21: Never silently substitute mergeBase when the SCM/snapshot editor displayed a DIFFERENT revision!
      const srcCommit = resolveCommit(input.cwd, input.sourceRevision);
      if (!srcCommit) {
        throw new Error(
          `Editor revision "${input.sourceRevision}" cannot be resolved and cannot be verified against comparison base ${mergeBase.slice(0, 7)}.`,
        );
      }
      if (srcCommit !== mergeBase) {
        const srcEntry = readTreeEntry(input.cwd, srcCommit, input.path);
        if (!srcEntry || srcEntry.oid !== baseEntry.oid) {
          throw new Error(
            `Selected editor displays "${input.path}" at revision ${input.sourceRevision} (${srcCommit.slice(0, 7)}), whose content differs from the guide comparison base (${mergeBase.slice(0, 7)}). Open the comparison base snapshot to anchor before-side lines.`,
          );
        }
      }
    }
    if (input.documentText !== undefined) {
      const baseDec = decodeStrictUtf8Text(baseBytes);
      const editorLines = splitGitTextLines(input.documentText);
      const baseLines = baseDec.lines ?? [];
      const selectedEditor = editorLines.slice(input.firstLine - 1, input.lastLine).map(l => l.replace(/\r?\n$/, ''));
      const selectedBase = baseLines.slice(input.firstLine - 1, input.lastLine).map(l => l.replace(/\r?\n$/, ''));
      if (
        selectedEditor.length !== selectedBase.length ||
        selectedEditor.some((line, idx) => line !== selectedBase[idx])
      ) {
        throw new Error(
          `Selected lines in "${input.path}" (${input.firstLine}-${input.lastLine}) do not match guide comparison base ${mergeBase.slice(0, 7)}.`,
        );
      }
    }

    const sel = selectFromGit({
      cwd: input.cwd,
      repo: input.repoAlias,
      revision: mergeBase,
      side: 'before',
      path: input.path,
      firstLine: input.firstLine,
      lastLine: input.lastLine,
      symbol: input.symbol,
    });
    return {
      ...roleField,
      path: input.path,
      symbol: input.symbol,
      before: {
        blob: sel.selection.blob,
        lines: sel.selection.lines,
        anchor: sel.selection.anchor,
      },
      after: null,
    };
  }

  // Compute exact after-side bytes, OID, and anchor from ONE consistent representation (NV3-03, R276, R320)
  let afterBytes: Buffer;
  let afterOid: string;
  if (input.sourceBlobOid) {
    // R320: Verified Git ODB blob (preserves exact bytes & BOM without re-encoding or invoking clean filters!)
    const blobBytes = readBlobBytes(input.cwd, input.sourceBlobOid);
    if (!blobBytes) {
      throw new Error(`Git blob ${input.sourceBlobOid} for "${input.path}" is unavailable locally.`);
    }
    afterBytes = blobBytes;
    afterOid = input.sourceBlobOid;
  } else if (input.draftScope === 'staged') {
    const staged = readStagedBlob(input.cwd, input.path);
    if (!staged) throw new Error(`Path "${input.path}" is not staged in the Git index.`);
    afterBytes = staged.bytes;
    afterOid = staged.oid;
  } else if (!effectiveAllowWorktreeClean && (input.useWorktree || input.draftScope === 'worktree' || input.documentBytes !== undefined || input.documentText !== undefined)) {
    // R276 / D03 (FRAGMENTS.md:11): In Restricted Mode or when repo defines external filters without explicit permission,
    // NEVER execute untrusted clean filters or forge OIDs by neutralizing legitimate repo filters!
    const staged = readStagedBlob(input.cwd, input.path);
    if (staged) {
      afterBytes = staged.bytes;
      afterOid = staged.oid;
    } else if (headCommit) {
      const te = readTreeEntry(input.cwd, headCommit, input.path);
      const bytes = te ? readBlobBytes(input.cwd, te.oid) : null;
      if (!te || !bytes) {
        throw new Error(
          untrustedExternalFilters
            ? `Worktree preview for "${input.path}" is unavailable because this repository defines external Git clean filters without explicit filter permission. Stage the file in Git or allow repository filters first.`
            : `Worktree preview for "${input.path}" is unavailable in Restricted Mode. Stage the file in Git or trust this workspace before anchoring unstaged worktree bytes.`,
        );
      }
      afterBytes = bytes;
      afterOid = te.oid;
    } else {
      throw new Error(
        untrustedExternalFilters
          ? `Worktree preview for "${input.path}" is unavailable because this repository defines external Git clean filters without explicit filter permission.`
          : `Worktree preview for "${input.path}" is unavailable in Restricted Mode. Stage the file in Git or trust this workspace.`,
      );
    }
  } else if (input.documentBytes !== undefined) {
    const clean = hashWorkingBytesClean(input.cwd, input.path, input.documentBytes, undefined, { allowExternalFilters });
    afterBytes = clean.bytes;
    afterOid = clean.oid;
  } else if (input.documentText !== undefined) {
    const encoded = Buffer.from(input.documentText, 'utf8');
    const hasBom = encoded.length >= 3 && encoded[0] === 0xef && encoded[1] === 0xbb && encoded[2] === 0xbf;
    const rawBuf =
      input.preserveUtf8Bom && !hasBom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), encoded]) : encoded;
    const clean = hashWorkingBytesClean(input.cwd, input.path, rawBuf, undefined, { allowExternalFilters });
    afterBytes = clean.bytes;
    afterOid = clean.oid;
  } else if (input.useWorktree) {
    const clean = hashWorkingFileClean(input.cwd, input.path, undefined, { allowExternalFilters });
    afterBytes = clean.bytes;
    afterOid = clean.oid;
  } else {
    const rev = headCommit ?? 'HEAD';
    const te = readTreeEntry(input.cwd, rev, input.path);
    const bytes = te ? readBlobBytes(input.cwd, te.oid) : null;
    if (!te || !bytes) throw new Error(`Path "${input.path}" not found at ${rev}.`);
    afterBytes = bytes;
    afterOid = te.oid;
  }

  const afterDec = decodeStrictUtf8Text(afterBytes);
  if (!afterDec.isText || !afterDec.lines) {
    throw new Error(`"${input.path}" is binary or invalid UTF-8`);
  }
  if (input.firstLine < 1 || input.lastLine < input.firstLine || input.lastLine > afterDec.lines.length) {
    throw new Error(
      `Line range ${input.firstLine}:${input.lastLine} exceeds file line count ${afterDec.lines.length}`,
    );
  }
  const afterAnchor = computeAnchor(afterDec.lines, input.firstLine, input.lastLine);
  const afterSide: Record<string, unknown> = {
    blob: afterOid,
    lines: [input.firstLine, input.lastLine],
    anchor: afterAnchor,
  };

  // Derive true before-side path and range via lightweight rename lookup (NV3-02, R277)
  let beforeSide: Record<string, unknown> | null = null;
  let beforePath = input.path;
  if (mergeBase) {
    let baseEntry = readTreeEntry(input.cwd, mergeBase, input.path);
    if (!baseEntry) {
      const renamedFrom = findRenameSourcePathFast(
        input.cwd,
        mergeBase,
        headCommit,
        input.path,
        Boolean(input.useWorktree),
        input.draftScope,
        allowClean,
        allowExternalFilters,
      );
      if (renamedFrom) {
        beforePath = renamedFrom;
        baseEntry = readTreeEntry(input.cwd, mergeBase, beforePath);
      }
    }

    if (baseEntry && baseEntry.type === 'blob') {
      const baseBytes = readBlobBytes(input.cwd, baseEntry.oid);
      const baseDec = baseBytes ? decodeStrictUtf8Text(baseBytes) : null;
      if (baseBytes && baseDec?.isText && baseDec.lines) {
        const mappedRange =
          input.beforeRangeOverride !== undefined
            ? input.beforeRangeOverride
            : mapAfterRangeToBeforeRange(input.cwd, baseBytes, afterBytes, input.firstLine, input.lastLine);
        if (mappedRange) {
          const [bFirst, bLast] = mappedRange;
          if (bFirst >= 1 && bLast >= bFirst && bLast <= baseDec.lines.length) {
            const anchor = computeAnchor(baseDec.lines, bFirst, bLast);
            beforeSide = {
              ...(beforePath !== input.path ? { path: beforePath } : {}),
              blob: baseEntry.oid,
              lines: [bFirst, bLast],
              anchor,
            };
          }
        }
      }
    }
  }

  if (beforeSide && beforePath !== input.path) {
    return {
      ...roleField,
      symbol: input.symbol,
      before: beforeSide,
      after: { path: input.path, ...afterSide },
    };
  }

  return {
    ...roleField,
    path: input.path,
    symbol: input.symbol,
    before: beforeSide,
    after: afterSide,
  };
}

/**
 * R280: Verifies whether `stepId` is reachable from the guide's `entry` after mutation.
 */
export function checkStepReachabilityInYaml(
  yamlSource: string,
  stepId: string,
): { reachable: boolean; unreachable: string[] } {
  const doc = loadV1<GuideDoc>('guide', yamlSource);
  const res = computeReachableSteps(doc);
  return { reachable: res.reachable.has(stepId), unreachable: res.unreachable };
}

function isStepTerminalOrRedirected(step: { outcome?: unknown; branch?: unknown; next?: unknown } | undefined): boolean {
  if (!step) return false;
  return Boolean(step.outcome || step.branch || step.next);
}

/**
 * Narrow comment-preserving YAML AST mutation adding one or more refs, optional prose/evidence,
 * and inserting new steps into an explicit flow while keeping them reachable (NV3-16, NV3-19, NV3-21, R264, R280, R283).
 */
export function appendSelectionToGuideYaml(
  source: string,
  options: {
    refId: string;
    refValue: Record<string, unknown>;
    stepId: string;
    createNewStep?: boolean;
    targetFlowId?: string;
    newStepTitle?: string;
    newStepBody?: string;
    proseBefore?: string;
    proseAfter?: string;
    evidenceCase?: { id: string; label: string; description?: string };
  },
): string {
  return patchYamlDocument(source, doc => {
    const compactRefNode = formatCompactYamlNode(doc, options.refValue);
    const existingRefs = doc.get('refs', true);
    if (!existingRefs) {
      const refsMap = doc.createNode({}) as unknown as { set: (k: string, v: unknown) => void; flow?: boolean };
      refsMap.flow = false;
      refsMap.set(options.refId, compactRefNode);
      doc.set('refs', refsMap);
    } else {
      doc.setIn(['refs', options.refId], compactRefNode);
    }

    if (options.evidenceCase) {
      const evObj = {
        id: options.evidenceCase.id,
        kind: 'test',
        label: options.evidenceCase.label,
        ref: options.refId,
        ...(options.evidenceCase.description ? { description: options.evidenceCase.description } : {}),
      };
      const compactEvNode = formatCompactYamlNode(doc, evObj);
      if (!doc.get('evidence', true)) {
        const seq = doc.createNode([]) as unknown as { add: (v: unknown) => void };
        seq.add(compactEvNode);
        doc.set('evidence', seq);
      } else {
        doc.addIn(['evidence'], compactEvNode);
      }
      const clsObj = { kind: 'test', ref: options.refId, test: options.evidenceCase.id };
      const compactClsNode = formatCompactYamlNode(doc, clsObj);
      if (!doc.get('classifications', true)) {
        const seq = doc.createNode([]) as unknown as { add: (v: unknown) => void };
        seq.add(compactClsNode);
        doc.set('classifications', seq);
      } else {
        doc.addIn(['classifications'], compactClsNode);
      }
    }

    const parsed = doc.toJS() as {
      id?: string;
      repo?: string;
      steps?: Array<{
        id: string;
        refs?: unknown[];
        content?: unknown[];
        evidence?: string[];
        outcome?: unknown;
        branch?: unknown;
        next?: unknown;
      }>;
      flows?: Array<{ id: string; steps?: unknown[]; sequence?: unknown[] }>;
    };
    const stepsList = parsed.steps ?? [];
    const idx = stepsList.findIndex(s => s.id === options.stepId);

    if (options.createNewStep && idx >= 0) {
      throw new Error(`Step ID "${options.stepId}" already exists in this guide. Choose a unique ID.`);
    }
    // R264: If caller explicitly targeted an existing step (`createNewStep === false`), never silently create a new one!
    if (options.createNewStep === false && idx < 0) {
      throw new Error(`Step "${options.stepId}" no longer exists in this guide. Refresh and retry.`);
    }

    if (idx >= 0) {
      if (options.evidenceCase) {
        const existingEv = doc.getIn(['steps', idx, 'evidence'], true);
        if (!existingEv) {
          doc.setIn(['steps', idx, 'evidence'], [options.evidenceCase.id]);
        } else {
          doc.addIn(['steps', idx, 'evidence'], options.evidenceCase.id);
        }
        return;
      }

      // Mutate YAML sequence AST nodes IN PLACE to preserve inline comments (NV3-19, R283)
      const contentNode = doc.getIn(['steps', idx, 'content'], true);
      const refsNode = doc.getIn(['steps', idx, 'refs'], true);

      if (contentNode) {
        if (options.proseBefore) doc.addIn(['steps', idx, 'content'], { text: options.proseBefore });
        doc.addIn(['steps', idx, 'content'], { ref: options.refId });
        if (options.proseAfter) doc.addIn(['steps', idx, 'content'], { text: options.proseAfter });
      } else if (options.proseBefore || options.proseAfter) {
        // NV3-19 & R283: Promote refs to interleaved content IN PLACE on the existing Pair so pair-level,
        // key-level, sequence-level, and item-level YAML comments AND map key ordering are all preserved!
        const stepMapNode = doc.getIn(['steps', idx], true) as unknown as {
          items?: Array<{
            key?: { value?: unknown; commentBefore?: string | null; comment?: string | null };
            value?: unknown;
            commentBefore?: string | null;
            comment?: string | null;
          }>;
        } | null;
        const refsPair = stepMapNode?.items?.find(p => p.key?.value === 'refs');
        const savedPairValueComment = (refsPair?.value as { comment?: string | null } | null)?.comment ?? null;

        const contentSeq = doc.createNode([]) as unknown as {
          commentBefore?: string | null;
          comment?: string | null;
          add: (node: unknown) => void;
        };
        const rawRefs = refsNode as unknown as {
          commentBefore?: string | null;
          comment?: string | null;
          items?: Array<{
            value?: unknown;
            comment?: string | null;
            commentBefore?: string | null;
            toJS?: (d: unknown) => unknown;
          }>;
        } | null;
        if (rawRefs?.commentBefore) {
          contentSeq.commentBefore = rawRefs.commentBefore;
        }
        if (savedPairValueComment) {
          contentSeq.comment = savedPairValueComment;
        }
        if (rawRefs && Array.isArray(rawRefs.items)) {
          for (const item of rawRefs.items) {
            const val = typeof item?.toJS === 'function' ? item.toJS(doc) : (item?.value ?? item);
            const mapNode = doc.createNode({ ref: val }) as unknown as {
              commentBefore?: string | null;
              comment?: string | null;
              items?: Array<{ value?: { comment?: string | null } }>;
            };
            if (item?.commentBefore) mapNode.commentBefore = item.commentBefore;
            if (item?.comment) {
              if (mapNode.items?.[0]?.value) {
                mapNode.items[0].value.comment = item.comment;
              } else {
                mapNode.comment = item.comment;
              }
            }
            contentSeq.add(mapNode);
          }
        } else {
          for (const r of stepsList[idx].refs ?? []) {
            contentSeq.add(doc.createNode({ ref: r }));
          }
        }
        if (options.proseBefore) contentSeq.add(doc.createNode({ text: options.proseBefore }));
        contentSeq.add(doc.createNode({ ref: options.refId }));
        if (options.proseAfter) contentSeq.add(doc.createNode({ text: options.proseAfter }));
        if (refsPair && refsPair.key) {
          refsPair.key.value = 'content';
          refsPair.value = contentSeq;
        } else {
          doc.deleteIn(['steps', idx, 'refs']);
          doc.setIn(['steps', idx, 'content'], contentSeq);
        }
      } else if (refsNode) {
        doc.addIn(['steps', idx, 'refs'], options.refId);
      } else {
        doc.setIn(['steps', idx, 'refs'], [options.refId]);
      }
    } else {
      const nextStep: Record<string, unknown> = {
        id: options.stepId,
        title: options.newStepTitle ?? options.stepId,
        ...(options.newStepBody ? { body: options.newStepBody } : {}),
      };
      if (options.evidenceCase) {
        nextStep.evidence = [options.evidenceCase.id];
      } else if (options.proseBefore || options.proseAfter) {
        const items: Array<Record<string, unknown>> = [];
        if (options.proseBefore) items.push({ text: options.proseBefore });
        items.push({ ref: options.refId });
        if (options.proseAfter) items.push({ text: options.proseAfter });
        nextStep.content = items;
      } else {
        nextStep.refs = [options.refId];
      }

      const flowsList = parsed.flows ?? [];
      const stepsSeqNode = doc.get('steps', true) as unknown as { items?: unknown[] } | null;

      // R280: When there are no explicit flows and the final step is terminal/branching/next,
      // insert the new step immediately BEFORE the terminal step so it stays reachable from entry!
      const lastTopStep = stepsList[stepsList.length - 1];
      if (
        flowsList.length === 0 &&
        stepsSeqNode?.items &&
        stepsList.length > 0 &&
        isStepTerminalOrRedirected(lastTopStep)
      ) {
        const insertIdx = stepsList.length - 1;
        stepsSeqNode.items.splice(insertIdx, 0, doc.createNode(nextStep));
        if (insertIdx === 0 && typeof doc.get('entry') === 'string' && doc.get('entry') === lastTopStep.id) {
          doc.set('entry', options.stepId);
        }
      } else if (!doc.get('steps', true)) {
        doc.set('steps', [nextStep]);
      } else {
        doc.addIn(['steps'], nextStep);
      }

      // Ensure guide has an entry when adding first step
      if (!doc.get('entry', true)) {
        doc.set('entry', options.stepId);
      }

      // Insert new step into chosen/first explicit flow so it is reachable & visible (NV3-16, R280)
      if (flowsList.length > 0) {
        let targetIdx = options.targetFlowId
          ? flowsList.findIndex(f => f.id === options.targetFlowId && Array.isArray(f.steps))
          : -1;
        if (targetIdx < 0 && !options.targetFlowId) {
          targetIdx = flowsList.findIndex(f => Array.isArray(f.steps));
        }
        if (targetIdx >= 0) {
          const targetFlowSteps = flowsList[targetIdx].steps ?? [];
          const lastFlowTarget = targetFlowSteps[targetFlowSteps.length - 1];
          const lastFlowStepId =
            typeof lastFlowTarget === 'string'
              ? lastFlowTarget
              : typeof lastFlowTarget === 'object' && lastFlowTarget !== null
                ? (lastFlowTarget as { step?: string }).step
                : undefined;
          const lastFlowStepObj = lastFlowStepId ? stepsList.find(s => s.id === lastFlowStepId) : undefined;
          const flowStepsSeq = doc.getIn(['flows', targetIdx, 'steps'], true) as unknown as { items?: unknown[] } | null;
          if (flowStepsSeq?.items && targetFlowSteps.length > 0 && isStepTerminalOrRedirected(lastFlowStepObj)) {
            const insertIdx = targetFlowSteps.length - 1;
            flowStepsSeq.items.splice(insertIdx, 0, doc.createNode(options.stepId));
            if (targetIdx === 0 && insertIdx === 0 && doc.get('entry') === lastFlowStepId) {
              doc.set('entry', options.stepId);
            }
          } else {
            doc.addIn(['flows', targetIdx, 'steps'], options.stepId);
          }
        } else {
          // NV3-16: Handle sequence-only explicit flows by targeting a local leaf member or appending a new leaf flow to the sequence!
          const seqIdx = options.targetFlowId
            ? flowsList.findIndex(f => f.id === options.targetFlowId && Array.isArray(f.sequence))
            : flowsList.findIndex(f => Array.isArray(f.sequence));
          if (seqIdx >= 0) {
            const seqMembers = flowsList[seqIdx].sequence ?? [];
            let leafIdx = -1;
            for (let m = seqMembers.length - 1; m >= 0; m--) {
              const member = seqMembers[m];
              const mId =
                typeof member === 'string'
                  ? member
                  : typeof member === 'object' &&
                      member !== null &&
                      (member as { repo?: string }).repo === parsed.repo &&
                      (member as { guide?: string }).guide === parsed.id
                    ? (member as { flow?: string }).flow
                    : undefined;
              if (mId) {
                const found = flowsList.findIndex(f => f.id === mId && Array.isArray(f.steps));
                if (found >= 0) {
                  leafIdx = found;
                  break;
                }
              }
            }
            if (leafIdx >= 0) {
              doc.addIn(['flows', leafIdx, 'steps'], options.stepId);
            } else {
              const existingIds = new Set(flowsList.map(f => f.id));
              let leafFlowId = `${options.stepId}-flow`;
              let suffix = 1;
              while (existingIds.has(leafFlowId)) {
                leafFlowId = `${options.stepId}-flow-${suffix++}`;
              }
              doc.addIn(['flows'], {
                id: leafFlowId,
                title: options.newStepTitle ?? options.stepId,
                steps: [options.stepId],
              });
              const seqEntry =
                parsed.repo && parsed.id
                  ? { repo: parsed.repo, guide: parsed.id, flow: leafFlowId }
                  : leafFlowId;
              doc.addIn(['flows', seqIdx, 'sequence'], seqEntry);
            }
          }
        }
      }
    }
  });
}

/**
 * Narrow comment-preserving YAML mutation adding a classification (`test-setup`, `comment`, `test-generated`).
 */
export function appendClassificationToGuideYaml(
  source: string,
  options: {
    refId: string;
    refValue: Record<string, unknown>;
    kind: 'test-setup' | 'comment' | 'test-generated';
    side?: 'before' | 'after';
  },
): string {
  return patchYamlDocument(source, doc => {
    const compactRefNode = formatCompactYamlNode(doc, options.refValue);
    const existingRefs = doc.get('refs', true);
    if (!existingRefs) {
      const refsMap = doc.createNode({}) as unknown as { set: (k: string, v: unknown) => void; flow?: boolean };
      refsMap.flow = false;
      refsMap.set(options.refId, compactRefNode);
      doc.set('refs', refsMap);
    } else {
      doc.setIn(['refs', options.refId], compactRefNode);
    }
    const mark = {
      kind: options.kind,
      ref: options.refId,
      ...(options.side ? { side: options.side } : {}),
    };
    const compactMark = formatCompactYamlNode(doc, mark);
    const existingCls = doc.get('classifications', true);
    if (!existingCls) {
      const seq = doc.createNode([]) as unknown as { add: (v: unknown) => void };
      seq.add(compactMark);
      doc.set('classifications', seq);
    } else {
      doc.addIn(['classifications'], compactMark);
    }
  });
}

function normalizeLocalRefTargetForGuide(guide: GuideDoc, target: RefTarget): RefTarget {
  if (typeof target === 'string') return target;
  if (target.repo === guide.repo && target.guide === guide.id) return target.ref;
  return target;
}

function refTargetEquals(guide: GuideDoc, a: RefTarget, b: RefTarget): boolean {
  const na = normalizeLocalRefTargetForGuide(guide, a);
  const nb = normalizeLocalRefTargetForGuide(guide, b);
  if (typeof na === 'string' && typeof nb === 'string') return na === nb;
  if (typeof na === 'object' && typeof nb === 'object') {
    return na.repo === nb.repo && na.guide === nb.guide && na.ref === nb.ref;
  }
  return false;
}

/**
 * Comment-preserving YAML mutation appending or idempotently updating a signal dismissal entry
 * in `guide.signals` (optionally also creating/updating `refs[refId]` when `refValue` is supplied).
 * Enforces Finding #09 (`parseAndScanV1` on guide + `scanGuideSecrets` on `reason`) before and after editing.
 */
export function appendSignalDismissalToGuideYaml(
  source: string,
  options: {
    id?: string;
    rule: string;
    ref: RefTarget;
    refValue?: Record<string, unknown>;
    reason: string;
    fingerprint: string;
  },
): { yaml: string; id: string } {
  const reason = options.reason.trim();
  if (!reason) {
    throw new Error('Dismissal reason must not be empty.');
  }
  const reasonSecrets = scanGuideSecrets(reason, { file: 'dismissal-reason', kind: 'guide' });
  if (reasonSecrets.length > 0) {
    throw new Error(`Dismissal reason matched secret rule "${reasonSecrets[0].rule}"; remove sensitive values before saving.`);
  }

  const pre = parseAndScanV1<GuideDoc>('guide', source, { file: 'guide.newview.yaml' });
  if (pre.secrets.length > 0) {
    throw new Error(`Guide contains potential secret (${pre.secrets[0].rule}); resolve before editing.`);
  }
  if (!pre.document) {
    throw new Error(pre.diagnostics[0]?.message ?? 'Guide YAML is invalid and cannot be patched.');
  }
  const guide = pre.document;
  const normalizedRef = normalizeLocalRefTargetForGuide(guide, options.ref);

  const existingSignals = guide.signals ?? [];
  const existingIdx = existingSignals.findIndex(
    s =>
      (options.id && s.id === options.id) ||
      (s.rule === options.rule && s.status === 'dismissed' && refTargetEquals(guide, s.ref, normalizedRef)),
  );

  let dismissalId = options.id?.trim() || (existingIdx >= 0 ? existingSignals[existingIdx].id : '');
  if (!dismissalId) {
    const baseRefLabel = typeof normalizedRef === 'string' ? normalizedRef : normalizedRef.ref;
    const rawSlug = `dismiss-${options.rule}-${baseRefLabel}`
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^[^a-z0-9]+/, '')
      .slice(0, 56);
    const baseId = rawSlug || 'dismiss-signal';
    const taken = new Set(existingSignals.map(s => s.id));
    dismissalId = baseId;
    let n = 2;
    while (taken.has(dismissalId)) {
      dismissalId = `${baseId}-${n++}`;
    }
  }
  if (!VALID_V1_ID_RE.test(dismissalId)) {
    throw new Error(`Dismissal ID "${dismissalId}" must match [A-Za-z0-9][A-Za-z0-9._-]*.`);
  }

  const entry = {
    id: dismissalId,
    rule: options.rule,
    ref: normalizedRef,
    status: 'dismissed' as const,
    reason,
    fingerprint: options.fingerprint,
  };

  const updated = patchYamlDocument(source, doc => {
    if (options.refValue && typeof normalizedRef === 'string') {
      const compactRefNode = formatCompactYamlNode(doc, options.refValue);
      const existingRefs = doc.get('refs', true);
      if (!existingRefs) {
        const refsMap = doc.createNode({}) as unknown as { set: (k: string, v: unknown) => void; flow?: boolean };
        refsMap.flow = false;
        refsMap.set(normalizedRef, compactRefNode);
        doc.set('refs', refsMap);
      } else {
        doc.setIn(['refs', normalizedRef], compactRefNode);
      }
    }

    const compactEntry = formatCompactYamlNode(doc, entry);
    const signalsNode = doc.get('signals', true);
    if (!signalsNode) {
      const seq = doc.createNode([]) as unknown as { add: (v: unknown) => void };
      seq.add(compactEntry);
      doc.set('signals', seq);
    } else if (existingIdx >= 0) {
      doc.setIn(['signals', existingIdx], compactEntry);
    } else {
      doc.addIn(['signals'], compactEntry);
    }
  });

  const post = parseAndScanV1<GuideDoc>('guide', updated, { file: 'guide.newview.yaml' });
  if (post.secrets.length > 0) {
    throw new Error(`Updated guide matched secret rule "${post.secrets[0].rule}"; write aborted.`);
  }
  if (!post.document) {
    throw new Error(`Updated guide failed schema validation: ${post.diagnostics[0]?.message ?? 'invalid YAML'}`);
  }
  return { yaml: updated, id: dismissalId };
}

/**
 * Comment-preserving YAML mutation appending or idempotently updating a manual exclusion entry
 * in `guide.exclusions`, enforcing Finding #09 (`parseAndScanV1` + `scanGuideSecrets`) before and after editing.
 */
export function appendManualExclusionToGuideYaml(
  source: string,
  options: {
    ref: string;
    rule: string;
    reason: string;
    fingerprint: string;
  },
): string {
  const reason = options.reason.trim();
  if (!reason) {
    throw new Error('Exclusion reason must not be empty.');
  }
  const reasonSecrets = scanGuideSecrets(reason, { file: 'exclusion-reason', kind: 'guide' });
  if (reasonSecrets.length > 0) {
    throw new Error(`Exclusion reason matched secret rule "${reasonSecrets[0].rule}"; remove sensitive values before saving.`);
  }

  const pre = parseAndScanV1<GuideDoc>('guide', source, { file: 'guide.newview.yaml' });
  if (pre.secrets.length > 0) {
    throw new Error(`Guide contains potential secret (${pre.secrets[0].rule}); resolve before editing.`);
  }
  if (!pre.document) {
    throw new Error(pre.diagnostics[0]?.message ?? 'Guide YAML is invalid and cannot be patched.');
  }
  const existingExclusions = pre.document.exclusions ?? [];
  const existingIdx = existingExclusions.findIndex(e => e.ref === options.ref && e.rule === options.rule);

  const entry = {
    ref: options.ref,
    rule: options.rule,
    reason,
    fingerprint: options.fingerprint,
  };

  const updated = patchYamlDocument(source, doc => {
    const compactEntry = formatCompactYamlNode(doc, entry);
    const exclNode = doc.get('exclusions', true);
    if (!exclNode) {
      const seq = doc.createNode([]) as unknown as { add: (v: unknown) => void };
      seq.add(compactEntry);
      doc.set('exclusions', seq);
    } else if (existingIdx >= 0) {
      doc.setIn(['exclusions', existingIdx], compactEntry);
    } else {
      doc.addIn(['exclusions'], compactEntry);
    }
  });

  const post = parseAndScanV1<GuideDoc>('guide', updated, { file: 'guide.newview.yaml' });
  if (post.secrets.length > 0) {
    throw new Error(`Updated guide matched secret rule "${post.secrets[0].rule}"; write aborted.`);
  }
  if (!post.document) {
    throw new Error(`Updated guide failed schema validation: ${post.diagnostics[0]?.message ?? 'invalid YAML'}`);
  }
  return updated;
}

const ANCHORABLE_FILE_EVENTS = new Set<FileChangeKind>([
  'rename',
  'mode',
  'binary',
  'empty',
  'symlink',
  'submodule',
  'typechange',
  'content',
]);

/**
 * Constructs an exact schema-valid v1 `FileRef` from a host-verified `DiffFileEntry` and specific
 * whole-file event kind. Supports all 8 anchorable v1 file events and explicitly rejects `non-utf8`.
 */
export function buildVerifiedFileEventRef(diffEntry: DiffFileEntry, event: string): FileRef {
  if (diffEntry.nonUtf8Path || event === 'non-utf8') {
    throw new Error('Non-UTF-8 file paths cannot be anchored in v1 guides; rename the path to valid UTF-8 first.');
  }
  if (!ANCHORABLE_FILE_EVENTS.has(event as FileChangeKind)) {
    throw new Error(`Unsupported whole-file event "${event}".`);
  }
  return {
    kind: 'file',
    change: event as FileChangeKind,
    before: diffEntry.before
      ? {
          path: diffEntry.before.path,
          mode: diffEntry.before.mode,
          object: diffEntry.before.object,
        }
      : null,
    after: diffEntry.after
      ? {
          path: diffEntry.after.path,
          mode: diffEntry.after.mode,
          object: diffEntry.after.object,
        }
      : null,
  };
}

interface CommentableYamlNode {
  commentBefore?: string | null;
  comment?: string | null;
}

/**
 * R283: Swaps two items in a YAML sequence while keeping any leading comment attached to index 0
 * traveling with its original item instead of sticking to slot 0.
 */
function swapSequenceItemsPreservingComments(
  seqNode: { commentBefore?: string | null; items?: unknown[] },
  cur: number,
  next: number,
): void {
  if (!seqNode.items) return;
  const itemA = seqNode.items[cur] as CommentableYamlNode | undefined;
  const itemB = seqNode.items[next] as CommentableYamlNode | undefined;
  // When index 0 has its leading comment attached on `seqNode.commentBefore` by the YAML parser,
  // migrate it onto items[0] before swapping so the comment moves with the original first item!
  if ((cur === 0 || next === 0) && seqNode.commentBefore && seqNode.items[0]) {
    const first = seqNode.items[0] as CommentableYamlNode;
    first.commentBefore = first.commentBefore
      ? `${seqNode.commentBefore}\n${first.commentBefore}`
      : seqNode.commentBefore;
    seqNode.commentBefore = null;
  }
  seqNode.items[cur] = itemB;
  seqNode.items[next] = itemA;
}

/**
 * Reorders a step up or down within `steps` (or within a specific explicit flow's `steps` list),
 * preserving YAML comments via in-place AST sequence swap, maintaining the `entry` invariant,
 * and validating the resulting navigation graph (NV3-21, R282, R283).
 */
export function reorderGuideStepsYaml(
  source: string,
  options: { stepId: string; direction: 'up' | 'down'; flowId?: string },
): string {
  let prevUnreachableCount = 0;
  try {
    const beforeDoc = loadV1<GuideDoc>('guide', source);
    prevUnreachableCount = computeReachableSteps(beforeDoc).unreachable.length;
  } catch {
    // Allow reordering valid raw YAML if pre-check is skipped
  }

  const updated = patchYamlDocument(source, doc => {
    const parsed = doc.toJS() as {
      entry?: unknown;
      steps?: Array<{ id: string }>;
      flows?: Array<{ id: string; steps?: unknown[] }>;
    };
    const delta = options.direction === 'up' ? -1 : 1;
    if (options.flowId) {
      const fIdx = (parsed.flows ?? []).findIndex(f => f.id === options.flowId && Array.isArray(f.steps));
      if (fIdx < 0) throw new Error(`Flow "${options.flowId}" has no editable steps list.`);
      const flowSteps = parsed.flows![fIdx].steps ?? [];
      const cur = flowSteps.findIndex(
        item => item === options.stepId || (typeof item === 'object' && item !== null && (item as { step?: string }).step === options.stepId),
      );
      if (cur < 0) throw new Error(`Step "${options.stepId}" is not in flow "${options.flowId}".`);
      const next = cur + delta;
      if (next < 0 || next >= flowSteps.length) return;
      const seqNode = doc.getIn(['flows', fIdx, 'steps'], true) as unknown as {
        commentBefore?: string | null;
        items?: unknown[];
      } | null;
      if (seqNode?.items && seqNode.items.length === flowSteps.length) {
        swapSequenceItemsPreservingComments(seqNode, cur, next);
        // R282: Maintain entry invariant when swapping into/out of index 0 of the first flow!
        if (fIdx === 0 && (cur === 0 || next === 0) && typeof parsed.entry === 'string') {
          const updatedFirst = (doc.toJS() as { flows?: Array<{ steps?: unknown[] }> }).flows?.[0]?.steps?.[0];
          const newEntryId =
            typeof updatedFirst === 'string'
              ? updatedFirst
              : typeof updatedFirst === 'object' && updatedFirst !== null
                ? (updatedFirst as { step?: string }).step
                : undefined;
          if (newEntryId) {
            doc.set('entry', newEntryId);
          }
        }
      }
      return;
    }

    const stepsList = parsed.steps ?? [];
    const cur = stepsList.findIndex(s => s.id === options.stepId);
    if (cur < 0) throw new Error(`Step "${options.stepId}" not found in guide.`);
    const next = cur + delta;
    if (next < 0 || next >= stepsList.length) return;
    const stepsNode = doc.get('steps', true) as unknown as {
      commentBefore?: string | null;
      items?: unknown[];
    } | null;
    if (stepsNode?.items && stepsNode.items.length === stepsList.length) {
      swapSequenceItemsPreservingComments(stepsNode, cur, next);
      // R282: When no explicit flows exist and position 0 changes, keep `entry` aligned with steps[0]!
      if (!(parsed.flows && parsed.flows.length > 0) && (cur === 0 || next === 0) && typeof parsed.entry === 'string') {
        const updatedFirst = (doc.toJS() as { steps?: Array<{ id?: string }> }).steps?.[0]?.id;
        if (updatedFirst) {
          doc.set('entry', updatedFirst);
        }
      }
    }
  });

  // R282: Validate resulting guide semantics, navigation acyclicity, and reachability!
  const validated = loadV1<GuideDoc>('guide', updated);
  validateNavigation(validated);
  const afterReach = computeReachableSteps(validated);
  if (afterReach.unreachable.length > prevUnreachableCount) {
    throw new Error(
      `Reordering step "${options.stepId}" would make step(s) unreachable: ${afterReach.unreachable.join(', ')}. Adjust branch/outcome/next links first.`,
    );
  }

  return updated;
}

/**
 * Builds a whole-file ref using Git clean-filter bytes, repository object format (SHA-1 or SHA-256),
 * and true file mode (100644 / 100755 / 120000) instead of hardcoded SHA-1 & 100644 (NV3-18, NV3-24, R273, R276).
 */
export function buildWholeFileRef(
  cwd: string,
  baseRef: string,
  path: string,
  sourceMode: boolean | 'worktree' | 'staged' | 'head' = true,
  allowCleanFilter = true,
): Record<string, unknown> {
  const modeNormalized: 'worktree' | 'staged' | 'head' =
    sourceMode === true ? 'worktree' : sourceMode === false ? 'head' : sourceMode;

  const baseCommit = resolveCommit(cwd, baseRef);
  const headCommit = resolveCommit(cwd, 'HEAD');
  const mergeBase =
    baseCommit && headCommit ? (resolveMergeBase(cwd, baseCommit, headCommit).unique ?? baseCommit) : baseCommit;
  const format = getObjectFormat(cwd);

  const baseEntry = mergeBase ? readTreeEntry(cwd, mergeBase, path) : null;
  let afterSide: { path: string; mode: string; object: string } | null = null;
  const absPath = join(cwd, path);

  if (modeNormalized === 'staged') {
    // R273: Staged index mode reads directly from Git's index blob & mode (never worktree disk bytes!)
    const staged = readStagedBlob(cwd, path);
    if (staged) {
      afterSide = { path, mode: staged.mode, object: staged.oid };
    }
  } else if (modeNormalized === 'worktree') {
    // NV3-18: When inspecting worktree and file was deleted from disk, afterSide MUST be null (never fall back to HEAD!)
    if (existsSync(absPath)) {
      const st = lstatSync(absPath);
      const trackedMode =
        readStagedBlob(cwd, path)?.mode ??
        (headCommit ? readTreeEntry(cwd, headCommit, path)?.mode : undefined) ??
        baseEntry?.mode;
      const resolveRegularMode = (fsMode: number): '100644' | '100755' => {
        if (process.platform === 'win32') {
          return trackedMode === '100755' ? '100755' : '100644';
        }
        return (fsMode & 0o100) !== 0 ? '100755' : '100644';
      };

      if (st.isSymbolicLink()) {
        const targetBuf = Buffer.from(readlinkSync(absPath), 'utf8');
        afterSide = { path, mode: '120000', object: gitBlobOid(targetBuf, format) };
      } else if (allowCleanFilter) {
        const cleaned = hashWorkingFileClean(cwd, path);
        const mode = cleaned.mode === '120000' ? '120000' : resolveRegularMode(st.mode);
        afterSide = { path, mode, object: cleaned.oid };
      } else {
        // R276: In Restricted Mode, NEVER hash raw CRLF worktree bytes — fall back to staged/HEAD or error!
        const staged = readStagedBlob(cwd, path);
        if (staged) {
          afterSide = { path, mode: staged.mode, object: staged.oid };
        } else if (headCommit) {
          const headEntry = readTreeEntry(cwd, headCommit, path);
          if (headEntry) {
            afterSide = { path, mode: headEntry.mode, object: headEntry.oid };
          } else {
            throw new Error(
              `Worktree hashing for "${path}" is unavailable in Restricted Mode. Stage the file in Git or trust this workspace.`,
            );
          }
        } else {
          throw new Error(
            `Worktree hashing for "${path}" is unavailable in Restricted Mode. Stage the file in Git or trust this workspace.`,
          );
        }
      }
    }
  } else if (headCommit) {
    const headEntry = readTreeEntry(cwd, headCommit, path);
    if (headEntry) afterSide = { path, mode: headEntry.mode, object: headEntry.oid };
  }

  return {
    kind: 'file',
    change: 'content',
    before: baseEntry ? { path, mode: baseEntry.mode, object: baseEntry.oid } : null,
    after: afterSide,
  };
}

export { splitGitTextLines };
