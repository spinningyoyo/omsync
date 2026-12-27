"""Settings -> About update fragments, HTTPS transport, and fragment-template invariants."""

import ssl
from pathlib import Path
from urllib.error import HTTPError, URLError

import pytest
from fastapi.testclient import TestClient
from jinja2 import Environment, nodes

from omsync.core import updates
from omsync.core.settings import Settings
from omsync.core.updates import RELEASES_PAGE_URL, UpdateInfo
from omsync.web.routes import settings as settings_routes

TEMPLATES_DIR = Path(__file__).resolve().parents[2] / "src" / "omsync" / "web" / "templates"


def test_fragment_templates_have_no_top_level_macros_or_imports() -> None:
    """jinja2_fragments renders a block without top-level template code, so fragment files must
    keep macros in *_parts.html and import them inside each {% block %}."""
    env = Environment(autoescape=True)
    forbidden = (nodes.Macro, nodes.FromImport, nodes.Import)
    violations: list[str] = []

    for path in sorted(TEMPLATES_DIR.rglob("*fragments.html")):
        ast = env.parse(path.read_text(encoding="utf-8"))
        for node in ast.body:
            if isinstance(node, forbidden):
                rel = path.relative_to(TEMPLATES_DIR)
                violations.append(f"{rel}:{node.lineno} ({type(node).__name__})")

    assert violations == []


def test_https_get_passes_certifi_ssl_context(monkeypatch: pytest.MonkeyPatch) -> None:
    captured: dict[str, object] = {}

    class _FakeResp:
        def __enter__(self) -> "_FakeResp":
            return self

        def __exit__(self, *_args: object) -> None:
            return None

        def read(self, _n: int | None = None) -> bytes:
            return b'{"tag_name": "v0.2.2"}'

    def fake_urlopen(req: object, *, timeout: float, context: ssl.SSLContext) -> _FakeResp:
        captured["timeout"] = timeout
        captured["context"] = context
        return _FakeResp()

    monkeypatch.setattr(updates, "urlopen", fake_urlopen)

    raw = updates._https_get(
        RELEASES_PAGE_URL, user_agent="omsync/0.2.2", timeout=3.0, max_bytes=1024
    )

    assert raw == b'{"tag_name": "v0.2.2"}'
    assert isinstance(captured["context"], ssl.SSLContext)


@pytest.mark.parametrize(
    ("exc", "expected"),
    [
        (HTTPError(RELEASES_PAGE_URL, 404, "Not Found", {}, None), "No published GitHub release"),
        (HTTPError(RELEASES_PAGE_URL, 403, "Forbidden", {}, None), "rate-limited"),
        (URLError("offline"), "Could not reach GitHub"),
    ],
)
def test_check_for_updates_classifies_errors(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    exc: Exception,
    expected: str,
) -> None:
    def fail_get(*_args: object, **_kwargs: object) -> bytes:
        raise exc

    monkeypatch.setattr(updates, "_https_get", fail_get)

    info = updates.check_for_updates(Settings(data_dir=tmp_path), "0.2.2", force=True)

    assert expected in info.error
    assert info.update_available is False


def test_check_update_renders_about_updates_fragment(
    signed_in: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    fake_info = UpdateInfo(
        current_version="0.2.2",
        latest_version="9.9.9",
        update_available=True,
        release_url=RELEASES_PAGE_URL,
        checked_at="2026-12-26T00:00:00+00:00",
    )
    monkeypatch.setattr(
        settings_routes,
        "check_for_updates",
        lambda _settings, _version, *, force=False: fake_info,
    )

    response = signed_in.post("/settings/about/check-update", headers={"HX-Request": "true"})

    assert response.status_code == 200
    assert 'id="about-updates"' in response.text
    assert "v9.9.9 is available" in response.text


def test_toggle_updates_renders_fragment_and_persists_setting(signed_in: TestClient) -> None:
    off = signed_in.post(
        "/settings/about/updates-toggle",
        data={},
        headers={"HX-Request": "true"},
    )
    assert off.status_code == 200
    assert 'id="about-updates"' in off.text
    assert "Automatic update checks off." in off.text
    assert signed_in.app.state.settings.check_updates is False

    on = signed_in.post(
        "/settings/about/updates-toggle",
        data={"check_updates": "true"},
        headers={"HX-Request": "true"},
    )
    assert on.status_code == 200
    assert "Automatic update checks enabled." in on.text
    assert signed_in.app.state.settings.check_updates is True
