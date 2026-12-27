// California Coast Credit Union adapter: runs the same-origin Kony RBObjects
// requests from src/omsync/ingest/connectors/banks/calcoast.py inside the
// logged-in Cal Coast tab.

const CALCOAST_HOST = "digital.calcoastcu.org";

function isCalCoastUrl(url) {
  try {
    return new URL(url).hostname === CALCOAST_HOST;
  } catch {
    return false;
  }
}

async function runCalCoastInPage(accounts, startDateStr, endDateStr) {
  const ACCOUNTS_URL = "/services/data/v1/RBObjects/operations/Accounts/getAccountsPostLoginGWJavaService";
  const DOWNLOAD_URL = "/services/data/v1/RBObjects/objects/DownloadTransaction";
  const ACCOUNT_ID_RE = /^(SHARE|LOAN)-([0-9A-Za-z]+)-(\d+)$/;
  const KIND_LETTER = { SHARE: "S", LOAN: "L" };

  const isStatement = (text) => Boolean(text) && text.toUpperCase().includes("<OFX>");

  const getToken = () => {
    try {
      const sdk =
        window.kony &&
        window.kony.sdk &&
        window.kony.sdk.getCurrentInstance &&
        window.kony.sdk.getCurrentInstance();
      const fabric = window.KNYMobileFabric;
      return (sdk && sdk.currentClaimToken) || (fabric && fabric.currentClaimToken) || null;
    } catch {
      return null;
    }
  };

  const token = getToken();
  if (!token) {
    return {
      ok: false,
      needsSignIn: true,
      error: "Cal Coast session token was not found. Sign in to Cal Coast first, then click Sync.",
    };
  }

  const accountsResp = await fetch(ACCOUNTS_URL, {
    method: "POST",
    credentials: "include",
    headers: {
      "X-Kony-API-Version": "1.0",
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-Kony-Authorization": token,
    },
    body: "{}",
  });
  if (!accountsResp.ok) {
    return {
      ok: false,
      needsSignIn: accountsResp.status === 401 || accountsResp.status === 403,
      error: `Cal Coast accounts request returned HTTP ${accountsResp.status}. Sign in first, then click Sync.`,
    };
  }

  let data;
  try {
    data = await accountsResp.json();
  } catch {
    return {
      ok: false,
      needsSignIn: true,
      error: "Cal Coast did not return the accounts list. Sign in first, then click Sync.",
    };
  }

  if (data?.opstatus !== 0 || !Array.isArray(data?.AccountsData)) {
    return {
      ok: false,
      needsSignIn: true,
      error: "Cal Coast did not list its accounts. Sign in first, then click Sync.",
    };
  }

  const siteAccounts = [];
  for (const item of data.AccountsData) {
    const accountId = String(item?.accountID || "");
    const match = ACCOUNT_ID_RE.exec(accountId);
    if (!match) {
      continue;
    }
    const [, kind, member, suffix] = match;
    const ofxId = `${member}-${KIND_LETTER[kind]}${suffix.padStart(4, "0")}`;
    siteAccounts.push({
      last4: ofxId.slice(-4),
      key: accountId,
      member,
      suffix,
      recordType: String(item?.recordTypeId || ""),
    });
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
        `Cal Coast did not show the account ••${targetLast4}. Check its last four digits in omsync.`,
      );
      continue;
    }
    if (matches.length > 1) {
      skipped.push(
        `More than one Cal Coast account ends in ••${targetLast4}, so omsync cannot tell which one to fetch.`,
      );
      continue;
    }

    const entry = matches[0];
    if (fetchedKeys.has(entry.key)) {
      continue;
    }
    fetchedKeys.add(entry.key);

    const windowFilter = JSON.stringify([
      { filterType: "0", filterValues: [startDateStr, endDateStr] },
    ]);
    const query = new URLSearchParams({
      Auth_Token: token,
      title: "Transactions",
      fileType: "qfx",
      accountNumber: entry.key,
      generatedBy: "",
      memberNumber: entry.member,
      recordType: entry.recordType,
      recordTypeId: entry.suffix,
      numberOfRecordsToSkip: "0",
      pageTranCount: "0",
      searchType: windowFilter,
    });
    const resp = await fetch(`${DOWNLOAD_URL}?${query.toString()}`, {
      method: "GET",
      credentials: "include",
    });
    const text = await resp.text();
    if (isStatement(text)) {
      items.push({
        last4: targetLast4,
        subfolder,
        suffix: ".qfx",
        number: null,
        text,
      });
    } else {
      const reason = text.trim()
        ? "the bank answered with something other than a statement"
        : "the bank returned an empty response";
      skipped.push(`Cal Coast gave nothing for ••${targetLast4}: ${reason}`);
    }
  }

  return {
    ok: true,
    items,
    skipped,
    discovered: siteAccounts.map((entry) => ({ last4: entry.last4 })),
  };
}

export const calcoastAdapter = {
  key: "calcoast",
  connectorKeys: ["calcoast"],
  kind: "bank",
  displayName: "Cal Coast",
  matchesUrl: isCalCoastUrl,
  async fetchStatements(tabId, providerConfig, period) {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: runCalCoastInPage,
      args: [providerConfig.accounts, period.start, period.end],
    });
    const outcome = results?.[0]?.result;
    if (!outcome) {
      return { ok: false, error: "Could not execute Cal Coast sync inside the active tab." };
    }
    return outcome;
  },
};
