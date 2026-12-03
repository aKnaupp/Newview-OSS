import { existsSync, linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import {
  loadV1,
  materializeLock,
  pinPolicyLockInConfigYaml,
  validateMergeQueueManifest,
  verifyLockConsistencyDetailed,
  type CliResult,
  type Diagnostic,
  type LockDoc,
} from '@newview/core';
import {
  getObjectFormat,
  isBareGitRepo,
  resolvePolicyFromRepo,
  runCheck,
  runMergeQueueCheck,
} from '@newview/git';
import {
  asString,
  assertConfinedPath,
  atomicWriteConfinedFile,
  inputError,
  normalizeRepoRelativePath,
  rebasePathToRepoRoot,
  resolveTargetRepoCwd,
  sanitizeErrorForDiagnostic,
} from './cliShared.js';

export function handleCheck(
  cwd: string,
  origCwd: string,
  positionals: string[],
  flags: Record<string, string | boolean>,
): CliResult {
  const envFlag = asString(flags, 'env') ?? 'local';
  if (envFlag !== 'local' && envFlag !== 'ci') {
    return inputError('check', 'cli.invalid-env', `Expected --env local|ci, got "${envFlag}".`);
  }
  const draftFlag = asString(flags, 'draft');
  if (draftFlag && draftFlag !== 'staged' && draftFlag !== 'worktree') {
    return inputError('check', 'cli.invalid-draft', `Expected --draft staged|worktree, got "${draftFlag}".`);
  }

  const repoCtx = resolveTargetRepoCwd(cwd, asString(flags, 'repo'), asString(flags, 'clones'));
  if (repoCtx.error) {
    return { apiVersion: 1, command: 'check', status: 'input-error', exitCode: 2, diagnostics: [repoCtx.error] };
  }

  if (flags['merge-queue'] !== undefined) {
    const mqFile = asString(flags, 'merge-queue')?.trim();
    if (!mqFile) {
      return inputError('check', 'merge-queue.missing', 'Flag --merge-queue requires a non-empty manifest path.');
    }
    const mqPath = isAbsolute(mqFile) ? mqFile : resolve(origCwd, mqFile);
    if (!existsSync(mqPath)) {
      return inputError('check', 'merge-queue.missing', `Merge-queue manifest "${mqFile}" does not exist.`);
    }
    let manifest;
    try {
      const raw = JSON.parse(readFileSync(mqPath, 'utf8'));
      manifest = validateMergeQueueManifest(raw);
    } catch (err) {
      return inputError('check', 'merge-queue.invalid', sanitizeErrorForDiagnostic(err, 'Invalid merge-queue manifest'));
    }
    const baseRef = asString(flags, 'base');
    const headRef = asString(flags, 'head');
    const policyRef = asString(flags, 'policy-ref') ?? baseRef;
    if (!baseRef || !headRef || !policyRef) {
      return inputError('check', 'cli.missing-args', 'Merge-queue check requires --base, --head, and --policy-ref.');
    }
    const outcome = runMergeQueueCheck(repoCtx.cwd, baseRef, headRef, policyRef, manifest, repoCtx.clones);
    const diagnostics = [...repoCtx.warnings, ...outcome.diagnostics];
    return {
      apiVersion: 1,
      command: 'check',
      status: outcome.status === 'ok' && repoCtx.warnings.length > 0 ? 'partial' : outcome.status,
      exitCode: outcome.exitCode,
      diagnostics,
      ...(outcome.data ? { data: outcome.data as unknown as Record<string, unknown> } : {}),
    };
  }

  let guidePath: string | undefined;
  if (positionals[0]) {
    const rebased = rebasePathToRepoRoot(positionals[0], origCwd, repoCtx.cwd);
    const norm = normalizeRepoRelativePath(rebased);
    if (!norm || !assertConfinedPath(repoCtx.cwd, norm)) {
      return inputError('check', 'cli.invalid-path', `Guide path "${positionals[0]}" is invalid or outside repository.`);
    }
    guidePath = norm;
  }

  const outcome = runCheck({
    cwd: repoCtx.cwd,
    env: envFlag,
    baseRef: asString(flags, 'base'),
    headRef: asString(flags, 'head'),
    policyRef: asString(flags, 'policy-ref'),
    draft: draftFlag as 'staged' | 'worktree' | undefined,
    allowExternalFilters: flags['trust-filters'] === true,
    guidePath,
    repoAlias: asString(flags, 'repo'),
    clones: repoCtx.clones,
  });

  const diagnostics = [...repoCtx.warnings, ...outcome.diagnostics];
  return {
    apiVersion: 1,
    command: 'check',
    status: outcome.status === 'ok' && repoCtx.warnings.length > 0 ? 'partial' : outcome.status,
    exitCode: outcome.exitCode,
    diagnostics,
    ...(outcome.data ? { data: outcome.data as unknown as Record<string, unknown> } : {}),
  };
}

export function handlePolicyInspectOrVerify(
  cmd: 'policy inspect' | 'policy verify',
  cwd: string,
  flags: Record<string, string | boolean>,
): CliResult {
  const repoCtx = resolveTargetRepoCwd(cwd, asString(flags, 'repo'), asString(flags, 'clones'));
  if (repoCtx.error) {
    return { apiVersion: 1, command: cmd, status: 'input-error', exitCode: 2, diagnostics: [repoCtx.error] };
  }

  const bareRepo = isBareGitRepo(repoCtx.cwd);
  const ref = asString(flags, 'policy-ref') ?? asString(flags, 'head') ?? (bareRepo ? 'HEAD' : undefined);
  const resolved = resolvePolicyFromRepo({
    cwd: repoCtx.cwd,
    treeRef: ref,
    clones: repoCtx.clones,
    allowDisk: !ref && !bareRepo,
  });
  const diagnostics = [...repoCtx.warnings, ...resolved.diagnostics];

  if (!resolved.config && !diagnostics.some(d => d.severity === 'error')) {
    diagnostics.push({
      code: 'config.not-found',
      severity: 'error',
      message: 'Repository .newview/config.yaml was not found.',
      path: '.newview/config.yaml',
    });
  }

  let snapshot: LockDoc | undefined = resolved.lock;
  let partial = repoCtx.warnings.length > 0;

  if (resolved.config && snapshot) {
    const defaultTpl = resolved.config.repository.defaultTemplate;
    const hasTemplateMeta = Boolean(
      defaultTpl && resolved.catalogTemplates && Object.hasOwn(resolved.catalogTemplates, defaultTpl),
    );
    const lockCheck = verifyLockConsistencyDetailed(resolved.config, snapshot, {
      sourceTemplate: resolved.teamTemplate,
      expectedSource: hasTemplateMeta ? resolved.lockSource : undefined,
      strictSourceBinding: true,
      sourceUnavailable: Boolean(resolved.sourceUnavailable),
      catalog:
        resolved.catalogId || resolved.catalogRepositories || resolved.catalogTemplates || resolved.catalogSettings
          ? {
              id: resolved.catalogId,
              repositories: resolved.catalogRepositories,
              ...(resolved.catalogTemplates ? { templates: resolved.catalogTemplates } : {}),
              ...(resolved.catalogSettings ? { settings: resolved.catalogSettings } : {}),
            }
          : undefined,
    });
    for (const warn of lockCheck.warnings) {
      diagnostics.push({
        code: warn.code,
        severity: 'warning',
        message: warn.message,
        path: resolved.lockPath ?? '.newview/config.yaml',
      });
    }
    for (const err of lockCheck.errors) {
      diagnostics.push({
        code: err.code,
        severity: 'error',
        message: err.message,
        path: resolved.lockPath ?? '.newview/config.yaml',
      });
    }
    if (resolved.sourceUnavailable) {
      partial = true;
      diagnostics.push({
        code:
          resolved.config.project.from && !resolved.catalogTemplates
            ? 'policy.catalog-unverified'
            : 'policy.source-unverified',
        severity: 'warning',
        message: `${resolved.sourceUnavailable} Verified committed snapshot offline.`,
        path: resolved.lockPath ?? '.newview/config.yaml',
      });
    } else if ('remote' in snapshot.source && !resolved.teamTemplate) {
      partial = true;
      diagnostics.push({
        code: 'policy.remote-source-offline',
        severity: 'warning',
        message: 'Remote template source was not re-fetched offline; verified pinned local snapshot.',
        path: resolved.lockPath,
      });
    }
  } else if (resolved.config && !snapshot) {
    if (resolved.sourceUnavailable) {
      partial = true;
      diagnostics.push({
        code: 'policy.source-unavailable',
        severity: 'warning',
        message: resolved.sourceUnavailable,
        path: '.newview/config.yaml',
      });
      if (cmd === 'policy verify' && resolved.config.project.from) {
        diagnostics.push({
          code: 'policy.lock-missing',
          severity: 'error',
          message: 'Imported project catalog requires a committed policyLock for offline verification.',
          path: '.newview/config.yaml',
        });
      }
    } else if (!diagnostics.some(d => d.severity === 'error')) {
      try {
        const mat = materializeLock(resolved.config, {
          teamTemplate: resolved.teamTemplate,
          source: resolved.lockSource,
          catalogId: resolved.catalogId,
          catalogRepositories: resolved.catalogRepositories,
          catalogSettings: resolved.catalogSettings,
          hashFormat: getObjectFormat(repoCtx.cwd),
        });
        snapshot = mat.lock;
      } catch (err) {
        partial = true;
        diagnostics.push({
          code: 'policy.external-unverified',
          severity: 'warning',
          message: `Effective policy snapshot incomplete offline: ${sanitizeErrorForDiagnostic(err, 'Policy evaluation failed')}`,
          path: '.newview/config.yaml',
        });
      }
    }
  }

  const hasError = diagnostics.some(d => d.severity === 'error');
  if (hasError) {
    return {
      apiVersion: 1,
      command: cmd,
      status: 'failed',
      exitCode: 1,
      diagnostics,
      ...(snapshot ? { data: { state: 'failed', snapshot } } : { data: { state: 'unavailable' } }),
    };
  }

  return {
    apiVersion: 1,
    command: cmd,
    status: partial ? 'partial' : 'ok',
    exitCode: 0,
    diagnostics,
    data: {
      state: partial ? 'partial' : 'verified',
      ...(snapshot ? { snapshot } : {}),
    },
  };
}

export function handlePolicyLock(cwd: string, origCwd: string, flags: Record<string, string | boolean>): CliResult {
  const outArg = asString(flags, 'out');
  if (!outArg) {
    return inputError('policy lock', 'cli.missing-out', 'policy lock requires --out .newview/locks/<name>.yaml.');
  }
  const repoCtx = resolveTargetRepoCwd(cwd, asString(flags, 'repo'), asString(flags, 'clones'));
  if (repoCtx.error) {
    return { apiVersion: 1, command: 'policy lock', status: 'input-error', exitCode: 2, diagnostics: [repoCtx.error] };
  }
  const rebasedOut = rebasePathToRepoRoot(outArg, origCwd, repoCtx.cwd);
  const normOut = normalizeRepoRelativePath(rebasedOut);
  if (!normOut || !/^\.newview\/locks\/[a-z0-9][a-z0-9._-]{0,63}\.yaml$/.test(normOut)) {
    return inputError(
      'policy lock',
      'policy.invalid-lock-path',
      `Lock output path "${outArg}" must match .newview/locks/<id>.yaml.`,
    );
  }
  const absOut = assertConfinedPath(repoCtx.cwd, normOut, { forWrite: true });
  if (!absOut) {
    return inputError(
      'policy lock',
      'cli.path-outside-repo',
      `Lock path "${outArg}" resolves outside repository or traverses a symbolic link.`,
    );
  }

  const resolved = resolvePolicyFromRepo({
    cwd: repoCtx.cwd,
    clones: repoCtx.clones,
    allowDisk: true,
  });
  if (!resolved.config) {
    const diags: Diagnostic[] =
      resolved.diagnostics.length > 0
        ? resolved.diagnostics
        : [
            {
              code: 'config.not-found',
              severity: 'error',
              message: 'Repository .newview/config.yaml was not found.',
              path: '.newview/config.yaml',
            },
          ];
    return {
      apiVersion: 1,
      command: 'policy lock',
      status: 'failed',
      exitCode: 1,
      diagnostics: [...repoCtx.warnings, ...diags],
    };
  }
  const nonLockErrors = resolved.diagnostics.filter(
    d => d.severity === 'error' && !d.code.startsWith('policy.lock-'),
  );
  if (nonLockErrors.length > 0) {
    return {
      apiVersion: 1,
      command: 'policy lock',
      status: 'failed',
      exitCode: 1,
      diagnostics: [...repoCtx.warnings, ...nonLockErrors],
    };
  }
  if (resolved.sourceUnavailable) {
    return {
      apiVersion: 1,
      command: 'policy lock',
      status: 'failed',
      exitCode: 1,
      diagnostics: [
        ...repoCtx.warnings,
        {
          code: 'policy.source-unavailable',
          severity: 'error',
          message: `Cannot materialize lock: ${resolved.sourceUnavailable}`,
          path: '.newview/config.yaml',
        },
      ],
    };
  }

  let materialized;
  try {
    materialized = materializeLock(resolved.config, {
      teamTemplate: resolved.teamTemplate,
      source: resolved.lockSource,
      catalogId: resolved.catalogId,
      catalogRepositories: resolved.catalogRepositories,
      catalogSettings: resolved.catalogSettings,
      hashFormat: getObjectFormat(repoCtx.cwd),
    });
  } catch (err) {
    return {
      apiVersion: 1,
      command: 'policy lock',
      status: 'failed',
      exitCode: 1,
      diagnostics: [
        ...repoCtx.warnings,
        { code: 'policy.materialize-failed', severity: 'error', message: sanitizeErrorForDiagnostic(err, 'Failed to materialize lock') },
      ],
    };
  }

  try {
    loadV1('lock', materialized.yaml);
  } catch (err) {
    return {
      apiVersion: 1,
      command: 'policy lock',
      status: 'failed',
      exitCode: 1,
      diagnostics: [
        ...repoCtx.warnings,
        { code: 'lock.invalid', severity: 'error', message: sanitizeErrorForDiagnostic(err, 'Materialized lock failed validation') },
      ],
    };
  }

  const outBytes = Buffer.from(materialized.yaml, 'utf8');
  mkdirSync(dirname(absOut), { recursive: true });
  if (!assertConfinedPath(repoCtx.cwd, normOut, { forWrite: true })) {
    return inputError(
      'policy lock',
      'cli.path-outside-repo',
      `Lock path "${outArg}" resolves outside repository or traverses a symbolic link.`,
    );
  }
  const tmpPath = join(
    dirname(absOut),
    `.newview-lock-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`,
  );
  const wantPin = flags.pin === true;
  const finishLockSuccess = (): CliResult => {
    if (!wantPin) {
      return {
        apiVersion: 1,
        command: 'policy lock',
        status: repoCtx.warnings.length > 0 ? 'partial' : 'ok',
        exitCode: 0,
        diagnostics: [...repoCtx.warnings],
        data: { path: normOut, blob: materialized.blob },
      };
    }
    const cfgRel = '.newview/config.yaml';
    const absCfg = assertConfinedPath(repoCtx.cwd, cfgRel, { forWrite: true });
    if (!absCfg || !existsSync(absCfg)) {
      return {
        apiVersion: 1,
        command: 'policy lock',
        status: 'failed',
        exitCode: 1,
        diagnostics: [
          ...repoCtx.warnings,
          {
            code: 'config.not-found',
            severity: 'error',
            message: 'Cannot pin policyLock: .newview/config.yaml is missing or traverses a symbolic link.',
            path: cfgRel,
          },
        ],
      };
    }
    let updatedCfg: string;
    try {
      const currentCfgText = readFileSync(absCfg, 'utf8');
      updatedCfg = pinPolicyLockInConfigYaml(currentCfgText, { lock: normOut, blob: materialized.blob });
    } catch (err) {
      return {
        apiVersion: 1,
        command: 'policy lock',
        status: 'failed',
        exitCode: 1,
        diagnostics: [
          ...repoCtx.warnings,
          {
            code: 'policy.pin-failed',
            severity: 'error',
            message: sanitizeErrorForDiagnostic(err, 'Failed to update repository.policyLock in .newview/config.yaml'),
            path: cfgRel,
          },
        ],
      };
    }
    const wr = atomicWriteConfinedFile(repoCtx.cwd, cfgRel, Buffer.from(updatedCfg, 'utf8'), {
      overwrite: true,
      tmpPrefix: 'newview-config',
    });
    if (!wr.ok) {
      return {
        apiVersion: 1,
        command: 'policy lock',
        status: 'internal-error',
        exitCode: 3,
        diagnostics: [...repoCtx.warnings, { code: wr.code, severity: 'error', message: wr.message, path: cfgRel }],
      };
    }
    return {
      apiVersion: 1,
      command: 'policy lock',
      status: repoCtx.warnings.length > 0 ? 'partial' : 'ok',
      exitCode: 0,
      diagnostics: [...repoCtx.warnings],
      data: { path: normOut, blob: materialized.blob, pinned: true, configPath: cfgRel },
    };
  };

  try {
    writeFileSync(tmpPath, outBytes, { flag: 'wx' });
    try {
      linkSync(tmpPath, absOut);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST' && existsSync(absOut)) {
        const existing = readFileSync(absOut);
        if (existing.equals(outBytes)) {
          return finishLockSuccess();
        }
        return {
          apiVersion: 1,
          command: 'policy lock',
          status: 'failed',
          exitCode: 1,
          diagnostics: [
            ...repoCtx.warnings,
            {
              code: 'policy.lock-exists-different',
              severity: 'error',
              message: `Lock path "${normOut}" already exists with different bytes. Choose a new versioned lock filename.`,
              path: normOut,
            },
          ],
        };
      }
      throw err;
    }
  } catch (err) {
    return {
      apiVersion: 1,
      command: 'policy lock',
      status: 'internal-error',
      exitCode: 3,
      diagnostics: [
        { code: 'io.write-failed', severity: 'error', message: sanitizeErrorForDiagnostic(err, `Failed to write "${normOut}"`), path: normOut },
      ],
    };
  } finally {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup
    }
  }

  return finishLockSuccess();
}
