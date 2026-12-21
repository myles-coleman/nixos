#!/usr/bin/env bash
# ci-cache-plan.sh — build the cache workflow's grouped build plan.
#
# EVENT=workflow_dispatch uses scripts/ci-cache-matrix.sh for all/explicit host
# lists. EVENT=push compares HEAD with the previous main commit (BASE_SHA, with
# HEAD^ fallback) via scripts/ci-affected-hosts.sh; if the base is unavailable
# it asks the planner to over-build every host. Both paths group the resulting
# matrix with scripts/ci-build-matrix.sh and print GITHUB_OUTPUT-style lines
# (groups, arm_groups, x86_groups, has_groups, ...).
#
# Usage:
#   EVENT=workflow_dispatch INPUT_HOSTS="node2 homelab" scripts/ci-cache-plan.sh
#   EVENT=push BASE_SHA=<sha> scripts/ci-cache-plan.sh
#   scripts/ci-cache-plan.sh --help
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/ci-host-facts.sh
. "$HERE/ci-host-facts.sh"

usage() {
  awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' \
    "${BASH_SOURCE[0]}"
}

case "${1:-}" in
  -h | --help) usage; exit 0 ;;
esac

EVENT="${EVENT:-}"
INPUT_HOSTS="${INPUT_HOSTS:-}"
BASE_SHA="${BASE_SHA:-}"
HEAD_DIR="${CI_HEAD_DIR:-.}"

plan_and_group() {
  local plan="$1"
  printf '%s\n' "$plan"
  local matrix
  matrix="$(printf '%s\n' "$plan" | sed -n 's/^matrix=//p')"
  printf '%s' "$matrix" | "$HERE/ci-build-matrix.sh"
}

case "$EVENT" in
  workflow_dispatch)
    plan="$(EVENT=workflow_dispatch INPUT_HOSTS="$INPUT_HOSTS" "$HERE/ci-cache-matrix.sh")"
    plan_and_group "$plan"
    exit 0
    ;;
  push)
    TMP_DIR="$(mktemp -d)"
    trap 'rm -rf "$TMP_DIR"' EXIT
    candidates="$TMP_DIR/candidates"
    base_dir="$TMP_DIR/base"
    : > "$candidates"
    have_base=false
    base="$BASE_SHA"
    if [ -z "$base" ] || [ "$base" = "0000000000000000000000000000000000000000" ] || ! git cat-file -e "${base}^{commit}" 2>/dev/null; then
      base=""
      if git rev-parse --verify HEAD^ >/dev/null 2>&1; then
        base="$(git rev-parse HEAD^)"
      fi
    fi
    if [ -n "$base" ] && git cat-file -e "${base}^{commit}" 2>/dev/null; then
      if git worktree add --detach "$base_dir" "$base" >/dev/null 2>&1; then
        have_base=true
        changed="$(git diff --name-only "$base"...HEAD)"
        printf '%s\n' "$changed" | "$HERE/ci-path-candidates.sh" > "$candidates"
      fi
    fi
    if [ "$have_base" = false ]; then
      printf '%s\n' "::warning::previous main unavailable; warming all candidate hosts" >&2
      for host in $(ci_all_hosts); do
        printf '%s\n' "$host"
      done > "$candidates"
    fi
    run_head="$HEAD_DIR"
    if [ ! -d "$base_dir" ]; then
      base_dir="$TMP_DIR/missing-base"
    fi
    plan="$("$HERE/ci-affected-hosts.sh" --base "$base_dir" --head "$run_head" --candidates-file "$candidates")"
    plan_and_group "$plan"
    ;;
  *)
    echo "ci-cache-plan: EVENT must be push or workflow_dispatch" >&2
    exit 2
    ;;
esac
