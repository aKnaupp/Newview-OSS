# YAML & Configuration Files Reference

Newview uses small, versioned YAML files (`schemaVersion: 1`) for repository configuration, code walkthroughs, policy locks, and local developer workflows—paired with private per-user files outside the repository for machine-specific paths and session state.

> **Golden rule:** You only need **`.newview/config.yaml`** (bootstrapped in 1 second via `newview init`) and a **`*.newview.yaml`** walkthrough guide on Day 1. Every other file is 100% optional and adopted only when your workflow benefits from it.

---

## 1-Page Master File Matrix

| Path | Needed on Day 1? | Tracked in Git? | Created By | Schema | Purpose |
| :--- | :---: | :---: | :--- | :--- | :--- |
| **[`.newview/config.yaml`](repository-config.md)** | **Yes** *(optional fallback to built-in defaults)* | **Yes** | `newview init` or author | [`config.schema.json`](../../spec/v1/config.schema.json) (`urn:newview:schema:v1:config`) | Declares `project` catalog (or `project.from` pin), `repository.alias`, `guidesDir`, `guideNaming`, `commands`/`services`, and optional `policyLock` pin. |
| **[`.newview/reviews/*.newview.yaml`](walkthrough-guide.md)** | **Yes** *(per guided PR or local draft)* | **Yes** *(or untracked draft)* | Author or `newview-author` skill | [`guide.schema.json`](../../spec/v1/guide.schema.json) (`urn:newview:schema:v1:guide`) | Ordered walkthrough steps, Git blob & file-event `refs`, `lines-v1` anchors, branches, test `evidence`, `classifications`, `tryLocally`, and cross-repo `flows`. |
| **[`templates/*.yaml`](policy-templates-and-locks.md#1-team-policy-templates-templateyaml)** | No | **Yes** *(in team standards repo)* | Team / repo maintainers | [`template.schema.json`](../../spec/v1/template.schema.json) (`urn:newview:schema:v1:template`) | Reusable organization/team policy defining automatic `signals`, conditional `rules`, `coverage`/`openQuestions` severities, and `exclusions`. |
| **[`.newview/locks/*.yaml`](policy-templates-and-locks.md#2-pinned-policy-locks-newviewlocksyaml)** | No *(required only with `project.from`)* | **Yes** | `newview policy lock --out ... --pin` | [`lock.schema.json`](../../spec/v1/lock.schema.json) (`urn:newview:schema:v1:lock`) | Immutable, Git-blob-SHA-pinned snapshot of assembled effective policy, catalog, overrides, and JSON Pointer `origins` for 100% offline verification. |
| **[`.newview/setup/*.setup.yaml`](local-setup-and-workbench.md#1-reusable-local-setup-recipes-setupyaml)** | No | **Yes** | Team / repo maintainers | [`setup.schema.json`](../../spec/v1/setup.schema.json) (`urn:newview:schema:v1:setup`) | Multi-service `Test locally` DAG (`groups`, `.env` prerequisites, `needs` edges, and `log`/`command`/`manual` readiness probes) referenced by guides. |
| **[`.newview/workbench.yaml`](local-setup-and-workbench.md#2-local-workbench-newviewworkbenchyaml)** | No | **Yes** | Repo maintainers | [`hub/workbench.schema.json`](../../spec/v1/hub/workbench.schema.json) (`urn:newview:schema:v1:hub:workbench`) | Hub companion config (outside frozen 6 v1 `DOCUMENT_KINDS`) defining repeatable repo actions, `artifact-file`/`enum` dropdowns, and CLI self-restart helpers. |
| **[`clones.yaml`](clones-and-local-state.md#1-clonesyaml-private-clone-directory-map)** | No *(multi-repo only)* | **Never** *(OS user config dir)* | Developer or Hub **Clone / Choose** dialog | [`clones.schema.json`](../../spec/v1/clones.schema.json) (`urn:newview:schema:v1:clones`) | Maps logical repository aliases (`web`, `api`, `worker`) to private absolute checkout paths on your machine. |
| **[`hub-workspace.json`](clones-and-local-state.md#1-hub-workspacejson-project-spaces--session-state)** | Auto | **Never** *(OS user config dir, `0o600`)* | `newview hub` automatically | Internal (`version: 2`) | Persists Project Spaces, open/recent repos, active guide & reading scroll state, UI preferences, and opt-in repository trust bindings. |
| **[`checkout-journal.json`](clones-and-local-state.md#2-checkout-journaljson-crash-safe-recovery-journal)** | Auto | **Never** *(OS user config dir, `0o600`)* | `CheckoutManager` during branch switch | Internal | Records original branches, detached OIDs, and temporary stashes so interrupted multi-repo reviews restore cleanly without data loss. |
| **[`hub.json` & `hub.lock`](clones-and-local-state.md#3-hubjson-hublock--hub-restart-handoffjson)** | Auto | **Never** *(OS runtime dir, `0o600`)* | Running `newview hub` server | Internal | Single-instance loopback port discovery, `instanceToken` for `/api/open` & `/api/shutdown`, and short-lived token handoff across Hub self-restarts. |

---

## 4-Step Progressive Adoption Ladder

### Step 1: Solo Local Exploration (30 Seconds)
- **Files added:** `.newview/config.yaml` (+ `.gitattributes` collapse rule and optional `.agents/skills` / `.claude/skills`).
- **Command:** `newview init --with-skills && newview hub`
- **What you get:** Author local `.newview.yaml` drafts for complex branches using `newview-author`, read diffs in narrative order in the Local Review Hub, and verify drafts with `newview check --draft worktree`—zero CI changes or team buy-in needed.

### Step 2: Repeatable Contributor Guides & Local Workbench
- **Files added:** Optional `.newview/reviews/*.newview.yaml` on non-trivial PRs + `.newview/workbench.yaml`.
- **What you get:** Reviewers step through complex PRs in `newview hub` (with `Split` / `Code only` diffs, maps, and `Open in IDE`), and contributors run verification, packaging, or smoke checks from the Hub's **Local workbench**.

### Step 3: Team Policy Lock & Automated GitHub CI Gate
- **Files added:** `.newview/locks/<name>.yaml` (`newview policy lock --out .newview/locks/team-v1.yaml --pin`) + `guide-check` job in `.github/workflows/ci.yml`.
- **What you get:** Automatic signal detection on sensitive paths (`auth/**`, `migrations/**`), automatic coverage exclusions for generated code (`regenerated`), secret scanning (`secret.detected`), and target-branch policy enforcement across PRs and GitHub Merge Queues.

### Step 4: Multi-Repository Flows, Setup Recipes & Decision History
- **Files added:** Shared catalog in `.newview/config.yaml`, per-developer `clones.yaml`, `.newview/setup/*.setup.yaml` recipes, and `newview index build`.
- **What you get:** Cross-repository `flows[].sequence` walkthroughs (`web → api → worker`) in one Hub window, one-click multi-service `Test locally` readiness orchestration, crash-safe multi-repo branch switching, and instant `Ctrl+Shift+K` historical decision lookups across squash-merged history.

---

## Detailed File Guides

1. **[Walkthrough Guide (`*.newview.yaml`)](walkthrough-guide.md)**
2. **[Repository Configuration (`.newview/config.yaml`)](repository-config.md)**
3. **[Policy Templates & Locks (`template.yaml` & `.newview/locks/*.yaml`)](policy-templates-and-locks.md)**
4. **[Local Setup Recipes & Workbench (`*.setup.yaml` & `.newview/workbench.yaml`)](local-setup-and-workbench.md)**
5. **[Private Clones & Local State (`clones.yaml`, `hub-workspace.json`, `checkout-journal.json`, `hub.json`)](clones-and-local-state.md)**
