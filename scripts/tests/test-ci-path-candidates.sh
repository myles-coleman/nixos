#!/usr/bin/env bash
#
# Tests for scripts/ci-path-candidates.sh.
#
# The prefilter may over-select, but it must skip prose/CI/images and must map
# known host/aspect paths and unknown/flake paths to the right candidate set
# before derivation evaluation.
#
# Usage: scripts/tests/test-ci-path-candidates.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
SCRIPT="$ROOT/scripts/ci-path-candidates.sh"
# shellcheck source=scripts/ci-host-facts.sh
. "$ROOT/scripts/ci-host-facts.sh"

TOTAL=11
n=0
fail() { printf 'FAIL %s/%s - %s\n' "$1" "$TOTAL" "$2" >&2; exit 1; }
pass() { printf 'PASS %s/%s - %s\n' "$n" "$TOTAL" "$2"; }

check() { # label input want
  local label="$1" input="$2" want="$3" got
  n=$((n + 1))
  got="$(printf '%s' "$input" | "$SCRIPT")"
  [ "$got" = "$want" ] || fail "$n" "$label (got '$got')"
  pass "$n" "$label"
}

X86_WANT="$(ci_x86_hosts | tr ' ' '\n')"
ARM_WANT="$(ci_arm_hosts | tr ' ' '\n')"
ALL_WANT="$(ci_all_hosts | tr ' ' '\n')"

check "prose changes select no hosts" "README.md" ""
check "docs changes select no hosts" "docs/guide.md" ""
check "CI plumbing selects no hosts" "$(printf 'scripts/foo.sh\n.github/workflows/pr.yaml')" ""
check "images select no hosts" "images/strata-rocm/Dockerfile" ""
check "empty input selects no hosts" "" ""
check "a node path selects all ARM candidates" "hosts/node3/default.nix" "$ARM_WANT"
check "an x86 host path selects all x86 candidates" "hosts/bee-gpd/modules/packages.nix" "$X86_WANT"
check "a shared aspect selects all hosts" "modules/aspects/tailscale.nix" "$ALL_WANT"
check "flake.lock selects all candidates" "flake.lock" "$ALL_WANT"
check "an unknown path over-selects all candidates" "pkgs/blender-tools/default.nix" "$ALL_WANT"
check "mixed prose and an ARM host keeps only the host candidates" "$(printf 'README.md\nhosts/node0/default.nix')" "$ARM_WANT"

printf '\nall %s assertions passed\n' "$TOTAL"
