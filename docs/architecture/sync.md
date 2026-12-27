# Sync, providers, and extension

## Purpose

Sync downloads the statement and receipt files that you could download by hand, then imports or
reads them. Download and import are separate, so a website change never changes import rules.

## Context

```mermaid
flowchart LR
    You[You sign in in Chrome] --> Tab[Signed-in bank or store tab]
    Tab <--> Ext[omsync Chrome extension]
    Ext -->|Bearer token + version headers| API["/api/extension/v1/* on 127.0.0.1"]
    Ext -.->|App closed| Queue[(Extension IndexedDB queue)]
    Queue -.->|App opens| API
    API --> Statements["statements/INSTITUTION/"]
    API --> Receipts["receipts/VENDOR/PROVIDER/"]
    Drop[Drop folders] --> Import
    Statements --> Import[Import statements] --> Auto[Automatic step]
    Receipts --> Read[Read receipts]
    API --> Log[Sync log]
    class You waits
    classDef waits fill:#fde68a,stroke:#b45309,stroke-width:2px,color:#1f1f1f
```

## Flow

### App-first or extension-first sync

```mermaid
flowchart TD
    Start[Click Sync in omsync, or open the bank/store tab] --> SignIn[Sign in normally in Chrome]
    SignIn --> Trigger[Click Sync in the omsync Chrome extension]
    Trigger --> Identity{Account fingerprint matches provider?}
    Identity -->|Different account| Refuse[Stop and warn]
    Identity -->|Matches or first sync| Fetch[Run same-origin requests in the signed-in tab]
    Fetch --> Reachable{omsync running?}
    Reachable -->|No| Queue[Save batch in extension queue until omsync opens]
    Reachable -->|Yes| Post[POST payload to 127.0.0.1 with bearer token]
    Post --> Compat{Protocol and version compatible?}
    Compat -->|426 mismatch| Upgrade[Show Reload or Update banner]
    Compat -->|OK| Save[Save files, import or read receipts, record sync run]
    Save --> Live[Data sync card updates live]
    class SignIn,Trigger waits
    classDef waits fill:#fde68a,stroke:#b45309,stroke-width:2px,color:#1f1f1f
```

### Drop-folder sync

Providers that use the `drop_folder` connector (or whose connector was removed) read files you place
in their folder, triggered from the Data sync card or `omsync sync <provider>`.

## Design decisions

- **Human-driven Chrome extension over browser automation.** You sign in yourself with any password
  manager and pass MFA or anti-bot checks naturally. The extension runs same-origin requests in the
  signed-in tab without remote debugging for sync. See
  [ADR 0004](../adr/0004-use-chrome-extension-instead-of-browser-automation.md).
- **Per-install bearer token authentication.** Generating a pairing code writes only its SHA-256
  hash to `extension-token.json` (mode `0600`) and shows the raw code once. `/api/extension/v1/*`
  allows CORS only from `chrome-extension://` origins and verifies tokens in constant time.
- **Bundled extension synced to a stable folder.** omsync mirrors its packaged extension into
  `<data_dir>/extension` on startup. Users run Chrome's Load unpacked once; after an omsync update,
  clicking Reload in the extension popup picks up the new files while keeping the pairing token.
- **Version and protocol handshake.** Every extension request sends `X-Omsync-Extension-Version`
  and `X-Omsync-Protocol`. Stale versions show a warning with a 1-click Reload button; incompatible
  versions are refused with HTTP `426` so mismatched payloads never corrupt data.
- **Account identity binding.** On supported sites, the extension hashes a read-only account
  identifier with SHA-256 in the browser (`remote_identity`). omsync auto-routes multi-login
  providers to the signed-in account and rejects cross-account uploads (`409`).
- **Offline queue.** If omsync is closed when you sync in Chrome, the extension stores the fetched
  batch in IndexedDB and flushes it automatically when omsync opens.
- **One sync write runs at a time.** Extension ingests and drop-folder syncs take the sync lock so
  overlapping writes are refused cleanly.
- **Banks and stores follow the same provider rules.** Both share one key space. Add, edit, and
  delete are undoable batches. Deleting a provider keeps its accounts, transactions, and files on
  disk. A provider whose connector is removed falls back to drop-folder mode.
- **Files are kept as sent, with overlapping ranges.** Banks post some transactions late and stores
  update orders after shipment. Import joins repeated statement rows; receipt sync looks back 14
  days before the newest stored receipt.

## Terms

- **Provider:** one bank login or one store login and its connector.
- **Adapter:** the per-site script inside `extension/adapters/` that runs inside the signed-in tab.
- **Pairing code:** one-time bearer token (`oms_...`) that authenticates the Chrome extension.
- **Remote identity:** SHA-256 fingerprint of the signed-in bank or store account used to prevent
  cross-account uploads.
- **Sync log:** the start, end, status, and file or receipt count of each provider sync.

See [bank requests](bank-requests/README.md) and [vendor requests](vendor-requests/README.md) for
per-site request details.
