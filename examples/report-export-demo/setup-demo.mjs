#!/usr/bin/env node
/**
 * Reproducible 3-repository + standards demo harness (`report-export`).
 * Creates real Git repositories (`web`, `api`, `worker`, `review-standards`) in a fresh target directory
 * with working HTTP/403 demo scripts wired end-to-end (`web -> api -> worker` with observable job handoff),
 * v1-validated cross-repo guides, squash merge + shifted lines, feature tags, QA setup recipe,
 * and `clones.yaml` for Newview Hub and CLI checks (IDX-03, IDX-13, IDX-14, REL-01, R2-REL-09).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// IDX-14: Resolve module directory via `fileURLToPath` so repository paths containing spaces work reliably!
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const core = await import(pathToFileURL(join(repoRoot, 'packages/core/dist/index.js')).href);
const gitPkg = await import(pathToFileURL(join(repoRoot, 'packages/git/dist/index.js')).href);

const targetDir = resolve(process.argv[2] ?? join(process.cwd(), 'tmp-report-export-demo'));

// REL-01: NEVER recursively delete an existing non-empty destination!
if (existsSync(targetDir)) {
  const existing = readdirSync(targetDir);
  if (existing.length > 0) {
    console.error(
      `Refusing to overwrite non-empty destination "${targetDir}". Remove it manually or pass a fresh empty directory.`,
    );
    process.exit(1);
  }
}
mkdirSync(targetDir, { recursive: true });

// REL-05 / R2-REL-09: Filter ALL `GIT_*` environment variables case-insensitively (crucial on Windows!)
// and use empty templates so ambient caller repos/hooks/templates can NEVER interfere!
function buildIsolatedDemoGitEnv() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!/^GIT_/i.test(key)) {
      env[key] = value;
    }
  }
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
  env.GIT_TEMPLATE_DIR = '';
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_AUTHOR_NAME = 'Demo Author';
  env.GIT_AUTHOR_EMAIL = 'demo@example.invalid';
  env.GIT_COMMITTER_NAME = 'Demo Author';
  env.GIT_COMMITTER_EMAIL = 'demo@example.invalid';
  env.LC_ALL = 'C';
  return env;
}

function git(cwd, args) {
  return execFileSync('git', ['-c', 'core.hooksPath=', '-c', 'commit.gpgSign=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: buildIsolatedDemoGitEnv(),
  }).trim();
}

function write(dir, rel, content) {
  const full = join(dir, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

const dirs = {
  standards: join(targetDir, 'review-standards'),
  web: join(targetDir, 'web'),
  api: join(targetDir, 'api'),
  worker: join(targetDir, 'worker'),
};

for (const [alias, dir] of Object.entries(dirs)) {
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  write(dir, 'README.md', `# ${alias}\n`);
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', `init ${alias}`]);
}

// 0. review-standards: shared team policy template
write(
  dirs.standards,
  'templates/report-export-v1.yaml',
  core.stringifyCompactYaml({
    schemaVersion: 1,
    id: 'report-export-team',
    version: '1',
    coverage: { severity: { local: 'warning', ci: 'error' }, allowRepositoryOverride: true },
  }),
);
git(dirs.standards, ['add', '.']);
git(dirs.standards, ['commit', '-m', 'add shared team review template']);

// 1. worker repo: real job queue helper with observable jobId & queue-file handoff (IDX-13)
write(
  dirs.worker,
  '.newview/config.yaml',
  core.stringifyCompactYaml({
    schemaVersion: 1,
    project: { id: 'report-export', repositories: { web: {}, api: {}, worker: {} } },
    repository: {
      alias: 'worker',
      guidesDir: '.newview/reviews',
      commands: {
        'check-worker': {
          run: 'node -e "import(\'./src/queue.mjs\').then(m => { const j = m.enqueueExport({ role: \'admin\' }); console.log(JSON.stringify(j)); if (j.auditScope !== \'authorized-only\') process.exit(1); })"',
        },
      },
    },
  }),
);
write(
  dirs.worker,
  'src/queue.mjs',
  [
    'import { appendFileSync, existsSync, readFileSync } from "node:fs";',
    'let seq = 0;',
    'export function enqueueExport(job, queueFile = process.env.EXPORT_QUEUE_FILE) {',
    '  const record = { jobId: `exp-${++seq}`, queued: true, format: "csv", role: job.role };',
    '  if (queueFile) appendFileSync(queueFile, JSON.stringify(record) + "\\n", "utf8");',
    '  return record;',
    '}',
    'export function readQueuedJobs(queueFile = process.env.EXPORT_QUEUE_FILE) {',
    '  if (!queueFile || !existsSync(queueFile)) return [];',
    '  return readFileSync(queueFile, "utf8").trim().split(/\\r?\\n/).filter(Boolean).map(l => JSON.parse(l));',
    '}',
    '',
  ].join('\n'),
);
git(dirs.worker, ['add', '.']);
git(dirs.worker, ['commit', '-m', 'worker base']);
const workerBase = gitPkg.resolveCommit(dirs.worker, 'HEAD');

git(dirs.worker, ['checkout', '-b', 'feat/export-audit-id']);
write(
  dirs.worker,
  'src/queue.mjs',
  [
    'import { appendFileSync, existsSync, readFileSync } from "node:fs";',
    'let seq = 0;',
    'export function enqueueExport(job, queueFile = process.env.EXPORT_QUEUE_FILE) {',
    '  const record = { jobId: `exp-${++seq}`, queued: true, format: "csv", role: job.role, auditScope: "authorized-only" };',
    '  if (queueFile) appendFileSync(queueFile, JSON.stringify(record) + "\\n", "utf8");',
    '  return record;',
    '}',
    'export function readQueuedJobs(queueFile = process.env.EXPORT_QUEUE_FILE) {',
    '  if (!queueFile || !existsSync(queueFile)) return [];',
    '  return readFileSync(queueFile, "utf8").trim().split(/\\r?\\n/).filter(Boolean).map(l => JSON.parse(l));',
    '}',
    '',
  ].join('\n'),
);
git(dirs.worker, ['add', 'src/queue.mjs']);
git(dirs.worker, ['commit', '-m', 'tag queued export jobs with audit scope']);
const bWorker = gitPkg.selectFromGit({ cwd: dirs.worker, repo: 'worker', revision: workerBase, side: 'before', path: 'src/queue.mjs', firstLine: 4, lastLine: 4 });
const aWorker = gitPkg.selectFromGit({ cwd: dirs.worker, repo: 'worker', revision: 'HEAD', side: 'after', path: 'src/queue.mjs', firstLine: 4, lastLine: 4 });
const workerGuideYaml = core.stringifyCompactYaml({
  schemaVersion: 1,
  id: 'worker-export-job',
  changeId: 'report-export',
  repo: 'worker',
  title: 'Record authorized audit scope when queuing CSV export jobs',
  purpose: 'Tag background export jobs handed off by the API with an observable jobId and authorized-only audit scope.',
  comparison: { base: workerBase },
  tags: ['report-export', 'worker'],
  coordination: {
    origin: { repo: 'web', guide: 'web-export-ui' },
  },
  entry: 'enqueue',
  flows: [{ id: 'enqueue-export', title: 'Queue authorized export job', steps: ['enqueue'] }],
  refs: {
    jobTag: {
      path: 'src/queue.mjs',
      symbol: { kind: 'function', name: 'enqueueExport' },
      before: { blob: bWorker.selection.blob, lines: [4, 4], anchor: bWorker.selection.anchor },
      after: { blob: aWorker.selection.blob, lines: [4, 4], anchor: aWorker.selection.anchor },
    },
  },
  steps: [
    {
      id: 'enqueue',
      title: 'Attach auditScope to queued CSV jobs',
      body: 'Authorized requests handed off from api/src/server.mjs call enqueueExport to record jobId and auditScope.',
      refs: ['jobTag'],
    },
  ],
});
core.loadV1('guide', workerGuideYaml);
write(dirs.worker, '.newview/reviews/worker-export-job.newview.yaml', workerGuideYaml);
git(dirs.worker, ['add', '.']);
git(dirs.worker, ['commit', '-m', 'add worker guide']);

// 2. api repo: REAL Node HTTP server returning 403 for viewers and handing off admin requests to worker/src/queue.mjs (IDX-13!)
write(
  dirs.api,
  '.newview/config.yaml',
  core.stringifyCompactYaml({
    schemaVersion: 1,
    project: { id: 'report-export', repositories: { web: {}, api: {}, worker: {} } },
    repository: {
      alias: 'api',
      guidesDir: '.newview/reviews',
      commands: {
        'check-qa-env': { run: 'node -e "console.log(\'QA env ok\')"' },
        'start-api': { run: 'node src/server.mjs' },
        'verify-viewer-403': { run: 'node src/smoke-check.mjs' },
      },
      services: { 'api-server': { startCommand: 'start-api' } },
    },
  }),
);
write(
  dirs.api,
  '.newview/setup/qa-services.setup.yaml',
  core.stringifyCompactYaml({
    schemaVersion: 1,
    id: 'qa-services',
    title: 'Report export QA stack',
    groups: [
      {
        id: 'api',
        repo: 'api',
        environment: 'QA',
        actions: [
          { id: 'check-env', command: 'check-qa-env' },
          { id: 'start', service: 'api-server', needs: [{ group: 'api', action: 'check-env' }], ready: { log: 'API ready', timeoutSeconds: 10 } },
          { id: 'verify-403', command: 'verify-viewer-403', needs: [{ group: 'api', action: 'start' }] },
        ],
      },
      {
        id: 'worker',
        repo: 'worker',
        environment: 'QA',
        actions: [{ id: 'check-worker', command: 'check-worker' }],
      },
    ],
  }),
);
write(dirs.api, 'src/permissions.mjs', 'export function canExport(role) {\n  return true;\n}\n');
write(
  dirs.api,
  'src/server.mjs',
  [
    'import http from "node:http";',
    'import { existsSync } from "node:fs";',
    'import { dirname, resolve } from "node:path";',
    'import { fileURLToPath, pathToFileURL } from "node:url";',
    'import { canExport } from "./permissions.mjs";',
    'const here = dirname(fileURLToPath(import.meta.url));',
    'const workerQueuePath = resolve(process.env.WORKER_QUEUE_PATH ?? resolve(here, "../../worker/src/queue.mjs"));',
    'const workerMod = existsSync(workerQueuePath) ? await import(pathToFileURL(workerQueuePath).href) : null;',
    'const requestedPort = process.env.EXPORT_API_PORT !== undefined ? Number(process.env.EXPORT_API_PORT) : 4101;',
    'const server = http.createServer((req, res) => {',
    '  const url = new URL(req.url ?? "/", "http://127.0.0.1");',
    '  if (url.pathname === "/export") {',
    '    const role = String(req.headers["x-user-role"] ?? url.searchParams.get("role") ?? "viewer");',
    '    if (!canExport(role)) {',
    '      res.writeHead(403, { "Content-Type": "application/json" });',
    '      res.end(JSON.stringify({ error: "forbidden", role }));',
    '      return;',
    '    }',
    '    if (!workerMod?.enqueueExport) {',
    '      res.writeHead(503, { "Content-Type": "application/json" });',
    '      res.end(JSON.stringify({ error: "worker_unavailable" }));',
    '      return;',
    '    }',
    '    const job = workerMod.enqueueExport({ role }, process.env.EXPORT_QUEUE_FILE);',
    '    res.writeHead(200, { "Content-Type": "application/json" });',
    '    res.end(JSON.stringify(job));',
    '    return;',
    '  }',
    '  res.writeHead(404);',
    '  res.end("not found");',
    '});',
    'server.listen(requestedPort, "127.0.0.1", () => {',
    '  const addr = server.address();',
    '  const boundPort = typeof addr === "object" && addr ? addr.port : requestedPort;',
    '  console.log(`API ready on http://127.0.0.1:${boundPort}`);',
    '});',
    '',
  ].join('\n'),
);
write(
  dirs.api,
  'src/smoke-check.mjs',
  [
    'import { existsSync, readFileSync } from "node:fs";',
    'const port = Number(process.env.EXPORT_API_PORT ?? 4101);',
    'const denied = await fetch(`http://127.0.0.1:${port}/export?role=viewer`);',
    'const allowed = await fetch(`http://127.0.0.1:${port}/export?role=admin`);',
    'const allowedJson = await allowed.json();',
    'const queueFile = process.env.EXPORT_QUEUE_FILE;',
    'let workerRecorded = false;',
    'if (queueFile && existsSync(queueFile)) {',
    '  const jobs = readFileSync(queueFile, "utf8").trim().split(/\\r?\\n/).filter(Boolean).map(l => JSON.parse(l));',
    '  workerRecorded = jobs.some(j => j.jobId === allowedJson.jobId && j.auditScope === "authorized-only");',
    '}',
    'console.log(JSON.stringify({ viewerStatus: denied.status, adminStatus: allowed.status, jobId: allowedJson.jobId, auditScope: allowedJson.auditScope, workerRecorded }));',
    'if (denied.status !== 403 || allowed.status !== 200 || !allowedJson.jobId || allowedJson.auditScope !== "authorized-only") process.exit(1);',
    'if (queueFile && !workerRecorded) process.exit(1);',
    '',
  ].join('\n'),
);
git(dirs.api, ['add', '.']);
git(dirs.api, ['commit', '-m', 'api base']);
const apiBase = gitPkg.resolveCommit(dirs.api, 'HEAD');

git(dirs.api, ['checkout', '-b', 'feat/export-permission']);
write(dirs.api, 'src/permissions.mjs', 'export function canExport(role) {\n  return role === "admin" || role === "analyst";\n}\n');
git(dirs.api, ['add', 'src/permissions.mjs']);
git(dirs.api, ['commit', '-m', 'enforce export permission']);

const bApi = gitPkg.selectFromGit({ cwd: dirs.api, repo: 'api', revision: apiBase, side: 'before', path: 'src/permissions.mjs', firstLine: 2, lastLine: 2 });
const aApi = gitPkg.selectFromGit({ cwd: dirs.api, repo: 'api', revision: 'HEAD', side: 'after', path: 'src/permissions.mjs', firstLine: 2, lastLine: 2 });
const apiGuideYaml = core.stringifyCompactYaml({
  schemaVersion: 1,
  id: 'api-export-permission',
  changeId: 'report-export',
  repo: 'api',
  title: 'Restrict CSV export to admins and analysts',
  purpose: 'Prevent viewer accounts from triggering report exports and return HTTP 403 before worker handoff.',
  comparison: { base: apiBase },
  tags: ['report-export', 'permissions'],
  coordination: {
    origin: { repo: 'web', guide: 'web-export-ui' },
  },
  entry: 'authorize',
  flows: [{ id: 'authorize-export', title: 'Authorize export', steps: ['authorize'] }],
  refs: {
    guard: {
      path: 'src/permissions.mjs',
      symbol: { kind: 'function', name: 'canExport' },
      before: { blob: bApi.selection.blob, lines: [2, 2], anchor: bApi.selection.anchor },
      after: { blob: aApi.selection.blob, lines: [2, 2], anchor: aApi.selection.anchor },
    },
  },
  steps: [
    {
      id: 'authorize',
      title: 'Enforce role check in canExport',
      body: 'Allows only admin and analyst roles; viewers receive HTTP 403 and authorized admins hand off a job to worker/src/queue.mjs.',
      refs: ['guard'],
    },
  ],
  decisions: [
    {
      id: 'deny-viewers',
      title: 'Deny viewer role export requests with HTTP 403',
      reason: 'Exports contain billing PII not scoped for read-only viewer seats.',
      steps: ['authorize'],
    },
  ],
});
core.loadV1('guide', apiGuideYaml);
write(dirs.api, '.newview/reviews/api-export-permission.newview.yaml', apiGuideYaml);
git(dirs.api, ['add', '.']);
git(dirs.api, ['commit', '-m', 'add api guide']);

// Squash merge api PR onto main, delete branch, then shift guarded line down 3 lines
git(dirs.api, ['checkout', 'main']);
git(dirs.api, ['merge', '--squash', 'feat/export-permission']);
git(dirs.api, ['commit', '-m', 'feat: enforce export permission (#101)']);
git(dirs.api, ['branch', '-D', 'feat/export-permission']);
write(
  dirs.api,
  'src/permissions.mjs',
  '// Header 1\n// Header 2\n// Header 3\nexport function canExport(role) {\n  return role === "admin" || role === "analyst";\n}\n',
);
git(dirs.api, ['add', 'src/permissions.mjs']);
git(dirs.api, ['commit', '-m', 'docs: add header comment']);

// 3. web origin repo with real HTTP fetch trigger & 100% v1-valid origin guide (IDX-03, IDX-13)
write(
  dirs.web,
  '.newview/config.yaml',
  core.stringifyCompactYaml({
    schemaVersion: 1,
    project: { id: 'report-export', repositories: { web: {}, api: {}, worker: {} } },
    repository: { alias: 'web', guidesDir: '.newview/reviews' },
  }),
);
write(
  dirs.web,
  'src/exportClient.mjs',
  'export async function triggerExport(apiUrl, role) {\n  const res = await fetch(`${apiUrl}/export?role=${encodeURIComponent(role)}`);\n  return { ok: res.ok, status: res.status };\n}\n',
);
git(dirs.web, ['add', '.']);
git(dirs.web, ['commit', '-m', 'web base']);
const webBase = gitPkg.resolveCommit(dirs.web, 'HEAD');

git(dirs.web, ['checkout', '-b', 'feat/export-button']);
write(
  dirs.web,
  'src/exportClient.mjs',
  'export async function triggerExport(apiUrl, role) {\n  const res = await fetch(`${apiUrl}/export?role=${encodeURIComponent(role)}`);\n  const payload = await res.json().catch(() => ({}));\n  return { ok: res.ok, status: res.status, denied: res.status === 403, jobId: payload.jobId, auditScope: payload.auditScope };\n}\n',
);
git(dirs.web, ['add', 'src/exportClient.mjs']);
git(dirs.web, ['commit', '-m', 'surface HTTP 403 denial and worker jobId in export client']);

const bWeb = gitPkg.selectFromGit({ cwd: dirs.web, repo: 'web', revision: webBase, side: 'before', path: 'src/exportClient.mjs', firstLine: 3, lastLine: 3 });
const aWeb = gitPkg.selectFromGit({ cwd: dirs.web, repo: 'web', revision: 'HEAD', side: 'after', path: 'src/exportClient.mjs', firstLine: 3, lastLine: 4 });
const webGuideObj = {
  schemaVersion: 1,
  id: 'web-export-ui',
  changeId: 'report-export',
  repo: 'web',
  title: 'Report export UI -> API -> Worker flow',
  purpose: 'Walk through the export trigger in web, HTTP 403 role enforcement in api, and observable jobId/audit tagging in worker.',
  comparison: { base: webBase },
  tags: ['report-export'],
  coordination: {
    origin: { repo: 'web', guide: 'web-export-ui' },
    participants: [
      { repo: 'api', guide: 'api-export-permission' },
      { repo: 'worker', guide: 'worker-export-job' },
    ],
    dependencies: [
      {
        participant: { repo: 'web', guide: 'web-export-ui' },
        dependsOn: { repo: 'api', guide: 'api-export-permission' },
        reason: 'API must enforce HTTP 403 before web surfaces the denial state.',
      },
    ],
    recommendedMergeOrder: [
      { repo: 'worker', guide: 'worker-export-job' },
      { repo: 'api', guide: 'api-export-permission' },
      { repo: 'web', guide: 'web-export-ui' },
    ],
  },
  entry: { repo: 'web', guide: 'web-export-ui', flow: 'ui-trigger' },
  flows: [
    {
      id: 'end-to-end',
      title: 'End-to-end report export',
      sequence: [
        { repo: 'web', guide: 'web-export-ui', flow: 'ui-trigger' },
        { repo: 'api', guide: 'api-export-permission', flow: 'authorize-export' },
        { repo: 'worker', guide: 'worker-export-job', flow: 'enqueue-export' },
      ],
    },
    { id: 'ui-trigger', title: 'Web trigger', steps: ['trigger'] },
  ],
  refs: {
    client: {
      path: 'src/exportClient.mjs',
      symbol: { kind: 'function', name: 'triggerExport' },
      before: { blob: bWeb.selection.blob, lines: [3, 3], anchor: bWeb.selection.anchor },
      after: { blob: aWeb.selection.blob, lines: [3, 4], anchor: aWeb.selection.anchor },
    },
  },
  steps: [
    {
      id: 'trigger',
      title: 'Detect HTTP 403 denial and worker jobId in triggerExport',
      body: 'Calls the API export endpoint, flags denied: true on HTTP 403, and surfaces the worker jobId and auditScope on HTTP 200.',
      refs: ['client'],
    },
  ],
  scenarios: [
    {
      id: 'viewer',
      title: 'Viewer account is denied CSV export',
      entryStep: 'trigger',
      expected: 'Viewer receives HTTP 403 and denied: true.',
    },
  ],
  tryLocally: [
    {
      id: 'qa-export',
      scenario: 'viewer',
      setup: { template: { repo: 'api', path: '.newview/setup/qa-services.setup.yaml' }, select: ['api', 'worker'] },
      expected: 'API starts on localhost, rejects viewer with HTTP 403, allows admin with HTTP 200, and hands off a worker job with jobId and auditScope.',
    },
  ],
};
const webGuideYaml = core.stringifyCompactYaml(webGuideObj);
const validatedWebGuide = core.loadV1('guide', webGuideYaml);
write(dirs.web, '.newview/reviews/web-export-ui.newview.yaml', webGuideYaml);
git(dirs.web, ['add', '.']);
git(dirs.web, ['commit', '-m', 'add web guide']);

// Write private clones.yaml for the demo workspace
const clonesFile = join(targetDir, 'clones.yaml');
gitPkg.saveCloneMapping('report-export', 'web', dirs.web, clonesFile);
gitPkg.saveCloneMapping('report-export', 'api', dirs.api, clonesFile);
gitPkg.saveCloneMapping('report-export', 'worker', dirs.worker, clonesFile);

// IDX-03: Self-verify cross-repo sequence traversal `web -> api -> worker` before reporting success!
const verifiedSeq = gitPkg.resolveMultiRepoFlowSequence({
  originCwd: dirs.web,
  originCommit: gitPkg.resolveCommit(dirs.web, 'HEAD'),
  originGuide: validatedWebGuide,
  config: core.loadV1('config', Buffer.from(core.stringifyCompactYaml({
    schemaVersion: 1,
    project: { id: 'report-export', repositories: { web: {}, api: {}, worker: {} } },
    repository: { alias: 'web', guidesDir: '.newview/reviews' },
  }))),
  clonesPath: clonesFile,
});
const seqOrder = verifiedSeq.flows[0]?.steps.map(s => `${s.repo}/${s.stepId}`) ?? [];
if (seqOrder.join(' -> ') !== 'web/trigger -> api/authorize -> worker/enqueue') {
  throw new Error(`Demo self-check failed: expected web/trigger -> api/authorize -> worker/enqueue, got ${seqOrder.join(' -> ')}`);
}

console.log(`Created report-export demo workspace at: ${targetDir}`);
console.log(`Verified cross-repo flow: ${seqOrder.join(' -> ')}`);
console.log(`Clones mapping written to: ${clonesFile}`);
console.log(`Next steps:`);
console.log(`  newview hub --cwd "${dirs.web}"`);
console.log(`  newview check --cwd "${dirs.web}" --env ci --base main --head HEAD --clones "${clonesFile}" --offline`);
