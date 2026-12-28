// Explain fields for audit checks (issue #8): method, why, checked, found, verdict_why.
// Used by the HTML renderer and deterministic report so every row can show
// what we checked / found / why, tagged script | ai | hybrid.

import { REGISTRY } from "./verdicts.mjs";
import { checkOf } from "./checks.mjs";

export const METHODS = ["script", "ai", "hybrid"];

// The check's method in checks.json; "ai" for an ID that isn't a check.
const manifestMethod = (id) => checkOf(id)?.method ?? "ai";

function checkedFallback(c) {
  const inputs = Array.isArray(c.inputs) ? c.inputs.filter(Boolean) : [];
  if (inputs.length) return `Inputs: ${inputs.join(", ")}`;
  const scorer = REGISTRY[c.id];
  const paths = scorer?.inputs ?? scorer?.needs ?? [];
  if (paths.length) return `Facts: ${paths.join(", ")}`;
  return `Rubric for “${c.title}” in references/checks.md`;
}

function verdictWhyFallback(c) {
  const status = c.status || "the result";
  const found = String(c.found || c.evidence || "").trim();
  if (!found) return `Status ${status} from the check rubric.`;
  return `${status} based on: ${found}`;
}

/** Normalize method to script | ai | hybrid. */
export function normalizeMethod(value, id) {
  const v = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (METHODS.includes(v)) return v;
  if (v === "script+ai" || v === "script + ai" || v === "both") return "hybrid";
  return manifestMethod(id);
}

/**
 * Resolve method: explicit field → runtime candidate confidence/reason →
 * checks.json.
 */
export function inferMethod(c) {
  const id = c?.id;
  if (typeof c?.method === "string" && c.method.trim())
    return normalizeMethod(c.method, id);
  if (c?.confidence === "candidate" || c?.reason === "candidate")
    return "hybrid";
  return manifestMethod(id);
}

/**
 * Fill explain fields on one check. Explicit fields win; `why` then comes from
 * checks.json, the rest from the registry and evidence. Drops ephemeral
 * `inputs` so they are not published on audit JSON.
 */
export function enrichCheck(c) {
  if (!c || typeof c !== "object") return c;
  const method = inferMethod(c);
  const why =
    (typeof c.why === "string" && c.why.trim()) || checkOf(c.id)?.why || "";
  const checked =
    (typeof c.checked === "string" && c.checked.trim()) || checkedFallback(c);
  const found =
    (typeof c.found === "string" && c.found.trim()) ||
    (typeof c.evidence === "string" ? c.evidence : "") ||
    "";
  const verdict_why =
    (typeof c.verdict_why === "string" && c.verdict_why.trim()) ||
    verdictWhyFallback({ ...c, found });
  const rest = { ...c };
  delete rest.inputs;
  return { ...rest, method, why, checked, found, verdict_why };
}

export function enrichChecks(checks) {
  if (!Array.isArray(checks)) return checks;
  return checks.map(enrichCheck);
}

export function methodLabel(method) {
  switch (method) {
    case "ai":
      return { text: "AI", cls: "ai", sparkle: true };
    case "hybrid":
      return { text: "Script + AI", cls: "hybrid", sparkle: true };
    case "script":
    default:
      return { text: "Script", cls: "script", sparkle: false };
  }
}
