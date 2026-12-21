#!/usr/bin/env bash
#
# ci-host-facts.sh — shared host facts for the CI selection scripts.
#
# Source this file from a CI script:
#   . scripts/ci-host-facts.sh
#
# It is the single place that maps a host name to its architecture, GitHub
# runner label, and build group. The deploy matrix, cache warmer, affected-host
# planner and build-matrix grouping all consume these facts so a host cannot be
# assigned different runners by two workflows.
#
# The functions print to stdout and return non-zero for an unknown host. None
# of them make network or Nix calls.

ci_x86_hosts() {
  printf '%s\n' "bee-pc bee-gpd homelab bee-gpu-server protecli-vault"
}

ci_arm_hosts() {
  printf '%s\n' "pikvm node0 node1 node2 node3 node4 rpi3"
}

ci_all_hosts() {
  printf '%s\n' "bee-pc bee-gpd homelab bee-gpu-server protecli-vault pikvm node0 node1 node2 node3 node4 rpi3"
}

ci_host_known() {
  case "$1" in
    bee-pc | bee-gpd | homelab | bee-gpu-server | protecli-vault) return 0 ;;
    pikvm | node0 | node1 | node2 | node3 | node4 | rpi3) return 0 ;;
    *) return 1 ;;
  esac
}

ci_system_for() {
  case "$1" in
    bee-pc | bee-gpd | homelab | bee-gpu-server | protecli-vault) echo "x86_64-linux" ;;
    pikvm | node0 | node1 | node2 | node3 | node4 | rpi3) echo "aarch64-linux" ;;
    *) return 1 ;;
  esac
}

ci_runner_for() {
  case "$1" in
    bee-pc | bee-gpd | homelab | bee-gpu-server | protecli-vault) echo "ubuntu-24.04" ;;
    pikvm | node0 | node1 | node2 | node3 | node4 | rpi3) echo "ubuntu-24.04-arm" ;;
    *) return 1 ;;
  esac
}

ci_group_for() {
  case "$1" in
    bee-pc | bee-gpd | homelab | bee-gpu-server | protecli-vault) echo "x86" ;;
    node0 | node1 | node2 | node3 | node4) echo "node" ;;
    pikvm) echo "pikvm" ;;
    rpi3) echo "rpi3" ;;
    *) return 1 ;;
  esac
}
