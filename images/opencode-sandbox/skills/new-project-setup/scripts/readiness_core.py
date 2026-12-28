#!/usr/bin/env python3
"""Scoping/manifest core for new-project-setup.

Python 3 standard library only. Deterministic, read-only, offline.

This module is self-owned: it is the only copy in the catalog and is not
vendored from anywhere. ``tests/test_readiness_core.py`` pins the scoping and
manifest behavior it must keep.
"""

from __future__ import annotations

import os
import subprocess
from pathlib import Path

MANIFEST_NAMES = frozenset(
    {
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
)

SKIP_DIRS = frozenset(
    {
        ".git",
        "node_modules",
        ".venv",
        "venv",
        "target",
        "dist",
        ".next",
        ".turbo",
        "__pycache__",
        ".mypy_cache",
        ".ruff_cache",
        ".pytest_cache",
    }
)

# Path prefixes that must never be ingested when scoping a repository: regression
# fixtures and any directory that is itself an Agent Skill (a vendored copy).
FIXTURE_PREFIXES = ("tests/fixtures/",)
SKILL_MARKER = "SKILL.md"

# Outputs readiness audits write themselves; excluded from evidence scans. The
# report and baseline names are historical: no tool in this catalog writes them now,
# but a repository audited before the switch may still carry them.
OWN_OUTPUTS = frozenset(
    {
        "docs/AI-READINESS-REPORT.md",
        "docs/AI-READINESS-BACKLOG.md",
        ".repo-readiness-baseline.json",
    }
)


class ScopingError(RuntimeError):
    """Raised when read-only git scoping fails (a tool error, never a silent unknown)."""


def _git(root, *args):
    cmd = [
        "git",
        "-c",
        "core.excludesFile=/dev/null",
        "-c",
        "core.quotepath=false",
        "-C",
        str(root),
        *args,
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    except OSError as exc:  # git not installed / not executable
        raise ScopingError(f"git invocation failed: {exc}") from exc
    if proc.returncode != 0:
        raise ScopingError(proc.stderr.strip() or f"git exited {proc.returncode}")
    return proc.stdout


def resolve_root(path=".", root=None):
    """Resolve the repository root.

    An explicit ``root`` always wins (package-scoped audits). Otherwise the root
    is resolved with read-only git plumbing. Git failure is a tool error.
    """
    if root is not None:
        return Path(root).resolve()
    base = Path(path).resolve()
    top = _git(base, "rev-parse", "--show-toplevel").strip()
    if not top:
        raise ScopingError("git rev-parse returned no toplevel")
    return Path(top).resolve()


def _ls_files(root, *args):
    out = _git(root, "ls-files", "-z", "--full-name", *args)
    return [entry for entry in out.split("\0") if entry]


def tracked_files(root):
    """Index/worktree-tracked files (repo-relative POSIX paths)."""
    return set(_ls_files(root, "--cached"))


def untracked_files(root):
    """Untracked, non-ignored files (repo-relative POSIX paths)."""
    return set(_ls_files(root, "--others", "--exclude-standard"))


class Scoping:
    """A deterministic snapshot of a repository's tracked/untracked boundary."""

    def __init__(self, root, tracked, untracked):
        self.root = Path(root)
        self.tracked = frozenset(tracked)
        self.untracked = frozenset(untracked)

    @property
    def files(self):
        return self.tracked | self.untracked


def scoping_for(root):
    root = Path(root).resolve()
    return Scoping(root, tracked_files(root), untracked_files(root))


def walk_files(root):
    """Deterministic disk walk (codepoint-sorted, repo-relative POSIX paths).

    Used when scanning an explicit path that is not necessarily its own git
    repository (for example a stack fixture). ``SKIP_DIRS`` are pruned.
    """
    root = Path(root)
    found = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIRS)
        for name in sorted(filenames):
            path = Path(dirpath) / name
            rel = path.relative_to(root).as_posix()
            found.append(rel)
    return sorted(found)


def is_under(rel, prefix):
    return rel == prefix or rel.startswith(prefix + "/")


def is_fixture_path(rel):
    posix = rel.replace(os.sep, "/")
    return any(posix == p.rstrip("/") or posix.startswith(p) for p in FIXTURE_PREFIXES)


def skill_dirs(files):
    """Directories that are themselves Agent Skills (contain a SKILL.md)."""
    dirs = set()
    for rel in files:
        posix = rel.replace(os.sep, "/")
        if posix.endswith("/" + SKILL_MARKER) or posix == SKILL_MARKER:
            dirs.add(posix[: -len("/" + SKILL_MARKER)] if posix != SKILL_MARKER else "")
    return dirs


def is_excluded(rel, skill_dir_set):
    """True when ``rel`` must not be ingested as target-repo content."""
    if is_fixture_path(rel):
        return True
    for d in skill_dir_set:
        if d and is_under(rel, d):
            return True
    return False


def discover_manifests(root, files=None):
    """Return codepoint-sorted repo-relative manifest paths.

    Excludes regression fixtures (``tests/fixtures/**``) and manifests that live
    inside a vendored Agent Skill directory. This is the fix for the known
    recursive-ingestion bug.
    """
    rels = sorted(files if files is not None else walk_files(root))
    skill_dir_set = skill_dirs(rels)
    found = []
    for rel in rels:
        posix = rel.replace(os.sep, "/")
        if posix.rsplit("/", 1)[-1] not in MANIFEST_NAMES:
            continue
        if is_excluded(posix, skill_dir_set):
            continue
        found.append(posix)
    return sorted(set(found))


def head_info(root):
    """Return the git HEAD SHA and commit date (never the wall clock)."""
    try:
        out = _git(root, "log", "-1", "--format=%H%n%cI")
    except ScopingError:
        return {"sha": "", "date": ""}
    lines = out.strip().splitlines()
    return {"sha": lines[0] if lines else "", "date": lines[1] if len(lines) > 1 else ""}


def read_capped(path, max_bytes):
    """Read a text file, raising OSError on read failure and ValueError when too big."""
    if path.stat().st_size > max_bytes:
        raise ValueError("skipped_oversize")
    return path.read_text(encoding="utf-8", errors="replace")


def sha256_file(path):
    import hashlib

    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()
