// Shared helpers for the per-phase verdict modules.

export const MAX_LEN = 200;

export const get = (obj, path) => path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), obj);
export const clip = (s) => (s.length <= MAX_LEN ? s : s.slice(0, MAX_LEN - 1) + "…");
export const q = (v) => JSON.stringify(v);
// "a, b, c +2 more"
export const list = (arr, n = 3) =>
  arr.length <= n ? arr.join(", ") : `${arr.slice(0, n).join(", ")} +${arr.length - n} more`;
export const verdict = (status, evidence, remediation = null) => ({ status, evidence, remediation });
// Set one verdict's confidence: `candidate` demotes it; `final` keeps a
// hybrid check's verdict final (checks.json method "hybrid" defaults to candidate).
export const candidate = (v) => ({ ...v, confidence: "candidate" });
export const final = (v) => ({ ...v, confidence: "final" });
export const at = (file, line) => `${file}:${line}`;
export const uniq = (arr) => [...new Set(arr)];

export const RANK = { Pass: 0, Partial: 1, Fail: 2 };
// Per-app statuses (Pass, Partial or Fail) rolled up: Pass when every app
// passes, Fail when every app fails, Partial otherwise.
export function rollUp(rows) {
  const pass = rows.filter((r) => r.status === "Pass").length;
  if (pass === rows.length) return "Pass";
  return pass || rows.some((r) => r.status === "Partial") ? "Partial" : "Fail";
}
export const sourcesText = (sources) => list(sources.map((s) => `${s.path} [${s.source}]`), 2);

// Harness slugs: "claude-code", "Claude Code", "claude" all mean Claude Code.
export const isClaude = (h) => /^claude(-code)?$/.test(h.trim().toLowerCase().replace(/[\s_]+/g, "-"));

// `answers.ai_review: "yes" (config)` — a pre-flight answer cited in evidence, with
// where it came from (facts.answer_sources: "flag" or "config") when known.
export const answerText = (ctx, key) => {
  const src = ctx.answer_sources?.[key];
  return `answers.${key}: ${q(ctx[key])}${src ? ` (${src})` : ""}`;
};
