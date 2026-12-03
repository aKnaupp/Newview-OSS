/**
 * Internal test-only Hub & CLI exports built into `packages/cli/dist/testing.js`.
 * Never included in `packages/cli/package.json#files` or published npm tarballs.
 */
export * from './index.js';
export {
  acquireHubLock,
  acquireHubLockWithStaleRecoveryAsync,
  computeHealthHmac,
  consumeHubRestartHandoffAtomically,
  hubLockFilePath,
  hubRestartHandoffFilePath,
  hubStateFilePath,
  readHubStateRecord,
  removeHubRuntimeFilesIfOwned,
  requestHubOpen,
  requestHubShutdown,
  resolveHubRuntimeDir,
  unlinkHubRestartHandoff,
  verifyRunningHub,
  waitForPreviousHubExitAsync,
  writeHubRestartHandoffAtomically,
  writeHubStateAtomically,
} from './hub/runtime.js';
export {
  ALLOWED_EDITOR_SCHEMES,
  buildBrowserLaunchSpec,
  buildIdeDeepLink,
  isAllowedEditorScheme,
  isValidHubLaunchUrl,
  launchBrowserUrl,
  normalizeEditorScheme,
  scrubAuthTokens,
} from './hub/browser.js';
export { listLocalDirectoriesAsync, type ListLocalDirectoriesOptions } from './hub/fsBrowse.js';
export {
  areReciprocalProjectPeers,
  computeRepoRootCommitOid,
  createPersistedTrustedRepo,
  inspectRepoProjectIdentity,
  loadWorkspaceState,
  makeGuideViewKey,
  resolveWorkspaceStatePath,
  saveWorkspaceStateAtomically,
  saveWorkspaceStateAtomicallyAsync,
  UnsupportedWorkspaceVersionError,
  verifyPersistedTrustedRepo,
} from './hub/workspaceStore.js';
export {
  computeCliBundleDigest,
  getCliBundleMtimeSig,
  inspectNewviewLocalBuildRepo,
  inspectWorkbenchActionRisk,
  listConfinedArtifacts,
  loadRepoWorkbenchConfig,
  resolveSafeRelativeSubdir,
  validateAndHashArtifactParam,
} from './hub/workbenchConfig.js';
export {
  clearGuideSidebarMetaCache,
  parseGuideSidebarMetaFromSource,
  scanGuideSidebarMetaFromBareBlob,
  scanGuideSidebarMetaFromWorktree,
} from './hub/guideMetaScanner.js';
export { RepoWatcherManager } from './hub/watchers.js';
export { HubController } from './hub/controller.js';
