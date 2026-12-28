import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compilePattern, ownerMatcher } from "./owners.mjs";
import { extractFrontmatterField } from "./skills.mjs";
import { readSafe, toPosix, trackedFiles } from "./utils.mjs";
import { currentContext } from "../runtime/context.mjs";

// Tracked files that aren't the repo's own source: committed copies of this
// audit engine, and paths .gitattributes marks linguist-vendored or
// linguist-generated. Resolved at call time, after audit.mjs has changed to
// the repo root.

// ai-readiness-remediation shipped in earlier releases; installed copies of it
// are still the engine, not the audited repo's source.
const ENGINE_NAMES = new Set(["ai-readiness", "ai-readiness-remediation"]);
// A skill installed under a dot dir: .agents/skills/<name>/SKILL.md,
// .claude/skills/…, .cursor/skills/… When the repo is the engine's own source
// (ai-readiness/ at the root), the engine is the product and still counts.
const INSTALLED_SKILL_RE = /(^|\/)\.[^/]+\/skills\/[^/]+\/SKILL\.md$/;

// The running engine's root (the ai-readiness dir) and the layout of its own
// files. A file in a copy is engine code only when the running engine has the
// same relative path (an older committed version still matches); anything
// else dropped into the copy (.env, creds.txt, new code) is the repo's own.
const ENGINE_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
const ENGINE_LAYOUT = /^(SKILL\.md|references\/[^/]+\.md|scripts\/.+\.mjs)$/;
// Older committed installs still use the pre-rename numbered reference names.
// Map them to today's paths so isEngineRel keeps treating those files as
// engine code (and not repo-owned content in the docs judge).
// Retired reference files still shipped in older installs; treat as engine
// without requiring them in the running engine tree.
const RETIRED_ENGINE_RELS = new Set([
  "references/scope.md",
  "references/03-scope.md",
]);
const LEGACY_ENGINE_RELS = new Map([
  ["references/04-checks.md", "references/checks.md"],
  ["references/04-verdicts.md", "references/verdicts.md"],
  ["references/05-config.md", "references/config.md"],
  ["references/06-docs-judge.md", "references/docs-judge.md"],
  ["references/07-effort.md", "references/effort.md"],
]);
function isEngineRel(rel) {
  const rels = currentContext().engineRel;
  if (!rels.has(rel)) {
    if (RETIRED_ENGINE_RELS.has(rel)) {
      rels.set(rel, true);
    } else {
      const current = LEGACY_ENGINE_RELS.get(rel) ?? rel;
      rels.set(
        rel,
        ENGINE_LAYOUT.test(current) && existsSync(join(ENGINE_ROOT, current)),
      );
    }
  }
  return rels.get(rel);
}

export function engineCopies() {
  const c = currentContext();
  if (!c.engineCopies) {
    c.engineCopies = trackedFiles()
      .filter(
        (p) =>
          INSTALLED_SKILL_RE.test(p) &&
          ENGINE_NAMES.has(extractFrontmatterField(readSafe(p) ?? "", "name")),
      )
      .map((p) => p.slice(0, -"SKILL.md".length));
  }
  return c.engineCopies;
}

// A file of a committed engine copy.
export function isEngineCopy(p) {
  const dir = engineCopies().find((d) => p.startsWith(d));
  return Boolean(dir) && isEngineRel(p.slice(dir.length));
}

// The dir of the engine running this audit when it sits inside the repo
// (this repo, or a committed copy), else null.
export function runningEngine() {
  const rel = toPosix(relative(process.cwd(), ENGINE_ROOT));
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel + "/" : null;
}

// Engine code in the repo: a committed copy's files, or the running engine's
// own files when it sits inside the repo. Its patterns would match themselves.
export function isEngineFile(p) {
  const running = runningEngine();
  return (
    isEngineCopy(p) ||
    (Boolean(running) &&
      p.startsWith(running) &&
      isEngineRel(p.slice(running.length)))
  );
}

// Root .gitattributes patterns marked linguist-generated / linguist-vendored.
export function linguistPatterns() {
  const c = currentContext();
  if (c.linguist) return c.linguist;
  c.linguist = [];
  if (!trackedFiles().includes(".gitattributes")) return c.linguist;
  for (const line of (readSafe(".gitattributes") ?? "").split(/\r?\n/)) {
    const [pattern, ...attrs] = line.trim().split(/\s+/);
    if (!pattern || pattern.startsWith("#")) continue;
    for (const a of attrs) {
      const m = a.match(/^linguist-(generated|vendored)(=true)?$/);
      if (m)
        c.linguist.push({
          pattern,
          kind: m[1] === "generated" ? "generated" : "vendored",
        });
    }
  }
  return c.linguist;
}

export function isLinguistMarked(p) {
  const c = currentContext();
  if (!c.byLinguist) {
    const rules = linguistPatterns().map((l, i) => ({
      pattern: l.pattern,
      owners: [l.kind],
      line: i + 1,
      ...compilePattern(l.pattern),
    }));
    c.byLinguist = rules.length ? ownerMatcher(rules) : () => false;
  }
  return Boolean(c.byLinguist(p));
}

export const notSource = (p) => isEngineCopy(p) || isLinguistMarked(p);
