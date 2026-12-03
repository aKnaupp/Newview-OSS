import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  loadV1,
  resolveClonePath,
  type CliCommandName,
  type CliResult,
  type ClonesDoc,
  type ConfigDoc,
  type Diagnostic,
} from '@newview/core';
import {
  canonicalizeFsPath,
  isBareGitRepo,
  readBlobBytes,
  readTreeEntry,
  resolveCommit,
  safeLoadClonesFile,
} from '@newview/git';
import type { ExtendedCliCommandName } from './args.js';

export function asString(flags: Record<string, string | boolean>, key: string): string | undefined {
  const v = flags[key];
  return typeof v === 'string' ? v : undefined;
}

export function normalizeRepoRelativePath(raw: string): string | null {
  if (/^[A-Za-z]:/.test(raw) || raw.startsWith('\\\\') || raw.startsWith('//')) return null;
  const posix = raw.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!posix || posix.startsWith('/') || posix.endsWith('/')) return null;
  const parts = posix.split('/');
  if (parts.some(p => !p || p === '.' || p === '..')) return null;
  return posix;
}

export function assertConfinedPath(
  cwd: string,
  repoPath: string,
  options: { forWrite?: boolean } = {},
): string | null {
  const normalized = normalizeRepoRelativePath(repoPath);
  if (!normalized) return null;
  const absRoot = resolve(cwd);
  const abs = resolve(absRoot, normalized);
  const lexRel = relative(absRoot, abs);
  if (!lexRel || lexRel.startsWith('..') || isAbsolute(lexRel)) return null;

  let realRoot: string;
  try {
    realRoot = realpathSync(absRoot);
  } catch {
    realRoot = absRoot;
  }

  const parts = normalized.split('/');
  let cur = absRoot;
  let deepestExisting = absRoot;
  for (const part of parts) {
    cur = join(cur, part);
    if (existsSync(cur)) {
      try {
        const lst = lstatSync(cur);
        if (options.forWrite && lst.isSymbolicLink()) {
          return null;
        }
        deepestExisting = cur;
      } catch {
        return null;
      }
    } else {
      break;
    }
  }

  try {
    const realExisting = realpathSync(deepestExisting);
    const realRel = relative(realRoot, realExisting);
    if (realRel === '..' || realRel.startsWith(`..${sep}`) || realRel.startsWith('../') || isAbsolute(realRel)) {
      return null;
    }
  } catch {
    return null;
  }
  return abs;
}

export function sanitizeErrorForDiagnostic(err: unknown, contextLabel = 'Operation failed'): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOENT') return `${contextLabel}: target file or directory does not exist.`;
  if (code === 'EACCES' || code === 'EPERM') return `${contextLabel}: permission denied.`;
  if (code === 'EROFS') return `${contextLabel}: filesystem is read-only.`;
  if (code === 'ENOSPC') return `${contextLabel}: insufficient disk space.`;
  if (code === 'EISDIR') return `${contextLabel}: expected a file, found a directory.`;
  if (code === 'ENOTDIR') return `${contextLabel}: invalid directory path component.`;
  if (code === 'EEXIST') return `${contextLabel}: target already exists.`;
  const raw = err instanceof Error ? err.message : String(err ?? contextLabel);
  const firstLine = raw.split(/\r?\n/)[0] ?? contextLabel;
  const stripped = firstLine
    .replace(/\\\\[^\s'",;)]+/g, '<path>')
    .replace(/[A-Za-z]:[\\/][^\s'",;)]+/g, '<path>')
    .replace(/(?:^|[\s'"=:(])(\/(?:Users|home|tmp|var|etc|opt|private|mnt|root|workspace|Volumes)\/[^\s'",;)]+)/g, m => {
      const lead = m[0] === '/' ? '' : m[0];
      return `${lead}<path>`;
    })
    .replace(/:\s*(?:fatal|error):.*$/i, '')
    .trim();
  return stripped.length > 0 ? stripped.slice(0, 240) : contextLabel;
}

export function rebasePathToRepoRoot(rawPath: string, _origCwd: string, repoRoot: string): string {
  if (isAbsolute(rawPath) || /^[A-Za-z]:[\\/]/.test(rawPath) || rawPath.startsWith('\\\\')) {
    try {
      const canonRoot = canonicalizeFsPath(repoRoot);
      const canonTarget = canonicalizeFsPath(rawPath);
      const rel = relative(canonRoot, canonTarget).replace(/\\/g, '/');
      if (rel && !rel.startsWith('..') && !isAbsolute(rel) && !/^[A-Za-z]:/.test(rel)) {
        return rel;
      }
    } catch {
      // Fall through so normalizeRepoRelativePath rejects outside absolute path
    }
    return rawPath;
  }
  return rawPath.replace(/\\/g, '/');
}

export function resolveTargetRepoCwd(
  cwd: string,
  repoFlag: string | undefined,
  clonesPath: string | undefined,
): { cwd: string; repoAlias: string; clones: ClonesDoc | null; warnings: Diagnostic[]; error?: Diagnostic } {
  const loadedClones = safeLoadClonesFile(clonesPath);
  const clones = loadedClones.clones;
  const sanitizedClonesDiag: Diagnostic | undefined = loadedClones.diagnostic
    ? {
        code: loadedClones.diagnostic.code,
        severity: loadedClones.diagnostic.severity,
        message: `Private clone map could not be loaded: ${sanitizeErrorForDiagnostic(loadedClones.diagnostic.message, 'invalid clones.yaml')}`,
      }
    : undefined;
  const warnings: Diagnostic[] = sanitizedClonesDiag ? [sanitizedClonesDiag] : [];

  let localConfig: ConfigDoc | null = null;
  const cfgPath = join(cwd, '.newview/config.yaml');
  if (!isBareGitRepo(cwd) && existsSync(cfgPath)) {
    try {
      localConfig = loadV1<ConfigDoc>('config', readFileSync(cfgPath));
    } catch {
      // Handled per command where config is required
    }
  } else {
    const headCfgEntry = readTreeEntry(cwd, 'HEAD', '.newview/config.yaml');
    const headCfgBytes = headCfgEntry ? readBlobBytes(cwd, headCfgEntry.oid) : null;
    if (headCfgBytes) {
      try {
        localConfig = loadV1<ConfigDoc>('config', headCfgBytes);
      } catch {
        // Handled per command where config is required
      }
    }
  }

  const localAlias = localConfig?.repository.alias ?? 'default';
  if (!repoFlag || repoFlag === localAlias) {
    return { cwd, repoAlias: repoFlag ?? localAlias, clones, warnings };
  }

  if (sanitizedClonesDiag && !clones) {
    return {
      cwd,
      repoAlias: repoFlag,
      clones: null,
      warnings: [],
      error: {
        code: 'clones.invalid',
        severity: 'error',
        message: sanitizedClonesDiag.message,
      },
    };
  }

  const mapped = resolveClonePath(clones, localConfig?.project.id, repoFlag);
  if (!mapped || !existsSync(mapped)) {
    return {
      cwd,
      repoAlias: repoFlag,
      clones,
      warnings,
      error: {
        code: 'repo.unavailable',
        severity: 'error',
        message: `Repository alias "${repoFlag}" could not be resolved to an accessible local clone.`,
        repo: repoFlag,
      },
    };
  }
  return { cwd: mapped, repoAlias: repoFlag, clones, warnings };
}

export function readGuideSourceFromScope(
  cwd: string,
  guideArg: string,
  headRef?: string,
  draft?: 'staged' | 'worktree',
): { bytes?: Buffer; relPath?: string; headCommit?: string; error?: Diagnostic } {
  const relPath = normalizeRepoRelativePath(guideArg);
  if (!relPath) {
    return {
      error: {
        code: 'cli.invalid-path',
        severity: 'error',
        message: `Guide path "${guideArg}" must be a repository-relative path without traversal.`,
      },
    };
  }
  const confined = assertConfinedPath(cwd, relPath);
  if (!confined) {
    return {
      error: {
        code: 'cli.path-outside-repo',
        severity: 'error',
        message: `Guide path "${guideArg}" resolves outside the repository root.`,
      },
    };
  }

  if (headRef && !draft) {
    const commit = resolveCommit(cwd, headRef);
    if (!commit) {
      return {
        error: {
          code: 'git.head-unavailable',
          severity: 'error',
          message: `Unable to resolve revision "${headRef}".`,
        },
      };
    }
    const entry = readTreeEntry(cwd, commit, relPath);
    if (!entry) {
      return {
        error: {
          code: 'guide.not-found',
          severity: 'error',
          message: `Guide "${relPath}" not found at revision ${commit}.`,
          path: relPath,
        },
      };
    }
    const bytes = readBlobBytes(cwd, entry.oid);
    if (!bytes) {
      return {
        error: {
          code: 'git.blob-unavailable',
          severity: 'error',
          message: `Unable to read blob for "${relPath}" locally.`,
          path: relPath,
        },
      };
    }
    return { bytes, relPath, headCommit: commit };
  }

  if (!existsSync(confined)) {
    return {
      error: {
        code: 'guide.not-found',
        severity: 'error',
        message: `Guide "${relPath}" does not exist on disk.`,
        path: relPath,
      },
    };
  }
  try {
    const bytes = readFileSync(confined);
    return { bytes, relPath };
  } catch (err) {
    return {
      error: {
        code: 'guide.unreadable',
        severity: 'error',
        message: sanitizeErrorForDiagnostic(err, `Unable to read guide "${relPath}"`),
        path: relPath,
      },
    };
  }
}

export function inputError(
  command: ExtendedCliCommandName,
  code: string,
  message: string,
  extra?: Partial<Diagnostic>,
): CliResult {
  return {
    apiVersion: 1,
    command: command as CliCommandName,
    status: 'input-error',
    exitCode: 2,
    diagnostics: [{ code, severity: 'error', message, ...extra }],
  };
}

export function atomicWriteConfinedFile(
  repoRoot: string,
  relPath: string,
  content: Buffer,
  options: { overwrite: boolean; tmpPrefix?: string },
): { ok: true; existedSame?: boolean } | { ok: false; code: string; message: string } {
  const absOut = assertConfinedPath(repoRoot, relPath, { forWrite: true });
  if (!absOut) {
    return {
      ok: false,
      code: 'cli.path-outside-repo',
      message: `Target path "${relPath}" resolves outside repository or traverses a symbolic link.`,
    };
  }
  mkdirSync(dirname(absOut), { recursive: true });
  if (!assertConfinedPath(repoRoot, relPath, { forWrite: true })) {
    return {
      ok: false,
      code: 'cli.path-outside-repo',
      message: `Target path "${relPath}" resolves outside repository or traverses a symbolic link.`,
    };
  }
  const tmpPath = join(
    dirname(absOut),
    `.${options.tmpPrefix ?? 'newview-tmp'}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`,
  );
  try {
    writeFileSync(tmpPath, content, { flag: 'wx' });
    if (options.overwrite) {
      renameSync(tmpPath, absOut);
      return { ok: true };
    }
    try {
      linkSync(tmpPath, absOut);
      return { ok: true };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST' && existsSync(absOut)) {
        const existing = readFileSync(absOut);
        if (existing.equals(content)) {
          return { ok: true, existedSame: true };
        }
        return {
          ok: false,
          code: 'io.exists-different',
          message: `File "${relPath}" already exists with different bytes.`,
        };
      }
      throw err;
    }
  } catch (err) {
    return {
      ok: false,
      code: 'io.write-failed',
      message: sanitizeErrorForDiagnostic(err, `Failed to write "${relPath}"`),
    };
  } finally {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup
    }
  }
}

export function sanitizeTerminalText(
  raw: string,
  options: { allowNewlines?: boolean; preserveTabs?: boolean } = {},
): string {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (options.allowNewlines && code === 0x0a) {
      out += '\n';
      continue;
    }
    if (code === 0x09) {
      out += options.preserveTabs ? '\t' : ' ';
      continue;
    }
    if (
      code < 0x20 ||
      code === 0x7f ||
      (code >= 0x80 && code <= 0x9f) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      out += code <= 0xff ? `\\x${code.toString(16).padStart(2, '0')}` : `\\u${code.toString(16).padStart(4, '0')}`;
      continue;
    }
    out += raw[i];
  }
  return out;
}
