# Review Evidence, Audit Commands, and Recovery Rules (Self-Contained)

## 1. Evidence Attribution Matrix

| Claim Type | Authoritative Source | How to Report |
| --- | --- | --- |
| **Behavior established by code** | Base and head Git trees, verified raw blob bytes, and exact before/after line ranges | Cite `repo`, revision/side, `path`, and 1-based line range. Note explicitly when a side is `null` (pure addition or deletion). |
| **Author-stated intent or trade-off** | Guide `purpose`, step prose, `decisions`, `branch` outcomes, `signals`/`exclusions` reasons, or `corrects` links | Attribute to the guide and call out any mismatch between the prose claim and the selected Git diff. |
| **Reviewer inference** | Surrounding callers, types, or patterns without an explicit test or recorded `decision` | Label as an inference and state what test case, code path, or author answer would confirm it. |

## 2. CLI-First Read-Only Inspection Commands

Prefer `@newview/cli` (`newview`) when installed — every read command is offline-safe and leaves the checkout, index, and refs untouched:

```sh
# 1. Inspect flows, steps, and effective target policy:
newview outline <guide> --offline --json
newview policy inspect --policy-ref <target-branch> --offline --json

# 2. Verify schema, anchors, reachability, signals, classifications, and net-diff coverage:
newview check [<guide>] --base <target-branch> --head <head-ref> --policy-ref <target-branch> --offline --json

# 3. Inspect net diff, individual steps, and token-redacted step context:
newview diff --base <target-branch> --head <head-ref> --offline --json
newview step <guide> --step <step-id> --base <target-branch> --head <head-ref> --offline --json
newview context <guide> --step <step-id> --format toon --base <target-branch> --head <head-ref> --offline --json

# 4. Query committed history index (when a local index generation exists):
newview index query --repo <alias> --at HEAD --path <repo-rel-path> --line <line> --offline --json
newview index query --symbol <name> --offline --json
newview index query --text "<keywords>" --offline --json
```

### Zero-Install Raw Git Audit Fallback

When `newview` is unavailable, inspect Git objects directly with lazy fetching and optional locks disabled (`GIT_NO_LAZY_FETCH=1 GIT_OPTIONAL_LOCKS=0`):

```sh
git merge-base --all <target-commit> <head-commit>
git --no-replace-objects -c core.quotepath=false -c core.fsmonitor=false diff-tree -r --no-commit-id --raw -z --no-abbrev --no-ext-diff --no-textconv --ignore-submodules=none -M50% -l0 <base-tree> <head-tree> --
git ls-tree -z --full-tree <commit> -- <path>
git cat-file blob <blob-oid>
git diff --no-ext-diff --no-textconv --text --diff-algorithm=histogram --no-indent-heuristic --unified=0 --inter-hunk-context=0 --no-color <before-blob> <after-blob> --
```

For an already-merged PR, compare the merge/squash commit against its target-branch parent rather than reusing a pre-rebase `comparison.base`.

## 3. Self-Contained Coverage, Replacement, and Classification Rules

- **Reachability first:** Only `role: change` refs displayed in steps reachable from `entry` (plus verified `evidence` and permitted `classifications` / `exclusions`) count toward coverage. Unreachable steps, `role: context` refs, architecture-map links, and the PR's own `*.newview.yaml` file earn **0** coverage units.
- **Line units & replacement rules (zero-context histogram diff):**
  - Each eligible pure added line = **1** `after` unit; each eligible pure deleted line = **1** `before` unit.
  - In a replacement hunk, each eligible new line contributes **1** unit to the denominator, and **every** eligible old line in that replacement must also be linked on `before` (or excluded). Changing one constant from `2` to `3` with `before: [1, 1]` and `after: [1, 1]` verifies two sides and covers **1 of 1** changed code lines. If a replacement deletes two guards and adds one new check, linking only one old guard leaves an unpaired old span (`coverage.pending`).
  - If 100% of eligible lines are covered while a stale `ref.obsolete` change ref (zero net diff) remains, report **both** facts — `ref.obsolete` still fails CI.
  - A test-only PR has zero eligible production lines (**N/A · 0 changed code lines**).
- **Author marks & file events:**
  - List lines excluded via `test`, `test-setup`, `comment`, `test-generated`, and `exclusions` separately from implementation coverage, and verify `test-setup` is not hiding production code. If a replacement turns executable code into a comment, `side: after` on `comment` rightly leaves the removed `before` code eligible.
  - Audit the 7 non-line file events separately: `rename`, `mode` (`100644` <-> `100755`), `binary`, `empty`, `symlink` (`120000`), `submodule` (`160000`), and `typechange` (where any regular text side also contributes line units).

## 4. Deterministic Relocation & Missing-Blob Recovery Rules

Resolve `before` and `after` independently when commits were rebased or original blobs are missing:

1. **Exact blob present at path:** Verify the recorded 1-based inclusive `[first, last]` byte lines directly (conclusive even if duplicate text exists elsewhere in the file).
2. **Updated blob or verified 1-to-1 Git rename:** Accept an exact matching line window when unique (or mapped unambiguously through unchanged histogram runs with matching neighbor digests). Multiple matching windows are **ambiguous** — never break ties by line proximity, symbol label, or rename similarity score.
3. **Original blob unavailable locally:**
   - **Whole-file `[1, N]` check:** Slide an `N`-line window over the current file; if exactly one window's raw bytes hash to the recorded Git `blob` OID, report it as recovered via blob ID (multiple matches = **ambiguous**).
   - **Anchor (`lines-v1`) check:** Compute `sha256` of JCS `["newview",1,"lines-v1",windowLines]` across all windows of length `last - first + 1`:
     - `> 1` windows matching `anchor.digest` -> **ambiguous** (even if only one has a matching neighbor or file edge).
     - `1` unique window `[s, e]` matching `anchor.digest` -> verified as **recovered from anchor** if **at least one** witness holds: `before[k]` matches line `s - 1 - k` (`k = 0..2`), `after[k]` matches line `e + 1 + k` (`k = 0..2`), `atStart: true` with `s === 1`, or `atEnd: true` with `e === totalLines`.
     - `0` matching windows or `0` witnesses -> keep the author's prose visible and report the code location as **unverified**.

## 5. Privacy & Security Invariants

- Never execute `tryLocally` commands, external Git diff/clean drivers, or network fetches during a review.
- Redact or omit any detected secret/token values from review summaries, citing only `path` and `line`.
