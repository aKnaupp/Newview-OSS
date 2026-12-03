import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { canonicalizeFsPath } from '@newview/core';
import {
  buildBareGitDirPrefix,
  buildSafeConfigFlags,
  buildSafeGitEnv,
  isBareGitRepo,
  onGitBinaryChange,
  recordGitSpawn,
  resolveGitBinaryStrict,
} from './exec.js';

const DEFAULT_IDLE_TTL_MS = 15_000;
const MAX_BATCH_BYTES = 128 * 1024 * 1024;
const HEADER_OBJECT_RE = /^([0-9a-f]{40,64}) (blob|tree|commit|tag) (\d+)$/;

export interface BatchObjectMeta {
  oid: string;
  type: string;
  size: number;
}

export interface GitBatchSessionOptions {
  cwd: string;
  objectDirectory?: string;
  alternateObjectDirectories?: string[];
  /**
   * When true (default when `objectDirectory` or `alternateObjectDirectories` is passed),
   * creates a dedicated non-pooled session that MUST be explicitly disposed by the caller so
   * ephemeral temp object directories are never held open on Windows (`EPERM`).
   */
  ephemeral?: boolean;
  idleTtlMs?: number;
}

interface PendingCheckSlot {
  spec: string;
  cancelled: boolean;
  resolve: (meta: BatchObjectMeta | null) => void;
  reject: (err: Error) => void;
}

interface PendingContentSlot {
  spec: string;
  cancelled: boolean;
  resolve: (data: { oid: string; type: string; bytes: Buffer } | null) => void;
  reject: (err: Error) => void;
}

function hasUnsafeBatchSpecChar(spec: string): boolean {
  return spec.includes('\n') || spec.includes('\r') || spec.includes('\0');
}

function isAbortError(signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted);
}

function makeAbortError(): Error {
  const err = new Error('Git batch request cancelled');
  err.name = 'AbortError';
  return err;
}

/**
 * Persistent line-framed `git cat-file --batch-check=%(objectname) %(objecttype) %(objectsize)` reader.
 * Maintains strict FIFO slot alignment across caller cancellations so subsequent requests never shift.
 */
class BatchCheckReader {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private queue: PendingCheckSlot[] = [];
  private stdoutBuf: Buffer = Buffer.alloc(0);
  private stderrChunks: string[] = [];
  private disposed = false;

  constructor(
    private readonly cwd: string,
    private readonly gitBin: string,
    private readonly barePrefix: string[],
    private readonly env: NodeJS.ProcessEnv,
    private readonly touchActivity: () => void,
  ) {}

  private ensureStarted(): ChildProcessWithoutNullStreams {
    if (this.disposed) {
      throw new Error('GitBatchSession has been disposed.');
    }
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) {
      return this.proc;
    }
    recordGitSpawn();
    const args = [
      ...this.barePrefix,
      ...buildSafeConfigFlags(),
      'cat-file',
      '--batch-check=%(objectname) %(objecttype) %(objectsize)',
    ];
    const child = spawn(this.gitBin, args, {
      cwd: this.cwd,
      env: this.env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc = child;
    this.stdoutBuf = Buffer.alloc(0);
    this.stderrChunks = [];

    child.stdout.on('data', (chunk: Buffer) => {
      this.touchActivity();
      this.stdoutBuf = this.stdoutBuf.length === 0 ? chunk : Buffer.concat([this.stdoutBuf, chunk]);
      this.drainLines();
    });

    child.stderr.on('data', (chunk: Buffer) => {
      if (this.stderrChunks.length < 32) {
        this.stderrChunks.push(chunk.toString('utf8'));
      }
    });

    const handleExit = (err?: Error, code?: number | null) => {
      if (this.proc === child) {
        this.proc = null;
      }
      const stderrText = this.stderrChunks.join('').trim();
      const failure =
        err ??
        new Error(
          `git cat-file --batch-check exited unexpectedly (status ${code ?? -1})${stderrText ? `: ${stderrText}` : ''}`,
        );
      const pending = this.queue;
      this.queue = [];
      for (const slot of pending) {
        if (!slot.cancelled) {
          slot.reject(failure);
        }
      }
    };

    child.on('error', err => handleExit(err));
    child.on('close', code => handleExit(undefined, code));

    return child;
  }

  private drainLines(): void {
    while (this.queue.length > 0) {
      const nl = this.stdoutBuf.indexOf(0x0a);
      if (nl < 0) break;
      const lineBuf = this.stdoutBuf.subarray(0, nl);
      this.stdoutBuf = this.stdoutBuf.subarray(nl + 1);
      const slot = this.queue.shift()!;
      if (slot.cancelled) continue;

      // Strip only a single trailing CR if Git on Windows emitted CRLF on header lines
      const rawLine =
        lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d
          ? lineBuf.subarray(0, lineBuf.length - 1).toString('utf8')
          : lineBuf.toString('utf8');

      if (!rawLine || rawLine === `${slot.spec} missing` || rawLine === `${slot.spec} ambiguous`) {
        slot.resolve(null);
        continue;
      }
      const match = HEADER_OBJECT_RE.exec(rawLine);
      if (!match) {
        if (rawLine.endsWith(' missing') || rawLine.endsWith(' ambiguous')) {
          slot.resolve(null);
        } else {
          slot.resolve(null);
        }
        continue;
      }
      const size = Number(match[3]);
      if (!Number.isFinite(size) || size < 0) {
        slot.resolve(null);
        continue;
      }
      slot.resolve({ oid: match[1], type: match[2], size });
    }
  }

  checkOne(spec: string, signal?: AbortSignal): Promise<BatchObjectMeta | null> {
    if (isAbortError(signal)) return Promise.reject(makeAbortError());
    this.touchActivity();
    const child = this.ensureStarted();

    return new Promise<BatchObjectMeta | null>((resolve, reject) => {
      const slot: PendingCheckSlot = {
        spec,
        cancelled: false,
        resolve,
        reject,
      };
      const onAbort = () => {
        if (!slot.cancelled) {
          slot.cancelled = true;
          reject(makeAbortError());
        }
      };
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      const wrappedResolve = (meta: BatchObjectMeta | null) => {
        signal?.removeEventListener('abort', onAbort);
        resolve(meta);
      };
      const wrappedReject = (err: Error) => {
        signal?.removeEventListener('abort', onAbort);
        reject(err);
      };
      slot.resolve = wrappedResolve;
      slot.reject = wrappedReject;

      this.queue.push(slot);
      child.stdin.write(spec + '\n', 'utf8');
    });
  }

  dispose(): void {
    this.disposed = true;
    const child = this.proc;
    this.proc = null;
    const pending = this.queue;
    this.queue = [];
    for (const slot of pending) {
      if (!slot.cancelled) {
        slot.reject(new Error('GitBatchSession disposed'));
      }
    }
    if (child && !child.killed) {
      try {
        child.stdin.end();
      } catch {
        // Ignore
      }
      try {
        child.kill();
      } catch {
        // Ignore
      }
    }
  }
}

/**
 * Persistent binary-safe `git cat-file --batch` reader.
 * Strictly frames `<oid> <type> <size>\n` followed by `<size>` raw bytes and `\n`, supporting
 * empty blobs, embedded NUL bytes, arbitrary stdout chunk boundaries, and FIFO-safe cancellation.
 */
class BatchContentReader {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private queue: PendingContentSlot[] = [];
  private chunks: Buffer[] = [];
  private bufferedLen = 0;
  private currentHeader: { oid: string; type: string; size: number } | null = null;
  private stderrChunks: string[] = [];
  private disposed = false;

  constructor(
    private readonly cwd: string,
    private readonly gitBin: string,
    private readonly barePrefix: string[],
    private readonly env: NodeJS.ProcessEnv,
    private readonly touchActivity: () => void,
  ) {}

  private ensureStarted(): ChildProcessWithoutNullStreams {
    if (this.disposed) {
      throw new Error('GitBatchSession has been disposed.');
    }
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) {
      return this.proc;
    }
    recordGitSpawn();
    const args = [...this.barePrefix, ...buildSafeConfigFlags(), 'cat-file', '--batch'];
    const child = spawn(this.gitBin, args, {
      cwd: this.cwd,
      env: this.env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc = child;
    this.chunks = [];
    this.bufferedLen = 0;
    this.currentHeader = null;
    this.stderrChunks = [];

    child.stdout.on('data', (chunk: Buffer) => {
      this.touchActivity();
      if (chunk.length > 0) {
        this.chunks.push(chunk);
        this.bufferedLen += chunk.length;
        this.drainFrames();
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      if (this.stderrChunks.length < 32) {
        this.stderrChunks.push(chunk.toString('utf8'));
      }
    });

    const handleExit = (err?: Error, code?: number | null) => {
      if (this.proc === child) {
        this.proc = null;
      }
      this.chunks = [];
      this.bufferedLen = 0;
      this.currentHeader = null;
      const stderrText = this.stderrChunks.join('').trim();
      const failure =
        err ??
        new Error(
          `git cat-file --batch exited unexpectedly (status ${code ?? -1})${stderrText ? `: ${stderrText}` : ''}`,
        );
      const pending = this.queue;
      this.queue = [];
      for (const slot of pending) {
        if (!slot.cancelled) {
          slot.reject(failure);
        }
      }
    };

    child.on('error', err => handleExit(err));
    child.on('close', code => handleExit(undefined, code));

    return child;
  }

  private flattenIfNeeded(): Buffer {
    if (this.chunks.length === 0) return Buffer.alloc(0);
    if (this.chunks.length === 1) return this.chunks[0];
    const joined = Buffer.concat(this.chunks, this.bufferedLen);
    this.chunks = [joined];
    return joined;
  }

  private consumeBytes(count: number): Buffer {
    const joined = this.flattenIfNeeded();
    const out = Buffer.from(joined.subarray(0, count));
    if (count >= joined.length) {
      this.chunks = [];
      this.bufferedLen = 0;
    } else {
      this.chunks = [joined.subarray(count)];
      this.bufferedLen = joined.length - count;
    }
    return out;
  }

  private drainFrames(): void {
    while (this.queue.length > 0) {
      if (!this.currentHeader) {
        const joined = this.flattenIfNeeded();
        const nl = joined.indexOf(0x0a);
        if (nl < 0) return;

        const headerSlice = joined.subarray(0, nl);
        if (nl + 1 >= joined.length) {
          this.chunks = [];
          this.bufferedLen = 0;
        } else {
          this.chunks = [joined.subarray(nl + 1)];
          this.bufferedLen = joined.length - (nl + 1);
        }

        const headerLine = headerSlice.toString('utf8');
        const slot = this.queue[0];

        if (headerLine === `${slot.spec} missing` || headerLine === `${slot.spec} ambiguous`) {
          this.queue.shift();
          if (!slot.cancelled) slot.resolve(null);
          continue;
        }

        const match = HEADER_OBJECT_RE.exec(headerLine);
        if (!match) {
          // Unexpected framing; reset process and reject remaining slots so bytes never mix across OIDs
          this.resetOnFramingError(`Unexpected git cat-file --batch header: "${headerLine.slice(0, 120)}"`);
          return;
        }
        const size = Number(match[3]);
        if (!Number.isFinite(size) || size < 0 || size > MAX_BATCH_BYTES) {
          this.resetOnFramingError(`Object size ${match[3]} exceeds MAX_BATCH_BYTES (${MAX_BATCH_BYTES})`);
          return;
        }
        this.currentHeader = { oid: match[1], type: match[2], size };
      }

      // Need `size` body bytes + 1 trailing LF (`0x0a`)
      const need = this.currentHeader.size + 1;
      if (this.bufferedLen < need) return;

      const raw = this.consumeBytes(need);
      const header = this.currentHeader;
      this.currentHeader = null;
      const slot = this.queue.shift()!;
      if (slot.cancelled) continue;

      const payload = raw.subarray(0, header.size);
      slot.resolve({ oid: header.oid, type: header.type, bytes: Buffer.from(payload) });
    }
  }

  private resetOnFramingError(message: string): void {
    const child = this.proc;
    this.proc = null;
    this.chunks = [];
    this.bufferedLen = 0;
    this.currentHeader = null;
    const err = new Error(message);
    const pending = this.queue;
    this.queue = [];
    for (const slot of pending) {
      if (!slot.cancelled) slot.reject(err);
    }
    if (child && !child.killed) {
      try {
        child.kill();
      } catch {
        // Ignore
      }
    }
  }

  readOne(spec: string, signal?: AbortSignal): Promise<{ oid: string; type: string; bytes: Buffer } | null> {
    if (isAbortError(signal)) return Promise.reject(makeAbortError());
    this.touchActivity();
    const child = this.ensureStarted();

    return new Promise((resolve, reject) => {
      const slot: PendingContentSlot = {
        spec,
        cancelled: false,
        resolve,
        reject,
      };
      const onAbort = () => {
        if (!slot.cancelled) {
          slot.cancelled = true;
          reject(makeAbortError());
        }
      };
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      slot.resolve = val => {
        signal?.removeEventListener('abort', onAbort);
        resolve(val);
      };
      slot.reject = err => {
        signal?.removeEventListener('abort', onAbort);
        reject(err);
      };
      this.queue.push(slot);
      child.stdin.write(spec + '\n', 'utf8');
    });
  }

  dispose(): void {
    this.disposed = true;
    const child = this.proc;
    this.proc = null;
    this.chunks = [];
    this.bufferedLen = 0;
    this.currentHeader = null;
    const pending = this.queue;
    this.queue = [];
    for (const slot of pending) {
      if (!slot.cancelled) {
        slot.reject(new Error('GitBatchSession disposed'));
      }
    }
    if (child && !child.killed) {
      try {
        child.stdin.end();
      } catch {
        // Ignore
      }
      try {
        child.kill();
      } catch {
        // Ignore
      }
    }
  }
}

/**
 * Isolated 1-shot async fallback for specs containing newlines/CR/NUL or when isolating
 * missing promisor objects after a mid-batch exit on partial clones (`G03`, `G04`, `R1-A1`).
 */
function runSingleGitCatFileAsync(
  cwd: string,
  gitBin: string,
  barePrefix: string[],
  env: NodeJS.ProcessEnv,
  args: string[],
  signal?: AbortSignal,
): Promise<{ ok: boolean; stdout: Buffer; stderr: string }> {
  if (isAbortError(signal)) return Promise.reject(makeAbortError());
  if (args.some(a => a.includes('\0'))) {
    return Promise.resolve({ ok: false, stdout: Buffer.alloc(0), stderr: 'invalid NUL byte in git arg' });
  }
  recordGitSpawn();
  return new Promise((resolve, reject) => {
    const child = spawn(gitBin, [...barePrefix, ...buildSafeConfigFlags(), ...args], {
      cwd,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out: Buffer[] = [];
    let outLen = 0;
    const errChunks: string[] = [];
    let settled = false;

    const onAbort = () => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch {
        // Ignore
      }
      reject(makeAbortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (chunk: Buffer) => {
      outLen += chunk.length;
      if (outLen <= MAX_BATCH_BYTES) {
        out.push(chunk);
      } else {
        try {
          child.kill();
        } catch {
          // Ignore
        }
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (errChunks.length < 16) errChunks.push(chunk.toString('utf8'));
    });
    child.on('error', err => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      resolve({ ok: false, stdout: Buffer.alloc(0), stderr: err.message });
    });
    child.on('close', code => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      resolve({
        ok: code === 0 && outLen <= MAX_BATCH_BYTES,
        stdout: outLen <= MAX_BATCH_BYTES ? Buffer.concat(out, outLen) : Buffer.alloc(0),
        stderr: errChunks.join(''),
      });
    });
  });
}

export class GitBatchSession {
  private readonly checkReader: BatchCheckReader;
  private readonly contentReader: BatchContentReader;
  private readonly gitBin: string;
  private readonly barePrefix: string[];
  private readonly env: NodeJS.ProcessEnv;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly idleTtlMs: number;
  private disposed = false;

  constructor(
    readonly cwd: string,
    options: {
      objectDirectory?: string;
      alternateObjectDirectories?: string[];
      idleTtlMs?: number;
      onIdleDispose?: () => void;
    } = {},
  ) {
    const gitBin = resolveGitBinaryStrict();
    if (!gitBin) {
      throw new Error('Git executable not found.');
    }
    this.gitBin = gitBin;
    this.barePrefix = buildBareGitDirPrefix(cwd);
    this.env = buildSafeGitEnv(
      options.objectDirectory,
      options.alternateObjectDirectories
        ? { alternateObjectDirectories: options.alternateObjectDirectories }
        : undefined,
    );
    this.idleTtlMs = options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
    const touch = () => this.resetIdleTimer(options.onIdleDispose);
    this.checkReader = new BatchCheckReader(cwd, gitBin, this.barePrefix, this.env, touch);
    this.contentReader = new BatchContentReader(cwd, gitBin, this.barePrefix, this.env, touch);
    touch();
  }

  private resetIdleTimer(onIdleDispose?: () => void): void {
    if (this.disposed || this.idleTtlMs <= 0) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.dispose();
      onIdleDispose?.();
    }, this.idleTtlMs);
    this.idleTimer.unref?.();
  }

  async checkObjects(
    specs: Iterable<string>,
    signal?: AbortSignal,
  ): Promise<Map<string, BatchObjectMeta>> {
    if (isAbortError(signal)) throw makeAbortError();
    const unique = [...new Set([...specs].filter(s => s && !s.startsWith('-') && !/^0+$/.test(s)))];
    const out = new Map<string, BatchObjectMeta>();
    if (unique.length === 0) return out;

    const safeSpecs: string[] = [];
    const unsafeSpecs: string[] = [];
    for (const s of unique) {
      if (hasUnsafeBatchSpecChar(s)) unsafeSpecs.push(s);
      else safeSpecs.push(s);
    }

    if (safeSpecs.length > 0) {
      try {
        const results = await Promise.all(
          safeSpecs.map(spec => this.checkReader.checkOne(spec, signal)),
        );
        for (let i = 0; i < safeSpecs.length; i++) {
          const meta = results[i];
          if (meta) out.set(safeSpecs[i], meta);
        }
      } catch (err) {
        if ((err as Error).name === 'AbortError' || isAbortError(signal)) throw err;
        // Mid-batch exit (e.g. partial clone missing promisor on Git <2.44): isolate per spec!
        for (const spec of safeSpecs) {
          if (isAbortError(signal)) throw makeAbortError();
          try {
            const meta = await this.checkReader.checkOne(spec, signal);
            if (meta) out.set(spec, meta);
          } catch (singleErr) {
            if ((singleErr as Error).name === 'AbortError') throw singleErr;
          }
        }
      }
    }

    for (const spec of unsafeSpecs) {
      if (isAbortError(signal)) throw makeAbortError();
      if (spec.includes('\0') || spec.startsWith('-')) continue;
      const typeRes = await runSingleGitCatFileAsync(
        this.cwd,
        this.gitBin,
        this.barePrefix,
        this.env,
        ['cat-file', '-t', '--end-of-options', spec],
        signal,
      );
      if (!typeRes.ok) continue;
      const sizeRes = await runSingleGitCatFileAsync(
        this.cwd,
        this.gitBin,
        this.barePrefix,
        this.env,
        ['cat-file', '-s', '--end-of-options', spec],
        signal,
      );
      const oidRes = await runSingleGitCatFileAsync(
        this.cwd,
        this.gitBin,
        this.barePrefix,
        this.env,
        ['rev-parse', '--verify', '--end-of-options', spec],
        signal,
      );
      if (!sizeRes.ok || !oidRes.ok) continue;
      const size = Number(sizeRes.stdout.toString('utf8').trim());
      if (Number.isFinite(size) && size >= 0) {
        out.set(spec, {
          oid: oidRes.stdout.toString('utf8').trim(),
          type: typeRes.stdout.toString('utf8').trim(),
          size,
        });
      }
    }

    return out;
  }

  async hasObjects(specs: Iterable<string>, signal?: AbortSignal): Promise<Map<string, boolean>> {
    const list = [...new Set([...specs].filter(Boolean))];
    const present = await this.checkObjects(list, signal);
    const out = new Map<string, boolean>();
    for (const s of list) {
      out.set(s, present.has(s));
    }
    return out;
  }

  async readBlobs(
    oids: Iterable<string>,
    signal?: AbortSignal,
  ): Promise<Map<string, Buffer>> {
    if (isAbortError(signal)) throw makeAbortError();
    const unique = [...new Set([...oids].filter(o => o && !o.startsWith('-') && !/^0+$/.test(o)))];
    const out = new Map<string, Buffer>();
    if (unique.length === 0) return out;

    // Pre-check metadata so oversized objects never breach MAX_BATCH_BYTES and non-blobs are skipped
    const metaMap = await this.checkObjects(unique, signal);
    const readableOids: string[] = [];
    for (const [spec, meta] of metaMap.entries()) {
      if (meta.type === 'blob' && meta.size <= MAX_BATCH_BYTES && !hasUnsafeBatchSpecChar(spec)) {
        readableOids.push(spec);
      }
    }
    if (readableOids.length === 0) return out;

    try {
      const entries = await Promise.all(
        readableOids.map(oid => this.contentReader.readOne(oid, signal)),
      );
      for (let i = 0; i < readableOids.length; i++) {
        const entry = entries[i];
        if (entry && entry.type === 'blob') {
          out.set(readableOids[i], entry.bytes);
        }
      }
    } catch (err) {
      if ((err as Error).name === 'AbortError' || isAbortError(signal)) throw err;
      // Mid-batch failure (crash or partial clone): isolate per OID via 1-shot cat-file blob without mixing bytes
      for (const oid of readableOids) {
        if (isAbortError(signal)) throw makeAbortError();
        if (oid.startsWith('-')) continue;
        const single = await runSingleGitCatFileAsync(
          this.cwd,
          this.gitBin,
          this.barePrefix,
          this.env,
          ['cat-file', '--end-of-options', 'blob', oid],
          signal,
        );
        if (single.ok) {
          out.set(oid, single.stdout);
        }
      }
    }

    return out;
  }

  async readBlob(oid: string, signal?: AbortSignal): Promise<Buffer | null> {
    const map = await this.readBlobs([oid], signal);
    return map.get(oid) ?? null;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.checkReader.dispose();
    this.contentReader.dispose();
  }
}

const sessionPool = new Map<string, GitBatchSession>();

function poolKeyFor(options: GitBatchSessionOptions, gitBin: string): string {
  const canonCwd = canonicalizeFsPath(options.cwd);
  const canonObj = options.objectDirectory ? canonicalizeFsPath(options.objectDirectory) : '';
  const canonAlts = (options.alternateObjectDirectories ?? [])
    .map(d => canonicalizeFsPath(d))
    .sort()
    .join('\0');
  const bare = isBareGitRepo(options.cwd) ? 'bare' : 'wt';
  return `${canonCwd}\u0001${canonObj}\u0001${canonAlts}\u0001${gitBin}\u0001${bare}`;
}

/**
 * Acquires a persistent pooled `GitBatchSession` keyed by `(cwd, objectDir, sortedAltObjDirs, gitBin, isBare)`.
 * Ephemeral temp object dirs (`objectDirectory` / `alternateObjectDirectories`) default to non-pooled
 * sessions (`ephemeral: true`) so Windows never retains open file handles past `safeRemoveTempDir`.
 */
export function acquireGitBatchSession(options: GitBatchSessionOptions): {
  session: GitBatchSession;
  ephemeral: boolean;
} {
  const isEphemeral =
    options.ephemeral ??
    Boolean(options.objectDirectory || (options.alternateObjectDirectories && options.alternateObjectDirectories.length > 0));

  if (isEphemeral) {
    return {
      session: new GitBatchSession(options.cwd, {
        objectDirectory: options.objectDirectory,
        alternateObjectDirectories: options.alternateObjectDirectories,
        idleTtlMs: options.idleTtlMs ?? 0,
      }),
      ephemeral: true,
    };
  }

  const gitBin = resolveGitBinaryStrict();
  if (!gitBin) {
    throw new Error('Git executable not found.');
  }
  const key = poolKeyFor(options, gitBin);
  const existing = sessionPool.get(key);
  if (existing) {
    return { session: existing, ephemeral: false };
  }

  const created = new GitBatchSession(options.cwd, {
    idleTtlMs: options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS,
    onIdleDispose: () => {
      if (sessionPool.get(key) === created) {
        sessionPool.delete(key);
      }
    },
  });
  sessionPool.set(key, created);
  return { session: created, ephemeral: false };
}

export function disposeAllGitBatchSessions(): void {
  const sessions = [...sessionPool.values()];
  sessionPool.clear();
  for (const s of sessions) {
    s.dispose();
  }
}

// Subscribe without introducing a circular ESM import back from exec.ts (R1-M3)
onGitBinaryChange(() => {
  disposeAllGitBatchSessions();
});

/**
 * Explicitly async batch object check backed by `GitBatchSession`.
 */
export async function checkObjectsBatchAsync(
  cwd: string,
  specs: Iterable<string>,
  options: {
    objectDirectory?: string;
    alternateObjectDirectories?: string[];
    signal?: AbortSignal;
  } = {},
): Promise<Map<string, BatchObjectMeta>> {
  const { session, ephemeral } = acquireGitBatchSession({
    cwd,
    objectDirectory: options.objectDirectory,
    alternateObjectDirectories: options.alternateObjectDirectories,
  });
  try {
    return await session.checkObjects(specs, options.signal);
  } finally {
    if (ephemeral) session.dispose();
  }
}

/**
 * Explicitly async batch blob reader backed by `GitBatchSession`.
 */
export async function readBlobsBatchAsync(
  cwd: string,
  oids: Iterable<string>,
  options: {
    objectDirectory?: string;
    alternateObjectDirectories?: string[];
    signal?: AbortSignal;
  } = {},
): Promise<Map<string, Buffer>> {
  const { session, ephemeral } = acquireGitBatchSession({
    cwd,
    objectDirectory: options.objectDirectory,
    alternateObjectDirectories: options.alternateObjectDirectories,
  });
  try {
    return await session.readBlobs(oids, options.signal);
  } finally {
    if (ephemeral) session.dispose();
  }
}

/**
 * Explicitly async single blob reader backed by `GitBatchSession`.
 */
export async function readBlobBytesAsync(
  cwd: string,
  oid: string,
  options: {
    objectDirectory?: string;
    alternateObjectDirectories?: string[];
    signal?: AbortSignal;
  } = {},
): Promise<Buffer | null> {
  const map = await readBlobsBatchAsync(cwd, [oid], options);
  return map.get(oid) ?? null;
}
