// Spec home / PR-template helpers for Handoff planning checks.

export const ASK_SPECS =
  "ask whether the team writes specs that document what to build, and where they live.";
export const SPECS_TIP =
  "Write a spec that clearly documents what you want built before work starts, in an issue tracker such as GitHub issues or Jira, and say in AGENTS.md where specs live.";

// Where answers.planning_workflow says specs live: "github" or "gitlab" (the
// repo host's issues, which the audit can read), "elsewhere" (Jira, Linear or
// any other place), "yes" (an older answer that names no place), "no", or
// null when unanswered. Free text naming GitHub or GitLab counts as their issues.
export function specHome(answer) {
  if (answer == null) return null;
  const a = String(answer).trim().toLowerCase();
  if (a === "no") return "no";
  if (a === "yes") return "yes";
  if (a === "github-issues" || /\bgithub\b/.test(a)) return "github";
  if (a === "gitlab-issues" || /\bgitlab\b/.test(a)) return "gitlab";
  return "elsewhere";
}
export const HOME_NAME = {
  "github-issues": "GitHub issues",
  "gitlab-issues": "GitLab issues",
  jira: "Jira",
  linear: "Linear",
};
export const homeName = (answer) =>
  HOME_NAME[String(answer).trim().toLowerCase()] ?? String(answer);

// Example heading per PR template section (Check pr-template).
export const SECTION_HEADINGS = {
  summary: "## Summary",
  testing: "## How was this tested?",
  risk: "## Risk and rollback",
};
