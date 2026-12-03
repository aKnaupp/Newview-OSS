import { validateMergeQueueManifest, type MergeQueueManifest, type MergeQueueParticipant } from '@newview/core';
import type { GitHubHostConfig } from './auth.js';
import { createOctokitClient } from './pulls.js';

export interface MergeQueueEntryNode {
  position: number;
  baseCommit: { oid: string } | null;
  headCommit: { oid: string } | null;
  pullRequest: {
    number: number;
    baseRefOid: string;
    headRefOid: string;
  } | null;
}

export interface MergeQueueMemberAncestryCheck {
  number: number;
  syntheticBaseOid: string;
  syntheticHeadOid: string;
  prBaseOid: string;
  prHeadOid: string;
}

export interface DiscoverMergeQueueOptions {
  config: GitHubHostConfig;
  token: string;
  owner: string;
  repo: string;
  repoAlias: string;
  branch: string;
  eventBaseSha: string;
  eventHeadSha: string;
  resolveGuideIdForPr: (baseSha: string, headSha: string) => string;
  /**
   * Verifies that each member PR's `headRefOid` actually contributed to its synthetic `headCommit.oid`
   * in the local Git object graph (rejecting stale/advanced live PR heads so discovery retries!).
   */
  verifyPrInSyntheticCommit?: (check: MergeQueueMemberAncestryCheck) => boolean;
  maxSnapshotRetries?: number;
  maxSnapshotAttempts?: number;
  retryDelayMs?: number;
  fetchImpl?: typeof fetch;
}

const MERGE_QUEUE_QUERY = `
query NewviewMergeQueue($owner: String!, $repo: String!, $branch: String!, $after: String) {
  repository(owner: $owner, name: $repo) {
    mergeQueue(branch: $branch) {
      entries(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          position
          baseCommit { oid }
          headCommit { oid }
          pullRequest {
            number
            baseRefOid
            headRefOid
          }
        }
      }
    }
  }
}`;

/**
 * Pure builder validating & packaging merge-queue entries strictly along the verified
 * `baseCommit -> headCommit` synthetic ancestry chain from `eventBaseSha` to `eventHeadSha` (5-H3).
 * Refuses unrelated synthetic chains or disconnected snapshots.
 */
export function buildMergeQueueManifestFromEntries(options: {
  entries: MergeQueueEntryNode[];
  repoAlias: string;
  eventBaseSha?: string;
  eventHeadSha: string;
  resolveGuideIdForPr: (baseSha: string, headSha: string) => string;
  verifyPrInSyntheticCommit?: (check: MergeQueueMemberAncestryCheck) => boolean;
}): MergeQueueManifest {
  const sorted = [...options.entries].sort((a, b) => a.position - b.position);
  const terminal = sorted.find(e => e.headCommit?.oid === options.eventHeadSha);
  if (!terminal) {
    throw new Error(`Event merge-group head ${options.eventHeadSha} not found in merge queue entries.`);
  }

  // Index entries by their synthetic headCommit OID so we follow the TRUE ancestry chain backwards!
  const byHeadOid = new Map<string, MergeQueueEntryNode>();
  for (const node of sorted) {
    if (node.headCommit?.oid) {
      if (byHeadOid.has(node.headCommit.oid)) {
        throw new Error(`Duplicate merge queue entry for synthetic head ${node.headCommit.oid}.`);
      }
      byHeadOid.set(node.headCommit.oid, node);
    }
  }

  // Walk strictly from terminal back along `baseCommit.oid` -> previous `headCommit.oid` (5-H3)
  const chain: MergeQueueEntryNode[] = [];
  const visitedHeads = new Set<string>();
  let current: MergeQueueEntryNode | undefined = terminal;

  while (current) {
    const headOid = current.headCommit?.oid;
    if (!headOid || visitedHeads.has(headOid)) {
      throw new Error(`Cycle or missing headCommit in merge queue entry at position ${current.position}.`);
    }
    visitedHeads.add(headOid);
    chain.push(current);

    const baseOid = current.baseCommit?.oid;
    if (!baseOid) {
      throw new Error(`Merge queue entry at position ${current.position} lacks baseCommit metadata.`);
    }

    // Reached the exact event base SHA!
    if (options.eventBaseSha && baseOid === options.eventBaseSha) {
      break;
    }

    const predecessor = byHeadOid.get(baseOid);
    if (predecessor) {
      if (predecessor.position >= current.position) {
        throw new Error(
          `Inconsistent merge queue ordering: entry ${current.position} depends on later position ${predecessor.position}.`,
        );
      }
      current = predecessor;
      continue;
    }

    // No predecessor entry matches baseCommit.oid:
    // If eventBaseSha was supplied and we did NOT reach it, the synthetic chain is broken/mismatched!
    if (options.eventBaseSha) {
      throw new Error(
        `Merge queue synthetic ancestry for ${options.eventHeadSha} terminated at ${baseOid}, which does not match event base ${options.eventBaseSha}.`,
      );
    }
    // Without eventBaseSha, we may stop ONLY if we legitimately reached the earliest entry
    if (current.position !== sorted[0]?.position) {
      throw new Error(
        `Disconnected merge queue synthetic chain: entry at position ${current.position} (base ${baseOid}) does not connect to preceding queue entries.`,
      );
    }
    break;
  }

  chain.reverse();

  const participants: MergeQueueParticipant[] = [];
  for (const node of chain) {
    if (!node.pullRequest) {
      throw new Error(`Merge queue entry at position ${node.position} lacks pullRequest metadata.`);
    }
    const base = node.pullRequest.baseRefOid;
    const head = node.pullRequest.headRefOid;
    const syntheticBaseOid = node.baseCommit!.oid;
    const syntheticHeadOid = node.headCommit!.oid;
    if (
      options.verifyPrInSyntheticCommit &&
      !options.verifyPrInSyntheticCommit({
        number: node.pullRequest.number,
        syntheticBaseOid,
        syntheticHeadOid,
        prBaseOid: base,
        prHeadOid: head,
      })
    ) {
      throw new Error(
        `Merge queue PR #${node.pullRequest.number} live head ${head.slice(0, 7)} does not match observed Git ancestry of synthetic commit ${syntheticHeadOid.slice(0, 7)}.`,
      );
    }
    const guide = options.resolveGuideIdForPr(base, head);
    participants.push({
      repo: options.repoAlias,
      number: node.pullRequest.number,
      base,
      head,
      guide,
    });
  }

  return validateMergeQueueManifest({ participants });
}

/**
 * Discovers the active GitHub merge-queue manifest bound to `(eventBaseSha, eventHeadSha)`,
 * retrying inconsistent multi-page queue snapshots before failing (5-H3).
 */
export async function discoverMergeQueueManifest(
  options: DiscoverMergeQueueOptions,
): Promise<MergeQueueManifest> {
  const octokit = createOctokitClient(options.config, options.token, options.fetchImpl);
  const maxAttempts = Math.max(1, options.maxSnapshotRetries ?? options.maxSnapshotAttempts ?? 3);
  const baseRetryDelayMs = Math.max(0, options.retryDelayMs ?? 100);
  let lastError: Error | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const allNodes: MergeQueueEntryNode[] = [];
      let cursor: string | null = null;

      while (true) {
        const resp = (await octokit.graphql(MERGE_QUEUE_QUERY, {
          owner: options.owner,
          repo: options.repo,
          branch: options.branch,
          after: cursor,
        })) as {
          repository?: {
            mergeQueue?: {
              entries?: {
                pageInfo: { hasNextPage: boolean; endCursor: string | null };
                nodes: MergeQueueEntryNode[];
              };
            };
          };
        };

        const entries = resp.repository?.mergeQueue?.entries;
        if (!entries) {
          throw new Error(`Merge queue metadata unavailable for ${options.owner}/${options.repo}:${options.branch}.`);
        }
        allNodes.push(...entries.nodes);
        if (!entries.pageInfo.hasNextPage) break;
        cursor = entries.pageInfo.endCursor;
      }

      return buildMergeQueueManifestFromEntries({
        entries: allNodes,
        repoAlias: options.repoAlias,
        eventBaseSha: options.eventBaseSha,
        eventHeadSha: options.eventHeadSha,
        resolveGuideIdForPr: options.resolveGuideIdForPr,
        verifyPrInSyntheticCommit: options.verifyPrInSyntheticCommit,
      });
    } catch (err) {
      lastError = err as Error;
      if (attempt < maxAttempts) {
        await new Promise(r => setTimeout(r, baseRetryDelayMs * attempt));
      }
    }
  }

  throw lastError ?? new Error('Unable to discover consistent merge queue manifest.');
}
