import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fixtureGitEnv } from './support/git-env.mjs';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';

const spec = new URL('../spec/v1/', import.meta.url);
const read = path => readFileSync(new URL(path, spec), 'utf8');
const fragments = read('FRAGMENTS.md');
const vectors = JSON.parse(read('fixtures/fragment-relocations.json'));
const splitLines = text => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];

// RFC 8785 ordering for JSON values in the published fragment vectors.
function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  return '{' + Object.keys(value).sort().map(key =>
    JSON.stringify(key) + ':' + canonical(value[key])
  ).join(',') + '}';
}

function digest(domain, value) {
  return 'sha256:' + createHash('sha256').update(canonical(['newview', 1, domain, value])).digest('hex');
}

function blob(lines, algorithm = 'sha1') {
  const bytes = Buffer.from(lines.join(''));
  return createHash(algorithm).update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
}

function anchorFor(lines, start, end) {
  const one = line => digest('lines-v1', [line]);
  const before = lines.slice(Math.max(0, start - 4), start - 1).reverse().map(one);
  const after = lines.slice(end, end + 3).map(one);
  return {
    algorithm: 'lines-v1', digest: digest('lines-v1', lines.slice(start - 1, end)),
    ...(before.length ? { before } : { atStart: true }),
    ...(after.length ? { after } : { atEnd: true })
  };
}

function validInOriginal(selector, original) {
  const [start, end] = selector.lines;
  if (start < 1 || end < start || end > original.length) return false;
  if (!selector.anchor) return true;
  const expected = anchorFor(original, start, end);
  const supplied = selector.anchor;
  if (supplied.digest !== expected.digest) return false;
  if (supplied.atStart && start !== 1 || supplied.atEnd && end !== original.length) return false;
  return ['before', 'after'].every(side =>
    (supplied[side] ?? []).every((value, i) => value === expected[side]?.[i]));
}

// This fixture oracle receives only the stored selector and the current file.
// It cannot consult the source bytes used to construct the selector.
function recover(selector, current, samePath, algorithm) {
  const result = (status, ranges = []) => ({ status, ranges });
  if (!samePath) return result('unavailable');
  const [start, end] = selector.lines;
  if (blob(current, algorithm) === selector.blob) {
    return validInOriginal(selector, current) ? result('original', [[start, end]]) : result('invalid');
  }
  const size = end - start + 1;
  function matchingWindows(matches) {
    const ranges = [];
    for (let i = 0; i + size <= current.length; i++) {
      if (matches(current.slice(i, i + size))) ranges.push([i + 1, i + size]);
    }
    return ranges;
  }
  if (start === 1) {
    const windows = matchingWindows(lines => blob(lines, algorithm) === selector.blob);
    if (windows.length) {
      const [first, last] = windows[0];
      if (!validInOriginal(selector, current.slice(first - 1, last))) return result('invalid');
      return result(windows.length === 1 ? 'whole-blob' : 'ambiguous', windows);
    }
  }
  const anchor = selector.anchor;
  if (!anchor) return result('unverified');
  const windows = matchingWindows(lines => digest('lines-v1', lines) === anchor.digest);
  if (windows.length > 1) return result('ambiguous', windows);
  if (!windows.length) return result('unverified');
  const [first, last] = windows[0];
  const neighborMatches = (index, expected) => index >= 0 && index < current.length
    && digest('lines-v1', [current[index]]) === expected;
  const witnessed = (anchor.atStart && first === 1) || (anchor.atEnd && last === current.length)
    || anchor.before?.some((value, i) => neighborMatches(first - 2 - i, value))
    || anchor.after?.some((value, i) => neighborMatches(last + i, value));
  return witnessed ? result('anchor', windows) : result('unverified');
}

for (const fixture of vectors) {
  test('relocation: ' + fixture.name, () => {
    const original = splitLines(fixture.source);
    for (const algorithm of ['sha1', 'sha256']) {
      const selector = { blob: blob(original, algorithm), lines: fixture.lines };
      if (!fixture.omitAnchor) {
        selector.anchor = anchorFor(original, ...fixture.lines);
        if (fixture.omitBoundaries) {
          delete selector.anchor.atStart;
          delete selector.anchor.atEnd;
        }
      }
      assert.deepEqual(recover(selector, splitLines(fixture.current), fixture.samePath !== false, algorithm), fixture.expected);
    }
  });
}

test('a readable original blob identifies false boundary and neighbor claims', () => {
  const original = splitLines('first\nselected\nlast\n');
  const anchor = anchorFor(original, 2, 2);
  for (const incorrect of [{ atStart: true }, { atEnd: true }, { before: anchor.after }]) {
    const selector = { lines: [2, 2], blob: blob(original), anchor: { ...anchor, ...incorrect } };
    assert.equal(recover(selector, original, true, 'sha1').status, 'invalid');
  }
  const fromWhole = { lines: [1, 3], blob: blob(original), anchor };
  assert.equal(recover(fromWhole, ['prefix\n', ...original], true, 'sha1').status, 'invalid');
});

test('published Git, neighbor, selection and session step fingerprints', () => {
  const rows = [...fragments.matchAll(/^\| [1-4] \| `(.*?)` \| `(.*?)` \|/gm)];
  assert.equal(rows.length, 4);
  const snippet = /^\x60{3}yaml\r?\n([\s\S]*?)^\x60{3}/m.exec(fragments)[1];
  const { validation } = parse(snippet);
  const owner = { repo: 'api', guide: 'accept-zero' };
  const projection = { kind: 'text', role: 'change', ...owner };
  for (const [index, side] of ['before', 'after'].entries()) {
    const lines = rows.map(row => row[index + 1] + '\n');
    assert.equal(blob(lines), validation[side].blob);
    const anchor = anchorFor(lines, ...validation[side].lines);
    assert.ok(fragments.includes(anchor.digest));
    if (side === 'after') {
      assert.equal(validation.after.anchor.digest, anchor.digest);
      assert.equal(validation.after.anchor.after[0], anchor.after[0]);
    }
    projection[side] = { path: validation.path, symbol: validation.symbol, digest: anchor.digest, occurrence: 1 };
  }
  assert.ok(fragments.includes(digest('lines-v1', ['a\n'])));
  const pair = [{ ...owner, ref: 'validation' }, projection];
  const step = { id: 'validate', title: 'Allow zero' };
  const fingerprint = content => digest('step-v1', [owner.repo, owner.guide, { ...step, ...content }]);
  assert.ok(fragments.includes(fingerprint({ refs: [pair] })));
  assert.ok(fragments.includes(fingerprint({ content: [{ ref: pair }, { text: 'Handle zero explicitly.' }] })));
});

test('compact guide anchors reproduce the documented Git files byte for byte', () => {
  const example = parse(read('examples/compact.newview.yaml'));
  const recipe = read('examples/README.md').replaceAll('\r\n', '\n');
  const files = [...recipe.matchAll(/printf '%s\\n' '([^']+)' >src\/retry\.ts/g)].map(match => match[1] + '\n');
  const testSource = /cat >tests\/retry\.test\.ts <<'EOF'\n([\s\S]*?\n)EOF\n/.exec(recipe)[1];
  assert.equal(files.length, 2);
  for (const [side, source] of [
    [example.refs.limit.before, files[0]],
    [example.refs.limit.after, files[1]],
    [example.refs.test.after, testSource]
  ]) {
    const lines = splitLines(source);
    assert.equal(side.blob, blob(lines));
    assert.deepEqual(side.anchor, anchorFor(lines, ...side.lines));
  }
});

test('Git objects, forced text diff, and exact rename produce the documented evidence', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'newview-fragments-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = fixtureGitEnv();
  const git = (args, input) => execFileSync('git', args, { cwd, env, input, encoding: 'utf8' });
  git(['init', '--quiet', '--template=', '--object-format=sha1']);
  git(['config', 'core.autocrlf', 'false']);
  const initial = 'one\ntwo\nthree\n';
  const changed = 'one\nTWO\nthree\n';
  writeFileSync(join(cwd, '.gitattributes'), '*.txt -diff\n');
  writeFileSync(join(cwd, 'old name.txt'), initial);
  git(['add', '--', '.']);
  const oldTree = git(['write-tree']).trim();
  const original = git(['rev-parse', oldTree + ':old name.txt']).trim();
  assert.equal(original, blob(splitLines(initial)));
  assert.equal(git(['cat-file', 'blob', original]), initial);
  git(['mv', '--', 'old name.txt', 'new name.txt']);
  const newTree = git(['write-tree']).trim();
  const raw = git(['--no-replace-objects', '-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false',
    'diff-tree', '-r', '--no-commit-id', '--raw', '-z', '--no-abbrev', '--no-ext-diff', '--no-textconv',
    '--ignore-submodules=none', '-M50%', '-l0', oldTree, newTree, '--']);
  assert.deepEqual(raw.split('\0'), [`:100644 100644 ${original} ${original} R100`, 'old name.txt', 'new name.txt', '']);
  const edited = git(['hash-object', '--stdin', '-w'], changed).trim();
  const patch = git(['diff', '--no-ext-diff', '--no-textconv', '--text', '--diff-algorithm=histogram',
    '--no-indent-heuristic', '--unified=0', '--inter-hunk-context=0', '--no-color', original, edited, '--']);
  assert.match(patch, /@@ -2 \+2 @@[^\n]*\n-two\n\+TWO\n/);
});
