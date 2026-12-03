import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { loadV1, validateDocument } from './support/schema.mjs';

const fromRoot = path => new URL('../' + path, import.meta.url);
const sample = (kind, name = kind) =>
  loadV1(kind, readFileSync(fromRoot(`spec/v1/examples/${name}.yaml`), 'utf8'));
const config = () => ({ schemaVersion: 1, project: {id: 'team', repositories: {api: {}}}, repository: {alias: 'api'} });
const template = () => ({ schemaVersion: 1, id: 'default', version: '1' });
const severity = { local: 'warning', ci: 'error' };
const validate = (kind, doc) => assert.doesNotThrow(() => validateDocument(kind, doc));
const reject = (kind, doc) => assert.throws(() => validateDocument(kind, doc));

test('portable paths reject traversal across every forbidden line separator and accept dotfiles', () => {
  const c = config();
  for (const path of ['file\n/../x', 'file\r/../x', 'file\u2028/../x', 'file\u2029/../x',
    'a\x7fb', 'a\u0000b', '/root', 'x//y', 'a/../b', './file', 'C:/dev', 'a\\b', 'a/']) {
    c.repository.guidesDir = path;
    reject('config', c);
  }
  c.repository.guidesDir = '.newview/PR guides';
  validate('config', c);
});

test('published remotes are credential-free and never private paths', () => {
  const c = config();
  for (const remote of ['https://alice:sample@example.org/team/api.git', 'https://alice@example.org/team/api',
    'https://example.org/api?key=example', 'ssh://git@example.org/api#branch', 'host:org/api\u0000',
    'git@host:org/api?x', 'file:///home/me/api', 'C:private', 'C:/private', 'https://host/api\\subdir']) {
    c.project.repositories.api = {remote};
    reject('config', c);
  }
  for (const remote of ['github.com:acme/api.git', 'git@host:org/api.git', 'ssh://git@host:2222/org/api',
    'https://example.org/org/api.git', 'git@ssh.dev.azure.com:v3/team/project/api']) {
    c.project.repositories.api = {remote};
    validate('config', c);
  }
  c.project.repositories.api = {path: '/home/me/api'};
  reject('config', c);
});

test('self-hosted links, dedicated review repositories and named setup pins validate offline', () => {
  const c = config();
  c.project.repositories.reviews = {};
  c.project.repositories.api = {provider: 'gitlab', webUrl: 'https://git.example.org/team/api'};
  c.repository = {alias: 'reviews', mode: 'reviews', setups: {
    qa: {repo: 'api', path: '.newview/setup/qa.setup.yaml', revision: 'a'.repeat(40)},
  }};
  validate('config', c);
  c.repository.setups.again = {...c.repository.setups.qa};
  reject('config', c);
  delete c.repository.setups.again;
  c.project.repositories.api.webUrl += '?session=example';
  reject('config', c);
});

test('an imported catalog has an immutable local pin and supports offline source aliases', () => {
  const c = config();
  c.project = {from: {repo: 'catalog', revision: 'a'.repeat(40), path: '.newview/config.yaml'}};
  reject('config', c);
  c.repository.policyLock = {lock: '.newview/locks/api-001.yaml', blob: 'b'.repeat(40)};
  validate('config', c);
  c.project.from.remote = 'https://host/team/catalog';
  reject('config', c);
  delete c.project.from.repo;
  validate('config', c);
  c.repository.policyLock.lock = 'README.md';
  reject('config', c);
});

test('teams can require namespaced evidence and tagged scenarios but cannot redefine coverage.pending', () => {
  const t = template();
  t.rules = [{id: 'understand', severity, require: {scenarioTag: 'feature:report-export', fields: ['inputs']}}];
  validate('template', t);
  t.rules[0].require = {evidenceKind: 'org.example.metrics'};
  validate('template', t);
  t.rules[0].require.evidenceKind = 'org.example-.metrics';
  reject('template', t);
  t.rules[0].require = {evidenceKind: 'test'};
  t.rules[0].id = 'coverage.pending';
  reject('template', t);
});

test('repository policy can narrow exclusion paths and require ordinary coverage for author marks', () => {
  const t = template();
  t.allowAuthorClassifications = false;
  t.allowRepositoryExclusions = true;
  const rule = {id: 'billing-tests', kind: 'test-generated', paths: ['billing/**/*.snap'],
    excludePaths: ['billing/manual/**'], reason: 'The billing suite writes these snapshots.'};
  t.exclusions = [rule];
  t.signals = {billing: {paths: ['billing/**'], excludePaths: ['billing/manual/**']}};
  validate('template', t);
  const c = config();
  c.repository.exclusions = [{...rule}];
  c.repository.rules = [{id: 'qa-case', severity, require: {evidenceKind: 'test'}}];
  validate('config', c);
  c.repository.exclusions[0].excludePaths = ['billing/**/*bad**'];
  reject('config', c);
  t.exclusions.push({...rule});
  reject('template', t);
});

test('locks have three explicit provenance roots and each pointer reaches an existing value', () => {
  for (const key of ['/project', '/repository', '/effective']) {
    const lock = sample('lock');
    delete lock.origins[key];
    reject('lock', lock);
  }
  for (const key of ['/untrusted', '/project/missing', '/project/~3', '/effective/rules/length']) {
    const lock = sample('lock');
    lock.origins[key] = 'repository';
    reject('lock', lock);
  }
  const lock = sample('lock');
  lock.source = {builtin: 'v1'};
  lock.effective.id = 'builtin';
  lock.effective.version = '1';
  lock.teamTemplate = template();
  reject('lock', lock);
  delete lock.teamTemplate;
  lock.effective.version = '2';
  reject('lock', lock);
});

test('local recipes resolve ordered groups and report cycles before anything executes', () => {
  const doc = sample('setup', 'qa-services.setup');
  const [api, web] = doc.groups;
  web.actions[0].needs = [{group: api.id, action: api.actions[1].id}];
  validate('setup', doc);
  api.actions[0].needs = [{group: web.id, action: web.actions[0].id}];
  reject('setup', doc);
  delete api.actions[0].needs;
  web.actions[0].needs[0].action = 'absent';
  reject('setup', doc);
});

test('both published policy pins resolve to the exact Git blob bytes', () => {
  for (const [configFile, lockFile] of [
    ['spec/v1/examples/config.yaml', 'spec/v1/examples/lock.yaml'],
    ['.newview/config.yaml', '.newview/locks/builtin-v1.yaml'],
  ]) {
    const candidate = loadV1('config', readFileSync(fromRoot(configFile), 'utf8'));
    const bytes = readFileSync(fromRoot(lockFile));
    const lock = loadV1('lock', bytes.toString('utf8'));
    const algorithm = candidate.repository.policyLock.blob.length === 40 ? 'sha1' : 'sha256';
    const actual = createHash(algorithm).update(`blob ${bytes.length}\0`, 'ascii').update(bytes).digest('hex');
    assert.equal(actual, candidate.repository.policyLock.blob);
    assert.equal(lock.repository.alias, candidate.repository.alias);
    assert.deepEqual(lock.project.repositories, candidate.project.repositories);
  }
});

test('the sample offline lock reproduces the approved source and every local detector addition', () => {
  const config = sample('config');
  const lock = sample('lock');
  const team = sample('template');
  const detector = 'permission-change';
  assert.deepEqual(lock.source, config.project.templates[config.repository.defaultTemplate]);
  assert.deepEqual(lock.teamTemplate ?? lock.effective, team);
  assert.deepEqual(lock.effective, team);
  assert.deepEqual(lock.repository.signals[detector].anyOf,
    [team.signals[detector], config.repository.signals[detector]]);
  assert.equal(lock.origins[`/repository/signals/${detector}/anyOf/0`], 'team');
  assert.equal(lock.origins['/repository'], 'repository');
  assert.equal(lock.origins['/effective'], 'team');
  const { policyLock, defaultTemplate, signals, ...localResources } = config.repository;
  const { signals: resolvedSignals, ...snapshotResources } = lock.repository;
  assert.deepEqual(snapshotResources, localResources);
});
