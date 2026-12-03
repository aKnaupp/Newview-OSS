import { createRequire } from 'node:module';
import { encode as encodeToon } from '@toon-format/toon';
import { Document, isScalar, parse as parseYaml, Scalar, visit } from 'yaml';
import type { GuideDoc, RefTarget, Step } from './types.js';
import { redactContext } from './secrets.js';
import { canonicalizeJson, expandRef } from './fingerprints.js';

export interface StepCodeSideSnippet {
  path: string;
  revision?: string;
  scope?: 'commits' | 'staged' | 'worktree' | 'integrated';
  symbol?: { kind: string; name: string } | null;
  lines?: [number, number];
  code?: string;
  mode?: string;
  object?: string;
  unavailable?: string;
}

export interface StepCodeSnippet {
  repo: string;
  ref: string;
  kind?: 'text' | 'file';
  change?: string;
  role: 'change' | 'context';
  path: string;
  symbol: { kind: string; name: string } | null;
  before: StepCodeSideSnippet | null;
  after: StepCodeSideSnippet | null;
  unavailable?: string;
}

export interface StepContextPayload {
  guide: { id: string; repo: string; title: string; purpose: string };
  step: {
    id: string;
    title: string;
    body?: string;
    content?: Array<{ text: string } | { ref: string }>;
    branch?: Step['branch'];
    next?: Step['next'];
    outcome?: string;
    testNote?: string;
  };
  blocks: StepCodeSnippet[];
  tests?: Array<{ id: string; label: string; description?: string; block?: StepCodeSnippet }>;
  decisions?: GuideDoc['decisions'];
  signals?: GuideDoc['signals'];
}

export interface EncodedContextCandidates {
  tokenizer: 'o200k_base';
  counts: { yaml: number; toon: number };
  fewest: 'yaml' | 'toon' | 'tie';
  yaml: string;
  toon: string;
  unavailable?: { yaml?: string; toon?: string };
}

type O200kEncodeFn = (text: string, options?: { disallowedSpecial?: Set<string> }) => number[];
let cachedO200kEncode: O200kEncodeFn | null = null;

/**
 * Lazily loads `gpt-tokenizer/encoding/o200k_base` ONLY when token counting is actually requested,
 * avoiding a ~160ms CLI startup hit and stripping 2.75 MB from non-context bundles such as `indexWorker.cjs` (R035).
 */
function getO200kEncoder(): O200kEncodeFn {
  if (cachedO200kEncode) return cachedO200kEncode;
  const req = createRequire(import.meta.url);
  let mod: { encode?: O200kEncodeFn } | undefined;
  try {
    mod = req('gpt-tokenizer/encoding/o200k_base') as { encode?: O200kEncodeFn };
  } catch (primaryErr) {
    // R035 / N014: In bundled VSIX distributions without node_modules, load the lazy sibling chunk `o200kTokenizer.cjs`.
    try {
      mod = req('./o200kTokenizer.cjs') as { encode?: O200kEncodeFn };
    } catch {
      throw primaryErr;
    }
  }
  if (!mod || typeof mod.encode !== 'function') {
    throw new Error('o200k_base tokenizer module did not export encode()');
  }
  cachedO200kEncode = mod.encode;
  return cachedO200kEncode;
}

function countO200kTokens(text: string): number {
  const encode = getO200kEncoder();
  // Treat special markers such as `<|endoftext|>` or `<|im_start|>` as ordinary text instead of throwing (R037)
  return encode(text, { disallowedSpecial: new Set() }).length;
}

function serializeYaml(value: unknown, forceDoubleQuoteWhitespace = false): string {
  const doc = new Document(value, { aliasDuplicateObjects: false });
  visit(doc, {
    Pair(_, pair) {
      if (isScalar(pair.key) && pair.key.value === '<<') {
        pair.key.type = Scalar.QUOTE_DOUBLE;
      }
    },
    Scalar(_, scalar) {
      if (typeof scalar.value === 'string') {
        const s = scalar.value;
        // Whitespace-only or blank-line-only multiline strings lose indentation in YAML block scalars (R036)
        if (forceDoubleQuoteWhitespace || (/^[\t \r\n]+$/.test(s) && s.length > 0)) {
          scalar.type = Scalar.QUOTE_DOUBLE;
        }
      }
    },
    Seq(_, seq) {
      if (seq.items.every(isScalar)) seq.flow = true;
    },
    Map(_, map, ancestry) {
      const parent = ancestry.at(-1) as { key?: { value?: string } } | undefined;
      if (parent?.key?.value && ['symbol', 'lines'].includes(parent.key.value)) {
        map.flow = true;
      }
    },
  });
  return doc.toString({ lineWidth: 0, flowCollectionPadding: false });
}

function serializeYamlVerified(value: unknown): { text: string; unavailable?: string } {
  const expected = canonicalizeJson(value);
  for (const forceQuote of [false, true]) {
    try {
      const yamlText = serializeYaml(value, forceQuote);
      const roundTripped = parseYaml(yamlText);
      if (canonicalizeJson(roundTripped) === expected) {
        return { text: yamlText };
      }
    } catch {
      // Retry with double-quoted strings on first failure
    }
  }
  // Final safe JSON-subset YAML fallback (every JSON document is valid YAML 1.2)
  const jsonFallback = JSON.stringify(value, null, 2) + '\n';
  return { text: jsonFallback };
}

function normalizeLocalRefId(guide: GuideDoc, target: RefTarget): { localId?: string; displayId: string; repo: string } {
  if (typeof target === 'string') {
    return { localId: target, displayId: target, repo: guide.repo };
  }
  if (target.repo === guide.repo && target.guide === guide.id) {
    return { localId: target.ref, displayId: target.ref, repo: guide.repo };
  }
  return { displayId: `${target.repo}/${target.guide}#${target.ref}`, repo: target.repo };
}

export interface ResolvedTextSideForSnippet {
  status: 'verified' | 'ambiguous' | 'stale' | 'unavailable';
  path: string;
  revision?: string;
  scope?: 'commits' | 'staged' | 'worktree' | 'integrated';
  symbol?: { kind: string; name: string } | null;
  lines?: [number, number];
  selectedLines?: string[];
  reason?: string;
}

/**
 * Shared D15 helper used by both CLI (`newview context`) and VS Code ("Copy context for a question"):
 * omits source code whenever a side is `stale`, `ambiguous`, or `unavailable`, emitting ONLY the
 * explicit `unavailable` reason per `spec/v1/AI.md` (`D15=B`).
 */
export function buildTextSideSnippetFromResolution(
  side: ResolvedTextSideForSnippet | null | undefined,
): StepCodeSideSnippet | null {
  if (!side) return null;
  if (side.status === 'verified' && side.selectedLines) {
    return {
      path: side.path,
      ...(side.revision ? { revision: side.revision } : {}),
      ...(side.scope ? { scope: side.scope } : {}),
      ...(side.symbol !== undefined ? { symbol: side.symbol } : {}),
      ...(side.lines ? { lines: side.lines } : {}),
      code: side.selectedLines.join(''),
    };
  }
  return {
    path: side.path,
    ...(side.revision ? { revision: side.revision } : {}),
    ...(side.scope ? { scope: side.scope } : {}),
    ...(side.symbol !== undefined ? { symbol: side.symbol } : {}),
    unavailable: side.reason ?? `Selection is ${side.status}; source code omitted.`,
  };
}

export function buildStepContextPayload(
  guide: GuideDoc,
  step: Step,
  readSnippet: (refId: string) => StepCodeSnippet,
  readExternalSnippet?: (target: { repo: string; guide: string; ref: string }) => StepCodeSnippet,
): StepContextPayload {
  const rawDisplayedTargets: RefTarget[] = step.refs
    ? step.refs
    : (step.content ?? [])
        .filter((item): item is { ref: RefTarget } => 'ref' in item)
        .map(item => item.ref);

  const stepLocalRefs = new Set<string>();
  const blocks = rawDisplayedTargets.map(target => {
    const norm = normalizeLocalRefId(guide, target);
    if (norm.localId && guide.refs?.[norm.localId]) {
      stepLocalRefs.add(norm.localId);
      return readSnippet(norm.localId);
    }
    if (typeof target === 'object' && readExternalSnippet) {
      return readExternalSnippet(target);
    }
    return {
      repo: norm.repo,
      ref: norm.displayId,
      role: 'context' as const,
      path: norm.displayId,
      symbol: null,
      before: null,
      after: null,
      unavailable: 'Referenced block is outside this local guide or unavailable.',
    };
  });

  const evidenceMap = new Map((guide.evidence ?? []).map(e => [e.id, e]));
  const tests = (step.evidence ?? [])
    .map(id => evidenceMap.get(id))
    .filter((e): e is NonNullable<typeof e> => Boolean(e && e.kind === 'test'))
    .map(ev => {
      const norm = normalizeLocalRefId(guide, ev.ref);
      if (norm.localId) stepLocalRefs.add(norm.localId);
      return {
        id: ev.id,
        label: ev.label,
        ...(ev.description ? { description: ev.description } : {}),
        ...(norm.localId && guide.refs?.[norm.localId]
          ? { block: readSnippet(norm.localId) }
          : {}),
      };
    });

  // Scope decisions and signals to this step
  const stepDecisions = (guide.decisions ?? []).filter(
    d => !d.steps || d.steps.includes(step.id),
  );
  const stepSignals = (guide.signals ?? []).filter(s => {
    const norm = normalizeLocalRefId(guide, s.ref);
    return norm.localId ? stepLocalRefs.has(norm.localId) : false;
  });

  const payload: StepContextPayload = {
    guide: {
      id: guide.id,
      repo: guide.repo,
      title: guide.title,
      purpose: guide.purpose,
    },
    step: {
      id: step.id,
      title: step.title,
      ...(step.body ? { body: step.body } : {}),
      ...(step.content
        ? {
            content: step.content.map(c =>
              'text' in c
                ? { text: c.text }
                : { ref: normalizeLocalRefId(guide, c.ref).displayId },
            ),
          }
        : {}),
      ...(step.branch ? { branch: step.branch } : {}),
      ...(step.next ? { next: step.next } : {}),
      ...(step.outcome ? { outcome: step.outcome } : {}),
      ...(step.testNote ? { testNote: step.testNote } : {}),
    },
    blocks,
    ...(tests.length ? { tests } : {}),
    ...(stepDecisions.length ? { decisions: stepDecisions } : {}),
    ...(stepSignals.length ? { signals: stepSignals } : {}),
  };

  return redactContext(payload);
}

export function encodeContextCandidates(redactedPayload: StepContextPayload): EncodedContextCandidates {
  const safe = redactContext(redactedPayload);
  const yamlRes = serializeYamlVerified(safe);
  const yamlText = yamlRes.text;
  const unavailable: { yaml?: string; toon?: string } = {};

  let toonText = '';
  try {
    const toonBody = encodeToon(safe);
    toonText = `Format: TOON (Token-Oriented Object Notation)\n${toonBody}`;
  } catch (err) {
    // N015: Never substitute YAML text as a fake TOON candidate when TOON encoding fails!
    unavailable.toon = `TOON encoding unavailable: ${(err as Error).message}`;
    toonText = '';
  }

  let yamlTokens = 0;
  let toonTokens = 0;
  try {
    yamlTokens = countO200kTokens(yamlText);
  } catch (err) {
    unavailable.yaml = `Token counting failed: ${(err as Error).message}`;
    yamlTokens = Math.ceil(yamlText.length / 4);
  }
  try {
    toonTokens = unavailable.toon ? Number.MAX_SAFE_INTEGER : countO200kTokens(toonText);
  } catch (err) {
    unavailable.toon = `Token counting failed: ${(err as Error).message}`;
    toonTokens = Math.ceil(toonText.length / 4);
  }

  const fewest: 'yaml' | 'toon' | 'tie' =
    unavailable.toon
      ? 'yaml'
      : yamlTokens < toonTokens
        ? 'yaml'
        : toonTokens < yamlTokens
          ? 'toon'
          : 'tie';

  return {
    tokenizer: 'o200k_base',
    counts: { yaml: yamlTokens, toon: unavailable.toon ? 0 : toonTokens },
    fewest,
    yaml: yamlText,
    toon: toonText,
    ...(unavailable.yaml || unavailable.toon ? { unavailable } : {}),
  };
}

export { expandRef };
