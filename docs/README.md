# omsync documentation

Good code explains itself. These pages record the architecture decisions and flows that code alone
cannot show. Each architecture page has five sections: Purpose, Context, Flow, Design decisions,
and Terms. Yellow nodes in diagrams mark steps that wait for you.

## Architecture

- [System](architecture/system.md): scope, local security boundary, and code layers.
- [Ledger](architecture/ledger.md): data model, evidence, and category precedence.
- [Changes, undo, and backups](architecture/changes.md): batches, undo, backup, and restore.
- [Interface and settings](architecture/interface.md): pages, edits, and setting locations.
- [Statement import](architecture/import.md) and [Sync](architecture/sync.md): Chrome extension,
  drop folders, and providers.
- [Bank requests](architecture/bank-requests/README.md) and
  [Vendor requests](architecture/vendor-requests/README.md): per-site request notes.
- [Receipts](architecture/receipts.md), [Transactions](architecture/transactions.md),
  [Categories](architecture/categories.md), [Contacts](architecture/contacts.md),
  [Reconciliation](architecture/reconciliation.md).
- [Accounts](architecture/accounts.md), [Home dashboard](architecture/dashboard.md),
  [Reports](architecture/reports.md), [Plan](architecture/plan.md),
  [Recurring](architecture/recurring.md).

## Code to pages

| Package | Pages |
| --- | --- |
| `core/` | [system](architecture/system.md), [changes](architecture/changes.md), [interface](architecture/interface.md) |
| `demo/` | [system](architecture/system.md) |
| `extension/` | [sync](architecture/sync.md), [bank requests](architecture/bank-requests/README.md), [vendor requests](architecture/vendor-requests/README.md) |
| `ingest/` | [import](architecture/import.md), [sync](architecture/sync.md), [bank requests](architecture/bank-requests/README.md) |
| `sync/` | [sync](architecture/sync.md) |
| `ledger/` | [ledger](architecture/ledger.md), [transactions](architecture/transactions.md), [categories](architecture/categories.md), [accounts](architecture/accounts.md), [contacts](architecture/contacts.md) |
| `migrations/` | Alembic revisions. Never edit a revision that has run; add a new one. |
| `reconcile/` | [reconciliation](architecture/reconciliation.md) |
| `receipts/` | [receipts](architecture/receipts.md), [vendor requests](architecture/vendor-requests/README.md) |
| `plan/` | [plan](architecture/plan.md), [recurring](architecture/recurring.md) |
| `reports/` | [dashboard](architecture/dashboard.md), [reports](architecture/reports.md) |
| `web/`, `cli/` | [interface](architecture/interface.md), and the page of the feature |

## Guides and decisions

- [Back up and restore](how-to/back-up-and-restore.md)
- Architecture decisions: [docs/adr/](adr/)
- In-app guides: [templates/guides](../src/omsync/web/templates/guides/)
