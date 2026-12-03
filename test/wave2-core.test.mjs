import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildStepContextPayload,
  computeReachableSteps,
  computeStepFingerprint,
  defaultClonesPath,
  digestLines,
  encodeContextCandidates,
  gitBlobOid,
  loadV1,
  matchClausePath,
  matchGlob,
  materializeLock,
  patchYamlDocument,
  qualifiedBlockLookupKey,
  redactText,
  resolveClonePath,
  resolveEffectivePolicy,
  resolveEnvDir,
  scanGuideSecrets,
  stringifyCompactYaml,
  validateDocumentDiagnostics,
  validateGuideFilename,
  validateGuideNamingPattern,
  validateGuideSemantics,
  verifyLockConsistency,
  verifyLockConsistencyDetailed,
} from '../packages/core/dist/index.js';

const BASE_OID = '1'.repeat(40);
const BLOB_A = gitBlobOid(Buffer.from('const a = 1;\n', 'utf8'));
const BLOB_B = gitBlobOid(Buffer.from('const a = 2;\n', 'utf8'));

test('Wave 2 globs: backslash literal (R042), newlines under ** (R039), linear time with many ** (R040), clause excludePaths (R119)', () => {
  // R042: backslash is NOT normalized into a directory separator
  assert.equal(matchGlob('generated\\payload.js', ['generated/**']), false);
  assert.equal(matchGlob('generated/payload.js', ['generated/**']), true);

  // R039: ** crosses \n, \r, U+2028, U+2029 inside directory/file names
  assert.equal(matchGlob('src/a\nb/secret.ts', ['src/**/*.ts']), true);
  assert.equal(matchGlob('src/a\rb/secret.ts', ['src/**/*.ts']), true);
  assert.equal(matchGlob('src/a\u2028b/secret.ts', ['src/**/*.ts']), true);
  assert.equal(matchGlob('src/a\u2029b/secret.ts', ['src/**/*.ts']), true);

  // R040: adversarial multi-globstar non-matching path finishes in milliseconds
  const t0 = performance.now();
  const pat = Array.from({ length: 12 }, () => '**/a').join('/') + '/b';
  const input = Array.from({ length: 40 }, () => 'a').join('/') + '/c';
  assert.equal(matchGlob(input, [pat]), false);
  assert.ok(performance.now() - t0 < 200, 'glob evaluation must be linear, not exponential');

  // R119 helper: contains-only clause (omitted paths) still honors excludePaths
  assert.equal(matchClausePath('src/app.ts', { excludePaths: ['test/**'] }), true);
  assert.equal(matchClausePath('test/app.test.ts', { excludePaths: ['test/**'] }), false);
});

test('Wave 2 policy origins (R046), lock staleness (R047), and imported catalog source binding (R048)', () => {
  const team = {
    schemaVersion: 1,
    id: 'team-std',
    version: '1.0.0',
    coverage: { severity: { local: 'warning', ci: 'error' }, allowRepositoryOverride: true },
    signals: { perm: { paths: ['src/perm/**'] } },
    rules: [
      {
        id: 'req-tests',
        when: { signal: 'perm' },
        require: { evidenceKind: 'test' },
        severity: { local: 'warning', ci: 'error' },
        allowRepositoryOverride: true,
      },
    ],
  };

  // R046: fine-grained origins per overridden severity field + allowDismissal only from introducing layer
  const cfg = loadV1(
    'config',
    [
      'schemaVersion: 1',
      'project:',
      '  id: acme',
      '  repositories:',
      '    api: {}',
      '  templates:',
      '    std:',
      '      remote: https://example.org/std.git',
      `      revision: "${BASE_OID}"`,
      '      path: templates/api.yaml',
      '  settings:',
      '    overrides:',
      '      req-tests: { ci: warning }',
      'repository:',
      '  alias: api',
      '  defaultTemplate: std',
      '  guidesDir: .newview/reviews',
      '  signals:',
      '    perm: { paths: ["src/acl/**"], allowDismissal: true }',
    ].join('\n'),
  );
  const src = { remote: 'https://example.org/std.git', revision: BASE_OID, path: 'templates/api.yaml' };
  const mat = materializeLock(cfg, { teamTemplate: team, source: src });
  assert.equal(mat.lock.origins['/effective/rules/0/severity/ci'], 'project');
  assert.equal(mat.lock.origins['/effective/rules/0'], undefined);
  assert.equal(mat.lock.origins['/effective/rules/0/severity/local'], undefined);
  // Repository must not inject allowDismissal onto a team-introduced signal
  assert.equal(mat.lock.repository.signals?.perm?.allowDismissal, undefined);
  assert.deepEqual(verifyLockConsistency(cfg, mat.lock, { sourceTemplate: team }), []);

  // Legacy coarse /effective/rules/0 attribution matching appliedOverrides is accepted with a non-blocking warning (COMPATIBILITY.md:46, N017, N136)
  const coarseLock = structuredClone(mat.lock);
  delete coarseLock.origins['/effective/rules/0/severity/ci'];
  coarseLock.origins['/effective/rules/0'] = 'project';
  const coarseResult = verifyLockConsistencyDetailed(cfg, coarseLock, { sourceTemplate: team });
  assert.deepEqual(coarseResult.errors, []);
  assert.ok(coarseResult.warnings.some(w => w.code === 'policy.lock-legacy-origins'));

  // Forged coarse attribution claiming the wrong layer is STILL rejected as an error!
  const forgedCoarseLock = structuredClone(coarseLock);
  forgedCoarseLock.origins['/effective/rules/0'] = 'repository';
  assert.ok(verifyLockConsistency(cfg, forgedCoarseLock, { sourceTemplate: team }).some(e => /origins/i.test(e)));

  // R047: lock staleness on guidesDir / guideNaming / setups / commands / services / tests / fixtures
  const updatedCfg = structuredClone(cfg);
  updatedCfg.repository.guidesDir = '.newview/custom';
  assert.ok(verifyLockConsistency(updatedCfg, mat.lock, { sourceTemplate: team }).some(e => /lock-stale/i.test(e)));
  const updatedCmdCfg = structuredClone(cfg);
  updatedCmdCfg.repository.commands = { unit: { run: 'npm test' } };
  const cmdCheck = verifyLockConsistencyDetailed(updatedCmdCfg, mat.lock, { sourceTemplate: team });
  assert.ok(cmdCheck.errors.some(e => e.code === 'policy.lock-stale' && /commands/.test(e.message)));

  // R048: imported catalog (`project.from`) binds lock.source to catalog template, rejecting `{ builtin: 'v1' }` downgrade
  const importedCfg = loadV1(
    'config',
    [
      'schemaVersion: 1',
      'project:',
      '  from:',
      '    repo: catalog',
      `    revision: "${BASE_OID}"`,
      '    path: catalog.yaml',
      'repository:',
      '  alias: api',
      '  defaultTemplate: std',
      '  policyLock:',
      '    lock: .newview/locks/v1.yaml',
      `    blob: "${BASE_OID}"`,
    ].join('\n'),
  );
  const forgedBuiltin = materializeLock(importedCfg, {
    catalogId: 'acme',
    catalogRepositories: { api: {}, catalog: {} },
    source: { builtin: 'v1' },
  });
  const errorsWithCatalog = verifyLockConsistency(importedCfg, forgedBuiltin.lock, {
    catalog: {
      id: 'acme',
      repositories: { api: {}, catalog: {} },
      templates: { std: src },
    },
  });
  assert.ok(errorsWithCatalog.some(e => /defaultTemplate/i.test(e)));

  // Even without catalog loaded, an imported config declaring defaultTemplate cannot silently accept builtin
  const errorsOffline = verifyLockConsistency(importedCfg, forgedBuiltin.lock);
  assert.ok(errorsOffline.some(e => /builtin|defaultTemplate/i.test(e)));
});

test('Wave 2 guideNaming.pattern validation + linear Thompson NFA (R050), env dir fallback (R056), prototype-safe clones (R058)', () => {
  // R050: invalid syntax, lookaround, backreferences, named groups, Unicode properties rejected
  assert.equal(validateGuideNamingPattern('^PME-[0-9]+$').ok, true);
  assert.equal(validateGuideNamingPattern('^(feat|fix)-[a-z0-9-]+$').ok, true);
  assert.equal(validateGuideNamingPattern('[unclosed').ok, false);
  assert.equal(validateGuideNamingPattern('(?=foo)bar').ok, false);
  assert.equal(validateGuideNamingPattern('(foo)\\1').ok, false);
  assert.equal(validateGuideNamingPattern('(?<id>[a-z]+)').ok, false);
  assert.equal(validateGuideNamingPattern('\\p{L}+').ok, false);

  // Config validation rejects invalid pattern at authoring time
  const badCfg = [
    'schemaVersion: 1',
    'project:',
    '  id: acme',
    '  repositories: { api: {} }',
    'repository:',
    '  alias: api',
    '  guideNaming:',
    '    mode: enforce',
    '    pattern: "(?=lookahead)[a-z]+"',
  ].join('\n');
  assert.throws(() => loadV1('config', badCfg), /guideNaming\.pattern|lookaround/i);

  // Linear-time matching even on nested quantifiers (no catastrophic backtracking)
  const t0 = performance.now();
  assert.ok(validateGuideFilename('a'.repeat(120) + '!', { mode: 'enforce', pattern: '^(a+)+b$' }));
  assert.ok(performance.now() - t0 < 200);
  // Broken pattern passed directly to validateGuideFilename returns diagnostic instead of throwing
  assert.match(
    validateGuideFilename('abc.newview.yaml', { mode: 'enforce', pattern: '[unclosed' }) ?? '',
    /Invalid guideNaming\.pattern/i,
  );

  // R056: empty or relative XDG_CONFIG_HOME / APPDATA falls back to absolute default
  assert.equal(resolveEnvDir('', '/fallback'), '/fallback');
  assert.equal(resolveEnvDir('relative/dir', '/fallback'), '/fallback');
  assert.ok(!defaultClonesPath('linux', { XDG_CONFIG_HOME: 'relative/path' }).startsWith('relative'));
  assert.ok(!defaultClonesPath('win32', { APPDATA: '' }).startsWith('Newview'));

  // R058: prototype property aliases do not return Object.prototype functions
  const clones = { schemaVersion: 1, clones: { api: '/work/api' }, projects: { acme: { clones: { web: '/work/web' } } } };
  assert.equal(resolveClonePath(clones, 'constructor', 'toString'), undefined);
  assert.equal(resolveClonePath(clones, 'acme', 'hasOwnProperty'), undefined);
  assert.equal(resolveClonePath(clones, 'acme', 'web'), '/work/web');
});

test('Wave 2 schemas: nested lock integer (R061), propertyNames location & message (R063/R065), error cap (R064), << quoting (R067), patch preservation (R068)', () => {
  // R061: nested float schemaVersion in lock.effective rejected as non-integer
  const floatLock = [
    'schemaVersion: 1',
    'source: { builtin: v1 }',
    'project: { id: acme, repositories: { api: {} } }',
    'repository: { alias: api }',
    'effective: { schemaVersion: 1.0, id: builtin, version: "1" }',
    'origins: { "/project": project, "/repository": repository, "/effective": builtin }',
  ].join('\n');
  const rFloat = validateDocumentDiagnostics('lock', floatLock, '.newview/locks/a.yaml');
  assert.equal(rFloat.document, undefined);
  assert.ok(rFloat.diagnostics.some(d => d.code === 'yaml.expected-integer' && /integer/i.test(d.message)));
  assert.throws(() => loadV1('lock', floatLock), err => err.code === 'yaml.expected-integer');

  // R063 + R065: propertyNames error points to the offending key line and includes the field details
  const badPropKey = [
    'schemaVersion: 1',
    'id: demo',
    'changeId: demo',
    'repo: api',
    'title: Demo',
    'purpose: Purpose.',
    `comparison: { base: "${BASE_OID}" }`,
    'entry: s1',
    'refs:',
    `  valid_ref: { path: a.ts, symbol: null, before: null, after: { blob: "${BLOB_A}", lines: [1, 1] } }`,
    `  "INVALID KEY!": { path: a.ts, symbol: null, before: null, after: { blob: "${BLOB_A}", lines: [1, 1] } }`,
    'steps: [{ id: s1, title: S1, refs: [valid_ref] }]',
  ].join('\n');
  const rProp = validateDocumentDiagnostics('guide', badPropKey, 'g.newview.yaml');
  assert.equal(rProp.document, undefined);
  assert.ok(rProp.diagnostics.some(d => d.line === 11 && d.message.includes('INVALID KEY!')));

  // R067: stringifyCompactYaml quotes "<<" keys so the output round-trips through loadV1
  const outYaml = stringifyCompactYaml({ schemaVersion: 1, clones: { '<<': '/tmp/repo' } });
  assert.match(outYaml, /"<<"/);

  // R068: patchYamlDocument preserves CRLF line endings and untouched comments/indentation
  const crlfDoc = '# header\r\nschemaVersion: 1\r\n\r\ntitle: Original\r\n';
  const untouched = patchYamlDocument(crlfDoc, () => {});
  assert.equal(untouched, crlfDoc);
  const edited = patchYamlDocument(crlfDoc, doc => {
    doc.set('title', 'Updated');
  });
  assert.ok(edited.includes('\r\n'));
  assert.match(edited, /# header\r\n/);
  assert.match(edited, /title: Updated/);
});

test('Wave 2 secrets: underscore prefix (R071), linear ReDoS safety (R072/R185), CLI --flags & >128 chars (N032/D02), block scalar trimmed & arrays (R074)', () => {
  // R071: _api_key and __token assignments are detected & redacted
  const fakeSecret = 'X9kL2mP7qR4tV8wZ3bN6cF1hJ5dG0yS';
  const redacted = redactText(`self._api_key = "${fakeSecret}"\n__token = "${fakeSecret}"\n`);
  assert.ok(!redacted.includes(fakeSecret));

  // N032 / D02: CLI flags with leading dashes (`--password=`, `--api-key=`, `-token:`) and long names (>128 chars) are detected!
  const longName = `${'a'.repeat(140)}_api_key`;
  const flagRedacted = redactText(
    `curl --password=${fakeSecret} --api-key="${fakeSecret}" -token:${fakeSecret} ${longName}=${fakeSecret}\n`,
  );
  assert.ok(!flagRedacted.includes(fakeSecret), `Expected all CLI flags & >128-char key redacted, got: ${flagRedacted}`);

  // D02 = B: No dotted code-reference exemption (cannot spoof a secret using a dotted prefix)
  const spoofedSecret = `process.env.${fakeSecret}`;
  assert.ok(!redactText(`token=${spoofedSecret}`).includes(fakeSecret));

  // R072 + R185: pathological dash-separated line runs in linear time (<200ms)
  const evil = 'a-'.repeat(20_000) + 'end';
  const t0 = performance.now();
  assert.equal(redactText(evil), evil);
  assert.ok(performance.now() - t0 < 200);

  // R074: block scalar under sensitive key & string array under sensitive key are caught
  const blockYaml = `schemaVersion: 1\napi_token: |\n  ${fakeSecret}\nsecret_tokens:\n  - "${fakeSecret}"\n`;
  const findings = scanGuideSecrets(blockYaml, { file: 'g.newview.yaml', kind: 'guide' });
  assert.ok(findings.length >= 2, `expected >= 2 secret findings, got ${findings.length}`);
});

test('Wave 2 N135: glob matcher handles literal * inside filenames without disabling wildcard backtracking', () => {
  assert.equal(matchGlob('src/*secret.ts', ['src/*.ts']), true);
  assert.equal(matchGlob('src/*a*b.ts', ['src/*b.ts']), true);
  assert.equal(matchGlob('src/foo*bar.spec.ts', ['**/*.spec.ts']), true);
  assert.equal(matchGlob('src/*skip.ts', ['src/*.ts'], ['src/*skip.ts']), false);
});

test('Wave 2 context & fingerprints: special tokens (R037), whitespace-only YAML round-trip (R036), qualified ref fingerprint (R038)', () => {
  const guide = {
    schemaVersion: 1,
    repo: 'api',
    id: 'ctx',
    changeId: 'ctx',
    title: 'Context',
    purpose: 'Special token & whitespace round-trip.',
    comparison: { base: BASE_OID },
    entry: 's1',
    refs: {
      r1: { path: 'src/a.ts', symbol: null, before: null, after: { blob: BLOB_A, lines: [1, 1] } },
    },
    steps: [{ id: 's1', title: 'Step <|endoftext|>', body: 'Contains <|im_start|> marker.', refs: ['r1'] }],
  };
  const payload = buildStepContextPayload(guide, guide.steps[0], () => ({
    repo: 'api',
    ref: 'r1',
    role: 'change',
    path: 'src/a.ts',
    symbol: null,
    before: null,
    after: { path: 'src/a.ts', lines: [1, 3], code: '    \n\t\n   \n' },
  }));
  const enc = encodeContextCandidates(payload);
  assert.ok(enc.counts.yaml > 0);
  assert.ok(enc.counts.toon > 0);
  // R036: whitespace-only code block round-trips without corrupting YAML
  assert.ok(enc.yaml.includes('\\t'));

  // R038: qualified external ref changes step fingerprint when its resolved digest changes
  const crossGuide = {
    ...guide,
    steps: [{ id: 's1', title: 'Cross', refs: [{ repo: 'web', guide: 'ui', ref: 'btn' }] }],
  };
  const k = qualifiedBlockLookupKey('web', 'ui', 'btn');
  const fp1 = computeStepFingerprint(crossGuide, crossGuide.steps[0], new Map([[k, { after: { digest: digestLines(['v1\n']), occurrence: 1 } }]]));
  const fp2 = computeStepFingerprint(crossGuide, crossGuide.steps[0], new Map([[k, { after: { digest: digestLines(['v2\n']), occurrence: 1 } }]]));
  assert.notEqual(fp1, fp2);
});

test('Wave 2 semantics: unconditional diamond budget (R075), shared-join fallthrough (R077), iterative enqueueFlow (R078), foreign entry (R079), cross-flow jump reachability (R080)', () => {
  // R075: exponential diamond sequence WITHOUT any next/branch.to hits INCONCLUSIVE_NAVIGATION_BUDGET
  const diamondFlows = [
    { id: 'leafA', title: 'Leaf A', steps: ['s1'] },
    { id: 'leafB', title: 'Leaf B', steps: ['s1'] },
  ];
  for (let i = 1; i <= 20; i++) {
    const prevA = i === 1 ? 'leafA' : `l${i - 1}a`;
    const prevB = i === 1 ? 'leafB' : `l${i - 1}b`;
    diamondFlows.push({ id: `l${i}a`, title: `A${i}`, sequence: [prevA, prevB] });
    diamondFlows.push({ id: `l${i}b`, title: `B${i}`, sequence: [prevA, prevB] });
  }
  const diamondGuide = {
    schemaVersion: 1,
    id: 'diamond',
    changeId: 'diamond',
    repo: 'api',
    title: 'Diamond',
    purpose: 'Exponential flow sequence without jumps.',
    comparison: { base: BASE_OID },
    entry: 's1',
    flows: diamondFlows,
    steps: [{ id: 's1', title: 'S1' }],
  };
  assert.throws(() => validateGuideSemantics(diamondGuide), err => err.code === 'INCONCLUSIVE_NAVIGATION_BUDGET');

  // R077: shared join (armCount > 1) falling implicitly into a 3rd choice entry is rejected
  const sharedFallthroughGuide = {
    schemaVersion: 1,
    id: 'shared-ft',
    changeId: 'shared-ft',
    repo: 'api',
    title: 'Shared join fallthrough',
    purpose: 'Test R077.',
    comparison: { base: BASE_OID },
    entry: 'fork',
    refs: {
      r1: { path: 'a.ts', symbol: null, before: null, after: { blob: BLOB_A, lines: [1, 1] } },
    },
    flows: [{ id: 'main', title: 'Main', steps: ['fork', 'a1', 'join', 'c1'] }],
    steps: [
      {
        id: 'fork',
        title: 'Fork',
        refs: ['r1'],
        branch: {
          at: 'r1',
          choices: [
            { id: 'a', when: 'A', to: 'a1' },
            { id: 'b', when: 'B', to: 'join' },
            { id: 'c', when: 'C', to: 'c1' },
          ],
        },
      },
      { id: 'a1', title: 'A1', next: 'join' },
      { id: 'join', title: 'Shared join without next/outcome' },
      { id: 'c1', title: 'C1', outcome: 'Done C' },
    ],
  };
  assert.throws(() => validateGuideSemantics(sharedFallthroughGuide), err => err.code === 'navigation.ambiguous-branch-boundary');

  // R078: deep sequence chain in computeReachableSteps does not overflow call stack
  const deepFlows = [{ id: 'f0', title: 'F0', steps: ['s1'] }];
  for (let i = 1; i <= 5000; i++) {
    deepFlows.push({ id: `f${i}`, title: `F${i}`, sequence: [`f${i - 1}`] });
  }
  const deepGuide = {
    schemaVersion: 1,
    id: 'deep',
    changeId: 'deep',
    repo: 'api',
    title: 'Deep',
    purpose: 'Test iterative enqueueFlow.',
    comparison: { base: BASE_OID },
    entry: 's1',
    flows: deepFlows,
    steps: [{ id: 's1', title: 'S1' }],
  };
  assert.deepEqual([...computeReachableSteps(deepGuide).reachable], ['s1']);

  // R079: foreign entry with no named flows seeds guide.steps[0]
  const foreignEntryGuide = {
    schemaVersion: 1,
    id: 'foreign-entry',
    changeId: 'foreign-entry',
    repo: 'api',
    title: 'Foreign entry',
    purpose: 'Test R079.',
    comparison: { base: BASE_OID },
    entry: { repo: 'web', guide: 'ui', step: 'start' },
    steps: [
      { id: 's1', title: 'S1' },
      { id: 's2', title: 'S2' },
    ],
  };
  assert.deepEqual([...computeReachableSteps(foreignEntryGuide).reachable].sort(), ['s1', 's2']);

  // R080: jumping via next into another flow continues along destination flow's implicit order
  const crossFlowJumpGuide = {
    schemaVersion: 1,
    id: 'cross-jump',
    changeId: 'cross-jump',
    repo: 'api',
    title: 'Cross-flow jump',
    purpose: 'Test R080.',
    comparison: { base: BASE_OID },
    entry: 'a1',
    flows: [
      { id: 'fa', title: 'FA', steps: ['a1'] },
      { id: 'fb', title: 'FB', steps: ['b0', 'b1', 'b2'] },
    ],
    steps: [
      { id: 'a1', title: 'A1', next: 'b1' },
      { id: 'b0', title: 'B0', outcome: 'Early exit' },
      { id: 'b1', title: 'B1' },
      { id: 'b2', title: 'B2' },
    ],
  };
  assert.deepEqual([...computeReachableSteps(crossFlowJumpGuide).reachable].sort(), ['a1', 'b0', 'b1', 'b2']);
  assert.deepEqual(computeReachableSteps(crossFlowJumpGuide).unreachable, []);
});
