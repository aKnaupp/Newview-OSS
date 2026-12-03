import { existsSync } from 'node:fs';
import { canonicalizeFsPath } from '@newview/git';
import {
  resolveConfinedPath,
  WorkerCancelledError,
  type NewviewWorkerClient,
} from '@newview/engine';
import type { HubDecisionsResult, WorkspaceRepoEntry } from './controllerTypes.js';
import type { PersistedProjectSpace } from './workspaceStore.js';

export async function executeDecisionsQueryAsync(params: {
  input: {
    text?: string;
    path?: string;
    symbol?: string;
    tag?: string;
    line?: number;
    repo?: string;
    repoPath?: string;
    allSpaces?: boolean;
    limit?: number;
  };
  allRepos: WorkspaceRepoEntry[];
  activeSpaceRepos: WorkspaceRepoEntry[];
  getSpaceForRepo: (repoPath: string) => PersistedProjectSpace | null;
  ensureRepoGuidesDiscovered: (repo: WorkspaceRepoEntry) => Promise<void>;
  workerClient: NewviewWorkerClient;
  baseBranch: string;
  clonesPath?: string;
  cacheRoot?: string;
}): Promise<HubDecisionsResult> {
  const { input } = params;
  const cleanText = input.text?.trim() || undefined;
  const cleanPath = input.path?.trim() || undefined;
  const cleanSymbol = input.symbol?.trim() || undefined;
  const cleanTag = input.tag?.trim() || undefined;
  const cleanLine =
    typeof input.line === 'number' && Number.isSafeInteger(input.line) && input.line >= 1
      ? input.line
      : undefined;

  if (cleanLine !== undefined && !cleanPath) {
    throw new RangeError('line filter requires path.');
  }
  if (cleanLine !== undefined && cleanSymbol) {
    throw new RangeError('Cannot combine symbol and line filters.');
  }
  const selectorModes = [
    Boolean(cleanPath || cleanSymbol),
    Boolean(cleanText),
    Boolean(cleanTag),
  ].filter(Boolean).length;
  if (selectorModes > 1) {
    throw new RangeError('Specify only one search mode at a time (text, file path/symbol, or tag).');
  }

  const scopeRepos = input.allSpaces ? params.allRepos : params.activeSpaceRepos;
  const targetRepos = input.repoPath
    ? scopeRepos.filter(r => r.path === canonicalizeFsPath(input.repoPath!) || r.path === input.repoPath)
    : input.repo
      ? scopeRepos.filter(r => r.alias === input.repo)
      : scopeRepos;
  if (targetRepos.length === 0) {
    return { items: [], total: 0, indexedRepos: 0, notice: 'No open repositories in this scope to search.' };
  }

  // Ensure inactive spaces have discovered local guides so cross-space jumps always resolve guidePath!
  for (const r of targetRepos) {
    if (r.guidesDirty) {
      await params.ensureRepoGuidesDiscovered(r);
    }
  }

  const openReposByCanon = new Map<string, WorkspaceRepoEntry>();
  for (const r of params.allRepos) {
    openReposByCanon.set(r.path, r);
  }

  let workerOut;
  try {
    const { result } = await params.workerClient.queryIndex(
      {
        repos: targetRepos.map(r => ({
          path: r.path,
          alias: r.alias,
          spaceName: params.getSpaceForRepo(r.path)?.name,
        })),
        ...(cleanText ? { text: cleanText } : {}),
        ...(cleanPath ? { path: cleanPath } : {}),
        ...(cleanSymbol ? { symbol: cleanSymbol } : {}),
        ...(cleanTag ? { tag: cleanTag } : {}),
        ...(cleanLine ? { line: cleanLine } : {}),
        baseBranch: params.baseBranch,
        clonesPath: params.clonesPath,
        cacheRoot: params.cacheRoot,
      },
      { cancelPrevious: true },
    );
    workerOut = result;
  } catch (err) {
    if (err instanceof WorkerCancelledError) {
      return { items: [], total: 0, indexedRepos: 0, cancelled: true };
    }
    throw err;
  }

  const indexedCanonicalSet = new Set<string>();
  const items: HubDecisionsResult['items'] = [];
  const seen = new Set<string>();
  const hasSelector = Boolean(cleanText || cleanPath || cleanSymbol || cleanTag);

  const parsePrNumberFromUrl = (url?: string): number | undefined => {
    if (!url) return undefined;
    const m = /\/(?:pull|merge_requests|pullrequest)\/(\d+)(?:$|[/?#])/i.exec(url);
    return m ? Number(m[1]) : undefined;
  };

  for (const repoRes of workerOut.repos) {
    for (const cp of repoRes.indexedCanonicalPaths) {
      indexedCanonicalSet.add(cp);
    }
    for (const hit of repoRes.matches) {
      const storageAlias = hit.target.storageRepo ?? hit.target.repo;
      const mappedCwd = repoRes.repoCwdsByAlias[storageAlias] ?? repoRes.repoCwdsByAlias[hit.target.repo];
      const mappedCanon = mappedCwd ? canonicalizeFsPath(mappedCwd) : undefined;
      // Strictly resolve guidePath & workspaceRoot ONLY against repos currently mounted in Hub (never silently mount unopen siblings!)
      const owningOpenRepo =
        (mappedCanon ? openReposByCanon.get(mappedCanon) : undefined) ??
        (storageAlias === repoRes.alias || hit.target.repo === repoRes.alias
          ? openReposByCanon.get(canonicalizeFsPath(repoRes.workspaceRoot))
          : undefined);

      let resolvedGuidePath: string | undefined;
      if (owningOpenRepo) {
        const localGuide = owningOpenRepo.guides.find(g => g.id === hit.target.guide);
        if (localGuide) {
          resolvedGuidePath = localGuide.path;
        } else if (hit.target.guidePath && !owningOpenRepo.isBare) {
          const confined = resolveConfinedPath(owningOpenRepo.path, hit.target.guidePath);
          if (confined && existsSync(confined)) {
            resolvedGuidePath = confined;
          }
        }
      }

      const hitKey = `${owningOpenRepo?.path ?? mappedCanon ?? repoRes.workspaceRoot}:${hit.target.repo}:${hit.target.guide}:${hit.target.decision ?? hit.target.step ?? hit.summary}`;
      if (seen.has(hitKey)) continue;
      seen.add(hitKey);

      const spaceName = owningOpenRepo ? params.getSpaceForRepo(owningOpenRepo.path)?.name : undefined;
      const prNumber = parsePrNumberFromUrl(hit.target.prUrl);

      items.push({
        id: hit.target.decision ?? hit.target.step ?? hitKey,
        repo: hit.target.repo,
        ...(owningOpenRepo ? { workspaceRoot: owningOpenRepo.path } : {}),
        ...(spaceName ? { spaceName } : {}),
        guideId: hit.target.guide,
        ...(resolvedGuidePath ? { guidePath: resolvedGuidePath } : {}),
        ...(hit.target.step ? { stepId: hit.target.step } : {}),
        ...(hit.target.path ? { path: hit.target.path } : {}),
        ...(hit.target.lines?.[0] ? { line: hit.target.lines[0] } : {}),
        title: hit.summary,
        reason: hit.reason ?? '',
        ...(prNumber ? { prNumber } : {}),
        ...(hit.target.prUrl ? { prUrl: hit.target.prUrl } : {}),
        basis: hit.basis,
        resolution: hit.resolution,
        ...(hit.edges?.length
          ? {
              edges: hit.edges.slice(0, 6).map(e => ({
                kind: e.kind,
                repo: e.target.repo,
                guide: e.target.guide,
                ...(e.summary ? { summary: e.summary } : {}),
              })),
            }
          : {}),
      });
    }
  }

  const indexedRepos = indexedCanonicalSet.size;
  const limit = Math.min(100, Math.max(1, input.limit ?? 50));
  const notice =
    indexedRepos === 0
      ? 'No local history index built yet. Click "Build / Refresh Index" to index repositories in this space.'
      : !hasSelector
        ? `History index ready (${indexedRepos} ${indexedRepos === 1 ? 'repository' : 'repositories'}). Enter a search term, file path, symbol, or tag.`
        : undefined;

  return {
    items: items.slice(0, limit),
    total: items.length,
    indexedRepos,
    ...(notice ? { notice } : {}),
  };
}
