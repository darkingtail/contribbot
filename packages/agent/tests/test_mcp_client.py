import json
from pathlib import Path

import pytest

from contribbot_agent.mcp_client import McpServerUnavailable, default_mcp_server, server_env


def make_checkout(root: Path, name: str = "contribbot") -> Path:
    (root / "scripts").mkdir(parents=True)
    (root / "scripts" / "dev-mcp.mjs").write_text("", encoding="utf-8")
    (root / "package.json").write_text(json.dumps({"name": name}), encoding="utf-8")
    module = root / "packages" / "agent" / "src" / "contribbot_agent" / "mcp_client.py"
    module.parent.mkdir(parents=True)
    module.write_text("", encoding="utf-8")
    return module


def test_starts_the_checkout_source_launcher(tmp_path: Path) -> None:
    module = make_checkout(tmp_path / "checkout")

    config = default_mcp_server(module)

    assert config.args == [str((tmp_path / "checkout" / "scripts" / "dev-mcp.mjs").resolve())]
    assert config.cwd == str((tmp_path / "checkout").resolve())
    assert "npx" not in config.command


def test_outside_a_checkout_fails_instead_of_using_npm(tmp_path: Path) -> None:
    module = tmp_path / "site-packages" / "contribbot_agent" / "mcp_client.py"
    module.parent.mkdir(parents=True)
    module.write_text("", encoding="utf-8")

    with pytest.raises(McpServerUnavailable, match="No npm fallback"):
        default_mcp_server(module)


def test_a_foreign_package_with_the_same_script_is_not_a_checkout(tmp_path: Path) -> None:
    module = make_checkout(tmp_path / "other", name="something-else")

    with pytest.raises(McpServerUnavailable):
        default_mcp_server(module)


def test_the_real_checkout_is_found_from_the_installed_module() -> None:
    config = default_mcp_server()

    assert Path(config.args[0]).name == "dev-mcp.mjs"
    assert (Path(config.cwd) / "packages" / "agent").is_dir()


def test_server_uses_the_patrol_tool_profile(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("CONTRIBBOT_TOOL_GROUPS", "main,-upstream")

    env = server_env()

    assert env["CONTRIBBOT_TOOL_GROUPS"] == "patrol"
    assert env["CONTRIBBOT_QUIET"] == "1"
