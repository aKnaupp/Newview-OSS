import {
  computeDismissalFingerprint,
  matchClausePath,
  normalizeSignalClauses,
  projectSelectedRef,
  type Diagnostic,
  type GuideDoc,
  type ResolvedBlockInput,
  type resolveEffectivePolicy,
  type SignalDismissalSummary,
  type SignalEvaluationSummary,
  type SignalOccurrenceSummary,
  type TemplateDoc,
} from '@newview/core';
import type { DiffFileEntry } from '../diff.js';
import type { ResolutionStatus } from '../relocate.js';
import { isSignalRuleDismissible } from './policy.js';

const MAX_SIGNAL_OCCURRENCES_PER_RULE = 100;

export interface ResolvedLocalRef {
  id: string;
  status: ResolutionStatus;
  kind: 'text' | 'file';
  role: 'change' | 'context';
  before?: { path: string; lines: [number, number]; digest?: string; occurrence?: number };
  after?: { path: string; lines: [number, number]; digest?: string; occurrence?: number };
  matchedFileEvents?: Array<{ path: string; event: string }>;
}

export function evaluatePolicySignalsAndDismissals(params: {
  env: 'local' | 'ci';
  repoAlias: string;
  guide: GuideDoc;
  guidesPrefix: string;
  nonGuideFiles: DiffFileEntry[];
  regeneratedFiles: ReadonlyMap<string, string[]>;
  reachable: ReadonlySet<string>;
  resolvedRefs: ReadonlyMap<string, ResolvedLocalRef>;
  resolvedBlocksForFp: Map<string, ResolvedBlockInput>;
  policy: ReturnType<typeof resolveEffectivePolicy>;
  effectiveTeamTemplate?: TemplateDoc;
  ptrLoc: (pointer: string) => { guideLine?: number; guideColumn?: number };
  diagnostics: Diagnostic[];
}): {
  signalSummaries: SignalEvaluationSummary[];
  signalDismissalSummaries: SignalDismissalSummary[];
} {
  const {
    env,
    repoAlias,
    guide,
    guidesPrefix,
    nonGuideFiles,
    regeneratedFiles,
    reachable,
    resolvedRefs,
    resolvedBlocksForFp,
    policy,
    effectiveTeamTemplate,
    ptrLoc,
    diagnostics,
  } = params;

  const teamRuleIds = new Set((effectiveTeamTemplate?.rules ?? []).map(r => r.id));
  const evById = new Map((guide.evidence ?? []).map(e => [e.id, e]));
  const signalSummaries: SignalEvaluationSummary[] = [];

  for (const rule of policy.effective.rules ?? []) {
    const signalId = rule.when?.signal;
    const ruleOrigin = policy.ruleOriginsById[rule.id] ?? (effectiveTeamTemplate ? 'team' : 'builtin');
    const sev = env === 'ci' ? rule.severity.ci : rule.severity.local;
    const allowDismissal = isSignalRuleDismissible(rule, teamRuleIds, policy);

    let triggered = !rule.when;
    let totalOccurrences = 0;
    let undismissedCount = 0;
    const boundedOccurrences: SignalOccurrenceSummary[] = [];

    if (signalId) {
      const detector = policy.resolvedSignals[signalId];
      const clauses = normalizeSignalClauses(detector);
      if (!clauses.length) {
        diagnostics.push({
          code: 'config.unbound-signal-detector',
          severity: 'error',
          message: `Policy rule "${rule.id}" references unbound signal "${signalId}".`,
          repo: repoAlias,
          rule: rule.id,
        });
        continue;
      }

      interface SignalOccurrence {
        path: string;
        side: 'before' | 'after';
        line: number;
        fileEvent?: {
          event: string;
          beforePath?: string;
          afterPath?: string;
          beforeMode?: string;
          afterMode?: string;
          beforeObject?: string;
          afterObject?: string;
        };
      }
      const seenOcc = new Set<string>();
      const occurrences: SignalOccurrence[] = [];
      const addOcc = (occ: SignalOccurrence) => {
        const key = occ.fileEvent
          ? `fe:${occ.fileEvent.event}:${occ.fileEvent.beforePath ?? ''}:${occ.fileEvent.afterPath ?? ''}`
          : `ln:${occ.path}:${occ.side}:${occ.line}`;
        if (!seenOcc.has(key)) {
          seenOcc.add(key);
          occurrences.push(occ);
        }
      };

      for (const f of nonGuideFiles) {
        const canonicalPath = f.after?.path ?? f.before?.path ?? '';
        if (canonicalPath.startsWith(guidesPrefix) && canonicalPath.endsWith('.newview.yaml')) continue;

        for (const clause of clauses) {
          const afterMatchesPath =
            Boolean(f.after) &&
            !regeneratedFiles.has(f.after!.path) &&
            matchClausePath(f.after!.path, clause);
          const beforeMatchesPath =
            Boolean(f.before) &&
            !regeneratedFiles.has(f.before!.path) &&
            matchClausePath(f.before!.path, clause);

          if (!afterMatchesPath && !beforeMatchesPath) continue;

          if (!clause.contains?.length) {
            if (afterMatchesPath && f.after) {
              for (const [a, b] of f.after.lines) {
                for (let ln = a; ln <= b; ln++) addOcc({ path: f.after.path, side: 'after', line: ln });
              }
            }
            if (beforeMatchesPath && f.before) {
              for (const [a, b] of f.before.lines) {
                for (let ln = a; ln <= b; ln++) addOcc({ path: f.before.path, side: 'before', line: ln });
              }
            }
            if (f.hunks.length === 0 && f.fileEvents.length > 0 && !regeneratedFiles.has(canonicalPath)) {
              for (const ev of f.fileEvents) {
                addOcc({
                  path: canonicalPath,
                  side: f.after ? 'after' : 'before',
                  line: 0,
                  fileEvent: {
                    event: ev,
                    beforePath: f.before?.path,
                    afterPath: f.after?.path,
                    beforeMode: f.before?.mode,
                    afterMode: f.after?.mode,
                    beforeObject: f.before?.object,
                    afterObject: f.after?.object,
                  },
                });
              }
            }
          } else {
            if (afterMatchesPath && f.after) {
              for (const [a, b] of f.after.lines) {
                for (let ln = a; ln <= b; ln++) {
                  const text = f.after.textLines?.[ln - 1] ?? '';
                  if (clause.contains.some(needle => text.includes(needle))) {
                    addOcc({ path: f.after.path, side: 'after', line: ln });
                  }
                }
              }
            }
            if (beforeMatchesPath && f.before) {
              for (const [a, b] of f.before.lines) {
                for (let ln = a; ln <= b; ln++) {
                  const text = f.before.textLines?.[ln - 1] ?? '';
                  if (clause.contains.some(needle => text.includes(needle))) {
                    addOcc({ path: f.before.path, side: 'before', line: ln });
                  }
                }
              }
            }
          }
        }
      }

      totalOccurrences = occurrences.length;

      if (occurrences.length > 0) {
        const validDismissals = allowDismissal
          ? (guide.signals ?? [])
              .filter(s => s.rule === signalId && s.status === 'dismissed' && Boolean(s.reason && s.fingerprint))
              .map(s => {
                const refId =
                  typeof s.ref === 'string'
                    ? s.ref
                    : s.ref.repo === repoAlias && s.ref.guide === guide.id
                      ? s.ref.ref
                      : null;
                if (!refId) return null;
                const res = resolvedRefs.get(refId);
                if (!res || res.status !== 'verified') return null;
                const expectedFp = computeDismissalFingerprint(
                  signalId,
                  s.reason!,
                  projectSelectedRef(guide, refId, resolvedBlocksForFp),
                );
                if (s.fingerprint !== expectedFp) return null;
                return { id: s.id, res, raw: guide.refs?.[refId] };
              })
              .filter(
                (r): r is { id: string; res: ResolvedLocalRef; raw: NonNullable<GuideDoc['refs']>[string] | undefined } =>
                  r !== null,
              )
          : [];

        for (const occ of occurrences) {
          const matchedDismissal = validDismissals.find(({ res, raw }) => {
            if (occ.line === 0 && occ.fileEvent) {
              if (!raw || raw.kind !== 'file' || raw.change !== occ.fileEvent.event) return false;
              const beforeOk =
                (raw.before === null && occ.fileEvent.beforePath === undefined) ||
                (raw.before !== null &&
                  raw.before.path === occ.fileEvent.beforePath &&
                  raw.before.mode === occ.fileEvent.beforeMode &&
                  raw.before.object === occ.fileEvent.beforeObject);
              const afterOk =
                (raw.after === null && occ.fileEvent.afterPath === undefined) ||
                (raw.after !== null &&
                  raw.after.path === occ.fileEvent.afterPath &&
                  raw.after.mode === occ.fileEvent.afterMode &&
                  raw.after.object === occ.fileEvent.afterObject);
              return beforeOk && afterOk;
            }
            const sideInfo = occ.side === 'after' ? res.after : res.before;
            if (!sideInfo) return false;
            return (
              sideInfo.path === occ.path &&
              sideInfo.lines[0] === occ.line &&
              sideInfo.lines[1] === occ.line
            );
          });

          const isDismissed = Boolean(matchedDismissal);
          if (!isDismissed) undismissedCount++;

          if (boundedOccurrences.length < MAX_SIGNAL_OCCURRENCES_PER_RULE) {
            if (occ.line === 0 && occ.fileEvent) {
              boundedOccurrences.push({
                path: occ.path,
                event: occ.fileEvent.event,
                ...(occ.fileEvent.beforePath ? { beforePath: occ.fileEvent.beforePath } : {}),
                ...(occ.fileEvent.afterPath ? { afterPath: occ.fileEvent.afterPath } : {}),
                dismissed: isDismissed,
                ...(matchedDismissal ? { dismissalId: matchedDismissal.id } : {}),
              });
            } else {
              boundedOccurrences.push({
                path: occ.path,
                side: occ.side,
                line: occ.line,
                dismissed: isDismissed,
                ...(matchedDismissal ? { dismissalId: matchedDismissal.id } : {}),
              });
            }
          }
        }

        triggered = undismissedCount > 0;
      }
    }

    const ruleEvidenceIds = new Set<string>();
    const ruleEvidence: Array<{
      id: string;
      kind: string;
      label: string;
      ref: NonNullable<GuideDoc['evidence']>[number]['ref'];
    }> = [];
    const addEvidence = (id: string) => {
      if (ruleEvidenceIds.has(id)) return;
      const ev = evById.get(id);
      if (!ev) return;
      ruleEvidenceIds.add(id);
      ruleEvidence.push({ id: ev.id, kind: ev.kind, label: ev.label, ref: ev.ref });
    };
    if (rule.require.evidenceKind) {
      for (const s of guide.steps) {
        if (!reachable.has(s.id)) continue;
        for (const id of s.evidence ?? []) {
          if (evById.get(id)?.kind === rule.require.evidenceKind) addEvidence(id);
        }
      }
    }
    if (signalId) {
      for (const gs of guide.signals ?? []) {
        if (gs.rule === signalId) {
          for (const id of gs.evidence ?? []) addEvidence(id);
        }
      }
    }

    let missingRequirement = false;
    if (triggered && sev !== 'off') {
      if (rule.require.section) {
        const hasSection = guide.steps.some(s => reachable.has(s.id) && s.section === rule.require.section);
        if (!hasSection) {
          missingRequirement = true;
          diagnostics.push({
            code: 'policy.missing-section',
            severity: sev,
            message: `Policy rule "${rule.id}" requires a reachable step in section "${rule.require.section}".`,
            repo: repoAlias,
            guide: guide.id,
            rule: rule.id,
          });
        }
      }
      if (rule.require.scenarioTag) {
        const matching = (guide.scenarios ?? []).filter(sc => sc.tags?.includes(rule.require.scenarioTag!));
        const fieldsOk = matching.some(sc =>
          (rule.require.fields ?? []).every(field => {
            const val = (sc as unknown as Record<string, unknown>)[field];
            if (typeof val === 'string') return val.trim().length > 0;
            if (val && typeof val === 'object') return Object.keys(val).length > 0;
            return Boolean(val);
          }),
        );
        if (!matching.length || !fieldsOk) {
          missingRequirement = true;
          diagnostics.push({
            code: 'policy.missing-scenario',
            severity: sev,
            message: `Policy rule "${rule.id}" requires a scenario tagged "${rule.require.scenarioTag}".`,
            repo: repoAlias,
            guide: guide.id,
            rule: rule.id,
          });
        }
      }
      if (rule.require.evidenceKind) {
        const hasEv = guide.steps.some(
          s =>
            reachable.has(s.id) &&
            (s.evidence ?? []).some(id => evById.get(id)?.kind === rule.require.evidenceKind),
        );
        if (!hasEv) {
          missingRequirement = true;
          diagnostics.push({
            code: 'policy.missing-evidence',
            severity: sev,
            message: `Policy rule "${rule.id}" requires linked evidence of kind "${rule.require.evidenceKind}".`,
            repo: repoAlias,
            guide: guide.id,
            rule: rule.id,
          });
        }
      }
    }

    const signalStatus: SignalEvaluationSummary['status'] =
      sev === 'off'
        ? 'off'
        : signalId && totalOccurrences === 0
          ? 'inactive'
          : signalId && totalOccurrences > 0 && undismissedCount === 0
            ? 'dismissed'
            : missingRequirement
              ? 'unsatisfied'
              : 'satisfied';

    signalSummaries.push({
      repo: repoAlias,
      guide: guide.id,
      ruleId: rule.id,
      ...(signalId ? { signalId } : {}),
      ruleOrigin,
      severity: sev,
      allowDismissal,
      status: signalStatus,
      require: rule.require,
      occurrences: boundedOccurrences,
      totalOccurrences,
      undismissedCount,
      evidence: ruleEvidence,
    });
  }

  const signalDismissalSummaries: SignalDismissalSummary[] = [];
  (guide.signals ?? []).forEach((s, sigIdx) => {
    if (s.status !== 'dismissed') return;
    const sigLoc = ptrLoc(`/signals/${sigIdx}`);
    const consumingRules = (policy.effective.rules ?? []).filter(r => r.when?.signal === s.rule);
    const anyRuleAllowsDismissal = consumingRules.some(r => isSignalRuleDismissible(r, teamRuleIds, policy));
    let status: SignalDismissalSummary['status'];
    if (consumingRules.length === 0) {
      status = 'orphan';
    } else if (!anyRuleAllowsDismissal) {
      status = 'forbidden';
    } else {
      const refId =
        typeof s.ref === 'string'
          ? s.ref
          : s.ref.repo === repoAlias && s.ref.guide === guide.id
            ? s.ref.ref
            : null;
      const res = refId ? resolvedRefs.get(refId) : undefined;
      if (!refId || !res || res.status !== 'verified') {
        status = 'unresolved';
      } else if (!s.reason || !s.fingerprint) {
        status = 'stale';
      } else {
        const expectedFp = computeDismissalFingerprint(
          s.rule,
          s.reason,
          projectSelectedRef(guide, refId, resolvedBlocksForFp),
        );
        status = s.fingerprint === expectedFp ? 'valid' : 'stale';
      }
    }
    signalDismissalSummaries.push({
      repo: repoAlias,
      guide: guide.id,
      id: s.id,
      rule: s.rule,
      ref: s.ref,
      ...(s.reason ? { reason: s.reason } : {}),
      status,
      ...(sigLoc.guideLine ? { guideLine: sigLoc.guideLine } : {}),
    });
  });

  return { signalSummaries, signalDismissalSummaries };
}
