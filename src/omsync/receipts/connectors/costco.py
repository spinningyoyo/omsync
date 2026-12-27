"""Costco warehouse receipt connector (synced via the omsync Chrome extension)."""

from omsync.receipts.connectors.base import VendorConnector
from omsync.receipts.connectors.registry import register


@register
class CostcoConnector(VendorConnector):
    key = "costco"
    label = "Costco"
    sign_in_url = "https://www.costco.com/myaccount/"
