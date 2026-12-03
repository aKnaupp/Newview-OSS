import React from 'react';
import type {
  HubModalViewModel,
  HubSessionViewModel,
} from '@newview/engine/protocol';
import type { HostTransport } from '../../transport.js';
import type { FullFileDiffPayload } from '../FullFileDiffView.js';

export interface HubYamlDiagnosticLine {
  line: number;
  severity: 'error' | 'warning' | 'info';
  code: string;
  message: string;
}

export interface HubYamlSourcePayload {
  path: string;
  repo: string;
  content: string;
  redacted?: boolean;
  localFilePath?: string;
  diagnostics: HubYamlDiagnosticLine[];
}

export interface HubDecisionResultItem {
  id: string;
  repo: string;
  workspaceRoot?: string;
  spaceName?: string;
  guideId: string;
  guidePath?: string;
  stepId?: string;
  path?: string;
  line?: number;
  title: string;
  reason: string;
  tags?: string[];
  prNumber?: number;
  prUrl?: string;
  basis?: string;
  resolution?: string;
  edges?: Array<{ kind: string; repo: string; guide: string; summary?: string }>;
  date?: string;
}

export interface HubDecisionsQueryResult {
  items: HubDecisionResultItem[];
  total: number;
  indexedRepos: number;
  notice?: string;
  cancelled?: boolean;
}

export interface HubFsEntry {
  name: string;
  path: string;
  isGitRepo: boolean;
  isBareRepo: boolean;
}

export interface HubFsListResult {
  currentPath: string;
  parentPath: string | null;
  hasDriveRoots?: boolean;
  entries: HubFsEntry[];
  truncated?: boolean;
}

export type HubOverlayEvent =
  | { type: 'openDiffModal'; key: string; title?: string }
  | { type: 'openYamlDrawer'; line?: number }
  | {
      type: 'openFolderPicker';
      purpose: 'addRepo' | 'chooseExistingClone' | 'cloneRepository';
      repo?: string;
      remoteUrl?: string;
      title?: string;
    }
  | { type: 'openMapView'; tab?: 'walkthrough' | 'architecture' }
  | { type: 'closeMapView' }
  | { type: 'openWorkbenchStage' }
  | { type: 'toast'; level: 'info' | 'warning' | 'error'; message: string; copyText?: string }
  | { type: 'authRequired'; reason?: string }
  | { type: 'authRestored' }
  | { type: 'connectionState'; state: 'connected' | 'reconnecting' | 'disconnected' }
  | { type: 'hubModal'; modal: HubModalViewModel }
  | { type: 'hubModalDismiss'; confirmId?: string }
  | { type: 'hubRestarting'; message?: string }
  | { type: 'hubRestartFailed'; message: string }
  | { type: 'hubUpdateAvailable'; reason: string; message: string }
  | { type: 'sessionUpdate'; session: HubSessionViewModel };

export interface HubClientApi {
  sidebarTransport: HostTransport;
  walkthroughTransport: HostTransport;
  mapTransport: HostTransport;
  hubTransport: HostTransport;
  subscribeOverlay(handler: (event: HubOverlayEvent) => void): () => void;
  fetchSnapshotDiff(key: string): Promise<FullFileDiffPayload>;
  fetchYamlSource(): Promise<HubYamlSourcePayload>;
  queryDecisions(input: {
    text?: string;
    path?: string;
    symbol?: string;
    tag?: string;
    line?: number;
    repo?: string;
    repoPath?: string;
    allSpaces?: boolean;
    limit?: number;
  }): Promise<HubDecisionsQueryResult>;
  listDirectories(dirPath?: string, options?: { showHidden?: boolean }): Promise<HubFsListResult>;
  submitConfirmation(
    confirmId: string,
    action: 'confirm' | 'cancel',
    input?: string,
    checked?: boolean,
  ): Promise<{ ok: boolean; error?: string }>;
  exchangeAuthCode(code: string): Promise<{ ok: boolean; error?: string }>;
  logout?(): Promise<void>;
  setEditorScheme?(scheme: string): void;
  getEditorScheme?(): string;
}

export const HUB_EDITOR_SCHEMES: Array<{ value: string; label: string }> = [
  { value: 'vscode', label: 'VS Code' },
  { value: 'vscode-insiders', label: 'VS Code Insiders' },
  { value: 'cursor', label: 'Cursor' },
  { value: 'antigravity', label: 'Antigravity' },
  { value: 'windsurf', label: 'Windsurf' },
  { value: 'zed', label: 'Zed' },
  { value: 'idea', label: 'JetBrains IDE' },
  { value: 'copy-only', label: 'Copy path only' },
];

export type ThemePreference = 'system' | 'dark' | 'light';

export interface ToastEntry {
  id: number;
  level: 'info' | 'warning' | 'error';
  message: string;
  copyText?: string;
}

export interface YamlDrawerState {
  loading: boolean;
  guideKey: string;
  payload?: HubYamlSourcePayload;
  error?: string;
  focusLine?: number;
  windowStart: number;
  windowEnd: number;
  showAll: boolean;
  copiedLabel?: string;
}

export interface FolderPickerState {
  purpose: 'addRepo' | 'addRepoToSpace' | 'chooseExistingClone' | 'cloneRepository';
  spaceId?: string;
  repo?: string;
  remoteUrl?: string;
  title: string;
  loading: boolean;
  data?: HubFsListResult;
  manualPath: string;
  filterQuery: string;
  showHidden: boolean;
  error?: string;
}

export const YAML_WINDOW_THRESHOLD = 5000;
export const YAML_WINDOW_RADIUS = 300;
export const YAML_WINDOW_DEFAULT_LINES = 1500;
export const YAML_WINDOW_STEP = 500;

export function computeInitialYamlWindow(
  totalLines: number,
  focusLine?: number,
): { start: number; end: number; windowed: boolean } {
  if (totalLines <= YAML_WINDOW_THRESHOLD) {
    return { start: 1, end: totalLines, windowed: false };
  }
  if (focusLine && focusLine >= 1) {
    const clamped = Math.min(totalLines, focusLine);
    return {
      start: Math.max(1, clamped - YAML_WINDOW_RADIUS),
      end: Math.min(totalLines, clamped + YAML_WINDOW_RADIUS),
      windowed: true,
    };
  }
  return {
    start: 1,
    end: Math.min(totalLines, YAML_WINDOW_DEFAULT_LINES),
    windowed: true,
  };
}

export function NewviewBrandMark() {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="20"
      height="20"
      viewBox="0 0 24 24"
      aria-hidden="true"
      style={{ flexShrink: 0 }}
    >
      <g fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" strokeLinecap="round">
        <path d="M5.5 2.75H3v18.5h2.5" />
        <path d="M18.5 2.75H21v18.5h-2.5" />
      </g>
      <path d="M6.85 6.6L16.08 16.28" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <circle cx="6.85" cy="6.6" r="2.1" fill="currentColor" />
      <circle cx="17.15" cy="17.4" r="1.55" fill="none" stroke="currentColor" strokeWidth="1.2" />
    </svg>
  );
}
