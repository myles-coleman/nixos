#!/usr/bin/env bash
#
# Tests for scripts/ci-pr-comment.sh, against a fake gh on PATH.
#
# The behaviour worth pinning is idempotency: a second workflow run must edit the
# comment it posted last time, not stack another. The marker must survive both
# callers: a body rendered by ci-closure-report.sh (no marker yet) and a body
# from before the switch (marker already first) must both end up with exactly one.
#
# Usage: scripts/tests/test-ci-pr-comment.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
SCRIPT="$ROOT/scripts/ci-pr-comment.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "${TMP}"' EXIT

BIN="${TMP}/bin"
GH_LOG="${TMP}/gh.log"
mkdir -p "$BIN"
cat > "${BIN}/gh" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "${GH_LOG:?}"
for arg in "$@"; do
  case "$arg" in
    body=*) printf '%s' "${arg#body=}" > "${GH_BODY_FILE:?}" ;;
  esac
done
case " $* " in
  *" --jq "*)
    [ -n "${GH_EXISTING:-}" ] && printf '%s\n' "${GH_EXISTING}"
    exit 0
    ;;
esac
exit 0
EOF
chmod +x "${BIN}/gh"

TOTAL=10
n=0
fail() { printf 'FAIL %s/%s - %s\n' "$1" "$TOTAL" "$2" >&2; exit 1; }
pass() { printf 'PASS %s/%s - %s\n' "$1" "$TOTAL" "$2"; }

MARK='<!-- nixos-diff -->'
BODY="${TMP}/body.md"

# invoke <existing_id> <body_file> [extra args...] ; sets OUT and RC
invoke() {
  local existing="$1" file="$2"; shift 2
  : > "$GH_LOG"
  : > "${TMP}/gh-body"
  RC=0
  OUT="$(env -u PR -u GITHUB_REPOSITORY \
    GH_LOG="$GH_LOG" GH_BODY_FILE="${TMP}/gh-body" GH_EXISTING="$existing" \
    PATH="${BIN}:${PATH}" \
    "$SCRIPT" --marker "$MARK" --body-file "$file" --pr 7 --repo o/r "$@" 2>&1)" || RC=$?
}

log() { cat "$GH_LOG"; }

printf '## NixOS Config Diff\n\nbody line\n' > "$BODY"
invoke 42 "$BODY"
n=$((n + 1))
[ "$RC" -eq 0 ] || fail "$n" "an update exits 0 (got $RC: $OUT)"
pass "$n" "an update exits 0"

n=$((n + 1))
printf '%s' "$(log)" | grep -q -- '-X PATCH repos/o/r/issues/comments/42' \
  || fail "$n" "an existing comment is patched"
pass "$n" "an existing comment is patched"

n=$((n + 1))
if printf '%s' "$(log)" | grep -q -- '-X POST'; then
  fail "$n" "an update does not post a second comment"
fi
pass "$n" "an update does not post a second comment"

n=$((n + 1))
[ "$(head -1 "${TMP}/gh-body")" = "$MARK" ] || fail "$n" "the marker is prepended to a bare body"
pass "$n" "the marker is prepended to a bare body"

printf '%s\n%s\n' "$MARK" '## NixOS Config Diff' > "$BODY"
invoke 42 "$BODY"
n=$((n + 1))
markers="$(awk -v m="$MARK" '$0 == m' "${TMP}/gh-body" | wc -l | tr -d ' ')"
[ "$markers" = "1" ] || fail "$n" "a body that already starts with the marker is not doubled (found $markers)"
pass "$n" "a body that already starts with the marker is not doubled"

invoke "" "$BODY"
n=$((n + 1))
printf '%s' "$OUT" | grep -q 'created comment' || fail "$n" "no existing comment creates one"
pass "$n" "no existing comment creates one"

n=$((n + 1))
printf '%s' "$(log)" | grep -q -- '-X POST repos/o/r/issues/7/comments' \
  || fail "$n" "creation posts to the issue"
pass "$n" "creation posts to the issue"

n=$((n + 1))
: > "${TMP}/empty.md"
invoke "" "${TMP}/empty.md"
[ "$RC" -eq 1 ] || fail "$n" "an empty body file exits 1 (got $RC)"
pass "$n" "an empty body file exits 1"

n=$((n + 1))
invoke "" "${TMP}/missing.md"
[ "$RC" -eq 1 ] || fail "$n" "a missing body file exits 1 (got $RC)"
pass "$n" "a missing body file exits 1"

n=$((n + 1))
RC=0
OUT="$(env -u PR -u GITHUB_REPOSITORY PATH="${BIN}:${PATH}" \
  "$SCRIPT" --marker "$MARK" --body-file "$BODY" --repo o/r 2>&1)" || RC=$?
[ "$RC" -eq 2 ] || fail "$n" "a missing PR exits 2 (got $RC)"
pass "$n" "a missing PR exits 2"

printf '\nall %s assertions passed\n' "$TOTAL"
