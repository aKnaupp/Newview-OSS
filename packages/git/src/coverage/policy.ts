import { existsSync } from 'node:fs';
import {
  digestLines,
  expandRef,
  extractProjectSettingsFromLock,
  gitBlobOid,
  loadV1,
  normalizeGitRemote,
  projectSelectedRef,
  resolveClonePath,
  resolveEffectivePolicy,
  validateDocumentDiagnostics,
  type ClonesDoc,
  type ConfigDoc,
  type Diagnostic,
  type GuideDoc,
  type LockDoc,
  type PolicyRule,
  type ResolvedBlockInput,
  type TemplateDoc,
} from '@newview/core';
import {
  getObjectFormat,
  getRepoRemotes,
  hashWorkingFileClean,
  listTreePaths,
  readBlobBytes,
  readConfinedWorkingFile,
  readTreeEntry,
  resolveCommit,
  resolveMergeBase,
} from '../exec.js';
import { computeCommitDiff, computeDraftDiff, type ComputedDiff, type DiffFileEntry } from '../diff.js';
import { resolveFileRefInDiff, resolveTextSideInTarget } from '../relocate.js';

export interface ResolvedPolicySources {
  config?: ConfigDoc;
  lock?: LockDoc;
  lockPath?: string;
  lockBlobActual?: string;
  catalogId?: string;
  catalogRepositories?: ConfigDoc['project']['repositories'];
  catalogTemplates?: ConfigDoc['project']['templates'];
  /** Propagated `project.settings` from an imported `project.from` catalog (R102). */
  catalogSettings?: ConfigDoc['project']['settings'];
  teamTemplate?: TemplateDoc;
  lockSource: LockDoc['source'];
  sourceUnavailable?: string;
  guidesDir: string;
  repoAlias: string;
  diagnostics: Diagnostic[];
}

function findClonePathByAliasOrRemote(
  cwd: string,
  clones: ClonesDoc | null | undefined,
  projectId: string | undefined,
  selfAlias: string | undefined,
  repoAlias: string | undefined,
  remote: string | undefined,
): string | undefined {
  if (repoAlias && selfAlias && repoAlias === selfAlias) return cwd;
  if (repoAlias) {
    const direct = resolveClonePath(clones ?? null, projectId, repoAlias);
    if (direct && existsSync(direct)) return direct;
  }
  if (remote) {
    const wanted = normalizeGitRemote(remote);
    if (getRepoRemotes(cwd).some(r => normalizeGitRemote(r.url) === wanted)) {
      return cwd;
    }
    const candidateDirs = new Set<string>();
    if (projectId && clones?.projects?.[projectId]?.clones) {
      for (const p of Object.values(clones.projects[projectId].clones)) candidateDirs.add(p);
    }
    for (const proj of Object.values(clones?.projects ?? {})) {
      for (const p of Object.values(proj.clones ?? {})) candidateDirs.add(p);
    }
    for (const p of Object.values(clones?.clones ?? {})) candidateDirs.add(p);
    for (const dir of candidateDirs) {
      if (!dir || !existsSync(dir)) continue;
      if (getRepoRemotes(dir).some(r => normalizeGitRemote(r.url) === wanted)) {
        return dir;
      }
    }
  }
  return undefined;
}

/**
 * Unified policy source resolution shared across `check`, `policy inspect`, `policy verify`,
 * and `policy lock` (Finding #07 & #08). Supports pinned locks, inline catalogs with non-builtin
 * templates, imported catalogs via alias OR normalized remote URL, and fails explicitly on unreadable
 * lock blobs or escaping/dangling symlinks without silently substituting `builtin`.
 */
export function resolvePolicyFromRepo(options: {
  cwd: string;
  treeRef?: string;
  clones?: ClonesDoc | null;
  allowDisk?: boolean;
}): ResolvedPolicySources {
  const diagnostics: Diagnostic[] = [];
  let configBytes: Buffer | null = null;
  let commit: string | null = null;

  if (options.treeRef) {
    commit = resolveCommit(options.cwd, options.treeRef);
    if (!commit) {
      diagnostics.push({
        code: 'git.policy-ref-unavailable',
        severity: 'error',
        message: `Unable to resolve policy revision "${options.treeRef}".`,
      });
      return { guidesDir: '.newview/reviews', repoAlias: 'default', lockSource: { builtin: 'v1' }, diagnostics };
    }
    const cfgEntry = readTreeEntry(options.cwd, commit, '.newview/config.yaml');
    if (!cfgEntry) {
      return { guidesDir: '.newview/reviews', repoAlias: 'default', lockSource: { builtin: 'v1' }, diagnostics };
    }
    configBytes = readBlobBytes(options.cwd, cfgEntry.oid);
    if (!configBytes) {
      diagnostics.push({
        code: 'config.unavailable',
        severity: 'error',
        message: 'Unable to read .newview/config.yaml blob from target tree.',
        path: '.newview/config.yaml',
      });
      return { guidesDir: '.newview/reviews', repoAlias: 'default', lockSource: { builtin: 'v1' }, diagnostics };
    }
  } else if (options.allowDisk) {
    const confinedCfg = readConfinedWorkingFile(options.cwd, '.newview/config.yaml');
    if (!confinedCfg.ok) {
      if (confinedCfg.blocked) {
        diagnostics.push({
          code: 'config.unavailable',
          severity: 'error',
          message: confinedCfg.reason,
          path: '.newview/config.yaml',
        });
      }
      return { guidesDir: '.newview/reviews', repoAlias: 'default', lockSource: { builtin: 'v1' }, diagnostics };
    }
    configBytes = confinedCfg.bytes;
  } else {
    return { guidesDir: '.newview/reviews', repoAlias: 'default', lockSource: { builtin: 'v1' }, diagnostics };
  }

  const parsedCfg = validateDocumentDiagnostics('config', configBytes, '.newview/config.yaml');
  if (!parsedCfg.document) {
    diagnostics.push(...parsedCfg.diagnostics);
    return { guidesDir: '.newview/reviews', repoAlias: 'default', lockSource: { builtin: 'v1' }, diagnostics };
  }
  const config = parsedCfg.document as ConfigDoc;
  const guidesDir = config.repository.guidesDir ?? '.newview/reviews';
  const repoAlias = config.repository.alias;

  // 1. Read & verify pinned lock if declared
  let lock: LockDoc | undefined;
  let lockPath: string | undefined;
  let lockBlobActual: string | undefined;
  if (config.repository.policyLock) {
    const pin = config.repository.policyLock;
    lockPath = pin.lock;
    let lockBytes: Buffer | null = null;
    if (commit) {
      const lockEntry = readTreeEntry(options.cwd, commit, pin.lock);
      if (!lockEntry || (lockEntry.mode !== '100644' && lockEntry.mode !== '100755')) {
        diagnostics.push({
          code: 'policy.lock-missing',
          severity: 'error',
          message: `Pinned policy lock "${pin.lock}" is missing or not a regular file at ${commit}.`,
          path: pin.lock,
        });
      } else {
        lockBlobActual = lockEntry.oid;
        if (lockEntry.oid !== pin.blob) {
          diagnostics.push({
            code: 'policy.lock-mismatch',
            severity: 'error',
            message: `Pinned policy lock "${pin.lock}" blob ${lockEntry.oid} does not match config pin ${pin.blob}.`,
            path: pin.lock,
          });
        }
        lockBytes = readBlobBytes(options.cwd, lockEntry.oid);
        if (!lockBytes) {
          diagnostics.push({
            code: 'policy.lock-unavailable',
            severity: 'error',
            message: `Unable to read pinned policy lock blob ${lockEntry.oid} for "${pin.lock}".`,
            path: pin.lock,
          });
        }
      }
    } else if (options.allowDisk) {
      const confinedLock = readConfinedWorkingFile(options.cwd, pin.lock);
      if (!confinedLock.ok) {
        diagnostics.push({
          code: confinedLock.blocked ? 'policy.lock-unavailable' : 'policy.lock-missing',
          severity: 'error',
          message: confinedLock.blocked ? confinedLock.reason : `Pinned policy lock "${pin.lock}" does not exist.`,
          path: pin.lock,
        });
      } else {
        // R100 & N024: Hash lock file via Git clean conversion (honors core.autocrlf=true on Windows),
        // while also accepting raw disk bytes when the lock itself was committed with CRLF!
        const rawDiskBytes = confinedLock.bytes;
        const rawDiskOid = gitBlobOid(rawDiskBytes, getObjectFormat(options.cwd));
        try {
          const cleaned = hashWorkingFileClean(options.cwd, pin.lock, undefined, { allowExternalFilters: false });
          if (cleaned.oid === pin.blob || rawDiskOid !== pin.blob) {
            lockBytes = cleaned.bytes;
            lockBlobActual = cleaned.oid;
          } else {
            lockBytes = rawDiskBytes;
            lockBlobActual = rawDiskOid;
          }
        } catch {
          lockBytes = rawDiskBytes;
          lockBlobActual = rawDiskOid;
        }
        if (lockBlobActual !== pin.blob) {
          diagnostics.push({
            code: 'policy.lock-mismatch',
            severity: 'error',
            message: `Policy lock "${pin.lock}" blob ${lockBlobActual} does not match config pin ${pin.blob}.`,
            path: pin.lock,
          });
        }
      }
    }

    if (lockBytes) {
      const parsedLock = validateDocumentDiagnostics('lock', lockBytes, pin.lock);
      if (!parsedLock.document) {
        diagnostics.push(...parsedLock.diagnostics);
      } else {
        lock = parsedLock.document as LockDoc;
      }
    }
  }

  // 2. Resolve catalog (inline or project.from via alias/remote), propagating `project.settings` (R102)
  let catalogId = config.project.id;
  let catalogRepositories = config.project.repositories;
  let catalogTemplates = config.project.templates;
  let catalogSettings = config.project.settings;
  let sourceUnavailable: string | undefined;

  if (config.project.from) {
    const src = config.project.from;
    const catCwd = findClonePathByAliasOrRemote(
      options.cwd,
      options.clones,
      lock?.project.id,
      repoAlias,
      src.repo,
      src.remote,
    );
    if (!catCwd) {
      sourceUnavailable = `Imported project catalog (${src.repo ?? src.remote} @ ${src.revision}:${src.path}) is unavailable in local clones.`;
    } else {
      const te = readTreeEntry(catCwd, src.revision, src.path);
      const bytes = te ? readBlobBytes(catCwd, te.oid) : null;
      if (!bytes) {
        sourceUnavailable = `Catalog file "${src.path}" at revision ${src.revision} could not be read locally.`;
      } else {
        try {
          const parsedCat = loadV1<ConfigDoc>('config', bytes);
          catalogId = parsedCat.project.id;
          catalogRepositories = parsedCat.project.repositories;
          catalogTemplates = parsedCat.project.templates;
          catalogSettings = parsedCat.project.settings;
        } catch (err) {
          diagnostics.push({
            code: 'config.invalid',
            severity: 'error',
            message: `Imported project catalog "${src.path}" is invalid: ${(err as Error).message}`,
            path: '.newview/config.yaml',
          });
        }
      }
    }
  }

  // 3. Resolve declared defaultTemplate when present
  let teamTemplate: TemplateDoc | undefined;
  let lockSource: LockDoc['source'] = { builtin: 'v1' };
  const templateKey = config.repository.defaultTemplate;
  if (templateKey) {
    const tplRef = catalogTemplates?.[templateKey];
    if (!tplRef) {
      if (!sourceUnavailable) {
        sourceUnavailable = `Template "${templateKey}" is not declared in project.templates.`;
      }
    } else if (!tplRef.builtin) {
      lockSource = {
        ...(tplRef.remote ? { remote: tplRef.remote } : {}),
        ...(tplRef.repo ? { repo: tplRef.repo } : {}),
        revision: tplRef.revision!,
        path: tplRef.path!,
      };
      const srcCwd = findClonePathByAliasOrRemote(
        options.cwd,
        options.clones,
        catalogId ?? lock?.project.id,
        repoAlias,
        tplRef.repo,
        tplRef.remote,
      );
      if (!srcCwd || !tplRef.revision || !tplRef.path) {
        sourceUnavailable ??= `Pinned team template "${templateKey}" (${tplRef.repo ?? tplRef.remote} @ ${tplRef.revision}:${tplRef.path}) is unavailable in local clones.`;
      } else {
        const te = readTreeEntry(srcCwd, tplRef.revision, tplRef.path);
        const bytes = te ? readBlobBytes(srcCwd, te.oid) : null;
        if (!bytes) {
          sourceUnavailable ??= `Template blob "${tplRef.path}" at revision ${tplRef.revision} could not be read locally.`;
        } else {
          try {
            teamTemplate = loadV1<TemplateDoc>('template', bytes);
          } catch (err) {
            diagnostics.push({
              code: 'template.invalid',
              severity: 'error',
              message: `Pinned team template "${templateKey}" is invalid: ${(err as Error).message}`,
              path: tplRef.path,
            });
          }
        }
      }
    }
  }

  return {
    config,
    lock,
    lockPath,
    lockBlobActual,
    catalogId,
    catalogRepositories,
    catalogTemplates,
    catalogSettings,
    teamTemplate,
    lockSource,
    sourceUnavailable,
    guidesDir,
    repoAlias,
    diagnostics,
  };
}

export function readConfigAndPolicyFromTree(
  cwd: string,
  treeRef: string,
  clones?: ClonesDoc | null,
): ResolvedPolicySources {
  const resolved = resolvePolicyFromRepo({ cwd, treeRef, clones, allowDisk: false });
  if (resolved.config && !resolved.config.repository.policyLock) {
    if (resolved.config.project.from) {
      resolved.diagnostics.push({
        code: 'policy.lock-missing',
        severity: 'error',
        message: 'Configuration imports an external project catalog (project.from) without a pinned policyLock.',
        path: '.newview/config.yaml',
      });
    } else if (
      resolved.config.repository.defaultTemplate &&
      !resolved.teamTemplate &&
      !('builtin' in resolved.lockSource)
    ) {
      // Inline catalog selecting a non-builtin template without a lock: if the source is inaccessible,
      // never silently substitute builtin defaults!
      resolved.diagnostics.push({
        code: 'policy.lock-missing',
        severity: 'error',
        message: `Configuration selects non-builtin template "${resolved.config.repository.defaultTemplate}" without a pinned policyLock and its source could not be read locally.`,
        path: '.newview/config.yaml',
      });
    }
  }
  return resolved;
}

/**
 * Shared signal-dismissal permission check (spec/v1/CONFIGURATION.md#L153 & Finding #14).
 * Explicit `rule.allowDismissal` takes precedence; otherwise honor `allowDismissal: true` on the
 * team's own detector (for team rules) or merged detector (for repository-added rules).
 */
export function isSignalRuleDismissible(
  rule: PolicyRule,
  teamRuleIds: ReadonlySet<string>,
  policy: Pick<ReturnType<typeof resolveEffectivePolicy>, 'teamSignals' | 'resolvedSignals'>,
): boolean {
  const signalId = rule.when?.signal;
  if (!signalId) return false;
  if (rule.allowDismissal !== undefined) return rule.allowDismissal;
  return teamRuleIds.has(rule.id)
    ? policy.teamSignals[signalId]?.allowDismissal === true
    : policy.resolvedSignals[signalId]?.allowDismissal === true;
}

export interface TargetPolicyForCheckResult {
  policyTargetCommit?: string;
  targetPolicy?: ResolvedPolicySources;
  effectiveConfig?: ConfigDoc;
  effectiveLock?: LockDoc;
  effectiveTeamTemplate?: TemplateDoc;
  policy?: ReturnType<typeof resolveEffectivePolicy>;
  teamRuleIds: Set<string>;
  guidesDir: string;
  repoAlias: string;
  diagnostics: Diagnostic[];
}

/**
 * Shared target-tree policy resolver used by `runCheck`, `newview dismiss`, and Hub
 * `dismissSignalOccurrence` so target policy, `allowDismissal` precedence, and rule origins
 * are 100% identical across CLI and Hub.
 */
export function resolveTargetPolicyForCheck(options: {
  cwd: string;
  policyRef?: string;
  baseRef?: string;
  repoAlias?: string;
  clones?: ClonesDoc | null;
}): TargetPolicyForCheckResult {
  const diagnostics: Diagnostic[] = [];
  const policyTargetCommit = resolveCommit(options.cwd, options.policyRef ?? options.baseRef ?? 'main');
  if (!policyTargetCommit) {
    diagnostics.push({
      code: 'git.policy-ref-unavailable',
      severity: 'error',
      message: `Unable to resolve policy target "${options.policyRef ?? options.baseRef ?? 'main'}".`,
    });
    return {
      teamRuleIds: new Set<string>(),
      guidesDir: '.newview/reviews',
      repoAlias: options.repoAlias ?? 'default',
      diagnostics,
    };
  }

  const targetPolicy = readConfigAndPolicyFromTree(options.cwd, policyTargetCommit, options.clones);
  const effectiveConfig = targetPolicy.config;
  const effectiveLock = targetPolicy.lock;
  const effectiveTeamTemplate = effectiveLock
    ? ('builtin' in effectiveLock.source ? undefined : (effectiveLock.teamTemplate ?? effectiveLock.effective))
    : targetPolicy.teamTemplate;
  const guidesDir = targetPolicy.guidesDir;
  const repoAlias = options.repoAlias ?? targetPolicy.repoAlias;
  diagnostics.push(...targetPolicy.diagnostics);

  const resolvedCatalogSettings =
    targetPolicy.catalogSettings ??
    (effectiveConfig?.project.from && targetPolicy.sourceUnavailable && effectiveLock
      ? extractProjectSettingsFromLock(effectiveLock)
      : undefined);

  let policy: ReturnType<typeof resolveEffectivePolicy> | undefined;
  try {
    policy = effectiveConfig
      ? resolveEffectivePolicy(effectiveConfig, effectiveTeamTemplate, {
          catalogSettings: resolvedCatalogSettings,
        })
      : resolveEffectivePolicy({
          schemaVersion: 1,
          project: { id: repoAlias, repositories: { [repoAlias]: {} } },
          repository: { alias: repoAlias },
        });
  } catch (err) {
    diagnostics.push({
      code: 'policy.invalid',
      severity: 'error',
      message: (err as Error).message,
      repo: repoAlias,
      path: '.newview/config.yaml',
    });
  }

  return {
    policyTargetCommit,
    targetPolicy,
    effectiveConfig,
    effectiveLock,
    effectiveTeamTemplate,
    policy,
    teamRuleIds: new Set((effectiveTeamTemplate?.rules ?? []).map(r => r.id)),
    guidesDir,
    repoAlias,
    diagnostics,
  };
}

export interface ResolvedGuideRefForFingerprint {
  ok: boolean;
  refId: string;
  kind?: 'text' | 'file';
  projected?: ReturnType<typeof projectSelectedRef>;
  before?: { path: string; lines: [number, number]; digest?: string; occurrence?: number };
  after?: { path: string; lines: [number, number]; digest?: string; occurrence?: number };
  diagnostics: Diagnostic[];
}

/**
 * Resolves a single guide ref against the reviewed Git scope using the exact same rename maps,
 * draft clean-filter settings, and anchor relocation as `runCheck`, returning `projectSelectedRef(...)`
 * so `newview dismiss` and Hub `dismissSignalOccurrence` always emit exact matching fingerprints.
 */
export function resolveGuideRefForFingerprint(options: {
  cwd: string;
  repoAlias: string;
  guide: GuideDoc;
  refId: string;
  baseRef?: string;
  headRef?: string;
  draft?: 'staged' | 'worktree';
  allowCleanFilter?: boolean;
  allowExternalFilters?: boolean;
  precomputedDiff?: ComputedDiff;
}): ResolvedGuideRefForFingerprint {
  const diagnostics: Diagnostic[] = [];
  const rawRef = options.guide.refs?.[options.refId];
  if (!rawRef) {
    return {
      ok: false,
      refId: options.refId,
      diagnostics: [
        {
          code: 'ref.not-found',
          severity: 'error',
          message: `Reference "${options.refId}" does not exist in guide "${options.guide.id}".`,
          repo: options.repoAlias,
          guide: options.guide.id,
        },
      ],
    };
  }

  const expanded = expandRef(options.guide, rawRef);
  if (expanded.repo !== options.repoAlias) {
    return {
      ok: false,
      refId: options.refId,
      diagnostics: [
        {
          code: 'ref.external-unsupported',
          severity: 'error',
          message: `Reference "${options.refId}" belongs to external repository "${expanded.repo}", not "${options.repoAlias}".`,
          repo: options.repoAlias,
          guide: options.guide.id,
        },
      ],
    };
  }

  const baseCommit = resolveCommit(options.cwd, options.baseRef ?? options.guide.comparison.base);
  if (!baseCommit) {
    return {
      ok: false,
      refId: options.refId,
      diagnostics: [
        {
          code: 'git.base-unavailable',
          severity: 'error',
          message: `Unable to resolve base revision "${options.baseRef ?? options.guide.comparison.base}".`,
          repo: options.repoAlias,
        },
      ],
    };
  }

  let headCommit: string | undefined;
  let effectiveBaseCommit = baseCommit;
  let diff: ComputedDiff;
  if (options.draft) {
    const localHead = resolveCommit(options.cwd, 'HEAD');
    const mb = localHead ? resolveMergeBase(options.cwd, baseCommit, localHead) : { bases: [], unique: null };
    if (mb.bases.length > 1) {
      return {
        ok: false,
        refId: options.refId,
        diagnostics: [
          {
            code: 'git.ambiguous-merge-base',
            severity: 'error',
            message: `Multiple best merge bases (${mb.bases.length}) exist between ${baseCommit} and HEAD.`,
            repo: options.repoAlias,
          },
        ],
      };
    }
    effectiveBaseCommit = mb.unique ?? baseCommit;
    diff =
      options.precomputedDiff ??
      computeDraftDiff(options.cwd, options.repoAlias, effectiveBaseCommit, options.draft, {
        allowCleanFilter: options.allowCleanFilter,
        allowExternalFilters: options.allowExternalFilters,
      });
  } else {
    headCommit = resolveCommit(options.cwd, options.headRef ?? options.guide.comparison.head ?? 'HEAD') ?? undefined;
    if (!headCommit) {
      return {
        ok: false,
        refId: options.refId,
        diagnostics: [
          {
            code: 'git.head-unavailable',
            severity: 'error',
            message: `Unable to resolve head revision "${options.headRef ?? options.guide.comparison.head ?? 'HEAD'}".`,
            repo: options.repoAlias,
          },
        ],
      };
    }
    const mb = resolveMergeBase(options.cwd, baseCommit, headCommit);
    if (mb.bases.length !== 1) {
      return {
        ok: false,
        refId: options.refId,
        diagnostics: [
          {
            code: mb.bases.length === 0 ? 'git.no-merge-base' : 'git.ambiguous-merge-base',
            severity: 'error',
            message:
              mb.bases.length === 0
                ? `No common ancestor found between ${baseCommit} and ${headCommit}.`
                : `Multiple best merge bases (${mb.bases.length}) exist between ${baseCommit} and ${headCommit}.`,
            repo: options.repoAlias,
          },
        ],
      };
    }
    effectiveBaseCommit = mb.bases[0];
    diff =
      options.precomputedDiff ??
      computeCommitDiff(options.cwd, options.repoAlias, baseCommit, headCommit, {
        mergeBase: effectiveBaseCommit,
      });
  }

  const byAfterPath = new Map<string, DiffFileEntry>();
  const byBeforePath = new Map<string, DiffFileEntry>();
  const renamedFromBeforePath = new Map<string, DiffFileEntry>();
  const deletedInDraftPaths = new Set<string>();
  for (const f of diff.files) {
    if (f.nonUtf8Path) continue;
    if (f.after) byAfterPath.set(f.after.path, f);
    if (f.before) byBeforePath.set(f.before.path, f);
    if (f.before && f.after && f.before.path !== f.after.path && !f.renameAmbiguous) {
      renamedFromBeforePath.set(f.before.path, f);
    }
    if (!headCommit && f.before && !f.after) deletedInDraftPaths.add(f.before.path);
  }

  if (expanded.kind === 'file') {
    const baseTreeMap = !headCommit
      ? new Map(
          listTreePaths(options.cwd, effectiveBaseCommit)
            .filter(e => !deletedInDraftPaths.has(e.path))
            .map(e => [e.path, e]),
        )
      : null;
    const fres = resolveFileRefInDiff(options.cwd, expanded, diff.files, effectiveBaseCommit, headCommit, baseTreeMap);
    if (fres.status !== 'verified') {
      return {
        ok: false,
        refId: options.refId,
        kind: 'file',
        diagnostics: [
          {
            code: 'ref.unresolved',
            severity: 'error',
            message: `File reference "${options.refId}": ${fres.reason ?? fres.status}`,
            repo: options.repoAlias,
            guide: options.guide.id,
          },
        ],
      };
    }
    return {
      ok: true,
      refId: options.refId,
      kind: 'file',
      projected: projectSelectedRef(options.guide, options.refId, new Map()),
      diagnostics,
    };
  }

  const blobCache = new Map<string, Buffer | null>();
  for (const f of diff.files) {
    if (f.before?.bytes) blobCache.set(f.before.object, f.before.bytes);
    if (f.after?.bytes) blobCache.set(f.after.object, f.after.bytes);
  }

  let beforeRes: { path: string; lines: [number, number]; digest?: string; occurrence?: number } | undefined;
  let afterRes: { path: string; lines: [number, number]; digest?: string; occurrence?: number } | undefined;

  if (expanded.before) {
    const entry = byBeforePath.get(expanded.before.path);
    const targetOid =
      entry?.before?.object ?? readTreeEntry(options.cwd, effectiveBaseCommit, expanded.before.path)?.oid ?? null;
    const targetBytes = targetOid
      ? (entry?.before?.bytes ??
        (blobCache.has(targetOid) ? blobCache.get(targetOid)! : readBlobBytes(options.cwd, targetOid)))
      : null;
    const r = resolveTextSideInTarget(
      options.cwd,
      expanded.before,
      expanded.before.path,
      targetOid,
      targetBytes,
      blobCache,
    );
    if (r.status !== 'verified' || !r.lines) {
      return {
        ok: false,
        refId: options.refId,
        kind: 'text',
        diagnostics: [
          {
            code: `ref.${r.status}`,
            severity: 'error',
            message: `Reference "${options.refId}" (before): ${r.reason ?? r.status}`,
            repo: options.repoAlias,
            path: expanded.before.path,
            side: 'before',
            guide: options.guide.id,
          },
        ],
      };
    }
    beforeRes = {
      path: r.path,
      lines: r.lines,
      digest: r.selectedLines ? digestLines(r.selectedLines) : expanded.before.anchor?.digest,
      occurrence: r.occurrence ?? 1,
    };
  }

  if (expanded.after) {
    const resolvedPath = byAfterPath.has(expanded.after.path)
      ? expanded.after.path
      : (renamedFromBeforePath.get(expanded.after.path)?.after?.path ?? expanded.after.path);
    const entry = byAfterPath.get(resolvedPath);
    const targetOid =
      entry?.after?.object ??
      (headCommit
        ? readTreeEntry(options.cwd, headCommit, resolvedPath)?.oid
        : deletedInDraftPaths.has(resolvedPath)
          ? undefined
          : readTreeEntry(options.cwd, effectiveBaseCommit, resolvedPath)?.oid) ??
      null;
    const targetBytes = targetOid
      ? (entry?.after?.bytes ??
        (blobCache.has(targetOid) ? blobCache.get(targetOid)! : readBlobBytes(options.cwd, targetOid)))
      : null;
    const r = resolveTextSideInTarget(options.cwd, expanded.after, resolvedPath, targetOid, targetBytes, blobCache);
    if (r.status !== 'verified' || !r.lines) {
      return {
        ok: false,
        refId: options.refId,
        kind: 'text',
        diagnostics: [
          {
            code: `ref.${r.status}`,
            severity: 'error',
            message: `Reference "${options.refId}" (after): ${r.reason ?? r.status}`,
            repo: options.repoAlias,
            path: resolvedPath,
            side: 'after',
            guide: options.guide.id,
          },
        ],
      };
    }
    afterRes = {
      path: r.path,
      lines: r.lines,
      digest: r.selectedLines ? digestLines(r.selectedLines) : expanded.after.anchor?.digest,
      occurrence: r.occurrence ?? 1,
    };
  }

  const fpMap = new Map<string, ResolvedBlockInput>([
    [
      options.refId,
      {
        before: beforeRes?.digest
          ? { digest: beforeRes.digest, occurrence: beforeRes.occurrence ?? 1, path: beforeRes.path }
          : null,
        after: afterRes?.digest
          ? { digest: afterRes.digest, occurrence: afterRes.occurrence ?? 1, path: afterRes.path }
          : null,
      },
    ],
  ]);

  return {
    ok: true,
    refId: options.refId,
    kind: 'text',
    before: beforeRes,
    after: afterRes,
    projected: projectSelectedRef(options.guide, options.refId, fpMap),
    diagnostics,
  };
}
