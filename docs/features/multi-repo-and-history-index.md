# Multi-Repository Walkthroughs & History Index

Real features routinely span a frontend repository, an API service, and an async worker—or get squash-merged and refactored months before someone asks *"Why is this check here?"* Newview handles both multi-repository changes and post-merge historical archaeology completely offline.

- **Normative specifications:** [spec/v1/GUIDE.md](../../spec/v1/GUIDE.md) · [spec/v1/CONFIGURATION.md](../../spec/v1/CONFIGURATION.md) · [spec/v1/INDEX.md](../../spec/v1/INDEX.md)

---

## 1. Cross-Repository Walkthroughs (`flows[].sequence` & `coordination`)

Each participating repository in a multi-repo change carries its own `.newview.yaml` guide explaining its own diff, while **one origin guide** stitches the end-to-end story together:

```mermaid
flowchart LR
  subgraph Origin["api · export-permission (Origin Guide)"]
    SEQ["flows[0].sequence:<br/>1. {repo: web, guide: web-export, flow: submit}<br/>2. {repo: api, guide: export-permission, flow: handle}"]
    COORD["coordination:<br/>origin + participants + dependencies + recommendedMergeOrder"]
    ARCH["architecture:<br/>nodes + cross-repo edges"]
  end

  subgraph Web["web · web-export (Participant Guide)"]
    WS["steps: [toolbar-button, handle-403]"]
  end

  SEQ --> WS
```

### How Repositories Connect Without Sharing Local Paths
1. **Shared Project Catalog (`.newview/config.yaml`):** Registers stable repository aliases (`web`, `api`, `worker`) under a shared `project.id`. Secondary repos can import the catalog via `project.from` (`{ repo | remote, revision, path }`) paired with a local `repository.policyLock` snapshot ([Repository Config](../yaml-and-configs/repository-config.md)).
2. **Private Clone Map (`clones.yaml`):** Each developer maps aliases (`web`, `api`, `worker`) to their own local directories in per-user [clones.yaml](../yaml-and-configs/clones-and-local-state.md#1-clonesyaml-private-clone-directory-map) (or chooses clones interactively in `newview hub`). Machine paths never appear in committed files.
3. **Whole-Flow Composition (`flows[].sequence`):** Because the origin guide links `{ repo: web, guide: web-export, flow: submit }` by **flow ID** rather than hardcoding every web step, the `web` author can add or reorder steps in their PR without breaking the origin guide!
4. **Graceful Offline Degradation:** In isolated CI or when a sibling clone is not present on disk, `newview check` verifies all local selections and emits a non-blocking `repo.unavailable` warning (`status: "partial"`, exit `0`) for the missing sibling while preserving any local blocking errors.
5. **Dedicated Reviews Repository (`repository.mode: reviews`):** Teams or individual reviewers who do not wish to commit `.newview.yaml` files into source repositories can store walkthroughs for any cataloged `repo` inside a separate `mode: reviews` repository.

### Try It Live in 15 Seconds
Run the included 4-repository sandbox generator (`web`, `api`, `worker`, `review-standards`):

```sh
node examples/report-export-demo/setup-demo.mjs ./tmp-demo
newview review ./tmp-demo/web ./tmp-demo/web/.newview/reviews/web-export-ui.newview.yaml --clones ./tmp-demo/clones.yaml
```

---

## 2. Crash-Safe Multi-Repo Checkout & Restore Journal

By default, opening a walkthrough in `newview hub` reads immutable Git blobs under **Profile A** without touching your working trees or switching branches.

When you want to open the reviewed branches in your IDE or run `Test locally` across multiple repositories:

1. **Preflight & Stash Preservation (`Switch to review branches`):**
   - Inspects every participating checkout (including linked worktrees and submodules via `commonGitDir/modules`).
   - Records each repository's original branch or detached commit OID in a per-user `0o600` [checkout-journal.json](../yaml-and-configs/clones-and-local-state.md#2-checkout-journaljson-crash-safe-recovery-journal).
   - Saves staged, unstaged, and untracked changes per repository into dedicated Git stashes, leaving ignored files untouched and aborting safely before any collision.
2. **Safe Restoration (`Finish review` / `Restore previous environment`):**
   - Verifies you did not leave new uncommitted edits on the temporary review branch (prompting you to commit or stash them first so work is never lost).
   - Checks for running `Test locally` services and offers **Stop and restore**.
   - Restores every checkout to its original branch/commit, reapplies saved stashes with index staging intact, and deletes `checkout-journal.json` once clean.
3. **Crash Recovery:** If your machine reboots or the Hub terminates mid-review, the next Hub session detects `checkout-journal.json` and offers one-click **Restore previous environment**.

---

## 3. Offline History Index (`newview index`) & Blame Correlation

Merged `.newview.yaml` files turn your Git history into a searchable architectural memory—answering *"Why does line 42 enforce this check?"* offline, even after squash merges, file renames, and line shifts.

### Building & Querying from the CLI or `Ctrl+Shift+K`
In `newview hub`, press `Ctrl+Shift+K` (**Decisions & History**) and click **Build / Refresh Index**, or run from the terminal:

```sh
# Index committed guides along first-parent integration history
newview index build --json

# 1. Line lookup (combines indexed paths, renames, git blame, and lines-v1 relocation)
newview index query --repo api --at HEAD --path src/export.ts --line 42 --json

# 2. Enclosing symbol lookup
newview index query --repo api --at HEAD --symbol requestExport --json

# 3. Full-text MiniSearch across titles, prose, decisions, symbols & tags
newview index query --text "permission 403" --json

# 4. Exact tag or guide/decision identity lookup
newview index query --tag security --json
newview index query --repo api --guide export-permission --json

# Prune unreferenced old generations (retaining active worktree HEADs + 5 recent)
newview index prune --keep 5 --json
```

### How Line Lookup Survives Squash Merges & Refactors
1. **First-Parent Integration Discovery:** `index build` walks first-parent history on the integration branch to identify the exact commit `S` (`S^1 -> S`) where each `guide.id` landed—handling squash merges, merge commits, and merge-queue batches while detecting shallow-clone boundaries (`history incomplete`).
2. **Blame + `lines-v1` Anchor Verification:** When querying `--path src/export.ts --line 42` at `HEAD`:
   - Newview checks candidate guides touching `src/export.ts` (including Git rename history) and uses `git blame --line-porcelain -L 42,42 <commit> -- <path>` as an accelerator—never trusting blame alone if a formatting commit touched the line later.
   - Each candidate reference is verified deterministically against the `HEAD` blob using Histogram hunk mapping and `lines-v1` content/neighbor/boundary digests ([spec/v1/FRAGMENTS.md](../../spec/v1/FRAGMENTS.md)).
3. **Cross-Repository Follow-Up Edges:** When later PRs evolve a design, Newview joins outgoing edges across mapped repositories at query time and surfaces them directly beside the original step:
   - `decisions[].supersedes` → **Superseded by**
   - `reverts[]` → **Reverted by**
   - `steps[].corrects` → **Later correction**
4. **Atomic, Partitioned Storage (`index/v3`):** Generations are partitioned by `(projectId, storageAlias, commonGitDir)`, scanned for secrets before indexing, `fsync`ed in sibling staging directories, and published atomically with Windows `EPERM`/`EBUSY` retry backoff.
