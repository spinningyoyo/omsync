"""Extension-driven sync configuration, App-first Chrome launch, and statement/receipt handoff.

Discovers extension-backed connectors dynamically via SyncMode.extension so banks and
receipt vendors plug into the same transport without hardcoded registries.
"""

import json
import logging
from collections import Counter
from dataclasses import dataclass, field
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from omsync.core.locks import SYNC_LOCK_NAME
from omsync.core.settings import Settings
from omsync.ingest.connectors.base import ConnectorError, DateRange, SyncMode
from omsync.ingest.connectors.browser import open_clean_chrome
from omsync.ingest.connectors.registry import find_connector, registered_connectors
from omsync.ingest.runs import failure_of, finish_run, start_run, sync_lock
from omsync.ingest.sync import (
    StatementPayload,
    SyncResult,
    bank_ingest_statements,
    provider_default_period,
    provider_sync_accounts,
)
from omsync.ledger.models import Account, Institution, Provider, ProviderKind, SyncStatus
from omsync.ledger.sync_runs import RecentSync, latest_sync_runs
from omsync.receipts.connectors import (
    find_connector as find_receipt_connector,
)
from omsync.receipts.connectors import (
    registered_connectors as registered_receipt_connectors,
)
from omsync.receipts.models import ReceiptRecord
from omsync.receipts.profiles import to_profile
from omsync.receipts.store import held_receipts, read_receipt_files
from omsync.receipts.vendors import get_vendor
from omsync.sync.run import _default_period as receipt_default_period

logger = logging.getLogger(__name__)


class IdentityMismatch(ConnectorError):
    """Raised when an extension upload does not match the targeted provider's account identity."""

    def __init__(self, message: str, *, matched_provider_key: str | None = None) -> None:
        super().__init__(message)
        self.matched_provider_key = matched_provider_key


@dataclass(frozen=True)
class ExtensionTarget:
    """Resolved App-first launch target for an extension-backed provider."""

    provider_key: str
    name: str
    sign_in_url: str


@dataclass(frozen=True)
class ReceiptPayload:
    """One receipt JSON downloaded by the Chrome extension."""

    receipt_id: str
    receipt_date: date | None
    payload: dict[str, Any]


@dataclass(frozen=True)
class ExtensionProviderConfig:
    """One provider's config returned to the Chrome extension."""

    provider_key: str
    name: str
    kind: str
    connector_key: str
    institution_key: str
    sign_in_url: str
    period: DateRange
    accounts: tuple[dict[str, Any], ...] = ()
    held_ids: tuple[str, ...] = ()
    held_fingerprints: dict[str, dict[str, list[str]]] = field(default_factory=dict)
    receipt_count: int = 0
    last_sync: dict[str, Any] | None = None
    remote_identity: str | None = None
    remote_identity_label: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "provider_key": self.provider_key,
            "name": self.name,
            "kind": self.kind,
            "connector_key": self.connector_key,
            "institution_key": self.institution_key,
            "sign_in_url": self.sign_in_url,
            "default_period": {
                "start": self.period.start.isoformat(),
                "end": self.period.end.isoformat(),
            },
            "accounts": list(self.accounts),
            "held_ids": list(self.held_ids),
            "held_fingerprints": self.held_fingerprints,
            "receipt_count": self.receipt_count,
            "last_sync": self.last_sync,
            "remote_identity": self.remote_identity,
            "remote_identity_label": self.remote_identity_label,
        }


def extension_bank_connector_keys() -> tuple[str, ...]:
    """Registered bank connector keys whose sync transport is the Chrome extension."""
    return tuple(
        connector.key
        for connector in registered_connectors()
        if getattr(connector, "sync_mode", SyncMode.extension) is SyncMode.extension
    )


def extension_receipt_connector_keys() -> tuple[str, ...]:
    """Registered receipt connector keys whose sync transport is the Chrome extension."""
    return tuple(
        connector.key
        for connector in registered_receipt_connectors()
        if getattr(connector, "sync_mode", SyncMode.extension) is SyncMode.extension
    )


def extension_target(session: Session, provider_key: str) -> ExtensionTarget | None:
    """Return launch metadata if provider_key is an enabled extension-backed provider."""
    row = session.execute(
        select(
            Provider.key,
            Provider.name,
            Provider.kind,
            Provider.connector_key,
            Provider.enabled,
        ).where(Provider.key == provider_key)
    ).first()
    if row is None or not row.enabled:
        return None
    if row.kind is ProviderKind.bank:
        connector = find_connector(row.connector_key)
        if connector is None or getattr(connector, "sync_mode", None) is not SyncMode.extension:
            return None
        sign_in_url = getattr(connector, "fallback_sign_in_url", "")
    else:
        r_connector = find_receipt_connector(row.connector_key)
        if r_connector is None or getattr(r_connector, "sync_mode", None) is not SyncMode.extension:
            return None
        sign_in_url = getattr(r_connector, "sign_in_url", "")
    if not sign_in_url:
        return None
    return ExtensionTarget(provider_key=row.key, name=row.name, sign_in_url=sign_in_url)


def launch_extension_browser(settings: Settings, url: str) -> None:
    """Open url in a clean Chrome window using the configured browser profile."""
    profile_dir = (
        settings.browser_profile_dir if settings.extension_browser_profile == "omsync" else None
    )
    open_clean_chrome(url, profile_dir=profile_dir)


def _last_sync_dict(run: RecentSync | None) -> dict[str, Any] | None:
    if run is None:
        return None
    started = run.started_at.replace(tzinfo=UTC).isoformat()
    finished = run.finished_at.replace(tzinfo=UTC).isoformat() if run.finished_at else None
    return {
        "run_id": run.id,
        "status": run.status.value,
        "started_at": started,
        "finished_at": finished,
        "items_fetched": run.items_fetched,
        "message": run.message,
    }


def _bank_provider_configs(
    session: Session,
    today: date,
    runs: dict[str, RecentSync],
) -> list[dict[str, Any]]:
    ext_bank_keys = extension_bank_connector_keys()
    if not ext_bank_keys:
        return []
    rows = session.execute(
        select(Provider, Institution.key)
        .join(Institution, Institution.id == Provider.institution_id)
        .where(
            Provider.kind == ProviderKind.bank,
            Provider.enabled.is_(True),
            Provider.connector_key.in_(ext_bank_keys),
        )
        .order_by(Institution.key, Provider.key)
    ).all()
    configs: list[dict[str, Any]] = []
    for provider, institution_key in rows:
        connector = find_connector(provider.connector_key)
        if connector is None:
            continue
        accounts = provider_sync_accounts(session, provider.id)
        if not accounts:
            continue
        account_ids = [a.account_id for a in accounts]
        meta_rows = session.execute(
            select(Account.id, Account.name, Account.joint).where(Account.id.in_(account_ids))
        ).all()
        meta = {row.id: (row.name, bool(row.joint)) for row in meta_rows}
        period = provider_default_period(session, account_ids, today)
        config = ExtensionProviderConfig(
            provider_key=provider.key,
            name=provider.name,
            kind=ProviderKind.bank.value,
            connector_key=connector.key,
            institution_key=institution_key,
            sign_in_url=getattr(connector, "fallback_sign_in_url", ""),
            period=period,
            accounts=tuple(
                {
                    "account_id": acct.account_id,
                    "name": meta.get(acct.account_id, ("", False))[0],
                    "joint": meta.get(acct.account_id, ("", False))[1],
                    "last4": acct.last4,
                    "type": acct.type,
                    "statement_account_id": acct.statement_account_id,
                }
                for acct in accounts
            ),
            last_sync=_last_sync_dict(runs.get(provider.key)),
            remote_identity=provider.remote_identity,
            remote_identity_label=provider.remote_identity_label,
        )
        configs.append(config.to_dict())
    return configs


def _receipt_provider_configs(
    session: Session,
    today: date,
    runs: dict[str, RecentSync],
) -> list[dict[str, Any]]:
    ext_receipt_keys = extension_receipt_connector_keys()
    if not ext_receipt_keys:
        return []
    receipt_providers = session.scalars(
        select(Provider)
        .where(
            Provider.kind == ProviderKind.receipt,
            Provider.enabled.is_(True),
            Provider.connector_key.in_(ext_receipt_keys),
        )
        .order_by(Provider.name, Provider.key)
    ).all()
    configs: list[dict[str, Any]] = []
    for provider in receipt_providers:
        profile = to_profile(provider)
        r_connector = find_receipt_connector(profile.vendor_key)
        if r_connector is None:
            continue
        period = receipt_default_period(session, profile, today)
        held = held_receipts(session, provider.id)
        fingerprints = _amazon_held_fingerprints(held) if profile.vendor_key == "amazon" else {}
        config = ExtensionProviderConfig(
            provider_key=profile.key,
            name=profile.name,
            kind=ProviderKind.receipt.value,
            connector_key=profile.vendor_key,
            institution_key=profile.vendor_key,
            sign_in_url=getattr(r_connector, "sign_in_url", ""),
            period=period,
            held_ids=tuple(sorted(held.keys())),
            held_fingerprints=fingerprints,
            receipt_count=len(held),
            last_sync=_last_sync_dict(runs.get(profile.key)),
            remote_identity=provider.remote_identity,
            remote_identity_label=provider.remote_identity_label,
        )
        configs.append(config.to_dict())
    return configs


def build_extension_config(session: Session, settings: Settings) -> dict[str, Any]:
    """Return active extension provider configs for caching in chrome.storage.local."""
    today = date.today()
    runs = latest_sync_runs(session)
    providers = [
        *_bank_provider_configs(session, today, runs),
        *_receipt_provider_configs(session, today, runs),
    ]
    return {
        "browser_profile": settings.extension_browser_profile,
        "providers": providers,
    }


def _check_provider_identity(
    session: Session,
    provider: Provider,
    remote_identity: str | None,
) -> None:
    """Refuse an ingest whose signed-in account fingerprint belongs to another login."""
    if not remote_identity:
        return
    owner = session.scalars(
        select(Provider).where(
            Provider.connector_key == provider.connector_key,
            Provider.remote_identity == remote_identity,
            Provider.id != provider.id,
        )
    ).first()
    if owner is not None:
        raise IdentityMismatch(
            f"This browser tab is signed in to {owner.name}, not {provider.name}. "
            f"Switch accounts in Chrome or sync {owner.name} instead.",
            matched_provider_key=owner.key,
        )
    if provider.remote_identity and provider.remote_identity != remote_identity:
        label = f" ({provider.remote_identity_label})" if provider.remote_identity_label else ""
        raise IdentityMismatch(
            f"This browser tab is signed in to a different account than {provider.name}{label}. "
            "Switch accounts in Chrome before syncing."
        )


def _bind_provider_identity(
    session: Session,
    provider: Provider,
    remote_identity: str | None,
    remote_identity_label: str | None,
) -> None:
    """Bind remote_identity on first verified sync, or refresh its non-sensitive display hint."""
    if not remote_identity:
        return
    clean_label = (remote_identity_label or "").strip()[:120] or None
    if provider.remote_identity is None:
        provider.remote_identity = remote_identity
        provider.remote_identity_label = clean_label
        session.commit()
    elif (
        provider.remote_identity == remote_identity
        and clean_label != provider.remote_identity_label
    ):
        provider.remote_identity_label = clean_label
        session.commit()


def _sibling_held_receipts(
    session: Session,
    *,
    vendor_key: str,
    provider: Provider,
    items: list[ReceiptPayload],
) -> set[str]:
    """Return receipt IDs held by sibling providers; abort if the batch belongs to one."""
    incoming_ids = [item.receipt_id for item in items if item.receipt_id]
    if not incoming_ids:
        return set()
    rows = session.execute(
        select(ReceiptRecord.receipt_id, Provider.id, Provider.key, Provider.name)
        .join(Provider, Provider.id == ReceiptRecord.provider_id)
        .where(
            ReceiptRecord.vendor_key == vendor_key,
            ReceiptRecord.receipt_id.in_(incoming_ids),
        )
    ).all()
    own_hits = sum(1 for _rid, pid, _pkey, _pname in rows if pid == provider.id)
    sibling_rows = [(rid, pid, pkey, pname) for rid, pid, pkey, pname in rows if pid != provider.id]
    if not sibling_rows:
        return set()
    sibling_counts = Counter((pkey, pname) for _rid, _pid, pkey, pname in sibling_rows)
    (top_key, top_name), top_count = sibling_counts.most_common(1)[0]
    if top_count > own_hits:
        noun = "receipt" if top_count == 1 else "receipts"
        raise IdentityMismatch(
            f"These orders belong to {top_name} ({top_count} {noun} already held there), "
            f"not {provider.name}. Switch accounts in Chrome or sync {top_name} instead.",
            matched_provider_key=top_key,
        )
    return {rid for rid, _pid, _pkey, _pname in sibling_rows}


def ingest_extension_bank(
    session: Session,
    settings: Settings,
    *,
    provider_key: str,
    period: DateRange,
    items: list[StatementPayload],
    skipped: list[str] | None = None,
    remote_identity: str | None = None,
    remote_identity_label: str | None = None,
) -> tuple[SyncResult, int]:
    """Store extension-downloaded bank statements under sync_lock, import, and record SyncRun.

    Returns (SyncResult, deduplicated_count).
    """
    if not items and not skipped:
        raise ConnectorError("no statement files were received from the extension")
    with sync_lock(settings.data_dir / SYNC_LOCK_NAME):
        provider = session.scalars(
            select(Provider).where(Provider.key == provider_key, Provider.kind == ProviderKind.bank)
        ).first()
        if provider is not None:
            _check_provider_identity(session, provider, remote_identity)
        result, deduplicated = bank_ingest_statements(
            session,
            settings,
            provider_key=provider_key,
            period=period,
            items=items,
            skipped=skipped or [],
        )
        if provider is not None and result.status is SyncStatus.succeeded:
            _bind_provider_identity(session, provider, remote_identity, remote_identity_label)
        return result, deduplicated


def ingest_extension_receipts(
    session: Session,
    settings: Settings,
    *,
    provider_key: str,
    period: DateRange,
    items: list[ReceiptPayload],
    skipped: list[str] | None = None,
    remote_identity: str | None = None,
    remote_identity_label: str | None = None,
) -> tuple[SyncResult, int]:
    """Write extension-downloaded receipt JSONs under sync_lock, import, and record SyncRun.

    Returns (SyncResult, deduplicated_count).
    """
    with sync_lock(settings.data_dir / SYNC_LOCK_NAME):
        provider = session.scalars(
            select(Provider).where(
                Provider.key == provider_key, Provider.kind == ProviderKind.receipt
            )
        ).first()
        if provider is None:
            raise ConnectorError(f"there is no receipt provider {provider_key!r}")
        profile = to_profile(provider)
        vendor = get_vendor(profile.vendor_key)
        _check_provider_identity(session, provider, remote_identity)
        sibling_ids = _sibling_held_receipts(
            session, vendor_key=profile.vendor_key, provider=provider, items=items
        )
        filtered_items = [item for item in items if item.receipt_id not in sibling_ids]
        run = start_run(session, provider.id)
        try:
            held = held_receipts(session, provider.id)
            written_paths, deduplicated = _write_extension_receipts(
                settings.receipts_dir,
                provider_key=provider.key,
                vendor=vendor,
                vendor_key=profile.vendor_key,
                held=held,
                items=filtered_items,
                fallback_date=period.end,
            )
            paths_to_read = _paths_to_read(
                settings.receipts_dir,
                vendor=vendor,
                provider_key=provider.key,
                held=held,
                written_paths=written_paths,
            )
            read = read_receipt_files(
                session,
                settings,
                vendor,
                paths_to_read,
                provider_id=provider.id,
                provider_key=provider.key,
            )
        except Exception as exc:
            session.rollback()
            status, message = failure_of(exc)
            if not isinstance(exc, ConnectorError):
                logger.exception("Extension receipt ingest for %s failed", provider_key)
            finish_run(session, run, status, 0, message)
            return (
                SyncResult(
                    run_id=run.id,
                    status=status,
                    period=period,
                    items_fetched=0,
                    message=run.message,
                    report=None,
                    kind=ProviderKind.receipt,
                ),
                0,
            )

        changed = read.changed
        unreadable = len(read.problems)
        noun = "receipt" if changed == 1 else "receipts"
        message = f"Saved {changed} new or changed {noun}." if changed else "No new receipts."
        message += _held_message(session, read.held_by)
        if skipped:
            message += " " + " ".join(skipped)
        if unreadable:
            files = "file" if unreadable == 1 else "files"
            summary = _problems_summary(read.problems)
            message += f" {unreadable} receipt {files} could not be read{summary}."
            status = SyncStatus.failed
        else:
            status = SyncStatus.succeeded
        finish_run(session, run, status, changed, message)
        if status is SyncStatus.succeeded:
            _bind_provider_identity(session, provider, remote_identity, remote_identity_label)
        return (
            SyncResult(
                run_id=run.id,
                status=status,
                period=period,
                items_fetched=changed,
                message=run.message,
                report=None,
                kind=ProviderKind.receipt,
            ),
            deduplicated,
        )


def _paths_to_read(
    receipts_dir: Path,
    *,
    vendor: Any,
    provider_key: str,
    held: dict[str, Path | None],
    written_paths: list[Path],
) -> list[Path]:
    """Combine newly written files with unheld files on disk so parser fixes self-heal."""
    held_paths = {path.resolve() for path in held.values() if path is not None}
    folder = vendor.provider_folder(receipts_dir, provider_key)
    candidates = list(written_paths)
    if folder.is_dir():
        candidates.extend(
            existing for existing in vendor.discover(folder) if existing.resolve() not in held_paths
        )
    seen: set[Path] = set()
    unique: list[Path] = []
    for path in candidates:
        resolved = path.resolve()
        if resolved not in seen:
            seen.add(resolved)
            unique.append(path)
    return unique


def _problems_summary(problems: tuple[Any, ...]) -> str:
    """Short, content-free summary of why receipt files failed to parse."""
    counts: Counter[str] = Counter()
    for problem in problems:
        msg = str(getattr(problem, "message", "")).strip()
        if msg:
            # Strip leading filename if present so identical reasons group cleanly.
            cleaned = msg.split(" ", 1)[1] if ".json " in msg else msg
            counts[cleaned] += 1
    if not counts:
        return ""
    top = [f"{n}x {reason}" for reason, n in counts.most_common(3)]
    return f" ({'; '.join(top)})"


def _write_extension_receipts(
    receipts_dir: Path,
    *,
    provider_key: str,
    vendor: Any,
    vendor_key: str,
    held: dict[str, Path | None],
    items: list[ReceiptPayload],
    fallback_date: date,
) -> tuple[list[Path], int]:
    """Write incoming receipt JSONs to disk. Returns (written_paths, deduplicated_count)."""
    written: list[Path] = []
    deduplicated = 0
    for item in items:
        existing_path = held.get(item.receipt_id)
        if vendor_key == "amazon" and existing_path is not None and existing_path.exists():
            if _merge_amazon_receipt(existing_path, item.payload):
                written.append(existing_path)
                continue
            deduplicated += 1
            continue
        if item.receipt_id in held:
            deduplicated += 1
            continue
        day = item.receipt_date or _parse_payload_date(item.payload) or fallback_date
        try:
            target = vendor.receipt_file(receipts_dir, provider_key, day, item.receipt_id)
        except ValueError:
            raise ConnectorError(
                f"{vendor_key} returned a receipt whose ID cannot be a file name"
            ) from None
        _write_json_atomic(target, item.payload)
        written.append(target)
    return written, deduplicated


def _amazon_charge_token(entry: dict[str, Any]) -> str:
    """Canonical charge/refund token shared with extension/adapters/amazon.js."""
    amount = int(entry.get("amount_cents", 0))
    day = str(entry.get("date", ""))
    last4 = str(entry.get("card_last4") or "")
    return f"{amount}|{day}|{last4}"


def _amazon_held_fingerprints(
    held: dict[str, Path | None],
) -> dict[str, dict[str, list[str]]]:
    """Return known charge/refund tokens per held Amazon order so unchanged orders skip upload."""
    fingerprints: dict[str, dict[str, list[str]]] = {}
    for receipt_id, path in held.items():
        if path is None or not path.exists():
            continue
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, OSError):
            continue
        charges = sorted({_amazon_charge_token(c) for c in data.get("charges", [])})
        refunds = sorted({_amazon_charge_token(r) for r in data.get("refunds", [])})
        fingerprints[receipt_id] = {"charges": charges, "refunds": refunds}
    return fingerprints


def _parse_iso_day(raw: Any) -> date | None:
    if not isinstance(raw, str) or not raw.strip():
        return None
    try:
        return date.fromisoformat(raw.strip()[:10])
    except ValueError:
        return None


def _within_settlement_window(day_a: date | None, day_b: date | None) -> bool:
    if day_a is None or day_b is None:
        return True
    return abs((day_a - day_b).days) <= 14


def _dedup_amazon_entries(entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
    deduped: list[dict[str, Any]] = []
    seen: set[str] = set()
    for entry in entries:
        key = str(entry.get("tx_key") or "").strip() or _amazon_charge_token(entry)
        if key not in seen:
            seen.add(key)
            deduped.append(dict(entry))
    return deduped


def _find_by_tx_key(entries: list[dict[str, Any]], tx_key: str) -> int | None:
    if not tx_key:
        return None
    return next(
        (i for i, cur in enumerate(entries) if str(cur.get("tx_key") or "").strip() == tx_key), None
    )


def _find_settled_match(
    entries: list[dict[str, Any]],
    *,
    amount_cents: int,
    card_last4: str | None,
    tx_key: str,
    inc_day: date | None,
) -> int | None:
    if inc_day is None:
        return None
    for i, cur in enumerate(entries):
        cur_day = _parse_iso_day(cur.get("date"))
        if (
            int(cur.get("amount_cents", 0)) == amount_cents
            and (cur.get("card_last4") or None) == card_last4
            and (not tx_key or not cur.get("tx_key"))
            and cur_day is not None
            and _within_settlement_window(inc_day, cur_day)
        ):
            return i
    return None


def _reconcile_one_amazon_entry(
    merged: list[dict[str, Any]],
    inc: dict[str, Any],
    *,
    unique_amount_in_incoming: bool,
) -> bool:
    inc_token = _amazon_charge_token(inc)
    inc_key = str(inc.get("tx_key") or "").strip()
    inc_amt = int(inc.get("amount_cents", 0))
    inc_last4 = inc.get("card_last4") or None
    inc_day = _parse_iso_day(inc.get("date"))

    key_idx = _find_by_tx_key(merged, inc_key)
    if key_idx is not None:
        if merged[key_idx] != inc:
            merged[key_idx] = inc
            return True
        return False

    tok_idx = next(
        (i for i, cur in enumerate(merged) if _amazon_charge_token(cur) == inc_token), None
    )
    if tok_idx is not None:
        if inc_key and not merged[tok_idx].get("tx_key"):
            merged[tok_idx] = inc
            return True
        return False

    if unique_amount_in_incoming:
        settled_idx = _find_settled_match(
            merged,
            amount_cents=inc_amt,
            card_last4=inc_last4,
            tx_key=inc_key,
            inc_day=inc_day,
        )
        if settled_idx is not None:
            merged[settled_idx] = inc
            return True

    merged.append(inc)
    return True


def _reconcile_amazon_entries(
    existing_entries: list[dict[str, Any]],
    incoming_entries: list[dict[str, Any]],
) -> tuple[list[dict[str, Any]], bool]:
    """Reconcile incoming Amazon charges or refunds into existing entries without duplicating
    settled-date shifts."""
    merged: list[dict[str, Any]] = [dict(e) for e in existing_entries]
    deduped = _dedup_amazon_entries(incoming_entries)
    changed = False
    for inc in deduped:
        inc_amt = int(inc.get("amount_cents", 0))
        unique_amt = sum(1 for x in deduped if int(x.get("amount_cents", 0)) == inc_amt) == 1
        if _reconcile_one_amazon_entry(merged, inc, unique_amount_in_incoming=unique_amt):
            changed = True
    return merged, changed


def _merge_amazon_receipt(existing_path: Path, incoming: dict[str, Any]) -> bool:
    """Reconcile incoming charges and refunds into an existing Amazon order JSON. Returns True if
    updated."""
    try:
        existing = json.loads(existing_path.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        _write_json_atomic(existing_path, incoming)
        return True

    charges, charges_changed = _reconcile_amazon_entries(
        existing.get("charges", []), incoming.get("charges", [])
    )
    refunds, refunds_changed = _reconcile_amazon_entries(
        existing.get("refunds", []), incoming.get("refunds", [])
    )
    if not charges_changed and not refunds_changed:
        return False

    existing["charges"] = charges
    existing["refunds"] = refunds
    if charges:
        existing["total_cents"] = sum(int(c.get("amount_cents", 0)) for c in charges)
    _write_json_atomic(existing_path, existing)
    return True


def _parse_payload_date(payload: dict[str, Any]) -> date | None:
    sources = [payload]
    nested_order = (
        payload.get("data", {}).get("order") if isinstance(payload.get("data"), dict) else None
    )
    if isinstance(nested_order, dict):
        sources.append(nested_order)
    for source in sources:
        for key in (
            "order_date",
            "orderDate",
            "orderPlacedDate",
            "transactionDate",
            "transactionDateTime",
        ):
            raw = source.get(key)
            if not raw:
                continue
            text = str(raw).strip()[:10]
            try:
                return datetime.fromisoformat(text).date()
            except ValueError:
                continue
    return None


def _write_json_atomic(target: Path, data: dict[str, Any]) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_name(target.name + ".tmp")
    tmp.write_text(json.dumps(data, indent=2), encoding="utf-8")
    tmp.replace(target)


def _held_message(session: Session, held: Counter[int]) -> str:
    if not held:
        return ""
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
