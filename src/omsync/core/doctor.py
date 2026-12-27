"""The checks `omsync doctor` runs, as data. The CLI prints them, and the Settings About page lists
them, so the two never disagree.

Nothing here writes, and nothing here imports the CLI or the web layer.
"""

import os
from dataclasses import dataclass
from pathlib import Path

from omsync.core.settings import Settings, resolve_config_path


@dataclass(frozen=True)
class Check:
    name: str
    ok: bool
    message: str

    def render(self) -> str:
        """The line `omsync doctor` prints for this check."""
        if self.ok:
            return f"OK   {self.name}: {self.message}"
        return f"MISSING {self.name}: {self.message}"


def run_checks(settings: Settings) -> list[Check]:
    """Every check, in the order `omsync doctor` prints them. Read-only."""
    return [_config_check(settings), _data_dir_check(settings)]


def _config_check(settings: Settings) -> Check:
    if settings.config_source is None:
        looked_at = resolve_config_path()
        return Check("config file", True, f"none at {looked_at}, using defaults")
    return Check("config file", True, str(settings.config_source))


def _data_dir_check(settings: Settings) -> Check:
    path: Path = settings.data_dir
    if not path.is_dir():
        return Check("data dir", False, f"{path} does not exist; run mkdir -p {path}")
    if not os.access(path, os.W_OK):
        return Check("data dir", False, f"{path} is not writable; check its permissions")
    return Check("data dir", True, f"{path} exists and is writable")
