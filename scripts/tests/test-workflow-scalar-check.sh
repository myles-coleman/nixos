#!/usr/bin/env bash
#
# Tests for scripts/workflow-scalar-check.sh.
#
# The checker exists because a plain `run:` scalar folds a backslash continuation
# into an escaped space: the shell receives one argument with a leading space and
# the step does the wrong thing. These cases pin the two shapes that break, the
# shapes that are fine, and the anti-vacuity rule (finding no `run:` at all is a
# failure, not a pass).
#
# Usage: scripts/tests/test-workflow-scalar-check.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
CHECK="$ROOT/scripts/workflow-scalar-check.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "${TMP}"' EXIT

TOTAL=10
n=0
failures=0
ok() { n=$((n + 1)); printf 'PASS %s/%s - %s\n' "$n" "$TOTAL" "$1"; }
no() { n=$((n + 1)); failures=$((failures + 1)); printf 'FAIL %s/%s - %s\n' "$n" "$TOTAL" "$1"; }

# run_case LABEL WANT WORKFLOW
run_case() {
  local label="$1" want="$2" body="$3" rc=0
  mkdir -p "${TMP}/wf"
  printf '%s\n' "$body" > "${TMP}/wf/test.yml"
  "$CHECK" "${TMP}/wf" >/dev/null 2>&1 || rc=$?
  [ "$rc" -eq "$want" ] && ok "$label" || no "$label (exit $rc, want $want)"
}

run_case "a block scalar is safe" 0 'jobs:
  a:
    steps:
      - run: |
          ./tool.sh \
            --flag value'

run_case "a single-line command is safe" 0 'jobs:
  a:
    steps:
      - run: nix flake check'

run_case "a plain run: ending in a backslash is rejected" 1 'jobs:
  a:
    steps:
      - run: ./tool.sh \'

run_case "a plain run: continuing on the next line is rejected" 1 'jobs:
  a:
    steps:
      - run: ./tool.sh
          --flag value'

run_case "a comment does not rescue a folded scalar" 1 'jobs:
  a:
    steps:
      - run: ./tool.sh
          # still a continuation
          --flag value'

run_case "a following sibling key is not a continuation" 0 'jobs:
  a:
    steps:
      - run: nix flake check
        name: after'

run_case "a file with no run: block is not a pass" 2 'jobs:
  a:
    steps:
      - uses: actions/checkout@v6.0.2'

# The repository's own workflows must pass, and the scan must have seen blocks.
rc=0
out="$("$CHECK" 2>&1)" || rc=$?
[ "$rc" -eq 0 ] && ok "the repository workflows are clean" || no "the repository workflows are clean"
if printf '%s' "$out" | grep -qE '^workflow-scalar-check: [1-9][0-9]* run: block'; then
  ok "the repository scan found run: blocks"
else
  no "the repository scan found run: blocks"
fi

# A folded scalar names the offending line.
mkdir -p "${TMP}/one"
printf '%s\n' 'jobs:
  a:
    steps:
      - run: ./tool.sh
          --flag value' > "${TMP}/one/test.yml"
out="$("$CHECK" "${TMP}/one" 2>&1)" || true
if printf '%s' "$out" | grep -q 'test\.yml:4'; then
  ok "a folded scalar names the offending line"
else
  no "a folded scalar names the offending line"
fi

if [ "$failures" -ne 0 ]; then
  printf '\n%d assertion(s) failed\n' "$failures" >&2
  exit 1
fi
printf '\nall %s assertions passed\n' "$TOTAL"
