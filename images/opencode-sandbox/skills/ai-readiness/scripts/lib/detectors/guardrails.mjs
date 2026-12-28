import {
  EXAMPLE_DIR_RE,
  FIXTURE,
  VENDORED,
  detectTestFiles,
  underAny,
} from "./inventory.mjs";
import { parseJsonc } from "./mcp.mjs";
import { agentDocFiles, scanLines } from "./ci-access.mjs";
import { execFileSync } from "node:child_process";
import { dirname, relative, resolve } from "node:path";
import { mergePaths } from "../config.mjs";
import {
  ciIncludedFiles,
  ciText,
  expandTaskRefs,
  isDir,
  remoteWorkflowFacts,
  isFile,
  isTracked,
  lineCount,
  listDir,
  literal,
  readSafe,
  toPosix,
  trackedFiles as allTrackedFiles,
  walk,
} from "./utils.mjs";

// ── Deterministic guardrails ─────────────────────────────────────────────────

// Classify tool mentions found in pre-commit configs, CI workflows, package
// scripts, etc. Each category lists literal patterns matched case-insensitively
// as whole words (see `compilePatterns`). Patterns are deliberately
// conservative — we want high-confidence signal, not maximal recall.
export const TOOL_PATTERNS = {
  lint: [
    "eslint",
    "ruff check",
    "ruff",
    "flake8",
    "pylint",
    "golangci-lint",
    "revive",
    "rubocop",
    "clippy",
    "stylelint",
    "biome lint",
    "biome check",
    "oxlint",
    "swiftlint",
    "checkstyle",
    "ktlint",
    "detekt",
    "shellcheck",
    "hadolint",
    "markdownlint",
    "yamllint",
    "pmd",
    "go vet",
    "staticcheck",
    "tflint",
    "credo",
    "clang-tidy",
    "cppcheck",
    "actionlint",
  ],
  format: [
    "prettier",
    "biome format",
    "biome check",
    "black",
    "ruff format",
    "ruff-format",
    "gofmt",
    "goimports",
    "rustfmt",
    "cargo fmt",
    "dotnet format",
    "dotnet-format",
    "swift-format",
    "ktfmt",
    "shfmt",
    "dprint",
    "autopep8",
    "isort",
    "buildifier",
    "oxfmt",
    "clang-format",
    "terraform fmt",
    "zig fmt",
    "mix format",
    "csharpier",
    "ng-dev format",
    // pre-commit-terraform's hook IDs, which run `terraform fmt` and `terragrunt hclfmt`.
    "terraform_fmt",
    "terragrunt_fmt",
  ],
  typecheck: [
    "mypy",
    "pyright",
    "pyre",
    "pyrefly",
    "tsc",
    "typecheck",
    "typechecking",
    "type-check",
    "type check",
    "type checking",
    "pytype",
    "sorbet",
    "flow check",
    "tsgo",
    "svelte-check",
    "phpstan",
    "psalm",
  ],
  test: [
    "pytest",
    "jest",
    "vitest",
    "mocha",
    "jasmine",
    "ava",
    "npx tap",
    "node --test",
    "go test",
    "cargo test",
    "dotnet test",
    "mix test",
    "rspec",
    "gradle test",
    "gradlew test",
    "mvn test",
    "mvnw test",
    "mvn verify",
    "mvnw verify",
    "npm test",
    "yarn test",
    "pnpm test",
    "bun test",
    "phpunit",
    "rake test",
    "lein test",
    "ctest",
    "swift test",
    "rye test",
    "nox",
    "tox",
  ],
};

// Compile a { category: [pattern] } table into { category: [{ name, re }] }.
// Patterns are literal text; runs of spaces match any spaces or tabs. A pattern
// edge that is a word character must sit on a word boundary, so `mend` misses
// "amend" and `black` misses "blackduck". A trailing `.<word>` also rejects the
// match, so file names like `tox.ini` or `ruff.toml` don't count as invocations.
// Hyphens are boundaries: `golangci-lint` still matches `golangci-lint-action`.
export function compilePatterns(table) {
  const out = {};
  for (const [cat, patterns] of Object.entries(table)) {
    out[cat] = patterns.map((name) => {
      const body = name
        .split(/ +/)
        .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
        .join("[ \\t]+");
      const pre = /^\w/.test(name) ? "(?<!\\w)" : "";
      const post = /\w$/.test(name) ? "(?!\\w|\\.\\w)" : "";
      return { name, re: new RegExp(pre + body + post, "gi") };
    });
  }
  return out;
}

// Drop full-line `#` / `//` comments so prose in YAML, shell and JSONC can't
// match. Lines appended by `expandTaskRefs` are comments by design
// (`# expanded ...`, `# lint-staged: ...`) and are kept.
export function stripCommentLines(text) {
  return text
    .split(/\r?\n/)
    .filter(
      (l) =>
        !/^\s*(?:#|\/\/)/.test(l) || /^#\s*(?:expanded\b|lint-staged:)/.test(l),
    )
    .join("\n");
}

// Match a compiled table against text. Returns { category: [pattern names] }
// in table order. A hit is dropped when a longer hit from another category
// covers it, so `ruff format` counts as format and not also as `ruff` lint.
export function matchPatterns(text, compiled) {
  const out = Object.fromEntries(Object.keys(compiled).map((c) => [c, []]));
  if (!text) return out;
  const body = stripCommentLines(text);
  const hitsByName = new Map();
  const hitsByStart = new Map();
  let maxLen = 0;
  for (const [cat, entries] of Object.entries(compiled)) {
    for (const { name, re } of entries) {
      for (const m of body.matchAll(re)) {
        const h = { cat, start: m.index, len: m[0].length };
        const key = cat + "\0" + name;
        if (!hitsByName.has(key)) hitsByName.set(key, []);
        hitsByName.get(key).push(h);
        if (!hitsByStart.has(h.start)) hitsByStart.set(h.start, []);
        hitsByStart.get(h.start).push(h);
        maxLen = Math.max(maxLen, h.len);
      }
    }
  }
  const covered = (h) => {
    for (let s = h.start; s >= 0 && s > h.start - maxLen; s--) {
      for (const o of hitsByStart.get(s) ?? []) {
        if (
          o.cat !== h.cat &&
          o.start + o.len >= h.start + h.len &&
          o.len > h.len
        )
          return true;
      }
    }
    return false;
  };
  for (const [cat, entries] of Object.entries(compiled)) {
    for (const { name } of entries) {
      if ((hitsByName.get(cat + "\0" + name) ?? []).some((h) => !covered(h)))
        out[cat].push(name);
    }
  }
  return out;
}

const COMPILED_TOOL_PATTERNS = compilePatterns(TOOL_PATTERNS);

// Task names that say what they run when the recipe can't be expanded (a
// script in another package, an nx/turbo target): `yarn --cwd code lint`,
// `nx run-many -t lint,test`, `turbo run typecheck`. Matched per `:_-`
// segment, so `lint:js` and `fmt-check` count but `blink` doesn't.
const TASK_NAME_CATEGORIES = {
  lint: /^(lint|eslint|stylelint|clippy)$/,
  format: /^(fmt|format|prettier)$/,
  typecheck: /^(typecheck|tsc|types|check-types|type-check)$/,
  test: /^(test|tests)$/,
};
// Runners of other tasks, never a category themselves.
const TASK_NAME_SKIP = /^(lint-staged|pre-commit|precommit|husky|lefthook)$/;
// Token-shaped middle (`[^\s;&|]+`) so the outer `*` cannot backtrack through
// overlapping flag alternatives (CodeQL js/polynomial-redos on the old form).
const PM_TASK_RE =
  /(?<![\w./-])(npm|yarn|pnpm|bun)((?:[ \t]+[^\s;&|]+)*)(?:[ \t]+run)?[ \t]+([a-z][\w:.-]*)/g;
const RUNNER_TASK_RE =
  /(?<![\w./-])(make|just|task|turbo(?:[ \t]+run)?|moon[ \t]+run)((?:[ \t]+[\w:./-]+)+)/g;
const NX_TARGETS_RE =
  /(?<![\w./-])nx[ \t]+(?:run-many|affected)\b[^\n]*?(?:-t|--targets?)(?:[ \t]+|=)(\S+)/g;
const NX_RUN_RE =
  /(?<![\w./-])nx[ \t]+(?:run[ \t]+[\w@/.-]+:([\w-]+)|([\w-]+)[ \t]+[\w@/.-]+)/g;

function taskCategories(name) {
  const whole = name.toLowerCase();
  if (TASK_NAME_SKIP.test(whole)) return [];
  const segs = whole.split(/[:_-]/);
  return Object.entries(TASK_NAME_CATEGORIES)
    .filter(([, re]) => re.test(whole) || segs.some((s) => re.test(s)))
    .map(([cat]) => cat);
}

// `$VAR`, `${VAR}` and `${{ env.VAR }}` resolved against `VAR: value` /
// `VAR=value` lines in the same text (CI `env:` blocks, shell assignments).
function resolveVar(token, text) {
  const m = token.match(/^\$\{\{\s*env\.(\w+)\s*\}\}$|^\$\{?(\w+)\}?$/);
  if (!m) return token;
  const name = m[1] ?? m[2];
  const def = text.match(
    new RegExp(`^[ \\t-]*${name}[ \\t]*[:=][ \\t]*["']?([^"'\\s#]+)`, "m"),
  );
  return def ? def[1] : "";
}

// { category: ["<runner> <task>"] } from task names in `text`.
export function classifyTaskNames(text) {
  const out = { lint: [], format: [], typecheck: [], test: [] };
  if (!text) return out;
  const body = stripCommentLines(text);
  const add = (runner, name) => {
    for (const cat of taskCategories(name)) {
      const label = `${runner} ${name}`;
      if (!out[cat].includes(label)) out[cat].push(label);
    }
  };
  for (const m of body.matchAll(PM_TASK_RE)) add(m[1], m[3]);
  for (const m of body.matchAll(RUNNER_TASK_RE)) {
    const runner = m[1].split(/[ \t]/)[0];
    for (const tok of m[2].trim().split(/[ \t]+/)) {
      if (tok.startsWith("-") || tok.includes("=")) continue;
      add(runner, tok);
    }
  }
  for (const m of body.matchAll(NX_TARGETS_RE)) {
    for (const t of resolveVar(m[1].replace(/^["']|["']$/g, ""), body).split(
      ",",
    ))
      if (t) add("nx", t.trim());
  }
  for (const m of body.matchAll(NX_RUN_RE)) add("nx", m[1] ?? m[2]);
  return out;
}

// Tool patterns first; task names only fill categories no tool matched, so an
// expanded `npm run lint` reports `eslint` rather than also `npm lint`.
export function classifyTools(text) {
  const tools = matchPatterns(text, COMPILED_TOOL_PATTERNS);
  const tasks = classifyTaskNames(text);
  for (const cat of Object.keys(tools))
    if (tools[cat].length === 0) tools[cat] = tasks[cat];
  return tools;
}

// Build or test steps that compile the code, per compiled ecosystem (keys
// match inventory ECOSYSTEMS). For Check pre-commit-type-check only: a pre-commit `go vet` or
// `cargo check` type-checks a compiled language, but these stay out of
// TOOL_PATTERNS so `coverage.typecheck` keeps meaning a dedicated checker.
export const COMPILE_PATTERNS = {
  go: ["go build", "go vet", "go test"],
  rust: ["cargo check", "cargo build", "cargo test", "cargo clippy", "clippy"],
  jvm: ["mvn", "mvnw", "gradle", "gradlew"],
  dotnet: ["dotnet build", "dotnet test"],
  swift: ["swift build", "swift test", "xcodebuild"],
  cpp: ["cmake --build"],
  zig: ["zig build"],
};
const COMPILED_COMPILE_PATTERNS = compilePatterns(COMPILE_PATTERNS);

// { ecosystem: [pattern names] }, empty ecosystems dropped.
export function classifyCompile(text) {
  return Object.fromEntries(
    Object.entries(matchPatterns(text, COMPILED_COMPILE_PATTERNS)).filter(
      ([, v]) => v.length,
    ),
  );
}

// lint-staged reads its own config file when package.json has no block.
const LINT_STAGED_FILES = [
  ".lintstagedrc",
  ".lintstagedrc.json",
  ".lintstagedrc.yaml",
  ".lintstagedrc.yml",
  ".lintstagedrc.mjs",
  ".lintstagedrc.cjs",
  ".lintstagedrc.js",
  "lint-staged.config.js",
  "lint-staged.config.mjs",
  "lint-staged.config.cjs",
  "lint-staged.config.ts",
];

// Hook text with task-runner recipes expanded and, when it runs lint-staged,
// the lint-staged config file appended.
export function expandHookText(text) {
  const expanded = expandTaskRefs(text);
  if (!/lint-staged/i.test(expanded ?? "")) return expanded;
  const cfg = LINT_STAGED_FILES.find(isFile);
  return cfg ? `${expanded}\n${readSafe(cfg) ?? ""}` : expanded;
}

// Merge tool-classification results from multiple sources.
export function mergeTools(...results) {
  const merged = { lint: [], format: [], typecheck: [], test: [] };
  for (const r of results) {
    if (!r) continue;
    for (const cat of Object.keys(merged)) {
      for (const t of r[cat] || []) {
        if (!merged[cat].includes(t)) merged[cat].push(t);
      }
    }
  }
  return merged;
}

// Plain git hook directories activated with `git config core.hooksPath <dir>`.
export const GIT_HOOK_DIRS = [
  ".githooks",
  ".git-hooks",
  "githooks",
  "scripts/git-hooks",
  ".hooks",
  "tools/hooks",
];
export const GIT_HOOK_NAMES = [
  "pre-commit",
  "pre-push",
  "commit-msg",
  "prepare-commit-msg",
];

// Files that commonly wire up core.hooksPath: task runners, plus setup-like
// scripts at the root or in a scripts dir (and anything in the hook dir itself).
const HOOKS_PATH_TASK_FILES = [
  "Makefile",
  "makefile",
  "GNUmakefile",
  "justfile",
  "Justfile",
  ".justfile",
  "Taskfile.yml",
  "Taskfile.yaml",
  "mise.toml",
  ".mise.toml",
];
const HOOKS_PATH_SCRIPT_DIRS = [
  ".",
  "scripts",
  "script",
  "bin",
  "tools",
  "hack",
];
const SETUP_SCRIPT_RE = /(?:setup|bootstrap|install|hooks?)/i;

const normHooksPath = (p) =>
  p
    .replace(/^["']|["']$/g, "")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");

// Every `core.hooksPath <dir>` value set in `text`, normalized.
export function hooksPathValues(text) {
  const out = [];
  for (const m of (text ?? "").matchAll(
    /core\.hooksPath["']?[ \t]*[= ][ \t]*(["']?[^\s"';&|)]+["']?)/gi,
  )) {
    out.push(normHooksPath(m[1]));
  }
  return out;
}

// Tracked files among `paths` (git ls-files). Falls back to existence when
// git can't answer.
function trackedFiles(paths) {
  if (paths.length === 0) return [];
  try {
    const out = execFileSync(
      "git",
      ["ls-files", "-z", "--", ...paths.map(literal)],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    const tracked = new Set(out.split("\0").filter(Boolean));
    return paths.filter((p) => tracked.has(p));
  } catch {
    return paths.filter(isFile);
  }
}

// Where (if anywhere) the repo points core.hooksPath at `dir`. Returns
// [{ kind: "package.json" | "task-runner" | "setup-script" | "git-config", path }].
function hooksPathWiring(dir) {
  const wiring = [];
  const pkg = readSafe("package.json");
  if (pkg && hooksPathValues(pkg).includes(dir))
    wiring.push({ kind: "package.json", path: "package.json" });
  for (const p of HOOKS_PATH_TASK_FILES) {
    if (isFile(p) && hooksPathValues(readSafe(p)).includes(dir))
      wiring.push({ kind: "task-runner", path: p });
  }
  const scriptCandidates = [];
  for (const d of [...HOOKS_PATH_SCRIPT_DIRS, dir]) {
    let names;
    try {
      names = listDir(d);
    } catch {
      continue;
    }
    for (const name of names) {
      if (d !== dir && !SETUP_SCRIPT_RE.test(name)) continue;
      scriptCandidates.push(d === "." ? name : `${d}/${name}`);
    }
  }
  for (const p of scriptCandidates) {
    if (isFile(p) && hooksPathValues(readSafe(p)).includes(dir))
      wiring.push({ kind: "setup-script", path: toPosix(p) });
  }
  try {
    const configured = execFileSync(
      "git",
      ["config", "--get", "core.hooksPath"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    if (configured) {
      const rel = toPosix(relative(process.cwd(), resolve(configured)));
      if (normHooksPath(rel) === dir)
        wiring.push({ kind: "git-config", path: null });
    }
  } catch {
    /* unset */
  }
  return wiring;
}

// ── hook stages ──────────────────────────────────────────────────────────────
//
// Git hooks other than pre-commit (pre-push mostly) still run locally, so
// `tools` covers every stage. `pre_push_only` lists the tools that run only
// on pre-push, and `compile` counts only commit-stage build steps, so the
// pre-commit checks can tell "on every commit" from "on push".

const PUSH_HOOK_RE = /^pre-push$/;

// lefthook: text under the top-level `pre-push:` key vs everything else.
export function splitLefthook(text) {
  const out = { commit: "", push: "" };
  let push = false;
  for (const line of (text ?? "").split(/\r?\n/)) {
    const top = line.match(/^([\w-]+)\s*:/);
    if (top) push = PUSH_HOOK_RE.test(top[1]);
    out[push ? "push" : "commit"] += line + "\n";
  }
  return out;
}

// pre-commit framework: hooks whose `stages` (or the file's
// `default_stages`) name only push stages.
export function splitPreCommitConfig(text) {
  const stagesOf = (block, key) => {
    const m = block.match(
      new RegExp(
        `^\\s*${key}\\s*:\\s*(\\[[^\\]]*\\]|\\n(?:\\s*-\\s*[\\w-]+\\s*\\n?)+)`,
        "m",
      ),
    );
    return m ? (m[1].match(/[\w-]+/g) ?? []) : null;
  };
  const pushOnly = (stages) =>
    stages != null &&
    stages.length > 0 &&
    stages.every((st) => /^(pre-)?push$/.test(st));
  const blocks = (text ?? "").split(/^(?=\s*-\s+id\s*:)/m);
  const defaultPush = pushOnly(stagesOf(blocks[0] ?? "", "default_stages"));
  const out = { commit: blocks[0] ?? "", push: "" };
  for (const b of blocks.slice(1)) {
    const own = stagesOf(b, "stages");
    out[(own ? pushOnly(own) : defaultPush) ? "push" : "commit"] += b;
  }
  return out;
}

// Hook files (husky, git hook dirs) split by file name.
export function splitHookFiles(paths) {
  const out = { commit: "", push: "" };
  for (const p of paths)
    out[
      PUSH_HOOK_RE.test(p.slice(p.lastIndexOf("/") + 1)) ? "push" : "commit"
    ] += "\n" + (readSafe(p) ?? "");
  return out;
}

// Tool categories, commit-stage compile steps and push-only tools for one
// pre-commit source.
function classifyHook({ commit, push = "" }, expand = true) {
  const ex = (t) => (expand ? expandHookText(t) : t);
  const commitBody = ex(commit);
  const tools = classifyTools(push ? ex(`${commit}\n${push}`) : commitBody);
  const commitTools = push ? classifyTools(commitBody) : tools;
  return {
    tools,
    compile: classifyCompile(commitBody),
    compile_pre_push: push ? classifyCompile(ex(push)) : {},
    pre_push_only: Object.fromEntries(
      Object.entries(tools).map(([c, names]) => [
        c,
        names.filter((n) => !commitTools[c].includes(n)),
      ]),
    ),
  };
}

function mergeCompile(results) {
  const out = {};
  for (const r of results)
    for (const [eco, names] of Object.entries(r ?? {}))
      out[eco] = [...new Set([...(out[eco] ?? []), ...names])];
  return out;
}

// Tools that are push-only in every framework that runs them.
function mergePushOnly(frameworks) {
  const out = {};
  for (const cat of ["lint", "format", "typecheck", "test"]) {
    const commit = new Set(
      frameworks.flatMap((f) =>
        f.tools[cat].filter((t) => !f.pre_push_only[cat].includes(t)),
      ),
    );
    out[cat] = [
      ...new Set(frameworks.flatMap((f) => f.pre_push_only[cat])),
    ].filter((t) => !commit.has(t));
  }
  return out;
}

// Git hook directories to scan: GIT_HOOK_DIRS extended or replaced by
// config.paths.hooks, where a configured file stands for its directory.
// Returns [{ dir, source: "built-in" | "config" }].
export function gitHookDirs(entry) {
  const configured = (entry?.paths ?? []).map((p) =>
    isDir(p) ? p : toPosix(dirname(p)),
  );
  const dirs = mergePaths(
    GIT_HOOK_DIRS,
    entry && { ...entry, paths: configured },
  );
  return dirs.map((dir) => ({
    dir,
    source: configured.includes(dir) ? "config" : "built-in",
  }));
}

// Detect pre-commit framework configuration files and the tools they invoke.
// `hooks` (config.paths.hooks) extends or replaces the plain git hook
// directories; the frameworks' own config files are always read.
export function detectPreCommit({ hooks } = {}) {
  const frameworks = [];

  // pre-commit framework (Python tool, .pre-commit-config.yaml)
  for (const p of [".pre-commit-config.yaml", ".pre-commit-config.yml"]) {
    if (isFile(p)) {
      const content = readSafe(p) ?? "";
      frameworks.push({
        name: "pre-commit",
        config_path: toPosix(p),
        raw_excerpt_length: content.length,
        ...classifyHook(splitPreCommitConfig(content)),
      });
    }
  }

  // Lefthook
  for (const p of [
    "lefthook.yml",
    "lefthook.yaml",
    ".lefthook.yml",
    ".lefthook.yaml",
    ".config/lefthook.yml",
    ".config/lefthook.yaml",
  ]) {
    if (isFile(p)) {
      const content = readSafe(p) ?? "";
      frameworks.push({
        name: "lefthook",
        config_path: toPosix(p),
        raw_excerpt_length: content.length,
        ...classifyHook(splitLefthook(content)),
      });
    }
  }

  // Husky
  if (isDir(".husky")) {
    let files = [];
    try {
      files = listDir(".husky")
        .filter((name) => !name.startsWith("_"))
        .map((name) => `.husky/${name}`)
        .filter(isFile);
    } catch {
      /* ignore */
    }
    const split = splitHookFiles(files);
    frameworks.push({
      name: "husky",
      config_path: ".husky/",
      raw_excerpt_length: split.commit.length + split.push.length,
      ...classifyHook(split),
    });
  }

  // package.json — husky, simple-git-hooks, lint-staged hooks
  if (isFile("package.json")) {
    const content = readSafe("package.json") ?? "";
    try {
      const pkg = JSON.parse(content);
      const checks = [];
      if (pkg["simple-git-hooks"])
        checks.push({
          tool: "simple-git-hooks",
          body: JSON.stringify(pkg["simple-git-hooks"]),
        });
      if (pkg["lint-staged"])
        checks.push({
          tool: "lint-staged",
          body: JSON.stringify(pkg["lint-staged"]),
        });
      if (pkg.husky)
        checks.push({
          tool: "husky (package.json)",
          body: JSON.stringify(pkg.husky),
        });
      if (pkg["pre-commit"])
        checks.push({
          tool: "pre-commit (npm)",
          body: JSON.stringify(pkg["pre-commit"]),
        });
      for (const c of checks) {
        frameworks.push({
          name: c.tool,
          config_path: "package.json",
          raw_excerpt_length: c.body.length,
          ...classifyHook(
            { commit: c.body + "\n" + JSON.stringify(pkg.scripts || {}) },
            false,
          ),
        });
      }
    } catch {
      /* ignore malformed package.json */
    }
  }

  // captain-hook
  for (const p of ["captainhook.json", ".captainhook.json"]) {
    if (isFile(p)) {
      const content = readSafe(p) ?? "";
      frameworks.push({
        name: "captainhook",
        config_path: toPosix(p),
        raw_excerpt_length: content.length,
        ...classifyHook({ commit: content }),
      });
    }
  }

  // Overcommit (Ruby)
  if (isFile(".overcommit.yml")) {
    const content = readSafe(".overcommit.yml") ?? "";
    frameworks.push({
      name: "overcommit",
      config_path: ".overcommit.yml",
      raw_excerpt_length: content.length,
      ...classifyHook({ commit: content }),
    });
  }

  // Plain hook directories. Only counted when something points core.hooksPath
  // at them; otherwise they're inert and reported under `unwired_hook_dirs`.
  const unwiredHookDirs = [];
  for (const { dir, source } of gitHookDirs(hooks)) {
    if (!isDir(dir)) continue;
    const at = dir === "." ? "" : `${dir}/`;
    const hookFiles = trackedFiles(GIT_HOOK_NAMES.map((n) => `${at}${n}`));
    if (hookFiles.length === 0) continue;
    const wiredBy = hooksPathWiring(dir);
    const provenance = source === "config" ? { source } : {};
    if (wiredBy.length === 0) {
      unwiredHookDirs.push({
        path: at || "./",
        hook_files: hookFiles,
        ...provenance,
      });
      continue;
    }
    const split = splitHookFiles(hookFiles);
    frameworks.push({
      name: "git-hooks-dir",
      config_path: at || "./",
      raw_excerpt_length: split.commit.length + split.push.length,
      ...classifyHook(split),
      hook_files: hookFiles,
      wired_by: wiredBy,
      ...provenance,
    });
  }

  return {
    detected: frameworks.length > 0,
    frameworks,
    tools: mergeTools(...frameworks.map((f) => f.tools)),
    compile: mergeCompile(frameworks.map((f) => f.compile)),
    compile_pre_push: mergeCompile(frameworks.map((f) => f.compile_pre_push)),
    pre_push_only: mergePushOnly(frameworks),
    unwired_hook_dirs: unwiredHookDirs,
  };
}

// Concatenate hook scripts (for frameworks whose config is a directory).
export function readHookFiles(paths) {
  return paths.map((p) => readSafe(p) ?? "").join("\n");
}

// CI config discovery. Three providers (GitHub Actions, CircleCI, Bitbucket)
// have a host-enforced canonical path; the rest don't:
//   - GitHub Actions: `.github/workflows/*.yml` (host-enforced).
//   - CircleCI: `.circleci/config.yml` (host-enforced).
//   - Bitbucket Pipelines: `bitbucket-pipelines.yml` at root (host-enforced).
//   - GitLab CI: `.gitlab-ci.yml` is the default, but a project setting can point
//     elsewhere and `include:` pulls YAML from anywhere.
//   - Azure Pipelines: no standard location — `azure-pipelines.yml` is just a
//     convention. Real-world setups (azure-sdk-for-net, dotnet/runtime, etc.)
//     park dozens of pipelines under `eng/`, `eng/pipelines/`, `ci/`, etc.
//   - Jenkins: `Jenkinsfile` at root is convention only — multibranch pipelines
//     scan for arbitrarily-named Jenkinsfiles anywhere in the tree.
// Discovery proceeds in three layers (highest confidence first):
//   1. Canonical paths above.
//   2. Filename patterns anywhere in the tree (Jenkinsfile*, azure-pipelines*.yml,
//      .drone.yml, .woodpecker.yml).
//   3. CI-suggestive directories (`eng/`, `ci/`, `pipelines/`, `.tekton/`,
//      `.buildkite/`, etc.) + content-sniff on the YAML files inside.
//   4. Paths named in the repo's config (config.paths.ci), see detectCiWorkflows.
// Each discovered entry carries a `discovery` field: `canonical`, `filename-pattern`,
// `content-sniff` or `config`. The agent should be more skeptical of the
// heuristic entries; `config` ones the repo vouches for.

export const CANONICAL_CI_PATHS = [
  [".gitlab-ci.yml", "gitlab-ci"],
  [".circleci/config.yml", "circleci"],
  [".circleci/config.yaml", "circleci"],
  ["azure-pipelines.yml", "azure-pipelines"],
  ["azure-pipelines.yaml", "azure-pipelines"],
  ["Jenkinsfile", "jenkins"],
  ["bitbucket-pipelines.yml", "bitbucket-pipelines"],
  [".drone.yml", "drone"],
  [".woodpecker.yml", "woodpecker"],
  [".woodpecker.yaml", "woodpecker"],
];

// Filename patterns matched anywhere in the repo tree. Each entry: regex + provider.
export const CI_FILENAME_PATTERNS = [
  { re: /^Jenkinsfile($|[._-])/i, provider: "jenkins" },
  { re: /^azure[-_]?pipelines?.*\.ya?ml$/i, provider: "azure-pipelines" },
];

// Directories that strongly suggest CI configs live inside; YAML files under
// these get content-sniffed.
export const CI_HINT_DIRS = [
  "ci",
  "pipelines",
  "build/pipelines",
  // Microsoft's repo layout (azure-sdk-for-*): eng/pipelines, plus the
  // eng/common copy shared across those repos.
  "eng/pipelines",
  "eng/common/pipelines",
  ".azure-pipelines",
  ".azuredevops",
  "tekton",
  ".tekton",
  ".buildkite",
  ".woodpecker",
];

// Content-sniff a YAML file for distinguishing markers. Returns provider name
// or null. Markers are conservative — high-confidence only. Order matters:
// most-specific markers first so an ambiguous-looking Azure Pipelines doesn't
// get classified as something else.
export function sniffCiYaml(content) {
  if (!content) return null;
  // Tekton / Argo — distinctive apiVersion strings.
  if (/^apiVersion:\s*tekton\.dev/m.test(content)) return "tekton";
  if (/^apiVersion:\s*argoproj\.io/m.test(content)) return "argo-workflows";
  // GitHub Actions misplaced outside .github/workflows/. `on:` + `runs-on:` is
  // the unmistakable pair.
  if (
    /^(?:on|"on"|'on'|true)\s*:/m.test(content) &&
    /\bruns-on\s*:/.test(content)
  )
    return "github-actions";
  // Azure Pipelines: `pool:` + `vmImage:` / `vmName:` is unique to ADO.
  if (/^pool\s*:/m.test(content) && /(vmImage|vmName)\s*:/.test(content))
    return "azure-pipelines";
  // Azure Pipelines without `pool:` — fall back to trigger:/pr:/stages: + steps/tasks
  // structure, but only when GH Actions markers are absent.
  const hasOn = /^(?:on|"on"|'on'|true)\s*:/m.test(content);
  const hasRunsOn = /\bruns-on\s*:/.test(content);
  if (!hasOn && !hasRunsOn) {
    const azureMarkers =
      /^trigger\s*:/m.test(content) ||
      /^pr\s*:/m.test(content) ||
      /^stages\s*:/m.test(content) ||
      /^extends\s*:/m.test(content);
    const azureSubstance =
      /\bsteps\s*:/.test(content) ||
      /\bjobs\s*:/.test(content) ||
      /\btemplate\s*:/.test(content);
    if (azureMarkers && azureSubstance) return "azure-pipelines";
  }
  return null;
}

// Pipeline files kept beside each package (azure-sdk's `sdk/<service>/ci.yml`),
// at any depth. Accepted only when sniffCiYaml confirms a provider that runs
// pipeline files from any path (GitHub, GitLab and CircleCI run only their own
// locations), never under example, fixture or vendored dirs, and at most
// PER_PACKAGE_CI_LIMIT are read, so huge monorepos stay fast.
const PER_PACKAGE_CI_RE = /(?:^|\/)(?:ci|[^/]+-pipelines?)\.ya?ml$/i;
// What makes a per-package file a pipeline someone runs, not a template or a
// deploy manifest: an Azure entry file has a trigger, PR, schedule, pool or
// top-level extends (a bare `stages:` file is a template); an Argo file is a
// Workflow kind, not an Argo CD Application.
const ANY_PATH_PROVIDERS = {
  "azure-pipelines": /^(?:trigger|pr|schedules|pool|extends)\s*:/m,
  "argo-workflows":
    /^kind:\s*["']?(?:Workflow|WorkflowTemplate|ClusterWorkflowTemplate|CronWorkflow)["']?\s*$/m,
  tekton: /./,
};
export const PER_PACKAGE_CI_LIMIT = 200;

// Walk the repo for non-canonical CI configs. Returns entries shaped like
// canonical ones but with `discovery: "filename-pattern" | "content-sniff"`.
// Walk scope is bounded: top-level for filename patterns, the curated
// CI_HINT_DIRS list at depth 4, and per-package pipeline names among tracked
// files. This avoids scanning entire large monorepos.
export function discoverNonCanonicalCi(canonicalPaths) {
  const canonical = new Set(canonicalPaths.map(toPosix));
  const seen = new Set(canonical);
  const out = [];

  const recordHit = (path, provider, discovery) => {
    const posix = toPosix(path);
    if (seen.has(posix)) return;
    if (!isFile(posix)) return;
    seen.add(posix);
    out.push({
      provider,
      path: posix,
      line_count: lineCount(posix),
      tools: classifyTools(ciText(posix, provider)),
      discovery,
    });
  };

  // 1. Top-level filename patterns (Jenkinsfile.release, azure-pipelines-ci.yml, etc.)
  try {
    for (const name of listDir(".")) {
      for (const fp of CI_FILENAME_PATTERNS) {
        if (fp.re.test(name)) recordHit(name, fp.provider, "filename-pattern");
      }
    }
  } catch {
    /* ignore */
  }

  // 2. CI-suggestive directories: walk each, classify by filename then by content.
  for (const dir of CI_HINT_DIRS) {
    if (!isDir(dir)) continue;
    const paths = walk(dir, 4);
    for (const p of paths) {
      const name = p.split("/").pop();
      // Filename pattern check first (e.g. eng/Jenkinsfile.release).
      const fp = CI_FILENAME_PATTERNS.find((fp) => fp.re.test(name));
      if (fp) {
        recordHit(p, fp.provider, "filename-pattern");
        continue;
      }
      if (!/\.ya?ml$/i.test(name)) continue;
      const content = readSafe(p) ?? "";
      const sniffed = sniffCiYaml(content);
      if (sniffed) recordHit(p, sniffed, "content-sniff");
    }
  }

  // 3. Per-package pipeline files anywhere, confirmed by content.
  const candidates = allTrackedFiles().filter(
    (p) =>
      PER_PACKAGE_CI_RE.test(p) &&
      !seen.has(p) &&
      !EXAMPLE_DIR_RE.test(p) &&
      !underAny(p, FIXTURE) &&
      !underAny(p, VENDORED),
  );
  for (const p of candidates.slice(0, PER_PACKAGE_CI_LIMIT)) {
    const content = readSafe(p) ?? "";
    const sniffed = sniffCiYaml(content);
    if (ANY_PATH_PROVIDERS[sniffed]?.test(content))
      recordHit(p, sniffed, "content-sniff");
  }

  return out;
}

// Provider of a CI file the config names, which may have any name or content:
// GitHub Actions under .github/workflows/, then a root canonical filename
// (`ci/.gitlab-ci.yml`) or filename pattern, then content (sniffCiYaml, plus
// GitLab's `script:` jobs and Jenkins' `pipeline {`), else "unknown".
export function configuredCiProvider(path, content = "") {
  if (/^\.github\/workflows\/[^/]+\.ya?ml$/i.test(path))
    return "github-actions";
  const name = path.split("/").pop();
  const byName =
    CANONICAL_CI_PATHS.find(
      ([p]) => !p.includes("/") && p.toLowerCase() === name.toLowerCase(),
    )?.[1] ?? CI_FILENAME_PATTERNS.find((fp) => fp.re.test(name))?.provider;
  if (byName) return byName;
  const sniffed = sniffCiYaml(content);
  if (sniffed) return sniffed;
  if (
    /^\s+script\s*:/m.test(content) &&
    /^(?:stages|include|default|workflow)\s*:|^\s+(?:stage|image)\s*:/m.test(
      content,
    )
  )
    return "gitlab-ci";
  if (/^\s*pipeline\s*\{/m.test(content)) return "jenkins";
  return "unknown";
}

// Files under the config's CI paths: a file as given; a directory read like
// `.github/workflows/`, i.e. every YAML file and Jenkinsfile in it (depth 4).
function configuredCiFiles(paths) {
  const out = [];
  for (const p of paths) {
    if (isFile(p)) out.push(toPosix(p));
    else if (isDir(p)) {
      for (const f of walk(p, 4)) {
        const name = f.split("/").pop();
        if (
          /\.ya?ml$/i.test(name) ||
          CI_FILENAME_PATTERNS.some((fp) => fp.re.test(name))
        )
          out.push(f);
      }
    }
  }
  return [...new Set(out)];
}

// Detect CI workflows and the tools they invoke across canonical and
// non-canonical locations (see `discoverNonCanonicalCi` above). `ci` is
// config.paths.ci: its files join the result with `discovery: "config"`, and
// with `replace` they are the whole result.
export function detectCiWorkflows({ ci } = {}) {
  const workflows = [];
  const otherProviders = [];
  const entry = (path, provider, discovery) => ({
    provider,
    path: toPosix(path),
    line_count: lineCount(path),
    tools: classifyTools(ciText(toPosix(path), provider)),
    discovery,
  });

  if (!ci?.replace) {
    const ghDir = ".github/workflows";
    if (isDir(ghDir)) {
      try {
        for (const name of listDir(ghDir)) {
          if (!/\.(ya?ml)$/i.test(name)) continue;
          const file = `${ghDir}/${name}`;
          if (isFile(file))
            workflows.push(entry(file, "github-actions", "canonical"));
        }
      } catch {
        /* ignore */
      }
    }

    for (const [path, provider] of CANONICAL_CI_PATHS) {
      if (isFile(path)) otherProviders.push(entry(path, provider, "canonical"));
    }

    // Heuristic discovery for non-canonical locations.
    const canonicalPaths = [
      ...workflows.map((w) => w.path),
      ...otherProviders.map((w) => w.path),
    ];
    const discovered = discoverNonCanonicalCi(canonicalPaths);
    // A discovered file that another CI file includes is a template, not a
    // pipeline: its tools are already credited to the file including it.
    const included = new Set(
      [...workflows, ...otherProviders, ...discovered].flatMap((w) =>
        ciIncludedFiles(w.path, w.provider),
      ),
    );
    otherProviders.push(...discovered.filter((w) => !included.has(w.path)));
  }

  // Configured paths; a file the built-in discovery already found keeps its entry.
  const seen = new Set([...workflows, ...otherProviders].map((w) => w.path));
  for (const path of configuredCiFiles(ci?.paths ?? [])) {
    if (seen.has(path)) continue;
    const provider = configuredCiProvider(path, readSafe(path) ?? "");
    const ghWorkflow =
      provider === "github-actions" &&
      /^\.github\/workflows\/[^/]+$/.test(path);
    (ghWorkflow ? workflows : otherProviders).push(
      entry(path, provider, "config"),
    );
  }

  const all = [...workflows, ...otherProviders];
  return {
    detected: all.length > 0,
    github_actions_workflow_count: workflows.length,
    workflows,
    other_provider_files: otherProviders,
    tools: mergeTools(...all.map((w) => w.tools)),
    discovery_counts: {
      canonical: all.filter((w) => w.discovery === "canonical").length,
      filename_pattern: all.filter((w) => w.discovery === "filename-pattern")
        .length,
      content_sniff: all.filter((w) => w.discovery === "content-sniff").length,
      config: all.filter((w) => w.discovery === "config").length,
    },
    // GitHub reusable workflows in other repos that these files call: read
    // ones are already in each caller's tools; unread ones make the CI checks'
    // Fail and Partial verdicts candidates (lib/verdicts.mjs).
    remote_workflows: remoteWorkflowFacts(),
  };
}

// Agent-tool hooks per harness. Each hook is classified by event and matcher:
//   edit        — runs after the agent edits a file (format/lint-on-edit)
//   pre_commit  — runs before the agent's shell `git commit`
//   end_of_turn — runs when the agent finishes a turn
//   other       — anything else (context injection, logging, notifications)
// Sources: Claude Code `.claude/settings*.json` `hooks`, Cursor
// `.cursor/hooks.json`, Gemini CLI `.gemini/settings.json` `hooks`, Windsurf
// `.devin/hooks.json` or legacy `.windsurf/hooks.json` (Cascade hooks) and aider `.aider.conf.yml`
// `lint-cmd` / `test-cmd` (aider runs them after every edit).
const EDIT_TOOL_RE =
  /\b(Edit|Write|MultiEdit|NotebookEdit|write_file|replace|edit_file|edit)\b/i;
const SHELL_TOOL_RE = /\b(Bash|run_shell_command|shell)\b/i;
const GIT_COMMIT_RE = /git\s+commit|pre-?commit/i;
const anyTool = (m) => m === "" || m === "*" || m === ".*";

// Per source: harness, path, the key holding the event map, and
// (event, matcher, command text) -> kind.
const HOOK_SOURCES = [
  ...[".claude/settings.json", ".claude/settings.local.json"].map((path) => ({
    harness: "claude-code",
    path,
    key: "hooks",
    kind: (ev, m, cmd) => {
      if (ev === "PostToolUse" && (anyTool(m) || EDIT_TOOL_RE.test(m)))
        return "edit";
      if (
        ev === "PreToolUse" &&
        (anyTool(m) || SHELL_TOOL_RE.test(m)) &&
        GIT_COMMIT_RE.test(`${m}\n${cmd}`)
      )
        return "pre_commit";
      if (ev === "Stop" || ev === "SubagentStop") return "end_of_turn";
      return "other";
    },
  })),
  {
    harness: "cursor",
    path: ".cursor/hooks.json",
    key: "hooks",
    kind: (ev, m, cmd) => {
      if (/^after(Tab)?FileEdit$/.test(ev)) return "edit";
      if (ev === "beforeShellExecution" && GIT_COMMIT_RE.test(`${m}\n${cmd}`))
        return "pre_commit";
      if (ev === "stop") return "end_of_turn";
      return "other";
    },
  },
  {
    harness: "gemini",
    path: ".gemini/settings.json",
    key: "hooks",
    kind: (ev, m, cmd) => {
      if (ev === "AfterTool" && (anyTool(m) || EDIT_TOOL_RE.test(m)))
        return "edit";
      if (
        ev === "BeforeTool" &&
        (anyTool(m) || SHELL_TOOL_RE.test(m)) &&
        GIT_COMMIT_RE.test(`${m}\n${cmd}`)
      )
        return "pre_commit";
      if (ev === "AfterAgent") return "end_of_turn";
      return "other";
    },
  },
  // Windsurf (Devin Desktop) Cascade hooks: `.devin/hooks.json` at the
  // workspace root, else the legacy `.windsurf/hooks.json` when the new file
  // is absent or defines no hooks. Entries are `{ command }`, no matcher.
  // https://docs.devin.ai/desktop/cascade/hooks
  ...[".devin/hooks.json", ".windsurf/hooks.json"].map((path, i) => ({
    harness: "windsurf",
    path,
    key: "hooks",
    legacy: i === 1,
    kind: (ev, m, cmd) => {
      if (ev === "post_write_code") return "edit";
      if (ev === "pre_run_command" && GIT_COMMIT_RE.test(cmd))
        return "pre_commit";
      if (
        ev === "post_cascade_response" ||
        ev === "post_cascade_response_with_transcript"
      )
        return "end_of_turn";
      return "other";
    },
  })),
];

// Hook command text plus the repo scripts it calls (`.claude/hooks/x.sh`,
// `$CLAUDE_PROJECT_DIR/scripts/x`), so a script named or containing
// `git commit` classifies.
function hookCommandText(cmd) {
  let text = cmd;
  for (const m of cmd.matchAll(
    /(?:\$\{?\w*PROJECT_DIR\}?"?\/)?((?:\.?[\w-]+\/)+[\w.-]+)/g,
  )) {
    if (isFile(m[1])) text += "\n" + (readSafe(m[1]) ?? "").slice(0, 65536);
  }
  return text;
}

// [{ event, matcher, commands[] }] from an event map. Entries are either
// `{ matcher, hooks: [{ command }] }` (Claude, Gemini) or `{ command }`.
function hookEntries(events) {
  const out = [];
  for (const [event, list] of Object.entries(events)) {
    for (const e of Array.isArray(list) ? list : [list]) {
      if (!e || typeof e !== "object") continue;
      const nested = Array.isArray(e.hooks) ? e.hooks : [];
      const commands = [e.command, ...nested.map((h) => h?.command)].filter(
        (c) => typeof c === "string",
      );
      out.push({
        event,
        matcher: typeof e.matcher === "string" ? e.matcher : "",
        commands,
      });
    }
  }
  return out;
}

// aider: `lint-cmd` runs after each edit (auto-lint defaults on); `test-cmd`
// does when `auto-test: true`.
function aiderHooks() {
  const path = [".aider.conf.yml", ".aider.conf.yaml"].find(isTracked);
  if (!path) return [];
  const text = readSafe(path) ?? "";
  const val = (k) =>
    text.match(new RegExp(`^${k}\\s*:\\s*(.*)$`, "m"))?.[1]?.trim() ?? null;
  const out = [];
  if (val("lint-cmd") && val("auto-lint") !== "false")
    out.push({
      harness: "aider",
      path,
      event: "lint-cmd",
      matcher: "",
      kind: "edit",
    });
  if (val("test-cmd") && val("auto-test") === "true")
    out.push({
      harness: "aider",
      path,
      event: "test-cmd",
      matcher: "",
      kind: "edit",
    });
  return out;
}

export function detectAgentHooks() {
  const files = [];
  const hooks = [];
  for (const src of HOOK_SOURCES) {
    if (!isTracked(src.path)) continue;
    const parsed = parseJsonc(readSafe(src.path) ?? "");
    const events =
      parsed && parsed[src.key] && typeof parsed[src.key] === "object"
        ? parsed[src.key]
        : {};
    // A legacy file is read only when the newer one for its harness added none.
    if (src.legacy && hooks.some((h) => h.harness === src.harness)) continue;
    let hookCount = 0;
    for (const { event, matcher, commands } of hookEntries(events)) {
      hookCount++;
      const kind = src.kind(
        event,
        matcher,
        commands.map(hookCommandText).join("\n"),
      );
      hooks.push({
        harness: src.harness,
        path: src.path,
        event,
        matcher,
        kind,
      });
    }
    // `files` keeps its Claude-only shape for existing consumers.
    if (src.harness === "claude-code") {
      files.push({
        path: src.path,
        exists: true,
        parse_ok: parsed !== null,
        has_hooks: Object.keys(events).length > 0,
        hook_events: Object.keys(events),
        hook_count: hookCount,
      });
    }
  }
  hooks.push(...aiderHooks());
  const byHarness = {};
  for (const h of hooks) {
    const e = (byHarness[h.harness] ??= { paths: [], kinds: [] });
    if (!e.paths.includes(h.path)) e.paths.push(h.path);
    if (!e.kinds.includes(h.kind)) e.kinds.push(h.kind);
  }
  return {
    detected: files.some((f) => f.has_hooks),
    files,
    hooks,
    by_harness: byHarness,
  };
}

// Discover test directories and smoke/e2e indicators. This is signal for
// judgment checks pre-commit-framework and pre-commit-lint; the agent reads files to confirm. `files` adds
// test files found by per-ecosystem naming convention anywhere in the tree.
export function detectTests() {
  const TEST_DIR_NAMES = ["tests", "test", "__tests__", "spec", "specs"];
  const E2E_DIR_NAMES = [
    "e2e",
    "cypress",
    "playwright",
    "integration",
    "integration-tests",
    "tests/e2e",
    "tests/integration",
    "test/e2e",
    "test/integration",
  ];
  const SMOKE_DIR_NAMES = [
    "smoke",
    "tests/smoke",
    "test/smoke",
    "smoke-tests",
    "smoketest",
    "smoketests",
  ];

  const testDirs = [];
  const e2eDirs = [];
  const smokeDirs = [];

  // Top-level scan
  let topEntries = [];
  try {
    topEntries = listDir(".", { withFileTypes: true });
  } catch {
    /* ignore */
  }
  for (const e of topEntries) {
    if (!e.isDirectory()) continue;
    if (e.name.startsWith(".")) continue;
    if (e.name === "node_modules" || e.name === "vendor") continue;
    const lower = e.name.toLowerCase();
    if (TEST_DIR_NAMES.includes(lower)) testDirs.push(toPosix(e.name));
    if (E2E_DIR_NAMES.includes(lower)) e2eDirs.push(toPosix(e.name));
    if (SMOKE_DIR_NAMES.includes(lower)) smokeDirs.push(toPosix(e.name));
  }

  // One level deeper inside detected test dirs
  for (const td of [...testDirs]) {
    let inner;
    try {
      inner = listDir(td, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of inner) {
      if (!e.isDirectory()) continue;
      const lower = e.name.toLowerCase();
      const full = `${td}/${e.name}`;
      if (E2E_DIR_NAMES.includes(lower) || lower === "e2e")
        e2eDirs.push(toPosix(full));
      if (SMOKE_DIR_NAMES.includes(lower) || lower === "smoke")
        smokeDirs.push(toPosix(full));
    }
  }

  return {
    test_directories: [...new Set(testDirs)],
    e2e_directories: [...new Set(e2eDirs)],
    smoke_directories: [...new Set(smokeDirs)],
    files: detectTestFiles(),
  };
}

// Signals that the app itself is started and probed (Check smoke-tests), from tracked
// files plus the CI configs already discovered. File reads are capped.
const PLAYWRIGHT_RE = /^playwright(\.[\w-]+)?\.config\.[cm]?[jt]s$/;
const CYPRESS_RE = /^cypress(\.config\.[cm]?[jt]s|\.json)$/;
const DOCKERFILE_RE =
  /^(Dockerfile|Containerfile)(\.[\w.-]+)?$|\.(Dockerfile|Containerfile)$/;
const COMPOSE_RE = /^(docker-)?compose(\.[\w-]+)?\.ya?ml$/;
const SMOKE_FILE_RE = /smoke/i;
const SMOKE_CODE_RE =
  /\.(m?[jt]sx?|cjs|py|go|rs|java|kt|scala|cs|fs|rb|php|exs?|swift|c|cc|cpp|zig|sh|bash|bats|ps1)$/i;
const CI_PROBE_RE =
  /^(?!\s*#).*(?:\b(?:wait-on|start-server-and-test|wait-for-it|dockerize[ \t]+-wait)\b|\b(?:curl|wget)\b.*\b(?:localhost|127\.0\.0\.1|0\.0\.0\.0)\b)/;
const SMOKE_LIMITS = { configs: 10, dockerfiles: 20, compose: 10, sample: 5 };

// 1-based line numbers in `text` matching `re`.
function matchingLines(text, re) {
  const out = [];
  (text ?? "").split(/\r?\n/).forEach((l, i) => {
    if (re.test(l)) out.push(i + 1);
  });
  return out;
}

// Commands in AGENTS.md / the dev guides: an explicit smoke command, or a way
// to start the app (documented but not self-verifying).
export const DOC_RUN_PATTERNS = {
  smoke: /`[^`]*smoke[^`]*`|smoke[- ]?test.*`[^`]+`/i,
  run: /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:start|dev|serve|preview)\b|\bzig\s+build\s+run\b|\bcargo\s+run\b|\bgo\s+run\b|\bdocker[ -]compose\s+up\b|\bmake\s+(?:run|serve|start|dev)\b|spring-boot:run|\bbootRun\b|\bdotnet\s+run\b|\bflask\s+run\b|\buvicorn\s|\brails\s+s(?:erver)?\b|\bphx\.server\b|\bnode\s+dist\//,
};

export function detectSmokeSignals(ci, agentsName = null, paths = {}) {
  const playwright = [];
  const cypress = [];
  const dockerfiles = [];
  const compose = [];
  const smokeFiles = [];
  for (const p of allTrackedFiles()) {
    const name = p.slice(p.lastIndexOf("/") + 1);
    if (PLAYWRIGHT_RE.test(name)) playwright.push(p);
    else if (CYPRESS_RE.test(name)) cypress.push(p);
    else if (DOCKERFILE_RE.test(name)) dockerfiles.push(p);
    else if (COMPOSE_RE.test(name)) compose.push(p);
    if (SMOKE_FILE_RE.test(name) && SMOKE_CODE_RE.test(name))
      smokeFiles.push(p);
  }
  const healthchecks = [];
  for (const p of dockerfiles.slice(0, SMOKE_LIMITS.dockerfiles)) {
    for (const n of matchingLines(readSafe(p), /^\s*HEALTHCHECK\s+(?!NONE)/i))
      healthchecks.push(`${p}:${n}`);
  }
  for (const p of compose.slice(0, SMOKE_LIMITS.compose)) {
    for (const n of matchingLines(readSafe(p), /^\s+healthcheck\s*:/))
      healthchecks.push(`${p}:${n}`);
  }
  const ciProbes = [];
  for (const w of [...ci.workflows, ...ci.other_provider_files]) {
    for (const n of matchingLines(readSafe(w.path), CI_PROBE_RE))
      ciProbes.push(`${w.path}:${n}`);
  }
  return {
    playwright_configs: playwright
      .slice(0, SMOKE_LIMITS.configs)
      .map((path) => ({
        path,
        web_server: /\bwebServer\s*:/.test(readSafe(path) ?? ""),
      })),
    cypress_configs: cypress.slice(0, SMOKE_LIMITS.configs),
    healthchecks: healthchecks.slice(0, SMOKE_LIMITS.sample),
    smoke_test_files: {
      count: smokeFiles.length,
      sample: smokeFiles.slice(0, SMOKE_LIMITS.sample),
    },
    ci_probes: ciProbes.slice(0, SMOKE_LIMITS.sample),
    doc_commands: (() => {
      // Run commands come from tight-loops.apps[].run.start_commands, the
      // detector Check hands-on-run-path uses, so Checks smoke-tests and hands-on-run-path agree.
      const hits = scanLines(
        agentDocFiles(agentsName, { devOnly: true, paths }),
        { smoke: DOC_RUN_PATTERNS.smoke },
        3,
      );
      const at = (h) => ({ file: h.file, line: h.line, text: h.text });
      return { smoke: hits.smoke.map(at) };
    })(),
  };
}

// `paths` is config.paths; its `ci` and `hooks` entries reach the detectors.
export function buildGuardrails(agentsName = null, { paths = {} } = {}) {
  const preCommit = detectPreCommit({ hooks: paths.hooks });
  const ci = detectCiWorkflows({ ci: paths.ci });
  const agentHooks = detectAgentHooks();
  const tests = {
    ...detectTests(),
    smoke_signals: detectSmokeSignals(ci, agentsName, paths),
  };

  // Coverage matrix: for each tool category, which "sides" of the
  // pre-commit/CI defense-in-depth split cover it?
  const coverage = {};
  for (const cat of ["lint", "format", "typecheck", "test"]) {
    coverage[cat] = {
      pre_commit: (preCommit.tools[cat] || []).length > 0,
      ci: (ci.tools[cat] || []).length > 0,
    };
  }

  return {
    pre_commit: preCommit,
    ci_workflows: ci,
    agent_hooks: agentHooks,
    tests,
    coverage,
  };
}
