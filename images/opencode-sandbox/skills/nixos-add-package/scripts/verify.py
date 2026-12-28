#!/usr/bin/env python3
"""Deterministic verification for a package change to the nixos flake.

Runs the checks the repo's own conventions call for, without activating anything:

  1. Formatting  -- `alejandra --check` on the changed `.nix` files (or the whole
     repo when nothing is uncommitted). Pass `--format` to run `alejandra` first.
  2. Evaluation  -- `nix eval` of each affected host's system toplevel, which
     forces the full configuration (and therefore every `environment.systemPackages`
     and `home.packages` entry) to resolve. A missing attribute path fails here.
  3. Shared aspects -- when an aspect file changed, also evaluate the synthetic
     `all-aspects` check so an aspect no host lists yet still type-checks.
  4. Optional `nix flake check --no-build` (`--flake-check`) for the deploy schema.
  5. Optional real build (`--build`) using the substituters already configured in
     nix.conf (cache.nixos.org plus any Cachix cache), so a warm cache makes this
     cheap. Off by default because it can still pull/build a lot.
"""

import argparse
import json
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import host_info  # noqa: E402


def run(cmd: list[str], cwd: Path, timeout: int = 1800) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, timeout=timeout)


def error_line(text: str) -> str:
    """Pull the most useful line out of a Nix/alejandra failure."""
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    for line in reversed(lines):
        if "error:" in line:
            return line
    return lines[-1] if lines else ""


def changed_nix_files(repo: Path) -> list[str]:
    files: set[str] = set()
    for cmd in (
        ["git", "diff", "--name-only", "--", "*.nix"],
        ["git", "ls-files", "--others", "--exclude-standard", "--", "*.nix"],
    ):
        out = run(cmd, repo, timeout=60)
        if out.returncode == 0:
            files.update(line for line in out.stdout.splitlines() if line.strip())
    return sorted(files)


def check_format(repo: Path, do_format: bool) -> dict:
    if do_format:
        run(["alejandra", "."], repo, timeout=600)
    files = changed_nix_files(repo)
    target = files if files else ["."]
    out = run(["alejandra", "--check", *target], repo, timeout=600)
    return {
        "check": "format",
        "passed": out.returncode == 0,
        "files": files,
        "output": (out.stdout + out.stderr).strip(),
    }


def eval_attr(repo: Path, label: str, attr: str) -> dict:
    out = run(["nix", "eval", "--raw", f".#{attr}"], repo, timeout=1800)
    passed = out.returncode == 0
    detail = out.stdout.strip() if passed else error_line(out.stderr)
    return {"check": label, "attr": f".#{attr}", "passed": passed, "detail": detail}


def hosts_for_aspects(repo: Path, aspects: list[str]) -> dict[str, set[str]]:
    mapping: dict[str, set[str]] = {a: set() for a in aspects}
    for host in host_info.discover_hosts(repo):
        parsed = host_info.parse_host_file(
            (repo / "hosts" / host / "default.nix").read_text(encoding="utf-8")
        )
        for aspect in aspects:
            if aspect in parsed["aspects"]:
                mapping[aspect].add(host)
    return mapping


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", default=None, help="path to the nixos flake")
    parser.add_argument("--host", action="append", default=[], help="host to evaluate (repeatable)")
    parser.add_argument("--aspect", action="append", default=[], help="shared aspect changed (repeatable)")
    parser.add_argument("--format", action="store_true", help="run alejandra before checking")
    parser.add_argument("--flake-check", action="store_true", help="run nix flake check --no-build")
    parser.add_argument("--build", action="store_true", help="actually build the host toplevel")
    parser.add_argument("--json", action="store_true", help="emit JSON")
    args = parser.parse_args()

    repo = Path(args.repo).expanduser() if args.repo else host_info.default_repo()
    if not (repo / "flake.nix").is_file():
        print(f"error: no flake.nix found at {repo}", file=sys.stderr)
        return 2
    if not args.host and not args.aspect:
        print("error: pass at least one --host or --aspect", file=sys.stderr)
        return 2

    results: list[dict] = [check_format(repo, args.format)]

    # Expand aspects to the hosts that list them.
    host_set = set(args.host)
    if args.aspect:
        mapping = hosts_for_aspects(repo, args.aspect)
        for aspect, hosts in mapping.items():
            host_set.update(hosts)
            results.append(
                {
                    "check": "aspect-listed",
                    "aspect": aspect,
                    "passed": bool(hosts),
                    "detail": ", ".join(sorted(hosts)) or "listed by no host (all-aspects check still applies)",
                }
            )

    for host in sorted(host_set):
        system = host_info.infer_system(repo, host) or "x86_64-linux"
        results.append(
            eval_attr(
                repo,
                f"eval:{host}",
                f"nixosConfigurations.{host}.config.system.build.toplevel.drvPath",
            )
        )
        if args.build:
            out = run(
                [
                    "nix",
                    "build",
                    f".#nixosConfigurations.{host}.config.system.build.toplevel",
                    "--no-link",
                    "--print-out-paths",
                ],
                repo,
                timeout=7200,
            )
            results.append(
                {
                    "check": f"build:{host}",
                    "system": system,
                    "passed": out.returncode == 0,
                    "detail": (out.stdout.strip().splitlines() or [""])[-1]
                    if out.returncode == 0
                    else error_line(out.stderr),
                }
            )

    # Shared aspects are also covered by the synthetic check, which type-checks
    # aspects no host lists. Only the x86 allowlist is meaningful there.
    if args.aspect:
        systems = {host_info.infer_system(repo, h) for h in host_set} or {"x86_64-linux"}
        if "x86_64-linux" in systems or not host_set:
            results.append(
                eval_attr(
                    repo,
                    "all-aspects",
                    "checks.x86_64-linux.all-aspects.drvPath",
                )
            )

    if args.flake_check:
        out = run(["nix", "flake", "check", "--no-build"], repo, timeout=3600)
        results.append(
            {
                "check": "flake-check",
                "passed": out.returncode == 0,
                "detail": (out.stdout + out.stderr).strip().splitlines()[-1]
                if (out.stdout + out.stderr).strip()
                else "",
            }
        )

    ok = all(r["passed"] for r in results)
    if args.json:
        print(json.dumps({"repo": str(repo), "ok": ok, "results": results}, indent=2))
    else:
        for r in results:
            status = "PASS" if r["passed"] else "FAIL"
            label = r["check"] + (f" ({r.get('attr', r.get('aspect', r.get('system', '')))})" if r.get("attr") or r.get("aspect") else "")
            print(f"[{status}] {label}")
            if not r["passed"] and r.get("detail"):
                print("       " + r["detail"])
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
