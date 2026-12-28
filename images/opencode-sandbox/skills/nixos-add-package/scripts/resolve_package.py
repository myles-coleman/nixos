#!/usr/bin/env python3
"""Resolve package attribute paths against the flake's pinned nixpkgs channels.

The `nixos` flake pins two channels in `flake.lock`: `nixpkgs` (stable, 26.05)
and `nixpkgs-unstable` (the `unstable` overlay). This script probes a list of
attribute paths (e.g. `ripgrep`, `python3Packages.requests`) against both pins in
a single Nix evaluation and reports, per attribute:

  - `stable`   : version in pinned nixpkgs, or null if absent
  - `unstable` : version in pinned nixpkgs-unstable, or null if absent
  - `recommend`: the reference to write into the config (`<attr>` or
                 `unstable.<attr>`), or null if the attribute does not exist

Because it uses the same pins the host builds with, the answer matches the
machine exactly. Unfree packages are allowed during probing (`allowUnfree =
true`), so they resolve even though the config would still need the package's
normal unfree handling.
"""

import argparse
import json
import re
import subprocess
import sys
import tempfile
from pathlib import Path

SYSTEMS = ("x86_64-linux", "aarch64-linux")
REV_RE = re.compile(r"^[0-9a-f]{40}$")

# Placeholders are substituted with validated values. Kept as a raw template so
# the Nix code stays readable.
NIX_TEMPLATE = r"""
let
  attrs = builtins.fromJSON (builtins.readFile @@ATTRS@@);
  mkPkgs = rev: import (builtins.getFlake ("github:NixOS/nixpkgs/" + rev)).outPath {
    system = @@SYSTEM@@;
    config.allowUnfree = true;
  };
  stable = mkPkgs "@@STABLE@@";
  unstable = mkPkgs "@@UNSTABLE@@";
  lib = stable.lib;
  go = set: parts:
    if parts == [] then set
    else if builtins.isAttrs set && builtins.hasAttr (builtins.head parts) set
      then go (builtins.getAttr (builtins.head parts) set) (builtins.tail parts)
      else null;
  probe = pkgs: a:
    let
      v = go pkgs (lib.splitString "." a);
    in
      if v == null then null
      else let r = builtins.tryEval v.name; in if r.success then r.value else null;
in {
  stable = builtins.listToAttrs (map (a: { name = a; value = probe stable a; }) attrs);
  unstable = builtins.listToAttrs (map (a: { name = a; value = probe unstable a; }) attrs);
}
"""


def default_repo() -> Path:
    import os

    env = os.environ.get("NIXOS_REPO")
    if env:
        return Path(env).expanduser()
    guess = Path.home() / "nixos"
    return guess if (guess / "flake.lock").exists() else Path.cwd()


def locked_revs(repo: Path) -> tuple[str, str]:
    lock = json.loads((repo / "flake.lock").read_text(encoding="utf-8"))
    nodes = lock.get("nodes", {})
    stable = nodes.get("nixpkgs", {}).get("locked", {}).get("rev")
    unstable = nodes.get("nixpkgs-unstable", {}).get("locked", {}).get("rev")
    if not stable or not unstable:
        raise SystemExit("error: flake.lock is missing nixpkgs / nixpkgs-unstable pins")
    for name, rev in (("nixpkgs", stable), ("nixpkgs-unstable", unstable)):
        if not REV_RE.match(rev):
            raise SystemExit(f"error: {name} pin is not a full commit SHA: {rev!r}")
    return stable, unstable


def normalize(attr: str) -> str:
    for prefix in ("unstable.", "pkgs."):
        if attr.startswith(prefix):
            return attr[len(prefix) :]
    return attr


def probe(repo: Path, system: str, attrs: list[str]) -> dict:
    stable, unstable = locked_revs(repo)
    with tempfile.NamedTemporaryFile(
        "w", suffix=".json", prefix="nixos-add-package-", delete=False
    ) as handle:
        json.dump(attrs, handle)
        attrs_path = handle.name
    expr = (
        NIX_TEMPLATE.replace("@@ATTRS@@", json.dumps(attrs_path))
        .replace("@@SYSTEM@@", json.dumps(system))
        .replace("@@STABLE@@", stable)
        .replace("@@UNSTABLE@@", unstable)
    )
    cmd = ["nix", "eval", "--json", "--impure", "--expr", expr]
    try:
        out = subprocess.run(
            cmd, cwd=repo, capture_output=True, text=True, timeout=600
        )
    finally:
        Path(attrs_path).unlink(missing_ok=True)
    if out.returncode != 0:
        sys.stderr.write(out.stderr)
        raise SystemExit("error: nix eval failed while probing packages")
    return json.loads(out.stdout)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("attrs", nargs="+", help="package attribute paths to resolve")
    parser.add_argument(
        "--system",
        default="x86_64-linux",
        choices=SYSTEMS,
        help="target system (use the host's, from host_info.py)",
    )
    parser.add_argument("--repo", default=None, help="path to the nixos flake")
    parser.add_argument("--prefer-unstable", action="store_true", help="pick unstable when both exist")
    parser.add_argument("--json", action="store_true", help="emit JSON")
    args = parser.parse_args()

    repo = Path(args.repo).expanduser() if args.repo else default_repo()
    if not (repo / "flake.lock").is_file():
        print(f"error: no flake.lock found at {repo}", file=sys.stderr)
        return 2

    attrs = [normalize(a) for a in args.attrs]
    result = probe(repo, args.system, attrs)

    resolved = []
    for attr in attrs:
        stable = result["stable"].get(attr)
        unstable = result["unstable"].get(attr)
        if stable and (not args.prefer_unstable or not unstable):
            recommend = attr
        elif unstable:
            recommend = f"unstable.{attr}"
        else:
            recommend = None
        resolved.append(
            {
                "attr": attr,
                "stable": stable,
                "unstable": unstable,
                "recommend": recommend,
            }
        )

    if args.json:
        print(json.dumps({"system": args.system, "resolved": resolved}, indent=2))
    else:
        for item in resolved:
            stable = item["stable"] or "MISSING"
            unstable = item["unstable"] or "MISSING"
            recommend = item["recommend"] or "NOT FOUND in either channel"
            print(f"{item['attr']}")
            print(f"  stable:   {stable}")
            print(f"  unstable: {unstable}")
            print(f"  use:      {recommend}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
