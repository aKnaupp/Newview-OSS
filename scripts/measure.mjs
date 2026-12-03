import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { decode, encode } from '@toon-format/toon'
import { encode as tokenize } from 'gpt-tokenizer/encoding/o200k_base'
import { Document, isScalar, parse, visit } from 'yaml'
import { loadV1, validateDocument } from '../test/support/schema.mjs'

const spec = new URL('../spec/v1/', import.meta.url)

function yamlText(value) {
  const doc = new Document(value)
  visit(doc, {
    Seq(_, seq) {
      if (seq.items.every(isScalar)) seq.flow = true
    },
  })
  // Keep the final LF. Removing it can change the value of a block scalar.
  return doc.toString({ lineWidth: 0, flowCollectionPadding: false })
}

export function clipboardCandidates(redactedValue, headers = {}) {
  const bodies = { YAML: yamlText(redactedValue), TOON: encode(redactedValue) }
  const readers = { YAML: parse, TOON: text => decode(text, { strict: true }) }
  return Object.entries(bodies).map(([format, body]) => {
    assert.deepStrictEqual(readers[format](body), redactedValue)
    const text = headers[format] ? headers[format] + '\n' + body : body
    return { format, text, tokens: tokenize(text).length }
  })
}

export function shortestFormats(choices) {
  const fewest = Math.min(...choices.map(choice => choice.tokens))
  return choices.filter(choice => choice.tokens === fewest).map(choice => choice.format)
}

export function examplePayloads() {
  const fixtures = readdirSync(new URL('examples/', spec))
    .filter(file => file.endsWith('.yaml')).sort()
    .map(file => {
      const kind = file.endsWith('.newview.yaml') ? 'guide'
        : file.endsWith('.setup.yaml') ? 'setup'
        : (file.endsWith('-config.yaml') || file.endsWith('.config.yaml')) ? 'config'
        : file.replace(/\.yaml$/, '')
      const source = readFileSync(new URL('examples/' + file, spec), 'utf8').replaceAll('\r\n', '\n')
      return { name: file, kind, source }
    })
  const chapter = readFileSync(new URL('WALKTHROUGHS.md', spec), 'utf8').replaceAll('\r\n', '\n')
  for (const match of chapter.matchAll(/^```yaml\n([\s\S]*?)^```\s*$/gm)) {
    const source = match[1]
    const candidate = parse(source)
    if (!candidate?.schemaVersion) continue // An excerpt, such as a single plan.
    const kind = candidate.changeId ? 'guide' : 'setup'
    fixtures.push({ name: 'Walkthrough · ' + candidate.id, kind, source })
  }
  return fixtures
}

function metrics(text) {
  return Buffer.byteLength(text).toLocaleString('en-US') + ' / ' + tokenize(text).length.toLocaleString('en-US')
}

export function measureExamples() {
  return examplePayloads().map(({ name, kind, source }) => {
    const value = loadV1(kind, source)
    const toon = encode(value)
    const json = JSON.stringify(value)
    const decoded = decode(toon, { strict: true })
    assert.deepStrictEqual(decoded, value)
    validateDocument(kind, decoded)
    assert.deepStrictEqual(JSON.parse(json), value)
    return '| ' + [name, metrics(source), metrics(toon), metrics(json)].join(' | ') + ' |'
  })
}

export function clipboardSamples() {
  const code = Array.from({ length: 12 }, (_, i) => '    validate(record.fields[' + i + '])').join('\n') + '\n'
  return [
    { name: 'Multiline code', value: {
      guide: 'report-validation', step: 'validate-input', title: 'Verify required fields',
      content: [{ text: 'Reject incomplete reports before dispatch.' }, { ref: 'validate' }],
      blocks: [{
        ref: 'validate', repo: 'api', path: 'src/validate.py', symbol: 'validate_report',
        before: { lines: [2, 13], code }, after: { lines: [2, 14], code: code + '    enqueue(record)\n' },
      }],
    } },
    { name: 'Uniform inventory', value: {
      guide: 'report-validation', step: 'field-audit',
      fields: Array.from({ length: 36 }, (_, i) => ({
        file: 'fields.csv', row: i + 1, checked: i % 2 === 0,
      })),
    } },
  ]
}

export function measureClipboard() {
  return clipboardSamples().map(({ name, value }) => {
    const choices = clipboardCandidates(value)
    return '| ' + [name, ...choices.map(choice => metrics(choice.text)), shortestFormats(choices).join(' + ')].join(' | ') + ' |'
  })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log([...measureExamples(), '', ...measureClipboard()].join('\n'))
}
