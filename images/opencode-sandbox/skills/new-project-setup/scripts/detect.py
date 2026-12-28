#!/usr/bin/env python3
"""Deterministic detection and command verification for new-project-setup.

Standard library only. Reads repository manifests and lockfiles, identifies the
language(s), framework(s), package manager, and candidate commands, and verifies
each emitted command against the manifest it came from. Never executes any
repository-defined command.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import tomllib
from pathlib import Path

# Scoping/manifest core for this skill.
sys.path.insert(0, str(Path(__file__).resolve().parent))
import readiness_core as core  # noqa: E402

MANIFEST_NAMES = {
    "package.json",
    "pyproject.toml",
    "Cargo.toml",
    "go.mod",
    "flake.nix",
    "Makefile",
    "makefile",
    "GNUmakefile",
    "justfile",
    "Justfile",
    "deno.json",
    "deno.jsonc",
    "composer.json",
    "Gemfile",
    "build.gradle",
    "build.gradle.kts",
    "pom.xml",
    "build.zig",
    "requirements.txt",
    "setup.py",
}

SKIP_DIRS = {
    ".git",
    "node_modules",
    ".venv",
    "venv",
    "target",
    "dist",
    ".next",
    ".turbo",
    "__pycache__",
}

LOCKFILE_PM = {
    "package-lock.json": "npm",
    "yarn.lock": "yarn",
    "pnpm-lock.yaml": "pnpm",
    "bun.lockb": "bun",
    "bun.lock": "bun",
    "poetry.lock": "poetry",
    "uv.lock": "uv",
    "Pipfile.lock": "pipenv",
    "Cargo.lock": "cargo",
    "go.sum": "go",
    "Gemfile.lock": "bundler",
    "composer.lock": "composer",
}

NODE_FRAMEWORKS = {
    "react",
    "react-dom",
    "next",
    "vue",
    "nuxt",
    "svelte",
    "@angular/core",
    "express",
    "fastify",
    "koa",
    "@nestjs/core",
    "astro",
    "solid-js",
}

PY_FRAMEWORKS = {
    "django": "django",
    "flask": "flask",
    "fastapi": "fastapi",
    "starlette": "starlette",
    "aiohttp": "aiohttp",
}

INSTALL_CMD = {
    "npm": "npm install",
    "yarn": "yarn install",
    "pnpm": "pnpm install",
    "bun": "bun install",
    "poetry": "poetry install",
    "uv": "uv sync",
    "pipenv": "pipenv install",
}

WORKSPACE_FILES = ("pnpm-workspace.yaml", "go.work", "nx.json", "turbo.json", "lerna.json")


def _iter_files(root: Path):
    for path in sorted(root.rglob("*")):
        if not path.is_file():
            continue
        rel = path.relative_to(root)
        if any(part in SKIP_DIRS for part in rel.parts):
            continue
        yield path, rel


def find_manifests(root: Path) -> list[Path]:
    rels = [rel.as_posix() for _, rel in _iter_files(root)]
    return [root / rel for rel in core.discover_manifests(root, rels)]


def detect_package_manager(root: Path, filenames: set[str], default=None) -> str | None:
    for name, pm in LOCKFILE_PM.items():
        if name in filenames:
            return pm
    return default


def _load_toml(path: Path) -> dict:
    try:
        return tomllib.loads(path.read_text(encoding="utf-8"))
    except (tomllib.TOMLDecodeError, OSError):
        return {}


def _read_json(path: Path) -> dict:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        return {}


def _add(commands: dict, category: str, command: str) -> None:
    commands.setdefault(category, [])
    if command not in commands[category]:
        commands[category].append(command)


def detect_node(root: Path, manifest: Path, commands: dict, result: dict) -> None:
    data = _read_json(manifest)
    scripts = data.get("scripts", {}) or {}
    deps = {**data.get("dependencies", {}), **data.get("devDependencies", {})}
    pm = result.get("package_manager") or "npm"
    install = INSTALL_CMD.get(pm, f"{pm} install")
    _add(commands, "install", install)
    script_cmd = {"yarn": "{pm} {name}", "pnpm": "pnpm {name}", "bun": "bun run {name}"}.get(
        pm, "npm run {name}"
    )
    for category, names in {
        "run": ("dev", "start"),
        "test": ("test",),
        "lint": ("lint", "typecheck"),
        "build": ("build",),
    }.items():
        for name in names:
            if name in scripts:
                _add(commands, category, script_cmd.format(pm=pm, name=name))
    for framework in sorted(set(deps) & NODE_FRAMEWORKS):
        if framework not in result["frameworks"]:
            result["frameworks"].append(framework)
    result.setdefault("_script_names", set()).update(scripts)


def detect_python(root: Path, manifest: Path, commands: dict, result: dict) -> None:
    data = _load_toml(manifest)
    deps = set()
    project = data.get("project", {})
    for dep in project.get("dependencies", []) or []:
        deps.add(re.split(r"[<>=\[ ]", dep, 1)[0].lower())
    for dep in data.get("tool", {}).get("poetry", {}).get("dependencies", {}) or {}:
        deps.add(dep.lower())
    tool = data.get("tool", {})
    has_build = "build-system" in data
    if result.get("package_manager") == "uv" or has_build:
        _add(commands, "install", INSTALL_CMD.get(result.get("package_manager", "pip"), "pip install -e ."))
    elif Path(root, "requirements.txt").is_file():
        _add(commands, "install", "pip install -r requirements.txt")
    if "pytest" in tool or "pytest" in deps:
        _add(commands, "test", "pytest")
    if "ruff" in tool:
        _add(commands, "lint", "ruff check .")
    if "mypy" in tool:
        _add(commands, "lint", "mypy .")
    if has_build:
        _add(commands, "build", "python -m build")
    for dep in deps:
        if dep in PY_FRAMEWORKS and PY_FRAMEWORKS[dep] not in result["frameworks"]:
            result["frameworks"].append(PY_FRAMEWORKS[dep])


def detect_cargo(root: Path, manifest: Path, commands: dict, result: dict) -> None:
    _add(commands, "build", "cargo build")
    _add(commands, "run", "cargo run")
    _add(commands, "test", "cargo test")
    _add(commands, "lint", "cargo clippy")


def detect_go(root: Path, manifest: Path, commands: dict, result: dict) -> None:
    _add(commands, "install", "go mod download")
    _add(commands, "build", "go build ./...")
    _add(commands, "run", "go run .")
    _add(commands, "test", "go test ./...")
    _add(commands, "lint", "go vet ./...")


def _makefile_targets(manifest: Path) -> list[str]:
    targets = []
    pattern = re.compile(r"^([A-Za-z0-9_.-]+)\s*:(?!=)")
    for line in manifest.read_text(encoding="utf-8", errors="replace").splitlines():
        if line.startswith("\t") or line.startswith(" "):
            continue
        match = pattern.match(line)
        if match and not match.group(1).startswith("."):
            targets.append(match.group(1))
    return targets


def detect_make(root: Path, manifest: Path, commands: dict, result: dict) -> None:
    for target in _makefile_targets(manifest):
        lowered = target.lower()
        if "test" in lowered:
            _add(commands, "test", f"make {target}")
        elif any(word in lowered for word in ("lint", "fmt", "format", "check")):
            _add(commands, "lint", f"make {target}")
        elif lowered == "all" or "build" in lowered:
            _add(commands, "build", f"make {target}")
        elif any(word in lowered for word in ("install", "setup", "deps", "bootstrap")):
            _add(commands, "install", f"make {target}")
        elif any(word in lowered for word in ("run", "dev", "serve", "start")):
            _add(commands, "run", f"make {target}")
    result.setdefault("_make_targets", set()).update(_makefile_targets(manifest))


def detect_just(root: Path, manifest: Path, commands: dict, result: dict) -> None:
    recipes = []
    for line in manifest.read_text(encoding="utf-8", errors="replace").splitlines():
        match = re.match(r"^([A-Za-z0-9_-]+)\s*(?::=|\S*\s*:)", line)
        if match and not line.startswith((" ", "\t", "#", "@")):
            recipes.append(match.group(1))
    for recipe in recipes:
        _add(commands, "run", f"just {recipe}")


def detect_deno(root: Path, manifest: Path, commands: dict, result: dict) -> None:
    _add(commands, "test", "deno test")
    _add(commands, "lint", "deno lint")
    _add(commands, "build", "deno fmt --check")


def detect_composer(root: Path, manifest: Path, commands: dict, result: dict) -> None:
    _add(commands, "install", "composer install")
    data = _read_json(manifest)
    for name in data.get("scripts", {}) or {}:
        _add(commands, "run", f"composer {name}")


def detect_gem(root: Path, manifest: Path, commands: dict, result: dict) -> None:
    _add(commands, "install", "bundle install")
    if Path(root, "spec").is_dir():
        _add(commands, "test", "bundle exec rspec")
    if Path(root, "Rakefile").is_file():
        _add(commands, "test", "bundle exec rake test")


def detect_gradle(root: Path, manifest: Path, commands: dict, result: dict) -> None:
    wrapper = "./gradlew" if Path(root, "gradlew").is_file() else "gradle"
    _add(commands, "build", f"{wrapper} build")
    _add(commands, "test", f"{wrapper} test")
    _add(commands, "run", f"{wrapper} run")


def detect_maven(root: Path, manifest: Path, commands: dict, result: dict) -> None:
    wrapper = "./mvnw" if Path(root, "mvnw").is_file() else "mvn"
    _add(commands, "build", f"{wrapper} package")
    _add(commands, "test", f"{wrapper} test")


def detect_zig(root: Path, manifest: Path, commands: dict, result: dict) -> None:
    _add(commands, "build", "zig build")
    _add(commands, "test", "zig build test")


def _language_for(manifest: Path) -> str | None:
    return {
        "package.json": "javascript",
        "pyproject.toml": "python",
        "setup.py": "python",
        "requirements.txt": "python",
        "Cargo.toml": "rust",
        "go.mod": "go",
        "flake.nix": "nix",
        "Makefile": "make",
        "makefile": "make",
        "GNUmakefile": "make",
        "justfile": "just",
        "Justfile": "just",
        "deno.json": "typescript",
        "deno.jsonc": "typescript",
        "composer.json": "php",
        "Gemfile": "ruby",
        "build.gradle": "java",
        "build.gradle.kts": "kotlin",
        "pom.xml": "java",
        "build.zig": "zig",
    }.get(manifest.name)


def _detect_workspace(root: Path, manifests: list[Path]) -> dict:
    workspace = {"is_workspace": False, "type": None, "packages": []}
    pnpm = root / "pnpm-workspace.yaml"
    if pnpm.is_file():
        workspace["is_workspace"] = True
        workspace["type"] = "pnpm-workspace"
        workspace["packages"] = _workspace_globs(pnpm.read_text(encoding="utf-8", errors="replace"))
        return workspace
    if Path(root, "go.work").is_file():
        workspace["is_workspace"] = True
        workspace["type"] = "go-work"
    root_pkg = root / "package.json"
    if root_pkg.is_file():
        data = _read_json(root_pkg)
        workspaces = data.get("workspaces")
        if workspaces:
            workspace["is_workspace"] = True
            workspace["type"] = workspace["type"] or "npm-workspaces"
            if isinstance(workspaces, dict):
                workspace["packages"] = list(workspaces.get("packages", []))
            elif isinstance(workspaces, list):
                workspace["packages"] = list(workspaces)
    if Path(root, "Cargo.toml").is_file():
        cargo = _load_toml(root / "Cargo.toml")
        members = cargo.get("workspace", {}).get("members")
        if members:
            workspace["is_workspace"] = True
            workspace["type"] = workspace["type"] or "cargo-workspace"
            workspace["packages"] = list(members)
    for marker in ("nx.json", "turbo.json"):
        if (root / marker).is_file() and workspace["is_workspace"]:
            workspace["type"] = workspace["type"] or marker
    return workspace


def _workspace_globs(text: str) -> list[str]:
    globs = []
    in_packages = False
    for line in text.splitlines():
        if re.match(r"^\s*packages\s*:", line):
            in_packages = True
            continue
        if in_packages:
            match = re.match(r"^\s*-\s*['\"]?([^'\"#]+)['\"]?\s*$", line)
            if match:
                globs.append(match.group(1).strip())
            elif line.strip() and not line.startswith((" ", "\t", "#")):
                in_packages = False
    return globs


def detect_unknown_references(root: Path, manifests: list[Path], commands: dict) -> list[dict]:
    workflow_dir = root / ".github" / "workflows"
    if not workflow_dir.is_dir():
        return []
    scripts = set()
    for manifest in manifests:
        if manifest.name == "package.json":
            scripts.update((_read_json(manifest).get("scripts") or {}).keys())
    make_targets = set()
    for manifest in manifests:
        if manifest.name in ("Makefile", "makefile", "GNUmakefile"):
            make_targets.update(_makefile_targets(manifest))
    emitted = {cmd for cmds in commands.values() for cmd in cmds}
    unknown = []
    patterns = [
        (re.compile(r"npm run ([A-Za-z0-9:_-]+)"), "package.json script"),
        (re.compile(r"pnpm (?:run )?([A-Za-z0-9:_-]+)"), "package.json script"),
        (re.compile(r"make ([A-Za-z0-9_.-]+)"), "Makefile target"),
    ]
    for path in sorted(workflow_dir.glob("*")):
        if path.suffix not in (".yml", ".yaml"):
            continue
        for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
            stripped = line.strip()
            if not stripped.startswith(("run:", "- run:")):
                continue
            for pattern, kind in patterns:
                match = pattern.search(stripped)
                if not match:
                    continue
                command = match.group(0)
                name = match.group(1)
                if command in emitted:
                    continue
                known = name in scripts if kind == "package.json script" else name in make_targets
                if not known:
                    unknown.append({"command": command, "reason": f"no {kind} named '{name}'"})
    return unknown


def detect(root: Path) -> dict:
    manifests = find_manifests(root)
    filenames = {p.name for p in manifests}
    filenames.update(p.name for p, _ in _iter_files(root))
    result = {
        "root": str(root),
        "manifests": [str(p.relative_to(root)) for p in manifests],
        "languages": [],
        "frameworks": [],
        "package_manager": detect_package_manager(root, filenames),
        "commands": {},
        "unknown_commands": [],
        "workspace": _detect_workspace(root, manifests),
    }
    commands: dict = {}
    handlers = {
        "package.json": detect_node,
        "pyproject.toml": detect_python,
        "Cargo.toml": detect_cargo,
        "go.mod": detect_go,
        "Makefile": detect_make,
        "makefile": detect_make,
        "GNUmakefile": detect_make,
        "justfile": detect_just,
        "Justfile": detect_just,
        "deno.json": detect_deno,
        "deno.jsonc": detect_deno,
        "composer.json": detect_composer,
        "Gemfile": detect_gem,
        "build.gradle": detect_gradle,
        "build.gradle.kts": detect_gradle,
        "pom.xml": detect_maven,
        "build.zig": detect_zig,
    }
    for manifest in manifests:
        language = _language_for(manifest)
        if language and language not in result["languages"]:
            result["languages"].append(language)
        handler = handlers.get(manifest.name)
        if handler:
            handler(root, manifest, commands, result)
    result["commands"] = commands
    unknown = detect_unknown_references(root, manifests, commands)
    for item in unknown:
        if item not in result["unknown_commands"]:
            result["unknown_commands"].append(item)
    result = {key: value for key, value in result.items() if not key.startswith("_")}
    return result


def resolve_mode(root: Path) -> dict:
    is_git = (root / ".git").exists() or _inside_git(root)
    has_manifest = bool(find_manifests(root))
    has_agents = (root / "AGENTS.md").is_file()
    reasons = []
    if not has_manifest:
        mode = "refuse-empty"
        reasons.append("no manifest found; create the base project scaffold first")
    elif not is_git:
        mode = "refuse-no-git"
        reasons.append("not inside a git repository; run 'git init' first")
    elif has_agents:
        mode = "defer-to-existing"
        reasons.append("AGENTS.md already exists; defer to it instead of competing")
    else:
        mode = "write-new"
        reasons.append("manifest and git repository present; ready to write AGENTS.md")
    return {
        "root": str(root),
        "mode": mode,
        "reasons": reasons,
        "is_git": is_git,
        "has_manifest": has_manifest,
        "has_agents_md": has_agents,
    }


def _inside_git(root: Path) -> bool:
    try:
        core.resolve_root(root)
        return True
    except core.ScopingError:
        return False


def _print(data: dict, as_json: bool, stream) -> None:
    if as_json:
        print(json.dumps(data, indent=2, sort_keys=True), file=stream)
    else:
        for key, value in data.items():
            print(f"{key}: {json.dumps(value)}", file=stream)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Detect stack and verify commands.")
    parser.add_argument("--path", default=".", help="Target repository root.")
    parser.add_argument("--json", action="store_true", help="Emit machine-readable JSON.")
    parser.add_argument("--preflight", action="store_true", help="Resolve the operating mode.")
    args = parser.parse_args(argv)
    root = Path(args.path).resolve()
    if args.preflight:
        result = resolve_mode(root)
        _print(result, args.json, sys.stdout)
        return 2 if result["mode"].startswith("refuse") else 0
    result = detect(root)
    if not result["manifests"]:
        _print(result, args.json, sys.stderr)
        print("detect: no supported manifest found", file=sys.stderr)
        return 1
    _print(result, args.json, sys.stdout)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
