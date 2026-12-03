# Newview v1 Guide Format Reference (Self-Contained)

This self-contained reference defines everything needed to author, update, and verify a `*.newview.yaml` walkthrough in any repository without opening the Newview monorepo.

## 1. File Location, Encoding, YAML Profile, and `minItems: 1` Rule

- **Path:** Place the guide inside `repository.guidesDir` from `.newview/config.yaml` (default `.newview/reviews/`) ending in `.newview.yaml` (e.g., `.newview/reviews/retry-limit.newview.yaml`), following `repository.guideNaming` (`enforce` or `suggest`) when configured.
- **Encoding & size:** UTF-8 **without** BOM, prefer LF (`\n`) line endings, maximum document size 16 MiB.
- **Strict YAML 1.2 profile:**
  - Forbidden: YAML anchors (`&`), aliases (`*`), merge keys (`<<`), custom tags (`!tag`), duplicate mapping keys, and non-string mapping keys.
  - Always quote 40-hex / 64-hex Git object IDs (`"7dc87a24..."`) so numeric-looking prefixes are never parsed as numbers.
  - Every identifier (`id`, `changeId`, `repo`, `step.id`, `flow.id`, `ref` key, `evidence.id`, `decision.id`, `question.id`, `scenario.id`, `tryLocally[].id`) must match `^[A-Za-z0-9][A-Za-z0-9._-]*$`.
  - Never embed live tokens, API keys, private keys, or `:password@` credentials (`secret.detected` rejects the guide without echoing the secret).
- **Critical `minItems: 1` / `minProperties: 1` rule:**
  - All optional collections (`flows`, `tags`, `refs`, `evidence`, `classifications`, `decisions`, `questions`, `scenarios`, `signals`, `exclusions`, `tryLocally`, `reverts`) require **at least 1 item** when present.
  - **Never write empty collections** such as `questions: []`, `decisions: []`, or `refs: {}` — omit the key completely instead.
  - `steps: []` is permitted **only** when 100% of non-guide changes are accounted for by effective generated-file rules; when `steps` is `[]`, both `entry` and `flows` **must** be omitted.

## 2. Top-Level Guide Fields (`schemaVersion: 1`, `additionalProperties: false`)

| Key | Required | Shape & Rules |
| --- | --- | --- |
| `schemaVersion` | Yes | Integer literal `1`. |
| `id` | Yes | Unique guide ID within this repository (`^[A-Za-z0-9][A-Za-z0-9._-]*$`). |
| `changeId` | Yes | Logical change ID (shared across participating repos in a multi-repo change). |
| `repo` | Yes | Repository alias matching `.newview/config.yaml` `repository.alias`. |
| `title` | Yes | Concise human-readable title of the change. |
| `purpose` | Yes | Motivation and intended user/system outcome. |
| `comparison` | Yes | `{ base: "<40-or-64-hex-merge-base-oid>", head?: "<oid>" }`. Omit `head` when the guide is committed inside the same code branch/PR; set `head` only in a dedicated reviews repository pinning an external code commit. |
| `entry` | When `steps` non-empty | Entry step ID (`"retries"`) or `{ repo, guide, flow }` when entering a cross-repo `sequence` flow. Omit when `steps: []`. |
| `steps` | Yes | Ordered array of step objects. |
| `flows` | No | Non-empty array of `{ id, title, steps: [...] }` or `{ id, title, sequence: [{ repo, guide, flow }, ...] }`. When present, `entry` must match `flows[0].steps[0]` (or `flows[0].sequence[0]`). |
| `refs` | No | Non-empty map `{ <refId>: TextRef \| FileRef }`. Both sides of a single ref must use the same Git hash length (40-hex SHA-1 or 64-hex SHA-256). |
| `evidence` | No | Non-empty array of `{ id, kind: "code" \| "test" \| "fixture" \| "result" \| "<reverse-dns>", label, ref, description? }` (use `kind: "test"` with one record per distinct test case assertion range when linking `classifications[].test`). |
| `classifications` | No | Non-empty unique array of `{ kind: "test" \| "test-setup" \| "comment" \| "test-generated", ref, side?: "before" \| "after", test?: string \| string[] }`. |
| `decisions` | No | Non-empty array of `{ id, title, reason, steps?, thread?, supersedes? }`. |
| `questions` | No | Non-empty array of `{ id, prompt, step?, recommendation? }`. Omit key when zero open questions remain. |
| `signals` | No | Non-empty array of `{ id, rule, ref, status: "detected" \| "confirmed" \| "dismissed", reason?, fingerprint?, evidence? }`. Compute `dismissal-v1` fingerprints via `newview dismiss --kind signal --write`. |
| `exclusions` | No | Non-empty unique array of `{ ref, rule, reason, fingerprint }`. Compute `exclusion-v1` fingerprints via `newview dismiss --kind exclusion --write`. |
| `template` | No | `{ lock: "<repo-rel-lock-path>", blob: "<lock-git-blob-oid>" }`. |
| `pullRequest` | No | `{ number: <positive-int> }` (omit before a PR number exists). |
| `tags` | No | Non-empty unique string array. |
| `scenarios` | No | Non-empty array of `{ id, title, entryStep, expected, entryFlow?, entryCondition?, inputs?, choices?, tags?, evidence? }`. |
| `tryLocally` | No | Non-empty array of `{ id, scenario, expected, prerequisites?, settings?, setup?, actions? }` (`scenario` must reference a declared `scenarios[].id`, with at least one of `setup` or `actions`). |
| `architecture` | No | `{ nodes: [{ id, target: { repo, guide, step, ref }, label? }], edges: [{ from, to, label }] }`. |
| `coordination` | No | `{ origin: { repo, guide }, participants?, dependencies?, recommendedMergeOrder? }`. |
| `reverts` | No | Non-empty unique array of `{ repo, guide, reason }`. |
| `provenance` | No | `{ draftedBy: { kind: "human" \| "agent", name }, author? }`. |
| `extensions` | No | `{ "<reverse-dns-namespace>": { ... } }`. |

## 3. Computing `refs` (`TextRef` and `FileRef`)

### 3.1 Text Reference (`kind: text`, default)

- Requires `before` and `after` (at least one non-`null`; use explicit `null` for pure additions or pure deletions).
- Requires effective `path` (POSIX repo-relative, no leading `/`, no `..`) and `symbol` (`{ kind: "<kind>", name: "<name>" }` or `null` for top-level file scope), either shared on the ref or set per non-`null` side (for example when a file was renamed or moved across functions).
- `role`: `"change"` (default, counts toward diff coverage; fails with `ref.obsolete` in CI if its lines have zero net diff) or `"context"` (unchanged caller/callee context; contributes zero coverage).
- Each present side has `{ blob: "<oid>", lines: [firstLine, lastLine], path?, symbol?, revision?, anchor? }` where `lines` is 1-based inclusive.
- `anchor` (`algorithm: "lines-v1"`):
  - `digest`: `"sha256:<64-hex>"` over JCS `["newview",1,"lines-v1",selectedLinesWithTerminators]`.
  - `atStart: true` (only when `firstLine === 1`) is **mutually exclusive** with `before` (`1..3` nearest-first neighbor line digests).
  - `atEnd: true` (only when `lastLine === totalBlobLines`) is **mutually exclusive** with `after` (`1..3` nearest-first neighbor line digests).
- **Always compute selectors from Git** using `newview select` (preferred) or bundled `anchor.mjs`:
  ```sh
  newview select --base main --draft worktree --path src/retry.ts --side after --lines 10:16 --symbol nextRetryDelay --symbol-kind function --role change --json
  newview select --base main --head HEAD --path src/retry.ts --side after --lines 1:4 --file-scope --role context --json
  ```

### 3.2 File Reference (`kind: file`)

- Required keys: `kind: file`, `change`, `before`, `after` (at least one non-`null`).
- `change` values and side rules:
  - `rename`, `mode`, `typechange`: **both** `before` and `after` must be `{ path, mode, object, revision? }` objects (`mode` in `"100644" | "100755" | "120000" | "160000"`). For `mode`, one side is `"100644"` and the other `"100755"`. For `typechange`, the entry class (regular vs symlink `"120000"` vs gitlink `"160000"`) must differ across sides; any regular text side also contributes ordinary line units covered via `kind: text` refs.
  - `empty`: **exactly one** of `before` or `after` is `null` (added or deleted 0-byte regular file).
  - `binary`, `symlink` (`mode: "120000"`), `submodule` (`mode: "160000"`): added, deleted, or modified non-text entry.
  - `content`: whole-file regular reference used for `test-generated` snapshots, file-wide `role: context`, or text files exceeding the 12 MiB diff cap.

## 4. Steps, Flows, Navigation, Evidence, and Classifications

- **Step prose & refs:** Each step requires `id` and `title`. Supply **either** `content` (`[{ text: "..." }, { ref: "<refTarget>" }, ...]`) **or** `body` + `refs: [...]` — **never both `refs` and `content` on the same step**. `testNote` requires non-empty `evidence` on that step; `corrects` requires `body`.
- **Routing (`next` | `outcome` | `branch` — at most one per step):**
  - `next`: explicit next step target.
  - `outcome`: terminal explanation ending the current branch/flow.
  - `branch`: `{ at: "<refTarget>", choices: [{ id, when, to } | { id, when, outcome }, ...] }` (minimum 2 choices; each choice has **either** `to` **or** `outcome`, never both).
- **Reachability & acyclicity:** Every step in `steps` must be reachable from `entry` (via `flows`, `next`, `branch.choices[].to`, or `relatedFlows`), and step/flow navigation must contain zero cycles.
- **Classifications (`classifications`):**
  - `kind`: `test` (test assertions), `test-setup` (fixtures/mocks/harness helpers — never use for production CLI or verifier code), `comment` (comment-only lines; specify `side: after` or `side: before` when only one side of a replacement is a comment), or `test-generated` (must point to a local `kind: file` ref such as a snapshot).
  - `test`: optional `string` or `string[]` (`minItems: 1`, `uniqueItems: true`) linking the classified ref to one or more local `evidence[].id` entries of `kind: test`.

## 5. Architecture Map & Local Verification Plans

- `architecture`: `nodes` (`[{ id, target: { repo, guide, step, ref }, label? }]`) and `edges` (`[{ from, to, label }]`) must reference existing node, step, and displayed ref IDs.
- `tryLocally`: declarative static recipes inspected (never auto-executed) during validation; `actions` items use `{ repo, command }`, `{ repo, service }`, `{ repo, fixture }`, `{ repo, test }`, `{ instruction }`, or `{ repo, guide, plan }`.

## 6. Complete Minimal Worked Example

```yaml
schemaVersion: 1
id: retry-limit
changeId: retry-limit
repo: worker
title: Allow a third delivery attempt
purpose: Give the queue one more chance to deliver after a temporary failure.
comparison:
  base: "7dc87a24f339688f90eb5614df7468892fc600d1"
entry: retries
flows:
  - id: retry-flow
    title: Delivery retry limit update
    steps: [retries]
steps:
  - id: retries
    title: Raise the retry limit and verify the default
    content:
      - text: Raise `MAX_ATTEMPTS` from 2 to 3 so transient queue errors get one extra delivery attempt before dead-lettering.
      - ref: limit
    evidence: [third-attempt]
refs:
  limit:
    path: src/retry.ts
    symbol: null
    before:
      blob: "11cef03b6f6c86b054b11930d05a06974d43edeb"
      lines: [1, 1]
      anchor:
        algorithm: lines-v1
        digest: "sha256:513d5bf0463be3545a68a986d467c7079080d22795eb8a2f579dc2296e6f45ab"
        atStart: true
        atEnd: true
    after:
      blob: "3d6b78a59289ff1ef94a5b6b753a02bc41fb0f34"
      lines: [1, 1]
      anchor:
        algorithm: lines-v1
        digest: "sha256:2fcba014f5bdcebadb39afa25577941b777ddae6e8ca67689321be46f33dc9e2"
        atStart: true
        atEnd: true
  test-default:
    path: tests/retry.test.ts
    symbol: null
    before: null
    after:
      blob: "9bf9a530828323d07283f5cebe907e88c88b7ed4"
      lines: [1, 6]
      anchor:
        algorithm: lines-v1
        digest: "sha256:b7b8f521badf92f5cb8731b37d33a8da011a63a98b949fc48250eff73ab44015"
        atStart: true
        atEnd: true
evidence:
  - id: third-attempt
    kind: test
    label: Three attempts by default
    ref: test-default
classifications:
  - kind: test
    ref: test-default
```

## 7. Rich Worked Example (Branching, Context, File Snapshot, Shared `test: string[]` & Decisions)

```yaml
schemaVersion: 1
id: invoice-threshold
changeId: invoice-threshold
repo: billing
title: Gate instant payout on verified account tier
purpose: Route unverified merchants to manual hold while keeping instant payout for verified tiers.
comparison:
  base: "7dc87a24f339688f90eb5614df7468892fc600d1"
entry: check-tier
flows:
  - id: payout-flow
    title: Payout tier gate
    steps: [check-tier, enqueue-payout]
steps:
  - id: check-tier
    title: Check merchant verification tier at payout entry
    content:
      - text: Inspect the caller in `submitPayout` for context, then evaluate `canInstantPayout` before dispatching.
      - ref: caller-context
      - ref: tier-guard
    branch:
      at: tier-guard
      choices:
        - id: verified
          when: Merchant tier is verified and amount is within cap
          to: enqueue-payout
        - id: hold
          when: Merchant is unverified
          outcome: Returns `manual-hold` without enqueuing an instant transfer.
    evidence: [verified-pass, unverified-hold]
  - id: enqueue-payout
    title: Enqueue instant transfer payload
    content:
      - text: Emit the normalized transfer job with tier metadata attached for downstream audit logs.
      - ref: payload-emit
    outcome: Instant transfer job is queued once.
refs:
  caller-context:
    role: context
    path: src/payout.ts
    symbol: { kind: function, name: submitPayout }
    before: null
    after:
      blob: "81a6b99be3da8c62c467cbe92a5fa9213123f23a"
      lines: [1, 3]
  tier-guard:
    path: src/payout.ts
    symbol: { kind: function, name: canInstantPayout }
    before:
      blob: "11cef03b6f6c86b054b11930d05a06974d43edeb"
      lines: [4, 6]
    after:
      blob: "3d6b78a59289ff1ef94a5b6b753a02bc41fb0f34"
      lines: [4, 9]
  payload-emit:
    path: src/payout.ts
    symbol: { kind: function, name: enqueueTransfer }
    before: null
    after:
      blob: "3d6b78a59289ff1ef94a5b6b753a02bc41fb0f34"
      lines: [10, 14]
  shared-fixture:
    path: tests/payout.test.ts
    symbol: { kind: function, name: buildMerchantFixture }
    before: null
    after:
      blob: "9bf9a530828323d07283f5cebe907e88c88b7ed4"
      lines: [1, 12]
  case-verified:
    path: tests/payout.test.ts
    symbol: null
    before: null
    after:
      blob: "9bf9a530828323d07283f5cebe907e88c88b7ed4"
      lines: [13, 20]
  case-hold:
    path: tests/payout.test.ts
    symbol: null
    before: null
    after:
      blob: "9bf9a530828323d07283f5cebe907e88c88b7ed4"
      lines: [21, 28]
  audit-snapshot:
    kind: file
    change: content
    before: null
    after:
      path: tests/__snapshots__/payout.snap
      mode: "100644"
      object: "5862729d4400b7e911c6fcf05b666a40d092290b"
evidence:
  - id: verified-pass
    kind: test
    label: Verified merchant enqueues instant payout
    ref: case-verified
  - id: unverified-hold
    kind: test
    label: Unverified merchant returns manual-hold
    ref: case-hold
classifications:
  - kind: test-setup
    ref: shared-fixture
    test: [verified-pass, unverified-hold]
  - kind: test
    ref: case-verified
    test: verified-pass
  - kind: test
    ref: case-hold
    test: unverified-hold
  - kind: test-generated
    ref: audit-snapshot
    test: [verified-pass, unverified-hold]
decisions:
  - id: fail-closed-unverified
    title: Hold unverified payouts synchronously instead of retrying
    reason: Verification requires merchant action, so queue retries would only add noise.
    steps: [check-tier]
```

## 8. Local & CI Verification Checklist

1. **Pre-commit working-tree check** (validates schema, navigation, anchors, secret scan, and working-tree diff coverage before committing):
   ```sh
   newview check .newview/reviews/<guide>.newview.yaml --base <target-branch> --draft worktree --json
   ```
2. **Post-commit CI parity check** (enforces authoritative commit comparison, target-branch policy, one-guide-per-PR rule, and CI severities):
   ```sh
   newview check --env ci --base <target-branch> --head HEAD --policy-ref <target-branch> --offline --json
   ```
3. Inspect any `unexplained` ranges or file events via `newview diff --base <target-branch> [--draft worktree | --head HEAD] --json`, confirm zero `error` diagnostics and zero secrets, and omit any empty optional arrays (`questions`, `decisions`, etc.).
