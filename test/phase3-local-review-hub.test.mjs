import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import {
  ensureNewviewGitattributes,
  formatCompactYamlNode,
  loadV1,
  materializeLock,
  parseAndScanV1,
  patchYamlDocument,
  stringifyCompactYaml,
  validateCliResult,
} from '@newview/core';
import {
  disposeAllGitBatchSessions,
  listGuidesRecursiveConfined,
  listTreeGuides,
  runCheck,
  selectFromGit,
} from '@newview/git';
import {
  buildVerifiedFileEventRef,
  isLineInsideMarkdownFence,
  ReviewSessionState,
} from '@newview/engine';
import {
  isMarkdownPath,
  parseMarkdownAst,
  sanitizePreviewUrl,
  stripBidiControls,
} from '@newview/ui/markdown';
import {
  runCli,
  runCliAsync,
  startHubServer,
} from '../packages/cli/dist/index.js';
import {
  acquireHubLock,
  buildIdeDeepLink,
  listLocalDirectoriesAsync,
} from '../packages/cli/dist/testing.js';
import { fixtureGitEnv } from './support/git-env.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WORKER_SCRIPT = join(REPO_ROOT, 'packages/cli/dist/newviewWorker.js');
const WEB_ASSETS_DIR = join(REPO_ROOT, 'packages/cli/dist/hub-web');

after(() => {
  disposeAllGitBatchSessions();
});

function git(cwd, args) {
  return execFileSync('git', ['-c', 'core.autocrlf=false', ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...fixtureGitEnv(),
      GIT_AUTHOR_NAME: 'Phase3 Tester',
      GIT_AUTHOR_EMAIL: 'phase3@example.test',
      GIT_COMMITTER_NAME: 'Phase3 Tester',
      GIT_COMMITTER_EMAIL: 'phase3@example.test',
    },
  }).trim();
}

function writeFile(root, rel, content) {
  const abs = join(root, ...rel.split('/'));
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, 'utf8');
  return abs;
}

function httpReq({ port, method = 'GET', path = '/', headers = {}, body }) {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path,
        headers: {
          Connection: 'close',
          ...headers,
          ...(body !== undefined ? { 'Content-Length': String(Buffer.byteLength(body, 'utf8')) } : {}),
        },
        timeout: 8000,
      },
      res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // non-json
          }
          resolvePromise({ statusCode: res.statusCode ?? 0, headers: res.headers, text, json });
        });
      },
    );
    req.on('error', rejectPromise);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function safeRm(target) {
  try {
    rmSync(target, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });
  } catch {
    // Best-effort Windows temp cleanup
  }
}

function createSampleRepoWithSignals(t, name = 'nv-p3-repo') {
  const dir = mkdtempSync(join(tmpdir(), `${name}-`));
  t.after(() => safeRm(dir));

  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'core.autocrlf', 'false']);

  const templateObj = {
    schemaVersion: 1,
    id: 'p3-policy',
    version: '1.0.0',
    signals: {
      authTouch: { paths: ['src/auth/**'] },
      mixedSig: { paths: ['src/billing/**'] },
      strictSig: { paths: ['src/crypto/**'] },
    },
    rules: [
      {
        id: 'auth-check',
        when: { signal: 'authTouch' },
        require: { evidenceKind: 'test' },
        severity: { local: 'warning', ci: 'error' },
        allowDismissal: true,
      },
      {
        id: 'billing-opt',
        when: { signal: 'mixedSig' },
        require: { evidenceKind: 'test' },
        severity: { local: 'warning', ci: 'warning' },
        allowDismissal: true,
      },
      {
        id: 'billing-mandatory',
        when: { signal: 'mixedSig' },
        require: { evidenceKind: 'test' },
        severity: { local: 'warning', ci: 'error' },
        allowDismissal: false,
      },
      {
        id: 'crypto-strict',
        when: { signal: 'strictSig' },
        require: { evidenceKind: 'test' },
        severity: { local: 'warning', ci: 'error' },
        allowDismissal: false,
      },
    ],
    exclusions: [
      {
        id: 'manual-chore',
        kind: 'manual',
        paths: ['src/chore/**'],
        reason: 'Mechanical chore',
      },
    ],
  };
  writeFile(dir, '.newview/template.yaml', stringifyCompactYaml(templateObj));
  git(dir, ['add', '.newview/template.yaml']);
  git(dir, ['commit', '-m', 'add team template']);
  const tplCommit = git(dir, ['rev-parse', 'HEAD']);

  const cfgDraft = {
    schemaVersion: 1,
    project: {
      id: 'p3demo',
      repositories: { app: {} },
      templates: {
        p3: {
          repo: 'app',
          revision: tplCommit,
          path: '.newview/template.yaml',
        },
      },
    },
    repository: {
      alias: 'app',
      guidesDir: '.newview/reviews',
      defaultTemplate: 'p3',
    },
  };
  const mat = materializeLock(cfgDraft, {
    teamTemplate: templateObj,
    source: { repo: 'app', revision: tplCommit, path: '.newview/template.yaml' },
  });
  writeFile(dir, '.newview/locks/p3-v1.yaml', mat.yaml);
  writeFile(
    dir,
    '.newview/config.yaml',
    stringifyCompactYaml({
      ...cfgDraft,
      repository: {
        ...cfgDraft.repository,
        policyLock: { lock: '.newview/locks/p3-v1.yaml', blob: mat.blob },
      },
    }),
  );
  writeFile(dir, 'src/auth/login.ts', 'export const login = () => true;\n');
  writeFile(dir, 'src/billing/fee.ts', 'export const fee = 1;\n');
  writeFile(dir, 'src/crypto/hash.ts', 'export const hash = () => "a";\n');
  writeFile(dir, 'src/chore/gen.ts', 'export const c = 1;\n');
  writeFile(dir, 'docs/notes.md', '# Notes\n\nInitial docs.\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'initial main']);
  const baseCommit = git(dir, ['rev-parse', 'HEAD']);

  git(dir, ['checkout', '-b', 'feat/p3']);
  writeFile(dir, 'src/auth/login.ts', 'export const login = (user: string) => Boolean(user);\n');
  writeFile(dir, 'src/billing/fee.ts', 'export const fee = 2;\n');
  writeFile(dir, 'src/crypto/hash.ts', 'export const hash = () => "b";\n');
  writeFile(dir, 'src/chore/gen.ts', 'export const c = 2;\n');
  writeFile(dir, 'docs/notes.md', '# Notes\n\nUpdated docs.\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'feature edits']);

  const selAuthBefore = selectFromGit({ cwd: dir, repo: 'app', revision: baseCommit, side: 'before', path: 'src/auth/login.ts', firstLine: 1, lastLine: 1, symbol: null });
  const selAuthAfter = selectFromGit({ cwd: dir, repo: 'app', revision: 'HEAD', side: 'after', path: 'src/auth/login.ts', firstLine: 1, lastLine: 1, symbol: null });
  const selBillBefore = selectFromGit({ cwd: dir, repo: 'app', revision: baseCommit, side: 'before', path: 'src/billing/fee.ts', firstLine: 1, lastLine: 1, symbol: null });
  const selBillAfter = selectFromGit({ cwd: dir, repo: 'app', revision: 'HEAD', side: 'after', path: 'src/billing/fee.ts', firstLine: 1, lastLine: 1, symbol: null });
  const selCryptoBefore = selectFromGit({ cwd: dir, repo: 'app', revision: baseCommit, side: 'before', path: 'src/crypto/hash.ts', firstLine: 1, lastLine: 1, symbol: null });
  const selCryptoAfter = selectFromGit({ cwd: dir, repo: 'app', revision: 'HEAD', side: 'after', path: 'src/crypto/hash.ts', firstLine: 1, lastLine: 1, symbol: null });
  const selChoreBefore = selectFromGit({ cwd: dir, repo: 'app', revision: baseCommit, side: 'before', path: 'src/chore/gen.ts', firstLine: 1, lastLine: 1, symbol: null });
  const selChoreAfter = selectFromGit({ cwd: dir, repo: 'app', revision: 'HEAD', side: 'after', path: 'src/chore/gen.ts', firstLine: 1, lastLine: 1, symbol: null });

  const guideRel = '.newview/reviews/p3-feature.newview.yaml';
  writeFile(
    dir,
    guideRel,
    stringifyCompactYaml({
      schemaVersion: 1,
      id: 'p3-feature',
      changeId: 'p3-feature',
      repo: 'app',
      title: 'Phase 3 Feature Review',
      purpose: 'Exercises signals, dismissals, changed files, and Hub confirmations.',
      comparison: { base: baseCommit },
      entry: 's-auth',
      refs: {
        authRef: {
          path: 'src/auth/login.ts',
          symbol: null,
          before: { blob: selAuthBefore.selection.blob, lines: [1, 1], anchor: selAuthBefore.selection.anchor },
          after: { blob: selAuthAfter.selection.blob, lines: [1, 1], anchor: selAuthAfter.selection.anchor },
        },
        billRef: {
          path: 'src/billing/fee.ts',
          symbol: null,
          before: { blob: selBillBefore.selection.blob, lines: [1, 1], anchor: selBillBefore.selection.anchor },
          after: { blob: selBillAfter.selection.blob, lines: [1, 1], anchor: selBillAfter.selection.anchor },
        },
        cryptoRef: {
          path: 'src/crypto/hash.ts',
          symbol: null,
          before: { blob: selCryptoBefore.selection.blob, lines: [1, 1], anchor: selCryptoBefore.selection.anchor },
          after: { blob: selCryptoAfter.selection.blob, lines: [1, 1], anchor: selCryptoAfter.selection.anchor },
        },
        choreRef: {
          path: 'src/chore/gen.ts',
          symbol: null,
          before: { blob: selChoreBefore.selection.blob, lines: [1, 1], anchor: selChoreBefore.selection.anchor },
          after: { blob: selChoreAfter.selection.blob, lines: [1, 1], anchor: selChoreAfter.selection.anchor },
        },
      },
      steps: [
        {
          id: 's-auth',
          title: 'Update login and fee logic',
          body: 'Explains auth, billing, and crypto changes.',
          refs: ['authRef', 'billRef', 'cryptoRef'],
        },
      ],
    }),
  );
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'add p3 guide']);

  return { dir, baseCommit, guideRel };
}

test('Hub security model: non-loopback host rejection, DNS rebinding, 3-class auth, CSP, body caps, IDE deep links, and fsBrowse', async t => {
  // 1. CLI rejects non-loopback --host with exit code 2
  for (const badHost of ['0.0.0.0', 'localhost', '::1', 'evil.example']) {
    const res = await runCliAsync(['hub', '--host', badHost, '--no-open', '--json'], REPO_ROOT, { keepAlive: false });
    assert.equal(res.exitCode, 2, `Expected exit 2 for --host ${badHost}`);
    assert.equal(res.diagnostics[0]?.code, 'hub.invalid-host');
    assert.equal(validateCliResult(res), true);
  }

  // 2. IDE deep-link allowlist & NV3-26 percent encoding
  const winLink = buildIdeDeepLink('vscode', 'C:\\Users\\dev\\100% repo\\file.ts', 42);
  assert.ok(winLink.uri?.startsWith('vscode://file/C:/Users/dev/100%25%20repo/file.ts:42:1'));
  const ideaLink = buildIdeDeepLink('idea', '/tmp/project/app.ts', 7);
  assert.ok(ideaLink.uri?.startsWith('idea://open?file='));
  const copyOnly = buildIdeDeepLink('copy-only', '/tmp/a.ts', 9);
  assert.equal(copyOnly.uri, undefined);
  assert.equal(copyOnly.copyText, '/tmp/a.ts:9');
  // Disallowed scheme falls back safely to vscode or copyText, never emitting javascript:
  const badScheme = buildIdeDeepLink('javascript', '/tmp/a.ts', 1);
  assert.ok(!badScheme.uri?.startsWith('javascript:'));

  // 3. Pure-FS folder browser (async, hidden-dir filtering, bare `foo.git` preservation, sanitized errors)
  const listing = await listLocalDirectoriesAsync(REPO_ROOT);
  assert.equal(listing.currentPath, resolve(REPO_ROOT));
  assert.ok(Array.isArray(listing.entries));
  if (process.platform === 'win32') {
    const roots = await listLocalDirectoriesAsync('__roots__');
    assert.equal(roots.currentPath, '__roots__');
    assert.ok(roots.entries.length > 0);
  }
  const pickerTmp = mkdtempSync(join(tmpdir(), 'nv-p3-picker-'));
  t.after(() => safeRm(pickerTmp));
  for (const d of ['visible-app', 'foo.git', '.config', '.git', '.ssh', '.aws', '.gnupg', '.kube', '.azure']) {
    mkdirSync(join(pickerTmp, d), { recursive: true });
  }
  git(join(pickerTmp, 'foo.git'), ['init', '--bare']);
  const defaultList = await listLocalDirectoriesAsync(pickerTmp);
  assert.deepEqual(
    defaultList.entries.map(e => e.name),
    ['foo.git', 'visible-app'],
    'Default picker must show foo.git bare repo and visible dirs while hiding dotfiles',
  );
  const hiddenList = await listLocalDirectoriesAsync(pickerTmp, { showHidden: true });
  assert.deepEqual(
    hiddenList.entries.map(e => e.name),
    ['foo.git', '.config', 'visible-app'],
    'showHidden: true reveals normal dotfiles (.config) after Git repos while ALWAYS hiding .git/.ssh/.aws/.gnupg/.kube/.azure',
  );
  await assert.rejects(
    () => listLocalDirectoriesAsync(join(pickerTmp, 'does-not-exist')),
    err => err.message === 'Requested directory does not exist.' && !err.message.includes(pickerTmp),
    'Error message must be sanitized and never echo raw OS path',
  );

  // 4. Start live hardened Hub server and probe all security gates
  const runtimeDir = mkdtempSync(join(tmpdir(), 'nv-p3-rt-'));
  t.after(() => safeRm(runtimeDir));

  const hub = await startHubServer({
    port: 0,
    runtimeDir,
    workerScriptPath: WORKER_SCRIPT,
    webAssetsDir: WEB_ASSETS_DIR,
    cliVersion: '0.1.0',
  });
  try {
    const host = `127.0.0.1:${hub.port}`;
  const origin = `http://${host}`;

  // Global Host header enforcement (DNS rebinding & localhost rejected on GET and POST)
  assert.equal((await httpReq({ port: hub.port, path: '/', headers: { Host: `evil.com:${hub.port}` } })).statusCode, 403);
  assert.equal((await httpReq({ port: hub.port, path: '/', headers: { Host: `localhost:${hub.port}` } })).statusCode, 403);
  assert.equal(
    (await httpReq({ port: hub.port, method: 'POST', path: '/api/auth/exchange', headers: { Host: `localhost:${hub.port}` }, body: '{}' })).statusCode,
    403,
  );

  // CSP & security headers on GET / and zero CORS headers
  const rootRes = await httpReq({ port: hub.port, path: '/', headers: { Host: host } });
  assert.equal(rootRes.statusCode, 200);
  const csp = String(rootRes.headers['content-security-policy'] ?? '');
  assert.ok(csp.includes("'wasm-unsafe-eval'"));
  assert.ok(csp.includes("manifest-src 'self'"));
  assert.ok(csp.includes("frame-ancestors 'none'"));
  assert.equal(rootRes.headers['x-content-type-options'], 'nosniff');
  assert.equal(rootRes.headers['x-frame-options'], 'DENY');
  assert.equal(rootRes.headers['cross-origin-resource-policy'], 'same-origin');
  assert.equal(rootRes.headers['access-control-allow-origin'], undefined);

  // HMAC /api/health challenge-response
  const nonce = randomBytes(20).toString('base64url');
  const healthRes = await httpReq({ port: hub.port, path: `/api/health?nonce=${nonce}`, headers: { Host: host } });
  assert.equal(healthRes.statusCode, 200);
  const expectedHmac = createHmac('sha256', hub.instanceToken).update(`${nonce}:${process.pid}:${hub.port}`).digest('hex');
  assert.equal(healthRes.json?.hmac, expectedHmac);
  assert.equal((await httpReq({ port: hub.port, path: '/api/health?nonce=short', headers: { Host: host } })).statusCode, 400);

  // Single-use #auth exchange -> Bearer token; replay rejected 401
  const exch1 = await httpReq({
    port: hub.port,
    method: 'POST',
    path: '/api/auth/exchange',
    headers: { Host: host, Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: hub.initialAuthCode }),
  });
  assert.equal(exch1.statusCode, 200);
  const bearer = exch1.json?.bearerToken;
  assert.ok(typeof bearer === 'string' && bearer.length >= 32);

  const exchReplay = await httpReq({
    port: hub.port,
    method: 'POST',
    path: '/api/auth/exchange',
    headers: { Host: host, Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: hub.initialAuthCode }),
  });
  assert.equal(exchReplay.statusCode, 401);

  // Cross-site Sec-Fetch-Site, missing Origin, & foreign Origin rejected 403 even with valid Bearer token
  assert.equal(
    (
      await httpReq({
        port: hub.port,
        method: 'POST',
        path: '/api/intent',
        headers: {
          Host: host,
          Authorization: `Bearer ${bearer}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ surface: 'hub', intent: { type: 'ready' } }),
      })
    ).statusCode,
    403,
    'Browser POST without Origin header must be rejected 403',
  );
  assert.equal(
    (
      await httpReq({
        port: hub.port,
        method: 'POST',
        path: '/api/intent',
        headers: {
          Host: host,
          Origin: 'http://evil.example',
          Authorization: `Bearer ${bearer}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ surface: 'hub', intent: { type: 'ready' } }),
      })
    ).statusCode,
    403,
  );
  assert.equal(
    (
      await httpReq({
        port: hub.port,
        method: 'POST',
        path: '/api/intent',
        headers: {
          Host: host,
          'Sec-Fetch-Site': 'cross-site',
          Authorization: `Bearer ${bearer}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ surface: 'hub', intent: { type: 'ready' } }),
      })
    ).statusCode,
    403,
  );

  // 64 KiB body cap on /api/intent -> 413
  const bigBody = JSON.stringify({ surface: 'hub', intent: { type: 'ready' }, pad: 'x'.repeat(70 * 1024) });
  const tooLargeRes = await httpReq({
    port: hub.port,
    method: 'POST',
    path: '/api/intent',
    headers: {
      Host: host,
      Origin: origin,
      'Sec-Fetch-Site': 'same-origin',
      Authorization: `Bearer ${bearer}`,
      'Content-Type': 'application/json',
    },
    body: bigBody,
  });
  assert.equal(tooLargeRes.statusCode, 413);

  // CLI control endpoints reject browser Origin/Sec-Fetch-Site (403) and browser Bearer tokens (401)
  assert.equal(
    (
      await httpReq({
        port: hub.port,
        method: 'POST',
        path: '/api/open',
        headers: { Host: host, Origin: origin, Authorization: `Bearer ${hub.instanceToken}`, 'Content-Type': 'application/json' },
        body: '{}',
      })
    ).statusCode,
    403,
  );
  assert.equal(
    (
      await httpReq({
        port: hub.port,
        method: 'POST',
        path: '/api/open',
        headers: { Host: host, Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
        body: '{}',
      })
    ).statusCode,
    401,
  );

  // Stale hub.lock PID reclaim
  const lockDir = mkdtempSync(join(tmpdir(), 'nv-p3-lock-'));
  t.after(() => safeRm(lockDir));
  writeFileSync(join(lockDir, 'hub.lock'), JSON.stringify({ pid: 999999, instanceId: 'dead', createdAt: new Date().toISOString() }));
  const reclaimed = acquireHubLock(lockDir, 'alive-instance');
  assert.equal(reclaimed.acquired, true);
  } finally {
    await hub.close();
  }
});

test('Hub end-to-end: SSE Phase 1->2, ChangedFiles lazy diff, snapshot-diff, YAML drawer, 2-phase confirmation, per-repo trust & bare repo', async t => {
  const { dir, guideRel } = createSampleRepoWithSignals(t, 'nv-p3-hub-e2e');
  const bareDir = mkdtempSync(join(tmpdir(), 'nv-p3-bare-'));
  t.after(() => safeRm(bareDir));
  git(tmpdir(), ['clone', '--bare', dir, bareDir]);

  const runtimeDir = mkdtempSync(join(tmpdir(), 'nv-p3-e2e-rt-'));
  t.after(() => safeRm(runtimeDir));

  const hub = await startHubServer({
    port: 0,
    runtimeDir,
    workerScriptPath: WORKER_SCRIPT,
    webAssetsDir: WEB_ASSETS_DIR,
    cliVersion: '0.1.0',
    initialRepos: [{ path: dir, trusted: false }],
    initialGuidePath: join(dir, ...guideRel.split('/')),
  });
  try {
    const host = `127.0.0.1:${hub.port}`;
  const origin = `http://${host}`;

  // Exchange auth code
  const exch = await httpReq({
    port: hub.port,
    method: 'POST',
    path: '/api/auth/exchange',
    headers: { Host: host, Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: hub.initialAuthCode }),
  });
  const bearer = exch.json.bearerToken;
  const authHeaders = {
    Host: host,
    Origin: origin,
    'Sec-Fetch-Site': 'same-origin',
    Authorization: `Bearer ${bearer}`,
    'Content-Type': 'application/json',
  };

  // Connect SSE and wait for full Phase 2 walkthroughState/walkthroughEnrichment
  const receivedTypes = new Set();
  let lastWalkthrough = null;
  await new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => rejectPromise(new Error('Timed out waiting for Phase 2 walkthrough SSE')), 45_000);
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: hub.port,
        method: 'GET',
        path: '/api/events',
        headers: { Host: host, Origin: origin, 'Sec-Fetch-Site': 'same-origin', Authorization: `Bearer ${bearer}` },
      },
      res => {
        let buf = '';
        res.on('data', chunk => {
          buf += chunk.toString('utf8');
          const frames = buf.split('\n\n');
          buf = frames.pop() ?? '';
          for (const frame of frames) {
            const line = frame.split('\n').find(l => l.startsWith('data:'));
            if (!line) continue;
            const msg = JSON.parse(line.slice(5).trim());
            receivedTypes.add(msg.type);
            if (msg.type === 'walkthroughState' || msg.type === 'walkthroughEnrichment') {
              lastWalkthrough = msg.model;
              if (msg.model.loadPhase === 'full') {
                clearTimeout(timer);
                req.destroy();
                resolvePromise();
              }
            }
          }
        });
      },
    );
    req.on('error', err => {
      if (err.code !== 'ECONNRESET') rejectPromise(err);
    });
    req.end();
  });

  assert.ok(receivedTypes.has('hubSessionUpdate'));
  assert.ok(receivedTypes.has('sidebarState'));
  assert.ok(lastWalkthrough && lastWalkthrough.guideId === 'p3-feature');
  assert.equal(lastWalkthrough.canAuthorEdits, false, 'Untrusted repo starts Read-only');
  assert.ok(Array.isArray(lastWalkthrough.changedFiles) && lastWalkthrough.changedFiles.length >= 4);
  assert.ok(Array.isArray(lastWalkthrough.signals) && lastWalkthrough.signals.length >= 3);

  // Lazy inline ChangedFiles diff via Worker
  const loadDiff = await httpReq({
    port: hub.port,
    method: 'POST',
    path: '/api/intent',
    headers: authHeaders,
    body: JSON.stringify({ surface: 'walkthrough', intent: { type: 'loadChangedFileDiff', repo: 'app', path: 'docs/notes.md' } }),
  });
  assert.equal(loadDiff.statusCode, 200);
  assert.equal(loadDiff.json?.changedFileDiff?.block?.path, 'docs/notes.md');
  assert.ok(loadDiff.json.changedFileDiff.block.afterLines.length > 0);

  // Full diff modal via host-issued opaque key + forged key rejected 404
  const openModal = await httpReq({
    port: hub.port,
    method: 'POST',
    path: '/api/intent',
    headers: authHeaders,
    body: JSON.stringify({ surface: 'walkthrough', intent: { type: 'openChangedFileDiff', repo: 'app', path: 'docs/notes.md' } }),
  });
  assert.equal(openModal.statusCode, 200);
  const diffKey = openModal.json?.openDiffModal?.key;
  assert.ok(typeof diffKey === 'string' && diffKey.length === 24);
  const snapDiff = await httpReq({ port: hub.port, path: `/api/snapshot-diff?key=${diffKey}`, headers: authHeaders });
  assert.equal(snapDiff.statusCode, 200);
  assert.ok(snapDiff.json?.diff?.afterText?.includes('Updated docs.'));
  assert.equal(
    (await httpReq({ port: hub.port, path: '/api/snapshot-diff?key=000000000000000000000000', headers: authHeaders })).statusCode,
    404,
  );

  // YAML source drawer
  const yamlRes = await httpReq({ port: hub.port, path: '/api/yaml-source', headers: authHeaders });
  assert.equal(yamlRes.statusCode, 200);
  assert.ok(yamlRes.json?.source?.content?.includes('id: p3-feature'));

  // openLocalCopy confinement: valid path returns allowlisted IDE URI; traversal rejected
  const ideOk = await httpReq({
    port: hub.port,
    method: 'POST',
    path: '/api/intent',
    headers: authHeaders,
    body: JSON.stringify({ surface: 'walkthrough', editorScheme: 'cursor', intent: { type: 'openLocalCopy', repo: 'app', path: 'docs/notes.md', line: 3 } }),
  });
  assert.equal(ideOk.statusCode, 200);
  assert.ok(ideOk.json?.ideLaunch?.uri?.startsWith('cursor://file/'));
  const ideTraversal = await httpReq({
    port: hub.port,
    method: 'POST',
    path: '/api/intent',
    headers: authHeaders,
    body: JSON.stringify({ surface: 'walkthrough', intent: { type: 'openLocalCopy', repo: 'app', path: '../escape.txt', line: 1 } }),
  });
  assert.equal(ideTraversal.statusCode, 400);

  // 2-phase confirmation for setSessionTrust + replay rejection
  const trustReq = await httpReq({
    port: hub.port,
    method: 'POST',
    path: '/api/intent',
    headers: authHeaders,
    body: JSON.stringify({ surface: 'hub', intent: { type: 'setSessionTrust', trusted: true, repoPath: dir } }),
  });
  assert.equal(trustReq.statusCode, 200);
  const confirmId = trustReq.json?.confirmModal?.confirmId;
  assert.ok(typeof confirmId === 'string' && confirmId.length > 10);
  assert.equal(hub.controller.getSessionViewModel().activeRepoTrusted, false, 'Trust must NOT activate before /api/confirm');

  const confirmOk = await httpReq({
    port: hub.port,
    method: 'POST',
    path: '/api/confirm',
    headers: authHeaders,
    body: JSON.stringify({ confirmId, action: 'confirm' }),
  });
  assert.equal(confirmOk.statusCode, 200);
  assert.equal(hub.controller.getSessionViewModel().activeRepoTrusted, true);

  // Replay of same confirmId fails 409
  const confirmReplay = await httpReq({
    port: hub.port,
    method: 'POST',
    path: '/api/confirm',
    headers: authHeaders,
    body: JSON.stringify({ confirmId, action: 'confirm' }),
  });
  assert.equal(confirmReplay.statusCode, 409);

  // Add bare repository: stays strictly read-only even though first repo is trusted!
  const addBare = await httpReq({
    port: hub.port,
    method: 'POST',
    path: '/api/intent',
    headers: authHeaders,
    body: JSON.stringify({ surface: 'hub', intent: { type: 'addWorkspaceRepo', path: bareDir } }),
  });
  assert.equal(addBare.statusCode, 200);
  const sess = hub.controller.getSessionViewModel();
  const bareEntry = sess.repos.find(r => r.isBare);
  assert.ok(bareEntry && bareEntry.guideCount === 1 && bareEntry.isTrusted === false);
  const bareTrust = await httpReq({
    port: hub.port,
    method: 'POST',
    path: '/api/intent',
    headers: authHeaders,
    body: JSON.stringify({ surface: 'hub', intent: { type: 'setSessionTrust', trusted: true, repoPath: bareEntry.path } }),
  });
  assert.equal(bareTrust.statusCode, 400);

  // CLI status & single-instance review attach validate against result.schema.json
  const statusRes = await runCliAsync(['hub', '--status', '--json'], REPO_ROOT, { runtimeDir });
  assert.equal(statusRes.exitCode, 0);
  assert.equal(statusRes.data?.running, true);
  assert.equal(statusRes.data?.port, hub.port);
  assert.equal(validateCliResult(statusRes), true);

  const reviewAttach = await runCliAsync(['review', dir, '--no-open', '--json'], REPO_ROOT, { runtimeDir });
  assert.equal(reviewAttach.exitCode, 0);
  assert.equal(reviewAttach.data?.attached, true);
  assert.equal(validateCliResult(reviewAttach), true);
  } finally {
    await hub.close();
  }
});

test('CLI dismiss (signal, exclusion, mixed-rule warning, non-dismissible, Finding #09, --write), select --role, and runCheck visibility', t => {
  const { dir, baseCommit, guideRel } = createSampleRepoWithSignals(t, 'nv-p3-dismiss');

  // 1. select --role context returns schema-valid top-level role
  const selCtx = runCli(
    ['select', '--base', baseCommit, '--head', 'HEAD', '--path', 'src/auth/login.ts', '--side', 'after', '--lines', '1:1', '--role', 'context', '--file-scope', '--json'],
    dir,
  );
  assert.equal(selCtx.exitCode, 0);
  assert.equal(selCtx.data?.role, 'context');
  assert.equal(validateCliResult(selCtx), true);

  // 2. dismiss read-only default for dismissible signal
  const dismissRo = runCli(
    ['dismiss', guideRel, '--rule', 'auth-check', '--ref', 'authRef', '--reason', 'Only typing change, no auth logic changed', '--base', baseCommit, '--json'],
    dir,
  );
  assert.equal(dismissRo.exitCode, 0);
  assert.equal(dismissRo.data?.written, false);
  assert.equal(dismissRo.data?.rule, 'authTouch');
  assert.ok(String(dismissRo.data?.fingerprint).startsWith('sha256:'));
  assert.equal(validateCliResult(dismissRo), true);

  // 3. D1 mixed-rule warning when signal has both dismissible and mandatory rules
  const mixedRes = runCli(
    ['dismiss', guideRel, '--rule', 'mixedSig', '--ref', 'billRef', '--reason', 'Exempt optional rule only', '--base', baseCommit, '--json'],
    dir,
  );
  assert.equal(mixedRes.exitCode, 0);
  assert.ok(mixedRes.diagnostics.some(d => d.code === 'dismiss.mixed-signal-rules' && d.severity === 'warning'));
  assert.equal(validateCliResult(mixedRes), true);

  // 4. Non-dismissible signal rejected (exit 1)
  const strictRes = runCli(
    ['dismiss', guideRel, '--rule', 'crypto-strict', '--ref', 'cryptoRef', '--reason', 'Trying anyway', '--base', baseCommit, '--json'],
    dir,
  );
  assert.equal(strictRes.exitCode, 1);
  assert.ok(strictRes.diagnostics.some(d => d.code === 'dismiss.not-dismissible'));

  // 5. Finding #09: secret in --reason rejected (exit 1)
  const secretRes = runCli(
    ['dismiss', guideRel, '--rule', 'auth-check', '--ref', 'authRef', '--reason', 'Token ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2', '--base', baseCommit, '--json'],
    dir,
  );
  assert.equal(secretRes.exitCode, 1);
  assert.ok(secretRes.diagnostics.some(d => d.code === 'secret.detected'));

  // 6. --write combined with --head rejected (exit 2)
  const conflictRes = runCli(
    ['dismiss', guideRel, '--rule', 'auth-check', '--ref', 'authRef', '--reason', 'Valid', '--head', 'HEAD', '--write', '--json'],
    dir,
  );
  assert.equal(conflictRes.exitCode, 2);

  // 7. --write persists signal dismissal AND manual exclusion; runCheck reports structured signals, signalDismissals, manualExclusions & preParsedAst parity
  const writeSig = runCli(
    ['dismiss', guideRel, '--rule', 'auth-check', '--ref', 'authRef', '--reason', 'Reviewed safe typing update', '--base', baseCommit, '--write', '--json'],
    dir,
  );
  assert.equal(writeSig.exitCode, 0);
  assert.equal(writeSig.data?.written, true);
  assert.equal(validateCliResult(writeSig), true);

  const writeExcl = runCli(
    ['dismiss', guideRel, '--kind', 'exclusion', '--rule', 'manual-chore', '--ref', 'choreRef', '--reason', 'Mechanical rename', '--base', baseCommit, '--write', '--json'],
    dir,
  );
  assert.equal(writeExcl.exitCode, 0);
  assert.equal(writeExcl.data?.written, true);
  assert.equal(validateCliResult(writeExcl), true);

  const updatedYaml = readFileSync(join(dir, ...guideRel.split('/')), 'utf8');
  const parsed = parseAndScanV1('guide', updatedYaml, { file: guideRel });
  assert.ok(parsed.document);
  const chk1 = runCheck({ cwd: dir, env: 'local', baseRef: baseCommit, draft: 'worktree', guideArg: guideRel });
  const chk2 = runCheck({
    cwd: dir,
    env: 'local',
    baseRef: baseCommit,
    draft: 'worktree',
    guideArg: guideRel,
    preParsedAst: { guideRelPath: guideRel, document: parsed.document, yamlDoc: parsed.yamlDoc, lineCounter: parsed.lineCounter },
  });
  assert.ok((chk1.data?.signals?.length ?? 0) >= 3);
  assert.equal(chk1.data?.signalDismissals?.length, 1);
  assert.equal(chk1.data?.signalDismissals?.[0]?.status, 'valid');
  assert.equal(chk1.data?.manualExclusions?.length, 1);
  assert.equal(chk1.data?.manualExclusions?.[0]?.status, 'valid');
  assert.deepEqual(chk1.data?.signalDismissals, chk2.data?.signalDismissals);
  assert.deepEqual(chk1.data?.manualExclusions, chk2.data?.manualExclusions);

  // 8. Bare repo check for dismiss --write
  const bareDir = mkdtempSync(join(tmpdir(), 'nv-p3-dismiss-bare-'));
  t.after(() => rmSync(bareDir, { recursive: true, force: true }));
  git(tmpdir(), ['clone', '--bare', dir, bareDir]);
  const bareWrite = runCli(
    ['dismiss', guideRel, '--rule', 'auth-check', '--ref', 'authRef', '--reason', 'Nope', '--write', '--json'],
    bareDir,
  );
  assert.equal(bareWrite.exitCode, 2);
  assert.equal(bareWrite.diagnostics[0]?.code, 'git.bare-unsupported');
  assert.deepEqual(listTreeGuides(bareDir, 'HEAD', '.newview/reviews').paths, [guideRel]);
});

test('PR noise reduction (.gitattributes + compact YAML without aliases), all 9 file events, Markdown XSS/ReDoS/Bidi/fence, Fork Return & symlink confinement', t => {
  // 1. ensureNewviewGitattributes: fresh, CRLF preserve, opt-out, non-utf8, idempotency
  const fresh = ensureNewviewGitattributes(null);
  assert.equal(fresh.changed, true);
  assert.equal(fresh.content, '*.newview.yaml linguist-generated=true\n');

  const crlf = ensureNewviewGitattributes('*.lock binary\r\n');
  assert.equal(crlf.changed, true);
  assert.equal(crlf.content, '*.lock binary\r\n*.newview.yaml linguist-generated=true\r\n');

  const optOut = ensureNewviewGitattributes('*.newview.yaml -linguist-generated\n');
  assert.equal(optOut.changed, false);
  assert.equal(optOut.skippedReason, 'explicit-opt-out');

  const binaryGa = ensureNewviewGitattributes(Buffer.from([0x00, 0xff, 0xfe]));
  assert.equal(binaryGa.changed, false);
  assert.equal(binaryGa.skippedReason, 'non-utf8');

  // 2. newview init emits .gitattributes and supports --no-gitattributes
  const initRepo = mkdtempSync(join(tmpdir(), 'nv-p3-init-ga-'));
  t.after(() => rmSync(initRepo, { recursive: true, force: true }));
  git(initRepo, ['init', '-b', 'main']);
  const initRes = runCli(['init', '--json'], initRepo);
  assert.equal(initRes.exitCode, 0);
  assert.ok(initRes.data?.createdFiles?.includes('.gitattributes'));
  assert.equal(validateCliResult(initRes), true);
  assert.ok(readFileSync(join(initRepo, '.gitattributes'), 'utf8').includes('*.newview.yaml linguist-generated=true'));

  const initNoGa = mkdtempSync(join(tmpdir(), 'nv-p3-init-noga-'));
  t.after(() => rmSync(initNoGa, { recursive: true, force: true }));
  git(initNoGa, ['init', '-b', 'main']);
  const noGaRes = runCli(['init', '--no-gitattributes', '--json'], initNoGa);
  assert.equal(noGaRes.exitCode, 0);
  assert.equal(existsSync(join(initNoGa, '.gitattributes')), false);

  // 3. patchYamlDocument aliasDuplicateObjects: false + formatCompactYamlNode preserves comments with zero YAML aliases
  const sharedObj = { lines: [1, 2], blob: 'a'.repeat(40) };
  const patched = patchYamlDocument('# Header comment\nitems: []\n', doc => {
    doc.set('a', formatCompactYamlNode(doc, sharedObj));
    doc.set('b', formatCompactYamlNode(doc, sharedObj));
  });
  assert.ok(patched.includes('# Header comment'));
  assert.ok(!patched.includes('&a1') && !patched.includes('*a1'), 'Must never emit YAML aliases');

  // 4. All 9 whole-file events: 8 anchorable succeed, non-utf8 rejected
  const baseSide = { path: 'a.bin', mode: '100644', object: '1'.repeat(40), lines: [] };
  const afterSide = { path: 'b.bin', mode: '100755', object: '2'.repeat(40), lines: [] };
  for (const ev of ['rename', 'mode', 'binary', 'empty', 'symlink', 'submodule', 'typechange', 'content']) {
    const fref = buildVerifiedFileEventRef({ repo: 'app', change: ev, fileEvents: [ev], before: baseSide, after: afterSide, hunks: [] }, ev);
    assert.equal(fref.kind, 'file');
    assert.equal(fref.change, ev);
  }
  assert.throws(
    () => buildVerifiedFileEventRef({ repo: 'app', change: 'edit', fileEvents: [], nonUtf8Path: true, before: null, after: afterSide, hunks: [] }, 'non-utf8'),
    /Non-UTF-8/i,
  );

  // 5. O(n) sanitized Markdown preview: XSS, ReDoS, Bidi, GFM table, partial fence
  assert.equal(isMarkdownPath('README.md'), true);
  assert.equal(isMarkdownPath('src/app.ts'), false);
  assert.equal(sanitizePreviewUrl('javascript:alert(1)'), null);
  assert.equal(sanitizePreviewUrl('data:text/html,<script>'), null);
  assert.equal(sanitizePreviewUrl('https://example.com/docs'), 'https://example.com/docs');

  const bidi = stripBidiControls('safe \u202Eevil\u202C text');
  assert.ok(bidi.stripped > 0);
  assert.equal(bidi.text.includes('\u202E'), false);

  const ast = parseMarkdownAst(
    [
      '# Title <script>alert(1)</script>',
      '',
      '![pixel](https://tracker.invalid/x.png) [link](javascript:alert(1)) [ok](https://example.com)',
      '',
      '| Col A | Col B |',
      '| :--- | ---: |',
      '| 1 | 2 |',
    ],
    1,
  );
  assert.ok(ast.blocks.some(b => b.kind === 'heading'));
  assert.ok(ast.blocks.some(b => b.kind === 'table' && b.aligns[0] === 'left' && b.aligns[1] === 'right'));

  // Adversarial ReDoS timing test (< 100ms on 20k pathological chars)
  const evilLine = '*'.repeat(5000) + '['.repeat(5000) + '`'.repeat(5000) + '|'.repeat(5000);
  const t0 = performance.now();
  parseMarkdownAst([evilLine], 1);
  assert.ok(performance.now() - t0 < 250, 'Markdown parser must stay strictly linear O(n)');

  // Partial slice fence detection
  assert.equal(isLineInsideMarkdownFence(['```ts', 'const x = 1;', 'const y = 2;', '```'], 3), true);
  assert.equal(isLineInsideMarkdownFence(['```ts', 'const x = 1;', '```', 'outside'], 4), false);

  // 6. Fork Return stack & persistent visitedForkChoicesByDoc
  const session = new ReviewSessionState();
  const docUri = 'file:///repo/.newview/reviews/g.newview.yaml';
  session.enterForkBranch(
    docUri,
    { docUri, repo: 'app', guide: 'g', stepId: 'fork-1', label: 'Fork 1', navigableChoiceIds: ['c1', 'c2'], inlineOutcomeCount: 1 },
    'c1',
  );
  session.enterForkBranch(
    docUri,
    { docUri, repo: 'app', guide: 'g', stepId: 'fork-2', label: 'Fork 2', navigableChoiceIds: ['d1', 'd2'], inlineOutcomeCount: 0 },
    'd1',
  );
  assert.equal(session.peekForkCheckpoint(docUri)?.stepId, 'fork-2');
  assert.equal(session.getVisitedForkChoices(docUri, 'app', 'g', 'fork-1').has('c1'), true);
  // Popping inner fork returns to outer fork while keeping visited counts
  assert.equal(session.popForkCheckpoint(docUri)?.stepId, 'fork-2');
  assert.equal(session.peekForkCheckpoint(docUri)?.stepId, 'fork-1');
  // Clearing fork stack preserves visitedForkChoicesByDoc until finishReview()
  session.clearForkStack(docUri);
  assert.equal(session.peekForkCheckpoint(docUri), undefined);
  assert.equal(session.getVisitedForkChoices(docUri, 'app', 'g', 'fork-1').has('c1'), true);
  session.finishReview();
  assert.equal(session.getVisitedForkChoices(docUri, 'app', 'g', 'fork-1').size, 0);

  // 7. listGuidesRecursiveConfined discovers nested guides and skips symlinks
  const discRoot = mkdtempSync(join(tmpdir(), 'nv-p3-disc-'));
  const outsideDir = mkdtempSync(join(tmpdir(), 'nv-p3-outside-'));
  t.after(() => {
    rmSync(discRoot, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  });
  writeFile(discRoot, '.newview/reviews/a.newview.yaml', 'id: a\n');
  writeFile(discRoot, '.newview/reviews/nested/b.newview.yaml', 'id: b\n');
  writeFile(outsideDir, 'secret.newview.yaml', 'id: secret\n');
  let symlinkCreated = false;
  try {
    symlinkSync(join(outsideDir, 'secret.newview.yaml'), join(discRoot, '.newview/reviews/link.newview.yaml'));
    symlinkCreated = true;
  } catch {
    // Windows without Developer Mode may forbid file symlinks; directory junction fallback below
  }
  try {
    symlinkSync(outsideDir, join(discRoot, '.newview/reviews/linkdir'), process.platform === 'win32' ? 'junction' : 'dir');
    symlinkCreated = true;
  } catch {
    // ignore if restricted
  }
  const found = listGuidesRecursiveConfined(discRoot, '.newview/reviews');
  assert.deepEqual(found, ['.newview/reviews/a.newview.yaml', '.newview/reviews/nested/b.newview.yaml']);
  if (symlinkCreated) {
    assert.ok(!found.some(p => p.includes('link') || p.includes('secret')));
  }
});

test('Phase 3 Hub performance invariants: gzip assets, immutable split chunks, fast header discovery & trimmed mapState', async t => {
  const { dir, guideRel } = createSampleRepoWithSignals(t, 'nv-p3-perf');
  const guidePath = join(dir, ...guideRel.split('/'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'nv-p3-perf-rt-'));
  t.after(() => safeRm(runtimeDir));

  // Add a second large guide (~200 KiB) to verify top-4KiB header parsing extracts title without full YAML validation
  writeFile(
    dir,
    '.newview/reviews/large-header-test.newview.yaml',
    [
      'schemaVersion: 1',
      'id: large-header-guide',
      'repo: app',
      'title: "Fast Header: Quoted \\"Title\\" #not-a-comment"',
      'purpose: Large guide header test',
      '# ' + 'x'.repeat(200_000),
      '',
    ].join('\n'),
  );

  const hub = await startHubServer({
    port: 0,
    runtimeDir,
    writeRuntimeState: false,
    workerScriptPath: WORKER_SCRIPT,
    webAssetsDir: WEB_ASSETS_DIR,
    cliVersion: '0.1.0-test',
    initialRepos: [{ path: dir, trusted: false }],
    initialGuidePath: guidePath,
  });
  t.after(async () => {
    await hub.close();
  });

  // Wait briefly for initial guide projection
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const msgs = hub.controller.getInitialMessagesForClient();
    if (msgs.some(m => m.type === 'walkthroughState')) break;
    await new Promise(r => setTimeout(r, 40));
  }

  // 1. Fast top-4KiB header parsing extracted the large guide title cleanly
  const initialMsgs = hub.controller.getInitialMessagesForClient();
  const sidebarMsg = initialMsgs.find(m => m.type === 'sidebarState');
  assert.ok(sidebarMsg, 'Expected initial sidebarState');
  const largeItem = sidebarMsg.model.guides.find(g => g.id === 'large-header-guide');
  assert.equal(largeItem?.title, 'Fast Header: Quoted "Title" #not-a-comment');
  assert.equal(largeItem?.repo, 'app');

  // 2. mapState is trimmed (no activeStep / changedFiles / signals bloat) while preserving map topology
  const mapMsg = initialMsgs.find(m => m.type === 'mapState');
  assert.ok(mapMsg, 'Expected initial mapState');
  assert.equal(mapMsg.model.activeStep, null);
  assert.equal(mapMsg.model.changedFiles, undefined);
  assert.equal(mapMsg.model.signals, undefined);
  assert.ok(mapMsg.model.walkthroughMap.nodes.length > 0);
  assert.ok(mapMsg.model.guideTitle.length > 0);

  // 3. Static asset server serves gzipped hub.js with no-cache + immutable split chunks
  const host = `127.0.0.1:${hub.port}`;
  const rawGzipGet = path =>
    new Promise((resolvePromise, rejectPromise) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: hub.port,
          method: 'GET',
          path,
          headers: { Host: host, 'Accept-Encoding': 'gzip, deflate', Connection: 'close' },
          timeout: 8000,
        },
        res => {
          const chunks = [];
          res.on('data', c => chunks.push(c));
          res.on('end', () => {
            resolvePromise({
              statusCode: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks),
            });
          });
        },
      );
      req.on('error', rejectPromise);
      req.end();
    });

  const hubJsRes = await rawGzipGet('/assets/hub.js');
  assert.equal(hubJsRes.statusCode, 200);
  assert.equal(hubJsRes.headers['content-encoding'], 'gzip');
  assert.equal(hubJsRes.headers['vary'], 'Accept-Encoding');
  assert.equal(hubJsRes.headers['cache-control'], 'no-cache');
  const unzippedHubJs = gunzipSync(hubJsRes.body);
  assert.ok(unzippedHubJs.byteLength < 3 * 1024 * 1024, 'hub.js should stay compact via code-splitting');

  const chunkFiles = readdirSync(join(WEB_ASSETS_DIR, 'chunks')).filter(f => f.endsWith('.js'));
  assert.ok(chunkFiles.length > 0, 'Expected lazy split chunks in dist/hub-web/chunks/');
  const largeChunk = chunkFiles.find(f => readFileSync(join(WEB_ASSETS_DIR, 'chunks', f)).byteLength >= 2048);
  assert.ok(largeChunk, 'Expected at least one compressible chunk >= 2 KiB');
  const chunkRes = await rawGzipGet(`/assets/chunks/${largeChunk}`);
  assert.equal(chunkRes.statusCode, 200);
  assert.equal(chunkRes.headers['content-encoding'], 'gzip');
  assert.equal(chunkRes.headers['cache-control'], 'public, max-age=31536000, immutable');
});
