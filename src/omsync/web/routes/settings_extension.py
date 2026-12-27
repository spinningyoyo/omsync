"""Data sync Chrome extension pairing and Chrome window profile controls."""

from dataclasses import replace
from datetime import UTC, datetime
from typing import Annotated

from fastapi import APIRouter, Form, Request, Response
from fastapi.responses import HTMLResponse

from omsync.core.extension_auth import issue_token, revoke_token, token_info
from omsync.core.extension_bundle import (
    ExtensionCompatibility,
    open_folder_in_os,
    sync_extension_dir,
)
from omsync.core.settings import EXTENSION_BROWSER_PROFILE_CHOICES, update_settings
from omsync.web.fragments import render_block

router = APIRouter()
PATH = "/settings/sync/extension"
FRAGMENTS = "settings/provider_fragments.html"


def extension_seen_label(request: Request) -> str:
    """Human-readable recency of the last authenticated call from the Chrome extension."""
    seen: datetime | None = getattr(request.app.state, "extension_last_seen", None)
    if seen is None:
        return ""
    diff = max(0, int((datetime.now(UTC) - seen).total_seconds()))
    if diff < 60:
        return "Active just now"
    minutes = diff // 60
    if minutes < 60:
        return f"Active {minutes}m ago"
    hours = minutes // 60
    if hours < 24:
        return f"Active {hours}h ago"
    return f"Active {hours // 24}d ago"


def extension_compat_state(request: Request) -> ExtensionCompatibility | None:
    """Latest observed extension version compatibility, if the extension has contacted omsync."""
    compat = getattr(request.app.state, "extension_compat", None)
    return compat if isinstance(compat, ExtensionCompatibility) else None


def extension_folder_path(request: Request) -> str:
    """Return the synced local extension directory path, or empty string in demo mode."""
    if getattr(request.app.state, "demo", None) is not None:
        return ""
    synced = sync_extension_dir(request.app.state.settings)
    return str(synced) if synced is not None else ""


@router.get(f"{PATH}/status", response_model=None)
def extension_pairing_status(request: Request) -> Response:
    """Return 204 while waiting for the extension to pair, or the updated panel once connected."""
    token = token_info(request.app.state.settings)
    seen = extension_seen_label(request)
    if token is None or (not token.paired_at and not seen):
        return Response(status_code=204)
    return _panel_reply(request, message="Chrome extension connected.")


@router.post(f"{PATH}/token", response_class=HTMLResponse)
def generate_extension_token(request: Request) -> HTMLResponse:
    """Issue a new pairing code for the Chrome extension, shown once in the popover."""
    settings = request.app.state.settings
    raw_token = issue_token(settings)
    request.app.state.extension_last_seen = None
    request.app.state.extension_compat = None
    return _panel_reply(
        request,
        raw_token=raw_token,
        message="Copy this pairing code into the omsync Chrome extension. It is shown only once.",
    )


@router.post(f"{PATH}/revoke", response_class=HTMLResponse)
def revoke_extension_token(request: Request) -> HTMLResponse:
    """Revoke the active Chrome extension pairing code."""
    revoke_token(request.app.state.settings)
    request.app.state.extension_last_seen = None
    request.app.state.extension_compat = None
    return _panel_reply(request, message="Pairing code revoked.")


@router.post(f"{PATH}/open-folder", response_class=HTMLResponse)
def open_extension_folder(request: Request) -> HTMLResponse:
    """Sync the bundled extension folder if needed and reveal it in Finder or Explorer."""
    synced = sync_extension_dir(request.app.state.settings)
    if synced is None or not open_folder_in_os(synced):
        return _panel_reply(
            request,
            status=422,
            message="Could not open the folder automatically. Copy the path below instead.",
            error=True,
        )
    return _panel_reply(
        request,
        message="Opened the extension folder. Choose it with Load unpacked in Chrome.",
    )


@router.post(f"{PATH}/profile", response_class=HTMLResponse)
def set_extension_profile(
    request: Request,
    browser_profile: Annotated[str, Form()] = "default",
) -> HTMLResponse:
    """Save which Chrome profile opens when launching a bank or store from omsync."""
    choice = browser_profile.strip().lower()
    if choice not in EXTENSION_BROWSER_PROFILE_CHOICES:
        return _panel_reply(
            request,
            status=422,
            message="Choose either default or omsync for the Chrome window.",
            error=True,
        )
    settings = request.app.state.settings
    try:
        update_settings(
            {"extension_browser_profile": choice},
            config_path=settings.config_source,
        )
    except ValueError as exc:
        return _panel_reply(request, status=422, message=str(exc), error=True)
    request.app.state.settings = replace(settings, extension_browser_profile=choice)
    label = "Your usual Chrome profile" if choice == "default" else "Separate omsync profile"
    return _panel_reply(request, message=f"Chrome window set to {label}.")


def _panel_reply(
    request: Request,
    *,
    raw_token: str = "",
    message: str = "",
    error: bool = False,
    status: int = 200,
) -> HTMLResponse:
    settings = request.app.state.settings
    return render_block(
        request,
        FRAGMENTS,
        "frag_extension_panel",
        status=status,
        extension_token=token_info(settings),
        extension_profile=settings.extension_browser_profile,
        extension_seen=extension_seen_label(request),
        extension_compat=extension_compat_state(request),
        extension_dir=extension_folder_path(request),
        extension_new_token=raw_token,
        message=message,
        error=error,
    )
