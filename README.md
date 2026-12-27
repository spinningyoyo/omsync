# omsync

omsync is a local, single-user personal finance tracker for macOS and Windows. It turns bank
statements and store receipts into one ledger, reconciles transfers and loans, and plans budgets
and goals. The name plays on ออมสิน (om sĭn), Thai for saving money.

> Pull requests are by invitation only. Open an issue first. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Install and start

No `git` or Python setup is needed. Your financial data lives in `~/omsync-data`.

**macOS:**

```sh
curl -fsSL https://raw.githubusercontent.com/spinningyoyo/omsync/main/scripts/install.sh | sh
```

Open `~/Applications/omsync.app` (or run `omsync serve --open`). To update later, quit omsync and
double-click `~/Applications/Update omsync.command` (or run `omsync update`).

**Windows (PowerShell):**

```powershell
irm https://raw.githubusercontent.com/spinningyoyo/omsync/main/scripts/install.ps1 | iex
```

Double-click **omsync** on your Desktop (or run `omsync serve --open`). To update later, quit
omsync and run **Update omsync** from the Start Menu (or `omsync update`).

### First run

1. Sign in with your computer's owner check (Touch ID, Windows Hello, or login password).
2. Open **Settings → Data sync → Extension** and follow the 3-step guide to load and pair the
   bundled Chrome extension once.
3. Add banks and stores on **Data sync**, or try the built-in walkthroughs in **Settings → Guides**.

To try the made-up demo without creating a ledger, run `omsync serve --demo`.

## Development

```sh
git clone https://github.com/spinningyoyo/omsync && cd omsync
uv sync
git config core.hooksPath .githooks
sh scripts/check.sh
uv run pytest -q
```

See [docs/README.md](docs/README.md) for architecture and [AGENTS.md](AGENTS.md) for engineering
rules.

## Licence

omsync is licensed under [AGPL-3.0-only](LICENSE). Copyright (C) 2026 spinningyoyo.

Includes code adapted from [Sure](https://github.com/we-promise/sure) (AGPL-3.0) and third-party
web assets listed in [VENDOR.md](src/omsync/web/static/vendor/VENDOR.md). Bank and store logos are
trademarks of their owners; omsync has no affiliation with them.
