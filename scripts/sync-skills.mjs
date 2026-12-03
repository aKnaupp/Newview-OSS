#!/usr/bin/env node
/**
 * Mirrors canonical Agent Skills from `skills/{newview-author,newview-review}` into
 * `.agents/skills/` and `.claude/skills/` (plus `packages/cli/skills/` when `packages/cli/dist`
 * or `packages/cli/skills` exists), normalizing LF line endings and pruning stale files.
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const REQUIRED_SKILLS = ['newview-author', 'newview-review'];

function normalizeLfBuffer(bytes) {
  if (bytes.includes(0)) return bytes;
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  return Buffer.from(normalized, 'utf8');
}

function collectFilesRecursive(baseDir, currentRel = '') {
  const fullDir = currentRel ? join(baseDir, currentRel) : baseDir;
  const entries = readdirSync(fullDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  const files = new Map();
  for (const entry of entries) {
    const relPath = currentRel ? `${currentRel}/${entry.name}` : entry.name;
    const absPath = join(baseDir, relPath);
    if (entry.isDirectory()) {
      for (const [subRel, buf] of collectFilesRecursive(baseDir, relPath)) {
        files.set(subRel, buf);
      }
    } else if (entry.isFile()) {
      const raw = readFileSync(absPath);
      const normalized = normalizeLfBuffer(raw);
      if (!raw.equals(normalized)) {
        writeFileSync(absPath, normalized);
      }
      files.set(relPath, normalized);
    }
  }
  return files;
}

function pruneDirectoryAgainstExpected(targetDir, expectedRelPaths) {
  let pruned = 0;
  if (!existsSync(targetDir)) return pruned;

  function walk(currentRel) {
    const absDir = currentRel ? join(targetDir, currentRel) : targetDir;
    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      const relPath = currentRel ? `${currentRel}/${entry.name}` : entry.name;
      const absPath = join(targetDir, relPath);
      if (entry.isDirectory()) {
        walk(relPath);
        if (existsSync(absPath) && readdirSync(absPath).length === 0) {
          rmSync(absPath, { recursive: true, force: true });
        }
      } else if (!expectedRelPaths.has(relPath)) {
        rmSync(absPath, { force: true });
        pruned++;
      } else if (!statSync(absPath).isFile()) {
        rmSync(absPath, { recursive: true, force: true });
        pruned++;
      }
    }
  }

  walk('');
  return pruned;
}

export function syncSkills(options = {}) {
  const rootDir = resolve(options.rootDir ?? defaultRoot);
  const canonicalRoot = join(rootDir, 'skills');
  if (!existsSync(canonicalRoot)) {
    throw new Error(`Canonical skills directory not found: ${canonicalRoot}`);
  }

  const skillDirs = readdirSync(canonicalRoot, { withFileTypes: true })
    .filter(e => e.isDirectory())
    .map(e => e.name)
    .sort();

  for (const req of REQUIRED_SKILLS) {
    if (!skillDirs.includes(req)) {
      throw new Error(`Missing required canonical skill directory: skills/${req}`);
    }
  }

  const canonicalBySkill = new Map();
  for (const skillName of skillDirs) {
    const skillPath = join(canonicalRoot, skillName);
    if (!existsSync(join(skillPath, 'SKILL.md'))) {
      throw new Error(`Missing SKILL.md inside canonical skill: skills/${skillName}/SKILL.md`);
    }
    canonicalBySkill.set(skillName, collectFilesRecursive(skillPath));
  }

  const targetRoots = [
    join(rootDir, '.agents', 'skills'),
    join(rootDir, '.claude', 'skills'),
  ];
  const cliDistDir = join(rootDir, 'packages', 'cli', 'dist');
  const cliSkillsDir = join(rootDir, 'packages', 'cli', 'skills');
  if (existsSync(cliDistDir) || existsSync(cliSkillsDir)) {
    targetRoots.push(cliSkillsDir);
  }

  let written = 0;
  let pruned = 0;
  const mirroredTargets = [];

  for (const targetRoot of targetRoots) {
    mkdirSync(targetRoot, { recursive: true });
    mirroredTargets.push(relative(rootDir, targetRoot).replace(/\\/g, '/'));

    // Prune stale skill directories not present in canonical `skills/`
    for (const entry of readdirSync(targetRoot, { withFileTypes: true })) {
      if (!canonicalBySkill.has(entry.name)) {
        rmSync(join(targetRoot, entry.name), { recursive: true, force: true });
        pruned++;
      }
    }

    for (const [skillName, filesMap] of canonicalBySkill) {
      const destSkillDir = join(targetRoot, skillName);
      mkdirSync(destSkillDir, { recursive: true });
      const expectedSet = new Set(filesMap.keys());
      pruned += pruneDirectoryAgainstExpected(destSkillDir, expectedSet);

      for (const [relFile, expectedBytes] of filesMap) {
        const destFile = join(destSkillDir, relFile);
        mkdirSync(dirname(destFile), { recursive: true });
        const needsWrite =
          !existsSync(destFile) ||
          !statSync(destFile).isFile() ||
          !readFileSync(destFile).equals(expectedBytes);
        if (needsWrite) {
          writeFileSync(destFile, expectedBytes);
          written++;
        }
      }
    }
  }

  return {
    skills: skillDirs,
    targets: mirroredTargets,
    written,
    pruned,
  };
}

const isMain =
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  try {
    const result = syncSkills();
    console.log(
      `Synced ${result.skills.length} skills (${result.skills.join(', ')}) -> ${result.targets.join(', ')} (${result.written} updated, ${result.pruned} pruned).`,
    );
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
