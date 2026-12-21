#!/usr/bin/env bash
#
# Tests for ARM host substituter configuration (spec 34, FR-25–FR-27).
#
# The ARM hosts must read the CI-built monorepo cache, the vendor cache, and
# cache.nixos.org with matching trusted keys. PiKVM must stay on its validated
# nixpkgs linuxPackages_rpi4 kernel so this change does not alter its hardware
# path.
#
# Usage: scripts/tests/test-arm-substituters.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"

TOTAL=4
n=0
fail() { printf 'FAIL %s/%s - %s\n' "$1" "$TOTAL" "$2" >&2; exit 1; }
pass() { printf 'PASS %s/%s - %s\n' "$n" "$TOTAL" "$2"; }

MONO="https://nixos-monorepo.cachix.org"
VENDOR="https://nixos-raspberrypi.cachix.org"
NIXOS="https://cache.nixos.org/"
MONO_KEY="nixos-monorepo.cachix.org-1:MNAHi+V4EsMMYxVqib+wZUmMgR86yx0lPCkAFPaHqwI="
VENDOR_KEY="nixos-raspberrypi.cachix.org-1:4iMO9LXa8BqhU+Rpg6LQKiGa2lsNh/j2oiYLNOQ5sPI="
NIXOS_KEY="cache.nixos.org-1:6NCHdD59X431o0gWypbMrAURkbJ16ZPMQFGspcDShjY="

check_file() { # label path
  local label="$1" path="$2" text
  n=$((n + 1))
  [ -f "$path" ] || fail "$n" "$label file missing: $path"
  text="$(cat "$path")"
  for needle in "$MONO" "$VENDOR" "$NIXOS" "$MONO_KEY" "$VENDOR_KEY" "$NIXOS_KEY"; do
    case "$text" in
      *"$needle"*) ;;
      *) fail "$n" "$label is missing $needle" ;;
    esac
  done
  case "$text" in
    *substituters*) ;;
    *) fail "$n" "$label has no substituters setting" ;;
  esac
  case "$text" in
    *trusted-public-keys*) ;;
    *) fail "$n" "$label has no trusted-public-keys setting" ;;
  esac
  pass "$n" "$label configures monorepo, vendor and nixos caches with keys"
}

check_file "rpi-base aspect" "$ROOT/modules/aspects/rpi-base.nix"
check_file "pikvm host" "$ROOT/hosts/pikvm/default.nix"
check_file "rpi3 host" "$ROOT/hosts/rpi3/default.nix"

n=$((n + 1))
if grep -q 'boot.kernelPackages = pkgs.linuxPackages_rpi4;' "$ROOT/hosts/pikvm/default.nix"; then
  pass "$n" "pikvm remains on the validated linuxPackages_rpi4 kernel"
else
  fail "$n" "pikvm kernel package changed from linuxPackages_rpi4"
fi

printf '\nall %s assertions passed\n' "$TOTAL"
