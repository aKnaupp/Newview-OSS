import { isMap, isScalar, isSeq, LineCounter, parseDocument, type Document } from 'yaml';

/**
 * Version token bound into persistent analysis caches (`walkthrough/v1`) whenever secret
 * detection rules change, guaranteeing stale cached artifacts are never served under newer rules.
 */
export const SECRET_SCAN_VERSION = 'v1-2026-12-03';

export interface SecretFinding {
  code: 'secret.detected';
  file: string;
  line: number;
  column: number;
  rule: 'private-key' | 'provider-token' | 'bearer' | 'http-userinfo' | 'named-entropy';
}

const REPLACEMENT = '[REDACTED]';
const PREFIX_TOKENS =
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|(?:AKIA|ASIA)[A-Z0-9]{16}\b|xox[baprs]-[A-Za-z0-9-]{10,}|sk-proj-[A-Za-z0-9_-]{20,}|sk-ant-[A-Za-z0-9_-]{20,}|AIza[A-Za-z0-9_-]{30,}|[sr]k_live_[A-Za-z0-9]{20,}|npm_[A-Za-z0-9]{30,}|pypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{20,})/g;
const BEARER = /\bBearer[ \t]+([A-Za-z0-9._~+/=-]{16,})/gi;
const URL_CREDENTIALS = /\bhttps?:\/\/([^\s/?#@]+)@/gi;
const NON_HTTP_URI_CREDENTIALS = /\b(?<![+.-])[a-z][a-z0-9+.-]{0,31}:\/\/([^\s/?#@:]*:[^\s/?#@]+)@/gi;
const PRIVATE_KEY =
  /-----BEGIN ((?:(?:RSA|DSA|EC|OPENSSH|ENCRYPTED) )?PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/g;
// Linear-time assignment matcher (D02, R071, R072, R185, N032):
// - Leading `-*` outside capture catches CLI flags (`--password=`, `--api-key=`, `-token:`) without O(n^2) backtracking.
// - Leading `[A-Za-z0-9_]` catches private/dunder fields (`self._api_key`, `__token`) and arbitrarily long identifiers.
const ASSIGNMENTS =
  /(?<![A-Za-z0-9_-])-*([A-Za-z0-9_][A-Za-z0-9_-]*)["']?[ \t]*[:=][ \t]*["']?([A-Za-z0-9+/_=.-]{20,})/g;
const CANDIDATE = /^[A-Za-z0-9+/_=.-]{20,}$/;
const NAMED_SECRET =
  /(?:^|[_-])(?:passwords?|passwd|secrets?|tokens?|api[_-]?keys?|access[_-]?keys?|client[_-]?secrets?)$/i;
const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const SCAN_CHUNK_CHARS = 1024 * 1024;
const SCAN_CHUNK_OVERLAP = 4096;

interface Span {
  start: number;
  end: number;
  rule: SecretFinding['rule'];
}

export function shannonEntropy(value: string): number {
  const counts = new Map<string, number>();
  for (const ch of value) {
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  let bits = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    bits -= p * Math.log2(p);
  }
  return bits;
}

function isSensitiveName(key: string): boolean {
  return NAMED_SECRET.test(key.replace(/([a-z])([A-Z])/g, '$1_$2'));
}

function scanChunk(text: string, offset: number, spans: Span[]): void {
  function add(
    pattern: RegExp,
    rule: SecretFinding['rule'],
    group = 0,
    eligible: (m: RegExpMatchArray) => boolean = () => true,
  ): void {
    for (const match of text.matchAll(pattern)) {
      if (!eligible(match)) continue;
      const value = match[group];
      const index = match.index ?? 0;
      const start = offset + index + (group ? match[0].lastIndexOf(value) : 0);
      spans.push({ start, end: start + value.length, rule });
    }
  }

  add(PRIVATE_KEY, 'private-key');
  add(PREFIX_TOKENS, 'provider-token');
  add(BEARER, 'bearer', 1);
  add(URL_CREDENTIALS, 'http-userinfo', 1);
  add(NON_HTTP_URI_CREDENTIALS, 'http-userinfo', 1);
  // D02 = B: Do NOT exempt code/env dotted references (prevents spoofing a real secret via dotted prefix!)
  add(
    ASSIGNMENTS,
    'named-entropy',
    2,
    m => isSensitiveName(m[1]) && shannonEntropy(m[2]) >= 3.5,
  );
}

function findRanges(text: string, key = ''): Span[] {
  const spans: Span[] = [];
  if (text.length <= SCAN_CHUNK_CHARS * 2) {
    scanChunk(text, 0, spans);
  } else {
    // R072: Chunk multi-megabyte strings so V8 regex stack never throws RangeError
    for (let pos = 0; pos < text.length; pos += SCAN_CHUNK_CHARS - SCAN_CHUNK_OVERLAP) {
      const slice = text.slice(pos, pos + SCAN_CHUNK_CHARS);
      scanChunk(slice, pos, spans);
      if (pos + SCAN_CHUNK_CHARS >= text.length) break;
    }
  }

  // Trim leading/trailing whitespace/newlines so YAML block scalars `|`/`>` under sensitive keys are detected (R074, D02)
  if (isSensitiveName(key)) {
    const trimmed = text.trim();
    if (trimmed.length >= 20 && CANDIDATE.test(trimmed) && shannonEntropy(trimmed) >= 3.5) {
      const lead = text.indexOf(trimmed);
      spans.push({ start: lead >= 0 ? lead : 0, end: (lead >= 0 ? lead : 0) + trimmed.length, rule: 'named-entropy' });
    }
  }

  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: Span[] = [];
  for (const span of spans) {
    const last = merged.at(-1);
    if (last && span.start < last.end) {
      last.end = Math.max(last.end, span.end);
    } else {
      merged.push(span);
    }
  }
  return merged;
}

function isTypedGuideIdentifier(path: readonly (string | number)[], value: string): boolean {
  const p = path.join('/');
  if (OID.test(value)) {
    return /^(?:comparison\/(?:base|head)|template\/blob|refs\/[^/]+\/(?:before|after)\/(?:blob|object|revision))$/.test(
      p,
    );
  }
  return (
    DIGEST.test(value) &&
    /^(?:refs\/[^/]+\/(?:before|after)\/anchor\/(?:digest|(?:before|after)\/[0-9]+)|(?:signals|exclusions)\/[0-9]+\/fingerprint)$/.test(
      p,
    )
  );
}

export function scanGuideSecrets(
  source: string,
  options: {
    file?: string;
    kind?: string;
    preParsedDoc?: Document;
    lineCounter?: LineCounter;
  } = {},
): SecretFinding[] {
  const file = options.file ?? '<guide>';
  const kind = options.kind ?? 'guide';
  const lineCounter = options.lineCounter ?? new LineCounter();
  const document =
    options.preParsedDoc ?? parseDocument(source, { lineCounter, logLevel: 'silent', prettyErrors: false });
  const found = new Map<string, SecretFinding>();

  function record(offset: number, rule: SecretFinding['rule']): void {
    const { line, col } = lineCounter.linePos(offset);
    const key = JSON.stringify([line, col, rule]);
    found.set(key, { code: 'secret.detected', file, line, column: col, rule });
  }

  // Pass 1: Raw UTF-8 source (catches comments, keys, block scalars, inline comments).
  for (const span of findRanges(source)) {
    record(span.start, span.rule);
  }

  // Pass 2: Decoded YAML AST scalars (catches escaped/folded/block tokens while exempting typed Git IDs).
  // Uses a single mutable `path` stack to avoid per-node array cloning across large ASTs.
  const pathStack: Array<string | number> = [];
  function walk(node: unknown, scalarKey: string): void {
    if (isScalar(node) && typeof node.value === 'string' && node.range) {
      if (kind === 'guide' && isTypedGuideIdentifier(pathStack, node.value)) return;
      const [start, end] = node.range;
      const raw = source.slice(start, end);
      const literal = raw.indexOf(node.value);
      for (const span of findRanges(node.value, scalarKey)) {
        if (literal >= 0) {
          record(start + literal + span.start, span.rule);
        } else {
          const firstLine = node.value.slice(span.start, span.end).split(/\r?\n/, 1)[0];
          const match = raw.indexOf(firstLine);
          const unique = match >= 0 && match === raw.lastIndexOf(firstLine);
          record(start + (unique ? match : 0), span.rule);
        }
      }
    } else if (isSeq(node)) {
      // Propagate enclosing sensitive key to string items inside arrays (R074)
      for (let index = 0; index < node.items.length; index++) {
        pathStack.push(index);
        walk(node.items[index], scalarKey);
        pathStack.pop();
      }
    } else if (isMap(node)) {
      for (const pair of node.items) {
        const key = isScalar(pair.key) && typeof pair.key.value === 'string' ? pair.key.value : '';
        walk(pair.key, '');
        pathStack.push(key);
        walk(pair.value, key);
        pathStack.pop();
      }
    }
  }

  walk(document.contents, '');
  return [...found.values()].sort(
    (a, b) => a.line - b.line || a.column - b.column || (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0),
  );
}

export function redactText(text: string, key = ''): string {
  let output = '';
  let cursor = 0;
  for (const span of findRanges(text, key)) {
    output += text.slice(cursor, span.start) + REPLACEMENT;
    cursor = span.end;
  }
  return output + text.slice(cursor);
}

export function redactContext<T>(value: T, key = ''): T {
  if (typeof value === 'string') return redactText(value, key) as unknown as T;
  if (Array.isArray(value)) return value.map(item => redactContext(item, key)) as unknown as T;
  if (value === null || typeof value !== 'object') return value;
  const result: Record<string, unknown> = {};
  for (const [name, item] of Object.entries(value as Record<string, unknown>)) {
    const safeName = redactText(name, '');
    if (Object.hasOwn(result, safeName)) {
      throw new Error('Context keys collide after credential redaction');
    }
    Object.defineProperty(result, safeName, {
      value: redactContext(item, name),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return result as T;
}
