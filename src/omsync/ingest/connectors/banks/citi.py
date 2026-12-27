"""Citi statement connector (synced via the omsync Chrome extension)."""

from omsync.ingest.connectors.banks.base import BankConnector
from omsync.ingest.connectors.registry import register


@register
class CitiConnector(BankConnector):
    key = "citi"
    label = "Citi: OFX statement"
    display_name = "Citi"
    fallback_sign_in_url = "https://online.citi.com/US/login.do"
