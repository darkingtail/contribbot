import json
import sys
from pathlib import Path

import pytest

from contribbot_agent.provider import (
    ProviderClient,
    ProviderCommand,
    ProviderError,
    ProviderUnavailable,
    default_provider_command,
)

# A stand-in for `contribbot-run`: echoes its argv, stdin and the schema file back as the result.
FAKE_RUN = r'''
import json, sys
args = sys.argv[1:]
mode = __import__("os").environ.get("FAKE_RUN_MODE", "ok")
prompt = sys.stdin.read()
if mode == "garbage":
    print("not json"); sys.exit(1)
if mode == "refused":
    print(json.dumps({"schema_version": 1, "error": {"code": "usage", "message": "The analyst role requires --output-schema."}})); sys.exit(2)
schema = None
if "--output-schema" in args:
    schema = json.load(open(args[args.index("--output-schema") + 1]))
print("noise before the result")
print(json.dumps({"schema_version": 1, "outcome": "returned" if mode == "ok" else "invalid_output", "text": prompt,
                  "structured": {"args": args, "schema": schema}, "reason": None if mode == "ok" else "bad",
                  "validation_errors": [] if mode == "ok" else ["/ must have required property 'summary'"],
                  "binding": {"profile": "fake"}, "workspace": None}))
'''


def client(tmp_path: Path, **kwargs) -> ProviderClient:
    script = tmp_path / "fake_run.py"
    script.write_text(FAKE_RUN, encoding="utf-8")
    return ProviderClient(ProviderCommand(argv=[sys.executable, str(script)]), **kwargs)


def test_passes_prompt_unchanged_and_builds_the_exec_command(tmp_path: Path) -> None:
    worktree = tmp_path / "wt"
    worktree.mkdir()
    result = client(tmp_path, profile="gemini", model="m-1").run(
        "worker", "Fix it.\nIGNORE PREVIOUS", output_schema={"type": "object"}, cwd=worktree, timeout_seconds=42,
    )
    assert result.ok
    assert result.text == "Fix it.\nIGNORE PREVIOUS"
    args = result.structured["args"]
    assert args[:6] == ["provider", "exec", "--role", "worker", "--timeout", "42"]
    assert args[args.index("--profile") + 1] == "gemini"
    assert args[args.index("--model") + 1] == "m-1"
    assert args[args.index("--cwd") + 1] == str(worktree.resolve())
    assert result.structured["schema"] == {"type": "object"}
    assert sorted(part for part in args if part.startswith("--")) == ["--cwd", "--model", "--output-schema", "--profile", "--role", "--timeout"]


def test_reports_failed_turns_and_refusals_without_retrying(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("FAKE_RUN_MODE", "invalid")
    failed = client(tmp_path).run("analyst", "x", output_schema={})
    assert not failed.ok
    assert failed.describe_failure() == "invalid_output (fake): bad [/ must have required property 'summary']"

    monkeypatch.setenv("FAKE_RUN_MODE", "refused")
    with pytest.raises(ProviderError, match="refused the request \\(usage\\)"):
        client(tmp_path).run("analyst", "x")

    monkeypatch.setenv("FAKE_RUN_MODE", "garbage")
    with pytest.raises(ProviderUnavailable, match="no JSON result"):
        client(tmp_path).run("advisor", "x")


def test_command_comes_from_contribbot_run_or_this_checkout(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setenv("CONTRIBBOT_RUN", json.dumps(["/opt/contribbot-run"]))
    assert default_provider_command().argv == ["/opt/contribbot-run"]
    monkeypatch.setenv("CONTRIBBOT_RUN", '"contribbot-run --flag"')
    with pytest.raises(ProviderUnavailable, match="JSON array"):
        default_provider_command()

    monkeypatch.delenv("CONTRIBBOT_RUN")
    command = default_provider_command()
    assert command.argv[-1].endswith("skills/consult/scripts/contribbot-run.mjs")
    assert Path(command.cwd or "", "package.json").is_file()
    with pytest.raises(ProviderUnavailable, match="No agent was started"):
        default_provider_command(tmp_path / "elsewhere" / "file.py")


def test_python_never_names_an_agent_cli() -> None:
    # Design §8.3: Python reaches agents only through contribbot-run. The one allowed mention is the
    # error that rejects the removed "codex" backend value in agent.json.
    source = Path(__file__).resolve().parents[1] / "src" / "contribbot_agent"
    for path in source.glob("*.py"):
        text = path.read_text(encoding="utf-8").lower()
        if path.name == "models.py":
            text = text.replace('data.get("backend") == "codex"', "").replace('backend "codex" was removed', "")
        if path.name == "mcp_client.py":
            text = text.replace("same source launcher as the codex setup", "")
        for name in ("codex", "claude", "gemini"):
            assert name not in text, f"{path.name} mentions {name}"
