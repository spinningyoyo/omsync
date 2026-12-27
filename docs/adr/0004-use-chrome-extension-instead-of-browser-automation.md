---
status: accepted
---

# Use a Chrome extension instead of browser automation

## Context

omsync fetches statement files and itemized receipts from bank and store websites. Earlier
versions ran server-driven Chrome automation (Selenium and Chrome DevTools Protocol with
`--remote-debugging-port`) together with an optional Bitwarden vault integration to type logins
and drive MFA prompts.

Banks and stores keep deploying stricter anti-bot systems, such as PerimeterX, Kasada, and AWS
WAF. These checks detect WebDriver, `--remote-debugging-port`, and automated browser sessions.
Fixing one site breaks another, turning maintenance into an endless game of cat and mouse:

- Walmart blocked any session with remote debugging attached and tainted the browser profile.
- Every login flow change, CAPTCHA, or MFA screen required fragile state-machine workarounds.
- Supporting automated logins forced omsync to carry Bitwarden CLI, system keychain, and master
  password handling.

## Decision

Replace server-driven browser automation and the Bitwarden vault integration with a local Chrome
extension and a drop-folder fallback.

- The user signs in normally in their own Chrome browser, using any password manager and passing
  MFA or anti-bot checks as a human.
- The extension runs same-origin requests inside the signed-in tab without remote debugging for
  sync, binds each provider to a SHA-256 account fingerprint to prevent cross-account uploads, and
  posts statements and receipts to `127.0.0.1` over a bearer-token-authenticated API with an
  offline retry queue.
- Drop folders remain for manual statement files and for providers whose connector is removed.

## Consequences

- Sites with strict anti-bot protection work cleanly, including Walmart, Costco (warehouse and
  online orders), Amazon, eBay, and all supported banks.
- Selenium, remote debugging for sync, Bitwarden CLI, keyring, and vault code are removed.
- Sync is human-driven from the web app or extension popup; unattended background sync,
  `omsync sync --all`, and `omsync receipts fetch` are removed.
- Users install and pair the Chrome extension once, and keep it in sync with omsync updates.
- Websites can still change their internal request formats, so adapters still need live validation
  when a site changes.
