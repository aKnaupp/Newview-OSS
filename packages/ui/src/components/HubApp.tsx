import React, { useCallback, useEffect, useRef, useState } from 'react';
import type {
  CodeBlockViewModel,
  HubModalViewModel,
  HubSessionViewModel,
  RepoWorkbenchViewModel,
} from '@newview/engine/protocol';
import { HostTransportProvider } from '../transport.js';
import { SidebarApp } from './SidebarApp.js';
import { WalkthroughApp, type WalkthroughViewMeta } from './WalkthroughApp.js';
import { MapApp } from './MapApp.js';
import { TestLocallyPanel } from './TestLocallyPanel.js';
import { FullFileDiffView, type FullFileDiffPayload } from './FullFileDiffView.js';
import { CommandPalette, type CommandPaletteTab } from './CommandPalette.js';
import { UiPreferencesProvider, useUiPreferences } from '../preferences.js';
import { copyTextToClipboard } from '../clipboard.js';
import { SearchIcon, SettingsIcon, SidebarIcon, SpinnerIcon } from '../icons.js';
import {
  computeInitialYamlWindow,
  HUB_EDITOR_SCHEMES,
  NewviewBrandMark,
  YAML_WINDOW_DEFAULT_LINES,
  type FolderPickerState,
  type HubClientApi,
  type HubDecisionResultItem,
  type HubDecisionsQueryResult,
  type HubFsEntry,
  type HubFsListResult,
  type HubOverlayEvent,
  type HubYamlDiagnosticLine,
  type HubYamlSourcePayload,
  type ThemePreference,
  type ToastEntry,
  type YamlDrawerState,
} from './hub/hubTypes.js';
import { HubSettingsPopover } from './hub/HubSettingsPopover.js';
import { YamlSourceDrawer } from './hub/YamlSourceDrawer.js';
import { FolderPickerModal } from './hub/FolderPickerModal.js';
import {
  HubAuthRecoveryView,
  HubConfirmModal,
  HubErrorBoundary,
  HubRenameSpaceModal,
  HubRestartOverlay,
  HubShortcutsModal,
  HubToastStack,
} from './hub/HubOverlays.js';

export {
  HUB_EDITOR_SCHEMES,
  type HubClientApi,
  type HubDecisionResultItem,
  type HubDecisionsQueryResult,
  type HubFsEntry,
  type HubFsListResult,
  type HubOverlayEvent,
  type HubYamlDiagnosticLine,
  type HubYamlSourcePayload,
};

const THEME_STORAGE_KEY = 'newview.hub.theme';
const SIDEBAR_COLLAPSED_STORAGE_KEY = 'newview.ui.sidebarCollapsed';

function loadSidebarCollapsed(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

function isEditableEventTarget(event: KeyboardEvent): boolean {
  const path = typeof event.composedPath === 'function' ? event.composedPath() : [event.target];
  for (const node of path) {
    if (!node || typeof node !== 'object') continue;
    const el = node as HTMLElement;
    const tag = el.tagName?.toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'DIALOG') {
      return true;
    }
    if (el.isContentEditable) return true;
  }
  return false;
}

function makeScrollStorageKey(meta: Pick<WalkthroughViewMeta, 'documentUri' | 'mode' | 'stepId'>): string {
  return `newview:scroll:v1:${meta.documentUri}:${meta.mode}:${meta.stepId ?? ''}`;
}

function readSavedScrollTop(meta: Pick<WalkthroughViewMeta, 'documentUri' | 'mode' | 'stepId'>): number | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(makeScrollStorageKey(meta));
    if (!raw) return null;
    const num = Number(raw);
    return Number.isFinite(num) && num > 0 ? num : null;
  } catch {
    return null;
  }
}

function writeSavedScrollTop(meta: Pick<WalkthroughViewMeta, 'documentUri' | 'mode' | 'stepId'>, top: number): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(makeScrollStorageKey(meta), String(Math.max(0, Math.round(top))));
  } catch {
    // ignore storage errors
  }
}

function loadThemePreference(): ThemePreference {
  if (typeof window === 'undefined') return 'system';
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (raw === 'light' || raw === 'dark' || raw === 'system') return raw;
  } catch {
    // ignore storage errors
  }
  return 'system';
}

function applyThemePreference(pref: ThemePreference): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  if (!root) return;
  if (pref === 'system') {
    root.removeAttribute('data-nv-theme');
  } else {
    root.setAttribute('data-nv-theme', pref);
  }
}

export function HubApp({ api }: { api: HubClientApi }) {
  return (
    <HubErrorBoundary>
      <UiPreferencesProvider>
        <HubAppInner api={api} />
      </UiPreferencesProvider>
    </HubErrorBoundary>
  );
}

function HubAppInner({ api }: { api: HubClientApi }) {
  const { prefs, toggleWideMode } = useUiPreferences();
  const [session, setSession] = useState<HubSessionViewModel | null>(null);
  const [activeStage, setActiveStage] = useState<'walkthrough' | 'map' | 'workbench'>('walkthrough');
  const [initialMapTab, setInitialMapTab] = useState<'walkthrough' | 'architecture' | undefined>(undefined);
  const [initialIntroTab, setInitialIntroTab] = useState<'walkthrough' | 'architecture' | undefined>(undefined);
  const [hubWorkbench, setHubWorkbench] = useState<RepoWorkbenchViewModel | null>(null);
  const [hubRunningServicesCount, setHubRunningServicesCount] = useState(0);
  const [themePref, setThemePref] = useState<ThemePreference>(loadThemePreference);
  const [editorScheme, setEditorScheme] = useState<string>(() => api.getEditorScheme?.() || 'vscode');
  const [connectionState, setConnectionState] = useState<'connected' | 'reconnecting' | 'disconnected'>('connected');
  const [authRequired, setAuthRequired] = useState<{ active: boolean; reason?: string }>({ active: false });
  const [authCodeInput, setAuthCodeInput] = useState('');
  const [authError, setAuthError] = useState<string | null>(null);
  const [authSubmitting, setAuthSubmitting] = useState(false);

  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(loadSidebarCollapsed);
  const sidebarToggleBtnRef = useRef<HTMLButtonElement | null>(null);
  const sidebarAsideRef = useRef<HTMLElement | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsMenuRef = useRef<HTMLDivElement | null>(null);
  const settingsBtnRef = useRef<HTMLButtonElement | null>(null);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);

  const [manageMenuOpen, setManageMenuOpen] = useState(false);
  const manageMenuRef = useRef<HTMLDivElement | null>(null);
  const manageBtnRef = useRef<HTMLButtonElement | null>(null);
  const [renameModal, setRenameModal] = useState<{ spaceId: string; value: string } | null>(null);

  const [updateBanner, setUpdateBanner] = useState<{ reason: string; message: string } | null>(null);
  const dismissedUpdateReasonRef = useRef<string | null>(null);
  const [restartingState, setRestartingState] = useState<{ active: boolean; message: string } | null>(null);
  const [restartFailedMessage, setRestartFailedMessage] = useState<string | null>(null);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const viewMetaRef = useRef<WalkthroughViewMeta | null>(null);
  const [activeDocIdentity, setActiveDocIdentity] = useState<{ documentUri: string; hasActiveGuide: boolean }>({
    documentUri: '',
    hasActiveGuide: false,
  });
  const activeStageRef = useRef<'walkthrough' | 'map' | 'workbench'>('walkthrough');
  activeStageRef.current = activeStage;
  const scrollSaveTimerRef = useRef<number | null>(null);
  const restoredInitialScrollRef = useRef(false);
  const appliedInitialStageRef = useRef(false);

  const [diffModal, setDiffModal] = useState<{
    loading: boolean;
    title?: string;
    payload?: FullFileDiffPayload;
    error?: string;
  } | null>(null);
  const diffModalSeqRef = useRef(0);

  const [yamlDrawer, setYamlDrawer] = useState<YamlDrawerState | null>(null);
  const yamlDrawerOpenRef = useRef(false);
  yamlDrawerOpenRef.current = yamlDrawer !== null;
  const yamlDrawerSeqRef = useRef(0);
  const yamlCopiedTimerRef = useRef<number | null>(null);

  const [paletteState, setPaletteState] = useState<{ open: boolean; tab: CommandPaletteTab }>({
    open: false,
    tab: 'jump',
  });

  const [folderPicker, setFolderPicker] = useState<FolderPickerState | null>(null);
  const folderShowHiddenRef = useRef(false);
  folderShowHiddenRef.current = folderPicker?.showHidden ?? false;

  const [activeModal, setActiveModal] = useState<HubModalViewModel | null>(null);
  const activeModalIdRef = useRef<string | null>(null);
  const activeModalContainerRef = useRef<HTMLDivElement | null>(null);
  const activeModalCancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const [modalInput, setModalInput] = useState('');
  const [modalChecked, setModalChecked] = useState(false);
  const [modalSubmitting, setModalSubmitting] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);
  const sessionRef = useRef<HubSessionViewModel | null>(null);
  sessionRef.current = session;

  const currentGuideKey = `${session?.activeSpaceId ?? ''}::${session?.activeRepoPath ?? ''}::${activeDocIdentity.documentUri}`;
  const currentGuideKeyRef = useRef(currentGuideKey);
  currentGuideKeyRef.current = currentGuideKey;

  const [toasts, setToasts] = useState<ToastEntry[]>([]);
  const nextToastId = useRef(1);

  const pushToast = useCallback(
    (level: 'info' | 'warning' | 'error', message: string, copyText?: string) => {
      const id = nextToastId.current++;
      setToasts(prev => [...prev.slice(-4), { id, level, message, copyText }]);
      const ttl = level === 'error' || copyText ? 9000 : 4500;
      window.setTimeout(() => {
        setToasts(prev => prev.filter(t => t.id !== id));
      }, ttl);
    },
    [],
  );

  useEffect(() => {
    applyThemePreference(themePref);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, themePref);
    } catch {
      // ignore storage errors
    }
  }, [themePref]);

  const loadFolderPath = useCallback(
    async (dirPath?: string, fallbackToHome = false, showHiddenOverride?: boolean) => {
      const showHidden = showHiddenOverride ?? folderShowHiddenRef.current;
      setFolderPicker(prev => (prev ? { ...prev, loading: true, filterQuery: '', error: undefined } : prev));
      try {
        const data = showHidden
          ? await api.listDirectories(dirPath, { showHidden: true })
          : await api.listDirectories(dirPath);
        setFolderPicker(prev =>
          prev
            ? {
                ...prev,
                loading: false,
                data,
                manualPath: data.currentPath === '__roots__' ? '' : data.currentPath,
                filterQuery: '',
                error: undefined,
              }
            : prev,
        );
      } catch (err) {
        if (fallbackToHome && dirPath) {
          try {
            const data = showHidden
              ? await api.listDirectories(undefined, { showHidden: true })
              : await api.listDirectories(undefined);
            setFolderPicker(prev =>
              prev
                ? {
                    ...prev,
                    loading: false,
                    data,
                    manualPath: data.currentPath === '__roots__' ? '' : data.currentPath,
                    filterQuery: '',
                    error: undefined,
                  }
                : prev,
            );
            return;
          } catch {
            // Fall through to report error below
          }
        }
        setFolderPicker(prev =>
          prev
            ? {
                ...prev,
                loading: false,
                error: err instanceof Error ? err.message : String(err),
              }
            : prev,
        );
      }
    },
    [api],
  );

  const flushStageScrollNow = useCallback(() => {
    const meta = viewMetaRef.current;
    const stageEl = stageRef.current;
    if (!meta || meta.loading || activeStageRef.current !== 'walkthrough' || !stageEl) return;
    writeSavedScrollTop(meta, stageEl.scrollTop);
  }, []);

  const handleStageScroll = useCallback(() => {
    const meta = viewMetaRef.current;
    if (!meta || meta.loading || activeStageRef.current !== 'walkthrough') return;
    if (scrollSaveTimerRef.current !== null) return;
    scrollSaveTimerRef.current = window.setTimeout(() => {
      scrollSaveTimerRef.current = null;
      flushStageScrollNow();
    }, 120);
  }, [flushStageScrollNow]);

  const handleWalkthroughViewMetaChange = useCallback((meta: WalkthroughViewMeta | null) => {
    viewMetaRef.current = meta;
    const nextUri = meta?.documentUri ?? '';
    const nextHasGuide = Boolean(meta?.hasActiveGuide);
    setActiveDocIdentity(prev =>
      prev.documentUri === nextUri && prev.hasActiveGuide === nextHasGuide
        ? prev
        : { documentUri: nextUri, hasActiveGuide: nextHasGuide },
    );
  }, []);

  const consumeInitialScrollRestore = useCallback(
    (meta: Pick<WalkthroughViewMeta, 'documentUri' | 'mode' | 'stepId'>): number | null => {
      if (restoredInitialScrollRef.current) return null;
      restoredInitialScrollRef.current = true;
      return readSavedScrollTop(meta);
    },
    [],
  );

  useEffect(() => {
    const onPageHide = () => flushStageScrollNow();
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('beforeunload', onPageHide);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('beforeunload', onPageHide);
      if (scrollSaveTimerRef.current !== null) {
        window.clearTimeout(scrollSaveTimerRef.current);
        scrollSaveTimerRef.current = null;
      }
    };
  }, [flushStageScrollNow]);

  const toggleSidebar = useCallback(() => {
    setSidebarCollapsed(prev => {
      const next = !prev;
      try {
        window.localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, String(next));
      } catch {
        // ignore storage errors
      }
      if (next && sidebarAsideRef.current?.contains(document.activeElement)) {
        window.requestAnimationFrame(() => sidebarToggleBtnRef.current?.focus());
      }
      return next;
    });
  }, []);

  const cycleTheme = useCallback(() => {
    setThemePref(prev => (prev === 'system' ? 'dark' : prev === 'dark' ? 'light' : 'system'));
  }, []);

  useEffect(() => {
    return () => {
      if (yamlCopiedTimerRef.current !== null) {
        window.clearTimeout(yamlCopiedTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!manageMenuOpen) return;
    const onPointerDown = (ev: MouseEvent) => {
      if (manageMenuRef.current && !manageMenuRef.current.contains(ev.target as Node)) {
        setManageMenuOpen(false);
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    return () => window.removeEventListener('mousedown', onPointerDown);
  }, [manageMenuOpen]);

  useEffect(() => {
    if (!settingsOpen) return;
    const onPointerDown = (ev: MouseEvent) => {
      if (settingsMenuRef.current && !settingsMenuRef.current.contains(ev.target as Node)) {
        setSettingsOpen(false);
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    return () => window.removeEventListener('mousedown', onPointerDown);
  }, [settingsOpen]);

  useEffect(() => {
    if (!activeModal) return;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (activeModal.danger && !activeModal.inputSpec) {
      window.requestAnimationFrame(() => activeModalCancelBtnRef.current?.focus());
    }
    const onTrapTab = (ev: KeyboardEvent) => {
      if (ev.key !== 'Tab' || !activeModalContainerRef.current) return;
      const focusables = activeModalContainerRef.current.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      );
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (ev.shiftKey && document.activeElement === first) {
        ev.preventDefault();
        last.focus();
      } else if (!ev.shiftKey && document.activeElement === last) {
        ev.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onTrapTab);
    return () => {
      window.removeEventListener('keydown', onTrapTab);
      previousFocus?.focus();
    };
  }, [activeModal?.confirmId]);

  const openFolderBrowser = useCallback(
    (opts: {
      purpose: 'addRepo' | 'addRepoToSpace' | 'chooseExistingClone' | 'cloneRepository';
      spaceId?: string;
      repo?: string;
      remoteUrl?: string;
      title?: string;
    }) => {
      const defaultTitle =
        opts.purpose === 'addRepo'
          ? 'Open local repository in new space'
          : opts.purpose === 'addRepoToSpace'
            ? 'Add repository to current space'
            : opts.purpose === 'chooseExistingClone'
              ? `Choose existing clone for ${opts.repo ?? 'repository'}`
              : `Choose target folder for cloning ${opts.repo ?? 'repository'}`;
      const startDir = sessionRef.current?.lastBrowseDir;
      folderShowHiddenRef.current = false;
      setFolderPicker({
        purpose: opts.purpose,
        spaceId: opts.spaceId,
        repo: opts.repo,
        remoteUrl: opts.remoteUrl,
        title: opts.title ?? defaultTitle,
        loading: true,
        manualPath: startDir ?? '',
        filterQuery: '',
        showHidden: false,
      });
      void loadFolderPath(startDir, Boolean(startDir), false);
    },
    [loadFolderPath],
  );

  const openFullDiffModal = useCallback(
    async (key: string, title?: string) => {
      const seq = ++diffModalSeqRef.current;
      setDiffModal({ loading: true, title });
      try {
        const payload = await api.fetchSnapshotDiff(key);
        if (seq !== diffModalSeqRef.current) return;
        setDiffModal({ loading: false, title: payload.title, payload });
      } catch (err) {
        if (seq !== diffModalSeqRef.current) return;
        setDiffModal({
          loading: false,
          title,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    },
    [api],
  );

  const openYamlSourceDrawer = useCallback(
    async (focusLine?: number, forceRefetch = false) => {
      const seq = ++yamlDrawerSeqRef.current;
      const gKey = currentGuideKeyRef.current;
      setYamlDrawer(prev => {
        if (!forceRefetch && prev?.payload && prev.guideKey === gKey) {
          const total = prev.payload.content.split('\n').length;
          const win = computeInitialYamlWindow(total, focusLine);
          return {
            ...prev,
            loading: false,
            focusLine,
            windowStart: win.start,
            windowEnd: win.end,
            showAll: !win.windowed,
          };
        }
        return {
          loading: true,
          guideKey: gKey,
          focusLine,
          windowStart: 1,
          windowEnd: YAML_WINDOW_DEFAULT_LINES,
          showAll: false,
        };
      });
      try {
        const payload = await api.fetchYamlSource();
        if (seq !== yamlDrawerSeqRef.current) return;
        const total = payload.content.split('\n').length;
        const win = computeInitialYamlWindow(total, focusLine);
        setYamlDrawer({
          loading: false,
          guideKey: currentGuideKeyRef.current,
          payload,
          focusLine,
          windowStart: win.start,
          windowEnd: win.end,
          showAll: !win.windowed,
        });
      } catch (err) {
        if (seq !== yamlDrawerSeqRef.current) return;
        setYamlDrawer({
          loading: false,
          guideKey: currentGuideKeyRef.current,
          error: err instanceof Error ? err.message : String(err),
          focusLine,
          windowStart: 1,
          windowEnd: YAML_WINDOW_DEFAULT_LINES,
          showAll: false,
        });
      }
    },
    [api],
  );

  // Reset or refetch YAML Source Drawer whenever the active guide, repository, or Project Space changes
  const prevGuideKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (prevGuideKeyRef.current === null) {
      prevGuideKeyRef.current = currentGuideKey;
      return;
    }
    if (prevGuideKeyRef.current === currentGuideKey) return;
    prevGuideKeyRef.current = currentGuideKey;
    yamlDrawerSeqRef.current++;
    if (!yamlDrawerOpenRef.current) return;
    if (activeDocIdentity.hasActiveGuide && activeDocIdentity.documentUri) {
      void openYamlSourceDrawer(undefined, true);
    } else {
      setYamlDrawer(null);
    }
  }, [currentGuideKey, activeDocIdentity.hasActiveGuide, activeDocIdentity.documentUri, openYamlSourceDrawer]);

  useEffect(() => {
    const unsubHub = api.hubTransport.subscribe(msg => {
      if (msg.type === 'repoWorkbenchState') {
        setHubWorkbench(msg.model);
      } else if (msg.type === 'runnerState') {
        setHubRunningServicesCount(msg.runningServicesCount);
        setHubWorkbench(prevWb => {
          if (!prevWb) return prevWb;
          const wbScope = msg.statesByScope[prevWb.scopeKey];
          if (!wbScope) return prevWb;
          return {
            ...prevWb,
            actions: prevWb.actions.map(act => {
              const rs = wbScope[act.id];
              return rs
                ? { ...act, runStatus: rs.status, runReason: rs.reason, outputTail: rs.outputTail }
                : act;
            }),
          };
        });
      }
    });

    const unsubOverlay = api.subscribeOverlay(event => {
      switch (event.type) {
        case 'openDiffModal':
          void openFullDiffModal(event.key, event.title);
          break;
        case 'openYamlDrawer':
          void openYamlSourceDrawer(event.line);
          break;
        case 'openFolderPicker':
          openFolderBrowser(event);
          break;
        case 'openMapView':
          if (event.tab) setInitialMapTab(event.tab);
          setActiveStage('map');
          break;
        case 'closeMapView':
          setActiveStage('walkthrough');
          break;
        case 'openWorkbenchStage':
          setActiveStage('workbench');
          break;
        case 'toast':
          pushToast(event.level, event.message, event.copyText);
          break;
        case 'authRequired':
          setAuthRequired({ active: true, reason: event.reason });
          break;
        case 'authRestored':
          setAuthRequired({ active: false });
          setAuthError(null);
          break;
        case 'connectionState':
          setConnectionState(event.state);
          break;
        case 'hubRestarting':
          flushStageScrollNow();
          setRestartFailedMessage(null);
          setRestartingState({
            active: true,
            message: event.message ?? 'Restarting Newview Hub… Your reading position will be restored automatically.',
          });
          break;
        case 'hubRestartFailed':
          setRestartingState(null);
          setRestartFailedMessage(event.message);
          break;
        case 'hubUpdateAvailable':
          if (dismissedUpdateReasonRef.current !== event.reason) {
            setUpdateBanner({ reason: event.reason, message: event.message });
          }
          break;
        case 'hubModal':
          if (activeModalIdRef.current !== event.modal.confirmId) {
            activeModalIdRef.current = event.modal.confirmId;
            setActiveModal(event.modal);
            setModalInput(event.modal.inputSpec?.defaultValue ?? '');
            setModalChecked(Boolean(event.modal.checkboxSpec?.defaultChecked));
            setModalError(null);
            setModalSubmitting(false);
          }
          break;
        case 'hubModalDismiss':
          if (!event.confirmId || activeModalIdRef.current === event.confirmId) {
            activeModalIdRef.current = null;
            setActiveModal(null);
            setModalSubmitting(false);
            setModalError(null);
          }
          break;
        case 'sessionUpdate':
          setSession(event.session);
          if (event.session.editorScheme && !api.getEditorScheme?.()) {
            setEditorScheme(event.session.editorScheme);
          }
          if (!appliedInitialStageRef.current) {
            appliedInitialStageRef.current = true;
            if (event.session.initialStage) {
              setActiveStage(event.session.initialStage);
            }
            if (event.session.initialMapTab) {
              setInitialMapTab(event.session.initialMapTab);
            }
            if (event.session.initialIntroTab) {
              setInitialIntroTab(event.session.initialIntroTab);
            }
          }
          if (
            event.session.runtime?.installedUpdateAvailable &&
            event.session.runtime.installedUpdateReason &&
            dismissedUpdateReasonRef.current !== event.session.runtime.installedUpdateReason
          ) {
            setUpdateBanner({
              reason: event.session.runtime.installedUpdateReason,
              message: 'Installed Newview CLI bundle changed on disk. Restart Hub to load the updated version.',
            });
          }
          break;
      }
    });

    api.hubTransport.sendIntent({ type: 'ready' });
    return () => {
      unsubHub();
      unsubOverlay();
    };
  }, [api, flushStageScrollNow, openFolderBrowser, openFullDiffModal, openYamlSourceDrawer, pushToast]);

  const handleModalAction = useCallback(
    async (action: 'confirm' | 'cancel') => {
      if (!activeModal || modalSubmitting) return;
      if (action === 'confirm' && activeModal.inputSpec?.required && !modalInput.trim()) {
        setModalError(`${activeModal.inputSpec.label} is required.`);
        return;
      }
      setModalSubmitting(true);
      setModalError(null);
      try {
        const res = await api.submitConfirmation(
          activeModal.confirmId,
          action,
          activeModal.inputSpec ? modalInput : undefined,
          activeModal.checkboxSpec ? modalChecked : undefined,
        );
        if (!res.ok) {
          setModalError(res.error || 'Confirmation was rejected or expired.');
          setModalSubmitting(false);
          return;
        }
        activeModalIdRef.current = null;
        setActiveModal(null);
        setModalSubmitting(false);
      } catch (err) {
        setModalError(err instanceof Error ? err.message : String(err));
        setModalSubmitting(false);
      }
    },
    [activeModal, api, modalChecked, modalInput, modalSubmitting],
  );

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (authRequired.active || restartingState?.active || event.isComposing) return;

      if (event.key === 'Escape') {
        if (activeModal) {
          event.preventDefault();
          if (!modalSubmitting) void handleModalAction('cancel');
          return;
        }
        if (shortcutsOpen) {
          event.preventDefault();
          setShortcutsOpen(false);
          return;
        }
        if (renameModal) {
          event.preventDefault();
          setRenameModal(null);
          return;
        }
        if (folderPicker) {
          event.preventDefault();
          setFolderPicker(null);
          return;
        }
        if (paletteState.open) {
          event.preventDefault();
          setPaletteState(prev => ({ ...prev, open: false }));
          return;
        }
        if (settingsOpen) {
          event.preventDefault();
          setSettingsOpen(false);
          window.requestAnimationFrame(() => settingsBtnRef.current?.focus());
          return;
        }
        if (manageMenuOpen) {
          event.preventDefault();
          setManageMenuOpen(false);
          window.requestAnimationFrame(() => manageBtnRef.current?.focus());
          return;
        }
        if (yamlDrawer) {
          event.preventDefault();
          setYamlDrawer(null);
          return;
        }
        if (diffModal) {
          event.preventDefault();
          setDiffModal(null);
          return;
        }
        return;
      }

      const meta = viewMetaRef.current;

      if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'k') {
        if (activeModal || meta?.hasOpenModal) return;
        event.preventDefault();
        setSettingsOpen(false);
        setManageMenuOpen(false);
        const desiredTab: CommandPaletteTab = event.shiftKey ? 'decisions' : 'jump';
        setPaletteState(prev =>
          prev.open && prev.tab === desiredTab
            ? { open: false, tab: desiredTab }
            : { open: true, tab: desiredTab },
        );
        return;
      }

      if (isEditableEventTarget(event)) return;

      const anyOtherModalOpen = Boolean(
        activeModal ||
          renameModal ||
          folderPicker ||
          paletteState.open ||
          settingsOpen ||
          manageMenuOpen ||
          diffModal ||
          meta?.hasOpenModal,
      );

      if (
        event.key === 'y' &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        !event.shiftKey &&
        yamlDrawer &&
        !shortcutsOpen &&
        !anyOtherModalOpen
      ) {
        event.preventDefault();
        setYamlDrawer(null);
        return;
      }
      if (
        event.key === '?' &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        shortcutsOpen &&
        !yamlDrawer &&
        !anyOtherModalOpen
      ) {
        event.preventDefault();
        setShortcutsOpen(false);
        return;
      }

      if (anyOtherModalOpen || yamlDrawer || shortcutsOpen) return;

      const isBracketAllowed = !event.metaKey && (!event.ctrlKey || Boolean(event.getModifierState?.('AltGraph')));
      const isPlainKey = !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;

      if (event.key === '?' && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault();
        setShortcutsOpen(true);
        return;
      }

      if ((isPlainKey && event.key === 'j') || (isBracketAllowed && event.key === ']')) {
        if (activeStageRef.current !== 'walkthrough' || !meta || meta.loading || !meta.hasActiveGuide) return;
        if (meta.mode === 'changed-files' || meta.mode === 'test-locally') return;
        event.preventDefault();
        if (meta.mode === 'intro') {
          if (meta.hasSteps) {
            api.walkthroughTransport.sendIntent({
              type: 'startWalkthrough',
              updatedOnly: meta.updatedQueueCount > 0,
            });
          }
          return;
        }
        const st = meta.activeStepSummary;
        if (!st) return;
        if (st.nextStep) {
          api.walkthroughTransport.sendIntent({
            type: 'selectStep',
            stepId: st.nextStep.step,
            flowId: st.nextStep.flowId,
            occurrenceIndex: st.nextStep.occurrenceIndex,
            repo: st.nextStep.repo,
            guide: st.nextStep.guide,
            markViewedStepId: st.id,
            markViewedRepo: st.repo,
            markViewedGuide: st.guide,
            markViewedFingerprint: st.fingerprint,
          });
        } else if (st.hasBranch) {
          const firstBranchBtn = stageRef.current?.querySelector('.nv-branch-box button') as HTMLButtonElement | null;
          if (firstBranchBtn) {
            firstBranchBtn.scrollIntoView({ behavior: 'smooth', block: 'center' });
            firstBranchBtn.focus();
          }
        }
        return;
      }

      if ((isPlainKey && event.key === 'k') || (isBracketAllowed && event.key === '[')) {
        if (activeStageRef.current !== 'walkthrough' || !meta || meta.loading || !meta.hasActiveGuide) return;
        if (meta.mode !== 'step') return;
        event.preventDefault();
        const st = meta.activeStepSummary;
        if (!st) return;
        if (st.prevStep) {
          api.walkthroughTransport.sendIntent({
            type: 'selectStep',
            stepId: st.prevStep.step,
            flowId: st.prevStep.flowId,
            occurrenceIndex: st.prevStep.occurrenceIndex,
            repo: st.prevStep.repo,
            guide: st.prevStep.guide,
          });
        } else {
          api.walkthroughTransport.sendIntent({ type: 'showIntro' });
        }
        return;
      }

      if (!isPlainKey) return;

      if (event.key === 'v') {
        if (activeStageRef.current !== 'walkthrough' || !meta || meta.loading || !meta.hasActiveGuide || meta.mode !== 'step') {
          return;
        }
        const st = meta.activeStepSummary;
        if (!st) return;
        event.preventDefault();
        api.walkthroughTransport.sendIntent({
          type: 'toggleViewed',
          stepId: st.id,
          repo: st.repo,
          guide: st.guide,
          viewed: !st.viewed,
          fingerprint: st.fingerprint,
        });
        return;
      }

      if (event.key === 'b') {
        event.preventDefault();
        toggleSidebar();
        return;
      }

      if (event.key === 'w') {
        event.preventDefault();
        toggleWideMode();
        return;
      }

      if (event.key === 'm') {
        if (!meta?.hasActiveGuide) return;
        event.preventDefault();
        if (activeStageRef.current === 'map') {
          setActiveStage('walkthrough');
          api.hubTransport.sendIntent({ type: 'setHubStage', stage: 'walkthrough' });
        } else {
          api.walkthroughTransport.sendIntent({ type: 'openMap', tab: 'walkthrough' });
        }
        return;
      }

      if (event.key === 'f') {
        if (!meta?.hasActiveGuide) return;
        event.preventDefault();
        setActiveStage('walkthrough');
        api.walkthroughTransport.sendIntent({ type: 'showChangedFiles' });
        return;
      }

      if (event.key === 'y') {
        if (!meta?.hasActiveGuide) return;
        event.preventDefault();
        void openYamlSourceDrawer();
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [
    authRequired.active,
    restartingState?.active,
    activeModal,
    modalSubmitting,
    handleModalAction,
    shortcutsOpen,
    renameModal,
    folderPicker,
    paletteState.open,
    settingsOpen,
    manageMenuOpen,
    yamlDrawer,
    diffModal,
    api,
    toggleSidebar,
    toggleWideMode,
    openYamlSourceDrawer,
  ]);

  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const code = authCodeInput.trim();
    if (!code) {
      setAuthError('Paste a one-time auth code from `newview hub`.');
      return;
    }
    setAuthSubmitting(true);
    setAuthError(null);
    try {
      const res = await api.exchangeAuthCode(code);
      if (!res.ok) {
        setAuthError(res.error || 'Invalid or expired auth code.');
      } else {
        setAuthCodeInput('');
        setAuthRequired({ active: false });
      }
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : String(err));
    } finally {
      setAuthSubmitting(false);
    }
  };

  const handleConfirmFolderPath = (selectedPath: string) => {
    if (!folderPicker) return;
    const trimmed = selectedPath.trim();
    if (!trimmed) return;
    if (folderPicker.purpose === 'addRepo') {
      api.hubTransport.sendIntent({ type: 'addWorkspaceRepo', path: trimmed });
    } else if (folderPicker.purpose === 'addRepoToSpace' && folderPicker.spaceId) {
      api.hubTransport.sendIntent({
        type: 'addRepoToSpace',
        spaceId: folderPicker.spaceId,
        path: trimmed,
      });
    } else if (folderPicker.purpose === 'chooseExistingClone' && folderPicker.repo) {
      api.walkthroughTransport.sendIntent({
        type: 'chooseExistingClone',
        repo: folderPicker.repo,
        path: trimmed,
      });
    } else if (folderPicker.purpose === 'cloneRepository' && folderPicker.repo) {
      api.walkthroughTransport.sendIntent({
        type: 'cloneRepository',
        repo: folderPicker.repo,
        remoteUrl: folderPicker.remoteUrl,
        targetDir: trimmed,
      });
    }
    setFolderPicker(null);
  };

  const handleEditorChange = (next: string) => {
    setEditorScheme(next);
    api.setEditorScheme?.(next);
  };

  const handleOpenLocalCopyFromModal = useCallback(
    (block: CodeBlockViewModel) => {
      api.walkthroughTransport.sendIntent({
        type: 'openLocalCopy',
        path: block.afterPath ?? block.path,
        line: diffModal?.payload?.focusLine ?? block.afterRange?.[0] ?? 1,
        repo: block.repo,
      });
    },
    [api, diffModal],
  );

  const spaces = session?.spaces ?? [];
  const activeSpace = spaces.find(s => s.id === session?.activeSpaceId) ?? null;
  const activeSpaceRepoSet = new Set(activeSpace?.repoPaths ?? []);

  if (authRequired.active) {
    return (
      <HubAuthRecoveryView
        reason={authRequired.reason}
        themePref={themePref}
        onSetThemePref={setThemePref}
        authCodeInput={authCodeInput}
        onChangeAuthCode={setAuthCodeInput}
        authError={authError}
        authSubmitting={authSubmitting}
        onSubmit={handleAuthSubmit}
      />
    );
  }

  const editorLabel = HUB_EDITOR_SCHEMES.find(s => s.value === editorScheme)?.label ?? editorScheme;
  const settingsSummaryParts = [
    prefs.wideMode ? 'Wide' : null,
    prefs.wrapLines ? 'Wrap' : null,
    prefs.defaultDiffStyle !== 'auto' ? prefs.defaultDiffStyle : null,
    prefs.diffSyntaxTheme === 'github' ? 'GitHub diff' : null,
    editorLabel,
  ].filter(Boolean);
  const settingsTooltip = `Hub settings (${settingsSummaryParts.join(' · ')})`;

  const handleCopyYaml = async () => {
    if (!yamlDrawer?.payload) return;
    const ok = await copyTextToClipboard(yamlDrawer.payload.content);
    if (!ok) {
      pushToast(
        'warning',
        'Browser blocked automatic clipboard write. Click Copy to copy YAML.',
        yamlDrawer.payload.content,
      );
      return;
    }
    const label = yamlDrawer.payload.redacted ? 'Copied redacted YAML' : 'Copied YAML';
    setYamlDrawer(prev => (prev ? { ...prev, copiedLabel: label } : prev));
    if (yamlCopiedTimerRef.current !== null) window.clearTimeout(yamlCopiedTimerRef.current);
    yamlCopiedTimerRef.current = window.setTimeout(() => {
      yamlCopiedTimerRef.current = null;
      setYamlDrawer(prev => (prev ? { ...prev, copiedLabel: undefined } : prev));
    }, 2000);
  };

  return (
    <div className="nv-hub-root">
      <header className="nv-hub-header">
        <div className="nv-hub-header-left">
          <button
            ref={sidebarToggleBtnRef}
            type="button"
            className={`nv-btn nv-btn-secondary nv-icon-btn ${sidebarCollapsed ? '' : 'active'}`}
            aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            aria-pressed={!sidebarCollapsed}
            title={sidebarCollapsed ? 'Show sidebar (b)' : 'Hide sidebar (b)'}
            onClick={toggleSidebar}
          >
            <SidebarIcon size={15} />
          </button>

          <div className="nv-hub-brand">
            <NewviewBrandMark />
            <span>Newview Hub</span>
            {session?.version && <span className="nv-pill nv-hub-header-version">v{session.version}</span>}
            {session?.runtime?.mode === 'local-build' && (
              <span
                className="nv-pill nv-pill-warn"
                title={`Running Hub from local checkout${session.runtime.branch ? ` (${session.runtime.branch}${session.runtime.shortSha ? ` @ ${session.runtime.shortSha}` : ''})` : ''}`}
              >
                Local build
              </span>
            )}
          </div>

          {session && (
            <div className="nv-hub-repo-group">
              <select
                className="nv-select nv-hub-repo-select"
                aria-label="Active project space"
                title={(() => {
                  if (!activeSpace) return 'Select active project space';
                  const branchPart = activeSpace.currentBranch ? ` · ${activeSpace.currentBranch}` : '';
                  const repoPart =
                    activeSpace.repoPaths.length > 1
                      ? `${activeSpace.repoPaths.length} repos`
                      : (activeSpace.activeRepoPath ?? activeSpace.repoPaths[0] ?? '');
                  return `${activeSpace.name}${branchPart}${repoPart ? ` — ${repoPart}` : ''}`;
                })()}
                value={session.activeSpaceId ?? ''}
                onChange={e => {
                  if (e.target.value) {
                    api.hubTransport.sendIntent({ type: 'selectProjectSpace', spaceId: e.target.value });
                  }
                }}
              >
                {spaces.length === 0 && <option value="">No project spaces open</option>}
                {spaces.map(sp => {
                  const shortBranch =
                    sp.currentBranch && sp.currentBranch.length > 22
                      ? `${sp.currentBranch.slice(0, 20)}…`
                      : sp.currentBranch;
                  return (
                    <option key={sp.id} value={sp.id}>
                      {sp.repoPaths.length > 1
                        ? `${sp.name} (${sp.repoPaths.length} repos · ${sp.guideCount})`
                        : `${sp.name}${shortBranch ? ` · ${shortBranch}` : ''} (${sp.guideCount})`}
                    </option>
                  );
                })}
              </select>

              <button
                type="button"
                className="nv-btn nv-btn-secondary"
                onClick={() => openFolderBrowser({ purpose: 'addRepo' })}
                title="Open a local repository in a new project space"
              >
                + Add
              </button>

              {activeSpace && (
                <div className="nv-manage-wrap" ref={manageMenuRef}>
                  <button
                    ref={manageBtnRef}
                    type="button"
                    className="nv-btn nv-btn-secondary"
                    aria-haspopup="menu"
                    aria-expanded={manageMenuOpen}
                    onClick={() => {
                      setSettingsOpen(false);
                      setManageMenuOpen(prev => !prev);
                    }}
                    title={`Manage project space "${activeSpace.name}"`}
                  >
                    Manage
                  </button>
                  {manageMenuOpen && (
                    <div className="nv-manage-popover" role="menu" aria-label={`Manage space ${activeSpace.name}`}>
                      <div className="nv-manage-popover-head">
                        <strong>{activeSpace.name}</strong>
                        <span style={{ fontSize: 11, color: 'var(--nv-muted)' }}>
                          {activeSpace.repoPaths.length} {activeSpace.repoPaths.length === 1 ? 'repo' : 'repos'}
                        </span>
                      </div>
                      <button
                        type="button"
                        role="menuitem"
                        className="nv-manage-item"
                        onClick={() => {
                          setManageMenuOpen(false);
                          setRenameModal({ spaceId: activeSpace.id, value: activeSpace.name });
                        }}
                      >
                        Rename space…
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="nv-manage-item"
                        onClick={() => {
                          setManageMenuOpen(false);
                          openFolderBrowser({
                            purpose: 'addRepoToSpace',
                            spaceId: activeSpace.id,
                            title: `Add repository to "${activeSpace.name}"`,
                          });
                        }}
                      >
                        Add repo to this space…
                      </button>
                      {session.activeRepoPath && activeSpaceRepoSet.has(session.activeRepoPath) && (
                        <button
                          type="button"
                          role="menuitem"
                          className="nv-manage-item"
                          onClick={() => {
                            setManageMenuOpen(false);
                            api.hubTransport.sendIntent({
                              type: 'removeWorkspaceRepo',
                              path: session.activeRepoPath!,
                            });
                          }}
                        >
                          Remove active repo from space
                        </button>
                      )}
                      <div className="nv-manage-sep" />
                      <button
                        type="button"
                        role="menuitem"
                        className="nv-manage-item danger"
                        onClick={() => {
                          setManageMenuOpen(false);
                          api.hubTransport.sendIntent({
                            type: 'deleteProjectSpace',
                            spaceId: activeSpace.id,
                          });
                        }}
                      >
                        Delete space…
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {connectionState !== 'connected' && (
            <span className="nv-pill nv-pill-warn">
              {connectionState === 'reconnecting' ? 'Reconnecting…' : 'Disconnected'}
            </span>
          )}
        </div>

        <div className="nv-hub-header-actions">
          <button
            type="button"
            className="nv-btn nv-btn-secondary nv-header-search-btn"
            onClick={() => {
              setSettingsOpen(false);
              setManageMenuOpen(false);
              setPaletteState({ open: true, tab: 'jump' });
            }}
            title="Command Palette & Decisions Search (Ctrl+K / Ctrl+Shift+K)"
          >
            <SearchIcon size={13} />
            <span>Search</span>
            <kbd className="nv-kbd nv-hub-header-kbd">Ctrl+K</kbd>
          </button>

          {session?.activeRepoPath && (
            <button
              type="button"
              className={`nv-btn ${session.activeRepoTrusted ? 'nv-btn-secondary' : ''}`}
              onClick={() =>
                api.hubTransport.sendIntent({
                  type: 'setSessionTrust',
                  trusted: !session.activeRepoTrusted,
                  repoPath: session.activeRepoPath ?? undefined,
                })
              }
              title={
                session.activeRepoTrusted
                  ? 'Session trusted for local actions in this repository (click to switch back to read-only)'
                  : 'Read-only mode (click to enable session trust for local actions and guide edits)'
              }
            >
              {session.activeRepoTrusted ? 'Trusted' : 'Read-only'}
            </button>
          )}

          <div className="nv-settings-wrap" ref={settingsMenuRef}>
            <button
              ref={settingsBtnRef}
              type="button"
              className={`nv-btn nv-btn-secondary nv-icon-btn ${settingsOpen ? 'active' : ''}`}
              aria-label="Hub settings"
              aria-haspopup="dialog"
              aria-expanded={settingsOpen}
              title={settingsTooltip}
              onClick={() => {
                setManageMenuOpen(false);
                setSettingsOpen(prev => !prev);
              }}
            >
              <SettingsIcon size={15} />
            </button>

            {settingsOpen && (
              <HubSettingsPopover
                themePref={themePref}
                onSetThemePref={setThemePref}
                editorScheme={editorScheme}
                onEditorChange={handleEditorChange}
                onClearCache={() => {
                  setSettingsOpen(false);
                  api.hubTransport.sendIntent({ type: 'clearWalkthroughCache' });
                }}
                onOpenShortcuts={() => {
                  setSettingsOpen(false);
                  setShortcutsOpen(true);
                }}
              />
            )}
          </div>

          {api.logout && (
            <button
              type="button"
              className="nv-btn nv-btn-secondary"
              onClick={() => void api.logout?.()}
              title="Lock / Sign out of this Hub session and revoke browser token"
            >
              Lock
            </button>
          )}
        </div>
      </header>

      {updateBanner && (
        <div className="nv-update-banner" role="status" aria-live="polite">
          <span>{updateBanner.message}</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
            <button
              type="button"
              className="nv-btn"
              onClick={() => api.hubTransport.sendIntent({ type: 'restartHub', target: 'installed' })}
            >
              Restart &amp; reload
            </button>
            <button
              type="button"
              className="nv-btn-ghost"
              aria-label="Dismiss update banner"
              onClick={() => {
                dismissedUpdateReasonRef.current = updateBanner.reason;
                setUpdateBanner(null);
              }}
            >
              ×
            </button>
          </div>
        </div>
      )}

      {restartFailedMessage && (
        <div className="nv-update-banner error" role="alert">
          <span>{restartFailedMessage}</span>
          <button type="button" className="nv-btn-ghost" onClick={() => setRestartFailedMessage(null)}>
            Dismiss
          </button>
        </div>
      )}

      <div className="nv-hub-body">
        <aside
          ref={sidebarAsideRef}
          className="nv-hub-sidebar"
          style={sidebarCollapsed ? { display: 'none' } : undefined}
        >
          <HostTransportProvider transport={api.sidebarTransport}>
            <SidebarApp activeStage={activeStage} activeSpaceKey={session?.activeSpaceId ?? ''} />
          </HostTransportProvider>
        </aside>

        <div className="nv-hub-stage" ref={stageRef} onScroll={handleStageScroll}>
          <div style={{ display: activeStage === 'walkthrough' ? 'block' : 'none' }}>
            <HostTransportProvider transport={api.walkthroughTransport}>
              <WalkthroughApp
                onAddRepository={() => openFolderBrowser({ purpose: 'addRepo' })}
                onOpenWorkbench={() => api.hubTransport.sendIntent({ type: 'showTestLocally' })}
                initialIntroTab={initialIntroTab}
                onIntroTabChange={tab => setInitialIntroTab(tab)}
                onViewMetaChange={handleWalkthroughViewMetaChange}
                consumeInitialScrollRestore={consumeInitialScrollRestore}
              />
            </HostTransportProvider>
          </div>
          <div style={{ display: activeStage === 'map' ? 'block' : 'none' }}>
            <HostTransportProvider transport={api.mapTransport}>
              <MapApp
                initialTab={initialMapTab}
                onTabChange={tab => setInitialMapTab(tab)}
                onBackToWalkthrough={() => {
                  setActiveStage('walkthrough');
                  api.hubTransport.sendIntent({ type: 'setHubStage', stage: 'walkthrough' });
                }}
              />
            </HostTransportProvider>
          </div>
          {activeStage === 'workbench' && (
            <main className={prefs.wideMode ? 'nv-shell nv-shell-wide' : 'nv-shell'}>
              <HostTransportProvider transport={api.walkthroughTransport}>
                <TestLocallyPanel
                  plans={[]}
                  isTrusted={hubWorkbench?.isTrusted ?? Boolean(session?.activeRepoTrusted)}
                  runningServicesCount={hubRunningServicesCount}
                  workbench={hubWorkbench}
                />
              </HostTransportProvider>
            </main>
          )}
        </div>
      </div>

      {diffModal && (
        <div
          className="nv-modal-backdrop nv-z-diff"
          role="dialog"
          aria-modal="true"
          aria-label="Full file diff"
          onClick={e => {
            if (e.target === e.currentTarget) setDiffModal(null);
          }}
        >
          <div className="nv-modal nv-modal-wide">
            {diffModal.loading && (
              <div className="nv-modal-body" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <SpinnerIcon size={18} />
                <span>Loading diff snapshot…</span>
              </div>
            )}
            {diffModal.error && (
              <>
                <div className="nv-modal-head">
                  <strong>{diffModal.title ?? 'Full file diff'}</strong>
                  <button type="button" className="nv-btn nv-btn-secondary" onClick={() => setDiffModal(null)}>
                    Close
                  </button>
                </div>
                <div className="nv-modal-body">
                  <div className="nv-banner err">{diffModal.error}</div>
                </div>
              </>
            )}
            {diffModal.payload && (
              <FullFileDiffView
                payload={diffModal.payload}
                onClose={() => setDiffModal(null)}
                onOpenLocalCopy={handleOpenLocalCopyFromModal}
                localCopyLabel={editorScheme === 'copy-only' ? 'Copy path' : 'Open in IDE'}
              />
            )}
          </div>
        </div>
      )}

      {yamlDrawer && (
        <YamlSourceDrawer
          yamlDrawer={yamlDrawer}
          editorScheme={editorScheme}
          onClose={() => setYamlDrawer(null)}
          onCopyYaml={() => void handleCopyYaml()}
          onOpenInIde={(path, line, repo) =>
            api.walkthroughTransport.sendIntent({
              type: 'openLocalCopy',
              path,
              line,
              repo,
              isActiveGuideYaml: true,
            })
          }
          onUpdateDrawer={setYamlDrawer}
        />
      )}

      {paletteState.open && (
        <CommandPalette
          api={api}
          session={session}
          initialTab={paletteState.tab}
          themePref={themePref}
          onClose={() => setPaletteState(prev => ({ ...prev, open: false }))}
          onSetStage={stage => {
            setDiffModal(null);
            setActiveStage(stage);
          }}
          onToggleSidebar={toggleSidebar}
          onCycleTheme={cycleTheme}
          onOpenYamlDrawer={() => void openYamlSourceDrawer()}
          onOpenShortcuts={() => setShortcutsOpen(true)}
        />
      )}

      {shortcutsOpen && <HubShortcutsModal onClose={() => setShortcutsOpen(false)} />}

      {folderPicker && (
        <FolderPickerModal
          folderPicker={folderPicker}
          recentRepos={session?.recentRepos}
          spaces={spaces}
          onClose={() => setFolderPicker(null)}
          onSetPicker={setFolderPicker}
          onLoadFolderPath={(dirPath, fallback, hiddenOverride) =>
            void loadFolderPath(dirPath, fallback, hiddenOverride)
          }
          onConfirmFolderPath={handleConfirmFolderPath}
          onSelectSpace={spaceId => api.hubTransport.sendIntent({ type: 'selectProjectSpace', spaceId })}
        />
      )}

      {activeModal && (
        <HubConfirmModal
          activeModal={activeModal}
          containerRef={activeModalContainerRef}
          cancelBtnRef={activeModalCancelBtnRef}
          modalInput={modalInput}
          onChangeInput={setModalInput}
          modalChecked={modalChecked}
          onChangeChecked={setModalChecked}
          modalSubmitting={modalSubmitting}
          modalError={modalError}
          onAction={action => void handleModalAction(action)}
        />
      )}

      {renameModal && (
        <HubRenameSpaceModal
          renameModal={renameModal}
          onChangeValue={next => setRenameModal(prev => (prev ? { ...prev, value: next } : prev))}
          onClose={() => setRenameModal(null)}
          onSave={(spaceId, name) => {
            api.hubTransport.sendIntent({ type: 'renameProjectSpace', spaceId, name });
            setRenameModal(null);
          }}
        />
      )}

      {restartingState?.active && <HubRestartOverlay message={restartingState.message} />}

      <HubToastStack
        toasts={toasts}
        onDismiss={id => setToasts(prev => prev.filter(t => t.id !== id))}
      />
    </div>
  );
}
