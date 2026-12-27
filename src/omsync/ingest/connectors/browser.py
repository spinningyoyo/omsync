"""Launching a clean Chrome window for human-driven extension sync."""

import os
import platform
import subprocess
from pathlib import Path

from omsync.ingest.connectors.base import ConnectorError


class BrowserError(ConnectorError):
    """Chrome could not be started. The message names the fix and holds no secrets."""


def chrome_binary() -> str:
    """Where Chrome is on this machine. On Windows, the first install that exists, else the
    system-wide path."""
    sysname = platform.system().lower()
    if "darwin" in sysname:
        return "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    if "windows" not in sysname:
        return "google-chrome"
    roots = [os.environ.get(name) for name in ("PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA")]
    candidates = [
        Path(root) / "Google" / "Chrome" / "Application" / "chrome.exe" for root in roots if root
    ]
    found = next((path for path in candidates if path.exists()), None)
    return str(found) if found else r"C:\Program Files\Google\Chrome\Application\chrome.exe"


def open_clean_chrome(url: str, *, profile_dir: Path | None = None) -> subprocess.Popen[bytes]:
    """Open url in a normal Chrome window with no debugging flags or Selenium.

    When profile_dir is None, uses the user's default Chrome profile. Otherwise uses profile_dir
    as --user-data-dir.
    """
    if profile_dir is None:
        sysname = platform.system().lower()
        cmd = (
            ["/usr/bin/open", "-a", "Google Chrome", url]
            if "darwin" in sysname
            else [chrome_binary(), url]
        )
    else:
        profile_dir.mkdir(parents=True, exist_ok=True)
        (profile_dir / "DevToolsActivePort").unlink(missing_ok=True)
        cmd = [
            chrome_binary(),
            f"--user-data-dir={profile_dir}",
            "--no-first-run",
            "--no-default-browser-check",
            url,
        ]
    try:
        return subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except OSError:
        raise BrowserError("Chrome could not be started; is it installed?") from None
