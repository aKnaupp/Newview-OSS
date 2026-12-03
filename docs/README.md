# Newview Documentation

Welcome to the practical documentation for **Newview**—a local-first, Git-backed code walkthrough tool, CLI verifier, and localhost **Local Review Hub** (`newview hub` / `newview review`).

---

## Navigation Compass

### 1. Tutorials & Architecture (Start Here)
- **[Getting Started & Troubleshooting](getting-started.md)** — End-to-end 5-minute walkthrough: initialize a repo, author your first `.newview.yaml` guide, explore it in the Local Review Hub, run CI verification, and troubleshoot common questions (`127.0.0.1` vs `localhost`, Read-only vs Trusted mode, `secret.detected`, `--draft` vs `--env ci`).
- **[Architecture & Security Model](architecture.md)** — How the 7 workspace packages fit together, the 2-lane ESM worker (`newviewWorker.js` + lazy `o200kTokenizer.cjs`), Git safety profiles (A/B/C), Hub loopback/CSP/Origin defenses, and multi-tier caching.

### 2. Feature Guides & Operational Reference
- **[Local Review Hub](features/local-review-hub.md)** — Project Spaces, chronological Active/History triage, diff modes (`Split`, `Unified`, `Since last review`, `Code only`) & syntax themes (`Pierre` / `GitHub`), Walkthrough & Architecture maps, Changed Files (`Tree` / `Flat`), Signals & Dismissals, Local Workbench, `Ctrl+K` Command Palette, `--daemon`, PWA, and IDE deep-links.
- **[CLI & GitHub CI Gate](features/cli-and-ci-gate.md)** — Every `newview` command and flag (`--version`, `hub`, `review`, `init`, `check`, `dismiss`, `policy`, `diff`, `select`, `outline`, `step`, `context`, `index`), exit codes, `apiVersion: 1` JSON envelopes, GitHub Actions PR + Merge Queue gating, and npm OIDC Trusted Publishing.
- **[Multi-Repository Walkthroughs & History Index](features/multi-repo-and-history-index.md)** — Cross-repository `flows[].sequence` & `coordination`, crash-safe checkout switching (`checkout-journal.json`), offline `MiniSearch` decision history (`index build|query|prune`), and `git blame` correlation.
- **[AI Agent Skills](features/ai-skills.md)** — Authoring and auditing guides with `newview-author` and `newview-review` across Claude Code, Codex, Antigravity / Gemini CLI, Cursor, and GitHub Copilot, plus `newview init --with-skills` / `--skills-only`.

### 3. YAML & Configuration Reference
- **[Master YAML & State File Matrix](yaml-and-configs/README.md)** — 1-page comparison table of all 10 tracked YAML and local runtime files, plus a **4-Step Progressive Adoption Ladder**.
- **[Walkthrough Guide (`*.newview.yaml`)](yaml-and-configs/walkthrough-guide.md)** — Minimal 15-line guide → complete annotated guide covering `steps`, `refs`, `anchors`, `flows`, `branch`, `evidence`, `classifications`, `signals`, `exclusions`, `tryLocally`, `coordination`, `architecture`, `decisions`, `reverts`, `corrects`, and common `minItems: 1` gotchas.
- **[Repository Configuration (`.newview/config.yaml`)](yaml-and-configs/repository-config.md)** — Inline `project` vs imported `project.from` catalogs, `repository` settings, `guideNaming` patterns, `commands`, `services`, `tests`, and `fixtures`.
- **[Policy Templates & Locks (`template.yaml` & `.newview/locks/*.yaml`)](yaml-and-configs/policy-templates-and-locks.md)** — Signals, conditional rules, exclusions, severities, `origins` provenance, and Git blob SHA pinning.
- **[Local Setup Recipes & Workbench (`*.setup.yaml` & `.newview/workbench.yaml`)](yaml-and-configs/local-setup-and-workbench.md)** — Multi-service `Test locally` DAGs & readiness probes, Hub `.newview/workbench.yaml` actions & `NEWVIEW_ACTION_PARAM_*` selectors, and a side-by-side comparison table disambiguating `config.yaml#repository.commands` vs `*.setup.yaml` vs `.newview/workbench.yaml`.
- **[Private Clones & Local State (`clones.yaml`, `hub-workspace.json`, `hub.json`)](yaml-and-configs/clones-and-local-state.md)** — Per-OS paths, alias precedence, Project Space persistence, crash-safe checkout journals, and single-instance Hub runtime coordination.

---

## `docs/` vs. `spec/v1/` — Which Should I Read?

Newview keeps practical user/contributor documentation separate from its frozen format specification:

| Directory | Audience & Goal | Change Policy |
| :--- | :--- | :--- |
| **[`docs/`](README.md)** *(you are here)* | **Users, adopters, and contributors.** Tutorials, UI/CLI feature guides, practical YAML cheat sheets, CI recipes, and troubleshooting. | Evolves continuously with `@newview/cli` and Local Review Hub releases. |
| **[`spec/v1/`](../spec/v1/README.md)** | **Implementers, auditors, and conformance tests.** Normative v1 grammar, JSON Schema Draft 2020-12 contracts, RFC 8785 `lines-v1` / `step-v1` digest vectors, and reproducible token measurements. | Core v1 document kinds (`guide`, `config`, `clones`, `template`, `lock`, `setup`) are **frozen** for historical compatibility ([spec/v1/COMPATIBILITY.md](../spec/v1/COMPATIBILITY.md)). |
