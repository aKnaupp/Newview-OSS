import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parse } from 'yaml';
import { validateDocument } from './support/schema.mjs';

const readGuide = name => parse(readFileSync(new URL(`../spec/v1/examples/${name}.newview.yaml`, import.meta.url), 'utf8'));
const guide = readGuide('compact');
const emptyOid = createHash('sha1').update('blob 0\0').digest('hex');
const fullOid = guide.refs.limit.after.blob;
const check = doc => validateDocument('guide', doc);

const mutations = [
  ['blank description', doc => { doc.purpose = ' \t'; }],
  ['control character and traversal', doc => { doc.refs.limit.path = 'foo\n/../unsafe'; }],
  ['Unicode line separator and traversal', doc => { doc.refs.limit.path = 'foo\u2028/../unsafe'; }],
  ['lock outside the lock directory', doc => { doc.template = { lock: 'README.md', blob: fullOid }; }],
  ['mixed object formats within a selection', doc => { doc.refs.limit.before.blob = '0'.repeat(64); }],
  ['mixed object formats across selections', doc => { doc.refs.test.after.blob = '0'.repeat(64); }],
  ['comparison head in the wrong object format', doc => { doc.comparison.head = '0'.repeat(64); }],
  ['reversed line range', doc => { doc.refs.limit.after.lines = [3, 2]; }],
  ['start-of-file anchor on line two', doc => { doc.refs.limit.after.lines = [2, 2]; }],
  ['claimed neighbor preceding start of file', doc => { doc.refs.limit.after.anchor.before = [doc.refs.limit.after.anchor.digest]; }],
  ['foreign guide in local reference table', doc => { Object.assign(doc.refs.test, { repo: doc.repo, guide: 'elsewhere' }); }],
  ['missing revision for direct foreign context', doc => { Object.assign(doc.refs.test, { repo: 'other', role: 'context' }); }],
  ['test note without evidence', doc => { delete doc.steps[0].evidence; doc.steps[0].testNote = 'Missing case'; }],
  ['test note with only fixture evidence', doc => { doc.evidence[0].kind = 'fixture'; doc.steps[0].testNote = 'Missing case'; }],
  ['expanded duplicate block', doc => { doc.steps[0].refs.push({ repo: doc.repo, guide: doc.id, ref: 'limit' }); }],
  ['mixed shorthand and interleaved blocks', doc => { doc.steps[0].content = [{ ref: 'limit' }]; }],
  ['unrelated navigation metadata', doc => {
    doc.coordination = { origin: { repo: doc.repo, guide: doc.id }, recommendedMergeOrder: [{ repo: doc.repo, guide: doc.id }] };
  }],
  ['duplicate revert with different reasons', doc => {
    doc.reverts = ['one', 'two'].map(reason => ({ repo: doc.repo, guide: 'retired', reason }));
  }],
  ['empty optional collection', doc => { doc.questions = []; }],
  ['unknown classification selection', doc => { doc.classifications[0].ref = 'absent'; }],
  ['generated mark on line selection', doc => { doc.classifications[0].kind = 'test-generated'; }],
  ['missing side of a classification', doc => { doc.classifications[0].side = 'before'; }],
  ['old parallel whole-file selector', doc => { doc.classifications = [{ kind: 'test-generated', file: { before: null, after: { path: 's', object: fullOid } } }]; }],
  ['namespace ending in a hyphen', doc => { doc.extensions = { 'org.newview-': {} }; }],
  ['stored guide approval', doc => { doc.confirmations = []; }],
  ['stored step approval', doc => { doc.steps[0].confirmed = true; }],
];

for (const [name, mutate] of mutations) {
  test(`guide rejects ${name}`, () => {
    const changed = structuredClone(guide);
    mutate(changed);
    assert.throws(() => check(changed));
  });
}

function regular(path, mode = '100644', object = fullOid) {
  return { path, mode, object };
}

const fileCases = [
  ['empty', null, regular('empty', '100644', emptyOid), true],
  ['empty', regular('empty', '100755', emptyOid), null, true],
  ['empty', regular('a', '100644', emptyOid), regular('b', '100644', emptyOid), false],
  ['empty', regular('a'), null, false],
  ['empty', null, regular('a', '120000', emptyOid), false],
  ['mode', regular('a'), regular('a', '100755'), true],
  ['mode', regular('a'), regular('a'), false],
  ['mode', null, regular('a'), false],
  ['binary', null, regular('image'), true],
  ['binary', regular('link', '120000'), null, false],
  ['content', null, regular('snapshot.txt'), true],
  ['content', null, regular('snapshot.txt', '120000'), false],
  ['symlink', null, regular('link', '120000'), true],
  ['symlink', regular('link', '120000'), regular('file'), false],
  ['submodule', regular('dep', '160000'), null, true],
  ['submodule', null, regular('dep'), false],
  ['typechange', regular('file'), regular('file', '120000'), true],
  ['typechange', regular('file', '120000'), regular('file'), true],
  ['typechange', regular('file'), regular('file', '100755'), false],
  ['rename', regular('old'), regular('new'), true],
  ['rename', regular('old'), regular('old'), false],
];

test('file reference change kind agrees with Git entry modes and present sides', () => {
  for (const [change, before, after, valid] of fileCases) {
    const doc = structuredClone(guide);
    doc.refs.event = { kind: 'file', change, before, after };
    if (valid) assert.doesNotThrow(() => check(doc), change);
    else assert.throws(() => check(doc), undefined, change);
  }
});

test('manual guides may omit anchors and name an immutable reviewed commit', () => {
  const doc = structuredClone(guide);
  delete doc.refs.limit.before.anchor;
  delete doc.refs.limit.after.anchor;
  doc.comparison.head = fullOid;
  assert.doesNotThrow(() => check(doc));
});

test('custom evidence can carry namespaced JSON data; a remote clone may use another hash format', () => {
  const doc = structuredClone(guide);
  const foreignId = 'a'.repeat(64);
  doc.evidence.push({
    id: 'sample', kind: 'org.example.audit', label: 'Audit', ref: 'foreign',
    extensions: { 'org.example.audit': { source: 'operations' } },
  });
  doc.refs.foreign = {
    role: 'context', repo: 'frontend', path: 'index.ts', symbol: null,
    before: null, after: { lines: [1, 1], blob: foreignId, revision: foreignId },
  };
  assert.doesNotThrow(() => check(doc));
});

test('entry selects the first resolved step or first sequence member, while opaque members stay available', () => {
  const doc = readGuide('guide');
  assert.doesNotThrow(() => check(doc));
  doc.entry = doc.flows[0].sequence[1];
  assert.throws(() => check(doc), /first member/);
  doc.flows = doc.flows.slice(1);
  doc.entry = 'enqueue';
  assert.throws(() => check(doc), /first resolved step/);
  doc.entry = 'authorize';
  assert.doesNotThrow(() => check(doc));
});

test('linked local plans reject recursion and allow independent reuse and unavailable participants', () => {
  const doc = readGuide('qa-preflight');
  const root = doc.tryLocally[0];
  const link = plan => ({ repo: doc.repo, guide: doc.id, plan });
  const anotherPlan = (id, actions) => ({ id, scenario: root.scenario, expected: 'Ready.', actions });
  doc.tryLocally.push(
    anotherPlan('first', [link('shared')]),
    anotherPlan('second', [link('shared')]),
    anotherPlan('shared', [{ repo: 'unavailable', guide: 'another', plan: 'shared' }]),
  );
  root.actions = [link('first'), link('second')];
  assert.doesNotThrow(() => check(doc));
  doc.tryLocally[3].actions = [link(root.id)];
  assert.throws(() => check(doc), /recursive local plan link/);
  root.actions = [link(root.id)];
  assert.throws(() => check(doc), /recursive local plan link/);
});

test('coordination validates participant membership, cycles, and merge order agreement', () => {
  const selfDep = readGuide('guide');
  selfDep.coordination.dependencies = [{
    participant: selfDep.coordination.participants[0],
    dependsOn: selfDep.coordination.participants[0],
    reason: 'Self loop.',
  }];
  assert.throws(() => check(selfDep), /depend on itself/);

  const unknownOrder = readGuide('guide');
  unknownOrder.coordination.recommendedMergeOrder.push({ repo: 'ghost', guide: 'missing' });
  assert.throws(() => check(unknownOrder), /must belong to the change/);

  const reversedOrder = readGuide('guide');
  reversedOrder.coordination.recommendedMergeOrder.reverse();
  assert.throws(() => check(reversedOrder), /contradicts/);

  // R1-02: Partial recommendation contradicting transitive dependencies fails
  const transitive = readGuide('guide');
  const api = transitive.coordination.origin;
  const web = transitive.coordination.participants[0];
  const history = { repo: 'history', guide: 'history-export' };
  transitive.coordination.participants.push(history);
  transitive.coordination.dependencies = [
    { participant: web, dependsOn: api, reason: 'API deploys before web.' },
    { participant: history, dependsOn: web, reason: 'History deploys after web.' },
  ];
  transitive.coordination.recommendedMergeOrder = [history, api];
  assert.throws(() => check(transitive), /contradicts/);

  transitive.coordination.recommendedMergeOrder = [api, history];
  assert.doesNotThrow(() => check(transitive));

  // R1-02: Non-origin participant cannot declare overview coordination fields
  const foreignOrigin = readGuide('web');
  foreignOrigin.coordination.participants = [{ repo: 'web', guide: foreignOrigin.id }];
  foreignOrigin.coordination.recommendedMergeOrder = [
    { repo: 'web', guide: foreignOrigin.id },
    foreignOrigin.coordination.origin,
  ];
  assert.throws(() => check(foreignOrigin), /only the designated origin guide/);
});

test('architecture map validates unique node IDs, local displayed refs, and edge endpoints', () => {
  const badRef = readGuide('guide');
  badRef.architecture.nodes[1].target.ref = 'unknown-ref';
  assert.throws(() => check(badRef), /unknown local target ref/);

  const undisplayedRef = readGuide('guide');
  undisplayedRef.architecture.nodes[1].target.ref = 'write-job';
  assert.throws(() => check(undisplayedRef), /must be displayed by target step/);

  const badEdge = readGuide('guide');
  badEdge.architecture.edges[0].to = 'missing-node';
  assert.throws(() => check(badEdge), /known architecture nodes/);
});

test('tryLocally setup changes validate selected actions, local steps, and displayed change refs', () => {
  const unknownStep = readGuide('qa-preflight');
  unknownStep.tryLocally[0].setup.changes[0].step = 'absent-step';
  assert.throws(() => check(unknownStep), /unknown local step/);

  const unselectedAction = readGuide('qa-preflight');
  unselectedAction.tryLocally[0].setup.changes[0].action = 'start-api';
  assert.throws(() => check(unselectedAction), /unselected setup action/);

  const undisplayedRef = readGuide('qa-preflight');
  undisplayedRef.tryLocally[0].setup.changes[0].ref = 'check-failure';
  assert.throws(() => check(undisplayedRef), /must be displayed by named step/);
});

test('contradictory classifications on the same side fail while independent sides pass', () => {
  const conflict = readGuide('compact');
  conflict.classifications.push({ kind: 'comment', ref: 'test', side: 'after' });
  assert.throws(() => check(conflict), /contradictory or duplicate classification/);

  const independent = readGuide('compact');
  independent.classifications = [
    { kind: 'comment', ref: 'limit', side: 'before' },
    { kind: 'test', ref: 'limit', side: 'after' },
  ];
  assert.doesNotThrow(() => check(independent));

  // R1-03: Conflicting kinds on identical/overlapping Git lines under two distinct ref IDs fail
  const aliasConflict = readGuide('compact');
  aliasConflict.refs.testAlias = structuredClone(aliasConflict.refs.test);
  aliasConflict.classifications.push({ kind: 'comment', ref: 'testAlias', side: 'after' });
  assert.throws(() => check(aliasConflict), /contradictory classification/);
});
