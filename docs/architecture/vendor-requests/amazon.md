# Amazon requests

## Purpose

Amazon order and refund receipts come from Amazon's Iris payments API and printable invoice pages.
The API needs an authenticated session and an `x-amzn-upx-token` from the page state.

## Context

Amazon protects payments and transactions with AWS WAF and session authentication. Requests must
run inside a signed-in tab on `www.amazon.com`, so browser session cookies and bot-protection tokens
apply automatically.

| State | Storage and address |
|---|---|
| Signed in | Address is `amazon.com/cpe/yourpayments/transactions`. `window.__NEXT_DATA__` holds `token` (`x-amzn-upx-token`) and `transactionList`. |
| Signed out | The browser redirects to `amazon.com/ap/signin`. `token` is absent. |

## Flow

```mermaid
sequenceDiagram
    participant D as Downloader
    participant T as Signed-in tab
    participant A as Amazon Payments API
    participant I as Amazon Invoices
    D->>T: Read UPX token and initial transactions from __NEXT_DATA__
    loop While more transactions in date range
        D->>T: Execute POST get-transactions with cursor
        T->>A: POST payments-portal/data/iris/live/v1/data/manage/get-transactions
        A-->>T: Batch of card charges, refunds, and order IDs
        T-->>D: Transaction batch
    end
    loop Each unique order ID
        alt Receipt already on disk
            D->>D: Skip invoice download
        else New order
            D->>T: Execute GET invoice
            T->>I: GET gp/css/summary/print.html?orderID={order_id}
            I-->>T: Printable invoice HTML
            T-->>D: HTML
            D->>D: Parse line items, unit prices, tax
            D->>D: Save as receipts/AMAZON/<login>/<year>/<order_id>.json
        end
    end
```

## Design decisions

- **Read orders only from the payment history, not from the data export.** The data export did
  not give the card charge of each shipment or the gift card amount. The payment history gives each
  card charge. See [ADR 0003](../../adr/0003-read-amazon-orders-from-the-payment-history.md).
- **Discrete, atomic files per order.** Receipts save to
  `receipts/AMAZON/<login>/<year>/<order_id>.json`.
- **Skip orders already on disk, and reconcile settled charges.** The downloader does not write an
  order again when it has no new charge or refund. An order on disk keeps its items, so it needs no
  invoice request. When a charge settles on a later date, incoming charges reconcile by transaction
  key or settlement window so the settled charge replaces the earlier date instead of duplicating
  it.
- **Fail loudly when Amazon changes its format or asks for a new sign-in.** The adapter stops with
  an error when the payment method format is unknown, the payments API returns an unexpected shape,
  or a printable invoice redirects to sign-in, shows a verification check, or lists no items. It
  never saves a placeholder order when an invoice request fails. Amazon Pay orders (`P01-...`)
  skip retail printable invoices and save an empty item list with the merchant descriptor.
- **Store raw invoice prices, quantities, and tax.** Each item row on the printable invoice is read
  as one unit with its raw unit price, quantity badge, and order tax. Allocation and tax spreading
  happen in omsync, not in the extension.
- **Send requests from the page.** Same-origin `fetch` inside the extension's `MAIN`-world tab
  script inherits the browser's TLS fingerprint, AWS WAF cookies, and session cookies. Direct
  requests from outside the browser fail with HTTP 403 Forbidden.
- **Exact card charges make split-charge searches rare.** The `get-transactions` API gives each
  card charge, its transaction key, the last four digits of its card (from `paymentMethodName` or
  `paymentMethodNumber.lastDigits`), and each refund with its order ID. omsync searches for
  transactions that add up to the total only when no transaction has a stated charge.

## Terms

- **x-amzn-upx-token:** security token embedded in the page state, required by the payments portal API.
- **orderData:** list of order display strings (`Order #...`) returned on each payment or refund transaction.
- **printable invoice:** printer-friendly HTML summary providing item titles, unit prices, and tax breakdown.
