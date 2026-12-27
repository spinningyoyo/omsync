// Fidelity Rewards (Elan) adapter: runs the same-origin QFX download request
// from src/omsync/ingest/connectors/banks/fidelity.py inside the logged-in
// Fidelity Rewards tab.

function isFidelityUrl(url) {
  try {
    const host = new URL(url).hostname;
    return host === "fidelityrewards.com" || host.endsWith(".fidelityrewards.com");
  } catch {
    return false;
  }
}

async function runFidelityInPage(accounts, startDateStr, endDateStr) {
  const DOWNLOAD_URL = "/digital/api/partner-services/graphql/v1/downloads";
  const TODAY_END_OFFSET = 4;
  const isStatement = (text) => Boolean(text) && text.toUpperCase().includes("<OFX>");

  const token = window.sessionStorage.getItem("AccessToken");
  const rawMeta = window.sessionStorage.getItem("multiAccountMetaData");
  const rawPartner = window.sessionStorage.getItem("PartnerConfig");
  if (!token || !rawMeta || !rawPartner) {
    return {
      ok: false,
      needsSignIn: true,
      error:
        "Fidelity Rewards session data was not found. Sign in to Fidelity Rewards first, then click Sync.",
    };
  }

  let partnerInfo;
  let metaAccounts;
  try {
    partnerInfo = JSON.parse(rawPartner)?.partnerInfo;
    metaAccounts = JSON.parse(rawMeta)?.accounts;
  } catch {
    return {
      ok: false,
      needsSignIn: true,
      error: "Could not read Fidelity Rewards session data. Refresh the tab and try again.",
    };
  }

  if (!partnerInfo || !Array.isArray(metaAccounts)) {
    return {
      ok: false,
      needsSignIn: true,
      error: "Fidelity Rewards did not list its accounts. Sign in first, then click Sync.",
    };
  }

  const partnerHeaders = {
    customerPartnerId: String(partnerInfo.partnerID),
    customerGroupId: String(partnerInfo.groupID),
    customerPartnerLoc: String(partnerInfo.loc),
    "Service-Version": "2",
    routingKey: "",
  };

  const siteAccounts = metaAccounts
    .filter((entry) => entry?.accountToken)
    .map((entry) => ({
      last4: String(entry?.details?.cardLast4PAN || ""),
      key: String(entry.accountToken),
    }));

  // Elan treats today's date as invalid for the end of a range; add 4 days when end == today.
  const now = new Date();
  const todayIso = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  let adjustedEnd = endDateStr;
  if (endDateStr === todayIso) {
    const bumped = new Date(now.getFullYear(), now.getMonth(), now.getDate() + TODAY_END_OFFSET);
    adjustedEnd = `${bumped.getFullYear()}-${String(bumped.getMonth() + 1).padStart(2, "0")}-${String(bumped.getDate()).padStart(2, "0")}`;
  }

  const items = [];
  const skipped = [];
  const fetchedKeys = new Set();

  for (const account of accounts) {
    const targetLast4 = (account.statement_account_id || account.last4 || "").slice(-4);
    const subfolder = account.statement_account_id || targetLast4;
    // Match by last4, or fall back to the lone card on the site (e.g. after a reissue).
    let matches = siteAccounts.filter((entry) => entry.last4 === targetLast4);
    if (matches.length === 0 && siteAccounts.length === 1) {
      matches = [siteAccounts[0]];
    }
    if (matches.length === 0) {
      skipped.push(
        `Fidelity Rewards did not show the account ••${targetLast4}. If its card was reissued, add the new last four in omsync.`,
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
      const resp = await fetch(DOWNLOAD_URL, {
        method: "POST",
        credentials: "include",
        headers: {
          ...partnerHeaders,
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "Correlation-ID": crypto.randomUUID(),
          "application-id": "RPCTRANDOWNLOADCRDTXN",
        },
        body: JSON.stringify({
          requestType: {
            serviceType: "ACCOUNT_TRANSACTION",
            serviceSubType: "HISTORY_DOWNLOAD",
          },
          data: {
            accountToken: entry.key,
            searchBy: [],
            startTime: startDateStr,
            endTime: adjustedEnd,
            fileType: "QFX",
          },
        }),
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
        skipped.push(`Fidelity Rewards gave nothing for ••${targetLast4}: ${reason}`);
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

export const fidelityAdapter = {
  key: "fidelity",
  connectorKeys: ["fidelity"],
  kind: "bank",
  displayName: "Fidelity Rewards",
  matchesUrl: isFidelityUrl,
  async fetchStatements(tabId, providerConfig, period) {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: runFidelityInPage,
      args: [providerConfig.accounts, period.start, period.end],
    });
    const outcome = results?.[0]?.result;
    if (!outcome) {
      return {
        ok: false,
        error: "Could not execute Fidelity Rewards sync inside the active tab.",
      };
    }
    return outcome;
  },
};
