import json
from pathlib import Path

import pytest
from pydantic import ValidationError

from contribbot_agent.config import load_config, save_default_config


def test_agent_config_round_trip(tmp_path: Path) -> None:
    path = tmp_path / "agent.json"
    assert save_default_config(path) == path
    config = load_config(path)
    assert config.interval_minutes == 1440
    assert config.mode == "report_only"


def test_missing_config_uses_safe_report_only_defaults(tmp_path: Path) -> None:
    config = load_config(tmp_path / "missing.json")
    assert config.enabled is True
    assert config.mode == "report_only"
    assert config.repos == []


def test_default_backend_is_the_provider_layer(tmp_path: Path) -> None:
    config = load_config(tmp_path / "missing.json")
    assert config.backend == "provider"
    assert config.profile is None


def test_removed_codex_backend_is_rejected_not_converted(tmp_path: Path) -> None:
    path = tmp_path / "agent.json"
    path.write_text(json.dumps({"backend": "codex"}), encoding="utf-8")
    with pytest.raises(ValidationError, match="was removed with the provider layer"):
        load_config(path)
    assert json.loads(path.read_text(encoding="utf-8")) == {"backend": "codex"}
