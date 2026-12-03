import { Octokit } from '@octokit/core';
import {
  buildProviderReviewUrl,
  deriveWebUrlFromRemote,
  resolveProviderReviewUrl,
  type GuideDoc,
} from '@newview/core';
import { assertUrlMatchesHost, type GitHubHostConfig } from './auth.js';

export { buildProviderReviewUrl, deriveWebUrlFromRemote, resolveProviderReviewUrl };

export const NEWVIEW_MARKER_BEGIN = '<!-- newview:begin -->';
export const NEWVIEW_MARKER_END = '<!-- newview:end -->';

export interface ManagedSectionResult {
  ok: true;
  body: string;
  mode: 'append' | 'replace';
}

export interface ManagedSectionError {
  ok: false;
  code: 'pr.ambiguous-markers' | 'pr.reserved-marker-in-generated';
  message: string;
}

interface LineSpan {
  content: string;
  start: number;
  endWithoutEol: number;
  eol: string;
}

function scanLinesWithOffsets(text: string): LineSpan[] {
  const spans: LineSpan[] = [];
  let i = 0;
  while (i < text.length) {
    const start = i;
    while (i < text.length && text[i] !== '\n' && text[i] !== '\r') {
      i++;
    }
    const endWithoutEol = i;
    let eol = '';
    if (i < text.length) {
      if (text[i] === '\r' && text[i + 1] === '\n') {
        eol = '\r\n';
        i += 2;
      } else {
        eol = text[i];
        i += 1;
      }
    }
    spans.push({
      content: text.slice(start, endWithoutEol),
      start,
      endWithoutEol,
      eol,
    });
  }
  return spans;
}

/**
 * Pure byte-preserving PR description updater (5-H8, spec/v1/GITHUB-CI.md:26).
 * - Preserves EVERY byte before `<!-- newview:begin -->` and after `<!-- newview:end -->`
 *   (including trailing hard-break spaces and CRLF line terminators!).
 * - Rejects reserved marker lines inside generated prose and ambiguous/malformed markers.
 */
export function mergeManagedPrBody(
  existingBody: string,
  generatedSection: string,
): ManagedSectionResult | ManagedSectionError {
  // 5-H8: Use the SAME line scanner (LF, CRLF, AND lone CR) for generated prose as for existing bodies!
  const genSpans = scanLinesWithOffsets(generatedSection);
  if (genSpans.some(s => s.content === NEWVIEW_MARKER_BEGIN || s.content === NEWVIEW_MARKER_END)) {
    return {
      ok: false,
      code: 'pr.reserved-marker-in-generated',
      message: 'Generated PR section cannot contain literal Newview marker lines.',
    };
  }

  const spans = scanLinesWithOffsets(existingBody);
  const beginSpans = spans.filter(s => s.content === NEWVIEW_MARKER_BEGIN);
  const endSpans = spans.filter(s => s.content === NEWVIEW_MARKER_END);

  if (beginSpans.length === 0 && endSpans.length === 0) {
    const eol = existingBody.includes('\r\n') ? '\r\n' : '\n';
    const normalizedGen = generatedSection.replace(/\r\n|\r|\n/g, eol).replace(/(?:\r\n|\r|\n)+$/, '');
    const block = `${NEWVIEW_MARKER_BEGIN}${eol}${normalizedGen}${eol}${NEWVIEW_MARKER_END}${eol}`;
    if (existingBody.length === 0) {
      return { ok: true, body: block, mode: 'append' };
    }
    // 5-H8: NEVER trim or alter existingBody bytes — append separator AFTER the complete existingBody!
    const sep = existingBody.endsWith(eol + eol)
      ? ''
      : existingBody.endsWith(eol)
        ? eol
        : eol + eol;
    return { ok: true, body: `${existingBody}${sep}${block}`, mode: 'append' };
  }

  if (
    beginSpans.length !== 1 ||
    endSpans.length !== 1 ||
    beginSpans[0].start >= endSpans[0].start
  ) {
    return {
      ok: false,
      code: 'pr.ambiguous-markers',
      message: 'PR description contains malformed or duplicate Newview marker lines. Edit manually.',
    };
  }

  const begin = beginSpans[0];
  const end = endSpans[0];
  const eol = begin.eol || (existingBody.includes('\r\n') ? '\r\n' : '\n');
  const normalizedGen = generatedSection.replace(/\r\n|\r|\n/g, eol).replace(/(?:\r\n|\r|\n)+$/, '');
  const replacement = `${NEWVIEW_MARKER_BEGIN}${eol}${normalizedGen}${eol}${NEWVIEW_MARKER_END}`;

  // 5-H8: Splice strictly between `begin.start` and `end.endWithoutEol` so trailing CRLF/suffix stays byte-identical!
  const body =
    existingBody.slice(0, begin.start) + replacement + existingBody.slice(end.endWithoutEol);
  return { ok: true, body, mode: 'replace' };
}

/**
 * Extracts the user-edited managed section from a preview buffer containing `<!-- newview:begin -->` .. `<!-- newview:end -->`
 * so edits in the preview document apply cleanly while preserving human content outside the markers (5-H1).
 */
export function extractManagedSectionFromBody(
  body: string,
): { ok: true; managedSection: string; hasMarkers: boolean } | { ok: false; error: string } {
  const spans = scanLinesWithOffsets(body);
  const beginSpans = spans.filter(s => s.content === NEWVIEW_MARKER_BEGIN);
  const endSpans = spans.filter(s => s.content === NEWVIEW_MARKER_END);
  if (beginSpans.length === 0 && endSpans.length === 0) {
    return { ok: true, managedSection: body.replace(/(?:\r\n|\r|\n)+$/, ''), hasMarkers: false };
  }
  if (beginSpans.length !== 1 || endSpans.length !== 1 || beginSpans[0].start >= endSpans[0].start) {
    return {
      ok: false,
      error: 'Edited PR preview contains malformed or duplicate Newview marker lines.',
    };
  }
  const innerStart = beginSpans[0].endWithoutEol + beginSpans[0].eol.length;
  const innerEnd = endSpans[0].start;
  const managedSection = body.slice(innerStart, innerEnd).replace(/(?:\r\n|\r|\n)+$/, '');
  return { ok: true, managedSection, hasMarkers: true };
}

/**
 * Sanitizes a Git remote URL for user-facing diagnostics: strips credentials/userinfo (`user:pass@`),
 * query strings, and fragments, showing only host and repository path (or a generic label if unparseable).
 */
export function sanitizeRemoteForDiagnostic(remoteUrl: string): string {
  const parsed = parseGitHubRemote(remoteUrl);
  if (parsed) {
    return `${parsed.host}/${parsed.owner}/${parsed.repo}`;
  }
  const trimmed = remoteUrl.trim();
  if (trimmed.includes('://')) {
    try {
      const u = new URL(trimmed);
      const cleanPath = u.pathname.replace(/^\/+/, '').replace(/\.git$/i, '');
      if (u.hostname) {
        return cleanPath ? `${u.hostname.toLowerCase()}/${cleanPath}` : u.hostname.toLowerCase();
      }
    } catch {
      // Fall through to generic label
    }
  }
  const scp = /^(?:[^@\s/:]+@)?([A-Za-z0-9.-]+):([^?\s#]+)$/.exec(trimmed);
  if (scp && !trimmed.includes('://')) {
    const cleanPath = scp[2].replace(/^\/+/, '').replace(/\.git$/i, '');
    return `${scp[1].toLowerCase()}/${cleanPath}`;
  }
  return '<unparseable remote>';
}

/**
 * Validates a check-run `details_url` against HTTPS and configured GitHub host policy before opening externally.
 */
export function validateCheckRunDetailsUrl(
  detailsUrl: string,
  hostConfig: GitHubHostConfig,
): { ok: true; url: string; sameHost: boolean; origin: string } | { ok: false; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(detailsUrl);
  } catch {
    return { ok: false, reason: 'Check-run details URL is not a valid URL.' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, reason: `Refusing non-HTTPS check-run URL scheme "${parsed.protocol}".` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'Refusing check-run URL containing embedded credentials.' };
  }
  const expected = new URL(hostConfig.webOrigin);
  return {
    ok: true,
    url: parsed.toString(),
    sameHost: parsed.origin === expected.origin,
    origin: parsed.origin,
  };
}

export function renderGuidePrSummary(guide: GuideDoc, guidePath: string): string {
  const stepLines = guide.steps.map((s, i) => `${i + 1}. **${s.title}**`).join('\n');
  return [
    `### Walkthrough: ${guide.title}`,
    '',
    guide.purpose,
    '',
    `Guide: \`${guidePath}\` (\`${guide.id}\`)`,
    '',
    stepLines,
  ].join('\n');
}

/**
 * Renders and validates the user-facing managed PR preview, rejecting reserved marker lines
 * before the preview opens (5-H8).
 */
export function renderValidatedManagedPreview(
  guide: GuideDoc,
  guidePath: string,
): ManagedSectionResult | ManagedSectionError {
  const summary = renderGuidePrSummary(guide, guidePath);
  return mergeManagedPrBody('', summary);
}

/**
 * Extracts `{ owner, repo, host }` from an HTTPS, SSH, or SCP GitHub/GHES remote URL (5-H1).
 */
export function parseGitHubRemote(
  remoteUrl: string,
  expectedWebOrigin?: string,
): { owner: string; repo: string; host: string } | null {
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
  if (expectedWebOrigin) {
    const expectedHost = new URL(expectedWebOrigin).hostname.toLowerCase();
    if (host !== expectedHost) return null;
  }
  const segs = path.split('/').filter(Boolean);
  if (segs.length < 2) return null;
  return { host, owner: segs[0], repo: segs[1] };
}

export interface PullRequestRecord {
  number: number;
  title: string;
  body: string;
  htmlUrl: string;
  state: string;
  headSha: string;
  headRef?: string;
  headOwner?: string;
  baseRef: string;
}

export interface CheckRunSummary {
  name: string;
  status: string;
  conclusion: string | null;
  detailsUrl?: string;
}

export function createOctokitClient(config: GitHubHostConfig, token: string, fetchImpl?: typeof fetch): Octokit {
  return new Octokit({
    auth: token,
    baseUrl: config.apiOrigin,
    request: {
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
      redirect: 'error',
    },
  });
}

export async function getPullRequestByNumber(
  config: GitHubHostConfig,
  token: string,
  params: { owner: string; repo: string; number: number },
  fetchImpl?: typeof fetch,
): Promise<PullRequestRecord | null> {
  const octokit = createOctokitClient(config, token, fetchImpl);
  try {
    const res = await octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
      owner: params.owner,
      repo: params.repo,
      pull_number: params.number,
    });
    return {
      number: res.data.number,
      title: res.data.title,
      body: res.data.body ?? '',
      htmlUrl: assertUrlMatchesHost(res.data.html_url, config.webOrigin),
      state: res.data.state,
      headSha: res.data.head.sha,
      ...(res.data.head.ref ? { headRef: res.data.head.ref } : {}),
      ...(res.data.head.user?.login ?? res.data.head.repo?.owner?.login
        ? { headOwner: res.data.head.user?.login ?? res.data.head.repo?.owner?.login }
        : {}),
      baseRef: res.data.base.ref,
    };
  } catch (err) {
    if ((err as { status?: number }).status === 404) return null;
    throw err;
  }
}

export async function findOpenPullRequest(
  config: GitHubHostConfig,
  token: string,
  params: { owner: string; repo: string; headOwner: string; headBranch: string; base: string },
  fetchImpl?: typeof fetch,
): Promise<PullRequestRecord | null> {
  const octokit = createOctokitClient(config, token, fetchImpl);
  const res = await octokit.request('GET /repos/{owner}/{repo}/pulls', {
    owner: params.owner,
    repo: params.repo,
    state: 'open',
    head: `${params.headOwner}:${params.headBranch}`,
    base: params.base,
    per_page: 5,
  });
  const wantedOwner = params.headOwner.trim().toLowerCase();
  const matched = res.data.find(pr => {
    if (pr.head?.ref !== params.headBranch || pr.base?.ref !== params.base) return false;
    if (wantedOwner) {
      const actualOwner = (pr.head?.user?.login ?? pr.head?.repo?.owner?.login ?? '').toLowerCase();
      if (actualOwner !== wantedOwner) return false;
    }
    return true;
  });
  if (!matched) return null;
  return {
    number: matched.number,
    title: matched.title,
    body: matched.body ?? '',
    htmlUrl: assertUrlMatchesHost(matched.html_url, config.webOrigin),
    state: matched.state,
    headSha: matched.head.sha,
    ...(matched.head.ref ? { headRef: matched.head.ref } : {}),
    ...(matched.head.user?.login ?? matched.head.repo?.owner?.login
      ? { headOwner: matched.head.user?.login ?? matched.head.repo?.owner?.login }
      : {}),
    baseRef: matched.base.ref,
  };
}

export async function createPullRequest(
  config: GitHubHostConfig,
  token: string,
  params: { owner: string; repo: string; title: string; head: string; base: string; body: string; draft?: boolean },
  fetchImpl?: typeof fetch,
): Promise<PullRequestRecord> {
  const octokit = createOctokitClient(config, token, fetchImpl);
  const res = await octokit.request('POST /repos/{owner}/{repo}/pulls', {
    owner: params.owner,
    repo: params.repo,
    title: params.title,
    head: params.head,
    base: params.base,
    body: params.body,
    draft: params.draft,
  });
  return {
    number: res.data.number,
    title: res.data.title,
    body: res.data.body ?? '',
    htmlUrl: assertUrlMatchesHost(res.data.html_url, config.webOrigin),
    state: res.data.state,
    headSha: res.data.head.sha,
    baseRef: res.data.base.ref,
  };
}

/**
 * Creates a PR and rechecks the remote host on uncertain/network failures to avoid duplicate PRs (5-H1).
 */
export async function createPullRequestWithRecheck(
  config: GitHubHostConfig,
  token: string,
  params: {
    owner: string;
    repo: string;
    headOwner: string;
    headBranch: string;
    title: string;
    base: string;
    body: string;
    draft?: boolean;
  },
  fetchImpl?: typeof fetch,
): Promise<{ pr: PullRequestRecord; recoveredAfterUncertainError: boolean }> {
  try {
    const head = params.headOwner === params.owner ? params.headBranch : `${params.headOwner}:${params.headBranch}`;
    const pr = await createPullRequest(
      config,
      token,
      {
        owner: params.owner,
        repo: params.repo,
        title: params.title,
        head,
        base: params.base,
        body: params.body,
        draft: params.draft,
      },
      fetchImpl,
    );
    return { pr, recoveredAfterUncertainError: false };
  } catch (err) {
    // R230: Only recheck when the failure was uncertain (no HTTP status / network / timeout, or 5xx).
    // Definitive 4xx rejections (401, 403, 404, 422) MUST propagate rather than returning an unrelated open PR!
    const status = (err as { status?: number })?.status;
    const isUncertain = status === undefined || (typeof status === 'number' && status >= 500);
    if (isUncertain) {
      try {
        const existing = await findOpenPullRequest(
          config,
          token,
          {
            owner: params.owner,
            repo: params.repo,
            headOwner: params.headOwner,
            headBranch: params.headBranch,
            base: params.base,
          },
          fetchImpl,
        );
        if (existing) {
          return { pr: existing, recoveredAfterUncertainError: true };
        }
      } catch {
        // Rethrow original error
      }
    }
    throw err;
  }
}

/**
 * Rereads the remote PR immediately before patching; detects concurrent human edits outside the marker pair (5-H1).
 */
export async function updateManagedPullRequestBody(
  config: GitHubHostConfig,
  token: string,
  params: {
    owner: string;
    repo: string;
    number: number;
    expectedBaselineBody: string;
    generatedSection: string;
    newTitle?: string;
  },
  fetchImpl?: typeof fetch,
): Promise<
  | { ok: true; pr: PullRequestRecord }
  | { ok: false; concurrentEdit: true; latestBody: string; mergedPreview: string }
  | { ok: false; concurrentEdit: false; error: string }
> {
  const octokit = createOctokitClient(config, token, fetchImpl);
  const current = await octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
    owner: params.owner,
    repo: params.repo,
    pull_number: params.number,
  });
  const latestBody = current.data.body ?? '';
  const merged = mergeManagedPrBody(latestBody, params.generatedSection);
  if (!merged.ok) {
    return { ok: false, concurrentEdit: false, error: merged.message };
  }
  if (latestBody !== params.expectedBaselineBody) {
    return {
      ok: false,
      concurrentEdit: true,
      latestBody,
      mergedPreview: merged.body,
    };
  }

  const updated = await octokit.request('PATCH /repos/{owner}/{repo}/pulls/{pull_number}', {
    owner: params.owner,
    repo: params.repo,
    pull_number: params.number,
    body: merged.body,
    ...(params.newTitle ? { title: params.newTitle } : {}),
  });
  return {
    ok: true,
    pr: {
      number: updated.data.number,
      title: updated.data.title,
      body: updated.data.body ?? '',
      htmlUrl: assertUrlMatchesHost(updated.data.html_url, config.webOrigin),
      state: updated.data.state,
      headSha: updated.data.head.sha,
      baseRef: updated.data.base.ref,
    },
  };
}

/**
 * Lists ALL check runs for a commit ref following pagination beyond 50 checks (5-H10),
 * exposing `complete`, `totalCount`, and `scopeNote: 'check-runs-only'` so callers
 * distinguish check runs from branch-protection required checks.
 */
export async function listHeadCheckRuns(
  config: GitHubHostConfig,
  token: string,
  params: { owner: string; repo: string; ref: string; maxPages?: number; perPage?: number },
  fetchImpl?: typeof fetch,
): Promise<{
  available: boolean;
  complete: boolean;
  totalCount: number;
  scopeNote: 'check-runs-only';
  checks: CheckRunSummary[];
  reason?: string;
}> {
  const octokit = createOctokitClient(config, token, fetchImpl);
  const perPage = Math.min(100, Math.max(1, params.perPage ?? 100));
  const maxPages = Math.max(1, params.maxPages ?? 10);
  const checks: CheckRunSummary[] = [];
  let totalCount = 0;

  try {
    for (let page = 1; page <= maxPages; page++) {
      const res = await octokit.request('GET /repos/{owner}/{repo}/commits/{ref}/check-runs', {
        owner: params.owner,
        repo: params.repo,
        ref: params.ref,
        per_page: perPage,
        page,
      });
      totalCount = typeof res.data.total_count === 'number' ? res.data.total_count : checks.length + res.data.check_runs.length;
      for (const c of res.data.check_runs) {
        checks.push({
          name: c.name,
          status: c.status,
          conclusion: c.conclusion,
          ...(c.details_url ? { detailsUrl: c.details_url } : {}),
        });
      }
      if (res.data.check_runs.length < perPage || checks.length >= totalCount) {
        return {
          available: true,
          complete: checks.length >= totalCount,
          totalCount,
          scopeNote: 'check-runs-only',
          checks,
        };
      }
    }
    return {
      available: true,
      complete: false,
      totalCount,
      scopeNote: 'check-runs-only',
      checks,
      reason: `Showing first ${checks.length} of ${totalCount} check runs (page limit reached).`,
    };
  } catch (err) {
    return {
      available: false,
      complete: false,
      totalCount: 0,
      scopeNote: 'check-runs-only',
      checks: [],
      reason: `Checks unavailable (${(err as Error).message}).`,
    };
  }
}
