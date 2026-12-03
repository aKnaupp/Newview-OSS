import assert from 'node:assert/strict'
import test from 'node:test'
import { scanGuideSecrets, redactContext } from './support/secrets.mjs'

// Construct these synthetic patterns at runtime so no repository credential or
// service lookup is needed and no token literal is committed in this fixture.
const token = 'gh' + 'p_' + 'Z'.repeat(36)
const entropyValue = '0123456789abcdef'.repeat(4)
const file = 'example.newview.yaml'
const detect = source => scanGuideSecrets(source, { file })

test('raw inline, full-line and trailing comments yield only safe source locations', () => {
  const source = ['# ' + token, 'purpose: Explain the change # ' + token, 'blob: ' + entropyValue + ' # ' + token].join('\r\n')
  const findings = detect(source)
  assert.deepEqual(findings.map(({ line, column, rule }) => [line, column, rule]),
    [[1, 3, 'provider-token'], [2, 31, 'provider-token'], [3, 74, 'provider-token']])
  for (const diagnostic of findings) {
    assert.deepEqual(Object.keys(diagnostic).sort(), ['code', 'column', 'file', 'line', 'rule'])
    assert.equal(diagnostic.file, file)
    assert.equal(diagnostic.code, 'secret.detected')
  }
  assert.ok(!JSON.stringify(findings).includes(token))
})

test('decoded YAML scalars are scanned even when the raw token is not contiguous', () => {
  const source = 'purpose: "gh\\x70_' + 'Z'.repeat(36) + '"\n'
  assert.deepEqual(detect(source), [{ code: 'secret.detected', file, line: 1, column: 10, rule: 'provider-token' }])
  const escapedKey = '"CLIENT_\\x53ECRET": "' + entropyValue + '"'
  assert.equal(detect(escapedKey)[0].rule, 'named-entropy')
})

test('Git IDs, fragment digests, names and environment lookups are safe to explain', () => {
  const source = [
    'comparison:', '  base: "' + entropyValue + '"', 'refs:', '  limit:', '    after:',
    '      blob: "' + entropyValue.slice(0, 40) + '"', '      anchor:',
    '        digest: "sha256:' + entropyValue + '"',
    'purpose: Read CLIENT_SECRET from the environment.', 'settings: {apiKey: "${SERVICE_KEY}"}'
  ].join('\n')
  assert.deepEqual(detect(source), [])
  for (const key of ['CLIENT_SECRET', 'dbPassword', 'service-api-key']) {
    const result = detect('extensions:\n  org.example:\n    ' + key + ': "' + entropyValue + '"\n')
    assert.equal(result.length, 1)
    assert.equal(result[0].line, 3)
    assert.equal(result[0].rule, 'named-entropy')
    assert.deepEqual(detect('purpose: Configure the environment variable ' + key), [])
  }
})

test('provider patterns and entropy boundaries have reproducible positive and negative cases', () => {
  for (const prefix of ['gho_', 'ghu_', 'ghs_', 'ghr_', 'github_pat_', 'glpat-']) {
    assert.deepEqual(detect('purpose: ' + prefix + 'Z'.repeat(20)).map(hit => hit.rule), ['provider-token'])
    assert.deepEqual(detect('purpose: ' + prefix + 'Z'.repeat(19)), [])
  }
  assert.equal(detect('purpose: "Use API_KEY=' + 'abcdefghijklmnop'.repeat(2) + '"')[0].rule, 'named-entropy')
  assert.deepEqual(detect('purpose: "Use API_KEY=' + 'AAAAAAAA'.repeat(4) + '"'), [])
  assert.deepEqual(detect('purpose: "Set API_KEY from the developer environment"'), [])
  assert.deepEqual(detect('purpose: "Obtain a variable from https://code.invalid/team/repo"'), [])
})

test('literals in prose and nested code are redacted before either clipboard encoding', () => {
  const header = '-----BEGIN ' + 'PRIVATE KEY-----'
  const footer = '-----END ' + 'PRIVATE KEY-----'
  const payload = {
    blocks: [{ before: { text: 'original ' + token }, after: { text: [header, 'synthetic line', footer, 'export ready'].join('\n') } }],
    explanation: 'Bearer ' + 'Y'.repeat(22), settings: { apiToken: entropyValue },
    remote: 'https://demo:example@code.invalid/repo', file: 'src/index.ts',
    trees: [entropyValue], unrelated: [72, true, null]
  }
  assert.deepEqual(redactContext(payload), {
    blocks: [{ before: { text: 'original [REDACTED]' }, after: { text: '[REDACTED]\nexport ready' } }],
    explanation: 'Bearer [REDACTED]', settings: { apiToken: '[REDACTED]' },
    remote: 'https://[REDACTED]@code.invalid/repo', file: 'src/index.ts',
    trees: [entropyValue], unrelated: [72, true, null]
  })
  assert.ok(payload.blocks[0].before.text.includes(token))
  assert.deepEqual(detect('purpose: |\n  ' + header + '\n  sample\n  ' + footer).map(finding => finding.rule), ['private-key'])
})

test('redacts overlapping matches, multiple matches, keys and incomplete private key blocks', () => {
  const repeated = { [token]: 'Bearer ' + token + ' and again ' + token }
  assert.deepEqual(redactContext(repeated), { '[REDACTED]': 'Bearer [REDACTED] and again [REDACTED]' })
  assert.throws(() => redactContext({ ...repeated, '[REDACTED]': 'existing' }), /collide/)
  assert.equal(redactContext('-----BEGIN ' + 'OPENSSH PRIVATE KEY-----\npartial material'), '[REDACTED]')
})
