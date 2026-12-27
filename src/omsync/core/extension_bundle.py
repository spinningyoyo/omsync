"""Bundled Chrome extension sync and App <-> Extension version compatibility.

When omsync starts (or updates), it mirrors the packaged Chrome extension files into a stable
directory inside the user's data folder (`<data_dir>/extension`). Users load that folder once in
Chrome; future omsync updates refresh the files in place so a single Reload picks them up.
"""

from __future__ import annotations

import hashlib
import logging
import os
import re
import shutil
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path

from omsync.core.settings import Settings

logger = logging.getLogger(__name__)

EXTENSION_PROTOCOL_VERSION = 1
MIN_EXTENSION_VERSION = "0.2.2"

_STAMP_FILE = ".omsync-bundle-sha256"
_SEMVER_RE = re.compile(r"^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$")


@dataclass(frozen=True)
class ExtensionCompatibility:
    """Comparison between the running omsync server and the paired Chrome extension."""

    status: str  # "ok" | "stale" | "incompatible" | "unknown"
    extension_version: str
    server_version: str
    message: str = ""


def parse_version(raw: str | None) -> tuple[int, int, int] | None:
    """Parse a semantic version string (e.g. '0.2.2' or 'v0.2.2') into a 3-tuple."""
    if not raw:
        return None
    match = _SEMVER_RE.match(raw.strip())
    if not match:
        return None
    return (int(match.group(1)), int(match.group(2)), int(match.group(3)))


def check_extension_compatibility(
    server_version: str,
    ext_version: str | None,
    ext_protocol: int | None,
) -> ExtensionCompatibility:
    """Classify the extension version and protocol relative to the running omsync server."""
    ext_clean = (ext_version or "").strip()
    if ext_protocol is not None and ext_protocol != EXTENSION_PROTOCOL_VERSION:
        return ExtensionCompatibility(
            status="incompatible",
            extension_version=ext_clean,
            server_version=server_version,
            message=(
                f"Extension protocol v{ext_protocol} does not match omsync "
                f"(protocol v{EXTENSION_PROTOCOL_VERSION}). Update omsync and reload the extension."
            ),
        )
    if not ext_clean:
        return ExtensionCompatibility(
            status="unknown",
            extension_version="",
            server_version=server_version,
        )
    ext_tuple = parse_version(ext_clean)
    srv_tuple = parse_version(server_version)
    min_tuple = parse_version(MIN_EXTENSION_VERSION)
    if ext_tuple is None or srv_tuple is None:
        return ExtensionCompatibility(
            status="unknown",
            extension_version=ext_clean,
            server_version=server_version,
        )
    if min_tuple is not None and ext_tuple < min_tuple:
        return ExtensionCompatibility(
            status="incompatible",
            extension_version=ext_clean,
            server_version=server_version,
            message=(
                f"Extension v{ext_clean} is too old for omsync v{server_version} "
                f"(requires v{MIN_EXTENSION_VERSION}+). Click Reload in the extension popup."
            ),
        )
    if ext_tuple < srv_tuple:
        return ExtensionCompatibility(
            status="stale",
            extension_version=ext_clean,
            server_version=server_version,
            message=(
                f"Extension v{ext_clean} is behind omsync v{server_version}. "
                "Click Reload in the extension popup to pick up the latest fixes."
            ),
        )
    if ext_tuple > srv_tuple:
        return ExtensionCompatibility(
            status="stale",
            extension_version=ext_clean,
            server_version=server_version,
            message=(
                f"Extension v{ext_clean} is newer than omsync v{server_version}. "
                "Update omsync so both versions match."
            ),
        )
    return ExtensionCompatibility(
        status="ok",
        extension_version=ext_clean,
        server_version=server_version,
    )


def bundled_extension_source() -> Path | None:
    """Locate the packaged extension directory (wheel bundle first, then repo checkout)."""
    pkg_dir = Path(__file__).resolve().parent.parent
    candidates = [
        pkg_dir / "_extension_bundle",
        pkg_dir.parent.parent / "extension",
    ]
    for candidate in candidates:
        if (candidate / "manifest.json").is_file():
            return candidate
    return None


def _tree_digest(root: Path) -> str:
    """Deterministic SHA-256 over relative paths and contents of an extension tree."""
    digest = hashlib.sha256()
    files = sorted(
        path
        for path in root.rglob("*")
        if path.is_file() and path.name != _STAMP_FILE and not path.name.startswith(".")
    )
    for path in files:
        rel = path.relative_to(root).as_posix()
        digest.update(rel.encode("utf-8"))
        digest.update(b"\0")
        digest.update(path.read_bytes())
        digest.update(b"\0")
    return digest.hexdigest()


def _copy_tree(src: Path, dst: Path) -> None:
    """Copy extension files from src into dst, skipping hidden files and dotfiles."""

    def _ignore(_dir: str, names: list[str]) -> list[str]:
        return [name for name in names if name.startswith(".")]

    shutil.copytree(src, dst, ignore=_ignore)


def sync_extension_dir(settings: Settings) -> Path | None:
    """Mirror the bundled extension into settings.extension_dir when missing or changed.

    Returns the synced directory path, or None if no bundled source is present.
    Never raises on filesystem errors during startup.
    """
    source = bundled_extension_source()
    if source is None:
        return None
    dest = settings.extension_dir
    try:
        expected = _tree_digest(source)
        stamp_path = dest / _STAMP_FILE
        if (
            (dest / "manifest.json").is_file()
            and stamp_path.is_file()
            and stamp_path.read_text(encoding="utf-8").strip() == expected
        ):
            return dest
        dest.parent.mkdir(parents=True, exist_ok=True)
        staging = dest.with_name(f"{dest.name}.staging")
        if staging.exists():
            shutil.rmtree(staging)
        _copy_tree(source, staging)
        (staging / _STAMP_FILE).write_text(f"{expected}\n", encoding="utf-8")
        # Update files in place when dest already exists so Chrome keeps watching the same inode.
        if dest.exists():
            _sync_in_place(staging, dest)
            shutil.rmtree(staging)
        else:
            staging.replace(dest)
        return dest
    except OSError:
        logger.warning("Could not sync bundled Chrome extension to %s", dest, exc_info=True)
        return None


def _sync_in_place(staging: Path, dest: Path) -> None:
    """Mirror staging into an existing directory without replacing the directory inode."""
    staged_rels: set[Path] = set()
    for src_path in staging.rglob("*"):
        rel = src_path.relative_to(staging)
        staged_rels.add(rel)
        target = dest / rel
        if src_path.is_dir():
            target.mkdir(parents=True, exist_ok=True)
        else:
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src_path, target)
    for existing in sorted(dest.rglob("*"), reverse=True):
        rel = existing.relative_to(dest)
        if rel not in staged_rels:
            if existing.is_dir():
                shutil.rmtree(existing)
            else:
                existing.unlink(missing_ok=True)


def open_folder_in_os(path: Path) -> bool:
    """Reveal path in Finder (macOS), Explorer (Windows), or the desktop file manager."""
    if not path.is_dir():
        return False
    try:
        if sys.platform == "darwin":
            opener = shutil.which("open")
            if not opener:
                return False
            subprocess.Popen([opener, str(path)])
            return True
        if sys.platform == "win32":
            os.startfile(str(path))  # type: ignore[attr-defined]
            return True
        opener = shutil.which("xdg-open")
        if not opener:
            return False
        subprocess.Popen([opener, str(path)])
        return True
    except OSError:
        logger.warning("Could not open folder %s", path, exc_info=True)
        return False
