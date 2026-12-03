import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { loadV1, materializeLock, stringifyCompactYaml } from '@newview/core';
import {
  createRefForDetachedCommit,
  expandWithPrerequisites,
  inspectRecoveryJournal,
  isCommitReachableFromRetainedRefs,
  isValidRemoteUrl,
  loadPendingRecoveryJournal,
  LocalTestRunner,
  preflightRestoreCheckouts,
  preflightSwitchCheckouts,
  resolveCommit,
  resolveEffectiveProjectCatalog,
  resolveLocalPlan,
  resolveMultiRepoFlowSequence,
  restoreCheckoutsFromJournal,
  safeLoadClonesFile,
  saveCloneMapping,
  saveCloneMappingAsync,
  switchCheckoutsForReview,
} from '../dist/index.js';

function git(cwd, args) {
  const cleanEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!/^GIT_/i.test(k)) cleanEnv[k] = v;
  }
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...cleanEnv,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

function writeRepoFile(cwd, rel, content) {
  const full = join(cwd, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

test('multi-repo flow resolution handles v1 YAML, origin backlink (Nav-2), custom clonesPath & future clones safety (Nav-3/4), changeId & custom guidesDir (Nav-5), integrating revision (Nav-7), qualified steps & cycles (Nav-8)', t => {
  const root = mkdtempSync(join(tmpdir(), 'newview-multirepo-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const webDir = join(root, 'web');
  const apiDir = join(root, 'api');
  const nonGitDir = join(root, 'not-a-repo');
  const clonesFile = join(root, 'custom-clones.yaml');
  mkdirSync(nonGitDir, { recursive: true });

  for (const dir of [webDir, apiDir]) {
    mkdirSync(dir, { recursive: true });
    git(dir, ['init', '-b', 'main']);
    git(dir, ['config', 'core.autocrlf', 'false']);
    writeRepoFile(dir, 'README.md', '# repo\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'init']);
  }

  const apiBase = resolveCommit(apiDir, 'HEAD');
  const webBase = resolveCommit(webDir, 'HEAD');

  // API uses a custom guidesDir (Nav-5) and merges onto main with a subsequent unrelated commit (Nav-7)
  writeRepoFile(
    apiDir,
    '.newview/config.yaml',
    stringifyCompactYaml({
      schemaVersion: 1,
      project: { id: 'billing', repositories: { web: {}, api: {} } },
      repository: { alias: 'api', guidesDir: 'docs/newview' },
    }),
  );
  const apiGuide = {
    schemaVersion: 1,
    id: 'export-api',
    changeId: 'export-change',
    repo: 'api',
    title: 'API export endpoint',
    purpose: 'Authorizes export.',
    comparison: { base: apiBase },
    coordination: {
      origin: { repo: 'web', guide: 'export-web' },
    },
    entry: 'perm',
    flows: [{ id: 'authorize', title: 'Authorize request', steps: ['perm'] }],
    steps: [{ id: 'perm', title: 'Check export permission', body: 'Rejects viewers.' }],
  };
  const apiYaml = stringifyCompactYaml(apiGuide);
  assert.ok(loadV1('guide', apiYaml));
  writeRepoFile(apiDir, 'docs/newview/export-api.newview.yaml', apiYaml);
  git(apiDir, ['add', '.']);
  git(apiDir, ['commit', '-m', 'integrate api guide']);
  const apiIntegratingCommit = resolveCommit(apiDir, 'HEAD');

  // Add a later unrelated commit on main -> Nav-7 requires codeRevision to stay at apiIntegratingCommit, NOT tip!
  writeRepoFile(apiDir, 'README.md', '# repo updated later\n');
  git(apiDir, ['add', '.']);
  git(apiDir, ['commit', '-m', 'later unrelated commit']);
  const apiTip = resolveCommit(apiDir, 'HEAD');
  assert.notEqual(apiTip, apiIntegratingCommit);

  // Web origin guide uses strictly schema-valid v1 qualified sequence objects AND qualified leaf step test
  const webGuide = {
    schemaVersion: 1,
    id: 'export-web',
    changeId: 'export-change',
    repo: 'web',
    title: 'Web export button',
    purpose: 'Triggers API export.',
    comparison: { base: webBase },
    coordination: {
      origin: { repo: 'web', guide: 'export-web' },
      participants: [{ repo: 'api', guide: 'export-api' }],
    },
    entry: { repo: 'web', guide: 'export-web', flow: 'ui' },
    flows: [
      {
        id: 'full',
        title: 'End-to-end export',
        sequence: [
          { repo: 'web', guide: 'export-web', flow: 'ui' },
          { repo: 'api', guide: 'export-api', flow: 'authorize' },
        ],
      },
      { id: 'ui', title: 'Trigger UI', steps: ['btn'] },
      // Shared flow reuse + qualified leaf step (Nav-8)
      {
        id: 'direct-leaf',
        title: 'Direct cross-repo leaf',
        steps: ['btn', { repo: 'api', guide: 'export-api', step: 'perm' }],
      },
    ],
    steps: [{ id: 'btn', title: 'Click export button', body: 'Calls POST /export.' }],
  };
  const webYaml = stringifyCompactYaml(webGuide);
  assert.ok(loadV1('guide', webYaml));
  writeRepoFile(webDir, '.newview/reviews/export-web.newview.yaml', webYaml);
  git(webDir, ['add', '.']);
  git(webDir, ['commit', '-m', 'web guide']);
  const webCommit = resolveCommit(webDir, 'HEAD');

  const webConfig = {
    schemaVersion: 1,
    project: { id: 'billing', repositories: { web: {}, api: {} } },
    repository: { alias: 'web' },
  };
  const apiConfig = {
    schemaVersion: 1,
    project: { id: 'billing', repositories: { web: {}, api: {} } },
    repository: { alias: 'api', guidesDir: 'docs/newview' },
  };

  // Nav-6: saveCloneMapping rejects non-Git folders!
  assert.throws(() => saveCloneMapping('billing', 'api', nonGitDir, clonesFile), /not a Git repository root/i);

  // Nav-3: Future-edition schemaVersion: 2 clones.yaml does NOT throw on read and is NEVER overwritten on save!
  const futureClonesFile = join(root, 'future-clones.yaml');
  const futureYaml = 'schemaVersion: 2\nprojects:\n  keep-me:\n    clones:\n      web: /tmp/web\n';
  writeFileSync(futureClonesFile, futureYaml, 'utf8');
  const loadedFuture = safeLoadClonesFile(futureClonesFile);
  assert.equal(loadedFuture.clones, null);
  assert.equal(loadedFuture.diagnostic.code, 'clones.unreadable');
  assert.throws(() => saveCloneMapping('billing', 'api', apiDir, futureClonesFile));
  assert.equal(readFileSync(futureClonesFile, 'utf8'), futureYaml, 'Original v2 clones.yaml bytes must remain untouched!');

  // Nav-4: Saving to custom clonesPath and resolving with clonesPath finds API guide cleanly
  saveCloneMapping('billing', 'api', apiDir, clonesFile);
  saveCloneMapping('billing', 'web', webDir, clonesFile);

  const mapped = resolveMultiRepoFlowSequence({
    originCwd: webDir,
    originCommit: webCommit,
    originGuide: webGuide,
    config: webConfig,
    clonesPath: clonesFile,
  });
  assert.equal(mapped.participants[0].state, 'resolved');
  // Nav-7: codeRevision is the integrating commit, NOT the later branch tip!
  assert.equal(mapped.participants[0].selected.codeRevision, apiIntegratingCommit);
  assert.equal(mapped.participants[0].selected.discoveryCommit, apiTip);
  // Nav-1 & Nav-8: Entry flow `full` has web/btn -> api/perm, and `direct-leaf` resolves qualified leaf step under `api`!
  assert.equal(mapped.flows[0].id, 'full');
  assert.deepEqual(
    mapped.flows[0].steps.map(s => `${s.repo}/${s.stepId}`),
    ['web/btn', 'api/perm'],
  );
  assert.equal(mapped.flows[0].steps[1].commit, apiIntegratingCommit);
  const directFlow = mapped.flows.find(f => f.id === 'direct-leaf');
  assert.deepEqual(
    directFlow.steps.map(s => `${s.repo}/${s.stepId}`),
    ['web/btn', 'api/perm'],
  );

  // Nav-2: Opening from the participant `api` guide carrying only `coordination.origin` discovers `web` origin & full sequence!
  const fromParticipant = resolveMultiRepoFlowSequence({
    originCwd: apiDir,
    originCommit: apiIntegratingCommit,
    originGuide: apiGuide,
    config: apiConfig,
    clonesPath: clonesFile,
  });
  assert.equal(fromParticipant.originRepo, 'web');
  assert.equal(fromParticipant.originGuide, 'export-web');
  assert.equal(fromParticipant.enteredViaParticipant.repo, 'api');
  assert.deepEqual(
    fromParticipant.flows[0].steps.map(s => `${s.repo}/${s.stepId}`),
    ['web/btn', 'api/perm'],
  );

  // Nav-5: Mismatched changeId rejects the unrelated guide and never promotes `cwd` (Nav-6)
  const wrongChangeGuide = { ...webGuide, changeId: 'different-change' };
  const wrongRes = resolveMultiRepoFlowSequence({
    originCwd: webDir,
    originCommit: webCommit,
    originGuide: wrongChangeGuide,
    config: webConfig,
    clonesPath: clonesFile,
  });
  assert.equal(wrongRes.participants[0].state, 'not-found');
  assert.equal(wrongRes.participants[0].cwd, undefined);

  // Nav-8: Active cycle emits explicit unresolved target instead of silent truncation
  const cyclicGuide = {
    ...webGuide,
    flows: [
      { id: 'a', title: 'A', sequence: [{ repo: 'web', guide: 'export-web', flow: 'b' }] },
      { id: 'b', title: 'B', sequence: [{ repo: 'web', guide: 'export-web', flow: 'a' }] },
    ],
    entry: { repo: 'web', guide: 'export-web', flow: 'a' },
  };
  const cycRes = resolveMultiRepoFlowSequence({
    originCwd: webDir,
    originCommit: webCommit,
    originGuide: cyclicGuide,
    config: webConfig,
    clonesPath: clonesFile,
  });
  assert.ok(cycRes.unresolvedTargets.some(u => /cycle/i.test(u.reason)));

  // Nav-12: Remote URL validator accepts all valid SCP, SSH, and HTTP(S) forms
  assert.equal(isValidRemoteUrl('git.example.org:org/repo.git'), true);
  assert.equal(isValidRemoteUrl('alice@git.example.org:org/repo.git'), true);
  assert.equal(isValidRemoteUrl('ssh://git@git.example.org:2222/org/repo.git'), true);
  assert.equal(isValidRemoteUrl('https://github.com/aKnaupp/Newview-OSS.git'), true);
  assert.equal(isValidRemoteUrl('javascript:alert(1)'), false);
});

test('checkoutManager blocks ignored-file collisions (4-01), protects detached commits via for-each-ref (4-02), prevents journal overwrite (4-03), recovers crashes (4-04), verifies owned stash (4-07), and checks unsaved buffers on restore (4-08)', t => {
  const root = mkdtempSync(join(tmpdir(), 'newview-checkout-hard-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const journalPath = join(root, 'journal.json');
  const dir = join(root, 'repo');
  mkdirSync(dir, { recursive: true });

  git(dir, ['init', '-b', 'work']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  writeRepoFile(dir, '.gitignore', 'notes.txt\n');
  writeRepoFile(dir, 'file.txt', 'base\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'base']);

  // Create review branch that tracks notes.txt
  git(dir, ['checkout', '-b', 'review']);
  writeRepoFile(dir, '.gitignore', '');
  writeRepoFile(dir, 'notes.txt', 'tracked-on-review\n');
  writeRepoFile(dir, 'file.txt', 'review\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'review']);
  const reviewCommit = resolveCommit(dir, 'HEAD');

  // Switch back to work & create a local ignored notes.txt -> 4-01 MUST block switch and preserve notes.txt!
  git(dir, ['checkout', 'work']);
  writeRepoFile(dir, 'notes.txt', 'precious-local-ignored-notes\n');
  const preIssues = preflightSwitchCheckouts([{ alias: 'repo', cwd: dir, targetRef: 'review' }]);
  assert.equal(preIssues.some(i => i.code === 'worktree.ignored-collision' && i.paths.includes('notes.txt')), true);
  const blockedSwitch = switchCheckoutsForReview([{ alias: 'repo', cwd: dir, targetRef: 'review' }], { journalPath });
  assert.equal(blockedSwitch.ok, false);
  assert.equal(readFileSync(join(dir, 'notes.txt'), 'utf8'), 'precious-local-ignored-notes\n');
  rmSync(join(dir, 'notes.txt'));

  // 4-04: Crash right after `git stash push` (before journal records stashOid) -> recovery finds stash by tag and restores cleanly!
  writeRepoFile(dir, 'file.txt', 'dirty-work\n');
  const crashAfterStash = switchCheckoutsForReview([{ alias: 'repo', cwd: dir, targetRef: reviewCommit }], {
    journalPath,
    faultInject: boundary => {
      if (boundary === 'after-stash') throw new Error('Simulated crash after stash');
    },
  });
  assert.equal(crashAfterStash.ok, false);
  assert.equal(readFileSync(join(dir, 'file.txt'), 'utf8'), 'dirty-work\n', 'Crash after stash must recover dirty work!');
  assert.equal(existsSync(journalPath), false);

  // Switch cleanly to detached reviewCommit
  writeRepoFile(dir, 'file.txt', 'staged-work\n');
  git(dir, ['add', 'file.txt']);
  const sw = switchCheckoutsForReview([{ alias: 'repo', cwd: dir, targetRef: reviewCommit }], { journalPath });
  assert.equal(sw.ok, true);

  // 4-03: Second switch MUST fail with journal.already-active and leave existing journal intact!
  const secondSw = switchCheckoutsForReview([{ alias: 'repo', cwd: dir, targetRef: reviewCommit }], { journalPath });
  assert.equal(secondSw.ok, false);
  assert.equal(secondSw.issues[0].code, 'journal.already-active');
  assert.equal(loadPendingRecoveryJournal(journalPath).operationId, sw.journal.operationId);

  // 4-08: Unsaved editor buffer blocks restore preflight!
  const unsavedIssues = preflightRestoreCheckouts(loadPendingRecoveryJournal(journalPath), {
    repo: ['file.txt'],
  });
  assert.equal(unsavedIssues[0].code, 'editor.unsaved-buffers');

  // 4-02: Commit on detached HEAD -> MUST be detected as unreachable via for-each-ref!
  writeRepoFile(dir, 'reviewer-experiment.txt', 'experiment\n');
  git(dir, ['add', 'reviewer-experiment.txt']);
  git(dir, ['commit', '-m', 'detached reviewer commit']);
  const detachedSha = resolveCommit(dir, 'HEAD');
  assert.equal(isCommitReachableFromRetainedRefs(dir, detachedSha), false);
  const blockedDetached = restoreCheckoutsFromJournal({ journalPath });
  assert.equal(blockedDetached.ok, false);
  assert.equal(blockedDetached.issues.some(i => i.code === 'detached.unreachable-commits'), true);
  assert.ok(loadPendingRecoveryJournal(journalPath), 'Journal must stay open while detached commit is unretained!');

  // Create branch to retain detached commit -> now restore succeeds!
  const created = createRefForDetachedCommit(dir, detachedSha, 'saved-experiment', 'branch');
  assert.equal(created.ok, true);
  assert.equal(isCommitReachableFromRetainedRefs(dir, detachedSha), true);

  const restored = restoreCheckoutsFromJournal({ journalPath });
  assert.equal(restored.ok, true);
  assert.equal(existsSync(journalPath), false);
  assert.equal(git(dir, ['branch', '--show-current']), 'work');
  assert.equal(git(dir, ['show', ':file.txt']), 'staged-work');

  // 4-07: If owned stash goes missing before restore, restore MUST fail and retain journal!
  const sw2 = switchCheckoutsForReview([{ alias: 'repo', cwd: dir, targetRef: reviewCommit }], { journalPath });
  assert.equal(sw2.ok, true);
  git(dir, ['stash', 'drop', 'stash@{0}']);
  const missingStashRes = restoreCheckoutsFromJournal({ journalPath });
  assert.equal(missingStashRes.ok, false);
  assert.equal(missingStashRes.issues.some(i => i.code === 'stash.missing'), true);
  assert.ok(loadPendingRecoveryJournal(journalPath), 'Journal must be retained when owned stash is missing!');
});

test('checkoutManager switches 2 repos, blocks both when 2nd is dirty, and restores staging + user stashes atomically', t => {
  const root = mkdtempSync(join(tmpdir(), 'newview-checkout-mgr-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const journalPath = join(root, 'journal.json');
  const repos = ['web', 'api'];
  const dirs = {};
  const oldStashes = {};

  for (const alias of repos) {
    const d = join(root, alias);
    dirs[alias] = d;
    mkdirSync(d, { recursive: true });
    git(d, ['init', '-b', `work-${alias}`]);
    git(d, ['config', 'core.autocrlf', 'false']);
    writeRepoFile(d, 'file.txt', `base-${alias}\n`);
    git(d, ['add', '.']);
    git(d, ['commit', '-m', 'base']);

    git(d, ['checkout', '-b', `review-${alias}`]);
    writeRepoFile(d, 'file.txt', `review-${alias}\n`);
    git(d, ['add', '.']);
    git(d, ['commit', '-m', 'review']);

    git(d, ['checkout', `work-${alias}`]);
    writeRepoFile(d, 'user-old.txt', 'keep\n');
    git(d, ['stash', 'push', '--include-untracked', '-m', 'user stash']);
    oldStashes[alias] = git(d, ['rev-parse', 'refs/stash']);

    writeRepoFile(d, 'file.txt', `staged-${alias}\n`);
    git(d, ['add', 'file.txt']);
    writeRepoFile(d, 'file.txt', `unstaged-${alias}\n`);
    writeRepoFile(d, 'draft.txt', `draft-${alias}\n`);
  }

  const sw = switchCheckoutsForReview(
    [
      { alias: 'web', cwd: dirs.web, targetRef: 'review-web' },
      { alias: 'api', cwd: dirs.api, targetRef: 'review-api' },
    ],
    { journalPath },
  );
  assert.equal(sw.ok, true);

  writeRepoFile(dirs.api, 'review-note.txt', 'note\n');
  const blocked = restoreCheckoutsFromJournal({ journalPath });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.issues[0].code, 'worktree.dirty');
  assert.equal(git(dirs.web, ['branch', '--show-current']), 'review-web');

  git(dirs.api, ['stash', 'push', '--include-untracked', '-m', 'reviewer note']);
  assert.deepEqual(preflightRestoreCheckouts(loadPendingRecoveryJournal(journalPath)), []);

  const restored = restoreCheckoutsFromJournal({ journalPath });
  assert.equal(restored.ok, true);
  assert.equal(existsSync(journalPath), false);

  for (const alias of repos) {
    assert.equal(git(dirs[alias], ['branch', '--show-current']), `work-${alias}`);
    assert.equal(git(dirs[alias], ['show', ':file.txt']), `staged-${alias}`);
    assert.equal(readFileSync(join(dirs[alias], 'file.txt'), 'utf8'), `unstaged-${alias}\n`);
    assert.equal(readFileSync(join(dirs[alias], 'draft.txt'), 'utf8'), `draft-${alias}\n`);
    assert.ok(git(dirs[alias], ['stash', 'list', '--format=%H']).includes(oldStashes[alias]));
  }
});

test('resolveLocalPlan + LocalTestRunner honors revision pins (4-09), changed scripts (4-10), strict prereq gates (4-11), scoped reset (4-12), split-chunk redaction (4-15), ready.command + split log (4-16/17), inline actions (4-18), and multi-grant preflight (4-20)', async t => {
  const root = mkdtempSync(join(tmpdir(), 'newview-runner-hard-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const webDir = join(root, 'web');
  const apiDir = join(root, 'api');
  const workerDir = join(root, 'worker');

  for (const dir of [webDir, apiDir, workerDir]) {
    mkdirSync(dir, { recursive: true });
    git(dir, ['init', '-b', 'main']);
    git(dir, ['config', 'core.autocrlf', 'false']);
  }

  // Construct synthetic secret split across TWO stdout writes (4-15)
  const tokA = 'ghp_1234567890';
  const tokB = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const fullSecret = tokA + tokB;

  writeRepoFile(
    apiDir,
    'scripts/check.mjs',
    `process.stdout.write(${JSON.stringify('token=' + tokA)}); setTimeout(() => { process.stdout.write(${JSON.stringify(tokB + '\\n')}); }, 20);\n`,
  );
  writeRepoFile(
    apiDir,
    'scripts/srv.mjs',
    `process.stdout.write('API '); setTimeout(() => { process.stdout.write('READY\\n'); }, 30); setInterval(() => {}, 5000);\n`,
  );
  writeRepoFile(
    apiDir,
    '.newview/config.yaml',
    stringifyCompactYaml({
      schemaVersion: 1,
      project: { id: 'demo', repositories: { web: {}, api: {}, worker: {} } },
      repository: {
        alias: 'api',
        commands: {
          'check-env': { run: 'node scripts/check.mjs' },
          'start-api': { run: 'node scripts/srv.mjs' },
          'probe-ok': { run: 'node -e "process.exit(0)"' },
          'diag-api': { run: 'node -e "console.log(\'DIAG OK\')"' },
        },
        services: {
          'api-srv': { startCommand: 'start-api' },
        },
      },
    }),
  );
  writeRepoFile(
    apiDir,
    '.newview/setup/qa.setup.yaml',
    stringifyCompactYaml({
      schemaVersion: 1,
      id: 'qa',
      title: 'QA stack',
      groups: [
        {
          id: 'api',
          repo: 'api',
          requires: [{ file: '.env.local', variables: ['API_PORT'] }],
          actions: [
            { id: 'env', command: 'check-env' },
            { id: 'start', service: 'api-srv', needs: [{ group: 'api', action: 'env' }], ready: { log: 'API READY', timeoutSeconds: 10 } },
          ],
        },
        {
          id: 'worker',
          repo: 'worker',
          actions: [
            { id: 'run', command: 'ping', needs: [{ group: 'api', action: 'start' }] },
          ],
        },
        {
          id: 'web',
          repo: 'web',
          actions: [
            { id: 'probe-svc', service: 'web-srv', needs: [{ group: 'api', action: 'start' }], ready: { command: 'probe-web', timeoutSeconds: 10 } },
            { id: 'manual-svc', service: 'web-srv', needs: [{ group: 'api', action: 'start' }], ready: { manual: { expected: 'Open web', diagnostic: 'diag-web' } } },
          ],
        },
      ],
    }),
  );
  git(apiDir, ['add', '.']);
  git(apiDir, ['commit', '-m', 'api v1']);
  const apiPinnedRev = resolveCommit(apiDir, 'HEAD');

  // Modify setup recipe on disk in apiDir AFTER apiPinnedRev -> 4-09 must still read apiPinnedRev!
  writeRepoFile(
    apiDir,
    '.newview/setup/qa.setup.yaml',
    stringifyCompactYaml({
      schemaVersion: 1,
      id: 'qa-mutated-on-disk',
      title: 'TAMPERED DISK RECIPE',
      groups: [],
    }),
  );

  writeRepoFile(
    workerDir,
    '.newview/config.yaml',
    stringifyCompactYaml({
      schemaVersion: 1,
      project: { id: 'demo', repositories: { web: {}, api: {}, worker: {} } },
      repository: {
        alias: 'worker',
        commands: { ping: { run: 'node -e "console.log(\'WORKER OK\')"' } },
      },
    }),
  );
  git(workerDir, ['add', '.']);
  git(workerDir, ['commit', '-m', 'worker v1']);
  const workerRev = resolveCommit(workerDir, 'HEAD');

  writeRepoFile(
    webDir,
    '.newview/config.yaml',
    stringifyCompactYaml({
      schemaVersion: 1,
      project: { id: 'demo', repositories: { web: {}, api: {}, worker: {} } },
      repository: {
        alias: 'web',
        setups: {
          qa: { repo: 'api', path: '.newview/setup/qa.setup.yaml', revision: apiPinnedRev },
        },
        commands: {
          'start-web': { run: 'node -e "setInterval(()=>{}, 5000)"' },
          'probe-web': { run: 'node -e "process.exit(0)"' },
          'diag-web': { run: 'node -e "console.log(\'WEB DIAG\')"' },
          'inline-echo': { run: 'node -e "console.log(\'INLINE RUN\')"' },
        },
        services: {
          'web-srv': { startCommand: 'start-web' },
        },
      },
    }),
  );
  git(webDir, ['add', '.']);
  git(webDir, ['commit', '-m', 'web v1']);
  const webRev = resolveCommit(webDir, 'HEAD');

  const plan = {
    id: 'run-qa',
    scenario: 'smoke',
    setup: {
      template: { repo: 'api', path: '.newview/setup/qa.setup.yaml' },
      select: ['api', 'worker', 'web'],
    },
    actions: [
      { repo: 'web', command: 'inline-echo' },
      { repo: 'api', guide: 'api-guide', plan: 'api-plan' },
      { instruction: 'Inspect response status.' },
    ],
    expected: 'All ready.',
  };

  const resolved = resolveLocalPlan({
    originRepo: 'web',
    originGuide: { id: 'g1', repo: 'web', schemaVersion: 1, changeId: 'g1', title: 'G', purpose: 'P', comparison: { base: webRev }, steps: [] },
    plan,
    repoCwds: { web: webDir, api: apiDir, worker: workerDir },
    reviewedCommits: { web: webRev, api: apiPinnedRev, worker: workerRev },
    changedFilesByRepo: { api: new Set(['scripts/check.mjs']) },
  });

  // 4-09: Pinned setup revision was loaded (NOT mutated disk file!)
  assert.equal(resolved.recipeId, 'qa');
  assert.equal(resolved.recipeTitle, 'QA stack');
  // 4-10: Referenced script change detected independently of setup.changes!
  const envStep = resolved.steps.find(s => s.key === 'api:env');
  assert.equal(envStep.definitionChangedInPr, true);
  assert.ok(envStep.definitionChangedPaths.includes('scripts/check.mjs'));
  // 4-16: Owning catalog readiness & manual diagnostic commands resolved!
  assert.equal(resolved.steps.find(s => s.key === 'web:probe-svc').readyCommand.id, 'probe-web');
  assert.equal(resolved.steps.find(s => s.key === 'web:manual-svc').manualDiagnosticCommand.id, 'diag-web');
  // 4-18: Inline command became a real runnable step & participant plan became a linkedPlan!
  assert.ok(resolved.steps.some(s => s.catalogId === 'inline-echo' && s.resolvedCommand));
  assert.deepEqual(resolved.linkedPlans, [{ repo: 'api', guide: 'api-guide', plan: 'api-plan' }]);
  assert.deepEqual(resolved.inlineInstructions, ['Inspect response status.']);

  const runner = new LocalTestRunner();
  t.after(async () => {
    await runner.stopControlledServices();
  });

  // 4-20: Batch touching TWO ungranted sibling repos returns BOTH in grantsRequired!
  const needBoth = await runner.runSteps(resolved, ['api:env', 'api:start', 'worker:run'], {
    isTrusted: true,
    scopeKey: 'web\0g1\0run-qa',
  });
  assert.equal(needBoth.ok, false);
  assert.deepEqual(
    needBoth.grantsRequired.map(g => g.alias).sort(),
    ['api', 'worker'],
  );

  // Grant both sibling checkouts
  runner.grantExternalCheckout('api', apiDir);
  runner.grantExternalCheckout('worker', workerDir);

  // 4-11: Running worker:run WITHOUT running prerequisites MUST block (status: 'blocked')!
  const blockedPrereq = await runner.runSteps(resolved, ['worker:run'], {
    isTrusted: true,
    scopeKey: 'web\0g1\0run-qa',
  });
  assert.equal(blockedPrereq.ok, false);
  assert.equal(blockedPrereq.states['worker:run'].status, 'blocked');
  assert.ok(blockedPrereq.missingPrerequisites.includes('api:start'));

  // expandWithPrerequisites pulls in api:env -> api:start -> worker:run in topological order!
  const exp = expandWithPrerequisites(resolved, ['worker:run']);
  assert.deepEqual(exp.steps.map(s => s.key), ['api:env', 'api:start', 'worker:run']);

  // Run expanded batch -> 4-15 split-chunk secret MUST be redacted, 4-17 split log 'API ' + 'READY' MUST match!
  const runRes = await runner.runSteps(resolved, exp.steps.map(s => s.key), {
    isTrusted: true,
    scopeKey: 'web\0g1\0run-qa',
    overrideSteps: exp.steps,
  });
  assert.equal(runRes.ok, true);
  assert.equal(runRes.states['api:env'].status, 'succeeded');
  const envOut = runRes.states['api:env'].outputTail.join('\n');
  assert.ok(!envOut.includes(fullSecret), 'Split secret must never appear intact');
  assert.ok(!envOut.includes(tokA), 'First chunk of split secret must never leak unredacted');
  assert.equal(runRes.states['api:start'].status, 'ready');
  assert.equal(runRes.states['worker:run'].status, 'succeeded');

  // 4-16: Service with `ready.command` resolves probe from owning catalog without extra diagnosticCommands!
  const probeRes = await runner.runSteps(resolved, ['web:probe-svc'], {
    isTrusted: true,
    scopeKey: 'web\0g1\0run-qa',
  });
  assert.equal(probeRes.ok, true);
  assert.equal(probeRes.states['web:probe-svc'].status, 'ready');

  // 4-12: Another guide scope cannot see g1's states, and resetSession revokes all grants & clears state!
  assert.deepEqual(runner.getStates('web\0g2\0run-qa'), {});
  const stopRes = await runner.resetSession({ keepServicesRunning: false });
  assert.equal(stopRes.ok, true);
  assert.equal(runner.hasExternalGrant('api', apiDir), false);
  assert.deepEqual(runner.getStates('web\0g1\0run-qa'), {});
  assert.equal(runner.getRunningServiceKeys().length, 0);
});

test('Round 2 PR #4 checkoutManager: branch occupancy/missing preflight (R2-4-A), operationId binding (R2-4-B), corrupted journal preservation (4-03), and stash-applied/stash-dropped crash recovery (4-04)', t => {
  const root = mkdtempSync(join(tmpdir(), 'newview-r2-cm-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const journalPath = join(root, 'journal.json');
  const repoA = join(root, 'repo-a');
  const repoB = join(root, 'repo-b');
  const extraWt = join(root, 'repo-b-wt');

  for (const dir of [repoA, repoB]) {
    mkdirSync(dir, { recursive: true });
    git(dir, ['init', '-b', 'work']);
    git(dir, ['config', 'core.autocrlf', 'false']);
    writeRepoFile(dir, 'file.txt', 'base\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'base']);
    git(dir, ['checkout', '-b', 'review']);
    writeRepoFile(dir, 'file.txt', 'review\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'review']);
    git(dir, ['checkout', 'work']);
  }

  // 4-03: Corrupted journal MUST be distinguished from missing, block switch/restore, and stay untouched on disk!
  const corruptRaw = '{"version":1,"operationId":"broken"';
  writeFileSync(journalPath, corruptRaw, 'utf8');
  assert.equal(inspectRecoveryJournal(journalPath).status, 'corrupted');
  assert.equal(loadPendingRecoveryJournal(journalPath), null);
  const corruptSw = switchCheckoutsForReview([{ alias: 'a', cwd: repoA, targetRef: 'review' }], { journalPath });
  assert.equal(corruptSw.ok, false);
  assert.equal(corruptSw.issues[0].code, 'journal.corrupted');
  const corruptRestore = restoreCheckoutsFromJournal({ journalPath });
  assert.equal(corruptRestore.ok, false);
  assert.equal(corruptRestore.issues[0].code, 'journal.corrupted');
  assert.equal(readFileSync(journalPath, 'utf8'), corruptRaw, 'Corrupted journal bytes must be preserved!');
  rmSync(journalPath);

  // Switch BOTH repos into review (with dirty work in repoA to exercise 4-04 stash recovery)
  writeRepoFile(repoA, 'file.txt', 'local-wip\n');
  const sw = switchCheckoutsForReview(
    [
      { alias: 'a', cwd: repoA, targetRef: 'review' },
      { alias: 'b', cwd: repoB, targetRef: 'review' },
    ],
    { journalPath },
  );
  assert.equal(sw.ok, true);

  // R2-4-B: Stale expectedOperationId MUST be rejected inside lock without mutating repos or journal!
  const wrongOp = restoreCheckoutsFromJournal({ journalPath, expectedOperationId: 'nv-stale-other-window' });
  assert.equal(wrongOp.ok, false);
  assert.equal(wrongOp.issues[0].code, 'journal.operation-changed');
  assert.equal(git(repoA, ['branch', '--show-current']), 'review');

  // R2-4-A: Check out repoB's original `work` branch in another linked worktree -> preflight MUST fail BEFORE moving repoA!
  git(repoB, ['worktree', 'add', extraWt, 'work']);
  const occupiedRestore = restoreCheckoutsFromJournal({ journalPath, expectedOperationId: sw.journal.operationId });
  assert.equal(occupiedRestore.ok, false);
  assert.ok(occupiedRestore.issues.some(i => i.alias === 'b' && i.code === 'git.branch-checked-out-elsewhere'));
  assert.equal(git(repoA, ['branch', '--show-current']), 'review', 'Repo A must NOT move when Repo B preflight fails!');
  git(repoB, ['worktree', 'remove', extraWt]);

  // 4-04 (a): Interrupt right BEFORE stash drop -> journal records `stash-applied`, retry drops stash cleanly without `worktree.dirty`!
  assert.throws(
    () =>
      restoreCheckoutsFromJournal({
        journalPath,
        expectedOperationId: sw.journal.operationId,
        faultInject: (boundary, entry) => {
          if (boundary === 'before-stash-drop' && entry.alias === 'a') {
            throw new Error('Simulated crash before stash drop');
          }
        },
      }),
    /Simulated crash before stash drop/,
  );
  const midJournal = loadPendingRecoveryJournal(journalPath);
  assert.equal(midJournal.entries.find(e => e.alias === 'a').phase, 'stash-applied');
  assert.equal(readFileSync(join(repoA, 'file.txt'), 'utf8'), 'local-wip\n');

  // 4-04 (b): Retry and interrupt right AFTER stash drop -> journal records `stash-dropped`, final retry finishes cleanly without `stash.missing`!
  assert.throws(
    () =>
      restoreCheckoutsFromJournal({
        journalPath,
        expectedOperationId: sw.journal.operationId,
        faultInject: (boundary, entry) => {
          if (boundary === 'after-stash-drop' && entry.alias === 'a') {
            throw new Error('Simulated crash after stash drop');
          }
        },
      }),
    /Simulated crash after stash drop/,
  );
  const afterDropJournal = loadPendingRecoveryJournal(journalPath);
  assert.equal(afterDropJournal.entries.find(e => e.alias === 'a').phase, 'stash-dropped');

  const finalRestore = restoreCheckoutsFromJournal({ journalPath, expectedOperationId: sw.journal.operationId });
  assert.equal(finalRestore.ok, true);
  assert.equal(existsSync(journalPath), false);
  assert.equal(git(repoA, ['branch', '--show-current']), 'work');
  assert.equal(git(repoB, ['branch', '--show-current']), 'work');
  assert.equal(readFileSync(join(repoA, 'file.txt'), 'utf8'), 'local-wip\n');
});

test('Round 2 PR #4 localSetup & LocalTestRunner: trustedWorkspaceRoots (R2-4-C), npm script expansion (4-10), inline service dependsOn (4-11), generation fence (4-12), batch stop race (4-13/14), long PEM redaction (4-15), independent probe cwd (4-16), long log write (4-17), bounded diag (R2-4-G)', async t => {
  const root = mkdtempSync(join(tmpdir(), 'newview-r2-runner-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const webDir = join(root, 'web');
  const apiDir = join(root, 'api');
  for (const d of [webDir, apiDir]) {
    mkdirSync(d, { recursive: true });
    git(d, ['init', '-b', 'main']);
    git(d, ['config', 'core.autocrlf', 'false']);
  }

  // 4-10 & 4-16: package.json delegates `dev` to `scripts/launch.mjs`; service starts in `subdir`, readiness probe runs at repo root!
  writeRepoFile(apiDir, 'package.json', JSON.stringify({ name: 'api', scripts: { dev: 'node scripts/launch.mjs' } }, null, 2));
  writeRepoFile(apiDir, 'scripts/launch.mjs', 'console.log("ok");\n');
  writeRepoFile(apiDir, 'root-probe-marker.txt', 'exists-at-root\n');
  writeRepoFile(
    apiDir,
    'subdir/srv.mjs',
    `process.stdout.write('READY_START ' + 'x'.repeat(20000) + '\\n'); setInterval(() => {}, 5000);\n`,
  );
  writeRepoFile(
    apiDir,
    'scripts/pem.mjs',
    `const lines = ['-----BEGIN RSA PRIVATE KEY-----']; for (let i = 0; i < 1500; i++) lines.push('SECRET_BODY_CHUNK_' + i + '_' + 'A'.repeat(60)); lines.push('-----END RSA PRIVATE KEY-----'); lines.push('AFTER_SAFE_LINE'); console.log(lines.join('\\n'));\n`,
  );
  writeRepoFile(
    apiDir,
    '.newview/config.yaml',
    stringifyCompactYaml({
      schemaVersion: 1,
      project: { id: 'r2', repositories: { web: {}, api: {} } },
      repository: {
        alias: 'api',
        commands: {
          'run-dev': { run: 'npm run dev' },
          'start-sub': { run: 'node srv.mjs', cwd: 'subdir' },
          'root-probe': { run: 'node -e "process.exit(require(\'fs\').existsSync(\'root-probe-marker.txt\') ? 0 : 1)"' },
          'emit-pem': { run: 'node scripts/pem.mjs' },
          'step-1': { run: 'node -e "setTimeout(() => console.log(\'one\'), 600)"' },
          'step-2': { run: 'node -e "require(\'fs\').writeFileSync(\'step2-ran.txt\', \'yes\')"' },
          'big-diag': { run: 'node -e "for (let i = 0; i < 250; i++) console.log(\'diag-\' + i)"' },
          'start-db': { run: 'node -e "setInterval(() => {}, 5000)"' },
        },
        services: {
          db: { startCommand: 'start-db' },
          'sub-srv': { startCommand: 'start-sub' },
          'dep-srv': { startCommand: 'start-sub', dependsOn: ['db'] },
        },
      },
    }),
  );
  writeRepoFile(
    apiDir,
    '.newview/setup/s.setup.yaml',
    stringifyCompactYaml({
      schemaVersion: 1,
      id: 's',
      title: 'S',
      groups: [
        {
          id: 'api',
          repo: 'api',
          actions: [
            { id: 'dev', command: 'run-dev' },
            { id: 'sub-log', service: 'sub-srv', ready: { log: 'READY_START', timeoutSeconds: 10 } },
            { id: 'sub-probe', service: 'sub-srv', ready: { command: 'root-probe', timeoutSeconds: 10 } },
            { id: 'pem', command: 'emit-pem' },
            { id: 's1', command: 'step-1' },
            { id: 's2', command: 'step-2' },
          ],
        },
      ],
    }),
  );
  git(apiDir, ['add', '.']);
  git(apiDir, ['commit', '-m', 'api init']);
  const apiRev = resolveCommit(apiDir, 'HEAD');

  const resolved = resolveLocalPlan({
    originRepo: 'api',
    originGuide: { id: 'g-api', repo: 'api', schemaVersion: 1, changeId: 'c1', title: 'G', purpose: 'P', comparison: { base: apiRev }, steps: [] },
    plan: {
      id: 'p1',
      scenario: 'r2',
      setup: { template: { repo: 'api', path: '.newview/setup/s.setup.yaml' }, select: ['api'] },
      // 4-11: Inline service `dep-srv` depends on `db` which is NOT included!
      actions: [{ repo: 'api', service: 'dep-srv' }],
    },
    repoCwds: { api: apiDir, web: webDir },
    reviewedCommits: { api: apiRev },
    changedFilesByRepo: { api: new Set(['scripts/launch.mjs']) },
    // R2-4-C: Trusted workspace contains ONLY webDir, NOT apiDir -> api steps MUST have isExternalCheckout: true!
    trustedWorkspaceRoots: [webDir],
  });

  // R2-4-C: Every api step requires external grant when workspace root is webDir!
  assert.equal(resolved.steps.every(s => s.isExternalCheckout === true), true);
  // 4-10: `npm run dev` watches transitive `scripts/launch.mjs`!
  const devStep = resolved.steps.find(s => s.key === 'api:dev');
  assert.equal(devStep.definitionChangedInPr, true);
  assert.ok(devStep.definitionChangedPaths.includes('scripts/launch.mjs'));
  // 4-11: Inline service `dep-srv` preserves `dependsOn: ['db']`!
  const inlineDepSrv = resolved.steps.find(s => s.catalogId === 'dep-srv');
  assert.ok(inlineDepSrv.needs.includes('service:api:db'));
  assert.ok(resolved.diagnostics.some(d => d.code === 'setup.missing-service-dependency'));

  const runner = new LocalTestRunner();
  t.after(async () => {
    await runner.stopControlledServices();
  });

  // 4-12: Stale generation after resetSession() cannot grant or run!
  const staleGen = runner.getSessionGeneration();
  await runner.resetSession();
  assert.equal(runner.grantExternalCheckout('api', apiDir, staleGen), false);
  assert.equal(runner.hasExternalGrant('api', apiDir), false);
  const staleRun = await runner.runSteps(resolved, ['api:pem'], { isTrusted: true, expectedGeneration: staleGen });
  assert.equal(staleRun.ok, false);

  // Grant on current generation
  const liveGen = runner.getSessionGeneration();
  assert.equal(runner.grantExternalCheckout('api', apiDir, liveGen), true);

  // 4-11: Inline service with unsatisfied dependency is blocked by runner!
  const blockedInline = await runner.runSteps(resolved, [inlineDepSrv.key], { isTrusted: true, expectedGeneration: liveGen });
  assert.equal(blockedInline.ok, false);
  assert.equal(blockedInline.states[inlineDepSrv.key].status, 'blocked');

  // 4-15: Long >64KB PEM private key block stays redacted until END marker, leaving post-key line visible!
  const pemRes = await runner.runSteps(resolved, ['api:pem'], { isTrusted: true, expectedGeneration: liveGen });
  assert.equal(pemRes.ok, true);
  const pemOut = pemRes.states['api:pem'].outputTail.join('\n');
  assert.ok(!pemOut.includes('SECRET_BODY_CHUNK_'), 'Long PEM key body must never leak after buffer cap!');
  assert.ok(pemOut.includes('AFTER_SAFE_LINE'));

  // 4-17: Readiness marker at start of >20KB single write matches immediately!
  const longLogRes = await runner.runSteps(resolved, ['api:sub-log'], { isTrusted: true, expectedGeneration: liveGen });
  assert.equal(longLogRes.ok, true);
  assert.equal(longLogRes.states['api:sub-log'].status, 'ready');

  // 4-16: Readiness probe with omitted cwd runs at repo root (NOT service `subdir`) and passes!
  const rootProbeRes = await runner.runSteps(resolved, ['api:sub-probe'], { isTrusted: true, expectedGeneration: liveGen });
  assert.equal(rootProbeRes.ok, true);
  assert.equal(rootProbeRes.states['api:sub-probe'].status, 'ready');
  await runner.stopControlledServices();

  // 4-13: Stop cancels and joins active two-command batch so step-2 NEVER runs; overlapping dispatch returns ok: false!
  const batchPromise = runner.runSteps(resolved, ['api:s1', 'api:s2'], { isTrusted: true, expectedGeneration: liveGen });
  await new Promise(r => setTimeout(r, 80));
  const overlapRes = await runner.runSteps(resolved, ['api:s1'], { isTrusted: true, expectedGeneration: liveGen });
  assert.equal(overlapRes.ok, false, 'Overlapping run on active in-flight command must return ok: false');
  const stopped = await runner.stopControlledServices();
  assert.equal(stopped.ok, true);
  const batchRes = await batchPromise;
  assert.equal(batchRes.ok, false);
  await new Promise(r => setTimeout(r, 200));
  assert.equal(existsSync(join(apiDir, 'step2-ran.txt')), false, 'Step 2 must never execute after Stop!');

  // R2-4-G: Manual diagnostic output is bounded to MAX_LOG_LINES (80)!
  const diagRes = await runner.runDiagnosticCommand(
    { id: 'big-diag', run: 'node -e "for (let i = 0; i < 250; i++) console.log(\'diag-\' + i)"' },
    apiDir,
    { isTrusted: true, expectedGeneration: liveGen },
  );
  assert.equal(diagRes.ok, true);
  assert.ok(diagRes.output.length <= 80, `Expected bounded diagnostic output <= 80, got ${diagRes.output.length}`);
  assert.equal(diagRes.output.at(-1), 'diag-249');
});

test('Round 2 PR #4 multirepo: single-component SCP (Nav-12), subdirectory read rejection (Nav-6), pinned lock verification (Nav-4), duplicate ID before changeId (Nav-5 #6), sibling secret scan (Nav-5 #8), async clone-map save (Item #9)', async t => {
  const root = mkdtempSync(join(tmpdir(), 'newview-r2-mr-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const apiDir = join(root, 'api');
  const webDir = join(root, 'web');
  const clonesFile = join(root, 'clones.yaml');
  for (const d of [apiDir, webDir]) {
    mkdirSync(d, { recursive: true });
    git(d, ['init', '-b', 'main']);
    git(d, ['config', 'core.autocrlf', 'false']);
    writeRepoFile(d, 'README.md', '# repo\n');
    git(d, ['add', '.']);
    git(d, ['commit', '-m', 'init']);
  }

  // Nav-12: Single-component SCP remote permitted by schema MUST pass isValidRemoteUrl!
  assert.equal(isValidRemoteUrl('git@internal.example:api.git'), true);

  // Nav-4 Item #5: Tampering with imported lock file on disk MUST NOT bypass policyLock.blob!
  const baseCfg = {
    schemaVersion: 1,
    project: { id: 'cross-app', repositories: { api: {}, web: { remote: 'git@internal.example:web.git' } } },
    repository: { alias: 'api' },
  };
  const mat = materializeLock(baseCfg);
  const importedCfg = {
    schemaVersion: 1,
    project: { from: { repo: 'platform', path: '.newview/config.yaml', revision: '1'.repeat(40) } },
    repository: { alias: 'api', policyLock: { lock: '.newview/locks/v1.yaml', blob: mat.blob } },
  };
  writeRepoFile(apiDir, '.newview/locks/v1.yaml', mat.yaml);
  writeRepoFile(apiDir, '.newview/config.yaml', stringifyCompactYaml(importedCfg));
  git(apiDir, ['add', '.']);
  git(apiDir, ['commit', '-m', 'commit verified lock']);
  // Tamper lock on disk without updating policyLock.blob
  writeRepoFile(apiDir, '.newview/locks/v1.yaml', mat.yaml.replace('cross-app', 'tampered-project'));
  const resolvedCat = resolveEffectiveProjectCatalog(apiDir, importedCfg, null);
  assert.equal(resolvedCat.projectId, 'cross-app', 'Catalog must use verified policy-tree lock, never tampered disk lock!');

  // Nav-6: Hand-edited subdirectory mapping in clones.yaml MUST return invalid-mapping on read!
  const subDir = join(webDir, 'sub');
  mkdirSync(subDir, { recursive: true });
  writeFileSync(
    clonesFile,
    stringifyCompactYaml({ schemaVersion: 1, projects: { 'cross-app': { clones: { web: subDir } } } }),
    'utf8',
  );
  const apiHead = resolveCommit(apiDir, 'HEAD');
  const originGuide = {
    schemaVersion: 1,
    id: 'api-g',
    changeId: 'chg-1',
    repo: 'api',
    title: 'API',
    purpose: 'P',
    comparison: { base: apiHead },
    coordination: { origin: { repo: 'api', guide: 'api-g' }, participants: [{ repo: 'web', guide: 'web-g' }] },
    entry: 's1',
    steps: [{ id: 's1', title: 'S1' }],
  };
  const subRes = resolveMultiRepoFlowSequence({
    originCwd: apiDir,
    originCommit: apiHead,
    originGuide,
    config: baseCfg,
    clonesPath: clonesFile,
  });
  assert.equal(subRes.participants[0].state, 'invalid-mapping');
  assert.match(subRes.participants[0].reason, /subdirectory/i);

  // Item #9: Async clone-map save yields cleanly while waiting on a transient lock held by current process!
  const lockFile = `${clonesFile}.lock`;
  writeFileSync(lockFile, `${process.pid}:transient\n`, 'utf8');
  setTimeout(() => rmSync(lockFile, { force: true }), 60);
  await saveCloneMappingAsync('cross-app', 'web', webDir, clonesFile);
  assert.equal(safeLoadClonesFile(clonesFile).clones.projects['cross-app'].clones.web, webDir);

  // Nav-5 Item #6: Two guides sharing (repo, id) with different changeIds in the same commit MUST be ambiguous!
  const webBase = resolveCommit(webDir, 'HEAD');
  const makeWebGuide = (changeId, body) =>
    stringifyCompactYaml({
      schemaVersion: 1,
      id: 'web-g',
      changeId,
      repo: 'web',
      title: 'Web',
      purpose: 'P',
      comparison: { base: webBase },
      entry: 'w1',
      steps: [{ id: 'w1', title: 'W1', body }],
    });
  writeRepoFile(webDir, '.newview/reviews/a.newview.yaml', makeWebGuide('chg-1', 'Matches changeId.'));
  writeRepoFile(webDir, '.newview/reviews/b.newview.yaml', makeWebGuide('chg-other', 'Different changeId.'));
  git(webDir, ['add', '.']);
  git(webDir, ['commit', '-m', 'duplicate id']);
  const dupRes = resolveMultiRepoFlowSequence({
    originCwd: apiDir,
    originCommit: apiHead,
    originGuide,
    config: baseCfg,
    clonesPath: clonesFile,
  });
  assert.equal(dupRes.participants[0].state, 'ambiguous');
  assert.equal(dupRes.participants[0].candidates[0].duplicatePaths.length, 2);

  // Nav-5 Item #8: Sibling guide containing a credential emits `secret.detected` diagnostic and is withheld!
  rmSync(join(webDir, '.newview/reviews/b.newview.yaml'));
  const synthToken = 'ghp_' + 'A1B2C3D4E5F6G7H8I9J0K1L2M3N4O5P6Q7R8';
  writeRepoFile(webDir, '.newview/reviews/a.newview.yaml', makeWebGuide('chg-1', `Leaky token ${synthToken}`));
  git(webDir, ['add', '-A']);
  git(webDir, ['commit', '-m', 'guide with secret']);
  const secRes = resolveMultiRepoFlowSequence({
    originCwd: apiDir,
    originCommit: apiHead,
    originGuide,
    config: baseCfg,
    clonesPath: clonesFile,
  });
  assert.equal(secRes.participants[0].state, 'not-found');
  assert.ok(secRes.diagnostics.some(d => d.code === 'secret.detected'));
});
