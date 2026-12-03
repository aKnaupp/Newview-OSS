import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gitBlobOid, materializeLock, stringifyCompactYaml } from '../packages/core/dist/index.js';
import { hashWorkingBytesClean, readBlobBytes, readTreeEntry } from '../packages/git/dist/index.js';
import { runCli } from '../packages/cli/dist/index.js';
import { inspectAfterToBeforeMapping, selectionIntersectsNetDiff } from '../packages/engine/dist/index.js';
import { fixtureGitEnv } from './support/git-env.mjs';

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: fixtureGitEnv(),
  }).trim();
}

function initRepo(dir) {
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.name', 'Test User']);
  git(dir, ['config', 'user.email', 'test@example.com']);
}

test('Stage 6 R364/N223/N024: CRLF autocrlf=true authoring normalization and CRLF-committed lock policy verify', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nv-s6-crlf-'));
  try {
    initRepo(dir);
    git(dir, ['config', 'core.autocrlf', 'true']);
    mkdirSync(join(dir, 'src'), { recursive: true });
    mkdirSync(join(dir, '.newview', 'locks'), { recursive: true });

    // Commit LF-normalized file under core.autocrlf=true
    const lfBase = 'line 1\nline 2\nline 3\nline 4\n';
    writeFileSync(join(dir, 'src', 'app.ts'), lfBase, 'utf8');

    // Commit a lock with explicit CRLF bytes (e.g. from older Windows commit) while autocrlf=true is active (N024)
    const cfg = {
      schemaVersion: 1,
      project: { id: 'acme', repositories: { api: {} } },
      repository: { alias: 'api' },
    };
    const mat = materializeLock(cfg);
    const crlfLockYaml = mat.yaml.replace(/\n/g, '\r\n');
    const crlfLockBuf = Buffer.from(crlfLockYaml, 'utf8');
    // Write CRLF file on disk with pin matching raw CRLF blob OID (N024)
    const rawCrlfOid = gitBlobOid(crlfLockBuf);
    writeFileSync(join(dir, '.newview', 'locks', 'v1.yaml'), crlfLockBuf);
    writeFileSync(
      join(dir, '.newview', 'config.yaml'),
      stringifyCompactYaml({
        ...cfg,
        repository: { ...cfg.repository, policyLock: { lock: '.newview/locks/v1.yaml', blob: rawCrlfOid } },
      }),
      'utf8',
    );
    git(dir, ['add', 'src/app.ts', '.newview/config.yaml']);
    git(dir, ['commit', '-m', 'base']);

    // N024: `policy verify` on disk accepts CRLF lock whose raw blob matches pin even when autocrlf=true!
    const verifyCrlf = runCli(['policy', 'verify', '--json'], dir);
    assert.equal(verifyCrlf.exitCode, 0, JSON.stringify(verifyCrlf.diagnostics));

    // N223: Simulate CRLF worktree edit modifying ONLY line 3 (lines 1, 2, 4 unchanged!)
    const crlfWorktree = Buffer.from('line 1\r\nline 2\r\nline 3 EDITED\r\nline 4\r\n', 'utf8');
    const baseEntry = readTreeEntry(dir, 'HEAD', 'src/app.ts');
    const baseBytes = readBlobBytes(dir, baseEntry.oid);
    assert.ok(baseBytes);

    // Clean-normalize CRLF worktree bytes (as authoring.ts now does!)
    const cleanAfter = hashWorkingBytesClean(dir, 'src/app.ts', crlfWorktree, undefined, {
      allowExternalFilters: false,
    }).bytes;

    // Selecting unchanged line 1 MUST return false (R278/N223)!
    assert.equal(selectionIntersectsNetDiff(dir, baseBytes, cleanAfter, 1, 1), false);
    // Selecting edited line 3 MUST return true and NOT claim lines 1..4 as ambiguous before-range!
    assert.equal(selectionIntersectsNetDiff(dir, baseBytes, cleanAfter, 3, 3), true);
    const mapping = inspectAfterToBeforeMapping(dir, baseBytes, cleanAfter, 3, 3);
    assert.deepEqual(mapping.ambiguousPartialHunks, []);
    assert.deepEqual(mapping.range, [3, 3]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
