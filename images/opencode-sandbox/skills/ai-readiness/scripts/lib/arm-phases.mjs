// ARM (Agent-Ready Mapping) phases and criteria, read from checks.json via
// checks.mjs. Every check sits under exactly one criterion; criteria with no
// check stay listed, so the report can say how many of a phase's are covered.

import { PHASES, checkOf } from "./checks.mjs";

// [{ slug, name, tagline, criteria: [{ name, checks }] }] in journey order.
export const ARM_PHASES = PHASES;

// The `arm` field for a check: { phase: <slug>, criterion: <name> }, or null
// for an ID that isn't a check.
export function armOf(id) {
  const c = checkOf(id);
  return c ? { phase: c.phase, criterion: c.criterion } : null;
}

// Index into ARM_PHASES of a check row's phase; -1 when its ID isn't a check.
export function phaseIndexOf(row) {
  const c = checkOf(row?.id);
  return c ? ARM_PHASES.findIndex((p) => p.slug === c.phase) : -1;
}
