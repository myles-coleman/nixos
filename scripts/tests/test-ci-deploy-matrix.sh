#!/usr/bin/env bash
#
# Tests for scripts/ci-deploy-matrix.sh.
#
# The matrix decides which runner deploys which host, with which SSH user and
# IP. A wrong row does not fail the build here: it fails on the deploy, on the
# wrong architecture, or as an SSH auth error after a 40-minute build. These
# assertions pin every host's three facts and the two refusals.
#
# Usage: scripts/tests/test-ci-deploy-matrix.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
SCRIPT="$ROOT/scripts/ci-deploy-matrix.sh"

TOTAL=12
n=0

fail() { printf 'FAIL %s/%s - %s\n' "$1" "$TOTAL" "$2" >&2; exit 1; }
pass() { printf 'PASS %s/%s - %s\n' "$1" "$TOTAL" "$2"; }

# run <event> <input_hosts> ; sets OUT and RC
run() {
  RC=0
  OUT="$(EVENT="$1" INPUT_HOSTS="$2" "$SCRIPT" 2>&1)" || RC=$?
}

check_json() { # label event input want
  n=$((n + 1))
  run "$2" "$3"
  [ "$RC" -eq 0 ] || fail "$n" "$1 (exited $RC: $OUT)"
  [ "$OUT" = "$4" ] || fail "$n" "$1 (got $OUT)"
  pass "$n" "$1"
}

check_json "a push deploys the auto-deploy set" push "" \
  '[{"host":"homelab","ip":"100.110.170.34","runner":"ubuntu-24.04","user":"bee"},{"host":"bee-gpu-server","ip":"100.127.170.8","runner":"ubuntu-24.04","user":"bee"}]'

check_json "a dispatch takes the input list" workflow_dispatch "protecli-vault" \
  '[{"host":"protecli-vault","ip":"100.112.185.27","runner":"ubuntu-24.04","user":"bee"}]'

check_json "the input order is preserved" workflow_dispatch "node2 homelab" \
  '[{"host":"node2","ip":"10.0.0.142","runner":"ubuntu-24.04-arm","user":"pi"},{"host":"homelab","ip":"100.110.170.34","runner":"ubuntu-24.04","user":"bee"}]'

check_json "pikvm builds on arm as bee" workflow_dispatch "pikvm" \
  '[{"host":"pikvm","ip":"100.116.132.19","runner":"ubuntu-24.04-arm","user":"bee"}]'

check_json "rpi3 builds on arm as bee" workflow_dispatch "rpi3" \
  '[{"host":"rpi3","ip":"10.0.0.145","runner":"ubuntu-24.04-arm","user":"bee"}]'

check_json "node4 keeps its own IP" workflow_dispatch "node4" \
  '[{"host":"node4","ip":"10.0.0.144","runner":"ubuntu-24.04-arm","user":"pi"}]'

check_json "an empty dispatch list is an empty matrix" workflow_dispatch "" '[]'

n=$((n + 1))
run workflow_dispatch "bee-pc"
if [ "$RC" -eq 1 ] && printf '%s' "$OUT" | grep -q 'refusing to deploy desktop host'; then
  pass "$n" "a desktop host is refused"
else
  fail "$n" "a desktop host is refused (exit $RC: $OUT)"
fi

n=$((n + 1))
run workflow_dispatch "node9"
if [ "$RC" -eq 1 ] && printf '%s' "$OUT" | grep -q 'unknown host'; then
  pass "$n" "an unknown host is refused"
else
  fail "$n" "an unknown host is refused (exit $RC: $OUT)"
fi

n=$((n + 1))
if "$SCRIPT" --help | grep -q 'ci-deploy-matrix.sh'; then
  pass "$n" "--help describes the script"
else
  fail "$n" "--help describes the script"
fi

n=$((n + 1))
# A push must not depend on INPUT_HOSTS being set.
OUT="$(env -u INPUT_HOSTS EVENT=push "$SCRIPT")" \
  || fail "$n" "a push does not need INPUT_HOSTS"
if printf '%s' "$OUT" | grep -q '"homelab"'; then
  pass "$n" "a push does not need INPUT_HOSTS"
else
  fail "$n" "a push does not need INPUT_HOSTS (got $OUT)"
fi

n=$((n + 1))
if printf '%s' "$("$SCRIPT" --help)" | grep -q 'EVENT='; then
  pass "$n" "--help documents the environment"
else
  fail "$n" "--help documents the environment"
fi

printf '\nall %s assertions passed\n' "$TOTAL"
