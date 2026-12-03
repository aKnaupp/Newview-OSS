import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { isAbsolute, normalize, win32 as win32Path } from 'node:path';

export const ALLOWED_EDITOR_SCHEMES = new Set([
  'vscode',
  'vscode-insiders',
  'cursor',
  'antigravity',
  'windsurf',
  'zed',
  'idea',
  'copy-only',
]);

const SAFE_HUB_URL_RE = /^http:\/\/127\.0\.0\.1:(\d{1,5})\/(?:#auth=[A-Za-z0-9_-]{16,128})?$/;
const AUTH_TOKEN_FRAGMENT_RE = /#auth=[^\s'"<>)]*/gi;
const MAX_BROWSER_STDERR_BYTES = 16 * 1024;
const DEFAULT_WIN32_BROWSER_LAUNCH_TIMEOUT_MS = 10_000;

export interface BrowserLaunchSpecOptions {
  platform?: NodeJS.Platform;
  systemRoot?: string;
  existsSyncImpl?: (p: string) => boolean;
}

export type BrowserLaunchSpecResult =
  | { ok: true; cmd: string; args: string[]; isWin32: boolean }
  | { ok: false; error: string };

export interface LaunchBrowserOptions extends BrowserLaunchSpecOptions {
  spawnImpl?: typeof spawn;
  timeoutMs?: number;
}

export function isAllowedEditorScheme(scheme: string | undefined): scheme is string {
  return typeof scheme === 'string' && ALLOWED_EDITOR_SCHEMES.has(scheme);
}

export function normalizeEditorScheme(scheme: string | undefined): string {
  if (scheme && ALLOWED_EDITOR_SCHEMES.has(scheme)) {
    return scheme;
  }
  return 'vscode';
}

export function scrubAuthTokens(text: string): string {
  return text.replace(AUTH_TOKEN_FRAGMENT_RE, '#auth=<redacted>');
}

export function isValidHubLaunchUrl(url: string): boolean {
  if (typeof url !== 'string') return false;
  const match = SAFE_HUB_URL_RE.exec(url);
  if (!match) return false;
  const port = Number(match[1]);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

export function buildBrowserLaunchSpec(
  url: string,
  opts?: BrowserLaunchSpecOptions,
): BrowserLaunchSpecResult {
  if (!isValidHubLaunchUrl(url)) {
    return {
      ok: false,
      error: 'Refusing to launch non-loopback or malformed Hub URL.',
    };
  }

  const platform = opts?.platform ?? process.platform;
  if (platform === 'win32') {
    const rawSysRoot =
      opts?.systemRoot !== undefined
        ? opts.systemRoot
        : (process.env.SystemRoot || process.env.windir || '');
    const sysRoot = rawSysRoot.trim();
    if (!sysRoot || !win32Path.isAbsolute(sysRoot)) {
      return {
        ok: false,
        error: 'SystemRoot is unavailable or non-absolute; refusing to resolve PowerShell via PATH.',
      };
    }
    const cmd = win32Path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const checkExists = opts?.existsSyncImpl ?? existsSync;
    if (!checkExists(cmd)) {
      return {
        ok: false,
        error: `Windows PowerShell executable not found at ${cmd}.`,
      };
    }
    return {
      ok: true,
      cmd,
      args: [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Start-Process -FilePath '${url}' -WindowStyle Normal -ErrorAction Stop`,
      ],
      isWin32: true,
    };
  }

  if (platform === 'darwin') {
    return {
      ok: true,
      cmd: '/usr/bin/open',
      args: [url],
      isWin32: false,
    };
  }

  return {
    ok: true,
    cmd: 'xdg-open',
    args: [url],
    isWin32: false,
  };
}

/**
 * Launches a verified `http://127.0.0.1:<port>/` Hub URL in the OS default browser.
 * On Windows, resolves the absolute SystemRoot PowerShell path (never bare `powershell.exe` — R168)
 * and spawns with `detached: false` + `windowsHide: true` (`CREATE_NO_WINDOW`), waiting for `'close'`
 * because Windows PowerShell 5.1 `ConsoleHost` aborts silently under `DETACHED_PROCESS`.
 * On macOS/Linux, spawns `open` / `xdg-open` detached (`detached: true, stdio: 'ignore'`).
 * `url` is strictly allowlisted by `isValidHubLaunchUrl` (zero quotes or shell metacharacters),
 * and every error path scrubs `#auth=` tokens via `scrubAuthTokens`.
 */
export function launchBrowserUrl(
  url: string,
  _options?: LaunchBrowserOptions,
): Promise<{ launched: boolean; error?: string }> {
  if (!isValidHubLaunchUrl(url)) {
    return Promise.resolve({
      launched: false,
      error: 'Refusing to launch non-loopback or malformed Hub URL.',
    });
  }

  const spec = buildBrowserLaunchSpec(url, _options);
  if (!spec.ok) {
    return Promise.resolve({
      launched: false,
      error: scrubAuthTokens(spec.error),
    });
  }

  const spawnFn = _options?.spawnImpl ?? spawn;

  if (spec.isWin32) {
    const timeoutMs =
      typeof _options?.timeoutMs === 'number' &&
      Number.isFinite(_options.timeoutMs) &&
      _options.timeoutMs > 0
        ? _options.timeoutMs
        : DEFAULT_WIN32_BROWSER_LAUNCH_TIMEOUT_MS;

    return new Promise(resolvePromise => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let child: ReturnType<typeof spawn> | undefined;
      const stderrChunks: Buffer[] = [];
      let stderrBytes = 0;

      const settle = (result: { launched: boolean; error?: string }) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        try {
          child?.stderr?.destroy?.();
        } catch {
          // ignore
        }
        resolvePromise(result);
      };

      try {
        child = spawnFn(spec.cmd, spec.args, {
          shell: false,
          detached: false,
          stdio: ['ignore', 'ignore', 'pipe'],
          windowsHide: true,
        });

        if (child.stderr) {
          child.stderr.on('error', () => {
            // ignore stderr stream errors on teardown
          });
          child.stderr.on('data', (chunk: Buffer | string) => {
            if (stderrBytes >= MAX_BROWSER_STDERR_BYTES) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
            const remaining = MAX_BROWSER_STDERR_BYTES - stderrBytes;
            const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
            stderrChunks.push(slice);
            stderrBytes += slice.length;
          });
        }

        timer = setTimeout(() => {
          if (settled) return;
          try {
            child?.kill();
          } catch {
            // ignore
          }
          settle({
            launched: false,
            error: 'Timed out launching browser.',
          });
        }, timeoutMs);
        timer.unref?.();

        child.once('error', err => {
          const raw = err instanceof Error ? err.message || String(err) : String(err);
          settle({
            launched: false,
            error: scrubAuthTokens(raw),
          });
        });

        child.once('close', code => {
          if (code === 0) {
            settle({ launched: true });
            return;
          }
          const stderrTrimmed = Buffer.concat(stderrChunks).toString('utf8').trim();
          const scrubbed = stderrTrimmed ? scrubAuthTokens(stderrTrimmed) : '';
          settle({
            launched: false,
            error: scrubbed || `Browser launch exited with code ${code ?? 'unknown'}.`,
          });
        });
      } catch (err) {
        const raw = err instanceof Error ? err.message || String(err) : String(err);
        settle({
          launched: false,
          error: scrubAuthTokens(raw),
        });
      }
    });
  }

  return new Promise(resolvePromise => {
    let settled = false;
    try {
      const child = spawnFn(spec.cmd, spec.args, {
        shell: false,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.once('error', err => {
        if (settled) return;
        settled = true;
        const raw = err instanceof Error ? err.message || String(err) : String(err);
        resolvePromise({
          launched: false,
          error: scrubAuthTokens(raw),
        });
      });
      child.once('spawn', () => {
        if (settled) return;
        settled = true;
        try {
          child.unref();
        } catch {
          // ignore
        }
        resolvePromise({ launched: true });
      });
    } catch (err) {
      if (!settled) {
        settled = true;
        const raw = err instanceof Error ? err.message || String(err) : String(err);
        resolvePromise({
          launched: false,
          error: scrubAuthTokens(raw),
        });
      }
    }
  });
}

function encodeAbsolutePathForIdeUri(absPath: string): string {
  const normalized = (
    win32Path.isAbsolute(absPath) ? win32Path.normalize(absPath) : normalize(absPath)
  ).replace(/\\/g, '/');
  // Preserve Windows drive letter (`C:/...`) as `/C:/...` while percent-encoding every path segment (NV3-26)
  const driveMatch = /^([A-Za-z]:)(\/.*)?$/.exec(normalized);
  if (driveMatch) {
    const drive = driveMatch[1];
    const rest = (driveMatch[2] ?? '/')
      .split('/')
      .filter((seg, idx) => idx > 0 || seg.length > 0)
      .map(seg => encodeURIComponent(seg))
      .join('/');
    return `/${drive}/${rest}`;
  }
  const trimmed = normalized.startsWith('/') ? normalized.slice(1) : normalized;
  const encoded = trimmed
    .split('/')
    .map(seg => encodeURIComponent(seg))
    .join('/');
  return `/${encoded}`;
}

/**
 * Builds an allowlisted IDE deep-link URI plus a plain-text copy fallback (`path:line`).
 * Only emits URIs for explicitly allowlisted IDE schemes and absolute local paths.
 */
export function buildIdeDeepLink(
  scheme: string | undefined,
  absPath: string,
  line?: number,
): { uri?: string; copyText: string } {
  const safeLine = typeof line === 'number' && Number.isInteger(line) && line > 0 ? line : undefined;
  const copyText = safeLine ? `${absPath}:${safeLine}` : absPath;
  const normalizedScheme = normalizeEditorScheme(scheme);
  const isAbs = Boolean(absPath) && (isAbsolute(absPath) || win32Path.isAbsolute(absPath));
  if (normalizedScheme === 'copy-only' || !isAbs) {
    return { copyText };
  }
  if (/[\u0000-\u001f\u007f]/.test(absPath)) {
    return { copyText };
  }

  if (normalizedScheme === 'idea') {
    const norm = (
      win32Path.isAbsolute(absPath) ? win32Path.normalize(absPath) : normalize(absPath)
    ).replace(/\\/g, '/');
    const linePart = safeLine ? `&line=${safeLine}` : '';
    return {
      uri: `idea://open?file=${encodeURIComponent(norm)}${linePart}`,
      copyText,
    };
  }

  const encodedPath = encodeAbsolutePathForIdeUri(absPath);
  if (normalizedScheme === 'zed') {
    return {
      uri: `zed://file${encodedPath}${safeLine ? `:${safeLine}` : ''}`,
      copyText,
    };
  }

  // VS Code-compatible URI scheme: vscode / vscode-insiders / cursor / antigravity / windsurf
  return {
    uri: `${normalizedScheme}://file${encodedPath}${safeLine ? `:${safeLine}:1` : ''}`,
    copyText,
  };
}
