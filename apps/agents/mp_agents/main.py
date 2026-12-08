"""Internal agents HTTP API. Only the Node API calls it (internal Docker network + shared token)."""

import asyncio
import hashlib
import hmac
import logging
from collections.abc import Awaitable, Callable
from typing import Annotated

from fastapi import Depends, FastAPI, Header, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse

from .analysis import Analyzer, TenderAnalyzer
from .config import Config, load_config
from .models import AnalysisRequest, AnalysisResponse
from .providers import (
    AnalysisIncompleteError,
    AnalysisRefusedError,
    ProviderAuthError,
    ProviderError,
    ProviderRateLimitedError,
    ProviderUnavailableError,
    create_provider,
)

log = logging.getLogger("mp_agents")

# The Node API sends at most ~60,000 characters of free text (≤ 4 bytes each in UTF-8) plus short fields
MAX_BODY = 400_000  # bytes


def _sha256(s: str) -> bytes:
    return hashlib.sha256(s.encode()).digest()


def create_app(config: Config | None = None, analyzer: Analyzer | None = None) -> FastAPI:
    cfg = config or load_config()
    agent = analyzer or TenderAnalyzer(create_provider(cfg), cfg.output_language)
    slots = asyncio.Semaphore(cfg.max_concurrency)
    token_hash = _sha256(cfg.token)

    # No /docs or /openapi.json: internal service, nothing to publish
    app = FastAPI(title="mp-agents", docs_url=None, redoc_url=None, openapi_url=None)

    @app.middleware("http")
    async def limit_body(request: Request, call_next: Callable[[Request], Awaitable[Response]]) -> Response:
        if request.method == "POST":
            length = request.headers.get("content-length")
            if length is None or not length.isdigit():
                return JSONResponse({"error": "Content-Length required"}, status_code=411)
            if int(length) > MAX_BODY:
                return JSONResponse({"error": "Body too large"}, status_code=413)
        return await call_next(request)

    def authorize(authorization: Annotated[str | None, Header()] = None) -> None:
        received = authorization[7:] if authorization and authorization[:7].lower() == "bearer " else ""
        # Fixed-length hashes are compared: neither the token nor its length leaks through timing
        if not hmac.compare_digest(_sha256(received), token_hash):
            raise _HttpError(401, "Unauthorized")

    # Concrete classes (not Exception): that way they go through ExceptionMiddleware and are not re-raised.
    # Anything unforeseen falls into Starlette's generic 500, without details.
    async def handle_errors(_request: Request, exc: Exception) -> JSONResponse:
        return _to_response(exc)

    for cls in (_HttpError, ProviderError):
        app.add_exception_handler(cls, handle_errors)

    # The default 422 echoes the received input: it can be large and, if it carries a lone surrogate,
    # cannot even be serialized (500). Only field and message are returned.
    async def validation(_request: Request, exc: Exception) -> JSONResponse:
        errors = exc.errors() if isinstance(exc, RequestValidationError) else []
        details = [{"field": ".".join(str(p) for p in e.get("loc", ())), "message": e.get("msg", "")} for e in errors]
        return JSONResponse({"error": "Invalid data", "details": details[:20]}, status_code=422)

    app.add_exception_handler(RequestValidationError, validation)

    @app.get("/health")
    async def health() -> dict[str, object]:
        return {"ok": True, "provider": cfg.provider, "model": cfg.resolved_model}

    @app.post("/v1/analysis/tender", dependencies=[Depends(authorize)])
    async def analyze_tender(request: AnalysisRequest) -> AnalysisResponse:
        try:
            await asyncio.wait_for(slots.acquire(), timeout=cfg.max_wait_s)
        except TimeoutError:
            raise _HttpError(503, "Analysis service busy", retry_after=15) from None
        try:
            return await agent.analyze(request.tender)
        finally:
            slots.release()

    return app


class _HttpError(Exception):
    def __init__(self, status: int, message: str, retry_after: int | None = None) -> None:
        super().__init__(message)
        self.status = status
        self.message = message
        self.retry_after = retry_after


def _to_response(exc: Exception) -> JSONResponse:
    """Translates internal and provider errors into responses without internal details."""
    if isinstance(exc, _HttpError):
        headers = {"Retry-After": str(exc.retry_after)} if exc.retry_after else None
        return JSONResponse({"error": exc.message}, status_code=exc.status, headers=headers)
    if isinstance(exc, AnalysisRefusedError):
        return JSONResponse({"error": "The model could not analyze this tender"}, status_code=422)
    if isinstance(exc, AnalysisIncompleteError):
        return JSONResponse({"error": "The analysis was incomplete"}, status_code=502)
    if isinstance(exc, ProviderRateLimitedError):
        return JSONResponse({"error": "Model usage limit reached"}, status_code=503, headers={"Retry-After": "60"})
    if isinstance(exc, ProviderAuthError):
        return JSONResponse({"error": "Analysis service not configured"}, status_code=503)
    if isinstance(exc, ProviderUnavailableError):
        return JSONResponse({"error": "The model did not respond in time"}, status_code=504)
    # ProviderStatusError and any other provider failure
    return JSONResponse({"error": "The model did not respond correctly"}, status_code=502)
