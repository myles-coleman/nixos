---
name: board
description: "Turn SDD task lists into a Kanban board in the artifacts vault (Obsidian Kanban format) and run the claim -> work -> done loop so several agents can work one repo in parallel without double-booking. Use whenever the user wants a board, kanban, tickets, cards, or a queue of work from their specs; mentions a bug, small task, chore or idea that should go on the backlog or be tracked (even without saying 'board'); asks what to work on next, to claim or release a task, or to set a repo up for parallel agents; or when an SDD parent task is started or finished and the board should reflect it."
license: MIT
---

# Board

A Kanban board per code repo, kept in the artifacts vault next to the specs it points at,
with one card per SDD **parent task**. The board answers two questions the vault task files
cannot answer safely across worktrees: *what is ready to start* and *who has already
started it*.

`scripts/board.py` does every deterministic step (parsing, lane moves, the vault commit).
This file covers the judgment: when to run which step, how to size and connect cards so
parallel work is real rather than nominal, and what to hand an agent that picks one up.

## Why the board lives in the vault and not in the task files

SDD Phase 3 already tracks `[ ] / [~] / [x]` in `NN-tasks-<feature>.md`. That is the right
place for *progress on a task once someone owns it*. It is the wrong place for *claims*:
every worktree carries its own checkout, and two agents editing the same checkbox line race.
The board is a single small file written only through `vault-write` in own-paths mode, so a
claim is one short-locked fetch -> merge -> commit -> push. Two agents claiming the same card
at the same moment produce a merge conflict and the second one fails closed; it never
produces two owners. That is the same guarantee learnkit gets from GitHub's server-side
assign, without needing GitHub Projects scopes or a second system per repo.

The board therefore owns **lane and claimant**; the task file owns **sub-task progress and
proofs**. `sync` moves information one way (task file -> board) and never edits a task file.

## Layout

```
<vault>/<repo>/docs/board.md            the board (Obsidian Kanban plugin format)
<vault>/<repo>/docs/specs/NN-spec-*/     SDD artifacts, unchanged
```

Lanes, in order: **Backlog** (deps not all done) -> **Ready** (deps done, unclaimed) ->
**Doing** (claimed, `#by/<slug>`) -> **Done**. Card IDs are `NN-T.0` (spec number, parent
task number), e.g. `06-4.0`. The exact card grammar and the plugin's rules are in
`references/board-format.md`; read it before editing a board by hand.

## Commands

Run from inside the code repo so `vault-path` resolves. Every mutating command commits
through `vault-write` with `PARALLEL_AGENTS=1 --paths <repo>/docs/board.md`.

```bash
python3 {{skill_dir}}/scripts/board.py sync              # task lists -> cards; promote Ready; finish [x]
python3 {{skill_dir}}/scripts/board.py add "Fix HEIC upload 500" --kind bug [--deps 06-6.0] [--note "repro: …"]
python3 {{skill_dir}}/scripts/board.py next              # what can start now, with "spec already active" flags
python3 {{skill_dir}}/scripts/board.py claim 06-4.0      # Ready -> Doing, #by/<worktree-or-branch>
python3 {{skill_dir}}/scripts/board.py release 06-4.0    # give it back
python3 {{skill_dir}}/scripts/board.py done 06-4.0       # Doing -> Done
python3 {{skill_dir}}/scripts/board.py show
```

`--no-commit` edits the file without the vault commit (for dry runs); `--vault-repo <dir>`
overrides path resolution (for tests or a second vault).

## When to do what

**Setting a repo up (once).** Run `sync`. It creates the board from every `*-tasks-*.md`
under `docs/specs/`, puts finished parent tasks straight into Done and the rest into
Backlog/Ready. Then add the "Working with the board" section from
`references/agents-md-section.md` to the repo's `AGENTS.md` so an agent that has never seen
this skill still knows the loop. Keep that section short; AGENTS.md has a line ceiling in
most of the user's repos.

**After SDD Phase 2 finishes a new spec.** Run `sync`. New parent tasks become cards. Then
look at the deps (next section) before anyone claims.

**Before starting work.** `next`, pick, `claim`. Prefer a card whose spec has nothing in
Doing — parent tasks of one spec tend to touch the same modules (`app/main.py`, the same
template, the same test file), so two agents in one spec spend their time merging. The
`next` output flags that case; treat the flag as a strong hint, not a prohibition.

**When SDD Phase 3 marks a parent task `[x]`.** Run `done <id>` (or just `sync`, which
notices the `[x]`). Either way the dependents move to Ready for the next agent.

**When a session is abandoned.** `release <id>`. A card that sits in Doing with a dead
worktree blocks everything behind it; `agent-worktree list` shows which slugs still exist.

## Ad-hoc work: bugs, chores, ideas with no spec

Most of what arrives between specs is one sentence long: "HEIC uploads 500", "rename the
column", "we should cache that". That work deserves a card, not a spec, and definitely not
a clarifying interview. When the user mentions something like this, run `add` straight
away:

```bash
python3 {{skill_dir}}/scripts/board.py add "HEIC uploads return 500" --kind bug \
  --note "Seen on iPhone 15 uploads via /walls; pillow-heif decode raises. Repro: upload tests/fixtures/wall_real.heic"
```

- The card gets the next `ad-N` id and a `#kind/bug|task|idea|chore` tag. With no `--deps`
  it is Ready immediately; with deps it waits in Backlog like any other card.
- Use `--note` whenever the user gave you more than a title (a repro, a file, a reason).
  It writes `docs/backlog/ad-N-<slug>.md` in the vault and wikilinks it from the card, so
  the detail is one click away in Obsidian and the card line stays short. Put what you were
  told, not what you guess; leave "Done when" for the person who picks it up.
- Ask one question only if the title is genuinely ambiguous ("which upload page?"). Never
  ask about priority, kind or deps — default to `task`, no deps, and let the user move the
  card in Obsidian if they disagree.
- An ad-hoc card that turns out to be a feature is a signal to run `refining-ideas` and
  SDD; `done` the card when the spec's own cards exist, so it does not linger as a duplicate.

`sync` never touches ad-hoc cards (there is no task file to sync them from), and `claim`
skips the "spec already active" warning for them because they carry no shared-files
assumption.

## Dependencies: where parallelism actually comes from

SDD Phase 2 does not emit dependency lines, and read literally most task lists are a
straight chain: 1.0 -> 2.0 -> 3.0. `sync` encodes exactly that as the default (each parent
task depends on the previous one in its spec), which is *safe* but means a spec yields one
Ready card at a time. The win comes from overriding the default where the chain is not
real.

Declare an override in the task file, directly under the parent-task heading, and `sync`
will respect it on every run:

```markdown
### [ ] 5.0 Cached route description with rule-based fallback

**Depends on:** 3.0            <- not 4.0: the description reads holds, not routes

### [ ] 6.0 Docs, deploy to The Lab and live proof

**Depends on:** 4.0, 5.0

### [ ] 2.0 Outcome field on the attempt

**Depends on:** none           <- independent of 1.0; both can start today
```

Accepted forms: `N.0` (same spec), `NN-N.0` (another spec), `none`. When a card has no line,
whatever is on the board stays — so a dep edited by hand in Obsidian survives `sync`.

When you (the agent running this skill) propose overrides, ground each one in the task
file's *Relevant Files* table: two parent tasks are independent when they create or modify
disjoint files, or share only files that are append-only in practice (constants modules,
test directories). Say which files you checked. Do not declare independence from the task
titles alone; that is how two agents end up editing one route handler.

Cross-spec deps (`NN-N.0`) are for the roadmap-level order ("spec 07 needs spec 06's
tables"). Use them sparingly; a whole spec blocked on another spec's last task is usually a
sign the second spec's first task should carry the dep instead.

## Handing a card to an agent

The handoff an agent needs is small. Give it exactly this, filled in:

```
Card: 06-4.0 · Ordered routes, overlay, climb link and version check
Spec: <vault>/docs/specs/06-spec-wall-photo-routes/ (tasks file + passing audit are there)
Worktree: ~/ai-skills/bin/agent-worktree create 06-4-routes --harness claude
Start with: "Continue SDD with implementation for parent task 4.0 of spec 06."
Finish with: python3 {{skill_dir}}/scripts/board.py done 06-4.0
```

The SDD skill reassesses state from the vault, so the agent does not need this
conversation. It does need its own worktree (one worktree per writing session is an
always-on invariant in these repos) and a session name; `agent-worktree create` does both.
The worktree directory name is what `claim` records as `#by/<slug>` and what `vault-write`
stamps as `Artifacts-Worktree:`, so claim, vault commits and code branch all line up
without anyone typing a name twice. Claim *from the worktree*, not from the main checkout,
for that reason.

This skill stops at the handoff. It does not launch sessions; the user starts each agent so
they decide how many run at once.

## Things that go wrong

- **"No *-tasks-*.md files"**: the spec exists but Phase 2 has not run. Cards come from task
  lists, not specs — a spec with no task list has nothing sized to claim yet.
- **A card is `[~]` in the task file but unclaimed on the board**: someone started without
  claiming. `sync` warns; claim it on their behalf with `claim <id> --as <their-slug>` or
  ask them.
- **Merge conflict on commit**: another claim landed first. `vault-write` leaves the board
  edited locally and reports the conflict. Discard the local edit (`git -C <vault> checkout
  -- <repo>/docs/board.md`), re-run `next`, pick again.
- **Obsidian shows the file as plain markdown**: the `kanban-plugin: board` frontmatter is
  missing or the Kanban community plugin is not installed in that vault. The board is still
  a valid checklist; the plugin is a view, not the source of truth.
- **A dep points at a card that does not exist**: `sync` warns and keeps the card in
  Backlog. Usually a typo in a `Depends on:` line, or the dep's spec has no task list yet.

## References

- `references/board-format.md` — the Kanban plugin's file format and this skill's card
  grammar; read before hand-editing a board or changing `board.py`'s renderer.
- `references/agents-md-section.md` — the per-repo AGENTS.md section to paste in on setup.
