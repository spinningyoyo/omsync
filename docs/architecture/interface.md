# Interface and settings

## Purpose

The server renders each page and checks each edit. This page also says where each kind of setting
is stored.

## Context

```mermaid
flowchart LR
    Server[Server: validation and HTML] --> Browser
    Browser -->|request or edit| Server
    TOML[omsync.toml: machine] --> Server
    DB[(Database: what you track)] --> Server
    Local[Browser storage: theme, scene, growth, privacy, panel size] --> Browser
    Nursery[omsync-nursery package: scenes and garden] --> Browser
    Brand[static/brand/: mascot and favicons from ink-studio] --> Browser
```

## Flow

### One edit

```mermaid
sequenceDiagram
    participant You
    participant Browser
    participant Server
    You->>Browser: Edit a field
    Browser->>Server: Send the field and its version
    Server-->>Browser: Checked HTML for that region
    Browser->>Browser: Swap the region and put focus back
    Browser-->>You: The result, or the error with your input kept
```

### Add a bank

```mermaid
flowchart LR
    Bank[Institution and bank] --> Accounts[Accounts to fetch]
    Accounts --> Sync[Sync with Chrome extension, then find files]
    Sync --> Map[Match statement accounts]
    Map --> Import[Preview and import]
```

### Add a store

```mermaid
flowchart LR
    Store[Amazon, Costco, eBay, or Walmart] --> Name[Name of the login]
    Name --> Card[Store card on the Receipts tab]
```

## Design decisions

- **Each setting has one location.** Machine settings (`data_dir`, `host`, `port`,
  `extension_browser_profile`, `check_updates`) live in `omsync.toml`. Tracked data lives in the
  database. Device preferences live in browser storage. The extension pairing hash lives in
  `extension-token.json`.
- **Extension setup lives in the Data sync header.** One popover manages the 4-state connection
  status (not paired, waiting, connected, update needed), one-time pairing code, guided Chrome
  install steps, and Chrome profile choice (`default` vs `omsync`).
- **Data sync has one tab for banks and one for stores.** Each provider card shows live inline
  handoff status while syncing and refreshes automatically when an extension-first sync completes.
- **Privacy mode blurs amounts on the screen.** It is not access control. Exports are not blurred.
- **Pages show only the last four digits of an account number.** Full numbers never go to the
  browser. Account mapping uses short-lived tokens.
- **The sign-in art and garden live in `omsync-nursery`.** Art changes stay in that repository;
  only a contract change touches both repositories.

## Terms

- **Rail:** the icon navigation on the left. It becomes bottom navigation on a phone.
- **Accounts panel:** the list of accounts beside the page.
- **Guides:** short walkthroughs in Settings. Read marks stay in this browser.
