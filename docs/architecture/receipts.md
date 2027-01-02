# Receipts

## Purpose

A receipt says what a purchase or refund contained. omsync uses store receipts from Amazon, Costco,
eBay, and Walmart to split a charge into categories. A receipt never creates money.

## Context

```mermaid
flowchart LR
    Ext[Chrome extension sync] --> Files[Amazon, Costco, eBay, and Walmart files]
    Files --> Receipts
    Keywords[Vendor keyword lists] --> Receipts
    Ledger[(Ledger)] --> Receipts
    Receipts -->|category or splits, receipt link| Ledger
```

## Flow

```mermaid
flowchart TD
    Files[Receipt files] --> Facts[Read items and charges]
    Facts --> Payer{Paid by a tracked card?}
    Payer -->|Paid elsewhere| Skip[Skip]
    Payer -->|Unknown| Review[Review only]
    Payer -->|Yes| Match{One transaction fits?}
    Match -->|No or several| Review
    Match -->|Yes| Link[Link receipt to transaction]
    Link --> Origin{Manual category?}
    Origin -->|Yes| Keep[Keep manual category and memo]
    Origin -->|No| Items[Categorize items with the vendor's keywords]
    Items -->|No keyword| Code[Category for the vendor's item code]
    Items --> Apply[Apply link, category, or splits as one batch]
    Code --> Apply
    Keep --> Apply
    class Review waits
    classDef waits fill:#fde68a,stroke:#b45309,stroke-width:2px,color:#1f1f1f
```

## Design decisions

- **A receipt applies only to one matching transaction.** Amount, sign, payee, card, and date window
  must match exactly one transaction. If more than one matches, the receipt waits for review.
  Peer-to-peer transfer payees do not match store receipts.
- **Linking does not wait for categorization.** When a charge matches one transaction, omsync links
  the receipt even if you set a manual category or if an item needs a keyword. Manual categories
  and transaction memos do not change. When you add the missing keywords later, omsync splits the
  linked transaction.
- **Safe receipt revisions update in place.** When a linked receipt changes and its charge amount
  and transaction still match, omsync updates the link revision and refreshes receipt splits
  without changing manual categories. If the amount or transaction no longer matches, the receipt
  waits for review.
- **A receipt with an unknown card does not apply automatically.** Amount and date cannot prove the
  purchase is yours. When one transaction fits, you can confirm and link it from Reconcile.
- **Receipts without item lines still link.** When a receipt has no item breakdown (such as Amazon
  Pay), omsync links it without creating placeholder items or sending it to keyword triage. When a
  refund has no item breakdown, it inherits its parent order's category if all parent items share
  one category.
- **You add each card number to its account.** omsync does not add a number from matches, because a
  match is evidence, not proof.
- **The period limits what applies, not the evidence.** A shorter period cannot make an ambiguous
  match unique.
- **Amazon orders come from payment history, not the data export.** See
  [ADR 0003](../adr/0003-read-amazon-orders-from-the-payment-history.md). A charge with no card
  counts as a gift card or points offset so items keep their full price. A refund with no card
  counts as a gift card refund and expects no card credit. An order file with no charges and only
  refunds produces only its refund receipts. Amazon payee matching includes Amazon Pay (`AMZ*`)
  descriptors.
- **Costco covers both warehouse receipts and Costco.com online orders.** Warehouse receipts use a
  5-day posting window; online orders use a 14-day window from shipment and include online fees and
  shop-card tenders. A reward or shop card is a line of the split so items keep their full price.
- **Walmart covers online and in-store orders.** Raw GraphQL payloads parse into nullable models
  using `Decimal` (converted to integer cents), with returns and refunds modeled as refund
  receipts. Cancelled order groups are ignored so cancelled orders do not create receipts. When
  Walmart omits per-tender amounts, matching checks for one transaction on a listed card that
  equals the order total.
- **eBay orders separate charges from refunds and match order IDs.** When eBay's order page shows a
  combined checkout total instead of the per-order card charge, matching uses the eBay order ID in
  the statement payee on the order's card. Refund entries emit separate refund receipts.
- **An item with no keyword takes the category of its item code, when you choose one.** Costco
  marks food with a code. A keyword always wins over an item code.
- **Each vendor is one entry in a registry.** Matching, keyword lists, and the Categories page read
  the registry rather than hardcoding vendor names.
- **The Receipts pages show each receipt's match status and reason.** Non-matched receipts are
  separated into `Unmatched`, `Ambiguous`, `Unknown card`, `Incomplete`, `Changed`,
  `Paid elsewhere`, and `No card charge` so skipped cards and non-card orders do not hide real
  unmatched or incomplete receipts. Non-card receipts do not enter Reconcile review.

## Terms

- **Charge:** the amount of a receipt that one transaction on one account paid.
- **Receipt match:** the link from a charge to its transaction.
- **Vendor login:** one store sign-in's receipts. It is a receipt provider (see [sync](sync.md)).
- **Item code:** a vendor's own class for an item, such as Costco's food code.
