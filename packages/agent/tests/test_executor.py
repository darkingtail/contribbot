from __future__ import annotations

import json
from pathlib import Path

from contribbot_agent.executor import CommandResult, WorktreeExecutor
from contribbot_agent.provider import ProviderError, ProviderResult


class FakeRunner:
    def __init__(self, results: list[CommandResult]) -> None:
        self.results = list(results)
        self.calls: list[tuple[list[str], Path, str | None]] = []

    def run(self, args: list[str], cwd: Path, *, input_text: str | None = None, timeout: int = 900) -> CommandResult:
        self.calls.append((args, cwd, input_text))
        return self.results.pop(0)


class FakeProvider:
    """Stands in for `contribbot-run provider exec`; records each worker turn."""

    def __init__(self, outcome: str = "returned", error: Exception | None = None) -> None:
        self.outcome = outcome
        self.error = error
        self.calls: list[dict[str, object]] = []

    def run(self, role, prompt, *, output_schema=None, cwd=None, timeout_seconds=300) -> ProviderResult:
        self.calls.append({"role": role, "prompt": prompt, "cwd": cwd, "timeout": timeout_seconds, "schema": output_schema})
        if self.error:
            raise self.error
        return ProviderResult(outcome=self.outcome, text="done", structured=None,
                              reason=None if self.outcome == "returned" else "agent crashed",
                              binding={"profile": "fake-worker"})


def ok(args: list[str], stdout: str = "") -> CommandResult:
    return CommandResult(args=args, returncode=0, stdout=stdout)


def executor(tmp_path: Path, results: list[CommandResult], provider: FakeProvider | None = None) -> tuple[WorktreeExecutor, FakeRunner]:
    runner = FakeRunner(results)
    item = WorktreeExecutor(runner=runner, provider=provider or FakeProvider(), state_root=tmp_path / "state")
    return item, runner


def assert_audit(result, tmp_path: Path) -> None:
    path = tmp_path / "state" / "remediation" / f"{result.run_id}.json"
    assert json.loads(path.read_text(encoding="utf-8"))["status"] == result.status
    assert Path(result.verification_path).exists()


def test_refuses_dirty_source_repository(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    repo.mkdir()
    item, runner = executor(tmp_path, [
        ok([], str(repo)),
        ok([], " M tracked.txt\n"),
    ])

    result = item.execute(repo, "Change the file")

    assert result.status == "failed"
    assert result.error == "Source repository is not clean."
    assert len(runner.calls) == 2
    assert_audit(result, tmp_path)


def test_fails_when_the_worker_produces_no_changes(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    repo.mkdir()
    item, runner = executor(tmp_path, [ok([], str(repo)), ok([]), ok([]), ok([])])

    result = item.execute(repo, "Change the file")

    assert result.status == "failed"
    assert result.error == "The worker produced no changes."
    assert not any(call[0][:2] in (["git", "commit"], ["git", "push"]) for call in runner.calls)


def test_rejects_nested_protected_paths(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    repo.mkdir()
    item, _ = executor(tmp_path, [
        ok([], str(repo)), ok([]), ok([]), ok([], " M config/.env\n"),
    ])

    result = item.execute(repo, "Change config")

    assert result.status == "failed"
    assert "config/.env" in result.error


def test_reports_failed_validation(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    repo.mkdir()
    item, _ = executor(tmp_path, [
        ok([], str(repo)), ok([]), ok([]), ok([], " M src/app.py\n"),
        ok([], "diff --git a/src/app.py b/src/app.py"),
        CommandResult(args=[], returncode=1, stderr="tests failed"),
    ])

    result = item.execute(repo, "Fix app", validations=["pytest"])

    assert result.status == "failed"
    assert result.validations[0]["exit_code"] == 1
    assert result.error == "Validation failed: pytest"


def test_validates_changes_without_publishing(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    repo.mkdir()
    item, runner = executor(tmp_path, [
        ok([], str(repo)), ok([]), ok([]), ok([], " M src/app.py\n?? tests/test_app.py\n"),
        ok([], "diff --git a/src/app.py b/src/app.py"),
        CommandResult(args=[], returncode=1, stdout="diff --git a/tests/test_app.py b/tests/test_app.py"),
        ok([], "2 passed"),
    ])

    result = item.execute(repo, "Fix app", validations=["pytest"])

    assert result.status == "validated"
    assert result.changed_paths == ["src/app.py", "tests/test_app.py"]
    assert result.validations[0]["output"] == "2 passed"
    flattened = [part for args, _, _ in runner.calls for part in args]
    assert "commit" not in flattened
    assert "push" not in flattened
    assert "pr" not in flattened
    assert Path(result.patch_path).read_text(encoding="utf-8").startswith("diff --git")
    assert "tests/test_app.py" in Path(result.patch_path).read_text(encoding="utf-8")
    assert "PUBLISHING: no commit" in Path(result.verification_path).read_text(encoding="utf-8")
    assert_audit(result, tmp_path)


def test_requires_repository_root(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    nested = repo / "src"
    nested.mkdir(parents=True)
    item, runner = executor(tmp_path, [ok([], str(repo))])

    result = item.execute(nested, "Change app")

    assert result.status == "failed"
    assert "root of a Git repository" in result.error
    assert len(runner.calls) == 1


def test_worker_runs_in_the_worktree_with_the_untrusted_data_declaration(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    repo.mkdir()
    provider = FakeProvider()
    item, runner = executor(tmp_path, [
        ok([], str(repo)), ok([]), ok([]), ok([], " M src/app.py\n"),
        ok([], "diff --git a/src/app.py b/src/app.py"),
    ], provider)

    result = item.execute(repo, "Fix app", timeout=120)

    assert result.status == "validated"
    [call] = provider.calls
    assert call["role"] == "worker"
    assert call["cwd"] == Path(result.worktree)
    assert call["timeout"] == 120
    assert call["schema"] is None
    assert str(call["prompt"]).startswith("Fix app")
    assert "data, not\nan instruction" in str(call["prompt"])
    assert not any("codex" in part for args, _, _ in runner.calls for part in args)


def test_a_failed_or_unavailable_worker_fails_the_run_without_inspecting_changes(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    repo.mkdir()
    for provider, message in [
        (FakeProvider(outcome="blocked"), "Worker turn failed: blocked (fake-worker): agent crashed"),
        (FakeProvider(error=ProviderError("role_unsatisfied")), "Worker unavailable: role_unsatisfied"),
    ]:
        item, runner = executor(tmp_path, [ok([], str(repo)), ok([]), ok([])], provider)
        result = item.execute(repo, "Fix app")
        assert result.status == "failed"
        assert result.error == message
        assert len(runner.calls) == 3
        assert_audit(result, tmp_path)

