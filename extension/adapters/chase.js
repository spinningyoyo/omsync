// Chase adapter (personal and business): runs the same-origin download
// requests from src/omsync/ingest/connectors/banks/chase.py inside the
// logged-in Chase tab.

function isChaseUrl(url) {
  try {
    const host = new URL(url).hostname;
    return host === "secure.chase.com" || host.endsWith(".chase.com");
  } catch {
    return false;
  }
}

async function runChaseInPage(accounts, startDateStr, endDateStr) {
  if (window.location.hostname !== "secure.chase.com") {
    return {
      ok: false,
      needsSignIn: true,
      error: "Sign in to Chase first (until you are on secure.chase.com), then click Sync.",
    };
  }

  const OPTIONS_URL = "/svc/rr/accounts/secure/v1/account/activity/download/options/list";
  const CSRF_URL = "/svc/rl/accounts/secure/v1/csrf/token/list";
  const DDA_URL = "/svc/rr/accounts/secure/v1/account/activity/download/dda/list";
  const CARD_URL =
    "/svc/rr/accounts/secure/gateway/credit-card/transactions/inquiry-maintenance/" +
    "digital-transaction-activity/v1/transaction-activities";

  const formatDate = (iso) => iso.replaceAll("-", "");
  const isStatement = (text) => Boolean(text) && text.toUpperCase().includes("<OFX>");

  const apiHeaders = (contentType) => ({
    Accept: "application/json, text/plain, */*",
    "Content-Type": contentType,
    "x-jpmc-csrf-token": "NONE",
    "x-jpmc-channel": "id=C30",
    "x-jpmc-client-request-id": crypto.randomUUID(),
  });

  const explainError = (text) => {
    try {
      const body = JSON.parse(text);
      const parts = [body?.serviceErrorCode, body?.errorDescription].filter(Boolean);
      if (parts.length > 0) {
        return parts.join(": ");
      }
    } catch {
      // Non-JSON response body.
    }
    return text.trim()
      ? "the bank answered with something other than a statement"
      : "the bank returned an empty response";
  };

  // 1. Discover downloadable accounts.
  const optionsResp = await fetch(OPTIONS_URL, {
    method: "POST",
    credentials: "include",
    headers: apiHeaders("application/x-www-form-urlencoded; charset=UTF-8"),
  });
  if (!optionsResp.ok) {
    return {
      ok: false,
      needsSignIn: optionsResp.status === 401 || optionsResp.status === 403,
      error: `Chase accounts request returned HTTP ${optionsResp.status}. Sign in first, then click Sync.`,
    };
  }

  let optionsJson;
  try {
    optionsJson = await optionsResp.json();
  } catch {
    return {
      ok: false,
      needsSignIn: true,
      error: "Chase did not return the accounts list. Sign in first, then click Sync.",
    };
  }

  const rawOptions = optionsJson?.downloadAccountActivityOptions;
  if (!Array.isArray(rawOptions)) {
    return {
      ok: false,
      needsSignIn: true,
      error: "Chase did not list downloadable accounts. Sign in first, then click Sync.",
    };
  }

  const siteAccounts = rawOptions
    .filter((entry) => entry?.mask && entry?.accountId)
    .map((entry) => ({
      last4: String(entry.mask),
      key: String(entry.accountId),
      summaryType: entry.summaryType || "",
    }));

  // 2. Fetch CSRF token for download requests.
  const csrfResp = await fetch(CSRF_URL, {
    method: "POST",
    credentials: "include",
    headers: apiHeaders("application/x-www-form-urlencoded; charset=UTF-8"),
  });
  let csrfToken = "";
  try {
    const csrfJson = await csrfResp.json();
    csrfToken = csrfJson?.csrfToken || "";
  } catch {
    csrfToken = "";
  }
  if (!csrfToken) {
    return {
      ok: false,
      error: "Chase did not return a download token. Refresh the Chase tab and try again.",
    };
  }

  const startCompact = formatDate(startDateStr);
  const endCompact = formatDate(endDateStr);
  const items = [];
  const skipped = [];
  const fetchedKeys = new Set();

  for (const account of accounts) {
    const targetLast4 = (account.statement_account_id || account.last4 || "").slice(-4);
    const subfolder = account.statement_account_id || targetLast4;
    const matches = siteAccounts.filter((entry) => entry.last4 === targetLast4);
    if (matches.length === 0) {
      skipped.push(
        `Chase did not show the account ••${targetLast4}. If its card was reissued, add the new last four in omsync.`,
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
      let resp;
      if (entry.summaryType === "DDA") {
        const body = new URLSearchParams({
          dateHi: endCompact,
          dateLo: startCompact,
          statementPeriodId: "ALL",
          transactionType: "ALL",
          filterTranType: "ALL",
          downloadType: "QFX",
          accountId: entry.key,
          csrftoken: csrfToken,
          submit: "Submit",
        });
        resp = await fetch(DDA_URL, {
          method: "POST",
          credentials: "include",
          headers: {
            Accept: "application/json, text/plain, */*",
            "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
          },
          body: body.toString(),
        });
      } else {
        const query = new URLSearchParams({
          "end-date": endCompact,
          "start-date": startCompact,
          "account-activity-download-type-code": "QFX",
          "digital-account-identifier": entry.key,
          csrftoken: csrfToken,
          submit: "Submit",
          "eligibility-indicator": "true",
        });
        resp = await fetch(`${CARD_URL}?${query.toString()}`, {
          method: "GET",
          credentials: "include",
          headers: apiHeaders("application/json; charset=UTF-8"),
        });
      }
      texts.push(await resp.text());
    }

    const extractAcctId = (text) => {
      const match = /<ACCTID>\s*([^<\r\n]+)/i.exec(text);
      return match ? match[1].trim() : "";
    };
    const normalizeForDedup = (text) =>
      text.replace(/<ACCTID>\s*[^<\r\n]+/i, "<ACCTID>__OMSYNC_DEDUP__");

    const uniqueStatements = [];
    const seenByContent = new Map();
    const preferredAcctId = account.statement_account_id || "";
    for (const text of texts) {
      if (!isStatement(text)) {
        skipped.push(`Chase gave nothing for ••${targetLast4}: ${explainError(text)}`);
        continue;
      }
      const key = normalizeForDedup(text);
      const acctId = extractAcctId(text);
      const existingIdx = seenByContent.get(key);
      if (existingIdx === undefined) {
        seenByContent.set(key, uniqueStatements.length);
        uniqueStatements.push({ text, acctId });
      } else if (preferredAcctId && acctId === preferredAcctId) {
        uniqueStatements[existingIdx] = { text, acctId };
      }
    }

    uniqueStatements.forEach(({ text }, idx) => {
      items.push({
        last4: targetLast4,
        subfolder,
        suffix: ".ofx",
        number: uniqueStatements.length > 1 ? idx + 1 : null,
        text,
      });
    });
  }

  return {
    ok: true,
    items,
    skipped,
    discovered: siteAccounts.map((entry) => ({ last4: entry.last4 })),
  };
}

export const chaseAdapter = {
  key: "chase",
  connectorKeys: ["chase", "chase_business"],
  kind: "bank",
  displayName: "Chase",
  matchesUrl: isChaseUrl,
  async fetchStatements(tabId, providerConfig, period) {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: runChaseInPage,
      args: [providerConfig.accounts, period.start, period.end],
    });
    const outcome = results?.[0]?.result;
    if (!outcome) {
      return { ok: false, error: "Could not execute Chase sync inside the active tab." };
    }
    return outcome;
  },
};
