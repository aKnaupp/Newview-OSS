import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  loadV1,
  resolveClonePath,
  type ConfigDoc,
} from '@newview/core';
import {
  resolveEffectiveProjectCatalog,
  resolveTargetBranchInfo,
  safeLoadClonesFile,
} from '@newview/git';
import {
  isVerifiedGitCheckout,
  queryIndex,
  type IndexQueryHit,
  type IndexQueryResult,
} from '@newview/index';

export interface FederatedRelatedDecisionsResult {
  query: IndexQueryResult;
  localAlias: string;
  projectId?: string;
  repos: Array<{ alias: string; cwd: string; headRef?: string }>;
  repoCwdsByAlias: Record<string, string>;
  missingGenerationAliases: string[];
  unmappedSiblings: string[];
  invalidSiblings: string[];
}

/**
 * R314 & D06 (B + C): Resolves each repository's authoritative integration branch tip
 * (remote/upstream preferred when ahead or diverged, falling back to that repo's own default branch)
 * instead of blindly indexing/querying unmerged feature-branch HEADs or stale fork refs.
 */
function resolveIntegrationIndexRef(cwd: string, preferredBaseBranch?: string): string {
  const target = resolveTargetBranchInfo(cwd, preferredBaseBranch);
  if (target) return target.ref;
  return 'HEAD';
}

/**
 * Strictly read-only federated related-decisions query across the workspace repository and all
 * verified mapped project participant Git checkouts (IDX-02, IDX-04, IDX-05, R314).
 */
export function queryFederatedRelatedDecisions(options: {
  workspaceRoot: string;
  relPath?: string;
  line?: number;
  symbol?: string;
  text?: string;
  tag?: string;
  guide?: string;
  baseBranch?: string;
  clonesPath?: string;
  cacheRoot?: string;
  atRef?: string;
}): FederatedRelatedDecisionsResult {
  const loadedClones = safeLoadClonesFile(options.clonesPath);
  const clones = loadedClones.clones;

  let localConfig: ConfigDoc | null = null;
  const cfgPath = join(options.workspaceRoot, '.newview/config.yaml');
  if (existsSync(cfgPath)) {
    try {
      localConfig = loadV1<ConfigDoc>('config', readFileSync(cfgPath));
    } catch {
      localConfig = null;
    }
  }
  const localAlias = localConfig?.repository.alias ?? 'default';
  const catalog = resolveEffectiveProjectCatalog(options.workspaceRoot, localConfig, clones);
  const projectId = catalog.projectId ?? localConfig?.project.id;

  const localIntegrationRef = resolveIntegrationIndexRef(options.workspaceRoot, options.baseBranch);
  const repos: Array<{ alias: string; cwd: string; headRef?: string }> = [
    { alias: localAlias, cwd: options.workspaceRoot, headRef: localIntegrationRef },
  ];
  const seen = new Set<string>([localAlias]);
  const repoCwdsByAlias: Record<string, string> = {};
  const codeCwdsByRepo: Record<string, string> = {};
  if (isVerifiedGitCheckout(options.workspaceRoot)) {
    repoCwdsByAlias[localAlias] = options.workspaceRoot;
    if ((localConfig?.repository.mode ?? 'code') === 'code') {
      codeCwdsByRepo[localAlias] = options.workspaceRoot;
    }
  }

  const candidateAliases = new Set<string>(Object.keys(catalog.repositories));
  if (clones && projectId && clones.projects?.[projectId]?.clones) {
    for (const a of Object.keys(clones.projects[projectId].clones)) candidateAliases.add(a);
  }
  if (clones?.clones) {
    for (const a of Object.keys(clones.clones)) candidateAliases.add(a);
  }

  const unmappedSiblings: string[] = [];
  const invalidSiblings: string[] = [];
  for (const sibAlias of [...candidateAliases].sort()) {
    if (seen.has(sibAlias)) continue;
    const mapped = resolveClonePath(clones, projectId, sibAlias);
    if (mapped && isVerifiedGitCheckout(mapped)) {
      seen.add(sibAlias);
      repos.push({
        alias: sibAlias,
        cwd: mapped,
        headRef: resolveIntegrationIndexRef(mapped, options.baseBranch),
      });
      repoCwdsByAlias[sibAlias] = mapped;
      let sibMode: 'code' | 'reviews' = 'code';
      const sibCfgPath = join(mapped, '.newview/config.yaml');
      if (existsSync(sibCfgPath)) {
        try {
          const sc = loadV1<ConfigDoc>('config', readFileSync(sibCfgPath));
          sibMode = sc.repository.mode ?? 'code';
        } catch {
          // ignore
        }
      }
      if (sibMode === 'code') {
        codeCwdsByRepo[sibAlias] = mapped;
      }
    } else if (mapped && existsSync(mapped)) {
      invalidSiblings.push(sibAlias);
    } else if (sibAlias in catalog.repositories) {
      unmappedSiblings.push(sibAlias);
    }
  }

  const query = queryIndex({
    repos,
    codeCwdsByRepo,
    projectId,
    cacheRoot: options.cacheRoot,
    targetRepo: options.relPath ? localAlias : undefined,
    atRef: options.atRef ?? 'HEAD',
    ...(options.symbol
      ? { symbol: options.symbol, ...(options.relPath ? { path: options.relPath } : {}) }
      : options.relPath
        ? { path: options.relPath, ...(options.line ? { line: options.line } : {}) }
        : options.text
          ? { text: options.text }
          : options.tag
            ? { tag: options.tag }
            : { guide: options.guide }),
    autoBuildIfMissing: false, // IDX-04: Never build synchronously on the caller thread!
  });

  const missingGenerationAliases = query.diagnostics
    .filter(d => d.code === 'index.generation-missing' || d.code === 'index.generation-stale')
    .map(d => d.message);

  return {
    query,
    localAlias,
    projectId,
    repos,
    repoCwdsByAlias,
    missingGenerationAliases,
    unmappedSiblings,
    invalidSiblings,
  };
}

export interface HistoricalHitNavigation {
  codeTarget?: {
    repo: string;
    cwd: string;
    revision: string;
    path: string;
    line: number;
    endLine: number;
  };
  guideTarget?: {
    storageRepo: string;
    cwd: string;
    revision: string;
    path: string;
    guideId: string;
    stepId?: string;
    decisionId?: string;
  };
  detailMarkdown: string;
}

/**
 * Resolves exact navigation targets (code file + revision + line, owning historical guide snapshot,
 * and side-by-side correction/supersession/revert Markdown with inline body/reason and PR links) (IDX-11).
 */
export function resolveHistoricalHitNavigation(
  hit: IndexQueryHit,
  repoCwdsByAlias: Record<string, string>,
): HistoricalHitNavigation {
  const codeCwd = repoCwdsByAlias[hit.target.repo];
  const codeTarget =
    codeCwd && hit.target.path && hit.target.codeRevision
      ? {
          repo: hit.target.repo,
          cwd: codeCwd,
          revision: hit.target.codeRevision,
          path: hit.target.path,
          line: hit.target.lines?.[0] ?? 1,
          endLine: hit.target.lines?.[1] ?? hit.target.lines?.[0] ?? 1,
        }
      : undefined;

  const storageAlias = hit.target.storageRepo ?? hit.target.repo;
  const guideCwd = repoCwdsByAlias[storageAlias];
  const guideTarget =
    guideCwd && hit.target.guidePath && (hit.target.guideRevision ?? hit.target.integration)
      ? {
          storageRepo: storageAlias,
          cwd: guideCwd,
          revision: hit.target.guideRevision ?? hit.target.integration!,
          path: hit.target.guidePath,
          guideId: hit.target.guide,
          ...(hit.target.step ? { stepId: hit.target.step } : {}),
          ...(hit.target.decision ? { decisionId: hit.target.decision } : {}),
        }
      : undefined;

  const lines: string[] = [
    `# Historical Decision: ${hit.target.repo}/${hit.target.guide}`,
    '',
    `- **Summary:** ${hit.summary}`,
    `- **Resolution:** \`${hit.resolution}\` (basis: \`${hit.basis}\`)`,
  ];
  if (hit.target.step) lines.push(`- **Step:** \`${hit.target.step}\``);
  if (hit.target.decision) lines.push(`- **Decision:** \`${hit.target.decision}\``);
  if (hit.target.path) {
    const range = hit.target.lines ? `:${hit.target.lines[0]}-${hit.target.lines[1]}` : '';
    lines.push(`- **Code Location:** \`${hit.target.path}${range}\` (${hit.target.side ?? 'after'})`);
  }
  if (hit.target.codeRevision) {
    lines.push(`- **Code Revision:** \`${hit.target.codeRevision}\``);
  }
  if (hit.target.integration) {
    const boundary = hit.target.boundaryKind
      ? ` (${hit.target.boundaryKind}, confidence: ${hit.target.boundaryConfidence ?? 'verified'})`
      : '';
    lines.push(`- **Integration:** \`${hit.target.integration}\`${boundary}`);
  }
  if (hit.target.prUrl) {
    lines.push(`- **Pull Request:** ${hit.target.prUrl}`);
  }
  if (hit.reason) {
    lines.push('', `> ${hit.reason}`);
  }

  if (hit.edges && hit.edges.length > 0) {
    lines.push('', '## Later Corrections, Supersessions & Reverts', '');
    for (const edge of hit.edges) {
      const heading =
        edge.kind === 'reverts'
          ? `Reverted by ${edge.source.repo}/${edge.source.guide}`
          : edge.kind === 'supersedes'
            ? `Superseded by ${edge.source.repo}/${edge.source.guide}`
            : `Corrected by ${edge.source.repo}/${edge.source.guide}`;
      const loc = edge.source.step
        ? ` (step \`${edge.source.step}\`)`
        : edge.source.decision
          ? ` (decision \`${edge.source.decision}\`)`
          : '';
      lines.push(`### ${heading}${loc}`);
      if (edge.summary) lines.push(`**${edge.summary}**`);
      if (edge.reason) lines.push('', edge.reason);
      if (edge.prUrl ?? edge.source.prUrl) {
        lines.push('', `PR: ${edge.prUrl ?? edge.source.prUrl}`);
      }
      if (edge.source.guidePath) {
        lines.push(`Guide: \`${edge.source.guidePath}\`${edge.source.guideRevision ? ` @ \`${edge.source.guideRevision.slice(0, 7)}\`` : ''}`);
      }
      lines.push('');
    }
  }

  return {
    codeTarget,
    guideTarget,
    detailMarkdown: lines.join('\n') + '\n',
  };
}
