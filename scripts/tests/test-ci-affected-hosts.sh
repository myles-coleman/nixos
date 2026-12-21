#!/usr/bin/env bash
#
# Tests for scripts/ci-affected-hosts.sh.
#
# A stub nix-eval-jobs reads eval.jsonl from the directory it runs in, so the
# derivation comparison and fail-safe paths are exercised without Nix. Fixtures
# cover single-host changes, x86/ARM filtering, shared changes, base fallback,
# head failure, empty candidates and the server-host view.
#
# Usage: scripts/tests/test-ci-affected-hosts.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
SCRIPT="$ROOT/scripts/ci-affected-hosts.sh"
# shellcheck source=scripts/ci-host-facts.sh
. "$ROOT/scripts/ci-host-facts.sh"

TOTAL=10
n=0
fail() { printf 'FAIL %s/%s - %s\n' "$1" "$TOTAL" "$2" >&2; exit 1; }
pass() { printf 'PASS %s/%s - %s\n' "$n" "$TOTAL" "$2"; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
BIN="$TMP/bin"
mkdir -p "$BIN"
cat > "$BIN/nix-eval-jobs" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" > "$PWD/eval-args"
if [ -f "$PWD/eval-fail" ]; then
  echo "stub evaluation failure" >&2
  exit 1
fi
if [ ! -f "$PWD/eval.jsonl" ]; then
  echo "stub missing eval.jsonl" >&2
  exit 1
fi
cat "$PWD/eval.jsonl"
STUB
chmod +x "$BIN/nix-eval-jobs"
export PATH="$BIN:$PATH"

# write_eval <dir> <prefix> <changed hosts...>
write_eval() {
  local dir="$1" prefix="$2"
  shift 2
  local changed=" $* "
  mkdir -p "$dir"
  : > "$dir/eval.jsonl"
  local host system drv rev
  for host in $(ci_all_hosts); do
    system="$(ci_system_for "$host")"
    case "$changed" in
      *" $host "*) rev="head" ;;
      *) rev="base" ;;
    esac
    drv="drv-${host}-${rev}"
    printf '{"attr":"%s.%s","attrPath":["%s","%s"],"drvPath":"/nix/store/%s.drv","name":"%s"}\n' \
      "$system" "$host" "$system" "$host" "$drv" "$drv" >> "$dir/eval.jsonl"
  done
}

# fresh <changed hosts...>
fresh() {
  rm -rf "$TMP/base" "$TMP/head"
  write_eval "$TMP/base" base
  write_eval "$TMP/head" head "$@"
  rm -f "$TMP/base/eval-args" "$TMP/head/eval-args"
}

run_planner() { # candidates-content [extra args...]
  local cands="$1"
  shift
  printf '%s' "$cands" > "$TMP/cands"
  RC=0
  OUT="$("$SCRIPT" --base "$TMP/base" --head "$TMP/head" --candidates-file "$TMP/cands" "$@" 2> "$TMP/err")" || RC=$?
  ERR="$(cat "$TMP/err")"
}

fresh node3
n=$((n + 1))
run_planner "$(printf 'bee-pc bee-gpd homelab bee-gpu-server protecli-vault pikvm node0 node1 node2 node3 node4 rpi3\n')"
[ "$RC" -eq 0 ] || fail "$n" "single-host comparison exited $RC: $ERR"
printf '%s\n' "$OUT" | grep -qx 'matrix=\[{"host":"node3","system":"aarch64-linux","runner":"ubuntu-24.04-arm","group":"node"}\]' \
  || fail "$n" "single-host matrix is wrong: $OUT"
printf '%s\n' "$OUT" | grep -qx 'has_x86=false' || fail "$n" "has_x86 should be false"
printf '%s\n' "$OUT" | grep -qx 'has_arm=true' || fail "$n" "has_arm should be true"
pass "$n" "only node3 is affected when only node3's drvPath differs"

fresh bee-gpd node3
printf 'hosts/bee-gpd/default.nix\n' | "$ROOT/scripts/ci-path-candidates.sh" > "$TMP/x86-cands"
n=$((n + 1))
run_planner "$(cat "$TMP/x86-cands")"
[ "$RC" -eq 0 ] || fail "$n" "x86-only path exited $RC: $ERR"
printf '%s\n' "$OUT" | grep -qx 'matrix=\[{"host":"bee-gpd","system":"x86_64-linux","runner":"ubuntu-24.04","group":"x86"}\]' \
  || fail "$n" "x86 path built non-x86 or wrong hosts: $OUT"
pass "$n" "an x86-only path builds only the changed x86 host and no ARM host"

fresh bee-pc bee-gpd homelab bee-gpu-server protecli-vault pikvm node0 node1 node2 node3 node4 rpi3
n=$((n + 1))
run_planner "$(printf 'bee-pc bee-gpd homelab bee-gpu-server protecli-vault pikvm node0 node1 node2 node3 node4 rpi3\n')"
[ "$RC" -eq 0 ] || fail "$n" "shared change exited $RC: $ERR"
printf '%s\n' "$OUT" | python3 -c '
import json, sys
lines = dict(line.split("=", 1) for line in sys.stdin.read().splitlines() if "=" in line)
m = json.loads(lines["matrix"])
assert len(m) == 12, len(m)
assert lines["has_hosts"] == "true"
assert lines["has_x86"] == "true"
assert lines["has_arm"] == "true"
assert lines["server_hosts"] == "homelab bee-gpu-server protecli-vault"
assert lines["has_server_hosts"] == "true"
' || fail "$n" "shared change output wrong: $OUT"
pass "$n" "all hosts and all server hosts are affected when every drvPath changes"

fresh node0
n=$((n + 1))
run_planner ""
[ "$RC" -eq 0 ] || fail "$n" "empty candidates exited $RC: $ERR"
[ "$OUT" = "matrix=[]
x86_matrix=[]
arm_matrix=[]
has_hosts=false
has_x86=false
has_arm=false
server_hosts=
has_server_hosts=false" ] || fail "$n" "empty candidates output wrong: $OUT"
[ ! -f "$TMP/head/eval-args" ] || fail "$n" "empty candidates still ran evaluation"
pass "$n" "empty candidates skip evaluation and emit empty matrices"

rm -rf "$TMP/base"
fresh node0
rm -rf "$TMP/base"
n=$((n + 1))
run_planner "node0 pikvm"
[ "$RC" -eq 0 ] || fail "$n" "missing base should fall back, exited $RC: $ERR"
printf '%s\n' "$ERR" | grep -q 'base worktree unavailable' || fail "$n" "missing base did not warn: $ERR"
printf '%s\n' "$OUT" | python3 -c '
import json, sys
lines = dict(line.split("=", 1) for line in sys.stdin.read().splitlines() if "=" in line)
m = json.loads(lines["matrix"])
assert [r["host"] for r in m] == ["node0", "pikvm"], m
assert lines["has_hosts"] == "true"
' || fail "$n" "base fallback did not include all candidates: $OUT"
pass "$n" "a missing base worktree warns and keeps all candidates"

fresh node0
touch "$TMP/base/eval-fail"
n=$((n + 1))
run_planner "node0 pikvm"
[ "$RC" -eq 0 ] || fail "$n" "base eval failure should fall back, exited $RC: $ERR"
printf '%s\n' "$ERR" | grep -q 'base evaluation failed' || fail "$n" "base failure did not warn"
printf '%s\n' "$OUT" | grep -q '"host":"pikvm"' || fail "$n" "base fallback missed candidate"
pass "$n" "a failed base evaluation warns and builds all candidates"

fresh node0
touch "$TMP/head/eval-fail"
n=$((n + 1))
run_planner "node0"
[ "$RC" -ne 0 ] || fail "$n" "head evaluation failure should exit non-zero"
printf '%s\n' "$ERR" | grep -q 'head evaluation failed' || fail "$n" "head failure did not name the cause: $ERR"
pass "$n" "a head evaluation failure fails the planner"

fresh homelab node3
n=$((n + 1))
run_planner "$(printf 'homelab node3\n')" --server-hosts
[ "$RC" -eq 0 ] || fail "$n" "server-host mode exited $RC: $ERR"
[ "$OUT" = "homelab" ] || fail "$n" "server-host mode returned '$OUT'"
pass "$n" "server-host mode filters affected hosts to auto-deploy servers"

fresh node3
n=$((n + 1))
run_planner "$(printf 'node3\nnode3\nnode0\n')"
printf '%s\n' "$OUT" | python3 -c '
import json, sys
lines = dict(line.split("=", 1) for line in sys.stdin.read().splitlines() if "=" in line)
m = json.loads(lines["matrix"])
assert [r["host"] for r in m] == ["node3"], m
' || fail "$n" "duplicate candidates not deduplicated: $OUT"
pass "$n" "duplicate candidates are deduplicated and order is preserved"

fresh
n=$((n + 1))
RC=0
ERR="$("$SCRIPT" --base "$TMP/base" --head "$TMP/head" --candidates-file "$TMP/nope" 2>&1)" || RC=$?
[ "$RC" -ne 0 ] && printf '%s' "$ERR" | grep -q 'candidates file not found' \
  || fail "$n" "missing candidates file was not refused (rc=$RC out=$ERR)"
pass "$n" "a missing candidates file is refused"

printf '\nall %s assertions passed\n' "$TOTAL"
