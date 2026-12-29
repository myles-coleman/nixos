#!/usr/bin/env bash
set -euo pipefail
umask 077

# vaultwarden-backup.sh - take a restorable, encrypted backup of Vaultwarden.
#
# The live data directory contains a SQLite database in WAL mode, attachments,
# Sends and the JWT signing key. Copying `db.sqlite3` while Vaultwarden runs can
# produce an inconsistent snapshot, so this script takes an online snapshot with
# the SQLite backup API, checks it with PRAGMA integrity_check, archives the
# snapshot alongside the other data, encrypts the archive with age, and uploads
# it to S3 when S3_URI is set.
#
# Usage:
#   scripts/vaultwarden-backup.sh                              # take a backup
#   scripts/vaultwarden-backup.sh --verify <artifact>           # prove it restores
#   scripts/vaultwarden-backup.sh --self-test                  # no server needed
#
# Environment overrides:
#   DATA_DIR             Vaultwarden data directory (default /home/bee/vaultwarden/data)
#   OUT_DIR              local artifact directory   (default /var/lib/vaultwarden-backups)
#   AGE_RECIPIENT        age recipient to encrypt to (required; or --recipient)
#   S3_URI               destination prefix, e.g. s3://bucket/vaultwarden/ (optional)
#   AWS_REGION           AWS region for S3          (default us-west-1)
#   AWS_ACCESS_KEY_ID    S3 credentials, or set AWS_ACCESS_KEY_ID_FILE
#   AWS_SECRET_ACCESS_KEY                      or set AWS_SECRET_ACCESS_KEY_FILE
#   LOCAL_RETENTION_DAYS prune local artifacts older than this after upload (default 14)
#   AGE_IDENTITY         age identity for --verify (default $HOME/.config/sops/age/keys.txt)
#   MANIFEST_OUT         also write the manifest here (optional; or --manifest-out)
#   GATUS_PUSH_URL       Gatus external endpoint URL to push success=true (optional)
#   GATUS_PUSH_TOKEN_FILE  bearer token file for GATUS_PUSH_URL (required when URL is set)
#   GATUS_PUSH_SCRIPT    path to gatus-push.sh (required when GATUS_PUSH_URL is set)

DATA_DIR="${DATA_DIR:-/home/bee/vaultwarden/data}"
OUT_DIR="${OUT_DIR:-/var/lib/vaultwarden-backups}"
AGE_RECIPIENT="${AGE_RECIPIENT:-}"
S3_URI="${S3_URI:-}"
AWS_REGION="${AWS_REGION:-us-west-1}"
LOCAL_RETENTION_DAYS="${LOCAL_RETENTION_DAYS:-14}"
AGE_IDENTITY="${AGE_IDENTITY:-${HOME:-/root}/.config/sops/age/keys.txt}"
MANIFEST_OUT="${MANIFEST_OUT:-}"
VERIFY_ARTIFACT="${VERIFY_ARTIFACT:-}"
GATUS_PUSH_URL="${GATUS_PUSH_URL:-}"
GATUS_PUSH_TOKEN_FILE="${GATUS_PUSH_TOKEN_FILE:-}"
GATUS_PUSH_SCRIPT="${GATUS_PUSH_SCRIPT:-}"

SCRIPT_PATH="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

usage() {
  cat <<'EOF'
vaultwarden-backup.sh - encrypted, restorable snapshots of Vaultwarden

Usage:
  scripts/vaultwarden-backup.sh [options]
  scripts/vaultwarden-backup.sh --verify <artifact>
  scripts/vaultwarden-backup.sh --self-test
  scripts/vaultwarden-backup.sh --help

Options:
  --data-dir DIR       Vaultwarden data directory
                       (default /home/bee/vaultwarden/data).
  --out-dir DIR        Local destination directory
                       (default /var/lib/vaultwarden-backups).
  --recipient AGE      age recipient public key to encrypt to.
  --s3-uri URI         Upload the artifact to this s3:// prefix.
  --region REGION      AWS region for S3 (default us-west-1).
  --identity FILE      age identity for --verify
                       (default $HOME/.config/sops/age/keys.txt).
  --manifest-out FILE  Also write the manifest to FILE.
  --verify <artifact>  Decrypt, extract and integrity-check an artifact.
  --self-test          Exercise snapshot, encryption, verify and guards.

What it does:
  1. Takes an online SQLite backup of db.sqlite3 with the SQLite backup API.
  2. Runs PRAGMA integrity_check on the snapshot and aborts if it is not ok.
  3. Archives db.sqlite3, attachments/, sends/, rsa_key.pem and config.json
     (icon_cache/ is regenerable and skipped).
  4. Streams the archive through age into
     <out-dir>/vaultwarden-<date>.tar.age, mode 0600.
  5. Optionally uploads the artifact to <s3-uri>/vaultwarden-<date>.tar.age.
  6. Prints a manifest (path, sha256, size, recipient, integrity, upload key).

Safety:
  Refuses to run when CI is set, when the destination is inside a git work
  tree, or when the destination is group- or world-accessible. Never prints
  secrets or the archive contents.

Environment overrides:
  DATA_DIR, OUT_DIR, AGE_RECIPIENT, S3_URI, AWS_REGION,
  AWS_ACCESS_KEY_ID(_FILE), AWS_SECRET_ACCESS_KEY(_FILE),
  LOCAL_RETENTION_DAYS, AGE_IDENTITY, MANIFEST_OUT, VERIFY_ARTIFACT,
  GATUS_PUSH_URL, GATUS_PUSH_TOKEN_FILE, GATUS_PUSH_SCRIPT.

When GATUS_PUSH_URL is set, a successful backup pushes success=true to Gatus.
A failed push is logged as a warning and does not fail the backup; the 26h
Gatus heartbeat remains the dead-man backstop.
EOF
}

die() {
  echo "vaultwarden-backup: $*" >&2
  exit 1
}

note() {
  echo "vaultwarden-backup: $*" >&2
}

need_tool() {
  command -v "$1" >/dev/null 2>&1 || die "missing required tool: $1"
}

# --- guards -----------------------------------------------------------------

guard_not_ci() {
  if [ -n "${CI:-}" ]; then
    die "refusing to run in CI (CI is set): backups contain vault data and must be produced under operator control"
  fi
}

guard_out_dir() {
  local dir="$1" mode
  if [ -e "$dir" ]; then
    [ -d "$dir" ] || die "OUT_DIR exists but is not a directory: $dir"
    mode="$(stat -c %a "$dir")"
    case "$mode" in
      *00) ;;
      *)
        die "refusing to write into a group/world-accessible directory ($dir mode $mode); chmod 700 it first"
        ;;
    esac
  else
    mkdir -p "$dir"
    chmod 700 "$dir"
  fi
  if command -v git >/dev/null 2>&1 &&
    git -C "$dir" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    die "refusing to write into a git work tree ($dir): a vault backup must never be committable"
  fi
}

# --- credentials ------------------------------------------------------------

# Read a secret from <VAR>_FILE when the variable itself is not set. The
# systemd unit points these at sops-nix secret files, which contain only the
# raw value (no KEY=value wrapper).
load_secret_from_file() {
  local var="$1" file_var file
  if [ -z "${!var:-}" ]; then
    file_var="${var}_FILE"
    file="${!file_var:-}"
    [ -n "$file" ] || return 0
    [ -r "$file" ] || die "secret file for ${var} is not readable: ${file}"
    printf -v "$var" '%s' "$(tr -d '\r\n' <"$file")"
    export "$var"
  fi
}

# --- backup -----------------------------------------------------------------

do_backup() {
  local taken work payload artifact size sha integrity item upload key commit manifest start_epoch elapsed

  start_epoch="$(date +%s)"
  [ -n "$AGE_RECIPIENT" ] || die "AGE_RECIPIENT is required (or --recipient)"
  [ -d "$DATA_DIR" ] || die "data directory not found: $DATA_DIR"
  [ -f "${DATA_DIR}/db.sqlite3" ] || die "vaultwarden database not found: ${DATA_DIR}/db.sqlite3"

  need_tool sqlite3
  need_tool age
  need_tool tar
  need_tool sha256sum

  guard_not_ci
  guard_out_dir "$OUT_DIR"

  if [ -n "$S3_URI" ]; then
    need_tool aws
    load_secret_from_file AWS_ACCESS_KEY_ID
    load_secret_from_file AWS_SECRET_ACCESS_KEY
    [ -n "${AWS_ACCESS_KEY_ID:-}" ] || die "AWS_ACCESS_KEY_ID is required when S3_URI is set (or AWS_ACCESS_KEY_ID_FILE)"
    [ -n "${AWS_SECRET_ACCESS_KEY:-}" ] || die "AWS_SECRET_ACCESS_KEY is required when S3_URI is set (or AWS_SECRET_ACCESS_KEY_FILE)"
    case "${AWS_ACCESS_KEY_ID}:${AWS_SECRET_ACCESS_KEY}" in
      REPLACE_WITH_* | *:REPLACE_WITH_*)
        die "S3 credentials are still placeholders; populate secrets/hosts/homelab.yaml with the s3-backups outputs"
        ;;
    esac
  fi

  taken="$(date -u +%Y%m%dT%H%M%SZ)"
  work="$(mktemp -d "${OUT_DIR}/.vaultwarden-backup.XXXXXX")"
  chmod 700 "$work"
  # shellcheck disable=SC2064  # expand now: $work is function-local and out of scope at exit
  trap "rm -rf '${work}'" EXIT

  payload="${work}/payload"
  mkdir -p "$payload"

  note "snapshotting ${DATA_DIR}/db.sqlite3"
  sqlite3 "${DATA_DIR}/db.sqlite3" ".backup '${payload}/db.sqlite3'" ||
    die "sqlite3 .backup failed"

  integrity="$(sqlite3 "${payload}/db.sqlite3" 'PRAGMA integrity_check;')" ||
    die "could not run PRAGMA integrity_check on the snapshot"
  [ "$integrity" = "ok" ] || die "snapshot failed PRAGMA integrity_check: ${integrity}"

  # Everything Vaultwarden needs to serve the vault. icon_cache/ is skipped: it
  # is regenerable and can be large.
  for item in attachments sends rsa_key.pem config.json; do
    if [ -e "${DATA_DIR}/${item}" ]; then
      cp -a -- "${DATA_DIR}/${item}" "${payload}/${item}"
    fi
  done

  artifact="${OUT_DIR}/vaultwarden-${taken}.tar.age"
  note "streaming snapshot through age into ${artifact}"
  tar -C "$payload" -cf - . |
    age --recipient "$AGE_RECIPIENT" --output "$artifact" ||
    die "streaming or encryption failed"

  chmod 600 "$artifact"

  size="$(stat -c %s "$artifact")"
  [ "$size" -gt 0 ] || die "artifact is empty: $artifact"
  sha="$(sha256sum "$artifact" | cut -d' ' -f1)"

  upload="skipped"
  if [ -n "$S3_URI" ]; then
    key="${S3_URI%/}/$(basename "$artifact")"
    note "uploading ${artifact} to ${key}"
    aws s3 cp "$artifact" "$key" --region "$AWS_REGION" --only-show-errors ||
      die "S3 upload failed: ${key}"
    upload="$key"

    # Local retention is a cache; S3 retention is managed by the bucket
    # lifecycle rule. Only prune after the upload succeeded.
    find "$OUT_DIR" -maxdepth 1 -type f -name 'vaultwarden-*.tar.age' \
      -mtime +"$LOCAL_RETENTION_DAYS" ! -name "$(basename "$artifact")" -delete
  fi

  commit="unknown"
  if command -v git >/dev/null 2>&1 &&
    git -C "$REPO_ROOT" rev-parse --short HEAD >/dev/null 2>&1; then
    commit="$(git -C "$REPO_ROOT" rev-parse --short HEAD)"
  fi

  manifest="$(
    cat <<EOF
vaultwarden backup
taken_utc: ${taken}
artifact: ${artifact}
size_bytes: ${size}
sha256: ${sha}
age_recipient: ${AGE_RECIPIENT}
integrity_check: ok
s3_object: ${upload}
repo_commit: ${commit}
source: ${DATA_DIR}
EOF
  )"

  if [ -n "$MANIFEST_OUT" ]; then
    printf '%s\n' "$manifest" >"$MANIFEST_OUT"
  fi
  printf '%s\n' "$manifest"

  if [ -n "$GATUS_PUSH_URL" ]; then
    elapsed=$(($(date +%s) - start_epoch))
    if [ -n "$GATUS_PUSH_SCRIPT" ] && [ -r "$GATUS_PUSH_SCRIPT" ]; then
      if ! "$GATUS_PUSH_SCRIPT" \
        --url "$GATUS_PUSH_URL" \
        --token-file "$GATUS_PUSH_TOKEN_FILE" \
        --success \
        --duration "${elapsed}s"; then
        note "warning: Gatus success push failed (backup itself succeeded)"
      fi
    else
      note "warning: GATUS_PUSH_URL is set but GATUS_PUSH_SCRIPT is missing or unreadable; skipping Gatus push"
    fi
  fi

  note "done. Verify with --verify ${artifact} before relying on it."
}

# --- verify -----------------------------------------------------------------

do_verify() {
  local artifact="$1" work sha integrity

  [ -n "$artifact" ] || die "--verify needs an artifact path"
  [ -f "$artifact" ] || die "artifact not found: $artifact"
  [ -f "$AGE_IDENTITY" ] || die "age identity not found: $AGE_IDENTITY (set AGE_IDENTITY or --identity)"

  need_tool age
  need_tool sha256sum
  need_tool tar
  need_tool sqlite3

  work="$(mktemp -d)"
  chmod 700 "$work"
  # shellcheck disable=SC2064  # expand now: $work is function-local and out of scope at exit
  trap "rm -rf '${work}'" EXIT

  sha="$(sha256sum "$artifact" | cut -d' ' -f1)"
  note "decrypting ${artifact}"

  age --decrypt --identity "$AGE_IDENTITY" --output "$work/payload.tar" "$artifact" ||
    die "decryption failed (wrong identity for this artifact?)"

  tar -tf "$work/payload.tar" >/dev/null || die "decrypted payload is not a tar archive"
  mkdir -p "$work/restored"
  tar -xf "$work/payload.tar" -C "$work/restored" --no-same-owner ||
    die "could not extract decrypted payload"

  [ -f "$work/restored/db.sqlite3" ] || die "artifact does not contain db.sqlite3"

  integrity="$(sqlite3 "$work/restored/db.sqlite3" 'PRAGMA integrity_check;')"
  [ "$integrity" = "ok" ] || die "restored database failed PRAGMA integrity_check: ${integrity}"

  cat <<EOF
verify: OK
artifact: ${artifact}
sha256: ${sha}
database_integrity: ok
EOF
}

# --- self test --------------------------------------------------------------

do_self_test() {
  local work data out key pub artifact members member

  need_tool sqlite3
  need_tool age
  need_tool age-keygen
  need_tool tar
  need_tool sha256sum

  work="$(mktemp -d)"
  chmod 700 "$work"
  # shellcheck disable=SC2064  # expand now: $work is function-local and out of scope at exit
  trap "rm -rf '${work}'" EXIT

  data="$work/data"
  out="$work/out"
  mkdir -p "$data/attachments" "$data/sends" "$data/icon_cache"
  sqlite3 "$data/db.sqlite3" >/dev/null <<'SQL'
PRAGMA journal_mode=WAL;
CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT);
WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < 500)
INSERT INTO t (v) SELECT hex(randomblob(16)) FROM c;
SQL
  printf 'attachment\n' >"$data/attachments/item.bin"
  printf 'send\n' >"$data/sends/item.bin"
  printf 'signing-key\n' >"$data/rsa_key.pem"
  printf 'config\n' >"$data/config.json"
  printf 'regenerable\n' >"$data/icon_cache/icon.png"

  key="$work/key.txt"
  age-keygen --output "$key" 2>/dev/null
  pub="$(grep -o 'age1[0-9a-z]*' "$key" | head -1)"
  [ -n "$pub" ] || die "self-test: could not derive a public key from age-keygen output"

  mkdir -p "$out"
  chmod 700 "$out"

  DATA_DIR="$data" OUT_DIR="$out" AGE_RECIPIENT="$pub" S3_URI="" bash "$SCRIPT_PATH" \
    >"$work/backup.out" 2>"$work/backup.err" ||
    {
      cat "$work/backup.err" >&2
      die "self-test: backup invocation failed"
    }

  artifact="$(find "$out" -maxdepth 1 -type f -name 'vaultwarden-*.tar.age' | head -1)"
  [ -n "$artifact" ] || die "self-test: no artifact was created"
  [ "$(stat -c %a "$artifact")" = "600" ] || die "self-test: artifact mode is not 600"
  grep -q '^integrity_check: ok$' "$work/backup.out" || die "self-test: manifest missing integrity_check"
  echo "PASS self-test: WAL snapshot + encrypted artifact + manifest"

  age --decrypt --identity "$key" --output "$work/payload.tar" "$artifact" ||
    die "self-test: artifact did not decrypt with the generated identity"
  members="$(tar -tf "$work/payload.tar")"
  for member in ./db.sqlite3 ./attachments/item.bin ./sends/item.bin ./rsa_key.pem ./config.json; do
    printf '%s\n' "$members" | grep -qxF "$member" ||
      die "self-test: archive is missing ${member}"
  done
  if printf '%s\n' "$members" | grep -q 'icon_cache'; then
    die "self-test: archive unexpectedly contains icon_cache"
  fi
  echo "PASS self-test: archive contains vault data and skips icon_cache"

  AGE_IDENTITY="$key" bash "$SCRIPT_PATH" --verify "$artifact" \
    >"$work/verify.out" 2>"$work/verify.err" ||
    {
      cat "$work/verify.err" >&2
      die "self-test: verify invocation failed"
    }
  grep -q '^verify: OK$' "$work/verify.out" || die "self-test: verify did not report OK"
  echo "PASS self-test: verify decrypts, extracts and integrity-checks"

  if (CI=1 guard_not_ci) >/dev/null 2>&1; then
    die "self-test: CI guard did not fire"
  fi
  echo "PASS self-test: CI guard refuses"

  mkdir -p "$work/gitrepo"
  git -C "$work/gitrepo" init -q
  if (OUT_DIR="$work/gitrepo/backups" guard_out_dir "$work/gitrepo/backups") >/dev/null 2>&1; then
    die "self-test: git-work-tree guard did not fire"
  fi
  echo "PASS self-test: git-work-tree guard refuses"

  mkdir -p "$work/opendir"
  chmod 777 "$work/opendir"
  if (guard_out_dir "$work/opendir") >/dev/null 2>&1; then
    die "self-test: world-accessible guard did not fire"
  fi
  echo "PASS self-test: world-accessible guard refuses"

  echo "PASS self-test: all checks passed"
}

# --- argument parsing -------------------------------------------------------

main() {
  local action="backup"

  while [ $# -gt 0 ]; do
    case "$1" in
      -h | --help)
        usage
        exit 0
        ;;
      --self-test)
        action="self-test"
        shift
        ;;
      --verify)
        action="verify"
        [ $# -ge 2 ] || {
          usage
          exit 2
        }
        VERIFY_ARTIFACT="$2"
        shift 2
        ;;
      --data-dir)
        [ $# -ge 2 ] || {
          usage
          exit 2
        }
        DATA_DIR="$2"
        shift 2
        ;;
      --out-dir)
        [ $# -ge 2 ] || {
          usage
          exit 2
        }
        OUT_DIR="$2"
        shift 2
        ;;
      --recipient)
        [ $# -ge 2 ] || {
          usage
          exit 2
        }
        AGE_RECIPIENT="$2"
        shift 2
        ;;
      --s3-uri)
        [ $# -ge 2 ] || {
          usage
          exit 2
        }
        S3_URI="$2"
        shift 2
        ;;
      --region)
        [ $# -ge 2 ] || {
          usage
          exit 2
        }
        AWS_REGION="$2"
        shift 2
        ;;
      --manifest-out)
        [ $# -ge 2 ] || {
          usage
          exit 2
        }
        MANIFEST_OUT="$2"
        shift 2
        ;;
      --identity)
        [ $# -ge 2 ] || {
          usage
          exit 2
        }
        AGE_IDENTITY="$2"
        shift 2
        ;;
      *)
        echo "vaultwarden-backup: unknown argument: $1" >&2
        usage >&2
        exit 2
        ;;
    esac
  done

  case "$action" in
    self-test) do_self_test ;;
    verify) do_verify "${VERIFY_ARTIFACT:-}" ;;
    backup) do_backup ;;
  esac
}

main "$@"
