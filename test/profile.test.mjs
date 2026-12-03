import assert from 'node:assert/strict';
import test from 'node:test';
import { createRegistry, documentKinds, loadV1, parseV1, validateDocument } from './support/schema.mjs';

const extension = 'extensions:\n  com.example.test:\n    value: ';
const v1 = 'schemaVersion: 1\n';
const rejected = [
  ['empty document', ''],
  ['multiple documents', v1 + '---\nschemaVersion: 1\n'],
  ['sequence at root', '- schemaVersion: 1'],
  ['missing edition', 'entry: start'],
  ['duplicate edition', v1 + 'schemaVersion: 2'],
  ['quoted version', 'schemaVersion: "1"'],
  ['float version', 'schemaVersion: 1.0'],
  ['zero version', 'schemaVersion: 0'],
  ['malformed YAML', v1 + 'values: [one, two'],
  ['UTF-8 BOM', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(v1)])],
  ['malformed UTF-8', Buffer.concat([Buffer.from(v1 + '#'), Buffer.from([0xc3, 0x28])])],
  ['literal control in source', v1 + 'x: a\u0000b'],
  ['YAML 1.1 directive', '%YAML 1.1\n---\n' + v1],
  ['unknown YAML version', '%YAML 1.7\n---\n' + v1],
  ['repeated version directive', '%YAML 1.2\n%YAML 1.2\n---\n' + v1],
  ['unused TAG directive', '%TAG !e! tag:example.com,2026:\n---\n' + v1],
  ['repeated default tag handle', '%TAG !! tag:yaml.org,2002:\n---\n' + v1],
  ['bare non-specific tag', v1 + extension + '! value'],
  ['explicit standard tag', v1 + extension + '!!str value'],
  ['unused anchor', v1 + extension + '&a [hello]'],
  ['alias', v1 + 'extension: *absent'],
  ['unquoted merge key', v1 + extension + '{<<: {left: one}}'],
  ['duplicate string key', v1 + extension + '{key: 1, "key": 2}'],
  ['numeric key', v1 + extension + '{1: one}'],
  ['boolean key', v1 + extension + '{true: yes}'],
  ['complex key', v1 + extension + '{[a, b]: three}'],
  ['invalid Unicode escape', v1 + extension + '"\\uD800"'],
  ['raw unpaired surrogate', v1 + '# \udc00'],
  ['infinity in opaque metadata', v1 + extension + '.inf'],
  ['NaN in opaque metadata', v1 + extension + '.NaN'],
  ['negative zero integer', v1 + extension + '-0'],
  ['negative zero float', v1 + extension + '-0.0'],
  ['unsafe integer', v1 + extension + '9007199254740992'],
  ['float in line pair', v1 + 'refs: {x: {before: {lines: [1.0, 2]}}}'],
  ['float in PR number', v1 + 'pullRequest: {number: 42.0}'],
];

for (const [name, source] of rejected) {
  test(`v1 YAML rejects ${name}`, () => assert.throws(() => parseV1(source, 'guide')));
}

test('setup readiness timeouts are YAML integers', () => {
  const source = v1 + 'groups: [{actions: [{ready: {timeoutSeconds: 1e2}}]}]';
  assert.throws(() => parseV1(source, 'setup'), /integer scalar/i);
});

test('metadata supports finite floats, JSON keys and Unicode without changing types', () => {
  const source = '%YAML 1.2\n---\n' + v1 + extension
    + '{"<<": "literal", "true": true, "null": null, decimal: 1.25, one: 1.0, emoji: "\\U0001F680", exact: 9007199254740991}';
  const result = loadV1('clones', Buffer.from(source)).extensions['com.example.test'].value;
  assert.deepEqual(result, { '<<': 'literal', true: true, null: null, decimal: 1.25, one: 1, emoji: '🚀', exact: Number.MAX_SAFE_INTEGER });
});

test('opaque metadata keys keep normal JSON meanings', () => {
  const value = loadV1('clones', v1 + extension + '{__proto__: {inherited: true}}').extensions['com.example.test'].value;
  assert.equal(Object.getPrototypeOf(value), Object.prototype);
  assert.ok(Object.hasOwn(value, '__proto__'));
  assert.equal(value.inherited, undefined);
});

test('dispatch a future edition before applying v1 representation restrictions', () => {
  for (const source of [
    'schemaVersion: 2\nfuture: &location [1, 2]\nalso: *location',
    '%TAG !e! tag:future.example,2026:\n---\nschemaVersion: 2\nmeaning: !e!atom value',
    'schemaVersion: 2\nfuture: {a: 1, a: 2}',
  ]) {
    assert.throws(() => loadV1('guide', source), { code: 'UNSUPPORTED_EDITION' });
  }
  assert.throws(() => validateDocument('guide', { schemaVersion: 99 }), { code: 'UNSUPPORTED_EDITION' });
});

test('each of the six public contracts compiles offline under Draft 2020-12 in strict mode', () => {
  const registry = createRegistry();
  assert.equal(documentKinds.length, 6);
  for (const kind of documentKinds) {
    assert.equal(typeof registry.getSchema(`urn:newview:schema:v1:${kind}`), 'function');
  }
});

test('an unknown core member remains invalid after parsing a well-formed document', () => {
  assert.throws(() => loadV1('clones', v1 + 'unrecognized: true'), /Invalid clones schema/);
});
