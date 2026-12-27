// Citi adapter: runs the same-origin account discovery and OFX download
// requests from src/omsync/ingest/connectors/banks/citi.py inside the
// logged-in Citi tab.

const CITI_HOST = "online.citi.com";

function isCitiUrl(url) {
  try {
    return new URL(url).hostname === CITI_HOST;
  } catch {
    return false;
  }
}

async function runCitiInPage(accounts, startDateStr, endDateStr, clientIdFromCookie) {
  const ACCOUNTS_URL = "/gcgapi/prod/public/v1/v2/digital/customers/dashboardTiles/accountDetails";
  const isStatement = (text) => Boolean(text) && text.toUpperCase().includes("<OFX>");

  const formatUsDate = (iso) => {
    const [yyyy, mm, dd] = iso.split("-");
    return `${mm}/${dd}/${yyyy}`;
  };

  const readCookie = (name) => {
    const prefix = `${name}=`;
    for (const part of document.cookie.split(";")) {
      const trimmed = part.trim();
      if (trimmed.startsWith(prefix)) {
        return trimmed.slice(prefix.length);
      }
    }
    return "";
  };

  const clientId = clientIdFromCookie || readCookie("client_id");
  if (!clientId) {
    return {
      ok: false,
      needsSignIn: true,
      error: "Citi session cookie (client_id) was not found. Sign in to Citi first, then click Sync.",
    };
  }

  const headers = {
    "Content-Type": "application/json",
    Client_id: clientId,
    Accept: "application/json",
  };

  // 1. Discover credit card accounts.
  const accountsResp = await fetch(ACCOUNTS_URL, {
    method: "GET",
    credentials: "include",
    headers,
  });
  if (!accountsResp.ok) {
    return {
      ok: false,
      needsSignIn: accountsResp.status === 401 || accountsResp.status === 403,
      error: `Citi accounts request returned HTTP ${accountsResp.status}. Sign in first, then click Sync.`,
    };
  }

  let accountsJson;
  try {
    accountsJson = await accountsResp.json();
  } catch {
    return {
      ok: false,
      needsSignIn: true,
      error: "Citi did not return the accounts list. Sign in first, then click Sync.",
    };
  }

  const rawDetails = accountsJson?.creditCardAccount?.accountDetails;
  if (!Array.isArray(rawDetails)) {
    return {
      ok: false,
      needsSignIn: true,
      error: "Citi did not list its accounts. Sign in first, then click Sync.",
    };
  }

  const siteAccounts = rawDetails
    .filter((entry) => entry?.displayAccountNumber && entry?.accountId)
    .map((entry) => ({
      last4: String(entry.displayAccountNumber),
      key: String(entry.accountId),
    }));

  const startUs = formatUsDate(startDateStr);
  const endUs = formatUsDate(endDateStr);
  const items = [];
  const skipped = [];
  const fetchedKeys = new Set();

  for (const account of accounts) {
    const targetLast4 = (account.statement_account_id || account.last4 || "").slice(-4);
    const subfolder = account.statement_account_id || targetLast4;
    const matches = siteAccounts.filter((entry) => entry.last4 === targetLast4);
    if (matches.length === 0) {
      skipped.push(
        `Citi did not show the account ••${targetLast4}. If its card was reissued, add the new last four in omsync.`,
      );
      continue;
    }

    const newEntries = matches.filter((entry) => !fetchedKeys.has(entry.key));
    for (const entry of newEntries) {
      fetchedKeys.add(entry.key);
    }
    if (newEntries.length === 0) {
      continue;
    }

    const texts = [];
    for (const entry of newEntries) {
      const url = `/gcgapi/prod/public/v1/cbol/accounts/${encodeURIComponent(entry.key)}/transactions/download`;
      const body = {
        timePeriodFilter: {
          filterIndicator: "DATE_RANGE",
          groupFilterIndicator: "CUSTOM",
          startDate: startUs,
          endDate: endUs,
          displayValue: "Date range",
        },
        searchKeyword: null,
        creditCardTransactionType: null,
        selectedCardId: null,
        fileFormat: "OFX",
        moreTransactionsFlag: "false",
      };
      const resp = await fetch(url, {
        method: "POST",
        credentials: "include",
        headers,
        body: JSON.stringify(body),
      });
      texts.push(await resp.text());
    }

    texts.forEach((text, idx) => {
      if (isStatement(text)) {
        items.push({
          last4: targetLast4,
          subfolder,
          suffix: ".ofx",
          number: texts.length > 1 ? idx + 1 : null,
          text,
        });
      } else {
        const reason = text.trim()
          ? "the bank answered with something other than a statement"
          : "the bank returned an empty response";
        skipped.push(`Citi gave nothing for ••${targetLast4}: ${reason}`);
      }
    });
  }

  return {
    ok: true,
    items,
    skipped,
    discovered: siteAccounts.map((entry) => ({ last4: entry.last4 })),
  };
}

export const citiAdapter = {
  key: "citi",
  connectorKeys: ["citi"],
  kind: "bank",
  displayName: "Citi",
  matchesUrl: isCitiUrl,
  async fetchStatements(tabId, providerConfig, period) {
    let clientId = "";
    try {
      const cookie = await chrome.cookies.get({
        url: `https://${CITI_HOST}/`,
        name: "client_id",
      });
      clientId = cookie?.value || "";
    } catch {
      clientId = "";
    }

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: runCitiInPage,
      args: [providerConfig.accounts, period.start, period.end, clientId],
    });
    const outcome = results?.[0]?.result;
    if (!outcome) {
      return { ok: false, error: "Could not execute Citi sync inside the active tab." };
    }
    return outcome;
  },
};
