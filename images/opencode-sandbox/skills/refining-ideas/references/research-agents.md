# Research sub-agents

Stage 1 of the pipeline. Goal: replace training-data assumptions with what is *currently*
true about the technologies and patterns the idea depends on, and surface the decisions
the user hasn't made yet — before you ask them anything.

## Extracting anchors

From the rough idea, list the concrete things worth researching:

- **Named technologies:** libraries, frameworks, APIs, protocols, services the idea calls
  out by name.
- **Domain concepts:** the ideas the feature turns on even when no library is named
  (e.g. "recurring appointments", "calendar feed", "webhook retries", "rate limiting").
- **Stack context:** if the idea names no technology, infer the likely stack from the
  repository first — check `README`, build files (`pom.xml`, `package.json`, etc.),
  and existing code — so research targets what will actually be used, not a guess.

Keep the list proportional to the idea. One or two anchors is normal; a broad idea may
have several.

## Dispatching (all in one turn, so they run concurrently)

Launch the agents together in a single response. Do not serialize them.

### Docs agent — researcher, docs mode

One per key library/API. Dispatch the `researcher` agent with `docs` mode. If the harness has no
`researcher` agent, fall back to `general-purpose` on Claude Code or `general` on OpenCode, on the
strongest model the session can select.

Prompt template:

```
Research the CURRENT documentation for <library/API name> as it relates to: <what the
idea needs it to do>.

Use Context7: call resolve-library-id to find the library, then query-docs (formerly
get-library-docs) for the areas above. Do not rely on prior knowledge — the point is to
catch anything that changed recently.

Report back, concisely:
- The current, supported API surface for this use case (methods, config, signatures).
- Version/compatibility notes that matter (deprecations, breaking changes, minimum versions).
- The idiomatic current usage pattern, with a short code sketch.
- Any gotchas, footguns, or "don't do X anymore" guidance.
- Open questions this raises that the user will need to decide.

Keep it tight — findings, not a tutorial.
```

### Web-research agent — researcher, web mode

For current patterns, best practices, and how this problem is solved today. Dispatch the
`researcher` agent with `web` mode. If the harness has no `researcher` agent, fall back to
`general-purpose` on Claude Code or `general` on OpenCode, on the strongest model the session can
select.

Prompt template:

```
Research current best practices and common approaches (as of now) for: <the problem the
idea is solving, in plain terms>.

Use web search/fetch against high-quality, current sources. Focus on how practitioners
solve this today, not history.

Report back, concisely:
- The 2-3 dominant approaches people use, with the tradeoff that separates them.
- Current best-practice guidance and any consensus that has shifted recently.
- Common pitfalls and failure modes to design around.
- Notable examples or reference implementations worth knowing about.
- Open questions this raises that the user will need to decide.

Keep it tight — findings and tradeoffs, not a literature review.
```

## Synthesizing before you engage the user

When the agents return, do not dump their output at the user. Pull it into a short internal
synthesis and answer, for yourself:

- **Current state:** what's true now about the relevant tech and patterns.
- **The option space:** what genuinely different approaches exist, and the tradeoff axis
  between them (this seeds Stage 3).
- **Gotchas:** what will bite during implementation if unaddressed.
- **Undecided-by-the-user:** the choices the findings expose that the user hasn't made.
  These become your Stage 2 questions.

Then give the user a brief, honest summary — what you researched and the headline findings
— so the process is transparent, and move into one-at-a-time clarifying questions.
