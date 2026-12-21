#!/usr/bin/env bash
# ci-cache-matrix.sh — choose hosts for the trusted cache-warming workflow.
#
# Reads EVENT and INPUT_HOSTS from the environment (the workflow fills them from
# github.event_name and github.event.inputs.hosts) and writes two lines for
# GITHUB_OUTPUT:
#
#   matrix=<JSON array of {host, system, runner, group}>
#   has_hosts=true|false
#
# EVENT=push currently selects every host: this is the full warm used before
# the derivation-level planner is wired into the cache workflow. EVENT=
# workflow_dispatch accepts `all`, an explicit whitespace-separated host list,
# or an empty string (empty matrix). Unknown hosts and unsupported events are
# refused; desktop hosts are valid cache targets (unlike Deploy).
#
# Usage:
#   EVENT=push scripts/ci-cache-matrix.sh
#   EVENT=workflow_dispatch INPUT_HOSTS="node2 homelab" scripts/ci-cache-matrix.sh
#   scripts/ci-cache-matrix.sh --help
#
# Exit: 0 and the two output lines on stdout; 1 for an unknown host; 2 for an
# unsupported event.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/ci-host-facts.sh
. "$HERE/ci-host-facts.sh"

usage() {
  awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' \
    "${BASH_SOURCE[0]}"
}

case "${1:-}" in
  -h | --help) usage; exit 0 ;;
esac

EVENT="${EVENT:-}"
INPUT_HOSTS="${INPUT_HOSTS:-}"

case "$EVENT" in
  push)
    hosts="$(ci_all_hosts)"
    ;;
  workflow_dispatch)
    if [ -z "$INPUT_HOSTS" ]; then
      hosts=""
    elif [ "$INPUT_HOSTS" = "all" ]; then
      hosts="$(ci_all_hosts)"
    else
      hosts="$INPUT_HOSTS"
    fi
    ;;
  *)
    echo "ci-cache-matrix: EVENT must be push or workflow_dispatch" >&2
    exit 2
    ;;
esac

json="["
sep=""
for host in $hosts; do
  if ! ci_host_known "$host"; then
    echo "ci-cache-matrix: unknown host: $host" >&2
    exit 1
  fi
  system="$(ci_system_for "$host")"
  runner="$(ci_runner_for "$host")"
  group="$(ci_group_for "$host")"
  json="${json}${sep}{\"host\":\"${host}\",\"system\":\"${system}\",\"runner\":\"${runner}\",\"group\":\"${group}\"}"
  sep=","
done
json="${json}]"

if [ "$json" = "[]" ]; then
  has_hosts=false
else
  has_hosts=true
fi

printf 'matrix=%s\nhas_hosts=%s\n' "$json" "$has_hosts"
