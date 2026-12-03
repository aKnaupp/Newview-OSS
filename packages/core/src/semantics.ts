import { createHash } from 'node:crypto';
import type { DocumentKind, Flow, GuideDoc, GuideNamingConfig, SemanticFinding, Step } from './types.js';
import { NewviewError } from './schemas.js';
import { validateGuideNamingPattern } from './policy.js';

export const NAVIGATION_BUDGET = 50_000;
const BRANCH_BOUNDARY_WORK_BUDGET = 250_000;
export const MAX_SEMANTIC_DIAGNOSTICS = 100;
const MAX_CYCLE_DISPLAY_HOPS = 12;

export interface SemanticCollectionResult {
  findings: SemanticFinding[];
  truncated: boolean;
}

function escapePtr(segment: string | number): string {
  return String(segment).replace(/~/g, '~0').replace(/\//g, '~1');
}

function ptr(...segments: Array<string | number>): string {
  return segments.length === 0 ? '' : `/${segments.map(escapePtr).join('/')}`;
}

class SemanticCollector {
  readonly findings: SemanticFinding[] = [];
  truncated = false;
  private readonly seen = new Set<string>();

  add(code: string, message: string, pointer?: string): void {
    const sig = `${code}\0${pointer ?? ''}\0${message}`;
    if (this.seen.has(sig)) return;
    if (this.findings.length >= MAX_SEMANTIC_DIAGNOSTICS) {
      this.truncated = true;
      return;
    }
    this.seen.add(sig);
    this.findings.push(pointer !== undefined && pointer !== '' ? { code, message, pointer } : { code, message });
  }

  check(condition: unknown, path: string, message: string, pointer?: string, code = 'semantic.invalid'): boolean {
    if (condition) return true;
    this.add(code, `${path}: ${message}`, pointer);
    return false;
  }
}

function indexById<T extends { id: string }>(
  items: T[] = [],
  path: string,
  baseSegment: string,
  collector: SemanticCollector,
): { byId: Map<string, T>; indexById: Map<string, number> } {
  const byId = new Map<string, T>();
  const idxMap = new Map<string, number>();
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (byId.has(item.id)) {
      collector.check(false, path, `duplicate ID "${item.id}"`, ptr(baseSegment, i, 'id'));
      continue;
    }
    byId.set(item.id, item);
    idxMap.set(item.id, i);
  }
  return { byId, indexById: idxMap };
}

function checkUnique(
  keys: string[],
  path: string,
  collector: SemanticCollector,
  pointerForIndex?: (index: number) => string,
  fallbackPointer?: string,
): void {
  const seen = new Set<string>();
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (seen.has(key)) {
      collector.check(false, path, 'duplicate target', pointerForIndex ? pointerForIndex(i) : fallbackPointer);
    } else {
      seen.add(key);
    }
  }
}

export function qualifiedTarget(
  guide: GuideDoc,
  target: string | { repo: string; guide: string; [k: string]: string },
  kind: 'ref' | 'step' | 'flow',
): [string, string, string] {
  return typeof target === 'string'
    ? [guide.repo, guide.id, target]
    : [target.repo, target.guide, target[kind]];
}

function formatBoundedCycle(labels: string[]): string {
  if (labels.length <= MAX_CYCLE_DISPLAY_HOPS) {
    return `${labels.join(' -> ')} -> ${labels[0]}`;
  }
  const head = labels.slice(0, MAX_CYCLE_DISPLAY_HOPS);
  const omitted = labels.length - MAX_CYCLE_DISPLAY_HOPS;
  return `${head.join(' -> ')} -> ... (+${omitted} more) -> ${labels[0]}`;
}

function assertAcyclic<T>(
  entries: Iterable<T>,
  edges: (node: T) => Iterable<T>,
  label: string,
  collector: SemanticCollector,
  opts?: {
    formatNode?: (node: T) => string;
    pointerForNode?: (node: T) => string | undefined;
    code?: string;
  },
): boolean {
  const finished = new Set<T>();
  const active = new Set<T>();
  let acyclic = true;
  const fmt = opts?.formatNode ?? ((n: T) => String(n));
  const code = opts?.code ?? 'navigation.cycle';

  for (const entry of entries) {
    if (finished.has(entry)) continue;
    const stack: Array<{ node: T; iter?: Iterator<T> }> = [{ node: entry }];
    while (stack.length) {
      const frame = stack[stack.length - 1];
      if (!frame.iter) {
        active.add(frame.node);
        frame.iter = edges(frame.node)[Symbol.iterator]();
      }
      const next = frame.iter.next();
      if (next.done) {
        finished.add(frame.node);
        active.delete(frame.node);
        stack.pop();
      } else if (active.has(next.value)) {
        acyclic = false;
        const startIdx = stack.findIndex(item => item.node === next.value);
        const cycleSlice = startIdx >= 0 ? stack.slice(startIdx) : stack;
        const labels = cycleSlice.map(item => fmt(item.node));
        const pointer = opts?.pointerForNode?.(next.value);
        collector.add(code, `${label} cycle: ${formatBoundedCycle(labels)}`, pointer);
      } else if (!finished.has(next.value)) {
        stack.push({ node: next.value });
      }
    }
  }
  return acyclic;
}

class NavigationBudgetReachedError extends Error {
  constructor(message: string) {
    super(message);
  }
}

function collectNavigationErrors(guide: GuideDoc, collector: SemanticCollector): void {
  const local = (
    target: string | { repo: string; guide: string; [k: string]: string },
    key: 'step' | 'flow',
  ): string | undefined => {
    if (typeof target === 'string') return target;
    return target.repo === guide.repo && target.guide === guide.id ? target[key] : undefined;
  };

  const steps = new Map<string, Step>(guide.steps.map(step => [step.id, step]));
  const stepIndexById = new Map<string, number>();
  guide.steps.forEach((step, idx) => {
    if (!stepIndexById.has(step.id)) stepIndexById.set(step.id, idx);
  });

  const flows = new Map<string, Flow>((guide.flows ?? []).map(flow => [flow.id, flow]));
  const flowIndexById = new Map<string, number>();
  (guide.flows ?? []).forEach((flow, idx) => {
    if (!flowIndexById.has(flow.id)) flowIndexById.set(flow.id, idx);
  });
  if (!flows.size) {
    flows.set('', { id: '', title: '', steps: [...steps.keys()] });
  }

  const members = (id: string): string[] =>
    (flows.get(id)?.sequence ?? [])
      .map(link => local(link, 'flow'))
      .filter((v): v is string => v !== undefined);

  const flowsAcyclic = assertAcyclic(flows.keys(), members, 'flow sequence', collector, {
    formatNode: id => (id ? `flow "${id}"` : 'implicit flow'),
    pointerForNode: id => (flowIndexById.has(id) ? ptr('flows', flowIndexById.get(id)!, 'sequence') : '/flows'),
  });
  if (!flowsAcyclic) return;

  try {
    // Always enforce NAVIGATION_BUDGET on flattened flow compositions before the next/branch gate (R075).
    // Computed in O(|flows| + |sequence edges|) using iterative post-order memoization on the verified DAG.
    const flattenedFlowSize = new Map<string, number>();
    let totalFlattenedOccurrences = 0;
    for (const rootId of flows.keys()) {
      if (!flattenedFlowSize.has(rootId)) {
        const stack: Array<{ id: string; expanded: boolean }> = [{ id: rootId, expanded: false }];
        while (stack.length) {
          const frame = stack[stack.length - 1];
          if (flattenedFlowSize.has(frame.id)) {
            stack.pop();
            continue;
          }
          const flow = flows.get(frame.id);
          if (!flow) {
            flattenedFlowSize.set(frame.id, 1);
            stack.pop();
            continue;
          }
          if (!flow.sequence) {
            const size = 1 + (flow.steps?.length ?? 0);
            if (size > NAVIGATION_BUDGET) {
              throw new NavigationBudgetReachedError('Navigation conformance check inconclusive: budget reached');
            }
            flattenedFlowSize.set(frame.id, size);
            stack.pop();
            continue;
          }
          if (!frame.expanded) {
            frame.expanded = true;
            for (const member of flow.sequence) {
              const localId = local(member, 'flow');
              if (localId !== undefined && !flattenedFlowSize.has(localId)) {
                stack.push({ id: localId, expanded: false });
              }
            }
            continue;
          }
          let size = 1;
          for (const member of flow.sequence) {
            const localId = local(member, 'flow');
            size += localId === undefined ? 1 : (flattenedFlowSize.get(localId) ?? 1);
            if (size > NAVIGATION_BUDGET) {
              throw new NavigationBudgetReachedError('Navigation conformance check inconclusive: budget reached');
            }
          }
          flattenedFlowSize.set(frame.id, size);
          stack.pop();
        }
      }
      totalFlattenedOccurrences += flattenedFlowSize.get(rootId) ?? 0;
      if (totalFlattenedOccurrences > NAVIGATION_BUDGET) {
        throw new NavigationBudgetReachedError('Navigation conformance check inconclusive: budget reached');
      }
    }

    const owners = new Map<string, string[]>();
    for (const flow of flows.values()) {
      for (const item of flow.steps ?? []) {
        const id = local(item, 'step');
        if (id === undefined) continue;
        if (!owners.has(id)) owners.set(id, []);
        owners.get(id)!.push(flow.id);
      }
    }

    interface Route {
      states: Array<string | undefined>;
      byStep: Map<string, string[]>;
      hasUnresolvedFlow: boolean;
    }
    interface StatePos {
      route: Route;
      index: number;
      inMember: Map<string, string>;
      step: string;
    }

    const routes = new Map<string, Route>();
    const positions = new Map<string, StatePos>();
    let count = 0;

    function countOccurrence(): void {
      if (++count <= NAVIGATION_BUDGET) return;
      throw new NavigationBudgetReachedError('Navigation conformance check inconclusive: budget reached');
    }

    function routeFor(id: string): Route {
      const existing = routes.get(id);
      if (existing) return existing;
      const pending: Array<string | undefined> = [id];
      const route: Route = { states: [], byStep: new Map(), hasUnresolvedFlow: false };
      while (pending.length) {
        const leaf = pending.pop();
        countOccurrence();
        if (leaf === undefined) {
          route.hasUnresolvedFlow = true;
          route.states.push(undefined);
          continue;
        }
        const flow = flows.get(leaf);
        if (!flow) continue;
        if (flow.sequence) {
          for (let i = flow.sequence.length - 1; i >= 0; --i) {
            pending.push(local(flow.sequence[i], 'flow'));
          }
          continue;
        }
        const inMember = new Map<string, string>();
        for (const target of flow.steps ?? []) {
          countOccurrence();
          const step = local(target, 'step');
          const index = route.states.length;
          if (step === undefined || !steps.has(step)) {
            route.states.push(undefined);
            continue;
          }
          const key = JSON.stringify([id, index, step]);
          positions.set(key, { route, index, inMember, step });
          route.states.push(key);
          inMember.set(step, key);
          if (!route.byStep.has(step)) route.byStep.set(step, []);
          route.byStep.get(step)!.push(key);
        }
      }
      routes.set(id, route);
      return route;
    }

    const formatStateKey = (k: string): string => {
      try {
        const [flowId, , stepId] = JSON.parse(k) as [string, number, string];
        return flowId ? `flow "${flowId}" / step "${stepId}"` : `step "${stepId}"`;
      } catch {
        return k;
      }
    };

    const pointerForStepId = (stepId: string, subField?: string): string => {
      const idx = stepIndexById.get(stepId);
      if (idx === undefined) return '/steps';
      return subField ? ptr('steps', idx, subField) : ptr('steps', idx);
    };

    if ([...steps.values()].some(step => step.next || step.branch?.choices.some(choice => choice.to))) {
      for (const id of flows.keys()) routeFor(id);

      const destination = (
        state: StatePos,
        target: string | { repo: string; guide: string; step: string },
        subField?: string,
      ): string | undefined => {
        const step = local(target, 'step');
        if (step === undefined || !steps.has(step)) return undefined;
        if (state.inMember.has(step)) return state.inMember.get(step);
        const inRoute = state.route.byStep.get(step) ?? [];
        if (inRoute.length > 1) {
          collector.add(
            'navigation.ambiguous',
            `Ambiguous destination flow for ${step}`,
            pointerForStepId(state.step, subField),
          );
          return undefined;
        }
        if (state.route.hasUnresolvedFlow) return undefined;
        if (inRoute.length) return inRoute[0];
        const direct = owners.get(step) ?? [];
        if (direct.length !== 1) {
          collector.add(
            'navigation.ambiguous',
            `Missing or ambiguous destination flow for ${step}`,
            pointerForStepId(state.step, subField),
          );
          return undefined;
        }
        return routeFor(direct[0]).byStep.get(step)?.[0];
      };

      const forwardAdj = new Map<string, string[]>();
      const forward = (key: string): string[] => {
        const cached = forwardAdj.get(key);
        if (cached) return cached;
        const state = positions.get(key)!;
        const step = steps.get(state.step);
        if (!step) {
          forwardAdj.set(key, []);
          return [];
        }
        let edges: string[];
        if (step.outcome) {
          edges = [];
        } else if (step.branch) {
          edges = step.branch.choices
            .filter(choice => choice.to)
            .map(choice => destination(state, choice.to!, 'branch'))
            .filter((v): v is string => v !== undefined);
        } else {
          const next = step.next ? destination(state, step.next, 'next') : state.route.states[state.index + 1];
          edges = next === undefined ? [] : [next];
        }
        forwardAdj.set(key, edges);
        return edges;
      };

      assertAcyclic(positions.keys(), forward, 'walkthrough', collector, {
        formatNode: formatStateKey,
        pointerForNode: key => {
          const st = positions.get(key);
          return st ? pointerForStepId(st.step) : '/steps';
        },
      });

      // Enforce explicit branch boundaries (spec/v1/GUIDE.md) with a bounded work budget (R076)
      // and full coverage of shared-join implicit fallthrough into sibling choice entries (R077).
      let branchWork = 0;
      const countBranchWork = () => {
        if (++branchWork > BRANCH_BOUNDARY_WORK_BUDGET) {
          throw new NavigationBudgetReachedError(
            'Navigation conformance check inconclusive: branch boundary budget reached',
          );
        }
      };

      for (const [, forkState] of positions.entries()) {
        const forkStep = steps.get(forkState.step);
        if (!forkStep?.branch) continue;

        const choiceEntries = forkStep.branch.choices
          .filter(choice => choice.to)
          .map(choice => ({ id: choice.id, dest: destination(forkState, choice.to!, 'branch') }))
          .filter((item): item is { id: string; dest: string } => item.dest !== undefined);
        if (!choiceEntries.length) continue;

        const choiceEntrySet = new Set(choiceEntries.map(item => item.dest));
        const armCount = new Map<string, number>();

        for (const { dest } of choiceEntries) {
          const seen = new Set<string>();
          const stack = [dest];
          while (stack.length) {
            const cur = stack.pop()!;
            if (seen.has(cur)) continue;
            countBranchWork();
            seen.add(cur);
            for (const nxt of forward(cur)) {
              if (!seen.has(nxt)) stack.push(nxt);
            }
          }
          for (const k of seen) armCount.set(k, (armCount.get(k) ?? 0) + 1);
        }

        // R077: Check ALL states reachable from any arm (including shared joins with armCount > 1)
        // to reject any implicit fall-through into a sibling choice entry before exempting joins.
        for (const cur of armCount.keys()) {
          countBranchWork();
          const st = positions.get(cur)!;
          const docStep = steps.get(st.step);
          if (!docStep || docStep.outcome || docStep.branch || docStep.next) continue;
          const nxt = st.route.states[st.index + 1];
          if (nxt !== undefined && choiceEntrySet.has(nxt)) {
            collector.add(
              'navigation.ambiguous-branch-boundary',
              `Ambiguous branch boundary at ${st.step} (fork ${forkStep.id}): implicit fall-through into sibling choice`,
              pointerForStepId(st.step),
            );
          }
        }

        for (const { id: choiceId, dest } of choiceEntries) {
          if ((armCount.get(dest) ?? 0) > 1) continue;
          const visited = new Set<string>();
          const stack = [dest];
          while (stack.length) {
            const cur = stack.pop()!;
            if (visited.has(cur)) continue;
            countBranchWork();
            visited.add(cur);
            const st = positions.get(cur)!;
            const docStep = steps.get(st.step);
            if (!docStep || docStep.outcome) continue;

            if (docStep.branch) {
              for (const ch of docStep.branch.choices) {
                if (!ch.to) continue;
                const nxt = destination(st, ch.to, 'branch');
                if (nxt !== undefined && (armCount.get(nxt) ?? 0) === 1 && !choiceEntrySet.has(nxt)) {
                  stack.push(nxt);
                }
              }
              continue;
            }

            if (docStep.next) {
              const nxt = destination(st, docStep.next, 'next');
              if (nxt !== undefined && (armCount.get(nxt) ?? 0) === 1 && !choiceEntrySet.has(nxt)) {
                stack.push(nxt);
              }
              continue;
            }

            if (st.index + 1 >= st.route.states.length) {
              collector.add(
                'navigation.ambiguous-branch-boundary',
                `Ambiguous branch boundary at ${st.step} (arm ${choiceId} of ${forkStep.id}): linear arm needs an explicit outcome or next`,
                pointerForStepId(st.step),
              );
              continue;
            }
            const nxt = st.route.states[st.index + 1];
            if (nxt === undefined) continue;
            if (choiceEntrySet.has(nxt)) {
              collector.add(
                'navigation.ambiguous-branch-boundary',
                `Ambiguous branch boundary at ${st.step} (arm ${choiceId} of ${forkStep.id}): implicit fall-through into sibling choice`,
                pointerForStepId(st.step),
              );
              continue;
            }
            if ((armCount.get(nxt) ?? 0) > 1) {
              collector.add(
                'navigation.ambiguous-branch-boundary',
                `Ambiguous branch boundary at ${st.step} (arm ${choiceId} of ${forkStep.id}): implicit fall-through into shared join requires explicit next`,
                pointerForStepId(st.step),
              );
              continue;
            }
            stack.push(nxt);
          }
        }
      }
    }

    (guide.scenarios ?? []).forEach((scenario, scenIdx) => {
      const step = local(scenario.entryStep, 'step');
      if (step === undefined) return;
      if (!scenario.entryFlow) {
        if ((owners.get(step) ?? []).length !== 1) {
          collector.add(
            'scenario.ambiguous-entry',
            `Scenario ${scenario.id} needs an unambiguous entryFlow for ${step}`,
            ptr('scenarios', scenIdx, 'entryStep'),
          );
        }
        return;
      }
      const flow = local(scenario.entryFlow, 'flow');
      if (flow === undefined) return;
      const route = routeFor(flow);
      const occurrences = route.byStep.get(step)?.length ?? 0;
      if (occurrences > 1 || (!route.hasUnresolvedFlow && occurrences === 0)) {
        collector.add(
          'scenario.invalid-entry',
          `Scenario ${scenario.id} has no unique entry occurrence in flow ${flow}`,
          ptr('scenarios', scenIdx, 'entryFlow'),
        );
      }
    });
  } catch (err) {
    if (err instanceof NavigationBudgetReachedError) {
      collector.add('INCONCLUSIVE_NAVIGATION_BUDGET', err.message, '/flows');
      return;
    }
    throw err;
  }
}

export function validateNavigation(guide: GuideDoc): void {
  const collector = new SemanticCollector();
  collectNavigationErrors(guide, collector);
  if (collector.findings.length > 0) {
    const first = collector.findings[0];
    throw new NewviewError(first.code, first.message);
  }
}

export function computeReachableSteps(guide: GuideDoc): {
  reachable: Set<string>;
  unreachable: string[];
} {
  const localStep = (
    target: string | { repo: string; guide: string; step?: string; flow?: string } | undefined,
  ): string | undefined => {
    if (!target) return undefined;
    if (typeof target === 'string') return target;
    if (target.repo === guide.repo && target.guide === guide.id && target.step) {
      return target.step;
    }
    return undefined;
  };

  const localFlow = (
    target: string | { repo: string; guide: string; flow?: string } | undefined,
  ): string | undefined => {
    if (!target) return undefined;
    if (typeof target === 'string') return target;
    if (target.repo === guide.repo && target.guide === guide.id && target.flow) {
      return target.flow;
    }
    return undefined;
  };

  const steps = new Map(guide.steps.map(s => [s.id, s]));
  const flows = new Map((guide.flows ?? []).map(f => [f.id, f]));
  const flowStepLists = new Map<string, Array<string | undefined>>();
  const stepOwners = new Map<string, string[]>();
  for (const flow of flows.values()) {
    if (!flow.steps) continue;
    const list = flow.steps.map(t => localStep(t));
    flowStepLists.set(flow.id, list);
    for (const sid of list) {
      if (sid === undefined) continue;
      if (!stepOwners.has(sid)) stepOwners.set(sid, []);
      stepOwners.get(sid)!.push(flow.id);
    }
  }

  const reachable = new Set<string>();
  const visitedStates = new Set<string>();
  const queue: Array<{ stepId: string; flowId?: string }> = [];

  const enqueueStep = (stepId: string | undefined, flowId?: string) => {
    if (!stepId || !steps.has(stepId)) return;
    reachable.add(stepId);
    const stateKey = `${flowId ?? ''}\0${stepId}`;
    if (!visitedStates.has(stateKey)) {
      visitedStates.add(stateKey);
      queue.push({ stepId, flowId });
    }
  };

  // Iterative flow seeding to avoid stack overflow on deeply nested sequences (R078)
  const seenEnqueuedFlows = new Set<string>();
  const enqueueFlow = (rootFlowId: string | undefined) => {
    if (!rootFlowId || seenEnqueuedFlows.has(rootFlowId)) return;
    const stack: string[] = [rootFlowId];
    while (stack.length) {
      const flowId = stack.pop()!;
      if (seenEnqueuedFlows.has(flowId)) continue;
      seenEnqueuedFlows.add(flowId);
      const flow = flows.get(flowId);
      if (!flow) continue;
      if (flow.sequence) {
        for (let i = flow.sequence.length - 1; i >= 0; i--) {
          const child = localFlow(flow.sequence[i]);
          if (child && !seenEnqueuedFlows.has(child)) {
            stack.push(child);
          }
        }
        continue;
      }
      if (flow.steps?.length) {
        for (let i = 0; i < flow.steps.length; i++) {
          const curLocal = localStep(flow.steps[i]);
          if (curLocal !== undefined && (i === 0 || localStep(flow.steps[i - 1]) === undefined)) {
            enqueueStep(curLocal, flow.id);
          }
        }
      }
    }
  };

  // Resolve destination flow matching validateNavigation's destination() semantics (R080)
  const resolveJumpFlow = (currentFlowId: string | undefined, targetStepId: string | undefined): string | undefined => {
    if (!targetStepId) return undefined;
    if (!flows.size) return undefined;
    if (currentFlowId && flowStepLists.get(currentFlowId)?.includes(targetStepId)) {
      return currentFlowId;
    }
    const owners = stepOwners.get(targetStepId) ?? [];
    return owners.length === 1 ? owners[0] : undefined;
  };

  if (guide.entry) {
    if (typeof guide.entry === 'object' && 'flow' in guide.entry) {
      enqueueFlow(localFlow(guide.entry));
    } else {
      const entryStepId = localStep(guide.entry);
      const firstFlow = guide.flows?.[0];
      // N010: When the first flow is a sequence and entry is not in a direct step list, leave flowId undefined
      // rather than attributing orphan flow ownership from an unrelated local flow.
      const entryFlowId =
        firstFlow && !firstFlow.sequence && entryStepId && flowStepLists.get(firstFlow.id)?.includes(entryStepId)
          ? firstFlow.id
          : firstFlow?.sequence
            ? undefined
            : resolveJumpFlow(undefined, entryStepId);
      enqueueStep(entryStepId, entryFlowId);
    }
  }
  for (const flow of flows.values()) {
    enqueueFlow(flow.id);
  }
  // R079: Seed guide.steps[0] when there are no named flows and entry is absent or foreign
  if (!flows.size && guide.steps.length && localStep(guide.entry) === undefined) {
    enqueueStep(guide.steps[0].id);
  }

  for (let qi = 0; qi < queue.length; qi++) {
    const { stepId, flowId } = queue[qi];
    const step = steps.get(stepId);
    if (!step) continue;
    for (const rel of step.relatedFlows ?? []) {
      enqueueFlow(localFlow(rel));
    }
    if (step.branch) {
      for (const ch of step.branch.choices) {
        const destStep = localStep(ch.to);
        enqueueStep(destStep, resolveJumpFlow(flowId, destStep));
      }
      continue;
    }
    if (step.outcome) continue;
    if (step.next) {
      const destStep = localStep(step.next);
      enqueueStep(destStep, resolveJumpFlow(flowId, destStep));
      continue;
    }
    // Implicit next within active flow or step list
    if (flowId && flowStepLists.has(flowId)) {
      const flowSteps = flowStepLists.get(flowId)!;
      const pos = flowSteps.indexOf(stepId);
      if (pos >= 0 && pos + 1 < flowSteps.length) {
        enqueueStep(flowSteps[pos + 1], flowId);
      }
    } else if (!flows.size) {
      const idx = guide.steps.findIndex(s => s.id === stepId);
      if (idx >= 0 && idx + 1 < guide.steps.length) {
        enqueueStep(guide.steps[idx + 1].id);
      }
    }
  }

  const unreachable = guide.steps.map(s => s.id).filter(id => !reachable.has(id));
  return { reachable, unreachable };
}

function verifyObjectFormats(guide: GuideDoc, collector: SemanticCollector): void {
  const widths = new Map<string, number>([[guide.repo, guide.comparison.base.length]]);
  if (guide.comparison.head) {
    collector.check(
      guide.comparison.head.length === guide.comparison.base.length,
      'comparison.head',
      'Git object format must match comparison.base',
      '/comparison/head',
    );
  }
  if (guide.template) {
    collector.check(
      guide.template.blob.length === guide.comparison.base.length,
      'template.blob',
      'Git object format must match repository',
      '/template/blob',
    );
  }

  for (const [id, ref] of Object.entries(guide.refs ?? {})) {
    const path = `refs.${id}`;
    const refPtr = ptr('refs', id);
    const repo = ref.repo ?? guide.repo;
    if (repo === guide.repo) {
      collector.check(!ref.guide || ref.guide === guide.id, path, 'a local block belongs to this guide', ptr('refs', id, 'guide'));
    } else {
      collector.check(ref.role === 'context', path, 'a direct foreign block must be context', refPtr);
    }
    for (const [name, side] of [
      ['before', ref.before],
      ['after', ref.after],
    ] as const) {
      if (!side) continue;
      const sidePtr = ptr('refs', id, name);
      const oid = 'blob' in side ? side.blob : side.object;
      const width = widths.get(repo) ?? oid.length;
      collector.check(
        oid.length === width && (!side.revision || side.revision.length === width),
        `${path}.${name}`,
        'Git object format must match the repository',
        sidePtr,
      );
      widths.set(repo, width);
      if (repo !== guide.repo) {
        collector.check(side.revision, path, 'foreign context requires a revision', sidePtr);
      }
      if ('lines' in side) {
        collector.check(side.lines[0] <= side.lines[1], path, 'reversed inclusive range', ptr('refs', id, name, 'lines'));
        if (side.anchor?.atStart) {
          collector.check(side.lines[0] === 1, path, 'atStart requires line one', ptr('refs', id, name, 'anchor', 'atStart'));
          collector.check(
            !side.anchor.before?.length,
            path,
            'atStart cannot have preceding neighbors',
            ptr('refs', id, name, 'anchor', 'before'),
          );
        }
      }
      if (ref.kind === 'file' && ref.change === 'empty') {
        const emptyId = createHash(width === 40 ? 'sha1' : 'sha256').update('blob 0\0').digest('hex');
        collector.check(
          'object' in side && side.object === emptyId,
          path,
          'empty file requires the empty blob',
          ptr('refs', id, name, 'object'),
        );
      }
    }
    if (ref.kind === 'file' && ref.change === 'rename' && ref.before && ref.after) {
      collector.check(
        ref.before.path !== ref.after.path,
        path,
        'rename must identify two distinct paths',
        ptr('refs', id, 'after', 'path'),
      );
    }
  }
}

function verifyEntry(guide: GuideDoc, flows: Map<string, Flow>, collector: SemanticCollector): void {
  const firstFlow = flows.values().next().value;
  if (!firstFlow || !guide.entry) return;
  if (typeof guide.entry === 'object' && 'flow' in guide.entry) {
    const member = firstFlow.sequence?.[0];
    collector.check(
      member &&
        typeof member === 'object' &&
        member.repo === guide.entry.repo &&
        member.guide === guide.entry.guide &&
        member.flow === guide.entry.flow,
      'entry',
      'flow entry must select the first member of the first sequence',
      '/entry',
    );
    return;
  }
  let flow: Flow | undefined = firstFlow;
  const visited = new Set<string>();
  while (flow?.sequence) {
    if (!collector.check(!visited.has(flow.id), 'flows', 'recursive flow sequence', '/flows')) {
      return;
    }
    visited.add(flow.id);
    const member = flow.sequence[0];
    if (typeof member === 'object' && (member.repo !== guide.repo || member.guide !== guide.id)) {
      return;
    }
    const localId = typeof member === 'string' ? member : member.flow;
    flow = flows.get(localId);
    if (!collector.check(flow, 'entry', 'first member must identify an existing local flow', '/entry')) {
      return;
    }
  }
  collector.check(
    flow?.steps?.length &&
      JSON.stringify(qualifiedTarget(guide, guide.entry, 'step')) ===
        JSON.stringify(qualifiedTarget(guide, flow.steps[0], 'step')),
    'entry',
    'step entry must select the first resolved step in the first flow',
    '/entry',
  );
}

export function collectGuideSemanticErrors(guide: GuideDoc): SemanticCollectionResult {
  const collector = new SemanticCollector();
  verifyObjectFormats(guide, collector);
  const refs = new Map(Object.entries(guide.refs ?? {}));
  const { byId: steps, indexById: stepIndexById } = indexById(guide.steps, 'steps', 'steps', collector);
  const { byId: flows, indexById: flowIndexById } = indexById(guide.flows, 'flows', 'flows', collector);
  const { byId: evidence, indexById: evidenceIndexById } = indexById(guide.evidence, 'evidence', 'evidence', collector);
  const { byId: scenarios, indexById: scenarioIndexById } = indexById(guide.scenarios, 'scenarios', 'scenarios', collector);
  const { byId: plans, indexById: planIndexById } = indexById(guide.tryLocally, 'tryLocally', 'tryLocally', collector);
  const indexes = { ref: refs, step: steps, flow: flows } as const;

  function checkTarget(
    target: string | { repo: string; guide: string; [k: string]: string },
    kind: 'ref' | 'step' | 'flow',
    path: string,
    pointer: string,
  ): string {
    const [repo, owner, id] = qualifiedTarget(guide, target, kind);
    if (repo === guide.repo && owner === guide.id) {
      collector.check(indexes[kind].has(id), path, `unknown local ${kind} "${id}"`, pointer);
    }
    return JSON.stringify([repo, owner, id]);
  }

  function checkTargets(
    targets: Array<string | { repo: string; guide: string; [k: string]: string }>,
    kind: 'ref' | 'step' | 'flow',
    path: string,
    listPointer: string,
  ): void {
    const keys = targets.map((t, i) => checkTarget(t, kind, path, `${listPointer}/${i}`));
    checkUnique(keys, path, collector, i => `${listPointer}/${i}`, listPointer);
  }

  function checkEvidence(record: { evidence?: string[] }, path: string, listPointer: string): void {
    (record.evidence ?? []).forEach((id, i) => {
      collector.check(evidence.has(id), path, `unknown evidence ID "${id}"`, `${listPointer}/${i}`);
    });
  }

  for (const item of evidence.values()) {
    const evIdx = evidenceIndexById.get(item.id)!;
    checkTarget(item.ref, 'ref', `evidence.${item.id}`, ptr('evidence', evIdx, 'ref'));
  }

  const displayedByStep = new Map<string, Set<string>>();
  for (const step of steps.values()) {
    const stepIdx = stepIndexById.get(step.id)!;
    const path = `steps.${step.id}`;
    const stepPtr = ptr('steps', stepIdx);

    const selected: string[] = [];
    if (step.refs) {
      step.refs.forEach((target, ri) => {
        selected.push(checkTarget(target, 'ref', path, ptr('steps', stepIdx, 'refs', ri)));
      });
      checkUnique(selected, path, collector, ri => ptr('steps', stepIdx, 'refs', ri), ptr('steps', stepIdx, 'refs'));
    } else if (step.content) {
      step.content.forEach((item, ci) => {
        if ('ref' in item) {
          selected.push(checkTarget(item.ref, 'ref', path, ptr('steps', stepIdx, 'content', ci, 'ref')));
        }
      });
    }
    displayedByStep.set(step.id, new Set(selected));

    checkTargets(step.relatedFlows ?? [], 'flow', path, ptr('steps', stepIdx, 'relatedFlows'));
    checkEvidence(step, path, ptr('steps', stepIdx, 'evidence'));
    if (step.testNote) {
      collector.check(
        (step.evidence ?? []).some(id => evidence.get(id)?.kind === 'test'),
        path,
        'testNote requires linked test evidence',
        ptr('steps', stepIdx, 'testNote'),
      );
    }
    if (step.next) checkTarget(step.next, 'step', path, ptr('steps', stepIdx, 'next'));
    if (step.branch) {
      const decisionRef = checkTarget(step.branch.at, 'ref', path, ptr('steps', stepIdx, 'branch', 'at'));
      collector.check(
        selected.includes(decisionRef),
        path,
        'branch.at requires a displayed block',
        ptr('steps', stepIdx, 'branch', 'at'),
      );
      const [repo, owner, id] = JSON.parse(decisionRef) as [string, string, string];
      if (repo === guide.repo && owner === guide.id) {
        collector.check(
          refs.get(id)?.kind !== 'file',
          path,
          'a branch must identify a line of code',
          ptr('steps', stepIdx, 'branch', 'at'),
        );
      }
      const seenChoiceIds = new Set<string>();
      step.branch.choices.forEach((choice, ci) => {
        if (seenChoiceIds.has(choice.id)) {
          collector.check(false, path, `duplicate ID "${choice.id}"`, ptr('steps', stepIdx, 'branch', 'choices', ci, 'id'));
        } else {
          seenChoiceIds.add(choice.id);
        }
        if (choice.to) {
          checkTarget(choice.to, 'step', path, ptr('steps', stepIdx, 'branch', 'choices', ci, 'to'));
        }
      });
    }
    void stepPtr;
  }

  if (guide.entry) {
    checkTarget(
      guide.entry,
      typeof guide.entry === 'object' && 'flow' in guide.entry ? 'flow' : 'step',
      'entry',
      '/entry',
    );
  }

  for (const flow of flows.values()) {
    const flowIdx = flowIndexById.get(flow.id)!;
    if (flow.steps) checkTargets(flow.steps, 'step', `flows.${flow.id}`, ptr('flows', flowIdx, 'steps'));
    checkTargets(flow.sequence ?? [], 'flow', `flows.${flow.id}`, ptr('flows', flowIdx, 'sequence'));
  }
  verifyEntry(guide, flows, collector);

  for (const scenario of scenarios.values()) {
    const scenIdx = scenarioIndexById.get(scenario.id)!;
    const path = `scenarios.${scenario.id}`;
    checkTarget(scenario.entryStep, 'step', path, ptr('scenarios', scenIdx, 'entryStep'));
    if (scenario.entryFlow) checkTarget(scenario.entryFlow, 'flow', path, ptr('scenarios', scenIdx, 'entryFlow'));
    checkEvidence(scenario, path, ptr('scenarios', scenIdx, 'evidence'));
    (scenario.choices ?? []).forEach((choice, ci) => {
      if ((choice.repo ?? guide.repo) !== guide.repo || (choice.guide ?? guide.id) !== guide.id) {
        return;
      }
      collector.check(
        steps.get(choice.step)?.branch?.choices.some(opt => opt.id === choice.choice),
        path,
        'unknown local branch choice',
        ptr('scenarios', scenIdx, 'choices', ci),
      );
    });
  }

  const { byId: signals, indexById: signalIndexById } = indexById(guide.signals, 'signals', 'signals', collector);
  for (const signal of signals.values()) {
    const sigIdx = signalIndexById.get(signal.id)!;
    checkTarget(signal.ref, 'ref', `signals.${signal.id}`, ptr('signals', sigIdx, 'ref'));
    checkEvidence(signal, `signals.${signal.id}`, ptr('signals', sigIdx, 'evidence'));
  }

  const classifiedSides = new Map<string, string>();
  const classifiedRanges: Array<{
    key: string;
    start: number;
    end: number;
    kind: string;
    refId: string;
  }> = [];
  (guide.classifications ?? []).forEach((mark, mi) => {
    const markPtr = ptr('classifications', mi);
    const ref = refs.get(mark.ref);
    if (!collector.check(ref && (ref.repo ?? guide.repo) === guide.repo, 'classifications', 'unknown local selection', ptr('classifications', mi, 'ref'))) {
      return;
    }
    const validRef = ref!;
    collector.check(
      (mark.kind === 'test-generated') === (validRef.kind === 'file'),
      'classifications',
      'selector kind is incompatible with the mark',
      ptr('classifications', mi, 'kind'),
    );
    collector.check(!mark.side || Boolean(validRef[mark.side]), 'classifications', 'selected side is absent', ptr('classifications', mi, 'side'));
    const tests = Array.isArray(mark.test) ? mark.test : mark.test ? [mark.test] : [];
    for (const testId of tests) {
      collector.check(
        evidence.get(testId)?.kind === 'test',
        'classifications',
        'unknown local test evidence',
        ptr('classifications', mi, 'test'),
      );
    }
    const sides = mark.side ? [mark.side] : (['before', 'after'] as const).filter(s => Boolean(validRef[s]));
    for (const side of sides) {
      const key = `${mark.ref}\0${side}`;
      if (
        !collector.check(
          !classifiedSides.has(key),
          'classifications',
          `contradictory or duplicate classification on ${mark.ref} (${side})`,
          markPtr,
        )
      ) {
        continue;
      }
      classifiedSides.set(key, mark.kind);

      // R1-03: detect conflicting classification kinds on overlapping ranges across distinct ref IDs
      const sideObj = validRef[side];
      if (sideObj) {
        const repo = validRef.repo ?? guide.repo;
        const p = 'path' in sideObj && sideObj.path ? sideObj.path : ('path' in validRef ? (validRef.path ?? '') : '');
        const oid = 'blob' in sideObj ? sideObj.blob : sideObj.object;
        const rangeKey = JSON.stringify([repo, p, oid, side]);
        const [start, end] = 'lines' in sideObj ? sideObj.lines : [1, Number.MAX_SAFE_INTEGER];
        for (const prev of classifiedRanges) {
          if (prev.key === rangeKey && prev.start <= end && start <= prev.end && prev.kind !== mark.kind) {
            collector.check(
              false,
              'classifications',
              `contradictory classification (conflicting classifications "${prev.kind}" (${prev.refId}) and "${mark.kind}" (${mark.ref}) on overlapping ${side} range)`,
              markPtr,
            );
          }
        }
        classifiedRanges.push({ key: rangeKey, start, end, kind: mark.kind, refId: mark.ref });
      }
    }
  });

  (guide.exclusions ?? []).forEach((item, ei) => {
    checkTarget(item.ref, 'ref', 'exclusions', ptr('exclusions', ei, 'ref'));
  });
  checkUnique(
    (guide.exclusions ?? []).map(item => JSON.stringify([item.ref, item.rule])),
    'exclusions',
    collector,
    ei => ptr('exclusions', ei),
    '/exclusions',
  );
  checkUnique(
    (guide.reverts ?? []).map(item => JSON.stringify([item.repo, item.guide])),
    'reverts',
    collector,
    ri => ptr('reverts', ri),
    '/reverts',
  );

  const { byId: questions, indexById: questionIndexById } = indexById(guide.questions, 'questions', 'questions', collector);
  for (const question of questions.values()) {
    const qi = questionIndexById.get(question.id)!;
    if (question.step) checkTarget(question.step, 'step', 'questions', ptr('questions', qi, 'step'));
  }
  const { byId: decisions, indexById: decisionIndexById } = indexById(guide.decisions, 'decisions', 'decisions', collector);
  for (const decision of decisions.values()) {
    const di = decisionIndexById.get(decision.id)!;
    checkTargets(decision.steps ?? [], 'step', 'decisions', ptr('decisions', di, 'steps'));
  }

  if (guide.coordination) {
    const linkKey = (link: { repo: string; guide: string }) => JSON.stringify([link.repo, link.guide]);
    const selfKey = linkKey({ repo: guide.repo, guide: guide.id });
    const originKey = linkKey(guide.coordination.origin);
    // R1-02: only the origin guide may declare participants, dependencies, or recommendedMergeOrder
    if (originKey !== selfKey) {
      collector.check(
        !guide.coordination.participants?.length &&
          !guide.coordination.dependencies?.length &&
          !guide.coordination.recommendedMergeOrder?.length,
        'coordination',
        'only the designated origin guide may declare participants, dependencies, or recommendedMergeOrder',
        '/coordination',
      );
    }
    const members = new Set<string>([
      originKey,
      ...(guide.coordination.participants ?? []).map(linkKey),
    ]);
    const precedenceEdges = new Map<string, Set<string>>();
    const addEdge = (before: string, after: string) => {
      if (!precedenceEdges.has(before)) precedenceEdges.set(before, new Set());
      precedenceEdges.get(before)!.add(after);
    };
    (guide.coordination.dependencies ?? []).forEach((dep, di) => {
      const pKey = linkKey(dep.participant);
      const dKey = linkKey(dep.dependsOn);
      collector.check(
        members.has(pKey) && members.has(dKey),
        'coordination.dependencies',
        'dependency endpoints must belong to the change',
        ptr('coordination', 'dependencies', di),
      );
      collector.check(
        pKey !== dKey,
        'coordination.dependencies',
        'participant cannot depend on itself',
        ptr('coordination', 'dependencies', di),
      );
      if (pKey !== dKey) addEdge(dKey, pKey);
    });
    if (guide.coordination.recommendedMergeOrder) {
      const seenOrder = new Set<string>();
      const orderKeys: string[] = [];
      guide.coordination.recommendedMergeOrder.forEach((member, mi) => {
        const mKey = linkKey(member);
        collector.check(
          members.has(mKey),
          'coordination.recommendedMergeOrder',
          'merge order member must belong to the change',
          ptr('coordination', 'recommendedMergeOrder', mi),
        );
        if (
          collector.check(
            !seenOrder.has(mKey),
            'coordination.recommendedMergeOrder',
            'duplicate merge order member',
            ptr('coordination', 'recommendedMergeOrder', mi),
          )
        ) {
          seenOrder.add(mKey);
          orderKeys.push(mKey);
        }
      });
      for (let i = 0; i + 1 < orderKeys.length; i++) {
        addEdge(orderKeys[i], orderKeys[i + 1]);
      }
    }
    // Check combined partial order (dependencies + recommendedMergeOrder) for direct & transitive cycles (R1-02)
    assertAcyclic(
      precedenceEdges.keys(),
      node => precedenceEdges.get(node) ?? [],
      'coordination merge order (recommendedMergeOrder contradicts coordination.dependencies)',
      collector,
      {
        formatNode: k => {
          try {
            const [r, g] = JSON.parse(k) as [string, string];
            return `${r}/${g}`;
          } catch {
            return k;
          }
        },
        pointerForNode: () => '/coordination',
      },
    );
  }

  if (guide.architecture) {
    const { byId: archNodes, indexById: archNodeIdx } = indexById(
      guide.architecture.nodes,
      'architecture.nodes',
      'architecture',
      collector,
    );
    // Fix exact pointer for duplicate architecture node IDs
    const seenArchIds = new Set<string>();
    guide.architecture.nodes.forEach((node, ni) => {
      if (seenArchIds.has(node.id)) {
        // Patch the generic pointer emitted by indexById above if needed
        const existingFinding = collector.findings.find(
          f => f.code === 'semantic.invalid' && f.message === `architecture.nodes: duplicate ID "${node.id}"`,
        );
        if (existingFinding) existingFinding.pointer = ptr('architecture', 'nodes', ni, 'id');
      } else {
        seenArchIds.add(node.id);
      }
    });
    for (const node of archNodes.values()) {
      const ni = archNodeIdx.get(node.id)!;
      const t = node.target;
      if (t.repo === guide.repo && t.guide === guide.id) {
        collector.check(steps.has(t.step), `architecture.nodes.${node.id}`, 'unknown local target step', ptr('architecture', 'nodes', ni, 'target', 'step'));
        collector.check(refs.has(t.ref), `architecture.nodes.${node.id}`, 'unknown local target ref', ptr('architecture', 'nodes', ni, 'target', 'ref'));
        const refKey = JSON.stringify([guide.repo, guide.id, t.ref]);
        collector.check(
          displayedByStep.get(t.step)?.has(refKey),
          `architecture.nodes.${node.id}`,
          'target ref must be displayed by target step',
          ptr('architecture', 'nodes', ni, 'target', 'ref'),
        );
      }
    }
    (guide.architecture.edges ?? []).forEach((edge, ei) => {
      collector.check(
        archNodes.has(edge.from) && archNodes.has(edge.to),
        'architecture.edges',
        'edge endpoints must identify known architecture nodes',
        ptr('architecture', 'edges', ei),
      );
    });
  }

  // N175: Iterative cycle detection for tryLocally plan chains (never overflows JS call stack)
  const planState = new Map<string, 0 | 1 | 2>();
  const visitPlan = (startId: string) => {
    if (planState.get(startId) === 2) return;
    const stack: Array<{ id: string; nextIdx: number }> = [{ id: startId, nextIdx: 0 }];
    planState.set(startId, 1);
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      const topPlanIdx = planIndexById.get(top.id) ?? 0;
      const actions = plans.get(top.id)?.actions ?? [];
      let pushed = false;
      while (top.nextIdx < actions.length) {
        const actionIdx = top.nextIdx++;
        const action = actions[actionIdx];
        if ('plan' in action && action.repo === guide.repo && action.guide === guide.id) {
          if (!collector.check(plans.has(action.plan), 'tryLocally', 'unknown local plan', ptr('tryLocally', topPlanIdx, 'actions', actionIdx, 'plan'))) {
            continue;
          }
          const st = planState.get(action.plan) ?? 0;
          if (!collector.check(st !== 1, `tryLocally.${action.plan}`, 'recursive local plan link', ptr('tryLocally', topPlanIdx, 'actions', actionIdx, 'plan'))) {
            continue;
          }
          if (st === 0) {
            planState.set(action.plan, 1);
            stack.push({ id: action.plan, nextIdx: 0 });
            pushed = true;
            break;
          }
        }
      }
      if (!pushed) {
        planState.set(top.id, 2);
        stack.pop();
      }
    }
  };

  for (const plan of plans.values()) {
    const pi = planIndexById.get(plan.id)!;
    collector.check(scenarios.has(plan.scenario), 'tryLocally', 'unknown scenario', ptr('tryLocally', pi, 'scenario'));
    if (plan.setup) {
      const selectedGroups = new Map<string, Set<string> | null>();
      (plan.setup.select ?? []).forEach((sel, si) => {
        const groupId = typeof sel === 'string' ? sel : sel.group;
        if (
          collector.check(
            !selectedGroups.has(groupId),
            `tryLocally.${plan.id}.setup.select`,
            `duplicate setup group selection "${groupId}"`,
            ptr('tryLocally', pi, 'setup', 'select', si),
          )
        ) {
          selectedGroups.set(groupId, typeof sel === 'string' ? null : new Set(sel.actions));
        }
      });
      (plan.setup.changes ?? []).forEach((chg, ci) => {
        const chgPtr = ptr('tryLocally', pi, 'setup', 'changes', ci);
        collector.check(
          selectedGroups.has(chg.group),
          `tryLocally.${plan.id}.setup.changes`,
          `unselected setup group "${chg.group}"`,
          ptr('tryLocally', pi, 'setup', 'changes', ci, 'group'),
        );
        const explicitActions = selectedGroups.get(chg.group);
        if (explicitActions) {
          collector.check(
            explicitActions.has(chg.action),
            `tryLocally.${plan.id}.setup.changes`,
            `unselected setup action "${chg.group}.${chg.action}"`,
            ptr('tryLocally', pi, 'setup', 'changes', ci, 'action'),
          );
        }
        const chgRepo = chg.repo ?? guide.repo;
        const chgGuide = chg.guide ?? guide.id;
        if (chgRepo === guide.repo && chgGuide === guide.id) {
          collector.check(steps.has(chg.step), `tryLocally.${plan.id}.setup.changes`, 'unknown local step', ptr('tryLocally', pi, 'setup', 'changes', ci, 'step'));
          collector.check(refs.has(chg.ref), `tryLocally.${plan.id}.setup.changes`, 'unknown local ref', ptr('tryLocally', pi, 'setup', 'changes', ci, 'ref'));
          const refKey = JSON.stringify([guide.repo, guide.id, chg.ref]);
          collector.check(
            displayedByStep.get(chg.step)?.has(refKey),
            `tryLocally.${plan.id}.setup.changes`,
            'change ref must be displayed by named step',
            chgPtr,
          );
          collector.check(
            (refs.get(chg.ref)?.role ?? 'change') === 'change',
            `tryLocally.${plan.id}.setup.changes`,
            'setup change ref must have role change',
            chgPtr,
          );
        }
      });
    }
    visitPlan(plan.id);
  }

  collectNavigationErrors(guide, collector);
  return { findings: collector.findings, truncated: collector.truncated };
}

export function validateGuideSemantics(guide: GuideDoc): GuideDoc {
  const { findings } = collectGuideSemanticErrors(guide);
  if (findings.length > 0) {
    const first = findings[0];
    throw new NewviewError(first.code, first.message);
  }
  return guide;
}

function checkUniqueConfigValues(
  values: string[],
  label: string,
  collector: SemanticCollector,
  pointerForIndex?: (index: number) => string,
  fallbackPointer?: string,
): void {
  const seen = new Set<string>();
  for (let i = 0; i < values.length; i++) {
    const val = values[i];
    if (seen.has(val)) {
      collector.add('config.duplicate', `Duplicate ${label}`, pointerForIndex ? pointerForIndex(i) : fallbackPointer);
    } else {
      seen.add(val);
    }
  }
}

function checkPolicyRules(
  policy: Record<string, unknown>,
  baseSegments: Array<string | number>,
  collector: SemanticCollector,
): void {
  for (const key of ['rules', 'exclusions'] as const) {
    const list = (policy[key] as Array<{ id: string }> | undefined) ?? [];
    checkUniqueConfigValues(
      list.map(r => r.id),
      key,
      collector,
      i => ptr(...baseSegments, key, i, 'id'),
      ptr(...baseSegments, key),
    );
  }
  const signals =
    (policy.signals as
      | Record<string, { anyOf?: Array<{ paths?: string[]; excludePaths?: string[] }>; paths?: string[]; excludePaths?: string[] }>
      | undefined) ?? {};
  for (const [sigName, sig] of Object.entries(signals)) {
    const clauses = sig.anyOf ?? [sig];
    clauses.forEach((clause, ci) => {
      for (const field of ['paths', 'excludePaths'] as const) {
        (clause[field] ?? []).forEach((glob, gi) => {
          if (glob.split('/').some(seg => seg.includes('**') && seg !== '**')) {
            const p = sig.anyOf
              ? ptr(...baseSegments, 'signals', sigName, 'anyOf', ci, field, gi)
              : ptr(...baseSegments, 'signals', sigName, field, gi);
            collector.add('config.invalid-glob', 'Globstar must be an entire path segment', p);
          }
        });
      }
    });
  }
  const exclusions = (policy.exclusions as Array<{ paths?: string[]; excludePaths?: string[] }> | undefined) ?? [];
  exclusions.forEach((item, ei) => {
    for (const field of ['paths', 'excludePaths'] as const) {
      (item[field] ?? []).forEach((glob, gi) => {
        if (glob.split('/').some(seg => seg.includes('**') && seg !== '**')) {
          collector.add('config.invalid-glob', 'Globstar must be an entire path segment', ptr(...baseSegments, 'exclusions', ei, field, gi));
        }
      });
    }
  });
}

function validateDag(
  edges: Map<string, string[]>,
  collector: SemanticCollector,
  pointerForNode: (node: string) => string,
  formatNode?: (node: string) => string,
): void {
  const complete = new Set<string>();
  const active = new Set<string>();
  const fmt = formatNode ?? (n => n);
  const visit = (node: string, referrer?: string) => {
    if (complete.has(node)) return;
    if (!edges.has(node)) {
      collector.add(
        'config.unknown-dependency',
        `Unknown dependency "${fmt(node)}"`,
        pointerForNode(referrer ?? node),
      );
      return;
    }
    if (active.has(node)) {
      collector.add(
        'config.cyclic-dependency',
        `Cyclic dependency involving "${fmt(node)}"`,
        pointerForNode(node),
      );
      return;
    }
    active.add(node);
    for (const child of edges.get(node)!) visit(child, node);
    active.delete(node);
    complete.add(node);
  };
  for (const node of edges.keys()) visit(node);
}

function checkGuideNaming(
  naming: unknown,
  path: string,
  pointer: string,
  collector: SemanticCollector,
): void {
  const cfg = naming as GuideNamingConfig | undefined;
  if (!cfg?.pattern) return;
  const check = validateGuideNamingPattern(cfg.pattern);
  if (!check.ok) {
    collector.add('config.invalid-naming-pattern', `${path}: ${check.message}`, pointer);
  }
}

function checkRepositoryConfig(
  repo: Record<string, unknown>,
  project: Record<string, unknown>,
  collector: SemanticCollector,
): void {
  checkPolicyRules(repo, ['repository'], collector);
  checkGuideNaming(repo.guideNaming, 'repository.guideNaming.pattern', '/repository/guideNaming/pattern', collector);
  const repositories = project.repositories as Record<string, unknown> | undefined;
  const alias = repo.alias as string;
  if (repositories && !Object.hasOwn(repositories, alias)) {
    collector.add('config.missing-alias', `Missing repository alias "${alias}" in inline catalog`, '/repository/alias');
  }
  const setups = (repo.setups as Record<string, { repo: string; path: string }> | undefined) ?? {};
  const setupEntries = Object.entries(setups);
  checkUniqueConfigValues(
    setupEntries.map(([, t]) => JSON.stringify([t.repo, t.path])),
    'recipe pin',
    collector,
    i => ptr('repository', 'setups', setupEntries[i][0]),
    '/repository/setups',
  );
  if (repositories) {
    for (const [setupId, pin] of setupEntries) {
      if (!Object.hasOwn(repositories, pin.repo)) {
        collector.add('config.unknown-recipe-repo', 'Unknown recipe repository', ptr('repository', 'setups', setupId, 'repo'));
      }
    }
  }
  const services = Object.entries(
    (repo.services as Record<string, { startCommand: string; dependsOn?: string[] }> | undefined) ?? {},
  );
  validateDag(
    new Map(services.map(([id, svc]) => [id, svc.dependsOn ?? []])),
    collector,
    id => ptr('repository', 'services', id, 'dependsOn'),
  );
  const commands = (repo.commands as Record<string, unknown> | undefined) ?? {};
  for (const [svcId, svc] of services) {
    if (!Object.hasOwn(commands, svc.startCommand)) {
      collector.add(
        'config.unknown-command',
        `Unknown catalog command "${svc.startCommand}"`,
        ptr('repository', 'services', svcId, 'startCommand'),
      );
    }
  }
  const tests = Object.entries(
    (repo.tests as Record<string, { command?: string }> | undefined) ?? {},
  );
  for (const [testId, test] of tests) {
    if (test.command && !Object.hasOwn(commands, test.command)) {
      collector.add(
        'config.unknown-command',
        `Unknown catalog command "${test.command}"`,
        ptr('repository', 'tests', testId, 'command'),
      );
    }
  }
}

function checkLockOrigins(lock: Record<string, unknown>, collector: SemanticCollector): void {
  const origins = lock.origins as Record<string, string>;
  for (const pointer of Object.keys(origins)) {
    let node: unknown = lock;
    for (const raw of pointer.slice(1).split('/')) {
      const key = raw.replaceAll('~1', '/').replaceAll('~0', '~');
      if (
        (Array.isArray(node) && !/^(?:0|[1-9][0-9]*)$/.test(key)) ||
        node === null ||
        typeof node !== 'object' ||
        !Object.hasOwn(node, key)
      ) {
        collector.add('lock.invalid-origin', `Lock origin "${pointer}" points outside the snapshot`, ptr('origins', pointer));
        break;
      }
      node = (node as Record<string, unknown>)[key];
    }
  }
}

function checkSetupDoc(setup: Record<string, unknown>, collector: SemanticCollector): void {
  const groups = setup.groups as Array<{
    id: string;
    actions: Array<{ id: string; needs?: Array<{ group: string; action: string }> }>;
  }>;
  checkUniqueConfigValues(
    groups.map(g => g.id),
    'setup group',
    collector,
    gi => ptr('groups', gi, 'id'),
    '/groups',
  );
  const nodes = new Map<string, string[]>();
  const nodePointer = new Map<string, string>();
  const key = (g: string, a: string) => JSON.stringify([g, a]);
  groups.forEach((group, gi) => {
    checkUniqueConfigValues(
      group.actions.map(a => a.id),
      'setup action',
      collector,
      ai => ptr('groups', gi, 'actions', ai, 'id'),
      ptr('groups', gi, 'actions'),
    );
    for (let i = 0; i < group.actions.length; i++) {
      const action = group.actions[i];
      const deps = (action.needs ?? []).map(dep => key(dep.group, dep.action));
      if (i > 0) deps.push(key(group.id, group.actions[i - 1].id));
      const k = key(group.id, action.id);
      nodes.set(k, deps);
      nodePointer.set(k, ptr('groups', gi, 'actions', i));
    }
  });
  validateDag(
    nodes,
    collector,
    k => nodePointer.get(k) ?? '/groups',
    k => {
      try {
        const [g, a] = JSON.parse(k) as [string, string];
        return `${g}.${a}`;
      } catch {
        return k;
      }
    },
  );
}

export function collectConfigSemanticErrors(
  kind: DocumentKind,
  document: Record<string, unknown>,
): SemanticCollectionResult {
  const collector = new SemanticCollector();
  switch (kind) {
    case 'template':
      checkPolicyRules(document, [], collector);
      break;
    case 'config': {
      const project = document.project as Record<string, unknown>;
      const repository = document.repository as Record<string, unknown>;
      const projectSettings = (project.settings as Record<string, unknown>) ?? {};
      checkPolicyRules(projectSettings, ['project', 'settings'], collector);
      checkGuideNaming(
        projectSettings.guideNaming,
        'project.settings.guideNaming.pattern',
        '/project/settings/guideNaming/pattern',
        collector,
      );
      checkRepositoryConfig(repository, project, collector);
      const defaultTemplate = repository.defaultTemplate as string | undefined;
      const templates = project.templates as Record<string, unknown> | undefined;
      if (defaultTemplate && project.repositories && !Object.hasOwn(templates ?? {}, defaultTemplate)) {
        collector.add(
          'config.unknown-template',
          `Unknown default template "${defaultTemplate}"`,
          '/repository/defaultTemplate',
        );
      }
      break;
    }
    case 'lock': {
      checkRepositoryConfig(
        document.repository as Record<string, unknown>,
        document.project as Record<string, unknown>,
        collector,
      );
      checkPolicyRules(document.effective as Record<string, unknown>, ['effective'], collector);
      if (document.teamTemplate) {
        checkPolicyRules(document.teamTemplate as Record<string, unknown>, ['teamTemplate'], collector);
      }
      checkLockOrigins(document, collector);
      const overrides = (document.appliedOverrides as Array<{ layer: string; rule: string }> | undefined) ?? [];
      checkUniqueConfigValues(
        overrides.map(p => JSON.stringify([p.layer, p.rule])),
        'layer override',
        collector,
        i => ptr('appliedOverrides', i),
        '/appliedOverrides',
      );
      break;
    }
    case 'setup':
      checkSetupDoc(document, collector);
      break;
    default:
      break;
  }
  return { findings: collector.findings, truncated: collector.truncated };
}

export function validateConfigSemantics(kind: DocumentKind, document: Record<string, unknown>): void {
  const { findings } = collectConfigSemanticErrors(kind, document);
  if (findings.length > 0) {
    const first = findings[0];
    throw new NewviewError(first.code, first.message);
  }
}
