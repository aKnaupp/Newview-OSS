import { isAbsolute, relative, sep } from 'node:path';
import type { GuideDoc } from '@newview/core';
import { canonicalizeFsPath, type CrossRepoFlowGroup } from '@newview/git';
import type {
  WalkthroughMapEdge,
  WalkthroughMapGraph,
  WalkthroughMapNode,
} from './protocol.js';
import type { ReviewSessionState } from './sessionState.js';

const REPO_PALETTE = ['#3b82f6', '#10b981', '#f59e0b', '#a855f7', '#ec4899', '#06b6d4'];

/**
 * Checks whether `dir` is equal to or strictly contained within at least one canonical root in `roots`.
 */
export function isDirWithinRoots(dir: string, roots?: string[]): boolean {
  if (!roots || roots.length === 0) return false;
  const canonDir = canonicalizeFsPath(dir);
  for (const root of roots) {
    if (!root) continue;
    const canonRoot = canonicalizeFsPath(root);
    if (canonDir === canonRoot) return true;
    const rel = relative(canonRoot, canonDir);
    if (
      rel !== '' &&
      rel !== '..' &&
      !rel.startsWith(`..${sep}`) &&
      !rel.startsWith('../') &&
      !rel.startsWith('..\\') &&
      !isAbsolute(rel)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Linear O(startLine) scan checking whether 1-based line `startLine` opens inside an unclosed
 * CommonMark/GFM fenced code block (triple backticks or triple tildes) earlier in the file.
 */
export function isLineInsideMarkdownFence(allLines: string[], startLineOneBased: number): boolean {
  if (startLineOneBased <= 1 || allLines.length === 0) return false;
  const limit = Math.min(allLines.length, startLineOneBased - 1);
  let openFenceChar: '`' | '~' | null = null;
  let openFenceLen = 0;
  for (let i = 0; i < limit; i++) {
    const raw = allLines[i].replace(/\r?\n$/, '');
    let spaces = 0;
    while (spaces < raw.length && spaces < 4 && raw[spaces] === ' ') spaces++;
    if (spaces >= 4) continue;
    const rest = raw.slice(spaces);
    if (!openFenceChar) {
      const ch = rest[0];
      if (ch === '`' || ch === '~') {
        let len = 0;
        while (len < rest.length && rest[len] === ch) len++;
        if (len >= 3) {
          const info = rest.slice(len);
          if (ch === '`' && info.includes('`')) continue;
          openFenceChar = ch;
          openFenceLen = len;
        }
      }
    } else if (rest[0] === openFenceChar) {
      let len = 0;
      while (len < rest.length && rest[len] === openFenceChar) len++;
      if (len >= openFenceLen && rest.slice(len).trim() === '') {
        openFenceChar = null;
        openFenceLen = 0;
      }
    }
  }
  return openFenceChar !== null;
}

export function colorForRepo(alias: string, orderedRepos: string[]): string {
  const idx = orderedRepos.indexOf(alias);
  return REPO_PALETTE[(idx >= 0 ? idx : 0) % REPO_PALETTE.length];
}

function guideKeyOf(repo: string, guideId: string): string {
  return `${repo}\0${guideId}`;
}

export interface FlowOccurrenceGroup {
  id: string;
  title: string;
  stepIds: string[];
  isComposed: boolean;
}

/**
 * Resolves single-guide entry and flow occurrences cleanly, expanding local `flow.sequence` references
 * while preserving independent flow boundaries and exposing `allLocalFlows` so links targeting sequence
 * member flows resolve accurately (NV3-06, NV3-10).
 */
export function resolveGuideOccurrences(guide: GuideDoc): {
  orderedFlows: FlowOccurrenceGroup[];
  allLocalFlows: FlowOccurrenceGroup[];
  entryFlowId: string;
  entryStepId: string | undefined;
  uniqueReachableSteps: string[];
} {
  const stepMap = new Map(guide.steps.map(s => [s.id, s]));
  const flowMap = new Map((guide.flows ?? []).map(f => [f.id, f]));

  const localStepId = (t: string | { repo: string; guide: string; step: string }): string | null => {
    if (typeof t === 'string') return stepMap.has(t) ? t : null;
    if (t.repo === guide.repo && t.guide === guide.id && stepMap.has(t.step)) return t.step;
    return null;
  };

  const localFlowId = (t: string | { repo: string; guide: string; flow: string }): string | null => {
    if (typeof t === 'string') return flowMap.has(t) ? t : null;
    if (t.repo === guide.repo && t.guide === guide.id && flowMap.has(t.flow)) return t.flow;
    return null;
  };

  const expandFlowSteps = (flowId: string, seen = new Set<string>()): string[] => {
    if (seen.has(flowId)) return [];
    seen.add(flowId);
    const flow = flowMap.get(flowId);
    if (!flow) return [];
    if (flow.sequence) {
      const out: string[] = [];
      for (const member of flow.sequence) {
        const subId = localFlowId(member);
        if (subId) {
          out.push(...expandFlowSteps(subId, new Set(seen)));
        }
      }
      return out;
    }
    return (flow.steps ?? [])
      .map(localStepId)
      .filter((id): id is string => Boolean(id));
  };

  const orderedFlows: FlowOccurrenceGroup[] = [];
  const allLocalFlows: FlowOccurrenceGroup[] = [];
  if (guide.flows?.length) {
    const composedMemberFlows = new Set<string>();
    for (const f of guide.flows) {
      if (f.sequence) {
        for (const m of f.sequence) {
          const sub = localFlowId(m);
          if (sub) composedMemberFlows.add(sub);
        }
      }
    }

    for (const f of guide.flows) {
      const group: FlowOccurrenceGroup = {
        id: f.id,
        title: f.title,
        stepIds: expandFlowSteps(f.id),
        isComposed: Boolean(f.sequence),
      };
      allLocalFlows.push(group);
      if (f.sequence || !composedMemberFlows.has(f.id)) {
        orderedFlows.push(group);
      }
    }
    if (orderedFlows.length === 0) {
      orderedFlows.push(...allLocalFlows);
    }
  } else {
    const def: FlowOccurrenceGroup = {
      id: 'default',
      title: guide.title,
      stepIds: guide.steps.map(s => s.id),
      isComposed: false,
    };
    orderedFlows.push(def);
    allLocalFlows.push(def);
  }

  let entryFlowId = orderedFlows[0]?.id ?? 'default';
  let entryStepId = orderedFlows[0]?.stepIds[0] ?? guide.steps[0]?.id;

  if (guide.entry) {
    if (typeof guide.entry === 'object' && 'flow' in guide.entry) {
      const targetFlow = localFlowId(guide.entry);
      if (targetFlow) {
        const matchGroup =
          orderedFlows.find(g => g.id === targetFlow) ?? allLocalFlows.find(g => g.id === targetFlow);
        if (matchGroup) {
          entryFlowId = matchGroup.id;
          entryStepId = matchGroup.stepIds[0];
        }
      }
    } else {
      const targetStep = localStepId(guide.entry as string | { repo: string; guide: string; step: string });
      if (targetStep) {
        entryStepId = targetStep;
        const containingFlow =
          orderedFlows.find(g => g.stepIds[0] === targetStep) ??
          orderedFlows.find(g => g.stepIds.includes(targetStep));
        if (containingFlow) {
          entryFlowId = containingFlow.id;
        }
      }
    }
  }

  const uniqueSet = new Set<string>();
  const uniqueReachableSteps: string[] = [];
  for (const flow of orderedFlows) {
    for (const sid of flow.stepIds) {
      if (!uniqueSet.has(sid)) {
        uniqueSet.add(sid);
        uniqueReachableSteps.push(sid);
      }
    }
  }
  if (entryStepId && !uniqueSet.has(entryStepId)) {
    uniqueSet.add(entryStepId);
    uniqueReachableSteps.unshift(entryStepId);
  }

  return { orderedFlows, allLocalFlows, entryFlowId, entryStepId, uniqueReachableSteps };
}

/**
 * Deterministic spine-and-lane Walkthrough Map layout derived from the exact same cross-repo
 * flow/step/branch graph as the sidebar:
 * - Preserves per-occurrence identity (`occurrenceIndex`) so repeated steps in composed sequences
 *   disambiguate clicks and highlight accurately (NV3-06, Nav-8 Item #2).
 * - Respects explicit `next` (no bogus implicit spine edge), merges duplicate branch edge labels,
 *   keeps terminal outcome chips `viewed: false`, and counts ONLY `kind === 'test'` evidence (NV3-11).
 */
export function buildWalkthroughMapGraph(
  guide: GuideDoc,
  session: ReviewSessionState,
  fingerprints: Map<string, string>,
  activeStepId: string | undefined,
  activeFlowId?: string,
  activeOccurrenceIndex?: number,
  crossRepo?: {
    flows: CrossRepoFlowGroup[];
    guidesByKey: Map<string, GuideDoc>;
    fingerprintsByGuide: Map<string, Map<string, string>>;
    activeRepo?: string;
    activeGuide?: string;
    isInitialPhase?: boolean;
  },
): WalkthroughMapGraph {
  const nodes: WalkthroughMapNode[] = [];
  const edges: WalkthroughMapEdge[] = [];
  const flowNodesByFlow = new Map<string, WalkthroughMapNode[]>();
  const firstNodeByTuple = new Map<string, WalkthroughMapNode>();
  const flowSummaries: WalkthroughMapGraph['flows'] = [];

  const getGuideFor = (repo: string, gId: string): GuideDoc | undefined =>
    crossRepo?.guidesByKey.get(guideKeyOf(repo, gId)) ??
    (repo === guide.repo && gId === guide.id ? guide : undefined);

  const getFpFor = (repo: string, gId: string, stepId: string): string | null => {
    const map =
      crossRepo?.fingerprintsByGuide.get(guideKeyOf(repo, gId)) ??
      (repo === guide.repo && gId === guide.id ? fingerprints : undefined);
    if (!map) return crossRepo?.isInitialPhase ? null : '';
    const val = map.get(stepId);
    if (val === undefined) return crossRepo?.isInitialPhase ? null : '';
    return val;
  };

  const flowsToRender: Array<{
    id: string;
    title: string;
    steps: Array<{ repo: string; guide: string; stepId: string; isExternal: boolean }>;
  }> = crossRepo
    ? crossRepo.flows.map(f => ({
        id: f.id,
        title: f.title,
        steps: f.steps.map(s => ({
          repo: s.repo,
          guide: s.guide,
          stepId: s.stepId,
          isExternal: s.isExternal,
        })),
      }))
    : resolveGuideOccurrences(guide).orderedFlows.map(f => ({
        id: f.id,
        title: f.title,
        steps: f.stepIds.map(sid => ({
          repo: guide.repo,
          guide: guide.id,
          stepId: sid,
          isExternal: false,
        })),
      }));

  let row = 0;
  let maxLane = 0;

  for (const flow of flowsToRender) {
    let prevNodeId: string | null = null;
    let flowViewed = 0;
    let stepNum = 0;
    const seenInFlow = new Map<string, number>();
    const flowNodes: WalkthroughMapNode[] = [];
    flowNodesByFlow.set(flow.id, flowNodes);

    for (let occIdx = 0; occIdx < flow.steps.length; occIdx++) {
      const occ = flow.steps[occIdx];
      const ownerGuide = getGuideFor(occ.repo, occ.guide);
      const step = ownerGuide?.steps.find(s => s.id === occ.stepId);
      if (!ownerGuide || !step) continue;

      stepNum++;
      const fp = getFpFor(occ.repo, occ.guide, step.id);
      const st = session.getStepStatus(occ.repo, occ.guide, step.id, fp);
      if (st.viewed) flowViewed++;

      const tupleKey = `${occ.repo}\0${occ.guide}\0${step.id}`;
      const seenCount = seenInFlow.get(tupleKey) ?? 0;
      seenInFlow.set(tupleKey, seenCount + 1);

      const isPrimaryGuide = occ.repo === guide.repo && occ.guide === guide.id;
      const baseId = isPrimaryGuide ? `${flow.id}:${step.id}` : `${flow.id}:${occ.repo}:${occ.guide}:${step.id}`;
      const nodeId = seenCount === 0 ? baseId : `${baseId}#${occIdx}`;

      const refCount = step.refs
        ? step.refs.length
        : (step.content ?? []).filter(c => 'ref' in c).length;
      const evMap = new Map((ownerGuide.evidence ?? []).map(e => [e.id, e]));
      const testCount = (step.evidence ?? []).filter(id => evMap.get(id)?.kind === 'test').length;

      const matchesActive =
        step.id === activeStepId &&
        (!activeFlowId || flow.id === activeFlowId) &&
        (activeOccurrenceIndex === undefined || occIdx === activeOccurrenceIndex) &&
        (!crossRepo?.activeRepo || occ.repo === crossRepo.activeRepo) &&
        (!crossRepo?.activeGuide || occ.guide === crossRepo.activeGuide);

      const node: WalkthroughMapNode = {
        id: nodeId,
        stepId: step.id,
        repo: occ.repo,
        guide: occ.guide,
        title: step.title,
        lane: 0,
        row: row++,
        stepNumber: stepNum,
        occurrenceIndex: occIdx,
        fileCount: refCount,
        testCount,
        hasBranch: Boolean(step.branch),
        isTerminal: Boolean(step.outcome),
        isExternal: occ.isExternal,
        viewed: st.viewed,
        updated: st.updated,
        isCurrent: matchesActive,
        flowId: flow.id,
      };
      nodes.push(node);
      flowNodes.push(node);
      if (!firstNodeByTuple.has(tupleKey)) {
        firstNodeByTuple.set(tupleKey, node);
      }

      if (prevNodeId) {
        const prevNode = flowNodes.find(n => n.id === prevNodeId);
        const prevGuide = prevNode ? getGuideFor(prevNode.repo, prevNode.guide) : undefined;
        const prevDocStep = prevGuide?.steps.find(s => s.id === prevNode?.stepId);
        // NV3-11: Do NOT emit an implicit linear spine edge when prev step has explicit `next`, `branch`, or `outcome`!
        if (!prevDocStep?.branch && !prevDocStep?.outcome && !prevDocStep?.next) {
          edges.push({ from: prevNodeId, to: node.id, kind: 'spine' });
        }
      }
      prevNodeId = node.id;

      if (step.branch) {
        let nextOutcomeLane = 1;
        step.branch.choices.forEach(choice => {
          if (choice.outcome) {
            const lane = nextOutcomeLane++;
            if (lane > maxLane) maxLane = lane;
            const termId = `${node.id}:outcome:${choice.id}`;
            nodes.push({
              id: termId,
              stepId: step.id,
              repo: occ.repo,
              guide: occ.guide,
              title: choice.outcome,
              lane,
              row: node.row,
              stepNumber: stepNum,
              occurrenceIndex: occIdx,
              fileCount: 0,
              testCount: 0,
              hasBranch: false,
              isTerminal: true,
              isOutcomeNode: true,
              isExternal: occ.isExternal,
              viewed: false,
              updated: false,
              isCurrent: false,
              flowId: flow.id,
            });
            edges.push({ from: node.id, to: termId, label: choice.when, kind: 'branch' });
          }
        });
      }
    }

    flowSummaries.push({
      id: flow.id,
      title: flow.title,
      stepCount: stepNum,
      viewedCount: flowViewed,
    });
  }

  // Wire explicit `next` & `branch.to` edges within each flow (merging duplicate labels on shared destinations!)
  const allGuides = crossRepo ? [...crossRepo.guidesByKey.values()] : [guide];
  const branchTargets = new Set<string>();
  for (const g of allGuides) {
    for (const step of g.steps) {
      if (step.branch) {
        for (const ch of step.branch.choices) {
          if (ch.to) {
            const tRepo = typeof ch.to === 'object' ? ch.to.repo : g.repo;
            const tGuide = typeof ch.to === 'object' ? ch.to.guide : g.id;
            const tStep = typeof ch.to === 'object' ? ch.to.step : ch.to;
            branchTargets.add(`${tRepo}\0${tGuide}\0${tStep}`);
          }
        }
      }
    }
  }

  const pushOrMergeBranchEdge = (fromId: string, toId: string, label: string) => {
    const existing = edges.find(e => e.from === fromId && e.to === toId && e.kind === 'branch');
    if (existing) {
      if (label && (!existing.label || !existing.label.split(' / ').includes(label))) {
        existing.label = existing.label ? `${existing.label} / ${label}` : label;
      }
    } else {
      edges.push({ from: fromId, to: toId, label, kind: 'branch' });
    }
  };

  for (const flow of flowsToRender) {
    const flowNodes = flowNodesByFlow.get(flow.id) ?? [];
    const resolveTargetInFlow = (
      tRepo: string,
      tGuide: string,
      tStep: string,
      afterOccIdx: number,
    ): WalkthroughMapNode | undefined => {
      return (
        flowNodes.find(
          n => n.repo === tRepo && n.guide === tGuide && n.stepId === tStep && n.occurrenceIndex > afterOccIdx,
        ) ??
        flowNodes.find(n => n.repo === tRepo && n.guide === tGuide && n.stepId === tStep) ??
        firstNodeByTuple.get(`${tRepo}\0${tGuide}\0${tStep}`)
      );
    };

    for (const fromNode of flowNodes) {
      const ownerGuide = getGuideFor(fromNode.repo, fromNode.guide);
      const step = ownerGuide?.steps.find(s => s.id === fromNode.stepId);
      if (!ownerGuide || !step) continue;

      const fromKey = `${ownerGuide.repo}\0${ownerGuide.id}\0${step.id}`;
      if (step.next) {
        const tRepo = typeof step.next === 'object' ? step.next.repo : ownerGuide.repo;
        const tGuide = typeof step.next === 'object' ? step.next.guide : ownerGuide.id;
        const tStep = typeof step.next === 'object' ? step.next.step : step.next;
        const toNode = resolveTargetInFlow(tRepo, tGuide, tStep, fromNode.occurrenceIndex);
        if (toNode && !edges.some(e => e.from === fromNode.id && e.to === toNode.id)) {
          const isRejoin = fromNode.lane > 0 || (branchTargets.has(fromKey) && toNode.lane === 0);
          edges.push({ from: fromNode.id, to: toNode.id, kind: isRejoin ? 'rejoin' : 'spine' });
        }
      }

      if (step.branch) {
        let branchLane = 1;
        step.branch.choices.forEach((choice, idx) => {
          if (!choice.to) return;
          const tRepo = typeof choice.to === 'object' ? choice.to.repo : ownerGuide.repo;
          const tGuide = typeof choice.to === 'object' ? choice.to.guide : ownerGuide.id;
          const tStep = typeof choice.to === 'object' ? choice.to.step : choice.to;
          const toNode = resolveTargetInFlow(tRepo, tGuide, tStep, fromNode.occurrenceIndex);
          if (toNode) {
            if (idx > 0 && toNode.lane === 0) {
              toNode.lane = branchLane++;
              maxLane = Math.max(maxLane, toNode.lane);
            }
            pushOrMergeBranchEdge(fromNode.id, toNode.id, choice.when);
          }
        });
      }
    }
  }

  return { flows: flowSummaries, nodes, edges, laneCount: maxLane + 1 };
}
