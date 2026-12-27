"""Walmart receipt connector (synced via the omsync Chrome extension)."""

from omsync.receipts.connectors.base import VendorConnector
from omsync.receipts.connectors.registry import register


@register
class WalmartConnector(VendorConnector):
    key = "walmart"
    label = "Walmart"
    sign_in_url = "https://www.walmart.com/orders"
