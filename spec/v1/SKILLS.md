# Using Newview with an external agent

The [author skill](../../skills/newview-author/SKILL.md) prepares or updates a PR guide and repairs discrepancies it finds in the draft. The [review skill](../../skills/newview-review/SKILL.md) audits the change against Git in read-only mode and answers reviewer questions privately. Both work 100% locally using `@newview/cli` (with pure-Git/Node fallbacks when the CLI is absent). The developer commits and pushes the result and reviews it through the Local Review Hub (`newview hub`) and the team's PR process.

## Self-contained skill mirrors and installation

Canonical skill sources live in `skills/newview-author/` and `skills/newview-review/` (`SKILL.md`, `references/*`, and `scripts/*`) with zero relative `../` escapes outside each skill directory. `npm run skills:sync` (`scripts/sync-skills.mjs`) mirrors the complete, byte-identical directories into `.agents/skills/` and `.claude/skills/` (and bundles them inside `@newview/cli`).

To install or refresh both skills in any external Git repository without symlinks or administrative privileges:

```sh
# Bootstrap config + .gitattributes + skills
newview init --with-skills

# Install or refresh ONLY skills (leaves config.yaml and .gitattributes untouched)
newview init --skills-only [--force] [--skills-target agents|claude|both]
```

| Agent | Project discovery directory | Setup in this checkout |
| --- | --- | --- |
| Codex | `.agents/skills/` | Complete self-contained [author mirror](../../.agents/skills/newview-author/SKILL.md) and [review mirror](../../.agents/skills/newview-review/SKILL.md) (`$newview-author`, `$newview-review`). [Codex project skills](https://developers.openai.com/codex/skills/) |
| Claude Code | `.claude/skills/` | Complete self-contained mirrors (`/newview-author`, `/newview-review`). [Claude Code skill discovery](https://code.claude.com/docs/en/skills) |
| Antigravity & Gemini CLI | `.agents/skills/` | Discovers the checked-in `.agents/skills/` mirrors automatically. [Gemini CLI skills](https://geminicli.com/docs/cli/skills/) |
| Cursor | `.agents/skills/` / `.cursor/skills/` | Reads the checked-in compatible `.agents/skills/` entries directly. [Cursor Agent Skills](https://cursor.com/docs/skills) |
| GitHub Copilot | `.agents/skills/` / `.github/skills/` | Supports the shared `.agents/skills/` directory in clients with Agent Skills support. [Copilot Agent Skills](https://docs.github.com/en/copilot/concepts/agents/about-agent-skills) |

Example author request: “Use `newview-author` for this branch against `main`. Explain the final behavior, link the affected tests to the same step and ask me about any unclear choices.”

Example private review request: “Use `newview-review` on the guide in this PR. Trace the denied path and tell me which lines demonstrate the outcome.”

All skill frontmatter follows the open [Agent Skills specification](https://agentskills.io/specification).

## Validate a draft and committed PR

Use the [v1 CLI](CLI.md) to verify drafts before committing and to check the committed tree against target policy:

```sh
# Pre-commit working-tree validation
newview check --base main --draft worktree --json

# Post-commit offline CI validation
newview check --env ci --base main --head HEAD --policy-ref main --offline --json
```

Inside a Newview monorepo checkout, `node scripts/verify-files.mjs guide <guide-path>` also checks an individual document's YAML 1.2 profile, JSON Schema, and credential rules standalone.
