import type { CliResult, LockDoc } from '@newview/core';
import { sanitizeTerminalText } from './cliShared.js';

export function formatHumanResult(result: CliResult): string {
  const s = (v: string | undefined | null): string => sanitizeTerminalText(v ?? '');
  const cmdStr = (result.command as string | null) ?? '<invalid>';
  const lines: string[] = [];
  lines.push(`newview ${cmdStr}: ${result.status} (exit ${result.exitCode})`);
  for (const d of result.diagnostics) {
    if (!d) continue;
    const loc = [d.repo ? s(d.repo) : undefined, d.path ? s(d.path) : undefined, d.line ? `L${d.line}` : undefined]
      .filter(Boolean)
      .join(':');
    lines.push(`  [${d.severity}] ${s(d.code)}${loc ? ` (${loc})` : ''}: ${s(d.message)}`);
  }
  if (cmdStr === 'version' && result.data) {
    const data = result.data as { version?: string };
    if (data.version) {
      lines.push(`  ${s(data.version)}`);
    }
  } else if (cmdStr === 'help' && result.data) {
    const data = result.data as { usage?: string };
    if (data.usage) {
      lines.push(sanitizeTerminalText(data.usage, { allowNewlines: true }).trimEnd());
    }
  } else if (result.command === 'check' && result.data) {
    const data = result.data as {
      owners?: Array<{
        repo: string;
        state: string;
        coverage?: {
          eligible: number;
          linked: number;
          fileEvents: number;
          linkedFileEvents: number;
          excluded: Array<{ reason: string; lines: number }>;
        };
      }>;
      unexplained?: Array<{
        repo: string;
        path: string;
        side?: string;
        lines?: [number, number];
        event?: string;
        beforePath?: string;
        afterPath?: string;
      }>;
    };
    for (const o of data.owners ?? []) {
      if (o.coverage) {
        const pct = o.coverage.eligible === 0 ? 'N/A' : `${Math.round((o.coverage.linked / o.coverage.eligible) * 100)}%`;
        const excl = o.coverage.excluded.map(e => `${e.lines} ${s(e.reason)}`).join(', ');
        lines.push(
          `  ${s(o.repo)}: ${pct} (${o.coverage.linked}/${o.coverage.eligible} lines, ${o.coverage.linkedFileEvents}/${o.coverage.fileEvents} file events${excl ? `, excluded: ${excl}` : ''})`,
        );
      } else {
        lines.push(`  ${s(o.repo)}: ${s(o.state)}`);
      }
    }
    if (data.unexplained?.length) {
      lines.push('  Unexplained spans:');
      for (const u of data.unexplained) {
        if (u.event) {
          const move = u.beforePath && u.afterPath ? ` (${s(u.beforePath)} -> ${s(u.afterPath)})` : '';
          lines.push(`    - ${s(u.repo)} ${s(u.path)} [file event: ${s(u.event)}]${move}`);
        } else {
          lines.push(`    - ${s(u.repo)} ${s(u.path)} (${s(u.side ?? 'after')}) lines ${u.lines?.[0] ?? 1}-${u.lines?.[1] ?? 1}`);
        }
      }
    }
  } else if (result.command === 'outline' && result.data) {
    const data = result.data as {
      repo?: string;
      guide?: string;
      flows?: Array<{ id: string; title: string; steps?: unknown[]; sequence?: unknown[] }>;
      steps?: Array<{ id: string; title: string }>;
    };
    lines.push(`  Guide: ${s(data.repo)}/${s(data.guide)}`);
    for (const f of data.flows ?? []) {
      lines.push(`  Flow [${s(f.id)}]: ${s(f.title)}`);
    }
    for (const st of data.steps ?? []) {
      lines.push(`    - ${s(st.id)}: ${s(st.title)}`);
    }
  } else if (result.command === 'step' && result.data) {
    const data = result.data as {
      step?: { id: string; title: string; body?: string };
      blocks?: Array<{ repo: string; ref: string; status: string }>;
    };
    if (data.step) {
      lines.push(`  Step [${s(data.step.id)}]: ${s(data.step.title)}`);
      if (data.step.body) {
        const safeBody = sanitizeTerminalText(data.step.body, { allowNewlines: true })
          .split('\n')
          .map(l => `  ${l}`)
          .join('\n');
        lines.push(safeBody);
      }
    }
    for (const b of data.blocks ?? []) {
      lines.push(`    - ${s(b.repo)}:${s(b.ref)} [${s(b.status)}]`);
    }
  } else if (result.command === 'context' && result.data) {
    const data = result.data as {
      tokenizer?: string;
      counts?: { yaml: number; toon: number };
      fewest?: string;
      format?: string;
      text?: string;
    };
    if (data.counts) {
      lines.push(`  Tokens (${s(data.tokenizer)}): yaml=${data.counts.yaml}, toon=${data.counts.toon} (fewest: ${s(data.fewest)})`);
    }
    if (data.text) {
      lines.push(sanitizeTerminalText(data.text, { allowNewlines: true, preserveTabs: true }));
    }
  } else if (result.command === 'select' && result.data) {
    const data = result.data as {
      repo?: string;
      side?: string;
      selection?: { path: string; blob: string; lines: [number, number]; anchor?: { digest: string } };
    };
    if (data.selection) {
      lines.push(
        `  ${s(data.repo)} (${s(data.side)}) ${s(data.selection.path)}:${data.selection.lines[0]}-${data.selection.lines[1]} blob=${s(data.selection.blob)}${data.selection.anchor ? ` digest=${s(data.selection.anchor.digest)}` : ''}`,
      );
    }
  } else if (result.command === 'diff' && result.data) {
    const data = result.data as {
      files?: Array<{ change: string; before?: { path: string } | null; after?: { path: string } | null }>;
    };
    for (const f of data.files ?? []) {
      lines.push(`  [${s(f.change)}] ${s(f.after?.path ?? f.before?.path ?? '')}`);
    }
  } else if (result.command === 'init' && result.data) {
    const data = result.data as {
      configPath?: string;
      projectId?: string;
      alias?: string;
      guidesDir?: string;
      mode?: string;
      createdFiles?: string[];
      updatedFiles?: string[];
      skippedFiles?: string[];
      lock?: { path: string; blob: string; pinned: boolean };
      skillsInstalled?: string[];
    };
    lines.push(`  Initialized ${s(data.projectId)}/${s(data.alias)} (mode=${s(data.mode)}, guidesDir=${s(data.guidesDir)})`);
    for (const f of data.createdFiles ?? []) {
      lines.push(`  Created: ${s(f)}`);
    }
    for (const f of data.updatedFiles ?? []) {
      lines.push(`  Updated: ${s(f)}`);
    }
    for (const f of data.skippedFiles ?? []) {
      lines.push(`  Skipped (existing): ${s(f)}`);
    }
    if (data.lock) {
      lines.push(`  Policy lock: ${s(data.lock.path)} (${s(data.lock.blob)})${data.lock.pinned ? ' [pinned]' : ''}`);
    }
    if (data.skillsInstalled?.length) {
      lines.push(`  Skills installed: ${data.skillsInstalled.map(p => s(p)).join(', ')}`);
    }
    lines.push(
      '  Next steps: create your first walkthrough under ' +
        s(data.guidesDir) +
        ' (cover ' +
        s(data.configPath) +
        (data.lock ? ` and ${s(data.lock.path)}` : '') +
        ' in your adoption PR step), verify locally with "newview check --draft worktree", and inspect it with "newview review".',
    );
  } else if (result.command === 'dismiss' && result.data) {
    const data = result.data as {
      kind?: string;
      id?: string;
      repo?: string;
      guide?: string;
      rule?: string;
      ref?: string;
      fingerprint?: string;
      snippet?: string;
      written?: boolean;
    };
    lines.push(
      `  ${data.written ? 'Wrote' : 'Computed'} ${s(data.kind)} dismissal for ${s(data.repo)}/${s(data.guide)} (rule=${s(data.rule)}, ref=${s(data.ref)})`,
    );
    lines.push(`  Fingerprint: ${s(data.fingerprint)}`);
    if (data.snippet) {
      lines.push('  YAML entry:');
      for (const ln of sanitizeTerminalText(data.snippet, { allowNewlines: true }).trimEnd().split('\n')) {
        lines.push(`    ${ln}`);
      }
    }
  } else if (result.command === 'hub' && result.data) {
    const data = result.data as {
      running?: boolean;
      stopped?: boolean;
      url?: string;
      port?: number;
      pid?: number;
      version?: string;
    };
    if (data.stopped) {
      lines.push(`  Stopped Newview Hub (pid ${data.pid ?? '?'}, port ${data.port ?? '?'}).`);
    } else if (data.running) {
      lines.push(`  Newview Hub listening at ${s(data.url)} (pid ${data.pid ?? '?'}, v${s(data.version ?? '0.1.0')})`);
    } else {
      lines.push('  Newview Hub is not running.');
    }
  } else if (result.command === 'review' && result.data) {
    const data = result.data as {
      url?: string;
      attached?: boolean;
      repoPath?: string;
      guidePath?: string;
    };
    lines.push(
      `  ${data.attached ? 'Attached to running' : 'Started'} Newview Hub at ${s(data.url)} for ${s(data.repoPath)}${data.guidePath ? ` (${s(data.guidePath)})` : ''}`,
    );
  } else if (
    (result.command === 'policy inspect' || result.command === 'policy verify' || result.command === 'policy lock') &&
    result.data
  ) {
    const data = result.data as {
      state?: string;
      path?: string;
      blob?: string;
      pinned?: boolean;
      configPath?: string;
      snapshot?: LockDoc;
    };
    if (data.path) {
      lines.push(`  Locked: ${s(data.path)} (${s(data.blob)})`);
      if (data.pinned) {
        lines.push(`  Pinned repository.policyLock in ${s(data.configPath ?? '.newview/config.yaml')}`);
      } else {
        lines.push('  Next step — add under repository in .newview/config.yaml (or re-run with --pin):');
        lines.push('    policyLock:');
        lines.push(`      lock: ${s(data.path)}`);
        lines.push(`      blob: "${s(data.blob)}"`);
      }
    } else if (data.state) {
      const snap = data.snapshot;
      lines.push(
        `  State: ${s(data.state)}${snap?.project?.id ? ` (${s(snap.project.id)}/${s(snap.repository?.alias)})` : ''}`,
      );
      if (snap) {
        const srcDesc =
          'builtin' in snap.source
            ? `builtin:${s(snap.source.builtin)}`
            : `${s(snap.source.repo ?? snap.source.remote ?? 'git')}@${s(snap.source.revision.slice(0, 7))}:${s(snap.source.path)}`;
        lines.push(`  Effective template: ${s(snap.effective.id)}@${s(snap.effective.version)} (source: ${srcDesc})`);
        if (snap.effective.coverage) {
          const c = snap.effective.coverage;
          lines.push(
            `  Coverage: local=${s(c.severity.local)}, ci=${s(c.severity.ci)} (allowRepositoryOverride=${c.allowRepositoryOverride === true})`,
          );
        }
        if (snap.effective.rules?.length) {
          lines.push('  Requirements:');
          for (const r of snap.effective.rules) {
            const cond = r.when?.signal ? `when signal=${s(r.when.signal)}` : 'always';
            lines.push(`    - ${s(r.id)} (${cond}): local=${s(r.severity.local)}, ci=${s(r.severity.ci)}`);
          }
        }
        if (snap.appliedOverrides?.length) {
          lines.push('  Overrides:');
          for (const ov of snap.appliedOverrides) {
            lines.push(
              `    - [${s(ov.layer)}] ${s(ov.rule)}: ${[ov.severity.local ? `local=${s(ov.severity.local)}` : '', ov.severity.ci ? `ci=${s(ov.severity.ci)}` : ''].filter(Boolean).join(', ')}`,
            );
          }
        }
        if (snap.effective.exclusions?.length) {
          lines.push('  Exclusions:');
          for (const ex of snap.effective.exclusions) {
            lines.push(`    - ${s(ex.id)} (${s(ex.kind)}): ${ex.paths.map(p => s(p)).join(', ')}`);
          }
        }
        if (snap.origins && Object.keys(snap.origins).length) {
          lines.push('  Origins:');
          for (const [ptr, orig] of Object.entries(snap.origins)) {
            lines.push(`    - ${s(ptr)}: ${s(orig)}`);
          }
        }
      }
    }
  } else if (result.command === 'index query' && result.data) {
    const data = result.data as {
      matches?: Array<{
        basis: string;
        resolution: string;
        summary: string;
        reason?: string;
        target?: { repo?: string; guide?: string; step?: string };
      }>;
    };
    for (const m of data.matches ?? []) {
      const reasonSuffix = m.reason ? ` (${s(m.reason)})` : '';
      lines.push(
        `  [${s(m.resolution)}/${s(m.basis)}] ${s(m.target?.repo ?? '')}/${s(m.target?.guide ?? '')}${m.target?.step ? `#${s(m.target.step)}` : ''}: ${s(m.summary)}${reasonSuffix}`,
      );
    }
  } else if (result.command === 'index build' && result.data) {
    const data = result.data as { generations?: Array<{ repo: string; tip: string; guides: number }> };
    for (const g of data.generations ?? []) {
      lines.push(`  Indexed ${s(g.repo)} @ ${s(g.tip.slice(0, 7))} (${g.guides} guides)`);
    }
  }
  return lines.join('\n') + '\n';
}
