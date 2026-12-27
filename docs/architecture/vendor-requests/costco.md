# Costco requests

## Purpose

Costco warehouse receipts and Costco.com online orders come from Costco's order GraphQL API. The
API needs a bearer token (`idToken`) and client ID from browser storage. Last validated live:
2026-12-26. Not tested live: gas station and car wash receipts.

## Context

Costco protects the order API with Kasada bot mitigation. Requests run inside a signed-in tab on
`www.costco.com`, so browser session cookies and bot-protection headers apply automatically.

| State | Storage and address |
|---|---|
| Signed in | `localStorage` or `sessionStorage` holds `idToken` (or MSAL `IdToken`). |
| Signed out | Browser redirects to `signin.costco.com`; `idToken` is absent. |

## Flow

```mermaid
sequenceDiagram
    participant A as Extension adapter
    participant T as Signed-in tab
    participant C as Costco GraphQL API
    A->>T: Read idToken and clientID from storage
    A->>T: Query receiptsWithCounts (3-month chunks)
    T->>C: POST /ebusiness/order/v1/orders/graphql
    C-->>T: Warehouse receipts with line items and tenders
    A->>T: Query getOnlineOrders + getOrderDetails
    T->>C: POST /ebusiness/order/v1/orders/graphql
    C-->>T: Costco.com online orders
    A-->>A: Skip already-held IDs, upload new/changed JSON to omsync
```

## Design decisions

- **Cover both warehouse receipts and Costco.com online orders.** Online order IDs use an
  `online-` prefix so they never collide with warehouse barcodes.
- **Skip receipts already held by omsync.** The extension receives `held_ids` in config and skips
  unchanged orders before requesting details.
- **Send requests from the page (`MAIN` world).** Page-context requests inherit the origin, session
  cookies, and Kasada SDK telemetry (`x-kpsdk-*`).
- **Dates format as `M/DD/YYYY` in quarterly chunks.** Avoids server query limits.

## Terms

- **transactionBarcode:** unique identifier of a warehouse receipt, used as the file stem.
- **itemIdentifier:** Costco's one-letter product classification, such as `E` for food.
- **tenderArray:** payment methods recorded on a warehouse receipt.
