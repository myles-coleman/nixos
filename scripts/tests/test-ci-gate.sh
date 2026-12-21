#!/usr/bin/env bash
#
# Tests for scripts/ci-gate.sh.
#
# The gate is the job branch protection points at. It must pass on every
# combination of success and skipped, and fail on anything else, including an
# empty result (an unset expression), because a gate that treats "unknown" as a
# pass is not a gate.
#
# Usage: scripts/tests/test-ci-gate.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
SCRIPT="$ROOT/scripts/ci-gate.sh"

TOTAL=9
n=0

fail() { printf 'FAIL %s/%s - %s\n' "$1" "$TOTAL" "$2" >&2; exit 1; }
pass() { printf 'PASS %s/%s - %s\n' "$1" "$TOTAL" "$2"; }

expect_ok() { # label args...
  n=$((n + 1))
  local label="$1"; shift
  if "$SCRIPT" "$@" >/dev/null 2>&1; then pass "$n" "$label"; else fail "$n" "$label"; fi
}

expect_fail() { # label args...
  n=$((n + 1))
  local label="$1"; shift
  local rc=0 out
  out="$("$SCRIPT" "$@" 2>&1)" || rc=$?
  if [ "$rc" -eq 1 ]; then pass "$n" "$label"; else fail "$n" "$label (exit $rc: $out)"; fi
}

expect_ok "six successes pass" success success success success success success
expect_ok "a skipped job passes" success skipped success success success success
expect_ok "every job skipped passes" skipped skipped skipped skipped skipped skipped
expect_ok "empty affected builds skip while guards pass" skipped skipped skipped success success skipped

expect_fail "one failure fails" success failure success success success success
expect_fail "a cancelled job fails" success cancelled success success success success
expect_fail "an empty result fails" success "" success success success success

n=$((n + 1))
rc=0
out="$("$SCRIPT" success failure 2>&1)" || rc=$?
if [ "$rc" -eq 1 ] && printf '%s' "$out" | grep -q 'required job result: failure'; then
  pass "$n" "the failing result is named"
else
  fail "$n" "the failing result is named (exit $rc: $out)"
fi

n=$((n + 1))
rc=0
"$SCRIPT" >/dev/null 2>&1 || rc=$?
[ "$rc" -eq 2 ] || fail "$n" "no results exits 2 (got $rc)"
pass "$n" "no results exits 2"

printf '\nall %s assertions passed\n' "$TOTAL"
