"""Browser journeys on Data sync: stores and the bank cards. Sync itself is off."""

import re

import pytest
from browser_support import Live, expect_on_top, reload, settle, undo, unique
from playwright.sync_api import Page, expect

pytestmark = pytest.mark.browser


def _add_store(user: Page, live: Live) -> str:
    store = unique("Amazon")
    user.goto(f"{live.url}/settings/sync?tab=receipts")
    user.get_by_role("link", name="Add store").click()
    user.get_by_label("Store").select_option("amazon")
    user.get_by_label("Display name").fill(store)
    user.get_by_role("button", name="Add store").click()
    user.wait_for_url(re.compile(r"/settings/sync(\?|$)"))
    settle(user)
    return store


def _card(user: Page, store: str):
    return user.locator("article", has=user.get_by_role("heading", name=store, exact=True))


def test_adding_a_store_shows_chrome_extension_mode(user: Page, live: Live) -> None:
    store = _add_store(user, live)
    card = _card(user, store)
    expect(card.locator("dl")).to_contain_text("Sync via Chrome extension")


def test_deleting_a_store_asks_first_and_can_be_undone(user: Page, live: Live) -> None:
    store = _add_store(user, live)
    user.get_by_role("button", name=f"Delete {store}").click()
    dialog = user.get_by_role("dialog", name=f"Delete {store}?")
    expect_on_top(dialog.get_by_role("button", name="Delete"))
    dialog.get_by_role("button", name="Delete").click()
    expect(_card(user, store)).to_have_count(0)
    undo(user)
    reload(user)
    expect(_card(user, store)).to_have_count(1)


def test_an_account_on_a_not_synced_card_is_renamed(user: Page, live: Live) -> None:
    user.goto(f"{live.url}/settings/sync")
    expect(user.get_by_text("Not synced").first).to_be_visible()
    user.get_by_role("button", name="Rename Travel Savings").click()
    dialog = user.get_by_role("dialog", name="Rename account")
    dialog.get_by_label("Name").fill("Japan Fund")
    dialog.get_by_role("button", name="Save").click()
    reload(user)
    expect(user.get_by_role("button", name="Rename Japan Fund")).to_be_visible()
    panel = user.get_by_role("complementary").filter(has_text="Accounts").first
    expect(panel).to_contain_text("Japan Fund")
