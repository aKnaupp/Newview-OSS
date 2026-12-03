import { copyFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const specDir = resolve(pkgRoot, '../../spec/v1');
const outDir = join(pkgRoot, 'dist/schemas');

const REQUIRED_SCHEMAS = [
  'guide.schema.json',
  'config.schema.json',
  'clones.schema.json',
  'template.schema.json',
  'lock.schema.json',
  'setup.schema.json',
];

const REQUIRED_PROTOCOL_SCHEMAS = ['result.schema.json', 'merge-queue.schema.json'];

if (!existsSync(specDir)) {
  throw new Error(`copy-schemas: missing spec/v1 directory at ${specDir}`);
}

mkdirSync(join(outDir, 'protocol'), { recursive: true });

for (const name of REQUIRED_SCHEMAS) {
  const src = join(specDir, name);
  if (!existsSync(src)) {
    throw new Error(`copy-schemas: missing required schema ${src}`);
  }
  copyFileSync(src, join(outDir, name));
}

const protoDir = join(specDir, 'protocol');
for (const name of REQUIRED_PROTOCOL_SCHEMAS) {
  const src = join(protoDir, name);
  if (!existsSync(src)) {
    throw new Error(`copy-schemas: missing required protocol schema ${src}`);
  }
  copyFileSync(src, join(outDir, 'protocol', name));
}

const hubDir = join(specDir, 'hub');
if (existsSync(hubDir)) {
  const hubSchemas = readdirSync(hubDir)
    .filter(name => name.endsWith('.schema.json'))
    .sort();
  if (hubSchemas.length > 0) {
    mkdirSync(join(outDir, 'hub'), { recursive: true });
    for (const name of hubSchemas) {
      copyFileSync(join(hubDir, name), join(outDir, 'hub', name));
    }
  }
}
