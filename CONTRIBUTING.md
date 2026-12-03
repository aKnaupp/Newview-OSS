# Contributing to Newview

Thank you for contributing to Newview! This guide covers local setup, daily verification commands, architecture guardrails, walkthrough conventions, cross-platform CI requirements, and licensing rules.

- **Documentation hub:** [docs/README.md](docs/README.md) · [Architecture](docs/architecture.md)
- **Normative v1 specification:** [spec/v1/README.md](spec/v1/README.md) · [Compatibility guarantees](spec/v1/COMPATIBILITY.md)
- **Community & security:** [Code of Conduct](CODE_OF_CONDUCT.md) · [Security Policy](SECURITY.md)

---

## Prerequisites

- **Node.js** `>= 22.14.0` (CI runs on Node.js 24 across Ubuntu and Windows)
- **npm** `>= 10`
- **Git** `>= 2.39`

---

## Development Setup & Canonical Commands

Clone the repository and run the full verification pipeline from the repository root:

```sh
git clone https://github.com/aKnaupp/Newview-OSS.git
cd Newview-OSS
npm ci
npm run verify
```

| Command | Purpose |
| :--- | :--- |
| `npm run verify` | **Primary pre-PR gate:** runs `harness:check`, `build`, `typecheck`, and `test:only`. |
| `npm run harness:check` | Sub-second mechanical check enforcing the 7-package dependency DAG, browser bundle isolation, skill mirror parity, and relative Markdown link/heading integrity (`node scripts/check-harness.mjs`). |
| `npm run build` | Builds all workspaces (`core` → `git` → `index` → `github` → `engine` → `ui` → `cli`) and bundles the Local Review Hub web assets + ESM worker. |
| `npm run typecheck` | Runs TypeScript project-reference checks (`tsc -b`) plus browser tsconfig verification (`packages/cli/tsconfig.web.json`). |
| `npm run test:only` | Runs the complete conformance and unit test suite (`test/*.test.mjs` and `packages/*/test/*.test.mjs`) without rebuilding. |
| `npm run test:spec` | Builds `@newview/core` and runs top-level specification conformance tests (`test/*.test.mjs`). |
| `npm run skills:sync` | Mirrors canonical `skills/{newview-author,newview-review}` into `.agents/skills/` and `.claude/skills/` with LF normalization (`node scripts/sync-skills.mjs`). |
| `npm run notices` | Regenerates [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt) from `@newview/cli` esbuild metafiles (must run **after** `npm run build`). |
| `npm run measure` | Recomputes YAML / TOON / JSON byte and `o200k_base` token tables verified against [spec/v1/FORMAT-MEASUREMENTS.md](spec/v1/FORMAT-MEASUREMENTS.md). |

### Dogfooding the Local CLI & Local Review Hub

```sh
# Launch the Local Review Hub directly from your local build
node packages/cli/dist/cli.js hub

# Build, pack into .newview-packs/, and smoke-test the zero-node_modules tarball
node scripts/pack-local-cli.mjs
node scripts/verify-hub-bundle.mjs .newview-packs/newview-cli-0.1.0.tgz --smoke-worker --smoke-hub
```

When opening this repository inside `newview hub`, the **Local workbench** ([.newview/workbench.yaml](.newview/workbench.yaml)) provides one-click actions for `Run Full Verify`, `Run Test Suite`, `Build & Pack Local CLI`, `Install Local CLI`, and `Verify Hub Bundle`.

---

## Pull Request Workflow & Walkthrough Guides

1. **Focused branches:** Branch from `main` and keep implementation, unit/regression tests, and documentation updates together in one reviewable pull request. Keep all repository prose, comments, and fixtures in English with LF (`\n`) line endings (enforced by [.gitattributes](.gitattributes)).
2. **Walkthrough guides (`.newview/reviews/*.newview.yaml`):**
   - Walkthrough guides are **optional**—strongly encouraged for multi-file features, security hardening, or cross-package refactors, and unnecessary for small bug fixes, typos, or documentation tweaks.
   - CI (`guide-check` in [.github/workflows/ci.yml](.github/workflows/ci.yml)) **always** validates [.newview/config.yaml](.newview/config.yaml) and `.newview/locks/*.yaml`, and runs `newview check --env ci` automatically whenever a PR adds or modifies `.newview/reviews/*.newview.yaml`.
   - You can draft a guide with [skills/newview-author/SKILL.md](skills/newview-author/SKILL.md) and audit it with [skills/newview-review/SKILL.md](skills/newview-review/SKILL.md).
3. **Editing Agent Skills:** Edit skill files **only** under canonical `skills/newview-author/` and `skills/newview-review/`, then run `npm run skills:sync`. Skills must remain 100% self-contained (zero `../` links escaping a skill folder) so `newview init --with-skills` works in external repositories.
4. **Specification & schema changes:** The six v1 document schemas (`guide`, `config`, `clones`, `template`, `lock`, `setup`) are frozen for edition 1 per [spec/v1/COMPATIBILITY.md](spec/v1/COMPATIBILITY.md). Bug fixes or behavioral clarifications must include executable conformance tests under `test/`.

---

## Cross-Platform Linux & Windows Requirements

CI runs the **full** verification pipeline—`harness:check`, `build`, `typecheck`, `test:only`, `notices`, `npm pack -w @newview/cli`, and `verify-hub-bundle.mjs --smoke-worker --smoke-hub`—on both `ubuntu-latest` and `windows-latest`:

- Never invoke `git` via shell string interpolation; use `@newview/git` helpers (`shell: false`, explicit `--` / `--end-of-options` separators, `NoDefaultCurrentDirectoryInExePath=1`).
- Normalize repository-relative Git paths to forward slashes (`/`) while using `canonicalizeFsPath` / `realpathSync` for host filesystem confinement checks on Windows drive letters and junctions.
- Avoid `Atomics.wait` on main HTTP threads and handle transient Windows `EPERM`/`EBUSY` file locks on atomic cache/state renames.

---

## Licensing & Third-Party Dependency Policy

Contributions are accepted under the [Apache License, Version 2.0](LICENSE).

Every package bundled into `@newview/cli` or the Local Review Hub is audited automatically from esbuild metafiles by `scripts/generate-notices.mjs` (`npm run notices`) and recorded with full upstream license texts in [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt):

- **Strict 100% OSI-approved permissive SPDX allowlist:** Bundled dependencies must use an approved permissive SPDX license (`MIT`, `MIT-0`, `ISC`, `BSD-2-Clause`, `BSD-3-Clause`, `Apache-2.0`, `0BSD`, `BlueOak-1.0.0`, `CC0-1.0`, `Python-2.0`, `Unlicense`, `Zlib`, or `WTFPL`).
- **Zero non-code, copyleft, or source-available exceptions:** `CC-BY-4.0` (including `@vscode/codicons`, which is banned), `UNLICENSED`, `GPL*`, `LGPL*`, `AGPL*`, `BUSL*`, `SSPL*`, and native `.node` addons are strictly rejected by CI (`git diff --exit-code THIRD_PARTY_NOTICES.txt` and `scripts/verify-hub-bundle.mjs`).
- Whenever you add, upgrade, or remove a workspace dependency affecting `@newview/cli` or `@newview/ui`, run `npm run build && npm run notices` and commit the updated `THIRD_PARTY_NOTICES.txt`.
