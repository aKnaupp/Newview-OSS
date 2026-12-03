import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { runCli } from '../packages/cli/dist/index.js';
import { createRegistry, loadV1 } from './support/schema.mjs';

const read = path => readFileSync(new URL('../spec/v1/' + path, import.meta.url), 'utf8');
const registry = createRegistry();
const result = registry.compile(JSON.parse(read('protocol/result.schema.json')));
const queue = registry.compile(JSON.parse(read('protocol/merge-queue.schema.json')));
const guide = loadV1('guide', read('examples/compact.newview.yaml'));
const lock = loadV1('lock', read('examples/lock.yaml'));
const common = { apiVersion: 1, exitCode: 0, status: 'ok', diagnostics: [] };

function matches(validator, value) {
  assert.equal(validator(value), true, registry.errorsText(validator.errors));
}

test('published CLI examples comply with the machine contract', () => {
  const examples = [...read('CLI.md').matchAll(/^```json\r?\n([\s\S]*?)^```/gm)];
  assert.ok(examples.length >= 2);
  for (const example of examples) matches(result, JSON.parse(example[1]));
});

test('all command families expose typed data through the same envelope', () => {
  const scope = { kind: 'commits', base: guide.comparison.base, head: 'f'.repeat(40) };
  const ids = { repo: guide.repo, guide: guide.id };
  const link = { ...ids, step: guide.steps[0].id };
  const { path, symbol, after } = guide.refs.limit;
  const selection = { path, symbol, ...after };
  const dataByCommand = {
    check: { owners: [{ ...ids, state: 'unavailable' }], unexplained: [] },
    init: { configPath: '.newview/config.yaml', projectId: 'demo', alias: ids.repo, guidesDir: '.newview/reviews', mode: 'code', createdFiles: ['.newview/config.yaml'], skippedFiles: [] },
    'policy inspect': { state: 'verified', snapshot: lock },
    'policy verify': { state: 'verified', snapshot: lock },
    'policy lock': { path: '.newview/locks/policy-1.yaml', blob: guide.refs.limit.after.blob },
    'index build': { generations: [{ repo: ids.repo, tip: scope.head, guides: 1 }] },
    'index query': { matches: [{ target: link, basis: 'identity', edges: [] }] },
    diff: { scope, files: [] },
    select: { repo: ids.repo, side: 'after', selection },
    outline: { ...ids, flows: [], steps: [{ id: link.step, title: guide.steps[0].title }] },
    step: { ...ids, step: guide.steps[0], blocks: [{ ...ids, ref: 'limit', status: 'verified' }] },
    context: { tokenizer: 'o200k_base', counts: { yaml: 18, toon: 21 }, fewest: 'yaml', format: 'toon', text: 'title: Retry' },
    version: { version: '0.1.0' },
  };
  const external = { code: 'repo.unavailable', severity: 'warning', message: 'Worker is unavailable.', repo: ids.repo };
  for (const [command, data] of Object.entries(dataByCommand)) {
    const status = command === 'check' ? { status: 'partial', diagnostics: [external] } : {};
    matches(result, { ...common, ...status, command, data });
  }
  assert.equal(result({ ...common, command: 'diff', data: dataByCommand.outline }), false);
});

test('exit codes distinguish partial verification, blocking findings, invalid requests and tool failures', () => {
  const unavailable = { code: 'repo.unavailable', severity: 'warning', message: 'Missing external checkout.', repo: 'api' };
  const error = { code: 'guide.invalid', severity: 'error', message: 'The guide has an invalid field.', path: 'bad.newview.yaml', line: 7 };
  const data = { owners: [{ repo: 'api', state: 'unavailable' }], unexplained: [] };
  const partial = { ...common, command: 'check', status: 'partial', data, diagnostics: [unavailable] };
  matches(result, partial);
  assert.equal(result({ ...partial, diagnostics: [] }), false);
  assert.equal(result({ ...partial, diagnostics: [error, unavailable] }), false);
  const failed = { ...partial, status: 'failed', exitCode: 1, diagnostics: [error, unavailable] };
  matches(result, failed);
  assert.equal(result({ ...failed, exitCode: 0 }), false);
  const invalid = { ...common, command: null, status: 'input-error', exitCode: 2, diagnostics: [error] };
  matches(result, invalid);
  matches(result, { ...invalid, command: 'check', status: 'internal-error', exitCode: 3 });
  assert.equal(result({ ...invalid, data: {} }), false);
  assert.equal(result({ ...failed, diagnostics: [{ ...error, excerpt: 'sensitive source' }] }), false);
  assert.equal(result({ ...partial, data: { ...data, owners: [{ ...data.owners[0], coverage: {} }] } }), false);
});

test('merge-queue inputs identify a nonempty set of PRs using full revisions', () => {
  const member = { repo: 'worker', number: 7, guide: guide.id, base: guide.comparison.base, head: 'f'.repeat(40) };
  matches(queue, { participants: [member, { ...member, number: 8, guide: 'follow-up' }] });
  assert.equal(queue({ participants: [] }), false);
  assert.equal(queue({ participants: [member, member] }), false);
  assert.equal(queue({ participants: [{ ...member, base: 'refs/heads/main' }] }), false);
  assert.equal(queue({ participants: [{ ...member, head: 'a1234' }] }), false);
});

test('top-level --version / -v / -V honors machine contract, R031 subcommand scoping, and VALUE_FLAGS', () => {
  const cliPkg = JSON.parse(readFileSync(new URL('../packages/cli/package.json', import.meta.url), 'utf8'));
  const cliBin = fileURLToPath(new URL('../packages/cli/dist/cli.js', import.meta.url));

  for (const flag of ['--version', '-v', '-V']) {
    const res = runCli([flag]);
    assert.equal(res.command, 'version');
    assert.equal(res.status, 'ok');
    assert.equal(res.exitCode, 0);
    assert.equal(res.data?.version, cliPkg.version);
    matches(result, res);
  }

  // Fast-path binary execution (human + --json)
  const humanSpawn = spawnSync(process.execPath, [cliBin, '--version'], { encoding: 'utf8' });
  assert.equal(humanSpawn.status, 0);
  assert.equal(humanSpawn.stdout.trim(), cliPkg.version);

  const jsonSpawn = spawnSync(process.execPath, [cliBin, '-V', '--json'], { encoding: 'utf8' });
  assert.equal(jsonSpawn.status, 0);
  const parsedJson = JSON.parse(jsonSpawn.stdout);
  assert.equal(parsedJson.command, 'version');
  assert.equal(parsedJson.data?.version, cliPkg.version);
  matches(result, parsedJson);

  // R031: subcommand + -v / --version MUST reject as input-error (exit 2) for that subcommand, never `version`
  for (const flag of ['-v', '-V', '--version']) {
    const subRes = runCli(['check', flag]);
    assert.equal(subRes.command, 'check');
    assert.equal(subRes.status, 'input-error');
    assert.equal(subRes.exitCode, 2);
    matches(result, subRes);

    const subSpawn = spawnSync(process.execPath, [cliBin, 'check', flag, '--json'], { encoding: 'utf8' });
    assert.equal(subSpawn.status, 2);
    const subParsed = JSON.parse(subSpawn.stdout);
    assert.equal(subParsed.command, 'check');
    assert.equal(subParsed.status, 'input-error');
    matches(result, subParsed);
  }

  // VALUE_FLAGS: `newview index query --text -v` treats `-v` as the value for `--text`, not `--version`
  const valRes = runCli(['index', 'query', '--text', '-v', '--bad-flag']);
  assert.equal(valRes.command, 'index query');
  assert.equal(valRes.status, 'input-error');
  assert.equal(valRes.exitCode, 2);
});
