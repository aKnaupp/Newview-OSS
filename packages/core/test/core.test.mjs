import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildProviderReviewUrl,
  buildStepContextPayload,
  computeAnchor,
  computeReachableSteps,
  computeStepFingerprint,
  deriveWebUrlFromRemote,
  digestLines,
  encodeContextCandidates,
  getBoundedCacheEntry,
  gitBlobOid,
  loadV1,
  matchGlob,
  materializeLock,
  MAX_V1_DOCUMENT_BYTES,
  normalizeGitRemote,
  parseV1,
  parseYamlDocument,
  patchYamlDocument,
  redactContext,
  redactText,
  resolveEffectivePolicy,
  resolveProviderReviewUrl,
  scanGuideSecrets,
  SECRET_SCAN_VERSION,
  setBoundedCacheEntry,
  splitGitTextLines,
  VALIDATOR_VERSION,
  validateDocumentDiagnostics,
  verifyLockConsistency,
} from '../dist/index.js';

const BASE_SOURCE = [
  'function build(amount) {\n',
  '  const allowed = amount > 0;\n',
  '  return format(amount);\n',
  '}\n',
];
const AFTER_SOURCE = [
  'function build(amount) {\n',
  '  const allowed = amount >= 0;\n',
  '  return formatV2(amount);\n',
  '}\n',
];

test('JCS line digests and step fingerprints match spec/v1/FRAGMENTS.md worked vectors', () => {
  assert.equal(
    digestLines(['a\n']),
    'sha256:0a1febe4039fc67365662958fdde9980d3cc75f9cec625f3e2b9371cb6809c90',
  );
  assert.equal(
    digestLines([BASE_SOURCE[1]]),
    'sha256:cefb56d194a5cded99e5c7b2a1d66cf6c1dfd4bef80e0a59d4aeb10c3075bef2',
  );
  assert.equal(
    digestLines([AFTER_SOURCE[1]]),
    'sha256:c3bf1e80ced4c1d3e587c0e1470f10f142b6453687d1a2d53e54c513494c3e19',
  );

  const baseBlob = gitBlobOid(Buffer.from(BASE_SOURCE.join(''), 'utf8'));
  const afterBlob = gitBlobOid(Buffer.from(AFTER_SOURCE.join(''), 'utf8'));
  assert.equal(baseBlob, 'b52195e380195d02a6f54d420918ce2dd8bd53a2');
  assert.equal(afterBlob, '2c2fae018a178221c573f5a6b64089a5db9f3fed');

  const guide = {
    schemaVersion: 1,
    repo: 'api',
    id: 'accept-zero',
    changeId: 'accept-zero',
    title: 'Allow zero',
    purpose: 'Accept zero.',
    comparison: { base: '1'.repeat(40) },
    entry: 'validate',
    refs: {
      validation: {
        path: 'src/build.ts',
        symbol: { kind: 'function', name: 'build' },
        before: { blob: baseBlob, lines: [2, 2] },
        after: { blob: afterBlob, lines: [2, 2], anchor: computeAnchor(AFTER_SOURCE, 2, 2) },
      },
    },
    steps: [{ id: 'validate', title: 'Allow zero', refs: ['validation'] }],
  };

  const resolved = new Map([
    [
      'validation',
      {
        before: { digest: digestLines([BASE_SOURCE[1]]), occurrence: 1 },
        after: { digest: digestLines([AFTER_SOURCE[1]]), occurrence: 1 },
      },
    ],
  ]);

  const fp1 = computeStepFingerprint(guide, guide.steps[0], resolved);
  assert.equal(fp1, 'sha256:0944f8f0034d6bd936a0fc12877a05224413ea0fb298cf45da31de94100ac958');

  const contentGuide = {
    ...guide,
    steps: [{ id: 'validate', title: 'Allow zero', content: [{ ref: 'validation' }] }],
  };
  assert.equal(computeStepFingerprint(contentGuide, contentGuide.steps[0], resolved), fp1);

  const extendedGuide = {
    ...guide,
    steps: [
      {
        id: 'validate',
        title: 'Allow zero',
        content: [{ ref: 'validation' }, { text: 'Handle zero explicitly.' }],
      },
    ],
  };
  assert.equal(
    computeStepFingerprint(extendedGuide, extendedGuide.steps[0], resolved),
    'sha256:6ca9e52180e39576619852388f276eecd22a48cc0d29601a59291963a95eea51',
  );
});

test('splitGitTextLines preserves terminators and final unterminated line without inventing blank line', () => {
  assert.deepEqual(splitGitTextLines(''), []);
  assert.deepEqual(splitGitTextLines('a\nb\n'), ['a\n', 'b\n']);
  assert.deepEqual(splitGitTextLines('a\r\nb'), ['a\r\n', 'b']);
});

test('validateDocumentDiagnostics reports exact line numbers for YAML profile and schema failures', () => {
  const dupKey = 'schemaVersion: 1\nid: demo\nid: dup\n';
  const r1 = validateDocumentDiagnostics('guide', dupKey, '.newview/reviews/demo.newview.yaml');
  assert.equal(r1.document, undefined);
  assert.equal(r1.diagnostics[0].line, 3);

  const future = 'schemaVersion: 2\nfoo: bar\n';
  const r2 = validateDocumentDiagnostics('guide', future, '.newview/reviews/future.newview.yaml');
  assert.equal(r2.diagnostics[0].code, 'edition.unsupported');

  const badField = [
    'schemaVersion: 1',
    'id: demo',
    'changeId: demo',
    'repo: app',
    'title: Demo',
    'purpose: Purpose.',
    `comparison: {base: "${'a'.repeat(40)}"}`,
    'steps: []',
    'unexpectedField: true',
  ].join('\n');
  const r3 = validateDocumentDiagnostics('guide', badField, '.newview/reviews/demo.newview.yaml');
  assert.equal(r3.document, undefined);
  assert.equal(r3.diagnostics[0].line, 9);
});

test('policy materialization, lock consistency, and non-overridable guard', () => {
  const config = loadV1('config', [
    'schemaVersion: 1',
    'project:',
    '  id: acme',
    '  repositories:',
    '    api: {}',
    'repository:',
    '  alias: api',
  ].join('\n'));
  const mat = materializeLock(config);
  assert.equal(mat.lock.schemaVersion, 1);
  assert.match(mat.blob, /^[0-9a-f]{40}$/);
  assert.deepEqual(verifyLockConsistency(config, mat.lock), []);

  const lockedTeam = {
    schemaVersion: 1,
    id: 'strict',
    version: '1',
    coverage: { severity: { local: 'error', ci: 'error' }, allowRepositoryOverride: false },
  };
  const overrideCfg = {
    ...config,
    repository: {
      ...config.repository,
      overrides: { 'coverage.pending': { ci: 'warning' } },
    },
  };
  assert.throws(() => resolveEffectivePolicy(overrideCfg, lockedTeam), /override/i);
});

test('secret detection and context redaction with YAML/TOON encoding', () => {
  const token = 'ghp_' + 'A'.repeat(36);
  const findings = scanGuideSecrets(`# comment ${token}\nschemaVersion: 1\n`, {
    file: 'g.newview.yaml',
    kind: 'guide',
  });
  assert.equal(findings.length, 1);
  assert.equal(findings[0].line, 1);

  const guide = {
    schemaVersion: 1,
    repo: 'api',
    id: 'ctx',
    changeId: 'ctx',
    title: 'Context check',
    purpose: 'Verify redaction.',
    comparison: { base: '1'.repeat(40) },
    entry: 's1',
    refs: {
      r1: {
        path: 'src/auth.ts',
        symbol: { kind: 'function', name: 'auth' },
        before: null,
        after: { blob: '2'.repeat(40), lines: [1, 1] },
      },
    },
    steps: [{ id: 's1', title: 'Auth', body: 'Adds header.', refs: ['r1'] }],
  };

  const payload = buildStepContextPayload(guide, guide.steps[0], () => ({
    repo: 'api',
    ref: 'r1',
    role: 'change',
    path: 'src/auth.ts',
    symbol: { kind: 'function', name: 'auth' },
    before: null,
    after: { path: 'src/auth.ts', lines: [1, 1], code: `const key = "${token}";\n` },
  }));
  const encoded = encodeContextCandidates(payload);
  assert.equal(encoded.tokenizer, 'o200k_base');
  assert.ok(encoded.counts.yaml > 0 && encoded.counts.toon > 0);
  assert.ok(!encoded.yaml.includes(token));
  assert.ok(!encoded.toon.includes(token));
  assert.match(encoded.toon, /^Format: TOON/);
});

test('patchYamlDocument preserves comments while mutating targeted keys', () => {
  const src = '# top comment\nschemaVersion: 1\ntitle: Old\n';
  const out = patchYamlDocument(src, doc => {
    doc.set('title', 'New');
  });
  assert.match(out, /# top comment/);
  assert.match(out, /title: New/);
});

test('policy overrides map, additive repository.rules, allowRepositoryExclusions, and lock tamper replay', () => {
  const baseCfg = loadV1('config', [
    'schemaVersion: 1',
    'project:',
    '  id: acme',
    '  repositories:',
    '    api: {}',
    '  templates:',
    '    std:',
    '      remote: https://github.com/acme/std.git',
    `      revision: "${'1'.repeat(40)}"`,
    '      path: team.yaml',
    '  settings:',
    '    overrides:',
    '      req-tests: { local: warning, ci: off }',
    'repository:',
    '  alias: api',
    '  defaultTemplate: std',
    '  rules:',
    '    - id: repo-only',
    '      severity: { local: warning, ci: error }',
    '      require: { section: security }',
  ].join('\n'));
  const team = {
    schemaVersion: 1,
    id: 'team',
    version: '1',
    rules: [
      {
        id: 'req-tests',
        severity: { local: 'warning', ci: 'error' },
        allowRepositoryOverride: true,
        require: { evidenceKind: 'test' },
      },
    ],
  };

  const resolved = resolveEffectivePolicy(baseCfg, team);
  assert.equal(resolved.effective.rules.find(r => r.id === 'req-tests').severity.ci, 'off');
  assert.ok(resolved.effective.rules.some(r => r.id === 'repo-only'));

  const mat = materializeLock(baseCfg, {
    teamTemplate: team,
    source: { remote: 'https://github.com/acme/std.git', revision: '1'.repeat(40), path: 'team.yaml' },
  });
  assert.deepEqual(verifyLockConsistency(baseCfg, mat.lock), []);

  // Tamper with lock coverage/exclusions/rules and verify replay catches it
  const tampered = structuredClone(mat.lock);
  tampered.effective.rules = [];
  const diffs = verifyLockConsistency(baseCfg, tampered);
  assert.ok(diffs.length > 0);

  // Team forbidding repository exclusions blocks repo exclusions
  const strictTeam = { ...team, allowRepositoryExclusions: false };
  const cfgWithExcl = {
    ...baseCfg,
    repository: {
      ...baseCfg.repository,
      exclusions: [{ id: 'gen', kind: 'regenerated', paths: ['dist/**'] }],
    },
  };
  assert.throws(() => resolveEffectivePolicy(cfgWithExcl, strictTeam), /exclusion/i);
});

test('v1 glob treats braces and brackets literally, remote normalization preserves ports/case, reachability tracks flow+step', () => {
  assert.equal(matchGlob('src/[id]/page.ts', ['src/[id]/*.ts']), true);
  assert.equal(matchGlob('src/i/page.ts', ['src/[id]/*.ts']), false);
  assert.equal(matchGlob('src/{a,b}.ts', ['src/{a,b}.ts']), true);
  assert.equal(matchGlob('src/a.ts', ['src/{a,b}.ts']), false);
  assert.equal(matchGlob('a/b/c.ts', ['a/**/*.ts']), true);
  assert.equal(matchGlob('a/c.ts', ['a/**/*.ts']), true);

  assert.equal(normalizeGitRemote('https://Git.Example.com:8443/Org/Repo.git'), 'git.example.com:8443/Org/Repo');
  assert.equal(normalizeGitRemote('https://Git.Example.com:443/Org/Repo.git'), 'git.example.com/Org/Repo');
  assert.notEqual(
    normalizeGitRemote('https://github.com/Org/Repo.git'),
    normalizeGitRemote('https://github.com/Org/repo.git'),
  );

  // Multi-flow shared start step: both second and third must be reachable!
  const multiFlowGuide = {
    schemaVersion: 1,
    id: 'multi',
    changeId: 'multi',
    repo: 'api',
    title: 'Multi flow',
    purpose: 'Shared entry step across independent flows.',
    comparison: { base: '1'.repeat(40) },
    entry: { repo: 'api', guide: 'multi', flow: 'f1' },
    flows: [
      { id: 'f1', title: 'Flow 1', steps: ['s1', 's2'] },
      { id: 'f2', title: 'Flow 2', steps: ['s1', 's3'] },
    ],
    steps: [
      { id: 's1', title: 'Shared' },
      { id: 's2', title: 'Path A' },
      { id: 's3', title: 'Path B' },
    ],
  };
  const { reachable } = computeReachableSteps(multiFlowGuide);
  assert.deepEqual([...reachable].sort(), ['s1', 's2', 's3']);
});

test('step fingerprint reflects applicable classifications and context scopes decisions/signals & preserves trailing whitespace', () => {
  const baseBlob = gitBlobOid(Buffer.from('a\n', 'utf8'));
  const afterBlob = gitBlobOid(Buffer.from('b\n', 'utf8'));
  const guide = {
    schemaVersion: 1,
    repo: 'api',
    id: 'fp-cls',
    changeId: 'fp-cls',
    title: 'FP classifications',
    purpose: 'Check classification sensitivity.',
    comparison: { base: '1'.repeat(40) },
    entry: 's1',
    refs: {
      prod: { path: 'src/a.ts', symbol: null, before: { blob: baseBlob, lines: [1, 1] }, after: { blob: afterBlob, lines: [1, 1] } },
      fx: { path: 'test/fx.ts', symbol: null, before: null, after: { blob: afterBlob, lines: [1, 1] } },
      other: { path: 'src/other.ts', symbol: null, before: null, after: { blob: afterBlob, lines: [1, 1] } },
    },
    evidence: [{ id: 't1', kind: 'test', label: 'Unit', ref: 'fx' }],
    decisions: [
      { id: 'd1', title: 'Step decision', choice: 'A', rationale: 'R', steps: ['s1'] },
      { id: 'd2', title: 'Other step decision', choice: 'B', rationale: 'R', steps: ['s2'] },
    ],
    signals: [
      { id: 'sig1', rule: 'auth-touch', ref: 'prod', status: 'reviewed', note: 'Checked' },
      { id: 'sig2', rule: 'other-touch', ref: 'other', status: 'reviewed', note: 'Other' },
    ],
    steps: [
      { id: 's1', title: 'S1', refs: [{ repo: 'api', guide: 'fp-cls', ref: 'prod' }], evidence: ['t1'] },
      { id: 's2', title: 'S2', refs: ['other'] },
    ],
  };
  const resolved = new Map([
    ['prod', { before: { digest: digestLines(['a\n']), occurrence: 1 }, after: { digest: digestLines(['b\n']), occurrence: 1 } }],
    ['fx', { after: { digest: digestLines(['b\n']), occurrence: 1 } }],
  ]);

  const fpWithout = computeStepFingerprint(guide, guide.steps[0], resolved);
  const guideWithMark = { ...guide, classifications: [{ kind: 'test-setup', ref: 'fx', side: 'after', test: 't1' }] };
  const fpWith = computeStepFingerprint(guideWithMark, guideWithMark.steps[0], resolved);
  assert.notEqual(fpWithout, fpWith);

  const payload = buildStepContextPayload(guide, guide.steps[0], () => ({
    repo: 'api',
    ref: 'prod',
    role: 'change',
    path: 'src/a.ts',
    symbol: null,
    before: null,
    after: { path: 'src/a.ts', lines: [1, 1], code: 'const trailing = 1;   \n\n' },
  }));
  assert.deepEqual(payload.decisions.map(d => d.id), ['d1']);
  assert.deepEqual(payload.signals.map(s => s.id), ['sig1']);
  const enc = encodeContextCandidates(payload);
  assert.ok(enc.yaml.includes('const trailing = 1;   '));

  // Duplicate key diagnostic must not leak sensitive key name
  const secretKey = 'ghp_' + 'Z'.repeat(36);
  const diagRes = validateDocumentDiagnostics('guide', `schemaVersion: 1\n${secretKey}: 1\n${secretKey}: 2\n`, 'g.newview.yaml');
  assert.ok(diagRes.diagnostics.length > 0);
  assert.ok(!diagRes.diagnostics.some(d => d.message.includes(secretKey)));
});

test('Round 2 core regressions: omitted team override permission, #06 exclusion collisions, #08 lock provenance/compact template, #26 globs, #11 external-first flow, R1-01..03', () => {
  const baseCfg = loadV1('config', [
    'schemaVersion: 1',
    'project:',
    '  id: acme',
    '  repositories:',
    '    api: {}',
    'repository:',
    '  alias: api',
  ].join('\n'));

  // 1. Omitted allowRepositoryOverride on explicit team coverage defaults to false
  const explicitCoverageNoFlag = {
    schemaVersion: 1,
    id: 'strict-cov',
    version: '1',
    coverage: { severity: { local: 'error', ci: 'error' } },
  };
  const turnOffCovCfg = {
    ...baseCfg,
    repository: { ...baseCfg.repository, overrides: { 'coverage.pending': { ci: 'off' } } },
  };
  assert.throws(() => resolveEffectivePolicy(turnOffCovCfg, explicitCoverageNoFlag), /override/i);

  // 2. #06 Duplicate exclusion ID across team & repository layers rejected
  const teamWithExcl = {
    schemaVersion: 1,
    id: 'team-ex',
    version: '1',
    exclusions: [{ id: 'snap', kind: 'test-generated', paths: ['snaps/**'], reason: 'Team snaps' }],
  };
  const dupExclCfg = {
    ...baseCfg,
    repository: {
      ...baseCfg.repository,
      exclusions: [{ id: 'snap', kind: 'test-generated', paths: ['local-snaps/**'], reason: 'Repo snaps' }],
    },
  };
  assert.throws(() => resolveEffectivePolicy(dupExclCfg, teamWithExcl), /Duplicate exclusion rule ID/i);

  // 3. #08 Compact lock without teamTemplate passes when effective == source, and rejects catalog/origins tampering
  const sourceTpl = {
    schemaVersion: 1,
    id: 'api-tpl',
    version: '1.0.0',
    coverage: { severity: { local: 'warning', ci: 'error' }, allowRepositoryOverride: true },
    signals: { perm: { paths: ['src/perm/**'] } },
  };
  const tplSource = { remote: 'https://example.org/std.git', revision: '2'.repeat(40), path: 'tpl.yaml' };
  const cfgWithSig = {
    ...baseCfg,
    project: { ...baseCfg.project, templates: { api: tplSource } },
    repository: { ...baseCfg.repository, defaultTemplate: 'api', signals: { perm: { paths: ['src/auth/**'] } } },
  };
  const compactMat = materializeLock(cfgWithSig, { teamTemplate: sourceTpl, source: tplSource });
  assert.equal(compactMat.lock.teamTemplate, undefined);
  assert.deepEqual(verifyLockConsistency(cfgWithSig, compactMat.lock, { sourceTemplate: sourceTpl }), []);

  const tamperedRepos = structuredClone(compactMat.lock);
  tamperedRepos.project.repositories.rogue = {};
  assert.ok(verifyLockConsistency(cfgWithSig, tamperedRepos, { sourceTemplate: sourceTpl }).some(e => /repositories/i.test(e)));

  const tamperedOrigins = structuredClone(compactMat.lock);
  tamperedOrigins.origins['/effective'] = 'repository';
  assert.ok(verifyLockConsistency(cfgWithSig, tamperedOrigins, { sourceTemplate: sourceTpl }).some(e => /origins/i.test(e)));

  // 4. #26 Repeated ** and single astral code point ?
  assert.equal(matchGlob('item.ts', ['**/**/item.ts']), true);
  assert.equal(matchGlob('a/item.ts', ['**/**/item.ts']), true);
  assert.equal(matchGlob('a/b/item.ts', ['**/**/item.ts']), true);
  assert.equal(matchGlob('src/😀.ts', ['src/?.ts']), true);
  assert.equal(matchGlob('src/ab.ts', ['src/?.ts']), false);

  // 5. #11 External first step preserves reachability of following local step
  const extFirstGuide = loadV1('guide', [
    'schemaVersion: 1',
    'id: ext-first',
    'changeId: ext-first',
    'repo: api',
    'title: External entry',
    'purpose: Starts in web then continues in api.',
    `comparison: { base: "${'1'.repeat(40)}" }`,
    'entry: { repo: web, guide: ui, step: submit }',
    'flows:',
    '  - id: main',
    '    title: Main',
    '    steps:',
    '      - { repo: web, guide: ui, step: submit }',
    '      - process',
    'steps:',
    '  - id: process',
    '    title: Process request',
    '    body: Handles submitted request.',
  ].join('\n'));
  const reach = computeReachableSteps(extFirstGuide);
  assert.deepEqual([...reach.reachable], ['process']);
  assert.deepEqual(reach.unreachable, []);

  // 6. R1-02 Foreign coordination cannot declare participants; R1-03 alias ref classification conflict
  const badCoord = [
    'schemaVersion: 1',
    'id: part',
    'changeId: chg',
    'repo: web',
    'title: Part',
    'purpose: Foreign origin with participants.',
    `comparison: { base: "${'1'.repeat(40)}" }`,
    'coordination:',
    '  origin: { repo: api, guide: origin }',
    '  participants: [{ repo: web, guide: part }]',
    'steps: []',
  ].join('\n');
  assert.throws(() => loadV1('guide', badCoord), /origin/i);

  const blob = gitBlobOid(Buffer.from('a\nb\n', 'utf8'));
  const aliasConflict = [
    'schemaVersion: 1',
    'id: alias-cls',
    'changeId: alias-cls',
    'repo: api',
    'title: Alias conflict',
    'purpose: Two refs classify overlapping lines differently.',
    `comparison: { base: "${'1'.repeat(40)}" }`,
    'entry: s1',
    'refs:',
    `  r1: { path: src/a.ts, symbol: null, before: null, after: { blob: "${blob}", lines: [1, 2] } }`,
    `  r2: { path: src/a.ts, symbol: null, before: null, after: { blob: "${blob}", lines: [2, 2] } }`,
    'classifications:',
    '  - { kind: test, ref: r1, side: after }',
    '  - { kind: comment, ref: r2, side: after }',
    'steps: [{ id: s1, title: S1, refs: [r1, r2] }]',
  ].join('\n');
  assert.throws(() => loadV1('guide', aliasConflict), /conflicting classifications/i);
});

test('Wave 2 core hardening: provider URL helpers, expanded token/URI secret rules, __proto__ safety, parseYamlDocument guards, cause chaining, and bounded LRU cache', () => {
  // 1. Provider review URL helpers unified in @newview/core
  assert.equal(buildProviderReviewUrl('github', 'https://github.com/org/repo/', 42), 'https://github.com/org/repo/pull/42');
  assert.equal(buildProviderReviewUrl('gitlab', 'https://gitlab.com/org/sub/repo', 9), 'https://gitlab.com/org/sub/repo/-/merge_requests/9');
  assert.equal(buildProviderReviewUrl('azure-devops', 'https://dev.azure.com/org/proj/_git/repo', 5), 'https://dev.azure.com/org/proj/_git/repo/pullrequest/5');
  assert.deepEqual(deriveWebUrlFromRemote('git@github.com:acme/api.git'), {
    provider: 'github',
    webUrl: 'https://github.com/acme/api',
  });
  assert.deepEqual(deriveWebUrlFromRemote('https://gitlab.example.com/group/sub/svc.git'), {
    provider: 'gitlab',
    webUrl: 'https://gitlab.example.com/group/sub/svc',
  });
  assert.equal(
    resolveProviderReviewUrl({ reviewNumber: 17, identity: { remote: 'git@github.com:acme/api.git' } }),
    'https://github.com/acme/api/pull/17',
  );
  assert.equal(
    resolveProviderReviewUrl({ reviewNumber: 17, identity: { provider: 'generic', remote: 'git@github.com:acme/api.git' } }),
    undefined,
  );

  // 2. Expanded provider token prefixes + non-HTTP URI credential matching (preserving passwordless ssh://git@...)
  assert.match(SECRET_SCAN_VERSION, /^v1-2026-12-/);
  assert.match(VALIDATOR_VERSION, /^v1-2026-12-/);
  const providerSamples = [
    'AKIAIOSFODNN7EXAMPLE',
    'ASIAIOSFODNN7EXAMPLE',
    'xoxb-123456789012-987654321098-AbCdEf123456',
    'sk-proj-' + 'A1b2C3d4_'.repeat(3),
    'sk-ant-' + 'Z9y8X7w6-'.repeat(3),
    'AIza' + 'B2c3D4e5F6g7_'.repeat(3),
    'sk_live_' + '9a8b7c6d5e'.repeat(3),
    'rk_live_' + '1a2b3c4d5e'.repeat(3),
    'npm_' + 'A1b2C3d4E5f6'.repeat(3),
    'pypi-AgEIcHlwaS5vcmc' + 'X1y2Z3w4_'.repeat(3),
  ];
  for (const tok of providerSamples) {
    assert.equal(redactText(`token=${tok}`), 'token=[REDACTED]', `Expected ${tok.slice(0, 8)}... to redact`);
    const findings = scanGuideSecrets(`schemaVersion: 1\n# ${tok}\n`);
    assert.equal(findings.length, 1, `Expected finding for ${tok.slice(0, 8)}...`);
    assert.equal(findings[0].rule, 'provider-token');
  }

  // HTTP userinfo (with or without colon) + non-HTTP URI credentials requiring `:password@`
  assert.equal(redactText('https://oauth2token@github.com/org/repo.git'), 'https://[REDACTED]@github.com/org/repo.git');
  assert.equal(redactText('postgres://dbuser:s3cr3tPass@db.internal:5432/app'), 'postgres://[REDACTED]@db.internal:5432/app');
  assert.equal(redactText('redis://:myRedisSecret@cache.internal:6379/0'), 'redis://[REDACTED]@cache.internal:6379/0');
  assert.equal(redactText('ssh://git:deploySecret@github.com/org/repo.git'), 'ssh://[REDACTED]@github.com/org/repo.git');
  // Passwordless SSH MUST NEVER false-positive!
  assert.equal(redactText('ssh://git@github.com/org/repo.git'), 'ssh://git@github.com/org/repo.git');
  assert.equal(scanGuideSecrets('schemaVersion: 1\nremote: ssh://git@github.com/org/repo.git\n').length, 0);

  // 3. __proto__ safety via Object.defineProperty across parseV1, parseYamlDocument, and redactContext
  const protoYaml = 'schemaVersion: 1\nextensions:\n  com.example.proto:\n    "__proto__":\n      polluted: true\n';
  const parsedV1 = parseV1(protoYaml, 'clones');
  const extObj = parsedV1.extensions['com.example.proto'];
  assert.equal(Object.getPrototypeOf(extObj), Object.prototype);
  assert.equal(Object.hasOwn(extObj, '__proto__'), true);
  assert.equal(({}).polluted, undefined);

  const parsedDoc = parseYamlDocument('nested:\n  "__proto__":\n    polluted: "yes"\n');
  assert.equal(parsedDoc.ok, true);
  assert.equal(Object.getPrototypeOf(parsedDoc.value.nested), Object.prototype);
  assert.equal(Object.hasOwn(parsedDoc.value.nested, '__proto__'), true);
  assert.equal(({}).polluted, undefined);

  const rawCtx = {};
  Object.defineProperty(rawCtx, '__proto__', {
    value: { api_key: 'sk-proj-' + 'A1b2C3d4_'.repeat(3), polluted: true },
    enumerable: true,
    configurable: true,
    writable: true,
  });
  const redactedCtx = redactContext(rawCtx);
  assert.equal(Object.getPrototypeOf(redactedCtx), Object.prototype);
  assert.equal(Object.hasOwn(redactedCtx, '__proto__'), true);
  assert.equal(redactedCtx['__proto__'].api_key, '[REDACTED]');
  assert.equal(({}).polluted, undefined);

  // 4. parseYamlDocument byte limit, explicit tag rejection, and multi-document guard
  assert.equal(parseYamlDocument('a: !!str hello\n').ok, false);
  assert.equal(parseYamlDocument('a: !custom foo\n').ok, false);
  assert.equal(parseYamlDocument('a: 1\n---\nb: 2\n').ok, false);
  const oversizedCheck = parseYamlDocument('x: ' + 'a'.repeat(MAX_V1_DOCUMENT_BYTES + 16));
  assert.equal(oversizedCheck.ok, false);
  assert.match(oversizedCheck.error ?? '', /exceeds/i);

  // 5. Error cause chaining on invalid UTF-8 and YAML syntax errors
  let utf8Err;
  try {
    parseV1(new Uint8Array([0xc3, 0x28]), 'clones');
  } catch (err) {
    utf8Err = err;
  }
  assert.ok(utf8Err && utf8Err.cause, 'Expected invalid UTF-8 NewviewError to preserve error.cause');

  let syntaxErr;
  try {
    parseV1('schemaVersion: 1\nbroken: [1, 2\n', 'clones');
  } catch (err) {
    syntaxErr = err;
  }
  assert.ok(syntaxErr && syntaxErr.cause, 'Expected YAML syntax NewviewError to preserve error.cause');

  // 6. Smooth LRU bounded cache helper evicts oldest entry without clearing warm entries
  const lru = new Map();
  setBoundedCacheEntry(lru, 'a', 1, 3);
  setBoundedCacheEntry(lru, 'b', 2, 3);
  setBoundedCacheEntry(lru, 'c', 3, 3);
  assert.equal(getBoundedCacheEntry(lru, 'a'), 1); // 'a' refreshed -> 'b' is now oldest
  setBoundedCacheEntry(lru, 'd', 4, 3);
  assert.equal(lru.size, 3);
  assert.equal(lru.has('b'), false);
  assert.equal(lru.get('a'), 1);
  assert.equal(lru.get('c'), 3);
  assert.equal(lru.get('d'), 4);

  // 7. patchYamlDocument handles plain JS objects/arrays injected via doc.addIn while preserving comments
  const patchedPlain = patchYamlDocument(
    '# header\nsteps:\n  - id: s1 # keep\nflows:\n  - id: main\n    steps: [s1]\n',
    doc => {
      doc.addIn(['steps'], { id: 's2', refs: ['r1'] });
      doc.addIn(['flows', 0, 'steps'], 's2');
    },
  );
  assert.match(patchedPlain, /^# header\n/);
  assert.match(patchedPlain, /# keep/);
  assert.match(patchedPlain, /id: s2/);
  assert.match(patchedPlain, /\[s1, s2\]/);
});
