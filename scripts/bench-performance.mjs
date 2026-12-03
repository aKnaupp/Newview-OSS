#!/usr/bin/env node
/**
 * Reproducible Phase 2 performance benchmark suite (`M01`, `M02`, `M04`, `R2-M3`).
 *
 * Usage:
 *   node scripts/bench-performance.mjs [--suite all|walkthrough|git] [--iterations 10] [--json]
 *
 * Synthesizes a deterministic >2.1 MB valid v1 guide fixture in an isolated temporary Git repository
 * under `os.tmpdir()` (zero dependency on tracked `.newview/reviews/*.newview.yaml` files) and measures:
 * - Single-pass `parseAndScanV1` vs legacy double-pass on >2.1 MB guide YAML
 * - Persistent `GitBatchSession` (`readBlobsBatchAsync`) vs individual `readBlobBytes`
 * - Pure-TS Histogram Diff (`computeHistogramHunksPure`) vs `git diff --no-index` (with bit-for-bit parity check)
 * - 2-lane ESM Worker (`packages/cli/dist/newviewWorker.js`) on >2.1 MB guide:
 *   - `integrated-cold` (Phase 1 interactive vs Phase 2 full)
 *   - `integrated-warm-cache` (`walkthrough/v1` disk cache hit)
 *   - `draft-cold` (`source + '\n'`, uncached draft)
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import {
  computeAnchor,
  gitBlobOid,
  parseAndScanV1,
  scanGuideSecrets,
  validateDocumentDiagnostics,
} from '../packages/core/dist/index.js';
import {
  computeHistogramHunksPure,
  disposeAllGitBatchSessions,
  getGitSpawnCount,
  gitTryText,
  listTreePaths,
  readBlobBytes,
  readBlobsBatchAsync,
  resetGitSpawnCount,
  safeRemoveTempDir,
} from '../packages/git/dist/index.js';
import {
  clearWalkthroughCache,
  NewviewWorkerClient,
} from '../packages/engine/dist/index.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SYNTHETIC_GUIDE_REL = '.newview/reviews/bench-large-guide.newview.yaml';
const WORKER_SCRIPT = join(repoRoot, 'packages', 'cli', 'dist', 'newviewWorker.js');

function parseArgs(argv) {
  let suite = 'all';
  let iterations = 10;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--suite' && argv[i + 1]) {
      suite = argv[++i];
    } else if (arg === '--iterations' && argv[i + 1]) {
      iterations = Math.max(1, Number.parseInt(argv[++i], 10) || 10);
    } else if (arg === '--json') {
      json = true;
    }
  }
  return { suite, iterations, json };
}

function summarize(samplesMs, extra = {}) {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const pick = p => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return Number(sorted[idx].toFixed(2));
  };
  const mean = Number((sorted.reduce((s, v) => s + v, 0) / sorted.length).toFixed(2));
  return {
    iterations: sorted.length,
    p50Ms: pick(50),
    p95Ms: pick(95),
    meanMs: mean,
    ...extra,
  };
}

function createSyntheticLargeGuideFixture() {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'newview-bench-fixture-'));
  const gitEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Bench Author',
    GIT_AUTHOR_EMAIL: 'bench@example.test',
    GIT_COMMITTER_NAME: 'Bench Author',
    GIT_COMMITTER_EMAIL: 'bench@example.test',
  };
  const runGit = args =>
    execFileSync('git', args, {
      cwd: fixtureRoot,
      env: gitEnv,
      encoding: 'utf8',
      windowsHide: true,
    }).trim();

  runGit(['init', '-b', 'main']);
  runGit(['config', 'core.autocrlf', 'false']);
  mkdirSync(join(fixtureRoot, 'src'), { recursive: true });
  mkdirSync(join(fixtureRoot, '.newview', 'reviews'), { recursive: true });

  writeFileSync(
    join(fixtureRoot, '.newview', 'config.yaml'),
    [
      'schemaVersion: 1',
      'project:',
      '  id: bench',
      '  repositories:',
      '    bench-app: {}',
      'repository:',
      '  alias: bench-app',
      '  guidesDir: .newview/reviews',
      '',
    ].join('\n'),
    'utf8',
  );

  const srcBefore = 'export const version = 1;\n';
  writeFileSync(join(fixtureRoot, 'src', 'module.ts'), srcBefore, 'utf8');
  runGit(['add', '.']);
  runGit(['commit', '-m', 'base']);
  const baseCommit = runGit(['rev-parse', 'HEAD']);

  const stepCount = 160;
  const srcLines = ['export const version = 2;'];
  for (let i = 1; i <= stepCount; i++) {
    srcLines.push(`export const metric_${i} = ${i * 10};`);
  }
  const srcAfter = srcLines.join('\n') + '\n';
  writeFileSync(join(fixtureRoot, 'src', 'module.ts'), srcAfter, 'utf8');
  const afterBlob = gitBlobOid(Buffer.from(srcAfter, 'utf8'));
  const splitWithEnds = srcLines.map(l => `${l}\n`);

  // Deterministic ~13 KB narrative prose per step -> 160 * 13.5 KB > 2.15 MB valid v1 guide YAML!
  const paragraphUnit =
    'Deterministic architectural walkthrough benchmark prose verifying linear-time single-pass YAML scanning, AST validation, and 2-lane worker caching without tracked large repository artifacts. ';
  const stepBody = paragraphUnit.repeat(72);

  const yamlLines = [
    'schemaVersion: 1',
    'id: bench-large-guide',
    'changeId: bench-large-change',
    'repo: bench-app',
    'title: Deterministic 2.15 MB Benchmark Walkthrough',
    'purpose: Measure large-guide YAML single-pass parsing and 2-lane ESM worker throughput.',
    'comparison:',
    `  base: "${baseCommit}"`,
    'entry: step-1',
    'refs:',
  ];

  for (let i = 1; i <= stepCount; i++) {
    const lineNum = i + 1;
    const anc = computeAnchor(splitWithEnds, lineNum, lineNum);
    yamlLines.push(
      `  ref-${i}:`,
      '    kind: text',
      '    path: src/module.ts',
      '    symbol: null',
      '    before: null',
      '    after:',
      `      blob: "${afterBlob}"`,
      `      lines: [${lineNum}, ${lineNum}]`,
      '      anchor:',
      `        algorithm: ${anc.algorithm}`,
      `        digest: "${anc.digest}"`,
      ...(anc.before?.length ? [`        before: [${anc.before.map(h => `"${h}"`).join(', ')}]`] : []),
      ...(anc.after?.length ? [`        after: [${anc.after.map(h => `"${h}"`).join(', ')}]`] : []),
    );
  }

  yamlLines.push('steps:');
  for (let i = 1; i <= stepCount; i++) {
    yamlLines.push(
      `  - id: step-${i}`,
      `    title: "Benchmark step ${i}"`,
      `    body: "${stepBody}"`,
      `    refs: [ref-${i}]`,
    );
    if (i < stepCount) {
      yamlLines.push(`    next: step-${i + 1}`);
    }
  }
  yamlLines.push('');

  const guideText = yamlLines.join('\n');
  const guideAbs = join(fixtureRoot, ...SYNTHETIC_GUIDE_REL.split('/'));
  writeFileSync(guideAbs, guideText, 'utf8');
  runGit(['add', '.']);
  runGit(['commit', '-m', 'add synthetic 2.15 MB benchmark guide']);

  return {
    fixtureRoot,
    guideAbs,
    guideRel: SYNTHETIC_GUIDE_REL,
    guideText,
    dispose() {
      disposeAllGitBatchSessions();
      safeRemoveTempDir(fixtureRoot);
    },
  };
}

function parseGitUnifiedZeroHunks(stdout) {
  const hunks = [];
  for (const line of stdout.split('\n')) {
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!m) continue;
    const oldStart = Number.parseInt(m[1], 10);
    const oldCount = m[2] === undefined ? 1 : Number.parseInt(m[2], 10);
    const newStart = Number.parseInt(m[3], 10);
    const newCount = m[4] === undefined ? 1 : Number.parseInt(m[4], 10);
    hunks.push({ oldStart, oldCount, newStart, newCount });
  }
  return hunks;
}

async function runGitSuite(iterations, fixture) {
  const out = {};
  const { guideText, guideRel } = fixture;
  const guideBytes = Buffer.byteLength(guideText, 'utf8');
  if (guideBytes < 2_100_000) {
    throw new Error(`Expected synthesized benchmark guide >= 2.10 MB, got ${guideBytes} bytes`);
  }

  const singlePassMs = [];
  const doublePassMs = [];
  for (let i = 0; i < Math.min(iterations, 5); i++) {
    const t0 = performance.now();
    const res = parseAndScanV1('guide', guideText, { file: guideRel });
    singlePassMs.push(performance.now() - t0);
    if (!res.document || res.secrets.length > 0) {
      throw new Error('Unexpected parseAndScanV1 failure on synthesized >2.1 MB guide');
    }

    const t1 = performance.now();
    scanGuideSecrets(guideText, { file: guideRel, kind: 'guide' });
    validateDocumentDiagnostics('guide', guideText, guideRel);
    doublePassMs.push(performance.now() - t1);
  }
  out.yamlSinglePass = summarize(singlePassMs, { guideBytes });
  out.yamlDoublePassBaseline = summarize(doublePassMs, { guideBytes });

  const oids = [
    ...new Set(
      listTreePaths(repoRoot, 'HEAD', 'packages')
        .filter(e => e.type === 'blob')
        .map(e => e.oid),
    ),
  ].slice(0, 50);

  await readBlobsBatchAsync(repoRoot, oids.slice(0, 1));
  const batchMs = [];
  let batchSpawnsTotal = 0;
  for (let i = 0; i < iterations; i++) {
    resetGitSpawnCount();
    const t0 = performance.now();
    const map = await readBlobsBatchAsync(repoRoot, oids);
    batchMs.push(performance.now() - t0);
    batchSpawnsTotal += getGitSpawnCount();
    if (map.size !== oids.length) {
      throw new Error(`Batch read returned ${map.size}/${oids.length} blobs`);
    }
  }

  const indivMs = [];
  let indivSpawnsTotal = 0;
  const indivIters = Math.min(iterations, 3);
  for (let i = 0; i < indivIters; i++) {
    resetGitSpawnCount();
    const t0 = performance.now();
    for (const oid of oids) readBlobBytes(repoRoot, oid);
    indivMs.push(performance.now() - t0);
    indivSpawnsTotal += getGitSpawnCount();
  }
  out.gitBatchSession50Blobs = summarize(batchMs, {
    blobCount: oids.length,
    avgGitSpawns: Number((batchSpawnsTotal / iterations).toFixed(2)),
  });
  out.gitIndividual50BlobsBaseline = summarize(indivMs, {
    blobCount: oids.length,
    avgGitSpawns: Number((indivSpawnsTotal / indivIters).toFixed(2)),
  });

  const logRes = gitTryText(repoRoot, ['log', '--format=%H', '-n', '15', 'HEAD']);
  const commits = logRes.ok ? logRes.stdout.trim().split(/\r?\n/).filter(Boolean) : [];
  const pairs = [];
  for (let c = 0; c + 1 < commits.length && pairs.length < 20; c++) {
    const dt = gitTryText(repoRoot, ['diff-tree', '-r', '--no-commit-id', '--raw', commits[c + 1], commits[c]]);
    if (!dt.ok) continue;
    for (const line of dt.stdout.split(/\r?\n/)) {
      const m = /^:100644 100644 ([0-9a-f]+) ([0-9a-f]+) M\t(.+)$/.exec(line);
      if (!m) continue;
      const b = readBlobBytes(repoRoot, m[1]);
      const a = readBlobBytes(repoRoot, m[2]);
      if (b && a && b.length < 300_000 && a.length < 300_000 && !b.includes(0) && !a.includes(0)) {
        pairs.push({ path: m[3], before: b, after: a });
        if (pairs.length >= 20) break;
      }
    }
  }

  const pureDiffMs = [];
  const gitDiffMs = [];
  let parityMismatches = 0;
  const tmpDiffDir = mkdtempSync(join(tmpdir(), 'newview-bench-diff-'));
  try {
    for (let i = 0; i < pairs.length; i++) {
      const p = pairs[i];
      const fA = join(tmpDiffDir, `a-${i}`);
      const fB = join(tmpDiffDir, `b-${i}`);
      writeFileSync(fA, p.before);
      writeFileSync(fB, p.after);
      const tGit0 = performance.now();
      const gRes = gitTryText(repoRoot, [
        'diff',
        '--no-index',
        '--text',
        '-U0',
        '--diff-algorithm=histogram',
        '--no-indent-heuristic',
        '--inter-hunk-context=0',
        fA,
        fB,
      ]);
      gitDiffMs.push(performance.now() - tGit0);
      const gitHunks = parseGitUnifiedZeroHunks(gRes.stdout);
      const tsHunks = computeHistogramHunksPure(p.before, p.after).map(h => ({
        oldStart: h.oldStart,
        oldCount: h.oldCount,
        newStart: h.newStart,
        newCount: h.newCount,
      }));
      if (JSON.stringify(gitHunks) !== JSON.stringify(tsHunks)) {
        parityMismatches++;
      }
    }

    for (let iter = 0; iter < iterations; iter++) {
      resetGitSpawnCount();
      const t0 = performance.now();
      for (const p of pairs) computeHistogramHunksPure(p.before, p.after);
      pureDiffMs.push(performance.now() - t0);
    }
  } finally {
    rmSync(tmpDiffDir, { recursive: true, force: true });
  }

  out.histogramDiffPureBatch = summarize(pureDiffMs, {
    filePairs: pairs.length,
    gitSpawns: 0,
    parityMismatches,
  });
  out.histogramDiffGitNoIndexPerFile = summarize(gitDiffMs, {
    filePairs: pairs.length,
    gitSpawnsPerBatch: pairs.length,
  });

  return out;
}

async function runWalkthroughSuite(iterations, fixture) {
  if (!existsSync(WORKER_SCRIPT)) {
    throw new Error(`Missing built worker bundle: ${WORKER_SCRIPT}. Run "npm run build" first.`);
  }
  const { fixtureRoot, guideAbs, guideRel, guideText } = fixture;
  const draftText = `${guideText}\n`;
  const benchCacheRoot = mkdtempSync(join(tmpdir(), 'newview-bench-wt-cache-'));
  const client = new NewviewWorkerClient({
    workerScriptPath: WORKER_SCRIPT,
    initialConfig: {
      gitBinaryPath: null,
      isTrusted: true,
      baseBranch: 'main',
      trustedFilterRepos: [],
      trustedWorkspaceRoots: [fixtureRoot],
    },
  });

  try {
    await Promise.all([client.ping('interactive'), client.ping('background')]);

    const coldPhase1Ms = [];
    const coldPhase2Ms = [];
    let coldPhase1Spawns = 0;
    let coldPhase2Spawns = 0;

    const coldIters = Math.min(iterations, 5);
    for (let i = 0; i < coldIters; i++) {
      clearWalkthroughCache({ walkthroughCacheRoot: benchCacheRoot });
      await client.clearMemoryCaches();

      const t1 = performance.now();
      const b1 = await client.walkthroughPhase1({
        cwd: fixtureRoot,
        documentPath: guideAbs,
        guideRelPath: guideRel,
        source: guideText,
        baseBranch: 'main',
        mode: 'intro',
        useDiskCache: true,
        walkthroughCacheRoot: benchCacheRoot,
      });
      coldPhase1Ms.push(performance.now() - t1);
      coldPhase1Spawns += b1.gitSpawnsUsed;

      const t2 = performance.now();
      const b2 = await client.walkthroughPhase2({
        cwd: fixtureRoot,
        documentPath: guideAbs,
        guideRelPath: guideRel,
        source: guideText,
        baseBranch: 'main',
        mode: 'intro',
        useDiskCache: true,
        walkthroughCacheRoot: benchCacheRoot,
      });
      coldPhase2Ms.push(performance.now() - t2);
      coldPhase2Spawns += b2.gitSpawnsUsed;
    }

    const warmMs = [];
    let warmSpawns = 0;
    let warmCacheHits = 0;
    for (let i = 0; i < iterations; i++) {
      await client.clearMemoryCaches();
      const t0 = performance.now();
      const bw = await client.walkthroughPhase1({
        cwd: fixtureRoot,
        documentPath: guideAbs,
        guideRelPath: guideRel,
        source: guideText,
        baseBranch: 'main',
        mode: 'intro',
        useDiskCache: true,
        walkthroughCacheRoot: benchCacheRoot,
      });
      warmMs.push(performance.now() - t0);
      warmSpawns += bw.gitSpawnsUsed;
      if (bw.fromDiskCache && bw.loadPhase === 'full') warmCacheHits++;
    }

    const draftPhase1Ms = [];
    const draftPhase2Ms = [];
    let draftPhase1Spawns = 0;
    let draftPhase2Spawns = 0;
    const draftIters = Math.min(iterations, 3);
    for (let i = 0; i < draftIters; i++) {
      const t1 = performance.now();
      const d1 = await client.walkthroughPhase1({
        cwd: fixtureRoot,
        documentPath: guideAbs,
        guideRelPath: guideRel,
        source: draftText,
        baseBranch: 'main',
        mode: 'intro',
        useDiskCache: true,
        walkthroughCacheRoot: benchCacheRoot,
      });
      draftPhase1Ms.push(performance.now() - t1);
      draftPhase1Spawns += d1.gitSpawnsUsed;

      const t2 = performance.now();
      const d2 = await client.walkthroughPhase2({
        cwd: fixtureRoot,
        documentPath: guideAbs,
        guideRelPath: guideRel,
        source: draftText,
        baseBranch: 'main',
        mode: 'intro',
        useDiskCache: true,
        walkthroughCacheRoot: benchCacheRoot,
      });
      draftPhase2Ms.push(performance.now() - t2);
      draftPhase2Spawns += d2.gitSpawnsUsed;
    }

    return {
      guide: guideRel,
      guideBytes: Buffer.byteLength(guideText, 'utf8'),
      integratedColdPhase1: summarize(coldPhase1Ms, {
        avgGitSpawns: Number((coldPhase1Spawns / coldIters).toFixed(2)),
      }),
      integratedColdPhase2: summarize(coldPhase2Ms, {
        avgGitSpawns: Number((coldPhase2Spawns / coldIters).toFixed(2)),
      }),
      integratedWarmCache: summarize(warmMs, {
        avgGitSpawns: Number((warmSpawns / iterations).toFixed(2)),
        diskCacheHits: `${warmCacheHits}/${iterations}`,
      }),
      draftColdPhase1: summarize(draftPhase1Ms, {
        avgGitSpawns: Number((draftPhase1Spawns / draftIters).toFixed(2)),
      }),
      draftColdPhase2: summarize(draftPhase2Ms, {
        avgGitSpawns: Number((draftPhase2Spawns / draftIters).toFixed(2)),
      }),
    };
  } finally {
    await client.shutdown(1500);
    rmSync(benchCacheRoot, { recursive: true, force: true });
  }
}

async function main() {
  const { suite, iterations, json } = parseArgs(process.argv.slice(2));
  const results = {
    timestamp: new Date().toISOString(),
    node: process.version,
    platform: process.platform,
    suite,
    iterations,
  };

  const fixture = createSyntheticLargeGuideFixture();
  try {
    if (suite === 'git' || suite === 'all') {
      results.git = await runGitSuite(iterations, fixture);
    }
    if (suite === 'walkthrough' || suite === 'all') {
      results.walkthrough = await runWalkthroughSuite(iterations, fixture);
    }
  } finally {
    fixture.dispose();
    disposeAllGitBatchSessions();
  }

  if (json) {
    console.log(JSON.stringify(results, null, 2));
    return;
  }

  console.log(`\nNewview Phase 2 Performance Benchmark (${process.platform}, Node ${process.version}, iterations=${iterations})\n`);
  if (results.git) {
    const g = results.git;
    console.log('### Git & YAML Core Suite');
    console.log(`- YAML parse+scan (${(g.yamlSinglePass.guideBytes / (1024 * 1024)).toFixed(2)} MB, 1-pass): p50=${g.yamlSinglePass.p50Ms}ms, p95=${g.yamlSinglePass.p95Ms}ms (baseline 2-pass: p50=${g.yamlDoublePassBaseline.p50Ms}ms)`);
    console.log(`- GitBatchSession (50 blobs):        p50=${g.gitBatchSession50Blobs.p50Ms}ms, spawns=${g.gitBatchSession50Blobs.avgGitSpawns} (baseline individual: p50=${g.gitIndividual50BlobsBaseline.p50Ms}ms, spawns=${g.gitIndividual50BlobsBaseline.avgGitSpawns})`);
    console.log(`- Histogram Diff TS (${g.histogramDiffPureBatch.filePairs} files):      p50=${g.histogramDiffPureBatch.p50Ms}ms, spawns=0, mismatches=${g.histogramDiffPureBatch.parityMismatches} (baseline git --no-index per file: p50=${g.histogramDiffGitNoIndexPerFile.p50Ms}ms)`);
    console.log('');
  }
  if (results.walkthrough) {
    const w = results.walkthrough;
    console.log(`### Walkthrough 2-Lane ESM Worker Suite (${w.guide}, ${(w.guideBytes / (1024 * 1024)).toFixed(2)} MB)`);
    console.log(`- integrated-cold Phase 1:     p50=${w.integratedColdPhase1.p50Ms}ms, p95=${w.integratedColdPhase1.p95Ms}ms, avgSpawns=${w.integratedColdPhase1.avgGitSpawns}`);
    console.log(`- integrated-cold Phase 2:     p50=${w.integratedColdPhase2.p50Ms}ms, p95=${w.integratedColdPhase2.p95Ms}ms, avgSpawns=${w.integratedColdPhase2.avgGitSpawns}`);
    console.log(`- integrated-warm-cache (v1):  p50=${w.integratedWarmCache.p50Ms}ms, p95=${w.integratedWarmCache.p95Ms}ms, avgSpawns=${w.integratedWarmCache.avgGitSpawns}, hits=${w.integratedWarmCache.diskCacheHits}`);
    console.log(`- draft-cold Phase 1:          p50=${w.draftColdPhase1.p50Ms}ms, p95=${w.draftColdPhase1.p95Ms}ms, avgSpawns=${w.draftColdPhase1.avgGitSpawns}`);
    console.log(`- draft-cold Phase 2:          p50=${w.draftColdPhase2.p50Ms}ms, p95=${w.draftColdPhase2.p95Ms}ms, avgSpawns=${w.draftColdPhase2.avgGitSpawns}`);
    console.log('');
  }
}

await main();
