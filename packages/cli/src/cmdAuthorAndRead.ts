import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildStepContextPayload,
  computeDismissalFingerprint,
  computeExclusionFingerprint,
  encodeContextCandidates,
  expandRef,
  loadV1,
  parseAndScanV1,
  resolveClonePath,
  scanGuideSecrets,
  stringifyCompactYaml,
  VALID_V1_ID_RE,
  validateDocumentDiagnostics,
  type CliResult,
  type ClonesDoc,
  type ConfigDoc,
  type Diagnostic,
  type GuideDoc,
  type Step,
  type StepCodeSnippet,
  type SymbolInfo,
} from '@newview/core';
import {
  computeCommitDiff,
  computeDraftDiff,
  discoverLocalParticipantGuide,
  hashWorkingFileClean,
  isBareGitRepo,
  isSignalRuleDismissible,
  readBlobBytes,
  readStagedBlob,
  readTreeEntry,
  resolveCommit,
  resolveFileRefInDiff,
  resolveGuideRefForFingerprint,
  resolveMergeBase,
  resolveTargetPolicyForCheck,
  resolveTextSideInTarget,
  selectFromGit,
} from '@newview/git';
import { appendManualExclusionToGuideYaml, appendSignalDismissalToGuideYaml } from '@newview/engine';
import {
  asString,
  atomicWriteConfinedFile,
  inputError,
  normalizeRepoRelativePath,
  readGuideSourceFromScope,
  rebasePathToRepoRoot,
  resolveTargetRepoCwd,
  sanitizeErrorForDiagnostic,
  sanitizeTerminalText,
} from './cliShared.js';

export function handleDiff(cwd: string, flags: Record<string, string | boolean>): CliResult {
  const repoCtx = resolveTargetRepoCwd(cwd, asString(flags, 'repo'), asString(flags, 'clones'));
  if (repoCtx.error) {
    return { apiVersion: 1, command: 'diff', status: 'input-error', exitCode: 2, diagnostics: [repoCtx.error] };
  }

  const baseRef = asString(flags, 'base') ?? 'main';
  const baseCommit = resolveCommit(repoCtx.cwd, baseRef);
  if (!baseCommit) {
    return inputError('diff', 'git.base-unavailable', `Unable to resolve base revision "${baseRef}".`);
  }

  const isGuideStandardPath = (p: string): boolean =>
    p.length > 0 &&
    !p.startsWith('/') &&
    !p.endsWith('/') &&
    !p.includes('\\') &&
    !/[\x00-\x1f\x7f]/.test(p) &&
    !p.split('/').some(seg => !seg || seg === '.' || seg === '..');

  const collectNonStandardPathDiagnostics = (
    files: Array<{ before: { path: string } | null; after: { path: string } | null }>,
  ): Diagnostic[] => {
    const out: Diagnostic[] = [];
    const seen = new Set<string>();
    for (const f of files) {
      for (const p of [f.before?.path, f.after?.path]) {
        if (p && !isGuideStandardPath(p) && !seen.has(p)) {
          seen.add(p);
          out.push({
            code: 'diff.non-standard-path',
            severity: 'warning',
            message: `Repository path contains non-standard characters and cannot be anchored directly in a v1 guide: ${sanitizeTerminalText(p)}`,
            repo: repoCtx.repoAlias,
            path: p,
          });
        }
      }
    }
    return out;
  };

  const draft = asString(flags, 'draft');
  if (draft) {
    if (draft !== 'staged' && draft !== 'worktree') {
      return inputError('diff', 'cli.invalid-draft', `Expected --draft staged|worktree, got "${draft}".`);
    }
    const localHead = resolveCommit(repoCtx.cwd, 'HEAD');
    const mb = localHead ? resolveMergeBase(repoCtx.cwd, baseCommit, localHead) : { bases: [], unique: null };
    if (mb.bases.length > 1) {
      return inputError(
        'diff',
        'git.ambiguous-merge-base',
        `Multiple best merge bases (${mb.bases.length}) exist between ${baseCommit} and HEAD; pass an explicit unambiguous --base commit.`,
      );
    }
    const computed = computeDraftDiff(repoCtx.cwd, repoCtx.repoAlias, mb.unique ?? baseCommit, draft, {
      allowExternalFilters: flags['trust-filters'] === true,
    });
    const diagnostics = [...repoCtx.warnings, ...collectNonStandardPathDiagnostics(computed.files)];
    return {
      apiVersion: 1,
      command: 'diff',
      status: diagnostics.some(d => d.severity === 'warning') ? 'partial' : 'ok',
      exitCode: 0,
      diagnostics,
      data: {
        scope: computed.scope,
        files: computed.files.map(f => ({
          repo: f.repo,
          change: f.change,
          before: f.before ? { path: f.before.path, object: f.before.object, mode: f.before.mode, lines: f.before.lines } : null,
          after: f.after ? { path: f.after.path, object: f.after.object, mode: f.after.mode, lines: f.after.lines } : null,
        })),
      },
    };
  }

  const headRef = asString(flags, 'head') ?? 'HEAD';
  const headCommit = resolveCommit(repoCtx.cwd, headRef);
  if (!headCommit) {
    return inputError('diff', 'git.head-unavailable', `Unable to resolve head revision "${headRef}".`);
  }
  const mb = resolveMergeBase(repoCtx.cwd, baseCommit, headCommit);
  if (!mb.bases.length) {
    return inputError('diff', 'git.no-merge-base', `No common ancestor found between ${baseCommit} and ${headCommit}.`);
  }
  if (mb.bases.length > 1) {
    return inputError(
      'diff',
      'git.ambiguous-merge-base',
      `Multiple best merge bases (${mb.bases.length}) exist between ${baseCommit} and ${headCommit}; pass an explicit unambiguous --base commit.`,
    );
  }
  const computed = computeCommitDiff(repoCtx.cwd, repoCtx.repoAlias, baseCommit, headCommit, {
    mergeBase: mb.bases[0],
  });
  const diagnostics: Diagnostic[] = [
    ...repoCtx.warnings,
    ...computed.unreadableBlobs.map(ub => ({
      code: 'git.unreadable-blob',
      severity: 'warning' as const,
      message: `Unable to read ${ub.side} Git blob ${ub.oid} for "${ub.path}".`,
      repo: repoCtx.repoAlias,
      path: ub.path,
      side: ub.side,
    })),
    ...collectNonStandardPathDiagnostics(computed.files),
  ];
  return {
    apiVersion: 1,
    command: 'diff',
    status: diagnostics.some(d => d.severity === 'warning') ? 'partial' : 'ok',
    exitCode: 0,
    diagnostics,
    data: {
      scope: computed.scope,
      files: computed.files.map(f => ({
        repo: f.repo,
        change: f.change,
        before: f.before ? { path: f.before.path, object: f.before.object, mode: f.before.mode, lines: f.before.lines } : null,
        after: f.after ? { path: f.after.path, object: f.after.object, mode: f.after.mode, lines: f.after.lines } : null,
      })),
    },
  };
}

export function handleSelect(cwd: string, origCwd: string, flags: Record<string, string | boolean>): CliResult {
  const repoCtx = resolveTargetRepoCwd(cwd, asString(flags, 'repo'), asString(flags, 'clones'));
  if (repoCtx.error) {
    return { apiVersion: 1, command: 'select', status: 'input-error', exitCode: 2, diagnostics: [repoCtx.error] };
  }

  const rawPath = asString(flags, 'path');
  const side = asString(flags, 'side');
  const linesRaw = asString(flags, 'lines');
  if (!rawPath || !side || !linesRaw) {
    return inputError('select', 'cli.missing-args', 'select requires --path, --side before|after, and --lines FIRST:LAST.');
  }
  const rebasedPath = rebasePathToRepoRoot(rawPath, origCwd, repoCtx.cwd);
  const normPath = normalizeRepoRelativePath(rebasedPath);
  if (!normPath) {
    return inputError('select', 'cli.invalid-path', `Path "${rawPath}" is not a valid repository-relative path.`);
  }
  if (side !== 'before' && side !== 'after') {
    return inputError('select', 'cli.invalid-side', `Expected --side before|after, got "${side}".`);
  }
  const match = /^([1-9]\d*):([1-9]\d*)$/.exec(linesRaw);
  if (!match) {
    return inputError('select', 'cli.invalid-lines', `Expected --lines FIRST:LAST (1-based positive integers), got "${linesRaw}".`);
  }
  const firstLine = Number(match[1]);
  const lastLine = Number(match[2]);
  if (lastLine < firstLine) {
    return inputError('select', 'cli.reversed-lines', `Line range ${firstLine}:${lastLine} is reversed.`);
  }

  const draftRaw = asString(flags, 'draft');
  const headFlag = asString(flags, 'head');
  if (draftRaw && draftRaw !== 'staged' && draftRaw !== 'worktree') {
    return inputError('select', 'cli.invalid-draft', `Expected --draft staged|worktree, got "${draftRaw}".`);
  }
  if (draftRaw && headFlag) {
    return inputError('select', 'cli.conflicting-scope', 'Cannot combine --draft with --head in select.');
  }
  const draft = draftRaw as 'staged' | 'worktree' | undefined;

  const baseRef = asString(flags, 'base') ?? 'main';
  const headRef = headFlag ?? 'HEAD';
  let targetRevision: string | undefined;
  if (side === 'before') {
    const b = resolveCommit(repoCtx.cwd, baseRef);
    if (!b) return inputError('select', 'git.base-unavailable', `Unable to resolve base revision "${baseRef}".`);
    const h = resolveCommit(repoCtx.cwd, headRef);
    if (!h) {
      return inputError('select', 'git.head-unavailable', `Unable to resolve head revision "${headRef}".`);
    }
    const mb = resolveMergeBase(repoCtx.cwd, b, h);
    if (mb.bases.length === 0) {
      return inputError('select', 'git.no-merge-base', `No common ancestor found between ${b} and ${h}.`);
    }
    if (mb.bases.length > 1) {
      return inputError(
        'select',
        'git.ambiguous-merge-base',
        `Multiple best merge bases (${mb.bases.length}) exist between ${b} and ${h}; pass an explicit unambiguous --base commit.`,
      );
    }
    targetRevision = mb.bases[0];
  } else if (!draft) {
    const h = resolveCommit(repoCtx.cwd, headRef);
    if (!h) return inputError('select', 'git.head-unavailable', `Unable to resolve head revision "${headRef}".`);
    targetRevision = h;
  }

  const symbolName = asString(flags, 'symbol');
  const fileScope = flags['file-scope'] === true;
  if (symbolName && fileScope) {
    return inputError('select', 'cli.conflicting-scope', 'Cannot pass both --symbol and --file-scope.');
  }

  const roleRaw = asString(flags, 'role');
  if (roleRaw !== undefined && roleRaw !== 'change' && roleRaw !== 'context') {
    return inputError('select', 'cli.invalid-role', `Expected --role change|context, got "${roleRaw}".`);
  }
  const role = roleRaw as 'change' | 'context' | undefined;

  let symbol: SymbolInfo | null | undefined;
  const diagnostics: Diagnostic[] = [...repoCtx.warnings];
  if (fileScope) {
    symbol = null;
  } else if (symbolName) {
    symbol = { kind: asString(flags, 'symbol-kind') ?? 'function', name: symbolName };
  } else {
    diagnostics.push({
      code: 'select.symbol-unknown',
      severity: 'info',
      message: 'Enclosing symbol was not supplied; pass --symbol NAME or --file-scope before inserting into a guide.',
      repo: repoCtx.repoAlias,
      path: normPath,
      side,
    });
  }

  try {
    const res = selectFromGit({
      cwd: repoCtx.cwd,
      repo: repoCtx.repoAlias,
      revision: targetRevision,
      draft,
      side,
      ...(role ? { role } : {}),
      path: normPath,
      firstLine,
      lastLine,
      symbol,
      allowExternalFilters: flags['trust-filters'] === true,
    });
    return {
      apiVersion: 1,
      command: 'select',
      status: repoCtx.warnings.length > 0 ? 'partial' : 'ok',
      exitCode: 0,
      diagnostics,
      data: res as unknown as Record<string, unknown>,
    };
  } catch (err) {
    return inputError('select', 'select.invalid', sanitizeErrorForDiagnostic(err, 'Selection failed'), {
      repo: repoCtx.repoAlias,
      path: normPath,
      side,
    });
  }
}

function loadValidatedGuideForRead(
  command: 'outline' | 'step' | 'context',
  cwd: string,
  origCwd: string,
  guideArg: string | undefined,
  flags: Record<string, string | boolean>,
): {
  guide?: GuideDoc;
  repoCwd?: string;
  repoAlias?: string;
  relPath?: string;
  headCommit?: string;
  clones?: ClonesDoc | null;
  warnings?: Diagnostic[];
  projectId?: string;
  errorResult?: CliResult;
} {
  if (!guideArg) {
    return { errorResult: inputError(command, 'cli.missing-guide', `${command} requires a positional GUIDE path.`) };
  }
  const repoCtx = resolveTargetRepoCwd(cwd, asString(flags, 'repo'), asString(flags, 'clones'));
  if (repoCtx.error) {
    return {
      errorResult: {
        apiVersion: 1,
        command,
        status: 'input-error',
        exitCode: 2,
        diagnostics: [repoCtx.error],
      },
    };
  }
  const draftRaw = asString(flags, 'draft');
  if (draftRaw !== undefined && draftRaw !== 'staged' && draftRaw !== 'worktree') {
    return { errorResult: inputError(command, 'cli.invalid-draft', `Expected --draft staged|worktree, got "${draftRaw}".`) };
  }
  if (draftRaw && asString(flags, 'head')) {
    return { errorResult: inputError(command, 'cli.invalid-arguments', 'Cannot combine --draft with --head.') };
  }
  const draft = draftRaw as 'staged' | 'worktree' | undefined;
  const rebasedGuide = rebasePathToRepoRoot(guideArg, origCwd, repoCtx.cwd);
  const loaded = readGuideSourceFromScope(repoCtx.cwd, rebasedGuide, asString(flags, 'head'), draft);
  if (loaded.error || loaded.bytes === undefined || !loaded.relPath) {
    const diag: Diagnostic = loaded.error ?? {
      code: 'guide.unreadable',
      severity: 'error',
      message: `Unable to load guide "${guideArg}".`,
    };
    return {
      errorResult: {
        apiVersion: 1,
        command,
        status: 'input-error',
        exitCode: 2,
        diagnostics: [diag],
      },
    };
  }

  const lenientText = new TextDecoder('utf-8', { fatal: false }).decode(loaded.bytes);
  const secretFindings = scanGuideSecrets(lenientText, { file: loaded.relPath, kind: 'guide' });
  if (secretFindings.length) {
    return {
      errorResult: {
        apiVersion: 1,
        command,
        status: 'failed',
        exitCode: 1,
        diagnostics: secretFindings.map(f => ({
          code: 'secret.detected',
          severity: 'error',
          message: `Potential credential matched rule "${f.rule}". Refusing to disclose guide content.`,
          repo: repoCtx.repoAlias,
          path: loaded.relPath,
          line: f.line,
          column: f.column,
          rule: f.rule,
        })),
      },
    };
  }

  const validated = validateDocumentDiagnostics('guide', loaded.bytes, loaded.relPath);
  if (!validated.document) {
    const unsupported = validated.diagnostics.some(d => d.code === 'edition.unsupported');
    return {
      errorResult: {
        apiVersion: 1,
        command,
        status: unsupported ? 'input-error' : 'failed',
        exitCode: unsupported ? 2 : 1,
        diagnostics: validated.diagnostics.map(d => ({ ...d, repo: repoCtx.repoAlias })),
      },
    };
  }

  let projectId: string | undefined;
  const cfgPath = join(repoCtx.cwd, '.newview/config.yaml');
  if (existsSync(cfgPath)) {
    try {
      projectId = loadV1<ConfigDoc>('config', readFileSync(cfgPath)).project.id;
    } catch {
      // Optional for clone lookup
    }
  }

  return {
    guide: validated.document as GuideDoc,
    repoCwd: repoCtx.cwd,
    repoAlias: (validated.document as GuideDoc).repo,
    relPath: loaded.relPath,
    headCommit: loaded.headCommit,
    clones: repoCtx.clones,
    warnings: repoCtx.warnings,
    projectId,
  };
}

export function handleOutline(
  cwd: string,
  origCwd: string,
  positionals: string[],
  flags: Record<string, string | boolean>,
): CliResult {
  const loaded = loadValidatedGuideForRead('outline', cwd, origCwd, positionals[0], flags);
  if (loaded.errorResult || !loaded.guide) return loaded.errorResult!;
  const g = loaded.guide;
  const warnings = loaded.warnings ?? [];
  return {
    apiVersion: 1,
    command: 'outline',
    status: warnings.length > 0 ? 'partial' : 'ok',
    exitCode: 0,
    diagnostics: warnings,
    data: {
      repo: g.repo,
      guide: g.id,
      ...(g.entry !== undefined ? { entry: g.entry } : {}),
      flows: g.flows ?? [],
      steps: g.steps.map(s => ({ id: s.id, title: s.title })),
    },
  };
}

function createVerifiedBlockResolver(options: {
  repoCwd: string;
  guide: GuideDoc;
  step: Step;
  baseCommit: string | null;
  headCommit: string | null;
  draftMode?: 'staged' | 'worktree';
  allowExternalFilters?: boolean;
  clones?: ClonesDoc | null;
  projectId?: string;
  initialWarnings?: Diagnostic[];
}) {
  const { repoCwd, guide, step, baseCommit, headCommit, draftMode, allowExternalFilters, clones, projectId } = options;
  const diagnostics: Diagnostic[] = [...(options.initialWarnings ?? [])];
  let hasUnverified = false;
  let cachedDiffFiles: ReturnType<typeof computeCommitDiff>['files'] | null = null;

  const effectiveBase = (() => {
    if (!baseCommit) return null;
    const rhs = draftMode ? resolveCommit(repoCwd, 'HEAD') : headCommit;
    if (!rhs) return baseCommit;
    const mb = resolveMergeBase(repoCwd, baseCommit, rhs);
    return mb.unique ?? baseCommit;
  })();

  const getDiffFiles = () => {
    if (cachedDiffFiles !== null) return cachedDiffFiles;
    if (draftMode && effectiveBase) {
      cachedDiffFiles = computeDraftDiff(repoCwd, guide.repo, effectiveBase, draftMode, {
        allowExternalFilters: Boolean(allowExternalFilters),
      }).files;
    } else if (effectiveBase && headCommit) {
      cachedDiffFiles = computeCommitDiff(repoCwd, guide.repo, baseCommit!, headCommit, {
        mergeBase: effectiveBase,
      }).files;
    } else {
      cachedDiffFiles = [];
    }
    return cachedDiffFiles;
  };

  const resolveRefInRepo = (
    targetCwd: string,
    ownerGuide: GuideDoc,
    refId: string,
    ownerBase: string | null,
    ownerHead: string | null,
    ownerDraft?: 'staged' | 'worktree',
    getOwnerDiffFiles?: () => ReturnType<typeof computeCommitDiff>['files'],
  ): { status: 'verified' | 'unavailable' | 'ambiguous' | 'stale'; snippet: StepCodeSnippet } => {
    const raw = ownerGuide.refs?.[refId];
    if (!raw) {
      hasUnverified = true;
      diagnostics.push({
        code: 'ref.unavailable',
        severity: 'warning',
        message: `Reference "${refId}" is missing from guide "${ownerGuide.id}".`,
        repo: ownerGuide.repo,
        guide: ownerGuide.id,
        step: step.id,
      });
      return {
        status: 'unavailable',
        snippet: {
          repo: ownerGuide.repo,
          ref: refId,
          role: 'context',
          path: refId,
          symbol: null,
          before: null,
          after: null,
          unavailable: `Reference "${refId}" is missing from guide "${ownerGuide.id}".`,
        },
      };
    }

    const expanded = expandRef(ownerGuide, raw);
    let effectiveCwd = targetCwd;
    if (expanded.repo !== ownerGuide.repo) {
      const mapped = resolveClonePath(clones ?? null, projectId, expanded.repo);
      if (!mapped || !existsSync(mapped)) {
        hasUnverified = true;
        diagnostics.push({
          code: 'ref.external-unavailable',
          severity: 'warning',
          message: `Foreign block "${refId}" in repository "${expanded.repo}" is unavailable locally.`,
          repo: expanded.repo,
        });
        return {
          status: 'unavailable',
          snippet: {
            repo: expanded.repo,
            ref: refId,
            role: expanded.role,
            path: expanded.after?.path ?? expanded.before?.path ?? refId,
            symbol: expanded.kind === 'text' ? (expanded.after?.symbol ?? expanded.before?.symbol ?? null) : null,
            before: null,
            after: null,
            unavailable: `Foreign repository "${expanded.repo}" is not mapped locally.`,
          },
        };
      }
      effectiveCwd = mapped;
    }

    if (expanded.kind === 'file') {
      if (!ownerBase && expanded.repo === ownerGuide.repo) {
        hasUnverified = true;
        const reason = 'Comparison base commit is unavailable to verify file event.';
        diagnostics.push({
          code: 'ref.unavailable',
          severity: 'warning',
          message: `Block "${refId}" status is unavailable: ${reason}`,
          repo: expanded.repo,
          guide: ownerGuide.id,
          step: step.id,
        });
        return {
          status: 'unavailable',
          snippet: {
            repo: expanded.repo,
            ref: refId,
            kind: 'file',
            change: expanded.change,
            role: expanded.role,
            path: expanded.after?.path ?? expanded.before?.path ?? refId,
            symbol: null,
            before: null,
            after: null,
            unavailable: reason,
          },
        };
      }
      const diffEntries =
        expanded.repo === ownerGuide.repo ? (getOwnerDiffFiles ? getOwnerDiffFiles() : getDiffFiles()) : [];
      const fres = resolveFileRefInDiff(
        effectiveCwd,
        expanded,
        diffEntries,
        ownerBase ?? (expanded.before?.revision ?? ''),
        ownerDraft ? undefined : (ownerHead ?? expanded.after?.revision ?? undefined),
      );
      if (fres.status !== 'verified') {
        hasUnverified = true;
        const reason = fres.reason ?? `File reference is ${fres.status}.`;
        diagnostics.push({
          code: `ref.${fres.status}`,
          severity: 'warning',
          message: `Block "${refId}" status is ${fres.status}: ${reason}`,
          repo: expanded.repo,
          guide: ownerGuide.id,
          step: step.id,
        });
        return {
          status: fres.status,
          snippet: {
            repo: expanded.repo,
            ref: refId,
            kind: 'file',
            change: expanded.change,
            role: expanded.role,
            path: expanded.after?.path ?? expanded.before?.path ?? refId,
            symbol: null,
            before: null,
            after: null,
            unavailable: reason,
          },
        };
      }
      return {
        status: 'verified',
        snippet: {
          repo: expanded.repo,
          ref: refId,
          kind: 'file',
          change: expanded.change,
          role: expanded.role,
          path: expanded.after?.path ?? expanded.before?.path ?? refId,
          symbol: null,
          before: expanded.before
            ? {
                path: expanded.before.path,
                mode: expanded.before.mode,
                object: expanded.before.object,
                ...(expanded.before.revision ?? ownerBase ? { revision: expanded.before.revision ?? ownerBase! } : {}),
              }
            : null,
          after: expanded.after
            ? {
                path: expanded.after.path,
                mode: expanded.after.mode,
                object: expanded.after.object,
                ...(!ownerDraft && (expanded.after.revision ?? ownerHead)
                  ? { revision: expanded.after.revision ?? ownerHead! }
                  : {}),
                ...(ownerDraft ? { scope: ownerDraft } : {}),
              }
            : null,
        },
      };
    }

    let overallStatus: 'verified' | 'unavailable' | 'ambiguous' | 'stale' = 'verified';

    const resolveAfterPathWithRenames = (
      authoredPath: string,
      checkExists: (candidatePath: string) => boolean,
    ): string => {
      if (checkExists(authoredPath)) return authoredPath;
      if (expanded.repo !== ownerGuide.repo) return authoredPath;
      const diffEntries = getOwnerDiffFiles ? getOwnerDiffFiles() : getDiffFiles();
      for (const f of diffEntries) {
        if (f.before?.path === authoredPath && f.after?.path && checkExists(f.after.path)) {
          return f.after.path;
        }
      }
      return authoredPath;
    };

    const resolveSide = (
      side: typeof expanded.before,
      targetCommit: string | null,
      isAfter: boolean,
    ): StepCodeSnippet['before'] => {
      if (!side) return null;
      const useDraft = isAfter && Boolean(ownerDraft) && expanded.repo === ownerGuide.repo;

      if (useDraft) {
        const readDraftTarget = (candPath: string): { oid: string | null; bytes: Buffer | null } => {
          if (ownerDraft === 'staged') {
            const staged = readStagedBlob(effectiveCwd, candPath);
            return staged ? { oid: staged.oid, bytes: staged.bytes } : { oid: null, bytes: null };
          }
          const abs = join(effectiveCwd, candPath);
          if (existsSync(abs)) {
            try {
              const cleaned = hashWorkingFileClean(effectiveCwd, candPath, undefined, {
                allowExternalFilters: Boolean(allowExternalFilters),
              });
              if (cleaned.mode !== '120000') {
                return { oid: cleaned.oid, bytes: cleaned.bytes };
              }
            } catch {
              return { oid: null, bytes: null };
            }
          }
          return { oid: null, bytes: null };
        };

        const resolvedPath = resolveAfterPathWithRenames(side.path, p => readDraftTarget(p).oid !== null);
        const { oid: targetOid, bytes: targetBytes } = readDraftTarget(resolvedPath);
        const r = resolveTextSideInTarget(effectiveCwd, side, resolvedPath, targetOid, targetBytes);
        if (r.status === 'verified' && r.selectedLines && r.lines) {
          return {
            path: r.path,
            scope: ownerDraft,
            symbol: side.symbol,
            lines: r.lines,
            code: r.selectedLines.join(''),
          };
        }
        overallStatus = overallStatus === 'verified' ? r.status : overallStatus;
        hasUnverified = true;
        diagnostics.push({
          code: `ref.${r.status}`,
          severity: 'warning',
          message: `Block "${refId}" (after, ${ownerDraft}): ${r.reason ?? r.status}`,
          repo: expanded.repo,
          path: resolvedPath,
          side: 'after',
          guide: ownerGuide.id,
          step: step.id,
        });
        return {
          path: resolvedPath,
          scope: ownerDraft,
          symbol: side.symbol,
          lines: side.lines,
          unavailable: r.reason ?? `Selection is ${r.status} in ${ownerDraft} draft.`,
        };
      }

      const rev = expanded.repo !== ownerGuide.repo ? (side.revision ?? null) : (targetCommit ?? side.revision ?? null);
      if (rev) {
        const resolvedPath = isAfter
          ? resolveAfterPathWithRenames(side.path, p => Boolean(readTreeEntry(effectiveCwd, rev, p)))
          : side.path;
        const te = readTreeEntry(effectiveCwd, rev, resolvedPath);
        const bytes = te ? readBlobBytes(effectiveCwd, te.oid) : null;
        const r = resolveTextSideInTarget(effectiveCwd, side, resolvedPath, te?.oid ?? null, bytes);
        if (r.status === 'verified' && r.selectedLines && r.lines) {
          return {
            path: r.path,
            revision: rev,
            scope: 'commits' as const,
            symbol: side.symbol,
            lines: r.lines,
            code: r.selectedLines.join(''),
          };
        }
        overallStatus = overallStatus === 'verified' ? r.status : overallStatus;
        hasUnverified = true;
        diagnostics.push({
          code: `ref.${r.status}`,
          severity: 'warning',
          message: `Block "${refId}" (${isAfter ? 'after' : 'before'}): ${r.reason ?? r.status}`,
          repo: expanded.repo,
          path: resolvedPath,
          side: isAfter ? 'after' : 'before',
          guide: ownerGuide.id,
          step: step.id,
        });
        return {
          path: resolvedPath,
          revision: rev,
          symbol: side.symbol,
          lines: side.lines,
          unavailable: r.reason ?? `Selection is ${r.status} at compared revision.`,
        };
      }

      overallStatus = overallStatus === 'verified' ? 'unavailable' : overallStatus;
      hasUnverified = true;
      const missingRevReason = isAfter
        ? 'Comparison head revision is unavailable locally to verify selection.'
        : `Comparison base "${ownerGuide.comparison.base}" is unavailable locally to verify selection.`;
      diagnostics.push({
        code: isAfter ? 'git.head-unavailable' : 'git.base-unavailable',
        severity: 'warning',
        message: `Block "${refId}" (${isAfter ? 'after' : 'before'}): ${missingRevReason}`,
        repo: expanded.repo,
        path: side.path,
        side: isAfter ? 'after' : 'before',
        guide: ownerGuide.id,
        step: step.id,
      });
      return {
        path: side.path,
        symbol: side.symbol,
        lines: side.lines,
        unavailable: missingRevReason,
      };
    };

    const before = resolveSide(expanded.before, ownerBase, false);
    const after = resolveSide(expanded.after, ownerHead, true);
    return {
      status: overallStatus,
      snippet: {
        repo: expanded.repo,
        ref: refId,
        kind: 'text',
        role: expanded.role,
        path: expanded.after?.path ?? expanded.before?.path ?? refId,
        symbol: expanded.after?.symbol ?? expanded.before?.symbol ?? null,
        before,
        after,
      },
    };
  };

  const resolveExternalTarget = (
    target: { repo: string; guide: string; ref: string },
  ): { status: 'verified' | 'unavailable' | 'ambiguous' | 'stale'; snippet: StepCodeSnippet } => {
    const extCwd = resolveClonePath(clones ?? null, projectId, target.repo);
    if (extCwd && existsSync(extCwd)) {
      const candidates = discoverLocalParticipantGuide(extCwd, target.guide, {
        expectedRepo: target.repo,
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
        const extGuide = cand.guide!;
        const extBase = resolveCommit(extCwd, extGuide.comparison.base);
        const extHead = cand.codeRevision!;
        let extDiffCache: ReturnType<typeof computeCommitDiff>['files'] | null = null;
        return resolveRefInRepo(extCwd, extGuide, target.ref, extBase, extHead, undefined, () => {
          if (extDiffCache !== null) return extDiffCache;
          extDiffCache = extBase ? computeCommitDiff(extCwd, extGuide.repo, extBase, extHead).files : [];
          return extDiffCache;
        });
      }
    }
    hasUnverified = true;
    const displayId = `${target.repo}/${target.guide}#${target.ref}`;
    diagnostics.push({
      code: 'ref.external-unavailable',
      severity: 'warning',
      message: `Foreign block ${displayId} could not be resolved from local clones.`,
      repo: target.repo,
      guide: target.guide,
    });
    return {
      status: 'unavailable',
      snippet: {
        repo: target.repo,
        ref: displayId,
        role: 'context',
        path: displayId,
        symbol: null,
        before: null,
        after: null,
        unavailable: `Foreign block ${displayId} is unavailable locally.`,
      },
    };
  };

  return {
    diagnostics,
    get hasUnverified() {
      return hasUnverified;
    },
    resolveLocal: (refId: string) =>
      resolveRefInRepo(repoCwd, guide, refId, effectiveBase, draftMode ? null : headCommit, draftMode, getDiffFiles),
    resolveExternal: resolveExternalTarget,
  };
}

function resolveStepOrContextScope(
  command: 'step' | 'context',
  repoCwd: string,
  guide: GuideDoc,
  loadedHeadCommit: string | undefined,
  flags: Record<string, string | boolean>,
  draftMode?: 'staged' | 'worktree',
): { baseCommit: string | null; headCommit: string | null; errorResult?: CliResult } {
  const explicitHead = asString(flags, 'head');
  const explicitBase = asString(flags, 'base');

  const headCommit = loadedHeadCommit ?? resolveCommit(repoCwd, explicitHead ?? guide.comparison.head ?? 'HEAD');
  if (explicitHead && !draftMode && !headCommit) {
    return {
      baseCommit: null,
      headCommit: null,
      errorResult: inputError(command, 'git.head-unavailable', `Unable to resolve head revision "${explicitHead}".`),
    };
  }

  const baseCommit = resolveCommit(repoCwd, explicitBase ?? guide.comparison.base);
  if (explicitBase && !baseCommit) {
    return {
      baseCommit: null,
      headCommit,
      errorResult: inputError(command, 'git.base-unavailable', `Unable to resolve base revision "${explicitBase}".`),
    };
  }

  const rhs = draftMode ? resolveCommit(repoCwd, 'HEAD') : headCommit;
  if (baseCommit && rhs) {
    const mb = resolveMergeBase(repoCwd, baseCommit, rhs);
    if (mb.bases.length > 1) {
      return {
        baseCommit,
        headCommit,
        errorResult: inputError(
          command,
          'git.ambiguous-merge-base',
          `Multiple best merge bases (${mb.bases.length}) exist between ${baseCommit} and ${rhs}; pass an explicit unambiguous --base commit.`,
        ),
      };
    }
  }

  return { baseCommit, headCommit };
}

export function handleStep(
  cwd: string,
  origCwd: string,
  positionals: string[],
  flags: Record<string, string | boolean>,
): CliResult {
  const stepId = asString(flags, 'step');
  if (!stepId) return inputError('step', 'cli.missing-step', 'step requires --step ID.');
  const draftFlag = asString(flags, 'draft');
  if (draftFlag && draftFlag !== 'staged' && draftFlag !== 'worktree') {
    return inputError('step', 'cli.invalid-draft', `Expected --draft staged|worktree, got "${draftFlag}".`);
  }
  const loaded = loadValidatedGuideForRead('step', cwd, origCwd, positionals[0], flags);
  if (loaded.errorResult || !loaded.guide || !loaded.repoCwd) return loaded.errorResult!;
  const g = loaded.guide;
  const step = g.steps.find(s => s.id === stepId);
  if (!step) {
    return inputError('step', 'step.not-found', `Step "${stepId}" does not exist in guide "${g.id}".`, {
      repo: g.repo,
      guide: g.id,
      step: stepId,
    });
  }

  const draftMode = draftFlag as 'staged' | 'worktree' | undefined;
  const scope = resolveStepOrContextScope('step', loaded.repoCwd, g, loaded.headCommit, flags, draftMode);
  if (scope.errorResult) return scope.errorResult;

  const resolver = createVerifiedBlockResolver({
    repoCwd: loaded.repoCwd,
    guide: g,
    step,
    baseCommit: scope.baseCommit,
    headCommit: scope.headCommit,
    draftMode,
    allowExternalFilters: flags['trust-filters'] === true,
    clones: loaded.clones,
    projectId: loaded.projectId,
    initialWarnings: loaded.warnings,
  });

  const targets = step.refs
    ? step.refs
    : (step.content ?? [])
        .filter((i): i is { ref: string | { repo: string; guide: string; ref: string } } => 'ref' in i)
        .map(i => i.ref);

  const blocks: Array<{
    repo: string;
    guide?: string;
    ref: string;
    status: 'verified' | 'unavailable' | 'ambiguous' | 'stale';
  }> = [];
  for (const t of targets) {
    if (typeof t === 'string') {
      const r = resolver.resolveLocal(t);
      blocks.push({ repo: r.snippet.repo, guide: g.id, ref: t, status: r.status });
    } else if (t.repo === g.repo && t.guide === g.id) {
      const r = resolver.resolveLocal(t.ref);
      blocks.push({ repo: r.snippet.repo, guide: g.id, ref: t.ref, status: r.status });
    } else {
      const r = resolver.resolveExternal(t);
      blocks.push({ repo: t.repo, guide: t.guide, ref: t.ref, status: r.status });
    }
  }

  const anyUnverified =
    resolver.hasUnverified ||
    blocks.some(b => b.status !== 'verified') ||
    resolver.diagnostics.some(d => d.severity === 'warning');
  return {
    apiVersion: 1,
    command: 'step',
    status: anyUnverified ? 'partial' : 'ok',
    exitCode: 0,
    diagnostics: resolver.diagnostics,
    data: { repo: g.repo, guide: g.id, step, blocks },
  };
}

export function handleContext(
  cwd: string,
  origCwd: string,
  positionals: string[],
  flags: Record<string, string | boolean>,
): CliResult {
  const stepId = asString(flags, 'step');
  if (!stepId) return inputError('context', 'cli.missing-step', 'context requires --step ID.');
  const formatFlag = asString(flags, 'format');
  if (formatFlag && formatFlag !== 'yaml' && formatFlag !== 'toon') {
    return inputError('context', 'cli.invalid-format', `Expected --format yaml|toon, got "${formatFlag}".`);
  }
  const draftFlag = asString(flags, 'draft');
  if (draftFlag && draftFlag !== 'staged' && draftFlag !== 'worktree') {
    return inputError('context', 'cli.invalid-draft', `Expected --draft staged|worktree, got "${draftFlag}".`);
  }
  const loaded = loadValidatedGuideForRead('context', cwd, origCwd, positionals[0], flags);
  if (loaded.errorResult || !loaded.guide || !loaded.repoCwd) return loaded.errorResult!;
  const g = loaded.guide;
  const step = g.steps.find(s => s.id === stepId);
  if (!step) {
    return inputError('context', 'step.not-found', `Step "${stepId}" does not exist in guide "${g.id}".`, {
      repo: g.repo,
      guide: g.id,
      step: stepId,
    });
  }

  const draftMode = draftFlag as 'staged' | 'worktree' | undefined;
  const scope = resolveStepOrContextScope('context', loaded.repoCwd, g, loaded.headCommit, flags, draftMode);
  if (scope.errorResult) return scope.errorResult;

  const resolver = createVerifiedBlockResolver({
    repoCwd: loaded.repoCwd,
    guide: g,
    step,
    baseCommit: scope.baseCommit,
    headCommit: scope.headCommit,
    draftMode,
    allowExternalFilters: flags['trust-filters'] === true,
    clones: loaded.clones,
    projectId: loaded.projectId,
    initialWarnings: loaded.warnings,
  });

  const payload = buildStepContextPayload(
    g,
    step,
    refId => resolver.resolveLocal(refId).snippet,
    target => resolver.resolveExternal(target).snippet,
  );
  const candidates = encodeContextCandidates(payload);

  const anyBlockUnavailable = payload.blocks.some(
    b => Boolean(b.unavailable) || Boolean(b.before?.unavailable) || Boolean(b.after?.unavailable),
  );
  const isPartial =
    resolver.hasUnverified ||
    anyBlockUnavailable ||
    resolver.diagnostics.some(d => d.severity === 'warning');

  const data: Record<string, unknown> = {
    tokenizer: candidates.tokenizer,
    counts: candidates.counts,
    fewest: candidates.fewest,
  };
  if (formatFlag === 'yaml') {
    data.format = 'yaml';
    data.text = candidates.yaml;
  } else if (formatFlag === 'toon') {
    data.format = 'toon';
    data.text = candidates.toon;
  }

  return {
    apiVersion: 1,
    command: 'context',
    status: isPartial ? 'partial' : 'ok',
    exitCode: 0,
    diagnostics: resolver.diagnostics,
    data,
  };
}

export function handleDismiss(
  cwd: string,
  origCwd: string,
  positionals: string[],
  flags: Record<string, string | boolean>,
): CliResult {
  const guideArg = positionals[0];
  if (!guideArg) {
    return inputError('dismiss', 'cli.missing-guide', 'dismiss requires a positional GUIDE path.');
  }
  const kindRaw = (asString(flags, 'kind') ?? 'signal').trim();
  if (kindRaw !== 'signal' && kindRaw !== 'exclusion') {
    return inputError('dismiss', 'cli.invalid-arguments', `Expected --kind signal|exclusion, got "${kindRaw}".`);
  }
  const kind: 'signal' | 'exclusion' = kindRaw;
  const ruleArg = asString(flags, 'rule')?.trim();
  const refArg = asString(flags, 'ref')?.trim();
  const reasonArg = asString(flags, 'reason')?.trim();
  const idFlag = asString(flags, 'id')?.trim();
  const write = flags.write === true;
  if (!ruleArg || !refArg || !reasonArg) {
    return inputError('dismiss', 'cli.missing-args', 'dismiss requires --rule, --ref, and --reason.');
  }
  if (idFlag !== undefined && !VALID_V1_ID_RE.test(idFlag)) {
    return inputError('dismiss', 'cli.invalid-arguments', `Dismissal --id "${idFlag}" must match [A-Za-z0-9][A-Za-z0-9._-]*.`);
  }

  const draftRaw = asString(flags, 'draft');
  const headFlag = asString(flags, 'head');
  if (draftRaw !== undefined && draftRaw !== 'staged' && draftRaw !== 'worktree') {
    return inputError('dismiss', 'cli.invalid-draft', `Expected --draft staged|worktree, got "${draftRaw}".`);
  }
  if (draftRaw && headFlag) {
    return inputError('dismiss', 'cli.conflicting-scope', 'Cannot combine --draft with --head in dismiss.');
  }
  if (write && headFlag) {
    return inputError(
      'dismiss',
      'cli.conflicting-scope',
      'Cannot combine --write with --head in dismiss; omit --head to edit the working copy.',
    );
  }

  const repoCtx = resolveTargetRepoCwd(cwd, asString(flags, 'repo'), asString(flags, 'clones'));
  if (repoCtx.error) {
    return { apiVersion: 1, command: 'dismiss', status: 'input-error', exitCode: 2, diagnostics: [repoCtx.error] };
  }
  if (write && isBareGitRepo(repoCtx.cwd)) {
    return inputError(
      'dismiss',
      'git.bare-unsupported',
      'Command "dismiss --write" requires a Git worktree and cannot modify a bare repository.',
    );
  }

  const reasonSecrets = scanGuideSecrets(reasonArg, { file: 'dismiss-reason', kind: 'guide' });
  if (reasonSecrets.length > 0) {
    return {
      apiVersion: 1,
      command: 'dismiss',
      status: 'failed',
      exitCode: 1,
      diagnostics: reasonSecrets.map(s => ({
        code: 'secret.detected',
        severity: 'error' as const,
        message: `Dismissal --reason matched secret rule "${s.rule}"; remove sensitive values before proceeding.`,
        repo: repoCtx.repoAlias,
        rule: s.rule,
      })),
    };
  }

  const draft = (draftRaw as 'staged' | 'worktree' | undefined) ?? (write ? 'worktree' : undefined);
  const rebasedGuide = rebasePathToRepoRoot(guideArg, origCwd, repoCtx.cwd);
  const loaded = readGuideSourceFromScope(repoCtx.cwd, rebasedGuide, headFlag, draft);
  if (loaded.error || loaded.bytes === undefined || !loaded.relPath) {
    return {
      apiVersion: 1,
      command: 'dismiss',
      status: 'input-error',
      exitCode: 2,
      diagnostics: [
        loaded.error ?? {
          code: 'guide.unreadable',
          severity: 'error',
          message: `Unable to load guide "${guideArg}".`,
        },
      ],
    };
  }

  const guideText = new TextDecoder('utf-8', { fatal: false }).decode(loaded.bytes);
  const preScan = parseAndScanV1<GuideDoc>('guide', guideText, { file: loaded.relPath });
  if (preScan.secrets.length > 0) {
    return {
      apiVersion: 1,
      command: 'dismiss',
      status: 'failed',
      exitCode: 1,
      diagnostics: preScan.secrets.map(f => ({
        code: 'secret.detected',
        severity: 'error' as const,
        message: `Potential credential matched rule "${f.rule}". Refusing to inspect or edit guide.`,
        repo: repoCtx.repoAlias,
        path: loaded.relPath,
        line: f.line,
        column: f.column,
        rule: f.rule,
      })),
    };
  }
  if (!preScan.document) {
    return {
      apiVersion: 1,
      command: 'dismiss',
      status: 'failed',
      exitCode: 1,
      diagnostics: preScan.diagnostics.map(d => ({ ...d, repo: repoCtx.repoAlias })),
    };
  }
  const guide = preScan.document;

  if (!guide.refs || !Object.prototype.hasOwnProperty.call(guide.refs, refArg)) {
    return inputError('dismiss', 'dismiss.ref-not-found', `Reference "${refArg}" does not exist in guide "${guide.id}".`, {
      repo: guide.repo,
      path: loaded.relPath,
    });
  }

  const baseRef = asString(flags, 'base') ?? guide.comparison?.base ?? 'main';
  const policyRes = resolveTargetPolicyForCheck({
    cwd: repoCtx.cwd,
    policyRef: asString(flags, 'policy-ref'),
    baseRef,
    repoAlias: repoCtx.repoAlias,
    clones: repoCtx.clones,
  });
  if (!policyRes.policy) {
    return {
      apiVersion: 1,
      command: 'dismiss',
      status: 'failed',
      exitCode: 1,
      diagnostics: [...repoCtx.warnings, ...policyRes.diagnostics],
    };
  }

  const diagnostics: Diagnostic[] = [...repoCtx.warnings, ...policyRes.diagnostics];
  let resolvedRuleId = ruleArg;

  if (kind === 'signal') {
    const policyRules = policyRes.policy.effective.rules ?? [];
    const matchingRules = policyRules.filter(r => r.id === ruleArg || r.when?.signal === ruleArg);
    if (matchingRules.length === 0) {
      return {
        apiVersion: 1,
        command: 'dismiss',
        status: 'failed',
        exitCode: 1,
        diagnostics: [
          ...diagnostics,
          {
            code: 'dismiss.rule-not-found',
            severity: 'error',
            message: `No policy signal rule matched "${ruleArg}".`,
            repo: guide.repo,
            rule: ruleArg,
          },
        ],
      };
    }
    const signalId = matchingRules.find(r => r.when?.signal)?.when?.signal;
    if (!signalId) {
      return {
        apiVersion: 1,
        command: 'dismiss',
        status: 'failed',
        exitCode: 1,
        diagnostics: [
          ...diagnostics,
          {
            code: 'dismiss.not-a-signal-rule',
            severity: 'error',
            message: `Policy rule "${ruleArg}" is not triggered by a signal and cannot be dismissed.`,
            repo: guide.repo,
            rule: ruleArg,
          },
        ],
      };
    }
    resolvedRuleId = signalId;

    const allRulesForSignal = policyRules.filter(r => r.when?.signal === signalId);
    const dismissibleRules = allRulesForSignal.filter(r =>
      isSignalRuleDismissible(r, policyRes.teamRuleIds, policyRes.policy!),
    );
    const nonDismissibleRules = allRulesForSignal.filter(
      r => !isSignalRuleDismissible(r, policyRes.teamRuleIds, policyRes.policy!),
    );
    if (dismissibleRules.length === 0) {
      return {
        apiVersion: 1,
        command: 'dismiss',
        status: 'failed',
        exitCode: 1,
        diagnostics: [
          ...diagnostics,
          {
            code: 'dismiss.not-dismissible',
            severity: 'error',
            message: `Policy signal "${signalId}" does not allow dismissals under the effective policy.`,
            repo: guide.repo,
            rule: signalId,
          },
        ],
      };
    }
    if (nonDismissibleRules.length > 0) {
      diagnostics.push({
        code: 'dismiss.mixed-signal-rules',
        severity: 'warning',
        message: `Signal "${signalId}" is shared by dismissible rule(s) (${dismissibleRules.map(r => r.id).join(', ')}) and mandatory non-dismissible rule(s) (${nonDismissibleRules.map(r => r.id).join(', ')}); mandatory rules still require linked evidence.`,
        repo: guide.repo,
        rule: signalId,
      });
    }
  } else {
    const excl = (policyRes.policy.effective.exclusions ?? []).find(e => e.id === ruleArg);
    if (!excl) {
      return {
        apiVersion: 1,
        command: 'dismiss',
        status: 'failed',
        exitCode: 1,
        diagnostics: [
          ...diagnostics,
          {
            code: 'dismiss.exclusion-not-found',
            severity: 'error',
            message: `No policy exclusion rule matched "${ruleArg}".`,
            repo: guide.repo,
            rule: ruleArg,
          },
        ],
      };
    }
    if (excl.kind !== 'manual') {
      return {
        apiVersion: 1,
        command: 'dismiss',
        status: 'failed',
        exitCode: 1,
        diagnostics: [
          ...diagnostics,
          {
            code: 'dismiss.not-manual-exclusion',
            severity: 'error',
            message: `Exclusion rule "${ruleArg}" has kind "${excl.kind}"; only "manual" exclusions accept guide entries.`,
            repo: guide.repo,
            rule: ruleArg,
          },
        ],
      };
    }
  }

  const fp = resolveGuideRefForFingerprint({
    cwd: repoCtx.cwd,
    repoAlias: guide.repo,
    guide,
    refId: refArg,
    baseRef,
    headRef: headFlag,
    draft,
    allowCleanFilter: true,
    allowExternalFilters: flags['trust-filters'] === true,
  });
  if (!fp.ok || !fp.projected) {
    return {
      apiVersion: 1,
      command: 'dismiss',
      status: 'failed',
      exitCode: 1,
      diagnostics: [
        ...diagnostics,
        ...(fp.diagnostics.length > 0
          ? fp.diagnostics
          : [
              {
                code: 'dismiss.fingerprint-unavailable',
                severity: 'error' as const,
                message: `Unable to compute deterministic fingerprint for ref "${refArg}".`,
                repo: guide.repo,
                path: loaded.relPath,
              },
            ]),
      ],
    };
  }

  const fingerprint =
    kind === 'signal'
      ? computeDismissalFingerprint(resolvedRuleId, reasonArg, fp.projected)
      : computeExclusionFingerprint(resolvedRuleId, reasonArg, fp.projected);

  let updatedYaml: string;
  let dismissalId: string | undefined;
  let snippet: string;
  try {
    if (kind === 'signal') {
      const patched = appendSignalDismissalToGuideYaml(guideText, {
        rule: resolvedRuleId,
        ref: refArg,
        reason: reasonArg,
        fingerprint,
        ...(idFlag ? { id: idFlag } : {}),
      });
      updatedYaml = patched.yaml;
      dismissalId = patched.id;
      snippet = stringifyCompactYaml([
        {
          id: dismissalId,
          rule: resolvedRuleId,
          ref: refArg,
          status: 'dismissed',
          reason: reasonArg,
          fingerprint,
        },
      ]);
    } else {
      updatedYaml = appendManualExclusionToGuideYaml(guideText, {
        ref: refArg,
        rule: resolvedRuleId,
        reason: reasonArg,
        fingerprint,
      });
      snippet = stringifyCompactYaml([
        {
          ref: refArg,
          rule: resolvedRuleId,
          reason: reasonArg,
          fingerprint,
        },
      ]);
    }
  } catch (err) {
    return {
      apiVersion: 1,
      command: 'dismiss',
      status: 'failed',
      exitCode: 1,
      diagnostics: [
        ...diagnostics,
        {
          code: 'dismiss.patch-failed',
          severity: 'error',
          message: sanitizeErrorForDiagnostic(err, 'Failed to prepare guide dismissal entry'),
          repo: guide.repo,
          path: loaded.relPath,
        },
      ],
    };
  }

  let written = false;
  if (write) {
    const writeRes = atomicWriteConfinedFile(repoCtx.cwd, loaded.relPath, Buffer.from(updatedYaml, 'utf8'), {
      overwrite: true,
      tmpPrefix: 'newview-dismiss',
    });
    if (!writeRes.ok) {
      return {
        apiVersion: 1,
        command: 'dismiss',
        status: 'internal-error',
        exitCode: 3,
        diagnostics: [
          ...diagnostics,
          { code: writeRes.code, severity: 'error', message: writeRes.message, path: loaded.relPath },
        ],
      };
    }
    written = true;
  }

  return {
    apiVersion: 1,
    command: 'dismiss',
    status: diagnostics.some(d => d.severity === 'warning') ? 'partial' : 'ok',
    exitCode: 0,
    diagnostics,
    data: {
      kind,
      ...(dismissalId ? { id: dismissalId } : {}),
      repo: guide.repo,
      guide: guide.id,
      guidePath: loaded.relPath,
      ref: refArg,
      rule: resolvedRuleId,
      reason: reasonArg,
      fingerprint,
      snippet,
      written,
    },
  };
}
