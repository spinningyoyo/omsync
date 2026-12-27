"""California Coast Credit Union statement connector (synced via the omsync Chrome extension)."""

from omsync.ingest.connectors.banks.base import BankConnector
from omsync.ingest.connectors.registry import register


@register
class CalCoastConnector(BankConnector):
    key = "calcoast"
    label = "California Coast Credit Union: QFX statement"
    display_name = "Cal Coast"
    fallback_sign_in_url = "https://digital.calcoastcu.org/apps/CCOLB/"
    statement_suffix = ".qfx"
