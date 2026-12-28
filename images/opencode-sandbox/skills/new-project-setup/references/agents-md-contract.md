# AGENTS.md Contract

This file defines how `new-project-setup` writes and maintains `AGENTS.md`.

## Marker syntax

Managed ("regenerated") regions are delimited by HTML comment sentinels so they are
invisible in rendered Markdown:

```markdown
<!-- generated:begin id=commands -->
...regenerated content...
<!-- generated:end id=commands -->
```

## Managed vs create-once

| Region id | Class | Content |
| --- | --- | --- |
| `package-manager` | managed | The verified package manager. |
| `commands` | managed | Verified install/run/test/lint/build commands, plus unknown references. |
| `doc-pointers` | managed | Plain-path pointers to `docs/` with "read when needed" notes. |
| Boundaries | create-once | Always / ask-first / never rules from the interview. |
| Generated / Do-Not-Touch Paths | create-once | Known generated paths; added as they appear. |
| Secret Handling | create-once | Rules for secrets; no values. |
| Domain Glossary | create-once | Interview glossary terms. |

On re-run, only managed regions are replaced. Everything outside them is preserved.

## Line budget

The generated root `AGENTS.md` must stay under 200 lines. Longer instruction files reduce
adherence; keep detail in `docs/` and point to it.

## Existing files

- No `AGENTS.md`: create it.
- `AGENTS.md` with markers: update managed regions only.
- `AGENTS.md` without markers: write a sibling `AGENTS.md.generated.md`; never clobber.

## Backlog ownership

`docs/AI-READINESS-BACKLOG.md` is not written or reconciled by `new-project-setup`,
and this catalog ships no tool that owns it.
