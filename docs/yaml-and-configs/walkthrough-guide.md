# Walkthrough Guide Reference (`*.newview.yaml`)

A `*.newview.yaml` document (schema [`spec/v1/guide.schema.json`](../../spec/v1/guide.schema.json), `$id: urn:newview:schema:v1:guide`) records the reading order, design rationale, Git code/file selections, branches, test evidence, and local verification plan for a change.

- **Default location:** `.newview/reviews/<name>.newview.yaml` (configurable via `repository.guidesDir` in [`.newview/config.yaml`](repository-config.md)).
- **Normative contracts:** [spec/v1/GUIDE.md](../../spec/v1/GUIDE.md) · [spec/v1/WALKTHROUGHS.md](../../spec/v1/WALKTHROUGHS.md) · [spec/v1/FRAGMENTS.md](../../spec/v1/FRAGMENTS.md)

---

## 1. Minimal 15-Line Example

Only eight top-level keys (`schemaVersion`, `id`, `changeId`, `repo`, `title`, `purpose`, `comparison`, `steps`) plus `entry` (when `steps` is non-empty) and `refs` are needed for a single-step walkthrough:

```yaml
schemaVersion: 1
id: retry-limit
changeId: retry-limit
repo: worker
title: Allow a third delivery attempt
purpose: Give transient webhook failures one extra retry before dead-lettering.
comparison: {base: "7dc87a24f339688f90eb5614df7468892fc600d1"}
entry: retries
steps:
  - {id: retries, title: Raise maxAttempts from 2 to 3, refs: [limit]}
refs:
  limit:
    path: src/retry.ts
    symbol: null
    before: {blob: "11cef03b6f6c86b054b11930d05a06974d43edeb", lines: [1, 1]}
    after: {blob: "3d6b78a59289ff1ef94a5b6b753a02bc41fb0f34", lines: [1, 1]}
```

---

## 2. Complete Annotated Guide (All Major Sections)

```yaml
schemaVersion: 1
id: export-permission
changeId: export-permission          # Shared across coordinated multi-repo PRs
repo: api                            # Alias from .newview/config.yaml
title: Enforce export permission before queueing reports
purpose: Reject unauthorized report exports synchronously with HTTP 403.
comparison:
  base: "8b24567040ef59acb461183f3fa8388139a15d59"
  # head: "<commit-oid>"             # Omit on in-repo PR guides; set only in dedicated reviews repos
pullRequest:
  number: 42
tags: [permissions, exports]
entry: {repo: web, guide: web-export-permission, flow: submit-export} # First step ID, or first flowLink when flows[0] uses sequence

flows:
  - id: request
    title: End-to-end export request
    sequence:                        # Cross-repo composition of whole flows
      - {repo: web, guide: web-export-permission, flow: submit-export}
      - {repo: api, guide: export-permission, flow: handle-export}
  - id: handle-export
    title: API authorization & job queue
    steps: [authorize, enqueue]

steps:
  - id: authorize
    title: Guard requestExport with user.canExport
    section: permissions
    tags: [authz]
    content:                         # Interleave prose and code blocks (or use body + refs)
      - {text: Check export permission before allocating a report job ID.}
      - {ref: guard}
      - {text: Callers still pass the same ExportRequest shape.}
      - {ref: caller-ctx}
    branch:                          # Explicit code fork anchored to a displayed text ref
      at: guard
      choices:
        - {id: denied, when: "!user.canExport", outcome: "Returns HTTP 403 without queueing."}
        - {id: allowed, when: "user.canExport", to: enqueue}
    evidence: [denied-403-test]
    testNote: Verifies both status 403 and zero enqueued background jobs.
    relatedFlows:
      - {repo: worker, guide: worker-export-job, flow: run-export}
    # corrects: {repo: api, guide: old-export, step: legacy-auth}

  - id: enqueue
    title: Enqueue authorized export job
    body: Authorized callers proceed to the existing queue call.
    refs: [queue-call, chmod-runner]
    outcome: Job queued and HTTP 202 returned.

refs:
  guard:                             # Default kind: text, role: change
    path: src/export.ts
    symbol: {kind: function, name: requestExport}
    before: null                     # Pure addition on the after side
    after:
      blob: "9d2c8d30431887324f799e086a2f82d88f865d8f"
      lines: [2, 4]
      anchor:
        algorithm: lines-v1
        digest: "sha256:6b86b273ff34fce19d6b804eff5a3f5747ada4eaa22f1d49c01e52ddb7875b4b"
        before: ["sha256:d4735e3a265e16eee03f59718b9b5d03019c07d8b6c51f90da3a666eec13ab35"]
        after: ["sha256:4e07408562bedb8b60ce05c1decfe3ad16b72230967de01f640b7e4729b49fce"]

  caller-ctx:                        # Unchanged context block (earns 0 diff coverage)
    role: context
    path: src/routes.ts
    symbol: {kind: function, name: registerRoutes}
    before: {blob: "1111111111111111111111111111111111111111", lines: [10, 14]}
    after: {blob: "1111111111111111111111111111111111111111", lines: [10, 14]}

  queue-call:
    path: src/export.ts
    symbol: {kind: function, name: requestExport}
    before: {blob: "2222222222222222222222222222222222222222", lines: [2, 2]}
    after: {blob: "9d2c8d30431887324f799e086a2f82d88f865d8f", lines: [5, 5]}

  chmod-runner:                      # Whole-file event ref (rename|mode|binary|empty|symlink|submodule|typechange|content)
    kind: file
    change: mode
    before: {path: scripts/test-permissions, mode: "100644", object: "3333333333333333333333333333333333333333"}
    after: {path: scripts/test-permissions, mode: "100755", object: "3333333333333333333333333333333333333333"}

  test-case-ref:
    path: test/export.test.ts
    symbol: null
    before: null
    after: {blob: "4444444444444444444444444444444444444444", lines: [1, 18]}

  snap-ref:
    kind: file
    change: content
    before: null
    after: {path: test/__snapshots__/export.snap, mode: "100644", object: "5555555555555555555555555555555555555555"}

evidence:
  - id: denied-403-test
    kind: test                       # code | test | fixture | result | <reverse-dns>
    label: Rejects viewer without canExport
    ref: test-case-ref
    description: Asserts HTTP 403 and an empty export queue.

classifications:
  - {kind: test, ref: test-case-ref, test: denied-403-test}
  - {kind: test-generated, ref: snap-ref, test: [denied-403-test]} # test accepts string or string[]

scenarios:
  - id: access-denied
    title: Viewer without export permission receives HTTP 403
    tags: [access-denied]
    entryStep: authorize
    entryFlow: handle-export
    choices: [{step: authorize, choice: denied}]
    expected: HTTP 403 with zero jobs enqueued.
    evidence: [denied-403-test]

signals:
  - id: auth-signal-1
    rule: permission-change
    ref: guard
    status: confirmed                # detected | confirmed | dismissed (dismissed requires reason + fingerprint)

# exclusions:                        # Computed via `newview dismiss --kind exclusion`
#   - {ref: legacy-shim, rule: manual-legacy, reason: "Temporary v0 adapter", fingerprint: "sha256:..."}

tryLocally:
  - id: verify-403
    scenario: access-denied
    prerequisites: ["Ensure QA_DATABASE_URL is set in .env.local (never commit its value)."]
    setup:
      template: {repo: api, path: .newview/setup/qa-services.setup.yaml}
      select: [api, {group: web, actions: [start]}]
    actions:
      - {instruction: "Sign in as a viewer and click Export CSV."}
    expected: Toolbar shows a permission error banner and API returns 403.

coordination:
  origin: {repo: api, guide: export-permission}
  participants:
    - {repo: web, guide: web-export-permission}
  dependencies:
    - {participant: {repo: web, guide: web-export-permission}, dependsOn: {repo: api, guide: export-permission}, reason: "Web handles API 403 payload"}
  recommendedMergeOrder:
    - {repo: api, guide: export-permission}
    - {repo: web, guide: web-export-permission}

architecture:
  nodes:
    - {id: toolbar, label: Web Export Toolbar, target: {repo: web, guide: web-export-permission, step: export, ref: submit}}
    - {id: permission, label: API Permission Guard, target: {repo: api, guide: export-permission, step: authorize, ref: guard}}
  edges:
    - {from: toolbar, to: permission, label: "POST /exports"}

decisions:
  - id: sync-403
    title: Reject unauthorized exports synchronously in HTTP handler
    reason: Avoids leaking job IDs or consuming worker capacity for unauthorized callers.
    # supersedes: {repo: api, guide: async-exports, decision: worker-auth-check}

# reverts:
#   - {repo: api, guide: broken-batch-export, reason: "Caused duplicate webhook retries"}

provenance:
  draftedBy: {kind: agent, name: newview-author}
  author: "@alice"
```

---

## 3. Field-by-Field Quick Reference

| Section | Key Rules |
| :--- | :--- |
| **`steps[]`: `body` + `refs` vs. `content`** | Use `body` + `refs: [r1, r2]` when one introduction explains the blocks. Use `content: [{text: "..."}, {ref: r1}, {text: "..."}, {ref: r2}]` to interleave prose between code blocks. **Never set both `refs` and `content` on the same step.** |
| **`refs.<id>` (`kind: text`)** | Defaults to `kind: text`, `role: change`. Both `before` and `after` keys are **required** (`null` when added/deleted, never both `null`). Every present side must have an effective `path` and `symbol` (`{kind, name}` or explicit `null` for file scope). Compute blobs, `1`-based inclusive `[first, last]` lines, and `lines-v1` `anchor` with `newview select`. |
| **`refs.<id>` (`kind: file`)** | Requires `change` (`rename`, `mode`, `binary`, `empty`, `symlink`, `submodule`, `typechange`, or `content`). Present sides carry `{path, mode, object}` (no `lines`). |
| **`steps[].branch`** | `branch.at` must name a text ref displayed by that step. Every choice needs `id`, `when`, and either `to` (next step) or `outcome` (terminal explanation). Joins between branch arms or into flow boundaries must be explicit (`next`, `to`, or `outcome`). A step may set **at most one** of `next`, `outcome`, and `branch`. |
| **`classifications[]`** | Marks `test`, `test-setup`, `comment` (text refs), or `test-generated` (`kind: file` ref) to exclude non-production lines from the implementation coverage denominator under default policy. Optional `test` accepts a single evidence ID (`"t1"`) or non-empty list (`["t1", "t2"]`). |
| **`signals[]` & `exclusions[]`** | When `status: dismissed` or adding an `exclusions[]` entry, compute the exact `sha256:` fingerprint with `newview dismiss <guide> --rule <id> --ref <ref> --reason "..." --write` rather than hand-typing digests. |
| **`decisions[]`, `reverts[]`, `corrects`** | Indexed by `newview index build` so future readers see **Superseded by**, **Reverted by**, and **Later correction** links offline. |

---

## 4. Common YAML & Schema Gotchas (`minItems: 1` & Profile Rules)

> [!IMPORTANT]
> Almost every optional array and map in `guide.schema.json` enforces **`minItems: 1`** or **`minProperties: 1`**. When an optional collection is empty, **omit the key completely** instead of writing `[]` or `{}`!

1. **Omit empty optional arrays (`minItems: 1`):** Writing `questions: []`, `tags: []`, `flows: []`, `evidence: []`, `classifications: []`, `signals: []`, `exclusions: []`, `scenarios: []`, `decisions: []`, `tryLocally: []`, or `reverts: []` **fails schema validation**. Delete the key when empty.
2. **Zero-step guides (`steps: []`):** `steps: []` is valid **only** when `entry` and `flows` are **both omitted** AND 100% of the non-guide diff is covered by approved `regenerated` policy rules (see [`spec/v1/examples/generated.newview.yaml`](../../spec/v1/examples/generated.newview.yaml)). Even test-only PRs require at least one step.
3. **Always quote Git OIDs and file modes:** A 40-char SHA-1 like `0000...` or scientific-looking `1234e56...` (or file mode `"100644"`) can be misread by YAML as a number unless quoted as a string!
4. **Explicit `symbol: null` for file-scope text refs:** Omitting `symbol` on both the ref and its present side is a semantic error. Pass `--file-scope` to `newview select` (which writes `symbol: null`) or `--symbol <name> --symbol-kind <kind>`.
5. **Strict YAML 1.2 Core profile:** No UTF-8 BOM, no YAML anchors/aliases (`&foo` / `*foo`), no `<<` merge keys, no custom `!tags`, and no floats (`1.0` or `5e1`) on integer fields (`schemaVersion`, `lines`, `pullRequest.number`, `timeoutSeconds`).
