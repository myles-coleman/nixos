#!/usr/bin/env python3
"""Deterministic rendering for new-project-setup.

Renders a lean AGENTS.md with marker-delimited managed regions, appends
.gitignore entries non-destructively, and optionally writes a .env.example from
known key names. Dry-run by default; writes only with --apply. Never reads .env
and never executes repository commands.

This script does not write docs/AI-READINESS-BACKLOG.md, and this catalog ships
no tool that reconciles it.
"""

from __future__ import annotations

import argparse
import difflib
import json
import re
import sys
from pathlib import Path

LINE_BUDGET = 200

MANAGED_IDS = ("package-manager", "commands", "doc-pointers")

DEFAULT_GITIGNORE = {
    "javascript": ["node_modules/", "dist/", ".env"],
    "typescript": ["node_modules/", "dist/", ".env"],
    "python": [".venv/", "__pycache__/", "*.py[cod]", ".env"],
    "rust": ["target/", ".env"],
    "go": ["/bin/", ".env"],
    "java": ["build/", "target/", ".env"],
    "kotlin": ["build/", ".env"],
    "ruby": [".bundle/", "vendor/bundle/", ".env"],
    "php": ["vendor/", ".env"],
    "nix": ["result", "result-*"],
    "zig": ["zig-out/", ".zig-cache/", ".env"],
}

DOC_POINTERS = [
    ("docs/", "Project documentation; read when a task touches architecture or setup."),
]


def _marker_begin(region_id: str) -> str:
    return f"<!-- generated:begin id={region_id} -->"


def _marker_end(region_id: str) -> str:
    return f"<!-- generated:end id={region_id} -->"


def region_block(region_id: str, body: str) -> str:
    return "\n".join([_marker_begin(region_id), body, _marker_end(region_id)])


def build_regions(detection: dict) -> dict:
    package_manager = detection.get("package_manager") or "unknown"
    commands = detection.get("commands", {})
    command_lines = []
    labels = [
        ("install", "Install"),
        ("run", "Run"),
        ("test", "Test"),
        ("lint", "Lint / typecheck"),
        ("build", "Build"),
    ]
    emitted = False
    for key, label in labels:
        if commands.get(key):
            command_lines.append(f"- {label}: " + ", ".join(f"`{c}`" for c in commands[key]))
            emitted = True
    unknown = detection.get("unknown_commands", [])
    for item in unknown:
        command_lines.append(f"- Unknown (referenced but not verified): `{item['command']}` ({item['reason']})")
        emitted = True
    if not emitted:
        command_lines.append("- _No verified commands detected yet._")
    doc_lines = [f"- `{path}`: {note}" for path, note in DOC_POINTERS]
    return {
        "package-manager": f"- Use `{package_manager}` for dependency management.",
        "commands": "\n".join(command_lines),
        "doc-pointers": "\n".join(doc_lines),
    }


def _create_once_sections(answers: dict) -> str:
    glossary = answers.get("glossary") or []
    boundaries = answers.get("boundaries") or {}
    always = boundaries.get("always") or ["Follow the verified commands above", "Keep changes small and reviewed"]
    ask = boundaries.get("ask") or ["Changing public interfaces or generated files"]
    never = boundaries.get("never") or ["Commit secrets or real credentials"]
    glossary_lines = ["## Domain Glossary", ""]
    if glossary:
        for term in glossary:
            if isinstance(term, dict):
                glossary_lines.append(f"- **{term.get('term', '')}** — {term.get('meaning', '')}")
            else:
                glossary_lines.append(f"- {term}")
    else:
        glossary_lines.append("- _Add project-specific terms as they appear._")
    lines = [
        "## Boundaries",
        "",
        "### Always",
        "",
        *[f"- {item}" for item in always],
        "",
        "### Ask First",
        "",
        *[f"- {item}" for item in ask],
        "",
        "### Never",
        "",
        *[f"- {item}" for item in never],
        "",
        "## Generated / Do-Not-Touch Paths",
        "",
        "- _None known yet; add generated paths as they appear._",
        "",
        "## Secret Handling",
        "",
        "- Never hardcode secrets; keep real values out of this file and out of git.",
        "- Only `.env.example` with placeholder key names is committed; never `.env`.",
        "",
        *glossary_lines,
    ]
    return "\n".join(lines)


def render_new_file(detection: dict, answers: dict) -> str:
    purpose = answers.get("purpose") or "Guidance for agents working in this repository."
    regions = build_regions(detection)
    parts = [
        "# AGENTS.md",
        "",
        purpose,
        "",
        "## Package Manager",
        "",
        region_block("package-manager", regions["package-manager"]),
        "",
        "## Commands",
        "",
        region_block("commands", regions["commands"]),
        "",
        _create_once_sections(answers),
        "",
        "## Documentation",
        "",
        region_block("doc-pointers", regions["doc-pointers"]),
        "",
    ]
    text = "\n".join(parts)
    if len(text.splitlines()) >= LINE_BUDGET:
        raise ValueError(f"generated AGENTS.md exceeds {LINE_BUDGET} lines")
    return text


def update_marked(existing: str, detection: dict) -> str:
    regions = build_regions(detection)
    text = existing
    for region_id in MANAGED_IDS:
        block = region_block(region_id, regions[region_id])
        pattern = re.compile(
            r"<!-- generated:begin id=" + re.escape(region_id) + r" -->.*?<!-- generated:end id=" + re.escape(region_id) + r" -->",
            re.DOTALL,
        )
        text = pattern.sub(lambda _m, b=block: b, text)
    return text


def _unified_diff(old: str, new: str, path: str) -> str:
    return "".join(
        difflib.unified_diff(
            old.splitlines(keepends=True),
            new.splitlines(keepends=True),
            fromfile=f"a/{path}",
            tofile=f"b/{path}",
        )
    )


def _write(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")


def apply_agents_md(root: Path, detection: dict, answers: dict, apply: bool) -> dict:
    target = root / "AGENTS.md"
    report = {"path": "AGENTS.md", "action": None, "diff": ""}
    if not target.is_file():
        content = render_new_file(detection, answers)
        report["action"] = "created"
        report["diff"] = _unified_diff("", content, "AGENTS.md")
        if apply:
            _write(target, content)
        return report
    existing = target.read_text(encoding="utf-8")
    if "generated:begin" in existing:
        updated = update_marked(existing, detection)
        report["diff"] = _unified_diff(existing, updated, "AGENTS.md")
        if updated == existing:
            report["action"] = "unchanged"
        else:
            report["action"] = "updated"
            if apply:
                _write(target, updated)
        return report
    sibling = root / "AGENTS.md.generated.md"
    content = render_new_file(detection, answers)
    report["path"] = "AGENTS.md.generated.md"
    report["action"] = "sibling"
    report["diff"] = _unified_diff("", content, "AGENTS.md.generated.md")
    if apply:
        _write(sibling, content)
    return report


def apply_gitignore(root: Path, entries: list[str], apply: bool) -> dict:
    target = root / ".gitignore"
    existing = target.read_text(encoding="utf-8") if target.is_file() else ""
    lines = existing.splitlines()
    present = {line.strip() for line in lines}
    added = [entry for entry in entries if entry not in present]
    report = {"path": ".gitignore", "action": None, "diff": ""}
    if not added:
        report["action"] = "unchanged"
        return report
    new_lines = lines + ([] if not lines or lines[-1] == "" else [""]) + added + [""]
    content = "\n".join(new_lines)
    report["action"] = "created" if not target.is_file() else "updated"
    report["diff"] = _unified_diff(existing, content, ".gitignore")
    if apply:
        _write(target, content)
    return report


def apply_env_example(root: Path, keys: list[str], apply: bool) -> dict | None:
    if not keys:
        return None
    target = root / ".env.example"
    existing = target.read_text(encoding="utf-8") if target.is_file() else ""
    present = {line.split("=", 1)[0].strip() for line in existing.splitlines() if "=" in line}
    added = [f"{key}=" for key in keys if key not in present]
    report = {"path": ".env.example", "action": None, "diff": ""}
    if not added:
        report["action"] = "unchanged"
        return report
    new_lines = existing.splitlines() + ([] if not existing or existing.endswith("\n") else [""]) + added + [""]
    content = "\n".join(new_lines)
    report["action"] = "created" if not target.is_file() else "updated"
    report["diff"] = _unified_diff(existing, content, ".env.example")
    if apply:
        _write(target, content)
    return report


def run(root: Path, detection: dict, answers: dict, apply: bool, env_keys: list[str]) -> list[dict]:
    reports = [apply_agents_md(root, detection, answers, apply)]
    languages = detection.get("languages", [])
    entries = []
    for language in languages:
        entries.extend(DEFAULT_GITIGNORE.get(language, []))
    reports.append(apply_gitignore(root, entries, apply))
    env_report = apply_env_example(root, env_keys, apply)
    if env_report:
        reports.append(env_report)
    return reports


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Render AGENTS.md and deferred artifacts.")
    parser.add_argument("--path", default=".", help="Target repository root.")
    parser.add_argument("--plan", required=True, help="Detection JSON produced by detect.py.")
    parser.add_argument("--answers", help="Optional interview answers JSON.")
    parser.add_argument("--apply", action="store_true", help="Write changes (default is dry-run).")
    parser.add_argument("--env-keys", default="", help="Comma-separated known env key names.")
    parser.add_argument("--json", action="store_true", help="Emit the report as JSON.")
    args = parser.parse_args(argv)
    root = Path(args.path).resolve()
    detection = json.loads(Path(args.plan).read_text(encoding="utf-8"))
    answers = json.loads(Path(args.answers).read_text(encoding="utf-8")) if args.answers else {}
    env_keys = [key.strip() for key in args.env_keys.split(",") if key.strip()]
    reports = run(root, detection, answers, args.apply, env_keys)
    if args.json:
        print(json.dumps(reports, indent=2, sort_keys=True))
    else:
        mode = "apply" if args.apply else "dry-run"
        print(f"render ({mode}):")
        for report in reports:
            print(f"- {report['path']}: {report['action']}")
            if report["diff"]:
                print(report["diff"])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
