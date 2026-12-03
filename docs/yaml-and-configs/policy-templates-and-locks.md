# Policy Templates & Locks (`template.yaml` & `.newview/locks/*.yaml`)

Newview separates **team policy authoring** (`template.yaml`) from **offline reproducible enforcement** (`.newview/locks/*.yaml`) so open pull requests are always checked against the approved rules on their target branch without network calls or rewriting historical guides.

- **Schemas:** [`spec/v1/template.schema.json`](../../spec/v1/template.schema.json) (`urn:newview:schema:v1:template`) · [`spec/v1/lock.schema.json`](../../spec/v1/lock.schema.json) (`urn:newview:schema:v1:lock`)
- **Normative specification:** [spec/v1/CONFIGURATION.md](../../spec/v1/CONFIGURATION.md#team-templates)

---

## 1. Team Policy Templates (`template.yaml`)

When a repository omits `repository.defaultTemplate`, Newview uses the frozen `{ builtin: v1 }` baseline:
- `coverage.severity`: `{ local: warning, ci: error }` (`allowRepositoryOverride: true`)
- `openQuestions.ci`: `error` (always `warning` locally)
- `allowAuthorClassifications`: `true`
- `allowRepositoryExclusions`: `true`

Teams that want custom signal detectors, mandatory sections/scenarios/test evidence on sensitive code paths, or automatic generated-file exclusions commit a `template.yaml` in a repository and reference its commit OID in `project.templates.<name>`:

```yaml
schemaVersion: 1
id: acme-backend
version: "2026.1"                    # Human display version; Git commit OID pins exact content

sections:
  permissions: {title: Authorization & Access Control}
  rollout: {title: Migration & Rollout Safety}
suggestedOrder: [permissions, rollout]

signals:
  permission-change:
    paths: ["src/permissions/**", "src/auth/**"]
    # contains: ["authorize("]       # Optional case-sensitive substring match on changed lines
    allowDismissal: true             # Permits fingerprinted author dismissals unless overridden on a rule

rules:
  - id: permissions.denied-case
    when: {signal: permission-change}
    require:
      scenarioTag: access-denied
      fields: [entryStep, expected]  # Or `{section: permissions}` or `{evidenceKind: test}`
    severity: {local: warning, ci: error}
    allowDismissal: true
    allowRepositoryOverride: false

coverage:
  severity: {local: warning, ci: error}
  allowRepositoryOverride: true

openQuestions:
  ci: error                          # Set `warning` if unresolved `questions[]` should not block CI

allowAuthorClassifications: true     # Set `false` to require path rules for test/setup/comment exclusions
allowRepositoryExclusions: true      # Set `false` to centralize all exclusions in the team template

exclusions:
  - id: generated.graphql
    kind: regenerated                # regenerated | manual | test | test-setup | comment | test-generated
    paths: ["src/__generated__/**", "**/*.gen.ts"]
    excludePaths: ["src/__generated__/custom.ts"]
    reason: Auto-generated GraphQL schema types
  - id: legacy.migration-shim
    kind: manual                     # Requires per-guide `exclusions[]` justification + sha256 fingerprint
    paths: ["src/legacy/**"]
    reason: Legacy adapter slated for deprecation
```

### How Policy Layers Combine (`builtin` → `team` → `project` → `repository`)
1. **Signals (`anyOf` composition):** Project and repository `signals.<id>` clauses **extend** (never narrow) a team detector. Clauses are evaluated independently; multiple clauses matching the same changed line count once.
2. **Requirements (`rules[]`):** Repository rules append stricter obligations (ID collisions with inherited rules fail validation).
3. **Exclusions (`exclusions[]`):**
   - `regenerated`: Automatically accounts for matching changed lines/whole-file events (the **only** rule kind that allows `steps: []` when 100% of the diff is regenerated).
   - `manual`: Allows authors to justify specific spans via `newview dismiss <guide> --kind exclusion --rule <id> --ref <ref> --reason "..." --write`.
   - `test` / `test-setup` / `comment` / `test-generated`: Deterministic path-based classifications.
4. **Severity overrides:** `project.settings.overrides` and `repository.overrides` can adjust `local` / `ci` (`off`, `warning`, `error`) **only** on rules (or `coverage.pending`) that set `allowRepositoryOverride: true`.

---

## 2. Pinned Policy Locks (`.newview/locks/*.yaml`)

A policy lock materializes the complete assembled policy (`source`, optional `catalogSource`, `project`, `repository`, `effective`, optional `teamTemplate`, `appliedOverrides`, and JSON Pointer `origins`) into a tracked file pinned by its **exact Git blob SHA** in `.newview/config.yaml`:

```sh
# Materialize a new immutable lock file and atomically pin its Git blob OID in .newview/config.yaml
newview policy lock --out .newview/locks/backend-v1.yaml --pin

# Inspect effective settings & provenance (`builtin`, `team`, `project`, `repository`)
newview policy inspect

# Verify config, blob SHA pin, and lock consistency offline
newview policy verify --offline
```

### Critical Lock & CI Rules
1. **Exact Git blob SHA (`eol=lf`):** Newview hashes `blob <byte-length>\0<raw-bytes>` using the repository's object format (40-hex SHA-1 or 64-hex SHA-256). Keep `*.yaml text eol=lf` in `.gitattributes` so Windows checkouts never convert LF bytes to CRLF and break the blob pin!
2. **Immutable versioned filenames:** Write a new lock path on policy refreshes (for example `backend-v2.yaml`) rather than mutating or deleting historical lock files referenced by past commits.
3. **Target-branch enforcement in CI:** Open PRs are checked with `--policy-ref <target-branch-sha>`, while `newview policy verify --head "$PR_HEAD_SHA" --policy-ref "$PR_HEAD_SHA"` validates any candidate config/lock change proposed by the PR itself:
   - A PR **cannot** grant itself an exclusion or lower its own CI severity before merging.
   - Already-merged historical PR guides **never** need rewriting when team policy changes later.
