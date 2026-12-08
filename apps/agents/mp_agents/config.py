import ipaddress
import os
from collections.abc import Mapping
from functools import lru_cache
from typing import Literal, Self
from urllib.parse import urlsplit

from pydantic import Field, SecretStr, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

Provider = Literal["anthropic", "openai", "deepseek", "kimi", "gemini", "openai-compatible"]

# OpenAI-compatible endpoints of each provider. "openai-compatible" takes AGENTS_BASE_URL
# (e.g. Ollama, vLLM, LM Studio, OpenRouter or any other compatible gateway).
BASE_URLS: dict[str, str] = {
    "openai": "https://api.openai.com/v1",
    "deepseek": "https://api.deepseek.com",
    "kimi": "https://api.moonshot.ai/v1",
    "gemini": "https://generativelanguage.googleapis.com/v1beta/openai/",
}

DEFAULT_ANTHROPIC_MODEL = "claude-opus-5-5"


class Config(BaseSettings):
    """Configuration from environment variables (prefix AGENTS_)."""

    # Empty variables (docker-compose passes "${VAR:-}") count as unset
    model_config = SettingsConfigDict(env_prefix="AGENTS_", extra="ignore", env_ignore_empty=True)

    # Secret shared with the Node API: this service has no users of its own
    token: str = Field(min_length=32)

    provider: Provider = "anthropic"
    # Required for every provider except anthropic (model names change too often to guess a default)
    model: str | None = None
    # Provider API key. With anthropic it may be omitted: the SDK then reads ANTHROPIC_API_KEY.
    api_key: SecretStr | None = None
    # Overrides the provider's endpoint; required with "openai-compatible"
    base_url: str | None = Field(default=None, pattern=r"^https?://")
    # Anthropic only: reasoning effort
    effort: Literal["low", "medium", "high", "xhigh", "max"] = "medium"
    # Output token cap. Default: 16000 for anthropic, 8000 for the rest (several cap max_tokens at 8192)
    max_output_tokens: int | None = Field(default=None, ge=1000, le=64_000)
    # Language the analysis is written in
    output_language: str = Field(default="English", min_length=2, max_length=40, pattern=r"^[\w \-()]+$")

    # Simultaneous analyses; the rest wait up to `max_wait_s` and then get a 503
    max_concurrency: int = Field(default=4, ge=1, le=64)
    # Worst case: max_wait_s + 2 × timeout_s (1 SDK retry) ≤ 20 + 170 = 190 s, under the 200 s of the
    # Node API. If Node cut off earlier, another instance would take the lock and pay twice.
    max_wait_s: float = Field(default=10, ge=0, le=20)
    timeout_s: float = Field(default=85, ge=10, le=85)

    @model_validator(mode="after")
    def _check_provider(self) -> Self:
        if self.provider != "anthropic" and not self.model:
            raise ValueError(f"AGENTS_MODEL is required with AGENTS_PROVIDER={self.provider}")
        if self.provider == "openai-compatible" and not self.base_url:
            raise ValueError("AGENTS_BASE_URL is required with AGENTS_PROVIDER=openai-compatible")
        # Hosted providers always need a key; a self-hosted compatible server (Ollama…) may not
        if self.provider in BASE_URLS and self.api_key is None:
            raise ValueError(f"AGENTS_API_KEY is required with AGENTS_PROVIDER={self.provider}")
        # The key would travel in clear text: plain http only towards this machine or a private network
        sends_key = self.api_key is not None or self.provider == "anthropic"
        if (
            self.base_url
            and sends_key
            and urlsplit(self.base_url).scheme == "http"
            and not _is_private_host(self.base_url)
        ):
            raise ValueError("AGENTS_BASE_URL must use https:// unless it points to localhost or a private network")
        return self

    @property
    def resolved_model(self) -> str:
        return self.model or DEFAULT_ANTHROPIC_MODEL

    @property
    def resolved_base_url(self) -> str | None:
        return self.base_url or BASE_URLS.get(self.provider)

    @property
    def resolved_max_output_tokens(self) -> int:
        return self.max_output_tokens or (16_000 if self.provider == "anthropic" else 8_000)


def _is_private_host(url: str) -> bool:
    host = urlsplit(url).hostname or ""
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        # Single-label names (Docker/Kubernetes services such as "ollama") resolve inside the private network
        return host == "localhost" or host.endswith(".localhost") or (host != "" and "." not in host)
    return ip.is_loopback or ip.is_private or ip.is_link_local


def check_renamed_env(env: Mapping[str, str] = os.environ) -> None:
    """v1 used AGENTES_* names: ignoring them silently would start with defaults."""
    old = sorted(k for k in env if k.upper().startswith("AGENTES_"))
    if old:
        raise ValueError(
            f"Environment variables renamed in v2 (AGENTES_* -> AGENTS_*, see .env.example): {', '.join(old)}"
        )


@lru_cache
def load_config() -> Config:
    check_renamed_env()
    return Config()  # type: ignore[call-arg]
