# Adversarial critique

Stage 4 of the pipeline. Goal: find the thing that will hurt later, while it is still cheap
to fix — before the design becomes a spec and then code. A design that has survived a real
attack is worth far more to `/sdd` than one that has only ever been agreed with.

## Draft the design summary first

Write the thing under review. It should capture:

- **The idea**, in its refined form.
- **The chosen approach** (from Stage 3) and why it was chosen over the alternatives.
- **Scope:** what's in the first version, and what's explicitly out.
- **Key decisions** and their rationale, including the research findings behind them.
- **Known constraints:** stack, performance, compliance, deadlines, integration points.

This is the artifact you hand to the adversary.

## Dispatch the `design-critic` adversary

Dispatch the `design-critic` agent. If the harness has no `design-critic` agent, fall back to
`general-purpose` on Claude Code or `general` on OpenCode, on the strongest model the session can
select. Prime it to attack, not to agree.

Prompt template:

```
You are an adversarial reviewer. Your job is to find what is wrong, weak, or unexamined in
the design below — not to improve it, not to be encouraging. Assume it will be built as
written and go looking for what will hurt.

Attack these specifically:
- Unstated assumptions that, if false, break the design.
- Failure modes and edge cases the plan doesn't address (errors, concurrency, scale,
  empty/hostile input, partial failure, security, data integrity).
- Scope problems — hidden complexity, scope creep, a first version that's secretly huge.
- Approach risk — where the chosen approach ages badly, locks in, or fights the existing
  codebase.
- Questions that were never asked but should have been.

For each issue: state it, say why it matters, and rate it critical / significant / minor.
Be concrete. A vague worry is not useful; "X fails when Y because Z" is. If the design is
genuinely sound in some area, say so briefly rather than manufacturing a complaint.

Design under review:
<design summary>
```

## Triage and loop

Separate real issues from noise.

- **A real issue** would change the design, the scope, or a decision if the user knew about
  it. Critical and significant findings usually qualify; minor stylistic points usually
  don't.
- **On real issues, loop back to the user.** Turn each into a targeted follow-up question —
  one at a time, multiple-choice where you can, framed with the tradeoff the critique
  exposed. Fold the answers into a revised design summary. If the revision changed
  substantially, it is reasonable to run the adversary once more on the new version.
- **On a clean pass, say so.** If the critique finds nothing that changes the design, tell
  the user plainly that the design held up and what was checked. Do not invent problems to
  justify the stage — a clean pass is a real and valuable outcome.

Avoid infinite loops. One or two critique rounds is normal. If you find yourself on a third,
the remaining issues are probably judgment calls for the user to make at the approval gate,
not blockers — surface them there and move on.
