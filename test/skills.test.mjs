import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { fixtureGitEnv } from './support/git-env.mjs';
import { loadV1 } from './support/schema.mjs';
import { syncSkills } from '../scripts/sync-skills.mjs';
import {
  checkAgentMapAndMarkdownLinks,
  checkPackageLayerDag,
  checkSkills,
} from '../scripts/check-harness.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const names = ['newview-author', 'newview-review'];
const allowedFrontmatterKeys = new Set([
  'name',
  'description',
  'license',
  'compatibility',
  'metadata',
  'allowed-tools',
]);

function collectTreeFiles(baseDir, prefix = '') {
  const out = new Map();
  for (const entry of readdirSync(join(baseDir, prefix), { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      for (const [k, v] of collectTreeFiles(baseDir, rel)) out.set(k, v);
    } else if (entry.isFile()) {
      out.set(rel, readFileSync(join(baseDir, rel)));
    }
  }
  return out;
}

test('maintained skills follow the Agent Skills spec and maintain byte-exact mirror parity', () => {
  for (const name of names) {
    const canonicalDir = join(root, 'skills', name);
    const canonicalFiles = collectTreeFiles(canonicalDir);
    assert.ok(canonicalFiles.has('SKILL.md'), `skills/${name}/SKILL.md must exist`);

    for (const [relFile, buf] of canonicalFiles) {
      assert.equal(buf.includes(13), false, `skills/${name}/${relFile} must use LF line endings`);
    }

    const text = canonicalFiles.get('SKILL.md').toString('utf8');
    const match = /^---\n([\s\S]+?)\n---\n([\s\S]+)/.exec(text);
    assert.ok(match, `skills/${name}/SKILL.md frontmatter`);
    const frontmatter = parse(match[1]);
    for (const key of Object.keys(frontmatter)) {
      assert.ok(
        allowedFrontmatterKeys.has(key),
        `Unsupported frontmatter key "${key}" in skills/${name}/SKILL.md`,
      );
    }
    assert.equal(frontmatter.name, name);
    assert.equal(frontmatter.license, 'Apache-2.0');
    assert.ok(frontmatter.description.length > 0 && frontmatter.description.length <= 1024);
    assert.ok(frontmatter.compatibility.length > 0 && frontmatter.compatibility.length <= 500);
    assert.equal(frontmatter.metadata['newview-edition'], '1');
    assert.ok(text.split('\n').length < 500);

    for (const mirrorLocation of ['.agents/skills', '.claude/skills']) {
      const mirrorDir = join(root, mirrorLocation, name);
      const mirrorFiles = collectTreeFiles(mirrorDir);
      assert.deepEqual(
        [...mirrorFiles.keys()],
        [...canonicalFiles.keys()],
        `${mirrorLocation}/${name} file list must match canonical skills/${name}`,
      );
      for (const [relFile, expectedBytes] of canonicalFiles) {
        assert.equal(
          mirrorFiles.get(relFile).equals(expectedBytes),
          true,
          `${mirrorLocation}/${name}/${relFile} must be byte-identical to skills/${name}/${relFile}`,
        );
      }
    }
  }
});

test('all skill Markdown files are 100% self-contained with valid worked guide YAML examples', () => {
  for (const name of names) {
    const skillDir = resolve(root, 'skills', name);
    const files = collectTreeFiles(skillDir);
    for (const [relFile, buf] of files) {
      if (!relFile.endsWith('.md')) continue;
      const mdPath = resolve(skillDir, relFile);
      const raw = buf.toString('utf8');
      assert.doesNotMatch(
        raw,
        /scripts\/verify-files\.mjs/,
        `skills/${name}/${relFile} must not depend on repo-only scripts/verify-files.mjs`,
      );
      const noFences = raw
        .replace(/^\x60{3,}[^\n]*\n[\s\S]*?^\x60{3,}[^\n]*$/gm, '')
        .replace(/`[^`\n]+`/g, '');
      for (const m of noFences.matchAll(/\[[^\]\n]+\]\((<[^>]+>|[^\s)]+)(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\)/g)) {
        const href = m[1].replace(/^<|>$/g, '');
        if (/^[a-z][a-z\d+.-]*:/i.test(href)) continue;
        const [linkPath] = href.split('#').map(decodeURIComponent);
        const dest = linkPath ? resolve(dirname(mdPath), linkPath) : mdPath;
        const relToSkill = relative(skillDir, dest);
        assert.equal(
          relToSkill.startsWith('..') || isAbsolute(relToSkill),
          false,
          `Skill link "${href}" in skills/${name}/${relFile} must stay inside skills/${name}/`,
        );
        assert.equal(existsSync(dest), true, `Skill link target must exist: ${href}`);
      }
    }
  }

  const guideFormat = readFileSync(
    join(root, 'skills/newview-author/references/guide-format.md'),
    'utf8',
  );
  const yamlBlocks = [...guideFormat.matchAll(/^```yaml[^\n]*\n([\s\S]*?)^```[ \t]*$/gm)];
  assert.ok(yamlBlocks.length >= 1, 'Expected worked YAML example(s) in guide-format.md');
  for (const block of yamlBlocks) {
    const doc = loadV1('guide', block[1]);
    assert.equal(doc.schemaVersion, 1);
  }
});

test('sync-skills.mjs normalizes CRLF to LF, prunes stale mirror files, and syncs cli skills when dist exists', t => {
  const dir = mkdtempSync(join(tmpdir(), 'newview-sync-skills-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  cpSync(join(root, 'skills'), join(dir, 'skills'), { recursive: true });
  // Inject CRLF into canonical SKILL.md and stale files in mirrors
  const authorSkillPath = join(dir, 'skills/newview-author/SKILL.md');
  const lfContent = readFileSync(authorSkillPath, 'utf8');
  writeFileSync(authorSkillPath, lfContent.replace(/\n/g, '\r\n'), 'utf8');

  mkdirSync(join(dir, '.agents/skills/newview-author'), { recursive: true });
  writeFileSync(join(dir, '.agents/skills/newview-author/STALE.md'), 'stale\r\n', 'utf8');
  mkdirSync(join(dir, '.claude/skills/obsolete-skill'), { recursive: true });
  writeFileSync(join(dir, '.claude/skills/obsolete-skill/SKILL.md'), 'old\n', 'utf8');
  mkdirSync(join(dir, 'packages/cli/dist'), { recursive: true });

  const res = syncSkills({ rootDir: dir });
  assert.deepEqual(res.skills, ['newview-author', 'newview-review']);
  assert.deepEqual(res.targets, ['.agents/skills', '.claude/skills', 'packages/cli/skills']);
  assert.ok(res.pruned >= 2);
  assert.equal(existsSync(join(dir, '.agents/skills/newview-author/STALE.md')), false);
  assert.equal(existsSync(join(dir, '.claude/skills/obsolete-skill')), false);
  assert.equal(readFileSync(authorSkillPath).includes(13), false);
  assert.equal(
    readFileSync(join(dir, 'packages/cli/skills/newview-author/SKILL.md')).equals(
      readFileSync(authorSkillPath),
    ),
    true,
  );
});

test('the author helper emits anchors for exact Git bytes, preserves GIT_OBJECT_DIRECTORY, and enforces 16 MiB cap', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'newview-anchor-test-'));
  const tempObjDir = mkdtempSync(join(tmpdir(), 'newview-anchor-tmpobj-'));
  t.after(() => {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(tempObjDir, { recursive: true, force: true });
  });

  const env = fixtureGitEnv();
  execFileSync('git', ['init', '--quiet', '--template=', cwd], { env });
  const store = (bytes, customEnv = env) =>
    execFileSync('git', ['hash-object', '-w', '--stdin'], {
      input: bytes,
      cwd,
      env: customEnv,
      encoding: 'utf8',
    }).trim();

  const script = join(root, 'skills/newview-author/scripts/anchor.mjs');
  const select = (oid, first, last, customEnv = env) =>
    spawnSync(process.execPath, [script, oid, String(first), String(last)], {
      cwd,
      env: customEnv,
      encoding: 'utf8',
    });
  const digest = lines =>
    'sha256:' +
    createHash('sha256')
      .update(JSON.stringify(['newview', 1, 'lines-v1', lines]), 'utf8')
      .digest('hex');

  const lines = ['\uFEFFone\r\n', 'two\r\n', 'three'];
  const oid = store(Buffer.from(lines.join('')));
  const result = (first, last, customEnv = env) => {
    const run = select(oid, first, last, customEnv);
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout);
  };

  assert.deepEqual(result(1, 3), {
    algorithm: 'lines-v1',
    digest: digest(lines),
    atStart: true,
    atEnd: true,
  });
  assert.deepEqual(result(2, 2), {
    algorithm: 'lines-v1',
    digest: digest([lines[1]]),
    before: [digest([lines[0]])],
    after: [digest([lines[2]])],
  });
  assert.deepEqual(result(3, 3).before, [digest([lines[1]]), digest([lines[0]])]);

  for (const [object, first, last] of [
    [oid, 0, 1],
    [oid, 2, 1],
    [oid, 3, 4],
    [store(Buffer.alloc(0)), 1, 1],
    [store(Buffer.from([0])), 1, 1],
    [store(Buffer.from([0xc0])), 1, 1],
  ]) {
    assert.notEqual(select(object, first, last).status, 0);
  }

  // Regression: uncommitted draft blob stored ONLY in temporary GIT_OBJECT_DIRECTORY
  const realObjectsDir = resolve(cwd, '.git', 'objects');
  const draftEnv = {
    ...env,
    GIT_OBJECT_DIRECTORY: tempObjDir,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: realObjectsDir,
  };
  const draftLines = ['export const draftOnly = true;\n', 'export const count = 3;\n'];
  const draftOid = store(Buffer.from(draftLines.join(''), 'utf8'), draftEnv);

  // Confirm the draft blob does NOT exist in `.git/objects` without GIT_OBJECT_DIRECTORY
  const withoutTempObj = select(draftOid, 1, 2, env);
  assert.notEqual(withoutTempObj.status, 0);

  // With GIT_OBJECT_DIRECTORY (+ unsafe GIT_DIR poison that must still be scrubbed), anchor.mjs succeeds!
  const withTempObj = select(draftOid, 1, 2, {
    ...draftEnv,
    GIT_DIR: join(tmpdir(), 'nonexistent-poisoned-git-dir'),
  });
  assert.equal(withTempObj.status, 0, withTempObj.stderr);
  assert.deepEqual(JSON.parse(withTempObj.stdout), {
    algorithm: 'lines-v1',
    digest: digest(draftLines),
    atStart: true,
    atEnd: true,
  });

  // Regression: > 16 MiB blob is rejected cleanly
  const oversizedBytes = Buffer.alloc(16 * 1024 * 1024 + 1, 0x61); // 'a' repeated > 16 MiB
  const oversizedOid = store(oversizedBytes, draftEnv);
  const oversizedRun = select(oversizedOid, 1, 1, draftEnv);
  assert.notEqual(oversizedRun.status, 0);
  assert.match(oversizedRun.stderr, /16 MiB/i);
});

test('check-harness.mjs passes on repository root and catches synthetic architecture/skill/doc violations', async t => {
  const cliRun = spawnSync(process.execPath, [join(root, 'scripts/check-harness.mjs')], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.equal(cliRun.status, 0, cliRun.stderr);
  assert.match(cliRun.stdout, /Harness check passed/);

  // Build a compact synthetic workspace in tmpdir to verify every failure class and remediation
  const fake = mkdtempSync(join(tmpdir(), 'newview-harness-neg-'));
  t.after(() => rmSync(fake, { recursive: true, force: true }));

  mkdirSync(join(fake, 'packages/core/src'), { recursive: true });
  writeFileSync(
    join(fake, 'packages/core/package.json'),
    JSON.stringify({ name: '@newview/core', dependencies: {} }),
  );
  writeFileSync(join(fake, 'packages/core/src/index.ts'), 'export const ok = 1;\n');

  mkdirSync(join(fake, 'packages/engine/src'), { recursive: true });
  writeFileSync(
    join(fake, 'packages/engine/package.json'),
    JSON.stringify({ name: '@newview/engine', dependencies: { '@newview/github': '0.1.0' } }),
  );
  writeFileSync(
    join(fake, 'packages/engine/src/index.ts'),
    "import { x } from '@newview/github';\nexport { x };\n",
  );

  mkdirSync(join(fake, 'packages/ui/src'), { recursive: true });
  writeFileSync(
    join(fake, 'packages/ui/package.json'),
    JSON.stringify({ name: '@newview/ui', sideEffects: false, dependencies: {} }),
  );
  writeFileSync(
    join(fake, 'packages/ui/src/bad.tsx'),
    [
      "import { readFileSync } from 'node:fs';",
      "import { worker } from '@newview/engine';",
      "import { escape } from '../../core/src/index.js';",
      "export const cls = 'codicon .codicon var(--vscode-editor-background)';",
      '',
    ].join('\n'),
  );

  mkdirSync(join(fake, 'packages/cli/src/hub/web'), { recursive: true });
  writeFileSync(
    join(fake, 'packages/cli/package.json'),
    JSON.stringify({ name: '@newview/cli', dependencies: { yaml: '2.9.1' }, devDependencies: { '@newview/github': '0.1.0' } }),
  );
  writeFileSync(
    join(fake, 'packages/cli/src/hub/web/entry.ts'),
    "import { run } from '@newview/git';\nexport { run };\n",
  );

  const dagViolations = checkPackageLayerDag(fake);
  const dagCodes = new Set(dagViolations.map(v => v.code));
  assert.ok(dagCodes.has('dag.manifest-violation'), 'post-merge engine -> @newview/github manifest ban');
  assert.ok(dagCodes.has('dag.import-violation'), 'post-merge engine -> @newview/github import ban');
  assert.ok(dagCodes.has('ui.css-side-effects'), 'ui sideEffects:false ban');
  assert.ok(dagCodes.has('browser.node-builtin'), 'ui node:fs ban');
  assert.ok(dagCodes.has('browser.forbidden-workspace-import'), 'ui/hub-web workspace import ban');
  assert.ok(dagCodes.has('dag.relative-escape'), 'cross-package relative escape ban');
  assert.ok(dagCodes.has('browser.legacy-vscode-token'), 'legacy vscode/codicon token ban');
  assert.ok(dagCodes.has('cli.runtime-deps'), 'cli runtime dependencies ban');
  assert.ok(dagViolations.some(v => v.code === 'dag.manifest-violation' && v.path.includes('packages/cli/package.json')), 'cli -> @newview/github manifest ban');

  // Skill escape & mirror drift check
  cpSync(join(root, 'skills'), join(fake, 'skills'), { recursive: true });
  syncSkills({ rootDir: fake });
  writeFileSync(join(fake, '.agents/skills/newview-author/SKILL.md'), 'drifted\n');
  writeFileSync(
    join(fake, 'skills/newview-review/references/evidence.md'),
    '# Bad\n\nSee [escape](../../../spec/v1/FRAGMENTS.md).\n',
  );
  const skillViolations = await checkSkills(fake);
  const skillCodes = new Set(skillViolations.map(v => v.code));
  assert.ok(skillCodes.has('skills.mirror-drift'));
  assert.ok(skillCodes.has('skills.link-escape'));
  assert.ok(skillViolations.some(v => v.remediation.includes('npm run skills:sync')));

  // AGENTS.md line cap & CLAUDE.md @AGENTS.md import check
  writeFileSync(
    join(fake, 'package.json'),
    JSON.stringify({ scripts: { 'harness:check': 'node scripts/check-harness.mjs' } }),
  );
  writeFileSync(
    join(fake, 'AGENTS.md'),
    Array.from({ length: 155 }, (_, i) => `Line ${i + 1} npm run nonexistent:script`).join('\n') + '\n',
  );
  writeFileSync(join(fake, 'CLAUDE.md'), '# Missing import\n');
  mkdirSync(join(fake, '.claude'), { recursive: true });
  writeFileSync(
    join(fake, '.claude/settings.json'),
    JSON.stringify({ hooks: {}, permissions: { allow: [], ask: [], deny: [] } }),
  );
  const mapViolations = checkAgentMapAndMarkdownLinks(fake);
  const mapCodes = new Set(mapViolations.map(v => v.code));
  assert.ok(mapCodes.has('harness.agents-md-too-long'));
  assert.ok(mapCodes.has('harness.unknown-npm-script'));
  assert.ok(mapCodes.has('harness.claude-missing-import'));
  assert.ok(mapCodes.has('harness.fragile-claude-hooks'));
});
