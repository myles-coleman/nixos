#!/usr/bin/env python3
"""Resolve a device name to its NixOS host aspect, system, and package targets.

This is a read-only reconnaissance helper for the `nixos-add-package` skill. It
answers the three questions you must settle before editing anything:

  1. Which host aspect directory holds this device?
  2. What architecture does it build for?
  3. Which shared aspects does it already list (so a shared package has an obvious
     existing home), and does it have a Home Manager half?

It parses `hosts/<host>/default.nix` for the `with aspects; [ ... ]` lists and the
bare path imports; it does not evaluate Nix except to read the platform.
"""

import argparse
import json
import os
import re
import subprocess
import sys
from pathlib import Path

# Friendly names a user is likely to type. Values are real host aspect names.
# Longest aliases are matched first by the resolver.
ALIASES = {
    "pc": "bee-pc",
    "desktop": "bee-pc",
    "bee-pc": "bee-pc",
    "gpd": "bee-gpd",
    "handheld": "bee-gpd",
    "bee-gpd": "bee-gpd",
    "homelab": "homelab",
    "home-lab": "homelab",
    "home lab": "homelab",
    "server": "homelab",
    "gpu": "bee-gpu-server",
    "gpu server": "bee-gpu-server",
    "gpu-server": "bee-gpu-server",
    "bee-gpu-server": "bee-gpu-server",
    "vault": "protecli-vault",
    "router": "protecli-vault",
    "gateway": "protecli-vault",
    "protecli": "protecli-vault",
    "protecli-vault": "protecli-vault",
    "pikvm": "pikvm",
    "kvm": "pikvm",
    "kiosk": "rpi3",
    "rpi3": "rpi3",
    "node0": "node0",
    "node1": "node1",
    "node2": "node2",
    "node3": "node3",
    "node4": "node4",
    "cluster": None,  # ambiguous: all of node0..node4
}

AARCH64_HINTS = {"pikvm", "node0", "node1", "node2", "node3", "node4", "rpi3"}

# Identifiers that show up inside `with aspects; [ ... ]` but are not aspects.
ASPECT_NOISE = {"with", "aspects", "lib", "config", "pkgs", "inputs", "true", "false"}

PATH_RE = re.compile(r"\.{1,2}/[A-Za-z0-9_./-]+")
ASPECT_BLOCK_RE = re.compile(r"with\s+aspects\s*;\s*\[(.*?)\]", re.S)
IDENT_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_-]*")


def default_repo() -> Path:
    env = os.environ.get("NIXOS_REPO")
    if env:
        return Path(env).expanduser()
    guess = Path.home() / "nixos"
    return guess if (guess / "flake.nix").exists() else Path.cwd()


def discover_hosts(repo: Path) -> list[str]:
    hosts_dir = repo / "hosts"
    if not hosts_dir.is_dir():
        return []
    return sorted(
        p.name for p in hosts_dir.iterdir() if (p / "default.nix").is_file()
    )


def parse_host_file(text: str) -> dict:
    aspects: list[str] = []
    for block in ASPECT_BLOCK_RE.findall(text):
        for ident in IDENT_RE.findall(block):
            if ident not in ASPECT_NOISE and ident not in aspects:
                aspects.append(ident)

    paths: list[str] = []
    for match in PATH_RE.findall(text):
        # Only keep import-looking paths (nix files or directories), drop URLs.
        if "://" in match:
            continue
        if match not in paths:
            paths.append(match)

    hm_import = "home-manager.nixosModules.default" in text
    hm_aspects = [a for a in aspects if a.startswith("home-")]
    return {
        "aspects": aspects,
        "plain_imports": paths,
        "home_manager": hm_import or bool(hm_aspects),
        "home_manager_aspects": hm_aspects,
    }


def package_targets(repo: Path, host: str) -> dict:
    """Find the host-local files that actually declare package lists.

    Since spec 17, a host's packages may live in `hosts/<host>/default.nix` or in
    a host-local module such as `hosts/<host>/modules/packages.nix`. Adding a
    package to the wrong file either fails to apply or duplicates a list, so this
    reports every file that already defines a system/user/Home Manager list.
    """
    host_dir = repo / "hosts" / host
    candidates = [host_dir / "default.nix"]
    modules_dir = host_dir / "modules"
    if modules_dir.is_dir():
        candidates += sorted(modules_dir.glob("*.nix"))
    home_file = host_dir / "home" / "default.nix"
    if home_file.is_file():
        candidates.append(home_file)

    targets: dict[str, list[str]] = {"system": [], "home": [], "user": []}
    for path in candidates:
        if not path.is_file():
            continue
        text = path.read_text(encoding="utf-8")
        rel = str(path.relative_to(repo))
        if re.search(r"environment\.systemPackages", text):
            targets["system"].append(rel)
        if re.search(r"(?<![\w-])home\.packages", text):
            targets["home"].append(rel)
        if re.search(r"users\.users\.[^=]+\.packages", text):
            targets["user"].append(rel)
    return targets


def host_local_modules(repo: Path, host: str) -> list[str]:
    modules_dir = repo / "hosts" / host / "modules"
    if not modules_dir.is_dir():
        return []
    return [str(p.relative_to(repo)) for p in sorted(modules_dir.glob("*.nix"))]


def infer_system(repo: Path, host: str) -> str | None:
    """Ask Nix for the host platform. Returns None if Nix cannot answer."""
    cmd = [
        "nix",
        "eval",
        "--raw",
        f".#nixosConfigurations.{host}.config.nixpkgs.hostPlatform.system",
    ]
    try:
        out = subprocess.run(
            cmd, cwd=repo, capture_output=True, text=True, timeout=180
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    if out.returncode != 0:
        return None
    return out.stdout.strip() or None


def resolve_host(query: str, hosts: list[str]) -> tuple[str | None, list[str]]:
    q = re.sub(r"\s+", " ", query.strip().lower())
    q_compact = q.replace(" ", "").replace("-", "")
    exact = [h for h in hosts if h.lower() == q or h.lower().replace("-", "") == q_compact]
    if exact:
        return exact[0], []
    if q in ALIASES and ALIASES[q] in hosts:
        return ALIASES[q], []
    # Substring match against host names and alias keys.
    matches: list[str] = []
    for h in hosts:
        if q in h.lower() or q_compact in h.lower().replace("-", ""):
            matches.append(h)
    if not matches:
        for alias, target in ALIASES.items():
            if target and (q in alias or q_compact in alias.replace(" ", "").replace("-", "")):
                if target not in matches:
                    matches.append(target)
    if len(matches) == 1:
        return matches[0], []
    return None, matches


def info_for(repo: Path, host: str, skip_nix: bool) -> dict:
    host_file = repo / "hosts" / host / "default.nix"
    parsed = parse_host_file(host_file.read_text(encoding="utf-8"))
    home_file = repo / "hosts" / host / "home" / "default.nix"
    system = None if skip_nix else infer_system(repo, host)
    if system is None:
        system = "aarch64-linux" if host in AARCH64_HINTS else "x86_64-linux"
        system_source = "heuristic"
    else:
        system_source = "nix"
    return {
        "host": host,
        "system": system,
        "system_source": system_source,
        "host_file": str(host_file),
        "aspects": parsed["aspects"],
        "plain_imports": parsed["plain_imports"],
        "home_manager": parsed["home_manager"],
        "home_manager_aspects": parsed["home_manager_aspects"],
        "host_home_file": str(home_file) if home_file.is_file() else None,
        "host_local_modules": host_local_modules(repo, host),
        "package_targets": package_targets(repo, host),
        "unstable_overlay": "unstable" in parsed["aspects"],
    }


def print_human(info: dict) -> None:
    print(f"host: {info['host']}")
    print(f"system: {info['system']}  ({info['system_source']})")
    print(f"file: {info['host_file']}")
    print(f"aspects: {' '.join(info['aspects']) or '(none)'}")
    print(f"unstable overlay: {'yes' if info['unstable_overlay'] else 'no'}")
    hm = "yes" if info["home_manager"] else "no"
    hm_bits = []
    if info["home_manager_aspects"]:
        hm_bits.append("aspects: " + ", ".join(info["home_manager_aspects"]))
    if info["host_home_file"]:
        hm_bits.append("host home: " + info["host_home_file"])
    suffix = f"  ({'; '.join(hm_bits)})" if hm_bits else ""
    print(f"home-manager: {hm}{suffix}")
    targets = info["package_targets"]
    print("package targets (edit one of these, not a different file):")
    print(f"  system (environment.systemPackages): {', '.join(targets['system']) or '(none host-local)'}")
    print(f"  user   (users.users.<u>.packages):  {', '.join(targets['user']) or '(none host-local)'}")
    print(f"  home   (home.packages):             {', '.join(targets['home']) or '(none host-local)'}")
    print(f"plain imports: {', '.join(info['plain_imports']) or '(none)'}")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("device", nargs="?", help="device/host name or alias")
    parser.add_argument("--repo", default=None, help="path to the nixos flake")
    parser.add_argument("--json", action="store_true", help="emit JSON")
    parser.add_argument("--list", action="store_true", help="list known hosts and aliases")
    parser.add_argument("--no-nix", action="store_true", help="skip platform detection")
    args = parser.parse_args()

    repo = Path(args.repo).expanduser() if args.repo else default_repo()
    if not (repo / "flake.nix").is_file():
        print(f"error: no flake.nix found at {repo}", file=sys.stderr)
        return 2

    hosts = discover_hosts(repo)
    if args.list or not args.device:
        payload = {"repo": str(repo), "hosts": hosts}
        if args.json:
            print(json.dumps(payload, indent=2))
        else:
            print(f"repo: {repo}")
            print("hosts: " + " ".join(hosts))
        return 0

    host, candidates = resolve_host(args.device, hosts)
    if host is None:
        message = f"error: could not uniquely resolve {args.device!r}"
        if candidates:
            message += " (candidates: " + ", ".join(candidates) + ")"
        print(message, file=sys.stderr)
        return 2

    info = info_for(repo, host, args.no_nix)
    if args.json:
        print(json.dumps(info, indent=2))
    else:
        print_human(info)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
