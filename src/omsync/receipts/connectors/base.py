"""Vendor connector protocol and base class for extension-driven receipt acquisition."""

from collections.abc import Mapping
from datetime import date
from pathlib import Path
from typing import ClassVar, Protocol

from omsync.core.settings import Settings
from omsync.ingest.connectors.base import NeedsUserAction, Prompt, SyncMode


class VendorConnectorProtocol(Protocol):
    """The vendor connector protocol."""

    key: str
    label: str
    sync_mode: SyncMode
    sign_in_url: str

    def fetch(
        self,
        settings: Settings,
        prompt: Prompt,
        *,
        provider_key: str,
        held: Mapping[str, Path | None],
        start: date,
        end: date,
    ) -> list[Path]: ...


class VendorConnector:
    """Base class for merchant / vendor receipt connectors backed by the Chrome extension."""

    key: ClassVar[str]
    label: ClassVar[str]
    sync_mode: ClassVar[SyncMode] = SyncMode.extension
    sign_in_url: ClassVar[str] = ""

    def fetch(
        self,
        settings: Settings,
        prompt: Prompt,
        *,
        provider_key: str,
        held: Mapping[str, Path | None],
        start: date,
        end: date,
    ) -> list[Path]:
        raise NeedsUserAction(
            f"{self.label} syncs through the omsync Chrome extension; sign in to "
            f"{self.label} in Chrome and click Sync in the extension."
        )
