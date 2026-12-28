// Doc references: the commands and repo paths a key doc names,
// checked against the task-runner targets and the tracked tree. Check doc-paths-resolve
// scores the paths and links (`docs_refs`); the docs judge's input
// (Check docs-match-code) shows the commands too. No model is involved, and nothing from
// the repo is run.
//
// What counts as a reference:
// - commands (`npm run x`, `make x`, `just x`, `tox -e x`, …) in shell fences
//   and inline code, resolved the same way Check development-guide resolves a dev guide's;
// - path-shaped tokens with a `/` in inline code and shell fences, and the
//   targets of relative markdown links.
// Skipped, because they aren't repo paths: URLs, domains and import paths
// (`github.com/x/y`), scoped packages, placeholders (`<name>`, `path/to/x`,
// `xxx`, `$VAR`, `*`), home and absolute paths, flags, files a command writes
// (`--out x`, `> x`), and two-word slugs (`owner/repo`, `and/or`, `N/A`) whose
// first word isn't a folder in the repo.
// A path resolves when it's tracked (file or folder) as written, relative to
// the doc's folder, or as the tail of a tracked path (docs often name
// `scripts/lib/` inside a package).
// Not reported either, because the doc may well be right: paths .gitignore
// matches (a venv or build output the steps create), and anything after a
// step that makes a new project (`npx create-x`, `cookiecutter`, a `cd` out of
// the repo) up to the next heading, since those steps run in the new app.

import { execFileSync } from "node:child_process";
import { posix } from "node:path";
import { readSafe, trackedFiles } from "./utils.mjs";
import { isLinguistMarked } from "./not-source.mjs";
import { extractCommands, requiredTargets, targetIndex } from "./docs.mjs";
import {
  codeBlocks,
  extractMdLinks,
  outsideCodeBlocks,
  SHELL_LANG_RE,
} from "./markdown.mjs";

const MAX_BROKEN = 20;

const DOMAIN_RE =
  /^[\w-]+(\.[\w-]+)*\.(com|org|net|io|dev|app|co|gov|edu|ai|sh|me|xyz|cloud|run|page|so|in|us|uk|de)$/i;
const PLACEHOLDER_SEG_RE =
  /^(x{2,}|\.{3}|…|foo|bar|baz|qux|example|examples?-?\w*|your[-_]?\w*|my[-_][\w-]+|some[-_]?\w*|name|path|to)$/i;
const PATHY_RE = /^[\w.@+-]+(\/[\w.@+-]+)*\/?$/;
const OUTPUT_FLAG_RE = /^(>|>>|-o|--out|--output|--out-file|--outfile)$/;

// "./a/b/", "a/b." or "(a/b)" → "a/b".
const clean = (tok) =>
  tok
    .replace(/^[("'`[]+|[)"'`\],.:;!?]+$/g, "")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");

// A token worth checking as a repo path, or null.
function pathRef(raw) {
  if (/[<>{}$*%|=`~\\]/.test(raw) || /^(-|\/|~|@|#)/.test(raw)) return null;
  if (
    /^[a-z][\w+.-]*:/i.test(raw) ||
    raw.startsWith("www.") ||
    raw.startsWith("//")
  )
    return null;
  const p = clean(raw);
  if (!p.includes("/") || !PATHY_RE.test(p) || p.startsWith("@")) return null;
  const segs = p.split("/");
  if (
    segs.some((s) => !s || PLACEHOLDER_SEG_RE.test(s)) ||
    DOMAIN_RE.test(segs[0])
  )
    return null;
  if (p.includes("path/to/")) return null;
  return p;
}

// A file name without a folder (`config.example.yml`, `.env`, `Makefile`).
// Known file extensions and build-file names only, so code like
// `console.log` or `os.path` isn't one, and a bare extension (`.md`) isn't a
// file.
const FILE_EXTS =
  "jsonc?|json5|ya?ml|toml|ini|cfg|conf|md|mdx|txt|csv|lock|xml|html?|css|s[ac]ss|less|[cm]?js|tsx?|jsx|vue|svelte|py|ipynb|rb|go|rs|java|kts?|cs|c|h|cc|cpp|hpp|swift|php|sh|ps1|sql|graphql|gql|proto|tf|gradle|properties|pem|example|sample|template|dist";
const BUILD_NAMES =
  "(?:Makefile|GNUmakefile|Justfile|Rakefile|Gemfile|Procfile|Vagrantfile|Brewfile|Taskfile|(?:Docker|Container)file(?:\\.[\\w-]+)?|LICEN[CS]E|NOTICE|CODEOWNERS)";
const FILE_NAME_RE = new RegExp(
  `^(?:[\\w-][\\w.-]*\\.(?:${FILE_EXTS})|\\.[\\w-]+(?:\\.[\\w-]+)*|${BUILD_NAMES})$`,
  "i",
);
const BUILD_NAME_RE = new RegExp(`^${BUILD_NAMES}$`, "i");
const BARE_EXT_RE = new RegExp(`^\\.(?:${FILE_EXTS})$`, "i");
// Words shaped like file names that name something else: a product
// (`Node.js`, `.NET`), a method call (`.then`), or a dotfile in the reader's
// home rather than the repo (`.bashrc`).
const NOT_A_FILE_RE =
  /^(?:(?:node|vue|next|nuxt|express|three|d3|chart|ember|backbone|socket\.io|alpine|solid|preact|deno)\.js|\.(?:then|catch|finally|map|filter|reduce|forEach|push|length|call|apply|bind|log)|\.(?:bashrc|bash_profile|zshrc|zprofile|profile|inputrc|vimrc))$/i;
const notAFile = (t) => NOT_A_FILE_RE.test(t) || /^\.[A-Z]+$/.test(t);

// The commands and paths `text` names: [{ line, kind, ref, targets? }].
// `kind` is "command", "path" or "link"; with `names`, also "name" for file
// names without a folder. Each ref is listed once, at its first line that
// `skip` doesn't rule out, so a mention inside a skipped stretch doesn't hide
// a later one.
export function namedRefs(text, { names = false, skip = () => false } = {}) {
  const out = [];
  const seen = new Set();
  const add = (r) => {
    const key = `${r.kind}\0${r.ref}`;
    if (!seen.has(key) && !skip(r.line)) {
      seen.add(key);
      out.push(r);
    }
  };
  for (const c of extractCommands(text)) {
    if (!c.elsewhere)
      add({
        line: c.line,
        kind: "command",
        ref: c.command,
        targets: requiredTargets(c.command),
      });
  }
  const lines = text.split(/\r?\n/);
  const tokensOf = (s, line) => {
    const toks = s
      .trim()
      .replace(/^(?:\$|>|PS[^>]*>)\s+/, "")
      .split(/\s+/);
    toks.forEach((t, i) => {
      if (i > 0 && OUTPUT_FLAG_RE.test(toks[i - 1])) return;
      if (/^--?[\w-]+=/.test(t)) t = t.slice(t.indexOf("=") + 1);
      const p = pathRef(t);
      if (p) add({ line, kind: "path", ref: p });
      else if (
        names &&
        FILE_NAME_RE.test(clean(t)) &&
        !BARE_EXT_RE.test(clean(t)) &&
        !notAFile(clean(t))
      )
        add({ line, kind: "name", ref: clean(t) });
    });
  };
  for (const b of codeBlocks(text)) {
    if (!SHELL_LANG_RE.test(b.lang ?? "")) continue;
    for (let i = b.start; i < b.end - 1; i++)
      if (!/^\s*#/.test(lines[i]))
        tokensOf(lines[i].replace(/\s#.*$/, ""), i + 1);
  }
  outsideCodeBlocks(text).forEach((l, i) => {
    for (const m of l.matchAll(/`([^`]+)`/g)) tokensOf(m[1], i + 1);
    for (const target of extractMdLinks(l)) {
      const p = pathRef(target.replace(/[?#].*$/, ""));
      const bare = target.replace(/[?#].*$/, "").replace(/^\.\//, "");
      if (
        p ||
        ((/^[\w.-]+\.\w+$/.test(bare) || BUILD_NAME_RE.test(bare)) &&
          !/^[a-z][\w+.-]*:/i.test(target))
      )
        add({ line: i + 1, kind: "link", ref: p ?? clean(bare) });
    }
  });
  return out;
}

const VENDORED_TAIL =
  /(^|\/)(node_modules|vendor|third_party|bower_components)(\/|$)/;

// Tracked files plus every folder that holds one.
export function treeIndex() {
  const files = new Set(trackedFiles());
  const dirs = new Set();
  for (const f of files) {
    const parts = f.split("/");
    for (let i = 1; i < parts.length; i++)
      dirs.add(parts.slice(0, i).join("/"));
  }
  // Vendored copies never stand in for a path the docs name: `lib/server.js`
  // isn't resolved by node_modules/pkg/lib/server.js.
  const tails = [...files, ...dirs].filter(
    (p) => !VENDORED_TAIL.test(p) && !isLinguistMarked(p),
  );
  const dirNames = new Set(
    [...dirs].map((d) => d.slice(d.lastIndexOf("/") + 1)),
  );
  return { files, dirs, tails, dirNames };
}

// The tracked files and folders `ref`, named in `doc`, points at: as
// written, or relative to the doc's folder; failing those, up to `limit`
// tracked paths it is the tail of. A name with no extension also matches a
// script, as `node ./sandbox/client` runs sandbox/client.js. Check doc-paths-resolve and the
// judge's input both resolve refs through this.
const SCRIPT_EXTS = ["", ".js", ".mjs", ".cjs", ".ts"];
export function refTargets(ref, doc, tree = treeIndex(), limit = 3) {
  const exts = /\.[^/]+$/.test(ref) ? [""] : SCRIPT_EXTS;
  const hit = (p) =>
    tree.dirs.has(p)
      ? p
      : exts.map((e) => p + e).find((f) => tree.files.has(f));
  const rel = posix.normalize(posix.join(posix.dirname(doc), ref));
  const exact = [
    ...new Set(
      [ref, rel]
        .filter((p) => !p.startsWith(".."))
        .map(hit)
        .filter(Boolean),
    ),
  ];
  if (exact.length || ref.startsWith("..")) return exact;
  const out = [];
  for (const e of exts) {
    for (const p of tree.tails) {
      if (!p.endsWith(`/${ref}${e}`) || out.includes(p)) continue;
      out.push(p);
      if (out.length >= limit) return out;
    }
  }
  return out;
}

// "exact" (as written or relative to the doc), "tail" (only as the tail of a
// tracked path) or null.
function resolution(ref, doc, tree) {
  const hit = refTargets(ref, doc, tree, 1)[0];
  if (!hit) return null;
  const rel = posix.normalize(posix.join(posix.dirname(doc), ref));
  const exts = /\.[^/]+$/.test(ref) ? [""] : SCRIPT_EXTS;
  return [ref, rel].some((p) => exts.some((e) => p + e === hit))
    ? "exact"
    : "tail";
}

// A slug-shaped two-word ref (`owner/repo`, `and/or`) that isn't a path here.
const slugLike = (ref, tree) => {
  const segs = ref.split("/");
  return (
    segs.length === 2 &&
    !segs.some((s) => s.includes(".")) &&
    !tree.dirNames.has(segs[0])
  );
};

// A step that makes a new project: what follows it runs in that project.
const SCAFFOLD_RE =
  /(?:^|[\s;&|(])(?:npx\s+(?:-\S+\s+)*(?:create-[\w-]+|[\w@/.-]*generator)|(?:npm|yarn|pnpm|bun)\s+(?:create|init)\s+[\w@]|(?:npm|yarn|pnpm)\s+(?:i|install|add|global\s+add)\s+(?:-g\s+|--global\s+)?[\w@/.-]*(?:generator|create-)|cookiecutter\s|copier\s+copy\s|django-admin\s+startproject|rails\s+new\s|cargo\s+(?:new|generate)\s|dotnet\s+new\s)/;
const CD_RE = /(?:^|[\s;&|(])(?:cd|pushd)\s+([^\s;&|)]+)/g;

// The first line of each stretch of `text` that runs in a project made by
// the doc's own steps, and where that stretch ends (the next heading).
// A `cd` into a folder that isn't in the repo counts, unless the section
// cloned this repo first.
function scaffoldedSpans(text, tree) {
  const lines = text.split(/\r?\n/);
  const outside = outsideCodeBlocks(text);
  const code = lines.map(() => []);
  for (const b of codeBlocks(text)) {
    if (!SHELL_LANG_RE.test(b.lang ?? "")) continue;
    for (let i = b.start; i < b.end - 1; i++)
      code[i].push(lines[i].replace(/^\s*(?:\$|>|PS[^>]*>)\s+/, ""));
  }
  outside.forEach((l, i) => {
    for (const m of l.matchAll(/`([^`]+)`/g)) code[i].push(m[1]);
  });
  const inRepo = (dir) => {
    const d = dir.replace(/^\.\//, "").replace(/\/+$/, "");
    return (
      !d ||
      d === "." ||
      d.startsWith("..") ||
      /[$<{%]/.test(d) ||
      tree.dirs.has(d) ||
      tree.tails.some((p) => p.endsWith(`/${d}`))
    );
  };
  const spans = [];
  let cloned = false;
  let from = null;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s{0,3}#{1,6}\s/.test(outside[i])) {
      if (from !== null) spans.push([from, i + 1]);
      from = null;
      cloned = false;
    }
    for (const c of code[i]) {
      if (/\bgit\s+clone\s/.test(c)) cloned = true;
      const leaves = [...c.matchAll(CD_RE)].some(
        (m) => !cloned && !inRepo(m[1]),
      );
      if (from === null && (SCAFFOLD_RE.test(c) || leaves)) from = i + 2;
    }
  }
  if (from !== null) spans.push([from, Infinity]);
  return (line) => spans.some(([a, b]) => line >= a && line < b);
}

// Which of `paths` .gitignore matches. Repo paths only, after `--`.
function ignoredPaths(paths) {
  const list = [...new Set(paths)].filter((p) => p && !p.startsWith(".."));
  if (!list.length) return new Set();
  let out;
  try {
    out = execFileSync("git", ["check-ignore", "--no-index", "--", ...list], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch (e) {
    out = typeof e.stdout === "string" ? e.stdout : ""; // exit 1: none matched
  }
  return new Set(out.split(/\r?\n/).filter(Boolean));
}

// Each ref `text` (the doc at `doc`) names, with `found`.
export function checkRefs(doc, text, taskRunners, tree = treeIndex()) {
  const index = targetIndex(taskRunners);
  const target = ([runner, name]) =>
    name === null ? index.has(runner) : Boolean(index.get(runner)?.has(name));
  const scaffolded = scaffoldedSpans(text, tree);
  const out = [];
  const missing = [];
  for (const r of namedRefs(text, { skip: scaffolded })) {
    if (r.kind === "command") {
      out.push({ ...r, found: r.targets.every(target) });
      continue;
    }
    const how = resolution(r.ref, doc, tree);
    const found = how !== null;
    if (!found && r.kind === "path" && slugLike(r.ref, tree)) continue;
    const ref = { ...r, found, ...(how === "tail" ? { tail: true } : {}) };
    if (!found) missing.push(ref);
    out.push(ref);
  }
  const relOf = (ref) => posix.normalize(posix.join(posix.dirname(doc), ref));
  const ignored = ignoredPaths(missing.flatMap((r) => [r.ref, relOf(r.ref)]));
  return out.filter(
    (r) => r.found || !(ignored.has(r.ref) || ignored.has(relOf(r.ref))),
  );
}

// `docs_refs` facts for the key docs: how many paths and file links they
// name, and the ones that don't resolve. Commands are left out: Checks clone-to-running and
// 9 score those.
export function docRefs(docs, taskRunners) {
  const tree = treeIndex();
  let checked = 0;
  const broken = [];
  const tail = [];
  const names = [];
  for (const doc of docs) {
    const text = readSafe(doc);
    if (text == null) continue;
    for (const r of checkRefs(doc, text, taskRunners, tree)) {
      if (r.kind === "command") continue;
      checked++;
      if (!r.found)
        broken.push({ doc, line: r.line, kind: r.kind, ref: r.ref });
      else if (r.tail) tail.push({ doc, line: r.line, ref: r.ref });
    }
    for (const n of docNames(doc, text, tree))
      if (!n.found) names.push({ doc, line: n.line, ref: n.ref });
  }
  return {
    docs,
    checked,
    broken: broken.slice(0, MAX_BROKEN),
    broken_count: broken.length,
    tail_matches: tail.slice(0, MAX_BROKEN),
    tail_count: tail.length,
    missing_names: names.slice(0, MAX_BROKEN),
    missing_names_count: names.length,
  };
}

// File names without a folder that `text` names, each with `found`. One
// can't be checked as a path, so it's found when a tracked file or folder
// anywhere outside vendored copies has that name; a gitignored name is a file
// the reader creates. Check doc-paths-resolve and the docs judge both read these.
export function docNames(doc, text, tree = treeIndex()) {
  const scaffolded = scaffoldedSpans(text, tree);
  const names = namedRefs(text, { names: true, skip: scaffolded }).filter(
    (r) => r.kind === "name",
  );
  const base = new Set(tree.tails.map((p) => posix.basename(p)));
  const ignored = ignoredPaths(
    names.filter((n) => !base.has(n.ref)).map((n) => n.ref),
  );
  return names.map((n) => ({
    line: n.line,
    kind: "name",
    ref: n.ref,
    found: base.has(n.ref) || ignored.has(n.ref),
  }));
}
