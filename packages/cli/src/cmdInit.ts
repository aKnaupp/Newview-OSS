import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildMinimalConfigYaml,
  deriveDefaultRepoId,
  ensureNewviewGitattributes,
  loadV1,
  materializeLock,
  VALID_V1_ID_RE,
  type CliResult,
  type ConfigDoc,
  type Diagnostic,
} from '@newview/core';
import { getObjectFormat } from '@newview/git';
import {
  asString,
  assertConfinedPath,
  atomicWriteConfinedFile,
  inputError,
  normalizeRepoRelativePath,
  sanitizeErrorForDiagnostic,
} from './cliShared.js';

function locateBundledSkillsDir(): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, '../skills'),
    resolve(here, '../../skills'),
    resolve(here, '../../../skills'),
  ];
  for (const dir of candidates) {
    if (
      existsSync(join(dir, 'newview-author', 'SKILL.md')) &&
      existsSync(join(dir, 'newview-review', 'SKILL.md'))
    ) {
      return dir;
    }
  }
  return null;
}

function copyBundledSkillDir(
  srcAbsDir: string,
  repoRoot: string,
  destRelRoot: string,
  force: boolean,
  createdFiles: string[],
  updatedFiles: string[],
  skippedFiles: string[],
): { ok: true } | { ok: false; code: string; message: string; path?: string } {
  const stack: Array<{ src: string; rel: string }> = [{ src: srcAbsDir, rel: destRelRoot }];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    const entries = readdirSync(cur.src, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const nextSrc = join(cur.src, ent.name);
      const nextRel = `${cur.rel}/${ent.name}`;
      if (ent.isDirectory()) {
        stack.push({ src: nextSrc, rel: nextRel });
      } else if (ent.isFile()) {
        const destAbs = assertConfinedPath(repoRoot, nextRel, { forWrite: true });
        if (!destAbs) {
          return {
            ok: false,
            code: 'cli.path-outside-repo',
            message: `Skill path "${nextRel}" resolves outside repository or traverses a symbolic link.`,
            path: nextRel,
          };
        }
        const existedBefore = existsSync(destAbs);
        if (existedBefore && !force) {
          skippedFiles.push(nextRel);
          continue;
        }
        const bytes = readFileSync(nextSrc);
        if (existedBefore && force) {
          try {
            const prevBytes = readFileSync(destAbs);
            if (prevBytes.equals(bytes)) {
              skippedFiles.push(nextRel);
              continue;
            }
          } catch {
            // proceed with atomic overwrite
          }
        }
        const wr = atomicWriteConfinedFile(repoRoot, nextRel, bytes, {
          overwrite: force,
          tmpPrefix: 'newview-skill',
        });
        if (!wr.ok) {
          return { ok: false, code: wr.code, message: wr.message, path: nextRel };
        }
        if (wr.existedSame) {
          skippedFiles.push(nextRel);
        } else if (existedBefore) {
          updatedFiles.push(nextRel);
        } else {
          createdFiles.push(nextRel);
        }
      }
    }
  }
  return { ok: true };
}

function installBundledSkills(
  repoRoot: string,
  skillsTarget: 'agents' | 'claude' | 'both',
  force: boolean,
  createdFiles: string[],
  updatedFiles: string[],
  skippedFiles: string[],
  warnings: Diagnostic[],
  skillsInstalled: string[],
): CliResult | null {
  const skillsSrc = locateBundledSkillsDir();
  if (!skillsSrc) {
    warnings.push({
      code: 'init.skills-unavailable',
      severity: 'warning',
      message: 'Bundled Newview agent skills directory could not be located next to @newview/cli.',
    });
    return null;
  }
  const targetRoots =
    skillsTarget === 'both'
      ? ['.agents/skills', '.claude/skills']
      : skillsTarget === 'claude'
        ? ['.claude/skills']
        : ['.agents/skills'];
  for (const rootRel of targetRoots) {
    for (const skillName of ['newview-author', 'newview-review'] as const) {
      const destRel = `${rootRel}/${skillName}`;
      const copied = copyBundledSkillDir(
        join(skillsSrc, skillName),
        repoRoot,
        destRel,
        force,
        createdFiles,
        updatedFiles,
        skippedFiles,
      );
      if (!copied.ok) {
        return {
          apiVersion: 1,
          command: 'init',
          status: copied.code === 'cli.path-outside-repo' ? 'input-error' : 'internal-error',
          exitCode: copied.code === 'cli.path-outside-repo' ? 2 : 3,
          diagnostics: [
            ...warnings,
            {
              code: copied.code,
              severity: 'error',
              message: copied.message,
              ...(copied.path ? { path: copied.path } : {}),
            },
          ],
        };
      }
      skillsInstalled.push(destRel);
    }
  }
  return null;
}

export function handleInit(repoRoot: string, flags: Record<string, string | boolean>): CliResult {
  const defaultId = deriveDefaultRepoId(basename(repoRoot));
  const force = flags.force === true;
  const skillsOnly = flags['skills-only'] === true;
  const noGitattributes = flags['no-gitattributes'] === true;
  const lockNameFlag = asString(flags, 'lock-name')?.trim();
  const withLock = flags['with-lock'] === true || lockNameFlag !== undefined;
  const skillsTargetFlag = asString(flags, 'skills-target')?.trim();
  const withSkills = skillsOnly || flags['with-skills'] === true || skillsTargetFlag !== undefined;

  if (skillsOnly && withLock) {
    return inputError('init', 'cli.conflicting-scope', 'Cannot combine --skills-only with --with-lock or --lock-name.');
  }

  let skillsTarget: 'agents' | 'claude' | 'both' = 'agents';
  if (skillsTargetFlag !== undefined) {
    if (skillsTargetFlag !== 'agents' && skillsTargetFlag !== 'claude' && skillsTargetFlag !== 'both') {
      return inputError(
        'init',
        'init.invalid-skills-target',
        `Expected --skills-target agents|claude|both, got "${skillsTargetFlag}".`,
      );
    }
    skillsTarget = skillsTargetFlag;
  }

  const configPath = '.newview/config.yaml';

  // `newview init --skills-only`: installs/updates ONLY skill trees without touching `.newview/config.yaml` or `.gitattributes`!
  if (skillsOnly) {
    let existingCfg: ConfigDoc | null = null;
    const absCfgRead = assertConfinedPath(repoRoot, configPath);
    if (absCfgRead && existsSync(absCfgRead)) {
      try {
        existingCfg = loadV1<ConfigDoc>('config', readFileSync(absCfgRead));
      } catch {
        existingCfg = null;
      }
    }

    const projectId = (asString(flags, 'project') ?? existingCfg?.project.id ?? defaultId).trim();
    const alias = (asString(flags, 'alias') ?? existingCfg?.repository.alias ?? defaultId).trim();
    const guidesDirRaw = (asString(flags, 'guides-dir') ?? existingCfg?.repository.guidesDir ?? '.newview/reviews').trim();
    const modeRaw = (asString(flags, 'mode') ?? existingCfg?.repository.mode ?? 'code').trim();

    if (!VALID_V1_ID_RE.test(projectId)) {
      return inputError('init', 'init.invalid-project-id', `Project ID "${projectId}" must match [A-Za-z0-9][A-Za-z0-9._-]*.`);
    }
    if (!VALID_V1_ID_RE.test(alias)) {
      return inputError('init', 'init.invalid-alias', `Repository alias "${alias}" must match [A-Za-z0-9][A-Za-z0-9._-]*.`);
    }
    if (modeRaw !== 'code' && modeRaw !== 'reviews') {
      return inputError('init', 'init.invalid-mode', `Expected --mode code|reviews, got "${modeRaw}".`);
    }
    const normGuidesDir = normalizeRepoRelativePath(guidesDirRaw);
    if (!normGuidesDir) {
      return inputError(
        'init',
        'init.invalid-guides-dir',
        `Guides directory "${guidesDirRaw}" must be a clean repository-relative path.`,
      );
    }

    const createdFiles: string[] = [];
    const updatedFiles: string[] = [];
    const skippedFiles: string[] = [];
    const warnings: Diagnostic[] = [];
    const skillsInstalled: string[] = [];

    const errRes = installBundledSkills(
      repoRoot,
      skillsTarget,
      force,
      createdFiles,
      updatedFiles,
      skippedFiles,
      warnings,
      skillsInstalled,
    );
    if (errRes) return errRes;

    return {
      apiVersion: 1,
      command: 'init',
      status: warnings.length > 0 ? 'partial' : 'ok',
      exitCode: 0,
      diagnostics: warnings,
      data: {
        configPath,
        projectId,
        alias,
        guidesDir: normGuidesDir,
        mode: modeRaw as 'code' | 'reviews',
        createdFiles,
        ...(updatedFiles.length > 0 ? { updatedFiles } : {}),
        skippedFiles,
        ...(skillsInstalled.length > 0 ? { skillsInstalled } : {}),
      },
    };
  }

  const projectId = (asString(flags, 'project') ?? defaultId).trim();
  const alias = (asString(flags, 'alias') ?? defaultId).trim();
  const guidesDirRaw = (asString(flags, 'guides-dir') ?? '.newview/reviews').trim();
  const modeRaw = (asString(flags, 'mode') ?? 'code').trim();

  if (!VALID_V1_ID_RE.test(projectId)) {
    return inputError('init', 'init.invalid-project-id', `Project ID "${projectId}" must match [A-Za-z0-9][A-Za-z0-9._-]*.`);
  }
  if (!VALID_V1_ID_RE.test(alias)) {
    return inputError('init', 'init.invalid-alias', `Repository alias "${alias}" must match [A-Za-z0-9][A-Za-z0-9._-]*.`);
  }
  if (modeRaw !== 'code' && modeRaw !== 'reviews') {
    return inputError('init', 'init.invalid-mode', `Expected --mode code|reviews, got "${modeRaw}".`);
  }
  const mode: 'code' | 'reviews' = modeRaw;

  const normGuidesDir = normalizeRepoRelativePath(guidesDirRaw);
  if (!normGuidesDir) {
    return inputError(
      'init',
      'init.invalid-guides-dir',
      `Guides directory "${guidesDirRaw}" must be a clean repository-relative path.`,
    );
  }
  if (!assertConfinedPath(repoRoot, normGuidesDir, { forWrite: true })) {
    return inputError(
      'init',
      'cli.path-outside-repo',
      `Guides directory "${guidesDirRaw}" resolves outside repository or traverses a symbolic link.`,
    );
  }

  let lockRelPath: string | undefined;
  if (withLock) {
    const rawStem =
      lockNameFlag ??
      `${alias.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '') || 'repo'}-v1`;
    const stem = rawStem.endsWith('.yaml') ? rawStem.slice(0, -'.yaml'.length) : rawStem;
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(stem)) {
      return inputError(
        'init',
        'policy.invalid-lock-path',
        `Lock name "${rawStem}" must match [a-z0-9][a-z0-9._-]{0,63}.`,
      );
    }
    lockRelPath = `.newview/locks/${stem}.yaml`;
    if (!assertConfinedPath(repoRoot, lockRelPath, { forWrite: true })) {
      return inputError(
        'init',
        'cli.path-outside-repo',
        `Lock path "${lockRelPath}" resolves outside repository or traverses a symbolic link.`,
      );
    }
  }

  const absConfig = assertConfinedPath(repoRoot, configPath, { forWrite: true });
  if (!absConfig) {
    return inputError(
      'init',
      'cli.path-outside-repo',
      `Configuration path "${configPath}" resolves outside repository or traverses a symbolic link.`,
    );
  }

  if (existsSync(absConfig) && !force) {
    return {
      apiVersion: 1,
      command: 'init',
      status: 'failed',
      exitCode: 1,
      diagnostics: [
        {
          code: 'init.config-exists',
          severity: 'error',
          message: 'Repository .newview/config.yaml already exists. Pass --force to overwrite it, or edit it directly.',
          path: configPath,
        },
      ],
    };
  }

  let absGitattributes: string | null = null;
  let gitattributesExisted = false;
  if (!noGitattributes) {
    absGitattributes = assertConfinedPath(repoRoot, '.gitattributes', { forWrite: true });
    if (!absGitattributes) {
      return inputError(
        'init',
        'cli.path-outside-repo',
        'Path ".gitattributes" resolves outside repository or traverses a symbolic link.',
      );
    }
    if (existsSync(absGitattributes)) {
      const st = lstatSync(absGitattributes);
      if (st.isSymbolicLink() || !st.isFile()) {
        return inputError(
          'init',
          'init.invalid-gitattributes',
          'Existing ".gitattributes" is not a regular file; pass --no-gitattributes to skip updating it.',
        );
      }
      gitattributesExisted = true;
    }
  }

  let configYaml: string;
  try {
    configYaml = buildMinimalConfigYaml({ projectId, alias, guidesDir: normGuidesDir, mode });
  } catch (err) {
    return inputError('init', 'init.invalid-config', sanitizeErrorForDiagnostic(err, 'Invalid init configuration'));
  }

  const createdFiles: string[] = [];
  const updatedFiles: string[] = [];
  const skippedFiles: string[] = [];
  const warnings: Diagnostic[] = [];
  let lockResult: { path: string; blob: string; pinned: boolean } | undefined;

  if (withLock && lockRelPath) {
    const parsedCfg = loadV1<ConfigDoc>('config', configYaml);
    const mat = materializeLock(parsedCfg, {
      source: { builtin: 'v1' },
      hashFormat: getObjectFormat(repoRoot),
    });
    loadV1('lock', mat.yaml);
    const lockWrite = atomicWriteConfinedFile(repoRoot, lockRelPath, Buffer.from(mat.yaml, 'utf8'), {
      overwrite: force,
      tmpPrefix: 'newview-lock',
    });
    if (!lockWrite.ok) {
      if (lockWrite.code === 'io.exists-different') {
        return {
          apiVersion: 1,
          command: 'init',
          status: 'failed',
          exitCode: 1,
          diagnostics: [
            {
              code: 'policy.lock-exists-different',
              severity: 'error',
              message: `Lock path "${lockRelPath}" already exists with different bytes. Choose a new --lock-name or pass --force.`,
              path: lockRelPath,
            },
          ],
        };
      }
      return {
        apiVersion: 1,
        command: 'init',
        status: 'internal-error',
        exitCode: 3,
        diagnostics: [{ code: lockWrite.code, severity: 'error', message: lockWrite.message, path: lockRelPath }],
      };
    }
    if (!lockWrite.existedSame) {
      createdFiles.push(lockRelPath);
    } else {
      skippedFiles.push(lockRelPath);
    }
    configYaml = buildMinimalConfigYaml({
      projectId,
      alias,
      guidesDir: normGuidesDir,
      mode,
      policyLock: { lock: lockRelPath, blob: mat.blob },
    });
    lockResult = { path: lockRelPath, blob: mat.blob, pinned: true };
  }

  const cfgWrite = atomicWriteConfinedFile(repoRoot, configPath, Buffer.from(configYaml, 'utf8'), {
    overwrite: force,
    tmpPrefix: 'newview-config',
  });
  if (!cfgWrite.ok) {
    return {
      apiVersion: 1,
      command: 'init',
      status: 'internal-error',
      exitCode: 3,
      diagnostics: [{ code: cfgWrite.code, severity: 'error', message: cfgWrite.message, path: configPath }],
    };
  }
  createdFiles.push(configPath);

  const absGuidesDir = assertConfinedPath(repoRoot, normGuidesDir, { forWrite: true });
  if (absGuidesDir) {
    mkdirSync(absGuidesDir, { recursive: true });
  }

  if (!noGitattributes && absGitattributes) {
    const existingBytes = gitattributesExisted ? readFileSync(absGitattributes) : null;
    const gaResult = ensureNewviewGitattributes(existingBytes);
    if (gaResult.skippedReason === 'non-utf8') {
      warnings.push({
        code: 'init.gitattributes-non-utf8',
        severity: 'warning',
        message: 'Skipped updating .gitattributes because the existing file contains binary or non-UTF-8 bytes.',
        path: '.gitattributes',
      });
      skippedFiles.push('.gitattributes');
    } else if (gaResult.changed) {
      const gaWrite = atomicWriteConfinedFile(
        repoRoot,
        '.gitattributes',
        Buffer.from(gaResult.content, 'utf8'),
        { overwrite: true, tmpPrefix: 'newview-gitattributes' },
      );
      if (!gaWrite.ok) {
        return {
          apiVersion: 1,
          command: 'init',
          status: 'internal-error',
          exitCode: 3,
          diagnostics: [
            ...warnings,
            { code: gaWrite.code, severity: 'error', message: gaWrite.message, path: '.gitattributes' },
          ],
        };
      }
      if (gitattributesExisted) updatedFiles.push('.gitattributes');
      else createdFiles.push('.gitattributes');
    } else {
      skippedFiles.push('.gitattributes');
    }
  }

  const skillsInstalled: string[] = [];
  if (withSkills) {
    const errRes = installBundledSkills(
      repoRoot,
      skillsTarget,
      force,
      createdFiles,
      updatedFiles,
      skippedFiles,
      warnings,
      skillsInstalled,
    );
    if (errRes) return errRes;
  }

  return {
    apiVersion: 1,
    command: 'init',
    status: warnings.length > 0 ? 'partial' : 'ok',
    exitCode: 0,
    diagnostics: warnings,
    data: {
      configPath,
      projectId,
      alias,
      guidesDir: normGuidesDir,
      mode,
      createdFiles,
      ...(updatedFiles.length > 0 ? { updatedFiles } : {}),
      skippedFiles,
      ...(lockResult ? { lock: lockResult } : {}),
      ...(skillsInstalled.length > 0 ? { skillsInstalled } : {}),
    },
  };
}
