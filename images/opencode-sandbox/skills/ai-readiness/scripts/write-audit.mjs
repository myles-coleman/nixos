#!/usr/bin/env node
// Writes docs/ai-native-audit.json from the facts and the agent's changes file
// (see lib/write-audit.mjs). Every check the changes file leaves out keeps the
// script's verdict.
//
// Usage: node scripts/write-audit.mjs <facts.json> <changes.json>
//
// Exit codes: 0 written; 1 bad arguments or I/O; 2 problems in the changes
// file (listed on stderr; nothing written).

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { buildAudit } from "./lib/write-audit.mjs";

const die = (msg, code = 1) => {
  console.error(`write-audit: ${msg}`);
  process.exit(code);
};
const readJson = (p) => {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch (e) {
    die(`cannot read ${p} (${e.message.split("\n")[0]})`);
  }
};

const [factsPath, changesPath] = process.argv.slice(2);
if (!factsPath || !changesPath)
  die("usage: write-audit.mjs <facts.json> <changes.json>");
const facts = readJson(factsPath);
const changes = readJson(changesPath);
const out = join(facts.repo_root, "docs/ai-native-audit.json");

const { audit, errors, stats } = buildAudit(facts, changes, {
  now: new Date(),
});
if (errors.length) {
  for (const e of errors) console.error(`write-audit: ${e}`);
  die(`${errors.length} problem(s) in ${changesPath}; nothing written`, 2);
}
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(audit, null, 2) + "\n");
const s = audit.summary;
console.log(
  `write-audit: wrote ${out}: ${stats.kept} script verdicts kept, ${stats.judged} judged, ${stats.changed} candidates changed, ${stats.overrides} overrides; ${s.pass} Pass, ${s.partial} Partial, ${s.fail} Fail, ${s.na} N/A.`,
);
