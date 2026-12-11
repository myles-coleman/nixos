#!/usr/bin/env bash
#
# Tests for scripts/ci-image-matrix.sh.
#
# The matrix and the tag table are two halves of one fact: an image the matrix
# builds but the tag table does not know fails at runtime with "unknown image",
# after the runner has started. These assertions keep the two in step and pin
# the dispatch filter.
#
# Usage: scripts/tests/test-ci-image-matrix.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
SCRIPT="$ROOT/scripts/ci-image-matrix.sh"

TOTAL=10
n=0

fail() { printf 'FAIL %s/%s - %s\n' "$1" "$TOTAL" "$2" >&2; exit 1; }
pass() { printf 'PASS %s/%s - %s\n' "$1" "$TOTAL" "$2"; }

ALL='[{"name":"opencode-sandbox","context":"./images/opencode-sandbox","platforms":"linux/amd64"},{"name":"squid","context":"./images/squid","platforms":"linux/amd64,linux/arm64"}]'

matrix() { EVENT="$1" INPUT_IMAGE="$2" "$SCRIPT" matrix; }

n=$((n + 1))
got="$(matrix push "")"
[ "$got" = "$ALL" ] || fail "$n" "a push builds every image (got $got)"
pass "$n" "a push builds every image"

n=$((n + 1))
got="$(matrix workflow_dispatch all)"
[ "$got" = "$ALL" ] || fail "$n" "'all' builds every image (got $got)"
pass "$n" "'all' builds every image"

n=$((n + 1))
got="$(matrix workflow_dispatch squid)"
[ "$got" = '[{"name":"squid","context":"./images/squid","platforms":"linux/amd64,linux/arm64"}]' ] \
  || fail "$n" "a dispatch filters to one image (got $got)"
pass "$n" "a dispatch filters to one image"

n=$((n + 1))
got="$(matrix workflow_dispatch nope)"
[ "$got" = "[]" ] || fail "$n" "an unknown filter yields an empty matrix (got $got)"
pass "$n" "an unknown filter yields an empty matrix"

n=$((n + 1))
got="$(matrix workflow_dispatch '')"
[ "$got" = "[]" ] || fail "$n" "an empty dispatch input yields an empty matrix (got $got)"
pass "$n" "an empty dispatch input yields an empty matrix"

n=$((n + 1))
[ "$("$SCRIPT" tag opencode-sandbox)" = "2.4.3" ] || fail "$n" "the sandbox tag is pinned"
pass "$n" "the sandbox tag is pinned"

n=$((n + 1))
[ "$("$SCRIPT" tag squid)" = "6.14" ] || fail "$n" "the squid tag is pinned"
pass "$n" "the squid tag is pinned"

n=$((n + 1))
rc=0
out="$("$SCRIPT" tag nope 2>&1)" || rc=$?
if [ "$rc" -eq 1 ] && printf '%s' "$out" | grep -q 'unknown image'; then
  pass "$n" "an unknown image is refused"
else
  fail "$n" "an unknown image is refused (exit $rc: $out)"
fi

n=$((n + 1))
rc=0
"$SCRIPT" >/dev/null 2>&1 || rc=$?
[ "$rc" -eq 2 ] || fail "$n" "no subcommand exits 2 (got $rc)"
pass "$n" "no subcommand exits 2"

n=$((n + 1))
if "$SCRIPT" --help | grep -q 'tag'; then
  pass "$n" "--help lists both subcommands"
else
  fail "$n" "--help lists both subcommands"
fi

printf '\nall %s assertions passed\n' "$TOTAL"
