"""Privacy-safe GitHub release checks and zero-git self-updates.

Update checks send a single read-only HTTPS GET to GitHub Releases with zero user data or
identifiers, cache the result locally for 24 hours, and fail silently when offline.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import logging
import shutil
import ssl
import subprocess
import tempfile
import threading
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import urlparse
from urllib.request import Request, urlopen

import certifi

from omsync.core.extension_bundle import parse_version, sync_extension_dir
from omsync.core.settings import Settings

logger = logging.getLogger(__name__)

GITHUB_REPO = "spinningyoyo/omsync"
RELEASES_API_URL = f"https://api.github.com/repos/{GITHUB_REPO}/releases/latest"
RELEASES_PAGE_URL = f"https://github.com/{GITHUB_REPO}/releases/latest"
_ALLOWED_DOWNLOAD_HOSTS = frozenset(
    {"github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"}
)
CACHE_TTL_SECONDS = 24 * 3600
REQUEST_TIMEOUT_SECONDS = 3.0
DOWNLOAD_TIMEOUT_SECONDS = 60.0


@dataclass(frozen=True)
class UpdateInfo:
    """Latest known release compared against the running omsync version."""

    current_version: str
    latest_version: str
    update_available: bool
    release_url: str
    checked_at: str
    error: str = ""
    omsync_wheel_url: str = ""
    nursery_wheel_url: str = ""
    checksums_url: str = ""


def _is_newer(latest: str, current: str) -> bool:
    latest_t = parse_version(latest)
    current_t = parse_version(current)
    if latest_t is None or current_t is None:
        return False
    return latest_t > current_t


def _safe_https_url(raw: str, *, allowed_hosts: frozenset[str]) -> str:
    parsed = urlparse(raw.strip())
    if parsed.scheme != "https" or parsed.hostname not in allowed_hosts:
        return ""
    return raw.strip()


def read_cached_update(settings: Settings, current_version: str) -> UpdateInfo | None:
    """Return the cached release check from disk without touching the network."""
    path = settings.update_cache_path
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict):
        return None
    latest = str(data.get("latest_version", "")).strip()
    if not latest:
        return None
    release_url = (
        _safe_https_url(str(data.get("release_url", "")), allowed_hosts=frozenset({"github.com"}))
        or RELEASES_PAGE_URL
    )
    return UpdateInfo(
        current_version=current_version,
        latest_version=latest,
        update_available=_is_newer(latest, current_version),
        release_url=release_url,
        checked_at=str(data.get("checked_at", "")),
        omsync_wheel_url=_safe_https_url(
            str(data.get("omsync_wheel_url", "")), allowed_hosts=_ALLOWED_DOWNLOAD_HOSTS
        ),
        nursery_wheel_url=_safe_https_url(
            str(data.get("nursery_wheel_url", "")), allowed_hosts=_ALLOWED_DOWNLOAD_HOSTS
        ),
        checksums_url=_safe_https_url(
            str(data.get("checksums_url", "")), allowed_hosts=_ALLOWED_DOWNLOAD_HOSTS
        ),
    )


def is_cache_fresh(info: UpdateInfo | None) -> bool:
    """True when the cached check is younger than CACHE_TTL_SECONDS."""
    if info is None or not info.checked_at:
        return False
    try:
        checked = datetime.fromisoformat(info.checked_at)
    except ValueError:
        return False
    if checked.tzinfo is None:
        checked = checked.replace(tzinfo=UTC)
    age = (datetime.now(UTC) - checked).total_seconds()
    return 0 <= age < CACHE_TTL_SECONDS


def _write_cache(settings: Settings, info: UpdateInfo) -> None:
    path = settings.update_cache_path
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "latest_version": info.latest_version,
            "release_url": info.release_url,
            "checked_at": info.checked_at,
            "omsync_wheel_url": info.omsync_wheel_url,
            "nursery_wheel_url": info.nursery_wheel_url,
            "checksums_url": info.checksums_url,
        }
        tmp = path.with_name(f"{path.name}.tmp")
        tmp.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
        tmp.replace(path)
    except OSError:
        logger.debug("Could not write update cache %s", path, exc_info=True)


def _extract_assets(payload: dict[str, Any]) -> tuple[str, str, str]:
    omsync_whl = ""
    nursery_whl = ""
    checksums = ""
    assets = payload.get("assets")
    if not isinstance(assets, list):
        return omsync_whl, nursery_whl, checksums
    for asset in assets:
        if not isinstance(asset, dict):
            continue
        name = str(asset.get("name", ""))
        url = _safe_https_url(
            str(asset.get("browser_download_url", "")),
            allowed_hosts=_ALLOWED_DOWNLOAD_HOSTS,
        )
        if not url:
            continue
        if name.startswith("omsync-") and name.endswith(".whl"):
            omsync_whl = url
        elif name.startswith("omsync_nursery-") and name.endswith(".whl"):
            nursery_whl = url
        elif name == "sha256sums.txt":
            checksums = url
    return omsync_whl, nursery_whl, checksums


def _ssl_context() -> ssl.SSLContext:
    """Uniform TLS trust store across macOS, Windows, and Linux regardless of Python build."""
    return ssl.create_default_context(cafile=certifi.where())


def _https_get(
    url: str,
    *,
    user_agent: str,
    timeout: float,
    accept: str | None = None,
    max_bytes: int | None = None,
) -> bytes:
    headers = {"User-Agent": user_agent}
    if accept:
        headers["Accept"] = accept
    req = Request(url, headers=headers)
    with urlopen(req, timeout=timeout, context=_ssl_context()) as resp:
        return resp.read(max_bytes) if max_bytes is not None else resp.read()


def _http_error_message(code: int) -> str:
    if code == 404:
        return "No published GitHub release was found yet."
    if code in (403, 429):
        return "GitHub rate-limited the update check. Try again later."
    return f"GitHub returned HTTP {code} while checking for updates."


def _error_info(current_version: str, checked_at: str, message: str) -> UpdateInfo:
    return UpdateInfo(
        current_version=current_version,
        latest_version="",
        update_available=False,
        release_url=RELEASES_PAGE_URL,
        checked_at=checked_at,
        error=message,
    )


def check_for_updates(
    settings: Settings,
    current_version: str,
    *,
    force: bool = False,
) -> UpdateInfo:
    """Fetch the latest release tag from GitHub Releases, using the 24h cache unless forced."""
    if not force:
        cached = read_cached_update(settings, current_version)
        if is_cache_fresh(cached) and cached is not None:
            return cached

    now = datetime.now(UTC).isoformat()
    try:
        raw = _https_get(
            RELEASES_API_URL,
            user_agent=f"omsync/{current_version}",
            accept="application/vnd.github+json",
            timeout=REQUEST_TIMEOUT_SECONDS,
            max_bytes=256_000,
        )
        payload = json.loads(raw.decode("utf-8"))
    except HTTPError as exc:
        logger.warning("Update check failed with HTTP %s", exc.code)
        return _error_info(current_version, now, _http_error_message(exc.code))
    except (OSError, URLError, TimeoutError, ValueError) as exc:
        logger.warning("Update check failed: %s", type(exc).__name__)
        return _error_info(current_version, now, "Could not reach GitHub to check for updates.")

    tag = str(payload.get("tag_name", "")).strip()
    latest = tag.removeprefix("v")
    if parse_version(latest) is None:
        return UpdateInfo(
            current_version=current_version,
            latest_version="",
            update_available=False,
            release_url=RELEASES_PAGE_URL,
            checked_at=now,
            error="GitHub returned an unrecognized release version.",
        )
    release_url = (
        _safe_https_url(str(payload.get("html_url", "")), allowed_hosts=frozenset({"github.com"}))
        or RELEASES_PAGE_URL
    )
    omsync_whl, nursery_whl, checksums = _extract_assets(payload)
    info = UpdateInfo(
        current_version=current_version,
        latest_version=latest,
        update_available=_is_newer(latest, current_version),
        release_url=release_url,
        checked_at=now,
        omsync_wheel_url=omsync_whl,
        nursery_wheel_url=nursery_whl,
        checksums_url=checksums,
    )
    _write_cache(settings, info)
    return info


def check_in_background(settings: Settings, current_version: str) -> None:
    """Kick off a non-blocking update check once per 24h when enabled."""
    if not settings.check_updates:
        return
    if is_cache_fresh(read_cached_update(settings, current_version)):
        return

    def _worker() -> None:
        with contextlib.suppress(Exception):
            check_for_updates(settings, current_version, force=False)

    thread = threading.Thread(target=_worker, name="omsync-update-check", daemon=True)
    thread.start()


def is_dev_checkout() -> bool:
    """True when omsync is running from an editable git repository checkout."""
    repo_root = Path(__file__).resolve().parents[3]
    return (repo_root / ".git").exists() and (repo_root / "pyproject.toml").is_file()


def _download_file(url: str, dest: Path, user_agent: str) -> None:
    data = _https_get(url, user_agent=user_agent, timeout=DOWNLOAD_TIMEOUT_SECONDS)
    dest.write_bytes(data)


def _parse_checksums(path: Path) -> dict[str, str]:
    sums: dict[str, str] = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        parts = line.strip().split()
        if len(parts) >= 2:
            sums[Path(parts[1]).name] = parts[0].lower()
    return sums


def _verify_sha256(path: Path, expected: str) -> bool:
    actual = hashlib.sha256(path.read_bytes()).hexdigest().lower()
    return actual == expected.lower()


def _install_release_wheels(uv: str, info: UpdateInfo, current_version: str) -> tuple[bool, str]:
    user_agent = f"omsync/{current_version}"
    with tempfile.TemporaryDirectory(prefix="omsync-update-") as tmp:
        root = Path(tmp)
        omsync_name = Path(urlparse(info.omsync_wheel_url).path).name
        nursery_name = Path(urlparse(info.nursery_wheel_url).path).name
        omsync_whl = root / omsync_name
        nursery_whl = root / nursery_name
        try:
            _download_file(info.omsync_wheel_url, omsync_whl, user_agent)
            _download_file(info.nursery_wheel_url, nursery_whl, user_agent)
            if info.checksums_url:
                sums_path = root / "sha256sums.txt"
                _download_file(info.checksums_url, sums_path, user_agent)
                sums = _parse_checksums(sums_path)
                for whl in (omsync_whl, nursery_whl):
                    expected = sums.get(whl.name)
                    if expected and not _verify_sha256(whl, expected):
                        return False, f"Checksum mismatch for {whl.name}; update aborted."
        except (OSError, URLError, TimeoutError) as exc:
            return False, f"Could not download release files: {exc}"

        cmd = [
            uv,
            "tool",
            "install",
            "--python",
            "3.12",
            "--force",
            "--with",
            str(nursery_whl),
            str(omsync_whl),
        ]
        result = subprocess.run(cmd, capture_output=True, text=True, check=False)
        if result.returncode != 0:
            detail = (result.stderr or result.stdout or "uv tool install failed").strip()
            return False, detail.splitlines()[-1]
    return True, f"Updated omsync to v{info.latest_version}."


def run_self_update(
    settings: Settings,
    current_version: str,
    *,
    force: bool = False,
) -> tuple[bool, str]:
    """Upgrade an installed omsync tool to the latest GitHub Release without requiring git."""
    if is_dev_checkout():
        return (
            False,
            "omsync is running from a git checkout. Update it with: git pull && uv sync",
        )
    uv = shutil.which("uv")
    if not uv:
        return (
            False,
            "uv was not found on PATH. Re-run the omsync installer to update.",
        )
    info = check_for_updates(settings, current_version, force=True)
    if info.error:
        return False, info.error
    if not info.update_available and not force:
        return True, f"omsync is already up to date (v{current_version})."
    if not info.omsync_wheel_url or not info.nursery_wheel_url:
        return (
            False,
            f"Release v{info.latest_version} has no installable wheels yet. See {info.release_url}",
        )
    ok, message = _install_release_wheels(uv, info, current_version)
    if ok:
        sync_extension_dir(settings)
    return ok, message
