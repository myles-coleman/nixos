#!/usr/bin/env bash
# ci-closure-report.sh — render the PR closure-diff comment from a status dir.
#
# The closure-diff job builds both closures, writes one status file and one diff
# file per host into a scratch directory, then renders Markdown. The rendering is
# the part worth testing: it decides the counts, the truncation, and what a
# missing or failed base build looks like on the pull request.
#
# Reads:
#   <dir>/status-<host>   one of changed, no-changes, build-failed,
#                         base-build-failed (anything else renders as unknown)
#   <dir>/diff-<host>.txt "+ name" / "- name" lines, for a changed host
#
# Usage:
#   scripts/ci-closure-report.sh <dir> <base-ref> <host>...
#   scripts/ci-closure-report.sh --help
#
# Writes the Markdown body on stdout, without the sticky-comment marker; the
# caller adds it. Exit 0 always: a report is never a gate.
set -euo pipefail

usage() {
  awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' \
    "${BASH_SOURCE[0]}"
}

case "${1:-}" in
  -h|--help) usage; exit 0 ;;
esac

if [ "$#" -lt 3 ]; then
  printf 'ci-closure-report: usage: ci-closure-report.sh <dir> <base-ref> <host>...\n' >&2
  exit 2
fi

dir="$1"
base="$2"
shift 2

[ -d "$dir" ] || { printf 'ci-closure-report: not a directory: %s\n' "$dir" >&2; exit 2; }

echo '## NixOS Config Diff'
echo ''
echo "Base: \`${base}\` built in CI. No host access."
echo ''

for host in "$@"; do
  status="$(cat "${dir}/status-${host}" 2>/dev/null || echo unknown)"
  case "$status" in
    changed)
      added_count="$(grep -c '^+ ' "${dir}/diff-${host}.txt" || true)"
      removed_count="$(grep -c '^- ' "${dir}/diff-${host}.txt" || true)"
      echo "### ${host} — ${added_count} added, ${removed_count} removed"
      echo ''
      echo '```diff'
      lines="$(wc -l < "${dir}/diff-${host}.txt")"
      if [ "$lines" -gt 80 ]; then
        head -80 "${dir}/diff-${host}.txt"
        echo "... and $((lines - 80)) more packages"
      else
        cat "${dir}/diff-${host}.txt"
      fi
      echo '```'
      echo ''
      ;;
    no-changes)
      echo "### ${host} — no changes"
      echo ''
      ;;
    base-build-failed)
      echo "### ${host} — base build failed, diff skipped"
      echo ''
      ;;
    build-failed)
      echo "### ${host} — PR build failed"
      echo ''
      ;;
    *)
      echo "### ${host} — unknown status"
      echo ''
      ;;
  esac
done
