import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type {
  ClonesDoc,
  ConfigDoc,
  ExclusionRule,
  GuideNamingConfig,
  LockDoc,
  PolicyRule,
  PolicySeverity,
  SignalClause,
  SignalDetector,
  TemplateDoc,
} from './types.js';
import { loadV1, NewviewError, stringifyCompactYaml } from './schemas.js';
import { canonicalizeJson, gitBlobOid } from './fingerprints.js';

export const BUILTIN_V1_TEMPLATE: TemplateDoc = {
  schemaVersion: 1,
  id: 'builtin',
  version: '1',
  coverage: {
    severity: { local: 'warning', ci: 'error' },
    allowRepositoryOverride: true,
  },
};

type CompiledGlobSegment =
  | { kind: 'globstar' }
  | { kind: 'literal'; text: string }
  | { kind: 'wildcard'; chars: string[]; hasQuestion: boolean };

const compiledGlobCache = new Map<string, CompiledGlobSegment[]>();
const MAX_GLOB_CACHE_SIZE = 4096;

/**
 * Compiles a Newview v1 portable glob (`spec/v1/CONFIGURATION.md`) into collapsed
 * path segments: `globstar` represents whole-segment `**`, `literal` enables O(1) string equality,
 * and `wildcard` splits into Unicode code points so `?` matches a single code point (N135, N144).
 */
/**
 * Smooth O(1) LRU-style bounded Map helper replacing full `Map.clear()` cliff evictions.
 */
export function getBoundedCacheEntry<K, V>(cache: Map<K, V>, key: K): V | undefined {
  if (!cache.has(key)) return undefined;
  const value = cache.get(key) as V;
  cache.delete(key);
  cache.set(key, value);
  return value;
}

export function setBoundedCacheEntry<K, V>(cache: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= maxEntries) {
    const oldest = cache.keys().next();
    if (!oldest.done) {
      cache.delete(oldest.value);
    }
  }
  cache.set(key, value);
}

function compileV1GlobSegments(pattern: string): CompiledGlobSegment[] {
  const cached = getBoundedCacheEntry(compiledGlobCache, pattern);
  if (cached) return cached;

  const rawSegs = pattern.split('/');
  const segs: CompiledGlobSegment[] = [];
  for (const seg of rawSegs) {
    if (seg === '**') {
      if (segs.length === 0 || segs[segs.length - 1].kind !== 'globstar') {
        segs.push({ kind: 'globstar' });
      }
    } else if (!seg.includes('*') && !seg.includes('?')) {
      segs.push({ kind: 'literal', text: seg });
    } else {
      segs.push({ kind: 'wildcard', chars: Array.from(seg), hasQuestion: seg.includes('?') });
    }
  }
  setBoundedCacheEntry(compiledGlobCache, pattern, segs, MAX_GLOB_CACHE_SIZE);
  return segs;
}

/**
 * Linear-time two-pointer wildcard matcher on Unicode code points (`*` and `?`).
 * Checks `*` BEFORE literal equality so a literal `*` in a filename never disables wildcard backtracking (N135)!
 */
function matchSegmentChars(pat: string[], text: string[]): boolean {
  let pi = 0;
  let ti = 0;
  let starPi = -1;
  let starTi = 0;
  while (ti < text.length) {
    if (pi < pat.length && pat[pi] === '*') {
      starPi = pi++;
      starTi = ti;
    } else if (pi < pat.length && (pat[pi] === '?' || pat[pi] === text[ti])) {
      pi++;
      ti++;
    } else if (starPi !== -1) {
      pi = starPi + 1;
      ti = ++starTi;
    } else {
      return false;
    }
  }
  while (pi < pat.length && pat[pi] === '*') pi++;
  return pi === pat.length;
}

function matchCompiledSegment(patSeg: CompiledGlobSegment, rawSeg: string, charsCache: Array<string[] | undefined>, idx: number): boolean {
  if (patSeg.kind === 'literal') {
    return rawSeg === patSeg.text;
  }
  if (patSeg.kind !== 'wildcard') return false;
  let textChars = charsCache[idx];
  if (!textChars) {
    textChars = Array.from(rawSeg);
    charsCache[idx] = textChars;
  }
  return matchSegmentChars(patSeg.chars, textChars);
}

/**
 * Linear-time segment-level v1 glob matcher (`R039`, `R040`, `R042`, `N135`, `N144`):
 * - Accepts pre-split path segments so multi-pattern calls never re-split the path (`N144`).
 * - Does NOT convert `\` to `/` so Git paths containing literal backslashes cannot evade rules (`R042`).
 * - `**` matches zero or more path segments regardless of embedded `\n`/`\r`/U+2028/U+2029 (`R039`).
 * - Worst-case O(segments * segmentLen) with zero exponential regex backtracking (`R040`).
 */
function testV1GlobSegments(pattern: string, pathSegs: string[], charsCache: Array<string[] | undefined>): boolean {
  const patSegs = compileV1GlobSegments(pattern);

  let pi = 0;
  let ti = 0;
  let starPi = -1;
  let starTi = 0;

  while (ti < pathSegs.length) {
    if (pi < patSegs.length && patSegs[pi].kind === 'globstar') {
      starPi = pi++;
      starTi = ti;
    } else if (pi < patSegs.length && matchCompiledSegment(patSegs[pi], pathSegs[ti], charsCache, ti)) {
      pi++;
      ti++;
    } else if (starPi !== -1) {
      pi = starPi + 1;
      ti = ++starTi;
    } else {
      return false;
    }
  }
  while (pi < patSegs.length && patSegs[pi].kind === 'globstar') pi++;
  return pi === patSegs.length;
}

export function matchGlob(filePath: string, patterns: string[], excludePaths?: string[]): boolean {
  if (!patterns.length) return false;
  const pathSegs = filePath.split('/');
  const charsCache: Array<string[] | undefined> = new Array(pathSegs.length);
  const included = patterns.some(pat => testV1GlobSegments(pat, pathSegs, charsCache));
  if (!included) return false;
  if (excludePaths?.length) {
    const excluded = excludePaths.some(pat => testV1GlobSegments(pat, pathSegs, charsCache));
    if (excluded) return false;
  }
  return true;
}

/**
 * Evaluates a signal clause's `paths` and `excludePaths` against a Git path.
 * When `paths` is omitted (a `contains`-only clause), all paths match unless excluded by `excludePaths` (`R119`).
 */
export function matchClausePath(
  filePath: string,
  clause: { paths?: string[]; excludePaths?: string[] },
): boolean {
  if (!clause.paths?.length && !clause.excludePaths?.length) return true;
  const pathSegs = filePath.split('/');
  const charsCache: Array<string[] | undefined> = new Array(pathSegs.length);
  if (clause.paths?.length) {
    if (!clause.paths.some(pat => testV1GlobSegments(pat, pathSegs, charsCache))) return false;
  }
  if (clause.excludePaths?.length) {
    if (clause.excludePaths.some(pat => testV1GlobSegments(pat, pathSegs, charsCache))) return false;
  }
  return true;
}

export function normalizeSignalClauses(detector: SignalDetector | undefined): SignalClause[] {
  if (!detector) return [];
  if ('anyOf' in detector) return detector.anyOf;
  return [detector];
}

export function mergeSignalDetectors(
  ...layers: Array<Record<string, SignalDetector> | undefined>
): Record<string, SignalDetector> {
  const merged: Record<
    string,
    { clauses: SignalClause[]; introducedByLayer: number; allowDismissal?: boolean }
  > = {};
  layers.forEach((layer, layerIndex) => {
    if (!layer) return;
    for (const [name, detector] of Object.entries(layer)) {
      const clauses = normalizeSignalClauses(detector);
      if (!merged[name]) {
        merged[name] = { clauses: [], introducedByLayer: layerIndex };
      }
      // Only the layer introducing the signal may set its default allowDismissal (R046)
      if (merged[name].introducedByLayer === layerIndex && detector.allowDismissal !== undefined) {
        merged[name].allowDismissal = detector.allowDismissal;
      }
      for (const rawClause of clauses) {
        const clause: SignalClause = {
          ...(rawClause.paths ? { paths: rawClause.paths } : {}),
          ...(rawClause.excludePaths ? { excludePaths: rawClause.excludePaths } : {}),
          ...(rawClause.contains ? { contains: rawClause.contains } : {}),
        };
        const key = canonicalizeJson(clause);
        if (!merged[name].clauses.some(existing => canonicalizeJson(existing) === key)) {
          merged[name].clauses.push(clause);
        }
      }
    }
  });
  const result: Record<string, SignalDetector> = {};
  for (const [name, entry] of Object.entries(merged)) {
    if (entry.clauses.length === 1) {
      result[name] = {
        ...entry.clauses[0],
        ...(entry.allowDismissal !== undefined ? { allowDismissal: entry.allowDismissal } : {}),
      };
    } else {
      result[name] = {
        anyOf: entry.clauses,
        ...(entry.allowDismissal !== undefined ? { allowDismissal: entry.allowDismissal } : {}),
      };
    }
  }
  return result;
}

function escapeJsonPointerSegment(seg: string): string {
  return seg.replace(/~/g, '~0').replace(/\//g, '~1');
}

function resolveJsonPointerNode(root: unknown, pointer: string): { exists: boolean; value?: unknown } {
  if (pointer === '') return { exists: true, value: root };
  if (!pointer.startsWith('/')) return { exists: false };
  const parts = pointer
    .slice(1)
    .split('/')
    .map(p => p.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cur: unknown = root;
  for (const part of parts) {
    if (Array.isArray(cur)) {
      if (!/^(?:0|[1-9]\d*)$/.test(part)) return { exists: false };
      const idx = Number(part);
      if (idx < 0 || idx >= cur.length) return { exists: false };
      cur = cur[idx];
    } else if (cur && typeof cur === 'object' && Object.prototype.hasOwnProperty.call(cur, part)) {
      cur = (cur as Record<string, unknown>)[part];
    } else {
      return { exists: false };
    }
  }
  return { exists: true, value: cur };
}

export function resolveInheritedOrigin(
  origins: Record<string, 'builtin' | 'team' | 'project' | 'repository'>,
  pointer: string,
): 'builtin' | 'team' | 'project' | 'repository' | undefined {
  let cur = pointer;
  while (true) {
    if (Object.hasOwn(origins, cur)) return origins[cur];
    const slash = cur.lastIndexOf('/');
    if (slash <= 0) break;
    cur = cur.slice(0, slash);
  }
  return Object.hasOwn(origins, '') ? origins[''] : undefined;
}

function collectLeafPointers(node: unknown, prefix: string, out: string[]): void {
  if (node === null || typeof node !== 'object') {
    out.push(prefix);
    return;
  }
  if (Array.isArray(node)) {
    if (node.length === 0) {
      out.push(prefix);
      return;
    }
    for (let i = 0; i < node.length; i++) {
      collectLeafPointers(node[i], `${prefix}/${i}`, out);
    }
    return;
  }
  const entries = Object.entries(node as Record<string, unknown>);
  if (entries.length === 0) {
    out.push(prefix);
    return;
  }
  for (const [k, v] of entries) {
    collectLeafPointers(v, `${prefix}/${escapeJsonPointerSegment(k)}`, out);
  }
}

function originsSemanticallyEqual(
  root: Record<string, unknown>,
  actual: Record<string, 'builtin' | 'team' | 'project' | 'repository'>,
  expected: Record<string, 'builtin' | 'team' | 'project' | 'repository'>,
): boolean {
  const leaves: string[] = [];
  collectLeafPointers(root, '', leaves);
  for (const leaf of leaves) {
    if (resolveInheritedOrigin(actual, leaf) !== resolveInheritedOrigin(expected, leaf)) {
      return false;
    }
  }
  return true;
}

function mergeSignalDetectorsWithOrigins(
  layers: Array<{ origin: 'builtin' | 'team' | 'project' | 'repository'; signals?: Record<string, SignalDetector> }>,
): {
  resolvedSignals: Record<string, SignalDetector>;
  signalOrigins: Record<string, 'builtin' | 'team' | 'project' | 'repository'>;
  signalClauseOrigins: Record<string, Array<'builtin' | 'team' | 'project' | 'repository'>>;
} {
  const merged: Record<
    string,
    {
      clauses: Array<{ clause: SignalClause; origin: 'builtin' | 'team' | 'project' | 'repository' }>;
      introducedBy: 'builtin' | 'team' | 'project' | 'repository';
      allowDismissal?: boolean;
    }
  > = {};

  for (const { origin, signals } of layers) {
    if (!signals) continue;
    for (const [name, detector] of Object.entries(signals)) {
      const clauses = normalizeSignalClauses(detector);
      if (!merged[name]) {
        merged[name] = { clauses: [], introducedBy: origin };
      }
      // Record allowDismissal only from the layer introducing the signal (R046)
      if (merged[name].introducedBy === origin && detector.allowDismissal !== undefined) {
        merged[name].allowDismissal = detector.allowDismissal;
      }
      for (const rawClause of clauses) {
        const clause: SignalClause = {
          ...(rawClause.paths ? { paths: rawClause.paths } : {}),
          ...(rawClause.excludePaths ? { excludePaths: rawClause.excludePaths } : {}),
          ...(rawClause.contains ? { contains: rawClause.contains } : {}),
        };
        const key = canonicalizeJson(clause);
        if (!merged[name].clauses.some(existing => canonicalizeJson(existing.clause) === key)) {
          merged[name].clauses.push({ clause, origin });
        }
      }
    }
  }

  const resolvedSignals: Record<string, SignalDetector> = {};
  const signalOrigins: Record<string, 'builtin' | 'team' | 'project' | 'repository'> = {};
  const signalClauseOrigins: Record<string, Array<'builtin' | 'team' | 'project' | 'repository'>> = {};
  for (const [name, entry] of Object.entries(merged)) {
    const ptrName = escapeJsonPointerSegment(name);
    signalClauseOrigins[name] = entry.clauses.map(c => c.origin);
    if (entry.clauses.length === 1) {
      resolvedSignals[name] = {
        ...entry.clauses[0].clause,
        ...(entry.allowDismissal !== undefined ? { allowDismissal: entry.allowDismissal } : {}),
      };
      if (entry.clauses[0].origin !== 'repository') {
        signalOrigins[`/repository/signals/${ptrName}`] = entry.clauses[0].origin;
      }
    } else {
      resolvedSignals[name] = {
        anyOf: entry.clauses.map(c => c.clause),
        ...(entry.allowDismissal !== undefined ? { allowDismissal: entry.allowDismissal } : {}),
      };
      entry.clauses.forEach((c, idx) => {
        if (c.origin !== 'repository') {
          signalOrigins[`/repository/signals/${ptrName}/anyOf/${idx}`] = c.origin;
        }
      });
      if (entry.allowDismissal !== undefined && entry.introducedBy !== 'repository') {
        signalOrigins[`/repository/signals/${ptrName}/allowDismissal`] = entry.introducedBy;
      }
    }
  }

  return { resolvedSignals, signalOrigins, signalClauseOrigins };
}

export function resolveEffectivePolicy(
  config: ConfigDoc,
  teamTemplate?: TemplateDoc,
  options?: {
    catalogSettings?: ConfigDoc['project']['settings'];
  },
): {
  effective: TemplateDoc;
  resolvedSignals: Record<string, SignalDetector>;
  teamSignals: Record<string, SignalDetector>;
  exclusions: ExclusionRule[];
  guideNaming: GuideNamingConfig;
  effectiveGuideNaming?: GuideNamingConfig;
  allowAuthorClassifications: boolean;
  openQuestionsCi: 'warning' | 'error';
  appliedOverrides: NonNullable<LockDoc['appliedOverrides']>;
  origins: Record<string, 'builtin' | 'team' | 'project' | 'repository'>;
  ruleOriginsById: Record<string, 'builtin' | 'team' | 'project' | 'repository'>;
  exclusionOriginsById: Record<string, 'builtin' | 'team' | 'project' | 'repository'>;
  signalClauseOrigins: Record<string, Array<'builtin' | 'team' | 'project' | 'repository'>>;
} {
  const base: TemplateDoc = structuredClone(teamTemplate ?? BUILTIN_V1_TEMPLATE);
  const baseOrigin: 'builtin' | 'team' = teamTemplate ? 'team' : 'builtin';
  const projectSettings = config.project.settings ?? options?.catalogSettings;

  // Validate unique team rule IDs up front
  const seenTeamRuleIds = new Set<string>();
  for (const r of base.rules ?? []) {
    if (seenTeamRuleIds.has(r.id)) {
      throw new NewviewError('policy.rule-collision', `Duplicate team policy rule ID "${r.id}"`);
    }
    seenTeamRuleIds.add(r.id);
  }
  const origins: Record<string, 'builtin' | 'team' | 'project' | 'repository'> = {
    '/project': 'project',
    '/repository': 'repository',
    '/effective': baseOrigin,
  };
  const appliedOverrides: NonNullable<LockDoc['appliedOverrides']> = [];

  // Per spec/v1/CONFIGURATION.md: omitted allowRepositoryOverride on an explicitly declared team coverage policy means false!
  const explicitTeamCoverage = Boolean(teamTemplate?.coverage);
  const coverageOverrideAllowed = explicitTeamCoverage
    ? teamTemplate!.coverage!.allowRepositoryOverride === true
    : base.coverage?.allowRepositoryOverride !== false;

  const applyOverridesMap = (
    layer: 'project' | 'repository',
    overrides: Record<string, { local?: PolicySeverity; ci?: PolicySeverity }> | undefined,
  ) => {
    if (!overrides) return;
    for (const [ruleId, patch] of Object.entries(overrides)) {
      if (ruleId === 'coverage.pending') {
        if (!coverageOverrideAllowed) {
          throw new NewviewError(
            'policy.override-forbidden',
            `${layer} cannot override coverage.pending when allowRepositoryOverride is not true`,
          );
        }
        base.coverage = {
          severity: {
            local: patch.local ?? base.coverage?.severity.local ?? 'warning',
            ci: patch.ci ?? base.coverage?.severity.ci ?? 'error',
          },
          allowRepositoryOverride: true,
        };
        appliedOverrides.push({ layer, rule: 'coverage.pending', severity: patch });
        // Emit fine-grained per-field origins per spec/v1/CONFIGURATION.md (R046)
        if (patch.local !== undefined) {
          origins['/effective/coverage/severity/local'] = layer;
        }
        if (patch.ci !== undefined) {
          origins['/effective/coverage/severity/ci'] = layer;
        }
        continue;
      }

      const rule = base.rules?.find(r => r.id === ruleId);
      if (!rule) {
        throw new NewviewError('policy.unknown-override', `Unknown policy rule override "${ruleId}"`);
      }
      if (rule.allowRepositoryOverride !== true) {
        throw new NewviewError(
          'policy.override-forbidden',
          `${layer} cannot override team rule "${ruleId}"`,
        );
      }
      rule.severity = {
        local: patch.local ?? rule.severity.local,
        ci: patch.ci ?? rule.severity.ci,
      };
      appliedOverrides.push({ layer, rule: ruleId, severity: patch });
      const ruleIdx = base.rules!.indexOf(rule);
      if (ruleIdx >= 0) {
        if (patch.local !== undefined) {
          origins[`/effective/rules/${ruleIdx}/severity/local`] = layer;
        }
        if (patch.ci !== undefined) {
          origins[`/effective/rules/${ruleIdx}/severity/ci`] = layer;
        }
      }
    }
  };

  // Apply project-level overrides first, then repository-level overrides
  applyOverridesMap('project', projectSettings?.overrides);
  applyOverridesMap('repository', config.repository.overrides);

  // Merge repository-level rules (additive; cannot overwrite existing team rule IDs)
  if (config.repository.rules?.length) {
    base.rules = [...(base.rules ?? [])];
    for (const repoRule of config.repository.rules) {
      if (base.rules.some(r => r.id === repoRule.id)) {
        throw new NewviewError(
          'policy.rule-collision',
          `Repository rule "${repoRule.id}" collides with an existing template rule`,
        );
      }
      const idx = base.rules.length;
      base.rules.push(structuredClone(repoRule));
      origins[`/effective/rules/${idx}`] = 'repository';
    }
  }

  // Enforce team delegation for repository exclusions
  if (config.repository.exclusions?.length && base.allowRepositoryExclusions === false) {
    throw new NewviewError(
      'policy.exclusions-forbidden',
      'Repository exclusions are forbidden when template sets allowRepositoryExclusions: false',
    );
  }

  // Keep effective.signals at template level; expose merged effective detectors in resolvedSignals & repository snapshot
  const teamSignals = structuredClone(base.signals ?? {});
  const { resolvedSignals, signalOrigins, signalClauseOrigins } = mergeSignalDetectorsWithOrigins([
    { origin: baseOrigin, signals: base.signals },
    { origin: 'project', signals: projectSettings?.signals },
    { origin: 'repository', signals: config.repository.signals },
  ]);
  for (const [ptr, orig] of Object.entries(signalOrigins)) {
    origins[ptr] = orig;
  }

  // Merge exclusions across team, project, and repository while rejecting duplicate IDs across all layers
  const exclusions: ExclusionRule[] = [];
  const seenExclusionIds = new Set<string>();
  const exclusionOriginsById: Record<string, 'builtin' | 'team' | 'project' | 'repository'> = {};
  const appendExclusions = (
    list: ExclusionRule[] | undefined,
    layer: 'builtin' | 'team' | 'project' | 'repository',
  ) => {
    for (const item of list ?? []) {
      if (seenExclusionIds.has(item.id)) {
        throw new NewviewError(
          'policy.exclusion-collision',
          `Duplicate exclusion rule ID "${item.id}" in ${layer} policy layer`,
        );
      }
      seenExclusionIds.add(item.id);
      const idx = exclusions.length;
      exclusions.push(structuredClone(item));
      exclusionOriginsById[item.id] = layer;
      if (layer !== baseOrigin) {
        origins[`/effective/exclusions/${idx}`] = layer;
      }
    }
  };
  appendExclusions(base.exclusions, baseOrigin);
  appendExclusions(projectSettings?.exclusions, 'project');
  appendExclusions(config.repository.exclusions, 'repository');
  if (exclusions.length) {
    base.exclusions = exclusions;
  }

  const ruleOriginsById: Record<string, 'builtin' | 'team' | 'project' | 'repository'> = {};
  (base.rules ?? []).forEach((rule, idx) => {
    ruleOriginsById[rule.id] = resolveInheritedOrigin(origins, `/effective/rules/${idx}`) ?? baseOrigin;
  });

  const effectiveGuideNaming: GuideNamingConfig | undefined =
    config.repository.guideNaming ?? projectSettings?.guideNaming;
  const guideNaming: GuideNamingConfig = effectiveGuideNaming ?? { mode: 'free' };
  if (!config.repository.guideNaming && projectSettings?.guideNaming) {
    origins['/repository/guideNaming'] = 'project';
  }

  const allowAuthorClassifications = base.allowAuthorClassifications ?? true;
  const openQuestionsCi = base.openQuestions?.ci ?? 'error';

  return {
    effective: base,
    resolvedSignals,
    teamSignals,
    exclusions,
    guideNaming,
    effectiveGuideNaming,
    allowAuthorClassifications,
    openQuestionsCi,
    appliedOverrides,
    origins,
    ruleOriginsById,
    exclusionOriginsById,
    signalClauseOrigins,
  };
}

/**
 * Reconstructs committed `project.settings` (`guideNaming`, `signals`, `overrides`, `exclusions`)
 * from a verified `LockDoc` snapshot so offline CI (`project.from` without a local catalog clone)
 * applies the exact approved project policy rather than failing or dropping project settings (R102, N023, N137, N177).
 */
export function extractProjectSettingsFromLock(
  lock: LockDoc,
): ConfigDoc['project']['settings'] | undefined {
  const origins = lock.origins ?? {};
  let guideNaming: GuideNamingConfig | undefined;
  if (
    lock.repository.guideNaming &&
    resolveInheritedOrigin(origins, '/repository/guideNaming') === 'project'
  ) {
    guideNaming = structuredClone(lock.repository.guideNaming);
  }

  const overrides: Record<string, { local?: PolicySeverity; ci?: PolicySeverity }> = {};
  for (const ov of lock.appliedOverrides ?? []) {
    if (ov.layer === 'project') {
      overrides[ov.rule] = structuredClone(ov.severity);
    }
  }

  const signals: Record<string, SignalDetector> = {};
  for (const [name, det] of Object.entries(lock.repository.signals ?? {})) {
    const ptrName = escapeJsonPointerSegment(name);
    if (!('anyOf' in det)) {
      if (resolveInheritedOrigin(origins, `/repository/signals/${ptrName}`) === 'project') {
        signals[name] = structuredClone(det);
      }
    } else {
      const projClauses: SignalClause[] = [];
      det.anyOf.forEach((clause, idx) => {
        if (resolveInheritedOrigin(origins, `/repository/signals/${ptrName}/anyOf/${idx}`) === 'project') {
          projClauses.push(structuredClone(clause));
        }
      });
      if (projClauses.length > 0) {
        const allowPtr = `/repository/signals/${ptrName}/allowDismissal`;
        const allowOrigin = resolveInheritedOrigin(origins, allowPtr);
        const allowFromProject =
          det.allowDismissal !== undefined &&
          (allowOrigin === 'project' ||
            (!Object.hasOwn(origins, allowPtr) &&
              resolveInheritedOrigin(origins, `/repository/signals/${ptrName}/anyOf/0`) === 'project'));
        if (projClauses.length === 1) {
          signals[name] = {
            ...projClauses[0],
            ...(allowFromProject ? { allowDismissal: det.allowDismissal } : {}),
          };
        } else {
          signals[name] = {
            anyOf: projClauses,
            ...(allowFromProject ? { allowDismissal: det.allowDismissal } : {}),
          };
        }
      }
    }
  }

  const exclusions: ExclusionRule[] = [];
  (lock.effective.exclusions ?? []).forEach((ex, idx) => {
    if (resolveInheritedOrigin(origins, `/effective/exclusions/${idx}`) === 'project') {
      exclusions.push(structuredClone(ex));
    }
  });

  const hasAny =
    guideNaming !== undefined ||
    Object.keys(overrides).length > 0 ||
    Object.keys(signals).length > 0 ||
    exclusions.length > 0;
  if (!hasAny) return undefined;
  return {
    ...(guideNaming ? { guideNaming } : {}),
    ...(Object.keys(signals).length > 0 ? { signals } : {}),
    ...(exclusions.length > 0 ? { exclusions } : {}),
    ...(Object.keys(overrides).length > 0 ? { overrides } : {}),
  };
}

export function materializeLock(
  config: ConfigDoc,
  options: {
    teamTemplate?: TemplateDoc;
    source?: LockDoc['source'];
    catalogRepositories?: ConfigDoc['project']['repositories'];
    catalogId?: string;
    catalogSettings?: ConfigDoc['project']['settings'];
    hashFormat?: 'sha1' | 'sha256';
  } = {},
): { lock: LockDoc; yaml: string; blob: string } {
  const projectId = config.project.id ?? options.catalogId;
  const repositories = config.project.repositories ?? options.catalogRepositories;
  if (!projectId || !repositories) {
    throw new NewviewError(
      'policy.missing-catalog',
      'Cannot materialize lock without resolved project.id and project.repositories',
    );
  }
  const resolved = resolveEffectivePolicy(config, options.teamTemplate, {
    catalogSettings: options.catalogSettings,
  });
  const source: LockDoc['source'] = options.source ?? { builtin: 'v1' };

  const repoSnapshot: ConfigDoc['repository'] = {
    alias: config.repository.alias,
    ...(config.repository.mode ? { mode: config.repository.mode } : {}),
    ...(config.repository.setups ? { setups: config.repository.setups } : {}),
    ...(config.repository.guidesDir ? { guidesDir: config.repository.guidesDir } : {}),
    ...(resolved.effectiveGuideNaming ? { guideNaming: resolved.effectiveGuideNaming } : {}),
    ...(Object.keys(resolved.resolvedSignals).length ? { signals: resolved.resolvedSignals } : {}),
    ...(config.repository.commands ? { commands: config.repository.commands } : {}),
    ...(config.repository.services ? { services: config.repository.services } : {}),
    ...(config.repository.tests ? { tests: config.repository.tests } : {}),
    ...(config.repository.fixtures ? { fixtures: config.repository.fixtures } : {}),
  };

  const needsSeparateTeamTemplate =
    Boolean(options.teamTemplate) &&
    !('builtin' in source) &&
    canonicalizeJson(options.teamTemplate) !== canonicalizeJson(resolved.effective);

  const lock: LockDoc = {
    schemaVersion: 1,
    source,
    ...(config.project.from ? { catalogSource: config.project.from } : {}),
    project: {
      id: projectId,
      repositories,
    },
    repository: repoSnapshot,
    ...(needsSeparateTeamTemplate ? { teamTemplate: structuredClone(options.teamTemplate) } : {}),
    effective: resolved.effective,
    ...(resolved.appliedOverrides.length ? { appliedOverrides: resolved.appliedOverrides } : {}),
    origins: resolved.origins,
  };

  const yaml = stringifyCompactYaml(lock);
  const blob = gitBlobOid(Buffer.from(yaml, 'utf8'), options.hashFormat ?? 'sha1');
  return { lock, yaml, blob };
}

function templateRefToLockSource(
  tplRef: NonNullable<ConfigDoc['project']['templates']>[string],
): LockDoc['source'] {
  if (tplRef.builtin) return { builtin: tplRef.builtin };
  return {
    ...(tplRef.remote ? { remote: tplRef.remote } : {}),
    ...(tplRef.repo ? { repo: tplRef.repo } : {}),
    revision: tplRef.revision!,
    path: tplRef.path!,
  };
}

export interface LockConsistencyFinding {
  code: string;
  message: string;
}

export interface LockConsistencyOptions {
  sourceTemplate?: TemplateDoc;
  expectedSource?: LockDoc['source'];
  /** Defaults to true (R048): when repository.defaultTemplate is omitted, lock.source must be `{ builtin: 'v1' }`. */
  strictSourceBinding?: boolean;
  /** True when an external `project.from` catalog could not be loaded offline. */
  sourceUnavailable?: boolean;
  catalog?: {
    id?: string;
    repositories?: ConfigDoc['project']['repositories'];
    templates?: ConfigDoc['project']['templates'];
    settings?: ConfigDoc['project']['settings'];
  };
}

function isLegacyCoarseOriginsMatch(
  originRoot: Record<string, unknown>,
  actualOrigins: Record<string, 'builtin' | 'team' | 'project' | 'repository'>,
  replayedOrigins: Record<string, 'builtin' | 'team' | 'project' | 'repository'>,
  appliedOverrides: NonNullable<LockDoc['appliedOverrides']>,
  lock: LockDoc,
): boolean {
  const lastLayerByRule = new Map<string, 'project' | 'repository'>();
  for (const ov of appliedOverrides) {
    lastLayerByRule.set(ov.rule, ov.layer);
  }

  const legacyExpected: Record<string, 'builtin' | 'team' | 'project' | 'repository'> = {
    ...replayedOrigins,
  };

  // Legacy coarse pointer for coverage.pending override: `/effective/coverage: <layer>`
  const covLayer = lastLayerByRule.get('coverage.pending');
  if (
    covLayer &&
    actualOrigins['/effective/coverage'] === covLayer &&
    !Object.hasOwn(actualOrigins, '/effective/coverage/severity/local') &&
    !Object.hasOwn(actualOrigins, '/effective/coverage/severity/ci')
  ) {
    delete legacyExpected['/effective/coverage/severity/local'];
    delete legacyExpected['/effective/coverage/severity/ci'];
    legacyExpected['/effective/coverage'] = covLayer;
  }

  // Legacy coarse pointer for overridden team rules: `/effective/rules/<i>: <layer>`
  (lock.effective.rules ?? []).forEach((rule, idx) => {
    const ruleLayer = lastLayerByRule.get(rule.id);
    const ptr = `/effective/rules/${idx}`;
    if (
      ruleLayer &&
      actualOrigins[ptr] === ruleLayer &&
      !Object.hasOwn(actualOrigins, `${ptr}/severity/local`) &&
      !Object.hasOwn(actualOrigins, `${ptr}/severity/ci`)
    ) {
      delete legacyExpected[`${ptr}/severity/local`];
      delete legacyExpected[`${ptr}/severity/ci`];
      legacyExpected[ptr] = ruleLayer;
    }
  });

  // Legacy omitted `/repository/signals/<id>/allowDismissal` on multi-clause `anyOf` detectors
  for (const [sigName, det] of Object.entries(lock.repository.signals ?? {})) {
    if ('anyOf' in det && det.allowDismissal !== undefined) {
      const ptr = `/repository/signals/${escapeJsonPointerSegment(sigName)}/allowDismissal`;
      if (!Object.hasOwn(actualOrigins, ptr) && Object.hasOwn(legacyExpected, ptr)) {
        delete legacyExpected[ptr];
      }
    }
  }

  return originsSemanticallyEqual(originRoot, actualOrigins, legacyExpected);
}

export function verifyLockConsistencyDetailed(
  config: ConfigDoc,
  lock: LockDoc,
  options?: LockConsistencyOptions,
): {
  errors: LockConsistencyFinding[];
  warnings: LockConsistencyFinding[];
} {
  const errors: LockConsistencyFinding[] = [];
  const warnings: LockConsistencyFinding[] = [];
  const pushError = (message: string, code = 'policy.lock-inconsistent') => {
    errors.push({ code, message });
  };
  const pushWarning = (code: string, message: string) => {
    warnings.push({ code, message });
  };

  if (lock.repository.alias !== config.repository.alias) {
    pushError(
      `Lock repository alias "${lock.repository.alias}" does not match config "${config.repository.alias}"`,
    );
  }

  // Determine whether external project catalog metadata was loaded, or whether we are verifying offline (R102, N023, N137)
  const catalogLoaded = Boolean(
    !config.project.from ||
      (options?.catalog &&
        (options.catalog.id !== undefined ||
          options.catalog.repositories !== undefined ||
          options.catalog.templates !== undefined ||
          options.catalog.settings !== undefined)),
  );
  const effectiveCatalogSettings = catalogLoaded
    ? options?.catalog?.settings
    : extractProjectSettingsFromLock(lock);
  const effectiveProjectSettings = config.project.settings ?? effectiveCatalogSettings;
  const expectedEffectiveGuideNaming =
    config.repository.guideNaming ?? effectiveProjectSettings?.guideNaming;

  // Verify ALL repository snapshot fields materialized into lock.repository (R047)
  const staleRepoFields: string[] = [];
  if ((lock.repository.guidesDir ?? '.newview/reviews') !== (config.repository.guidesDir ?? '.newview/reviews')) {
    staleRepoFields.push('guidesDir');
  }
  if (canonicalizeJson(lock.repository.guideNaming ?? null) !== canonicalizeJson(expectedEffectiveGuideNaming ?? null)) {
    staleRepoFields.push('guideNaming');
  }
  if (canonicalizeJson(lock.repository.setups ?? {}) !== canonicalizeJson(config.repository.setups ?? {})) {
    staleRepoFields.push('setups');
  }
  if ((lock.repository.mode ?? 'code') !== (config.repository.mode ?? 'code')) {
    staleRepoFields.push('mode');
  }
  if (canonicalizeJson(lock.repository.commands ?? {}) !== canonicalizeJson(config.repository.commands ?? {})) {
    staleRepoFields.push('commands');
  }
  if (canonicalizeJson(lock.repository.services ?? {}) !== canonicalizeJson(config.repository.services ?? {})) {
    staleRepoFields.push('services');
  }
  if (canonicalizeJson(lock.repository.tests ?? {}) !== canonicalizeJson(config.repository.tests ?? {})) {
    staleRepoFields.push('tests');
  }
  if (canonicalizeJson(lock.repository.fixtures ?? {}) !== canonicalizeJson(config.repository.fixtures ?? {})) {
    staleRepoFields.push('fixtures');
  }
  if (staleRepoFields.length > 0) {
    pushError(
      `policy.lock-stale: Lock repository snapshot (${staleRepoFields.join(', ')}) is out of date with .newview/config.yaml; regenerate it with "newview policy lock".`,
      'policy.lock-stale',
    );
  }

  // Verify catalog source & project identity/repositories against inline config or resolved external catalog
  if (config.project.from) {
    if (!lock.catalogSource || canonicalizeJson(lock.catalogSource) !== canonicalizeJson(config.project.from)) {
      pushError('Lock catalogSource does not match config project.from');
    }
  } else if (lock.catalogSource) {
    pushError('Lock declares catalogSource even though config uses an inline project catalog');
  }

  const expectedProjectId = config.project.id ?? options?.catalog?.id;
  if (expectedProjectId && lock.project.id !== expectedProjectId) {
    pushError(`Lock project ID "${lock.project.id}" does not match expected "${expectedProjectId}"`);
  }
  const expectedRepos = config.project.repositories ?? options?.catalog?.repositories;
  if (expectedRepos && canonicalizeJson(lock.project.repositories ?? {}) !== canonicalizeJson(expectedRepos)) {
    pushError('Lock project.repositories does not match declared project catalog');
  }

  // Bind lock.source against resolved template source for BOTH inline and imported (`project.from`) catalogs (R048)
  const strictSourceBinding = options?.strictSourceBinding !== false;
  const effectiveTemplates = config.project.templates ?? options?.catalog?.templates;
  const defaultTemplate = config.repository.defaultTemplate;
  if (options?.expectedSource) {
    if (canonicalizeJson(lock.source) !== canonicalizeJson(options.expectedSource)) {
      pushError(
        defaultTemplate
          ? `Lock source does not match declared defaultTemplate "${defaultTemplate}"`
          : 'Lock source does not match expected template source',
      );
    }
  } else if (defaultTemplate) {
    if (effectiveTemplates && Object.hasOwn(effectiveTemplates, defaultTemplate)) {
      const expectedSource = templateRefToLockSource(effectiveTemplates[defaultTemplate]);
      if (canonicalizeJson(lock.source) !== canonicalizeJson(expectedSource)) {
        pushError(`Lock source does not match declared defaultTemplate "${defaultTemplate}"`);
      }
    } else if (effectiveTemplates) {
      pushError(`Declared defaultTemplate "${defaultTemplate}" is not defined in project catalog templates`);
    } else if (config.project.from && 'builtin' in lock.source) {
      pushError(
        `Lock source uses builtin v1 while repository declares defaultTemplate "${defaultTemplate}" from imported catalog without verified template metadata`,
      );
    }
  } else if (strictSourceBinding) {
    if (canonicalizeJson(lock.source) !== canonicalizeJson({ builtin: 'v1' })) {
      pushError('Lock source must be builtin v1 when repository.defaultTemplate is not configured');
    }
  }

  if ('builtin' in lock.source && lock.teamTemplate) {
    pushError('Lock using builtin source must not include teamTemplate');
  }

  // Per spec/v1/CONFIGURATION.md: when a Git template is identical to `effective`,
  // `teamTemplate` may be omitted and `effective` serves as both the source copy and effective copy.
  const baseTemplate = 'builtin' in lock.source ? undefined : (lock.teamTemplate ?? lock.effective);
  if (!('builtin' in lock.source) && !lock.teamTemplate && (lock.appliedOverrides?.length ?? 0) > 0) {
    pushError('Lock omitting teamTemplate cannot declare appliedOverrides');
  }
  if (options?.sourceTemplate && baseTemplate) {
    if (canonicalizeJson(options.sourceTemplate) !== canonicalizeJson(baseTemplate)) {
      pushError('Lock source template copy does not match the pinned template document at source revision');
    }
  }

  // Replay effective policy from approved source template + config and verify full structural equivalence
  if ('builtin' in lock.source || baseTemplate) {
    try {
      const replayed = resolveEffectivePolicy(config, baseTemplate, {
        catalogSettings: effectiveCatalogSettings,
      });
      if (canonicalizeJson(replayed.effective) !== canonicalizeJson(lock.effective)) {
        pushError('Lock effective policy snapshot does not match replayed policy resolution from source and config');
      }
      const expectedOverrides = replayed.appliedOverrides.length ? replayed.appliedOverrides : undefined;
      if (canonicalizeJson(expectedOverrides ?? []) !== canonicalizeJson(lock.appliedOverrides ?? [])) {
        pushError('Lock appliedOverrides do not match replayed overrides from config');
      }
      if (canonicalizeJson(replayed.resolvedSignals) !== canonicalizeJson(lock.repository.signals ?? {})) {
        const effMerged = mergeSignalDetectors(lock.effective.signals, lock.repository.signals);
        if (canonicalizeJson(replayed.resolvedSignals) !== canonicalizeJson(effMerged)) {
          pushError('Lock signal detectors do not match merged source and config signals');
        }
      }
      // Verify every origin pointer resolves to an existing node AND matches replayed origins by inheritance (R046)
      const originRoot = { project: lock.project, repository: lock.repository, effective: lock.effective };
      let hasInvalidPointer = false;
      for (const ptr of Object.keys(lock.origins ?? {})) {
        if (!resolveJsonPointerNode(originRoot, ptr).exists) {
          hasInvalidPointer = true;
          pushError(`Lock origin pointer "${ptr}" does not resolve to an existing snapshot node`);
        }
      }
      if (!hasInvalidPointer && !originsSemanticallyEqual(originRoot, lock.origins ?? {}, replayed.origins)) {
        // Per spec/v1/COMPATIBILITY.md:46, accept pre-upgrade locks with coarse override origins or omitted
        // anyOf allowDismissal pointer with a non-blocking refresh warning instead of blocking CI (N017, N136)
        if (
          isLegacyCoarseOriginsMatch(
            originRoot,
            lock.origins ?? {},
            replayed.origins,
            replayed.appliedOverrides,
            lock,
          )
        ) {
          pushWarning(
            'policy.lock-legacy-origins',
            'Policy lock uses legacy coarse origin pointers from an earlier Newview version; refresh with "newview policy lock" when convenient.',
          );
        } else {
          pushError('Lock origins map does not match replayed policy provenance');
        }
      }
    } catch (err) {
      pushError(`Policy replay failed: ${(err as Error).message}`);
    }
  }

  if (baseTemplate) {
    const teamRules = new Map<string, PolicyRule>((baseTemplate.rules ?? []).map(r => [r.id, r]));
    const effRules = new Map<string, PolicyRule>((lock.effective.rules ?? []).map(r => [r.id, r]));
    for (const [id, teamRule] of teamRules) {
      const effRule = effRules.get(id);
      if (!effRule) {
        pushError(`Mandatory team rule "${id}" missing from effective policy`);
        continue;
      }
      if (canonicalizeJson(effRule.require) !== canonicalizeJson(teamRule.require)) {
        pushError(`Mandatory team rule "${id}" requirement was altered in effective policy`);
      }
      if (teamRule.allowRepositoryOverride !== true) {
        if (
          effRule.severity.local !== teamRule.severity.local ||
          effRule.severity.ci !== teamRule.severity.ci ||
          Boolean(effRule.allowDismissal) !== Boolean(teamRule.allowDismissal)
        ) {
          pushError(`Non-overridable team rule "${id}" was modified in effective policy`);
        }
      }
    }
  }

  const mergedSignals = mergeSignalDetectors(lock.effective.signals, lock.repository.signals);
  for (const rule of lock.effective.rules ?? []) {
    if (rule.when?.signal && !mergedSignals[rule.when.signal]) {
      pushError(`Rule "${rule.id}" references unbound signal detector "${rule.when.signal}"`);
    }
  }
  return { errors, warnings };
}

export function verifyLockConsistency(
  config: ConfigDoc,
  lock: LockDoc,
  options?: LockConsistencyOptions,
): string[] {
  return verifyLockConsistencyDetailed(config, lock, options).errors.map(e => e.message);
}

// --- V1 Portable guideNaming.pattern Parser + Linear Thompson NFA Matcher (R050) ---

type CharMatcher = (ch: string) => boolean;

type NamingAst =
  | { kind: 'empty' }
  | { kind: 'char'; match: CharMatcher }
  | { kind: 'seq'; items: NamingAst[] }
  | { kind: 'alt'; branches: NamingAst[] }
  | { kind: 'rep'; inner: NamingAst; min: number; max: number | null };

interface NfaState {
  eps: number[];
  onChar?: { match: CharMatcher; next: number };
}

const MAX_NAMING_PATTERN_LENGTH = 256;
const MAX_NAMING_NFA_STATES = 2048;
const MAX_NAMING_QUANTIFIER = 128;
const MAX_NAMING_STEM_LENGTH = 255;

const ESCAPABLE_META = new Set(['\\', '.', '^', '$', '*', '+', '?', '(', ')', '[', ']', '{', '}', '|', '/', '-']);

function shorthandMatcher(ch: string): CharMatcher | null {
  switch (ch) {
    case 'd':
      return c => c >= '0' && c <= '9';
    case 'D':
      return c => !(c >= '0' && c <= '9');
    case 'w':
      return c =>
        (c >= 'a' && c <= 'z') ||
        (c >= 'A' && c <= 'Z') ||
        (c >= '0' && c <= '9') ||
        c === '_';
    case 'W':
      return c =>
        !(
          (c >= 'a' && c <= 'z') ||
          (c >= 'A' && c <= 'Z') ||
          (c >= '0' && c <= '9') ||
          c === '_'
        );
    case 's':
      return c => c === ' ' || c === '\t' || c === '\r' || c === '\n' || c === '\f' || c === '\v';
    case 'S':
      return c => !(c === ' ' || c === '\t' || c === '\r' || c === '\n' || c === '\f' || c === '\v');
    default:
      return null;
  }
}

function parseNamingPatternAst(rawPattern: string): NamingAst {
  if (rawPattern.length === 0) {
    throw new Error('guideNaming.pattern must not be empty');
  }
  if (rawPattern.length > MAX_NAMING_PATTERN_LENGTH) {
    throw new Error(`guideNaming.pattern exceeds maximum length (${MAX_NAMING_PATTERN_LENGTH} chars)`);
  }
  for (let i = 0; i < rawPattern.length; i++) {
    const code = rawPattern.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) {
      throw new Error('guideNaming.pattern supports printable ASCII characters only');
    }
  }

  // Strip optional outer ^ and $ anchors (spec/v1/CONFIGURATION.md)
  let pattern = rawPattern;
  if (pattern.startsWith('^')) pattern = pattern.slice(1);
  if (pattern.endsWith('$')) {
    let backslashes = 0;
    for (let i = pattern.length - 2; i >= 0 && pattern[i] === '\\'; i--) backslashes++;
    if (backslashes % 2 === 0) {
      pattern = pattern.slice(0, -1);
    }
  }

  let pos = 0;

  function parseCharClass(): NamingAst {
    pos++; // consume '['
    let negated = false;
    if (pos < pattern.length && pattern[pos] === '^') {
      negated = true;
      pos++;
    }
    const matchers: CharMatcher[] = [];
    let closed = false;

    const readClassAtom = (): { literal?: string; matcher?: CharMatcher } => {
      if (pos >= pattern.length) throw new Error('Unclosed character class "[" in guideNaming.pattern');
      const ch = pattern[pos++];
      if (ch === '\\') {
        if (pos >= pattern.length) throw new Error('Dangling escape "\\" in character class');
        const esc = pattern[pos++];
        if (esc >= '0' && esc <= '9') {
          throw new Error(`Unsupported escape "\\${esc}" in character class`);
        }
        if (esc === 'p' || esc === 'P' || esc === 'k' || esc === 'b' || esc === 'B' || esc === 'u' || esc === 'x' || esc === 'c') {
          throw new Error(`Unsupported regex construct "\\${esc}" in guideNaming.pattern`);
        }
        const sh = shorthandMatcher(esc);
        if (sh) return { matcher: sh };
        if (ESCAPABLE_META.has(esc)) return { literal: esc };
        throw new Error(`Unsupported escape "\\${esc}" in guideNaming.pattern`);
      }
      return { literal: ch };
    };

    while (pos < pattern.length) {
      if (pattern[pos] === ']' && matchers.length > 0) {
        pos++;
        closed = true;
        break;
      }
      if (pattern[pos] === ']' && matchers.length === 0) {
        throw new Error('Empty character class "[]" in guideNaming.pattern');
      }
      const first = readClassAtom();
      if (
        first.literal !== undefined &&
        pos + 1 < pattern.length &&
        pattern[pos] === '-' &&
        pattern[pos + 1] !== ']'
      ) {
        pos++; // consume '-'
        const second = readClassAtom();
        if (second.literal === undefined) {
          throw new Error('Invalid character class range in guideNaming.pattern');
        }
        const startCode = first.literal.charCodeAt(0);
        const endCode = second.literal.charCodeAt(0);
        if (startCode > endCode) {
          throw new Error(`Reversed character range "${first.literal}-${second.literal}" in guideNaming.pattern`);
        }
        matchers.push(c => {
          const code = c.charCodeAt(0);
          return code >= startCode && code <= endCode;
        });
      } else if (first.matcher) {
        matchers.push(first.matcher);
      } else {
        const lit = first.literal!;
        matchers.push(c => c === lit);
      }
    }
    if (!closed) {
      throw new Error('Unclosed character class "[" in guideNaming.pattern');
    }
    return {
      kind: 'char',
      match: c => {
        const hit = matchers.some(fn => fn(c));
        return negated ? !hit : hit;
      },
    };
  }

  function parseAtom(): NamingAst | null {
    if (pos >= pattern.length) return null;
    const ch = pattern[pos];
    if (ch === '|' || ch === ')') return null;
    if (ch === '^' || ch === '$') {
      throw new Error(`Inner anchor "${ch}" is not supported in guideNaming.pattern`);
    }
    if (ch === '*' || ch === '+' || ch === '?' || ch === '{') {
      throw new Error(`Unexpected quantifier "${ch}" with no preceding atom in guideNaming.pattern`);
    }
    if (ch === ']' || ch === '}') {
      pos++;
      return { kind: 'char', match: c => c === ch };
    }
    if (ch === '.') {
      pos++;
      return { kind: 'char', match: c => c !== '\n' && c !== '\r' };
    }
    if (ch === '[') {
      return parseCharClass();
    }
    if (ch === '(') {
      pos++;
      if (pattern[pos] === '?') {
        if (pattern[pos + 1] === ':') {
          pos += 2;
        } else {
          throw new Error('Unsupported group construct "(?..." (lookaround, named group, or inline flags) in guideNaming.pattern');
        }
      }
      const inner = parseAlternation();
      if (pos >= pattern.length || pattern[pos] !== ')') {
        throw new Error('Unclosed group "(" in guideNaming.pattern');
      }
      pos++;
      return inner;
    }
    if (ch === '\\') {
      pos++;
      if (pos >= pattern.length) {
        throw new Error('Dangling escape "\\" at end of guideNaming.pattern');
      }
      const esc = pattern[pos++];
      if (esc >= '1' && esc <= '9') {
        throw new Error(`Backreference "\\${esc}" is not supported in guideNaming.pattern`);
      }
      if (esc === '0' || esc === 'k' || esc === 'p' || esc === 'P' || esc === 'b' || esc === 'B' || esc === 'u' || esc === 'x' || esc === 'c') {
        throw new Error(`Unsupported escape "\\${esc}" in guideNaming.pattern`);
      }
      const sh = shorthandMatcher(esc);
      if (sh) return { kind: 'char', match: sh };
      if (ESCAPABLE_META.has(esc)) {
        return { kind: 'char', match: c => c === esc };
      }
      throw new Error(`Unsupported escape "\\${esc}" in guideNaming.pattern`);
    }
    pos++;
    return { kind: 'char', match: c => c === ch };
  }

  function parseQuantified(): NamingAst | null {
    const atom = parseAtom();
    if (!atom) return null;
    if (pos >= pattern.length) return atom;
    const q = pattern[pos];
    let min: number | null = null;
    let max: number | null = null;
    if (q === '?') {
      pos++;
      min = 0;
      max = 1;
    } else if (q === '*') {
      pos++;
      min = 0;
      max = null;
    } else if (q === '+') {
      pos++;
      min = 1;
      max = null;
    } else if (q === '{') {
      const m = /^\{([0-9]+)(?:,([0-9]*))?\}/.exec(pattern.slice(pos));
      if (!m) {
        throw new Error('Invalid repetition quantifier "{...}" in guideNaming.pattern');
      }
      pos += m[0].length;
      min = Number(m[1]);
      if (m[2] === undefined) {
        max = min;
      } else if (m[2] === '') {
        max = null;
      } else {
        max = Number(m[2]);
        if (max < min) {
          throw new Error(`Invalid quantifier range "{${min},${max}}" in guideNaming.pattern`);
        }
      }
      if (min > MAX_NAMING_QUANTIFIER || (max !== null && max > MAX_NAMING_QUANTIFIER)) {
        throw new Error(`Quantifier count exceeds maximum (${MAX_NAMING_QUANTIFIER}) in guideNaming.pattern`);
      }
    } else {
      return atom;
    }

    // Disallow lazy/possessive/stacked quantifiers like *?, +?, ++, {1,2}?
    if (pos < pattern.length && (pattern[pos] === '?' || pattern[pos] === '*' || pattern[pos] === '+' || pattern[pos] === '{')) {
      throw new Error(`Unsupported quantifier modifier "${pattern[pos]}" in guideNaming.pattern`);
    }
    return { kind: 'rep', inner: atom, min, max };
  }

  function parseSequence(): NamingAst {
    const items: NamingAst[] = [];
    while (pos < pattern.length) {
      const item = parseQuantified();
      if (!item) break;
      items.push(item);
    }
    if (items.length === 0) return { kind: 'empty' };
    if (items.length === 1) return items[0];
    return { kind: 'seq', items };
  }

  function parseAlternation(): NamingAst {
    const branches: NamingAst[] = [parseSequence()];
    while (pos < pattern.length && pattern[pos] === '|') {
      pos++;
      branches.push(parseSequence());
    }
    if (branches.length === 1) return branches[0];
    return { kind: 'alt', branches };
  }

  const ast = parseAlternation();
  if (pos !== pattern.length) {
    throw new Error(`Unexpected token "${pattern[pos]}" in guideNaming.pattern`);
  }
  return ast;
}

function compileAstToNfa(ast: NamingAst): { states: NfaState[]; start: number; accept: number } {
  const states: NfaState[] = [];
  const newState = (): number => {
    if (states.length >= MAX_NAMING_NFA_STATES) {
      throw new Error(`guideNaming.pattern expands beyond ${MAX_NAMING_NFA_STATES} NFA states`);
    }
    const id = states.length;
    states.push({ eps: [] });
    return id;
  };

  const build = (node: NamingAst): { start: number; end: number } => {
    switch (node.kind) {
      case 'empty': {
        const s = newState();
        return { start: s, end: s };
      }
      case 'char': {
        const start = newState();
        const end = newState();
        states[start].onChar = { match: node.match, next: end };
        return { start, end };
      }
      case 'seq': {
        let frag = build(node.items[0]);
        for (let i = 1; i < node.items.length; i++) {
          const next = build(node.items[i]);
          states[frag.end].eps.push(next.start);
          frag = { start: frag.start, end: next.end };
        }
        return frag;
      }
      case 'alt': {
        const start = newState();
        const end = newState();
        for (const branch of node.branches) {
          const frag = build(branch);
          states[start].eps.push(frag.start);
          states[frag.end].eps.push(end);
        }
        return { start, end };
      }
      case 'rep': {
        const parts: Array<{ start: number; end: number }> = [];
        for (let i = 0; i < node.min; i++) {
          parts.push(build(node.inner));
        }
        if (node.max === null) {
          const loopStart = newState();
          const loopEnd = newState();
          const body = build(node.inner);
          states[loopStart].eps.push(body.start, loopEnd);
          states[body.end].eps.push(body.start, loopEnd);
          parts.push({ start: loopStart, end: loopEnd });
        } else {
          for (let i = node.min; i < node.max; i++) {
            const optStart = newState();
            const optEnd = newState();
            const body = build(node.inner);
            states[optStart].eps.push(body.start, optEnd);
            states[body.end].eps.push(optEnd);
            parts.push({ start: optStart, end: optEnd });
          }
        }
        if (parts.length === 0) {
          const s = newState();
          return { start: s, end: s };
        }
        let frag = parts[0];
        for (let i = 1; i < parts.length; i++) {
          states[frag.end].eps.push(parts[i].start);
          frag = { start: frag.start, end: parts[i].end };
        }
        return frag;
      }
    }
  };

  const frag = build(ast);
  return { states, start: frag.start, accept: frag.end };
}

function runNfa(nfa: { states: NfaState[]; start: number; accept: number }, text: string): boolean {
  const { states, start, accept } = nfa;
  const addClosure = (initial: number[]): Set<number> => {
    const out = new Set<number>();
    const stack = [...initial];
    while (stack.length) {
      const id = stack.pop()!;
      if (out.has(id)) continue;
      out.add(id);
      for (const next of states[id].eps) {
        if (!out.has(next)) stack.push(next);
      }
    }
    return out;
  };

  let current = addClosure([start]);
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const nextSeed: number[] = [];
    for (const id of current) {
      const tr = states[id].onChar;
      if (tr && tr.match(ch)) {
        nextSeed.push(tr.next);
      }
    }
    if (nextSeed.length === 0) return false;
    current = addClosure(nextSeed);
  }
  return current.has(accept);
}

const compiledNamingCache = new Map<string, { states: NfaState[]; start: number; accept: number }>();

/**
 * Validates that a `guideNaming.pattern` conforms to the v1 portable regex subset
 * (`spec/v1/CONFIGURATION.md`), rejecting lookarounds, backreferences, named groups,
 * Unicode properties, invalid syntax, and unbounded state blowup (`R050`).
 */
export function validateGuideNamingPattern(pattern: string): { ok: true } | { ok: false; message: string } {
  try {
    if (!getBoundedCacheEntry(compiledNamingCache, pattern)) {
      const ast = parseNamingPatternAst(pattern);
      const nfa = compileAstToNfa(ast);
      setBoundedCacheEntry(compiledNamingCache, pattern, nfa, 512);
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, message: (err as Error).message };
  }
}

export function validateGuideFilename(filename: string, naming: GuideNamingConfig): string | null {
  if (naming.mode !== 'enforce' || !naming.pattern) return null;
  const stem = filename.endsWith('.newview.yaml')
    ? filename.slice(0, -'.newview.yaml'.length)
    : filename;
  if (stem.length > MAX_NAMING_STEM_LENGTH) {
    return `Guide filename stem "${stem.slice(0, 64)}..." exceeds maximum length (${MAX_NAMING_STEM_LENGTH})`;
  }
  const check = validateGuideNamingPattern(naming.pattern);
  if (!check.ok) {
    return `Invalid guideNaming.pattern configuration: ${check.message}`;
  }
  const nfa = compiledNamingCache.get(naming.pattern)!;
  if (!runNfa(nfa, stem)) {
    return `Guide filename stem "${stem}" does not match enforced pattern ${naming.pattern}`;
  }
  return null;
}

/**
 * Resolves a platform directory environment variable (`APPDATA`, `LOCALAPPDATA`, `XDG_*`),
 * ignoring empty, whitespace-only, or relative paths per XDG Base Directory & `spec/v1/CONFIGURATION.md` (`R056`, `N145`).
 * Never trims the literal value before checking absoluteness so leading spaces are not misclassified as absolute.
 */
export function resolveEnvDir(
  envValue: string | undefined,
  fallback: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (!envValue || envValue.trim().length === 0) {
    return fallback;
  }
  const abs =
    platform === 'win32'
      ? /^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/.test(envValue)
      : envValue.startsWith('/');
  if (!abs) {
    return fallback;
  }
  return envValue;
}

export function defaultClonesPath(platform = process.platform, env = process.env): string {
  if (platform === 'win32') {
    const appData = resolveEnvDir(env.APPDATA, join(homedir(), 'AppData', 'Roaming'), platform);
    return join(appData, 'Newview', 'clones.yaml');
  }
  if (platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'Newview', 'clones.yaml');
  }
  const xdg = resolveEnvDir(env.XDG_CONFIG_HOME, join(homedir(), '.config'), platform);
  return join(xdg, 'newview', 'clones.yaml');
}

export function loadClonesFile(customPath?: string): ClonesDoc | null {
  const target = customPath ?? defaultClonesPath();
  if (!existsSync(target)) return null;
  const raw = readFileSync(target);
  return loadV1<ClonesDoc>('clones', raw);
}

export function resolveClonePath(
  clones: ClonesDoc | null,
  projectId: string | undefined,
  alias: string,
): string | undefined {
  if (!clones) return undefined;
  if (
    projectId &&
    clones.projects &&
    Object.hasOwn(clones.projects, projectId)
  ) {
    const projectEntry = clones.projects[projectId];
    if (projectEntry?.clones && Object.hasOwn(projectEntry.clones, alias)) {
      const candidate = projectEntry.clones[alias];
      if (typeof candidate === 'string' && candidate.length > 0) {
        return candidate;
      }
    }
  }
  if (clones.clones && Object.hasOwn(clones.clones, alias)) {
    const candidate = clones.clones[alias];
    if (typeof candidate === 'string' && candidate.length > 0) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * Normalizes a Git remote identity while preserving non-default ports and case-sensitive paths.
 * Only the hostname is lowercased; default ports (443 for https, 22 for ssh) are stripped.
 */
export function normalizeGitRemote(remote: string): string {
  const trimmed = remote.trim().replace(/\/+$/, '').replace(/\.git$/i, '');
  // SCP style: [user@]host:org/repo
  const scp = /^(?:[^@\s/]+@)?(\[[0-9A-Fa-f:]+\]|[A-Za-z0-9.-]+):(.+)$/.exec(trimmed);
  if (scp && !trimmed.includes('://')) {
    return `${scp[1].toLowerCase()}/${scp[2].replace(/^\/+/, '')}`;
  }
  try {
    const url = new URL(trimmed);
    const host = url.hostname.toLowerCase();
    const isDefaultPort =
      (url.protocol === 'https:' && (url.port === '' || url.port === '443')) ||
      (url.protocol === 'http:' && (url.port === '' || url.port === '80')) ||
      (url.protocol === 'ssh:' && (url.port === '' || url.port === '22'));
    const authority = isDefaultPort ? host : `${host}:${url.port}`;
    const repoPath = url.pathname.replace(/^\/+/, '').replace(/\/+$/, '');
    return `${authority}/${repoPath}`;
  } catch {
    return trimmed;
  }
}
