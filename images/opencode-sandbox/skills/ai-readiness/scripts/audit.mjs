#!/usr/bin/env node
// Deterministic facts gatherer for the ai-readiness audit (Sections 1–6, the ARM phases).
// Emits JSON to stdout. The agent consumes this and adds judgment checks
// before writing docs/ai-native-audit.json.
//
// Usage:
//   node scripts/audit.mjs                     # full audit, all sections
//   node scripts/audit.mjs --harnesses claude-code,cursor --monorepo no
//                                              # pre-flight answers for verdicts; every
//                                              # config answer has a flag, e.g.
//                                              # --ai-review yes --planning-workflow jira
//   node scripts/audit.mjs --save-config --harnesses claude-code
//                                              # also fill the answers into the config
//                                              # (created when missing); never changes a
//                                              # value already set. --no-save-config
//                                              # records that the user opted out
//   node scripts/audit.mjs --unattended --harnesses claude-code
//                                              # no one can answer (headless, CI, a
//                                              # routine): flag answers are inferred, the
//                                              # rest not found, so the checks needing
//                                              # them are N/A; nothing is saved.
//                                              # AI_READINESS_UNATTENDED=1, or a truthy CI,
//                                              # does the same (AI_READINESS_UNATTENDED=0
//                                              # turns it off)
//   node scripts/audit.mjs --config ci/ai-readiness.jsonc
//                                              # config file other than .ai-readiness.jsonc
//   node scripts/audit.mjs --online            # also ask the host (gh/glab/az) for
//                                              # branch protection (Checks required-ci-checks and human-review)
//                                              # and, on GitHub, read the reusable workflows
//                                              # CI calls from other repos (gh api)
//   node scripts/audit.mjs --remote-workflows ~/src/acme
//                                              # read those workflows from local clones,
//                                              # <dir>/<owner>/<repo>/ or <dir>/<repo>/
//   node scripts/audit.mjs --save              # write the facts to .ai-readiness/facts.json
//                                              # at the repo root (a folder that ignores
//                                              # itself) and print only its path
//   node scripts/audit.mjs --save out/facts.json
//                                              # the same, to a file of your choosing
//   node scripts/audit.mjs --init-config       # print the config template and exit
//   node scripts/audit.mjs --init-config --write
//                                              # write it to the repo root; never overwrites
//
// Reads the optional .ai-readiness.jsonc at the repo root (lib/config.mjs);
// flags beat its answers. Only --save-config (or --init-config --write) writes it,
// and never with --unattended.
//
// Exit codes:
//   0 — facts JSON written to stdout
//   2 — not inside a git repository
//   3 — git is not installed or not on PATH
//   5 — the config file exists but isn't a JSONC object
//   6 — --init-config --write found a config file already there (left as is)
//   7 — --save couldn't write the facts file, or won't (a symlinked or
//       committed .ai-readiness folder)
//
// Cross-platform: all emitted paths use forward slashes so downstream
// string comparisons and regexes are platform-agnostic.

import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { detectGit, WORK_DIR } from "./lib/detectors/utils.mjs";
import {
  ANSWER_KEYS,
  CONFIG_FILE,
  ConfigError,
  configTemplate,
  loadConfig,
  mergeAnswers,
  normalizeAnswer,
  saveAnswers,
  writeTemplate,
} from "./lib/config.mjs";
import { gatherFacts } from "./lib/harness.mjs";

// Pathspec settings from the user's shell would change what `:(literal)`
// and the deliberate globs mean (GIT_LITERAL_PATHSPECS=1 turns `:(literal)x`
// into a file named that), so every git child runs without them.
for (const v of [
  "GIT_LITERAL_PATHSPECS",
  "GIT_GLOB_PATHSPECS",
  "GIT_NOGLOB_PATHSPECS",
  "GIT_ICASE_PATHSPECS",
])
  delete process.env[v];

// 13: sections are the ARM phases and checks are renumbered in journey order.
// 14: adds `config`, `answer_sources` and `config_applied`; `answers` gains
// ai_review, ai_review_model, sdd, sdd_specs, sdd_lifecycle and error_tickets;
// verdicts for checks in config.skips carry `skip: { reason }`;
// `answer_discrepancies` lists supplied answers the scan contradicts.
// 15: adds `online` (host branch protection, gathered only with --online).
// Keys added inside `answers` don't need a bump.
// 16: two new Wayfinding checks, 31 (doc paths resolve) and 32 (docs match
// the code), so checks 32–98 are now 33–100; adds `wayfinding.docs_refs`.
// 17: MCP checks reworked: 22, 72, 73 and 74 dropped, so 23–71 move down one
// and 75–100 down four (96 checks); `mcp` gains `doc_setup_lines` and
// `server_docs` in place of `auth_docs`.
// 18: `agents_md.under_300_lines` replaced by `imports`, `unresolved_imports` and
// `total_lines` (AGENTS.md plus its @ imports; Checks 12 and 21).
// 19: Check 36 removed and a new Check 25 (repo structure documented),
// so 25–35 are now 26–36; adds `wayfinding.structure_docs`.
// 20: Checks 10 and 11 merged into "AGENTS.md is the only instruction file",
// so 12–96 are now 11–95; adds `briefing` (the file the briefing
// checks read) and `instruction` / `setup` fields on each package.
// 23: `sdd` renamed `specs` (and `documentation_set.sdd_excluded_count`
// renamed `spec_excluded_count`); `specs.planning_dirs` dropped, since a
// committed plans or specs folder no longer counts for Check 72.
// 24: new Check 73, spec files are not committed; `specs` gains
// `tracked_roots`, `tracked_files` and `tracked_count`.
// 25: adds `config_save` (what --save-config wrote, or that the user opted
// out; null with neither flag), and a flag for every config answer.
// 26: checks are keyed by stable ID (scripts/lib/checks.mjs), not number:
// `verdicts`, `arm_map` and `config.skips` use IDs, and
// `config_applied.skips_applied` lists them in report order.
// 27: phases are named by slug: `scope_sections` lists slugs, `tight_loops`
// and `safe_passage` are `tight-loops` and `safe-passage`, and `arm_map`
// values are `{ phase, criterion }` strings (a phase slug and criterion name).
// 28: adds `git_history` (a shallow clone, the history checks it skews and the
// deepen command); `momentum.shallow` and
// `momentum.agent_commits.shallow` dropped in its favor.
// 29: adds `unattended` (--unattended, AI_READINESS_UNATTENDED or CI: the
// trigger, the inferred answers and the not-found ones that made checks N/A;
// null otherwise); `answer_sources` values gain
// "inferred" and "not-found", verdicts `not_found`, and `config_save.status`
// "unattended".
// 30: drops unused `scope_sections` (audits are always full; `--sections`
// removed).
const SCHEMA_VERSION = 30;
const SCRIPT_PATH = fileURLToPath(import.meta.url);
// main() moves to the repo root; a relative --save path is the caller's.
const START_DIR = process.cwd();

// Value of `--name value` or `--name=value`, or null when the flag is absent.
function argValue(name) {
  const idx = process.argv.indexOf(`--${name}`);
  if (idx !== -1) {
    const v = process.argv[idx + 1];
    return v && !v.startsWith("--") ? v : null;
  }
  const eqArg = process.argv.find((a) => a.startsWith(`--${name}=`));
  return eqArg ? eqArg.slice(name.length + 3) : null;
}

// "a, b," -> ["a", "b"]; an empty list becomes null.
function splitList(v) {
  const items = (v ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length ? items : null;
}

// Pre-flight answers from flags (SKILL.md Step 2), one per config answer key
// with dashes (--ai-review-model). null means "not passed"; merged with the
// config's answers in main(). `answers` score the run: --harnesses and
// --monorepo as given (the verdicts know more harnesses than the config),
// the rest read like the config's, an invalid value dropped with a warning
// naming its flag. `save` is what --save-config may write: every answer read
// like the config's; `saveWarnings` lists what it drops.
function parseAnswers() {
  const answers = {};
  const save = {};
  const warnings = [];
  const saveWarnings = [];
  for (const key of ANSWER_KEYS) {
    const flag = `--${key.replace(/_/g, "-")}`;
    const raw = argValue(flag.slice(2))?.trim();
    const warnTo = (list) => (msg) =>
      list.push(msg.replace(`answers.${key}`, flag));
    if (key === "harnesses" || key === "monorepo") {
      answers[key] =
        key === "harnesses"
          ? splitList(raw)
          : raw?.toLowerCase() === "no"
            ? "no"
            : splitList(raw);
      save[key] = normalizeAnswer(key, answers[key], (msg) =>
        warnTo(saveWarnings)(msg.replace("(ignored)", "(not saved)")),
      );
    } else {
      answers[key] = save[key] = normalizeAnswer(
        key,
        raw || null,
        warnTo(warnings),
      );
    }
  }
  return { answers, save, warnings, saveWarnings };
}

// Why this run is unattended, or null: the --unattended flag, else
// AI_READINESS_UNATTENDED (1 forces it, 0 or false turns it off), else a
// truthy CI, which CI providers set, so scripted runs never wait on a question.
const off = (v) => /^(?:0|false|no|off)?$/i.test(String(v ?? "").trim());
function unattendedTrigger() {
  if (process.argv.includes("--unattended")) return "flag";
  const forced = process.env.AI_READINESS_UNATTENDED;
  if (forced != null && forced.trim() !== "")
    return off(forced) ? null : "env:AI_READINESS_UNATTENDED";
  return off(process.env.CI) ? null : "env:CI";
}

// Where --save writes the facts: { file, workDir }, or null without --save
// (stdout). `--save <file>` or `--save=<file>` picks the file, relative to
// where the script was run; a bare --save (or one followed by another flag)
// uses facts.json in WORK_DIR at this worktree's root, which an agent working
// in the repo can read and write and git never shows as a change.
function savePath(root) {
  if (!process.argv.some((a) => a === "--save" || a.startsWith("--save=")))
    return null;
  const given = argValue("save");
  if (given) return { file: resolve(START_DIR, given), workDir: null };
  const workDir = join(root, WORK_DIR);
  return { file: join(workDir, "facts.json"), workDir };
}

const isLink = (p) => {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};

// Writes the facts for --save; returns an error message instead of throwing.
// The audited repo is untrusted, so WORK_DIR is never written through a
// symlink (it could point anywhere on the host) nor over files the repo
// commits there; and its `.gitignore` of `*` is created only when missing.
function saveFacts({ file, workDir }, json) {
  try {
    if (workDir) {
      if ([workDir, join(workDir, ".gitignore"), file].some(isLink))
        return `won't write to ${WORK_DIR}: it or a file in it is a symlink; pass --save <file> instead`;
      const tracked = execFileSync("git", ["ls-files", "-z", "--", WORK_DIR], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      if (tracked)
        return `won't write to ${WORK_DIR}: the repo commits files there; pass --save <file> instead`;
      mkdirSync(workDir, { recursive: true });
      try {
        writeFileSync(join(workDir, ".gitignore"), "*\n", { flag: "wx" });
      } catch (err) {
        if (err.code !== "EEXIST") throw err;
      }
    } else {
      mkdirSync(dirname(file), { recursive: true });
    }
    writeFileSync(file, json);
    return null;
  } catch (err) {
    return `couldn't write ${file} (${err.code ?? err.message})`;
  }
}

function findRepo() {
  const git = detectGit();
  if (git.status === "no-git") {
    console.error(
      "ai-readiness/scripts/audit.mjs: git is not installed or not on PATH",
    );
    process.exit(3);
  }
  if (git.status === "not-a-repo") {
    console.error(
      `ai-readiness/scripts/audit.mjs: not inside a git repository (${git.detail})`,
    );
    process.exit(2);
  }
  return git;
}

// --init-config prints the template; with --write it creates the file at the
// repo root instead, and refuses (exit 6) when one is already there.
function initConfig() {
  if (!process.argv.includes("--write")) {
    process.stdout.write(configTemplate());
    return;
  }
  const { root } = findRepo();
  if (!writeTemplate(root)) {
    console.error(
      `ai-readiness/scripts/audit.mjs: ${CONFIG_FILE} already exists at the repo root; not overwriting it`,
    );
    process.exit(6);
  }
  console.log(
    `ai-readiness/scripts/audit.mjs: wrote ${CONFIG_FILE} at the repo root`,
  );
}

function main() {
  if (process.argv.includes("--init-config")) return initConfig();
  const git = findRepo();
  const save = savePath(git.root);
  process.chdir(git.root);

  // Per-repo config. config.paths.<key> is { paths, replace }; detectors
  // extend their built-in search with mergePaths(builtIn, config.paths.<key>).
  const configArg = argValue("config");
  const configOrExit = (fn) => {
    try {
      return fn();
    } catch (err) {
      if (!(err instanceof ConfigError)) throw err;
      console.error(`ai-readiness/scripts/audit.mjs: ${err.message}`);
      process.exit(5);
    }
  };
  let config = configOrExit(() => loadConfig(git.root, configArg));
  const flags = parseAnswers();
  // --unattended: no one could answer, so the flag answers are the agent's
  // inferences, which nobody confirmed and --save-config never writes.
  const trigger = unattendedTrigger();
  const unattended = trigger !== null;
  // --save-config fills the flag answers into the config (SKILL.md Step 2b);
  // --no-save-config records that the user opted out. Either way the summary
  // reports it from `config_save`; with neither it's null.
  let configSave = null;
  if (unattended) {
    configSave = {
      path: config.path,
      status: "unattended",
      found: config.found,
      created: false,
      saved: [],
      kept: [],
    };
  } else if (process.argv.includes("--no-save-config")) {
    configSave = {
      path: config.path,
      status: "opted-out",
      found: config.found,
      created: false,
      saved: [],
      kept: [],
    };
  } else if (process.argv.includes("--save-config")) {
    configSave = configOrExit(() =>
      saveAnswers(git.root, configArg, flags.save),
    );
    if (configSave.status === "saved")
      config = configOrExit(() => loadConfig(git.root, configArg));
    config.warnings.push(...flags.saveWarnings);
  }
  config.warnings.push(...flags.warnings);
  const { answers, sources: answerSources } = mergeAnswers(
    flags.answers,
    config.answers,
    { unattended },
  );
  const remoteDir = argValue("remote-workflows");
  const out = gatherFacts({
    root: git.root,
    config,
    configSave,
    answers,
    answerSources,
    unattended,
    trigger,
    schemaVersion: SCHEMA_VERSION,
    scriptPath: SCRIPT_PATH,
    startDir: START_DIR,
    online: process.argv.includes("--online"),
    remoteDir,
  });

  const json = JSON.stringify(out, null, 2) + "\n";
  if (!save) return process.stdout.write(json);
  // A fixed path per worktree, so the agent needs no shell substitution to find it.
  const error = saveFacts(save, json);
  if (error) {
    console.error(`ai-readiness/scripts/audit.mjs: --save ${error}`);
    process.exit(7);
  }
  process.stdout.write(save.file + "\n");
}

main();
