# CLI & GitHub CI Gate

The `newview` executable (`@newview/cli`) exposes Newview's deterministic checker, Git selection helpers, policy lock manager, history index, and Local Review Hub through a uniform CLI contract with machine-readable JSON output.

- **Normative CLI specification:** [spec/v1/CLI.md](../../spec/v1/CLI.md)
- **JSON result envelope schema:** [spec/v1/protocol/result.schema.json](../../spec/v1/protocol/result.schema.json)
- **GitHub & CI specification:** [spec/v1/GITHUB-CI.md](../../spec/v1/GITHUB-CI.md)

---

## 1. Global Top-Level Invocations

```sh
# Print CLI version (top-level only; --json emits {"apiVersion":1,"command":"version",...})
newview --version
newview -v
newview -V

# Print usage summary (--json emits {"apiVersion":1,"command":"help",...})
newview --help
newview --help --json
```

> [!NOTE]
> `--version` / `-v` / `-V` are valid **only** at the top level when no subcommand is given. Passing an unknown flag to a subcommand (such as `newview check -v`) returns exit code `2` (`input-error`) with `command: "check"` preserved.

---

## 2. Shared Comparison & Execution Flags

| Flag | Supported Commands | Behavior |
| :--- | :--- | :--- |
| `--cwd <dir>` | All commands (except `--version`/`help`) | Run against `<dir>` instead of `process.cwd()`. Non-existent directories fail with `cli.invalid-cwd` (exit `2`). |
| `--repo <alias>` | `check`, `dismiss`, `policy *`, `diff`, `select`, `outline`, `step`, `context`, `index build\|query` | Select a repository alias from `.newview/config.yaml`. For `repository.mode: reviews`, reads guides from the reviews repo and code from the mapped code clone. |
| `--clones <file>` | `hub`, `review`, `check`, `dismiss`, `policy *`, `diff`, `select`, `outline`, `step`, `context`, `index build\|query` | Override the per-user [clones.yaml](../yaml-and-configs/clones-and-local-state.md) path. |
| `--base <ref>` | `hub`, `review`, `check`, `dismiss`, `diff`, `select`, `step`, `context` | Target branch or commit for net-diff comparison (`merge-base(base, head)..head`). Rejects leading `-`. |
| `--head <ref>` | `check`, `dismiss`, `policy inspect\|verify`, `diff`, `select`, `outline`, `step`, `context`, `index build` | Reviewed commit/branch OID or ref. Mutually exclusive with `--draft`. |
| `--draft staged\|worktree` | `check`, `dismiss`, `diff`, `select`, `outline`, `step`, `context` | Local uncommitted comparison against `merge-base(base, HEAD)`. `worktree` includes non-ignored untracked files. Forbidden with `--env ci`. |
| `--policy-ref <ref>` | `check`, `dismiss`, `policy inspect\|verify` | Commit from which approved policy config/locks are loaded. Required in `--env ci` so candidate PRs cannot weaken target rules. |
| `--env local\|ci` | `check` | Select policy severity (`local` default; `ci` enforces target policy and committed revisions). |
| `--trust-filters` | `check`, `dismiss`, `diff`, `select`, `step`, `context` | Opt in to running repository Git `clean` filters when hashing `--draft worktree` files. Disabled by default. |
| `--offline` | Read/check commands | Enforce strictly local Git object and config reads (`GIT_NO_LAZY_FETCH=1`). Default behavior. |
| `--json` | All commands | Emit a single-line UTF-8 JSON envelope (`apiVersion: 1`) to `stdout` and keep human progress off `stdout`. |

---

## 3. Complete Command Reference

### `newview hub [PATH]` & `newview review [PATH] [GUIDE]`
Start, query, stop, or open targets in the hardened `127.0.0.1` [Local Review Hub](local-review-hub.md):
- `--port <1..65535>` (default `47319`, falls back to ephemeral port if busy; `--port 0` picks an ephemeral port)
- `--host 127.0.0.1` (any non-loopback host exits with code `2`)
- `--daemon` — Run detached in the background
- `--no-open` — Start without launching a browser window
- `--trust` — Mark the target repository session-trusted on open (never trusts sibling repos automatically)
- `--editor <scheme>` — Set default IDE scheme (`vscode`, `vscode-insiders`, `cursor`, `antigravity`, `windsurf`, `zed`, `idea`, `copy-only`)
- `--status` (`hub` only) — Inspect running Hub PID, port, and health
- `--stop` (`hub` only) — Gracefully shut down the running Hub via `POST /api/shutdown`
- `--cache-root <dir>` — Override OS cache root for walkthrough/index storage

### `newview init`
Bootstrap Newview files and/or Agent Skills in a repository:
- `--project <id>` / `--alias <alias>` — Override derived project/repository identifiers
- `--guides-dir <path>` — Custom guides directory (default `.newview/reviews`)
- `--mode code|reviews` — Repository storage mode (default `code`)
- `--with-lock` / `--lock-name <name>` — Materialize and pin an initial `.newview/locks/<name>.yaml` snapshot
- `--with-skills` — Install self-contained `newview-author` & `newview-review` skills alongside config bootstrap
- `--skills-only` — Install or refresh **only** skill directories without creating or modifying `.newview/config.yaml` or `.gitattributes` (works whether or not `.newview/config.yaml` already exists)
- `--skills-target agents|claude|both` — Choose `.agents/skills/`, `.claude/skills/`, or `both` (default `agents`)
- `--no-gitattributes` — Skip adding `*.newview.yaml linguist-generated=true` to `.gitattributes`
- `--force` — Overwrite existing files within the selected scope (with `--skills-only --force`, overwrites **only** skill files)

### `newview check [GUIDE]`
Validate YAML 1.2 Core source profile, Draft 2020-12 schema, dual-pass secret scanning (`secret.detected`), graph reachability, fragment verification, policy rules/signals, and 100% eligible line & file-event coverage:
- `--merge-queue <manifest.json>` — Verify a combined merge-queue tree against a participant manifest ([merge-queue.schema.json](../../spec/v1/protocol/merge-queue.schema.json))

```sh
# Local pre-commit draft check
newview check --base main --draft worktree --json

# Authoritative offline CI check
newview check --env ci --base "$BASE_SHA" --head "$HEAD_SHA" --policy-ref "$POLICY_SHA" --offline --json
```

### `newview diff`
Compute Newview's deterministic zero-context Histogram diff with exact 1-based changed line intervals and whole-file modes/OIDs:

```sh
newview diff --base main --draft worktree --json
```

### `newview select`
Compute a verified `refs.<id>` entry with full Git blob OIDs, inclusive `1`-based `[first, last]` lines, and `lines-v1` neighbor/boundary anchors:
- `--path <repo-relative-path>` (required)
- `--side before|after` (required)
- `--lines <first:last>` (required, `1`-based inclusive, e.g. `12:28` or `5:5`)
- `--role change|context` — `change` (default, earns diff coverage) or `context` (unchanged caller/surrounding code)
- `--symbol <name>` & `--symbol-kind <kind>` — Record enclosing symbol `{ kind, name }` (e.g. `--symbol build --symbol-kind function`)
- `--file-scope` — Explicitly set `symbol: null` (file-level selection; mutually exclusive with `--symbol`)

```sh
newview select \
  --base main --draft worktree \
  --path src/orders.ts --side after --lines 42:58 \
  --symbol validateOrder --symbol-kind function \
  --role change --json
```

### `newview dismiss <GUIDE>`
Compute (read-only default) or atomically write (`--write`) a `dismissal-v1` signal dismissal or `exclusion-v1` manual exclusion after secret scanning and target-policy dismissibility checks:
- `--kind signal|exclusion` (default `signal`)
- `--rule <id>` — Signal detector ID or manual exclusion rule ID
- `--ref <refId>` — Local reference ID in `GUIDE`
- `--reason <text>` — Human-readable justification
- `--id <id>` — Optional explicit record ID
- `--write` — Patch `GUIDE` on disk while preserving YAML comments and formatting

### `newview policy inspect`, `policy verify` & `policy lock`
- `newview policy inspect [--policy-ref REF] [--json]` — Print assembled effective policy and JSON Pointer `origins`.
- `newview policy verify [--head REF] [--policy-ref REF] [--json]` — Verify `.newview/config.yaml`, `repository.policyLock` Git blob SHA, and lock provenance offline.
- `newview policy lock --out .newview/locks/v1.yaml [--pin] [--json]` — Materialize an immutable lock file and optionally `--pin` its Git blob OID in `.newview/config.yaml`.

### `newview outline`, `step` & `context`
- `newview outline <GUIDE> [--draft worktree] [--json]` — Inspect flows, ordered steps, and cross-repo links.
- `newview step <GUIDE> --step <id> [--base REF] [--head REF | --draft worktree] [--json]` — Resolve prose, code snippets, and test evidence for a single step.
- `newview context <GUIDE> --step <id> [--format yaml|toon] [--json]` — Build secret-redacted AI context and return `o200k_base` token counts for both `YAML` and `TOON` (plus exact payload text when `--format` is specified).

### `newview index build`, `index query` & `index prune`
Manage and search the local [MiniSearch History Index](multi-repo-and-history-index.md#3-offline-history-index-newview-index--blame-correlation):
- `newview index build [--repo ALIAS] [--head REF] [--cache-root DIR] [--json]`
- `newview index query [--repo ALIAS] [--at REF] (--path PATH [--line N] | --symbol NAME [--path PATH] | --text WORDS | --tag TAG | --guide ID [--step ID | --decision ID]) [--json]`
- `newview index prune [--keep N] [--cache-root DIR] [--json]`

---

## 4. Exit Codes & JSON Result Envelope

Every command returns deterministic exit codes and (with `--json`) a single JSON line conforming to `spec/v1/protocol/result.schema.json`:

| Exit Code | `status` | Meaning |
| :---: | :--- | :--- |
| `0` | `ok` | All checks passed at configured severity (non-blocking warnings may appear in `diagnostics`). |
| `0` | `partial` | Local scope verified cleanly; an external sibling repository or catalog was inaccessible offline (`repo.unavailable`). |
| `1` | `failed` | Verified blocking violation: schema/YAML error, `secret.detected`, policy lock mismatch, or pending CI coverage. |
| `2` | `input-error` | Invalid CLI flags, missing `--cwd`, unsupported future `schemaVersion`, or missing primary comparison commits. |
| `3` | `internal-error` | Unexpected host or I/O failure. |

---

## 5. GitHub Actions PR & Merge Queue Gate

A hardened CI gate runs **two separate checkouts** so an untrusted fork PR can never modify the checker or execute code during `guide-check` (see [.github/workflows/ci.yml](../../.github/workflows/ci.yml)):

1. **Checkout `trusted-checker` at the target base branch** (`github.base_ref` or `merge_group.base_ref`) with `persist-credentials: false`, and build or install `@newview/cli` there.
2. **Checkout `repo-data` as pure Git data** (`fetch-depth: 0`, `persist-credentials: false`)—**never** run `npm ci`, lifecycle hooks, or build scripts inside `repo-data`.
3. **Pin `POLICY_SHA`** to `refs/remotes/origin/<target-branch>^{commit}` at job start and always verify `.newview/config.yaml` + `.newview/locks/*.yaml` (`newview policy verify`).
4. **Verify PRs & Merge Groups:**
   - **Optional guides mode (Newview's default):** Run `newview check --env ci` whenever the PR/merge-group diff adds or modifies `.newview/reviews/*.newview.yaml`.
   - **Strict required-guide mode:** Run `newview check --env ci` unconditionally on every `pull_request` and `merge_group` (using `scripts/discover-merge-queue.mjs` to build the authoritative participant manifest for `merge_group`).

---

## 6. Attested Releases & npm OIDC Trusted Publishing

[.github/workflows/release.yml](../../.github/workflows/release.yml) separates untrusted build execution from privileged publishing (`R002`–`R008`):

1. **`build` job (`contents: read`):** Verifies `v<version>` tag ancestry on `origin/main`, runs `harness:check`, `build`, `typecheck`, `notices`, `test:only`, `npm pack -w @newview/cli`, and `verify-hub-bundle.mjs --smoke-worker --smoke-hub`, then uploads the tarball and `.sha256` digest.
2. **`attest-publish` job (`environment: release`, `contents: write`, `id-token: write`, `attestations: write`):**
   - Sparse-checks out **only** `scripts/verify-hub-bundle.mjs` (zero `package.json` or repo lifecycle scripts).
   - Re-verifies the tarball SHA-256 and static bundle structure in pure Node.
   - Mints SLSA build provenance via `actions/attest-build-provenance` and creates/reconciles the GitHub Release idempotently.
   - Ensures `npm >= 11.5.1` in `$RUNNER_TEMP` with `--ignore-scripts` and publishes via **npm OIDC Trusted Publishing** (`npm publish "$TGZ_ABS_PATH" --access public --provenance`) with **zero** long-lived `NPM_TOKEN` secrets.
