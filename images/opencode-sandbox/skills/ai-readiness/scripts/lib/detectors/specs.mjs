import { isDir, listDir, readSafe, toPosix } from "./utils.mjs";

// ── Spec files ───────────────────────────────────────────────────────────────

// Heuristic: a directory whose name is `spec(s)?` containing 2+ subdirectories
// with markdown in them (each typically holding a spec + tasks + proofs/) is
// a spec root (Liatrio's layout among others); the markdown requirement keeps
// RSpec-style `spec/models/` test trees out. Spec files are working documents,
// so they are left out of the documentation set.
export const SPEC_DIR_CANDIDATES = ["docs/specs", "docs/spec", "specs", "spec", ".specs"];

// Tool-specific layouts. Their marker directories are strong enough evidence
// that a single spec subdirectory counts.
//   kiro:     .kiro/specs/<feature>/{requirements,design,tasks}.md
//   spec-kit: .specify/ (templates, memory) + specs/<NNN-feature>/{spec,plan,tasks}.md
//   openspec: openspec/specs/<capability>/spec.md + openspec/changes/<change>/
const KIRO_ROOT = ".kiro/specs";
const OPENSPEC_ROOT = "openspec";
const OPENSPEC_DIRS = ["openspec/specs", "openspec/changes"];

const subdirs = (dir) => {
  try {
    return listDir(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  } catch {
    return [];
  }
};

// Spec subdirectories (posix paths) for a detected root. OpenSpec keeps them
// one level down, and its archived changes are left out.
export function specDirs(root, tool) {
  if (tool === "openspec") {
    return OPENSPEC_DIRS.flatMap((d) => subdirs(d).filter((n) => n !== "archive").map((n) => `${d}/${n}`));
  }
  return subdirs(root).map((n) => toPosix(`${root}/${n}`));
}

// Markdown directly in `dir` or one level down.
function hasMarkdown(dir) {
  try {
    return listDir(dir, { withFileTypes: true }).some((e) =>
      (e.isFile() && /\.md$/i.test(e.name))
      || (e.isDirectory() && listDir(`${dir}/${e.name}`).some((f) => /\.md$/i.test(f))));
  } catch {
    return false;
  }
}

// Liatrio's spec skills name subdirs `NN-spec-<feature>` and files
// `NN-spec-<feature>.md` / `NN-tasks-<feature>.md`.
function looksLiatrio(dirs) {
  return dirs.some((d) => {
    if (/^\d+-spec-/.test(d.split("/").pop())) return true;
    try { return listDir(d).some((f) => /^\d+-(spec|tasks)-.*\.md$/i.test(f)); } catch { return false; }
  });
}

// Where detectSpecs looks, as named in verdict evidence.
const BUILT_IN_SEARCHED = ["docs/specs", "specs", KIRO_ROOT, OPENSPEC_ROOT];

// Tool for a spec root given in the config: its own layout when it is one of
// the tool roots, else what its subdirs look like.
function configuredTool(root, dirs) {
  if (root === KIRO_ROOT) return "kiro";
  if (root === OPENSPEC_ROOT) return "openspec";
  if (root === "specs" && isDir(".specify")) return "spec-kit";
  return looksLiatrio(dirs) ? "liatrio" : "generic";
}

// { detected, root, subdir_count, tool, source, searched }. `tool` is liatrio
// | kiro | spec-kit | openspec | generic, or null when nothing is detected;
// `subdir_count` counts spec subdirectories; `source` is "config", "built-in"
// or null; `searched` names the places looked in, for evidence.
//
// `paths.specs` (from .ai-readiness.jsonc) roots are tried first and need just
// one spec subdir with markdown, since naming the root is evidence enough; in
// replace mode they are the only places looked. Otherwise the generic
// candidates are tried next so a root found before tool detection existed is
// still the root, then the tool layouts.
export function detectSpecs(paths = {}) {
  const entry = paths.specs;
  const configured = entry?.paths ?? [];
  const searched = [...configured, ...(entry?.replace ? [] : BUILT_IN_SEARCHED.filter((d) => !configured.includes(d)))];
  const found = (root, subdirCount, tool, source) => ({ detected: true, root, subdir_count: subdirCount, tool, source, searched });
  for (const dir of configured) {
    if (!isDir(dir)) continue;
    const dirs = specDirs(dir, dir === OPENSPEC_ROOT ? "openspec" : null).filter(hasMarkdown);
    if (dirs.length) return found(dir, dirs.length, configuredTool(dir, dirs), "config");
  }
  if (!entry?.replace) {
    for (const dir of SPEC_DIR_CANDIDATES) {
      if (!isDir(dir)) continue;
      const dirs = specDirs(dir, null).filter(hasMarkdown);
      if (dirs.length < 2) continue;
      const tool = dir === "specs" && isDir(".specify") ? "spec-kit" : looksLiatrio(dirs) ? "liatrio" : "generic";
      return found(dir, dirs.length, tool, "built-in");
    }
    const kiro = specDirs(KIRO_ROOT, "kiro");
    if (kiro.length) return found(KIRO_ROOT, kiro.length, "kiro", "built-in");
    if (isDir(".specify")) {
      const kit = specDirs("specs", "spec-kit");
      if (kit.length) return found("specs", kit.length, "spec-kit", "built-in");
    }
    const open = specDirs(OPENSPEC_ROOT, "openspec");
    if (open.length) return found(OPENSPEC_ROOT, open.length, "openspec", "built-in");
  }
  return { detected: false, root: null, subdir_count: 0, tool: null, source: null, searched };
}

// ── committed spec files (Check no-committed-specs) ─────────────────────────────────────────

// Spec roots that count whatever their layout: Kiro's and Superpowers' own
// folders, where every file is a spec or a plan.
export const TOOL_SPEC_ROOTS = [KIRO_ROOT, "docs/superpowers/specs", "docs/superpowers/plans"];
const MAX_TRACKED_LISTED = 20;

// { tracked_roots, tracked_files, tracked_count }: the spec files `git
// ls-files` lists (`tracked`), under the detected spec root, the configured
// `paths.specs` roots and TOOL_SPEC_ROOTS. `tracked_roots` are the roots that
// hold tracked files; `tracked_files` lists up to MAX_TRACKED_LISTED of them.
// Untracked or gitignored spec files on disk don't count.
export function trackedSpecFiles(specs, paths = {}, tracked = []) {
  const candidates = [...new Set([
    ...(specs?.detected ? [specs.root] : []),
    ...(paths.specs?.paths ?? []),
    ...TOOL_SPEC_ROOTS,
  ].map((r) => toPosix(r).replace(/(.)\/+$/, "$1")))];
  const roots = [];
  const files = [];
  for (const path of tracked) {
    // Same relation as docs.mjs isUnder: "." is the whole repo, and a root
    // can be a single file.
    const root = candidates.find((r) => r === "." || path === r || path.startsWith(`${r}/`));
    if (!root) continue;
    if (!roots.includes(root)) roots.push(root);
    files.push(path);
  }
  return { tracked_roots: roots, tracked_files: files.slice(0, MAX_TRACKED_LISTED), tracked_count: files.length };
}

// ── planning workflow hints (Check planning-workflow) ──────────────────────────────────────

// Lines that say where specs or plans live. They never score Check planning-workflow (the
// answer does); they suggest the answer when the audit asks, so the scan
// favours recall.
// The acronym SDD still counts as a hint. It is case-sensitive, so a file name
// like `sdd.mjs` doesn't count.
const SDD_WORD_RE = /(?<![\w.])SDD(?![\w.])/;
const HINT_RE = new RegExp([
  // Longer phrases first, so the match names them.
  String.raw`\bplan mode\b`, String.raw`\bplan(?:s|ning|ned)?\b`,
  String.raw`\bspec[- ](?:driven|first)\b`, String.raw`\bspec(?:s|ification|ifications)?\b`,
  String.raw`\bdesign (?:docs?|documents?|reviews?)\b`, String.raw`\btech(?:nical)? designs?\b`,
  String.raw`\bproposals?\b`, String.raw`\bRFCs?\b`, String.raw`\bADRs?\b`, String.raw`\barchitecture decision records?\b`, String.raw`\bPRDs?\b`,
  String.raw`\bacceptance criteria\b`, String.raw`\buser stor(?:y|ies)\b`, String.raw`\bwork items?\b`, String.raw`\btickets?\b`,
  String.raw`\bbacklogs?\b`, String.raw`\bepics?\b`, String.raw`\bstories\b`, String.raw`\bdesign first\b`,
  // An outline or scope step before work ("outline the scope first", "a scope
  // doc"), but not a code or npm scope (`block-scoped`, `@scope/ui`, "out of scope").
  String.raw`\bscope (?:docs?|documents?)\b`, String.raw`\boutlin(?:e|es|ed|ing)\b[^.]{0,40}(?<![@\w/-])scope\b`,
  String.raw`\b(?:outlin(?:e|es|ed|ing)|(?<!\bof )(?<![@\w/-])scop(?:e|ing))\b[^.]{0,60}\b(?:before|first)\b`,
  String.raw`\bjira\b`, String.raw`\blinear\b`, String.raw`\bshortcut\b`, String.raw`\basana\b`, String.raw`\bazure boards\b`,
  String.raw`\btrello\b`, String.raw`\bclickup\b`, String.raw`\byoutrack\b`, String.raw`\bnotion\b`, String.raw`\bconfluence\b`,
  String.raw`\b(?:github|gitlab) (?:issues?|projects?|discussions?)\b`,
  String.raw`\b(?:reference|link)s?\b[^.]{0,20}\bissues?\b`,
  String.raw`\b(?:issues?|discussions?)\b[^.]{0,60}\b(?:before|first|start(?:s|ed|ing)?)\b`, String.raw`\b(?:before|first|start(?:s|ed|ing)?)\b[^.]{0,60}\b(?:issues?|discussions?)\b`,
].join("|"), "i");
const MAX_MENTIONS = 8;
const MAX_PER_FILE = 2;
const MAX_FILES = 400;
// What the scan reads: every tracked doc, agent rule file and issue or PR
// template, where teams write their workflow down, but not the audit outputs
// or vendored, generated and fixture trees.
const PLANNING_SKIP_RE = /(?:^|\/)(?:node_modules|vendor|third_party|fixtures?|testdata|__snapshots__)\//i;
const OUTPUT_RE = /^docs\/ai-native-/;
const DOC_EXT_RE = /\.(?:md|mdx|mdc|markdown|rst|txt|adoc|asciidoc|org)$/i;
const RULES_FILE_RE = /(?:^|\/)\.(?:cursor|windsurf|cline)rules$/;
const TEMPLATE_RE = /(?:^|\/)\.github\/(?:ISSUE_TEMPLATE|DISCUSSION_TEMPLATE)\/[^/]+\.ya?ml$/i;
const BARE_KEY_DOC_RE = /(?:^|\/)(?:readme|contributing|development|hacking)$/i;
export const isPlanningDoc = (p) => (DOC_EXT_RE.test(p) || RULES_FILE_RE.test(p) || TEMPLATE_RE.test(p) || BARE_KEY_DOC_RE.test(p))
  && !PLANNING_SKIP_RE.test(p) && !OUTPUT_RE.test(p);
// Changelogs say "spec" and "RFC" in release notes, which crowds out the
// lines that matter, so the scan skips them.
const CHANGELOG_RE = /(?:^|\/)(?:change(?:s|log)|history|news|releases?|release[-_ ]?notes)(?:\.\w+)?$/i;
// Read order: the key docs, .github and docs/ first, then the rest.
const docRank = (p) => /^(?:\.github\/)?(?:readme|contributing|development|agents|claude)(?:\.\w+)?$/i.test(p) || RULES_FILE_RE.test(p) ? 0
  : /^(?:\.github|docs)\//i.test(p) ? 1 : p.includes("/") ? 3 : 2;
export const planningReadOrder = (paths) => paths.filter((p) => isPlanningDoc(p) && !CHANGELOG_RE.test(p))
  .map((p, i) => [docRank(p), i, p]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map((x) => x[2]);
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// { mentions, files_read, files_unread }: { file, line, match, text } hits
// across `files` (the briefing first), at most MAX_MENTIONS in all and
// MAX_PER_FILE per file, from at most MAX_FILES files. `files_unread` counts
// the files the caps left unread. Fenced code is skipped.
export function planningMentions(files, root) {
  // A bare one-segment root (`specs`) must appear as a path (`specs/`).
  const rootTail = root?.includes("/") ? "(?:/|(?![\\w-]))" : "/";
  const rootRe = root ? new RegExp(`(?<![\\w./-])${escapeRe(root)}${rootTail}`) : null;
  const out = [];
  const unique = [...new Set(files.filter(Boolean))];
  let read = 0;
  let tried = 0;
  for (const file of unique.slice(0, MAX_FILES)) {
    if (out.length >= MAX_MENTIONS) break;
    tried++;
    const content = readSafe(file);
    if (!content) continue;
    read++;
    let fenced = false;
    let inFile = 0;
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length && out.length < MAX_MENTIONS && inFile < MAX_PER_FILE; i++) {
      if (/^\s*(```|~~~)/.test(lines[i])) { fenced = !fenced; continue; }
      if (fenced) continue;
      const m = lines[i].match(SDD_WORD_RE) ?? (rootRe && lines[i].match(rootRe)) ?? lines[i].match(HINT_RE);
      if (m) { out.push({ file, line: i + 1, match: m[0], text: lines[i].trim().slice(0, 120) }); inFile++; }
    }
  }
  return { mentions: out, files_read: read, files_unread: unique.length - tried };
}
