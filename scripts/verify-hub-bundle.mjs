#!/usr/bin/env node
/**
 * Self-contained `@newview/cli` + Local Review Hub tarball verifier (R002, R035, REL-04).
 *
 * Usage:
 *   node scripts/verify-hub-bundle.mjs <path-to-tgz> [--smoke-worker] [--smoke-hub]
 *
 * Default mode (used in release.yml `attest-publish`, R002):
 *   - Pure Node (`node:zlib` + pure-JS tar parser), ZERO child processes, ZERO candidate code execution.
 *   - Verifies required files, zero runtime `@newview/*` / external dependencies, zero `.node`/`.map`/`meta-*.json`,
 *     complete `THIRD_PARTY_NOTICES.txt` (including Oniguruma, zero `@vscode/codicons`), and zero `--vscode-*`/`.codicon` leaks.
 *
 * Optional flags (used in CI & local validation):
 *   --smoke-worker  Extracts tarball into an isolated temp dir (zero `node_modules`) and runs live Worker RPCs
 *                   (`ping`, `updateHostConfig`, `validateGuide`, `walkthrough.contextForStep` via lazy `o200kTokenizer.cjs`, `shutdown`).
 *   --smoke-hub     Starts the extracted CLI `newview hub --port 0 --no-open --json` in an isolated zero-`node_modules` temp dir
 *                   and verifies Host rejection, unauth 401, HMAC health, single-use `#auth` exchange & replay rejection,
 *                   Bearer SSE + `/api/intent`, CLI `/api/shutdown` Origin rejection, and clean shutdown removing `hub.json`.
 */
import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { gunzipSync } from 'node:zlib';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function parseTarBuffer(tarBuf) {
  const entries = new Map();
  let offset = 0;
  let paxPath = null;
  let gnuLongName = null;

  const readString = (buf, start, len) => {
    let end = start;
    const max = start + len;
    while (end < max && buf[end] !== 0) end++;
    return buf.subarray(start, end).toString('utf8');
  };

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const rawName = readString(header, 0, 100);
    const sizeStr = readString(header, 124, 12).trim();
    const size = sizeStr ? Number.parseInt(sizeStr, 8) : 0;
    const typeFlag = String.fromCharCode(header[156] || 48);
    const prefix = readString(header, 345, 155);
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (!Number.isFinite(size) || size < 0 || dataEnd > tarBuf.length) {
      throw new Error(`Corrupted tar entry size (${sizeStr}) at offset ${offset}`);
    }
    const content = tarBuf.subarray(dataStart, dataEnd);
    const paddedSize = Math.ceil(size / 512) * 512;
    offset = dataStart + paddedSize;

    if (typeFlag === 'x') {
      // PAX extended header
      const text = content.toString('utf8');
      let pos = 0;
      while (pos < text.length) {
        const sp = text.indexOf(' ', pos);
        if (sp < 0) break;
        const recLen = Number.parseInt(text.slice(pos, sp), 10);
        if (!Number.isFinite(recLen) || recLen <= 0) break;
        const rec = text.slice(sp + 1, pos + recLen).replace(/\n$/, '');
        if (rec.startsWith('path=')) {
          paxPath = rec.slice('path='.length);
        }
        pos += recLen;
      }
      continue;
    }
    if (typeFlag === 'L') {
      gnuLongName = content.toString('utf8').replace(/\0+$/, '');
      continue;
    }

    const combinedName = paxPath ?? gnuLongName ?? (prefix ? `${prefix}/${rawName}` : rawName);
    paxPath = null;
    gnuLongName = null;

    if (typeFlag === '5' || combinedName.endsWith('/')) continue;
    const normalized = combinedName.replace(/^\.\//, '');
    if (normalized.includes('..') || normalized.startsWith('/') || normalized.includes('\\')) {
      throw new Error(`Unsafe tar member path: ${combinedName}`);
    }
    if (entries.has(normalized)) {
      throw new Error(`Duplicate tar member path: ${normalized}`);
    }
    entries.set(normalized, Buffer.from(content));
  }

  return entries;
}

function assertCondition(cond, message) {
  if (!cond) {
    throw new Error(`Hub bundle verification failed: ${message}`);
  }
}

export function verifyHubTarballStatic(tgzPath) {
  assertCondition(existsSync(tgzPath), `Tarball does not exist: ${tgzPath}`);
  const gz = readFileSync(tgzPath);
  const tarBuf = gunzipSync(gz);
  const entries = parseTarBuffer(tarBuf);

  const requiredFiles = [
    'package/package.json',
    'package/README.md',
    'package/dist/cli.js',
    'package/dist/index.js',
    'package/dist/index.d.ts',
    'package/dist/newviewWorker.js',
    'package/dist/o200kTokenizer.cjs',
    'package/dist/hub-web/index.html',
    'package/dist/hub-web/hub.js',
    'package/dist/hub-web/hub.css',
    'package/dist/hub-web/manifest.webmanifest',
    'package/dist/hub-web/newview-icon.svg',
    'package/dist/hub-web/icon-192.png',
    'package/dist/hub-web/icon-512.png',
    'package/dist/schemas/guide.schema.json',
    'package/dist/schemas/protocol/result.schema.json',
    'package/skills/newview-author/SKILL.md',
    'package/skills/newview-author/references/git-workflow.md',
    'package/skills/newview-author/references/guide-format.md',
    'package/skills/newview-author/scripts/anchor.mjs',
    'package/skills/newview-review/SKILL.md',
    'package/skills/newview-review/references/evidence.md',
    'package/LICENSE',
    'package/NOTICE',
    'package/THIRD_PARTY_NOTICES.txt',
  ];

  for (const reqFile of requiredFiles) {
    assertCondition(entries.has(reqFile), `Missing required tarball entry: ${reqFile}`);
  }
  assertCondition(!entries.has('package/dist/testing.js'), 'Unshipped test helper dist/testing.js leaked into tarball');
  assertCondition(!entries.has('package/dist/newviewWorker.cjs'), 'Legacy CJS worker dist/newviewWorker.cjs leaked into tarball');
  const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  for (const pngFile of ['package/dist/hub-web/icon-192.png', 'package/dist/hub-web/icon-512.png']) {
    const buf = entries.get(pngFile);
    assertCondition(
      buf && buf.byteLength >= 64 && buf.subarray(0, 8).equals(PNG_SIG),
      `Invalid PNG header in tarball entry: ${pngFile}`,
    );
  }

  let hasOnigurumaWasm = false;
  for (const [name, buf] of entries.entries()) {
    assertCondition(!name.endsWith('.node'), `Disallowed native binary in tarball: ${name}`);
    assertCondition(!name.endsWith('.map'), `Disallowed source map in tarball: ${name}`);
    assertCondition(!name.endsWith('.tsbuildinfo'), `Disallowed TypeScript buildinfo in tarball: ${name}`);
    assertCondition(!/\/meta-[^/]+\.json$/i.test(name), `Disallowed esbuild metafile in tarball: ${name}`);
    assertCondition(!name.includes('/node_modules/'), `Disallowed node_modules directory in tarball: ${name}`);
    if (
      name.endsWith('.wasm') ||
      (name.startsWith('package/dist/hub-web/') &&
        name.endsWith('.js') &&
        buf.byteLength > 200_000 &&
        /AGFzbQE[A-Za-z0-9+/]{100000}/.test(buf.toString('latin1')))
    ) {
      hasOnigurumaWasm = true;
    }
  }

  const pkgJson = JSON.parse(entries.get('package/package.json').toString('utf8'));
  assertCondition(pkgJson.name === '@newview/cli', `Expected package name @newview/cli, got ${pkgJson.name}`);
  for (const depField of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
    const map = pkgJson[depField];
    if (!map || typeof map !== 'object') continue;
    for (const depName of Object.keys(map)) {
      assertCondition(
        !depName.startsWith('@newview/'),
        `Tarball package.json must not declare unpublished workspace runtime dep ${depName} in ${depField}`,
      );
    }
  }
  assertCondition(
    !pkgJson.dependencies || Object.keys(pkgJson.dependencies).length === 0,
    `Expected zero runtime dependencies in self-contained @newview/cli tarball, found: ${Object.keys(pkgJson.dependencies ?? {}).join(', ')}`,
  );

  // Verify legal notices
  const notices = entries.get('package/THIRD_PARTY_NOTICES.txt').toString('utf8');
  assertCondition(notices.length > 500, 'THIRD_PARTY_NOTICES.txt appears empty or truncated');
  assertCondition(/@shikijs\/core|shiki@/i.test(notices) && /\bMIT\b/.test(notices), 'THIRD_PARTY_NOTICES.txt missing Shiki MIT notice');
  if (hasOnigurumaWasm) {
    assertCondition(/oniguruma/i.test(notices) && /BSD-2-Clause/i.test(notices), 'THIRD_PARTY_NOTICES.txt missing Oniguruma BSD-2-Clause notice');
  } else {
    assertCondition(/@shikijs\/engine-javascript/i.test(notices), 'THIRD_PARTY_NOTICES.txt missing @shikijs/engine-javascript MIT notice');
  }
  assertCondition(!notices.includes('@vscode/codicons'), 'THIRD_PARTY_NOTICES.txt must not reference retired @vscode/codicons');
  assertCondition(!notices.includes('CC-BY-4.0'), 'THIRD_PARTY_NOTICES.txt must not include retired CC-BY-4.0 exception');

  // Verify zero VS Code CSS / Codicon leaks across ALL Hub web assets (entry + lazy chunks)
  const hubCss = entries.get('package/dist/hub-web/hub.css').toString('utf8');
  const hubJsBuf = entries.get('package/dist/hub-web/hub.js');
  const hubJs = hubJsBuf.toString('utf8');
  assertCondition(!hubCss.includes('--vscode-'), 'hub.css contains forbidden --vscode-* token');
  assertCondition(!hubCss.includes('.codicon'), 'hub.css contains forbidden .codicon class');
  assertCondition(!hubJs.includes('--vscode-'), 'hub.js contains forbidden --vscode-* token');
  assertCondition(
    hubJsBuf.byteLength < 3 * 1024 * 1024,
    `hub.js startup bundle unexpectedly bloated (${(hubJsBuf.byteLength / (1024 * 1024)).toFixed(2)} MiB >= 3 MiB); ensure esbuild code-splitting keeps Shiki grammars in chunks/`,
  );

  let chunkCount = 0;
  for (const [entryName, entryBuf] of entries.entries()) {
    if (!entryName.startsWith('package/dist/hub-web/chunks/')) continue;
    chunkCount++;
    if (entryName.endsWith('.js') || entryName.endsWith('.css')) {
      const text = entryBuf.toString('utf8');
      assertCondition(!text.includes('--vscode-'), `${entryName} contains forbidden --vscode-* token`);
      assertCondition(!text.includes('.codicon'), `${entryName} contains forbidden .codicon class`);
    }
  }
  assertCondition(chunkCount > 0, 'Expected code-split lazy chunks under package/dist/hub-web/chunks/');

  // When invoked inside the monorepo checkout, also verify @newview/ui dist and metafile lazy tokenizer split
  const uiDistDir = join(repoRoot, 'packages/ui/dist');
  if (existsSync(uiDistDir)) {
    const checkDir = dir => {
      for (const d of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, d.name);
        if (d.isDirectory()) checkDir(p);
        else if (/\.(css|js)$/.test(d.name)) {
          const text = readFileSync(p, 'utf8');
          assertCondition(!text.includes('--vscode-'), `packages/ui/dist file leaks --vscode-*: ${p}`);
          assertCondition(!text.includes('.codicon'), `packages/ui/dist file leaks .codicon: ${p}`);
        }
      }
    };
    checkDir(uiDistDir);
  }
  for (const metaName of ['meta-cli.json', 'meta-worker.json']) {
    const metaPath = join(repoRoot, 'packages/cli/dist', metaName);
    if (existsSync(metaPath)) {
      const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
      const hasTokenizer = Object.keys(meta.inputs ?? {}).some(k => k.includes('gpt-tokenizer'));
      assertCondition(!hasTokenizer, `${metaName} must NOT inline gpt-tokenizer (R035 lazy chunk invariant)`);
    }
  }

  return entries;
}

function extractEntries(entries, destDir) {
  for (const [relPath, buf] of entries.entries()) {
    const target = join(destDir, ...relPath.split('/'));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, buf);
  }
}

async function smokeTestWorker(pkgDir) {
  const workerPath = join(pkgDir, 'dist', 'newviewWorker.js');
  const cancelBuffer = new SharedArrayBuffer(16);
  const worker = new Worker(workerPath, {
    workerData: {
      lane: 'interactive',
      cancelBuffer,
      initialConfig: {
        gitBinaryPath: null,
        isTrusted: false,
        baseBranch: 'main',
        trustedFilterRepos: [],
        trustedWorkspaceRoots: [],
        configEpoch: 1,
      },
    },
  });

  const rpc = (op, extra = {}) =>
    new Promise((resolvePromise, rejectPromise) => {
      const id = Math.floor(Math.random() * 1_000_000) + 1;
      const timer = setTimeout(() => rejectPromise(new Error(`Worker RPC "${op}" timed out`)), 15_000);
      const onMsg = msg => {
        if (msg?.id !== id) return;
        clearTimeout(timer);
        worker.off('message', onMsg);
        if (!msg.ok) rejectPromise(new Error(`Worker RPC "${op}" failed: ${msg.error}`));
        else resolvePromise(msg.result);
      };
      worker.on('message', onMsg);
      worker.postMessage({ id, cancelGen: 0, op, ...extra });
    });

  try {
    const ping = await rpc('ping');
    assertCondition(ping?.lane === 'interactive', 'Worker ping returned unexpected lane');

    await rpc('updateHostConfig', {
      config: {
        gitBinaryPath: null,
        isTrusted: false,
        baseBranch: 'main',
        trustedFilterRepos: [],
        trustedWorkspaceRoots: [],
        configEpoch: 2,
      },
    });

    const sampleGuideYaml = [
      'schemaVersion: 1',
      'id: smoke-guide',
      'changeId: smoke-change',
      'repo: demo',
      'title: Smoke Guide',
      'purpose: Verify worker schema validation and lazy o200k tokenizer without node_modules.',
      'comparison: { base: "7dc87a24f339688f90eb5614df7468892fc600d1" }',
      'entry: step-1',
      'refs:',
      '  r1:',
      '    kind: text',
      '    path: README.md',
      '    symbol: null',
      '    before: null',
      '    after:',
      '      blob: "1111111111111111111111111111111111111111"',
      '      lines: [1, 1]',
      '      anchor:',
      '        algorithm: lines-v1',
      '        digest: "sha256:0000000000000000000000000000000000000000000000000000000000000000"',
      'steps:',
      '  - id: step-1',
      '    title: First step',
      '    body: Smoke test body explaining the change.',
      '    refs: [r1]',
      '',
    ].join('\n');

    const val = await rpc('validateGuide', { params: { source: sampleGuideYaml, file: 'smoke.newview.yaml' } });
    assertCondition(
      val?.valid === true && val?.guideId === 'smoke-guide',
      `Worker validateGuide failed: ${JSON.stringify(val)}`,
    );

    // Exercise real lazy o200kTokenizer.cjs loading via `walkthrough.contextForStep` with zero node_modules!
    const ctx = await rpc('walkthrough.contextForStep', {
      params: {
        cwd: pkgDir,
        guide: {
          schemaVersion: 1,
          id: 'smoke-guide',
          changeId: 'smoke-change',
          repo: 'demo',
          title: 'Smoke Guide',
          purpose: 'Verify o200k tokenizer chunk loads cleanly without node_modules.',
          comparison: { base: '7dc87a24f339688f90eb5614df7468892fc600d1' },
          entry: 'step-1',
          refs: {},
          steps: [{ id: 'step-1', title: 'First step', body: 'Hello from zero-node_modules worker!' }],
        },
        baseBranch: 'main',
        projectId: 'smoke',
        isDraft: false,
        stepId: 'step-1',
        documentVersion: 1,
        diffFiles: [],
      },
    });
    assertCondition(
      ctx?.tokenizer === 'o200k_base' && typeof ctx?.counts?.yaml === 'number' && ctx.counts.yaml > 0,
      `Worker o200k tokenizer smoke check failed: ${JSON.stringify(ctx)}`,
    );

    await rpc('shutdown');
  } finally {
    await worker.terminate();
  }
}

function rawHttpRequest({ port, method, path, headers = {}, body }) {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path,
        headers: {
          ...headers,
          ...(body !== undefined ? { 'Content-Length': String(Buffer.byteLength(body, 'utf8')) } : {}),
        },
        timeout: 5000,
      },
      res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          resolvePromise({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', rejectPromise);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function smokeTestHub(pkgDir, runtimeDir) {
  const cliJs = join(pkgDir, 'dist', 'cli.js');
  const child = spawn(process.execPath, [cliJs, 'hub', '--port', '0', '--no-open', '--json'], {
    cwd: pkgDir,
    env: {
      ...process.env,
      NEWVIEW_HUB_RUNTIME_DIR: runtimeDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdoutBuf = '';
  let stderrBuf = '';
  const startupLine = await new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(
      () => rejectPromise(new Error(`Hub CLI startup timed out. stderr: ${stderrBuf}`)),
      20_000,
    );
    child.stdout.on('data', chunk => {
      stdoutBuf += chunk.toString('utf8');
      const nl = stdoutBuf.indexOf('\n');
      if (nl >= 0) {
        clearTimeout(timer);
        resolvePromise(stdoutBuf.slice(0, nl));
      }
    });
    child.stderr.on('data', chunk => {
      stderrBuf += chunk.toString('utf8');
    });
    child.on('exit', code => {
      clearTimeout(timer);
      rejectPromise(new Error(`Hub CLI exited prematurely (${code}). stderr: ${stderrBuf}`));
    });
  });

  try {
    const startup = JSON.parse(startupLine);
    assertCondition(startup.command === 'hub' && startup.exitCode === 0, `Unexpected startup JSON: ${startupLine}`);
    assertCondition(startup.data?.running === true && typeof startup.data?.port === 'number', 'Missing running/port in startup JSON');
    assertCondition(!startupLine.includes('#auth=') && !startupLine.includes('instanceToken'), 'Startup JSON leaked secret token!');

    const port = startup.data.port;
    const host = `127.0.0.1:${port}`;

    // 1. Foreign Host & localhost Host must both be rejected (403)
    const badHost = await rawHttpRequest({ port, method: 'GET', path: '/', headers: { Host: `evil.example:${port}` } });
    assertCondition(badHost.statusCode === 403, `Expected 403 for foreign Host, got ${badHost.statusCode}`);
    const localhostHost = await rawHttpRequest({ port, method: 'GET', path: '/', headers: { Host: `localhost:${port}` } });
    assertCondition(localhostHost.statusCode === 403, `Expected 403 for localhost Host, got ${localhostHost.statusCode}`);

    // 2. Unauthenticated Browser API must fail 401
    const unauth = await rawHttpRequest({ port, method: 'GET', path: '/api/events', headers: { Host: host } });
    assertCondition(unauth.statusCode === 401, `Expected 401 for unauthenticated /api/events, got ${unauth.statusCode}`);

    // 3. Verify hub.json + HMAC /api/health
    const stateFile = join(runtimeDir, 'hub.json');
    assertCondition(existsSync(stateFile), 'Missing hub.json in runtime dir');
    const hubState = JSON.parse(readFileSync(stateFile, 'utf8'));
    const nonce = randomBytes(20).toString('base64url');
    const health = await rawHttpRequest({
      port,
      method: 'GET',
      path: `/api/health?nonce=${encodeURIComponent(nonce)}`,
      headers: { Host: host },
    });
    assertCondition(health.statusCode === 200, `Expected 200 on /api/health, got ${health.statusCode}`);
    const healthJson = JSON.parse(health.text);
    const expectedHmac = createHmac('sha256', hubState.instanceToken)
      .update(`${nonce}:${hubState.pid}:${port}`)
      .digest('hex');
    assertCondition(healthJson.hmac === expectedHmac, 'HMAC mismatch on /api/health');

    // 4. Mint single-use authCode via CLI /api/open, exchange for Bearer, reject replay
    const openRes = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/open',
      headers: {
        Host: host,
        Authorization: `Bearer ${hubState.instanceToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    assertCondition(openRes.statusCode === 200, `Expected 200 on /api/open, got ${openRes.statusCode}`);
    const authCode = JSON.parse(openRes.text).authCode;
    assertCondition(typeof authCode === 'string' && authCode.length >= 32, 'Missing authCode from /api/open');

    const exch1 = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/auth/exchange',
      headers: {
        Host: host,
        Origin: `http://${host}`,
        'Sec-Fetch-Site': 'same-origin',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ code: authCode }),
    });
    assertCondition(exch1.statusCode === 200, `Expected 200 on /api/auth/exchange, got ${exch1.statusCode}`);
    const bearer = JSON.parse(exch1.text).bearerToken;
    assertCondition(typeof bearer === 'string' && bearer.length >= 32, 'Missing bearerToken');

    const exchReplay = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/auth/exchange',
      headers: {
        Host: host,
        Origin: `http://${host}`,
        'Sec-Fetch-Site': 'same-origin',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ code: authCode }),
    });
    assertCondition(exchReplay.statusCode === 401, `Expected 401 on authCode replay, got ${exchReplay.statusCode}`);

    // 5. Intent round-trip with Bearer token
    const intentRes = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/intent',
      headers: {
        Host: host,
        Origin: `http://${host}`,
        'Sec-Fetch-Site': 'same-origin',
        Authorization: `Bearer ${bearer}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ surface: 'hub', intent: { type: 'ready' } }),
    });
    assertCondition(intentRes.statusCode === 200, `Expected 200 on /api/intent, got ${intentRes.statusCode}`);

    // 6. CLI /api/shutdown MUST reject Origin header (403), then succeed without Origin (200)
    const badShutdown = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/shutdown',
      headers: {
        Host: host,
        Origin: `http://${host}`,
        Authorization: `Bearer ${hubState.instanceToken}`,
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    assertCondition(badShutdown.statusCode === 403, `Expected 403 on /api/shutdown with Origin, got ${badShutdown.statusCode}`);

    const exitPromise = new Promise(resolveExit => child.once('exit', code => resolveExit(code)));
    const okShutdown = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/shutdown',
      headers: {
        Host: host,
        Authorization: `Bearer ${hubState.instanceToken}`,
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    assertCondition(okShutdown.statusCode === 200, `Expected 200 on /api/shutdown, got ${okShutdown.statusCode}`);

    const exitCode = await Promise.race([
      exitPromise,
      new Promise((_, rej) => setTimeout(() => rej(new Error('Hub process did not exit after /api/shutdown')), 10_000)),
    ]);
    assertCondition(exitCode === 0, `Expected clean exit code 0 after shutdown, got ${exitCode}`);
    assertCondition(!existsSync(stateFile), 'hub.json was not removed after graceful shutdown');
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
    }
  }
}

async function main() {
  const args = process.argv.slice(2);
  const tgzPath = args.find(a => !a.startsWith('--'));
  const smokeWorker = args.includes('--smoke-worker');
  const smokeHub = args.includes('--smoke-hub');

  if (!tgzPath) {
    console.error('Usage: node scripts/verify-hub-bundle.mjs <path-to-tgz> [--smoke-worker] [--smoke-hub]');
    process.exit(2);
  }

  const entries = verifyHubTarballStatic(resolve(tgzPath));
  console.log(`Static tarball verification passed (${entries.size} entries, 0 runtime deps, 0 leaks).`);

  if (smokeWorker || smokeHub) {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'newview-hub-verify-'));
    try {
      const extractDir = join(tmpRoot, 'extracted');
      extractEntries(entries, extractDir);
      const pkgDir = join(extractDir, 'package');
      if (smokeWorker) {
        await smokeTestWorker(pkgDir);
        console.log('Zero-node_modules Worker + lazy o200k tokenizer smoke test passed.');
      }
      if (smokeHub) {
        const runtimeDir = join(tmpRoot, 'runtime');
        await smokeTestHub(pkgDir, runtimeDir);
        console.log('Zero-node_modules Local Review Hub security & lifecycle smoke test passed.');
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  await main();
}
