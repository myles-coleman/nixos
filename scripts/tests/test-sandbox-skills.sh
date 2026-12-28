#!/usr/bin/env bash
# test-sandbox-skills.sh — verify the vendored ai-skills snapshot (spec 35).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="${SANDBOX_TEST_ROOT:-$(cd "$HERE/../.." && pwd)}"
DEST="$ROOT/images/opencode-sandbox/skills"
MANIFEST="$ROOT/images/opencode-sandbox/skills-source.json"
SHAFILE="$ROOT/images/opencode-sandbox/skills.sha256"
DOCKERFILE="$ROOT/images/opencode-sandbox/Dockerfile"
CHECK_TOOLS="$ROOT/images/opencode-sandbox/check-tools.sh"
PASS=0

pass() { PASS=$((PASS + 1)); printf 'PASS %s\n' "$*"; }
fail() { printf 'FAIL %s\n' "$*" >&2; exit 1; }

[ -d "$DEST" ] || fail "skills snapshot missing"
[ -f "$MANIFEST" ] || fail "skills-source.json missing"
[ -f "$SHAFILE" ] || fail "skills.sha256 missing"

count="$(find "$DEST" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' ')"
[ "$count" -eq 18 ] || fail "skill directory count = $count, want 18"
pass "18 skill directories present"

python3 - "$MANIFEST" <<'PY' || fail "invalid skills-source.json"
import json, sys
d = json.load(open(sys.argv[1]))
assert d.get("skillCount") == 18, d
assert len(d.get("sourceCommit", "")) == 40, d
assert d.get("sourceRepo"), d
PY
pass "manifest records source repo/commit and 18 skills"

(cd "$DEST" && sha256sum -c "$SHAFILE" >/dev/null) || fail "snapshot checksum mismatch"
pass "snapshot matches skills.sha256"

grep -qF 'COPY skills/ /etc/opencode/skills/' "$DOCKERFILE" || fail "Dockerfile does not copy skills"
grep -qE 'chmod (a-w|0555)' "$DOCKERFILE" || fail "Dockerfile does not mark skills read-only"
pass "Dockerfile bakes skills read-only into /etc/opencode/skills"

grep -qF 'expected_skills' "$CHECK_TOOLS" || fail "check-tools.sh has no skills assertion"
grep -qF 'skill_count' "$CHECK_TOOLS" || fail "check-tools.sh does not count skills"
pass "check-tools.sh checks the 18 read-only skills"

printf 'OK: %d skill snapshot checks passed\n' "$PASS"
