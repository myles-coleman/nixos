import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { currentContext } from "../runtime/context.mjs";
import {
  parseRemoteUses,
  REMOTE_LIMITS,
  sameRepoWorkflow,
} from "./remote-workflows.mjs";

// inventory.mjs imports this module, so the task-runner lookup is loaded on
// first use, after both modules have finished evaluating. The index itself
// lives on the run context, not on either module.
const require = createRequire(import.meta.url);
function taskRunners() {
  const c = currentContext();
  if (!c.runners) {
    const inv = require("./inventory.mjs");
    c.runners = {
      detectProjects: inv.detectProjects,
      detectTaskRunners: inv.detectTaskRunners,
      taskRunnersIn: inv.taskRunnersIn,
    };
  }
  return c.runners;
}

// ── path normalization ───────────────────────────────────────────────────────

// Emit all paths with forward slashes regardless of host OS.
export const toPosix = (p) => (sep === "/" ? p : p.split(sep).join("/"));
// A repo path as a git pathspec that matches only that path: no glob
// characters or `:(magic)` from the file name.
export const literal = (p) => `:(literal)${p}`;

// ── git ──────────────────────────────────────────────────────────────────────

// Returns { status: "ok", root } | { status: "no-git" } | { status: "not-a-repo", detail }.
// Distinguishes "git binary missing" from "ran but not inside a repo".
export function detectGit() {
  try {
    const root = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    return { status: "ok", root: toPosix(root) };
  } catch (err) {
    // ENOENT (binary missing) surfaces as err.code on spawn failure.
    if (
      err &&
      (err.code === "ENOENT" || /not found|ENOENT/i.test(err.message ?? ""))
    ) {
      return { status: "no-git" };
    }
    const stderr = (err && err.stderr ? err.stderr.toString() : "").trim();
    return {
      status: "not-a-repo",
      detail: stderr || (err?.message ?? "unknown error"),
    };
  }
}

// Parse `git remote get-url origin` into { host, owner, repo }. Used to
// recognise absolute URLs that point back into this repo so we can treat
// them as same-repo references (Partial under check long-form-doc-references — they resolve to a
// file but bypass `@<path>` progressive disclosure).
export function getRepoIdentity() {
  try {
    const remote = execFileSync("git", ["remote", "get-url", "origin"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return parseRemoteUrl(remote);
  } catch {
    /* ignore */
  }
  return null;
}

// Full 40-char SHA of HEAD in the current working directory's git repo, or null.
export function getHeadCommit() {
  try {
    const sha = execFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return sha || null;
  } catch {
    return null;
  }
}

// Full 40-char SHA of the git tree that contains `scriptPath` (typically
// audit.mjs via import.meta.url), or null if that path is not inside a git repo.
// Uses cwd so the caller's cwd (the audited repo) is left alone.
export function getEngineCommit(scriptPath) {
  if (!scriptPath) return null;
  try {
    const dir = resolve(scriptPath, "..");
    const sha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return sha || null;
  } catch {
    return null;
  }
}

// Split a git remote URL (HTTPS, ssh://, or scp-style `user@host:path`) into
// { host, owner, repo } where `host` is the web host. `owner` is everything
// before the repo name, so GitLab subgroups come back as `group/sub`.
// Azure DevOps adds `project`: `owner` is the organization. Credentials and
// ports are dropped. Returns null when the URL can't be parsed.
export function parseRemoteUrl(remote) {
  if (!remote) return null;
  let host;
  let path;
  const url = remote.match(
    /^[a-z][\w+.-]*:\/\/(?:[^@/]*@)?([^/:]+)(?::\d+)?\/(.*)$/i,
  );
  const scp = !url && remote.match(/^(?:[^@/]+@)?([^/:]+):(?!\/)(.*)$/);
  if (url) [, host, path] = url;
  else if (scp) [, host, path] = scp;
  else return null;
  host = host.toLowerCase();
  const decode = (p) => {
    try {
      return decodeURIComponent(p);
    } catch {
      return p;
    }
  };
  const parts = path
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .split("/")
    .filter(Boolean)
    .map(decode);

  // Azure DevOps: dev.azure.com/<org>/<project>/_git/<repo>,
  // <org>.visualstudio.com/[DefaultCollection/]<project>/_git/<repo>,
  // ssh.dev.azure.com:v3/<org>/<project>/<repo>, vs-ssh.visualstudio.com:v3/...
  if (host === "ssh.dev.azure.com" || host === "vs-ssh.visualstudio.com") {
    if (parts.length !== 4 || parts[0] !== "v3") return null;
    const [, org, project, repo] = parts;
    const web =
      host === "ssh.dev.azure.com"
        ? "dev.azure.com"
        : `${org.toLowerCase()}.visualstudio.com`;
    return { host: web, owner: org, project, repo };
  }
  const gitIdx = parts.indexOf("_git");
  if (host === "dev.azure.com" || host.endsWith(".visualstudio.com")) {
    if (gitIdx < 1 || gitIdx !== parts.length - 2) return null;
    const repo = parts[gitIdx + 1];
    if (host === "dev.azure.com") {
      if (gitIdx !== 2) return null;
      return { host, owner: parts[0], project: parts[1], repo };
    }
    const org = host.slice(0, -".visualstudio.com".length);
    return { host, owner: org, project: parts[gitIdx - 1], repo };
  }

  // GitHub, GitLab (nested groups), Bitbucket Cloud, and self-hosted
  // equivalents. Bitbucket Server HTTPS remotes carry an `scm/` prefix.
  if (parts[0] === "scm" && parts.length === 3) parts.shift();
  if (host === "ssh.github.com") host = "github.com";
  if (parts.length < 2) return null;
  return {
    host,
    owner: parts.slice(0, -1).join("/"),
    repo: parts[parts.length - 1],
  };
}

// ARM's own outputs: the audit (JSON, HTML, the old Markdown form, the
// script-only report) and the remediation list. They quote the checks' own
// words ("sandbox", "egress allowlist"), so no detector reads them as docs.
export const ARM_OUTPUT_RE =
  /^docs\/ai-native-(?:audit[^/]*\.(?:json|html|md)|remediation\.md)$/i;
export const isArmOutput = (p) => ARM_OUTPUT_RE.test(p);

// The audit's own working folder at the repo root (audit.mjs --save): the
// facts and the agent's changes and effort files, ignored by its own
// `.gitignore`. It holds ARM's scratch, not the repo's content, so neither
// trackedFiles() nor a listing of the repo root shows it.
export const WORK_DIR = ".ai-readiness";

// All tracked paths (posix, repo-relative), from a single `git ls-files -z`
// call cached for the run. Every repo-wide scan reuses this instead of walking
// the tree, which keeps 150k-file repos fast. Empty array if git fails.
// Paths passed to ignoreTrackedPaths() (the audit's own config file) are left
// out, so committing that file can't change any detector's result.
export function ignoreTrackedPaths(paths) {
  const c = currentContext();
  for (const p of paths) c.ignoredTracked.add(p);
  c.trackedCache = undefined;
  // Snapshots of trackedFiles() from this context. A later ignore would
  // otherwise keep the list from before the path was dropped.
  c.invTrackedSet = undefined;
  c.invScan = undefined;
  c.ciTrackedSet = undefined;
  c.agentsTrackedSet = undefined;
}
// Settings only speak for the team when committed: an untracked or
// gitignored file is someone's own, and a fresh clone doesn't have it.
export const isTracked = (p) => trackedFiles().includes(p);

export function trackedFiles() {
  const c = currentContext();
  if (c.trackedCache) return c.trackedCache;
  try {
    const out = execFileSync("git", ["ls-files", "-z"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 1024 * 1024 * 1024,
    });
    c.trackedCache = out
      .split("\0")
      .filter(Boolean)
      .map(toPosix)
      .filter((p) => !c.ignoredTracked.has(p) && !p.startsWith(`${WORK_DIR}/`));
  } catch {
    c.trackedCache = [];
  }
  return c.trackedCache;
}

// ── fs helpers ───────────────────────────────────────────────────────────────

export function lineCount(rel) {
  if (!insideRepo(rel)) return null;
  try {
    const buf = readFileSync(rel, "utf8");
    if (buf.length === 0) return 0;
    return buf.split(/\r?\n/).length - (buf.endsWith("\n") ? 1 : 0);
  } catch {
    return null;
  }
}

// Whether a repo path (relative to the repo root, the working directory)
// resolves inside the repo once symlinks are followed. The audited repo is
// untrusted, and a tracked symlink can point anywhere on the host (such as
// ~/.aws/credentials), whose text would then reach the report or a prompt.
// Links that stay inside the repo (CLAUDE.md -> AGENTS.md) are fine.
export function insideRepo(rel) {
  try {
    const cwd = process.cwd();
    const realRoot = currentContext().realRoot;
    if (!realRoot.has(cwd)) realRoot.set(cwd, realpathSync(cwd));
    const real = relative(realRoot.get(cwd), realpathSync(rel));
    return real.split(/[\\/]/)[0] !== ".." && !isAbsolute(real);
  } catch {
    return false;
  }
}

// A repo file's text, or null when it can't be read or resolves outside the
// repo. A leading UTF-8 BOM (Windows editors, PowerShell 5 `Out-File utf8`)
// is dropped, so every reader sees the same text with or without one.
export function readSafe(rel) {
  if (!insideRepo(rel)) return null;
  try {
    return readFileSync(rel, "utf8").replace(/^\uFEFF/, "");
  } catch {
    return null;
  }
}

export function isFile(rel) {
  try {
    return statSync(rel).isFile();
  } catch {
    return false;
  }
}

export function isDir(rel) {
  try {
    return statSync(rel).isDirectory();
  } catch {
    return false;
  }
}

// A repo folder's entries, as readdirSync gives them (and it throws the same
// way), or [] when the folder resolves outside the repo: a tracked symlink to
// a host folder must not put its names into the facts. The repo root's
// listing leaves out the audit's own WORK_DIR.
export function listDir(rel, opts) {
  if (!insideRepo(rel)) return [];
  const entries = readdirSync(rel, opts);
  if (resolve(rel) !== resolve(".")) return entries;
  return entries.filter(
    (e) => (typeof e === "string" ? e : e.name) !== WORK_DIR,
  );
}

// Walk a directory, yielding posix-normalized relative paths.
export function walk(rel, maxDepth, depth = 0, out = []) {
  if (depth > maxDepth) return out;
  let entries;
  try {
    entries = listDir(rel, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name.startsWith(".") && e.name !== ".github") continue;
    if (e.name === "node_modules" || e.name === "vendor") continue;
    const child = join(rel, e.name);
    if (e.isDirectory()) walk(child, maxDepth, depth + 1, out);
    else if (e.isFile()) out.push(toPosix(child));
  }
  return out;
}

// Find a file in `dir` whose name matches `expected` case-insensitively.
// Returns { name, exact_match } or null. `name` is the on-disk casing.
export function findByName(dir, expected) {
  try {
    const lower = expected.toLowerCase();
    const match = listDir(dir).find((n) => n.toLowerCase() === lower);
    return match ? { name: match, exact_match: match === expected } : null;
  } catch {
    return null;
  }
}

export function findByRegex(dir, re) {
  try {
    return listDir(dir).find((n) => re.test(n)) || null;
  } catch {
    return null;
  }
}

// Root package.json, parsed once. Best-effort: null on missing / malformed JSON.
export function loadPackageJson() {
  const c = currentContext();
  if (c.pkgJsonCache !== undefined) return c.pkgJsonCache;
  if (!isFile("package.json")) {
    c.pkgJsonCache = null;
    return null;
  }
  try {
    c.pkgJsonCache = JSON.parse(readSafe("package.json") ?? "{}");
  } catch {
    c.pkgJsonCache = null;
  }
  return c.pkgJsonCache;
}

// Expand task-runner references against the repo-root task runners found by
// inventory.mjs, so pre-commit / CI configs that delegate to a runner still
// classify correctly. Recognised forms:
//   npm|yarn|pnpm|bun [run] X, make X, just X, task X, mise run X, poe X,
//   tox -e X, cargo <alias>, composer [run] X, deno task X, hatch run X.
// Each resolved recipe body (plus declared prerequisites) is appended with
// every line prefixed `# expanded <label>: ` (the classifiers skip other
// comment lines), and bodies are expanded again up to 3 levels deep. `lint-staged` config in
// package.json is appended whenever the text invokes it. Names are only
// expanded when a matching target exists, so prose like "make sure" is inert
// unless the repo really has a `sure` target.
const RUNNER_ARGS = "((?:[ \\t]+[^\\s;&|)`\"']+)+)";
const TASK_REF_PATTERNS = [
  [
    "npm",
    /\b(npm|yarn|pnpm|bun)(\s+run(?:-script)?)?\s+([a-zA-Z][\w:.-]*)/g,
    "pm",
  ],
  [
    "make",
    new RegExp(
      `(?:(?<![\\w./-])g?make|\\$\\(MAKE\\)|\\$\\{MAKE\\})${RUNNER_ARGS}`,
      "g",
    ),
    "multi",
  ],
  ["just", new RegExp(`(?<![\\w./-])just${RUNNER_ARGS}`, "g"), "multi"],
  ["task", new RegExp(`(?<![\\w./-])(?:go-)?task${RUNNER_ARGS}`, "g"), "multi"],
  [
    "mise",
    new RegExp(`(?<![\\w./-])mise[ \\t]+(?:run|r)${RUNNER_ARGS}`, "g"),
    "multi",
  ],
  ["poe", new RegExp(`(?<![\\w./-])poe${RUNNER_ARGS}`, "g"), "first"],
  ["tox", /(?<![\w./-])tox\b([^\n;&|]*)/g, "tox"],
  ["cargo", /(?<![\w./-])cargo[ \t]+([\w-]+)/g, "single"],
  [
    "composer",
    /(?<![\w./-])composer(?:[ \t]+(?:run-script|run))?[ \t]+([\w:.-]+)/g,
    "single",
  ],
  ["deno", /(?<![\w./-])deno[ \t]+task[ \t]+([\w:.-]+)/g, "single"],
  ["hatch", /(?<![\w./-])hatch[ \t]+run[ \t]+([\w:.-]+)/g, "single"],
];

// Package-manager commands that run a package.json script without `run`
// (or npm's long form, `run-script`). npm runs only its lifecycle shortcuts;
// yarn, pnpm and bun run any name that isn't one of their own commands
// (common ones listed; `bun test` and `bun build` are bun's own test runner
// and bundler).
const NPM_SCRIPT_CMDS = {
  test: "test",
  t: "test",
  tst: "test",
  start: "start",
  stop: "stop",
  restart: "restart",
  // Install, then run the test script.
  cit: "test",
  "install-ci-test": "test",
  it: "test",
  "install-test": "test",
};
const PM_BUILTINS = {
  yarn: new Set([
    "add",
    "audit",
    "bin",
    "cache",
    "config",
    "create",
    "dlx",
    "exec",
    "global",
    "info",
    "init",
    "install",
    "link",
    "outdated",
    "pack",
    "publish",
    "remove",
    "unlink",
    "up",
    "upgrade",
    "version",
    "why",
    "workspace",
    "workspaces",
  ]),
  pnpm: new Set([
    "add",
    "audit",
    "ci",
    "create",
    "deploy",
    "dlx",
    "exec",
    "i",
    "init",
    "install",
    "link",
    "list",
    "ls",
    "outdated",
    "pack",
    "publish",
    "rebuild",
    "remove",
    "rm",
    "store",
    "unlink",
    "up",
    "update",
    "why",
  ]),
  bun: new Set([
    "add",
    "audit",
    "build",
    "ci",
    "create",
    "exec",
    "i",
    "init",
    "install",
    "link",
    "outdated",
    "pack",
    "pm",
    "publish",
    "remove",
    "rm",
    "test",
    "unlink",
    "update",
    "upgrade",
    "x",
  ]),
};

// The package.json script a package-manager command runs, or null.
function pmScript(tool, run, name) {
  if (run) return name;
  if (tool === "npm") return NPM_SCRIPT_CMDS[name] ?? null;
  return PM_BUILTINS[tool].has(name) ? null : name;
}

// Target names from the argument list of a multi-target runner. Flags and
// VAR=value pairs are skipped; `-C dir` / `-f file` point at a different
// file, so those invocations resolve to nothing.
function runnerTargets(args, mode) {
  const out = [];
  for (const tok of args.trim().split(/\s+/)) {
    if (tok.startsWith("-")) {
      if (
        /^-(C|f)$|^--(directory|file|makefile|justfile|taskfile|dir)\b/.test(
          tok,
        )
      )
        return [];
      continue;
    }
    if (tok.includes("=")) continue;
    if (!/^[\w][\w:./-]*$/.test(tok)) break;
    out.push(tok);
    if (mode === "first") break;
  }
  return out;
}

function findTaskRefs(text) {
  const refs = [];
  for (const [runner, re, mode] of TASK_REF_PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (mode === "single") refs.push([runner, m[1]]);
      else if (mode === "pm") {
        const name = pmScript(m[1], m[2], m[3]);
        if (name) refs.push([runner, name]);
      } else if (mode === "tox") {
        const envs = m[1].match(/(?:^|\s)-e[ \t=]*([\w,.-]+)/);
        if (envs) for (const e of envs[1].split(",")) refs.push([runner, e]);
        else refs.push([runner, "testenv"]);
      } else for (const t of runnerTargets(m[1], mode)) refs.push([runner, t]);
    }
  }
  return refs;
}

// runner -> { targets, deps } merged across a directory's task runner files.
// The root also takes .cargo/ aliases. nx `project.json` targets (their
// `options.command`, else the executor name) are indexed as runner `nx`.
function taskIndex(dir = ".") {
  const cached = currentContext().taskIndex;
  if (cached.has(dir)) return cached.get(dir);
  const index = new Map();
  const lookup = taskRunners();
  const runners =
    dir === "."
      ? lookup
          .detectTaskRunners()
          .filter((r) => !r.file.includes("/") || r.file.startsWith(".cargo/"))
      : lookup.taskRunnersIn(dir);
  for (const r of runners) {
    const key = r.runner === "pyproject-scripts" ? null : r.runner;
    if (!key) continue;
    const entry = index.get(key) ?? { targets: {}, deps: {} };
    Object.assign(entry.targets, r.targets);
    Object.assign(entry.deps, r.deps ?? {});
    index.set(key, entry);
  }
  const projectJson = dir === "." ? "project.json" : `${dir}/project.json`;
  if (isFile(projectJson)) {
    try {
      const targets = JSON.parse(readSafe(projectJson) ?? "{}").targets ?? {};
      const nx = Object.fromEntries(
        Object.entries(targets)
          .map(([t, v]) => [
            t,
            String(v?.options?.command ?? v?.executor ?? ""),
          ])
          .filter(([, c]) => c),
      );
      if (Object.keys(nx).length) index.set("nx", { targets: nx, deps: {} });
    } catch {
      /* ignore */
    }
  }
  cached.set(dir, index);
  return index;
}

// A directory named relative to `base`, or null when it leaves the repo,
// uses a variable or home path, or isn't a directory.
function subDir(base, d) {
  if (/[$~`]/.test(d) || d.startsWith("/")) return null;
  const p = posix.normalize(posix.join(base, d.replace(/^["']|["']$/g, "")));
  if (p === ".." || p.startsWith("../")) return null;
  return p === "." || isDir(p) ? p : null;
}

// Commands that run in another directory: `cd|pushd <dir> && …` (or `;`),
// `npm --prefix <dir>`, `yarn --cwd <dir>`, `pnpm -C|--dir <dir>`, and
// `make -C|--directory <dir>`. [regex, dir group, rewrite of the command].
const DIR_SWITCHES = [
  [
    /(?<![\w-])(?:cd|pushd)[ \t]+([^\s;&|]+)[ \t]*(?:&&|;)[ \t]*([^\n]*)/g,
    (m) => [m[1], m[2]],
  ],
  [
    /\b(npm|yarn|pnpm|bun)[ \t]+(?:--prefix|--cwd|--dir|-C)(?:=|[ \t]+)([^\s;&|]+)([^\n;&|]*)/g,
    (m) => [m[2], `${m[1]}${m[3]}`],
  ],
  [
    /(?<![\w./-])g?make[ \t]+(?:-C[ \t]*|--directory(?:=|[ \t]+))([^\s;&|]+)([^\n;&|]*)/g,
    (m) => [m[1], `make${m[2]}`],
  ],
];

// nx and turbo fan a target out to the workspace's packages.
const NX_MANY_RE = /(?<![\w./-])nx[ \t]+(?:run-many|affected)\b([^\n;&|]*)/g;
const NX_RUN_RE = /(?<![\w./-])nx[ \t]+run[ \t]+([\w@./-]+):([\w-]+)/g;
const TURBO_RE = /(?<![\w./-])turbo[ \t]+([^\n;&|]*)/g;
// turbo flags that take a value as the next token (`--filter web`); `--flag=value` is one token.
const TURBO_VALUE_FLAGS = new Set([
  "--filter",
  "-F",
  "--concurrency",
  "--cache-dir",
  "--log-order",
  "--output-logs",
  "--graph",
  "--env-mode",
  "--cache",
  "--ui",
  "--cwd",
]);
const TURBO_BUILTINS = new Set([
  "prune",
  "login",
  "logout",
  "link",
  "unlink",
  "gen",
  "generate",
  "daemon",
  "ls",
  "query",
  "info",
  "watch",
  "telemetry",
  "scan",
  "bin",
  "boundaries",
  "devtools",
  "docs",
]);
// Packages read per fan-out: enough for the tools in use, without reading
// every package of a large monorepo.
const FANOUT_PACKAGES = 20;

// nx and turbo run JS packages, so only dirs with a package.json or project.json
// count, declared workspace members first. Other ecosystems' roots (Go modules,
// Python packages) would otherwise fill the slots in a polyglot monorepo.
function workspaceDirs() {
  const projects = taskRunners().detectProjects();
  const c = currentContext();
  if (c.fanout?.projects === projects) return c.fanout.dirs;
  const members = new Set(
    projects.list.filter((p) => p.workspace_member).map((p) => p.dir),
  );
  const js = projects.all_dirs.filter(
    (d) =>
      d !== "." && (isFile(`${d}/package.json`) || isFile(`${d}/project.json`)),
  );
  const dirs = [
    ...js.filter((d) => members.has(d)),
    ...js.filter((d) => !members.has(d)),
  ].slice(0, FANOUT_PACKAGES);
  c.fanout = { projects, dirs };
  return dirs;
}
function nxTargets(args) {
  const m = args.match(/(?:^|\s)(?:-t|--targets?)(?:=|\s+)([\w:,-]+)/);
  return m ? m[1].split(",").filter(Boolean) : [];
}
// Tasks in `turbo [flags] [run] <task…> [flags]`. Flags and their values are
// skipped wherever they appear; `--` ends turbo's own arguments.
function turboTasks(args) {
  const out = [];
  let run = false;
  const toks = args.trim().split(/\s+/);
  for (let i = 0; i < toks.length; i++) {
    const tok = toks[i];
    if (!tok) continue;
    if (tok === "--") break;
    if (tok.startsWith("-")) {
      if (TURBO_VALUE_FLAGS.has(tok)) i++;
      continue;
    }
    if (!run && !out.length && tok === "run") {
      run = true;
      continue;
    }
    if (!run && !out.length && TURBO_BUILTINS.has(tok)) return [];
    if (/^[\w:#-]+$/.test(tok)) out.push(tok.split("#").pop());
  }
  return out;
}
function projectDir(name) {
  return (
    workspaceDirs().find((d) => {
      if (posix.basename(d) === name) return true;
      for (const f of ["package.json", "project.json"]) {
        try {
          if (JSON.parse(readSafe(`${d}/${f}`) ?? "{}").name === name)
            return true;
        } catch {
          /* ignore */
        }
      }
      return false;
    }) ?? null
  );
}

// [runner, name, dir] references in `text`, which runs in `dir`.
function dirTaskRefs(text, dir) {
  const refs = [];
  let rest = text;
  for (const [re, parts] of DIR_SWITCHES) {
    rest = rest.replace(re, (...args) => {
      const [sub, cmd] = parts(args);
      // A variable or absolute dir (`cd "$GITHUB_WORKSPACE"`) is usually the
      // repo root: leave the command to resolve where it is, as before.
      if (/[$~`]/.test(sub) || /^["']?\//.test(sub)) return args[0];
      const d = subDir(dir, sub);
      if (d) refs.push(...dirTaskRefs(cmd, d));
      return " ";
    });
  }
  const fanOut = (targets, dirs) => {
    for (const d of dirs)
      for (const t of targets) refs.push(["npm", t, d], ["nx", t, d]);
  };
  for (const m of rest.matchAll(NX_MANY_RE))
    fanOut(nxTargets(m[1]), workspaceDirs());
  for (const m of rest.matchAll(NX_RUN_RE)) {
    const d = projectDir(m[1]);
    if (d) fanOut([m[2]], [d]);
  }
  for (const m of rest.matchAll(TURBO_RE))
    fanOut(turboTasks(m[1]), workspaceDirs());
  for (const [runner, name] of findTaskRefs(rest))
    refs.push([runner, name, dir]);
  return refs;
}

// Task targets a command runs, as [runner, name, dir], with `cd <dir> &&`,
// `--prefix`, `-C` and nx/turbo fan-out resolved to the directory they run in.
export const taskRefsAt = (text, dir = ".") => dirTaskRefs(text, dir);

export function expandTaskRefs(text) {
  if (!text) return text;
  const seen = new Set();
  let expanded = text;
  let frontier = [[text, "."]];
  for (let depth = 0; depth < 3 && frontier.length; depth++) {
    const next = [];
    const queue = frontier.flatMap(([t, d]) => dirTaskRefs(t, d));
    while (queue.length) {
      const [runner, name, dir] = queue.shift();
      const key = `${dir}\0${runner}:${name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const idx = taskIndex(dir).get(runner);
      if (!idx || typeof idx.targets[name] !== "string") continue;
      const base =
        runner === "npm" ? `npm script ${name}` : `${runner} target ${name}`;
      const label = dir === "." ? base : `${base} in ${dir}`;
      const body = idx.targets[name];
      for (const line of body.split("\n"))
        expanded += `\n# expanded ${label}: ${line}`;
      next.push([body, dir]);
      for (const dep of idx.deps[name] ?? []) queue.push([runner, dep, dir]);
    }
    frontier = next;
  }
  const pkg = loadPackageJson();
  if (
    /lint-staged/i.test(expanded) &&
    pkg &&
    typeof pkg === "object" &&
    pkg["lint-staged"]
  ) {
    expanded += "\n# lint-staged: " + JSON.stringify(pkg["lint-staged"]);
  }
  return expanded;
}

// ── CI includes ──────────────────────────────────────────────────────────────

// Local files a CI config pulls in: GitHub reusable workflows and composite
// actions (`uses: ./…`, repo-relative), Azure Pipelines `template:` and
// `extends: template:` (relative to the including file, `/…` from the root;
// `@self` or no suffix is local, `@otherrepo` is skipped) and GitLab
// `include: local:` / `include: 'path'` (repo-relative). Only tracked files
// inside the repo are followed; nothing is run. GitHub reusable workflows in
// other repos (`uses: owner/repo/.github/workflows/x.yml@ref`) are followed
// too, but only when configureRemoteWorkflows() gave a reader (see below).
const GH_USES_RE = /^\s*(?:-\s*)?uses:\s*["']?(\.\/[^\s"'@#]+)/gm;
const GH_ANY_USES_RE = /^\s*(?:-\s*)?uses:\s*["']?([^\s"'#]+)/gm;
const AZ_TEMPLATE_RE = /^\s*(?:-\s*)?template:\s*["']?([^\s"'#]+)/gm;
const GL_LOCAL_RE = /^\s*(?:-\s*)?local:\s*["']?([^\s"'#]+)/gm;
const GL_INCLUDE_RE = /^include:\s*["']?([^\s"'#{[]+)["']?\s*$/gm;

// Each provider's own include syntax only: a GitHub `with: template: x`
// input is not an Azure template.
function ciIncludeRefs(path, text, provider) {
  const dir = posix.dirname(path);
  const refs = [];
  if (provider === "github-actions")
    for (const m of text.matchAll(GH_USES_RE)) {
      const p = m[1].replace(/\/$/, "");
      refs.push(
        ...(/\.ya?ml$/i.test(p)
          ? [p]
          : [`${p}/action.yml`, `${p}/action.yaml`]),
      );
    }
  if (provider === "azure-pipelines")
    for (const m of text.matchAll(AZ_TEMPLATE_RE)) {
      const [file, repo] = m[1].split("@");
      if ((repo && repo !== "self") || file.includes("$")) continue;
      refs.push(file.startsWith("/") ? file : posix.join(dir, file));
    }
  if (provider === "gitlab-ci")
    for (const re of [GL_LOCAL_RE, GL_INCLUDE_RE]) {
      for (const m of text.matchAll(re))
        if (!/^\w+:\/\//.test(m[1]) && !m[1].includes("$")) refs.push(m[1]);
    }
  return refs;
}

// The CI file's text (`provider` as detectCiWorkflows names it) with each
// local include (followed to any depth, each file once, so cycles stop)
// appended as `# expanded include <file>: <line>` lines, each remote reusable
// workflow it could read as `# expanded remote include <uses>: <line>`, then
// task-runner refs expanded. Tools found in an include are credited to the
// including file.
// Comment and blank lines dropped: a step disabled in a template earns no
// credit, and a commented-out include isn't followed.
const liveLines = (text) =>
  text.split(/\r?\n/).filter((l) => !/^\s*(#|\/\/|$)/.test(l));

// Cached per path for the run: five consumers read every CI file.
// GitHub Actions `working-directory`: each step's `run:` lines become
// `cd <dir> && <command>`, so the task resolver reads the right task runner.
// The step's value wins over job `defaults.run`, then workflow `defaults.run`.
// A composite action's `runs.steps` take a step's own value.
// `${{ … }}` expressions, absolute paths and dirs with spaces stay at the root.
// Lines are rewritten in place, so line numbers don't move.
function withWorkingDirs(text) {
  const lines = text.split(/\r?\n/);
  const indentOf = (l) => l.length - l.trimStart().length;
  const clean = (v) =>
    v
      .replace(/\s+#.*$/, "")
      .trim()
      .replace(/^(["'])(.*)\1$/, "$2");
  const usable = (d) =>
    d && d !== "." && !/\$\{\{|^\/|\s/.test(d) ? d.replace(/\/+$/, "") : null;
  const stack = []; // { indent, key }
  let blockIndent = null;
  let wfDir = null;
  const jobDirs = {};
  const steps = [];
  let step = null;
  lines.forEach((line, i) => {
    if (blockIndent !== null) {
      if (!line.trim() || indentOf(line) > blockIndent) {
        if (step?.blockRun) step.runLines.push(i);
        return;
      }
      blockIndent = null;
      if (step) step.blockRun = false;
    }
    if (!line.trim() || /^\s*#/.test(line)) return;
    const m = line.match(/^(\s*)(-\s+)?([\w.-]+):(?:\s+(.*))?$/);
    if (!m) return;
    const itemIndent = m[1].length;
    const keyIndent = itemIndent + (m[2]?.length ?? 0);
    if (m[2]) {
      // A list may sit at its key's own indent (`steps:` then `- run:`), so
      // only a sibling item at this indent is popped, not the parent key.
      while (
        stack.length &&
        (stack.at(-1).indent > itemIndent ||
          (stack.at(-1).indent === itemIndent && stack.at(-1).key === "[]"))
      )
        stack.pop();
      stack.push({ indent: itemIndent, key: "[]" });
    }
    while (stack.length && stack.at(-1).indent >= keyIndent) stack.pop();
    const path = stack.map((e) => e.key);
    const [key, value = ""] = [m[3], m[4] ?? ""];
    stack.push({ indent: keyIndent, key });
    const block = /^[|>][+-]?\d?\s*(#.*)?$/.test(value);
    if (block) blockIndent = keyIndent;
    const at = path.join(".");
    if (key === "working-directory" && at === "defaults.run")
      wfDir = usable(clean(value));
    else if (
      key === "working-directory" &&
      /^jobs\.[^.]+\.defaults\.run$/.test(at)
    )
      jobDirs[path[1]] = usable(clean(value));
    else if (/^(?:jobs\.[^.]+|runs)\.steps\.\[\]$/.test(at)) {
      const jobName = path[0] === "jobs" ? path[1] : null;
      if (m[2] || !step || step.job !== jobName || step.item !== stack.at(-2)) {
        step = {
          job: jobName,
          item: stack.at(-2),
          runLines: [],
          dir: undefined,
          blockRun: false,
        };
        steps.push(step);
      }
      if (key === "working-directory") step.dir = usable(clean(value));
      if (key === "run") {
        if (block) step.blockRun = true;
        else step.runLines.push(i);
      }
    }
  });
  for (const st of steps) {
    const dir =
      st.dir !== undefined
        ? st.dir
        : st.job === null
          ? null
          : jobDirs[st.job] !== undefined
            ? jobDirs[st.job]
            : wfDir;
    if (!dir) continue;
    for (const i of st.runLines) {
      const line = lines[i];
      const single = line.match(/^(\s*(?:-\s+)?run:\s+)(.*)$/);
      if (single) lines[i] = `${single[1]}cd ${dir} && ${clean(single[2])}`;
      else if (line.trim() && !/^\s*#/.test(line))
        lines[i] = line.replace(/^(\s*)/, `$1cd ${dir} && `);
    }
  }
  return lines.join("\n");
}

// GitLab jobs that `cd <dir>` in before_script (alone or as `cd <dir> && …`)
// run their script there: each script line becomes `cd <dir> && <command>`. A
// job's own before_script wins over `default:` (or the old top-level
// before_script). A job with no script runs the script it inherits in the
// job's dir, so a job's own before_script still overrides its template's. A
// hidden template's own before_script moves only script lines no job in the
// file uses. Same root rules and in-place rewriting as withWorkingDirs.
const GL_KEYWORDS = new Set([
  "default",
  "include",
  "stages",
  "variables",
  "workflow",
  "image",
  "services",
  "cache",
  "before_script",
  "after_script",
  "spec",
]);
function withGitlabCd(text) {
  const lines = text.split(/\r?\n/);
  const indentOf = (l) => l.length - l.trimStart().length;
  const unquote = (v) => v.replace(/^(["'])(.*)\1$/, "$2");
  const usable = (d) =>
    d && d !== "." && !/\$|^\/|\s/.test(d)
      ? d.replace(/^\.\//, "").replace(/\/+$/, "")
      : null;
  // Top-level keys (jobs and keywords), each with its line range.
  const blocks = [];
  lines.forEach((line, i) => {
    const m = line.match(/^([^\s#-][^:]*):\s*(#.*)?$/);
    if (!m) return;
    if (blocks.length) blocks.at(-1).end = i;
    blocks.push({ name: m[1].trim(), start: i, end: lines.length });
  });
  // The command lines of the list (or block) under line `at`: { i, lead, cmd }.
  const commands = (at, end) => {
    const out = [];
    const base = indentOf(lines[at]);
    for (let i = at + 1; i < end; i++) {
      const line = lines[i];
      if (!line.trim() || /^\s*#/.test(line)) continue;
      if (
        indentOf(line) < base ||
        (indentOf(line) === base && !/^\s*-\s/.test(line))
      )
        break;
      const m = line.match(/^(\s*-\s+)(.*)$/) ?? line.match(/^(\s*)(.*)$/);
      out.push({ i, lead: m[1], cmd: unquote(m[2].trim()) });
    }
    return out;
  };
  // The commands under `key:` inside a job, or null when the job has no such key.
  const keyCommands = (block, key) => {
    for (let i = block.start + 1; i < block.end; i++) {
      const m = lines[i].match(
        new RegExp(`^(\\s+${key}:\\s*)(.*?)\\s*(#.*)?$`),
      );
      if (!m) continue;
      // `script: npm test` is a one-command string; `|`/`>` or nothing is a list or block.
      return m[2] && !/^[|>]/.test(m[2])
        ? [{ i, lead: m[1], cmd: unquote(m[2]) }]
        : commands(i, block.end);
    }
    return null;
  };
  // The dir the last `cd <dir>` in a before_script moves to (null: root).
  const cdOf = (cmds) =>
    cmds.reduce((dir, { cmd }) => {
      const m = cmd.match(/^cd\s+([^\s;&|]+)\s*(?:$|&&|;)/);
      return m ? usable(unquote(m[1])) : dir;
    }, null);
  const dflt = blocks.find((b) => b.name === "default");
  const top = blocks.find((b) => b.name === "before_script");
  const fallback = cdOf(
    (dflt && keyCommands(dflt, "before_script")) ??
      (top ? commands(top.start, top.end) : []),
  );
  // The templates a job extends (`extends: .base`, `[.a, .b]` or a list).
  const extendsOf = (job) => {
    const one = keyCommands(job, "extends") ?? [];
    return one
      .flatMap(({ cmd }) => cmd.replace(/^\[|\]$/g, "").split(","))
      .map((n) => unquote(n.trim()))
      .filter(Boolean);
  };
  const hasKey = (job, key) => keyCommands(job, key) !== null;
  // Jobs first: each claims the script lines it runs, even at the root, so a
  // template rewrites only the lines no job uses.
  const units = blocks.filter((b) => !GL_KEYWORDS.has(b.name));
  units.sort(
    (a, b) => Number(a.name.startsWith(".")) - Number(b.name.startsWith(".")),
  );
  const rewritten = new Set();
  for (const job of units) {
    const hidden = job.name.startsWith(".");
    // Own before_script, else the last extended template's (one level), else
    // `default:`'s, unless the job or its template sets `inherit:`. A hidden
    // template only counts its own and its templates' (the default reaches
    // its script through the job that extends it).
    const templates = extendsOf(job)
      .map((n) => blocks.find((b) => b.name === n))
      .filter(Boolean);
    const lastWith = (key) =>
      [...templates]
        .reverse()
        .map((b) => keyCommands(b, key))
        .find(Boolean);
    const own = keyCommands(job, "before_script") ?? lastWith("before_script");
    const noDefault =
      hidden || [job, ...templates].some((b) => hasKey(b, "inherit"));
    const dir = own ? cdOf(own) : noDefault ? null : fallback;
    for (const { i, lead, cmd } of keyCommands(job, "script") ??
      lastWith("script") ??
      []) {
      if (!cmd || rewritten.has(i)) continue;
      rewritten.add(i);
      if (dir) lines[i] = `${lead}cd ${dir} && ${cmd}`;
    }
  }
  return lines.join("\n");
}

// ── remote reusable workflows ────────────────────────────────────────────────

// What reads remote reusable workflows this run (remote-workflows.mjs's
// remoteWorkflowReader: { sources, fetch }), or null: then none is read, and
// each one a CI file calls is recorded as not fetched. `refs` holds every
// remote workflow a CI file reached, by key: { uses, status, source, reason,
// callers }, status "read", "not-fetched", "unreachable", "invalid" or
// "limit". `fetched` counts files asked for, up to REMOTE_LIMITS.files.
export function configureRemoteWorkflows(reader = null) {
  const c = currentContext();
  c.remote = { reader, refs: new Map(), fetched: 0, texts: new Map() };
  c.ciText.clear();
  c.ciIncluded.clear();
  c.ciRemote.clear();
}

// The remote reusable workflows (parsed, or { uses, invalid }) a GitHub
// workflow's text calls. Inside a remote workflow, a `./.github/workflows/…`
// call names a file in that workflow's own repo at the same ref. A `uses:`
// with an expression (`${{ github.repository }}/…`) can't be resolved, so it
// is recorded as invalid rather than dropped.
const GH_EXPR_USES_RE =
  /^\s*(?:-\s*)?uses:\s*["']?([^\n"'#]*\$\{\{[^\n"'#]*)/gm;
function ghRemoteRefs(text, parent) {
  const out = [];
  for (const m of text.matchAll(GH_EXPR_USES_RE)) {
    const v = m[1].trim();
    if (!v.startsWith("./"))
      out.push({ uses: v.slice(0, 200), invalid: "it uses an expression" });
  }
  for (const m of text.matchAll(GH_ANY_USES_RE)) {
    const v = m[1];
    if (v.includes("${{")) continue;
    if (v.startsWith("./")) {
      if (parent && /^\.\/\.github\/workflows\/[^/]+\.ya?ml$/i.test(v))
        out.push(
          sameRepoWorkflow(parent, v) ?? {
            uses: v.slice(0, 200),
            invalid: "its path has unexpected characters",
          },
        );
      continue;
    }
    const r = parseRemoteUses(v);
    if (r) out.push(r);
  }
  return out;
}

// One remote workflow reached from `caller` at `depth` (1 for a call from the
// repo's own files): its text, or null when it isn't read. The first answer
// for a key stands for the run, so each file is fetched at most once; a call
// past the depth limit isn't fetched, and doesn't stop a shallower one.
function remoteWorkflow(r, depth, caller) {
  const key = r.key ?? `invalid:${r.uses}`;
  const entry = currentContext().remote.refs.get(key) ?? {
    uses: r.uses,
    status: null,
    source: null,
    reason: null,
    tooDeep: false,
    callers: new Set(),
  };
  currentContext().remote.refs.set(key, entry);
  entry.callers.add(caller);
  if (entry.status === "read") return currentContext().remote.texts.get(key);
  // Only a depth stop is tried again: the same file may be called higher up.
  if (entry.status && !entry.tooDeep) return null;
  const set = (status, reason, tooDeep = false) => {
    Object.assign(entry, { status, reason, tooDeep });
    return null;
  };
  if (r.invalid) return set("invalid", r.invalid);
  if (!currentContext().remote.reader)
    return set(
      "not-fetched",
      "remote workflows are read only with --online or --remote-workflows <dir>",
    );
  if (depth > REMOTE_LIMITS.depth)
    return set(
      "limit",
      `nested more than ${REMOTE_LIMITS.depth} remote calls deep`,
      true,
    );
  if (currentContext().remote.fetched >= REMOTE_LIMITS.files)
    return set(
      "limit",
      `over the ${REMOTE_LIMITS.files}-file limit for one run`,
    );
  currentContext().remote.fetched++;
  const got = currentContext().remote.reader.fetch(r);
  if (!got.ok) return set(got.status, got.reason);
  Object.assign(entry, {
    status: "read",
    source: got.source,
    reason: null,
    tooDeep: false,
  });
  currentContext().remote.texts.set(key, got.text);
  return got.text;
}

// The facts' `guardrails.ci_workflows.remote_workflows`: where remote
// workflows could be read from (`sources`: "dir", "online"; [] for neither),
// the per-run `limits`, the ones `read` and the ones `unread`, each with the
// repo's CI files that call it (directly or through another workflow).
export function remoteWorkflowFacts() {
  const all = [...currentContext().remote.refs.values()].map((e) => ({
    uses: e.uses,
    status: e.status,
    source: e.source,
    reason: e.reason,
    callers: [...e.callers].sort(),
  }));
  return {
    sources: currentContext().remote.reader?.sources ?? [],
    limits: { ...REMOTE_LIMITS },
    read: all
      .filter((e) => e.status === "read")
      .map(({ uses, source, callers }) => ({ uses, source, callers })),
    unread: all
      .filter((e) => e.status !== "read")
      .map(({ uses, status, reason, callers }) => ({
        uses,
        status,
        reason,
        callers,
      })),
  };
}

export function ciText(path, provider) {
  const key = `${provider}:${path}`;
  if (currentContext().ciText.has(key)) return currentContext().ciText.get(key);
  const c = currentContext();
  const tracked = (c.ciTrackedSet ??= new Set(trackedFiles()));
  const seen = new Set([path]);
  const seenRemote = new Set();
  const remoteTexts = [];
  // Every file, entry or included, gets the provider's directory rewrite.
  const rewrite = (text) =>
    provider === "github-actions"
      ? withWorkingDirs(text)
      : provider === "gitlab-ci"
        ? withGitlabCd(text)
        : text;
  let out = rewrite(readSafe(path) ?? "");
  // { from, text, remote (the parsed ref of a remote file, else null), depth }
  let frontier = [
    { from: path, text: liveLines(out).join("\n"), remote: null, depth: 0 },
  ];
  while (frontier.length) {
    const next = [];
    for (const { from, text, remote, depth } of frontier) {
      // A remote file's local action paths name the caller's checkout: not followed.
      if (!remote)
        for (const ref of ciIncludeRefs(from, text, provider)) {
          const p = posix.normalize(ref.replace(/^\.?\//, ""));
          if (
            p.startsWith("..") ||
            posix.isAbsolute(p) ||
            seen.has(p) ||
            !tracked.has(p)
          )
            continue;
          seen.add(p);
          const lines = liveLines(rewrite(readSafe(p) ?? ""));
          out += lines.map((l) => `\n# expanded include ${p}: ${l}`).join("");
          next.push({ from: p, text: lines.join("\n"), remote: null, depth });
        }
      if (provider !== "github-actions") continue;
      for (const r of ghRemoteRefs(text, remote)) {
        const id = r.key ?? r.uses;
        if (seenRemote.has(id)) continue;
        seenRemote.add(id);
        const body = remoteWorkflow(r, depth + 1, path);
        if (body == null) continue;
        const lines = liveLines(rewrite(body));
        // Labelled apart: a `./…` call in it names the remote repo, not this one.
        out += lines
          .map((l) => `\n# expanded remote include ${r.uses}: ${l}`)
          .join("");
        remoteTexts.push({ file: r.uses, text: body });
        next.push({
          from: r.uses,
          text: lines.join("\n"),
          remote: r,
          depth: depth + 1,
        });
      }
    }
    frontier = next;
  }
  const text = expandTaskRefs(out);
  currentContext().ciText.set(key, text);
  currentContext().ciIncluded.set(
    key,
    [...seen].filter((p) => p !== path),
  );
  currentContext().ciRemote.set(key, remoteTexts);
  return text;
}

// The local files a CI file includes (as ciText follows them).
export function ciIncludedFiles(path, provider) {
  ciText(path, provider);
  return currentContext().ciIncluded.get(`${provider}:${path}`);
}

// Every file a CI file includes, local and remote, with its text as written:
// [{ file, text }], `file` a repo path or a remote `uses:` value. For readers
// that need each included file's own lines (a step's sibling keys).
export function ciIncludedTexts(path, provider) {
  ciText(path, provider);
  const key = `${provider}:${path}`;
  return [
    ...currentContext()
      .ciIncluded.get(key)
      .map((file) => ({ file, text: readSafe(file) ?? "" })),
    ...currentContext().ciRemote.get(key),
  ];
}
