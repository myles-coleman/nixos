#!/usr/bin/env bash
#
# Tests for .github/workflows/cache.yaml and the Deploy plan checkout.
#
# The cache workflow is the only new trusted writer. These assertions pin its
# trigger, permissions, secret scope, concurrency separation, Cachix push mode,
# matrix wiring and action-lock coverage without running a workflow or Nix.
#
# Usage: scripts/tests/test-ci-cache-workflow.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"

python3 - "$ROOT" <<'PY'
import glob
import os
import re
import sys

TOTAL = 10
root = sys.argv[1]
workflows = os.path.join(root, ".github", "workflows")
cache_path = os.path.join(workflows, "cache.yaml")
pr_path = os.path.join(workflows, "pr.yaml")
deploy_path = os.path.join(workflows, "deploy.yaml")
lock_path = os.path.join(workflows, "actions.lock")


class CheckError(Exception):
    pass


def fail(number, message):
    print(f"FAIL {number}/{TOTAL} - {message}", file=sys.stderr, flush=True)
    sys.exit(1)


def ok(number, message):
    print(f"PASS {number}/{TOTAL} - {message}", flush=True)


def read(path, number, label):
    if not os.path.isfile(path):
        fail(number, f"{label} does not exist at {path}")
    with open(path, encoding="utf-8") as handle:
        return handle.read()


def section(text, key, indent=0):
    lines = text.splitlines()
    pattern = re.compile(r"^ {" + str(indent) + r"}" + re.escape(key) + r":\s*$")
    for index, line in enumerate(lines):
        if pattern.match(line):
            block = []
            for later in lines[index + 1 :]:
                if later.strip() == "":
                    block.append(later)
                    continue
                current = len(later) - len(later.lstrip())
                if current <= indent:
                    break
                block.append(later)
            return "\n".join(block)
    return None


# 1. cache.yaml exists and has only the trusted push-main + workflow_dispatch triggers.
cache_text = read(cache_path, 1, "cache.yaml")
on_block = section(cache_text, "on")
if on_block is None:
    fail(1, "cache.yaml has no top-level on: mapping")
if re.search(r"(?m)^\s+pull_request(?:_target)?\s*:", on_block):
    fail(1, "cache.yaml has a pull_request trigger")
if not re.search(r"(?m)^\s+push:\s*$", on_block):
    fail(1, "cache.yaml has no push trigger")
if not re.search(r"(?m)^\s+workflow_dispatch:\s*$", on_block):
    fail(1, "cache.yaml has no workflow_dispatch trigger")
if not re.search(r"(?m)^\s+branches:\s*\[\s*main\s*\]\s*$", on_block):
    fail(1, "cache.yaml push trigger is not restricted to main")
ok(1, "cache.yaml exists and triggers only on push: main and workflow_dispatch")

# 2. Permissions are read-only and the trusted build job uses the production
#    environment where CACHIX_AUTH_TOKEN is scoped (main-only branch policy).
permissions = section(cache_text, "permissions")
if permissions is None:
    fail(2, "cache.yaml has no top-level permissions mapping")
entries = [line.strip() for line in permissions.splitlines() if line.strip() and not line.strip().startswith("#")]
if entries != ["contents: read"]:
    fail(2, f"cache.yaml permissions are {entries!r}, expected only contents: read")
env_lines = [line.strip() for line in cache_text.splitlines() if re.match(r"^\s*environment\s*:", line)]
if env_lines != ["environment: production"]:
    fail(2, f"cache.yaml environment declarations are {env_lines!r}, expected only production on build")
ok(2, "cache.yaml has contents: read and scopes production only to the trusted build job")

# 3. Concurrency is its own cache group and does not cancel in-flight warming.
concurrency = section(cache_text, "concurrency")
if concurrency is None:
    fail(3, "cache.yaml has no concurrency mapping")
if not re.search(r"(?m)^\s+group:\s*cache-main\s*$", concurrency):
    fail(3, "cache.yaml concurrency group is not cache-main")
if "deploy-production" in concurrency:
    fail(3, "cache.yaml shares the deploy concurrency group")
if not re.search(r"(?m)^\s+cancel-in-progress:\s*false\s*$", concurrency):
    fail(3, "cache.yaml concurrency must not cancel warmed runs")
ok(3, "cache.yaml has a separate cache-main group with cancel-in-progress: false")

# 4. Cachix pulls and pushes nixos-monorepo with the write token, without the daemon cleanup bug.
for needle, label in (
    ("name: nixos-monorepo", "nixos-monorepo cache name"),
    ("authToken: ${{ secrets.CACHIX_AUTH_TOKEN }}", "Cachix auth token"),
    ("useDaemon: false", "synchronous push mode"),
    ("cachix/cachix-action@v17", "Cachix action"),
):
    if needle not in cache_text:
        fail(4, f"cache.yaml is missing {label} ({needle!r})")
ok(4, "cache.yaml configures nixos-monorepo with CACHIX_AUTH_TOKEN and useDaemon: false")

# 5. The grouped plan comes from the tested shared planner and gates builds on has_groups.
for needle, label in (
    ("scripts/ci-cache-plan.sh", "cache plan script"),
    ("groups: ${{ steps.gen.outputs.groups }}", "groups output"),
    ("has_groups: ${{ steps.gen.outputs.has_groups }}", "has_groups output"),
    ("fromJSON(needs.matrix.outputs.groups)", "fromJSON group consumption"),
    ("needs.matrix.outputs.has_groups == 'true'", "has_groups build gate"),
):
    if needle not in cache_text:
        fail(5, f"cache.yaml is missing {label} ({needle!r})")
plan_text = read(os.path.join(root, "scripts", "ci-cache-plan.sh"), 5, "scripts/ci-cache-plan.sh")
for needle in ("ci-affected-hosts.sh", "ci-build-matrix.sh"):
    if needle not in plan_text:
        fail(5, f"scripts/ci-cache-plan.sh does not use {needle}")
if not re.search(r"actions/checkout@v\S+", section(cache_text, "jobs") or ""):
    fail(5, "cache.yaml jobs do not check out the repository")
ok(5, "cache.yaml runs the shared planner/grouping and gates builds on has_groups")

# 6. No workflow uses pull_request_target, and only deploy/cache reference the Cachix token.
all_workflow_paths = sorted(glob.glob(os.path.join(workflows, "*.y*ml")))
token_holders = []
for path in all_workflow_paths:
    text = open(path, encoding="utf-8").read()
    if "pull_request_target" in text:
        fail(6, f"{os.path.basename(path)} references pull_request_target")
    if "CACHIX_AUTH_TOKEN" in text:
        token_holders.append(os.path.basename(path))
if sorted(token_holders) != ["cache.yaml", "deploy.yaml"]:
    fail(6, f"CACHIX_AUTH_TOKEN appears in {token_holders!r}, expected only cache.yaml and deploy.yaml")
if "CACHIX_AUTH_TOKEN" in read(pr_path, 6, "pr.yaml"):
    fail(6, "pr.yaml references CACHIX_AUTH_TOKEN")
ok(6, "no workflow uses pull_request_target and CACHIX_AUTH_TOKEN is limited to deploy.yaml and cache.yaml")

# 7. Every uses: in cache.yaml is a readable tag listed for cache.yaml in actions.lock.
lock_text = read(lock_path, 7, "actions.lock")
lock_lines = lock_text.splitlines()
cache_key = "'.github/workflows/cache.yaml':"
start = None
for index, line in enumerate(lock_lines):
    if line.strip() == cache_key:
        start = index
        break
if start is None:
    fail(7, "actions.lock has no workflow entry for .github/workflows/cache.yaml (run gh actions-lock)")
locked = []
for line in lock_lines[start + 1 :]:
    if re.match(r"^\S", line):
        break
    match = re.match(r"^\s+-\s+'([^']+)'\s*$", line)
    if match:
        locked.append(match.group(1))
refs = []
for lineno, line in enumerate(cache_text.splitlines(), 1):
    match = re.match(r"^\s*(?:-\s+)?uses:\s*(\S+)(.*)$", line)
    if not match:
        continue
    ref = match.group(1).strip("'\"")
    if ref.startswith("./"):
        continue
    repo, separator, version = ref.rpartition("@")
    if not separator or not repo or not version:
        fail(7, f"cache.yaml:{lineno}: uses {ref!r} has no @ref")
    if re.fullmatch(r"[0-9a-f]{40}", version):
        fail(7, f"cache.yaml:{lineno}: uses {ref!r} is pinned inline to a SHA")
    if re.match(r"^\s*#", match.group(2)):
        fail(7, f"cache.yaml:{lineno}: uses {ref!r} carries a version comment")
    if ref not in locked:
        fail(7, f"cache.yaml:{lineno}: uses {ref!r} is not listed for cache.yaml in actions.lock")
    if not re.search(r"(?m)^\s+'" + re.escape(ref) + r"':\s*$", lock_text):
        fail(7, f"actions.lock has no dependency entry for {ref!r}")
    refs.append(ref)
if not refs:
    fail(7, "cache.yaml has no uses: references")
ok(7, "every cache.yaml uses: is a tag covered by actions.lock")

# 8. Deploy plan checks out the repository before running the matrix script.
deploy_text = read(deploy_path, 8, "deploy.yaml")
deploy_lines = deploy_text.splitlines()
plan_start = None
for index, line in enumerate(deploy_lines):
    if re.match(r"^  plan:\s*$", line):
        plan_start = index
        break
if plan_start is None:
    fail(8, "deploy.yaml has no plan job")
plan_lines = []
for line in deploy_lines[plan_start + 1 :]:
    if re.match(r"^  [A-Za-z0-9_-]+:\s*$", line):
        break
    plan_lines.append(line)
checkout_idx = None
script_idx = None
for index, line in enumerate(plan_lines):
    if re.search(r"uses:\s*actions/checkout@v\S+", line):
        checkout_idx = index
    if "scripts/ci-deploy-matrix.sh" in line:
        script_idx = index
if script_idx is None:
    fail(8, "deploy.yaml plan does not run scripts/ci-deploy-matrix.sh")
if checkout_idx is None:
    fail(8, "deploy.yaml plan does not check out the repository")
if checkout_idx > script_idx:
    fail(8, "deploy.yaml plan checks out after running scripts/ci-deploy-matrix.sh")
ok(8, "deploy.yaml plan checks out before running scripts/ci-deploy-matrix.sh")

# 9. pin-guard runs the new cache suites.
pr_text = read(pr_path, 9, "pr.yaml")
for test in (
    "scripts/tests/test-ci-cache-workflow.sh",
    "scripts/tests/test-ci-cache-matrix.sh",
):
    if test not in pr_text:
        fail(9, f"pin-guard does not run {test}")
ok(9, "pin-guard runs the new cache workflow and matrix suites")

# 10. The build job fails loudly when the token expression resolves empty.
for needle, label in (
    ("Verify cache token", "token preflight step"),
    ("CACHIX_AUTH_TOKEN: ${{ secrets.CACHIX_AUTH_TOKEN }}", "token env"),
    ('if [ -z "${CACHIX_AUTH_TOKEN}" ]; then', "empty-token check"),
    ("the cache build would be pull-only", "pull-only error message"),
):
    if needle not in cache_text:
        fail(10, f"cache.yaml is missing {label} ({needle!r})")
ok(10, "cache.yaml has a preflight that fails when CACHIX_AUTH_TOKEN is empty")

print(f"\nall {TOTAL} cache-workflow assertions passed")
PY
