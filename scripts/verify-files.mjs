import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { documentKinds, parseV1, validateDocument } from '../test/support/schema.mjs';
import { scanGuideSecrets } from '../test/support/secrets.mjs';

function verifySingleFile(kind, path) {
  try {
    const bytes = readFileSync(path);
    const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    let document;
    let invalidSource;
    try {
      document = parseV1(source, kind);
    } catch (error) {
      if (error.code === 'UNSUPPORTED_EDITION') throw error;
      invalidSource = error;
    }
    if (kind === 'guide') {
      const findings = scanGuideSecrets(source, { file: path });
      if (findings.length) {
        for (const { line, column, rule } of findings) {
          console.error(`${path}:${line}:${column} secret.detected (${rule})`);
        }
        process.exitCode = 1;
        return;
      }
    }
    if (invalidSource) throw invalidSource;
    validateDocument(kind, document);
    console.log(`Verified ${kind}: ${path}`);
  } catch (error) {
    console.error(`${path}: ${error.message}`);
    if (error.code === 'UNSUPPORTED_EDITION' || error.code === 'INCONCLUSIVE_NAVIGATION_BUDGET') {
      process.exitCode ??= 2;
    } else {
      process.exitCode = 1;
    }
  }
}

function collectGuidesRecursive(dir, out = []) {
  let entries;
  try {
    const lst = lstatSync(dir);
    if (lst.isSymbolicLink() || !lst.isDirectory()) return out;
    entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectGuidesRecursive(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.newview.yaml')) {
      out.push(full);
    }
  }
  return out;
}

function verifyRepoNewviewDirectory(cwd) {
  const configPath = join(cwd, '.newview', 'config.yaml');
  if (existsSync(configPath) && !lstatSync(configPath).isSymbolicLink()) {
    verifySingleFile('config', configPath);
  }
  const locksDir = join(cwd, '.newview', 'locks');
  if (existsSync(locksDir) && !lstatSync(locksDir).isSymbolicLink()) {
    const lockFiles = readdirSync(locksDir, { withFileTypes: true })
      .filter(entry => !entry.isSymbolicLink() && entry.isFile() && entry.name.endsWith('.yaml'))
      .map(entry => join(locksDir, entry.name))
      .sort();
    for (const lockFile of lockFiles) {
      verifySingleFile('lock', lockFile);
    }
  }
  const reviewsDir = join(cwd, '.newview', 'reviews');
  const guideFiles = collectGuidesRecursive(reviewsDir);
  for (const guideFile of guideFiles) {
    verifySingleFile('guide', guideFile);
  }
}

// Bootstrap conformance check for Newview documents.
// With no arguments (or when `.newview/reviews/` has 0 `*.newview.yaml` files on a `guide` glob),
// validates `.newview/config.yaml`, `.newview/locks/*.yaml`, and any `.newview/reviews/**/*.newview.yaml`.
const args = process.argv.slice(2);
if (args.length === 0) {
  verifyRepoNewviewDirectory(process.cwd());
} else {
  const [kind, ...paths] = args;
  const isUnmatchedGuideGlob =
    kind === 'guide' &&
    (paths.length === 0 || (paths.length === 1 && paths[0].includes('*') && !existsSync(paths[0])));
  if (isUnmatchedGuideGlob && existsSync(join(process.cwd(), '.newview'))) {
    verifyRepoNewviewDirectory(process.cwd());
  } else if (!documentKinds.includes(kind) || !paths.length) {
    console.error(`Usage: node scripts/verify-files.mjs [<${documentKinds.join('|')}> <file> [file ...]]`);
    process.exitCode = 2;
  } else {
    for (const path of paths) {
      verifySingleFile(kind, path);
    }
  }
}
