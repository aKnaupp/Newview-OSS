import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  clearIgnoredCollisionCache,
  detectAssumeUnchangedEdits,
  detectIgnoredCollisions,
  inspectRecoveryJournal,
  preflightRestoreCheckouts,
  preflightSwitchCheckouts,
  restoreCheckoutsFromJournal,
  switchCheckoutsForReview,
} from '../packages/git/dist/index.js';
import { fixtureGitEnv } from './support/git-env.mjs';

function git(cwd, args) {
  return execFileSync('git', ['-c', 'core.autocrlf=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: fixtureGitEnv(),
  }).trim();
}

function initRepo(dir) {
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.name', 'Test User']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'core.autocrlf', 'false']);
}

function commitAll(dir, msg) {
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', msg]);
  return git(dir, ['rev-parse', 'HEAD']);
}

test('Stage 4 R088/N039/N200/N201: skip-worktree/sparse-checkout allowed, assume-unchanged edits blocked & batched fast', () => {
  const root = mkdtempSync(join(tmpdir(), 'nv-s4-r088-'));
  const dir = join(root, 'repo');
  const journalPath = join(root, 'journal.json');
  try {
    mkdirSync(dir, { recursive: true });
    initRepo(dir);
    mkdirSync(join(dir, 'frontend'), { recursive: true });
    mkdirSync(join(dir, 'backend'), { recursive: true });
    writeFileSync(join(dir, 'frontend', 'app.ts'), 'export const ui = 1;\n', 'utf8');
    writeFileSync(join(dir, 'backend', 'srv.ts'), 'export const api = 1;\n', 'utf8');
    writeFileSync(join(dir, 'config.json'), '{"db":"default"}\n', 'utf8');
    for (let i = 0; i < 40; i++) {
      writeFileSync(join(dir, 'frontend', `f${i}.ts`), `export const n = ${i};\n`, 'utf8');
    }
    const baseSha = commitAll(dir, 'base');

    git(dir, ['checkout', '-b', 'review']);
    writeFileSync(join(dir, 'frontend', 'app.ts'), 'export const ui = 2;\n', 'utf8');
    const reviewSha = commitAll(dir, 'review');

    git(dir, ['checkout', 'main']);

    // 1. Sparse checkout (cone mode -> backend/srv.ts gets 'S' skip-worktree and is absent on disk!)
    git(dir, ['sparse-checkout', 'init', '--cone']);
    git(dir, ['sparse-checkout', 'set', 'frontend']);
    assert.equal(existsSync(join(dir, 'backend', 'srv.ts')), false);
    assert.deepEqual(detectAssumeUnchangedEdits(dir), { ok: true, modifiedPaths: [] });

    // Switch and restore MUST succeed in sparse checkout!
    const swSparse = switchCheckoutsForReview([{ alias: 'app', cwd: dir, targetRef: reviewSha }], { journalPath });
    assert.equal(swSparse.ok, true, JSON.stringify(swSparse));
    const restSparse = restoreCheckoutsFromJournal({ journalPath });
    assert.equal(restSparse.ok, true, JSON.stringify(restSparse));

    // Disable sparse checkout for assume-unchanged batch test
    git(dir, ['sparse-checkout', 'disable']);

    // 2. Mark 40 files --assume-unchanged (unmodified) -> batched hashing completes quickly with 0 modified!
    const batchPaths = Array.from({ length: 40 }, (_, i) => `frontend/f${i}.ts`);
    git(dir, ['update-index', '--assume-unchanged', ...batchPaths]);
    const t0 = Date.now();
    const batchRes = detectAssumeUnchangedEdits(dir);
    const elapsed = Date.now() - t0;
    assert.deepEqual(batchRes, { ok: true, modifiedPaths: [] });
    assert.ok(elapsed < 5000, `batched detectAssumeUnchangedEdits took too long: ${elapsed}ms`);

    // 3. Modify one --assume-unchanged file -> MUST be detected & block switch!
    git(dir, ['update-index', '--assume-unchanged', 'config.json']);
    writeFileSync(join(dir, 'config.json'), '{"db":"local-override"}\n', 'utf8');
    const editedRes = detectAssumeUnchangedEdits(dir);
    assert.equal(editedRes.ok, true);
    assert.deepEqual(editedRes.modifiedPaths, ['config.json']);
    const issues = preflightSwitchCheckouts([{ alias: 'app', cwd: dir, targetRef: reviewSha }], {}, journalPath);
    assert.ok(issues.some(i => i.code === 'worktree.assume-unchanged-modified'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Stage 4 R086/N041/N202: collapsed ignored directory with non-colliding tracked sibling does not false-block switch or restore', () => {
  const root = mkdtempSync(join(tmpdir(), 'nv-s4-r086-'));
  const dir = join(root, 'repo');
  const journalPath = join(root, 'journal.json');
  try {
    mkdirSync(dir, { recursive: true });
    initRepo(dir);
    mkdirSync(join(dir, 'logs'), { recursive: true });
    writeFileSync(join(dir, '.gitignore'), '*.o\n*.log\n', 'utf8');
    writeFileSync(join(dir, 'logs', 'README.md'), 'keep logs dir\n', 'utf8');
    const baseSha = commitAll(dir, 'base with logs/README.md');

    git(dir, ['checkout', '-b', 'review']);
    mkdirSync(join(dir, 'build'), { recursive: true });
    writeFileSync(join(dir, 'build', 'README.md'), 'build docs\n', 'utf8');
    git(dir, ['rm', 'logs/README.md']);
    const reviewSha = commitAll(dir, 'review adds build/README.md and removes logs/README.md');

    git(dir, ['checkout', 'main']);
    // Local ignored artifacts in BOTH build/ and logs/ plus WIP tracked edit
    mkdirSync(join(dir, 'build'), { recursive: true });
    writeFileSync(join(dir, 'build', 'out.o'), 'binary obj\n', 'utf8');
    writeFileSync(join(dir, 'logs', 'server.log'), 'runtime log\n', 'utf8');
    writeFileSync(join(dir, 'wip.txt'), 'my work\n', 'utf8');

    clearIgnoredCollisionCache();
    assert.deepEqual(detectIgnoredCollisions(dir, reviewSha), { ok: true, collisions: [] });

    // Switch MUST succeed and preserve build/out.o and logs/server.log!
    const sw = switchCheckoutsForReview([{ alias: 'app', cwd: dir, targetRef: reviewSha }], { journalPath });
    assert.equal(sw.ok, true, JSON.stringify(sw));
    assert.equal(readFileSync(join(dir, 'build', 'out.o'), 'utf8'), 'binary obj\n');
    assert.equal(readFileSync(join(dir, 'logs', 'server.log'), 'utf8'), 'runtime log\n');

    // Restore MUST ALSO succeed (previously blocked by `logs/` false collision!) and restore wip.txt!
    const rest = restoreCheckoutsFromJournal({ journalPath });
    assert.equal(rest.ok, true, JSON.stringify(rest));
    assert.equal(readFileSync(join(dir, 'wip.txt'), 'utf8'), 'my work\n');
    assert.equal(readFileSync(join(dir, 'logs', 'server.log'), 'utf8'), 'runtime log\n');

    // Real collision (local ignored file at exact target tracked path) MUST STILL be detected!
    writeFileSync(join(dir, '.gitignore'), '*.o\n*.log\nbuild/\n', 'utf8');
    writeFileSync(join(dir, 'build', 'README.md'), 'local ignored readme\n', 'utf8');
    clearIgnoredCollisionCache();
    const realCol = detectIgnoredCollisions(dir, reviewSha);
    assert.equal(realCol.ok, true);
    assert.ok(realCol.collisions.includes('build/README.md'), JSON.stringify(realCol));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Stage 4 R083/N042/N207 & 04-decisiones:267: live PID lock never auto-reclaimed, partial clone fails closed', () => {
  const root = mkdtempSync(join(tmpdir(), 'nv-s4-r083-'));
  const dir = join(root, 'repo');
  const journalPath = join(root, 'journal.json');
  try {
    mkdirSync(dir, { recursive: true });
    initRepo(dir);
    writeFileSync(join(dir, 'a.txt'), 'v1\n', 'utf8');
    commitAll(dir, 'base');
    git(dir, ['checkout', '-b', 'review']);
    writeFileSync(join(dir, 'a.txt'), 'v2\n', 'utf8');
    const reviewSha = commitAll(dir, 'review');
    git(dir, ['checkout', 'main']);

    // Write a lock held by a LIVE PID (process.pid) with a 20-minute-old startedAt/heartbeatAt
    const oldIso = new Date(Date.now() - 20 * 60 * 1000).toISOString();
    writeFileSync(
      `${journalPath}.lock`,
      JSON.stringify({ pid: process.pid, operationId: 'other-op', startedAt: oldIso, heartbeatAt: oldIso, hostToken: 'other-host' }),
      'utf8',
    );

    const blocked = switchCheckoutsForReview([{ alias: 'app', cwd: dir, targetRef: reviewSha }], { journalPath });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.issues[0]?.code, 'worktree.locked');
    assert.equal(blocked.issues[0]?.staleLockSuspected, true);

    // Explicit user-confirmed takeover succeeds!
    const taken = switchCheckoutsForReview([{ alias: 'app', cwd: dir, targetRef: reviewSha }], {
      journalPath,
      forceTakeOverLock: true,
    });
    assert.equal(taken.ok, true, JSON.stringify(taken));
    assert.equal(restoreCheckoutsFromJournal({ journalPath }).ok, true);

    // Partial clone fails closed in preflight before stashing
    git(dir, ['config', 'extensions.partialClone', 'origin']);
    git(dir, ['config', 'remote.origin.promisor', 'true']);
    const partialIssues = preflightSwitchCheckouts([{ alias: 'app', cwd: dir, targetRef: reviewSha }], {}, journalPath);
    assert.ok(partialIssues.some(i => i.code === 'git.partial-clone'), JSON.stringify(partialIssues));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Stage 4 R096/R097/N054/N203/N204/N209: untouched pending, post-drop branch, residual repair, and .gitignore tolerance', () => {
  const root = mkdtempSync(join(tmpdir(), 'nv-s4-recovery-'));
  const webDir = join(root, 'web');
  const apiDir = join(root, 'api');
  const journalPath = join(root, 'journal.json');
  try {
    mkdirSync(webDir, { recursive: true });
    mkdirSync(apiDir, { recursive: true });
    initRepo(webDir);
    initRepo(apiDir);

    writeFileSync(join(webDir, '.gitignore'), 'debug.log\n', 'utf8');
    writeFileSync(join(webDir, 'b.txt'), 'main-b\n', 'utf8');
    const webBase = commitAll(webDir, 'web base');
    git(webDir, ['checkout', '-b', 'review']);
    writeFileSync(join(webDir, '.gitignore'), '# debug.log no longer ignored\n', 'utf8');
    writeFileSync(join(webDir, 'b.txt'), 'review-b\n', 'utf8');
    const webReview = commitAll(webDir, 'web review');
    git(webDir, ['checkout', 'main']);

    writeFileSync(join(apiDir, 'srv.txt'), 'api-v1\n', 'utf8');
    const apiBase = commitAll(apiDir, 'api base');
    git(apiDir, ['checkout', '-b', 'review']);
    writeFileSync(join(apiDir, 'srv.txt'), 'api-v2\n', 'utf8');
    const apiReview = commitAll(apiDir, 'api review');
    git(apiDir, ['checkout', 'main']);

    // 1. N209: PR removes `debug.log` from .gitignore while `debug.log` exists locally -> switch & restore tolerate it!
    writeFileSync(join(webDir, 'debug.log'), 'local debug\n', 'utf8');
    const swGitignore = switchCheckoutsForReview([{ alias: 'web', cwd: webDir, targetRef: webReview }], { journalPath });
    assert.equal(swGitignore.ok, true, JSON.stringify(swGitignore));
    const restGitignore = restoreCheckoutsFromJournal({ journalPath });
    assert.equal(restGitignore.ok, true, JSON.stringify(restGitignore));
    assert.equal(readFileSync(join(webDir, 'debug.log'), 'utf8'), 'local debug\n');
    rmSync(join(webDir, 'debug.log'));

    // 2. R096: crash after web switched while api is still `pending`; user then switches api to `side` & commits -> restore MUST succeed without moving api!
    writeFileSync(join(webDir, 'wip.txt'), 'web wip\n', 'utf8');
    const crashed = switchCheckoutsForReview(
      [
        { alias: 'web', cwd: webDir, targetRef: webReview },
        { alias: 'api', cwd: apiDir, targetRef: apiReview },
      ],
      {
        journalPath,
        faultInject: (boundary, entry) => {
          if (boundary === 'after-switch' && entry.alias === 'web') {
            throw new Error('simulated crash');
          }
        },
      },
    );
    // Note: switchCheckoutsForReview rolls back automatically on faultInject throw; simulate an abrupt process kill journal directly:
    assert.equal(crashed.ok, false);
    assert.equal(readFileSync(join(webDir, 'wip.txt'), 'utf8'), 'web wip\n');
    rmSync(join(webDir, 'wip.txt'));

    // Write a journal representing crash right after web switched and before api was touched (`pending`)
    git(webDir, ['switch', '-q', 'review']);
    git(apiDir, ['checkout', '-b', 'side']);
    writeFileSync(join(apiDir, 'srv.txt'), 'user side edit\n', 'utf8');
    commitAll(apiDir, 'user commit on side');
    writeFileSync(join(apiDir, 'uncommitted.txt'), 'still editing\n', 'utf8');
    writeFileSync(
      journalPath,
      JSON.stringify({
        version: 1,
        operationId: 'op-r096',
        createdAt: new Date().toISOString(),
        entries: [
          {
            alias: 'web',
            cwd: webDir,
            commonGitDir: join(webDir, '.git'),
            originalBranch: 'main',
            originalHead: webBase,
            targetRef: webReview,
            targetHead: webReview,
            stashOid: null,
            stashTag: null,
            stashState: 'none',
            phase: 'switched',
          },
          {
            alias: 'api',
            cwd: apiDir,
            commonGitDir: join(apiDir, '.git'),
            originalBranch: 'main',
            originalHead: apiBase,
            targetRef: apiReview,
            targetHead: apiReview,
            stashOid: null,
            stashTag: null,
            stashState: 'none',
            phase: 'pending',
          },
        ],
      }),
      'utf8',
    );
    const r096Rest = restoreCheckoutsFromJournal({ journalPath });
    assert.equal(r096Rest.ok, true, JSON.stringify(r096Rest));
    assert.equal(git(webDir, ['branch', '--show-current']), 'main');
    assert.equal(git(apiDir, ['branch', '--show-current']), 'side');
    assert.equal(readFileSync(join(apiDir, 'uncommitted.txt'), 'utf8'), 'still editing\n');

    // 3. R097: journal crashed at `stash-dropped` and user moved to `side` with edits -> restore MUST finalize WITHOUT moving user back to `main`!
    writeFileSync(
      journalPath,
      JSON.stringify({
        version: 1,
        operationId: 'op-r097',
        createdAt: new Date().toISOString(),
        entries: [
          {
            alias: 'api',
            cwd: apiDir,
            commonGitDir: join(apiDir, '.git'),
            originalBranch: 'main',
            originalHead: apiBase,
            targetRef: apiReview,
            targetHead: apiReview,
            stashOid: null,
            stashTag: 'nv:tag',
            stashState: 'dropped',
            phase: 'stash-dropped',
          },
        ],
      }),
      'utf8',
    );
    const r097Rest = restoreCheckoutsFromJournal({ journalPath });
    assert.equal(r097Rest.ok, true, JSON.stringify(r097Rest));
    assert.equal(git(apiDir, ['branch', '--show-current']), 'side');
    assert.equal(inspectRecoveryJournal(journalPath).status, 'missing');

    // 4. N054/N203: `switching` entry still on `originalHead` with non-residual dirty edit MUST NOT be silently dropped;
    //    whereas residual `targetHead` blob IS safely repaired!
    writeFileSync(join(webDir, 'b.txt'), 'unknown-user-edit\n', 'utf8');
    writeFileSync(
      journalPath,
      JSON.stringify({
        version: 1,
        operationId: 'op-n054',
        createdAt: new Date().toISOString(),
        entries: [
          {
            alias: 'web',
            cwd: webDir,
            commonGitDir: join(webDir, '.git'),
            originalBranch: 'main',
            originalHead: webBase,
            targetRef: webReview,
            targetHead: webReview,
            stashOid: null,
            stashTag: null,
            stashState: 'none',
            phase: 'switching',
          },
        ],
      }),
      'utf8',
    );
    const n054Blocked = restoreCheckoutsFromJournal({ journalPath, allowPartialRollback: true });
    assert.equal(n054Blocked.ok, false);
    assert.equal(n054Blocked.issues[0]?.code, 'git.switch-incomplete');
    assert.equal(inspectRecoveryJournal(journalPath).status, 'active');

    // Now put exact `review-b` residual content -> safely repaired back to `main-b`!
    writeFileSync(join(webDir, 'b.txt'), 'review-b\n', 'utf8');
    const n054Repaired = restoreCheckoutsFromJournal({ journalPath, allowPartialRollback: true });
    assert.equal(n054Repaired.ok, true, JSON.stringify(n054Repaired));
    assert.equal(readFileSync(join(webDir, 'b.txt'), 'utf8'), 'main-b\n');

    // 5. N204/N329: Switch moved HEAD to `review` but left `b.txt` with `main-b` (simulated Windows locked file) ->
    //    rollback updates index via `--cacheinfo` and returns to `main` cleanly!
    git(webDir, ['switch', '-q', 'review']);
    writeFileSync(join(webDir, 'b.txt'), 'main-b\n', 'utf8'); // index=review-b, disk=main-b!
    writeFileSync(
      journalPath,
      JSON.stringify({
        version: 1,
        operationId: 'op-n204',
        createdAt: new Date().toISOString(),
        entries: [
          {
            alias: 'web',
            cwd: webDir,
            commonGitDir: join(webDir, '.git'),
            originalBranch: 'main',
            originalHead: webBase,
            targetRef: webReview,
            targetHead: webReview,
            stashOid: null,
            stashTag: null,
            stashState: 'none',
            phase: 'switching',
          },
        ],
      }),
      'utf8',
    );
    const n204Rollback = restoreCheckoutsFromJournal({ journalPath, allowPartialRollback: true });
    assert.equal(n204Rollback.ok, true, JSON.stringify(n204Rollback));
    assert.equal(git(webDir, ['branch', '--show-current']), 'main');
    assert.equal(readFileSync(join(webDir, 'b.txt'), 'utf8'), 'main-b\n');
    assert.equal(inspectRecoveryJournal(journalPath).status, 'missing');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
