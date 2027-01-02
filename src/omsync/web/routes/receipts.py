"""One receipt's page: its lines with their categories, and the transactions it matched.

The register's link menu and Reconcile open it for a vendor with no web page of its own, such as
Costco."""

from dataclasses import dataclass
from datetime import date
from typing import Annotated
from urllib.parse import urlencode

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import HTMLResponse
from sqlalchemy.orm import Session

from omsync.core.settings import Settings
from omsync.receipts.match import MatchOutcome
from omsync.receipts.model import Receipt
from omsync.receipts.service import registered_vendors, run_vendor
from omsync.receipts.triage import (
    RECEIPT_STATUS_OPTIONS,
    receipt_detail,
    summarize_receipt_status,
)
from omsync.receipts.vendors import get_vendor
from omsync.web.deps import get_db
from omsync.web.routes.counterparty import back_href
from omsync.web.routes.shell import shell_context
from omsync.web.row_links import transaction_href

router = APIRouter()
DbSession = Annotated[Session, Depends(get_db)]


@dataclass(frozen=True)
class ReceiptRow:
    vendor_key: str
    vendor_label: str
    account: str
    receipt_id: str
    purchased_on: date
    total_cents: int
    is_refund: bool
    status: str
    status_label: str
    status_tone: str
    status_reason: str
    item_count: int
    item_preview: str
    href: str


def _item_preview(receipt: Receipt) -> tuple[int, str]:
    item_count = len(receipt.items)
    if not item_count:
        return 0, "No items listed"
    preview = ", ".join(item.description for item in receipt.items[:2])
    if item_count > 2:
        preview += f" +{item_count - 2} more"
    return item_count, preview


def _gather_receipt_rows(db: Session, settings: Settings, today: date) -> list[ReceiptRow]:
    rows: list[ReceiptRow] = []
    seen: set[tuple[str, str]] = set()

    for vendor in registered_vendors():
        report = run_vendor(db, settings, vendor.key, today=today)
        if report.match is None:
            continue

        outcomes_by_receipt: dict[str, list[MatchOutcome]] = {}
        receipts_by_id: dict[str, Receipt] = {}

        for outcome in report.match.outcomes:
            outcomes_by_receipt.setdefault(outcome.receipt.receipt_id, []).append(outcome)
            receipts_by_id[outcome.receipt.receipt_id] = outcome.receipt

        for receipt_id, receipt in receipts_by_id.items():
            key = (vendor.key, receipt_id)
            if key in seen:
                continue
            seen.add(key)

            summary = summarize_receipt_status(outcomes_by_receipt.get(receipt_id, ()))
            item_count, preview = _item_preview(receipt)
            total_cents = -receipt.total_cents if receipt.is_refund else receipt.total_cents

            rows.append(
                ReceiptRow(
                    vendor_key=vendor.key,
                    vendor_label=vendor.key.upper(),
                    account=receipt.account,
                    receipt_id=receipt_id,
                    purchased_on=receipt.purchased_on,
                    total_cents=total_cents,
                    is_refund=receipt.is_refund,
                    status=summary.key,
                    status_label=summary.label,
                    status_tone=summary.tone,
                    status_reason=summary.reason_text,
                    item_count=item_count,
                    item_preview=preview,
                    href=f"/receipts/{vendor.key}/{receipt_id}",
                )
            )
    return rows


@dataclass(frozen=True)
class FacetOption:
    label: str
    href: str
    active: bool


@dataclass(frozen=True)
class FacetMenu:
    id: str
    label: str
    trigger_text: str
    options: list[FacetOption]


def _receipts_href(
    *,
    q: str,
    vendor: str,
    account: str,
    year: str,
    status: str,
    sort: str,
) -> str:
    params: list[tuple[str, str]] = []
    if q.strip():
        params.append(("q", q.strip()))
    if vendor and vendor != "all":
        params.append(("vendor", vendor))
    if account and account != "all":
        params.append(("account", account))
    if year and year != "all":
        params.append(("year", year))
    if status and status != "all":
        params.append(("status", status))
    if sort and sort != "date_desc":
        params.append(("sort", sort))
    return "/receipts" + (f"?{urlencode(params)}" if params else "")


def _facet_menu(
    menu_id: str,
    label: str,
    prefix: str,
    current: str,
    choices: list[tuple[str, str]],
    href_for: object,
) -> FacetMenu:
    options = [
        FacetOption(text, href_for(val), current == val)  # type: ignore[operator]
        for val, text in choices
    ]
    current_label = next((text for val, text in choices if val == current), choices[0][1])
    trigger = f"{prefix}: {current_label}" if prefix else current_label
    return FacetMenu(menu_id, label, trigger, options)


@router.get("/receipts", response_class=HTMLResponse)
def receipts_list_page(
    request: Request,
    db: DbSession,
    q: str = "",
    vendor: str = "",
    account: str = "",
    year: str = "",
    status: str = "",
    sort: str = "date_desc",
) -> HTMLResponse:
    settings: Settings = request.app.state.settings
    today = date.today()
    all_rows = _gather_receipt_rows(db, settings, today)

    available_vendors = sorted({r.vendor_key for r in all_rows})
    available_accounts = sorted({r.account for r in all_rows})
    available_years = sorted({str(r.purchased_on.year) for r in all_rows}, reverse=True)

    rows = all_rows
    if vendor and vendor != "all":
        rows = [r for r in rows if r.vendor_key.lower() == vendor.lower()]
    if account and account != "all":
        rows = [r for r in rows if r.account.lower() == account.lower()]
    if year and year != "all":
        rows = [r for r in rows if str(r.purchased_on.year) == year]
    if status and status != "all":
        rows = [r for r in rows if r.status == status]
    if q.strip():
        query = q.strip().lower()
        rows = [
            r
            for r in rows
            if query in r.receipt_id.lower()
            or query in r.item_preview.lower()
            or query in r.account.lower()
            or query in r.vendor_key.lower()
        ]

    if sort == "date_asc":
        rows.sort(key=lambda r: (r.purchased_on, r.receipt_id))
    elif sort == "amount_desc":
        rows.sort(key=lambda r: (r.total_cents, r.purchased_on), reverse=True)
    elif sort == "amount_asc":
        rows.sort(key=lambda r: (r.total_cents, r.purchased_on))
    else:
        sort = "date_desc"
        rows.sort(key=lambda r: (r.purchased_on, r.receipt_id), reverse=True)

    vendor_val = vendor or "all"
    account_val = account or "all"
    year_val = year or "all"
    status_val = status or "all"

    sort_options = [
        ("date_desc", "Newest first"),
        ("date_asc", "Oldest first"),
        ("amount_desc", "Amount: High to low"),
        ("amount_asc", "Amount: Low to high"),
    ]
    status_options = list(RECEIPT_STATUS_OPTIONS)

    def _href(
        *,
        vendor_override: str | None = None,
        account_override: str | None = None,
        year_override: str | None = None,
        status_override: str | None = None,
        sort_override: str | None = None,
    ) -> str:
        return _receipts_href(
            q=q,
            vendor=vendor_val if vendor_override is None else vendor_override,
            account=account_val if account_override is None else account_override,
            year=year_val if year_override is None else year_override,
            status=status_val if status_override is None else status_override,
            sort=sort if sort_override is None else sort_override,
        )

    vendor_choices = [("all", "All"), *((v, v.upper()) for v in available_vendors)]
    account_choices = [("all", "All"), *((a, a) for a in available_accounts)]
    year_choices = [("all", "All"), *((y, y) for y in available_years)]
    status_choices = [("all", "All") if val == "all" else (val, lbl) for val, lbl in status_options]

    facet_menus = [
        _facet_menu(
            "receipt-vendor",
            "Filter by vendor",
            "Vendor",
            vendor_val,
            vendor_choices,
            lambda val: _href(vendor_override=val),
        ),
        _facet_menu(
            "receipt-account",
            "Filter by account",
            "Account",
            account_val,
            account_choices,
            lambda val: _href(account_override=val),
        ),
        _facet_menu(
            "receipt-year",
            "Filter by year",
            "Year",
            year_val,
            year_choices,
            lambda val: _href(year_override=val),
        ),
        _facet_menu(
            "receipt-status",
            "Filter by status",
            "Status",
            status_val,
            status_choices,
            lambda val: _href(status_override=val),
        ),
    ]
    sort_menu = _facet_menu(
        "receipt-sort",
        "Sort by",
        "",
        sort,
        sort_options,
        lambda val: _href(sort_override=val),
    )

    context = shell_context(request, db, active="receipts", title="Receipts")
    context.update(
        rows=rows,
        total_count=len(all_rows),
        filtered_count=len(rows),
        q=q,
        vendor=vendor_val,
        account=account_val,
        year=year_val,
        status=status_val,
        sort=sort,
        facet_menus=facet_menus,
        sort_menu=sort_menu,
        filtered=bool(
            q.strip()
            or vendor_val != "all"
            or account_val != "all"
            or year_val != "all"
            or status_val != "all"
            or sort != "date_desc"
        ),
    )
    return request.app.state.templates.TemplateResponse(
        request, "pages/receipts_list.html", context
    )


@router.get("/receipts/{vendor_key}/{receipt_id}", response_class=HTMLResponse)
def receipt_page(request: Request, db: DbSession, vendor_key: str, receipt_id: str) -> HTMLResponse:
    try:
        vendor = get_vendor(vendor_key)
    except KeyError:
        raise HTTPException(status_code=404, detail="No such receipt vendor") from None
    settings: Settings = request.app.state.settings
    detail = receipt_detail(db, settings, vendor_key, receipt_id, today=date.today())
    if detail is None:
        raise HTTPException(status_code=404, detail="Receipt not found")
    context = shell_context(request, db, active="receipts", title="Receipt")
    context.update(
        title=vendor.receipt_label(receipt_id),
        vendor_key=vendor_key,
        detail=detail,
        sources=[
            {
                "source": source,
                "href": transaction_href(source.account_id, source.posted_on, source.amount_cents),
            }
            for source in detail.sources
        ],
        back_href=back_href(request) or "/receipts",
    )
    return request.app.state.templates.TemplateResponse(request, "pages/receipt.html", context)
