import type { HostToWebviewMessage, WebviewIntent, WebviewSurface } from '@newview/engine/protocol';
import type {
  FullFileDiffPayload,
  HostTransport,
  HubClientApi,
  HubDecisionsQueryResult,
  HubFsListResult,
  HubOverlayEvent,
  HubYamlSourcePayload,
} from '@newview/ui';

interface SyncIntentResponse {
  ok: boolean;
  error?: string;
  clipboardText?: string;
  ideLaunch?: { uri?: string; copyText: string };
  openDiffModal?: { key: string; title: string };
  openYamlDrawer?: boolean | { line?: number };
  openFolderPicker?: {
    purpose: 'addRepo' | 'chooseExistingClone' | 'cloneRepository';
    repo?: string;
    remoteUrl?: string;
    title?: string;
  };
  openMapView?: { tab?: 'walkthrough' | 'architecture' };
  closeMapView?: boolean;
  openWorkbenchStage?: boolean;
  restarting?: boolean;
  changedFileDiff?: { repo: string; path: string; block?: unknown; error?: string };
  confirmModal?: {
    confirmId: string;
    kind: string;
    title: string;
    message: string;
    detail?: string;
    warning?: string;
    confirmLabel: string;
    cancelLabel?: string;
    danger?: boolean;
    inputSpec?: {
      label: string;
      placeholder?: string;
      defaultValue?: string;
      required?: boolean;
      multiline?: boolean;
    };
    checkboxSpec?: {
      label: string;
      defaultChecked?: boolean;
    };
  };
  toast?: { level: 'info' | 'warning' | 'error'; message: string; copyText?: string };
}

const BEARER_STORAGE_KEY = 'newview.hub.bearerToken';
const EDITOR_STORAGE_KEY = 'newview.hub.editorScheme';

function loadStoredBearer(): string | null {
  try {
    return window.localStorage.getItem(BEARER_STORAGE_KEY);
  } catch {
    return null;
  }
}

function saveStoredBearer(token: string | null): void {
  try {
    if (token) window.localStorage.setItem(BEARER_STORAGE_KEY, token);
    else window.localStorage.removeItem(BEARER_STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
}

function extractAuthCodeFromText(raw: string): string {
  const trimmed = raw.trim();
  const hashMatch = /(?:^|#|&)auth=([A-Za-z0-9_-]{16,128})(?:&|$)/.exec(trimmed);
  return hashMatch ? hashMatch[1] : trimmed;
}

function extractHashAuthCode(): string | null {
  const hash = window.location.hash || '';
  const match = /(?:^#|&)auth=([A-Za-z0-9_-]{16,128})(?:&|$)/.exec(hash);
  if (!match) return null;
  try {
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
  } catch {
    // ignore history errors
  }
  return match[1];
}

function triggerHiddenIdeLaunch(uri: string): void {
  const anchor = document.createElement('a');
  anchor.href = uri;
  anchor.rel = 'noopener noreferrer';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

export function createHubClientApi(): HubClientApi {
  let bearerToken: string | null = loadStoredBearer();
  let editorScheme = (() => {
    try {
      return window.localStorage.getItem(EDITOR_STORAGE_KEY) || 'vscode';
    } catch {
      return 'vscode';
    }
  })();

  const overlayListeners = new Set<(event: HubOverlayEvent) => void>();
  const surfaceListeners: Record<WebviewSurface, Set<(msg: HostToWebviewMessage) => void>> = {
    sidebar: new Set(),
    walkthrough: new Set(),
    map: new Set(),
    hub: new Set(),
  };

  // Cached last messages per message type so mounting/switching views replays immediately
  const cachedByType = new Map<string, HostToWebviewMessage>();
  // Cached sticky overlay states so early bootstrap events (like authRequired before React mounts) are never dropped!
  let lastAuthOverlay: Extract<HubOverlayEvent, { type: 'authRequired' | 'authRestored' }> | null = null;
  let lastConnectionOverlay: Extract<HubOverlayEvent, { type: 'connectionState' }> | null = null;
  let lastSessionOverlay: Extract<HubOverlayEvent, { type: 'sessionUpdate' }> | null = null;
  let lastModalOverlay: Extract<HubOverlayEvent, { type: 'hubModal' }> | null = null;
  let lastUpdateOverlay: Extract<HubOverlayEvent, { type: 'hubUpdateAvailable' }> | null = null;
  let sseAbort: AbortController | null = null;
  let sseStarted = false;
  let readyCoalescedSent = false;
  let reconnectDelayMs = 1000;
  let reconnectTimer: number | null = null;
  let optimisticLoadingTimer: number | null = null;
  let selectRequestSeq = 0;
  let restarting = false;
  let restartCancel = false;
  let triedBackgroundResume = false;

  const generateHealthNonce = (): string => {
    const bytes = new Uint8Array(18);
    if (window.crypto?.getRandomValues) {
      window.crypto.getRandomValues(bytes);
    } else {
      for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  };

  const clearOptimisticLoadingTimer = () => {
    if (optimisticLoadingTimer !== null) {
      window.clearTimeout(optimisticLoadingTimer);
      optimisticLoadingTimer = null;
    }
  };

  const emitOverlay = (event: HubOverlayEvent) => {
    if (event.type === 'authRequired' || event.type === 'authRestored') {
      lastAuthOverlay = event;
    } else if (event.type === 'connectionState') {
      lastConnectionOverlay = event;
    } else if (event.type === 'sessionUpdate') {
      lastSessionOverlay = event;
    } else if (event.type === 'hubModal') {
      lastModalOverlay = event;
    } else if (event.type === 'hubModalDismiss') {
      if (!event.confirmId || lastModalOverlay?.modal.confirmId === event.confirmId) {
        lastModalOverlay = null;
      }
    } else if (event.type === 'hubUpdateAvailable') {
      lastUpdateOverlay = event;
    }
    for (const listener of [...overlayListeners]) {
      try {
        listener(event);
      } catch {
        // ignore listener errors
      }
    }
  };

  const runWithCrossTabLock = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
    const locks = (navigator as Navigator & {
      locks?: { request: <R>(n: string, cb: () => Promise<R>) => Promise<R> };
    }).locks;
    if (locks && typeof locks.request === 'function') {
      return await locks.request(name, fn);
    }
    return await fn();
  };

  const attemptResumeToken = async (priorToken: string): Promise<{ ok: boolean; rotatedToken?: string }> => {
    return await runWithCrossTabLock('newview.hub.auth-resume', async () => {
      // If another tab already rotated localStorage while we waited on the lock, adopt it!
      const currentStored = loadStoredBearer();
      if (currentStored && currentStored !== priorToken) {
        bearerToken = currentStored;
        return { ok: true, rotatedToken: currentStored };
      }
      try {
        const res = await fetch('/api/auth/resume', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${priorToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({}),
          credentials: 'omit',
          cache: 'no-store',
        });
        if (!res.ok) return { ok: false };
        const json = (await res.json()) as { ok?: boolean; bearerToken?: string };
        if (json.ok && typeof json.bearerToken === 'string' && json.bearerToken.length > 0) {
          bearerToken = json.bearerToken;
          saveStoredBearer(json.bearerToken);
          return { ok: true, rotatedToken: json.bearerToken };
        }
        return { ok: false };
      } catch {
        return { ok: false };
      }
    });
  };

  const beginRestartReconnect = (previousBootId: string, message?: string) => {
    if (restarting) return;
    restarting = true;
    restartCancel = false;
    const priorToken = bearerToken ?? loadStoredBearer();
    clearOptimisticLoadingTimer();
    if (reconnectTimer !== null) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (sseAbort) {
      sseAbort.abort();
      sseAbort = null;
    }
    sseStarted = false;
    readyCoalescedSent = false;
    emitOverlay({ type: 'hubRestarting', message: message ?? 'Restarting Newview Hub… Reconnecting automatically.' });
    emitOverlay({ type: 'connectionState', state: 'reconnecting' });

    void (async () => {
      const deadline = Date.now() + 15_000;
      let delayMs = 250;
      let newBootReady = false;
      while (!restartCancel && Date.now() < deadline) {
        await new Promise<void>(r => window.setTimeout(r, delayMs));
        if (restartCancel) return;
        delayMs = Math.min(500, Math.round(delayMs * 1.25));
        try {
          const nonce = generateHealthNonce();
          const res = await fetch(`/api/health?nonce=${encodeURIComponent(nonce)}`, {
            method: 'GET',
            credentials: 'omit',
            cache: 'no-store',
          });
          if (res.ok) {
            const json = (await res.json()) as { ok?: boolean; bootId?: string };
            if (json.ok && typeof json.bootId === 'string' && json.bootId !== previousBootId) {
              newBootReady = true;
              break;
            }
          }
        } catch {
          // Old server closing or new server still binding
        }
      }

      if (restartCancel) return;

      if (!newBootReady) {
        restarting = false;
        emitOverlay({
          type: 'hubRestartFailed',
          message: 'Timed out waiting for Newview Hub to come back up on this port. Check `newview hub --status` or restart from your terminal.',
        });
        emitOverlay({ type: 'connectionState', state: 'disconnected' });
        return;
      }

      if (priorToken) {
        const resumed = await attemptResumeToken(priorToken);
        if (restartCancel) return;
        if (resumed.ok) {
          window.location.reload();
          return;
        }
      }

      restarting = false;
      handleUnauthorized(
        'Newview Hub restarted, but the automatic session handoff expired. Open a fresh single-use #auth= link from the CLI.',
        true,
        priorToken ?? undefined,
      );
    })();
  };

  const dispatchMessage = (msg: HostToWebviewMessage) => {
    if (
      msg.type === 'walkthroughState' ||
      msg.type === 'walkthroughEnrichment' ||
      msg.type === 'walkthroughEmpty'
    ) {
      clearOptimisticLoadingTimer();
    }

    if (msg.type === 'hubRestarting') {
      beginRestartReconnect(msg.previousBootId, msg.message);
      return;
    }

    if (msg.type === 'hubUpdateAvailable') {
      emitOverlay({ type: 'hubUpdateAvailable', reason: msg.reason, message: msg.message });
      return;
    }

    if (msg.type === 'walkthroughEmpty') {
      cachedByType.set('walkthroughState', msg);
      cachedByType.delete('mapState');
      // Preserve `runnerState` so repository Local Workbench logs survive in 0-guide repos!
      emitOverlay({ type: 'closeMapView' });
    } else if (
      msg.type === 'sidebarState' ||
      msg.type === 'walkthroughState' ||
      msg.type === 'walkthroughEnrichment' ||
      msg.type === 'mapState' ||
      msg.type === 'hubSessionUpdate' ||
      msg.type === 'runnerState' ||
      msg.type === 'repoWorkbenchState'
    ) {
      const cacheKey = msg.type === 'walkthroughEnrichment' ? 'walkthroughState' : msg.type;
      cachedByType.set(cacheKey, msg);
    }

    if (msg.type === 'hubSessionUpdate') {
      emitOverlay({ type: 'sessionUpdate', session: msg.session });
    } else if (msg.type === 'hubModal') {
      emitOverlay({ type: 'hubModal', modal: msg.modal });
    } else if (msg.type === 'hubModalDismiss') {
      emitOverlay({ type: 'hubModalDismiss', confirmId: msg.confirmId });
    } else if (msg.type === 'hubToast') {
      emitOverlay({ type: 'toast', level: msg.level, message: msg.message, copyText: msg.copyText });
    } else if (msg.type === 'walkthroughLoading') {
      emitOverlay({ type: 'closeMapView' });
    }

    const targets: WebviewSurface[] =
      msg.type === 'sidebarState'
        ? ['sidebar']
        : msg.type === 'mapState'
          ? ['map']
          : msg.type === 'walkthroughLoading'
            ? ['walkthrough', 'sidebar']
            : msg.type === 'runnerState' || msg.type === 'repoWorkbenchState'
              ? ['walkthrough', 'hub']
              : msg.type === 'walkthroughState' ||
                  msg.type === 'walkthroughEnrichment' ||
                  msg.type === 'walkthroughEmpty' ||
                  msg.type === 'changedFileDiffLoaded'
                ? ['walkthrough']
                : ['hub'];

    for (const surf of targets) {
      for (const listener of [...surfaceListeners[surf]]) {
        try {
          listener(msg);
        } catch {
          // ignore
        }
      }
    }
  };

  const handleUnauthorized = (reason?: string, writeStorage = true, attemptedToken?: string) => {
    if (restarting) return;
    clearOptimisticLoadingTimer();
    const tokenBeingCleared = attemptedToken ?? bearerToken;
    bearerToken = null;
    if (writeStorage) {
      // Never wipe localStorage if another tab already rotated a newer token into storage!
      const currentStored = loadStoredBearer();
      if (!tokenBeingCleared || !currentStored || currentStored === tokenBeingCleared) {
        saveStoredBearer(null);
      }
    }
    if (sseAbort) {
      sseAbort.abort();
      sseAbort = null;
    }
    if (reconnectTimer !== null) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    sseStarted = false;
    readyCoalescedSent = false;
    emitOverlay({ type: 'connectionState', state: 'disconnected' });
    emitOverlay({ type: 'authRequired', reason });
  };

  const authFetch = async (path: string, init: RequestInit = {}): Promise<Response> => {
    const tokenUsed = bearerToken;
    if (!tokenUsed) {
      handleUnauthorized('No active session token in this browser tab.');
      throw new Error('Authentication required.');
    }
    const headers = new Headers(init.headers ?? {});
    headers.set('Authorization', `Bearer ${tokenUsed}`);
    if (init.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    const res = await fetch(path, {
      ...init,
      headers,
      credentials: 'omit',
      cache: 'no-store',
    });
    if (res.status === 401) {
      if (restarting) {
        throw new Error('Hub restarting.');
      }
      handleUnauthorized('Session expired or Hub restarted.', true, tokenUsed);
      throw new Error('Unauthorized (401).');
    }
    return res;
  };

  const startSseLoop = () => {
    if (restarting || sseStarted || !bearerToken) return;
    sseStarted = true;
    if (reconnectTimer !== null) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }

    const connect = async () => {
      const tokenUsed = bearerToken;
      if (restarting || !tokenUsed) {
        sseStarted = false;
        return;
      }
      sseAbort = new AbortController();
      try {
        const res = await fetch('/api/events', {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${tokenUsed}`,
            Accept: 'text/event-stream',
          },
          signal: sseAbort.signal,
          credentials: 'omit',
          cache: 'no-store',
        });

        if (res.status === 401) {
          sseStarted = false;
          if (restarting) return;
          // Backgrounded tabs that missed `hubRestarting` try `/api/auth/resume` once before Auth Recovery!
          if (!triedBackgroundResume) {
            triedBackgroundResume = true;
            const resumed = await attemptResumeToken(tokenUsed);
            if (resumed.ok) {
              window.location.reload();
              return;
            }
          }
          handleUnauthorized('Session token rejected by Hub.', true, tokenUsed);
          return;
        }
        if (!res.ok || !res.body) {
          throw new Error(`SSE connect failed (${res.status})`);
        }

        triedBackgroundResume = false;
        reconnectDelayMs = 1000;
        emitOverlay({ type: 'connectionState', state: 'connected' });
        emitOverlay({ type: 'authRestored' });

        // Server pushes `getInitialMessagesForClient()` immediately on `/api/events` open,
        // so mark `ready` coalesced to avoid triggering a redundant double initial broadcast.
        readyCoalescedSent = true;

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split('\n\n');
          buffer = frames.pop() ?? '';
          for (const frame of frames) {
            const dataLines = frame
              .split('\n')
              .filter(l => l.startsWith('data:'))
              .map(l => l.slice(5).trimStart());
            if (dataLines.length === 0) continue;
            try {
              const parsed = JSON.parse(dataLines.join('\n')) as HostToWebviewMessage;
              dispatchMessage(parsed);
            } catch {
              // ignore malformed SSE frame
            }
          }
        }
        throw new Error('SSE stream ended');
      } catch (err) {
        if ((err as Error)?.name === 'AbortError' || restarting) return;
        sseStarted = false;
        if (!bearerToken) return;
        emitOverlay({ type: 'connectionState', state: 'reconnecting' });
        const delay = reconnectDelayMs;
        reconnectDelayMs = Math.min(5000, reconnectDelayMs * 1.6);
        reconnectTimer = window.setTimeout(() => {
          reconnectTimer = null;
          startSseLoop();
        }, delay);
      }
    };

    void connect();
  };

  const copyWithFallback = async (text: string, successMsg?: string) => {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        if (successMsg) emitOverlay({ type: 'toast', level: 'info', message: successMsg });
        return;
      }
    } catch {
      // Fall through to interactive toast copy button
    }
    emitOverlay({
      type: 'toast',
      level: 'warning',
      message: 'Browser blocked automatic clipboard write. Click Copy to copy text.',
      copyText: text,
    });
  };

  const sendIntentToServer = async (
    surface: WebviewSurface,
    intent: WebviewIntent,
    reqSelectSeq?: number,
  ) => {
    const rollbackIfLatestSelect = () => {
      if (reqSelectSeq === undefined || reqSelectSeq !== selectRequestSeq) return;
      clearOptimisticLoadingTimer();
      const prevWt = cachedByType.get('walkthroughState');
      if (prevWt) dispatchMessage(prevWt);
      const prevSb = cachedByType.get('sidebarState');
      if (prevSb) dispatchMessage(prevSb);
    };
    try {
      const res = await authFetch('/api/intent', {
        method: 'POST',
        body: JSON.stringify({ surface, intent, editorScheme }),
      });
      const json = (await res.json()) as SyncIntentResponse;

      if (!json.ok && json.error) {
        if (intent.type === 'selectGuide' || intent.type === 'selectWorkspaceRepo') {
          rollbackIfLatestSelect();
        }
        if (json.changedFileDiff) {
          dispatchMessage({
            type: 'changedFileDiffLoaded',
            repo: json.changedFileDiff.repo,
            path: json.changedFileDiff.path,
            ...(json.changedFileDiff.block ? { block: json.changedFileDiff.block as never } : {}),
            error: json.changedFileDiff.error ?? json.error,
          });
        } else if (intent.type === 'loadChangedFileDiff') {
          dispatchMessage({
            type: 'changedFileDiffLoaded',
            repo: intent.repo,
            path: intent.path,
            error: json.error,
          });
        }
        emitOverlay({ type: 'toast', level: 'error', message: json.error });
        return;
      }

      if (json.clipboardText !== undefined) {
        await copyWithFallback(json.clipboardText, json.toast?.message);
      } else if (json.ideLaunch) {
        if (json.ideLaunch.uri) {
          triggerHiddenIdeLaunch(json.ideLaunch.uri);
          if (json.toast) {
            emitOverlay({
              type: 'toast',
              level: json.toast.level,
              message: json.toast.message,
              copyText: json.toast.copyText,
            });
          }
        } else {
          await copyWithFallback(json.ideLaunch.copyText, json.toast?.message);
        }
      } else if (json.toast) {
        emitOverlay({
          type: 'toast',
          level: json.toast.level,
          message: json.toast.message,
          copyText: json.toast.copyText,
        });
      }

      if (json.openDiffModal) {
        emitOverlay({
          type: 'openDiffModal',
          key: json.openDiffModal.key,
          title: json.openDiffModal.title,
        });
      }
      if (json.openYamlDrawer) {
        const line = typeof json.openYamlDrawer === 'object' ? json.openYamlDrawer.line : undefined;
        emitOverlay({ type: 'openYamlDrawer', ...(line ? { line } : {}) });
      }
      if (json.openFolderPicker) {
        emitOverlay({
          type: 'openFolderPicker',
          ...json.openFolderPicker,
        });
      }
      if (json.openMapView) {
        emitOverlay({ type: 'openMapView', tab: json.openMapView.tab });
      }
      if (json.closeMapView) {
        emitOverlay({ type: 'closeMapView' });
      }
      if (json.openWorkbenchStage) {
        emitOverlay({ type: 'openWorkbenchStage' });
      }
      if (json.confirmModal) {
        emitOverlay({ type: 'hubModal', modal: json.confirmModal });
      }
      if (json.changedFileDiff) {
        dispatchMessage({
          type: 'changedFileDiffLoaded',
          repo: json.changedFileDiff.repo,
          path: json.changedFileDiff.path,
          ...(json.changedFileDiff.block ? { block: json.changedFileDiff.block as never } : {}),
          ...(json.changedFileDiff.error ? { error: json.changedFileDiff.error } : {}),
        });
      }
    } catch (err) {
      if (intent.type === 'selectGuide' || intent.type === 'selectWorkspaceRepo') {
        rollbackIfLatestSelect();
      }
      if (intent.type === 'loadChangedFileDiff') {
        dispatchMessage({
          type: 'changedFileDiffLoaded',
          repo: intent.repo,
          path: intent.path,
          error: (err as Error)?.message || 'Failed to load diff.',
        });
      }
      if ((err as Error)?.message !== 'Unauthorized (401).' && (err as Error)?.message !== 'Authentication required.') {
        emitOverlay({
          type: 'toast',
          level: 'error',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
  };

  const exchangeAuthCode = async (rawCode: string): Promise<{ ok: boolean; error?: string }> => {
    const code = extractAuthCodeFromText(rawCode);
    if (!code) {
      return { ok: false, error: 'Missing one-time auth code.' };
    }
    try {
      const res = await fetch('/api/auth/exchange', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
        credentials: 'omit',
        cache: 'no-store',
      });
      const json = (await res.json()) as { ok?: boolean; bearerToken?: string; error?: string };
      if (!res.ok || !json.ok || !json.bearerToken) {
        return { ok: false, error: json.error || `Auth exchange failed (${res.status}).` };
      }
      bearerToken = json.bearerToken;
      saveStoredBearer(bearerToken);
      emitOverlay({ type: 'authRestored' });
      startSseLoop();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  };

  const createScopedTransport = (surface: WebviewSurface): HostTransport => ({
    platform: 'web',
    sendIntent(intent) {
      if (intent.type === 'ready') {
        // Coalesce startup `ready` intents from all 4 surfaces into one post-SSE handshake
        if (bearerToken && sseStarted && !readyCoalescedSent) {
          readyCoalescedSent = true;
          void sendIntentToServer('hub', { type: 'ready' });
        }
        return;
      }
      let reqSelectSeq: number | undefined;
      if (intent.type === 'selectGuide') {
        reqSelectSeq = ++selectRequestSeq;
        clearOptimisticLoadingTimer();
        const cachedSidebar = cachedByType.get('sidebarState');
        const matched =
          cachedSidebar && cachedSidebar.type === 'sidebarState'
            ? cachedSidebar.model.guides.find(g => g.path === intent.path)
            : undefined;
        // Delay optimistic loading indicator by 100ms so warm in-memory hits (< 15ms) render with zero flicker!
        optimisticLoadingTimer = window.setTimeout(() => {
          optimisticLoadingTimer = null;
          dispatchMessage({
            type: 'walkthroughLoading',
            guideId: matched?.id ?? intent.path,
            guideTitle: matched?.title ?? 'walkthrough',
            ...(matched?.repo ? { repo: matched.repo } : {}),
          });
        }, 100);
      } else if (intent.type === 'selectWorkspaceRepo') {
        reqSelectSeq = ++selectRequestSeq;
        clearOptimisticLoadingTimer();
        const targetRepo = lastSessionOverlay?.session.repos.find(r => r.path === intent.path);
        if (!targetRepo || targetRepo.guideCount > 0) {
          optimisticLoadingTimer = window.setTimeout(() => {
            optimisticLoadingTimer = null;
            dispatchMessage({
              type: 'walkthroughLoading',
              guideId: intent.path,
              guideTitle: targetRepo ? `${targetRepo.label} walkthroughs` : 'repository walkthroughs',
            });
          }, 100);
        }
      } else if (intent.type === 'selectProjectSpace') {
        reqSelectSeq = ++selectRequestSeq;
        clearOptimisticLoadingTimer();
        const targetSpace = lastSessionOverlay?.session.spaces?.find(s => s.id === intent.spaceId);
        if (!targetSpace || targetSpace.guideCount > 0) {
          optimisticLoadingTimer = window.setTimeout(() => {
            optimisticLoadingTimer = null;
            dispatchMessage({
              type: 'walkthroughLoading',
              guideId: intent.spaceId,
              guideTitle: targetSpace ? `${targetSpace.name} walkthroughs` : 'project space',
            });
          }, 100);
        }
      }
      void sendIntentToServer(surface, intent, reqSelectSeq);
    },
    subscribe(handler) {
      surfaceListeners[surface].add(handler);
      // Immediately replay cached state for this surface
      if (surface === 'sidebar') {
        const cached = cachedByType.get('sidebarState');
        if (cached) handler(cached);
      } else if (surface === 'walkthrough') {
        const cached = cachedByType.get('walkthroughState');
        if (cached) handler(cached);
        const runner = cachedByType.get('runnerState');
        if (runner) handler(runner);
        const wb = cachedByType.get('repoWorkbenchState');
        if (wb) handler(wb);
      } else if (surface === 'map') {
        const cached = cachedByType.get('mapState');
        if (cached) handler(cached);
      } else if (surface === 'hub') {
        const cached = cachedByType.get('hubSessionUpdate');
        if (cached) handler(cached);
        const runner = cachedByType.get('runnerState');
        if (runner) handler(runner);
        const wb = cachedByType.get('repoWorkbenchState');
        if (wb) handler(wb);
      }
      return () => {
        surfaceListeners[surface].delete(handler);
      };
    },
    getState<T>(): T | undefined {
      try {
        const raw = window.sessionStorage.getItem(`newview.hub.surface.${surface}`);
        return raw ? (JSON.parse(raw) as T) : undefined;
      } catch {
        return undefined;
      }
    },
    setState<T>(state: T) {
      try {
        window.sessionStorage.setItem(`newview.hub.surface.${surface}`, JSON.stringify(state));
      } catch {
        // ignore
      }
    },
  });

  // Bootstrap authentication on page load (sticky overlay state replays cleanly once HubApp subscribes)
  const handleHashAuthBootstrap = (code: string) => {
    void exchangeAuthCode(code).then(res => {
      if (!res.ok) {
        if (bearerToken) {
          startSseLoop();
        } else {
          emitOverlay({ type: 'authRequired', reason: res.error });
        }
      }
    });
  };

  const initialCode = extractHashAuthCode();
  if (initialCode) {
    handleHashAuthBootstrap(initialCode);
  } else if (bearerToken) {
    startSseLoop();
  } else {
    emitOverlay({
      type: 'authRequired',
      reason: 'Open the single-use #auth= link printed by `newview review` (or paste it below) to authenticate this browser tab.',
    });
  }

  window.addEventListener('hashchange', () => {
    const nextCode = extractHashAuthCode();
    if (nextCode) {
      handleHashAuthBootstrap(nextCode);
    }
  });

  // Synchronize logout, re-authentication, AND multi-tab restart reloads across tabs on the same origin!
  window.addEventListener('storage', ev => {
    if (ev.key !== BEARER_STORAGE_KEY) return;
    if (!ev.newValue) {
      if (!restarting && (bearerToken !== null || sseStarted)) {
        handleUnauthorized('Signed out in another browser tab.', false);
      }
      return;
    }
    if (ev.newValue !== bearerToken) {
      bearerToken = ev.newValue;
      if (restarting) {
        // Another tab completed /api/auth/resume during self-restart — reload immediately to load the new hub.js bundle!
        restartCancel = true;
        window.location.reload();
        return;
      }
      if (sseAbort) {
        sseAbort.abort();
        sseAbort = null;
      }
      sseStarted = false;
      readyCoalescedSent = false;
      emitOverlay({ type: 'authRestored' });
      startSseLoop();
    }
  });

  const logout = async (): Promise<void> => {
    const currentToken = bearerToken;
    if (currentToken) {
      try {
        await fetch('/api/auth/logout', {
          method: 'POST',
          headers: { Authorization: `Bearer ${currentToken}` },
          credentials: 'omit',
          cache: 'no-store',
        });
      } catch {
        // Best-effort server revocation
      }
    }
    handleUnauthorized('Locked / signed out. Open a fresh single-use #auth= link from the CLI to reconnect.', true);
  };

  return {
    sidebarTransport: createScopedTransport('sidebar'),
    walkthroughTransport: createScopedTransport('walkthrough'),
    mapTransport: createScopedTransport('map'),
    hubTransport: createScopedTransport('hub'),
    subscribeOverlay(handler) {
      overlayListeners.add(handler);
      if (lastConnectionOverlay) handler(lastConnectionOverlay);
      if (lastAuthOverlay) handler(lastAuthOverlay);
      if (lastSessionOverlay) handler(lastSessionOverlay);
      if (lastModalOverlay) handler(lastModalOverlay);
      if (lastUpdateOverlay) handler(lastUpdateOverlay);
      return () => overlayListeners.delete(handler);
    },
    async fetchSnapshotDiff(key: string): Promise<FullFileDiffPayload> {
      const res = await authFetch(`/api/snapshot-diff?key=${encodeURIComponent(key)}`);
      const json = (await res.json()) as { ok?: boolean; diff?: FullFileDiffPayload; error?: string };
      if (!res.ok || !json.ok || !json.diff) {
        throw new Error(json.error || `Failed to load diff (${res.status}).`);
      }
      return json.diff;
    },
    async fetchYamlSource(): Promise<HubYamlSourcePayload> {
      const res = await authFetch('/api/yaml-source');
      const json = (await res.json()) as { ok?: boolean; source?: HubYamlSourcePayload; error?: string };
      if (!res.ok || !json.ok || !json.source) {
        throw new Error(json.error || `Failed to load walkthrough YAML (${res.status}).`);
      }
      return json.source;
    },
    async queryDecisions(input): Promise<HubDecisionsQueryResult> {
      const res = await authFetch('/api/index/query', {
        method: 'POST',
        body: JSON.stringify(input),
      });
      const json = (await res.json()) as { ok?: boolean; result?: HubDecisionsQueryResult; error?: string };
      if (!res.ok || !json.ok || !json.result) {
        throw new Error(json.error || `Decisions query failed (${res.status}).`);
      }
      return json.result;
    },
    async listDirectories(dirPath?: string, options?: { showHidden?: boolean }): Promise<HubFsListResult> {
      const params = new URLSearchParams();
      if (dirPath) params.set('path', dirPath);
      if (options?.showHidden) params.set('showHidden', '1');
      const qs = params.toString();
      const res = await authFetch(`/api/fs/list${qs ? `?${qs}` : ''}`);
      const json = (await res.json()) as { ok?: boolean; list?: HubFsListResult; error?: string };
      if (!res.ok || !json.ok || !json.list) {
        throw new Error(json.error || `Failed to list directory (${res.status}).`);
      }
      return json.list;
    },
    async submitConfirmation(confirmId, action, input, checked) {
      const res = await authFetch('/api/confirm', {
        method: 'POST',
        body: JSON.stringify({
          confirmId,
          action,
          ...(input !== undefined ? { input } : {}),
          ...(checked !== undefined ? { checked } : {}),
        }),
      });
      const json = (await res.json()) as { ok?: boolean; error?: string };
      return { ok: Boolean(res.ok && json.ok), error: json.error };
    },
    exchangeAuthCode,
    logout,
    setEditorScheme(scheme: string) {
      editorScheme = scheme;
      try {
        window.localStorage.setItem(EDITOR_STORAGE_KEY, scheme);
      } catch {
        // ignore
      }
    },
    getEditorScheme() {
      return editorScheme;
    },
  };
}
