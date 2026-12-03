# AI Agent Skills (`newview-author` & `newview-review`)

Newview ships two portable, self-contained AI skills following the open [Agent Skills (`agentskills.io`)](https://agentskills.io/specification) format:

1. **`newview-author`** ([skills/newview-author/SKILL.md](../../skills/newview-author/SKILL.md)) — Drafts or updates a `.newview.yaml` walkthrough for a local branch or pull request, computing verified Git blob selectors, checking 100% diff coverage, and asking the human author about design decisions the diff cannot establish on its own.
2. **`newview-review`** ([skills/newview-review/SKILL.md](../../skills/newview-review/SKILL.md)) — Audits a walkthrough against live Git objects in strictly read-only mode and answers targeted reviewer questions with exact `repo`, commit, path, and line citations.

> **Designed for zero shared chat history:** A guide authored by Claude Code can be audited or read months later by Codex, Gemini, Cursor, Copilot, or a human in `newview hub` without needing the original authoring prompt or session transcript ([spec/v1/AI.md](../../spec/v1/AI.md), [spec/v1/SKILLS.md](../../spec/v1/SKILLS.md)).

---

## 1. Installing Skills in Any Repository

`@newview/cli` bundles the complete skill directories (`SKILL.md`, `references/*`, and `scripts/*`) with zero external path dependencies:

```sh
# Bootstrap .newview/config.yaml + .gitattributes + both skill mirrors (.agents/skills & .claude/skills)
newview init --with-skills --skills-target both

# Install or update ONLY .agents/skills/ in an existing repo (default --skills-target agents; touches neither config.yaml nor .gitattributes)
newview init --skills-only

# Refresh skills to the latest CLI version, targeting .agents/skills, .claude/skills, or both
newview init --skills-only --force --skills-target both
```

---

## 2. Supported Coding Agents & Invocation

| Agent / Tool | Discovery Directory | How to Invoke |
| :--- | :--- | :--- |
| **Claude Code** | `.claude/skills/` | Run `/newview-author` or `/newview-review`, or ask naturally (*"Draft a Newview guide for this branch"*). |
| **Codex** | `.agents/skills/` | Reference `$newview-author` or `$newview-review` in your prompt. |
| **Antigravity / Gemini CLI** | `.agents/skills/` | Automatically discovered from `.agents/skills/`; mention `newview-author` or `newview-review` in your request. |
| **Cursor** | `.agents/skills/` (or `.cursor/skills/`) | Discovered automatically via Agent Skills support, or `@`-mention `.agents/skills/newview-author/SKILL.md`. |
| **GitHub Copilot** | `.agents/skills/` (or `.github/skills/`) | Loaded automatically in Agent Skills–enabled Copilot sessions, or reference `SKILL.md` directly. |

### Example Prompts
- **Authoring:** *"Use `newview-author` to create a walkthrough for this branch against `main`. Group the schema validation and tests together, and ask me if any architectural rationale is unclear."*
- **Updating after review feedback:** *"Update our `.newview/reviews/*.newview.yaml` guide to reflect the latest commits and verify `newview check --draft worktree --json` passes."*
- **Private review audit:** *"Use `newview-review` on `.newview/reviews/export-permission.newview.yaml`. Trace the HTTP 403 denial branch and verify whether any changed production lines are unexplained."*

---

## 3. How `newview-author` Works

1. **Inspects the deterministic diff:** Runs `newview diff --base <target> --draft worktree --json` (or `--head HEAD`) to inventory every changed text range and whole-file event.
2. **Computes verified selectors:** Uses `newview select --path <file> --side after --lines <first:last> --symbol <name> --symbol-kind <kind> --role change|context --json` (with `scripts/anchor.mjs` as a zero-install pure-Node fallback supporting `GIT_OBJECT_DIRECTORY` draft hashing up to the 16 MiB blob ceiling).
3. **Separates Git facts from human rationale:** Writes concise narrative prose explaining *why* changes exist in reader order (`entry`, `flows`, `steps`, `evidence`, `classifications`). When a choice cannot be proven from code or tests, records an entry in `questions` or asks the author directly—omitting empty arrays (`minItems: 1`) once resolved.
4. **Verifies pre-commit & post-commit:**
   - Pre-commit: `newview check --base <target> --draft worktree --json`
   - Post-commit: `newview check --env ci --base <target> --head HEAD --policy-ref <target> --offline --json`

---

## 4. How `newview-review` & Context Export Work

- **CLI-first read-only audit:** Uses `newview outline`, `newview check --offline --json`, `newview step`, `newview diff`, `newview policy inspect`, and `newview index query` (falling back to read-only Git commands when `@newview/cli` is not installed). Never modifies working trees or executes setup commands.
- **One-Click Redacted Context Copy (`YAML` vs. `TOON`):** Inside `newview hub` (or via `newview context <GUIDE> --step <id> [--format yaml|toon]`), reviewers can copy a self-contained, credential-redacted (`[REDACTED]`) step payload into any external chat model, comparing exact local `o200k_base` token counts between compact **YAML** and **TOON** before copying ([spec/v1/FORMAT-CHOICE.md](../../spec/v1/FORMAT-CHOICE.md)).

---

## 5. Maintaining Skills in the Newview Monorepo

When contributing changes to Newview's own skills:
1. Edit files **only** in canonical `skills/newview-author/` and `skills/newview-review/`.
2. Keep all relative Markdown links strictly inside each skill's own directory so installed skills remain 100% standalone.
3. Run `npm run skills:sync` to mirror canonical files byte-for-byte into `.agents/skills/` and `.claude/skills/`, then run `npm run harness:check` and `node --test test/skills.test.mjs`.
