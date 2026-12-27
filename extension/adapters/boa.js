// Bank of America adapter: runs the exact three same-origin requests from
// src/omsync/ingest/connectors/banks/boa.py inside the logged-in BoA tab.

const BOA_HOST = "secure.bankofamerica.com";

function isBoaUrl(url) {
  try {
    return new URL(url).hostname === BOA_HOST;
  } catch {
    return false;
  }
}

/**
 * Executed in the logged-in Bank of America tab (MAIN world) so it uses the
 * real browser session cookies, headers, and TLS stack with zero CDP.
 */
async function runBoaInPage(accounts, startDateStr, endDateStr) {
  const ACCOUNTS_DATA = "/ogateway/ps-dashboard/online/accounts-overview/v1?request_locale=en-us";
  const DEPOSIT_DOWNLOAD = "/ogateway/addapi/v1/download/form/transaction";
  const CARD_PAGE = "/myaccounts/brain/redirect.go";
  const LAST4_IN_NAME = /(\d{4})\s*$/;

  const formatUsDate = (iso) => {
    const [yyyy, mm, dd] = iso.split("-");
    return `${mm}/${dd}/${yyyy}`;
  };

  const isStatement = (text) => Boolean(text && text.trim()) && !text.trimStart().startsWith("<");

  const decodeHtml = (raw) => {
    const el = document.createElement("textarea");
    el.innerHTML = raw;
    return el.value;
  };

  const parseCardStatementLinks = (pageHtml) => {
    const dropdownMatch = pageHtml.match(/id="goto_select_trans_top"[\s\S]*?<\/select>/);
    if (!dropdownMatch) {
      return [];
    }
    const links = [];
    const optionRe = /<option[^>]*value="([^"]*)"/g;
    let match = optionRe.exec(dropdownMatch[0]);
    while (match !== null) {
      let link = decodeHtml(match[1]);
      if (link.includes("/account-details.go?")) {
        link = link.replace("/account-details.go?", "/download-transactions.go?");
        link = link.replace("&target=stmtFromDateList", "&target=downloadStmtFromDateList");
        links.push(`${link}&formatType=csv`);
      }
      match = optionRe.exec(dropdownMatch[0]);
    }
    return links;
  };

  // 1. Fetch accounts overview to map last4 -> adx token.
  const overviewResp = await fetch(ACCOUNTS_DATA, {
    method: "POST",
    credentials: "include",
    headers: {
      "Content-Type": "application/json",
      "X-Requested-With": "XMLHttpRequest",
    },
  });
  if (!overviewResp.ok) {
    return {
      ok: false,
      needsSignIn: overviewResp.status === 401 || overviewResp.status === 403,
      error: `Bank of America accounts overview returned HTTP ${overviewResp.status}. Sign in first, then click Sync.`,
    };
  }

  let overviewJson;
  try {
    overviewJson = await overviewResp.json();
  } catch {
    return {
      ok: false,
      needsSignIn: true,
      error: "Bank of America did not return the accounts list. Sign in first, then click Sync.",
    };
  }

  const categories = overviewJson?.["accounts-overview"]?.productCategories;
  if (!Array.isArray(categories)) {
    return {
      ok: false,
      needsSignIn: true,
      error: "Bank of America did not list its accounts. Sign in first, then click Sync.",
    };
  }

  const siteAccounts = [];
  for (const category of categories) {
    for (const brand of category?.brandCategories || []) {
      for (const custom of brand?.customCategories || []) {
        for (const acct of custom?.accounts || []) {
          const match = LAST4_IN_NAME.exec(acct?.displayName || "");
          const adx = acct?.identifier?.adx;
          if (match && adx) {
            siteAccounts.push({
              last4: match[1],
              adx,
              displayName: acct.displayName || "",
            });
          }
        }
      }
    }
  }

  const items = [];
  const skipped = [];
  const fetchedKeys = new Set();

  for (const account of accounts) {
    const targetLast4 = (account.statement_account_id || account.last4 || "").slice(-4);
    const subfolder = account.statement_account_id || targetLast4;
    const matches = siteAccounts.filter((entry) => entry.last4 === targetLast4);
    if (matches.length === 0) {
      skipped.push(
        `Bank of America did not show the account ••${targetLast4}. If its card was reissued, add the new last four in omsync.`,
      );
      continue;
    }

    const newEntries = matches.filter((entry) => !fetchedKeys.has(entry.adx));
    for (const entry of newEntries) {
      fetchedKeys.add(entry.adx);
    }
    if (newEntries.length === 0) {
      continue;
    }

    const texts = [];
    for (const entry of newEntries) {
      if (account.type === "credit_card") {
        // 3. Credit cards: fetch account details HTML, then each CSV statement link.
        const detailParams = new URLSearchParams({ target: "acctDetails", adx: entry.adx });
        const detailResp = await fetch(`${CARD_PAGE}?${detailParams.toString()}`, {
          method: "GET",
          credentials: "include",
        });
        const detailHtml = await detailResp.text();
        const links = parseCardStatementLinks(detailHtml);
        for (const link of links) {
          const csvResp = await fetch(link, {
            method: "GET",
            credentials: "include",
          });
          const csvText = await csvResp.text();
          if (csvText) {
            texts.push(csvText);
          }
        }
      } else {
        // 2. Deposit accounts: POST custom date range CSV download.
        const body = new URLSearchParams({
          "payload.accountToken": entry.adx,
          "payload.locale": "en-us",
          "payload.txnSearchCriteria.txnPeriod": "custom range",
          "payload.txnSearchCriteria.startDate": formatUsDate(startDateStr),
          "payload.txnSearchCriteria.endDate": formatUsDate(endDateStr),
          "payload.txnSearchCriteria.fileType": "csv",
        });
        const depositResp = await fetch(DEPOSIT_DOWNLOAD, {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: body.toString(),
        });
        texts.push(await depositResp.text());
      }
    }

    if (texts.length === 0) {
      skipped.push(`Bank of America gave nothing for ••${targetLast4}: no statements listed`);
      continue;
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
        skipped.push(`Bank of America gave nothing for ••${targetLast4}: ${reason}`);
      }
    });
  }

  return {
    ok: true,
    items,
    skipped,
    discovered: siteAccounts.map((entry) => ({
      last4: entry.last4,
      displayName: entry.displayName,
    })),
  };
}

export const boaAdapter = {
  key: "boa",
  connectorKeys: ["boa"],
  kind: "bank",
  displayName: "Bank of America",
  matchesUrl: isBoaUrl,
  async fetchStatements(tabId, providerConfig, period) {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: runBoaInPage,
      args: [providerConfig.accounts, period.start, period.end],
    });
    const outcome = results?.[0]?.result;
    if (!outcome) {
      return { ok: false, error: "Could not execute Bank of America sync inside the active tab." };
    }
    return outcome;
  },
};
