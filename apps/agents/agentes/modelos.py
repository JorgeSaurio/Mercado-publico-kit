"""Esquemas de entrada (lo que envía la API Node) y de salida (lo que devuelve Claude)."""

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints

# Pydantic rechaza por sí solo los surrogates sueltos (emoji partido): 422, nunca llegan al modelo
Texto = Annotated[str, StringConstraints(max_length=500)]
TextoLargo = Annotated[str, StringConstraints(max_length=20_000)]


# ─── Entrada ──────────────────────────────────────────────────────────
#
# La API Node envía solo campos públicos de la licitación, ya sin contactos ni datos de personas.
# Los límites de tamaño acotan el costo de cada análisis y el abuso del servicio.


class ItemEntrada(BaseModel):
    model_config = ConfigDict(extra="forbid")

    categoria: Texto | None = None
    producto: Texto | None = None
    descripcion: Annotated[str, StringConstraints(max_length=500)] | None = None
    cantidad: float | None = None
    unidad: Texto | None = None


class LicitacionEntrada(BaseModel):
    model_config = ConfigDict(extra="forbid")

    codigo: Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9-]{3,40}$")]
    nombre: Texto
    descripcion: TextoLargo | None = None
    estado: Texto | None = None
    tipo: Texto | None = None
    moneda: Texto | None = None
    monto_estimado: float | None = None
    organismo: Texto | None = None
    unidad: Texto | None = None
    region: Texto | None = None
    comuna: Texto | None = None
    fechas: dict[Annotated[str, StringConstraints(max_length=60)], Texto | None] = Field(
        default_factory=dict, max_length=30
    )
    duracion_contrato: Texto | None = None
    renovable: bool | None = None
    subcontratacion: Texto | None = None
    tipo_pago: Texto | None = None
    fuente_financiamiento: Texto | None = None
    reclamos: int | None = None
    items: list[ItemEntrada] = Field(default_factory=list, max_length=100)


class SolicitudAnalisis(BaseModel):
    model_config = ConfigDict(extra="forbid")

    licitacion: LicitacionEntrada


# ─── Salida (structured output de Claude) ─────────────────────────────


class FechaClave(BaseModel):
    hito: str = Field(description="Qué ocurre, p. ej. 'Cierre de ofertas'")
    fecha: str = Field(description="Fecha tal como aparece en los datos (YYYY-MM-DD o con hora)")


class AnalisisLicitacion(BaseModel):
    resumen: str = Field(description="Dos a cuatro frases: qué se compra, quién compra y para qué")
    que_se_compra: list[str] = Field(description="Productos o servicios principales, con cantidades si se conocen")
    requisitos_y_condiciones: list[str] = Field(
        description="Condiciones relevantes para ofertar: plazos, duración, pago, garantías, subcontratación"
    )
    fechas_clave: list[FechaClave]
    riesgos_y_alertas: list[str] = Field(
        description="Puntos que un proveedor debe revisar: plazos cortos, datos faltantes, montos no visibles"
    )
    preguntas_para_el_comprador: list[str] = Field(
        description="Dudas razonables para el foro de preguntas de la licitación"
    )
    complejidad: Literal["baja", "media", "alta"]
    perfil_proveedor: str = Field(description="Qué tipo de proveedor está en condiciones de postular")


class Uso(BaseModel):
    tokens_entrada: int
    tokens_salida: int


class RespuestaAnalisis(BaseModel):
    analisis: AnalisisLicitacion
    modelo: str
    generado: str
    uso: Uso
