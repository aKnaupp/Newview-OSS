# Command-line interface

The `newview` executable is the interface to the shared v1 checker, authoring helpers, and hardened Local Review Hub. The Local Review Hub, agent helpers and CI use the same Git comparison, policy and diagnostics. The examples here specify observable behavior enforced by the repository's conformance tests.

## Comparison and execution

| Option | Meaning |
| --- | --- |
| `--repo ALIAS`, `--clones FILE` | Select a project repository and an optional private clone map. Resolve aliases through the declared configuration. For a dedicated reviews repository, read the guide from its storage repository and compare code in its owning clone. |
| `--cwd DIR` | Run against the specified directory instead of the current process working directory. Must resolve to an existing directory (otherwise `cli.invalid-cwd`, exit `2`). |
| `--trust-filters` | Opt in to executing repository-configured external Git clean filters when hashing working-tree drafts. Disabled by default so untrusted repositories never execute arbitrary filter commands. |
| `--base REF --head REF` | Select the target and reviewed revisions of one code repository. Resolve each to a commit once and report its full OID. Use the merge base and head for the net PR diff. An already verified merge base may be passed as the base. Apply the ambiguity and history rules in the [fragment contract](FRAGMENTS.md). |
| `--policy-ref REF` | Read approved policy at this target commit. A recorded merge base can precede it. In PR CI, the host adapter supplies the actual current target. A proposed rule change in the same PR is checked against the existing rules. |
| `--env local\|ci` | Select policy severity. Defaults to `local`. CI requires an authoritative commit comparison and target policy source. A draft preview cannot satisfy it. |
| `--draft staged\|worktree` | Local alternative to `--head`. Compare the selected index or working files against the merge base of the local branch and the chosen target. A worktree preview includes non-ignored untracked files. Label this scope and leave its after commit unset. Reading the saved, untracked guide never requires staging it. |
| `--offline` | Use only local repositories, configuration and cached objects. This is the default. Missing objects produce explicit diagnostics. Helpers never log in, fetch lazily or clone. |
| `--json` | Emit one UTF-8 JSON result followed by a newline on stdout. Keep human formatting and progress off this stream. Exit with the reported process status. |
| `--version`, `-v`, `-V` | Top-level only (when no subcommand is supplied): print the `@newview/cli` package version (or `{"apiVersion":1,"command":"version","status":"ok","exitCode":0,"diagnostics":[],"data":{"version":"..."}}` with `--json`). Passing `-v`/`--version` to a subcommand such as `newview check -v` is rejected as an unknown subcommand flag (`exitCode: 2`, preserving `command: "check"`). |

Resolve positional `GUIDE` paths, `--path`, and `policy lock --out` relative to the repository root (at the reviewed head for a commit comparison, or on disk for an explicit local draft). Resolve local host file paths such as `--merge-queue`, `--clones`, and `--cache-root` relative to the caller's working directory. Validate path confinement and object availability before reading any file. An interactive shell is optional. Read-only CLI commands never switch branches, run project commands, publish to a host, write to the clipboard or record review progress. Explicit write operations are initializing repository configuration and `.gitattributes` (`init`), creating or pinning a policy lock (`policy lock`), writing a fingerprinted dismissal (`dismiss --write`), and building or pruning the private history index; interactive review actions run inside the authenticated Local Review Hub (`hub` / `review`) behind explicit 2-phase confirmations.

## Commands

| Command | Inputs and result |
| --- | --- |
| `hub [PATH]` | Start or manage the hardened `127.0.0.1` Local Review Hub (`--port PORT`, `--host 127.0.0.1`, `--daemon`, `--no-open`, `--trust`, `--editor SCHEME`, `--status`, `--stop`). Rejects non-loopback `--host` with exit code `2`. With `--json`, prints one schema-valid JSON status line (never echoing auth codes or instance tokens). [Local Review Hub contract](HUB.md) |
| `review [PATH] [GUIDE]` | Open a local repository or `.newview.yaml` walkthrough in the Local Review Hub (`--daemon`, `--no-open`, `--trust`, `--editor SCHEME`), reusing a running HMAC-verified instance via `POST /api/open` or starting a new instance on `127.0.0.1`. |
| `init` | Bootstrap a minimal offline-valid `.newview/config.yaml` with an inline catalog (`--project ID`, `--alias ALIAS`, `--guides-dir PATH`, `--mode code\|reviews`) and non-destructively ensure `*.newview.yaml linguist-generated=true` in `.gitattributes` (skip with `--no-gitattributes`). Never infers public remotes from Git remotes. Refuses to overwrite existing config unless `--force` is passed. Optionally materializes and pins an initial policy lock (`--with-lock` / `--lock-name NAME`) and installs bundled self-contained authoring/review skills (`--with-skills`, `--skills-target agents\|claude\|both`). Pass `--skills-only` to install or refresh only skill files without creating or modifying `.newview/config.yaml` or `.gitattributes` (succeeding whether or not `config.yaml` exists, with `--skills-only --force` overwriting only skill files). |
| `check [GUIDE]` | Validate the file profile, schema, references, reachable steps, policy, eligible coverage and changes to configuration or locks. With a PR comparison, discover the new guide by ID under the configured directory and check the one-guide rule even if a path was supplied. Local checks can inspect an explicitly selected draft. Report eligible lines, linked lines, classified or rule-excluded lines, outstanding old-side spans, enriched whole-file events (`beforeMode`/`afterMode`/`beforeObject`/`afterObject`/`isBinary`/`isNonUtf8`), structured `signals`, deduplicated `signalDismissals`, `manualExclusions`, `classifications`, and YAML line coordinates (`guideLine`/`guideColumn`) per owning PR. A missing participant produces a scoped warning and preserves independently verified failures. |
| `dismiss GUIDE` | Compute a deterministic `dismissal-v1` signal dismissal (`--kind signal`, default) or `exclusion-v1` manual exclusion (`--kind exclusion`) for `--rule ID --ref REF --reason TEXT` (optional `--id ID`). Read-only by default; pass `--write` to atomically patch the working-tree guide YAML after Finding #09 secret scanning and policy dismissibility checks. |
| `policy inspect`, `policy verify` | Inspect the effective settings and their origins, or verify the declared pin and recomputation from available approved sources. Include the effective snapshot when available. Identify any unverified external inputs. For a change to policy itself, validate both the trusted target policy used for this review and the proposed snapshot's internal consistency. [Configuration contract](CONFIGURATION.md) |
| `policy lock --out PATH [--pin]` | Materialize the resolved policy at an unused, versioned lock path under the reviewed repository's lock directory. Write atomically. An existing byte-identical lock makes a retry a success. Different bytes at the same path fail. Report its path and Git blob OID for the configuration pin. When `--pin` is passed, atomically update `repository.policyLock` in `.newview/config.yaml` while preserving comments and formatting; otherwise leave configuration and staging to the author. |
| `index build`, `index query`, `index prune` | Build a private generation from committed guides, query an existing generation, or prune unreferenced old generations (`--keep N`, `--cache-root DIR`, preserving active worktree HEADs and integration tips). A build defaults to each repository's integration branch and can target `--repo ALIAS --head REF`. A query accepts a source location, symbol, tag, text, or guide identity and returns scoped matches, integration revisions, `codeRepo` where distinct, `candidateRanges` for ambiguous hits, and linked decisions. Git access remains local. [History index](INDEX.md) |
| `diff` | Return per-file changes in the selected net comparison with before/after Git paths, full object IDs, modes and 1-based changed ranges on each existing text side. Mode-only and other file events have no invented line ranges. |
| `select --path PATH --side before\|after --lines FIRST:LAST [--role change\|context] [--symbol NAME [--symbol-kind KIND] \| --file-scope]` | Return one verified selection for the selected repository and comparison. Use the path at the specified side, with inclusive, 1-based rows. Return the blob, range, optional top-level `role`, and default fragment anchor. Supply a verified enclosing symbol if available, or accept the author's `--symbol NAME` (with optional `--symbol-kind KIND`, e.g. `function`, `method`, `class`) or `--file-scope` (`symbol: null`) declaration. If scope is unknown, omit the symbol field and identify what the author must supply before using the result in a guide. |
| `outline GUIDE` | Return the guide, flows and their entry steps in authored order, including foreign-flow links. This operation reads a saved guide, including an untracked draft. Report inaccessible destinations in place. |
| `step GUIDE --step ID` | Return the selected authored step and the ordered list of displayed code references with resolution status. Preserve text between references and identify tests by their evidence IDs. |
| `context GUIDE --step ID [--format yaml\|toon]` | Assemble and redact one complete payload, encode both forms and return both counts and the tokenizer. Omitting the format returns the comparison. Selecting a format also returns its exact redacted clipboard text, even when the other form is shorter. A tie identifies both. [Context contract](AI.md) |

A review helper receiving a file with a detected credential reports its location and prevents disclosure. Diagnostics exclude secret values, raw command output, access tokens and machine-specific clone paths. Read [security and redaction](SECURITY.md) for the treatment of Git code during review and when exporting context.

For example, `index query --repo worker --at HEAD --path src/retry.ts --line 1` looks up the checked-in line at the resolved commit. A file query omits `--line`. A symbol query supplies `--symbol NAME` and can narrow by file. A text or tag query uses `--text WORDS` or `--tag TAG`. An identity query uses `--repo ALIAS --guide ID` and optionally `--step ID` or `--decision ID`. These selectors are exclusive apart from the documented file qualifiers. Resolve `--at` in the code repository independently of the selected index generation. A query without a repository searches accessible project participants for text or tags.

### Merge queue

Use `check --env ci --base TARGET --head GROUP --policy-ref TARGET --merge-queue MANIFEST`. The trusted host adapter prepares the [local manifest](protocol/merge-queue.schema.json) from the actual group membership. For each PR it supplies the repository alias, PR number, stable guide ID and immutable base and head commits. Each membership entry is unique by repository and PR number. Supply the full member set. Missing authoritative group membership is an input error. Read guides as data. The command does not execute anything from their trees.

Check each member against its own net comparison, then read their guides at the combined tree and check uniqueness, links, graph consistency and referenced ranges against the merged result. Report the owning PRs and paths to repair. Two valid PRs in one queue have two guides. A missing local clone for an external dependency retains its ordinary nonblocking severity. Group checking never changes merge order, host approval or other required checks. [GitHub adapter](GITHUB-CI.md)

## Result protocol

The [result schema](protocol/result.schema.json) covers each command, including `--help --json` (`command: "help"`) and `--version --json` (`command: "version"`). `apiVersion` versions this machine interface independently of the six stored document kinds. Under `apiVersion: 1`, additive optional fields and new diagnostic or event variants (such as `unexplained` file-event entries including `content` and `non-utf8`, `location.codeRepo`, `indexHit.candidateRanges`, and `policy.state` values `failed`/`unavailable`) may be introduced without breaking v1 consumers; consumers should tolerate additive fields. `command` is the public command name, including the space in `policy verify` or `index prune`. It is null when the invocation supplies no recognizable command. All diagnostics carry stable codes, severity and human-readable text. `diagnostic.path` carries a repository-relative Git path (with an escaped display form and dedicated diagnostic for non-portable Git path bytes) and omits machine-local absolute paths such as `clones.yaml`. Conformance compares codes and locations rather than English wording.

| Exit | Status | Meaning |
| --- | --- | --- |
| 0 | `ok` | The requested checks completed at their configured severity or a read returned zero matches. Nonblocking policy warnings can still be present. |
| 0 | `partial` | The available scope was checked. A diagnostic names an inaccessible dependency or unverified secondary result. Keep the available data and identify the unverified scope. |
| 1 | `failed` | At least one blocking violation was verified, such as a malformed v1 guide, a pin mismatch in a readable snapshot, or an uncovered eligible change under the default CI policy. Include independent warnings in the same run. |
| 2 | `input-error` | The invocation cannot select the requested operation. Examples include malformed arguments, an unsupported primary edition, an unavailable primary comparison, a missing queue manifest or a user-selected range outside the blob. |
| 3 | `internal-error` | An unexpected tool or I/O failure prevented a reliable result. Treat this as a failed run. An inaccessible external checkout alone is already handled as partial. |

For a completed check with a verified violation, return 1 even when a participant is missing. Failure to establish the primary comparison precludes a passing or partial check. Distinguish missing local Git objects needed to *establish the primary diff* from missing historical or foreign objects for an individual reference in an otherwise established diff. Each owning repository's coverage uses its own denominator. Omit unavailable counts. Represent a verified zero denominator as zero. A renderer displays that as **N/A**.

For example, a check can determine that all three local production lines are linked while the API clone is unavailable. It can still list 200 setup lines separately. Each record below identifies its own repository. The full-length commit IDs in this response are illustrative.

```json
{
  "apiVersion": 1,
  "command": "check",
  "status": "partial",
  "exitCode": 0,
  "diagnostics": [
    {"code":"repo.unavailable","severity":"warning","message":"The API diff could not be verified.","repo":"api"}
  ],
  "data": {
    "owners": [
      {
        "repo":"web","state":"verified",
        "scope":{"kind":"commits","base":"1111111111111111111111111111111111111111","mergeBase":"1111111111111111111111111111111111111111","head":"2222222222222222222222222222222222222222","policyRef":"1111111111111111111111111111111111111111"},
        "coverage":{"eligible":3,"linked":3,"fileEvents":0,"linkedFileEvents":0,"excluded":[{"reason":"test-setup","lines":200}]}
      },
      {"repo":"api","state":"unavailable"}
    ],
    "unexplained": []
  }
}
```

This blocking guide error occurs before the checker can measure coverage, so the result omits `data`.

```json
{"apiVersion":1,"command":"check","status":"failed","exitCode":1,"diagnostics":[{"code":"guide.invalid","severity":"error","message":"Expected a positive line number.","repo":"worker","path":".newview/reviews/retry.newview.yaml","line":13}]}
```
