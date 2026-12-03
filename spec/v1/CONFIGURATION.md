# Configuration and policy in v1

A local review reads the selected guides, configuration and Git objects in explicitly mapped repositories. It works without hosting credentials, a published PR or a CI service. A developer can keep the review files locally or in a separate reviews repository that describes changes in several code clones. Each developer sets their checkout directories in a private file outside the project. Shared files identify repositories by alias. A team may also authorize publishing a fixed Git remote.

| Document | Location | Contents |
| --- | --- | --- |
| [Shared configuration](config.schema.json) | `.newview/config.yaml` in each participating repository | Project catalog or its pinned location, repository defaults and references to maintained local setup instructions. [Minimal example](examples/minimal-config.yaml) · [Full example](examples/config.yaml) |
| [Private clone configuration](clones.schema.json) | `clones.yaml` in the user's Newview configuration directory, outside the project | Exact repository folders, shared by the CLI and Local Review Hub. [Example](examples/clones.yaml) |
| [Team template](template.schema.json) | A file at a pinned commit in the team's Git repository | Conditional requirements, signals, exclusions and suggested sections. [Example](examples/template.yaml) |
| [Policy lock](lock.schema.json) | `.newview/locks/<name>.yaml` in the reviewed repository | The approved effective policy, provenance and catalog needed for offline use. [Example](examples/lock.yaml) |
| [Reusable local test setup](setup.schema.json) | A versioned repository-relative path chosen by the team | Service groups, environment prerequisites, action dependencies and readiness signals selected by a PR's local test plan. [Example](examples/qa-services.setup.yaml) |

All five require integer `schemaVersion: 1`. The optional top-level `extensions` map has reverse-DNS namespace keys, such as `org.example.hints`, and passive JSON-compatible values. A writer preserves unfamiliar namespaces. Unknown core fields are errors. Clients bundle the schemas and resolve their `urn:newview:schema:v1:…` references locally. See [Format evolution](COMPATIBILITY.md) for the reading and writing contract.

## Project catalog and repository fields

`project` and `repository` are both required in the shared configuration. A catalog owner defines `project.id` and `project.repositories`. Other participants can replace that whole project object with a single `from` reference. Resolve it at the exact commit and path in a mapped local clone, or use an available approved snapshot that pins the same catalog. An imported catalog requires a local `repository.policyLock` pin and tracked snapshot, so contributors can inspect the effective catalog and policy using only their checkout. A second `from` indirection is invalid. Each participant reads its own `repository` block.

| Field | Meaning |
| --- | --- |
| `project.id` | Stable project ID shared by participants. It also selects project-specific private mappings. |
| `project.repositories.<alias>` | Use `{}` to register the alias for local-only use. Set the absolute checkout directory in the private clone mapping. A `path` field here fails schema validation even alongside a valid `remote`. |
| `project.repositories.<alias>.remote` | Optional fixed Git URL published with the team's permission. Use credential-free HTTPS or SSH, including SCP-style SSH. A normal SSH username is permitted. A local path, password, token, query or fragment is invalid. |
| `project.repositories.<alias>.provider`, `webUrl` | Optional host family (`github`, `gitlab`, `azure-devops` or `generic`) and credential-free HTTPS repository page. An approved repository URL can construct offline review links for self-hosted instances. A generic provider uses an explicit review URL from the guide when available. Both fields can be omitted. |
| `project.templates.<name>`, `project.from` | A pinned Git source with `revision`, `path` and either a privately mapped `repo` alias or a published `remote`. For `project.from.repo`, resolve the alias using the selected private project mapping, or its global mapping when no project is selected. A team can use a mapped source without publishing a URL. The revision is the full, lowercase Git **commit** object ID in that source repository. The path identifies a file relative to the root of its Git tree. A branch, tag or abbreviated hash cannot pin the source. |
| `project.settings` | Optional project-wide `guideNaming`, `signals` and severity `overrides`. Detector definitions can add cases to a team signal or introduce a project-specific signal ID. |
| `repository.alias` | Required key in the resolved project catalog. Participant and guide references use these case-sensitive aliases. |
| `repository.mode` | Defaults to `code`. In `reviews` mode the directory stores guides for any registered `guide.repo`. A guide resolves its comparison and source files in its owning code clone. Scope IDs by project, guide repo and guide ID. The reviews repository is storage, separate from its participants and their diffs or PR checks. |
| `repository.setups.<id>` | Optional pinned recipe as `{repo, path, revision}`. The key is a local catalog ID. Match the guide recipe by its exact repo and path. Register at most one pin per such pair. |
| `repository.rules`, `repository.exclusions` | Additional requirements or permitted exclusions local to this repository. They use the team template shapes. The team may reserve exclusions centrally. |
| `repository.defaultTemplate` | Key in the project's template catalog. Omission selects the frozen v1 built-in template. The key selects a source, whose template carries its own ID and display version. |
| `repository.policyLock` | Approved snapshot pin with `lock` and `blob`. The guide's optional `template` accepts the same shape. Required with `project.from`, optional for an inline catalog. A relative lock path points into this repository. |
| `repository.guidesDir` | Root-relative directory containing the repository's guide files. Default `.newview/reviews`. Discover files recursively by the literal suffix `.newview.yaml`. The stable guide ID and repository identify links across renames. |
| `repository.guideNaming` | Creation suggestion or CI filename convention. The repository inherits the project setting, with `free` as the default. |
| `repository.signals`, `repository.overrides` | Additional trigger cases for an inherited signal, new repository-specific detectors and permitted severity changes, described below. |
| `repository.commands.<id>` | `run` holds the team's human-readable command. Optional `cwd` is relative to the repository root. The default working directory is the root. Opening a guide or checking a PR only displays the command. |
| `repository.services.<id>` | `startCommand` names a declared repository command. Optional `dependsOn` lists service IDs in this repository. Resolve every ID and reject cycles. A guide coordinates cross-repository startup order. |
| `repository.tests.<id>`, `repository.fixtures.<id>` | A versioned `path` relative to the declaring repository. A test can also name a repository `command`. A guide refers to resources by repository and ID. |

The stable repository reference is the project ID and alias. Guides, shared catalogs and policy locks never contain machine checkout directories. The reader verifies commits or blobs in the privately mapped clone, including for an alias with a published remote. A locally created Git repository can participate offline without any remote. An optional remote advertises a location. Publishing it grants neither network consent nor access to the repository. For example, a team might allow sharing the API and worker URLs and keep the web and prototype repositories local-only.

A fork can supply the review. For example, the catalog can name `company/api` while the developer maps `api` to a checkout of `contributor/api`. If that checkout contains the exact requested commit and the expected guide ID for the repository at that revision, use it offline. The clone's remote names and URLs can differ from the catalog. A matching guide ID at a different commit cannot satisfy a request for a specific revision. When the commit is missing, show the required revision and let the reviewer choose a remote for an explicit fetch. Verify the result before opening the review.

```yaml
project:
  id: reporting
  repositories:
    web: {}
    api: {remote: https://example.org/acme/api.git}
    worker: {remote: https://example.org/acme/worker.git}
    prototype: {}
```

Compare published remote candidates only to locate a declared Git source. For HTTPS and SSH URLs, lowercase the DNS host, remove a default port (443 or 22), replace SCP transport punctuation with a path separator, omit the transport and SSH username for comparison, and remove one trailing `.git` suffix. Keep every path component case-sensitive. Preserve an explicit non-default port. Never expand SSH host aliases or Git `insteadOf` substitutions when comparing catalog identities. A mismatch can still be a valid private fork or mirror if the mapped checkout contains the expected Git objects. When several candidates match, a private mapping takes precedence. An explicit transport action uses the reviewer-selected remote and their Git configuration.

Paths selecting files inside a Git tree, including a pinned catalog or template's `path`, use forward slashes, with no leading slash, drive prefix, empty component, trailing slash, `.`, or `..` component. Git object IDs are 40 lowercase hex digits in SHA-1 repositories or 64 in SHA-256 repositories. Check both the repository's object format and the required object type. IDs in the configuration dictionaries match `[A-Za-z0-9][A-Za-z0-9._-]*`.

A repository that consumes the example catalog could use the following configuration. The revision and remotes in these examples are illustrative.

```yaml
schemaVersion: 1
project:
  from:
    remote: https://example.org/acme/api.git
    revision: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
    path: .newview/config.yaml
repository:
  alias: worker
  policyLock:
    lock: .newview/locks/worker-v1.yaml
    blob: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
```

When an author first adds a participant, the authoring tool proposes an alias with an empty entry. The author may add a fixed remote with the team's permission. Newview never infers a public catalog value from a clone's Git remotes or copies a local path into versioned files. If another repository owns the catalog, its own PR contains the catalog edit and consuming repositories update the catalog pin. The author can push the full change before requesting review. A reviewer can use an explicitly proposed new catalog entry to inspect that participant's revision. Show that the alias was introduced by the change. Candidate rule settings still follow the target-branch policy procedure below. A missing or conflicting alias requires an explicit catalog correction.

Moving a developer's clone requires only a private mapping edit. Moving the shared remote requires a catalog edit and a refreshed source pin wherever that catalog is imported. Keep the project ID and repository alias stable through a hosting migration. A reader may use the new location when it can verify the historical Git objects requested by the guide. To introduce a new alias for the same repository, retain the older catalog entry while guides refer to it and map each name explicitly on the machine. Reassigning an existing alias to a different repository breaks historical links and is invalid.

### Filename conventions

| Mode | Example | Result |
| --- | --- | --- |
| Default or `free` | `{mode: free}` | The author chooses the filename stem. |
| `suggest` | `{mode: suggest, template: "{ticket}"}` | Offer the ticket key at creation. A descriptive stem also passes. |
| `enforce` | `{mode: enforce, pattern: "^PME-[0-9]+$", template: "{ticket}"}` | Validate the entire stem of the one new guide with the target's pattern. Report the file and expected pattern on mismatch. A creation suggestion is optional. |

The stem is the final filename component before the fixed suffix. It must be nonempty and valid as a filename in the selected repository. V1 creation templates accept literal stem characters, `{ticket}` (author-supplied ticket key) and `{slug}` (author-supplied descriptive stem). Both can be edited before saving. No issue-tracker connection is needed. In an enforcement pattern, v1 supports ASCII literals, escaped literal metacharacters, character classes and ranges, grouping, alternation, `.`, the ordinary repetition operators `?`, `*`, `+` and `{m,n}`, and outer `^` and `$` anchors. Match the whole stem case-sensitively. Reject unsupported constructs, including lookaround and backreferences, as a configuration error. Renaming an existing historical guide preserves its ID and historical naming policy.

## Reusable local setup recipes

A guide's optional `tryLocally[].setup.template` identifies a recipe by repository alias and path. Read that file from its repository's reviewed Git tree. For a registered `repository.setups` pair, read the recipe at its pinned commit instead. To publish an updated pinned recipe, update the pin and explain the change in its owning PR. A missing pinned revision leaves the plan visibly unverified. Read each group's command and service definitions from the reviewed revision of the group's own repository. When a mapped non-participant tooling repository has no reviewed PR revision, a local reader may fall back to its local `HEAD` only with an explicit `setup.config-unreviewed-head` warning and pre-run user confirmation. Show an unavailable revision, recipe or catalog alongside the affected actions. Existing guide content and the locally available part of the plan remain readable. [QA recipe](examples/qa-services.setup.yaml) · [V1 setup schema](setup.schema.json)

The setup reader selects the document kind from the expected recipe slot, then reads `schemaVersion: 1`. Each recipe requires a stable `id`, a `title` and an ordered list of `groups`. A group names its owning `repo`, has an `id` unique in the recipe, and lists actions in order. Its optional `environment` names the target environment. Each optional `requires` entry identifies a file relative to the group repository and can list environment variable names. Display those names and the file location. The values stay in the reviewer's local environment.

| Action | How the reader determines the next state |
| --- | --- |
| `command: <id>` | Resolve a finite command in the group's repository. Zero exit status completes this action. A failure keeps its dependents pending. |
| `service: <id>` with `ready.log` | Start the service using its catalog entry and wait for the literal text in its process output. |
| `service: <id>` with `ready.command` | Run the referenced readiness command from the same repository after startup. A zero exit status marks the service ready. A team can supply an HTTP or container check this way. |
| `service: <id>` with `ready.manual` | Display `expected` and offer to copy or run the optional `diagnostic` command from the same catalog. Show its result. Release dependents when the reviewer selects **Confirm ready**, even if the diagnostic succeeded. |
| `service: <id>` without `ready` | Prompt the reviewer to confirm readiness before releasing dependents. |

Each action ID is unique within its group. Automatic readiness accepts an optional positive integer `timeoutSeconds`, measured from service startup (clamped to safe client timer limits at execution time). On a readiness timeout, the runner terminates the timed-out service process tree, reports that readiness could not be established, and holds dependent actions. Stopping a controlled service likewise terminates its entire process tree (process groups on POSIX and job/tree termination on Windows). A selected plan can run as a whole, by group or by action. Copy displays the resolved command in its repository context. Only a reviewer-initiated run in an authorized checkout starts commands and services. When a command definition contains newlines, emit a non-blocking warning and mark multiline commands clearly before execution. CI validates the plan and available references statically.

An action can name prerequisites with `needs: [{group: api, action: start}]`. Resolve the guide's selected groups and actions, the named edges, and the service catalog's `dependsOn` in the owning repository. Order selected actions within each group by their order in the recipe. Explicit dependencies and catalog prerequisites also apply across the selected actions. For ready actions in different groups, use the declared group order. Report missing or ambiguous targets, duplicate IDs, and dependency cycles by group and action. When a required action was omitted from the guide's selection, show that prerequisite and allow the author to amend the plan or the reviewer to include it for this run. Affected actions wait. Independent actions remain available.

For example, the QA recipe lists `api.check-env` before `api.start`. Selecting the whole API group runs the environment check before starting the API. Adding `needs: [{group: api, action: start}]` to `web.start` makes the web service wait for the reviewer's API readiness confirmation. Each guide plan may link a changed recipe action to its explanatory step and Git selection. This connects the displayed command to the PR diff that changed it. [Guide fields and worked plan](WALKTHROUGHS.md#reusing-a-local-setup)

The sample uses these catalog bindings in the respective reviewed checkouts. These example command strings assume the projects provide the named scripts. CI can resolve the names without running them.

| Owning repository | Recipe reference | Example catalog entry |
| --- | --- | --- |
| `api` | `command: check-qa-env` | `repository.commands.check-qa-env.run` is `node --env-file=.env.local scripts/check-qa-env.mjs`. |
| `api` | `service: api-server` | `repository.services.api-server.startCommand` is `start-api`. Its command runs `pnpm run dev:qa`. |
| `api` | `diagnostic: probe-api` | `repository.commands.probe-api.run` is `pnpm run probe:api`. |
| `web` | `service: web-dev` | `repository.services.web-dev.startCommand` is `start-web`. Its command runs `pnpm run dev`. |

## Private directory mappings

The Local Review Hub and CLI look for the same per-user file. On Windows it is `%APPDATA%/Newview/clones.yaml`, on macOS it is `~/Library/Application Support/Newview/clones.yaml`, and on Linux it is `$XDG_CONFIG_HOME/newview/clones.yaml` with `~/.config/newview/clones.yaml` as the fallback when that variable is empty, unset or relative. These platform variables locate the configuration file. Its mapping values are literal absolute directories.

Resolution uses the pair `(project.id, repository alias)`. For project `reporting` and alias `api`, use the private project mapping at `projects.reporting.clones.api` if present. Otherwise use the private default at `clones.api`. A declared but unavailable directory produces a warning at that key. The packaged [Windows example](examples/clones.yaml) selects `C:\work\reporting\api` for that pair. A POSIX developer can choose the same repositories as follows.

```yaml
schemaVersion: 1
clones:
  api: /home/ana/src/api
  web: /home/ana/src/web
  worker: /home/ana/src/worker
projects:
  reporting:
    clones:
      api: /mnt/reporting/api
```

In private mappings, use a literal absolute directory in the machine's native syntax, including Windows drive-rooted or UNC share paths. Opening and navigating a guide read local Git objects and leave the working tree intact. Authoring and validation also use local inputs by default. Personal configuration contains no credentials or review progress.

When a checkout is missing or unreadable, identify the project and alias, and show any configured path. Offer **Choose existing clone**. When the shared catalog includes a team-approved remote, also offer **Clone repository**. Show the URL and let the reviewer choose the destination. On acceptance, run Git using the reviewer's normal HTTPS or SSH access. Once the clone succeeds, save its exact checkout root under `projects.<id>.clones.<alias>` in the private mapping. Cancellation or failure leaves the previous mapping intact. If access cannot be established, identify the unavailable repository and keep other steps readable. Never initiate a clone simply because a guide contains a link.

Subsequent reviews use that checkout like any manually registered clone. A missing PR revision can be fetched from the displayed remote by explicit request. Verify the reviewed commit in the checkout before displaying its code. Switching the working tree to the PR branch is a separate choice in the [review-start flow](GUIDE.md#starting-a-review). The code and diff come from the local Git objects. Hosting integration is optional for PR metadata and actions. [Git clone](https://git-scm.com/docs/git-clone) · [GitHub remote authentication](https://docs.github.com/en/get-started/git-basics/about-remote-repositories)

## Team templates

Only `id`, `version` and `schemaVersion` are required. The template's `version` is a display label. Its pinned Git revision identifies source contents. The built-in source `{builtin: v1}` has frozen identity `id: builtin`, `version: "1"`. Its baseline has no required sections, custom signal rules or automatic exclusions. It sets pending coverage to `local: warning`, `ci: error`, with severity overrides allowed. When a repository has no `.newview/config.yaml`, Newview falls back to this frozen built-in template, `guidesDir: .newview/reviews`, and the implicit repository alias `default` (until `.newview/config.yaml` is initialized with `newview init` or committed by hand). The core requirements for a valid guide, verified references, safe credential handling and one guide per PR apply independently.

| Field | How a checker interprets it |
| --- | --- |
| `sections.<id>.title`, `suggestedOrder[]` | Optional section display names and an ordered list of suggested section IDs. A section ID in the list can serve as its own label. A step can declare its `section`. Suggestions leave the author's entry and order intact. |
| `signals.<id>` | The team's baseline matching clause. A clause has at least one of `paths` (positive path globs) or `contains` (case-sensitive literal strings in changed lines). Within each list any match suffices. When both are present, both must match the same changed side and fragment. The same syntax is available in project and repository signal maps. |
| `rules[].id`, `when` | A stable rule ID, unique in the template. An absent condition applies to all guides. `when: {signal: <id>}` activates the rule if that detector has an applicable finding in this PR. A predicate must resolve after assembling the template, project and repository detectors. |
| `rules[].require` | Choose exactly one condition. `{section: permissions}` requires a reachable step in that section. `{scenarioTag: access-denied, fields: [entryStep, expected]}` requires one matching scenario containing all listed fields with usable values. `{evidenceKind: test}` requires reachable linked evidence of that kind. Core kinds are `code`, `test`, `fixture` and `result`; a requirement may name a reverse-DNS extension kind. Scenario tags can include a namespace separator, for example `feature:report-export`. |
| `rules[].severity`, `coverage.severity` | Each names a level for `local` and `ci`. `off` suppresses the finding, `warning` reports it and `error` fails that check. The two environments compute the same underlying facts. `coverage` controls the pending-fragment finding. |
| `openQuestions.ci` | Optional team setting for unresolved authoring questions. Omission defaults to a local warning and a CI error. Set `openQuestions: {ci: warning}` in the team template to allow a passing check with the question still visible. Local authoring always reports a warning. |
| `rules[].allowDismissal` | Team permission to dismiss an individual finding for this conditional requirement. An explicit value takes precedence. If omitted, honor an existing `allowDismissal: true` on the team's own detector for that signal. Otherwise keep the requirement active for the finding. |
| `allowRepositoryOverride` on a requirement or coverage policy | A Boolean. An omitted value on an explicitly declared policy means false. When true, a project or repository may change the named severity fields. No override changes the predicate or required evidence. |
| `allowAuthorClassifications` | Defaults to true. A verified explicit mark excludes the selected changed units. When false, show the mark but credit an exclusion only under an applicable approved rule. Otherwise the change needs an ordinary step. |
| `allowRepositoryExclusions` | Defaults to true. A team can set false to maintain all exclusions in its template. A local requirement can always add a distinct, stricter obligation. |
| `exclusions[]` | Each has a unique `id`, `kind`, positive `paths` globs, optional `excludePaths` and a human-readable `reason`. A `regenerated` rule automatically accounts for matching output. A `manual` rule permits an author to justify particular matching spans in the guide. Kinds `test`, `test-setup`, `comment` and `test-generated` classify matching paths on the applicable side. Use path rules for files wholly in that category. Mark individual ranges in mixed files. |

A rule's `when.signal` and a guide finding's `rule` both name the detector, while severity overrides name the **requirement**. For example, a finding from `permission-change` activates `permissions.denied-case` in the [API template](examples/template.yaml). A policy-permitted dismissal requires the author's reason and a matching finding fingerprint for that fragment. Evaluate permission separately for each requirement that consumes the signal. Other occurrences still activate the rule. A project or repository can set a dismissal default for its own advisory detector. Only the team can grant a dismissal affecting a team requirement, including findings that originated in a repository's added clause. Credential detection applies to the complete document, including extensions. Its check fails on detected credentials and reports the file and line with the value redacted.

Present every exclusion in the UI and CI with its reason, source and affected files or lines. For example, `100% · 3 of 3 code lines · 200 setup lines marked by author`. Count a changed side and line once even when marks overlap. In strict mode, an author who adds an unrecognized snapshot adds and explains the missing path rule in that PR. The snapshot still needs a reachable explanation under the target policy. After merge the rule applies on subsequent checks.

**Extending a team rule.** Suppose the team's `permission-change` clause is `{paths: ["src/permissions/**"]}`, and the API contributes `{paths: ["middleware/auth/**"], contains: ["authorize("]}` under the same ID. Every change under `src/permissions/` still activates the rule. A change under `middleware/auth/` also activates it when a changed line contains `authorize(`. A change matching neither clause leaves the rule inactive. Keep the clauses separate during evaluation to preserve the paths and content tests each layer specified. Narrowing the team's baseline requires a change to approved team policy.

Record the baseline in the team template when a requirement depends on team-wide detection. Older templates can reference signal IDs supplied solely by the project or repository. For an open PR, resolve those against the already approved target-branch inputs. A candidate detector edit cannot weaken the policy applied to its own PR. Historical guides and existing single-clause snapshots remain readable.

Globs are case-sensitive, anchored to the repository root and operate on Git path components. `*` matches zero or more characters within one component, `?` matches one character within it, and a complete `**` component matches zero or more components. This includes root files for `**/*.ts`. Use `/` as the separator. Patterns with absolute, empty or dot segments, backslashes, or `**` inside a larger component are invalid. Other characters are literals. Subtract a clause's optional `excludePaths` from its positive match before combining clauses. Credentials and control characters are invalid in tracked remotes. Evaluate removals on the before path and additions on the after path. A rename or other whole-file operation gets an automatic exclusion only if one approved rule covers all existing sides. If multiple regenerated rules cover the same output, show their matching IDs and count each change once. A manual allowance does not automatically cover anything. Regenerated files remain individually inspectable. A guide may omit all steps only when the non-guide diff is nonempty and fully covered by active regenerated rules.

## Assembling and applying policy

A signal occurrence belongs to one repository, PR comparison, detector ID, side, path and changed line. A path-only match on a whole-file event uses the event identity (paths, kind and applicable modes/objects). Evaluate changed text line by line. Different detector clauses that select the same unit produce a single occurrence. A dismissal must identify and resolve exactly that unit against the current diff, including the rule and the current selection digest. A wider or stale selector cannot dismiss neighboring findings. Skip all guide files from the configured guides directory when deriving automatic code-change signals. An unresolved or inaccessible occurrence remains unverified.

Each remaining record in a guide's `questions` list produces an open-question finding. Link the finding to its question and to its step when supplied. Once the author records the rationale in the walkthrough and removes the question, the finding clears on the next check. Guides with no open questions may omit the list. Checking these records uses the effective team template independently of coverage. A guide with full coverage can still have an open question. Existing templates and snapshots without `openQuestions` use the default.

1. Start with the frozen built-in defaults, including both classification and repository-exclusion permissions above. Read the target repository's `project` and `repository`. If `defaultTemplate` is set, load the catalog-selected template at the pinned commit and path when building the lock. Team requirements and exclusions are keyed by stable IDs. Reject duplicate IDs in either list.
2. Apply `project.settings`, then repository settings. A repository naming block replaces the whole project naming block. For each detector ID, collect the complete matching clauses in team, project and repository order. Keep the first instance of each identical clause. Any matching clause activates the signal. Multiple matching clauses for the same finding count once. An absent lower-layer definition leaves the inherited detector intact. Append distinct repository rules to the effective requirements, and append repository exclusions only when the team permits them. Reject a local ID collision with an inherited rule or exclusion, even when the contents happen to agree. For severity overrides, the special ID `coverage.pending` refers to pending coverage and is reserved. All other keys refer to a declared requirement. A patch may set one or both of `local` and `ci`. Apply only explicitly permitted overrides and reject missing rule IDs. Guide content can satisfy a requirement or invoke a permitted exclusion. Private mappings never change check results.
3. For an imported catalog, commit a snapshot locally and pin it from the repository configuration. For an inline catalog the snapshot is optional. Assemble from the approved sources where available and verify any local snapshot. Write a new immutable lock path for each refresh and update the pin and versioned inputs together. Keep existing lock files byte-for-byte to support history and shallow clones. The built-in policy with an inline catalog works without a pin. Guides can omit `template` under either custom or built-in rules.
4. For each CI run on an open PR, apply the **team rules approved on the target branch at the time of the check**. Read its configuration and verify any snapshot at that target commit. This policy source is independent of the merge base used for the code diff. The guide's optional `template` pin records snapshot metadata. It neither overrides target policy nor requires refreshing solely because the target policy changed. A PR proposing a rule is checked under the rules already on its target. Once the rule merges, subsequent checks apply it to all open and future PRs targeting that branch. If the guide fails a required rule, the author updates the guide and reruns the check.
5. If an external catalog, policy source or participating repository is inaccessible and there is no usable local copy, report a **non-blocking warning** in CI. Identify the missing dependency and list the checks or coverage that could not be verified. Continue checks supported by the available inputs. An inaccessible external input alone produces no failing status or merge block. Do not claim the unavailable scope passed or substitute built-in defaults for unknown team rules. A malformed local configuration, an incorrect pin on a readable snapshot or a demonstrable violation of an applicable blocking rule retains its normal error status. A maintainer refreshing a snapshot verifies its effective settings against the approved sources.

For example, an author drafts a guide on Monday, a required permission scenario becomes effective on Tuesday, and the author pushes on Wednesday. Wednesday's CI reports the missing scenario, even if the PR already had a passing check on Monday. A PR merged on Monday stays complete. Subsequent checks evaluate their own PR's guide without scanning or rewriting guides from earlier merged PRs.

## Lock contents and historical replay

| Field | Required content |
| --- | --- |
| `source` | The selected team template's exact Git source, or `{builtin: v1}` when only project or repository settings alter the default. |
| `catalogSource` | Include the pinned external catalog descriptor when the shared configuration uses `project.from`. Inline catalogs omit it. |
| `project` | The effective `id` and alias entries known when the snapshot was built. Copy only the authorized shared catalog data. Keep empty entries empty, even if the lock producer has a local clone or a configured Git remote. |
| `repository` | `alias` plus effective guide directory, naming, detectors and repository setup resources as applicable. For one distinct matching clause, retain the ordinary detector shape. For several clauses, store `signals.<id>.anyOf` in assembly order. Each array element contains its own `paths`, `contains` or both. Any detector-level `allowDismissal` default belongs to the layer that introduced the signal and appears once on the detector. Record each added clause's source in `origins`. The active pin belongs in the shared configuration. |
| `effective` | A v1 template instance containing the effective requirement rules, severities, exclusions, signals and section settings. Include template-level detector definitions here. The repository snapshot supplies the resolved map of effective detectors, including project and repository additions. |
| `teamTemplate` | For a Git template, preserve the parsed document at the declared source revision. If it is identical to `effective`, that single field serves as both the source copy and the effective copy. Otherwise include the original in `teamTemplate`. For the built-in source, the reader supplies its frozen v1 baseline. |
| `appliedOverrides[]` | Record each applied severity patch as `{layer, rule, severity}` in project-then-repository order, with at most one patch per layer and rule. Include any patch later superseded by another layer. Omission means no patches. Replay this list against the source template and check the effective result. |
| `origins` | A map from JSON Pointer to `builtin`, `team`, `project` or `repository`. A pointer refers to a node in `project`, `repository` or `effective`. Each node inherits the most specific enclosing pointer. Explicitly record all three roots and any descendant whose value came from another layer. An omitted default has built-in provenance. |

An inspector can identify the effective source of each setting. For instance, a project override of the CI level for the first team rule adds `"/effective/rules/0/severity/ci": project`, while its local severity inherits `team`. A reviewer can inspect the original requirement and every applied severity patch offline. A lock producer verifies the source copy against the file in the declared commit before proposing a new snapshot. CI must separately validate proposed policy inputs whenever a PR changes `.newview/config.yaml` or a path in `.newview/locks/`. The ordinary guide check reads the trusted target policy.

1. Load the candidate configuration, schemas and any new snapshots. Reject an in-place edit, rename or deletion of an existing lock, an unresolvable local pin, an invalid schema or a blob mismatch in the candidate tree.
2. Resolve the candidate catalog and template sources at their exact revisions. For an external catalog, require the pinned revision to be reachable from its repository’s integration branch. Use locally available trusted refs or a separately authorized read-only source verifier. Missing external access yields a warning naming the checks left unverified. An available object demonstrably inconsistent with the pin fails.
3. Reassemble the policy and provenance using the declared inputs and compare its catalog identity, source copies, effective rules, authorized overrides and origin pointers with the candidate snapshot. Resolve each origin pointer to an existing node. A changed lock can describe the pending policy but cannot grant its own PR an exclusion.
4. Protect the policy inputs and verifier according to the repository’s normal host controls. A `CODEOWNERS` file alone is advisory unless the host enables required code-owner review or a pinned required workflow ruleset; teams with collaborators should enforce those host protections alongside a trusted verification job for external catalog history. The PR supplies data to the verifier. A fork’s code or workflow cannot change the verifier applied to that PR. Host settings such as dismissal of stale reviews affect ordinary PR approvals and are independent of Newview coverage. A lock refresh alone requires no edits to historical guides or to an open guide that still satisfies the effective rules. Offline policy verification reconstructs committed project-level defaults (such as inherited `guideNaming`, signals, overrides, and exclusions) from the verified snapshot without requiring network access, and accepts legacy coarse override `origins` pointers with a non-blocking `policy.lock-legacy-origins` warning.

To verify a pin, read `lock` from the **indicated repository tree**, confirm it is a regular file and compare that tree entry's full Git blob ID with `blob`. Use the repository's object format. For a blob of raw bytes `B`, Git hashes the ASCII header `blob <byte-length>`, one NUL byte, and `B`. Hashing parsed YAML, normalized content, or a working-copy file subject to line-ending conversion yields a different contract. The configuration stores the pin outside the lock. An existing optional guide pin uses the same representation. The [sample lock](examples/lock.yaml) uses UTF-8, LF and a trailing newline. Its SHA-1 Git blob ID is `59847ebf652f501a44ba854f56803c327f2fa425`. The [sample config](examples/config.yaml) refers to it at its intended deployment path, `.newview/locks/api-v1.yaml`.

Opening a historical guide displays its walkthrough without requiring a rule-version field or rerunning team policy. If a reader requests reproduction of a particular historical check, use its original target-branch revision and trusted inputs when available. An existing optional guide pin can help locate a snapshot. If the required inputs cannot be recovered, mark that verification unavailable and keep the walkthrough readable. A participant first introduced by the PR can also be resolved from the catalog committed with the guide.
