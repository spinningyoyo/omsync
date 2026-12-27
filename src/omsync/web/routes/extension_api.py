"""Bearer-authenticated JSON API for the omsync Chrome extension."""

from dataclasses import dataclass
from datetime import UTC, date, datetime
from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from omsync import __version__
from omsync.core.extension_auth import mark_token_paired
from omsync.core.extension_bundle import (
    EXTENSION_PROTOCOL_VERSION,
    MIN_EXTENSION_VERSION,
    ExtensionCompatibility,
    check_extension_compatibility,
)
from omsync.ingest.connectors.base import ConnectorError, DateRange
from omsync.ingest.runs import SyncBusy
from omsync.ingest.sync import StatementPayload
from omsync.sync.extension import (
    IdentityMismatch,
    ReceiptPayload,
    build_extension_config,
    ingest_extension_bank,
    ingest_extension_receipts,
)
from omsync.web.deps import get_db

router = APIRouter(prefix="/api/extension/v1")
DbSession = Annotated[Session, Depends(get_db)]


class PeriodInput(BaseModel):
    start: date
    end: date


class BankStatementItem(BaseModel):
    last4: str = Field(min_length=1, max_length=16)
    text: str = Field(min_length=1)
    subfolder: str | None = Field(default=None, max_length=64)
    suffix: str = Field(default=".csv", max_length=8)
    number: int | None = None


class BankIngestRequest(BaseModel):
    batch_id: str | None = Field(default=None, max_length=128)
    period: PeriodInput
    items: list[BankStatementItem] = Field(default_factory=list)
    skipped: list[str] = Field(default_factory=list)
    remote_identity: str | None = Field(default=None, max_length=128)
    remote_identity_label: str | None = Field(default=None, max_length=120)


class ReceiptItemInput(BaseModel):
    receipt_id: str = Field(min_length=1, max_length=128)
    receipt_date: date | None = None
    payload: dict[str, Any]


class ReceiptIngestRequest(BaseModel):
    batch_id: str | None = Field(default=None, max_length=128)
    period: PeriodInput
    items: list[ReceiptItemInput] = Field(default_factory=list)
    skipped: list[str] = Field(default_factory=list)
    remote_identity: str | None = Field(default=None, max_length=128)
    remote_identity_label: str | None = Field(default=None, max_length=120)


@dataclass(frozen=True)
class ExtensionOutcome:
    """In-memory detail for the latest extension ingest of a provider, used for live UI updates."""

    run_id: int
    status: str
    items_fetched: int
    created: int = 0
    joined: int = 0
    review: int = 0
    unlinked: tuple[str, ...] = ()
    linked: tuple[str, ...] = ()
    message: str | None = None


def _touch_extension(request: Request) -> ExtensionCompatibility:
    request.app.state.extension_last_seen = datetime.now(UTC)
    mark_token_paired(request.app.state.settings)
    ext_version = request.headers.get("x-omsync-extension-version")
    raw_proto = request.headers.get("x-omsync-protocol", "").strip()
    ext_proto: int | None = None
    if raw_proto:
        try:
            ext_proto = int(raw_proto)
        except ValueError:
            ext_proto = -1
    compat = check_extension_compatibility(__version__, ext_version, ext_proto)
    if ext_version or raw_proto:
        request.app.state.extension_compat = compat
    return compat


def _require_compatible(compat: ExtensionCompatibility) -> None:
    if compat.status == "incompatible":
        raise HTTPException(status_code=426, detail=compat.message)


def _record_outcome(request: Request, provider_key: str, outcome: ExtensionOutcome) -> None:
    outcomes: dict[str, ExtensionOutcome] = getattr(request.app.state, "extension_outcomes", {})
    outcomes[provider_key] = outcome
    request.app.state.extension_outcomes = outcomes
    handoff = getattr(request.app.state, "extension_handoff", None)
    if isinstance(handoff, dict) and handoff.get("provider_key") == provider_key:
        request.app.state.extension_handoff = None


@router.get("/health")
def extension_health(request: Request) -> dict[str, Any]:
    compat = _touch_extension(request)
    return {
        "status": "ok",
        "version": __version__,
        "protocol_version": EXTENSION_PROTOCOL_VERSION,
        "min_extension_version": MIN_EXTENSION_VERSION,
        "recommended_extension_version": __version__,
        "compatibility": compat.status,
    }


def _active_handoff(request: Request) -> dict[str, str] | None:
    handoff = getattr(request.app.state, "extension_handoff", None)
    if not isinstance(handoff, dict):
        return None
    launched = handoff.get("launched_at")
    if isinstance(launched, datetime) and (datetime.now(UTC) - launched).total_seconds() > 600:
        request.app.state.extension_handoff = None
        return None
    return {
        "provider_key": str(handoff.get("provider_key", "")),
        "provider_name": str(handoff.get("provider_name", "")),
    }


@router.get("/config")
def extension_config_route(request: Request, db: DbSession) -> dict[str, Any]:
    compat = _touch_extension(request)
    config = build_extension_config(db, request.app.state.settings)
    config["version"] = __version__
    config["protocol_version"] = EXTENSION_PROTOCOL_VERSION
    config["min_extension_version"] = MIN_EXTENSION_VERSION
    config["recommended_extension_version"] = __version__
    config["compatibility"] = compat.status
    config["active_handoff"] = _active_handoff(request)
    return config


@router.post("/ingest/bank/{provider_key}")
def extension_ingest_bank_route(
    request: Request,
    db: DbSession,
    provider_key: str,
    payload: BankIngestRequest,
) -> dict[str, Any]:
    compat = _touch_extension(request)
    _require_compatible(compat)
    if payload.period.start > payload.period.end:
        raise HTTPException(status_code=422, detail="period.start must not be after period.end")
    items = [
        StatementPayload(
            last4=item.last4,
            text=item.text,
            subfolder=item.subfolder,
            suffix=item.suffix,
            number=item.number,
        )
        for item in payload.items
    ]
    try:
        result, deduplicated = ingest_extension_bank(
            db,
            request.app.state.settings,
            provider_key=provider_key,
            period=DateRange(start=payload.period.start, end=payload.period.end),
            items=items,
            skipped=payload.skipped,
            remote_identity=payload.remote_identity,
            remote_identity_label=payload.remote_identity_label,
        )
    except SyncBusy:
        raise HTTPException(status_code=409, detail="Another sync is currently running.") from None
    except IdentityMismatch as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from None
    except ConnectorError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from None

    files = result.report.files if result.report is not None else ()
    created = sum(item.created for item in files)
    joined = sum(item.joined for item in files)
    review = sum(item.review for item in files)
    _touch_extension(request)
    _record_outcome(
        request,
        provider_key,
        ExtensionOutcome(
            run_id=result.run_id,
            status=result.status.value,
            items_fetched=result.items_fetched,
            created=created,
            joined=joined,
            review=review,
            unlinked=tuple(result.unlinked),
            linked=tuple(result.linked),
            message=result.message,
        ),
    )
    return {
        "batch_id": payload.batch_id,
        "run_id": result.run_id,
        "status": result.status.value,
        "items_fetched": result.items_fetched,
        "deduplicated": deduplicated,
        "created": created,
        "joined": joined,
        "review": review,
        "linked": list(result.linked),
        "unlinked": list(result.unlinked),
        "message": result.message,
    }


@router.post("/ingest/receipts/{provider_key}")
def extension_ingest_receipts_route(
    request: Request,
    db: DbSession,
    provider_key: str,
    payload: ReceiptIngestRequest,
) -> dict[str, Any]:
    compat = _touch_extension(request)
    _require_compatible(compat)
    if payload.period.start > payload.period.end:
        raise HTTPException(status_code=422, detail="period.start must not be after period.end")
    items = [
        ReceiptPayload(
            receipt_id=item.receipt_id,
            receipt_date=item.receipt_date,
            payload=item.payload,
        )
        for item in payload.items
    ]
    try:
        result, deduplicated = ingest_extension_receipts(
            db,
            request.app.state.settings,
            provider_key=provider_key,
            period=DateRange(start=payload.period.start, end=payload.period.end),
            items=items,
            skipped=payload.skipped,
            remote_identity=payload.remote_identity,
            remote_identity_label=payload.remote_identity_label,
        )
    except SyncBusy:
        raise HTTPException(status_code=409, detail="Another sync is currently running.") from None
    except IdentityMismatch as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from None
    except ConnectorError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from None

    _touch_extension(request)
    _record_outcome(
        request,
        provider_key,
        ExtensionOutcome(
            run_id=result.run_id,
            status=result.status.value,
            items_fetched=result.items_fetched,
            message=result.message,
        ),
    )
    return {
        "batch_id": payload.batch_id,
        "run_id": result.run_id,
        "status": result.status.value,
        "items_fetched": result.items_fetched,
        "deduplicated": deduplicated,
        "message": result.message,
    }
