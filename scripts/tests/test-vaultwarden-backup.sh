#!/usr/bin/env bash
#
# Tests for scripts/vaultwarden-backup.sh and its homelab wiring.
#
# The suite is offline: sqlite3, age and aws are stubbed under $TMP/bin, so no
# vault data, age key, AWS credential or network is touched. It exercises the
# backup/verify/upload/prune contract and the refusal guards, then checks the
# homelab systemd/sops wiring statically.
#
# Usage: scripts/tests/test-vaultwarden-backup.sh
set -euo pipefail
# CI sets CI=true, which the script's backup guard intentionally refuses. The
# guard has its own assertion below; the other cases run as a local operator.
unset CI

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
SCRIPT="$ROOT/scripts/vaultwarden-backup.sh"
MODULE="$ROOT/hosts/homelab/modules/vaultwarden-backup.nix"
HOST="$ROOT/hosts/homelab/default.nix"

TOTAL=23
n=0
fail() { printf 'FAIL %s/%s - %s\n' "$1" "$TOTAL" "$2" >&2; exit 1; }
pass() { printf 'PASS %s/%s - %s\n' "$n" "$TOTAL" "$2"; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
STUBBIN="$TMP/bin"
CAPTURE="$TMP/capture"
mkdir -p "$STUBBIN" "$CAPTURE"
export CAPTURE
export PATH="$STUBBIN:$PATH"

cat >"$STUBBIN/sqlite3" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
db="$1"
cmd="$2"
case "$cmd" in
  .backup*)
    path="${cmd#*\'}"
    path="${path%\'}"
    if [ "${FAKE_SQLITE_INTEGRITY:-ok}" = "corrupt" ]; then
      printf 'corrupt\n' >"$path"
    else
      printf 'snapshot-of-%s\n' "$(basename "$db")" >"$path"
    fi
    ;;
  PRAGMA*)
    if grep -q '^corrupt' "$db"; then
      echo corrupt
    else
      echo ok
    fi
    ;;
  *)
    echo "fake sqlite3: unexpected arguments: $*" >&2
    exit 2
    ;;
esac
EOF

cat >"$STUBBIN/age" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
mode="encrypt"
out=""
input=""
while [ $# -gt 0 ]; do
  case "$1" in
    --recipient | --identity)
      shift 2
      ;;
    --decrypt)
      mode="decrypt"
      shift
      ;;
    --output)
      out="$2"
      shift 2
      ;;
    *)
      input="$1"
      shift
      ;;
  esac
done
[ -n "$out" ] || {
  echo "fake age: missing --output" >&2
  exit 2
}
printf '%s\n' "$mode" >>"$CAPTURE/age.modes"
if [ "$mode" = "decrypt" ]; then
  cp "$input" "$out"
else
  cat >"$out"
fi
EOF

cat >"$STUBBIN/age-keygen" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
out=""
while [ $# -gt 0 ]; do
  case "$1" in
    --output)
      out="$2"
      shift 2
      ;;
    *)
      shift
      ;;
  esac
done
cat >"$out" <<'KEY'
# public key: age1selftest000000000000000000000000000000000000000000000000
AGE-SECRET-KEY-SELFTEST
KEY
EOF

cat >"$STUBBIN/aws" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >>"$CAPTURE/aws.args"
printf '%s:%s\n' "${AWS_ACCESS_KEY_ID:-<unset>}" "${AWS_SECRET_ACCESS_KEY:-<unset>}" >>"$CAPTURE/aws.env"
if [ "${FAKE_AWS_FAIL:-0}" = "1" ]; then
  exit 1
fi
EOF

cat >"$STUBBIN/curl" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >>"$CAPTURE/curl.args"
cat >>"$CAPTURE/curl.stdin"
if [ "${FAKE_CURL_FAIL:-0}" = "1" ]; then
  exit 22
fi
EOF

chmod +x "$STUBBIN/sqlite3" "$STUBBIN/age" "$STUBBIN/age-keygen" "$STUBBIN/aws" "$STUBBIN/curl"
TOKEN_FILE="$TMP/gatus-token"
printf 'gatus-test-token\n' >"$TOKEN_FILE"
GATUS_URL="https://status.example/api/v1/endpoints/system_vaultwarden-backup/external"

make_data() { # dest
  local d="$1"
  mkdir -p "$d/attachments" "$d/sends" "$d/icon_cache"
  printf 'live-db\n' >"$d/db.sqlite3"
  printf 'attachment\n' >"$d/attachments/a.bin"
  printf 'send\n' >"$d/sends/s.bin"
  printf 'key\n' >"$d/rsa_key.pem"
  printf 'config\n' >"$d/config.json"
  printf 'cache\n' >"$d/icon_cache/icon.png"
}

# 1. Syntax and executable bit.
n=$((n + 1))
for helper in "$SCRIPT" "$ROOT/scripts/gatus-push.sh" "$ROOT/scripts/vaultwarden-backup-watchdog.sh"; do
  [ -x "$helper" ] || fail "$n" "$helper is not executable"
  bash -n "$helper" || fail "$n" "$helper has a syntax error"
done
pass "$n" "scripts are executable and parse"
grep -q '^vaultwarden-backup.sh' <("$SCRIPT" --help) || fail "$n" "script --help did not print usage"
grep -q '^gatus-push.sh' <("$ROOT/scripts/gatus-push.sh" --help) || fail "$n" "gatus-push --help did not print usage"

# 2. Local backup: consistent snapshot, manifest and artifact mode.
DATA="$TMP/data"
OUT="$TMP/out1"
make_data "$DATA"
mkdir -p "$OUT"
chmod 700 "$OUT"
env -u HOME "$SCRIPT" --data-dir "$DATA" --out-dir "$OUT" --recipient age1test >"$TMP/out.txt" 2>"$TMP/err.txt" ||
  fail "$((n + 1))" "local backup failed: $(cat "$TMP/err.txt")"
n=$((n + 1))
ART="$(find "$OUT" -maxdepth 1 -type f -name 'vaultwarden-*.tar.age' | head -1)"
[ -n "$ART" ] || fail "$n" "no artifact created"
[ "$(stat -c %a "$ART")" = "600" ] || fail "$n" "artifact mode is not 600"
grep -q '^integrity_check: ok$' "$TMP/out.txt" || fail "$n" "manifest missing integrity_check"
grep -q '^s3_object: skipped$' "$TMP/out.txt" || fail "$n" "manifest missing skipped upload marker"
printf '%s\n' "$ART" | grep -q '/vaultwarden-' || fail "$n" "artifact name missing prefix"
pass "$n" "local backup creates a mode-600 encrypted artifact with manifest"

# 3. Archive contents include vault data and exclude icon_cache.
n=$((n + 1))
members="$(tar -tf "$ART")"
for member in ./db.sqlite3 ./attachments/a.bin ./sends/s.bin ./rsa_key.pem ./config.json; do
  printf '%s\n' "$members" | grep -qxF "$member" || fail "$n" "archive missing $member"
done
if printf '%s\n' "$members" | grep -q 'icon_cache'; then
  fail "$n" "archive contains icon_cache"
fi
pass "$n" "archive contains db, attachments, sends, key and config; skips icon_cache"

# 4. Verify mode decrypts, extracts and integrity-checks.
n=$((n + 1))
IDENTITY="$TMP/identity.txt"
printf 'AGE-SECRET-KEY-SELFTEST\n' >"$IDENTITY"
bash "$SCRIPT" --verify "$ART" --identity "$IDENTITY" >"$TMP/verify.out" 2>"$TMP/verify.err" ||
  fail "$n" "verify failed: $(cat "$TMP/verify.err")"
grep -q '^verify: OK$' "$TMP/verify.out" || fail "$n" "verify did not report OK"
grep -q '^database_integrity: ok$' "$TMP/verify.out" || fail "$n" "verify did not report integrity ok"
pass "$n" "verify decrypts and integrity-checks an artifact"

# 5. Credentials are read from _FILE and passed to aws, not argv.
DATA2="$TMP/data2"
OUT2="$TMP/out2"
make_data "$DATA2"
mkdir -p "$OUT2"
chmod 700 "$OUT2"
KEYID="$TMP/keyid"
SECRET="$TMP/secret"
printf 'AKIAFAKE123\n' >"$KEYID"
printf 'secret-value-fake\n' >"$SECRET"
: >"$CAPTURE/aws.args"
: >"$CAPTURE/aws.env"
AWS_ACCESS_KEY_ID_FILE="$KEYID" AWS_SECRET_ACCESS_KEY_FILE="$SECRET" \
  "$SCRIPT" --data-dir "$DATA2" --out-dir "$OUT2" --recipient age1test \
  --s3-uri 's3://bucket/vaultwarden/' --region us-west-1 \
  >"$TMP/upload.out" 2>"$TMP/upload.err" ||
  fail "$((n + 1))" "upload backup failed: $(cat "$TMP/upload.err")"
n=$((n + 1))
grep -q 's3 cp .*s3://bucket/vaultwarden/vaultwarden-.*tar.age --region us-west-1 --only-show-errors' "$CAPTURE/aws.args" ||
  fail "$n" "aws upload command or destination wrong: $(cat "$CAPTURE/aws.args")"
grep -qx 'AKIAFAKE123:secret-value-fake' "$CAPTURE/aws.env" ||
  fail "$n" "aws did not receive credentials from _FILE"
if grep -q 'AKIAFAKE123' "$CAPTURE/aws.args"; then
  fail "$n" "access key leaked into aws argv"
fi
grep -q '^s3_object: s3://bucket/vaultwarden/vaultwarden-' "$TMP/upload.out" ||
  fail "$n" "manifest missing uploaded S3 key"
pass "$n" "S3 upload reads credentials from secret files and records the key"

# 6. Local retention prunes old artifacts only after successful upload.
n=$((n + 1))
OLD="$OUT2/vaultwarden-19700101T000000Z.tar.age"
RECENT="$OUT2/vaultwarden-20990101T000000Z.tar.age"
printf 'old\n' >"$OLD"
printf 'recent\n' >"$RECENT"
touch -t 197001010000 "$OLD"
AWS_ACCESS_KEY_ID_FILE="$KEYID" AWS_SECRET_ACCESS_KEY_FILE="$SECRET" \
  "$SCRIPT" --data-dir "$DATA2" --out-dir "$OUT2" --recipient age1test \
  --s3-uri 's3://bucket/vaultwarden/' >"$TMP/prune.out" 2>"$TMP/prune.err" ||
  fail "$n" "prune backup failed: $(cat "$TMP/prune.err")"
[ ! -e "$OLD" ] || fail "$n" "old local artifact was not pruned"
[ -e "$RECENT" ] || fail "$n" "recent local artifact was pruned"
pass "$n" "local retention prunes old artifacts after upload"

# 7. Failed upload keeps the local artifact and skips pruning.
n=$((n + 1))
OUT3="$TMP/out3"
mkdir -p "$OUT3"
chmod 700 "$OUT3"
OLD3="$OUT3/vaultwarden-19700101T000000Z.tar.age"
printf 'old\n' >"$OLD3"
touch -t 197001010000 "$OLD3"
if AWS_ACCESS_KEY_ID_FILE="$KEYID" AWS_SECRET_ACCESS_KEY_FILE="$SECRET" FAKE_AWS_FAIL=1 \
  "$SCRIPT" --data-dir "$DATA2" --out-dir "$OUT3" --recipient age1test \
  --s3-uri 's3://bucket/vaultwarden/' >"$TMP/failupload.out" 2>"$TMP/failupload.err"; then
  fail "$n" "backup succeeded despite aws failure"
fi
[ -e "$OLD3" ] || fail "$n" "old artifact pruned despite failed upload"
[ "$(find "$OUT3" -maxdepth 1 -type f -name 'vaultwarden-*.tar.age' | wc -l)" -eq 2 ] ||
  fail "$n" "new artifact was not kept after failed upload"
pass "$n" "failed upload keeps new artifact and skips pruning"

# 8. Placeholder credentials are refused before any backup or upload.
n=$((n + 1))
OUT4="$TMP/out4"
mkdir -p "$OUT4"
chmod 700 "$OUT4"
BADKEY="$TMP/badkey"
printf 'REPLACE_WITH_ACCESS_KEY_ID\n' >"$BADKEY"
: >"$CAPTURE/aws.args"
if AWS_ACCESS_KEY_ID_FILE="$BADKEY" AWS_SECRET_ACCESS_KEY_FILE="$SECRET" \
  "$SCRIPT" --data-dir "$DATA2" --out-dir "$OUT4" --recipient age1test \
  --s3-uri 's3://bucket/vaultwarden/' >"$TMP/placeholder.out" 2>"$TMP/placeholder.err"; then
  fail "$n" "backup accepted placeholder credentials"
fi
grep -q 'placeholders' "$TMP/placeholder.err" || fail "$n" "placeholder error message missing"
[ ! -s "$CAPTURE/aws.args" ] || fail "$n" "aws was invoked with placeholder credentials"
[ "$(find "$OUT4" -maxdepth 1 -type f | wc -l)" -eq 0 ] || fail "$n" "artifact created before credential check"
pass "$n" "placeholder credentials are refused"

# 9. Integrity failure aborts and cleans the staging directory.
n=$((n + 1))
OUT5="$TMP/out5"
mkdir -p "$OUT5"
chmod 700 "$OUT5"
if FAKE_SQLITE_INTEGRITY=corrupt \
  "$SCRIPT" --data-dir "$DATA2" --out-dir "$OUT5" --recipient age1test \
  >"$TMP/corrupt.out" 2>"$TMP/corrupt.err"; then
  fail "$n" "backup succeeded on failed integrity_check"
fi
grep -q 'integrity_check' "$TMP/corrupt.err" || fail "$n" "integrity error message missing"
[ "$(find "$OUT5" -mindepth 1 | wc -l)" -eq 0 ] || fail "$n" "staging or artifacts left behind"
pass "$n" "integrity_check failure aborts and cleans up"

# 10. CI guard refuses to run.
n=$((n + 1))
if CI=1 "$SCRIPT" --data-dir "$DATA2" --out-dir "$OUT5" --recipient age1test \
  >"$TMP/ci.out" 2>"$TMP/ci.err"; then
  fail "$n" "script ran with CI set"
fi
grep -q 'refusing to run in CI' "$TMP/ci.err" || fail "$n" "CI guard message missing"
pass "$n" "CI guard refuses"

# 11. Group/world-accessible output directory is refused.
n=$((n + 1))
OPEN="$TMP/open"
mkdir -p "$OPEN"
chmod 777 "$OPEN"
if "$SCRIPT" --data-dir "$DATA2" --out-dir "$OPEN" --recipient age1test \
  >"$TMP/open.out" 2>"$TMP/open.err"; then
  fail "$n" "script wrote into a world-accessible directory"
fi
grep -q 'group/world-accessible' "$TMP/open.err" || fail "$n" "out-dir guard message missing"
pass "$n" "world-accessible output directory is refused"

# 12. Git work tree output directory is refused.
n=$((n + 1))
GITDIR="$TMP/gitrepo"
mkdir -p "$GITDIR"
git -C "$GITDIR" init -q
if "$SCRIPT" --data-dir "$DATA2" --out-dir "$GITDIR/backups" --recipient age1test \
  >"$TMP/git.out" 2>"$TMP/git.err"; then
  fail "$n" "script wrote into a git work tree"
fi
grep -q 'git work tree' "$TMP/git.err" || fail "$n" "git guard message missing"
pass "$n" "git work tree output directory is refused"

# 13. Missing database is refused without creating an artifact.
n=$((n + 1))
EMPTY="$TMP/empty-data"
mkdir -p "$EMPTY"
OUT6="$TMP/out6"
mkdir -p "$OUT6"
chmod 700 "$OUT6"
if "$SCRIPT" --data-dir "$EMPTY" --out-dir "$OUT6" --recipient age1test \
  >"$TMP/nodb.out" 2>"$TMP/nodb.err"; then
  fail "$n" "backup succeeded without db.sqlite3"
fi
grep -q 'vaultwarden database not found' "$TMP/nodb.err" || fail "$n" "missing-db error missing"
[ "$(find "$OUT6" -mindepth 1 | wc -l)" -eq 0 ] || fail "$n" "artifact created without a database"
pass "$n" "missing database is refused"

# 14. Homelab wiring: module imported, timer + sops secrets + S3 target present.
n=$((n + 1))
grep -q '^        ./modules/vaultwarden-backup.nix$' "$HOST" ||
  fail "$n" "homelab default.nix does not import ./modules/vaultwarden-backup.nix"
for needle in \
  'vaultwarden-backup' \
  'vaultwarden_backup_s3_access_key_id' \
  'vaultwarden_backup_s3_secret_access_key' \
  's3://myles-homelab-backups/vaultwarden/' \
  'vaultwarden-backup.sh' \
  'OnCalendar' \
  'Persistent = true'; do
  grep -qF -- "$needle" "$MODULE" || fail "$n" "module missing $needle"
done
grep -qF 'sopsFile = ../../../secrets/hosts/homelab.yaml;' "$MODULE" ||
  fail "$n" "module does not select secrets/hosts/homelab.yaml"
pass "$n" "homelab module is imported and wires timer, sops secrets and S3 target"

# 15. The encrypted homelab secret file exists with placeholders only as ciphertext.
n=$((n + 1))
SECRETS="$ROOT/secrets/hosts/homelab.yaml"
[ -f "$SECRETS" ] || fail "$n" "secrets/hosts/homelab.yaml is missing"
grep -q '^vaultwarden_backup_s3_access_key_id: ENC\[' "$SECRETS" ||
  fail "$n" "access key id is not sops-encrypted"
grep -q '^vaultwarden_backup_s3_secret_access_key: ENC\[' "$SECRETS" ||
  fail "$n" "secret access key is not sops-encrypted"
grep -q '^vaultwarden_backup_gatus_token: ENC\[' "$SECRETS" ||
  fail "$n" "Gatus push token is not sops-encrypted"
if grep -q 'ENC\[' "$SECRETS" && grep -q 'REPLACE_WITH_' "$SECRETS"; then
  # sops leaves encrypted values opaque; plaintext placeholders would be a leak.
  fail "$n" "plaintext placeholder found in secret file"
fi
pass "$n" "homelab sops secret file exists and values are encrypted"

# 16. gatus-push --success sends the bearer token via stdin config and the right query.
n=$((n + 1))
: >"$CAPTURE/curl.args"
: >"$CAPTURE/curl.stdin"
"$ROOT/scripts/gatus-push.sh" --url "$GATUS_URL" --token-file "$TOKEN_FILE" \
  --success --duration 12s >"$TMP/gatus-ok.out" 2>"$TMP/gatus-ok.err" ||
  fail "$n" "gatus-push success failed: $(cat "$TMP/gatus-ok.err")"
grep -q -- '--request POST' "$CAPTURE/curl.args" || fail "$n" "gatus-push did not use POST"
grep -q -- '--url-query success=true' "$CAPTURE/curl.args" || fail "$n" "success=true missing"
grep -q -- '--url-query duration=12s' "$CAPTURE/curl.args" || fail "$n" "duration missing"
grep -q 'Authorization: Bearer gatus-test-token' "$CAPTURE/curl.stdin" ||
  fail "$n" "bearer token not sent through curl config"
if grep -q 'gatus-test-token' "$CAPTURE/curl.args"; then
  fail "$n" "bearer token leaked into curl argv"
fi
pass "$n" "gatus-push success sends POST, query and stdin bearer token"

# 17. gatus-push --failure sends success=false and the error message.
n=$((n + 1))
: >"$CAPTURE/curl.args"
: >"$CAPTURE/curl.stdin"
"$ROOT/scripts/gatus-push.sh" --url "$GATUS_URL" --token-file "$TOKEN_FILE" \
  --failure "no fresh backup in 26h" >"$TMP/gatus-fail.out" 2>"$TMP/gatus-fail.err" ||
  fail "$n" "gatus-push failure failed: $(cat "$TMP/gatus-fail.err")"
grep -q -- '--url-query success=false' "$CAPTURE/curl.args" || fail "$n" "success=false missing"
grep -q 'error=no fresh backup in 26h' "$CAPTURE/curl.args" || fail "$n" "error message missing"
if grep -q 'gatus-test-token' "$CAPTURE/curl.args"; then
  fail "$n" "bearer token leaked into curl argv"
fi
pass "$n" "gatus-push failure sends success=false and error"

# 18. A successful backup pushes success=true to Gatus.
n=$((n + 1))
DATA_PUSH="$TMP/data-push"
OUT_PUSH="$TMP/out-push"
make_data "$DATA_PUSH"
mkdir -p "$OUT_PUSH"
chmod 700 "$OUT_PUSH"
: >"$CAPTURE/curl.args"
: >"$CAPTURE/curl.stdin"
GATUS_PUSH_SCRIPT="$ROOT/scripts/gatus-push.sh" GATUS_PUSH_URL="$GATUS_URL" \
  GATUS_PUSH_TOKEN_FILE="$TOKEN_FILE" \
  "$SCRIPT" --data-dir "$DATA_PUSH" --out-dir "$OUT_PUSH" --recipient age1test \
  >"$TMP/push.out" 2>"$TMP/push.err" ||
  fail "$n" "backup with Gatus push failed: $(cat "$TMP/push.err")"
grep -q -- '--url-query success=true' "$CAPTURE/curl.args" || fail "$n" "success push missing"
grep -q 'Authorization: Bearer gatus-test-token' "$CAPTURE/curl.stdin" ||
  fail "$n" "success push did not send token"
[ "$(find "$OUT_PUSH" -maxdepth 1 -type f -name 'vaultwarden-*.tar.age' | wc -l)" -eq 1 ] ||
  fail "$n" "backup artifact missing"
pass "$n" "successful backup pushes success=true to Gatus"

# 19. A failed Gatus push warns but keeps the backup successful.
n=$((n + 1))
OUT_PUSH_FAIL="$TMP/out-push-fail"
mkdir -p "$OUT_PUSH_FAIL"
chmod 700 "$OUT_PUSH_FAIL"
: >"$CAPTURE/curl.args"
FAKE_CURL_FAIL=1 GATUS_PUSH_SCRIPT="$ROOT/scripts/gatus-push.sh" \
  GATUS_PUSH_URL="$GATUS_URL" GATUS_PUSH_TOKEN_FILE="$TOKEN_FILE" \
  "$SCRIPT" --data-dir "$DATA_PUSH" --out-dir "$OUT_PUSH_FAIL" --recipient age1test \
  >"$TMP/pushfail.out" 2>"$TMP/pushfail.err" ||
  fail "$n" "backup failed when only the Gatus push failed"
grep -q 'warning: Gatus success push failed' "$TMP/pushfail.err" ||
  fail "$n" "push failure warning missing"
[ "$(find "$OUT_PUSH_FAIL" -maxdepth 1 -type f -name 'vaultwarden-*.tar.age' | wc -l)" -eq 1 ] ||
  fail "$n" "backup artifact missing after push failure"
pass "$n" "failed Gatus push warns without failing the backup"

# 20. Watchdog leaves a fresh manifest alone.
n=$((n + 1))
MANIFEST="$TMP/last-manifest.txt"
NOW=200000
touch -d "@$((NOW - 100))" "$MANIFEST"
: >"$CAPTURE/curl.args"
MANIFEST_FILE="$MANIFEST" MAX_AGE_SECONDS=93600 NOW_EPOCH="$NOW" \
  GATUS_PUSH_SCRIPT="$ROOT/scripts/gatus-push.sh" GATUS_PUSH_URL="$GATUS_URL" \
  GATUS_PUSH_TOKEN_FILE="$TOKEN_FILE" \
  "$ROOT/scripts/vaultwarden-backup-watchdog.sh" >"$TMP/wd-fresh.out" 2>"$TMP/wd-fresh.err" ||
  fail "$n" "watchdog failed on a fresh manifest"
[ ! -s "$CAPTURE/curl.args" ] || fail "$n" "watchdog pushed despite fresh manifest"
grep -q 'fresh manifest' "$TMP/wd-fresh.out" || fail "$n" "fresh message missing"
pass "$n" "watchdog accepts a fresh manifest without pushing"

# 21. Watchdog pushes a failure when the manifest is stale.
n=$((n + 1))
touch -d "@$((NOW - 94000))" "$MANIFEST"
: >"$CAPTURE/curl.args"
: >"$CAPTURE/curl.stdin"
MANIFEST_FILE="$MANIFEST" MAX_AGE_SECONDS=93600 NOW_EPOCH="$NOW" \
  GATUS_PUSH_SCRIPT="$ROOT/scripts/gatus-push.sh" GATUS_PUSH_URL="$GATUS_URL" \
  GATUS_PUSH_TOKEN_FILE="$TOKEN_FILE" \
  "$ROOT/scripts/vaultwarden-backup-watchdog.sh" >"$TMP/wd-stale.out" 2>"$TMP/wd-stale.err" ||
  fail "$n" "watchdog failed to push stale manifest: $(cat "$TMP/wd-stale.err")"
grep -q -- '--url-query success=false' "$CAPTURE/curl.args" || fail "$n" "stale push did not fail"
grep -q 'error=no fresh Vaultwarden backup' "$CAPTURE/curl.args" ||
  fail "$n" "stale error message missing"
pass "$n" "watchdog pushes failure for a stale manifest"

# 22. Watchdog pushes a failure when the manifest is missing.
n=$((n + 1))
: >"$CAPTURE/curl.args"
: >"$CAPTURE/curl.stdin"
MANIFEST_FILE="$TMP/absent-manifest" MAX_AGE_SECONDS=93600 NOW_EPOCH="$NOW" \
  GATUS_PUSH_SCRIPT="$ROOT/scripts/gatus-push.sh" GATUS_PUSH_URL="$GATUS_URL" \
  GATUS_PUSH_TOKEN_FILE="$TOKEN_FILE" \
  "$ROOT/scripts/vaultwarden-backup-watchdog.sh" >"$TMP/wd-missing.out" 2>"$TMP/wd-missing.err" ||
  fail "$n" "watchdog failed to push missing manifest: $(cat "$TMP/wd-missing.err")"
grep -q -- '--url-query success=false' "$CAPTURE/curl.args" || fail "$n" "missing push did not fail"
grep -q 'error=Vaultwarden backup manifest is missing' "$CAPTURE/curl.args" ||
  fail "$n" "missing error message missing"
pass "$n" "watchdog pushes failure for a missing manifest"

# 23. Module wires OnFailure, watchdog, Gatus URL/token and timers.
n=$((n + 1))
for needle in \
  'vaultwarden_backup_gatus_token' \
  'GATUS_PUSH_URL' \
  'GATUS_PUSH_TOKEN_FILE' \
  'system_vaultwarden-backup' \
  'gatus-push.sh' \
  'vaultwarden-backup-watchdog.sh' \
  'vaultwarden-backup-watchdog' \
  'OnCalendar = "hourly"' \
  'onFailure = ["vaultwarden-backup-failure.service"]'; do
  grep -qF -- "$needle" "$MODULE" || fail "$n" "module missing $needle"
done
pass "$n" "module wires Gatus push, OnFailure notifier and hourly watchdog"

printf '\nall %s assertions passed\n' "$TOTAL"
