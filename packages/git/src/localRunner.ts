import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { redactText } from '@newview/core';
import { isInsideRoot, resolveTaskkillBinary } from './exec.js';
import type { ResolvedCatalogCommand, ResolvedLocalPlan, ResolvedSetupStep } from './localSetup.js';

function isSameCanonicalDir(canonA: string, canonB: string): boolean {
  if (process.platform === 'win32') {
    return (
      canonA.replace(/^[a-z]:/, m => m.toUpperCase()) ===
      canonB.replace(/^[a-z]:/, m => m.toUpperCase())
    );
  }
  return canonA === canonB;
}

/**
 * Resolves and verifies that a step/probe/diagnostic working directory (`subCwd` relative to `baseCwd`)
 * exists, is a directory, and canonicalizes via `realpathSync` inside `realpathSync(baseCwd)` before `spawn()`.
 */
function resolveConfinedRunnerWorkDir(
  baseCwd: string,
  subCwd?: string,
): { ok: true; workDir: string } | { ok: false; reason: string } {
  if (!baseCwd || baseCwd.includes('\0') || !existsSync(baseCwd)) {
    return { ok: false, reason: `Working directory "${baseCwd}" does not exist.` };
  }
  let canonBase: string;
  try {
    canonBase = realpathSync(baseCwd);
    if (!statSync(canonBase).isDirectory()) {
      return { ok: false, reason: `Working directory "${baseCwd}" is not a directory.` };
    }
  } catch {
    return { ok: false, reason: `Unable to resolve working directory "${baseCwd}".` };
  }
  if (!subCwd) {
    return { ok: true, workDir: canonBase };
  }
  if (subCwd.includes('\0') || isAbsolute(subCwd) || /^[A-Za-z]:/.test(subCwd) || subCwd.startsWith('\\')) {
    return {
      ok: false,
      reason: `Refused working directory "${subCwd}" escaping repository root "${baseCwd}".`,
    };
  }
  const candidate = join(baseCwd, subCwd);
  if (!existsSync(candidate)) {
    return { ok: false, reason: `Working directory "${candidate}" does not exist.` };
  }
  let canonTarget: string;
  try {
    canonTarget = realpathSync(candidate);
    if (!statSync(canonTarget).isDirectory()) {
      return { ok: false, reason: `Working directory "${candidate}" is not a directory.` };
    }
  } catch {
    return { ok: false, reason: `Unable to resolve working directory "${candidate}".` };
  }
  if (!isSameCanonicalDir(canonBase, canonTarget) && !isInsideRoot(canonBase, canonTarget)) {
    return {
      ok: false,
      reason: `Refused working directory "${candidate}" escaping repository root "${baseCwd}".`,
    };
  }
  return { ok: true, workDir: canonTarget };
}

export type ActionRunStatus =
  | 'idle'
  | 'starting'
  | 'ready'
  | 'awaiting-manual'
  | 'confirmed-manually'
  | 'succeeded'
  | 'failed'
  | 'blocked'
  | 'stopped';

export interface ActionRunState {
  key: string;
  status: ActionRunStatus;
  exitCode?: number | null;
  reason?: string;
  outputTail: string[];
}

export interface SiblingGrant {
  alias: string;
  resolvedDir: string;
}

export interface RunPlanResult {
  ok: boolean;
  /** First missing sibling grant (backwards compatibility). */
  grantRequired?: SiblingGrant;
  /** All distinct missing sibling checkout grants needed for the requested batch (4-20). */
  grantsRequired?: SiblingGrant[];
  /** Unselected or unready prerequisites blocking execution (4-11). */
  missingPrerequisites?: string[];
  states: Record<string, ActionRunState>;
}

export interface StopProcessesResult {
  ok: boolean;
  failedKeys: Array<{ key: string; reason: string }>;
}

export interface RunnerChangeEvent {
  scopeKey: string;
  key?: string;
  kind: 'state' | 'output' | 'grant' | 'reset';
  runningServicesCount: number;
}

const MAX_LOG_LINES = 80;
const MAX_WORKBENCH_LOG_LINES = 200;
const ALLOWED_WORKBENCH_ENV_KEY_RE = /^NEWVIEW_ACTION_PARAM_[A-Z0-9_]+$/;
const MAX_PENDING_LINE_BYTES = 64 * 1024;
const MAX_PEM_BODY_LINES = 4096;
const MAX_TIMEOUT_MS = 2_147_483_647;
const FINITE_EXIT_DRAIN_MS = 250;
const STOP_BATCH_JOIN_TIMEOUT_MS = 5_000;
const DEFAULT_SCOPE = 'default';
const UNSAFE_CMD_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

function clampTimeoutMs(timeoutSeconds: number | undefined): number {
  const sec = typeof timeoutSeconds === 'number' && Number.isFinite(timeoutSeconds) ? timeoutSeconds : 30;
  return Math.min(MAX_TIMEOUT_MS, Math.max(1000, Math.floor(sec * 1000)));
}

function isPemBodyLine(line: string, linePrefix = ''): boolean {
  let candidate = line;
  if (linePrefix && candidate.startsWith(linePrefix)) {
    candidate = candidate.slice(linePrefix.length);
  } else {
    // N235: Strip common process-multiplexer prefixes (`api-1 | `, `[web] `, `web:dev: `) before classifying PEM body lines
    const mux = /^(?:[A-Za-z0-9_.\-[\]:@ /]{1,64}(?:\|\s+|\s+\|\s+))/.exec(candidate);
    if (mux) candidate = candidate.slice(mux[0].length);
  }
  const trimmed = candidate.trim();
  if (trimmed.length === 0) return true;
  if (/^(?:Proc-Type|DEK-Info|Version|Comment|MessageID|Hash):/i.test(trimmed)) return true;
  if (/^[A-Za-z0-9+/=_-]+$/.test(trimmed)) return true;
  // Fail-closed: any line carrying a long base64-like run (>=40 chars) inside an open PEM block stays redacted
  if (/[A-Za-z0-9+/=]{40,}/.test(trimmed)) return true;
  return false;
}

/**
 * Streaming cross-chunk redactor (4-15, R183, R184, N235, N236): buffers incomplete lines,
 * retains a raw unredacted overlap tail across 64 KiB boundary cuts so split secrets are never leaked,
 * and tracks multiplexer line prefixes on PEM blocks so prefixed private keys remain redacted.
 */
class StreamingLineRedactor {
  private pending = '';
  private inPemBlock = false;
  private pemLinePrefix = '';
  private pemBodyLines = 0;

  push(chunk: string): string[] {
    const emitted: string[] = [];
    const normalized = chunk.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    this.pending += normalized;

    while (true) {
      const nl = this.pending.indexOf('\n');
      if (nl < 0) break;
      const line = this.pending.slice(0, nl);
      this.pending = this.pending.slice(nl + 1);
      this.consumeCompleteLine(line, emitted);
    }

    // R183 & N236: Bound runaway non-newline output while retaining the raw unredacted 512-char overlap tail
    // so tokens straddling the 64 KiB cut are redacted intact on the next chunk instead of leaking their suffix!
    while (this.pending.length > MAX_PENDING_LINE_BYTES) {
      if (this.inPemBlock) {
        const endMatch = /-----END [A-Z0-9 ]*PRIVATE KEY-----/.exec(this.pending);
        if (endMatch) {
          this.inPemBlock = false;
          this.pemLinePrefix = '';
          this.pemBodyLines = 0;
          this.pending = this.pending.slice(endMatch.index + endMatch[0].length);
          continue;
        }
        this.pemBodyLines += Math.max(1, Math.ceil(this.pending.length / 64));
        if (this.pemBodyLines >= MAX_PEM_BODY_LINES) {
          this.inPemBlock = false;
          this.pemLinePrefix = '';
          this.pemBodyLines = 0;
          emitted.push('[REDACTED:private-key-truncated]');
          this.pending = '';
          break;
        }
        this.pending = this.pending.slice(-64);
        break;
      }

      const beginMatch = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.exec(this.pending);
      if (beginMatch) {
        const prefix = this.pending.slice(0, beginMatch.index);
        emitted.push(`${prefix ? redactText(prefix) : ''}[REDACTED:private-key]`);
        this.inPemBlock = true;
        this.pemLinePrefix = '';
        this.pemBodyLines = 0;
        this.pending = this.pending.slice(beginMatch.index + beginMatch[0].length);
        continue;
      }

      // Retain a 1 KiB sliding lookahead window at the tail of `this.pending` so multi-token secret
      // patterns (`Bearer <jwt>`, `api_key = "<secret>"`, `scheme://user:pass@`) split across a 64 KiB
      // chunk boundary stay intact in `this.pending` until the next chunk arrives.
      const LOOKAHEAD_WINDOW_CHARS = 1024;
      let rawCut = Math.max(0, this.pending.length - LOOKAHEAD_WINDOW_CHARS);
      const boundarySafeBreakRe = /[A-Za-z0-9._~+/=:@"'-]/;
      let backtrack = 0;
      while (
        rawCut > LOOKAHEAD_WINDOW_CHARS &&
        backtrack < 2048 &&
        boundarySafeBreakRe.test(this.pending[rawCut - 1])
      ) {
        rawCut--;
        backtrack++;
      }
      // Step back before a trailing `Bearer ` or `key = "` prefix if `rawCut` landed right before the secret value
      const prefixBeforeCut = this.pending.slice(Math.max(0, rawCut - 256), rawCut);
      const trailingPrefixMatch =
        /(?:\bBearer[ \t]+|(?<![A-Za-z0-9_-])-*(?:[A-Za-z0-9_][A-Za-z0-9_-]*)["']?[ \t]*[:=][ \t]*["']?)$/i.exec(
          prefixBeforeCut,
        );
      if (trailingPrefixMatch && rawCut - trailingPrefixMatch[0].length > 0) {
        rawCut -= trailingPrefixMatch[0].length;
      }

      // Verify over a 2 KiB window straddling `rawCut` that no match is split across `rawCut`
      const winStart = Math.max(0, rawCut - LOOKAHEAD_WINDOW_CHARS);
      const winEnd = Math.min(this.pending.length, rawCut + LOOKAHEAD_WINDOW_CHARS);
      const wholeWin = redactText(this.pending.slice(winStart, winEnd));
      const splitWin =
        redactText(this.pending.slice(winStart, rawCut)) + redactText(this.pending.slice(rawCut, winEnd));
      if (wholeWin !== splitWin && winStart > 0) {
        rawCut = winStart;
      }
      if (rawCut <= 0) rawCut = Math.max(1, this.pending.length - LOOKAHEAD_WINDOW_CHARS);

      const headRaw = this.pending.slice(0, rawCut);
      const tailRaw = this.pending.slice(rawCut);
      const headRedacted = redactText(headRaw);
      if (headRedacted.length > 0) emitted.push(headRedacted);
      this.pending = tailRaw;
      break;
    }
    return emitted;
  }

  flush(): string[] {
    const emitted: string[] = [];
    if (this.pending.length > 0) {
      const rest = this.pending;
      this.pending = '';
      this.consumeCompleteLine(rest, emitted);
    }
    if (this.inPemBlock) {
      this.inPemBlock = false;
      this.pemLinePrefix = '';
      this.pemBodyLines = 0;
    }
    return emitted;
  }

  private consumeCompleteLine(line: string, out: string[]): void {
    if (this.inPemBlock) {
      const endMatch = /-----END [A-Z0-9 ]*PRIVATE KEY-----/.exec(line);
      if (endMatch) {
        this.inPemBlock = false;
        this.pemLinePrefix = '';
        this.pemBodyLines = 0;
        const tail = line.slice(endMatch.index + endMatch[0].length).trim();
        if (tail) {
          const safe = redactText(tail);
          if (safe) out.push(safe);
        }
        return;
      }
      // R184 & N235: Exit unterminated PEM blocks only on genuinely non-PEM log lines (after stripping mux prefix)
      if (!isPemBodyLine(line, this.pemLinePrefix)) {
        this.inPemBlock = false;
        this.pemLinePrefix = '';
        this.pemBodyLines = 0;
        out.push('[REDACTED:private-key-truncated]');
        // Fall through to redact & emit this non-PEM line normally!
      } else {
        this.pemBodyLines++;
        if (this.pemBodyLines >= MAX_PEM_BODY_LINES) {
          this.inPemBlock = false;
          this.pemLinePrefix = '';
          this.pemBodyLines = 0;
          out.push('[REDACTED:private-key-truncated]');
        }
        return;
      }
    }

    const beginMatch = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.exec(line);
    if (beginMatch) {
      const endMatch = /-----END [A-Z0-9 ]*PRIVATE KEY-----/.exec(line);
      if (endMatch && endMatch.index > beginMatch.index) {
        const safe = redactText(line);
        if (safe) out.push(safe);
      } else {
        this.inPemBlock = true;
        this.pemLinePrefix = line.slice(0, beginMatch.index);
        this.pemBodyLines = 0;
        const prefix = line.slice(0, beginMatch.index);
        out.push(`${prefix ? redactText(prefix) : ''}[REDACTED:private-key]`);
      }
      return;
    }

    const safe = redactText(line);
    if (safe.length > 0) out.push(safe);
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function isProcessGroupAlive(pid: number): boolean {
  if (process.platform === 'win32') return isProcessAlive(pid);
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function destroyChildStreams(child: ChildProcess): void {
  try {
    child.stdout?.destroy();
  } catch {
    // Ignore
  }
  try {
    child.stderr?.destroy();
  } catch {
    // Ignore
  }
}

/**
 * Terminates an owned process tree/group and verifies shutdown (4-14, R186, R190).
 * Always signals/verifies the POSIX process group (`-pid`) and runs `taskkill /T /F` on Windows
 * even if the shell leader already exited, so surviving grandchildren cannot escape cleanup.
 */
async function terminateProcessTree(
  child: ChildProcess,
  timeoutMs = 2000,
): Promise<{ ok: boolean; reason?: string }> {
  const pid = child.pid;
  if (!pid) {
    destroyChildStreams(child);
    return { ok: true };
  }

  if (process.platform === 'win32') {
    // N239 / D11: Never invoke `taskkill /T /F` on a PID whose ChildProcess already exited (avoids PID reuse kill!).
    if (child.exitCode !== null || child.signalCode !== null) {
      destroyChildStreams(child);
      return { ok: true };
    }
    const tk = spawnSync(resolveTaskkillBinary(), ['/pid', String(pid), '/T', '/F'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: Math.max(timeoutMs, 5000),
    });
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && isProcessAlive(pid)) {
      await new Promise(r => setTimeout(r, 40));
    }
    destroyChildStreams(child);
    if (isProcessAlive(pid)) {
      return {
        ok: false,
        reason: `taskkill failed to terminate PID ${pid} (status ${tk.status}): ${(tk.stderr || tk.stdout || '').trim()}`,
      };
    }
    return { ok: true };
  }

  // POSIX: ALWAYS verify/signal `-pid` process group even when `child.exitCode !== null` (R186/R190)
  if (!isProcessGroupAlive(pid) && (child.exitCode !== null || child.signalCode !== null)) {
    destroyChildStreams(child);
    return { ok: true };
  }

  const signalGroup = (sig: NodeJS.Signals) => {
    try {
      process.kill(-pid, sig);
    } catch {
      try {
        child.kill(sig);
      } catch {
        // Already exited
      }
    }
  };

  signalGroup('SIGTERM');
  const termDeadline = Date.now() + Math.min(timeoutMs, 1500);
  while (Date.now() < termDeadline && isProcessGroupAlive(pid)) {
    await new Promise(r => setTimeout(r, 40));
  }

  if (isProcessGroupAlive(pid)) {
    signalGroup('SIGKILL');
    const killDeadline = Date.now() + 1000;
    while (Date.now() < killDeadline && isProcessGroupAlive(pid)) {
      await new Promise(r => setTimeout(r, 40));
    }
  }

  destroyChildStreams(child);
  if (isProcessGroupAlive(pid)) {
    return { ok: false, reason: `Process group ${pid} remained alive after SIGKILL.` };
  }
  return { ok: true };
}

/**
 * Session-scoped process runner for `Test locally` plans (4-11..4-20).
 * Namespaces state by `(scopeKey, actionKey)`, enforces strict prerequisite readiness gates,
 * serializes duplicate invocations, tracks finite commands + long-running services + probes,
 * performs streaming cross-chunk secret redaction, and verifies process-tree shutdown.
 */
export class LocalTestRunner {
  private statesByScope = new Map<string, Map<string, ActionRunState>>();
  private serviceProcesses = new Map<string, ChildProcess>(); // fullKey -> child
  private commandProcesses = new Map<string, ChildProcess>(); // fullKey -> child
  private activeProbes = new Map<string, ChildProcess>(); // fullKey -> active readiness probe
  private processMeta = new Map<string, { scopeKey: string; actionKey: string }>(); // R194: exact scopeKey/actionKey regardless of NULs in scopeKey
  private explicitlyStopped = new WeakSet<ChildProcess>(); // R194: prevent late close/error from overwriting explicit stopped state
  private confirmedExternalDeps = new Map<string, Set<string>>(); // R205: scopeKey -> externally confirmed `service:<repo>:<svc>` keys
  private pendingTerminations = new Set<Promise<void>>(); // 4-14: in-flight process-tree terminations awaited by stop!
  private activeBatches = new Set<{ cancelled: boolean; done: Promise<void> }>(); // 4-13: active runSteps schedulers!
  private activeCleanup = new Map<string, () => void>(); // fullKey -> cancel timers/waiters
  private inFlightKeys = new Set<string>(); // fullKey currently starting/running
  private grants = new Map<string, string>(); // alias -> resolvedDir (cleared on finishReview!)
  private manualWaiters = new Map<string, () => void>(); // fullKey -> resolve waiter
  private listeners = new Set<(event: RunnerChangeEvent) => void>();
  private sessionGeneration = 0;

  getSessionGeneration(): number {
    return this.sessionGeneration;
  }

  onChange(listener: (event: RunnerChangeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private fullKey(scopeKey: string, actionKey: string): string {
    return `${scopeKey}\0${actionKey}`;
  }

  private emit(scopeKey: string, kind: RunnerChangeEvent['kind'], key?: string): void {
    const event: RunnerChangeEvent = {
      scopeKey,
      key,
      kind,
      runningServicesCount: this.getRunningServiceKeys().length,
    };
    for (const l of this.listeners) l(event);
  }

  /**
   * Records a session-scoped sibling execution grant, optionally fenced by `expectedGeneration` (4-12)
   * so a stale modal prompt resolving after `resetSession()` cannot re-grant permissions.
   */
  grantExternalCheckout(alias: string, dir: string, expectedGeneration?: number): boolean {
    if (expectedGeneration !== undefined && expectedGeneration !== this.sessionGeneration) {
      return false;
    }
    this.grants.set(alias, resolve(dir));
    this.emit(DEFAULT_SCOPE, 'grant', alias);
    return true;
  }

  hasExternalGrant(alias: string, dir: string): boolean {
    return this.grants.get(alias) === resolve(dir);
  }

  getStates(scopeKey = DEFAULT_SCOPE): Record<string, ActionRunState> {
    const map = this.statesByScope.get(scopeKey);
    return map ? Object.fromEntries(map.entries()) : {};
  }

  getAllScopedStates(): Record<string, Record<string, ActionRunState>> {
    const out: Record<string, Record<string, ActionRunState>> = {};
    for (const [scope, map] of this.statesByScope.entries()) {
      out[scope] = Object.fromEntries(map.entries());
    }
    return out;
  }

  getRunningServiceKeys(scopeKey?: string): string[] {
    if (!scopeKey) return [...this.serviceProcesses.keys()];
    const prefix = `${scopeKey}\0`;
    return [...this.serviceProcesses.keys()]
      .filter(k => k.startsWith(prefix))
      .map(k => k.slice(prefix.length));
  }

  getRunningServices(): Array<{ scopeKey: string; actionKey: string }> {
    const out: Array<{ scopeKey: string; actionKey: string }> = [];
    for (const fk of this.serviceProcesses.keys()) {
      const meta = this.processMeta.get(fk);
      if (meta) {
        out.push({ scopeKey: meta.scopeKey, actionKey: meta.actionKey });
      }
    }
    return out;
  }

  getActiveProcessCount(): number {
    return (
      this.serviceProcesses.size +
      this.commandProcesses.size +
      this.activeProbes.size +
      this.pendingTerminations.size +
      this.activeBatches.size
    );
  }

  private getScopeMap(scopeKey: string): Map<string, ActionRunState> {
    let map = this.statesByScope.get(scopeKey);
    if (!map) {
      map = new Map();
      this.statesByScope.set(scopeKey, map);
    }
    return map;
  }

  private setState(scopeKey: string, key: string, patch: Partial<ActionRunState>): void {
    const map = this.getScopeMap(scopeKey);
    const prev = map.get(key) ?? { key, status: 'idle', outputTail: [] };
    map.set(key, { ...prev, ...patch });
    this.emit(scopeKey, 'state', key);
  }

  private appendLines(scopeKey: string, key: string, newLines: string[], maxLines = MAX_LOG_LINES): void {
    if (newLines.length === 0) return;
    const map = this.getScopeMap(scopeKey);
    // R187: Never synthesize a phantom `'starting'` state when diagnostics run before a service starts!
    const prev = map.get(key) ?? { key, status: 'idle', outputTail: [] };
    const lines = [...prev.outputTail, ...newLines].slice(-maxLines);
    map.set(key, { ...prev, outputTail: lines });
    this.emit(scopeKey, 'output', key);
  }

  /**
   * Executes a single validated finite repository workbench command under `scopeKey`/`key`
   * with strict allowlisted `extraEnv` (`NEWVIEW_ACTION_PARAM_*`), live redacted streaming logs,
   * and tree-kill cancellation support via `stopCommand(scopeKey, key)`.
   */
  runStandaloneCommand(options: {
    scopeKey: string;
    key: string;
    command: string;
    cwd: string;
    isTrusted: boolean;
    extraEnv?: Record<string, string>;
    maxLogLines?: number;
  }): Promise<{ ok: boolean; exitCode: number | null; stopped: boolean; state: ActionRunState }> {
    const { scopeKey, key, command, cwd, isTrusted } = options;
    const maxLines = Math.max(10, Math.min(500, options.maxLogLines ?? MAX_WORKBENCH_LOG_LINES));
    const fk = this.fullKey(scopeKey, key);
    const myGen = this.sessionGeneration;

    if (!isTrusted) {
      this.setState(scopeKey, key, {
        status: 'blocked',
        reason: 'Trust this repository before running local workbench actions.',
        outputTail: [],
      });
      return Promise.resolve({
        ok: false,
        exitCode: null,
        stopped: false,
        state: this.getScopeMap(scopeKey).get(key)!,
      });
    }
    if (this.inFlightKeys.has(fk) || this.commandProcesses.has(fk)) {
      return Promise.resolve({
        ok: false,
        exitCode: null,
        stopped: false,
        state: this.getScopeMap(scopeKey).get(key) ?? { key, status: 'starting', outputTail: [] },
      });
    }
    if (!existsSync(cwd)) {
      this.setState(scopeKey, key, {
        status: 'failed',
        reason: `Working directory "${cwd}" does not exist.`,
        outputTail: [],
      });
      return Promise.resolve({
        ok: false,
        exitCode: null,
        stopped: false,
        state: this.getScopeMap(scopeKey).get(key)!,
      });
    }
    if (UNSAFE_CMD_CONTROL_RE.test(command)) {
      this.setState(scopeKey, key, {
        status: 'failed',
        reason: 'Refused to execute command containing unsafe ASCII control characters.',
        outputTail: [],
      });
      return Promise.resolve({
        ok: false,
        exitCode: null,
        stopped: false,
        state: this.getScopeMap(scopeKey).get(key)!,
      });
    }

    const spawnEnv: NodeJS.ProcessEnv = { ...process.env };
    if (options.extraEnv) {
      for (const [envKey, envVal] of Object.entries(options.extraEnv)) {
        if (!ALLOWED_WORKBENCH_ENV_KEY_RE.test(envKey)) {
          this.setState(scopeKey, key, {
            status: 'failed',
            reason: `Refused disallowed workbench environment variable "${envKey}".`,
            outputTail: [],
          });
          return Promise.resolve({
            ok: false,
            exitCode: null,
            stopped: false,
            state: this.getScopeMap(scopeKey).get(key)!,
          });
        }
        if (typeof envVal !== 'string' || UNSAFE_CMD_CONTROL_RE.test(envVal)) {
          this.setState(scopeKey, key, {
            status: 'failed',
            reason: `Refused unsafe value for environment variable "${envKey}".`,
            outputTail: [],
          });
          return Promise.resolve({
            ok: false,
            exitCode: null,
            stopped: false,
            state: this.getScopeMap(scopeKey).get(key)!,
          });
        }
        spawnEnv[envKey] = envVal;
      }
    }

    this.inFlightKeys.add(fk);
    this.setState(scopeKey, key, { status: 'starting', exitCode: undefined, reason: undefined, outputTail: [] });

    const redactor = new StreamingLineRedactor();
    let child: ChildProcess;
    try {
      child = spawn(command, {
        cwd,
        env: spawnEnv,
        shell: true,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      this.inFlightKeys.delete(fk);
      this.setState(scopeKey, key, {
        status: 'failed',
        reason: redactText((err as Error).message),
      });
      return Promise.resolve({
        ok: false,
        exitCode: null,
        stopped: false,
        state: this.getScopeMap(scopeKey).get(key)!,
      });
    }

    this.processMeta.set(fk, { scopeKey, actionKey: key });
    this.commandProcesses.set(fk, child);

    return new Promise(resolvePromise => {
      let finalized = false;
      let drainTimer: NodeJS.Timeout | undefined;
      const stdoutDecoder = new StringDecoder('utf8');
      const stderrDecoder = new StringDecoder('utf8');
      const finalize = (ok: boolean, exitCode: number | null, patch: Partial<ActionRunState>) => {
        if (finalized) return;
        finalized = true;
        if (drainTimer) {
          clearTimeout(drainTimer);
          drainTimer = undefined;
        }
        this.inFlightKeys.delete(fk);
        if (this.commandProcesses.get(fk) === child) {
          this.commandProcesses.delete(fk);
          this.processMeta.delete(fk);
        }
        destroyChildStreams(child);
        const wasStopped = this.explicitlyStopped.has(child);
        if (this.sessionGeneration === myGen) {
          const remOut = stdoutDecoder.end();
          if (remOut) this.appendLines(scopeKey, key, redactor.push(remOut), maxLines);
          const remErr = stderrDecoder.end();
          if (remErr) this.appendLines(scopeKey, key, redactor.push(remErr), maxLines);
          this.appendLines(scopeKey, key, redactor.flush(), maxLines);
          const finalPatch = wasStopped ? { ...patch, status: 'stopped' as const } : patch;
          this.setState(scopeKey, key, finalPatch);
        }
        const finalState = this.getScopeMap(scopeKey).get(key) ?? {
          key,
          status: wasStopped ? 'stopped' : ok ? 'succeeded' : 'failed',
          exitCode,
          outputTail: [],
        };
        resolvePromise({ ok: !wasStopped && ok, exitCode, stopped: wasStopped, state: finalState });
      };

      child.stdout?.on('data', (d: Buffer) => {
        if (finalized || this.sessionGeneration !== myGen) return;
        const text = stdoutDecoder.write(d);
        if (text) this.appendLines(scopeKey, key, redactor.push(text), maxLines);
      });
      child.stderr?.on('data', (d: Buffer) => {
        if (finalized || this.sessionGeneration !== myGen) return;
        const text = stderrDecoder.write(d);
        if (text) this.appendLines(scopeKey, key, redactor.push(text), maxLines);
      });
      child.on('error', err => {
        finalize(false, null, { status: 'failed', reason: redactText(err.message) });
      });
      child.on('exit', code => {
        if (finalized) return;
        drainTimer = setTimeout(() => {
          if (code === 0) {
            finalize(true, 0, { status: 'succeeded', exitCode: 0 });
          } else {
            finalize(false, code, {
              status: 'failed',
              exitCode: code,
              reason: `Command exited with code ${code ?? 'unknown'}.`,
            });
          }
        }, FINITE_EXIT_DRAIN_MS);
        drainTimer.unref?.();
      });
      child.on('close', code => {
        if (code === 0) {
          finalize(true, 0, { status: 'succeeded', exitCode: 0 });
        } else {
          finalize(false, code, {
            status: 'failed',
            exitCode: code,
            reason: `Command exited with code ${code ?? 'unknown'}.`,
          });
        }
      });
    });
  }

  /**
   * Cancels a running finite command (e.g. a long build/test workbench action) via process-tree kill.
   */
  async stopCommand(scopeKey: string, actionKey: string): Promise<StopProcessesResult> {
    const fk = this.fullKey(scopeKey, actionKey);
    const proc = this.commandProcesses.get(fk);
    if (!proc) return { ok: true, failedKeys: [] };
    this.explicitlyStopped.add(proc);
    const res = await terminateProcessTree(proc);
    if (!res.ok) {
      return {
        ok: false,
        failedKeys: [{ key: fk, reason: res.reason ?? 'Process tree remained alive.' }],
      };
    }
    if (this.commandProcesses.get(fk) === proc) {
      this.commandProcesses.delete(fk);
      this.processMeta.delete(fk);
      this.inFlightKeys.delete(fk);
    }
    if (this.statesByScope.get(scopeKey)?.has(actionKey)) {
      this.setState(scopeKey, actionKey, { status: 'stopped', reason: 'Stopped by user.' });
    }
    return { ok: true, failedKeys: [] };
  }

  /**
   * Stops all controlled services and running finite commands whose `scopeKey` equals `scopeKey`.
   */
  async stopScopeProcesses(scopeKey: string): Promise<StopProcessesResult> {
    const failedKeys: Array<{ key: string; reason: string }> = [];
    const tasks: Array<Promise<void>> = [];

    const stopMatching = (map: Map<string, ChildProcess>) => {
      for (const [fk, proc] of [...map.entries()]) {
        const meta = this.processMeta.get(fk);
        if (!meta || meta.scopeKey !== scopeKey) continue;
        this.explicitlyStopped.add(proc);
        tasks.push(
          terminateProcessTree(proc).then(res => {
            if (!res.ok) {
              failedKeys.push({ key: fk, reason: res.reason ?? 'Process tree remained alive.' });
              return;
            }
            if (map.get(fk) === proc) map.delete(fk);
            this.processMeta.delete(fk);
            this.inFlightKeys.delete(fk);
            if (this.statesByScope.get(meta.scopeKey)?.has(meta.actionKey)) {
              this.setState(meta.scopeKey, meta.actionKey, { status: 'stopped', reason: 'Stopped.' });
            }
          }),
        );
      }
    };

    stopMatching(this.commandProcesses);
    stopMatching(this.serviceProcesses);
    await Promise.all(tasks);
    return { ok: failedKeys.length === 0, failedKeys };
  }

  /**
   * Marks an unmapped external service dependency (`service:<repo>:<name>`) as satisfied externally
   * for the current review session (R205), analogous to `confirmManualReady`.
   */
  confirmExternalDependency(depKey: string, scopeKey = DEFAULT_SCOPE): void {
    let set = this.confirmedExternalDeps.get(scopeKey);
    if (!set) {
      set = new Set<string>();
      this.confirmedExternalDeps.set(scopeKey, set);
    }
    set.add(depKey);
    this.setState(scopeKey, depKey, {
      status: 'confirmed-manually',
      reason: 'Confirmed running externally for this session.',
    });
  }

  isExternalDependencyConfirmed(depKey: string, scopeKey = DEFAULT_SCOPE): boolean {
    return Boolean(this.confirmedExternalDeps.get(scopeKey)?.has(depKey));
  }

  /**
   * Stops a single controlled service by `(actionKey, scopeKey)` (R192/R194) so reviewers can
   * stop or restart an individual service cleanly.
   */
  async stopService(actionKey: string, scopeKey = DEFAULT_SCOPE): Promise<{ ok: boolean; reason?: string }> {
    const fk = this.fullKey(scopeKey, actionKey);
    const cancel = this.activeCleanup.get(fk);
    if (cancel) {
      this.activeCleanup.delete(fk);
      cancel();
    }
    this.manualWaiters.delete(fk);
    const probe = this.activeProbes.get(fk);
    if (probe) {
      this.explicitlyStopped.add(probe);
      await terminateProcessTree(probe, 800);
      if (this.activeProbes.get(fk) === probe) this.activeProbes.delete(fk);
    }
    const proc = this.serviceProcesses.get(fk);
    if (!proc) {
      this.inFlightKeys.delete(fk);
      if (this.statesByScope.get(scopeKey)?.has(actionKey)) {
        this.setState(scopeKey, actionKey, { status: 'stopped' });
      }
      return { ok: true };
    }
    this.explicitlyStopped.add(proc);
    const res = await terminateProcessTree(proc);
    if (res.ok) {
      if (this.serviceProcesses.get(fk) === proc) this.serviceProcesses.delete(fk);
      this.processMeta.delete(fk);
      this.inFlightKeys.delete(fk);
      if (this.statesByScope.get(scopeKey)?.has(actionKey)) {
        this.setState(scopeKey, actionKey, { status: 'stopped', reason: 'Stopped.' });
      }
    }
    return res;
  }

  confirmManualReady(key: string, scopeKey = DEFAULT_SCOPE): void {
    const fk = this.fullKey(scopeKey, key);
    const st = this.getScopeMap(scopeKey).get(key);
    if (!st || st.status !== 'awaiting-manual') return;
    this.setState(scopeKey, key, { status: 'confirmed-manually', reason: 'Confirmed manually' });
    const wake = this.manualWaiters.get(fk);
    if (wake) {
      this.manualWaiters.delete(fk);
      wake();
    }
  }

  /**
   * Executes an optional one-shot diagnostic command (e.g. `ready.manual.diagnostic`) without
   * mutating the service's manual readiness gate (4-16), retaining a bounded output tail (R2-4-G)
   * and respecting `expectedGeneration` (4-12).
   */
  async runDiagnosticCommand(
    cmd: ResolvedCatalogCommand,
    repoCwd: string,
    options: { isTrusted: boolean; scopeKey?: string; actionKey?: string; expectedGeneration?: number },
  ): Promise<{ ok: boolean; exitCode: number | null; output: string[] }> {
    if (!options.isTrusted) {
      return { ok: false, exitCode: null, output: ['Workspace is not trusted.'] };
    }
    if (
      options.expectedGeneration !== undefined &&
      options.expectedGeneration !== this.sessionGeneration
    ) {
      return { ok: false, exitCode: null, output: ['Review session was reset before diagnostic started.'] };
    }
    const myGen = this.sessionGeneration;
    const dirCheck = resolveConfinedRunnerWorkDir(repoCwd, cmd.cwd);
    if (!dirCheck.ok) {
      return { ok: false, exitCode: null, output: [dirCheck.reason] };
    }
    const workDir = dirCheck.workDir;
    const scopeKey = options.scopeKey ?? DEFAULT_SCOPE;
    const redactor = new StreamingLineRedactor();
    const collected: string[] = [];
    const pushBounded = (lines: string[]) => {
      if (lines.length === 0) return;
      collected.push(...lines);
      if (collected.length > MAX_LOG_LINES) {
        collected.splice(0, collected.length - MAX_LOG_LINES);
      }
    };

    // R189: Guard synchronous spawn() failures (e.g. NUL bytes or bad command syntax)
    let child: ChildProcess;
    try {
      child = spawn(cmd.run, {
        cwd: workDir,
        shell: true,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      const msg = redactText((err as Error).message);
      if (options.actionKey && this.sessionGeneration === myGen) {
        this.appendLines(scopeKey, options.actionKey, [`[diag] ${msg}`]);
      }
      return { ok: false, exitCode: null, output: [msg] };
    }

    const trackKey = this.fullKey(scopeKey, `diag:${options.actionKey ?? cmd.id}:${Date.now()}`);
    this.commandProcesses.set(trackKey, child);

    return new Promise(resolvePromise => {
      let finalized = false;
      let drainTimer: NodeJS.Timeout | undefined;
      const stdoutDecoder = new StringDecoder('utf8');
      const stderrDecoder = new StringDecoder('utf8');
      const emitDiagText = (text: string) => {
        if (!text) return;
        const lines = redactor.push(text);
        pushBounded(lines);
        if (options.actionKey && this.sessionGeneration === myGen) {
          this.appendLines(scopeKey, options.actionKey, lines.map(l => `[diag] ${l}`));
        }
      };
      const finishDiag = (ok: boolean, exitCode: number | null, extraLines: string[] = []) => {
        if (finalized) return;
        finalized = true;
        if (drainTimer) {
          clearTimeout(drainTimer);
          drainTimer = undefined;
        }
        if (this.commandProcesses.get(trackKey) === child) this.commandProcesses.delete(trackKey);
        emitDiagText(stdoutDecoder.end());
        emitDiagText(stderrDecoder.end());
        const tail = [...redactor.flush(), ...extraLines];
        pushBounded(tail);
        if (options.actionKey && this.sessionGeneration === myGen) {
          this.appendLines(scopeKey, options.actionKey, tail.map(l => `[diag] ${l}`));
        }
        destroyChildStreams(child);
        resolvePromise({ ok, exitCode, output: collected });
      };

      child.stdout?.on('data', (buf: Buffer) => {
        if (finalized) return;
        emitDiagText(stdoutDecoder.write(buf));
      });
      child.stderr?.on('data', (buf: Buffer) => {
        if (finalized) return;
        emitDiagText(stderrDecoder.write(buf));
      });
      child.on('error', err => {
        finishDiag(false, null, [redactText(err.message)]);
      });
      // R190: Resolve finite diagnostic on `exit` + brief drain grace so grandchildren holding stdout cannot hang it!
      child.on('exit', code => {
        if (finalized) return;
        drainTimer = setTimeout(() => {
          finishDiag(code === 0, code);
        }, FINITE_EXIT_DRAIN_MS);
        drainTimer.unref?.();
      });
      child.on('close', code => {
        finishDiag(code === 0, code);
      });
    });
  }

  async runSteps(
    plan: ResolvedLocalPlan,
    targetKeys: string[],
    options: {
      isTrusted: boolean;
      scopeKey?: string;
      diagnosticCommands?: Record<string, string>;
      overrideSteps?: ResolvedSetupStep[];
      expectedGeneration?: number;
    },
  ): Promise<RunPlanResult> {
    const scopeKey = options.scopeKey ?? DEFAULT_SCOPE;
    const myGen = this.sessionGeneration;

    if (!options.isTrusted) {
      return { ok: false, states: this.getStates(scopeKey) };
    }
    // 4-12: Reject stale invocations from prompts that outlived Finish review!
    if (options.expectedGeneration !== undefined && options.expectedGeneration !== myGen) {
      return { ok: false, states: this.getStates(scopeKey) };
    }
    if (plan.hasGraphError) {
      for (const k of targetKeys) {
        this.setState(scopeKey, k, { status: 'blocked', reason: 'Invalid setup dependency graph.' });
      }
      return { ok: false, states: this.getStates(scopeKey) };
    }

    const wantedSet = new Set(targetKeys);
    const orderedSteps = options.overrideSteps
      ? options.overrideSteps
      : plan.steps.filter(s => wantedSet.has(s.key));
    const stepKindByKey = new Map<string, 'command' | 'service'>();
    for (const s of Object.values(plan.allRecipeSteps ?? {})) stepKindByKey.set(s.key, s.kind);
    for (const s of orderedSteps) stepKindByKey.set(s.key, s.kind);

    // 4-20: Collect EVERY distinct missing sibling checkout grant BEFORE invoking anything!
    const missingGrantMap = new Map<string, SiblingGrant>();
    for (const step of orderedSteps) {
      if (step.isExternalCheckout && step.cwd) {
        if (!this.hasExternalGrant(step.repo, step.cwd)) {
          const dir = resolve(step.cwd);
          missingGrantMap.set(`${step.repo}\0${dir}`, { alias: step.repo, resolvedDir: dir });
        }
      }
    }
    if (missingGrantMap.size > 0) {
      const grantsRequired = [...missingGrantMap.values()];
      return {
        ok: false,
        grantRequired: grantsRequired[0],
        grantsRequired,
        states: this.getStates(scopeKey),
      };
    }

    // 4-13: Register batch scheduler so `stopControlledServices()` cancels AND joins it before checkout restoration!
    let resolveDone!: () => void;
    const batch = {
      cancelled: false,
      done: new Promise<void>(r => {
        resolveDone = r;
      }),
    };
    this.activeBatches.add(batch);

    try {
      let allOk = true;
      const unreadyMissingPrereqs = new Set<string>();

      // R188: DAG-aware scheduling around manual readiness gates:
      // Services entering `awaiting-manual` stay in-flight without stalling independent steps,
      // while dependent steps wait until those manual prerequisites are confirmed (or fail/cancel).
      const remaining = [...orderedSteps];
      const remainingByKey = new Map<string, ResolvedSetupStep>(remaining.map(s => [s.key, s]));
      const inFlightManual = new Map<string, Promise<{ key: string; ok: boolean }>>();

      const dependsOnInFlightManual = (step: ResolvedSetupStep, seen = new Set<string>()): boolean => {
        for (const dep of step.needs) {
          if (inFlightManual.has(dep)) return true;
          if (remainingByKey.has(dep) && !seen.has(dep)) {
            seen.add(dep);
            if (dependsOnInFlightManual(remainingByKey.get(dep)!, seen)) return true;
          }
        }
        return false;
      };

      while (remaining.length > 0) {
        if (batch.cancelled || this.sessionGeneration !== myGen) {
          return { ok: false, states: this.getStates(scopeKey) };
        }

        const nextIdx = remaining.findIndex(s => !dependsOnInFlightManual(s));
        if (nextIdx < 0) {
          // All remaining steps depend on an in-flight manual readiness gate — wait for one to settle!
          if (inFlightManual.size === 0) break;
          const settledManual = await Promise.race(inFlightManual.values());
          inFlightManual.delete(settledManual.key);
          if (!settledManual.ok) allOk = false;
          continue;
        }

        const step = remaining.splice(nextIdx, 1)[0];
        remainingByKey.delete(step.key);
        const fk = this.fullKey(scopeKey, step.key);

        // 4-11: Strict readiness check for EVERY dependency (unrun, stopped, awaiting-manual, omitted, failed, or blocked all block!)
        const unsatisfiedDep = step.needs.find(dep => !this.isDependencySatisfied(scopeKey, dep, stepKindByKey.get(dep)));
        if (unsatisfiedDep) {
          allOk = false;
          const depState = this.getScopeMap(scopeKey).get(unsatisfiedDep)?.status ?? 'not run';
          if (!wantedSet.has(unsatisfiedDep) && !options.overrideSteps?.some(s => s.key === unsatisfiedDep)) {
            unreadyMissingPrereqs.add(unsatisfiedDep);
          }
          this.setState(scopeKey, step.key, {
            status: 'blocked',
            reason: `Blocked by prerequisite "${unsatisfiedDep}" (status: ${depState}).`,
          });
          continue;
        }

        // 4-13: Serialize duplicate runs — report busy (ok: false) instead of silently claiming success while starting!
        if (this.inFlightKeys.has(fk)) {
          allOk = false;
          continue;
        }
        if (step.kind === 'service' && this.serviceProcesses.has(fk)) {
          const curStatus = this.getScopeMap(scopeKey).get(step.key)?.status;
          if (curStatus === 'ready' || curStatus === 'confirmed-manually') {
            continue;
          }
          // R192: Surface an explicit reason when Run skips an already-live non-ready service process
          if (curStatus !== 'awaiting-manual') {
            this.setState(scopeKey, step.key, {
              reason: 'Service process is already running (stop it before restarting).',
            });
          }
          allOk = false;
          continue;
        }

        if (!step.cwd || !existsSync(step.cwd) || !step.resolvedCommand) {
          allOk = false;
          this.setState(scopeKey, step.key, {
            status: 'failed',
            reason: !step.cwd
              ? `Checkout for "${step.repo}" is unavailable.`
              : `Command "${step.catalogId}" is not defined in "${step.repo}" config.`,
          });
          continue;
        }

        const isManualService = step.kind === 'service' && (!step.ready || 'manual' in step.ready);
        if (isManualService) {
          const manualPromise = this.executeSingleStep(scopeKey, step, myGen, options.diagnosticCommands).then(ok => ({
            key: step.key,
            ok,
          }));
          if (this.getScopeMap(scopeKey).get(step.key)?.status === 'awaiting-manual') {
            inFlightManual.set(step.key, manualPromise);
          } else {
            const res = await manualPromise;
            if (!res.ok) allOk = false;
          }
        } else {
          const ok = await this.executeSingleStep(scopeKey, step, myGen, options.diagnosticCommands);
          if (!ok) allOk = false;
        }
      }

      if (inFlightManual.size > 0) {
        const manualResults = await Promise.all(inFlightManual.values());
        for (const r of manualResults) {
          if (!r.ok) allOk = false;
        }
      }

      return {
        ok: allOk && !batch.cancelled && this.sessionGeneration === myGen,
        ...(unreadyMissingPrereqs.size > 0 ? { missingPrerequisites: [...unreadyMissingPrereqs] } : {}),
        states: this.getStates(scopeKey),
      };
    } finally {
      this.activeBatches.delete(batch);
      resolveDone();
    }
  }

  private isDependencySatisfied(
    scopeKey: string,
    depKey: string,
    depKind?: 'command' | 'service',
  ): boolean {
    // R205: Allow reviewer-confirmed external dependencies (`service:<repo>:<svc>`)
    if (this.confirmedExternalDeps.get(scopeKey)?.has(depKey)) {
      return true;
    }
    const st = this.getScopeMap(scopeKey).get(depKey)?.status;
    if (!st) return false;
    if (depKind === 'service') {
      const fk = this.fullKey(scopeKey, depKey);
      return (st === 'ready' || st === 'confirmed-manually') && this.serviceProcesses.has(fk);
    }
    if (depKind === 'command') {
      return st === 'succeeded';
    }
    // Unknown kind: allow succeeded command OR live ready/confirmed service
    if (st === 'succeeded') return true;
    const fk = this.fullKey(scopeKey, depKey);
    return (st === 'ready' || st === 'confirmed-manually') && this.serviceProcesses.has(fk);
  }

  private executeSingleStep(
    scopeKey: string,
    step: ResolvedSetupStep,
    myGen: number,
    diagnosticCommands?: Record<string, string>,
  ): Promise<boolean> {
    const fk = this.fullKey(scopeKey, step.key);
    const dirCheck = resolveConfinedRunnerWorkDir(step.cwd!, step.commandCwd);
    if (!dirCheck.ok) {
      this.setState(scopeKey, step.key, {
        status: 'failed',
        reason: dirCheck.reason,
        outputTail: [],
      });
      return Promise.resolve(false);
    }
    const workDir = dirCheck.workDir;

    // D04 / N146: Enforce client execution safety limit — reject raw ASCII control characters in command strings!
    if (UNSAFE_CMD_CONTROL_RE.test(step.resolvedCommand!)) {
      this.setState(scopeKey, step.key, {
        status: 'failed',
        reason: 'Refused to execute command containing unsafe ASCII control characters (client safety limit).',
        outputTail: [],
      });
      return Promise.resolve(false);
    }

    this.inFlightKeys.add(fk);
    this.setState(scopeKey, step.key, { status: 'starting', reason: undefined, outputTail: [] });

    const redactor = new StreamingLineRedactor();
    // R189: Guard synchronous spawn() exceptions (e.g. embedded NUL bytes) so `inFlightKeys` is cleaned up!
    let child: ChildProcess;
    try {
      child = spawn(step.resolvedCommand!, {
        cwd: workDir,
        shell: true,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      this.inFlightKeys.delete(fk);
      this.setState(scopeKey, step.key, {
        status: 'failed',
        reason: redactText((err as Error).message),
      });
      return Promise.resolve(false);
    }

    this.processMeta.set(fk, { scopeKey, actionKey: step.key });

    if (step.kind === 'command') {
      this.commandProcesses.set(fk, child);
      return new Promise<boolean>(resolvePromise => {
        let finalized = false;
        let drainTimer: NodeJS.Timeout | undefined;
        const stdoutDecoder = new StringDecoder('utf8');
        const stderrDecoder = new StringDecoder('utf8');
        const finalize = (ok: boolean, patch: Partial<ActionRunState>) => {
          if (finalized) return;
          finalized = true;
          if (drainTimer) {
            clearTimeout(drainTimer);
            drainTimer = undefined;
          }
          this.inFlightKeys.delete(fk);
          if (this.commandProcesses.get(fk) === child) {
            this.commandProcesses.delete(fk);
            this.processMeta.delete(fk);
          }
          destroyChildStreams(child);
          if (this.sessionGeneration === myGen) {
            const remOut = stdoutDecoder.end();
            if (remOut) this.appendLines(scopeKey, step.key, redactor.push(remOut));
            const remErr = stderrDecoder.end();
            if (remErr) this.appendLines(scopeKey, step.key, redactor.push(remErr));
            this.appendLines(scopeKey, step.key, redactor.flush());
            // R194: Never overwrite an explicit `stopped` state with `failed` when killed by Stop!
            const finalPatch = this.explicitlyStopped.has(child)
              ? { ...patch, status: 'stopped' as const }
              : patch;
            this.setState(scopeKey, step.key, finalPatch);
          }
          resolvePromise(this.explicitlyStopped.has(child) ? false : ok);
        };

        child.stdout?.on('data', (d: Buffer) => {
          if (finalized || this.sessionGeneration !== myGen) return;
          const text = stdoutDecoder.write(d);
          if (text) this.appendLines(scopeKey, step.key, redactor.push(text));
        });
        child.stderr?.on('data', (d: Buffer) => {
          if (finalized || this.sessionGeneration !== myGen) return;
          const text = stderrDecoder.write(d);
          if (text) this.appendLines(scopeKey, step.key, redactor.push(text));
        });
        child.on('error', err => {
          finalize(false, { status: 'failed', reason: redactText(err.message) });
        });
        // R190: Resolve finite commands on `exit` + brief stdio drain window so grandchildren holding stdout never hang!
        child.on('exit', code => {
          if (finalized) return;
          drainTimer = setTimeout(() => {
            if (code === 0) {
              finalize(true, { status: 'succeeded', exitCode: 0 });
            } else {
              finalize(false, {
                status: 'failed',
                exitCode: code,
                reason: `Command exited with code ${code ?? 'unknown'}.`,
              });
            }
          }, FINITE_EXIT_DRAIN_MS);
          drainTimer.unref?.();
        });
        child.on('close', code => {
          if (code === 0) {
            finalize(true, { status: 'succeeded', exitCode: 0 });
          } else {
            finalize(false, {
              status: 'failed',
              exitCode: code,
              reason: `Command exited with code ${code ?? 'unknown'}.`,
            });
          }
        });
      });
    }

    // Long-running service with typed readiness gate
    this.serviceProcesses.set(fk, child);

    return new Promise<boolean>(resolvePromise => {
      let settled = false;
      let failedByReadiness = false;
      let timer: NodeJS.Timeout | undefined;
      let nextProbeTimer: NodeJS.Timeout | undefined;
      let activeProbe: ChildProcess | null = null;
      let rawSlidingWindow = '';

      const cleanupReadiness = () => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (nextProbeTimer) {
          clearTimeout(nextProbeTimer);
          nextProbeTimer = undefined;
        }
        if (activeProbe) {
          const probe = activeProbe;
          activeProbe = null;
          // 4-14: Keep probe tracked and awaitable until process-tree termination actually completes!
          const stopPromise = terminateProcessTree(probe, 800).then(() => {
            if (this.activeProbes.get(fk) === probe) this.activeProbes.delete(fk);
          });
          this.pendingTerminations.add(stopPromise);
          void stopPromise.finally(() => this.pendingTerminations.delete(stopPromise));
        }
        this.manualWaiters.delete(fk);
        this.activeCleanup.delete(fk);
      };

      const terminateTimedOutService = () => {
        // R192 / D12: Kill timed-out or failed-readiness service tree and release `serviceProcesses` so retry works!
        if (this.serviceProcesses.get(fk) === child) {
          this.serviceProcesses.delete(fk);
          this.processMeta.delete(fk);
        }
        this.explicitlyStopped.add(child);
        const stopPromise = terminateProcessTree(child, 1500).then(() => undefined);
        this.pendingTerminations.add(stopPromise);
        void stopPromise.finally(() => this.pendingTerminations.delete(stopPromise));
      };

      const finish = (ok: boolean, status: ActionRunStatus, reason?: string) => {
        if (settled) return;
        settled = true;
        if (status === 'failed' && !this.explicitlyStopped.has(child)) {
          failedByReadiness = true;
        }
        this.inFlightKeys.delete(fk);
        cleanupReadiness();
        if (this.sessionGeneration === myGen) {
          const effectiveStatus = this.explicitlyStopped.has(child) && status === 'failed' ? 'stopped' : status;
          this.setState(scopeKey, step.key, { status: effectiveStatus, reason });
        }
        resolvePromise(ok);
      };

      this.activeCleanup.set(fk, () => {
        this.explicitlyStopped.add(child);
        finish(false, 'stopped', 'Cancelled.');
      });

      const ready = step.ready;
      const logNeedle = ready && 'log' in ready ? ready.log : null;
      const maxWindowLen = logNeedle ? Math.max(4096, logNeedle.length * 4) : 0;
      const serviceStdoutDecoder = new StringDecoder('utf8');
      const serviceStderrDecoder = new StringDecoder('utf8');

      const handleDecodedChunk = (text: string) => {
        if (!text) return;
        if (this.sessionGeneration === myGen) {
          this.appendLines(scopeKey, step.key, redactor.push(text));
        }
        // 4-17: Search retained suffix + FULL incoming chunk BEFORE slicing the next retained suffix!
        if (logNeedle && !settled) {
          const combined = rawSlidingWindow + text;
          if (combined.includes(logNeedle)) {
            finish(true, 'ready', `Observed log: "${logNeedle}"`);
          }
          rawSlidingWindow = combined.slice(-maxWindowLen);
        }
      };

      child.stdout?.on('data', (buf: Buffer) => {
        handleDecodedChunk(serviceStdoutDecoder.write(buf));
      });
      child.stderr?.on('data', (buf: Buffer) => {
        handleDecodedChunk(serviceStderrDecoder.write(buf));
      });

      child.on('error', err => {
        if (this.serviceProcesses.get(fk) === child) {
          this.serviceProcesses.delete(fk);
          this.processMeta.delete(fk);
        }
        handleDecodedChunk(serviceStdoutDecoder.end());
        handleDecodedChunk(serviceStderrDecoder.end());
        if (this.sessionGeneration === myGen) {
          this.appendLines(scopeKey, step.key, redactor.flush());
        }
        finish(false, 'failed', redactText(err.message));
      });

      child.on('close', code => {
        if (this.serviceProcesses.get(fk) === child) {
          this.serviceProcesses.delete(fk);
          this.processMeta.delete(fk);
        }
        handleDecodedChunk(serviceStdoutDecoder.end());
        handleDecodedChunk(serviceStderrDecoder.end());
        if (this.sessionGeneration === myGen) {
          this.appendLines(scopeKey, step.key, redactor.flush());
        }
        if (!settled) {
          finish(false, this.explicitlyStopped.has(child) ? 'stopped' : 'failed', `Service exited before ready (code ${code ?? 'unknown'}).`);
        } else if (this.sessionGeneration === myGen) {
          // N240 / D12: Never overwrite a readiness failure/timeout with `stopped` when the killed service closes!
          if (!failedByReadiness) {
            this.setState(scopeKey, step.key, { status: 'stopped', exitCode: code });
          }
        }
      });

      if (ready && 'log' in ready) {
        const timeoutMs = clampTimeoutMs(ready.timeoutSeconds);
        timer = setTimeout(() => {
          finish(false, 'failed', `Timed out waiting ${ready.timeoutSeconds ?? 30}s for log "${ready.log}".`);
          terminateTimedOutService();
        }, timeoutMs);
      } else if (ready && 'command' in ready) {
        // 4-16: Resolve readiness probe command cwd independently against repository root (NEVER inheriting service startCommand cwd!)
        const probeCmd = step.readyCommand?.run ?? diagnosticCommands?.[ready.command];
        const timeoutMs = clampTimeoutMs(ready.timeoutSeconds);
        if (!probeCmd) {
          finish(false, 'failed', `Readiness command "${ready.command}" not found in repository config.`);
          terminateTimedOutService();
          return;
        }
        if (UNSAFE_CMD_CONTROL_RE.test(probeCmd)) {
          finish(false, 'failed', 'Refused to execute readiness command containing unsafe ASCII control characters.');
          terminateTimedOutService();
          return;
        }
        const initialProbeDir = resolveConfinedRunnerWorkDir(step.cwd!, step.readyCommand?.cwd);
        if (!initialProbeDir.ok) {
          finish(false, 'failed', initialProbeDir.reason);
          terminateTimedOutService();
          return;
        }
        timer = setTimeout(() => {
          finish(false, 'failed', `Timed out waiting ${ready.timeoutSeconds ?? 30}s for readiness command "${ready.command}".`);
          terminateTimedOutService();
        }, timeoutMs);

        // 4-17: Strictly ONE in-flight readiness probe at a time, with error handling and clean termination!
        const runSingleProbe = () => {
          if (settled || this.sessionGeneration !== myGen) return;
          const curProbeDir = resolveConfinedRunnerWorkDir(step.cwd!, step.readyCommand?.cwd);
          if (!curProbeDir.ok) {
            finish(false, 'failed', curProbeDir.reason);
            terminateTimedOutService();
            return;
          }
          // R189: Guard synchronous spawn() errors on readiness probes too
          let probe: ChildProcess;
          try {
            probe = spawn(probeCmd, {
              cwd: curProbeDir.workDir,
              shell: true,
              detached: process.platform !== 'win32',
              stdio: 'ignore',
              windowsHide: true,
            });
          } catch (err) {
            finish(false, 'failed', redactText((err as Error).message));
            terminateTimedOutService();
            return;
          }
          activeProbe = probe;
          this.activeProbes.set(fk, probe);

          let probeDone = false;
          const scheduleNext = () => {
            if (probeDone) return;
            probeDone = true;
            if (activeProbe === probe) activeProbe = null;
            if (this.activeProbes.get(fk) === probe) this.activeProbes.delete(fk);
            if (!settled && this.sessionGeneration === myGen) {
              nextProbeTimer = setTimeout(runSingleProbe, 500);
            }
          };

          probe.on('error', () => {
            scheduleNext();
          });
          probe.on('close', code => {
            if (activeProbe === probe) activeProbe = null;
            if (this.activeProbes.get(fk) === probe) this.activeProbes.delete(fk);
            if (code === 0 && !settled) {
              finish(true, 'ready', `Readiness command "${ready.command}" succeeded.`);
              return;
            }
            scheduleNext();
          });
        };
        runSingleProbe();
      } else {
        // Manual readiness gate: waits for explicit Confirm ready
        const expected = ready && 'manual' in ready ? ready.manual.expected : 'Confirm service is ready.';
        this.setState(scopeKey, step.key, { status: 'awaiting-manual', reason: expected });
        this.manualWaiters.set(fk, () => {
          if (!settled) {
            settled = true;
            this.inFlightKeys.delete(fk);
            this.activeCleanup.delete(fk);
            resolvePromise(true);
          }
        });
      }
    });
  }

  /**
   * Stops ALL controlled services, active finite commands, active readiness probes,
   * in-flight probe terminations, AND cancels/joins all active batch schedulers (4-13, 4-14, R190, R194).
   */
  async stopControlledServices(): Promise<StopProcessesResult> {
    // 4-13: Cancel ALL active batch schedulers FIRST so no subsequent step can launch!
    const batchDones: Array<Promise<void>> = [];
    for (const batch of this.activeBatches) {
      batch.cancelled = true;
      batchDones.push(batch.done);
    }

    // Cancel all readiness timers / manual waiters
    for (const cancel of [...this.activeCleanup.values()]) {
      cancel();
    }
    this.activeCleanup.clear();
    this.manualWaiters.clear();

    const failedKeys: Array<{ key: string; reason: string }> = [];
    const tasks: Array<Promise<void>> = [...this.pendingTerminations];

    const stopMap = (map: Map<string, ChildProcess>, markStoppedState: boolean) => {
      for (const [fk, proc] of [...map.entries()]) {
        this.explicitlyStopped.add(proc);
        tasks.push(
          terminateProcessTree(proc).then(res => {
            if (!res.ok) {
              failedKeys.push({ key: fk, reason: res.reason ?? 'Process tree remained alive.' });
              return;
            }
            if (map.get(fk) === proc) map.delete(fk);
            const meta = this.processMeta.get(fk);
            this.processMeta.delete(fk);
            this.inFlightKeys.delete(fk);
            if (markStoppedState) {
              // R194: Use exact stored `{ scopeKey, actionKey }` (falling back to lastIndexOf('\0'))
              // so VS Code's `repo\0guide\0planId` scopeKeys reliably transition to `stopped`!
              let sc = meta?.scopeKey;
              let ak = meta?.actionKey;
              if (!sc || !ak) {
                const sep = fk.lastIndexOf('\0');
                if (sep >= 0) {
                  sc = fk.slice(0, sep);
                  ak = fk.slice(sep + 1);
                }
              }
              if (sc && ak && this.statesByScope.get(sc)?.has(ak)) {
                this.setState(sc, ak, { status: 'stopped' });
              }
            }
          }),
        );
      }
    };

    stopMap(this.activeProbes, false);
    stopMap(this.commandProcesses, true);
    stopMap(this.serviceProcesses, true);

    await Promise.all(tasks);
    if (this.pendingTerminations.size > 0) {
      await Promise.all([...this.pendingTerminations]);
    }
    // R190: Bound joining active batch schedulers so a stuck grandchild can NEVER hang Stop/Finish review!
    if (batchDones.length > 0) {
      let joinTimer: NodeJS.Timeout | undefined;
      const joined = await Promise.race([
        Promise.all(batchDones).then(() => true),
        new Promise<boolean>(r => {
          joinTimer = setTimeout(() => r(false), STOP_BATCH_JOIN_TIMEOUT_MS);
          joinTimer.unref?.();
        }),
      ]);
      if (joinTimer) clearTimeout(joinTimer);
      if (!joined) {
        failedKeys.push({
          key: 'batch-scheduler',
          reason: `Timed out after ${STOP_BATCH_JOIN_TIMEOUT_MS}ms waiting for active batch scheduler to stop.`,
        });
      }
    }
    return { ok: failedKeys.length === 0, failedKeys };
  }

  /**
   * Resets review-session execution state on Finish review (4-12):
   * revokes all sibling grants, clears logs/statuses/waiters, invalidates in-flight batches,
   * and either stops all controlled processes or detaches kept services cleanly from future reviews.
   */
  async resetSession(options: { keepServicesRunning?: boolean } = {}): Promise<StopProcessesResult> {
    this.sessionGeneration++;
    this.grants.clear();
    this.confirmedExternalDeps.clear();

    let stopRes: StopProcessesResult = { ok: true, failedKeys: [] };
    if (!options.keepServicesRunning) {
      stopRes = await this.stopControlledServices();
    } else {
      // Cancel in-flight batches/waiters/probes/commands and detach kept services so they never satisfy a future guide!
      const batchDones: Array<Promise<void>> = [];
      for (const batch of this.activeBatches) {
        batch.cancelled = true;
        batchDones.push(batch.done);
      }
      for (const cancel of [...this.activeCleanup.values()]) cancel();
      this.activeCleanup.clear();
      this.manualWaiters.clear();
      for (const [fk, probe] of [...this.activeProbes.entries()]) {
        this.explicitlyStopped.add(probe);
        await terminateProcessTree(probe, 800);
        this.activeProbes.delete(fk);
      }
      if (this.pendingTerminations.size > 0) {
        await Promise.all([...this.pendingTerminations]);
      }
      for (const [fk, cmd] of [...this.commandProcesses.entries()]) {
        this.explicitlyStopped.add(cmd);
        await terminateProcessTree(cmd, 800);
        this.commandProcesses.delete(fk);
        this.processMeta.delete(fk);
      }
      if (batchDones.length > 0) {
        let joinTimer: NodeJS.Timeout | undefined;
        await Promise.race([
          Promise.all(batchDones),
          new Promise<void>(r => {
            joinTimer = setTimeout(r, STOP_BATCH_JOIN_TIMEOUT_MS);
            joinTimer.unref?.();
          }),
        ]);
        if (joinTimer) clearTimeout(joinTimer);
      }
      this.serviceProcesses.clear();
      this.processMeta.clear();
      this.inFlightKeys.clear();
    }

    this.statesByScope.clear();
    this.emit(DEFAULT_SCOPE, 'reset');
    return stopRes;
  }
}
