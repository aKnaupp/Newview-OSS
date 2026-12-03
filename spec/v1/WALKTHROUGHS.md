# V1 walkthrough content, test evidence and local setup

The author chooses the reading order across files, repositories and tests. A guide can explain a one-line change or take a reviewer through a feature and its local test plan. Both use the same version 1 contracts. [Guide schema](guide.schema.json) · [Setup schema](setup.schema.json)

Committed guides use the restricted YAML 1.2 profile. The editor and the skill write the same data. A reviewer can read the author's explanation from the file with a text editor and recover the selected code from Git.

## What a small change costs

This hand-written guide explains one changed line. The step links its Git selection by name. The optional recovery anchor is omitted here. The editor and authoring skill add an anchor when creating or updating a selection from Git.

```yaml
schemaVersion: 1
id: retry-limit
changeId: retry-limit
repo: worker
title: Allow a third delivery attempt
purpose: Give the queue one more chance to deliver after a temporary failure.
comparison: {base: "7dc87a24f339688f90eb5614df7468892fc600d1"}
entry: retries
steps:
  - {id: retries, title: Raise the retry limit, refs: [limit]}
refs:
  limit:
    path: src/retry.ts
    symbol: null
    before: {blob: "11cef03b6f6c86b054b11930d05a06974d43edeb", lines: [1, 1]}
    after: {blob: "3d6b78a59289ff1ef94a5b6b753a02bc41fb0f34", lines: [1, 1]}
```

Optional sections can be absent. An author can use a short `body` followed by `refs`, or choose `content` to interleave prose and Git blocks. With `content`, the reader presents the optional `body` as the introduction, then each list entry in order. An entry contains exactly one of `text` or `ref`. A step can use at most one of the lists. Both spellings accept local reference IDs and qualified references to another guide. One step can alternate between files, or present adjacent lines separately when the explanations differ.

## A review with test setup and a snapshot

This complete v1 guide describes an added mixed source file. Three implementation lines format a count. The same file includes a comment, 200 fixture-building lines and one snapshot assertion. The snapshot lives in its own file. Git object names identify the example content. The guide stores a single range for all 200 fixture lines and one file selection for the snapshot.

```yaml
schemaVersion: 1
id: invoice-count
changeId: invoice-count
repo: billing
title: Format the invoice count in US English
purpose: Show thousands separators consistently across hosts.
comparison: {base: "7dc87a24f339688f90eb5614df7468892fc600d1"}
entry: format
steps:
  - id: format
    title: Format the count shown on the invoice
    content:
      - {text: The same formatter serves the preview and the export.}
      - {ref: signature}
      - {text: Pin the locale so the host's default cannot change the separator.}
      - {ref: result}
    evidence: [thousands]
refs:
  signature:
    path: src/count.ts
    symbol: {kind: function, name: formatCount}
    before: null
    after: {blob: "81a6b99be3da8c62c467cbe92a5fa9213123f23a", lines: [1, 1]}
  result:
    path: src/count.ts
    symbol: {kind: function, name: formatCount}
    before: null
    after: {blob: "81a6b99be3da8c62c467cbe92a5fa9213123f23a", lines: [2, 3]}
  note:
    path: src/count.ts
    symbol: null
    before: null
    after: {blob: "81a6b99be3da8c62c467cbe92a5fa9213123f23a", lines: [4, 4]}
  fixture:
    path: src/count.ts
    symbol: {kind: function, name: makeCount}
    before: null
    after: {blob: "81a6b99be3da8c62c467cbe92a5fa9213123f23a", lines: [5, 204]}
  assertion:
    path: src/count.ts
    symbol: null
    before: null
    after: {blob: "81a6b99be3da8c62c467cbe92a5fa9213123f23a", lines: [205, 207]}
  snapshot:
    kind: file
    change: content
    before: null
    after: {path: src/__snapshots__/count.snap, mode: "100644", object: "5862729d4400b7e911c6fcf05b666a40d092290b"}
evidence:
  - id: thousands
    kind: test
    label: A four-digit invoice count has a separator
    ref: assertion
    description: The snapshot checks the rendered count for 1,200 invoices.
classifications:
  - {kind: test, ref: assertion, test: thousands}
  - {kind: test-setup, ref: fixture, test: thousands}
  - {kind: comment, ref: note, side: after}
  - {kind: test-generated, ref: snapshot, test: thousands}
```

The step displays two production blocks and a collapsed **Tests · 1**. Opening the test shows its purpose and assertion. The linked fixture and snapshot expand there. Other classifications remain inspectable by file. With the default team policy and verified selections, the viewer and CI report **100% · 3 of 3 changed code lines**. They also report the author-marked lines by category, including **200 setup lines marked by author**, and list the marked snapshot. Keeping only the function signature as a production selection gives **33% · 1 of 3**. Expanding a block changes only the display.

When an author wants to explain the choice of tests as a group, use an optional `testNote` on the step, for example `testNote: These three cases cover zero, four digits and the locale boundary.` Display it once inside **Tests · 3**, above the case list. Each case's `description` can then explain its own assertion. Offer this field only for a step with at least one linked test case.

### Author intent, test evidence and line accounting

| Data | V1 reader and validator behavior |
| --- | --- |
| `step.evidence` and `evidence[kind=test]` | Reuse existing fields. One evidence ID represents one actual test case at its Git selection. The label names the behavior and the optional description explains the case and its assertion. Count distinct cases linked to this step. A test with several assertions can still be one case. Another use of the same case can reference the same ID. Multiple test links must not turn a whole file into several cases without distinct case identities. |
| `classifications[].kind` and selector | Every mark names a local `ref`. The `test`, `test-setup` and `comment` kinds select text. A `test` selection can label test lines without linking a test case. The `test-generated` kind selects an existing `kind: file` ref with the appropriate change type. Each present side identifies the Git path, tree mode and object. Use `change: content` for a whole regular text snapshot such as the added file above. |
| `side` and `test` | Omitted `side` selects all present sides. Specify `before` or `after` to classify only that side. Invalid side or out-of-range selection yields a diagnostic. The optional `test` associates material with a local evidence ID of kind `test`. It also accepts a nonempty list of distinct test IDs when multiple cases share a fixture or snapshot file. This association controls where to display the material. A snapshot can remain inspectable when its generating case is unknown. |
| Line accounting | Start from the owning PR's net diff and classify each changed side separately. Remove verified, policy-permitted test, setup, comment and generated changes from both production-line counts. Count each eligible changed line linked by a reachable implementation selection once. The diff, matched rule or author mark, and affected lines remain inspectable. A test-only PR shows **N/A · 0 changed code lines** and presents a step explaining the tests. |
| Basis for classification | By default, the author's explicit mark takes effect when Git verifies the selection. A `test` association is optional. A strict team can set `allowAuthorClassifications: false`. In this mode an authored label remains visible and the eligibility change requires a matching rule on the target branch. Explain the eligible lines in the current PR and include the missing rule there for subsequent checks after merge. A stale or ambiguous mark yields a diagnostic and excludes zero lines. |
| Existing regeneration and exclusions | Keep existing effective rules for regenerated files and explicit policy-permitted exclusions. Show the policy match together with the author's more specific “generated by test” label and count a unit once. Only the existing team-regenerated-only condition allows a nonempty diff with `steps: []`. Names such as `*.snap` and a guide author's marks alone cannot authorize that shortcut. |

To classify a replacement, inspect both blobs. If the old line was executable code and its replacement is a comment, `side: after` leaves the removed implementation eligible. A new executable line that replaces a comment is eligible on the after side. A line containing executable code and a trailing comment stays eligible when the code changes. CI and the editor use the same approved path rules and permitted explicit marks. Language-specific editor assistance may suggest a mark. The author assesses whether comment-like strings, directives or documentation strings affect runtime behavior. Unmarked, unrecognized changes stay eligible and appear under **Unexplained lines** until accounted for. Conflicting labels on the same changed side and line require resolution.

A case's assertion, fixture-building lines and snapshot can each be selected in the editor. To mark a large fixture, select its range once and choose **Mark as test setup**. To mark a snapshot, select the file and choose **Generated by test**. In each case show the reason a selection was accepted or could not be verified, the file and lines, and an action to open its full diff. Guide prose remains an ordinary `text` value. Source comment selections are explicit data because a YAML `#` comment is presentation information. [YAML comments](https://yaml.org/spec/1.2.2/#3233-comments)

With the default policy, `fixture` selects added lines 5–204. Marking that range as `test-setup` accounts for all 200 lines even if the optional `test: thousands` link is omitted. If the selection ends at line 203, line 204 remains eligible. With no other classification or explanation for that line, the author sees **75% · 3 of 4 changed code lines** and an unexplained-change warning at `src/count.ts:204`. Extending the mark one line clears the warning and restores **100% · 3 of 3**.

### Reproduce the invoice selections

Start with the SHA-1 base from the retry fixture. The invoice example adds two paths absent from that tree. Run the following JavaScript with Node.js in a SHA-1 repository to reproduce both blob IDs with Git. `src/count.ts` ends with a newline and the snapshot contains the five bytes `1,200`. The 198 batches contain 1,200 invoices in total. [Fixture base](examples/README.md)

```js
const { execFileSync } = require('node:child_process')
const batches = Array.from({ length: 198 }, (_, i) => '  {count: ' + (i === 197 ? 18 : 6) + '},')
const source = [
  'export function formatCount(count: number) {',
  '  return count.toLocaleString("en-US");',
  '}',
  '// A batch represents invoices billed together.',
  'function makeCount() { return [',
  ...batches,
  '].reduce((total, batch) => total + batch.count, 0); }',
  'it("formats a four-digit invoice count", async () => {',
  '  await expect(formatCount(makeCount())).toMatchFileSnapshot("./__snapshots__/count.snap");',
  '});',
].join('\n') + '\n'

for (const [path, input] of [['src/count.ts', source], ['src/__snapshots__/count.snap', '1,200']]) {
  const oid = execFileSync('git', ['hash-object', '--stdin'], { input, encoding: 'utf8' }).trim()
  console.log(path, oid)
}
```

## Reusing a local setup

A setup recipe lives in a versioned repository at a team-chosen repository-relative path. It names the configuration files and environment variables needed locally, the repository owning each service and the actions in their intended order. The project command catalog defines what the named commands run. This complete v1 setup document has two service groups. [Setup schema](setup.schema.json)

```yaml
schemaVersion: 1
id: qa-services
title: Local services with the QA database
groups:
  - id: api
    repo: api
    environment: QA
    requires:
      - {file: .env.local, variables: [QA_DATABASE_URL]}
    actions:
      - {id: check-env, command: check-qa-env}
      - id: start
        service: api-server
        ready: {manual: {diagnostic: probe-api, expected: The API reports the QA dataset.}}
  - id: web
    repo: web
    environment: QA
    actions:
      - id: start
        service: web-dev
        ready: {log: "Local development server ready"}
```

The following entry belongs in the API guide's `tryLocally` list. Each plan has a stable ID, a scenario ID, an expected result and at least one of a selected `setup` or inline `actions`. With both, present the selected setup first and then the inline actions. A setup names its recipe and explicitly selects at least one group or action. The scenario `viewer` below describes a user who lacks export permission. This example assumes the same PR also added the local step `qa-startup` and its Git ref `qa-script`, which show the startup script change.

```yaml
id: denied-export
scenario: viewer
prerequisites: [This change has no schema migrations and can use the QA dataset.]
setup:
  template: {repo: api, path: .newview/setup/qa-services.yaml}
  select: [api, {group: web, actions: [start]}]
  changes:
    - {group: api, action: start, step: qa-startup, ref: qa-script}
actions:
  - {instruction: Sign in with a QA viewer account and request a report export.}
expected: The API returns HTTP 403 and no report appears in the queue.
```

A group name selects its actions. An explicit action list selects only the named actions in that group. Read the command or service catalog from the owning repository's reviewed revision. The shared configuration can pin a recipe with `repository.setups.<id>` and its `repo`, `path` and `revision`. Resolve an unpinned recipe in the reviewed tree of its owner. If the intended revision cannot be recovered, keep the PR plan and identify the unresolved recipe. Selecting three groups from a six-service template presents those three groups and their prerequisites. Group and action IDs are unique in their own scopes. Duplicate selections, unknown action IDs and change links to an action outside the selection produce diagnostics.

An action may declare `needs: [{group: api, action: start}]`. For example, adding this field to `web.start` means the web server requires `api.start` to be ready. Use the same shape for prerequisites inside the same group. Respect the order of selected actions within each group. Across groups, schedule ready actions in template order, honoring explicit edges and the existing service catalog's prerequisites. If a dependency is present in both sources, handle it once. Show an unknown dependency, cycle or missing prerequisite with the affected group/action names. An invalid dependency graph prevents running the affected actions. For an intentionally omitted prerequisite, show it before **Run** and let the author correct the plan or the reviewer explicitly include it in this run. An unsuccessful action holds its dependents. An independent action remains available separately.

Use one typed readiness condition per service. `ready.log` waits for the configured literal in the started process's output. `ready.command` waits for a team-defined readiness command to return success. Either automatic condition can set a positive integer `ready.timeoutSeconds`. On timeout, identify the service and report that readiness could not be established. A bounded check can perform an HTTP probe through the same command catalog. `ready.manual` asks the reviewer to confirm the displayed expectation and can provide a diagnostic they can copy or run. Even after a successful diagnostic, dependents wait until the reviewer clicks **Confirm ready**. Mark the result **Confirmed manually** in the session. Include the same instruction in copied AI context. A service without an automatic check asks for manual confirmation. A finite command's exit status reports that command's result. [Setup recipe contract](CONFIGURATION.md#reusable-local-setup-recipes)

Each `setup.changes` entry connects a selected recipe action to an existing step and changed Git selection. For a step in a participant guide, add both `repo` and `guide` to the entry. Several entries can link a script, config and template edit to the same action. When the PR changes a selected recipe, command definition or invoked package script, **Changed in this PR** links to the diff and shows the exact command, working directory and affected group before execution. The reviewer can copy commands or explicitly run an action, group or complete selection in a trusted workspace. A sibling checkout requires authorization for that session. CI verifies links, plans and available Git objects without starting a process from the plan. [Local testing in the Local Review Hub](HUB.md)

## Navigation, configuration and history

| Requirement | Persisted representation or derived behavior |
| --- | --- |
| Cross-repository FE → BE review, branching, subflows, map | Keep one guide per participating PR. The origin orders whole flows by stable `repo`, `guide`, `flow` links. Each participant owns its steps. Existing `branch` choices record destinations, joins or terminal outcomes. Derive the map, sidebar, external-repo indicators and **Next** from the same graph. Returning to a point in a parent flow uses an in-memory navigation stack. |
| Flags, environment variables, config changes and operating scenarios | A step can select ordinary Git refs in several files, in the order the author chooses. A branch names the source ref where execution splits. The existing scenario can name the branch choices and expected result for flag-on and flag-off paths. A new environment variable needs only its name and purpose in the explanation. Secret values remain private. |
| Renames, moved blocks, context, before/after, history | Refs identify the Git blob, path, symbol and inclusive one-based lines per side. At the authored revision open that selection. Use Git to follow subsequent edits. If the original blob is unavailable, the optional anchor can recover an identical, unique block in the same file. It must retain a matching relative neighbor or its recorded start or end boundary. Ambiguity preserves the explanation and produces a visible location warning. [Git fragment rules](FRAGMENTS.md) |
| Coordinated review readiness, PR dependency and merge order | Existing coordination metadata describes participating guides and the recommended order. Discover guides on local refs by identity, report ambiguous branch choices and distinguish unavailable participants from invalid local references. A linked repository need not be accessible to a CI service for the local review to show the proposed order. |
| Team policy, configuration and private checkout paths | The team policy sets trusted rules for the current PR check. Merged guides remain readable under their edition. Project configuration names repository aliases and any explicitly shareable fixed remote, while each developer's private clone map supplies local paths. Store setup recipes separately from policy templates. A reviewed recipe cannot redefine trusted eligibility rules. |
| Local editing, branch switching, review progress and commands | The guide stores author-owned prose, selections and decisions. The authoring helpers and skill both edit the working-tree file, including a new uncommitted draft. Hub navigation, viewed status, comparison since the last visit, branch/stash workflow, execution grants, logs, readiness and copy actions require no fields in the guide. Ending the review or stopping the Local Review Hub clears in-memory review progress. Git handles the actual checkouts and stash objects. |
| PR discussions, corrections and reverts | Host discussions remain on the PR. Keep existing correction links, original guide IDs and new PR guides for reversions. The document records the explanation at integration, including any resolved conflict. Readers can again present the relevant Git diff after a squash or regular merge. |

## YAML, JSON and TOON

| Committed format candidate | Consequence for this design |
| --- | --- |
| Restricted YAML 1.2 | Sequences encode the author's order. Keyed mappings name reusable Git refs. Optional keys, multiline explanations and a short inline range can coexist. Keep the project's JSON-compatible data model, unique string keys and safe scalar rules. Write Git IDs as quoted strings. Reject duplicate keys, aliases, tags and ambiguous values under the existing profile. Preserve author formatting and unrelated YAML comments during targeted edits. [YAML 1.2.2](https://yaml.org/spec/1.2.2/) · [Newview profile](FORMAT-CHOICE.md) |
| JSON | Equally capable of carrying this data model and a good boundary for schema-constrained AI tools. Required quoting and escaped multiline strings make a guide with substantial prose harder to edit as a Git document. An AI tool can submit JSON values, validate them, and have an editor write the YAML. [RFC 8259](https://www.rfc-editor.org/rfc/rfc8259.html) |
| TOON | Its tabular form can save repeated keys when records have uniform primitive fields. **Copy context for a question** encodes the same redacted context in compact YAML and TOON locally, shows both token counts from the same tokenizer, and labels the shorter output or a tie. The reviewer chooses which complete text to copy. Cancel preserves the clipboard. [Clipboard contract](FORMAT-CHOICE.md#choosing-the-clipboard-format) |

The reproducible comparison measures these examples, includes the full multiline text and checks that decoding preserves every typed value. [Fixtures, encoders and measurements](FORMAT-MEASUREMENTS.md)

To assess reliable AI editing, ask the model to associate a fixture with a second case, preserve an unrelated before-side classification, insert prose between two refs, and select only specified setup actions. Compare the resulting typed data, resolved references, source diff and coverage. Any encoding used for interchange must round-trip every typed value in the corpus.

## Compatibility and acceptance

The first public guide and local setup contracts both use `schemaVersion: 1`. A conforming v1 reader supports all optional core fields, including `content`, `testNote`, `classifications` and `tryLocally[].setup`. A development build that encounters a core capability it has yet to implement identifies that limitation before presenting a review, claiming coverage or running a plan that depends on it. After release, changing core field meanings or adding core fields requires a new edition of the affected document kind. Readers select the validator and verifier for each document's original edition. If a participant uses an unsupported edition, keep its place visible in the review with an upgrade diagnostic. [Compatibility rules](COMPATIBILITY.md)

The v1 release checks exercise the same cases in the editor, CLI and AI interchange.

1. Read a v1 guide whose step uses `body` and `refs`. Preserve its traversal, coverage and bytes on a read. A normal edit retains its edition. An explicit migration preserves IDs and includes a diff.
2. Insert text between references, reorder two code blocks and attach two cases from one file. Verify their order and case counts. The same reachable, Git-verified production lines still count once each. An edit to a linked production block triggers another Git check against the updated comparison. [Code-line coverage and test evidence](FRAGMENTS.md#code-line-coverage-and-test-evidence)
3. Replace implementation with a source comment on one side, mark 200 fixture lines on the other and rename a generated snapshot. Verify the before/after accounting, collapsed groups and full diff. A stale selector leaves affected lines eligible. Unavailable evidence in another repo reports an availability warning.
4. Delete an optional section, select a subset of actions, change a startup script and lose access to one participant. The remaining guide stays readable offline, unavailable commands are identified, and neither opening the guide nor CI runs any command.
5. Round-trip a document from YAML to the typed model and JSON and back, including a numeric-looking OID, a colon in prose and unknown optional extension metadata. A targeted author edit preserves that metadata and unrelated formatting. Clients never silently rewrite an unsupported edition.
