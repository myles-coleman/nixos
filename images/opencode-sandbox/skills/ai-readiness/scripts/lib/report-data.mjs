/**
 * Scoring shared by the HTML report (render-report.mjs) and the chat summary
 * (summary.mjs), so both show the same numbers for the same audit JSON.
 */

import { ARM_PHASES, phaseIndexOf } from "./arm-phases.mjs";
import { sizeRank, bandRank } from "./effort.mjs";

export { phaseIndexOf };

// Rows a deterministic report did not evaluate carry this status.
export const NOT_EVALUATED = "Not evaluated";

const STATUS_KEY = { Pass: "pass", Partial: "partial", Fail: "fail", "N/A": "na", [NOT_EVALUATED]: "not-evaluated" };
export const statusKey = (s) => STATUS_KEY[s] ?? "na";

// A check the repo config set aside: `skip: { reason }` next to its verdict.
export const isSkipped = (c) => c.skip != null && typeof c.skip === "object";

// With skips applied (the default view), a skipped check counts in `skipped`
// instead of its status, so it stays out of totals and scores like N/A.
export function tally(list, applySkips = true) {
  const t = { pass: 0, partial: 0, fail: 0, na: 0, "not-evaluated": 0, skipped: 0, total: 0 };
  for (const c of list) {
    const k = statusKey(c.status);
    if (applySkips && k !== "not-evaluated" && isSkipped(c)) t.skipped++;
    else t[k]++;
  }
  t.total = t.pass + t.partial + t.fail + t.na;
  return t;
}

// ARM scoring: Pass = 1, Partial = 0.5, N/A left out. null when nothing is scorable.
export function scoreOf(t) {
  const den = t.total - t.na;
  return den > 0 ? Math.round(((t.pass + t.partial * 0.5) / den) * 100) : null;
}

export const isActionable = (c) => {
  const k = statusKey(c.status);
  return k === "fail" || k === "partial";
};

// Lowest-hanging fruit for the Fix-next panel: size when any check is sized,
// otherwise short remediations; then Partials before Fails, earlier ARM phases.
export function compareEasyWins(a, b, { anySized } = {}) {
  const phaseRank = (c) => { const i = phaseIndexOf(c); return i < 0 ? 99 : i; };
  if (anySized) {
    const bySize = sizeRank(a.effort?.size) - sizeRank(b.effort?.size);
    if (bySize) return bySize;
    const byBand = bandRank(a.effort?.band) - bandRank(b.effort?.band);
    if (byBand) return byBand;
  } else {
    const byLen = String(a.remediation).length - String(b.remediation).length;
    if (byLen) return byLen;
  }
  const partialFirst = (c) => (c.status === "Partial" ? 0 : 1);
  return partialFirst(a) - partialFirst(b)
    || phaseRank(a) - phaseRank(b)
    || Number(a.number) - Number(b.number);
}

export function pickEasyWins(list, n = 3) {
  const anySized = list.some((c) => isActionable(c) && !isSkipped(c) && c.remediation && c.effort?.size);
  return [...list]
    .filter((c) => isActionable(c) && !isSkipped(c) && c.remediation)
    .sort((a, b) => compareEasyWins(a, b, { anySized }))
    .slice(0, n);
}

// Per ARM phase, the checks counted under it and their tally with skips applied.
export function phaseTallies(list) {
  return ARM_PHASES.map((p, i) => {
    const checks = list.filter((c) => phaseIndexOf(c) === i);
    return { ...p, num: i + 1, checks, t: tally(checks) };
  });
}
