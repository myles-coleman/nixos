#!/usr/bin/env bash
# ci-path-candidates.sh — narrow changed paths to candidate hosts.
#
# Reads repository-relative changed paths on stdin (one per line) and writes
# candidate host names one per line on stdout, using the shared host facts.
# This is only a prefilter: the derivation comparison in ci-affected-hosts.sh
# decides which candidates actually changed.
#
# Safe classes:
#   - prose (*.md, docs/*), CI plumbing (scripts/*, .github/*), and images/*
#     produce no host candidates (images are built by build-images.yaml);
#   - known host/aspect paths use the existing x86/arm classifier;
#   - unknown paths and flake.lock/flake.nix fall through to all hosts because
#     ci-changed-groups.sh treats them as shared.
#
# Usage:
#   git diff --name-only base...HEAD | scripts/ci-path-candidates.sh
#   scripts/ci-path-candidates.sh --help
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

filtered="$(mktemp)"
trap 'rm -f "$filtered"' EXIT

while IFS= read -r path || [ -n "$path" ]; do
  [ -n "$path" ] || continue
  case "$path" in
    *.md | docs/* | scripts/* | .github/* | images/*) continue ;;
  esac
  printf '%s\n' "$path" >> "$filtered"
done

if [ ! -s "$filtered" ]; then
  exit 0
fi

groups="$("$HERE/ci-changed-groups.sh" < "$filtered")"
x86="$(printf '%s\n' "$groups" | sed -n 's/^x86=//p')"
arm="$(printf '%s\n' "$groups" | sed -n 's/^arm=//p')"

if [ "$x86" = "true" ]; then
  ci_x86_hosts | tr ' ' '\n'
fi
if [ "$arm" = "true" ]; then
  ci_arm_hosts | tr ' ' '\n'
fi
