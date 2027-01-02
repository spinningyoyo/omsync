# Changelog

This file lists the changes that matter to a person who runs omsync. It does not list changes to
the linters, the checks, the tests or the CI. Git history has them.

The format follows [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/). The version
numbers follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.2.3] - 2027-01-01

### Added

- Account and category filters on the Reports page alongside tags.
- A search bar on the Tags page and unified tag search and creation in tag pickers.
- A button to clear all tags on a transaction or in bulk.
- A "Memo is not empty" filter on the Transactions page.
- Receipt match status and reasons on the Receipts pages.

### Changed

- Matching receipts now link even when items still need keywords or carry a manual category, and
  safe receipt updates refresh in place.
- The Receipts filter bar now matches the inline toolbar style used across the rest of omsync.
- Menus and popovers now render in the browser top layer so they are not clipped by tables or
  scroll containers.

### Fixed

- Amazon, eBay, and Walmart receipt sync and refund matching for invoice prices, combined eBay
  checkouts, and Walmart order amounts.
- Demo build failure caused by overlapping recurring suggestions on the same merchant.

## [0.2.2] - 2026-12-26

### Added

- A Chrome extension for syncing banks and stores from your own browser, paired with a one-time
  code on Data sync.
- Bank sync for California Coast Credit Union.
- Store sync for Walmart orders and in-store purchases.
- Costco.com online order receipts alongside warehouse receipts.
- Account identity checks that match the signed-in login and block cross-account uploads.
- One-step macOS and Windows installers with desktop launchers, `omsync update`, and in-app update
  and extension-version checks.
- A Categories shortcut in the sidebar.
- Date sorting and a last-page button on the Transactions page.

### Changed

- Bank and store syncing now runs through the Chrome extension instead of automated browser
  windows.
- Linked receipts open in a new tab from the Transactions page.
- Provider cards on Data sync update live when the extension finishes a sync.

### Fixed

- Pending Bank of America card rows are skipped during import, and OFX accounts can match by their
  last four digits.
- The date-between filter on the Transactions page.

### Removed

- Automated browser connectors, `omsync sync --all`, and `omsync receipts fetch`.
- Bitwarden vault integration and its settings (`vault`, `email`, `vault_idle_minutes`).

## [0.2.1] - 2026-11-25

### Added

- Bank sync for Wealthfront cash accounts.
- Store sync for eBay.
- Two sign-in scenes: Great Barrier Reef and Rural Village.

### Changed

- The scene picker shows the scenes by kind.

## [0.2.0] - 2026-11-21

### Added

- Support for Windows.
- Store sync for Amazon and Costco, on the Data sync page.
- A Receipts page.
- Tags.
- Bank sync without a password manager.
- `omsync config show` and `omsync config set`.

### Changed

- Sign-in uses the computer's owner check (Touch ID, Windows Hello, or login password) instead of
  a Bitwarden account.
- Bitwarden is optional. Connect or disconnect it on the Data sync page.
- Amazon receipts come from your Amazon payment history instead of the data export.
- An Amazon charge with no card counts as a gift card or points.
- Bank sync is now Data sync, with tabs for banks and stores.
- `omsync sync --all` also syncs stores.
- Costco sync opens Chrome by itself.
- Rental properties are set on accounts and categories.

### Fixed

- Sync all blocks other syncs until it finishes.

### Removed

- Reading the Amazon data export (`Order History.csv`, `Refund Details.csv`).

## [0.1.0] - 2026-11-14

### Added

- A local personal finance tracker for one person on one Mac. It listens on `127.0.0.1` only, and
  sign-in uses your Bitwarden account.
- A demo with a made-up person's year of money. It needs no ledger, no Bitwarden account and no
  bank login.
- Statement import, and bank sync for Bank of America, Chase, Citi and Fidelity Rewards.
- Receipt engines for Amazon and Costco that split a charge into categories.
- A register with splits, bulk changes and undo. Categories come from keywords and rules, and each
  automatic choice can be explained and changed.
- Reconciliation of transfers, card payments, refunds and joint bills, and contacts with loan
  balances.
- Budgets by category and by flexible pool, goals, and recurring bills and paychecks.
- Reports, account pages, backup and restore.
- Sign-in scenes from the `omsync-nursery` package.

[Unreleased]: https://github.com/spinningyoyo/omsync/compare/v0.2.3...HEAD
[0.2.3]: https://github.com/spinningyoyo/omsync/compare/v0.2.2...v0.2.3
[0.2.2]: https://github.com/spinningyoyo/omsync/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/spinningyoyo/omsync/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/spinningyoyo/omsync/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/spinningyoyo/omsync/releases/tag/v0.1.0
