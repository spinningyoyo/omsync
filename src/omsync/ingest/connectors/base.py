"""The connector protocol: how omsync describes statement and receipt sources.

All bank and receipt connectors now use the omsync Chrome extension (SyncMode.extension)
or local drop folders (SyncMode.folder). ConnectorError and NeedsUserAction messages are
stored in the sync log and shown to you; they must never contain a password, token, or
account number.
"""

from dataclasses import dataclass
from datetime import date
from enum import StrEnum
from pathlib import Path
from typing import Protocol


class SyncMode(StrEnum):
    """How a connector gets data: local drop folder or Chrome extension."""

    folder = "folder"
    extension = "extension"


class ConnectorError(Exception):
    """A connector could not fetch statement files. The message is safe to store and show."""


class NeedsUserAction(ConnectorError):
    """A connector needs you: sign in and sync through the Chrome extension."""


class SyncCancelled(ConnectorError):
    """You cancelled the sync."""

    def __init__(self) -> None:
        super().__init__("you cancelled the sync")


class PartialFetch(ConnectorError):
    """A fetch that got files for some accounts and not for others."""

    def __init__(self, message: str, files: list[Path]) -> None:
        super().__init__(message)
        self.files = files


class Prompt(Protocol):
    """How a sync checks for cancellation or prompts the user."""

    def ask(self, question: str, *, secret: bool = False, digits: int | None = None) -> str: ...

    def confirm(self, question: str, *, button: str) -> bool: ...

    def show(self, message: str, *, image: str | None = None) -> None: ...

    def cancelled(self) -> bool: ...


@dataclass(frozen=True)
class ConnectorAccount:
    """An account to fetch for."""

    account_id: int
    last4: str
    type: str
    statement_account_id: str | None


@dataclass(frozen=True)
class DateRange:
    """The first and last day to fetch, both inclusive."""

    start: date
    end: date

    def __post_init__(self) -> None:
        if self.start > self.end:
            raise ValueError("a date range cannot start after it ends")


class Connector(Protocol):
    """One way of fetching statement files. key is stored in provider; label is shown."""

    key: str
    label: str
    last4_is_statement_id: bool
    sync_mode: SyncMode
    fallback_sign_in_url: str

    def fetch(
        self,
        accounts: list[ConnectorAccount],
        period: DateRange,
        prompt: Prompt,
        dest: Path,
    ) -> list[Path]: ...
