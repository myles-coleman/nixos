#!/usr/bin/env bash
#
# Tests for scripts/ci-build-matrix.sh and the dispatch path of
# scripts/ci-cache-plan.sh.
#
# The grouping contract decides which hosts share an ARM job/store: all
# node0-node4 share one `node` job; pikvm and rpi3 stay separate; x86 hosts stay
# per-host. Empty selections must produce no groups.
#
# Usage: scripts/tests/test-ci-build-matrix.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
SCRIPT="$ROOT/scripts/ci-build-matrix.sh"
CACHE_PLAN="$ROOT/scripts/ci-cache-plan.sh"

TOTAL=10
n=0
fail() { printf 'FAIL %s/%s - %s\n' "$1" "$TOTAL" "$2" >&2; exit 1; }
pass() { printf 'PASS %s/%s - %s\n' "$n" "$TOTAL" "$2"; }

run() { # input
  RC=0
  OUT="$(printf '%s' "$1" | "$SCRIPT" 2>"$TMP/err")" || RC=$?
  ERR="$(cat "$TMP/err")"
}
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

row() { # host group system runner
  printf '{"host":"%s","group":"%s","system":"%s","runner":"%s"}' "$1" "$2" "$3" "$4"
}
x86row() { row "$1" x86 x86_64-linux ubuntu-24.04; }
armrow() { row "$1" "$2" aarch64-linux ubuntu-24.04-arm; }

rows="$(printf '%s,%s,%s,%s,%s,%s,%s,%s' \
  "$(armrow node0 node)" "$(armrow node1 node)" "$(armrow node2 node)" \
  "$(armrow node3 node)" "$(armrow node4 node)" "$(x86row homelab)" \
  "$(armrow pikvm pikvm)" "$(armrow rpi3 rpi3)")"

n=$((n + 1))
run "[$rows]"
[ "$RC" -eq 0 ] || fail "$n" "grouping exited $RC: $ERR"
python3 - "$OUT" <<'PY' || fail "$n" "grouping output wrong: $OUT"
import json, sys
lines = dict(line.split("=", 1) for line in sys.argv[1].splitlines() if "=" in line)
groups = json.loads(lines["groups"])
assert lines["has_groups"] == "true"
assert lines["has_arm_groups"] == "true"
assert lines["has_x86_groups"] == "true"
by = {g["group"] + ":" + g.get("host", ""): g for g in groups}
node = by["node:"]
assert node["hosts"] == ["node0", "node1", "node2", "node3", "node4"], node
assert node["system"] == "aarch64-linux" and node["runner"] == "ubuntu-24.04-arm"
assert node["label"] == "node0 node1 node2 node3 node4"
assert by["pikvm:"]["hosts"] == ["pikvm"]
assert by["rpi3:"]["hosts"] == ["rpi3"]
assert by["x86:homelab"]["hosts"] == ["homelab"]
assert by["x86:homelab"]["host"] == "homelab"
assert len(json.loads(lines["arm_groups"])) == 3
assert len(json.loads(lines["x86_groups"])) == 1
PY
pass "$n" "k3s nodes collapse to one shared job; pikvm/rpi3/x86 stay distinct"

n=$((n + 1))
run "[$(x86row bee-gpd)]"
[ "$RC" -eq 0 ] || fail "$n" "x86 grouping exited $RC: $ERR"
printf '%s\n' "$OUT" | grep -qx 'has_arm_groups=false' || fail "$n" "x86-only should have no arm groups: $OUT"
printf '%s\n' "$OUT" | grep -qx 'has_x86_groups=true' || fail "$n" "x86-only should have x86 groups"
printf '%s\n' "$OUT" | grep -q '^groups=\[{"group":"x86","host":"bee-gpd","label":"bee-gpd"' \
  || fail "$n" "x86 row should remain a per-host entry: $OUT"
pass "$n" "x86 hosts remain per-host entries and set no ARM groups"

n=$((n + 1))
run "[$(armrow pikvm pikvm),$(armrow rpi3 rpi3)]"
[ "$RC" -eq 0 ] || fail "$n" "pikvm/rpi3 grouping exited $RC: $ERR"
python3 - "$OUT" <<'PY' || fail "$n" "pikvm/rpi3 grouping wrong: $OUT"
import json, sys
lines = dict(line.split("=", 1) for line in sys.argv[1].splitlines() if "=" in line)
groups = json.loads(lines["groups"])
assert [g["group"] for g in groups] == ["pikvm", "rpi3"], groups
assert [g["hosts"] for g in groups] == [["pikvm"], ["rpi3"]], groups
PY
pass "$n" "pikvm and rpi3 get separate groups even when both are selected"

n=$((n + 1))
run "[$(armrow node2 node)]"
[ "$RC" -eq 0 ] || fail "$n" "single node grouping exited $RC: $ERR"
printf '%s\n' "$OUT" | grep -q '"hosts":\["node2"\]' || fail "$n" "single node group hosts: $OUT"
pass "$n" "a single affected node still uses the node group"

n=$((n + 1))
run "[]"
[ "$RC" -eq 0 ] || fail "$n" "empty matrix exited $RC: $ERR"
[ "$OUT" = "groups=[]
arm_groups=[]
x86_groups=[]
has_groups=false
has_arm_groups=false
has_x86_groups=false" ] || fail "$n" "empty matrix output wrong: $OUT"
pass "$n" "an empty affected matrix emits no build groups"

n=$((n + 1))
run ""
[ "$RC" -eq 0 ] || fail "$n" "empty stdin exited $RC: $ERR"
printf '%s\n' "$OUT" | grep -qx 'has_groups=false' || fail "$n" "empty stdin should have no groups"
pass "$n" "empty stdin is treated as no build groups"

n=$((n + 1))
run "{not json"
[ "$RC" -ne 0 ] || fail "$n" "invalid JSON should be refused"
printf '%s\n' "$ERR" | grep -q 'invalid matrix JSON' || fail "$n" "invalid JSON error missing: $ERR"
pass "$n" "invalid matrix JSON is refused with a clear error"

n=$((n + 1))
if "$SCRIPT" --help | grep -q 'ci-build-matrix.sh'; then
  pass "$n" "--help describes the script"
else
  fail "$n" "--help describes the script"
fi

n=$((n + 1))
OUT="$(EVENT=workflow_dispatch INPUT_HOSTS="node2 homelab" "$CACHE_PLAN")" \
  || fail "$n" "cache-plan dispatch exited non-zero"
printf '%s\n' "$OUT" | python3 -c '
import json, sys
lines = dict(line.split("=", 1) for line in sys.stdin.read().splitlines() if "=" in line)
assert lines["has_groups"] == "true"
groups = json.loads(lines["groups"])
assert [g["group"] for g in groups] == ["node", "x86"], groups
assert groups[0]["hosts"] == ["node2"]
assert groups[1]["hosts"] == ["homelab"]
' || fail "$n" "cache-plan dispatch grouping wrong: $OUT"
pass "$n" "cache-plan dispatch uses the shared grouping contract"

n=$((n + 1))
OUT="$(EVENT=workflow_dispatch INPUT_HOSTS="" "$CACHE_PLAN")" \
  || fail "$n" "cache-plan empty dispatch exited non-zero"
printf '%s\n' "$OUT" | grep -qx 'has_groups=false' || fail "$n" "empty dispatch should have no groups: $OUT"
pass "$n" "cache-plan dispatch preserves an empty selection"

printf '\nall %s assertions passed\n' "$TOTAL"
