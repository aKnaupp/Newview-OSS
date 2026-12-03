# Private Clones & Local State Files

Newview strictly separates **shared, version-controlled repository contracts** (which use portable aliases like `web` and `api`) from **machine-local paths and session state** (which live in per-user OS directories with `0o600` permissions and **never** enter Git).

---

## 1. `clones.yaml` (Private Clone Directory Map)

`clones.yaml` (schema [`spec/v1/clones.schema.json`](../../spec/v1/clones.schema.json), `$id: urn:newview:schema:v1:clones`) maps repository aliases declared in [`.newview/config.yaml`](repository-config.md) to literal absolute directories on your workstation ([spec/v1/CONFIGURATION.md](../../spec/v1/CONFIGURATION.md#private-directory-mappings)).

### Default Per-OS Locations

| Operating System | Default Path |
| :--- | :--- |
| **Windows** | `%APPDATA%\Newview\clones.yaml` |
| **macOS** | `~/Library/Application Support/Newview/clones.yaml` |
| **Linux** | `$XDG_CONFIG_HOME/newview/clones.yaml` *(fallback: `~/.config/newview/clones.yaml` when unset, empty, or relative)* |

You can override this location on any CLI or Hub invocation with `--clones <path/to/clones.yaml>`.

### Precedence & Format

For a repository with `(project.id = "reporting", alias = "api")`, Newview resolves in order:
1. **Project-scoped override:** `projects.reporting.clones.api`
2. **Global default:** `clones.api`

```yaml
schemaVersion: 1
clones:
  api: /home/ana/work/api
  web: /home/ana/work/web
  worker: /home/ana/work/worker
projects:
  reporting:
    clones:
      api: /mnt/ssd/reporting-api    # Overrides `clones.api` only for `project.id: reporting`
```

On Windows, use native drive-rooted or UNC absolute paths (for example `C:\work\reporting\api` or `\\server\share\api`—see [`spec/v1/examples/clones.yaml`](../../spec/v1/examples/clones.yaml)). When you click **Choose existing clone** or **Clone repository** inside `newview hub`, Newview updates `projects.<id>.clones.<alias>` automatically.

---

## Local Runtime, Workspace & Cache Files

All files below are managed automatically by `newview`, reject symlinks (`lstatSync`), write atomically with `0o600` permissions (plus Windows `EPERM`/`EBUSY` retry backoff), and can be safely deleted when `newview hub` is stopped without losing any committed walkthroughs.

### 1. `hub-workspace.json` (Project Spaces & Session State)
- **Location:** `%LOCALAPPDATA%\Newview\hub-workspace.json` on Windows, `~/Library/Application Support/Newview/hub-workspace.json` on macOS, and `$XDG_CONFIG_HOME/newview/hub-workspace.json` *(fallback `~/.config/newview/hub-workspace.json`)* on Linux (overridable via `NEWVIEW_HUB_STATE_DIR`).
- **Contents (`version: 2`):**
  - Isolated **Project Spaces** (`id`, `name`, optional `projectId`, `repoPaths`, `activeRepoPath`) and recent repositories.
  - Per-space/per-repo reading continuity: last opened guide, view `mode`, active `stepId`, `stage` (`walkthrough` / `map` / `workbench`), `mapTab`, `introTab`, and stage scroll position.
  - UI preferences (`theme`, `diffTheme` `pierre`/`github`, `wideMode`, `defaultDiffLayout`, `wrapLines`, allowlisted `editor` scheme, `developerMode`, and last folder-browser directory).
  - **Opt-in persisted repository trust:** Stored **only** when the user explicitly checks *Remember trust across Hub restarts*, bound cryptographically to `(canonicalPath, commonGitDir, rootCommitOid)` and revoked immediately when switching back to Read-only, removing the repo, or deleting the space.
- **Migration backup:** Upgrading from a v1 workspace writes a one-time `hub-workspace.v1.bak.json` backup alongside `hub-workspace.json`.

### 2. `checkout-journal.json` (Crash-Safe Recovery Journal)
- **Location:** `%LOCALAPPDATA%\Newview\recovery\checkout-journal.json` on Windows, `~/Library/Application Support/Newview/recovery/checkout-journal.json` on macOS, and `$XDG_STATE_HOME/newview/recovery/checkout-journal.json` *(fallback `~/.local/state/newview/recovery/checkout-journal.json`)* on Linux (`0o700` dir, `0o600` file).
- **Purpose:** Written by `CheckoutManager` **before** `Switch to review branches` mutates any working tree. Records each participating repository's original branch name (or detached commit OID), `HEAD`, and created stash OIDs. Deleted automatically once `Finish review` / `Restore previous environment` restores every checkout cleanly.

### 3. `hub.json`, `hub.lock` & `hub-restart-handoff.json`
- **Location:** `%LOCALAPPDATA%\Newview\Run` on Windows, `~/Library/Caches/Newview/run` on macOS, and `$XDG_RUNTIME_DIR/newview` *(fallback `$XDG_CACHE_HOME/newview/run` or `~/.cache/newview/run`)* on Linux (overridable via `NEWVIEW_HUB_RUNTIME_DIR`).
- **Purpose:**
  - `hub.lock` + `hub.json`: Coordinates single-instance Hub startup, records `{ version, instanceId, pid, host: "127.0.0.1", port, instanceToken, startedAt, cliVersion }`, and verifies liveness via HMAC (`GET /api/health?nonce=...`, which also returns ephemeral `bootId`) to guard against OS PID reuse. Removed cleanly on `/api/shutdown`.
  - `hub-restart-handoff.json`: Short-lived (`0o600`), atomically consumed SHA-256 token-hash record written only during a user-confirmed same-port Hub self-restart so open browser tabs can rotate to fresh Bearer tokens via `POST /api/auth/resume` without manual re-login.

### 4. OS Cache Directories (`walkthrough/v1` & `index/v3`)
- **Locations:**
  - **Linux:** `$XDG_CACHE_HOME/newview/` *(default `~/.cache/newview/`)*
  - **macOS:** `~/Library/Caches/Newview/`
  - **Windows:** `%LOCALAPPDATA%\Newview\Cache\`
  - *(Overridable via `--cache-root <dir>` or `NEWVIEW_INDEX_CACHE_ROOT`)*
- **Subdirectories:**
  - `walkthrough/v1/`: LRU-bounded (`50` entries / `100 MiB` per partition) SHA-256-verified bundles for committed walkthroughs (cleared via **Clear cache** in Hub `⚙ Settings`).
  - `index/v3/`: Immutable content-addressed `MiniSearch` history generations managed by `newview index build|query|prune`.
