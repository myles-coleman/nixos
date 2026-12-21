#!/usr/bin/env bash
#
# Tests for the PR workflow split (spec 30, FR-45 / tasks 4.4 and 4.5).
#
# The security property is not "the comment still works"; it is that a
# `pull_request`-triggered workflow has no write token and no repository secret,
# and that the closure-diff comment is rendered by a separate `workflow_run`
# workflow that checks out the base repository only.
#
# The YAML is parsed by the small, dependency-free parser below (Python 3
# standard library only). PyYAML and yq are deliberately not used: this test
# runs in the same secret-free CI path it is guarding.
#
# Assertions 11-14 (issue #114) pin the build-group split: the changes job
# publishes the three outputs that scripts/ci-changed-groups.sh computes, each
# build job gates on its own group, and the classifier suite runs in pin-guard.
# Assertions 15-17 pin the offline flake-input guard that replaced the
# network-dependent repin check, require repository scripts to be checked out
# in both PR and Deploy workflows, and forbid shallow-fetching the base branch
# (which breaks the merge base the classifier diffs against).
#
# Usage: scripts/tests/test-pr-workflow.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"

python3 - "$ROOT" <<'PY'
import os
import re
import sys

TOTAL = 21


class YamlError(Exception):
    pass


def fail(number, message):
    print(f"FAIL {number}/{TOTAL} - {message}", file=sys.stderr, flush=True)
    sys.exit(1)


def ok(number, message):
    print(f"PASS {number}/{TOTAL} - {message}", flush=True)


# ── minimal YAML subset parser ───────────────────────────────────────────────
# It understands indentation-based mappings and sequences, flow sequences,
# quoted scalars, inline comments, and literal/folded block scalars. That is
# enough for GitHub Actions workflow files and avoids a third-party parser.

def unquote(value):
    value = value.strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
        return value[1:-1]
    return value


def strip_comment(value):
    out = []
    quote = None
    for i, ch in enumerate(value):
        if quote:
            out.append(ch)
            if ch == quote:
                quote = None
            continue
        if ch in ("'", '"'):
            quote = ch
            out.append(ch)
            continue
        if ch == "#" and (i == 0 or value[i - 1].isspace()):
            break
        out.append(ch)
    return "".join(out).rstrip()


def parse_scalar(value):
    value = strip_comment(value).strip()
    if value == "":
        return None
    if value.startswith("[") and value.endswith("]"):
        return split_flow(value[1:-1])
    return unquote(value)


def split_flow(body):
    items = []
    current = []
    quote = None
    depth = 0
    for ch in body:
        if quote:
            current.append(ch)
            if ch == quote:
                quote = None
            continue
        if ch in ("'", '"'):
            quote = ch
            current.append(ch)
        elif ch in "[{":
            depth += 1
            current.append(ch)
        elif ch in "]}":
            depth -= 1
            current.append(ch)
        elif ch == "," and depth == 0:
            items.append("".join(current).strip())
            current = []
        else:
            current.append(ch)
    if current:
        items.append("".join(current).strip())
    return [parse_scalar(item) for item in items if item != ""]


def tokenize(text):
    tokens = []
    for raw in text.splitlines():
        if raw.strip() == "":
            continue
        leading = raw[: len(raw) - len(raw.lstrip())]
        if "\t" in leading:
            raw = raw.expandtabs(8)
        stripped = raw.lstrip(" ")
        indent = len(raw) - len(stripped)
        if stripped.startswith("#"):
            continue
        if stripped in ("---", "..."):
            continue
        tokens.append((indent, stripped, raw))
    return tokens


def is_list_item(text):
    return text == "-" or text.startswith("- ")


def split_key(text):
    key, sep, rest = text.partition(":")
    if not sep:
        raise YamlError(f"expected a mapping key: {text!r}")
    return unquote(key.strip()), rest


def parse_value(tokens, index, indent, rest):
    rest = rest.strip()
    if rest == "":
        if index + 1 < len(tokens) and tokens[index + 1][0] > indent:
            return parse_block(tokens, index + 1, tokens[index + 1][0])
        return None, index + 1
    if rest[0] in ("|", ">"):
        index += 1
        content = []
        block_indent = None
        while index < len(tokens) and tokens[index][0] > indent:
            ind, text, _raw = tokens[index]
            if block_indent is None:
                block_indent = ind
            if ind >= block_indent:
                content.append(" " * (ind - block_indent) + text)
            else:
                content.append(text)
            index += 1
        return "\n".join(content), index
    return parse_scalar(rest), index + 1


def parse_map_entries(tokens, index, indent, mapping):
    while index < len(tokens):
        ind, text, _raw = tokens[index]
        if ind < indent:
            break
        if ind > indent:
            raise YamlError(f"unexpected indentation: {text!r}")
        if is_list_item(text):
            break
        key, rest = split_key(text)
        value, index = parse_value(tokens, index, indent, rest)
        mapping[key] = value
    return mapping, index


def parse_list(tokens, index, indent):
    items = []
    while index < len(tokens):
        ind, text, _raw = tokens[index]
        if ind != indent or not is_list_item(text):
            break
        after_dash = text[1:]
        content = after_dash.lstrip(" ")
        spaces = len(after_dash) - len(content)
        item_indent = ind + 1 + spaces
        rest = content.strip()
        if rest == "":
            if index + 1 < len(tokens) and tokens[index + 1][0] > indent:
                value, index = parse_block(tokens, index + 1, tokens[index + 1][0])
            else:
                value, index = None, index + 1
            items.append(value)
            continue
        key, sep, value_rest = rest.partition(":")
        if sep and re.match(r"^[A-Za-z0-9_.\-]+$", key.strip()):
            mapping = {}
            value, index = parse_value(tokens, index, item_indent, value_rest)
            mapping[unquote(key.strip())] = value
            mapping, index = parse_map_entries(tokens, index, item_indent, mapping)
            items.append(mapping)
        else:
            items.append(parse_scalar(rest))
            index += 1
    return items, index


def parse_block(tokens, index, indent):
    if index >= len(tokens):
        return None, index
    if is_list_item(tokens[index][1]):
        return parse_list(tokens, index, indent)
    return parse_map_entries(tokens, index, indent, {})


def parse_yaml(text):
    tokens = tokenize(text)
    value, index = parse_block(tokens, 0, 0)
    if index != len(tokens):
        raise YamlError(f"unparsed input starting at: {tokens[index][1]!r}")
    return value


# ── assertions ───────────────────────────────────────────────────────────────

root = sys.argv[1]
workflows = os.path.join(root, ".github", "workflows")
pr_path = os.path.join(workflows, "pr.yaml")
deploy_path = os.path.join(workflows, "deploy.yaml")
comment_path = os.path.join(workflows, "pr-comment.yaml")
lock_path = os.path.join(workflows, "actions.lock")


def read(path, number, label):
    if not os.path.isfile(path):
        fail(number, f"{label} does not exist at {path}")
    with open(path, encoding="utf-8") as handle:
        return handle.read()


def parse(path, text, number, label):
    try:
        return parse_yaml(text)
    except (YamlError, IndexError) as error:
        fail(number, f"{label} is not parseable by the test parser: {error}")


# 1. pr.yaml exists and is triggered by pull_request only.
pr_text = read(pr_path, 1, "pr.yaml")
pr = parse(pr_path, pr_text, 1, "pr.yaml")
on = pr.get("on")
if isinstance(on, dict):
    triggers = list(on.keys())
elif isinstance(on, str):
    triggers = [on]
elif isinstance(on, list):
    triggers = on
else:
    triggers = []
if triggers != ["pull_request"]:
    fail(1, f"pr.yaml triggers are {triggers!r}, expected only ['pull_request']")
ok(1, "pr.yaml exists and is triggered by pull_request only")

# 2. No pull-requests: write anywhere in pr.yaml.
if re.search(r"pull-requests\s*:\s*write", pr_text):
    fail(2, "pr.yaml contains 'pull-requests: write'")
ok(2, "pr.yaml contains no pull-requests: write")

# 3. No secrets reference anywhere in pr.yaml.
if re.search(r"\bsecrets\.", pr_text):
    match = re.search(r"\bsecrets\.\S*", pr_text)
    fail(3, f"pr.yaml references a secret: {match.group(0)!r}")
ok(3, "pr.yaml contains no secrets.* reference")

# 4. Workflow-level and every job-level permissions are exactly contents: read.
workflow_permissions = pr.get("permissions")
if workflow_permissions != {"contents": "read"}:
    fail(4, f"workflow permissions are {workflow_permissions!r}, expected only contents: read")
jobs = pr.get("jobs")
if not isinstance(jobs, dict) or not jobs:
    fail(4, "pr.yaml has no jobs mapping")
for job_name, job in jobs.items():
    if not isinstance(job, dict):
        fail(4, f"job {job_name!r} is not a mapping")
    job_permissions = job.get("permissions")
    if job_permissions != {"contents": "read"}:
        fail(4, f"job {job_name!r} permissions are {job_permissions!r}, expected only contents: read")
ok(4, "the workflow and every job declare exactly contents: read")

# 5. The PR workflow no longer posts a comment.
for needle, label in (
    ("Post PR comment", "the 'Post PR comment' step"),
    ("GH_TOKEN", "a GH_TOKEN reference"),
    ("gh pr comment", "a 'gh pr comment' command"),
):
    if needle in pr_text:
        fail(5, f"pr.yaml still contains {label}")
if re.search(r"gh\s+api[^\n]*issues/[^\n]*/comments", pr_text):
    fail(5, "pr.yaml still calls gh api .../issues/.../comments")
ok(5, "pr.yaml no longer posts a PR comment")

# 6. closure-diff uploads the comment as an artifact.
closure = jobs.get("closure-diff")
if not isinstance(closure, dict):
    fail(6, "pr.yaml has no closure-diff job")
steps = closure.get("steps")
if not isinstance(steps, list):
    fail(6, "closure-diff has no steps list")
upload_found = False
for step in steps:
    if not isinstance(step, dict):
        continue
    uses = step.get("uses") or ""
    if not re.fullmatch(r"actions/upload-artifact@v\S+", uses):
        continue
    with_ = step.get("with") or {}
    if (
        with_.get("name") == "nixos-diff-comment"
        and with_.get("path") == "${{ steps.diff.outputs.comment_file }}"
    ):
        upload_found = True
if not upload_found:
    fail(
        6,
        "closure-diff does not upload actions/upload-artifact with "
        "name: nixos-diff-comment and path: ${{ steps.diff.outputs.comment_file }}",
    )
ok(6, "closure-diff uploads the comment as the nixos-diff-comment artifact")

# 7. pr-comment.yaml exists with the workflow_run trigger.
comment_text = read(comment_path, 7, "pr-comment.yaml")
comment = parse(comment_path, comment_text, 7, "pr-comment.yaml")
comment_on = comment.get("on")
if not isinstance(comment_on, dict):
    fail(7, "pr-comment.yaml has no 'on:' mapping")
if "pull_request" in comment_on:
    fail(7, "pr-comment.yaml must not have a pull_request trigger")
workflow_run = comment_on.get("workflow_run")
if not isinstance(workflow_run, dict):
    fail(7, "pr-comment.yaml has no workflow_run trigger")
workflows = workflow_run.get("workflows")
if isinstance(workflows, str):
    workflows = [workflows]
if workflows != ["PR Build & Diff"]:
    fail(7, f"workflow_run.workflows is {workflows!r}, expected ['PR Build & Diff']")
types = workflow_run.get("types")
if isinstance(types, str):
    types = [types]
if types != ["completed"]:
    fail(7, f"workflow_run.types is {types!r}, expected ['completed']")
ok(7, "pr-comment.yaml is workflow_run-triggered by 'PR Build & Diff' on completion")

# 8. Write permission lives only in pr-comment.yaml, which downloads the artifact.
comment_permissions = comment.get("permissions")
expected_comment_permissions = {"contents": "read", "pull-requests": "write"}
if comment_permissions != expected_comment_permissions:
    fail(
        8,
        f"pr-comment.yaml permissions are {comment_permissions!r}, "
        f"expected {expected_comment_permissions!r}",
    )
comment_jobs = comment.get("jobs")
if not isinstance(comment_jobs, dict):
    fail(8, "pr-comment.yaml has no jobs mapping")
download_found = False
for job in comment_jobs.values():
    if not isinstance(job, dict):
        continue
    for step in job.get("steps") or []:
        if not isinstance(step, dict):
            continue
        uses = step.get("uses") or ""
        if not re.fullmatch(r"actions/download-artifact@v\S+", uses):
            continue
        with_ = step.get("with") or {}
        if (
            with_.get("name") == "nixos-diff-comment"
            and with_.get("run-id") == "${{ github.event.workflow_run.id }}"
        ):
            download_found = True
if not download_found:
    fail(
        8,
        "pr-comment.yaml does not download actions/download-artifact with "
        "name: nixos-diff-comment and run-id: ${{ github.event.workflow_run.id }}",
    )
ok(8, "pr-comment.yaml holds pull-requests: write and downloads nixos-diff-comment")

# 9. The checkout is base-only and keeps credentials out of the worktree.
for needle in (
    "github.event.workflow_run.head_sha",
    "github.event.workflow_run.head_branch",
    "github.event.pull_request.head",
):
    if needle in comment_text:
        fail(9, f"pr-comment.yaml references {needle}")
checkout_found = False
for job in comment_jobs.values():
    if not isinstance(job, dict):
        continue
    for step in job.get("steps") or []:
        if not isinstance(step, dict):
            continue
        uses = step.get("uses") or ""
        if not re.fullmatch(r"actions/checkout@v\S+", uses):
            continue
        checkout_found = True
        with_ = step.get("with") or {}
        if "ref" in with_:
            fail(9, "pr-comment.yaml checkout declares a ref")
        persist = with_.get("persist-credentials")
        if str(persist).lower() != "false":
            fail(9, f"pr-comment.yaml checkout persist-credentials is {persist!r}, expected false")
if not checkout_found:
    fail(9, "pr-comment.yaml has no actions/checkout step")
ok(9, "pr-comment.yaml checks out without a ref and sets persist-credentials: false")

# 10. Every uses: is covered by the lockfile: a readable tag in the workflow,
# and a commit plus owner_id/repo_id in actions.lock. Inline SHA pinning is
# gone; the lockfile is the pin (AGENTS.md, "CI Workflow Dependencies").
lock_text = read(lock_path, 10, "actions.lock")
lock = parse(lock_path, lock_text, 10, "actions.lock")
lock_workflows = lock.get("workflows") if isinstance(lock, dict) else None
lock_deps = lock.get("dependencies") if isinstance(lock, dict) else None
if not isinstance(lock_workflows, dict) or not isinstance(lock_deps, dict):
    fail(10, "actions.lock has no workflows/dependencies mappings")


def check_pins(text, label, workflow):
    locked = lock_workflows.get(workflow)
    if not isinstance(locked, list):
        fail(10, f"{label} is not onboarded in actions.lock")
    for lineno, line in enumerate(text.splitlines(), 1):
        match = re.match(r"^\s*(?:-\s+)?uses:\s*(\S+)(.*)$", line)
        if not match:
            continue
        ref = match.group(1).strip("'\"")
        trailing = match.group(2)
        if ref.startswith("./"):
            continue
        repo, separator, version = ref.rpartition("@")
        if not separator or not repo or not version:
            fail(10, f"{label}:{lineno}: uses {ref!r} has no @ref")
        # A SHA in the workflow is pinned inline and gains nothing over the
        # lockfile entry; it also hides which version is meant.
        if re.fullmatch(r"[0-9a-f]{40}", version):
            fail(
                10,
                f"{label}:{lineno}: uses {ref!r} is pinned inline to a SHA; use the tag "
                "and let actions.lock pin it",
            )
        if re.match(r"^\s*#", trailing):
            fail(
                10,
                f"{label}:{lineno}: uses {ref!r} carries a version comment; the lockfile "
                "records the version",
            )
        if ref not in locked:
            fail(10, f"{label}:{lineno}: uses {ref!r} is not listed for this workflow in actions.lock")
        dependency = lock_deps.get(ref)
        if not isinstance(dependency, dict):
            fail(10, f"{label}:{lineno}: actions.lock has no dependency entry for {ref!r}")
        if not re.fullmatch(r"sha[0-9]*-[0-9a-f]{40}", str(dependency.get("commit") or "")):
            fail(10, f"{label}:{lineno}: actions.lock entry for {ref!r} has no commit")
        for field in ("owner_id", "repo_id"):
            if not re.fullmatch(r"[0-9]+", str(dependency.get(field) or "")):
                fail(10, f"{label}:{lineno}: actions.lock entry for {ref!r} has no {field}")


check_pins(pr_text, "pr.yaml", ".github/workflows/pr.yaml")
check_pins(comment_text, "pr-comment.yaml", ".github/workflows/pr-comment.yaml")
ok(10, "every uses: is a tag covered by a committed actions.lock entry")


def job_step_runs(job, needle):
    if not isinstance(job, dict):
        return False
    for step in job.get("steps") or []:
        if not isinstance(step, dict):
            continue
        if needle in str(step.get("run") or ""):
            return True
    return False


# 11. The changes job publishes code plus the planner's per-host matrix outputs.
changes = jobs.get("changes")
if not isinstance(changes, dict):
    fail(11, "pr.yaml has no changes job")
change_outputs = changes.get("outputs")
if not isinstance(change_outputs, dict):
    fail(11, "the changes job declares no outputs")
if change_outputs.get("code") != "${{ steps.filter.outputs.code }}":
    fail(11, f"changes.outputs.code is {change_outputs.get('code')!r}")
for key in (
    "matrix",
    "x86_matrix",
    "arm_matrix",
    "has_hosts",
    "has_x86",
    "has_arm",
    "server_hosts",
    "has_server_hosts",
):
    want = "${{ steps.plan.outputs." + key + " }}"
    if change_outputs.get(key) != want:
        fail(
            11,
            f"changes.outputs.{key} is {change_outputs.get(key)!r}, expected {want!r}",
        )
if change_outputs.get("arm_groups") != "${{ steps.groups.outputs.arm_groups }}":
    fail(11, f"changes.outputs.arm_groups is {change_outputs.get('arm_groups')!r}")
if not job_step_runs(changes, "scripts/ci-changed-groups.sh"):
    fail(11, "the changes job does not run scripts/ci-changed-groups.sh")
if not job_step_runs(changes, "scripts/ci-affected-hosts.sh"):
    fail(11, "the changes job does not run scripts/ci-affected-hosts.sh")
if not job_step_runs(changes, "scripts/ci-build-matrix.sh"):
    fail(11, "the changes job does not run scripts/ci-build-matrix.sh")
ok(11, "the changes job publishes code and the planner's matrix outputs")

# 12. build-x86 gates on has_x86 and consumes the per-host x86 matrix.
build_x86 = jobs.get("build-x86")
x86_if = str((build_x86 or {}).get("if") or "") if isinstance(build_x86, dict) else ""
if "needs.changes.outputs.has_x86" not in x86_if:
    fail(12, f"build-x86 if is {x86_if!r}, expected it to reference needs.changes.outputs.has_x86")
x86_strategy = (build_x86 or {}).get("strategy") if isinstance(build_x86, dict) else None
x86_matrix = (x86_strategy or {}).get("matrix") if isinstance(x86_strategy, dict) else None
x86_include = x86_matrix.get("include") if isinstance(x86_matrix, dict) else None
if x86_include != "${{ fromJSON(needs.changes.outputs.x86_matrix) }}":
    fail(12, f"build-x86 matrix include is {x86_include!r}, expected fromJSON(x86_matrix)")
ok(12, "build-x86 gates on has_x86 and consumes the per-host x86 matrix")

# 13. build-arm gates on has_arm and consumes the selected ARM matrix.
build_arm = jobs.get("build-arm")
arm_if = str((build_arm or {}).get("if") or "") if isinstance(build_arm, dict) else ""
if "needs.changes.outputs.has_arm" not in arm_if:
    fail(13, f"build-arm if is {arm_if!r}, expected it to reference needs.changes.outputs.has_arm")
arm_strategy = (build_arm or {}).get("strategy") if isinstance(build_arm, dict) else None
arm_matrix = (arm_strategy or {}).get("matrix") if isinstance(arm_strategy, dict) else None
arm_include = arm_matrix.get("include") if isinstance(arm_matrix, dict) else None
if arm_include != "${{ fromJSON(needs.changes.outputs.arm_groups) }}":
    fail(13, f"build-arm matrix include is {arm_include!r}, expected fromJSON(arm_groups)")
ok(13, "build-arm gates on has_arm and consumes the grouped ARM matrix")

# 14. pin-guard runs the classifier suite alongside the other text-only checks.
if not job_step_runs(jobs.get("pin-guard"), "scripts/tests/test-ci-changed-groups.sh"):
    fail(14, "pin-guard does not run scripts/tests/test-ci-changed-groups.sh")
ok(14, "pin-guard runs scripts/tests/test-ci-changed-groups.sh")

# 15. pin-guard runs the offline flake-input guard and no longer calls the
#     live-upstream repin script.
pin_job = jobs.get("pin-guard")
if not job_step_runs(pin_job, "scripts/tests/test-flake-inputs.sh"):
    fail(15, "pin-guard does not run scripts/tests/test-flake-inputs.sh")
if isinstance(pin_job, dict):
    for step in pin_job.get("steps") or []:
        if not isinstance(step, dict):
            continue
        if "repin-nixpkgs-from-rpi.sh" in str(step.get("run") or ""):
            fail(15, "pin-guard still runs the live-upstream repin check")
ok(15, "pin-guard runs the offline flake-input guard")

# 16. Every job in the PR and Deploy workflows that runs a repository script
# checks it out first. The gate job calls scripts/ci-gate.sh and Deploy's plan
# job calls scripts/ci-deploy-matrix.sh; without a checkout the scripts are
# absent and the job fails before doing anything.
deploy_text = read(deploy_path, 16, "deploy.yaml")
deploy = parse(deploy_path, deploy_text, 16, "deploy.yaml")
deploy_jobs = deploy.get("jobs") if isinstance(deploy, dict) else None
if not isinstance(deploy_jobs, dict):
    fail(16, "deploy.yaml has no jobs mapping")
for label, jobs_map in (("pr.yaml", jobs), ("deploy.yaml", deploy_jobs)):
    for job_name, job in jobs_map.items():
        if not isinstance(job, dict):
            continue
        checked_out = False
        for step in job.get("steps") or []:
            if not isinstance(step, dict):
                continue
            uses = str(step.get("uses") or "")
            if re.fullmatch(r"actions/checkout@v\S+", uses):
                checked_out = True
            run = str(step.get("run") or "")
            if re.search(r"(?:^|\s)(?:\./)?scripts/", run) and not checked_out:
                fail(16, f"{label} job {job_name!r} runs a repository script before actions/checkout")
ok(16, "every PR and Deploy job that runs a repository script checks it out first")

# 17. The changes job must not shallow-fetch the base branch. `--depth=1` can
# leave the PR merge commit with no merge base against origin/main, turning the
# classifier's `git diff base...HEAD` into "fatal: no merge base".
detect_runs = []
for step in changes.get("steps") or []:
    if not isinstance(step, dict):
        continue
    run = str(step.get("run") or "")
    if "scripts/ci-changed-groups.sh" in run:
        detect_runs.append(run)
if not detect_runs:
    fail(17, "the changes job has no step that runs scripts/ci-changed-groups.sh")
if any(re.search(r"--depth(?:=|\s)", run) for run in detect_runs):
    fail(17, "the changes job shallow-fetches the base branch; drop --depth so the merge base survives")
ok(17, "the changes job fetches the base branch without shallow depth")

# 17. Deploy plan checks out the repository before running scripts/ci-deploy-matrix.sh.
deploy_path = os.path.join(root, ".github", "workflows", "deploy.yaml")
deploy_text = read(deploy_path, 17, "deploy.yaml")
deploy = parse(deploy_path, deploy_text, 17, "deploy.yaml")
deploy_jobs = deploy.get("jobs") if isinstance(deploy, dict) else None
deploy_plan = deploy_jobs.get("plan") if isinstance(deploy_jobs, dict) else None
if not isinstance(deploy_plan, dict):
    fail(17, "deploy.yaml has no plan job")
plan_checkout = False
plan_ran_script = False
for step in deploy_plan.get("steps") or []:
    if not isinstance(step, dict):
        continue
    uses = str(step.get("uses") or "")
    if re.fullmatch(r"actions/checkout@v\S+", uses):
        plan_checkout = True
    if "scripts/ci-deploy-matrix.sh" in str(step.get("run") or ""):
        plan_ran_script = True
        if not plan_checkout:
            fail(17, "deploy.yaml plan runs scripts/ci-deploy-matrix.sh before actions/checkout")
if not plan_ran_script:
    fail(17, "deploy.yaml plan does not run scripts/ci-deploy-matrix.sh")
if not plan_checkout:
    fail(17, "deploy.yaml plan has no actions/checkout step")
ok(17, "deploy.yaml plan checks out the repository before running the deploy matrix script")

# 18. The planning job materializes the base worktree and prefilters changed paths.
if not job_step_runs(changes, "git worktree add"):
    fail(18, "the changes job does not create a base worktree for derivation comparison")
if not job_step_runs(changes, "scripts/ci-path-candidates.sh"):
    fail(18, "the changes job does not run scripts/ci-path-candidates.sh")
ok(18, "the changes job creates the base worktree and prefilters candidate hosts")

# 19. No hard-coded host arrays remain in the PR matrices.
if re.search(r"(?m)^\s*host:\s*\[", pr_text):
    fail(19, "pr.yaml still has a hard-coded host matrix array")
ok(19, "pr.yaml has no hard-coded host matrix arrays")

# 20. closure-diff only runs for affected auto-deploy server hosts and uses that list.
closure_if = str((closure or {}).get("if") or "") if isinstance(closure, dict) else ""
if "needs.changes.outputs.has_server_hosts == 'true'" not in closure_if:
    fail(20, f"closure-diff if is {closure_if!r}, expected has_server_hosts gate")
diff_step = None
for step in closure.get("steps") or []:
    if isinstance(step, dict) and step.get("id") == "diff":
        diff_step = step
        break
if not isinstance(diff_step, dict):
    fail(20, "closure-diff has no diff step")
diff_env = diff_step.get("env") or {}
if str(diff_env.get("SERVER_HOSTS") or "") != "${{ needs.changes.outputs.server_hosts }}":
    fail(20, f"closure-diff SERVER_HOSTS env is {diff_env.get('SERVER_HOSTS')!r}")
diff_run = str(diff_step.get("run") or "")
if 'HOSTS="${SERVER_HOSTS:' not in diff_run:
    fail(20, "closure-diff diff step does not loop over SERVER_HOSTS")
if 'HOSTS="homelab bee-gpu-server protecli-vault"' in diff_run:
    fail(20, "closure-diff still hard-codes the server host list")
ok(20, "closure-diff gates on has_server_hosts and loops only affected server hosts")

# 21. build-arm builds a group's hosts in one shared job/store via one nix build.
arm_step = None
for step in (build_arm or {}).get("steps") or []:
    if isinstance(step, dict) and "nix build" in str(step.get("run") or ""):
        arm_step = step
        break
if not isinstance(arm_step, dict):
    fail(21, "build-arm has no shared nix build step")
arm_env = arm_step.get("env") or {}
if "matrix.hosts" not in str(arm_env.get("HOSTS") or ""):
    fail(21, f"build-arm HOSTS env is {arm_env.get('HOSTS')!r}, expected join(matrix.hosts, ...)")
if "attrs+=(" not in str(arm_step.get("run") or ""):
    fail(21, "build-arm does not collect all group hosts into one nix build invocation")
ok(21, "build-arm builds all hosts in a group in one shared nix build invocation")

print(f"\nall {TOTAL} pr-workflow assertions passed")
PY
