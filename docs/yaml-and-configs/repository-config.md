# Repository Configuration Reference (`.newview/config.yaml`)

`.newview/config.yaml` (schema [`spec/v1/config.schema.json`](../../spec/v1/config.schema.json), `$id: urn:newview:schema:v1:config`) declares your project's logical repository catalog, this repository's alias, guide storage/naming conventions, reusable local commands/services, and optional pinned policy lock.

- **Created by:** `newview init` (or authored by hand).
- **Normative specification:** [spec/v1/CONFIGURATION.md](../../spec/v1/CONFIGURATION.md)

---

## 1. Minimal Single-Repository Config (`newview init`)

```yaml
schemaVersion: 1
project:
  id: my-app
  repositories:
    my-app: {}
repository:
  alias: my-app
```

That 7-line file is 100% self-contained and offline-valid: it uses Newview's frozen `builtin: v1` policy template, discovers guides recursively under `.newview/reviews`, and requires neither network access nor a policy lock file.

> [!NOTE]
> Even without `.newview/config.yaml` on disk, Newview falls back cleanly to `{ builtin: v1 }`, `guidesDir: .newview/reviews`, and implicit alias `default`. Running `newview init` gives your repository a stable `project.id` and `repository.alias`.

---

## 2. Inline Project Catalog vs. Imported Catalog (`project.from`)

Multi-repository teams choose one of two ways to declare `project`:

### Option A: Inline Catalog (Catalog Owner Repository)

```yaml
schemaVersion: 1
project:
  id: reporting
  repositories:
    web: {}                                              # Local-only alias (no public URL needed)
    api:
      remote: https://github.com/acme/reporting-api.git  # Credential-free HTTPS or SSH URL
      provider: github                                   # github | gitlab | azure-devops | generic
      webUrl: https://github.com/acme/reporting-api
    worker:
      remote: git@github.com:acme/reporting-worker.git
  templates:
    backend:
      repo: api                                          # Or `remote: https://...`
      revision: "1111111111111111111111111111111111111111" # Full 40/64-hex commit OID (never branch/tag)
      path: templates/backend-v1.yaml
  settings:
    guideNaming: {mode: suggest, template: "{ticket}-{slug}"}
    signals:
      db-migration: {paths: ["migrations/**"]}
    overrides:
      coverage.pending: {local: warning, ci: error}
repository:
  alias: api
  defaultTemplate: backend
  policyLock:
    lock: .newview/locks/api-v1.yaml
    blob: "59847ebf652f501a44ba854f56803c327f2fa425"
```

### Option B: Imported Catalog (`project.from` in Participant Repositories)

Other repositories (`web`, `worker`) import the catalog from a pinned commit in `api` (single hop—chained `from` indirections are rejected) and **must** commit a local `repository.policyLock` so contributors and offline CI can inspect the resolved catalog without cloning `api`:

```yaml
schemaVersion: 1
project:
  from:
    remote: https://github.com/acme/reporting-api.git
    revision: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
    path: .newview/config.yaml
repository:
  alias: worker
  policyLock:
    lock: .newview/locks/worker-v1.yaml
    blob: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
```

> [!WARNING]
> **Never place local filesystem paths in `project.repositories.<alias>`** (`path` fails schema validation, and `file://` or credentialed URLs are rejected). Local checkout directories belong exclusively in per-user [`clones.yaml`](clones-and-local-state.md#1-clonesyaml-private-clone-directory-map).

---

## 3. Complete `repository` Block Reference

```yaml
repository:
  alias: api
  mode: code                         # `code` (default) or `reviews` (dedicated external reviews repo)
  guidesDir: .newview/reviews        # Repo-relative `/` path (default `.newview/reviews`)
  guideNaming:
    mode: enforce                    # `free` (default) | `suggest` | `enforce`
    pattern: "^PME-[0-9]+(-[a-z0-9-]+)?$" # Linear NFA regex (no backreferences or lookaround)
    template: "{ticket}-{slug}"      # Supports `{ticket}` and `{slug}`
  defaultTemplate: backend           # Key in `project.templates` (omit for frozen builtin v1)
  policyLock:
    lock: .newview/locks/api-v1.yaml
    blob: "59847ebf652f501a44ba854f56803c327f2fa425"

  # Pinned external `.setup.yaml` recipes (`{repo, path, revision}`)
  setups:
    qa:
      repo: api
      path: .newview/setup/qa-services.setup.yaml
      revision: "eb2221c435e2287ad73802b3554ae9a2da9ec6a0"

  # Repository-specific policy detectors, rules, exclusions & permitted severity overrides
  signals:
    auth-middleware:
      paths: ["src/middleware/auth/**"]
      contains: ["authorize("]
  rules:
    - id: api.auth-test
      when: {signal: auth-middleware}
      require: {evidenceKind: test}
      severity: {local: warning, ci: error}
  exclusions:
    - id: generated.openapi
      kind: regenerated
      paths: ["src/gen/**"]
      excludePaths: ["src/gen/handwritten/**"]
      reason: Generated OpenAPI client types
  overrides:
    coverage.pending: {local: warning, ci: error}

  # Catalog of commands, services, tests & fixtures used by `*.setup.yaml`, `tryLocally`, and Hub fallback
  commands:
    check-qa-env:
      run: node --env-file=.env.local scripts/check-qa-env.mjs
      # cwd: services/api            # Optional repo-relative subdirectory
    start-api:
      run: npm run dev:qa
    probe-api:
      run: npm run probe:api
  services:
    api-server:
      startCommand: start-api
      # dependsOn: [redis-local]     # Acyclic service IDs within this repository
  tests:
    auth-suite:
      path: test/auth.test.ts
      command: check-qa-env
  fixtures:
    seed-users:
      path: test/fixtures/users.json
```

---

## 4. Key Validation & Security Invariants

1. **Non-empty maps (`minProperties: 1`):** Optional maps (`setups`, `signals`, `commands`, `services`, `tests`, `fixtures`, `templates`, `overrides`) and arrays (`rules`, `exclusions`) must be omitted when empty.
2. **Linear-time `guideNaming.pattern`:** Compiled by `@newview/core`'s bounded NFA engine (supports literals, `[a-z0-9]`, `()`, `|`, `.`, `?`, `*`, `+`, `{m,n}`, and outer `^`/`$`). Lookarounds and backreferences (`\1`) are rejected so untrusted configs can never trigger ReDoS.
3. **Inert commands during review & CI:** `repository.commands.<id>.run` rejects ASCII control characters and is treated purely as display metadata during `newview check`, CI, and Read-only Hub browsing. Commands execute **only** when a user trusts the checkout and confirms a run in `newview hub` (confined inside `realpathSync(repoRoot)`).
