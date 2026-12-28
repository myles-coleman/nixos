// ── Audit JSON from the facts plus the agent's changes ───────────────────────

// The agent writes only what it decides: judgment checks, candidates it
// changes, overrides of final verdicts, and the narrative. Every other check
// keeps the script's verdict. buildAudit merges the two, fills titles,
// sections, ARM criteria and skips, counts the summary, and lists problems.
//
// changes = {
//   narrative: "…",
//   model?: "<model ID>",                       // the model that scored the audit
//   answers?: { ai_review, planning_workflow }, // only when the facts lack them
//                                               // and someone could answer
//   checks: { "<check-id>": [status, evidence, remediation|null], … }
// }

import { basename } from "node:path";
import { enrichCheck } from "./check-explain.mjs";
import { rowOf } from "./deterministic.mjs";
import { CHECK_IDS, checkOf, isCheck } from "./checks.mjs";
import { normalizeAnswer } from "./config.mjs";

// 3: rows gain `id`; `number` is the check's place in report order.
// 4: `arm` is { phase, criterion }: a phase slug and a criterion name.
export const AUDIT_SCHEMA_VERSION = 4;
const STATUSES = ["Pass", "Partial", "Fail", "N/A"];

const yesNo = (v) => (v ? v[0].toUpperCase() + v.slice(1) : null);
// The checks an unresolved answer would decide; with --unattended they are N/A.
const ANSWER_CHECKS = {
  ai_review: ["ai-code-review", "independent-ai-review"],
};

function scopeAnswers(facts) {
  const a = facts.answers ?? {};
  const inferred = facts.code_review?.ai_review_inferred;
  return {
    ai_review:
      a.ai_review ??
      (inferred && inferred.needs_user_confirmation === false
        ? inferred.configured
          ? "yes"
          : "no"
        : null),
  };
}

function skipOf(facts, id) {
  if (!(facts.config_applied?.skips_applied ?? []).includes(id)) return null;
  return (
    facts.verdicts?.[id]?.skip ?? {
      reason: facts.config?.skips?.[id]?.reason ?? "",
    }
  );
}

// What this run was: the model that scored it (from the changes file), when the
// facts were gathered and the audit written, the seconds in between (the
// model's scoring time; pre-flight questions come before the last facts run).
// The date is generated_at.
function runOf(facts, changes, { now }, errors) {
  let model = null;
  if (changes?.model != null) {
    if (typeof changes.model === "string" && changes.model.trim())
      model = changes.model.trim();
    else
      errors.push(
        "model must be a non-empty string (your model ID) or left out",
      );
  }
  const started = Date.parse(facts.generated_at ?? "");
  const finished = now instanceof Date ? now : new Date();
  const duration = Number.isNaN(started)
    ? null
    : Math.max(0, Math.round((finished.getTime() - started) / 1000));
  return {
    model,
    started_at: Number.isNaN(started) ? null : facts.generated_at,
    finished_at: finished.toISOString(),
    duration_seconds: duration,
  };
}

const asRow = (c) =>
  Array.isArray(c)
    ? { status: c[0], evidence: c[1], remediation: c[2] ?? null }
    : (c ?? null);

export function buildAudit(facts, changes, { now = new Date() } = {}) {
  const errors = [];
  const given = changes?.checks ?? {};
  const ids = CHECK_IDS;
  for (const k of Object.keys(given)) {
    if (/^\d+$/.test(k))
      errors.push(
        `check ${k}: key checks by ID (the worklist and the facts' verdicts use them), not number`,
      );
    else if (!isCheck(k)) errors.push(`check ${k}: no such check ID`);
  }

  const checks = [];
  const stats = { kept: 0, changed: 0, judged: 0, overrides: 0 };
  for (const n of ids) {
    const v = facts.verdicts?.[n];
    const c = asRow(given[n]);
    let row;
    if (!c) {
      if (!v) {
        errors.push(`check ${n}: no script verdict; judge it`);
        continue;
      }
      row = {
        status: v.status,
        evidence: v.evidence,
        remediation: v.remediation ?? null,
      };
      stats.kept++;
    } else {
      if (!STATUSES.includes(c.status))
        errors.push(`check ${n}: status must be one of ${STATUSES.join(", ")}`);
      if (typeof c.evidence !== "string" || !c.evidence.trim())
        errors.push(`check ${n}: evidence is empty`);
      if (
        (c.status === "Fail" || c.status === "Partial") &&
        !(typeof c.remediation === "string" && c.remediation.trim())
      ) {
        errors.push(`check ${n}: ${c.status} needs a remediation`);
      }
      if (v?.confidence === "final") {
        if (!String(c.evidence).startsWith("Override:"))
          errors.push(
            `check ${n}: final verdict; start the evidence with "Override: <reason>" or drop it`,
          );
        stats.overrides++;
      } else {
        // Override: marks a changed final verdict only.
        if (String(c.evidence).startsWith("Override:"))
          errors.push(
            `check ${n}: not a final verdict; drop "Override:" from the evidence`,
          );
        if (v) stats.changed++;
        else stats.judged++;
      }
      let remediation = c.remediation ?? null;
      if (c.status === "Pass" || (c.status === "N/A" && !checkOf(n).tip))
        remediation = null;
      row = { status: c.status, evidence: c.evidence, remediation };
    }
    const check = { ...rowOf(n), ...row };
    const skip = skipOf(facts, n);
    if (skip) check.skip = skip;
    // How this row was scored: kept final → script; kept/changed candidate or
    // overridden final → hybrid; judgment (no script verdict) → ai.
    const method = !c
      ? v.confidence === "candidate"
        ? "hybrid"
        : "script"
      : !v
        ? "ai"
        : "hybrid";
    checks.push(enrichCheck({ ...check, method, inputs: v?.inputs }));
  }

  const narrative =
    typeof changes?.narrative === "string" ? changes.narrative.trim() : "";
  if (!narrative) errors.push("narrative is empty");
  const answers = scopeAnswers(facts);
  const answerGiven = (k) => normalizeAnswer(k, changes?.answers?.[k]);
  for (const k of Object.keys(answers)) answers[k] ??= answerGiven(k);
  // Unanswered, planning-workflow is an N/A that asks, so its answer is shown when known but never required.
  const planning =
    facts.answers?.planning_workflow ?? answerGiven("planning_workflow");

  // --unattended: an answer no one could find is fine while the checks it
  // decides are N/A; scoring one of them needs the answer after all.
  const notFound = (k) => facts.answer_sources?.[k] === "not-found";
  for (const k of Object.keys(answers)) {
    if (answers[k] != null) continue;
    const scored = (ANSWER_CHECKS[k] ?? []).filter(
      (id) => checks.find((c) => c.id === id)?.status !== "N/A",
    );
    if (!notFound(k))
      errors.push(
        `answers.${k} is unresolved; add it to the changes file (or, when no one can answer, rerun audit.mjs with --unattended)`,
      );
    else if (scored.length)
      errors.push(
        `answers.${k} wasn't found (--unattended), so ${scored.join(" and ")} must be N/A; add the answer to the changes file to score ${scored.length === 1 ? "it" : "them"}`,
      );
  }

  const run = runOf(facts, changes, { now }, errors);
  const monorepo = facts.answers?.monorepo;
  const counted = checks.filter((c) => !c.skip);
  const count = (s) => counted.filter((c) => c.status === s).length;
  const config = facts.config_applied ?? null;
  const audit = {
    schema_version: AUDIT_SCHEMA_VERSION,
    generated_at: facts.generated_at,
    repo_root: facts.repo_root,
    target_commit: facts.target_commit ?? null,
    engine_commit: facts.engine_commit ?? null,
    skill_version: facts.skill_version ?? null,
    run,
    scope: [
      facts.repo_identity?.repo ?? basename(facts.repo_root ?? ""),
      `monorepo=${monorepo == null || monorepo === "no" ? "No" : "Yes"}`,
      `Planning=${planning == null ? (notFound("planning_workflow") ? "Not found" : "Not asked") : planning === "no" ? "No" : "Yes"}`,
      `AI-review=${yesNo(answers.ai_review) ?? (notFound("ai_review") ? "Not found" : "Not asked")}`,
    ],
    target_harnesses: facts.answers?.harnesses ?? [],
    is_monorepo: monorepo != null && monorepo !== "no",
    ...(config ? { config } : {}),
    // What this run's --save-config wrote, or that the user opted out.
    ...(facts.config_save ? { config_save: facts.config_save } : {}),
    // A shallow clone cut off the history some checks read.
    ...(facts.git_history?.shallow ? { git_history: facts.git_history } : {}),
    // --unattended: the inferred answers and the not-found ones.
    ...(facts.unattended ? { unattended: facts.unattended } : {}),
    summary: {
      pass: count("Pass"),
      partial: count("Partial"),
      fail: count("Fail"),
      na: count("N/A"),
      narrative,
    },
    checks,
  };
  return { audit, errors, stats };
}
