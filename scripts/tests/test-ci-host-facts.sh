#!/usr/bin/env bash
#
# Tests for scripts/ci-host-facts.sh.
#
# The host table is shared by deploy, cache, planner and grouping scripts. These
# assertions pin every host's system, runner and build group so two workflows
# cannot disagree about where or how a host is built.
#
# Usage: scripts/tests/test-ci-host-facts.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
# shellcheck source=scripts/ci-host-facts.sh
. "$ROOT/scripts/ci-host-facts.sh"

TOTAL=8
n=0
fail() { printf 'FAIL %s/%s - %s\n' "$1" "$TOTAL" "$2" >&2; exit 1; }
pass() { printf 'PASS %s/%s - %s\n' "$n" "$TOTAL" "$2"; }

n=$((n + 1))
all="$(ci_all_hosts)"
[ "$all" = "bee-pc bee-gpd homelab bee-gpu-server protecli-vault pikvm node0 node1 node2 node3 node4 rpi3" ] \
  || fail "$n" "all hosts table is wrong (got '$all')"
pass "$n" "ci_all_hosts lists the 12 hosts in stable order"

n=$((n + 1))
x86="$(ci_x86_hosts)"
[ "$x86" = "bee-pc bee-gpd homelab bee-gpu-server protecli-vault" ] \
  || fail "$n" "x86 hosts table is wrong (got '$x86')"
pass "$n" "ci_x86_hosts lists the five x86 hosts"

n=$((n + 1))
arm="$(ci_arm_hosts)"
[ "$arm" = "pikvm node0 node1 node2 node3 node4 rpi3" ] \
  || fail "$n" "arm hosts table is wrong (got '$arm')"
pass "$n" "ci_arm_hosts lists the seven ARM hosts"

n=$((n + 1))
for host in $x86; do
  [ "$(ci_system_for "$host")" = "x86_64-linux" ] || fail "$n" "$host system"
  [ "$(ci_runner_for "$host")" = "ubuntu-24.04" ] || fail "$n" "$host runner"
  [ "$(ci_group_for "$host")" = "x86" ] || fail "$n" "$host group"
done
pass "$n" "every x86 host maps to x86_64-linux, ubuntu-24.04 and group x86"

n=$((n + 1))
for host in $arm; do
  [ "$(ci_system_for "$host")" = "aarch64-linux" ] || fail "$n" "$host system"
  [ "$(ci_runner_for "$host")" = "ubuntu-24.04-arm" ] || fail "$n" "$host runner"
done
pass "$n" "every ARM host maps to aarch64-linux and ubuntu-24.04-arm"

n=$((n + 1))
for host in node0 node1 node2 node3 node4; do
  [ "$(ci_group_for "$host")" = "node" ] || fail "$n" "$host group"
done
[ "$(ci_group_for pikvm)" = "pikvm" ] || fail "$n" "pikvm group"
[ "$(ci_group_for rpi3)" = "rpi3" ] || fail "$n" "rpi3 group"
pass "$n" "ARM hosts map to node, pikvm and rpi3 groups"

n=$((n + 1))
for host in bee-pc bee-gpd homelab bee-gpu-server protecli-vault pikvm node0 node1 node2 node3 node4 rpi3; do
  ci_host_known "$host" || fail "$n" "$host should be known"
done
pass "$n" "all 12 hosts are known"

n=$((n + 1))
for host in node9 unknown ""; do
  rc=0
  ci_host_known "$host" || rc=$?
  [ "$rc" -ne 0 ] || fail "$n" "unknown host '$host' should be refused"
  rc=0
  ci_system_for "$host" >/dev/null || rc=$?
  [ "$rc" -ne 0 ] || fail "$n" "unknown host '$host' should have no system"
  rc=0
  ci_runner_for "$host" >/dev/null || rc=$?
  [ "$rc" -ne 0 ] || fail "$n" "unknown host '$host' should have no runner"
  rc=0
  ci_group_for "$host" >/dev/null || rc=$?
  [ "$rc" -ne 0 ] || fail "$n" "unknown host '$host' should have no group"
done
pass "$n" "unknown hosts are refused by every lookup"

printf '\nall %s assertions passed\n' "$TOTAL"
