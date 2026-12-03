# Architecture & Security Model

Newview is structured as a strict, layered TypeScript monorepo that compiles into **one self-contained `@newview/cli` distribution** with zero external runtime dependencies. Every surface—CLI commands, GitHub Actions CI checks, AI agent skills, and the localhost **Local Review Hub**—shares the exact same parser, schema validator, Histogram diff engine, coverage calculator, and secret scanner.

---

## 1. Seven-Package Dependency DAG

Package boundaries are enforced mechanically in `< 1s` by `npm run harness:check` (`scripts/check-harness.mjs`) across both `packages/*/package.json` manifests and static/dynamic TypeScript `import` specifiers:

```mermaid
flowchart TB
  CORE["@newview/core<br/>(0 internal deps)"]
  GIT["@newview/git<br/>(deps: core)"]
  GH["@newview/github<br/>(deps: core · internal adapter)"]
  IDX["@newview/index<br/>(deps: core, git)"]
  ENG["@newview/engine<br/>(deps: core, git, index)"]
  UI["@newview/ui<br/>(browser-only · deps: core, engine/protocol types)"]
  CLI["@newview/cli<br/>(published · bundles workspace deps · 0 runtime deps)"]

  CORE --> GIT
  CORE --> GH
  CORE --> IDX
  GIT --> IDX
  CORE --> ENG
  GIT --> ENG
  IDX --> ENG
  CORE --> UI
  ENG -. "type-only (@newview/engine/protocol)" .-> UI
  CORE --> CLI
  GIT --> CLI
  IDX --> CLI
  ENG --> CLI
  UI --> CLI
```

| Package | Runtime Environment | Responsibility |
| :--- | :--- | :--- |
| `@newview/core` | Node & Browser (pure JS) | Single-pass YAML 1.2 Core AST parser (`parseAndScanV1`), bundled JSON Schema Draft 2020-12 registry, policy assembly & lock verification, RFC 8785 `lines-v1`/`step-v1`/`dismissal-v1`/`exclusion-v1` digests, dual-pass secret scanner & context redactor, provider URL helpers, and YAML/TOON context encoders. |
| `@newview/git` | Node (`node:child_process`, `node:fs`) | Strict Git binary resolution, persistent `GitBatchSession` (`cat-file --batch`), Git 2.45+ `reftable` + `packed-refs` ref resolution, clean-room Apache-2.0 TypeScript Histogram diff, `runCheck` / `runMergeQueueCheck` coverage engine, crash-safe `CheckoutManager`, and `LocalTestRunner` service/command DAG executor. |
| `@newview/github` | Node (internal, `private: true`) | Decoupled GitHub App Device Flow, client-verified PR discovery (`head.ref` + `base.ref`), HTML-marker-bounded PR body updates, and GraphQL merge-queue participant discovery (`scripts/discover-merge-queue.mjs`). Not imported by `@newview/engine` or `@newview/cli`. |
| `@newview/index` | Node (`MiniSearch` + OS cache) | First-parent Git integration history walker, `index/v3` sharded `MiniSearch` + exact-key tables, atomic rename-aside generation publishing with Windows retry backoff and `fsync`, and `git blame` + `lines-v1` relocation queries. |
| `@newview/engine` | Node + Worker Threads | `WalkthroughModel` progressive 2-phase bundle builder, federated cross-repo decision queries (`federatedIndex.ts`), fail-closed `pathConfinement.ts`, comment-preserving YAML authoring helpers (`authoringCore`), and 2-lane worker runtime/client RPCs. |
| `@newview/ui` | Browser only (React 19, Zustand, `@pierre/diffs`, `@xyflow/react`) | Host-agnostic review components (`HubApp`, `SidebarApp`, `WalkthroughApp`, `MapApp`, `DiffCard`, `FullFileDiffView`, `ChangedFilesView`, `SignalsPanel`, `TestLocallyPanel`) communicating solely over `HostTransport`. Zero `node:*`, `@newview/git|index|github`, or `--vscode-*`/`.codicon` imports. |
| `@newview/cli` | Node `>= 22.14.0` (published package) | Fast-path CLI entrypoint (`dist/cli.js`), hardened `127.0.0.1` HTTP+SSE Local Review Hub server, Project Spaces & `.newview/workbench.yaml` controller, esbuild Hub SPA (`dist/hub-web/`), ESM worker (`dist/newviewWorker.js`), and externalized lazy tokenizer (`dist/o200kTokenizer.cjs`). |

---

## 2. Two-Lane Off-Thread ESM Worker & Bundle Topology

To keep the Local Review Hub HTTP/SSE loop responsive under multi-megabyte diffs and multi-repository index builds, `@newview/cli` offloads CPU-heavy parsing, diffing, tokenization, and indexing to an ESM `node:worker_threads` bundle (`dist/newviewWorker.js`):

```mermaid
flowchart LR
  subgraph Main["Node Main Thread (Hub HTTP/SSE Server)"]
    SRV["127.0.0.1 HTTP + SSE"] --> CTRL["HubController & Session LRU"]
  end

  subgraph Worker["Worker Thread (dist/newviewWorker.js)"]
    L1["Interactive Lane<br/>Slot 2: Phase 1 Walkthrough & Step Diffs<br/>Slot 3: Ctrl+K index.query"]
    L2["Background Lane<br/>Phase 2 Full Coverage · Signals · index.build"]
    TOK["Lazy CJS Module<br/>dist/o200kTokenizer.cjs"]
    L1 -. "on Copy Context only" .-> TOK
  end

  CTRL <-->|"Typed RPC + Slot Cancellation"| L1
  CTRL <-->|"Non-blocking Background RPC"| L2
```

- **Slot-isolated interactive cancellation:** Typing in the `Ctrl+K` Decisions palette (`INTERACTIVE_SLOT_INDEX_QUERY = 3`) cancels stale search requests without aborting an in-flight walkthrough open (`INTERACTIVE_SLOT_WALKTHROUGH = 2`), and vice versa.
- **Progressive 2-phase walkthrough loading:**
  - *Phase 1 (`interactive` lane):* Parses the guide, resolves the outline/flows, and renders the entry step immediately in tens of milliseconds.
  - *Phase 2 (`background` lane):* Computes full repository coverage, unexplained ranges, policy signals, classifications, and changed-file summaries asynchronously—enriching the UI without resetting scroll position or collapsing open drawers.
- **Lazy `o200kTokenizer.cjs`:** The ~1.7 MB `gpt-tokenizer` vocabulary stays externalized in `dist/o200kTokenizer.cjs` and is loaded via `createRequire(import.meta.url)` **only** when a reviewer opens **Copy context for a question** (`YAML` vs `TOON` token comparison), keeping CLI cold-start and normal Hub memory footprint lean.
- **Pruned Shiki syntax highlighting with universal fallback:** `build-hub.mjs` bundles both `Pierre` (`pierre-dark`/`pierre-light`) and `GitHub` (`github-dark`/`github-light`) theme pairs plus ~35 core developer grammars (`ts`, `tsx`, `js`, `py`, `go`, `rs`, `java`, `c`, `cpp`, `csharp`, `rb`, `php`, `swift`, `sql`, `yaml`, `json`, `toml`, `md`, `html`, `css`, `dockerfile`, `hcl`, `graphql`, `proto`, `zsh`, `cmd`, `dotenv`, `codeowners`, etc.) with a deterministic `text.plain` fallback so unknown file extensions never fail or render blank.

---

## 3. Git Safety Profiles & Path Confinement

Newview treats reviewed repositories and forks as potentially untrusted data. All Git spawns go through `@newview/git` (`resolveGitBinaryStrict`, `shell: false`, `NoDefaultCurrentDirectoryInExePath=1` on Windows, sanitized `GIT_*` environment, leading-`-` option-injection rejection on refs/OIDs/branches/remotes, and `--end-of-options` / `--` argument boundaries):

| Profile | When Used | Enforced Guarantees |
| :--- | :--- | :--- |
| **Profile A: Stored Objects Only** | `newview check`, `diff`, `outline`, `index`, CI, bare repos, and Read-only Hub sessions | Reads immutable Git commits, trees, and blobs via `cat-file --batch`, `diff-tree`, and `ls-tree` with `--no-replace-objects`, `--no-ext-diff`, `--no-textconv`, `-c core.fsmonitor=false`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`, and `GIT_NO_LAZY_FETCH=1`. Never touches working-tree files or executes hooks/filters. |
| **Profile B: Read-Only Worktree Probes** | `--draft worktree`, Hub active-branch status & confined file reads | Adds `GIT_OPTIONAL_LOCKS=0` so background status checks never contend with user `git commit`/`rebase` locks. All working-tree reads pass through fail-closed path confinement (`realpathSync` segment checks beneath the repository root, allowing symlinked/junctioned workspace roots while blocking `..` traversal, `.git` escapes, and symlinks inside the repo). |
| **Profile C: Authorized Local Actions** | Checkout switch/restore, `--trust-filters`, `Test locally`, and `.newview/workbench.yaml` runs | Requires explicit per-repository session trust + generation-fenced 2-phase user confirmation. Verifies `cwd`, `workDir`, and probe directories remain confined inside `realpathSync(repoRoot)` before `spawn()`, enforces a strict `NEWVIEW_ACTION_PARAM_*` env allowlist on workbench runs, redacts secrets across 64 KiB stream chunks using a 1 KiB sliding lookahead window (`StreamingLineRedactor`), and kills full process trees on stop or timeout. |

---

## 4. Local Review Hub Loopback, CSP & Origin Security

Because localhost web servers share a machine with arbitrary browser tabs, the Local Review Hub layers five independent defenses ([spec/v1/HUB.md](../spec/v1/HUB.md)):

1. **Loopback binding & strict `Host` check:** Binds solely to `127.0.0.1` and requires `Host: 127.0.0.1:<actualPort>` on every request (`localhost` returns `403`, defeating DNS rebinding and cross-port `localhost` cookie leakage).
2. **Isolation headers & restrictive CSP:** Emits zero `Access-Control-Allow-Origin` headers, sets `Cross-Origin-Resource-Policy: same-origin`, and enforces `Content-Security-Policy: default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`.
3. **Single-use `#auth=` fragment exchange:** The CLI opens `/#auth=<256-bit-code>`; the SPA strips the fragment immediately via `history.replaceState` before any external navigation is possible and exchanges it once (`POST /api/auth/exchange`) for an origin-scoped Bearer token (`credentials: 'omit'`).
4. **Mandatory `Origin` & `Sec-Fetch-Site` checks:** Every browser `POST` endpoint unconditionally verifies `Origin === http://127.0.0.1:<port>` and rejects `Sec-Fetch-Site !== 'same-origin'`. Conversely, CLI control routes (`/api/open`, `/api/shutdown`) require the `0o600` `hub.json` `instanceToken` and **reject** any request carrying a browser `Origin` or `Sec-Fetch-Site` header.
5. **Generation-fenced 2-phase confirmations:** Privileged intents return a pending confirmation payload rather than executing immediately. Approving via `POST /api/confirm` verifies a single-use 120s-TTL token bound to `sessionGeneration`, `analysisGen`, and SHA-256 digests of the underlying guide/script/artifact so files cannot change between preview and execution (TOCTOU protection).

---

## 5. Multi-Tier Caching Architecture

| Cache Layer | Location | Scope & Invalidation |
| :--- | :--- | :--- |
| **`GitBatchSession` & Blob/Tree Caches** | Worker memory | Persistent `git cat-file --batch` / `--batch-check` pipes per repository with bounded FIFO/LRU eviction; stat-checks `.git/packed-refs`, `HEAD`, and `.git/reftable/tables.list` for sub-millisecond freshness. |
| **`ReviewSessionState.analysisCache`** | Host memory (LRU) | Instant zero-spinner switching between recently opened guides in the Hub; invalidated surgically on `.git/` ref updates or `.newview/` file edits (normalized across `/` and `\`). |
| **`walkthrough/v1` Disk Cache** | OS cache dir (`~/.cache/newview`, `~/Library/Caches/Newview`, `%LOCALAPPDATA%\Newview\Cache`) | Stores verified **committed, immutable** walkthrough bundles partitioned by `(projectId, storageAlias, commonGitDir)` with SHA-256 envelope verification and LRU cap (`50` entries / `100 MiB`). Excludes drafts, partial clones, machine paths, and live runner state. |
| **`index/v3` History Index** | OS cache dir (`index/v3`) | Immutable content-addressed generations containing `MiniSearch` full-text tables and exact-key lookup maps; staged in sibling temp dirs, `fsync`ed, and published via atomic rename with active-HEAD retention. |
