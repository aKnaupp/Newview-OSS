import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildBrowserLaunchSpec,
  isValidHubLaunchUrl,
  launchBrowserUrl,
  scrubAuthTokens,
} from '../packages/cli/dist/testing.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI_BIN = join(REPO_ROOT, 'packages/cli/dist/cli.js');
const AUTH_URL_LINE_RE =
  /^Hub auth URL \(single-use, 60s\): http:\/\/127\.0\.0\.1:([0-9]{1,5})\/#auth=[A-Za-z0-9_-]{16,128}$/;

function safeRm(target) {
  try {
    rmSync(target, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });
  } catch {
    // Best-effort Windows temp cleanup
  }
}

function createMockChild() {
  const child = new EventEmitter();
  child.stderr = new PassThrough();
  child.killCalled = false;
  child.unrefCalled = false;
  child.kill = () => {
    child.killCalled = true;
    return true;
  };
  child.unref = () => {
    child.unrefCalled = true;
  };
  return child;
}

function runProcess(command, args, { cwd = REPO_ROOT, env = process.env, timeoutMs = 25_000 } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, {
      cwd,
      env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch {
        // ignore
      }
      rejectPromise(
        new Error(
          `Process timed out after ${timeoutMs}ms: ${command} ${args.join(' ')}\nstderr=${Buffer.concat(stderrChunks).toString('utf8')}`,
        ),
      );
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', chunk => stdoutChunks.push(Buffer.from(chunk)));
    child.stderr?.on('data', chunk => stderrChunks.push(Buffer.from(chunk)));
    child.once('error', err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(err);
    });
    child.once('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({
        exitCode: code,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });
  });
}

// ---------------------------------------------------------------------------
// Group 1 (Unit, multi-OS): URL validation, token scrubbing, launch spec, win32/POSIX spawn behavior
// ---------------------------------------------------------------------------

test('isValidHubLaunchUrl enforces port range 1..65535, loopback IP, and rejects metacharacters', () => {
  // Valid URLs
  assert.equal(isValidHubLaunchUrl('http://127.0.0.1:1/'), true);
  assert.equal(isValidHubLaunchUrl('http://127.0.0.1:47319/'), true);
  assert.equal(isValidHubLaunchUrl('http://127.0.0.1:65535/'), true);
  assert.equal(isValidHubLaunchUrl('http://127.0.0.1:47319/#auth=abcdefghijklmnop'), true);
  assert.equal(
    isValidHubLaunchUrl(`http://127.0.0.1:47319/#auth=${'aB0_-'.repeat(25)}xyz`),
    true,
  );

  // Invalid port bounds
  assert.equal(isValidHubLaunchUrl('http://127.0.0.1:0/'), false);
  assert.equal(isValidHubLaunchUrl('http://127.0.0.1:0/#auth=abcdefghijklmnop'), false);
  assert.equal(isValidHubLaunchUrl('http://127.0.0.1:65536/'), false);
  assert.equal(isValidHubLaunchUrl('http://127.0.0.1:99999/'), false);
  assert.equal(isValidHubLaunchUrl('http://127.0.0.1:100000/'), false);

  // Non-loopback, wrong scheme, extra path, bad token length, metacharacters
  assert.equal(isValidHubLaunchUrl('http://localhost:47319/'), false);
  assert.equal(isValidHubLaunchUrl('http://0.0.0.0:47319/'), false);
  assert.equal(isValidHubLaunchUrl('http://127.0.0.2:47319/'), false);
  assert.equal(isValidHubLaunchUrl('https://127.0.0.1:47319/'), false);
  assert.equal(isValidHubLaunchUrl('http://127.0.0.1:47319/path'), false);
  assert.equal(isValidHubLaunchUrl('http://127.0.0.1:47319/#auth=short_token'), false);
  assert.equal(
    isValidHubLaunchUrl(`http://127.0.0.1:47319/#auth=${'a'.repeat(129)}`),
    false,
  );
  assert.equal(isValidHubLaunchUrl("http://127.0.0.1:47319/'; calc.exe; '"), false);
  assert.equal(isValidHubLaunchUrl('http://127.0.0.1:47319/#auth=abcdefghijklmnop;whoami'), false);
  assert.equal(isValidHubLaunchUrl('http://127.0.0.1:47319/#auth=abcdefghijklmnop&foo=1'), false);
});

test('scrubAuthTokens redacts all #auth= tokens without modifying unrelated text', () => {
  const psStderr =
    "Start-Process : Cannot open 'http://127.0.0.1:47319/#auth=SECRET_TOKEN_1234567890' (code 1)";
  const scrubbed = scrubAuthTokens(psStderr);
  assert.equal(
    scrubbed,
    "Start-Process : Cannot open 'http://127.0.0.1:47319/#auth=<redacted>' (code 1)",
  );
  assert.equal(scrubbed.includes('SECRET_TOKEN_1234567890'), false);

  const multi =
    'first=http://127.0.0.1:1234/#auth=TokenOne_12345678 second="http://127.0.0.1:1234/#AUTH=TokenTwo_87654321"';
  assert.equal(
    scrubAuthTokens(multi),
    'first=http://127.0.0.1:1234/#auth=<redacted> second="http://127.0.0.1:1234/#auth=<redacted>"',
  );

  assert.equal(scrubAuthTokens('plain error message'), 'plain error message');
});

test('buildBrowserLaunchSpec resolves win32 PowerShell safely and preserves POSIX commands', () => {
  const validUrl = 'http://127.0.0.1:47319/#auth=ValidToken_0123456789';

  const winSpec = buildBrowserLaunchSpec(validUrl, {
    platform: 'win32',
    systemRoot: 'C:\\Windows',
    existsSyncImpl: p => p === 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  });
  assert.equal(winSpec.ok, true);
  if (winSpec.ok) {
    assert.equal(winSpec.isWin32, true);
    assert.equal(
      winSpec.cmd,
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    );
    assert.deepEqual(winSpec.args, [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `Start-Process -FilePath '${validUrl}' -WindowStyle Normal -ErrorAction Stop`,
    ]);
  }

  const relativeSysRoot = buildBrowserLaunchSpec(validUrl, {
    platform: 'win32',
    systemRoot: 'Windows',
    existsSyncImpl: () => true,
  });
  assert.equal(relativeSysRoot.ok, false);

  const emptySysRoot = buildBrowserLaunchSpec(validUrl, {
    platform: 'win32',
    systemRoot: '',
    existsSyncImpl: () => true,
  });
  assert.equal(emptySysRoot.ok, false);

  const missingPs = buildBrowserLaunchSpec(validUrl, {
    platform: 'win32',
    systemRoot: 'C:\\Windows',
    existsSyncImpl: () => false,
  });
  assert.equal(missingPs.ok, false);

  const macSpec = buildBrowserLaunchSpec(validUrl, { platform: 'darwin' });
  assert.deepEqual(macSpec, {
    ok: true,
    cmd: '/usr/bin/open',
    args: [validUrl],
    isWin32: false,
  });

  const linuxSpec = buildBrowserLaunchSpec(validUrl, { platform: 'linux' });
  assert.deepEqual(linuxSpec, {
    ok: true,
    cmd: 'xdg-open',
    args: [validUrl],
    isWin32: false,
  });

  const invalidPortSpec = buildBrowserLaunchSpec('http://127.0.0.1:0/', {
    platform: 'win32',
    systemRoot: 'C:\\Windows',
    existsSyncImpl: () => true,
  });
  assert.equal(invalidPortSpec.ok, false);
});

test('launchBrowserUrl win32 branch verifies spawn options, redacts errors, and handles timeouts', async () => {
  const validUrl = 'http://127.0.0.1:47319/#auth=SECRET_TOKEN_1234567890';
  const winOpts = {
    platform: 'win32',
    systemRoot: 'C:\\Windows',
    existsSyncImpl: () => true,
  };

  // 1. Exit 0 -> { launched: true } with exact non-detached win32 options
  let capturedCall = null;
  const okRes = await launchBrowserUrl(validUrl, {
    ...winOpts,
    spawnImpl: (cmd, args, opts) => {
      capturedCall = { cmd, args, opts };
      const child = createMockChild();
      queueMicrotask(() => child.emit('close', 0, null));
      return child;
    },
  });
  assert.deepEqual(okRes, { launched: true });
  assert.ok(capturedCall);
  assert.equal(
    capturedCall.cmd,
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  );
  assert.deepEqual(capturedCall.args, [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `Start-Process -FilePath '${validUrl}' -WindowStyle Normal -ErrorAction Stop`,
  ]);
  assert.equal(capturedCall.opts.shell, false);
  assert.equal(capturedCall.opts.detached, false);
  assert.equal(capturedCall.opts.windowsHide, true);
  assert.deepEqual(capturedCall.opts.stdio, ['ignore', 'ignore', 'pipe']);

  // 2. Non-zero exit with PowerShell stderr echoing #auth= -> scrubbed cleanly
  const nonZeroRes = await launchBrowserUrl(validUrl, {
    ...winOpts,
    spawnImpl: () => {
      const child = createMockChild();
      queueMicrotask(() => {
        child.stderr.write(
          "Start-Process : Failed for 'http://127.0.0.1:47319/#auth=SECRET_TOKEN_1234567890'\r\n",
        );
        child.stderr.end();
        child.emit('close', 1, null);
      });
      return child;
    },
  });
  assert.equal(nonZeroRes.launched, false);
  assert.ok(nonZeroRes.error?.includes('#auth=<redacted>'));
  assert.equal(nonZeroRes.error?.includes('SECRET_TOKEN_1234567890'), false);

  // 3. Non-zero exit with empty stderr -> fallback exit code message
  const emptyStderrRes = await launchBrowserUrl(validUrl, {
    ...winOpts,
    spawnImpl: () => {
      const child = createMockChild();
      queueMicrotask(() => child.emit('close', 2, null));
      return child;
    },
  });
  assert.deepEqual(emptyStderrRes, {
    launched: false,
    error: 'Browser launch exited with code 2.',
  });

  // 4. Child 'error' event containing #auth= -> scrubbed cleanly
  const errEventRes = await launchBrowserUrl(validUrl, {
    ...winOpts,
    spawnImpl: () => {
      const child = createMockChild();
      queueMicrotask(() => {
        child.emit(
          'error',
          new Error('spawn EACCES http://127.0.0.1:47319/#auth=SECRET_TOKEN_1234567890'),
        );
      });
      return child;
    },
  });
  assert.equal(errEventRes.launched, false);
  assert.ok(errEventRes.error?.includes('#auth=<redacted>'));
  assert.equal(errEventRes.error?.includes('SECRET_TOKEN_1234567890'), false);

  // 5. Synchronous spawn throw containing #auth= -> scrubbed cleanly
  const syncThrowRes = await launchBrowserUrl(validUrl, {
    ...winOpts,
    spawnImpl: () => {
      throw new Error('sync failure for http://127.0.0.1:47319/#auth=SECRET_TOKEN_1234567890');
    },
  });
  assert.equal(syncThrowRes.launched, false);
  assert.ok(syncThrowRes.error?.includes('#auth=<redacted>'));
  assert.equal(syncThrowRes.error?.includes('SECRET_TOKEN_1234567890'), false);

  // 6. Timeout -> child.kill() called, stderr destroyed, timed out error
  let timedOutChild = null;
  const timeoutRes = await launchBrowserUrl(validUrl, {
    ...winOpts,
    timeoutMs: 60,
    spawnImpl: () => {
      timedOutChild = createMockChild();
      return timedOutChild;
    },
  });
  assert.equal(timeoutRes.launched, false);
  assert.match(timeoutRes.error ?? '', /timed out/i);
  assert.equal(timedOutChild?.killCalled, true);
  assert.equal(timedOutChild?.stderr.destroyed, true);

  // 7. Stderr cap at 16 KiB
  const cappedRes = await launchBrowserUrl(validUrl, {
    ...winOpts,
    spawnImpl: () => {
      const child = createMockChild();
      queueMicrotask(() => {
        child.stderr.write('x'.repeat(32 * 1024));
        child.stderr.end();
        child.emit('close', 1, null);
      });
      return child;
    },
  });
  assert.equal(cappedRes.launched, false);
  assert.ok(Buffer.byteLength(cappedRes.error ?? '', 'utf8') <= 16 * 1024);

  // 8. POSIX branch preserves detached: true, stdio: 'ignore', unref(), and scrubs errors
  let posixCall = null;
  let posixChild = null;
  const posixOk = await launchBrowserUrl(validUrl, {
    platform: 'linux',
    spawnImpl: (cmd, args, opts) => {
      posixCall = { cmd, args, opts };
      posixChild = createMockChild();
      queueMicrotask(() => posixChild.emit('spawn'));
      return posixChild;
    },
  });
  assert.deepEqual(posixOk, { launched: true });
  assert.equal(posixCall?.cmd, 'xdg-open');
  assert.equal(posixCall?.opts.detached, true);
  assert.equal(posixCall?.opts.stdio, 'ignore');
  assert.equal(posixCall?.opts.windowsHide, true);
  assert.equal(posixChild?.unrefCalled, true);

  const posixErr = await launchBrowserUrl(validUrl, {
    platform: 'darwin',
    spawnImpl: () => {
      const child = createMockChild();
      queueMicrotask(() => {
        child.emit(
          'error',
          new Error('open failed for http://127.0.0.1:47319/#auth=SECRET_TOKEN_1234567890'),
        );
      });
      return child;
    },
  });
  assert.equal(posixErr.launched, false);
  assert.ok(posixErr.error?.includes('#auth=<redacted>'));
  assert.equal(posixErr.error?.includes('SECRET_TOKEN_1234567890'), false);
});

// ---------------------------------------------------------------------------
// Group 2 (E2E CLI --daemon --no-open): isolated runtime cold-start & warm-attach contract
// ---------------------------------------------------------------------------

test('CLI hub --daemon --no-open emits exact stderr auth URL contract on cold-start and warm-attach', async t => {
  const runDir = mkdtempSync(join(tmpdir(), 'nv-win-launch-run-'));
  const stateDir = mkdtempSync(join(tmpdir(), 'nv-win-launch-state-'));
  const isolatedEnv = {
    ...process.env,
    NEWVIEW_HUB_RUNTIME_DIR: runDir,
    NEWVIEW_HUB_STATE_DIR: stateDir,
  };
  delete isolatedEnv.NEWVIEW_HUB_DAEMON_CHILD;
  delete isolatedEnv.NEWVIEW_HUB_WAIT_FOR_PID;
  delete isolatedEnv.NEWVIEW_HUB_WAIT_FOR_INSTANCE_ID;
  delete isolatedEnv.NEWVIEW_HUB_INSTALLED_CLI_ENTRY;
  delete isolatedEnv.NEWVIEW_HUB_RUNTIME_MODE;

  let daemonPid = null;
  t.after(async () => {
    try {
      await runProcess(process.execPath, [CLI_BIN, 'hub', '--stop', '--json'], {
        env: isolatedEnv,
        timeoutMs: 15_000,
      });
    } catch {
      // Fallback below if graceful stop fails
    }
    if (daemonPid) {
      try {
        process.kill(daemonPid);
      } catch {
        // Already exited
      }
    }
    safeRm(runDir);
    safeRm(stateDir);
  });

  // 1. Cold-start daemon with --no-open --port 0
  const cold = await runProcess(
    process.execPath,
    [CLI_BIN, 'hub', '--daemon', '--no-open', '--port', '0'],
    { env: isolatedEnv },
  );
  assert.equal(cold.exitCode, 0, `cold start failed:\nstdout=${cold.stdout}\nstderr=${cold.stderr}`);
  assert.equal(cold.stdout.includes('#auth='), false, 'human stdout must not leak #auth=');

  const coldAuthLines = cold.stderr
    .split(/\r?\n/)
    .filter(line => AUTH_URL_LINE_RE.test(line));
  assert.equal(
    coldAuthLines.length,
    1,
    `expected exactly 1 exact auth URL line on stderr during cold-start, got:\n${cold.stderr}`,
  );
  const coldPort = Number(AUTH_URL_LINE_RE.exec(coldAuthLines[0])[1]);
  assert.ok(Number.isInteger(coldPort) && coldPort >= 1 && coldPort <= 65535);

  const statusAfterCold = await runProcess(
    process.execPath,
    [CLI_BIN, 'hub', '--status', '--json'],
    { env: isolatedEnv },
  );
  assert.equal(statusAfterCold.exitCode, 0, statusAfterCold.stderr);
  assert.equal(statusAfterCold.stdout.includes('#auth='), false);
  const coldStatusJson = JSON.parse(statusAfterCold.stdout);
  assert.equal(coldStatusJson.data?.running, true);
  assert.equal(coldStatusJson.data?.port, coldPort);
  assert.ok(typeof coldStatusJson.data?.pid === 'number' && coldStatusJson.data.pid > 0);
  daemonPid = coldStatusJson.data.pid;

  // 2. Warm-attach to the already running daemon (no --port override)
  const warm = await runProcess(
    process.execPath,
    [CLI_BIN, 'hub', '--daemon', '--no-open'],
    { env: isolatedEnv },
  );
  assert.equal(warm.exitCode, 0, `warm attach failed:\nstdout=${warm.stdout}\nstderr=${warm.stderr}`);
  assert.equal(warm.stdout.includes('#auth='), false, 'human stdout must not leak #auth=');

  const warmAuthLines = warm.stderr
    .split(/\r?\n/)
    .filter(line => AUTH_URL_LINE_RE.test(line));
  assert.equal(
    warmAuthLines.length,
    1,
    `expected exactly 1 exact auth URL line on stderr during warm-attach, got:\n${warm.stderr}`,
  );
  const warmPort = Number(AUTH_URL_LINE_RE.exec(warmAuthLines[0])[1]);
  assert.equal(warmPort, coldPort, 'warm-attach must target the same running Hub port');
  assert.notEqual(
    warmAuthLines[0],
    coldAuthLines[0],
    'warm-attach must issue a fresh single-use #auth= token',
  );

  // 3. --json warm-attach must keep same PID/port and NEVER leak #auth= on stdout or stderr
  const warmJson = await runProcess(
    process.execPath,
    [CLI_BIN, 'hub', '--daemon', '--no-open', '--json'],
    { env: isolatedEnv },
  );
  assert.equal(warmJson.exitCode, 0, warmJson.stderr);
  assert.equal(warmJson.stdout.includes('#auth='), false, '--json stdout must not leak #auth=');
  assert.equal(warmJson.stderr.includes('#auth='), false, '--json stderr must not leak #auth=');
  const warmParsed = JSON.parse(warmJson.stdout);
  assert.equal(warmParsed.status, 'ok');
  assert.equal(warmParsed.data?.pid, daemonPid);
  assert.equal(warmParsed.data?.port, coldPort);

  // 4. hub-daemon.log must never contain #auth=
  const logPath = join(runDir, 'hub-daemon.log');
  if (existsSync(logPath)) {
    const logContent = readFileSync(logPath, 'utf8');
    assert.equal(logContent.includes('#auth='), false, 'hub-daemon.log must not leak #auth=');
  }
});
