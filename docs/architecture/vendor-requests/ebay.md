# eBay requests

## Purpose

eBay purchase receipts come from eBay's purchase history AJAX endpoint and individual order detail
pages. Last validated live: 2026-12-26.

## Context

The extension adapter runs inside a signed-in tab on `www.ebay.com`, reusing the browser's session
cookies.

| State | Page signal |
|---|---|
| Signed in | `.gh-identity__greeting` (or `#gh-ug`) shows the member greeting, and `/mye/myebay/ajax/v2/purchase/mp/get` returns purchase modules. |
| Signed out | Header shows `Sign in`, or the endpoint redirects to `signin.ebay.com`. |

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
- **Split cross-subdomain fetches across tab and service worker.** Purchase history runs inside the
  signed-in `www.ebay.com` tab (`MAIN` world); order detail pages on `order.ebay.com` are fetched
  from the extension service worker using host permissions to avoid cross-subdomain CORS errors.
- **Fail loudly on auth or format changes.** The adapter stops with an error when the purchase
  history response, order detail fetch, or `__APP_INITIAL_STATE__` structure fails.
- **Deduplicate repeated payment instruments and separate refunds.** eBay order details can list
  the same payment instrument more than once; the adapter writes each unique charge once and puts
  refund instruments in a separate `refunds` list.
- **Scope combined-checkout items to the order.** When eBay's printable summary includes items from
  sibling orders in the same checkout, the adapter narrows items to the ones shown on that order's
  shipment cards.

## Terms

- **Module ID (`122164`):** eBay's purchase history module identifier for the AJAX endpoint.
