#!/usr/bin/env bash
# sync-sandbox-skills.sh — vendor a pinned ai-skills snapshot into the sandbox image.
#
# The sandbox image CI checks out only the nixos repository, so the private
# ai-skills catalog is vendored as a pinned snapshot rather than fetched at build
# time. Run this from the nixos repository root after updating ai-skills; commit
# the snapshot, skills-source.json, and skills.sha256 together.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="${AI_SKILLS_DIR:-$HOME/ai-skills}"
DEST="$ROOT/images/opencode-sandbox/skills"

[ -d "$SRC/skills" ] || { echo "sync-sandbox-skills: missing $SRC/skills" >&2; exit 1; }
commit="$(git -C "$SRC" rev-parse HEAD)"
repo="$(git -C "$SRC" remote get-url origin 2>/dev/null || echo "$SRC")"

rm -rf "$DEST"
mkdir -p "$DEST"
cp -a "$SRC/skills/." "$DEST/"

(
  cd "$DEST"
  find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum
) > "$ROOT/images/opencode-sandbox/skills.sha256"

cat > "$ROOT/images/opencode-sandbox/skills-source.json" <<EOF
{
  "sourceRepo": "$repo",
  "sourceCommit": "$commit",
  "skillCount": $(find "$DEST" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' ')
}
EOF

echo "synced $(find "$DEST" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' ') skills from $commit"
