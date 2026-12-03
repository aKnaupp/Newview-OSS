# Git Selection, Draft Hashing, and Coverage Workflow (Self-Contained)

This reference covers both the primary `@newview/cli` (`newview`) authoring commands and the zero-install raw Git + [anchor.mjs](../scripts/anchor.mjs) fallback so `newview-author` works standalone in any repository. See [guide-format.md](guide-format.md) for YAML field rules.

## 1. Primary Workflow with `@newview/cli`

1. **Initialize repository config or skills (only when requested):**
   ```sh
   newview init --project <project-id> --alias <repo-alias> --with-lock --with-skills
   newview init --skills-only --skills-target both --force
   ```
2. **Inspect effective policy and net diff:**
   ```sh
   newview policy inspect --policy-ref <target-branch> --offline --json
   # Uncommitted working tree (includes unstaged + non-ignored untracked files; use --draft staged for index only):
   newview diff --base <target-branch> --draft worktree --json
   # Committed branch / PR:
   newview diff --base <target-branch> --head HEAD --offline --json
   ```
   Pass `--trust-filters` only in trusted checkouts that require external Git clean filters during draft previews.
3. **Select verified blobs, 1-based inclusive line ranges, symbols, and `lines-v1` anchors:**
   ```sh
   # Changed code slice (--role change is default):
   newview select --base <target-branch> --draft worktree --path src/service.ts --side after --lines 18:34 --symbol handleRequest --symbol-kind function --role change --json
   newview select --base <target-branch> --draft worktree --path src/service.ts --side before --lines 18:25 --symbol handleRequest --symbol-kind function --role change --json

   # Top-level / file-scope slice (emits symbol: null):
   newview select --base <target-branch> --head HEAD --path src/constants.ts --side after --lines 1:5 --file-scope --role change --json

   # Unchanged caller/callee context (role: context):
   newview select --base <target-branch> --head HEAD --path src/router.ts --side after --lines 40:48 --symbol registerRoutes --symbol-kind function --role context --json
   ```
4. **Record fingerprinted signal dismissals or manual exclusions (when justified):**
   ```sh
   newview dismiss .newview/reviews/<guide>.newview.yaml --kind signal --rule <rule-id> --ref <ref-id> --reason "<explicit rationale>" --draft worktree --write --json
   newview dismiss .newview/reviews/<guide>.newview.yaml --kind exclusion --rule <rule-id> --ref <ref-id> --reason "<explicit rationale>" --draft worktree --write --json
   ```
5. **Verify draft and committed state:**
   ```sh
   # Before committing:
   newview check .newview/reviews/<guide>.newview.yaml --base <target-branch> --draft worktree --json
   # After committing code + guide:
   newview check --env ci --base <target-branch> --head HEAD --policy-ref <target-branch> --offline --json
   ```
   Remember to refresh `after` selections from committed `HEAD` if working-tree files were edited after a `--draft worktree` pass.

## 2. Zero-Install Fallback (Raw Git + Bundled `anchor.mjs`)

When `newview` is not installed on `PATH`, compute exact v1 inputs directly from local Git objects (`GIT_NO_LAZY_FETCH=1`, `GIT_OPTIONAL_LOCKS=0`, passing arguments without shell interpolation):

```sh
git rev-parse --verify "HEAD^{commit}"
git merge-base --all <target-commit> <head-commit>
git --no-replace-objects -c core.quotepath=false -c core.fsmonitor=false diff-tree -r --no-commit-id --raw -z --no-abbrev --no-ext-diff --no-textconv --ignore-submodules=none -M50% -l0 <base-tree> <head-tree> --
git ls-tree -z --full-tree <commit> -- <repo-relative-path>
git diff --no-ext-diff --no-textconv --text --diff-algorithm=histogram --no-indent-heuristic --unified=0 --inter-hunk-context=0 --no-color <before-blob> <after-blob> --
```

- **Require a single merge base:** If `git merge-base --all` returns multiple commits, pass the host PR's authoritative base commit or report the ambiguity.
- **Compute `lines-v1` anchors with `anchor.mjs`:**
  ```sh
  node <skill-dir>/scripts/anchor.mjs <full-40-or-64-hex-blob-oid> <first-line> <last-line>
  ```
  `anchor.mjs` validates that the object is a UTF-8 non-NUL text blob within the 16 MiB safety ceiling, preserves UTF-8 BOM on line 1 and exact CRLF/LF terminators, and prints the ready-to-insert JSON `anchor` (`algorithm: "lines-v1"`, `digest`, up to 3 nearest-first `before`/`after` line digests, and `atStart` / `atEnd` flags). Never hash terminal-copied or UI-wrapped text.
- **Uncommitted working-tree draft blobs without touching `.git/objects`:**
  1. Create an empty temporary directory `TMP_OBJECTS` and resolve the repository's real object store (`REAL_OBJECTS="$(git rev-parse --git-path objects)"`).
  2. Set `GIT_OBJECT_DIRECTORY="$TMP_OBJECTS"` and `GIT_ALTERNATE_OBJECT_DIRECTORIES="$REAL_OBJECTS"`.
  3. In trusted checkouts, hash the working-tree file into `TMP_OBJECTS`:
     ```sh
     BLOB_OID="$(GIT_OBJECT_DIRECTORY="$TMP_OBJECTS" GIT_ALTERNATE_OBJECT_DIRECTORIES="$REAL_OBJECTS" git hash-object -w --path=<repo-rel-path> --stdin < <repo-rel-path>)"
     GIT_OBJECT_DIRECTORY="$TMP_OBJECTS" GIT_ALTERNATE_OBJECT_DIRECTORIES="$REAL_OBJECTS" node <skill-dir>/scripts/anchor.mjs "$BLOB_OID" <first-line> <last-line>
     ```
  4. `anchor.mjs` preserves `GIT_OBJECT_DIRECTORY` and `GIT_ALTERNATE_OBJECT_DIRECTORIES` while scrubbing unsafe `GIT_*` overrides, keeping `.git/index` and `.git/objects` clean. Re-compute committed blob OIDs once changes are committed.

## 3. Self-Contained Net-Diff Coverage & File-Event Rules

- **Line identity:** 1-based inclusive line numbers over raw UTF-8 blob bytes without NUL. Empty blobs (`0` bytes) have `0` lines (use `kind: file`, `change: empty`).
- **Eligible units & replacement accounting (zero-context histogram diff):**
  - **Pure addition:** 1 unit per eligible added line on `after` (`before: null`).
  - **Pure deletion:** 1 unit per eligible removed line on `before` (`after: null`).
  - **Replacement hunk (old lines replaced by new lines):** Each eligible new line contributes **1 unit** to the denominator, **and** every eligible old line in that replacement must also be covered by a reachable `role: change` ref's `before` range (or permitted exclusion). Leaving removed lines in a replacement unlinked triggers `coverage.pending` (error in CI) even if all new lines are selected.
  - **1-for-1 example:** Changing `const MAX = 2;` to `const MAX = 3;` with `before: [1, 1]` and `after: [1, 1]` verifies both sides and covers **1 of 1** changed code lines.
- **Zero-coverage items:** The PR's own `*.newview.yaml` guide, `role: context` refs, unreachable steps, and stale/ambiguous selectors contribute **0** coverage units. If a `role: change` ref no longer intersects any net diff, CI reports `ref.obsolete` (remove it or change to `role: context`).
- **Classifications & test-only PRs:** Verified `test`, `test-setup`, `comment`, and `test-generated` marks (permitted unless policy sets `allowAuthorClassifications: false` without a matching path rule) remove those lines from both numerator and denominator while keeping their diffs inspectable. A test-only PR reports **N/A · 0 changed code lines** and still links its test steps/evidence.
- **Seven non-line file events (tracked separately from line %):** `rename`, `mode` (`100644` <-> `100755`), `binary`, `empty`, `symlink` (`120000`), `submodule` (`160000`), and `typechange` (plus `content` for snapshots or >12 MiB text diffs). A renamed file with text edits needs both a `kind: file` (`change: rename`) ref (or path-paired change refs per policy) and `kind: text` refs for its edited lines; a `typechange` with a regular text side needs both the `typechange` file ref and text refs (`null` on the non-text side) for its text lines.
