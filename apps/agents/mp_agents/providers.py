"""Model providers. Each one turns (system prompt, user message) into a validated TenderAnalysis.

- AnthropicProvider: native Anthropic SDK with structured outputs.
- OpenAICompatibleProvider: any Chat Completions compatible API (OpenAI, DeepSeek, Kimi, Gemini,
  Ollama, vLLM, OpenRouter…). Uses JSON mode plus the schema in the prompt, and validates the reply.

SDK errors are translated into the provider-neutral errors below, so the HTTP layer does not depend
on any particular vendor.
"""

import json
import logging
import re
from dataclasses import dataclass
from typing import Any, Protocol

import anthropic
import openai
from pydantic import ValidationError

from .config import Config
from .models import TenderAnalysis

log = logging.getLogger("mp_agents.providers")


# ─── Provider-neutral errors ──────────────────────────────────────────


class ProviderError(Exception):
    """Base class: every provider failure the HTTP layer knows how to answer."""


class AnalysisRefusedError(ProviderError):
    """The model declined to analyze the content."""


class AnalysisIncompleteError(ProviderError):
    """The reply was cut off or did not match the schema."""


class ProviderRateLimitedError(ProviderError):
    """The provider's usage limit was hit."""


class ProviderAuthError(ProviderError):
    """Invalid key or no permission for the model."""


class ProviderStatusError(ProviderError):
    """The provider answered with an unexpected error status."""


class ProviderUnavailableError(ProviderError):
    """No connection to the provider, or it timed out."""


def map_sdk_error(e: Exception, sdk: Any, provider: str) -> ProviderError:
    """Both SDKs expose the same exception names; `sdk` is the anthropic or openai module."""
    if isinstance(e, sdk.RateLimitError):
        return ProviderRateLimitedError()
    if isinstance(e, sdk.AuthenticationError | sdk.PermissionDeniedError):
        log.error("%s credentials invalid or without permission: %s", provider, type(e).__name__)
        return ProviderAuthError()
    if isinstance(e, sdk.APIStatusError):
        log.error("%s API error status=%s request_id=%s", provider, e.status_code, getattr(e, "request_id", None))
        return ProviderStatusError()
    if isinstance(e, sdk.APIConnectionError):  # includes APITimeoutError
        log.error("no connection to the %s API: %s", provider, type(e).__name__)
        return ProviderUnavailableError()
    log.error("unclassified %s error: %s", provider, type(e).__name__)
    return ProviderStatusError()


# ─── Providers ────────────────────────────────────────────────────────


@dataclass
class Completion:
    analysis: TenderAnalysis
    model: str
    input_tokens: int
    output_tokens: int


class Provider(Protocol):
    name: str

    async def analyze(self, system: str, user: str) -> Completion: ...


class AnthropicProvider:
    name = "anthropic"

    def __init__(self, client: Any, model: str, effort: str, max_tokens: int) -> None:
        # `client` is an anthropic.AsyncAnthropic (or a test double with the same shape)
        self.client = client
        self.model = model
        self.effort = effort
        self.max_tokens = max_tokens

    async def analyze(self, system: str, user: str) -> Completion:
        try:
            r = await self.client.beta.messages.parse(
                model=self.model,
                max_tokens=self.max_tokens,
                # If the model declines on policy grounds, the API retries on another model in the same call
                betas=["server-side-fallback-2026-07-01"],
                fallbacks="default",
                output_config={"effort": self.effort},
                output_format=TenderAnalysis,
                system=system,
                messages=[{"role": "user", "content": user}],
            )
        except anthropic.APIError as e:
            raise map_sdk_error(e, anthropic, self.name) from e
        if r.stop_reason == "refusal":
            raise AnalysisRefusedError(getattr(r.stop_details, "category", None))
        if r.stop_reason == "max_tokens" or r.parsed_output is None:
            raise AnalysisIncompleteError(r.stop_reason)
        return Completion(r.parsed_output, r.model, r.usage.input_tokens, r.usage.output_tokens)


# Stable text (no variable data) so providers with prompt caching can reuse the prefix
JSON_INSTRUCTIONS = (
    "\nReply with a single JSON object, without markdown or any other text, that matches this JSON Schema:\n"
    + json.dumps(TenderAnalysis.model_json_schema(), ensure_ascii=False, sort_keys=True)
)

_FENCE = re.compile(r"^\s*```(?:json)?\s*(.*?)\s*```\s*$", re.DOTALL)


def _strip_fences(s: str) -> str:
    """Some models wrap JSON in ```json … ``` even in JSON mode."""
    m = _FENCE.match(s)
    return m.group(1) if m else s


class OpenAICompatibleProvider:
    def __init__(self, client: Any, name: str, model: str, max_tokens: int) -> None:
        # `client` is an openai.AsyncOpenAI pointed at the provider's base URL (or a test double)
        self.client = client
        self.name = name
        self.model = model
        self.max_tokens = max_tokens

    def _token_limit(self) -> dict[str, int]:
        # OpenAI rejects max_tokens on its reasoning models (gpt-5, o-series) and asks for
        # max_completion_tokens; the other compatible APIs only accept max_tokens.
        if self.name == "openai":
            return {"max_completion_tokens": self.max_tokens}
        return {"max_tokens": self.max_tokens}

    async def analyze(self, system: str, user: str) -> Completion:
        try:
            r = await self.client.chat.completions.create(
                model=self.model,
                **self._token_limit(),
                # JSON mode is the most widely supported option (json_schema is not available everywhere)
                response_format={"type": "json_object"},
                messages=[
                    {"role": "system", "content": system + JSON_INSTRUCTIONS},
                    {"role": "user", "content": user},
                ],
            )
        except openai.APIError as e:
            raise map_sdk_error(e, openai, self.name) from e
        if not r.choices:
            raise AnalysisIncompleteError("no_choices")
        choice = r.choices[0]
        if getattr(choice.message, "refusal", None) or choice.finish_reason == "content_filter":
            raise AnalysisRefusedError(choice.finish_reason)
        if choice.finish_reason == "length":
            raise AnalysisIncompleteError("length")
        try:
            analysis = TenderAnalysis.model_validate_json(_strip_fences(choice.message.content or ""))
        except ValidationError:
            raise AnalysisIncompleteError("invalid_output") from None
        usage = r.usage
        return Completion(
            analysis,
            r.model or self.model,
            usage.prompt_tokens if usage else 0,
            usage.completion_tokens if usage else 0,
        )


def create_provider(cfg: Config) -> Provider:
    key = cfg.api_key.get_secret_value() if cfg.api_key else None
    # The SDKs already retry 429/5xx/timeouts with backoff; 1 retry bounds the total wait
    if cfg.provider == "anthropic":
        client = anthropic.AsyncAnthropic(api_key=key, base_url=cfg.base_url, timeout=cfg.timeout_s, max_retries=1)
        return AnthropicProvider(client, cfg.resolved_model, cfg.effort, cfg.resolved_max_output_tokens)
    client = openai.AsyncOpenAI(
        # A self-hosted server (Ollama…) may not need a key, but the SDK requires a value
        api_key=key or "not-needed",
        base_url=cfg.resolved_base_url,
        timeout=cfg.timeout_s,
        max_retries=1,
    )
    return OpenAICompatibleProvider(client, cfg.provider, cfg.resolved_model, cfg.resolved_max_output_tokens)
