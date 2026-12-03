import type { RepositoryIdentity } from './types.js';

export function buildProviderReviewUrl(
  provider: 'github' | 'gitlab' | 'azure-devops' | 'generic',
  webUrl: string,
  reviewNumber: number,
): string {
  const base = webUrl.replace(/\/+$/, '');
  if (provider === 'gitlab') return `${base}/-/merge_requests/${reviewNumber}`;
  if (provider === 'azure-devops') return `${base}/pullrequest/${reviewNumber}`;
  return `${base}/pull/${reviewNumber}`;
}

function inferProviderFromHost(host: string): 'github' | 'gitlab' | 'azure-devops' | undefined {
  const h = host.toLowerCase();
  if (h === 'github.com' || h.includes('github')) return 'github';
  if (h === 'gitlab.com' || h.includes('gitlab')) return 'gitlab';
  if (h === 'dev.azure.com' || h === 'ssh.dev.azure.com' || h.endsWith('.visualstudio.com')) return 'azure-devops';
  return undefined;
}

export function deriveWebUrlFromRemote(
  remoteUrl: string,
  explicitProvider?: 'github' | 'gitlab' | 'azure-devops' | 'generic',
): { provider: 'github' | 'gitlab' | 'azure-devops'; webUrl: string } | null {
  if (explicitProvider === 'generic') return null;
  const trimmed = remoteUrl.trim().replace(/\/+$/, '').replace(/\.git$/i, '');
  let host = '';
  let path = '';
  const scp = /^(?:[^@\s/:]+@)?([A-Za-z0-9.-]+):(.+)$/.exec(trimmed);
  if (scp && !trimmed.includes('://')) {
    host = scp[1].toLowerCase();
    path = scp[2].replace(/^\/+/, '');
  } else {
    try {
      const u = new URL(trimmed);
      host = u.hostname.toLowerCase();
      path = u.pathname.replace(/^\/+/, '');
    } catch {
      return null;
    }
  }
  const segs = path.split('/').filter(Boolean);
  if (segs.length < 2) return null;

  const provider = explicitProvider ?? inferProviderFromHost(host);
  if (!provider) {
    // Unknown custom host without explicit provider: only allow simple 2-segment GitHub-style remotes
    return segs.length === 2 ? { provider: 'github', webUrl: `https://${host}/${segs[0]}/${segs[1]}` } : null;
  }

  if (provider === 'gitlab') {
    // Preserve full subgroup hierarchy (e.g. group/sub/repo -> https://host/group/sub/repo)
    return { provider: 'gitlab', webUrl: `https://${host}/${segs.join('/')}` };
  }

  if (provider === 'azure-devops') {
    // SSH: git@ssh.dev.azure.com:v3/<org>/<project>/<repo>
    if (host === 'ssh.dev.azure.com' && segs[0] === 'v3' && segs.length >= 4) {
      return {
        provider: 'azure-devops',
        webUrl: `https://dev.azure.com/${segs[1]}/${segs[2]}/_git/${segs[3]}`,
      };
    }
    // HTTPS: https://dev.azure.com/<org>/<project>/_git/<repo>
    const gitIdx = segs.indexOf('_git');
    if (gitIdx >= 0 && segs[gitIdx + 1]) {
      const prefix = segs.slice(0, gitIdx + 2).join('/');
      return { provider: 'azure-devops', webUrl: `https://${host}/${prefix}` };
    }
    // Legacy visualstudio.com SSH/HTTPS: <project>/_git/<repo> or <org>/<project>/<repo>
    if (host.endsWith('.visualstudio.com') && segs.length >= 2) {
      return { provider: 'azure-devops', webUrl: `https://${host}/${segs[0]}/_git/${segs[1]}` };
    }
    return null;
  }

  // GitHub / GHES
  return { provider: 'github', webUrl: `https://${host}/${segs[0]}/${segs[1]}` };
}

/**
 * Resolves a validated review deep-link URL from an explicit guide URL or owning repository identity + review number (5-H11, R231).
 */
export function resolveProviderReviewUrl(options: {
  explicitUrl?: string;
  reviewNumber?: number;
  identity?: RepositoryIdentity;
}): string | undefined {
  if (options.explicitUrl && /^https?:\/\/[^\s]+$/i.test(options.explicitUrl)) {
    return options.explicitUrl;
  }
  if (!options.reviewNumber || !options.identity) return undefined;
  const { provider, webUrl, remote } = options.identity;
  if (webUrl && /^https?:\/\/[^\s]+$/i.test(webUrl)) {
    if (provider === 'generic') return undefined;
    const inferred = provider ?? inferProviderFromHost(new URL(webUrl).hostname) ?? 'github';
    return buildProviderReviewUrl(inferred, webUrl, options.reviewNumber);
  }
  if (remote) {
    const derived = deriveWebUrlFromRemote(remote, provider);
    if (derived) {
      return buildProviderReviewUrl(derived.provider, derived.webUrl, options.reviewNumber);
    }
  }
  return undefined;
}
