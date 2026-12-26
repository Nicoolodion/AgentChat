"""Harbor custom agent that runs AgentChat's local Rust engine inside the task container.

Usage (from the repo root, after building the CLI binary):

  cargo build --release --manifest-path desktop-app/src-tauri/bench-cli/Cargo.toml

  export AGENTCHAT_API_KEY=...
  export AGENTCHAT_BASE_URL=https://api.commandcode.ai/provider/v1

  harbor run --dataset terminal-bench@2.0 \
    --agent benchmarks.terminal_bench.agentchat_agent:AgentChatAgent \
    --model <provider/model> \
    --ak binary_path=$PWD/desktop-app/src-tauri/target/release/agentchat-bench \
    --ak max_iterations=200
"""

from __future__ import annotations

import json
import os
import shlex
from pathlib import Path
from typing import Any, override

from harbor.agents.agent_auth_resolution import ModelConnectionSpec, ProviderAccess
from harbor.agents.capabilities import AgentCapabilities
from harbor.agents.installed.base import BaseInstalledAgent
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext
from harbor.models.model_api_format import ModelApiFormat


class AgentChatAgent(BaseInstalledAgent):
    """Installed Harbor agent wrapping the headless `agentchat-bench` binary."""

    MODEL_CONNECTION = ModelConnectionSpec(
        default_provider="openai",
        agent_provider_access=ProviderAccess(
            api_key_candidate_names=[
                "AGENTCHAT_API_KEY",
                "OPENAI_API_KEY",
                "COMMANDCODE_API_KEY",
            ],
            base_url_candidate_names=[
                "AGENTCHAT_BASE_URL",
                "OPENAI_BASE_URL",
                "OPENAI_API_BASE",
            ],
        ),
        supported_api_formats=[ModelApiFormat.OPENAI_CHAT_COMPLETIONS],
        default_api_format_by_provider={
            "default": ModelApiFormat.OPENAI_CHAT_COMPLETIONS,
        },
    )
    capabilities = AgentCapabilities(base_url=True, reasoning_effort=True)

    REMOTE_BINARY = "/installed-agent/agentchat-bench"
    DEFAULT_BINARY_PATH = (
        "desktop-app/src-tauri/target/release/agentchat-bench"
    )

    @staticmethod
    @override
    def name() -> str:
        return "agentchat"

    @override
    def version(self) -> str | None:
        return "0.1.0"

    def __init__(
        self,
        logs_dir: Path,
        *args: Any,
        binary_path: str | Path | None = None,
        max_iterations: int = 200,
        extra_headers: dict[str, str] | str | None = None,
        reasoning_effort: str | None = None,
        **kwargs: Any,
    ) -> None:
        resolved_binary = (
            binary_path
            or os.environ.get("AGENTCHAT_BENCH_BINARY")
            or self.DEFAULT_BINARY_PATH
        )
        self._binary_path = Path(resolved_binary).expanduser().resolve()
        self._max_iterations = int(max_iterations)
        self._extra_headers = self._normalize_headers(extra_headers)
        self._reasoning_effort = reasoning_effort
        super().__init__(
            logs_dir,
            *args,
            reasoning_effort=reasoning_effort,
            **kwargs,
        )

    @staticmethod
    def _normalize_headers(
        value: dict[str, str] | str | None,
    ) -> dict[str, str]:
        if value is None:
            return {}
        if isinstance(value, dict):
            return {str(k): str(v) for k, v in value.items()}
        if isinstance(value, str):
            raw = value.strip()
            if not raw:
                return {}
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                return {str(k): str(v) for k, v in parsed.items()}
        raise ValueError(
            "extra_headers must be a JSON object or dict of header names to values"
        )

    @override
    async def install(self, environment: BaseEnvironment) -> None:
        # The binary is uploaded in configure() so it is available even with
        # --ak skip_install=true.
        pass

    @override
    async def configure(self, environment: BaseEnvironment) -> None:
        if not self._binary_path.is_file():
            raise RuntimeError(
                f"agentchat-bench binary not found at {self._binary_path}. "
                "Build it with: cargo build --release --manifest-path "
                "desktop-app/src-tauri/bench-cli/Cargo.toml and pass "
                "--ak binary_path=/abs/path/to/agentchat-bench"
            )
        await self.exec_as_root(
            environment,
            command="mkdir -p /installed-agent",
        )
        await environment.upload_file(self._binary_path, self.REMOTE_BINARY)
        await self.exec_as_root(
            environment,
            command=f"chmod 755 {shlex.quote(self.REMOTE_BINARY)}",
        )

    @override
    async def run(
        self,
        instruction: str,
        environment: BaseEnvironment,
        context: AgentContext,
    ) -> None:
        connection = self.model_connection
        model = connection.model_id or self.model_name
        if not model:
            raise ValueError(
                "AgentChatAgent requires --model (for example: openai/gpt-5)"
            )
        base_url = (
            self._execution_base_url()
            or connection.execution_base_url
            or connection.inference_base_url
        )
        if not base_url:
            raise ValueError(
                "AgentChatAgent requires an OpenAI-compatible base URL. Pass "
                "--base-url or set AGENTCHAT_BASE_URL / OPENAI_BASE_URL."
            )

        env: dict[str, str] = dict(connection.env)
        env["AGENTCHAT_MODEL"] = model
        env["AGENTCHAT_BASE_URL"] = base_url
        if connection.api_key:
            env["AGENTCHAT_API_KEY"] = connection.api_key
        env["AGENTCHAT_MAX_ITERATIONS"] = str(self._max_iterations)
        if self._reasoning_effort:
            env["AGENTCHAT_REASONING_EFFORT"] = self._reasoning_effort
        if self._extra_headers:
            env["AGENTCHAT_EXTRA_HEADERS"] = json.dumps(self._extra_headers)
        if self._model_api_format is not None and (
            self._model_api_format != ModelApiFormat.OPENAI_CHAT_COMPLETIONS
        ):
            raise ValueError(
                "AgentChatAgent only supports the OpenAI chat completions API "
                f"(got {self._model_api_format.value})."
            )

        command_parts = [
            shlex.quote(self.REMOTE_BINARY),
            "--workspace",
            "/",
            "--model",
            shlex.quote(model),
            "--max-iterations",
            str(self._max_iterations),
        ]
        if self._reasoning_effort:
            command_parts.extend(
                ["--reasoning-effort", shlex.quote(self._reasoning_effort)]
            )
        command_parts.extend(["--instruction", shlex.quote(instruction)])
        command = " ".join(command_parts)

        result = await self.exec_as_agent(environment, command=command, env=env)
        # Keep the final answer in context metadata so it is visible in Harbor logs.
        context.metadata = {
            **(context.metadata or {}),
            "agentchat_final_output": (result.stdout or "")[-4000:],
        }
