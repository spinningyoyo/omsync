"""The Data sync page: every provider, bank or receipts, as a card with inline Sync status,
Edit, and Delete. Adding a provider uses the wizard of its kind (settings_wizard.py for a bank,
settings_vendor_wizard.py for receipts)."""

from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Annotated
from uuid import uuid4

from fastapi import APIRouter, Depends, Form, HTTPException, Request, Response
from fastapi.responses import HTMLResponse
from sqlalchemy.orm import Session

from omsync.core.batch_models import Batch
from omsync.core.batches import CHANGED_ELSEWHERE, BatchError
from omsync.core.extension_auth import token_info
from omsync.ingest.connectors.base import ConnectorError
from omsync.ingest.institutions import provider_group
from omsync.ingest.providers import ProviderSetupError
from omsync.ingest.runs import SyncBusy
from omsync.ingest.sync import SyncResult
from omsync.ledger.accounts_view import update_account
from omsync.ledger.models import ProviderKind, SyncStatus
from omsync.ledger.sync_runs import RecentSync, latest_sync_runs
from omsync.sync.extension import extension_target, launch_extension_browser
from omsync.sync.providers import edit_provider, remove_provider
from omsync.sync.run import plan_sync, sync_one
from omsync.web.accounts_panel import account_groups
from omsync.web.deps import get_db
from omsync.web.fragments import render_block
from omsync.web.routes.extension_api import ExtensionOutcome
from omsync.web.routes.settings_extension import (
    extension_compat_state,
    extension_folder_path,
    extension_seen_label,
)
from omsync.web.routes.settings_wizard import check_files
from omsync.web.routes.shell import shell_context
from omsync.web.settings_views import SETTINGS_NAV, ProviderCardView, providers_summary
from omsync.web.sync_page import all_cards, bank_groups, provider_card, receipt_cards

router = APIRouter()
DbSession = Annotated[Session, Depends(get_db)]
PAGE = "pages/settings_providers.html"
FRAGMENTS = "settings/provider_fragments.html"
PATH = "/settings/sync"
TABS = ("banks", "receipts")


@dataclass(frozen=True)
class ProviderHandoff:
    """Inline sync state rendered inside a provider card."""

    state: str  # "waiting" | "succeeded" | "failed"
    headline: str
    detail: str = ""
    after_run_id: int = 0
    link_key: str = ""


class _NoPrompt:
    """Non-interactive prompt for synchronous drop-folder syncs."""

    def ask(self, question: str, *, secret: bool = False, digits: int | None = None) -> str:
        raise ConnectorError(question)

    def confirm(self, question: str, *, button: str) -> bool:
        return True

    def show(self, message: str, *, image: str | None = None) -> None:
        pass

    def cancelled(self) -> bool:
        return False


@router.get(PATH, response_class=HTMLResponse)
def sync_page(request: Request, db: DbSession, tab: str = "banks") -> HTMLResponse:
    context = shell_context(request, db, active="sync", title="Data sync")
    groups = bank_groups(db)
    receipts = receipt_cards(db)
    settings = request.app.state.settings
    runs = latest_sync_runs(db)
    latest_run_id = max((run.id for run in runs.values()), default=0)
    context.update(
        nav=SETTINGS_NAV,
        active_href=PATH,
        page_title="Data sync",
        summary=providers_summary(all_cards(groups, receipts)),
        groups=groups,
        receipt_cards=receipts,
        extension_token=token_info(settings),
        extension_profile=settings.extension_browser_profile,
        extension_seen=extension_seen_label(request),
        extension_compat=extension_compat_state(request),
        extension_dir=extension_folder_path(request),
        latest_run_id=latest_run_id,
        tab=tab if tab in TABS else "banks",
    )
    return request.app.state.templates.TemplateResponse(request, PAGE, context)


# Syncing a provider from its card


@router.post(f"{PATH}/{{provider_key}}/sync", response_class=HTMLResponse)
def sync_provider_route(request: Request, db: DbSession, provider_key: str) -> HTMLResponse:
    """Sync one provider: extension-backed providers open Chrome and show an inline waiting
    state on the provider card; drop-folder providers import synchronously."""
    try:
        plan = plan_sync(db, provider_key)
    except LookupError:
        raise HTTPException(status_code=404, detail="No such provider") from None
    card = _card(db, provider_key)
    if plan.refusal is not None:
        return _card_reply(
            request,
            card,
            status=422,
            handoff=ProviderHandoff(
                state="failed",
                headline="Cannot sync",
                detail=plan.refusal,
            ),
        )
    if plan.extension_keys:
        target = extension_target(db, provider_key)
        if target is None:
            raise HTTPException(status_code=404, detail="No such provider")
        try:
            launch_extension_browser(request.app.state.settings, target.sign_in_url)
        except ConnectorError as exc:
            return _card_reply(
                request,
                card,
                status=422,
                handoff=ProviderHandoff(
                    state="failed",
                    headline="Could not open Chrome",
                    detail=str(exc),
                ),
            )
        latest = latest_sync_runs(db).get(provider_key)
        request.app.state.extension_handoff = {
            "provider_key": target.provider_key,
            "provider_name": target.name,
            "launched_at": datetime.now(UTC),
        }
        handoff = ProviderHandoff(
            state="waiting",
            headline="Waiting in Chrome…",
            detail="Sign in, then click the omsync extension to sync.",
            after_run_id=latest.id if latest is not None else 0,
        )
        return _card_reply(request, card, handoff=handoff)
    try:
        result = sync_one(
            db,
            request.app.state.settings,
            provider_key=provider_key,
            prompt=_NoPrompt(),
        )
    except SyncBusy as exc:
        return _card_reply(
            request,
            card,
            status=422,
            handoff=ProviderHandoff(
                state="failed",
                headline="Sync busy",
                detail=f"{exc}. Try again when it finishes.",
            ),
        )
    except ConnectorError as exc:
        return _card_reply(
            request,
            card,
            status=422,
            handoff=ProviderHandoff(
                state="failed",
                headline="Sync failed",
                detail=str(exc),
            ),
        )
    return _synced_card_reply(
        request,
        db,
        provider_key=provider_key,
        handoff=_folder_handoff(provider_key, result),
    )


@router.get(f"{PATH}/{{provider_key}}/status", response_model=None)
def sync_status_route(
    request: Request,
    db: DbSession,
    provider_key: str,
    after: int = 0,
) -> Response:
    """Poll whether a newer SyncRun completed for provider_key after `after`. Returns 204 while
    still waiting so htmx leaves the card untouched, or the updated card with inline results."""
    latest = latest_sync_runs(db).get(provider_key)
    if latest is None or latest.id <= after or latest.status is SyncStatus.running:
        return Response(status_code=204)
    outcomes: dict[str, ExtensionOutcome] = getattr(request.app.state, "extension_outcomes", {})
    outcome = outcomes.get(provider_key)
    matched = outcome if outcome is not None and outcome.run_id == latest.id else None
    handoff = _run_handoff(provider_key, latest, matched)
    return _synced_card_reply(request, db, provider_key=provider_key, handoff=handoff)


@router.get(f"{PATH}/{{provider_key}}/card", response_class=HTMLResponse)
def provider_card_route(request: Request, db: DbSession, provider_key: str) -> HTMLResponse:
    """Return a provider's idle card (used when cancelling or dismissing inline sync feedback)."""
    return _card_reply(request, _card(db, provider_key))


@router.get(f"{PATH}/refresh", response_model=None)
def refresh_sync_page_route(request: Request, db: DbSession, since: int = 0) -> Response:
    """Silently refresh Data sync when an extension-first sync finishes while the page is open."""
    runs = latest_sync_runs(db)
    current_max = max((run.id for run in runs.values()), default=0)
    if current_max <= since:
        return Response(status_code=204)
    groups = bank_groups(db)
    receipts = receipt_cards(db)
    return _fragment(
        request,
        "frag_sync_refresh",
        groups=groups,
        receipt_cards=receipts,
        summary=providers_summary(all_cards(groups, receipts)),
        panel=account_groups(db),
        latest_run_id=current_max,
    )


# Editing a provider: its name, and a bank's accounts


@router.post(f"{PATH}/{{provider_key}}/edit", response_class=HTMLResponse)
def edit_route(
    request: Request,
    db: DbSession,
    provider_key: str,
    name: Annotated[str, Form()] = "",
    idempotency_key: Annotated[str, Form()] = "",
    account: Annotated[list[str] | None, Form()] = None,
) -> HTMLResponse:
    """Save a provider's name, and for a bank the accounts it fetches, as one batch. Only the
    accounts checked in the form are kept."""
    card = _card(db, provider_key)
    try:
        batch = edit_provider(
            db,
            request.app.state.settings,
            provider_key=provider_key,
            name=name.strip() or None,
            account_ids=account or [],
            idempotency_key=idempotency_key or uuid4().hex,
        )
    except ProviderSetupError as exc:
        return _failure(request, str(exc), 409 if exc.conflict else 422)
    if batch is None:
        return _fragment(request, "frag_provider_message", message="Nothing changed.", error=False)
    return _saved(request, db, batch, message=f"Saved {name.strip() or card.name}.")


# Linking statement accounts


@router.get(f"{PATH}/{{provider_key}}/link", response_class=HTMLResponse)
def link_accounts_route(request: Request, db: DbSession, provider_key: str) -> HTMLResponse:
    """The wizard's step for linking the statement accounts its files name, for one provider's
    institution. It is shown after a sync could not link an account by itself."""
    found = provider_group(db, provider_key)
    if found is None:
        raise HTTPException(status_code=404, detail="No such provider")
    group, provider = found
    return check_files(
        request,
        db,
        institution=group.key,
        name=group.name,
        connector=provider.connector_key,
        provider=provider.key,
    )


# Renaming an account from the list


@router.post(f"{PATH}/accounts/{{account_id}}/rename", response_class=HTMLResponse)
def rename_account_route(
    request: Request,
    db: DbSession,
    account_id: int,
    name: Annotated[str, Form()] = "",
    idempotency_key: Annotated[str, Form()] = "",
) -> HTMLResponse:
    """Rename an account, as the account page's edit does: one undoable batch that changes only
    the name. A refused name (blank, too long, unchanged) answers 422 in the dialog, and an account
    that changed since the dialog opened answers 409."""
    try:
        batch = update_account(
            db, account_id, name=name, idempotency_key=idempotency_key or uuid4().hex
        )
    except LookupError:
        raise HTTPException(status_code=404, detail="No such account") from None
    except ValueError as exc:
        return _failure(request, str(exc), 422)
    except BatchError:
        return _failure(request, CHANGED_ELSEWHERE, 409)
    return _saved(request, db, batch, message=str((batch.summary or {}).get("label", "Renamed.")))


# Deleting a provider


@router.post(f"{PATH}/{{provider_key}}/delete", response_class=HTMLResponse)
def delete_route(
    request: Request,
    db: DbSession,
    provider_key: str,
    idempotency_key: Annotated[str, Form()] = "",
) -> HTMLResponse:
    """Delete a provider as one batch. A bank's accounts and statements stay, and so do a receipt
    provider's receipts."""
    card = _card(db, provider_key)
    settings = request.app.state.settings
    key = idempotency_key or uuid4().hex
    try:
        batch = remove_provider(db, settings, provider_key=provider_key, idempotency_key=key)
    except ProviderSetupError as exc:
        return _failure(request, str(exc), 409 if exc.conflict else 422)
    return _saved(request, db, batch, message=f"Deleted {card.name}.")


def provider_undo_reply(request: Request, db: Session) -> HTMLResponse:
    """After an undo of a provider batch: the toast, and the lists re-read out of band."""
    return _fragment(
        request,
        "frag_provider_undone",
        message="Undone",
        groups=bank_groups(db),
        receipt_cards=receipt_cards(db),
        panel=account_groups(db),
    )


# Helpers


def _saved(request: Request, db: Session, batch: Batch, *, message: str) -> HTMLResponse:
    return _fragment(
        request,
        "frag_provider_saved",
        groups=bank_groups(db),
        receipt_cards=receipt_cards(db),
        panel=account_groups(db),
        message=message,
        batch_id=batch.id,
    )


def _failure(request: Request, message: str, status: int) -> HTMLResponse:
    return _fragment(request, "frag_provider_message", status=status, message=message, error=True)


def _card_reply(
    request: Request,
    card: ProviderCardView,
    *,
    handoff: ProviderHandoff | None = None,
    status: int = 200,
) -> HTMLResponse:
    return _fragment(
        request,
        "frag_provider_card",
        status=status,
        card=card,
        handoff=handoff,
    )


def _synced_card_reply(
    request: Request,
    db: Session,
    *,
    provider_key: str,
    handoff: ProviderHandoff,
) -> HTMLResponse:
    groups = bank_groups(db)
    receipts = receipt_cards(db)
    runs = latest_sync_runs(db)
    latest_run_id = max((run.id for run in runs.values()), default=0)
    return _fragment(
        request,
        "frag_provider_synced",
        card=_card(db, provider_key),
        handoff=handoff,
        summary=providers_summary(all_cards(groups, receipts)),
        panel=account_groups(db),
        latest_run_id=latest_run_id,
    )


def _bank_counts_detail(
    items_fetched: int,
    created: int,
    joined: int,
    review: int,
    *,
    linked: tuple[str, ...] = (),
) -> str:
    files = "1 file" if items_fetched == 1 else f"{items_fetched} files"
    parts = [files, f"{created} new", f"{joined} matched"]
    if review:
        parts.append(f"{review} to review")
    detail = " · ".join(parts)
    if linked:
        digits = ", ".join(f"••{last4}" for last4 in linked)
        detail += f". Linked {digits}."
    return detail


def _run_handoff(
    provider_key: str,
    run: RecentSync,
    outcome: ExtensionOutcome | None,
) -> ProviderHandoff:
    if run.status is SyncStatus.succeeded:
        if run.kind is ProviderKind.receipt:
            unit = "receipt" if run.items_fetched == 1 else "receipts"
            detail = run.message or f"Synced {run.items_fetched} {unit}."
            return ProviderHandoff(state="succeeded", headline="Synced", detail=detail)
        if outcome is not None:
            detail = _bank_counts_detail(
                outcome.items_fetched,
                outcome.created,
                outcome.joined,
                outcome.review,
                linked=outcome.linked,
            )
            if outcome.message:
                detail = f"{detail} {outcome.message}"
            return ProviderHandoff(
                state="succeeded",
                headline="Synced",
                detail=detail,
                link_key=provider_key if outcome.unlinked else "",
            )
        files = "1 file" if run.items_fetched == 1 else f"{run.items_fetched} files"
        detail = run.message or f"Imported {files}."
        return ProviderHandoff(state="succeeded", headline="Synced", detail=detail)
    headline = "Needs attention" if run.status is SyncStatus.needs_user_action else "Sync failed"
    link_key = provider_key if (outcome is not None and outcome.unlinked) else ""
    return ProviderHandoff(
        state="failed",
        headline=headline,
        detail=run.message or "",
        link_key=link_key,
    )


def _folder_handoff(provider_key: str, result: SyncResult) -> ProviderHandoff:
    if result.status is SyncStatus.succeeded:
        if result.message:
            detail = result.message
        else:
            report_files = result.report.files if result.report is not None else ()
            detail = _bank_counts_detail(
                result.items_fetched,
                sum(item.created for item in report_files),
                sum(item.joined for item in report_files),
                sum(item.review for item in report_files),
                linked=result.linked,
            )
        return ProviderHandoff(
            state="succeeded",
            headline="Synced",
            detail=detail,
            link_key=provider_key if result.unlinked else "",
        )
    headline = "Needs attention" if result.status is SyncStatus.needs_user_action else "Sync failed"
    return ProviderHandoff(
        state="failed",
        headline=headline,
        detail=result.message or "",
        link_key=provider_key if result.unlinked else "",
    )


def _card(db: Session, provider_key: str) -> ProviderCardView:
    try:
        return provider_card(db, provider_key)
    except LookupError:
        raise HTTPException(status_code=404, detail="No such provider") from None


def _fragment(
    request: Request,
    block: str,
    *,
    status: int = 200,
    **context: object,
) -> HTMLResponse:
    return render_block(request, FRAGMENTS, block, status=status, **context)
