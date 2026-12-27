"""Bank of America statement connector (synced via the omsync Chrome extension)."""

from omsync.ingest.connectors.banks.base import BankConnector
from omsync.ingest.connectors.registry import register


@register
class BoaConnector(BankConnector):
    key = "boa"
    last4_is_statement_id = True
    label = "Bank of America: CSV statement"
    display_name = "Bank of America"
    fallback_sign_in_url = "https://secure.bankofamerica.com/login/sign-in/signOnV2Screen.go"
    statement_suffix = ".csv"
