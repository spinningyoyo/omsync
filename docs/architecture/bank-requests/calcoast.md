# California Coast Credit Union requests

## Purpose

California Coast Credit Union (`digital.calcoastcu.org`) exports checking, savings, and loan
activity as OFX files through its Kony RBObjects API. Each request carries the Kony session claim
token from page globals.

## Context

The adapter runs inside a signed-in tab on `digital.calcoastcu.org`.

| State | Page globals |
|---|---|
| Signed in | `window.kony.sdk.getCurrentInstance().currentClaimToken` (or `window.KNYMobileFabric.currentClaimToken`) holds a non-empty claim token. |
| Signed out | Claim token is absent, or the account list returns unauthorized. |

## Flow

```mermaid
sequenceDiagram
    participant A as Extension adapter
    participant C as CalCoast RBObjects API
    A->>A: Read currentClaimToken from Kony SDK
    A->>C: POST Accounts/getAccountsPostLoginGWJavaService
    C-->>A: Account list with SHARE/LOAN account IDs
    loop Each configured account
        A->>C: POST objects/DownloadTransaction (OFX, date range)
        C-->>A: OFX statement
    end
```

## Design decisions

- **Run inside the signed-in tab (`MAIN` world).** Reading `window.kony` and sending same-origin
  requests preserves the Kony claim token and session cookies.
- **Validate `<OFX>` in the response.** An expired session can answer HTTP 200 with HTML instead of
  statement data, so the adapter checks for `<OFX>` before accepting a file.

## Terms

- **`currentClaimToken`:** Kony MobileFabric session token sent with RBObjects requests.
- **Account ID:** structured identifier (`SHARE-...` or `LOAN-...`) returned by the account list.
