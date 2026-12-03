import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fixtureGitEnv } from './support/git-env.mjs';

// A two-repository Git transcript for the future checkout and recovery UI.
// The test only creates branches, files and stashes in its temporary workspace.
test('a dirty second checkout blocks both restores; retry preserves staged, unstaged and user-stashed work', t => {
  const root = mkdtempSync(join(tmpdir(), 'newview-restore-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = fixtureGitEnv();
  const journal = join(root, 'recovery.json');
  const aliases = ['web', 'api'];

  function git(alias, ...args) {
    return execFileSync('git', ['-c', 'user.name=Checkout Fixture', '-c', 'user.email=fixture@example.invalid',
      '-c', 'core.autocrlf=false', '-c', 'commit.gpgSign=false', ...args], {
      cwd: join(root, alias), env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']
    });
  }
  function write(alias, file, text) {
    writeFileSync(join(root, alias, file), text);
  }
  function worktree(alias) {
    return {
      branch: git(alias, 'branch', '--show-current').trim(),
      head: git(alias, 'rev-parse', 'HEAD').trim(),
      status: git(alias, 'status', '--porcelain=v1', '-z', '--untracked-files=all'),
      index: git(alias, 'show', ':settings.txt'),
      working: readFileSync(join(root, alias, 'settings.txt'), 'utf8'),
      draft: readFileSync(join(root, alias, 'draft.txt'), 'utf8')
    };
  }

  const original = {}, oldStashes = {}, reviewHeads = {};
  for (const alias of aliases) {
    mkdirSync(join(root, alias));
    git(alias, 'init', '-q', '--template=', '--initial-branch=work-' + alias);
    write(alias, 'settings.txt', 'base ' + alias + '\n');
    git(alias, 'add', 'settings.txt');
    git(alias, 'commit', '-qm', 'Start work');
    git(alias, 'switch', '-qc', 'review-' + alias);
    write(alias, 'settings.txt', 'review ' + alias + '\n');
    git(alias, 'commit', '-qam', 'Publish review code');
    reviewHeads[alias] = git(alias, 'rev-parse', 'HEAD').trim();
    git(alias, 'switch', '-q', 'work-' + alias);

    write(alias, 'older-note.txt', 'Saved before the review.\n');
    git(alias, 'stash', 'push', '--include-untracked', '-qm', 'older user stash');
    oldStashes[alias] = git(alias, 'rev-parse', 'refs/stash').trim();
    write(alias, 'settings.txt', 'staged ' + alias + '\n');
    git(alias, 'add', 'settings.txt');
    write(alias, 'settings.txt', 'unstaged ' + alias + '\n');
    write(alias, 'draft.txt', 'untracked ' + alias + '\n');
    original[alias] = worktree(alias);
    assert.match(original[alias].status, /MM settings\.txt\0/);
    assert.match(original[alias].status, /\?\? draft\.txt\0/);
  }

  // Default action: read the immutable review content in place.
  for (const alias of aliases) {
    assert.equal(git(alias, 'show', reviewHeads[alias] + ':settings.txt'), 'review ' + alias + '\n');
    assert.deepEqual(worktree(alias), original[alias]);
    assert.equal(git(alias, 'rev-parse', 'refs/stash').trim(), oldStashes[alias]);
  }

  // Authorized branch switch. The fixture saves immutable stash IDs because
  // stash positions can change between leaving a branch and restoring it.
  const records = [];
  for (const alias of aliases) {
    git(alias, 'stash', 'push', '--include-untracked', '-qm', 'Newview checkout fixture');
    records.push({ alias, branch: original[alias].branch, head: original[alias].head,
      stash: git(alias, 'rev-parse', 'refs/stash').trim() });
    git(alias, 'switch', '-q', 'review-' + alias);
    assert.equal(git(alias, 'rev-parse', 'HEAD').trim(), reviewHeads[alias]);
    assert.equal(git(alias, 'status', '--porcelain'), '');
  }
  writeFileSync(journal, JSON.stringify(records));
  write('api', 'review-note.txt', 'A note I want to keep.\n');

  // Model reopening and consenting to recovery. Run the full preflight before
  // moving either checkout; the first repository is clean but must stay put.
  const recovery = JSON.parse(readFileSync(journal, 'utf8'));
  const preflight = () => recovery.flatMap(({ alias }) => {
    const status = git(alias, 'status', '--porcelain=v1', '-z', '--untracked-files=all');
    return status ? [{ alias, status }] : [];
  });
  assert.deepEqual(preflight(), [{ alias: 'api', status: '?? review-note.txt\0' }]);
  for (const { alias, stash } of recovery) {
    assert.equal(git(alias, 'branch', '--show-current').trim(), 'review-' + alias);
    assert.equal(git(alias, 'rev-parse', 'refs/stash').trim(), stash);
  }
  assert.ok(existsSync(journal));

  git('api', 'stash', 'push', '--include-untracked', '-qm', 'reviewer note');
  const reviewerStash = git('api', 'rev-parse', 'refs/stash').trim();
  assert.deepEqual(preflight(), []);
  for (const { alias, branch, head, stash } of recovery) {
    assert.equal(git(alias, 'rev-parse', 'refs/heads/' + branch).trim(), head);
    git(alias, 'switch', '-q', branch);
    git(alias, 'stash', 'apply', '--index', stash);
    assert.deepEqual(worktree(alias), original[alias]);
    const entries = git(alias, 'stash', 'list', '--format=%gd %H').trim().split('\n');
    const owned = entries.map(line => line.split(' ')).filter(([, oid]) => oid === stash);
    assert.equal(owned.length, 1);
    git(alias, 'stash', 'drop', '-q', owned[0][0]);
  }
  assert.equal(git('api', 'stash', 'list', '--format=%H'), reviewerStash + '\n' + oldStashes.api + '\n');
  assert.equal(git('api', 'show', reviewerStash + '^3:review-note.txt'), 'A note I want to keep.\n');
  assert.equal(git('web', 'stash', 'list', '--format=%H'), oldStashes.web + '\n');
  for (const alias of aliases) assert.deepEqual(worktree(alias), original[alias]);
  rmSync(journal);
  assert.equal(existsSync(journal), false);
});

test('real @newview/git switchCheckoutsForReview and restoreCheckoutsFromJournal preserve staged/unstaged/untracked and block on dirty restore (R404)', async t => {
  const {
    loadPendingRecoveryJournal,
    restoreCheckoutsFromJournal,
    switchCheckoutsForReview,
  } = await import('../packages/git/dist/index.js');

  const root = mkdtempSync(join(tmpdir(), 'newview-restore-real-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = fixtureGitEnv();
  const journalPath = join(root, 'checkout-journal.json');
  const aliases = ['web', 'api'];
  const dirs = {};

  function git(alias, ...args) {
    return execFileSync(
      'git',
      ['-c', 'user.name=Checkout Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'core.autocrlf=false', '-c', 'commit.gpgSign=false', ...args],
      { cwd: dirs[alias], env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
  }

  for (const alias of aliases) {
    dirs[alias] = join(root, alias);
    mkdirSync(dirs[alias], { recursive: true });
    git(alias, 'init', '-q', '--template=', '--initial-branch=work-' + alias);
    git(alias, 'config', 'core.autocrlf', 'false');
    writeFileSync(join(dirs[alias], 'settings.txt'), `base ${alias}\n`);
    git(alias, 'add', 'settings.txt');
    git(alias, 'commit', '-qm', 'base');
    git(alias, 'switch', '-qc', 'review-' + alias);
    writeFileSync(join(dirs[alias], 'settings.txt'), `review ${alias}\n`);
    git(alias, 'commit', '-qam', 'review');
    git(alias, 'switch', '-q', 'work-' + alias);

    writeFileSync(join(dirs[alias], 'settings.txt'), `staged ${alias}\n`);
    git(alias, 'add', 'settings.txt');
    writeFileSync(join(dirs[alias], 'settings.txt'), `unstaged ${alias}\n`);
    writeFileSync(join(dirs[alias], 'draft.txt'), `untracked ${alias}\n`);
  }

  const sw = switchCheckoutsForReview(
    aliases.map(alias => ({ alias, cwd: dirs[alias], targetRef: `review-${alias}` })),
    { journalPath },
  );
  assert.equal(sw.ok, true);
  assert.ok(loadPendingRecoveryJournal(journalPath));

  // Dirty the second repo -> atomic restore blocks BOTH checkouts
  writeFileSync(join(dirs.api, 'review-note.txt'), 'note\n');
  const blocked = restoreCheckoutsFromJournal({ journalPath });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.issues[0].code, 'worktree.dirty');
  assert.equal(git('web', 'branch', '--show-current'), 'review-web');

  // Clean up and retry restore -> succeeds and restores staged/unstaged/untracked
  rmSync(join(dirs.api, 'review-note.txt'));
  const restored = restoreCheckoutsFromJournal({ journalPath });
  assert.equal(restored.ok, true);
  assert.equal(existsSync(journalPath), false);
  for (const alias of aliases) {
    assert.equal(git(alias, 'branch', '--show-current'), `work-${alias}`);
    assert.equal(git(alias, 'show', ':settings.txt'), `staged ${alias}`);
    assert.equal(readFileSync(join(dirs[alias], 'settings.txt'), 'utf8'), `unstaged ${alias}\n`);
    assert.equal(readFileSync(join(dirs[alias], 'draft.txt'), 'utf8'), `untracked ${alias}\n`);
  }
});
