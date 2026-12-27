// Walmart receipt adapter: fetches PurchaseHistoryV3 pages and getOrder details
// from the user's signed-in www.walmart.com tab (MAIN world, zero CDP).

function isWalmartUrl(url) {
  try {
    const host = new URL(url).hostname;
    return host === "walmart.com" || host.endsWith(".walmart.com");
  } catch {
    return false;
  }
}

async function runWalmartInPage(heldIds, startDateStr, endDateStr, platformVersionFromCookie) {
  const PURCHASE_HISTORY_URL =
    "/orchestra/cph/graphql/PurchaseHistoryV3/" +
    "375c87a7adcdf7b108f405505fcd714a11ca7357fee8b82190568c0bc7d2b527";
  const GET_ORDER_URL =
    "/orchestra/orders/graphql/getOrder/" +
    "4dd5a959e8398f727c46aac6bc4c461d2ca27d0ec8eac372ba21652f7526f4c8";

  const PAGE_LIMIT = 5;
  const ORDER_CONCURRENCY = 2;
  const held = new Set(Array.isArray(heldIds) ? heldIds : []);

  const readCookie = (name) => {
    const prefix = `${name}=`;
    for (const part of (document.cookie || "").split(";")) {
      const trimmed = part.trim();
      if (trimmed.startsWith(prefix)) {
        return decodeURIComponent(trimmed.slice(prefix.length));
      }
    }
    return "";
  };

  const platformVersion = platformVersionFromCookie || readCookie("userAppVersion") || "";

  const randomCorrelationId = () => {
    const bytes = new Uint8Array(27);
    crypto.getRandomValues(bytes);
    return btoa(String.fromCharCode(...bytes))
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replaceAll("=", "");
  };

  const parseOrderDate = (raw) => {
    if (!raw) {
      return null;
    }
    const text = String(raw).trim();
    const iso = text.slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) {
      return iso;
    }
    const parsed = new Date(text);
    if (Number.isNaN(parsed.getTime())) {
      return null;
    }
    return parsed.toISOString().slice(0, 10);
  };

  const toEpochBounds = (startIso, endIso) => {
    if (!startIso || !endIso) {
      return null;
    }
    const s = Date.parse(`${startIso}T00:00:00Z`);
    const e = Date.parse(`${endIso}T23:59:59Z`);
    if (Number.isNaN(s) || Number.isNaN(e)) {
      return null;
    }
    // Pad by 1 day on each side so local-timezone order timestamps never clip at boundaries.
    return {
      minTimestamp: Math.floor(s / 1000) - 86400,
      maxTimestamp: Math.floor(e / 1000) + 86400,
    };
  };

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const fetchWithBackoff = async (url, options, maxAttempts = 2) => {
    let delay = 1000;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const resp = await fetch(url, options);
      if (resp.status !== 429 && resp.status < 500) {
        return resp;
      }
      if (attempt === maxAttempts) {
        return resp;
      }
      const retryAfter = Number.parseInt(resp.headers.get("Retry-After") || "", 10);
      const waitMs =
        !Number.isNaN(retryAfter) && retryAfter > 0
          ? Math.min(retryAfter * 1000, 5000)
          : delay + Math.floor(Math.random() * 400);
      await sleep(waitMs);
      delay *= 2;
    }
    return fetch(url, options);
  };

  const mapWithConcurrency = async (list, limit, worker) => {
    const results = new Array(list.length);
    let nextIdx = 0;
    const count = Math.min(Math.max(1, limit), list.length);
    await Promise.all(
      Array.from({ length: count }, async () => {
        while (nextIdx < list.length) {
          const idx = nextIdx;
          nextIdx += 1;
          results[idx] = await worker(list[idx], idx);
          if (nextIdx < list.length) {
            await sleep(180 + Math.floor(Math.random() * 140));
          }
        }
      }),
    );
    return results;
  };

  const fetchGql = async (baseUrl, operationName, variables) => {
    const corrId = randomCorrelationId();
    const headers = {
      Accept: "application/json",
      "Content-Type": "application/json",
      "x-o-gql-query": `query ${operationName}`,
      "X-APOLLO-OPERATION-NAME": operationName,
      "x-o-bu": "WALMART-US",
      "x-o-ccm": "server",
      "x-o-platform": "rweb",
      "x-o-mart": "B2C",
      "x-o-segment": "oaoh",
      "x-o-correlation-id": corrId,
      "wm_qos.correlation_id": corrId,
      "x-enable-server-timing": "1",
      "x-latency-trace": "1",
      WM_MP: "true",
      WM_PAGE_URL: window.location.href,
    };
    if (platformVersion) {
      headers["x-o-platform-version"] = platformVersion;
    }
    const params = new URLSearchParams({ variables: JSON.stringify(variables) });
    const resp = await fetchWithBackoff(`${baseUrl}?${params.toString()}`, {
      method: "GET",
      credentials: "include",
      headers,
    });
    if (!resp.ok) {
      return { ok: false, status: resp.status };
    }
    try {
      const data = await resp.json();
      return { ok: true, data };
    } catch {
      return { ok: false, status: resp.status };
    }
  };

  const epochBounds = toEpochBounds(startDateStr, endDateStr);

  const fetchOrdersPage = (cursor) =>
    fetchGql(PURCHASE_HISTORY_URL, "PurchaseHistoryV3", {
      input: {
        cursor,
        search: "",
        filterIds: [],
        limit: PAGE_LIMIT,
        type: null,
        minTimestamp: null,
        maxTimestamp: null,
        filters: epochBounds
          ? {
              minTimestamp: epochBounds.minTimestamp,
              maxTimestamp: epochBounds.maxTimestamp,
              filterIds: ["date-range"],
            }
          : { minTimestamp: null, maxTimestamp: null, filterIds: [] },
        enabledFeatures: [],
        isStrictSearch: false,
        eligibleFeatures: {
          isEbtEligible: false,
          enablePhFiltersEnhancement: true,
          isBnbEligible: false,
          isWcpAccEligible: false,
          isLotOnOdpEnable: true,
          isSolutranEligible: false,
          enable3pReshop: true,
          enableTeenAccounts: false,
          enableAgenticBanner: true,
        },
        searchItemIdentifierId: "",
      },
      platform: "WEB",
      enableIsWcpOrder: false,
      enableWcpPhaseOrder: false,
      enableReturnStatusTracker: true,
    });

  const fetchOrderDetail = (orderId, isInStore, groupId) =>
    fetchGql(GET_ORDER_URL, "getOrder", {
      orderId,
      orderIsInStore: Boolean(isInStore),
      clickThroughGroupId: groupId || "0",
      enableIsWcpOrder: false,
      enableWcpPhaseOrder: false,
      enableUniquePaymentIdentifier: false,
      enabledFeatures: ["csc", "csat-northstar-v1"],
      enableSignOnDelivery: true,
      enableVolumePricing: false,
      enableCancelFix: false,
      enableGroupBannerMessages: true,
      eligibleFeatures: {
        isEbtEligible: false,
        isLotOnOdpEnable: true,
        isLmdReturnsBarcodeDisabled: true,
        isSolutranEligible: false,
        enableReportSeller: false,
        enable3pReshop: true,
        enableTeenAccounts: false,
        enableAgenticBanner: true,
      },
    });

  const formatPageError = (status) => {
    if (status === 401 || status === 403) {
      return `Walmart returned HTTP ${status}. Sign in to Walmart first, then click Sync.`;
    }
    if (status === 429) {
      return "Walmart rate-limited the request (HTTP 429). Reload walmart.com/orders, wait a moment, then try Sync again.";
    }
    return `Walmart purchase history returned HTTP ${status}. Reload walmart.com/orders and try again.`;
  };

  const toFetch = [];
  const skipped = [];
  const seen = new Set();
  let cursor = "";
  let reachedBeforeStart = false;

  while (!reachedBeforeStart) {
    const pageResp = await fetchOrdersPage(cursor);
    if (!pageResp.ok) {
      if (toFetch.length === 0) {
        return {
          ok: false,
          needsSignIn: pageResp.status === 401 || pageResp.status === 403,
          error: formatPageError(pageResp.status),
        };
      }
      skipped.push(`Stopped paging Walmart orders after HTTP ${pageResp.status}.`);
      break;
    }

    const ph = pageResp.data?.data?.purchaseHistory;
    const orders = Array.isArray(ph?.orders) ? ph.orders : [];
    if (orders.length === 0) {
      break;
    }

    for (const order of orders) {
      const orderId = String(order?.id || "").trim();
      if (!orderId || seen.has(orderId)) {
        continue;
      }
      seen.add(orderId);

      const orderDate = parseOrderDate(order?.orderDate);
      if (orderDate && startDateStr && orderDate < startDateStr) {
        reachedBeforeStart = true;
        break;
      }
      if (orderDate && endDateStr && orderDate > endDateStr) {
        continue;
      }
      if (held.has(orderId)) {
        continue;
      }

      const groupId = String(order?.groups?.[0]?.groupId || "0");
      toFetch.push({ orderId, orderDate, isInStore: Boolean(order?.isInStore), groupId });
    }

    const nextCursor = ph?.pageInfo?.nextPageCursor;
    if (!nextCursor || nextCursor === cursor) {
      break;
    }
    cursor = nextCursor;
    await sleep(220 + Math.floor(Math.random() * 160));
  }

  const items = [];
  const detailResults = await mapWithConcurrency(toFetch, ORDER_CONCURRENCY, async (entry) => {
    const detailResp = await fetchOrderDetail(entry.orderId, entry.isInStore, entry.groupId);
    if (!detailResp.ok || !detailResp.data) {
      return {
        skipped: `Could not fetch Walmart order ${entry.orderId} (HTTP ${detailResp.status}).`,
      };
    }
    return {
      item: {
        receipt_id: entry.orderId,
        receipt_date: entry.orderDate,
        payload: detailResp.data,
      },
    };
  });

  for (const res of detailResults) {
    if (res?.item) {
      items.push(res.item);
    } else if (res?.skipped) {
      skipped.push(res.skipped);
    }
  }

  return { ok: true, items, skipped };
}

export const walmartAdapter = {
  key: "walmart",
  connectorKeys: ["walmart"],
  kind: "receipt",
  displayName: "Walmart",
  matchesUrl: isWalmartUrl,
  async fetchStatements(tabId, providerConfig, period) {
    let platformVersion = "";
    try {
      const cookie = await chrome.cookies.get({
        url: "https://www.walmart.com/",
        name: "userAppVersion",
      });
      platformVersion = cookie?.value || "";
    } catch {
      platformVersion = "";
    }

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: runWalmartInPage,
      args: [providerConfig.held_ids || [], period.start, period.end, platformVersion],
    });
    const outcome = results?.[0]?.result;
    if (!outcome) {
      return { ok: false, error: "Could not execute Walmart sync inside the active tab." };
    }
    return outcome;
  },
};
