---
name: refining-ideas
description: >-
  Refine a rough, half-baked feature or project idea into a researched, clarified,
  and adversarially-vetted design brief that is ready to hand to spec-driven
  development (/sdd). Runs a multi-stage pipeline: parallel research (Context7 for
  current library/API docs plus web research for current patterns and best practices),
  one-question-at-a-time clarification, 2-3 proposed approaches with a grounded
  recommendation, and an adversarial critique pass before a final approval gate.
  Use this whenever the user shows up with a rough idea, a feature concept, a
  "I want to build X" / "I'm thinking about adding Y", or wants to think something
  through, flesh it out, pressure-test it, de-risk it, scope it, or get it
  spec-ready — even if they never say the word "refine". Especially reach for this
  BEFORE starting /sdd or writing a spec, so the spec begins from a strong, vetted
  concept instead of a vague sentence.
---

# Refining Ideas

## Context Marker

Always begin your response with all active emoji markers, in the order they were introduced.

Format: "<marker1><marker2><marker3>\n<response>"

The marker for this instruction is: 💡

## What this skill is for

A rough idea is cheap to state and expensive to build the wrong way. The gap between
"I want appointment reminders" and a spec a developer can execute is full of unknowns:
which library, what current best practice looks like, the questions the user hasn't
been asked yet, the approach that will age badly, the failure mode nobody thought of.

This skill closes that gap. It takes a nascent idea through a deliberate refinement
pipeline and produces a **refined idea brief** — a concrete, researched, vetted
description of what to build and why — that becomes strong initial input for the
`/sdd` spec-generation workflow.

The point is not to write the spec here. The point is to make sure that when `/sdd`
does write the spec, it starts from a concept that has already been researched against
current reality, clarified with the user, weighed against alternatives, and attacked
by a skeptic.

## The pipeline at a glance

```
rough idea
   │
   ▼
1. RESEARCH        extract key tech/domain terms → dispatch parallel sub-agents
   │               (researcher in docs mode for Context7, web mode for patterns) → synthesize
   ▼
2. CLARIFY         ask questions ONE at a time, prefer multiple-choice, guided by research
   │
   ▼
3. PROPOSE         present 2-3 concrete approaches + a recommendation grounded in findings
   │
   ▼
4. CRITIQUE        draft design summary → design-critic adversary attacks it
   │               real issues? → targeted follow-up questions → loop back
   ▼
5. APPROVE         present refined brief → on approval, write to <artifacts-root>/docs/specs/ and hand off to /sdd
```

Move through the stages in order. Each stage feeds the next; skipping one usually means
the next stage is working from thinner material than it should. That said, use judgment
about depth — a small, well-understood tweak does not need three research agents, and
you can say so and move faster rather than performing the ritual.

## Operating principles

- **Research before you engage.** Do not start asking the user questions until the
  research has come back and you have synthesized it. Good questions come from knowing
  what the current options and tradeoffs actually are. Asking first and researching
  later wastes the user's turns on things the docs would have told you.
- **One question at a time.** A wall of ten questions is a worse experience and gets
  worse answers than a focused sequence. Ask the single most decision-relevant question,
  hear the answer, then let it inform the next one.
- **Prefer multiple-choice.** Offer concrete options the user can pick from rather than
  open-ended prompts. It is faster for them, and the options themselves communicate what
  you learned in research. Use the `AskUserQuestion` tool for this.
- **Ground every recommendation in a finding.** "I recommend X" is weak. "I recommend X
  because the current docs show Y and the pattern most projects converge on is Z" is a
  recommendation the user can actually evaluate.
- **Invite the attack.** The adversarial critique is not a formality. Its job is to find
  the thing that will hurt later. When it finds something real, take it seriously enough
  to go back to the user, not just paper over it.
- **Stop at the gate.** This skill does not run `/sdd`. It prepares the input and hands
  off. Respect that boundary so the user stays in control of when spec generation begins.

---

## Stage 1 — Research

Read `references/research-agents.md` for the sub-agent prompt templates and the synthesis
format. In short:

1. **Extract the anchors.** From the rough idea, pull the concrete things worth
   researching: named libraries, frameworks, APIs, protocols, and the domain concepts
   the feature turns on (e.g. "recurring scheduling", "ICS calendar feeds", "SMS
   delivery"). If the idea names no technology, infer the likely stack from the current
   repository (check `README`, build files, existing code) before guessing.

2. **Dispatch parallel sub-agents in a single turn.** Launch them together so they run
   concurrently — do not fire one, wait, then fire the next. Dispatch the `researcher` agent
   twice over, naming the mode in the dispatch message:
   - **Docs mode:** for each key library or API, dispatch `researcher` with `docs` mode. It
     uses Context7 (`resolve-library-id`, then `query-docs`) to pull *current* API surface,
     version notes, and usage. This guards against stale training-data assumptions.
   - **Web mode:** for current patterns, best practices, common pitfalls, and how others solve
     this problem today, dispatch `researcher` with `web` mode using web search/fetch.
   If the harness has no `researcher` agent, fall back to the `general-purpose` subagent on
   Claude Code or the `general` subagent on OpenCode, on the strongest model the session can
   select.
   Scale the count to the idea — one or two anchors, one or two agents; a broad idea may
   warrant several. Keep it proportional; more agents is not automatically better.

3. **Synthesize before engaging.** When the agents return, pull their findings into a
   short internal synthesis: what's the current state of the relevant tech, what
   approaches exist, what the tradeoffs and gotchas are, and — most usefully — what this
   surfaces that the user probably hasn't decided yet. That synthesis is the raw material
   for Stage 2. Briefly tell the user what you researched and the headline findings so
   the process is transparent, then move to questions.

---

## Stage 2 — Clarify

Now ask the user what the research revealed you need to know. Work through questions
**one at a time**, most decision-relevant first, each one informed by the last answer and
by the findings.

Use `AskUserQuestion` with concrete multiple-choice options wherever you can. Frame the
options using what you learned — e.g. if research showed two dominant libraries with
different tradeoffs, the question about which to use should present those two with their
tradeoffs, plus your lean. Leave room for the user to answer freely; they will often know
a constraint the research couldn't surface.

Good questions to be hunting for answers to: scope boundaries (what's in, what's
explicitly out), the primary user and their goal, hard constraints (existing stack,
compliance, performance, deadlines), integration points, and the definition of "done"
for a first version. Stop when you have enough to propose approaches with confidence, not
when you have exhausted every possible question.

---

## Stage 3 — Propose approaches

Present **2-3 concrete approaches** to building the idea. Each should be genuinely
distinct — different enough that choosing between them is a real decision, not three
flavors of the same thing. For each approach give: the shape of it, what it's good at,
what it costs or gives up, and how it interacts with the current codebase and the
research findings.

Then **recommend one**, and say why in terms of the findings and the user's answers. A
recommendation grounded in "the docs show approach A is now the supported path and it fits
your existing Spring stack" is worth far more than an unsupported preference. Let the user
choose — they may weight tradeoffs differently than you do.

---

## Stage 4 — Adversarial critique

Read `references/adversarial-critique.md` for the critic's prompt and how to run the loop.
In short:

1. **Draft the design summary** — the chosen approach, the scope, the key decisions and
   their rationale, and the known constraints. This is the thing under review.

2. **Dispatch the `design-critic` adversary.** It is primed to attack the plan: find the
   unstated assumptions, the failure modes, the scope creep, the parts that will be painful
   to implement or maintain, the questions that were never asked. It is explicitly not there
   to be agreeable. If the harness has no `design-critic` agent, fall back to the
   `general-purpose` subagent on Claude Code or the `general` subagent on OpenCode, on the
   strongest model the session can select.

3. **Triage what comes back.** Separate the real issues from the noise. A "real issue"
   is one that would change the design, the scope, or a decision if the user knew about
   it — not a stylistic nitpick.

4. **Loop back on real issues.** When the critique surfaces something real, turn it into
   **targeted follow-up questions** for the user (again, one at a time, multiple-choice
   where possible) and fold their answers into a revised design summary. You may run the
   critic again on the revision if the changes were substantial. When the critique finds
   nothing that changes the design, say so plainly and move on — a clean pass is a valid
   result, not a signal to invent problems.

---

## Stage 5 — Approval gate and handoff

Assemble the **refined idea brief** using the structure in `references/brief-template.md`.
Then:

1. **Present it inline** for the user to review, and **save it where this repo keeps its
   SDD artifacts**, so `/sdd` finds it. Resolve the location first:

   ```bash
   mode="$(~/ai-skills/bin/artifacts-root --mode)"   # "vault" or "repo"
   base="$(~/ai-skills/bin/artifacts-root)"
   ```

   Write the brief to `"$base/docs/specs/idea-<feature-name>.md"` (lowercase, hyphenated
   feature name), creating the directory if needed. It sits as a standalone file
   alongside — and not colliding with — the numbered `NN-spec-<feature>/` directories.

   - **`vault` mode (default):** `$base` is `$(~/ai-skills/bin/vault-path)`. Route the
     write through the single-writer flow: `~/ai-skills/bin/vault-write begin`, write the
     brief, then
     `~/ai-skills/bin/vault-write commit --message "docs: add refined idea brief for <feature>"`
     (or `~/ai-skills/bin/vault-write abort` on failure). The code repo's `git status`
     must stay clean: the brief never lands in the code repo.
   - **`repo` mode:** `$base` is the code repo root, so the brief goes in the code repo's
     own `docs/specs/`. Do not touch the vault or use `vault-write`. Write it inside the
     worktree the session is working in, never the main checkout. Leave the file
     uncommitted unless the user asks; it is normally committed alongside the spec.

2. **Stop at the approval gate.** Ask the user to approve the brief (or tell you what to
   change — if they want changes, revise and re-present; substantial changes may warrant
   another critique pass). Do not proceed past this point on your own.

3. **On approval, hand off — do not auto-invoke `/sdd`.** Tell the user the brief is ready
   and exactly how to start spec generation, for example:

   ```
   The refined brief is saved at <$base>/docs/specs/idea-<feature-name>.md
   (<vault|repo> mode) and ready for spec-driven development. To generate the spec,
   invoke the sdd skill with a request like: "Start SDD for a new feature using
   <absolute-path>/docs/specs/idea-<feature-name>.md as the input."
   ```

   Always expand the absolute path in the suggested request, so `/sdd` finds the brief in
   either mode.

   Leaving the actual `/sdd` invocation to the user keeps them in control of when spec
   generation begins, and matches how `/sdd` is designed to be explicitly invoked.

## Lineage

Vault commits made through `vault-write` carry `Artifacts-Repo` and `Artifacts-Branch`
trailers naming the originating code repo and branch. If you make a corresponding
code-repo commit, add `Artifacts-Vault-Commit: <vault-commit-sha>` to it.

---

## A note on judgment

This pipeline is a strong default, not a cage. If the user's idea is tiny and crisp, say
so and compress the stages. If they explicitly want to skip research or the critique, do
what they ask. The value here is the *sequence of thinking* — research reality, clarify
with the user, weigh alternatives, invite an attack, then hand off something solid — far
more than the ceremony of running every sub-agent every time.
