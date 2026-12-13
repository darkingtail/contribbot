from __future__ import annotations

import json
import os
import shutil
from contextlib import AsyncExitStack
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

from .repository import RepositoryRef, parse_repository_ref


@dataclass(frozen=True)
class McpServerConfig:
    command: str
    args: list[str]
    cwd: str | None = None


@dataclass(frozen=True)
class McpToolResponse:
    text: str
    structured_content: Any = None
    is_error: bool = False


class McpServerUnavailable(RuntimeError):
    """No contribbot source checkout was found to start the MCP server from."""


def _is_source_checkout(root: Path) -> bool:
    try:
        manifest = json.loads((root / "package.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    return isinstance(manifest, dict) and manifest.get("name") == "contribbot"


# Patrol needs its own tool groups (tool layering design §4): the "patrol" profile replaces the
# user's settings, so a narrowed default for the main Agent never hides tools patrol calls.
PATROL_TOOL_GROUPS = "patrol"


def server_env() -> dict[str, str]:
    return {**os.environ, "CONTRIBBOT_QUIET": "1", "CONTRIBBOT_TOOL_GROUPS": PATROL_TOOL_GROUPS}


def default_mcp_server(start: Path | None = None) -> McpServerConfig:
    """Start the MCP server from the contribbot checkout that contains this package.

    It uses the same source launcher as the Codex setup (scripts/dev-mcp.mjs), so shared
    workspace packages load from source. There is deliberately no npm fallback: the
    published contribbot-mcp is an older release that does not match current data.
    """
    origin = (start or Path(__file__)).resolve()
    for parent in origin.parents:
        launcher = parent / "scripts" / "dev-mcp.mjs"
        if launcher.is_file() and _is_source_checkout(parent):
            return McpServerConfig(
                command=shutil.which("node") or "node",
                args=[str(launcher)],
                cwd=str(parent),
            )
    raise McpServerUnavailable(
        f"No contribbot source checkout contains {origin}; cannot start the MCP server. "
        "Run the agent from a checkout (uv run --project packages/agent ...). "
        "No npm fallback was executed."
    )


class ContribbotMcpClient:
    def __init__(
        self,
        config: McpServerConfig | None = None,
        max_content_chars: int = 16_000,
    ) -> None:
        self.config = config or default_mcp_server()
        self.max_content_chars = max_content_chars
        self._stack: AsyncExitStack | None = None
        self._session: ClientSession | None = None

    async def __aenter__(self) -> "ContribbotMcpClient":
        self._stack = AsyncExitStack()
        streams = await self._stack.enter_async_context(
            stdio_client(
                StdioServerParameters(
                    command=self.config.command,
                    args=self.config.args,
                    cwd=self.config.cwd,
                    env=server_env(),
                )
            )
        )
        self._session = await self._stack.enter_async_context(
            ClientSession(streams[0], streams[1])
        )
        await self._session.initialize()
        return self

    async def __aexit__(self, exc_type: Any, exc: Any, traceback: Any) -> None:
        if self._stack:
            await self._stack.aclose()
        self._stack = None
        self._session = None

    async def call_tool(self, name: str, arguments: dict[str, Any]) -> str:
        response = await self.call_tool_response(name, arguments)
        return self._truncate(response.text)

    async def call_tool_structured(self, name: str, arguments: dict[str, Any]) -> Any:
        response = await self.call_tool_response(name, arguments)
        if response.structured_content is None:
            raise RuntimeError(f"MCP tool {name} did not return structuredContent.")
        return response.structured_content

    async def call_tool_response(self, name: str, arguments: dict[str, Any]) -> McpToolResponse:
        response = await self._call_tool(name, arguments)
        if response.is_error:
            raise RuntimeError(response.text or f"MCP tool {name} failed.")
        return response

    async def _call_tool(self, name: str, arguments: dict[str, Any]) -> McpToolResponse:
        session = self._require_session()
        result = await session.call_tool(name, self._normalize_arguments(arguments))
        text = "\n".join(
            block.text for block in result.content if hasattr(block, "text")
        ).strip()
        structured_content = getattr(result, "structuredContent", None)
        if structured_content is None:
            structured_content = getattr(result, "structured_content", None)
        return McpToolResponse(
            text=text,
            structured_content=structured_content,
            is_error=bool(getattr(result, "isError", False)),
        )

    async def read_knowledge(self, repo: RepositoryRef | dict[str, str]) -> dict[str, str]:
        repository = parse_repository_ref(repo)
        session = self._require_session()
        listed = await session.list_resources()
        prefix = f"knowledge://project/{repository.digest()}/"
        resources = [
            resource for resource in listed.resources if str(resource.uri).startswith(prefix)
        ]

        knowledge: dict[str, str] = {}
        for resource in resources:
            result = await session.read_resource(resource.uri)
            text = "\n".join(
                content.text for content in result.contents if hasattr(content, "text")
            ).strip()
            knowledge[str(resource.uri).removeprefix(prefix)] = self._truncate(text)
        return knowledge

    @staticmethod
    def _normalize_arguments(arguments: dict[str, Any]) -> dict[str, Any]:
        normalized = dict(arguments)
        if "repo" in normalized:
            normalized["repo"] = parse_repository_ref(normalized["repo"]).to_mcp()
        return normalized

    def _require_session(self) -> ClientSession:
        if not self._session:
            raise RuntimeError("MCP client is not connected.")
        return self._session

    def _truncate(self, value: str) -> str:
        if len(value) <= self.max_content_chars:
            return value
        omitted = len(value) - self.max_content_chars
        return f"{value[:self.max_content_chars]}\n\n[truncated {omitted} characters]"
