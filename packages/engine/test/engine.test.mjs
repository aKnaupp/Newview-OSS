import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { loadV1, materializeLock, stringifyCompactYaml } from '@newview/core';
import { computeDraftDiff, disposeAllGitBatchSessions, resolveCommit, selectFromGit } from '@newview/git';
import { getDefaultDiffStyle, validateWebviewIntent } from '../dist/protocol.js';
import { ReviewSessionState } from '../dist/sessionState.js';
import { SnapshotRegistry } from '../dist/virtualDocs.js';
import { isPathInsideRoot, resolveConfinedPath } from '../dist/pathConfinement.js';
import {
  buildWalkthroughMapGraph,
  buildWalkthroughViewModel,
  contextForStepInBundleAsync,
  loadChangedFileDiffAsync,
  materializeSnapshotPair,
  resolveGuideOccurrences,
} from '../dist/walkthroughModel.js';
import {
  queryFederatedRelatedDecisions,
  resolveHistoricalHitNavigation,
} from '../dist/federatedIndex.js';
import { buildIndexGeneration } from '@newview/index';
import {
  appendClassificationToGuideYaml,
  appendSelectionToGuideYaml,
  buildVerifiedTextRef,
  buildWholeFileRef,
  createGuideSkeletonYaml,
  inspectAfterToBeforeMapping,
  normalizeEditorLineRange,
  reorderGuideStepsYaml,
} from '../dist/authoringCore.js';
import { fixtureGitEnv } from '../../../test/support/git-env.mjs';

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...fixtureGitEnv(),
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

function writeRepoFile(cwd, rel, content) {
  const full = join(cwd, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

test('SnapshotRegistry enforces host-issued keys, handles literal percent paths (NV3-26), and clears cleanly (NV3-28)', t => {
  const dir = mkdtempSync(join(tmpdir(), 'newview-snap-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  writeRepoFile(dir, 'src/hello.ts', 'export const hi = "ok";\n');
  writeRepoFile(dir, 'src/100%25/a%b.ts', 'export const pct = 100;\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);
  const commit = resolveCommit(dir, 'HEAD');
  const blob = git(dir, ['rev-parse', 'HEAD:src/hello.ts']);
  const pctBlob = git(dir, ['rev-parse', 'HEAD:src/100%25/a%b.ts']);

  const reg = new SnapshotRegistry();
  const { key, uriString } = reg.register({
    scheme: 'newview-git',
    project: 'demo',
    alias: 'app',
    cwd: dir,
    commit,
    path: 'src/hello.ts',
    blob,
  });

  assert.equal(uriString, `newview-git://snapshot/${key}/src/hello.ts`);
  assert.equal(reg.readTextContent('newview-git', 'snapshot', `/${key}/src/hello.ts`), 'export const hi = "ok";\n');

  // NV3-26: Literal percent and %25 paths round-trip through URI encoding + single decode
  const pctReg = reg.register({
    scheme: 'newview-git',
    project: 'demo',
    alias: 'app',
    cwd: dir,
    commit,
    path: 'src/100%25/a%b.ts',
    blob: pctBlob,
  });
  assert.ok(reg.resolveUriString(pctReg.uriString));
  // Simulated VS Code `uri.path` (already decoded once)
  assert.equal(
    reg.readTextContent('newview-git', 'snapshot', `/${pctReg.key}/src/100%25/a%b.ts`),
    'export const pct = 100;\n',
  );

  // Reject wrong scheme, unknown key, traversal, and path mismatch
  assert.throws(() => reg.readTextContent('newview-remote', 'snapshot', `/${key}/src/hello.ts`));
  assert.throws(() => reg.readTextContent('newview-git', 'snapshot', `/deadbeef/src/hello.ts`));
  assert.throws(() => reg.readTextContent('newview-git', 'snapshot', `/${key}/../secret.txt`));
  assert.throws(() => reg.readTextContent('newview-git', 'snapshot', `/${key}/src/other.ts`));
  assert.throws(() =>
    reg.register({
      scheme: 'newview-git',
      project: 'demo',
      alias: 'app',
      cwd: dir,
      commit,
      path: '../outside.ts',
      blob,
    }),
  );

  reg.clear();
  assert.equal(reg.size(), 0);
});

test('ReviewSessionState preserves per-step last-viewed baseline across unobserved intermediate pushes (NV3-07)', () => {
  const session = new ReviewSessionState();
  const commitA = '1'.repeat(40);
  const commitB = '2'.repeat(40);
  const commitC = '3'.repeat(40);

  session.recordObservedRevision('api', 'g1', commitA);
  session.markViewed('api', 'g1', 's1', 'sha256:aaa', commitA, {
    r1: { path: 'src/a.ts', blob: 'a'.repeat(40), lines: [2, 2] },
  });
  session.markViewed('api', 'g1', 's2', 'sha256:bbb', commitA, {
    r2: { path: 'src/b.ts', blob: 'b'.repeat(40), lines: [5, 6] },
  });

  // Push B arrives without viewing s2, then push C arrives -> s2's last-viewed baseline MUST still be commitA!
  session.recordObservedRevision('api', 'g1', commitB);
  session.recordObservedRevision('api', 'g1', commitC);

  assert.equal(session.getLastViewedStepState('api', 'g1', 's2').headCommit, commitA);
  assert.equal(session.getPreviousRevision('api', 'g1', 's2'), commitA);
  assert.deepEqual(session.getStepStatus('api', 'g1', 's1', 'sha256:aaa'), { viewed: true, updated: false });
  assert.deepEqual(session.getStepStatus('api', 'g1', 's2', 'sha256:ccc'), { viewed: false, updated: true });

  session.pushReturn({ docUri: 'file:///g1', repo: 'api', guide: 'g1', flowId: 'f1', stepId: 's1', blockId: 'r1', label: 'Step 1' });
  assert.equal(session.peekReturn().blockId, 'r1');
  assert.equal(session.popReturn().flowId, 'f1');

  session.finishReview();
  assert.deepEqual(session.getStepStatus('api', 'g1', 's1', 'sha256:aaa'), { viewed: false, updated: false });
  assert.equal(session.getLastViewedStepState('api', 'g1', 's1'), undefined);
});

test('NV3-04 dirty guide coverage, NV3-05 absent path never verified, NV3-12 unexpanded context, NV3-15 body+content & non-test evidence', t => {
  const dir = mkdtempSync(join(tmpdir(), 'newview-vm-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'core.autocrlf', 'false']);

  const cfg = {
    schemaVersion: 1,
    project: { id: 'demo', repositories: { api: {} } },
    repository: { alias: 'api', guidesDir: '.newview/reviews' },
  };
  const mat = materializeLock(cfg);
  cfg.repository.policyLock = { lock: '.newview/locks/v1.yaml', blob: mat.blob };
  writeRepoFile(dir, '.newview/locks/v1.yaml', mat.yaml);
  writeRepoFile(dir, '.newview/config.yaml', stringifyCompactYaml(cfg));
  writeRepoFile(dir, 'src/auth.ts', 'const a = 1;\nexport function allow(x: number) {\n  return x > 0;\n}\nconst z = 9;\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'base']);
  const base = resolveCommit(dir, 'HEAD');

  git(dir, ['checkout', '-b', 'feat/allow-zero']);
  writeRepoFile(dir, 'src/auth.ts', 'const a = 1;\nexport function allow(x: number) {\n  return x >= 0;\n}\nconst z = 10;\n');
  writeRepoFile(dir, 'test/auth.test.ts', 'test("allows zero", () => expect(allow(0)).toBe(true));\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'allow zero']);

  const b3 = selectFromGit({ cwd: dir, repo: 'api', revision: base, side: 'before', path: 'src/auth.ts', firstLine: 3, lastLine: 3 });
  const a3 = selectFromGit({ cwd: dir, repo: 'api', revision: 'HEAD', side: 'after', path: 'src/auth.ts', firstLine: 3, lastLine: 3 });
  const t1 = selectFromGit({ cwd: dir, repo: 'api', revision: 'HEAD', side: 'after', path: 'test/auth.test.ts', firstLine: 1, lastLine: 1 });

  const guide = {
    schemaVersion: 1,
    id: 'allow-zero',
    changeId: 'allow-zero',
    repo: 'api',
    title: 'Allow zero threshold',
    purpose: 'Accept zero values.',
    comparison: { base },
    entry: 'check',
    refs: {
      cond: {
        path: 'src/auth.ts',
        symbol: { kind: 'function', name: 'allow' },
        before: { blob: b3.selection.blob, lines: [3, 3], anchor: b3.selection.anchor },
        after: { blob: a3.selection.blob, lines: [3, 3], anchor: a3.selection.anchor },
      },
      tc: {
        path: 'test/auth.test.ts',
        symbol: null,
        before: null,
        after: { blob: t1.selection.blob, lines: [1, 1], anchor: t1.selection.anchor },
      },
    },
    evidence: [
      { id: 'ev-zero', kind: 'test', label: 'allows zero', ref: 'tc' },
      { id: 'ev-bench', kind: 'acme.benchmark', label: 'Latency check', description: 'P99 stayed under 2ms', ref: 'cond' },
    ],
    classifications: [{ kind: 'test', ref: 'tc', test: 'ev-zero' }],
    steps: [
      {
        id: 'check',
        title: 'Relax threshold to >= 0',
        body: 'Introductory rationale rendered before content.',
        content: [{ text: 'Accepts zero cleanly.' }, { ref: 'cond' }],
        evidence: ['ev-zero', 'ev-bench'],
        testNote: 'Unit test covers x = 0.',
        branch: {
          at: 'cond',
          choices: [
            { id: 'pos', when: 'x >= 0', outcome: 'Allowed' },
            { id: 'neg', when: 'x < 0', outcome: 'Rejected' },
          ],
        },
      },
    ],
    architecture: {
      nodes: [{ id: 'auth', label: 'Auth check', target: { repo: 'api', guide: 'allow-zero', step: 'check', ref: 'cond' } }],
      edges: [],
    },
  };

  const guidePath = join(dir, '.newview/reviews/allow-zero.newview.yaml');
  const guideYaml = stringifyCompactYaml(guide);
  writeRepoFile(dir, '.newview/reviews/allow-zero.newview.yaml', guideYaml);
  git(dir, ['add', '.newview/reviews/allow-zero.newview.yaml']);
  git(dir, ['commit', '-m', 'commit guide']);

  const session = new ReviewSessionState();
  const snapshots = new SnapshotRegistry();
  const docUri = 'file:///allow-zero.newview.yaml';
  session.setActiveStep(docUri, 'check');

  const res = buildWalkthroughViewModel({
    cwd: dir,
    documentUri: docUri,
    documentPath: guidePath,
    documentVersion: 1,
    source: guideYaml,
    baseBranch: 'main',
    isTrusted: true,
    session,
    snapshots,
  });

  // NV3-15: body rendered before content AND non-test namespaced evidence preserved
  assert.equal(res.viewModel.activeStep.parts[0].text, 'Introductory rationale rendered before content.');
  assert.equal(res.viewModel.activeStep.parts[1].text, 'Accepts zero cleanly.');
  assert.equal(res.viewModel.activeStep.otherEvidence.length, 1);
  assert.equal(res.viewModel.activeStep.otherEvidence[0].kind, 'acme.benchmark');

  // NV3-11: Two terminal outcomes occupy DISTINCT lanes (1 and 2)
  const outcomeNodes = res.viewModel.walkthroughMap.nodes.filter(n => n.isOutcomeNode);
  assert.equal(outcomeNodes.length, 2);
  assert.deepEqual(outcomeNodes.map(n => n.lane).sort(), [1, 2]);

  // NV3-12: Context preview BEFORE and AFTER UI expansion produces identical YAML/TOON (never leaks expanded lines!)
  const ctxBeforeExpand = res.contextForStep('check');
  session.expandBlock(`${docUri}:cond`, 'after', 2);
  const expanded = buildWalkthroughViewModel({
    cwd: dir,
    documentUri: docUri,
    documentPath: guidePath,
    documentVersion: 1,
    source: guideYaml,
    baseBranch: 'main',
    isTrusted: true,
    session,
    snapshots,
  });
  const block = expanded.viewModel.activeStep.parts.find(p => p.kind === 'block').block;
  assert.equal(block.afterLines.length, 5);
  const ctxAfterExpand = expanded.contextForStep('check');
  assert.equal(ctxAfterExpand.yaml, ctxBeforeExpand.yaml);
  assert.equal(ctxAfterExpand.toon, ctxBeforeExpand.toon);
  assert.ok(!ctxAfterExpand.yaml.includes('const a = 1;'));
  assert.equal(ctxAfterExpand.documentVersion, 1);

  // NV3-04: Removing ref in unsaved buffer immediately drops coverage linked count from 1 to 0!
  const dirtyGuide = structuredClone(guide);
  dirtyGuide.steps[0].content = [{ text: 'No code refs linked anymore.' }];
  delete dirtyGuide.steps[0].branch;
  delete dirtyGuide.architecture;
  dirtyGuide.steps[0].evidence = ['ev-zero'];
  const dirtyYaml = stringifyCompactYaml(dirtyGuide);
  const dirtyRes = buildWalkthroughViewModel({
    cwd: dir,
    documentUri: docUri,
    documentPath: guidePath,
    documentVersion: 2,
    source: dirtyYaml,
    baseBranch: 'main',
    isTrusted: true,
    session,
    snapshots,
  });
  assert.equal(dirtyRes.viewModel.coverage.linked, 0);

  // NV3-05: Deleting src/auth.ts from HEAD leaves original blob in git, yet block MUST NOT be verified!
  git(dir, ['rm', 'src/auth.ts']);
  git(dir, ['commit', '-m', 'withdraw src/auth.ts']);
  const withdrawnRes = buildWalkthroughViewModel({
    cwd: dir,
    documentUri: docUri,
    documentPath: guidePath,
    documentVersion: 3,
    source: guideYaml,
    baseBranch: 'main',
    isTrusted: true,
    session,
    snapshots,
  });
  const withdrawnBlock = withdrawnRes.viewModel.activeStep.parts.find(p => p.kind === 'block').block;
  assert.notEqual(withdrawnBlock.status, 'verified');
  assert.match(withdrawnBlock.statusReason, /absent/i);
});

test('NV3-06 composed flow entry, independent flow boundaries, shared step counting, and NV3-11 explicit next skip', () => {
  const guide = {
    schemaVersion: 1,
    id: 'composed-nav',
    changeId: 'composed-nav',
    repo: 'api',
    title: 'Composed flow nav',
    purpose: 'Verify entry and flow boundaries.',
    comparison: { base: '1'.repeat(40) },
    entry: { repo: 'api', guide: 'composed-nav', flow: 'outer' },
    flows: [
      { id: 'outer', title: 'Outer sequence', sequence: ['main-flow'] },
      { id: 'details', title: 'Standalone details', steps: ['d1', 'shared'] },
      { id: 'main-flow', title: 'Main flow', steps: ['m1', 'shared', 'm2'] },
    ],
    steps: [
      { id: 'd1', title: 'Details 1' },
      { id: 'm1', title: 'Main 1', next: 'm2' },
      { id: 'shared', title: 'Shared step' },
      { id: 'm2', title: 'Main 2' },
    ],
  };

  const occ = resolveGuideOccurrences(guide);
  assert.equal(occ.entryFlowId, 'outer');
  assert.equal(occ.entryStepId, 'm1');
  assert.deepEqual(occ.orderedFlows.find(f => f.id === 'outer').stepIds, ['m1', 'shared', 'm2']);
  // Unique steps count must be 4 (not 5!)
  assert.equal(occ.uniqueReachableSteps.length, 4);

  // NV3-11: m1 has explicit `next: m2`, so map must NOT draw an implicit spine edge m1 -> shared!
  const session = new ReviewSessionState();
  const map = buildWalkthroughMapGraph(guide, session, new Map(), 'm1', 'outer');
  assert.ok(!map.edges.some(e => e.from === 'outer:m1' && e.to === 'outer:shared'));
  assert.ok(map.edges.some(e => e.from === 'outer:m1' && e.to === 'outer:m2'));
});

test('NV3-01 valid skeleton, NV3-02 shifted/inserted/renamed before mapping, NV3-03 dirty buffer, NV3-16 flow insertion, NV3-17/18/19', t => {
  const dir = mkdtempSync(join(tmpdir(), 'newview-author-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, ['init', '-b', 'trunk']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  writeRepoFile(dir, '.gitattributes', '*.ts text eol=lf\n');
  writeRepoFile(dir, 'src/index.ts', 'export const a = 1;\nexport const b = 2;\nexport const unchangedBelow = 3;\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'base']);

  // NV3-01: createGuideSkeletonYaml emits schema-valid guide with `entry: overview` and throws if base missing
  const skeleton = createGuideSkeletonYaml({
    cwd: dir,
    id: 'demo-guide',
    title: 'Demo',
    purpose: 'Walk through index.ts.',
    baseRef: 'trunk',
    repoAlias: 'app',
  });
  const loadedSkeleton = loadV1('guide', skeleton);
  assert.equal(loadedSkeleton.entry, 'overview');

  // NV3-02 + NV3-03: Insert header above unchanged line 1 & edit shifted line 3 in dirty buffer -> pure insertion has before: null, shifted edit maps back to original line 2!
  const dirtyText = '// new header\r\nexport const a = 1;\r\nexport const b = 20;\r\nexport const unchangedBelow = 3;\r\n';
  const pureInsertRef = buildVerifiedTextRef({
    cwd: dir,
    repoAlias: 'app',
    baseRef: 'trunk',
    useWorktree: true,
    documentText: dirtyText,
    path: 'src/index.ts',
    firstLine: 1,
    lastLine: 1,
    symbol: null,
  });
  assert.equal(pureInsertRef.before, null);
  assert.deepEqual(pureInsertRef.after.lines, [1, 1]);

  const shiftedEditRef = buildVerifiedTextRef({
    cwd: dir,
    repoAlias: 'app',
    baseRef: 'trunk',
    useWorktree: true,
    documentText: dirtyText,
    path: 'src/index.ts',
    firstLine: 3,
    lastLine: 3,
    symbol: null,
  });
  assert.deepEqual(shiftedEditRef.before.lines, [2, 2], 'Shifted edit at after L3 must map back to original L2, NOT L3!');

  // NV3-17: normalizeEditorLineRange excludes trailing column-0 line
  assert.deepEqual(normalizeEditorLineRange(0, 2, 0, 10), [1, 2]);
  assert.deepEqual(normalizeEditorLineRange(0, 2, 5, 10), [1, 3]);

  // NV3-18: buildWholeFileRef respects clean-filter LF bytes
  writeRepoFile(dir, 'src/snap.ts', 'const s = 1;\r\n');
  const whole = buildWholeFileRef(dir, 'trunk', 'src/snap.ts', true, true);
  assert.equal(whole.after.mode, '100644');
  assert.ok(typeof whole.after.object === 'string' && whole.after.object.length === 40);

  // NV3-16 & NV3-19: Appending preserves inline YAML comments, rejects colliding new step ID, and inserts new steps into flows!
  const guideWithFlowAndComments = [
    '# top comment',
    skeleton.trimEnd(),
    'flows:',
    '  - id: main',
    '    title: Main flow',
    '    steps: [overview]',
    '',
  ].join('\n');
  const withRef1 = appendSelectionToGuideYaml(guideWithFlowAndComments, {
    refId: 'const-a',
    refValue: shiftedEditRef,
    stepId: 'overview',
  });
  // Add an inline comment next to the refs entry, then append a second ref -> inline comment MUST survive!
  const withInlineComment = withRef1.replace('const-a', 'const-a # keep this comment');
  const withRef2 = appendSelectionToGuideYaml(withInlineComment, {
    refId: 'hdr-1',
    refValue: pureInsertRef,
    stepId: 'overview',
  });
  assert.match(withRef2, /# keep this comment/);

  // Colliding createNewStep throws cleanly
  assert.throws(
    () =>
      appendSelectionToGuideYaml(withRef2, {
        refId: 'dup-step-ref',
        refValue: pureInsertRef,
        stepId: 'overview',
        createNewStep: true,
      }),
    /already exists/i,
  );

  // Creating a new step inserts it into the explicit `main` flow so it is immediately reachable!
  const withNewStep = appendSelectionToGuideYaml(withRef2, {
    refId: 'hdr-2',
    refValue: pureInsertRef,
    stepId: 'second-step',
    createNewStep: true,
    targetFlowId: 'main',
    newStepTitle: 'Second step',
  });
  const parsedFinal = loadV1('guide', withNewStep);
  assert.ok(parsedFinal.flows[0].steps.includes('second-step'));

  const withCls = appendClassificationToGuideYaml(withNewStep, {
    refId: 'snap-ref',
    refValue: whole,
    kind: 'test-generated',
  });
  assert.match(withCls, /test-generated/);
});

test('validateWebviewIntent accepts valid actions and rejects javascript: URLs and invalid shapes', () => {
  assert.deepEqual(
    validateWebviewIntent({ type: 'selectStep', stepId: 's1', flowId: 'f1', markViewedStepId: 's0' }),
    { type: 'selectStep', stepId: 's1', flowId: 'f1', markViewedStepId: 's0' },
  );
  assert.deepEqual(validateWebviewIntent({ type: 'openRelatedFlow', flowId: 'sub' }), {
    type: 'openRelatedFlow',
    flowId: 'sub',
  });
  assert.deepEqual(validateWebviewIntent({ type: 'openPrUrl', url: 'https://github.com/aKnaupp/Newview-OSS/pull/1' }), {
    type: 'openPrUrl',
    url: 'https://github.com/aKnaupp/Newview-OSS/pull/1',
  });
  assert.equal(validateWebviewIntent({ type: 'openPrUrl', url: 'javascript:alert(1)' }), null);
  assert.equal(validateWebviewIntent({ type: 'executeCommand', command: 'workbench.action.terminal.new' }), null);
  assert.equal(validateWebviewIntent({ type: 'expandContext', blockId: 'b', side: 'after', delta: -5 }), null);
  assert.deepEqual(
    validateWebviewIntent({ type: 'selectStep', stepId: 's1', flowId: 'f1', occurrenceIndex: 2 }),
    { type: 'selectStep', stepId: 's1', flowId: 'f1', occurrenceIndex: 2 },
  );
  assert.deepEqual(validateWebviewIntent({ type: 'startWalkthrough', updatedOnly: true }), {
    type: 'startWalkthrough',
    updatedOnly: true,
  });
  assert.deepEqual(
    validateWebviewIntent({ type: 'confirmCopyContext', stepId: 's1', format: 'yaml', payloadId: 'abc123' }),
    { type: 'confirmCopyContext', stepId: 's1', format: 'yaml', payloadId: 'abc123' },
  );
  // Nav-12: Valid SCP remotes (including single-component & without git@) & new PR #4 intents validate cleanly
  assert.deepEqual(validateWebviewIntent({ type: 'cloneRepository', repo: 'api', remoteUrl: 'git.internal:org/api.git' }), {
    type: 'cloneRepository',
    repo: 'api',
    remoteUrl: 'git.internal:org/api.git',
  });
  assert.deepEqual(validateWebviewIntent({ type: 'cloneRepository', repo: 'api', remoteUrl: 'git@internal.example:api.git' }), {
    type: 'cloneRepository',
    repo: 'api',
    remoteUrl: 'git@internal.example:api.git',
  });
  assert.deepEqual(validateWebviewIntent({ type: 'runManualDiagnostic', planId: 'p1', key: 'web:srv' }), {
    type: 'runManualDiagnostic',
    planId: 'p1',
    key: 'web:srv',
  });
  assert.deepEqual(validateWebviewIntent({ type: 'openLinkedPlan', repo: 'api', guide: 'g-api', plan: 'smoke' }), {
    type: 'openLinkedPlan',
    repo: 'api',
    guide: 'g-api',
    plan: 'smoke',
  });
});

test('getDefaultDiffStyle defaults new / pure-addition blocks to unified and edits/deletions to split', () => {
  assert.equal(getDefaultDiffStyle(0, 12), 'unified');
  assert.equal(getDefaultDiffStyle(0, 1), 'unified');
  assert.equal(getDefaultDiffStyle(5, 8), 'split');
  assert.equal(getDefaultDiffStyle(4, 0), 'split');
  assert.equal(getDefaultDiffStyle(0, 0), 'split');
});

test('Round 2 PR #3: NV3-05 staged/unstaged draft restoration, NV3-24 Restricted Mode clean-filter gate, NV3-12 draft context, NV3-28 lazy snapshots, draft cache', t => {
  const dir = mkdtempSync(join(tmpdir(), 'newview-r2-draft-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'core.autocrlf', 'false']);

  writeRepoFile(dir, 'src/auth.ts', 'export function allow(x: number) {\n  return x > 0;\n}\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'base']);
  const base = resolveCommit(dir, 'HEAD');

  git(dir, ['checkout', '-b', 'feat/auth']);
  writeRepoFile(dir, 'src/auth.ts', 'export function allow(x: number) {\n  return x >= 0;\n}\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'allow zero']);

  const b2 = selectFromGit({ cwd: dir, repo: 'default', revision: base, side: 'before', path: 'src/auth.ts', firstLine: 2, lastLine: 2 });
  const a2 = selectFromGit({ cwd: dir, repo: 'default', revision: 'HEAD', side: 'after', path: 'src/auth.ts', firstLine: 2, lastLine: 2 });

  const guide = {
    schemaVersion: 1,
    id: 'auth-draft',
    changeId: 'auth-draft',
    repo: 'default',
    title: 'Allow zero',
    purpose: 'Accept zero values.',
    comparison: { base },
    entry: 'check',
    refs: {
      cond: {
        path: 'src/auth.ts',
        symbol: { kind: 'function', name: 'allow' },
        before: { blob: b2.selection.blob, lines: [2, 2], anchor: b2.selection.anchor },
        after: { blob: a2.selection.blob, lines: [2, 2], anchor: a2.selection.anchor },
      },
    },
    steps: [{ id: 'check', title: 'Check threshold', refs: ['cond'] }],
  };
  const guidePath = join(dir, '.newview/reviews/auth-draft.newview.yaml');
  const committedYaml = stringifyCompactYaml(guide);
  writeRepoFile(dir, '.newview/reviews/auth-draft.newview.yaml', committedYaml);
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'commit guide']);

  // NV3-28: Cold analysis on intro registers 0 snapshots until diff is requested
  const session = new ReviewSessionState();
  const snapshots = new SnapshotRegistry();
  const docUri = 'file:///auth-draft.newview.yaml';
  const introRes = buildWalkthroughViewModel({
    cwd: dir,
    documentUri: docUri,
    documentPath: guidePath,
    documentVersion: 1,
    source: committedYaml,
    baseBranch: 'main',
    isTrusted: true,
    session,
    snapshots,
  });
  assert.equal(snapshots.size(), 0, 'Intro view must not eagerly register SnapshotRegistry entries (NV3-28)');
  const pair = introRes.registerBlockSnapshots('cond');
  assert.ok(pair.beforeUri && pair.afterUri);
  assert.equal(snapshots.size(), 2);

  // NV3-05: Restore base file in BOTH index AND worktree, edit guide whitespace (draft) -> MUST be stale, NOT verified!
  writeRepoFile(dir, 'src/auth.ts', 'export function allow(x: number) {\n  return x > 0;\n}\n');
  git(dir, ['add', 'src/auth.ts']);
  const draftYaml = committedYaml + '\n';
  session.setActiveStep(docUri, 'check');
  const stagedRestored = buildWalkthroughViewModel({
    cwd: dir,
    documentUri: docUri,
    documentPath: guidePath,
    documentVersion: 2,
    source: draftYaml,
    baseBranch: 'main',
    isTrusted: true,
    session,
    snapshots,
  });
  const blockStaged = stagedRestored.viewModel.activeStep.parts.find(p => p.kind === 'block').block;
  assert.equal(blockStaged.status, 'stale', 'Staged restoration to base in draft must be stale, never verified with HEAD bytes!');

  // NV3-12 & NV3-23: Draft context preview omits HEAD revision on `after` snippet and carries payloadId
  const draftCtx = stagedRestored.contextForStep('check');
  assert.ok(draftCtx.payloadId && draftCtx.payloadId.length === 16);
  assert.ok(!draftCtx.yaml.includes(resolveCommit(dir, 'HEAD')), 'Draft after context must not label worktree bytes with HEAD SHA');

  // Performance P1: Re-navigating unchanged draft reuses analysis cache; editing source file invalidates it!
  const cachedKeyCount = session.analysisCache.size;
  assert.ok(cachedKeyCount >= 1);
  const warmAgain = buildWalkthroughViewModel({
    cwd: dir,
    documentUri: docUri,
    documentPath: guidePath,
    documentVersion: 2,
    source: draftYaml,
    baseBranch: 'main',
    isTrusted: true,
    session,
    snapshots,
  });
  assert.equal(warmAgain.viewModel.activeStep.parts.find(p => p.kind === 'block').block.status, 'stale');

  // Restore HEAD content to worktree -> draft cache invalidates immediately via worktree signature!
  writeRepoFile(dir, 'src/auth.ts', 'export function allow(x: number) {\n  return x >= 0;\n}\n');
  const afterWorktreeEdit = buildWalkthroughViewModel({
    cwd: dir,
    documentUri: docUri,
    documentPath: guidePath,
    documentVersion: 2,
    source: draftYaml,
    baseBranch: 'main',
    isTrusted: true,
    session,
    snapshots,
  });
  assert.equal(afterWorktreeEdit.viewModel.activeStep.parts.find(p => p.kind === 'block').block.status, 'verified');

  // NV3-24: Configure an external clean filter that creates a marker file; in Restricted Mode (isTrusted: false), it MUST NEVER execute!
  const marker = join(dir, 'filter-executed.marker').replace(/\\/g, '/');
  git(dir, ['config', 'filter.probe.clean', `node -e "require('fs').writeFileSync('${marker}','ran');process.stdin.pipe(process.stdout)"`]);
  writeRepoFile(dir, '.gitattributes', '*.ts filter=probe\n');
  const restrictedRes = buildWalkthroughViewModel({
    cwd: dir,
    documentUri: docUri,
    documentPath: guidePath,
    documentVersion: 3,
    source: draftYaml + ' ',
    baseBranch: 'main',
    isTrusted: false,
    session,
    snapshots,
  });
  assert.equal(existsSync(marker), false, 'Restricted Mode MUST NEVER invoke Git clean filters!');
  assert.match(restrictedRes.viewModel.scopeLabel, /Restricted Mode/i);
  assert.ok(restrictedRes.viewModel.diagnostics.some(d => d.code === 'git.restricted-draft'));
});

test('Round 2 PR #3: NV3-06 composed occurrence navigation, NV3-11 map edge merge & testCount, NV3-14 empty/binary/gitlink diff', () => {
  const guide = {
    schemaVersion: 1,
    id: 'repeat-flow',
    changeId: 'repeat-flow',
    repo: 'api',
    title: 'Repeated occurrence sequence',
    purpose: 'Ensure composed sequences do not loop.',
    comparison: { base: '1'.repeat(40) },
    entry: { repo: 'api', guide: 'repeat-flow', flow: 'outer' },
    flows: [
      { id: 'outer', title: 'Outer', sequence: ['f1', 'f2'] },
      { id: 'f1', title: 'First', steps: ['shared', 'step-a'] },
      { id: 'f2', title: 'Second', steps: ['shared', 'step-b'] },
    ],
    refs: {},
    evidence: [
      { id: 'ev-test', kind: 'test', label: 'Unit test', ref: 'r1' },
      { id: 'ev-bench', kind: 'acme.benchmark', label: 'Perf bench', ref: 'r1' },
    ],
    steps: [
      { id: 'shared', title: 'Shared check', evidence: ['ev-test', 'ev-bench'] },
      {
        id: 'step-a',
        title: 'Path A',
        branch: {
          at: 'r1',
          choices: [
            { id: 'c1', when: 'x == 1', to: 'step-b' },
            { id: 'c2', when: 'x == 2', to: 'step-b' },
            { id: 'c3', when: 'x == 0', outcome: 'Early exit' },
          ],
        },
      },
      { id: 'step-b', title: 'Path B' },
    ],
  };

  const occ = resolveGuideOccurrences(guide);
  assert.deepEqual(occ.orderedFlows[0].stepIds, ['shared', 'step-a', 'shared', 'step-b']);
  assert.ok(occ.allLocalFlows.some(f => f.id === 'f1') && occ.allLocalFlows.some(f => f.id === 'f2'));

  // NV3-11 & P3: testCount counts ONLY `kind === 'test'`, repeated occurrences get distinct map nodes,
  // two branch choices to same target merge labels, and outcome nodes stay viewed: false!
  const session = new ReviewSessionState();
  session.markViewed('api', 'repeat-flow', 'step-a', 'fp-a');
  const map = buildWalkthroughMapGraph(guide, session, new Map([['step-a', 'fp-a']]), 'shared', 'outer', 2);
  const sharedNodes = map.nodes.filter(n => n.stepId === 'shared');
  assert.equal(sharedNodes.length, 2);
  assert.equal(sharedNodes[0].occurrenceIndex, 0);
  assert.equal(sharedNodes[0].isCurrent, false);
  assert.equal(sharedNodes[1].occurrenceIndex, 2);
  assert.equal(sharedNodes[1].isCurrent, true);
  assert.equal(sharedNodes[0].testCount, 1, 'Map testCount must count ONLY kind==="test" evidence, not benchmarks');

  const mergedBranch = map.edges.filter(e => e.from === 'outer:step-a' && e.to === 'outer:step-b' && e.kind === 'branch');
  assert.equal(mergedBranch.length, 1);
  assert.equal(mergedBranch[0].label, 'x == 1 / x == 2');

  const outcome = map.nodes.find(n => n.isOutcomeNode);
  assert.equal(outcome.viewed, false, 'Terminal outcome node must not inherit parent viewed state');

  // NV3-14: materializeSnapshotPair synthesizes empty counterpart on pure add and truthful metadata on gitlink & binary!
  const snaps = new SnapshotRegistry();
  const addedPair = materializeSnapshotPair(
    undefined,
    {
      scheme: 'newview-git',
      project: 'demo',
      alias: 'api',
      cwd: process.cwd(),
      commit: '2'.repeat(40),
      path: 'gen/output.txt',
      blob: 'a'.repeat(40),
      bytes: Buffer.from('hello\n', 'utf8'),
      isDraftBytes: true,
    },
    snaps,
  );
  assert.ok(addedPair.beforeUri && addedPair.afterUri);
  assert.equal(snaps.readTextContent('newview-git', 'snapshot', new URL(addedPair.beforeUri).pathname), '');

  const gitlinkPair = materializeSnapshotPair(
    {
      scheme: 'newview-git',
      project: 'demo',
      alias: 'api',
      cwd: process.cwd(),
      commit: '1'.repeat(40),
      path: 'vendor/sub',
      blob: '3'.repeat(40),
      mode: '160000',
    },
    {
      scheme: 'newview-git',
      project: 'demo',
      alias: 'api',
      cwd: process.cwd(),
      commit: '2'.repeat(40),
      path: 'vendor/sub',
      blob: '4'.repeat(40),
      mode: '160000',
    },
    snaps,
  );
  assert.match(snaps.readTextContent('newview-git', 'snapshot', new URL(gitlinkPair.afterUri).pathname), /Gitlink submodule/);

  const binPair = materializeSnapshotPair(
    undefined,
    {
      scheme: 'newview-git',
      project: 'demo',
      alias: 'api',
      cwd: process.cwd(),
      commit: '2'.repeat(40),
      path: 'assets/logo.png',
      blob: '5'.repeat(40),
      mode: '100644',
      bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]),
    },
    snaps,
  );
  assert.match(snaps.readTextContent('newview-git', 'snapshot', new URL(binPair.afterUri).pathname), /Binary file/);
});

test('Round 2 PR #3: NV3-01 whitespace validation, NV3-02 partial multi-line hunk, NV3-16 sequence-only flow, NV3-18 deleted file, NV3-19 comment promotion, NV3-21 SCM revision & reorder', t => {
  const dir = mkdtempSync(join(tmpdir(), 'newview-r2-auth-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  writeRepoFile(dir, 'src/calc.ts', 'const x = 1;\nconst y = 2;\nexport const sum = x + y;\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'base']);
  const base = resolveCommit(dir, 'HEAD');

  git(dir, ['checkout', '-b', 'feat/calc']);
  writeRepoFile(dir, 'src/calc.ts', 'const x = 10;\nconst y = 20;\nexport const sum = x + y;\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'head']);

  // NV3-01: Reject whitespace-only title or purpose
  assert.throws(
    () => createGuideSkeletonYaml({ cwd: dir, id: 'ok-id', title: '   ', purpose: 'Valid', baseRef: 'main' }),
    /empty|whitespace/i,
  );
  assert.throws(
    () => createGuideSkeletonYaml({ cwd: dir, id: 'ok-id', title: 'Valid', purpose: ' \t ', baseRef: 'main' }),
    /empty|whitespace/i,
  );

  // NV3-02: Selecting only line 2 of a 2-line replacement [1,2]->[1,2] MUST NOT auto-claim before [1,2]!
  const beforeBytes = Buffer.from('const x = 1;\nconst y = 2;\nexport const sum = x + y;\n', 'utf8');
  const afterBytes = Buffer.from('const x = 10;\nconst y = 20;\nexport const sum = x + y;\n', 'utf8');
  const insp = inspectAfterToBeforeMapping(dir, beforeBytes, afterBytes, 2, 2);
  assert.equal(insp.range, null);
  assert.deepEqual(insp.ambiguousPartialHunk, { beforeRange: [1, 2], afterRange: [1, 2] });
  const partialRef = buildVerifiedTextRef({
    cwd: dir,
    repoAlias: 'default',
    baseRef: base,
    useWorktree: true,
    path: 'src/calc.ts',
    firstLine: 2,
    lastLine: 2,
    symbol: null,
  });
  assert.equal(partialRef.before, null, 'Partial multi-line hunk selection must not silently claim unselected removed line 1!');

  // NV3-21: Before-side selection from HEAD (differs from base) throws clear mismatch instead of silently substituting base!
  assert.throws(
    () =>
      buildVerifiedTextRef({
        cwd: dir,
        repoAlias: 'default',
        baseRef: base,
        selectionSide: 'before',
        sourceRevision: 'HEAD',
        path: 'src/calc.ts',
        firstLine: 1,
        lastLine: 1,
        symbol: null,
      }),
    /differs from the guide comparison base/i,
  );

  // NV3-18: buildWholeFileRef on deleted worktree file returns after: null (never falls back to HEAD!)
  rmSync(join(dir, 'src/calc.ts'));
  const delWhole = buildWholeFileRef(dir, base, 'src/calc.ts', true, true);
  assert.equal(delWhole.after, null, 'Deleted worktree file must have after: null instead of falling back to HEAD');

  // NV3-19: Promoting refs -> content preserves inline YAML comments!
  const refsYaml = [
    'schemaVersion: 1',
    'id: cmt-test',
    'changeId: cmt-test',
    'repo: api',
    'title: Comments',
    'purpose: Keep comments.',
    `comparison: { base: "${base}" }`,
    'entry: s1',
    'refs:',
    `  r1: ${JSON.stringify(partialRef)}`,
    'steps:',
    '  - id: s1',
    '    title: Step 1',
    '    refs:',
    '      - r1 # keep promoted comment',
    '  - id: s2',
    '    title: Step 2',
    '',
  ].join('\n');
  const promoted = appendSelectionToGuideYaml(refsYaml, {
    refId: 'r2',
    refValue: partialRef,
    stepId: 's1',
    proseBefore: 'Explain change',
  });
  assert.match(promoted, /# keep promoted comment/, 'Promoting refs to content must preserve existing YAML comments');

  // NV3-21: reorderGuideStepsYaml swaps step order cleanly
  const reordered = reorderGuideStepsYaml(refsYaml, { stepId: 's2', direction: 'up' });
  const parsedReordered = loadV1('guide', reordered);
  assert.deepEqual(parsedReordered.steps.map(s => s.id), ['s2', 's1']);

  // NV3-16: Sequence-only explicit flows receive new step via appended leaf flow in sequence
  const seqOnlyYaml = [
    'schemaVersion: 1',
    'id: seq-only',
    'changeId: seq-only',
    'repo: api',
    'title: Seq only',
    'purpose: Test sequence-only flow attachment.',
    `comparison: { base: "${base}" }`,
    'entry: { repo: web, guide: web-g, flow: f1 }',
    'flows:',
    '  - id: main-seq',
    '    title: Main sequence',
    '    sequence:',
    '      - { repo: web, guide: web-g, flow: f1 }',
    'steps: []',
    '',
  ].join('\n');
  const withSeqStep = appendSelectionToGuideYaml(seqOnlyYaml, {
    refId: 'r2',
    refValue: partialRef,
    stepId: 'new-step',
    createNewStep: true,
    targetFlowId: 'main-seq',
    newStepTitle: 'New step',
  });
  const parsedSeq = loadV1('guide', withSeqStep);
  assert.ok(parsedSeq.flows.some(f => f.id === 'new-step-flow' && f.steps.includes('new-step')));
  assert.deepEqual(parsedSeq.flows[0].sequence[1], { repo: 'api', guide: 'seq-only', flow: 'new-step-flow' });
});

test('Round 2 PR #3: New P1 comparison endpoint fallback & missing explicit head, New P2 target-commit regenerated policy, NV3-06 live step next/prev', t => {
  const dir = mkdtempSync(join(tmpdir(), 'newview-r2-ep-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'core.autocrlf', 'false']);

  const baseCfg = {
    schemaVersion: 1,
    project: { id: 'demo', repositories: { api: {} } },
    repository: { alias: 'api', guidesDir: '.newview/reviews' },
  };
  const mat = materializeLock(baseCfg);
  baseCfg.repository.policyLock = { lock: '.newview/locks/v1.yaml', blob: mat.blob };
  writeRepoFile(dir, '.newview/locks/v1.yaml', mat.yaml);
  writeRepoFile(dir, '.newview/config.yaml', stringifyCompactYaml(baseCfg));
  writeRepoFile(dir, 'src/a.ts', 'export const a = 1;\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'base']);
  const base = resolveCommit(dir, 'HEAD');

  git(dir, ['checkout', '-b', 'feat/ep']);
  writeRepoFile(dir, 'src/a.ts', 'export const a = 2;\n');
  writeRepoFile(dir, 'gen/out.ts', 'export const g = 1;\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'changes']);

  const b1 = selectFromGit({ cwd: dir, repo: 'api', revision: base, side: 'before', path: 'src/a.ts', firstLine: 1, lastLine: 1 });
  const a1 = selectFromGit({ cwd: dir, repo: 'api', revision: 'HEAD', side: 'after', path: 'src/a.ts', firstLine: 1, lastLine: 1 });

  // New P1 (a): Missing comparison.base falls back to main with explicit banner + diagnostic
  const missingBaseGuide = {
    schemaVersion: 1,
    id: 'ep-test',
    changeId: 'ep-test',
    repo: 'api',
    title: 'Endpoints',
    purpose: 'Check comparison endpoints.',
    comparison: { base: 'f'.repeat(40) },
    entry: { repo: 'api', guide: 'ep-test', flow: 'f1' },
    flows: [
      {
        id: 'outer',
        title: 'Outer',
        sequence: [
          { repo: 'api', guide: 'ep-test', flow: 'f1' },
          { repo: 'api', guide: 'ep-test', flow: 'f2' },
        ],
      },
      { id: 'f1', title: 'One', steps: ['shared', 'mid'] },
      { id: 'f2', title: 'Two', steps: ['shared', 'end'] },
    ],
    refs: {
      r1: {
        path: 'src/a.ts',
        symbol: null,
        before: { blob: b1.selection.blob, lines: [1, 1], anchor: b1.selection.anchor },
        after: { blob: a1.selection.blob, lines: [1, 1], anchor: a1.selection.anchor },
      },
    },
    steps: [
      { id: 'shared', title: 'Shared', refs: ['r1'] },
      { id: 'mid', title: 'Middle' },
      { id: 'end', title: 'End' },
    ],
  };
  const guidePath = join(dir, '.newview/reviews/ep-test.newview.yaml');
  const yamlMissingBase = stringifyCompactYaml(missingBaseGuide);
  writeRepoFile(dir, '.newview/reviews/ep-test.newview.yaml', yamlMissingBase);
  git(dir, ['add', '.newview/reviews/ep-test.newview.yaml']);
  git(dir, ['commit', '-m', 'guide']);

  // New P2: Modify working-tree config to add a local regenerated exclusion for `gen/**` -> MUST NOT label gen/out.ts as regenerated because target commit policy does NOT have it!
  const localEditedCfg = structuredClone(baseCfg);
  localEditedCfg.repository.exclusions = [{ id: 'local-gen', kind: 'regenerated', paths: ['gen/**'] }];
  delete localEditedCfg.repository.policyLock;
  writeRepoFile(dir, '.newview/config.yaml', stringifyCompactYaml(localEditedCfg));

  const session = new ReviewSessionState();
  const snapshots = new SnapshotRegistry();
  const docUri = 'file:///ep-test.newview.yaml';
  // NV3-06: Navigate to 2nd occurrence of `shared` (index 2) -> next MUST be `end` (index 3), prev MUST be `mid` (index 1)!
  session.setActiveStep(docUri, 'shared', 'outer', undefined, 'api', 'ep-test', 2);

  const resBaseFallback = buildWalkthroughViewModel({
    cwd: dir,
    documentUri: docUri,
    documentPath: guidePath,
    documentVersion: 1,
    source: yamlMissingBase,
    baseBranch: 'main',
    isTrusted: true,
    session,
    snapshots,
  });
  assert.ok(
    resBaseFallback.viewModel.comparisonFallbackNotice,
    `Missing comparison.base must display explicit fallback notice; diagnostics=${JSON.stringify(resBaseFallback.viewModel.diagnostics)}`,
  );
  assert.ok(resBaseFallback.viewModel.diagnostics.some(d => d.code === 'comparison.base-fallback'));
  assert.equal(resBaseFallback.viewModel.coverage.regeneratedFiles.length, 0, 'Working-tree config must not relabel regenerated outputs ahead of target policy!');
  assert.equal(resBaseFallback.viewModel.activeStep.occurrenceIndex, 2);
  assert.equal(resBaseFallback.viewModel.activeStep.prevStep.step, 'mid');
  assert.equal(resBaseFallback.viewModel.activeStep.prevStep.occurrenceIndex, 1);
  assert.equal(resBaseFallback.viewModel.activeStep.nextStep.step, 'end');
  assert.equal(resBaseFallback.viewModel.activeStep.nextStep.occurrenceIndex, 3);

  // New P1 (b): Missing explicit comparison.head emits comparison.head-unavailable and NEVER substitutes HEAD!
  const missingHeadGuide = structuredClone(missingBaseGuide);
  missingHeadGuide.comparison = { base, head: 'e'.repeat(40) };
  const resMissingHead = buildWalkthroughViewModel({
    cwd: dir,
    documentUri: docUri,
    documentPath: guidePath,
    documentVersion: 2,
    source: stringifyCompactYaml(missingHeadGuide),
    baseBranch: 'main',
    isTrusted: true,
    session,
    snapshots,
  });
  assert.equal(resMissingHead.viewModel.comparisonHead, undefined);
  assert.ok(resMissingHead.viewModel.diagnostics.some(d => d.code === 'comparison.head-unavailable'));
  assert.equal(resMissingHead.viewModel.coverage, null, 'Missing explicit head must not compute coverage against unrelated HEAD');
});

test('PR #4 two-repo walkthrough model starts on participant web/send, advances Next to api/receive, honors custom clonesPath, renders coordination order, and lists both checkouts (Nav-1, Nav-4, Nav-10, 4-06)', t => {
  const root = mkdtempSync(join(tmpdir(), 'newview-two-repo-vm-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const apiDir = join(root, 'api');
  const webDir = join(root, 'web');
  const clonesPath = join(root, 'custom-clones.yaml');

  for (const dir of [apiDir, webDir]) {
    mkdirSync(dir, { recursive: true });
    git(dir, ['init', '-b', 'main']);
    git(dir, ['config', 'core.autocrlf', 'false']);
  }

  // Base commits
  writeRepoFile(webDir, 'src/button.ts', 'export function send() { return 1; }\n');
  git(webDir, ['add', '.']);
  git(webDir, ['commit', '-m', 'web base']);
  const webBase = resolveCommit(webDir, 'HEAD');

  writeRepoFile(apiDir, 'src/handler.ts', 'export function receive() { return 1; }\n');
  const apiCfg = {
    schemaVersion: 1,
    project: { id: 'cross-app', repositories: { api: {}, web: {} } },
    repository: { alias: 'api', guidesDir: '.newview/reviews' },
  };
  const apiLock = materializeLock(apiCfg);
  apiCfg.repository.policyLock = { lock: '.newview/locks/v1.yaml', blob: apiLock.blob };
  writeRepoFile(apiDir, '.newview/locks/v1.yaml', apiLock.yaml);
  writeRepoFile(apiDir, '.newview/config.yaml', stringifyCompactYaml(apiCfg));
  git(apiDir, ['add', '.']);
  git(apiDir, ['commit', '-m', 'api base']);
  const apiBase = resolveCommit(apiDir, 'HEAD');

  // Web feature branch with valid v1 guide
  git(webDir, ['checkout', '-b', 'feat/cross']);
  writeRepoFile(webDir, 'src/button.ts', 'export function send() { return 2; }\n');
  git(webDir, ['add', '.']);
  git(webDir, ['commit', '-m', 'web change']);
  const webB = selectFromGit({ cwd: webDir, repo: 'web', revision: webBase, side: 'before', path: 'src/button.ts', firstLine: 1, lastLine: 1 });
  const webA = selectFromGit({ cwd: webDir, repo: 'web', revision: 'HEAD', side: 'after', path: 'src/button.ts', firstLine: 1, lastLine: 1 });
  const webGuide = {
    schemaVersion: 1,
    id: 'web-pr',
    changeId: 'cross-feature',
    repo: 'web',
    title: 'Web trigger',
    purpose: 'Sends export request.',
    comparison: { base: webBase },
    coordination: { origin: { repo: 'api', guide: 'api-pr' } },
    entry: 'send',
    flows: [{ id: 'ui', title: 'UI flow', steps: ['send'] }],
    refs: {
      btn: {
        path: 'src/button.ts',
        symbol: null,
        before: { blob: webB.selection.blob, lines: [1, 1], anchor: webB.selection.anchor },
        after: { blob: webA.selection.blob, lines: [1, 1], anchor: webA.selection.anchor },
      },
    },
    steps: [{ id: 'send', title: 'Send request from UI', content: [{ text: 'Calls API.' }, { ref: 'btn' }] }],
  };
  const webYaml = stringifyCompactYaml(webGuide);
  assert.ok(loadV1('guide', webYaml));
  writeRepoFile(webDir, '.newview/reviews/web-pr.newview.yaml', webYaml);
  git(webDir, ['add', '.']);
  git(webDir, ['commit', '-m', 'web guide']);

  // API origin branch with valid v1 guide entering web/ui -> api/handle
  git(apiDir, ['checkout', '-b', 'feat/cross']);
  writeRepoFile(apiDir, 'src/handler.ts', 'export function receive() { return 2; }\n');
  git(apiDir, ['add', '.']);
  git(apiDir, ['commit', '-m', 'api change']);
  const apiB = selectFromGit({ cwd: apiDir, repo: 'api', revision: apiBase, side: 'before', path: 'src/handler.ts', firstLine: 1, lastLine: 1 });
  const apiA = selectFromGit({ cwd: apiDir, repo: 'api', revision: 'HEAD', side: 'after', path: 'src/handler.ts', firstLine: 1, lastLine: 1 });
  const apiGuide = {
    schemaVersion: 1,
    id: 'api-pr',
    changeId: 'cross-feature',
    repo: 'api',
    title: 'API endpoint',
    purpose: 'Receives export request.',
    comparison: { base: apiBase },
    coordination: {
      origin: { repo: 'api', guide: 'api-pr' },
      participants: [{ repo: 'web', guide: 'web-pr' }],
      dependencies: [
        {
          participant: { repo: 'web', guide: 'web-pr' },
          dependsOn: { repo: 'api', guide: 'api-pr' },
          reason: 'API endpoint must deploy before UI button.',
        },
      ],
      recommendedMergeOrder: [
        { repo: 'api', guide: 'api-pr' },
        { repo: 'web', guide: 'web-pr' },
      ],
    },
    entry: { repo: 'web', guide: 'web-pr', flow: 'ui' },
    flows: [
      {
        id: 'end-to-end',
        title: 'End-to-end',
        sequence: [
          { repo: 'web', guide: 'web-pr', flow: 'ui' },
          { repo: 'api', guide: 'api-pr', flow: 'handle' },
        ],
      },
      { id: 'handle', title: 'Handle API', steps: ['receive'] },
    ],
    refs: {
      hdl: {
        path: 'src/handler.ts',
        symbol: null,
        before: { blob: apiB.selection.blob, lines: [1, 1], anchor: apiB.selection.anchor },
        after: { blob: apiA.selection.blob, lines: [1, 1], anchor: apiA.selection.anchor },
      },
    },
    steps: [{ id: 'receive', title: 'Handle API request', content: [{ text: 'Handles request.' }, { ref: 'hdl' }] }],
  };
  const apiYaml = stringifyCompactYaml(apiGuide);
  assert.ok(loadV1('guide', apiYaml));
  const apiGuidePath = join(apiDir, '.newview/reviews/api-pr.newview.yaml');
  writeRepoFile(apiDir, '.newview/reviews/api-pr.newview.yaml', apiYaml);
  git(apiDir, ['add', '.']);
  git(apiDir, ['commit', '-m', 'api guide']);

  // Write custom clones.yaml pointing ONLY to webDir (not default path!)
  writeFileSync(
    clonesPath,
    stringifyCompactYaml({ schemaVersion: 1, projects: { 'cross-app': { clones: { web: webDir } } } }),
    'utf8',
  );

  const session = new ReviewSessionState();
  const snapshots = new SnapshotRegistry();
  const docUri = 'file:///api-pr.newview.yaml';

  // 1. Open in intro -> check entry, sidebar order, map, coordination metadata, and resolvedCheckouts!
  const introBuilt = buildWalkthroughViewModel({
    cwd: apiDir,
    documentUri: docUri,
    documentPath: apiGuidePath,
    documentVersion: 1,
    source: apiYaml,
    baseBranch: 'main',
    isTrusted: true,
    clonesPath,
    session,
    snapshots,
  });

  // Nav-4: custom clonesPath resolved `web`!
  assert.equal(introBuilt.viewModel.participants[0].state, 'resolved');
  // Nav-1: First step MUST be web/send, sidebar lists [web/send, api/receive]!
  assert.equal(introBuilt.entryRepo, 'web');
  assert.equal(introBuilt.entryStepId, 'send');
  assert.deepEqual(
    introBuilt.sidebar.flows[0].steps.map(s => `${s.repo}/${s.id}`),
    ['web/send', 'api/receive'],
  );
  // 4-06: resolvedCheckouts contains BOTH api and web!
  assert.deepEqual(introBuilt.resolvedCheckouts.map(c => c.alias).sort(), ['api', 'web']);
  // Nav-10: Coordination dependencies & merge order surfaced in ViewModel!
  assert.equal(introBuilt.viewModel.coordinationDependencies.length, 1);
  assert.match(introBuilt.viewModel.coordinationDependencies[0].reason, /API endpoint/);
  assert.deepEqual(
    introBuilt.viewModel.recommendedMergeOrder.map(m => m.repo),
    ['api', 'web'],
  );

  // 2. Start walkthrough -> opens web/send with verified web code block AND Next pointing to api/receive!
  session.setActiveStep(docUri, introBuilt.entryStepId, introBuilt.entryFlowId, undefined, introBuilt.entryRepo, introBuilt.entryGuide);
  const step1 = buildWalkthroughViewModel({
    cwd: apiDir,
    documentUri: docUri,
    documentPath: apiGuidePath,
    documentVersion: 1,
    source: apiYaml,
    baseBranch: 'main',
    isTrusted: true,
    clonesPath,
    session,
    snapshots,
  });
  assert.equal(step1.viewModel.activeStep.repo, 'web');
  assert.equal(step1.viewModel.activeStep.id, 'send');
  const webBlock = step1.viewModel.activeStep.parts.find(p => p.kind === 'block').block;
  assert.equal(webBlock.status, 'verified');
  assert.equal(webBlock.path, 'src/button.ts');
  assert.equal(step1.viewModel.activeStep.nextStep.repo, 'api');
  assert.equal(step1.viewModel.activeStep.nextStep.step, 'receive');

  // 3. Advance Next -> lands on api/receive with verified api code block!
  const nxt = step1.viewModel.activeStep.nextStep;
  session.setActiveStep(docUri, nxt.step, nxt.flowId, undefined, nxt.repo, nxt.guide);
  const step2 = buildWalkthroughViewModel({
    cwd: apiDir,
    documentUri: docUri,
    documentPath: apiGuidePath,
    documentVersion: 1,
    source: apiYaml,
    baseBranch: 'main',
    isTrusted: true,
    clonesPath,
    session,
    snapshots,
  });
  assert.equal(step2.viewModel.activeStep.repo, 'api');
  assert.equal(step2.viewModel.activeStep.id, 'receive');
  const apiBlock = step2.viewModel.activeStep.parts.find(p => p.kind === 'block').block;
  assert.equal(apiBlock.status, 'verified');
  assert.equal(apiBlock.path, 'src/handler.ts');
});

test('Round 2 PR #4 model: repeated composed occurrences (Nav-8 #2), participant coverage & unexplained routing (Nav-1 #3), participant backlink return (Nav-2), merged & dedicated-storage revision selection (Nav-5/7 #1), related flow tuple (Nav-9 #4), sibling auto-cache invalidation (Nav-11 #7 / perf P1), external grant & recipe-only repo & linked plan (R2-4-C/D, 4-18)', t => {
  const root = mkdtempSync(join(tmpdir(), 'newview-r2-pr4-vm-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const apiDir = join(root, 'api');
  const webDir = join(root, 'web');
  const toolsDir = join(root, 'tools');
  const reviewsDir = join(root, 'reviews-store');
  const clonesPath = join(root, 'clones.yaml');

  for (const dir of [apiDir, webDir, toolsDir, reviewsDir]) {
    mkdirSync(dir, { recursive: true });
    git(dir, ['init', '-b', 'main']);
    git(dir, ['config', 'core.autocrlf', 'false']);
  }

  // Recipe-only tooling repository (R2-4-D)
  writeRepoFile(
    toolsDir,
    '.newview/setup/shared.setup.yaml',
    stringifyCompactYaml({
      schemaVersion: 1,
      id: 'shared-qa',
      title: 'Shared QA Recipe',
      groups: [{ id: 'api-grp', repo: 'api', actions: [{ id: 'smoke', command: 'smoke-api' }] }],
    }),
  );
  git(toolsDir, ['add', '.']);
  git(toolsDir, ['commit', '-m', 'tooling recipe']);
  const toolsRev = resolveCommit(toolsDir, 'HEAD');

  // Web base & feature merged onto main, PLUS an unexplained file `src/extra.ts`, PLUS a later unrelated commit on main!
  writeRepoFile(webDir, 'src/button.ts', 'export const btn = 1;\n');
  writeRepoFile(
    webDir,
    '.newview/config.yaml',
    stringifyCompactYaml({
      schemaVersion: 1,
      project: { id: 'cross-app', repositories: { api: {}, web: {}, tools: {} } },
      repository: { alias: 'web', commands: { 'web-smoke': { run: 'echo web-smoke' } } },
    }),
  );
  git(webDir, ['add', '.']);
  git(webDir, ['commit', '-m', 'web base']);
  const webBase = resolveCommit(webDir, 'HEAD');

  writeRepoFile(webDir, 'src/button.ts', 'export const btn = 2;\n');
  writeRepoFile(webDir, 'src/extra.ts', 'export const unexplained = 99;\n');
  git(webDir, ['add', '.']);
  git(webDir, ['commit', '-m', 'web changes']);
  const webB = selectFromGit({ cwd: webDir, repo: 'web', revision: webBase, side: 'before', path: 'src/button.ts', firstLine: 1, lastLine: 1 });
  const webA = selectFromGit({ cwd: webDir, repo: 'web', revision: 'HEAD', side: 'after', path: 'src/button.ts', firstLine: 1, lastLine: 1 });
  const webGuide = {
    schemaVersion: 1,
    id: 'web-pr',
    changeId: 'cross-r2',
    repo: 'web',
    title: 'Web trigger',
    purpose: 'Sends export.',
    comparison: { base: webBase },
    coordination: { origin: { repo: 'api', guide: 'api-pr' } },
    entry: 'send',
    flows: [
      { id: 'ui1', title: 'UI 1', steps: ['send'] },
      { id: 'validate', title: 'Web validate', steps: ['send'] },
    ],
    refs: {
      btn: {
        path: 'src/button.ts',
        symbol: null,
        before: { blob: webB.selection.blob, lines: [1, 1], anchor: webB.selection.anchor },
        after: { blob: webA.selection.blob, lines: [1, 1], anchor: webA.selection.anchor },
      },
    },
    steps: [{ id: 'send', title: 'Send from UI', refs: ['btn'] }],
    scenarios: [{ id: 'web-smoke', title: 'Web smoke', entryFlow: 'ui1', entryStep: 'send', expected: 'Web smoke passes.' }],
    tryLocally: [{ id: 'web-smoke-plan', scenario: 'web-smoke', actions: [{ repo: 'web', command: 'web-smoke' }], expected: 'Web smoke passes.' }],
  };
  const webYaml = stringifyCompactYaml(webGuide);
  const webGuidePath = join(webDir, '.newview/reviews/web-pr.newview.yaml');
  writeRepoFile(webDir, '.newview/reviews/web-pr.newview.yaml', webYaml);
  git(webDir, ['add', '.']);
  git(webDir, ['commit', '-m', 'merge web guide']);
  const webIntegratingCommit = resolveCommit(webDir, 'HEAD');

  // Later unrelated commit on web main (WITHOUT touching web-pr.newview.yaml!)
  writeRepoFile(webDir, 'src/unrelated.ts', 'export const unrelated = 1;\n');
  git(webDir, ['add', '.']);
  git(webDir, ['commit', '-m', 'later unrelated commit on main']);
  const webLaterTip = resolveCommit(webDir, 'HEAD');
  assert.notEqual(webLaterTip, webIntegratingCommit);

  // API base & feature with composed sequence repeating `api/receive` twice AND pinned tooling recipe!
  writeRepoFile(apiDir, 'src/handler.ts', 'export const h = 1;\n');
  const apiCfg = {
    schemaVersion: 1,
    project: { id: 'cross-app', repositories: { api: {}, web: {}, tools: {} } },
    repository: {
      alias: 'api',
      setups: { shared: { repo: 'tools', path: '.newview/setup/shared.setup.yaml', revision: toolsRev } },
      commands: { 'smoke-api': { run: 'echo api-smoke' } },
    },
  };
  const apiLock = materializeLock(apiCfg);
  apiCfg.repository.policyLock = { lock: '.newview/locks/v1.yaml', blob: apiLock.blob };
  writeRepoFile(apiDir, '.newview/locks/v1.yaml', apiLock.yaml);
  writeRepoFile(apiDir, '.newview/config.yaml', stringifyCompactYaml(apiCfg));
  git(apiDir, ['add', '.']);
  git(apiDir, ['commit', '-m', 'api base']);
  const apiBase = resolveCommit(apiDir, 'HEAD');

  git(apiDir, ['checkout', '-b', 'feat/cross-r2']);
  writeRepoFile(apiDir, 'src/handler.ts', 'export const h = 2;\n');
  git(apiDir, ['add', '.']);
  git(apiDir, ['commit', '-m', 'api change']);
  const apiB = selectFromGit({ cwd: apiDir, repo: 'api', revision: apiBase, side: 'before', path: 'src/handler.ts', firstLine: 1, lastLine: 1 });
  const apiA = selectFromGit({ cwd: apiDir, repo: 'api', revision: 'HEAD', side: 'after', path: 'src/handler.ts', firstLine: 1, lastLine: 1 });
  const apiGuide = {
    schemaVersion: 1,
    id: 'api-pr',
    changeId: 'cross-r2',
    repo: 'api',
    title: 'API endpoint',
    purpose: 'Receives export.',
    comparison: { base: apiBase },
    coordination: { origin: { repo: 'api', guide: 'api-pr' }, participants: [{ repo: 'web', guide: 'web-pr' }] },
    entry: { repo: 'web', guide: 'web-pr', flow: 'ui1' },
    flows: [
      {
        id: 'outer',
        title: 'Repeated receive tour',
        sequence: [
          { repo: 'web', guide: 'web-pr', flow: 'ui1' },
          { repo: 'api', guide: 'api-pr', flow: 'h1' },
          { repo: 'api', guide: 'api-pr', flow: 'h2' },
        ],
      },
      { id: 'h1', title: 'First receive', steps: ['receive'] },
      { id: 'h2', title: 'Second receive + done', steps: ['receive', 'done'] },
      { id: 'validate', title: 'API validate', steps: ['done'] },
    ],
    refs: {
      hdl: {
        path: 'src/handler.ts',
        symbol: null,
        before: { blob: apiB.selection.blob, lines: [1, 1], anchor: apiB.selection.anchor },
        after: { blob: apiA.selection.blob, lines: [1, 1], anchor: apiA.selection.anchor },
      },
    },
    steps: [
      { id: 'receive', title: 'Receive call', refs: ['hdl'] },
      { id: 'done', title: 'Finish call' },
    ],
    scenarios: [{ id: 'qa', title: 'QA scenario', entryFlow: 'h1', entryStep: 'receive', expected: 'QA passes.' }],
    tryLocally: [
      {
        id: 'qa-all',
        scenario: 'qa',
        setup: { template: { repo: 'tools', path: '.newview/setup/shared.setup.yaml' }, select: ['api-grp'] },
        actions: [{ repo: 'web', guide: 'web-pr', plan: 'web-smoke-plan' }],
        expected: 'QA passes.',
      },
    ],
  };
  const apiYaml = stringifyCompactYaml(apiGuide);
  const apiGuidePath = join(apiDir, '.newview/reviews/api-pr.newview.yaml');
  writeRepoFile(apiDir, '.newview/reviews/api-pr.newview.yaml', apiYaml);
  git(apiDir, ['add', '.']);
  git(apiDir, ['commit', '-m', 'api guide']);

  writeFileSync(
    clonesPath,
    stringifyCompactYaml({
      schemaVersion: 1,
      projects: { 'cross-app': { clones: { api: apiDir, web: webDir, tools: toolsDir } } },
    }),
    'utf8',
  );

  const session = new ReviewSessionState();
  const snapshots = new SnapshotRegistry();
  const apiUri = 'file:///api-pr.newview.yaml';

  // 1. Nav-1 #3 (Participant coverage), R2-4-D (recipe-only tools repo), Nav-9 #4 (disambiguated related flow), Nav-8 #2 (repeated occurrences!)
  const originModel = buildWalkthroughViewModel({
    cwd: apiDir,
    documentUri: apiUri,
    documentPath: apiGuidePath,
    documentVersion: 1,
    source: apiYaml,
    baseBranch: 'main',
    isTrusted: true,
    clonesPath,
    trustedWorkspaceRoots: [apiDir],
    session,
    snapshots,
  });
  assert.equal(
    originModel.viewModel.participants[0]?.state,
    'resolved',
    `Unexpected participants/diagnostics: ${JSON.stringify({ participants: originModel.viewModel.participants, diagnostics: originModel.viewModel.diagnostics })}`,
  );
  assert.equal(originModel.viewModel.participants[0].selectedCommit, webIntegratingCommit);
  // Nav-1 #3: Combined coverage exposes web's unexplained `src/extra.ts` and per-participant summary!
  assert.ok(originModel.viewModel.coverage.unexplained.some(u => u.repo === 'web' && u.path === 'src/extra.ts'));
  assert.ok(originModel.viewModel.coverage.participants.some(p => p.repo === 'web' && p.unexplained.length > 0));
  assert.equal(originModel.getAnalysisForRepo('web').cwd, webDir);
  // R2-4-D: Separately mapped `tools` recipe resolved cleanly!
  const qaPlan = originModel.viewModel.localPlans.find(p => p.planId === 'qa-all');
  assert.equal(qaPlan.recipeId, 'shared-qa');
  assert.equal(qaPlan.steps[0].resolvedCommand, 'echo api-smoke');
  // 4-18: Participant `web-smoke-plan` is ALSO available with ownerRepo/ownerGuide!
  assert.ok(originModel.viewModel.localPlans.some(p => p.ownerRepo === 'web' && p.planId === 'web-smoke-plan'));
  // Nav-9 #4: findFlowStart distinguishes web/validate from api/validate!
  const webValidate = originModel.findFlowStart('web', 'web-pr', 'validate');
  assert.equal(webValidate.repo, 'web');
  assert.equal(webValidate.stepId, 'send');
  const apiValidate = originModel.findFlowStart('api', 'api-pr', 'validate');
  assert.equal(apiValidate.repo, 'api');
  assert.equal(apiValidate.stepId, 'done');

  // Nav-8 #2: Traverse web/send (0) -> api/receive (1) -> api/receive (2) -> api/done (3) without looping!
  const visited = [];
  let cursor = {
    step: originModel.entryStepId,
    flowId: originModel.entryFlowId,
    repo: originModel.entryRepo,
    guide: originModel.entryGuide,
    occurrenceIndex: 0,
  };
  for (let i = 0; i < 4 && cursor; i++) {
    session.setActiveStep(apiUri, cursor.step, cursor.flowId, undefined, cursor.repo, cursor.guide, cursor.occurrenceIndex);
    const stepVm = buildWalkthroughViewModel({
      cwd: apiDir,
      documentUri: apiUri,
      documentPath: apiGuidePath,
      documentVersion: 1,
      source: apiYaml,
      baseBranch: 'main',
      isTrusted: true,
      clonesPath,
      trustedWorkspaceRoots: [apiDir],
      session,
      snapshots,
    }).viewModel.activeStep;
    visited.push(`${stepVm.repo}/${stepVm.id}@${stepVm.occurrenceIndex}`);
    cursor = stepVm.nextStep;
  }
  assert.deepEqual(visited, ['web/send@0', 'api/receive@1', 'api/receive@2', 'api/done@3']);
  assert.equal(cursor, undefined);

  // 2. Nav-11 #7 & performance.md P1: Updating sibling `web` commit on main automatically invalidates warm cache!
  writeRepoFile(webDir, '.newview/reviews/web-pr.newview.yaml', webYaml.replace('Sends export.', 'Sends export v2.'));
  git(webDir, ['add', '.']);
  git(webDir, ['commit', '-m', 'update web guide']);
  const webUpdatedCommit = resolveCommit(webDir, 'HEAD');
  const afterSiblingUpdate = buildWalkthroughViewModel({
    cwd: apiDir,
    documentUri: apiUri,
    documentPath: apiGuidePath,
    documentVersion: 1,
    source: apiYaml,
    baseBranch: 'main',
    isTrusted: true,
    clonesPath,
    trustedWorkspaceRoots: [apiDir],
    session,
    snapshots,
  });
  assert.equal(afterSiblingUpdate.viewModel.participants[0].selectedCommit, webUpdatedCommit);

  // 3. Nav-5/7 #1 (a), Nav-2 (Return target), R2-4-C (sibling grant when opening participant):
  // Add another unrelated commit on web main, then open web-pr.newview.yaml directly!
  writeRepoFile(webDir, 'src/unrelated2.ts', 'export const u2 = 2;\n');
  git(webDir, ['add', '.']);
  git(webDir, ['commit', '-m', 'another unrelated commit']);
  const webSession = new ReviewSessionState();
  const webDirect = buildWalkthroughViewModel({
    cwd: webDir,
    documentUri: 'file:///web-pr.newview.yaml',
    documentPath: webGuidePath,
    documentVersion: 1,
    source: readFileSync(webGuidePath, 'utf8'),
    baseBranch: 'main',
    isTrusted: true,
    clonesPath,
    trustedWorkspaceRoots: [webDir],
    session: webSession,
    snapshots,
  });
  // Nav-7 #1: Directly opened merged guide selects `webUpdatedCommit` (NOT HEAD with unrelated2.ts!)
  assert.equal(webDirect.viewModel.comparisonHead, webUpdatedCommit);
  // Nav-2: Immediate returnTarget points back to opening participant `web/web-pr`!
  assert.ok(webDirect.viewModel.returnTarget);
  assert.equal(webDirect.viewModel.returnTarget.stepId, 'send');
  // R2-4-C: Origin `api` plan step has `isExternalCheckout: true` because trustedWorkspaceRoots only has [webDir]!
  const apiPlanFromWeb = webDirect.viewModel.localPlans.find(p => p.planId === 'qa-all');
  assert.equal(apiPlanFromWeb.steps[0].isExternalCheckout, true);
  // 4-18: Participant's own `web-smoke-plan` is NOT shadowed!
  assert.equal(webDirect.viewModel.localPlans[0].ownerRepo, 'web');
  assert.equal(webDirect.viewModel.localPlans[0].planId, 'web-smoke-plan');

  // 4. Nav-5/7 #1 (b): Opening a guide directly in dedicated `mode: reviews` storage resolves code & checkout against mapped `web`!
  writeRepoFile(
    reviewsDir,
    '.newview/config.yaml',
    stringifyCompactYaml({
      schemaVersion: 1,
      project: { id: 'cross-app', repositories: { api: {}, web: {}, 'reviews-store': {} } },
      repository: { alias: 'reviews-store', mode: 'reviews' },
    }),
  );
  const storedGuide = structuredClone(webGuide);
  storedGuide.comparison = { base: webBase, head: webIntegratingCommit };
  delete storedGuide.coordination;
  const storedYaml = stringifyCompactYaml(storedGuide);
  const storedPath = join(reviewsDir, '.newview/reviews/web-pr.newview.yaml');
  writeRepoFile(reviewsDir, '.newview/reviews/web-pr.newview.yaml', storedYaml);
  git(reviewsDir, ['add', '.']);
  git(reviewsDir, ['commit', '-m', 'store web guide']);
  const revDirect = buildWalkthroughViewModel({
    cwd: reviewsDir,
    documentUri: 'file:///reviews/web-pr.newview.yaml',
    documentPath: storedPath,
    documentVersion: 1,
    source: storedYaml,
    baseBranch: 'main',
    isTrusted: true,
    clonesPath,
    trustedWorkspaceRoots: [reviewsDir],
    session: new ReviewSessionState(),
    snapshots,
  });
  assert.equal(revDirect.viewModel.comparisonHead, webIntegratingCommit);
  assert.deepEqual(
    revDirect.resolvedCheckouts.map(c => ({ alias: c.alias, cwd: c.cwd, targetRef: c.targetRef })),
    [{ alias: 'web', cwd: webDir, targetRef: webIntegratingCommit }],
  );
});

test('5-H11: WalkthroughViewModel resolves GitHub, GitLab, and Azure DevOps deep links including participant steps', t => {
  const root = mkdtempSync(join(tmpdir(), 'newview-vsc-links-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const webDir = join(root, 'web');
  const apiDir = join(root, 'api');
  const clonesPath = join(root, 'clones.yaml');
  mkdirSync(webDir, { recursive: true });
  mkdirSync(apiDir, { recursive: true });

  const sharedRepos = {
    web: { provider: 'gitlab', webUrl: 'https://gitlab.example/org/web' },
    api: { provider: 'azure-devops', webUrl: 'https://dev.azure.com/org/proj/_git/api' },
  };
  for (const [alias, dir] of [['web', webDir], ['api', apiDir]]) {
    git(dir, ['init', '-b', 'main']);
    git(dir, ['config', 'core.autocrlf', 'false']);
    writeRepoFile(
      dir,
      '.newview/config.yaml',
      stringifyCompactYaml({
        schemaVersion: 1,
        project: { id: 'links-proj', repositories: sharedRepos },
        repository: { alias, guidesDir: '.newview/reviews' },
      }),
    );
    writeRepoFile(dir, 'src/a.ts', 'export const x = 1;\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'base']);
  }
  const webBase = resolveCommit(webDir, 'HEAD');
  const apiBase = resolveCommit(apiDir, 'HEAD');

  git(apiDir, ['checkout', '-b', 'feat/links']);
  writeRepoFile(apiDir, 'src/a.ts', 'export const x = 2;\n');
  git(apiDir, ['add', '.']);
  git(apiDir, ['commit', '-m', 'api change']);
  const apiB = selectFromGit({ cwd: apiDir, repo: 'api', revision: apiBase, side: 'before', path: 'src/a.ts', firstLine: 1, lastLine: 1 });
  const apiA = selectFromGit({ cwd: apiDir, repo: 'api', revision: 'HEAD', side: 'after', path: 'src/a.ts', firstLine: 1, lastLine: 1 });
  const apiGuide = {
    schemaVersion: 1,
    id: 'api-pr',
    changeId: 'links',
    repo: 'api',
    title: 'API PR',
    purpose: 'Azure DevOps participant PR.',
    comparison: { base: apiBase },
    pullRequest: { number: 99 }, // No explicit url!
    coordination: { origin: { repo: 'web', guide: 'web-pr' } },
    entry: 's1',
    flows: [{ id: 'f-api', title: 'API flow', steps: ['s1'] }],
    refs: { r1: { path: 'src/a.ts', symbol: null, before: { blob: apiB.selection.blob, lines: [1, 1], anchor: apiB.selection.anchor }, after: { blob: apiA.selection.blob, lines: [1, 1], anchor: apiA.selection.anchor } } },
    steps: [{ id: 's1', title: 'API step', refs: ['r1'] }],
  };
  writeRepoFile(apiDir, '.newview/reviews/api-pr.newview.yaml', stringifyCompactYaml(apiGuide));
  git(apiDir, ['add', '.']);
  git(apiDir, ['commit', '-m', 'api guide']);

  git(webDir, ['checkout', '-b', 'feat/links']);
  writeRepoFile(webDir, 'src/a.ts', 'export const x = 3;\n');
  git(webDir, ['add', '.']);
  git(webDir, ['commit', '-m', 'web change']);
  const webB = selectFromGit({ cwd: webDir, repo: 'web', revision: webBase, side: 'before', path: 'src/a.ts', firstLine: 1, lastLine: 1 });
  const webA = selectFromGit({ cwd: webDir, repo: 'web', revision: 'HEAD', side: 'after', path: 'src/a.ts', firstLine: 1, lastLine: 1 });
  const webGuide = {
    schemaVersion: 1,
    id: 'web-pr',
    changeId: 'links',
    repo: 'web',
    title: 'Web MR',
    purpose: 'GitLab origin MR.',
    comparison: { base: webBase },
    pullRequest: { number: 42 }, // No explicit url!
    coordination: { origin: { repo: 'web', guide: 'web-pr' }, participants: [{ repo: 'api', guide: 'api-pr' }] },
    entry: { repo: 'web', guide: 'web-pr', flow: 'f-web' },
    flows: [
      { id: 'e2e', title: 'E2E', sequence: [{ repo: 'web', guide: 'web-pr', flow: 'f-web' }, { repo: 'api', guide: 'api-pr', flow: 'f-api' }] },
      { id: 'f-web', title: 'Web flow', steps: ['s1'] },
    ],
    refs: { r1: { path: 'src/a.ts', symbol: null, before: { blob: webB.selection.blob, lines: [1, 1], anchor: webB.selection.anchor }, after: { blob: webA.selection.blob, lines: [1, 1], anchor: webA.selection.anchor } } },
    steps: [{ id: 's1', title: 'Web step', refs: ['r1'] }],
  };
  const webYaml = stringifyCompactYaml(webGuide);
  const webGuidePath = join(webDir, '.newview/reviews/web-pr.newview.yaml');
  writeRepoFile(webDir, '.newview/reviews/web-pr.newview.yaml', webYaml);
  git(webDir, ['add', '.']);
  git(webDir, ['commit', '-m', 'web guide']);

  writeFileSync(clonesPath, stringifyCompactYaml({ schemaVersion: 1, projects: { 'links-proj': { clones: { api: apiDir } } } }), 'utf8');

  const session = new ReviewSessionState();
  const snapshots = new SnapshotRegistry();
  const docUri = 'file:///web-pr.newview.yaml';
  session.setActiveStep(docUri, 's1', 'e2e', undefined, 'web', 'web-pr');

  const vmWeb = buildWalkthroughViewModel({
    cwd: webDir,
    documentUri: docUri,
    documentPath: webGuidePath,
    documentVersion: 1,
    source: webYaml,
    baseBranch: 'main',
    isTrusted: true,
    clonesPath,
    session,
    snapshots,
  });
  assert.equal(vmWeb.viewModel.prUrl, 'https://gitlab.example/org/web/-/merge_requests/42');
  assert.equal(vmWeb.viewModel.activeStep.prUrl, 'https://gitlab.example/org/web/-/merge_requests/42');
  assert.equal(vmWeb.viewModel.activeStep.parts[0].block.prUrl, 'https://gitlab.example/org/web/-/merge_requests/42');

  // Advance to Azure DevOps participant step -> resolves Azure DevOps pullrequest URL!
  session.setActiveStep(docUri, 's1', 'e2e', undefined, 'api', 'api-pr');
  const vmApi = buildWalkthroughViewModel({
    cwd: webDir,
    documentUri: docUri,
    documentPath: webGuidePath,
    documentVersion: 1,
    source: webYaml,
    baseBranch: 'main',
    isTrusted: true,
    clonesPath,
    session,
    snapshots,
  });
  assert.equal(vmApi.viewModel.activeStep.prUrl, 'https://dev.azure.com/org/proj/_git/api/pullrequest/99');
  assert.equal(vmApi.viewModel.activeStep.parts[0].block.prUrl, 'https://dev.azure.com/org/proj/_git/api/pullrequest/99');
});

test('IDX-02, IDX-11, REL-04: federated VS Code related decisions + historical hit navigation + complete THIRD_PARTY_NOTICES', t => {
  const root = mkdtempSync(join(tmpdir(), 'newview-vsc-rel-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cacheRoot = join(root, 'cache');
  const apiDir = join(root, 'api');
  const webDir = join(root, 'web');
  const clonesPath = join(root, 'clones.yaml');
  mkdirSync(apiDir, { recursive: true });
  mkdirSync(webDir, { recursive: true });

  for (const [alias, dir] of [['api', apiDir], ['web', webDir]]) {
    git(dir, ['init', '-b', 'main']);
    git(dir, ['config', 'core.autocrlf', 'false']);
    writeRepoFile(
      dir,
      '.newview/config.yaml',
      stringifyCompactYaml({
        schemaVersion: 1,
        project: {
          id: 'fed-vsc',
          repositories: {
            api: { provider: 'github', webUrl: 'https://github.com/example/api' },
            web: { provider: 'github', webUrl: 'https://github.com/example/web' },
          },
        },
        repository: { alias, guidesDir: '.newview/reviews' },
      }),
    );
  }
  writeRepoFile(apiDir, 'src/guard.ts', 'export const allow = false;\n');
  git(apiDir, ['add', '.']);
  git(apiDir, ['commit', '-m', 'api base']);
  const apiBase = resolveCommit(apiDir, 'HEAD');
  writeRepoFile(apiDir, 'src/guard.ts', 'export const allow = true;\n');
  git(apiDir, ['add', '.']);
  git(apiDir, ['commit', '-m', 'api change']);
  const selB = selectFromGit({ cwd: apiDir, repo: 'api', revision: apiBase, side: 'before', path: 'src/guard.ts', firstLine: 1, lastLine: 1 });
  const selA = selectFromGit({ cwd: apiDir, repo: 'api', revision: 'HEAD', side: 'after', path: 'src/guard.ts', firstLine: 1, lastLine: 1 });
  writeRepoFile(
    apiDir,
    '.newview/reviews/api-g.newview.yaml',
    stringifyCompactYaml({
      schemaVersion: 1,
      id: 'api-g',
      changeId: 'api-g',
      repo: 'api',
      title: 'Enable export',
      purpose: 'Turns on export flag.',
      comparison: { base: apiBase },
      entry: 's1',
      refs: { r1: { path: 'src/guard.ts', symbol: null, before: { blob: selB.selection.blob, lines: [1, 1], anchor: selB.selection.anchor }, after: { blob: selA.selection.blob, lines: [1, 1], anchor: selA.selection.anchor } } },
      steps: [{ id: 's1', title: 'Flip flag', body: 'Enables flag.', refs: ['r1'] }],
    }),
  );
  git(apiDir, ['add', '.']);
  git(apiDir, ['commit', '-m', 'api guide']);

  writeRepoFile(webDir, 'src/ui.ts', 'export const btn = 1;\n');
  git(webDir, ['add', '.']);
  git(webDir, ['commit', '-m', 'web base']);
  const webBase = resolveCommit(webDir, 'HEAD');
  writeRepoFile(
    webDir,
    '.newview/reviews/web-fix.newview.yaml',
    stringifyCompactYaml({
      schemaVersion: 1,
      id: 'web-fix',
      changeId: 'web-fix',
      repo: 'web',
      title: 'Correct API flag note',
      purpose: 'Documents admin constraint.',
      comparison: { base: webBase },
      pullRequest: { number: 77 },
      entry: 'fix',
      steps: [{ id: 'fix', title: 'Clarify admin requirement', body: 'Flag only applies to admin role.', corrects: { repo: 'api', guide: 'api-g', step: 's1' } }],
    }),
  );
  git(webDir, ['add', '.']);
  git(webDir, ['commit', '-m', 'web correction']);

  buildIndexGeneration({ cwd: apiDir, repoAlias: 'api', cacheRoot });
  buildIndexGeneration({ cwd: webDir, repoAlias: 'web', cacheRoot });
  writeFileSync(clonesPath, stringifyCompactYaml({ schemaVersion: 1, projects: { 'fed-vsc': { clones: { api: apiDir, web: webDir } } } }), 'utf8');

  const fed = queryFederatedRelatedDecisions({
    workspaceRoot: apiDir,
    relPath: 'src/guard.ts',
    line: 1,
    clonesPath,
    cacheRoot,
  });
  assert.equal(fed.query.matches.length, 1);
  assert.ok(fed.query.matches[0].edges.some(e => e.kind === 'corrects' && e.source.repo === 'web'));

  // IDX-11: Navigation target resolves code snapshot + exact line + inline correction body & PR URL!
  const nav = resolveHistoricalHitNavigation(fed.query.matches[0], fed.repoCwdsByAlias);
  assert.equal(nav.codeTarget.path, 'src/guard.ts');
  assert.equal(nav.codeTarget.line, 1);
  assert.equal(nav.guideTarget.guideId, 'api-g');
  assert.match(nav.detailMarkdown, /Flag only applies to admin role/);
  assert.match(nav.detailMarkdown, /https:\/\/github\.com\/example\/web\/pull\/77/);

  // REL-04 & R2-REL-08: Packaged THIRD_PARTY_NOTICES.txt covers real bundled transitive packages without retired @vscode/codicons!
  const notices = readFileSync(join(repoRoot, 'THIRD_PARTY_NOTICES.txt'), 'utf8');
  assert.ok(notices.includes('@xyflow/system@'), 'Notices must include transitive @xyflow/system');
  assert.ok(notices.includes('shiki@') || notices.includes('@shikijs/core@'), 'Notices must include bundled Shiki');
  assert.ok(!notices.includes('@vscode/codicons@'), 'Notices must not include retired @vscode/codicons');
  assert.ok(notices.includes('Permission is hereby granted, free of charge'), 'Notices must contain full MIT license text');
  if (notices.includes('oniguruma (embedded WebAssembly binary')) {
    assert.ok(notices.includes('K.Kosako') && notices.includes('BSD-2-Clause'), 'Notices must include verbatim Oniguruma BSD-2-Clause text when WASM is bundled');
  }
});

test('IDX-11: historical newview-git walkthrough snapshot renders deleted/amended guide at historicalCommit', t => {
  const root = mkdtempSync(join(tmpdir(), 'newview-hist-commit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repoDir = join(root, 'repo');
  mkdirSync(repoDir, { recursive: true });

  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'core.autocrlf', 'false']);
  writeRepoFile(repoDir, 'src/a.ts', 'export const a = 1;\n');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'main base']);

  git(repoDir, ['checkout', '-b', 'feat/pr-4']);
  writeRepoFile(repoDir, 'src/a.ts', 'export const a = 2;\n');
  git(repoDir, ['add', 'src/a.ts']);
  git(repoDir, ['commit', '-m', 'pr4 commit']);
  const pr4Tip = resolveCommit(repoDir, 'HEAD');

  git(repoDir, ['checkout', '-b', 'feat/pr-5']);
  writeRepoFile(repoDir, 'src/a.ts', 'export const a = 4;\n');
  git(repoDir, ['add', 'src/a.ts']);
  git(repoDir, ['commit', '-m', 'pr5 commit']);
  const pr5LocalHead = resolveCommit(repoDir, 'HEAD');

  const bSel = selectFromGit({ cwd: repoDir, repo: 'app', revision: pr4Tip, side: 'before', path: 'src/a.ts', firstLine: 1, lastLine: 1 });
  const aSel = selectFromGit({ cwd: repoDir, repo: 'app', revision: pr5LocalHead, side: 'after', path: 'src/a.ts', firstLine: 1, lastLine: 1 });
  const stackedGuide = {
    schemaVersion: 1,
    id: 'pr-5-guide',
    changeId: 'pr-5-guide',
    repo: 'app',
    title: 'Stacked PR 5 title',
    purpose: 'Builds on PR 4.',
    comparison: { base: pr4Tip },
    pullRequest: { number: 123 },
    entry: 's1',
    flows: [{ id: 'main-flow', title: 'PR 5 flow', steps: ['s1'] }],
    refs: { r1: { path: 'src/a.ts', symbol: null, before: { blob: bSel.selection.blob, lines: [1, 1], anchor: bSel.selection.anchor }, after: { blob: aSel.selection.blob, lines: [1, 1], anchor: aSel.selection.anchor } } },
    steps: [{ id: 's1', title: 'Update a', refs: ['r1'] }],
  };
  writeRepoFile(repoDir, '.newview/reviews/pr-5.newview.yaml', stringifyCompactYaml(stackedGuide));
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'add pr5 guide']);
  const pr5WithGuideHead = resolveCommit(repoDir, 'HEAD');

  const histSource = readFileSync(join(repoDir, '.newview/reviews/pr-5.newview.yaml'), 'utf8');
  rmSync(join(repoDir, '.newview/reviews/pr-5.newview.yaml'));
  git(repoDir, ['add', '-A']);
  git(repoDir, ['commit', '-m', 'delete pr5 guide on HEAD']);

  const histVm = buildWalkthroughViewModel({
    cwd: repoDir,
    documentUri: 'newview-git://snapshot/abc/.newview/reviews/pr-5.newview.yaml',
    documentPath: join(repoDir, '.newview/reviews/pr-5.newview.yaml'),
    documentVersion: 1,
    source: histSource,
    baseBranch: 'main',
    isTrusted: true,
    isHistoricalReadOnly: true,
    historicalCommit: pr5WithGuideHead,
    session: new ReviewSessionState(),
  });
  assert.equal(histVm.viewModel.isHistoricalReadOnly, true);
  assert.equal(histVm.viewModel.comparisonHead, pr5WithGuideHead);
  assert.equal(histVm.viewModel.guideId, 'pr-5-guide');
});

test('Engine OSS hardening: resolveConfinedPath dangling/sub-root symlinks, Windows/junction draft diff preview, disconnected prevStep, cross-repo contextForStepInBundleAsync, and slash-normalized cache eviction', async t => {
  const root = mkdtempSync(join(tmpdir(), 'nv-engine-oss-'));
  t.after(() => {
    disposeAllGitBatchSessions();
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
    } catch {
      // Best-effort Windows temp cleanup
    }
  });

  // 1. ReviewSessionState.clearAnalysisCacheForRoot normalizes mixed Windows/POSIX slashes
  const sess = new ReviewSessionState();
  sess.setAnalysisCacheEntry('C:\\Users\\Dev\\Repo\\\0doc-1\0hash', { ok: true });
  sess.clearAnalysisCacheForRoot('c:/users/dev/repo');
  assert.equal(sess.analysisCache.size, 0, 'clearAnalysisCacheForRoot must normalize internal \\ vs /');

  // 2. resolveConfinedPath + loadChangedFileDiffAsync on subdirectory file under junctioned/symlinked root (R321 + Windows backslash fix)
  const realRepo = join(root, 'real-repo');
  const outsideDir = join(root, 'outside');
  mkdirSync(realRepo, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(outsideDir, 'secret.txt'), 'secret\n', 'utf8');

  git(realRepo, ['init', '-b', 'main']);
  git(realRepo, ['config', 'core.autocrlf', 'false']);
  writeRepoFile(realRepo, 'src/nested/service.ts', 'export const v = 1;\n');
  git(realRepo, ['add', '.']);
  git(realRepo, ['commit', '-m', 'init']);
  const baseCommit = resolveCommit(realRepo, 'HEAD');

  writeRepoFile(realRepo, 'src/nested/service.ts', 'export const v = 2;\n');

  const linkRepo = join(root, 'linked-repo');
  let hasRootLink = false;
  try {
    symlinkSync(realRepo, linkRepo, process.platform === 'win32' ? 'junction' : 'dir');
    hasRootLink = true;
  } catch {
    // Fallback if symlink creation is restricted
  }

  const activeRoot = hasRootLink ? linkRepo : realRepo;
  const resolvedNested = resolveConfinedPath(activeRoot, 'src/nested/service.ts');
  assert.ok(resolvedNested, 'Symlinked/junctioned workspace root must allow normal subdirectory paths (R321)');
  assert.equal(isPathInsideRoot(activeRoot, resolvedNested), true);

  const subLinkDir = join(realRepo, 'sublink');
  let createdSubDirLink = false;
  try {
    symlinkSync(outsideDir, subLinkDir, process.platform === 'win32' ? 'junction' : 'dir');
    createdSubDirLink = true;
  } catch {
    // ignore
  }
  if (createdSubDirLink) {
    assert.equal(resolveConfinedPath(activeRoot, 'sublink/secret.txt'), null);
    assert.equal(resolveConfinedPath(activeRoot, 'sublink/nonexistent.txt'), null);
    rmSync(subLinkDir, { recursive: true, force: true });
  }

  let createdDangling = false;
  const danglingPath = join(realRepo, 'src/dangling-escape.ts');
  try {
    symlinkSync(join(outsideDir, 'does-not-exist.ts'), danglingPath);
    createdDangling = true;
  } catch {
    // ignore
  }
  if (createdDangling) {
    assert.equal(resolveConfinedPath(activeRoot, 'src/dangling-escape.ts'), null, 'Dangling symlink beneath root must fail closed');
    rmSync(danglingPath, { force: true });
  }

  const draftDiff = computeDraftDiff(activeRoot, 'app', baseCommit, 'worktree');
  const previewBlock = await loadChangedFileDiffAsync({
    cwd: activeRoot,
    repo: 'app',
    path: 'src/nested/service.ts',
    isDraft: true,
    isTrusted: true,
    diffFiles: draftDiff.files,
  });
  assert.equal(previewBlock.kind, 'text', `Expected inline text preview, got reason=${previewBlock.statusReason}`);
  assert.deepEqual(previewBlock.afterLines, ['export const v = 2;\n']);

  // 3. Disconnected sibling prevStep must be undefined after terminal outcome / branch step
  const branchGuide = {
    schemaVersion: 1,
    id: 'disc-prev',
    changeId: 'disc-prev',
    repo: 'app',
    title: 'Disconnected sibling test',
    purpose: 'Verify prevStep omits disconnected flow siblings.',
    comparison: { base: baseCommit },
    entry: 's1',
    flows: [{ id: 'f1', title: 'Flow', steps: ['s1', 's2', 's3'] }],
    steps: [
      { id: 's1', title: 'Start', outcome: 'Stops early here.' },
      { id: 's2', title: 'Unconnected after outcome' },
      { id: 's3', title: 'Connected after s2' },
    ],
  };
  const branchYaml = stringifyCompactYaml(branchGuide);
  const sDisc = new ReviewSessionState();
  const docUri = 'file:///disc.newview.yaml';
  sDisc.setActiveStep(docUri, 's2', 'f1', undefined, 'app', 'disc-prev', 1);
  const vmS2 = buildWalkthroughViewModel({
    cwd: realRepo,
    documentUri: docUri,
    documentPath: join(realRepo, '.newview/reviews/disc.newview.yaml'),
    documentVersion: 1,
    source: branchYaml,
    baseBranch: 'main',
    isTrusted: true,
    session: sDisc,
  });
  assert.equal(vmS2.viewModel.activeStep.prevStep, undefined, 'Step after outcome sibling must not have misleading <- Previous');

  sDisc.setActiveStep(docUri, 's3', 'f1', undefined, 'app', 'disc-prev', 2);
  const vmS3 = buildWalkthroughViewModel({
    cwd: realRepo,
    documentUri: docUri,
    documentPath: join(realRepo, '.newview/reviews/disc.newview.yaml'),
    documentVersion: 1,
    source: branchYaml,
    baseBranch: 'main',
    isTrusted: true,
    session: sDisc,
  });
  assert.equal(vmS3.viewModel.activeStep.prevStep?.step, 's2');

  // 4. contextForStepInBundleAsync resolves cross-repo foreign step blocks via clonesPath
  const sibRepo = join(root, 'sib-api');
  mkdirSync(sibRepo, { recursive: true });
  git(sibRepo, ['init', '-b', 'main']);
  git(sibRepo, ['config', 'core.autocrlf', 'false']);
  writeRepoFile(sibRepo, '.newview/config.yaml', stringifyCompactYaml({
    schemaVersion: 1,
    project: { id: 'ctx-proj' },
    repository: { alias: 'api', guidesDir: '.newview/reviews' },
  }));
  writeRepoFile(sibRepo, 'src/api.ts', 'export const tokenLimit = 100;\n');
  git(sibRepo, ['add', '.']);
  git(sibRepo, ['commit', '-m', 'api base']);
  const sibBase = resolveCommit(sibRepo, 'HEAD');
  git(sibRepo, ['checkout', '-b', 'feat/ctx']);
  writeRepoFile(sibRepo, 'src/api.ts', 'export const tokenLimit = 250;\n');
  git(sibRepo, ['add', '.']);
  git(sibRepo, ['commit', '-m', 'api update']);
  const sibB = selectFromGit({ cwd: sibRepo, repo: 'api', revision: sibBase, side: 'before', path: 'src/api.ts', firstLine: 1, lastLine: 1 });
  const sibA = selectFromGit({ cwd: sibRepo, repo: 'api', revision: 'HEAD', side: 'after', path: 'src/api.ts', firstLine: 1, lastLine: 1 });
  writeRepoFile(sibRepo, '.newview/reviews/api-ctx.newview.yaml', stringifyCompactYaml({
    schemaVersion: 1,
    id: 'api-ctx',
    changeId: 'shared-ctx',
    repo: 'api',
    title: 'API Context',
    purpose: 'Participant guide.',
    comparison: { base: sibBase },
    coordination: { origin: { repo: 'web', guide: 'web-ctx' } },
    entry: 'a1',
    refs: {
      r_api: {
        path: 'src/api.ts',
        symbol: null,
        before: { blob: sibB.selection.blob, lines: [1, 1], anchor: sibB.selection.anchor },
        after: { blob: sibA.selection.blob, lines: [1, 1], anchor: sibA.selection.anchor },
      },
    },
    steps: [{ id: 'a1', title: 'Raise limit', refs: ['r_api'] }],
  }));
  git(sibRepo, ['add', '.']);
  git(sibRepo, ['commit', '-m', 'api guide']);

  const clonesFile = join(root, 'clones.yaml');
  writeFileSync(clonesFile, stringifyCompactYaml({
    schemaVersion: 1,
    projects: { 'ctx-proj': { clones: { api: sibRepo } } },
  }), 'utf8');

  const webGuide = {
    schemaVersion: 1,
    id: 'web-ctx',
    changeId: 'shared-ctx',
    repo: 'web',
    title: 'Web Context',
    purpose: 'Origin guide referencing foreign block.',
    comparison: { base: baseCommit },
    coordination: { origin: { repo: 'web', guide: 'web-ctx' }, participants: [{ repo: 'api', guide: 'api-ctx' }] },
    entry: 'w1',
    steps: [{ id: 'w1', title: 'Consume API limit', refs: [{ repo: 'api', guide: 'api-ctx', ref: 'r_api' }] }],
  };
  const ctxModel = await contextForStepInBundleAsync({
    cwd: realRepo,
    guide: webGuide,
    baseBranch: 'main',
    projectId: 'ctx-proj',
    isTrusted: true,
    clonesPath: clonesFile,
    isDraft: false,
    headCommit: baseCommit,
    baseCommit,
    mergeBase: baseCommit,
    stepId: 'w1',
    documentVersion: 1,
  });
  assert.ok(ctxModel, 'Expected ContextPreviewModel');
  assert.match(ctxModel.yaml, /tokenLimit = 250/, 'Foreign step block code must resolve in contextForStepInBundleAsync');
});
