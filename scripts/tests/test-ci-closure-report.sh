#!/usr/bin/env bash
#
# Tests for scripts/ci-closure-report.sh.
#
# The comment is the only thing a reviewer reads about a closure change, so the
# counts and the truncation are the contract. Each case writes the status files
# the build loop would have written and asserts the Markdown it produces; no Nix,
# no host.
#
# Usage: scripts/tests/test-ci-closure-report.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
SCRIPT="$ROOT/scripts/ci-closure-report.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "${TMP}"' EXIT

TOTAL=10
n=0
fail() { printf 'FAIL %s/%s - %s\n' "$1" "$TOTAL" "$2" >&2; exit 1; }
pass() { printf 'PASS %s/%s - %s\n' "$1" "$TOTAL" "$2"; }

D="${TMP}/diff"
mkdir -p "$D"

printf 'changed\n' > "${D}/status-homelab"
printf -- '- old-package\n- another-old\n+ new-package\n' > "${D}/diff-homelab.txt"
printf 'no-changes\n' > "${D}/status-bee-gpu-server"
printf 'base-build-failed\n' > "${D}/status-protecli-vault"
printf 'build-failed\n' > "${D}/status-pikvm"

OUT="$("$SCRIPT" "$D" main homelab bee-gpu-server protecli-vault pikvm)"

n=$((n + 1))
printf '%s' "$OUT" | grep -q '^## NixOS Config Diff' || fail "$n" "the heading is stable"
pass "$n" "the heading is stable"

n=$((n + 1))
printf '%s' "$OUT" | grep -q 'Base: `main` built in CI. No host access.' \
  || fail "$n" "the base ref is named"
pass "$n" "the base ref is named"

n=$((n + 1))
printf '%s' "$OUT" | grep -q '### homelab — 1 added, 2 removed' \
  || fail "$n" "counts come from the diff file"
pass "$n" "counts come from the diff file"

n=$((n + 1))
printf '%s' "$OUT" | grep -q -- '- old-package' || fail "$n" "the diff body is included"
pass "$n" "the diff body is included"

n=$((n + 1))
printf '%s' "$OUT" | grep -q '### bee-gpu-server — no changes' \
  || fail "$n" "a no-changes host says so"
pass "$n" "a no-changes host says so"

n=$((n + 1))
printf '%s' "$OUT" | grep -q '### protecli-vault — base build failed, diff skipped' \
  || fail "$n" "a base build failure is not a PR defect"
pass "$n" "a base build failure is not a PR defect"

n=$((n + 1))
printf '%s' "$OUT" | grep -q '### pikvm — PR build failed' \
  || fail "$n" "a PR build failure is reported"
pass "$n" "a PR build failure is reported"

n=$((n + 1))
printf '%s' "$OUT" | grep -q '<!--' && fail "$n" "the caller owns the marker"
pass "$n" "the caller owns the marker"

# 100 added lines must truncate at 80 and say how many are left.
D2="${TMP}/big"
mkdir -p "$D2"
printf 'changed\n' > "${D2}/status-homelab"
awk 'BEGIN { for (i = 1; i <= 100; i++) print "+ pkg-" i }' > "${D2}/diff-homelab.txt"
OUT2="$("$SCRIPT" "$D2" main homelab)"
n=$((n + 1))
if printf '%s' "$OUT2" | grep -q '\.\.\. and 20 more packages'; then
  pass "$n" "a long diff truncates at 80 lines"
else
  fail "$n" "a long diff truncates at 80 lines"
fi

n=$((n + 1))
rc=0
"$SCRIPT" "$D" >/dev/null 2>&1 || rc=$?
[ "$rc" -eq 2 ] || fail "$n" "no hosts exits 2 (got $rc)"
pass "$n" "no hosts exits 2"

printf '\nall %s assertions passed\n' "$TOTAL"
