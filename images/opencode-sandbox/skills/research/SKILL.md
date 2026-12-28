---
name: research
description: Investigate a question against high-trust primary sources and capture the findings as a Markdown file in the AI artifacts vault. Use when the user wants a topic researched, docs or API facts gathered, or reading legwork delegated to a background agent.
---

Spin up a **background agent** to do the research, so you keep working while it reads.

Its job:

1. Investigate the question against **primary sources** (official docs, source code, specs, first-party APIs), not a secondary write-up of them. Follow every claim back to the source that owns it.
2. Write the findings to a single Markdown file, citing each claim's source.
3. Save it into the artifacts vault, never the code repo:
   - Resolve the vault directory with `vault_path="$(~/ai-skills/bin/vault-path)"`.
   - Write the note to `"$vault_path/docs/research/<slug>.md"`, creating the directory if needed.
   - Route the write through the single-writer flow: `~/ai-skills/bin/vault-write begin`, write the note, then `~/ai-skills/bin/vault-write commit --message "<description>"` (or `~/ai-skills/bin/vault-write abort` on failure).
   - Confirm `git status` in the code repo stays clean — research notes must not land in the code repo.
4. Record lineage: vault commits made through `vault-write` carry `Artifacts-Repo` and `Artifacts-Branch` trailers. If a corresponding code-repo commit is made, add `Artifacts-Vault-Commit: <vault-commit-sha>` to it.
