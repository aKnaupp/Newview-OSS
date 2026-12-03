import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { resolveEnvDir } from '@newview/core';

export interface HubRuntimeRecord {
  version: number;
  instanceId: string;
  pid: number;
  host: '127.0.0.1';
  port: number;
  instanceToken: string;
  startedAt: string;
  cliVersion: string;
}

export interface HubLockRecord {
  pid: number;
  instanceId: string;
  createdAt: string;
}

export interface HubRestartHandoffRecord {
  version: 1;
  expectedPrevPid: number;
  expectedPrevInstanceId: string;
  port: number;
  previousBootId: string;
  expiresAt: number;
  allowedBearerHashes: string[];
}

const SHA256_BEARER_HASH_RE = /^sha256:[0-9a-f]{64}$/;
const MAX_HANDOFF_BEARER_HASHES = 32;
const MAX_HANDOFF_TTL_MS = 35_000;

const LOCK_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms: number): void {
  try {
    Atomics.wait(LOCK_SLEEP_BUF, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // Fallback
    }
  }
}

function renameSyncWithRetry(src: string, dest: string, maxAttempts = 6): void {
  let lastErr: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      renameSync(src, dest);
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException).code;
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') && attempt + 1 < maxAttempts) {
        sleepSyncMs(15 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

export function resolveHubRuntimeDir(platform = process.platform, env = process.env): string {
  const override = env.NEWVIEW_HUB_RUNTIME_DIR?.trim();
  if (override && isAbsolute(override)) {
    return override;
  }
  if (platform === 'win32') {
    const localAppData = resolveEnvDir(env.LOCALAPPDATA, join(homedir(), 'AppData', 'Local'));
    return join(localAppData, 'Newview', 'Run');
  }
  if (platform === 'darwin') {
    return join(homedir(), 'Library', 'Caches', 'Newview', 'run');
  }
  const xdgRuntime = env.XDG_RUNTIME_DIR?.trim();
  if (xdgRuntime && isAbsolute(xdgRuntime)) {
    return join(xdgRuntime, 'newview');
  }
  const xdgCache = resolveEnvDir(env.XDG_CACHE_HOME, join(homedir(), '.cache'));
  return join(xdgCache, 'newview', 'run');
}

function assertNotSymlink(pathToCheck: string): void {
  if (!existsSync(pathToCheck)) return;
  const st = lstatSync(pathToCheck);
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing to operate on symlink in Hub runtime directory: ${pathToCheck}`);
  }
}

export function ensureHubRuntimeDir(runtimeDir: string): void {
  if (existsSync(runtimeDir)) {
    const st = lstatSync(runtimeDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Hub runtime path must be a real directory: ${runtimeDir}`);
    }
    return;
  }
  mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EPERM') return true;
    return false;
  }
}

export function hubStateFilePath(runtimeDir: string): string {
  return join(runtimeDir, 'hub.json');
}

export function hubLockFilePath(runtimeDir: string): string {
  return join(runtimeDir, 'hub.lock');
}

export function hubRestartHandoffFilePath(runtimeDir: string): string {
  return join(runtimeDir, 'hub-restart-handoff.json');
}

/**
 * Atomically writes a short-lived `0o600` non-symlink `hub-restart-handoff.json` containing ONLY
 * SHA-256 hashes of active browser Bearer tokens so open tabs can rotate seamlessly across a
 * controlled same-port self-restart without re-entering a terminal `#auth=` link.
 */
export function writeHubRestartHandoffAtomically(
  runtimeDir: string,
  record: HubRestartHandoffRecord,
): void {
  ensureHubRuntimeDir(runtimeDir);
  const target = hubRestartHandoffFilePath(runtimeDir);
  assertNotSymlink(target);

  const sanitized: HubRestartHandoffRecord = {
    version: 1,
    expectedPrevPid: record.expectedPrevPid,
    expectedPrevInstanceId: record.expectedPrevInstanceId,
    port: record.port,
    previousBootId: record.previousBootId,
    expiresAt: Math.min(record.expiresAt, Date.now() + MAX_HANDOFF_TTL_MS),
    allowedBearerHashes: record.allowedBearerHashes
      .filter(h => SHA256_BEARER_HASH_RE.test(h))
      .slice(0, MAX_HANDOFF_BEARER_HASHES),
  };

  const tmp = join(runtimeDir, `.hub-restart-handoff.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  let fd: number | null = null;
  try {
    fd = openSync(tmp, 'wx', 0o600);
    writeFileSync(fd, JSON.stringify(sanitized, null, 2) + '\n', 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSyncWithRetry(tmp, target);
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw err;
  }
}

export function unlinkHubRestartHandoff(runtimeDir: string): void {
  const target = hubRestartHandoffFilePath(runtimeDir);
  try {
    if (!existsSync(target)) return;
    assertNotSymlink(target);
    unlinkSync(target);
  } catch {
    // Best-effort cleanup
  }
}

/**
 * Atomically claims, reads, validates, and unlinks `hub-restart-handoff.json` during a controlled
 * restart boot (`renameSyncWithRetry` -> read -> `unlinkSync` in `finally`).
 * Rejects symlinks, wrong PID/port, expired timestamps, or malformed entries.
 */
export function consumeHubRestartHandoffAtomically(
  runtimeDir: string,
  expected: { expectedPrevPid: number; expectedPrevInstanceId?: string; port: number },
): HubRestartHandoffRecord | null {
  const target = hubRestartHandoffFilePath(runtimeDir);
  if (!existsSync(target)) return null;
  try {
    const st = lstatSync(target);
    if (st.isSymbolicLink() || !st.isFile()) return null;
  } catch {
    return null;
  }

  const consumingPath = join(
    runtimeDir,
    `hub-restart-handoff.consuming.${process.pid}.${randomBytes(4).toString('hex')}`,
  );
  try {
    renameSyncWithRetry(target, consumingPath);
  } catch {
    return null;
  }

  try {
    const raw = JSON.parse(readFileSync(consumingPath, 'utf8')) as Partial<HubRestartHandoffRecord>;
    const now = Date.now();
    if (
      !raw ||
      raw.version !== 1 ||
      typeof raw.expectedPrevPid !== 'number' ||
      raw.expectedPrevPid !== expected.expectedPrevPid ||
      typeof raw.expectedPrevInstanceId !== 'string' ||
      (expected.expectedPrevInstanceId && raw.expectedPrevInstanceId !== expected.expectedPrevInstanceId) ||
      typeof raw.port !== 'number' ||
      raw.port !== expected.port ||
      typeof raw.previousBootId !== 'string' ||
      !raw.previousBootId ||
      typeof raw.expiresAt !== 'number' ||
      !Number.isFinite(raw.expiresAt) ||
      raw.expiresAt <= now ||
      raw.expiresAt > now + MAX_HANDOFF_TTL_MS ||
      !Array.isArray(raw.allowedBearerHashes)
    ) {
      return null;
    }
    const validHashes = raw.allowedBearerHashes
      .filter((h): h is string => typeof h === 'string' && SHA256_BEARER_HASH_RE.test(h))
      .slice(0, MAX_HANDOFF_BEARER_HASHES);
    return {
      version: 1,
      expectedPrevPid: raw.expectedPrevPid,
      expectedPrevInstanceId: raw.expectedPrevInstanceId,
      port: raw.port,
      previousBootId: raw.previousBootId,
      expiresAt: raw.expiresAt,
      allowedBearerHashes: validHashes,
    };
  } catch {
    return null;
  } finally {
    try {
      if (existsSync(consumingPath)) unlinkSync(consumingPath);
    } catch {
      // ignore
    }
  }
}

/**
 * Waits up to `timeoutMs` for the previous Hub instance to exit or release `hub.lock` before a
 * replacement Hub starts `verifyRunningHub()` / binds the same port. Checks BOTH PID liveness and
 * `hub.lock` ownership (`prevInstanceId`) to resist Windows PID reuse.
 */
export async function waitForPreviousHubExitAsync(
  runtimeDir: string,
  prevPid: number,
  prevInstanceId?: string,
  timeoutMs = 10_000,
): Promise<boolean> {
  const deadline = Date.now() + Math.max(500, timeoutMs);
  const lockPath = hubLockFilePath(runtimeDir);
  while (Date.now() < deadline) {
    if (!isPidAlive(prevPid)) return true;
    if (!existsSync(lockPath)) {
      const state = readHubStateRecord(runtimeDir);
      if (!state || (prevInstanceId && state.instanceId !== prevInstanceId)) {
        return true;
      }
    } else if (prevInstanceId) {
      try {
        if (!lstatSync(lockPath).isSymbolicLink()) {
          const parsed = JSON.parse(readFileSync(lockPath, 'utf8')) as Partial<HubLockRecord>;
          if (parsed.instanceId && parsed.instanceId !== prevInstanceId) {
            return true;
          }
        }
      } catch {
        // retry
      }
    }
    await new Promise<void>(r => setTimeout(r, 80));
  }
  return !isPidAlive(prevPid);
}

export function acquireHubLock(runtimeDir: string, instanceId: string): { acquired: boolean; existingPid?: number } {
  ensureHubRuntimeDir(runtimeDir);
  const lockPath = hubLockFilePath(runtimeDir);
  assertNotSymlink(lockPath);

  const tryCreate = (): boolean => {
    let fd: number | null = null;
    try {
      fd = openSync(lockPath, 'wx', 0o600);
      const payload: HubLockRecord = {
        pid: process.pid,
        instanceId,
        createdAt: new Date().toISOString(),
      };
      writeFileSync(fd, JSON.stringify(payload) + '\n', 'utf8');
      fsyncSync(fd);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') return false;
      throw err;
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
      }
    }
  };

  if (tryCreate()) return { acquired: true };

  // Inspect existing lock for stale PID reclaim
  let existingPid: number | undefined;
  try {
    assertNotSymlink(lockPath);
    const parsed = JSON.parse(readFileSync(lockPath, 'utf8')) as Partial<HubLockRecord>;
    if (typeof parsed.pid === 'number') existingPid = parsed.pid;
    if (!existingPid || !isPidAlive(existingPid)) {
      try {
        unlinkSync(lockPath);
      } catch {
        // raced with another process
      }
      if (tryCreate()) return { acquired: true };
    }
  } catch {
    // Corrupted lock file; try removing once if it's not a symlink
    try {
      assertNotSymlink(lockPath);
      unlinkSync(lockPath);
      if (tryCreate()) return { acquired: true };
    } catch {
      // fall through
    }
  }

  return { acquired: false, existingPid };
}

/**
 * Race-safe Hub lock acquisition with stale PID-reuse recovery:
 * - First attempts normal atomic `acquireHubLock` (`openSync(lockPath, 'wx', 0o600)`).
 * - If held by an alive PID, only permits evicting `hub.lock` when:
 *   (a) `hub.json` matches `{ instanceId, pid }` AND `verifyRunningHub` returns `{ alive: false, stale: true }`
 *       (proving the recorded PID was reused by a non-Hub process or dead Hub), OR
 *   (b) no matching `hub.json` exists AND `hub.lock` is older than `orphanGraceMs` (default 30s),
 *       preventing lock-stealing while a peer Hub is still booting.
 * - Eviction atomically renames `hub.lock` -> `hub.lock.stale.<pid>.<rand>`, re-verifies the stale
 *   `instanceId` before unlinking, and re-acquires exclusively via `openSync(..., 'wx')`.
 */
export async function acquireHubLockWithStaleRecoveryAsync(
  runtimeDir: string,
  instanceId: string,
  options: { orphanGraceMs?: number; verifyTimeoutMs?: number } = {},
): Promise<{ acquired: boolean; existingPid?: number; recoveredStale?: boolean }> {
  const initial = acquireHubLock(runtimeDir, instanceId);
  if (initial.acquired) return initial;

  const lockPath = hubLockFilePath(runtimeDir);
  assertNotSymlink(lockPath);

  let lockParsed: Partial<HubLockRecord> | null = null;
  let lockMtimeMs = Date.now();
  try {
    const st = lstatSync(lockPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to operate on symlink in Hub runtime directory: ${lockPath}`);
    }
    lockMtimeMs = st.mtimeMs;
    lockParsed = JSON.parse(readFileSync(lockPath, 'utf8')) as Partial<HubLockRecord>;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return acquireHubLock(runtimeDir, instanceId);
    }
    if (err instanceof Error && err.message.includes('symlink')) throw err;
    // Unparseable JSON falls through to race-safe eviction
    lockParsed = null;
  }

  const lockInstanceId = typeof lockParsed?.instanceId === 'string' ? lockParsed.instanceId : '';
  const lockPid = typeof lockParsed?.pid === 'number' ? lockParsed.pid : initial.existingPid;
  let canEvict = false;

  if (!lockParsed || !lockInstanceId || !lockPid) {
    canEvict = true;
  } else {
    const stateRecord = readHubStateRecord(runtimeDir);
    const hasMatchingState = Boolean(
      stateRecord && stateRecord.instanceId === lockInstanceId && stateRecord.pid === lockPid,
    );
    if (hasMatchingState) {
      const health = await verifyRunningHub(runtimeDir, options.verifyTimeoutMs ?? 1500);
      if (health.alive) {
        return { acquired: false, existingPid: lockPid };
      }
      if (health.stale) {
        canEvict = true;
      }
    } else {
      const parsedCreated =
        typeof lockParsed.createdAt === 'string' ? Date.parse(lockParsed.createdAt) : Number.NaN;
      const createdAtMs = Number.isFinite(parsedCreated) ? parsedCreated : lockMtimeMs;
      const graceMs = options.orphanGraceMs ?? 30_000;
      if (Date.now() - createdAtMs > graceMs) {
        canEvict = true;
      }
    }
  }

  if (!canEvict) {
    return { acquired: false, existingPid: lockPid };
  }

  const stalePath = `${lockPath}.stale.${process.pid}.${randomBytes(4).toString('hex')}`;
  try {
    assertNotSymlink(lockPath);
    renameSyncWithRetry(lockPath, stalePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      const retry = acquireHubLock(runtimeDir, instanceId);
      return { ...retry, ...(retry.acquired ? { recoveredStale: true } : {}) };
    }
    return { acquired: false, existingPid: lockPid };
  }

  // Verify the renamed lock file still belongs to the stale instance before unlinking!
  let confirmedStale = false;
  try {
    const moved = JSON.parse(readFileSync(stalePath, 'utf8')) as Partial<HubLockRecord>;
    if (!lockInstanceId || moved.instanceId === lockInstanceId) {
      confirmedStale = true;
    }
  } catch {
    // Corrupted JSON is safe to remove
    confirmedStale = true;
  }

  if (!confirmedStale) {
    // Raced with a brand-new Hub lock; restore if possible and bail safely!
    try {
      if (!existsSync(lockPath)) {
        renameSyncWithRetry(stalePath, lockPath);
      }
    } catch {
      // ignore
    }
    return { acquired: false, existingPid: lockPid };
  }

  try {
    unlinkSync(stalePath);
  } catch {
    // Best-effort cleanup
  }

  const finalAttempt = acquireHubLock(runtimeDir, instanceId);
  return {
    ...finalAttempt,
    ...(finalAttempt.acquired ? { recoveredStale: true } : {}),
  };
}

export function writeHubStateAtomically(runtimeDir: string, record: HubRuntimeRecord): void {
  ensureHubRuntimeDir(runtimeDir);
  const statePath = hubStateFilePath(runtimeDir);
  assertNotSymlink(statePath);
  const tmpPath = `${statePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  let fd: number | null = null;
  try {
    fd = openSync(tmpPath, 'wx', 0o600);
    writeFileSync(fd, JSON.stringify(record, null, 2) + '\n', 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSyncWithRetry(tmpPath, statePath);
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

export function readHubStateRecord(runtimeDir: string): HubRuntimeRecord | null {
  const statePath = hubStateFilePath(runtimeDir);
  if (!existsSync(statePath)) return null;
  assertNotSymlink(statePath);
  try {
    const raw = JSON.parse(readFileSync(statePath, 'utf8')) as Partial<HubRuntimeRecord>;
    if (
      raw.version !== 1 ||
      typeof raw.instanceId !== 'string' ||
      !raw.instanceId ||
      typeof raw.pid !== 'number' ||
      raw.host !== '127.0.0.1' ||
      typeof raw.port !== 'number' ||
      !Number.isInteger(raw.port) ||
      raw.port <= 0 ||
      raw.port > 65535 ||
      typeof raw.instanceToken !== 'string' ||
      raw.instanceToken.length < 32
    ) {
      return null;
    }
    return raw as HubRuntimeRecord;
  } catch {
    return null;
  }
}

export function removeHubRuntimeFilesIfOwned(runtimeDir: string, instanceId: string): void {
  const statePath = hubStateFilePath(runtimeDir);
  try {
    if (existsSync(statePath)) {
      assertNotSymlink(statePath);
      const parsed = JSON.parse(readFileSync(statePath, 'utf8')) as Partial<HubRuntimeRecord>;
      if (parsed.instanceId === instanceId) {
        unlinkSync(statePath);
      }
    }
  } catch {
    // Best-effort fenced cleanup
  }

  const lockPath = hubLockFilePath(runtimeDir);
  try {
    if (existsSync(lockPath)) {
      assertNotSymlink(lockPath);
      const parsed = JSON.parse(readFileSync(lockPath, 'utf8')) as Partial<HubLockRecord>;
      if (parsed.instanceId === instanceId) {
        unlinkSync(lockPath);
      }
    }
  } catch {
    // Best-effort fenced cleanup
  }
}

export function computeHealthHmac(instanceToken: string, nonce: string, pid: number, port: number): string {
  return createHmac('sha256', instanceToken).update(`${nonce}:${pid}:${port}`).digest('hex');
}

export function safeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function httpJsonRequest(options: {
  port: number;
  method: 'GET' | 'POST';
  path: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}): Promise<{ statusCode: number; json: Record<string, unknown> | null; text: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.path,
        headers: {
          Host: `127.0.0.1:${options.port}`,
          ...(options.body !== undefined
            ? {
                'Content-Type': 'application/json',
                'Content-Length': String(Buffer.byteLength(options.body, 'utf8')),
              }
            : {}),
          ...(options.headers ?? {}),
        },
        timeout: options.timeoutMs ?? 2000,
      },
      res => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total <= 256 * 1024) chunks.push(chunk);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: Record<string, unknown> | null = null;
          try {
            const parsed = JSON.parse(text);
            if (parsed && typeof parsed === 'object') json = parsed as Record<string, unknown>;
          } catch {
            // non-JSON
          }
          resolvePromise({ statusCode: res.statusCode ?? 0, json, text });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error('Hub HTTP request timed out'));
    });
    req.on('error', err => rejectPromise(err));
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

/**
 * Verifies whether a running Hub recorded in `hub.json` is genuinely alive and holds the exact
 * `instanceToken` via HMAC-SHA256 challenge-response on `GET /api/health?nonce=...`.
 */
export async function verifyRunningHub(
  runtimeDir: string,
  timeoutMs = 1500,
): Promise<{ alive: true; record: HubRuntimeRecord; version: string } | { alive: false; stale: boolean }> {
  const record = readHubStateRecord(runtimeDir);
  if (!record) return { alive: false, stale: false };
  if (!isPidAlive(record.pid)) return { alive: false, stale: true };

  const nonce = randomBytes(24).toString('base64url');
  try {
    const res = await httpJsonRequest({
      port: record.port,
      method: 'GET',
      path: `/api/health?nonce=${encodeURIComponent(nonce)}`,
      timeoutMs,
    });
    if (res.statusCode !== 200 || !res.json || res.json.ok !== true) {
      return { alive: false, stale: true };
    }
    if (res.json.pid !== record.pid || typeof res.json.hmac !== 'string') {
      return { alive: false, stale: true };
    }
    const expected = computeHealthHmac(record.instanceToken, nonce, record.pid, record.port);
    if (!safeEqualStrings(res.json.hmac, expected)) {
      return { alive: false, stale: true };
    }
    return {
      alive: true,
      record,
      version: typeof res.json.version === 'string' ? res.json.version : record.cliVersion,
    };
  } catch {
    return { alive: false, stale: true };
  }
}

export async function requestHubOpen(
  record: HubRuntimeRecord,
  payload: { repoPath?: string; fallbackRepoIfEmpty?: string; guidePath?: string; trust?: boolean; editorScheme?: string },
): Promise<{ ok: boolean; authCode?: string; url?: string; altUrl?: string; error?: string }> {
  const res = await httpJsonRequest({
    port: record.port,
    method: 'POST',
    path: '/api/open',
    headers: {
      Authorization: `Bearer ${record.instanceToken}`,
    },
    body: JSON.stringify(payload),
    timeoutMs: 15_000,
  });
  if (res.statusCode === 200 && res.json && res.json.ok === true) {
    return {
      ok: true,
      authCode: typeof res.json.authCode === 'string' ? res.json.authCode : undefined,
      url: typeof res.json.url === 'string' ? res.json.url : undefined,
      altUrl: typeof res.json.altUrl === 'string' ? res.json.altUrl : undefined,
    };
  }
  return {
    ok: false,
    error:
      typeof res.json?.error === 'string'
        ? res.json.error
        : `Hub /api/open failed with HTTP ${res.statusCode}`,
  };
}

export async function requestHubShutdown(
  record: HubRuntimeRecord,
): Promise<{ ok: boolean; error?: string }> {
  const res = await httpJsonRequest({
    port: record.port,
    method: 'POST',
    path: '/api/shutdown',
    headers: {
      Authorization: `Bearer ${record.instanceToken}`,
    },
    body: JSON.stringify({}),
    timeoutMs: 5000,
  });
  if (res.statusCode === 200 && res.json && res.json.ok === true) {
    return { ok: true };
  }
  return {
    ok: false,
    error:
      typeof res.json?.error === 'string'
        ? res.json.error
        : `Hub /api/shutdown failed with HTTP ${res.statusCode}`,
  };
}
