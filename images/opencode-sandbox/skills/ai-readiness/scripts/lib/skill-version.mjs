// The skill's semantic version: `metadata.version` in its SKILL.md frontmatter
// (the Agent Skills spec has no top-level version; its example puts one under
// `metadata`). CI bumps it on every merge to main, so a report's skill_version
// says which release of the engine scored it, with or without a git checkout.
//
// The frontmatter is plain YAML, but the skill has no dependencies, so this
// reads only the one shape it writes:
//
//   metadata:
//     version: "1.2.3"

import { readFileSync } from "node:fs";

export const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
// `metadata:` on its own line, then its indented block, then `version:` in it.
const METADATA_VERSION = /^metadata:[ \t]*\r?\n((?:[ \t]+.*(?:\r?\n|$))*)/m;
const VERSION_LINE = /^([ \t]+version:[ \t]*)(["']?)([^"'\r\n]*)\2[ \t]*$/m;

// The version string in a SKILL.md's text, or null when it has none or it
// isn't MAJOR.MINOR.PATCH.
export function parseSkillVersion(text) {
  const fm = String(text ?? "").match(FRONTMATTER);
  const block = fm?.[1].match(METADATA_VERSION)?.[1];
  const value = block?.match(VERSION_LINE)?.[3].trim();
  return value && SEMVER.test(value) ? value : null;
}

// The same text with metadata.version set to `version`. Throws when the
// frontmatter has no metadata.version line to replace, so a bump can't
// silently do nothing.
export function setSkillVersion(text, version) {
  if (!SEMVER.test(version)) throw new Error(`not a MAJOR.MINOR.PATCH version: ${version}`);
  const fm = String(text).match(FRONTMATTER);
  const block = fm?.[1].match(METADATA_VERSION);
  if (!block || !VERSION_LINE.test(block[1])) throw new Error("SKILL.md frontmatter has no metadata.version line");
  const newBlock = block[1].replace(VERSION_LINE, (_, lead) => `${lead}"${version}"`);
  const newFm = fm[1].replace(block[1], newBlock);
  return text.replace(fm[1], newFm);
}

// The version in the SKILL.md at `path`, or null when the file can't be read.
export function readSkillVersion(path) {
  try {
    return parseSkillVersion(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}
