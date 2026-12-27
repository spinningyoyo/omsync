"""The Settings root and the About page. Data sync is in settings_providers.py."""

from dataclasses import replace
from typing import Annotated

from fastapi import APIRouter, Depends, Form, Request
from fastapi.responses import HTMLResponse, RedirectResponse
from sqlalchemy.orm import Session

from omsync import __version__
from omsync.core.doctor import run_checks
from omsync.core.settings import update_settings
from omsync.core.updates import (
    UpdateInfo,
    check_for_updates,
    is_dev_checkout,
    read_cached_update,
)
from omsync.web.deps import get_db
from omsync.web.fragments import render_block
from omsync.web.routes.shell import shell_context
from omsync.web.settings_views import SETTINGS_NAV

router = APIRouter()
DbSession = Annotated[Session, Depends(get_db)]
ABOUT_PAGE = "pages/settings_about.html"
ABOUT_FRAGMENTS = "settings/about_fragments.html"
PROVIDERS_PATH = "/settings/sync"
GUIDES_PATH = "/settings/guides"


@router.get("/settings")
def settings_root(request: Request) -> RedirectResponse:
    # The demo has no bank sync to set up, so its Settings opens on the Guides.
    in_demo = getattr(request.app.state, "demo", None) is not None
    return RedirectResponse(GUIDES_PATH if in_demo else PROVIDERS_PATH, status_code=303)


@router.get("/settings/about", response_class=HTMLResponse)
def about_page(request: Request, db: DbSession) -> HTMLResponse:
    settings = request.app.state.settings
    in_demo = request.app.state.demo is not None
    context = shell_context(request, db, active="", title="About")
    context.update(
        nav=SETTINGS_NAV,
        active_href="/settings/about",
        page_title="About",
        version=__version__,
        data_dir=str(settings.data_dir),
        check_updates=settings.check_updates,
        update_info=None if in_demo else read_cached_update(settings, __version__),
        dev_checkout=is_dev_checkout(),
        # The demo runs on a temporary data directory, so the checks for a real ledger do not apply.
        checks=[] if in_demo else run_checks(settings),
    )
    return request.app.state.templates.TemplateResponse(request, ABOUT_PAGE, context)


@router.post("/settings/about/check-update", response_class=HTMLResponse)
def check_update_route(request: Request) -> HTMLResponse:
    """Explicitly check GitHub Releases for a newer omsync version."""
    settings = request.app.state.settings
    info = check_for_updates(settings, __version__, force=True)
    return _updates_reply(request, info)


@router.post("/settings/about/updates-toggle", response_class=HTMLResponse)
def toggle_updates_route(
    request: Request,
    check_updates: Annotated[str, Form()] = "",
) -> HTMLResponse:
    """Save whether omsync checks GitHub Releases automatically in the background."""
    enabled = check_updates.strip().lower() in {"true", "1", "on", "yes"}
    settings = request.app.state.settings
    try:
        update_settings(
            {"check_updates": "true" if enabled else "false"},
            config_path=settings.config_source,
        )
    except ValueError as exc:
        return _updates_reply(
            request,
            read_cached_update(settings, __version__),
            message=str(exc),
            error=True,
            status=422,
        )
    request.app.state.settings = replace(settings, check_updates=enabled)
    status_msg = "Automatic update checks enabled." if enabled else "Automatic update checks off."
    return _updates_reply(
        request,
        read_cached_update(request.app.state.settings, __version__),
        message=status_msg,
    )


def _updates_reply(
    request: Request,
    info: UpdateInfo | None,
    *,
    message: str = "",
    error: bool = False,
    status: int = 200,
) -> HTMLResponse:
    return render_block(
        request,
        ABOUT_FRAGMENTS,
        "frag_about_updates",
        status=status,
        version=__version__,
        check_updates=request.app.state.settings.check_updates,
        update_info=info,
        dev_checkout=is_dev_checkout(),
        message=message,
        error=error,
    )
