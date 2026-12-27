"""Wealthfront statement connector (synced via the omsync Chrome extension)."""

from omsync.ingest.connectors.banks.base import BankConnector
from omsync.ingest.connectors.registry import register


@register
class WealthfrontConnector(BankConnector):
    key = "wealthfront"
    last4_is_statement_id = True
    label = "Wealthfront: CSV statement"
    display_name = "Wealthfront"
    fallback_sign_in_url = "https://www.wealthfront.com/login"
    statement_suffix = ".csv"
