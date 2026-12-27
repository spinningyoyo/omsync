"""eBay receipt connector (synced via the omsync Chrome extension)."""

from omsync.receipts.connectors.base import VendorConnector
from omsync.receipts.connectors.registry import register


@register
class EbayConnector(VendorConnector):
    key = "ebay"
    label = "eBay"
    sign_in_url = "https://www.ebay.com/mye/myebay/purchase"
