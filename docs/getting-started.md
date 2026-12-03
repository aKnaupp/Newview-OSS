# Getting Started with Newview

This tutorial walks you from a plain Git repository to a verified `.newview.yaml` code walkthrough, an interactive review in the **Local Review Hub**, and a deterministic CI check in under five minutes.

---

## Prerequisites

- **Node.js** `>= 22.14.0` (`node -v`)
- **Git** `>= 2.39` (`git --version`)
- `@newview/cli` installed globally (`npm install -g @newview/cli`) — or built from source (`git clone https://github.com/aKnaupp/Newview-OSS.git && cd Newview-OSS && npm ci && npm run build`, substituting `node packages/cli/dist/cli.js` for `newview`).

Verify your installation:

```sh
newview --version
```

---

## Step 1: Initialize Newview in a Repository

Inside any Git repository that already has at least one commit on its base branch (for example `main`), run:

```sh
newview init --with-skills --skills-target both
```

What this creates:
- `.newview/config.yaml` — A minimal, offline-valid project and repository configuration (zero public URLs inferred from your Git remotes).
- `.gitattributes` — Appends `*.newview.yaml linguist-generated=true` non-destructively so GitHub collapses guide YAML files in standard PR diffs by default.
- `.agents/skills/` & `.claude/skills/` — Self-contained `newview-author` and `newview-review` skills so your AI coding agent can draft or audit walkthroughs offline *(omitting `--skills-target` defaults to `.agents/skills/` only)*.

Commit or keep those files on your feature branch:

```sh
git checkout -b feat/retry-limit
```

---

## Step 2: Make a Code Change & Select Verified Git Ranges

Suppose your repository has `src/retry.ts` containing `export const maxAttempts = 2;` on `main`, and you update it on `feat/retry-limit` to `export const maxAttempts = 3;`.

Inspect your net diff against `main` using Newview's deterministic Histogram diff:

```sh
newview diff --base main --draft worktree
```

Generate a verified reference (including Git blob OIDs and `lines-v1` relocation anchors) for line `1` of `src/retry.ts`:

```sh
newview select \
  --base main \
  --draft worktree \
  --path src/retry.ts \
  --side after \
  --lines 1:1 \
  --file-scope \
  --role change \
  --json
```

> [!TIP]
> If you use Claude Code (`/newview-author`), Codex (`$newview-author`), Cursor, or Antigravity / Gemini CLI, ask your agent: *"Draft a Newview walkthrough for this branch against main."* The skill runs `newview diff`, `newview select`, and `newview check` automatically and asks you only about design rationale that the diff cannot prove on its own.

---

## Step 3: Author `.newview/reviews/retry-limit.newview.yaml`

Save your walkthrough under `.newview/reviews/retry-limit.newview.yaml` using the merge-base OID (`git merge-base main HEAD`) and the `before`/`after` blob selectors printed by `newview select`:

```yaml
schemaVersion: 1
id: retry-limit
changeId: retry-limit
repo: my-repo
title: Allow a third delivery attempt
purpose: Give transient network hiccups one additional retry before dead-lettering the job.
comparison:
  base: "7dc87a24f339688f90eb5614df7468892fc600d1" # from git merge-base main HEAD
entry: raise-limit
steps:
  - id: raise-limit
    title: Increase maxAttempts from 2 to 3
    body: Downstream webhook receivers recover within ~1.5s; a third attempt avoids premature failure alerts.
    refs: [limit]
refs:
  limit:
    path: src/retry.ts
    symbol: null
    before: {blob: "11cef03b6f6c86b054b11930d05a06974d43edeb", lines: [1, 1]} # from newview select
    after: {blob: "3d6b78a59289ff1ef94a5b6b753a02bc41fb0f34", lines: [1, 1]}
```

Validate your draft before committing:

```sh
newview check --base main --draft worktree
```

Once everything is committed (`git add -A && git commit -m "feat: allow a third delivery attempt"`), verify the committed tree exactly as CI will:

```sh
newview check --env ci --base main --head HEAD --policy-ref main --offline
```

---

## Step 4: Review Interactively in the Local Review Hub

Launch the Local Review Hub from your repository:

```sh
newview hub
```

Newview starts a hardened HTTP+SSE server bound strictly to `127.0.0.1` and opens your default browser at `http://127.0.0.1:<port>/#auth=<one-time-code>`:

1. **Read in narrative order:** Step through the walkthrough using `j` / `k` (or **Next step** / **Previous**), toggle diff modes (`Split`, `Unified`, `Code only`) with `v`, or switch syntax themes (`Pierre` / `GitHub`) in **`⚙ Settings`**.
2. **Inspect full PR visibility:** Click **Changed files** (`f`) to browse the entire branch diff in `Tree` or `Flat` mode, open **Map** (`m`) to view the visual flow graph, or press `y` to inspect the raw YAML source drawer with line highlights.
3. **Search & jump instantly:** Press `Ctrl+K` (`Cmd+K` on macOS) for Quick Jump across steps and files, or `Ctrl+Shift+K` to search historical PR decisions across your Project Space.
4. **Open in your editor:** Pick your editor in `⚙ Settings` (`VS Code`, `Cursor`, `Antigravity`, `Windsurf`, `Zed`, `IntelliJ`) and click **Open in IDE** on any code block to jump straight to that file and line.

---

## Troubleshooting FAQ

### Why does opening `http://localhost:47319` return `403 Forbidden`?
The Local Review Hub binds exclusively to `127.0.0.1` and validates the exact HTTP header `Host: 127.0.0.1:<port>`. Requests to `localhost:<port>`, `0.0.0.0`, or any custom hostname are rejected with `403` by design to block DNS-rebinding attacks and prevent cross-port `localhost` cookies from accompanying requests. Always open the exact `http://127.0.0.1:<port>/#auth=...` URL printed or launched by `newview hub` / `newview review`.

### Why are `Run`, `Switch to review branches`, or `Explain` disabled in the Hub?
Every repository opens in **Read-only** mode by default so opening an untrusted clone or fork PR can never execute repository scripts, Git hooks, or working-tree mutations. To enable local execution or YAML authoring actions for a repository:
1. Click the **Read-only** badge in the Hub header to switch that repository to **Trusted** (optionally checking *Remember trust across Hub restarts*, which binds strictly to `(canonicalPath, commonGitDir, rootCommitOid)`).
2. Confirm each action in the 2-phase confirmation modal, which displays the exact command, working directory, and any files modified on the active branch.

### How do I fix a `secret.detected` error when checking a guide?
Newview scans every `*.newview.yaml` file in two passes—raw UTF-8 text (including `#` YAML comments!) and decoded YAML scalars—for API tokens (`ghp_`, `glpat-`, `AKIA`, `xoxb-`, `sk-proj-`, `sk-ant-`, `AIza`, `npm_`, etc.), `Bearer` headers, URI `:password@` credentials, PEM private keys, and high-entropy assignments (`api_key`, `client_secret`, `token`, `password`).
- **Fix:** Never paste secret values—even synthetic realistic tokens—into `.newview.yaml` prose or comments. Reference the **environment variable name** (for example `` `STRIPE_WEBHOOK_SECRET` ``) and link the Git code block that reads `process.env.STRIPE_WEBHOOK_SECRET`. Note that `ssh://git@github.com/org/repo.git` (username without `:password@`) is permitted.

### What is the difference between `--draft worktree` and `--env ci`?
- **`--draft worktree` / `--draft staged` (local authoring):** Compares your uncommitted working files (including non-ignored untracked files) or staged Git index against `merge-base(base, HEAD)`. Use this while editing code and drafting `.newview.yaml` before committing. Note that in Read-only / untrusted mode without `--trust-filters`, repositories requiring custom Git `clean` filters must either pass `--trust-filters` or inspect `--draft staged`.
- **`--env ci --base <target> --head <commit> --policy-ref <target> --offline` (post-commit & CI):** Evaluates immutable committed Git trees only, elevates `coverage.pending` and `openQuestions` from local warnings to blocking CI errors (under default v1 policy), and pins policy rules from `--policy-ref` so a PR cannot weaken the rules applied to itself. `--draft` is never accepted with `--env ci` (exits with code `2`).

### My installed Desktop PWA shows "Authentication Required" on cold launch—what do I do?
Bearer tokens are bound to a single running Hub process (or rotated across a controlled same-port Hub self-restart) and expire whenever the Hub stops or you click **Lock**. Run `newview hub` (or `newview hub --daemon` to keep a background Hub alive) to launch an authenticated tab, or paste the one-time `#auth=` URL into the recovery screen.

---

## Next Steps

- Explore every Hub panel and shortcut in **[Local Review Hub](features/local-review-hub.md)**.
- Set up GitHub Actions PR & Merge Queue checks in **[CLI & GitHub CI Gate](features/cli-and-ci-gate.md)**.
- Learn every `.newview.yaml` field and avoid common YAML pitfalls in **[Walkthrough Guide Reference](yaml-and-configs/walkthrough-guide.md)**.
