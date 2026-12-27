"""Fidelity Rewards statement connector (synced via the omsync Chrome extension)."""

from omsync.ingest.connectors.banks.base import BankConnector
from omsync.ingest.connectors.registry import register


@register
class FidelityConnector(BankConnector):
    key = "fidelity"
    label = "Fidelity Rewards: QFX statement"
    display_name = "Fidelity"
    fallback_sign_in_url = "https://login.fidelityrewards.com/"
