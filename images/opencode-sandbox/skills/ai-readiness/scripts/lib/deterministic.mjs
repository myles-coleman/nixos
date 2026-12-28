// ── Script-only (deterministic) audit report ─────────────────────────────────

// Builds an audit JSON from audit.mjs facts with no model in the loop. Only
// `final` verdicts are scored; every other check is listed in `not_evaluated[]`
// with a reason, and none of them count toward the summary totals. Checks the
// repo config skips keep their verdict plus `skip: { reason }` and are left out
// of `summary` like N/A; `summary_without_skips` counts them. The top-level
// `config` block (appliedConfig) says what the config changed.

import { basename } from "node:path";
import { REGISTRY } from "./verdicts.mjs";
import { CHECK_IDS, checkOf, numberOf } from "./checks.mjs";
import { CONFIG_FILE, appliedConfig } from "./config.mjs";
import { enrichCheck } from "./check-explain.mjs";
import { armOf } from "./arm-phases.mjs";
import { SHALLOW_NOTE } from "./detectors/history.mjs";

export { appliedConfig };

export const NOT_EVALUATED_REASONS = [
  "candidate",
  "judgment",
  "inputs-missing",
];

// A row's identity: ID, report number, phase name (`section`), title and ARM criterion.
export const rowOf = (id) => ({
  id,
  number: numberOf(id),
  section: checkOf(id).phaseName,
  title: checkOf(id).title,
  arm: armOf(id),
});

const GATE_FLAG = { harness: "--harnesses", monorepo: "--monorepo" };
const GATE_ANSWER = { harness: "harnesses", monorepo: "monorepo" };

// Why a check is not evaluated, with a short note for the report.
export function notEvaluatedFor(facts, id) {
  const scorer = REGISTRY[id];
  const meta = checkOf(id);
  if (!scorer) {
    return {
      reason: "judgment",
      note: "Needs AI review: judgment check with no script verdict.",
    };
  }
  if (!facts.verdicts?.[id]) {
    // Answer-decided checks (planning-workflow, ai-code-review,
    // independent-ai-review) stay judgment calls until their answers are set.
    const answerKeys = (scorer.inputs ?? []).filter((p) =>
      p.startsWith("answers."),
    );
    if (answerKeys.length) {
      const unanswered = answerKeys.filter(
        (p) => facts.answers?.[p.slice("answers.".length)] == null,
      );
      const how = unanswered.length
        ? `, or set ${unanswered.join(" and ")} in ${CONFIG_FILE}`
        : "";
      return {
        reason: "judgment",
        note: `Needs AI review: judgment check with no script verdict${how}.`,
      };
    }
    return {
      reason: "inputs-missing",
      note: "Not evaluated: the script had no verdict for these facts.",
    };
  }
  // Only point at a flag when the answer would actually make the verdict final;
  // always-candidate scorers (e.g. agent-tool-hooks) stay candidate either way.
  const gate = meta.gate;
  const key = GATE_ANSWER[gate] ?? gate;
  if (gate && meta.method !== "hybrid" && facts.answers?.[key] == null) {
    const how = GATE_FLAG[gate]
      ? `pass ${GATE_FLAG[gate]} (or set answers.${key} in ${CONFIG_FILE})`
      : `set answers.${key} in ${CONFIG_FILE}`;
    return {
      reason: "candidate",
      note: `Needs AI review: ${how} to make this verdict final.`,
    };
  }
  return {
    reason: "candidate",
    note: "Needs AI review: script verdict is a candidate to confirm.",
  };
}

const describeHarnesses = (h) => (h ? h.join(", ") : "not passed");
const describeMonorepo = (m) =>
  m === "no" ? "No" : m ? m.join(", ") : "not passed";

const fromConfig = (facts, key) =>
  facts.answer_sources?.[key] === "config" ? " (from config)" : "";

export function buildDeterministicReport(
  facts,
  { includeCandidates = false } = {},
) {
  const answers = facts.answers ?? { harnesses: null, monorepo: null };
  const checks = [];
  const notEvaluated = [];
  const config = appliedConfig(facts);
  // Config skips in scope, on evaluated and not-evaluated checks alike.
  const skips = new Set(config?.skips_applied ?? []);
  const skipOf = (id) =>
    skips.has(id)
      ? (facts.verdicts?.[id]?.skip ?? {
          reason: facts.config.skips[id].reason,
        })
      : null;

  const ids = CHECK_IDS;
  for (const id of ids) {
    const row = rowOf(id);
    const v = facts.verdicts?.[id];
    if (v && v.confidence === "final") {
      // Deterministic mode is script-only: force method "script" even for checks
      // whose rubric defaults to AI/hybrid when a model is in the loop.
      const check = enrichCheck({
        ...row,
        status: v.status,
        evidence: v.evidence,
        remediation: v.remediation,
        method: "script",
        inputs: v.inputs,
      });
      const skip = skipOf(id);
      if (skip) check.skip = skip;
      checks.push(check);
      continue;
    }
    const entry = { ...row, ...notEvaluatedFor(facts, id) };
    if (includeCandidates && entry.reason === "candidate") {
      entry.candidate = {
        status: v.status,
        evidence: v.evidence,
        remediation: v.remediation,
      };
    }
    const skip = skipOf(id);
    if (skip) entry.skip = skip;
    notEvaluated.push(entry);
  }

  const counts = (list) =>
    Object.fromEntries(
      [
        ["pass", "Pass"],
        ["partial", "Partial"],
        ["fail", "Fail"],
        ["na", "N/A"],
      ].map(([k, s]) => [k, list.filter((c) => c.status === s).length]),
    );
  const counted = checks.filter((c) => !c.skip);
  const byReason = Object.fromEntries(
    NOT_EVALUATED_REASONS.map((r) => [
      r,
      notEvaluated.filter((s) => s.reason === r).length,
    ]),
  );
  const reasonText = NOT_EVALUATED_REASONS.filter((r) => byReason[r] > 0)
    .map((r) => `${byReason[r]} ${r}`)
    .join(", ");
  const nSkipped = checks.length - counted.length;
  const configText = nSkipped
    ? `${nSkipped === 1 ? "1 evaluated check" : `${nSkipped} evaluated checks`} skipped by ${config.path} and left out of these counts. `
    : "";
  const mismatches = facts.answer_discrepancies ?? [];
  const mismatchText = mismatches.length
    ? `${mismatches.length === 1 ? "1 answer doesn't" : `${mismatches.length} answers don't`} match the scan: ${mismatches.map((d) => d.key).join(", ")}. `
    : "";
  // A shallow clone: its history checks' candidates are not evaluated.
  const shallow = facts.git_history?.shallow ? facts.git_history : null;
  const shallowText = shallow
    ? `${SHALLOW_NOTE}: deepen with ${shallow.deepen_command} and re-run. `
    : "";

  return {
    // 2: adds `config`.
    // 3: skipped[] is not_evaluated[] (summary.skipped -> summary.not_evaluated);
    //    config skips add per-check `skip`, summary.skipped, summary_without_skips.
    // 4: checks and not_evaluated rows gain `id`; `number` is the report order;
    //    config.skips_applied lists IDs.
    // 5: `arm` is { phase, criterion }: a phase slug and a criterion name;
    //    Sections in `scope` lists phase slugs.
    schema_version: 5,
    mode: "deterministic",
    generated_at: facts.generated_at,
    repo_root: facts.repo_root,
    skill_version: facts.skill_version ?? null,
    scope: [
      facts.repo_identity?.repo ?? basename(facts.repo_root ?? ""),
      "Mode=Deterministic (script only)",
      `Monorepo=${describeMonorepo(answers.monorepo)}`,
      "Sections=All",
    ],
    target_harnesses: answers.harnesses ?? [],
    is_monorepo: answers.monorepo === null ? null : answers.monorepo !== "no",
    answers,
    config,
    ...(shallow ? { git_history: shallow } : {}),
    // Skips applied: skipped checks are left out like N/A. pass + partial +
    // fail + na + skipped = evaluated.
    summary: {
      ...counts(counted),
      skipped: nSkipped,
      evaluated: checks.length,
      total: ids.length,
      not_evaluated: byReason,
      narrative:
        `Script-only report: ${checks.length} of ${ids.length} checks evaluated from final verdicts, with no model in the loop. ` +
        `${notEvaluated.length} not evaluated${reasonText ? ` (${reasonText})` : ""}. ` +
        `Answers used: harnesses ${describeHarnesses(answers.harnesses)}${fromConfig(facts, "harnesses")}; ` +
        `monorepo ${describeMonorepo(answers.monorepo)}${fromConfig(facts, "monorepo")}. ` +
        configText +
        mismatchText +
        shallowText +
        "Run /ai-readiness for a full audit.",
    },
    // Every evaluated check counted, skipped or not.
    summary_without_skips: counts(checks),
    checks,
    not_evaluated: notEvaluated,
  };
}
