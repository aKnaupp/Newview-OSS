import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { decode, encode } from '@toon-format/toon'
import { encode as tokenize } from 'gpt-tokenizer/encoding/o200k_base'
import { parse } from 'yaml'
import { clipboardCandidates, clipboardSamples, measureClipboard, measureExamples, shortestFormats } from '../scripts/measure.mjs'
import { loadV1, validateDocument } from './support/schema.mjs'
import { redactContext } from './support/secrets.mjs'

const spec = new URL('../spec/v1/', import.meta.url)

test('both clipboard texts strictly recover the same redacted step, code and branch', () => {
  const canary = 'ghp_' + 'Z'.repeat(36)
  const model = {
    guide: 'permissions', step: 'check', reason: 'Owner requested ' + canary,
    content: [{ text: 'Use the new guard.' }, { ref: 'guard' }],
    blocks: [{
      repo: 'api', path: 'src/export.ts', symbol: { name: 'publish' },
      before: null, after: { lines: [2, 3], code: '  authorize("' + canary + '");  \r\n\r\n' },
    }, { repo: 'web', ref: 'button', status: 'unavailable' }],
    branch: { at: 'guard', choices: [{ id: 'yes', to: 'send' }, { id: 'no', outcome: 'HTTP 403.' }] },
    data: { literal: '003', missing: null, decomposed: 'e\u0301', text: '"[a,b]": [x]' },
  }
  const redacted = redactContext(model)
  const offers = clipboardCandidates(redacted)
  assert.deepEqual(offers.map(offer => offer.format), ['YAML', 'TOON'])
  for (const { format, text, tokens } of offers) {
    assert.ok(!text.includes(canary), 'credential escaped redaction')
    assert.equal(tokens, tokenize(text).length)
    const value = format === 'YAML' ? parse(text) : decode(text, { strict: true })
    assert.deepEqual(value, redacted)
    assert.equal(value.blocks[0].after.code, '  authorize("[REDACTED]");  \r\n\r\n')
    assert.equal(value.reason, 'Owner requested [REDACTED]')
    assert.equal(value.blocks[1].status, 'unavailable')
  }
  assert.ok(model.blocks[0].after.code.includes(canary), 'source diff was mutated')
})

test('chooser acceptance traces retain the existing clipboard until an explicit selection', () => {
  const samples = new Map(clipboardSamples().map(({ name, value }) => [name, value]))
  samples.set('Equal counts', { repo: 'repo', step: 'test', title: 'a\n' })
  const vectors = JSON.parse(readFileSync(new URL('fixtures/clipboard-choices.json', spec), 'utf8'))
  for (const vector of vectors) {
    const value = samples.get(vector.sample)
    assert.ok(value, vector.sample)
    const offers = clipboardCandidates(value)
    assert.deepEqual(shortestFormats(offers), vector.fewerTokens)
    const writes = []
    for (const event of vector.events) {
      if (event.action === 'choose') {
        const chosen = offers.find(offer => offer.format === event.format)
        assert.ok(chosen, 'requested format missing')
        writes.push(chosen.text)
        const decoded = chosen.format === 'YAML' ? parse(chosen.text) : decode(chosen.text, { strict: true })
        assert.deepEqual(decoded, value)
      } else {
        assert.ok(['open', 'dismiss'].includes(event.action))
      }
      assert.equal(writes.length, event.expectedWrites, vector.case)
      if (event.expectedWrites === 0) assert.equal(writes.at(-1) ?? vector.initialClipboard, vector.initialClipboard)
    }
  }
})

test('count the complete candidate when copying format instructions', () => {
  const { value } = clipboardSamples()[0]
  const hints = { YAML: 'Newview review context in YAML.', TOON: 'Newview review context in TOON.' }
  const offers = clipboardCandidates(value)
  const labelled = clipboardCandidates(value, hints)
  for (const [i, item] of labelled.entries()) {
    assert.equal(item.text, hints[item.format] + '\n' + offers[i].text)
    assert.equal(item.tokens, tokenize(item.text).length)
    assert.ok(item.tokens > offers[i].tokens)
  }
})

test('the real reading probe preserves authoring order, classified snapshot and manual readiness', () => {
  const guide = loadV1('guide', readFileSync(new URL('examples/qa-preflight.newview.yaml', spec)))
  const recipe = loadV1('setup', readFileSync(new URL('examples/qa-services.setup.yaml', spec)))
  for (const [kind, value] of [['guide', guide], ['setup', recipe]]) {
    const decoded = decode(encode(value), { strict: true })
    validateDocument(kind, decoded)
    assert.deepStrictEqual(decoded, value)
  }
  const step = guide.steps.find(step => step.id === guide.entry)
  assert.deepEqual(step.content.map(item => item.ref ?? 'text'), ['text', 'qa-check', 'text', 'required-setting'])
  const caseId = step.evidence[0]
  const snapshot = guide.classifications.find(mark => mark.kind === 'test-generated')
  assert.equal(snapshot.test, caseId)
  assert.equal(guide.refs[snapshot.ref].after.path, 'test/check-qa.test.mjs.snapshot')
  assert.deepEqual(guide.tryLocally[0].setup.select, [{ group: 'api', actions: ['check-env'] }])
  const apiStart = recipe.groups.find(group => group.id === 'api').actions.find(action => action.id === 'start')
  assert.equal(apiStart.ready.manual.diagnostic, 'probe-api')
})

test('published measurements reproduce from every current example and full walkthrough sample', () => {
  const published = readFileSync(new URL('FORMAT-MEASUREMENTS.md', spec), 'utf8').split(/\r?\n/)
  for (const row of [...measureExamples(), ...measureClipboard()]) {
    assert.ok(published.includes(row), 'Update the measured row: ' + row)
  }
})
