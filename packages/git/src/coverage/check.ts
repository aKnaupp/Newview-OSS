import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import {
  computeExclusionFingerprint,
  computeReachableSteps,
  digestLines,
  expandRef,
  extractProjectSettingsFromLock,
  getBoundedCacheEntry,
  loadV1,
  matchGlob,
  parseAndScanV1,
  projectSelectedRef,
  resolveClonePath,
  resolveEffectivePolicy,
  setBoundedCacheEntry,
  validateGuideFilename,
  verifyLockConsistencyDetailed,
  type CheckData,
  type ClassificationSummary,
  type ClonesDoc,
  type ConfigDoc,
  type CoverageSummary,
  type Diagnostic,
  type ExclusionRule,
  type GuideDoc,
  type ManualExclusionSummary,
  type OwnerCheckSummary,
  type ParsedYamlResult,
  type ResolvedBlockInput,
  type UnexplainedSpan,
} from '@newview/core';
import {
  buildDisableRepoDriversEnv,
  buildSafeGitEnv,
  gitTryText,
  isBareGitRepo,
  isPartialCloneRepo,
  isSafeGitRefInput,
  listTreePaths,
  listTreePathsStrict,
  probeGitCapabilities,
  readBlobBytes,
  readBlobsBatch,
  readConfinedWorkingFile,
  readTreeEntry,
  resolveCommit,
  resolveMergeBase,
} from '../exec.js';
import { computeCommitDiff, computeDraftDiff, type ComputedDiff, type DiffFileEntry } from '../diff.js';
import { discoverLocalParticipantGuide, listGuidesRecursiveConfined } from '../discovery.js';
import { resolveLocalPlan } from '../localSetup.js';
import { resolveFileRefInDiff, resolveTextSideInTarget, type ResolutionStatus } from '../relocate.js';
import {
  buildUnexplainedFileEventSpan,
  ClassificationConflictTracker,
  escapeJsonPointerSeg,
  FileSideIntervals,
  LineIntervalSet,
  resolveGuidePointerLoc,
} from './intervals.js';
import { readConfigAndPolicyFromTree } from './policy.js';
import { evaluatePolicySignalsAndDismissals, type ResolvedLocalRef } from './signals.js';

export interface CheckOptions {
  cwd: string;
  env: 'local' | 'ci';
  baseRef?: string;
  headRef?: string;
  policyRef?: string;
  draft?: 'staged' | 'worktree';
  /** Set false in Restricted Mode so Git clean filters are never executed on untrusted worktrees (NV3-24). */
  allowCleanFilter?: boolean;
  /** Opt-in flag to allow executing repo-local external `filter.*.clean`/`process` commands (R136). */
  allowExternalFilters?: boolean;
  /** Suppress `comparison.stale` when inspecting an already-integrated historical commit (R356). */
  suppressComparisonStale?: boolean;
  guidePath?: string;
  /** Optional in-memory guide YAML bytes/text (used by Hub/editor so displayed buffer and coverage always match). */
  guideSource?: string;
  /** Optional already-validated & secret-free GuideDoc from `parseAndScanV1` so callers avoid re-parsing multi-MB guides (`R1-M1`). */
  preParsedGuide?: GuideDoc;
  /** Optional pre-parsed YAML AST & LineCounter paired with `preParsedGuide` so guide-line diagnostics avoid re-parsing (`R1-M1`). */
  preParsedAst?: { doc: ParsedYamlResult['doc']; lineCounter: ParsedYamlResult['lineCounter'] };
  /** Optional plain JSON-pointer -> line/column map (survives Worker IPC structured clone when `preParsedAst` cannot). */
  preParsedPointerLocations?: Record<string, { line?: number; column?: number }>;
  /** Optional precomputed diff for the reviewed scope so callers avoid recomputing commit/draft diffs (`R2-C1`). */
  precomputedDiff?: ComputedDiff;
  repoAlias?: string;
  clones?: ClonesDoc | null;
  /** Internal recursion guards for participant checks (R122). */
  _visitedGuides?: Set<string>;
  _resolvedRepos?: Set<string>;
}

export interface CheckOutcome {
  status: 'ok' | 'partial' | 'failed' | 'input-error';
  exitCode: 0 | 1 | 2;
  diagnostics: Diagnostic[];
  data?: CheckData;
}

const MAX_HISTORICAL_IDENTITY_CACHE = 8192;
const historicalGuideIdentityCache = new Map<string, { id?: string; repo?: string } | null>();

function extractGuideIdentityLightweight(bytes: Buffer): { id?: string; repo?: string } | null {
  const text = bytes.toString('utf8');
  const idMatch = /^(?:id)\s*:\s*["']?([^"'\r\n#]+?)["']?\s*(?:#.*)?$/m.exec(text);
  const repoMatch = /^(?:repo)\s*:\s*["']?([^"'\r\n#]+?)["']?\s*(?:#.*)?$/m.exec(text);
  const plainIdRe = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
  if (idMatch && repoMatch) {
    const idRaw = idMatch[1].trim();
    const repoRaw = repoMatch[1].trim();
    if (plainIdRe.test(idRaw) && plainIdRe.test(repoRaw)) {
      return { id: idRaw, repo: repoRaw };
    }
  }
  try {
    const doc = loadV1<GuideDoc>('guide', bytes);
    return { id: doc.id, repo: doc.repo };
  } catch {
    return null;
  }
}

function isShallowGitRepo(cwd: string): boolean {
  const probe = gitTryText(cwd, ['rev-parse', '--is-shallow-repository']);
  return probe.ok && probe.stdout.trim() === 'true';
}

export function runCheck(options: CheckOptions): CheckOutcome {
  const diagnostics: Diagnostic[] = [];

  if (options.env === 'ci' && options.draft) {
    return {
      status: 'input-error',
      exitCode: 2,
      diagnostics: [
        {
          code: 'cli.invalid-scope',
          severity: 'error',
          message: 'CI mode requires an authoritative commit comparison and cannot run on a local draft.',
        },
      ],
    };
  }

  const baseCommit = resolveCommit(options.cwd, options.baseRef ?? 'main');
  if (!baseCommit) {
    return {
      status: 'input-error',
      exitCode: 2,
      diagnostics: [
        {
          code: 'git.base-unavailable',
          severity: 'error',
          message: `Unable to resolve base revision "${options.baseRef ?? 'main'}".`,
        },
      ],
    };
  }

  // R157: Fail closed when a partial/promisor clone is inspected with an older Git lacking reliable GIT_NO_LAZY_FETCH
  if (isPartialCloneRepo(options.cwd) && !probeGitCapabilities().supportsNoLazyFetch) {
    return {
      status: 'input-error',
      exitCode: 2,
      diagnostics: [
        {
          code: 'git.unsupported',
          severity: 'error',
          message:
            'Installed Git version does not reliably support GIT_NO_LAZY_FETCH on partial/promisor clones (Git >= 2.45 required).',
        },
      ],
    };
  }

  let headCommit: string | undefined;
  let mergeBase: string | undefined;
  let effectiveBaseCommit = baseCommit;
  let diff: ComputedDiff;

  const policyTargetCommit = resolveCommit(options.cwd, options.policyRef ?? options.baseRef ?? 'main');
  if (!policyTargetCommit) {
    return {
      status: 'input-error',
      exitCode: 2,
      diagnostics: [
        {
          code: 'git.policy-ref-unavailable',
          severity: 'error',
          message: `Unable to resolve policy target "${options.policyRef ?? options.baseRef ?? 'main'}".`,
        },
      ],
    };
  }

  const targetPolicy = readConfigAndPolicyFromTree(options.cwd, policyTargetCommit, options.clones);
  const effectiveConfig = targetPolicy.config;
  const effectiveLock = targetPolicy.lock;
  const effectiveTeamTemplate = effectiveLock
    ? ('builtin' in effectiveLock.source ? undefined : (effectiveLock.teamTemplate ?? effectiveLock.effective))
    : targetPolicy.teamTemplate;
  let guidesDir = targetPolicy.guidesDir;
  let repoAlias = options.repoAlias ?? targetPolicy.repoAlias;
  diagnostics.push(...targetPolicy.diagnostics);

  if (options.draft) {
    const localHead = resolveCommit(options.cwd, 'HEAD');
    const mb = localHead ? resolveMergeBase(options.cwd, baseCommit, localHead) : { bases: [], unique: null };
    if (mb.bases.length > 1) {
      return {
        status: 'input-error',
        exitCode: 2,
        diagnostics: [
          {
            code: 'git.ambiguous-merge-base',
            severity: 'error',
            message: `Multiple best merge bases (${mb.bases.length}) exist between ${baseCommit} and HEAD; supply an unambiguous comparison base.`,
          },
        ],
      };
    }
    const effectiveBase = mb.unique ?? baseCommit;
    effectiveBaseCommit = effectiveBase;
    if (!effectiveConfig) {
      const draftCfgConf = readConfinedWorkingFile(options.cwd, '.newview/config.yaml');
      if (draftCfgConf.ok) {
        try {
          const draftCfg = loadV1<ConfigDoc>('config', draftCfgConf.bytes);
          guidesDir = draftCfg.repository.guidesDir ?? guidesDir;
          repoAlias = options.repoAlias ?? draftCfg.repository.alias;
        } catch {
          // Ignore; bootstrap uses frozen built-ins
        }
      }
    }
    diff =
      options.precomputedDiff ??
      computeDraftDiff(options.cwd, repoAlias, effectiveBase, options.draft, {
        allowCleanFilter: options.allowCleanFilter,
        allowExternalFilters: options.allowExternalFilters,
      });
    if (diff.filtersRequireApproval) {
      diagnostics.push({
        code: 'git.worktree-filters-untrusted',
        severity: 'warning',
        message:
          'Repository defines external Git clean/process filters; unstaged worktree edits are unavailable without explicit filter permission (--trust-filters in CLI or repository filter trust in VS Code). Showing staged index snapshot.',
        repo: repoAlias,
      });
    } else if (diff.unstagedUnavailable) {
      diagnostics.push({
        code: 'git.restricted-draft',
        severity: 'warning',
        message:
          'Workspace is not trusted; unstaged working-tree edits and Git clean filters were skipped. Showing staged index snapshot.',
        repo: repoAlias,
      });
    }
  } else {
    headCommit = resolveCommit(options.cwd, options.headRef ?? 'HEAD') ?? undefined;
    if (!headCommit) {
      return {
        status: 'input-error',
        exitCode: 2,
        diagnostics: [
          {
            code: 'git.head-unavailable',
            severity: 'error',
            message: `Unable to resolve head revision "${options.headRef ?? 'HEAD'}".`,
          },
        ],
      };
    }
    const mb = resolveMergeBase(options.cwd, baseCommit, headCommit);
    if (mb.bases.length === 0) {
      const shallowHint = isShallowGitRepo(options.cwd)
        ? ' This repository is a shallow clone; deepen history (e.g. "git fetch --unshallow" or CI "fetch-depth: 0") so a common ancestor is available.'
        : '';
      return {
        status: 'input-error',
        exitCode: 2,
        diagnostics: [
          {
            code: 'git.no-merge-base',
            severity: 'error',
            message: `No common ancestor found between ${baseCommit} and ${headCommit}.${shallowHint}`,
          },
        ],
      };
    }
    if (mb.bases.length > 1) {
      return {
        status: 'input-error',
        exitCode: 2,
        diagnostics: [
          {
            code: 'git.ambiguous-merge-base',
            severity: 'error',
            message: `Multiple best merge bases (${mb.bases.length}) exist between ${baseCommit} and ${headCommit}; supply an unambiguous comparison base.`,
          },
        ],
      };
    }
    mergeBase = mb.bases[0];
    effectiveBaseCommit = mergeBase;

    if (!effectiveConfig) {
      const headCfgEntry = readTreeEntry(options.cwd, headCommit, '.newview/config.yaml');
      if (headCfgEntry) {
        const headCfgBytes = readBlobBytes(options.cwd, headCfgEntry.oid);
        if (headCfgBytes) {
          try {
            const headCfg = loadV1<ConfigDoc>('config', headCfgBytes);
            guidesDir = headCfg.repository.guidesDir ?? guidesDir;
            repoAlias = options.repoAlias ?? headCfg.repository.alias;
          } catch {
            // Proposed config error will be reported below
          }
        }
      }
    }

    diff =
      options.precomputedDiff ??
      computeCommitDiff(options.cwd, repoAlias, baseCommit, headCommit, {
        mergeBase,
        policyRef: policyTargetCommit,
      });
  }

  let hasIncompleteDiff = false;
  for (const ub of diff.unreadableBlobs) {
    hasIncompleteDiff = true;
    diagnostics.push({
      code: 'git.unreadable-blob',
      severity: options.env === 'ci' ? 'error' : 'warning',
      message: `Unable to read ${ub.side} Git blob ${ub.oid} for "${ub.path}" locally; coverage cannot be established for this file.`,
      repo: repoAlias,
      path: ub.path,
      side: ub.side,
    });
  }

  if (headCommit) {
    const touchedPolicyFiles = diff.files.some(
      f =>
        f.after?.path === '.newview/config.yaml' ||
        f.before?.path === '.newview/config.yaml' ||
        Boolean(f.after?.path.startsWith('.newview/locks/')) ||
        Boolean(f.before?.path.startsWith('.newview/locks/')),
    );
    if (touchedPolicyFiles) {
      for (const f of diff.files) {
        if (f.before?.path.startsWith('.newview/locks/')) {
          if (!f.after) {
            diagnostics.push({
              code: 'policy.lock-removed',
              severity: 'error',
              message: `Existing policy lock "${f.before.path}" was deleted. Preserve immutable prior lock files.`,
              repo: repoAlias,
              path: f.before.path,
            });
          } else if (f.after.path !== f.before.path) {
            diagnostics.push({
              code: 'policy.lock-renamed',
              severity: 'error',
              message: `Existing policy lock "${f.before.path}" was renamed to "${f.after.path}". Create a new versioned lock file instead.`,
              repo: repoAlias,
              path: f.before.path,
            });
          } else if (f.before.object !== f.after.object) {
            diagnostics.push({
              code: 'policy.lock-overwritten',
              severity: 'error',
              message: `Policy lock "${f.after.path}" was modified in place. Create a new versioned lock file instead.`,
              repo: repoAlias,
              path: f.after.path,
            });
          }
        }
      }
      const proposed = readConfigAndPolicyFromTree(options.cwd, headCommit, options.clones);
      diagnostics.push(...proposed.diagnostics);
      if (proposed.config && proposed.lock) {
        if (proposed.sourceUnavailable) {
          diagnostics.push({
            code:
              proposed.config.project.from && !proposed.catalogTemplates
                ? 'policy.catalog-unverified'
                : 'policy.source-unverified',
            severity: 'warning',
            message: `${proposed.sourceUnavailable} Proposed lock consistency checked against committed snapshot only.`,
            repo: repoAlias,
            path: proposed.config.repository.policyLock?.lock ?? '.newview/config.yaml',
          });
        }
        const proposedCatalog =
          proposed.catalogId || proposed.catalogRepositories || proposed.catalogTemplates || proposed.catalogSettings
            ? {
                id: proposed.catalogId,
                repositories: proposed.catalogRepositories,
                templates: proposed.catalogTemplates,
                settings: proposed.catalogSettings,
              }
            : undefined;
        const proposedDefaultTpl = proposed.config.repository.defaultTemplate;
        const proposedHasTemplateMeta = Boolean(
          proposedDefaultTpl && proposed.catalogTemplates && Object.hasOwn(proposed.catalogTemplates, proposedDefaultTpl),
        );
        const proposedCheck = verifyLockConsistencyDetailed(proposed.config, proposed.lock, {
          sourceTemplate: proposed.teamTemplate,
          expectedSource: proposedHasTemplateMeta ? proposed.lockSource : undefined,
          strictSourceBinding: true,
          sourceUnavailable: Boolean(proposed.sourceUnavailable),
          catalog: proposedCatalog,
        });
        for (const warn of proposedCheck.warnings) {
          diagnostics.push({
            code: warn.code,
            severity: 'warning',
            message: warn.message,
            repo: repoAlias,
            path: proposed.config.repository.policyLock?.lock ?? '.newview/config.yaml',
          });
        }
        for (const err of proposedCheck.errors) {
          diagnostics.push({
            code: err.code,
            severity: 'error',
            message: err.message,
            repo: repoAlias,
            path: proposed.config.repository.policyLock?.lock ?? '.newview/config.yaml',
          });
        }
      }
      if (proposed.config) {
        const proposedTeamTemplate = proposed.lock
          ? ('builtin' in proposed.lock.source ? undefined : (proposed.lock.teamTemplate ?? proposed.lock.effective))
          : proposed.teamTemplate;
        const proposedCatalogSettings =
          proposed.catalogSettings ??
          (proposed.config.project.from && proposed.sourceUnavailable && proposed.lock
            ? extractProjectSettingsFromLock(proposed.lock)
            : undefined);
        try {
          resolveEffectivePolicy(proposed.config, proposedTeamTemplate, {
            catalogSettings: proposedCatalogSettings,
          });
        } catch (err) {
          diagnostics.push({
            code: 'policy.invalid',
            severity: 'error',
            message: `Proposed .newview/config.yaml fails policy resolution: ${(err as Error).message}`,
            repo: repoAlias,
            path: '.newview/config.yaml',
          });
        }
      }
    }
  }

  const guidesPrefix = guidesDir.endsWith('/') ? guidesDir : `${guidesDir}/`;
  const addedGuides = diff.files
    .filter(
      f =>
        f.before === null &&
        f.after !== null &&
        f.after.path.startsWith(guidesPrefix) &&
        f.after.path.endsWith('.newview.yaml'),
    )
    .map(f => f.after!.path);

  let activeGuidePath: string | undefined;
  let draftMultipleGuidesReported = false;
  if (options.draft) {
    if (!options.guidePath && addedGuides.length > 1) {
      draftMultipleGuidesReported = true;
      diagnostics.push({
        code: 'guide.multiple',
        severity: 'warning',
        message: `Multiple new guides found in ${options.draft} draft under "${guidesDir}": ${addedGuides.join(', ')}. Pass a guide path explicitly to select one.`,
        repo: repoAlias,
      });
    } else {
      activeGuidePath = options.guidePath ?? (addedGuides.length === 1 ? addedGuides[0] : undefined);
    }
  } else {
    if (addedGuides.length === 0) {
      let draftHint = '';
      if (options.env === 'local' && !isBareGitRepo(options.cwd)) {
        const headTreePaths = new Set(listTreePaths(options.cwd, headCommit!, guidesDir).map(e => e.path));
        const diskGuides = listGuidesRecursiveConfined(options.cwd, guidesDir).filter(p => !headTreePaths.has(p));
        if (diskGuides.length > 0) {
          draftHint =
            ' Found uncommitted guide file(s) on disk; pass "--draft worktree" (or "--draft staged") to check local drafts.';
        }
      }
      diagnostics.push({
        code: 'guide.missing',
        severity: options.env === 'ci' ? 'error' : 'warning',
        message: `Expected exactly one new *.newview.yaml guide under "${guidesDir}", found 0.${draftHint}`,
        repo: repoAlias,
      });
      if (options.env === 'local' && options.guidePath) {
        activeGuidePath = options.guidePath;
      }
    } else if (addedGuides.length > 1) {
      diagnostics.push({
        code: 'guide.multiple',
        severity: 'error',
        message: `Expected exactly one new guide under "${guidesDir}", found ${addedGuides.length}: ${addedGuides.join(', ')}.`,
        repo: repoAlias,
      });
    } else {
      activeGuidePath = addedGuides[0];
      if (options.guidePath && options.guidePath !== addedGuides[0]) {
        diagnostics.push({
          code: 'guide.path-mismatch',
          severity: 'error',
          message: `Supplied guide path "${options.guidePath}" does not match the PR's newly added guide "${addedGuides[0]}".`,
          repo: repoAlias,
          path: options.guidePath,
        });
      }
    }
  }

  if (!activeGuidePath) {
    if (options.draft && !draftMultipleGuidesReported) {
      diagnostics.push({
        code: 'guide.missing',
        severity: 'warning',
        message: `No guide selected for ${options.draft} draft check under "${guidesDir}".`,
        repo: repoAlias,
      });
    }
    let noGuideCoverageSev: 'off' | 'warning' | 'error' = options.env === 'ci' ? 'error' : 'warning';
    try {
      const noGuideCatalogSettings =
        targetPolicy.catalogSettings ??
        (effectiveConfig?.project.from && targetPolicy.sourceUnavailable && effectiveLock
          ? extractProjectSettingsFromLock(effectiveLock)
          : undefined);
      const noGuidePolicy = effectiveConfig
        ? resolveEffectivePolicy(effectiveConfig, effectiveTeamTemplate, {
            catalogSettings: noGuideCatalogSettings,
          })
        : resolveEffectivePolicy({
            schemaVersion: 1,
            project: { id: repoAlias, repositories: { [repoAlias]: {} } },
            repository: { alias: repoAlias },
          });
      noGuideCoverageSev =
        options.env === 'ci'
          ? (noGuidePolicy.effective.coverage?.severity.ci ?? 'error')
          : (noGuidePolicy.effective.coverage?.severity.local ?? 'warning');
    } catch {
      // Fall back to default severity when target policy itself is invalid
    }
    const unexplained: UnexplainedSpan[] = [];
    let eligible = 0;
    let fileEvents = 0;
    for (const f of diff.files) {
      const p = f.after?.path ?? f.before?.path ?? '';
      if (p.startsWith(guidesPrefix) && p.endsWith('.newview.yaml')) continue;
      if (f.nonUtf8Path) {
        diagnostics.push({
          code: 'git.unrepresentable-path',
          severity: 'error',
          message: `Path "${p}" contains non-UTF-8 bytes; v1 cannot verify coverage for this path.`,
          repo: repoAlias,
          path: p,
        });
        unexplained.push(buildUnexplainedFileEventSpan(repoAlias, f, 'non-utf8'));
        continue;
      }
      if (f.incomplete) {
        const isConflict = /unmerged conflict/i.test(f.incompleteReason ?? '');
        diagnostics.push({
          code: isConflict ? 'git.unmerged-conflict' : 'git.incomplete-diff',
          severity: options.env === 'ci' ? 'error' : 'warning',
          message: `Coverage could not be verified for "${p}": ${f.incompleteReason ?? 'diff incomplete'}.`,
          repo: repoAlias,
          path: p,
        });
      }
      fileEvents += f.fileEvents.length;
      for (const ev of f.fileEvents) {
        unexplained.push(buildUnexplainedFileEventSpan(repoAlias, f, ev));
      }
      for (const h of f.hunks) {
        if (h.newCount > 0 && f.after) {
          eligible += h.newCount;
          unexplained.push({
            repo: repoAlias,
            path: f.after.path,
            side: 'after',
            lines: [h.newStart, h.newStart + h.newCount - 1],
          });
        }
        if (h.oldCount > 0 && f.before) {
          if (h.newCount === 0) eligible += h.oldCount;
          unexplained.push({
            repo: repoAlias,
            path: f.before.path,
            side: 'before',
            lines: [h.oldStart, h.oldStart + h.oldCount - 1],
          });
        }
      }
    }
    if (noGuideCoverageSev !== 'off' && (eligible > 0 || fileEvents > 0 || unexplained.length > 0)) {
      diagnostics.push({
        code: 'coverage.pending',
        severity: noGuideCoverageSev,
        message: `Unexplained changes remain: ${eligible} code lines, ${fileEvents} file events.`,
        repo: repoAlias,
      });
    }
    const hasErr = diagnostics.some(d => d.severity === 'error');
    return {
      status: hasErr ? 'failed' : hasIncompleteDiff ? 'partial' : 'ok',
      exitCode: hasErr ? 1 : 0,
      diagnostics,
      data: {
        owners: [
          {
            repo: repoAlias,
            state: hasIncompleteDiff ? 'partial' : 'verified',
            scope: diff.scope,
            coverage: { eligible, linked: 0, fileEvents, linkedFileEvents: 0, excluded: [] },
          },
        ],
        unexplained,
      },
    };
  }

  let guideSource: string | null = null;
  if (options.guideSource !== undefined) {
    guideSource = options.guideSource;
  } else {
    let guideBytes: Buffer | null = null;
    if (options.draft) {
      const confinedGuide = readConfinedWorkingFile(options.cwd, activeGuidePath);
      if (confinedGuide.ok) {
        guideBytes = confinedGuide.bytes;
      } else if (confinedGuide.blocked) {
        return {
          status: 'input-error',
          exitCode: 2,
          diagnostics: [
            ...diagnostics,
            {
              code: 'guide.not-found',
              severity: 'error',
              message: confinedGuide.reason,
              repo: repoAlias,
              path: activeGuidePath,
            },
          ],
        };
      }
    } else if (headCommit) {
      const entry = readTreeEntry(options.cwd, headCommit, activeGuidePath);
      if (entry) guideBytes = readBlobBytes(options.cwd, entry.oid);
    }
    if (guideBytes) {
      guideSource = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(guideBytes);
    }
  }

  if (guideSource === null) {
    return {
      status: 'input-error',
      exitCode: 2,
      diagnostics: [
        ...diagnostics,
        {
          code: 'guide.not-found',
          severity: 'error',
          message: `Guide "${activeGuidePath}" could not be read from the reviewed scope.`,
          repo: repoAlias,
          path: activeGuidePath,
        },
      ],
    };
  }

  let guide: GuideDoc;
  let guideAst: { doc: ParsedYamlResult['doc']; lineCounter: ParsedYamlResult['lineCounter'] } | undefined =
    options.preParsedAst;
  const ptrLoc = (pointer: string) =>
    resolveGuidePointerLoc(guideAst, pointer, options.preParsedPointerLocations);
  if (options.preParsedGuide) {
    guide = options.preParsedGuide;
  } else {
    const scanned = parseAndScanV1<GuideDoc>('guide', guideSource, { file: activeGuidePath });
    if (scanned.secrets.length > 0) {
      for (const finding of scanned.secrets) {
        diagnostics.push({
          code: 'secret.detected',
          severity: 'error',
          message: `Potential credential matched rule "${finding.rule}". Remove the value from the guide.`,
          repo: repoAlias,
          path: activeGuidePath,
          line: finding.line,
          column: finding.column,
          rule: finding.rule,
        });
      }
      return {
        status: 'failed',
        exitCode: 1,
        diagnostics,
      };
    }
    for (const diag of scanned.diagnostics) {
      diagnostics.push({ ...diag, repo: repoAlias });
    }
    if (!scanned.document) {
      const unsupported = scanned.diagnostics.some(d => d.code === 'edition.unsupported');
      return {
        status: unsupported ? 'input-error' : 'failed',
        exitCode: unsupported ? 2 : 1,
        diagnostics,
      };
    }
    guide = scanned.document;
    if (scanned.doc && scanned.lineCounter) {
      guideAst = { doc: scanned.doc, lineCounter: scanned.lineCounter };
    }
  }

  const expectedConfigAlias = effectiveConfig?.repository.alias ?? repoAlias;
  if (!effectiveConfig && !options.repoAlias && repoAlias === 'default') {
    repoAlias = guide.repo;
  } else if (effectiveConfig && effectiveConfig.repository.mode !== 'reviews' && guide.repo !== expectedConfigAlias) {
    diagnostics.push({
      code: 'guide.repo-mismatch',
      severity: 'error',
      message: `Guide declares repo "${guide.repo}", which does not match this repository alias "${expectedConfigAlias}".`,
      repo: expectedConfigAlias,
      path: activeGuidePath,
      ...ptrLoc('/repo'),
      guide: guide.id,
    });
  }

  if (!options.suppressComparisonStale && guide.comparison.base !== effectiveBaseCommit) {
    const stalePolicySev =
      options.env === 'ci' &&
      (effectiveTeamTemplate?.extensions?.['comparisonStaleCi'] === 'error' ||
        effectiveLock?.effective?.extensions?.['comparisonStaleCi'] === 'error')
        ? 'error'
        : 'warning';
    diagnostics.push({
      code: 'comparison.stale',
      severity: stalePolicySev,
      message: `Guide comparison.base (${guide.comparison.base.slice(0, 7)}) differs from effective merge-base (${effectiveBaseCommit.slice(0, 7)}); refresh guide anchors after rebase.`,
      repo: repoAlias,
      path: activeGuidePath,
      ...ptrLoc('/comparison/base'),
      guide: guide.id,
    });
  }

  if (headCommit && !options.draft) {
    const listedGuides = listTreePathsStrict(options.cwd, headCommit, guidesDir);
    if (!listedGuides.ok) {
      hasIncompleteDiff = true;
      diagnostics.push({
        code: 'guide.discovery-unavailable',
        severity: options.env === 'ci' ? 'error' : 'warning',
        message: `Unable to list "${guidesDir}" at ${headCommit} to verify guide ID uniqueness.`,
        repo: repoAlias,
        path: guidesDir,
      });
    } else {
      const otherGuideEntries = listedGuides.entries.filter(
        e => e.path.endsWith('.newview.yaml') && e.path !== activeGuidePath,
      );
      if (otherGuideEntries.length > 0) {
        const uncachedOids = otherGuideEntries
          .filter(e => !historicalGuideIdentityCache.has(e.oid))
          .map(e => e.oid);
        let otherBlobs = new Map<string, Buffer>();
        if (uncachedOids.length > 0) {
          try {
            otherBlobs = readBlobsBatch(options.cwd, uncachedOids);
          } catch {
            hasIncompleteDiff = true;
            diagnostics.push({
              code: 'guide.discovery-unavailable',
              severity: options.env === 'ci' ? 'error' : 'warning',
              message: `Unable to read existing guide blobs under "${guidesDir}" to verify guide ID uniqueness.`,
              repo: repoAlias,
              path: guidesDir,
            });
            otherBlobs = new Map();
          }
        }
        for (const entry of otherGuideEntries) {
          let ident: { id?: string; repo?: string } | null | undefined;
          let rawBytes: Buffer | undefined;
          if (historicalGuideIdentityCache.has(entry.oid)) {
            ident = getBoundedCacheEntry(historicalGuideIdentityCache, entry.oid) ?? null;
          } else {
            rawBytes = otherBlobs.get(entry.oid);
            if (!rawBytes) {
              hasIncompleteDiff = true;
              diagnostics.push({
                code: 'guide.discovery-unavailable',
                severity: options.env === 'ci' ? 'error' : 'warning',
                message: `Unable to read existing guide blob "${entry.path}" to verify guide ID uniqueness.`,
                repo: repoAlias,
                path: entry.path,
              });
              continue;
            }
            ident = extractGuideIdentityLightweight(rawBytes);
            setBoundedCacheEntry(historicalGuideIdentityCache, entry.oid, ident, MAX_HISTORICAL_IDENTITY_CACHE);
          }
          if (!ident || ident.id !== guide.id || ident.repo !== guide.repo) continue;
          try {
            const bytesToVerify = rawBytes ?? readBlobBytes(options.cwd, entry.oid);
            if (!bytesToVerify) continue;
            const otherDoc = loadV1<GuideDoc>('guide', bytesToVerify);
            if (otherDoc.id === guide.id && otherDoc.repo === guide.repo) {
              diagnostics.push({
                code: 'guide.duplicate-id',
                severity: 'error',
                message: `Guide ID "${guide.id}" for repository "${guide.repo}" collides with existing guide "${entry.path}".`,
                repo: repoAlias,
                path: activeGuidePath,
                guide: guide.id,
              });
            }
          } catch {
            // Ignore malformed unrelated historical guides during duplicate ID scan
          }
        }
      }
    }
  }

  if (effectiveConfig && effectiveLock) {
    if (targetPolicy.sourceUnavailable) {
      diagnostics.push({
        code:
          effectiveConfig.project.from && !targetPolicy.catalogTemplates
            ? 'policy.catalog-unverified'
            : 'policy.source-unverified',
        severity: 'warning',
        message: `${targetPolicy.sourceUnavailable} Lock consistency checked against committed snapshot only.`,
        repo: repoAlias,
        path: effectiveConfig.repository.policyLock?.lock ?? '.newview/config.yaml',
      });
    }
    const targetCatalog =
      targetPolicy.catalogId || targetPolicy.catalogRepositories || targetPolicy.catalogTemplates || targetPolicy.catalogSettings
        ? {
            id: targetPolicy.catalogId,
            repositories: targetPolicy.catalogRepositories,
            templates: targetPolicy.catalogTemplates,
            settings: targetPolicy.catalogSettings,
          }
        : undefined;
    const targetDefaultTpl = effectiveConfig.repository.defaultTemplate;
    const targetHasTemplateMeta = Boolean(
      targetDefaultTpl && targetPolicy.catalogTemplates && Object.hasOwn(targetPolicy.catalogTemplates, targetDefaultTpl),
    );
    const targetCheck = verifyLockConsistencyDetailed(effectiveConfig, effectiveLock, {
      sourceTemplate: targetPolicy.teamTemplate,
      expectedSource: targetHasTemplateMeta ? targetPolicy.lockSource : undefined,
      strictSourceBinding: true,
      sourceUnavailable: Boolean(targetPolicy.sourceUnavailable),
      catalog: targetCatalog,
    });
    for (const warn of targetCheck.warnings) {
      diagnostics.push({
        code: warn.code,
        severity: 'warning',
        message: warn.message,
        repo: repoAlias,
        path: effectiveConfig.repository.policyLock?.lock ?? '.newview/config.yaml',
      });
    }
    for (const err of targetCheck.errors) {
      diagnostics.push({
        code: err.code,
        severity: 'error',
        message: err.message,
        repo: repoAlias,
        path: effectiveConfig.repository.policyLock?.lock ?? '.newview/config.yaml',
      });
    }
  }

  let policy: ReturnType<typeof resolveEffectivePolicy>;
  const resolvedTargetCatalogSettings =
    targetPolicy.catalogSettings ??
    (effectiveConfig?.project.from && targetPolicy.sourceUnavailable && effectiveLock
      ? extractProjectSettingsFromLock(effectiveLock)
      : undefined);
  try {
    policy = effectiveConfig
      ? resolveEffectivePolicy(effectiveConfig, effectiveTeamTemplate, {
          catalogSettings: resolvedTargetCatalogSettings,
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
    return { status: 'failed', exitCode: 1, diagnostics };
  }

  const namingErr = validateGuideFilename(basename(activeGuidePath), policy.guideNaming);
  if (namingErr) {
    diagnostics.push({
      code: 'policy.guide-naming',
      severity: options.env === 'ci' ? 'error' : 'warning',
      message: namingErr,
      repo: repoAlias,
      path: activeGuidePath,
    });
  }

  if (guide.questions?.length) {
    const sev = options.env === 'ci' ? policy.openQuestionsCi : 'warning';
    guide.questions.forEach((q, qIdx) => {
      diagnostics.push({
        code: 'guide.open-question',
        severity: sev,
        message: `Unanswered author question "${q.id}" must be resolved and removed before merge.`,
        repo: repoAlias,
        path: activeGuidePath,
        ...ptrLoc(`/questions/${qIdx}`),
        guide: guide.id,
        ...(q.step ? { step: q.step } : {}),
      });
    });
  }

  const { reachable, unreachable } = computeReachableSteps(guide);
  const stepIndexById = new Map<string, number>();
  guide.steps.forEach((s, idx) => stepIndexById.set(s.id, idx));
  for (const stepId of unreachable) {
    const stIdx = stepIndexById.get(stepId);
    diagnostics.push({
      code: 'guide.unreachable-step',
      severity: 'warning',
      message: `Step "${stepId}" is not reachable from entry or any flow and contributes no coverage.`,
      repo: repoAlias,
      path: activeGuidePath,
      ...(stIdx !== undefined ? ptrLoc(`/steps/${stIdx}`) : {}),
      guide: guide.id,
      step: stepId,
    });
  }

  const isGuidePath = (p?: string): boolean =>
    Boolean(p && (p === activeGuidePath || (p.startsWith(guidesPrefix) && p.endsWith('.newview.yaml'))));
  const nonGuideFiles = diff.files.filter(f => !isGuidePath(f.after?.path) && !isGuidePath(f.before?.path));

  if (!options.draft) {
    for (const f of diff.files) {
      const bPath = f.before?.path;
      const aPath = f.after?.path;
      if (!bPath || !isGuidePath(bPath) || aPath === activeGuidePath) continue;
      if (!f.after) {
        diagnostics.push({
          code: 'guide.history-modified',
          severity: 'warning',
          message: `Merged historical guide "${bPath}" was deleted in this PR; keep historical guides immutable and record corrections or reverts in a new guide.`,
          repo: repoAlias,
          path: bPath,
          guide: guide.id,
        });
      } else if (f.before && f.before.object !== f.after.object) {
        diagnostics.push({
          code: 'guide.history-modified',
          severity: 'warning',
          message: `Merged historical guide "${f.after.path}" was edited in this PR; keep historical guides immutable (pure renames are permitted) and record corrections in a new guide.`,
          repo: repoAlias,
          path: f.after.path,
          guide: guide.id,
        });
      }
    }
  }

  if (diff.renamesUnverified) {
    hasIncompleteDiff = true;
    diagnostics.push({
      code: 'git.renames-unverified',
      severity: 'warning',
      message:
        'Rename detection was incomplete for this comparison (partial clone or missing blobs); verify renamed files after fetching missing objects.',
      repo: repoAlias,
    });
  }

  const byAfterPath = new Map<string, DiffFileEntry>();
  const byBeforePath = new Map<string, DiffFileEntry>();
  const renamedFromBeforePath = new Map<string, DiffFileEntry>();
  for (const f of nonGuideFiles) {
    if (f.nonUtf8Path) continue;
    if (f.after) byAfterPath.set(f.after.path, f);
    if (f.before) byBeforePath.set(f.before.path, f);
    if (f.before && f.after && f.before.path !== f.after.path && !f.renameAmbiguous) {
      renamedFromBeforePath.set(f.before.path, f);
    }
  }

  const unverifiedNonUtf8Spans: UnexplainedSpan[] = [];
  for (const f of nonGuideFiles) {
    const displayPath = f.after?.path ?? f.before?.path ?? '<unknown>';
    if (f.nonUtf8Path) {
      diagnostics.push({
        code: 'git.unrepresentable-path',
        severity: 'error',
        message: `Path "${displayPath}" contains non-UTF-8 bytes; v1 cannot verify coverage for this path.`,
        repo: repoAlias,
        path: displayPath,
      });
      unverifiedNonUtf8Spans.push(buildUnexplainedFileEventSpan(repoAlias, f, 'non-utf8'));
    } else if (f.incomplete) {
      const isConflict = /unmerged conflict/i.test(f.incompleteReason ?? '');
      diagnostics.push({
        code: isConflict ? 'git.unmerged-conflict' : 'git.incomplete-diff',
        severity: options.env === 'ci' ? 'error' : 'warning',
        message: `Coverage could not be verified for "${displayPath}": ${f.incompleteReason ?? 'diff incomplete'}.`,
        repo: repoAlias,
        path: displayPath,
      });
    } else if (f.diffTooLarge) {
      diagnostics.push({
        code: 'git.diff-too-large',
        severity: 'warning',
        message: `Diff for "${displayPath}" exceeded the unified 12 MiB threshold and degraded to a "content" file event; explain it with a file ref.`,
        repo: repoAlias,
        path: displayPath,
      });
    }
  }

  const autoRulesForPath = (p: string): ExclusionRule[] =>
    policy.exclusions.filter(r => r.kind !== 'manual' && matchGlob(p, r.paths, r.excludePaths));
  const regeneratedRulesForPath = (p: string): ExclusionRule[] =>
    policy.exclusions.filter(r => r.kind === 'regenerated' && matchGlob(p, r.paths, r.excludePaths));

  const regeneratedFiles = new Map<string, string[]>();
  const autoRulesByPath = new Map<string, ExclusionRule[]>();
  for (const f of nonGuideFiles) {
    const pathsToCheck = [f.before?.path, f.after?.path].filter((p): p is string => Boolean(p));
    for (const p of pathsToCheck) {
      if (!autoRulesByPath.has(p)) {
        const matched = autoRulesForPath(p);
        if (matched.length > 0) autoRulesByPath.set(p, matched);
      }
      if (!regeneratedFiles.has(p)) {
        const regens = regeneratedRulesForPath(p).map(r => r.id);
        if (regens.length > 0) regeneratedFiles.set(p, regens);
      }
    }
  }

  if (guide.steps.length === 0) {
    const allRegenerated =
      nonGuideFiles.length > 0 &&
      nonGuideFiles.every(f => {
        const paths = [f.before?.path, f.after?.path].filter((p): p is string => Boolean(p));
        return (
          paths.length > 0 &&
          policy.exclusions.some(
            r => r.kind === 'regenerated' && paths.every(p => matchGlob(p, r.paths, r.excludePaths)),
          )
        );
      });
    if (!allRegenerated) {
      diagnostics.push({
        code: 'guide.empty-steps-forbidden',
        severity: 'error',
        message:
          'A guide with steps: [] is only allowed when every non-guide change matches an approved team regenerated rule.',
        repo: repoAlias,
        path: activeGuidePath,
        guide: guide.id,
      });
    }
  }

  const resolvedRefs = new Map<string, ResolvedLocalRef>();
  const resolvedBlocksForFp = new Map<string, ResolvedBlockInput>();
  const externalReposReferenced = new Set<string>();

  const expandedEntries = Object.entries(guide.refs ?? {}).map(([refId, rawRef]) => ({
    refId,
    expanded: expandRef(guide, rawRef),
  }));

  const authoredRenameCache = new Map<string, Map<string, string>>();
  const resolvedRevCache = new Map<string, string | null>();
  const authoredTreeEntryCache = new Map<string, string | null>();
  const lookupAuthoredRename = (authoredRev: string, authoredPath: string, authoredBlob: string): string | null => {
    if (!isSafeGitRefInput(authoredRev)) return null;
    let revCommit = resolvedRevCache.get(authoredRev);
    if (revCommit === undefined) {
      revCommit = resolveCommit(options.cwd, authoredRev);
      resolvedRevCache.set(authoredRev, revCommit);
    }
    if (!revCommit || !isSafeGitRefInput(revCommit)) return null;
    const teKey = `${revCommit}\0${authoredPath}`;
    let origOid = authoredTreeEntryCache.get(teKey);
    if (origOid === undefined) {
      origOid = readTreeEntry(options.cwd, revCommit, authoredPath)?.oid ?? null;
      authoredTreeEntryCache.set(teKey, origOid);
    }
    if (!origOid || origOid !== authoredBlob) return null;

    const targetKey = `${revCommit}..${headCommit ?? options.draft ?? 'worktree'}`;
    let map = authoredRenameCache.get(targetKey);
    if (!map) {
      map = new Map<string, string>();
      const useCachedDraft =
        options.draft === 'staged' ||
        options.allowCleanFilter === false ||
        Boolean(diff.unstagedUnavailable) ||
        Boolean(diff.filtersRequireApproval);
      const diffArgs = headCommit
        ? [
            'diff-tree',
            '-r',
            '--no-commit-id',
            '--raw',
            '-z',
            '--no-abbrev',
            '--no-ext-diff',
            '--no-textconv',
            '--ignore-submodules=none',
            '-M50%',
            '-l0',
            '--end-of-options',
            revCommit,
            headCommit,
            '--',
          ]
        : [
            'diff-index',
            ...(useCachedDraft ? ['--cached'] : []),
            '-z',
            '--raw',
            '--no-abbrev',
            '--ignore-submodules=none',
            '-M50%',
            '-l0',
            revCommit,
          ];
      let renameEnvOverride: NodeJS.ProcessEnv | undefined;
      if (!headCommit && !useCachedDraft) {
        const neutralized = buildDisableRepoDriversEnv(options.cwd, buildSafeGitEnv(), {
          keepExternalFilters: options.allowExternalFilters === true,
        });
        if (!neutralized.ok && options.allowExternalFilters !== true) {
          authoredRenameCache.set(targetKey, map);
          return null;
        }
        renameEnvOverride = neutralized.env;
      }
      const rawRes = gitTryText(
        options.cwd,
        diffArgs,
        undefined,
        renameEnvOverride ? { envOverride: renameEnvOverride } : undefined,
      );
      if (rawRes.ok && rawRes.stdout) {
        const toks = rawRes.stdout.split('\0');
        let idx = 0;
        while (idx < toks.length) {
          const hdr = toks[idx];
          if (!hdr || !hdr.startsWith(':')) {
            idx++;
            continue;
          }
          const statusRaw = hdr.slice(1).split(' ')[4] ?? '';
          const status = statusRaw[0];
          idx++;
          const p1 = toks[idx++] ?? '';
          if (status === 'R' || status === 'C') {
            const p2 = toks[idx++] ?? p1;
            if (status === 'R' && p1 && p2 && p1 !== p2) {
              map.set(p1, p2);
            }
          }
        }
      }
      authoredRenameCache.set(targetKey, map);
    }
    return map.get(authoredPath) ?? null;
  };

  const resolveAfterTargetPath = (
    authoredPath: string,
    authoredRev?: string,
    authoredBlob?: string,
  ): string => {
    if (byAfterPath.has(authoredPath)) return authoredPath;
    if (authoredRev && authoredBlob) {
      const moved = lookupAuthoredRename(authoredRev, authoredPath, authoredBlob);
      if (moved) return moved;
    }
    if (guide.comparison.head && authoredBlob && guide.comparison.head !== headCommit) {
      const moved = lookupAuthoredRename(guide.comparison.head, authoredPath, authoredBlob);
      if (moved) return moved;
    }
    const renamed = renamedFromBeforePath.get(authoredPath);
    if (renamed?.after) return renamed.after.path;
    return authoredPath;
  };

  const resolvedAfterPathByRef = new Map<string, string>();
  let needBaseTree = false;
  let needHeadTree = false;
  for (const { refId, expanded } of expandedEntries) {
    if (expanded.repo !== repoAlias || expanded.kind !== 'text') continue;
    if (expanded.before && !byBeforePath.has(expanded.before.path)) needBaseTree = true;
    if (expanded.after) {
      const resolvedPath = resolveAfterTargetPath(expanded.after.path, expanded.after.revision, expanded.after.blob);
      resolvedAfterPathByRef.set(refId, resolvedPath);
      if (!byAfterPath.has(resolvedPath)) {
        if (headCommit) needHeadTree = true;
        else needBaseTree = true;
      }
    }
  }

  const deletedInDraftPaths = new Set<string>();
  if (!headCommit) {
    for (const f of nonGuideFiles) {
      if (f.before && !f.after) deletedInDraftPaths.add(f.before.path);
    }
  }
  const baseTreeMap = needBaseTree
    ? new Map(listTreePaths(options.cwd, effectiveBaseCommit).map(e => [e.path, e]))
    : null;
  const draftAfterBaseTreeMap =
    !headCommit && baseTreeMap
      ? new Map([...baseTreeMap.entries()].filter(([p]) => !deletedInDraftPaths.has(p)))
      : baseTreeMap;
  const headTreeMap =
    needHeadTree && headCommit
      ? new Map(listTreePaths(options.cwd, headCommit).map(e => [e.path, e]))
      : null;

  const refBlobCache = new Map<string, Buffer | null>();
  for (const f of nonGuideFiles) {
    if (f.before?.bytes) refBlobCache.set(f.before.object, f.before.bytes);
    if (f.after?.bytes) refBlobCache.set(f.after.object, f.after.bytes);
  }

  const oidsToPreload = new Set<string>();
  for (const { refId, expanded } of expandedEntries) {
    if (expanded.repo !== repoAlias || expanded.kind !== 'text') continue;
    if (expanded.before) {
      const targetOid =
        byBeforePath.get(expanded.before.path)?.before?.object ??
        baseTreeMap?.get(expanded.before.path)?.oid;
      if (targetOid && !refBlobCache.has(targetOid)) oidsToPreload.add(targetOid);
      if (targetOid && expanded.before.blob !== targetOid && !refBlobCache.has(expanded.before.blob)) {
        oidsToPreload.add(expanded.before.blob);
      }
    }
    if (expanded.after) {
      const resolvedPath = resolvedAfterPathByRef.get(refId) ?? expanded.after.path;
      const targetOid =
        byAfterPath.get(resolvedPath)?.after?.object ??
        (headCommit ? headTreeMap?.get(resolvedPath)?.oid : draftAfterBaseTreeMap?.get(resolvedPath)?.oid);
      if (targetOid && !refBlobCache.has(targetOid)) oidsToPreload.add(targetOid);
      if (targetOid && expanded.after.blob !== targetOid && !refBlobCache.has(expanded.after.blob)) {
        oidsToPreload.add(expanded.after.blob);
      }
    }
  }
  if (oidsToPreload.size > 0) {
    const batch = readBlobsBatch(options.cwd, oidsToPreload);
    for (const oid of oidsToPreload) {
      refBlobCache.set(oid, batch.get(oid) ?? null);
    }
  }

  for (const { refId, expanded } of expandedEntries) {
    if (expanded.repo !== repoAlias) {
      externalReposReferenced.add(expanded.repo);
      continue;
    }

    if (expanded.kind === 'file') {
      const res = resolveFileRefInDiff(
        options.cwd,
        expanded,
        nonGuideFiles,
        effectiveBaseCommit,
        headCommit,
        headCommit ? null : draftAfterBaseTreeMap,
      );
      const p = expanded.after?.path ?? expanded.before?.path ?? '';
      if (res.status !== 'verified') {
        diagnostics.push({
          code: 'ref.unresolved',
          severity: expanded.role === 'change' ? (options.env === 'ci' ? 'error' : 'warning') : 'warning',
          message: `File reference "${refId}": ${res.reason ?? res.status}`,
          repo: repoAlias,
          path: p,
          ...ptrLoc(`/refs/${escapeJsonPointerSeg(refId)}`),
          guide: guide.id,
        });
      }
      resolvedRefs.set(refId, {
        id: refId,
        status: res.status,
        kind: 'file',
        role: expanded.role,
        matchedFileEvents: res.matchedEvents.map(event => ({ path: p, event })),
      });
      continue;
    }

    let beforeRes: ResolvedLocalRef['before'];
    let afterRes: ResolvedLocalRef['after'];
    let combinedStatus: ResolutionStatus = 'verified';

    if (expanded.before) {
      const entry = byBeforePath.get(expanded.before.path);
      const targetOid = entry?.before?.object ?? baseTreeMap?.get(expanded.before.path)?.oid ?? null;
      const targetBytes = targetOid
        ? (entry?.before?.bytes ??
          (refBlobCache.has(targetOid) ? refBlobCache.get(targetOid)! : readBlobBytes(options.cwd, targetOid)))
        : null;
      const r = resolveTextSideInTarget(
        options.cwd,
        expanded.before,
        expanded.before.path,
        targetOid,
        targetBytes,
        refBlobCache,
      );
      if (r.status !== 'verified') {
        combinedStatus = r.status;
        diagnostics.push({
          code: `ref.${r.status}`,
          severity: expanded.role === 'change' ? (options.env === 'ci' ? 'error' : 'warning') : 'warning',
          message: `Reference "${refId}" (before): ${r.reason ?? r.status}`,
          repo: repoAlias,
          path: expanded.before.path,
          ...ptrLoc(`/refs/${escapeJsonPointerSeg(refId)}/before`),
          side: 'before',
          guide: guide.id,
        });
      } else if (r.lines) {
        beforeRes = {
          path: r.path,
          lines: r.lines,
          digest: r.selectedLines ? digestLines(r.selectedLines) : expanded.before.anchor?.digest,
          occurrence: r.occurrence ?? 1,
        };
      }
    }

    if (expanded.after) {
      const resolvedPath = resolvedAfterPathByRef.get(refId) ?? expanded.after.path;
      const entry = byAfterPath.get(resolvedPath);
      const targetOid =
        entry?.after?.object ??
        (headCommit ? headTreeMap?.get(resolvedPath)?.oid : draftAfterBaseTreeMap?.get(resolvedPath)?.oid) ??
        null;
      const targetBytes = targetOid
        ? (entry?.after?.bytes ??
          (refBlobCache.has(targetOid) ? refBlobCache.get(targetOid)! : readBlobBytes(options.cwd, targetOid)))
        : null;
      const r = resolveTextSideInTarget(
        options.cwd,
        expanded.after,
        resolvedPath,
        targetOid,
        targetBytes,
        refBlobCache,
      );
      if (r.status !== 'verified') {
        combinedStatus = r.status;
        diagnostics.push({
          code: `ref.${r.status}`,
          severity: expanded.role === 'change' ? (options.env === 'ci' ? 'error' : 'warning') : 'warning',
          message: `Reference "${refId}" (after): ${r.reason ?? r.status}`,
          repo: repoAlias,
          path: resolvedPath,
          ...ptrLoc(`/refs/${escapeJsonPointerSeg(refId)}/after`),
          side: 'after',
          guide: guide.id,
        });
      } else if (r.lines) {
        afterRes = {
          path: r.path,
          lines: r.lines,
          digest: r.selectedLines ? digestLines(r.selectedLines) : expanded.after.anchor?.digest,
          occurrence: r.occurrence ?? 1,
        };
      }
    }

    resolvedRefs.set(refId, {
      id: refId,
      status: combinedStatus,
      kind: 'text',
      role: expanded.role,
      before: beforeRes,
      after: afterRes,
    });
    resolvedBlocksForFp.set(refId, {
      before: beforeRes?.digest
        ? { digest: beforeRes.digest, occurrence: beforeRes.occurrence ?? 1, path: beforeRes.path }
        : null,
      after: afterRes?.digest
        ? { digest: afterRes.digest, occurrence: afterRes.occurrence ?? 1, path: afterRes.path }
        : null,
    });
  }

  // ---------- G02 & G03: Compact interval-based coverage (zero per-line string allocations!) ----------
  const excludedCountsByReason = new Map<string, { reason: string; lines: number; rule?: string }>();
  const addExcludedCount = (key: string, reason: string, count: number, rule?: string) => {
    if (count <= 0) return;
    const prev = excludedCountsByReason.get(key);
    if (prev) prev.lines += count;
    else excludedCountsByReason.set(key, { reason, lines: count, ...(rule ? { rule } : {}) });
  };

  const rawChangedLines = new FileSideIntervals();
  const excludedChangedLines = new FileSideIntervals();
  const excludedFileEvents = new Set<string>();
  const classificationConflictTracker = new ClassificationConflictTracker();

  const allRawFileEvents = new Map<
    string,
    { path: string; event: string; beforePath?: string; afterPath?: string; entry: DiffFileEntry }
  >();

  for (const f of nonGuideFiles) {
    const canonicalPath = f.after?.path ?? f.before?.path ?? '';
    for (const ev of f.fileEvents) {
      allRawFileEvents.set(`${canonicalPath}\0${ev}`, {
        path: canonicalPath,
        event: ev,
        ...(f.before?.path ? { beforePath: f.before.path } : {}),
        ...(f.after?.path ? { afterPath: f.after.path } : {}),
        entry: f,
      });
    }
    for (const h of f.hunks) {
      if (h.newCount > 0 && f.after) {
        rawChangedLines.getOrCreate(f.after.path, 'after').addRange(h.newStart, h.newStart + h.newCount - 1);
      }
      if (h.oldCount > 0 && f.before) {
        rawChangedLines.getOrCreate(f.before.path, 'before').addRange(h.oldStart, h.oldStart + h.oldCount - 1);
      }
    }
  }

  // 1. Apply ALL approved automatic team exclusion rules INDEPENDENTLY per side (G02 & Finding #12)
  for (const f of nonGuideFiles) {
    const canonicalPath = f.after?.path ?? f.before?.path ?? '';
    const existingPaths = [f.before?.path, f.after?.path].filter((p): p is string => Boolean(p));
    const wholeFileRule = policy.exclusions.find(
      r => r.kind !== 'manual' && existingPaths.length > 0 && existingPaths.every(p => matchGlob(p, r.paths, r.excludePaths)),
    );
    if (wholeFileRule) {
      for (const ev of f.fileEvents) {
        excludedFileEvents.add(`${canonicalPath}\0${ev}`);
      }
    }

    const afterRules = f.after ? (autoRulesByPath.get(f.after.path) ?? []) : [];
    const beforeRules = f.before ? (autoRulesByPath.get(f.before.path) ?? []) : [];

    const primaryAfterRule = afterRules.find(r => r.kind === 'regenerated') ?? afterRules[0];
    const primaryBeforeRule = beforeRules.find(r => r.kind === 'regenerated') ?? beforeRules[0];
    const afterRuleIds = afterRules.filter(r => r.kind === 'regenerated').map(r => r.id);
    const beforeRuleIds = beforeRules.filter(r => r.kind === 'regenerated').map(r => r.id);

    let afterCount = 0;
    let beforeCount = 0;
    for (const h of f.hunks) {
      if (primaryAfterRule && h.newCount > 0 && f.after) {
        afterCount += excludedChangedLines
          .getOrCreate(f.after.path, 'after')
          .addRangeCountNew(h.newStart, h.newStart + h.newCount - 1);
      }
      if (primaryBeforeRule && h.oldCount > 0 && f.before) {
        const newlyExcl = excludedChangedLines
          .getOrCreate(f.before.path, 'before')
          .addRangeCountNew(h.oldStart, h.oldStart + h.oldCount - 1);
        if (h.newCount === 0 || !primaryAfterRule) {
          beforeCount += newlyExcl;
        }
      }
    }
    if (primaryAfterRule && afterCount > 0) {
      const labelId = afterRuleIds.length > 1 ? afterRuleIds.join(',') : primaryAfterRule.id;
      addExcludedCount(`rule:${labelId}`, primaryAfterRule.kind, afterCount, labelId);
    }
    if (primaryBeforeRule && beforeCount > 0) {
      const labelId = beforeRuleIds.length > 1 ? beforeRuleIds.join(',') : primaryBeforeRule.id;
      addExcludedCount(`rule:${labelId}`, primaryBeforeRule.kind, beforeCount, labelId);
    }
  }

  const linkedStepsByLocalRef = new Map<string, string[]>();
  for (const step of guide.steps) {
    if (!reachable.has(step.id)) continue;
    const targets = step.refs
      ? step.refs
      : (step.content ?? [])
          .filter((i): i is { ref: string | { repo: string; guide: string; ref: string } } => 'ref' in i)
          .map(i => i.ref);
    for (const target of targets) {
      const localRefId =
        typeof target === 'string'
          ? target
          : target.repo === repoAlias && target.guide === guide.id
            ? target.ref
            : null;
      if (!localRefId) continue;
      const list = linkedStepsByLocalRef.get(localRefId) ?? [];
      if (!list.includes(step.id)) list.push(step.id);
      linkedStepsByLocalRef.set(localRefId, list);
    }
  }

  // 2. Apply verified author classifications
  const classificationSummaries: ClassificationSummary[] = [];
  (guide.classifications ?? []).forEach((mark, markIdx) => {
    const markLoc = ptrLoc(`/classifications/${markIdx}`);
    const normalizedTests = Array.isArray(mark.test)
      ? mark.test
      : typeof mark.test === 'string' && mark.test.length > 0
        ? [mark.test]
        : undefined;
    const linkedStepIds = linkedStepsByLocalRef.get(mark.ref) ?? [];
    const res = resolvedRefs.get(mark.ref);

    if (!policy.allowAuthorClassifications) {
      classificationSummaries.push({
        repo: repoAlias,
        guide: guide.id,
        ref: mark.ref,
        kind: mark.kind,
        ...(mark.side ? { side: mark.side } : {}),
        ...(normalizedTests ? { test: normalizedTests } : {}),
        status: 'disallowed',
        ranges: [],
        linkedStepIds,
        linesExcluded: 0,
        ...(markLoc.guideLine ? { guideLine: markLoc.guideLine } : {}),
      });
      return;
    }

    if (!res || res.status !== 'verified') {
      classificationSummaries.push({
        repo: repoAlias,
        guide: guide.id,
        ref: mark.ref,
        kind: mark.kind,
        ...(mark.side ? { side: mark.side } : {}),
        ...(normalizedTests ? { test: normalizedTests } : {}),
        status: 'unresolved',
        ranges: [],
        linkedStepIds,
        linesExcluded: 0,
        ...(markLoc.guideLine ? { guideLine: markLoc.guideLine } : {}),
      });
      return;
    }

    let removedLines = 0;
    const ranges: Array<{ path: string; side: 'before' | 'after'; lines?: [number, number] }> = [];
    if (mark.kind === 'test-generated') {
      const rawRef = guide.refs?.[mark.ref];
      if (!rawRef || rawRef.kind !== 'file') {
        classificationSummaries.push({
          repo: repoAlias,
          guide: guide.id,
          ref: mark.ref,
          kind: mark.kind,
          ...(mark.side ? { side: mark.side } : {}),
          ...(normalizedTests ? { test: normalizedTests } : {}),
          status: 'unresolved',
          ranges: [],
          linkedStepIds,
          linesExcluded: 0,
          ...(markLoc.guideLine ? { guideLine: markLoc.guideLine } : {}),
        });
        return;
      }
      const matchEntry = nonGuideFiles.find(entry => {
        const beforeOk =
          (rawRef.before === null && entry.before === null) ||
          (rawRef.before !== null && entry.before !== null && rawRef.before.path === entry.before.path);
        const afterOk =
          (rawRef.after === null && entry.after === null) ||
          (rawRef.after !== null && entry.after !== null && rawRef.after.path === entry.after.path);
        return beforeOk && afterOk;
      });
      const checkBefore = !mark.side || mark.side === 'before';
      const checkAfter = !mark.side || mark.side === 'after';
      const beforeSnapshotOk =
        !checkBefore ||
        !rawRef.before ||
        (matchEntry?.before?.path === rawRef.before.path &&
          matchEntry?.before?.mode === rawRef.before.mode &&
          matchEntry?.before?.object === rawRef.before.object);
      const afterSnapshotOk =
        !checkAfter ||
        !rawRef.after ||
        (matchEntry?.after?.path === rawRef.after.path &&
          matchEntry?.after?.mode === rawRef.after.mode &&
          matchEntry?.after?.object === rawRef.after.object);
      if (rawRef.before && checkBefore) ranges.push({ path: rawRef.before.path, side: 'before' });
      if (rawRef.after && checkAfter) ranges.push({ path: rawRef.after.path, side: 'after' });
      if (!matchEntry || !beforeSnapshotOk || !afterSnapshotOk) {
        diagnostics.push({
          code: 'classification.stale',
          severity: options.env === 'ci' ? 'error' : 'warning',
          message: `Whole-file classification "${mark.kind}" on "${mark.ref}" does not match current file snapshot {path, mode, object} in the diff.`,
          repo: repoAlias,
          path: rawRef.after?.path ?? rawRef.before?.path ?? activeGuidePath,
          ...markLoc,
          guide: guide.id,
        });
        classificationSummaries.push({
          repo: repoAlias,
          guide: guide.id,
          ref: mark.ref,
          kind: mark.kind,
          ...(mark.side ? { side: mark.side } : {}),
          ...(normalizedTests ? { test: normalizedTests } : {}),
          status: 'stale',
          ranges,
          linkedStepIds,
          linesExcluded: 0,
          ...(markLoc.guideLine ? { guideLine: markLoc.guideLine } : {}),
        });
        return;
      }

      const targetSides = [
        { side: 'before' as const, path: rawRef.before?.path },
        { side: 'after' as const, path: rawRef.after?.path },
      ].filter(
        (item): item is { side: 'before' | 'after'; path: string } =>
          Boolean(item.path) && (!mark.side || mark.side === item.side),
      );

      for (const { side, path } of targetSides) {
        const rawSet = rawChangedLines.get(path, side);
        if (rawSet) {
          removedLines += excludedChangedLines.getOrCreate(path, side).addSetCountNew(rawSet);
        }
        for (const [ek, ev] of allRawFileEvents) {
          if (ev.path === path) excludedFileEvents.add(ek);
        }
      }
    } else {
      const sides: Array<{ side: 'before' | 'after'; info?: { path: string; lines: [number, number] } }> = [
        { side: 'before', info: res.before },
        { side: 'after', info: res.after },
      ];
      for (const { side, info } of sides) {
        if (!info) continue;
        if (mark.side && mark.side !== side) continue;
        ranges.push({ path: info.path, side, lines: info.lines });
        removedLines += classificationConflictTracker.applyClassificationRange(
          info.path,
          side,
          info.lines[0],
          info.lines[1],
          mark.kind,
          rawChangedLines.get(info.path, side),
          excludedChangedLines.getOrCreate(info.path, side),
          (ln, prevKind) => {
            diagnostics.push({
              code: 'classification.conflict',
              severity: 'error',
              message: `Conflicting classifications ("${prevKind}" vs "${mark.kind}") on ${info.path}:${ln} (${side}).`,
              repo: repoAlias,
              path: info.path,
              line: ln,
              ...markLoc,
              side,
              guide: guide.id,
            });
          },
        );
      }
    }
    addExcludedCount(`mark:${mark.kind}`, mark.kind, removedLines);
    classificationSummaries.push({
      repo: repoAlias,
      guide: guide.id,
      ref: mark.ref,
      kind: mark.kind,
      ...(mark.side ? { side: mark.side } : {}),
      ...(normalizedTests ? { test: normalizedTests } : {}),
      status: 'verified',
      ranges,
      linkedStepIds,
      linesExcluded: removedLines,
      ...(markLoc.guideLine ? { guideLine: markLoc.guideLine } : {}),
    });
  });

  // 3. Apply explicit manual exclusions from guide.exclusions WITH fingerprint verification (Finding #13)
  const manualExclusionSummaries: ManualExclusionSummary[] = [];
  (guide.exclusions ?? []).forEach((excl, exclIdx) => {
    const exclLoc = ptrLoc(`/exclusions/${exclIdx}`);
    const rule = policy.exclusions.find(r => r.id === excl.rule && r.kind === 'manual');
    const ruleOrigin = policy.exclusionOriginsById[excl.rule];
    const res = resolvedRefs.get(excl.ref);
    if (!rule) {
      diagnostics.push({
        code: 'policy.unknown-exclusion-rule',
        severity: 'error',
        message: `Manual exclusion references unknown rule "${excl.rule}".`,
        repo: repoAlias,
        path: activeGuidePath,
        ...exclLoc,
        rule: excl.rule,
      });
      manualExclusionSummaries.push({
        repo: repoAlias,
        guide: guide.id,
        ref: excl.ref,
        rule: excl.rule,
        reason: excl.reason,
        status: 'unknown-rule',
        linesRemoved: 0,
        ...(exclLoc.guideLine ? { guideLine: exclLoc.guideLine } : {}),
      });
      return;
    }
    if (!res || res.status !== 'verified') {
      manualExclusionSummaries.push({
        repo: repoAlias,
        guide: guide.id,
        ref: excl.ref,
        rule: excl.rule,
        ...(ruleOrigin ? { ruleOrigin } : {}),
        reason: excl.reason,
        status: 'unresolved',
        linesRemoved: 0,
        ...(exclLoc.guideLine ? { guideLine: exclLoc.guideLine } : {}),
      });
      return;
    }

    const expectedFp = computeExclusionFingerprint(
      excl.rule,
      excl.reason,
      projectSelectedRef(guide, excl.ref, resolvedBlocksForFp),
    );
    if (excl.fingerprint !== expectedFp) {
      diagnostics.push({
        code: 'exclusion.stale-fingerprint',
        severity: options.env === 'ci' ? 'error' : 'warning',
        message: `Manual exclusion for "${excl.ref}" under rule "${excl.rule}" has a stale or mismatched fingerprint and cannot be applied.`,
        repo: repoAlias,
        path: res.after?.path ?? res.before?.path ?? activeGuidePath,
        ...exclLoc,
        rule: excl.rule,
        guide: guide.id,
      });
      manualExclusionSummaries.push({
        repo: repoAlias,
        guide: guide.id,
        ref: excl.ref,
        rule: excl.rule,
        ...(ruleOrigin ? { ruleOrigin } : {}),
        reason: excl.reason,
        status: 'stale',
        linesRemoved: 0,
        ...(exclLoc.guideLine ? { guideLine: exclLoc.guideLine } : {}),
      });
      return;
    }

    let removed = 0;
    let hadPathMismatch = false;
    for (const [side, info] of [
      ['before', res.before],
      ['after', res.after],
    ] as const) {
      if (!info) continue;
      if (!matchGlob(info.path, rule.paths, rule.excludePaths)) {
        hadPathMismatch = true;
        diagnostics.push({
          code: 'policy.exclusion-path-mismatch',
          severity: 'error',
          message: `Path "${info.path}" is not permitted by exclusion rule "${excl.rule}".`,
          repo: repoAlias,
          path: info.path,
          ...exclLoc,
          rule: excl.rule,
        });
        continue;
      }
      removed += excludedChangedLines
        .getOrCreate(info.path, side)
        .addRangeIntersectionCountNew(rawChangedLines.get(info.path, side), info.lines[0], info.lines[1]);
    }
    addExcludedCount(`rule:${excl.rule}`, excl.reason, removed, excl.rule);
    manualExclusionSummaries.push({
      repo: repoAlias,
      guide: guide.id,
      ref: excl.ref,
      rule: excl.rule,
      ...(ruleOrigin ? { ruleOrigin } : {}),
      reason: excl.reason,
      status: hadPathMismatch ? 'path-mismatch' : 'valid',
      linesRemoved: removed,
      ...(exclLoc.guideLine ? { guideLine: exclLoc.guideLine } : {}),
    });
  });

  // 4. Derive eligible intervals AFTER classifications so one-sided replacement exclusions promote surviving old lines (G03)
  const eligibleUnits = new FileSideIntervals();
  const pairedBeforeByEntry = new Map<DiffFileEntry, LineIntervalSet>();
  const allFileEvents = new Map<
    string,
    { path: string; event: string; beforePath?: string; afterPath?: string; entry: DiffFileEntry }
  >();

  for (const [ek, ev] of allRawFileEvents) {
    if (!excludedFileEvents.has(ek)) {
      allFileEvents.set(ek, ev);
    }
  }

  for (const f of nonGuideFiles) {
    for (const h of f.hunks) {
      const survivingAfter =
        h.newCount > 0 && f.after
          ? LineIntervalSet.fromRange(h.newStart, h.newStart + h.newCount - 1).subtract(
              excludedChangedLines.get(f.after.path, 'after'),
            )
          : undefined;
      const survivingBefore =
        h.oldCount > 0 && f.before
          ? LineIntervalSet.fromRange(h.oldStart, h.oldStart + h.oldCount - 1).subtract(
              excludedChangedLines.get(f.before.path, 'before'),
            )
          : undefined;

      if (survivingAfter && !survivingAfter.isEmpty() && f.after) {
        eligibleUnits.getOrCreate(f.after.path, 'after').addSet(survivingAfter);
        if (survivingBefore && !survivingBefore.isEmpty() && f.before) {
          let pairedSet = pairedBeforeByEntry.get(f);
          if (!pairedSet) {
            pairedSet = new LineIntervalSet();
            pairedBeforeByEntry.set(f, pairedSet);
          }
          pairedSet.addSet(survivingBefore);
        }
      } else if (survivingBefore && !survivingBefore.isEmpty() && f.before) {
        eligibleUnits.getOrCreate(f.before.path, 'before').addSet(survivingBefore);
      }
    }
  }

  // Compute linked intervals from REACHABLE steps only
  const linkedUnits = new FileSideIntervals();
  const linkedFileEvents = new Set<string>();
  const linkedPairedBefore = new Map<DiffFileEntry, LineIntervalSet>();

  for (const step of guide.steps) {
    if (!reachable.has(step.id)) continue;
    const targets = step.refs
      ? step.refs
      : (step.content ?? [])
          .filter((i): i is { ref: string | { repo: string; guide: string; ref: string } } => 'ref' in i)
          .map(i => i.ref);

    for (const target of targets) {
      let refId: string;
      if (typeof target === 'string') {
        refId = target;
      } else if (target.repo === repoAlias && target.guide === guide.id) {
        refId = target.ref;
      } else {
        externalReposReferenced.add(target.repo);
        continue;
      }

      const res = resolvedRefs.get(refId);
      if (!res || res.status !== 'verified' || res.role !== 'change') continue;

      let intersectedNetDiff = false;
      const rawRefForPath = guide.refs?.[refId];
      const fileRefPath =
        rawRefForPath?.kind === 'file' ? (rawRefForPath.after?.path ?? rawRefForPath.before?.path) : undefined;
      if (res.kind === 'file') {
        for (const ev of res.matchedFileEvents ?? []) {
          if (ev.event === 'content') {
            const matchedEntry =
              (rawRefForPath?.kind === 'file' && rawRefForPath.after ? byAfterPath.get(rawRefForPath.after.path) : undefined) ??
              (rawRefForPath?.kind === 'file' && rawRefForPath.before ? byBeforePath.get(rawRefForPath.before.path) : undefined);
            if (
              matchedEntry &&
              (matchedEntry.hunks.length > 0 ||
                matchedEntry.fileEvents.length > 0 ||
                matchedEntry.before?.object !== matchedEntry.after?.object)
            ) {
              intersectedNetDiff = true;
            }
            const ek = `${ev.path}\0content`;
            if (allFileEvents.has(ek)) {
              linkedFileEvents.add(ek);
            }
            continue;
          }
          const ek = `${ev.path}\0${ev.event}`;
          if (allRawFileEvents.has(ek)) {
            intersectedNetDiff = true;
          }
          if (allFileEvents.has(ek)) {
            linkedFileEvents.add(ek);
          }
        }
      } else {
        if (res.after) {
          const [s, e] = res.after.lines;
          if (rawChangedLines.get(res.after.path, 'after')?.intersectsRange(s, e)) {
            intersectedNetDiff = true;
          }
          const eligAfter = eligibleUnits.get(res.after.path, 'after');
          if (eligAfter) {
            linkedUnits.getOrCreate(res.after.path, 'after').addRangeIntersectionCountNew(eligAfter, s, e);
          }
        }
        if (res.before) {
          const [s, e] = res.before.lines;
          if (rawChangedLines.get(res.before.path, 'before')?.intersectsRange(s, e)) {
            intersectedNetDiff = true;
          }
          const eligBefore = eligibleUnits.get(res.before.path, 'before');
          if (eligBefore) {
            linkedUnits.getOrCreate(res.before.path, 'before').addRangeIntersectionCountNew(eligBefore, s, e);
          }
          const entry = byBeforePath.get(res.before.path);
          const pairedBefore = entry ? pairedBeforeByEntry.get(entry) : undefined;
          if (entry && pairedBefore) {
            let covSet = linkedPairedBefore.get(entry);
            if (!covSet) {
              covSet = new LineIntervalSet();
              linkedPairedBefore.set(entry, covSet);
            }
            covSet.addRangeIntersectionCountNew(pairedBefore, s, e);
          }
        }
      }

      if (!intersectedNetDiff) {
        const stIdx = stepIndexById.get(step.id);
        diagnostics.push({
          code: 'ref.obsolete',
          severity: options.env === 'ci' ? 'error' : 'warning',
          message: `Change reference "${refId}" in step "${step.id}" intersects zero changes in the net diff.`,
          repo: repoAlias,
          path: fileRefPath ?? res.after?.path ?? res.before?.path ?? activeGuidePath,
          ...(stIdx !== undefined ? ptrLoc(`/steps/${stIdx}`) : {}),
          guide: guide.id,
          step: step.id,
        });
      }
    }
  }

  for (const p of guide.coordination?.participants ?? []) {
    if (p.repo !== repoAlias) externalReposReferenced.add(p.repo);
  }
  for (const flow of guide.flows ?? []) {
    for (const m of flow.sequence ?? []) {
      if (typeof m === 'object' && m.repo !== repoAlias) externalReposReferenced.add(m.repo);
    }
  }

  // Collect unexplained intervals & unpaired old lines
  const unexplainedIntervals = new FileSideIntervals();
  const eligibleCount = eligibleUnits.totalLines();
  const linkedCount = linkedUnits.totalLines();

  for (const { path, side, set } of eligibleUnits.entries()) {
    const rem = set.subtract(linkedUnits.get(path, side));
    if (!rem.isEmpty()) {
      unexplainedIntervals.getOrCreate(path, side).addSet(rem);
    }
  }

  let unpairedOldCount = 0;
  for (const [entry, beforeSet] of pairedBeforeByEntry) {
    const path = entry.before?.path;
    if (!path) continue;
    const rem = beforeSet.subtract(linkedPairedBefore.get(entry));
    const remCount = rem.countLines();
    if (remCount > 0) {
      unpairedOldCount += remCount;
      unexplainedIntervals.getOrCreate(path, 'before').addSet(rem);
    }
  }

  const unexplained: UnexplainedSpan[] = [];
  for (const { path, side, set } of unexplainedIntervals.entries()) {
    for (const range of set.toRanges()) {
      unexplained.push({ repo: repoAlias, path, side, lines: range });
    }
  }

  const eligibleFileEvents = [...allFileEvents.keys()];
  const pendingFileEvents = eligibleFileEvents.filter(k => !linkedFileEvents.has(k));

  for (const ek of pendingFileEvents) {
    const ev = allFileEvents.get(ek)!;
    unexplained.push(buildUnexplainedFileEventSpan(repoAlias, ev.entry, ev.event));
  }
  for (const nu of unverifiedNonUtf8Spans) {
    unexplained.push(nu);
  }

  const coverageSeverity =
    options.env === 'ci'
      ? (policy.effective.coverage?.severity.ci ?? 'error')
      : (policy.effective.coverage?.severity.local ?? 'warning');

  if (
    coverageSeverity !== 'off' &&
    (linkedCount < eligibleCount || pendingFileEvents.length > 0 || unpairedOldCount > 0)
  ) {
    diagnostics.push({
      code: 'coverage.pending',
      severity: coverageSeverity,
      message: `Unexplained changes remain: ${eligibleCount - linkedCount} code lines, ${pendingFileEvents.length} file events, ${unpairedOldCount} unpaired removed lines.`,
      repo: repoAlias,
      guide: guide.id,
    });
  }

  const { signalSummaries, signalDismissalSummaries } = evaluatePolicySignalsAndDismissals({
    env: options.env,
    repoAlias,
    guide,
    guidesPrefix,
    nonGuideFiles,
    regeneratedFiles,
    reachable,
    resolvedRefs,
    resolvedBlocksForFp,
    policy,
    effectiveTeamTemplate,
    ptrLoc,
    diagnostics,
  });

  const coverage: CoverageSummary = {
    eligible: eligibleCount,
    linked: linkedCount,
    fileEvents: eligibleFileEvents.length,
    linkedFileEvents: linkedFileEvents.size,
    excluded: [...excludedCountsByReason.values()],
  };

  let hasPartialOrUnavailableExternal = false;

  if (guide.tryLocally?.length) {
    const planRepoCwds: Record<string, string | undefined> = { [repoAlias]: options.cwd };
    const planReviewedCommits: Record<string, string | undefined> = headCommit ? { [repoAlias]: headCommit } : {};
    const projectIdForPlans = effectiveConfig?.project.id ?? targetPolicy.catalogId;
    for (const plan of guide.tryLocally) {
      if (plan.setup?.template?.repo && plan.setup.template.repo !== repoAlias && !planRepoCwds[plan.setup.template.repo]) {
        planRepoCwds[plan.setup.template.repo] = resolveClonePath(
          options.clones ?? null,
          projectIdForPlans,
          plan.setup.template.repo,
        );
      }
      for (const act of plan.actions ?? []) {
        if ('repo' in act && act.repo !== repoAlias && !planRepoCwds[act.repo]) {
          planRepoCwds[act.repo] = resolveClonePath(options.clones ?? null, projectIdForPlans, act.repo);
        }
      }
    }
    const unreviewedExternalPlanRepos = new Set<string>();
    for (const [extRepo, extCwd] of Object.entries(planRepoCwds)) {
      if (extRepo !== repoAlias && extCwd && !planReviewedCommits[extRepo]) {
        unreviewedExternalPlanRepos.add(extRepo);
        const extHead = resolveCommit(extCwd, 'HEAD');
        if (extHead) planReviewedCommits[extRepo] = extHead;
      }
    }
    for (const plan of guide.tryLocally) {
      const resolvedPlan = resolveLocalPlan({
        originRepo: repoAlias,
        originGuide: guide,
        plan,
        repoCwds: planRepoCwds,
        reviewedCommits: planReviewedCommits,
        allowDraftDiskReads: Boolean(options.draft),
        staticOnly: true,
      });
      for (const d of resolvedPlan.diagnostics) {
        if (d.code === 'setup.template-repo-unavailable') {
          hasPartialOrUnavailableExternal = true;
          diagnostics.push({ ...d, severity: 'warning', guide: guide.id });
          continue;
        }
        const fromUnreviewedExternal = Boolean(d.repo && d.repo !== repoAlias && unreviewedExternalPlanRepos.has(d.repo));
        if (fromUnreviewedExternal) {
          hasPartialOrUnavailableExternal = true;
          diagnostics.push({ ...d, severity: 'warning', guide: guide.id });
          continue;
        }
        if (d.severity === 'error') {
          diagnostics.push({
            ...d,
            severity: options.env === 'ci' ? 'error' : 'warning',
            guide: guide.id,
          });
        }
      }
    }
  }

  const owners: OwnerCheckSummary[] = [
    {
      repo: repoAlias,
      guide: guide.id,
      state: hasIncompleteDiff ? 'partial' : 'verified',
      scope: diff.scope,
      coverage,
    },
  ];
  const externalGuidesByRepo = new Map<string, Set<string>>();
  const recordExternalGuide = (repo: string, guideId?: string) => {
    if (repo === repoAlias) return;
    externalReposReferenced.add(repo);
    if (!guideId) return;
    const set = externalGuidesByRepo.get(repo) ?? new Set<string>();
    set.add(guideId);
    externalGuidesByRepo.set(repo, set);
  };
  for (const p of guide.coordination?.participants ?? []) recordExternalGuide(p.repo, p.guide);
  if (guide.coordination?.origin && guide.coordination.origin.repo !== repoAlias) {
    recordExternalGuide(guide.coordination.origin.repo, guide.coordination.origin.guide);
  }
  for (const flow of guide.flows ?? []) {
    for (const m of flow.sequence ?? []) {
      if (typeof m === 'object') recordExternalGuide(m.repo, m.guide);
    }
    for (const st of flow.steps ?? []) {
      if (typeof st === 'object') recordExternalGuide(st.repo, st.guide);
    }
  }
  for (const step of guide.steps) {
    const targets = step.refs
      ? step.refs
      : (step.content ?? [])
          .filter((i): i is { ref: string | { repo: string; guide: string; ref: string } } => 'ref' in i)
          .map(i => i.ref);
    for (const t of targets) {
      if (typeof t === 'object') recordExternalGuide(t.repo, t.guide);
    }
  }

  const visitedGuides = new Set<string>(options._visitedGuides ?? []);
  visitedGuides.add(`${repoAlias}\0${guide.id}`);
  const resolvedRepos = new Set<string>(options._resolvedRepos ?? []);
  resolvedRepos.add(repoAlias);
  for (const extRepo of externalReposReferenced) {
    const extPath = resolveClonePath(
      options.clones ?? null,
      effectiveConfig?.project.id ?? targetPolicy.catalogId,
      extRepo,
    );
    if (extPath && existsSync(extPath)) resolvedRepos.add(extRepo);
  }

  const seenDiagnosticKeys = new Set<string>(
    diagnostics.map(d => `${d.code}\0${d.repo ?? ''}\0${d.guide ?? ''}\0${d.path ?? ''}\0${d.message}`),
  );

  for (const extRepo of externalReposReferenced) {
    if (options._resolvedRepos?.has(extRepo)) continue;
    const extPath = resolveClonePath(
      options.clones ?? null,
      effectiveConfig?.project.id ?? targetPolicy.catalogId,
      extRepo,
    );
    if (!extPath || !existsSync(extPath)) {
      hasPartialOrUnavailableExternal = true;
      owners.push({ repo: extRepo, state: 'unavailable' });
      const noConfigHint = !effectiveConfig
        ? ` No .newview/config.yaml was found on the target branch (implicit alias "default"); run "newview init --alias ${extRepo}" if this is the local repository, or map "${extRepo}" in clones.yaml.`
        : '';
      diagnostics.push({
        code: 'repo.unavailable',
        severity: 'warning',
        message: `External repository "${extRepo}" is not mapped locally; its diff could not be verified.${noConfigHint}`,
        repo: extRepo,
      });
      continue;
    }

    const partGuideIds = [...(externalGuidesByRepo.get(extRepo) ?? [])];
    if (partGuideIds.length === 1) {
      const partGuideId = partGuideIds[0];
      if (visitedGuides.has(`${extRepo}\0${partGuideId}`)) continue;

      const candidates = discoverLocalParticipantGuide(extPath, partGuideId, {
        expectedRepo: extRepo,
        expectedChangeId: guide.changeId,
      });
      if (
        candidates.length === 1 &&
        candidates[0].guide &&
        candidates[0].codeRevision &&
        !candidates[0].duplicatePaths?.length &&
        !candidates[0].secretFindings?.length &&
        !candidates[0].unreadableTree
      ) {
        const cand = candidates[0];
        const partOutcome = runCheck({
          cwd: extPath,
          env: options.env,
          baseRef: cand.guide!.comparison.base,
          headRef: cand.codeRevision!,
          policyRef: cand.guide!.comparison.base,
          guidePath: cand.path,
          repoAlias: extRepo,
          clones: options.clones,
          _visitedGuides: visitedGuides,
          _resolvedRepos: resolvedRepos,
        });
        if (partOutcome.data?.owners.length) {
          owners.push(...partOutcome.data.owners.filter(o => o.repo === extRepo));
        } else {
          owners.push({
            repo: extRepo,
            guide: partGuideId,
            state: partOutcome.status === 'ok' ? 'verified' : 'partial',
          });
        }
        if (partOutcome.data?.unexplained.length) {
          unexplained.push(...partOutcome.data.unexplained);
        }
        if (partOutcome.data?.signals?.length) {
          signalSummaries.push(...partOutcome.data.signals);
        }
        if (partOutcome.data?.signalDismissals?.length) {
          signalDismissalSummaries.push(...partOutcome.data.signalDismissals);
        }
        if (partOutcome.data?.manualExclusions?.length) {
          manualExclusionSummaries.push(...partOutcome.data.manualExclusions);
        }
        if (partOutcome.data?.classifications?.length) {
          classificationSummaries.push(...partOutcome.data.classifications);
        }
        for (const d of partOutcome.diagnostics) {
          if (d.code === 'repo.unavailable' && d.repo && resolvedRepos.has(d.repo)) continue;
          const withRepo: Diagnostic = d.repo ? d : { ...d, repo: extRepo };
          const propagated: Diagnostic = withRepo.severity === 'error' ? { ...withRepo, severity: 'warning' } : withRepo;
          const dk = `${propagated.code}\0${propagated.repo ?? ''}\0${propagated.guide ?? ''}\0${propagated.path ?? ''}\0${propagated.message}`;
          if (!seenDiagnosticKeys.has(dk)) {
            seenDiagnosticKeys.add(dk);
            diagnostics.push(propagated);
          }
        }
        if (partOutcome.status !== 'ok') {
          hasPartialOrUnavailableExternal = true;
        }
        continue;
      }
    }

    hasPartialOrUnavailableExternal = true;
    owners.push({ repo: extRepo, state: 'partial' });
    diagnostics.push({
      code: 'repo.external-partial',
      severity: 'warning',
      message: `External repository "${extRepo}" is mapped locally, but its participant guide could not be uniquely resolved; verify in that checkout.`,
      repo: extRepo,
    });
  }

  const hasErrors = diagnostics.some(d => d.severity === 'error');
  const status: CheckOutcome['status'] = hasErrors
    ? 'failed'
    : hasIncompleteDiff || hasPartialOrUnavailableExternal
      ? 'partial'
      : 'ok';

  return {
    status,
    exitCode: hasErrors ? 1 : 0,
    diagnostics,
    data: {
      owners,
      unexplained,
      signals: signalSummaries,
      signalDismissals: signalDismissalSummaries,
      manualExclusions: manualExclusionSummaries,
      classifications: classificationSummaries,
    },
  };
}
