# Reconstructing vendor requests

## Purpose

An extension adapter sends the request that the store website sends. A direct request survives a
page redesign. This page shows how to find that request and prove that it works. Each vendor page
gives the date of its last live test.

## Context

```mermaid
flowchart LR
    Capture[Extension tab capture or scripts/bank_record.py] --> Trace[scripts/bank_trace.py]
    Trace --> Finding[Vendor page in this folder]
    Finding --> Adapter[extension/adapters/]
```

| Vendor | Token or session signal | Where it comes from |
|---|---|---|
| [Amazon](amazon.md) | `x-amzn-upx-token` | Page props (`__NEXT_DATA__`) on transactions page |
| [Costco](costco.md) | Bearer token (`idToken`) and `clientID` | Browser local or session storage |
| [eBay](ebay.md) | Browser session cookies | Signed-in `ebay.com` tab |
| [Walmart](walmart.md) | Browser session cookies + `userAppVersion` | Signed-in `walmart.com` tab (`MAIN` world, zero CDP) |

## Flow

```mermaid
flowchart TD
    subgraph Find ["1. Find the request"]
        Record[Record real website actions] --> Request[Find the request that returned receipt data]
        Request --> Sort{What is each value?}
        Sort -->|Constant, date, or barcode| Rule[Note how to make it]
        Sort -->|Long and opaque| Search[Search earlier traffic for the exact value]
        Search -->|Not found| Script[Read the script that sent it]
        Search -->|Found| Source[Note the first source]
        Script --> Source
    end
    subgraph Prove ["2. Prove it"]
        Replay[Rebuild and replay from a signed-in tab] --> Same{Same bytes or data as the browser?}
        Same -->|Yes| Vary[Change one input at a time]
    end
    Rule --> Replay
    Source --> Replay
    Same -->|No| Request
    Vary --> Write[Write the finding on the vendor page]
```

## Design decisions

- **Run requests inside the signed-in tab (`MAIN` world).** Protection scripts such as PerimeterX,
  Kasada, and AWS WAF attach headers and cookies to requests started from the page. Direct requests
  from outside the browser or with remote debugging attached fail.
- **Find a value by its content, not its name.** Names change between site releases. Search local
  storage, session storage, and page scripts for the value itself.
- **Keep secrets out of captures.** Use the extension's redacted trace export (or a temporary
  browser profile). Do not save sign-in bodies. Delete captures after use.

## Terms

- **Capture:** a recording of website traffic, cookies, and storage.
- **Replay:** the rebuilt request sent from a signed-in tab.
- **Receipt summary:** the list of purchase headers with identifiers.
- **Receipt detail:** the complete receipt lines, item codes, and tender details.
