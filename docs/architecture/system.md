# System

## Purpose

omsync is a personal finance tracker for one person on one computer. It turns bank statements into
a ledger, explains spending with store receipts, links related transactions, and shows reports,
budgets, and goals.

## Context

```mermaid
flowchart LR
    Sites[Bank and store websites in Chrome] <--> Ext[Chrome extension]
    Ext -->|bearer token on 127.0.0.1| Web[Web app on 127.0.0.1]
    Drop[Drop folders] --> Import
    Web --> Files[Statement files on disk]
    Web --> ReceiptFiles[Receipt files on disk]
    Files --> Import
    Import --> Ledger[(SQLite ledger)]
    ReceiptFiles --> Receipts --> Ledger
    Ledger <--> Reconciliation
    Ledger --> Reports
    Ledger --> Plan[Budgets, goals, recurring]
    Owner[OS owner check] --> Web
    Browser[Your browser] <--> Web
    Web <--> Ledger
```

## Flow

### Code layers

Each package imports only the packages below it. The import check enforces this.

```mermaid
flowchart TD
    Web[web: FastAPI, Jinja, htmx] --> Demo
    CLI[cli: Typer] --> Demo
    Demo[demo] --> Reports[reports]
    Reports --> Plan[plan]
    Plan --> Sync[sync: extension handoff and folder sync]
    Sync --> Receipts[receipts]
    Receipts --> Ingest[ingest]
    Ingest --> Reconcile[reconcile]
    Reconcile --> Ledger[ledger]
    Ledger --> Core[core: database, settings, owner check, extension auth, updates]
```

### Server start

```mermaid
flowchart LR
    Serve[omsync serve] --> Ledger{Ledger exists?}
    Ledger -->|No, or --demo| Demo[Serve made-up data from a temporary directory]
    Ledger -->|Yes| Upgrade[Back up and upgrade the database]
    Upgrade --> SyncExt[Mirror bundled Chrome extension]
    SyncExt --> Auto[Run the automatic step once]
    Auto --> Serve2[Serve on 127.0.0.1]
```

## Design decisions

- **The server listens on 127.0.0.1 only.** Sign-in is still necessary, because another website in
  your browser can send requests to localhost.
- **omsync has no password of its own.** Sign-in asks the operating system's owner check (Touch ID,
  Windows Hello, or login password). Sessions stay in memory (12 idle hours or server restart),
  cookies are `SameSite=Strict`, and state-changing requests check their `Origin` header.
- **The threat is other websites and other computer accounts.** A person at your unlocked computer
  is an accepted risk.
- **Financial data never leaves this computer.** Optional update checks read only the latest
  release tag from GitHub and can be turned off in settings.
- **Code that bank sync and receipt sync share is in `sync`.** Bank sync in `ingest` and receipt
  sync in `receipts` each do one kind. Only `sync` handles providers of every kind.
- **Transactions come only from statement files.** Each format reads the files of one bank. There is
  no manual entry and no general CSV mapper.
- **Financial rules run only on the server.** Web JavaScript moves focus, opens dialogs, and draws
  charts. The Chrome extension only fetches raw site payloads and sends them to the server.
- **omsync records money movement in one currency.** It does not track investments or net worth.

## Terms

- **Data directory:** the database, statements, receipts, synced extension bundle, and backups.
  The default is `~/omsync-data`.
- **Automatic step:** identify counterparties, categorize, and apply automatic links. It runs
  after each import, after each sync, and at server start.
- **Owner check:** the operating system prompt that confirms the computer's account owner.
- **Demo:** made-up data in a temporary directory. It never touches the data directory.

See [ADR 0001](../adr/0001-build-omsync-instead-of-using-sure.md) for why omsync exists.
