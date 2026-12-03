import assert from 'node:assert/strict';
import test from 'node:test';
import { validateNavigation as validateSupportNavigation } from './support/navigation.mjs';
import { validateNavigation as validateCoreNavigation } from '../packages/core/dist/index.js';

const validators = [
  ['test/support/navigation', validateSupportNavigation],
  ['@newview/core', validateCoreNavigation],
];

const link = flow => ({ repo: 'api', guide: 'retry', flow });
const leaf = (id, steps) => ({ id, steps });
const step = (id, fields) => ({ id, ...fields });
const guide = (steps, flows, scenarios = []) => ({ id: 'retry', repo: 'api', steps, flows, scenarios });

for (const [implName, validateNavigation] of validators) {
test(`[${implName}] a back edge after an implicit forward step and a cyclic fork both fail`, () => {
  assert.throws(() => validateNavigation(guide([step('a'), step('b', { next: 'a' })])), /walkthrough cycle/);
  const branch = { choices: [{ id: 'stop', outcome: 'Done' }, { id: 'repeat', to: 'a' }] };
  assert.throws(() => validateNavigation(guide([step('a'), step('b', { branch })])), /walkthrough cycle/);
});

test('step identity includes the active flow and independent related flows allow a return', () => {
  const finish = { choices: [{ to: 'exit' }, { outcome: 'Finished' }] };
  const doc = guide(
    [step('a', { relatedFlows: ['detail'] }), step('b'), step('done', { branch: finish, relatedFlows: ['main'] }), step('exit', { outcome: 'Finished' })],
    [leaf('main', ['a', 'b', 'done', 'exit']), leaf('detail', ['b', 'a', 'done', 'exit'])]
  );
  // The forward edges are a -> b in main and b -> a in detail, never a cycle.
  assert.doesNotThrow(() => validateNavigation(doc));
});

test('a cycle through two composed members fails even when each leaf terminates alone', () => {
  const doc = guide([step('a'), step('b', { next: 'a' })], [leaf('one', ['a']), leaf('two', ['b'])]);
  assert.doesNotThrow(() => validateNavigation(doc));
  doc.flows.push({ id: 'both', sequence: [link('one'), link('two')] });
  assert.throws(() => validateNavigation(doc), /walkthrough cycle/);
});

test('recursive flow composition fails before expanding its steps', () => {
  const doc = guide([step('a')], [
    { id: 'outer', sequence: [link('inner')] },
    { id: 'inner', sequence: [link('outer')] }
  ]);
  assert.throws(() => validateNavigation(doc), /flow sequence cycle/);
});

test('missing external inputs cut the unverifiable portion of the route', () => {
  const external = { repo: 'worker', guide: 'consume', flow: 'job' };
  const doc = guide(
    [step('a', { next: { repo: 'worker', guide: 'consume', step: 'foreign' } }), step('b')],
    [{ id: 'all', sequence: [link('one'), external, link('two')] }, leaf('one', ['a']), leaf('two', ['b'])]
  );
  assert.doesNotThrow(() => validateNavigation(doc));
});

test('a scenario disambiguates a shared entry step by picking its flow', () => {
  const scenario = { id: 's', entryStep: 'a' };
  const doc = guide([step('a'), step('b')], [leaf('main', ['a', 'b']), leaf('detail', ['a'])], [scenario]);
  assert.throws(() => validateNavigation(doc), /entryFlow/);
  scenario.entryFlow = 'detail';
  assert.doesNotThrow(() => validateNavigation(doc));
  scenario.entryStep = 'b';
  assert.throws(() => validateNavigation(doc), /no unique entry occurrence/);
});

test('a branch arm cannot fall through into a sibling choice or flow boundary without explicit destination', () => {
  const fork = {
    choices: [
      { id: 'accepted', when: 'accepted', to: 'process' },
      { id: 'rejected', when: 'rejected', to: 'deny' },
    ],
  };
  const fallthrough = guide(
    [step('decide', { branch: fork }), step('process'), step('deny', { outcome: 'Denied' })],
    [leaf('main', ['decide', 'process', 'deny'])],
  );
  assert.throws(() => validateNavigation(fallthrough), /Ambiguous branch boundary/);

  const boundaryFallthrough = guide(
    [step('decide', { branch: fork }), step('deny', { outcome: 'Denied' }), step('process')],
    [leaf('main', ['decide', 'deny', 'process'])],
  );
  assert.throws(() => validateNavigation(boundaryFallthrough), /Ambiguous branch boundary/);

  const explicitJoin = guide(
    [
      step('decide', { branch: fork }),
      step('process', { next: 'join' }),
      step('deny', { next: 'join' }),
      step('join'),
      step('finish', { outcome: 'Done' }),
    ],
    [leaf('main', ['decide', 'process', 'deny', 'join', 'finish'])],
  );
  assert.doesNotThrow(() => validateNavigation(explicitJoin));
});

test('a nested branch join cannot implicitly fall through into its enclosing fork sibling arm', () => {
  const outer = {
    choices: [
      { id: 'allowed', when: 'allowed', to: 'inner' },
      { id: 'denied', when: 'denied', to: 'deny' },
    ],
  };
  const inner = {
    choices: [
      { id: 'fast', when: 'fast', to: 'fast-path' },
      { id: 'slow', when: 'slow', to: 'slow-path' },
    ],
  };
  const leaky = guide(
    [
      step('outer', { branch: outer }),
      step('inner', { branch: inner }),
      step('fast-path', { next: 'join' }),
      step('slow-path', { next: 'join' }),
      step('join'),
      step('deny', { outcome: 'Denied' }),
    ],
    [leaf('main', ['outer', 'inner', 'fast-path', 'slow-path', 'join', 'deny'])],
  );
  assert.throws(() => validateNavigation(leaky), /Ambiguous branch boundary/);

  const explicit = structuredClone(leaky);
  explicit.steps.find(s => s.id === 'join').outcome = 'Approved';
  assert.doesNotThrow(() => validateNavigation(explicit));
});
}
