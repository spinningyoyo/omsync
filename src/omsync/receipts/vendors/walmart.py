"""Walmart orders and in-store purchases, read from the JSON files the downloader saves.

Each order is one receipt, built from its line items. Each return or refund on an order yields
a refund receipt. Raw GraphQL JSON is parsed with Decimal (no floats) into nullable Pydantic
models so GraphQL null fields on online and in-store orders never crash parsing.

Files: the sync saves one JSON file per order, <provider folder>/<year>/<order ID>.json.
Money is integer cents.
"""

import contextlib
import json
import re
from dataclasses import replace
from datetime import date, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from typing import Any

from pydantic import BaseModel, ConfigDict, Field, ValidationError
from pydantic.alias_generators import to_camel

from omsync.core import money
from omsync.receipts.model import (
    Charge,
    ChargeResult,
    Offset,
    Receipt,
    ReceiptItem,
    Tender,
    charge_key,
    make_receipt,
)
from omsync.receipts.vendor import BaseVendor, CandidateTxn

VENDOR_KEY = "walmart"
FOLDER = "WALMART"  # under the data directory's receipts folder
CHARGE_WINDOW_DAYS = 14
LAST_FOUR = re.compile(r"(\d{4})")


class WalmartFileError(ValueError):
    """A Walmart order file cannot be read. The message names the file, never its contents."""


class _Schema(BaseModel):
    model_config = ConfigDict(extra="ignore", alias_generator=to_camel, populate_by_name=True)


class _MoneyValue(_Schema):
    value: Decimal | int | str | None = None
    display_value: str | None = None

    def to_cents(self) -> int:
        if self.value is not None:
            return _cents_from_val(self.value)
        if self.display_value is not None:
            return _cents_from_val(self.display_value)
        return 0


class _ProductInfo(_Schema):
    name: str | None = None


class _PriceInfo(_Schema):
    line_price: _MoneyValue | None = None
    item_price: _MoneyValue | None = None
    unit_price: _MoneyValue | None = None

    def line_cents(self) -> int:
        for candidate in (self.line_price, self.item_price, self.unit_price):
            if candidate is not None and (
                candidate.value is not None or candidate.display_value is not None
            ):
                return candidate.to_cents()
        return 0


class _RawItem(_Schema):
    name: str | None = None
    product_info: _ProductInfo | None = None
    quantity: Decimal | int | str | None = None
    price_info: _PriceInfo | None = None


class _MessagePart(_Schema):
    text: str | None = None


class _StatusMessage(_Schema):
    parts: list[_MessagePart | None] | None = None


class _GroupStatus(_Schema):
    status_type: str | None = None
    message: _StatusMessage | None = None


class _GroupDate(_Schema):
    name: str | None = None
    value: str | None = None


class _RawGroup(_Schema):
    status: _GroupStatus | None = None
    order_group_dates: list[_GroupDate | None] | None = None
    items: list[_RawItem | None] | None = None


class _PaymentMethod(_Schema):
    description: str | None = None
    payment_type: str | None = None
    display_values: list[str | Decimal | int | None] | None = None


class _PriceDetails(_Schema):
    grand_total: _MoneyValue | None = None
    order_total: _MoneyValue | None = None
    sub_total: _MoneyValue | None = None
    tax_total: _MoneyValue | None = None
    refund: list[_MoneyValue | None] | _MoneyValue | None = None

    def refund_cents(self) -> int:
        if self.refund is None:
            return 0
        entries = self.refund if isinstance(self.refund, list) else [self.refund]
        return sum(abs(entry.to_cents()) for entry in entries if entry is not None)


class _RawOrder(_Schema):
    id: str | None = None
    type: str | None = None
    order_type: str | None = None
    order_date: str | None = None
    price_details: _PriceDetails | None = None
    groups_2101: list[_RawGroup | None] | None = Field(default=None, alias="groups_2101")
    groups: list[_RawGroup | None] | None = None
    payment_methods: list[_PaymentMethod | None] | None = None


def _cents_from_val(val: Any) -> int:
    if val is None or isinstance(val, bool):
        return 0
    if isinstance(val, (Decimal, int)):
        return money.dollars_to_cents(val)
    cleaned = str(val).replace("$", "").replace(",", "").strip()
    if not cleaned:
        return 0
    try:
        return money.dollars_to_cents(cleaned)
    except (TypeError, ValueError):
        return 0


def _whole_quantity(val: Decimal | int | str | None) -> int:
    """Whole-number item quantity of at least 1 (weighted produce or 0 defaults to 1)."""
    if val is None or isinstance(val, bool):
        return 1
    if isinstance(val, int):
        return max(val, 1)
    try:
        dec = val if isinstance(val, Decimal) else Decimal(str(val).strip())
    except Exception:  # noqa: BLE001
        return 1
    if dec >= 1 and dec == dec.to_integral_value():
        return int(dec)
    return 1


def _parse_order_date(raw_date: str | None) -> date:
    if not raw_date:
        return date.today()
    text = raw_date.strip()
    try:
        return datetime.fromisoformat(text).date()
    except ValueError:
        pass
    try:
        return datetime.fromisoformat(text[:10]).date()
    except ValueError:
        return date.today()


def _parse_refund_date(status_msg: str, order_date: date, delivery_date: str | None) -> date:
    """Extract refund date from status message like 'Refund issued on Jan 04'."""
    match = re.search(r"Refund issued on ([A-Za-z]{3}\s+\d{1,2})", status_msg)
    if not match:
        return order_date
    month_day = match.group(1)
    year = order_date.year
    if delivery_date:
        with contextlib.suppress(ValueError):
            year = datetime.fromisoformat(delivery_date.split()[0]).year
    try:
        parsed = datetime.strptime(f"{month_day} {year}", "%b %d %Y").date()
        if parsed < order_date:
            parsed = datetime.strptime(f"{month_day} {year + 1}", "%b %d %Y").date()
        return parsed
    except ValueError:
        return order_date


def _unwrap_order(data: Any, filename: str) -> _RawOrder:
    if not isinstance(data, dict):
        raise WalmartFileError(f"{filename} is not a JSON object")
    raw_data = data.get("data")
    order_dict = (
        raw_data.get("order")
        if isinstance(raw_data, dict) and isinstance(raw_data.get("order"), dict)
        else data.get("order")
        if isinstance(data.get("order"), dict)
        else data
    )
    if not isinstance(order_dict, dict):
        raise WalmartFileError(f"{filename} has no order object")
    try:
        return _RawOrder.model_validate(order_dict)
    except ValidationError as exc:
        raise WalmartFileError(f"{filename} has an unsupported order shape") from exc


def _extract_tenders(payment_methods: list[_PaymentMethod], total_cents: int) -> tuple[Tender, ...]:
    tenders: list[Tender] = []
    for pm in payment_methods:
        desc = pm.description or ""
        match = LAST_FOUR.search(desc)
        last4 = match.group(1) if match else None
        dv = [v for v in (pm.display_values or []) if v is not None]
        pm_cents = (
            _cents_from_val(dv[0]) if dv else (total_cents if len(payment_methods) == 1 else None)
        )
        ptype = (pm.payment_type or "").upper()
        kind = "card" if (last4 or "CARD" in ptype) else "other"
        tenders.append(Tender(kind=kind, last4=last4, amount_cents=pm_cents))
    return tuple(tenders)


def _group_message_text(group: _RawGroup) -> str:
    parts = (group.status.message.parts if group.status and group.status.message else None) or []
    return " ".join(part.text for part in parts if part is not None and part.text)


def _group_lifecycle(group: _RawGroup) -> str:
    """Classify a Walmart order group's lifecycle: 'canceled', 'refunded', or 'active'."""
    status_type = (group.status.status_type or "").upper() if group.status else ""
    msg_lower = _group_message_text(group).lower()
    if (
        status_type in ("CANCELED", "CANCELLED")
        or "canceled" in msg_lower
        or "cancelled" in msg_lower
    ):
        return "canceled"
    if status_type == "REFUNDED" or "refund" in msg_lower:
        return "refunded"
    return "active"


def _extract_items(
    groups: list[_RawGroup], tax_cents: int, order_date: date
) -> tuple[list[ReceiptItem], list[ReceiptItem], date]:
    """Parse line items and refunded items across non-cancelled order groups."""
    items: list[ReceiptItem] = []
    refunded_items: list[ReceiptItem] = []
    refund_date = order_date
    pos = 1
    r_pos = 1

    for group in groups:
        lifecycle = _group_lifecycle(group)
        if lifecycle == "canceled":
            continue
        msg_text = _group_message_text(group)
        is_refunded = lifecycle == "refunded"

        exp_delivery = next(
            (
                d.value
                for d in (group.order_group_dates or [])
                if d is not None and d.name == "expectedDeliveryDate" and d.value
            ),
            None,
        )
        if is_refunded:
            refund_date = _parse_refund_date(msg_text, order_date, exp_delivery)

        for raw_item in group.items or []:
            if raw_item is None:
                continue
            name = (
                (raw_item.product_info.name if raw_item.product_info else None)
                or raw_item.name
                or "Walmart item"
            )
            qty = _whole_quantity(raw_item.quantity)
            line_cents = raw_item.price_info.line_cents() if raw_item.price_info else 0

            items.append(
                ReceiptItem(
                    position=pos,
                    description=name,
                    amount_cents=line_cents,
                    taxable=tax_cents > 0,
                    quantity=qty,
                )
            )
            pos += 1

            if is_refunded:
                refunded_items.append(
                    ReceiptItem(
                        position=r_pos,
                        description=name,
                        amount_cents=line_cents,
                        taxable=False,
                        quantity=qty,
                    )
                )
                r_pos += 1

    return items, refunded_items, refund_date


def _resolve_purchase_total(
    subtotal_cents: int,
    tax_cents: int,
    grand_total_cents: int,
    refund_total_cents: int,
    items: list[ReceiptItem],
) -> int:
    if refund_total_cents > 0 and subtotal_cents + tax_cents > 0:
        return subtotal_cents + tax_cents
    if grand_total_cents != 0:
        return grand_total_cents
    return sum(it.amount_cents for it in items) + tax_cents


class WalmartVendor(BaseVendor):
    key = VENDOR_KEY
    folder = FOLDER

    def discover(self, provider_folder: Path) -> list[Path]:
        return sorted(
            path
            for path in provider_folder.rglob("*.json")
            if path.is_file()
            and not path.name.startswith(".")
            and not path.parent.name.startswith(".")
        )

    def provider_folder(self, receipts_dir: Path, provider_key: str) -> Path:
        return receipts_dir / self.folder / provider_key

    def receipt_file(
        self, receipts_dir: Path, provider_key: str, day: date, receipt_id: str
    ) -> Path:
        return (
            self.provider_folder(receipts_dir, provider_key) / str(day.year) / f"{receipt_id}.json"
        )

    def parse(self, path: Path, provider_key: str) -> list[Receipt]:
        try:
            data = json.loads(path.read_text(encoding="utf-8"), parse_float=Decimal)
        except (json.JSONDecodeError, OSError) as exc:
            raise WalmartFileError(f"{path.name} is not a readable JSON file") from exc

        order = _unwrap_order(data, path.name)
        order_id = (order.id or path.stem).strip()
        if not order_id:
            raise WalmartFileError(f"{path.name} has no order id")

        order_date = _parse_order_date(order.order_date)
        pd = order.price_details or _PriceDetails()
        grand_total = pd.grand_total or pd.order_total
        grand_total_cents = grand_total.to_cents() if grand_total is not None else 0
        subtotal_cents = pd.sub_total.to_cents() if pd.sub_total is not None else 0
        tax_cents = pd.tax_total.to_cents() if pd.tax_total is not None else 0
        refund_total_cents = pd.refund_cents()

        raw_groups = order.groups_2101 or order.groups or []
        groups = [g for g in raw_groups if g is not None]
        items, refunded_items, refund_date = _extract_items(groups, tax_cents, order_date)
        total_cents = _resolve_purchase_total(
            subtotal_cents, tax_cents, grand_total_cents, refund_total_cents, items
        )
        if total_cents == 0 and not items:
            return []

        pms = [pm for pm in (order.payment_methods or []) if pm is not None]
        tenders = _extract_tenders(pms, abs(total_cents))
        is_order_return = (
            order.type == "RETURN"
            or (order.order_type or "").upper() == "RETURN"
            or grand_total_cents < 0
        )

        main_receipt = make_receipt(
            vendor_key=self.key,
            receipt_id=order_id,
            purchased_on=order_date,
            account=provider_key,
            items=tuple(items),
            tax_cents=abs(tax_cents),
            total_cents=abs(total_cents),
            tenders=tenders,
            is_refund=is_order_return,
        )
        receipts = [main_receipt]

        if refund_total_cents > 0 and not is_order_return:
            r_receipt = self._build_refund_receipt(
                order_id, provider_key, refund_date, refund_total_cents, refunded_items, tenders
            )
            receipts.append(r_receipt)

        return receipts

    def _build_refund_receipt(
        self,
        order_id: str,
        provider_key: str,
        refund_date: date,
        refund_total_cents: int,
        refunded_items: list[ReceiptItem],
        tenders: tuple[Tender, ...],
    ) -> Receipt:
        r_items = tuple(refunded_items)
        refund_last4 = tenders[0].last4 if tenders else None
        r_tenders = (
            (Tender(kind="card", last4=refund_last4, amount_cents=refund_total_cents),)
            if refund_last4
            else ()
        )
        return make_receipt(
            vendor_key=self.key,
            receipt_id=f"{order_id}-refund-{refund_date.isoformat()}-{refund_total_cents}",
            purchased_on=refund_date,
            account=provider_key,
            items=r_items,
            tax_cents=0,
            total_cents=refund_total_cents,
            tenders=r_tenders,
            is_refund=True,
            refund_of=order_id,
        )

    def charges(self, receipt: Receipt) -> ChargeResult:
        if not receipt.items and not (receipt.is_refund and receipt.refund_of):
            return ChargeResult("insufficient", (), "the receipt lists no items")
        if any(item.amount_cents < 0 for item in receipt.items):
            return ChargeResult("insufficient", (), "an item has a negative amount")

        cards = [
            (index, tender) for index, tender in enumerate(receipt.tenders) if tender.kind == "card"
        ]
        if not cards:
            return ChargeResult("no_card", (), "paid without a card")

        window_start = receipt.purchased_on - timedelta(days=1)
        window_end = receipt.purchased_on + timedelta(days=CHARGE_WINDOW_DAYS)

        charges: list[Charge] = []
        for index, tender in cards:
            if tender.amount_cents is None:
                return ChargeResult("needs_transactions")
            if tender.amount_cents == 0:
                continue
            paid = abs(tender.amount_cents)
            charges.append(
                Charge(
                    receipt_key=charge_key(self.key, receipt.receipt_id, index),
                    amount_cents=paid if receipt.is_refund else -paid,
                    window_start=window_start,
                    window_end=window_end,
                    card_last4=tender.last4,
                    item_positions=None,
                    observed=True,
                )
            )

        if not charges:
            return ChargeResult("insufficient", (), "the card tenders add up to nothing")

        if len(charges) == 1:
            others = [t for t in receipt.tenders if t.kind != "card" and t.amount_cents]
            if others:
                offsets = tuple(
                    Offset(description=t.kind, amount_cents=t.amount_cents or 0) for t in others
                )
                charges = [replace(charges[0], offsets=offsets)]

        return ChargeResult("observed", tuple(charges))

    def infer_charges(self, receipt: Receipt, candidates: list[CandidateTxn]) -> ChargeResult:
        """When Walmart lists multiple payment methods with no per-tender amounts, check whether
        a single transaction on one of the listed cards equals the order total."""
        card_last4s = {t.last4 for t in receipt.tenders if t.kind == "card" and t.last4}
        if not card_last4s or receipt.total_cents <= 0:
            return ChargeResult("insufficient", (), "a card tender has no amount")

        window_start = receipt.purchased_on - timedelta(days=1)
        window_end = receipt.purchased_on + timedelta(days=CHARGE_WINDOW_DAYS)
        expected = receipt.total_cents if receipt.is_refund else -receipt.total_cents

        matches = [
            cand
            for cand in candidates
            if window_start <= cand.posted_on <= window_end
            and cand.amount_cents == expected
            and bool(card_last4s & cand.account_numbers)
        ]
        if len(matches) == 1:
            cand = matches[0]
            matched_last4 = next(iter(sorted(card_last4s & cand.account_numbers)))
            charge = Charge(
                receipt_key=charge_key(self.key, receipt.receipt_id, 0),
                amount_cents=expected,
                window_start=window_start,
                window_end=window_end,
                card_last4=matched_last4,
                item_positions=None,
                observed=False,
                transaction_id=cand.id,
            )
            return ChargeResult("observed", (charge,))
        if len(matches) > 1:
            return ChargeResult(
                "insufficient", (), "more than one transaction matches this receipt total"
            )
        return ChargeResult("insufficient", (), "a card tender has no amount")

    def receipt_url(self, receipt_id: str) -> str | None:
        base_id = receipt_id.split("-refund-")[0]
        return f"https://www.walmart.com/orders/{base_id}"

    def receipt_label(self, receipt_id: str) -> str:
        if "-refund-" in receipt_id:
            return f"Walmart refund {receipt_id}"
        return f"Walmart order {receipt_id}"
