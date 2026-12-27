# Chase requests

## Purpose

Chase downloads need a CSRF token from a token endpoint. Personal and Business use the same
downloads and separate logins, so each has its own provider key. Last validated live: 2026-11-07
(Personal) and 2026-11-13 (Business).

## Context

You sign in to Chase normally in Chrome, completing any code or app approval yourself. Once signed
in, the extension adapter requests the account list and statement files from inside the Chase tab:

- **Signed in:** the download account list answers `200`.
- **Signed out:** the account list answers `401`.

## Flow

```mermaid
sequenceDiagram
    participant A as Extension adapter
    participant B as Chase
    A->>B: POST the download account list
    B-->>A: Each account's ID, last four, and type
    A->>B: POST the token endpoint
    B-->>A: csrfToken, the same for the whole session
    A->>B: Checking: POST ID, dates, token. Card: GET ID, dates, token
    B-->>A: QFX
```

## Design decisions

- **The `x-jpmc-csrf-token` header is not the token.** Its value is `NONE`. The real token is the
  `csrftoken` field.
- **A card request must send `eligibility-indicator=true`.** Without it, Business returns status
  500. omsync sends it for both logins, as the site does.
- **Business can list one card two times, with two IDs.** omsync downloads both. Import joins the
  repeated rows.

## Terms

- **CSRF token:** a value that the download request must carry. Chase issues it per session.
