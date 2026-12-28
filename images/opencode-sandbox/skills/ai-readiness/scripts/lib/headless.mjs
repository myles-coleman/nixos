// Headless dev loop facts (Check headless-dev-loop): whether the documented
// build and test commands run where a cloud agent works, with no Docker
// daemon, no running service and no signed-in CLI or linked account.
// lib/tight-loops.mjs gathers each app's documented build and test commands
// with their recipes expanded and calls headlessFacts; this module reads
// those recipes, the docs around each command, the service containers CI
// gives the jobs that run a test command, and the app's test setup. Nothing
// is run.

import { execFileSync } from "node:child_process";
import { testFileEcosystem } from "./detectors/inventory.mjs";
import { notSource } from "./detectors/not-source.mjs";
import {
  SHELL_LANG_RE,
  codeBlocks,
  outsideCodeBlocks,
} from "./detectors/markdown.mjs";
import { readSafe } from "./detectors/utils.mjs";
import { currentContext } from "./runtime/context.mjs";
import { blankComments } from "./detectors/comments.mjs";
import { loginsIn } from "./detectors/logins.mjs";
import { requiredTargets } from "./detectors/docs.mjs";
import { ENV_READ_RES, IMAGE_SERVICE, SERVICE_ENV } from "./foundations.mjs";

const LIMIT = { commands: 5, needs: 3, setup: 5, env: 3, window: 20 };
const SKIP_PATH =
  /(^|\/)(node_modules|vendor|third_party|bower_components|testdata|fixtures|__fixtures__|test-fixtures)\//;
const lineAt = (text, index) => text.slice(0, index).split("\n").length;
const reEscape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// ── what one command needs ───────────────────────────────────────────────

// Docker or another container or cluster runtime.
const DOCKER_RE =
  /(?:^|[\s(])(?:sudo\s+)?(?:docker(?:-compose)?|podman(?:-compose)?|nerdctl)\s+\S|^(?:earthly|dagger)\s+\S|^(?:kind\s+create|minikube\s+start|k3d\s+cluster|colima\s+start|tilt\s+(?:up|ci)|skaffold\s+(?:dev|run|test)|localstack\s+start|supabase\s+(?:start|db\s+start)|sam\s+local)\b/;
// A service started on the host.
const SERVICE_RE =
  /^(?:sudo\s+)?(?:redis-server|mongod|mysqld(?:_safe)?|pg_ctl\b.*\bstart|postgres\s+-D|brew\s+services\s+start|systemctl\s+start|service\s+\S+\s+start|firebase\s+emulators:(?:start|exec)|gcloud\s+(?:beta\s+)?emulators)\b/;

// The first thing a shell segment needs, or null: login before docker, so
// `docker login` reads as a login. A login is an interactive sign-in, a link
// to a hosted account (`vercel link`) or a secrets wrapper that reads a
// signed-in vault (`op run`), as detectors/logins.mjs finds them.
function needOf(seg) {
  const s = seg.trim();
  if (loginsIn(s).length) return "login";
  if (DOCKER_RE.test(s)) return "docker";
  if (SERVICE_RE.test(s)) return "service";
  return null;
}

// A command that leaves the Docker suites out: a unit or fast target, or a
// filter that excludes integration, e2e or container tests.
export const OPT_OUT_TARGET =
  /^(?:tests?[:_-]?(?:unit|fast|quick|short|local|offline|no[-_]?docker|lite)|unit(?:[:_-]?tests?)?)$/i;
export const FILTER_OUT_RE =
  /\s-m\s*["']?not\s+\(?\s*(?:integration|docker|e2e|containers?|slow|services?)\b|\s-short\b|--testPathIgnorePatterns[=\s]\S*(?:integration|e2e|docker)|--exclude[-_]?(?:tags?|groups?)[=\s]\S*(?:integration|e2e|docker)|-DexcludedGroups=\S*(?:integration|e2e|docker)|--skip[=\s]\S*(?:integration|docker)|--tags?[=\s]\S*!(?:integration|docker)|\s--lib\b|\s-tags?\s+unit\b/i;

// Where a recipe step is written: `path:line` in the first task-runner
// file that holds it, or null.
function locate(text, files) {
  const needle = text.slice(0, 40);
  for (const f of files) {
    const body = readSafe(f) ?? "";
    const i = body.indexOf(needle);
    if (i !== -1) return `${f}:${lineAt(body, i)}`;
  }
  return null;
}

// Where a target is defined: `path:line` of `"name":` / `name:` in the
// task-runner files, else the first file.
function defined(name, files) {
  const re = new RegExp(`(?:^|["'\\s])${reEscape(name)}["']?\\s*[:=]`, "m");
  for (const f of files) {
    const body = readSafe(f) ?? "";
    const m = re.exec(body);
    if (m) return `${f}:${lineAt(body, m.index + m[0].indexOf(name))}`;
  }
  return files[0] ?? null;
}

// ── shell snippets in a doc, and the steps before a command ──────────────

function docSnippets(file) {
  const cache = currentContext().hlSnippets;
  if (cache.has(file)) return cache.get(file);
  const text = readSafe(file) ?? "";
  const lines = text.split(/\r?\n/);
  const snippets = [];
  const add = (s, line) => {
    for (const seg of s
      .replace(/^\s*(?:\$|>)\s+/, "")
      .split(/\s*(?:&&|\|\||;|\|)\s*/)) {
      if (seg.trim()) snippets.push({ line, text: seg.trim() });
    }
  };
  for (const b of codeBlocks(lines)) {
    if (!SHELL_LANG_RE.test(b.lang ?? "")) continue;
    for (let i = b.start; i < b.end - 1; i++)
      if (!/^\s*#/.test(lines[i])) add(lines[i], i + 1);
  }
  const outside = outsideCodeBlocks(lines);
  const headings = new Set();
  outside.forEach((l, i) => {
    if (/^\s{0,3}#{1,6}\s/.test(l)) headings.add(i + 1);
    for (const m of l.matchAll(/`([^`]+)`/g)) add(m[1], i + 1);
  });
  const out = { snippets, headings };
  cache.set(file, out);
  return out;
}

// Steps the docs give before a build or test command in the same section
// (back to its heading, at most 20 lines), and on its own line, that start
// Docker or a service or sign in: the command then takes more than one step.
function stepsBefore(c) {
  const { snippets, headings } = docSnippets(c.file);
  let from = Math.max(1, c.line - LIMIT.window);
  for (let l = c.line; l >= from; l--)
    if (headings.has(l)) {
      from = l;
      break;
    }
  return snippets
    .filter(
      (s) =>
        s.line >= from &&
        s.line <= c.line &&
        !(s.line === c.line && c.command.includes(s.text)),
    )
    .map((s) => ({
      kind: needOf(s.text),
      text: s.text.slice(0, 60),
      where: `${c.file}:${s.line}`,
      source: "docs",
    }))
    .filter((n) => n.kind);
}

// ── test setup that starts containers ────────────────────────────────────

// Imports of a container library in test code (an import line, not a string
// that names it), and pytest-docker fixtures.
const SETUP_CODE = [
  [
    "testcontainers",
    /^\s*import\b.*\bfrom\s+["'](?:testcontainers|@testcontainers\/[\w-]+)["']|^\s*(?:const|let|var|import)\b.*\brequire\(\s*["'](?:testcontainers|@testcontainers\/[\w-]+)["']\s*\)|^\s*(?:from|import)\s+testcontainers\b|^\s*import\s+(?:static\s+)?org\.testcontainers\.|^\s*@Testcontainers\b|^\s*(?:import\s+)?(?:\w+\s+)?"github\.com\/testcontainers\/testcontainers-go|^\s*use\s+testcontainers\b|^\s*using\s+(?:DotNet\.)?Testcontainers\b|^\s*require\s+["']testcontainers|^\s*use\s+Testcontainers\\/,
  ],
  ["dockertest", /^\s*(?:import\s+)?(?:\w+\s+)?"github\.com\/ory\/dockertest/],
  [
    "pytest-docker",
    /^\s*(?:from|import)\s+pytest_docker\b|^\s*(?:async\s+)?def\s+\w+\(.*\bdocker_(?:services|compose_file|ip)\b/,
  ],
  ["docker SDK", /^\s*(?:import\s+docker\s*$|from\s+docker\s+import\b)/],
];
const SETUP_WORDS = [
  "testcontainers",
  "dockertest",
  "pytest_docker",
  "docker_services",
  "docker_compose_file",
  "docker_ip",
  "import docker",
  "from docker",
];
// Container libraries in a manifest's dependency lines.
const SETUP_DEP =
  /\btestcontainers\b|\bory\/dockertest\b|\bpytest-docker(?:-compose)?\b|\bdocker-compose-rule\b|\bcom\.avast\.gradle\.docker-compose\b/i;
const TEST_DIR =
  /(^|\/)(?:tests?|spec|__tests__|testing|testutils?|test[-_]?helpers?|integration[-_]?tests?|e2e)\//;
const SETUP_FILE =
  /(?:^|\/)(?:conftest\.py|(?:jest|vitest)\.config\.[cm]?[jt]s|(?:global[-_]?)?setup(?:[-_]?tests?)?\.[cm]?[jt]s|spec_helper\.rb|test_helper\.rb)$/;
const isTestPath = (p) =>
  Boolean(testFileEcosystem(p)) || TEST_DIR.test(p) || SETUP_FILE.test(p);

// [{ path, line, text }]: tracked test-code lines that `git grep` finds
// with `args` (its pattern flags).
function grepTests(args) {
  let out;
  try {
    out = execFileSync(
      "git",
      ["grep", "-I", "-n", "-z", "--no-color", ...args, "--"],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        maxBuffer: 256 * 1024 * 1024,
      },
    );
  } catch (err) {
    out = typeof err.stdout === "string" ? err.stdout : "";
  }
  const rows = [];
  for (const row of out.split("\n")) {
    const [path, line, text] = row.split("\0");
    if (
      text === undefined ||
      SKIP_PATH.test(path) ||
      notSource(path) ||
      !isTestPath(path)
    )
      continue;
    rows.push({ path, line: Number(line), text });
  }
  return rows;
}

function setupHits() {
  const c = currentContext();
  if (c.hlSetupHits) return c.hlSetupHits;
  c.hlSetupHits = [];
  for (const row of grepTests([
    "-F",
    "-i",
    ...SETUP_WORDS.flatMap((w) => ["-e", w]),
  ])) {
    const hit = SETUP_CODE.find(([, re]) => re.test(row.text));
    if (hit) c.hlSetupHits.push({ ...row, text: hit[0] });
  }
  return c.hlSetupHits;
}

// Container libraries the app's tests use: imports in its test code (and in
// test code outside every app), then dependencies in its manifests.
function testSetup(appDir, owner, manifests) {
  const out = [];
  const seen = new Set();
  const push = (text, where) => {
    if (seen.has(text) && out.length) return;
    seen.add(text);
    out.push({ kind: "docker", text, where });
  };
  for (const h of setupHits()) {
    const own = owner(h.path);
    if (own === appDir || own == null) push(h.text, `${h.path}:${h.line}`);
  }
  for (const p of manifests) {
    const lines = (readSafe(p) ?? "").split(/\r?\n/);
    const i = lines.findIndex(
      (l) => !/^\s*(?:#|\/\/)/.test(l) && SETUP_DEP.test(l),
    );
    if (i !== -1)
      push(`${lines[i].match(SETUP_DEP)[0]} dependency`, `${p}:${i + 1}`);
  }
  return out.slice(0, LIMIT.setup);
}

// ── services the tests reach through env vars ───────────────────────────

// A loose grep prefilter for the env var names Check local-service-stand-ins
// ties to a service; lib/foundations.mjs SERVICE_ENV decides each match.
const SERVICE_ENV_WORDS =
  "DATABASE_URL|POSTGRES_|PG(HOST|USER|PASSWORD|DATABASE|PORT)|MYSQL_|REDIS_|MONGO|KAFKA_|AMQP_|RABBITMQ_";

// Whether a line's text up to a match leaves a string literal open: the
// match is then text in a string (a fixture file a test writes, like
// `"src/index.js": "const db = process.env.DATABASE_URL;"`), not a read.
// Code in a template literal's `${...}` is code.
function inString(prefix) {
  let quote = null;
  for (let i = 0; i < prefix.length; i++) {
    const ch = prefix[i];
    if (!quote) {
      if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    } else if (ch === "\\") {
      i++;
    } else if (ch === quote) {
      quote = null;
    } else if (quote === "`" && ch === "$" && prefix[i + 1] === "{") {
      quote = null;
      i++;
    }
  }
  return quote !== null;
}

function envHits() {
  const c = currentContext();
  if (c.hlEnvHits) return c.hlEnvHits;
  c.hlEnvHits = [];
  // Each file is blanked whole, so a /* */ comment opened on an earlier line counts.
  const blanked = new Map();
  const codeLine = (row) => {
    if (!blanked.has(row.path)) {
      const text = readSafe(row.path);
      blanked.set(
        row.path,
        text == null ? null : blankComments(text, row.path).split(/\r?\n/),
      );
    }
    return (
      blanked.get(row.path)?.[row.line - 1] ?? blankComments(row.text, row.path)
    );
  };
  for (const row of grepTests(["-E", "-e", SERVICE_ENV_WORDS])) {
    const code = codeLine(row);
    for (const re of ENV_READ_RES) {
      for (const m of code.matchAll(re)) {
        if (inString(code.slice(0, m.index))) continue;
        const service = SERVICE_ENV.find(([name]) => name.test(m[1]))?.[1];
        if (service)
          c.hlEnvHits.push({
            path: row.path,
            line: row.line,
            name: m[1],
            service,
          });
      }
    }
  }
  return c.hlEnvHits;
}

// The app's tests that read a service's env var, one per service: a weaker
// sign than a container library (the var may point at a fake or have a
// default), so the verdict leaves it to the model.
function envServices(appDir, owner) {
  const out = [];
  for (const h of envHits()) {
    const own = owner(h.path);
    if (
      (own !== appDir && own != null) ||
      out.some((e) => e.service === h.service)
    )
      continue;
    out.push({
      kind: "service",
      text: h.name,
      service: h.service,
      where: `${h.path}:${h.line}`,
    });
  }
  return out.slice(0, LIMIT.env);
}

// ── service containers CI gives the job that runs a command ──────────────

// A line-based read of CI YAML: enough for the usual layouts.
const indentOf = (l) => l.length - l.trimStart().length;
const live = (l) => Boolean(l.trim()) && !/^\s*#/.test(l);
const isItem = (l) => /^\s*-\s/.test(l);
const KEY_RE = /^\s*(?:-\s+)?["']?([\w.-]+)["']?\s*:(?:\s+|$)(.*)$/;
const keyOf = (l) => l.match(KEY_RE)?.[1] ?? null;
const valueOf = (l) =>
  (l.match(KEY_RE)?.[2] ?? "")
    .replace(/\s+#.*$/, "")
    .trim()
    .replace(/^(["'])(.*)\1$/, "$2");

// End (exclusive) of the block a line opens: the deeper lines after it, and
// list items at its own indent (YAML lets `services:` then `- postgres`).
function blockEnd(lines, i) {
  const base = indentOf(lines[i]);
  let j = i + 1;
  while (
    j < lines.length &&
    (!live(lines[j]) ||
      indentOf(lines[j]) > base ||
      (indentOf(lines[j]) === base && isItem(lines[j]) && !isItem(lines[i])))
  )
    j++;
  return j;
}

// The lines directly under line i: its keys or list items.
function children(lines, i) {
  const end = blockEnd(lines, i);
  const first = lines.slice(i + 1, end).find(live);
  if (!first) return [];
  const out = [];
  for (let j = i + 1; j < end; j++)
    if (live(lines[j]) && indentOf(lines[j]) === indentOf(first)) out.push(j);
  return out;
}
const child = (lines, i, key) =>
  children(lines, i).find((j) => keyOf(lines[j]) === key) ?? -1;
const topKey = (lines, key) =>
  lines.findIndex((l) => indentOf(l) === 0 && keyOf(l) === key);

// The image a service entry runs, with its line: `image:`/`name:` on the
// entry or under it (GitHub `postgres: { image }`, GitLab `- name:`, CircleCI
// `- image:`), or a bare `- postgres:16` item.
function imageAt(lines, j) {
  const key = keyOf(lines[j]);
  if ((key === "image" || key === "name") && valueOf(lines[j]))
    return { image: valueOf(lines[j]), line: j };
  if (!key && isItem(lines[j]))
    return {
      image: lines[j]
        .replace(/^\s*-\s+/, "")
        .trim()
        .replace(/^(["'])(.*)\1$/, "$2"),
      line: j,
    };
  const sub = children(lines, j).find(
    (k) => ["image", "name"].includes(keyOf(lines[k])) && valueOf(lines[k]),
  );
  if (sub !== undefined) return { image: valueOf(lines[sub]), line: sub };
  return valueOf(lines[j]) ? { image: valueOf(lines[j]), line: j } : null;
}
const imagesUnder = (lines, i) =>
  i === -1
    ? []
    : children(lines, i)
        .map((j) => imageAt(lines, j))
        .filter(Boolean);

// GitLab top-level keys that aren't jobs.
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

// [{ lines: string[], services: [{ image, line }] }]: a CI file's jobs, each
// with its own lines and the service containers it runs beside: GitHub
// Actions `jobs.<id>.services`, GitLab `services:` (the job's, else its
// template's, else the file's), CircleCI's `docker:` images after the first
// (the first is where the steps run) and Azure Pipelines `services:` naming
// `resources.containers`. Local includes aren't followed.
function ciJobs(path, provider) {
  const lines = (readSafe(path) ?? "").split(/\r?\n/);
  const job = (i, services, extra = []) => ({
    lines: [...lines.slice(i, blockEnd(lines, i)), ...extra],
    services,
  });
  if (provider === "github-actions" || provider === "circleci") {
    const jobs = topKey(lines, "jobs");
    if (jobs === -1) return [];
    return children(lines, jobs).map((j) =>
      provider === "circleci"
        ? job(j, imagesUnder(lines, child(lines, j, "docker")).slice(1))
        : job(j, imagesUnder(lines, child(lines, j, "services"))),
    );
  }
  if (provider === "gitlab-ci") {
    const top = lines.flatMap((l, i) =>
      indentOf(l) === 0 && live(l) && keyOf(l) ? [i] : [],
    );
    const named = (n) => top.find((i) => keyOf(lines[i]) === n);
    const dflt = named("default");
    const global = imagesUnder(
      lines,
      dflt !== undefined ? child(lines, dflt, "services") : -1,
    );
    const fileWide = global.length
      ? global
      : imagesUnder(lines, named("services") ?? -1);
    return top
      .filter(
        (i) =>
          !GL_KEYWORDS.has(keyOf(lines[i])) && !keyOf(lines[i]).startsWith("."),
      )
      .map((i) => {
        const ext = child(lines, i, "extends");
        const names =
          ext === -1
            ? []
            : [
                valueOf(lines[ext]),
                ...children(lines, ext).map((k) =>
                  lines[k].replace(/^\s*-\s+/, ""),
                ),
              ]
                .flatMap((v) => v.replace(/^\[|\]$/g, "").split(","))
                .map((v) => v.trim().replace(/^(["'])(.*)\1$/, "$2"))
                .filter(Boolean);
        const templates = names.map(named).filter((t) => t !== undefined);
        const own = imagesUnder(lines, child(lines, i, "services"));
        const inherited =
          templates
            .map((t) => imagesUnder(lines, child(lines, t, "services")))
            .findLast((x) => x.length) ?? [];
        const extra = templates.flatMap((t) =>
          lines.slice(t, blockEnd(lines, t)),
        );
        return job(
          i,
          own.length ? own : inherited.length ? inherited : fileWide,
          extra,
        );
      });
  }
  if (provider === "azure-pipelines") {
    const res = topKey(lines, "resources");
    const list = res === -1 ? -1 : child(lines, res, "containers");
    const containers = new Map();
    for (const k of list === -1 ? [] : children(lines, list)) {
      if (keyOf(lines[k]) !== "container") continue;
      const img = children(lines, k).find((x) => keyOf(lines[x]) === "image");
      if (img !== undefined)
        containers.set(valueOf(lines[k]), {
          image: valueOf(lines[img]),
          line: img,
        });
    }
    const starts = lines.flatMap((l, i) =>
      /^\s*-\s+(?:job|deployment)\s*:/.test(l) ? [i] : [],
    );
    const units = starts.length
      ? starts.map((i) => [i, blockEnd(lines, i)])
      : [[0, lines.length]];
    return units.map(([from, to]) => {
      const at = lines
        .slice(from, to)
        .findIndex((l) => keyOf(l) === "services" && !valueOf(l));
      const services =
        at === -1
          ? []
          : children(lines, from + at).map(
              (k) =>
                containers.get(valueOf(lines[k])) ?? {
                  image: valueOf(lines[k]),
                  line: k,
                },
            );
      return {
        lines: lines.slice(from, to),
        services: services.filter((x) => x.image),
      };
    });
  }
  return [];
}

// Shell segments in a CI job's lines (`run:`/`script:` values, list items
// and block lines), split on `&&`, `||`, `;` and `|`.
const SEG_SPLIT = /\s*(?:&&|\|\||;|\|)\s*/;
const jobSegments = (lines) =>
  lines
    .map((l) =>
      l
        .replace(
          /^\s*(?:-\s+)?(?:(?:run|script|command|cmd|sh|bash|pwsh|powershell)\s*:\s*)?/,
          "",
        )
        .replace(/^["']|["']$/g, ""),
    )
    .flatMap((l) => l.split(SEG_SPLIT))
    .map((x) => x.trim())
    .filter((x) => x && !/^[\w.-]+:(\s|$)/.test(x));

const norm = (x) => x.trim().replace(/\s+/g, " ");
const targetsOf = (x) =>
  requiredTargets(norm(x))
    .map(([r, n]) => `${r}:${n ?? ""}`)
    .sort()
    .join(",");

// Segments that set a job up rather than test (`cd api`, `npm ci`): every
// job may share them, so they don't tie a job to a command.
const SETUP_SEG =
  /^(?:cd|pushd|export|source|echo|npm\s+(?:ci|i|install)|yarn(?:\s+install)?$|pnpm\s+(?:i|install)|bun\s+install|pip3?\s+install|poetry\s+install|uv\s+sync|bundle(?:\s+install)?$|go\s+mod\s+download|cargo\s+fetch)\b/;

// A CI segment runs the documented command when it is the command itself,
// names the same task-runner targets (`yarn test` for `npm test`), or calls
// the same test runner as a recipe step (`npx jest --ci` for a `jest` recipe).
function runsCommand(segs, c, runner) {
  const own = c.command
    .split(SEG_SPLIT)
    .map(norm)
    .filter((x) => x && !SETUP_SEG.test(x));
  const targets = new Set(own.map(targetsOf).filter(Boolean));
  const runners = new Set(c.leaves.map(runner).filter(Boolean));
  return segs.some(
    (x) =>
      own.includes(norm(x)) ||
      targets.has(targetsOf(x)) ||
      runners.has(runner(x)),
  );
}

// What a service image stands for: the service Check local-service-stand-ins
// names it by (lib/foundations.mjs IMAGE_SERVICE), else its bare name.
const serviceOf = (image) => {
  const img = image.toLowerCase();
  return (
    IMAGE_SERVICE.find(([re]) => re.test(img))?.[1] ??
    img
      .replace(/[:@].*$/, "")
      .split("/")
      .pop()
  );
};

// The services CI runs beside the jobs that run a documented command: the
// tests may need them, and a cloud sandbox has none.
function ciNeeds(c, jobs, runner) {
  const out = [];
  for (const j of jobs) {
    if (!j.services.length || !runsCommand(j.segs, c, runner)) continue;
    for (const s of j.services) {
      const text = serviceOf(s.image);
      if (!out.some((n) => n.text === text))
        out.push({
          kind: "service",
          text,
          where: `${j.path}:${s.line + 1}`,
          source: "ci",
        });
    }
  }
  return out;
}

const jobsIn = ({ path, provider }) => {
  const cache = currentContext().hlJobs;
  if (!cache.has(path))
    cache.set(
      path,
      ciJobs(path, provider).map((j) => ({
        path,
        services: j.services,
        segs: jobSegments(j.lines),
      })),
    );
  return cache.get(path);
};

// ── entry point ──────────────────────────────────────────────────────────

// `input` comes from lib/tight-loops.mjs: `commands[]` ({ file, line,
// command, leaves, scoped }: the app's documented test commands that run
// tests, with their recipes expanded), `builds[]` ({ file, line, command,
// leaves }: its documented build commands), `opt_outs[]` ({ command, name,
// leaves }: unit or fast test targets the docs don't name) and
// `recipe_files` (the task-runner files the recipes come from). `ci` lists
// the CI files ({ path, provider }) and `runner` names the test runner a
// shell segment calls (`npx jest` -> `jest`), or null.
export function headlessFacts(
  appDir,
  input,
  { owner, manifests, ci = [], runner = () => null },
) {
  const files = input.recipe_files;
  const jobs = ci.flatMap(jobsIn);
  const needsOf = (leaves) =>
    leaves
      .map((l) => ({ kind: needOf(l), text: l.slice(0, 60) }))
      .filter((n) => n.kind);
  // What a command's own recipe and the docs steps before it need.
  const traced = (c) => [
    ...needsOf(c.leaves).map((n) => ({
      ...n,
      where: locate(n.text, files) ?? `${c.file}:${c.line}`,
      source: "recipe",
    })),
    ...stepsBefore(c),
  ];
  const commands = input.commands.slice(0, LIMIT.commands).map((c) => {
    const needs = [...traced(c), ...ciNeeds(c, jobs, runner)].slice(
      0,
      LIMIT.needs,
    );
    const scoped =
      c.scoped ||
      FILTER_OUT_RE.test(` ${c.command}`) ||
      c.leaves.some((l) => FILTER_OUT_RE.test(` ${l}`));
    return { file: c.file, line: c.line, command: c.command, scoped, needs };
  });
  // A build's needs come from its recipe and the docs only: CI's service
  // containers and the test setup are there for the tests.
  const builds = (input.builds ?? [])
    .slice(0, LIMIT.commands)
    .map((c) => ({
      file: c.file,
      line: c.line,
      command: c.command,
      needs: traced(c).slice(0, LIMIT.needs),
    }));
  const optOuts = input.opt_outs
    .filter((o) => !needsOf(o.leaves).length)
    .map((o) => ({ command: o.command, where: defined(o.name, files) }));
  return {
    commands,
    builds,
    setup: testSetup(appDir, owner, manifests),
    env_services: envServices(appDir, owner),
    opt_outs: optOuts.slice(0, 3),
  };
}
