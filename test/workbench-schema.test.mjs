import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import Ajv2020 from 'ajv/dist/2020.js';
import { parse } from 'yaml';
import { documentKinds } from './support/schema.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const schemaPath = join(root, 'spec/v1/hub/workbench.schema.json');
const workbenchYamlPath = join(root, '.newview/workbench.yaml');

function compileWorkbenchValidator() {
  const ajv = new Ajv2020({ strict: true, allErrors: true, ownProperties: true });
  const schema = JSON.parse(readFileSync(schemaPath, 'utf8'));
  assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  assert.equal(schema.$id, 'urn:newview:schema:v1:hub:workbench');
  return ajv.compile(schema);
}

test('workbench companion schema stays outside the six frozen v1 documentKinds', () => {
  assert.deepEqual(documentKinds, ['guide', 'config', 'clones', 'template', 'lock', 'setup']);
  assert.equal(documentKinds.includes('workbench'), false);
});

test('repository .newview/workbench.yaml conforms to workbench.schema.json and contributor standards', () => {
  const validate = compileWorkbenchValidator();
  const doc = parse(readFileSync(workbenchYamlPath, 'utf8'));
  assert.equal(validate(doc), true, JSON.stringify(validate.errors));
  assert.equal(doc.schemaVersion, 1);

  const labels = doc.actions.map(action => action.label);
  assert.deepEqual(labels, [
    'Run Full Verify',
    'Run Test Suite',
    'Build & Pack Local CLI',
    'Install Local CLI',
    'Verify Hub Bundle',
  ]);

  const actionIds = new Set(doc.actions.map(action => action.id));
  assert.equal(actionIds.size, doc.actions.length, 'action IDs must be unique');
  for (const label of labels) {
    assert.doesNotMatch(label, /Phase 4A/i, 'workbench must not retain legacy milestone labels');
  }
});

test('workbench.schema.json accepts valid artifact-file, enum, and minimal configurations', () => {
  const validate = compileWorkbenchValidator();

  const minimal = {
    schemaVersion: 1,
    actions: [{ id: 'lint', run: 'npm run lint' }],
  };
  assert.equal(validate(minimal), true, JSON.stringify(validate.errors));

  const full = {
    schemaVersion: 1,
    title: 'Service Workbench',
    actions: [
      {
        id: 'deploy.preview_1',
        label: 'Deploy Preview Artifact',
        description: 'Deploys a packaged artifact to the preview target.',
        group: 'Packaging',
        run: 'node scripts/deploy-preview.mjs',
        cwd: 'packages/cli',
        allowAutoRestart: false,
        refreshArtifactsAfter: true,
        params: [
          {
            id: 'artifactName',
            label: 'Artifact (.newview-packs)',
            kind: 'artifact-file',
            dir: '.newview-packs/releases',
            glob: 'app-*.tgz',
            pattern: '^app-[0-9]+\\.tgz$',
            required: true,
          },
          {
            id: 'targetEnv',
            label: 'Target environment',
            kind: 'enum',
            options: ['staging', 'qa'],
            required: false,
          },
        ],
      },
    ],
  };
  assert.equal(validate(full), true, JSON.stringify(validate.errors));
});

test('workbench.schema.json rejects invalid versions, unsafe paths, shell param interpolation, and malformed params', () => {
  const validate = compileWorkbenchValidator();

  const invalidCases = [
    {
      name: 'unsupported schemaVersion',
      doc: { schemaVersion: 2, actions: [] },
    },
    {
      name: 'unknown root property',
      doc: { schemaVersion: 1, actions: [], extra: true },
    },
    {
      name: 'invalid uppercase action id',
      doc: { schemaVersion: 1, actions: [{ id: 'BadId', run: 'npm test' }] },
    },
    {
      name: 'shell interpolation of NEWVIEW_ACTION_PARAM_* ($VAR)',
      doc: {
        schemaVersion: 1,
        actions: [{ id: 'bad-sh', run: 'node scripts/run.mjs $NEWVIEW_ACTION_PARAM_FILE' }],
      },
    },
    {
      name: 'shell interpolation of NEWVIEW_ACTION_PARAM_* (${VAR})',
      doc: {
        schemaVersion: 1,
        actions: [{ id: 'bad-brace', run: 'node scripts/run.mjs ${NEWVIEW_ACTION_PARAM_FILE}' }],
      },
    },
    {
      name: 'shell interpolation of NEWVIEW_ACTION_PARAM_* (%VAR% Windows)',
      doc: {
        schemaVersion: 1,
        actions: [{ id: 'bad-cmd', run: 'node scripts/run.mjs %NEWVIEW_ACTION_PARAM_FILE%' }],
      },
    },
    {
      name: 'parent traversal in cwd',
      doc: {
        schemaVersion: 1,
        actions: [{ id: 'escape-cwd', run: 'npm test', cwd: '../outside' }],
      },
    },
    {
      name: '.git directory access in artifact-file dir',
      doc: {
        schemaVersion: 1,
        actions: [
          {
            id: 'git-dir',
            run: 'node scripts/read.mjs',
            params: [{ id: 'p', kind: 'artifact-file', dir: '.git/objects' }],
          },
        ],
      },
    },
    {
      name: 'path separator inside artifact-file glob',
      doc: {
        schemaVersion: 1,
        actions: [
          {
            id: 'bad-glob',
            run: 'node scripts/read.mjs',
            params: [{ id: 'p', kind: 'artifact-file', dir: '.packs', glob: 'sub/*.tgz' }],
          },
        ],
      },
    },
    {
      name: 'enum with empty options',
      doc: {
        schemaVersion: 1,
        actions: [
          {
            id: 'empty-enum',
            run: 'node scripts/read.mjs',
            params: [{ id: 'mode', kind: 'enum', options: [] }],
          },
        ],
      },
    },
    {
      name: 'control character in run command',
      doc: {
        schemaVersion: 1,
        actions: [{ id: 'ctrl-char', run: 'node\u0000scripts/read.mjs' }],
      },
    },
  ];

  for (const { name, doc } of invalidCases) {
    assert.equal(validate(doc), false, `Expected "${name}" to be rejected by workbench.schema.json`);
  }
});
