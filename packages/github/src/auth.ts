import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { resolveEnvDir } from '@newview/core';

function isRedirectFailure(err: unknown): boolean {
  const msg = (err as Error | undefined)?.message ?? '';
  const causeMsg = ((err as { cause?: { message?: string } })?.cause?.message) ?? '';
  return /redirect/i.test(msg) || /redirect/i.test(causeMsg);
}

export interface GitHubHostConfig {
  webOrigin: string;
  apiOrigin: string;
  clientId: string;
  /** True when a private GitHub host explicitly opted in to a separately administered REST API origin (5-H4). */
  hasSeparateApiOrigin?: boolean;
}

export interface StoredGitHubCredentials {
  host: string;
  apiOrigin?: string;
  clientId: string;
  accountId: string;
  login: string;
  accessToken: string;
  accessTokenExpiresAt?: number;
  refreshToken?: string;
  refreshTokenExpiresAt?: number;
  generation: number;
}

export interface DeviceCodeResponse {
  device_code: string;
  user_code: string;
  verification_uri: string;
  expires_in: number;
  interval: number;
  /** Epoch ms when the device code was issued so user wait time counts toward expiry (5-H9). */
  issuedAt?: number;
}

export interface CredentialStore {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

/**
 * Normalizes and validates GitHub / GHES HTTPS origin pairs (5-H4).
 * When a private web host is configured without an explicit apiOrigin, automatically derives
 * `https://<host>/api/v3`. Refuses mismatched combinations (e.g. GHES webOrigin + api.github.com)
 * AND refuses a different private REST origin unless `allowSeparateApiOrigin: true` is explicitly opted in.
 */
export function normalizeGitHubOrigins(
  config: Partial<GitHubHostConfig> & { allowSeparateApiOrigin?: boolean },
): GitHubHostConfig {
  const webRaw = (config.webOrigin ?? '').trim() || 'https://github.com';
  const webUrl = new URL(webRaw.replace(/\/+$/, ''));
  if (webUrl.protocol !== 'https:') {
    throw new Error('GitHub webOrigin must use HTTPS.');
  }
  const isDotCom = webUrl.hostname.toLowerCase() === 'github.com';

  const apiRaw = (config.apiOrigin ?? '').trim();
  const resolvedApiRaw = apiRaw
    ? apiRaw.replace(/\/+$/, '')
    : isDotCom
      ? 'https://api.github.com'
      : `${webUrl.origin}/api/v3`;

  const apiUrl = new URL(resolvedApiRaw);
  if (apiUrl.protocol !== 'https:') {
    throw new Error('GitHub apiOrigin must use HTTPS.');
  }

  // 5-H4: Prevent GHES web sign-in tokens from ever being sent to public api.github.com!
  if (!isDotCom && apiUrl.hostname.toLowerCase() === 'api.github.com') {
    throw new Error(
      `Mismatched GitHub origins: private webOrigin "${webUrl.origin}" cannot pair with public api.github.com. Leave apiOrigin blank (defaults to ${webUrl.origin}/api/v3) or configure your GHES API origin.`,
    );
  }
  if (isDotCom && apiUrl.hostname.toLowerCase() !== 'api.github.com' && apiUrl.hostname.toLowerCase() !== 'github.com') {
    throw new Error(
      `Mismatched GitHub origins: github.com webOrigin cannot pair with external apiOrigin "${apiUrl.origin}".`,
    );
  }

  // 5-H4: Require explicit local opt-in before sending a private host's bearer token to a different REST origin!
  const hasSeparateApiOrigin = !isDotCom && apiUrl.origin !== webUrl.origin;
  if (hasSeparateApiOrigin && !config.allowSeparateApiOrigin) {
    throw new Error(
      `Mismatched GitHub origins: private webOrigin "${webUrl.origin}" and separate apiOrigin "${apiUrl.origin}" require explicit local opt-in (allowSeparateApiOrigin).`,
    );
  }

  return {
    webOrigin: webUrl.origin,
    apiOrigin: `${apiUrl.origin}${apiUrl.pathname === '/' ? '' : apiUrl.pathname.replace(/\/+$/, '')}`,
    clientId: (config.clientId ?? '').trim(),
    ...(hasSeparateApiOrigin ? { hasSeparateApiOrigin: true } : {}),
  };
}

export function assertUrlMatchesHost(urlString: string, expectedOrigin: string): string {
  const parsed = new URL(urlString);
  const expected = new URL(expectedOrigin);
  if (parsed.origin !== expected.origin) {
    throw new Error(`Refusing URL "${parsed.origin}" outside configured host "${expected.origin}".`);
  }
  return parsed.toString();
}

export function credentialStorageKey(
  host: string,
  clientId: string,
  accountId: string,
  apiOrigin?: string,
): string {
  if (apiOrigin) {
    const pairHash = createHash('sha256').update(`${host}\0${apiOrigin}`).digest('hex').slice(0, 12);
    return `newview.github.${host}.${pairHash}.${clientId}.${accountId}`;
  }
  return `newview.github.${host}.${clientId}.${accountId}`;
}

export function accountRegistryKey(host: string, apiOrigin: string, clientId: string): string {
  const pairHash = createHash('sha256').update(`${host}\0${apiOrigin}`).digest('hex').slice(0, 12);
  return `newview.github.accounts.${host}.${pairHash}.${clientId}`;
}

function defaultLockDir(platform = process.platform, env = process.env): string {
  if (platform === 'win32') {
    const local = resolveEnvDir(env.LOCALAPPDATA, join(homedir(), 'AppData', 'Local'), platform);
    return join(local, 'Newview', 'locks');
  }
  if (platform === 'darwin') {
    return join(homedir(), 'Library', 'Caches', 'Newview', 'locks');
  }
  const base = resolveEnvDir(
    env.XDG_RUNTIME_DIR,
    resolveEnvDir(env.XDG_CACHE_HOME, join(homedir(), '.cache'), platform),
    platform,
  );
  return join(base, 'newview', 'locks');
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

interface LeaseLockPayload {
  ownerId: string;
  pid: number;
  leasedAt: number;
  expiresAt: number;
}

function readLeasePayload(lockFile: string): LeaseLockPayload | null {
  try {
    const raw = readFileSync(lockFile, 'utf8').trim();
    if (!raw.startsWith('{')) return null;
    const parsed = JSON.parse(raw) as Partial<LeaseLockPayload>;
    if (
      typeof parsed.ownerId === 'string' &&
      typeof parsed.pid === 'number' &&
      typeof parsed.expiresAt === 'number'
    ) {
      return parsed as LeaseLockPayload;
    }
    return null;
  } catch {
    return null;
  }
}

export interface CredentialLeaseFence {
  ownerId: string;
  isLockStillOwned(): boolean;
}

/**
 * Ownership-checked renewable lease mutex keyed by host/client/account identity (5-H6, 5-H7, 5-H9).
 * - Renews its own lease atomically (temp-file + rename) so crashes never truncate lock metadata.
 * - Reclaims abandoned locks when owner PID is dead, lease has genuinely expired, or an empty/corrupt lock
 *   has aged past `corruptGraceMs`.
 * - Fails fast on non-EEXIST filesystem errors (e.g. read-only directory / EACCES) instead of busy-looping.
 * - Respects `AbortSignal` across the lock-contention wait.
 * - Exposes `isLockStillOwned()` to fence writes if the process was suspended past its lease.
 */
export async function withCredentialMutex<T>(
  identityKey: string,
  fn: (lease: CredentialLeaseFence) => Promise<T>,
  options: {
    lockDir?: string;
    timeoutMs?: number;
    leaseMs?: number;
    staleMs?: number;
    corruptGraceMs?: number;
    signal?: AbortSignal;
    disableAutoRenew?: boolean;
  } = {},
): Promise<T> {
  if (options.signal?.aborted) {
    throw new Error('Device sign-in cancelled.');
  }
  const dir = options.lockDir ?? defaultLockDir();
  mkdirSync(dir, { recursive: true });
  const lockFile = join(dir, `cred-${createHash('sha256').update(identityKey).digest('hex').slice(0, 24)}.lock`);
  // N280: Keep lock wait timeout (>20s refreshTimeoutMs) so a second window never times out before a slow refresh finishes!
  const timeoutMs = options.timeoutMs ?? 25_000;
  const leaseMs = options.leaseMs ?? options.staleMs ?? 25_000;
  const corruptGraceMs = options.corruptGraceMs ?? Math.min(leaseMs, 500);
  const deadline = Date.now() + timeoutMs;
  const ownerId = `${process.pid}-${randomBytes(8).toString('hex')}`;

  const makePayload = () => {
    const now = Date.now();
    const payload: LeaseLockPayload = {
      ownerId,
      pid: process.pid,
      leasedAt: now,
      expiresAt: now + leaseMs,
    };
    return JSON.stringify(payload) + '\n';
  };

  const acquireCreate = () => {
    writeFileSync(lockFile, makePayload(), { flag: 'wx' });
  };

  const renewAtomically = () => {
    const tmp = `${lockFile}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
    try {
      writeFileSync(tmp, makePayload(), 'utf8');
      const current = readLeasePayload(lockFile);
      if (current && current.ownerId === ownerId) {
        renameSync(tmp, lockFile);
      } else {
        rmSync(tmp, { force: true });
      }
    } catch {
      try {
        rmSync(tmp, { force: true });
      } catch {
        // Ignore
      }
    }
  };

  while (true) {
    if (options.signal?.aborted) {
      throw new Error('Device sign-in cancelled.');
    }
    try {
      acquireCreate();
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // N085/N281: On Windows, `open(..., 'wx')` can transiently return EPERM while a unlinked lock file is delete-pending!
      // Retry transient EPERM briefly on win32 until deadline, while failing immediately on genuine permission errors on POSIX or non-contention codes.
      if (code === 'EPERM' && process.platform === 'win32') {
        if (Date.now() < deadline) {
          await new Promise(r => setTimeout(r, 25));
          continue;
        }
        throw err;
      }
      // 5-H7: Non-contention errors (EACCES, EROFS, ENOENT, EISDIR, etc.) fail immediately!
      if (code !== 'EEXIST') {
        throw err;
      }

      // R226: Reclaim abandoned locks atomically via secondary reclaim lock + renameSync
      // so two waiters can NEVER suffer a TOCTOU race and unlink each other's fresh lock!
      const reclaimLockFile = `${lockFile}.reclaim`;
      const tryReclaimStaleLock = () => {
        let acquiredReclaim = false;
        try {
          writeFileSync(reclaimLockFile, `${ownerId}\n`, { flag: 'wx' });
          acquiredReclaim = true;
        } catch (recErr) {
          if ((recErr as NodeJS.ErrnoException).code === 'EEXIST') {
            try {
              const rst = statSync(reclaimLockFile);
              if (Date.now() - rst.mtimeMs > Math.max(2000, corruptGraceMs)) {
                const staleRec = `${reclaimLockFile}.stale-${ownerId}`;
                renameSync(reclaimLockFile, staleRec);
                rmSync(staleRec, { force: true });
              }
            } catch {
              // Another waiter is reclaiming
            }
          }
          return;
        }
        try {
          const existing = readLeasePayload(lockFile);
          if (existing) {
            const ownerDead = !isPidAlive(existing.pid);
            const leaseExpired = Date.now() > existing.expiresAt;
            if (ownerDead || leaseExpired) {
              const claimed = `${lockFile}.stale-${ownerId}`;
              try {
                renameSync(lockFile, claimed);
                const claimedPayload = readLeasePayload(claimed);
                if (
                  claimedPayload &&
                  claimedPayload.ownerId !== existing.ownerId &&
                  isPidAlive(claimedPayload.pid) &&
                  Date.now() <= claimedPayload.expiresAt
                ) {
                  // A live waiter replaced it right before rename — restore it!
                  try {
                    renameSync(claimed, lockFile);
                  } catch {
                    rmSync(claimed, { force: true });
                  }
                } else {
                  rmSync(claimed, { force: true });
                }
              } catch {
                // Already removed or renamed by another waiter
              }
            }
          } else if (existsSync(lockFile)) {
            // 5-H6: Empty, truncated, or malformed lock file — reclaim dead legacy PID immediately,
            // or remove incomplete/corrupt file after bounded `corruptGraceMs` grace period!
            const raw = readFileSync(lockFile, 'utf8').trim();
            const pid = Number.parseInt(raw.split(/\s+/)[0] ?? '0', 10);
            const deadLegacy = pid > 0 && !isPidAlive(pid);
            const st = statSync(lockFile);
            const agedCorrupt = Date.now() - st.mtimeMs >= corruptGraceMs;
            if ((deadLegacy || agedCorrupt) && !readLeasePayload(lockFile)) {
              const claimed = `${lockFile}.stale-${ownerId}`;
              try {
                renameSync(lockFile, claimed);
                rmSync(claimed, { force: true });
              } catch {
                // Already cleaned
              }
            }
          }
        } catch {
          // Wait and check deadline
        } finally {
          if (acquiredReclaim) {
            try {
              rmSync(reclaimLockFile, { force: true });
            } catch {
              // Ignore
            }
          }
        }
      };

      tryReclaimStaleLock();

      if (Date.now() >= deadline) {
        throw new Error('Timed out waiting for GitHub credential lock.', { cause: err });
      }
      await abortableSleep(35, options.signal);
    }
  }

  const isLockStillOwned = (): boolean => {
    const current = readLeasePayload(lockFile);
    return Boolean(current && current.ownerId === ownerId);
  };

  // 5-H6: Renew lease atomically while `fn()` runs so slow network exchanges keep exclusive ownership!
  const renewIntervalMs = Math.max(50, Math.floor(leaseMs / 3));
  const renewTimer = options.disableAutoRenew
    ? null
    : setInterval(() => {
        try {
          if (isLockStillOwned()) {
            renewAtomically();
          }
        } catch {
          // Ignore transient renewal errors
        }
      }, renewIntervalMs);
  renewTimer?.unref();

  try {
    return await fn({ ownerId, isLockStillOwned });
  } finally {
    if (renewTimer) clearInterval(renewTimer);
    try {
      if (isLockStillOwned()) {
        rmSync(lockFile, { force: true });
      }
    } catch {
      // Ignore cleanup errors
    }
  }
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new Error('Device sign-in cancelled.'));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Device sign-in cancelled.'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function startDeviceFlow(
  config: GitHubHostConfig,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<DeviceCodeResponse> {
  if (!config.clientId) {
    throw new Error('Configure newview.github.clientId before signing in to GitHub.');
  }
  const issuedAt = Date.now();
  const url = `${config.webOrigin}/login/device/code`;
  let resp: Response;
  try {
    resp = await fetchImpl(url, {
      method: 'POST',
      redirect: 'error',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ client_id: config.clientId }).toString(),
      ...(signal ? { signal } : {}),
    });
  } catch (err) {
    if (isRedirectFailure(err)) {
      throw new Error(
        `Refusing HTTP redirect from GitHub host "${config.webOrigin}". Verify your configured GitHub host.`,
        { cause: err },
      );
    }
    throw err;
  }
  if (resp.status >= 300 && resp.status < 400) {
    throw new Error(`Refusing HTTP redirect (${resp.status}) from GitHub host "${config.webOrigin}".`);
  }
  if (!resp.ok) {
    throw new Error(`Device authorization request failed (${resp.status}).`);
  }
  let rawBody: Record<string, unknown>;
  try {
    rawBody = (await resp.json()) as Record<string, unknown>;
  } catch (err) {
    throw new Error('Device authorization response was not valid JSON.', { cause: err });
  }
  // R227: Surface OAuth error payloads returned with HTTP 200 BEFORE validating verification_uri!
  if (typeof rawBody?.error === 'string' && rawBody.error.length > 0) {
    const desc = typeof rawBody.error_description === 'string' && rawBody.error_description.trim()
      ? ` (${rawBody.error_description.trim()})`
      : '';
    throw new Error(`Device authorization failed: ${rawBody.error}${desc}`);
  }
  const deviceCode = typeof rawBody?.device_code === 'string' ? rawBody.device_code.trim() : '';
  const userCode = typeof rawBody?.user_code === 'string' ? rawBody.user_code.trim() : '';
  const verificationUri = typeof rawBody?.verification_uri === 'string' ? rawBody.verification_uri.trim() : '';
  const expiresIn = typeof rawBody?.expires_in === 'number' && Number.isFinite(rawBody.expires_in) ? rawBody.expires_in : 0;
  const interval = typeof rawBody?.interval === 'number' && Number.isFinite(rawBody.interval) && rawBody.interval > 0 ? rawBody.interval : 5;
  if (!deviceCode || !userCode || !verificationUri || expiresIn <= 0) {
    throw new Error('Device authorization response was missing required fields (device_code, user_code, verification_uri, expires_in).');
  }
  assertUrlMatchesHost(verificationUri, config.webOrigin);
  return {
    device_code: deviceCode,
    user_code: userCode,
    verification_uri: verificationUri,
    expires_in: expiresIn,
    interval,
    issuedAt,
  };
}

/**
 * Fetches the authenticated GitHub account identity (`id` and `login`) from the configured API origin (5-H5).
 */
export async function fetchAuthenticatedUser(
  config: GitHubHostConfig,
  accessToken: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<{ accountId: string; login: string }> {
  let resp: Response;
  try {
    resp = await fetchImpl(`${config.apiOrigin}/user`, {
      method: 'GET',
      redirect: 'error',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${accessToken}`,
        'User-Agent': 'Newview-VSCode',
      },
      ...(signal ? { signal } : {}),
    });
  } catch (err) {
    if (isRedirectFailure(err)) {
      throw new Error(`Refusing HTTP redirect from GitHub API host "${config.apiOrigin}".`, { cause: err });
    }
    throw err;
  }
  if (resp.status >= 300 && resp.status < 400) {
    throw new Error(`Refusing HTTP redirect (${resp.status}) from GitHub API host "${config.apiOrigin}".`);
  }
  if (!resp.ok) {
    throw new Error(`Failed to fetch authenticated GitHub user identity (${resp.status}).`);
  }
  let body: { id?: number | string; login?: string };
  try {
    body = (await resp.json()) as { id?: number | string; login?: string };
  } catch (err) {
    throw new Error('GitHub /user response was not valid JSON.', { cause: err });
  }
  if ((typeof body.id !== 'number' && typeof body.id !== 'string') || !body.login) {
    throw new Error('GitHub /user response did not include account id and login.');
  }
  return { accountId: String(body.id), login: body.login };
}

/**
 * Polls GitHub Device Flow token endpoint with interruptible sleep, fetch AbortSignal propagation,
 * post-response cancellation guard, issuance-anchored expiry, transient retry, and true `slow_down` backoff (5-H9, R227, R229).
 */
export async function pollDeviceToken(
  config: GitHubHostConfig,
  device: DeviceCodeResponse,
  options: {
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
    slowDownStepMs?: number;
    onPollIntervalMs?: (intervalMs: number) => void;
  } = {},
): Promise<{
  accessToken: string;
  accessTokenExpiresAt?: number;
  refreshToken?: string;
  refreshTokenExpiresAt?: number;
}> {
  const fetchImpl = options.fetchImpl ?? fetch;
  let intervalMs = Math.max(10, (device.interval || 5) * 1000);
  const slowDownStepMs = options.slowDownStepMs ?? 5000;
  // 5-H9: Start expiry clock at code issuance, not when polling starts!
  const expiresAt = (device.issuedAt ?? Date.now()) + device.expires_in * 1000;

  while (Date.now() < expiresAt) {
    if (options.signal?.aborted) throw new Error('Device sign-in cancelled.');
    options.onPollIntervalMs?.(intervalMs);

    const remaining = expiresAt - Date.now();
    if (remaining <= 0) break;
    await abortableSleep(Math.min(intervalMs, remaining), options.signal);
    if (options.signal?.aborted) throw new Error('Device sign-in cancelled.');
    if (Date.now() >= expiresAt) break;

    let resp: Response;
    try {
      resp = await fetchImpl(`${config.webOrigin}/login/oauth/access_token`, {
        method: 'POST',
        redirect: 'error',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          client_id: config.clientId,
          device_code: device.device_code,
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        }).toString(),
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (err) {
      if (options.signal?.aborted) throw new Error('Device sign-in cancelled.', { cause: err });
      if (isRedirectFailure(err)) {
        throw new Error(
          `Refusing HTTP redirect from GitHub host "${config.webOrigin}". Verify your configured GitHub host.`,
          { cause: err },
        );
      }
      // R227: Treat transient network errors as retryable until device code expires!
      continue;
    }

    if (resp.status >= 300 && resp.status < 400) {
      throw new Error(`Refusing HTTP redirect (${resp.status}) from GitHub host "${config.webOrigin}".`);
    }
    // R227: Treat transient 5xx / 429 responses as retryable until device code expires!
    if (resp.status >= 500 || resp.status === 429) {
      continue;
    }

    let body: Record<string, unknown>;
    try {
      body = (await resp.json()) as Record<string, unknown>;
    } catch (err) {
      if (options.signal?.aborted) throw new Error('Device sign-in cancelled.', { cause: err });
      // R227: Proxy/SSO non-JSON transient response — retry until expiresAt!
      continue;
    }
    // 5-H9: Re-check abort signal AFTER receiving response so cancelled sign-in NEVER persists tokens!
    if (options.signal?.aborted) throw new Error('Device sign-in cancelled.');

    if (typeof body.access_token === 'string') {
      const now = Date.now();
      return {
        accessToken: body.access_token,
        ...(typeof body.expires_in === 'number' ? { accessTokenExpiresAt: now + body.expires_in * 1000 } : {}),
        ...(typeof body.refresh_token === 'string' ? { refreshToken: body.refresh_token } : {}),
        ...(typeof body.refresh_token_expires_in === 'number'
          ? { refreshTokenExpiresAt: now + body.refresh_token_expires_in * 1000 }
          : {}),
      };
    }
    if (body.error === 'authorization_pending') continue;
    if (body.error === 'slow_down') {
      if (typeof body.interval === 'number' && body.interval > 0) {
        intervalMs = Math.max(intervalMs + slowDownStepMs, body.interval * 1000);
      } else {
        intervalMs += slowDownStepMs;
      }
      continue;
    }
    if (body.error === 'access_denied') throw new Error('Authorization denied by user.');
    if (body.error === 'expired_token') throw new Error('Device code expired.');
    throw new Error(`Device token exchange failed: ${String(body.error ?? resp.status)}`);
  }
  throw new Error('Device code expired before authorization completed.');
}

export interface StoredAccountSummary {
  accountId: string;
  login: string;
  storageKey: string;
}

/**
 * Serializes saving credentials AND updating the host/client account registry under ONE ordered
 * lifecycle lock (`regKey` -> `storageKey`) so overlapping sign-in/sign-out never diverge,
 * carrying `AbortSignal` across the lock wait and storage read right up to the commit point (5-H5, 5-H9).
 */
export async function saveAccountCredentials(options: {
  config: GitHubHostConfig;
  store: CredentialStore;
  credentials: Omit<StoredGitHubCredentials, 'generation'>;
  lockDir?: string;
  signal?: AbortSignal;
}): Promise<{ storageKey: string; credentials: StoredGitHubCredentials }> {
  if (options.signal?.aborted) {
    throw new Error('Device sign-in cancelled.');
  }
  const host = new URL(options.config.webOrigin).host;
  const storageKey = credentialStorageKey(
    host,
    options.config.clientId,
    options.credentials.accountId,
    options.config.apiOrigin,
  );
  const regKey = accountRegistryKey(host, options.config.apiOrigin, options.config.clientId);

  const saved = await withCredentialMutex(
    regKey,
    async () => {
      if (options.signal?.aborted) {
        throw new Error('Device sign-in cancelled.');
      }
      return withCredentialMutex(
        storageKey,
        async () => {
          if (options.signal?.aborted) {
            throw new Error('Device sign-in cancelled.');
          }
          const existingRaw = await options.store.get(storageKey);
          // 5-H9: Recheck abort immediately before committing to SecretStorage!
          if (options.signal?.aborted) {
            throw new Error('Device sign-in cancelled.');
          }
          let nextGen = 1;
          if (existingRaw) {
            try {
              const prev = JSON.parse(existingRaw) as StoredGitHubCredentials;
              if (typeof prev.generation === 'number') nextGen = prev.generation + 1;
            } catch {
              // Start at 1
            }
          }
          const record: StoredGitHubCredentials = {
            ...options.credentials,
            host,
            apiOrigin: options.config.apiOrigin,
            clientId: options.config.clientId,
            generation: nextGen,
          };
          const rawReg = await options.store.get(regKey);
          if (options.signal?.aborted) {
            throw new Error('Device sign-in cancelled.');
          }
          let list: StoredAccountSummary[] = [];
          if (rawReg) {
            try {
              const parsed = JSON.parse(rawReg) as StoredAccountSummary[];
              if (Array.isArray(parsed)) list = parsed;
            } catch {
              list = [];
            }
          }
          const filtered = list.filter(a => a.accountId !== record.accountId);
          filtered.unshift({ accountId: record.accountId, login: record.login, storageKey });
          await options.store.set(storageKey, JSON.stringify(record));
          await options.store.set(regKey, JSON.stringify(filtered));
          return record;
        },
        { lockDir: options.lockDir, signal: options.signal },
      );
    },
    { lockDir: options.lockDir, signal: options.signal },
  );

  return { storageKey, credentials: saved };
}

/**
 * Lists stored accounts for the configured host/API/client and reconciles any orphaned registry entries
 * whose underlying credential record no longer exists (5-H5).
 */
export async function listStoredAccounts(options: {
  config: GitHubHostConfig;
  store: CredentialStore;
  lockDir?: string;
}): Promise<StoredAccountSummary[]> {
  const host = new URL(options.config.webOrigin).host;
  const regKey = accountRegistryKey(host, options.config.apiOrigin, options.config.clientId);
  const raw = await options.store.get(regKey);
  if (!raw) return [];
  let parsed: StoredAccountSummary[];
  try {
    const val = JSON.parse(raw) as StoredAccountSummary[];
    if (!Array.isArray(val)) return [];
    parsed = val;
  } catch {
    return [];
  }

  // 5-H5: Verify every listed account still has a live credential record; self-heal ghost entries on restart!
  const live: StoredAccountSummary[] = [];
  let drifted = false;
  for (const entry of parsed) {
    if (!entry || typeof entry.storageKey !== 'string' || typeof entry.accountId !== 'string') {
      drifted = true;
      continue;
    }
    const credRaw = await options.store.get(entry.storageKey);
    if (!credRaw) {
      drifted = true;
      continue;
    }
    live.push(entry);
  }
  if (drifted) {
    try {
      await withCredentialMutex(
        regKey,
        async () => {
          const freshRaw = await options.store.get(regKey);
          if (!freshRaw) return;
          const freshList = JSON.parse(freshRaw) as StoredAccountSummary[];
          if (!Array.isArray(freshList)) return;
          const verified: StoredAccountSummary[] = [];
          for (const e of freshList) {
            if (e?.storageKey && (await options.store.get(e.storageKey))) {
              verified.push(e);
            }
          }
          if (verified.length === 0) {
            await options.store.delete(regKey);
          } else {
            await options.store.set(regKey, JSON.stringify(verified));
          }
        },
        { lockDir: options.lockDir },
      );
    } catch {
      // Best-effort reconciliation; still return verified live accounts
    }
  }
  return live;
}

/**
 * Serializes signing out a specific account across BOTH registry and credential storage under ONE
 * ordered lifecycle lock (`regKey` -> `storageKey`) so account selection and credentials never diverge (5-H5).
 */
export async function deleteAccountCredentials(options: {
  config: GitHubHostConfig;
  store: CredentialStore;
  accountId: string;
  lockDir?: string;
}): Promise<void> {
  const host = new URL(options.config.webOrigin).host;
  const storageKey = credentialStorageKey(
    host,
    options.config.clientId,
    options.accountId,
    options.config.apiOrigin,
  );
  const regKey = accountRegistryKey(host, options.config.apiOrigin, options.config.clientId);

  await withCredentialMutex(
    regKey,
    async () => {
      await withCredentialMutex(
        storageKey,
        async () => {
          // Remove from registry first so a crash before credential deletion never leaves a selectable ghost,
          // then delete the credential record while both locks are held.
          const raw = await options.store.get(regKey);
          if (raw) {
            try {
              const list = (JSON.parse(raw) as StoredAccountSummary[]).filter(
                a => a.accountId !== options.accountId,
              );
              if (list.length === 0) {
                await options.store.delete(regKey);
              } else {
                await options.store.set(regKey, JSON.stringify(list));
              }
            } catch {
              await options.store.delete(regKey);
            }
          }
          await options.store.delete(storageKey);
        },
        { lockDir: options.lockDir },
      );
    },
    { lockDir: options.lockDir },
  );
}

/**
 * Serialized rotating-refresh exchange under the renewable interprocess mutex (5-H5, 5-H6).
 * Only ONE remote exchange executes when multiple windows see an expiring access token concurrently,
 * and a paused process whose lease was reclaimed is fenced by BOTH lock ownership AND generation check
 * so it can NEVER overwrite a newer credential generation.
 */
export async function ensureFreshAccessToken(options: {
  config: GitHubHostConfig;
  store: CredentialStore;
  storageKey: string;
  lockDir?: string;
  skewMs?: number;
  leaseMs?: number;
  refreshTimeoutMs?: number;
  signal?: AbortSignal;
  disableAutoRenew?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<
  | { ok: true; credentials: StoredGitHubCredentials }
  | { ok: false; reauthRequired: true; transient?: false; reason: string }
  | { ok: false; reauthRequired: false; transient: true; reason: string }
> {
  const skewMs = options.skewMs ?? 60_000;
  const refreshTimeoutMs = options.refreshTimeoutMs ?? 20_000;
  const fetchImpl = options.fetchImpl ?? fetch;

  return withCredentialMutex(
    options.storageKey,
    async lease => {
      const raw = await options.store.get(options.storageKey);
      if (!raw) {
        return { ok: false as const, reauthRequired: true as const, reason: 'Not signed in.' };
      }
      const creds = JSON.parse(raw) as StoredGitHubCredentials;
      const now = Date.now();
      if (!creds.accessTokenExpiresAt || creds.accessTokenExpiresAt - now > skewMs) {
        return { ok: true as const, credentials: creds };
      }
      if (!creds.refreshToken) {
        return { ok: false as const, reauthRequired: true as const, reason: 'Access token expired and no refresh token is stored.' };
      }

      // R228 & R229: Bound refresh POST with AbortSignal.timeout + redirect:'error' so stalled
      // hosts release the mutex promptly and redirects never exfiltrate refresh tokens!
      const timeoutSignal = AbortSignal.timeout(refreshTimeoutMs);
      const effectiveSignal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;

      let resp: Response;
      try {
        resp = await fetchImpl(`${options.config.webOrigin}/login/oauth/access_token`, {
          method: 'POST',
          redirect: 'error',
          signal: effectiveSignal,
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({
            client_id: options.config.clientId,
            grant_type: 'refresh_token',
            refresh_token: creds.refreshToken,
          }).toString(),
        });
      } catch (err) {
        if (isRedirectFailure(err)) {
          return {
            ok: false as const,
            reauthRequired: false as const,
            transient: true as const,
            reason: `Refusing HTTP redirect from GitHub host "${options.config.webOrigin}". Verify host configuration.`,
          };
        }
        const isTimeout = (err as { name?: string })?.name === 'TimeoutError' || timeoutSignal.aborted;
        return {
          ok: false as const,
          reauthRequired: false as const,
          transient: true as const,
          reason: isTimeout
            ? `Token refresh timed out after ${Math.round(refreshTimeoutMs / 1000)}s. Retry shortly.`
            : `Transient network error during token refresh: ${(err as Error).message}`,
        };
      }

      if (resp.status >= 300 && resp.status < 400) {
        return {
          ok: false as const,
          reauthRequired: false as const,
          transient: true as const,
          reason: `Refusing HTTP redirect (${resp.status}) from GitHub host "${options.config.webOrigin}".`,
        };
      }
      if (resp.status >= 500 || resp.status === 429) {
        return {
          ok: false as const,
          reauthRequired: false as const,
          transient: true as const,
          reason: `GitHub token endpoint returned transient HTTP ${resp.status}. Retry shortly.`,
        };
      }

      let body: Record<string, unknown>;
      try {
        body = (await resp.json()) as Record<string, unknown>;
      } catch {
        return {
          ok: false as const,
          reauthRequired: false as const,
          transient: true as const,
          reason: `GitHub token endpoint returned non-JSON response (HTTP ${resp.status}). Retry shortly.`,
        };
      }

      if (typeof body.access_token !== 'string') {
        const reread = await options.store.get(options.storageKey);
        if (reread) {
          const latest = JSON.parse(reread) as StoredGitHubCredentials;
          if (latest.generation > creds.generation) {
            return { ok: true as const, credentials: latest };
          }
        }
        const oauthErr = typeof body.error === 'string' ? body.error : '';
        const definitiveOAuthErrors = new Set([
          'bad_refresh_token',
          'invalid_grant',
          'incorrect_client_credentials',
          'unauthorized_client',
          'access_denied',
          'expired_token',
          'unverified_user_email',
        ]);
        const isDefinitive =
          definitiveOAuthErrors.has(oauthErr) ||
          (resp.status >= 400 && resp.status < 500 && resp.status !== 429);
        if (!isDefinitive) {
          return {
            ok: false as const,
            reauthRequired: false as const,
            transient: true as const,
            reason: `Transient token refresh error (${String(body.error ?? resp.status)}). Retry shortly.`,
          };
        }
        return {
          ok: false as const,
          reauthRequired: true as const,
          reason: `Token refresh rejected (${String(body.error ?? resp.status)}). Sign in again.`,
        };
      }

      // 5-H5 & 5-H6: Fence credential write by BOTH current lock ownership AND stored generation!
      const stillPresent = await options.store.get(options.storageKey);
      if (!stillPresent) {
        return { ok: false as const, reauthRequired: true as const, reason: 'Account was signed out during token refresh.' };
      }
      const latestStored = JSON.parse(stillPresent) as StoredGitHubCredentials;
      if (latestStored.generation > creds.generation) {
        // Another owner already rotated credentials (e.g. after this process was suspended); NEVER overwrite!
        return { ok: true as const, credentials: latestStored };
      }
      if (!lease.isLockStillOwned()) {
        // Lock was reclaimed while paused and no newer generation was observed yet; refuse unowned write!
        return {
          ok: false as const,
          reauthRequired: true as const,
          reason: 'Credential lock ownership expired during refresh; retry or sign in again.',
        };
      }

      const updated: StoredGitHubCredentials = {
        ...creds,
        accessToken: body.access_token,
        ...(typeof body.expires_in === 'number' ? { accessTokenExpiresAt: Date.now() + body.expires_in * 1000 } : {}),
        ...(typeof body.refresh_token === 'string' ? { refreshToken: body.refresh_token } : {}),
        ...(typeof body.refresh_token_expires_in === 'number'
          ? { refreshTokenExpiresAt: Date.now() + body.refresh_token_expires_in * 1000 }
          : {}),
        generation: creds.generation + 1,
      };
      await options.store.set(options.storageKey, JSON.stringify(updated));
      return { ok: true as const, credentials: updated };
    },
    { lockDir: options.lockDir, leaseMs: options.leaseMs, disableAutoRenew: options.disableAutoRenew },
  );
}
