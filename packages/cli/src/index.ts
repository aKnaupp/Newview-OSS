import { resolveEffectivePolicy, type CliResult } from '@newview/core';
import { formatUsageText as formatUsageTextImpl, parseCliArgs as parseCliArgsImpl } from './args.js';
import { main as mainImpl, runCli as runCliImpl, runCliAsync as runCliAsyncImpl } from './cliRunner.js';
import { formatHumanResult as formatHumanResultImpl } from './formatHuman.js';
import { startHubServer as startHubServerImpl } from './hub/server.js';

export interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | boolean>;
}

export interface StartHubServerOptions {
  port?: number;
  allowEphemeralFallback?: boolean;
  runtimeDir?: string;
  workspaceStateDir?: string;
  writeRuntimeState?: boolean;
  workerScriptPath: string;
  webAssetsDir: string;
  cliVersion: string;
  cliEntryPath?: string;
  installedCliEntryPath?: string;
  runtimeMode?: 'global-cli' | 'local-build';
  restartWaitForPid?: number;
  restartWaitForInstanceId?: string;
  initialRepos?: Array<{ path: string; trusted?: boolean }>;
  fallbackRepoIfEmpty?: string;
  initialGuidePath?: string;
  editorScheme?: string;
  clonesPath?: string;
  baseBranch?: string;
  recoveryJournalPath?: string;
  walkthroughCacheRoot?: string;
  cacheRoot?: string;
  onShutdownRequested?: () => void;
}

export interface RunningHubServer {
  host: '127.0.0.1';
  port: number;
  baseUrl: string;
  launchUrl: string;
  initialAuthCode: string;
  instanceId: string;
  instanceToken: string;
  bootId: string;
  runtimeDir: string;
  controller: unknown;
  issueAuthCode(): string;
  close(): Promise<void>;
}

export interface RunCliAsyncOptions {
  keepAlive?: boolean;
  runtimeDir?: string;
  workspaceStateDir?: string;
  onHubListening?: (result: CliResult, server: RunningHubServer) => void;
}

export function formatUsageText(): string {
  return formatUsageTextImpl();
}

export function parseCliArgs(argv: string[]): { parsed?: ParsedArgs; error?: string; code?: string } {
  return parseCliArgsImpl(argv);
}

export function formatHumanResult(result: CliResult): string {
  return formatHumanResultImpl(result);
}

export function runCli(argv: string[], defaultCwd?: string): CliResult {
  return runCliImpl(argv, defaultCwd);
}

export async function runCliAsync(
  argv: string[],
  defaultCwd?: string,
  options?: RunCliAsyncOptions,
): Promise<CliResult> {
  return runCliAsyncImpl(argv, defaultCwd, options as Parameters<typeof runCliAsyncImpl>[2]);
}

export async function main(argv?: string[]): Promise<void> {
  return mainImpl(argv);
}

export async function startHubServer(options: StartHubServerOptions): Promise<RunningHubServer> {
  return startHubServerImpl(options);
}

export { resolveEffectivePolicy };
