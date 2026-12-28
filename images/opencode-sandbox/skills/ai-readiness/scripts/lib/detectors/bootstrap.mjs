// Non-interactive bootstrap (Check non-interactive-bootstrap): the tracked
// setup entries a fresh clone or a cloud agent can call, where the docs or a
// cloud-agent config name them, and the prompt markers that would stop them
// with no terminal attached. Nothing is run: every file is read as text.

import { parseJsonc } from "./jsonc.mjs";
import { expandTaskRefs, readSafe, taskRefsAt } from "./utils.mjs";
import { extractCommands, requiredTargets } from "./docs.mjs";
import { loginsIn } from "./logins.mjs";

// Setup scripts and what counts as installing something (shared with Check
// reproducible-workspace in foundations.mjs).
export const SETUP_SCRIPT_RE = /^(script|scripts|bin)\/(bootstrap|setup)(\.sh)?$|^(bootstrap|setup)\.sh$/;
export const INSTALL_RE = /\b(install|bundle|sync|brew|asdf|mise|nix|devbox|rustup|pyenv|nvm|sdk)\b|\b(npm|pnpm|yarn|bun)\s+(ci|i)\b|\byarn\s*$|\bgo\s+mod\s+download\b|\bcargo\s+fetch\b/m;
const SETUP_ACTION_RE = /^\s*(?:-\s*)?uses:\s*["']?[\w.-]+\/setup-[\w-]+/m;
const DEVCONTAINER_RE = /^\.devcontainer\.json$|^\.devcontainer\/([^/]+\/)?devcontainer\.json$/;
const COPILOT_RE = /^\.github\/workflows\/copilot-setup-steps\.ya?ml$/;
const SETUP_TARGET_RE = /^(setup|bootstrap)$/;
const LIFECYCLE = ["onCreateCommand", "updateContentCommand", "postCreateCommand"];
// Files a command may call: tracked, and not data or docs.
const NOT_SCRIPT_RE = /\.(json|jsonc|md|ya?ml|toml|lock|txt|cfg|ini)$/i;
const LIMITS = { entries: 8, markers: 3, named: 3, depth: 3 };

// ── prompt markers ───────────────────────────────────────────────────────────

// A flag that answers yes: -y (alone or combined, -qy), --yes, --assume-yes
// or apt's -qq; zypper also takes -n / --non-interactive.
const YES_RE = /(?:^|\s)(?:-[a-zA-Z]*y[a-zA-Z]*|--yes|--assume-yes|-qq)(?=\s|$)/;
const PKG_YES_RE = new RegExp(`${YES_RE.source}|\\bzypper\\b.*\\s(?:-n|--non-interactive)(?=\\s|$)`);
// A command at the start of a segment, after sudo and VAR=value prefixes.
const CMD = (re) => new RegExp(String.raw`^(?:sudo\s+(?:-\S+\s+)*)?(?:\w+=\S*\s+)*${re}`);
const PROMPTS = [
  { re: /(?:^|[\s(])read\s+(?:-[a-zA-Z]+\s+)*-[a-zA-Z]*p\b/, label: () => "read -p" },
  { re: /^select\s+\w+\s+in\b/, label: () => "select" },
  { re: /\bgcloud\s+init\b/, label: () => "gcloud init" },
  { re: CMD(String.raw`(apt-get|apt|yum|dnf|zypper)\b(?:\s+\S+)*?\s+install\b`), ok: PKG_YES_RE, yes: true, label: (m) => `${m[1]} install without -y` },
  { re: CMD(String.raw`(conda|mamba|micromamba)\s+(install|create|remove|update)\b`), ok: YES_RE, yes: true, label: (m) => `${m[1]} ${m[2]} without -y` },
  { re: CMD(String.raw`(npm|yarn)\s+init\b`), ok: /(?:^|\s)(?:-y|--yes)(?=\s|$)/, label: (m) => `${m[1]} init without -y` },
  { re: CMD(String.raw`rustup-init\b`), ok: YES_RE, yes: true, label: () => "rustup-init without -y" },
  // SDKMAN asks whether to make the version the default.
  { re: CMD(String.raw`sdk\s+install\b`), ok: /\bsdkman_auto_answer=true\b/, okFile: /\bsdkman_auto_answer=true\b/, yes: true, label: () => "sdk install without sdkman_auto_answer=true" },
  // ssh-keygen asks for the file and the passphrase unless -f and -N give them;
  // its other modes (-l, -F, -R, -y, ...) only read a key.
  { re: CMD(String.raw`ssh-keygen\b`), ok: (seg) => /(?:^|\s)-[lFRyLeiDkQHYrA]\b/.test(seg) || (/(?:^|\s)-N\b/.test(seg) && /(?:^|\s)-f\b/.test(seg)),
    label: (m, seg) => `ssh-keygen without ${/(?:^|\s)-N\b/.test(seg) ? "-f" : "-N"}` },
];
// Prompts read on the whole line: rustup's installer piped from curl asks
// which toolchain to install unless the shell gets `-s -- -y`.
const LINE_PROMPTS = [
  { re: /\bsh\.rustup\.rs\b.*\|\s*(?:sudo\s+)?(?:ba|da|z)?sh\b(.*)$/, ok: (m) => /(?:^|\s)-y\b/.test(m[1]), label: () => "rustup installer without -y" },
];
// A script that checks for a terminal or CI may skip its prompt when headless.
const GUARD_RE = /\[\[?\s*!?\s*-t\s+[012]\b|\btest\s+!?\s*-t\s+[012]\b|\$\{?(?:CI|NONINTERACTIVE|NON_INTERACTIVE)\b|--non-interactive\b/;
const YES_PIPE_RE = /\byes(?:\s+\S+)?\s*\|/;

// One shell line's segments, with a YAML `run:` key and quotes taken off.
function segments(text) {
  const line = text.replace(/^\s*(?:-\s+)?(?:run|command|cmd)\s*:\s*/, "").replace(/^["']|["']$/g, "");
  const segs = line.split(/\s*(?:&&|\|\||;|\|)\s*/).map((raw) => raw.trim().replace(/^\(\s*/, "").replace(/^(?:then|do|else)\s+/, ""));
  return { line, segs };
}

// The prompt markers in one shell line, as labels; `file` is the text of the
// file the line is in. An interactive login (detectors/logins.mjs, not one
// given its token like `gh auth login --with-token`) is a marker too: setup
// has to run with no prompts, sign-ins included.
export function promptMarkers(text, file = "") {
  const out = [];
  const { line, segs } = segments(text);
  for (const p of LINE_PROMPTS) {
    const m = line.match(p.re);
    if (m && !p.ok(m)) out.push(p.label(m));
  }
  for (const seg of segs) {
    for (const p of PROMPTS) {
      const m = seg.match(p.re);
      if (!m || (p.yes && YES_PIPE_RE.test(line)) || p.okFile?.test(file)) continue;
      if (p.ok && (typeof p.ok === "function" ? p.ok(seg) : p.ok.test(seg))) continue;
      out.push(p.label(m, seg));
    }
    for (const l of loginsIn(seg)) out.push(l.command);
  }
  return out;
}

// ── what an entry installs ───────────────────────────────────────────────────

// The ecosystems a setup has to install (inventory ecosystems with a package
// manager), and the commands that install each, `setup-*` actions included.
const ECO_INSTALLS = {
  node: /\b(?:npm|pnpm|bun)\s+(?:ci|i|install)\b|\byarn(?:\s+install)?\s*$|\byarn\s+install\b|\bcorepack\b|\b(?:nvm|fnm|volta|nodenv)\s+install\b|\bsetup-node\b|\bsetup-bun\b|\bpnpm\/action-setup\b/,
  python: /\b(?:pip3?|pipx|uv\s+pip|poetry|pdm|pipenv|hatch|conda|mamba|micromamba)\s+(?:install|sync|create|env\s+create)\b|\buv\s+sync\b|\bpyenv\s+install\b|\bsetup-python\b|\bsetup-uv\b/,
  go: /\bgo\s+(?:mod\s+download|install|get|build)\b|\bsetup-go\b|\bgoenv\s+install\b/,
  rust: /\bcargo\s+(?:fetch|build|install)\b|\brustup\b|\bsh\.rustup\.rs\b|\bsetup-rust\b|\brust-toolchain@|\bactions-rs\/toolchain\b/,
  jvm: /\b(?:mvn|mvnw|gradle|gradlew|sbt)\b|\bsdk\s+install\s+(?:java|maven|gradle|kotlin|sbt|scala)\b|\bsetup-java\b|\bsetup-gradle\b/,
  dotnet: /\bdotnet\s+(?:restore|build|tool\s+restore)\b|\bdotnet-install\b|\bsetup-dotnet\b/,
  ruby: /\bbundle(?:\s+install)?\s*$|\bbundle\s+install\b|\bgem\s+install\b|\b(?:rbenv|rvm|ruby-install)\s+install\b|\bsetup-ruby\b/,
  php: /\bcomposer\s+(?:install|update)\b|\bsetup-php\b/,
  elixir: /\bmix\s+(?:deps\.get|setup)\b|\bsetup-(?:beam|elixir|erlang)\b/,
  swift: /\bswift\s+(?:package\s+resolve|build)\b|\bpod\s+install\b|\bsetup-swift\b/,
  zig: /\bzig\s+(?:build|fetch)\b|\bsetup-zig\b/,
};
// Package names an OS package manager or Brewfile installs a toolchain under.
const ECO_PACKAGES = [
  ["node", /^(?:node(?:js)?(?:@\d+)?|npm|yarn|pnpm|bun)$/], ["python", /^(?:python(?:@?[\d.]+)?|python3(?:-\w+)?|uv|poetry|pipx)$/],
  ["go", /^(?:go(?:lang)?(?:@[\d.]+)?(?:-go)?)$/], ["rust", /^(?:rust(?:up)?|cargo|rustc)$/],
  ["jvm", /^(?:openjdk(?:@\d+)?|(?:default-)?jdk|openjdk-\d+-jdk|maven|gradle|sbt|kotlin)$/], ["dotnet", /^dotnet(?:-sdk)?(?:-[\d.]+)?$/],
  ["ruby", /^ruby(?:@[\d.]+)?(?:-full)?$/], ["php", /^(?:php(?:@?[\d.]+)?|composer)$/], ["elixir", /^(?:elixir|erlang)$/], ["zig", /^zig$/],
];
const PKG_INSTALL_RE = /\b(?:brew|apt-get|apt|dnf|yum|apk|zypper|pacman|port|choco|winget|scoop)\s+(?:-\S+\s+)*(?:install|add|-S)\b(.*)$/;
// Tool names in .tool-versions and mise.toml.
const VERSION_TOOLS = { nodejs: "node", node: "node", python: "python", golang: "go", go: "go", rust: "rust", java: "jvm", maven: "jvm", gradle: "jvm", kotlin: "jvm", dotnet: "dotnet", "dotnet-core": "dotnet", ruby: "ruby", php: "php", elixir: "elixir", erlang: "elixir", zig: "zig" };
const versionToolsIn = (text) => [...(text ?? "").matchAll(/^\s*["']?([\w-]+)["']?\s*(?:=|\s)/gm)].map((m) => VERSION_TOOLS[m[1]]).filter(Boolean);
// A setup that checks the OS can install with apt on Linux and brew on a Mac.
const OS_BRANCH_RE = /\buname\b|\$\{?OSTYPE\b|\b(?:command\s+-v|which|type|hash)\s+(?:apt-get|apt|dnf|yum|apk|zypper|pacman)\b|\/etc\/os-release\b/;

// The ecosystems one line installs (nix and devbox install them all: "*").
function ecosystemsIn(text) {
  const out = new Set(Object.entries(ECO_INSTALLS).filter(([, re]) => re.test(text)).map(([e]) => e));
  if (/\b(?:nix|nix-shell|nix\s+develop|devbox)\b/.test(text)) out.add("*");
  if (/\b(?:mise|asdf|rtx)\s+install\b|\bjdx\/mise-action\b|\basdf-vm\/actions\b/.test(text)) {
    for (const f of [".tool-versions", "mise.toml", ".mise.toml"]) for (const e of versionToolsIn(readSafe(f))) out.add(e);
  }
  if (/\bbrew\s+bundle\b/.test(text)) {
    for (const m of (readSafe("Brewfile") ?? "").matchAll(/^\s*brew\s+["']([^"']+)["']/gm)) for (const [e, re] of ECO_PACKAGES) if (re.test(m[1].split("/").pop())) out.add(e);
  }
  const pkgs = text.match(PKG_INSTALL_RE)?.[1].split(/\s+/).filter((w) => w && !w.startsWith("-")) ?? [];
  for (const w of pkgs) for (const [e, re] of ECO_PACKAGES) if (re.test(w)) out.add(e);
  return out;
}

// Lines with `\` continuations joined, each with its first line number;
// whole-line comments (and shebangs) dropped.
function logicalLines(text) {
  const out = [];
  let buf = null;
  let start = 0;
  text.split(/\r?\n/).forEach((l, i) => {
    if (buf === null) { buf = ""; start = i + 1; }
    const cont = /\\\s*$/.test(l);
    buf += (buf ? " " : "") + l.replace(/\\\s*$/, "");
    if (!cont) { out.push({ line: start, text: buf }); buf = null; }
  });
  if (buf !== null) out.push({ line: start, text: buf });
  return out.filter((l) => l.text.trim() && !/^\s*#/.test(l.text));
}

// ── what a command calls ─────────────────────────────────────────────────────

// Tracked script files a command names (`./script/setup`, `bash setup.sh`,
// `${containerWorkspaceFolder}/bin/setup`, `"$CLAUDE_PROJECT_DIR"/script/x`).
function scriptsIn(text, tracked) {
  const out = new Set();
  for (const tok of text.split(/[\s;&|()<>`]+/)) {
    const p = tok.replace(/^["']|["']$/g, "").replace(/^(?:"?\$\{?[\w:]+\}?"?\/)+/, "").replace(/^\.\//, "");
    if (p && tracked.has(p) && !NOT_SCRIPT_RE.test(p)) out.add(p);
  }
  return [...out];
}
// A target's key: `runner:name` at the root, `dir:runner:name` in a package.
const targetKey = (runner, name, dir = ".") => (dir === "." ? `${runner}:${name}` : `${dir}:${runner}:${name}`);
// The directory a runner file defines its targets for (`.cargo/config.toml` is its parent's).
const runnerDir = (file) => file.replace(/(?:^|\/)(?:\.cargo\/)?[^/]+$/, "") || ".";
// Setup targets a command runs, as keys, resolved to the directory each runs
// in (`cd pkg && npm run setup`, `npm --prefix pkg run setup`, `make -C pkg setup`).
function targetsIn(raw) {
  // A workflow step's `run:` key isn't part of the command.
  const text = segments(raw).line;
  const keys = new Set(text.split(/\s*(?:&&|\|\||;|\|)\s*/).flatMap((seg) => requiredTargets(seg.trim()))
    .filter(([, n]) => n && SETUP_TARGET_RE.test(n)).map(([r, n]) => targetKey(r, n)));
  for (const [r, n, d] of taskRefsAt(text)) {
    if (!n || !SETUP_TARGET_RE.test(n) || d === ".") continue;
    // `cd pkg && npm run setup` runs the package's target, not the root's.
    keys.delete(targetKey(r === "nx" ? "npm" : r, n));
    keys.add(targetKey(r === "nx" ? "npm" : r, n, d));
  }
  return [...keys];
}

// ── entries ──────────────────────────────────────────────────────────────────

// Where a target is defined in its runner file.
function defLine(file, runner, name) {
  const lines = (readSafe(file) ?? "").split(/\r?\n/);
  const re = runner === "make" || runner === "just" ? new RegExp(`^@?(?:[^:=#\\s]+\\s+)*${name}(?:\\s+[^:=#]*)?\\s*::?(?!=)`)
    : runner === "task" ? new RegExp(`^\\s+${name}\\s*:`) : new RegExp(`^\\s*["']?${name}["']?\\s*[:=]`);
  return lines.findIndex((l) => re.test(l)) + 1 || 1;
}
const runCmd = (runner, name) => (runner === "npm" ? `npm run ${name}` : `${runner} ${name}`);

// Every setup entry, before the transitive checks: { id, kind, path, line,
// label, cloud_agent, docker, lines[] ({ file, line, text }) }.
function rawEntries(files, tracked, taskRunners) {
  const out = [];
  for (const path of files.filter((p) => SETUP_SCRIPT_RE.test(p))) {
    const lines = logicalLines(readSafe(path) ?? "").map((l) => ({ file: path, ...l }));
    out.push({ id: path, kind: "script", path, line: 1, label: path, cloud_agent: false, docker: false, lines });
  }
  for (const r of taskRunners ?? []) {
    for (const name of Object.keys(r.targets).filter((n) => SETUP_TARGET_RE.test(n))) {
      const line = defLine(r.file, r.runner, name);
      const src = (readSafe(r.file) ?? "").split(/\r?\n/);
      // A package's target runs in its own directory, so expand it from there.
      const dir = runnerDir(r.file);
      const label = dir === "." ? runCmd(r.runner, name) : `cd ${dir} && ${runCmd(r.runner, name)}`;
      // The recipe and the targets it depends on, each line cited where it's written.
      const lines = expandTaskRefs(label).split("\n").slice(1).map((l) => {
        const cmd = l.replace(/^# expanded [^:]+:\s*/, "");
        return { file: r.file, line: src.findIndex((s) => s.includes(cmd)) + 1 || line, text: cmd };
      });
      out.push({ id: targetKey(r.runner, name, dir), kind: "target", path: r.file, line, label, cloud_agent: false, docker: false, lines });
    }
  }
  // Commands held in JSON settings: each cited at the line that holds it.
  const jsonEntry = (path, kind, label, commands, extra) => {
    const src = (readSafe(path) ?? "").split(/\r?\n/);
    // JSON escapes quotes and backslashes, so look for the command as written there.
    const lineOfCmd = (c) => src.findIndex((s) => s.includes(JSON.stringify(c).slice(1, 41).replace(/"$/, ""))) + 1 || 1;
    const lines = commands.map((c) => ({ file: path, line: lineOfCmd(c), text: c }));
    if (lines.length) out.push({ id: `${path}#${label}`, kind, path, line: lines[0].line, label: `${path} ${label}`, lines, ...extra });
  };
  const flat = (v) => (typeof v === "string" ? [v] : Array.isArray(v) ? [v.filter((s) => typeof s === "string").join(" ")]
    : v && typeof v === "object" ? Object.values(v).flatMap(flat) : []);
  for (const path of files.filter((p) => DEVCONTAINER_RE.test(p)).slice(0, 3)) {
    const j = parseJsonc(readSafe(path));
    for (const key of LIFECYCLE) jsonEntry(path, "devcontainer", key, flat(j?.[key]), { cloud_agent: false, docker: true });
  }
  if (tracked.has(".claude/settings.json")) {
    const j = parseJsonc(readSafe(".claude/settings.json"));
    const hooks = [j?.hooks?.SessionStart ?? []].flat().flatMap((e) => [e?.command, ...(Array.isArray(e?.hooks) ? e.hooks.map((h) => h?.command) : [])]);
    jsonEntry(".claude/settings.json", "claude-session-start", "SessionStart hook", hooks.filter((c) => typeof c === "string"), { cloud_agent: true, docker: false });
  }
  if (tracked.has(".cursor/environment.json")) {
    const j = parseJsonc(readSafe(".cursor/environment.json"));
    jsonEntry(".cursor/environment.json", "cursor-install", "install", flat(j?.install), { cloud_agent: true, docker: false });
  }
  for (const path of files.filter((p) => COPILOT_RE.test(p))) {
    const lines = logicalLines(readSafe(path) ?? "").map((l) => ({ file: path, ...l }));
    out.push({ id: path, kind: "copilot-setup-steps", path, line: 1, label: path, cloud_agent: true, docker: false, lines, setup_action: SETUP_ACTION_RE.test(readSafe(path) ?? "") });
  }
  return out;
}

// The lines of a setup entry, or of a tracked script, by id.
const linesOf = (id, ctx) => ctx.byId.get(id)?.lines ?? logicalLines(readSafe(id) ?? "").map((l) => ({ file: id, ...l }));

// Markers, installs and calls of a set of lines, following called scripts
// and setup targets a few hops (cycles stop at the first visit).
function analyze(lines, ctx, depth = 0, seen = new Set()) {
  const markers = [];
  let installs = false;
  const ecosystems = new Set();
  // The install lines, to tell a setup that only runs brew.
  const installLines = [];
  let osBranch = false;
  const calls = new Set();
  const guarded = new Set();
  for (const l of lines) {
    if (INSTALL_RE.test(l.text)) { installs = true; installLines.push(l); }
    for (const e of ecosystemsIn(l.text)) ecosystems.add(e);
    if (OS_BRANCH_RE.test(l.text)) osBranch = true;
    for (const marker of promptMarkers(l.text, readSafe(l.file) ?? "")) markers.push({ file: l.file, line: l.line, marker });
    for (const p of scriptsIn(l.text, ctx.tracked)) calls.add(p);
    for (const t of targetsIn(l.text)) if (ctx.byId.has(t)) calls.add(t);
  }
  for (const f of new Set(lines.map((l) => l.file))) if (GUARD_RE.test(readSafe(f) ?? "")) guarded.add(f);
  for (const id of calls) {
    if (seen.has(id) || depth >= LIMITS.depth) continue;
    seen.add(id);
    const r = analyze(linesOf(id, ctx), ctx, depth + 1, seen);
    markers.push(...r.markers);
    installs ||= r.installs;
    for (const e of r.ecosystems) ecosystems.add(e);
    installLines.push(...r.installLines);
    osBranch ||= r.osBranch;
    for (const g of r.guarded) guarded.add(g);
  }
  return { markers, installs, ecosystems, installLines, osBranch, calls: [...calls], guarded };
}

// A setup whose only installs are brew (or a Brewfile beside a script) and
// that never checks the OS runs on a Mac only: { file, line, text }, or null.
function macOnly(e, installLines, osBranch, brewfile) {
  if (osBranch || e.docker || e.setup_action) return null;
  const brew = installLines.filter((l) => /\bbrew\b/.test(l.text));
  if (installLines.length && brew.length === installLines.length) return { file: brew[0].file, line: brew[0].line, text: brew[0].text.trim() };
  if (!installLines.length && brewfile && e.kind === "script") return { file: "Brewfile", line: 1, text: null };
  return null;
}

// Where the key docs name an entry: a script by path, a target by command.
function namedInDocs(entry, docs) {
  const hits = [];
  const pathRe = new RegExp(String.raw`(?<![\w/.-])(?:\.\/)?${entry.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\w/-])`);
  for (const file of docs) {
    const text = readSafe(file) ?? "";
    if (entry.kind === "script") {
      text.split(/\r?\n/).forEach((l, i) => { if (pathRe.test(l)) hits.push({ file, line: i + 1 }); });
    } else if (entry.kind === "target") {
      for (const c of extractCommands(text)) if (!c.elsewhere && targetsIn(c.command).includes(entry.id)) hits.push({ file, line: c.line });
    }
  }
  return hits;
}

// The facts: `entries[]` that install something, each { kind, path, line,
// label, cloud_agent, docker, named_by[] ({ file, line }), markers[]
// ({ file, line, marker }), guarded, calls_setup[] (the tracked scripts and
// setup targets it calls that install something), installs[] (the required
// ecosystems it installs), missing[] (the ones it doesn't), mac_only
// ({ file, line, text|null } when its only installs are brew and it never
// checks the OS) }, plus `required[]` and `docs_scanned`.
export function detectBootstrap({ tracked, docs, taskRunners, ecosystems = [] }) {
  // Ecosystems a manifest declares and a package manager installs.
  const required = ecosystems.filter((e) => e.detected_by === "manifest" && ECO_INSTALLS[e.name]).map((e) => e.name);
  const files = [...tracked];
  const raw = rawEntries(files, tracked, taskRunners);
  const ctx = { tracked, byId: new Map(raw.map((e) => [e.id, e])) };
  const brewfile = tracked.has("Brewfile");
  const analyzed = raw.map((e) => ({ e, ...analyze(e.lines, ctx, 0, new Set([e.id])) }));
  // Config entries name the scripts and targets they call.
  const calledBy = new Map();
  for (const a of analyzed.filter((x) => x.e.cloud_agent || x.e.docker)) {
    for (const id of a.calls) {
      if (!ctx.byId.has(id)) continue;
      const list = calledBy.get(id) ?? [];
      list.push({ file: a.e.path, line: a.e.line });
      calledBy.set(id, list);
    }
  }
  const entries = analyzed
    .filter((a) => a.installs || a.e.setup_action || (brewfile && a.e.kind === "script"))
    .map(({ e, markers, guarded, ecosystems: ecos, installLines, osBranch, calls }) => {
      const uniq = markers.filter((m, i) => markers.findIndex((n) => n.file === m.file && n.line === m.line && n.marker === m.marker) === i);
      // The scripts and targets it hands setup to, so other harnesses can call them too.
      const callsSetup = calls.filter((id) => analyze(linesOf(id, ctx), ctx, 1, new Set([e.id, id])).installs);
      return {
        kind: e.kind, path: e.path, line: e.line, label: e.label, cloud_agent: e.cloud_agent, docker: e.docker,
        named_by: [...(calledBy.get(e.id) ?? []), ...namedInDocs(e, docs)].slice(0, LIMITS.named),
        markers: uniq.slice(0, LIMITS.markers),
        marker_count: uniq.length,
        guarded: uniq.length > 0 && uniq.every((m) => guarded.has(m.file)),
        calls_setup: callsSetup.map((id) => ctx.byId.get(id)?.label ?? id).slice(0, LIMITS.named),
        installs: required.filter((r) => ecos.has(r) || ecos.has("*")),
        missing: required.filter((r) => !ecos.has(r) && !ecos.has("*")),
        mac_only: macOnly(e, installLines, osBranch, brewfile),
      };
    });
  return { entries: entries.slice(0, LIMITS.entries), required, docs_scanned: docs.length };
}
