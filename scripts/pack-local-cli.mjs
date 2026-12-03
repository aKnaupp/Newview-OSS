#!/usr/bin/env node
/**
 * Local packaging helper for Newview's Local Testing Workbench (PR 4A-2).
 *
 * Security & Windows Node 22 invariants:
 * - Resolves npm's JavaScript entrypoint (`npm-cli.js`) directly and spawns `process.execPath`
 *   with `shell: false` (never invokes `npm.cmd` or `cmd.exe`, eliminating CVE-2024-27980 EINVAL
 *   and cmd.exe `%VAR%`/`&` path injection).
 * - Builds the monorepo cleanly, packs `@newview/cli` into `.newview-packs/.tmp-<pid>`, verifies
 *   the tarball statically via `verifyHubTarballStatic`, and atomically renames it into
 *   `.newview-packs/newview-cli-<ver>-<branchSlug>-<shortSha>-<YYYYMMDD-HHmmss>.tgz`.
 * - Supports `--build-only` for Step 1 of Developer Mode local-build Hub self-restart.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyHubTarballStatic } from './verify-hub-bundle.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const buildOnly = process.argv.includes('--build-only');

if (process.platform === 'win32') {
  process.env.NoDefaultCurrentDirectoryInExePath = '1';
}

function buildSanitizedGitEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (/^GIT_/i.test(k)) continue;
    env[k] = v;
  }
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_OPTIONAL_LOCKS = '0';
  if (process.platform === 'win32') {
    env.NoDefaultCurrentDirectoryInExePath = '1';
  }
  return env;
}

export function resolveNpmCliJs() {
  const candidates = [];
  const envExec = process.env.npm_execpath;
  if (envExec) {
    const ext = extname(envExec).toLowerCase();
    if (ext === '.js' || ext === '.cjs' || ext === '.mjs') {
      candidates.push(resolve(envExec));
    }
  }
  const nodeDir = dirname(process.execPath);
  candidates.push(
    join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(nodeDir, '..', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  );
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // keep searching
    }
  }
  throw new Error(
    'Unable to locate npm-cli.js next to the active Node.js runtime. Ensure npm is installed alongside Node.js.',
  );
}

function runNodeNpm(npmCliJs, args, cwd) {
  const res = spawnSync(process.execPath, [npmCliJs, ...args], {
    cwd,
    stdio: 'inherit',
    shell: false,
    windowsHide: true,
  });
  if (res.error) {
    throw res.error;
  }
  if (res.status !== 0) {
    throw new Error(`npm ${args.join(' ')} exited with code ${res.status ?? 1}`);
  }
}

function readGitMetadata(cwd) {
  const gitEnv = buildSanitizedGitEnv();
  const safeGit = args => {
    try {
      const res = spawnSync('git', args, {
        cwd,
        env: gitEnv,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        shell: false,
        windowsHide: true,
        timeout: 5_000,
      });
      return res.status === 0 ? res.stdout.trim() : '';
    } catch {
      return '';
    }
  };
  const rawBranch = safeGit(['rev-parse', '--abbrev-ref', 'HEAD']) || 'detached';
  const branchSlug =
    rawBranch
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || 'detached';
  const shortSha = safeGit(['rev-parse', '--short', 'HEAD']).replace(/[^a-f0-9]/gi, '').slice(0, 12) || 'nogit';
  return { branchSlug, shortSha };
}

function formatUtcStamp(date = new Date()) {
  const pad = n => String(n).padStart(2, '0');
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-` +
    `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`
  );
}

function main() {
  const npmCliJs = resolveNpmCliJs();
  console.log(`[pack-local-cli] Building Newview monorepo using ${npmCliJs}…`);
  runNodeNpm(npmCliJs, ['run', 'build'], repoRoot);

  console.log('[pack-local-cli] Refreshing third-party license notices…');
  runNodeNpm(npmCliJs, ['run', 'notices'], repoRoot);

  if (buildOnly) {
    console.log('[pack-local-cli] Monorepo build completed (--build-only).');
    return;
  }

  const cliPkg = JSON.parse(readFileSync(join(repoRoot, 'packages', 'cli', 'package.json'), 'utf8'));
  const version = String(cliPkg.version || '0.0.0').replace(/[^0-9A-Za-z.+-]/g, '');
  const { branchSlug, shortSha } = readGitMetadata(repoRoot);
  const stamp = formatUtcStamp();

  const packsDir = join(repoRoot, '.newview-packs');
  if (existsSync(packsDir)) {
    const st = lstatSync(packsDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Refusing to pack into non-directory or symlink path: ${packsDir}`);
    }
  } else {
    mkdirSync(packsDir, { recursive: true });
  }

  const tmpDir = join(packsDir, `.tmp-${process.pid}-${Date.now()}`);
  mkdirSync(tmpDir, { recursive: true });

  try {
    console.log('[pack-local-cli] Packing @newview/cli into isolated staging directory…');
    runNodeNpm(npmCliJs, ['pack', '-w', '@newview/cli', '--pack-destination', tmpDir], repoRoot);

    const packedFiles = readdirSync(tmpDir).filter(f => f.endsWith('.tgz'));
    if (packedFiles.length !== 1) {
      throw new Error(`Expected exactly 1 packed .tgz in ${tmpDir}, found ${packedFiles.length}.`);
    }
    const stagedTgz = join(tmpDir, packedFiles[0]);

    console.log('[pack-local-cli] Running static Hub bundle verification…');
    verifyHubTarballStatic(stagedTgz);

    const buf = readFileSync(stagedTgz);
    const sha256 = `sha256:${createHash('sha256').update(buf).digest('hex')}`;
    const finalName = `newview-cli-${version}-${branchSlug}-${shortSha}-${stamp}.tgz`;
    const finalPath = join(packsDir, finalName);

    renameSync(stagedTgz, finalPath);
    console.log(`[pack-local-cli] Created verified package: .newview-packs/${finalName}`);
    console.log(`[pack-local-cli] Size: ${(buf.byteLength / (1024 * 1024)).toFixed(2)} MB · ${sha256}`);
  } finally {
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures
    }
  }
}

const isDirectExecution =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isDirectExecution) {
  try {
    main();
  } catch (err) {
    console.error(`[pack-local-cli] Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
