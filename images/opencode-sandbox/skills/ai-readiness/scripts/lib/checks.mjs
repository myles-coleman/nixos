// The checks, from checks.json: ARM phases in journey order, each phase's
// criteria, and each criterion's check IDs in report order, plus every check's
// title, method, why and optional gate, briefing and tip. A check's ID is its
// stable key: the verdict registries, the agent's changes file and `skips` in
// .ai-readiness.jsonc all use it. The report never shows IDs; it numbers the
// phases and checks by their place in the manifest. Rubrics live in
// references/checks.md, in the same order.

import { readFileSync } from "node:fs";

const MANIFEST = JSON.parse(
  readFileSync(new URL("./checks.json", import.meta.url), "utf8"),
);

// [{ slug, name, tagline, criteria: [{ name, checks: [id] }] }]
export const PHASES = MANIFEST.phases;

// [{ id, phase, phaseName, criterion, title, method, why, gate?, briefing?, tip? }]
// in report order; `phase` is the slug.
export const CHECKS = PHASES.flatMap((p) =>
  p.criteria.flatMap((cr) =>
    cr.checks.map((id) => ({
      id,
      phase: p.slug,
      phaseName: p.name,
      criterion: cr.name,
      ...MANIFEST.checks[id],
    })),
  ),
);

const INDEX = new Map(CHECKS.map((c, i) => [c.id, i]));

export const CHECK_IDS = CHECKS.map((c) => c.id);
// Phase slugs in journey order.
export const SECTIONS = PHASES.map((p) => p.slug);

export const isCheck = (id) => INDEX.has(id);

// The check's manifest entry, or null.
export const checkOf = (id) => (INDEX.has(id) ? CHECKS[INDEX.get(id)] : null);

// The check's number in the report: its place in CHECKS, from 1.
export const numberOf = (id) => (INDEX.has(id) ? INDEX.get(id) + 1 : null);

// The check's phase slug.
export const sectionOf = (id) => checkOf(id)?.phase ?? null;

// Report order, for sorting rows or IDs.
export const byOrder = (a, b) =>
  (INDEX.get(a.id ?? a) ?? Infinity) - (INDEX.get(b.id ?? b) ?? Infinity);
