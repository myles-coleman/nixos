# Board file format

The board is a markdown file the Obsidian Kanban community plugin
(`mgmeyers/obsidian-kanban`) opens as a board. Everything below was checked against the
plugin's parser (`src/parsers/formats/list.ts`) rather than its README, because the
README is incomplete and the plugin itself is effectively unmaintained (last release 2024;
the author is seeking maintainers). The format is plain markdown either way, so
`board.py` owns it and the plugin is only a view.

## What the plugin requires

```markdown
---

kanban-plugin: board

---

## Backlog

- [ ] 06-5.0 · Cached route description with rule-based fallback [[06-tasks-wall-photo-routes]] deps: 06-4.0 #spec/06



## Ready

- [ ] 06-4.0 · Ordered routes, overlay, climb link and version check [[06-tasks-wall-photo-routes]] deps: 06-3.0 #spec/06



## Doing

- [ ] 06-3.0 · Tap-seeded hold segmentation and editing UI [[06-tasks-wall-photo-routes]] deps: 06-2.0 #spec/06 #by/06-wall-photo-routes



## Done

**Complete**

- [x] 06-2.0 · Wall lifecycle: retention sweep, delete and storage accounting [[06-tasks-wall-photo-routes]] deps: 06-1.0 #spec/06



%% kanban:settings
```
{"kanban-plugin":"board"}
```
%%
```

- Frontmatter key `kanban-plugin: board` is what makes Obsidian open the file as a board.
  Without it the file renders as ordinary markdown (still a usable checklist).
- A lane is a `## Heading` followed by a list. The plugin writes three blank lines after
  each lane; its parser is AST-based and does not need them, but it rewrites the file with
  its own spacing on save, so `board.py` emits the same spacing to keep diffs quiet.
- A card is `- [ ] text` or `- [x] text`. Indented lines under a card are part of that
  card's body, not separate cards; `board.py` preserves them.
- `**Complete**` as its own paragraph between a lane heading and its list marks the lane
  as the one whose cards are checked. It is localized and case-sensitive.
- `[[wikilinks]]`, `#tags`, `@{YYYY-MM-DD}` dates and `^blockid` suffixes are parsed
  natively. A wikilink makes the card preview that note.
- **Do not write `## Done (4)`.** A trailing `(n)` on a lane heading is a WIP *limit*, not a
  count.
- Archived cards go after a `***` line under `## Archive`. `board.py` ignores that section
  (it never creates or moves archived cards) and does not re-emit it; archive from the
  plugin only if you accept that the next `sync` will drop the section. Prefer leaving
  Done cards in place: they are the dependency ledger.
- The settings block at the end is `%% kanban:settings` + a fenced JSON block + `%%`.
  `board.py` writes the minimal one; the plugin will extend it if the user changes board
  settings, and `board.py` rewrites it on the next save. Board settings therefore do not
  persist across `board.py` runs; keep the plugin on defaults.
- The plugin listens to `vault.on('modify')` and re-parses the open board when the file
  changes on disk, so a `sync` or `claim` shows up in an open Obsidian window without a
  reload.

## Card grammar `board.py` reads and writes

One line per card, fields in this order:

```
- [ ] <ID> · <Title> [[<tasks-file-stem>]] deps: <ID>, <ID> #spec/<NN> #by/<slug>
```

| Field | Meaning | Required |
| --- | --- | --- |
| `<ID>` | `NN-T.0` (spec number, parent task number) or `ad-N` (ad-hoc card, sequential) | yes |
| `·` (U+00B7) | separator between ID and title | yes |
| `<Title>` | the parent task heading text from the task file; `sync` keeps it current | yes |
| `[[stem]]` | wikilink to the task file (`[[06-tasks-wall-photo-routes]]`) or, for an ad-hoc card with a note, to `docs/backlog/ad-N-<slug>.md` | written by `sync` / `add --note` |
| `deps: a, b` | card IDs that must be in Done before this card is Ready | omitted when empty |
| `#spec/NN` | tag for filtering in Obsidian (spec cards) | written by `sync` |
| `#kind/<k>` | `bug`, `task`, `idea` or `chore` (ad-hoc cards) | written by `add` |
| `#by/<slug>` | the claimant; present only in Doing (and kept in Done as history) | set by `claim` |

Cards that do not match this grammar (a note someone added by hand, a card with no ID) are
kept in their lane verbatim and otherwise ignored. A lane heading other than
Backlog/Ready/Doing/Done makes `board.py` refuse to run, so a renamed lane is caught
rather than silently flattened.

## Where dependencies come from

1. A `**Depends on:** …` line directly under the parent-task heading in the task file
   (`N.0`, `NN-N.0`, or `none`). Re-applied on every `sync`.
2. Otherwise, on card creation only: the previous parent task of the same spec.
3. Otherwise, whatever is on the board — so hand edits in Obsidian survive.
