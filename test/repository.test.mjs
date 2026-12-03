import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { documentKinds, loadV1 } from './support/schema.mjs';
import { scanGuideSecrets } from './support/secrets.mjs';
import { validateMarkdownLinks } from '../scripts/check-harness.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const examples = join(root, 'spec/v1/examples');
const read = file => readFileSync(file, 'utf8');
const exampleNames = readdirSync(examples).filter(name => name.endsWith('.yaml'));

function kindOfExample(name) {
  if (name.endsWith('.newview.yaml')) return 'guide';
  if (name.endsWith('.setup.yaml')) return 'setup';
  if (name.endsWith('-config.yaml') || name.endsWith('.config.yaml')) return 'config';
  return basename(name, '.yaml');
}

test('examples collectively cover all six v1 document kinds', () => {
  assert.deepEqual(new Set(exampleNames.map(kindOfExample)), new Set(documentKinds));
});

for (const name of exampleNames) {
  test('published example ' + name, () => {
    const kind = kindOfExample(name);
    const bytes = readFileSync(join(examples, name));
    if (kind === 'guide') assert.deepEqual(scanGuideSecrets(bytes.toString('utf8')), []);
    assert.equal(loadV1(kind, bytes).schemaVersion, 1);
  });
}

function checkPin(configFile, lockFile) {
  const config = loadV1('config', readFileSync(configFile));
  const pin = config.repository.policyLock;
  const raw = readFileSync(lockFile);
  const lock = loadV1('lock', raw);
  const hash = createHash(pin.blob.length === 64 ? 'sha256' : 'sha1')
    .update('blob ' + raw.length + '\0').update(raw).digest('hex');
  assert.equal(hash, pin.blob, 'policy pin must equal the Git blob ID of the exact file bytes');
  assert.equal(lock.repository.alias, config.repository.alias);
  assert.equal(lock.project.id, config.project.id);
  return pin;
}

test('the example policy and guide pins identify the same lock', () => {
  const pin = checkPin(join(examples, 'config.yaml'), join(examples, 'lock.yaml'));
  for (const name of exampleNames.filter(name => kindOfExample(name) === 'guide')) {
    const guide = loadV1('guide', readFileSync(join(examples, name)));
    if (guide.template) assert.deepEqual(guide.template, pin, name);
  }
});

test('Newview itself can load its configured policy with only local files', () => {
  const configFile = join(root, '.newview/config.yaml');
  const config = loadV1('config', readFileSync(configFile));
  assert.equal(config.repository.alias, 'newview');
  checkPin(configFile, join(root, config.repository.policyLock.lock));
});

test('internal documentation links resolve to files and headings', () => {
  const failures = validateMarkdownLinks(root).map(v => `${v.path} -> ${v.href}`);
  assert.deepEqual(failures, []);
});

test('shared Markdown link validator enforces docs/* files and heading anchors once docs/ exists', t => {
  const dir = mkdtempSync(join(tmpdir(), 'newview-md-links-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  writeFileSync(
    join(dir, 'AGENTS.md'),
    '# Map\n\nSee [Overview](docs/README.md#getting-started) and [Missing](docs/missing.md).\n',
    'utf8',
  );
  // Before `docs/` exists, pre-merge grace skips `docs/*` links cleanly:
  assert.deepEqual(validateMarkdownLinks(dir), []);

  // Once `docs/` exists, missing files and wrong heading slugs are strictly rejected:
  mkdirSync(join(dir, 'docs'), { recursive: true });
  writeFileSync(join(dir, 'docs', 'README.md'), '# Documentation\n\n## Actual Heading\n', 'utf8');
  const violations = validateMarkdownLinks(dir);
  assert.equal(violations.length, 2);
  assert.deepEqual(
    violations.map(v => v.code).sort(),
    ['docs.broken-heading-link', 'docs.broken-link'],
  );

  // Fixing both links passes cleanly:
  writeFileSync(join(dir, 'docs', 'missing.md'), '# Present\n', 'utf8');
  writeFileSync(
    join(dir, 'AGENTS.md'),
    '# Map\n\nSee [Overview](docs/README.md#actual-heading) and [Present](docs/missing.md).\n',
    'utf8',
  );
  assert.deepEqual(validateMarkdownLinks(dir), []);
});

test('bootstrap reports a credential by file and line even inside a YAML comment', t => {
  const dir = mkdtempSync(join(tmpdir(), 'newview-guide-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'sample.newview.yaml');
  const synthetic = 'ghp_' + 'X'.repeat(36);
  writeFileSync(path, '# ' + synthetic + '\n' + read(join(examples, 'compact.newview.yaml')));
  const result = spawnSync(process.execPath, [join(root, 'scripts/verify-files.mjs'), 'guide', path], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /sample\.newview\.yaml:1:\d+ secret\.detected/);
  assert.ok(!(result.stdout + result.stderr).includes(synthetic));
});

test('bootstrap identifies an unknown edition before applying v1 and reports verified failures separately', t => {
  const dir = mkdtempSync(join(tmpdir(), 'newview-edition-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const future = join(dir, 'future.yaml');
  const invalid = join(dir, 'invalid.yaml');
  writeFileSync(future, 'schemaVersion: 2\nfuture: &opaque [1, 2]\n');
  writeFileSync(invalid, 'schemaVersion: 1\n');
  const run = (...paths) => spawnSync(process.execPath,
    [join(root, 'scripts/verify-files.mjs'), 'guide', ...paths], { encoding: 'utf8' });
  const unsupported = run(future);
  assert.equal(unsupported.status, 2);
  assert.match(unsupported.stderr, /upgrade required/i);
  assert.equal(run(invalid, future).status, 1);
  assert.equal(run(future, invalid).status, 1);
});

test('all complete schemaVersion: 1 YAML examples across docs/**/*.md conform to v1 schemas', async () => {
  const { default: Ajv2020 } = await import('ajv/dist/2020.js');
  const { parse: parseYaml } = await import('yaml');
  const ajv = new Ajv2020({ strict: true, allErrors: true, ownProperties: true });
  const wbValidate = ajv.compile(JSON.parse(read(join(root, 'spec/v1/hub/workbench.schema.json'))));

  function walkMd(dir) {
    const out = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walkMd(p));
      else if (entry.name.endsWith('.md')) out.push(p);
    }
    return out;
  }

  let checkedCount = 0;
  for (const mdFile of walkMd(join(root, 'docs'))) {
    const txt = read(mdFile);
    let idx = 0;
    for (const m of txt.matchAll(/```yaml\n([\s\S]*?)```/g)) {
      idx++;
      const y = m[1];
      if (!y.includes('schemaVersion: 1')) continue;
      checkedCount++;
      if (y.includes('actions:') && y.includes('title:') && !y.includes('groups:') && !y.includes('steps:')) {
        const parsed = parseYaml(y);
        assert.equal(wbValidate(parsed), true, `${mdFile}#${idx} workbench YAML failed: ${JSON.stringify(wbValidate.errors)}`);
        continue;
      }
      const kind = y.includes('clones:')
        ? 'clones'
        : y.includes('steps:') && y.includes('purpose:')
          ? 'guide'
          : y.includes('groups:')
            ? 'setup'
            : y.includes('materializedFrom:')
              ? 'lock'
              : y.includes('repository:')
                ? 'config'
                : 'template';
      if (kind === 'guide') assert.deepEqual(scanGuideSecrets(y), [], `${mdFile}#${idx} secret check`);
      assert.equal(loadV1(kind, y).schemaVersion, 1, `${mdFile}#${idx} (${kind})`);
    }
  }
  assert.ok(checkedCount >= 10, `Expected at least 10 complete YAML examples in docs/, checked ${checkedCount}`);
});
