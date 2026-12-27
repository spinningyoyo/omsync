"""Amazon receipt connector (synced via the omsync Chrome extension)."""

from omsync.receipts.connectors.base import VendorConnector
from omsync.receipts.connectors.registry import register


@register
class AmazonConnector(VendorConnector):
    key = "amazon"
    label = "Amazon"
    sign_in_url = "https://www.amazon.com/cpe/yourpayments/transactions"
