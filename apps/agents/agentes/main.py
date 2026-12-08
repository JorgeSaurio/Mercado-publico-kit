"""API HTTP interna de agentes. Solo la llama la API Node (red interna de Docker + token compartido)."""

import asyncio
import hashlib
import hmac
import logging
from collections.abc import Awaitable, Callable
from typing import Annotated

import anthropic
from fastapi import Depends, FastAPI, Header, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse

from .analisis import (
    AnalisisIncompletoError,
    AnalisisRechazadoError,
    Analizador,
    AnalizadorClaude,
    crear_cliente,
)
from .config import Config, cargar_config
from .modelos import RespuestaAnalisis, SolicitudAnalisis

log = logging.getLogger("agentes")

# La API Node envía como mucho ~60.000 caracteres de texto libre (≤ 4 bytes c/u en UTF-8) más campos cortos
MAX_CUERPO = 400_000  # bytes


def _sha256(s: str) -> bytes:
    return hashlib.sha256(s.encode()).digest()


def crear_app(config: Config | None = None, analizador: Analizador | None = None) -> FastAPI:
    cfg = config or cargar_config()
    agente = analizador or AnalizadorClaude(crear_cliente(cfg.timeout_s), cfg.modelo, cfg.esfuerzo)
    cupos = asyncio.Semaphore(cfg.max_concurrencia)
    hash_token = _sha256(cfg.token)

    # Sin /docs ni /openapi.json: servicio interno, no hay nada que publicar
    app = FastAPI(title="mp-agentes", docs_url=None, redoc_url=None, openapi_url=None)

    @app.middleware("http")
    async def limitar_cuerpo(request: Request, call_next: Callable[[Request], Awaitable[Response]]) -> Response:
        if request.method == "POST":
            largo = request.headers.get("content-length")
            if largo is None or not largo.isdigit():
                return JSONResponse({"error": "Falta Content-Length"}, status_code=411)
            if int(largo) > MAX_CUERPO:
                return JSONResponse({"error": "Cuerpo demasiado grande"}, status_code=413)
        return await call_next(request)

    def autorizar(authorization: Annotated[str | None, Header()] = None) -> None:
        recibido = authorization[7:] if authorization and authorization[:7].lower() == "bearer " else ""
        # Se comparan hashes de largo fijo: no revela el token ni su largo por tiempo de respuesta
        if not hmac.compare_digest(_sha256(recibido), hash_token):
            raise _ErrorHttp(401, "No autorizado")

    # Clases concretas (no Exception): así pasan por ExceptionMiddleware y no se vuelven a lanzar.
    # Lo no previsto cae en el 500 genérico de Starlette, sin detalles.
    async def manejar_errores(_request: Request, exc: Exception) -> JSONResponse:
        return _a_respuesta(exc)

    for clase in (_ErrorHttp, AnalisisRechazadoError, AnalisisIncompletoError, anthropic.APIError):
        app.add_exception_handler(clase, manejar_errores)

    # El 422 por defecto devuelve la entrada recibida: puede ser grande y, si trae un surrogate suelto,
    # ni siquiera se puede serializar (500). Se responde solo campo y mensaje.
    async def validacion(_request: Request, exc: Exception) -> JSONResponse:
        errores = exc.errors() if isinstance(exc, RequestValidationError) else []
        detalles = [{"campo": ".".join(str(p) for p in e.get("loc", ())), "mensaje": e.get("msg", "")} for e in errores]
        return JSONResponse({"error": "Datos inválidos", "detalles": detalles[:20]}, status_code=422)

    app.add_exception_handler(RequestValidationError, validacion)

    @app.get("/salud")
    async def salud() -> dict[str, object]:
        return {"ok": True, "modelo": cfg.modelo}

    @app.post("/v1/analisis/licitacion", dependencies=[Depends(autorizar)])
    async def analizar_licitacion(solicitud: SolicitudAnalisis) -> RespuestaAnalisis:
        try:
            await asyncio.wait_for(cupos.acquire(), timeout=cfg.espera_max_s)
        except TimeoutError:
            raise _ErrorHttp(503, "Servicio de análisis ocupado", reintentar=15) from None
        try:
            return await agente.analizar(solicitud.licitacion)
        finally:
            cupos.release()

    return app


class _ErrorHttp(Exception):
    def __init__(self, status: int, mensaje: str, reintentar: int | None = None) -> None:
        super().__init__(mensaje)
        self.status = status
        self.mensaje = mensaje
        self.reintentar = reintentar


def _a_respuesta(exc: Exception) -> JSONResponse:
    """Traduce errores internos y del SDK a respuestas sin detalles internos (la API Node las reenvía)."""
    if isinstance(exc, _ErrorHttp):
        cabeceras = {"Retry-After": str(exc.reintentar)} if exc.reintentar else None
        return JSONResponse({"error": exc.mensaje}, status_code=exc.status, headers=cabeceras)
    if isinstance(exc, AnalisisRechazadoError):
        return JSONResponse({"error": "El modelo no pudo analizar esta licitación"}, status_code=422)
    if isinstance(exc, AnalisisIncompletoError):
        return JSONResponse({"error": "El análisis quedó incompleto"}, status_code=502)
    if isinstance(exc, anthropic.RateLimitError):
        return JSONResponse({"error": "Límite de uso del modelo"}, status_code=503, headers={"Retry-After": "60"})
    if isinstance(exc, anthropic.AuthenticationError | anthropic.PermissionDeniedError):
        log.error("credenciales de Anthropic inválidas o sin permiso: %s", type(exc).__name__)
        return JSONResponse({"error": "Servicio de análisis no configurado"}, status_code=503)
    if isinstance(exc, anthropic.APIStatusError):
        log.error("error de la API de Anthropic status=%s request_id=%s", exc.status_code, exc.request_id)
        return JSONResponse({"error": "El modelo no respondió correctamente"}, status_code=502)
    if isinstance(exc, anthropic.APIConnectionError):  # incluye APITimeoutError
        log.error("sin conexión con la API de Anthropic: %s", type(exc).__name__)
        return JSONResponse({"error": "El modelo no respondió a tiempo"}, status_code=504)
    log.error("error de Anthropic no clasificado: %s", type(exc).__name__)
    return JSONResponse({"error": "Error interno"}, status_code=500)
