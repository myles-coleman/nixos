// Shallow clones. Cloud agents and CI usually start from a `--depth`
// clone, so the checks that read git history see only the commits it holds:
// too few agent commits, audit versions and commit subjects, no first commit,
// and a cut-off commit that seems to add every file. Shallowness is recorded
// once, as the facts' top-level `git_history`; those checks' evidence then
// starts with SHALLOW_NOTE and the verdicts history could change are
// candidates. The fix is a bounded deepen, not --unshallow, which can pull a
// huge history.

import { execFileSync } from "node:child_process";
import { byOrder, checkOf } from "../checks.mjs";

export const SHALLOW_NOTE = "Shallow clone, history cut off";
export const DEEPEN_COMMAND = "git fetch --depth=500";

// Checks whose facts or input read git history, in report order.
export const HISTORY_CHECKS = [
  "skills-versioned", // skill packages' last_commit_iso and repo_first_commit_iso
  "commit-and-branch-conventions", // the last 100 commit subjects
  "docs-match-code", // docs-judge-input.mjs: code commits since the doc changed
  "agents-in-history", // agent commits in the 90-day window
  "readiness-re-run", // versions of the tracked audit JSON
].sort(byOrder);

const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

// True in a shallow clone; false in a full one, or when git can't tell.
export function isShallow() {
  try {
    return git("rev-parse", "--is-shallow-repository") === "true";
  } catch {
    return false;
  }
}

// One line for the agent to relay: how much history there is, which checks
// it skews (by title, as the report names them) and how to deepen.
export function shallowWarning(commits, checks) {
  const held = commits == null ? "only part of the history" : `only ${commits} commit${commits === 1 ? "" : "s"}`;
  const names = checks.map((id) => checkOf(id)?.title ?? id);
  const affected = names.length
    ? `, so ${names.length === 1 ? "one check reads" : `${names.length} checks read`} too little history and ${names.length === 1 ? "is a candidate" : "are candidates"}: ${names.join("; ")}`
    : "";
  return `${SHALLOW_NOTE}: this clone holds ${held}${affected}. Deepen with \`${DEEPEN_COMMAND}\`, then re-run the audit.`;
}

// The facts' `git_history`: `checks` lists the in-scope history checks by ID.
export function gitHistory(inScope = () => true) {
  if (!isShallow()) return { shallow: false, commits: null, checks: [], deepen_command: null, warning: null };
  let commits = null;
  try {
    commits = Number(git("rev-list", "--count", "HEAD")) || 0;
  } catch { /* unborn HEAD */ }
  const checks = HISTORY_CHECKS.filter(inScope);
  return { shallow: true, commits, checks, deepen_command: DEEPEN_COMMAND, warning: shallowWarning(commits, checks) };
}

// For verdicts: whether the facts say the clone is shallow.
export const shallowOf = (facts) => facts?.git_history?.shallow === true;
