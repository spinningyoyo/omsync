# Walmart requests

## Purpose

Walmart online and in-store order receipts come from Walmart's `PurchaseHistoryV3` and `getOrder`
GraphQL endpoints. Last validated live: 2026-12-26.

## Context

Walmart protects `www.walmart.com` with PerimeterX, which blocks any browser session opened with
remote debugging (`--remote-debugging-port`) or WebDriver. The extension adapter runs in the `MAIN`
world of a clean, signed-in Chrome tab with zero CDP attached.

| State | Page signal |
|---|---|
| Signed in | `window.__NEXT_DATA__` holds account metadata, and `PurchaseHistoryV3` returns order pages. |
| Signed out | Account menu asks to sign in, or GraphQL answers unauthorized. |

## Flow

```mermaid
sequenceDiagram
    participant A as Extension adapter
    participant T as Signed-in tab (zero CDP)
    participant W as Walmart Orchestra GraphQL
    loop PurchaseHistoryV3 pages in date range
        A->>T: GET /orchestra/cph/graphql/PurchaseHistoryV3/...
        T->>W: Same-origin fetch with session cookies and correlation ID
        W-->>T: Order summaries
    end
    loop Each new or changed order (concurrency 2)
        A->>T: GET /orchestra/orders/graphql/getOrder/...
        T->>W: Same-origin fetch
        W-->>T: Full order JSON (items, taxes, payments, returns)
        A-->>A: Upload order JSON to omsync
    end
```

## Design decisions

- **Zero remote debugging.** Running through the Chrome extension in a normal tab avoids
  PerimeterX blocks without trying to evade anti-bot challenges. See
  [ADR 0004](../../adr/0004-use-chrome-extension-instead-of-browser-automation.md).
- **Low concurrency and skip already-held orders.** Order detail fetches run at concurrency 2 and
  skip orders already stored in omsync unless updated.
- **Read `userAppVersion` cookie for platform version headers.** Matches the live web app headers.

## Terms

- **PurchaseHistoryV3:** Walmart's paginated order list GraphQL operation.
- **getOrder:** Walmart's per-order detail GraphQL operation covering online and in-store orders.
