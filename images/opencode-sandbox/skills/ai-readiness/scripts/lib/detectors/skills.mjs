import { execFileSync } from "node:child_process";
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, posix, relative, resolve } from "node:path";
import {
  insideRepo,
  isDir,
  isFile,
  lineCount,
  listDir,
  literal,
  readSafe,
  toPosix,
  trackedFiles,
} from "./utils.mjs";
import { parseJsonc } from "./jsonc.mjs";
import { tomlEntries } from "./inventory.mjs";
import { mergePaths } from "../config.mjs";

// ── skill package detection ──────────────────────────────────────────────────

// A directory containing `SKILL.md` is an agent-skill package (Anthropic / the
// `npx skills` convention). Skill packages are instructional content of their
// own kind and will be audited by later sections of the checklist; they should
// NOT be treated as project documentation. We list them in the JSON so later
// sections can pick them up, and we exclude all files under their directories
// from the documentation set.
//
// The dot folders whose skills/ some harness reads, per its docs (checked
// 2026-11): .agents (the shared folder most harnesses read), plus each
// harness's own (.agent is Factory Droid's alias, .clinerules Cline's).
const HARNESS_FOLDERS = [
  "agents",
  "claude",
  "github",
  "cursor",
  "gemini",
  "devin",
  "windsurf",
  "codex",
  "opencode",
  "kiro",
  "roo",
  "factory",
  "junie",
  "goose",
  "augment",
  "qwen",
  "cline",
  "clinerules",
  "warp",
  "copilot",
  "cognition",
  "codeium",
  "agent",
];
export const SKILL_SEARCH_ROOTS = [
  ".github/skills",
  ".claude/skills",
  "skills",
  ".agents/skills",
  ...HARNESS_FOLDERS.map((h) => `.${h}/skills`).filter(
    (d) => ![".github/skills", ".claude/skills", ".agents/skills"].includes(d),
  ),
];

// Spec detection lives in specs.mjs; re-exported for existing importers.
export { SPEC_DIR_CANDIDATES, detectSpecs } from "./specs.mjs";

// ── skills directory ─────────────────────────────────────────────────────────

// Skills checks: is organizational knowledge packaged as installable skills?
// Convention: skill packages live under `.agents/skills/<name>/SKILL.md` and
// Claude Code resolves them via `.claude/skills/` → `.agents/skills/` symlink
// (workaround for anthropics/claude-code#31005).

// A SKILL.md's YAML frontmatter and the body after it. Line endings are
// normalized first: a file saved on Windows has CRLF endings (or bare CR),
// and `.` won't match the `\r`.
function splitFrontmatter(content) {
  const text = content.replace(/\r\n?/g, "\n");
  const m = text.match(/^---\s*\n([\s\S]*?)\n---[^\n]*(?:\n|$)/);
  return m
    ? { yaml: m[1], body: text.slice(m[0].length) }
    : { yaml: null, body: text };
}

// Extract a single scalar field from YAML-style frontmatter (--- ... ---).
// Handles block scalars: >- (folded, strip trailing newline) and variants.
export function extractFrontmatterField(content, field) {
  const { yaml } = splitFrontmatter(content);
  if (yaml === null) return null;
  const lines = yaml.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const keyMatch = lines[i].match(new RegExp(`^${field}:\\s*(.*)$`));
    if (!keyMatch) continue;
    const raw = keyMatch[1].trim();
    // Block scalar indicators: >, >-, |, |-, >+, |+
    if (/^[>|][+-]?$/.test(raw)) {
      const folded = raw.startsWith(">");
      const continuation = [];
      for (let j = i + 1; j < lines.length; j++) {
        if (/^\s/.test(lines[j])) continuation.push(lines[j].trim());
        else break;
      }
      return folded ? continuation.join(" ") : continuation.join("\n");
    }
    return raw.replace(/^['"]|['"]$/g, "");
  }
  return null;
}

// Check skills-cover-org-knowledge: how much a SKILL.md says past its frontmatter. `body_lines`
// counts non-blank lines that aren't headings; a stub has none, or only a
// line or two of filler. The model judges whether a skill is tied to the
// repo; this only flags the empty ones.
// A line is filler only when it's mostly filler: the whole line is a filler
// phrase ("Follow best practices.", "TODO"), or it's short, has a filler word
// and names no path or link. "Follow our team best practices in
// docs/conventions.md: ..." is real guidance.
const FILLER_WORD_RE =
  /best practices|\bTODO\b|\bTBD\b|placeholder|coming soon/i;
const FILLER_LINE_RE =
  /^(?:(?:follow|use|apply)\s+)?(?:(?:the|our)\s+)?(?:\w+\s+)?(?:best practices|todo|tbd|placeholder|coming soon)$/i;
const NAMES_PATH_RE =
  /[\w-]+\/[\w./-]+|\w\.(?:md|mdx|json|ya?ml|toml|txt)\b|\]\(|https?:\/\//i;
const MAX_FILLER_CHARS = 60;
const isFiller = (line) => {
  const bare = line
    .replace(/^[-*>\s]+/, "")
    .replace(/[.:;!,\s]+$/, "")
    .trim();
  if (FILLER_LINE_RE.test(bare)) return true;
  return (
    FILLER_WORD_RE.test(line) &&
    line.length <= MAX_FILLER_CHARS &&
    !NAMES_PATH_RE.test(line)
  );
};
function skillBody(content) {
  const lines = splitFrontmatter(content)
    .body.split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !/^#{1,6}\s/.test(l));
  return {
    body_lines: lines.length,
    stub: lines.length === 0 || (lines.length <= 2 && lines.every(isFiller)),
  };
}

// `skills` is config.paths.skills ({ paths, replace }): each configured
// directory is a housing root like SKILL_SEARCH_ROOTS (and a package itself
// when it holds a SKILL.md). With `replace`, only the configured roots are
// searched and the top-level scan is skipped. Packages found under a
// configured root carry `source: "config"`.
export function detectSkillPackages({ skills } = {}) {
  const configured = new Set(skills?.paths ?? []);
  const found = new Map(); // path -> { path, skill_md_path, skill_md_line_count, name, description, has_description }
  // Real directories already noted. `.claude/skills` is commonly a symlink to
  // `.agents/skills`; without this every skill would be listed twice, and the
  // symlinked copy would look untracked to git.
  const seenReal = new Set();
  const note = (skillMdPath, fromConfig = false) => {
    const dir = toPosix(dirname(skillMdPath));
    if (found.has(dir)) return;
    let real = dir;
    try {
      real = realpathSync(dir);
    } catch {
      /* keep the lexical path */
    }
    if (seenReal.has(real)) return;
    seenReal.add(real);
    const content = readSafe(skillMdPath) ?? "";
    const name = extractFrontmatterField(content, "name");
    const description = extractFrontmatterField(content, "description");
    found.set(dir, {
      path: dir,
      skill_md_path: toPosix(skillMdPath),
      skill_md_line_count: lineCount(skillMdPath),
      name,
      description,
      has_description:
        typeof description === "string" && description.length > 0,
      ...skillBody(content),
      ...(fromConfig ? { source: "config" } : {}),
    });
  };

  // Common housing directories: enumerate immediate subdirs. Symlinked roots go
  // last so a skill is reported under its real (git-tracked) path.
  const isLink = (p) => {
    try {
      return lstatSync(p).isSymbolicLink();
    } catch {
      return false;
    }
  };
  const searchRoots = mergePaths(SKILL_SEARCH_ROOTS, skills);
  const roots = [
    ...searchRoots.filter((b) => !isLink(b)),
    ...searchRoots.filter(isLink),
  ];
  for (const p of configured)
    if (/(^|\/)SKILL\.md$/.test(p) && isFile(p)) note(p, true);
  for (const base of roots) {
    if (!isDir(base)) continue;
    const fromConfig = configured.has(base);
    const at = base === "." ? "" : `${base}/`;
    if (fromConfig && isFile(`${at}SKILL.md`)) note(`${at}SKILL.md`, true);
    try {
      const subs = listDir(base, { withFileTypes: true }).filter((e) =>
        e.isDirectory(),
      );
      for (const s of subs) {
        const skillMd = `${at}${s.name}/SKILL.md`;
        if (isFile(skillMd)) note(skillMd, fromConfig);
      }
    } catch {
      /* ignore */
    }
  }
  if (skills?.replace) return [...found.values()];

  // Top-level subdirectories with a SKILL.md (this repo's own layout).
  try {
    const entries = listDir(".", { withFileTypes: true });
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (e.name.startsWith(".") && e.name !== ".github") continue;
      if (e.name === "node_modules" || e.name === "vendor") continue;
      const skillMd = `${e.name}/SKILL.md`;
      if (isFile(skillMd)) note(skillMd);
    }
  } catch {
    /* ignore */
  }

  // Committed packages deeper down (packages/web/.claude/skills) or in a
  // plugin, as Check ships-agent-skills counts them.
  for (const pkg of shippedPackagePaths({ skills })) {
    const skillMd = pkg === "." ? "SKILL.md" : `${pkg}/SKILL.md`;
    if (isFile(skillMd)) note(skillMd);
  }

  return [...found.values()];
}

// `skills` is config.paths.skills: configured directories count as the skills
// directory alongside .agents/skills (or instead of it, with `replace`), and
// `.claude/skills` may point at any of them.
export function checkSkillsDir({ skills: entry } = {}) {
  const AGENTS_SKILLS = ".agents/skills";
  const CLAUDE_SKILLS = ".claude/skills";
  const configured = (entry?.paths ?? []).filter(isDir);
  const dirs = mergePaths(
    [AGENTS_SKILLS],
    entry && { ...entry, paths: configured },
  ).filter(isDir);

  // .agents/skills/ — enumerate subdirs that contain SKILL.md, capturing frontmatter
  const agentsExists = dirs.length > 0;
  const skills = [];
  const seenReal = new Set();
  const add = (dir, skillMdPath) => {
    if (!isFile(skillMdPath)) return;
    let real = dir;
    try {
      real = realpathSync(dir);
    } catch {
      /* keep the lexical path */
    }
    if (seenReal.has(real)) return;
    seenReal.add(real);
    const content = readSafe(skillMdPath) ?? "";
    const name = extractFrontmatterField(content, "name");
    const description = extractFrontmatterField(content, "description");
    skills.push({
      path: toPosix(dir),
      name,
      description,
      has_description:
        typeof description === "string" && description.length > 0,
    });
  };
  for (const base of dirs) {
    if (configured.includes(base)) add(base, `${base}/SKILL.md`);
    try {
      for (const e of listDir(base, { withFileTypes: true })) {
        if (e.isDirectory())
          add(`${base}/${e.name}`, `${base}/${e.name}/SKILL.md`);
      }
    } catch {
      /* ignore */
    }
  }

  // .claude/skills/ — must be a symlink that resolves back to .agents/skills
  let claudeExists = false;
  let claudeIsSymlink = false;
  let claudeTarget = null;
  let claudePointsToAgentsSkills = false;
  try {
    const lst = lstatSync(CLAUDE_SKILLS);
    claudeExists = true;
    claudeIsSymlink = lst.isSymbolicLink();
    if (claudeIsSymlink) {
      const raw = readlinkSync(CLAUDE_SKILLS);
      claudeTarget = toPosix(raw);
      // Resolve the target relative to .claude/ and compare to the skills dirs
      const resolved = toPosix(relative(".", resolve(".claude", raw)));
      claudePointsToAgentsSkills = mergePaths([AGENTS_SKILLS], entry).includes(
        resolved,
      );
    }
  } catch {
    /* doesn't exist */
  }

  const allHaveDescriptions =
    skills.length > 0 && skills.every((s) => s.has_description);

  return {
    shipped: shippedSkills({ skills: entry }),
    agents_skills_dir: {
      exists: agentsExists,
      path: dirs[0] ?? AGENTS_SKILLS,
      // Existing directories the config added (or, with replace, the only ones).
      configured_paths: configured.filter((p) => dirs.includes(p)),
      skill_count: skills.length,
      all_have_descriptions: allHaveDescriptions,
      skills,
    },
    claude_skills_symlink: {
      exists: claudeExists,
      is_symlink: claudeIsSymlink,
      symlink_target: claudeTarget,
      points_to_agents_skills: claudePointsToAgentsSkills,
    },
  };
}

// ── skills the repo ships (Check ships-agent-skills) ─────────────────────────────────────────

// The skills folder each harness reads, per its docs.
export const HARNESS_SKILL_DIRS = [
  ".agents/skills",
  ".claude/skills",
  ".github/skills",
  ".cursor/skills",
  ".gemini/skills",
  ".devin/skills",
  ".windsurf/skills",
];
// A harness skills folder at any depth (packages/web/.claude/skills in a
// monorepo), or a root skills/ folder (the anthropics/skills layout).
const SKILL_FOLDER_RE = new RegExp(
  `(?:^|/)\\.(?:${HARNESS_FOLDERS.join("|")})/skills$|^skills$`,
);
// Skills here are tests or vendored copies, not the repo's own.
const NOT_SKILL_DIR_RE =
  /(?:^|\/)(?:node_modules|vendor|third_party|tests?|__tests__|spec|fixtures?|testdata|examples?|samples?)\//;
// A local plugin: one harness's manifest, with skills under the plugin's skills/.
// .plugin is Copilot's legacy (OpenPlugin) location; .github/plugin holds its
// marketplace.json, not a manifest.
const PLUGIN_MANIFEST_RE =
  /(^|\/)(?:\.claude-plugin|\.codex-plugin|\.cursor-plugin|\.devin-plugin|\.factory-plugin|\.plugin)\/plugin\.json$/;
// The Agent Plugins manifest (agent-plugins.org): plugin.json at the plugin's
// root. The name is common outside agent tools, so it counts only with a
// skills/<name>/SKILL.md beside it.
const AGENT_PLUGIN_RE = /(^|\/)plugin\.json$/;

// Tracked SKILL.md files sorted by where they sit. `seen` is every package in
// a skills folder or plugin; `other` holds the rest, by parent folder.
function scanTracked(entry) {
  const tracked = trackedFiles();
  const roots = mergePaths(HARNESS_SKILL_DIRS, entry);
  const configuredPkgs = new Set(
    (entry?.paths ?? []).map((p) => p.replace(/\/?SKILL\.md$/, "") || "."),
  );
  const folders = new Map();
  const seen = new Set();
  const add = (map, key, pkg) => {
    if (seen.has(pkg)) return;
    seen.add(pkg);
    map.set(key, [...(map.get(key) ?? []), pkg]);
  };
  const skillMds = tracked
    .filter((p) => /(^|\/)SKILL\.md$/.test(p))
    .map((p) => {
      const pkg = p.replace(/\/?SKILL\.md$/, "") || ".";
      return {
        pkg,
        parent: pkg.includes("/") ? pkg.slice(0, pkg.lastIndexOf("/")) : ".",
      };
    });
  const parents = new Set(skillMds.map((s) => s.parent));
  // Plugin root -> its manifest files.
  const manifests = new Map();
  for (const p of tracked) {
    const vendor = PLUGIN_MANIFEST_RE.test(p);
    if (!vendor && !AGENT_PLUGIN_RE.test(p)) continue;
    const root =
      p.replace(vendor ? PLUGIN_MANIFEST_RE : AGENT_PLUGIN_RE, "") || ".";
    if (!vendor && !parents.has(root === "." ? "skills" : `${root}/skills`))
      continue;
    manifests.set(root, [...(manifests.get(root) ?? []), p]);
  }
  const pluginRoots = [...manifests.keys()];
  // Plugins first, so a plugin's skills are listed under it.
  const plugins = new Map();
  const other = new Map();
  for (const { pkg, parent } of skillMds) {
    // Only the folders above the package: a skill named spec or test counts.
    if (NOT_SKILL_DIR_RE.test(`${parent}/`)) continue;
    const plugin = pluginRoots.find(
      (r) => parent === (r === "." ? "skills" : `${r}/skills`),
    );
    if (plugin) {
      add(plugins, plugin, pkg);
      continue;
    }
    // A configured path can be a package itself, as detectSkillPackages reads it.
    if (configuredPkgs.has(pkg)) {
      add(folders, pkg, pkg);
      continue;
    }
    const root =
      roots.find((r) => parent === r) ??
      (SKILL_FOLDER_RE.test(parent) ? parent : null);
    if (root) {
      add(folders, root, pkg);
      continue;
    }
    if (!pkg.includes("/") && pkg !== ".") {
      add(folders, ".", pkg);
      continue;
    }
    // Anywhere else (nested folders, a plugin's custom skills path): a skill
    // the model should confirm, so it never yields a false final Fail.
    if (!seen.has(pkg)) other.set(parent, [...(other.get(parent) ?? []), pkg]);
  }
  return {
    tracked,
    roots,
    folders,
    plugins,
    other,
    seen,
    pluginRoots,
    manifests,
  };
}

// The committed skill packages in a skills folder or plugin, so the checks
// that read skill_packages see what Check ships-agent-skills counts.
export function shippedPackagePaths({ skills: entry } = {}) {
  return [...scanTracked(entry).seen];
}

// Skill packages the repo ships, from tracked files only (an uncommitted local
// .agents/skills doesn't count): `folders` (a harness skills folder, a
// configured paths.skills root, or a top-level package), `plugins` (local
// plugins and their skills), and `remote_plugins`, enabled marketplace plugins
// whose skills can't be read from the repo. `count` is the local packages.
export function shippedSkills({ skills: entry } = {}) {
  const {
    tracked,
    roots,
    folders,
    plugins,
    other,
    seen,
    pluginRoots,
    manifests,
  } = scanTracked(entry);
  // Enabled plugins named in committed settings that aren't in the repo.
  const localNames = new Set(
    [...manifests.values()]
      .flat()
      .map((m) => {
        try {
          return parseJsonc(readSafe(m) ?? "")?.name;
        } catch {
          return null;
        }
      })
      .filter((n) => typeof n === "string" && n),
  );
  const remote = [];
  const enable = (id, source) => {
    if (typeof id === "string" && id && !localNames.has(id.split("@")[0]))
      remote.push({ plugin: id, source });
  };
  // Claude Code: enabledPlugins in the project settings.
  for (const file of [".claude/settings.json"]) {
    if (!tracked.includes(file)) continue;
    let cfg = null;
    try {
      cfg = parseJsonc(readSafe(file) ?? "");
    } catch {
      /* unreadable */
    }
    const on = cfg?.enabledPlugins;
    if (Array.isArray(on)) on.forEach((id) => enable(id, file));
    else
      for (const [id, v] of Object.entries(
        on && typeof on === "object" ? on : {},
      ))
        if (v) enable(id, file);
  }
  // Codex: [plugins."name@marketplace"] enabled = true.
  if (tracked.includes(".codex/config.toml")) {
    for (const e of tomlEntries(readSafe(".codex/config.toml") ?? "")) {
      if (e.path[0] !== "plugins" || !e.path[1]) continue;
      const on =
        e.path.length === 3
          ? e.path[2] === "enabled" && e.value === "true"
          : e.path.length === 2 && /\benabled\s*=\s*true\b/.test(e.value);
      if (on) enable(e.path[1], ".codex/config.toml");
    }
  }
  if (tracked.includes(".agents/plugins/marketplace.json")) {
    let m = null;
    try {
      m = parseJsonc(readSafe(".agents/plugins/marketplace.json") ?? "");
    } catch {
      /* unreadable */
    }
    // An untrusted file: plugins may be anything, and so may each entry.
    for (const p of Array.isArray(m?.plugins) ? m.plugins : []) {
      if (!p || typeof p !== "object") continue;
      const src =
        typeof p.source === "string"
          ? p.source
          : (p.source?.url ?? p.source?.repo ?? null);
      // A path counts as local only inside the repo: not absolute, `~/`, or a `..` escape.
      const inRepo = (q) => {
        const n = posix.normalize(toPosix(q));
        return !/^(?:\/|~|[A-Za-z]:|\.\.(?:\/|$))/.test(n);
      };
      const path =
        typeof src === "string"
          ? src.startsWith("./")
            ? src
            : null
          : typeof p.source?.path === "string"
            ? p.source.path
            : null;
      const local =
        path != null
          ? inRepo(path)
          : typeof src !== "string" && p.source?.source === "local";
      if (p.name && !localNames.has(p.name) && !local)
        remote.push({
          plugin: p.name,
          source: ".agents/plugins/marketplace.json",
        });
    }
  }
  const list = (map) =>
    [...map].map(([dir, pkgs]) => ({
      dir,
      count: pkgs.length,
      packages: pkgs.slice(0, 10),
    }));
  return {
    submodules: skillSubmodules(tracked, roots),
    folders: list(folders),
    plugins: list(plugins),
    remote_plugins: remote.slice(0, 10),
    count: seen.size,
    // SKILL.md files in places no harness reads by default.
    other: list(other),
    other_count: [...other.values()].reduce((n, v) => n + v.length, 0),
    reach: skillReach(
      new Set([...seen, ...[...other.values()].flat()]),
      pluginRoots,
      tracked,
      folders,
    ),
  };
}

// What each harness skills folder exposes (Check skills-in-every-harness): for every folder that
// exists, the real paths of the packages in it, following a whole-folder or
// per-skill symlink; and each local plugin's manifest kinds and packages.
// `packages`: the real paths of every shipped package. `copies`: packages of
// the same name in two root skills folders, copied rather than linked.
const REACH_DIRS = SKILL_SEARCH_ROOTS.filter((d) => d !== "skills");
// `plugin.json` is the Agent Plugins manifest at the plugin's root.
const PLUGIN_KINDS_FOUND = [
  ".claude-plugin",
  ".codex-plugin",
  ".cursor-plugin",
  ".devin-plugin",
  ".factory-plugin",
  ".plugin",
];
function skillReach(shipped, pluginRoots, tracked, shippedFolders = new Map()) {
  // A package linked from outside the repo is dropped: its host path would
  // reach the facts and the prompt.
  const real = (p) =>
    insideRepo(p)
      ? toPosix(relative(realpathSync("."), realpathSync(p))) || "."
      : null;
  // Only committed entries count: the SKILL.md itself, or a link to it (per
  // skill, or the whole folder or a dot dir above it). An uncommitted
  // `.claude/skills` link from a local `npx skills add` isn't in a clone.
  const trackedSet = new Set(tracked);
  const committed = (dir, e) => {
    if (trackedSet.has(`${dir}/${e}/SKILL.md`) || trackedSet.has(`${dir}/${e}`))
      return true;
    const parts = dir.split("/");
    return parts.some((_, i) =>
      trackedSet.has(parts.slice(0, i + 1).join("/")),
    );
  };
  const folders = {};
  const byName = new Map();
  for (const dir of REACH_DIRS) {
    if (!isDir(dir)) continue;
    const pkgs = [];
    try {
      for (const e of listDir(dir)) {
        const pkg =
          isFile(`${dir}/${e}/SKILL.md`) &&
          committed(dir, e) &&
          real(`${dir}/${e}`);
        if (!pkg) continue;
        pkgs.push(pkg);
        const name =
          extractFrontmatterField(
            readSafe(`${dir}/${e}/SKILL.md`) ?? "",
            "name",
          ) || e;
        byName.set(name, new Set([...(byName.get(name) ?? []), pkg]));
      }
    } catch {
      /* unreadable */
    }
    if (pkgs.length) folders[dir] = pkgs;
  }
  const copies = [...byName.values()]
    .filter((set) => set.size > 1)
    .map((set) => [...set].sort())
    .slice(0, 10);
  // A nested harness folder (packages/web/.claude/skills) serves that harness
  // too.
  for (const [dir, pkgs] of shippedFolders) {
    const suffix = dir.match(/\.[a-z]+\/skills$/)?.[0];
    if (!suffix || suffix === dir || !REACH_DIRS.includes(suffix)) continue;
    folders[suffix] = [
      ...new Set([
        ...(folders[suffix] ?? []),
        ...pkgs.map(real).filter(Boolean),
      ]),
    ];
  }
  const plugins = pluginRoots.map((root) => {
    const at = root === "." ? "" : `${root}/`;
    return {
      dir: root,
      kinds: [
        ...PLUGIN_KINDS_FOUND.filter((k) =>
          tracked.includes(`${at}${k}/plugin.json`),
        ),
        ...(tracked.includes(`${at}plugin.json`) ? ["plugin.json"] : []),
      ],
      packages: [...shipped]
        .filter((p) => p.startsWith(`${at}skills/`))
        .map(real)
        .filter(Boolean),
    };
  });
  return {
    packages: [...new Set([...shipped].map(real).filter(Boolean))],
    folders,
    plugins,
    copies,
  };
}

// A submodule shows in `git ls-files` as one path, so a skills folder (or a
// skill in one) shared from another repo has no SKILL.md here to count.
function skillSubmodules(tracked, roots) {
  const isSkills = (d) => roots.includes(d) || SKILL_FOLDER_RE.test(d);
  const specs = new Set();
  for (const p of tracked) {
    if (NOT_SKILL_DIR_RE.test(`${p}/`)) continue;
    const parts = p.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const d = parts.slice(0, i).join("/");
      if (isSkills(d)) {
        specs.add(d);
        break;
      }
    }
  }
  if (!specs.size) return [];
  try {
    const out = execFileSync(
      "git",
      ["ls-files", "-s", "-z", "--", ...[...specs].map(literal)],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        maxBuffer: 64 * 1024 * 1024,
      },
    );
    return out
      .split("\0")
      .filter((l) => l.startsWith("160000 "))
      .map((l) => toPosix(l.split("\t")[1]))
      .slice(0, 10);
  } catch {
    return [];
  }
}

// ── skill version-control enrichment ─────────────────────────────────────────

// Adds `git_tracked` (the SKILL.md is in the index), `committed` (it's in
// HEAD: a staged, never-committed one isn't in a clone) and `last_commit_iso`
// to each skill package.
// Three git calls regardless of skill count: `git ls-files` and `git ls-tree`
// limited to the SKILL.md paths, then one `git log --name-only` walk that
// records the newest commit touching each path. Large repos overflow the 1MB default maxBuffer
// with a whole-repo ls-files, so both calls are scoped and the buffer raised.
export function enrichSkillsWithVcs(packages) {
  if (packages.length === 0) return [];
  const paths = packages.map((p) => p.skill_md_path);
  const git = (args) =>
    execFileSync("git", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 64 * 1024 * 1024,
    });

  const trackedSet = new Set();
  try {
    for (const p of git(["ls-files", "-z", "--", ...paths.map(literal)]).split(
      "\0",
    )) {
      if (p) trackedSet.add(toPosix(p));
    }
  } catch {
    /* ignore — graceful degradation if git unavailable */
  }

  const tracked = paths.filter((p) => trackedSet.has(p));
  // No HEAD yet (nothing committed) throws: none is committed.
  const inHead = new Set();
  if (tracked.length > 0) {
    try {
      for (const p of git([
        "ls-tree",
        "-r",
        "-z",
        "--name-only",
        "HEAD",
        "--",
        ...tracked.map(literal),
      ]).split("\0")) {
        if (p) inHead.add(toPosix(p));
      }
    } catch {
      /* no commits */
    }
  }

  const lastCommit = new Map();
  if (tracked.length > 0) {
    try {
      let date = null;
      for (const line of git([
        "log",
        "--format=%x00%cI",
        "--name-only",
        "--",
        ...tracked.map(literal),
      ]).split("\n")) {
        if (line.startsWith("\0")) date = line.slice(1).trim();
        else if (line && date && !lastCommit.has(line))
          lastCommit.set(toPosix(line), date);
        if (lastCommit.size === tracked.length) break;
      }
    } catch {
      /* ignore */
    }
  }

  return packages.map((pkg) => ({
    ...pkg,
    git_tracked: trackedSet.has(pkg.skill_md_path),
    committed: inHead.has(pkg.skill_md_path),
    last_commit_iso: lastCommit.get(pkg.skill_md_path) ?? null,
  }));
}

// The `skill_packages` facts. The skill checks count tracked packages only,
// as Check ships-agent-skills does: an uncommitted install (`npx skills add`
// in a fresh sandbox) isn't in a clone, so it's listed under `untracked` and
// changes no verdict. `engineDirs` are the dirs ("x/") of committed
// copies of this audit skill (not-source.mjs engineCopies), marked
// `engine_copy` for Check skills-cover-org-knowledge.
export function skillPackageFacts(
  found,
  { engineDirs = [], excludedFilesCount = null } = {},
) {
  const packages = found
    .filter((p) => p.git_tracked)
    .map((p) => ({ ...p, engine_copy: engineDirs.includes(`${p.path}/`) }));
  const untracked = found
    .filter((p) => !p.git_tracked)
    .map((p) => ({ path: p.path, name: p.name }));
  return {
    detected: packages.length > 0,
    packages,
    untracked,
    excluded_files_count: excludedFilesCount,
    all_have_descriptions:
      packages.length > 0 && packages.every((p) => p.has_description),
    // Every package found on disk is tracked.
    all_git_tracked: packages.length > 0 && untracked.length === 0,
  };
}
