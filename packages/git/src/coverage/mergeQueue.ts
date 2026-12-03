import {
  computeExclusionFingerprint,
  computeReachableSteps,
  digestLines,
  expandRef,
  extractProjectSettingsFromLock,
  loadV1,
  matchGlob,
  projectSelectedRef,
  resolveEffectivePolicy,
  type ClonesDoc,
  type Diagnostic,
  type ExclusionRule,
  type GuideDoc,
  type MergeQueueManifest,
  type OwnerCheckSummary,
  type ResolvedBlockInput,
  type UnexplainedSpan,
} from '@newview/core';
import { listTreePaths, readBlobsBatch, resolveCommit } from '../exec.js';
import { computeCommitDiff } from '../diff.js';
import { resolveFileRefInDiff, resolveTextSideInTarget } from '../relocate.js';
import { buildUnexplainedFileEventSpan, FileSideIntervals, LineIntervalSet } from './intervals.js';
import { readConfigAndPolicyFromTree } from './policy.js';
import { runCheck, type CheckOutcome } from './check.js';

/**
 * Full merge-queue validation (PR #2 Finding #03):
 * 1) Validates each participant PR independently against its own net comparison and binds member.guide
 * 2) Validates guide ID uniqueness, ref resolution against the combined group tree, cross-guide links,
 *    and combined coverage at baseRef..headRef using compact line intervals.
 */
export function runMergeQueueCheck(
  cwd: string,
  baseRef: string,
  headRef: string,
  policyRef: string,
  manifest: MergeQueueManifest,
  clones?: ClonesDoc | null,
): CheckOutcome {
  const diagnostics: Diagnostic[] = [];
  const owners: OwnerCheckSummary[] = [];
  const unexplained: UnexplainedSpan[] = [];

  const targetCommit = resolveCommit(cwd, policyRef);
  const groupBase = resolveCommit(cwd, baseRef);
  const groupHead = resolveCommit(cwd, headRef);
  if (!targetCommit || !groupBase || !groupHead) {
    return {
      status: 'input-error',
      exitCode: 2,
      diagnostics: [
        {
          code: 'git.group-unavailable',
          severity: 'error',
          message: 'Unable to resolve merge-queue target, base, or group head commit.',
        },
      ],
    };
  }

  const seenPr = new Set<string>();
  const memberGuides = new Map<string, { member: MergeQueueManifest['participants'][number] }>();

  for (const member of manifest.participants) {
    const prKey = `${member.repo}#${member.number}`;
    if (seenPr.has(prKey)) {
      return {
        status: 'input-error',
        exitCode: 2,
        diagnostics: [
          {
            code: 'merge-queue.duplicate-member',
            severity: 'error',
            message: `Duplicate participant ${prKey} in merge-queue manifest.`,
            repo: member.repo,
          },
        ],
      };
    }
    seenPr.add(prKey);

    const res = runCheck({
      cwd,
      env: 'ci',
      baseRef: member.base,
      headRef: member.head,
      policyRef: targetCommit,
      repoAlias: member.repo,
      clones,
    });
    diagnostics.push(...res.diagnostics);
    if (res.data) {
      owners.push(...res.data.owners);
      unexplained.push(...res.data.unexplained);
    }

    const discoveredGuideId = res.data?.owners.find(o => o.repo === member.repo)?.guide;
    if (discoveredGuideId && discoveredGuideId !== member.guide) {
      diagnostics.push({
        code: 'merge-queue.guide-mismatch',
        severity: 'error',
        message: `PR #${member.number} declared guide "${member.guide}", but its net change introduces guide "${discoveredGuideId}".`,
        repo: member.repo,
        guide: discoveredGuideId,
      });
    } else if (!discoveredGuideId && !res.diagnostics.some(d => d.severity === 'error')) {
      diagnostics.push({
        code: 'merge-queue.guide-mismatch',
        severity: 'error',
        message: `PR #${member.number} declared guide "${member.guide}", but no guide was verified for that PR.`,
        repo: member.repo,
        guide: member.guide,
      });
    }

    memberGuides.set(`${member.repo}\0${member.guide}`, { member });
  }

  const targetPolicy = readConfigAndPolicyFromTree(cwd, targetCommit, clones);
  const groupHeadTree = new Map(listTreePaths(cwd, groupHead).map(e => [e.path, e]));
  const groupBaseTree = new Map(listTreePaths(cwd, groupBase).map(e => [e.path, e]));
  const guidesPrefix = targetPolicy.guidesDir.endsWith('/')
    ? targetPolicy.guidesDir
    : `${targetPolicy.guidesDir}/`;

  const combinedDiff = computeCommitDiff(cwd, targetPolicy.repoAlias, groupBase, groupHead, {
    policyRef: targetCommit,
  });
  const touchedGuidePathsInGroup = new Set<string>();
  for (const f of combinedDiff.files) {
    if (f.after?.path.startsWith(guidesPrefix) && f.after.path.endsWith('.newview.yaml')) {
      touchedGuidePathsInGroup.add(f.after.path);
    }
  }

  const guideEntries = [...groupHeadTree.values()].filter(
    e => e.path.startsWith(guidesPrefix) && e.path.endsWith('.newview.yaml'),
  );
  const guideBlobs = readBlobsBatch(cwd, guideEntries.map(e => e.oid));
  const seenGuideIds = new Map<string, string>();
  const parsedCombinedGuidesById = new Map<string, { path: string; doc: GuideDoc }>();

  for (const entry of guideEntries) {
    const bytes = guideBlobs.get(entry.oid);
    if (!bytes) continue;
    const touchedByGroup = touchedGuidePathsInGroup.has(entry.path);
    try {
      const doc = loadV1<GuideDoc>('guide', bytes);
      const key = `${doc.repo}\0${doc.id}`;
      const existing = seenGuideIds.get(key);
      if (existing) {
        const involvesMember =
          memberGuides.has(key) || touchedByGroup || touchedGuidePathsInGroup.has(existing);
        diagnostics.push({
          code: 'merge-queue.guide-id-collision',
          severity: involvesMember ? 'error' : 'warning',
          message: `Duplicate guide ID "${doc.id}" in combined merge-queue tree: "${existing}" and "${entry.path}".`,
          repo: doc.repo,
          path: entry.path,
          guide: doc.id,
        });
      } else {
        seenGuideIds.set(key, entry.path);
        parsedCombinedGuidesById.set(key, { path: entry.path, doc });
      }
    } catch (err) {
      diagnostics.push({
        code: 'guide.invalid',
        severity: touchedByGroup ? 'error' : 'warning',
        message: `Invalid guide "${entry.path}" in combined merge-queue tree: ${(err as Error).message}`,
        path: entry.path,
      });
    }
  }

  if (combinedDiff.unreadableBlobs.length > 0) {
    diagnostics.push({
      code: 'git.blob-unavailable',
      severity: 'error',
      message: `Combined merge-queue diff is incomplete: ${combinedDiff.unreadableBlobs.length} blob(s) could not be read.`,
      repo: targetPolicy.repoAlias,
    });
  }
  const combinedBlobCache = new Map<string, Buffer | null>();
  for (const f of combinedDiff.files) {
    if (f.after?.bytes) combinedBlobCache.set(f.after.object, f.after.bytes);
    if (f.before?.bytes) combinedBlobCache.set(f.before.object, f.before.bytes);
  }

  const extraOids = new Set<string>();
  for (const [guideKey] of memberGuides) {
    const entry = parsedCombinedGuidesById.get(guideKey);
    if (!entry) continue;
    const { doc } = entry;
    for (const rawRef of Object.values(doc.refs ?? {})) {
      const exp = expandRef(doc, rawRef);
      if (exp.kind !== 'text' || exp.repo !== doc.repo) continue;
      const aOid = exp.after ? groupHeadTree.get(exp.after.path)?.oid : undefined;
      const bOid = exp.before ? groupBaseTree.get(exp.before.path)?.oid : undefined;
      if (aOid && !combinedBlobCache.has(aOid)) extraOids.add(aOid);
      if (exp.after && aOid && exp.after.blob !== aOid && !combinedBlobCache.has(exp.after.blob)) {
        extraOids.add(exp.after.blob);
      }
      if (bOid && !combinedBlobCache.has(bOid)) extraOids.add(bOid);
      if (exp.before && bOid && exp.before.blob !== bOid && !combinedBlobCache.has(exp.before.blob)) {
        extraOids.add(exp.before.blob);
      }
    }
  }
  if (extraOids.size > 0) {
    const batch = readBlobsBatch(cwd, extraOids);
    for (const oid of extraOids) combinedBlobCache.set(oid, batch.get(oid) ?? null);
  }

  const combinedEffectiveTeam = targetPolicy.lock
    ? ('builtin' in targetPolicy.lock.source ? undefined : (targetPolicy.lock.teamTemplate ?? targetPolicy.lock.effective))
    : targetPolicy.teamTemplate;
  let combinedExclusions: ExclusionRule[] = [];
  let combinedCoverageSev: 'off' | 'warning' | 'error' = 'error';
  let combinedAllowAuthorClassifications = true;
  try {
    const combinedCatalogSettings =
      targetPolicy.catalogSettings ??
      (targetPolicy.config?.project.from && targetPolicy.sourceUnavailable && targetPolicy.lock
        ? extractProjectSettingsFromLock(targetPolicy.lock)
        : undefined);
    const resolvedCombinedPolicy = targetPolicy.config
      ? resolveEffectivePolicy(targetPolicy.config, combinedEffectiveTeam, {
          catalogSettings: combinedCatalogSettings,
        })
      : resolveEffectivePolicy({
          schemaVersion: 1,
          project: { id: targetPolicy.repoAlias, repositories: { [targetPolicy.repoAlias]: {} } },
          repository: { alias: targetPolicy.repoAlias },
        });
    combinedExclusions = resolvedCombinedPolicy.exclusions;
    combinedCoverageSev = resolvedCombinedPolicy.effective.coverage?.severity.ci ?? 'error';
    combinedAllowAuthorClassifications = resolvedCombinedPolicy.allowAuthorClassifications;
  } catch {
    // Keep default error severity
  }

  const combinedLinkedUnits = new FileSideIntervals();
  const combinedLinkedFileEvents = new Set<string>();
  const combinedExcludedLines = new FileSideIntervals();
  const combinedExcludedFileEvents = new Set<string>();
  const memberGuidePaths = new Set<string>();

  for (const [guideKey, { member }] of memberGuides) {
    const found = parsedCombinedGuidesById.get(guideKey);
    if (!found) {
      diagnostics.push({
        code: 'merge-queue.member-guide-missing',
        severity: 'error',
        message: `PR #${member.number} declared guide "${member.guide}" is absent or invalid at combined merge-queue head.`,
        repo: member.repo,
        guide: member.guide,
      });
      continue;
    }
    const { path: guidePath, doc } = found;
    memberGuidePaths.add(guidePath);

    const checkCrossGuideTarget = (
      kind: 'ref' | 'step' | 'flow' | 'plan',
      target: { repo: string; guide: string; id: string },
      stepId?: string,
    ) => {
      if (target.repo !== doc.repo || target.guide === doc.id) return;
      const other = parsedCombinedGuidesById.get(`${target.repo}\0${target.guide}`);
      let exists = false;
      if (other) {
        if (kind === 'ref') exists = Boolean(other.doc.refs?.[target.id]);
        else if (kind === 'step') exists = other.doc.steps.some(s => s.id === target.id);
        else if (kind === 'flow') exists = (other.doc.flows ?? []).some(f => f.id === target.id);
        else if (kind === 'plan') exists = (other.doc.tryLocally ?? []).some(p => p.id === target.id);
      }
      if (!exists) {
        diagnostics.push({
          code: 'merge-queue.cross-guide-broken',
          severity: 'error',
          message: `PR #${member.number} (${doc.id}) references missing same-repo ${kind} target "${target.guide}:${target.id}" at combined merge-queue head.`,
          repo: member.repo,
          path: guidePath,
          guide: doc.id,
          ...(stepId ? { step: stepId } : {}),
        });
      }
    };

    for (const flow of doc.flows ?? []) {
      for (const st of flow.steps ?? []) {
        if (typeof st === 'object') checkCrossGuideTarget('step', { repo: st.repo, guide: st.guide, id: st.step });
      }
      for (const seq of flow.sequence ?? []) {
        if (typeof seq === 'object') checkCrossGuideTarget('flow', { repo: seq.repo, guide: seq.guide, id: seq.flow });
      }
    }
    for (const ev of doc.evidence ?? []) {
      if (typeof ev.ref === 'object') {
        checkCrossGuideTarget('ref', { repo: ev.ref.repo, guide: ev.ref.guide, id: ev.ref.ref });
      }
    }
    for (const node of doc.architecture?.nodes ?? []) {
      const t = node.target;
      if (t.repo === doc.repo && t.guide !== doc.id) {
        checkCrossGuideTarget('step', { repo: t.repo, guide: t.guide, id: t.step });
        checkCrossGuideTarget('ref', { repo: t.repo, guide: t.guide, id: t.ref });
      }
    }
    for (const plan of doc.tryLocally ?? []) {
      for (const action of plan.actions ?? []) {
        if ('plan' in action) {
          checkCrossGuideTarget('plan', { repo: action.repo, guide: action.guide, id: action.plan });
        }
      }
    }

    const { reachable } = computeReachableSteps(doc);
    const reachableChangeRefIds = new Set<string>();
    for (const step of doc.steps) {
      if (step.next && typeof step.next === 'object') {
        checkCrossGuideTarget('step', { repo: step.next.repo, guide: step.next.guide, id: step.next.step }, step.id);
      }
      for (const ch of step.branch?.choices ?? []) {
        if (ch.to && typeof ch.to === 'object') {
          checkCrossGuideTarget('step', { repo: ch.to.repo, guide: ch.to.guide, id: ch.to.step }, step.id);
        }
      }
      for (const rf of step.relatedFlows ?? []) {
        if (typeof rf === 'object') {
          checkCrossGuideTarget('flow', { repo: rf.repo, guide: rf.guide, id: rf.flow }, step.id);
        }
      }
      const targets = step.refs
        ? step.refs
        : (step.content ?? [])
            .filter((i): i is { ref: string | { repo: string; guide: string; ref: string } } => 'ref' in i)
            .map(i => i.ref);
      for (const target of targets) {
        if (typeof target === 'object' && target.repo === doc.repo && target.guide !== doc.id) {
          checkCrossGuideTarget('ref', { repo: target.repo, guide: target.guide, id: target.ref }, step.id);
        } else if (reachable.has(step.id)) {
          const localId = typeof target === 'string' ? target : target.repo === doc.repo && target.guide === doc.id ? target.ref : null;
          if (localId) reachableChangeRefIds.add(localId);
        }
      }
    }

    const memberResolvedRefs = new Map<
      string,
      {
        kind: 'text' | 'file';
        verified: boolean;
        before?: { path: string; lines: [number, number]; digest?: string; occurrence?: number };
        after?: { path: string; lines: [number, number]; digest?: string; occurrence?: number };
      }
    >();
    const memberFpMap = new Map<string, ResolvedBlockInput>();

    for (const [refId, rawRef] of Object.entries(doc.refs ?? {})) {
      const exp = expandRef(doc, rawRef);
      if (exp.repo !== doc.repo) continue;
      if (exp.kind === 'file') {
        const fres = resolveFileRefInDiff(cwd, exp, combinedDiff.files, groupBase, groupHead);
        memberResolvedRefs.set(refId, { kind: 'file', verified: fres.status === 'verified' });
        if (fres.status !== 'verified') {
          diagnostics.push({
            code: 'merge-queue.combined-ref-broken',
            severity: 'error',
            message: `PR #${member.number} (${doc.id}) file reference "${refId}" failed at combined merge-queue head: ${fres.reason ?? fres.status}`,
            repo: member.repo,
            path: exp.after?.path ?? exp.before?.path ?? guidePath,
            guide: doc.id,
          });
        } else if (exp.role === 'change' && reachableChangeRefIds.has(refId)) {
          const p = exp.after?.path ?? exp.before?.path ?? '';
          for (const ev of fres.matchedEvents) combinedLinkedFileEvents.add(`${p}\0${ev}`);
        }
        continue;
      }

      let afterVerified: { path: string; lines: [number, number]; digest?: string; occurrence?: number } | null = null;
      let beforeVerified: { path: string; lines: [number, number]; digest?: string; occurrence?: number } | null = null;
      let bothOk = true;

      if (exp.after) {
        const aOid = groupHeadTree.get(exp.after.path)?.oid ?? null;
        const aBytes = aOid ? (combinedBlobCache.get(aOid) ?? null) : null;
        const res = resolveTextSideInTarget(cwd, exp.after, exp.after.path, aOid, aBytes, combinedBlobCache);
        if (res.status !== 'verified' || !res.lines) {
          bothOk = false;
          diagnostics.push({
            code: 'merge-queue.combined-ref-broken',
            severity: 'error',
            message: `PR #${member.number} (${doc.id}) reference "${refId}" (after) broke at combined merge-queue head: ${res.reason ?? res.status}`,
            repo: member.repo,
            path: exp.after.path,
            side: 'after',
            guide: doc.id,
          });
        } else {
          afterVerified = {
            path: res.path,
            lines: res.lines,
            digest: res.selectedLines ? digestLines(res.selectedLines) : exp.after.anchor?.digest,
            occurrence: res.occurrence ?? 1,
          };
        }
      }
      if (exp.before) {
        const bOid = groupBaseTree.get(exp.before.path)?.oid ?? null;
        const bBytes = bOid ? (combinedBlobCache.get(bOid) ?? null) : null;
        const res = resolveTextSideInTarget(cwd, exp.before, exp.before.path, bOid, bBytes, combinedBlobCache);
        if (res.status !== 'verified' || !res.lines) {
          bothOk = false;
          diagnostics.push({
            code: 'merge-queue.combined-ref-broken',
            severity: 'error',
            message: `PR #${member.number} (${doc.id}) reference "${refId}" (before) broke against combined merge-queue base: ${res.reason ?? res.status}`,
            repo: member.repo,
            path: exp.before.path,
            side: 'before',
            guide: doc.id,
          });
        } else {
          beforeVerified = {
            path: res.path,
            lines: res.lines,
            digest: res.selectedLines ? digestLines(res.selectedLines) : exp.before.anchor?.digest,
            occurrence: res.occurrence ?? 1,
          };
        }
      }

      memberResolvedRefs.set(refId, {
        kind: 'text',
        verified: bothOk,
        ...(beforeVerified ? { before: beforeVerified } : {}),
        ...(afterVerified ? { after: afterVerified } : {}),
      });
      if (bothOk) {
        memberFpMap.set(refId, {
          before: beforeVerified?.digest
            ? { digest: beforeVerified.digest, occurrence: beforeVerified.occurrence ?? 1, path: beforeVerified.path }
            : null,
          after: afterVerified?.digest
            ? { digest: afterVerified.digest, occurrence: afterVerified.occurrence ?? 1, path: afterVerified.path }
            : null,
        });
      }

      if (bothOk && exp.role === 'change' && reachableChangeRefIds.has(refId)) {
        if (afterVerified) {
          combinedLinkedUnits
            .getOrCreate(afterVerified.path, 'after')
            .addRange(afterVerified.lines[0], afterVerified.lines[1]);
        }
        if (beforeVerified) {
          combinedLinkedUnits
            .getOrCreate(beforeVerified.path, 'before')
            .addRange(beforeVerified.lines[0], beforeVerified.lines[1]);
        }
      }
    }

    if (combinedAllowAuthorClassifications) {
      for (const mark of doc.classifications ?? []) {
        const res = memberResolvedRefs.get(mark.ref);
        if (!res?.verified) continue;
        if (mark.kind === 'test-generated') {
          const rawRef = doc.refs?.[mark.ref];
          if (!rawRef || rawRef.kind !== 'file') continue;
          const matchEntry = combinedDiff.files.find(entry => {
            const beforeOk =
              (rawRef.before === null && entry.before === null) ||
              (rawRef.before !== null && entry.before !== null && rawRef.before.path === entry.before.path);
            const afterOk =
              (rawRef.after === null && entry.after === null) ||
              (rawRef.after !== null && entry.after !== null && rawRef.after.path === entry.after.path);
            return beforeOk && afterOk;
          });
          const checkBefore = !mark.side || mark.side === 'before';
          const checkAfter = !mark.side || mark.side === 'after';
          const beforeOk =
            !checkBefore ||
            !rawRef.before ||
            (matchEntry?.before?.path === rawRef.before.path &&
              matchEntry?.before?.mode === rawRef.before.mode &&
              matchEntry?.before?.object === rawRef.before.object);
          const afterOk =
            !checkAfter ||
            !rawRef.after ||
            (matchEntry?.after?.path === rawRef.after.path &&
              matchEntry?.after?.mode === rawRef.after.mode &&
              matchEntry?.after?.object === rawRef.after.object);
          if (!matchEntry || !beforeOk || !afterOk) continue;
          const canonicalPath = matchEntry.after?.path ?? matchEntry.before?.path ?? '';
          for (const ev of matchEntry.fileEvents) {
            combinedExcludedFileEvents.add(`${canonicalPath}\0${ev}`);
          }
          for (const h of matchEntry.hunks) {
            if (checkAfter && h.newCount > 0 && matchEntry.after) {
              combinedExcludedLines
                .getOrCreate(matchEntry.after.path, 'after')
                .addRange(h.newStart, h.newStart + h.newCount - 1);
            }
            if (checkBefore && h.oldCount > 0 && matchEntry.before) {
              combinedExcludedLines
                .getOrCreate(matchEntry.before.path, 'before')
                .addRange(h.oldStart, h.oldStart + h.oldCount - 1);
            }
          }
        } else {
          for (const [side, info] of [
            ['before', res.before],
            ['after', res.after],
          ] as const) {
            if (!info || (mark.side && mark.side !== side)) continue;
            combinedExcludedLines.getOrCreate(info.path, side).addRange(info.lines[0], info.lines[1]);
          }
        }
      }
    }

    for (const excl of doc.exclusions ?? []) {
      const rule = combinedExclusions.find(r => r.id === excl.rule && r.kind === 'manual');
      const res = memberResolvedRefs.get(excl.ref);
      if (!rule || !res?.verified) continue;
      const expectedFp = computeExclusionFingerprint(
        excl.rule,
        excl.reason,
        projectSelectedRef(doc, excl.ref, memberFpMap),
      );
      if (excl.fingerprint !== expectedFp) continue;
      for (const [side, info] of [
        ['before', res.before],
        ['after', res.after],
      ] as const) {
        if (!info || !matchGlob(info.path, rule.paths, rule.excludePaths)) continue;
        combinedExcludedLines.getOrCreate(info.path, side).addRange(info.lines[0], info.lines[1]);
      }
    }
  }

  const combinedUnexplainedIntervals = new FileSideIntervals();
  let combinedEligible = 0;
  let combinedLinked = 0;
  let combinedFileEvents = 0;
  let combinedLinkedFe = 0;
  let combinedUnpairedOld = 0;

  for (const f of combinedDiff.files) {
    const canonicalPath = f.after?.path ?? f.before?.path ?? '';
    if (memberGuidePaths.has(canonicalPath)) continue;
    const existingPaths = [f.before?.path, f.after?.path].filter((p): p is string => Boolean(p));
    const feAutoExcluded = combinedExclusions.some(
      r => r.kind !== 'manual' && existingPaths.length > 0 && existingPaths.every(p => matchGlob(p, r.paths, r.excludePaths)),
    );
    if (!feAutoExcluded) {
      for (const ev of f.fileEvents) {
        const ek = `${canonicalPath}\0${ev}`;
        if (combinedExcludedFileEvents.has(ek)) continue;
        combinedFileEvents++;
        if (combinedLinkedFileEvents.has(ek)) {
          combinedLinkedFe++;
        } else {
          unexplained.push(buildUnexplainedFileEventSpan(targetPolicy.repoAlias, f, ev));
        }
      }
    }
    const afterAutoExcluded =
      Boolean(f.after) &&
      combinedExclusions.some(r => r.kind !== 'manual' && matchGlob(f.after!.path, r.paths, r.excludePaths));
    const beforeAutoExcluded =
      Boolean(f.before) &&
      combinedExclusions.some(r => r.kind !== 'manual' && matchGlob(f.before!.path, r.paths, r.excludePaths));

    for (const h of f.hunks) {
      const survivingAfter =
        !afterAutoExcluded && h.newCount > 0 && f.after
          ? LineIntervalSet.fromRange(h.newStart, h.newStart + h.newCount - 1).subtract(
              combinedExcludedLines.get(f.after.path, 'after'),
            )
          : undefined;
      const survivingBefore =
        !beforeAutoExcluded && h.oldCount > 0 && f.before
          ? LineIntervalSet.fromRange(h.oldStart, h.oldStart + h.oldCount - 1).subtract(
              combinedExcludedLines.get(f.before.path, 'before'),
            )
          : undefined;

      if (survivingAfter && !survivingAfter.isEmpty() && f.after) {
        const saCount = survivingAfter.countLines();
        combinedEligible += saCount;
        const linkedAfter = combinedLinkedUnits.get(f.after.path, 'after');
        const remAfter = survivingAfter.subtract(linkedAfter);
        const remAfterCount = remAfter.countLines();
        combinedLinked += saCount - remAfterCount;
        if (remAfterCount > 0) {
          combinedUnexplainedIntervals.getOrCreate(f.after.path, 'after').addSet(remAfter);
        }

        if (survivingBefore && !survivingBefore.isEmpty() && f.before) {
          const linkedBefore = combinedLinkedUnits.get(f.before.path, 'before');
          const remBefore = survivingBefore.subtract(linkedBefore);
          const remBeforeCount = remBefore.countLines();
          if (remBeforeCount > 0) {
            combinedUnpairedOld += remBeforeCount;
            combinedUnexplainedIntervals.getOrCreate(f.before.path, 'before').addSet(remBefore);
          }
        }
      } else if (survivingBefore && !survivingBefore.isEmpty() && f.before) {
        const sbCount = survivingBefore.countLines();
        combinedEligible += sbCount;
        const linkedBefore = combinedLinkedUnits.get(f.before.path, 'before');
        const remBefore = survivingBefore.subtract(linkedBefore);
        const remBeforeCount = remBefore.countLines();
        combinedLinked += sbCount - remBeforeCount;
        if (remBeforeCount > 0) {
          combinedUnexplainedIntervals.getOrCreate(f.before.path, 'before').addSet(remBefore);
        }
      }
    }
  }

  for (const { path, side, set } of combinedUnexplainedIntervals.entries()) {
    for (const range of set.toRanges()) {
      const dup = unexplained.some(
        u =>
          u.repo === targetPolicy.repoAlias &&
          u.path === path &&
          u.side === side &&
          u.lines?.[0] === range[0] &&
          u.lines?.[1] === range[1],
      );
      if (!dup) {
        unexplained.push({ repo: targetPolicy.repoAlias, path, side, lines: range });
      }
    }
  }

  if (
    combinedCoverageSev !== 'off' &&
    (combinedLinked < combinedEligible || combinedLinkedFe < combinedFileEvents || combinedUnpairedOld > 0)
  ) {
    diagnostics.push({
      code: 'coverage.pending',
      severity: combinedCoverageSev,
      message: `Combined merge-queue tree has unexplained changes: ${combinedEligible - combinedLinked} code lines, ${combinedFileEvents - combinedLinkedFe} file events, ${combinedUnpairedOld} unpaired removed lines.`,
      repo: targetPolicy.repoAlias,
    });
  }

  owners.push({
    repo: targetPolicy.repoAlias,
    state: combinedDiff.unreadableBlobs.length > 0 ? 'partial' : 'verified',
    scope: combinedDiff.scope,
    coverage: {
      eligible: combinedEligible,
      linked: combinedLinked,
      fileEvents: combinedFileEvents,
      linkedFileEvents: combinedLinkedFe,
      excluded: [],
    },
  });

  const hasErrors = diagnostics.some(d => d.severity === 'error');
  const hasWarnings = diagnostics.some(d => d.severity === 'warning');
  return {
    status: hasErrors ? 'failed' : hasWarnings ? 'partial' : 'ok',
    exitCode: hasErrors ? 1 : 0,
    diagnostics,
    data: { owners, unexplained },
  };
}
