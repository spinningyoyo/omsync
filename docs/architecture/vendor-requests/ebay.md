# eBay requests

## Purpose

eBay purchase receipts come from eBay's purchase history AJAX endpoint and individual order detail
pages. Last validated live: 2026-12-26.

## Context

The extension adapter runs inside a signed-in tab on `www.ebay.com`, reusing the browser's session
cookies.

| State | Page signal |
|---|---|
| Signed in | Purchase history endpoint `/mye/myebay/ajax/v2/purchase/mp/get` returns purchase modules. |
| Signed out | Greeting `#gh-ug` asks to sign in, or the endpoint redirects to sign-in. |

## Flow

```mermaid
sequenceDiagram
    participant A as Extension adapter
    participant T as Signed-in tab
    participant E as eBay
    loop Paginated purchase history in date range
        A->>T: GET /mye/myebay/ajax/v2/purchase/mp/get
        T->>E: Same-origin fetch
        E-->>T: Order summaries and order IDs
    end
    loop Each new order ID
        A->>T: GET order details page
        T->>E: Same-origin fetch
        E-->>T: Order HTML with items, shipping, tax, payment last four
        A-->>A: Normalize order JSON and upload to omsync
    end
```

## Design decisions

- **Skip already-held orders.** The adapter checks `held_ids` before fetching order detail pages.
- **Run inside the signed-in tab (`MAIN` world).** Inherits session cookies and avoids bot blocks.

## Terms

- **Module ID (`122164`):** eBay's purchase history module identifier for the AJAX endpoint.
