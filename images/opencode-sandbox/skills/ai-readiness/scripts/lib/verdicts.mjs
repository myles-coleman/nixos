// ── Verdicts for scripted checks ─────────────────────────────────────────────

// Turns the facts JSON into per-check verdicts the LLM can copy (`final`) or
// confirm (`candidate`). Each check's metadata (title, method, gate, briefing,
// tip) lives in checks.json. Its scoring is `lib/checks/<id>.mjs`, which
// exports `check`:
//
//   export const check = {
//     id: "<check-id>",             // its ID in checks.json; the file name too
//     needs: ["json.path", ...],    // facts that must be non-null; else no verdict
//     inputs: ["json.path", ...],   // paths cited in the verdict (defaults to needs)
//     scoreAnyway: (facts) => bool, // optional, for briefing checks: score without a readable briefing when true
//     score: (facts, ctx) => verdict(status, evidence, remediation),
//   }
//
// The harness loads every top-level file under lib/checks that exports
// `check`. Shared helpers live in `lib/checks/lib/<topic>.mjs`. From
// checks.json: `method:
// "hybrid"` makes every verdict a candidate (script points, LLM decides)
// unless `score` returns `confidence: "final"`; `gate` keeps it a candidate
// until that answer is known; `tip` marks a recommended check, whose N/A
// keeps its remediation as a suggestion (a shared briefing N/A keeps the
// tip); `briefing` means it reads the instruction file (facts.briefing).
//
// `score` may also return `confidence: "candidate"` on the verdict to demote a
// single result (e.g. when the evidence is ambiguous), or null for no verdict:
// checks decided by an answer alone (planning-workflow, ai-code-review,
// independent-ai-review) return null while it is unanswered and cite it as
// `answers.<key>` in `inputs`. To add a check, add it to checks.json, its
// rubric to references/checks.md and, when the script scores it,
// `lib/checks/<id>.mjs`. Contract: references/verdicts.md.
//
// Briefing checks read the file facts.briefing chose.
// They all Fail when Claude Code and another targeted harness would see
// different instructions, and are N/A when no targeted harness reads one;
// agents-md-only-instruction-file scores the instruction files themselves.

import { clip, get, isClaude, list, q, verdict } from "./verdicts/helpers.mjs";
import { loadChecks } from "./checks/load.mjs";
import { CHECK_IDS, byOrder, checkOf, sectionOf } from "./checks.mjs";

export { sectionOf };

// In report order, so verdicts come out in the order the report lists them.
const discovered = await loadChecks();
export const REGISTRY = Object.fromEntries(
  discovered
    .map((check) => [check.id, check])
    .sort(([a], [b]) => byOrder(a, b)),
);

// The shared verdict of every briefing check when the briefing isn't readable.
// A recommended check's N/A keeps its `tip`.
function briefingVerdict(b, meta) {
  if (b.state === "none")
    return verdict(
      "N/A",
      `briefing.state: none (${b.reason}); the check "AGENTS.md is the only instruction file" scores the instruction files.`,
      meta.tip ?? null,
    );
  return verdict(
    "Fail",
    `Not yet: ${b.reason}.`,
    "Make AGENTS.md the only instruction file, so every harness reads the same briefing.",
  );
}

// ── answers no one could find (--unattended) ─────────────────────────────────

// The checks each pre-flight answer decides, and when (default: always). When
// no one can answer and the agent couldn't infer an answer (answer_sources
// "not-found"), each such check is a final N/A that says which answer is
// missing and what the scan looked at, instead of assuming a value.
// monorepo-skill-scoping has no scorer; its N/A comes from here alone.
const H = { key: "harnesses" };
const M = { key: "monorepo" };
const P = { key: "planning_workflow" };
// Only when the repo doesn't settle it: SKILL.md Step 2 asks no question otherwise.
const AI_REVIEW = {
  key: "ai_review",
  when: (f) =>
    f.code_review?.ai_review_inferred?.needs_user_confirmation !== false,
};
export const ANSWER_NEEDS = {
  // Only CLAUDE.md-only setups score by the harnesses.
  "agents-md-only-instruction-file": [
    { ...H, when: (f) => f.briefing?.setup?.kind === "claude_only" },
  ],
  "long-form-doc-references": [H],
  "nested-agents-md": [M],
  "skills-in-every-harness": [H],
  "mcp-server-docs": [H],
  "destructive-action-guardrails": [H],
  "no-go-zones": [H],
  "monorepo-skill-scoping": [M],
  "agent-tool-hooks": [H],
  "required-ci-checks": [
    {
      key: "required_checks",
      when: (f) =>
        f.online?.status !== "answered" &&
        !f.security_gates?.required_checks_signals?.github_settings_yml
          ?.required_checks,
    },
  ],
  "secrets-scanning": [
    {
      key: "secret_scanning",
      when: (f) =>
        f.online?.secret_scanning?.status !== "answered" &&
        !f.security_gates?.secrets_scanning?.detected,
    },
  ],
  "mcp-on-demand": [H],
  "mcp-scoped": [H],
  "agent-sandbox": [H],
  "planning-workflow": [P],
  "issue-acceptance-criteria": [P],
  "ai-code-review": [AI_REVIEW],
  "independent-ai-review": [
    AI_REVIEW,
    {
      key: "ai_review_model",
      when: (f, ctx) =>
        ctx.ai_review === "yes" || ctx.ai_review === "partially",
    },
  ],
  // Asked only when a tracked app has no ticket integration at all.
  "errors-become-work": [
    {
      key: "error_tickets",
      when: (f) => {
        const e = f.momentum?.error_tracking;
        return Boolean(
          e &&
          !e.integrations.length &&
          e.apps.some((a) => a.entry_point && a.trackers.length),
        );
      },
    },
  ],
};

// What the scan looked at for each answer, for the N/A's evidence.
const LOOKED_AT = {
  harnesses: (f) =>
    `inventory.harness_files.suggested_harnesses: ${list(f.inventory?.harness_files?.suggested_harnesses ?? []) || "none"}`,
  monorepo: (f) => {
    const p = f.inventory?.projects;
    return `inventory.projects.suggested_monorepo: ${q(p?.suggested_monorepo ?? null)}${p?.suggested_monorepo_reason ? ` (${p.suggested_monorepo_reason})` : ""}`;
  },
  ai_review: (f) => {
    const ai = f.code_review?.ai_review_inferred;
    return `code_review.ai_review_inferred.configured: ${q(ai?.configured ?? null)}${ai?.model_evidence ? ` (${ai.model_evidence})` : ""}`;
  },
  ai_review_model: (f) =>
    `code_review.ai_review_inferred.model_separation: ${q(f.code_review?.ai_review_inferred?.model_separation ?? null)}`,
  planning_workflow: (f) => {
    const hits = f.specs?.planning_mentions ?? [];
    return `specs.planning_mentions: ${
      hits.length
        ? list(
            hits.map((h) => `${h.file}:${h.line}`),
            2,
          )
        : "none"
    }`;
  },
  error_tickets: (f) => {
    const e = f.momentum?.error_tracking;
    const trackers = [
      ...new Set((e?.apps ?? []).flatMap((a) => a.trackers.map((t) => t.name))),
    ];
    return `momentum.error_tracking: ${list(trackers, 2) || "no tracker"}, no ticket integration in the repo`;
  },
  required_checks: (f) => {
    const yml = f.security_gates?.required_checks_signals?.github_settings_yml;
    return `${f.online?.requested ? `--online: ${f.online.reason ?? f.online.status}` : "no --online"}; ${yml?.exists ? `${yml.path} declares no required checks` : "no .github/settings.yml"}`;
  },
  secret_scanning: (f) =>
    `no secrets scanner in CI or pre-commit; ${f.online?.requested ? `--online: ${f.online.secret_scanning?.reason ?? f.online.reason ?? "host scanning not read"}` : "no --online"}`,
};

// The answer key that leaves check `id` N/A, or null.
function notFoundKey(id, facts, ctx, notFound) {
  return (
    (ANSWER_NEEDS[id] ?? []).find(
      (n) => notFound.has(n.key) && (!n.when || n.when(facts, ctx)),
    )?.key ?? null
  );
}

function notFoundVerdict(key, facts) {
  return {
    status: "N/A",
    evidence: clip(
      `Unverified: answers.${key} not found (no one to answer, and the agent couldn't infer it); looked at ${LOOKED_AT[key](facts)}.`,
    ),
    remediation: null,
    confidence: "final",
    inputs: [`answers.${key}`],
    not_found: key,
  };
}

// The facts' `unattended` block: the answers the agent inferred, and each
// not-found answer with the checks it left N/A. Not-found answers no check
// needed (e.g. required_checks when --online read the host) are left out.
export function unattendedAnswers(facts) {
  const sources = facts.answer_sources ?? {};
  const inferred = Object.keys(sources).filter(
    (k) => sources[k] === "inferred",
  );
  const not_found = {};
  for (const [id, v] of Object.entries(facts.verdicts ?? {})) {
    if (v.not_found) (not_found[v.not_found] ??= []).push(id);
  }
  return { inferred, not_found };
}

// ── remote reusable workflows not read ───────────────────────────────────────

// Checks whose facts include what CI runs (each CI file's text with the
// workflows it calls). When a GitHub workflow calls a reusable workflow in
// another repo that wasn't read (no --online or --remote-workflows, no access,
// or over a limit), that workflow may run what such a check looks for, so a
// verdict more CI could raise is a `candidate` whose evidence starts
// "Incomplete:", not a confident "no SAST". Each entry says which verdicts
// more CI could raise; the rest, and every Pass and N/A, stand.
const FAIL_OR_PARTIAL = (v) => v.status === "Fail" || v.status === "Partial";
// CI only lifts a Fail to Partial here: pre-commit (or the host) decides Pass.
const FAIL_ONLY = (v) => v.status === "Fail";
export const REMOTE_CI_CHECKS = {
  // Unless pre-commit runs nothing for CI to mirror.
  "pre-commit-in-ci": (v, f) =>
    v.status === "Fail" ||
    (v.status === "Partial" &&
      Object.values(f.guardrails?.coverage ?? {}).some((c) => c.pre_commit)),
  "pre-commit-type-check": FAIL_ONLY,
  "strict-types": FAIL_OR_PARTIAL,
  "pre-commit-unit-tests": FAIL_ONLY,
  "end-to-end-confidence": FAIL_OR_PARTIAL,
  "coverage-floor": FAIL_OR_PARTIAL,
  "secrets-scanning": FAIL_ONLY,
  sca: FAIL_OR_PARTIAL,
  sast: FAIL_OR_PARTIAL,
  dast: FAIL_OR_PARTIAL,
  "dependency-audit": FAIL_OR_PARTIAL,
  "self-checking-briefing": FAIL_OR_PARTIAL,
  "loop-speed-tracked": FAIL_OR_PARTIAL,
  "code-health-watched": FAIL_OR_PARTIAL,
  "readiness-re-run": FAIL_OR_PARTIAL,
};

// Evidence is clipped short, so the note names only the count and why; the
// workflows and reasons are in the cited facts.
const UNREAD_WHY = {
  "not-fetched": "not fetched",
  unreachable: "unreachable",
  invalid: "unsafe ref",
  limit: "over a limit",
};
function incompleteNote(unread) {
  const why = [
    ...new Set(unread.map((u) => UNREAD_WHY[u.status] ?? u.status)),
  ].join(", ");
  return `Incomplete: ${unread.length} remote reusable workflow${unread.length === 1 ? "" : "s"} not read (${why}). `;
}

// ── entry point ──────────────────────────────────────────────────────────────

// Answer keys besides harnesses/monorepo, passed to scorers as-is on ctx.
// Each is also a `gate` name in checks.json.
const OTHER_ANSWERS = [
  "ai_review",
  "ai_review_model",
  "planning_workflow",
  "error_tickets",
  "code_health",
  "required_checks",
  "secret_scanning",
];
// Every `gate` a check in checks.json may name.
export const GATES = ["harness", "monorepo", ...OTHER_ANSWERS];

// answers: { harnesses: string[] | null, monorepo: "no" | string[] | null,
// plus the OTHER_ANSWERS keys (string | null) }, already merged flag > config.
// A null answer means the question hasn't been asked yet: harness-gated checks
// assume Claude Code is targeted, and gated checks come back as `candidate`.
// A skip in facts.config.skips adds `skip: { reason }` to the script's verdict
// and changes nothing else.
export function buildVerdicts(facts, answers = {}) {
  const harnesses = answers.harnesses ?? null;
  const monorepo = answers.monorepo ?? null;
  const ctx = {
    harnesses,
    claude: harnesses === null || harnesses.some(isClaude),
    monorepo,
  };
  for (const k of OTHER_ANSWERS) ctx[k] = answers[k] ?? null;
  ctx.answer_sources = facts.answer_sources ?? {};
  // Answers no one could find count as known: the checks that need them are N/A.
  const notFound = new Set(
    Object.keys(ctx.answer_sources).filter(
      (k) => ctx.answer_sources[k] === "not-found",
    ),
  );
  const known = {
    harness: harnesses !== null || notFound.has("harnesses"),
    monorepo: monorepo !== null || notFound.has("monorepo"),
  };
  for (const k of OTHER_ANSWERS) known[k] = ctx[k] !== null || notFound.has(k);
  const unreadRemote =
    facts.guardrails?.ci_workflows?.remote_workflows?.unread ?? [];
  const out = {};
  for (const [id, check] of Object.entries(REGISTRY)) {
    const meta = checkOf(id);
    const brief = meta.briefing && facts.briefing;
    const shared =
      brief && brief.state !== "read" && !check.scoreAnyway?.(facts);
    if (!shared && check.needs.some((p) => get(facts, p) == null)) continue;
    const missing = notFoundKey(id, facts, ctx, notFound);
    if (missing) {
      out[id] = notFoundVerdict(missing, facts);
      continue;
    }
    const v = shared ? briefingVerdict(brief, meta) : check.score(facts, ctx);
    if (!v) continue;
    // CI that calls a remote workflow nobody read may do what this check wants.
    const incomplete =
      !shared &&
      unreadRemote.length > 0 &&
      Boolean(REMOTE_CI_CHECKS[id]?.(v, facts));
    // A briefing chosen from the repo's config, not the answers, is a guess.
    const candidate =
      (!shared && meta.method === "hybrid" && v.confidence !== "final") ||
      v.confidence === "candidate" ||
      (meta.gate != null && !known[meta.gate]) ||
      // The briefing pick turns on the harnesses: without an answer it stays a guess.
      Boolean(brief && brief.harness_dependent && harnesses === null) ||
      incomplete;
    out[id] = {
      status: v.status,
      evidence: clip(
        incomplete ? incompleteNote(unreadRemote) + v.evidence : v.evidence,
      ),
      // A recommended check's N/A keeps its suggestion, so the report still shows the tip;
      // a candidate keeps it too, for the model if it lowers the score.
      remediation:
        (!candidate &&
          (v.status === "Pass" || (v.status === "N/A" && !meta.tip))) ||
        v.remediation == null
          ? null
          : clip(v.remediation),
      confidence: candidate ? "candidate" : "final",
      inputs: [
        ...(shared
          ? ["briefing.state", "briefing.reason"]
          : brief
            ? ["briefing.file", ...(check.inputs ?? check.needs)]
            : (check.inputs ?? check.needs)),
        ...(incomplete
          ? ["guardrails.ci_workflows.remote_workflows.unread"]
          : []),
      ],
    };
  }

  // Checks with no scorer that an answer decides (monorepo-skill-scoping).
  for (const id of Object.keys(ANSWER_NEEDS)) {
    if (REGISTRY[id]) continue;
    const missing = notFoundKey(id, facts, ctx, notFound);
    if (missing) out[id] = notFoundVerdict(missing, facts);
  }

  // Skips keep the verdict; checks the script doesn't score have nothing to
  // attach to and are listed in config_applied.skips_applied instead.
  for (const [id, s] of Object.entries(facts.config?.skips ?? {})) {
    if (out[id]) out[id].skip = { reason: clip(s.reason) };
  }
  // In report order, scorer-less verdicts included.
  return Object.fromEntries(
    CHECK_IDS.filter((id) => out[id]).map((id) => [id, out[id]]),
  );
}
