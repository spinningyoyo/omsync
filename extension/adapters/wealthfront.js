// Wealthfront adapter: runs the same-origin cash account discovery and CSV
// download requests from src/omsync/ingest/connectors/banks/wealthfront.py
// inside the logged-in Wealthfront tab.

function isWealthfrontUrl(url) {
  try {
    const host = new URL(url).hostname;
    return host === "wealthfront.com" || host.endsWith(".wealthfront.com");
  } catch {
    return false;
  }
}

async function runWealthfrontInPage(accounts, startDateStr, endDateStr, xsrfFromCookie) {
  const OVERVIEWS_URL = "/capitan/v1/accounts/overviews2";
  const ACCOUNT_IDS_URL = "/api/wealthfront_accounts/get_account_ids_for_user";
  const isStatement = (text) =>
    Boolean(text) && text.includes("Transaction date,Description,Type,Amount");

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

  const rawXsrf = xsrfFromCookie || readCookie("xsrf");
  const xsrf = rawXsrf ? decodeURIComponent(rawXsrf) : "";
  if (!xsrf) {
    return {
      ok: false,
      needsSignIn: true,
      error:
        "Wealthfront session cookie (xsrf) was not found. Sign in to Wealthfront first, then click Sync.",
    };
  }

  const apiHeaders = {
    Accept: "*/*",
    "WF-App-Id": "wf-web",
    "X-Csrf-Token": xsrf,
  };
  const csvHeaders = {
    Accept: "text/csv, text/plain, */*",
    "WF-App-Id": "wf-web",
    "X-Csrf-Token": xsrf,
  };

  // 1. Discover cash accounts.
  const overviewsResp = await fetch(OVERVIEWS_URL, {
    method: "GET",
    credentials: "include",
    headers: apiHeaders,
  });
  if (!overviewsResp.ok) {
    return {
      ok: false,
      needsSignIn: overviewsResp.status === 401 || overviewsResp.status === 403,
      error: `Wealthfront accounts request returned HTTP ${overviewsResp.status}. Sign in first, then click Sync.`,
    };
  }

  let overviewsJson;
  try {
    overviewsJson = await overviewsResp.json();
  } catch {
    return {
      ok: false,
      needsSignIn: true,
      error: "Wealthfront did not return the accounts list. Sign in first, then click Sync.",
    };
  }

  const rawOverviews = overviewsJson?.overviews;
  if (!Array.isArray(rawOverviews)) {
    return {
      ok: false,
      needsSignIn: true,
      error: "Wealthfront did not list its accounts. Sign in first, then click Sync.",
    };
  }

  const cashAccounts = rawOverviews.filter(
    (acc) => acc?.type === "cash-account" || String(acc?.accountType || "").includes("CASH"),
  );
  const extIds = cashAccounts.map((acc) => String(acc?.accountId || "")).filter(Boolean);

  // 2. Map external IDs -> internal IDs.
  let idMap = {};
  if (extIds.length > 0) {
    try {
      const idResp = await fetch(
        `${ACCOUNT_IDS_URL}?accountIds=${encodeURIComponent(extIds.join(","))}`,
        { method: "GET", credentials: "include", headers: apiHeaders },
      );
      if (idResp.ok) {
        const idJson = await idResp.json();
        idMap = idJson?.data || {};
      }
    } catch {
      idMap = {};
    }
  }

  // 3. Collect last4 candidates for each cash account.
  const siteAccounts = [];
  for (const extId of extIds) {
    const intId = idMap[extId] != null ? String(idMap[extId]) : "";
    const candidates = new Set();

    const readDebitNumbers = async (id) => {
      try {
        const resp = await fetch(`/capitan/v1/accounts/${encodeURIComponent(id)}/debit/status`, {
          method: "GET",
          credentials: "include",
          headers: apiHeaders,
        });
        if (!resp.ok) {
          return [];
        }
        const status = await resp.json();
        return [
          status?.accountRoutingInfo?.identifiers?.accountNumber,
          status?.directDepositInfo?.identifiers?.accountNumber,
          status?.accountNumber,
        ].filter(Boolean);
      } catch {
        return [];
      }
    };

    let nums = await readDebitNumbers(extId);
    if (nums.length === 0 && intId) {
      nums = await readDebitNumbers(intId);
    }
    for (const num of nums) {
      candidates.add(String(num).slice(-4));
    }

    if (intId) {
      try {
        const detailResp = await fetch(
          `/api/wealthfront_accounts/${encodeURIComponent(intId)}/details`,
          { method: "GET", credentials: "include", headers: apiHeaders },
        );
        if (detailResp.ok) {
          const details = await detailResp.json();
          if (details?.accountName) {
            candidates.add(String(details.accountName).slice(-4));
          }
        }
      } catch {
        // Optional detail lookup.
      }
    }

    candidates.add(extId.slice(-4));
    for (const last4 of candidates) {
      if (last4) {
        siteAccounts.push({ last4, key: extId });
      }
    }
  }

  const uniqueKeys = new Set(siteAccounts.map((entry) => entry.key));
  const startYear = Number.parseInt(startDateStr.slice(0, 4), 10);
  const endYear = Number.parseInt(endDateStr.slice(0, 4), 10);

  const items = [];
  const skipped = [];
  const fetchedKeys = new Set();

  for (const account of accounts) {
    const targetLast4 = (account.statement_account_id || account.last4 || "").slice(-4);
    const subfolder = account.statement_account_id || targetLast4;
    let matches = siteAccounts.filter((entry) => entry.last4 === targetLast4);
    if (matches.length === 0 && uniqueKeys.size === 1 && siteAccounts.length > 0) {
      matches = [siteAccounts[0]];
    }
    if (matches.length === 0) {
      skipped.push(
        `Wealthfront did not show the account ••${targetLast4}. Check its last four digits in omsync.`,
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
      // 4. Determine available year filters covering [startYear, endYear].
      let filterIds = ["all"];
      try {
        const filtersResp = await fetch(
          `/capitan/v1/accounts/${encodeURIComponent(entry.key)}/cash-account-transaction-filters`,
          { method: "GET", credentials: "include", headers: csvHeaders },
        );
        if (filtersResp.ok) {
          const filtersJson = await filtersResp.json();
          const years = (filtersJson?.downloadTimeRanges?.yearTimeRanges || [])
            .map((r) => String(r?.id || ""))
            .filter((id) => /^\d{4}$/.test(id))
            .filter((id) => {
              const y = Number.parseInt(id, 10);
              return y >= startYear && y <= endYear;
            });
          if (years.length > 0) {
            filterIds = years;
          }
        }
      } catch {
        filterIds = ["all"];
      }

      // 5. Download CSV for each filter.
      for (const filterId of filterIds) {
        const csvResp = await fetch(
          `/documents/${encodeURIComponent(entry.key)}/cash-activity/${encodeURIComponent(filterId)}`,
          { method: "GET", credentials: "include", headers: csvHeaders },
        );
        texts.push(await csvResp.text());
      }
    }

    texts.forEach((text, idx) => {
      if (isStatement(text)) {
        items.push({
          last4: targetLast4,
          subfolder,
          suffix: ".csv",
          number: texts.length > 1 ? idx + 1 : null,
          text,
        });
      } else {
        const reason = text.trim()
          ? "the bank answered with something other than a statement"
          : "the bank returned an empty response";
        skipped.push(`Wealthfront gave nothing for ••${targetLast4}: ${reason}`);
      }
    });
  }

  return {
    ok: true,
    items,
    skipped,
    discovered: [...uniqueKeys].map((key) => ({ last4: key.slice(-4) })),
  };
}

export const wealthfrontAdapter = {
  key: "wealthfront",
  connectorKeys: ["wealthfront"],
  kind: "bank",
  displayName: "Wealthfront",
  matchesUrl: isWealthfrontUrl,
  async fetchStatements(tabId, providerConfig, period) {
    let xsrf = "";
    try {
      const tab = await chrome.tabs.get(tabId);
      const cookieUrl = tab?.url || "https://www.wealthfront.com/";
      const cookie = await chrome.cookies.get({ url: cookieUrl, name: "xsrf" });
      xsrf = cookie?.value || "";
    } catch {
      xsrf = "";
    }

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: runWealthfrontInPage,
      args: [providerConfig.accounts, period.start, period.end, xsrf],
    });
    const outcome = results?.[0]?.result;
    if (!outcome) {
      return { ok: false, error: "Could not execute Wealthfront sync inside the active tab." };
    }
    return outcome;
  },
};
