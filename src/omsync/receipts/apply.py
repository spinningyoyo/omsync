"""Plan and apply receipt categories, splits, and links.

AUTOINCREMENT keeps deleted split IDs distinct from new ones, so undo can identify the
rows it must restore even when application replaces all splits.
"""

from dataclasses import dataclass

from sqlalchemy import select
from sqlalchemy.orm import Session, selectinload

from omsync.core.batch_models import Batch
from omsync.core.batches import (
    BatchError,
    Change,
    Preview,
    applied_batch_for_key,
    apply,
    make_preview,
    snapshot,
)
from omsync.ledger.categorize import load_keywords, match_receipt_item
from omsync.ledger.links import Link, LinkKind
from omsync.ledger.models import CategoryOrigin, Split, Transaction
from omsync.ledger.receipt_vendors import code_categories
from omsync.ledger.tags import split_tag_deletes
from omsync.receipts.allocate import (
    AllocationError,
    AllocationLine,
    CategoryForItem,
    allocate_charge,
)
from omsync.receipts.match import MatchOutcome, MatchReport, MatchStatus
from omsync.receipts.model import Receipt, ReceiptItem
from omsync.receipts.models import ReceiptRecord

YOU_SET_IT = "you set this category"


@dataclass(frozen=True)
class ApplyItem:
    """A matched charge that will be applied, and the lines it becomes."""

    receipt_key: str
    transaction_id: int
    lines: tuple[AllocationLine, ...]


@dataclass(frozen=True)
class ApplySkip:
    """A matched charge that will not be applied, and why."""

    receipt_key: str
    transaction_id: int | None
    reason: str
    item_positions: tuple[int, ...] = ()
    offset_names: tuple[str, ...] = ()


@dataclass(frozen=True)
class ApplyPlan:
    preview: Preview | None
    applied: tuple[ApplyItem, ...]
    skipped: tuple[ApplySkip, ...]


def keyword_categories(session: Session, vendor_key: str) -> CategoryForItem:
    """Categorize receipt items with one vendor's keyword list, as categorize does for payees. An
    item that no keyword matches takes the category set for its vendor code, if there is one."""
    keywords = load_keywords(session)
    by_code = code_categories(session, vendor_key)

    def category_for_item(item: ReceiptItem) -> int | None:
        match = match_receipt_item(vendor_key, item.description, keywords)
        if match is not None:
            return match.category_id
        return None if item.code is None else by_code.get(item.code)

    return category_for_item


def plan_apply(
    session: Session, report: MatchReport, category_for_item: CategoryForItem
) -> ApplyPlan:
    """Plan the matched charges of a report. Writes nothing."""
    applied: list[ApplyItem] = []
    skipped: list[ApplySkip] = []
    changes: list[Change] = []
    claimed: set[int] = set()
    receipts_by_id = {outcome.receipt.receipt_id: outcome.receipt for outcome in report.outcomes}
    for outcome in report.with_status(MatchStatus.matched):
        tx_id = outcome.transaction_id
        if tx_id is None:  # Matched charges always name a transaction.
            raise BatchError("a matched charge has no transaction")
        if tx_id in claimed:
            skipped.append(_skip(outcome, "another receipt charge in this plan claims it"))
            continue
        item, item_changes, skip = _plan_one(session, outcome, category_for_item, receipts_by_id)
        if skip is not None:
            skipped.append(skip)
        if item is not None:
            claimed.add(tx_id)
            applied.append(item)
            changes.extend(item_changes)

    preview = (
        make_preview(
            session,
            "receipts",
            changes,
            summary={"vendor": report.vendor_key, "applied": len(applied), "skipped": len(skipped)},
        )
        if applied
        else None
    )
    return ApplyPlan(preview, tuple(applied), tuple(skipped))


def apply_receipts(session: Session, plan: ApplyPlan, *, idempotency_key: str) -> Batch:
    """Write a plan's preview as one batch. The same key applies at most once.

    Raises BatchError if nothing would change, and StalePreview if the data changed since the
    plan was made.
    """
    replay = applied_batch_for_key(session, idempotency_key)
    if replay is not None:
        return replay
    if plan.preview is None:
        raise BatchError("nothing to apply: no receipt charge would change")
    return apply(session, plan.preview, idempotency_key=idempotency_key)


def _plan_one(
    session: Session,
    outcome: MatchOutcome,
    category_for_item: CategoryForItem,
    receipts_by_id: dict[str, Receipt],
) -> tuple[ApplyItem | None, list[Change], ApplySkip | None]:
    receipt, charge = outcome.receipt, outcome.charge
    if charge is None or outcome.transaction_id is None:
        return None, [], _skip(outcome, "the match has no charge")
    tx = session.get(Transaction, outcome.transaction_id)
    if tx is None:
        return None, [], _skip(outcome, "the transaction no longer exists")
    existing_link = session.scalars(
        select(Link).where(Link.kind == LinkKind.receipt, Link.receipt_key == charge.receipt_key)
    ).first()
    evidence = {
        "vendor": receipt.vendor_key,
        "receipt_id": receipt.receipt_id,
        "revision": receipt.revision,
        "account": receipt.account,
        "observed": charge.observed,
    }
    splits = list(
        session.scalars(select(Split).where(Split.transaction_id == tx.id).order_by(Split.position))
    )
    origins = {CategoryOrigin(tx.category_origin)} | {
        CategoryOrigin(split.category_origin) for split in splits
    }
    if CategoryOrigin.manual in origins:
        return _link_only(existing_link, charge.receipt_key, charge.amount_cents, tx.id, evidence)

    if not receipt.items:
        inherited = _parent_single_category(session, receipt, receipts_by_id, category_for_item)
        if inherited is None:
            return _link_only(
                existing_link, charge.receipt_key, charge.amount_cents, tx.id, evidence
            )
        lines = (AllocationLine(inherited, charge.amount_cents, ""),)
        changes = _allocation_changes(session, tx, splits, lines)
        changes.extend(
            _link_changes(existing_link, charge.receipt_key, charge.amount_cents, tx.id, evidence)
        )
        if not changes:
            return None, [], None
        return ApplyItem(charge.receipt_key, tx.id, lines), changes, None

    try:
        result = allocate_charge(receipt, charge, category_for_item)
    except AllocationError as exc:
        return _deferred(
            existing_link,
            charge.receipt_key,
            charge.amount_cents,
            tx.id,
            evidence,
            _skip(outcome, str(exc)),
        )
    if result.status == "needs_triage":
        n_items = len(result.triage_positions) + len(result.triage_offsets)
        skip = _skip(
            outcome,
            f"{n_items} receipt item(s) need a category first",
            result.triage_positions,
            result.triage_offsets,
        )
        return _deferred(
            existing_link, charge.receipt_key, charge.amount_cents, tx.id, evidence, skip
        )

    changes = _allocation_changes(session, tx, splits, result.lines)
    changes.extend(
        _link_changes(existing_link, charge.receipt_key, charge.amount_cents, tx.id, evidence)
    )
    if not changes:
        return None, [], None
    return ApplyItem(charge.receipt_key, tx.id, result.lines), changes, None


def _parent_single_category(
    session: Session,
    receipt: Receipt,
    receipts_by_id: dict[str, Receipt],
    category_for_item: CategoryForItem,
) -> int | None:
    """When a refund has no item list of its own, inherit the parent order's category if every item
    on the parent order resolves to the same single category."""
    if not receipt.is_refund or not receipt.refund_of:
        return None
    parent = receipts_by_id.get(receipt.refund_of)
    if parent is None:
        record = session.scalars(
            select(ReceiptRecord)
            .where(
                ReceiptRecord.vendor_key == receipt.vendor_key,
                ReceiptRecord.receipt_id == receipt.refund_of,
            )
            .options(
                selectinload(ReceiptRecord.items),
                selectinload(ReceiptRecord.tenders),
                selectinload(ReceiptRecord.provider),
            )
        ).first()
        parent = None if record is None else record.to_domain()
    if parent is None or not parent.items:
        return None
    categories = {category_for_item(item) for item in parent.items}
    if None in categories or len(categories) != 1:
        return None
    return next(iter(categories))


def _link_only(
    existing_link: Link | None,
    receipt_key: str,
    amount_cents: int,
    transaction_id: int,
    evidence: dict[str, object],
) -> tuple[ApplyItem | None, list[Change], ApplySkip | None]:
    changes = _link_changes(existing_link, receipt_key, amount_cents, transaction_id, evidence)
    if not changes:
        return None, [], None
    return ApplyItem(receipt_key, transaction_id, ()), changes, None


def _deferred(
    existing_link: Link | None,
    receipt_key: str,
    amount_cents: int,
    transaction_id: int,
    evidence: dict[str, object],
    skip: ApplySkip,
) -> tuple[ApplyItem | None, list[Change], ApplySkip | None]:
    if existing_link is None:
        changes = _link_changes(None, receipt_key, amount_cents, transaction_id, evidence)
        return ApplyItem(receipt_key, transaction_id, ()), changes, skip
    return None, [], skip


def _allocation_changes(
    session: Session,
    tx: Transaction,
    splits: list[Split],
    lines: tuple[AllocationLine, ...],
) -> list[Change]:
    changes: list[Change] = []
    if _splits_differ(splits, lines):
        changes.extend(split_tag_deletes(session, [split.id for split in splits]))
        changes.extend(
            Change("split", str(split.id), snapshot(session, "split", split.id), None)
            for split in splits
        )
        if len(lines) > 1:
            changes.extend(
                Change(
                    "split",
                    None,
                    None,
                    {
                        "transaction_id": tx.id,
                        "position": position,
                        "amount_cents": line.amount_cents,
                        "category_id": line.category_id,
                        "category_origin": CategoryOrigin.receipt.value,
                        "memo": line.memo,
                    },
                )
                for position, line in enumerate(lines)
            )
    parent_before = {
        "category_id": tx.category_id,
        "category_origin": CategoryOrigin(tx.category_origin).value,
    }
    if len(lines) == 1:
        parent_after = {
            "category_id": lines[0].category_id,
            "category_origin": CategoryOrigin.receipt.value,
        }
    else:
        parent_after = {"category_id": None, "category_origin": CategoryOrigin.none.value}
    if parent_after != parent_before:
        changes.append(Change("transaction", str(tx.id), parent_before, parent_after))
    return changes


def _splits_differ(splits: list[Split], lines: tuple[AllocationLine, ...]) -> bool:
    if len(lines) == 1:
        return bool(splits)
    current = [
        (
            split.position,
            split.amount_cents,
            split.category_id,
            CategoryOrigin(split.category_origin).value,
            split.memo,
        )
        for split in splits
    ]
    desired = [
        (
            position,
            line.amount_cents,
            line.category_id,
            CategoryOrigin.receipt.value,
            line.memo,
        )
        for position, line in enumerate(lines)
    ]
    return current != desired


def _link_changes(
    existing_link: Link | None,
    receipt_key: str,
    amount_cents: int,
    transaction_id: int,
    evidence: dict[str, object],
) -> list[Change]:
    if existing_link is None:
        return [
            Change(
                "link",
                None,
                None,
                {
                    "kind": "receipt",
                    # A link is a positive magnitude of the amount it explains. The sign stays on
                    # the transaction and its splits, so a purchase's receipt link is positive too.
                    "amount_cents": abs(amount_cents),
                    "to_transaction_id": transaction_id,
                    "receipt_key": receipt_key,
                    "evidence": evidence,
                },
            )
        ]
    if existing_link.evidence != evidence:
        return [
            Change(
                "link",
                str(existing_link.id),
                {"evidence": existing_link.evidence},
                {"evidence": evidence},
            )
        ]
    return []


def _skip(
    outcome: MatchOutcome,
    reason: str,
    item_positions: tuple[int, ...] = (),
    offset_names: tuple[str, ...] = (),
) -> ApplySkip:
    return ApplySkip(
        receipt_key=outcome.receipt_key,
        transaction_id=outcome.transaction_id,
        reason=reason,
        item_positions=item_positions,
        offset_names=offset_names,
    )
