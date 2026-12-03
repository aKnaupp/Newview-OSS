import { existsSync, lstatSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type { CliCommandName, CliResult } from '@newview/core';
import {
  gitTryText,
  isBareGitRepo,
  isPartialCloneRepo,
  probeGitCapabilities,
  resolveGitRepoRoot,
} from '@newview/git';
import {
  ALLOWED_FLAGS_BY_COMMAND,
  formatUsageText,
  parseCliArgs,
  recognizeCommandFromArgv,
  resolveCliVersion,
  type ExtendedCliCommandName,
} from './args.js';
import { asString, inputError, sanitizeErrorForDiagnostic } from './cliShared.js';
import {
  handleContext,
  handleDiff,
  handleDismiss,
  handleOutline,
  handleSelect,
  handleStep,
} from './cmdAuthorAndRead.js';
import type { RunCliAsyncOptions } from './cmdHub.js';
import { handleIndexBuild, handleIndexPrune, handleIndexQuery } from './cmdIndex.js';
import { handleInit } from './cmdInit.js';
import { handleCheck, handlePolicyInspectOrVerify, handlePolicyLock } from './cmdPolicyAndCheck.js';
import { formatHumanResult } from './formatHuman.js';

if (process.platform === 'win32') {
  process.env.NoDefaultCurrentDirectoryInExePath = '1';
}

export function runCli(argv: string[], defaultCwd = process.cwd()): CliResult {
  let activeCommand: ExtendedCliCommandName = recognizeCommandFromArgv(argv);
  try {
    const parsedArgs = parseCliArgs(argv);
    if (parsedArgs.error || !parsedArgs.parsed) {
      return inputError(
        activeCommand,
        parsedArgs.code ?? 'cli.invalid-arguments',
        parsedArgs.error ?? 'Invalid arguments.',
      );
    }

    const { positionals, flags } = parsedArgs.parsed;

    // Top-level `--help` / `-h`
    if (flags.help === true && positionals.length === 0) {
      for (const flagName of Object.keys(flags)) {
        if (!ALLOWED_FLAGS_BY_COMMAND.help.flags.has(flagName)) {
          return inputError('help', 'cli.invalid-arguments', `Flag --${flagName} is not supported by "help".`);
        }
      }
      return {
        apiVersion: 1,
        command: 'help',
        status: 'ok',
        exitCode: 0,
        diagnostics: [],
        data: { usage: formatUsageText() },
      };
    }

    // Top-level `--version` / `-v` / `-V` (strictly top-level with no subcommand!)
    if (flags.version === true && positionals.length === 0) {
      activeCommand = 'version';
      for (const flagName of Object.keys(flags)) {
        if (!ALLOWED_FLAGS_BY_COMMAND.version.flags.has(flagName)) {
          return inputError('version', 'cli.invalid-arguments', `Flag --${flagName} is not supported by "version".`);
        }
      }
      return {
        apiVersion: 1,
        command: 'version' as CliCommandName,
        status: 'ok',
        exitCode: 0,
        diagnostics: [],
        data: { version: resolveCliVersion() },
      };
    }

    if (positionals.length === 0) {
      return inputError(
        null,
        'cli.missing-command',
        'Expected a Newview command (check, diff, select, outline, step, context, policy, index).',
      );
    }

    const first = positionals[0];
    const second = positionals[1];
    let cmdPositionals: string[];

    if (first === 'policy') {
      if (second === 'inspect' || second === 'verify' || second === 'lock') {
        activeCommand = `policy ${second}` as CliCommandName;
        cmdPositionals = positionals.slice(2);
      } else {
        return inputError(
          null,
          'cli.unknown-command',
          `Unknown policy subcommand "${second ?? ''}". Expected inspect, verify, or lock.`,
        );
      }
    } else if (first === 'index') {
      if (second === 'build' || second === 'query' || second === 'prune') {
        activeCommand = `index ${second}` as CliCommandName;
        cmdPositionals = positionals.slice(2);
      } else {
        return inputError(
          null,
          'cli.unknown-command',
          `Unknown index subcommand "${second ?? ''}". Expected build, query, or prune.`,
        );
      }
    } else if (
      first === 'check' ||
      first === 'init' ||
      first === 'dismiss' ||
      first === 'diff' ||
      first === 'select' ||
      first === 'outline' ||
      first === 'step' ||
      first === 'context'
    ) {
      activeCommand = first;
      cmdPositionals = positionals.slice(1);
    } else if (first === 'hub' || first === 'review') {
      return inputError(
        first,
        'cli.async-command',
        `Command "${first}" starts or communicates with the Local Review Hub asynchronously; invoke via the \`newview\` binary or \`runCliAsync()\`.`,
      );
    } else {
      return inputError(null, 'cli.unknown-command', `Unknown command "${first}".`);
    }

    const spec = ALLOWED_FLAGS_BY_COMMAND[activeCommand!];
    if (cmdPositionals.length > spec.maxPositionals) {
      return inputError(
        activeCommand,
        'cli.unexpected-positional',
        `Command "${activeCommand}" accepts at most ${spec.maxPositionals} positional argument(s), got ${cmdPositionals.length}.`,
      );
    }
    for (const flagName of Object.keys(flags)) {
      if (!spec.flags.has(flagName)) {
        return inputError(
          activeCommand,
          'cli.invalid-arguments',
          `Flag --${flagName} is not supported by "${activeCommand}".`,
        );
      }
    }

    if (flags.help === true) {
      return {
        apiVersion: 1,
        command: 'help',
        status: 'ok',
        exitCode: 0,
        diagnostics: [],
        data: { usage: formatUsageText() },
      };
    }

    for (const hostPathFlag of ['merge-queue', 'clones', 'cache-root'] as const) {
      const rawVal = asString(flags, hostPathFlag);
      if (rawVal && rawVal.trim().length > 0 && !isAbsolute(rawVal)) {
        flags[hostPathFlag] = resolve(defaultCwd, rawVal);
      }
    }

    const origCwd = resolve(asString(flags, 'cwd') ?? defaultCwd);
    let cwdIsDir = false;
    try {
      cwdIsDir = existsSync(origCwd) && lstatSync(origCwd).isDirectory();
    } catch {
      cwdIsDir = false;
    }
    if (!cwdIsDir) {
      return inputError(activeCommand, 'cli.invalid-cwd', 'Working directory does not exist or is not a directory.');
    }
    const gitCaps = probeGitCapabilities();
    if (!gitCaps.available) {
      return {
        apiVersion: 1,
        command: activeCommand as CliCommandName,
        status: 'internal-error',
        exitCode: 3,
        diagnostics: [
          {
            code: 'git.not-found',
            severity: 'error',
            message: 'Git executable is unavailable or failed to start.',
          },
        ],
      };
    }

    const topLevelCheck = gitTryText(origCwd, ['rev-parse', '--show-toplevel']);
    if (topLevelCheck.error) {
      return {
        apiVersion: 1,
        command: activeCommand as CliCommandName,
        status: 'internal-error',
        exitCode: 3,
        diagnostics: [{ code: 'git.unavailable', severity: 'error', message: 'Unable to invoke Git.' }],
      };
    }
    let repoRoot: string;
    if (topLevelCheck.ok) {
      repoRoot = topLevelCheck.stdout.trim() || origCwd;
    } else {
      if (/dubious ownership/i.test(topLevelCheck.stderr)) {
        return inputError(
          activeCommand,
          'git.dubious-ownership',
          'Git rejected this repository due to dubious ownership. Configure safe.directory in your global Git config.',
        );
      }
      const bareRoot = resolveGitRepoRoot(origCwd);
      if (!bareRoot) {
        return inputError(activeCommand, 'git.not-a-repository', 'Working directory is not inside a Git repository.');
      }
      repoRoot = bareRoot;
    }

    if (
      isBareGitRepo(repoRoot) &&
      (activeCommand === 'init' || activeCommand === 'policy lock' || flags.draft !== undefined)
    ) {
      return inputError(
        activeCommand,
        'git.bare-unsupported',
        `Command "${activeCommand}"${flags.draft !== undefined ? ' with --draft' : ''} requires a Git worktree and cannot run in a bare repository.`,
      );
    }

    if (isPartialCloneRepo(repoRoot) && !gitCaps.supportsNoLazyFetch) {
      return inputError(
        activeCommand,
        'git.unsupported',
        'Installed Git version does not reliably support GIT_NO_LAZY_FETCH on partial/promisor clones (Git >= 2.45 required).',
      );
    }

    if (activeCommand === 'init') return handleInit(repoRoot, flags);
    if (activeCommand === 'policy inspect') return handlePolicyInspectOrVerify('policy inspect', repoRoot, flags);
    if (activeCommand === 'policy verify') return handlePolicyInspectOrVerify('policy verify', repoRoot, flags);
    if (activeCommand === 'policy lock') return handlePolicyLock(repoRoot, origCwd, flags);
    if (activeCommand === 'index build') return handleIndexBuild(repoRoot, flags);
    if (activeCommand === 'index query') return handleIndexQuery(repoRoot, origCwd, flags);
    if (activeCommand === 'index prune') return handleIndexPrune(flags);
    if (activeCommand === 'check') return handleCheck(repoRoot, origCwd, cmdPositionals, flags);
    if (activeCommand === 'dismiss') return handleDismiss(repoRoot, origCwd, cmdPositionals, flags);
    if (activeCommand === 'diff') return handleDiff(repoRoot, flags);
    if (activeCommand === 'select') return handleSelect(repoRoot, origCwd, flags);
    if (activeCommand === 'outline') return handleOutline(repoRoot, origCwd, cmdPositionals, flags);
    if (activeCommand === 'step') return handleStep(repoRoot, origCwd, cmdPositionals, flags);
    if (activeCommand === 'context') return handleContext(repoRoot, origCwd, cmdPositionals, flags);

    return inputError(null, 'cli.unknown-command', `Unknown command "${first}".`);
  } catch (err) {
    const safeMsg = sanitizeErrorForDiagnostic(err, 'Unexpected internal error');
    if (activeCommand === null) {
      return inputError(null, 'cli.invalid-arguments', safeMsg);
    }
    return {
      apiVersion: 1,
      command: activeCommand as CliCommandName,
      status: 'internal-error',
      exitCode: 3,
      diagnostics: [{ code: 'internal.unexpected', severity: 'error', message: safeMsg }],
    };
  }
}

export async function runCliAsync(
  argv: string[],
  defaultCwd = process.cwd(),
  options: RunCliAsyncOptions = {},
): Promise<CliResult> {
  const recognized = recognizeCommandFromArgv(argv);
  if (recognized !== 'hub' && recognized !== 'review') {
    return runCli(argv, defaultCwd);
  }
  try {
    const parsedArgs = parseCliArgs(argv);
    if (parsedArgs.error || !parsedArgs.parsed) {
      return inputError(
        recognized,
        parsedArgs.code ?? 'cli.invalid-arguments',
        parsedArgs.error ?? 'Invalid arguments.',
      );
    }
    const { positionals, flags } = parsedArgs.parsed;
    const cmdPositionals = positionals.slice(1);
    const spec = ALLOWED_FLAGS_BY_COMMAND[recognized];
    if (cmdPositionals.length > spec.maxPositionals) {
      return inputError(
        recognized,
        'cli.unexpected-positional',
        `Command "${recognized}" accepts at most ${spec.maxPositionals} positional argument(s), got ${cmdPositionals.length}.`,
      );
    }
    for (const flagName of Object.keys(flags)) {
      if (!spec.flags.has(flagName)) {
        return inputError(
          recognized,
          'cli.invalid-arguments',
          `Flag --${flagName} is not supported by "${recognized}".`,
        );
      }
    }
    if (flags.help === true) {
      return {
        apiVersion: 1,
        command: 'help',
        status: 'ok',
        exitCode: 0,
        diagnostics: [],
        data: { usage: formatUsageText() },
      };
    }
    for (const hostPathFlag of ['clones', 'cache-root'] as const) {
      const rawVal = asString(flags, hostPathFlag);
      if (rawVal && rawVal.trim().length > 0 && !isAbsolute(rawVal)) {
        flags[hostPathFlag] = resolve(defaultCwd, rawVal);
      }
    }
    const { handleHubOrReviewAsync } = await import('./cmdHub.js');
    return await handleHubOrReviewAsync(recognized, cmdPositionals, flags, defaultCwd, options);
  } catch (err) {
    return {
      apiVersion: 1,
      command: recognized,
      status: 'internal-error',
      exitCode: 3,
      diagnostics: [
        {
          code: 'internal.unexpected',
          severity: 'error',
          message: sanitizeErrorForDiagnostic(err, 'Unexpected Hub error'),
        },
      ],
    };
  }
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const handlePipeError = (err: NodeJS.ErrnoException) => {
    if (err.code === 'EPIPE') {
      process.exit(process.exitCode ?? 0);
    }
    throw err;
  };
  process.stdout.on('error', handlePipeError);
  process.stderr.on('error', handlePipeError);

  const parsed = parseCliArgs(argv);
  const wantJson = parsed.parsed ? parsed.parsed.flags.json === true : argv.includes('--json');

  if (parsed.parsed?.flags.help === true) {
    if (wantJson) {
      process.stdout.write(
        JSON.stringify({
          apiVersion: 1,
          command: 'help',
          status: 'ok',
          exitCode: 0,
          diagnostics: [],
          data: { usage: formatUsageText() },
        }) + '\n',
      );
    } else {
      process.stdout.write(formatUsageText());
    }
    process.exitCode = 0;
    return;
  }

  if (
    parsed.parsed?.flags.version === true &&
    parsed.parsed.positionals.length === 0 &&
    Object.keys(parsed.parsed.flags).every(k => k === 'version' || k === 'json')
  ) {
    const version = resolveCliVersion();
    if (wantJson) {
      process.stdout.write(
        JSON.stringify({
          apiVersion: 1,
          command: 'version',
          status: 'ok',
          exitCode: 0,
          diagnostics: [],
          data: { version },
        }) + '\n',
      );
    } else {
      process.stdout.write(`${version}\n`);
    }
    process.exitCode = 0;
    return;
  }

  let emittedReady = false;
  const emitResult = (res: CliResult) => {
    if (wantJson) {
      process.stdout.write(JSON.stringify(res) + '\n');
    } else {
      const out = formatHumanResult(res);
      if (res.exitCode === 0) process.stdout.write(out);
      else process.stderr.write(out);
    }
  };

  const result = await runCliAsync(argv, process.cwd(), {
    keepAlive: true,
    onHubListening: readyResult => {
      emittedReady = true;
      emitResult(readyResult);
    },
  });

  if (!emittedReady) {
    emitResult(result);
  }
  process.exitCode = result.exitCode;
}
