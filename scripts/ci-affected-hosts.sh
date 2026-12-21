#!/usr/bin/env bash
# ci-affected-hosts.sh — compare evaluated host derivations between base and head.
#
# Evaluates packages.<system>.<host> for every candidate host on both revisions
# with nix-eval-jobs (no build), compares the toplevel drvPath per host, and
# writes GITHUB_OUTPUT-style key=value lines describing the affected hosts:
#
#   matrix=<JSON array of {host, system, runner, group}>
#   x86_matrix=<JSON array>
#   arm_matrix=<JSON array>
#   has_hosts=true|false
#   has_x86=true|false
#   has_arm=true|false
#   server_hosts=<space-separated affected auto-deploy x86 server hosts>
#   has_server_hosts=true|false
#
# With --server-hosts it prints only that space-separated server-host list.
#
# Fail-safe: if base evaluation/worktree fails, every candidate is kept and a
# warning is emitted. A head evaluation failure exits non-zero so a broken PR
# cannot silently skip building.
#
# Usage:
#   scripts/ci-affected-hosts.sh --base /tmp/base --head . --candidates-file cands
#   scripts/ci-affected-hosts.sh --base /tmp/base --head . --server-hosts
#   scripts/ci-affected-hosts.sh --help
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/ci-host-facts.sh
. "$HERE/ci-host-facts.sh"

usage() {
  awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' \
    "${BASH_SOURCE[0]}"
}

BASE_DIR=""
HEAD_DIR="."
CANDIDATES_FILE=""
MODE="all"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --base)
      [ "$#" -ge 2 ] || { usage >&2; exit 2; }
      BASE_DIR="$2"
      shift 2
      ;;
    --head)
      [ "$#" -ge 2 ] || { usage >&2; exit 2; }
      HEAD_DIR="$2"
      shift 2
      ;;
    --candidates-file)
      [ "$#" -ge 2 ] || { usage >&2; exit 2; }
      CANDIDATES_FILE="$2"
      shift 2
      ;;
    --server-hosts)
      MODE="server"
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      usage >&2
      exit 2
      ;;
  esac
done

if [ -z "$BASE_DIR" ]; then
  echo "ci-affected-hosts: --base is required" >&2
  exit 2
fi
if [ ! -d "$HEAD_DIR" ]; then
  echo "ci-affected-hosts: head directory not found: $HEAD_DIR" >&2
  exit 1
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

raw_candidates="$TMP_DIR/raw-candidates"
if [ -n "$CANDIDATES_FILE" ]; then
  if [ ! -f "$CANDIDATES_FILE" ]; then
    echo "ci-affected-hosts: candidates file not found: $CANDIDATES_FILE" >&2
    exit 1
  fi
  cp "$CANDIDATES_FILE" "$raw_candidates"
else
  for host in $(ci_all_hosts); do
    printf '%s\n' "$host"
  done > "$raw_candidates"
fi

candidates="$TMP_DIR/candidates"
: > "$candidates"
seen=" "
while IFS= read -r line || [ -n "$line" ]; do
  for host in $line; do
    if ! ci_host_known "$host"; then
      echo "ci-affected-hosts: unknown host: $host" >&2
      exit 1
    fi
    case "$seen" in
      *" $host "*)
        ;;
      *)
        seen="${seen}${host} "
        printf '%s\n' "$host" >> "$candidates"
        ;;
    esac
  done
done < "$raw_candidates"

emit_empty() {
  if [ "$MODE" = "server" ]; then
    printf '\n'
    return
  fi
  printf 'matrix=[]\nx86_matrix=[]\narm_matrix=[]\nhas_hosts=false\nhas_x86=false\nhas_arm=false\nserver_hosts=\nhas_server_hosts=false\n'
}

if [ ! -s "$candidates" ]; then
  emit_empty
  exit 0
fi

facts="$TMP_DIR/facts.tsv"
: > "$facts"
for host in $(ci_all_hosts); do
  printf '%s\t%s\t%s\t%s\n' \
    "$host" \
    "$(ci_system_for "$host")" \
    "$(ci_runner_for "$host")" \
    "$(ci_group_for "$host")" >> "$facts"
done

run_eval() { # dir output
  local dir="$1"
  local out="$2"
  if command -v nix-eval-jobs >/dev/null 2>&1; then
    (
      cd "$dir" && nix-eval-jobs --force-recurse \
        --workers "${CI_EVAL_WORKERS:-4}" --flake '.#packages'
    ) > "$out" 2> "${out}.err"
  else
    (
      cd "$dir" && nix run nixpkgs#nix-eval-jobs -- --force-recurse \
        --workers "${CI_EVAL_WORKERS:-4}" --flake '.#packages'
    ) > "$out" 2> "${out}.err"
  fi
}

head_out="$TMP_DIR/head.jsonl"
if ! run_eval "$HEAD_DIR" "$head_out"; then
  echo "ci-affected-hosts: head evaluation failed" >&2
  cat "${head_out}.err" >&2 || true
  exit 1
fi

base_ok=true
base_out="$TMP_DIR/base.jsonl"
: > "$base_out"
if [ ! -d "$BASE_DIR" ]; then
  echo "::warning::base worktree unavailable; building all candidate hosts" >&2
  base_ok=false
elif ! run_eval "$BASE_DIR" "$base_out"; then
  echo "::warning::base evaluation failed; building all candidate hosts" >&2
  base_ok=false
fi

python3 - "$facts" "$head_out" "$base_out" "$candidates" "$base_ok" "$MODE" <<'PY'
import json
import sys

facts_path, head_path, base_path, candidates_path, base_ok, mode = sys.argv[1:7]

facts = {}
order = []
with open(facts_path, encoding="utf-8") as handle:
    for line in handle:
        line = line.rstrip("\n")
        if not line:
            continue
        host, system, runner, group = line.split("\t")
        facts[host] = {"host": host, "system": system, "runner": runner, "group": group}
        order.append(host)

with open(candidates_path, encoding="utf-8") as handle:
    candidates = [line.strip() for line in handle if line.strip()]

SERVER = ["homelab", "bee-gpu-server", "protecli-vault"]


def parse_eval(path, required):
    drvs = {}
    try:
        with open(path, encoding="utf-8") as handle:
            for raw in handle:
                raw = raw.strip()
                if not raw:
                    continue
                try:
                    item = json.loads(raw)
                except json.JSONDecodeError as error:
                    raise ValueError(f"invalid JSON line: {error}") from error
                attr_path = item.get("attrPath") or []
                if len(attr_path) < 2:
                    continue
                host = attr_path[-1]
                if host in facts and item.get("drvPath"):
                    drvs[host] = item["drvPath"]
    except (OSError, ValueError) as error:
        if required:
            print(f"ci-affected-hosts: head evaluation output invalid: {error}", file=sys.stderr)
            sys.exit(1)
        print(f"::warning::base evaluation output invalid ({error}); building all candidate hosts", file=sys.stderr)
        return None
    return drvs


head = parse_eval(head_path, required=True)
base = parse_eval(base_path, required=False) if base_ok == "true" else None

if base is None:
    affected = list(candidates)
else:
    affected = []
    for host in candidates:
        head_drv = head.get(host)
        base_drv = base.get(host)
        if head_drv is None or base_drv is None or head_drv != base_drv:
            affected.append(host)

rows = [facts[host] for host in affected if host in facts]
x86 = [row for row in rows if row["system"] == "x86_64-linux"]
arm = [row for row in rows if row["system"] == "aarch64-linux"]
affected_set = {row["host"] for row in rows}
server_hosts = [host for host in SERVER if host in affected_set]

if mode == "server":
    print(" ".join(server_hosts))
    sys.exit(0)


def compact(value):
    return json.dumps(value, separators=(",", ":"))


print(f"matrix={compact(rows)}")
print(f"x86_matrix={compact(x86)}")
print(f"arm_matrix={compact(arm)}")
print(f"has_hosts={'true' if rows else 'false'}")
print(f"has_x86={'true' if x86 else 'false'}")
print(f"has_arm={'true' if arm else 'false'}")
print(f"server_hosts={' '.join(server_hosts)}")
print(f"has_server_hosts={'true' if server_hosts else 'false'}")
PY
