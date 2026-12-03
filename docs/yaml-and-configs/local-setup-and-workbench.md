# Local Setup Recipes & Workbench (`*.setup.yaml` & `.newview/workbench.yaml`)

Newview provides three complementary ways to define local developer commands. Understanding when to use each keeps your repository clean and secure.

---

## Side-by-Side Disambiguation: Which One Should I Use?

| Capability | `config.yaml#repository.commands` | `*.setup.yaml` (Local Setup Recipe) | `.newview/workbench.yaml` (Hub Workbench) |
| :--- | :--- | :--- | :--- |
| **Primary Goal** | Shared dictionary of named commands & long-running services for a repository | Multi-service **DAG with readiness probes** referenced by PR walkthrough `tryLocally` plans | Standalone **one-click contributor actions** in `newview hub` (verify, pack, install, smoke-test) |
| **File Path** | `.newview/config.yaml` | e.g. `.newview/setup/qa-services.setup.yaml` | `.newview/workbench.yaml` |
| **Schema** | Frozen v1 core ([`config.schema.json`](../../spec/v1/config.schema.json)) | Frozen v1 core ([`setup.schema.json`](../../spec/v1/setup.schema.json)) | Hub companion ([`hub/workbench.schema.json`](../../spec/v1/hub/workbench.schema.json), **outside** frozen 6 v1 `DOCUMENT_KINDS`) |
| **Tracked in Git?** | Yes | Yes | Yes |
| **Typed Dropdown Parameters?** | No | No | **Yes** (`artifact-file` & `enum` via `NEWVIEW_ACTION_PARAM_*` env vars) |
| **Multi-Repo Service DAG & Readiness Probes?** | Intra-repo `services.<id>.dependsOn` only | **Yes** (`groups` across repos, `needs`, `ready.log` / `ready.command` / `ready.manual`) | No (runs one standalone repo command at a time with live streaming logs) |
| **Used by Guide `tryLocally`?** | Yes (provides the underlying `run` string for commands/services) | **Yes** (`tryLocally[].setup.template` + `Changed in this PR` diff links) | No |
| **Available on 0-Guide Repos in Hub?** | Yes *(automatic fallback when `.newview/workbench.yaml` is absent!)* | Planned standalone view (Phase 4B) | **Yes** (dedicated **Local workbench** stage) |

---

## 1. Reusable Local Setup Recipes (`*.setup.yaml`)

A setup recipe (schema [`spec/v1/setup.schema.json`](../../spec/v1/setup.schema.json), `$id: urn:newview:schema:v1:setup`) orchestrates environment checks and background services across one or more repositories so reviewers can exercise a PR locally under **Test locally** ([spec/v1/CONFIGURATION.md](../../spec/v1/CONFIGURATION.md#reusable-local-setup-recipes)).

```yaml
schemaVersion: 1
id: qa-services
title: Local API + Web against QA dataset
groups:
  - id: api
    repo: api                        # Alias in .newview/config.yaml
    environment: QA
    requires:                        # Displayed to reviewer; secret values stay in local .env files
      - {file: .env.local, variables: [QA_DATABASE_URL]}
    actions:
      - id: check-env
        command: check-qa-env        # References `repository.commands.check-qa-env` in `api`
      - id: start
        service: api-server          # References `repository.services.api-server` in `api`
        ready:
          manual:
            diagnostic: probe-api
            expected: Health probe reports connected QA dataset.

  - id: web
    repo: web
    environment: QA
    actions:
      - id: start
        service: web-dev
        needs:
          - {group: api, action: start}
        ready:
          log: "Local development server ready"
          timeoutSeconds: 30
```

### Readiness Conditions & Execution Safety
- **`command: <id>`:** Runs a finite command; exit code `0` releases dependent actions.
- **`service: <id>` + `ready.log`:** Streams process output (redacting credentials across chunk boundaries) until the literal string appears or `timeoutSeconds` expires.
- **`service: <id>` + `ready.command`:** Runs a catalog command probe after service startup (`0` = ready).
- **`service: <id>` + `ready.manual` (or omitted `ready`):** Pauses dependents until the reviewer clicks **Confirm ready** (optionally running `diagnostic` first).
- **Confinement & tree termination:** Before every `spawn()`, `@newview/git` verifies `realpathSync` confinement of `cwd`/`workDir`/probes inside the owning checkout, flags **Changed in this PR** edits, and terminates entire process trees on stop, timeout, or Hub exit.

---

## 2. Local Workbench (`.newview/workbench.yaml`)

`.newview/workbench.yaml` (companion schema [`spec/v1/hub/workbench.schema.json`](../../spec/v1/hub/workbench.schema.json), `$id: urn:newview:schema:v1:hub:workbench`) configures the **Local workbench** panel in `newview hub` without touching the six frozen v1 core document schemas.

> **Zero-config fallback:** If `.newview/workbench.yaml` does not exist, `newview hub` automatically surfaces `repository.commands` from `.newview/config.yaml` in the Local workbench!

### Annotated Example (Newview's Own Contributor Workbench)

```yaml
schemaVersion: 1
title: Newview Contributor Workbench
actions:
  - id: verify                       # /^[a-z0-9][a-z0-9._-]{0,63}$/ (max 40 actions)
    label: Run Full Verify
    description: Runs harness checks, workspace builds, TypeScript typechecking, and the full test suite.
    group: Verification
    run: npm run verify

  - id: pack-cli
    label: Build & Pack Local CLI
    description: Builds workspaces, refreshes notices, verifies static invariants, and writes .tgz into .newview-packs/.
    group: Local Packaging
    run: node scripts/pack-local-cli.mjs
    refreshArtifactsAfter: true      # Re-scans artifact-file dropdowns immediately on completion

  - id: install-cli
    label: Install Local CLI
    description: Verifies SHA-256 and static invariants, then installs @newview/cli globally with --ignore-scripts.
    group: Local Packaging
    run: node scripts/install-local-cli.mjs
    allowAutoRestart: true           # Offers optional automatic same-port Hub self-restart after success
    params:
      - id: packageFile              # Passed as env var NEWVIEW_ACTION_PARAM_PACKAGEFILE (+ _SHA256)
        label: Package tarball (.newview-packs)
        kind: artifact-file
        dir: .newview-packs          # Confined non-symlink relative subdir (never `..` or `.git`)
        glob: "newview-cli-*.tgz"    # Single-segment filename glob (up to 50 newest artifacts listed)
        required: true

  - id: verify-bundle
    label: Verify Hub Bundle
    description: Runs static and zero-node_modules smoke verification against the selected .newview-packs tarball.
    group: Local Packaging
    run: node scripts/my-bundle-check.mjs
    params:
      - id: packageFile
        label: Package tarball (.newview-packs)
        kind: artifact-file
        dir: .newview-packs
        glob: "newview-cli-*.tgz"
        required: true
      - id: mode                     # Passed as env var NEWVIEW_ACTION_PARAM_MODE
        label: Verification mode
        kind: enum
        options: ["smoke-all", "static-only"]
        required: true
```

### Workbench Security Rules (`NEWVIEW_ACTION_PARAM_*`)
1. **Never shell-interpolate parameters in `run`:** Commands referencing `$NEWVIEW_ACTION_PARAM_*`, `${NEWVIEW_ACTION_PARAM_*}`, or `%NEWVIEW_ACTION_PARAM_*%` are **rejected** by both `workbenchConfig.ts` and `workbench.schema.json` to prevent command injection. Read `process.env.NEWVIEW_ACTION_PARAM_<UPPER_ID>` directly inside your Node/Python script!
2. **Fail-closed environment allowlist & SHA-256 TOCTOU binding:** `LocalTestRunner` rejects any extra environment variable outside `NEWVIEW_ACTION_PARAM_*`. For `artifact-file` parameters, the Hub hashes the selected file at confirmation time (`NEWVIEW_ACTION_PARAM_<UPPER_ID>_SHA256`) and re-verifies non-symlink confinement and digest continuity right before spawning.
3. **Branch & dirty-worktree risk pills:** Actions whose `run` target or `.newview/workbench.yaml` differs from the base branch (or has uncommitted edits in Trusted mode) display an explicit **Modified on branch / uncommitted** warning pill in the UI and confirmation modal.
