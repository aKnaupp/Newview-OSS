@AGENTS.md

## Claude Code Notes

- Project slash skills live in `.claude/skills/`: invoke `/newview-author` to draft or refresh a Git-verified `*.newview.yaml` walkthrough, and `/newview-review` for read-only walkthrough audits or private review Q&A.
- Edit skill files **only** in canonical `skills/` and run `npm run skills:sync` to keep `.agents/skills/` and `.claude/skills/` byte-identical.
- Run `npm run harness:check` for sub-second invariant checks while iterating, and always run `npm run verify` before concluding code changes.
