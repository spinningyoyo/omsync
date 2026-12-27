"""The wizard that adds a receipt provider.

Guides setting up a receipt provider: its store and its display name. The provider's key is made
from its name.
"""

from dataclasses import dataclass
from typing import Annotated
from uuid import uuid4

from fastapi import APIRouter, Depends, Form, Request
from fastapi.responses import HTMLResponse, Response
from sqlalchemy.orm import Session

from omsync.ingest.connectors.config import ProviderError
from omsync.ledger.models import ProviderKind
from omsync.receipts.connectors.registry import registered_connectors
from omsync.sync.providers import create_provider, new_provider_key
from omsync.web.deps import get_db
from omsync.web.fragments import render_block
from omsync.web.routes.shell import shell_context
from omsync.web.settings_views import SETTINGS_NAV

router = APIRouter()
DbSession = Annotated[Session, Depends(get_db)]
PAGE = "pages/settings_vendor_wizard.html"
FRAGMENTS = "settings/vendor_wizard_fragments.html"
PROVIDERS_PATH = "/settings/sync"
WIZARD = "/settings/sync/new/receipt"
MAX_FORM_VALUE = 200


@dataclass(frozen=True)
class VendorWizardState:
    connector: str = ""
    name: str = ""


@router.get(WIZARD, response_class=HTMLResponse)
def vendor_wizard_page(request: Request, db: DbSession) -> HTMLResponse:
    context = shell_context(request, db, active="", title="Add receipts")
    connectors = registered_connectors()
    state = VendorWizardState(
        connector=connectors[0].key if connectors else "",
        name=connectors[0].label if connectors else "",
    )
    context.update(
        nav=SETTINGS_NAV,
        active_href=PROVIDERS_PATH,
        page_title="Add receipts",
        state=state,
        connectors=connectors,
        form_key=uuid4().hex,
        message="",
    )
    return request.app.state.templates.TemplateResponse(request, PAGE, context)


@router.post(f"{WIZARD}/connector", response_class=HTMLResponse)
def choose_connector(
    request: Request,
    db: DbSession,
    connector: Annotated[str, Form()] = "",
    name: Annotated[str, Form()] = "",
    idempotency_key: Annotated[str, Form()] = "",
) -> Response:
    """Validate the store and name, then add the receipt provider."""
    key_value = idempotency_key or uuid4().hex
    state = _state(connector, name)
    connectors = registered_connectors()
    chosen = next((c for c in connectors if c.key == state.connector), None)
    if chosen is None:
        return _step(
            request,
            "frag_step_setup",
            422,
            **_setup_context(state, connectors, key_value, "Choose a store from the list."),
        )
    if not state.name:
        return _step(
            request,
            "frag_step_setup",
            422,
            **_setup_context(state, connectors, key_value, "Enter a display name."),
        )
    return _create(request, db, state, idempotency_key=key_value)


def _state(connector: str, name: str) -> VendorWizardState:
    return VendorWizardState(
        connector=connector.strip().lower()[:MAX_FORM_VALUE], name=name.strip()[:MAX_FORM_VALUE]
    )


def _create(
    request: Request,
    db: Session,
    state: VendorWizardState,
    *,
    idempotency_key: str,
) -> Response:
    """Add the provider, with a key made from its name, and go to the Receipts tab."""
    try:
        create_provider(
            db,
            kind=ProviderKind.receipt,
            provider_key=new_provider_key(db, state.name, state.connector),
            provider_name=state.name,
            connector_key=state.connector,
            idempotency_key=idempotency_key,
        )
    except ProviderError as exc:
        return _step(
            request,
            "frag_step_setup",
            422,
            **_setup_context(state, registered_connectors(), idempotency_key, str(exc)),
        )
    return Response(status_code=204, headers={"HX-Redirect": "/settings/sync?tab=receipts"})


def _setup_context(
    state: VendorWizardState,
    connectors: list[object],
    form_key: str,
    message: str = "",
) -> dict[str, object]:
    return {
        "state": state,
        "connectors": connectors,
        "form_key": form_key,
        "message": message,
    }


def _step(
    request: Request,
    block_name: str,
    status: int = 200,
    **context: object,
) -> HTMLResponse:
    return render_block(request, FRAGMENTS, block_name, status=status, **context)
