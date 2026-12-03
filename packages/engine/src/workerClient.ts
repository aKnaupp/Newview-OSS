import { Worker } from 'node:worker_threads';
import type { CodeBlockViewModel, ContextPreviewModel, HostRuntimeConfig } from './protocol.js';
import type { StepResolutionPatch, WalkthroughAnalysisBundle } from './walkthroughModel.js';
import {
  DEFAULT_HOST_RUNTIME_CONFIG,
  type ContextForStepRpcParams,
  type IndexBuildRepoResult,
  type IndexBuildRpcParams,
  type IndexQueryRpcParams,
  type IndexQueryRpcResult,
  type LoadChangedFileDiffRpcParams,
  type ResolveStepRpcParams,
  type ValidateGuideRpcParams,
  type WalkthroughRpcParams,
  type WorkerBootstrapData,
  type WorkerLane,
  type WorkerRequest,
  type WorkerResponse,
} from './workerRuntime.js';

type DistributiveOmit<T, K extends keyof any> = T extends any ? Omit<T, K> : never;
type WorkerRequestPayload = DistributiveOmit<WorkerRequest, 'id' | 'cancelGen'>;

const INTERACTIVE_SLOT_WALKTHROUGH = 2;
const INTERACTIVE_SLOT_INDEX_QUERY = 3;
const BG_SLOT_PHASE2 = 2;
const BG_SLOT_INDEX = 3;

const INTERACTIVE_WALKTHROUGH_OPS: ReadonlyArray<WorkerRequest['op']> = [
  'walkthrough.phase1',
  'walkthrough.resolveStep',
  'walkthrough.contextForStep',
  'walkthrough.loadChangedFileDiff',
];

export class WorkerCancelledError extends Error {
  public readonly cancelled = true;
  constructor(message = 'Worker request cancelled') {
    super(message);
    this.name = 'WorkerCancelledError';
  }
}

interface PendingRpc {
  id: number;
  op: WorkerRequest['op'];
  cancelGen: number;
  opCancelSlot?: number;
  opCancelGen?: number;
  expectedConfigEpoch: number;
  cancellable: boolean;
  resolve: (value: { result: unknown; gitSpawnsUsed: number; configEpoch: number }) => void;
  reject: (err: Error) => void;
}

interface LaneRuntime {
  lane: WorkerLane;
  worker: Worker | null;
  cancelBuffer: SharedArrayBuffer;
  cancelView: Int32Array;
  cancelGen: number;
  opCancelGens: Record<number, number>;
  pending: Map<number, PendingRpc>;
  crashTimestamps: number[];
  syncedEpoch: number;
  pendingConfigSync?: Promise<void>;
}

export interface NewviewWorkerClientOptions {
  workerScriptPath?: string | URL;
  initialConfig?: Partial<HostRuntimeConfig>;
  onWorkerError?: (lane: WorkerLane, err: Error) => void;
}

const MAX_CRASHES_PER_WINDOW = 3;
const CRASH_WINDOW_MS = 30_000;

/**
 * Dual-lane Worker client (`interactive` + `background`) managing ESM `dist/newviewWorker.js` (`V03`, `V05`, `R2-A4`).
 * - `interactive` handles Phase 1 walkthrough, `resolveStep`, `contextForStep`, `loadChangedFileDiff`, `index.query`.
 * - `background` handles Phase 2 full walkthrough/coverage/disk-cache and `index.build`.
 * - Each lane owns a `SharedArrayBuffer` (`Int32Array`) for O(1) cooperative cancellation.
 * - Synchronizes `HostRuntimeConfig` on startup, config change, and crash respawn (with circuit breaker).
 * - Performs ordered `shutdown(1500ms)` before `worker.terminate()` so child `git` processes exit cleanly on Windows.
 */
export class NewviewWorkerClient {
  private readonly workerScriptPath: string | URL;
  private readonly onWorkerError?: (lane: WorkerLane, err: Error) => void;
  private hostConfig: HostRuntimeConfig;
  private nextRequestId = 1;
  private disposed = false;
  private readonly lanes: Record<WorkerLane, LaneRuntime>;

  constructor(options?: NewviewWorkerClientOptions) {
    this.workerScriptPath = options?.workerScriptPath ?? new URL('./newviewWorker.js', import.meta.url);
    this.onWorkerError = options?.onWorkerError;
    this.hostConfig = {
      ...DEFAULT_HOST_RUNTIME_CONFIG,
      ...(options?.initialConfig ?? {}),
    };
    this.lanes = {
      interactive: this.createLaneState('interactive'),
      background: this.createLaneState('background'),
    };
  }

  private createLaneState(lane: WorkerLane): LaneRuntime {
    // 16 bytes (4 x Int32): slot 0 = lane-wide gen, slot 1 = shutdown,
    // slot 2 = walkthrough.phase1 (interactive) / walkthrough.phase2 (background),
    // slot 3 = index.query (interactive) / index.build (background)
    const cancelBuffer = new SharedArrayBuffer(16);
    const cancelView = new Int32Array(cancelBuffer);
    return {
      lane,
      worker: null,
      cancelBuffer,
      cancelView,
      cancelGen: 0,
      opCancelGens: { 2: 0, 3: 0 },
      pending: new Map(),
      crashTimestamps: [],
      syncedEpoch: -1,
    };
  }

  getHostConfig(): HostRuntimeConfig {
    return {
      ...this.hostConfig,
      trustedFilterRepos: [...this.hostConfig.trustedFilterRepos],
      trustedWorkspaceRoots: [...this.hostConfig.trustedWorkspaceRoots],
    };
  }

  private syncLaneConfig(laneState: LaneRuntime): Promise<void> {
    if (!laneState.worker) return Promise.resolve();
    const targetEpoch = this.hostConfig.configEpoch;
    if (laneState.syncedEpoch >= targetEpoch) return Promise.resolve();
    const run = async () => {
      while (laneState.worker && laneState.syncedEpoch < this.hostConfig.configEpoch) {
        const epoch = this.hostConfig.configEpoch;
        await this.sendRaw(laneState, { op: 'updateHostConfig', config: this.getHostConfig() }, false);
        laneState.syncedEpoch = Math.max(laneState.syncedEpoch, epoch);
      }
    };
    const p = (laneState.pendingConfigSync ?? Promise.resolve())
      .catch(() => {})
      .then(run)
      .catch(() => {
        // Will resync on respawn
      })
      .finally(() => {
        if (laneState.pendingConfigSync === p) {
          laneState.pendingConfigSync = undefined;
        }
      });
    laneState.pendingConfigSync = p;
    return p;
  }

  async updateHostConfig(
    patch: Partial<Omit<HostRuntimeConfig, 'configEpoch'>>,
    options?: { awaitBackground?: boolean; cancelBackground?: boolean },
  ): Promise<number> {
    this.hostConfig = {
      ...this.hostConfig,
      ...patch,
      configEpoch: this.hostConfig.configEpoch + 1,
    };
    const epoch = this.hostConfig.configEpoch;
    if (options?.cancelBackground) {
      this.cancelLane('background');
    }
    const syncs: Promise<unknown>[] = [];
    if (this.lanes.interactive.worker) {
      syncs.push(this.syncLaneConfig(this.lanes.interactive));
    }
    if (this.lanes.background.worker) {
      const bgSync = this.syncLaneConfig(this.lanes.background);
      if (options?.awaitBackground !== false) {
        syncs.push(bgSync);
      }
    }
    await Promise.all(syncs);
    return epoch;
  }

  /**
   * Cancels any in-flight interactive walkthrough RPCs (`phase1`, `resolveStep`, `contextForStep`,
   * `loadChangedFileDiff`) without interrupting independent `index.query` searches on the interactive lane.
   */
  cancelWalkthroughInteractive(): number {
    return this.cancelLaneSlot('interactive', INTERACTIVE_SLOT_WALKTHROUGH, INTERACTIVE_WALKTHROUGH_OPS);
  }

  /**
   * Cancels any in-flight `walkthrough.phase2` work on the background lane without interrupting
   * independent background workloads like `index.build`.
   */
  cancelWalkthroughPhase2(): number {
    return this.cancelLaneSlot('background', BG_SLOT_PHASE2, ['walkthrough.phase2']);
  }

  /**
   * Atomically bumps the lane's `SharedArrayBuffer` cancellation generation and rejects any
   * in-flight cancellable RPCs on that lane without affecting non-cancellable lifecycle calls.
   */
  cancelLane(lane: WorkerLane): number {
    const state = this.lanes[lane];
    const nextGen = Atomics.add(state.cancelView, 0, 1) + 1;
    state.cancelGen = nextGen;
    for (const [id, pending] of [...state.pending.entries()]) {
      if (pending.cancellable && pending.cancelGen < nextGen) {
        state.pending.delete(id);
        pending.reject(new WorkerCancelledError(`Superseded on ${lane} lane`));
      }
    }
    return nextGen;
  }

  /**
   * Atomically bumps an op-specific cancellation slot (slot 2 or slot 3) on the given lane
   * so cancelling one workload never cancels an independent workload sharing the same lane.
   */
  private cancelLaneSlot(
    lane: WorkerLane,
    slot: number,
    targetOps: ReadonlyArray<WorkerRequest['op']>,
  ): number {
    const state = this.lanes[lane];
    const nextOpGen = Atomics.add(state.cancelView, slot, 1) + 1;
    state.opCancelGens[slot] = nextOpGen;
    for (const [id, pending] of [...state.pending.entries()]) {
      if (
        pending.cancellable &&
        targetOps.includes(pending.op) &&
        (pending.opCancelGen ?? 0) < nextOpGen
      ) {
        state.pending.delete(id);
        pending.reject(new WorkerCancelledError(`Superseded ${pending.op} on ${lane} lane`));
      }
    }
    return nextOpGen;
  }

  private ensureWorker(state: LaneRuntime): Worker {
    if (this.disposed) {
      throw new Error('NewviewWorkerClient has been shut down.');
    }
    if (state.worker) return state.worker;

    // Circuit breaker against tight crash loops
    const now = Date.now();
    state.crashTimestamps = state.crashTimestamps.filter(t => now - t < CRASH_WINDOW_MS);
    if (state.crashTimestamps.length >= MAX_CRASHES_PER_WINDOW) {
      throw new Error(
        `Newview ${state.lane} worker exceeded crash circuit breaker (${MAX_CRASHES_PER_WINDOW} crashes in ${CRASH_WINDOW_MS / 1000}s).`,
      );
    }

    // Reset shutdown flag and sync all generation slots in SharedArrayBuffer before spawning fresh worker
    Atomics.store(state.cancelView, 1, 0);
    Atomics.store(state.cancelView, 0, state.cancelGen);
    Atomics.store(state.cancelView, 2, state.opCancelGens[2] ?? 0);
    Atomics.store(state.cancelView, 3, state.opCancelGens[3] ?? 0);

    const bootstrap: WorkerBootstrapData = {
      lane: state.lane,
      cancelBuffer: state.cancelBuffer,
      initialConfig: this.getHostConfig(),
    };
    const worker = new Worker(this.workerScriptPath, { workerData: bootstrap });
    state.worker = worker;
    state.syncedEpoch = this.hostConfig.configEpoch;

    worker.on('message', (msg: WorkerResponse) => {
      if (!msg || typeof msg !== 'object') return;
      const pending = state.pending.get(msg.id);
      if (!pending) return;
      state.pending.delete(msg.id);

      if (!msg.ok) {
        if (msg.cancelled) {
          pending.reject(new WorkerCancelledError(msg.error));
        } else {
          pending.reject(new Error(msg.error));
        }
        return;
      }

      if (pending.cancellable && msg.configEpoch < pending.expectedConfigEpoch) {
        pending.reject(new WorkerCancelledError('Discarded stale configEpoch worker reply'));
        return;
      }

      pending.resolve({
        result: msg.result,
        gitSpawnsUsed: msg.gitSpawnsUsed,
        configEpoch: msg.configEpoch,
      });
    });

    const handleFailure = (err: Error) => {
      if (state.worker !== worker) return;
      state.worker = null;
      state.pendingConfigSync = undefined;
      if (!this.disposed) {
        state.crashTimestamps.push(Date.now());
        this.onWorkerError?.(state.lane, err);
      }
      for (const [id, pending] of [...state.pending.entries()]) {
        state.pending.delete(id);
        pending.reject(err);
      }
    };

    worker.on('error', err => handleFailure(err instanceof Error ? err : new Error(String(err))));
    worker.on('exit', code => {
      if (state.worker !== worker) return;
      state.worker = null;
      state.pendingConfigSync = undefined;
      if (!this.disposed && code !== 0) {
        handleFailure(new Error(`Newview ${state.lane} worker exited unexpectedly with code ${code}`));
      } else {
        for (const [id, pending] of [...state.pending.entries()]) {
          state.pending.delete(id);
          pending.reject(new Error(`Newview ${state.lane} worker stopped (code ${code})`));
        }
      }
    });

    return worker;
  }

  private async sendRaw<T>(
    state: LaneRuntime,
    payload: WorkerRequestPayload,
    cancellable: boolean,
  ): Promise<{ result: T; gitSpawnsUsed: number; configEpoch: number }> {
    let worker = this.ensureWorker(state);
    // Ensure configEpoch is synced before cancellable work runs (re-checking in a loop if config bumps concurrently)
    while (cancellable && state.syncedEpoch < this.hostConfig.configEpoch) {
      if (state.pendingConfigSync) {
        await state.pendingConfigSync;
      } else {
        await this.syncLaneConfig(state);
      }
      worker = this.ensureWorker(state);
    }

    const id = this.nextRequestId++;
    const cancelGen = state.cancelGen;
    const expectedConfigEpoch = this.hostConfig.configEpoch;
    const opCancelSlot =
      'opCancelSlot' in payload && typeof payload.opCancelSlot === 'number' ? payload.opCancelSlot : undefined;
    const opCancelGen =
      'opCancelGen' in payload && typeof payload.opCancelGen === 'number' ? payload.opCancelGen : undefined;

    return new Promise((resolve, reject) => {
      state.pending.set(id, {
        id,
        op: payload.op,
        cancelGen,
        ...(opCancelSlot !== undefined ? { opCancelSlot } : {}),
        ...(opCancelGen !== undefined ? { opCancelGen } : {}),
        expectedConfigEpoch,
        cancellable,
        resolve: res => resolve(res as { result: T; gitSpawnsUsed: number; configEpoch: number }),
        reject,
      });
      const req = { ...payload, id, cancelGen } as WorkerRequest;
      worker.postMessage(req);
    });
  }

  async ping(lane: WorkerLane = 'interactive'): Promise<{ lane: WorkerLane; pid: number; configEpoch: number }> {
    const { result } = await this.sendRaw<{ lane: WorkerLane; pid: number; configEpoch: number }>(
      this.lanes[lane],
      { op: 'ping' },
      false,
    );
    return result;
  }

  async validateGuide(
    params: ValidateGuideRpcParams,
    lane: WorkerLane = 'interactive',
  ): Promise<{ valid: boolean; guideId: string | null; secretCount: number; diagnostics: unknown[] }> {
    const { result } = await this.sendRaw<{
      valid: boolean;
      guideId: string | null;
      secretCount: number;
      diagnostics: unknown[];
    }>(this.lanes[lane], { op: 'validateGuide', params }, false);
    return result;
  }

  async walkthroughPhase1(
    params: WalkthroughRpcParams,
    options?: { cancelPrevious?: boolean },
  ): Promise<WalkthroughAnalysisBundle> {
    if (options?.cancelPrevious) this.cancelWalkthroughInteractive();
    const opCancelGen = this.lanes.interactive.opCancelGens[INTERACTIVE_SLOT_WALKTHROUGH] ?? 0;
    const { result } = await this.sendRaw<WalkthroughAnalysisBundle>(
      this.lanes.interactive,
      { op: 'walkthrough.phase1', opCancelSlot: INTERACTIVE_SLOT_WALKTHROUGH, opCancelGen, params },
      true,
    );
    return result;
  }

  async walkthroughPhase2(
    params: WalkthroughRpcParams,
    options?: { cancelPrevious?: boolean },
  ): Promise<WalkthroughAnalysisBundle> {
    if (options?.cancelPrevious) this.cancelLaneSlot('background', BG_SLOT_PHASE2, ['walkthrough.phase2']);
    const opCancelGen = this.lanes.background.opCancelGens[BG_SLOT_PHASE2] ?? 0;
    const { result } = await this.sendRaw<WalkthroughAnalysisBundle>(
      this.lanes.background,
      { op: 'walkthrough.phase2', opCancelSlot: BG_SLOT_PHASE2, opCancelGen, params },
      true,
    );
    return result;
  }

  async resolveStep(params: ResolveStepRpcParams): Promise<StepResolutionPatch> {
    const opCancelGen = this.lanes.interactive.opCancelGens[INTERACTIVE_SLOT_WALKTHROUGH] ?? 0;
    const { result } = await this.sendRaw<StepResolutionPatch>(
      this.lanes.interactive,
      { op: 'walkthrough.resolveStep', opCancelSlot: INTERACTIVE_SLOT_WALKTHROUGH, opCancelGen, params },
      true,
    );
    return result;
  }

  async contextForStep(params: ContextForStepRpcParams): Promise<ContextPreviewModel | null> {
    const opCancelGen = this.lanes.interactive.opCancelGens[INTERACTIVE_SLOT_WALKTHROUGH] ?? 0;
    const { result } = await this.sendRaw<ContextPreviewModel | null>(
      this.lanes.interactive,
      { op: 'walkthrough.contextForStep', opCancelSlot: INTERACTIVE_SLOT_WALKTHROUGH, opCancelGen, params },
      true,
    );
    return result;
  }

  async loadChangedFileDiff(params: LoadChangedFileDiffRpcParams): Promise<CodeBlockViewModel> {
    const opCancelGen = this.lanes.interactive.opCancelGens[INTERACTIVE_SLOT_WALKTHROUGH] ?? 0;
    const { result } = await this.sendRaw<CodeBlockViewModel>(
      this.lanes.interactive,
      { op: 'walkthrough.loadChangedFileDiff', opCancelSlot: INTERACTIVE_SLOT_WALKTHROUGH, opCancelGen, params },
      true,
    );
    return result;
  }

  async clearMemoryCaches(): Promise<void> {
    const ops: Promise<unknown>[] = [];
    for (const laneState of [this.lanes.interactive, this.lanes.background]) {
      if (laneState.worker) {
        ops.push(this.sendRaw(laneState, { op: 'walkthrough.clearMemoryCache' }, false).catch(() => {}));
      }
    }
    await Promise.all(ops);
  }

  async buildIndex(
    params: IndexBuildRpcParams,
    options?: { cancelPrevious?: boolean },
  ): Promise<{ results: IndexBuildRepoResult[]; gitSpawnsUsed: number }> {
    if (options?.cancelPrevious) this.cancelLaneSlot('background', BG_SLOT_INDEX, ['index.build']);
    const opCancelGen = this.lanes.background.opCancelGens[BG_SLOT_INDEX] ?? 0;
    const { result, gitSpawnsUsed } = await this.sendRaw<{ results: IndexBuildRepoResult[] }>(
      this.lanes.background,
      { op: 'index.build', opCancelSlot: BG_SLOT_INDEX, opCancelGen, params },
      true,
    );
    return { results: result.results, gitSpawnsUsed };
  }

  async queryIndex(
    params: IndexQueryRpcParams,
    options?: { cancelPrevious?: boolean },
  ): Promise<{ result: IndexQueryRpcResult; gitSpawnsUsed: number }> {
    if (options?.cancelPrevious) {
      this.cancelLaneSlot('interactive', INTERACTIVE_SLOT_INDEX_QUERY, ['index.query']);
    }
    const opCancelGen = this.lanes.interactive.opCancelGens[INTERACTIVE_SLOT_INDEX_QUERY] ?? 0;
    const { result, gitSpawnsUsed } = await this.sendRaw<IndexQueryRpcResult>(
      this.lanes.interactive,
      { op: 'index.query', opCancelSlot: INTERACTIVE_SLOT_INDEX_QUERY, opCancelGen, params },
      true,
    );
    return { result, gitSpawnsUsed };
  }

  /**
   * Ordered shutdown (`R2-A4`): notifies each live Worker via `shutdown` RPC (so `disposeAllGitBatchSessions()`
   * terminates child `git cat-file` processes cleanly on Windows) with a bounded timeout before `worker.terminate()`.
   */
  async shutdown(timeoutMs = 1500): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;

    const stopLane = async (state: LaneRuntime): Promise<void> => {
      const worker = state.worker;
      if (!worker) return;
      Atomics.store(state.cancelView, 1, 1);
      Atomics.add(state.cancelView, 0, 1);

      const id = this.nextRequestId++;
      const ackPromise = new Promise<void>(resolve => {
        const timer = setTimeout(() => {
          state.pending.delete(id);
          resolve();
        }, timeoutMs);
        timer.unref?.();

        state.pending.set(id, {
          id,
          op: 'shutdown',
          cancelGen: state.cancelGen,
          expectedConfigEpoch: this.hostConfig.configEpoch,
          cancellable: false,
          resolve: () => {
            clearTimeout(timer);
            resolve();
          },
          reject: () => {
            clearTimeout(timer);
            resolve();
          },
        });
        try {
          worker.postMessage({ id, cancelGen: state.cancelGen, op: 'shutdown' } as WorkerRequest);
        } catch {
          clearTimeout(timer);
          state.pending.delete(id);
          resolve();
        }
      });

      await ackPromise;
      state.worker = null;
      try {
        await worker.terminate();
      } catch {
        // Ignore termination errors
      }
      for (const [pid, pending] of [...state.pending.entries()]) {
        state.pending.delete(pid);
        pending.reject(new WorkerCancelledError('Worker client shut down'));
      }
    };

    await Promise.all([stopLane(this.lanes.interactive), stopLane(this.lanes.background)]);
  }
}
