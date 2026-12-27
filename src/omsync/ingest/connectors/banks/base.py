"""Base class for bank statement connectors backed by the omsync Chrome extension."""

from pathlib import Path
from typing import ClassVar

from omsync.ingest.connectors.base import (
    ConnectorAccount,
    DateRange,
    NeedsUserAction,
    Prompt,
    SyncMode,
)


class BankConnector:
    """Base descriptor for a bank whose statements are synced via the omsync Chrome extension."""

    key: ClassVar[str]
    label: ClassVar[str]
    display_name: ClassVar[str]
    fallback_sign_in_url: ClassVar[str] = ""
    last4_is_statement_id: ClassVar[bool] = False
    sync_mode: ClassVar[SyncMode] = SyncMode.extension
    statement_suffix: ClassVar[str] = ".ofx"

    def fetch(
        self,
        accounts: list[ConnectorAccount],
        period: DateRange,
        prompt: Prompt,
        dest: Path,
    ) -> list[Path]:
        raise NeedsUserAction(
            f"{self.display_name} syncs through the omsync Chrome extension; sign in to "
            f"{self.display_name} in Chrome and click Sync in the extension."
        )
