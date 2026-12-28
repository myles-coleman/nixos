import { lstatSync, readlinkSync } from "node:fs";
import { posix } from "node:path";
import { notSource } from "./not-source.mjs";
import { isFile, listDir, readSafe, trackedFiles } from "./utils.mjs";
import { currentContext } from "../runtime/context.mjs";
import { parseJsonc } from "./jsonc.mjs";
import {
  agentsMdLoadedIn,
  packageInstructionSetup,
  packageRow,
} from "./agents-md.mjs";

// ── Repo inventory: stack-agnostic facts shared across sections ─────────────
//
// Everything here reads `trackedFiles()` (one cached `git ls-files -z`) instead
// of walking the tree, so it stays fast on 150k-file repos. Config files are
// parsed with small line-based readers (no YAML/TOML library); see each parser
// for its limits. Like the rest of the script: high confidence, not maximal
// recall.
//
// Note: utils.mjs imports detectTaskRunners from here (circular). Keep this
// module's top level free of calls into utils.mjs.

// Per-ecosystem data. `manifests` entries are basenames or `*.ext` patterns;
// `project_markers` (default: manifests) are the files that mark a project
// root. `typecheck` is "compiler" when the build itself type-checks, "optional"
// when a separate checker exists (mypy, tsc, sorbet…), "none" otherwise.
// `by_extension` ecosystems are detected from source files even without a
// manifest (C/C++, shell, Terraform rarely have one).
// For Checks pre-commit-lint, pre-commit-type-check, pre-commit-format and pre-commit-unit-tests (lib/checks/lib/pre-commit): `linter`,
// `formatter` and `typechecker` name a well-known tool, for N/A logic and
// remediation hints (Zig has no common linter); `lint_tools` are the lint
// tools tied to this ecosystem.
export const ECOSYSTEMS = {
  node: {
    languages: ["JavaScript", "TypeScript"],
    manifests: ["package.json", "deno.json", "deno.jsonc"],
    lockfiles: [
      "package-lock.json",
      "npm-shrinkwrap.json",
      "yarn.lock",
      "pnpm-lock.yaml",
      "bun.lock",
      "bun.lockb",
      "deno.lock",
    ],
    typecheck: "optional",
    dep_audit_tools: ["npm audit", "yarn audit", "pnpm audit", "osv-scanner"],
    linter: "eslint",
    formatter: "prettier",
    typechecker: "tsc --noEmit",
    lint_tools: ["eslint", "biome lint", "biome check", "oxlint", "stylelint"],
  },
  python: {
    languages: ["Python"],
    manifests: [
      "pyproject.toml",
      "setup.py",
      "setup.cfg",
      "requirements.txt",
      "Pipfile",
    ],
    project_markers: ["pyproject.toml", "setup.py", "Pipfile"],
    lockfiles: ["poetry.lock", "uv.lock", "Pipfile.lock", "pdm.lock"],
    typecheck: "optional",
    dep_audit_tools: ["pip-audit", "safety", "osv-scanner"],
    linter: "ruff",
    formatter: "ruff format",
    typechecker: "mypy or pyright",
    lint_tools: ["ruff", "ruff check", "flake8", "pylint"],
  },
  go: {
    languages: ["Go"],
    manifests: ["go.mod"],
    lockfiles: ["go.sum"],
    typecheck: "compiler",
    dep_audit_tools: ["govulncheck", "osv-scanner"],
    linter: "golangci-lint",
    formatter: "gofmt",
    typechecker: "go vet",
    lint_tools: ["golangci-lint", "revive", "go vet", "staticcheck"],
  },
  rust: {
    languages: ["Rust"],
    manifests: ["Cargo.toml"],
    lockfiles: ["Cargo.lock"],
    typecheck: "compiler",
    dep_audit_tools: ["cargo audit", "cargo deny", "osv-scanner"],
    linter: "clippy",
    formatter: "rustfmt",
    typechecker: "cargo check",
    lint_tools: ["clippy"],
  },
  jvm: {
    languages: ["Java", "Kotlin", "Scala", "Groovy"],
    manifests: ["pom.xml", "build.gradle", "build.gradle.kts", "build.sbt"],
    lockfiles: ["gradle.lockfile"],
    typecheck: "compiler",
    dep_audit_tools: ["dependency-check", "osv-scanner"],
    linter: "checkstyle",
    formatter: "spotless",
    typechecker: "the Maven/Gradle compile",
    lint_tools: ["checkstyle", "ktlint", "detekt", "pmd"],
  },
  dotnet: {
    languages: ["C#", "F#", "Visual Basic"],
    manifests: ["*.csproj", "*.fsproj", "*.vbproj"],
    lockfiles: ["packages.lock.json"],
    typecheck: "compiler",
    dep_audit_tools: ["dotnet list package --vulnerable"],
    linter: "dotnet format analyzers",
    formatter: "dotnet format",
    typechecker: "dotnet build",
  },
  ruby: {
    languages: ["Ruby"],
    manifests: ["Gemfile", "*.gemspec"],
    lockfiles: ["Gemfile.lock"],
    typecheck: "optional",
    dep_audit_tools: ["bundler-audit", "bundle audit"],
    linter: "rubocop",
    formatter: "rubocop",
    typechecker: "sorbet",
    lint_tools: ["rubocop"],
  },
  php: {
    languages: ["PHP"],
    manifests: ["composer.json"],
    lockfiles: ["composer.lock"],
    typecheck: "optional",
    dep_audit_tools: ["composer audit"],
    linter: "phpcs",
    formatter: "php-cs-fixer",
    typechecker: "phpstan",
  },
  elixir: {
    languages: ["Elixir", "Erlang"],
    manifests: ["mix.exs", "rebar.config"],
    lockfiles: ["mix.lock", "rebar.lock"],
    typecheck: "optional",
    dep_audit_tools: ["mix hex.audit", "mix deps.audit"],
    linter: "credo",
    formatter: "mix format",
    typechecker: "dialyzer",
    lint_tools: ["credo"],
  },
  swift: {
    languages: ["Swift", "Objective-C"],
    manifests: ["Package.swift", "Podfile"],
    lockfiles: ["Package.resolved", "Podfile.lock"],
    typecheck: "compiler",
    dep_audit_tools: [],
    linter: "swiftlint",
    formatter: "swift-format",
    typechecker: "swift build",
    lint_tools: ["swiftlint"],
  },
  cpp: {
    languages: ["C", "C++"],
    manifests: [
      "CMakeLists.txt",
      "meson.build",
      "conanfile.txt",
      "conanfile.py",
      "vcpkg.json",
    ],
    lockfiles: ["conan.lock"],
    typecheck: "compiler",
    dep_audit_tools: [],
    by_extension: true,
    linter: "clang-tidy",
    formatter: "clang-format",
    typechecker: "the build",
    lint_tools: ["clang-tidy", "cppcheck"],
  },
  zig: {
    languages: ["Zig"],
    manifests: ["build.zig", "build.zig.zon"],
    project_markers: ["build.zig"],
    lockfiles: [],
    typecheck: "compiler",
    dep_audit_tools: [],
    formatter: "zig fmt",
    typechecker: "zig build",
  },
  terraform: {
    languages: ["Terraform"],
    manifests: [],
    lockfiles: [".terraform.lock.hcl"],
    typecheck: "none",
    dep_audit_tools: [],
    by_extension: true,
    linter: "tflint",
    formatter: "terraform fmt",
    lint_tools: ["tflint"],
  },
  shell: {
    languages: ["Shell"],
    manifests: [],
    lockfiles: [],
    typecheck: "none",
    dep_audit_tools: [],
    by_extension: true,
    linter: "shellcheck",
    formatter: "shfmt",
    lint_tools: ["shellcheck"],
  },
};

// Extension -> language. `MARKUP` languages are counted in the inventory but
// never chosen as `primary_language`. Data formats (JSON, YAML, XML…) are not
// counted at all: they dominate SDK repos without saying anything about the stack.
export const LANGUAGE_BY_EXT = {
  js: "JavaScript",
  mjs: "JavaScript",
  cjs: "JavaScript",
  jsx: "JavaScript",
  ts: "TypeScript",
  tsx: "TypeScript",
  mts: "TypeScript",
  cts: "TypeScript",
  py: "Python",
  pyi: "Python",
  go: "Go",
  rs: "Rust",
  java: "Java",
  kt: "Kotlin",
  kts: "Kotlin",
  scala: "Scala",
  groovy: "Groovy",
  cs: "C#",
  fs: "F#",
  vb: "Visual Basic",
  rb: "Ruby",
  php: "PHP",
  ex: "Elixir",
  exs: "Elixir",
  erl: "Erlang",
  swift: "Swift",
  m: "Objective-C",
  mm: "Objective-C",
  c: "C",
  h: "C",
  cc: "C++",
  cpp: "C++",
  cxx: "C++",
  hpp: "C++",
  hh: "C++",
  hxx: "C++",
  zig: "Zig",
  tf: "Terraform",
  tfvars: "Terraform",
  hcl: "HCL",
  sh: "Shell",
  bash: "Shell",
  zsh: "Shell",
  ps1: "PowerShell",
  psm1: "PowerShell",
  dart: "Dart",
  lua: "Lua",
  r: "R",
  jl: "Julia",
  clj: "Clojure",
  cljs: "Clojure",
  hs: "Haskell",
  ml: "OCaml",
  nix: "Nix",
  sql: "SQL",
  proto: "Protocol Buffers",
  vue: "Vue",
  svelte: "Svelte",
  md: "Markdown",
  mdx: "Markdown",
  rst: "reStructuredText",
  html: "HTML",
  htm: "HTML",
  css: "CSS",
  scss: "CSS",
  sass: "CSS",
  less: "CSS",
};
export const MARKUP = new Set(["Markdown", "reStructuredText", "HTML", "CSS"]);

// Vendored code is excluded from every scan; fixture/test-data dirs are also
// excluded from markers, configs and tests (their package.json etc. are test
// inputs). Substring checks, not regex alternation: this runs on every path.
export const VENDORED = [
  "node_modules/",
  "vendor/",
  "third_party/",
  "bower_components/",
];
export const FIXTURE = [
  "testdata/",
  "fixtures/",
  "__fixtures__/",
  "test-fixtures/",
];
export function underAny(p, dirs) {
  for (const d of dirs) {
    const i = p.indexOf(d);
    if (i === 0 || (i > 0 && p.charCodeAt(i - 1) === 47) /* / */) return true;
  }
  return false;
}

const LIMITS = {
  manifests: 20,
  languages: 15,
  projects: 200,
  runnerDirs: 50,
  workspaces: 25,
  members: 50,
};

// ── small path helpers ───────────────────────────────────────────────────────

const base = (p) => p.slice(p.lastIndexOf("/") + 1);
const dirOf = (p) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : ".");
const inDir = (dir, name) => (dir === "." ? name : `${dir}/${name}`);
const depth = (dir) => (dir === "." ? 0 : dir.split("/").length);

function trackedSet() {
  const c = currentContext();
  if (!c.invTrackedSet) c.invTrackedSet = new Set(trackedFiles());
  return c.invTrackedSet;
}

// Tracked paths split once: `tracked` drops vendored dirs, `code` also drops
// files that aren't the repo's source (not-source.mjs), `clean` also drops
// fixture dirs. The dir decision is memoized per directory (far fewer than
// files).
function scanFiles() {
  const c = currentContext();
  if (c.invScan) return c.invScan;
  c.invScan = { tracked: [], code: [], clean: [] };
  const byDir = new Map();
  for (const p of trackedFiles()) {
    const dir = p.slice(0, p.lastIndexOf("/") + 1);
    let kind = byDir.get(dir);
    if (kind === undefined) {
      kind = underAny(dir, VENDORED) ? 0 : underAny(dir, FIXTURE) ? 1 : 2;
      byDir.set(dir, kind);
    }
    if (kind === 0) continue;
    c.invScan.tracked.push(p);
    if (notSource(p)) continue;
    c.invScan.code.push(p);
    if (kind > 1) c.invScan.clean.push(p);
  }
  return c.invScan;
}

// Root entries by exact on-disk name, so a case-insensitive filesystem
// doesn't report `makefile` when the file is `Makefile`. Covers untracked
// root files too.
function existsExact(path) {
  if (trackedSet().has(path)) return true;
  if (path.includes("/")) return false;
  const c = currentContext();
  if (!c.invRootNames) {
    try {
      c.invRootNames = new Set(listDir("."));
    } catch {
      c.invRootNames = new Set();
    }
  }
  return c.invRootNames.has(path) && isFile(path);
}

// Glob (workspace member syntax) -> RegExp over posix dir paths.
function globToRe(glob) {
  const g = glob.replace(/^\.\//, "").replace(/\/+$/, "");
  const src = g
    .split(/(\*\*\/?|\*|\?)/)
    .map((part) => {
      if (part === "**/" || part === "**") return "(?:.*/)?";
      if (part === "*") return "[^/]*";
      if (part === "?") return "[^/]";
      return part.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    })
    .join("");
  return new RegExp(`^${src.replace(/\(\?:\.\*\/\)\?$/, ".*")}$`);
}

// ── minimal config readers ───────────────────────────────────────────────────

// Quoted string literals in a TOML value (basic, literal, and triple-quoted).
function tomlStrings(raw) {
  const out = [];
  const re = /"""([\s\S]*?)"""|'''([\s\S]*?)'''|"((?:[^"\\]|\\.)*)"|'([^']*)'/g;
  let m;
  while ((m = re.exec(raw)) !== null) {
    const v =
      m[1] ??
      m[2] ??
      m[4] ??
      m[3].replace(/\\(["\\])/g, "$1").replace(/\\n/g, "\n");
    out.push(v.trim());
  }
  return out;
}

const bracketDelta = (s) => {
  const stripped = s.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, "");
  return (
    (stripped.match(/[[{]/g) || []).length -
    (stripped.match(/[\]}]/g) || []).length
  );
};

// Split a TOML key or table header into parts: `tasks."ci:check".run` ->
// ["tasks", "ci:check", "run"].
function tomlKeyParts(key) {
  return (key.match(/"[^"]*"|'[^']*'|[^.\s]+/g) || []).map((p) =>
    p.replace(/^["']|["']$/g, ""),
  );
}

// Line-based TOML reader. Returns [{ path: [...table, ...key], value }] where
// `value` is the raw right-hand side; multi-line arrays, inline tables and
// triple-quoted strings are joined until they close. Limits: arrays of tables
// (`[[x]]`) are flattened under their header, and brackets inside strings that
// span lines can confuse the balance count.
export function tomlEntries(text) {
  const out = [];
  let table = [];
  const lines = (text ?? "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!t || t.startsWith("#")) continue;
    const h = t.match(/^\[\[?\s*(.+?)\s*\]\]?\s*(?:#.*)?$/);
    if (h && !t.includes("=")) {
      table = tomlKeyParts(h[1]);
      continue;
    }
    const kv = t.match(
      /^((?:"[^"]*"|'[^']*'|[\w-]+)(?:\s*\.\s*(?:"[^"]*"|'[^']*'|[\w-]+))*)\s*=\s*(.*)$/,
    );
    if (!kv) continue;
    let value = kv[2];
    const triple = value.match(/^("""|''')/);
    if (triple) {
      if (value.indexOf(triple[1], 3) === -1) {
        while (++i < lines.length) {
          value += "\n" + lines[i];
          if (lines[i].includes(triple[1])) break;
        }
      }
    } else {
      let bal = bracketDelta(value);
      while (bal > 0 && ++i < lines.length) {
        value += "\n" + lines[i];
        bal += bracketDelta(lines[i]);
      }
    }
    out.push({ path: [...table, ...tomlKeyParts(kv[1])], value: value.trim() });
  }
  return out;
}

const startsWithPath = (path, prefix) => prefix.every((p, i) => path[i] === p);

// Value of `field` inside a TOML inline table, as strings.
function inlineField(raw, field) {
  const m = raw.match(
    new RegExp(
      `(?:^|[{,\\s])${field}\\s*=\\s*(\\[[\\s\\S]*?\\]|"""[\\s\\S]*?"""|"(?:[^"\\\\]|\\\\.)*"|'[^']*')`,
    ),
  );
  return m ? tomlStrings(m[1]) : null;
}

// Collect tasks below a TOML table prefix. Handles all three layouts:
//   name = "cmd" | ["cmd", …]                    (shorthand)
//   name = { run = "cmd", depends = [...] }       (inline table)
//   [prefix.name]  run = "cmd"                    (sub-table / dotted key)
// `bodyFields` supply the body; `depFields` become prerequisites.
function tomlTasks(entries, prefix, bodyFields, depFields = []) {
  const targets = {};
  const deps = {};
  for (const { path, value } of entries) {
    if (path.length <= prefix.length || !startsWithPath(path, prefix)) continue;
    const name = path[prefix.length];
    const rest = path.slice(prefix.length + 1);
    if (rest.length > 1) continue;
    if (!(name in targets)) targets[name] = "";
    const add = (strings) => {
      if (strings?.length)
        targets[name] += (targets[name] ? "\n" : "") + strings.join("\n");
    };
    if (rest.length === 0) {
      if (value.startsWith("{")) {
        for (const f of bodyFields) add(inlineField(value, f));
        for (const f of depFields) {
          const d = inlineField(value, f);
          if (d?.length) deps[name] = [...(deps[name] ?? []), ...d];
        }
      } else add(tomlStrings(value));
    } else if (bodyFields.includes(rest[0])) add(tomlStrings(value));
    else if (depFields.includes(rest[0]))
      deps[name] = [...(deps[name] ?? []), ...tomlStrings(value)];
  }
  return { targets, deps };
}

// INI reader (tox.ini, setup.cfg): section -> key -> value, with indented
// continuation lines joined by "\n". Limits: no interpolation, `;` and `#`
// comments only at line start.
export function iniSections(text) {
  const out = {};
  let section = null;
  let key = null;
  for (const line of (text ?? "").split(/\r?\n/)) {
    if (/^\s*[#;]/.test(line) || !line.trim()) continue;
    const h = line.match(/^\[([^\]]+)\]\s*$/);
    if (h) {
      section = h[1].trim();
      out[section] = out[section] ?? {};
      key = null;
      continue;
    }
    if (!section) continue;
    if (/^\s/.test(line) && key) {
      out[section][key] += "\n" + line.trim();
      continue;
    }
    const kv = line.match(/^([\w.-]+)\s*[=:]\s*(.*)$/);
    if (kv) {
      key = kv[1];
      out[section][key] = kv[2].trim();
    }
  }
  return out;
}

// Items of a top-level YAML list (`key:\n  - a\n  - b` or `key: [a, b]`).
// Limits: top-level keys only, no anchors or multi-document files.
export function yamlTopList(text, key) {
  const lines = (text ?? "").split(/\r?\n/);
  const unq = (s) =>
    s
      .replace(/\s+#.*$/, "")
      .trim()
      .replace(/^["']|["']$/g, "");
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(new RegExp(`^${key}\\s*:\\s*(.*)$`));
    if (!m) continue;
    const inline = m[1].replace(/\s+#.*$/, "").trim();
    if (inline.startsWith("["))
      return inline
        .slice(1, inline.lastIndexOf("]"))
        .split(",")
        .map(unq)
        .filter(Boolean);
    const items = [];
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j];
      if (!l.trim() || /^\s*#/.test(l)) continue;
      if (!/^\s/.test(l) && !l.startsWith("-")) break;
      const item = l.match(/^\s*-\s+(.+)$/);
      if (item) items.push(unq(item[1]));
    }
    return items;
  }
  return [];
}

// ── task runner parsers ──────────────────────────────────────────────────────
// Each returns { targets: { name: body }, deps?: { name: [names] } }.

// Makefile: `name [name…]: [prereqs]` rules with tab-indented recipes.
// Limits: no variable expansion, `include`d files are not followed, pattern
// (`%`), special (`.PHONY`) and variable-named targets are skipped.
function parseMakefile(text) {
  const targets = {};
  const deps = {};
  let current = [];
  const lines = text.replace(/\\\r?\n/g, " ").split(/\r?\n/);
  for (const line of lines) {
    if (line.startsWith("\t")) {
      const cmd = line.trim().replace(/^[@+-]+/, "");
      if (cmd && !cmd.startsWith("#"))
        for (const t of current) targets[t] += (targets[t] ? "\n" : "") + cmd;
      continue;
    }
    if (
      !line.trim() ||
      /^\s*#/.test(line) ||
      /^\s*(ifn?eq|ifn?def|else|endif)\b/.test(line)
    )
      continue;
    const m = line
      .replace(/\s+#.*$/, "")
      .match(
        /^([^\s:=#][^:=#]*?)\s*::?(?!=)\s*([^=;#]*?)\s*(?:;\s*(.*?))?\s*$/,
      );
    if (!m) {
      current = [];
      continue;
    }
    current = m[1]
      .split(/\s+/)
      .filter((n) => n && !n.startsWith(".") && !/[%$()]/.test(n));
    const prereqs = m[2].split(/\s+/).filter((n) => n && !/[%$()]/.test(n));
    for (const t of current) {
      if (!(t in targets)) targets[t] = "";
      if (m[3]) targets[t] += (targets[t] ? "\n" : "") + m[3];
      if (prereqs.length) deps[t] = [...(deps[t] ?? []), ...prereqs];
    }
  }
  return { targets, deps };
}

// justfile: `name [params]: [deps]` recipes with indented bodies, plus
// `alias x := y`. Limits: params containing `:` and `[group]`-style
// attributes beyond skipping are not interpreted.
function parseJustfile(text) {
  const targets = {};
  const deps = {};
  let current = null;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s+\S/.test(line)) {
      if (current) {
        const cmd = line.trim().replace(/^[@-]+/, "");
        if (cmd && !cmd.startsWith("#"))
          targets[current] += (targets[current] ? "\n" : "") + cmd;
      }
      continue;
    }
    if (!line.trim() || line.startsWith("#") || line.startsWith("[")) continue;
    current = null;
    const alias = line.match(/^alias\s+([\w-]+)\s*:=\s*([\w-]+)/);
    if (alias) {
      deps[alias[1]] = [alias[2]];
      targets[alias[1]] = targets[alias[1]] ?? "";
      continue;
    }
    if (/^(set|export|import|mod)\b/.test(line)) continue;
    const m = line.match(/^@?([A-Za-z_][\w-]*)([^:]*?):(?!=)\s*(.*)$/);
    if (!m) continue;
    current = m[1];
    targets[current] = "";
    const d = m[3]
      .replace(/&&/g, " ")
      .replace(/[()]/g, " ")
      .split(/\s+/)
      .filter((n) => /^[A-Za-z_][\w-]*$/.test(n));
    if (d.length) deps[current] = d;
  }
  return { targets, deps };
}

// Taskfile.yml: tasks are the keys one indent below top-level `tasks:`. The
// body is the task's block (dedented), or the inline value for shorthand
// tasks. `deps:` entries and `- task: x` calls become prerequisites. Limits:
// line-based; anchors, `includes:` and templated names are not resolved.
function parseTaskfile(text) {
  const targets = {};
  const deps = {};
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => /^tasks\s*:\s*(#.*)?$/.test(l));
  if (start === -1) return { targets, deps };
  let indent = null;
  let current = null;
  let block = [];
  const flush = () => {
    if (!current) return;
    const body = block.join("\n").trim();
    if (body) targets[current] += (targets[current] ? "\n" : "") + body;
    const d = [];
    const inlineDeps = body.match(/(?:^|\n)\s*deps\s*:\s*\[([^\]]*)\]/);
    if (inlineDeps)
      d.push(
        ...inlineDeps[1]
          .split(",")
          .map((s) => s.trim().replace(/^["']|["']$/g, "")),
      );
    for (const m of body.matchAll(/(?:^|\n)\s*-\s*task\s*:\s*["']?([\w:.-]+)/g))
      d.push(m[1]);
    const depBlock = body.match(
      /(?:^|\n)(\s*)deps\s*:\s*\n((?:\1\s+-[^\n]*\n?)+)/,
    );
    if (depBlock)
      for (const m of depBlock[2].matchAll(/-\s*["']?([\w:.-]+)["']?\s*$/gm))
        d.push(m[1]);
    if (d.filter(Boolean).length)
      deps[current] = [...new Set(d.filter(Boolean))];
  };
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) {
      if (current) block.push("");
      continue;
    }
    const lead = line.match(/^\s*/)[0].length;
    if (lead === 0) break;
    if (indent === null) indent = lead;
    if (lead === indent) {
      const m = line.match(/^\s*["']?([\w:.-]+)["']?\s*:\s*(.*)$/);
      flush();
      current = m ? m[1] : null;
      block = [];
      if (current) {
        targets[current] = "";
        const inline = m[2]
          .replace(/\s+#.*$/, "")
          .trim()
          .replace(/^["']|["']$/g, "");
        if (inline && inline !== "|" && inline !== ">") block.push(inline);
      }
    } else if (current) block.push(line.slice(indent));
  }
  flush();
  return { targets, deps };
}

function parseMise(text) {
  const entries = tomlEntries(text);
  return tomlTasks(
    entries,
    ["tasks"],
    ["run", "run_windows"],
    ["depends", "wait_for"],
  );
}

// pyproject.toml yields up to four runners: poe tasks, [project.scripts] /
// [tool.poetry.scripts] entry points, hatch env scripts (`env:name`) and
// `[tool.tox]` envs.
function parsePyproject(text) {
  const entries = tomlEntries(text);
  const poe = tomlTasks(
    entries,
    ["tool", "poe", "tasks"],
    ["cmd", "shell", "script", "expr", "ref"],
    ["sequence", "deps"],
  );
  const scripts = {
    ...tomlTasks(entries, ["project", "scripts"], []).targets,
    ...tomlTasks(
      entries,
      ["tool", "poetry", "scripts"],
      ["callable", "reference"],
    ).targets,
  };
  const hatch = { targets: {} };
  const envs = new Set(
    entries
      .filter(
        (e) =>
          startsWithPath(e.path, ["tool", "hatch", "envs"]) &&
          e.path[4] === "scripts",
      )
      .map((e) => e.path[3]),
  );
  for (const env of envs) {
    const t = tomlTasks(entries, ["tool", "hatch", "envs", env, "scripts"], []);
    for (const [name, body] of Object.entries(t.targets))
      hatch.targets[env === "default" ? name : `${env}:${name}`] = body;
  }
  return [
    ["poe", poe],
    ["pyproject-scripts", { targets: scripts }],
    ["hatch", hatch],
    ["tox", parseToxToml(entries, ["tool", "tox"])],
  ];
}

// tox.ini: `[testenv]` (as "testenv") and `[testenv:name]` commands.
// Limits: factor-conditional lines (`py311: pytest`) are kept verbatim.
function parseTox(text) {
  const targets = {};
  for (const [section, kv] of Object.entries(iniSections(text))) {
    const m = section.match(/^testenv(?::(.+))?$/);
    if (!m) continue;
    targets[m[1] ? m[1].trim() : "testenv"] = (kv.commands ?? "").trim();
  }
  return { targets };
}

// tox's TOML form, in tox.toml (prefix []) or pyproject `[tool.tox]`:
// `[env.name]` tables, or a `legacy_tox_ini` string in ini form.
function parseToxToml(entries, prefix) {
  const targets = {};
  const legacy = entries.find(
    (e) =>
      e.path.length === prefix.length + 1 &&
      startsWithPath(e.path, [...prefix, "legacy_tox_ini"]),
  );
  if (legacy)
    Object.assign(
      targets,
      parseTox(tomlStrings(legacy.value)[0] ?? "").targets,
    );
  const env = [...prefix, "env"];
  for (const e of entries) {
    if (!startsWithPath(e.path, env) || e.path.length < env.length + 2)
      continue;
    const name = e.path[env.length];
    targets[name] ??= "";
    if (e.path[env.length + 1] === "commands")
      targets[name] = tomlStrings(e.value).join(" ");
  }
  return { targets };
}

function parseJsonScripts(text, key) {
  const obj = parseJsonc(text);
  const raw = obj && typeof obj === "object" ? obj[key] : null;
  const targets = {};
  const deps = {};
  if (!raw || typeof raw !== "object") return { targets };
  for (const [name, v] of Object.entries(raw)) {
    if (typeof v === "string") targets[name] = v;
    else if (Array.isArray(v))
      targets[name] = v.filter((s) => typeof s === "string").join("\n");
    else if (v && typeof v === "object") {
      targets[name] = typeof v.command === "string" ? v.command : "";
      if (Array.isArray(v.dependencies))
        deps[name] = v.dependencies.filter((s) => typeof s === "string");
    }
  }
  return { targets, deps };
}

// .cargo/config.toml `[alias]`; bodies are prefixed with `cargo ` so the
// expanded text reads like the real command (`cargo clippy -- -D warnings`).
function parseCargoAliases(text) {
  const targets = {};
  for (const { path, value } of tomlEntries(text)) {
    if (path.length !== 2 || path[0] !== "alias") continue;
    const parts = tomlStrings(value);
    targets[path[1]] =
      "cargo " + (value.startsWith("[") ? parts.join(" ") : (parts[0] ?? ""));
  }
  return { targets };
}

// Candidate files per directory, grouped so only the first existing variant
// of a group is read (make's own lookup order).
const RUNNER_FILES = [
  {
    names: ["package.json"],
    parse: (t) => [["npm", parseJsonScripts(t, "scripts")]],
  },
  {
    names: ["GNUmakefile", "makefile", "Makefile"],
    parse: (t) => [["make", parseMakefile(t)]],
  },
  {
    names: ["justfile", "Justfile", ".justfile"],
    parse: (t) => [["just", parseJustfile(t)]],
  },
  {
    names: [
      "Taskfile.yml",
      "Taskfile.yaml",
      "taskfile.yml",
      "taskfile.yaml",
      "Taskfile.dist.yml",
    ],
    parse: (t) => [["task", parseTaskfile(t)]],
  },
  {
    names: ["mise.toml", ".mise.toml"],
    parse: (t) => [["mise", parseMise(t)]],
  },
  { names: ["pyproject.toml"], parse: parsePyproject },
  { names: ["tox.ini"], parse: (t) => [["tox", parseTox(t)]] },
  {
    names: ["tox.toml"],
    parse: (t) => [["tox", parseToxToml(tomlEntries(t), [])]],
  },
  {
    names: ["composer.json"],
    parse: (t) => [["composer", parseJsonScripts(t, "scripts")]],
  },
  {
    names: ["deno.json", "deno.jsonc"],
    parse: (t) => [["deno", parseJsonScripts(t, "tasks")]],
  },
  {
    names: [".cargo/config.toml", ".cargo/config"],
    parse: (t) => [["cargo", parseCargoAliases(t)]],
  },
];

// Task runner definitions in one directory (tracked files only).
export function taskRunnersIn(dir) {
  const out = [];
  for (const group of RUNNER_FILES) {
    const file = group.names.map((n) => inDir(dir, n)).find(existsExact);
    if (!file) continue;
    const text = readSafe(file);
    if (text == null) continue;
    for (const [runner, parsed] of group.parse(text)) {
      if (!parsed || Object.keys(parsed.targets).length === 0) continue;
      const entry = { file, runner, targets: parsed.targets };
      const deps = Object.fromEntries(
        Object.entries(parsed.deps ?? {}).filter(([, v]) => v.length),
      );
      if (Object.keys(deps).length) entry.deps = deps;
      out.push(entry);
    }
  }
  return out;
}

// Task runner definitions at the repo root plus (capped) project dirs.
export function detectTaskRunners() {
  const c = currentContext();
  if (c.taskRunners) return c.taskRunners;
  const dirs = [
    ".",
    ...detectProjects()
      .all_dirs.filter((d) => d !== ".")
      .slice(0, LIMITS.runnerDirs),
  ];
  c.taskRunners = dirs.flatMap(taskRunnersIn);
  return c.taskRunners;
}

// ── ecosystems ───────────────────────────────────────────────────────────────

// basename -> ecosystem, and `.ext` -> ecosystem for `*.ext` manifests.
function markerTables(key) {
  const byName = new Map();
  const byExt = new Map();
  for (const [eco, def] of Object.entries(ECOSYSTEMS)) {
    for (const m of def[key] ?? def.manifests) {
      if (m.startsWith("*.")) byExt.set(m.slice(1), eco);
      else byName.set(m, eco);
    }
  }
  return (name) =>
    byName.get(name) ?? byExt.get(name.slice(name.lastIndexOf(".")));
}

export function detectEcosystems() {
  const files = trackedFiles();
  const manifestEco = markerTables("manifests");
  const lockEco = new Map();
  for (const [eco, def] of Object.entries(ECOSYSTEMS))
    for (const l of def.lockfiles) lockEco.set(l, eco);

  const langCounts = new Map();
  const manifests = {};
  const lockfiles = {};
  const push = (map, eco, path) => {
    (map[eco] ??= []).push(path);
  };

  for (const p of scanFiles().code) {
    const name = base(p);
    const dot = name.lastIndexOf(".");
    const lang =
      dot > 0 ? LANGUAGE_BY_EXT[name.slice(dot + 1).toLowerCase()] : null;
    if (lang) langCounts.set(lang, (langCounts.get(lang) ?? 0) + 1);
  }
  for (const p of scanFiles().clean) {
    const name = base(p);
    const me = manifestEco(name);
    if (me) push(manifests, me, p);
    const le = lockEco.get(name);
    if (le) push(lockfiles, le, p);
  }

  const counted = [...langCounts.values()].reduce((a, b) => a + b, 0);
  const programming = [...langCounts]
    .filter(([l]) => !MARKUP.has(l))
    .reduce((a, [, n]) => a + n, 0);
  const languages = [...langCounts]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([language, n]) => ({
      language,
      files: n,
      percent: Math.round((n / counted) * 1000) / 10,
    }));
  const primary = languages.find((l) => !MARKUP.has(l.language));

  const detected = [];
  for (const [name, def] of Object.entries(ECOSYSTEMS)) {
    const m = (manifests[name] ?? []).sort(
      (a, b) => depth(dirOf(a)) - depth(dirOf(b)) || a.localeCompare(b),
    );
    const langFiles = def.languages.reduce(
      (a, l) => a + (langCounts.get(l) ?? 0),
      0,
    );
    // Without a manifest, require a real share of the code (≥10%), or ≥3
    // files for manifest-less ecosystems, so one stray script doesn't count.
    const byExt =
      langFiles > 0 &&
      (def.by_extension
        ? langFiles >= 3
        : programming > 0 && langFiles / programming >= 0.1);
    if (!m.length && !byExt) continue;
    detected.push({
      name,
      detected_by: m.length ? "manifest" : "extension",
      source_files: langFiles,
      manifests: m.slice(0, LIMITS.manifests),
      manifest_count: m.length,
      lockfiles: (lockfiles[name] ?? []).slice(0, LIMITS.manifests),
      typecheck: def.typecheck,
      dep_audit_tools: def.dep_audit_tools,
    });
  }

  return {
    tracked_file_count: files.length,
    language_file_count: counted,
    languages: languages.slice(0, LIMITS.languages),
    primary_language: primary ? primary.language : null,
    detected,
  };
}

// ── linter / formatter / type-checker configs ───────────────────────────────

const LINTER_FILES = [
  ["eslint", /^(\.eslintrc(\.\w+)?|eslint\.config\.[cm]?[jt]s)$/],
  ["prettier", /^(\.prettierrc(\.\w+)?|prettier\.config\.[cm]?[jt]s)$/],
  ["biome", /^biome\.jsonc?$/],
  ["oxlint", /^\.oxlintrc\.json$/],
  ["dprint", /^\.?dprint\.jsonc?$/],
  ["stylelint", /^(\.stylelintrc(\.\w+)?|stylelint\.config\.[cm]?js)$/],
  ["markdownlint", /^\.markdownlint(-cli2)?(\.\w+)?$/],
  ["tsconfig", /^tsconfig(\.[\w-]+)?\.json$/],
  ["ruff", /^\.?ruff\.toml$/],
  ["mypy", /^\.?mypy\.ini$/],
  ["pyright", /^pyrightconfig\.json$/],
  ["flake8", /^\.flake8$/],
  ["pylint", /^\.?pylintrc$/],
  ["golangci-lint", /^\.golangci\.(ya?ml|toml|json)$/],
  ["rubocop", /^\.rubocop\.yml$/],
  ["rustfmt", /^\.?rustfmt\.toml$/],
  ["clippy", /^\.?clippy\.toml$/],
  ["clang-format", /^\.clang-format$/],
  ["clang-tidy", /^\.clang-tidy$/],
  ["checkstyle", /^checkstyle[\w-]*\.xml$/],
  ["detekt", /^detekt[\w-]*\.ya?ml$/],
  ["ktlint", /^\.ktlint$/],
  ["phpstan", /^phpstan(\.dist)?\.neon(\.dist)?$/],
  ["psalm", /^psalm\.xml(\.dist)?$/],
  ["php-cs-fixer", /^\.php-cs-fixer(\.dist)?\.php$/],
  ["swiftlint", /^\.swiftlint\.ya?ml$/],
  ["swiftformat", /^\.swiftformat$/],
  ["credo", /^\.credo\.exs$/],
  ["mix-format", /^\.formatter\.exs$/],
  ["stylecop", /^stylecop\.json$/],
  ["shellcheck", /^\.shellcheckrc$/],
  ["yamllint", /^\.yamllint(\.ya?ml)?$/],
  ["hadolint", /^\.hadolint\.ya?ml$/],
  ["tflint", /^\.tflint\.hcl$/],
  ["editorconfig", /^\.editorconfig$/],
];

// Tool sections inside shared config files (root and project dirs).
const PYPROJECT_TOOLS = [
  "ruff",
  "mypy",
  "pyright",
  "black",
  "isort",
  "pylint",
  "flake8",
];
const SETUP_CFG_TOOLS = ["flake8", "mypy", "pylint", "isort"];

export function detectLinterConfigs(projectDirs = ["."]) {
  const found = new Map();
  const add = (tool, path) => {
    const e = found.get(tool) ?? { tool, paths: [], count: 0 };
    e.count++;
    if (e.paths.length < 5) e.paths.push(path);
    found.set(tool, e);
  };
  for (const p of scanFiles().clean) {
    const name = base(p);
    if (
      !name.startsWith(".") &&
      !/^(eslint|prettier|biome|dprint|stylelint|tsconfig|ruff|mypy|pyright|pylint|checkstyle|detekt|phpstan|psalm|stylecop|rustfmt|clippy)/.test(
        name,
      )
    )
      continue;
    const hit = LINTER_FILES.find(([, re]) => re.test(name));
    if (hit) add(hit[0], p);
  }
  for (const dir of projectDirs.slice(0, LIMITS.runnerDirs)) {
    const py = inDir(dir, "pyproject.toml");
    if (existsExact(py)) {
      const text = readSafe(py) ?? "";
      for (const tool of PYPROJECT_TOOLS)
        if (new RegExp(`^\\[tool\\.${tool}[.\\]]`, "m").test(text))
          add(tool, `${py} [tool.${tool}]`);
    }
    for (const f of ["setup.cfg", "tox.ini"]) {
      const path = inDir(dir, f);
      if (!existsExact(path)) continue;
      const sections = iniSections(readSafe(path) ?? "");
      for (const tool of SETUP_CFG_TOOLS)
        if (sections[tool] || sections[`tool:${tool}`])
          add(tool, `${path} [${tool}]`);
    }
    const pkgPath = inDir(dir, "package.json");
    if (existsExact(pkgPath)) {
      const pkg = parseJsonc(readSafe(pkgPath));
      if (pkg?.eslintConfig) add("eslint", `${pkgPath} eslintConfig`);
      if (pkg?.prettier) add("prettier", `${pkgPath} prettier`);
    }
  }
  return [...found.values()];
}

// ── agent harness files ──────────────────────────────────────────────────────

// [harness, matcher over posix paths]. Root-anchored except CLAUDE.md /
// GEMINI.md, which harnesses also read from subdirectories.
const HARNESS_FILES = [
  ["claude-code", (p) => base(p) === "CLAUDE.md", "CLAUDE.md"],
  ["claude-code", (p) => p.startsWith(".claude/"), ".claude/"],
  ["cursor", (p) => p.startsWith(".cursor/rules/"), ".cursor/rules/"],
  ["cursor", (p) => p === ".cursorrules", ".cursorrules"],
  [
    "cursor",
    (p) => p.startsWith(".cursor/") && !p.startsWith(".cursor/rules/"),
    ".cursor/",
  ],
  [
    "copilot",
    (p) => p === ".github/copilot-instructions.md",
    ".github/copilot-instructions.md",
  ],
  [
    "copilot",
    (p) => /^\.github\/instructions\/.+\.instructions\.md$/.test(p),
    ".github/instructions/*.instructions.md",
  ],
  [
    "copilot",
    (p) => /^\.github\/prompts\/.+\.prompt\.md$/.test(p),
    ".github/prompts/*.prompt.md",
  ],
  ["gemini", (p) => base(p) === "GEMINI.md", "GEMINI.md"],
  ["gemini", (p) => p.startsWith(".gemini/"), ".gemini/"],
  ["windsurf", (p) => p === ".windsurfrules", ".windsurfrules"],
  ["windsurf", (p) => p.startsWith(".windsurf/"), ".windsurf/"],
  ["aider", (p) => /^\.aider\.conf\.ya?ml$/.test(p), ".aider.conf.yml"],
  ["aider", (p) => p === "CONVENTIONS.md", "CONVENTIONS.md"],
  ["codex", (p) => p.startsWith(".codex/"), ".codex/"],
  [
    "other",
    (p) => p === ".clinerules" || p.startsWith(".clinerules/"),
    ".clinerules",
  ],
  ["other", (p) => p.startsWith(".roo/") || p === ".roorules", ".roo/"],
  ["other", (p) => p.startsWith(".kiro/"), ".kiro/"],
  ["other", (p) => p.startsWith(".amazonq/"), ".amazonq/"],
  ["other", (p) => p.startsWith(".junie/"), ".junie/"],
  ["other", (p) => p.startsWith(".continue/"), ".continue/"],
];

// Tracked harness config only: a local, gitignored `.claude/` doesn't
// configure the harness for anyone else. `CONVENTIONS.md` alone is a weak
// aider signal (the name is generic), so it doesn't drive the suggestion.
// A committed skill install (even this engine) still shows which harness the
// repo sets up, so engine copies and linguist paths are read here.
export function detectHarnessFiles() {
  const hits = new Map();
  for (const p of scanFiles().tracked) {
    const c = p.charCodeAt(0);
    if (c !== 46 /* . */ && !p.endsWith(".md")) continue;
    for (const [harness, match, label] of HARNESS_FILES) {
      if (!match(p)) continue;
      const e = hits.get(label) ?? {
        harness,
        pattern: label,
        paths: [],
        count: 0,
      };
      e.count++;
      if (e.paths.length < 5) e.paths.push(p);
      hits.set(label, e);
      break;
    }
  }
  const files = [...hits.values()];
  const suggested = [
    ...new Set(
      files.filter((f) => f.pattern !== "CONVENTIONS.md").map((f) => f.harness),
    ),
  ];
  return { files, suggested_harnesses: suggested };
}

// ── projects / workspaces ───────────────────────────────────────────────────

// Workspace declarations at the repo root. `kind: "packages"` tools group
// independently versioned packages; `kind: "build"` tools (Gradle, Maven,
// .sln) aggregate modules of what is usually one product.
function detectWorkspaces() {
  const out = [];
  const add = (file, tool, kind, members) =>
    out.push({
      file,
      tool,
      kind,
      members: [...new Set(members.filter(Boolean))],
    });
  const read = (p) => (existsExact(p) ? readSafe(p) : null);

  const pkg = parseJsonc(read("package.json"));
  if (pkg?.workspaces) {
    const ws = Array.isArray(pkg.workspaces)
      ? pkg.workspaces
      : pkg.workspaces.packages;
    if (Array.isArray(ws))
      add("package.json", "npm-workspaces", "packages", ws);
  }
  const pnpm = read("pnpm-workspace.yaml");
  if (pnpm != null)
    add(
      "pnpm-workspace.yaml",
      "pnpm",
      "packages",
      yamlTopList(pnpm, "packages"),
    );
  const lerna = parseJsonc(read("lerna.json"));
  if (lerna)
    add(
      "lerna.json",
      "lerna",
      "packages",
      Array.isArray(lerna.packages) ? lerna.packages : [],
    );
  const rush = parseJsonc(read("rush.json"));
  if (rush)
    add(
      "rush.json",
      "rush",
      "packages",
      (rush.projects ?? []).map((p) => p?.projectFolder),
    );
  for (const [file, tool] of [
    ["nx.json", "nx"],
    ["turbo.json", "turbo"],
  ]) {
    if (existsExact(file)) add(file, tool, "packages", []);
  }
  const goWork = read("go.work");
  if (goWork != null) {
    const uses = [];
    for (const m of goWork.matchAll(
      /^\s*use\s*\(([\s\S]*?)\)|^\s*use\s+(\S+)/gm,
    )) {
      for (const u of (m[1] ?? m[2]).split(/\s+/))
        if (u && !u.startsWith("//")) uses.push(u.replace(/^\.\//, ""));
    }
    add("go.work", "go-work", "packages", uses);
  }
  const cargo = read("Cargo.toml");
  if (cargo != null && /^\[workspace\]/m.test(cargo)) {
    const members = tomlEntries(cargo).find(
      (e) => e.path.join(".") === "workspace.members",
    );
    add(
      "Cargo.toml",
      "cargo-workspace",
      "packages",
      members ? tomlStrings(members.value) : [],
    );
  }
  const pyproject = read("pyproject.toml");
  if (pyproject != null && /^\[tool\.uv\.workspace\]/m.test(pyproject)) {
    const members = tomlEntries(pyproject).find(
      (e) => e.path.join(".") === "tool.uv.workspace.members",
    );
    add(
      "pyproject.toml",
      "uv-workspace",
      "packages",
      members ? tomlStrings(members.value) : [],
    );
  }
  for (const file of ["settings.gradle", "settings.gradle.kts"]) {
    const text = read(file);
    if (text == null) continue;
    const mods = [];
    for (const line of text.split(/\r?\n/)) {
      if (!/^\s*include\b/.test(line)) continue;
      for (const s of line.matchAll(/["']([^"']+)["']/g))
        mods.push(s[1].replace(/^:/, "").replace(/:/g, "/"));
    }
    add(file, "gradle", "build", mods);
  }
  const pom = read("pom.xml");
  if (pom != null && /<modules>/.test(pom)) {
    add(
      "pom.xml",
      "maven",
      "build",
      [...pom.matchAll(/<module>\s*([^<\s]+)\s*<\/module>/g)].map((m) =>
        m[1].replace(/\/$/, ""),
      ),
    );
  }
  // .sln files anywhere (SDK repos keep one per service); parse a few.
  const slns = scanFiles().code.filter((p) => /\.slnx?$/i.test(p));
  for (const sln of slns.slice(0, 10)) {
    const text = readSafe(sln) ?? "";
    const dir = dirOf(sln);
    const projs = [...text.matchAll(/"([^"]+\.(?:cs|fs|vb)proj)"/g)].map(
      (m) => {
        const rel = posix.normalize(inDir(dir, m[1].replace(/\\/g, "/")));
        return dirOf(rel);
      },
    );
    add(sln, "dotnet-sln", "build", projs);
  }
  return { list: out, sln_count: slns.length };
}

// Project roots from ECOSYSTEMS markers. A marker nested under another marker
// of the same ecosystem folds into the shallowest one (a package's examples/
// or docs/ package.json is not a separate project). The repo root never
// absorbs nested markers and declared workspace members never fold, so a
// root package.json doesn't swallow packages/*.
export function detectProjects() {
  const c = currentContext();
  if (c.projects) return c.projects;
  const markerEco = markerTables("project_markers");
  const { list: workspaces, sln_count } = detectWorkspaces();
  const memberRes = workspaces.flatMap((w) =>
    w.members.filter((m) => !m.startsWith("!")).map(globToRe),
  );
  const isMember = (dir) => memberRes.some((re) => re.test(dir));

  const byEco = new Map();
  const agentFiles = new Map();
  for (const p of scanFiles().code) {
    if (!/(^|\/)(agents|claude)\.md$/i.test(p)) continue;
    const name = base(p);
    const e = agentFiles.get(dirOf(p)) ?? {};
    e[name.toLowerCase() === "agents.md" ? "agents" : "claude"] = name;
    agentFiles.set(dirOf(p), e);
  }
  for (const p of scanFiles().clean) {
    const name = base(p);
    const eco = markerEco(name);
    if (!eco) continue;
    const dir = dirOf(p);
    const m = byEco.get(eco) ?? new Map();
    if (!m.has(dir)) m.set(dir, []);
    m.get(dir).push(name);
    byEco.set(eco, m);
  }

  const projects = new Map();
  let folded = 0;
  for (const [eco, dirs] of byEco) {
    const kept = new Set();
    for (const dir of [...dirs.keys()].sort((a, b) => depth(a) - depth(b))) {
      let parent = dir;
      let absorbed = false;
      while (!absorbed && parent.includes("/")) {
        parent = parent.slice(0, parent.lastIndexOf("/"));
        absorbed = kept.has(parent);
      }
      if (absorbed && !isMember(dir)) {
        folded++;
        continue;
      }
      kept.add(dir);
      const proj = projects.get(dir) ?? { dir, ecosystems: [], markers: [] };
      proj.ecosystems.push(eco);
      proj.markers.push(...dirs.get(dir).map((n) => inDir(dir, n)));
      projects.set(dir, proj);
    }
  }

  const sorted = [...projects.values()].sort(
    (a, b) => depth(a.dir) - depth(b.dir) || a.dir.localeCompare(b.dir),
  );
  for (const p of sorted) {
    p.workspace_member = p.dir !== "." && isMember(p.dir);
    Object.assign(p, agentFileState(p.dir, agentFiles.get(p.dir)));
  }
  for (const w of workspaces) {
    const res = w.members.filter((m) => !m.startsWith("!")).map(globToRe);
    w.matched_projects = sorted.filter(
      (p) => p.dir !== "." && res.some((re) => re.test(p.dir)),
    ).length;
    w.members = w.members.slice(0, LIMITS.members);
  }

  const nonRoot = sorted.filter((p) => p.dir !== ".");
  const suggestion = suggestMonorepo(workspaces, nonRoot, sln_count);
  c.projects = {
    total: sorted.length,
    folded_markers: folded,
    truncated: sorted.length > LIMITS.projects,
    list: sorted.slice(0, LIMITS.projects),
    all_dirs: sorted.map((p) => p.dir),
    with_agents_md: sorted.filter((p) => p.agents_md.exists).length,
    with_claude_symlink: sorted.filter((p) => p.claude_md.points_to_agents_md)
      .length,
    with_claude_loading_agents_md: sorted.filter(
      (p) => p.claude_md.loads_agents_md,
    ).length,
    workspaces: workspaces.slice(0, LIMITS.workspaces),
    sln_count,
    ...suggestion,
  };
  return c.projects;
}

// AGENTS.md / CLAUDE.md state for one dir, from tracked names (exact casing).
function agentFileState(dir, names = {}) {
  const agents = names.agents ?? null;
  const claude = names.claude ?? null;
  let isSymlink = false;
  let target = null;
  if (claude) {
    const path = inDir(dir, claude);
    try {
      isSymlink = lstatSync(path).isSymbolicLink();
      if (isSymlink) target = readlinkSync(path).split("\\").join("/");
    } catch {
      /* not on disk */
    }
  }
  const pointsTo = Boolean(
    isSymlink &&
    agents &&
    target &&
    posix.normalize(posix.join(dir, target)) ===
      posix.normalize(inDir(dir, agents)),
  );
  // Claude Code loads AGENTS.md directly with no CLAUDE.md, or through one that
  // imports or links to it.
  const l = agents
    ? agentsMdLoadedIn(dir, inDir(dir, agents), (p) => isFile(p))
    : { loaded: false, via: null };
  const imports = l.via === "import";
  return {
    agents_md: {
      exists: Boolean(agents),
      actual_name: agents,
      canonical_casing: agents === "AGENTS.md",
    },
    claude_md: {
      exists: Boolean(claude),
      actual_name: claude,
      is_symlink: isSymlink,
      symlink_target: target,
      points_to_agents_md: pointsTo,
      imports_agents_md: imports,
      loads_agents_md: l.loaded,
    },
    // How its CLAUDE.md relates to AGENTS.md, for Check nested-agents-md.
    instruction: packageRow(
      packageInstructionSetup(dir, (p) => isFile(p), names),
    ),
  };
}

// Prefill for the Step 2 monorepo question. A package-workspace tool with ≥2
// matched projects suggests yes; build aggregators (Gradle, Maven, .sln) alone
// don't, since they usually describe one product. Without any declaration,
// ≥2 project roots outside the repo root also suggest yes, not counting
// example, sample and demo dirs (ghostty has 57 under example/). A repo whose
// only .sln is at the root is one solution, however its projects are laid out.
export const EXAMPLE_DIR_RE = /(^|\/)(examples?|samples?|demos?)(\/|$)/i;
function suggestMonorepo(workspaces, nonRoot, slnCount) {
  const pkgWs = workspaces.filter(
    (w) => w.kind === "packages" && w.matched_projects >= 2,
  );
  if (pkgWs.length) {
    const w = pkgWs[0];
    return {
      suggested_monorepo: true,
      suggested_monorepo_reason: `${w.file} (${w.tool}) declares ${w.matched_projects} member projects`,
    };
  }
  const rootSln =
    slnCount === 1 &&
    workspaces.find((w) => w.tool === "dotnet-sln" && !w.file.includes("/"));
  if (rootSln) {
    return {
      suggested_monorepo: false,
      suggested_monorepo_reason: `${rootSln.file} is the repo's only solution, usually one product`,
    };
  }
  const build = workspaces.filter(
    (w) => w.kind === "build" && w.matched_projects > 0,
  );
  const inBuild = (dir) =>
    build.some((w) =>
      w.members.some((m) => dir === m || dir.startsWith(m + "/")),
    );
  // Every reason counts roots without the example dirs, and says when it skipped some.
  const examples = nonRoot.filter((p) => EXAMPLE_DIR_RE.test(p.dir));
  const counted = nonRoot.filter((p) => !EXAMPLE_DIR_RE.test(p.dir));
  // The example dir itself, e.g. "example/" for "example/a" or "docs/samples/" for "docs/samples/x".
  const exampleDir = (dir) => {
    const m = dir.match(EXAMPLE_DIR_RE);
    return dir.slice(0, m.index + m[0].length).replace(/\/?$/, "/");
  };
  const exampleDirs = [...new Set(examples.map((p) => exampleDir(p.dir)))];
  const skipped = examples.length
    ? ` (${examples.length} under ${exampleDirs.slice(0, 2).join(", ")}${exampleDirs.length > 2 ? ", …" : ""} not counted)`
    : "";
  const loose = counted.filter((p) => !p.workspace_member && !inBuild(p.dir));
  if (loose.length >= 2) {
    const sample = loose
      .slice(0, 3)
      .map((p) => p.dir)
      .join(", ");
    return {
      suggested_monorepo: true,
      suggested_monorepo_reason: `${loose.length} project roots outside the repo root (${sample}${loose.length > 3 ? ", …" : ""})${skipped}`,
    };
  }
  if (build.length) {
    return {
      suggested_monorepo: false,
      suggested_monorepo_reason: `${build[0].file} is a ${build[0].tool} multi-module build (${build[0].matched_projects} modules), usually one product`,
    };
  }
  return {
    suggested_monorepo: false,
    suggested_monorepo_reason:
      (counted.length
        ? "one project root outside the repo root"
        : "no project roots below the repo root") + skipped,
  };
}

// ── test files by naming convention ─────────────────────────────────────────

// A JS/TS file under a `test/` or `tests/` dir at the repo root or any package
// root, minus helper dirs and setup files that hold no tests (mocha's
// `--require test/setup.js`, fixtures, mocks).
const NODE_TEST_DIR = /(^|\/)tests?\//;
const NODE_TEST_HELPER =
  /(^|\/)(fixtures?|helpers?|support|mocks?|__mocks__|__fixtures__)\/|(^|\/)(setup|global-setup|teardown)\.\w+$/;
const isNodeTestDirFile = (p) =>
  NODE_TEST_DIR.test(p) && !NODE_TEST_HELPER.test(p);

// Ecosystem of a test file by naming convention, or null. Dispatches on the
// extension first so each path costs at most a couple of cheap checks.
export function testFileEcosystem(p) {
  const name = base(p);
  const ext = name.slice(name.lastIndexOf(".") + 1);
  switch (ext) {
    case "go":
      return name.endsWith("_test.go") ? "go" : null;
    case "py":
      return name.startsWith("test_") || name.endsWith("_test.py")
        ? "python"
        : null;
    case "js":
    case "jsx":
    case "mjs":
    case "cjs":
    case "ts":
    case "tsx":
    case "mts":
    case "cts":
      return /\.(test|spec)\.\w+$/.test(name) ||
        p.includes("__tests__/") ||
        isNodeTestDirFile(p)
        ? "node"
        : null;
    case "java":
    case "kt":
    case "scala":
    case "groovy":
      return /(Tests?|IT|Spec)\.\w+$/.test(name) ||
        /(^|\/)src\/(test|androidTest|integrationTest)\//.test(p)
        ? "jvm"
        : null;
    case "cs":
    case "fs":
    case "vb":
      return /Tests?\.\w+$/.test(name) ||
        /\.(Unit|Integration|Functional)?Tests?\//.test(p)
        ? "dotnet"
        : null;
    case "rb":
      return /_(spec|test)\.rb$/.test(name) || name.startsWith("test_")
        ? "ruby"
        : null;
    case "rs":
      return /(^|\/)tests\/[^/]+$/.test(p) ? "rust" : null;
    case "php":
      return name.endsWith("Test.php") ? "php" : null;
    case "exs":
      return name.endsWith("_test.exs") ? "elixir" : null;
    case "swift":
      return /Tests?\.swift$/.test(name) || /(^|\/)Tests\//.test(p)
        ? "swift"
        : null;
    case "c":
    case "cc":
    case "cpp":
    case "cxx":
      return /_(unit)?test\.\w+$/.test(name) || /(^|\/)tests?\/[^/]+$/.test(p)
        ? "cpp"
        : null;
    case "bats":
      return "shell";
    case "hcl":
      return name.endsWith(".tftest.hcl") ? "terraform" : null;
    default:
      return null;
  }
}

// ── .NET test projects ───────────────────────────────────────────────────────

// A .NET project file that builds a test suite rather than something the team
// ships: `<IsTestProject>true</IsTestProject>`, a test SDK or framework
// reference (Microsoft.NET.Test.Sdk, xUnit, NUnit, MSTest), or a test
// project's name (`Foo.Tests`, `Foo.Test`, `Foo.UnitTests`,
// `Foo.IntegrationTests`). An explicit `<IsTestProject>false</IsTestProject>`
// wins. The file is the audited repo's, so it is only matched with regexes:
// nothing in it is run or evaluated.
export const DOTNET_PROJECT_RE = /\.(?:cs|fs|vb)proj$/i;
export const TEST_PROJECT_SUFFIX_RE =
  /(?:^|[._])(?:Unit|Integration|Functional|Acceptance|Component|E2E|EndToEnd)?Tests?$/i;
const TEST_PACKAGE_RE =
  /<PackageReference\b[^>]*?\bInclude\s*=\s*["']\s*(?:Microsoft\.NET\.Test\.Sdk|xunit|xunit\.v3|xunit\.core|NUnit|MSTest|MSTest\.TestFramework)\s*["']/i;
const MSTEST_SDK_RE =
  /<Project\b[^>]*?\bSdk\s*=\s*["'][^"']*\bMSTest\.Sdk\b|<Sdk\b[^>]*?\bName\s*=\s*["']MSTest\.Sdk\b/i;
const IS_TEST_PROJECT_RE =
  /<IsTestProject>\s*(true|false)\s*<\/IsTestProject>/gi;
const PROJECT_REF_RE =
  /<ProjectReference\b[^>]*?\bInclude\s*=\s*["']([^"']+)["']/gi;

// XML with its `<!-- … -->` comments dropped: each comment runs to the next
// `-->`, and an unclosed one to the end. Text around a dropped comment can
// join into a new `<!--` (`<!<!-- -->--`), so the scan repeats until none is
// left; each pass makes the text shorter.
export function stripXmlComments(text) {
  let cur = text;
  while (cur.includes("<!--")) {
    let out = "";
    let i = 0;
    for (
      let start = cur.indexOf("<!--");
      start !== -1;
      start = cur.indexOf("<!--", i)
    ) {
      out += cur.slice(i, start);
      const end = cur.indexOf("-->", start + 4);
      i = end === -1 ? cur.length : end + 3;
    }
    cur = out + cur.slice(i);
  }
  return cur;
}

// The project's name: its file name without the extension.
export const dotnetProjectName = (path) =>
  base(path).replace(DOTNET_PROJECT_RE, "");

// For a .NET test project file, { refs }: the repo-relative project files it
// references (`<ProjectReference>`; ones with MSBuild properties or outside
// the repo are left out). null for any other project, or an unreadable file.
export function dotnetTestProject(path) {
  if (!DOTNET_PROJECT_RE.test(path)) return null;
  const raw = readSafe(path);
  if (raw == null) return null;
  const text = stripXmlComments(raw);
  const flags = [...text.matchAll(IS_TEST_PROJECT_RE)].map((m) =>
    m[1].toLowerCase(),
  );
  const isTest =
    flags.includes("true") ||
    (!flags.includes("false") &&
      (TEST_PACKAGE_RE.test(text) ||
        MSTEST_SDK_RE.test(text) ||
        TEST_PROJECT_SUFFIX_RE.test(dotnetProjectName(path))));
  if (!isTest) return null;
  const refs = [];
  for (const m of text.matchAll(PROJECT_REF_RE)) {
    const inc = m[1].trim().replace(/\\/g, "/");
    if (!inc || inc.includes("$(") || /^(?:\/|[A-Za-z]:)/.test(inc)) continue;
    const ref = posix.normalize(posix.join(dirOf(path), inc));
    if (ref !== ".." && !ref.startsWith("../") && !refs.includes(ref))
      refs.push(ref);
  }
  return { refs };
}

// Test-name extractors per ecosystem. The last defined capture group that
// isn't a quote character is the name.
const TEST_NAME_RES = {
  python: [/^\s*(?:async\s+)?def\s+(test_\w+)/gm],
  go: [/^func\s+(Test\w+)\s*\(/gm],
  node: [/\b(?:it|test)(?:\.(?:only|skip|concurrent))?\s*\(\s*(['"`])(.+?)\1/g],
  jvm: [
    /@Test\b(?:\([^)]*\))?\s*(?:@\w+(?:\([^)]*\))?\s*)*(?:(?:public|private|protected|internal|open|suspend)\s+)*(?:void\s+(\w+)|fun\s+(`[^`]+`|\w+))/g,
  ],
  rust: [
    /#\[(?:[\w:]+::)?test[^\]]*\]\s*(?:#\[[^\]]*\]\s*)*(?:pub\s+)?(?:async\s+)?fn\s+(\w+)/g,
  ],
  dotnet: [
    /\[(?:Fact|Theory|Test|TestMethod|TestCase)\b[^\]]*\]\s*(?:\[[^\]]*\]\s*)*(?:(?:public|private|internal|async|static|virtual)\s+)*[\w<>[\],.]+\s+(\w+)\s*\(/g,
  ],
  ruby: [
    /^\s*it\s*\(?\s*(['"])(.+?)\1/gm,
    /^\s*test\s+(['"])(.+?)\1/gm,
    /^\s*def\s+(test_\w+)/gm,
  ],
  php: [/function\s+(test\w+)\s*\(/g],
  elixir: [/^\s*test\s+"([^"]+)"/gm],
  swift: [/func\s+(test\w+)\s*\(/g],
  cpp: [/\bTEST(?:_F|_P)?\(\s*\w+\s*,\s*(\w+)\s*\)/g],
  shell: [/@test\s+"([^"]+)"/g],
  terraform: [/^\s*run\s+"([^"]+)"\s*\{/gm],
};

// Words in a test name: camelCase / snake_case / kebab and spaced
// descriptions all split; a leading "test" prefix is dropped.
export function nameWords(name) {
  const words = name
    .replace(/`/g, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[\s_\-.]+/)
    .filter(Boolean);
  if (words.length > 1 && /^test$/i.test(words[0])) words.shift();
  return words;
}

// Pick `n` items spread evenly across `arr` so samples aren't all from one dir.
const spread = (arr, n) =>
  arr.length <= n
    ? arr
    : Array.from(
        { length: n },
        (_, i) => arr[Math.floor((i * arr.length) / n)],
      );

// Test files by per-ecosystem naming convention over tracked files. Reads at
// most 30 files (spread across ecosystems) to extract test names. Inline
// tests (Rust `#[cfg(test)]` modules, Zig `test` blocks) are not counted.
export function detectTestFiles() {
  const byEco = new Map();
  for (const p of scanFiles().clean) {
    const eco = testFileEcosystem(p);
    if (!eco) continue;
    if (!byEco.has(eco)) byEco.set(eco, []);
    byEco.get(eco).push(p);
  }
  const ecos = [...byEco.keys()];
  const perEco = (n) =>
    ecos
      .flatMap((e) =>
        spread(byEco.get(e), Math.max(1, Math.ceil(n / ecos.length))).map(
          (p) => [e, p],
        ),
      )
      .slice(0, n);

  const names = [];
  let wordTotal = 0;
  let nameTotal = 0;
  const toRead = perEco(30);
  for (const [eco, file] of toRead) {
    const text = readSafe(file);
    if (!text) continue;
    for (const re of TEST_NAME_RES[eco] ?? []) {
      re.lastIndex = 0;
      for (const m of text.matchAll(re)) {
        const name = [...m]
          .slice(1)
          .reverse()
          .find((g) => g !== undefined && !/^['"`]$/.test(g));
        if (!name) continue;
        wordTotal += nameWords(name).length;
        nameTotal++;
        if (names.length < 50) names.push({ file, name });
      }
    }
  }

  return {
    total: [...byEco.values()].reduce((a, l) => a + l.length, 0),
    by_ecosystem: Object.fromEntries(ecos.map((e) => [e, byEco.get(e).length])),
    sample_paths: perEco(10).map(([, p]) => p),
    files_read: toRead.length,
    names,
    name_count: nameTotal,
    avg_name_words: nameTotal
      ? Math.round((wordTotal / nameTotal) * 10) / 10
      : null,
  };
}

// ── entry point ──────────────────────────────────────────────────────────────

export function buildInventory() {
  const projects = detectProjects();
  const { all_dirs, ...projectsOut } = projects;
  return {
    ecosystems: detectEcosystems(),
    task_runners: detectTaskRunners(),
    linter_configs: detectLinterConfigs(all_dirs),
    harness_files: detectHarnessFiles(),
    projects: projectsOut,
  };
}
