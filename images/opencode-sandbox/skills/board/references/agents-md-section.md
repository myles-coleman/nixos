# AGENTS.md section: "Working with the board"

Paste this into the repo's `AGENTS.md` when the board is first set up, adjusting the vault
path. Keep it to roughly this length; AGENTS.md files in these repos have a line ceiling.

```markdown
## Working with the board

Work is queued on a Kanban board in the artifacts vault, one card per SDD parent task:
`$(~/ai-skills/bin/vault-path)/docs/board.md` (opens as a board in Obsidian). **Claims live
on the board, not in the task file**: worktrees each hold their own checkout, so the board
is the one place two sessions cannot both think they own a task.

1. **Pick** — `python3 ~/ai-skills/skills/board/scripts/board.py next` lists Ready cards
   (all dependencies Done). Prefer a spec with nothing in Doing; parent tasks of one spec
   share files.
2. **Claim from your worktree** — `agent-worktree create <slug>`, then
   `board.py claim <id>`. The card gets `#by/<slug>`, matching the `Artifacts-Worktree`
   trailer on your vault commits.
3. **Work** — `Continue SDD with implementation for parent task T.0 of spec NN.` The SDD
   skill reads the spec, task list and audit from the vault; sub-task progress and proofs
   stay in the task file as usual.
4. **Finish** — `board.py done <id>` when the parent task is `[x]`. Dependents move to Ready.
   If you stop early, `board.py release <id>`.

Small work with no spec (a bug, a chore): `board.py add "<title>" --kind bug [--note "…"]`
puts an `ad-N` card straight into Ready; it goes through the same claim/done loop.

Don't: start a card that is not in Ready, hold more than one Doing card per worktree, or
record a claim anywhere but the board.
```
