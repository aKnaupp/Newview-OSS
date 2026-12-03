import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  loadV1,
  resolveClonePath,
  type CliResult,
  type ConfigDoc,
  type Diagnostic,
} from '@newview/core';
import {
  getCommonGitDir,
  isBareGitRepo,
  readBlobBytes,
  readTreeEntry,
  resolveCommit,
  resolveEffectiveProjectCatalog,
  resolveTargetBranchInfo,
  safeLoadClonesFile,
} from '@newview/git';
import {
  buildIndexGeneration,
  isVerifiedGitCheckout,
  partitionDirForRepo,
  pruneIndexCache,
  queryIndex,
  selectPublishedGenerationCandidates,
  validateIndexQuerySelectors,
} from '@newview/index';
import {
  asString,
  inputError,
  normalizeRepoRelativePath,
  rebasePathToRepoRoot,
  resolveTargetRepoCwd,
} from './cliShared.js';

export function handleIndexBuild(cwd: string, flags: Record<string, string | boolean>): CliResult {
  const repoCtx = resolveTargetRepoCwd(cwd, asString(flags, 'repo'), asString(flags, 'clones'));
  if (repoCtx.error) {
    return { apiVersion: 1, command: 'index build', status: 'input-error', exitCode: 2, diagnostics: [repoCtx.error] };
  }
  const explicitHead = asString(flags, 'head');
  const headRef = explicitHead ?? resolveTargetBranchInfo(repoCtx.cwd)?.ref ?? 'HEAD';
  const tip = resolveCommit(repoCtx.cwd, headRef);
  if (!tip) {
    return inputError('index build', 'git.head-unavailable', `Unable to resolve revision "${headRef}".`);
  }
  const built = buildIndexGeneration({
    cwd: repoCtx.cwd,
    repoAlias: repoCtx.repoAlias,
    headRef: tip,
    cacheRoot: asString(flags, 'cache-root'),
  });
  const diagnostics: Diagnostic[] = [...repoCtx.warnings];
  if (built.manifest.historyIncomplete && !built.manifest.diagnostics.some(d => d.code === 'index.history-incomplete')) {
    diagnostics.push({
      code: 'index.history-incomplete',
      severity: 'warning',
      message: `Repository "${repoCtx.repoAlias}" history is incomplete; oldest verified commit is ${built.manifest.oldestVerifiedCommit ?? tip}.`,
      repo: repoCtx.repoAlias,
    });
  }
  for (const d of built.manifest.diagnostics) {
    diagnostics.push({
      code: d.code,
      severity: d.severity,
      message: d.message,
      repo: repoCtx.repoAlias,
      ...(d.path ? { path: d.path } : {}),
    });
  }
  for (const skipped of built.skippedSecretPaths) {
    if (!diagnostics.some(d => d.code === 'secret.detected' && d.message.includes(skipped))) {
      diagnostics.push({
        code: 'secret.detected',
        severity: 'warning',
        message: `Skipped indexing guide with detected credential (${skipped}).`,
        repo: repoCtx.repoAlias,
      });
    }
  }
  for (const skipped of built.manifest.skippedScopes) {
    if (!diagnostics.some(d => d.message.includes(skipped))) {
      diagnostics.push({
        code: 'index.scope-skipped',
        severity: 'warning',
        message: `Skipped scope while indexing "${repoCtx.repoAlias}": ${skipped}`,
        repo: repoCtx.repoAlias,
      });
    }
  }
  const hasError = diagnostics.some(d => d.severity === 'error');
  const isPartial =
    !hasError &&
    (built.manifest.historyIncomplete ||
      built.manifest.skippedScopes.length > 0 ||
      diagnostics.some(d => d.severity === 'warning'));
  return {
    apiVersion: 1,
    command: 'index build',
    status: hasError ? 'failed' : isPartial ? 'partial' : 'ok',
    exitCode: hasError ? 1 : 0,
    diagnostics,
    data: {
      generations: [
        {
          repo: built.manifest.storageAlias,
          tip: built.manifest.tip,
          guides: built.manifest.guideCount,
        },
      ],
    },
  };
}

export function handleIndexQuery(cwd: string, origCwd: string, flags: Record<string, string | boolean>): CliResult {
  const repoFlag = asString(flags, 'repo');
  const clonesFlag = asString(flags, 'clones');
  const rawQPath = asString(flags, 'path');
  let qPath: string | undefined;
  if (rawQPath !== undefined) {
    const rebased = rebasePathToRepoRoot(rawQPath, origCwd, cwd);
    const norm = normalizeRepoRelativePath(rebased);
    if (!norm) {
      return inputError('index query', 'cli.invalid-path', `Path "${rawQPath}" is not a valid repository-relative path.`);
    }
    qPath = norm;
  }
  const rawLine = asString(flags, 'line');
  let qLine: number | undefined;
  if (rawLine !== undefined) {
    if (!qPath) {
      return inputError('index query', 'cli.invalid-query-selector', '--line requires --path.');
    }
    if (!/^[1-9]\d*$/.test(rawLine) || !Number.isSafeInteger(Number(rawLine))) {
      return inputError('index query', 'cli.invalid-line', `--line must be a positive safe integer, got "${rawLine}".`);
    }
    qLine = Number(rawLine);
  }
  const qSymbol = asString(flags, 'symbol');
  const qText = asString(flags, 'text');
  const qTag = asString(flags, 'tag');
  const qGuide = asString(flags, 'guide');
  const qStep = asString(flags, 'step');
  const qDecision = asString(flags, 'decision');

  const selectorErr = validateIndexQuerySelectors({
    repos: [],
    path: qPath,
    line: qLine,
    symbol: qSymbol,
    text: qText,
    tag: qTag,
    guide: qGuide,
    step: qStep,
    decision: qDecision,
  });
  if (selectorErr) {
    return inputError('index query', 'cli.invalid-query-selector', selectorErr);
  }

  const repoCtx = resolveTargetRepoCwd(cwd, repoFlag, clonesFlag);
  if (repoCtx.error) {
    return { apiVersion: 1, command: 'index query', status: 'input-error', exitCode: 2, diagnostics: [repoCtx.error] };
  }
  const explicitAt = asString(flags, 'at');
  const atRef = explicitAt ?? 'HEAD';
  const codeAtCommit = resolveCommit(repoCtx.cwd, atRef);
  if (!codeAtCommit) {
    return inputError('index query', 'git.head-unavailable', `Unable to resolve revision "${atRef}".`);
  }
  const targetTip = resolveTargetBranchInfo(repoCtx.cwd)?.commit ?? null;

  const loadedClones = safeLoadClonesFile(clonesFlag);
  const clones = loadedClones.clones ?? repoCtx.clones;
  const diagnostics: Diagnostic[] = [];
  if (loadedClones.diagnostic) {
    diagnostics.push(loadedClones.diagnostic);
  }

  let localConfig: ConfigDoc | null = null;
  const cfgPath = join(repoCtx.cwd, '.newview/config.yaml');
  const bareQueryRepo = isBareGitRepo(repoCtx.cwd);
  if (!bareQueryRepo && existsSync(cfgPath)) {
    try {
      localConfig = loadV1<ConfigDoc>('config', readFileSync(cfgPath));
    } catch {
      localConfig = null;
    }
  } else {
    const cfgTreeRef = targetTip ?? codeAtCommit;
    const headCfgEntry = readTreeEntry(repoCtx.cwd, cfgTreeRef, '.newview/config.yaml');
    const headCfgBytes = headCfgEntry ? readBlobBytes(repoCtx.cwd, headCfgEntry.oid) : null;
    if (headCfgBytes) {
      try {
        localConfig = loadV1<ConfigDoc>('config', headCfgBytes);
      } catch {
        localConfig = null;
      }
    }
  }
  const catalog = resolveEffectiveProjectCatalog(repoCtx.cwd, localConfig, clones, {
    ...(bareQueryRepo ? { treeRef: targetTip ?? codeAtCommit } : {}),
  });
  const projectId = catalog.projectId ?? localConfig?.project.id;

  let indexTip = targetTip ?? resolveCommit(repoCtx.cwd, 'HEAD') ?? codeAtCommit;
  if (explicitAt !== undefined && targetTip && targetTip !== codeAtCommit) {
    try {
      const partDir = partitionDirForRepo(
        projectId ?? 'default',
        repoCtx.repoAlias,
        getCommonGitDir(repoCtx.cwd),
        asString(flags, 'cache-root'),
      );
      const targetHasGen = selectPublishedGenerationCandidates(partDir, targetTip).some(
        c => c.manifest.tip === targetTip,
      );
      const atHasGen = selectPublishedGenerationCandidates(partDir, codeAtCommit).some(
        c => c.manifest.tip === codeAtCommit,
      );
      if (!targetHasGen && atHasGen) {
        indexTip = codeAtCommit;
      }
    } catch {
      // keep default integration targetTip
    }
  }

  const repos: Array<{ alias: string; cwd: string; headRef?: string }> = [
    { alias: repoCtx.repoAlias, cwd: repoCtx.cwd, headRef: indexTip },
  ];
  const seenAliases = new Set<string>([repoCtx.repoAlias]);
  const codeCwdsByRepo: Record<string, string> = {};
  if ((localConfig?.repository.mode ?? 'code') === 'code' && isVerifiedGitCheckout(repoCtx.cwd)) {
    codeCwdsByRepo[repoCtx.repoAlias] = repoCtx.cwd;
  }

  const candidateAliases = new Set<string>(Object.keys(catalog.repositories));
  if (clones && projectId && clones.projects?.[projectId]?.clones) {
    for (const a of Object.keys(clones.projects[projectId].clones)) candidateAliases.add(a);
  }
  if (clones?.clones) {
    for (const a of Object.keys(clones.clones)) candidateAliases.add(a);
  }

  for (const sibAlias of [...candidateAliases].sort()) {
    if (seenAliases.has(sibAlias)) continue;
    const mapped = resolveClonePath(clones, projectId, sibAlias);
    if (mapped && isVerifiedGitCheckout(mapped)) {
      seenAliases.add(sibAlias);
      repos.push({ alias: sibAlias, cwd: mapped, headRef: 'HEAD' });
      let sibMode: 'code' | 'reviews' = 'code';
      const sibCfgPath = join(mapped, '.newview/config.yaml');
      if (existsSync(sibCfgPath)) {
        try {
          const sc = loadV1<ConfigDoc>('config', readFileSync(sibCfgPath));
          sibMode = sc.repository.mode ?? 'code';
        } catch {
          // keep default
        }
      }
      if (sibMode === 'code') {
        codeCwdsByRepo[sibAlias] = mapped;
      }
    } else if (mapped && existsSync(mapped)) {
      diagnostics.push({
        code: 'index.sibling-invalid',
        severity: 'warning',
        repo: sibAlias,
        message: `Mapped path for sibling repository "${sibAlias}" is not a valid Git checkout; skipping.`,
      });
    } else if (sibAlias in catalog.repositories) {
      diagnostics.push({
        code: 'index.sibling-unmapped',
        severity: 'warning',
        repo: sibAlias,
        message: `Configured sibling repository "${sibAlias}" is not mapped locally; cross-repository links from "${sibAlias}" may be omitted.`,
      });
    }
  }

  const restrictOwner = Boolean(repoFlag || qPath || qSymbol);
  const res = queryIndex({
    repos,
    codeCwdsByRepo,
    projectId,
    cacheRoot: asString(flags, 'cache-root'),
    targetRepo: restrictOwner ? repoCtx.repoAlias : undefined,
    atRef: codeAtCommit,
    path: qPath,
    line: qLine,
    symbol: qSymbol,
    text: qText,
    tag: qTag,
    guide: qGuide,
    step: qStep,
    decision: qDecision,
    autoBuildIfMissing: false,
  });

  if (res.historyIncomplete && !res.diagnostics.some(d => d.code === 'index.history-incomplete')) {
    diagnostics.push({
      code: 'index.history-incomplete',
      severity: 'warning',
      message: 'History or cached index coverage is incomplete for one or more repositories.',
      repo: repoCtx.repoAlias,
    });
  }
  for (const d of res.diagnostics) {
    diagnostics.push({
      code: d.code,
      severity: d.severity === 'error' ? 'warning' : d.severity,
      message: d.message,
      ...(d.path ? { path: d.path } : {}),
    });
  }
  for (const scope of res.skippedScopes) {
    if (!diagnostics.some(d => d.message.includes(scope))) {
      diagnostics.push({
        code: 'index.scope-skipped',
        severity: 'warning',
        message: `Incomplete index scope: ${scope}`,
      });
    }
  }

  const projectLocation = (loc: {
    repo: string;
    codeRepo?: string;
    guide: string;
    storageRepo?: string;
    guidePath?: string;
    guideRevision?: string;
    ref?: string;
    step?: string;
    decision?: string;
    side?: 'before' | 'after';
    path?: string;
    lines?: [number, number];
    codeRevision?: string;
    integration?: string;
    boundaryKind?: 'integrated' | 'first-appearance' | 'storage-event' | 'shallow-boundary';
    boundaryConfidence?: 'verified' | 'uncertain';
    prUrl?: string;
  }) => ({
    repo: loc.repo,
    ...(loc.codeRepo ? { codeRepo: loc.codeRepo } : {}),
    guide: loc.guide,
    ...(loc.storageRepo ? { storageRepo: loc.storageRepo } : {}),
    ...(loc.guidePath ? { guidePath: loc.guidePath } : {}),
    ...(loc.guideRevision ? { guideRevision: loc.guideRevision } : {}),
    ...(loc.ref ? { ref: loc.ref } : {}),
    ...(loc.step ? { step: loc.step } : {}),
    ...(loc.decision ? { decision: loc.decision } : {}),
    ...(loc.side ? { side: loc.side } : {}),
    ...(loc.path ? { path: loc.path } : {}),
    ...(loc.lines ? { lines: loc.lines } : {}),
    ...(loc.codeRevision ? { codeRevision: loc.codeRevision } : {}),
    ...(loc.integration ? { integration: loc.integration } : {}),
    ...(loc.boundaryKind ? { boundaryKind: loc.boundaryKind } : {}),
    ...(loc.boundaryConfidence ? { boundaryConfidence: loc.boundaryConfidence } : {}),
    ...(loc.prUrl && /^https?:\/\/[^\s]+$/i.test(loc.prUrl) ? { prUrl: loc.prUrl } : {}),
  });

  const projectedMatches = res.matches.map(m => ({
    target: projectLocation(m.target),
    basis: m.basis,
    resolution: m.resolution,
    ...(m.summary ? { summary: m.summary } : {}),
    ...(m.reason ? { reason: m.reason } : {}),
    ...(m.candidateRanges && m.candidateRanges.length > 0 ? { candidateRanges: m.candidateRanges } : {}),
    ...(m.edges && m.edges.length > 0
      ? {
          edges: m.edges.map(e => ({
            kind: e.kind,
            source: projectLocation(e.source),
            target: projectLocation(e.target),
            ...(e.summary ? { summary: e.summary } : {}),
            ...(e.reason ? { reason: e.reason } : {}),
            ...(e.prUrl && /^https?:\/\/[^\s]+$/i.test(e.prUrl) ? { prUrl: e.prUrl } : {}),
          })),
        }
      : {}),
  }));

  if (
    res.matches.some(m => m.target.boundaryConfidence === 'uncertain') &&
    !diagnostics.some(d => d.code === 'index.boundary-uncertain')
  ) {
    diagnostics.push({
      code: 'index.boundary-uncertain',
      severity: 'warning',
      message: 'One or more matches have an uncertain integration boundary (shallow history or storage event).',
    });
  }

  const isPartial =
    res.historyIncomplete ||
    res.skippedScopes.length > 0 ||
    diagnostics.some(d => d.severity === 'warning');

  if (isPartial && !diagnostics.some(d => d.severity === 'warning')) {
    diagnostics.push({
      code: 'index.partial',
      severity: 'warning',
      message: 'Index query result is partial.',
    });
  }

  return {
    apiVersion: 1,
    command: 'index query',
    status: isPartial ? 'partial' : 'ok',
    exitCode: 0,
    diagnostics,
    data: {
      matches: projectedMatches,
    },
  };
}

export function handleIndexPrune(flags: Record<string, string | boolean>): CliResult {
  const keepRaw = asString(flags, 'keep');
  let keepLatest: number | undefined;
  if (keepRaw !== undefined) {
    if (!/^[1-9]\d*$/.test(keepRaw)) {
      return inputError('index prune', 'cli.invalid-arguments', `--keep must be a positive integer, got "${keepRaw}".`);
    }
    keepLatest = Number(keepRaw);
  }
  const cacheRoot = asString(flags, 'cache-root');
  const res = pruneIndexCache(cacheRoot, keepLatest !== undefined ? { keepLatest } : {});
  return {
    apiVersion: 1,
    command: 'index prune',
    status: 'ok',
    exitCode: 0,
    diagnostics: [],
    data: res,
  };
}
