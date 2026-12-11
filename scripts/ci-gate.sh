#!/usr/bin/env bash
# ci-gate.sh — require every upstream job to have passed or been skipped.
#
# The `gate` job in pr.yaml takes one argument per dependency result, in the
# order the job lists its needs. A missing (empty) result is a failure, not a
# skip: it means the expression did not resolve, which is exactly the drift this
# gate exists to catch.
#
# Usage:
#   scripts/ci-gate.sh success skipped success success success success
#   scripts/ci-gate.sh --help
#
# Exit: 0 when every result is `success` or `skipped`; 1 otherwise, naming each
# result that was neither.
set -euo pipefail

usage() {
  awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' \
    "${BASH_SOURCE[0]}"
}

case "${1:-}" in
  -h|--help) usage; exit 0 ;;
esac

if [ "$#" -eq 0 ]; then
  printf 'ci-gate: no job results given\n' >&2
  exit 2
fi

fail=0
for result in "$@"; do
  case "$result" in
    success | skipped) ;;
    *)
      printf 'required job result: %s\n' "${result:-<empty>}" >&2
      fail=1
      ;;
  esac
done

[ "$fail" -eq 0 ] || exit 1
echo "All required jobs passed or were skipped."
