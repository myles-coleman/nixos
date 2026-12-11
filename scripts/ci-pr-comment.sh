#!/usr/bin/env bash
# ci-pr-comment.sh — create or update one sticky pull-request comment.
#
# The diff comment job runs on every completed PR build. Posting a new comment
# each time buried the discussion, so the first comment whose body starts with
# the marker is edited in place and nothing is created while one exists.
#
# The marker is prepended when the body does not already start with it, so a
# body rendered before this script existed (the first run after the switch)
# keeps one marker instead of gaining a second.
#
# Usage:
#   scripts/ci-pr-comment.sh --marker MARKER --body-file FILE [--pr N] [--repo OWNER/NAME]
#   scripts/ci-pr-comment.sh --help
#
# --pr and --repo default to $PR and $GITHUB_REPOSITORY. GH_TOKEN must be in the
# environment for gh api to authenticate.
#
# Exit: 0 when the comment was created or updated; 2 on a usage error; 1 when gh
# fails. A missing or empty body file is an error rather than a blank comment.
set -euo pipefail

usage() {
  awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' \
    "${BASH_SOURCE[0]}"
}

die() { printf 'ci-pr-comment: %s\n' "$*" >&2; exit 1; }
die_usage() { printf 'ci-pr-comment: %s\n' "$*" >&2; usage >&2; exit 2; }

marker=""
body_file=""
pr="${PR:-}"
repo="${GITHUB_REPOSITORY:-}"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --marker)
      [ "$#" -ge 2 ] || die_usage "--marker needs a value"
      marker="$2"; shift 2 ;;
    --body-file)
      [ "$#" -ge 2 ] || die_usage "--body-file needs a value"
      body_file="$2"; shift 2 ;;
    --pr)
      [ "$#" -ge 2 ] || die_usage "--pr needs a value"
      pr="$2"; shift 2 ;;
    --repo)
      [ "$#" -ge 2 ] || die_usage "--repo needs a value"
      repo="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) die_usage "unknown argument '$1'" ;;
  esac
done

[ -n "$marker" ] || die_usage "--marker is required"
[ -n "$body_file" ] || die_usage "--body-file is required"
[ -n "$pr" ] || die_usage "no pull request: pass --pr or set PR"
[ -n "$repo" ] || die_usage "no repository: pass --repo or set GITHUB_REPOSITORY"

case "$marker" in
  *$'\n'*) die_usage "--marker must be a single line" ;;
esac

[ -f "$body_file" ] || die "body file not found: $body_file"
[ -s "$body_file" ] || die "body file is empty: $body_file"
command -v gh >/dev/null 2>&1 || die "gh is required but not on PATH"

body="$(cat "$body_file")"
if [ "${body#"$marker"}" = "$body" ]; then
  body="${marker}"$'\n'"${body}"
fi

# gh's --jq is a program with no argument channel, so the marker is escaped into
# the expression. Quotes and backslashes are enough for the HTML-comment markers
# this is used with; a newline is rejected above.
jq_marker="${marker//\\/\\\\}"
jq_marker="${jq_marker//\"/\\\"}"

existing="$(gh api "repos/${repo}/issues/${pr}/comments" \
  --paginate \
  --jq ".[] | select(.body | startswith(\"${jq_marker}\")) | .id" \
  | head -1)"

if [ -n "$existing" ]; then
  gh api -X PATCH "repos/${repo}/issues/comments/${existing}" \
    -f body="$body" >/dev/null
  printf 'updated comment %s\n' "$existing"
else
  gh api -X POST "repos/${repo}/issues/${pr}/comments" \
    -f body="$body" >/dev/null
  printf 'created comment\n'
fi
