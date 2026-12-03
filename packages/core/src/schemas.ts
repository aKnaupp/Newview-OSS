import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv2020Import from 'ajv/dist/2020.js';
import type { ErrorObject, ValidateFunction } from 'ajv';
import {
  Document,
  isAlias,
  isMap,
  isPair,
  isScalar,
  isSeq,
  LineCounter,
  parseAllDocuments,
  parseDocument,
  Scalar,
  visit,
  type Node,
  type Pair,
  type YAMLMap,
} from 'yaml';
import type {
  CliResult,
  Diagnostic,
  DocumentKind,
  GuideDoc,
  MergeQueueManifest,
} from './types.js';
import {
  collectConfigSemanticErrors,
  collectGuideSemanticErrors,
  validateConfigSemantics,
  validateGuideSemantics,
} from './semantics.js';
import { canonicalizeJson } from './fingerprints.js';
import { redactText, scanGuideSecrets, type SecretFinding } from './secrets.js';

/**
 * Version token bound into persistent analysis caches (`walkthrough/v1`) whenever schema or
 * semantic validation rules change.
 */
export const VALIDATOR_VERSION = 'v1-2026-12-03';

export interface SchemaRegistry {
  addSchema(schema: object): unknown;
  getSchema(keyRef: string): ValidateFunction | undefined;
  compile(schema: object): ValidateFunction;
  errorsText(errors?: ErrorObject[] | null, options?: { separator?: string; dataVar?: string }): string;
}

type AjvCtor = new (opts?: Record<string, unknown>) => SchemaRegistry;
const Ajv2020 = (
  (Ajv2020Import as unknown as { default?: AjvCtor }).default ??
  (Ajv2020Import as unknown as AjvCtor)
);

export const DOCUMENT_KINDS: readonly DocumentKind[] = [
  'guide',
  'config',
  'clones',
  'template',
  'lock',
  'setup',
] as const;

function convertMapsToPlainObjects(value: unknown): unknown {
  if (value instanceof Map) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of value.entries()) {
      const key = typeof k === 'string' ? k : String(k);
      Object.defineProperty(out, key, {
        value: convertMapsToPlainObjects(v),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  if (Array.isArray(value)) {
    return value.map(convertMapsToPlainObjects);
  }
  return value;
}

/**
 * Lightweight YAML 1.2 document parser reusing the bundled `yaml` library with byte-ceiling,
 * core-schema tag guards, `__proto__`-safe object construction, and alias-expansion defense
 * (`maxAliasCount: 64`) for sidebar metadata and Hub-only config files.
 */
export function parseYamlDocument(source: string): { ok: boolean; value: unknown; error?: string } {
  const byteLen = Buffer.byteLength(source, 'utf8');
  if (byteLen > MAX_V1_DOCUMENT_BYTES) {
    return {
      ok: false,
      value: null,
      error: `Document size (${byteLen} bytes) exceeds the ${MAX_V1_DOCUMENT_BYTES}-byte limit.`,
    };
  }
  try {
    const docs = parseAllDocuments(source, {
      version: '1.2',
      schema: 'core',
      strict: true,
      resolveKnownTags: false,
      merge: false,
      prettyErrors: false,
      logLevel: 'silent',
    });
    if (docs.length !== 1) {
      return { ok: false, value: null, error: 'Expected a single YAML document.' };
    }
    const doc = docs[0];
    if (doc.errors.length > 0) {
      return { ok: false, value: null, error: doc.errors[0]?.message ?? 'Invalid YAML syntax.' };
    }
    if (doc.directives?.yaml.version && doc.directives.yaml.version !== '1.2') {
      return { ok: false, value: null, error: `Unsupported YAML directive version "${doc.directives.yaml.version}".` };
    }
    const prefix = source.slice(0, doc.range?.[0] ?? 0);
    if (/^%TAG(?:[ \t]|$)/m.test(prefix)) {
      return { ok: false, value: null, error: 'Unsupported YAML %TAG directive.' };
    }
    let explicitTag: string | undefined;
    visit(doc, {
      Node(_, node) {
        const tag = (node as { tag?: string }).tag;
        if (tag) {
          explicitTag = tag;
          return visit.BREAK;
        }
        return undefined;
      },
    });
    if (explicitTag) {
      return { ok: false, value: null, error: `Unsupported YAML tag "${explicitTag}".` };
    }
    const rawJs = doc.toJS({ maxAliasCount: 64, mapAsMap: true });
    return { ok: true, value: convertMapsToPlainObjects(rawJs) };
  } catch (err) {
    return { ok: false, value: null, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Safe ceiling for any single v1 YAML document before parsing/Ajv (prevents OOM/DoS while allowing large multi-flow PR guides — R060, R064). */
export const MAX_V1_DOCUMENT_BYTES = 16 * 1024 * 1024;
/** Maximum individual schema diagnostics emitted before adding a truncation summary (R064). */
export const MAX_SCHEMA_DIAGNOSTICS = 100;

export class NewviewError extends Error {
  code: string;
  line?: number;
  column?: number;

  constructor(
    code: string,
    message: string,
    loc?: { line?: number; column?: number },
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'NewviewError';
    this.code = code;
    this.line = loc?.line;
    this.column = loc?.column;
  }
}

/**
 * Locates packaged `spec/v1` schemas strictly relative to `@newview/core` itself — NEVER falling
 * back to `<cwd>/spec/v1` where an untrusted repository could supply forged schemas (R059).
 */
export function locateSpecV1Dir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, './schemas'),
    resolve(here, '../schemas'),
    resolve(here, '../dist/schemas'),
    resolve(here, '../../../spec/v1'),
    resolve(here, '../../spec/v1'),
    resolve(here, '../spec/v1'),
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, 'guide.schema.json'))) return dir;
  }
  throw new NewviewError('internal.schemas-missing', 'Unable to locate bundled spec/v1 schemas');
}

const schemaId = (kind: DocumentKind): string => `urn:newview:schema:v1:${kind}`;
let cachedRegistry: SchemaRegistry | undefined;
let cachedVerboseRegistry: (SchemaRegistry & { compile(schema: object): ValidateFunction }) | undefined;
const branchValidatorCache = new WeakMap<object, ValidateFunction>();

function uniqueItemKey(item: unknown): string {
  if (typeof item === 'string') return `s:${item}`;
  if (typeof item === 'number') return `n:${Object.is(item, -0) ? '0' : String(item)}`;
  if (typeof item === 'boolean') return item ? 'b:1' : 'b:0';
  if (item === null) return 'null';
  try {
    return `j:${canonicalizeJson(item)}`;
  } catch {
    return `u:${String(item)}`;
  }
}

export function createSchemaRegistry(
  specDir = locateSpecV1Dir(),
  options?: { verbose?: boolean; includeProtocolSchemas?: boolean },
): SchemaRegistry {
  const ajv = new Ajv2020({
    strict: true,
    allErrors: true,
    ownProperties: true,
    ...(options?.verbose ? { verbose: true } : {}),
  });
  // N148 / R060: Replace Ajv's O(n^2) deep-equal `uniqueItems` check with an O(n) Set-based keyword
  // using canonical JCS keys for objects/oneOf arrays without modifying frozen v1 schema files.
  const ajvMutable = ajv as unknown as {
    removeKeyword(keyword: string): void;
    addKeyword(def: Record<string, unknown>): void;
  };
  ajvMutable.removeKeyword('uniqueItems');
  ajvMutable.addKeyword({
    keyword: 'uniqueItems',
    type: 'array',
    schemaType: 'boolean',
    error: { message: 'must NOT have duplicate items' },
    validate(schema: boolean, data: unknown): boolean {
      if (!schema || !Array.isArray(data) || data.length < 2) return true;
      const seen = new Set<string>();
      for (let i = 0; i < data.length; i++) {
        const key = uniqueItemKey(data[i]);
        if (seen.has(key)) return false;
        seen.add(key);
      }
      return true;
    },
  });
  for (const kind of DOCUMENT_KINDS) {
    const schema = JSON.parse(readFileSync(join(specDir, `${kind}.schema.json`), 'utf8'));
    if (schema.$id !== schemaId(kind)) {
      throw new Error(`Unexpected schema ID for ${kind}`);
    }
    ajv.addSchema(schema);
  }
  if (options?.includeProtocolSchemas !== false) {
    for (const proto of ['result', 'merge-queue']) {
      const file = join(specDir, 'protocol', `${proto}.schema.json`);
      if (existsSync(file)) {
        ajv.addSchema(JSON.parse(readFileSync(file, 'utf8')));
      }
    }
  }
  for (const kind of DOCUMENT_KINDS) {
    ajv.getSchema(schemaId(kind));
  }
  return ajv;
}

export function getSchemaRegistry(): SchemaRegistry {
  cachedRegistry ??= createSchemaRegistry();
  return cachedRegistry;
}

function getVerboseSchemaRegistry(): SchemaRegistry & { compile(schema: object): ValidateFunction } {
  cachedVerboseRegistry ??= createSchemaRegistry(locateSpecV1Dir(), { verbose: true }) as SchemaRegistry & {
    compile(schema: object): ValidateFunction;
  };
  return cachedVerboseRegistry;
}

function requireEdition(version: unknown, loc?: { line?: number; column?: number }): void {
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) {
    throw new NewviewError('schema.invalid-edition', 'schemaVersion must be a positive integer', loc);
  }
  if (version !== 1) {
    throw new NewviewError('UNSUPPORTED_EDITION', `Upgrade required for schemaVersion ${version}`, loc);
  }
}

function requireString(value: string, loc?: { line?: number; column?: number }): string {
  if (!value.isWellFormed()) {
    throw new NewviewError('yaml.invalid-unicode', 'Unpaired Unicode surrogate', loc);
  }
  return value;
}

function requireNumber(value: number, loc?: { line?: number; column?: number }): number {
  if (!Number.isFinite(value) || Object.is(value, -0)) {
    throw new NewviewError('yaml.invalid-number', 'Non-finite numbers and negative zero are invalid', loc);
  }
  if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
    throw new NewviewError('yaml.integer-range', 'Integer outside the interoperable range', loc);
  }
  return value;
}

function requiresInteger(kind: DocumentKind, path: Array<string | number>): boolean {
  if (path.length === 1 && path[0] === 'schemaVersion') return true;
  if (kind === 'lock') {
    if (
      path.length === 2 &&
      (path[0] === 'effective' || path[0] === 'teamTemplate') &&
      path[1] === 'schemaVersion'
    ) {
      return true;
    }
  }
  if (kind === 'guide') {
    if (path.length === 2 && path[0] === 'pullRequest' && path[1] === 'number') return true;
    return (
      path.length === 5 &&
      path[0] === 'refs' &&
      (path[2] === 'before' || path[2] === 'after') &&
      path[3] === 'lines' &&
      typeof path[4] === 'number'
    );
  }
  return (
    kind === 'setup' &&
    path.length === 6 &&
    path[0] === 'groups' &&
    path[2] === 'actions' &&
    path[4] === 'ready' &&
    path[5] === 'timeoutSeconds'
  );
}

function rejectDecorations(node: unknown, lineCounter: LineCounter): void {
  if (!node || typeof node !== 'object') return;
  const candidate = node as { tag?: unknown; anchor?: unknown; range?: [number, number, number] };
  if (candidate.tag || candidate.anchor || isAlias(node)) {
    const loc = candidate.range ? lineCounter.linePos(candidate.range[0]) : undefined;
    throw new NewviewError('yaml.forbidden-feature', 'Tags, anchors and aliases are invalid', {
      line: loc?.line,
      column: loc?.col,
    });
  }
}

function readNode(
  node: unknown,
  kind: DocumentKind,
  path: Array<string | number>,
  lineCounter: LineCounter,
): unknown {
  rejectDecorations(node, lineCounter);
  if (node === null) return null;
  if (isMap(node)) {
    const out: Record<string, unknown> = {};
    const seenKeys = new Set<string>();
    for (const pair of node.items) {
      rejectDecorations(pair.key, lineCounter);
      const loc =
        isScalar(pair.key) && pair.key.range
          ? lineCounter.linePos(pair.key.range[0])
          : undefined;
      if (!isScalar(pair.key) || typeof pair.key.value !== 'string') {
        throw new NewviewError('yaml.non-string-key', 'Keys must be strings', {
          line: loc?.line,
          column: loc?.col,
        });
      }
      const keyStr = pair.key.value;
      requireString(keyStr, loc ? { line: loc.line, column: loc.col } : undefined);
      if (pair.key.type === 'PLAIN' && keyStr === '<<') {
        throw new NewviewError('yaml.merge-key', 'Unquoted merge key is forbidden', {
          line: loc?.line,
          column: loc?.col,
        });
      }
      if (seenKeys.has(keyStr)) {
        throw new NewviewError('yaml.duplicate-key', 'Duplicate mapping key', {
          line: loc?.line,
          column: loc?.col,
        });
      }
      seenKeys.add(keyStr);
      path.push(keyStr);
      const val = readNode(pair.value, kind, path, lineCounter);
      path.pop();
      Object.defineProperty(out, keyStr, {
        value: val,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  if (isSeq(node)) {
    const arr = new Array<unknown>(node.items.length);
    for (let index = 0; index < node.items.length; index++) {
      path.push(index);
      arr[index] = readNode(node.items[index], kind, path, lineCounter);
      path.pop();
    }
    return arr;
  }
  if (!isScalar(node)) {
    const rawRange = (node as { range?: [number, number, number] } | null)?.range;
    const nodePos = rawRange ? lineCounter.linePos(rawRange[0]) : undefined;
    throw new NewviewError('yaml.invalid-node', 'Invalid YAML value', {
      line: nodePos?.line ?? 1,
      column: nodePos?.col ?? 1,
    });
  }

  const value = node.value;
  const loc = node.range ? lineCounter.linePos(node.range[0]) : undefined;
  const errLoc = loc ? { line: loc.line, column: loc.col } : undefined;
  if (typeof value === 'string') return requireString(value, errLoc);
  if (typeof value === 'bigint') {
    if (value === 0n && node.source?.startsWith('-')) {
      throw new NewviewError('yaml.negative-zero', 'Negative zero is invalid', errLoc);
    }
    return requireNumber(Number(value), errLoc);
  }
  if (typeof value === 'number') {
    if (requiresInteger(kind, path)) {
      throw new NewviewError(
        'yaml.expected-integer',
        'Integer field requires a YAML integer scalar',
        errLoc,
      );
    }
    return requireNumber(value, errLoc);
  }
  if (value === null || typeof value === 'boolean') return value;
  throw new NewviewError('yaml.invalid-value', 'Value outside the JSON data model', errLoc);
}

export interface ParsedYamlResult<T = unknown> {
  value: T;
  doc: Document;
  lineCounter: LineCounter;
}

function parseYamlAstRaw(text: string): { doc: Document; docsCount: number; lineCounter: LineCounter } {
  const lineCounter = new LineCounter();
  const docs = parseAllDocuments(text, {
    version: '1.2',
    schema: 'core',
    strict: true,
    uniqueKeys: false,
    resolveKnownTags: false,
    merge: false,
    intAsBigInt: true,
    prettyErrors: false,
    logLevel: 'silent',
    lineCounter,
  });
  return { doc: docs[0] ?? new Document(null), docsCount: docs.length, lineCounter };
}

function validateParsedYamlProfile<T = unknown>(
  text: string,
  doc: Document,
  lineCounter: LineCounter,
  kind: DocumentKind,
  docsCount = 1,
): ParsedYamlResult<T> {
  const nonTagErrors = doc.errors.filter(error => error.code !== 'TAG_RESOLVE_FAILED');
  if (docsCount !== 1 || nonTagErrors.length > 0 || !isMap(doc.contents)) {
    const first = nonTagErrors[0];
    const loc = first?.pos ? lineCounter.linePos(first.pos[0]) : undefined;
    const message = first
      ? formatYamlSyntaxError(first)
      : 'Expected a single YAML document with a root mapping';
    throw new NewviewError(
      'yaml.parse-error',
      message,
      {
        line: loc?.line ?? 1,
        column: loc?.col ?? 1,
      },
      first ? { cause: first } : undefined,
    );
  }
  const versions = doc.contents.items.filter(
    ({ key }) => isScalar(key) && key.value === 'schemaVersion',
  );
  if (versions.length !== 1) {
    const dupKey = versions.length > 1 && isScalar(versions[1].key) ? versions[1].key : undefined;
    const dupPos = dupKey?.range ? lineCounter.linePos(dupKey.range[0]) : undefined;
    throw new NewviewError(
      'schema.missing-edition',
      versions.length === 0
        ? 'Expected exactly one schemaVersion declaration'
        : 'Duplicate schemaVersion declaration',
      { line: dupPos?.line ?? 1, column: dupPos?.col ?? 1 },
    );
  }
  const versionNode = versions[0].value;
  const versionLoc =
    isScalar(versionNode) && versionNode.range
      ? (() => {
          const pos = lineCounter.linePos(versionNode.range[0]);
          return { line: pos.line, column: pos.col };
        })()
      : { line: 1, column: 1 };
  if (!isScalar(versionNode) || versionNode.tag || typeof versionNode.value !== 'bigint') {
    throw new NewviewError('schema.invalid-edition', 'schemaVersion must be an integer scalar', versionLoc);
  }
  requireEdition(Number(versionNode.value), versionLoc);
  if (!text.isWellFormed()) {
    const badIdx = findUnpairedSurrogateOffset(text);
    const badPos = badIdx >= 0 ? lineCounter.linePos(badIdx) : undefined;
    throw new NewviewError('yaml.invalid-unicode', 'Unpaired Unicode surrogate', {
      line: badPos?.line ?? 1,
      column: badPos?.col ?? 1,
    });
  }
  if (text.startsWith('\uFEFF')) {
    throw new NewviewError('yaml.bom', 'UTF-8 BOM is invalid', { line: 1, column: 1 });
  }
  const ctrlMatch = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x84\x86-\x9F\uFFFE\uFFFF]/u.exec(text);
  if (ctrlMatch) {
    const ctrlPos = lineCounter.linePos(ctrlMatch.index);
    throw new NewviewError('yaml.control-char', 'Character outside the YAML printable range', {
      line: ctrlPos.line,
      column: ctrlPos.col,
    });
  }
  const directives = text.slice(0, doc.range?.[0] ?? 0);
  if (
    doc.errors.length ||
    doc.warnings.length ||
    doc.directives?.yaml.version !== '1.2' ||
    /^%TAG(?:[ \t]|$)/m.test(directives) ||
    (directives.match(/^%YAML(?:[ \t]|$)/gm)?.length ?? 0) > 1
  ) {
    const firstIssuePos = doc.errors[0]?.pos?.[0] ?? doc.warnings[0]?.pos?.[0];
    let dirOffset = firstIssuePos;
    if (dirOffset === undefined) {
      const tagMatch = /^%TAG(?:[ \t]|$)/m.exec(directives);
      if (tagMatch) {
        dirOffset = tagMatch.index;
      } else {
        const yamlMatches = [...directives.matchAll(/^%YAML(?:[ \t]|$)/gm)];
        dirOffset = yamlMatches.length > 1 ? yamlMatches[1].index : yamlMatches[0]?.index;
      }
    }
    const dirPos = dirOffset !== undefined ? lineCounter.linePos(dirOffset) : undefined;
    throw new NewviewError('yaml.directive-or-tag', 'Unsupported directive or explicit tag', {
      line: dirPos?.line ?? 1,
      column: dirPos?.col ?? 1,
    });
  }
  const value = readNode(doc.contents, kind, [], lineCounter) as T;
  return { value, doc, lineCounter };
}

export function parseV1WithAst<T = unknown>(
  source: string | Uint8Array,
  kind: DocumentKind,
): ParsedYamlResult<T> {
  const byteLen = typeof source === 'string' ? Buffer.byteLength(source, 'utf8') : source.byteLength;
  if (byteLen > MAX_V1_DOCUMENT_BYTES) {
    throw new NewviewError(
      'yaml.too-large',
      `Document size (${byteLen} bytes) exceeds the ${MAX_V1_DOCUMENT_BYTES}-byte limit`,
    );
  }
  let text: string;
  try {
    text =
      typeof source === 'string'
        ? source
        : new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(source);
  } catch (err) {
    throw new NewviewError(
      'yaml.invalid-utf8',
      'Document contains invalid UTF-8 byte sequences',
      {
        line: 1,
        column: 1,
      },
      { cause: err },
    );
  }
  const { doc, docsCount, lineCounter } = parseYamlAstRaw(text);
  return validateParsedYamlProfile<T>(text, doc, lineCounter, kind, docsCount);
}

export function parseV1<T = unknown>(source: string | Uint8Array, kind: DocumentKind): T {
  return parseV1WithAst<T>(source, kind).value;
}

function unescapePointerSegment(segment: string): string {
  return segment.replace(/~1/g, '/').replace(/~0/g, '~');
}

const mapPairIndexCache = new WeakMap<YAMLMap, Map<string, Pair>>();

function getIndexedMapPair(map: YAMLMap, key: string): Pair | undefined {
  let idx = mapPairIndexCache.get(map);
  if (!idx) {
    idx = new Map<string, Pair>();
    for (const pair of map.items) {
      if (isScalar(pair.key)) {
        idx.set(String(pair.key.value), pair);
      }
    }
    mapPairIndexCache.set(map, idx);
  }
  return idx.get(key);
}

const DOTTED_DIAGNOSTIC_CODE_RE = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/;

function findUnpairedSurrogateOffset(text: string): number {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++;
      } else {
        return i;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return i;
    }
  }
  return -1;
}

function formatYamlSyntaxError(error: { code?: string; message?: string }): string {
  switch (error.code) {
    case 'TAB_AS_INDENT':
      return 'Invalid YAML indentation: tab characters cannot be used for indentation';
    case 'BAD_INDENT':
      return 'Invalid YAML indentation';
    case 'MISSING_CHAR':
      return 'Malformed YAML syntax: missing closing quote, bracket, or delimiter';
    case 'MULTILINE_IMPLICIT_KEY':
      return 'Malformed YAML mapping key: implicit keys must stay on a single line';
    case 'UNEXPECTED_TOKEN':
      return 'Unexpected token in YAML syntax';
    case 'MULTIPLE_DOCS':
      return 'Expected a single YAML document with a root mapping';
    case 'BLOCK_AS_IMPLICIT_KEY':
      return 'Malformed YAML mapping key: block collections cannot be implicit keys';
    case 'DUPLICATE_KEY':
      return 'Duplicate mapping key';
    default: {
      const firstLine = (error.message ?? '').split(/\r?\n/)[0]?.trim() ?? '';
      return firstLine ? sanitizeSchemaDiagText(firstLine) : 'Malformed YAML syntax';
    }
  }
}

export function mapErrorCodeToDiagnosticCode(rawCode: string | undefined, kind: DocumentKind): string {
  if (rawCode === 'UNSUPPORTED_EDITION') return 'edition.unsupported';
  if (rawCode === 'INCONCLUSIVE_NAVIGATION_BUDGET') return 'navigation.budget-exceeded';
  if (rawCode && DOTTED_DIAGNOSTIC_CODE_RE.test(rawCode)) return rawCode;
  return `${kind}.invalid`;
}

export function resolveJsonPointerLocation(
  doc: Document,
  lineCounter: LineCounter,
  pointer?: string,
): { line?: number; column?: number } {
  const segments =
    !pointer || pointer === '/'
      ? []
      : pointer
          .slice(pointer.startsWith('/') ? 1 : 0)
          .split('/')
          .map(unescapePointerSegment);

  let current: unknown = doc.contents;
  let lastPairKeyRange: [number, number, number] | undefined;

  for (const seg of segments) {
    if (isMap(current)) {
      const pair = getIndexedMapPair(current, seg);
      if (!pair) break;
      lastPairKeyRange = isScalar(pair.key) ? (pair.key.range ?? undefined) : undefined;
      current = pair.value;
    } else if (isSeq(current) && /^(?:0|[1-9][0-9]*)$/.test(seg)) {
      const idx = Number(seg);
      if (idx >= current.items.length) break;
      lastPairKeyRange = undefined;
      current = current.items[idx];
    } else {
      break;
    }
  }

  const range = (current as { range?: [number, number, number] } | null)?.range ?? lastPairKeyRange;
  if (range) {
    const pos = lineCounter.linePos(range[0]);
    return { line: pos.line, column: pos.col };
  }
  return { line: 1, column: 1 };
}

export function resolveYamlPointerLocation(
  doc: Document,
  lineCounter: LineCounter,
  err: ErrorObject,
): { line?: number; column?: number } {
  const segments =
    err.instancePath === ''
      ? []
      : err.instancePath
          .slice(1)
          .split('/')
          .map(unescapePointerSegment);

  let current: unknown = doc.contents;
  let parentPairKeyRange: [number, number, number] | undefined;

  for (const seg of segments) {
    if (isMap(current)) {
      const pair = getIndexedMapPair(current, seg);
      if (!pair) break;
      parentPairKeyRange = isScalar(pair.key) ? (pair.key.range ?? undefined) : undefined;
      current = pair.value;
    } else if (isSeq(current) && /^(?:0|[1-9][0-9]*)$/.test(seg)) {
      const idx = Number(seg);
      if (idx >= current.items.length) break;
      parentPairKeyRange = undefined;
      current = current.items[idx];
    } else {
      break;
    }
  }

  // Locate exact offending key for additionalProperties, unevaluatedProperties, AND propertyNames (R063, R064)
  if (isMap(current)) {
    const params = (err.params ?? {}) as {
      additionalProperty?: string;
      unevaluatedProperty?: string;
      propertyName?: string;
    };
    const badKey =
      err.keyword === 'additionalProperties'
        ? params.additionalProperty
        : err.keyword === 'unevaluatedProperties'
          ? params.unevaluatedProperty
          : (err as ErrorObject & { propertyName?: string }).propertyName ?? params.propertyName;
    if (badKey !== undefined) {
      const pair = getIndexedMapPair(current, badKey);
      if (pair && isScalar(pair.key) && pair.key.range) {
        const pos = lineCounter.linePos(pair.key.range[0]);
        return { line: pos.line, column: pos.col };
      }
    }
  }

  if (err.keyword === 'required' && parentPairKeyRange) {
    const pos = lineCounter.linePos(parentPairKeyRange[0]);
    return { line: pos.line, column: pos.col };
  }

  const range = (current as { range?: [number, number, number] } | null)?.range ?? parentPairKeyRange;
  if (range) {
    const pos = lineCounter.linePos(range[0]);
    return { line: pos.line, column: pos.col };
  }
  return { line: 1, column: 1 };
}

function escapeControlChars(value: string): string {
  return value.replace(/[\x00-\x1f\x7f]/g, ch => `\\x${ch.charCodeAt(0).toString(16).padStart(2, '0')}`);
}

function sanitizeSchemaDiagText(value: string): string {
  return redactText(escapeControlChars(value));
}

/**
 * Formats an actionable Ajv error with its field path and offending property name (redacted per SECURITY.md),
 * and collapses redundant `oneOf`/`anyOf`/`if` wrapper noise (R063, R064, R065).
 */
function formatAjvError(err: ErrorObject): string {
  const pathLabel = err.instancePath ? sanitizeSchemaDiagText(err.instancePath) : '/';
  const params = (err.params ?? {}) as Record<string, unknown>;
  const propName = (err as ErrorObject & { propertyName?: string }).propertyName ?? (typeof params.propertyName === 'string' ? params.propertyName : undefined);

  if (err.keyword === 'required' && typeof params.missingProperty === 'string') {
    return `Missing required property "${sanitizeSchemaDiagText(params.missingProperty)}" at ${pathLabel}`;
  }
  if (err.keyword === 'additionalProperties' && typeof params.additionalProperty === 'string') {
    return `Unknown property "${sanitizeSchemaDiagText(params.additionalProperty)}" at ${pathLabel}`;
  }
  if (err.keyword === 'unevaluatedProperties' && typeof params.unevaluatedProperty === 'string') {
    return `Unexpected property "${sanitizeSchemaDiagText(params.unevaluatedProperty)}" at ${pathLabel}`;
  }
  if (propName !== undefined) {
    return `Invalid property name "${sanitizeSchemaDiagText(propName)}" at ${pathLabel}: ${err.message ? sanitizeSchemaDiagText(err.message) : err.keyword}`;
  }
  if (err.keyword === 'enum' && Array.isArray(params.allowedValues)) {
    const allowed = params.allowedValues.map(v => JSON.stringify(v)).join(', ');
    return `Invalid value at ${pathLabel}: expected one of ${allowed}`;
  }
  return `Schema constraint failed (${err.keyword}) at ${pathLabel}${err.message ? `: ${sanitizeSchemaDiagText(err.message)}` : ''}`;
}

function relativePointerDepth(basePath: string, childPath: string): number {
  if (childPath === basePath) return 0;
  const suffix = basePath === '' ? childPath : childPath.slice(basePath.length);
  return suffix.split('/').filter(Boolean).length;
}

function isUnderInstancePath(basePath: string, candidatePath: string): boolean {
  if (basePath === '') return true;
  return candidatePath === basePath || candidatePath.startsWith(`${basePath}/`);
}

const META_KEYWORDS = new Set(['oneOf', 'anyOf', 'if']);
const DISCRIMINATOR_FIELDS = new Set(['kind', 'change', 'algorithm', 'builtin', 'from', 'sequence', 'steps']);

function resolveUnionBranchValidator(
  verboseAjv: SchemaRegistry & { compile(schema: object): ValidateFunction },
  rootSchemaId: string,
  branchSchema: object,
): ValidateFunction | null {
  const cached = branchValidatorCache.get(branchSchema);
  if (cached) return cached;
  try {
    const refVal = (branchSchema as { $ref?: unknown }).$ref;
    let compiled: ValidateFunction | undefined;
    if (typeof refVal === 'string' && Object.keys(branchSchema).length === 1) {
      const targetId = refVal.startsWith('#') ? `${rootSchemaId}${refVal}` : refVal;
      compiled = verboseAjv.getSchema(targetId) ?? verboseAjv.compile({ $ref: targetId });
    } else {
      const rewriteLocalRefs = (node: unknown): unknown => {
        if (Array.isArray(node)) return node.map(rewriteLocalRefs);
        if (!node || typeof node !== 'object') return node;
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
          if (k === '$ref' && typeof v === 'string' && v.startsWith('#')) {
            out[k] = `${rootSchemaId}${v}`;
          } else {
            out[k] = rewriteLocalRefs(v);
          }
        }
        return out;
      };
      compiled = verboseAjv.compile(rewriteLocalRefs(branchSchema) as object);
    }
    if (compiled) branchValidatorCache.set(branchSchema, compiled);
    return compiled ?? null;
  } catch {
    return null;
  }
}

function collapseVerboseUnionErrors(
  errors: ErrorObject[],
  verboseAjv: SchemaRegistry & { compile(schema: object): ValidateFunction },
  rootSchemaId: string,
  depth = 0,
): ErrorObject[] {
  if (depth > 6 || errors.length === 0) return errors;

  // Locate outermost `oneOf`/`anyOf` wrappers that carry `parentSchema` branch arrays
  const unionIndices: number[] = [];
  for (let i = 0; i < errors.length; i++) {
    const err = errors[i];
    if (err.keyword !== 'oneOf' && err.keyword !== 'anyOf') continue;
    const passing = (err.params as { passingSchemas?: unknown } | undefined)?.passingSchemas;
    if (err.keyword === 'oneOf' && Array.isArray(passing) && passing.length > 1) continue;
    const parent = err.parentSchema as Record<string, unknown> | undefined;
    const branchList = parent?.[err.keyword];
    if (Array.isArray(branchList) && branchList.length >= 2) {
      unionIndices.push(i);
    }
  }

  if (unionIndices.length === 0) {
    return dropConditionalCascadeErrors(errors);
  }

  // Process outermost unions first (shortest instancePath); their winning branches recurse inward cleanly
  unionIndices.sort((a, b) => errors[a].instancePath.length - errors[b].instancePath.length);
  const replacedPaths: string[] = [];
  const replacements: ErrorObject[] = [];

  for (const idx of unionIndices) {
    const wrapper = errors[idx];
    if (replacedPaths.some(p => isUnderInstancePath(p, wrapper.instancePath))) continue;
    const parent = wrapper.parentSchema as Record<string, unknown>;
    const branchList = parent[wrapper.keyword] as object[];
    const subData = wrapper.data;

    interface ScoredBranch {
      branchIdx: number;
      errs: ErrorObject[];
      rootTypeMismatch: boolean;
      explicitConstMismatch: boolean;
      missingDiscriminator: boolean;
      maxRelDepth: number;
      concreteCount: number;
    }

    const scored: ScoredBranch[] = [];
    for (let bi = 0; bi < branchList.length; bi++) {
      const fn = resolveUnionBranchValidator(verboseAjv, rootSchemaId, branchList[bi]);
      if (!fn) continue;
      if (fn(subData)) continue;
      const rawBranchErrs = fn.errors ?? [];
      const collapsedBranchErrs = collapseVerboseUnionErrors(rawBranchErrs, verboseAjv, rootSchemaId, depth + 1);
      const concrete = collapsedBranchErrs.filter(e => !META_KEYWORDS.has(e.keyword));
      const rootTypeMismatch = concrete.some(e => e.instancePath === '' && e.keyword === 'type');
      const explicitConstMismatch = concrete.some(e => {
        if (e.keyword === 'const') return true;
        const rel = e.instancePath.slice(1);
        return DISCRIMINATOR_FIELDS.has(rel) && (e.keyword === 'enum' || e.keyword === 'type');
      });
      const missingDiscriminator = concrete.some(e => {
        if (e.instancePath === '' && e.keyword === 'required') {
          const missing = (e.params as { missingProperty?: string } | undefined)?.missingProperty;
          return typeof missing === 'string' && DISCRIMINATOR_FIELDS.has(missing);
        }
        if (e.instancePath === '' && e.keyword === 'additionalProperties') {
          const extra = (e.params as { additionalProperty?: string } | undefined)?.additionalProperty;
          return typeof extra === 'string' && DISCRIMINATOR_FIELDS.has(extra);
        }
        return false;
      });
      let maxRelDepth = 0;
      for (const e of concrete) {
        const d = relativePointerDepth('', e.instancePath);
        if (d > maxRelDepth) maxRelDepth = d;
      }
      scored.push({
        branchIdx: bi,
        errs: collapsedBranchErrs,
        rootTypeMismatch,
        explicitConstMismatch,
        missingDiscriminator,
        maxRelDepth,
        concreteCount: concrete.length || collapsedBranchErrs.length,
      });
    }

    if (scored.length === 0) continue;
    scored.sort((a, b) => {
      if (a.rootTypeMismatch !== b.rootTypeMismatch) return a.rootTypeMismatch ? 1 : -1;
      if (a.explicitConstMismatch !== b.explicitConstMismatch) return a.explicitConstMismatch ? 1 : -1;
      if (a.missingDiscriminator !== b.missingDiscriminator) return a.missingDiscriminator ? 1 : -1;
      if (b.maxRelDepth !== a.maxRelDepth) return b.maxRelDepth - a.maxRelDepth;
      if (a.concreteCount !== b.concreteCount) return a.concreteCount - b.concreteCount;
      return a.branchIdx - b.branchIdx;
    });

    const winner = scored[0];
    replacedPaths.push(wrapper.instancePath);
    for (const e of winner.errs) {
      replacements.push({
        ...e,
        instancePath: `${wrapper.instancePath}${e.instancePath}`,
      });
    }
  }

  const kept = errors.filter(e => !replacedPaths.some(p => isUnderInstancePath(p, e.instancePath)));
  return dropConditionalCascadeErrors([...kept, ...replacements]);
}

function dropConditionalCascadeErrors(errors: ErrorObject[]): ErrorObject[] {
  // When an object is missing a required discriminator (e.g. `change` on fileRef), Ajv evaluates
  // `allOf` conditional `if`/`then`/`else` clauses BEFORE `required` and `properties`. Any errors
  // on or under that object emitted up through the last `if` error preceding `required`
  // (including `$ref`-ed subschemas like `symlinkSide` whose `schemaPath` resets) are vacuous cascades.
  const discReqIndexByPath = new Map<string, number>();
  const lastIfBeforeReqByPath = new Map<string, number>();
  for (let i = 0; i < errors.length; i++) {
    const e = errors[i];
    if (e.keyword === 'required') {
      const missing = (e.params as { missingProperty?: string } | undefined)?.missingProperty;
      if (typeof missing === 'string' && DISCRIMINATOR_FIELDS.has(missing) && !discReqIndexByPath.has(e.instancePath)) {
        discReqIndexByPath.set(e.instancePath, i);
      }
    }
  }
  if (discReqIndexByPath.size === 0) return errors;
  for (let i = 0; i < errors.length; i++) {
    const e = errors[i];
    if (e.keyword === 'if') {
      const reqIdx = discReqIndexByPath.get(e.instancePath);
      if (reqIdx !== undefined && i < reqIdx) {
        lastIfBeforeReqByPath.set(e.instancePath, i);
      }
    }
  }
  return errors.filter((e, i) => {
    for (const [base, reqIdx] of discReqIndexByPath.entries()) {
      if (!isUnderInstancePath(base, e.instancePath)) continue;
      const lastIf = lastIfBeforeReqByPath.get(base);
      if (lastIf !== undefined && i <= lastIf && i < reqIdx) {
        return false;
      }
      if (e.keyword === 'if' || e.schemaPath.includes('/then/') || e.schemaPath.includes('/else/')) {
        return false;
      }
    }
    return true;
  });
}

function collapseAjvErrors(
  errors: ErrorObject[],
  context?: { kind: DocumentKind; document: unknown },
): { selected: ErrorObject[]; truncatedCount: number } {
  let surviving = errors;

  // Phase 1: If any `oneOf`/`anyOf` error occurred and we have the document context,
  // re-run once with the lazily cached verbose validator to pick the single closest union branch!
  if (context && errors.some(e => e.keyword === 'oneOf' || e.keyword === 'anyOf')) {
    const verboseAjv = getVerboseSchemaRegistry();
    const rootId = schemaId(context.kind);
    const verboseValidate = verboseAjv.getSchema(rootId);
    if (verboseValidate && !verboseValidate(context.document) && verboseValidate.errors?.length) {
      surviving = collapseVerboseUnionErrors(verboseValidate.errors, verboseAjv, rootId);
    }
  }

  // Phase 2: Same-path meta-keyword collapse & deduplication
  const byPath = new Map<string, ErrorObject[]>();
  for (const err of surviving) {
    const key = `${err.instancePath}\0${(err as ErrorObject & { propertyName?: string }).propertyName ?? ''}`;
    let list = byPath.get(key);
    if (!list) {
      list = [];
      byPath.set(key, list);
    }
    list.push(err);
  }

  const deduped: ErrorObject[] = [];
  const seenKey = new Set<string>();
  for (const group of byPath.values()) {
    const concrete = group.filter(e => !META_KEYWORDS.has(e.keyword));
    const chosen = concrete.length > 0 ? concrete : group.slice(0, 1);
    for (const err of chosen) {
      const msg = formatAjvError(err);
      const sig = `${err.instancePath}\0${msg}`;
      if (seenKey.has(sig)) continue;
      seenKey.add(sig);
      deduped.push(err);
      if (deduped.length >= MAX_SCHEMA_DIAGNOSTICS) {
        return { selected: deduped, truncatedCount: Math.max(0, surviving.length - deduped.length) };
      }
    }
  }
  return { selected: deduped, truncatedCount: 0 };
}

function checkJsonDomain(value: unknown, ancestors = new Set<unknown>()): void {
  if (value === null || typeof value === 'boolean') return;
  if (typeof value === 'string') {
    requireString(value);
    return;
  }
  if (typeof value === 'number') {
    requireNumber(value);
    return;
  }
  if (typeof value !== 'object' || ancestors.has(value)) {
    throw new NewviewError('schema.invalid-json-domain', 'Expected JSON-compatible values');
  }
  if (!Array.isArray(value) && ![null, Object.prototype].includes(Object.getPrototypeOf(value))) {
    throw new NewviewError('schema.invalid-json-domain', 'Expected a plain JSON object');
  }
  if (Array.isArray(value) && Object.keys(value).length !== value.length) {
    throw new NewviewError('schema.invalid-json-domain', 'Expected a dense array');
  }
  ancestors.add(value);
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    requireString(key);
    checkJsonDomain(child, ancestors);
  }
  ancestors.delete(value);
}

export function validateDocument<T = unknown>(
  kind: DocumentKind,
  document: unknown,
  ast?: { doc: Document; lineCounter: LineCounter; path?: string },
): T {
  if (!DOCUMENT_KINDS.includes(kind)) {
    throw new NewviewError('schema.unknown-kind', `Unknown document kind: ${String(kind)}`);
  }
  requireEdition((document as { schemaVersion?: unknown } | null)?.schemaVersion);
  checkJsonDomain(document);
  const ajv = getSchemaRegistry();
  const validate = ajv.getSchema(schemaId(kind)) as ValidateFunction;
  if (!validate(document)) {
    const { selected } = collapseAjvErrors(validate.errors ?? [], { kind, document });
    const first = selected[0] ?? validate.errors?.[0];
    const loc = ast && first ? resolveYamlPointerLocation(ast.doc, ast.lineCounter, first) : undefined;
    const detail = first ? `Invalid ${kind} schema: ${formatAjvError(first)}` : `Invalid ${kind} schema`;
    throw new NewviewError(`${kind}.invalid`, detail, loc);
  }
  if (kind === 'guide') {
    validateGuideSemantics(document as GuideDoc);
  } else {
    validateConfigSemantics(kind, document as Record<string, unknown>);
  }
  return document as T;
}

function validatePreParsedDiagnostics<T = unknown>(
  kind: DocumentKind,
  parsed: ParsedYamlResult<T>,
  filePath?: string,
): { document?: T; diagnostics: Diagnostic[] } {
  const diagnostics: Diagnostic[] = [];
  try {
    checkJsonDomain(parsed.value);
  } catch (error) {
    const err = error as NewviewError;
    diagnostics.push({
      code: mapErrorCodeToDiagnosticCode(err.code ?? 'schema.invalid-json-domain', kind),
      severity: 'error',
      message: redactText(err.message),
      ...(filePath ? { path: filePath } : {}),
      line: err.line ?? 1,
      column: err.column ?? 1,
    });
    return { diagnostics };
  }
  const ajv = getSchemaRegistry();
  const validate = ajv.getSchema(schemaId(kind)) as ValidateFunction;
  if (!validate(parsed.value)) {
    const { selected, truncatedCount } = collapseAjvErrors(validate.errors ?? [], { kind, document: parsed.value });
    for (const err of selected) {
      const loc = resolveYamlPointerLocation(parsed.doc, parsed.lineCounter, err);
      diagnostics.push({
        code: `${kind}.invalid`,
        severity: 'error',
        message: redactText(formatAjvError(err)),
        ...(filePath ? { path: filePath } : {}),
        ...(loc.line ? { line: loc.line } : {}),
        ...(loc.column ? { column: loc.column } : {}),
      });
    }
    if (truncatedCount > 0) {
      diagnostics.push({
        code: `${kind}.invalid`,
        severity: 'error',
        message: `Additional schema errors omitted (${truncatedCount} more).`,
        ...(filePath ? { path: filePath } : {}),
        line: 1,
        column: 1,
      });
    }
    return { diagnostics };
  }

  const semantic =
    kind === 'guide'
      ? collectGuideSemanticErrors(parsed.value as GuideDoc)
      : collectConfigSemanticErrors(kind, parsed.value as Record<string, unknown>);

  if (semantic.findings.length > 0) {
    for (const finding of semantic.findings) {
      const loc = resolveJsonPointerLocation(parsed.doc, parsed.lineCounter, finding.pointer);
      diagnostics.push({
        code: mapErrorCodeToDiagnosticCode(finding.code, kind),
        severity: 'error',
        message: redactText(finding.message),
        ...(filePath ? { path: filePath } : {}),
        ...(loc.line ? { line: loc.line } : {}),
        ...(loc.column ? { column: loc.column } : {}),
      });
    }
    if (semantic.truncated) {
      diagnostics.push({
        code: `${kind}.invalid`,
        severity: 'error',
        message: 'Additional semantic errors omitted.',
        ...(filePath ? { path: filePath } : {}),
        line: 1,
        column: 1,
      });
    }
    return { diagnostics };
  }

  return { document: parsed.value, diagnostics };
}

export function validateDocumentDiagnostics(
  kind: DocumentKind,
  source: string | Uint8Array,
  filePath?: string,
): { document?: unknown; diagnostics: Diagnostic[] } {
  let parsed: ParsedYamlResult;
  try {
    parsed = parseV1WithAst(source, kind);
  } catch (error) {
    const err = error as NewviewError;
    return {
      diagnostics: [
        {
          code: mapErrorCodeToDiagnosticCode(err.code, kind),
          severity: 'error',
          message: redactText(err.message),
          ...(filePath ? { path: filePath } : {}),
          ...(err.line ? { line: err.line } : {}),
          ...(err.column ? { column: err.column } : {}),
        },
      ],
    };
  }
  return validatePreParsedDiagnostics(kind, parsed, filePath);
}

export interface ParseAndScanResult<T = unknown> {
  document?: T;
  doc?: Document;
  lineCounter?: LineCounter;
  text?: string;
  secrets: SecretFinding[];
  diagnostics: Diagnostic[];
}

/**
 * Single-pass YAML 1.2 AST parser combining mandatory secret scanning (`scanGuideSecrets`) and
 * v1 schema/semantic validation (`validateDocumentDiagnostics`) on one shared AST (`M01`, `W05`).
 *
 * Security invariants (`spec/v1/SECURITY.md`, Finding #09):
 * - Always scans for secrets even when YAML syntax, edition (`schemaVersion: 2`), BOM, duplicate keys,
 *   or UTF-8 decoding fail.
 * - Short-circuits schema/semantic validation whenever `secrets.length > 0` so no value-bearing
 *   diagnostics or unredacted document data are ever exposed.
 */
export function parseAndScanV1<T = unknown>(
  kind: DocumentKind,
  source: string | Uint8Array,
  options: { file?: string } = {},
): ParseAndScanResult<T> {
  const filePath = options.file;
  const byteLen = typeof source === 'string' ? Buffer.byteLength(source, 'utf8') : source.byteLength;
  if (byteLen > MAX_V1_DOCUMENT_BYTES) {
    return {
      secrets: [],
      diagnostics: [
        {
          code: 'yaml.too-large',
          severity: 'error',
          message: `Document size (${byteLen} bytes) exceeds the ${MAX_V1_DOCUMENT_BYTES}-byte limit`,
          ...(filePath ? { path: filePath } : {}),
        },
      ],
    };
  }

  let text: string;
  let invalidUtf8 = false;
  if (typeof source === 'string') {
    text = source;
  } else {
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(source);
    } catch {
      invalidUtf8 = true;
      text = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true }).decode(source);
    }
  }

  const { doc, docsCount, lineCounter } = parseYamlAstRaw(text);
  const secrets = scanGuideSecrets(text, {
    file: filePath ?? `<${kind}>`,
    kind,
    preParsedDoc: docsCount === 1 ? doc : undefined,
    lineCounter,
  });

  if (secrets.length > 0) {
    const diagnostics: Diagnostic[] = secrets.map(secret => ({
      code: 'secret.detected',
      severity: 'error',
      message: `Potential credential detected (${secret.rule}); redacted.`,
      ...(filePath ? { path: filePath } : {}),
      line: secret.line,
      column: secret.column,
    }));
    if (invalidUtf8) {
      diagnostics.push({
        code: 'yaml.invalid-utf8',
        severity: 'error',
        message: 'Document contains invalid UTF-8 byte sequences',
        ...(filePath ? { path: filePath } : {}),
        line: 1,
        column: 1,
      });
    }
    return { doc, lineCounter, text, secrets, diagnostics };
  }

  if (invalidUtf8) {
    return {
      doc,
      lineCounter,
      text,
      secrets: [],
      diagnostics: [
        {
          code: 'yaml.invalid-utf8',
          severity: 'error',
          message: 'Document contains invalid UTF-8 byte sequences',
          ...(filePath ? { path: filePath } : {}),
          line: 1,
          column: 1,
        },
      ],
    };
  }

  let parsed: ParsedYamlResult<T>;
  try {
    parsed = validateParsedYamlProfile<T>(text, doc, lineCounter, kind, docsCount);
  } catch (error) {
    const err = error as NewviewError;
    return {
      doc,
      lineCounter,
      text,
      secrets: [],
      diagnostics: [
        {
          code: mapErrorCodeToDiagnosticCode(err.code, kind),
          severity: 'error',
          message: redactText(err.message),
          ...(filePath ? { path: filePath } : {}),
          ...(err.line ? { line: err.line } : {}),
          ...(err.column ? { column: err.column } : {}),
        },
      ],
    };
  }

  const validated = validatePreParsedDiagnostics<T>(kind, parsed, filePath);
  return {
    document: validated.document,
    doc,
    lineCounter,
    text,
    secrets: [],
    diagnostics: validated.diagnostics,
  };
}

export function loadV1<T = unknown>(kind: DocumentKind, source: string | Uint8Array): T {
  const parsed = parseV1WithAst<T>(source, kind);
  return validateDocument<T>(kind, parsed.value, parsed);
}

export function validateMergeQueueManifest(manifest: unknown): MergeQueueManifest {
  const ajv = getSchemaRegistry();
  const validate = ajv.getSchema('urn:newview:protocol:v1:merge-queue') as ValidateFunction;
  if (!validate(manifest)) {
    const rules = [...new Set((validate.errors ?? []).map(e => e.keyword))];
    throw new NewviewError('merge-queue.invalid', `Invalid merge queue manifest (${rules.join(', ')})`);
  }
  return manifest as MergeQueueManifest;
}

export function validateCliResult(result: CliResult): boolean {
  const ajv = getSchemaRegistry();
  const validate = ajv.getSchema('urn:newview:protocol:v1:result') as ValidateFunction;
  return Boolean(validate(result));
}

function quoteReservedKeys(doc: Document): void {
  visit(doc, {
    Pair(_, pair) {
      // Force double quotes on literal "<<" keys so the v1 YAML profile never rejects its own output (R067)
      if (isScalar(pair.key) && pair.key.value === '<<') {
        pair.key.type = Scalar.QUOTE_DOUBLE;
      }
    },
  });
}

export function stringifyCompactYaml(value: unknown): string {
  const doc = new Document(value, { aliasDuplicateObjects: false });
  quoteReservedKeys(doc);
  visit(doc, {
    Seq(_, seq) {
      if (seq.items.every(isScalar)) seq.flow = true;
    },
    Map(_, map, ancestry) {
      const parent = ancestry.at(-1) as { key?: { value?: string } } | undefined;
      const field = parent?.key?.value;
      if (
        field &&
        ['comparison', 'template', 'anchor', 'before', 'after', 'symbol', 'policyLock'].includes(
          field,
        )
      ) {
        map.flow = true;
      }
    },
  });
  return doc.toString({ lineWidth: 0, flowCollectionPadding: false });
}

const COMPACT_FLOW_MAP_FIELDS = new Set([
  'comparison',
  'template',
  'anchor',
  'before',
  'after',
  'symbol',
  'policyLock',
]);

function hasMultilineScalar(node: Node | null): boolean {
  let found = false;
  visit(node, {
    Scalar(_, scalar) {
      if (typeof scalar.value === 'string' && (scalar.value.includes('\n') || scalar.value.includes('\r'))) {
        found = true;
        return visit.BREAK;
      }
      return undefined;
    },
  });
  return found;
}

/**
 * Creates a YAML AST node for newly authored content using compact flow collections for
 * scalar arrays (`lines: [10, 20]`, `before: [...]`) and compact metadata maps (`before`,
 * `after`, `anchor`, `symbol`, `comparison`, `template`, `policyLock`) while keeping top-level
 * maps, `refs` maps, and multiline `reason`/`body` entries in clean block style.
 * Never mutates existing nodes or strips comments.
 */
export function formatCompactYamlNode(doc: Document, value: unknown): ReturnType<Document['createNode']> {
  const created = doc.createNode(value, { aliasDuplicateObjects: false });
  visit(created, {
    Pair(_, pair) {
      if (isScalar(pair.key) && pair.key.value === '<<') {
        pair.key.type = Scalar.QUOTE_DOUBLE;
      }
    },
    Seq(_, seq) {
      if (seq.items.every(isScalar)) {
        seq.flow = true;
      }
    },
    Map(_, map, ancestry) {
      const parent = ancestry.at(-1) as { key?: { value?: unknown } } | undefined;
      const field = typeof parent?.key?.value === 'string' ? parent.key.value : undefined;
      if (field && COMPACT_FLOW_MAP_FIELDS.has(field) && !hasMultilineScalar(map)) {
        map.flow = true;
      } else if (field === 'ref' && map.items.length <= 3 && !hasMultilineScalar(map)) {
        map.flow = true;
      }
    },
  });
  return created;
}

/**
 * Computes a fast zero-clone 64-bit structural fingerprint of a YAML AST subtree so
 * `patchYamlDocument` detects in-place AST mutations without `.toJSON()` + `JSON.stringify()`
 * across untouched multi-megabyte `refs` and `steps` collections.
 */
function fingerprintYamlAstNode(node: unknown): bigint {
  let h1 = 0x811c9dc5;
  let h2 = 0xcbf29ce4;
  const mixByte = (b: number) => {
    h1 = Math.imul(h1 ^ (b & 0xff), 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (b & 0xff), 0x1b873593) >>> 0;
  };
  const mixInt = (n: number) => {
    mixByte(n & 0xff);
    mixByte((n >>> 8) & 0xff);
    mixByte((n >>> 16) & 0xff);
    mixByte((n >>> 24) & 0xff);
  };
  const mixStr = (s: string) => {
    mixInt(s.length);
    for (let i = 0; i < s.length; i++) {
      const code = s.charCodeAt(i);
      mixByte(code & 0xff);
      mixByte((code >>> 8) & 0xff);
    }
  };
  const mixComments = (n: unknown) => {
    const c = n as { commentBefore?: string | null; comment?: string | null; spaceBefore?: boolean } | null;
    if (!c) return;
    if (c.commentBefore) {
      mixByte(0xc1);
      mixStr(c.commentBefore);
    }
    if (c.comment) {
      mixByte(0xc2);
      mixStr(c.comment);
    }
    if (c.spaceBefore) {
      mixByte(0xc3);
    }
  };
  const walk = (cur: unknown): void => {
    if (cur === null || cur === undefined) {
      mixByte(0x00);
      return;
    }
    mixComments(cur);
    if (isPair(cur)) {
      mixByte(0x18);
      walk(cur.key);
      walk(cur.value);
      return;
    }
    if (isMap(cur)) {
      mixByte(cur.flow ? 0x12 : 0x10);
      mixInt(cur.items.length);
      for (let i = 0; i < cur.items.length; i++) {
        const pair = cur.items[i];
        walk(pair.key);
        walk(pair.value);
      }
      return;
    }
    if (isSeq(cur)) {
      mixByte(cur.flow ? 0x22 : 0x20);
      mixInt(cur.items.length);
      for (let i = 0; i < cur.items.length; i++) {
        walk(cur.items[i]);
      }
      return;
    }
    if (isScalar(cur)) {
      const val = cur.value;
      if (val === null || val === undefined) {
        mixByte(0x30);
      } else if (typeof val === 'boolean') {
        mixByte(val ? 0x31 : 0x32);
      } else if (typeof val === 'number') {
        mixByte(0x33);
        mixStr(Object.is(val, -0) ? '-0' : String(val));
      } else if (typeof val === 'bigint') {
        mixByte(0x34);
        mixStr(val.toString());
      } else if (typeof val === 'string') {
        mixByte(0x35);
        mixStr(val);
      } else {
        mixByte(0x36);
        mixStr(String(val));
      }
      return;
    }
    if (typeof cur === 'string') {
      mixByte(0x41);
      mixStr(cur);
      return;
    }
    if (typeof cur === 'number' || typeof cur === 'boolean' || typeof cur === 'bigint') {
      mixByte(0x42);
      mixStr(String(cur));
      return;
    }
    if (Array.isArray(cur)) {
      mixByte(0x21);
      mixInt(cur.length);
      for (let i = 0; i < cur.length; i++) {
        walk(cur[i]);
      }
      return;
    }
    if (typeof cur === 'object') {
      mixByte(0x11);
      const keys = Object.keys(cur as Record<string, unknown>);
      mixInt(keys.length);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        walk(k);
        walk((cur as Record<string, unknown>)[k]);
      }
      return;
    }
    throw new Error('Non-AST value');
  };
  walk(node);
  return (BigInt(h1 >>> 0) << 32n) | BigInt(h2 >>> 0);
}

/**
 * Targeted YAML edit preserving existing comments, key order, line endings (CRLF vs LF),
 * untouched top-level scalar formatting, and unknown extension payloads (R067, R068).
 */
export function patchYamlDocument(
  source: string,
  mutate: (doc: Document) => void,
): string {
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const doc = parseDocument(source, {
    version: '1.2',
    schema: 'core',
    prettyErrors: false,
  });
  const origCreateNode = doc.createNode.bind(doc);
  doc.createNode = ((value: unknown, options?: Parameters<Document['createNode']>[1]) =>
    origCreateNode(value, { aliasDuplicateObjects: false, ...options })) as Document['createNode'];

  // Snapshot untouched top-level entries by source range & lightweight AST fingerprint before mutation (R068)
  const beforeSnapshots = new Map<string, { raw: string; digest: bigint }>();
  let leadingPrefix = '';
  const rootWasBlockMap = isMap(doc.contents) && !doc.contents.flow;
  if (rootWasBlockMap && isMap(doc.contents)) {
    const items = doc.contents.items;
    const firstKeyStart = items.length > 0 && isScalar(items[0].key) ? items[0].key.range?.[0] : undefined;
    if (firstKeyStart !== undefined && firstKeyStart > 0) {
      leadingPrefix = source.slice(0, firstKeyStart);
    }
    for (let i = 0; i < items.length; i++) {
      const pair = items[i];
      if (!isScalar(pair.key) || typeof pair.key.value !== 'string') continue;
      const start = pair.key.range?.[0];
      const nextStart =
        i + 1 < items.length && isScalar(items[i + 1].key) ? items[i + 1].key.range?.[0] : source.length;
      if (start !== undefined && nextStart !== undefined && nextStart >= start) {
        try {
          beforeSnapshots.set(pair.key.value, {
            raw: source.slice(start, nextStart),
            digest: fingerprintYamlAstNode(pair.value),
          });
        } catch {
          // Ignore non-AST snapshots
        }
      }
    }
  }

  mutate(doc);

  // R068 / N149: Surgically splice ONLY mutated/added top-level keys while preserving untouched
  // top-level keys' EXACT raw source bytes (block scalars, 4-space indentation, flow spacing, comments, CRLF)!
  if (rootWasBlockMap && isMap(doc.contents) && !doc.contents.flow && beforeSnapshots.size > 0) {
    const afterItems = doc.contents.items;
    const afterKeys = afterItems.map(p =>
      isScalar(p.key)
        ? typeof p.key.value === 'string'
          ? p.key.value
          : null
        : typeof p.key === 'string'
          ? p.key
          : null,
    );
    if (afterKeys.every((k): k is string => k !== null)) {
      let allUnchanged = afterKeys.length === beforeSnapshots.size;
      const beforeKeys = [...beforeSnapshots.keys()];
      const serializedParts: Array<{ unchanged: boolean; text: string }> = [];
      let canSplice = true;

      for (let idx = 0; idx < afterItems.length; idx++) {
        const key = afterKeys[idx];
        const pair = afterItems[idx];
        if (beforeKeys[idx] !== key) allUnchanged = false;
        let afterDigest: bigint | undefined;
        try {
          afterDigest = fingerprintYamlAstNode(pair.value);
        } catch {
          allUnchanged = false;
          canSplice = false;
          break;
        }
        const prev = beforeSnapshots.get(key);
        if (prev && prev.digest === afterDigest) {
          serializedParts.push({ unchanged: true, text: prev.raw });
        } else {
          allUnchanged = false;
          const single = new Document(null, { aliasDuplicateObjects: false });
          const blockMap = single.createNode({}) as YAMLMap;
          blockMap.flow = false;
          blockMap.items.push(pair as Pair);
          single.contents = blockMap;
          quoteReservedKeys(single);
          let rendered = single.toString({ lineWidth: 0, flowCollectionPadding: false });
          if (eol === '\r\n') rendered = rendered.replace(/\r?\n/g, '\r\n');
          try {
            const fragDoc = parseDocument(rendered, { version: '1.2', schema: 'core', prettyErrors: false });
            if (fragDoc.errors.length > 0 || !isMap(fragDoc.contents)) {
              canSplice = false;
              break;
            }
          } catch {
            canSplice = false;
            break;
          }
          serializedParts.push({ unchanged: false, text: rendered });
        }
      }

      if (canSplice && allUnchanged) return source;
      if (canSplice && serializedParts.length > 0) {
        let spliced = leadingPrefix;
        for (let i = 0; i < serializedParts.length; i++) {
          const part = serializedParts[i].text;
          if (spliced.length > 0 && !spliced.endsWith('\n')) {
            spliced += eol;
          }
          spliced += part;
        }
        return spliced;
      }
    }
  }

  quoteReservedKeys(doc);
  const out = doc.toString({ lineWidth: 0, flowCollectionPadding: false });
  return eol === '\r\n' ? out.replace(/\r?\n/g, '\r\n') : out;
}
