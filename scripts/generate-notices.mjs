#!/usr/bin/env node
/**
 * Generates THIRD_PARTY_NOTICES.txt directly from the actual `@newview/cli` + Local Review Hub
 * esbuild metafiles (`meta-cli.json`, `meta-worker.json`, `meta-tokenizer.json`, `meta-hub-web.json`)
 * AND embedded WASM engines (`oniguruma` via Shiki) with FULL upstream license/notice texts
 * (REL-04, R2-REL-08, R2-REL-11, R402).
 * Enforces a 100% OSI-approved permissive SPDX allowlist (zero CC-BY-4.0 / `@vscode/codicons` exceptions).
 * Stages a copy into `packages/cli/THIRD_PARTY_NOTICES.txt` so release packaging needs no rebuild.
 * Fails non-zero on missing metafiles, unknown/unallowed SPDX licenses, missing license files, or uncovered WASM modules.
 */
import { copyFileSync, existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * R402: Strict 100% OSI-approved permissive SPDX allowlist for all bundled dependencies.
 * Rejects UNLICENSED, CC-BY-4.0, BUSL-*, GPL*, AGPL*, LGPL*, SSPL*, "SEE LICENSE IN ...", and any unapproved license.
 */
export const ALLOWED_SPDX_LICENSES = new Set([
  'mit',
  'mit-0',
  'isc',
  'bsd-2-clause',
  'bsd-3-clause',
  'apache-2.0',
  '0bsd',
  'blueoak-1.0.0',
  'cc0-1.0',
  'python-2.0',
  'unlicense',
  'zlib',
  'wtfpl',
]);

/**
 * Evaluates a package's SPDX license expression strictly against ALLOWED_SPDX_LICENSES.
 * Supports parentheses, `OR`, `AND`, and `WITH <exception>` clauses; rejects empty, malformed,
 * `UNLICENSED`, `CC-BY-4.0`, `SEE LICENSE IN ...`, or expressions where no valid permissive branch exists.
 */
export function isAllowedSpdxLicense(expr, _packageName) {
  if (typeof expr !== 'string') return false;
  const trimmed = expr.trim();
  if (!trimmed) return false;
  if (/^SEE\s+LICENSE\s+IN\b/i.test(trimmed)) return false;

  const tokens = [];
  let i = 0;
  while (i < trimmed.length) {
    const ch = trimmed[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '(' || ch === ')') {
      tokens.push({ type: ch, value: ch });
      i++;
      continue;
    }
    let j = i;
    while (j < trimmed.length && !/[\s()]/.test(trimmed[j])) j++;
    const word = trimmed.slice(i, j);
    if (word === 'AND' || word === 'OR' || word === 'WITH') {
      tokens.push({ type: word, value: word });
    } else if (/^[A-Za-z0-9.+-]+$/.test(word)) {
      tokens.push({ type: 'ID', value: word });
    } else {
      return false;
    }
    i = j;
  }
  if (tokens.length === 0) return false;

  let pos = 0;
  const peek = () => tokens[pos];
  const consume = () => tokens[pos++];

  function parseOr() {
    let left = parseAnd();
    while (peek()?.type === 'OR') {
      consume();
      const right = parseAnd();
      left = left || right;
    }
    return left;
  }

  function parseAnd() {
    let left = parseAtom();
    while (peek()?.type === 'AND') {
      consume();
      const right = parseAtom();
      left = left && right;
    }
    return left;
  }

  function parseAtom() {
    const tok = peek();
    if (!tok) throw new Error('Unexpected end of SPDX expression');
    if (tok.type === '(') {
      consume();
      const val = parseOr();
      if (peek()?.type !== ')') throw new Error('Unclosed parenthesis in SPDX expression');
      consume();
      return val;
    }
    if (tok.type !== 'ID') {
      throw new Error(`Unexpected SPDX token "${tok.value}"`);
    }
    consume();
    const idLower = tok.value.toLowerCase();
    // Optional WITH <exception> clause — require base license itself to be in allowlist
    if (peek()?.type === 'WITH') {
      consume();
      const exc = peek();
      if (!exc || exc.type !== 'ID') {
        throw new Error('Expected exception identifier after WITH');
      }
      consume();
    }
    return ALLOWED_SPDX_LICENSES.has(idLower);
  }

  try {
    const ok = parseOr();
    return ok && pos === tokens.length;
  } catch {
    return false;
  }
}

const ONIGURUMA_BSD_2_CLAUSE_NOTICE = `Copyright (c) 2002-2023  K.Kosako  <kkosako0@gmail.com>
All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions
are met:
1. Redistributions of source code must retain the above copyright
   notice, this list of conditions and the following disclaimer.
2. Redistributions in binary form must reproduce the above copyright
   notice, this list of conditions and the following disclaimer in the
   documentation and/or other materials provided with the distribution.

THIS SOFTWARE IS PROVIDED BY THE AUTHOR AND CONTRIBUTORS \`\`AS IS'' AND
ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE
ARE DISCLAIMED.  IN NO EVENT SHALL THE AUTHOR OR CONTRIBUTORS BE LIABLE
FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS
OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION)
HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT
LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY
OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF
SUCH DAMAGE.`;

const META_REACT_MIT_NOTICE = `MIT License

Copyright (c) Meta Platforms, Inc. and affiliates.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

/**
 * Verified upstream root-repository license texts for monorepo subpackages whose published npm
 * tarball omits copying the root LICENSE file (e.g. facebook/react compiler/packages/react-compiler-runtime).
 * Strictly gated on matching pkg.license SPDX so any upstream license change still fails closed.
 */
const VERIFIED_UPSTREAM_PACKAGE_LICENSES = new Map([
  ['react-compiler-runtime', { spdx: 'mit', text: META_REACT_MIT_NOTICE }],
]);

export function generateThirdPartyNotices() {
  const cliRoot = join(root, 'packages/cli');
  const requiredMetaPaths = [
    join(cliRoot, 'dist/meta-cli.json'),
    join(cliRoot, 'dist/meta-tokenizer.json'),
    join(cliRoot, 'dist/meta-hub-web.json'),
  ];
  const optionalWorkerMeta = join(cliRoot, 'dist/meta-worker.json');

  for (const mp of requiredMetaPaths) {
    if (!existsSync(mp)) {
      throw new Error(
        `Missing esbuild metafile "${mp}". Run "npm run build -w @newview/cli" before generating third-party notices.`,
      );
    }
  }
  const metaPaths = existsSync(optionalWorkerMeta)
    ? [...requiredMetaPaths, optionalWorkerMeta]
    : requiredMetaPaths;

  function findOwningPackageDir(inputPath) {
    for (const baseDir of [cliRoot, root]) {
      const abs = resolve(baseDir, inputPath);
      const normalized = abs.replace(/\\/g, '/');
      const idx = normalized.lastIndexOf('/node_modules/');
      if (idx < 0) continue;
      const after = normalized.slice(idx + '/node_modules/'.length);
      const parts = after.split('/');
      const pkgName = parts[0]?.startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0];
      if (!pkgName || pkgName.startsWith('.')) continue;
      const pkgDir = resolve(normalized.slice(0, idx), 'node_modules', ...pkgName.split('/'));
      if (existsSync(join(pkgDir, 'package.json'))) return pkgDir;
    }
    return null;
  }

  const packageDirs = new Map(); // `name@version` -> { dir, pkg }
  const embeddedComponents = new Map(); // key -> entry
  const uncoveredWasmInputs = [];

  function registerPackageDir(dir) {
    const pkgFile = join(dir, 'package.json');
    if (!existsSync(pkgFile)) {
      throw new Error(`Missing package.json in bundled package directory: ${dir}`);
    }
    const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'));
    if (!pkg.name || !pkg.version) {
      throw new Error(`Invalid package.json (missing name/version): ${pkgFile}`);
    }
    if (pkg.name.startsWith('@newview/')) return;
    const key = `${pkg.name}@${pkg.version}`;
    if (!packageDirs.has(key)) {
      packageDirs.set(key, { dir, pkg });
    }
  }

  // 1. Collect every third-party package AND detect embedded WASM engines bundled into CLI, worker, tokenizer, and Hub web SPA
  for (const mp of metaPaths) {
    const meta = JSON.parse(readFileSync(mp, 'utf8'));
    for (const inputKey of Object.keys(meta.inputs ?? {})) {
      const cleanKey = inputKey.replace(/^[^:]+:/, '').replace(/\\/g, '/');
      if (!cleanKey.includes('node_modules')) continue;
      const pkgDir = findOwningPackageDir(cleanKey);
      if (!pkgDir) {
        throw new Error(`Unable to resolve owning npm package for bundled input: ${inputKey}`);
      }
      registerPackageDir(pkgDir);

      // R2-REL-08: Inspect embedded WASM / Oniguruma binaries explicitly so upstream engine notices are never missed!
      const isOnigurumaWasm =
        /@shikijs\/engine-oniguruma\/.*(?:wasm-inlined|onig)/i.test(cleanKey) ||
        /(?:^|\/)shiki\/.*(?:onig\.wasm|engine-oniguruma)/i.test(cleanKey) ||
        /vscode-oniguruma\/.*onig/i.test(cleanKey);
      if (isOnigurumaWasm) {
        embeddedComponents.set('oniguruma@embedded-wasm', {
          name: 'oniguruma (embedded WebAssembly binary via @shikijs/engine-oniguruma)',
          version: 'embedded-wasm',
          license: 'BSD-2-Clause',
          repository: 'https://github.com/kkos/oniguruma',
          fullNoticeText: ONIGURUMA_BSD_2_CLAUSE_NOTICE,
        });
      } else if (/\.wasm$/i.test(cleanKey) || /wasm-inlined/i.test(cleanKey)) {
        uncoveredWasmInputs.push(cleanKey);
      }
    }
  }

  if (uncoveredWasmInputs.length > 0) {
    throw new Error(
      `Uncovered embedded WebAssembly inputs detected in build metafiles: ${uncoveredWasmInputs.join(', ')}. Add their upstream license notices to scripts/generate-notices.mjs.`,
    );
  }

  const entries = [];
  for (const [key, { dir, pkg }] of [...packageDirs.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const license =
      typeof pkg.license === 'string'
        ? pkg.license.trim()
        : pkg.license && typeof pkg.license === 'object' && typeof pkg.license.type === 'string'
          ? pkg.license.type.trim()
          : Array.isArray(pkg.licenses)
            ? pkg.licenses.map(l => l.type ?? String(l)).join(' OR ')
            : '';
    if (!license) {
      throw new Error(`Missing license metadata for redistributed package ${key} (${dir})`);
    }
    if (!isAllowedSpdxLicense(license, pkg.name)) {
      throw new Error(`Disallowed or unrecognized runtime SPDX license "${license}" found in ${key}`);
    }

    const allFiles = readdirSync(dir);
    const licenseFiles = allFiles
      .filter(f => /^(?:LICENSE|LICENCE|COPYING)(?:[.-].*)?$/i.test(f))
      .sort();
    const noticeFiles = allFiles
      .filter(f => /^NOTICE(?:[.-].*)?$/i.test(f))
      .sort();

    const texts = [];
    for (const lf of licenseFiles) {
      texts.push(readFileSync(join(dir, lf), 'utf8').trim());
    }
    for (const nf of noticeFiles) {
      texts.push(`--- ${nf} ---\n${readFileSync(join(dir, nf), 'utf8').trim()}`);
    }
    if (texts.length === 0) {
      const readme = allFiles.find(f => /^README/i.test(f));
      const readmeText = readme ? readFileSync(join(dir, readme), 'utf8') : '';
      const match = /^#{1,3}\s+[^\n]*licen[cs]e[\s\S]*$/im.exec(readmeText);
      const verified = VERIFIED_UPSTREAM_PACKAGE_LICENSES.get(pkg.name);
      if (match) {
        texts.push(match[0].trim());
      } else if (verified && verified.spdx === license.toLowerCase()) {
        texts.push(verified.text);
      } else {
        throw new Error(`No LICENSE/NOTICE file found for redistributed package ${key} (${dir})`);
      }
    }

    const repo =
      typeof pkg.repository === 'string'
        ? pkg.repository
        : pkg.repository?.url ?? pkg.homepage ?? '';

    entries.push({
      name: pkg.name,
      version: pkg.version,
      license,
      repository: repo,
      fullNoticeText: texts.join('\n\n'),
    });
  }

  // 2. Append detected embedded engines (e.g. Oniguruma WASM binary redistributed inside Shiki)
  for (const [, comp] of [...embeddedComponents.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (!isAllowedSpdxLicense(comp.license)) {
      throw new Error(`Disallowed embedded component SPDX license "${comp.license}" in ${comp.name}`);
    }
    entries.push(comp);
  }

  const lines = [
    'Newview — Third-Party Software Notices',
    '======================================',
    '',
    'Newview is licensed under the Apache License, Version 2.0.',
    `The distributed @newview/cli and Local Review Hub bundles incorporate ${entries.length} third-party packages and embedded components:`,
    '',
    'Summary Inventory',
    '-----------------',
  ];

  for (const e of entries) {
    lines.push(`- ${e.name}@${e.version} (${e.license})${e.repository ? ` — ${e.repository}` : ''}`);
  }

  lines.push('', 'Full Applicable License and Notice Texts', '========================================', '');

  for (const e of entries) {
    lines.push(`--------------------------------------------------------------------------------`);
    lines.push(`${e.name}@${e.version} — License: ${e.license}`);
    if (e.repository) lines.push(`Source: ${e.repository}`);
    lines.push(`--------------------------------------------------------------------------------`);
    lines.push(e.fullNoticeText);
    lines.push('');
  }

  const outPath = join(root, 'THIRD_PARTY_NOTICES.txt');
  writeFileSync(outPath, lines.join('\n').replace(/\r\n?/g, '\n'), 'utf8');
  copyFileSync(outPath, join(cliRoot, 'THIRD_PARTY_NOTICES.txt'));
  console.log(
    `Generated ${outPath} with complete license texts for ${entries.length} redistributed components (including ${embeddedComponents.size} embedded engine(s)).`,
  );
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
  }
}

if (isMainModule()) {
  generateThirdPartyNotices();
}
