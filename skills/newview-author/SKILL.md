---
name: newview-author
description: Author, refresh, or repair a Git-backed Newview v1 walkthrough (*.newview.yaml) for a pull request or local working-tree change. Use when asked to draft a Newview guide, update stale code selections after edits or rebases, compute verified Git blob ranges and lines-v1 anchors, classify tests/fixtures/snapshots, or pass newview check coverage gates.
license: Apache-2.0
compatibility: Works offline in any local Git checkout. Uses @newview/cli (newview) when installed, with a zero-install Node.js (>=22.14) + Git fallback via bundled scripts/anchor.mjs.
metadata:
  newview-edition: "1"
---

# Author a Newview Walkthrough

Draft or refresh an editable `*.newview.yaml` walkthrough at the end of a feature, bug fix, or review iteration, and verify every selection against Git before handing it back. Read [references/guide-format.md](references/guide-format.md) for the complete v1 YAML contract and worked examples, and [references/git-workflow.md](references/git-workflow.md) for CLI commands and the zero-install [scripts/anchor.mjs](scripts/anchor.mjs) fallback.

## Workflow

1. **Bootstrap & inspect policy and net diff.**
   - Read `.newview/config.yaml` (`repository.alias`, `repository.guidesDir`, `repository.guideNaming`). If the repository is not yet initialized and the user asked to set up Newview, run `newview init` (or `newview init --with-lock --with-skills`; use `newview init --skills-only` to install or refresh agent skills alone).
   - Inspect effective target rules with `newview policy inspect --policy-ref <target> --offline --json`. If this PR edits policy rules, explain those edits in the walkthrough while checking the PR against the existing target rules.
   - Compute the deterministic net diff:
     - **Uncommitted working tree / pre-commit draft:** `newview diff --base <target> --draft worktree --json` (or `--draft staged`).
     - **Committed branch / PR:** `newview diff --base <target> --head HEAD --offline --json`.
     - **Zero-install fallback:** Follow [references/git-workflow.md](references/git-workflow.md) using raw `git merge-base`, `git diff-tree`, and [scripts/anchor.mjs](scripts/anchor.mjs).

2. **Find or create the guide.**
   - Reuse the guide already belonging to this PR or branch (including an untracked draft) under `repository.guidesDir` (default `.newview/reviews/`), preserving `id`, `changeId`, flow IDs, step IDs, author prose, and answered `decisions`.
   - Otherwise create a single `<slug>.newview.yaml` matching `repository.guideNaming`. Re-read the file immediately before editing so concurrent author edits are never overwritten.

3. **Draft along execution flow with verified selections.**
   - Order steps along real execution or data flow from entry point to outcome rather than alphabetically by file path.
   - Prefer interleaved `content` (`{ text: ... }` + `{ ref: <id> }` pairs) so each code slice is preceded by *what* changed, *why* that design was chosen, and *how* control/data flows next.
   - Select focused symbol-level ranges (`symbol: { kind, name }`, or `symbol: null` for top-level file scope) — never invent blob SHAs, line numbers, or `lines-v1` digests by hand:
     ```sh
     # Changed slice (pre-commit worktree draft or committed HEAD):
     newview select --base <target> --draft worktree --path <file> --side after --lines <first>:<last> --symbol <name> --symbol-kind <kind> --role change --json
     newview select --base <target> --head HEAD --path <file> --side before --lines <first>:<last> --symbol <name> --symbol-kind <kind> --role change --json

     # Unchanged caller/callee context (contributes 0 coverage, avoids ref.obsolete):
     newview select --base <target> --head HEAD --path <file> --side after --lines <first>:<last> --symbol <name> --symbol-kind <kind> --role context --json
     ```
   - Link individual test assertions in `evidence` (`kind: test`) + `step.evidence`, and classify test assertions (`test`), fixtures/harnesses (`test-setup`), pure comment edits (`comment`), and snapshots (`test-generated` on a `kind: file` ref) in `classifications`. Note that `classifications[].test` accepts either a single evidence ID (`string`) or a non-empty array of evidence IDs (`string[]`) when multiple test cases share a fixture or snapshot.
   - **Critical `minItems: 1` rule:** Every optional collection (`questions`, `decisions`, `flows`, `evidence`, `classifications`, `signals`, `exclusions`, `scenarios`, `tryLocally`, `reverts`, `tags`, `refs`) enforces `minItems: 1` / `minProperties: 1`. **Omit unused keys completely** — never write `questions: []` or `decisions: []`. (`steps: []` is valid only when 100% of non-guide changes are covered by approved generated-file rules, in which case both `entry` and `flows` must be omitted.)
   - For dismissible policy signals or approved manual exclusions with an explicit rationale, compute and write the JCS fingerprint via `newview dismiss <guide> --kind signal|exclusion --rule <rule-id> --ref <ref-id> --reason "<why>" [--draft worktree] --write --json`.

4. **Capture author rationale & open questions.**
   - Ask one concise question per trade-off or business rule not established by code or commit messages (optionally noting a recommendation).
   - Record confirmed rationale in `decisions`; keep unanswered items in `questions` (and delete the `questions` key once all questions are resolved).

5. **Verify coverage, references, and secrets before handoff.**
   - **Pre-commit draft check:** `newview check <guide> --base <target> --draft worktree --json`
   - **Post-commit CI check:** `newview check --env ci --base <target> --head HEAD --policy-ref <target> --offline --json`
   - Repair any `unexplained` line ranges or file events, `coverage.pending` unpaired old replacement spans, `ref.obsolete` / `ref.stale` selectors, unreachable steps, or `secret.detected` hits, then re-run until `exitCode: 0`.
   - Report the guide path, comparison endpoints, step summary, coverage result, and any open questions without committing or pushing unless asked.
