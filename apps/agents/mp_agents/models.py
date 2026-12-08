"""Input schemas (what the Node API sends) and output schemas (what the model returns)."""

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints

# Pydantic rejects lone surrogates (a split emoji) on its own: 422, they never reach the model
Text = Annotated[str, StringConstraints(max_length=500)]
LongText = Annotated[str, StringConstraints(max_length=20_000)]


# ─── Input ────────────────────────────────────────────────────────────
#
# The Node API sends only public tender fields, already without contacts or personal data.
# The size limits bound the cost of each analysis and abuse of the service.


class ItemInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    category: Text | None = None
    product: Text | None = None
    description: Text | None = None
    quantity: float | None = None
    unit: Text | None = None


class TenderInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    code: Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9-]{3,40}$")]
    name: Text
    description: LongText | None = None
    status: Text | None = None
    type: Text | None = None
    currency: Text | None = None
    estimated_amount: float | None = None
    buyer: Text | None = None
    unit: Text | None = None
    region: Text | None = None
    commune: Text | None = None
    dates: dict[Annotated[str, StringConstraints(max_length=60)], Text | None] = Field(
        default_factory=dict, max_length=30
    )
    contract_duration: Text | None = None
    renewable: bool | None = None
    subcontracting: Text | None = None
    payment_type: Text | None = None
    funding_source: Text | None = None
    complaints: int | None = None
    items: list[ItemInput] = Field(default_factory=list, max_length=100)


class AnalysisRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    tender: TenderInput


# ─── Output (the model's structured output) ───────────────────────────


class KeyDate(BaseModel):
    milestone: str = Field(description="What happens, e.g. 'Bid submission deadline'")
    date: str = Field(description="Date as it appears in the data (YYYY-MM-DD or with time)")


class TenderAnalysis(BaseModel):
    summary: str = Field(description="Two to four sentences: what is being bought, who is buying it and why")
    what_is_being_bought: list[str] = Field(description="Main products or services, with quantities if known")
    requirements_and_conditions: list[str] = Field(
        description="Conditions relevant to bidding: deadlines, duration, payment, guarantees, subcontracting"
    )
    key_dates: list[KeyDate]
    risks_and_alerts: list[str] = Field(
        description="Points a supplier must check: short deadlines, missing data, undisclosed amounts"
    )
    questions_for_the_buyer: list[str] = Field(description="Reasonable questions for the tender's Q&A forum")
    complexity: Literal["low", "medium", "high"]
    supplier_profile: str = Field(description="What kind of supplier is in a position to bid")


class Usage(BaseModel):
    input_tokens: int
    output_tokens: int


class AnalysisResponse(BaseModel):
    analysis: TenderAnalysis
    provider: str
    model: str
    generated_at: str
    usage: Usage
