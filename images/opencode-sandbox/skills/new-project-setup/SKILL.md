---
name: new-project-setup
description: "Bootstrap a new repository for AI coding agents: interview briefly, deterministically detect the stack and verify commands, then write a lean AGENTS.md. Use only when explicitly invoked to set up a new project, create or refresh AGENTS.md, or establish AI-native repository guidance."
license: MIT
# disable-model-invocation is a harness extension (Claude Code, Cursor); it is not yet part of the Agent Skills spec. This skill must only run when the user explicitly invokes it, so it never auto-fires in an empty or non-git directory.
disable-model-invocation: true
---

# New Project Setup

Create trustworthy, lean `AGENTS.md` guidance for a brand-new repository as the first
structured step after the base scaffold exists. Every command written is verified against
the repository's own manifests; nothing is fabricated.

This skill is explicitly invoked by the user. Do not auto-generate a context file, and do
not run in an empty directory or outside a git repository.

## Workflow

### 1. Preflight (guard and mode)

Run the precondition check and state the mode before doing anything else:

```bash
python3 scripts/detect.py --path . --preflight --json
```

- `refuse-empty`: no manifest found — tell the user to create the base scaffold first and stop.
- `refuse-no-git`: not a git repository — tell the user to `git init` (or clone) first and stop.
- `defer-to-existing`: an `AGENTS.md` already exists — defer to it, report that, and stop.
- `write-new`: proceed.

### 2. Interview (only what cannot be detected)

Ask one question at a time, multiple-choice where possible. Ask only:

1. The project one-liner / purpose.
2. The intended audience (agents vs humans).
3. Domain glossary terms.
4. Any non-obvious constraints or boundaries (always / ask-first / never).

Never ask for the stack or the package manager — those are detected.

### 3. Detect and verify

```bash
python3 scripts/detect.py --path . --json > /tmp/new-project-setup-plan.json
```

The detector reads manifests and lockfiles, identifies the language(s)/framework(s),
package manager, and commands, and verifies each command against the manifest it came
from. It reports workspace/monorepo layouts and marks unverifiable commands as unknown.
It never executes repository-defined commands.

### 4. Propose, then apply

Preview the generated `AGENTS.md` (dry-run is the default) and show the diff:

```bash
python3 scripts/render.py --path . --plan /tmp/new-project-setup-plan.json
```

Only after the user approves, apply:

```bash
python3 scripts/render.py --path . --plan /tmp/new-project-setup-plan.json --apply
```

Rendering is idempotent: managed regions (between `<!-- generated:begin id=... -->` and
`<!-- generated:end id=... -->`) are regenerated, create-once sections are preserved, and a
pre-existing unmarked `AGENTS.md` is left untouched in favor of a sibling
`AGENTS.md.generated.md`.

## References

- `references/agents-md-contract.md` — marker contract, managed vs create-once sections,
  and line budget.
- The AI-readiness backlog (`docs/AI-READINESS-BACKLOG.md`) is not written by this
  skill, and this catalog ships no tool that reconciles it.
- `references/ai-readiness-checklist.md` — pointer to the vault research notes used as the
  on-demand audit reference.

## Guardrails

- Never read `.env` or emit real secret values; only `.env.example` with key names.
- Never execute repository-defined commands.
- Never overwrite a hand-written `AGENTS.md`.
- Keep the generated `AGENTS.md` under 200 lines.
