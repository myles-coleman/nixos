# Parallel Agents Convention

## Invariants

These hold for every agent session on this host:

1. **One worktree per top-level chat.** A top-level chat that will edit a repository gets its
   own worktree via `bin/agent-worktree create`. Never run two writing sessions in one
   checkout; that is the collision this convention exists to prevent.
2. **Name every session at launch.** Claude Code `-n/--name`; opencode `--title`. Named
   sessions are discoverable and resumable.
3. **Never write artifacts into the code repository.** SDD specs, research notes, and proofs
   live in the vault (`$(~/ai-skills/bin/vault-path)/docs/...`), never in a repo's `docs/`.
4. **All vault writes go through `vault-write`.** No direct `git commit` to the vault.

## Rollout flag

The short-lock vault flow is gated behind `PARALLEL_AGENTS`.

- **Off (default):** `vault-write` keeps the legacy fail-fast single-writer flow
  (long-held lock, `pull --rebase`, `git add -A`).
- **On (`PARALLEL_AGENTS=1`):** `vault-write` uses the short lock, `fetch` + `merge`,
  own-paths staging, auto-checkpoint, and the pre-push publish gate.

Roll out by checkpointing any live vault WIP first (the new flow does this automatically the
first time it runs with a snapshot), then enabling the flag. Turning the flag off restores the
previous behavior without data loss.

## Why merge, not rebase

Vault integration uses `fetch` + `merge origin/main`, never `pull --rebase`. Code commits
record `Artifacts-Vault-Commit: <sha>`; rebasing the vault rewrites that SHA and orphans the
cross-reference. Merge keeps the SHA stable.

## Why a short lock

`flock` is released by the kernel when the process dies, so a single-invocation lock needs no
holder process, no TTL, and no PID reclaim. Holding the lock only for
`fetch → merge → stage own → commit → check → push` removes convoying: one writer can no
longer block the fleet for minutes or hours.

## Branches

Each opencode worktree is created on a real branch named `<slug>`, forked at `--base` (default
`main`). opencode's `POST /api/worktree` never creates a branch, so the CLI creates it
client-side with `git switch -c <slug> --no-track <base>` after the API call. Passing the base
branch to the API instead checks that branch into the new worktree and can move the primary
checkout's HEAD, so the API call never names a branch. `--base` is opencode-only; the Claude
harness rejects an explicit `--base` and records the primary's real current ref as its base.

## Cleanup policy

There is no automatic reaping. `list` shows clean/dirty/detached state; `rm` refuses an
unclean worktree unless `--force`, and `--salvage` preserves WIP on a `<slug>-wip` branch.
A managed worktree is marked active until `release <slug>` is called (the opencode launch does
this automatically when the session exits), so `rm` never removes a live session's checkout.
When `rm` removes a worktree it also cleans up the session branch: a branch that is an ancestor
of its recorded base is deleted; an unmerged branch is kept with a warning and its manifest
entry is retained so `rm <slug> --force` remains available to delete it. Only branches recorded
in the manifest are touched, so `--salvage` `<slug>-wip` branches and unrelated branches are
safe. opencode worktrees are created and removed through opencode v2's `/api/worktree` API;
Claude Code manages the lifecycle of its own subagent/background worktrees and the CLI does not
remove those.
