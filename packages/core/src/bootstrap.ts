import { isMap } from 'yaml';
import { loadV1, NewviewError, patchYamlDocument } from './schemas.js';
import type { ConfigDoc } from './types.js';

export const VALID_V1_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export interface MinimalConfigOptions {
  projectId: string;
  alias: string;
  guidesDir?: string;
  mode?: 'code' | 'reviews';
  policyLock?: { lock: string; blob: string };
}

/**
 * Derives a schema-valid v1 repository or project ID from a local folder basename.
 * Never inspects Git remotes (per spec/v1/CONFIGURATION.md).
 */
export function deriveDefaultRepoId(folderName: string): string {
  const cleaned = folderName
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .replace(/[._-]+$/, '')
    .slice(0, 64);
  if (cleaned && VALID_V1_ID_RE.test(cleaned)) {
    return cleaned;
  }
  return 'app';
}

function validateRelativeGuidesDir(raw: string): string {
  const normalized = raw.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (
    !normalized ||
    normalized.startsWith('/') ||
    /^[A-Za-z]:/.test(normalized) ||
    /[\x00-\x1f\x7f\u2028\u2029\\]/.test(normalized) ||
    normalized.split('/').some(seg => seg === '' || seg === '.' || seg === '..')
  ) {
    throw new NewviewError(
      'init.invalid-guides-dir',
      `Guides directory "${raw}" must be a clean repository-relative path (e.g. ".newview/reviews").`,
    );
  }
  return normalized;
}

/**
 * Emits a minimal, offline-valid `.newview/config.yaml` using an inline catalog
 * and the frozen v1 built-in template (no remote inference).
 */
export function buildMinimalConfigYaml(options: MinimalConfigOptions): string {
  const projectId = options.projectId.trim();
  const alias = options.alias.trim();
  if (!VALID_V1_ID_RE.test(projectId)) {
    throw new NewviewError(
      'init.invalid-project-id',
      `Project ID "${options.projectId}" must match [A-Za-z0-9][A-Za-z0-9._-]*.`,
    );
  }
  if (!VALID_V1_ID_RE.test(alias)) {
    throw new NewviewError(
      'init.invalid-alias',
      `Repository alias "${options.alias}" must match [A-Za-z0-9][A-Za-z0-9._-]*.`,
    );
  }
  const guidesDir = validateRelativeGuidesDir(options.guidesDir ?? '.newview/reviews');
  const mode = options.mode ?? 'code';
  if (mode !== 'code' && mode !== 'reviews') {
    throw new NewviewError('init.invalid-mode', `Repository mode must be "code" or "reviews", got "${String(mode)}".`);
  }

  const lines: string[] = [
    'schemaVersion: 1',
    'project:',
    `  id: ${projectId}`,
    '  repositories:',
    `    ${alias}: {}`,
    'repository:',
    `  alias: ${alias}`,
  ];
  if (mode === 'reviews') {
    lines.push('  mode: reviews');
  }
  lines.push(`  guidesDir: ${guidesDir}`);
  if (options.policyLock) {
    lines.push('  policyLock:');
    lines.push(`    lock: ${options.policyLock.lock}`);
    lines.push(`    blob: "${options.policyLock.blob}"`);
  }
  const yaml = `${lines.join('\n')}\n`;
  loadV1<ConfigDoc>('config', yaml);
  return yaml;
}

/**
 * Surgically sets or updates `repository.policyLock` inside an existing `.newview/config.yaml`
 * while preserving comments, key order, line endings, and untouched formatting.
 */
export function pinPolicyLockInConfigYaml(
  configSource: string,
  pin: { lock: string; blob: string },
): string {
  // Validate current config first so we never silently rewrite a corrupted config.
  loadV1<ConfigDoc>('config', configSource);
  const updated = patchYamlDocument(configSource, doc => {
    const repoNode = doc.get('repository', true);
    if (!isMap(repoNode)) {
      throw new NewviewError('config.invalid', 'Configuration is missing a repository mapping.');
    }
    const pinMap = doc.createNode({ lock: pin.lock, blob: pin.blob });
    repoNode.set('policyLock', pinMap);
  });
  loadV1<ConfigDoc>('config', updated);
  return updated;
}

export interface EnsureGitattributesResult {
  content: string;
  changed: boolean;
  skippedReason?: 'already-present' | 'explicit-opt-out' | 'non-utf8';
}

/**
 * Non-destructively ensures `<pattern> linguist-generated=true` is configured in `.gitattributes`
 * so GitHub collapses walkthrough YAML diffs by default while preserving existing rules, comments,
 * CRLF/LF line endings, and explicit maintainer opt-outs (`-linguist-generated`, `=false`, `!linguist-generated`).
 */
export function ensureNewviewGitattributes(
  existingBytes: Uint8Array | string | null,
  pattern = '*.newview.yaml',
): EnsureGitattributesResult {
  const entry = `${pattern} linguist-generated=true`;
  if (existingBytes === null) {
    return { content: `${entry}\n`, changed: true };
  }

  let text: string;
  if (typeof existingBytes === 'string') {
    if (existingBytes.includes('\u0000')) {
      return { content: '', changed: false, skippedReason: 'non-utf8' };
    }
    text = existingBytes;
  } else {
    if (existingBytes.includes(0)) {
      return { content: '', changed: false, skippedReason: 'non-utf8' };
    }
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(existingBytes);
    } catch {
      return { content: '', changed: false, skippedReason: 'non-utf8' };
    }
  }

  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  let lastState: 'enabled' | 'disabled' | null = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const tokens = trimmed.split(/[ \t]+/);
    if (tokens[0] !== pattern) continue;
    for (const attr of tokens.slice(1)) {
      if (attr === 'linguist-generated' || attr === 'linguist-generated=true') {
        lastState = 'enabled';
      } else if (
        attr === '-linguist-generated' ||
        attr === '!linguist-generated' ||
        attr === 'linguist-generated=false'
      ) {
        lastState = 'disabled';
      }
    }
  }

  if (lastState === 'enabled') {
    return { content: text, changed: false, skippedReason: 'already-present' };
  }
  if (lastState === 'disabled') {
    return { content: text, changed: false, skippedReason: 'explicit-opt-out' };
  }

  if (text.length === 0) {
    return { content: `${entry}${eol}`, changed: true };
  }
  const sep = text.endsWith('\n') ? '' : eol;
  return { content: `${text}${sep}${entry}${eol}`, changed: true };
}
