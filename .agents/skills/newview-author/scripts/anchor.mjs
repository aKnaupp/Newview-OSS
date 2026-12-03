import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';

if (process.platform === 'win32') {
  process.env.NoDefaultCurrentDirectoryInExePath = '1';
}

const MAX_BLOB_BYTES = 16 * 1024 * 1024;
const ALLOWED_GIT_ENV = new Set([
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
]);

function resolveGitBinary() {
  const exeName = process.platform === 'win32' ? 'git.exe' : 'git';
  const pathEnv = process.env.PATH ?? process.env.Path ?? '';
  for (const rawDir of pathEnv.split(delimiter).filter(Boolean)) {
    const cleaned = rawDir.trim().replace(/^"(.*)"$/, '$1');
    if (!cleaned || !isAbsolute(cleaned)) continue;
    const candidate = join(cleaned, exeName);
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    } catch {
      // Skip unreadable PATH entry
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
  throw new Error('Git executable not found in PATH or standard installation paths.');
}

// Standalone helper. Run inside the owning Git clone (or with temporary GIT_OBJECT_DIRECTORY).
const gitBin = resolveGitBinary();
const env = {};
for (const [k, v] of Object.entries(process.env)) {
  if (v === undefined) continue;
  const upper = k.toUpperCase();
  if (ALLOWED_GIT_ENV.has(upper)) {
    env[upper] = v;
  } else if (!/^GIT_/i.test(k)) {
    env[k] = v;
  }
}
env.GIT_NO_LAZY_FETCH = '1';
env.GIT_NO_REPLACE_OBJECTS = '1';
env.GIT_OPTIONAL_LOCKS = '0';
env.GIT_CONFIG_NOSYSTEM = '1';
env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
env.GIT_TERMINAL_PROMPT = '0';
env.LC_ALL = 'C';
if (process.platform === 'win32') {
  env.NoDefaultCurrentDirectoryInExePath = '1';
}
const safeFlags = [
  '-c',
  'core.fsmonitor=false',
  '-c',
  'protocol.allow=never',
  '-c',
  'protocol.file.allow=never',
  '-c',
  'protocol.ssh.allow=never',
  '-c',
  'protocol.git.allow=never',
  '-c',
  'protocol.http.allow=never',
  '-c',
  'protocol.https.allow=never',
  '-c',
  'protocol.ext.allow=never',
  '-c',
  'safe.bareRepository=explicit',
];

function digest(lines) {
  const input = JSON.stringify(['newview', 1, 'lines-v1', lines]);
  return 'sha256:' + createHash('sha256').update(input, 'utf8').digest('hex');
}

async function anchor(blob, first, last) {
  if (
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(blob ?? '') ||
    ![first, last].every(x => /^[1-9][0-9]*$/.test(x) && Number.isSafeInteger(Number(x))) ||
    Number(last) < Number(first)
  ) {
    throw new Error('Usage: node anchor.mjs <full-git-blob-id> <first-line> <last-line>');
  }
  const type = execFileSync(gitBin, [...safeFlags, 'cat-file', '-t', blob], {
    env,
    encoding: 'utf8',
    windowsHide: true,
  }).trim();
  if (type !== 'blob') throw new Error('The supplied Git object must be a blob.');

  const declaredSize = Number(
    execFileSync(gitBin, [...safeFlags, 'cat-file', '-s', blob], {
      env,
      encoding: 'utf8',
      windowsHide: true,
    }).trim(),
  );
  if (!Number.isFinite(declaredSize) || declaredSize > MAX_BLOB_BYTES) {
    throw new Error('The selected Git blob exceeds the 16 MiB safety limit.');
  }

  const child = spawn(gitBin, [...safeFlags, 'cat-file', 'blob', blob], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const chunks = [];
  let totalBytes = 0;
  let exceededLimit = false;
  const completed = once(child, 'close');
  for await (const chunk of child.stdout) {
    totalBytes += chunk.length;
    if (totalBytes > MAX_BLOB_BYTES) {
      exceededLimit = true;
      child.kill();
      break;
    }
    chunks.push(chunk);
  }
  const [status] = await completed;
  if (exceededLimit) {
    throw new Error('The selected Git blob exceeds the 16 MiB safety limit.');
  }
  if (status !== 0) throw new Error('Could not read the selected Git blob.');

  const bytes = Buffer.concat(chunks, totalBytes);
  if (bytes.includes(0)) throw new Error('A blob containing NUL has no text selection.');
  // ignoreBOM=true preserves the leading U+FEFF as part of the first Git line.
  const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const lines = source.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const start = Number(first) - 1;
  const end = Number(last);
  if (end > lines.length) throw new Error('The selection exceeds the blob line count.');
  const before = lines.slice(Math.max(0, start - 3), start).reverse();
  const after = lines.slice(end, end + 3);
  return {
    algorithm: 'lines-v1',
    digest: digest(lines.slice(start, end)),
    ...(before.length && { before: before.map(line => digest([line])) }),
    ...(after.length && { after: after.map(line => digest([line])) }),
    ...(start === 0 && { atStart: true }),
    ...(end === lines.length && { atEnd: true }),
  };
}

try {
  if (process.argv.length !== 5) throw new Error('Expected a blob ID and two line numbers.');
  console.log(JSON.stringify(await anchor(...process.argv.slice(2)), null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
