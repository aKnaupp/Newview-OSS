import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { parse } from 'yaml';
import { validateDocument } from './support/schema.mjs';
import { fixtureGitEnv } from './support/git-env.mjs';

// Conformance vectors for one local, two-flow guide. Git supplies the changed
// lines; the expected coverage and before-side omissions are hand-counted.
const fixture = JSON.parse(readFileSync(new URL('../spec/v1/fixtures/coverage/fee-change.json', import.meta.url)));
const source = 'src/charge.js';
const snapshot = 'snapshots/fee.snap';
const policy = '.newview/team.yaml';
const oldPolicy = [
  'schemaVersion: 1', 'id: payments', 'version: "1"', 'allowAuthorClassifications: false',
  'exclusions:',
  '  - {id: generated-fees, kind: regenerated, paths: [generated/fees.js], reason: Built from the fee schedule.}',
  '  - {id: fee-test, kind: test, paths: [tests/fee.test.js], reason: Dedicated fee regression.}'
];
const snapshotRule = '  - {id: fee-output, kind: test-generated, paths: [snapshots/fee.snap], reason: Snapshot from the fee test.}';
let repo, base, head, proposed, testOnly, regenerated, guide, candidateLines;
const treeEntries = new Map();

function git(...args) {
  return execFileSync('git', ['-C', repo, '-c', 'core.autocrlf=false', '-c', 'core.hooksPath=disabled-hooks',
    '-c', 'user.name=Newview Fixture', '-c', 'user.email=fixture@example.invalid', ...args], {
    encoding: 'utf8', env: fixtureGitEnv()
  });
}

function write(path, lines) {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), lines.join('\n') + '\n');
}

function commit(message) {
  git('add', '--all');
  git('commit', '-qm', message, '--no-gpg-sign');
  return git('rev-parse', 'HEAD').trim();
}

function side(path, revision, lines) {
  return lines && { blob: entryAt(revision, path).oid, lines };
}

function entryAt(revision, path) {
  const selector = revision + ':' + path;
  if (!treeEntries.has(selector)) {
    const oid = git('rev-parse', selector).trim();
    const content = git('cat-file', 'blob', oid);
    const lineCount = content.replace(/\n$/, '').split('\n').length;
    treeEntries.set(selector, { oid, lineCount });
  }
  return treeEntries.get(selector);
}

function ref(path, oldLines, newLines) {
  return { path, symbol: null, before: side(path, base, oldLines), after: side(path, head, newLines) };
}

before(() => {
  repo = mkdtempSync(join(tmpdir(), 'newview-coverage-'));
  git('init', '-q', '--template=');
  for (const [path, lines] of Object.entries(fixture.base)) write(path, lines);
  write(policy, oldPolicy);
  base = commit('Base with a strict snapshot policy');
  for (const [path, lines] of Object.entries(fixture.head)) write(path, lines);
  rmSync(join(repo, 'src/legacy.js'));
  head = commit('Change fee validation and retire the legacy path');
  write(policy, [...oldPolicy, snapshotRule]);
  proposed = commit('Propose a repository rule for the fee snapshot');
  write('tests/fee.test.js', ['assert.equal(charge(sampleOrder), 15);']);
  testOnly = commit('Add only a regression test');
  write('generated/fees.js', ['export const schedule = [15];']);
  regenerated = commit('Refresh only the generated fee schedule');
  candidateLines = changedLines();

  guide = validateDocument('guide', {
    schemaVersion: 1, id: 'fees', changeId: 'fees', repo: 'payments', title: 'Charge current fees',
    purpose: 'Apply the current fee after the active-account check.', comparison: { base, head }, entry: 'charge',
    flows: [{ id: 'pay', title: 'Charge an order', steps: ['charge'] },
      { id: 'migration', title: 'Remove old fees', steps: ['retire'] }],
    steps: [{ id: 'charge', title: 'Check the account and charge', refs: ['account', 'fee', 'context'], evidence: ['sample'] },
      { id: 'retire', title: 'Remove the obsolete export', refs: ['legacy', 'fee'] },
      { id: 'currency', title: 'Set the currency', refs: ['currency'] }],
    refs: {
      account: ref(source, [2, 2], [2, 2]), fee: ref(source, [4, 4], [3, 3]),
      permission: ref(source, [3, 3], null), legacy: ref('src/legacy.js', [1, 1], null),
      currency: ref(source, null, [8, 8]), context: { ...ref(source, null, [8, 8]), role: 'context' },
      comment: ref(source, null, [5, 5]), fixture: ref(source, null, [6, 6]), assertion: ref(source, null, [7, 7]),
      snapshot: { kind: 'file', change: 'content', before: null,
        after: { path: snapshot, mode: '100644', object: entryAt(head, snapshot).oid } }
    },
    evidence: [{ id: 'sample', kind: 'test', label: 'Charge fifteen for a sample order', ref: 'assertion' }],
    classifications: [{ kind: 'comment', ref: 'comment' }, { kind: 'test-setup', ref: 'fixture' },
      { kind: 'test', ref: 'assertion' }, { kind: 'test-generated', ref: 'snapshot' }]
  });
});

after(() => { if (repo) rmSync(repo, { recursive: true, force: true }); });

function coordinates(path, side, first, count) {
  return Array.from({ length: count }, (_, offset) => [path, side, first + offset].join(':'));
}

// Only regular text and linear local flows occur in this fixture.
function changedLines() {
  const units = [], replaced = [];
  for (const path of new Set([...Object.keys(fixture.base), ...Object.keys(fixture.head)])) {
    const patch = git('diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--text', '--histogram', '-U0', base, head, '--', path);
    for (const match of patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
      const [, oldStart, oldCount = 1, newStart, newCount = 1] = match;
      (Number(newCount) ? replaced : units).push(...coordinates(path, 'before', Number(oldStart), Number(oldCount)));
      units.push(...coordinates(path, 'after', Number(newStart), Number(newCount)));
    }
  }
  return { units, replaced };
}

function selectedLines(block) {
  const selected = [];
  for (const [side, revision] of [['before', base], ['after', head]]) {
    const selector = block[side];
    if (!selector) continue;
    const path = selector.path ?? block.path;
    const { oid, lineCount } = entryAt(revision, path);
    if (oid !== (selector.blob ?? selector.object)) return [];
    const [first, last] = selector.lines ?? [1, lineCount];
    if (last > lineCount) return [];
    selected.push(...coordinates(path, side, first, last - first + 1));
  }
  return selected;
}

function policyAt(revision) {
  return validateDocument('template', parse(git('show', revision + ':' + policy)));
}

// The fixture's team rules contain only exact paths; it needs no glob engine.
function summary(walkthrough, rules) {
  const { units, replaced } = candidateLines;
  const rulePaths = new Set((rules.exclusions ?? []).flatMap(rule => rule.paths));
  const excluded = new Set([...units, ...replaced].filter(line => rulePaths.has(line.split(':')[0])));
  if (rules.allowAuthorClassifications !== false) {
    for (const mark of walkthrough.classifications) {
      for (const line of selectedLines(walkthrough.refs[mark.ref])) excluded.add(line);
    }
  }
  const linked = new Set();
  for (const stepId of new Set(walkthrough.flows.flatMap(flow => flow.steps))) {
    const step = walkthrough.steps.find(row => row.id === stepId);
    for (const id of step.refs) {
      const block = walkthrough.refs[id];
      if (block.role === 'context' || block.kind === 'file') continue;
      for (const line of selectedLines(block)) linked.add(line);
    }
  }
  const eligible = units.filter(line => !excluded.has(line));
  return {
    linked: eligible.filter(line => linked.has(line)).length, eligible: eligible.length,
    unexplained: eligible.filter(line => !linked.has(line)).sort(),
    unpairedBefore: replaced.filter(line => !excluded.has(line) && !linked.has(line)).sort()
  };
}

test('an independent flow counts before any visit; duplicate links and display context earn no extra lines', () => {
  assert.deepEqual(summary(guide, {}), fixture.expected.permissive);
  const updated = structuredClone(guide);
  updated.flows[0].steps.push('currency');
  assert.deepEqual(summary(updated, {}), { linked: 4, eligible: 4, unexplained: [], unpairedBefore: [source + ':before:3'] });
  updated.steps[0].refs.push('permission');
  assert.deepEqual(summary(updated, {}), { linked: 4, eligible: 4, unexplained: [], unpairedBefore: [] });
});

test('a stale setup mark exposes its changed line even though nearby test evidence verifies', () => {
  const updated = structuredClone(guide);
  updated.refs.fixture.after.blob = guide.refs.account.before.blob;
  const result = summary(updated, {});
  assert.equal(result.eligible, 5);
  assert.deepEqual(result.unexplained, [source + ':after:6', source + ':after:8']);
});

test('strict target rules keep author marks visible without excluding their lines', () => {
  assert.deepEqual(summary(guide, policyAt(base)), fixture.expected.strict);
  assert.deepEqual(git('diff', '--name-only', head, proposed).trim(), policy);
  // Isolate the same code delta to compare its classification under two target
  // revisions. The policy edit itself is also a changed file in its proposing PR.
  const afterRuleMerges = summary(guide, policyAt(proposed));
  assert.equal(afterRuleMerges.eligible, 7);
  assert.equal(afterRuleMerges.linked, 3);
  assert.deepEqual(afterRuleMerges.unexplained, fixture.expected.strict.unexplained.filter(line => !line.startsWith(snapshot + ':')));
  const unmarked = structuredClone(guide);
  unmarked.classifications = unmarked.classifications.filter(mark => mark.kind !== 'test-generated');
  assert.deepEqual(summary(unmarked, policyAt(proposed)), afterRuleMerges);
});

test('the zero-step exception distinguishes a test-only PR from an approved regeneration', () => {
  const rules = policyAt(proposed);
  const generatedPaths = new Set(rules.exclusions.filter(rule => rule.kind === 'regenerated').flatMap(rule => rule.paths));
  for (const [from, to, changed, permitsZeroSteps] of [
    [proposed, testOnly, 'tests/fee.test.js', false],
    [testOnly, regenerated, 'generated/fees.js', true]
  ]) {
    const files = git('diff', '--name-only', from, to).trim().split('\n');
    assert.deepEqual(files, [changed]);
    const classified = files.filter(file => rules.exclusions.some(rule => rule.paths.includes(file)));
    assert.deepEqual(classified, files, 'both changes have zero eligible production lines');
    assert.equal(files.length > 0 && files.every(file => generatedPaths.has(file)), permitsZeroSteps);
  }
});
