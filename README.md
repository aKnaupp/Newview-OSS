# Newview

**Review pull requests in the order a human should understand them—not alphabetical file order.**

Git diffs show *what* changed file-by-file, burying design intent across scattered hunks. **Newview** pairs immutable Git objects with a compact, versioned `.newview.yaml` walkthrough so authors and AI agents can guide reviewers step-by-step from motivation → entry point → core logic → edge cases → tests, across one repository or many—100% locally and offline.

[Documentation](docs/README.md) · [Getting Started](docs/getting-started.md) · [Architecture](docs/architecture.md) · [YAML & Config Matrix](docs/yaml-and-configs/README.md) · [v1 Specification](spec/v1/README.md) · [Roadmap](ROADMAP.md)

![Newview Local Review Hub — Guided Walkthrough with Shiki syntax-highlighted diffs and cross-repo steps](docs/assets/hub-walkthrough.png)

| Cross-Repository Coverage & Merge Coordination | Interactive Multi-Repo Architecture Map (`@xyflow/react`) |
| :---: | :---: |
| ![Cross-repository coverage, coordinated participants, and merge order](docs/assets/hub-overview.png) | ![Interactive multi-repository architecture map across web, api, and worker](docs/assets/hub-maps.png) |

---

## Architecture at a Glance

Newview ships as a **single self-contained `@newview/cli` package** (zero runtime `dependencies`, zero native `.node` addons) bundling both the deterministic CLI checker and the hardened `127.0.0.1` **Local Review Hub** (installable in any desktop browser as a PWA):

```mermaid
flowchart LR
  CORE["@newview/core<br/>YAML 1.2 AST · Schemas · Policy · Secrets"] --> GIT["@newview/git<br/>Safe Git · Histogram Diff · Coverage · Runner"]
  CORE --> GH["@newview/github<br/>Internal Host & Queue Adapter"]
  GIT --> IDX["@newview/index<br/>MiniSearch History Index v3"]
  GIT --> ENG["@newview/engine<br/>2-Lane ESM Worker · Walkthrough Model"]
  IDX --> ENG
  ENG --> UI["@newview/ui<br/>React 19 Review Surfaces · Maps · Diffs"]
  ENG --> CLI["@newview/cli<br/>CLI + 127.0.0.1 Local Review Hub PWA"]
  UI --> CLI
```

---

## 60-Second Quickstart

Requires **Node.js `>= 22.14.0`** and **Git**.

### Install & Launch (`@newview/cli`)

```sh
# 1. Install the self-contained CLI globally
npm install -g @newview/cli

# 2. Bootstrap .newview/config.yaml, .gitattributes, and AI agent skills in your repo
newview init --with-skills

# 3. Open the hardened 127.0.0.1 Local Review Hub in your browser
newview hub

# 4. Validate walkthrough coverage & secrets against your local branch or CI target
newview check --draft worktree
```

### Build & Verify from Source

```sh
git clone https://github.com/aKnaupp/Newview-OSS.git
cd Newview-OSS
npm ci
npm run build
npm run notices
npm run verify
node packages/cli/dist/cli.js hub
```

Want a live cross-repository sandbox (`web` → `api` → `worker`) right away?

```sh
node examples/report-export-demo/setup-demo.mjs ./tmp-demo
node packages/cli/dist/cli.js review ./tmp-demo/web ./tmp-demo/web/.newview/reviews/web-export-ui.newview.yaml --clones ./tmp-demo/clones.yaml
```

---

## Key Capabilities

- **[Local Review Hub](docs/features/local-review-hub.md) (`newview hub` / `newview review`):** Hardened `127.0.0.1` HTTP+SSE review app and desktop PWA with isolated **Project Spaces**, chronological **Active branch / History** guide triage, rich `@pierre/diffs` views (`Split`, `Unified`, `Since last review`, `Code only`) with selectable **Pierre / GitHub** syntax themes, interactive **Walkthrough & Architecture Maps**, **Changed Files** (`Tree` / `Flat`), **Signals & Dismissals**, **Local Workbench**, unified **`Ctrl+K` Command Palette**, detached `--daemon` mode, and allowlisted **Open in IDE** deep-links (`VS Code`, `Cursor`, `Antigravity`, `Windsurf`, `Zed`, `IntelliJ`).
- **[Deterministic CLI & CI Gate](docs/features/cli-and-ci-gate.md):** Clean-room Histogram diffing, 100% changed-line and whole-file coverage accounting, `newview select` (`--symbol`, `--symbol-kind`, `--role change|context`), fingerprinted `newview dismiss`, dual-pass credential scanning (`secret.detected`), and read-only GitHub Actions PR + Merge Queue checks.
- **[Multi-Repository & History Index](docs/features/multi-repo-and-history-index.md):** Compose end-to-end flows across repositories (`flows[].sequence`, `coordination`), switch and restore multi-repo checkouts with a crash-safe recovery journal, and query past architectural decisions offline via `MiniSearch` (`newview index build|query`) across squash merges and shifted lines.
- **[Portable AI Agent Skills](docs/features/ai-skills.md):** Self-contained [newview-author](skills/newview-author/SKILL.md) and [newview-review](skills/newview-review/SKILL.md) skills (`agentskills.io` format) for Claude Code, Codex, Antigravity / Gemini CLI, Cursor, and GitHub Copilot, plus one-click redacted **YAML / TOON** context export with local `o200k_base` token counts.

---

## YAML & Configuration File Map

Only `.newview/config.yaml` and a `*.newview.yaml` guide are needed to start; everything else is opt-in ([full matrix & progressive adoption ladder](docs/yaml-and-configs/README.md)):

| File | Scope | Purpose | Guide |
| :--- | :--- | :--- | :--- |
| `.newview/config.yaml` | Tracked in repo | Project catalog, repo alias, guide naming, commands & policy pin | [Repository Config](docs/yaml-and-configs/repository-config.md) |
| `.newview/reviews/*.newview.yaml` | Tracked (or draft) | Ordered PR walkthrough steps, Git blob refs, branches & test links | [Walkthrough Guide](docs/yaml-and-configs/walkthrough-guide.md) |
| `.newview/locks/*.yaml` & `template.yaml` | Tracked in repo | Team review rules, signals, exclusions & blob-pinned snapshots | [Policy & Locks](docs/yaml-and-configs/policy-templates-and-locks.md) |
| `.newview/setup/*.setup.yaml` | Tracked in repo | Multi-service `Test locally` DAG & readiness probes | [Setup & Workbench](docs/yaml-and-configs/local-setup-and-workbench.md) |
| `.newview/workbench.yaml` | Tracked in repo | Hub companion actions, `.newview-packs` selectors & self-restart | [Setup & Workbench](docs/yaml-and-configs/local-setup-and-workbench.md) |
| `clones.yaml` & `hub-workspace.json` | Per-user local | Private clone directory mappings, Project Spaces & session state | [Clones & Local State](docs/yaml-and-configs/clones-and-local-state.md) |

---

## Documentation & Community

- **Practical Guides & References:** [Documentation Index](docs/README.md) · [Getting Started & Troubleshooting](docs/getting-started.md) · [CLI & CI Gate](docs/features/cli-and-ci-gate.md) · [Local Review Hub](docs/features/local-review-hub.md)
- **Normative Specification:** [v1 Format Specification](spec/v1/README.md) · [Worked Examples](spec/v1/examples/README.md) · [Format Measurements](spec/v1/FORMAT-MEASUREMENTS.md)
- **Governance & Security:** [Contributing](CONTRIBUTING.md) · [Roadmap](ROADMAP.md) · [Security Policy](SECURITY.md) · [Code of Conduct](CODE_OF_CONDUCT.md)

Licensed under [Apache-2.0](LICENSE) · [Notices](NOTICE) · [Third-Party Notices](THIRD_PARTY_NOTICES.txt)
