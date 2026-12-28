// ── Per-repo config (.ai-readiness.jsonc) ────────────────────────────────────

// An optional, hand-written JSONC file at the target repo's root that the
// scripts honor with no agent involved: pre-flight answers, extra search paths
// for the detectors, and skips (checks set aside with a reason; the verdict is
// kept). SCHEMA below is the single source for validation, defaults and the
// generated template.
//
//   loadConfig(root, configArg)  -> normalized config (throws ConfigError when
//                                   the file exists but can't be parsed)
//   mergeAnswers(flags, answers) -> { answers, sources }; CLI flag > config > null
//   mergePaths(builtIn, entry)   -> built-in search paths extended or replaced
//   configTemplate()             -> template text, every key with a comment
//   writeTemplate(root)          -> writes the template; false if a file exists
//   fillAnswers(text, answers)   -> config text with answers filled in, comments kept
//   saveAnswers(root, configArg, answers)
//                                -> writes the answers into the config file
//                                   (audit.mjs --save-config)

import {
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { toPosix } from "./detectors/utils.mjs";
import { byOrder, isCheck } from "./checks.mjs";

export const CONFIG_FILE = ".ai-readiness.jsonc";
export const CONFIG_VERSION = 1;

// type: "list" (subset of values), "enum" (one of values, or any short text
// with `text`), "monorepo" ("no" or globs).
// Answer semantics follow SKILL.md Step 2 pre-flight questions 3–8.
export const SCHEMA = {
  answers: {
    harnesses: {
      type: "list",
      default: [],
      values: [
        "claude-code",
        "cursor",
        "windsurf",
        "aider",
        "codex",
        "copilot",
        "gemini",
        "other",
      ],
      help: "Agent harnesses this repo targets",
    },
    monorepo: {
      type: "monorepo",
      default: null,
      help: '"no", or package globs that each own an AGENTS.md, e.g. ["packages/*", "apps/*"]',
    },
    ai_review: {
      type: "enum",
      default: null,
      values: ["yes", "partially", "no"],
      help: "Automated AI code review runs on pull requests",
    },
    ai_review_model: {
      type: "enum",
      default: null,
      values: ["different-model", "fresh-context", "same-agent", "unsure"],
      help: "Where that review runs relative to the development agent",
    },
    planning_workflow: {
      type: "enum",
      default: null,
      values: ["github-issues", "gitlab-issues", "jira", "linear", "no"],
      text: "where specs live",
      help: "Where the specs that document what you want built live, or no for none (planning workflow and issue acceptance criteria checks)",
    },
    error_tickets: {
      type: "enum",
      default: null,
      values: ["yes", "some", "no"],
      help: "Production errors open tickets automatically (errors become work check)",
    },
    code_health: {
      type: "enum",
      default: null,
      values: ["yes", "partially", "no"],
      help: "A code health platform checks complexity and duplication on pull requests, even one set up only in the host app with no repo config, such as SonarQube Cloud Automatic Analysis (code health watched check)",
    },
    required_checks: {
      type: "enum",
      default: null,
      values: ["yes", "no"],
      help: "Branch protection requires every CI check to pass before merge (required CI checks, when --online can't read it)",
    },
    secret_scanning: {
      type: "enum",
      default: null,
      values: ["push-protection", "scanning", "no"],
      help: "The host scans pushes for secrets: with push protection, scanning only, or not at all (secrets scanning, when --online can't read it)",
    },
  },
  paths: {
    docs: "Documentation-set roots scanned for docs, beyond docs/, doc/, documentation/ and .github/",
    arch_docs: "Files that count as architecture docs regardless of filename",
    dev_docs:
      "Files that count as development (build/test/run) docs regardless of filename",
    adr: "Architecture decision record directories",
    specs: "Spec roots, left out of the documentation set",
    ci: "CI config files or directories the built-in discovery misses",
    hooks: "Git hook directories",
    skills: "Directories searched for skill packages (dirs holding a SKILL.md)",
    codeowners: "Code ownership files (CODEOWNERS, OWNERS)",
  },
};

export const ANSWER_KEYS = Object.keys(SCHEMA.answers);
export const PATH_KEYS = Object.keys(SCHEMA.paths);
const TOP_KEYS = ["version", "answers", "paths", "skips"];
const GLOB_RE = /[*?[\]{}]/;

export class ConfigError extends Error {}

// ── JSONC ────────────────────────────────────────────────────────────────────

// JSON plus `//` and `/* */` comments and trailing commas. Comments are blanked
// to spaces (newlines kept) so JSON.parse error positions match the source.
export function parseJsonc(text) {
  const src = text.replace(/^\uFEFF/, "");
  let out = "";
  let comma = -1; // index in `out` of a comma seen with only blanks after it
  for (let i = 0; i < src.length;) {
    const c = src[i];
    if (c === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== '"' && src[j] !== "\n")
        j += src[j] === "\\" ? 2 : 1;
      out += src.slice(i, j + 1);
      i = j + 1;
      comma = -1;
    } else if (c === "/" && (src[i + 1] === "/" || src[i + 1] === "*")) {
      const block = src[i + 1] === "*";
      let end = block ? src.indexOf("*/", i + 2) : src.indexOf("\n", i);
      if (block && end === -1)
        throw new SyntaxError(`unterminated /* comment at position ${i}`);
      end = end === -1 ? src.length : end + (block ? 2 : 0);
      out += src.slice(i, end).replace(/[^\n]/g, " ");
      i = end;
    } else {
      if (c === "}" || c === "]") {
        if (comma !== -1)
          out = out.slice(0, comma) + " " + out.slice(comma + 1);
      } else if (c === ",") {
        comma = out.length;
        out += c;
        i++;
        continue;
      }
      if (!/\s/.test(c)) comma = -1;
      out += c;
      i++;
    }
  }
  return JSON.parse(out);
}

// ── template ─────────────────────────────────────────────────────────────────

// The template's values, as parsed: every key present with its default.
export function templateValues() {
  return {
    version: CONFIG_VERSION,
    answers: Object.fromEntries(
      ANSWER_KEYS.map((k) => [k, structuredClone(SCHEMA.answers[k].default)]),
    ),
    paths: Object.fromEntries(PATH_KEYS.map((k) => [k, []])),
    skips: {},
  };
}

export function configTemplate() {
  const keyLines = (entries) =>
    entries
      .map(
        ([key, help, value], i, all) =>
          `    // ${help}\n    ${JSON.stringify(key)}: ${JSON.stringify(value)}${i < all.length - 1 ? "," : ""}`,
      )
      .join("\n");
  const answers = ANSWER_KEYS.map((k) => {
    const a = SCHEMA.answers[k];
    return [
      k,
      a.values
        ? `${a.help}: ${[...a.values, ...(a.text ? [a.text] : [])].join(" | ")}`
        : a.help,
      a.default,
    ];
  });
  const paths = PATH_KEYS.map((k) => [k, SCHEMA.paths[k], []]);
  return `// ai-readiness audit config (optional). Add it only when the scan misreads this
// repo; audit.mjs and deterministic-report.mjs read it on every run.
// null or [] means "use the built-in behavior". Answer flags such as
// --harnesses beat \`answers\`; --save-config fills them in here. Paths are repo-relative files or directories (no globs)
// and add to the built-in search; write { "replace": ["path", ...] } instead of
// a list to use only your paths. Run audit.mjs --init-config to print this template.
{
  "version": ${CONFIG_VERSION},

  // Pre-flight answers the audit would otherwise ask for.
  "answers": {
${keyLines(answers)}
  },

  // Extra places the detectors look.
  "paths": {
${keyLines(paths)}
  },

  // Checks to set aside, keyed by check ID, each with a required reason.
  // A skip keeps the scanner's verdict but leaves the check out of the scores;
  // reports can still show every check. Ask the agent for a check's ID.
  "skips": {
    // "structured-observability": { "reason": "Docs-only repo: no running service to observe." }
  }
}
`;
}

// Writes the template at the repo root; false when a file is already there
// (never overwritten). Other write errors throw.
export function writeTemplate(root) {
  try {
    writeFileSync(join(root, CONFIG_FILE), configTemplate(), { flag: "wx" });
    return true;
  } catch (err) {
    if (err.code === "EEXIST") return false;
    throw err;
  }
}

// ── loading and validation ───────────────────────────────────────────────────

const isObject = (v) =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const show = (v) => JSON.stringify(v);

function emptyConfig(path) {
  return {
    path,
    found: false,
    version: null,
    answers: Object.fromEntries(ANSWER_KEYS.map((k) => [k, null])),
    paths: Object.fromEntries(
      PATH_KEYS.map((k) => [k, { paths: [], replace: false }]),
    ),
    skips: {},
    warnings: [],
  };
}

// Warns about keys outside `known`. Keys left out keep the built-in behavior.
function checkKeys(obj, known, prefix, warn) {
  for (const k of Object.keys(obj)) {
    if (known.includes(k)) continue;
    warn(
      !prefix && k === "checks"
        ? 'checks is not supported (ignored): results can\'t be overridden; use skips, { "<check-id>": { "reason": "..." } }, to set a check aside'
        : `unknown key ${prefix}${k} (ignored)`,
    );
  }
}

export function normalizeAnswer(key, value, warn = () => {}) {
  const spec = SCHEMA.answers[key];
  const name = `answers.${key}`;
  if (value === null || value === undefined) return null;
  if (spec.type === "list") {
    if (!Array.isArray(value)) {
      warn(`${name} must be a list (ignored)`);
      return null;
    }
    const out = [];
    for (const v of value) {
      const s = typeof v === "string" ? v.trim().toLowerCase() : v;
      if (!spec.values.includes(s))
        warn(
          `${name}: ${show(v)} is not one of ${spec.values.join(" | ")} (ignored)`,
        );
      else if (!out.includes(s)) out.push(s);
    }
    return out.length ? out : null;
  }
  if (spec.type === "monorepo") {
    if (typeof value === "string" && value.trim().toLowerCase() === "no")
      return "no";
    if (!Array.isArray(value)) {
      warn(`${name} must be "no" or a list of package globs (ignored)`);
      return null;
    }
    const out = [];
    for (const v of value) {
      if (typeof v !== "string" || !v.trim())
        warn(`${name}: ${show(v)} is not a package glob (ignored)`);
      else if (!out.includes(v.trim())) out.push(v.trim());
    }
    return out.length ? out : null;
  }
  const s = typeof value === "string" ? value.trim().toLowerCase() : value;
  if (spec.values.includes(s)) return s;
  if (spec.text && typeof value === "string") {
    // The place reaches the model's prompt, so it's one short line.
    const text = value
      .replace(/[\s\p{Cc}]+/gu, " ")
      .trim()
      .slice(0, 80);
    if (/^(?:nowhere|none|nothing|n\/a)$/i.test(text)) return "no";
    if (text && !/^(?:unknown|not sure|unsure|don'?t know)$/i.test(text))
      return text;
  }
  warn(
    `${name}: ${show(value)} is not one of ${[...spec.values, ...(spec.text ? [spec.text] : [])].join(" | ")} (ignored)`,
  );
  return null;
}

// One repo-relative path, or null (with a warning) when it can't be used.
function normalizePath(name, value, root, warn) {
  if (typeof value !== "string" || !value.trim()) {
    warn(`${name}: ${show(value)} is not a path (ignored)`);
    return null;
  }
  const raw = value.trim().replace(/\\/g, "/");
  if (raw.startsWith("/") || /^[A-Za-z]:/.test(raw)) {
    warn(`${name}: ${show(value)} must be relative to the repo root (ignored)`);
    return null;
  }
  const p = raw.replace(/^(\.\/)+/, "").replace(/\/+$/, "") || ".";
  if (p.split("/").includes("..")) {
    warn(`${name}: ${show(value)} must stay inside the repo (ignored)`);
    return null;
  }
  if (GLOB_RE.test(p)) {
    warn(
      `${name}: ${show(value)} contains glob characters, which v1 doesn't support (ignored)`,
    );
    return null;
  }
  if (!existsSync(join(root, p))) {
    warn(`${name}: ${show(value)} does not exist (ignored)`);
    return null;
  }
  // A symlink that resolves outside the repo would let the scan read other files.
  const real = relative(realpathSync(root), realpathSync(join(root, p)));
  if (real.split(/[\\/]/)[0] === ".." || isAbsolute(real)) {
    warn(`${name}: ${show(value)} resolves outside the repo (ignored)`);
    return null;
  }
  return p;
}

function normalizePathEntry(key, value, root, warn) {
  const name = `paths.${key}`;
  const entry = { paths: [], replace: false };
  let list = value;
  if (value === null || value === undefined) return entry;
  if (isObject(value)) {
    for (const k of Object.keys(value))
      if (k !== "replace") warn(`unknown key ${name}.${k} (ignored)`);
    if (!Array.isArray(value.replace)) {
      warn(`${name}.replace must be a list of paths (ignored)`);
      return entry;
    }
    entry.replace = true;
    list = value.replace;
  } else if (!Array.isArray(value)) {
    warn(`${name} must be a list of paths or { "replace": [...] } (ignored)`);
    return entry;
  }
  for (const v of list) {
    const p = normalizePath(name, v, root, warn);
    if (p !== null && !entry.paths.includes(p)) entry.paths.push(p);
  }
  // A replace list whose paths were all dropped is almost always a typo, so keep
  // the built-in search; a literal [] still switches it off.
  if (entry.replace && list.length && !entry.paths.length) {
    warn(`${name}.replace has no usable paths; using the built-in search`);
    entry.replace = false;
  }
  return entry;
}

// A skip keeps the scanner's verdict, so a reason is the only field it takes.
const VERDICT_FIELDS = ["status", "evidence", "remediation", "confidence"];

function normalizeSkip(key, value, warn) {
  const name = `skips.${key}`;
  if (/^\d+$/.test(key)) {
    warn(
      `${name}: skips are keyed by check ID, not number; ask the agent for the check's ID (ignored)`,
    );
    return null;
  }
  if (!isCheck(key)) {
    warn(`${name}: ${show(key)} is not a check ID (ignored)`);
    return null;
  }
  if (!isObject(value)) {
    warn(`${name} must be an object with a reason (ignored)`);
    return null;
  }
  for (const k of Object.keys(value)) {
    if (k === "reason") continue;
    warn(
      VERDICT_FIELDS.includes(k)
        ? `${name}.${k} is not supported: a skip keeps the scanner's verdict (ignored)`
        : `unknown key ${name}.${k} (ignored)`,
    );
  }
  if (typeof value.reason !== "string" || !value.reason.trim()) {
    warn(`${name}.reason is required (skip ignored)`);
    return null;
  }
  return [key, { reason: value.reason.trim() }];
}

function normalize(raw, cfg, root) {
  const warn = (msg) => cfg.warnings.push(msg);
  checkKeys(raw, TOP_KEYS, "", warn);

  if (raw.version === CONFIG_VERSION) cfg.version = CONFIG_VERSION;
  else if ("version" in raw)
    warn(
      `version: ${show(raw.version)} is not supported; reading as version ${CONFIG_VERSION}`,
    );

  if (isObject(raw.answers)) {
    checkKeys(raw.answers, ANSWER_KEYS, "answers.", warn);
    for (const k of ANSWER_KEYS)
      cfg.answers[k] = normalizeAnswer(k, raw.answers[k], warn);
  } else if (raw.answers != null) warn("answers must be an object (ignored)");

  if (isObject(raw.paths)) {
    checkKeys(raw.paths, PATH_KEYS, "paths.", warn);
    for (const k of PATH_KEYS)
      cfg.paths[k] = normalizePathEntry(k, raw.paths[k], root, warn);
  } else if (raw.paths != null) warn("paths must be an object (ignored)");

  if (isObject(raw.skips)) {
    for (const [k, v] of Object.entries(raw.skips)) {
      const hit = normalizeSkip(k, v, warn);
      if (hit) cfg.skips[hit[0]] = hit[1];
    }
  } else if (raw.skips != null) warn("skips must be an object (ignored)");
}

// Loads `configArg` (repo-relative or absolute) or the default file under
// `root`. A missing file yields the empty config; a file that exists but isn't
// a JSONC object throws ConfigError. Validation problems drop the value and
// land in `warnings`.
// The config file's absolute path and the path reports show: repo-relative
// when inside the repo (real paths catch /var vs /private/var), else absolute.
function configPath(root, configArg) {
  const abs = configArg ? resolve(root, configArg) : join(root, CONFIG_FILE);
  const inside = (r) => r && !r.startsWith("..") && !isAbsolute(r);
  let rel = relative(root, abs);
  if (!inside(rel) && existsSync(abs))
    rel = relative(realpathSync(root), realpathSync(abs));
  return { abs, path: inside(rel) ? toPosix(rel) : toPosix(abs) };
}

export function loadConfig(root, configArg = null) {
  const { abs, path } = configPath(root, configArg);
  const cfg = emptyConfig(path);
  if (!existsSync(abs)) {
    if (configArg)
      cfg.warnings.push(
        `config file ${path} not found; using built-in behavior`,
      );
    return cfg;
  }
  let raw;
  try {
    raw = parseJsonc(readFileSync(abs, "utf8"));
  } catch (err) {
    throw new ConfigError(`cannot parse ${path}: ${err.message}`);
  }
  if (!isObject(raw))
    throw new ConfigError(`${path}: the top level must be a JSON object`);
  cfg.found = true;
  normalize(raw, cfg, root);
  return cfg;
}

// ── saving answers ───────────────────────────────────────────────────────────

// A minimal JSONC locator for fillAnswers, over text parseJsonc has accepted.
// Index past blanks and comments.
function skipBlank(src, i) {
  for (;;) {
    while (i < src.length && /\s/.test(src[i])) i++;
    if (src.startsWith("//", i)) {
      const nl = src.indexOf("\n", i);
      i = nl === -1 ? src.length : nl;
    } else if (src.startsWith("/*", i)) i = src.indexOf("*/", i + 2) + 2;
    else return i;
  }
}

function stringEnd(src, i) {
  let j = i + 1;
  while (j < src.length && src[j] !== '"') j += src[j] === "\\" ? 2 : 1;
  return j + 1;
}

// End of the value starting at i: a balanced object or array, a string, or a literal.
function valueEnd(src, i) {
  if (src[i] === '"') return stringEnd(src, i);
  if (src[i] !== "{" && src[i] !== "[") {
    while (i < src.length && !/[\s,}\]/]/.test(src[i])) i++;
    return i;
  }
  let depth = 0;
  while (i < src.length) {
    i = skipBlank(src, i);
    if (src[i] === '"') {
      i = stringEnd(src, i);
      continue;
    }
    if (src[i] === "{" || src[i] === "[") depth++;
    else if (src[i] === "}" || src[i] === "]") depth--;
    i++;
    if (!depth) break;
  }
  return i;
}

// { key: { keyStart, valueStart, valueEnd } } for the object opening at `open`.
function objectMembers(src, open) {
  const members = {};
  let i = open + 1;
  for (;;) {
    i = skipBlank(src, i);
    if (i >= src.length || src[i] === "}") return members;
    if (src[i] === ",") {
      i++;
      continue;
    }
    const keyStart = i;
    const keyEnd = stringEnd(src, i);
    const valueStart = skipBlank(src, skipBlank(src, keyEnd) + 1); // past the colon
    i = valueEnd(src, valueStart);
    members[JSON.parse(src.slice(keyStart, keyEnd))] = {
      keyStart,
      valueStart,
      valueEnd: i,
    };
  }
}

const isUnset = (v) =>
  v === undefined || v === null || (Array.isArray(v) && !v.length);
// JSON with object keys sorted, so key order doesn't count as a difference.
const canon = (v) =>
  JSON.stringify(v, (_, x) =>
    isObject(x)
      ? Object.fromEntries(
          Object.keys(x)
            .sort()
            .map((k) => [k, x[k]]),
        )
      : x,
  );

// Fills `answers` (normalized; null means not given) into the config text. A
// key is written only when it's missing, null or [] in the file, so comments,
// paths, skips and every value the user set stay as they are. Returns the new
// text, `saved` (keys written) and `kept` (keys whose file value differs from
// the answer and was left alone).
export function fillAnswers(text, answers) {
  const raw = parseJsonc(text);
  if (!isObject(raw))
    throw new ConfigError("the top level must be a JSON object");
  const editable = raw.answers === undefined || isObject(raw.answers);
  const saved = [];
  const kept = [];
  for (const k of ANSWER_KEYS) {
    if (answers[k] == null) continue;
    const current = editable ? raw.answers?.[k] : raw.answers;
    if (editable && isUnset(current)) saved.push(k);
    else if (
      !editable ||
      canon(normalizeAnswer(k, current)) !== canon(answers[k])
    )
      kept.push(k);
  }
  if (!saved.length) return { text, saved, kept };

  const member = (k) => `${JSON.stringify(k)}: ${JSON.stringify(answers[k])}`;
  const open = skipBlank(text, text.charCodeAt(0) === 0xfeff ? 1 : 0);
  const block = objectMembers(text, open).answers;
  const edits = []; // [start, end, replacement]
  if (!block) {
    edits.push([
      open + 1,
      open + 1,
      `\n  "answers": {\n${saved.map((k) => `    ${member(k)}`).join(",\n")}\n  },`,
    ]);
  } else {
    const inner = objectMembers(text, block.valueStart);
    const first = Object.values(inner)[0];
    const lead = first
      ? text.slice(text.lastIndexOf("\n", first.keyStart) + 1, first.keyStart)
      : "";
    const indent = first && /^\s*$/.test(lead) ? lead : "    ";
    const added = [];
    for (const k of saved) {
      if (inner[k])
        edits.push([
          inner[k].valueStart,
          inner[k].valueEnd,
          JSON.stringify(answers[k]),
        ]);
      else added.push(`\n${indent}${member(k)},`);
    }
    if (added.length)
      edits.push([block.valueStart + 1, block.valueStart + 1, added.join("")]);
  }
  let out = text;
  for (const [start, end, rep] of edits.sort((x, y) => y[0] - x[0]))
    out = out.slice(0, start) + rep + out.slice(end);

  // The result must read back as the same file plus exactly these answers.
  const expected = {
    ...raw,
    answers: {
      ...raw.answers,
      ...Object.fromEntries(saved.map((k) => [k, answers[k]])),
    },
  };
  if (canon(parseJsonc(out)) !== canon(expected))
    throw new Error("could not fill the answers into the config text");
  return { text: out, saved, kept };
}

// audit.mjs --save-config: fills `answers` (normalized; null means not given)
// into the config file, creating it from the template when it's missing.
// Writes nothing when no answer is new. Returns the facts' `config_save`:
// { path, status: "saved" | "unchanged" | "refused", found, created, saved,
// kept }, where `found` says whether the file is there after the call. A
// file that can't be parsed throws ConfigError.
export function saveAnswers(root, configArg, answers) {
  const { abs, path } = configPath(root, configArg);
  const found = existsSync(abs);
  // The audited repo is untrusted: a symlink at the config's name could
  // point the write at any file, so it's never written through.
  if (isSymlink(abs))
    return {
      path,
      status: "refused",
      found,
      created: false,
      saved: [],
      kept: [],
    };
  let result = { saved: [], kept: [] };
  if (ANSWER_KEYS.some((k) => answers[k] != null)) {
    try {
      result = fillAnswers(
        found ? readFileSync(abs, "utf8") : configTemplate(),
        answers,
      );
    } catch (err) {
      if (err instanceof SyntaxError || err instanceof ConfigError)
        throw new ConfigError(`cannot parse ${path}: ${err.message}`);
      throw err;
    }
    if (result.saved.length) writeFileSync(abs, result.text);
  }
  const written = result.saved.length > 0;
  return {
    path,
    status: written ? "saved" : "unchanged",
    found: found || written,
    created: written && !found,
    saved: result.saved,
    kept: result.kept,
  };
}

function isSymlink(abs) {
  try {
    return lstatSync(abs).isSymbolicLink();
  } catch {
    return false;
  }
}

// ── merging ──────────────────────────────────────────────────────────────────

// Per answer key: CLI flag > config > null. `sources` names where each came from.
// With `unattended` (audit.mjs --unattended: no one can answer), a flag answer
// is one the agent inferred ("inferred") and an answer neither gives is one it
// couldn't find ("not-found"), so the checks that need it score N/A.
export function mergeAnswers(
  flags = {},
  configAnswers = {},
  { unattended = false } = {},
) {
  const answers = {};
  const sources = {};
  for (const k of ANSWER_KEYS) {
    const from =
      flags[k] != null ? "flag" : configAnswers?.[k] != null ? "config" : null;
    answers[k] =
      from === "flag" ? flags[k] : from === "config" ? configAnswers[k] : null;
    sources[k] = !unattended
      ? from
      : from === "flag"
        ? "inferred"
        : (from ?? "not-found");
  }
  return { answers, sources };
}

// Built-in search paths extended (default) or replaced by a config.paths entry.
export function mergePaths(builtIn, entry) {
  if (!entry) return builtIn;
  return entry.replace
    ? [...entry.paths]
    : [...new Set([...builtIn, ...entry.paths])];
}

// What the repo config changed in this run, or null when it changed nothing
// and raised no warnings (so a config that only restates the defaults leaves
// no trace). Answers count only when the config supplied them (a flag beats
// the config); a path entry counts when it adds paths or replaces the
// built-in search; skips_applied lists every in-scope skip, scored by the
// script or not. `answer_discrepancies` (facts.answer_discrepancies) counts
// too. Same shape as the `config` block of the agent-written audit.
export function appliedConfig(facts) {
  const cfg = facts.config;
  if (!cfg) return null;
  const sources = facts.answer_sources ?? {};
  const answers_applied = Object.fromEntries(
    Object.keys(sources)
      .filter((k) => sources[k] === "config")
      .map((k) => [k, facts.answers?.[k] ?? null]),
  );
  const paths_applied = Object.fromEntries(
    Object.entries(cfg.paths ?? {})
      .filter(([, e]) => e && (e.paths?.length || e.replace))
      .map(([k, e]) => [k, { paths: [...e.paths], replace: !!e.replace }]),
  );
  const skips_applied = skipsInScope(facts);
  const warnings = [...(cfg.warnings ?? [])];
  const answer_discrepancies = [...(facts.answer_discrepancies ?? [])];
  const applied =
    Object.keys(answers_applied).length +
    Object.keys(paths_applied).length +
    skips_applied.length +
    answer_discrepancies.length;
  if (!applied && !warnings.length) return null;
  return {
    path: cfg.path,
    found: !!cfg.found,
    answers_applied,
    paths_applied,
    skips_applied,
    answer_discrepancies,
    warnings,
  };
}

// IDs of config skips, in report order.
export function skipsInScope(facts) {
  return Object.keys(facts.config?.skips ?? {}).sort(byOrder);
}
