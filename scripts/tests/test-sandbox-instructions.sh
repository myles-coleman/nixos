#!/usr/bin/env bash
# test-sandbox-instructions.sh — verify the sandbox AGENTS.md contract (spec 35).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="${SANDBOX_TEST_ROOT:-$(cd "$HERE/../.." && pwd)}"
AGENTS="$ROOT/images/opencode-sandbox/AGENTS.md"
PASS=0

pass() { PASS=$((PASS + 1)); printf 'PASS %s\n' "$*"; }
fail() { printf 'FAIL %s\n' "$*" >&2; exit 1; }

[ -f "$AGENTS" ] || fail "missing $AGENTS"

for repo in nixos homelab-cluster homelab-terraform ai-artifacts-vault game-panel game-proxies mexico-trip; do
  grep -qF "/home/agent/$repo" "$AGENTS" || fail "missing workspace path for $repo"
done
pass "AGENTS lists all seven repository workspace paths"

for tool in nix tofu terragrunt gh kubectl vault-write agent-worktree; do
  grep -qF "\`$tool\`" "$AGENTS" || fail "missing absent-tool notice for $tool"
done
pass "AGENTS lists all absent skill tools"

grep -qF 'BASE_COMMIT=$(git rev-parse HEAD)' "$AGENTS" || fail "missing seeded-clone base-commit command"
grep -qF 'X-Bundle-Commit' "$AGENTS" || fail "missing synthetic bundle X-Bundle-Commit instruction"
grep -qiF 'never use `git rev-parse HEAD`' "$AGENTS" || fail "missing synthetic bundle HEAD warning"
pass "AGENTS documents both base-commit paths"

grep -qF 'opencode.ai' "$AGENTS" || fail "AGENTS does not describe opencode.ai allowlist"
if grep -qiF 'no internet at all' "$AGENTS"; then fail "AGENTS still has stale no-internet-at-all claim"; fi
grep -qiF 'no DNS' "$AGENTS" || fail "AGENTS does not preserve no-DNS statement"
pass "AGENTS has updated network truth and no stale no-internet claim"

grep -qF '/home/agent/.agents/skills' "$AGENTS" || fail "AGENTS does not name operator-seeded skills path"
grep -qiF 'MCP' "$AGENTS" || fail "AGENTS does not state no MCP servers"
pass "AGENTS documents seeded skills and no MCP"

grep -qF '/v1/repos/<repo>/prs/<slug>/checks' "$AGENTS" || fail "AGENTS does not document CI checks endpoint"
grep -qF '"update": true' "$AGENTS" || fail "AGENTS does not document PR update mode"
grep -qF '"slug": "<short-slug>"' "$AGENTS" || fail "AGENTS does not require a stable slug"
grep -qF 'link the draft PR' "$AGENTS" || fail "AGENTS does not require linking the opened PR"
grep -qF 'pr.url' "$AGENTS" || fail "AGENTS does not explain how to obtain the PR URL"
pass "AGENTS documents own-PR CI checks, fast-forward updates, and PR linking"

printf 'OK: %d instruction checks passed\n' "$PASS"
