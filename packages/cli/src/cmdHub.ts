import { spawn } from 'node:child_process';
import { closeSync, existsSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CliResult } from '@newview/core';
import { canonicalizeFsPath, resolveGitRepoRoot } from '@newview/git';
import { resolveCliVersion } from './args.js';
import { asString, inputError, sanitizeTerminalText } from './cliShared.js';
import { isAllowedEditorScheme, launchBrowserUrl, normalizeEditorScheme } from './hub/browser.js';
import {
  ensureHubRuntimeDir,
  requestHubOpen,
  requestHubShutdown,
  resolveHubRuntimeDir,
  verifyRunningHub,
  waitForPreviousHubExitAsync,
} from './hub/runtime.js';
import { startHubServer, type RunningHubServer } from './hub/server.js';

export interface RunCliAsyncOptions {
  keepAlive?: boolean;
  runtimeDir?: string;
  workspaceStateDir?: string;
  onHubListening?: (result: CliResult, server: RunningHubServer) => void;
}

export function locateHubBundlePaths(): { workerScriptPath: string; webAssetsDir: string } {
  const here = dirname(fileURLToPath(import.meta.url));
  const workerCandidates = [
    resolve(here, 'newviewWorker.js'),
    resolve(here, '../dist/newviewWorker.js'),
  ];
  const webCandidates = [
    resolve(here, 'hub-web'),
    resolve(here, '../dist/hub-web'),
  ];
  const workerScriptPath = workerCandidates.find(p => existsSync(p)) ?? workerCandidates[0];
  const webAssetsDir = webCandidates.find(p => existsSync(join(p, 'index.html'))) ?? webCandidates[0];
  return { workerScriptPath, webAssetsDir };
}

export function locateHubCliEntryPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, 'cli.js'),
    resolve(here, '../dist/cli.js'),
  ];
  return candidates.find(p => existsSync(p)) ?? candidates[0];
}

function readDaemonLogTailSafe(logPath: string): string {
  try {
    if (!existsSync(logPath) || lstatSync(logPath).isSymbolicLink()) return '';
    const raw = readFileSync(logPath, 'utf8').trim();
    if (!raw) return '';
    const tail = raw.length > 800 ? raw.slice(-800) : raw;
    return sanitizeTerminalText(tail);
  } catch {
    return '';
  }
}

function sleepAsync(ms: number): Promise<void> {
  return new Promise(resolvePromise => {
    const timer = setTimeout(resolvePromise, ms);
    timer.unref?.();
  });
}

export async function handleHubOrReviewAsync(
  command: 'hub' | 'review',
  cmdPositionals: string[],
  flags: Record<string, string | boolean>,
  defaultCwd: string,
  options: RunCliAsyncOptions = {},
): Promise<CliResult> {
  const hostFlag = asString(flags, 'host');
  if (hostFlag !== undefined && hostFlag !== '127.0.0.1') {
    return inputError(
      command,
      'hub.invalid-host',
      `Newview Hub binds strictly to loopback 127.0.0.1; refusing --host "${hostFlag}".`,
    );
  }

  let requestedPort: number | undefined;
  const portRaw = asString(flags, 'port');
  if (portRaw !== undefined) {
    if (!/^\d+$/.test(portRaw)) {
      return inputError(command, 'cli.invalid-arguments', `Expected --port integer 0..65535, got "${portRaw}".`);
    }
    const parsedPort = Number(portRaw);
    if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
      return inputError(command, 'cli.invalid-arguments', `Port out of range (0..65535): "${portRaw}".`);
    }
    requestedPort = parsedPort;
  }

  const editorRaw = asString(flags, 'editor');
  if (editorRaw !== undefined && !isAllowedEditorScheme(editorRaw)) {
    return inputError(
      command,
      'cli.invalid-arguments',
      `Unsupported --editor "${editorRaw}". Allowed: vscode, vscode-insiders, cursor, antigravity, windsurf, zed, idea, copy-only.`,
    );
  }
  const editorScheme = normalizeEditorScheme(editorRaw);

  const runtimeDir = options.runtimeDir ?? resolveHubRuntimeDir();
  const cliVersion = resolveCliVersion();
  const statusFlag = flags.status === true;
  const stopFlag = flags.stop === true;
  const daemonFlag = flags.daemon === true;
  if (statusFlag && stopFlag) {
    return inputError(command, 'cli.conflicting-scope', 'Cannot combine --status and --stop.');
  }
  if (daemonFlag && (statusFlag || stopFlag)) {
    return inputError(command, 'cli.conflicting-scope', 'Cannot combine --daemon with --status or --stop.');
  }

  if (command === 'hub' && statusFlag) {
    const verified = await verifyRunningHub(runtimeDir);
    if (!verified.alive) {
      return {
        apiVersion: 1,
        command: 'hub',
        status: 'ok',
        exitCode: 0,
        diagnostics: [],
        data: { running: false },
      };
    }
    return {
      apiVersion: 1,
      command: 'hub',
      status: 'ok',
      exitCode: 0,
      diagnostics: [],
      data: {
        running: true,
        url: `http://127.0.0.1:${verified.record.port}`,
        port: verified.record.port,
        pid: verified.record.pid,
        version: verified.version,
      },
    };
  }

  if (command === 'hub' && stopFlag) {
    const verified = await verifyRunningHub(runtimeDir);
    if (!verified.alive) {
      return {
        apiVersion: 1,
        command: 'hub',
        status: 'ok',
        exitCode: 0,
        diagnostics: [],
        data: { running: false, stopped: false },
      };
    }
    const stopRes = await requestHubShutdown(verified.record);
    if (!stopRes.ok) {
      return {
        apiVersion: 1,
        command: 'hub',
        status: 'failed',
        exitCode: 1,
        diagnostics: [
          {
            code: 'hub.stop-failed',
            severity: 'error',
            message: stopRes.error ?? 'Failed to stop running Hub instance.',
          },
        ],
      };
    }
    return {
      apiVersion: 1,
      command: 'hub',
      status: 'ok',
      exitCode: 0,
      diagnostics: [],
      data: {
        running: false,
        stopped: true,
        port: verified.record.port,
        pid: verified.record.pid,
      },
    };
  }

  const origCwd = resolve(asString(flags, 'cwd') ?? defaultCwd);
  let targetRepoPath: string | undefined;
  let targetGuidePath: string | undefined;
  let fallbackRepoIfEmpty: string | undefined;

  if (cmdPositionals.length === 1) {
    const p0 = resolve(origCwd, cmdPositionals[0]);
    if (!existsSync(p0)) {
      return inputError(command, 'cli.invalid-path', `Target path does not exist: ${cmdPositionals[0]}`);
    }
    const st = lstatSync(p0);
    if (st.isFile() || p0.endsWith('.newview.yaml')) {
      targetGuidePath = p0;
      const root = resolveGitRepoRoot(dirname(p0));
      if (!root) {
        return inputError(command, 'git.not-a-repository', `Guide "${cmdPositionals[0]}" is not inside a Git repository.`);
      }
      targetRepoPath = canonicalizeFsPath(root);
    } else {
      const root = resolveGitRepoRoot(p0);
      if (!root) {
        return inputError(command, 'git.not-a-repository', `Path "${cmdPositionals[0]}" is not a Git repository.`);
      }
      targetRepoPath = canonicalizeFsPath(root);
    }
  } else if (cmdPositionals.length === 2) {
    const p0 = resolve(origCwd, cmdPositionals[0]);
    if (!existsSync(p0)) {
      return inputError(command, 'cli.invalid-path', `Repository path does not exist: ${cmdPositionals[0]}`);
    }
    const root = resolveGitRepoRoot(p0);
    if (!root) {
      return inputError(command, 'git.not-a-repository', `Path "${cmdPositionals[0]}" is not a Git repository.`);
    }
    targetRepoPath = canonicalizeFsPath(root);
    const p1 = resolve(targetRepoPath, cmdPositionals[1]);
    if (!existsSync(p1)) {
      return inputError(command, 'cli.invalid-path', `Walkthrough file does not exist: ${cmdPositionals[1]}`);
    }
    targetGuidePath = p1;
  } else {
    const root = existsSync(origCwd) ? resolveGitRepoRoot(origCwd) : null;
    if (command === 'review') {
      if (root) {
        targetRepoPath = canonicalizeFsPath(root);
      } else {
        return inputError(
          'review',
          'git.not-a-repository',
          'Working directory is not inside a Git repository. Pass a repository path: `newview review <path>`.',
        );
      }
    } else if (root) {
      fallbackRepoIfEmpty = canonicalizeFsPath(root);
    }
  }

  const rawWaitPid = process.env.NEWVIEW_HUB_WAIT_FOR_PID?.trim();
  const restartWaitForPid =
    rawWaitPid && /^\d+$/.test(rawWaitPid) && Number(rawWaitPid) > 0 ? Number(rawWaitPid) : undefined;
  const restartWaitForInstanceId = process.env.NEWVIEW_HUB_WAIT_FOR_INSTANCE_ID?.trim() || undefined;
  const installedCliEntryPath = process.env.NEWVIEW_HUB_INSTALLED_CLI_ENTRY?.trim() || undefined;
  const runtimeMode: 'global-cli' | 'local-build' =
    process.env.NEWVIEW_HUB_RUNTIME_MODE === 'local-build' ? 'local-build' : 'global-cli';
  delete process.env.NEWVIEW_HUB_WAIT_FOR_PID;
  delete process.env.NEWVIEW_HUB_WAIT_FOR_INSTANCE_ID;
  delete process.env.NEWVIEW_HUB_INSTALLED_CLI_ENTRY;
  delete process.env.NEWVIEW_HUB_RUNTIME_MODE;

  if (restartWaitForPid !== undefined) {
    await waitForPreviousHubExitAsync(runtimeDir, restartWaitForPid, restartWaitForInstanceId, 10_000);
  }

  const trust = flags.trust === true;
  const noOpen = flags['no-open'] === true;

  const existing = await verifyRunningHub(runtimeDir);
  if (existing.alive && (requestedPort === undefined || requestedPort === existing.record.port)) {
    const opened = await requestHubOpen(existing.record, {
      repoPath: targetRepoPath,
      fallbackRepoIfEmpty,
      guidePath: targetGuidePath,
      trust,
      editorScheme,
    });
    if (!opened.ok) {
      return {
        apiVersion: 1,
        command,
        status: 'failed',
        exitCode: 1,
        diagnostics: [{ code: 'hub.attach-failed', severity: 'error', message: opened.error ?? 'Failed to open target in running Hub.' }],
      };
    }
    const baseUrl = `http://127.0.0.1:${existing.record.port}`;
    if (!noOpen && opened.url) {
      const launched = await launchBrowserUrl(opened.url);
      if (flags.json !== true) {
        if (!launched.launched) {
          process.stderr.write(`Open Newview Hub in your browser (single-use, 60s): ${opened.url}\n`);
        } else if (opened.altUrl) {
          process.stderr.write(`Open in another browser (single-use, 60s): ${opened.altUrl}\n`);
        }
      }
    } else if (flags.json !== true && opened.url) {
      process.stderr.write(`Hub auth URL (single-use, 60s): ${opened.url}\n`);
    }
    if (command === 'review') {
      return {
        apiVersion: 1,
        command: 'review',
        status: 'ok',
        exitCode: 0,
        diagnostics: [],
        data: {
          url: baseUrl,
          port: existing.record.port,
          pid: existing.record.pid,
          attached: true,
          repoPath: targetRepoPath!,
          ...(targetGuidePath ? { guidePath: targetGuidePath } : {}),
        },
      };
    }
    return {
      apiVersion: 1,
      command: 'hub',
      status: 'ok',
      exitCode: 0,
      diagnostics: [],
      data: {
        running: true,
        url: baseUrl,
        port: existing.record.port,
        pid: existing.record.pid,
        ...(targetRepoPath ? { repos: [targetRepoPath] } : {}),
        version: existing.version,
      },
    };
  }

  const { workerScriptPath, webAssetsDir } = locateHubBundlePaths();
  if (!existsSync(workerScriptPath) || !existsSync(join(webAssetsDir, 'index.html'))) {
    return {
      apiVersion: 1,
      command,
      status: 'internal-error',
      exitCode: 3,
      diagnostics: [
        {
          code: 'hub.assets-missing',
          severity: 'error',
          message: 'Hub worker or web bundle assets are missing. Run `npm run build` before starting `newview hub`.',
        },
      ],
    };
  }

  if (daemonFlag) {
    const cliEntryPath = locateHubCliEntryPath();
    if (!existsSync(cliEntryPath)) {
      return {
        apiVersion: 1,
        command,
        status: 'internal-error',
        exitCode: 3,
        diagnostics: [
          {
            code: 'hub.assets-missing',
            severity: 'error',
            message: `CLI entry point not found for daemon spawn: ${cliEntryPath}`,
          },
        ],
      };
    }

    ensureHubRuntimeDir(runtimeDir);
    const logPath = join(runtimeDir, 'hub-daemon.log');
    if (existsSync(logPath) && lstatSync(logPath).isSymbolicLink()) {
      return {
        apiVersion: 1,
        command,
        status: 'failed',
        exitCode: 1,
        diagnostics: [
          {
            code: 'hub.daemon-start-failed',
            severity: 'error',
            message: `Refusing to write daemon log to symbolic link: ${logPath}`,
          },
        ],
      };
    }

    const childArgs: string[] = [cliEntryPath, 'hub', '--no-open'];
    if (requestedPort !== undefined) childArgs.push('--port', String(requestedPort));
    if (hostFlag !== undefined) childArgs.push('--host', hostFlag);
    if (editorRaw !== undefined) childArgs.push('--editor', editorRaw);
    const clonesFlagVal = asString(flags, 'clones');
    if (clonesFlagVal) childArgs.push('--clones', clonesFlagVal);
    const baseFlagVal = asString(flags, 'base');
    if (baseFlagVal) childArgs.push('--base', baseFlagVal);
    const cacheRootFlagVal = asString(flags, 'cache-root');
    if (cacheRootFlagVal) childArgs.push('--cache-root', cacheRootFlagVal);

    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      NEWVIEW_HUB_DAEMON_CHILD: '1',
    };
    if (options.runtimeDir) {
      childEnv.NEWVIEW_HUB_RUNTIME_DIR = options.runtimeDir;
    }
    if (options.workspaceStateDir) {
      childEnv.NEWVIEW_HUB_STATE_DIR = options.workspaceStateDir;
    }

    let errFd: number | null = null;
    try {
      errFd = openSync(logPath, 'w', 0o600);
    } catch {
      errFd = null;
    }

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(process.execPath, childArgs, {
        detached: true,
        cwd: runtimeDir,
        stdio: ['ignore', 'ignore', errFd !== null ? errFd : 'ignore'],
        windowsHide: true,
        env: childEnv,
      });
    } finally {
      if (errFd !== null) {
        try {
          closeSync(errFd);
        } catch {
          // ignore
        }
      }
    }

    let exitedEarly = false;
    let earlyExitDetail = '';
    child.once('error', err => {
      exitedEarly = true;
      earlyExitDetail = err.message || String(err);
    });
    child.once('exit', (code, signal) => {
      exitedEarly = true;
      earlyExitDetail = `Daemon exited before becoming ready (code=${code ?? 'null'}, signal=${signal ?? 'null'}).`;
    });

    const deadline = Date.now() + 10_000;
    let verifiedDaemon: Awaited<ReturnType<typeof verifyRunningHub>> = { alive: false, stale: false };
    while (Date.now() < deadline) {
      if (exitedEarly) break;
      const probe = await verifyRunningHub(runtimeDir, 800);
      if (probe.alive && (!child.pid || probe.record.pid === child.pid)) {
        verifiedDaemon = probe;
        break;
      }
      await sleepAsync(100);
    }

    if (!verifiedDaemon.alive) {
      try {
        child.unref();
      } catch {
        // ignore
      }
      const tail = readDaemonLogTailSafe(logPath);
      const reason =
        earlyExitDetail || 'Timed out waiting for detached Newview Hub daemon to pass HMAC health check.';
      return {
        apiVersion: 1,
        command,
        status: 'failed',
        exitCode: 1,
        diagnostics: [
          {
            code: 'hub.daemon-start-failed',
            severity: 'error',
            message: tail ? `${reason} Log: ${tail}` : reason,
          },
        ],
      };
    }

    try {
      child.unref();
    } catch {
      // ignore
    }

    const opened = await requestHubOpen(verifiedDaemon.record, {
      repoPath: targetRepoPath,
      fallbackRepoIfEmpty,
      guidePath: targetGuidePath,
      trust,
      editorScheme,
    });
    if (!opened.ok) {
      return {
        apiVersion: 1,
        command,
        status: 'failed',
        exitCode: 1,
        diagnostics: [
          {
            code: 'hub.attach-failed',
            severity: 'error',
            message: opened.error ?? 'Failed to open target in started Hub daemon.',
          },
        ],
      };
    }

    const baseUrl = `http://127.0.0.1:${verifiedDaemon.record.port}`;
    if (!noOpen && opened.url) {
      const launched = await launchBrowserUrl(opened.url);
      if (flags.json !== true) {
        if (!launched.launched) {
          process.stderr.write(`Open Newview Hub in your browser (single-use, 60s): ${opened.url}\n`);
        } else if (opened.altUrl) {
          process.stderr.write(`Open in another browser (single-use, 60s): ${opened.altUrl}\n`);
        }
      }
    } else if (flags.json !== true && opened.url) {
      process.stderr.write(`Hub auth URL (single-use, 60s): ${opened.url}\n`);
    }

    if (command === 'review') {
      return {
        apiVersion: 1,
        command: 'review',
        status: 'ok',
        exitCode: 0,
        diagnostics: [],
        data: {
          url: baseUrl,
          port: verifiedDaemon.record.port,
          pid: verifiedDaemon.record.pid,
          attached: false,
          repoPath: targetRepoPath!,
          ...(targetGuidePath ? { guidePath: targetGuidePath } : {}),
        },
      };
    }
    return {
      apiVersion: 1,
      command: 'hub',
      status: 'ok',
      exitCode: 0,
      diagnostics: [],
      data: {
        running: true,
        url: baseUrl,
        port: verifiedDaemon.record.port,
        pid: verifiedDaemon.record.pid,
        ...(targetRepoPath ? { repos: [targetRepoPath] } : {}),
        version: verifiedDaemon.version,
      },
    };
  }

  let shutdownResolve: (() => void) | null = null;
  const shutdownPromise = new Promise<void>(resolveShutdown => {
    shutdownResolve = resolveShutdown;
  });

  const running = await startHubServer({
    port: requestedPort,
    allowEphemeralFallback: requestedPort === undefined && restartWaitForPid === undefined,
    ...(options.runtimeDir ? { runtimeDir: options.runtimeDir } : {}),
    ...(options.workspaceStateDir ? { workspaceStateDir: options.workspaceStateDir } : {}),
    workerScriptPath,
    webAssetsDir,
    cliVersion,
    cliEntryPath: locateHubCliEntryPath(),
    ...(installedCliEntryPath ? { installedCliEntryPath } : {}),
    runtimeMode,
    ...(restartWaitForPid !== undefined ? { restartWaitForPid } : {}),
    ...(restartWaitForInstanceId ? { restartWaitForInstanceId } : {}),
    initialRepos: targetRepoPath ? [{ path: targetRepoPath, trusted: trust }] : [],
    ...(fallbackRepoIfEmpty ? { fallbackRepoIfEmpty } : {}),
    initialGuidePath: targetGuidePath,
    editorScheme,
    clonesPath: asString(flags, 'clones'),
    baseBranch: asString(flags, 'base') ?? 'main',
    cacheRoot: asString(flags, 'cache-root'),
    onShutdownRequested: () => shutdownResolve?.(),
  });

  const readyResult: CliResult =
    command === 'review'
      ? {
          apiVersion: 1,
          command: 'review',
          status: 'ok',
          exitCode: 0,
          diagnostics: [],
          data: {
            url: running.baseUrl,
            port: running.port,
            pid: process.pid,
            attached: false,
            repoPath: targetRepoPath!,
            ...(targetGuidePath ? { guidePath: targetGuidePath } : {}),
          },
        }
      : {
          apiVersion: 1,
          command: 'hub',
          status: 'ok',
          exitCode: 0,
          diagnostics: [],
          data: {
            running: true,
            url: running.baseUrl,
            port: running.port,
            pid: process.pid,
            ...(targetRepoPath ? { repos: [targetRepoPath] } : {}),
            version: cliVersion,
          },
        };

  options.onHubListening?.(readyResult, running);

  if (!noOpen) {
    const launched = await launchBrowserUrl(running.launchUrl);
    if (flags.json !== true) {
      if (!launched.launched) {
        process.stderr.write(`Open Newview Hub in your browser (single-use, 60s): ${running.launchUrl}\n`);
      } else {
        const altUrl = `${running.baseUrl}/#auth=${running.issueAuthCode()}`;
        process.stderr.write(`Open in another browser (single-use, 60s): ${altUrl}\n`);
      }
    }
  } else if (flags.json !== true && process.env.NEWVIEW_HUB_DAEMON_CHILD !== '1') {
    process.stderr.write(`Hub auth URL (single-use, 60s): ${running.launchUrl}\n`);
  }

  if (options.keepAlive === false) {
    await running.close();
    return readyResult;
  }

  const onSignal = () => {
    void running.close().finally(() => shutdownResolve?.());
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  await shutdownPromise;
  process.off('SIGINT', onSignal);
  process.off('SIGTERM', onSignal);
  return readyResult;
}
