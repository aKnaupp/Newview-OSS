import { createHash } from 'node:crypto';
import type {
  Anchor,
  Classification,
  Evidence,
  Exclusion,
  FileRef,
  GuideDoc,
  RefEntry,
  Signal,
  Step,
  TextRef,
} from './types.js';

/**
 * RFC 8785 JSON Canonicalization Scheme (JCS) serializer over finite JSON values.
 */
export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error('Cannot canonicalize non-finite number');
    }
    return Object.is(value, -0) ? '0' : JSON.stringify(value);
  }
  if (typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map(item => canonicalizeJson(item)).join(',') + ']';
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    // RFC 8785 sorts object keys by UTF-16 code units (standard JS `<` / `>` string comparison)
    const keys = Object.keys(obj)
      .filter(k => obj[k] !== undefined)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return (
      '{' +
      keys.map(k => JSON.stringify(k) + ':' + canonicalizeJson(obj[k])).join(',') +
      '}'
    );
  }
  throw new Error(`Unsupported value type for JCS canonicalization: ${typeof value}`);
}

export function domainDigest(domain: string, value: unknown): string {
  const payload = canonicalizeJson(['newview', 1, domain, value]);
  return 'sha256:' + createHash('sha256').update(payload, 'utf8').digest('hex');
}

export function splitGitTextLines(source: string): string[] {
  return source.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

export function digestLines(lines: string[]): string {
  return domainDigest('lines-v1', lines);
}

export function computeAnchor(
  allLines: string[],
  firstLineOneBased: number,
  lastLineOneBased: number,
): Anchor {
  const start = firstLineOneBased - 1;
  const end = lastLineOneBased;
  if (start < 0 || end > allLines.length || end <= start) {
    throw new RangeError(
      `Line range [${firstLineOneBased}, ${lastLineOneBased}] exceeds blob line count ${allLines.length}`,
    );
  }
  const before = allLines.slice(Math.max(0, start - 3), start).reverse();
  const after = allLines.slice(end, end + 3);
  const anchor: Anchor = {
    algorithm: 'lines-v1',
    digest: digestLines(allLines.slice(start, end)),
  };
  if (before.length) anchor.before = before.map(line => digestLines([line]));
  if (after.length) anchor.after = after.map(line => digestLines([line]));
  if (start === 0) anchor.atStart = true;
  if (end === allLines.length) anchor.atEnd = true;
  return anchor;
}

export function gitBlobOid(bytes: Buffer, format: 'sha1' | 'sha256' = 'sha1'): string {
  return createHash(format).update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

export interface ExpandedTextSide {
  path: string;
  symbol: { kind: string; name: string } | null;
  blob: string;
  revision?: string;
  lines: [number, number];
  anchor?: Anchor;
}

export interface ExpandedTextRef {
  kind: 'text';
  role: 'change' | 'context';
  repo: string;
  guide?: string;
  before: ExpandedTextSide | null;
  after: ExpandedTextSide | null;
  tags?: string[];
}

export interface ExpandedFileRef {
  kind: 'file';
  role: 'change' | 'context';
  repo: string;
  guide?: string;
  change: FileRef['change'];
  before: FileRef['before'];
  after: FileRef['after'];
  tags?: string[];
}

export type ExpandedRef = ExpandedTextRef | ExpandedFileRef;

export function expandRef(guide: GuideDoc, ref: RefEntry): ExpandedRef {
  const repo = ref.repo ?? guide.repo;
  const role = ref.role ?? 'change';
  if (ref.kind === 'file') {
    return {
      kind: 'file',
      role,
      repo,
      ...(ref.guide ? { guide: ref.guide } : repo === guide.repo ? { guide: guide.id } : {}),
      change: ref.change,
      before: ref.before,
      after: ref.after,
      ...(ref.tags ? { tags: ref.tags } : {}),
    };
  }
  const textRef = ref as TextRef;
  const expandSide = (side: TextRef['before']): ExpandedTextSide | null => {
    if (!side) return null;
    const path = side.path ?? textRef.path;
    if (!path) throw new Error('Text reference side is missing path');
    const symbol = side.symbol !== undefined ? side.symbol : (textRef.symbol ?? null);
    return {
      path,
      symbol,
      blob: side.blob,
      ...(side.revision ? { revision: side.revision } : {}),
      lines: side.lines,
      ...(side.anchor ? { anchor: side.anchor } : {}),
    };
  };
  return {
    kind: 'text',
    role,
    repo,
    ...(textRef.guide ? { guide: textRef.guide } : repo === guide.repo ? { guide: guide.id } : {}),
    before: expandSide(textRef.before),
    after: expandSide(textRef.after),
    ...(textRef.tags ? { tags: textRef.tags } : {}),
  };
}

export interface BlockProjection {
  kind: 'text' | 'file';
  role: 'change' | 'context';
  repo: string;
  before: unknown;
  after: unknown;
  change?: string;
}

export function projectTextSide(
  path: string,
  symbol: { kind: string; name: string } | null,
  selectedLines: string[],
  occurrence: number,
): Record<string, unknown> {
  return {
    path,
    symbol,
    digest: digestLines(selectedLines),
    occurrence,
  };
}

export function normalizeTarget(
  guide: GuideDoc,
  target: string | { repo: string; guide: string; [k: string]: string },
  key: 'ref' | 'step' | 'flow',
): string | { repo: string; guide: string; [k: string]: string } {
  if (typeof target === 'string') return target;
  if (target.repo === guide.repo && target.guide === guide.id) {
    return target[key];
  }
  return { repo: target.repo, guide: target.guide, [key]: target[key] };
}

export interface ResolvedTextSideFingerprint {
  digest: string;
  occurrence: number;
  path?: string;
}

export interface ResolvedBlockInput {
  before?: ResolvedTextSideFingerprint | null;
  after?: ResolvedTextSideFingerprint | null;
  /** Optional pre-projected external block when `target` refers to another resolved guide (R038). */
  externalProjection?: Record<string, unknown> | null;
}

export function qualifiedBlockLookupKey(repo: string, guideId: string, refId: string): string {
  return `${repo}\0${guideId}\0${refId}`;
}

export function qualifyTarget(
  guide: GuideDoc,
  target: string | { repo: string; guide: string; [k: string]: string },
  key: 'ref' | 'step' | 'flow',
): { repo: string; guide: string; [k: string]: string } {
  if (typeof target === 'string') {
    return { repo: guide.repo, guide: guide.id, [key]: target };
  }
  return { repo: target.repo, guide: target.guide, [key]: target[key] };
}

export function projectBlock(
  guide: GuideDoc,
  refId: string,
  resolved?: ResolvedBlockInput,
  options: { sides?: Array<'before' | 'after'>; fullFileSide?: boolean } = {},
): Record<string, unknown> | null {
  const raw = guide.refs?.[refId];
  if (!raw) return null;
  const exp = expandRef(guide, raw);
  const includeBefore = !options.sides || options.sides.includes('before');
  const includeAfter = !options.sides || options.sides.includes('after');

  if (exp.kind === 'file') {
    const projSide = (side: typeof exp.before) => {
      if (!side) return null;
      if (!options.fullFileSide) {
        if (exp.change === 'rename') return { path: side.path };
        if (exp.change === 'mode') return { path: side.path, mode: side.mode };
      }
      return { path: side.path, mode: side.mode, object: side.object };
    };
    return {
      kind: 'file',
      role: exp.role,
      repo: exp.repo,
      ...(exp.guide ? { guide: exp.guide } : {}),
      change: exp.change,
      ...(includeBefore ? { before: projSide(exp.before) } : {}),
      ...(includeAfter ? { after: projSide(exp.after) } : {}),
      ...(exp.tags ? { tags: exp.tags } : {}),
    };
  }
  const projText = (side: ExpandedTextSide | null, resSide?: ResolvedTextSideFingerprint | null) => {
    if (!side) return null;
    const digest = resSide?.digest ?? side.anchor?.digest;
    const occurrence = resSide?.occurrence ?? 1;
    return {
      path: resSide?.path ?? side.path,
      symbol: side.symbol,
      digest: digest ?? null,
      occurrence,
    };
  };
  return {
    kind: 'text',
    role: exp.role,
    repo: exp.repo,
    ...(exp.guide ? { guide: exp.guide } : {}),
    ...(includeBefore ? { before: projText(exp.before, resolved?.before) } : {}),
    ...(includeAfter ? { after: projText(exp.after, resolved?.after) } : {}),
    ...(exp.tags ? { tags: exp.tags } : {}),
  };
}

export function projectSelectedRef(
  guide: GuideDoc,
  target: string | { repo: string; guide: string; ref: string },
  resolvedBlocks: Map<string, ResolvedBlockInput> = new Map(),
): unknown {
  const qualified = qualifyTarget(guide, target, 'ref');
  if (qualified.repo !== guide.repo || qualified.guide !== guide.id) {
    const ext =
      resolvedBlocks.get(qualifiedBlockLookupKey(qualified.repo, qualified.guide, qualified.ref)) ??
      resolvedBlocks.get(`${qualified.repo}/${qualified.guide}#${qualified.ref}`);
    if (ext) {
      if (ext.externalProjection !== undefined) {
        return [qualified, ext.externalProjection];
      }
      if (ext.before !== undefined || ext.after !== undefined) {
        return [
          qualified,
          {
            before: ext.before ?? null,
            after: ext.after ?? null,
          },
        ];
      }
    }
    return qualified;
  }
  const raw = guide.refs?.[qualified.ref];
  if (raw && (raw.role ?? 'change') === 'context' && raw.repo && raw.repo !== guide.repo) {
    return qualified;
  }
  return [qualified, projectBlock(guide, qualified.ref, resolvedBlocks.get(qualified.ref))];
}

/**
 * Exact spec/v1/FRAGMENTS.md `step-v1` in-memory step fingerprint.
 */
export function computeStepFingerprint(
  guide: GuideDoc,
  step: Step,
  resolvedBlocks: Map<string, ResolvedBlockInput> = new Map(),
): string {
  const stepLocalRefKeys = new Set<string>();
  const projectRefPair = (
    target: string | { repo: string; guide: string; ref: string },
  ): unknown => {
    const qualified = qualifyTarget(guide, target, 'ref');
    if (qualified.repo === guide.repo && qualified.guide === guide.id) {
      stepLocalRefKeys.add(qualified.ref);
    }
    return projectSelectedRef(guide, target, resolvedBlocks);
  };

  let body = step.body;
  let refs: unknown[] | undefined;
  let content: unknown[] | undefined;

  if (step.refs) {
    refs = step.refs.map(projectRefPair);
  } else if (step.content) {
    let items = [...step.content];
    if (body === undefined && items.length > 0 && 'text' in items[0]) {
      body = items[0].text;
      items = items.slice(1);
    }
    if (items.length === 0) {
      // Omit both refs and content
    } else if (items.every(item => 'ref' in item)) {
      refs = items.map(item => projectRefPair((item as { ref: string | { repo: string; guide: string; ref: string } }).ref));
    } else {
      content = items.map(item =>
        'text' in item ? { text: item.text } : { ref: projectRefPair(item.ref) },
      );
    }
  }

  const evidenceMap = new Map((guide.evidence ?? []).map(e => [e.id, e]));
  const stepEvidenceIds = new Set(step.evidence ?? []);
  const projectedEvidence = (step.evidence ?? []).map(id => {
    const ev = evidenceMap.get(id);
    if (!ev) return { id };
    return {
      ...ev,
      ref: projectRefPair(ev.ref),
    };
  });

  const projectedBranch = step.branch
    ? {
        at: projectRefPair(step.branch.at),
        choices: step.branch.choices.map(c => ({
          id: c.id,
          when: c.when,
          ...(c.to !== undefined ? { to: qualifyTarget(guide, c.to, 'step') } : {}),
          ...(c.outcome !== undefined ? { outcome: c.outcome } : {}),
        })),
      }
    : undefined;

  // Project applicable classifications in declaration order (spec/v1/FRAGMENTS.md#classification-scope)
  const projectedClassifications: unknown[] = [];
  for (const mark of guide.classifications ?? []) {
    const rawRef = guide.refs?.[mark.ref];
    if (!rawRef) continue;
    const markTests = Array.isArray(mark.test) ? mark.test : mark.test ? [mark.test] : [];
    const applies =
      stepLocalRefKeys.has(mark.ref) || markTests.some(tid => stepEvidenceIds.has(tid));
    if (!applies) continue;

    const exp = expandRef(guide, rawRef);
    const sides: Array<'before' | 'after'> = mark.side
      ? [mark.side]
      : (['before', 'after'] as const).filter(s => Boolean(exp[s]));
    const scopedBlock = projectBlock(guide, mark.ref, resolvedBlocks.get(mark.ref), {
      sides,
      fullFileSide: exp.kind === 'file',
    });
    projectedClassifications.push({
      kind: mark.kind,
      sides,
      ref: [qualifyTarget(guide, mark.ref, 'ref'), scopedBlock],
      ...(markTests.length ? { test: markTests } : {}),
    });
  }

  const projectedStep: Record<string, unknown> = {
    id: step.id,
    title: step.title,
    ...(step.section !== undefined ? { section: step.section } : {}),
    ...(body !== undefined ? { body } : {}),
    ...(refs !== undefined ? { refs } : {}),
    ...(content !== undefined ? { content } : {}),
    ...(projectedBranch ? { branch: projectedBranch } : {}),
    ...(step.next !== undefined ? { next: qualifyTarget(guide, step.next, 'step') } : {}),
    ...(step.outcome !== undefined ? { outcome: step.outcome } : {}),
    ...(step.relatedFlows
      ? { relatedFlows: step.relatedFlows.map(f => qualifyTarget(guide, f, 'flow')) }
      : {}),
    ...(projectedEvidence.length ? { evidence: projectedEvidence } : {}),
    ...(projectedClassifications.length ? { classifications: projectedClassifications } : {}),
    ...(step.testNote !== undefined ? { testNote: step.testNote } : {}),
    ...(step.corrects !== undefined ? { corrects: step.corrects } : {}),
    ...(step.tags !== undefined ? { tags: step.tags } : {}),
  };

  return domainDigest('step-v1', [guide.repo, guide.id, projectedStep]);
}

export function computeSessionStepFingerprint(
  guide: GuideDoc,
  step: Step,
  blockProjections: Record<string, unknown>,
  _evidenceMap?: Map<string, Evidence>,
): string {
  const map = new Map<string, ResolvedBlockInput>();
  for (const [k, v] of Object.entries(blockProjections)) {
    if (v && typeof v === 'object') {
      map.set(k, v as ResolvedBlockInput);
    }
  }
  return computeStepFingerprint(guide, step, map);
}

export function computeExclusionFingerprint(
  rule: string,
  reason: string,
  selectedBlockProjection: unknown,
): string {
  return domainDigest('exclusion-v1', [rule, reason, selectedBlockProjection]);
}

export function computeDismissalFingerprint(
  rule: string,
  reason: string,
  selectedBlockProjection: unknown,
): string {
  return domainDigest('dismissal-v1', [rule, reason, selectedBlockProjection]);
}

export function computeClassificationFingerprint(
  classification: Classification,
  selectedBlockProjection: unknown,
): string {
  return domainDigest('classification-v1', [
    classification.kind,
    classification.ref,
    classification.side ?? null,
    classification.test ?? null,
    selectedBlockProjection,
  ]);
}

export function computeGuideProjection(
  guide: GuideDoc,
  stepFingerprints: Record<string, string>,
): string {
  const payload: Record<string, unknown> = {
    schemaVersion: guide.schemaVersion,
    id: guide.id,
    changeId: guide.changeId,
    repo: guide.repo,
    title: guide.title,
    purpose: guide.purpose,
    ...(guide.template ? { template: guide.template } : {}),
    ...(guide.coordination ? { coordination: guide.coordination } : {}),
    ...(guide.tags ? { tags: guide.tags } : {}),
    ...(guide.entry !== undefined ? { entry: guide.entry } : {}),
    ...(guide.flows ? { flows: guide.flows } : {}),
    steps: guide.steps.map(s => [s.id, stepFingerprints[s.id] ?? null]),
    ...(guide.scenarios ? { scenarios: guide.scenarios } : {}),
    ...(guide.signals ? { signals: guide.signals } : {}),
    ...(guide.architecture ? { architecture: guide.architecture } : {}),
    ...(guide.classifications ? { classifications: guide.classifications } : {}),
    ...(guide.exclusions ? { exclusions: guide.exclusions } : {}),
    ...(guide.decisions ? { decisions: guide.decisions } : {}),
    ...(guide.tryLocally ? { tryLocally: guide.tryLocally } : {}),
    ...(guide.reverts ? { reverts: guide.reverts } : {}),
    ...(guide.questions ? { questions: guide.questions } : {}),
  };
  return domainDigest('guide-v1', payload);
}

export type { Exclusion, Signal };
