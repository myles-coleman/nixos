#!/usr/bin/env bash
#
# Guard the Renovate lock-file-maintenance contract.
#
# Renovate's nix manager delegates branch-tracking inputs to `nix flake update`
# during lock-file maintenance, but only runs that branch when the workflow
# schedule overlaps `lockFileMaintenance.schedule` in renovate.json. With
# `schedule:weekly` that window is early Monday (00:00-03:59 UTC); a cron an
# hour later silently skips every lockfile update, which is how stale
# nixpkgs-unstable/tailscale pins went unnoticed.
#
# This suite is offline (no Nix, no network).
#
# Usage: scripts/tests/test-renovate-config.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"

python3 - "$ROOT" <<'PY'
import json
import re
import sys

TOTAL = 4


def fail(number, message):
    print(f"FAIL {number}/{TOTAL} - {message}", file=sys.stderr, flush=True)
    sys.exit(1)


def ok(number, message):
    print(f"PASS {number}/{TOTAL} - {message}", flush=True)


root = sys.argv[1]

with open(f"{root}/renovate.json", encoding="utf-8") as handle:
    config = json.load(handle)

# 1. The nix manager and lock-file maintenance are enabled.
if (config.get("nix") or {}).get("enabled") is not True:
    fail(1, "renovate.json does not enable the nix manager")
if (config.get("lockFileMaintenance") or {}).get("enabled") is not True:
    fail(1, "renovate.json does not enable lockFileMaintenance")
ok(1, "renovate.json enables the nix manager and lockFileMaintenance")

# 2. Schedule is evaluated in UTC and lock-file maintenance is weekly.
if str(config.get("timezone", "")).upper() != "UTC":
    fail(2, f"renovate.json timezone is {config.get('timezone')!r}, expected UTC")
lock_maintenance = config.get("lockFileMaintenance") or {}
if "schedule:weekly" not in (lock_maintenance.get("extends") or []):
    fail(2, "lockFileMaintenance does not extend schedule:weekly")
ok(2, "lock-file maintenance uses schedule:weekly in UTC")

# 3. The workflow has a Monday cron schedule.
workflow = open(f"{root}/.github/workflows/renovate.yaml", encoding="utf-8").read()
crons = re.findall(r'^\s*-\s*cron:\s*["\']([^"\']+)["\']\s*$', workflow, re.M)
if not crons:
    fail(3, "renovate.yaml has no cron schedule")
ok(3, f"renovate.yaml schedules {len(crons)} cron entry/entries")

# 4. The workflow cron overlaps the schedule:weekly window
#    (`schedule:weekly` extends `schedule:earlyMondays` -> `* 0-3 * * 1`).
def expand(field, low, high):
    values = set()
    for part in field.split(","):
        if part == "*":
            values.update(range(low, high + 1))
        elif part.startswith("*/"):
            step = int(part[2:])
            values.update(range(low, high + 1, step))
        elif "-" in part:
            start, end = (int(x) for x in part.split("-", 1))
            values.update(range(start, end + 1))
        else:
            values.add(int(part))
    return values


def cron_matches(cron, minute, hour, weekday):
    fields = cron.split()
    if len(fields) != 5:
        return False
    minutes, hours, doms, months, dows = fields
    if minute not in expand(minutes, 0, 59):
        return False
    if hour not in expand(hours, 0, 23):
        return False
    if "*" not in doms and 1 not in expand(doms, 1, 31):
        return False
    if "*" not in months and 1 not in expand(months, 1, 12):
        return False
    dow_values = expand(dows, 0, 7)
    # Python weekday: Monday=0. Cron: 1=Monday, 0/7=Sunday.
    cron_dow = (weekday + 1) % 7
    return cron_dow in dow_values or (cron_dow == 0 and 7 in dow_values)


window = "* 0-3 * * 1"
overlap = any(
    cron_matches(cron, minute, hour, 0) and cron_matches(window, minute, hour, 0)
    for cron in crons
    for hour in range(24)
    for minute in range(60)
)
if not overlap:
    fail(
        4,
        f"workflow cron(s) {crons!r} never overlap lockFileMaintenance schedule {window!r}",
    )
ok(4, "workflow cron overlaps the lock-file-maintenance window")

print(f"\nall {TOTAL} renovate assertions passed")
PY
