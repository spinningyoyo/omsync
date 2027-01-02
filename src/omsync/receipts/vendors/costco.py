"""Costco warehouse receipts, read from the JSON files the downloader saves.

A receipt is one JSON file, named <barcode>.json, under receipts/COSTCO/<provider key>/<year>/.
Money is integer cents. A purchase is negative on the card, and a return is positive.

Items keep the descriptions the earlier categorizer used. The engine refuses negative items, so a
return stores its items and tax as positive amounts, and the charge carries the refund's sign.
Lines become items in this order:
- Two lines of one item number whose amounts cancel are a void, and both are dropped.
- A discount or fee line that names an item ("/<item number>") is folded into that item, and so
  takes its category. A receipt item has one taxable flag, so a line folds when its flag matches
  the item's, or when it has no flag, as Costco prints its discounts.
- A line that names an item on none of this receipt's lines is a price adjustment of an earlier
  purchase. It takes the description and code of that item on the latest earlier receipt, so the
  item's keywords, or its code, categorize it.
- A credit left negative, such as a coupon taken back on a return, is shared across the positive
  items in proportion to their amounts. A receipt whose credits exceed its items goes to review.
- A discount or fee line of zero, or with no amount, is dropped.
The item identifier (E for food, F, or other) is carried as the item's code. Keywords categorize an
item first; a food item that no keyword matches takes the category set for Costco food (see
ledger/receipt_vendors.py). A folded line keeps its item's code.

Charges: each card tender with an amount is one observed charge. When a receipt has several card
tenders, each one is a charge that covers all items (item_positions None), so allocation scales
each card's share across the same categories. Non-card tenders (shop card, cash, rebates) make no
charge. When one card paid the rest of them, they are offsets of its charge: the items keep their
full price, and each tender is a line named by its description, such as "2% REBATE", which the
keyword list categorizes. A card tender with no amount sends the receipt to review. A card number
with no readable last four digits, or only zeros, as on a return, names no card: its charge has an
unknown payer. Each charge may post from the purchase date up to five days later. A receipt that
totals zero, such as an even exchange, moved no money and yields no receipt.

Payees: Costco or COST CO, except P2P payees (Zelle, Venmo, PayPal, Cash App).
"""

import functools
import json
import re
from collections.abc import Mapping
from dataclasses import dataclass, replace
from datetime import date, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from typing import Any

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
from omsync.receipts.vendor import BaseVendor

VENDOR_KEY = "costco"
FOLDER = "COSTCO"  # under the data directory's receipts folder
CHARGE_WINDOW_DAYS = 5  # warehouse charges post within five days of purchase
ONLINE_CHARGE_WINDOW_DAYS = 14  # Costco.com charges post when shipped
ONLINE_PREFIX = "online-"

TAXABLE_FLAGS = frozenset({"A", "B", "C", "D", "Y", "T"})
NON_CARD_TENDERS = (
    "SHOP CARD",
    "STORED VALUE CARD",
    "WALLET SHOP CARD",
    "CASH",
    "2% REBATE",
    "CITI REBATE",
    "CITI REWARD",
    "REWARD CERTIFICATE",
    "EXECUTIVE REBATE",
    "GIFT OF MEMBERSHIP",
)
ONLINE_CARD_TENDERS = (
    "VISA",
    "MASTERCARD",
    "MASTER CARD",
    "AMERICAN EXPRESS",
    "AMEX",
    "DISCOVER",
    "DEBIT",
)
IGNORED_ONLINE_PAYMENTS = ("COUPON", "PROMO", "DISCOUNT")
ONLINE_APPLIED_FIELDS = (
    "shopCardAppliedAmount",
    "walletShopCardAppliedAmount",
    "giftOfMembershipAppliedAmount",
)
ONLINE_FEE_FIELDS = (
    ("shippingAndHandling", "Shipping & Handling"),
    ("grocerySurcharge", "Grocery Surcharge"),
    ("frozenSurchargeFee", "Frozen Delivery Fee"),
    ("retailDeliveryFee", "Retail Delivery Fee"),
    ("nonMemberSurchargeAmount", "Non-Member Surcharge"),
)
ONLINE_TAX_FIELDS = (
    "uSTaxTotal1",
    "foreignTaxTotal1",
    "foreignTaxTotal2",
    "foreignTaxTotal3",
    "foreignTaxTotal4",
)
TENDER_AMOUNT_KEYS = ("amountTender", "amount", "tenderAmount", "paymentAmount")
_SLASH_LINK = re.compile(r"^/\s*(\d+)")
_LAST_DIGITS = re.compile(r"\D")


class CostcoParseError(ValueError):
    """A receipt file could not be read. The message names a file or field, never its contents."""


@dataclass
class _Line:
    """One itemArray line. Its amount is signed in the receipt's direction, positive for items."""

    position: int
    description: str
    amount_cents: int
    taxable: bool
    flagged: bool  # the line has a tax flag at all
    quantity: int
    item_number: str
    links_to: str | None
    adjustment: bool  # a discount, fee, or coupon line rather than a product
    code: str | None  # Costco's itemIdentifier, such as E for food


class CostcoVendor(BaseVendor):
    key: str = VENDOR_KEY
    folder: str = FOLDER

    def discover(self, provider_folder: Path) -> list[Path]:
        return sorted(
            path
            for path in provider_folder.rglob("*.json")
            if path.is_file()
            and not path.name.startswith(".")
            and not path.parent.name.startswith(".")
        )

    def parse(self, path: Path, provider_key: str) -> list[Receipt]:
        data = load_receipt_file(path)
        if _is_online_order(data):
            receipt = parse_online_order(data, path.name, account=provider_key)
            return [] if receipt is None else [receipt]
        if _cents(data.get("total"), "total") == 0:
            return []
        # <provider folder>/<year>/<barcode>.json: the price adjustments look at the same provider.
        earlier = _earlier_items(path.parent.parent, receipt_date(data, path.name))
        return [parse_receipt(data, path.name, earlier, account=provider_key)]

    def charges(self, receipt: Receipt) -> ChargeResult:
        if not receipt.items:
            return _insufficient("the receipt lists no items")
        if any(item.amount_cents < 0 for item in receipt.items):
            return _insufficient("a discount or credit line names no item on the receipt")
        cards = [
            (index, tender) for index, tender in enumerate(receipt.tenders) if tender.kind == "card"
        ]
        if not cards:
            return ChargeResult("no_card", reason="paid without a card")

        if receipt.receipt_id.startswith(ONLINE_PREFIX) or receipt.ship_dates:
            latest = max((receipt.purchased_on, *receipt.ship_dates))
            window_end = latest + timedelta(days=ONLINE_CHARGE_WINDOW_DAYS)
        else:
            window_end = receipt.purchased_on + timedelta(days=CHARGE_WINDOW_DAYS)
        charges: list[Charge] = []
        for index, tender in cards:
            if tender.amount_cents is None:
                return _insufficient("a card tender has no amount")
            if tender.amount_cents == 0:
                continue
            paid = abs(tender.amount_cents)
            charges.append(
                Charge(
                    receipt_key=charge_key(VENDOR_KEY, receipt.receipt_id, index),
                    amount_cents=paid if receipt.is_refund else -paid,
                    window_start=receipt.purchased_on,
                    window_end=window_end,
                    card_last4=tender.last4,
                    item_positions=None,
                    observed=True,
                )
            )
        if not charges:
            return _insufficient("the card tenders add up to nothing")
        if len(charges) == 1:
            charges = [replace(charges[0], offsets=_offsets(receipt))]
        return ChargeResult("observed", tuple(charges))

    def receipt_url(self, receipt_id: str) -> str | None:
        if receipt_id.startswith(ONLINE_PREFIX):
            order_number = receipt_id.removeprefix(ONLINE_PREFIX)
            return f"https://www.costco.com/OrderDetailPrintView?orderId={order_number}"
        return None

    def receipt_label(self, receipt_id: str) -> str:
        if receipt_id.startswith(ONLINE_PREFIX):
            order_number = receipt_id.removeprefix(ONLINE_PREFIX)
            return f"Costco.com order {order_number}"
        return f"Costco receipt {receipt_id}"


def _offsets(receipt: Receipt) -> tuple[Offset, ...]:
    """The receipt's non-card payments, as offsets of its one card charge. None unless every
    payment has an amount and the payments add up to the total, so the items' full price is
    known."""
    others = [t for t in receipt.tenders if t.kind != "card" and t.amount_cents != 0]
    if not others or any(t.amount_cents is None for t in receipt.tenders):
        return ()
    if sum(t.amount_cents or 0 for t in receipt.tenders) != receipt.total_cents:
        return ()
    return tuple(Offset(t.kind, t.amount_cents or 0) for t in others)


def load_receipt_file(path: Path) -> dict[str, Any]:
    """Read one receipt file as a JSON object, with numbers as Decimal.

    Malformed JSON raises CostcoParseError with no part of the file in the message. The decode
    error is raised outside its except block, so it is not chained to the message.
    """
    text: str | None
    try:
        text = path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        text = None
    data: object = None
    if text is not None:
        try:
            data = json.loads(text, parse_float=Decimal, parse_int=Decimal)
        except json.JSONDecodeError:
            data = None
    if not isinstance(data, dict):
        raise CostcoParseError(f"{path.name} is not a readable receipt object")
    return data


def parse_receipt(
    data: dict[str, Any],
    name: str = "receipt",
    earlier: Mapping[str, tuple[str, str | None]] | None = None,
    *,
    account: str,
) -> Receipt:
    """Build the engine's Receipt from one Costco receipt object. earlier maps an item number to
    its description and code on an earlier receipt, for price adjustments. Raises
    CostcoParseError."""
    barcode = _text(data.get("transactionBarcode"))
    if not barcode:
        raise CostcoParseError(f"{name} has no transactionBarcode")
    purchased_on = receipt_date(data, name)
    total = _cents(data.get("total"), "total")
    is_refund = total < 0
    sign = -1 if is_refund else 1
    tax = _cents(data.get("taxes") or 0, "taxes")
    if is_refund:
        tax = abs(tax)  # a return's tax is positive here; the charge's sign carries the refund
    return make_receipt(
        vendor_key=VENDOR_KEY,
        receipt_id=barcode,
        purchased_on=purchased_on,
        account=account,
        items=_items(data.get("itemArray"), sign, earlier or {}),
        tax_cents=tax,
        total_cents=total,
        tenders=_tenders(data.get("tenderArray")),
        is_refund=is_refund,
    )


def receipt_date(data: dict[str, Any], name: str = "receipt") -> date:
    """The local date of the purchase: transactionDate, else the date part of transactionDateTime.

    The local date is kept as written. It is never converted to UTC.
    """
    day = _text(data.get("transactionDate"))
    if day:
        return _timestamp(day, "%Y-%m-%d", f"{name} transactionDate").date()
    moment = _text(data.get("transactionDateTime"))
    if moment:
        return _timestamp(moment, "%Y-%m-%dT%H:%M:%S", f"{name} transactionDateTime").date()
    raise CostcoParseError(f"{name} has no transactionDate")


def item_description(item: dict[str, Any]) -> str:
    """The item's two description fields, joined with single spaces."""
    parts = [_text(item.get(key)) for key in ("itemDescription01", "itemDescription02")]
    return " ".join(" ".join(part for part in parts if part).split())


def extract_slash_item_number(item: dict[str, Any]) -> str | None:
    """The item number a discount or fee line names, from "/<number>", or None. "/0" names no
    item, and Costco writes it in one field while the other names the item."""
    for key in ("frenchItemDescription1", "itemDescription01"):
        match = _SLASH_LINK.match(_text(item.get(key)))
        if match and match.group(1).strip("0"):
            return match.group(1)
    return None


def is_taxable(tax_flag: Any) -> bool:
    return _text(tax_flag).upper() in TAXABLE_FLAGS


def last_four(display_number: Any) -> str | None:
    """The last four digits of a card number as the receipt displays it, or None. Zeros stand in
    for a number the receipt does not show."""
    digits = _LAST_DIGITS.sub("", _text(display_number))
    if len(digits) < 4 or not digits.strip("0"):
        return None
    return digits[-4:]


def _items(
    raw_items: Any, sign: int, earlier: Mapping[str, tuple[str, str | None]]
) -> tuple[ReceiptItem, ...]:
    lines = _without_voids(_lines(raw_items, sign))
    first_by_number: dict[str, _Line] = {}
    for line in lines:
        if not line.adjustment and line.item_number:
            first_by_number.setdefault(line.item_number, line)

    kept: list[_Line] = []
    for line in lines:
        target = first_by_number.get(line.links_to) if line.links_to is not None else None
        if target is not None and (target.taxable == line.taxable or not line.flagged):
            target.amount_cents += line.amount_cents
            continue
        if target is None and line.links_to in earlier:
            line.description, line.code = earlier[line.links_to]
        if line.adjustment and line.amount_cents == 0:
            continue
        kept.append(line)
    _share_credits(kept)
    return tuple(
        ReceiptItem(
            position=line.position,
            description=line.description,
            amount_cents=line.amount_cents,
            taxable=line.taxable,
            quantity=line.quantity,
            code=line.code,
        )
        for line in kept
    )


def _without_voids(lines: list[_Line]) -> list[_Line]:
    """The lines without each pair of product lines of one item number that cancel."""
    voided: set[int] = set()
    open_lines: dict[tuple[str, int], list[_Line]] = {}
    for line in lines:
        if line.adjustment or not line.item_number:
            continue
        partners = open_lines.get((line.item_number, -line.amount_cents))
        if partners:
            voided.update({partners.pop().position, line.position})
        else:
            open_lines.setdefault((line.item_number, line.amount_cents), []).append(line)
    return [line for line in lines if line.position not in voided]


def _share_credits(lines: list[_Line]) -> None:
    """Share each negative line across the positive lines by amount, in place. The largest
    remainders take the leftover cents, so the shares add up to the credit exactly. Nothing changes
    when the credits are larger than the positive lines."""
    credit_lines = [line for line in lines if line.amount_cents < 0]
    items = [line for line in lines if line.amount_cents > 0]
    total = sum(line.amount_cents for line in items)
    credit = -sum(line.amount_cents for line in credit_lines)
    if not credit_lines or not items or credit > total:
        return
    shares = [line.amount_cents * credit // total for line in items]
    by_remainder = sorted(
        range(len(items)),
        key=lambda i: (-(items[i].amount_cents * credit % total), items[i].position),
    )
    for i in by_remainder[: credit - sum(shares)]:
        shares[i] += 1
    for line, share in zip(items, shares, strict=True):
        line.amount_cents -= share
    for line in credit_lines:
        lines.remove(line)


def _lines(raw_items: Any, sign: int) -> list[_Line]:
    rows = _list(raw_items, "itemArray")
    lines: list[_Line] = []
    for position, raw in enumerate(rows, start=1):
        if not isinstance(raw, dict):
            raise CostcoParseError(f"item {position} is not an object")
        adjustment = _is_adjustment(raw)
        amount = raw.get("amount")
        cents = 0 if amount is None and adjustment else _cents(amount, f"item {position} amount")
        lines.append(
            _Line(
                position=position,
                description=item_description(raw),
                amount_cents=sign * cents,
                taxable=is_taxable(raw.get("taxFlag")),
                flagged=bool(_text(raw.get("taxFlag"))),
                quantity=_quantity(raw.get("unit")),
                item_number=_text(raw.get("itemNumber")),
                links_to=extract_slash_item_number(raw),
                adjustment=adjustment,
                code=_text(raw.get("itemIdentifier")) or None,
            )
        )
    return lines


def _is_adjustment(raw: dict[str, Any]) -> bool:
    """Whether a line is a discount, fee, or coupon: its description starts with "/", or with
    "CPN/" for a coupon."""
    texts = [_text(raw.get(key)) for key in ("frenchItemDescription1", "itemDescription01")]
    return any(text.startswith(("/", "CPN/")) for text in texts)


def _earlier_items(root: Path, before: date) -> dict[str, tuple[str, str | None]]:
    """Each item number's description and code on the latest receipt under root dated before
    `before`."""
    latest: dict[str, tuple[date, str, str | None]] = {}
    for day, number, description, code in _product_lines(root, _folder_state(root)):
        if day < before and (number not in latest or latest[number][0] < day):
            latest[number] = (day, description, code)
    return {number: (description, code) for number, (_day, description, code) in latest.items()}


def _folder_state(root: Path) -> tuple[tuple[str, int], ...]:
    """The receipt files under root and their modification times, so a change reads them again."""
    if not root.exists():
        return ()
    return tuple(
        (str(path), path.stat().st_mtime_ns)
        for path in sorted(root.rglob("*.json"))
        if path.is_file() and not path.name.startswith(".") and not path.parent.name.startswith(".")
    )


def _is_online_order(data: Mapping[str, Any]) -> bool:
    return bool(data.get("orderNumber")) and not data.get("transactionBarcode")


def parse_online_order(
    data: dict[str, Any],
    name: str = "order",
    *,
    account: str,
) -> Receipt | None:
    """Build a Receipt from a Costco.com getOrderDetails object, or None for cancelled/$0 orders."""
    order_number = _text(data.get("orderNumber"))
    if not order_number:
        raise CostcoParseError(f"{name} has no orderNumber")
    if _text(data.get("status")).upper() == "CANCELLED":
        return None
    card_due = _cents(data.get("orderTotal") or 0, "orderTotal")
    applied = sum(_cents(data.get(field) or 0, field) for field in ONLINE_APPLIED_FIELDS)
    if card_due == 0 and applied == 0:
        return None
    is_refund = card_due < 0
    total = card_due - abs(applied) if is_refund else card_due + abs(applied)
    purchased_on = _online_order_date(data, name)
    tax = sum(_cents(data.get(field) or 0, field) for field in ONLINE_TAX_FIELDS)
    if is_refund:
        tax = abs(tax)
    items, ship_dates = _online_items_and_ships(data, tax)
    if sum(item.amount_cents for item in items) + tax != abs(total):
        raise CostcoParseError(f"{name} items and tax do not match the order total")
    return make_receipt(
        vendor_key=VENDOR_KEY,
        receipt_id=f"{ONLINE_PREFIX}{order_number}",
        purchased_on=purchased_on,
        account=account,
        items=items,
        tax_cents=tax,
        total_cents=total,
        tenders=_online_tenders(data, name),
        is_refund=is_refund,
        ship_dates=ship_dates,
    )


def _online_order_date(data: Mapping[str, Any], name: str) -> date:
    raw = _text(data.get("orderPlacedDate") or data.get("orderedDate"))
    if len(raw) >= 10:
        return _timestamp(raw[:10], "%Y-%m-%d", f"{name} orderPlacedDate").date()
    raise CostcoParseError(f"{name} has no orderPlacedDate")


def _online_items_and_ships(
    data: Mapping[str, Any], tax_cents: int
) -> tuple[tuple[ReceiptItem, ...], tuple[date, ...]]:
    merch: list[_Line] = []
    fee_lines: list[_Line] = []
    ship_days: set[date] = set()
    position = 1

    for raw in _online_raw_items(data):
        ship_days.update(_item_ship_dates(raw))
        if _is_cancelled_online_item(raw):
            continue
        amount = _online_item_cents(raw, position)
        if amount == 0:
            continue
        line = _Line(
            position=position,
            description=_text(raw.get("itemDescription")) or "Costco.com item",
            amount_cents=amount,
            taxable=tax_cents > 0 and not bool(raw.get("isFeeItem")),
            flagged=True,
            quantity=_quantity(raw.get("quantity")),
            item_number=_text(raw.get("itemNumber")),
            links_to=None,
            adjustment=False,
            code=None,
        )
        (fee_lines if raw.get("isFeeItem") else merch).append(line)
        position += 1

    discount = abs(_cents(data.get("discountAmount") or 0, "discountAmount"))
    if discount > 0 and merch:
        merch.append(
            _Line(
                position=position,
                description="Discount",
                amount_cents=-discount,
                taxable=False,
                flagged=False,
                quantity=1,
                item_number="",
                links_to=None,
                adjustment=True,
                code=None,
            )
        )
        position += 1
        _share_credits(merch)

    for field, label in ONLINE_FEE_FIELDS:
        fee_cents = _cents(data.get(field) or 0, field)
        if fee_cents > 0 and not _already_has_fee(fee_lines, label, fee_cents):
            fee_lines.append(
                _Line(
                    position=position,
                    description=label,
                    amount_cents=fee_cents,
                    taxable=False,
                    flagged=False,
                    quantity=1,
                    item_number="",
                    links_to=None,
                    adjustment=False,
                    code=None,
                )
            )
            position += 1

    all_lines = [*merch, *fee_lines]

    items = tuple(
        ReceiptItem(
            position=idx,
            description=line.description,
            amount_cents=line.amount_cents,
            taxable=line.taxable,
            quantity=line.quantity,
            code=line.code,
        )
        for idx, line in enumerate(all_lines, start=1)
    )
    return items, tuple(sorted(ship_days))


def _online_raw_items(data: Mapping[str, Any]) -> list[dict[str, Any]]:
    rows = [
        raw
        for dest in _list(data.get("shipToAddress"), "shipToAddress")
        if isinstance(dest, dict)
        for raw in _list(dest.get("orderLineItems"), "orderLineItems")
        if isinstance(raw, dict)
    ]
    if rows:
        return rows
    return [
        raw for raw in _list(data.get("orderLineItems"), "orderLineItems") if isinstance(raw, dict)
    ]


def _is_cancelled_online_item(raw: Mapping[str, Any]) -> bool:
    if _text(raw.get("orderStatus")).upper() == "CANCELLED":
        return True
    ordered = _quantity(raw.get("quantity"))
    status = raw.get("itemStatus")
    if not isinstance(status, Mapping):
        return False
    cancelled_entries = status.get("cancelled")
    if not isinstance(cancelled_entries, list) or not cancelled_entries:
        return False
    cancelled_qty = sum(
        int(entry.get("quantity") or 0) for entry in cancelled_entries if isinstance(entry, Mapping)
    )
    return cancelled_qty >= ordered


def _online_item_cents(raw: Mapping[str, Any], position: int) -> int:
    total = raw.get("merchandiseTotalAmount")
    if total is not None and total != "":
        return _cents(total, f"item {position} merchandiseTotalAmount")
    price = raw.get("price")
    if price is not None and price != "":
        return _cents(price, f"item {position} price") * _quantity(raw.get("quantity"))
    return 0


def _already_has_fee(fee_lines: list[_Line], label: str, amount_cents: int) -> bool:
    return any(
        line.amount_cents == amount_cents and label.lower() in line.description.lower()
        for line in fee_lines
    )


def _item_ship_dates(raw: Mapping[str, Any]) -> list[date]:
    found: list[date] = []
    for shipment in _list(raw.get("shipment"), "shipment"):
        if isinstance(shipment, Mapping):
            day = _try_iso_date(shipment.get("shippedDate"))
            if day is not None:
                found.append(day)
    status = raw.get("itemStatus")
    if isinstance(status, Mapping):
        for entry in _list(status.get("shipped"), "shipped"):
            if isinstance(entry, Mapping):
                day = _try_iso_date(entry.get("transactionDate"))
                if day is not None:
                    found.append(day)
    return found


def _try_iso_date(value: Any) -> date | None:
    text = _text(value)
    if len(text) < 10 or text.startswith("0001-01-01"):
        return None
    try:
        return datetime.strptime(text[:10], "%Y-%m-%d").date()
    except ValueError:
        return None


def _online_tenders(data: Mapping[str, Any], name: str = "order") -> tuple[Tender, ...]:
    tenders: list[Tender] = []
    for raw in _list(data.get("orderPayment"), "orderPayment"):
        if not isinstance(raw, Mapping):
            continue
        ptype = _text(raw.get("paymentType")).upper()
        if any(word in ptype for word in IGNORED_ONLINE_PAYMENTS):
            continue
        amount = raw.get("totalCharged")
        cents = _cents(amount, "orderPayment totalCharged") if amount not in (None, "") else None
        if cents == 0:
            continue
        if _is_non_card(ptype) or bool(raw.get("isGOMPayment")):
            tenders.append(Tender(kind=ptype or "OTHER", last4=None, amount_cents=cents))
        elif _is_online_card(ptype):
            tenders.append(
                Tender(kind="card", last4=last_four(raw.get("cardNumber")), amount_cents=cents)
            )
        else:
            raise CostcoParseError(f"{name} has an unknown paymentType")
    return tuple(tenders)


def _is_online_card(ptype: str) -> bool:
    return any(network in ptype for network in ONLINE_CARD_TENDERS)


@functools.lru_cache(maxsize=4)
def _product_lines(
    root: Path, state: tuple[tuple[str, int], ...]
) -> tuple[tuple[date, str, str, str | None], ...]:
    """(purchase date, item number, description, code) for every product line of every readable
    receipt in state. A file that cannot be read is left out here, and parse reports it."""
    found: list[tuple[date, str, str, str | None]] = []
    for path_text, _mtime in state:
        path = Path(path_text)
        try:
            data = load_receipt_file(path)
            if _is_online_order(data):
                continue
            day = receipt_date(data, path.name)
            rows = _list(data.get("itemArray"), "itemArray")
        except CostcoParseError:
            continue
        for raw in rows:
            if isinstance(raw, dict) and not _is_adjustment(raw):
                number = _text(raw.get("itemNumber"))
                if number:
                    code = _text(raw.get("itemIdentifier")) or None
                    found.append((day, number, item_description(raw), code))
    return tuple(found)


def _tenders(raw_tenders: Any) -> tuple[Tender, ...]:
    tenders: list[Tender] = []
    for raw in _list(raw_tenders, "tenderArray"):
        if not isinstance(raw, dict):
            raise CostcoParseError("a tender is not an object")
        description = _text(raw.get("tenderDescription")).upper()
        kind = description if _is_non_card(description) else "card"
        tenders.append(
            Tender(
                kind=kind,
                last4=last_four(raw.get("displayAccountNumber")),
                amount_cents=_tender_amount(raw),
            )
        )
    return tuple(tenders)


def _tender_amount(raw: dict[str, Any]) -> int | None:
    for key in TENDER_AMOUNT_KEYS:
        value = raw.get(key)
        if value is not None and value != "":
            return _cents(value, "tender amount")
    return None


def _is_non_card(description: str) -> bool:
    return any(keyword in description for keyword in NON_CARD_TENDERS)


def _quantity(value: Any) -> int:
    """A whole-number unit count of at least one, or 1 when the unit is anything else."""
    if isinstance(value, Decimal) and value == value.to_integral_value() and value >= 1:
        return int(value)
    return 1


def _list(value: Any, field: str) -> list[Any]:
    if value is None:
        return []
    if not isinstance(value, list):
        raise CostcoParseError(f"{field} is not a list")
    return value


def _cents(value: Any, field: str) -> int:
    try:
        return money.to_cents(value)
    except (TypeError, ValueError):
        raise CostcoParseError(f"{field} is not an amount") from None


def _timestamp(text: str, pattern: str, field: str) -> datetime:
    try:
        return datetime.strptime(text, pattern)
    except ValueError:
        raise CostcoParseError(f"{field} is not in the expected format") from None


def _text(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, Decimal) and value == value.to_integral_value():
        return str(int(value))
    return str(value).strip()


def _insufficient(reason: str) -> ChargeResult:
    return ChargeResult("insufficient", reason=reason)
