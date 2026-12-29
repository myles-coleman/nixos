#!/usr/bin/env bash
set -euo pipefail

# vaultwarden-backup-watchdog.sh - alert when the Vaultwarden backup is stale.
#
# The daily timer writes last-manifest.txt on success. This watchdog runs hourly
# and pushes a Gatus failure when that manifest is missing or older than
# MAX_AGE_SECONDS (26h by default), so a failed or silently skipped backup
# alerts through Gatus/Discord without waiting for the 26h Gatus heartbeat
# poll to line up. A fresh manifest does nothing; the backup service itself
# pushes success=true after each successful run.

MANIFEST_FILE="${MANIFEST_FILE:-/var/lib/vaultwarden-backups/last-manifest.txt}"
MAX_AGE_SECONDS="${MAX_AGE_SECONDS:-93600}"
NOW_EPOCH="${NOW_EPOCH:-$(date +%s)}"
GATUS_PUSH_SCRIPT="${GATUS_PUSH_SCRIPT:-}"
GATUS_PUSH_URL="${GATUS_PUSH_URL:-}"
GATUS_PUSH_TOKEN_FILE="${GATUS_PUSH_TOKEN_FILE:-}"

reason=""
if [ -f "$MANIFEST_FILE" ]; then
  mtime="$(stat -c %Y "$MANIFEST_FILE")"
  age=$((NOW_EPOCH - mtime))
  if [ "$age" -le "$MAX_AGE_SECONDS" ]; then
    echo "vaultwarden-backup-watchdog: fresh manifest (${age}s <= ${MAX_AGE_SECONDS}s)"
    exit 0
  fi
  reason="no fresh Vaultwarden backup for ${age}s (threshold ${MAX_AGE_SECONDS}s)"
else
  reason="Vaultwarden backup manifest is missing: ${MANIFEST_FILE}"
fi

if [ -z "$GATUS_PUSH_SCRIPT" ] || [ -z "$GATUS_PUSH_URL" ] || [ -z "$GATUS_PUSH_TOKEN_FILE" ]; then
  echo "vaultwarden-backup-watchdog: stale backup but Gatus push is not configured: ${reason}" >&2
  exit 1
fi

echo "vaultwarden-backup-watchdog: ${reason}" >&2
exec "$GATUS_PUSH_SCRIPT" \
  --url "$GATUS_PUSH_URL" \
  --token-file "$GATUS_PUSH_TOKEN_FILE" \
  --failure "$reason"
