#!/usr/bin/env bash
set -euo pipefail

# gatus-push.sh - push a result to a Gatus external endpoint.
#
# Usage:
#   scripts/gatus-push.sh --url URL --token-file FILE --success [--duration 12s]
#   scripts/gatus-push.sh --url URL --token-file FILE --failure MESSAGE
#
# The URL is the full external-endpoint URL (ending in /external). The bearer
# token is read from FILE, which is a sops-nix secret on the host, and passed to
# curl through stdin config so it never appears in argv.

usage() {
  cat <<'EOF'
gatus-push.sh - POST a result to a Gatus external endpoint

Usage:
  scripts/gatus-push.sh --url URL --token-file FILE --success [--duration DURATION]
  scripts/gatus-push.sh --url URL --token-file FILE --failure MESSAGE
  scripts/gatus-push.sh --help

The token file contains only the bearer token (no label, no newline required).
EOF
}

die() {
  echo "gatus-push: $*" >&2
  exit 1
}

main() {
  local url="" token_file="" failure="" duration="" success=0 have_failure=0

  while [ $# -gt 0 ]; do
    case "$1" in
      --url)
        [ $# -ge 2 ] || die "--url needs a value"
        url="$2"
        shift 2
        ;;
      --token-file)
        [ $# -ge 2 ] || die "--token-file needs a value"
        token_file="$2"
        shift 2
        ;;
      --success)
        success=1
        shift
        ;;
      --failure)
        [ $# -ge 2 ] || die "--failure needs a message"
        failure="$2"
        have_failure=1
        shift 2
        ;;
      --duration)
        [ $# -ge 2 ] || die "--duration needs a value"
        duration="$2"
        shift 2
        ;;
      -h | --help)
        usage
        exit 0
        ;;
      *)
        usage >&2
        die "unknown argument: $1"
        ;;
    esac
  done

  [ -n "$url" ] || die "--url is required"
  [ -n "$token_file" ] || die "--token-file is required"
  if [ "$success" = "1" ] && [ "$have_failure" = "1" ]; then
    die "choose either --success or --failure, not both"
  fi
  if [ "$success" != "1" ] && [ "$have_failure" != "1" ]; then
    die "one of --success or --failure is required"
  fi
  [ -r "$token_file" ] || die "token file is not readable: $token_file"
  local token
  token="$(tr -d '\r\n' <"$token_file")"
  [ -n "$token" ] || die "token file is empty: $token_file"
  command -v curl >/dev/null 2>&1 || die "missing required tool: curl"

  local args=(
    --config -
    --fail
    --silent
    --show-error
    --max-time 15
    --request POST
    --url "$url"
    --url-query "success=$([ "$success" = "1" ] && printf true || printf false)"
  )
  if [ "$success" = "1" ]; then
    if [ -n "$duration" ]; then
      # --url-query URL-encodes the value; pass the raw text.
      args+=(--url-query "duration=${duration}")
    fi
  else
    args+=(--url-query "error=${failure}")
  fi

  printf 'header = "Authorization: Bearer %s"\n' "$token" |
    curl "${args[@]}"
}

main "$@"
