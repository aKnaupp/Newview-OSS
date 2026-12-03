import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const srcStylesDir = join(root, 'src', 'styles');
const distStylesDir = join(root, 'dist', 'styles');
mkdirSync(distStylesDir, { recursive: true });

for (const file of ['tokens.css', 'base.css']) {
  copyFileSync(join(srcStylesDir, file), join(distStylesDir, file));
}

const srcAssetsDir = join(root, 'src', 'assets');
const distAssetsDir = join(root, 'dist', 'assets');
mkdirSync(distAssetsDir, { recursive: true });
copyFileSync(join(srcAssetsDir, 'newview-icon.svg'), join(distAssetsDir, 'newview-icon.svg'));
