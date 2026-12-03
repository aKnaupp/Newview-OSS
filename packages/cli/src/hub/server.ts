import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, existsSync, lstatSync, openSync, readFileSync, realpathSync, statSync } from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { dirname, extname, join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { HostToWebviewMessage, WebviewSurface } from '@newview/engine';
import { canonicalizeFsPath } from '@newview/git';
import { HubController, type HubControllerOptions } from './controller.js';
import { listLocalDirectoriesAsync } from './fsBrowse.js';
import {
  acquireHubLockWithStaleRecoveryAsync,
  computeHealthHmac,
  consumeHubRestartHandoffAtomically,
  ensureHubRuntimeDir,
  removeHubRuntimeFilesIfOwned,
  resolveHubRuntimeDir,
  safeEqualStrings,
  unlinkHubRestartHandoff,
  writeHubRestartHandoffAtomically,
  writeHubStateAtomically,
  type HubRuntimeRecord,
} from './runtime.js';
import { computeCliBundleDigest } from './workbenchConfig.js';

export interface StartHubServerOptions {
  port?: number;
  allowEphemeralFallback?: boolean;
  runtimeDir?: string;
  workspaceStateDir?: string;
  writeRuntimeState?: boolean;
  workerScriptPath: string;
  webAssetsDir: string;
  cliVersion: string;
  cliEntryPath?: string;
  installedCliEntryPath?: string;
  runtimeMode?: 'global-cli' | 'local-build';
  restartWaitForPid?: number;
  restartWaitForInstanceId?: string;
  initialRepos?: Array<{ path: string; trusted?: boolean }>;
  fallbackRepoIfEmpty?: string;
  initialGuidePath?: string;
  editorScheme?: string;
  clonesPath?: string;
  baseBranch?: string;
  recoveryJournalPath?: string;
  walkthroughCacheRoot?: string;
  cacheRoot?: string;
  onShutdownRequested?: () => void;
}

export interface RunningHubServer {
  host: '127.0.0.1';
  port: number;
  baseUrl: string;
  launchUrl: string;
  initialAuthCode: string;
  instanceId: string;
  instanceToken: string;
  bootId: string;
  runtimeDir: string;
  controller: HubController;
  issueAuthCode(): string;
  close(): Promise<void>;
}

const DEFAULT_HUB_PORT = 47319;
const AUTH_CODE_TTL_MS = 60_000;
const MAX_PENDING_AUTH_CODES = 16;
const MAX_ACTIVE_BEARER_TOKENS = 32;
const MAX_SSE_CLIENTS = 16;
const MAX_SSE_BACKPRESSURE_BYTES = 4 * 1024 * 1024;
const SSE_HEARTBEAT_MS = 25_000;
const HEALTH_NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/;
const VALID_SURFACES = new Set<WebviewSurface>(['walkthrough', 'sidebar', 'map', 'hub']);

const CSP_HEADER =
  "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

const ASSET_CONTENT_TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.wasm': 'application/wasm',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
};

const COMPRESSIBLE_ASSET_EXTS = new Set(['.js', '.mjs', '.css', '.svg', '.webmanifest', '.html']);

interface CachedStaticAsset {
  raw: Buffer;
  gzip?: Buffer;
  mime: string;
  compressible: boolean;
}

class BodyTooLargeError extends Error {
  constructor(limit: number) {
    super(`Request body exceeded ${limit} bytes.`);
    this.name = 'BodyTooLargeError';
  }
}

function applyBaseSecurityHeaders(res: ServerResponse, cacheControl = 'no-store'): void {
  res.setHeader('Content-Security-Policy', CSP_HEADER);
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', cacheControl);
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  applyBaseSecurityHeaders(res);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', String(Buffer.byteLength(body, 'utf8')));
  res.end(body);
}

function sendTextError(res: ServerResponse, statusCode: number, error: string): void {
  sendJson(res, statusCode, { ok: false, error });
}

function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  return new Promise((resolvePromise, rejectPromise) => {
    const contentLengthHeader = req.headers['content-length'];
    if (contentLengthHeader !== undefined) {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > maxBytes) {
        req.resume();
        rejectPromise(new BodyTooLargeError(maxBytes));
        return;
      }
    }

    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        req.pause();
        rejectPromise(new BodyTooLargeError(maxBytes));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolvePromise({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          rejectPromise(new Error('JSON request body must be an object.'));
          return;
        }
        resolvePromise(parsed as Record<string, unknown>);
      } catch {
        rejectPromise(new Error('Invalid JSON request body.'));
      }
    });
    req.on('error', err => {
      if (settled) return;
      settled = true;
      rejectPromise(err);
    });
  });
}

function extractBearerToken(req: IncomingMessage): string | null {
  const auth = req.headers.authorization;
  if (typeof auth !== 'string') return null;
  const match = /^Bearer\s+(\S+)$/i.exec(auth.trim());
  return match ? match[1] : null;
}

function checkBrowserOriginHeaders(req: IncomingMessage, expectedOrigin: string, method: string): string | null {
  const origin = req.headers.origin;
  if (method === 'POST') {
    if (origin !== expectedOrigin) {
      return 'Rejected missing or foreign Origin header.';
    }
  } else if (origin !== undefined && origin !== expectedOrigin) {
    return 'Rejected foreign Origin header.';
  }
  const secFetchSite = req.headers['sec-fetch-site'];
  if (typeof secFetchSite === 'string' && secFetchSite !== 'same-origin') {
    return 'Rejected cross-site Sec-Fetch-Site header.';
  }
  const secFetchMode = req.headers['sec-fetch-mode'];
  if (secFetchMode === 'navigate' || secFetchMode === 'no-cors') {
    return 'Rejected disallowed Sec-Fetch-Mode header.';
  }
  return null;
}

function resolveStaticAssetPath(webAssetsDir: string, assetRel: string): string | null {
  if (!assetRel || assetRel.includes('..') || assetRel.includes('\\') || assetRel.includes('\0')) {
    return null;
  }
  if (assetRel.endsWith('.map')) return null;
  const baseReal = realpathSync(webAssetsDir);
  const candidate = resolve(baseReal, assetRel);
  if (!existsSync(candidate)) return null;
  const candReal = realpathSync(candidate);
  const baseCanon = canonicalizeFsPath(baseReal);
  const candCanon = canonicalizeFsPath(candReal);
  const prefix = baseCanon.endsWith('\\') || baseCanon.endsWith('/') ? baseCanon : `${baseCanon}${process.platform === 'win32' ? '\\' : '/'}`;
  if (candCanon !== baseCanon && !candCanon.startsWith(prefix)) {
    return null;
  }
  if (!statSync(candReal).isFile()) return null;
  return candReal;
}

function sha256Bearer(token: string): string {
  return `sha256:${createHash('sha256').update(token, 'utf8').digest('hex')}`;
}

export async function startHubServer(options: StartHubServerOptions): Promise<RunningHubServer> {
  const runtimeDir = options.runtimeDir ?? resolveHubRuntimeDir();
  const writeRuntimeState = options.writeRuntimeState !== false;
  const instanceId = randomBytes(16).toString('hex');
  const instanceToken = randomBytes(32).toString('base64url');
  const bootId = randomBytes(12).toString('hex');

  const runningCliEntryPath =
    options.cliEntryPath ?? (options.workerScriptPath ? join(dirname(options.workerScriptPath), 'cli.js') : '');
  const runningBundleInfo = computeCliBundleDigest(runningCliEntryPath);
  const bootBundleDigest = runningBundleInfo.ok ? runningBundleInfo.bundleDigest : `boot:${bootId}`;

  // Validate propagated global CLI entry path so Action A always returns to a genuine @newview/cli install
  let installedCliEntryPath = runningBundleInfo.ok ? runningBundleInfo.cliEntryRealPath : runningCliEntryPath;
  const candidateInstalled = options.installedCliEntryPath?.trim();
  if (candidateInstalled) {
    const validatedInstalled = computeCliBundleDigest(candidateInstalled);
    if (validatedInstalled.ok) {
      installedCliEntryPath = validatedInstalled.cliEntryRealPath;
    }
  }
  const initialInstalledInfo = computeCliBundleDigest(installedCliEntryPath);
  const bootInstalledBundleDigest = initialInstalledInfo.ok
    ? initialInstalledInfo.bundleDigest
    : bootBundleDigest;
  const runtimeMode: 'global-cli' | 'local-build' = options.runtimeMode ?? 'global-cli';
  let installedUpdateAvailable = false;
  let installedUpdateReason: string | undefined;

  const checkInstalledBundleChanged = (): { changed: boolean; reason?: string } => {
    const fresh = computeCliBundleDigest(installedCliEntryPath);
    if (!fresh.ok) {
      return { changed: installedUpdateAvailable, reason: installedUpdateReason };
    }
    if (fresh.bundleDigest !== bootInstalledBundleDigest) {
      installedUpdateAvailable = true;
      installedUpdateReason = 'Installed @newview/cli bundle on disk differs from running Hub version.';
      return { changed: true, reason: installedUpdateReason };
    }
    return { changed: installedUpdateAvailable, reason: installedUpdateReason };
  };

  if (writeRuntimeState) {
    const lock = await acquireHubLockWithStaleRecoveryAsync(runtimeDir, instanceId);
    if (!lock.acquired) {
      throw new Error(
        `Another Newview Hub instance is already starting or running (PID ${lock.existingPid ?? 'unknown'}).`,
      );
    }
  }

  const pendingAuthCodes = new Map<string, number>(); // code -> expiresAt
  const activeBearerTokens = new Set<string>();
  const resumeTokens = new Map<string, { rotatedToken: string | null; expiresAt: number }>(); // priorBearerHash -> rotatedToken
  const sseClients = new Map<ServerResponse, string>(); // res -> authenticated bearerToken
  const assetCache = new Map<string, CachedStaticAsset>();
  let actualPort = 0;
  let serverReady = false;
  let closing = false;
  let closed = false;
  let restartInProgress = false;

  const issueAuthCode = (): string => {
    const now = Date.now();
    for (const [k, exp] of [...pendingAuthCodes.entries()]) {
      if (exp <= now) pendingAuthCodes.delete(k);
    }
    while (pendingAuthCodes.size >= MAX_PENDING_AUTH_CODES) {
      const oldest = pendingAuthCodes.keys().next().value;
      if (!oldest) break;
      pendingAuthCodes.delete(oldest);
    }
    const code = randomBytes(32).toString('base64url');
    pendingAuthCodes.set(code, now + AUTH_CODE_TTL_MS);
    return code;
  };

  const consumeAuthCode = (candidate: string): boolean => {
    const now = Date.now();
    let matchedKey: string | null = null;
    for (const [k, exp] of [...pendingAuthCodes.entries()]) {
      if (exp <= now) {
        pendingAuthCodes.delete(k);
        continue;
      }
      if (safeEqualStrings(k, candidate)) {
        matchedKey = k;
      }
    }
    if (!matchedKey) return false;
    pendingAuthCodes.delete(matchedKey);
    return true;
  };

  const matchAndTouchBearerToken = (candidate: string | null): string | null => {
    if (!candidate) return null;
    let matched: string | null = null;
    for (const token of activeBearerTokens) {
      if (safeEqualStrings(token, candidate)) {
        matched = token;
      }
    }
    if (matched) {
      // Touch LRU recency so active long-lived browser tabs are never evicted
      activeBearerTokens.delete(matched);
      activeBearerTokens.add(matched);
    }
    return matched;
  };

  const revokeBearerToken = (tokenToRevoke: string): void => {
    activeBearerTokens.delete(tokenToRevoke);
    // Purge matching restart-resume entries so a logged-out session cannot re-mint during the 30s handoff window
    const revokedHash = sha256Bearer(tokenToRevoke);
    for (const [priorHash, entry] of [...resumeTokens.entries()]) {
      if (
        safeEqualStrings(priorHash, revokedHash) ||
        (entry.rotatedToken && safeEqualStrings(entry.rotatedToken, tokenToRevoke))
      ) {
        resumeTokens.delete(priorHash);
      }
    }
    for (const [client, boundToken] of [...sseClients.entries()]) {
      if (safeEqualStrings(boundToken, tokenToRevoke)) {
        sseClients.delete(client);
        try {
          client.end();
        } catch {
          // ignore
        }
      }
    }
  };

  const issueBearerToken = (): string => {
    while (activeBearerTokens.size >= MAX_ACTIVE_BEARER_TOKENS) {
      const oldest = activeBearerTokens.values().next().value;
      if (!oldest) break;
      revokeBearerToken(oldest);
    }
    const token = randomBytes(32).toString('base64url');
    activeBearerTokens.add(token);
    return token;
  };

  const broadcastSse = (msg: HostToWebviewMessage): void => {
    if (sseClients.size === 0) return;
    const frame = `data: ${JSON.stringify(msg)}\n\n`;
    for (const client of [...sseClients.keys()]) {
      if (client.destroyed || client.writableEnded) {
        sseClients.delete(client);
        continue;
      }
      if (client.writableLength > MAX_SSE_BACKPRESSURE_BYTES) {
        sseClients.delete(client);
        try {
          client.end();
        } catch {
          // ignore
        }
        continue;
      }
      try {
        client.write(frame);
      } catch {
        sseClients.delete(client);
      }
    }
  };

  const requestControlledRestart = async (params: {
    target: 'installed' | 'local-build';
    localCliEntryPath?: string;
    expectedBundleDigest?: string;
  }): Promise<{ ok: true; restarting: true } | { ok: false; error: string; statusCode?: number }> => {
    if (!writeRuntimeState) {
      return { ok: false, error: 'Self-restart is disabled in in-memory Hub mode.' };
    }
    if (restartInProgress || closing) {
      return { ok: false, statusCode: 409, error: 'A Hub restart is already in progress.' };
    }

    const rawTargetEntry =
      params.target === 'local-build' ? params.localCliEntryPath : installedCliEntryPath;
    if (!rawTargetEntry) {
      return { ok: false, error: 'Restart target CLI entry path is unavailable.' };
    }
    const verifiedTarget = computeCliBundleDigest(rawTargetEntry);
    if (!verifiedTarget.ok) {
      return { ok: false, error: `Refusing to restart Hub: ${verifiedTarget.reason}` };
    }
    if (
      params.expectedBundleDigest &&
      !safeEqualStrings(verifiedTarget.bundleDigest, params.expectedBundleDigest)
    ) {
      return {
        ok: false,
        error: 'Target CLI bundle changed after confirmation (SHA-256 mismatch); please retry.',
      };
    }

    restartInProgress = true;
    try {
      controller.flushWorkspaceStateSync();
      const allowedBearerHashes = [...activeBearerTokens].map(t => sha256Bearer(t));
      writeHubRestartHandoffAtomically(runtimeDir, {
        version: 1,
        expectedPrevPid: process.pid,
        expectedPrevInstanceId: instanceId,
        port: actualPort,
        previousBootId: bootId,
        expiresAt: Date.now() + 30_000,
        allowedBearerHashes,
      });
    } catch (err) {
      restartInProgress = false;
      return {
        ok: false,
        error: `Failed to prepare restart handoff: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    broadcastSse({
      type: 'hubRestarting',
      previousBootId: bootId,
      target: params.target,
      message:
        params.target === 'local-build'
          ? 'Restarting Newview Hub from local repository build…'
          : 'Restarting Newview Hub with updated CLI…',
    });

    const childArgs: string[] = [
      verifiedTarget.cliEntryRealPath,
      'hub',
      '--no-open',
      '--port',
      String(actualPort),
    ];
    if (options.editorScheme) childArgs.push('--editor', options.editorScheme);
    if (options.clonesPath) childArgs.push('--clones', options.clonesPath);
    if (options.baseBranch) childArgs.push('--base', options.baseBranch);
    if (options.cacheRoot) childArgs.push('--cache-root', options.cacheRoot);

    // Close old Hub FIRST (releasing port + hub.lock so even a pre-4A-2 rollback binary binds cleanly!),
    // then spawn detached replacement from `cwd: runtimeDir` with internal handoff env vars.
    const restartTimer = setTimeout(() => {
      void (async () => {
        try {
          await close();
        } catch {
          // continue attempting replacement spawn
        }
        try {
          ensureHubRuntimeDir(runtimeDir);
          const logPath = join(runtimeDir, 'hub-daemon.log');
          let errFd: number | null = null;
          try {
            if (!existsSync(logPath) || !lstatSync(logPath).isSymbolicLink()) {
              errFd = openSync(logPath, 'w', 0o600);
            }
          } catch {
            errFd = null;
          }

          const childEnv: NodeJS.ProcessEnv = { ...process.env };
          childEnv.NEWVIEW_HUB_DAEMON_CHILD = '1';
          childEnv.NEWVIEW_HUB_WAIT_FOR_PID = String(process.pid);
          childEnv.NEWVIEW_HUB_WAIT_FOR_INSTANCE_ID = instanceId;
          childEnv.NEWVIEW_HUB_INSTALLED_CLI_ENTRY = installedCliEntryPath;
          childEnv.NEWVIEW_HUB_RUNTIME_MODE = params.target === 'local-build' ? 'local-build' : 'global-cli';
          // Preserve explicit isolation overrides ONLY when explicitly set (never clobbering OS default workspace path!)
          if (options.runtimeDir) {
            childEnv.NEWVIEW_HUB_RUNTIME_DIR = options.runtimeDir;
          }
          if (options.workspaceStateDir) {
            childEnv.NEWVIEW_HUB_STATE_DIR = options.workspaceStateDir;
          }

          try {
            const child = spawn(process.execPath, childArgs, {
              detached: true,
              cwd: runtimeDir,
              stdio: ['ignore', 'ignore', errFd !== null ? errFd : 'ignore'],
              windowsHide: true,
              env: childEnv,
            });
            child.unref();
          } finally {
            if (errFd !== null) {
              try {
                closeSync(errFd);
              } catch {
                // ignore
              }
            }
          }
        } catch {
          // ignore replacement spawn errors; process still exits cleanly
        } finally {
          options.onShutdownRequested?.();
        }
      })();
    }, 150);
    restartTimer.unref?.();

    return { ok: true, restarting: true };
  };

  const controllerOptions: HubControllerOptions = {
    workerScriptPath: options.workerScriptPath,
    cliVersion: options.cliVersion,
    initialRepos: options.initialRepos,
    fallbackRepoIfEmpty: options.fallbackRepoIfEmpty,
    initialGuidePath: options.initialGuidePath,
    editorScheme: options.editorScheme,
    clonesPath: options.clonesPath,
    baseBranch: options.baseBranch,
    recoveryJournalPath: options.recoveryJournalPath,
    walkthroughCacheRoot: options.walkthroughCacheRoot,
    cacheRoot: options.cacheRoot,
    workspaceStateDir: options.workspaceStateDir,
    explicitRuntimeDir: options.runtimeDir,
    writeRuntimeState: options.writeRuntimeState,
    runtimeMode,
    canSelfRestart: writeRuntimeState,
    checkInstalledBundleChanged,
    markInstalledUpdateAvailable: reason => {
      installedUpdateAvailable = true;
      installedUpdateReason = reason;
    },
    requestHubRestart: requestControlledRestart,
    onBroadcast: broadcastSse,
  };
  const controller = new HubController(controllerOptions);

  const heartbeatTimer = setInterval(() => {
    for (const client of [...sseClients.keys()]) {
      if (client.destroyed || client.writableEnded) {
        sseClients.delete(client);
        continue;
      }
      try {
        client.write(': keepalive\n\n');
      } catch {
        sseClients.delete(client);
      }
    }
  }, SSE_HEARTBEAT_MS);
  heartbeatTimer.unref?.();

  let server: http.Server;

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    closing = true;
    clearInterval(heartbeatTimer);

    for (const client of [...sseClients.keys()]) {
      sseClients.delete(client);
      try {
        client.end();
      } catch {
        // ignore
      }
    }

    await new Promise<void>(resolveClose => {
      try {
        server.close(() => resolveClose());
        server.closeAllConnections?.();
      } catch {
        resolveClose();
      }
    });

    await controller.dispose();
    if (writeRuntimeState) {
      removeHubRuntimeFilesIfOwned(runtimeDir, instanceId);
    }
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const expectedHost = `127.0.0.1:${actualPort}`;
    const expectedOrigin = `http://${expectedHost}`;

    // Global exact Host verification (eliminates DNS rebinding and localhost aliasing!)
    if (req.headers.host !== expectedHost) {
      sendTextError(res, 403, `Forbidden Host header; expected ${expectedHost}.`);
      return;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    let urlObj: URL;
    try {
      urlObj = new URL(req.url ?? '/', expectedOrigin);
    } catch {
      sendTextError(res, 400, 'Malformed request URL.');
      return;
    }
    const pathname = urlObj.pathname;

    // -------------------------------------------------------------------------
    // Class 1: Public Static Assets & HMAC Health Endpoint
    // -------------------------------------------------------------------------
    if (method === 'GET' && pathname === '/api/health') {
      if (!serverReady) {
        sendTextError(res, 503, 'Newview Hub is still initializing.');
        return;
      }
      const nonce = urlObj.searchParams.get('nonce') ?? '';
      if (!HEALTH_NONCE_RE.test(nonce)) {
        sendTextError(res, 400, 'Query parameter "nonce" must be 16–64 URL-safe characters.');
        return;
      }
      const hmac = computeHealthHmac(instanceToken, nonce, process.pid, actualPort);
      sendJson(res, 200, {
        ok: true,
        pid: process.pid,
        version: options.cliVersion,
        bootId,
        hmac,
      });
      return;
    }

    if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      const htmlPath = resolveStaticAssetPath(options.webAssetsDir, 'index.html');
      if (!htmlPath) {
        sendTextError(res, 500, 'Hub web assets are missing (index.html).');
        return;
      }
      const html = readFileSync(htmlPath);
      applyBaseSecurityHeaders(res, 'no-store');
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Content-Length', String(html.byteLength));
      res.end(html);
      return;
    }

    if (method === 'GET' && pathname === '/manifest.webmanifest') {
      const manifestPath = resolveStaticAssetPath(options.webAssetsDir, 'manifest.webmanifest');
      if (!manifestPath) {
        sendTextError(res, 404, 'Web manifest not found.');
        return;
      }
      const content = readFileSync(manifestPath);
      applyBaseSecurityHeaders(res, 'no-cache');
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
      res.setHeader('Content-Length', String(content.byteLength));
      res.end(content);
      return;
    }

    if (method === 'GET' && pathname.startsWith('/assets/')) {
      const rel = pathname.slice('/assets/'.length);
      const assetPath = resolveStaticAssetPath(options.webAssetsDir, rel);
      if (!assetPath) {
        sendTextError(res, 404, 'Asset not found.');
        return;
      }
      const ext = extname(assetPath).toLowerCase();
      const mime = ASSET_CONTENT_TYPES[ext];
      if (!mime) {
        sendTextError(res, 403, 'Disallowed asset extension.');
        return;
      }
      let cached = assetCache.get(assetPath);
      if (!cached) {
        const raw = readFileSync(assetPath);
        cached = {
          raw,
          mime,
          compressible: COMPRESSIBLE_ASSET_EXTS.has(ext) && raw.byteLength >= 1024,
        };
        assetCache.set(assetPath, cached);
      }
      const isImmutableChunk = rel.startsWith('chunks/');
      const cacheControl = isImmutableChunk
        ? 'public, max-age=31536000, immutable'
        : 'no-cache';
      applyBaseSecurityHeaders(res, cacheControl);
      if (!isImmutableChunk) {
        const etag = `"${bootBundleDigest}"`;
        res.setHeader('ETag', etag);
        const ifNoneMatch = typeof req.headers['if-none-match'] === 'string' ? req.headers['if-none-match'].trim() : '';
        if (ifNoneMatch === etag) {
          res.statusCode = 304;
          res.end();
          return;
        }
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', cached.mime);
      const acceptEncoding = typeof req.headers['accept-encoding'] === 'string' ? req.headers['accept-encoding'] : '';
      if (cached.compressible && /\bgzip\b/i.test(acceptEncoding)) {
        if (!cached.gzip) {
          cached.gzip = gzipSync(cached.raw, { level: 6 });
        }
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Vary', 'Accept-Encoding');
        res.setHeader('Content-Length', String(cached.gzip.byteLength));
        res.end(cached.gzip);
      } else {
        if (cached.compressible) {
          res.setHeader('Vary', 'Accept-Encoding');
        }
        res.setHeader('Content-Length', String(cached.raw.byteLength));
        res.end(cached.raw);
      }
      return;
    }

    // -------------------------------------------------------------------------
    // Class 3: CLI Control API (instanceToken only; rejects ANY browser headers!)
    // -------------------------------------------------------------------------
    if (pathname === '/api/open' || pathname === '/api/shutdown') {
      if (method !== 'POST') {
        sendTextError(res, 405, 'Method Not Allowed.');
        return;
      }
      if (req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined) {
        sendTextError(res, 403, 'CLI control endpoints reject browser Origin / Sec-Fetch-Site requests.');
        return;
      }
      const token = extractBearerToken(req);
      if (!token || !safeEqualStrings(token, instanceToken)) {
        sendTextError(res, 401, 'Invalid or missing Hub instance token.');
        return;
      }

      if (pathname === '/api/shutdown') {
        sendJson(res, 200, { ok: true });
        if (!closing) {
          setImmediate(() => {
            void close().finally(() => {
              options.onShutdownRequested?.();
            });
          });
        }
        return;
      }

      // POST /api/open
      try {
        const body = await readJsonBody(req, 16 * 1024);
        await controller.openFromCli({
          repoPath: typeof body.repoPath === 'string' ? body.repoPath : undefined,
          fallbackRepoIfEmpty: typeof body.fallbackRepoIfEmpty === 'string' ? body.fallbackRepoIfEmpty : undefined,
          guidePath: typeof body.guidePath === 'string' ? body.guidePath : undefined,
          trust: body.trust === true,
          editorScheme: typeof body.editorScheme === 'string' ? body.editorScheme : undefined,
        });
        const authCode = issueAuthCode();
        const altAuthCode = issueAuthCode();
        sendJson(res, 200, {
          ok: true,
          authCode,
          url: `${expectedOrigin}/#auth=${authCode}`,
          altUrl: `${expectedOrigin}/#auth=${altAuthCode}`,
        });
      } catch (err) {
        if (err instanceof BodyTooLargeError) {
          sendTextError(res, 413, err.message);
        } else {
          sendTextError(res, 400, err instanceof Error ? err.message : String(err));
        }
      }
      return;
    }

    // -------------------------------------------------------------------------
    // Class 2: Browser API (same-origin checks + Auth Exchange / Bearer Token)
    // -------------------------------------------------------------------------
    if (pathname === '/api/auth/exchange') {
      if (method !== 'POST') {
        sendTextError(res, 405, 'Method Not Allowed.');
        return;
      }
      const originErr = checkBrowserOriginHeaders(req, expectedOrigin, method);
      if (originErr) {
        sendTextError(res, 403, originErr);
        return;
      }
      try {
        const body = await readJsonBody(req, 16 * 1024);
        const code = typeof body.code === 'string' ? body.code.trim() : '';
        if (!code || !consumeAuthCode(code)) {
          sendTextError(res, 401, 'Invalid, expired, or already-used auth code.');
          return;
        }
        const bearerToken = issueBearerToken();
        sendJson(res, 200, {
          ok: true,
          bearerToken,
          bootId,
          sessionGeneration: controller.getSessionGeneration(),
        });
      } catch (err) {
        if (err instanceof BodyTooLargeError) {
          sendTextError(res, 413, err.message);
        } else {
          sendTextError(res, 400, err instanceof Error ? err.message : String(err));
        }
      }
      return;
    }

    if (pathname === '/api/auth/resume') {
      if (method !== 'POST') {
        sendTextError(res, 405, 'Method Not Allowed.');
        return;
      }
      // Strict mandatory same-origin Origin header (reject missing OR foreign Origin!)
      if (req.headers.origin !== expectedOrigin) {
        sendTextError(res, 403, 'Rejected missing or foreign Origin header on /api/auth/resume.');
        return;
      }
      const originErr = checkBrowserOriginHeaders(req, expectedOrigin, method);
      if (originErr) {
        sendTextError(res, 403, originErr);
        return;
      }
      try {
        await readJsonBody(req, 4 * 1024);
      } catch (err) {
        if (err instanceof BodyTooLargeError) {
          sendTextError(res, 413, err.message);
        } else {
          sendTextError(res, 400, err instanceof Error ? err.message : String(err));
        }
        return;
      }
      const priorBearer = extractBearerToken(req);
      if (!priorBearer) {
        sendTextError(res, 401, 'Missing prior session Bearer token.');
        return;
      }
      const now = Date.now();
      const candidateHash = sha256Bearer(priorBearer);
      let matchedHash: string | null = null;
      for (const [h, entry] of [...resumeTokens.entries()]) {
        if (entry.expiresAt <= now) {
          resumeTokens.delete(h);
          continue;
        }
        if (safeEqualStrings(h, candidateHash)) {
          matchedHash = h;
        }
      }
      if (!matchedHash) {
        sendTextError(res, 401, 'Restart handoff expired or invalid; re-authenticate from CLI.');
        return;
      }
      const entry = resumeTokens.get(matchedHash)!;
      // Idempotent across concurrent tabs: reuse the same rotated token during the 30s handoff window
      let rotated = entry.rotatedToken;
      if (!rotated || !activeBearerTokens.has(rotated)) {
        rotated = issueBearerToken();
        entry.rotatedToken = rotated;
      }
      sendJson(res, 200, {
        ok: true,
        bearerToken: rotated,
        bootId,
        sessionGeneration: controller.getSessionGeneration(),
      });
      return;
    }

    if (pathname.startsWith('/api/')) {
      const originErr = checkBrowserOriginHeaders(req, expectedOrigin, method);
      if (originErr) {
        sendTextError(res, 403, originErr);
        return;
      }
      const authenticatedToken = matchAndTouchBearerToken(extractBearerToken(req));
      if (!authenticatedToken) {
        sendTextError(res, 401, 'Unauthorized: missing or expired Hub session Bearer token.');
        return;
      }

      if (pathname === '/api/auth/logout') {
        if (method !== 'POST') {
          sendTextError(res, 405, 'Method Not Allowed.');
          return;
        }
        revokeBearerToken(authenticatedToken);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (pathname === '/api/events') {
        if (method !== 'GET') {
          sendTextError(res, 405, 'Method Not Allowed.');
          return;
        }
        if (sseClients.size >= MAX_SSE_CLIENTS) {
          sendTextError(res, 503, 'Too many concurrent Hub SSE connections.');
          return;
        }
        applyBaseSecurityHeaders(res, 'no-store');
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Connection', 'keep-alive');
        res.setTimeout(0);
        res.flushHeaders?.();

        sseClients.set(res, authenticatedToken);
        req.on('close', () => {
          sseClients.delete(res);
        });
        for (const initMsg of controller.getInitialMessagesForClient()) {
          res.write(`data: ${JSON.stringify(initMsg)}\n\n`);
        }
        return;
      }

      if (pathname === '/api/intent') {
        if (method !== 'POST') {
          sendTextError(res, 405, 'Method Not Allowed.');
          return;
        }
        try {
          const body = await readJsonBody(req, 64 * 1024);
          // Relax socket/response timeout ONLY after auth + full JSON body read (Slowloris-safe)
          res.setTimeout(0);
          req.socket?.setTimeout(0);
          const surface = body.surface;
          if (typeof surface !== 'string' || !VALID_SURFACES.has(surface as WebviewSurface)) {
            sendTextError(res, 400, 'Invalid intent surface.');
            return;
          }
          const editorScheme = typeof body.editorScheme === 'string' ? body.editorScheme : undefined;
          const result = await controller.handleIntent(surface as WebviewSurface, body.intent, { editorScheme });
          sendJson(res, result.ok ? 200 : 400, result);
        } catch (err) {
          if (err instanceof BodyTooLargeError) {
            sendTextError(res, 413, err.message);
          } else {
            sendTextError(res, 400, err instanceof Error ? err.message : String(err));
          }
        }
        return;
      }

      if (pathname === '/api/confirm') {
        if (method !== 'POST') {
          sendTextError(res, 405, 'Method Not Allowed.');
          return;
        }
        try {
          const body = await readJsonBody(req, 16 * 1024);
          // Relax socket/response timeout ONLY after auth + full JSON body read (Slowloris-safe)
          res.setTimeout(0);
          req.socket?.setTimeout(0);
          const confirmId = typeof body.confirmId === 'string' ? body.confirmId : '';
          const action = body.action;
          const input = typeof body.input === 'string' ? body.input : undefined;
          const checked = typeof body.checked === 'boolean' ? body.checked : undefined;
          if (!confirmId || (action !== 'confirm' && action !== 'cancel')) {
            sendTextError(res, 400, 'Invalid confirmation payload.');
            return;
          }
          const result = await controller.resolveConfirmation(confirmId, action, input, checked);
          sendJson(res, result.ok ? 200 : 409, result);
        } catch (err) {
          if (err instanceof BodyTooLargeError) {
            sendTextError(res, 413, err.message);
          } else {
            sendTextError(res, 400, err instanceof Error ? err.message : String(err));
          }
        }
        return;
      }

      if (pathname === '/api/snapshot-diff') {
        if (method !== 'GET') {
          sendTextError(res, 405, 'Method Not Allowed.');
          return;
        }
        const key = urlObj.searchParams.get('key') ?? '';
        const diff = controller.getSnapshotDiffByKey(key);
        if (!diff) {
          sendTextError(res, 404, 'Snapshot diff not found or expired.');
          return;
        }
        sendJson(res, 200, { ok: true, diff });
        return;
      }

      if (pathname === '/api/yaml-source') {
        if (method !== 'GET') {
          sendTextError(res, 405, 'Method Not Allowed.');
          return;
        }
        const source = controller.getActiveYamlSource();
        if (!source) {
          sendTextError(res, 404, 'No active walkthrough open.');
          return;
        }
        sendJson(res, 200, { ok: true, source });
        return;
      }

      if (pathname === '/api/hub/update-status') {
        if (method !== 'GET') {
          sendTextError(res, 405, 'Method Not Allowed.');
          return;
        }
        const status = checkInstalledBundleChanged();
        sendJson(res, 200, {
          ok: true,
          updateAvailable: status.changed,
          ...(status.reason ? { reason: status.reason } : {}),
          bootId,
          runtimeMode,
        });
        return;
      }

      if (pathname === '/api/index/query') {
        if (method !== 'POST') {
          sendTextError(res, 405, 'Method Not Allowed.');
          return;
        }
        try {
          const body = await readJsonBody(req, 16 * 1024);
          const result = await controller.queryDecisionsAsync({
            text: typeof body.text === 'string' ? body.text : undefined,
            path: typeof body.path === 'string' ? body.path : undefined,
            symbol: typeof body.symbol === 'string' ? body.symbol : undefined,
            tag: typeof body.tag === 'string' ? body.tag : undefined,
            line: typeof body.line === 'number' ? body.line : undefined,
            repo: typeof body.repo === 'string' ? body.repo : undefined,
            repoPath: typeof body.repoPath === 'string' ? body.repoPath : undefined,
            allSpaces: body.allSpaces === true,
            limit: typeof body.limit === 'number' ? body.limit : undefined,
          });
          sendJson(res, 200, { ok: true, result });
        } catch (err) {
          if (err instanceof BodyTooLargeError) {
            sendTextError(res, 413, err.message);
          } else {
            sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
          }
        }
        return;
      }

      if (pathname === '/api/fs/list') {
        if (method !== 'GET') {
          sendTextError(res, 405, 'Method Not Allowed.');
          return;
        }
        const dirParam = urlObj.searchParams.get('path') ?? undefined;
        const showHiddenRaw = urlObj.searchParams.get('showHidden');
        const showHidden = showHiddenRaw === '1' || showHiddenRaw === 'true';
        try {
          const list = await listLocalDirectoriesAsync(dirParam, { showHidden });
          sendJson(res, 200, { ok: true, list });
        } catch (err) {
          sendTextError(res, 400, err instanceof Error ? err.message : 'Unable to access the requested directory.');
        }
        return;
      }

      sendTextError(res, 404, 'Unknown Hub API endpoint.');
      return;
    }

    sendTextError(res, 404, 'Not Found.');
  };

  server = http.createServer((req, res) => {
    void handleRequest(req, res).catch(err => {
      if (!res.headersSent) {
        sendTextError(res, 500, err instanceof Error ? err.message : 'Internal Hub error.');
      } else {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
    });
  });

  // Reasonable timeout for normal REST requests (SSE responses override to 0)
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;

  const listenOnPort = (portToTry: number): Promise<number> =>
    new Promise((resolveListen, rejectListen) => {
      const onError = (err: NodeJS.ErrnoException) => {
        server.off('listening', onListening);
        rejectListen(err);
      };
      const onListening = () => {
        server.off('error', onError);
        const addr = server.address();
        if (!addr || typeof addr === 'string') {
          rejectListen(new Error('Could not determine bound Hub port.'));
          return;
        }
        resolveListen(addr.port);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(portToTry, '127.0.0.1');
    });

  const requestedPort = options.port ?? DEFAULT_HUB_PORT;
  const isRestartBoot = typeof options.restartWaitForPid === 'number' && options.restartWaitForPid > 0;
  try {
    if (isRestartBoot) {
      let lastBindErr: unknown;
      for (let attempt = 0; attempt < 20; attempt++) {
        try {
          actualPort = await listenOnPort(requestedPort);
          lastBindErr = undefined;
          break;
        } catch (err) {
          lastBindErr = err;
          const code = (err as NodeJS.ErrnoException).code;
          if (code === 'EADDRINUSE' && attempt + 1 < 20) {
            await new Promise<void>(r => setTimeout(r, 150));
            continue;
          }
          throw err;
        }
      }
      if (lastBindErr) throw lastBindErr;
    } else {
      try {
        actualPort = await listenOnPort(requestedPort);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'EADDRINUSE' && options.allowEphemeralFallback !== false && options.port === undefined) {
          actualPort = await listenOnPort(0);
        } else {
          throw err;
        }
      }
    }
  } catch (err) {
    clearInterval(heartbeatTimer);
    if (writeRuntimeState) {
      unlinkHubRestartHandoff(runtimeDir);
    }
    await controller.dispose();
    if (writeRuntimeState) {
      removeHubRuntimeFilesIfOwned(runtimeDir, instanceId);
    }
    throw err;
  }

  // Consume-once restart handoff ONLY on controlled restart boot; unlink stale file on normal boots
  if (writeRuntimeState) {
    if (isRestartBoot) {
      const handoff = consumeHubRestartHandoffAtomically(runtimeDir, {
        expectedPrevPid: options.restartWaitForPid!,
        expectedPrevInstanceId: options.restartWaitForInstanceId,
        port: actualPort,
      });
      if (handoff) {
        for (const h of handoff.allowedBearerHashes) {
          resumeTokens.set(h, { rotatedToken: null, expiresAt: handoff.expiresAt });
        }
      }
    } else {
      unlinkHubRestartHandoff(runtimeDir);
    }
  }

  // Complete async active-space guide discovery before exposing hub.json and accepting requests
  try {
    await controller.initialize();
  } catch (err) {
    await close();
    throw err;
  }

  if (writeRuntimeState) {
    const record: HubRuntimeRecord = {
      version: 1,
      instanceId,
      pid: process.pid,
      host: '127.0.0.1',
      port: actualPort,
      instanceToken,
      startedAt: new Date().toISOString(),
      cliVersion: options.cliVersion,
    };
    writeHubStateAtomically(runtimeDir, record);
  }
  serverReady = true;

  const initialAuthCode = issueAuthCode();
  const baseUrl = `http://127.0.0.1:${actualPort}`;
  const launchUrl = `${baseUrl}/#auth=${initialAuthCode}`;

  return {
    host: '127.0.0.1',
    port: actualPort,
    baseUrl,
    launchUrl,
    initialAuthCode,
    instanceId,
    instanceToken,
    bootId,
    runtimeDir,
    controller,
    issueAuthCode,
    close,
  };
}
