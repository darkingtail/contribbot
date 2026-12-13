"""The one way Python reaches an agent: ``contribbot-run provider exec`` (provider layer design §8.3, D1).

Profiles, sandboxing, probing and output validation all live in the TypeScript runner. This module
only builds the command, passes the prompt on stdin unchanged, and reads back one JSON result. It
never names or starts an agent CLI itself, and it never retries or falls back to another profile.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import tempfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal

Role = Literal["advisor", "analyst", "worker"]

# Extra time on top of the runner's own turn timeout, for sandbox probing and agent start-up.
STARTUP_GRACE_SECONDS = 120


class ProviderUnavailable(RuntimeError):
    """The runner could not be found or started."""


class ProviderError(RuntimeError):
    """The runner answered, but the turn did not produce a usable result."""

    def __init__(self, message: str, result: "ProviderResult | None" = None) -> None:
        super().__init__(message)
        self.result = result


@dataclass(frozen=True)
class ProviderCommand:
    argv: list[str]
    cwd: str | None = None


@dataclass
class ProviderResult:
    outcome: str
    text: str | None
    structured: Any
    reason: str | None
    validation_errors: list[str] = field(default_factory=list)
    binding: dict[str, Any] | None = None
    workspace: str | None = None
    raw: dict[str, Any] = field(default_factory=dict)

    @property
    def ok(self) -> bool:
        return self.outcome == "returned"

    def describe_failure(self) -> str:
        profile = (self.binding or {}).get("profile", "unknown profile")
        details = "; ".join(self.validation_errors[:5])
        return f"{self.outcome} ({profile}): {self.reason or 'no reason given'}" + (f" [{details}]" if details else "")


def _is_source_checkout(root: Path) -> bool:
    try:
        manifest = json.loads((root / "package.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    return isinstance(manifest, dict) and manifest.get("name") == "contribbot"


def default_provider_command(start: Path | None = None) -> ProviderCommand:
    """``CONTRIBBOT_RUN`` (a JSON array of argv) if set, else the source runner of this checkout.

    The source launcher is the same one the Consult skill uses, so workspace packages load from
    source. There is no npm fallback, as with the MCP server.
    """
    override = os.environ.get("CONTRIBBOT_RUN")
    if override:
        try:
            argv = json.loads(override)
        except ValueError as error:
            raise ProviderUnavailable(f"CONTRIBBOT_RUN must be a JSON array of strings: {error}") from error
        if not isinstance(argv, list) or not argv or not all(isinstance(item, str) and item for item in argv):
            raise ProviderUnavailable("CONTRIBBOT_RUN must be a non-empty JSON array of strings.")
        return ProviderCommand(argv=argv)
    origin = (start or Path(__file__)).resolve()
    for parent in origin.parents:
        launcher = parent / "skills" / "consult" / "scripts" / "contribbot-run.mjs"
        if launcher.is_file() and _is_source_checkout(parent):
            return ProviderCommand(argv=[shutil.which("node") or "node", str(launcher)], cwd=str(parent))
    raise ProviderUnavailable(
        f"No contribbot source checkout contains {origin}; cannot start contribbot-run. "
        "Run from a checkout or set CONTRIBBOT_RUN. No agent was started."
    )


class ProviderClient:
    def __init__(self, command: ProviderCommand | None = None, profile: str | None = None, model: str | None = None) -> None:
        self._command = command
        self.profile = profile
        self.model = model

    @property
    def command(self) -> ProviderCommand:
        if self._command is None:
            self._command = default_provider_command()
        return self._command

    def run(
        self,
        role: Role,
        prompt: str,
        *,
        output_schema: dict[str, Any] | None = None,
        cwd: Path | None = None,
        timeout_seconds: int = 300,
    ) -> ProviderResult:
        command = self.command
        with tempfile.TemporaryDirectory(prefix="contribbot-provider-") as temp:
            argv = [*command.argv, "provider", "exec", "--role", role, "--timeout", str(timeout_seconds)]
            if self.profile:
                argv += ["--profile", self.profile]
            if self.model:
                argv += ["--model", self.model]
            if output_schema is not None:
                schema_path = Path(temp) / "output.schema.json"
                schema_path.write_text(json.dumps(output_schema), encoding="utf-8")
                argv += ["--output-schema", str(schema_path)]
            if cwd is not None:
                argv += ["--cwd", str(cwd.resolve())]
            try:
                completed = subprocess.run(
                    argv,
                    input=prompt,
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    cwd=command.cwd,
                    timeout=timeout_seconds + STARTUP_GRACE_SECONDS,
                    check=False,
                )
            except FileNotFoundError as error:
                raise ProviderUnavailable(f"Cannot start contribbot-run ({argv[0]}): {error}") from error
            except subprocess.TimeoutExpired as error:
                raise ProviderError(f"contribbot-run did not finish within {timeout_seconds + STARTUP_GRACE_SECONDS}s.") from error
        return self._parse(completed)

    @staticmethod
    def _parse(completed: subprocess.CompletedProcess[str]) -> ProviderResult:
        lines = [line for line in completed.stdout.splitlines() if line.strip()]
        try:
            payload = json.loads(lines[-1]) if lines else None
        except ValueError:
            payload = None
        if not isinstance(payload, dict):
            detail = (completed.stderr.strip() or completed.stdout.strip())[-2000:]
            raise ProviderUnavailable(f"contribbot-run returned no JSON result (exit {completed.returncode}): {detail}")
        error = payload.get("error")
        if isinstance(error, dict):
            raise ProviderError(f"contribbot-run refused the request ({error.get('code')}): {error.get('message')}")
        return ProviderResult(
            outcome=str(payload.get("outcome")),
            text=payload.get("text"),
            structured=payload.get("structured"),
            reason=payload.get("reason"),
            validation_errors=list(payload.get("validation_errors") or []),
            binding=payload.get("binding"),
            workspace=payload.get("workspace"),
            raw=payload,
        )
