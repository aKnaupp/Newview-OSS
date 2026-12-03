import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { stringify } from 'yaml';
import { loadV1 } from './support/schema.mjs';
import { fixtureGitEnv } from './support/git-env.mjs';

test('historical guides and corrections can be read from the integration branch alone', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'newview-history-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = fixtureGitEnv();
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=History Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'core.autocrlf=false', '-c', 'commit.gpgSign=false', ...args
  ], { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();
  function write(path, text) {
    const destination = join(cwd, path);
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, text);
  }
  function commit(message) {
    git('add', '--all');
    git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  }

  const code = 'src/limit.ts';
  const originalPath = '.newview/reviews/limit.newview.yaml';
  const correctionPath = '.newview/reviews/retry-clarification.newview.yaml';
  git('init', '-q', '--initial-branch=target', '--object-format=sha1');
  write(code, 'export const attempts = 2;\n');
  const base = commit('Start with two delivery attempts');
  git('switch', '-qc', 'feature');
  write(code, 'export const attempts = 3;\n');
  const oldBlob = git('rev-parse', `${base}:${code}`);
  const newBlob = git('hash-object', '--', code);
  const guide = {
    schemaVersion: 1, id: 'attempt-limit', changeId: 'retry-delivery', repo: 'worker',
    title: 'Allow three delivery attempts', purpose: 'Retry after transient failures.',
    comparison: { base }, entry: 'limit',
    steps: [{ id: 'limit', title: 'Set the attempt budget', refs: ['setting'] }],
    refs: { setting: { path: code, symbol: null, before: { blob: oldBlob, lines: [1, 1] },
      after: { blob: newBlob, lines: [1, 1] } } }
  };
  write(originalPath, stringify(guide));
  const feature = commit('Explain the attempt limit with the change');
  git('switch', '-q', 'target');
  write('other.txt', 'An unrelated change landed on the target.\n');
  const target = commit('Concurrent target change');

  // Fork the same target tip for both integration methods and remove the feature
  // name. All historical reads below use target commits and their own parents.
  for (const method of ['squash', 'merge']) {
    git('branch', `target-${method}`, target);
  }
  git('branch', '-D', 'feature');

  for (const method of ['squash', 'merge']) {
    await t.test(method, () => {
      git('switch', '-q', `target-${method}`);
      if (method === 'squash') {
        git('merge', '-q', '--squash', feature);
        git('commit', '-qm', 'Squash the reviewed change');
      } else {
        git('merge', '-q', '--no-ff', '-m', 'Merge the reviewed change', feature);
      }
      const integrated = git('rev-parse', 'HEAD');
      const parents = git('show', '-s', '--format=%P', integrated).split(' ');
      assert.deepEqual(parents, method === 'squash' ? [target] : [target, feature]);
      assert.equal(git('branch', '--list', 'feature'), '');
      assert.deepEqual(git('diff', '--name-only', parents[0], integrated).split('\n'), [originalPath, code]);
      const historical = loadV1('guide', git('show', `${integrated}:${originalPath}`));
      assert.deepEqual(historical, guide);
      const ref = historical.refs.setting;
      assert.equal(git('rev-parse', `${parents[0]}:${code}`), ref.before.blob);
      assert.equal(git('rev-parse', `${integrated}:${code}`), ref.after.blob);

      const correction = {
        schemaVersion: 1, id: 'clarify-attempts', changeId: 'explain-budget', repo: 'worker',
        title: 'Clarify the attempt count', purpose: 'Explain when the first attempt counts.',
        comparison: { base: integrated }, entry: 'clarify',
        steps: [{ id: 'clarify', title: 'Count the initial attempt', body: 'One initial delivery and two retries.',
          corrects: { repo: 'worker', guide: historical.id, step: 'limit' } }]
      };
      write(correctionPath, stringify(correction));
      const later = commit('Clarify the original step in a new guide');
      const originalBlob = git('rev-parse', `${integrated}:${originalPath}`);
      assert.equal(git('rev-parse', `${later}:${originalPath}`), originalBlob);
      const clarification = loadV1('guide', git('show', `${later}:${correctionPath}`)).steps[0];
      assert.equal(clarification.corrects.guide, guide.id);
      assert.equal(clarification.corrects.step, guide.steps[0].id);
      assert.deepEqual(git('rev-list', '--reverse', '--first-parent', `${target}..${later}`).split('\n'),
        [integrated, later]);
    });
  }
});
