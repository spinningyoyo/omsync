"""What the Data sync page reads: its provider cards of both kinds, from the database."""

from sqlalchemy.orm import Session

from omsync.ingest.institutions import bank_sync_groups, provider_group
from omsync.ledger.sync_runs import RecentSync, latest_sync_runs
from omsync.receipts.profiles import (
    VendorProfile,
    latest_receipt_date,
    list_vendor_profiles,
    vendor_receipt_count,
)
from omsync.web.settings_views import (
    InstitutionGroupView,
    ProviderCardView,
    institution_group_view,
    provider_card_view,
    receipt_card_view,
)


def bank_groups(db: Session) -> list[InstitutionGroupView]:
    return [institution_group_view(group) for group in bank_sync_groups(db)]


def receipt_cards(db: Session) -> list[ProviderCardView]:
    runs = latest_sync_runs(db)
    return [
        _receipt_card(db, profile, runs.get(profile.key)) for profile in list_vendor_profiles(db)
    ]


def provider_card(db: Session, provider_key: str) -> ProviderCardView:
    """One provider's card, of either kind. Raises LookupError when there is no such provider."""
    for profile in list_vendor_profiles(db):
        if profile.key == provider_key:
            run = latest_sync_runs(db).get(provider_key)
            return _receipt_card(db, profile, run)
    found = provider_group(db, provider_key)
    if found is None:
        raise LookupError(provider_key)
    group, provider = found
    return provider_card_view(group, provider)


def all_cards(
    groups: list[InstitutionGroupView], receipts: list[ProviderCardView]
) -> list[ProviderCardView]:
    return [card for group in groups for card in group.providers] + receipts


def _receipt_card(db: Session, profile: VendorProfile, run: RecentSync | None) -> ProviderCardView:
    return receipt_card_view(
        profile,
        vendor_receipt_count(db, profile),
        latest_receipt_date(db, profile),
        run=run,
    )
