# Newview Roadmap

This document tracks shipped milestones and upcoming phases for Newview.

> **Philosophy:** Newview is local-first, Git-backed, and licensed under [Apache-2.0](LICENSE) with zero mandatory cloud services, zero runtime npm dependencies in `@newview/cli`, and automated Linux and Windows verification on every commit. Walkthrough guides (`.newview/reviews/*.newview.yaml`) are optional and encouraged for substantial pull requests.

---

## Architectural Invariants

1. **Single self-contained distribution (`@newview/cli`):** Bundles the CLI, 2-lane ESM worker (`dist/newviewWorker.js`), lazy tokenizer (`dist/o200kTokenizer.cjs`), bundled skills, and hardened `127.0.0.1` Local Review Hub PWA with zero external runtime `dependencies` and zero native `.node` binaries.
2. **100% OSI-approved permissive supply chain:** Every bundled dependency is verified against a strict permissive SPDX allowlist (`MIT`, `Apache-2.0`, `BSD-2-Clause`, `BSD-3-Clause`, `ISC`, `0BSD`, `BlueOak-1.0.0`, `CC0-1.0`, `Python-2.0`, `Unlicense`, `Zlib`) in [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt)—zero `CC-BY-4.0`, copyleft, or source-available exceptions.
3. **No silent repository code execution:** Untrusted checkouts and Read-only sessions never invoke Git hooks, clean/smudge filters, external diff drivers, or local commands without explicit per-repository trust and generation-fenced 2-phase confirmation ([SECURITY.md](SECURITY.md), [spec/v1/HUB.md](spec/v1/HUB.md)).
4. **Frozen v1 core contracts:** The six v1 schemas (`guide`, `config`, `clones`, `template`, `lock`, `setup`) maintain strict historical readability across tool upgrades ([spec/v1/COMPATIBILITY.md](spec/v1/COMPATIBILITY.md)), while Hub-specific ergonomics evolve cleanly via companion files such as [spec/v1/hub/workbench.schema.json](spec/v1/hub/workbench.schema.json).

---

## Milestone Summary

| Phase | Status | Focus | Highlights |
| :---: | :---: | :--- | :--- |
| **v1.0** | Shipped | **Core Specification, Safe Git, Index & CI Gate** | Six frozen Draft 2020-12 schemas, `@newview/core`, `@newview/git`, `@newview/index`, `@newview/github`, `@newview/cli`, multi-repo `flows[].sequence`, crash-safe checkout journal, `Test locally` DAG runner, `MiniSearch` history index, and attested release pipeline. |
| **1** | Shipped | **Bootstrap & Actionable Diagnostics** | `newview init` (`--with-lock`, `--with-skills`, `--skills-only`), `policy lock --pin`, minimal offline config, and line-accurate YAML/schema/semantic diagnostics. |
| **2** | Shipped | **Shared Engine, UI & Core Performance** | Single-pass `parseAndScanV1`, persistent `GitBatchSession`, clean-room TypeScript Histogram diff, bare-repo reads, `@newview/engine` + `@newview/ui`, 2-lane worker, 2-phase progressive walkthrough loading, and immutable `walkthrough/v1` disk cache. |
| **3** | Shipped | **Local Review Hub & Reviewer Visibility** | Consolidated around `@newview/cli` + hardened `127.0.0.1` Local Review Hub PWA (`newview hub` / `newview review`), `newview dismiss`, `SignalsPanel`, all 9 whole-file events, `ChangedFilesView`, sanitized Markdown preview, Fork Return navigation, `select --role context`, and allowlisted IDE deep-links. |
| **4A** | Shipped | **Hub Daily Driver & OSS Release Readiness** | **4A-1:** Instant LRU guide switching, persistent workspaces, `--daemon` mode, PWA session + `Lock`. **4A-2:** Isolated **Project Spaces** (`hub-workspace.json` v2), chronological **Active branch / History** triage with test badges, `.newview/workbench.yaml` Local Workbench, and same-port Hub self-restart. **4A-3 & OSS Polish:** Searchable/collapsible sidebar, `⚙ Settings` popover with **Pierre / GitHub** diff themes, unified `Ctrl+K` Command Palette (`Quick Jump` + worker `index.query`), `Code only` mode, `Tree`/`Flat` changed files, jumpable `[YAML L123]` drawer, ESM `newviewWorker.js`, Git 2.45+ `reftable` support, `newview --version`, self-contained Agent Skills + AI Harness (`npm run harness:check`), and npm OIDC Trusted Publishing. |
| **4B** | Planned | **Zero-YAML Branch Explorer & Standalone Setup Hub** | Browse live branch/worktree diffs in `newview hub` without a guide, interactive branch/base switcher, standalone `.newview/setup/*.setup.yaml` runner view, and inline Hub authoring helpers. |
| **5** | Planned | **Living Feature Flows (Multi-Repo)** | `.newview/flows/*.flow.yaml` (`kind: flow`) for durable cross-repository feature journeys without PR diff boilerplate, `handoff` + `returnsTo` call-stack playback, live `HEAD` anchor relocation (`Synced / Relocated / Drifted / Missing`), `newview flow` CLI, and branch blast-radius alerts. |
| **6** | Planned | **Cross-Repo Architecture Compiler & Workspace Brain** | Automatic system topology assembled from `.flow.yaml` contracts and PR guides, 3-level semantic zoom (**Repos → Components/Domains → Feature Journey**) with Code Peek Drawer, and unified search across Flows, Contracts, Symbols, Files, and Historical Decisions. |
| **7** | Planned | **Compact Edition 2, PR Inbox & Flow-First NDD** | Compact walkthrough storage (`edition: 2` with full v1 compatibility), drop-in reusable GitHub Action, GitHub PR Inbox backed by private bare mirrors, and **Flow-First Feature Planning (NDD)** projecting planned changes onto Living Flows prior to implementation. |

---

## Upcoming Phases in Detail

### Phase 4B: Zero-YAML Branch Explorer & Standalone Local Setup Hub
- **Zero-YAML Branch / Worktree Explorer:** Open any Git repository in `newview hub` and immediately inspect commit or working-tree diffs in `ChangedFilesView` with a base/head branch selector and 1-click walkthrough skeleton creation.
- **Dedicated Local Setup View:** Inspect, launch, and stop `.newview/setup/*.setup.yaml` service DAGs independently of PR walkthroughs, with declarative environment prerequisite checks (`newview setup check`).
- **Inline Hub Authoring:** Expose `@newview/engine` authoring primitives (manual exclusions, classifications, step reordering, and targeted YAML edits) directly in the Hub UI.

### Phase 5: Living Feature Flows Multi-Repo
- **Living Flow Contract (`.newview/flows/*.flow.yaml`):** Single-state `lines-v1` code references across repositories (`ui`, `endpoint`, `service`, `db`, `worker`) with round-trip `handoff` and `returnsTo` navigation.
- **Deterministic Maintenance:** `newview flow check` and `newview flow sync --write` re-pin shifted line numbers cleanly against `HEAD` with zero LLM tokens, while surfacing *Affected Living Flows* when an active branch modifies anchored code.

### Phase 6: Automatic Cross-Repo Architecture Builder & Universal Workspace Brain
- **Architecture Compiler:** Stitches cross-repository handoffs, HTTP/event contracts, and component boundaries into an interactive 3-level React Flow map with a slide-over **Code Peek Drawer** and **Open in IDE**.
- **Unified Workspace Search:** Extends `@newview/index` to query Living Flows, Components, Symbols, and Historical PR Decisions (`git blame` + squash-merge snapshots) from one instant `Ctrl+K` palette.

### Phase 7: Compact Storage, Ecosystem Action, PR Inbox & Flow-First NDD
- **Compact Walkthrough Edition (`edition: 2`):** Reduces tracked YAML size on large PRs while preserving Git delta readability, secret scanning, and full v1 playback.
- **GitHub Action & PR Inbox:** Reusable GitHub Action with shallow-clone auto-deepening, plus optional `@newview/github` Device Flow PR Inbox fetching PR refs into isolated OS-cache bare mirrors.
- **Flow-First Newview Driven Development (NDD):** Annotate planned feature steps and feature-flag branches directly onto existing Living Flows before coding, giving human reviewers and AI coding agents verified architectural context.
