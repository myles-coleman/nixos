#!/usr/bin/env bash
#
# Tests the flake-input invariant that keeps the root nixpkgs pin aligned with
# nixos-raspberrypi without a live-upstream check.
#
# The vendor cache is keyed on the nixpkgs revision locked by the pinned
# nixos-raspberrypi commit. Root `nixpkgs` therefore follows
# `nixos-raspberrypi/nixpkgs`: there is one locked nixpkgs node shared by both,
# and bumping nixos-raspberrypi moves the matching nixpkgs revision with it.
# This suite is offline (no Nix, no network).
#
# Usage: scripts/tests/test-flake-inputs.sh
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
text = open(f"{root}/flake.nix", encoding="utf-8").read()

if not re.search(r'(?m)^\s*nixpkgs\.follows\s*=\s*"nixos-raspberrypi/nixpkgs";\s*$', text):
    fail(1, 'flake.nix root nixpkgs does not follow "nixos-raspberrypi/nixpkgs"')
ok(1, "flake.nix root nixpkgs follows nixos-raspberrypi/nixpkgs")

if re.search(r"(?m)^\s*nixpkgs\.url\s*=", text):
    fail(2, "flake.nix still gives root nixpkgs its own url, which can drift from nixos-raspberrypi")
block = re.search(r"nixos-raspberrypi\s*=\s*\{(.*?)\};", text, re.S)
if block and re.search(r"inputs\.nixpkgs\.follows\s*=", block.group(1)):
    fail(2, "nixos-raspberrypi follows root nixpkgs; that reverses the follow and can cycle")
ok(2, "flake.nix has no competing root nixpkgs url or reverse follow")

with open(f"{root}/flake.lock", encoding="utf-8") as handle:
    lock = json.load(handle)
nodes = lock.get("nodes") if isinstance(lock, dict) else None
if not isinstance(nodes, dict) or "root" not in nodes:
    fail(3, "flake.lock has no root node")

root_inputs = nodes["root"].get("inputs") or {}
follow = root_inputs.get("nixpkgs")
if follow != ["nixos-raspberrypi", "nixpkgs"]:
    fail(3, f"flake.lock root inputs.nixpkgs is {follow!r}, expected ['nixos-raspberrypi', 'nixpkgs']")
ok(3, "flake.lock records root nixpkgs as a follow of nixos-raspberrypi/nixpkgs")


def resolve(start, path):
    node = nodes[start]
    for part in path:
        inputs = node.get("inputs") or {}
        if part not in inputs:
            return None, part
        ref = inputs[part]
        if not isinstance(ref, str):
            return None, part
        node = nodes.get(ref)
        if node is None:
            return None, part
    return node, None


rpi_ref = root_inputs.get("nixos-raspberrypi")
if not isinstance(rpi_ref, str) or rpi_ref not in nodes:
    fail(4, f"flake.lock root input nixos-raspberrypi is not a locked node: {rpi_ref!r}")
rpi_node = nodes[rpi_ref]
rpi_nixpkgs = (rpi_node.get("inputs") or {}).get("nixpkgs")
if not isinstance(rpi_nixpkgs, str) or rpi_nixpkgs not in nodes:
    fail(4, f"nixos-raspberrypi/nixpkgs does not resolve to a locked node: {rpi_nixpkgs!r}")
nixpkgs_node = nodes[rpi_nixpkgs]
locked = nixpkgs_node.get("locked") or {}
if not locked.get("rev") or not locked.get("narHash"):
    fail(4, "nixos-raspberrypi/nixpkgs has no locked rev/narHash")

followed, missing = resolve("root", follow)
if followed is not nixpkgs_node:
    fail(4, f"root nixpkgs follow resolves to a different node (missing {missing!r})")
ok(4, "root and nixos-raspberrypi share one locked nixpkgs node")

print(f"\nall {TOTAL} flake-input assertions passed")
PY
