"""Take the screenshots the in-app Guides show, in light and dark, from the demo.

    uv run python scripts/guide-screenshots.py

Starts `omsync serve --demo` on a free port, with OMSYNC_DATA_DIR and OMSYNC_CONFIG in a new
temporary directory so no ledger is touched. It signs in with "Explore the demo" in headless
Chromium via Playwright at 1280 px wide, sets the theme in localStorage, and writes
src/omsync/web/static/img/guides/<name>-light.png and -dark.png for each figure. Then it stops the
server by the process group it created, and removes the temporary directory. Rerun it when the
demo or a guide's figures change; the images are committed, so the guides show them without a run.
"""

import contextlib
import os
import shutil
import signal
import socket
import subprocess
import tempfile
import time
import urllib.request
from dataclasses import dataclass
from datetime import date
from pathlib import Path

from playwright.sync_api import Page, sync_playwright

ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = ROOT / "src" / "omsync" / "web" / "static" / "img" / "guides"
WIDTH = 1280
THEMES = ("light", "dark")
HIDE_SCROLLBARS = (
    "const style = document.createElement('style');"
    "style.textContent = '*::-webkit-scrollbar{display:none!important}"
    "*{scrollbar-width:none!important}';"
    "document.head.appendChild(style);"
)
SETTINGS_CONTENT = 'nav[aria-label="Settings"] + div'


@dataclass(frozen=True)
class Shot:
    """One figure: the page to load, the element to crop to (None for the whole window), the
    window height, and whether the accounts panel is open."""

    name: str
    path: str
    selector: str | None
    height: int = 800
    accounts: bool = False


SHOTS = (
    Shot("tour-home", "/", None, accounts=True),
    Shot("statements-bank-sync", "/settings/sync", SETTINGS_CONTENT),
    Shot(
        "categorize-rules",
        "/settings/categories?tab=rules",
        'section[aria-label="Triage, keywords, and rules"]',
        height=900,
    ),
    Shot(
        "reconcile-page",
        f"/reconcile?start={date.today().year}-01-01&end={date.today()}",
        "main",
        height=600,
    ),
    Shot("plan-budget", "/plan/budget", "main", height=900),
    Shot("recurring-page", "/recurring", "main", height=900),
)


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def start_server(data_dir: Path, port: int, log_path: Path) -> subprocess.Popen[bytes]:
    """Start `omsync serve --demo` in its own process group, with its data in the temporary
    directory. The log is kept there so a failed start can be read."""
    env = {
        **os.environ,
        "OMSYNC_DATA_DIR": str(data_dir),
        "OMSYNC_CONFIG": str(data_dir.parent / "omsync.toml"),
        "OMSYNC_PORT": str(port),
    }
    with log_path.open("w") as log:
        return subprocess.Popen(
            ["uv", "run", "omsync", "serve", "--demo"],
            cwd=ROOT,
            env=env,
            stdout=log,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )


def wait_for_health(
    proc: subprocess.Popen[bytes], base: str, log_path: Path, timeout: float = 240
) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            raise RuntimeError(f"omsync serve exited early:\n{log_path.read_text()[-2000:]}")
        try:
            with urllib.request.urlopen(f"{base}/health", timeout=2) as response:
                if response.status == 200:
                    return
        except OSError:
            pass
        time.sleep(0.5)
    raise RuntimeError(f"omsync serve did not answer /health in {timeout:.0f}s")


def stop_server(proc: subprocess.Popen[bytes]) -> None:
    """Stop the process group that start_server created. Never matches other processes by name."""
    with contextlib.suppress(ProcessLookupError):
        os.killpg(proc.pid, signal.SIGTERM)
    try:
        proc.wait(timeout=20)
    except subprocess.TimeoutExpired:
        os.killpg(proc.pid, signal.SIGKILL)
        proc.wait()


def sign_in(page: Page, base: str) -> None:
    page.goto(f"{base}/sign-in")
    page.get_by_role("button", name="Explore the demo").click()
    page.wait_for_url(lambda url: "/sign-in" not in url, timeout=30_000)


def load(page: Page, url: str, theme: str) -> None:
    page.goto(url)
    page.evaluate(
        """([t]) => {
            localStorage.setItem('omsync-theme', t);
            localStorage.setItem('omsync-privacy-mode', 'false');
        }""",
        [theme],
    )
    page.goto(url)
    page.wait_for_load_state("networkidle")
    page.wait_for_timeout(400)


def set_accounts_panel(page: Page, open_: bool) -> None:
    toggle = page.locator("[data-accounts-panel-target='toggle']")
    if (toggle.get_attribute("aria-expanded") == "true") != open_:
        toggle.click()
        page.wait_for_timeout(400)


def capture(page: Page, shot: Shot, theme: str, base: str) -> Path:
    page.set_viewport_size({"width": WIDTH, "height": shot.height})
    load(page, base + shot.path, theme)
    set_accounts_panel(page, shot.accounts)
    page.evaluate(HIDE_SCROLLBARS)
    target = OUT_DIR / f"{shot.name}-{theme}.png"
    if shot.selector is None:
        page.screenshot(path=str(target))
    else:
        page.evaluate("document.querySelector('main').scrollTop = 0")
        page.locator(shot.selector).first.screenshot(path=str(target))
    return target


def main() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    tmp = Path(tempfile.mkdtemp(prefix="omsync-guides-"))
    port = free_port()
    base = f"http://127.0.0.1:{port}"
    log_path = tmp / "serve.log"
    proc = start_server(tmp / "data", port, log_path)
    written: list[Path] = []
    try:
        print(f"Starting the demo on port {port}; this builds it first.")
        wait_for_health(proc, base, log_path)
        with sync_playwright() as p:
            browser = p.chromium.launch()
            page = browser.new_page(viewport={"width": WIDTH, "height": 800})
            sign_in(page, base)
            for shot in SHOTS:
                for theme in THEMES:
                    path = capture(page, shot, theme, base)
                    written.append(path)
                    print(f"{path.name}: {path.stat().st_size // 1024} KB")
            browser.close()
    finally:
        stop_server(proc)
        shutil.rmtree(tmp, ignore_errors=True)
    total = sum(path.stat().st_size for path in written)
    print(f"{len(written)} images, {total // 1024} KB in total")


if __name__ == "__main__":
    main()
