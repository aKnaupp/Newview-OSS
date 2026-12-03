#!/usr/bin/env node
/**
 * Self-contained build for `@newview/cli` + Local Review Hub:
 * 1. Emits TypeScript declarations (`dist/index.d.ts`, pruning internal `.d.ts` and `.tsbuildinfo` artifacts).
 * 2. Bundles `dist/index.js`, `dist/cli.js` (fast-path cold-start), and `dist/newviewWorker.js` (ESM worker)
 *    in a single code-split ESM pass (`chunkNames: 'chunk-[hash]'` flat in `dist/` so `import.meta.url`
 *    relative resolution for `./o200kTokenizer.cjs`, `./schemas`, and `../skills` works in zero-`node_modules` tarballs).
 * 3. Bundles unshipped `dist/testing.js` for internal Hub integration tests (excluded from `package.json#files`).
 * 4. Bundles lazy `dist/o200kTokenizer.cjs` (`gpt-tokenizer/encoding/o200k_base`) and `meta-hub-web.json` SPA
 *    with Shiki pruned to 4 themes (`pierre-dark`/`pierre-light` + `github-dark`/`github-light`), ~46 common
 *    developer grammars, JS RegExp engine (zero WASM bloat), and a dynamic plain-text fallback grammar proxy.
 * 5. Copies `spec/v1` `.schema.json` files -> `dist/schemas/`, `skills/` -> `packages/cli/skills/`, and root
 *    `README.md`, `LICENSE`, `NOTICE`, and `THIRD_PARTY_NOTICES.txt` into `packages/cli/`.
 */
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { bundledLanguagesInfo } from 'shiki/langs';

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(cliRoot, '../..');
const distDir = join(cliRoot, 'dist');
const hubWebDist = join(distDir, 'hub-web');
const schemasDist = join(distDir, 'schemas');

rmSync(distDir, { recursive: true, force: true });
rmSync(join(cliRoot, 'tsconfig.tsbuildinfo'), { force: true });
mkdirSync(hubWebDist, { recursive: true });
mkdirSync(schemasDist, { recursive: true });

// 1. Emit public TypeScript declaration (`dist/index.d.ts`) and prune internal `.d.ts` / `.tsbuildinfo` files
const tscJs = resolve(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc');
execFileSync(
  process.execPath,
  [tscJs, '-p', join(cliRoot, 'tsconfig.json'), '--emitDeclarationOnly', '--declaration', '--declarationMap', 'false'],
  {
    cwd: cliRoot,
    stdio: 'inherit',
  },
);

rmSync(join(cliRoot, 'tsconfig.tsbuildinfo'), { force: true });
for (const entry of readdirSync(distDir, { withFileTypes: true })) {
  const target = join(distDir, entry.name);
  if (entry.isDirectory() && entry.name !== 'hub-web' && entry.name !== 'schemas') {
    rmSync(target, { recursive: true, force: true });
  } else if (entry.isFile() && entry.name !== 'index.d.ts') {
    rmSync(target, { force: true });
  }
}

// 2. Unified ESM code-split build for `dist/index.js`, `dist/cli.js`, and `dist/newviewWorker.js`
const cliAndWorkerMeta = await esbuild.build({
  entryPoints: {
    index: join(cliRoot, 'src/index.ts'),
    cli: join(cliRoot, 'src/cli.ts'),
    newviewWorker: join(repoRoot, 'packages/engine/src/newviewWorker.ts'),
  },
  bundle: true,
  splitting: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  outdir: distDir,
  entryNames: '[name]',
  chunkNames: 'chunk-[hash]',
  minifySyntax: true,
  metafile: true,
  sourcemap: false,
  external: ['./o200kTokenizer.cjs', 'gpt-tokenizer/encoding/o200k_base'],
  banner: {
    js: "import { createRequire as __nvCreateRequire } from 'node:module'; const require = __nvCreateRequire(import.meta.url);",
  },
});
writeFileSync(join(distDir, 'meta-cli.json'), JSON.stringify(cliAndWorkerMeta.metafile, null, 2), 'utf8');

// Guarantee `#!/usr/bin/env node` is strictly at byte 0 of `dist/cli.js` for POSIX `execve`
const cliWrapperPath = join(distDir, 'cli.js');
const rawCliJs = readFileSync(cliWrapperPath, 'utf8').replace(/^#!.*\r?\n/gm, '');
writeFileSync(cliWrapperPath, `#!/usr/bin/env node\n${rawCliJs}`, 'utf8');
try {
  chmodSync(cliWrapperPath, 0o755);
} catch {
  // Windows ignores POSIX mode bits cleanly
}

// 3. Bundle unshipped `dist/testing.js` for repository integration tests (excluded from `package.json#files`)
await esbuild.build({
  entryPoints: [join(cliRoot, 'src/testing.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  outfile: join(distDir, 'testing.js'),
  sourcemap: false,
  external: ['./o200kTokenizer.cjs', 'gpt-tokenizer/encoding/o200k_base'],
  banner: {
    js: "import { createRequire as __nvCreateRequire } from 'node:module'; const require = __nvCreateRequire(import.meta.url);",
  },
});

// 4. Bundle lazy `dist/o200kTokenizer.cjs` (`gpt-tokenizer/encoding/o200k_base`)
const tokenizerMeta = await esbuild.build({
  stdin: {
    contents: "module.exports = require('gpt-tokenizer/encoding/o200k_base');",
    resolveDir: repoRoot,
    loader: 'js',
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  outfile: join(distDir, 'o200kTokenizer.cjs'),
  metafile: true,
  sourcemap: false,
  minifySyntax: true,
});
writeFileSync(join(distDir, 'meta-tokenizer.json'), JSON.stringify(tokenizerMeta.metafile, null, 2), 'utf8');

// 5. Build curated Shiki & `@pierre/theming` pruning plugin for Hub Browser SPA
const CURATED_LANG_REQUESTS = [
  'typescript',
  'tsx',
  'javascript',
  'jsx',
  'json',
  'jsonc',
  'json5',
  'yaml',
  'yml',
  'toml',
  'markdown',
  'mdx',
  'html',
  'css',
  'scss',
  'less',
  'python',
  'go',
  'rust',
  'java',
  'kotlin',
  'c',
  'cpp',
  'objective-cpp',
  'csharp',
  'ruby',
  'php',
  'swift',
  'scala',
  'sql',
  'graphql',
  'proto',
  'hcl',
  'terraform',
  'dockerfile',
  'makefile',
  'shellscript',
  'zsh',
  'powershell',
  'bat',
  'cmd',
  'dotenv',
  'codeowners',
  'diff',
  'xml',
  'ini',
  'nginx',
  'vue',
  'svelte',
];

function createShikiPrunePlugin() {
  const byKey = new Map();
  for (const info of bundledLanguagesInfo) {
    byKey.set(info.id, info);
    for (const alias of info.aliases ?? []) {
      byKey.set(alias, info);
    }
  }

  const selectedIds = new Set();
  for (const req of CURATED_LANG_REQUESTS) {
    const info = byKey.get(req);
    if (!info) {
      throw new Error(`Curated Shiki language "${req}" was not found in shiki/langs bundledLanguagesInfo.`);
    }
    selectedIds.add(info.id);
  }

  const selectedInfos = [...selectedIds]
    .sort()
    .map(id => bundledLanguagesInfo.find(i => i.id === id))
    .filter(Boolean);

  const loaderLines = [];
  const mappingLines = [];
  for (const info of selectedInfos) {
    const varName = `__lang_${info.id.replace(/[^A-Za-z0-9_]/g, '_')}`;
    loaderLines.push(`const ${varName} = () => import('@shikijs/langs/${info.id}');`);
    mappingLines.push(`  ${JSON.stringify(info.id)}: ${varName},`);
    for (const alias of info.aliases ?? []) {
      mappingLines.push(`  ${JSON.stringify(alias)}: ${varName},`);
    }
  }

  const virtualShikiLangsSource = [
    ...loaderLines,
    'const baseBundledLanguages = {',
    ...mappingLines,
    '};',
    'const RESERVED_PROPS = new Set(["default", "__esModule", "then", "toJSON"]);',
    'function makePlainTextLoader(lang) {',
    '  const safeName = String(lang);',
    '  return () => Promise.resolve({ default: [{ name: safeName, scopeName: "text.plain", patterns: [] }] });',
    '}',
    'export const bundledLanguagesBase = baseBundledLanguages;',
    'export const bundledLanguagesAlias = baseBundledLanguages;',
    `export const bundledLanguagesInfo = ${JSON.stringify(selectedInfos)};`,
    'export const bundledLanguages = new Proxy(baseBundledLanguages, {',
    '  has(target, prop) {',
    '    if (prop in target) return true;',
    '    return typeof prop === "string" && prop.length > 0 && !RESERVED_PROPS.has(prop);',
    '  },',
    '  getOwnPropertyDescriptor(target, prop) {',
    '    const own = Reflect.getOwnPropertyDescriptor(target, prop);',
    '    if (own) return own;',
    '    if (typeof prop === "string" && prop.length > 0 && !RESERVED_PROPS.has(prop)) {',
    '      return { configurable: true, enumerable: false, writable: false, value: makePlainTextLoader(prop) };',
    '    }',
    '    return undefined;',
    '  },',
    '  get(target, prop, receiver) {',
    '    if (prop in target) return Reflect.get(target, prop, receiver);',
    '    if (typeof prop === "string" && prop.length > 0 && !RESERVED_PROPS.has(prop)) {',
    '      return makePlainTextLoader(prop);',
    '    }',
    '    return undefined;',
    '  },',
    '});',
  ].join('\n');

  const virtualPierreThemesSource = [
    "import { createThemeCollection } from './modules/createThemeCollection.js';",
    "import { createTheme } from './modules/createTheme.js';",
    'const pierreThemes = createThemeCollection({',
    '  themes: [',
    "    createTheme({ name: 'pierre-dark', collection: 'pierre', colorScheme: 'dark', displayName: 'Pierre Dark', load: () => import('@pierre/theme/pierre-dark') }),",
    "    createTheme({ name: 'pierre-light', collection: 'pierre', colorScheme: 'light', displayName: 'Pierre Light', load: () => import('@pierre/theme/pierre-light') }),",
    '  ],',
    '});',
    'const shikiThemes = createThemeCollection({',
    '  themes: [',
    "    createTheme({ name: 'github-dark', collection: 'shiki', colorScheme: 'dark', displayName: 'GitHub Dark', load: () => import('@shikijs/themes/github-dark') }),",
    "    createTheme({ name: 'github-light', collection: 'shiki', colorScheme: 'light', displayName: 'GitHub Light', load: () => import('@shikijs/themes/github-light') }),",
    '  ],',
    '});',
    'const themes = createThemeCollection({ themes: [pierreThemes, shikiThemes] });',
    'export { createTheme, pierreThemes, shikiThemes, themes };',
  ].join('\n');

  return {
    name: 'nv-shiki-prune',
    setup(build) {
      build.onResolve({ filter: /^shiki\/langs$/ }, () => ({
        path: 'virtual:shiki-langs',
        namespace: 'nv-shiki-prune',
      }));
      build.onResolve({ filter: /^@pierre\/theming\/themes$/ }, () => ({
        path: 'virtual:pierre-themes',
        namespace: 'nv-shiki-prune',
      }));
      build.onResolve({ filter: /^@pierre\/highlights$/ }, () => ({
        path: 'virtual:highlights-stub',
        namespace: 'nv-shiki-prune',
      }));
      build.onResolve({ filter: /^@pierre\/highlights\/themes\/loader$/ }, () => ({
        path: 'virtual:highlights-themes-empty',
        namespace: 'nv-shiki-prune',
      }));
      build.onResolve({ filter: /^shiki\/wasm$/ }, () => ({
        path: 'virtual:shiki-wasm-stub',
        namespace: 'nv-shiki-prune',
      }));
      build.onResolve({ filter: /^shiki\/engine\/oniguruma$/ }, () => ({
        path: 'virtual:shiki-onig-stub',
        namespace: 'nv-shiki-prune',
      }));

      build.onLoad({ filter: /.*/, namespace: 'nv-shiki-prune' }, args => {
        if (args.path === 'virtual:shiki-langs') {
          return {
            contents: virtualShikiLangsSource,
            loader: 'js',
            resolveDir: repoRoot,
          };
        }
        if (args.path === 'virtual:pierre-themes') {
          return {
            contents: virtualPierreThemesSource,
            loader: 'js',
            resolveDir: resolve(repoRoot, 'node_modules/@pierre/theming/dist'),
          };
        }
        if (args.path === 'virtual:highlights-stub') {
          return {
            contents: [
              "export function codeToTokens() { throw new Error('@pierre/highlights is not bundled; use shiki-js.'); }",
              'export function isSupportedLanguage() { return false; }',
              'export function isRegisteredLanguage() { return false; }',
              'export function registerLanguages() {}',
              'export class LiveTokenizer {}',
            ].join('\n'),
            loader: 'js',
          };
        }
        if (args.path === 'virtual:highlights-themes-empty') {
          return {
            contents: 'export const themes = {};',
            loader: 'js',
          };
        }
        if (args.path === 'virtual:shiki-wasm-stub') {
          return {
            contents: 'export default undefined;',
            loader: 'js',
          };
        }
        if (args.path === 'virtual:shiki-onig-stub') {
          return {
            contents:
              "export function createOnigurumaEngine() { throw new Error('shiki-wasm is not bundled; use shiki-js.'); }",
            loader: 'js',
          };
        }
        return null;
      });
    },
  };
}

// 6. Bundle Hub Browser SPA (`dist/hub-web/hub.js` + `dist/hub-web/hub.css` + lazy `dist/hub-web/chunks/*.js`)
const hubWebMeta = await esbuild.build({
  entryPoints: {
    hub: join(cliRoot, 'src/hub/web/entryHub.tsx'),
  },
  bundle: true,
  splitting: true,
  platform: 'browser',
  format: 'esm',
  target: ['es2022', 'chrome115', 'firefox115', 'safari16'],
  outdir: hubWebDist,
  entryNames: '[name]',
  chunkNames: 'chunks/[name]-[hash]',
  metafile: true,
  sourcemap: false,
  minify: true,
  plugins: [createShikiPrunePlugin()],
  define: {
    'process.env.NODE_ENV': '"production"',
  },
});
writeFileSync(join(distDir, 'meta-hub-web.json'), JSON.stringify(hubWebMeta.metafile, null, 2), 'utf8');

// Copy static Hub web assets
copyFileSync(join(cliRoot, 'src/hub/web/index.html'), join(hubWebDist, 'index.html'));
copyFileSync(join(cliRoot, 'src/hub/web/manifest.webmanifest'), join(hubWebDist, 'manifest.webmanifest'));
copyFileSync(
  join(repoRoot, 'packages/ui/src/assets/newview-icon.svg'),
  join(hubWebDist, 'newview-icon.svg'),
);
copyFileSync(
  join(repoRoot, 'packages/ui/src/assets/icon-192.png'),
  join(hubWebDist, 'icon-192.png'),
);
copyFileSync(
  join(repoRoot, 'packages/ui/src/assets/icon-512.png'),
  join(hubWebDist, 'icon-512.png'),
);

// 7. Copy `spec/v1/**/*.schema.json` -> `dist/schemas/`
function copySchemasRecursive(srcDir, dstDir) {
  mkdirSync(dstDir, { recursive: true });
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = join(srcDir, entry.name);
    const dstPath = join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copySchemasRecursive(srcPath, dstPath);
    } else if (entry.isFile() && entry.name.endsWith('.schema.json')) {
      copyFileSync(srcPath, dstPath);
    }
  }
}
copySchemasRecursive(join(repoRoot, 'spec/v1'), schemasDist);

// Copy bundled skills (`skills/` -> `packages/cli/skills/`)
const repoSkillsDir = join(repoRoot, 'skills');
const cliSkillsDir = join(cliRoot, 'skills');
if (existsSync(repoSkillsDir)) {
  rmSync(cliSkillsDir, { recursive: true, force: true });
  cpSync(repoSkillsDir, cliSkillsDir, { recursive: true });
}

// Copy root README.md and legal notices into `packages/cli/` so `npm pack` ships complete docs & licensing
for (const fileName of ['README.md', 'LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.txt']) {
  const src = join(repoRoot, fileName);
  if (existsSync(src)) {
    copyFileSync(src, join(cliRoot, fileName));
  }
}

console.log('Built @newview/cli + Local Review Hub bundles cleanly into packages/cli/dist/.');
