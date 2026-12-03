# AGENTS.md — Newview Repository Map

Newview is an offline-first v1 walkthrough specification, deterministic Git diff/coverage/policy verifier, authoring and review CLI (`@newview/cli`), and hardened loopback Local Review Hub (`127.0.0.1`) for reviewing pull requests and multi-repository changes along execution flows rather than alphabetical file lists. Requires **Node.js >= 22.14.0** and **Git >= 2.38**.

## 1. Strict 7-Package Dependency DAG

Package dependencies and `import`/`export` specifiers across `packages/*/src/**` are mechanically enforced in `<1s` by `npm run harness:check`:

```text
@newview/core        (0 internal deps — strict YAML 1.2, Ajv 2020-12 loadV1, JCS fingerprints, secret scan, policy)
  ├── @newview/git     (core — hardened shell:false Git exec, histogram diffs, lines-v1 relocation, coverage, runner)
  ├── @newview/github  (core — private:true standalone GitHub PR/merge-queue adapter; decoupled from engine/ui/cli)
  └── @newview/index   (core, git — atomic MiniSearch history index builder, query engine, and cache pruner)
        └── @newview/engine  (core, git, index — walkthrough model, authoring core, ./protocol types, 2-lane worker)
              └── @newview/ui  (core + @newview/engine/protocol ONLY — browser React 19 UI & CSS tokens; zero node:*)
                    └── @newview/cli  (bundles workspace deps via esbuild into dist/; ZERO runtime dependencies)
```

- Internal workspace packages (`core`, `git`, `github`, `index`, `engine`, `ui`) are `"private": true`; only `@newview/cli` is published to npm.
- Never import across packages via relative escapes (`../../packages/*/src/...`); always import workspace specifiers respecting the DAG above.

## 2. Workspace Layout & Key Entrypoints

| Path | Responsibility |
| --- | --- |
| `packages/core/src/` | Strict YAML 1.2 parser, Draft 2020-12 `loadV1` validator, JCS/SHA-256 digests, secret redaction, policy locks, context encoding. |
| `packages/git/src/` | Safe `git` runner, tree/blob histogram diffs, `lines-v1` anchor relocation, net-diff coverage, checkout journal, local setup runner. |
| `packages/github/src/` | Private GitHub REST PR lookup and merge-queue manifest verification (`@octokit/core`). |
| `packages/index/src/` | Atomic `MiniSearch` history index generations, line/symbol/text/decision queries, and safe cache pruning. |
| `packages/engine/src/` | Walkthrough state machine, authoring core, `./protocol` wire contracts, and dual-lane worker runtime. |
| `packages/ui/src/` | Browser-only React 19 components (`HubApp`, `WalkthroughApp`, `DiffCard`, maps, `CommandPalette`) and `--nv-*` CSS tokens. |
| `packages/cli/src/` | Fast-path `newview` CLI entrypoint, subcommand handlers, loopback HTTP/SSE Hub host (`hub/`), and browser SPA entry (`hub/web/`). |
| `skills/` | Canonical AAIF Agent Skills (`newview-author`, `newview-review`) mirrored to `.agents/skills/` and `.claude/skills/`. |
| `spec/v1/` | Frozen v1 specification Markdown contracts, Draft 2020-12 `.schema.json` files, examples, and conformance fixtures. |
| `scripts/` & `test/` | Build/tarball/notice/harness verifiers (`scripts/*.mjs`) and Node `node:test` suites (`test/*.test.mjs`, `packages/*/test/*.test.mjs`). |

## 3. Canonical Commands

| Command | Purpose |
| --- | --- |
| `npm ci` | Install locked workspace dependencies cleanly. |
| `npm run harness:check` | Fast (`<1s`) mechanical backpressure: package DAG, browser isolation, skill parity, and `.md` links. |
| `npm run skills:sync` | Mirror canonical `skills/*` byte-for-byte (LF) into `.agents/skills/` and `.claude/skills/`. |
| `npm run build` | Build all 7 workspace packages and bundle `@newview/cli` + Hub web assets into `packages/cli/dist/`. |
| `npm run notices` | Regenerate `THIRD_PARTY_NOTICES.txt` from `esbuild` metafiles (run after `npm run build` when deps/bundles change). |
| `npm run typecheck` | Run TypeScript project-reference checks and browser web (`tsconfig.web.json`) typechecks. |
| `npm run test:only` | Run root conformance/integration tests (`test/*.test.mjs`) and package tests (`packages/*/test/*.test.mjs`). |
| `npm run verify` | Full pre-PR verification gate (`harness:check` -> `build` -> `typecheck` -> `test:only`). |
| `node packages/cli/dist/cli.js <cmd>` | Run the local built CLI (`check`, `diff`, `select`, `dismiss`, `outline`, `step`, `context`, `hub`, `review`). |

Targeted test iteration: `node --test test/<name>.test.mjs` (build `@newview/core` or `@newview/cli` first when the test imports `dist/`).

## 4. Architectural & Security Invariants

1. **Hardened Git execution (never spawn ad-hoc `git`):**
   - Never call `child_process.exec` or shell-interpolated `git`. Route all Git invocations through `@newview/git` (`resolveGitBinaryStrict`, `shell: false`, explicit argument arrays).
   - Reject leading `-` on ref/branch/remote/OID inputs, pass `--end-of-options` only on subcommands verified to support it (`--` before paths on `git blame`), enforce `GIT_NO_LAZY_FETCH=1`, set `GIT_OPTIONAL_LOCKS=0` on read-only probes, and set `NoDefaultCurrentDirectoryInExePath=1` on Windows.
2. **Strict browser isolation & neutral theme tokens:**
   - Browser sources (`packages/ui/src/**`, `packages/cli/src/hub/web/**`) must **never** import `node:*` built-ins, `@newview/git`, `@newview/index`, `@newview/github`, or the `@newview/engine` runtime root — import only `@newview/engine/protocol`, `@newview/core`, and `@newview/ui`.
   - Never emit legacy `--vscode-*` CSS variables or `.codicon` classes; use `--nv-*` tokens from `@newview/ui/styles/tokens.css`. Keep `"sideEffects": ["*.css"]` in `packages/ui/package.json`.
3. **Self-contained `@newview/cli` package:**
   - `packages/cli/package.json` must ship with **zero** runtime `dependencies` (`peerDependencies` and `optionalDependencies` also empty), zero `.map` or `.node` files, and externalized lazy `./o200kTokenizer.cjs` alongside the worker and `dist/hub-web/` bundle.
4. **Canonical Agent Skills (`skills/` -> mirrors):**
   - Edit `newview-author` and `newview-review` **only** in canonical `skills/{newview-author,newview-review}/`, then run `npm run skills:sync`.
   - Every relative link inside `skills/<name>/**` must resolve strictly inside `skills/<name>/` (zero `../` escapes) so skills work standalone when installed into external repositories via `newview init --with-skills` or `newview init --skills-only`.
5. **Loopback Hub, path confinement, and secret safety:**
   - The Local Review Hub binds exclusively to loopback (`127.0.0.1` / `::1`), sets `Cross-Origin-Resource-Policy: same-origin`, and validates `Origin` on browser `POST` routes (keeping CLI `/api/open` and `/api/shutdown` `Origin`-free).
   - Confine repository and runner paths beneath `realpathSync(root)` segment-by-segment (fail-closed on escaping or dangling symlinks), and scan/redact credentials before writing YAML or emitting diagnostics.
6. **LF line endings:**
   - Save all source, JSON, YAML, Markdown, CSS, and script files with LF (`\n`) line endings.

## 5. Non-Obvious Build & Schema Gotchas

- **Frozen 6 v1 `DOCUMENT_KINDS`:** `@newview/core` freezes the 6 core document kinds (`config`, `template`, `lock`, `guide`, `setup`, `clones`); Hub companion schemas (such as `.newview/workbench.yaml`) live under `spec/v1/hub/` outside `DOCUMENT_KINDS`.
- **YAML `minItems: 1` rule:** Optional guide collections (`questions`, `decisions`, `flows`, `evidence`, `classifications`, `signals`, `exclusions`, `scenarios`, `tryLocally`, `reverts`, `tags`, `refs`) reject empty `[]` / `{}` — omit unused keys completely.
- **CLI `esbuild` vs `tsc`:** `packages/cli/tsconfig.json` uses `"emitDeclarationOnly": true` so `tsc` never overwrites `esbuild`'s self-contained `packages/cli/dist/{index.js,cli.js}` bundles or injects `.map` files into the published tarball.
- **Tarball & third-party notices:** Whenever bundled dependencies in `@newview/cli`, `@newview/engine`, or `@newview/ui` change, run `npm run build` followed by `npm run notices`, and verify the packed tarball via `node scripts/verify-hub-bundle.mjs <tgz> --smoke-worker --smoke-hub`.
- **Git 2.45+ `reftable` & worktrees:** Never assume `.git/HEAD` or `.git/packed-refs` are the only ref files — handle `refs/heads` `0000...` stubs (`reftable/tables.list`) and resolve shared metadata via `commonGitDir`.

## 6. Progressive Disclosure Map (Read Only What Your Task Needs)

- **Practical Documentation Index:** [docs/README.md](docs/README.md) — overview and navigation across tutorials, feature guides, and config references.
- **System & Package Architecture:** [docs/architecture.md](docs/architecture.md) — module boundaries, 2-lane worker runtime, Git profiles, Hub security, and caching.
- **YAML & Config Master Matrix:** [docs/yaml-and-configs/README.md](docs/yaml-and-configs/README.md) — every `.newview/*` file, schema, and adoption step (`config.yaml`, `*.newview.yaml`, locks, `*.setup.yaml`, `workbench.yaml`, `clones.yaml`).
- **CLI, CI Gate & Hub Guides:** [docs/features/cli-and-ci-gate.md](docs/features/cli-and-ci-gate.md), [docs/features/local-review-hub.md](docs/features/local-review-hub.md), and [docs/features/ai-skills.md](docs/features/ai-skills.md).
- **Normative v1 Specification & Schemas:** [spec/v1/README.md](spec/v1/README.md) — frozen v1 contracts, JSON Schema Draft 2020-12 definitions (`spec/v1/**/*.schema.json`), and conformance vectors.
- **Bundled Agent Skills:** [skills/newview-author/SKILL.md](skills/newview-author/SKILL.md) (walkthrough authoring & verification) and [skills/newview-review/SKILL.md](skills/newview-review/SKILL.md) (read-only audit & private review Q&A).
