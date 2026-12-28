# Refined idea brief — output template

Stage 5 output. This is what the whole pipeline produces: a concrete, researched, vetted
description of what to build and why, written to `docs/specs/idea-<feature-name>.md` and
handed to `/sdd` as strong initial input.

It is **not** a spec. Do not write user-story lists, acceptance criteria, task breakdowns,
or proof artifacts — that is `/sdd`'s job in Phase 1, and it will build them from this brief.
Your job is to give it a concept that is already de-risked. Keep the brief tight and
decision-dense; every line should be something `/sdd` would otherwise have had to guess.

## Structure

Use this template. Trim sections that genuinely don't apply rather than padding them.

```markdown
# Refined Idea: <Feature Name>

## Summary
One or two sentences: what this is and the value it delivers. Plain language.

## Problem / Motivation
What need or gap this addresses, and for whom. Why it's worth building now.

## Chosen Approach
The approach selected in refinement, described concretely enough to picture. Name the
key technologies, integration points, and how it fits the existing codebase.

## Why This Approach
The rationale, grounded in the research findings and the user's answers. Reference the
alternatives that were considered and the tradeoff that decided it — future readers
(and /sdd) benefit from knowing what was already weighed and rejected.

## Scope
- **In scope (first version):** the concrete things this includes.
- **Out of scope (for now):** what was deliberately deferred, so the boundary is explicit.

## Key Decisions
The decisions made during refinement and their rationale. These are the things /sdd
should treat as settled rather than re-open.

## Constraints & Considerations
Stack, performance, security/compliance, deadlines, integration constraints, and anything
the design must respect.

## Research Findings (condensed)
The findings that shaped the design: current library/API facts, version notes, best-practice
patterns, and gotchas to design around. Cite specifics — this is what makes the brief more
than an opinion.

## Adversarial Review Outcome
What the critique surfaced and how it was resolved: issues found, decisions taken in
response, and any residual risks the user has knowingly accepted. If the design passed
clean, say so and note what was checked.

## Open Questions for Spec Generation
Anything still genuinely open that /sdd Phase 1 should resolve while writing the spec. Keep
this short — most questions should have been closed during refinement, not punted here.
```

## After writing

- Present the brief inline for review and save it to `docs/specs/idea-<feature-name>.md`
  (create `docs/specs/` if absent).
- Hold at the approval gate. On approval, hand off to `/sdd` — do not invoke it yourself.
