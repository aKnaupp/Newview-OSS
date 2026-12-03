import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { open as openAsync, rename as renameAsync, unlink as unlinkAsync } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { loadV1, redactText, scanGuideSecrets, type ConfigDoc } from '@newview/core';
import { readBlobBytes, readTreeEntry, safeReadConfinedFile } from '@newview/git';
import type {
  CodeBlockViewModel,
  HostToWebviewMessage,
  HubModalViewModel,
  SidebarGuideItem,
  WalkthroughViewModel,
} from '@newview/engine';

export interface HubIntentResponse {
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
  changedFileDiff?: { repo: string; path: string; block?: CodeBlockViewModel; error?: string };
  confirmModal?: HubModalViewModel;
  toast?: { level: 'info' | 'warning' | 'error'; message: string; copyText?: string };
}

export interface FullFileDiffHunkSummary {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
}

export interface FullFileDiffRecord {
  title: string;
  repo: string;
  path: string;
  beforePath?: string;
  afterPath?: string;
  beforeText: string | null;
  afterText: string | null;
  beforeBlob?: string;
  afterBlob?: string;
  beforeMode?: string;
  afterMode?: string;
  change?: string;
  notice?: string;
  localFilePath?: string;
  focusLine?: number;
  focusSide?: 'before' | 'after';
  hunks?: FullFileDiffHunkSummary[];
}

export interface HubYamlSourceResult {
  path: string;
  repo: string;
  content: string;
  redacted?: boolean;
  localFilePath?: string;
  diagnostics: Array<{
    line: number;
    severity: 'error' | 'warning' | 'info';
    code: string;
    message: string;
  }>;
}

export interface HubDecisionsResult {
  items: Array<{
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
  }>;
  total: number;
  indexedRepos: number;
  notice?: string;
  cancelled?: boolean;
}

export interface WorkspaceRepoEntry {
  path: string;
  alias: string;
  label: string;
  spaceId: string;
  isBare: boolean;
  isTrusted: boolean;
  filterTrusted: boolean;
  guidesDir: string;
  currentBranch: string | null;
  guides: SidebarGuideItem[];
  guideMtimes: Map<string, number>;
  guidesDirty: boolean;
  guideCountFast: number;
}

export interface OpenedGuideTarget {
  repoPath: string;
  guidePath: string;
  guideRelPath: string;
  documentUri: string;
  isBare: boolean;
  source: string;
  documentVersion: number;
  diskMtimeMs?: number;
  diskSha256?: string;
}

export interface PendingConfirmation {
  confirmId: string;
  kind: string;
  repo: string;
  canonicalActionDigest: string;
  sessionGeneration: number;
  analysisGen?: number;
  expiresAt: number;
  modal: HubModalViewModel;
  execute: (input?: string, checked?: boolean) => Promise<HubIntentResponse>;
}

export interface HubControllerOptions {
  workerScriptPath: string;
  cliVersion: string;
  initialRepos?: Array<{ path: string; trusted?: boolean }>;
  fallbackRepoIfEmpty?: string;
  initialGuidePath?: string;
  editorScheme?: string;
  clonesPath?: string;
  baseBranch?: string;
  recoveryJournalPath?: string;
  walkthroughCacheRoot?: string;
  cacheRoot?: string;
  workspaceStateDir?: string;
  explicitRuntimeDir?: string;
  writeRuntimeState?: boolean;
  runtimeMode?: 'global-cli' | 'local-build';
  canSelfRestart?: boolean;
  checkInstalledBundleChanged?: () => { changed: boolean; reason?: string };
  markInstalledUpdateAvailable?: (reason: string) => void;
  requestHubRestart?: (params: {
    target: 'installed' | 'local-build';
    localCliEntryPath?: string;
    expectedBundleDigest?: string;
  }) => Promise<{ ok: true; restarting: true } | { ok: false; error: string; statusCode?: number }>;
  onBroadcast: (msg: HostToWebviewMessage) => void;
}

export const CONFIRM_TTL_MS = 120_000;
export const MAX_DIFF_MODAL_ENTRIES = 100;
export const MAX_MODAL_BLOB_BYTES = 1024 * 1024; // 1 MiB cap for browser diff modal
export const GUIDE_HEADER_SNIPPET_BYTES = 4096;

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function sleepAsyncMs(ms: number): Promise<void> {
  return new Promise(resolvePromise => {
    const timer = setTimeout(resolvePromise, ms);
    timer.unref?.();
  });
}

async function renameAsyncWithRetry(src: string, dest: string, maxAttempts = 6): Promise<void> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      await renameAsync(src, dest);
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException).code;
      if (
        process.platform === 'win32' &&
        (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') &&
        attempt + 1 < maxAttempts
      ) {
        await sleepAsyncMs(15 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

export async function writeFileAtomicallyAsync(filePath: string, content: string): Promise<void> {
  const dir = dirname(filePath);
  const tmp = join(dir, `.${basename(filePath)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  let handle: Awaited<ReturnType<typeof openAsync>> | null = null;
  try {
    handle = await openAsync(tmp, 'wx', 0o644);
    await handle.writeFile(content, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    await renameAsyncWithRetry(tmp, filePath);
  } catch (err) {
    if (handle !== null) {
      try {
        await handle.close();
      } catch {
        // ignore
      }
    }
    try {
      await unlinkAsync(tmp);
    } catch {
      // ignore
    }
    throw err;
  }
}

export function parseYamlTopLevelScalar(source: string, key: string): string | undefined {
  const lines = source.split(/\r?\n/);
  const prefix = `${key}:`;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.startsWith(prefix)) continue;
    let rest = line.slice(prefix.length).trim();
    if (!rest) {
      if (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) {
        rest = lines[i + 1].trim();
      } else {
        return undefined;
      }
    }
    if (/^[|>][+-]?\d*$/.test(rest)) {
      for (let j = i + 1; j < lines.length; j++) {
        const nextLine = lines[j];
        if (!nextLine.trim()) continue;
        if (!/^\s+/.test(nextLine)) break;
        return nextLine.trim();
      }
      return undefined;
    }
    if (rest.startsWith('"')) {
      const match = /^"((?:[^"\\]|\\.)*)"/.exec(rest);
      if (match) {
        try {
          return JSON.parse(match[0]) as string;
        } catch {
          return match[1];
        }
      }
    }
    if (rest.startsWith("'")) {
      const match = /^'((?:[^']|'')*)'/.exec(rest);
      if (match) return match[1].replace(/''/g, "'");
    }
    const commentIdx = rest.search(/\s+#/);
    if (commentIdx >= 0) rest = rest.slice(0, commentIdx).trim();
    return rest || undefined;
  }
  return undefined;
}

export function parseGuideTitleQuick(source: string, fallback: string): { id: string; title: string; repo?: string } {
  const id = parseYamlTopLevelScalar(source, 'id') || fallback;
  const title = parseYamlTopLevelScalar(source, 'title') || id;
  const repo = parseYamlTopLevelScalar(source, 'repo');
  return {
    id,
    title,
    ...(repo ? { repo } : {}),
  };
}

export function buildMapViewModel(vm: WalkthroughViewModel): WalkthroughViewModel {
  return {
    ...vm,
    activeStep: null,
    coverage: null,
    signals: undefined,
    signalDismissals: undefined,
    manualExclusions: undefined,
    classifications: undefined,
    changedFiles: undefined,
    diagnostics: [],
    localPlans: [],
    contextPreview: null,
  };
}

export function readRepoConfigSafe(repoPath: string, isBare: boolean): ConfigDoc | null {
  try {
    if (isBare) {
      const entry = readTreeEntry(repoPath, 'HEAD', '.newview/config.yaml');
      if (!entry) return null;
      const bytes = readBlobBytes(repoPath, entry.oid);
      if (!bytes) return null;
      return loadV1<ConfigDoc>('config', bytes);
    }
    const cfgPath = join(repoPath, '.newview', 'config.yaml');
    if (!existsSync(cfgPath)) return null;
    const raw = safeReadConfinedFile(repoPath, '.newview/config.yaml');
    if (!raw) return null;
    return loadV1<ConfigDoc>('config', raw);
  } catch {
    return null;
  }
}

export function makeBareGuideVirtualPath(repoPath: string, relPath: string): string {
  return `bare://${repoPath}::${relPath}`;
}

export function parseBareGuideVirtualPath(virtualPath: string): { repoPath: string; relPath: string } | null {
  if (!virtualPath.startsWith('bare://')) return null;
  const rest = virtualPath.slice('bare://'.length);
  const sepIdx = rest.indexOf('::');
  if (sepIdx <= 0) return null;
  return {
    repoPath: rest.slice(0, sepIdx),
    relPath: rest.slice(sepIdx + 2),
  };
}

export function decodeTextForModal(bytes: Buffer | null, filePath: string): { text: string | null; notice?: string } {
  if (!bytes) return { text: null };
  if (bytes.byteLength > MAX_MODAL_BLOB_BYTES) {
    return {
      text: null,
      notice: `File exceeds ${Math.round(MAX_MODAL_BLOB_BYTES / 1024)} KiB browser diff limit (${Math.round(bytes.byteLength / 1024)} KiB).`,
    };
  }
  if (bytes.includes(0)) {
    return { text: null, notice: 'Binary content cannot be displayed as UTF-8 text.' };
  }
  let text = bytes.toString('utf8');
  if (filePath.endsWith('.newview.yaml')) {
    const secrets = scanGuideSecrets(text, { file: filePath, kind: 'guide' });
    if (secrets.length > 0) {
      text = redactText(text);
      return {
        text,
        notice: `Redacted ${secrets.length} potential secret match(es) in ${filePath}.`,
      };
    }
  }
  return { text };
}
