"""Chase personal and business statement connectors (synced via the omsync Chrome extension)."""

from omsync.ingest.connectors.banks.base import BankConnector
from omsync.ingest.connectors.registry import register


class _ChaseConnector(BankConnector):
    fallback_sign_in_url = "https://secure.chase.com/web/auth/#/logon/logon/chaseOnline"


@register
class ChaseConnector(_ChaseConnector):
    key = "chase"
    label = "Chase: OFX statement"
    display_name = "Chase"


@register
class ChaseBusinessConnector(_ChaseConnector):
    key = "chase_business"
    label = "Chase Business: OFX statement"
    display_name = "Chase Business"
