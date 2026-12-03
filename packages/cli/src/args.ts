import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CliCommandName } from '@newview/core';

export type ExtendedCliCommandName = CliCommandName | 'version';

export interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | boolean>;
}

export const VALUE_FLAGS = new Set([
  'repo',
  'clones',
  'base',
  'head',
  'policy-ref',
  'env',
  'draft',
  'merge-queue',
  'out',
  'path',
  'side',
  'lines',
  'symbol',
  'symbol-kind',
  'step',
  'format',
  'at',
  'line',
  'text',
  'tag',
  'guide',
  'decision',
  'cwd',
  'cache-root',
  'keep',
  'project',
  'alias',
  'guides-dir',
  'mode',
  'lock-name',
  'skills-target',
  'rule',
  'ref',
  'reason',
  'kind',
  'id',
  'role',
  'port',
  'host',
  'editor',
]);

export const BOOLEAN_FLAGS = new Set([
  'json',
  'offline',
  'file-scope',
  'help',
  'version',
  'trust-filters',
  'with-lock',
  'with-skills',
  'skills-only',
  'force',
  'pin',
  'write',
  'no-gitattributes',
  'no-open',
  'trust',
  'stop',
  'status',
  'daemon',
]);

export function formatUsageText(): string {
  return [
    'Usage: newview <command> [options]',
    '',
    'Commands:',
    '  hub [PATH]               Start or manage the hardened localhost Local Review Hub',
    '  review [PATH] [GUIDE]    Open a repository or walkthrough in the Local Review Hub',
    '  init                     Bootstrap .newview/config.yaml & .gitattributes (or --skills-only)',
    '  check [GUIDE]            Validate guide, policy, coverage, and merge-queue manifests',
    '  dismiss GUIDE            Compute or write a fingerprinted signal dismissal or manual exclusion',
    '  policy inspect           Show effective policy snapshot and origins',
    '  policy verify            Verify pinned policy lock and effective snapshot',
    '  policy lock --out PATH   Materialize a versioned policy lock file (optional --pin)',
    '  diff                     Compute deterministic Git diff for a PR or local draft',
    '  select                   Compute verified blob, range, and anchor for a text slice',
    '  outline GUIDE            Show flows and steps of a guide',
    '  step GUIDE --step ID     Resolve displayed blocks for one step',
    '  context GUIDE --step ID  Build redacted YAML/TOON context and token counts',
    '  index build              Build local history index generation',
    '  index query              Query local history index by location, symbol, tag, text, or ID',
    '  index prune              Prune obsolete local index generations and staging directories',
    '',
    'Top-level flags: --version (-v, -V) --help (-h) --json',
    'Common flags: --json --offline --env local|ci --base REF --head REF --policy-ref REF --draft staged|worktree --repo ALIAS --clones FILE --cache-root DIR',
    '',
  ].join('\n');
}

/**
 * R031: Extract the recognized CLI command from raw argv BEFORE rejecting invalid flags,
 * so argument errors preserve `command` instead of emitting `command: null`.
 * Top-level `--version` / `-v` / `-V` (outside `VALUE_FLAGS`) resolves to `'version'` ONLY when no subcommand is present.
 */
export function recognizeCommandFromArgv(argv: string[]): ExtendedCliCommandName {
  const nonFlag: string[] = [];
  let sawTopVersion = false;
  let sawHelp = false;
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === '--') {
      nonFlag.push(...argv.slice(i + 1));
      break;
    }
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=');
      const name = eq >= 0 ? tok.slice(2, eq) : tok.slice(2);
      if (eq < 0 && VALUE_FLAGS.has(name)) {
        i++;
        continue;
      }
      if (name === 'version' && eq < 0) sawTopVersion = true;
      if (name === 'help' && eq < 0) sawHelp = true;
      continue;
    }
    if (tok === '-v' || tok === '-V') {
      sawTopVersion = true;
      continue;
    }
    if (tok === '-h') {
      sawHelp = true;
      continue;
    }
    if (tok.startsWith('-') && tok !== '-') continue;
    nonFlag.push(tok);
    if (nonFlag.length >= 2) break;
  }
  const first = nonFlag[0];
  const second = nonFlag[1];
  if (!first) {
    if (sawHelp) return 'help';
    if (sawTopVersion) return 'version';
    return null;
  }
  if (first === 'policy') {
    if (second === 'inspect') return 'policy inspect';
    if (second === 'verify') return 'policy verify';
    if (second === 'lock') return 'policy lock';
    return null;
  }
  if (first === 'index') {
    if (second === 'build') return 'index build';
    if (second === 'query') return 'index query';
    if (second === 'prune') return 'index prune';
    return null;
  }
  if (
    first === 'check' ||
    first === 'init' ||
    first === 'dismiss' ||
    first === 'hub' ||
    first === 'review' ||
    first === 'diff' ||
    first === 'select' ||
    first === 'outline' ||
    first === 'step' ||
    first === 'context'
  ) {
    return first;
  }
  return null;
}

export const ALLOWED_FLAGS_BY_COMMAND: Record<
  Exclude<ExtendedCliCommandName, null>,
  { maxPositionals: number; flags: Set<string> }
> = {
  check: {
    maxPositionals: 1,
    flags: new Set([
      'json',
      'offline',
      'env',
      'base',
      'head',
      'policy-ref',
      'draft',
      'merge-queue',
      'repo',
      'clones',
      'cwd',
      'trust-filters',
      'help',
    ]),
  },
  init: {
    maxPositionals: 0,
    flags: new Set([
      'json',
      'project',
      'alias',
      'guides-dir',
      'mode',
      'with-lock',
      'lock-name',
      'with-skills',
      'skills-only',
      'skills-target',
      'no-gitattributes',
      'force',
      'cwd',
      'help',
    ]),
  },
  dismiss: {
    maxPositionals: 1,
    flags: new Set([
      'json',
      'offline',
      'kind',
      'rule',
      'ref',
      'reason',
      'id',
      'base',
      'head',
      'policy-ref',
      'draft',
      'write',
      'repo',
      'clones',
      'cwd',
      'trust-filters',
      'help',
    ]),
  },
  hub: {
    maxPositionals: 1,
    flags: new Set([
      'json',
      'port',
      'host',
      'no-open',
      'trust',
      'editor',
      'status',
      'stop',
      'daemon',
      'clones',
      'base',
      'cache-root',
      'cwd',
      'help',
    ]),
  },
  review: {
    maxPositionals: 2,
    flags: new Set([
      'json',
      'port',
      'host',
      'no-open',
      'trust',
      'editor',
      'daemon',
      'clones',
      'base',
      'cache-root',
      'cwd',
      'help',
    ]),
  },
  'policy inspect': {
    maxPositionals: 0,
    flags: new Set(['json', 'offline', 'policy-ref', 'head', 'repo', 'clones', 'cwd', 'help']),
  },
  'policy verify': {
    maxPositionals: 0,
    flags: new Set(['json', 'offline', 'policy-ref', 'head', 'repo', 'clones', 'cwd', 'help']),
  },
  'policy lock': {
    maxPositionals: 0,
    flags: new Set(['json', 'offline', 'out', 'pin', 'repo', 'clones', 'cwd', 'help']),
  },
  diff: {
    maxPositionals: 0,
    flags: new Set(['json', 'offline', 'base', 'head', 'draft', 'repo', 'clones', 'cwd', 'trust-filters', 'help']),
  },
  select: {
    maxPositionals: 0,
    flags: new Set([
      'json',
      'offline',
      'base',
      'head',
      'draft',
      'path',
      'side',
      'lines',
      'role',
      'symbol',
      'symbol-kind',
      'file-scope',
      'repo',
      'clones',
      'cwd',
      'trust-filters',
      'help',
    ]),
  },
  outline: {
    maxPositionals: 1,
    flags: new Set(['json', 'offline', 'head', 'draft', 'repo', 'clones', 'cwd', 'help']),
  },
  step: {
    maxPositionals: 1,
    flags: new Set(['json', 'offline', 'step', 'base', 'head', 'draft', 'repo', 'clones', 'cwd', 'trust-filters', 'help']),
  },
  context: {
    maxPositionals: 1,
    flags: new Set([
      'json',
      'offline',
      'step',
      'format',
      'base',
      'head',
      'draft',
      'repo',
      'clones',
      'cwd',
      'trust-filters',
      'help',
    ]),
  },
  'index build': {
    maxPositionals: 0,
    flags: new Set(['json', 'offline', 'head', 'repo', 'clones', 'cwd', 'cache-root', 'help']),
  },
  'index query': {
    maxPositionals: 0,
    flags: new Set([
      'json',
      'offline',
      'at',
      'path',
      'line',
      'symbol',
      'text',
      'tag',
      'guide',
      'step',
      'decision',
      'repo',
      'clones',
      'cwd',
      'cache-root',
      'help',
    ]),
  },
  'index prune': {
    maxPositionals: 0,
    flags: new Set(['json', 'offline', 'keep', 'cwd', 'cache-root', 'help']),
  },
  help: {
    maxPositionals: 0,
    flags: new Set(['json', 'help']),
  },
  version: {
    maxPositionals: 0,
    flags: new Set(['json', 'version', 'help']),
  },
};

export function parseCliArgs(argv: string[]): { parsed?: ParsedArgs; error?: string; code?: string } {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  const seenFlags = new Set<string>();
  let i = 0;
  while (i < argv.length) {
    const tok = argv[i];
    if (tok === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=');
      const name = eq >= 0 ? tok.slice(2, eq) : tok.slice(2);
      const inlineVal = eq >= 0 ? tok.slice(eq + 1) : undefined;
      if (BOOLEAN_FLAGS.has(name)) {
        if (inlineVal !== undefined) {
          return { error: `Flag --${name} does not accept a value.` };
        }
        if (seenFlags.has(name)) {
          return { error: `Duplicate flag --${name}.` };
        }
        seenFlags.add(name);
        flags[name] = true;
        i++;
        continue;
      }
      if (VALUE_FLAGS.has(name)) {
        if (seenFlags.has(name)) {
          return { error: `Duplicate flag --${name}.` };
        }
        seenFlags.add(name);
        if (inlineVal !== undefined) {
          if (inlineVal.length === 0) {
            return {
              error: `Flag --${name} requires a non-empty value.`,
              ...(name === 'merge-queue' ? { code: 'merge-queue.missing' } : {}),
            };
          }
          flags[name] = inlineVal;
          i++;
          continue;
        }
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('--')) {
          return {
            error: `Flag --${name} requires a value.`,
            ...(name === 'merge-queue' ? { code: 'merge-queue.missing' } : {}),
          };
        }
        if (next.length === 0) {
          return {
            error: `Flag --${name} requires a non-empty value.`,
            ...(name === 'merge-queue' ? { code: 'merge-queue.missing' } : {}),
          };
        }
        flags[name] = next;
        i += 2;
        continue;
      }
      return { error: `Unknown option --${name}.` };
    }
    if (tok === '-h') {
      if (seenFlags.has('help')) {
        return { error: 'Duplicate flag --help.' };
      }
      seenFlags.add('help');
      flags.help = true;
      i++;
      continue;
    }
    if (tok === '-v' || tok === '-V') {
      if (seenFlags.has('version')) {
        return { error: 'Duplicate flag --version.' };
      }
      seenFlags.add('version');
      flags.version = true;
      i++;
      continue;
    }
    // R012: Reject unknown short flags (`-x`) instead of silently treating them as positionals!
    if (tok.startsWith('-') && tok !== '-') {
      return { error: `Unknown option ${tok}.` };
    }
    positionals.push(tok);
    i++;
  }
  return { parsed: { positionals, flags } };
}

export function resolveCliVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    for (const candidate of [resolve(here, '../package.json'), resolve(here, '../../package.json')]) {
      if (existsSync(candidate)) {
        const pkg = JSON.parse(readFileSync(candidate, 'utf8')) as { name?: string; version?: string };
        if (pkg.version && (!pkg.name || pkg.name === '@newview/cli' || pkg.name.startsWith('@newview/'))) {
          return pkg.version;
        }
      }
    }
  } catch {
    // fallback
  }
  return '0.1.0';
}
