import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { stringifyCompactYaml } from '@newview/core';
import { resolveCommit, selectFromGit } from '@newview/git';
import {
  assertUrlMatchesHost,
  buildMergeQueueManifestFromEntries,
  buildProviderReviewUrl,
  credentialStorageKey,
  deleteAccountCredentials,
  deriveWebUrlFromRemote,
  discoverMergeQueueManifest,
  ensureFreshAccessToken,
  extractManagedSectionFromBody,
  fetchAuthenticatedUser,
  findOpenPullRequest,
  listHeadCheckRuns,
  listStoredAccounts,
  mergeManagedPrBody,
  NEWVIEW_MARKER_BEGIN,
  NEWVIEW_MARKER_END,
  normalizeGitHubOrigins,
  parseGitHubRemote,
  pollDeviceToken,
  renderValidatedManagedPreview,
  resolveProviderReviewUrl,
  sanitizeRemoteForDiagnostic,
  saveAccountCredentials,
  startDeviceFlow,
  validateCheckRunDetailsUrl,
  withCredentialMutex,
} from '../dist/index.js';

test('normalizeGitHubOrigins auto-derives GHES API origin, rejects mismatches, and enforces host isolation (5-H4)', () => {
  const ghesAuto = normalizeGitHubOrigins({
    webOrigin: 'https://git.internal.example/',
    clientId: 'Iv1.abc',
  });
  assert.equal(ghesAuto.webOrigin, 'https://git.internal.example');
  assert.equal(ghesAuto.apiOrigin, 'https://git.internal.example/api/v3');

  // Mismatched GHES webOrigin + github.com apiOrigin MUST be rejected!
  assert.throws(
    () =>
      normalizeGitHubOrigins({
        webOrigin: 'https://git.internal.example',
        apiOrigin: 'https://api.github.com',
        clientId: 'Iv1.abc',
      }),
    /Mismatched GitHub origins/i,
  );

  // Storage key binds BOTH web host AND apiOrigin
  const k1 = credentialStorageKey('git.internal.example', 'Iv1', '42', 'https://git.internal.example/api/v3');
  const k2 = credentialStorageKey('git.internal.example', 'Iv1', '42', 'https://git.internal.example/custom/api');
  assert.notEqual(k1, k2);

  assert.throws(() => normalizeGitHubOrigins({ webOrigin: 'http://insecure.example' }), /HTTPS/);
  assert.throws(() => assertUrlMatchesHost('https://evil.example/pr/1', ghesAuto.webOrigin), /outside configured host/);
  assert.equal(
    assertUrlMatchesHost('https://git.internal.example/org/repo/pull/5', ghesAuto.webOrigin),
    'https://git.internal.example/org/repo/pull/5',
  );
  assert.deepEqual(parseGitHubRemote('git@git.internal.example:org/app.git', ghesAuto.webOrigin), {
    host: 'git.internal.example',
    owner: 'org',
    repo: 'app',
  });
  assert.equal(parseGitHubRemote('https://github.com/org/app.git', ghesAuto.webOrigin), null);
});

test('multi-account isolation and sign-out during slow refresh never overwrite or resurrect deleted accounts (5-H5)', async t => {
  const lockDir = mkdtempSync(join(tmpdir(), 'newview-gh-multi-'));
  t.after(() => rmSync(lockDir, { recursive: true, force: true }));

  const memory = new Map();
  const store = {
    async get(k) { return memory.get(k); },
    async set(k, v) { memory.set(k, v); },
    async delete(k) { memory.delete(k); },
  };
  const config = normalizeGitHubOrigins({ clientId: 'Iv1.app' });

  const userA = await fetchAuthenticatedUser(config, 'tokA', async () => ({
    ok: true,
    status: 200,
    async json() { return { id: 101, login: 'alice' }; },
  }));
  const userB = await fetchAuthenticatedUser(config, 'tokB', async () => ({
    ok: true,
    status: 200,
    async json() { return { id: 202, login: 'bob' }; },
  }));

  const savedA = await saveAccountCredentials({
    config,
    store,
    lockDir,
    credentials: {
      host: 'github.com',
      apiOrigin: config.apiOrigin,
      clientId: config.clientId,
      accountId: userA.accountId,
      login: userA.login,
      accessToken: 'ghu_a_exp',
      accessTokenExpiresAt: Date.now() - 10_000,
      refreshToken: 'ghr_a1',
    },
  });
  const savedB = await saveAccountCredentials({
    config,
    store,
    lockDir,
    credentials: {
      host: 'github.com',
      apiOrigin: config.apiOrigin,
      clientId: config.clientId,
      accountId: userB.accountId,
      login: userB.login,
      accessToken: 'ghu_b_valid',
      accessTokenExpiresAt: Date.now() + 3_600_000,
    },
  });

  // Both accounts coexist cleanly!
  const list1 = await listStoredAccounts({ config, store });
  assert.deepEqual(list1.map(a => a.login).sort(), ['alice', 'bob']);

  // Signing out alice while her refresh is pending serializes cleanly via mutex; bob stays intact!
  const refreshPromise = ensureFreshAccessToken({
    config,
    store,
    storageKey: savedA.storageKey,
    lockDir,
    fetchImpl: async () => {
      await new Promise(r => setTimeout(r, 80));
      return {
        ok: true,
        status: 200,
        async json() { return { access_token: 'ghu_a_new', expires_in: 3600, refresh_token: 'ghr_a2' }; },
      };
    },
  });
  await new Promise(r => setTimeout(r, 20));
  const signOutPromise = deleteAccountCredentials({ config, store, accountId: userA.accountId, lockDir });
  await Promise.all([refreshPromise, signOutPromise]);

  // After sign-out completes, alice is gone while bob remains untouched
  assert.equal(await store.get(savedA.storageKey), undefined);
  assert.ok(await store.get(savedB.storageKey));
  const list2 = await listStoredAccounts({ config, store });
  assert.deepEqual(list2.map(a => a.login), ['bob']);
});

test('renewable lease mutex survives slow refresh exceeding leaseMs, reclaims dead-PID crash locks, and fails immediately on non-EEXIST errors (5-H6, 5-H7)', async t => {
  const lockDir = mkdtempSync(join(tmpdir(), 'newview-gh-lease-'));
  t.after(() => rmSync(lockDir, { recursive: true, force: true }));

  const memory = new Map();
  const key = 'newview.github.github.com.Iv1.user1';
  memory.set(
    key,
    JSON.stringify({
      host: 'github.com',
      apiOrigin: 'https://api.github.com',
      clientId: 'Iv1',
      accountId: 'user1',
      login: 'aKnaupp',
      accessToken: 'ghu_expired',
      accessTokenExpiresAt: Date.now() - 10_000,
      refreshToken: 'ghr_gen1',
      generation: 1,
    }),
  );
  const store = {
    async get(k) { return memory.get(k); },
    async set(k, v) { memory.set(k, v); },
    async delete(k) { memory.delete(k); },
  };

  // 5-H6: Slow refresh (350ms) exceeds leaseMs (120ms), yet heartbeat renews lease so second waiter NEVER steals it!
  let remoteCalls = 0;
  const mockFetch = async () => {
    remoteCalls++;
    await new Promise(r => setTimeout(r, 350));
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          access_token: 'ghu_fresh_gen2',
          expires_in: 3600,
          refresh_token: 'ghr_gen2',
          refresh_token_expires_in: 86400,
        };
      },
    };
  };

  const config = normalizeGitHubOrigins({ clientId: 'Iv1' });
  const [r1, r2] = await Promise.all([
    ensureFreshAccessToken({ config, store, storageKey: key, lockDir, leaseMs: 120, fetchImpl: mockFetch }),
    new Promise(r => setTimeout(r, 180)).then(() =>
      ensureFreshAccessToken({ config, store, storageKey: key, lockDir, leaseMs: 120, fetchImpl: mockFetch }),
    ),
  ]);
  assert.equal(remoteCalls, 1, 'Renewable lease must keep lock alive during slow refresh');
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r2.credentials.generation, 2);

  // 5-H6 crash/restart: Dead-PID stale lock is reclaimed promptly!
  const deadKey = 'dead-crash-key';
  const deadLockFile = join(lockDir, 'dead-crash-key.lock');
  writeFileSync(
    deadLockFile,
    JSON.stringify({ ownerId: 'crashed-owner', pid: 999_999, leaseExpiresAt: Date.now() - 10_000 }),
    'utf8',
  );
  const acquired = await withCredentialMutex(deadKey, async () => 'reclaimed', { lockDir, leaseMs: 200 });
  assert.equal(acquired, 'reclaimed');

  // 5-H6 cross-process mutex contention via child Node process holding lease
  const childKey = 'cross-proc-key';
  const distUrl = new URL('../dist/index.js', import.meta.url).href;
  const childProc = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { withCredentialMutex } from ${JSON.stringify(distUrl)};
       await withCredentialMutex(${JSON.stringify(childKey)}, async () => {
         process.stdout.write('CHILD_HELD\\n');
         await new Promise(r => setTimeout(r, 320));
       }, { lockDir: ${JSON.stringify(lockDir)}, leaseMs: 120 });`,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  await new Promise((resolve, reject) => {
    let out = '';
    childProc.stdout.on('data', chunk => {
      out += chunk.toString('utf8');
      if (out.includes('CHILD_HELD')) resolve();
    });
    childProc.once('error', reject);
    childProc.once('exit', code => {
      if (!out.includes('CHILD_HELD')) reject(new Error(`Child exited (${code}) before acquiring mutex`));
    });
  });
  const childExit = new Promise((resolve, reject) => {
    childProc.once('exit', code => (code === 0 ? resolve() : reject(new Error(`Child exited with ${code}`))));
  });
  const tStart = Date.now();
  const parentRes = await withCredentialMutex(childKey, async () => 'parent-after-child', {
    lockDir,
    leaseMs: 120,
    timeoutMs: 5000,
  });
  const waitedMs = Date.now() - tStart;
  await childExit;
  assert.equal(parentRes, 'parent-after-child');
  assert.ok(waitedMs >= 150, `Parent should have waited for cross-process child lease (waited ${waitedMs}ms)`);

  // 5-H7: Non-EEXIST filesystem error (lockDir is actually a regular file!) fails immediately without timeout wait!
  const fileAsDir = join(lockDir, 'not-a-dir');
  writeFileSync(fileAsDir, 'regular file');
  const errStart = Date.now();
  await assert.rejects(
    () => withCredentialMutex('err-key', async () => 'never', { lockDir: fileAsDir, timeoutMs: 5000 }),
    /EEXIST|ENOTDIR|ENOENT|EPERM|EISDIR/i,
  );
  assert.ok(Date.now() - errStart < 1000, 'Non-contention filesystem error must fail immediately');
});

test('Device Flow honors real slow_down increment, issuance-anchored expiry, and post-response abort safety (5-H9)', async () => {
  const config = normalizeGitHubOrigins({ clientId: 'Iv1.test' });
  let step = 0;
  const intervals = [];
  const mockFetch = async url => {
    if (url.endsWith('/login/device/code')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            device_code: 'dc1',
            user_code: 'ABCD-1234',
            verification_uri: 'https://github.com/login/device',
            expires_in: 60,
            interval: 0.01,
          };
        },
      };
    }
    step++;
    if (step === 1) {
      return { ok: true, status: 200, async json() { return { error: 'slow_down' }; } };
    }
    return { ok: true, status: 200, async json() { return { access_token: 'ghu_ok', expires_in: 3600 }; } };
  };

  const device = await startDeviceFlow(config, mockFetch);
  assert.equal(device.user_code, 'ABCD-1234');
  assert.equal(typeof device.issuedAt, 'number');
  const tok = await pollDeviceToken(
    config,
    { ...device, interval: 0.01 },
    { fetchImpl: mockFetch, slowDownStepMs: 30, onPollIntervalMs: ms => intervals.push(ms) },
  );
  assert.equal(tok.accessToken, 'ghu_ok');
  assert.ok(intervals.length >= 2 && intervals[1] > intervals[0], `Expected slow_down to increase interval: ${intervals}`);

  // Issuance-anchored expiry rejects already-expired device code without waiting!
  await assert.rejects(
    () =>
      pollDeviceToken(
        config,
        { device_code: 'dc-exp', user_code: 'XXXX', verification_uri: 'https://github.com/login/device', expires_in: 1, interval: 0.01, issuedAt: Date.now() - 5000 },
        { fetchImpl: mockFetch },
      ),
    /expired/i,
  );

  // Cancellation during an in-flight successful HTTP response MUST reject and NEVER return a token!
  const ac = new AbortController();
  await assert.rejects(
    () =>
      pollDeviceToken(
        config,
        { device_code: 'dc-abort', user_code: 'YYYY', verification_uri: 'https://github.com/login/device', expires_in: 60, interval: 0.01, issuedAt: Date.now() },
        {
          signal: ac.signal,
          fetchImpl: async () => {
            ac.abort();
            return { ok: true, status: 200, async json() { return { access_token: 'ghu_should_not_persist', expires_in: 3600 }; } };
          },
        },
      ),
    /cancelled/i,
  );
});

test('mergeManagedPrBody is byte-exact on trailing hard-breaks & CRLF and preview rejects reserved markers (5-H8)', () => {
  // Trailing Markdown hard-break spaces + blank CRLF lines MUST stay an exact prefix on append!
  const humanHardBreakCrlf = 'Line with hard break  \r\n\r\n';
  const appended = mergeManagedPrBody(humanHardBreakCrlf, 'Walkthrough summary v1');
  assert.equal(appended.ok, true);
  assert.equal(appended.mode, 'append');
  assert.equal(appended.body.startsWith(humanHardBreakCrlf), true, 'Appended body must keep existingBody byte-identical as prefix');
  assert.ok(appended.body.includes(`${NEWVIEW_MARKER_BEGIN}\r\nWalkthrough summary v1\r\n${NEWVIEW_MARKER_END}\r\n`));

  // CRLF replacement MUST preserve CRLF after end marker and exact suffix bytes!
  const existingCrlf = `Before  \r\n${NEWVIEW_MARKER_BEGIN}\r\nOld\r\n${NEWVIEW_MARKER_END}\r\nAfter suffix  \r\n`;
  const replaced = mergeManagedPrBody(existingCrlf, 'Updated v2');
  assert.equal(replaced.ok, true);
  assert.equal(replaced.mode, 'replace');
  assert.equal(
    replaced.body,
    `Before  \r\n${NEWVIEW_MARKER_BEGIN}\r\nUpdated v2\r\n${NEWVIEW_MARKER_END}\r\nAfter suffix  \r\n`,
  );

  // Reject duplicate markers and literal marker lines inside guide preview!
  const malformed = `${NEWVIEW_MARKER_BEGIN}\nA\n${NEWVIEW_MARKER_END}\n${NEWVIEW_MARKER_BEGIN}\nB\n${NEWVIEW_MARKER_END}`;
  assert.equal(mergeManagedPrBody(malformed, 'X').ok, false);
  assert.equal(mergeManagedPrBody('', `bad\n${NEWVIEW_MARKER_END}\nline`).ok, false);

  const badPreview = renderValidatedManagedPreview(
    {
      schemaVersion: 1,
      id: 'bad',
      changeId: 'bad',
      repo: 'app',
      title: 'Bad guide',
      purpose: `Contains marker:\n${NEWVIEW_MARKER_END}\ninside prose`,
      comparison: { base: 'main' },
      steps: [{ id: 's1', title: 'Step 1' }],
    },
    '.newview/reviews/bad.newview.yaml',
  );
  assert.equal(badPreview.ok, false);
});

test('listHeadCheckRuns paginates past 50 checks and catches page-2 failures with explicit scopeNote (5-H10)', async () => {
  const config = normalizeGitHubOrigins({ clientId: 'Iv1' });
  const mockFetch = async url => {
    const u = new URL(url);
    const page = Number(u.searchParams.get('page') ?? '1');
    const runs =
      page === 1
        ? Array.from({ length: 50 }, (_, i) => ({
            name: `check-${i + 1}`,
            status: 'completed',
            conclusion: 'success',
          }))
        : [{ name: 'check-51-lint', status: 'completed', conclusion: 'failure', details_url: 'https://github.com/org/repo/runs/51' }];
    return new Response(JSON.stringify({ total_count: 51, check_runs: runs }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  const res = await listHeadCheckRuns(
    config,
    'tok',
    { owner: 'org', repo: 'repo', ref: 'a'.repeat(40), perPage: 50 },
    mockFetch,
  );
  assert.equal(res.available, true);
  assert.equal(res.complete, true);
  assert.equal(res.totalCount, 51);
  assert.equal(res.scopeNote, 'check-runs-only');
  assert.equal(res.checks.length, 51);
  assert.equal(res.checks[50].name, 'check-51-lint');
  assert.equal(res.checks[50].conclusion, 'failure');
});

test('merge-queue builder rejects disconnected synthetic chains, retries inconsistent snapshots, and resolves provider links (5-H3, 5-H11)', async () => {
  // Valid contiguous chain anchored to eventBaseSha -> eventHeadSha
  const manifest = buildMergeQueueManifestFromEntries({
    repoAlias: 'newview',
    eventBaseSha: '0'.repeat(40),
    eventHeadSha: 'b'.repeat(40),
    entries: [
      { position: 1, baseCommit: { oid: '0'.repeat(40) }, headCommit: { oid: 'a'.repeat(40) }, pullRequest: { number: 10, baseRefOid: '1'.repeat(40), headRefOid: '2'.repeat(40) } },
      { position: 2, baseCommit: { oid: 'a'.repeat(40) }, headCommit: { oid: 'b'.repeat(40) }, pullRequest: { number: 11, baseRefOid: '3'.repeat(40), headRefOid: '4'.repeat(40) } },
      { position: 3, baseCommit: { oid: 'b'.repeat(40) }, headCommit: { oid: 'c'.repeat(40) }, pullRequest: { number: 12, baseRefOid: '5'.repeat(40), headRefOid: '6'.repeat(40) } },
    ],
    resolveGuideIdForPr: (_b, h) => (h === '2'.repeat(40) ? 'pr-10' : 'pr-11'),
  });
  assert.equal(manifest.participants.length, 2);
  assert.equal(manifest.participants[0].number, 10);
  assert.equal(manifest.participants[1].guide, 'pr-11');

  // 5-H3: Disconnected synthetic chain (PR 11's baseCommit does NOT match PR 10's headCommit!) MUST fail!
  assert.throws(
    () =>
      buildMergeQueueManifestFromEntries({
        repoAlias: 'newview',
        eventBaseSha: '0'.repeat(40),
        eventHeadSha: 'b'.repeat(40),
        entries: [
          { position: 1, baseCommit: { oid: '0'.repeat(40) }, headCommit: { oid: 'a'.repeat(40) }, pullRequest: { number: 10, baseRefOid: '1'.repeat(40), headRefOid: '2'.repeat(40) } },
          { position: 2, baseCommit: { oid: 'f'.repeat(40) }, headCommit: { oid: 'b'.repeat(40) }, pullRequest: { number: 11, baseRefOid: '3'.repeat(40), headRefOid: '4'.repeat(40) } },
        ],
        resolveGuideIdForPr: () => 'g',
      }),
    /synthetic|base|chain/i,
  );

  // 5-H3: Retry inconsistent snapshot across discovery attempts
  let attempt = 0;
  const config = normalizeGitHubOrigins({ clientId: 'Iv1' });
  const discovered = await discoverMergeQueueManifest({
    config,
    token: 'tok',
    owner: 'org',
    repo: 'newview',
    branch: 'main',
    repoAlias: 'newview',
    eventBaseSha: '0'.repeat(40),
    eventHeadSha: 'a'.repeat(40),
    maxSnapshotAttempts: 3,
    retryDelayMs: 5,
    resolveGuideIdForPr: () => 'pr-10',
    fetchImpl: async () => {
      attempt++;
      const entries =
        attempt === 1
          ? [{ position: 1, baseCommit: { oid: 'e'.repeat(40) }, headCommit: { oid: 'a'.repeat(40) }, pullRequest: { number: 10, baseRefOid: '1'.repeat(40), headRefOid: '2'.repeat(40) } }]
          : [{ position: 1, baseCommit: { oid: '0'.repeat(40) }, headCommit: { oid: 'a'.repeat(40) }, pullRequest: { number: 10, baseRefOid: '1'.repeat(40), headRefOid: '2'.repeat(40) } }];
      return new Response(
        JSON.stringify({
          data: {
            repository: {
              mergeQueue: {
                entries: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: entries },
              },
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });
  assert.equal(attempt, 2);
  assert.equal(discovered.participants.length, 1);

  // 5-H11: Provider deep link resolution
  assert.equal(buildProviderReviewUrl('github', 'https://github.com/aKnaupp/Newview-OSS', 5), 'https://github.com/aKnaupp/Newview-OSS/pull/5');
  assert.equal(buildProviderReviewUrl('gitlab', 'https://gitlab.example/org/app', 7), 'https://gitlab.example/org/app/-/merge_requests/7');
  assert.equal(buildProviderReviewUrl('azure-devops', 'https://dev.azure.com/org/proj/_git/app', 9), 'https://dev.azure.com/org/proj/_git/app/pullrequest/9');
  assert.equal(
    resolveProviderReviewUrl({ reviewNumber: 7, identity: { provider: 'gitlab', webUrl: 'https://gitlab.example/org/app' } }),
    'https://gitlab.example/org/app/-/merge_requests/7',
  );
  assert.equal(
    resolveProviderReviewUrl({ explicitUrl: 'https://custom.example/r/1', reviewNumber: 7, identity: { provider: 'gitlab', webUrl: 'https://gitlab.example/org/app' } }),
    'https://custom.example/r/1',
  );
});

test('Round 2 PR #5 GitHub: separate private API opt-in (5-H4), paused-owner fencing & empty lock recovery (5-H6), ghost account reconciliation (5-H5), storage-wait abort (5-H9), lone-CR marker (5-H8), sanitized remotes & check URL validation', async t => {
  const lockDir = mkdtempSync(join(tmpdir(), 'newview-gh-r2-'));
  t.after(() => rmSync(lockDir, { recursive: true, force: true }));

  // 5-H4: Separate private REST origin is REJECTED unless allowSeparateApiOrigin is explicitly enabled!
  assert.throws(
    () =>
      normalizeGitHubOrigins({
        webOrigin: 'https://git.corp.example',
        apiOrigin: 'https://api-other.corp.example/v3',
        clientId: 'Iv1.ent',
      }),
    /allowSeparateApiOrigin/i,
  );
  const optedIn = normalizeGitHubOrigins({
    webOrigin: 'https://git.corp.example',
    apiOrigin: 'https://api-other.corp.example/v3',
    clientId: 'Iv1.ent',
    allowSeparateApiOrigin: true,
  });
  assert.equal(optedIn.hasSeparateApiOrigin, true);
  assert.equal(optedIn.apiOrigin, 'https://api-other.corp.example/v3');

  // 5-H8: Lone carriage return reserved marker in generated prose MUST be rejected!
  const loneCr = mergeManagedPrBody('', `Intro\r${NEWVIEW_MARKER_END}\rOutro`);
  assert.equal(loneCr.ok, false);
  assert.equal(loneCr.code, 'pr.reserved-marker-in-generated');

  // Extract managed section from edited preview buffer
  const extracted = extractManagedSectionFromBody(`Human intro\n${NEWVIEW_MARKER_BEGIN}\nEdited summary\n${NEWVIEW_MARKER_END}\nHuman tail`);
  assert.equal(extracted.ok, true);
  assert.equal(extracted.managedSection, 'Edited summary');

  // Sanitized remote diagnostic NEVER leaks credentials!
  const leakedUrl = 'https://alice:ghp_supersecret123@other.example/team/repo.git';
  const sanitized = sanitizeRemoteForDiagnostic(leakedUrl);
  assert.ok(!sanitized.includes('ghp_supersecret123') && !sanitized.includes('alice'));
  assert.equal(sanitized, 'other.example/team/repo');
  assert.equal(sanitizeRemoteForDiagnostic('not a valid remote'), '<unparseable remote>');

  // Check-run details_url validation rejects non-HTTPS and flags external HTTPS hosts
  const pubCfg = normalizeGitHubOrigins({ clientId: 'Iv1.pub' });
  assert.equal(validateCheckRunDetailsUrl('javascript:alert(1)', pubCfg).ok, false);
  assert.equal(validateCheckRunDetailsUrl('http://github.com/org/repo/runs/1', pubCfg).ok, false);
  assert.equal(validateCheckRunDetailsUrl('https://user:pass@ci.example/run/1', pubCfg).ok, false);
  const sameHost = validateCheckRunDetailsUrl('https://github.com/org/repo/runs/1', pubCfg);
  assert.equal(sameHost.ok, true);
  assert.equal(sameHost.sameHost, true);
  const extHost = validateCheckRunDetailsUrl('https://ci.partner.example/builds/9', pubCfg);
  assert.equal(extHost.ok, true);
  assert.equal(extHost.sameHost, false);
  assert.equal(extHost.origin, 'https://ci.partner.example');

  // 5-H6: Empty / truncated 0-byte lock file is reclaimed after corruptGraceMs!
  const emptyKey = 'empty-lock-key';
  const { createHash } = await import('node:crypto');
  const emptyLockFile = join(lockDir, `cred-${createHash('sha256').update(emptyKey).digest('hex').slice(0, 24)}.lock`);
  writeFileSync(emptyLockFile, '', 'utf8');
  const recovered = await withCredentialMutex(emptyKey, async () => 'recovered-empty', {
    lockDir,
    leaseMs: 120,
    corruptGraceMs: 40,
    timeoutMs: 2000,
  });
  assert.equal(recovered, 'recovered-empty');

  // 5-H6: Paused refresh owner (lease expired & reclaimed by owner 2 who advances generation to 2) MUST NOT overwrite gen 2!
  const mem = new Map();
  const store = {
    async get(k) { return mem.get(k); },
    async set(k, v) { mem.set(k, v); },
    async delete(k) { mem.delete(k); },
  };
  const credKey = credentialStorageKey('github.com', 'Iv1.pub', '42', pubCfg.apiOrigin);
  mem.set(
    credKey,
    JSON.stringify({
      host: 'github.com',
      apiOrigin: pubCfg.apiOrigin,
      clientId: 'Iv1.pub',
      accountId: '42',
      login: 'alice',
      accessToken: 'ghu_old',
      accessTokenExpiresAt: Date.now() - 10_000,
      refreshToken: 'ghr_1',
      generation: 1,
    }),
  );
  const pausedOwner = ensureFreshAccessToken({
    config: pubCfg,
    store,
    storageKey: credKey,
    lockDir,
    leaseMs: 80,
    disableAutoRenew: true, // Simulate suspended/paused event loop missing heartbeats!
    fetchImpl: async () => {
      await new Promise(r => setTimeout(r, 260));
      return {
        ok: true,
        status: 200,
        async json() { return { access_token: 'ghu_stale_paused', expires_in: 3600, refresh_token: 'ghr_stale' }; },
      };
    },
  });
  await new Promise(r => setTimeout(r, 120)); // Lease expired -> owner 2 reclaims and rotates to generation 2!
  const freshOwner = await ensureFreshAccessToken({
    config: pubCfg,
    store,
    storageKey: credKey,
    lockDir,
    leaseMs: 200,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async json() { return { access_token: 'ghu_winner_gen2', expires_in: 3600, refresh_token: 'ghr_gen2' }; },
    }),
  });
  const pausedResult = await pausedOwner;
  assert.equal(freshOwner.ok, true);
  assert.equal(freshOwner.credentials.accessToken, 'ghu_winner_gen2');
  assert.equal(pausedResult.ok, true);
  assert.equal(pausedResult.credentials.accessToken, 'ghu_winner_gen2', 'Paused owner must return newer generation without overwriting');
  const storedAfter = JSON.parse(mem.get(credKey));
  assert.equal(storedAfter.accessToken, 'ghu_winner_gen2');
  assert.equal(storedAfter.generation, 2);

  // 5-H5: Ghost entry in registry (credential missing) is reconciled automatically by listStoredAccounts!
  await saveAccountCredentials({
    config: pubCfg,
    store,
    lockDir,
    credentials: { host: 'github.com', apiOrigin: pubCfg.apiOrigin, clientId: 'Iv1.pub', accountId: '99', login: 'ghost', accessToken: 'tok' },
  });
  const ghostKey = credentialStorageKey('github.com', 'Iv1.pub', '99', pubCfg.apiOrigin);
  mem.delete(ghostKey); // Simulate crash leaving ghost entry in registry
  const reconciled = await listStoredAccounts({ config: pubCfg, store, lockDir });
  assert.equal(reconciled.some(a => a.accountId === '99'), false, 'Ghost registry entry must be pruned');

  // 5-H9: Cancelling while waiting on delayed storage read inside saveAccountCredentials MUST NOT persist anything!
  const ac = new AbortController();
  const delayedStore = {
    async get(k) {
      await new Promise(r => setTimeout(r, 40));
      ac.abort();
      return mem.get(k);
    },
    async set(k, v) { mem.set(k, v); },
    async delete(k) { mem.delete(k); },
  };
  await assert.rejects(
    () =>
      saveAccountCredentials({
        config: pubCfg,
        store: delayedStore,
        lockDir,
        signal: ac.signal,
        credentials: { host: 'github.com', apiOrigin: pubCfg.apiOrigin, clientId: 'Iv1.pub', accountId: '555', login: 'aborted', accessToken: 'tok' },
      }),
    /cancelled/i,
  );
  assert.equal(mem.get(credentialStorageKey('github.com', 'Iv1.pub', '555', pubCfg.apiOrigin)), undefined);
});

test('Round 2 PR #5 merge-queue: real scripts/discover-merge-queue.mjs + CLI check on compatible & incompatible groups, deleted old guide, and live PR head drift rejection (5-H2, R2-REL-03)', async t => {
  const root = mkdtempSync(join(tmpdir(), 'newview-mq-r2-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repoDir = join(root, 'repo');
  mkdirSync(repoDir, { recursive: true });

  const gitRun = args =>
    execFileSync('git', args, {
      cwd: repoDir,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'MQ Test',
        GIT_AUTHOR_EMAIL: 'mq@example.invalid',
        GIT_COMMITTER_NAME: 'MQ Test',
        GIT_COMMITTER_EMAIL: 'mq@example.invalid',
      },
    }).trim();

  const writeFile = (rel, content) => {
    const full = join(repoDir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
  };

  gitRun(['init', '-b', 'main']);
  gitRun(['config', 'core.autocrlf', 'false']);
  writeFile(
    '.newview/config.yaml',
    stringifyCompactYaml({
      schemaVersion: 1,
      project: { id: 'mq-demo', repositories: { app: {} } },
      repository: { alias: 'app', guidesDir: '.newview/reviews' },
    }),
  );
  writeFile('src/a.ts', 'export const a = 1;\n');
  writeFile('src/b.ts', 'export const b = 1;\n');
  writeFile('.newview/reviews/old-guide.newview.yaml', 'schemaVersion: 1\nid: old\nchangeId: old\nrepo: app\ntitle: Old\npurpose: Old\ncomparison:\n  base: main\nentry: s1\nsteps:\n  - id: s1\n    title: Old\n');
  gitRun(['add', '.']);
  gitRun(['commit', '-m', 'base']);
  const commonBase = resolveCommit(repoDir, 'HEAD');

  // PR 1 branches off commonBase, changes src/a.ts + adds guide pr-1
  gitRun(['checkout', '-b', 'pr-1']);
  writeFile('src/a.ts', 'export const a = 2;\n');
  gitRun(['add', 'src/a.ts']);
  gitRun(['commit', '-m', 'pr1 code']);
  const bA = selectFromGit({ cwd: repoDir, repo: 'app', revision: commonBase, side: 'before', path: 'src/a.ts', firstLine: 1, lastLine: 1 });
  const aA = selectFromGit({ cwd: repoDir, repo: 'app', revision: 'HEAD', side: 'after', path: 'src/a.ts', firstLine: 1, lastLine: 1 });
  writeFile(
    '.newview/reviews/pr-1.newview.yaml',
    stringifyCompactYaml({
      schemaVersion: 1,
      id: 'pr-1',
      changeId: 'pr-1',
      repo: 'app',
      title: 'Update a',
      purpose: 'Changes a.',
      comparison: { base: commonBase },
      entry: 's1',
      refs: { r1: { path: 'src/a.ts', symbol: null, before: { blob: bA.selection.blob, lines: [1, 1], anchor: bA.selection.anchor }, after: { blob: aA.selection.blob, lines: [1, 1], anchor: aA.selection.anchor } } },
      steps: [{ id: 's1', title: 'Change a', refs: ['r1'] }],
    }),
  );
  gitRun(['add', '.']);
  gitRun(['commit', '-m', 'pr1 guide']);
  const pr1Head = resolveCommit(repoDir, 'HEAD');

  // PR 2 branches off commonBase, changes src/b.ts + adds guide pr-2
  gitRun(['checkout', '-b', 'pr-2', commonBase]);
  writeFile('src/b.ts', 'export const b = 2;\n');
  gitRun(['add', 'src/b.ts']);
  gitRun(['commit', '-m', 'pr2 code']);
  const bB = selectFromGit({ cwd: repoDir, repo: 'app', revision: commonBase, side: 'before', path: 'src/b.ts', firstLine: 1, lastLine: 1 });
  const aB = selectFromGit({ cwd: repoDir, repo: 'app', revision: 'HEAD', side: 'after', path: 'src/b.ts', firstLine: 1, lastLine: 1 });
  writeFile(
    '.newview/reviews/pr-2.newview.yaml',
    stringifyCompactYaml({
      schemaVersion: 1,
      id: 'pr-2',
      changeId: 'pr-2',
      repo: 'app',
      title: 'Update b',
      purpose: 'Changes b.',
      comparison: { base: commonBase },
      entry: 's1',
      refs: { r1: { path: 'src/b.ts', symbol: null, before: { blob: bB.selection.blob, lines: [1, 1], anchor: bB.selection.anchor }, after: { blob: aB.selection.blob, lines: [1, 1], anchor: aB.selection.anchor } } },
      steps: [{ id: 's1', title: 'Change b', refs: ['r1'] }],
    }),
  );
  gitRun(['add', '.']);
  gitRun(['commit', '-m', 'pr2 guide']);
  const pr2Head = resolveCommit(repoDir, 'HEAD');

  // Main advances AFTER branch divergence by deleting old-guide.newview.yaml! (5-H2 merge-base test!)
  gitRun(['checkout', 'main']);
  rmSync(join(repoDir, '.newview/reviews/old-guide.newview.yaml'));
  gitRun(['add', '-A']);
  gitRun(['commit', '-m', 'remove old guide on main']);
  const mqBase = resolveCommit(repoDir, 'HEAD');

  // Create synthetic merge-queue commits: mqBase -> syn1 (merge pr-1) -> syn2 (merge pr-2)
  gitRun(['checkout', '-b', 'mq-syn', mqBase]);
  gitRun(['merge', '--no-ff', 'pr-1', '-m', 'synthetic merge pr-1']);
  const syn1 = resolveCommit(repoDir, 'HEAD');
  gitRun(['merge', '--no-ff', 'pr-2', '-m', 'synthetic merge pr-2']);
  const syn2 = resolveCommit(repoDir, 'HEAD');

  const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
  const { runDiscoverMergeQueue } = await import(new URL('../../../scripts/discover-merge-queue.mjs', import.meta.url).href);
  const manifestOut = join(root, 'mq-manifest.json');

  const mockGraphql = entries => async () =>
    new Response(
      JSON.stringify({
        data: {
          repository: {
            mergeQueue: {
              entries: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: entries },
            },
          },
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );

  // 1. Compatible 2-PR merge group succeeds even though main removed old-guide.newview.yaml after divergence!
  const discovered = await runDiscoverMergeQueue(
    ['--cwd', repoDir, '--branch', 'main', '--base', mqBase, '--head', syn2, '--out', manifestOut],
    {
      env: { GH_REPOSITORY: 'org/app', GITHUB_TOKEN: 'tok' },
      fetchImpl: mockGraphql([
        { position: 1, baseCommit: { oid: mqBase }, headCommit: { oid: syn1 }, pullRequest: { number: 1, baseRefOid: mqBase, headRefOid: pr1Head } },
        { position: 2, baseCommit: { oid: syn1 }, headCommit: { oid: syn2 }, pullRequest: { number: 2, baseRefOid: mqBase, headRefOid: pr2Head } },
      ]),
    },
  );
  assert.deepEqual(discovered.participants.map(p => p.guide), ['pr-1', 'pr-2']);

  // Run REAL CLI combined check against the discovered manifest -> exit 0!
  const cliBin = join(repoRoot, 'packages/cli/dist/cli.js');
  const okCheck = spawnSync(
    process.execPath,
    [cliBin, 'check', '--cwd', repoDir, '--env', 'ci', '--base', mqBase, '--head', syn2, '--policy-ref', mqBase, '--merge-queue', manifestOut, '--offline', '--json'],
    { encoding: 'utf8' },
  );
  assert.equal(okCheck.status, 0, `Expected compatible merge group to pass: ${okCheck.stdout}\n${okCheck.stderr}`);

  // 2. Live PR head drift: advance pr-2 branch WITHOUT updating syn2 -> MUST be rejected by ancestry binding!
  gitRun(['checkout', 'pr-2']);
  writeFile('src/b.ts', 'export const b = 999;\n');
  gitRun(['add', 'src/b.ts']);
  gitRun(['commit', '-m', 'live push after synthetic build']);
  const driftedPr2Head = resolveCommit(repoDir, 'HEAD');
  await assert.rejects(
    () =>
      runDiscoverMergeQueue(
        ['--cwd', repoDir, '--branch', 'main', '--base', mqBase, '--head', syn2, '--out', join(root, 'drifted.json')],
        {
          env: { GH_REPOSITORY: 'org/app', GITHUB_TOKEN: 'tok' },
          maxSnapshotRetries: 1,
          retryDelayMs: 0,
          fetchImpl: mockGraphql([
            { position: 1, baseCommit: { oid: mqBase }, headCommit: { oid: syn1 }, pullRequest: { number: 1, baseRefOid: mqBase, headRefOid: pr1Head } },
            { position: 2, baseCommit: { oid: syn1 }, headCommit: { oid: syn2 }, pullRequest: { number: 2, baseRefOid: mqBase, headRefOid: driftedPr2Head } },
          ]),
        },
      ),
    /does not match observed Git ancestry/i,
  );

  // 3. Incompatible group: synthetic commit has extra unexplained edit outside member PRs -> CLI check MUST fail (exit 1)!
  gitRun(['checkout', 'mq-syn']);
  writeFile('src/unexplained-conflict-fix.ts', 'export const fix = true;\n');
  gitRun(['add', '.']);
  gitRun(['commit', '-m', 'unexplained synthetic conflict resolution']);
  const badSyn2 = resolveCommit(repoDir, 'HEAD');
  const badManifestOut = join(root, 'mq-bad.json');
  await runDiscoverMergeQueue(
    ['--cwd', repoDir, '--branch', 'main', '--base', mqBase, '--head', badSyn2, '--out', badManifestOut],
    {
      env: { GH_REPOSITORY: 'org/app', GITHUB_TOKEN: 'tok' },
      fetchImpl: mockGraphql([
        { position: 1, baseCommit: { oid: mqBase }, headCommit: { oid: syn1 }, pullRequest: { number: 1, baseRefOid: mqBase, headRefOid: pr1Head } },
        { position: 2, baseCommit: { oid: syn1 }, headCommit: { oid: badSyn2 }, pullRequest: { number: 2, baseRefOid: mqBase, headRefOid: pr2Head } },
      ]),
    },
  );
  const badCheck = spawnSync(
    process.execPath,
    [cliBin, 'check', '--cwd', repoDir, '--env', 'ci', '--base', mqBase, '--head', badSyn2, '--policy-ref', mqBase, '--merge-queue', badManifestOut, '--offline', '--json'],
    { encoding: 'utf8' },
  );
  assert.equal(badCheck.status, 1, `Expected incompatible merge group to fail: ${badCheck.stdout}`);
  assert.ok(readFileSync(badManifestOut, 'utf8').includes('"pr-2"'));
});

test('Wave 2 GitHub hardening: findOpenPullRequest client-side verification, error cause chaining, and core URL re-exports', async () => {
  const cfg = normalizeGitHubOrigins({ webOrigin: 'https://github.com', clientId: 'Iv1.test' });

  // Mock server ignores query filter and returns unrelated open PRs before the actual match
  const prListPayload = [
    {
      number: 101,
      title: 'Wrong head branch',
      body: '',
      html_url: 'https://github.com/acme/repo/pull/101',
      state: 'open',
      head: { sha: '1'.repeat(40), ref: 'other-branch', user: { login: 'Alice' } },
      base: { ref: 'main' },
    },
    {
      number: 102,
      title: 'Wrong base branch',
      body: '',
      html_url: 'https://github.com/acme/repo/pull/102',
      state: 'open',
      head: { sha: '2'.repeat(40), ref: 'feat/x', user: { login: 'Alice' } },
      base: { ref: 'develop' },
    },
    {
      number: 103,
      title: 'Wrong fork owner',
      body: '',
      html_url: 'https://github.com/acme/repo/pull/103',
      state: 'open',
      head: { sha: '3'.repeat(40), ref: 'feat/x', user: { login: 'Mallory' } },
      base: { ref: 'main' },
    },
    {
      number: 104,
      title: 'Exact match (case-insensitive owner)',
      body: 'Body 104',
      html_url: 'https://github.com/acme/repo/pull/104',
      state: 'open',
      head: { sha: '4'.repeat(40), ref: 'feat/x', user: { login: 'ALICE' } },
      base: { ref: 'main' },
    },
  ];

  const matched = await findOpenPullRequest(
    cfg,
    'tok',
    { owner: 'acme', repo: 'repo', headOwner: 'alice', headBranch: 'feat/x', base: 'main' },
    async () =>
      new Response(JSON.stringify(prListPayload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  );
  assert.ok(matched);
  assert.equal(matched.number, 104);

  const noMatch = await findOpenPullRequest(
    cfg,
    'tok',
    { owner: 'acme', repo: 'repo', headOwner: 'bob', headBranch: 'feat/x', base: 'main' },
    async () =>
      new Response(JSON.stringify(prListPayload.slice(0, 3)), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  );
  assert.equal(noMatch, null);

  // Error cause chaining on malformed JSON in startDeviceFlow & fetchAuthenticatedUser
  let deviceJsonErr;
  try {
    await startDeviceFlow(
      cfg,
      async () => new Response('<html>bad gateway</html>', { status: 200 }),
    );
  } catch (err) {
    deviceJsonErr = err;
  }
  assert.ok(deviceJsonErr && deviceJsonErr.cause, 'startDeviceFlow must attach { cause } on JSON parse error');

  let userRedirectErr;
  try {
    await fetchAuthenticatedUser(cfg, 'tok', async () => {
      throw new TypeError('fetch failed', { cause: new Error('redirect mode is set to error') });
    });
  } catch (err) {
    userRedirectErr = err;
  }
  assert.ok(userRedirectErr && userRedirectErr.cause, 'fetchAuthenticatedUser must attach { cause } on redirect error');

  // Compatibility re-exports from @newview/github
  assert.equal(typeof buildProviderReviewUrl, 'function');
  assert.equal(typeof deriveWebUrlFromRemote, 'function');
  assert.equal(typeof resolveProviderReviewUrl, 'function');
});
