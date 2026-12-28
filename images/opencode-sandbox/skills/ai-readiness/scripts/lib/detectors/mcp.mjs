import { isTracked, readSafe, toPosix, trackedFiles } from "./utils.mjs";
import { agentDocFiles, scanLines } from "./ci-access.mjs";
import { parseJsonc } from "./jsonc.mjs";

// ── MCP and tool integration ─────────────────────────────────────────────────

// Parse MCP server configuration across harnesses and report per-agent
// isolation patterns. Server sources and the key each one uses:
//   Claude Code: .mcp.json                 (`mcpServers`)
//   Cursor:      .cursor/mcp.json          (`mcpServers`)
//   VS Code:     .vscode/mcp.json          (`servers`, JSONC)
//   Gemini CLI:  .gemini/settings.json     (`mcpServers`)
//   Codex:       .codex/config.toml        (`[mcp_servers.<name>]` tables)
//   Copilot:     .github/mcp.json          (`mcpServers`)
//   Windsurf:    .devin/mcp_config.json    (`mcpServers`)
//   Project:     mcp.json                  (`mcpServers`, vendor-neutral)
// A file's `harness` is the one it belongs to; which harnesses read it, and
// which of its keys each one honors, is in verdicts/mcp-harness.mjs.
// Dedicated MCP files are always listed; general settings files (Gemini, Codex)
// only when they declare servers. `.claude/settings*.json` never defines
// servers: it only enables or disables `.mcp.json` ones and is reported under
// `claude_settings`. Per-agent isolation comes from Claude Code and Gemini CLI
// subagents (`.claude/agents/*.md`, `.gemini/agents/*.md` frontmatter). Only
// repo-level config is inspected; user-global files are out of scope for a
// repo audit.
//
// Server entries never carry secret values: only env / header key names and the
// names of `${VAR}` references.

export const MCP_SETTINGS_PATHS = [
  { path: ".mcp.json",             harness: "claude-code", key: "mcpServers", dedicated: true },
  { path: ".cursor/mcp.json",      harness: "cursor",      key: "mcpServers", dedicated: true },
  { path: ".vscode/mcp.json",      harness: "vscode",      key: "servers",    dedicated: true },
  { path: ".gemini/settings.json", harness: "gemini-cli",  key: "mcpServers", dedicated: false },
  { path: ".codex/config.toml",    harness: "codex",       key: null,         dedicated: false },
  { path: ".github/mcp.json",      harness: "copilot",     key: "mcpServers", dedicated: true },
  { path: ".devin/mcp_config.json", harness: "windsurf",   key: "mcpServers", dedicated: true },
  { path: "mcp.json",              harness: "project",     key: "mcpServers", dedicated: true },
];

export const CLAUDE_SETTINGS_PATHS = [".claude/settings.json", ".claude/settings.local.json"];

export { parseJsonc };

// Names referenced as `${VAR}`, `${VAR:-default}`, `${env:VAR}` (VS Code) or
// `${input:id}` (VS Code prompt inputs, reported as `input:<id>`).
export function varRefs(values) {
  const out = new Set();
  for (const v of values) {
    if (typeof v !== "string") continue;
    for (const m of v.matchAll(/\$\{(?:env:)?([A-Za-z_]\w*)(?::-[^}]*)?\}/g)) out.add(m[1]);
    for (const m of v.matchAll(/\$\{input:([\w.-]+)\}/g)) out.add(`input:${m[1]}`);
  }
  return [...out];
}

const plainObject = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});

// Normalize one server definition. `extraVarRefs` carries variable names a
// format declares outside `${}` syntax (Codex `bearer_token_env_var` etc.).
export function describeServer(name, config, extraVarRefs = []) {
  const c = plainObject(config);
  const env = plainObject(c.env);
  const headers = plainObject(c.headers ?? c.http_headers);
  const url = c.url ?? c.httpUrl ?? c.serverUrl ?? null;
  const args = Array.isArray(c.args) ? c.args : [];
  const refValues = [c.command, url, ...args, ...Object.values(env), ...Object.values(headers)];
  // Keys whose value is a literal rather than a `${VAR}` reference — possible
  // hard-coded secrets. Values themselves are never recorded.
  const literalKeys = [...Object.entries(env), ...Object.entries(headers)]
    .filter(([, v]) => typeof v === "string" && v !== "" && varRefs([v]).length === 0)
    .map(([k]) => k);
  return {
    name,
    command: c.command != null ? String(c.command) : null,
    transport: c.type ?? c.transport ?? (url ? "http" : c.command != null ? "stdio" : null),
    env_keys: Object.keys(env),
    header_keys: Object.keys(headers),
    var_refs: [...new Set([...varRefs(refValues), ...extraVarRefs])],
    literal_value_keys: literalKeys,
    // Per-server tool allow/deny lists: Gemini `includeTools`/`excludeTools`,
    // Codex `enabled_tools`/`disabled_tools`.
    tool_filters: {
      include: strList(c.includeTools ?? c.enabled_tools),
      exclude: strList(c.excludeTools ?? c.disabled_tools),
    },
    // Copilot `tools`: the tools the coding agent may load ("*" for all).
    tools_allowlist: Array.isArray(c.tools) ? strList(c.tools) : null,
    // Claude Code `alwaysLoad`: true loads the tools upfront even with tool
    // search on; false keeps them deferred. null when unset.
    always_load: typeof c.alwaysLoad === "boolean" ? c.alwaysLoad : null,
    // Copilot `deferTools`: "never" loads the tools upfront.
    defer_tools: typeof c.deferTools === "string" ? c.deferTools : null,
    // `disabled: true` (Windsurf) or `enabled = false` (Codex) switches a
    // server off. Which harness honors which is in verdicts/mcp-harness.mjs.
    disabled: c.disabled === true,
    enabled: c.enabled === false || c.enabled === "false" ? false : null,
    // A read-only switch in the config (GitHub `X-MCP-Readonly`, `--read-only`,
    // `read_only=true` in the URL): Check mcp-server-docs cites it as a plus.
    read_only: readOnly(headers, args, url, env),
  };
}

function readOnly(headers, args, url, env) {
  const on = (v) => /^(true|1|yes)$/i.test(String(v ?? "").trim());
  if (Object.entries(headers).some(([k, v]) => /^x-mcp-read-?only$/i.test(k) && on(v))) return true;
  if (Object.entries(env).some(([k, v]) => /read_?only/i.test(k) && on(v))) return true;
  if (args.some((a) => typeof a === "string" && /^--read-?only(=true)?$/i.test(a))) return true;
  return typeof url === "string" && /[?&]read_?only=(true|1)\b/i.test(url);
}

const strList = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string") : []);

// ── Codex TOML (line-based; covers the `mcp_servers` subset only) ──────────

function stripTomlComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === "\\" && quote === '"') i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "#") return line.slice(0, i);
  }
  return line;
}

const unquote = (s) => s.trim().replace(/^"(.*)"$|^'(.*)'$/, (_, a, b) => a ?? b);
const tomlStrings = (s) => [...s.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map((m) => m[1] ?? m[2]);
const bracketDepth = (s) => {
  const bare = s.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, "");
  return (bare.match(/[[{]/g) || []).length - (bare.match(/[\]}]/g) || []).length;
};

function tomlInlineTable(s) {
  const out = {};
  for (const m of s.matchAll(/("[^"]*"|'[^']*'|[\w-]+)\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*'|[^,}]+)/g)) {
    out[unquote(m[1])] = unquote(m[2]);
  }
  return out;
}

// Dotted TOML key parts: `a."b.c".d` -> ["a", "b.c", "d"].
const tomlKeyParts = (s) => [...s.matchAll(/"([^"]*)"|'([^']*)'|([^.\s"']+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);

// Returns [{ name, config, var_names }] for every MCP server, written as
// `[mcp_servers.<name>]` tables (with `.env` / `.http_headers` /
// `.env_http_headers` sub-tables and their inline-table forms) or as dotted
// keys: `mcp_servers.x.command = …` at the root, `x.command = …` under
// `[mcp_servers]`, `env.KEY = …` under `[mcp_servers.x]`.
export function parseCodexMcpServers(content) {
  const servers = new Map();
  const get = (name) => {
    if (!servers.has(name)) servers.set(name, { name, config: { env: {}, http_headers: {} }, var_names: [] });
    return servers.get(name);
  };
  let table = [];
  const lines = (content ?? "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = stripTomlComment(lines[i]).trim();
    if (!line) continue;
    if (line.startsWith("[")) {
      const header = line.match(/^\[([^[\]]+)\]$/);
      table = header ? tomlKeyParts(header[1]) : ["[["]; // array tables hold no servers
      continue;
    }
    if (table.length && table[0] !== "mcp_servers") continue;
    const kv = line.match(/^((?:"[^"]*"|'[^']*'|[\w-]+)(?:\s*\.\s*(?:"[^"]*"|'[^']*'|[\w-]+))*)\s*=\s*(.*)$/);
    if (!kv) continue;
    // Full path: mcp_servers, <name>, [sub-table], key.
    const path = [...table, ...tomlKeyParts(kv[1])];
    if (path[0] !== "mcp_servers" || path.length < 2 || path.length > 4) continue;
    const cur = get(path[1]);
    if (path.length === 2) {
      // `name = { command = "x", args = [...], env = { ... } }` under [mcp_servers].
      let value = kv[2];
      while (bracketDepth(value) > 0 && i + 1 < lines.length) value += " " + stripTomlComment(lines[++i]).trim();
      if (value.trim().startsWith("{")) inlineServer(value.trim().slice(1, -1), cur);
      continue;
    }
    const sub = path.length === 4 ? path[2] : null;
    const key = path[path.length - 1];
    let value = kv[2];
    while (bracketDepth(value) > 0 && i + 1 < lines.length) value += " " + stripTomlComment(lines[++i]).trim();
    const cfg = cur.config;
    if (sub === "env") cfg.env[key] = unquote(value);
    else if (sub === "http_headers") cfg.http_headers[key] = unquote(value);
    else if (sub === "env_http_headers") { cfg.http_headers[key] = ""; cur.var_names.push(unquote(value)); }
    else if (sub) continue;
    else if (key === "command" || key === "url" || key === "enabled") cfg[key] = unquote(value);
    else if (key === "args") cfg.args = tomlStrings(value);
    else if (key === "env") Object.assign(cfg.env, tomlInlineTable(value));
    else if (key === "http_headers") Object.assign(cfg.http_headers, tomlInlineTable(value));
    else if (key === "env_http_headers") {
      for (const [h, v] of Object.entries(tomlInlineTable(value))) { cfg.http_headers[h] = ""; cur.var_names.push(v); }
    } else if (key === "bearer_token_env_var") cur.var_names.push(unquote(value));
    else if (key === "env_vars") cur.var_names.push(...tomlStrings(value));
    else if (key === "enabled_tools" || key === "disabled_tools") cfg[key] = tomlStrings(value);
  }
  return [...servers.values()];
}

// One server written as a TOML inline table (its body without the braces).
function inlineServer(body, cur) {
  const cfg = cur.config;
  // Brace and bracket bodies, skipping over quoted strings ("${TOKEN}").
  const Q = `"(?:[^"\\\\]|\\\\.)*"|'[^']*'`;
  const sub = (k) => body.match(new RegExp(`(?:^|,)\\s*${k}\\s*=\\s*\\{((?:${Q}|[^}"'])*)\\}`))?.[1];
  const arr = (k) => body.match(new RegExp(`(?:^|,)\\s*${k}\\s*=\\s*\\[((?:${Q}|[^\\]"'])*)\\]`))?.[1];
  const flat = body.replace(new RegExp(`\\{(?:${Q}|[^}"'])*\\}`, "g"), "{}").replace(new RegExp(`\\[(?:${Q}|[^\\]"'])*\\]`, "g"), "[]");
  for (const [k, v] of Object.entries(tomlInlineTable(`{${flat}}`))) {
    if (k === "command" || k === "url" || k === "enabled") cfg[k] = v;
    else if (k === "bearer_token_env_var") cur.var_names.push(v);
  }
  if (arr("args") != null) cfg.args = tomlStrings(arr("args"));
  for (const k of ["enabled_tools", "disabled_tools"]) if (arr(k) != null) cfg[k] = tomlStrings(arr(k));
  if (sub("env") != null) Object.assign(cfg.env, tomlInlineTable(`{${sub("env")}}`));
  if (sub("http_headers") != null) Object.assign(cfg.http_headers, tomlInlineTable(`{${sub("http_headers")}}`));
}

// ── Claude Code subagent frontmatter ────────────────────────────────────────

// Minimal YAML frontmatter reader: returns { key: { inline, block[] } } for
// top-level keys, or null when there is no frontmatter. `block` holds the
// following indented / `- ` lines verbatim.
export function readFrontmatter(content) {
  const m = (content ?? "").match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return null;
  const out = {};
  let cur = null;
  for (const line of m[1].split(/\r?\n/)) {
    const top = line.match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/);
    if (top) {
      cur = out[top[1]] = { inline: top[2].trim(), block: [] };
    } else if (cur && /^(\s+|-\s)/.test(line) && line.trim()) {
      cur.block.push(line);
    }
  }
  return out;
}

const stripQuotes = (s) => s.trim().replace(/^["']|["']$/g, "");

// A frontmatter value as a list: `a, b`, `[a, b]` or a block `- a` list.
export function frontmatterList(entry) {
  if (!entry) return [];
  if (entry.inline && !/^[>|]/.test(entry.inline)) {
    return entry.inline.replace(/^\[|\]$/g, "").split(",").map(stripQuotes).filter(Boolean);
  }
  return entry.block.filter((l) => /^\s*-\s/.test(l)).map((l) => stripQuotes(l.replace(/^\s*-\s+/, "")));
}

// Servers under `mcpServers`: a list of names (or `- name: {...}` items), a
// flow list, or a map whose keys sit at the shallowest indent. `inline` is
// true for a server defined here; a bare name refers to one defined elsewhere
// and shares the parent session's connection.
function frontmatterServers(entry) {
  if (!entry) return [];
  if (entry.inline) return frontmatterList(entry).map((name) => ({ name, inline: false }));
  if (entry.block.length === 0) return [];
  // Each entry at the shallowest indent is a server: a `- name` list item or
  // a map key. The deeper lines after it are its definition (env, headers,
  // its own `args:` list), so they stay with it.
  const depth = (l) => l.match(/^\s*/)[0].length;
  const indent = Math.min(...entry.block.map(depth));
  const isList = entry.block.some((l) => depth(l) === indent && /^\s*-\s/.test(l));
  const out = [];
  for (const l of entry.block) {
    if (depth(l) === indent) {
      if (isList) {
        if (!/^\s*-\s/.test(l)) continue;
        const item = l.replace(/^\s*-\s+/, "");
        // `- jira: {...}` or `- name: jira` (a server object with a name field).
        const named = item.match(/^name\s*:\s*(\S+)/);
        out.push({ name: stripQuotes(named ? named[1] : item.replace(/:.*$/, "")), inline: !!named || item.includes(":"), lines: [item] });
      } else {
        const m = l.trim().match(/^["']?([^"':]+)["']?\s*:/);
        if (m) out.push({ name: m[1], inline: true, lines: [l] });
      }
    } else if (out.length) {
      out[out.length - 1].lines.push(l);
    }
  }
  return out;
}

// Credential keys in a subagent's inline server definition: `${VAR}` refs and
// `key: value` lines whose key looks like a credential.
function inlineCredentialKeys(lines) {
  const keys = new Set(varRefs(lines).map((k) => k.replace(/^input:/, "")).filter((k) => CREDENTIAL_RE.test(k)));
  for (const l of lines) {
    const k = l.trim().replace(/^-\s+/, "").match(/^["']?([\w-]+)["']?\s*:\s*\S/)?.[1];
    if (k && CREDENTIAL_RE.test(k) && !NON_CREDENTIAL_HEADER_RE.test(k)) keys.add(k);
  }
  return [...keys];
}

// `mcp__<server>__<tool>` or `mcp__<server>` → server name.
const MCP_TOOL_RE = /^mcp__(.+?)(?:__.*)?$/;

function parseAgentFile(file, harness) {
  const fm = readFrontmatter(readSafe(file) ?? "");
  const tools = fm ? frontmatterList(fm.tools) : [];
  const servers = new Map();
  for (const t of tools) {
    const m = t.match(MCP_TOOL_RE);
    if (!m) continue;
    if (!servers.has(m[1])) servers.set(m[1], { name: m[1], command: null, source: "tools", inline: false, tool_entries: [] });
    servers.get(m[1]).tool_entries.push(t);
  }
  for (const { name, inline, lines } of fm ? frontmatterServers(fm.mcpServers) : []) {
    const creds = inline ? { credential_keys: inlineCredentialKeys(lines) } : {};
    if (servers.has(name)) Object.assign(servers.get(name), { source: "tools+mcpServers", inline, ...creds });
    else servers.set(name, { name, command: null, source: "mcpServers", inline, tool_entries: [], ...creds });
  }
  const fmName = fm && fm.name ? stripQuotes(fm.name.inline) : "";
  const desc = fm && fm.description ? stripQuotes(fm.description.inline || fm.description.block.join(" ")).replace(/\s+/g, " ").trim() : "";
  return {
    path: toPosix(file),
    harness,
    agent_name: fmName || file.split("/").pop().replace(/\.md$/i, ""),
    // What the subagent is for: it tells the model when to use the servers it
    // defines (Check mcp-server-docs).
    description: desc ? desc.slice(0, 160) : null,
    parse_ok: fm !== null,
    // Without `tools:` a subagent inherits every tool, MCP servers included.
    tools_specified: !!(fm && fm.tools),
    tools,
    mcp_server_count: servers.size,
    mcp_servers: [...servers.values()],
  };
}

function readClaudeSettings(path) {
  const parsed = parseJsonc(readSafe(path) ?? "");
  const p = plainObject(parsed);
  const list = (v) => (Array.isArray(v) ? v.map(String) : []);
  const perms = plainObject(p.permissions);
  const mcpRules = (v) => list(v).filter((r) => r.startsWith("mcp__"));
  const env = plainObject(p.env);
  return {
    path: toPosix(path),
    parse_ok: parsed !== null,
    // Tool search (deferred MCP tools) is on by default; `ENABLE_TOOL_SEARCH`
    // in `env` or a `ToolSearch` deny rule changes that.
    tool_search_env: env.ENABLE_TOOL_SEARCH != null ? String(env.ENABLE_TOOL_SEARCH) : null,
    tool_search_denied: list(perms.deny).includes("ToolSearch"),
    enabled_mcpjson_servers: list(p.enabledMcpjsonServers),
    disabled_mcpjson_servers: list(p.disabledMcpjsonServers),
    enable_all_project_mcp_servers: p.enableAllProjectMcpServers === true,
    mcp_permission_rules: { allow: mcpRules(perms.allow), deny: mcpRules(perms.deny), ask: mcpRules(perms.ask) },
    // Claude Code ignores `mcpServers` here; listed so the audit can flag it.
    ignored_mcp_servers: Object.keys(plainObject(p.mcpServers)),
  };
}

// ── Tool lists and credential keys ──────────────────────────────────────────

// VS Code / Copilot custom agents, chat modes and prompt files that restrict
// the tools in play with a `tools:` frontmatter list.
const TOOL_LIST_FILES = /^\.github\/(chatmodes\/.+\.chatmode\.md|prompts\/.+\.prompt\.md|agents\/.+\.agent\.md)$/;

export function detectToolLists() {
  const out = [];
  for (const p of trackedFiles()) {
    if (!TOOL_LIST_FILES.test(p)) continue;
    const fm = readFrontmatter(readSafe(p) ?? "");
    if (fm && fm.tools) out.push({ path: p, tools_count: frontmatterList(fm.tools).length });
    if (out.length >= 20) break;
  }
  return out;
}

// Names that look like credentials. Header keys count unless they are plain
// content negotiation or MCP server settings (`X-MCP-Readonly`, `X-MCP-Toolsets`).
const CREDENTIAL_RE = /token|key|secret|passw|pat\b|auth|credential|bearer|cookie|session|private|client_id|account/i;
const NON_CREDENTIAL_HEADER_RE = /^(content-type|accept|user-agent|x-mcp-[\w-]+)$/i;

export function credentialKeys(server) {
  const keys = new Set();
  for (const k of [...server.env_keys, ...server.var_refs]) {
    const name = k.replace(/^input:/, "");
    if (CREDENTIAL_RE.test(name)) keys.add(name);
  }
  for (const k of server.header_keys) if (!NON_CREDENTIAL_HEADER_RE.test(k)) keys.add(k);
  return [...keys];
}

const esc = (k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// A doc line that names server `name`: as code (`` `name` ``, `mcp__name`),
// within two words of "MCP", or right before "server", so a
// generic name like "github" or "git" in unrelated prose ("git tools") doesn't count.
export function nameRe(name) {
  const e = esc(name);
  const n = `(?<![\\w-])${e}(?![\\w-])`;
  const gap = "(?:\\s+[\\w.-]+){0,2}\\s+";
  return new RegExp(`\`${e}\`|mcp__${e}(?:__|(?![\\w-]))|${n}${gap}mcp\\b|\\bmcp${gap}${n}|${n}\\s+server\\b`, "i");
}

// Check mcp-server-docs: for each server, the doc lines that name it (as Check skill-and-tool-direction matches
// them: the name on a line that also says mcp, server or tool) and the lines
// that name its credential keys. `servers`: [{ name, origin, credential_keys,
// description }]. Reads docs only when there is a server. `paths`: the
// config's docs-family entries, passed to agentDocFiles.
const AGENT_FILE_RE = /^\.(claude|gemini)\/agents\//;

export function mcpServerDocs(servers, agentsName, paths = {}) {
  if (servers.length === 0) return { files_scanned: 0, servers: [] };
  const files = agentDocFiles(agentsName, { paths });
  const patterns = {};
  for (const s of servers) {
    // A setup line (`claude mcp add x`, an `mcpServers` block) says how to
    // install the server, not when or how to use it.
    const re = nameRe(s.name);
    patterns[`s:${s.name}`] = { test: (l) => re.test(l) && !DOC_SETUP_RE.test(l) };
    for (const k of s.credential_keys) patterns[`k:${k}`] ??= new RegExp(`(?<![\\w-])${esc(k)}(?![\\w-])`);
  }
  const hits = scanLines(files, patterns, 10);
  // A subagent's frontmatter (`tools: mcp__x__read`, its own `mcpServers`)
  // defines what it can call; its description is read separately.
  const fmEnd = new Map();
  const inFrontmatter = (h) => {
    if (!AGENT_FILE_RE.test(h.file)) return false;
    if (!fmEnd.has(h.file)) {
      const m = (readSafe(h.file) ?? "").match(/^---\r?\n[\s\S]*?\r?\n---/);
      fmEnd.set(h.file, m ? m[0].split(/\r?\n/).length : 0);
    }
    return h.line <= fmEnd.get(h.file);
  };
  return {
    files_scanned: files.length,
    servers: servers.map((s) => ({
      ...s,
      mentions: hits[`s:${s.name}`].filter((h) => !inFrontmatter(h)).slice(0, 3),
      credential_docs: s.credential_keys.map((k) => [k, hits[`k:${k}`].find((h) => !inFrontmatter(h))])
        .filter(([, h]) => h).map(([k, h]) => ({ key: k, file: h.file, line: h.line })),
    })),
  };
}

// ── MCP set up in the docs ───────────────────────────────────────────────────

const DOC_SETUP_RE = /\bmcp add\b|--add-mcp\b|\bmcpServers\b|\bmcp_servers\b|\bmcp(?:_config|-config)?\.json\b|--mcp-config\b/i;

// The harness a setup line names. A line naming none (a bare `mcpServers`
// block) counts for every targeted harness.
const DOC_HARNESS_HINTS = [
  ["claude-code", /\bclaude mcp\b|(?:^|[\s`'"(])\.mcp\.json\b|\bclaude\b.*--mcp-config\b/i],
  ["copilot", /(?:^|[\s`'"(])\.mcp\.json\b|\.vscode\/mcp\.json|\.github\/mcp\.json|--add-mcp\b|\bcopilot\b/i],
  ["codex", /\bcodex mcp\b|\.codex\/config\.toml|\bmcp_servers\b/i],
  ["cursor", /\.cursor\/mcp\.json/i],
  ["gemini", /\bgemini mcp\b|\.gemini\/settings\.json/i],
  ["windsurf", /mcp_config\.json|\bwindsurf\b/i],
];

// Flags of `<cli> mcp add` that take a value.
const VALUE_FLAGS = new Set(["-t", "--transport", "-s", "--scope", "-e", "--env", "-H", "--header", "--url", "--bearer-token-env-var"]);

// The server name a setup line installs: the first argument of `mcp add`, or
// the `name` in `code --add-mcp '{...}'`.
export function setupServerName(text) {
  const vs = text.match(/--add-mcp\s+['"]?\{[^}]*"name"\s*:\s*"([\w.@/-]+)"/);
  if (vs) return vs[1];
  const m = text.match(/\bmcp add\s+(.*)$/);
  if (!m) return null;
  const words = m[1].replace(/[`'"]/g, " ").split(/\s+/).filter(Boolean);
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w === "--") return null;
    if (w.startsWith("-")) { if (VALUE_FLAGS.has(w)) i++; continue; }
    return /^[\w.@-]+$/.test(w) ? w : null;
  }
  return null;
}

function docSetupLines(files) {
  return scanLines(files, { mcp: DOC_SETUP_RE }, 20).mcp.map((h) => {
    const named = DOC_HARNESS_HINTS.filter(([, re]) => re.test(h.text)).map(([n]) => n);
    return { ...h, harnesses: named.length ? named : null, server: setupServerName(h.text) };
  });
}

export function detectMcp(agentsName = null, paths = {}) {
  const settingsFiles = [];
  const globalServers = [];    // deduplicated across all settings files

  for (const { path, harness, key, dedicated } of MCP_SETTINGS_PATHS) {
    if (!isTracked(path)) continue;
    const content = readSafe(path) ?? "";
    let parsed;
    let servers = [];
    if (key === null) {
      const codex = parseCodexMcpServers(content);
      parsed = codex;
      servers = codex.map((s) => describeServer(s.name, s.config, s.var_names));
      if (!dedicated && codex.length === 0) continue;
    } else {
      parsed = parseJsonc(content);
      const block = parsed && parsed[key];
      if (block && typeof block === "object") {
        servers = Object.entries(block).map(([name, config]) => describeServer(name, config));
      } else if (!dedicated && parsed !== null) {
        // A shared settings file with no servers is left out; one that can't
        // be parsed is listed with parse_ok: false, like a dedicated file.
        continue;
      }
    }
    for (const entry of servers) {
      if (!globalServers.find((g) => g.name === entry.name)) globalServers.push(entry);
    }
    const file = {
      path: toPosix(path),
      harness,
      parse_ok: parsed !== null,
      mcp_server_count: servers.length,
      mcp_servers: servers,
    };
    // Gemini CLI `mcp.allowed` / `mcp.excluded`: which servers connect at all.
    if (harness === "gemini-cli") {
      const m = plainObject(plainObject(parsed).mcp);
      file.server_filters = { allowed: strList(m.allowed), excluded: strList(m.excluded) };
    }
    settingsFiles.push(file);
  }

  const claudeSettings = CLAUDE_SETTINGS_PATHS.filter(isTracked).map(readClaudeSettings);

  // Per-agent isolation: Claude Code and Gemini CLI subagents
  // (<dir>/*.md, plus one level of subdirectories).
  const agentConfigs = [];
  const agentsDirExists = trackedFiles().some((p) => p.startsWith(".claude/agents/"));
  for (const [dir, harness] of [[".claude/agents", "claude-code"], [".gemini/agents", "gemini-cli"]]) {
    for (const f of agentFiles(dir)) agentConfigs.push(parseAgentFile(f, harness));
  }

  // Lines in AGENTS.md and the docs that set up an MCP server (`claude mcp
  // add`, an `mcpServers` block, a named config file): MCP in use with no
  // repo config, e.g. a user-scoped server the README installs.
  const docFiles = agentDocFiles(agentsName, { paths });
  // Subagent files define servers (agent_configs); they don't set them up.
  const setupLines = docSetupLines(docFiles.filter((f) => !AGENT_FILE_RE.test(f)));

  // Every server Check mcp-server-docs asks about: those the settings files declare, those
  // a subagent defines itself, and those the docs install. A name only in a
  // subagent's `tools:` list points at a server defined elsewhere.
  const docServers = [];
  const seen = new Set();
  const add = (s) => { if (!seen.has(s.name)) { seen.add(s.name); docServers.push(s); } };
  for (const g of globalServers) add({ name: g.name, origin: "config", credential_keys: credentialKeys(g), read_only: g.read_only, description: null });
  for (const a of agentConfigs) {
    for (const s of a.mcp_servers.filter((x) => x.inline)) {
      add({ name: s.name, origin: "subagent", harness: a.harness, credential_keys: s.credential_keys ?? [], description: a.description ? { path: a.path, text: a.description } : null });
    }
  }
  for (const l of setupLines) if (l.server) add({ name: l.server, origin: "docs", harnesses: l.harnesses, credential_keys: [], description: null });

  return {
    settings_files: settingsFiles,
    global_server_count: globalServers.length,
    global_servers: globalServers,
    claude_settings: claudeSettings,
    agent_configs_dir_exists: agentsDirExists,
    agent_configs: agentConfigs,
    tool_lists: detectToolLists(),
    doc_setup_lines: setupLines,
    server_docs: mcpServerDocs(docServers, agentsName, paths),
  };
}

// Committed files only: a personal subagent isn't in a fresh clone.
function agentFiles(dir) {
  const re = new RegExp(`^${dir.replace(/\./g, "\\.")}/([^/]+/)?[^/]+\\.md$`, "i");
  return trackedFiles().filter((p) => re.test(p)).sort();
}
