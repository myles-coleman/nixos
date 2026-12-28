---
name: parallel-agents
description: "Run many concurrent opencode and Claude Code sessions safely on one host: give each top-level chat its own code worktree, name every session at launch, and write vault artifacts through the short-lock vault-write flow. Use only when explicitly invoked to set up or operate parallel agent sessions, create/list/attach/remove worktrees, or when the user mentions parallel agents, worktrees, session naming, or vault write collisions."
license: MIT
# disable-model-invocation is a harness extension (Claude Code, Cursor); it is not yet part of the Agent Skills spec. This skill is explicitly invoked and calls mutating CLIs, so it must never auto-fire.
disable-model-invocation: true
---

# Parallel Agents

Keep many concurrent agent sessions safe and findable on one host. The convention is
enforced by deterministic CLIs in `~/ai-skills/bin` and by these always-on invariants:

1. **One worktree per top-level chat.** Never run two writing sessions in one checkout. Each
   opencode worktree is put on a branch named after its slug, forked at `--base`.
2. **Name every session at launch.**
3. **Never write artifacts into the code repository.** Specs, research, and proofs live in
   the vault.
4. **All vault writes go through `vault-write`.**

## When to use this skill

Use it when the user explicitly asks to start, list, attach to, or clean up parallel agent
sessions, or when a task needs an isolated code worktree. Do not auto-invoke it.

## Worktrees: `bin/agent-worktree`

```bash
~/ai-skills/bin/agent-worktree create <slug> [--harness opencode|claude] [--base <ref>]
~/ai-skills/bin/agent-worktree list [--json]
~/ai-skills/bin/agent-worktree enter <slug>
~/ai-skills/bin/agent-worktree attach <slug> [--exec <cmd>]
~/ai-skills/bin/agent-worktree release <slug>
~/ai-skills/bin/agent-worktree rm <slug> [--salvage] [--force]
```

- **opencode** uses opencode v2's native worktree API (`POST /api/worktree` via `opencode api
  --standalone`), creating the worktree under `.worktrees/<slug>` and putting it on a real
  branch named `<slug>`, forked at `--base` (default `main`). The API call never names a branch;
  branch creation is a client-side, pre-validated step. opencode v1 is not supported; the CLI
  fails closed if the version is too old. Call `release <slug>` when the session ends so the
  worktree can be removed.
- **Claude Code** delegates to its native flags (`-w/--worktree`, `-n/--name`, `--bg`,
  `--resume`).
- The CLI understands both `.worktrees/<slug>` (opencode) and `.claude/worktrees/<name>`
  (Claude) layouts and shows both in `list`.
- Slugs are sanitized (no `..`, `/`, leading `-`, or duplicates) and validated as git refs.
- `--base` is opencode-only; the Claude harness rejects an explicit `--base` and records the
  primary's real current ref instead.
- `rm` refuses a dirty worktree unless `--force`; prefer `--salvage` to preserve WIP on a
  `<slug>-wip` branch, then remove. It deletes the session branch when it is merged into its
  recorded base, keeps an unmerged branch with a warning, and force-deletes it with `--force`.
- A manifest under `.worktrees/manifest.json` tracks managed worktrees under its own lock.
- Worktrees are file/branch isolation, not a security sandbox. Agents that can reach parent
  directories, credentials, or the network can cross the boundary.

## Vault writes: `bin/vault-write`

With `PARALLEL_AGENTS=1`, `vault-write` uses a short lock around integration and stages only
the caller's own paths:

```bash
export PARALLEL_AGENTS=1
~/ai-skills/bin/vault-write begin
# ... write the artifact under $(~/ai-skills/bin/vault-path)/docs/...
~/ai-skills/bin/vault-write commit --message "docs: ..." --paths <repo>/docs/...
~/ai-skills/bin/vault-write abort    # release without committing
```

- Integration is `fetch → merge origin/main → own-paths commit → publish check → push`,
  held for well under a second; the lock self-heals if the process dies.
- Files that were already dirty at `begin` are auto-checkpointed in a separate
  `vault: checkpoint working tree` commit (no lineage trailers).
- The publish-invariant gate fails closed on duplicate `title`/slug/`aliases` or malformed
  `publish:` frontmatter and never pushes.
- Lineage trailers record the logical base branch (`Artifacts-Branch`) and, inside a managed
  worktree, the session slug (`Artifacts-Worktree`).

## Session naming

- Claude Code: `-n/--name` at launch; `/rename` and `--resume <name>` later.
- opencode: `run --title <slug>` and `session list`.

## References

- `references/convention.md` — the invariants and the rollout flag in detail.
