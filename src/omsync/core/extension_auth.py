"""Per-install bearer token for the omsync Chrome extension.

Only the SHA-256 hash and a short display prefix are stored on disk (mode 0600).
The raw token is shown once when generated and kept in the extension's local storage.
"""

import contextlib
import hashlib
import hmac
import json
import secrets
from dataclasses import dataclass
from datetime import UTC, datetime

from omsync.core.settings import Settings

TOKEN_PREFIX_LEN = 8


@dataclass(frozen=True)
class ExtensionTokenInfo:
    """Non-secret metadata for an active pairing token."""

    prefix: str
    created_at: str
    paired_at: str = ""


def _digest(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def issue_token(settings: Settings) -> str:
    """Generate and persist a new pairing token, replacing any previous one."""
    raw = f"oms_{secrets.token_urlsafe(32)}"
    payload = {
        "token_hash": _digest(raw),
        "prefix": raw[: TOKEN_PREFIX_LEN + 4],
        "created_at": datetime.now(UTC).isoformat(),
    }
    path = settings.extension_token_path
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.tmp")
    tmp.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    with contextlib.suppress(OSError):
        tmp.chmod(0o600)
    tmp.replace(path)
    return raw


def token_info(settings: Settings) -> ExtensionTokenInfo | None:
    """Return metadata for the stored token, or None when not paired."""
    path = settings.extension_token_path
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict) or not data.get("token_hash"):
        return None
    return ExtensionTokenInfo(
        prefix=str(data.get("prefix", "")),
        created_at=str(data.get("created_at", "")),
        paired_at=str(data.get("paired_at", "")),
    )


def mark_token_paired(settings: Settings) -> None:
    """Persist paired_at once on the first authenticated request for the active token."""
    path = settings.extension_token_path
    if not path.is_file():
        return
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return
    if not isinstance(data, dict) or not data.get("token_hash") or data.get("paired_at"):
        return
    data["paired_at"] = datetime.now(UTC).isoformat()
    tmp = path.with_name(f"{path.name}.tmp")
    tmp.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    with contextlib.suppress(OSError):
        tmp.chmod(0o600)
    tmp.replace(path)


def verify_token(settings: Settings, bearer: str) -> bool:
    """Constant-time verification of a bearer token against the stored hash."""
    candidate = bearer.strip()
    if not candidate:
        return False
    path = settings.extension_token_path
    if not path.is_file():
        return False
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    stored_hash = data.get("token_hash") if isinstance(data, dict) else None
    if not isinstance(stored_hash, str) or not stored_hash:
        return False
    return hmac.compare_digest(_digest(candidate), stored_hash)


def revoke_token(settings: Settings) -> None:
    """Remove the stored pairing token if present."""
    settings.extension_token_path.unlink(missing_ok=True)
