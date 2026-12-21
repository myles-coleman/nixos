#!/usr/bin/env bash
#
# Tests for scripts/ci-cache-matrix.sh.
#
# The cache workflow must only build selected hosts, with the right runner and
# system, and must handle the manual `all` list plus an empty selection. These
# assertions pin the output contract (matrix JSON plus has_hosts) and the two
# refusals without touching GitHub or Nix.
#
# Usage: scripts/tests/test-ci-cache-matrix.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
SCRIPT="$ROOT/scripts/ci-cache-matrix.sh"

TOTAL=11
n=0
fail() { printf 'FAIL %s/%s - %s\n' "$1" "$TOTAL" "$2" >&2; exit 1; }
pass() { printf 'PASS %s/%s - %s\n' "$1" "$TOTAL" "$2"; }

RC=0
OUT=""
run() { # event input
  RC=0
  OUT="$(EVENT="$1" INPUT_HOSTS="$2" "$SCRIPT" 2>&1)" || RC=$?
}

check_exact() { # label event input want
  n=$((n + 1))
  run "$2" "$3"
  [ "$RC" -eq 0 ] || fail "$n" "$1 (exited $RC: $OUT)"
  [ "$OUT" = "$4" ] || fail "$n" "$1 (got $OUT)"
  pass "$n" "$1"
}

n=$((n + 1))
run push ""
[ "$RC" -eq 0 ] || fail "$n" "a push selects all hosts (exited $RC: $OUT)"
printf '%s\n' "$OUT" | python3 -c '
import json, sys
lines = sys.stdin.read().splitlines()
assert lines[1] == "has_hosts=true", lines
matrix = json.loads(lines[0][len("matrix="):])
assert len(matrix) == 12, len(matrix)
by = {row["host"]: row for row in matrix}
assert by["node0"] == {"host": "node0", "system": "aarch64-linux", "runner": "ubuntu-24.04-arm", "group": "node"}
assert by["node4"]["group"] == "node"
assert by["pikvm"]["group"] == "pikvm"
assert by["rpi3"]["group"] == "rpi3"
assert by["homelab"] == {"host": "homelab", "system": "x86_64-linux", "runner": "ubuntu-24.04", "group": "x86"}
assert by["bee-pc"]["runner"] == "ubuntu-24.04"
' || fail "$n" "a push selects all hosts (bad matrix: $OUT)"
pass "$n" "a push selects all hosts with system, runner and group"

n=$((n + 1))
run workflow_dispatch "all"
[ "$RC" -eq 0 ] || fail "$n" "workflow_dispatch all selects all hosts (exited $RC: $OUT)"
printf '%s\n' "$OUT" | python3 -c '
import json, sys
lines = sys.stdin.read().splitlines()
assert lines[1] == "has_hosts=true"
matrix = json.loads(lines[0][len("matrix="):])
assert len(matrix) == 12
' || fail "$n" "workflow_dispatch all selects all hosts (bad matrix: $OUT)"
pass "$n" "workflow_dispatch all selects all 12 hosts"

check_exact "the input order is preserved" workflow_dispatch "node2 homelab" \
  'matrix=[{"host":"node2","system":"aarch64-linux","runner":"ubuntu-24.04-arm","group":"node"},{"host":"homelab","system":"x86_64-linux","runner":"ubuntu-24.04","group":"x86"}]
has_hosts=true'

check_exact "pikvm uses the pikvm group" workflow_dispatch "pikvm" \
  'matrix=[{"host":"pikvm","system":"aarch64-linux","runner":"ubuntu-24.04-arm","group":"pikvm"}]
has_hosts=true'

check_exact "rpi3 uses the rpi3 group" workflow_dispatch "rpi3" \
  'matrix=[{"host":"rpi3","system":"aarch64-linux","runner":"ubuntu-24.04-arm","group":"rpi3"}]
has_hosts=true'

check_exact "desktop hosts are valid cache targets" workflow_dispatch "bee-pc" \
  'matrix=[{"host":"bee-pc","system":"x86_64-linux","runner":"ubuntu-24.04","group":"x86"}]
has_hosts=true'

check_exact "an empty dispatch list is an empty matrix" workflow_dispatch "" \
  'matrix=[]
has_hosts=false'

n=$((n + 1))
run workflow_dispatch "node9"
if [ "$RC" -eq 1 ] && printf '%s\n' "$OUT" | grep -q 'unknown host: node9'; then
  pass "$n" "an unknown host is refused"
else
  fail "$n" "an unknown host is refused (exit $RC: $OUT)"
fi

n=$((n + 1))
run "schedule" "node0"
if [ "$RC" -eq 2 ] && printf '%s\n' "$OUT" | grep -q 'EVENT must be push or workflow_dispatch'; then
  pass "$n" "an unsupported event is refused"
else
  fail "$n" "an unsupported event is refused (exit $RC: $OUT)"
fi

n=$((n + 1))
if "$SCRIPT" --help | grep -q 'ci-cache-matrix.sh'; then
  pass "$n" "--help describes the script"
else
  fail "$n" "--help describes the script"
fi

n=$((n + 1))
if printf '%s' "$("$SCRIPT" --help)" | grep -q 'EVENT='; then
  pass "$n" "--help documents the environment"
else
  fail "$n" "--help documents the environment"
fi

printf '\nall %s assertions passed\n' "$TOTAL"
