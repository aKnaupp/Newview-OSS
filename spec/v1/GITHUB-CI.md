# GitHub integration and CI

Newview reads local Git objects for the walkthrough and its coverage check. GitHub adds optional PR metadata, creation and description editing. A normal browser link opens the owning discussion. GitLab and Azure DevOps links use their configured repository web identity and review number. Their authenticated integrations can be added independently. A developer can use the local workflow, including a recommended cross-repository merge order, without a hosting account.

## Connecting a GitHub host

Use Octokit with an explicitly enabled GitHub App installed on the selected repositories. A user signs in through the App's device flow. The App registration enables device flow and supplies a **public client ID**. Display the verified host, device code and verification URL, respect the supplied polling interval and expiry, handle cancellation and slower polling, and bind the resulting account to that host. The access token is limited to the intersection of the user's and the installation's access. Cloning and fetching use Git's own SSH or HTTPS credentials, separately authorized by the user in the local client. [GitHub App device flow](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app)

| Operation | App repository permissions used |
| --- | --- |
| Open a known browser URL or read a mapped clone | None. |
| Read repository identity and PR metadata | Metadata read (included with an installation) and Pull requests read. |
| Create a PR for a branch already pushed, or edit its title/body | Pull requests write. This includes the reads needed for that operation. |
| Display check runs for a head revision | Checks read. If unavailable, mark checks unavailable. A check-run list alone does not establish all branch-protection requirements. |

The desktop adapter needs no administration, Actions write, check-write or Git contents-write permission. An installation with a read-only permission set supports lookups. Creating a PR uses `POST /repos/{owner}/{repo}/pulls`; updating its managed description uses `PATCH /repos/{owner}/{repo}/pulls/{number}`. A fetched URL or provider response is validated against the selected host before opening or making an authenticated request. [PR API and permission requirements](https://docs.github.com/en/rest/pulls/pulls) · [Check-run API](https://docs.github.com/en/rest/checks/runs)

For GitHub Enterprise Server, administrators may register their own App and configure its client ID and exact HTTPS web and REST API origins locally. GitHub.com uses `https://github.com` and `https://api.github.com`. A typical GHES installation uses `https://HOST` and `https://HOST/api/v3`; device authorization and token exchange use the web host's login endpoints. Discover supported capabilities on connection. Keep private-host requests on that host and report unsupported operations while local review remains usable. No client secret, App private key or user token belongs in the published CLI tarball, repository config, guide, URLs or browser session. [GHES integration differences](https://docs.github.com/en/enterprise-server@3.21/apps/sharing-github-apps/making-your-github-app-available-for-github-enterprise-server)

Store the access token, optional rotating refresh token and their returned expirations together in a single `0o600` per-user credential record (or OS keychain entry) keyed by host, client ID and account ID. One credential owner services local processes sharing that record. Serialize refresh, reauthorization and sign-out using an interprocess file mutex in the same per-user storage scope, keyed by that identity. A JS mutex in each process alone would permit two concurrent exchanges of the same refresh token. Where processes cannot share a lock, use distinct authorization records or route the operation through a common local owner. Never sync refresh tokens between independent machines or put token material in the lock file. Under the lock, reread the record, refresh only when necessary and replace the pair together before releasing the lock. On an invalid grant or a crash after remote rotation, reread for a newer generation and otherwise ask the user to sign in again. Only that account's host features lose authentication. [GitHub rotation rules](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens)

## Preparing and updating a PR

1. Discover the one new guide under the target repository's configured review directory using the PR's net diff. Associate by repository and guide ID. The guide may predate the PR and omit its number. Use its pushed branch and chosen target for a creation preview. The author commits and pushes using Git.
2. Present an editable title/body preview and the owning host, repository and branches. A user action creates or updates the PR. If a create request times out, look up an existing open PR for the same head owner, head branch and base before offering a retry. An uncertain result leaves the local guide available.
3. Surround only the generated body section with standalone HTML marker lines, `<!-- newview:begin -->` and `<!-- newview:end -->`. For an existing PR with neither marker, preview appending one section. When exactly one ordered pair exists, replace only its contents and preserve everything outside byte-for-byte, including attachment URLs. Reject ambiguous pairs, reserve these two literal marker lines from generated prose, and offer manual editing. A title change requires the author to select it. Refresh the remote description immediately before updating; if it differs from the preview baseline, show the combined preview again. The REST update sends the whole body. Report the scope of the edit and surface concurrent updates when detected.
4. The author requests review through the team's normal workflow once each participating PR has the code and its guide pushed. Feedback, change requests, replies and approvals stay in the owning PR. The author updates the affected guide with the fix and its rationale. Merge order is advisory. Publicly linked material follows the host's own access controls.

## Required check inputs

Use the same stable check name for the ordinary PR and the merge group. Pin the runner's action and checker build to independently approved full commit IDs or release digests. Each repository chooses when to require the job. The bootstrap phase validates the shape and available Git evidence of the first guides; switch the gate to the shared CLI once it exists. The following is the event and permission portion of the eventual Actions workflow. Its trusted host adapter supplies the local input files described below. [Actions events](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows) · [Actions security](https://docs.github.com/en/actions/reference/security/secure-use)

```yaml
on:
  pull_request:
    types: [opened, reopened, synchronize, edited, ready_for_review]
  merge_group:
    types: [checks_requested]
permissions:
  contents: read
  pull-requests: read
```

| Event | Primary comparison | Effective policy |
| --- | --- | --- |
| `pull_request` | Fetch the exact PR head into the base repo's object database using the host-provided PR ref or explicitly verified fork head. Compute its merge base with the target commit. Inspect all net file changes, including deletions. | Resolve the current target branch tip through trusted hosting data when the job begins and pin that commit for the run. A retargeted, closed or superseded PR requires rediscovery. |
| `merge_group.checks_requested` | Use the group's exact `base_sha` and synthetic `head_sha` for the combined tree. Resolve each member PR and guide and verify each against its own head/base separately. | Use the approved target tree for the group. If the queue rebuilds on a new target or membership changes, check the new group head independently. |

Use a trusted checkout or a pinned external checker. Read the PR and queue trees as Git data. Fetch required refs and ancestry under read-only permissions, leave checkout credentials unpersisted, disable submodule recursion and hooks, and run the checker with `--offline`. Confirm the fetched head and target OIDs, merge base and required blobs exist. With a shallow or partial clone, the trusted provisioning step deepens or retrieves the necessary objects, then reruns the offline check. Pagination of hosted file listings cannot establish coverage of a large PR. Missing the primary comparison is a job input error. [GitHub PR file-list limits](https://docs.github.com/en/rest/pulls/pulls#list-pull-requests-files) · [CLI inputs and exit status](CLI.md)

For example, the trusted adapter resolves `TARGET` and `HEAD` for the owning repository and supplies them as arguments, never as shell fragments obtained from a PR. The two equivalent CLI invocations below show the data flow. In the second invocation `GROUP_TARGET` is the target revision for that event. `MEMBERS` is a local JSON manifest created by the adapter.

```sh
newview check --env ci --base "$TARGET" --head "$HEAD" --policy-ref "$TARGET" --offline
newview check --env ci --base "$GROUP_TARGET" --head "$GROUP_HEAD" --policy-ref "$GROUP_TARGET" --merge-queue "$MEMBERS" --offline
```

Discover membership from trusted queue metadata for **this group head**, using repository and target identity. For a GitHub adapter, read the paginated merge-queue entries and their base/head commits and PRs, correlate the terminal entry with the event head and verify the preceding members against the group's observed ancestry and base. Bind each PR's same-repository guide ID, PR number, full base and head OIDs into the manifest defined by the CLI. Do not infer all members from the temporary branch name or from what an author wrote in a guide. If GitHub's queue snapshot changes, retry discovery for the same event head. If the host cannot establish membership for the primary group, report an input error for that group. The check for each PR requires one new guide. The group tree can contain several, and validates their paths, unique identities, links, policy and resolved references together. Report both paths on an ID collision and the referring file and target on an incompatible link. [GitHub merge queues](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue) · [MergeQueueEntry fields](https://docs.github.com/en/graphql/reference/objects#mergequeueentry)

Read all proposed config, policy lock, setup recipes, startup scripts and docs as data. Never execute project build scripts, PR dependencies, package lifecycle hooks, Git filters or local-test commands in the trusted check. A fork check needs no organization secret and no write token. The scanner reports the guide's filename, line and rule without including a credential. Use a trusted required workflow/ruleset, where supported, or an independently installed verifier to establish the provenance of a required gate. A workflow the contributor can modify and satisfy on their own cannot independently attest to its own integrity. The normal Actions job status is enough to report this check. [Actions hardening guidance](https://docs.github.com/en/actions/reference/security/secure-use) · [Security contract](SECURITY.md)

### Repository ruleset, CODEOWNERS, and release hardening

- **Trusted checker protection:** Protect `.github/**` and verification scripts with `.github/CODEOWNERS` and required code-owner review, and prefer configuring a GitHub Repository Ruleset with **Require workflows to pass** referencing a pinned reusable workflow on a protected branch so a pull request cannot alter its own `guide-check` definition.
- **Release environment and tag policy:** Configure a GitHub **Repository Ruleset** restricting `v*` tag creation to release maintainers, enforce that release tags are ancestors of `origin/main`, and attach an `environment: release` approval policy to the `attest-publish` job so provenance attestations and OIDC publishing credentials remain isolated from build/test lifecycle scripts (`R002`).
- **npm OIDC Trusted Publishing:** Configure npm Trusted Publishing for `@newview/cli` bound to `.github/workflows/release.yml` and the `release` environment (`permissions: { id-token: write, attestations: write, contents: write }`). Ensure `npm >= 11.5.1` without running repository lifecycle scripts and publish the verified tarball via `npm publish "$TGZ_ABS_PATH" --access public --provenance` with zero long-lived `NPM_TOKEN` secrets.

For a policy change, resolve the target rule set first and validate the proposed configuration and immutable snapshot separately. The proposing PR must satisfy the target's existing rules. A later check of an open PR uses the newly merged rule. A merged guide remains readable under its original edition. A missing external repo or policy source is a nonblocking warning naming the affected checks, even on a fork. A demonstrably invalid available guide or lock retains its severity. The host's stale-review dismissal setting controls whether human approvals need renewal. Newview never records a replacement approval. [Configuration and policy](CONFIGURATION.md)

## Integration acceptance cases

| Fixture or event | Expected observation |
| --- | --- |
| Disconnect GitHub with both mapped clones and object histories present. | Navigate both repos, see their recommended merge order and read file and line locations. Host check status is unavailable. |
| Use a read-only installation, then a write-enabled App on one GHES host. | Read metadata under the permitted identity. Only the selected host and repository receive an explicit PR create/update. |
| Two windows refresh the same expiring account concurrently. | One remote exchange occurs. Both windows observe the replacement token generation. After a crash during rotation, stale credentials trigger reauthorization. |
| Update a generated PR section while another author adds an attachment outside it. | On reread, preview the newer body. Preserve the attachment and all human-authored content outside the marker pair. |
| A fork PR changes a setup command and a guide. Another participant is private. | CI reports the command definition as data, executes nothing from the PR, validates the local guide and emits a scoped nonblocking warning for the external participant. |
| A moved target, a shallow checkout or a diff above the hosted file-list limit. | Use verified local Git objects and the selected target policy. Incomplete primary inputs cannot yield a successful complete check. |
| Queue two PRs, first with distinct guide IDs, then with a collision or a broken guide link. | The group with compatible guides passes. The conflicting group reports paths to correct. A queue rebuild cannot reuse a successful result for another synthetic head. |
| An author changes a rule and an older merged guide would fail it. | Check the proposing PR with the existing policy. Once merged, use the new policy on subsequent runs of open PRs. Leave the historical guide readable. |

Release acceptance includes controlled test-repository runs for device authorization, fork PRs and an actual merge group. Record the host edition, permission set and tested operation. Local fixtures can verify rendering, fallback and checker inputs. They cannot establish the installation's actual permissions or availability of a hosted feature.
