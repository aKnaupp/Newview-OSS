# Newview file format, version 1

**Implementation contract for the v1 release.** A `*.newview.yaml` guide records the author's reasoning, order and Git locations. Version 1 covers simple explanations and complete cross-repository walkthroughs with branches, linked tests, classifications and reusable local test setups. Optional sections can be omitted when the change and team policy do not need them. By default, a reader uses local configuration, guides and Git clones. A team using PRs can commit one guide per participating PR, or a developer can review branches from a personal or dedicated reviews repository. [One-step retry example](examples/compact.newview.yaml) · [Local and PR authoring workflows](GUIDE.md#creating-a-guide) · [Practical user documentation](../../docs/README.md)

## What to read

| Question | Contract |
| --- | --- |
| Which fields does an author or agent write? How does a participant join a walkthrough? | [Guide fields, navigation and authoring](GUIDE.md) · [Guide schema](guide.schema.json) |
| How does one AI write a guide that another AI can read without the original chat? | [Agent inputs, authoring and reading examples](AI.md) |
| What can a company configure? Where do I set the directory of each clone? | [Shared settings, personal mappings, templates and locks](CONFIGURATION.md) |
| How does a step stay linked after a push, move, edit or squash? | [Git fragments, coverage, fingerprints and worked cases](FRAGMENTS.md) |
| Can an old guide still open after an upgrade or policy change? | [Version guarantees and migrations](COMPATIBILITY.md) |
| Why store compact YAML? How do TOON, JSON and CBOR compare? | [Format decision](FORMAT-CHOICE.md) · [Measurements and reproduction](FORMAT-MEASUREMENTS.md) |
| How do I interleave explanations with code, attach tests, mark setup or snapshots and select a reusable test plan? | [V1 fields and worked examples](WALKTHROUGHS.md) |
| How do agents and CI inspect the same diff? | [CLI operations, machine output and exit codes](CLI.md) |
| How does the reviewer navigate, prepare local checkouts and test a change? | [Local Review Hub surfaces, security model and session lifecycle](HUB.md) |
| How do hosted PRs and merge groups work? | [GitHub integration and CI](GITHUB-CI.md) |
| How do I look up a decision after a squash, correction or revert? | [Local historical index](INDEX.md) |
| Which secrets are detected, and what can leave the viewer? | [Detection and export redaction](SECURITY.md) |
| How do I write or review a guide with an AI coding agent? | [Project skills and installation](SKILLS.md) |

The [example index](examples/README.md) shows where to place each file and how to reproduce the retry change's Git objects locally.

## What a file means

The contract has six document kinds. A reader knows which kind it requested before dispatching on the file's integer `schemaVersion`. Every schema is a local, versioned artifact. A schema identifier is an identifier for a validator registry and requires no network lookup.

| Document | Who supplies it | Structural contract |
| --- | --- | --- |
| Review guide | The walkthrough author, optionally assisted by an external agent | [guide.schema.json](guide.schema.json) |
| Shared project and repository configuration | The project and its repository owners | [config.schema.json](config.schema.json) |
| Private paths on this machine | The developer operating the clone | [clones.schema.json](clones.schema.json) |
| Company or team template | The team defining its review policy | [template.schema.json](template.schema.json) |
| Committed, pinned policy snapshot | The repository adopting the policy | [lock.schema.json](lock.schema.json) |
| Reusable local test setup | The team maintaining the services, prerequisites, commands and readiness checks used to exercise a PR | [setup.schema.json](setup.schema.json) · [Example recipe](examples/qa-services.setup.yaml) |

> **Hub companion schema (outside the frozen 6 `DOCUMENT_KINDS`):** Optional `.newview/workbench.yaml` files consumed by the [Local Review Hub](HUB.md) are documented by the companion schema [hub/workbench.schema.json](hub/workbench.schema.json) (`urn:newview:schema:v1:hub:workbench`) so Hub-local contributor tooling can evolve without altering the six frozen v1 core document kinds above.

The following hand-written `limit` reference uses the same Git selection as the short guide. The editor and skill also generate optional recovery anchors. Both sides use the same file. The explicit `null` places the selection at file scope. The author can keep the common location once and still override either side when a file or function changes name.

```yaml
limit:
  path: src/retry.ts
  symbol: null
  before: {blob: "11cef03b6f6c86b054b11930d05a06974d43edeb", lines: [1, 1]}
  after: {blob: "3d6b78a59289ff1ef94a5b6b753a02bc41fb0f34", lines: [1, 1]}
```

A reader can answer “which two files should I open and why?” from the guide. To answer “what exact code ran before and after?”, it resolves both selections from Git. If a revision is unavailable, it can still explain the author's stated intent and identify the recorded locations. It must report the missing evidence. An agent uses these same inputs. The format imposes no dependency on a particular model or host.

## Reader and writer contract

1. **Identify the edition.** Use the expected document kind and safely read the root version before applying edition-specific rules. An unambiguous future edition opens as unsupported with its original text available. [Compatibility](COMPATIBILITY.md)
2. **Validate v1 source and shape.** Apply the UTF-8 and YAML 1.2 source profile before JSON conversion. Validate the resulting value with its bundled JSON Schema 2020-12. Keep the source and preserve the author's formatting on targeted edits. [YAML profile](YAML.md) · [JSON Schema Draft 2020-12](https://json-schema.org/draft/2020-12)
3. **Expand the specified defaults and references.** Resolve the defaults and side inheritance in the guide contract. Build ID lookups, expand references in context and validate the graph. JSON Schema's `default` keyword is an annotation. A compatible reader implements the documented expansion. Equivalent compact and explicit forms must resolve to the same locations and fingerprints. [JSON Schema annotations](https://json-schema.org/understanding-json-schema/reference/annotations)
4. **Resolve evidence and policy separately.** Bind each participant to the Git snapshots under review, match both sides of each reference and compute coverage for the verified changes. Each check of an open PR applies the rules approved on its current target branch. Merged PRs stay complete when a rule changes. Reading their walkthroughs requires no historical rule-version annotation. Distinguish an invalid guide from unavailable objects, a stale fragment, an unanswered author question and a failing policy check. Keep the explanation accessible when evidence is missing. An inaccessible external dependency produces a nonblocking CI warning. Report each affected result as unverified and preserve any independently verified failures.
5. **Render or edit.** The editor presents the author's ordered steps, opens all selected blocks and identifies their repository, path, symbol and lines. The reader may expand the surrounding diff. A writer changes the saved source narrowly, preserves unknown optional metadata and lets the author choose substantive decisions. Editor and external writers must agree on the expanded data. Review progress lives only in the active session.

The credential check covers the whole guide, including free text and extension data. A detected credential blocks the check until the author removes it. Report the filename and one-based source line, suppress the value in diagnostics and redact it from copied context.

Use the complete examples to check a schema reader, and the cases in the fragment and compatibility documents to check semantic behavior. Passing structural validation alone says nothing about whether the required Git objects are available or the guide covers the diff. The artifacts here specify the observable behavior of `@newview/core`, `@newview/cli` and the Local Review Hub.

## Run the conformance checks

Run these commands from the repository root with Node.js, npm and Git installed.

```sh
npm ci
npm test
node scripts/verify-files.mjs guide spec/v1/examples/compact.newview.yaml
npm run measure
```

The test suite loads all six schemas in strict Ajv mode, checks the examples and the repository's pinned policy, and exercises invalid inputs as well as working cases. It checks Git object IDs and recovery examples against reproducible values. The format measurements use the same local tokenizer for both clipboard choices. [Examples and Git fixtures](examples/README.md) · [Format measurements](FORMAT-MEASUREMENTS.md)

For an individual document, pass its kind (`guide`, `config`, `clones`, `template`, `lock` or `setup`) and its path to `scripts/verify-files.mjs`, or run `newview check` (`@newview/cli`) to evaluate the full Git diff, target-branch policy and resolved selections. [CLI contract](CLI.md) · [Authoring workflow](../../skills/newview-author/SKILL.md)

The standalone file verifier exits with status 0 for a successful check, 1 for an invalid input and 2 for an unknown edition, unsupported invocation or an inconclusive navigation check. A verified failure takes precedence when checking multiple files. The full CLI has its own [result protocol](CLI.md#result-protocol).

### What an implementation must demonstrate

| Decision | Conformance test vectors | Acceptance against the implementation |
| --- | --- | --- |
| One edition, optional sections, private paths and team policy | [YAML source cases](../../test/profile.test.mjs), [guide invariants](../../test/schema-guide.test.mjs) and [policy cases](../../test/config.test.mjs) | Pass the same inputs through the CLI and Local Review Hub. A missing sibling reports the unverified scope while an established local error keeps its severity. |
| Git selections survive a move, a line shift or a squash | [Relocation and hash vectors](../../test/fragments.test.mjs) and [integration history](../../test/index-history.test.mjs) | Open the original revision, relocate a unique block when evidence permits and keep the explanation readable when relocation fails. |
| Coverage measures reachable, explained changes | [Real Git diffs and coverage expectations](../../test/coverage.test.mjs) | Match the eligible and explained line counts. Open each unexplained before/after range. Keep test evidence collapsed under its step and expose accepted classifications. |
| The origin orders participant flows | [Cross-repository navigation traces](../../test/graph.test.mjs) | Follow a new frontend step into the backend, return to the calling block, and reopen only affected steps during the current session. Finish the review and start again with fresh markers. |
| Copying context leaves the reviewer in control | [Clipboard contracts](../../test/context.test.mjs) and [credential cases](../../test/secrets.test.mjs) | Display both local counts, copy the chosen redacted representation and preserve the clipboard on cancellation. |
| Optional checkout switching and local testing | [Two-repository restoration fixture](../../test/checkout-restore.test.mjs), [setup contract](CONFIGURATION.md#reusable-local-setup-recipes) and [example plan](examples/qa-preflight.newview.yaml) | Test both checkout choices, a dirty multi-repo restore, service readiness, changed-command previews and recovery after a restart in the Local Review Hub. [Review lifecycle](HUB.md) |
| Hosted approval, queue checks and history | [CLI result cases](../../test/cli-contract.test.mjs), [GitHub acceptance cases](GITHUB-CI.md) and [index acceptance cases](INDEX.md) | Run the trusted check on a fork and a merge group, verify the self-contained `@newview/cli` bundle, and reproduce the walkthrough offline after integration. |
