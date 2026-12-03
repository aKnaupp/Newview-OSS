import { existsSync } from 'node:fs';
import MiniSearch from 'minisearch';
import {
  canonicalizeFsPath,
  checkObjectsBatch,
  getGitTopLevel,
  gitTryText,
  readBlobBytes,
  readTreeEntry,
  resolveCommit,
  resolveGitRepoRoot,
  resolveTextSideInTarget,
} from '@newview/git';
import {
  defaultIndexCacheRoot,
  hasAnyPublishedGeneration,
  partitionDirForRepo,
  selectPublishedGenerationCandidates,
  statGenerationPayloads,
  touchGenerationLastUsed,
  verifyAndReadGeneration,
  type BoundaryConfidence,
  type BoundaryKind,
  type GenerationPayloadStat,
  type IndexDiagnosticRecord,
  type IndexedGuideRecord,
  type IndexGenerationManifest,
} from './cache.js';
import {
  buildIndexGeneration,
  MINISEARCH_OPTIONS,
  resolveCanonicalRepoIdentity,
  type SearchDocument,
} from './builder.js';

export interface IndexLocation {
  /** Guide owning repository alias (preserves `(repo, guide, step)` identity for edges & UI — N099). */
  repo: string;
  /** Optional code repository alias when a foreign ref targets code in a different repository than `repo` (04-decisiones.md:285). */
  codeRepo?: string;
  guide: string;
  storageRepo?: string;
  guidePath?: string;
  guideRevision?: string;
  ref?: string;
  step?: string;
  decision?: string;
  side?: 'before' | 'after';
  path?: string;
  lines?: [number, number];
  codeRevision?: string;
  integration?: string;
  boundaryKind?: BoundaryKind;
  boundaryConfidence?: BoundaryConfidence;
  prUrl?: string;
}

export interface IndexRelationshipEdge {
  kind: 'corrects' | 'reverts' | 'supersedes';
  source: IndexLocation;
  target: IndexLocation;
  summary?: string;
  reason?: string;
  prUrl?: string;
}

export interface IndexQueryHit {
  target: IndexLocation;
  basis: 'location' | 'symbol' | 'text' | 'tag' | 'identity';
  resolution: 'verified' | 'ambiguous' | 'unavailable' | 'stale';
  summary: string;
  reason?: string;
  /** All candidate line ranges when relocation is ambiguous (04-decisiones.md:286, R256). */
  candidateRanges?: Array<[number, number]>;
  edges?: IndexRelationshipEdge[];
}

export interface IndexQueryOptions {
  repos: Array<{ alias?: string; cwd: string; headRef?: string }>;
  /** Optional map of code repository aliases -> checkout directories (for dedicated review storage — IDX-05). */
  codeCwdsByRepo?: Record<string, string>;
  projectId?: string;
  cacheRoot?: string;
  targetRepo?: string;
  atRef?: string;
  path?: string;
  line?: number;
  symbol?: string;
  text?: string;
  tag?: string;
  guide?: string;
  step?: string;
  decision?: string;
  /** Strictly read-only by default (`false`) per IDX-04! Set `true` only for explicit build-on-miss callers. */
  autoBuildIfMissing?: boolean;
}

export interface IndexQueryResult {
  matches: IndexQueryHit[];
  historyIncomplete: boolean;
  indexedTips: Record<string, string>;
  skippedScopes: string[];
  diagnostics: IndexDiagnosticRecord[];
}

// IDX-07 & R240: Bounded LRU session cache of verified deserialized generations keyed by `dir\0generationKey`
// paired with payload file stat fingerprints so warm searches NEVER reread/rehash unchanged files or leak RAM!
const MAX_DESERIALIZED_CACHE_ENTRIES = 16;
interface CachedDeserializedGeneration {
  manifest: IndexGenerationManifest;
  records: IndexedGuideRecord[];
  recordByKey: Map<string, IndexedGuideRecord>;
  mini: MiniSearch<SearchDocument>;
  payloadStat: GenerationPayloadStat;
}

const deserializedCache = new Map<string, CachedDeserializedGeneration>();

function buildRecordLookupMap(records: IndexedGuideRecord[]): Map<string, IndexedGuideRecord> {
  const map = new Map<string, IndexedGuideRecord>();
  for (const rec of records) {
    const key = `${rec.codeRepo}\0${rec.guideId}\0${rec.guideRevision}`;
    if (!map.has(key)) {
      map.set(key, rec);
    }
  }
  return map;
}

function setDeserializedCacheEntry(
  key: string,
  entry: CachedDeserializedGeneration,
): void {
  if (deserializedCache.has(key)) {
    deserializedCache.delete(key);
  } else if (deserializedCache.size >= MAX_DESERIALIZED_CACHE_ENTRIES) {
    const oldestKey = deserializedCache.keys().next().value;
    if (oldestKey !== undefined) deserializedCache.delete(oldestKey);
  }
  deserializedCache.set(key, entry);
}

function samePayloadStat(a: GenerationPayloadStat | null, b: GenerationPayloadStat): boolean {
  return Boolean(
    a &&
      a.recordsMtimeMs === b.recordsMtimeMs &&
      a.recordsSize === b.recordsSize &&
      a.searchMtimeMs === b.searchMtimeMs &&
      a.searchSize === b.searchSize,
  );
}

/**
 * Verifies that `dir` is an actual readable Git repository root with a resolvable HEAD,
 * never accepting a bare/empty directory on `existsSync` alone (IDX-05, R244).
 * Uses `canonicalizeFsPath` so Windows drive-letter casing (`c:\` vs `C:\`) and junctions match cleanly!
 */
export function isVerifiedGitCheckout(dir: string): boolean {
  if (!dir || !existsSync(dir)) return false;
  const top = resolveGitRepoRoot(dir);
  if (!top || canonicalizeFsPath(top) !== canonicalizeFsPath(dir)) return false;
  return Boolean(resolveCommit(dir, 'HEAD'));
}

export function clearIndexQuerySessionCache(): void {
  deserializedCache.clear();
}

function blameLineOrigin(
  cwd: string,
  commit: string,
  path: string,
  line: number,
): { commit: string; origPath: string; origLine: number } | null {
  if (!commit || commit.startsWith('-') || commit.includes('\0') || /[\r\n]/.test(commit)) {
    return null;
  }
  if (!path || path.includes('\0')) {
    return null;
  }
  const res = gitTryText(cwd, [
    '--literal-pathspecs',
    'blame',
    '--no-textconv',
    '--line-porcelain',
    '-L',
    `${line},${line}`,
    commit,
    '--',
    path,
  ]);
  if (!res.ok) return null;
  const lines = res.stdout.split(/\r?\n/);
  const first = lines[0]?.split(' ');
  if (!first || first.length < 2) return null;
  const blameCommit = first[0];
  const origLine = Number(first[1]);
  let origPath = path;
  for (const l of lines) {
    if (l.startsWith('filename ')) {
      origPath = l.slice('filename '.length).trim();
    }
  }
  return { commit: blameCommit, origPath, origLine };
}

function bytewiseCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Validates query selector combinations strictly before touching Git or cache (IDX-12).
 */
export function validateIndexQuerySelectors(options: IndexQueryOptions): string | null {
  if (options.line !== undefined) {
    if (options.symbol) return 'Cannot combine --symbol and --line in index query.';
    if (!options.path) return '--line requires --path.';
    if (typeof options.line !== 'number' || !Number.isSafeInteger(options.line) || options.line < 1) {
      return `--line must be a positive safe integer, got "${String(options.line)}".`;
    }
  }
  if (options.step && options.decision) {
    return 'Cannot combine --step and --decision in index query.';
  }
  if ((options.step || options.decision) && !options.guide) {
    return '--step and --decision require --guide.';
  }
  const modes = [
    Boolean(options.path && !options.symbol),
    Boolean(options.symbol),
    Boolean(options.text !== undefined && options.text.length > 0),
    Boolean(options.tag),
    Boolean(options.guide),
  ].filter(Boolean).length;
  if (modes !== 1) {
    return 'Supply exactly one query mode: --path [--line], --symbol [--path], --text, --tag, or --guide [--step|--decision].';
  }
  return null;
}

/**
 * Read-only federated offline index query across one or more repositories (IDX-01..IDX-12).
 */
export function queryIndex(options: IndexQueryOptions): IndexQueryResult {
  const selectorErr = validateIndexQuerySelectors(options);
  if (selectorErr) {
    throw new Error(selectorErr);
  }

  const cacheRoot = options.cacheRoot ?? defaultIndexCacheRoot();
  const loadedRepos: Array<{
    alias: string;
    cwd: string;
    storageMode: 'code' | 'reviews';
    manifest: IndexGenerationManifest;
    records: IndexedGuideRecord[];
    recordByKey: Map<string, IndexedGuideRecord>;
    mini: MiniSearch<SearchDocument>;
  }> = [];

  let historyIncomplete = false;
  const indexedTips: Record<string, string> = {};
  const skippedScopes: string[] = [];
  const diagnostics: IndexDiagnosticRecord[] = [];
  const codeCwds = new Map<string, string>();
  const verifiedCheckoutCache = new Map<string, boolean>();
  const checkGitDir = (dir: string): boolean => {
    const prev = verifiedCheckoutCache.get(dir);
    if (prev !== undefined) return prev;
    const ok = isVerifiedGitCheckout(dir);
    verifiedCheckoutCache.set(dir, ok);
    return ok;
  };
  for (const [alias, dir] of Object.entries(options.codeCwdsByRepo ?? {})) {
    if (dir && checkGitDir(dir)) codeCwds.set(alias, dir);
  }

  for (const r of options.repos) {
    const ident = resolveCanonicalRepoIdentity({
      cwd: r.cwd,
      headRef: r.headRef ?? 'HEAD',
      repoAlias: r.alias,
      projectId: options.projectId,
    });
    if (!ident) {
      historyIncomplete = true;
      diagnostics.push({
        code: 'index.tip-unavailable',
        severity: 'warning',
        message: `Unable to resolve revision "${r.headRef ?? 'HEAD'}" in "${r.alias ?? r.cwd}".`,
      });
      continue;
    }

    if (ident.storageMode === 'code' && !codeCwds.has(ident.storageAlias) && checkGitDir(r.cwd)) {
      codeCwds.set(ident.storageAlias, r.cwd);
    }

    const partDir = partitionDirForRepo(ident.projectId, ident.storageAlias, ident.commonGitDir, cacheRoot);

    const loadGenerationForTip = (): CachedDeserializedGeneration | null => {
      const candidates = selectPublishedGenerationCandidates(partDir, ident.tip);
      for (const cand of candidates) {
        const cacheKey = `${cand.dir}\0${cand.manifest.generationKey}`;
        const existing = deserializedCache.get(cacheKey);
        const curStat = statGenerationPayloads(cand.dir);
        if (existing && curStat && samePayloadStat(curStat, existing.payloadStat)) {
          // IDX-07 & R240: Warm LRU cache hit — refresh recency and skip reading/hashing!
          setDeserializedCacheEntry(cacheKey, existing);
          touchGenerationLastUsed(cand.dir);
          return existing;
        }
        const verified = verifyAndReadGeneration(cand.dir);
        if (verified && curStat) {
          const records = JSON.parse(verified.recordsJson) as IndexedGuideRecord[];
          const recordByKey = buildRecordLookupMap(records);
          const mini = MiniSearch.loadJSON<SearchDocument>(verified.minisearchJson, MINISEARCH_OPTIONS);
          const entry: CachedDeserializedGeneration = {
            manifest: verified.manifest,
            records,
            recordByKey,
            mini,
            payloadStat: curStat,
          };
          setDeserializedCacheEntry(cacheKey, entry);
          touchGenerationLastUsed(cand.dir);
          return entry;
        }
      }
      return null;
    };

    let cached = loadGenerationForTip();

    // IDX-04: Read-only by default! Only build on miss when explicitly opted in.
    if (!cached && options.autoBuildIfMissing === true) {
      buildIndexGeneration({
        cwd: r.cwd,
        repoAlias: ident.storageAlias,
        headRef: ident.tip,
        cacheRoot,
        projectId: ident.projectId,
      });
      cached = loadGenerationForTip();
    }

    if (!cached) {
      historyIncomplete = true;
      const stale = hasAnyPublishedGeneration(partDir);
      const scope = `${stale ? 'stale-generation' : 'missing-generation'}:${ident.storageAlias}@${ident.tip.slice(0, 7)}`;
      skippedScopes.push(scope);
      diagnostics.push({
        code: stale ? 'index.generation-stale' : 'index.generation-missing',
        severity: 'warning',
        commit: ident.tip,
        message: stale
          ? `Cached index for "${ident.storageAlias}" does not match tip ${ident.tip.slice(0, 7)}. Run "newview index build" to update.`
          : `No cached index generation found for "${ident.storageAlias}" @ ${ident.tip.slice(0, 7)}. Run "newview index build" first.`,
      });
      continue;
    }

    if (cached.manifest.historyIncomplete || cached.manifest.skippedScopes.length > 0) {
      historyIncomplete = true;
    }
    skippedScopes.push(...cached.manifest.skippedScopes);
    diagnostics.push(...cached.manifest.diagnostics);
    indexedTips[ident.storageAlias] = cached.manifest.tip;
    loadedRepos.push({
      alias: ident.storageAlias,
      cwd: r.cwd,
      storageMode: cached.manifest.storageMode,
      manifest: cached.manifest,
      records: cached.records,
      recordByKey: cached.recordByKey,
      mini: cached.mini,
    });
  }

  // IDX-05 & R250: Lazy batched object existence verification via `checkObjectsBatch`
  // so queries NEVER spawn 3 Git processes per guide across unrelated records!
  const ownerVerifyCache = new Map<string, { codeCwd: string | null; unverifiedReason?: string }>();
  const objectExistsByCwd = new Map<string, Map<string, boolean>>();

  const getRequiredSpecsForRecord = (rec: IndexedGuideRecord): string[] => {
    const isDedicatedStorage = rec.storageRepo !== rec.codeRepo;
    if (!isDedicatedStorage) {
      return [rec.guideRevision, rec.blob];
    }
    if (rec.codeHead) return [rec.codeHead];
    if (rec.codeBase && /^[0-9a-f]{40,64}$/i.test(rec.codeBase)) return [rec.codeBase];
    const firstRef = rec.steps.flatMap(s => s.refs)[0];
    if (!firstRef) return [];
    if (firstRef.kind === 'text') return [firstRef.blob];
    const oid = firstRef.afterObject ?? firstRef.beforeObject;
    return oid ? [oid] : [];
  };

  const primeObjectChecks = (recordsToVerify: IndexedGuideRecord[]): void => {
    const missingByCwd = new Map<string, Set<string>>();
    for (const rec of recordsToVerify) {
      const codeCwd = codeCwds.get(rec.codeRepo);
      if (!codeCwd) continue;
      let known = objectExistsByCwd.get(codeCwd);
      if (!known) {
        known = new Map();
        objectExistsByCwd.set(codeCwd, known);
      }
      for (const spec of getRequiredSpecsForRecord(rec)) {
        if (!known.has(spec)) {
          let set = missingByCwd.get(codeCwd);
          if (!set) {
            set = new Set();
            missingByCwd.set(codeCwd, set);
          }
          set.add(spec);
        }
      }
    }
    for (const [cwd, specs] of missingByCwd.entries()) {
      const known = objectExistsByCwd.get(cwd)!;
      const checked = checkObjectsBatch(cwd, specs);
      for (const spec of specs) {
        known.set(spec, checked.has(spec));
      }
    }
  };

  const verifyOwnerCheckout = (rec: IndexedGuideRecord): { codeCwd: string | null; unverifiedReason?: string } => {
    const cacheKey = `${rec.codeRepo}\0${rec.storageRepo}\0${rec.guideRevision}\0${rec.codeHead ?? ''}\0${rec.codeBase ?? ''}\0${rec.blob}`;
    const prev = ownerVerifyCache.get(cacheKey);
    if (prev) return prev;

    const codeCwd = codeCwds.get(rec.codeRepo);
    if (!codeCwd) {
      historyIncomplete = true;
      const scope = `unmapped-owner:${rec.codeRepo}`;
      if (!skippedScopes.includes(scope)) skippedScopes.push(scope);
      const res = {
        codeCwd: null,
        unverifiedReason: `Code repository "${rec.codeRepo}" is not mapped to a verified local Git checkout; cached guide text suppressed.`,
      };
      ownerVerifyCache.set(cacheKey, res);
      return res;
    }

    const specs = getRequiredSpecsForRecord(rec);
    let objectsVerified = true;
    if (specs.length > 0) {
      primeObjectChecks([rec]);
      const known = objectExistsByCwd.get(codeCwd)!;
      objectsVerified = specs.every(s => known.get(s) === true);
    }

    if (!objectsVerified) {
      historyIncomplete = true;
      const scope = `missing-objects:${rec.codeRepo}:${rec.guideId}`;
      if (!skippedScopes.includes(scope)) skippedScopes.push(scope);
      const res = {
        codeCwd: null,
        unverifiedReason: `Historical Git objects for "${rec.codeRepo}/${rec.guideId}" are unavailable in the local checkout; cached guide text suppressed.`,
      };
      ownerVerifyCache.set(cacheKey, res);
      return res;
    }

    const okRes = { codeCwd };
    ownerVerifyCache.set(cacheKey, okRes);
    return okRes;
  };

  // Build federated cross-repo incoming edges (`corrects`, `supersedes`, `reverts`) LAZILY (R250):
  // Index raw edge descriptors without calling Git until `collectEdges` actually attaches an edge to a matched hit!
  interface PendingEdgeEntry {
    rec: IndexedGuideRecord;
    kind: 'corrects' | 'reverts' | 'supersedes';
    source: IndexLocation;
    target: IndexLocation;
    rawSummary?: string;
    rawReason?: string;
    unmappedReason: string;
    prUrl?: string;
  }

  const incomingByGuide = new Map<string, PendingEdgeEntry[]>();
  const incomingByStep = new Map<string, PendingEdgeEntry[]>();
  const incomingByDecision = new Map<string, PendingEdgeEntry[]>();

  const pushPendingEdge = (map: Map<string, PendingEdgeEntry[]>, key: string, edge: PendingEdgeEntry) => {
    const list = map.get(key) ?? [];
    list.push(edge);
    map.set(key, list);
  };

  for (const loaded of loadedRepos) {
    for (const rec of loaded.records) {
      if (!rec.isLatestVersion) continue;
      for (const rev of rec.reverts) {
        pushPendingEdge(incomingByGuide, `${rev.repo}\0${rev.guide}`, {
          rec,
          kind: 'reverts',
          source: {
            repo: rec.codeRepo,
            guide: rec.guideId,
            storageRepo: rec.storageRepo,
            guidePath: rec.path,
            guideRevision: rec.guideRevision,
            integration: rec.integrationCommit,
            ...(rec.prUrl ? { prUrl: rec.prUrl } : {}),
          },
          target: { repo: rev.repo, guide: rev.guide },
          rawReason: rev.reason,
          unmappedReason: '[Unverified: correcting repository checkout not mapped locally]',
          ...(rec.prUrl ? { prUrl: rec.prUrl } : {}),
        });
      }
      for (const step of rec.steps) {
        if (step.corrects) {
          pushPendingEdge(incomingByStep, `${step.corrects.repo}\0${step.corrects.guide}\0${step.corrects.step}`, {
            rec,
            kind: 'corrects',
            source: {
              repo: rec.codeRepo,
              guide: rec.guideId,
              storageRepo: rec.storageRepo,
              guidePath: rec.path,
              step: step.id,
              guideRevision: rec.guideRevision,
              integration: rec.integrationCommit,
              ...(rec.prUrl ? { prUrl: rec.prUrl } : {}),
            },
            target: { repo: step.corrects.repo, guide: step.corrects.guide, step: step.corrects.step },
            rawSummary: step.title,
            rawReason: step.body ?? step.title,
            unmappedReason: '[Unverified: correcting repository checkout not mapped locally]',
            ...(rec.prUrl ? { prUrl: rec.prUrl } : {}),
          });
        }
      }
      for (const dec of rec.decisions) {
        if (dec.supersedes) {
          pushPendingEdge(incomingByDecision, `${dec.supersedes.repo}\0${dec.supersedes.guide}\0${dec.supersedes.decision}`, {
            rec,
            kind: 'supersedes',
            source: {
              repo: rec.codeRepo,
              guide: rec.guideId,
              storageRepo: rec.storageRepo,
              guidePath: rec.path,
              decision: dec.id,
              guideRevision: rec.guideRevision,
              integration: rec.integrationCommit,
              ...(rec.prUrl ? { prUrl: rec.prUrl } : {}),
            },
            target: { repo: dec.supersedes.repo, guide: dec.supersedes.guide, decision: dec.supersedes.decision },
            rawSummary: dec.title,
            rawReason: dec.reason,
            unmappedReason: '[Unverified: superseding repository checkout not mapped locally]',
            ...(rec.prUrl ? { prUrl: rec.prUrl } : {}),
          });
        }
      }
    }
  }

  const collectEdges = (loc: IndexLocation): IndexRelationshipEdge[] => {
    const pending: PendingEdgeEntry[] = [
      ...(incomingByGuide.get(`${loc.repo}\0${loc.guide}`) ?? []),
      ...(loc.step ? (incomingByStep.get(`${loc.repo}\0${loc.guide}\0${loc.step}`) ?? []) : []),
      ...(loc.decision ? (incomingByDecision.get(`${loc.repo}\0${loc.guide}\0${loc.decision}`) ?? []) : []),
    ];
    if (pending.length === 0) return [];
    // Batch-verify ONLY the source records for edges attached to this hit!
    primeObjectChecks(pending.map(p => p.rec));

    const visited = new Set<string>();
    const out: IndexRelationshipEdge[] = [];
    for (const p of pending) {
      const edgeKey = `${p.kind}:${p.source.repo}:${p.source.guide}:${p.source.step ?? p.source.decision ?? ''}:${p.source.guideRevision ?? ''}`;
      if (visited.has(edgeKey)) continue;
      visited.add(edgeKey);
      const ownerMapped = Boolean(verifyOwnerCheckout(p.rec).codeCwd);
      out.push({
        kind: p.kind,
        source: p.source,
        target: p.target,
        ...(p.rawSummary !== undefined ? { summary: ownerMapped ? p.rawSummary : '[Unverified]' } : {}),
        ...(p.rawReason !== undefined ? { reason: ownerMapped ? p.rawReason : p.unmappedReason } : {}),
        ...(p.prUrl ? { prUrl: p.prUrl } : {}),
      });
    }
    return out;
  };

  const matchesTargetOwner = (codeRepo: string): boolean =>
    !options.targetRepo || codeRepo === options.targetRepo;

  const matches: IndexQueryHit[] = [];
  const dedup = new Set<string>();

  const pushHit = (hit: IndexQueryHit) => {
    const key = `${hit.target.repo}:${hit.target.guide}:${hit.target.step ?? ''}:${hit.target.decision ?? ''}:${hit.target.ref ?? ''}:${hit.target.side ?? ''}:${hit.target.guideRevision ?? ''}`;
    if (dedup.has(key)) return;
    dedup.add(key);
    const edges = collectEdges(hit.target);
    matches.push(edges.length ? { ...hit, edges } : hit);
  };

  const baseLocFor = (rec: IndexedGuideRecord): IndexLocation => ({
    repo: rec.codeRepo,
    guide: rec.guideId,
    storageRepo: rec.storageRepo,
    guidePath: rec.path,
    guideRevision: rec.guideRevision,
    integration: rec.integrationCommit,
    boundaryKind: rec.boundaryKind,
    boundaryConfidence: rec.boundaryConfidence,
    ...(rec.prUrl ? { prUrl: rec.prUrl } : {}),
  });

  // Mode 1: Free-text MiniSearch query (R250/N299: batch-prime all matched records in ONE checkObjectsBatch!)
  if (options.text) {
    const rawMatches: Array<{ rec: IndexedGuideRecord; r: { score: number; step?: unknown; decision?: unknown; title?: unknown } }> = [];
    for (const loaded of loadedRepos) {
      const results = loaded.mini.search(options.text, { prefix: true, fuzzy: 0.2 });
      for (const r of results) {
        const rec = loaded.recordByKey.get(
          `${String(r.repo ?? '')}\0${String(r.guide ?? '')}\0${String(r.guideRevision ?? '')}`,
        );
        if (!rec || !matchesTargetOwner(rec.codeRepo)) continue;
        rawMatches.push({ rec, r });
      }
    }
    if (rawMatches.length > 0) {
      primeObjectChecks(rawMatches.map(m => m.rec));
    }
    const scored: Array<{ score: number; hit: IndexQueryHit }> = [];
    for (const { rec, r } of rawMatches) {
      const ownerCheck = verifyOwnerCheckout(rec);
      const matchedDecision = r.decision ? rec.decisions.find(d => d.id === String(r.decision)) : undefined;
      const matchedStepId = r.step
        ? String(r.step)
        : matchedDecision?.steps?.[0];
      const matchedStep = matchedStepId ? rec.steps.find(s => s.id === matchedStepId) : undefined;
      const verifiedReason = ownerCheck.codeCwd
        ? matchedDecision?.reason || matchedStep?.body || rec.purpose || undefined
        : undefined;
      const loc: IndexLocation = {
        ...baseLocFor(rec),
        ...(matchedStepId ? { step: matchedStepId } : {}),
        ...(r.decision ? { decision: String(r.decision) } : {}),
      };
      const edges = collectEdges(loc);
      const reasonText = ownerCheck.unverifiedReason ?? verifiedReason;
      scored.push({
        score: r.score,
        hit: {
          target: loc,
          basis: 'text',
          resolution: !ownerCheck.codeCwd
            ? 'unavailable'
            : rec.ambiguousDuplicatePaths
              ? 'ambiguous'
              : 'verified',
          summary: ownerCheck.codeCwd ? String(r.title) : '[Unverified: code checkout not mapped locally]',
          ...(reasonText ? { reason: reasonText } : {}),
          ...(edges.length ? { edges } : {}),
        },
      });
    }
    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return (
        bytewiseCompare(a.hit.target.repo, b.hit.target.repo) ||
        bytewiseCompare(a.hit.target.guide, b.hit.target.guide) ||
        bytewiseCompare(a.hit.target.step ?? a.hit.target.decision ?? '', b.hit.target.step ?? b.hit.target.decision ?? '') ||
        bytewiseCompare(a.hit.target.guideRevision ?? '', b.hit.target.guideRevision ?? '')
      );
    });
    for (const item of scored) pushHit(item.hit);
    return { matches, historyIncomplete, indexedTips, skippedScopes, diagnostics };
  }

  // Mode 2: Tag query (R250/N299: match tag FIRST, then batch-prime ONLY matching records -> 0 spawns on miss!)
  if (options.tag) {
    const tagMatchedRecs: IndexedGuideRecord[] = [];
    for (const loaded of loadedRepos) {
      for (const rec of loaded.records) {
        if (!matchesTargetOwner(rec.codeRepo)) continue;
        const hasTag =
          rec.tags.includes(options.tag) ||
          rec.steps.some(
            s => s.tags.includes(options.tag!) || s.refs.some(rf => rf.tags.includes(options.tag!)),
          );
        if (hasTag) tagMatchedRecs.push(rec);
      }
    }
    if (tagMatchedRecs.length > 0) {
      primeObjectChecks(tagMatchedRecs);
    }
    for (const rec of tagMatchedRecs) {
      const ownerCheck = verifyOwnerCheckout(rec);
      const baseRes: IndexQueryHit['resolution'] = !ownerCheck.codeCwd
        ? 'unavailable'
        : rec.ambiguousDuplicatePaths
          ? 'ambiguous'
          : 'verified';

      if (rec.tags.includes(options.tag)) {
        pushHit({
          target: baseLocFor(rec),
          basis: 'tag',
          resolution: baseRes,
          summary: ownerCheck.codeCwd ? rec.title : '[Unverified: code checkout not mapped locally]',
          ...(ownerCheck.unverifiedReason ? { reason: ownerCheck.unverifiedReason } : {}),
        });
      }
      for (const step of rec.steps) {
        const matchingTaggedRefs = step.refs.filter(rf => rf.tags.includes(options.tag!));
        if (matchingTaggedRefs.length > 0) {
          for (const rf of matchingTaggedRefs) {
            pushHit({
              target: {
                ...baseLocFor(rec),
                step: step.id,
                ref: rf.id,
                ...(rf.kind === 'text'
                  ? { side: rf.side, path: rf.path, lines: rf.lines }
                  : { path: rf.afterPath ?? rf.beforePath }),
              },
              basis: 'tag',
              resolution: baseRes,
              summary: ownerCheck.codeCwd ? step.title : '[Unverified: code checkout not mapped locally]',
              ...(ownerCheck.unverifiedReason ? { reason: ownerCheck.unverifiedReason } : {}),
            });
          }
        } else if (step.tags.includes(options.tag)) {
          pushHit({
            target: { ...baseLocFor(rec), step: step.id },
            basis: 'tag',
            resolution: baseRes,
            summary: ownerCheck.codeCwd ? step.title : '[Unverified: code checkout not mapped locally]',
            ...(ownerCheck.unverifiedReason ? { reason: ownerCheck.unverifiedReason } : {}),
          });
        }
      }
    }
    return { matches, historyIncomplete, indexedTips, skippedScopes, diagnostics };
  }

  // Mode 3: Identity query (--guide [--step | --decision]) (R250/N299: batch-prime matched records)
  if (options.guide) {
    const idMatchedRecs: IndexedGuideRecord[] = [];
    for (const loaded of loadedRepos) {
      for (const rec of loaded.records) {
        if (rec.guideId === options.guide && matchesTargetOwner(rec.codeRepo)) {
          idMatchedRecs.push(rec);
        }
      }
    }
    if (idMatchedRecs.length > 0) {
      primeObjectChecks(idMatchedRecs);
    }
    for (const rec of idMatchedRecs) {
      const ownerCheck = verifyOwnerCheckout(rec);
      const resolution: IndexQueryHit['resolution'] = !ownerCheck.codeCwd
        ? 'unavailable'
        : rec.ambiguousDuplicatePaths
          ? 'ambiguous'
          : 'verified';

      if (options.decision) {
        const d = rec.decisions.find(item => item.id === options.decision);
        if (d) {
          pushHit({
            target: { ...baseLocFor(rec), decision: d.id },
            basis: 'identity',
            resolution,
            summary: ownerCheck.codeCwd ? d.title : '[Unverified: code checkout not mapped locally]',
            ...(ownerCheck.unverifiedReason ? { reason: ownerCheck.unverifiedReason } : {}),
          });
        }
      } else if (options.step) {
        const s = rec.steps.find(item => item.id === options.step);
        if (s) {
          pushHit({
            target: { ...baseLocFor(rec), step: s.id },
            basis: 'identity',
            resolution,
            summary: ownerCheck.codeCwd ? s.title : '[Unverified: code checkout not mapped locally]',
            ...(ownerCheck.unverifiedReason ? { reason: ownerCheck.unverifiedReason } : {}),
          });
        }
      } else {
        pushHit({
          target: baseLocFor(rec),
          basis: 'identity',
          resolution,
          summary: ownerCheck.codeCwd ? rec.title : '[Unverified: code checkout not mapped locally]',
          ...(ownerCheck.unverifiedReason ? { reason: ownerCheck.unverifiedReason } : {}),
        });
      }
    }
    return { matches, historyIncomplete, indexedTips, skippedScopes, diagnostics };
  }

  // Mode 4 & 5: Source location (`--path [--line]`) or symbol (`--symbol [--path]`) (IDX-01, IDX-05, IDX-10, R237, R239, R252, R254, R256)
  // Cache resolved code commit, tree entry, blob bytes, blame, renames, and ancestor checks per code repository!
  const repoProbeCache = new Map<
    string,
    {
      codeCommit: string | null;
      targetEntry: { mode: string; type: string; oid: string; path: string } | null;
      targetBytes: Buffer | null;
      blame: { commit: string; origPath: string; origLine: number } | null;
    }
  >();
  const renameMapCache = new Map<string, { oldToNew: Map<string, string>; newToOld: Map<string, string> }>();
  const ancestorCache = new Map<string, boolean>();

  const getRepoProbe = (codeCwd: string) => {
    const existing = repoProbeCache.get(codeCwd);
    if (existing) return existing;
    const codeCommit = resolveCommit(codeCwd, options.atRef ?? 'HEAD');
    const targetEntry = options.path && codeCommit ? readTreeEntry(codeCwd, codeCommit, options.path) : null;
    const targetBytes = targetEntry ? readBlobBytes(codeCwd, targetEntry.oid) : null;
    const blame =
      options.path && options.line !== undefined && codeCommit && targetEntry
        ? blameLineOrigin(codeCwd, codeCommit, options.path, options.line)
        : null;
    const probe = { codeCommit, targetEntry, targetBytes, blame };
    repoProbeCache.set(codeCwd, probe);
    return probe;
  };

  // R252: Cached rename map between a guide's commit and the queried `codeCommit` so file & symbol queries survive renames!
  const getRenameMap = (
    codeCwd: string,
    fromCommit: string,
    toCommit: string,
  ): { oldToNew: Map<string, string>; newToOld: Map<string, string> } => {
    const key = `${codeCwd}\0${fromCommit}\0${toCommit}`;
    const existing = renameMapCache.get(key);
    if (existing) return existing;
    const oldToNew = new Map<string, string>();
    const newToOld = new Map<string, string>();
    if (
      fromCommit !== toCommit &&
      !fromCommit.startsWith('-') &&
      !toCommit.startsWith('-') &&
      !fromCommit.includes('\0') &&
      !toCommit.includes('\0')
    ) {
      const res = gitTryText(codeCwd, [
        '--literal-pathspecs',
        'diff-tree',
        '-r',
        '--raw',
        '-z',
        '-M50%',
        '-l0',
        '--no-textconv',
        '--end-of-options',
        fromCommit,
        toCommit,
      ]);
      if (res.ok && res.stdout) {
        const toks = res.stdout.split('\0');
        for (let i = 0; i < toks.length; i++) {
          const meta = toks[i];
          if (!meta.startsWith(':')) continue;
          const parts = meta.slice(1).split(' ');
          const status = parts[4] ?? '';
          if (status.startsWith('R') || status.startsWith('C')) {
            const oldP = toks[++i];
            const newP = toks[++i];
            if (oldP && newP) {
              if (status.startsWith('R')) {
                oldToNew.set(oldP, newP);
                newToOld.set(newP, oldP);
              }
            }
          } else {
            i++; // consume single path
          }
        }
      }
    }
    const map = { oldToNew, newToOld };
    renameMapCache.set(key, map);
    return map;
  };

  const isCommitAncestor = (codeCwd: string, maybeAnc: string, desc: string): boolean => {
    if (
      !maybeAnc ||
      !desc ||
      maybeAnc.startsWith('-') ||
      desc.startsWith('-') ||
      maybeAnc.includes('\0') ||
      desc.includes('\0')
    ) {
      return false;
    }
    if (maybeAnc === desc) return true;
    const key = `${codeCwd}\0${maybeAnc}\0${desc}`;
    const cached = ancestorCache.get(key);
    if (cached !== undefined) return cached;
    const res = gitTryText(codeCwd, ['merge-base', '--is-ancestor', '--end-of-options', maybeAnc, desc]);
    ancestorCache.set(key, res.ok);
    return res.ok;
  };

  // N293: Cache `resolveCommit` per `(cwd, ref)` so dedicated-storage guides and foreign refs never re-spawn `rev-parse` per ref!
  const commitResolveCache = new Map<string, string | null>();
  const resolveCommitCached = (cwd: string, ref: string): string | null => {
    const key = `${cwd}\0${ref}`;
    if (commitResolveCache.has(key)) return commitResolveCache.get(key)!;
    const resolved = resolveCommit(cwd, ref);
    commitResolveCache.set(key, resolved);
    return resolved;
  };

  // R250/N299: Pre-filter candidate records and batch-prime object verification ONCE across the entire query!
  const locationCandidateRecs: IndexedGuideRecord[] = [];
  for (const loaded of loadedRepos) {
    for (const rec of loaded.records) {
      const hasMatchingRefRepo =
        matchesTargetOwner(rec.codeRepo) ||
        rec.steps.some(s => s.refs.some(rf => matchesTargetOwner(rf.refRepo ?? rec.codeRepo)));
      if (!hasMatchingRefRepo) continue;
      if (options.symbol) {
        const hasSym = rec.steps.some(s =>
          s.refs.some(rf => rf.kind === 'text' && rf.symbol?.name === options.symbol),
        );
        if (!hasSym) continue;
      }
      locationCandidateRecs.push(rec);
    }
  }
  if (locationCandidateRecs.length > 0) {
    primeObjectChecks(locationCandidateRecs);
  }

  for (const rec of locationCandidateRecs) {
    const ownerCheck = verifyOwnerCheckout(rec);
    if (!ownerCheck.codeCwd) {
      // IDX-05: Never resolve location against storage checkout when code owner repo is unmapped!
      continue;
    }

    const isDedicatedStorage = rec.storageRepo !== rec.codeRepo;
    // R237: Candidate before revisions in preference order: try integrationParent first, then codeBase!
    const resolveBeforeCandidates = (targetCwd: string): string[] => {
      const rawRefs = isDedicatedStorage
        ? [rec.codeBase]
        : [rec.integrationParent, rec.codeBase];
      const out: string[] = [];
      for (const r of rawRefs) {
        if (!r) continue;
        const resolved = resolveCommitCached(targetCwd, r);
        if (resolved && !out.includes(resolved)) out.push(resolved);
      }
      return out;
    };

    for (const step of rec.steps) {
      for (const ref of step.refs) {
        // R239: Honor per-ref owning repository (`ref.refRepo ?? rec.codeRepo`) while keeping guide owner in `target.repo` (N099)!
        const refOwnerRepo = ref.refRepo ?? rec.codeRepo;
        if (!matchesTargetOwner(refOwnerRepo)) continue;

        // Cheap selector filters BEFORE any Git probe or commit resolution (N293)!
        if (ref.kind === 'file') {
          if (options.symbol || options.line !== undefined || !options.path) continue;
        } else {
          if (options.symbol && ref.symbol?.name !== options.symbol) continue;
        }

        const refCodeCwd = refOwnerRepo === rec.codeRepo ? ownerCheck.codeCwd : codeCwds.get(refOwnerRepo);
        if (!refCodeCwd) {
          if (refOwnerRepo !== rec.codeRepo) {
            historyIncomplete = true;
            const scope = `unmapped-owner:${refOwnerRepo}`;
            if (!skippedScopes.includes(scope)) skippedScopes.push(scope);
          }
          continue;
        }

        const { codeCommit, targetEntry, targetBytes, blame } = getRepoProbe(refCodeCwd);
        if (!codeCommit) continue;

        const codeRepoAttr = refOwnerRepo !== rec.codeRepo ? { codeRepo: refOwnerRepo } : {};

        const getGuideCodeCommit = (): string | null => {
          if (refOwnerRepo !== rec.codeRepo) {
            const explicitRev = ref.kind === 'text' ? ref.revision : (ref.afterRevision ?? ref.beforeRevision);
            return explicitRev ? resolveCommitCached(refCodeCwd, explicitRev) : null;
          }
          if (rec.codeHead) return resolveCommitCached(refCodeCwd, rec.codeHead);
          return !isDedicatedStorage ? rec.integrationCommit : null;
        };

        // IDX-10: File-event ref matching for `--path` queries (rename-only, mode, binary, deletion, etc.)
        // Strictly verifies BOTH object OID and mode in the owning code repository!
        if (ref.kind === 'file') {
          let matchesAfter = ref.afterPath === options.path;
          const matchesBefore = ref.beforePath === options.path;
          let guideCodeCommit: string | null | undefined;
          if (!matchesAfter && !matchesBefore && ref.afterPath) {
            guideCodeCommit = getGuideCodeCommit();
            const renameMap = guideCodeCommit ? getRenameMap(refCodeCwd, guideCodeCommit, codeCommit) : null;
            matchesAfter = renameMap?.oldToNew.get(ref.afterPath) === options.path;
          }
          if (!matchesAfter && !matchesBefore) continue;

          const isDeletion = Boolean(ref.beforePath && !ref.afterPath);
          const useBeforeSide = isDeletion || (!matchesAfter && matchesBefore);

          if (useBeforeSide && ref.beforePath) {
            const beforeCandidates = ref.beforeRevision
              ? [resolveCommitCached(refCodeCwd, ref.beforeRevision)].filter((x): x is string => Boolean(x))
              : resolveBeforeCandidates(refCodeCwd);
            let verified = false;
            let matchedBeforeRev: string | undefined = beforeCandidates[0];
            for (const candRev of beforeCandidates) {
              const beforeEntry = readTreeEntry(refCodeCwd, candRev, ref.beforePath);
              const objOk = !ref.beforeObject || beforeEntry?.oid === ref.beforeObject;
              const modeOk = !ref.beforeMode || beforeEntry?.mode === ref.beforeMode;
              if (beforeEntry && objOk && modeOk) {
                verified = true;
                matchedBeforeRev = candRev;
                break;
              }
            }
            pushHit({
              target: {
                ...baseLocFor(rec),
                ...codeRepoAttr,
                step: step.id,
                ref: ref.id,
                side: 'before',
                path: ref.beforePath,
                ...(matchedBeforeRev ? { codeRevision: matchedBeforeRev } : {}),
              },
              basis: 'location',
              resolution: verified
                ? (rec.ambiguousDuplicatePaths ? 'ambiguous' : 'verified')
                : 'stale',
              summary: step.title,
              ...(!verified
                ? {
                    reason: beforeCandidates.length === 0
                      ? 'Historical before revision is unavailable in the owning code repository.'
                      : 'Recorded before-side object ID or mode does not match the owning code repository.',
                  }
                : {}),
            });
          } else if (ref.afterPath) {
            const objOk = !ref.afterObject || targetEntry?.oid === ref.afterObject;
            const modeOk = !ref.afterMode || targetEntry?.mode === ref.afterMode;
            const verified = Boolean(targetEntry && objOk && modeOk);
            const fallbackRev = guideCodeCommit !== undefined ? guideCodeCommit : getGuideCodeCommit();
            pushHit({
              target: {
                ...baseLocFor(rec),
                ...codeRepoAttr,
                step: step.id,
                ref: ref.id,
                side: 'after',
                path: options.path!,
                codeRevision: verified ? codeCommit : (fallbackRev ?? codeCommit),
              },
              basis: 'location',
              resolution: verified
                ? (rec.ambiguousDuplicatePaths ? 'ambiguous' : 'verified')
                : 'stale',
              summary: step.title,
              ...(!verified
                ? {
                    reason: !targetEntry
                      ? `Path "${options.path}" is absent at queried revision ${codeCommit.slice(0, 7)}.`
                      : `Object ID or mode at "${options.path}" (${codeCommit.slice(0, 7)}) no longer matches the indexed file event.`,
                  }
                : {}),
            });
          }
          continue;
        }

        // Text ref matching (IDX-01, N115/R252, R254, R256!)
        // N115 (CRITICAL): Match ONLY when `ref.path === options.path`, OR `ref.path === blame.origPath` (true rename origin!),
        // OR `renameMap` bridges `ref.path <-> options.path` — NEVER `blame?.origPath === options.path` (which matched EVERY ref in EVERY file!)
        let queryPath = options.path ?? ref.path;
        let guideCodeCommit: string | null | undefined;
        if (options.path) {
          let pathMatched =
            ref.path === options.path ||
            (Boolean(blame?.origPath) && ref.path === blame!.origPath);
          if (!pathMatched) {
            guideCodeCommit = getGuideCodeCommit();
            if (guideCodeCommit && guideCodeCommit !== codeCommit) {
              const rm = getRenameMap(refCodeCwd, guideCodeCommit, codeCommit);
              if (rm.oldToNew.get(ref.path) === options.path || rm.newToOld.get(options.path) === ref.path) {
                pathMatched = true;
              }
            }
          }
          if (!pathMatched) continue;
        } else {
          guideCodeCommit = getGuideCodeCommit();
          if (guideCodeCommit && guideCodeCommit !== codeCommit) {
            const rm = getRenameMap(refCodeCwd, guideCodeCommit, codeCommit);
            const renamed = rm.oldToNew.get(ref.path);
            if (renamed) queryPath = renamed;
          }
        }

        // Resolve the specific target entry for queryPath in refCodeCwd at codeCommit
        const pathEntry = options.path ? targetEntry : readTreeEntry(refCodeCwd, codeCommit, queryPath);
        const pathBytes = options.path ? targetBytes : (pathEntry ? readBlobBytes(refCodeCwd, pathEntry.oid) : null);

        // R254: For `--line` queries on in-repo guides, discard candidates whose blamed line commit is strictly NEWER
        // than `rec.integrationCommit` (NOT `rec.codeHead`, which breaks squash merges S1/S6!), while NEVER discarding
        // exact blob matches (preserves reverts back to base blob S5)!
        if (
          options.line !== undefined &&
          blame &&
          !isDedicatedStorage &&
          refOwnerRepo === rec.codeRepo &&
          pathEntry?.oid !== ref.blob &&
          !isCommitAncestor(refCodeCwd, blame.commit, rec.integrationCommit)
        ) {
          continue;
        }

        if (ref.side === 'before') {
          // IDX-01 & R254: A `before` side represents code BEFORE the change!
          // It is ONLY `verified` at `codeCommit` via exact blob match or untouched hunk projection —
          // NEVER via fuzzy anchor relocation onto an unrelated duplicate line at HEAD!
          if (pathEntry && pathBytes) {
            const relocBefore = resolveTextSideInTarget(
              refCodeCwd,
              { path: ref.path, symbol: ref.symbol ?? null, blob: ref.blob, lines: ref.lines, anchor: ref.anchor },
              queryPath,
              pathEntry.oid,
              pathBytes,
            );
            const strictBeforeMatch =
              relocBefore.status === 'verified' &&
              Boolean(relocBefore.lines) &&
              (pathEntry.oid === ref.blob || relocBefore.method === 'hunk');
            if (strictBeforeMatch && relocBefore.lines) {
              if (options.line !== undefined && (options.line < relocBefore.lines[0] || options.line > relocBefore.lines[1])) {
                continue;
              }
              pushHit({
                target: {
                  ...baseLocFor(rec),
                  ...codeRepoAttr,
                  step: step.id,
                  ref: ref.id,
                  side: 'before',
                  path: queryPath,
                  lines: relocBefore.lines,
                  codeRevision: codeCommit,
                },
                basis: options.symbol ? 'symbol' : 'location',
                resolution: rec.ambiguousDuplicatePaths ? 'ambiguous' : 'verified',
                summary: step.title,
              });
            }
          } else if (options.line === undefined) {
            // File-level query for a deleted file: verify against `integrationParent` first, then `codeBase` (IDX-01, R237)
            const hasAfterPartner = step.refs.some(r => r.kind === 'text' && r.id === ref.id && r.side === 'after');
            if (!hasAfterPartner) {
              const beforeCandidates = ref.revision
                ? [resolveCommitCached(refCodeCwd, ref.revision)].filter((x): x is string => Boolean(x))
                : resolveBeforeCandidates(refCodeCwd);
              let resolution: IndexQueryHit['resolution'] = 'stale';
              let verifiedLines = ref.lines;
              let matchedBeforeRev: string | undefined = beforeCandidates[0];
              let reason: string | undefined;

              if (beforeCandidates.length === 0) {
                reason = 'Historical before revision is unavailable in the owning code repository.';
              } else {
                for (const candRev of beforeCandidates) {
                  const beforeEntry = readTreeEntry(refCodeCwd, candRev, ref.path);
                  const beforeBytes = beforeEntry ? readBlobBytes(refCodeCwd, beforeEntry.oid) : null;
                  if (!beforeEntry || !beforeBytes) {
                    reason = `Deleted file "${ref.path}" could not be verified at before revision ${candRev.slice(0, 7)}.`;
                    continue;
                  }
                  const relocDel = resolveTextSideInTarget(
                    refCodeCwd,
                    { path: ref.path, symbol: ref.symbol ?? null, blob: ref.blob, lines: ref.lines, anchor: ref.anchor },
                    ref.path,
                    beforeEntry.oid,
                    beforeBytes,
                  );
                  if (relocDel.status === 'verified' && relocDel.lines) {
                    resolution = rec.ambiguousDuplicatePaths ? 'ambiguous' : 'verified';
                    verifiedLines = relocDel.lines;
                    matchedBeforeRev = candRev;
                    reason = undefined;
                    break;
                  }
                  resolution = relocDel.status;
                  reason = relocDel.reason;
                }
              }
              pushHit({
                target: {
                  ...baseLocFor(rec),
                  ...codeRepoAttr,
                  step: step.id,
                  ref: ref.id,
                  side: 'before',
                  path: ref.path,
                  lines: verifiedLines,
                  ...(matchedBeforeRev ? { codeRevision: matchedBeforeRev } : {}),
                },
                basis: options.symbol ? 'symbol' : 'location',
                resolution,
                summary: step.title,
                ...(reason ? { reason } : {}),
              });
            }
          }
          continue;
        }

        // `after` side: MUST verify against the queried tree/blob at `codeCommit`! (IDX-01)
        if (!pathEntry || !pathBytes) {
          if (options.line === undefined) {
            const fallbackAfterRev = (guideCodeCommit !== undefined ? guideCodeCommit : getGuideCodeCommit()) ?? undefined;
            pushHit({
              target: {
                ...baseLocFor(rec),
                ...codeRepoAttr,
                step: step.id,
                ref: ref.id,
                side: 'after',
                path: ref.path,
                lines: ref.lines,
                ...(fallbackAfterRev ? { codeRevision: fallbackAfterRev } : {}),
              },
              basis: options.symbol ? 'symbol' : 'location',
              resolution: 'stale',
              summary: step.title,
              reason: `Path "${queryPath}" is absent at queried revision ${codeCommit.slice(0, 7)}.`,
            });
          }
          continue;
        }

        const reloc = resolveTextSideInTarget(
          refCodeCwd,
          { path: ref.path, symbol: ref.symbol ?? null, blob: ref.blob, lines: ref.lines, anchor: ref.anchor },
          queryPath,
          pathEntry.oid,
          pathBytes,
        );

        if (reloc.status === 'verified' && reloc.lines) {
          if (options.line !== undefined && (options.line < reloc.lines[0] || options.line > reloc.lines[1])) {
            continue;
          }
          pushHit({
            target: {
              ...baseLocFor(rec),
              ...codeRepoAttr,
              step: step.id,
              ref: ref.id,
              side: 'after',
              path: queryPath,
              lines: reloc.lines,
              codeRevision: codeCommit,
            },
            basis: options.symbol ? 'symbol' : 'location',
            resolution: rec.ambiguousDuplicatePaths ? 'ambiguous' : 'verified',
            summary: step.title,
          });
        } else if (reloc.status === 'ambiguous') {
          // R256 & 04-decisiones.md:286: Filter `--line` against `candidateRanges` AND expose all `candidateRanges` on the hit!
          const candidateRanges: Array<[number, number]> = reloc.candidateRanges?.length
            ? reloc.candidateRanges
            : reloc.projectedRange
              ? [reloc.projectedRange]
              : [];
          let matchedRange: [number, number] | undefined;
          if (options.line !== undefined) {
            matchedRange = candidateRanges.find(([a, b]) => options.line! >= a && options.line! <= b);
            if (!matchedRange) continue;
          } else {
            matchedRange = reloc.projectedRange ?? candidateRanges[0];
          }
          pushHit({
            target: {
              ...baseLocFor(rec),
              ...codeRepoAttr,
              step: step.id,
              ref: ref.id,
              side: 'after',
              path: queryPath,
              lines: matchedRange ?? ref.lines,
              codeRevision: codeCommit,
            },
            basis: options.symbol ? 'symbol' : 'location',
            resolution: 'ambiguous',
            summary: step.title,
            reason: reloc.reason,
            ...(candidateRanges.length > 0 ? { candidateRanges } : {}),
          });
        } else if (options.line === undefined) {
          // File-only or symbol-only query: NEVER lie and report `verified` when relocation returned stale/unavailable!
          const fallbackAfterRev = (guideCodeCommit !== undefined ? guideCodeCommit : getGuideCodeCommit()) ?? undefined;
          pushHit({
            target: {
              ...baseLocFor(rec),
              ...codeRepoAttr,
              step: step.id,
              ref: ref.id,
              side: 'after',
              path: ref.path,
              lines: ref.lines,
              ...(fallbackAfterRev ? { codeRevision: fallbackAfterRev } : {}),
            },
            basis: options.symbol ? 'symbol' : 'location',
            resolution: reloc.status,
            summary: step.title,
            reason: reloc.reason,
          });
        }
      }
    }
  }

  return { matches, historyIncomplete, indexedTips, skippedScopes, diagnostics };
}
