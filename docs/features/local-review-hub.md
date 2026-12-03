# Local Review Hub

The **Local Review Hub** (`newview hub` / `newview review`) is Newview's standalone, IDE-independent review application built directly into `@newview/cli` and installable in any desktop browser as a Progressive Web App (PWA).

- **Normative contract:** [spec/v1/HUB.md](../../spec/v1/HUB.md)
- **CLI invocation flags:** [CLI & GitHub CI Gate](cli-and-ci-gate.md)

---

## Launching & Managing the Hub

```sh
# Open the current repository (or restore your active Project Space when run outside a repo)
newview hub

# Open a specific repository and jump straight to a walkthrough guide
newview review ./my-repo .newview/reviews/auth-flow.newview.yaml

# Run detached in the background, check status, or stop cleanly
newview hub --daemon
newview hub --status --json
newview hub --stop
```

Only one Hub instance runs per user runtime directory (`hub.json` + `hub.lock` with HMAC stale-PID recovery). Calling `newview review` while the Hub is already running opens the target repository or guide inside the existing server via `POST /api/open` instead of spawning duplicate processes.

---

## 1. Project Spaces & Persistent Workspace State

Repositories are organized into isolated **Project Spaces** stored in a per-user `0o600` [hub-workspace.json](../yaml-and-configs/clones-and-local-state.md#1-hub-workspacejson-project-spaces--session-state) (`version: 2`, automatically migrating v1 state with a one-time `hub-workspace.v1.bak.json` backup):

- **Space Switcher & Manage Popover:** Switch spaces from the top bar, add repositories via the pure-FS Local Folder Browser (featuring a **Show hidden folders** toggle while always hiding sensitive `.ssh`, `.aws`, `.gnupg`, `.kube`, `.azure`, and `.git` metadata directories—preserving `*.git` bare repositories), rename spaces, remove active repositories, or delete spaces.
- **Multi-Repository Spaces:** When a space groups multiple repositories (for example `web`, `api`, and `worker` sharing a `project.id`), compact repository filter pills appear at the top of the left sidebar.
- **Exact Reading Continuity:** Switching spaces or restarting `newview hub` restores your active guide, reading mode, `stepId`, stage (`walkthrough`, `map`, or `workbench`), map/intro tab, and `.nv-hub-stage` scroll position.

---

## 2. Chronological Guide Triage & Searchable Sidebar

The left sidebar (`b` to collapse/expand without losing filter or scroll state) organizes guides automatically:

- **Active branch (`N`):** Pins guides modified or added on your current checked-out branch at the top (`isNew` badge) so active work is always one click away.
- **History (`M`):** Lists merged and historical guides newest-first using asynchronous Profile A `git log -z` commit timestamps, alongside cached YAML test-evidence count badges and full hover tooltips.
- **Instant Sidebar Filter:** Filters guides and walkthrough steps in real time, resets automatically when switching Project Spaces, and stays out of the way on 0-guide repositories.
- **Collapsible Flows:** Expand or collapse multi-flow walkthrough outlines per guide.

---

## 3. Diff Modes, Syntax Themes & Reading Ergonomics

Every walkthrough step renders Git-verified blocks via `@pierre/diffs` with progressive 2-phase loading (Phase 1 renders the intro and entry step immediately; Phase 2 streams full coverage, signals, and changed-file counts in the background):

### Diff View Modes (`v` to cycle)
| Mode | When to Use |
| :--- | :--- |
| **`Split`** | Side-by-side before/after comparison for replacements and refactors. |
| **`Unified`** | Stacked inline diff (automatic default for newly added files). |
| **`Since last review`** | Incremental delta between the revision you previously marked viewed in this session and a new push on the branch. |
| **`Code only`** | Clean, distraction-free reading view (`<PatchDiff>` pure context with simple hunk separators; `role: context` refs default to one-sided code display). |

### `⚙ Settings` Popover
Right-anchored in the Hub header (`role="dialog"`):
- **Diff syntax theme:** Toggle between **`Pierre`** (`pierre-dark` / `pierre-light`, default) and **`GitHub`** (`github-dark` / `github-light`) syntax palettes across ~35 bundled languages plus automatic plain-text fallback.
- **Application color theme:** `System`, `Dark`, or `Light` semantic `--nv-*` tokens.
- **Reading layout:** `Wide mode` (`w`), `Default diff layout` (`Split` / `Unified`), and `Wrap long lines`.
- **Editor handoff:** Choose your **Open in IDE** target (`VS Code`, `VS Code Insiders`, `Cursor`, `Antigravity`, `Windsurf`, `Zed`, `IntelliJ IDEA`, or `Copy path only`).
- **Maintenance:** **Clear cache** (purges both in-memory host/worker caches and `walkthrough/v1` disk entries) and **Keyboard shortcuts** (`?`).

### Step & File Ergonomics
- **Collapsible diff cards & Sticky Step File TOC:** Steps with `≥ 4` blocks show a sticky table of contents to jump between cards or collapse reviewed blocks.
- **Sanitized Markdown Preview:** Markdown `.md` blocks offer a toggleable rich preview rendered by a zero-dependency O(n) AST-to-React component (zero `dangerouslySetInnerHTML`, zero remote images, Unicode Bidi stripping + warning badge, and inert link chips with **Copy URL**).
- **Full-File Diff Modal (`Full diff`):** Opens the entire file built from `-U0` hunks without collapsing or truncating files larger than 400 lines, scrolling directly to the selected lines inside the Shadow DOM.
- **Jumpable `[YAML L123]` Source Drawer (`y`):** Click any diagnostic or `[YAML L123]` badge to open the secret-redacted YAML drawer with >5,000-line windowing, **Copy**, and **Open in IDE**.

---

## 4. Interactive Walkthrough & Architecture Maps (`m`)

- **Walkthrough Map:** Visualizes every flow, linear step, `branch` fork (`⑂`), labeled `when` condition, shared join, and terminal `outcome` using React Flow and Dagre. Visited steps and explored branch arms highlight live as you read.
- **Fork Return Bar:** After following one arm of a `branch` or detouring into `relatedFlows`, a persistent **`⑂ Back to fork: <title> (X/Y)`** bar lets you jump straight back to explore the remaining branch choices.
- **Architecture Map:** Renders component nodes and directed cross-repository edges declared in `architecture`, clicking straight through to the owning `{repo, guide, step, ref}`.

---

## 5. Changed Files Browser (`f`)

Inspect the complete net PR diff at any moment—independently of what the author included in the guide:

- **`Tree` vs. `Flat` Layout:** Defaults to a compact directory `Tree` (collapsing single-child folder chains) with one-click switching to `Flat` path order and virtualized collapsed rows (`content-visibility: auto`).
- **Filters & Batch Expansion:** Filter by path substring, repository alias, or change status; toggle **Show guide files** (off by default); **Copy path**; or click **Expand first 10** for concurrency-bounded inline diff loading.
- **Step Cross-References:** Every file displays badges linking directly to the walkthrough steps that explain its lines—or flags unexplained ranges.

---

## 6. Signals, Classifications & Unexplained Changes

Newview surfaces every fact evaluated by `newview check` directly in the Hub:

- **Signals & *Does not apply*:** Displays active policy detector matches (`signals`), confirmed findings, and deduplicated fingerprinted dismissals (`signalDismissals`). In Trusted repositories, policy-permitted signals can be dismissed interactively with a recorded reason.
- **Classifications Drawer:** Lists lines and snapshots marked as `test`, `test-setup`, `comment`, or `test-generated` along with their rule or author origin.
- **Unexplained Panel:** Separates pending changed code lines from all 9 whole-file events (`rename`, `mode`, `binary`, `empty`, `symlink`, `submodule`, `typechange`, `content` for >12 MiB text files, and safe `non-utf8` notices), offering interactive **Explain** actions in Trusted mode.

---

## 7. Local Testing Workbench & `Test locally`

- **`Test locally` (`tryLocally`):** Displays the guide's selected [setup recipe](../yaml-and-configs/local-setup-and-workbench.md) groups, prerequisites, working directories, and **Changed in this PR** warnings before executing services and readiness probes with live secret-redacted streaming logs.
- **Local Workbench ([`.newview/workbench.yaml`](../yaml-and-configs/local-setup-and-workbench.md#2-local-workbench-newviewworkbenchyaml)):** Available inside **Test locally** and as a standalone stage on 0-guide repositories. Supports confined `artifact-file` and `enum` dropdowns (passed strictly via `NEWVIEW_ACTION_PARAM_*` env vars), branch/dirty-file risk pills with SHA-256 TOCTOU checks, live streaming logs + **Stop**, and controlled **same-port Hub self-restart** (rotating Bearer tokens seamlessly across open tabs via `POST /api/auth/resume`).

---

## 8. Unified `Ctrl+K` Command Palette & Keyboard Shortcuts

Press `Ctrl+K` (`Cmd+K` on macOS) from anywhere in the Hub:
- **Quick Jump (`Ctrl+K`):** Jump to any guide, flow, step, changed file, stage, or Hub action.
- **Decisions & History (`Ctrl+Shift+K`):** Run instant worker-backed `MiniSearch` queries across your active Project Space (or toggle **All spaces**), build/refresh the local history index, and open historical walkthroughs directly at the matching `stepId`.

| Shortcut | Action |
| :--- | :--- |
| `Ctrl+K` / `Cmd+K` | Open Command Palette (**Quick Jump**) |
| `Ctrl+Shift+K` / `Cmd+Shift+K` | Open Command Palette (**Decisions & History**) |
| `j` / `k` | Next step / Previous step |
| `]` / `[` | Next guide / Previous guide (international `AltGraph`-safe) |
| `v` | Cycle diff view mode (`Split` → `Unified` → `Code only`) |
| `b` | Toggle left sidebar collapse |
| `w` | Toggle wide reading layout |
| `m` | Toggle Walkthrough / Architecture Map stage |
| `f` | Toggle Changed Files browser |
| `y` | Toggle YAML Source drawer |
| `?` | Open Keyboard Shortcuts reference |
| `Escape` | Close active modal, popover, or drawer |

---

## 9. Daemon Mode, Desktop PWA & Open in IDE

- **Desktop PWA & `Lock`:** Install the Hub from Chrome, Edge, or Brave as a standalone desktop window. Sessions are scoped strictly to `http://127.0.0.1:<port>`. Clicking **Lock** in the header calls `POST /api/auth/logout`, revoking the Bearer token and closing active SSE streams across all tabs.
- **Background Daemon (`newview hub --daemon`):** Keeps your localhost Hub running across terminal closures so installed PWA windows and `newview review` commands connect instantaneously.
- **Allowlisted `Open in IDE` Deep-Links:** Verifies repository path confinement, preserves Windows drive letters and `%` encoding, and opens files via a hidden anchor so active SSE connections are never interrupted.
