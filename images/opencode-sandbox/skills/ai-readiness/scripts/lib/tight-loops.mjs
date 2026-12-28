// Tight Loops facts (Checks strict-types, one-command-tests, headless-dev-loop, end-to-end-confidence, coverage-floor and hands-on-run-path),
// plus the lint-suppression rate for Check pre-commit-lint. Called from audit.mjs after
// the other facts are gathered; `facts` is the facts object so far
// (inventory, agents_md, guardrails, ...).
//
// Everything is per app: the code project roots in `inventory.projects`
// (examples, docs and test dirs excluded, and roots with no source lines of
// their own dropped). A file belongs to the deepest app containing it; files
// outside every app (repo-level suites, configs, docs) apply to all of them.
// Configs are read with regex and never executed; nothing is run.

import { execFileSync } from "node:child_process";
import { posix } from "node:path";
import { agentDocFiles } from "./detectors/ci-access.mjs";
import { PROMPT_RE, extractCommands, requiredTargets } from "./detectors/docs.mjs";
import { DOC_RUN_PATTERNS, classifyCompile, classifyTools, stripCommentLines } from "./detectors/guardrails.mjs";
import { DOTNET_PROJECT_RE, TEST_PROJECT_SUFFIX_RE, dotnetProjectName, dotnetTestProject, testFileEcosystem } from "./detectors/inventory.mjs";
import { testOverlapFacts } from "./detectors/test-overlap.mjs";
import { notSource } from "./detectors/not-source.mjs";
import { SHELL_LANG_RE, codeBlocks, outsideCodeBlocks } from "./detectors/markdown.mjs";
import { ciText, isFile, readSafe, trackedFiles } from "./detectors/utils.mjs";
import { currentContext } from "./runtime/context.mjs";
import { BUILD_TARGET_RE, isBuild } from "./foundations.mjs";
import { detectServerFrameworks } from "./handoff.mjs";
import { OPT_OUT_TARGET, headlessFacts } from "./headless.mjs";

const LIMIT = { apps: 50, samples: 5 };

// ── paths and apps ───────────────────────────────────────────────────────────

const base = (p) => p.slice(p.lastIndexOf("/") + 1);
const dirOf = (p) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : ".");
const inDir = (dir, name) => (dir === "." ? name : `${dir}/${name}`);
const under = (p, dir) => dir === "." || p === dir || p.startsWith(dir + "/");
const rel = (p, dir) => (dir === "." ? p : p.slice(dir.length + 1));
const lineAt = (text, index) => text.slice(0, index).split("\n").length;
const at = (h) => `${h.path}:${h.line}`;
// Occurrences per 1,000 lines, two decimals.
const rate = (n, lines) => (lines ? Math.round((n * 100000) / lines) / 100 : 0);
const reEscape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Vendored code and test inputs; never counted as source.
const SKIP_PATH = /(^|\/)(node_modules|vendor|third_party|bower_components|testdata|fixtures|__fixtures__|test-fixtures)\//;
// Project roots that are not apps the team ships: examples, docs, test
// suites, and anything under a hidden dir (e.g. `.claude/worktrees/`).
// NOT_SHIPPED_DIR is the same without the test suites: code there tests no
// shipped app either, so a .NET test project in it counts for none.
const NOT_SHIPPED = String.raw`examples?|samples?|demos?|docs?|benchmarks?|playground|templates?|\.[^/]+`;
const NON_APP_DIR = new RegExp(String.raw`(^|/)(${NOT_SHIPPED}|tests?|__tests__|spec|e2e|(?:e2e|integration)[-_]tests?)(/|$)`, "i");
const NOT_SHIPPED_DIR = new RegExp(String.raw`(^|/)(${NOT_SHIPPED})(/|$)`, "i");

// path (or dir, with isDir) -> the deepest app dir containing it, or null.
// `alias` maps a dir that isn't an app (a .NET test project) to the app it
// tests, so its files count for that app. `.root(p)` is the dir the path
// sits in (the app's, or the aliased dir), for paths relative to it.
function ownerFn(dirs, alias = new Map()) {
  const sorted = [...dirs, ...alias.keys()].sort((a, b) => b.length - a.length);
  const memo = new Map();
  const root = (p, isDir = false) => {
    const d = isDir ? p : dirOf(p);
    if (!memo.has(d)) memo.set(d, sorted.find((a) => under(d, a)) ?? null);
    return memo.get(d);
  };
  const owner = (p, isDir = false) => {
    const r = root(p, isDir);
    return alias.has(r) ? alias.get(r) : r;
  };
  owner.root = root;
  return owner;
}

// ── source lines and line markers (one `git grep` each) ─────────────────────

const LANG_BY_EXT = {
  ts: "TypeScript", tsx: "TypeScript", mts: "TypeScript", cts: "TypeScript",
  js: "JavaScript", jsx: "JavaScript", mjs: "JavaScript", cjs: "JavaScript", vue: "JavaScript", svelte: "JavaScript",
  py: "Python", go: "Go", rs: "Rust", java: "Java", kt: "Kotlin", kts: "Kotlin", scala: "Scala", groovy: "Groovy",
  cs: "C#", fs: "F#", vb: "Visual Basic", rb: "Ruby", php: "PHP", ex: "Elixir", exs: "Elixir",
  swift: "Swift", m: "Objective-C", mm: "Objective-C", c: "C", h: "C", cc: "C++", cpp: "C++", cxx: "C++", hpp: "C++",
  zig: "Zig", dart: "Dart", lua: "Lua", sh: "Shell", bash: "Shell",
};
const SOURCE_SPECS = Object.keys(LANG_BY_EXT).map((e) => `*.${e}`);
const GENERATED = /\.d\.[cm]?ts$|\.min\.[cm]?js$/;
const langOf = (p) => (GENERATED.test(p) ? null : LANG_BY_EXT[p.slice(p.lastIndexOf(".") + 1)] ?? null);

const TS = ["TypeScript"];
const JS_TS = ["JavaScript", "TypeScript"];
const PY = ["Python"];
const RB = ["Ruby"];
const JVM = ["Java", "Kotlin", "Scala", "Groovy"];
// [kind, label, languages, git grep ERE (coarse), exact regex]. `hatch` is a
// type escape hatch, `suppression` a lint suppression (Check pre-commit-lint),
// `sigil` a Sorbet file sigil, `inline_test` a test block that test-file
// naming misses.
const MARKERS = [
  ["hatch", "@ts-ignore", TS, "@ts-ignore", /@ts-ignore\b/],
  ["hatch", "@ts-nocheck", TS, "@ts-nocheck", /@ts-nocheck\b/],
  ["hatch", "as any", TS, "as[[:space:]]+any", /\bas\s+any\b/],
  ["hatch", ": any", TS, ":[[:space:]]*any", /:\s*any\b(?![\w$-])/],
  ["hatch", "# type: ignore", PY, "type:[[:space:]]*ignore", /#\s*type:\s*ignore\b/],
  ["sigil", "strict", RB, "typed:[[:space:]]*(strict|strong)", /^\s*#\s*typed:\s*(?:strict|strong)\b/],
  ["sigil", "lax", RB, "typed:[[:space:]]*(false|true|ignore)", /^\s*#\s*typed:\s*(?:false|true|ignore)\b/],
  ["inline_test", "#[cfg(test)]", ["Rust"], "#\\[cfg\\(test\\)\\]", /#\[cfg\(test\)\]/],
  ["inline_test", "test block", ["Zig"], "^test[[:space:]]+\"", /^test\s+"/],
  ["suppression", "eslint-disable", JS_TS, "eslint-disable", /(?:\/\/|\/\*)\s*eslint-disable/],
  ["suppression", "# noqa", PY, "noqa", /#\s*noqa\b/],
  ["suppression", "//nolint", ["Go"], "nolint", /\/\/\s*nolint\b/],
  ["suppression", "# rubocop:disable", RB, "rubocop:disable", /#\s*rubocop:disable\b/],
  ["suppression", "@SuppressWarnings", JVM, "@SuppressWarnings", /@SuppressWarnings\b/],
];

// `git grep -z` output over tracked files; "" when nothing matches (exit 1).
function gitGrep(args) {
  try {
    return execFileSync("git", ["grep", "-I", "-z", "--no-color", ...args], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1024 * 1024 * 1024,
    });
  } catch (err) {
    return typeof err.stdout === "string" ? err.stdout : "";
  }
}

// { files: [{ path, lang, lines }], hits: [{ kind, label, lang, path, line }] },
// computed once per run. `lines` counts non-blank lines.
function sourceStats() {
  const c = currentContext();
  if (c.tightLoopStats) return c.tightLoopStats;
  const files = [];
  for (const row of gitGrep(["-c", "-e", ".", "--", ...SOURCE_SPECS]).split("\n")) {
    const [path, n] = row.split("\0");
    const lang = n && !SKIP_PATH.test(path) && !notSource(path) ? langOf(path) : null;
    if (lang) files.push({ path, lang, lines: Number(n) });
  }
  const hits = [];
  const args = ["-n", "-E", ...MARKERS.flatMap((m) => ["-e", m[3]]), "--", ...SOURCE_SPECS];
  for (const row of gitGrep(args).split("\n")) {
    const [path, line, text] = row.split("\0");
    if (text === undefined || SKIP_PATH.test(path) || notSource(path)) continue;
    const lang = langOf(path);
    for (const [kind, label, langs, , re] of MARKERS) {
      if (langs.includes(lang) && re.test(text)) hits.push({ kind, label, lang, path, line: Number(line) });
    }
  }
  c.tightLoopStats = { files, hits };
  return c.tightLoopStats;
}

function countBy(hits) {
  const out = {};
  for (const h of hits) out[h.label] = (out[h.label] ?? 0) + 1;
  return out;
}

// Check pre-commit-lint: lint suppressions per 1,000 source lines, repo-wide.
export function lintSuppressions() {
  const { files, hits } = sourceStats();
  const lines = files.reduce((a, f) => a + f.lines, 0);
  const sup = hits.filter((h) => h.kind === "suppression");
  return {
    count: sup.length,
    source_lines: lines,
    per_kloc: rate(sup.length, lines),
    by_marker: countBy(sup),
    samples: sup.slice(0, LIMIT.samples).map(at),
  };
}

// ── task runners and command resolution ──────────────────────────────────────

// runner -> { targets, deps } for the task-runner files in `dir` (its
// `.cargo/` aliases included).
function runnersIn(taskRunners, dir) {
  const index = new Map();
  for (const r of taskRunners ?? []) {
    if (r.runner === "pyproject-scripts" || dirOf(r.file.replace(/(^|\/)\.cargo\//, "$1")) !== dir) continue;
    const e = index.get(r.runner) ?? { targets: {}, deps: {} };
    Object.assign(e.targets, r.targets);
    Object.assign(e.deps, r.deps ?? {});
    index.set(r.runner, e);
  }
  return index;
}

// `VAR=x`, `env VAR=x` and `cross-env VAR=x` prefixes dropped.
const bare = (seg) => seg.trim()
  .replace(/^(?:(?:env|cross-env)\s+)?(?:[A-Za-z_]\w*=\S*\s+)+/, "")
  .replace(/^(?:env|cross-env)\s+/, "");
const SPLIT = /\s*(?:&&|\|\||;|\|)\s*/;
const segments = (body) => body.split("\n").flatMap((l) => l.split(SPLIT)).map(bare).filter(Boolean);

// Leaf commands a target runs, in order: prerequisites first, then each
// recipe segment, with references to other targets in `index` expanded
// (3 levels deep).
function expandTarget(runner, name, index, depth = 0, seen = new Set([`${runner}:${name}`])) {
  const entry = index.get(runner);
  const out = [];
  for (const d of entry?.deps?.[name] ?? []) {
    if (depth >= 3 || entry.targets[d] == null || seen.has(`${runner}:${d}`)) continue;
    seen.add(`${runner}:${d}`);
    out.push(...expandTarget(runner, d, index, depth + 1, seen));
  }
  for (const seg of segments(entry?.targets[name] ?? "")) {
    const refs = depth < 3
      ? requiredTargets(seg).filter(([r, n]) => n && index.get(r)?.targets[n] != null && !seen.has(`${r}:${n}`))
      : [];
    if (!refs.length) { out.push(seg); continue; }
    for (const [r, n] of refs) {
      seen.add(`${r}:${n}`);
      out.push(...expandTarget(r, n, index, depth + 1, seen));
    }
  }
  return out;
}

// Runners that pass trailing arguments on to their recipe.
const forwards = (runner, body) => /^(npm|deno|composer|poe|mise)$/.test(runner)
  || (runner === "just" && body.includes("{{")) || (runner === "task" && body.includes("CLI_ARGS"));

// The command a trailing file argument reaches: a direct command, or a
// target whose recipe is a single command, followed through forwarding
// runners. null when a recipe chains commands or the runner drops arguments.
function argReceiver(cmd, index, depth = 0) {
  const refs = requiredTargets(cmd);
  if (!refs.length) return cmd;
  if (refs.length !== 1 || depth >= 3) return null;
  const [runner, name] = refs[0];
  const body = name ? index.get(runner)?.targets[name] : null;
  // `yarn jest`: no script of that name, so the package manager runs the bin.
  if (body == null) return runner === "npm" ? cmd : null;
  if (!forwards(runner, body)) return null;
  const segs = segments(body);
  return segs.length === 1 ? argReceiver(segs[0], index, depth + 1) : null;
}

// Wrappers in front of a tool (npx jest, uv run pytest, bundle exec rspec)
// and a path prefix (./node_modules/.bin/jest).
const WRAP = String.raw`(?:(?:npx|bunx|pnpx|pnpm\s+(?:exec|dlx)|pnpm|yarn(?:\s+exec)?|npm\s+exec|uv\s+run|uvx|poetry\s+run|pipenv\s+run|pdm\s+run|hatch\s+run|rye\s+run|bundle\s+exec|python3?\s+-m|dotenv\s+--)\s+(?:--?[\w-]+\s+)*)*(?:[\w.-]*\/)*`;
const runnerRe = (names) => new RegExp(`^${WRAP}(?:${names})(?![\\w-])`);
// Runners that take a test file path as an argument (single-file runs).
const FILE_RUNNERS = String.raw`jest|vitest|mocha|node\s+(?:--?[\w-]+(?:=\S+)?\s+)*--test|pytest|py\.test|go\s+test|cargo\s+test|rspec|phpunit`;
const FILE_RUNNER_RE = runnerRe(FILE_RUNNERS);
const TEST_RUNNER_RE = runnerRe(FILE_RUNNERS + String.raw`|ava|jasmine|karma|tap|bun\s+test|deno\s+test|unittest|nose2|gotestsum|cargo\s+nextest|mvnw?\s.*\b(?:test|verify|package|install)|gradlew?\s.*\b(?:test|check|build)|dotnet\s+test|rake(?:\s+\S+)*\s+(?:test|spec)|rails\s+test|mix\s+test|tox|nox|pest|swift\s+test|ctest|ng\s+test|zig\s+build\s+test|bats|playwright\s+test|cypress\s+run|react-scripts\s+test|turbo\s+(?:run\s+)?test|nx\s+(?:run-many|affected)\s.*\btest|nx\s+test|lerna\s+run\s+test|pnpm\s+(?:-r|--recursive)\s+(?:run\s+)?test|npm\s+(?:run\s+)?test\s.*--workspaces|yarn\s+workspaces\s.*\btest`);
// A command that runs a target across workspace packages.
const FANOUT_RE = /\bturbo\b|\bnx\s+(?:run-many|affected)\b|\blerna\s+run\b|\bpnpm\s+(?:-r|--recursive)\b|\s--workspaces\b|\s-ws\b|\byarn\s+workspaces\b/;
const STUB_RE = /no test specified/i;
const TEST_TARGET = /^(?:tests?|unit|spec)(?:[:_-](?:unit|all|ci|run|once))?$|^unit[:_-]tests?$/i;
// A documented command that runs one test file or test: a test-file path or a filter flag.
const SINGLE_EXAMPLE = /\s(?:-t|-k|-run|--filter|--grep|--testNamePattern|--test-name-pattern|--tests)(?=[\s=]|$)|\s-Dtest=|::|\.(?:test|spec)\.[cm]?[jt]sx?\b|(?:^|[\s/])test_\w+\.py\b|\w_test\.(?:go|py)\b|_spec\.rb\b|\w(?:Tests?|IT)\.(?:java|kt|cs|php)\b/;
// Ecosystem a direct runner command tests, for root commands in multi-app repos.
const RUNNER_ECO = [
  ["node", /\b(?:jest|vitest|mocha|ava|jasmine|karma|tap|node|bun|deno|playwright|cypress)\b/],
  ["python", /\b(?:pytest|py\.test|unittest|nose2|tox|nox)\b/],
  ["go", /\bgo\s+test\b|\bgotestsum\b/],
  ["rust", /\bcargo\b/],
  ["jvm", /\b(?:mvnw?|gradlew?)\b/],
  ["dotnet", /\bdotnet\b/],
  ["ruby", /\b(?:rspec|rake|rails)\b/],
  ["elixir", /\bmix\b/],
  ["php", /\b(?:phpunit|pest)\b/],
  ["swift", /\bswift\b/],
  ["cpp", /\bctest\b/],
  ["zig", /\bzig\b/],
];
const runnerEco = (cmd) => RUNNER_ECO.find(([, re]) => re.test(cmd))?.[0] ?? null;

const NO_TARGET = { resolves: false, runs_tests: false, stub: false, fanout: false, single_file: false };

// What a test target does: whether it exists, runs a test runner (npm's
// default stub doesn't), fans out to workspaces, and whether `cmd -- <file>`
// reaches a file-taking runner with nothing chained around it.
function resolveTarget(runner, name, index, cmd = null) {
  let body = index.get(runner)?.targets[name];
  // `tox -e py311` with factor envs runs [testenv].
  if (body == null && runner === "tox" && index.get("tox")?.targets.testenv != null) {
    name = "testenv";
    body = index.get("tox").targets.testenv;
  }
  if (body == null) return { ...NO_TARGET };
  const leaves = expandTarget(runner, name, index);
  const stub = STUB_RE.test(body);
  const runs = !stub && leaves.some((s) => TEST_RUNNER_RE.test(s));
  const recv = runs && cmd ? argReceiver(cmd, index) : null;
  return {
    resolves: true,
    runs_tests: runs,
    stub,
    fanout: leaves.some((s) => FANOUT_RE.test(s)),
    single_file: recv != null && FILE_RUNNER_RE.test(recv),
    recipe: body.replace(/\s+/g, " ").trim().slice(0, 80),
  };
}

// A documented command as a test command, or null when it isn't one: a
// test-named target (`npm test`, `make test`) or a direct runner call.
function resolveTest(command, index) {
  const cmd = bare(command);
  const refs = requiredTargets(cmd);
  if (refs.length) {
    const hit = refs.find(([, n]) => n && TEST_TARGET.test(n));
    return hit ? { target: hit.join(" "), ...resolveTarget(hit[0], hit[1], index, cmd) } : null;
  }
  if (!TEST_RUNNER_RE.test(cmd)) return null;
  return { direct: true, resolves: true, runs_tests: true, stub: false, fanout: FANOUT_RE.test(cmd), single_file: FILE_RUNNER_RE.test(cmd) };
}

// ── docs and documented commands ─────────────────────────────────────────────

const DOC_NAME = /^(?:readme|agents|contributing|development|developing|hacking|getting[-_]started|setup)\.(?:md|markdown|rst)$/i;
// Skills, prompts and agent configs describe tools, not how to run this repo.
const TOOL_DOC = /(^|\/)(?:\.agents|\.claude|\.cursor|\.github\/(?:skills|prompts|instructions|agents)|skills)\//;
const DIR_FLAG = /^(?:--prefix|-C|--cwd|--dir|--directory|-w|--workspace|--filter|-F)$/;
const CD_RE = /(?:^|&&|;)\s*(?:\$\s+)?(?:cd|pushd)\s+([^\s;&|]+)/g;

// Agent and dev docs (the CI-access doc set), plus README / AGENTS.md /
// CONTRIBUTING-style files at the root and in each app dir. Skill and
// agent-tool docs are left out.
function docFiles(facts, appDirs) {
  const files = new Set(agentDocFiles(facts.briefing?.file ?? null, { devOnly: true, paths: facts.config?.paths }));
  const dirs = new Set([".", ...appDirs]);
  for (const p of trackedFiles()) if (DOC_NAME.test(base(p)) && dirs.has(dirOf(p))) files.add(p);
  return [...files].filter((p) => !TOOL_DOC.test(p));
}

// The target of the last `cd <dir>` at or before `lineNo` (1-based), within
// the same code block.
function cdBefore(lines, lineNo) {
  for (let i = lineNo - 1; i >= 0 && i >= lineNo - 30; i--) {
    if (i < lineNo - 1 && /^\s*(?:`{3,}|~{3,})/.test(lines[i])) break;
    const hits = [...(lines[i] ?? "").replace(PROMPT_RE, "").matchAll(CD_RE)];
    if (hits.length) return hits[hits.length - 1][1];
  }
  return null;
}

// A `--prefix dir` / `-C dir` / `-w pkg` / `--filter pkg` flag on a runner
// command: what it points at, and the command without it.
function retarget(cmd) {
  if (!/^(?:npm|yarn|pnpm|bunx?|make|just|task)\s/.test(cmd)) return { to: null, cmd };
  const toks = cmd.split(/\s+/);
  for (let i = 1; i < toks.length; i++) {
    const eq = toks[i].match(/^(?:--prefix|--cwd|--dir|--directory|--workspace|--filter)=(.+)$/);
    if (eq) return { to: eq[1], cmd: [...toks.slice(0, i), ...toks.slice(i + 1)].join(" ") };
    if (DIR_FLAG.test(toks[i]) && toks[i + 1]) return { to: toks[i + 1], cmd: [...toks.slice(0, i), ...toks.slice(i + 2)].join(" ") };
  }
  return { to: null, cmd };
}

// The app a dir or package name points at, from `from`; "." for the repo
// root; null outside every app.
// A `cd` to an absolute, home or variable path isn't a folder in the repo;
// posix.join would turn `/tmp` into the repo's own `tmp`. Docs often write
// the repo itself as `$REPO_ROOT` or `~/code/app`, so only an absolute path
// drops the command.
const OUTSIDE_CD_RE = /^[/~$\\]|^[A-Za-z]:/;
const ABSOLUTE_CD_RE = /^[/\\]|^[A-Za-z]:/;
function place(to, from, ctx) {
  const t = to.replace(/^["']|["']$/g, "").replace(/^\{?\.\//, "").replace(/(?:\}|\.\.\.)$/, "").replace(/\/+$/, "");
  if (ABSOLUTE_CD_RE.test(t)) return null;
  if (ctx.names.has(t)) return ctx.names.get(t);
  const p = posix.normalize(posix.join(from, t));
  if (p.startsWith("..")) return null;
  return ctx.owner(p, true) ?? (p === "." ? "." : null);
}

// Start commands extractCommands skips (its runner list has no php, ruby,
// rails, uvicorn, ...): START_RUN and interpreter file-run segments of shell
// code-block lines and inline code spans, shaped like its output plus `to`, a
// `cd` target in the same text.
function extraStarts(lines, cli = new Set()) {
  const out = [];
  // One of the repo's own commands (`mytool --help`); a bare inline name is
  // prose, not a run.
  const runsCli = (s, inline) => cli.has(toolName(s)) && (!inline || /\s/.test(s));
  const add = (text, line, elsewhere, inline = false, cliRun = true) => {
    const cmd = text.replace(PROMPT_RE, "").split(/\s*(?:&&|;)\s*/).map((s) => s.trim().replace(/^(?:\$|>)\s+/, "")).find((s) => START_RUN.test(s) || INTERPRETER_FILE.test(s) || (cliRun && runsCli(s, inline)));
    const to = text.replace(PROMPT_RE, "").match(/(?:^|&&|;)\s*(?:\$\s+)?(?:cd|pushd)\s+([^\s;&|]+)/)?.[1] ?? null;
    if (cmd) out.push({ line, command: cmd.slice(0, 80), elsewhere: elsewhere || to != null, to });
  };
  for (const b of codeBlocks(lines)) {
    if (!SHELL_LANG_RE.test(b.lang ?? "")) continue;
    // In a block with `$ ` prompts, an unprompted line may be output, so the
    // tool's own name there isn't a run; a server start still is.
    const prompted = lines.slice(b.start, b.end - 1).some((l) => PROMPT_RE.test(l));
    for (let i = b.start; i < b.end - 1; i++) {
      add(lines[i], i + 1, cdBefore(lines, i + 1) != null, false, !prompted || PROMPT_RE.test(lines[i]));
    }
  }
  outsideCodeBlocks(lines).forEach((l, i) => {
    for (const m of l.matchAll(/`([^`]+)`/g)) add(m[1], i + 1, false, true);
  });
  return out;
}

// Runner commands in the docs: [{ file, line, command, dir }]. `dir` is the
// app the command runs in ("." for the repo root): the doc's own app, a
// `cd <dir>` before it, or a dir flag. Commands aimed elsewhere are dropped.
function docCommands(docs, ctx) {
  const out = [];
  for (const file of docs) {
    const text = readSafe(file) ?? "";
    const lines = text.split(/\r?\n/);
    const home = ctx.owner(file) ?? ".";
    const found = extractCommands(text);
    const seen = new Set(found.map((c) => `${c.line}:${c.command}`));
    for (const c of extraStarts(lines, ctx.cli)) if (!seen.has(`${c.line}:${c.command}`)) found.push(c);
    for (const c of found) {
      let dir = home;
      // `cwd`: the folder a `cd` before the command lands in, from the doc's
      // app, for commands that name a file (`cd server` then `python app.py`).
      const to = c.to ?? cdBefore(lines, c.line);
      const target = to?.replace(/^["']|["']$/g, "");
      const cwd = !to ? home : OUTSIDE_CD_RE.test(target) ? null : posix.normalize(posix.join(home, target));
      if (c.elsewhere) dir = to ? place(to, home, ctx) : null;
      const r = retarget(c.command);
      if (r.to && dir != null) dir = place(r.to, dir, ctx);
      if (dir != null) out.push({ file, line: c.line, command: r.cmd, dir, cwd: cwd == null || cwd.startsWith("..") ? null : cwd });
    }
  }
  return out;
}

// ── CI text ──────────────────────────────────────────────────────────────────

// CI configs: raw text (for line numbers) and text with task-runner refs
// expanded and comment lines dropped (for what runs).
function ciFiles(facts) {
  const ci = facts.guardrails?.ci_workflows;
  const files = ci ? [...ci.workflows, ...ci.other_provider_files] : [];
  return files.map(({ path, provider }) => {
    const raw = readSafe(path) ?? "";
    return { path, provider, raw, text: stripCommentLines(ciText(path, provider)) };
  });
}

// Recipes of an app's own targets that CI reaches: CI names the app dir (or
// package) or fans out across workspaces, and invokes a target of that name.
function appCiText(app, ctx) {
  if (app.dir === ".") return "";
  const t = ctx.ciText;
  if (!(t.includes(app.dir) || (app.name && t.includes(app.name)) || FANOUT_RE.test(t))) return "";
  const idx = ctx.index(app.dir);
  const out = [];
  for (const [runner, e] of idx) {
    for (const name of Object.keys(e.targets)) {
      if (new RegExp(`(?<![\\w:-])${reEscape(name)}(?![\\w:-])`).test(t)) out.push(...expandTarget(runner, name, idx));
    }
  }
  return out.join("\n");
}

// [{ path, text }] to search for what CI runs for an app: each CI file, plus
// the app's own recipes CI reaches (cited as "<dir> scripts").
function ciSources(app, ctx) {
  if (!ctx.ciSourceCache.has(app.dir)) {
    const extra = appCiText(app, ctx);
    ctx.ciSourceCache.set(app.dir, extra ? [...ctx.ci, { path: `${app.dir} scripts`, raw: "", text: extra }] : ctx.ci);
  }
  return ctx.ciSourceCache.get(app.dir);
}
const ciHit = (sources, test) => sources.find((s) => test(s.text))?.path ?? null;

// ── tree scan: per-app buckets ───────────────────────────────────────────────

const E2E_SEG = /^(?:e2e|e2e[-_]tests?|end[-_]to[-_]end|cypress|playwright|integration_test)$/i;
const INT_SEG = /^(?:integration|integration[-_]tests?)$/i;
const E2E_CONFIGS = [
  ["playwright", /^playwright(\.[\w-]+)?\.config\.[cm]?[jt]s$/],
  ["cypress", /^cypress(\.config\.[cm]?[jt]s|\.json)$/],
  ["webdriverio", /^wdio(\.[\w-]+)?\.conf\.[cm]?[jt]s$/],
  ["detox", /^\.detoxrc(\.\w+)?$|^detox\.config\.[cm]?[jt]s$/],
];
const ENTRY_FILE = /(?:^|\/)(?:Dockerfile|Containerfile|Procfile|(?:docker-)?compose(?:\.[\w-]+)?\.ya?ml|main\.go|src\/main\.rs|src\/bin\/[^/]+\.rs|__main__\.py|manage\.py|wsgi\.py|asgi\.py|app\.py|main\.py|\w*Application\.(?:java|kt)|Program\.cs|config\.ru|bin\/rails|artisan|public\/index\.php|main\.swift|src\/main\.zig|main\.(?:c|cc|cpp)|Main\.(?:java|kt)|lib\/main\.dart|lib\/[^/]+\/application\.ex|AndroidManifest\.xml)$/;
// Entry points of stacks whose e2e suites take shapes the scan may not know,
// so a missing suite there is for the model to confirm.
export const UNSURE_E2E_ENTRY = /(?:^|\/)(?:Main\.(?:java|kt)|lib\/main\.dart|lib\/[^/]+\/application\.ex|AndroidManifest\.xml)$/;
// Doc example sources (typer's docs_src/) are snippets, not the app's entry.
const NOT_ENTRY_DIR = /(^|\/)(tests?|spec|__tests__|examples?|samples?|scripts|tools|docs?|docs?_src|docs?_examples)\//;
// Files an interpreter runs that don't start the app: tooling dirs, and
// build, task and test helpers. manage.py starts it only as runserver
// (START_RUN). Anything else counts: the checks are candidates, so recall
// wins and the model filters.
const NOT_START_DIR = /(^|\/)(tests?|spec|__tests__|examples?|samples?|scripts|tools|extras|bench[\w-]*|benchmarks?|profiling|docs?)\//;
const NOT_START_FILE = /(?:^|\/)(?:setup|noxfile|conftest|fabfile|tasks|manage)\.py$/;
const isStartFile = (p) => !NOT_START_DIR.test(p) && !NOT_START_FILE.test(p);
const SEED_FILE = /(?:^|\/)(?:seeds?|seed[-_]data)\/|(?:^|\/)db\/seeds\.rb$|(?:^|\/)seed[\w.-]*\.(?:sql|[cm]?[jt]s|py|rb|json|ya?ml|sh)$|(?:^|\/)db\/fixtures\//i;
const COVERAGE_FILE = /^(?:jest\.config\.[cm]?[jt]s(?:on)?|(?:vitest|vite)\.config\.[cm]?[jt]s|vitest\.workspace\.[cm]?[jt]s|\.nycrc(?:\.json|\.ya?ml)?|nyc\.config\.[cm]?js|\.c8rc(?:\.json)?|package\.json|pytest\.ini|pyproject\.toml|setup\.cfg|tox\.ini|\.coveragerc|\.testcoverage\.ya?ml|pom\.xml|build\.gradle(?:\.kts)?|\.?tarpaulin\.toml|.+\.csproj|Directory\.Build\.props|\.simplecov|spec_helper\.rb|test_helper\.rb|\.?codecov\.ya?ml|[Mm]akefile|GNUmakefile|[Jj]ustfile|Taskfile\.ya?ml|noxfile\.py)$/;
const MANIFEST_FILE = /^(?:package\.json|pom\.xml|build\.gradle(?:\.kts)?|go\.mod|pyproject\.toml|requirements[\w.-]*\.txt|Gemfile|Cargo\.toml|composer\.json|mix\.exs|.+\.csproj)$/;

function newBucket() {
  return { tests: 0, top: [], e2e_dirs: new Set(), e2e_configs: [], failsafe: [], e2e_classes: [], e2e_files: 0, entry: [], seeds: [], coverage: [], manifests: [], sorbet: false, evals: [], skills: 0, functions: [] };
}

// Skill and LLM eval suites, which count as end-to-end suites: promptfoo
// configs, `*.eval.*` files (Braintrust and the like) and evals/ folders.
const EVAL_CONFIG_RE = /^promptfooconfig\.(?:ya?ml|json|[cm]?[jt]s)$/;
const EVAL_FILE_RE = /\.evals?\.(?:[cm]?[jt]sx?|py|ya?ml|json|jsonl)$/;
// An `evals` folder (`evals/`, `skill_evals/`) holds evals whatever the file
// type, often markdown cases or test files. A singular `eval/` is often a code
// module, so it counts only when it holds eval data.
const EVALS_DIR_RE = /^(?:[\w-]*[-_])?evals$/i;
const EVAL_DIR_RE = /^eval$/i;
const EVAL_DATA_RE = /\.(?:jsonl?|ya?ml|csv|tsv)$/i;
// Skills under a harness folder help contributors work on the repo; they
// aren't what the repo ships.
const CONTRIBUTOR_SKILL_RE = /(?:^|\/)\.(?:claude|agents|cursor)\//;
// Function and serverless manifests: something runnable without a main file.
const FUNCTIONS_FILE_RE = /^(?:serverless\.(?:ya?ml|json|[cm]?[jt]s)|wrangler\.(?:toml|jsonc?)|host\.json|netlify\.toml|vercel\.json|samconfig\.toml)$/;

// One pass over tracked files: per owner dir ("" for files outside every
// app), test-file count, e2e dirs and configs, entry points, seed data,
// coverage and manifest files. `top` lists files directly in the owner dir.
function scanTree(owner) {
  const buckets = new Map();
  const push = (arr, v, cap) => { if (arr.length < cap && !arr.includes(v)) arr.push(v); };
  for (const p of trackedFiles()) {
    const own = owner(p) ?? "";
    if (!buckets.has(own)) buckets.set(own, newBucket());
    const b = buckets.get(own);
    const name = base(p);
    // A .NET test project's files count for the app it tests, but their
    // paths stay relative to the test project's own dir.
    const home = owner.root(p) ?? ".";
    const r = rel(p, home);
    if (SEED_FILE.test(r)) push(b.seeds, p, LIMIT.samples);
    if (SKIP_PATH.test(p)) continue;
    if (dirOf(p) === (own || ".")) b.top.push(p);
    const isTest = Boolean(testFileEcosystem(p));
    if (isTest) b.tests++;
    const segs = r.split("/").slice(0, -1);
    const e2e = segs.findIndex((s, i) => E2E_SEG.test(s)
      || (INT_SEG.test(s) && (isTest || (i > 0 && /^(?:tests?|spec|__tests__)$/i.test(segs[i - 1])))));
    if (e2e !== -1) b.e2e_dirs.add(inDir(home, segs.slice(0, e2e + 1).join("/")));
    for (const [kind, re] of E2E_CONFIGS) if (re.test(name)) push(b.e2e_configs, { kind, path: p }, 20);
    if (/IT\.(?:java|kt)$/.test(name)) push(b.failsafe, p, 1);
    if (/E2ETests?\.(?:java|kt)$/.test(name)) push(b.e2e_classes, p, 1);
    if (e2e !== -1 || /(?:IT|E2ETests?|IntegrationTests?)\.(?:java|kt)$/.test(name) || /(?:^|\/)(?:test\/features|src\/androidTest)\//.test(r)) b.e2e_files++;
    if (ENTRY_FILE.test(r) && !isTest && !NOT_ENTRY_DIR.test(r)) push(b.entry, p, LIMIT.samples);
    if (COVERAGE_FILE.test(name)) push(b.coverage, p, 100);
    if (MANIFEST_FILE.test(name)) push(b.manifests, p, 50);
    if (/(^|\/)sorbet\/config$/.test(r)) b.sorbet = true;
    if (name === "SKILL.md" && !CONTRIBUTOR_SKILL_RE.test(p)) b.skills++;
    if (EVAL_CONFIG_RE.test(name)) push(b.evals, { kind: "promptfoo", path: p }, 10);
    else if (EVAL_FILE_RE.test(name)) push(b.evals, { kind: "eval files", path: p }, 10);
    else {
      const i = segs.findIndex((s) => EVALS_DIR_RE.test(s) || (EVAL_DIR_RE.test(s) && EVAL_DATA_RE.test(name)));
      const dir = i === -1 ? null : inDir(home, segs.slice(0, i + 1).join("/"));
      if (dir && !b.evals.some((e) => e.path === dir)) push(b.evals, { kind: "evals dir", path: dir }, 10);
    }
    if (FUNCTIONS_FILE_RE.test(name) || (/^template\.ya?ml$/.test(name) && /AWS::Serverless/.test(readSafe(p) ?? ""))) push(b.functions, p, 5);
  }
  return buckets;
}

// ── strict type settings ─────────────────────────────────────────────────

const COMPILED = new Set(["go", "rust", "jvm", "dotnet", "swift", "cpp", "zig"]);
// CI type-check tools named for one ecosystem; other names (`typecheck`,
// `npm type-check`) count for every ecosystem.
const TYPECHECK_ECO = {
  node: /^(?:tsc|tsgo|svelte-check|flow check)$/,
  python: /^(?:mypy|pyright|pyre|pyrefly|pytype)$/,
  ruby: /^(?:sorbet|srb tc)$/,
  php: /^(?:phpstan|psalm)$/,
  elixir: /^dialyzer$/,
};
const CHECKER = { node: "tsc", python: "mypy/pyright", ruby: "sorbet", php: "phpstan/psalm", elixir: "dialyzer" };
const TSCONFIG = /^tsconfig(\.[\w-]+)?\.json$/;

// Comments blanked out, newlines kept, so indices still map to lines.
const stripJsonComments = (text) => text
  .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ""))
  .replace(/(^|[^:"])\/\/[^\n]*/g, "$1");

// `strict: true` in a tsconfig, following relative `extends` 3 levels;
// `@tsconfig/strictest`-style packages count. `file:line`, or null.
function tsStrictIn(path, depth = 0) {
  const raw = readSafe(path);
  if (raw == null) return null;
  const text = stripJsonComments(raw);
  const m = /"strict"\s*:\s*(true|false)/.exec(text);
  if (m) return m[1] === "true" ? `${path}:${lineAt(text, m.index)}` : null;
  const ext = /"extends"\s*:\s*(\[[^\]]*\]|"[^"]*")/.exec(text);
  if (!ext || depth >= 3) return null;
  for (const v of (ext[1].match(/"[^"]+"/g) ?? []).map((s) => s.slice(1, -1))) {
    if (!v.startsWith(".")) {
      if (/strict/.test(v)) return `${path}:${lineAt(text, ext.index)} (extends ${v})`;
      continue;
    }
    let target = posix.normalize(posix.join(dirOf(path), v));
    if (!target.endsWith(".json")) target += ".json";
    const hit = tsStrictIn(target, depth + 1);
    if (hit) return hit;
  }
  return null;
}

// Line of the first `key` line inside an INI/TOML `[section]` (anywhere when
// `sectionRe` is null), or null.
function iniKeyLine(text, sectionRe, keyRe) {
  let inSection = sectionRe === null;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (sectionRe && /^\s*\[/.test(lines[i])) { inSection = sectionRe.test(lines[i].trim()); continue; }
    if (inSection && keyRe.test(lines[i])) return i + 1;
  }
  return null;
}

// [file name, section, key]: mypy strict, pyright / basedpyright strict mode.
const PY_STRICT = [
  [/^pyproject\.toml$/, /^\[tool\.mypy\]$/, /^\s*strict\s*=\s*true\b/i],
  [/^pyproject\.toml$/, /^\[tool\.(?:based)?pyright\]$/, /^\s*typeCheckingMode\s*=\s*["'](?:strict|all)["']/],
  [/^\.?mypy\.ini$|^setup\.cfg$/, /^\[mypy\]$/, /^\s*strict\s*=\s*(?:true|1|yes|on)\b/i],
  [/^pyrightconfig\.json$/, null, /"typeCheckingMode"\s*:\s*"(?:strict|all)"/],
];

function pyStrict(configs, ciText) {
  for (const p of configs) {
    for (const [file, section, key] of PY_STRICT) {
      if (!file.test(base(p))) continue;
      const line = iniKeyLine(readSafe(p) ?? "", section, key);
      if (line) return `${p}:${line}`;
    }
  }
  return /\bmypy\b[^\n]*\s--strict\b/.test(ciText) ? "CI: mypy --strict" : null;
}

// phpstan `level: max` (or 8+), psalm `errorLevel="1"`.
function phpStrict(configs) {
  for (const p of configs) {
    const text = readSafe(p) ?? "";
    const level = /^\s*level\s*:\s*(max|\d+)/m.exec(text);
    if (/^phpstan/.test(base(p)) && level && (level[1] === "max" || Number(level[1]) >= 8)) return `${p}:${lineAt(text, level.index)}`;
    const psalm = /errorLevel\s*=\s*"1"/.exec(text);
    if (/^psalm/.test(base(p)) && psalm) return `${p}:${lineAt(text, psalm.index)}`;
  }
  return null;
}

// Per typed ecosystem of an app: checker, strictness and its source, escape
// hatches per 1,000 lines of that language, and the CI step running the
// checker. Typed follows Check pre-commit-type-check: node only with TypeScript, ruby only with
// Sorbet; compiled languages are strict by definition.
function typeFacts(app, ctx, local) {
  const sources = ciSources(app, ctx);
  const text = sources.map((s) => s.text).join("\n");
  const tools = [...new Set([
    ...classifyTools(text).typecheck,
    ...(/\bsrb\s+tc\b/.test(text) ? ["srb tc"] : []),
    ...(/\bdialyzer\b/.test(text) ? ["dialyzer"] : []),
  ])];
  const compile = classifyCompile(text);
  const configs = [...local.top, ...(app.dir === "." ? [] : ctx.rootTop)];
  const sigils = local.hits.filter((h) => h.kind === "sigil");
  const sorbet = sigils.length > 0 || local.sorbet || ctx.preCommitTypecheck.includes("sorbet") || tools.some((t) => TYPECHECK_ECO.ruby.test(t));
  const out = [];
  for (const eco of app.ecosystems) {
    const lang = eco === "node" ? "TypeScript" : eco === "python" ? "Python" : null;
    const lines = lang ? local.lines[lang] ?? 0 : 0;
    if ((eco === "node" && !lines) || (eco === "ruby" && !sorbet)) continue;
    if (COMPILED.has(eco)) {
      const steps = compile[eco] ?? [];
      const where = ciHit(sources, (t) => (classifyCompile(t)[eco] ?? []).length > 0);
      out.push({ ecosystem: eco, checker: "compiler", strict: true, strict_source: "compiled", ci: steps.length ? `${where}: ${steps.join(", ")}` : null });
      continue;
    }
    if (!CHECKER[eco]) continue;
    let strictSource = null;
    if (eco === "node") {
      const own = local.top.filter((p) => TSCONFIG.test(base(p)));
      const tsconfigs = (own.length ? own : ctx.rootTop.filter((p) => TSCONFIG.test(p)))
        .sort((a, b) => (base(a) === "tsconfig.json" ? -1 : base(b) === "tsconfig.json" ? 1 : a.localeCompare(b)));
      for (const p of tsconfigs) if ((strictSource = tsStrictIn(p))) break;
    } else if (eco === "python") strictSource = pyStrict(configs, text);
    else if (eco === "ruby") {
      const strict = sigils.find((h) => h.label === "strict");
      strictSource = strict ? `${at(strict)} (# typed: strict)` : null;
    } else if (eco === "php") strictSource = phpStrict(configs);
    else strictSource = "dialyzer has no strict mode";
    const ecoTools = tools.filter((t) => TYPECHECK_ECO[eco]?.test(t) || !Object.values(TYPECHECK_ECO).some((re) => re.test(t)));
    const hatches = lang ? local.hits.filter((h) => h.kind === "hatch" && h.lang === lang) : [];
    const where = ciHit(sources, (t) => ecoTools.some((x) => classifyTools(t).typecheck.includes(x) || t.includes(x)));
    out.push({
      ecosystem: eco,
      checker: CHECKER[eco],
      strict: Boolean(strictSource),
      strict_source: strictSource,
      escape_hatches: { count: hatches.length, lines, per_kloc: rate(hatches.length, lines), by_marker: countBy(hatches), samples: hatches.slice(0, 3).map(at) },
      ci: ecoTools.length ? `${where}: ${ecoTools.join(", ")}` : null,
    });
  }
  return out;
}

// ── one-command tests ────────────────────────────────────────────────────

// How a root-level command reaches a sub-app: a fan-out reaches the app's own
// target of the same name; a direct runner reaches apps of its ecosystem; a
// root target or tool-agnostic command (`docker compose up`) reaches every app
// when the root itself is not an app.
// `resolve(command, index)` is resolveTest or resolveStart.
function viaRoot(app, c, ctx, resolve) {
  const root = resolve(c.command, ctx.index("."));
  if (!root) return null;
  const name = requiredTargets(bare(c.command))[0]?.[1];
  if (root.fanout && name) {
    const own = ctx.index(app.dir);
    const runner = [...own.keys()].find((r) => own.get(r).targets[name] != null);
    const mine = runner ? resolve(`${runner === "npm" ? "npm run" : runner} ${name}`, own) : null;
    return { ...(mine ?? NO_TARGET), single_file: false, via: "fan-out" };
  }
  if (root.direct) {
    const eco = runnerEco(bare(c.command));
    return (eco ? app.ecosystems.includes(eco) : !ctx.rootIsApp) ? { ...root, via: "root" } : null;
  }
  return ctx.rootIsApp ? null : { ...root, single_file: false, via: "root" };
}

// An app's documented test commands, best first. `dir` is the app whose
// targets the command names (the app, or "." through the root).
function testCommands(app, ctx) {
  const cmds = [];
  for (const c of ctx.commands) {
    const r = c.dir === app.dir ? resolveTest(c.command, ctx.index(app.dir))
      : c.dir === "." ? viaRoot(app, c, ctx, resolveTest) : null;
    if (!r) continue;
    cmds.push({ file: c.file, line: c.line, command: c.command, dir: c.dir, ...r, example: r.runs_tests && SINGLE_EXAMPLE.test(` ${c.command}`) });
  }
  const score = (c) => (c.single_file || c.example ? 3 : c.runs_tests ? 2 : c.resolves ? 1 : 0);
  return cmds.sort((a, b) => score(b) - score(a));
}

function testFacts(app, ctx, local, cmds) {
  const inline = new Set(local.hits.filter((h) => h.kind === "inline_test").map((h) => h.path)).size;
  return {
    test_files: local.tests + inline,
    commands: cmds.slice(0, LIMIT.samples).map(({ file, line, command, target, recipe, via, resolves, runs_tests, stub, single_file }) =>
      ({ file, line, command, target: target ?? null, recipe: recipe ?? null, via: via ?? null, resolves, runs_tests, stub, single_file })),
    single_test_examples: cmds.filter((c) => c.example).slice(0, 3).map((c) => `${c.file}:${c.line}`),
  };
}

// ── headless dev loop (Check headless-dev-loop) ──────────────────────────

// The command that runs a target, as the docs would write it.
const RUN_TARGET = { npm: "npm run", make: "make", just: "just", task: "task", mise: "mise run", poe: "poe", deno: "deno task", composer: "composer run", tox: "tox -e" };

// The task a root turbo, nx or lerna command runs in each package
// (`turbo run test`, `nx run-many -t test`, `nx affected --target=test`, `lerna run test`).
function fanOutTask(cmd) {
  const m = cmd.match(/(?<![\w./-])turbo\s+(?:run\s+)?([\w:-]+)/) ?? cmd.match(/(?<![\w./-])nx\s+(?:run-many|affected)\b.*?\s(?:-t|--targets?)[=\s]+([\w:-]+)/)
    ?? cmd.match(/(?<![\w./-])lerna\s+run\s+([\w:-]+)/);
  return m?.[1] ?? null;
}

// The leaf commands a documented command runs: its own segments, with
// target references expanded, plus the app's own target behind a root fan-out.
function commandLeaves(c, app, ctx) {
  const index = ctx.index(c.dir);
  const out = [];
  for (const seg of segments(bare(c.command))) {
    const refs = requiredTargets(seg).filter(([r, n]) => n && index.get(r)?.targets[n] != null);
    if (!refs.length) out.push(seg);
    for (const [r, n] of refs) out.push(...expandTarget(r, n, index));
  }
  const name = c.via === "fan-out" ? requiredTargets(bare(c.command))[0]?.[1]
    : c.dir === "." && app.dir !== "." ? fanOutTask(bare(c.command)) : null;
  const own = ctx.index(app.dir);
  for (const [r, e] of name ? own : []) if (e.targets[name] != null) out.push(...expandTarget(r, name, own));
  return out;
}

// A secrets wrapper in front of the runner (`doppler run -- jest`): the
// command runs tests, behind a signed-in CLI.
const SECRETS_WRAP = /^(?:(?:doppler|op|infisical|teller)\s+run|(?:aws-vault|chamber)\s+exec)\b.*?\s--\s+/;
const wrapsRunner = (leaves) => leaves.some((l) => SECRETS_WRAP.test(l) && TEST_RUNNER_RE.test(l.replace(SECRETS_WRAP, "")));

// The test runner a shell segment calls, its wrapper and path dropped
// (`npx jest --ci` -> `jest`, `./gradlew test` -> `gradlew`), or null:
// lib/headless.mjs matches CI jobs to a documented command by it.
const WRAP_RE = new RegExp(`^${WRAP}`);
const runnerOf = (seg) => seg.trim().match(TEST_RUNNER_RE)?.[0].replace(WRAP_RE, "").split(/\s+/)[0] || null;

// A documented command as a build command, or null when it isn't one: a
// build-named target (`npm run build`, `make build`) or a build tool call
// (`go build`, `cargo build`, `docker build`), the commands Check
// development-guide's `doc_signals.build_ci` compares with CI.
function resolveBuild(command, index) {
  const cmd = bare(command);
  if (!isBuild(cmd)) return null;
  const hit = requiredTargets(cmd).find(([, n]) => n && BUILD_TARGET_RE.test(n));
  if (!hit) return { direct: true, resolves: true, runs_tests: false, stub: false, fanout: FANOUT_RE.test(cmd), single_file: false };
  const body = index.get(hit[0])?.targets[hit[1]];
  if (body == null) return { ...NO_TARGET, target: hit.join(" ") };
  return { ...NO_TARGET, target: hit.join(" "), resolves: true, fanout: expandTarget(hit[0], hit[1], index).some((s) => FANOUT_RE.test(s)) };
}

// An app's documented build commands that resolve, once each: its own, and
// a root one that reaches it.
function buildCommands(app, ctx) {
  const out = [];
  for (const c of ctx.commands) {
    const r = c.dir === app.dir ? resolveBuild(c.command, ctx.index(app.dir))
      : c.dir === "." ? viaRoot(app, c, ctx, resolveBuild) : null;
    if (r?.resolves && !out.some((o) => o.command === c.command && o.dir === c.dir)) out.push({ ...c, ...r });
  }
  return out;
}

// What lib/headless.mjs reads for one app: the documented test commands
// that run tests (with documented unit or fast targets one-command-tests
// doesn't count), the documented build commands, and the unit or fast test
// targets the docs don't name.
function headlessInput(app, ctx, cmds) {
  const index = ctx.index(app.dir);
  const commands = cmds.filter((c) => c.runs_tests || (c.resolves && !c.stub && wrapsRunner(commandLeaves(c, app, ctx))))
    .map((c) => ({ ...c, scoped: Boolean(c.target && OPT_OUT_TARGET.test(c.target.split(" ")[1] ?? "")) }));
  const optOuts = [];
  for (const [runner, e] of index) {
    for (const name of Object.keys(e.targets)) {
      if (!OPT_OUT_TARGET.test(name) || !resolveTarget(runner, name, index).runs_tests) continue;
      const named = (c) => c.dir === app.dir && requiredTargets(bare(c.command)).some(([r, n]) => r === runner && n === name);
      const doc = ctx.commands.find(named);
      if (!doc) optOuts.push({ command: `${RUN_TARGET[runner] ?? runner} ${name}`, name, leaves: expandTarget(runner, name, index) });
      else if (!commands.some(named)) commands.push({ ...doc, scoped: true });
    }
  }
  // A command that is both (`./gradlew build`) is traced once, as a test.
  const isTest = (b) => commands.some((c) => c.file === b.file && c.line === b.line && c.command === b.command);
  return {
    commands: commands.map((c) => ({ file: c.file, line: c.line, command: c.command, scoped: c.scoped, leaves: commandLeaves(c, app, ctx) })),
    builds: buildCommands(app, ctx).filter((b) => !isTest(b))
      .map((c) => ({ file: c.file, line: c.line, command: c.command, leaves: commandLeaves(c, app, ctx) })),
    opt_outs: optOuts,
    recipe_files: [...new Set([app.dir, "."].flatMap(ctx.runnerFiles))],
  };
}

// ── end-to-end suites ────────────────────────────────────────────────────

const E2E_CI = {
  playwright: /\bplaywright\s+test\b|playwright-github-action/,
  cypress: /\bcypress\s+run\b|cypress-io\/github-action/,
  webdriverio: /\bwdio\b/,
  detox: /\bdetox\s+test\b/,
  failsafe: /\bmvnw?\b[^\n]*\b(?:verify|install|integration-test|failsafe:\w+)\b|\bgradlew?\b[^\n]*\bintegrationTest\b/,
  espresso: /\bconnected\w*(?:AndroidTest|Check)\b|android-emulator-runner/,
};
// E2E tools known by a build-file dependency: [kind, regex]. Espresso and
// UIAutomator run on a device, so CI must start one; the others run in the
// ordinary test task.
const E2E_DEPS = [
  ["espresso", /\bespresso-core\b|\buiautomator\b/],
  ["wallaby", /\{\s*:(?:wallaby|hound)\b/],
  ["selenium", /\bselenium-java\b/],
  ["playwright-java", /\bcom\.microsoft\.playwright\b/],
];
// A pytest run that selects integration-marked tests: no `-m` filter, or a
// marker expression naming `integration` without `not`.
const runsIntegrationMarker = (t) => t.split("\n").some((l) => {
  if (!/\bpytest\b/.test(l)) return false;
  const m = l.match(/\s-m\s*(?:"([^"]*)"|'([^']*)'|(\S+))/);
  return !m || /(?<!\bnot\s+)\bintegration\b/.test(m[1] ?? m[2] ?? m[3]);
});
const E2E_RUNNERS = [E2E_CI.playwright, E2E_CI.cypress, E2E_CI.webdriverio, E2E_CI.detox];
const EVAL_KINDS = new Set(["promptfoo", "eval files", "evals dir", "eval framework"]);
// "eval" must be what the runner runs, so a lint rule like `no-eval` or an
// `eval` code path in a CI step doesn't count as running evals.
const EVAL_CI = /\bpromptfoo\b[^\n]*\beval\b|\bbraintrust\s+eval\b|\bdeepeval\s+test\b|\binspect\s+eval\b|\bclaude\s+plugin\s+eval\b|\b(?:npm|yarn|pnpm|bun)\s+(?:run\s+)?evals?(?![\w-])|\b(?:make|just|task)\s+evals?(?![\w-])|\b(?:uv|poetry|pdm|hatch)\s+run\s+[\w-]*evals?(?![\w-])/;
// A runner command naming an e2e / integration target, tag or path (not
// excluding it, as in `pytest -m "not integration"`).
const E2E_TASK = /\b(?:npm|yarn|pnpm|bun|make|just|task|nx|turbo|gradlew?|mvnw?|tox|nox|mix|go|cargo|dotnet|pytest)\b[^\n]*(?<!\bnot\s+)\b(?:e2e|integration(?:[-_]?tests?)?|integrationTest)\b/i;

function e2eFacts(app, ctx, buckets) {
  const sources = ciSources(app, ctx);
  const own = buckets.get(app.dir) ?? newBucket();
  const shared = app.dir === "." ? newBucket() : buckets.get("") ?? newBucket();
  const suites = [];
  for (const b of [own, shared]) {
    for (const d of b.e2e_dirs) suites.push({ kind: "dir", path: d });
    for (const c of b.e2e_configs) suites.push({ kind: c.kind, path: c.path });
    for (const p of b.failsafe) suites.push({ kind: "failsafe", path: p });
    for (const p of b.e2e_classes) suites.push({ kind: "e2e test class", path: p });
  }
  for (const e of [...own.evals, ...shared.evals]) if (suites.filter((s) => s.kind === e.kind).length < 2) suites.push({ ...e });
  for (const p of own.manifests) {
    const text = readSafe(p) ?? "";
    const ev = /(?:^|["'\s])(deepeval|inspect[-_]ai|promptfoo|braintrust|autoevals|ragas)(?=["'\s=<>~^@]|$)/m.exec(text);
    if (ev && !suites.some((s) => s.kind === "eval framework")) suites.push({ kind: "eval framework", path: `${p}:${lineAt(text, ev.index + ev[0].indexOf(ev[1]))}`, tool: ev[1], dependency: true });
    const tc = /testcontainers/i.exec(text);
    if (tc) suites.push({ kind: "testcontainers", path: `${p}:${lineAt(text, tc.index)}`, dependency: true });
    const fs = /maven-failsafe-plugin/.exec(text);
    if (fs && !suites.some((s) => s.kind === "failsafe")) suites.push({ kind: "failsafe", path: `${p}:${lineAt(text, fs.index)}` });
    for (const [kind, re] of E2E_DEPS) {
      const m = re.exec(text);
      if (m && !suites.some((s) => s.kind === kind)) suites.push({ kind, path: `${p}:${lineAt(text, m.index)}`, dependency: true });
    }
  }
  for (const p of own.top.filter((f) => /^(?:pytest\.ini|pyproject\.toml|setup\.cfg|tox\.ini)$/.test(base(f)))) {
    const text = readSafe(p) ?? "";
    const m = /^\s*markers\s*=.*(?:\n(?:[ \t]+|\s*["']).*)*/m.exec(text);
    const hit = m && /\bintegration\b/.exec(m[0]);
    if (hit) suites.push({ kind: "pytest marker", path: `${p}:${lineAt(text, m.index + hit.index)}` });
  }
  for (const s of suites) {
    const where = s.path.replace(/:\d+$/, "");
    const test = ["testcontainers", "wallaby", "selenium", "playwright-java", "e2e test class"].includes(s.kind) ? (t) => classifyTools(t).test.length > 0 || E2E_TASK.test(t)
      : s.kind === "pytest marker" ? runsIntegrationMarker
      : s.kind === "dir" ? (t) => t.includes(where) || t.includes(rel(where, app.dir)) || E2E_TASK.test(t) || E2E_RUNNERS.some((re) => re.test(t))
        : EVAL_KINDS.has(s.kind) ? (t) => EVAL_CI.test(t) || (s.kind !== "eval framework" && (t.includes(where) || t.includes(rel(where, app.dir))))
          : (t) => E2E_CI[s.kind].test(t) || E2E_TASK.test(t);
    s.ci = ciHit(sources, test);
    // A test tool in the build file says a suite may exist, not that one does.
    if (s.dependency) s.no_e2e_files = !own.e2e_files && !shared.e2e_files;
    delete s.dependency;
  }
  return { suites: suites.slice(0, 8), skills: own.skills, functions: own.functions };
}

// ── coverage floor ───────────────────────────────────────────────────────

const METRIC = /["']?(lines|branches|functions|statements)["']?\s*:\s*(-?\d+(?:\.\d+)?)/g;
// CLI flags, in any script, CI or config file: [tool, regex (metric?, value)].
const CLI_THRESHOLDS = [
  ["node:test", /--test-coverage-(lines|branches|functions)[=\s]+(\d+(?:\.\d+)?)/g],
  ["pytest-cov", /--cov-fail-under[=\s]+(\d+(?:\.\d+)?)/g],
  ["llvm-cov", /--fail-under-(lines|functions|regions)[=\s]+(\d+(?:\.\d+)?)/g],
  ["tarpaulin", /\btarpaulin\b[^\n]*?--fail-under[=\s]+(\d+(?:\.\d+)?)/g],
  ["coverlet", /[/-]p:Threshold=(\d+(?:\.\d+)?)/g],
];
const TOOL_ECO = {
  jest: "node", vitest: "node", nyc: "node", c8: "node", "node:test": "node",
  "pytest-cov": "python", "coverage.py": "python", "go-test-coverage": "go", jacoco: "jvm", kover: "jvm",
  "llvm-cov": "rust", tarpaulin: "rust", coverlet: "dotnet", simplecov: "ruby", codecov: null,
};

// The `{...}` right after the first match of `re` in text[from, to), as
// [open, close] indices, or null.
function blockAfter(text, re, from = 0, to = text.length) {
  const m = new RegExp(re.source, re.flags.replace("g", "")).exec(text.slice(from, to));
  if (!m) return null;
  const start = from + m.index + m[0].length;
  const open = text.indexOf("{", start);
  if (open === -1 || open >= to || !/^[\s(]*$/.test(text.slice(start, open))) return null;
  let depth = 0;
  for (let i = open; i < to; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth === 0) return [open, i];
  }
  return null;
}

// Coverage thresholds in one file, by file name, plus the tools whose config
// turns coverage collection on: { thresholds: [{ tool, metric, value, line }],
// collect: [tool] }. A value of 0, a negative count or `false` is no
// threshold; Codecov `target: auto` is kept as "auto". JS configs are read,
// never executed.
export function thresholdsIn(path, text) {
  const name = base(path);
  const thresholds = [];
  const collect = [];
  const add = (tool, metric, value, index) => {
    const v = value === "auto" ? "auto" : Number(value);
    if (v === "auto" || v > 0) thresholds.push({ tool, metric, value: v, line: lineAt(text, index) });
  };
  const metrics = ([s, e], tool, prefix) => {
    for (const m of text.slice(s, e).matchAll(METRIC)) add(tool, `${prefix}.${m[1]}`, m[2], s + m.index);
    const all = /["']?100["']?\s*:\s*true/.exec(text.slice(s, e));
    if (all) add(tool, `${prefix}.100`, 100, s + all.index);
  };
  const nycBlock = (range, tool) => {
    if (/["']?check-?[cC]overage["']?\s*:\s*true/.test(text.slice(...range))) metrics(range, tool, tool);
  };
  const ratio = (v) => (Number(v) <= 1 ? Math.round(Number(v) * 1000) / 10 : Number(v));

  if (/^jest\.config\.[cm]?[jt]s(?:on)?$/.test(name) || name === "package.json") {
    const blk = blockAfter(text, /["']?coverageThreshold["']?\s*:/);
    const global = blk && blockAfter(text, /["']?global["']?\s*:/, blk[0], blk[1]);
    if (global) metrics(global, "jest", "coverageThreshold.global");
    if (/["']?collectCoverage["']?\s*:\s*true/.test(text)) collect.push("jest");
  }
  if (/^(?:vitest|vite)\.config\.[cm]?[jt]s$|^vitest\.workspace\.[cm]?[jt]s$/.test(name)) {
    const cov = blockAfter(text, /\bcoverage\s*:/);
    if (cov) {
      const th = blockAfter(text, /\bthresholds\s*:/, cov[0], cov[1]);
      metrics(th ?? cov, "vitest", th ? "coverage.thresholds" : "coverage");
      if (/\benabled\s*:\s*true/.test(text.slice(...cov))) collect.push("vitest");
    }
  }
  if (/^\.nycrc(?:\.json|\.ya?ml)?$|^nyc\.config\.[cm]?js$|^\.c8rc(?:\.json)?$/.test(name)) nycBlock([0, text.length], /c8/.test(name) ? "c8" : "nyc");
  if (name === "package.json") {
    for (const tool of ["nyc", "c8"]) {
      const blk = blockAfter(text, new RegExp(`"${tool}"\\s*:`));
      if (blk) nycBlock(blk, tool);
    }
  }
  for (const m of text.matchAll(/\b(nyc|c8)\b[^\n]*?--check-coverage[^\n]*/g)) {
    for (const f of m[0].matchAll(/--(lines|branches|functions|statements)[=\s]+(\d+(?:\.\d+)?)/g)) add(m[1], f[1], f[2], m.index + f.index);
    const all = /\s--100\b/.exec(m[0]);
    if (all) add(m[1], "100", 100, m.index + all.index);
  }
  for (const [tool, re] of CLI_THRESHOLDS) {
    for (const m of text.matchAll(re)) add(tool, m[2] === undefined ? "fail-under" : m[1], m[2] ?? m[1], m.index);
  }
  // pytest `addopts` apply to every plain `pytest` run. The value can span
  // indented continuation lines (INI) or a multi-line array (TOML).
  const addopts = /^(?:pyproject\.toml|pytest\.ini|setup\.cfg|tox\.ini)$/.test(name)
    && text.match(/^\s*addopts\s*=.*(?:\r?\n(?:[ \t]+|\s*["'\]]).*)*/m);
  if (addopts && /--cov-fail-under/.test(addopts[0])) collect.push("pytest:addopts");
  if (/^(?:pyproject\.toml|\.coveragerc|setup\.cfg|tox\.ini)$/.test(name)) {
    for (const m of text.matchAll(/^\s*fail_under\s*=\s*(\d+(?:\.\d+)?)/gm)) add("coverage.py", "fail_under", m[1], m.index);
  }
  if (/^\.testcoverage\.ya?ml$/.test(name)) {
    for (const m of text.matchAll(/^\s*(file|package|total)\s*:\s*(\d+(?:\.\d+)?)/gm)) add("go-test-coverage", `threshold.${m[1]}`, m[2], m.index);
  }
  if (name === "pom.xml" && /jacoco-maven-plugin/.test(text) && /<goal>\s*check\s*<\/goal>/.test(text)) {
    collect.push("jacoco:maven");
    for (const m of text.matchAll(/<minimum>\s*([\d.]+)\s*<\/minimum>/g)) add("jacoco", "minimum", ratio(m[1]), m.index);
  }
  if (/^build\.gradle(?:\.kts)?$/.test(name)) {
    if (/jacocoTestCoverageVerification/.test(text)) {
      for (const m of text.matchAll(/\bminimum\s*=\s*[^\d\n]*([\d.]+)/g)) add("jacoco", "minimum", ratio(m[1]), m.index);
      if (/dependsOn[\s(]*["']?(?:tasks\.)?(?:named\s*\(\s*["'])?jacocoTestCoverageVerification/.test(text)) collect.push("jacoco:wired");
    }
    for (const m of text.matchAll(/\bminBound\s*\(\s*(\d+(?:\.\d+)?)/g)) add("kover", "minBound", m[1], m.index);
  }
  if (/^\.?tarpaulin\.toml$/.test(name)) {
    for (const m of text.matchAll(/^\s*fail-under\s*=\s*(\d+(?:\.\d+)?)/gm)) add("tarpaulin", "fail-under", m[1], m.index);
  }
  if (/\.csproj$|^Directory\.Build\.props$/.test(name)) {
    for (const m of text.matchAll(/<Threshold>\s*(\d+(?:\.\d+)?)/g)) add("coverlet", "Threshold", m[1], m.index);
    if (/<CollectCoverage>\s*true/i.test(text)) collect.push("coverlet");
  }
  if (/^(?:\.simplecov|spec_helper\.rb|test_helper\.rb)$/.test(name)) {
    for (const m of text.matchAll(/\bminimum_coverage\s*\(?\s*(?:line:\s*)?(\d+(?:\.\d+)?)/g)) add("simplecov", "minimum_coverage", m[1], m.index);
  }
  if (/^\.?codecov\.ya?ml$/.test(name) && /^\s*status\s*:/m.test(text)) {
    let scope = "status";
    let offset = 0;
    for (const line of text.split("\n")) {
      scope = line.match(/^\s*(project|patch)\s*:/)?.[1] ?? scope;
      const t = line.match(/^\s*target\s*:\s*["']?(auto|\d+(?:\.\d+)?)%?/);
      if (t) add("codecov", `${scope}.target`, t[1], offset);
      offset += line.length + 1;
    }
  }
  return { thresholds, collect };
}

// Whether CI text `t` runs the tool that enforces a threshold; `c` holds
// the collect flags from config files.
const ENFORCED_BY = {
  jest: (t, c) => /\bjest\b/.test(t) && (/--coverage\b/.test(t) || c.has("jest")),
  vitest: (t, c) => /\bvitest\b/.test(t) && (/--coverage\b/.test(t) || c.has("vitest")),
  nyc: (t) => /\bnyc\b/.test(t),
  c8: (t) => /\bc8\b/.test(t),
  "node:test": (t) => /--experimental-test-coverage|--test-coverage-/.test(t),
  "pytest-cov": (t, c) => /--cov\b/.test(t) || (c.has("pytest:addopts") && /\bpytest\b/.test(t)),
  "coverage.py": (t) => /\bcoverage\s+report\b|--cov\b/.test(t),
  "go-test-coverage": (t) => /go-test-coverage/.test(t),
  jacoco: (t, c) => /jacocoTestCoverageVerification|jacoco:check/.test(t)
    || (c.has("jacoco:maven") && /\bmvnw?\b[^\n]*\b(?:verify|install|deploy)\b/.test(t))
    || (c.has("jacoco:wired") && /\bgradlew?\b[^\n]*\b(?:check|build)\b/.test(t)),
  kover: (t) => /koverVerify|\bgradlew?\b[^\n]*\b(?:check|build)\b/.test(t),
  "llvm-cov": (t) => /llvm-cov/.test(t),
  tarpaulin: (t) => /tarpaulin/.test(t),
  coverlet: (t) => /\bdotnet\s+test\b/.test(t),
  simplecov: (t) => /\b(?:rspec|rake|rails\s+test|bundle\s+exec)\b/.test(t),
  codecov: (t) => /codecov/i.test(t),
};
const COLLECT_RE = /--coverage\b|--cov\b|\bcoverage\s+(?:run|report|xml|html|lcov)\b|\bc8\b|\bnyc\b|llvm-cov|tarpaulin|jacoco|kover|CollectCoverage|XPlat Code Coverage|coverlet|codecov|coveralls|--experimental-test-coverage|-coverprofile|\s-cover\b|simplecov/i;

// Thresholds for one app, lowest first: its own config files, repo-level
// ones and CI flags for its ecosystems. `ci` is where CI runs the enforcing tool.
function coverageFacts(app, ctx, buckets) {
  const sources = ciSources(app, ctx);
  const ecoOk = (tool) => TOOL_ECO[tool] == null || app.ecosystems.includes(TOOL_ECO[tool]);
  const own = (buckets.get(app.dir) ?? newBucket()).coverage;
  const shared = app.dir === "." ? [] : (buckets.get("") ?? newBucket()).coverage;
  const found = [];
  const collect = new Set();
  for (const [files, filter] of [[own, false], [shared, true]]) {
    for (const p of files) {
      const r = thresholdsIn(p, readSafe(p) ?? "");
      for (const t of r.thresholds) if (!filter || ecoOk(t.tool)) found.push({ ...t, file: p });
      r.collect.forEach((c) => collect.add(c));
    }
  }
  for (const s of ctx.ci) {
    for (const t of thresholdsIn(s.path, s.raw).thresholds) if (ecoOk(t.tool)) found.push({ ...t, file: s.path, ci: s.path });
  }
  for (const t of found) t.ci ??= ciHit(sources, (text) => ENFORCED_BY[t.tool](text, collect));
  const value = (t) => (t.value === "auto" ? Infinity : t.value);
  found.sort((a, b) => value(a) - value(b));
  return {
    thresholds: found.slice(0, 8).map(({ tool, metric, value: v, file, line, ci }) => ({ tool, metric, value: v, source: `${file}:${line}`, ci })),
    collect_configured: [...collect].filter((c) => !c.includes(":")),
    collects_in_ci: ciHit(sources, (t) => COLLECT_RE.test(t)),
  };
}

// ── hands-on run path ────────────────────────────────────────────────────

const START_TARGET = /^(?:start|dev|serve|server|run|preview|up|develop)(?:[:_-][\w-]+)?$/;
const INSTALL_RE = /^(?:npm\s+(?:ci|install|i)\b|yarn(?:\s+install)?$|pnpm\s+(?:i|install)\b|bun\s+install\b|pip3?\s+install\b|uv\s+sync\b|poetry\s+install\b|pipenv\s+install\b|pdm\s+install\b|bundle(?:\s+install)?$|go\s+mod\s+download\b|cargo\s+(?:build|fetch|install)\b|(?:\.\/)?mvnw?\s.*\b(?:install|package|compile)\b|(?:\.\/)?gradlew?\s.*\b(?:build|assemble)\b|dotnet\s+(?:restore|build)\b|composer\s+install\b|mix\s+deps\.get\b|(?:make|just|task)\s+(?:setup|install|bootstrap|deps|init)\b|docker[ -]compose\s+(?:build|pull)\b|nix\s+develop\b|deno\s+install\b|swift\s+build\b|zig\s+build\b)/;
// Framework and file run commands DOC_RUN_PATTERNS.run leaves out.
const START_RUN = /\bmanage\.py\s+runserver\b|\bartisan\s+serve\b|\b(?:bin\/)?rails\s+s(?:erver)?\b|\b(?:uvicorn|gunicorn|hypercorn)\s+\S|\bflask\s+run\b|\bfastapi\s+(?:dev|run)\b|\bstreamlit\s+run\b|\bphp\s+-S\b|\bsymfony\s+serve\b|\bmix\s+phx\.server\b|\biex\s+-S\s+mix\b|\b(?:swift|deno)\s+run\b|\bbun\s+run\s+\S+\.[cm]?[jt]s\b|\bnode\s+\S+\.[cm]?js\b/;
// `python app.py`, `node server.js`, `ruby app.rb`, `go run main.go`,
// `deno run x.ts`, `bun x.ts`, `php index.php`, with flags before the file.
// Flags before the file take no separate value, and `-m` / `-c` (a module or
// inline code, not a file) don't match: `python -m pytest tests/x.py` isn't one.
const INTERPRETER_FILE = /^(?:python3?|node|ruby|php|bun|(?:go|deno)\s+run)\s+(?:(?!-[mc](?:\s|$))-{1,2}[\w-]+(?:=\S+)?\s+)*((?:\.\/)?[\w][\w./-]*\.(?:py|[cm]?js|ts|rb|go|php))(?:\s|$)/;
// Docs naming a test account, dev login or auth bypass.
const AUTH_RE = /\b(?:test|demo|dev|sample|default|seed(?:ed)?|local)[ -](?:user|account|login|credentials?|admin)s?\b|\bdev(?:elopment)?[ -]?login\b|\b(?:auth(?:entication)?|login|sso)[ -]bypass\b|\bbypass(?:es|ing)?\s+(?:the\s+)?(?:auth|login|sso)\b|\b(?:skip|disable)[_ -]?auth\b|\bAUTH_(?:DISABLED|BYPASS)\b|\bDISABLE_AUTH\b|\blog\s*in\s+(?:as|with)\b/i;
// Docs pointing at the running app.
const VISIT_RE = /\b(?:localhost|127\.0\.0\.1|0\.0\.0\.0):\d{2,5}\b|\bcurl\s+.*https?:\/\/|\b(?:open|visit|navigate to|browse to|go to)\s+<?https?:\/\//i;

// The command a line runs: its first word, or the file name when that's a
// path to a built or installed binary (./target/release/rg, node_modules/.bin/x).
// A line with a <PLACEHOLDER> is a template, not a run.
// An absolute path (`/Users/me/venv/bin/http`) is `which` output, not a run.
const toolName = (s) => {
  const first = s.trim().split(/\s+/)[0];
  return /<[\w -]+>/.test(s) || /^(?:\/|~|[A-Za-z]:\\)/.test(first) ? null : first.replace(/^.*\//, "");
};
// Names that are someone else's tool: a project named `npm` or `make`
// running its own docs' `npm install` isn't a start.
const TOOL_NAMES = new Set(["npm", "npx", "yarn", "pnpm", "bun", "node", "deno", "python", "python3", "pip", "pip3", "uv", "poetry", "make", "just", "task", "cargo", "go", "docker", "git", "gh", "sh", "bash", "test", "build"]);

// The commands a project installs: [project.scripts], setup.py/setup.cfg
// console_scripts, package.json `bin`, Cargo [[bin]] (or the package when it
// has src/main.rs).
function cliNames(dir, ctx) {
  const names = new Set(ctx.pyScripts(dir));
  for (const f of ["setup.cfg", "setup.py"]) {
    const text = readSafe(inDir(dir, f)) ?? "";
    const at = text.indexOf("console_scripts");
    if (at !== -1) for (const m of text.slice(at, at + 2000).matchAll(/^[\s'"[]*([A-Za-z][\w.-]*)\s*=\s*[\w.]+:[\w.]+/gm)) names.add(m[1]);
  }
  const pkg = ctx.pkg(dir);
  if (typeof pkg?.bin === "string" && typeof pkg.name === "string") names.add(pkg.name.replace(/^@[^/]+\//, ""));
  else if (pkg?.bin && typeof pkg.bin === "object") for (const n of Object.keys(pkg.bin)) names.add(n);
  // A cargo-fuzz crate's bins are fuzz targets, not commands.
  const cargo = (readSafe(inDir(dir, "Cargo.toml")) ?? "").replace(/^[\s\S]*\bcargo-fuzz\s*=\s*true[\s\S]*$/, "");
  for (const m of cargo.matchAll(/^\[\[bin\]\][^[]*?^\s*name\s*=\s*"([^"]+)"/gm)) names.add(m[1]);
  const crate = cargo.match(/^\[package\][^[]*?^\s*name\s*=\s*"([^"]+)"/m)?.[1];
  if (crate && ctx.tracked.has(inDir(dir, "src/main.rs"))) names.add(crate);
  return [...names].filter((n) => !TOOL_NAMES.has(n));
}

// Lines (1-based) where a doc shows one of `names` run with its output: a
// prompted `$ name ...` line followed by output in the same block, or a shell
// block running it followed straight away by an output block.
function commandOutput(lines, names) {
  const out = [];
  const blocks = codeBlocks(lines);
  const runs = (l) => names.has(toolName(l.replace(PROMPT_RE, "").replace(/^\s*>\s+/, "")));
  blocks.forEach((b, k) => {
    for (let i = b.start; i < b.end - 2; i++) {
      if (PROMPT_RE.test(lines[i]) && runs(lines[i]) && lines[i + 1].trim() && !PROMPT_RE.test(lines[i + 1])) { out.push(i + 1); return; }
    }
    const next = blocks[k + 1];
    if (!SHELL_LANG_RE.test(b.lang ?? "") || !next || next.start - 1 - b.end > 2) return;
    if (!/^(|text|txt|console|output|plaintext)$/i.test(next.lang ?? "") || next.lines === 0) return;
    // Those languages also hold commands: a fence with prompts, or one that
    // opens with a command, is another run, not output. A version line
    // (`mytool 1.0`) opens with the tool's name too, and is output.
    const body = lines.slice(next.start, next.end - 1);
    const first = body.find((l) => l.trim())?.trim() ?? "";
    const command = (runs(first) && !/^\S+\s+v?\d/.test(first)) || START_RUN.test(first) || INTERPRETER_FILE.test(first);
    if (body.some((l) => PROMPT_RE.test(l)) || (command && !/^output$/i.test(next.lang ?? ""))) return;
    for (let i = b.start; i < b.end - 1; i++) if (runs(lines[i])) { out.push(i + 1); return; }
  });
  return out;
}

// A documented command that starts the app: a start-named target that
// resolves, a pyproject script (`uv run <script>`), or a direct run command
// (`docker compose up` needs a compose file).
function resolveStart(command, index, ctx, dir, cwd = dir) {
  const cmd = bare(command);
  const script = cmd.match(/^(?:uv|poetry|pdm|hatch|pipenv|rye)\s+run\s+([\w.-]+)/)?.[1];
  if (script && ctx.pyScripts(dir).includes(script)) return { target: `pyproject script ${script}`, resolves: true, fanout: false };
  const refs = requiredTargets(cmd);
  if (refs.length) {
    const hit = refs.find(([, n]) => n && START_TARGET.test(n));
    if (!hit) return null;
    const ok = index.get(hit[0])?.targets[hit[1]] != null;
    return { target: hit.join(" "), resolves: ok, fanout: ok && expandTarget(hit[0], hit[1], index).some((s) => FANOUT_RE.test(s)) };
  }
  // An interpreter running a repo file (`python server.py`, `go run
  // main.go`): a start command when the file exists where the docs `cd`, in
  // the app dir or at the root, inside the repo, and isn't tooling (above).
  // Files the repo doesn't have (README examples) aren't; build output such
  // as `node dist/index.js` still counts through the patterns below.
  const file = cmd.match(INTERPRETER_FILE)?.[1];
  if (file && !file.split("/").includes("..")) {
    const entry = [cwd, dir, "."].map((d) => posix.normalize(inDir(d ?? ".", file)))
      .some((p) => !p.startsWith("..") && isStartFile(p) && isFile(p));
    if (entry) return { resolves: true, fanout: false, direct: true };
  }
  if (!DOC_RUN_PATTERNS.run.test(cmd) && !START_RUN.test(cmd)) return null;
  const compose = (d) => (ctx.topOf(d) ?? []).some((p) => /^(?:docker-)?compose(?:\.[\w-]+)?\.ya?ml$/.test(base(p)));
  return { resolves: !/docker[ -]compose\s+up/.test(cmd) || compose(dir) || compose("."), fanout: false, direct: true };
}

// `everyStart` collects all of an app's start commands; start_commands keeps three.
function runFacts(app, ctx, buckets, everyStart = []) {
  const local = buckets.get(app.dir) ?? newBucket();
  const start = [];
  const install = [];
  for (const c of ctx.commands) {
    if (c.dir !== app.dir && c.dir !== ".") continue;
    if (INSTALL_RE.test(bare(c.command))) install.push(`${c.file}:${c.line}`);
    // Running an installed command by name starts the app that declares it.
    const tool = ctx.cli.get(toolName(bare(c.command)));
    if (tool != null) {
      if (tool === app.dir) start.push({ file: c.file, line: c.line, command: c.command, resolves: true });
      continue;
    }
    const r = c.dir === app.dir
      ? resolveStart(c.command, ctx.index(app.dir), ctx, app.dir, c.cwd)
      : viaRoot(app, c, ctx, (cmd, idx) => resolveStart(cmd, idx, ctx, ".", c.cwd));
    if (r) start.push({ file: c.file, line: c.line, command: c.command, resolves: r.resolves });
  }
  start.sort((a, b) => b.resolves - a.resolves);
  everyStart.push(...start);
  const auth = [];
  const visit = [];
  const output = [];
  // A command-line tool: it installs commands and declares no server.
  const names = ctx.cliNames(app.dir);
  const cli = names.length > 0 && !ctx.servers().has(app.dir);
  for (const file of ctx.docs.filter((d) => [app.dir, "."].includes(ctx.owner(d) ?? "."))) {
    const lines = (readSafe(file) ?? "").split(/\r?\n/);
    lines.forEach((l, i) => {
      if (auth.length < 3 && AUTH_RE.test(l)) auth.push(`${file}:${i + 1}`);
      if (visit.length < 3 && VISIT_RE.test(l)) visit.push(`${file}:${i + 1}`);
    });
    if (cli) for (const n of commandOutput(lines, new Set(names))) if (output.length < 3) output.push(`${file}:${n}`);
  }
  const seedTargets = [...ctx.index(app.dir)].flatMap(([r, e]) => Object.keys(e.targets).filter((n) => /seed/i.test(n)).map((n) => `${r} ${n}`));
  const entry = [...local.entry];
  const pkg = ctx.pkg(app.dir);
  if (pkg?.bin) entry.push(`${inDir(app.dir, "package.json")} bin`);
  for (const n of ["start", "dev", "serve"]) if (typeof pkg?.scripts?.[n] === "string") entry.push(`npm script ${n}`);
  if (ctx.pyScripts(app.dir).length) entry.push(`${inDir(app.dir, "pyproject.toml")} scripts`);
  // Commands declared elsewhere (Cargo [[bin]], setup.cfg console_scripts).
  if (!entry.length && names.length) entry.push(`commands ${names.slice(0, 3).join(", ")}`);
  return {
    entry_points: entry.slice(0, LIMIT.samples),
    start_commands: start.slice(0, 3),
    install_commands: install.slice(0, 3),
    auth_docs: auth,
    visit_docs: visit,
    cli,
    output_docs: output,
    seed_data: [...seedTargets, ...local.seeds].slice(0, LIMIT.samples),
  };
}

// ── .NET test projects ───────────────────────────────────────────────────────

// Project roots (not the repo root) whose only ecosystem is .NET and whose
// every project file is a test project (`Foo.Tests`, IsTestProject, a test
// framework reference): dir -> { names, refs }. They aren't apps, wherever
// they sit; NON_APP_DIR only catches the ones under a `tests/` folder.
function dotnetTestDirs(projects) {
  const out = new Map();
  for (const p of projects) {
    if (p.dir === "." || p.ecosystems.length !== 1 || p.ecosystems[0] !== "dotnet") continue;
    const files = (p.markers ?? []).filter((m) => DOTNET_PROJECT_RE.test(m));
    const read = files.map(dotnetTestProject);
    if (files.length && read.every(Boolean)) out.set(p.dir, { names: files.map(dotnetProjectName), refs: read.flatMap((r) => r.refs) });
  }
  return out;
}

// Test project dir -> the app it tests: of the apps it references, the one
// its name points at (`Acme.Api.Tests` -> `Acme.Api`), else the first; with no
// app referenced, the app its name points at. One that tests no app keeps its
// files outside every app, like a root `tests/` folder, and so does one in
// an examples, samples, demos, docs or hidden tree.
function testedApps(tests, appDirs, projects) {
  const appOf = ownerFn(appDirs);
  const nameToApp = new Map();
  for (const p of projects) {
    if (!appDirs.includes(p.dir)) continue;
    for (const m of p.markers ?? []) if (DOTNET_PROJECT_RE.test(m)) nameToApp.set(dotnetProjectName(m).toLowerCase(), p.dir);
  }
  const alias = new Map();
  for (const [dir, t] of tests) {
    if (NOT_SHIPPED_DIR.test(dir)) continue;
    const named = t.names.map((n) => nameToApp.get(n.replace(TEST_PROJECT_SUFFIX_RE, "").toLowerCase())).filter((d) => d != null);
    const refd = [...new Set(t.refs.map((r) => appOf(r)).filter((d) => d != null))];
    const app = refd.find((d) => named.includes(d)) ?? refd[0] ?? named[0];
    if (app != null && app !== appOf(dir, true)) alias.set(dir, app);
  }
  return alias;
}

// ── entry point ──────────────────────────────────────────────────────────────

// `everyStart`, when given, receives every app's documented start commands.
export function buildTightLoops(facts, everyStart = []) {
  const stats = sourceStats();
  const projects = facts.inventory?.projects?.list ?? [];
  const tests = dotnetTestDirs(projects);
  const candidates = projects
    .filter((p) => p.dir === "." || (!NON_APP_DIR.test(p.dir) && !tests.has(p.dir)))
    .map((p) => ({ dir: p.dir, ecosystems: p.ecosystems }));
  if (!candidates.length) candidates.push({ dir: ".", ecosystems: (facts.inventory?.ecosystems?.detected ?? []).map((e) => e.name) });

  // Source lines go to the deepest candidate; candidates with none of their
  // own (workspace roots, config-only packages) are dropped.
  const byLines = new Map(candidates.map((a) => [a.dir, 0]));
  const firstOwner = ownerFn(candidates.map((a) => a.dir));
  for (const f of stats.files) {
    const o = firstOwner(f.path);
    if (o != null) byLines.set(o, byLines.get(o) + f.lines);
  }
  const withCode = candidates.filter((a) => byLines.get(a.dir) > 0);
  const kept = (withCode.length ? withCode : candidates.slice(0, 1)).slice(0, LIMIT.apps);
  const owner = ownerFn(kept.map((a) => a.dir), testedApps(tests, kept.map((a) => a.dir), projects));

  const pkgCache = new Map();
  const pkg = (dir) => {
    if (!pkgCache.has(dir)) {
      let v = null;
      try { v = JSON.parse(readSafe(inDir(dir, "package.json")) ?? "null"); } catch { /* ignore */ }
      pkgCache.set(dir, v && typeof v === "object" ? v : null);
    }
    return pkgCache.get(dir);
  };
  const apps = kept.map((a) => ({ ...a, name: typeof pkg(a.dir)?.name === "string" ? pkg(a.dir).name : null }));
  const indexCache = new Map();
  const buckets = scanTree(owner);
  const rootTop = trackedFiles().filter((p) => !p.includes("/"));
  const ci = ciFiles(facts);
  const ctx = {
    owner,
    names: new Map(apps.filter((a) => a.name).map((a) => [a.name, a.dir])),
    rootIsApp: apps.some((a) => a.dir === "."),
    index: (dir) => {
      if (!indexCache.has(dir)) indexCache.set(dir, runnersIn(facts.inventory?.task_runners, dir));
      return indexCache.get(dir);
    },
    // [project.scripts] / [tool.poetry.scripts] names declared in `dir`.
    pyScripts: (dir) => (facts.inventory?.task_runners ?? [])
      .filter((r) => r.runner === "pyproject-scripts" && dirOf(r.file) === dir).flatMap((r) => Object.keys(r.targets)),
    // Task-runner files in `dir`, for citing a recipe line.
    runnerFiles: (dir) => (facts.inventory?.task_runners ?? [])
      .filter((r) => r.runner !== "pyproject-scripts" && dirOf(r.file.replace(/(^|\/)\.cargo\//, "$1")) === dir).map((r) => r.file),
    pkg,
    rootTop,
    tracked: new Set(trackedFiles()),
    topOf: (dir) => (dir === "." ? rootTop : buckets.get(dir)?.top),
    ci,
    ciText: ci.map((s) => s.text).join("\n"),
    ciSourceCache: new Map(),
    preCommitTypecheck: facts.guardrails?.pre_commit?.tools?.typecheck ?? [],
  };
  ctx.cliNames = (dir) => cliNames(dir, ctx);
  // A documented `mytool …` run is checked against the app that installs
  // `mytool`; when two apps declare one name, the first is kept.
  ctx.cli = new Map();
  for (const a of apps) for (const n of ctx.cliNames(a.dir)) if (!ctx.cli.has(n)) ctx.cli.set(n, a.dir);
  let servers = null;
  ctx.servers = () => (servers ??= new Set(detectServerFrameworks(facts).filter((p) => p.frameworks.length).map((p) => p.dir)));
  ctx.docs = docFiles(facts, apps.map((a) => a.dir));
  ctx.commands = docCommands(ctx.docs, ctx);

  // Per-app source lines by language, and line markers.
  const local = new Map(apps.map((a) => [a.dir, { lines: {}, hits: [] }]));
  for (const f of stats.files) {
    const l = local.get(owner(f.path));
    if (l) l.lines[f.lang] = (l.lines[f.lang] ?? 0) + f.lines;
  }
  for (const h of stats.hits) local.get(owner(h.path))?.hits.push(h);

  return {
    apps: apps.map((app) => {
      const b = buckets.get(app.dir) ?? newBucket();
      const l = { ...local.get(app.dir), top: app.dir === "." ? rootTop : b.top, tests: b.tests, sorbet: b.sorbet };
      const cmds = testCommands(app, ctx);
      return {
        dir: app.dir,
        ecosystems: app.ecosystems,
        source_lines: Object.values(l.lines).reduce((a, n) => a + n, 0),
        types: typeFacts(app, ctx, l),
        tests: testFacts(app, ctx, l, cmds),
        headless: headlessFacts(app.dir, headlessInput(app, ctx, cmds), { owner, manifests: b.manifests, ci, runner: runnerOf }),
        e2e: e2eFacts(app, ctx, buckets),
        coverage: coverageFacts(app, ctx, buckets),
        run: runFacts(app, ctx, buckets, everyStart),
      };
    }),
    apps_total: candidates.length,
    apps_without_source: candidates.filter((a) => !withCode.includes(a)).map((a) => a.dir).slice(0, 10),
    truncated: withCode.length > LIMIT.apps,
    ci_files: ci.map((s) => s.path),
    docs_scanned: ctx.docs.length,
  };
}

// Check test-overlap (Momentum): repo-wide, since one way to find overlapping
// tests serves every app. It reads targets, CI steps and dev docs the way the
// Tight Loops facts do, so it is built here and kept under
// `momentum.test_overlap` (lib/momentum.mjs). The docs are the briefing, the
// dev guides and the READMEs of the root and of each project root that isn't
// an example, docs or test tree. Rust and Zig files with inline test blocks
// count as test files.
export function buildTestOverlap(facts) {
  const runners = facts.inventory?.task_runners ?? [];
  const dirs = (facts.inventory?.projects?.list ?? []).map((p) => p.dir).filter((d) => d !== "." && !NON_APP_DIR.test(d));
  const indexCache = new Map();
  const index = (dir) => {
    if (!indexCache.has(dir)) indexCache.set(dir, runnersIn(runners, dir));
    return indexCache.get(dir);
  };
  return testOverlapFacts({
    runners,
    expand: (runner, name, file) => expandTarget(runner, name, index(dirOf(file.replace(/(^|\/)\.cargo\//, "$1")))),
    run: (runner, name) => `${RUN_TARGET[runner] ?? runner} ${name}`,
    ci: ciFiles(facts),
    docs: docFiles(facts, dirs.slice(0, LIMIT.apps)),
    inlineTests: sourceStats().hits.filter((h) => h.kind === "inline_test").map((h) => h.path),
  });
}
