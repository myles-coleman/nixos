#!/usr/bin/env bash
# ci-build-matrix.sh — group affected hosts into build jobs.
#
# Reads a JSON array of per-host planner rows ({host, system, runner, group})
# on stdin and writes GITHUB_OUTPUT-style key=value lines:
#
#   groups=<JSON array of build-group rows>
#   arm_groups=<JSON array of ARM group rows>
#   x86_groups=<JSON array of x86 per-host rows>
#   has_groups=true|false
#   has_arm_groups=true|false
#   has_x86_groups=true|false
#
# k3s nodes node0-node4 collapse into one shared `node` job (same runner/store);
# pikvm and rpi3 each get their own group because their kernels differ; x86
# hosts remain individual per-host jobs. Each row carries `group`, `label`,
# `system`, `runner` and a `hosts` array; x86 rows also keep `host`.
#
# Usage:
#   printf '%s' "$MATRIX_JSON" | scripts/ci-build-matrix.sh
#   scripts/ci-build-matrix.sh --help
set -euo pipefail

usage() {
  awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' \
    "${BASH_SOURCE[0]}"
}

case "${1:-}" in
  -h | --help) usage; exit 0 ;;
esac

raw="$(cat)"
python3 - "$raw" <<'PY'
import json
import sys


def out(value):
    return json.dumps(value, separators=(",", ":"))


raw = sys.argv[1].strip() if len(sys.argv) > 1 else ""
if not raw:
    rows = []
else:
    try:
        rows = json.loads(raw)
    except json.JSONDecodeError as error:
        print(f"ci-build-matrix: invalid matrix JSON: {error}", file=sys.stderr)
        sys.exit(1)
if not isinstance(rows, list):
    print("ci-build-matrix: matrix JSON must be an array", file=sys.stderr)
    sys.exit(1)

entries = []
by_key = {}
for row in rows:
    if not isinstance(row, dict):
        print("ci-build-matrix: matrix row is not an object", file=sys.stderr)
        sys.exit(1)
    host = row.get("host")
    group = row.get("group")
    system = row.get("system")
    runner = row.get("runner")
    if not all(isinstance(value, str) and value for value in (host, group, system, runner)):
        print("ci-build-matrix: matrix row is missing host/group/system/runner", file=sys.stderr)
        sys.exit(1)
    if group == "node":
        key = ("node", "")
        if key not in by_key:
            entry = {
                "group": "node",
                "label": "node",
                "system": system,
                "runner": runner,
                "hosts": [],
            }
            by_key[key] = entry
            entries.append(entry)
        by_key[key]["hosts"].append(host)
    elif group in ("pikvm", "rpi3"):
        key = (group, host)
        entry = {
            "group": group,
            "label": host,
            "system": system,
            "runner": runner,
            "hosts": [host],
        }
        by_key[key] = entry
        entries.append(entry)
    else:
        key = (group, host)
        entry = {
            "group": group,
            "host": host,
            "label": host,
            "system": system,
            "runner": runner,
            "hosts": [host],
        }
        by_key[key] = entry
        entries.append(entry)

for entry in entries:
    if entry["group"] == "node":
        entry["label"] = " ".join(entry["hosts"])

arm = [entry for entry in entries if entry["system"] == "aarch64-linux"]
x86 = [entry for entry in entries if entry["system"] == "x86_64-linux"]
print(f"groups={out(entries)}")
print(f"arm_groups={out(arm)}")
print(f"x86_groups={out(x86)}")
print(f"has_groups={'true' if entries else 'false'}")
print(f"has_arm_groups={'true' if arm else 'false'}")
print(f"has_x86_groups={'true' if x86 else 'false'}")
PY
