// ── Answer cross-checks ──────────────────────────────────────────────────────

// Pre-flight answers (from a flag or .ai-readiness.jsonc) guide scoring, but the
// scan still checks them against the repo. answerDiscrepancies(facts) lists each
// supplied answer the facts clearly contradict:
//
//   [{ key, answer, source: "config" | "flag" | "inferred", found, note }]
//
// `found` cites the facts fields the scan saw; `note` says why they disagree.
// Scoring keeps using the answer, so script-only runs stay deterministic; the
// agent investigates each entry (SKILL.md Step 2). Rules flag only a clear
// contradiction, never a missing confirmation: `ai_review: "yes"` with no
// review config is a bot-only setup, not a mismatch. A rule whose facts
// weren't gathered stays quiet.

import { globToRe } from "./detectors/agents-md.mjs";
import { isClaude } from "./verdicts/helpers.mjs";

const list = (arr) => arr.join(", ");
// Flag spellings like "Claude" or "claude" mean claude-code.
const slug = (h) => (isClaude(h) ? "claude-code" : h.trim().toLowerCase());

// Each rule: (answer, facts) -> { found, note } | null.
const RULES = {
  // A harness with tracked config files (suggested_harnesses) that the answer leaves out.
  harnesses: (answer, { inventory }) => {
    const h = inventory?.harness_files;
    const named = answer.map(slug);
    const missing = (h?.suggested_harnesses ?? []).filter(
      (x) => !named.includes(x),
    );
    if (!missing.length) return null;
    const where = missing.map(
      (m) =>
        `${m} (${h.files.find((f) => f.harness === m && f.pattern !== "CONVENTIONS.md")?.paths[0]})`,
    );
    return {
      found: `inventory.harness_files.suggested_harnesses: ${list(where)}`,
      note: `The repo has config files for ${list(missing)}, which the answer leaves out.`,
    };
  },

  // "no" while the scan suggests a monorepo; globs while it suggests none and
  // no project root matches them.
  monorepo: (answer, { inventory }) => {
    const p = inventory?.projects;
    if (!p) return null;
    const why = `inventory.projects.suggested_monorepo: ${p.suggested_monorepo} (${p.suggested_monorepo_reason})`;
    if (answer === "no" && p.suggested_monorepo === true) {
      return {
        found: why,
        note: "The answer says single project, but the scan sees several project roots.",
      };
    }
    if (Array.isArray(answer) && p.suggested_monorepo === false) {
      const res = answer.map(globToRe);
      if (
        (p.all_dirs ?? []).some(
          (d) => d !== "." && res.some((re) => re.test(d)),
        )
      )
        return null;
      return {
        found: `${why}; no project root in inventory.projects.all_dirs matches ${list(answer)}`,
        note: "The answer names package globs, but no project lives under them.",
      };
    }
    return null;
  },

  // "no" while an AI review config or workflow is in the repo.
  ai_review: (answer, { code_review }) => {
    const ai = code_review?.ai_review_inferred;
    if (answer !== "no" || !ai?.configured) return null;
    return {
      found: `code_review.ai_review_inferred.configured: true (${ai.model_evidence})`,
      note: "The answer says no AI review, but the repo configures one.",
    };
  },

  // A determinate model_separation the answer contradicts. "fresh-context" and
  // "unsure" never conflict: a claude-code review in CI is a fresh context. A
  // claude-code review is only "same" when the team develops with Claude Code,
  // so "different-model" is flagged only when harnesses is unset or includes it.
  ai_review_model: (answer, { code_review, answers }) => {
    const ai = code_review?.ai_review_inferred;
    if (!ai?.configured || answers?.ai_review === "no") return null;
    const found = `code_review.ai_review_inferred.model_separation: "${ai.model_separation}" (${ai.model_evidence})`;
    const claudeDev = !answers?.harnesses || answers.harnesses.some(isClaude);
    if (
      answer === "different-model" &&
      ai.model_separation === "same" &&
      claudeDev
    ) {
      return {
        found,
        note: "The answer says a different model reviews, but the review config runs the development agent.",
      };
    }
    if (answer === "same-agent" && ai.model_separation === "different") {
      return {
        found,
        note: "The answer says the development agent reviews its own work, but the review config runs a different model.",
      };
    }
    return null;
  },

  // "no" while .github/settings.yml declares required status checks.
  required_checks: (answer, { security_gates }) => {
    const yml = security_gates?.required_checks_signals?.github_settings_yml;
    if (answer !== "no" || !yml?.required_checks) return null;
    return {
      found: `security_gates.required_checks_signals.github_settings_yml: ${yml.path}:${yml.required_checks.line}`,
      note: "The answer says CI checks aren't required, but the repo's settings.yml declares required status checks.",
    };
  },

  // An answer the --online host read contradicts (Check secrets-scanning scores the host's).
  secret_scanning: (answer, { online }) => {
    const h = online?.secret_scanning;
    if (h?.status !== "answered") return null;
    const read = h.push_protection
      ? "push-protection"
      : h.scanning
        ? "scanning"
        : "no";
    if (answer === read) return null;
    return {
      found: `online.secret_scanning: scanning ${h.scanning ? "on" : "off"}, push protection ${h.push_protection ? "on" : "off"}`,
      note: `The answer says "${answer}", but the host reports "${read}".`,
    };
  },

  // "no" while a Terraform or workflow integration opens tickets. Doc-only
  // mentions don't count, matching Check errors-become-work.
  error_tickets: (answer, { momentum }) => {
    const hits = (momentum?.error_tracking?.integrations ?? []).filter(
      (i) => i.kind !== "docs",
    );
    if (answer !== "no" || !hits.length) return null;
    return {
      found: `momentum.error_tracking.integrations: ${list(hits.map((i) => `${i.kind} ${i.path}`))}`,
      note: "The answer says errors don't open tickets, but the repo has automation that opens them.",
    };
  },

  // "no" while a code health platform's config or CI scan is in the repo.
  // "yes" with none is an app-only setup (e.g. SonarQube Cloud Automatic
  // Analysis), not a mismatch.
  code_health: (answer, { momentum }) => {
    const platforms = momentum?.code_health?.platforms ?? [];
    if (answer !== "no" || !platforms.length) return null;
    return {
      found: `momentum.code_health.platforms: ${list(platforms.map((p) => `${p.name} (${p.path})`))}`,
      note: "The answer says no code health platform checks pull requests, but the repo configures one.",
    };
  },
};

export function answerDiscrepancies(facts) {
  const out = [];
  for (const [key, rule] of Object.entries(RULES)) {
    const source = facts.answer_sources?.[key] ?? null;
    const answer = facts.answers?.[key] ?? null;
    if (!source || answer === null) continue;
    const hit = rule(answer, facts);
    if (hit) out.push({ key, answer, source, ...hit });
  }
  return out;
}
