"""Sign-in and sign-out routes, through FastAPI's test client with a fake owner check."""

import getpass
from datetime import UTC, datetime
from http.cookies import Morsel, SimpleCookie

from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import select
from web_support import SESSION_COOKIE, FakeOwnerCheck

from omsync.ledger.models import Provider, ProviderKind, SyncRun, SyncStatus
from omsync.sync.providers import create_provider


def _cookie(set_cookie_header: str) -> Morsel:
    jar: SimpleCookie = SimpleCookie()
    jar.load(set_cookie_header)
    return jar[SESSION_COOKIE]


def test_successful_sign_in_sets_a_strict_http_only_cookie_and_redirects(
    client: TestClient, app: FastAPI
) -> None:
    response = client.post("/sign-in", data={"next": "/reports"}, follow_redirects=False)

    assert response.status_code == 303
    assert response.headers["location"] == "/reports"
    cookie = _cookie(response.headers["set-cookie"])
    assert cookie["httponly"]
    assert cookie["samesite"].lower() == "strict"
    assert cookie["path"] == "/"
    assert not cookie["secure"]  # plain HTTP on 127.0.0.1
    token = client.cookies.get(SESSION_COOKIE)
    assert token is not None
    assert len(token) == 43
    session = app.state.sessions.get(token)
    assert session is not None
    assert session.name == getpass.getuser()


def test_a_refused_owner_check_sets_no_cookie(
    client: TestClient, owner_check: FakeOwnerCheck
) -> None:
    owner_check.passes = False

    response = client.post("/sign-in", data={"next": "/"}, follow_redirects=False)

    assert response.status_code == 422
    assert "The computer did not confirm you" in response.text
    assert client.cookies.get(SESSION_COOKIE) is None


def test_sixth_attempt_within_a_minute_is_refused_with_429(
    client: TestClient, owner_check: FakeOwnerCheck
) -> None:
    owner_check.passes = False
    for _ in range(5):
        failed = client.post("/sign-in", data={"next": "/"})
        assert failed.status_code == 422

    owner_check.passes = True
    response = client.post("/sign-in", data={"next": "/"})

    assert response.status_code == 429
    assert "Too many failed attempts" in response.text
    assert int(response.headers["retry-after"]) >= 1
    assert owner_check.calls == 5  # the refused attempt never showed the prompt


def test_forged_cookie_does_not_open_a_protected_page(client: TestClient) -> None:
    client.cookies.set(SESSION_COOKIE, "forged-token-value")

    response = client.get("/reports", follow_redirects=False)

    assert response.status_code == 303
    assert response.headers["location"].startswith("/sign-in?next=")


def test_data_sync_page_renders_receipt_provider_and_extension_mode(
    signed_in: TestClient,
    app: FastAPI,
) -> None:
    with app.state.session_factory() as db:
        create_provider(
            db,
            kind=ProviderKind.receipt,
            provider_key="amazon_personal",
            provider_name="Amazon Personal",
            connector_key="amazon",
            idempotency_key="test-amazon-personal",
        )
        db.add(
            SyncRun(
                provider_id=db.scalars(
                    select(Provider.id).where(Provider.key == "amazon_personal")
                ).one(),
                started_at=datetime(2026, 11, 18, 12, 7, 0, tzinfo=UTC).replace(tzinfo=None),
                finished_at=datetime(2026, 11, 18, 12, 8, 0, tzinfo=UTC).replace(tzinfo=None),
                status=SyncStatus.succeeded,
                items_fetched=14,
            )
        )
        db.commit()

    sync_page = signed_in.get("/settings/sync?tab=receipts")
    assert sync_page.status_code == 200
    assert "Chrome extension" in sync_page.text
    assert "Last sync" in sync_page.text
    assert "Succeeded" in sync_page.text
    assert "14 receipts" in sync_page.text
    assert "Amazon Personal" in sync_page.text
    assert ">amazon_personal<" not in sync_page.text
