#!/usr/bin/env node
/**
 * Print the end-of-audit summary for chat: the score, counts, a bar per ARM
 * phase and where the report is, as plain text any harness can show in a code
 * block. Scores match the HTML report (lib/report-data.mjs). A shallow clone
 * adds a warning naming the checks it skews and the deepen command. The next steps
 * are left to the agent, which asks the user "What next?" (SKILL.md Step 6).
 *
 * Usage:
 *   node scripts/summary.mjs <audit.json> [--html <report.html>] [--opened]
 *   node scripts/summary.mjs <audit.json> --top [n]
 *
 *   --html  the HTML report (default: next to the JSON, same base name)
 *   --opened  the agent has opened the HTML report, so the summary drops its
 *             "Open the report in a browser:" line and just gives the path
 *   --top   print the report's Fix next picks (default 3) instead of the summary
 *
 * Exit codes:
 *   0 — summary printed
 *   1 — bad arguments or file not found
 *   2 — JSON parse error
 */

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { tally, scoreOf, pickEasyWins, phaseTallies, phaseIndexOf } from "./lib/report-data.mjs";
import { ARM_PHASES } from "./lib/arm-phases.mjs";
import { checkOf } from "./lib/checks.mjs";

function usage(msg) {
  if (msg) console.error(`summary: ${msg}`);
  console.error("Usage: node summary.mjs <audit.json> [--html <report.html>] [--opened] [--top [n]]");
  process.exit(1);
}

// ── args ──────────────────────────────────────────────────────────────────────

const argv = process.argv.slice(2);
let inputArg = null;
let htmlArg = null;
let opened = false;
let top = null;
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--opened") opened = true;
  else if (a === "--html") { htmlArg = argv[++i]; if (!htmlArg) usage("--html needs a path"); }
  else if (a === "--top") {
    top = 3;
    if (/^\d+$/.test(argv[i + 1] ?? "")) top = Number(argv[++i]);
  } else if (a.startsWith("--")) usage(`unknown flag ${a}`);
  else if (!inputArg) inputArg = a;
  else usage(`unexpected argument ${a}`);
}
if (!inputArg) usage();

const inputPath = resolve(inputArg);
let findings;
try {
  findings = JSON.parse(readFileSync(inputPath, "utf8"));
} catch (e) {
  if (e instanceof SyntaxError) {
    console.error(`summary: JSON parse error — ${e.message}`);
    process.exit(2);
  }
  console.error(`summary: cannot read ${inputPath}`);
  process.exit(1);
}

const htmlPath = htmlArg ? resolve(htmlArg) : join(dirname(inputPath), basename(inputPath).replace(/\.json$/, "") + ".html");
const checks = findings.checks ?? findings.findings ?? [];
const notEvaluated = (findings.not_evaluated ?? findings.skipped ?? []).length;

// Paths as the user would type them from the current directory. cwd is
// already resolved, so resolve p too (macOS /var is /private/var).
function shown(p) {
  let real = p;
  try { real = realpathSync(p); } catch { /* not there yet */ }
  const rel = relative(process.cwd(), real);
  return (rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : p).split("\\").join("/");
}

// ── --top: the report's Fix next picks ────────────────────────────────────────

if (top !== null) {
  const wins = pickEasyWins(checks, top);
  if (!wins.length) console.log("Nothing to fix: every scored check is Pass or N/A.");
  wins.forEach((c, i) => {
    const phase = ARM_PHASES[phaseIndexOf(c)]?.name ?? c.section ?? "";
    console.log(`${i + 1}. #${c.number} ${c.title} (${c.status}, ${phase})\n   ${c.remediation}`);
  });
  process.exit(0);
}

// ── the summary ───────────────────────────────────────────────────────────────────

const overall = tally(checks);
const score = scoreOf(overall);

// A place on the path, not a grade.
function stage(s) {
  if (s === null) return "Nothing scored yet";
  if (s < 25) return "Starting out";
  if (s < 50) return "Gaining ground";
  if (s < 75) return "Well along";
  if (s < 100) return "Almost there";
  return "Agent-ready";
}

// Filled share of `width` cells. Any progress shows at least one cell, and
// only 100% fills the bar.
function bar(pct, width) {
  let n = pct === null ? 0 : Math.round((pct / 100) * width);
  if (pct > 0 && n === 0) n = 1;
  if (pct < 100 && n === width) n = width - 1;
  return "█".repeat(n) + "░".repeat(width - n);
}
const pctText = (s) => (s === null ? "—" : `${s}%`).padStart(4);

const counts = `  ✔ ${overall.pass} pass  ◐ ${overall.partial} partial  ✘ ${overall.fail} fail  – ${overall.na} n/a`;
const extra = [
  overall.skipped ? `  ⊘ ${overall.skipped} skipped in ${findings.config?.path ?? ".ai-readiness.jsonc"}` : null,
  notEvaluated ? `  ${notEvaluated} not evaluated (script-only report)` : null,
].filter(Boolean);

// Whether the pre-flight answers were saved to the repo config (audit.mjs
// --save-config / --no-save-config); nothing when the run recorded neither.
function configLines(save) {
  if (!save) return [];
  const path = save.path ?? ".ai-readiness.jsonc";
  const n = save.saved?.length ?? 0;
  const head = save.status === "saved" ? `${n} answer${n === 1 ? "" : "s"} saved to`
    : save.status === "unchanged" && save.found !== false ? "Answers up to date in"
    : null;
  const lines = head
    ? (`  ${head} ${path}`.length <= 50 ? [`  ${head} ${path}`] : [`  ${head}:`, `  ${path}`])
    : [save.status === "opted-out" ? "  Answers not saved (you opted out)"
      : save.status === "refused" ? "  Answers not saved (the config is a symlink)"
      : save.status === "unattended" ? "  Answers not saved (no one to confirm them)"
      : "  No answers to save"];
  const kept = save.kept?.length ?? 0;
  if (kept) lines.push(`  ${kept} answer${kept === 1 ? "" : "s"} left as the config sets ${kept === 1 ? "it" : "them"}`);
  return lines;
}

// Words of `text` in lines of at most 50 columns, each starting with `lead`
// and later ones indented to match.
function wrap(lead, text) {
  const lines = [];
  let line = lead;
  for (const word of text.split(" ")) {
    if (line.trim() && [...`${line} ${word}`].length > 50) {
      lines.push(line);
      line = " ".repeat([...lead].length) + word;
    } else {
      line = line === lead ? lead + word : `${line} ${word}`;
    }
  }
  return [...lines, line];
}

// A shallow clone: the checks whose history it cut off, and the
// bounded deepen to run before re-auditing.
function shallowLines(h) {
  if (!h?.shallow) return [];
  const held = h.commits == null ? "" : ` at ${h.commits} commit${h.commits === 1 ? "" : "s"}`;
  const checks = h.checks ?? [];
  return [
    "",
    ...wrap(" ⚠ ", `Shallow clone: history cut off${held}`),
    ...(checks.length ? [`  ${checks.length === 1 ? "This check reads" : "These checks read"} too little of it:`] : []),
    ...checks.flatMap((id) => wrap("  · ", checkOf(id)?.title ?? id)),
    "  Deepen, then re-run the audit:",
    `  ${h.deepen_command ?? "git fetch --depth=500"}`,
  ];
}

// A labelled list of answer keys, wrapped to the summary's 46 columns.
function keyLines(label, keys) {
  if (!keys.length) return [];
  const one = `  ${label}: ${keys.join(", ")}`;
  if (one.length <= 46) return [one];
  const lines = [`  ${label}:`];
  for (const k of keys) {
    const last = lines.length > 1 ? lines[lines.length - 1] : null;
    if (last && `${last}, ${k}`.length <= 46) lines[lines.length - 1] = `${last}, ${k}`;
    else lines.push(`    ${k}`);
  }
  return lines;
}

// --unattended (no one could answer): the answers the agent inferred, and the
// ones it couldn't find, whose checks are N/A.
function unattendedLines(u) {
  if (!u) return [];
  return [...keyLines("Inferred", u.inferred ?? []), ...keyLines("Not found (checks N/A)", Object.keys(u.not_found ?? {}))];
}

const phaseRows = phaseTallies(checks).map((p) => {
  const audited = p.t.total + p.t.skipped > 0;
  const s = scoreOf(p.t);
  const right = audited ? `${pctText(s)}  ${`${p.t.fail + p.t.partial} to fix`.padStart(9)}` : "  not audited";
  return `  ${p.name.padEnd(14)}${bar(audited ? s : null, 13)} ${right}`;
});

const hasHtml = existsSync(htmlPath);

const repo = findings.scope?.[0] || (findings.repo_root ? basename(findings.repo_root) : "");

// No right border or full-width rules: each line is only as long as its text
// (46 columns at most), so a narrow window wraps a line instead of breaking a frame.
const title = `AI READINESS AUDIT${repo ? ` · ${repo}` : ""}`;
const out = [
  ` ${title}`,
  ` ${"━".repeat([...title].length)}`,
  "",
  `  Score  ${bar(score, 20)} ${pctText(score)}`,
  `         ${stage(score)}`,
  "",
  counts,
  ...extra,
  ...configLines(findings.config_save),
  ...shallowLines(findings.git_history),
  ...unattendedLines(findings.unattended),
  "",
  " BY PHASE",
  ...phaseRows,
  "",
  // Where the report is saved, with a nudge to open it when it isn't open yet.
  ...(hasHtml && !opened ? [" Open the report in a browser:"] : []),
  ...(hasHtml ? [` ${shown(htmlPath)}`] : []),
  ` ${shown(inputPath)}`,
];
console.log(out.join("\n"));
