#!/usr/bin/env node
/**
 * Mechanical <1s AI Harness & Architecture Verifier (`npm run harness:check`):
 * - Check 1: 7-package Layer DAG (`package.json` + TS/TSX specifiers), cross-package relative escape ban,
 *            browser isolation (`packages/ui/src/**`, `packages/cli/src/hub/web/**`), and zero runtime deps on `@newview/cli`.
 * - Check 2: Agent Skills (`agentskills.io` frontmatter, LF, byte-exact mirror parity across `skills/`,
 *            `.agents/skills/`, `.claude/skills/`, and `packages/cli/skills/` when present, 100% self-contained links,
 *            and `@newview/core` `loadV1` validation of `guide-format.md` YAML examples).
 * - Check 3: `AGENTS.md` (<= 150 lines), `CLAUDE.md` (`@AGENTS.md`), `.claude/settings.json`, `npm run <script>` parity,
 *            and relative Markdown `[text](path#heading)` link resolution across tracked `.md` files.
 */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
} from 'node:fs';
import { builtinModules } from 'node:module';
import {
  delimiter,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

if (process.platform === 'win32') {
  process.env.NoDefaultCurrentDirectoryInExePath = '1';
}

const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const NODE_BUILTIN_SPECIFIERS = new Set(
  builtinModules.flatMap(mod => (mod.startsWith('node:') ? [mod] : [mod, `node:${mod}`])),
);

const EXPECTED_PACKAGES = ['core', 'git', 'github', 'index', 'engine', 'ui', 'cli'];
const REQUIRED_SKILLS = ['newview-author', 'newview-review'];
const ALLOWED_SKILL_FRONTMATTER_KEYS = new Set([
  'name',
  'description',
  'license',
  'compatibility',
  'metadata',
  'allowed-tools',
]);
const PREMERGE_ALLOWED_NPM_SCRIPTS = new Set(['skills:sync', 'harness:check', 'verify']);

function toPosix(p) {
  return p.replace(/\\/g, '/');
}

function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

function makeViolation(rootDir, absOrRelPath, line, code, message, remediation) {
  const relPath = isAbsolute(absOrRelPath)
    ? toPosix(relative(rootDir, absOrRelPath))
    : toPosix(absOrRelPath);
  return {
    path: relPath,
    line: Math.max(1, Number(line) || 1),
    code,
    message,
    remediation,
  };
}

export function formatViolation(v) {
  return `${v.path}:${v.line} [${v.code}] ${v.message} — Remediation: ${v.remediation}`;
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'typeof',
  'void',
  'delete',
  'in',
  'of',
  'instanceof',
  'await',
  'yield',
]);

/**
 * Strips `//` and `/* ... * /` comments while preserving string, template (`${...}`),
 * and regex literals as well as exact `\n` offsets.
 */
export function stripCommentsPreservingLines(source) {
  const out = [];
  const len = source.length;
  const templateBraceStack = [];
  let braceDepth = 0;
  let lastSigChar = '';
  let lastWord = '';
  let i = 0;

  const canStartRegex = () => {
    if (!lastSigChar) return true;
    if ('(,=:[!&|?{};~^+-*%<>'.includes(lastSigChar)) {
      // Avoid treating JSX closing tags `</div>` as regex start
      if (lastSigChar === '<') return false;
      return true;
    }
    return REGEX_PRECEDING_KEYWORDS.has(lastWord);
  };

  while (i < len) {
    const ch = source[i];
    const next = i + 1 < len ? source[i + 1] : '';

    if (ch === "'" || ch === '"') {
      const quote = ch;
      out.push(ch);
      i++;
      while (i < len) {
        const c = source[i];
        out.push(c);
        if (c === '\\' && i + 1 < len) {
          out.push(source[i + 1]);
          i += 2;
          continue;
        }
        i++;
        if (c === quote || c === '\n') break;
      }
      lastSigChar = quote;
      lastWord = '';
      continue;
    }

    const enterTemplateBody = () => {
      while (i < len) {
        const c = source[i];
        if (c === '\\' && i + 1 < len) {
          out.push(c, source[i + 1]);
          i += 2;
          continue;
        }
        if (c === '$' && i + 1 < len && source[i + 1] === '{') {
          out.push('$', '{');
          i += 2;
          templateBraceStack.push(braceDepth);
          braceDepth++;
          lastSigChar = '{';
          lastWord = '';
          return;
        }
        out.push(c);
        i++;
        if (c === '`') {
          lastSigChar = '`';
          lastWord = '';
          return;
        }
      }
    };

    if (ch === '`') {
      out.push(ch);
      i++;
      enterTemplateBody();
      continue;
    }

    if (
      ch === '}' &&
      templateBraceStack.length > 0 &&
      braceDepth - 1 === templateBraceStack[templateBraceStack.length - 1]
    ) {
      braceDepth--;
      templateBraceStack.pop();
      out.push('}');
      i++;
      enterTemplateBody();
      continue;
    }

    if (ch === '/' && next === '/') {
      out.push(' ', ' ');
      i += 2;
      while (i < len && source[i] !== '\n') {
        out.push(' ');
        i++;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      out.push(' ', ' ');
      i += 2;
      while (i < len) {
        if (source[i] === '*' && i + 1 < len && source[i + 1] === '/') {
          out.push(' ', ' ');
          i += 2;
          break;
        }
        out.push(source[i] === '\n' ? '\n' : ' ');
        i++;
      }
      continue;
    }

    if (ch === '/' && next !== '=' && canStartRegex()) {
      out.push(ch);
      i++;
      let inClass = false;
      while (i < len) {
        const c = source[i];
        out.push(c);
        if (c === '\\' && i + 1 < len && source[i + 1] !== '\n') {
          out.push(source[i + 1]);
          i += 2;
          continue;
        }
        i++;
        if (c === '\n') break;
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) break;
      }
      lastSigChar = '/';
      lastWord = '';
      continue;
    }

    if (ch === '{') braceDepth++;
    else if (ch === '}' && braceDepth > 0) braceDepth--;

    if (/[A-Za-z0-9_$]/.test(ch)) {
      let word = ch;
      out.push(ch);
      i++;
      while (i < len && /[A-Za-z0-9_$]/.test(source[i])) {
        word += source[i];
        out.push(source[i]);
        i++;
      }
      lastWord = word;
      lastSigChar = word[word.length - 1];
      continue;
    }

    if (!/\s/.test(ch)) {
      lastSigChar = ch;
      lastWord = '';
    }
    out.push(ch);
    i++;
  }
  return out.join('');
}

export function extractModuleSpecifiers(source) {
  const stripped = stripCommentsPreservingLines(source);
  const found = [];
  const patterns = [
    /(?:^|[;\n])\s*import\s*['"]([^'"]+)['"]/g,
    /(?:^|[;\n])\s*(?:import|export)\s+[^;='"()`]*?\bfrom\s*['"]([^'"]+)['"]/g,
    /\b(?:import|require)\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const re of patterns) {
    for (const match of stripped.matchAll(re)) {
      const spec = match[1];
      const specOffset = match.index + match[0].lastIndexOf(spec);
      found.push({
        specifier: spec,
        line: lineNumberAt(stripped, specOffset),
      });
    }
  }
  return found;
}

function walkFiles(dir, predicate) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(abs, predicate));
    } else if (entry.isFile() && (!predicate || predicate(abs, entry.name))) {
      out.push(abs);
    }
  }
  return out;
}

function findJsonKeyLine(rawJson, key) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`"${escaped}"\\s*:`).exec(rawJson);
  return m ? lineNumberAt(rawJson, m.index) : 1;
}

/**
 * Check 1: 7-Package Layer DAG & Browser Isolation
 */
export function checkPackageLayerDag(rootDir = defaultRoot) {
  const violations = [];
  const packagesRoot = join(rootDir, 'packages');
  if (!existsSync(packagesRoot)) return violations;

  // Transitional pre-merge guard: once retired `githubCommands.ts` is deleted, `engine -> @newview/github` is banned.
  const hasLegacyGithubCommands = existsSync(
    join(rootDir, 'packages', 'engine', 'src', 'githubCommands.ts'),
  );

  const allowedManifestDeps = {
    core: new Set(),
    git: new Set(['@newview/core']),
    github: new Set(['@newview/core']),
    index: new Set(['@newview/core', '@newview/git']),
    engine: new Set([
      '@newview/core',
      '@newview/git',
      '@newview/index',
      ...(hasLegacyGithubCommands ? ['@newview/github'] : []),
    ]),
    ui: new Set(['@newview/core', '@newview/engine']),
    cli: new Set([
      '@newview/core',
      '@newview/git',
      '@newview/index',
      '@newview/engine',
      '@newview/ui',
    ]),
  };

  const allowedSourcePackages = {
    core: new Set(),
    git: new Set(['@newview/core']),
    github: new Set(['@newview/core']),
    index: new Set(['@newview/core', '@newview/git']),
    engine: new Set([
      '@newview/core',
      '@newview/git',
      '@newview/index',
      ...(hasLegacyGithubCommands ? ['@newview/github'] : []),
    ]),
    ui: new Set(['@newview/core', '@newview/engine']),
    cli: new Set([
      '@newview/core',
      '@newview/git',
      '@newview/index',
      '@newview/engine',
      '@newview/ui',
    ]),
  };

  const actualDirs = readdirSync(packagesRoot, { withFileTypes: true })
    .filter(e => e.isDirectory())
    .map(e => e.name)
    .sort();

  for (const pkgName of actualDirs) {
    const pkgJsonPath = join(packagesRoot, pkgName, 'package.json');
    if (!existsSync(pkgJsonPath)) continue;
    const rawPkg = readFileSync(pkgJsonPath, 'utf8');
    const pkg = JSON.parse(rawPkg);

    if (!EXPECTED_PACKAGES.includes(pkgName)) {
      violations.push(
        makeViolation(
          rootDir,
          pkgJsonPath,
          1,
          'dag.unknown-package',
          `Unexpected workspace package "packages/${pkgName}" outside the 7-package DAG.`,
          'Document and register any new package layer in AGENTS.md and scripts/check-harness.mjs.',
        ),
      );
      continue;
    }

    if (pkgName === 'cli') {
      for (const runtimeField of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
        const deps = pkg[runtimeField];
        if (deps && typeof deps === 'object' && Object.keys(deps).length > 0) {
          violations.push(
            makeViolation(
              rootDir,
              pkgJsonPath,
              findJsonKeyLine(rawPkg, runtimeField),
              'cli.runtime-deps',
              `@newview/cli must ship with zero "${runtimeField}" (found: ${Object.keys(deps).join(', ')}).`,
              `Move build-bundled dependencies to "devDependencies" in packages/cli/package.json and bundle via packages/cli/scripts/build-hub.mjs.`,
            ),
          );
        }
      }
    }

    if (pkgName === 'ui' && pkg.sideEffects === false) {
      violations.push(
        makeViolation(
          rootDir,
          pkgJsonPath,
          findJsonKeyLine(rawPkg, 'sideEffects'),
          'ui.css-side-effects',
          '@newview/ui must not set "sideEffects": false because bundlers would tree-shake tokens.css/base.css.',
          'Set "sideEffects": ["*.css"] in packages/ui/package.json.',
        ),
      );
    }

    const depFields =
      pkgName === 'cli'
        ? ['devDependencies']
        : ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
    const allowedDeps = allowedManifestDeps[pkgName];

    for (const field of depFields) {
      const map = pkg[field];
      if (!map || typeof map !== 'object') continue;
      for (const depName of Object.keys(map)) {
        if (!depName.startsWith('@newview/')) continue;
        if (!allowedDeps.has(depName)) {
          violations.push(
            makeViolation(
              rootDir,
              pkgJsonPath,
              findJsonKeyLine(rawPkg, depName),
              'dag.manifest-violation',
              `Package "@newview/${pkgName}" cannot depend on "${depName}" (allowed internal deps: ${[...allowedDeps].join(', ') || 'none'}).`,
              `Remove "${depName}" from packages/${pkgName}/package.json and move shared primitives down into @newview/core or @newview/git.`,
            ),
          );
        }
      }
    }

    const srcDir = join(packagesRoot, pkgName, 'src');
    const pkgDirResolved = resolve(packagesRoot, pkgName);
    const codeFiles = walkFiles(srcDir, (_abs, name) => /\.(?:ts|tsx|mts|cts|js|mjs)$/.test(name));

    for (const filePath of codeFiles) {
      const relFile = toPosix(relative(rootDir, filePath));
      const isBrowserCode =
        pkgName === 'ui' || relFile.startsWith('packages/cli/src/hub/web/');
      const source = readFileSync(filePath, 'utf8');
      const specs = extractModuleSpecifiers(source);

      for (const { specifier, line } of specs) {
        if (specifier.startsWith('.')) {
          const resolvedTarget = resolve(dirname(filePath), specifier);
          const relToPkg = relative(pkgDirResolved, resolvedTarget);
          if (relToPkg.startsWith('..') || isAbsolute(relToPkg)) {
            violations.push(
              makeViolation(
                rootDir,
                filePath,
                line,
                'dag.relative-escape',
                `Relative specifier "${specifier}" escapes packages/${pkgName}/ into another workspace location.`,
                'Import via a declared @newview/<pkg> workspace specifier instead of relative ../packages/* paths.',
              ),
            );
          }
          continue;
        }

        if (isBrowserCode && NODE_BUILTIN_SPECIFIERS.has(specifier)) {
          violations.push(
            makeViolation(
              rootDir,
              filePath,
              line,
              'browser.node-builtin',
              `Browser module "${relFile}" imports Node.js built-in "${specifier}".`,
              'Keep browser code pure DOM/ES2022; move Node I/O behind serialized RPCs in @newview/engine/protocol and packages/cli/src/hub/.',
            ),
          );
          continue;
        }

        if (specifier.startsWith('@newview/')) {
          const parts = specifier.split('/');
          const basePkg = `${parts[0]}/${parts[1]}`;

          if (basePkg === `@newview/${pkgName}`) {
            violations.push(
              makeViolation(
                rootDir,
                filePath,
                line,
                'dag.self-import',
                `File inside "@newview/${pkgName}" imports its own package specifier "${specifier}".`,
                'Use a relative "./..." import within the same package.',
              ),
            );
            continue;
          }

          if (pkgName === 'ui') {
            if (specifier !== '@newview/core' && specifier !== '@newview/engine/protocol') {
              violations.push(
                makeViolation(
                  rootDir,
                  filePath,
                  line,
                  'browser.forbidden-workspace-import',
                  `Browser package @newview/ui cannot import "${specifier}".`,
                  `Import only from '@newview/engine/protocol' or '@newview/core' inside packages/ui/src/**.`,
                ),
              );
            }
            continue;
          }

          if (isBrowserCode) {
            const allowedHubWeb =
              specifier === '@newview/core' ||
              specifier === '@newview/engine/protocol' ||
              specifier === '@newview/ui' ||
              specifier.startsWith('@newview/ui/');
            if (!allowedHubWeb) {
              violations.push(
                makeViolation(
                  rootDir,
                  filePath,
                  line,
                  'browser.forbidden-workspace-import',
                  `Hub browser bundle "${relFile}" cannot import Node-side workspace specifier "${specifier}".`,
                  `Import only '@newview/ui', '@newview/engine/protocol', or '@newview/core' in packages/cli/src/hub/web/**.`,
                ),
              );
            }
            continue;
          }

          if (!allowedSourcePackages[pkgName].has(basePkg)) {
            violations.push(
              makeViolation(
                rootDir,
                filePath,
                line,
                'dag.import-violation',
                `Source file in "@newview/${pkgName}" cannot import "${specifier}" (violates layer DAG).`,
                `Respect DAG core -> git/github -> index -> engine -> ui -> cli; move shared helpers to @newview/core.`,
              ),
            );
          }
        }
      }
    }
  }

  // Scan browser TS/TSX/CSS/HTML files for forbidden legacy VS Code CSS variables or codicons
  const browserRoots = [
    join(rootDir, 'packages', 'ui', 'src'),
    join(rootDir, 'packages', 'cli', 'src', 'hub', 'web'),
  ];
  for (const bRoot of browserRoots) {
    const assets = walkFiles(bRoot, (_abs, name) => /\.(?:ts|tsx|css|html)$/.test(name));
    for (const assetPath of assets) {
      const raw = readFileSync(assetPath, 'utf8');
      const inspectable = assetPath.endsWith('.html')
        ? raw.replace(/<!--[\s\S]*?-->/g, m => m.replace(/[^\n]/g, ' '))
        : stripCommentsPreservingLines(raw);
      for (const match of inspectable.matchAll(/--vscode-[A-Za-z0-9_-]*|\.codicon\b/g)) {
        violations.push(
          makeViolation(
            rootDir,
            assetPath,
            lineNumberAt(inspectable, match.index),
            'browser.legacy-vscode-token',
            `Forbidden legacy VS Code selector/variable "${match[0]}" found in browser UI source.`,
            'Use neutral --nv-* theme tokens from @newview/ui/styles/tokens.css and inline 24x24 currentColor SVG icons.',
          ),
        );
      }
    }
  }

  return violations;
}

function unquoteYamlScalar(raw) {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Lightweight zero-dependency parser for AAIF `agentskills.io` YAML frontmatter.
 */
export function parseSkillFrontmatter(text) {
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  if (!match) return null;
  const rawYaml = match[1];
  const body = match[2];
  const fields = {};
  const lines = rawYaml.split('\n');
  let currentMapKey = null;

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;
    if (indent === 0) {
      currentMapKey = null;
      const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
      if (!kv) return null;
      const [, key, rest] = kv;
      if (!rest.trim()) {
        fields[key] = {};
        currentMapKey = key;
      } else {
        fields[key] = unquoteYamlScalar(rest);
      }
    } else if (currentMapKey && typeof fields[currentMapKey] === 'object') {
      const sub = /^\s+([A-Za-z0-9._-]+)\s*:\s*(.+)$/.exec(line);
      if (!sub) return null;
      fields[currentMapKey][sub[1]] = unquoteYamlScalar(sub[2]);
    } else {
      return null;
    }
  }

  return { fields, body };
}

export function computeHeadingSlugs(markdownWithoutFences) {
  const slugs = new Set();
  for (const match of markdownWithoutFences.matchAll(/^#{1,6} +(.+)$/gm)) {
    const base = match[1]
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, '')
      .replace(/ /g, '-');
    let id = base;
    for (let index = 1; slugs.has(id); index++) {
      id = `${base}-${index}`;
    }
    slugs.add(id);
  }
  return slugs;
}

function maskFencedCodeBlocks(markdown) {
  return markdown.replace(/^\x60{3,}[^\n]*\n[\s\S]*?^\x60{3,}[^\n]*$/gm, m =>
    m.replace(/[^\n]/g, ' '),
  );
}

function maskInlineCodeSpans(markdown) {
  return markdown.replace(/`[^`\n]+`/g, m => ' '.repeat(m.length));
}

function collectRelativeFileMap(dir) {
  const files = new Map();
  if (!existsSync(dir)) return files;
  for (const abs of walkFiles(dir)) {
    files.set(toPosix(relative(dir, abs)), readFileSync(abs));
  }
  return files;
}

/**
 * Check 2: Skill Parity, `agentskills.io` Spec, Self-Containment & `loadV1` Example Check
 */
export async function checkSkills(rootDir = defaultRoot) {
  const violations = [];
  const canonicalRoot = join(rootDir, 'skills');
  if (!existsSync(canonicalRoot)) {
    violations.push(
      makeViolation(
        rootDir,
        'skills',
        1,
        'skills.missing-root',
        'Canonical skills/ directory does not exist.',
        'Keep canonical Agent Skills under skills/{newview-author,newview-review}.',
      ),
    );
    return violations;
  }

  const skillDirs = readdirSync(canonicalRoot, { withFileTypes: true })
    .filter(e => e.isDirectory())
    .map(e => e.name)
    .sort();

  for (const req of REQUIRED_SKILLS) {
    if (!skillDirs.includes(req)) {
      violations.push(
        makeViolation(
          rootDir,
          `skills/${req}`,
          1,
          'skills.missing-required',
          `Missing required skill directory "skills/${req}".`,
          `Restore skills/${req}/SKILL.md and run: npm run skills:sync`,
        ),
      );
    }
  }

  const canonicalMaps = new Map();

  for (const skillName of skillDirs) {
    const skillDir = resolve(canonicalRoot, skillName);
    const filesMap = collectRelativeFileMap(skillDir);
    canonicalMaps.set(skillName, filesMap);

    // Check LF endings on all non-binary skill files
    for (const [relFile, buf] of filesMap) {
      const absFile = join(skillDir, relFile);
      if (!buf.includes(0) && buf.includes(13)) {
        violations.push(
          makeViolation(
            rootDir,
            absFile,
            1,
            'skills.crlf',
            `Skill file "skills/${skillName}/${relFile}" contains CR (\\r) line endings.`,
            'Run: npm run skills:sync',
          ),
        );
      }
    }

    const skillMdPath = join(skillDir, 'SKILL.md');
    if (!existsSync(skillMdPath)) {
      violations.push(
        makeViolation(
          rootDir,
          skillMdPath,
          1,
          'skills.missing-skill-md',
          `Skill "${skillName}" is missing SKILL.md.`,
          `Create skills/${skillName}/SKILL.md with valid agentskills.io frontmatter.`,
        ),
      );
      continue;
    }

    const rawBytes = readFileSync(skillMdPath);
    if (rawBytes.length >= 3 && rawBytes[0] === 0xef && rawBytes[1] === 0xbb && rawBytes[2] === 0xbf) {
      violations.push(
        makeViolation(
          rootDir,
          skillMdPath,
          1,
          'skills.bom',
          'SKILL.md must be UTF-8 without BOM.',
          `Strip UTF-8 BOM from skills/${skillName}/SKILL.md and run: npm run skills:sync`,
        ),
      );
    }

    const text = rawBytes.toString('utf8');
    const lineCount = text.split('\n').length;
    if (lineCount >= 500) {
      violations.push(
        makeViolation(
          rootDir,
          skillMdPath,
          lineCount,
          'skills.too-long',
          `SKILL.md has ${lineCount} lines (must be < 500 lines per agentskills.io progressive disclosure).`,
          `Move detailed reference material into skills/${skillName}/references/*.md.`,
        ),
      );
    }

    const parsed = parseSkillFrontmatter(text.replace(/\r\n/g, '\n'));
    if (!parsed) {
      violations.push(
        makeViolation(
          rootDir,
          skillMdPath,
          1,
          'skills.invalid-frontmatter',
          `Could not parse YAML frontmatter in skills/${skillName}/SKILL.md.`,
          'Ensure SKILL.md starts with ---\\n...\\n---\\n using standard agentskills.io keys.',
        ),
      );
    } else {
      const { fields } = parsed;
      for (const key of Object.keys(fields)) {
        if (!ALLOWED_SKILL_FRONTMATTER_KEYS.has(key)) {
          violations.push(
            makeViolation(
              rootDir,
              skillMdPath,
              1,
              'skills.unknown-frontmatter-key',
              `Unsupported non-standard frontmatter key "${key}" in skills/${skillName}/SKILL.md.`,
              `Use only standard agentskills.io frontmatter keys (${[...ALLOWED_SKILL_FRONTMATTER_KEYS].join(', ')}).`,
            ),
          );
        }
      }
      if (
        typeof fields.name !== 'string' ||
        fields.name !== skillName ||
        fields.name.length > 64 ||
        !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(fields.name)
      ) {
        violations.push(
          makeViolation(
            rootDir,
            skillMdPath,
            2,
            'skills.invalid-name',
            `Frontmatter name "${String(fields.name)}" must match skill directory "${skillName}".`,
            `Set "name: ${skillName}" in skills/${skillName}/SKILL.md.`,
          ),
        );
      }
      if (
        typeof fields.description !== 'string' ||
        fields.description.length === 0 ||
        fields.description.length > 1024
      ) {
        violations.push(
          makeViolation(
            rootDir,
            skillMdPath,
            3,
            'skills.invalid-description',
            'Skill frontmatter description must be 1..1024 characters.',
            `Provide a clear trigger description (<= 1024 chars) in skills/${skillName}/SKILL.md.`,
          ),
        );
      }
      if (fields.license !== 'Apache-2.0') {
        violations.push(
          makeViolation(
            rootDir,
            skillMdPath,
            4,
            'skills.invalid-license',
            `Expected license "Apache-2.0", got "${String(fields.license)}".`,
            `Set "license: Apache-2.0" in skills/${skillName}/SKILL.md.`,
          ),
        );
      }
      if (
        typeof fields.compatibility !== 'string' ||
        fields.compatibility.length === 0 ||
        fields.compatibility.length > 500
      ) {
        violations.push(
          makeViolation(
            rootDir,
            skillMdPath,
            5,
            'skills.invalid-compatibility',
            'Skill frontmatter compatibility must be 1..500 characters.',
            `Set a concise compatibility summary (<= 500 chars) in skills/${skillName}/SKILL.md.`,
          ),
        );
      }
      if (!fields.metadata || fields.metadata['newview-edition'] !== '1') {
        violations.push(
          makeViolation(
            rootDir,
            skillMdPath,
            6,
            'skills.invalid-edition',
            'Skill metadata must declare newview-edition: "1".',
            `Add metadata:\\n  newview-edition: "1" in skills/${skillName}/SKILL.md.`,
          ),
        );
      }
    }

    // Verify 100% self-containment across all Markdown files inside `skills/<name>/**`
    const mdFiles = walkFiles(skillDir, (_abs, name) => name.endsWith('.md'));
    const mdHeadingMap = new Map();
    for (const mdFile of mdFiles) {
      const mdSource = readFileSync(mdFile, 'utf8');
      const noFences = maskFencedCodeBlocks(mdSource);
      mdHeadingMap.set(resolve(mdFile), { raw: mdSource, noFences, headings: computeHeadingSlugs(noFences) });
    }

    for (const [mdFile, { raw, noFences }] of mdHeadingMap) {
      const verifyMatch = /scripts\/verify-files\.mjs/.exec(raw);
      if (verifyMatch) {
        violations.push(
          makeViolation(
            rootDir,
            mdFile,
            lineNumberAt(raw, verifyMatch.index),
            'skills.non-portable-verifier',
            `Skill file references repo-internal "scripts/verify-files.mjs", which is absent in external repos.`,
            'Use standalone "newview check" CLI commands and self-contained guidance instead of scripts/verify-files.mjs.',
          ),
        );
      }

      const linkable = maskInlineCodeSpans(noFences);
      for (const match of linkable.matchAll(/\[[^\]\n]+\]\((<[^>]+>|[^\s)]+)(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\)/g)) {
        const href = match[1].replace(/^<|>$/g, '');
        if (/^[a-z][a-z\d+.-]*:/i.test(href)) continue;
        const line = lineNumberAt(linkable, match.index);
        const [rawLinkPath, rawFragment] = href.split('#');
        const linkPath = decodeURIComponent(rawLinkPath);
        const fragment = rawFragment !== undefined ? decodeURIComponent(rawFragment) : '';
        const dest = linkPath ? resolve(dirname(mdFile), linkPath) : mdFile;
        const relToSkill = relative(skillDir, dest);

        if (relToSkill.startsWith('..') || isAbsolute(relToSkill)) {
          violations.push(
            makeViolation(
              rootDir,
              mdFile,
              line,
              'skills.link-escape',
              `Relative link "${href}" escapes skills/${skillName}/ and breaks standalone "newview init --with-skills" installs.`,
              `Keep all skill links inside skills/${skillName}/ (inline any required v1 rules into skills/${skillName}/references/).`,
            ),
          );
          continue;
        }

        if (!existsSync(dest)) {
          violations.push(
            makeViolation(
              rootDir,
              mdFile,
              line,
              'skills.broken-link',
              `Relative skill link "${href}" points to a non-existent file.`,
              `Fix the path inside ${toPosix(relative(rootDir, mdFile))} and run: npm run skills:sync`,
            ),
          );
          continue;
        }

        if (fragment && mdHeadingMap.has(dest) && !mdHeadingMap.get(dest).headings.has(fragment)) {
          violations.push(
            makeViolation(
              rootDir,
              mdFile,
              line,
              'skills.broken-heading-link',
              `Relative skill link "${href}" references missing heading "#${fragment}".`,
              `Update the anchor fragment in ${toPosix(relative(rootDir, mdFile))} and run: npm run skills:sync`,
            ),
          );
        }
      }
    }
  }

  // Check byte-exact parity across `.agents/skills`, `.claude/skills`, and (when present) `packages/cli/skills`
  const mirrorRoots = [
    join(rootDir, '.agents', 'skills'),
    join(rootDir, '.claude', 'skills'),
  ];
  const cliSkillsDir = join(rootDir, 'packages', 'cli', 'skills');
  if (existsSync(cliSkillsDir)) {
    mirrorRoots.push(cliSkillsDir);
  }

  for (const mirrorRoot of mirrorRoots) {
    if (!existsSync(mirrorRoot)) {
      violations.push(
        makeViolation(
          rootDir,
          mirrorRoot,
          1,
          'skills.missing-mirror',
          `Skill mirror directory "${toPosix(relative(rootDir, mirrorRoot))}" is missing.`,
          'Run: npm run skills:sync',
        ),
      );
      continue;
    }

    const mirrorSkillNames = readdirSync(mirrorRoot, { withFileTypes: true }).map(e => e.name);
    for (const extraSkill of mirrorSkillNames) {
      if (!canonicalMaps.has(extraSkill)) {
        violations.push(
          makeViolation(
            rootDir,
            join(mirrorRoot, extraSkill),
            1,
            'skills.stale-mirror-entry',
            `Stale mirror entry "${toPosix(relative(rootDir, join(mirrorRoot, extraSkill)))}" does not exist in canonical skills/.`,
            'Run: npm run skills:sync',
          ),
        );
      }
    }

    for (const [skillName, expectedFiles] of canonicalMaps) {
      const mirrorSkillDir = join(mirrorRoot, skillName);
      if (!existsSync(mirrorSkillDir)) {
        violations.push(
          makeViolation(
            rootDir,
            mirrorSkillDir,
            1,
            'skills.missing-mirror-skill',
            `Missing mirrored skill "${toPosix(relative(rootDir, mirrorSkillDir))}".`,
            'Run: npm run skills:sync',
          ),
        );
        continue;
      }

      const actualFiles = collectRelativeFileMap(mirrorSkillDir);
      for (const [relFile, expectedBuf] of expectedFiles) {
        const mirrorFilePath = join(mirrorSkillDir, relFile);
        const actualBuf = actualFiles.get(relFile);
        if (!actualBuf) {
          violations.push(
            makeViolation(
              rootDir,
              mirrorFilePath,
              1,
              'skills.missing-mirror-file',
              `Missing mirrored skill file "${toPosix(relative(rootDir, mirrorFilePath))}".`,
              'Run: npm run skills:sync',
            ),
          );
        } else if (!actualBuf.equals(expectedBuf)) {
          violations.push(
            makeViolation(
              rootDir,
              mirrorFilePath,
              1,
              'skills.mirror-drift',
              `Mirrored skill file "${toPosix(relative(rootDir, mirrorFilePath))}" differs from canonical "skills/${skillName}/${relFile}".`,
              'Edit skills ONLY in canonical skills/ and run: npm run skills:sync',
            ),
          );
        }
      }

      for (const actualRel of actualFiles.keys()) {
        if (!expectedFiles.has(actualRel)) {
          violations.push(
            makeViolation(
              rootDir,
              join(mirrorSkillDir, actualRel),
              1,
              'skills.extra-mirror-file',
              `Stale extra file "${toPosix(relative(rootDir, join(mirrorSkillDir, actualRel)))}" in skill mirror.`,
              'Run: npm run skills:sync',
            ),
          );
        }
      }
    }
  }

  // Validate YAML fenced blocks in `skills/newview-author/references/guide-format.md` via `@newview/core` `loadV1` when built
  const guideFormatPath = join(
    rootDir,
    'skills',
    'newview-author',
    'references',
    'guide-format.md',
  );
  const coreDistPath = join(rootDir, 'packages', 'core', 'dist', 'index.js');
  if (existsSync(guideFormatPath) && existsSync(coreDistPath)) {
    const coreMod = await import(pathToFileURL(coreDistPath).href);
    const guideFormatText = readFileSync(guideFormatPath, 'utf8');
    const yamlBlocks = [
      ...guideFormatText.matchAll(/^```yaml[^\n]*\n([\s\S]*?)^```[ \t]*$/gm),
    ];

    if (yamlBlocks.length === 0) {
      violations.push(
        makeViolation(
          rootDir,
          guideFormatPath,
          1,
          'skills.missing-guide-example',
          'Expected at least one fenced ```yaml worked example in guide-format.md.',
          'Keep "## 6. Complete Minimal Worked Example" with a valid v1 guide YAML block in skills/newview-author/references/guide-format.md.',
        ),
      );
    }

    for (const blockMatch of yamlBlocks) {
      const yamlBody = blockMatch[1];
      const startLine = lineNumberAt(guideFormatText, blockMatch.index);
      try {
        coreMod.loadV1('guide', yamlBody);
        if (typeof coreMod.scanGuideSecrets === 'function') {
          const secrets = coreMod.scanGuideSecrets(yamlBody);
          if (secrets.length > 0) {
            violations.push(
              makeViolation(
                rootDir,
                guideFormatPath,
                startLine,
                'skills.example-secret',
                `Worked YAML example triggered secret scanner (${secrets[0].code}).`,
                'Replace synthetic credential-like tokens in guide-format.md examples.',
              ),
            );
          }
        }
      } catch (err) {
        violations.push(
          makeViolation(
            rootDir,
            guideFormatPath,
            startLine,
            'skills.invalid-guide-example',
            `YAML fenced block in guide-format.md failed @newview/core loadV1('guide'): ${err instanceof Error ? err.message : String(err)}`,
            'Ensure every ```yaml block in skills/newview-author/references/guide-format.md is a complete valid v1 guide document.',
          ),
        );
      }
    }

    const sec6 = /## 6\. Complete Minimal Worked Example[\s\S]*?```yaml\n([\s\S]*?)```/.exec(
      guideFormatText,
    );
    if (!sec6) {
      violations.push(
        makeViolation(
          rootDir,
          guideFormatPath,
          1,
          'skills.missing-retry-limit-example',
          'Missing "## 6. Complete Minimal Worked Example" YAML block in guide-format.md.',
          'Preserve "## 6. Complete Minimal Worked Example" with id: retry-limit in skills/newview-author/references/guide-format.md.',
        ),
      );
    } else {
      try {
        const parsedSec6 = coreMod.loadV1('guide', sec6[1]);
        if (parsedSec6.id !== 'retry-limit') {
          violations.push(
            makeViolation(
              rootDir,
              guideFormatPath,
              lineNumberAt(guideFormatText, sec6.index),
              'skills.wrong-worked-example-id',
              `Expected worked example id "retry-limit", got "${String(parsedSec6.id)}".`,
              'Keep id: retry-limit in "## 6. Complete Minimal Worked Example".',
            ),
          );
        }
      } catch {
        // Reported by block loop above
      }
    }
  }

  return violations;
}

function resolveGitBinarySafe() {
  const exeName = process.platform === 'win32' ? 'git.exe' : 'git';
  const pathEnv = process.env.PATH ?? process.env.Path ?? '';
  for (const rawDir of pathEnv.split(delimiter).filter(Boolean)) {
    const cleaned = rawDir.trim().replace(/^"(.*)"$/, '$1');
    if (!cleaned || !isAbsolute(cleaned)) continue;
    const candidate = join(cleaned, exeName);
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    } catch {
      // Skip unreadable entry
    }
  }
  const fallbacks =
    process.platform === 'win32'
      ? [
          'C:\\Program Files\\Git\\cmd\\git.exe',
          'C:\\Program Files\\Git\\bin\\git.exe',
          'C:\\Program Files (x86)\\Git\\cmd\\git.exe',
        ]
      : ['/usr/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git'];
  for (const fb of fallbacks) {
    try {
      if (existsSync(fb) && statSync(fb).isFile()) return fb;
    } catch {
      // Continue
    }
  }
  return null;
}

function safeGitEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !/^GIT_/i.test(k)) env[k] = v;
  }
  env.GIT_OPTIONAL_LOCKS = '0';
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
  env.GIT_TERMINAL_PROMPT = '0';
  env.LC_ALL = 'C';
  if (process.platform === 'win32') {
    env.NoDefaultCurrentDirectoryInExePath = '1';
  }
  return env;
}

export function listMarkdownFiles(directory = defaultRoot) {
  const gitBin = resolveGitBinarySafe();
  if (gitBin && existsSync(join(directory, '.git'))) {
    const res = spawnSync(
      gitBin,
      ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
      {
        cwd: directory,
        env: safeGitEnv(),
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
      },
    );
    if (!res.error && res.status === 0 && typeof res.stdout === 'string') {
      return res.stdout
        .split('\0')
        .filter(rel => rel.endsWith('.md'))
        .map(rel => join(directory, rel))
        .filter(p => existsSync(p) && statSync(p).isFile());
    }
  }

  const ignoredDirs = new Set(['node_modules', '.git', 'dist', '.worktrees', '.newview-packs']);
  function scan(dir) {
    const out = [];
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      if (ignoredDirs.has(item.name)) continue;
      const abs = join(dir, item.name);
      if (item.isDirectory()) out.push(...scan(abs));
      else if (item.isFile() && item.name.endsWith('.md')) out.push(abs);
    }
    return out;
  }
  return scan(directory);
}

/**
 * Shared Markdown relative link & heading validator used by both `check-harness.mjs` and `test/repository.test.mjs`.
 * Gracefully skips `docs/*` links ONLY when the root `docs/` directory has not been merged yet; once `docs/` exists,
 * every `docs/*` link and `#heading` fragment is strictly enforced.
 */
export function validateMarkdownLinks(rootDir = defaultRoot) {
  const resolvedRoot = resolve(rootDir);
  const docsDir = resolve(resolvedRoot, 'docs');
  const docsDirExists = existsSync(docsDir);

  const documents = new Map();
  for (const file of listMarkdownFiles(resolvedRoot)) {
    const raw = readFileSync(file, 'utf8');
    const noFences = maskFencedCodeBlocks(raw);
    documents.set(resolve(file), {
      noFences,
      headings: computeHeadingSlugs(noFences),
    });
  }

  const violations = [];
  for (const [file, { noFences }] of documents) {
    const linkable = maskInlineCodeSpans(noFences);
    for (const match of linkable.matchAll(/\[[^\]\n]+\]\((<[^>]+>|[^\s)]+)(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\)/g)) {
      const href = match[1].replace(/^<|>$/g, '');
      if (/^[a-z][a-z\d+.-]*:/i.test(href)) continue;
      const line = lineNumberAt(linkable, match.index);
      const [rawPath, rawFragment] = href.split('#');
      const linkPath = decodeURIComponent(rawPath);
      const fragment = rawFragment !== undefined ? decodeURIComponent(rawFragment) : '';
      const dest = linkPath ? resolve(dirname(file), linkPath) : file;

      if (!docsDirExists && (dest === docsDir || dest.startsWith(docsDir + sep))) {
        continue;
      }

      if (!existsSync(dest)) {
        violations.push({
          ...makeViolation(
            resolvedRoot,
            file,
            line,
            'docs.broken-link',
            `Broken relative Markdown link "${href}" (target file does not exist).`,
            `Update "${href}" in ${toPosix(relative(resolvedRoot, file))} to an existing relative path.`,
          ),
          href,
        });
        continue;
      }

      if (fragment && documents.has(dest) && !documents.get(dest).headings.has(fragment)) {
        violations.push({
          ...makeViolation(
            resolvedRoot,
            file,
            line,
            'docs.broken-heading-link',
            `Broken Markdown heading anchor "${href}" ("#${fragment}" not found in ${toPosix(relative(resolvedRoot, dest))}).`,
            `Match the exact lowercase GFM heading slug in ${toPosix(relative(resolvedRoot, dest))}.`,
          ),
          href,
        });
      }
    }
  }

  return violations;
}

/**
 * Check 3: `AGENTS.md`, `CLAUDE.md`, `.claude/settings.json`, `npm run` scripts & Markdown Links
 */
export function checkAgentMapAndMarkdownLinks(rootDir = defaultRoot) {
  const violations = [];
  const agentsPath = join(rootDir, 'AGENTS.md');
  const claudePath = join(rootDir, 'CLAUDE.md');
  const claudeSettingsPath = join(rootDir, '.claude', 'settings.json');
  const rootPkgPath = join(rootDir, 'package.json');

  const pkgScripts = existsSync(rootPkgPath)
    ? new Set(Object.keys(JSON.parse(readFileSync(rootPkgPath, 'utf8')).scripts ?? {}))
    : new Set();
  const isPostMergeScripts = pkgScripts.has('harness:check');

  if (!existsSync(agentsPath)) {
    violations.push(
      makeViolation(
        rootDir,
        agentsPath,
        1,
        'harness.missing-agents-md',
        'Missing root AGENTS.md navigation map.',
        'Create AGENTS.md (<= 150 lines) documenting the 7-package DAG, canonical commands, invariants, and docs pointers.',
      ),
    );
  } else {
    const rawAgents = readFileSync(agentsPath, 'utf8');
    if (rawAgents.includes('\r')) {
      violations.push(
        makeViolation(
          rootDir,
          agentsPath,
          1,
          'harness.crlf',
          'AGENTS.md contains CR (\\r) line endings.',
          'Normalize AGENTS.md to LF (\\n) line endings.',
        ),
      );
    }
    const lineCount = rawAgents.endsWith('\n')
      ? rawAgents.slice(0, -1).split('\n').length
      : rawAgents.split('\n').length;
    if (lineCount > 150) {
      violations.push(
        makeViolation(
          rootDir,
          agentsPath,
          151,
          'harness.agents-md-too-long',
          `AGENTS.md is ${lineCount} lines (exceeds the 150-line progressive-disclosure cap).`,
          'Keep AGENTS.md <= 150 lines as a high-signal map and move detailed prose into docs/*.md.',
        ),
      );
    }

    for (const m of rawAgents.matchAll(/\bnpm run ([A-Za-z0-9:_-]+)/g)) {
      const scriptName = m[1];
      const allowed =
        pkgScripts.has(scriptName) ||
        (!isPostMergeScripts && PREMERGE_ALLOWED_NPM_SCRIPTS.has(scriptName));
      if (!allowed) {
        violations.push(
          makeViolation(
            rootDir,
            agentsPath,
            lineNumberAt(rawAgents, m.index),
            'harness.unknown-npm-script',
            `AGENTS.md references unknown npm script "npm run ${scriptName}".`,
            `Add "${scriptName}" to root package.json#scripts or update AGENTS.md.`,
          ),
        );
      }
    }
  }

  if (!existsSync(claudePath)) {
    violations.push(
      makeViolation(
        rootDir,
        claudePath,
        1,
        'harness.missing-claude-md',
        'Missing root CLAUDE.md shim.',
        'Create CLAUDE.md importing @AGENTS.md so Claude Code loads AGENTS.md without drift.',
      ),
    );
  } else {
    const rawClaude = readFileSync(claudePath, 'utf8');
    if (rawClaude.includes('\r')) {
      violations.push(
        makeViolation(
          rootDir,
          claudePath,
          1,
          'harness.crlf',
          'CLAUDE.md contains CR (\\r) line endings.',
          'Normalize CLAUDE.md to LF (\\n) line endings.',
        ),
      );
    }
    const noFences = maskInlineCodeSpans(maskFencedCodeBlocks(rawClaude));
    if (!/(?:^|\n)\s*@AGENTS\.md(?:\s|$)/.test(noFences)) {
      violations.push(
        makeViolation(
          rootDir,
          claudePath,
          1,
          'harness.claude-missing-import',
          'CLAUDE.md does not import @AGENTS.md.',
          'Place "@AGENTS.md" at the top of CLAUDE.md instead of duplicating instructions.',
        ),
      );
    }

    for (const m of rawClaude.matchAll(/\bnpm run ([A-Za-z0-9:_-]+)/g)) {
      const scriptName = m[1];
      const allowed =
        pkgScripts.has(scriptName) ||
        (!isPostMergeScripts && PREMERGE_ALLOWED_NPM_SCRIPTS.has(scriptName));
      if (!allowed) {
        violations.push(
          makeViolation(
            rootDir,
            claudePath,
            lineNumberAt(rawClaude, m.index),
            'harness.unknown-npm-script',
            `CLAUDE.md references unknown npm script "npm run ${scriptName}".`,
            `Add "${scriptName}" to root package.json#scripts or update CLAUDE.md.`,
          ),
        );
      }
    }
  }

  if (!existsSync(claudeSettingsPath)) {
    violations.push(
      makeViolation(
        rootDir,
        claudeSettingsPath,
        1,
        'harness.missing-claude-settings',
        'Missing .claude/settings.json declarative permissions config.',
        'Create .claude/settings.json with cross-platform permissions.{allow,ask,deny} rules.',
      ),
    );
  } else {
    const rawSettings = readFileSync(claudeSettingsPath, 'utf8');
    if (rawSettings.includes('\r')) {
      violations.push(
        makeViolation(
          rootDir,
          claudeSettingsPath,
          1,
          'harness.crlf',
          '.claude/settings.json contains CR (\\r) line endings.',
          'Normalize .claude/settings.json to LF (\\n) line endings.',
        ),
      );
    }
    try {
      const settings = JSON.parse(rawSettings);
      if ('hooks' in settings) {
        violations.push(
          makeViolation(
            rootDir,
            claudeSettingsPath,
            findJsonKeyLine(rawSettings, 'hooks'),
            'harness.fragile-claude-hooks',
            '.claude/settings.json must not define shell-fragile hooks across Windows/POSIX.',
            'Remove "hooks" from .claude/settings.json and rely on declarative permissions + npm run harness:check.',
          ),
        );
      }
      const perms = settings.permissions;
      if (
        !perms ||
        !Array.isArray(perms.allow) ||
        !Array.isArray(perms.ask) ||
        !Array.isArray(perms.deny)
      ) {
        violations.push(
          makeViolation(
            rootDir,
            claudeSettingsPath,
            1,
            'harness.invalid-claude-permissions',
            '.claude/settings.json must declare permissions.allow, permissions.ask, and permissions.deny arrays.',
            'Define permissions.{allow,ask,deny} in .claude/settings.json.',
          ),
        );
      }
    } catch (err) {
      violations.push(
        makeViolation(
          rootDir,
          claudeSettingsPath,
          1,
          'harness.invalid-claude-settings-json',
          `.claude/settings.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
          'Fix JSON syntax in .claude/settings.json.',
        ),
      );
    }
  }

  violations.push(...validateMarkdownLinks(rootDir));
  return violations;
}

export async function runHarnessChecks(rootDir = defaultRoot) {
  const started = performance.now();
  const violations = [
    ...checkPackageLayerDag(rootDir),
    ...(await checkSkills(rootDir)),
    ...checkAgentMapAndMarkdownLinks(rootDir),
  ];
  const elapsedMs = Math.round(performance.now() - started);
  return {
    ok: violations.length === 0,
    elapsedMs,
    violations,
  };
}

const isMain =
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  const result = await runHarnessChecks(defaultRoot);
  if (!result.ok) {
    console.error(`Harness check failed with ${result.violations.length} violation(s):`);
    for (const v of result.violations) {
      console.error(`  ${formatViolation(v)}`);
    }
    process.exitCode = 1;
  } else {
    console.log(`Harness check passed (DAG, browser isolation, skills, AGENTS.md & Markdown links) in ${result.elapsedMs}ms.`);
  }
}
