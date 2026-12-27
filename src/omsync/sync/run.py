"""Sync one provider of either kind: a bank's statements or a receipt vendor's receipts.

sync_one holds the one sync lock for its whole length, so a sync started elsewhere waits for none
of it and is refused. Each provider sync writes one SyncRun, and every failure becomes the run's
status and a message that is safe to show.

A receipt sync reads every receipt file in the provider's folder into the receipt table (when run
via a folder sync). A file that cannot be read fails the run: the receipts that were saved stay,
and the message says how many files were not. A receipt that another provider already holds stays
with it, and the message says so: the run still succeeded.
"""

import logging
from collections import Counter
from dataclasses import dataclass, field
from datetime import date, timedelta

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from omsync.core.locks import SYNC_LOCK_NAME
from omsync.core.settings import Settings
from omsync.ingest.connectors.base import ConnectorError, DateRange, Prompt, SyncMode
from omsync.ingest.connectors.registry import find_connector as find_bank_connector
from omsync.ingest.institutions import provider_group, sync_refusal
from omsync.ingest.runs import failure_of, finish_run, start_run, sync_lock
from omsync.ingest.sync import SyncResult, bank_sync
from omsync.ledger.models import Provider, ProviderKind, SyncRun, SyncStatus, Transaction
from omsync.receipts.connectors import find_connector
from omsync.receipts.profiles import (
    VendorProfile,
    get_vendor_profile,
    latest_receipt_date,
    to_profile,
)
from omsync.receipts.store import held_receipts, read_provider_files
from omsync.receipts.vendors import get_vendor

logger = logging.getLogger(__name__)

LOOKBACK = timedelta(days=14)
FIRST_FETCH = timedelta(days=90)


@dataclass(frozen=True)
class SyncPlan:
    """What a sync of one provider runs. refusal is why it cannot start, or None. extension_keys
    lists providers whose transport is the Chrome extension rather than a drop-folder sync."""

    bank_keys: list[str]
    receipt_keys: list[str]
    refusal: str | None
    extension_keys: list[str] = field(default_factory=list)


def _is_extension_bank(connector_key: str | None) -> bool:
    connector = find_bank_connector(connector_key)
    return (
        connector is not None
        and getattr(connector, "sync_mode", SyncMode.folder) is SyncMode.extension
    )


def _is_extension_receipt(vendor_key: str | None) -> bool:
    connector = find_connector(vendor_key)
    return (
        connector is not None
        and getattr(connector, "sync_mode", SyncMode.extension) is SyncMode.extension
    )


def plan_sync(session: Session, provider_key: str) -> SyncPlan:
    """How a sync of one provider runs. Raises LookupError when the key names no provider."""
    profile = get_vendor_profile(session, provider_key)
    if profile is not None:
        if _is_extension_receipt(profile.vendor_key):
            return SyncPlan([], [], None, extension_keys=[provider_key])
        return SyncPlan([], [provider_key], None)
    found = provider_group(session, provider_key)
    if found is None:
        raise LookupError(provider_key)
    provider = found[1]
    refusal = sync_refusal(provider)
    if _is_extension_bank(provider.connector_key):
        return SyncPlan([], [], refusal, extension_keys=[provider_key])
    return SyncPlan([provider_key], [], refusal)


def sync_one(
    session: Session,
    settings: Settings,
    *,
    provider_key: str,
    prompt: Prompt,
    period: DateRange | None = None,
) -> SyncResult:
    """Sync one provider of either kind, holding the sync lock for its whole length.

    Raises SyncBusy if another sync holds the lock, and ConnectorError if the provider is unknown,
    or is a bank that is turned off or cannot run (see ingest.sync.bank_sync). A failed fetch does
    not raise: it sets the result's status.
    """
    with sync_lock(settings.data_dir / SYNC_LOCK_NAME):
        return _sync(session, settings, provider_key, prompt=prompt, period=period)


def _sync(
    session: Session,
    settings: Settings,
    provider_key: str,
    *,
    prompt: Prompt,
    period: DateRange | None,
) -> SyncResult:
    """One provider's sync, with the lock already held."""
    provider = session.scalars(select(Provider).where(Provider.key == provider_key)).first()
    if provider is None:
        raise ConnectorError(f"there is no provider {provider_key!r}")
    if provider.kind is ProviderKind.bank:
        return bank_sync(
            session,
            settings,
            provider_key=provider_key,
            prompt=prompt,
            period=period,
        )
    run = start_run(session, provider.id)
    return _receipt_run(session, settings, run, provider, to_profile(provider), prompt, period)


def _receipt_run(
    session: Session,
    settings: Settings,
    run: SyncRun,
    provider: Provider,
    profile: VendorProfile,
    prompt: Prompt,
    period: DateRange | None,
) -> SyncResult:
    window = period or _default_period(session, profile, date.today())
    try:
        changed, unreadable, held = _fetch_and_save(
            session, settings, provider, profile, window, prompt
        )
    except Exception as exc:  # a connector must never crash the caller; its error is the status
        session.rollback()
        status, message = failure_of(exc)
        if not isinstance(exc, ConnectorError):
            logger.exception("Receipt sync of %s failed unexpectedly", profile.key)
        return _finished(session, run, status, 0, message, window)
    except BaseException:
        session.rollback()
        finish_run(session, run, SyncStatus.cancelled, 0, "stopped before it finished")
        raise
    noun = "receipt" if changed == 1 else "receipts"
    saved = f"Saved {changed} new or changed {noun}." if changed else "No new receipts."
    saved += _held_message(session, held)
    if unreadable:
        files = "file" if unreadable == 1 else "files"
        saved += f" {unreadable} receipt {files} could not be read."
        return _finished(session, run, SyncStatus.failed, changed, saved, window)
    return _finished(session, run, SyncStatus.succeeded, changed, saved, window)


def _held_message(session: Session, held: Counter[int]) -> str:
    """One sentence per other provider that already holds receipts this sync found again."""
    names = dict(
        session.execute(select(Provider.id, Provider.name).where(Provider.id.in_(held))).all()
    )
    parts = []
    for provider_id, count in sorted(held.items()):
        noun = "receipt was" if count == 1 else "receipts were"
        parts.append(
            f" {count} {noun} already fetched by {names.get(provider_id, 'another provider')}."
        )
    return "".join(parts)


def _finished(
    session: Session,
    run: SyncRun,
    status: SyncStatus,
    items: int,
    message: str,
    window: DateRange,
) -> SyncResult:
    finish_run(session, run, status, items, message)
    return SyncResult(
        run_id=run.id,
        status=status,
        period=window,
        items_fetched=items,
        message=run.message,
        report=None,
        kind=ProviderKind.receipt,
    )


def _default_period(session: Session, profile: VendorProfile, today: date) -> DateRange:
    """From 14 days before the newest stored receipt. Without one, from 14 days before the first
    transaction or 90 days ago, whichever is earlier."""
    latest = latest_receipt_date(session, profile)
    if latest is not None:
        start = latest - LOOKBACK
    else:
        first = session.scalar(select(func.min(Transaction.posted_on)))
        start = today - FIRST_FETCH if first is None else min(first - LOOKBACK, today - FIRST_FETCH)
    return DateRange(start=min(start, today), end=today)


def _fetch_and_save(
    session: Session,
    settings: Settings,
    provider: Provider,
    profile: VendorProfile,
    window: DateRange,
    prompt: Prompt,
) -> tuple[int, int, Counter[int]]:
    """Download when the vendor has a connector, then read every receipt file of the provider.
    Returns how many receipts were new or changed, how many files could not be read, and how many
    receipts other providers hold."""
    connector = find_connector(profile.vendor_key)
    if connector is not None:
        connector.fetch(
            settings,
            prompt,
            provider_key=profile.key,
            held=held_receipts(session, provider.id),
            start=window.start,
            end=window.end,
        )
    read = read_provider_files(
        session,
        settings,
        get_vendor(profile.vendor_key),
        provider_id=provider.id,
        provider_key=profile.key,
    )
    return read.changed, len(read.problems), read.held_by
