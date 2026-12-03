#!/usr/bin/env node
/**
 * Local global-install helper for Newview's Local Testing Workbench (PR 4A-2).
 *
 * Security & Windows Node 22 invariants:
 * - Reads selected package filename from `NEWVIEW_ACTION_PARAM_PACKAGEFILE` (and optional
 *   `NEWVIEW_ACTION_PARAM_PACKAGEFILE_SHA256` for TOCTOU verification).
 * - Strictly confines the resolved realpath inside `<repoRoot>/.newview-packs/` (rejecting
 *   path traversal, symlinks, and non-`.tgz` files).
 * - Runs `verifyHubTarballStatic` before installing.
 * - Spawns `process.execPath` on `npm-cli.js` with `['install', '-g', '--ignore-scripts', absTgz]`
 *   and `shell: false`, with brief Windows `EBUSY`/`EPERM` retries.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveNpmCliJs } from './pack-local-cli.mjs';
import { verifyHubTarballStatic } from './verify-hub-bundle.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function normalizeForPrefix(p) {
  const r = resolve(p);
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

export function validatePackArtifactSelection(rootDir, rawFileName, expectedSha256) {
  const fileName = String(rawFileName || '').trim();
  if (!fileName || fileName.includes('/') || fileName.includes('\\') || fileName.includes('..')) {
    throw new Error('Invalid package filename. Select a single .tgz filename inside .newview-packs/.');
  }
  if (!fileName.endsWith('.tgz')) {
    throw new Error(`Selected file "${fileName}" is not a .tgz package.`);
  }

  const packsDir = join(rootDir, '.newview-packs');
  if (!existsSync(packsDir)) {
    throw new Error('Directory .newview-packs/ does not exist yet. Run "Build & Pack Local CLI" first.');
  }
  const packsLstat = lstatSync(packsDir);
  if (packsLstat.isSymbolicLink() || !packsLstat.isDirectory()) {
    throw new Error('Refusing to read from symlinked or non-directory .newview-packs/.');
  }

  const candidatePath = join(packsDir, fileName);
  if (!existsSync(candidatePath)) {
    throw new Error(`Package file not found: .newview-packs/${fileName}`);
  }
  const fileLstat = lstatSync(candidatePath);
  if (fileLstat.isSymbolicLink() || !fileLstat.isFile()) {
    throw new Error(`Refusing to install symbolic link or non-regular file: ${fileName}`);
  }

  const packsReal = normalizeForPrefix(realpathSync(packsDir));
  const candidateReal = normalizeForPrefix(realpathSync(candidatePath));
  const prefix = packsReal.endsWith(sep) ? packsReal : `${packsReal}${sep}`;
  if (!candidateReal.startsWith(prefix)) {
    throw new Error('Selected package escapes .newview-packs/ confinement boundary.');
  }

  const bytes = readFileSync(candidatePath);
  const actualSha256 = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  if (expectedSha256 && expectedSha256.trim() && expectedSha256.trim() !== actualSha256) {
    throw new Error(
      `SHA-256 mismatch for "${fileName}" (expected ${expectedSha256.trim()}, got ${actualSha256}). The tarball changed after confirmation.`,
    );
  }

  verifyHubTarballStatic(candidatePath);
  return { absPath: realpathSync(candidatePath), sha256: actualSha256, sizeBytes: bytes.byteLength };
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function parseCliFileArg(argv) {
  const idx = argv.indexOf('--file');
  if (idx >= 0 && argv[idx + 1]) return argv[idx + 1];
  return '';
}

function main() {
  const fileName = process.env.NEWVIEW_ACTION_PARAM_PACKAGEFILE || parseCliFileArg(process.argv);
  const expectedSha256 = process.env.NEWVIEW_ACTION_PARAM_PACKAGEFILE_SHA256 || '';

  if (!fileName) {
    throw new Error(
      'Missing package selection (NEWVIEW_ACTION_PARAM_PACKAGEFILE). Pick a .tgz version in the Local Workbench dropdown or pass --file <name>.',
    );
  }

  const validated = validatePackArtifactSelection(repoRoot, fileName, expectedSha256);
  const npmCliJs = resolveNpmCliJs();

  console.log(`[install-local-cli] Verified ${fileName} (${validated.sha256}).`);
  console.log('[install-local-cli] Installing globally with --ignore-scripts…');

  const maxAttempts = process.platform === 'win32' ? 3 : 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const res = spawnSync(
      process.execPath,
      [npmCliJs, 'install', '-g', '--ignore-scripts', validated.absPath],
      {
        cwd: repoRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      },
    );
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    if (!res.error && res.status === 0) {
      console.log(`[install-local-cli] Installed ${fileName} globally.`);
      return;
    }
    const combined = `${res.error?.message ?? ''}\n${res.stderr ?? ''}\n${res.stdout ?? ''}`;
    const isWinLock = process.platform === 'win32' && /\b(EBUSY|EPERM|EACCES)\b/i.test(combined);
    if (isWinLock && attempt < maxAttempts) {
      console.warn(`[install-local-cli] File busy on Windows (attempt ${attempt}/${maxAttempts}); retrying in 600ms…`);
      sleepSync(600);
      continue;
    }
    if (isWinLock) {
      throw new Error(
        `npm install -g failed due to a Windows file lock (EBUSY/EPERM). Close other running 'newview' terminals or click "Restart Hub" after retrying.`,
      );
    }
    throw new Error(res.error?.message || `npm install -g exited with code ${res.status ?? 1}`);
  }
}

const isDirectExecution =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isDirectExecution) {
  try {
    main();
  } catch (err) {
    console.error(`[install-local-cli] Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
