#!/usr/bin/env bash
# ci-deploy-matrix.sh — the deploy matrix for .github/workflows/deploy.yaml.
#
# Reads EVENT and INPUT_HOSTS from the environment (the workflow fills them from
# github.event_name and github.event.inputs.hosts) and prints the matrix JSON,
# so the step in the YAML is one line. The host facts live here because three
# lookups have to agree: a host with the right IP and the wrong runner deploys
# from the wrong architecture, and the SSH user must match each deploy-rs node.
#
# Usage:
#   EVENT=push scripts/ci-deploy-matrix.sh
#   EVENT=workflow_dispatch INPUT_HOSTS="homelab node2" scripts/ci-deploy-matrix.sh
#   scripts/ci-deploy-matrix.sh --help
#
# Exit: 0 and a single-line JSON array on stdout; 1 for an unknown host; 1 for a
# desktop host, which this workflow refuses to deploy.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/ci-host-facts.sh
. "$HERE/ci-host-facts.sh"

usage() {
  awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' \
    "${BASH_SOURCE[0]}"
}

case "${1:-}" in
  -h|--help) usage; exit 0 ;;
esac

EVENT="${EVENT:-}"
INPUT_HOSTS="${INPUT_HOSTS:-}"

ip_for() {
  case "$1" in
    homelab) echo "100.110.170.34" ;;
    bee-gpu-server) echo "100.127.170.8" ;;
    protecli-vault) echo "100.112.185.27" ;;
    pikvm) echo "100.116.132.19" ;;
    node0) echo "10.0.0.140" ;;
    node1) echo "10.0.0.141" ;;
    node2) echo "10.0.0.142" ;;
    node3) echo "10.0.0.143" ;;
    node4) echo "10.0.0.144" ;;
    rpi3) echo "10.0.0.145" ;;
    *) echo "" ;;
  esac
}

runner_for() {
  ci_runner_for "$1"
}

# SSH user matches each deploy-rs node's sshUser.
user_for() {
  case "$1" in
    node0 | node1 | node2 | node3 | node4) echo "pi" ;;
    *) echo "bee" ;;
  esac
}

if [ "$EVENT" = "workflow_dispatch" ]; then
  hosts="$INPUT_HOSTS"
else
  # Auto-deploy set: homelab promoted after the green bee-gpu-server pilot.
  hosts="homelab bee-gpu-server"
fi

json="["
sep=""
for host in $hosts; do
  case "$host" in
    bee-pc | bee-gpd)
      echo "refusing to deploy desktop host: $host" >&2
      exit 1
      ;;
  esac
  ip="$(ip_for "$host")"
  if [ -z "$ip" ]; then
    echo "unknown host: $host" >&2
    exit 1
  fi
  json="${json}${sep}{\"host\":\"${host}\",\"ip\":\"${ip}\",\"runner\":\"$(runner_for "$host")\",\"user\":\"$(user_for "$host")\"}"
  sep=","
done
json="${json}]"
printf '%s\n' "$json"
