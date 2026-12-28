#!/usr/bin/env python3
"""Harness-agnostic runner for skill-creator's eval loops.

The eval loops need to drive an agent harness non-interactively in two ways:

* a one-shot text completion, used to rewrite a skill's description, and
* a trigger run that reports whether the harness loaded a skill for a query.

Historically the scripts shelled out to Claude Code (``claude -p``). This module
keeps all harness coupling in one place so the skill works with opencode, Claude
Code, or a user-supplied command.

Select a runner with ``$SKILL_CREATOR_RUNNER`` (``opencode`` | ``claude`` |
``custom``). When unset, the first available of opencode, then Claude Code is
used. ``$SKILL_CREATOR_RUNNER_ARGS`` may hold extra shell-split arguments
appended to every runner invocation.

Custom commands (``SKILL_CREATOR_RUNNER=custom``):

* ``SKILL_CREATOR_COMPLETE_CMD`` - shell command; prompt on stdin, completion on
  stdout.
* ``SKILL_CREATOR_TRIGGER_CMD`` - shell command; exit 0 when the skill
  triggered. The environment carries ``SKILL_QUERY``, ``SKILL_NAME``,
  ``SKILL_MARKER``, ``SKILL_DESCRIPTION``, ``SKILL_PROJECT_ROOT``.
"""

from __future__ import annotations

import json
import os
import select
import shlex
import shutil
import subprocess
import tempfile
import time
import uuid
from pathlib import Path


class RunnerUnavailable(RuntimeError):
    """No usable agent harness could be resolved."""


def _extra_args() -> list[str]:
    override = os.environ.get("SKILL_CREATOR_RUNNER_ARGS", "")
    return shlex.split(override) if override else []


# Variables that leak the *calling* agent session into a nested harness run.
# ``opencode run`` started from inside an opencode session would otherwise
# attach to the parent session instead of starting an isolated one, so trigger
# evals silently inherit the caller's context and become unreliable.
_PARENT_SESSION_ENV = frozenset(
    {
        "CLAUDECODE",
        "OPENCODE",
        "OPENCODE_SESSION_ID",
        "OPENCODE_PID",
        "OPENCODE_TERMINAL",
        "OPENCODE_DB",
        "AI_AGENT",
        "AGENT",
    }
)


def _clean_env() -> dict[str, str]:
    return {k: v for k, v in os.environ.items() if k not in _PARENT_SESSION_ENV}


class Runner:
    """Base class for a non-interactive agent harness."""

    name = "runner"

    @classmethod
    def available(cls) -> bool:
        return False

    def complete(self, prompt: str, model: str | None, timeout: int = 300) -> str:
        raise NotImplementedError

    def run_trigger(
        self,
        query: str,
        skill_name: str,
        skill_description: str,
        project_root: Path,
        model: str | None = None,
        timeout: int = 30,
    ) -> bool:
        raise NotImplementedError


class OpenCodeRunner(Runner):
    """Adapter for opencode (``opencode run <query> --format json``)."""

    name = "opencode"

    @classmethod
    def available(cls) -> bool:
        return shutil.which("opencode") is not None

    def complete(self, prompt: str, model: str | None, timeout: int = 300) -> str:
        # --standalone boots a private server in this process's cwd instead of
        # attaching to the shared background service, whose project location is
        # fixed and would otherwise be inherited.
        cmd = ["opencode", "run", prompt, "--format", "json", "--standalone", *_extra_args()]
        if model:
            cmd.extend(["-m", model])
        result = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=timeout,
        )
        if result.returncode != 0:
            raise RuntimeError(
                f"opencode run exited {result.returncode}\nstderr: {result.stderr}"
            )
        chunks = []
        for line in result.stdout.splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                continue
            part = event.get("part", {})
            if event.get("type") == "text" and part.get("type") == "text":
                chunks.append(part.get("text", ""))
        return "".join(chunks)

    def run_trigger(
        self,
        query: str,
        skill_name: str,
        skill_description: str,
        project_root: Path,
        model: str | None = None,
        timeout: int = 30,
    ) -> bool:
        marker = f"{skill_name}-skill-{uuid.uuid4().hex[:8]}"
        # Give each probe its own project root. The eval loop runs many probes
        # concurrently against one project, so a shared root would put every
        # probe's throwaway skill in the same .opencode/skills/ directory.
        # opencode may then load a sibling whose description matches just as
        # well, while the probe looks for its own marker and records a miss.
        # A private root means the only skill opencode can find is this one.
        run_root = Path(tempfile.mkdtemp(prefix=f"skill-trigger-{marker}-"))
        skill_dir = run_root / ".opencode" / "skills" / marker
        skill_file = skill_dir / "SKILL.md"
        try:
            skill_dir.mkdir(parents=True, exist_ok=True)
            skill_file.write_text(
                "---\n"
                f"name: {marker}\n"
                "description: |\n"
                f"  {'  '.join(skill_description.splitlines()) or marker}\n"
                "---\n\n"
                f"# {marker}\n\n"
                f"This skill handles: {skill_description}\n"
            )

            cmd = ["opencode", "run", query, "--format", "json", "--auto", *_extra_args()]
            if model:
                cmd.extend(["-m", model])

            process = subprocess.Popen(
                cmd,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                cwd=str(run_root),
                env=_clean_env(),
            )
            return self._scan_stream(process, marker, timeout)
        finally:
            shutil.rmtree(run_root, ignore_errors=True)

    @staticmethod
    def _scan_stream(process, marker: str, timeout: int) -> bool:
        start_time = time.time()
        buffer = ""
        try:
            while True:
                if process.poll() is not None:
                    # The process may buffer its JSON until exit; drain and
                    # parse whatever is left instead of dropping it.
                    remaining = process.stdout.read()
                    if remaining:
                        buffer += remaining.decode("utf-8", errors="replace")
                    _, hit = _drain_opencode_lines(buffer, marker)
                    return hit
                remaining_time = timeout - (time.time() - start_time)
                if remaining_time <= 0:
                    return False
                ready, _, _ = select.select(
                    [process.stdout], [], [], min(1.0, remaining_time)
                )
                if not ready:
                    continue
                chunk = os.read(process.stdout.fileno(), 8192)
                if not chunk:
                    continue
                buffer += chunk.decode("utf-8", errors="replace")
                buffer, hit = _drain_opencode_lines(buffer, marker)
                if hit:
                    return True
        finally:
            if process.poll() is None:
                process.kill()
                process.wait()


def _opencode_event_hits(event: dict, marker: str) -> bool:
    if event.get("type") != "tool_use":
        return False
    part = event.get("part", {})
    if part.get("type") != "tool":
        return False
    state = part.get("state", {})
    tool_input = state.get("input", {}) or {}
    if not isinstance(tool_input, dict):
        tool_input = {}
    if part.get("tool") in ("skill", "Skill"):
        # opencode v1 sent {"name": ...}; v2 sends {"id": ...}. Accept both.
        name = tool_input.get("name") or tool_input.get("id") or ""
        return name == marker
    if part.get("tool") in ("read", "Read"):
        # opencode v1 used {"filePath": ...}; v2 uses {"path": ...}.
        target = (
            tool_input.get("filePath")
            or tool_input.get("file_path")
            or tool_input.get("path")
            or ""
        )
        return marker in str(target)
    return False


def _drain_opencode_lines(buffer: str, marker: str) -> tuple[str, bool]:
    """Parse complete JSON lines from ``buffer``; return the leftover and hit."""
    while "\n" in buffer:
        line, buffer = buffer.split("\n", 1)
        line = line.strip()
        if not line:
            continue
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        if _opencode_event_hits(event, marker):
            return buffer, True
    return buffer, False


class ClaudeRunner(Runner):
    """Adapter for Claude Code (``claude -p``)."""

    name = "claude"

    @classmethod
    def available(cls) -> bool:
        return shutil.which("claude") is not None

    def complete(self, prompt: str, model: str | None, timeout: int = 300) -> str:
        cmd = ["claude", "-p", "--output-format", "text", *_extra_args()]
        if model:
            cmd.extend(["--model", model])
        result = subprocess.run(
            cmd,
            input=prompt,
            capture_output=True,
            text=True,
            env=_clean_env(),
            timeout=timeout,
        )
        if result.returncode != 0:
            raise RuntimeError(
                f"claude -p exited {result.returncode}\nstderr: {result.stderr}"
            )
        return result.stdout

    def run_trigger(
        self,
        query: str,
        skill_name: str,
        skill_description: str,
        project_root: Path,
        model: str | None = None,
        timeout: int = 30,
    ) -> bool:
        marker = f"{skill_name}-skill-{uuid.uuid4().hex[:8]}"
        commands_dir = Path(project_root) / ".claude" / "commands"
        command_file = commands_dir / f"{marker}.md"
        try:
            commands_dir.mkdir(parents=True, exist_ok=True)
            indented = "\n  ".join(skill_description.split("\n"))
            command_file.write_text(
                "---\n"
                "description: |\n"
                f"  {indented}\n"
                "---\n\n"
                f"# {skill_name}\n\n"
                f"This skill handles: {skill_description}\n"
            )

            cmd = [
                "claude",
                "-p", query,
                "--output-format", "stream-json",
                "--verbose",
                "--include-partial-messages",
                *_extra_args(),
            ]
            if model:
                cmd.extend(["--model", model])

            process = subprocess.Popen(
                cmd,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                cwd=str(project_root),
                env=_clean_env(),
            )
            return self._scan_stream(process, marker, timeout)
        finally:
            if command_file.exists():
                command_file.unlink()

    @staticmethod
    def _scan_stream(process, marker: str, timeout: int) -> bool:
        triggered = False
        start_time = time.time()
        buffer = ""
        pending_tool_name = None
        accumulated_json = ""
        try:
            while time.time() - start_time < timeout:
                if process.poll() is not None:
                    remaining = process.stdout.read()
                    if remaining:
                        buffer += remaining.decode("utf-8", errors="replace")
                    break
                ready, _, _ = select.select([process.stdout], [], [], 1.0)
                if not ready:
                    continue
                chunk = os.read(process.stdout.fileno(), 8192)
                if not chunk:
                    break
                buffer += chunk.decode("utf-8", errors="replace")
                while "\n" in buffer:
                    line, buffer = buffer.split("\n", 1)
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        event = json.loads(line)
                    except json.JSONDecodeError:
                        continue

                    if event.get("type") == "stream_event":
                        se = event.get("event", {})
                        se_type = se.get("type", "")
                        if se_type == "content_block_start":
                            cb = se.get("content_block", {})
                            if cb.get("type") == "tool_use":
                                tool_name = cb.get("name", "")
                                if tool_name in ("Skill", "Read"):
                                    pending_tool_name = tool_name
                                    accumulated_json = ""
                                else:
                                    return False
                        elif se_type == "content_block_delta" and pending_tool_name:
                            delta = se.get("delta", {})
                            if delta.get("type") == "input_json_delta":
                                accumulated_json += delta.get("partial_json", "")
                                if marker in accumulated_json:
                                    return True
                        elif se_type in ("content_block_stop", "message_stop"):
                            if pending_tool_name:
                                return marker in accumulated_json
                            if se_type == "message_stop":
                                return False
                    elif event.get("type") == "assistant":
                        message = event.get("message", {})
                        for item in message.get("content", []):
                            if item.get("type") != "tool_use":
                                continue
                            tool_name = item.get("name", "")
                            tool_input = item.get("input", {})
                            if tool_name == "Skill" and marker in tool_input.get("skill", ""):
                                triggered = True
                            elif tool_name == "Read" and marker in tool_input.get("file_path", ""):
                                triggered = True
                            return triggered
                    elif event.get("type") == "result":
                        return triggered
        finally:
            if process.poll() is None:
                process.kill()
                process.wait()
        return triggered


class CustomRunner(Runner):
    """Adapter for a user-supplied complete/trigger command pair."""

    name = "custom"

    @classmethod
    def available(cls) -> bool:
        return bool(os.environ.get("SKILL_CREATOR_COMPLETE_CMD"))

    def complete(self, prompt: str, model: str | None, timeout: int = 300) -> str:
        command = os.environ.get("SKILL_CREATOR_COMPLETE_CMD")
        if not command:
            raise RunnerUnavailable(
                "SKILL_CREATOR_COMPLETE_CMD is not set for the custom runner"
            )
        env = _clean_env()
        if model:
            env["SKILL_MODEL"] = model
        result = subprocess.run(
            command,
            shell=True,
            input=prompt,
            capture_output=True,
            text=True,
            env=env,
            timeout=timeout,
        )
        if result.returncode != 0:
            raise RuntimeError(
                f"custom complete command exited {result.returncode}\nstderr: {result.stderr}"
            )
        return result.stdout

    def run_trigger(
        self,
        query: str,
        skill_name: str,
        skill_description: str,
        project_root: Path,
        model: str | None = None,
        timeout: int = 30,
    ) -> bool:
        command = os.environ.get("SKILL_CREATOR_TRIGGER_CMD")
        if not command:
            raise RunnerUnavailable(
                "SKILL_CREATOR_TRIGGER_CMD is not set for the custom runner"
            )
        env = _clean_env()
        env.update(
            {
                "SKILL_QUERY": query,
                "SKILL_NAME": skill_name,
                "SKILL_MARKER": f"{skill_name}-skill-{uuid.uuid4().hex[:8]}",
                "SKILL_DESCRIPTION": skill_description,
                "SKILL_PROJECT_ROOT": str(project_root),
                "SKILL_MODEL": model or "",
            }
        )
        result = subprocess.run(
            command,
            shell=True,
            capture_output=True,
            text=True,
            env=env,
            timeout=timeout,
        )
        return result.returncode == 0


_RUNNERS = {
    "opencode": OpenCodeRunner,
    "claude": ClaudeRunner,
    "custom": CustomRunner,
}


def get_runner(name: str | None = None) -> Runner:
    """Resolve a runner by explicit name, env var, or auto-detection."""
    requested = (name or os.environ.get("SKILL_CREATOR_RUNNER") or "").strip().lower()
    if requested:
        if requested not in _RUNNERS:
            raise RunnerUnavailable(
                f"unknown runner '{requested}' (expected one of: {', '.join(_RUNNERS)})"
            )
        runner_cls = _RUNNERS[requested]
        if not runner_cls.available() and not (
            runner_cls is CustomRunner
        ):
            raise RunnerUnavailable(f"runner '{requested}' is not available")
        return runner_cls()

    for runner_cls in (OpenCodeRunner, ClaudeRunner, CustomRunner):
        if runner_cls.available():
            return runner_cls()

    raise RunnerUnavailable(
        "no agent runner found; install opencode or Claude Code, or set "
        "SKILL_CREATOR_RUNNER=custom with SKILL_CREATOR_COMPLETE_CMD"
    )
