#!/usr/bin/env bash
# ci-image-matrix.sh — the image matrix and version tag for build-images.yaml.
#
# Two subcommands, both pure:
#
#   matrix  prints the buildx matrix, filtered to INPUT_IMAGE when EVENT is
#           workflow_dispatch. Env: EVENT, INPUT_IMAGE.
#   tag     prints the version tag for one image name, or fails for an image the
#           workflow has no tag for. Arg: the image name.
#
# Keeping the tag table next to the matrix means a new image cannot be added to
# one and forgotten in the other.
#
# Usage:
#   EVENT=push scripts/ci-image-matrix.sh matrix
#   EVENT=workflow_dispatch INPUT_IMAGE=squid scripts/ci-image-matrix.sh matrix
#   scripts/ci-image-matrix.sh tag opencode-sandbox
#   scripts/ci-image-matrix.sh --help
#
# Exit: 0 on success; 1 for an unknown image in `tag`; 2 on a usage error.
set -euo pipefail

usage() {
  awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' \
    "${BASH_SOURCE[0]}"
}

die_usage() { printf 'ci-image-matrix: %s\n' "$*" >&2; usage >&2; exit 2; }

ALL='[
  {"name":"opencode-sandbox","context":"./images/opencode-sandbox","platforms":"linux/amd64"},
  {"name":"squid","context":"./images/squid","platforms":"linux/amd64,linux/arm64"}
]'

case "${1:-}" in
  -h|--help)
    usage
    exit 0
    ;;
  matrix)
    event="${EVENT:-}"
    input="${INPUT_IMAGE:-}"
    if ! command -v jq >/dev/null 2>&1; then
      printf 'ci-image-matrix: jq is required\n' >&2
      exit 1
    fi
    if [ "$event" = "workflow_dispatch" ] && [ "$input" != "all" ]; then
      printf '%s' "$ALL" \
        | jq -c --arg n "$input" '[.[] | select(.name == $n)]'
    else
      # GITHUB_OUTPUT needs a single-line value.
      printf '%s' "$ALL" | jq -c .
    fi
    ;;
  tag)
    [ "$#" -ge 2 ] || die_usage "tag needs an image name"
    case "$2" in
      opencode-sandbox) echo "2.4.3" ;;
      squid) echo "6.14" ;;
      *)
        printf 'ci-image-matrix: unknown image %s\n' "$2" >&2
        exit 1
        ;;
    esac
    ;;
  "")
    die_usage "no subcommand given"
    ;;
  *)
    die_usage "unknown subcommand $1"
    ;;
esac
