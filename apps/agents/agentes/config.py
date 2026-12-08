from functools import lru_cache
from typing import Literal

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Config(BaseSettings):
    """Configuración por variables de entorno. ANTHROPIC_API_KEY la lee directamente el SDK de Anthropic."""

    model_config = SettingsConfigDict(env_prefix="AGENTES_", extra="ignore")

    # Secreto compartido con la API Node: este servicio no tiene usuarios propios
    token: str = Field(min_length=32)
    modelo: str = "claude-opus-5-5"
    esfuerzo: Literal["low", "medium", "high", "xhigh", "max"] = "medium"
    # Análisis simultáneos; los demás esperan hasta `espera_max_s` y luego reciben 503
    max_concurrencia: int = Field(default=4, ge=1, le=64)
    # Peor caso: espera_max_s + 2 × timeout_s (1 reintento del SDK) ≤ 20 + 170 = 190 s, bajo los 200 s
    # de la API Node. Si Node cortara antes, otra instancia tomaría el candado y se pagaría dos veces.
    espera_max_s: float = Field(default=10, ge=0, le=20)
    timeout_s: float = Field(default=85, ge=10, le=85)


@lru_cache
def cargar_config() -> Config:
    return Config()  # type: ignore[call-arg]
