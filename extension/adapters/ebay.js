// eBay receipt adapter: queries eBay's purchase history AJAX endpoint and
// fetches order details pages via same-origin fetch() to extract order JSON.

function isEbayUrl(url) {
  try {
    const host = new URL(url).hostname;
    return host === "ebay.com" || host.endsWith(".ebay.com");
  } catch {
    return false;
  }
}

async function runEbayInPage(heldIds, startDateStr, endDateStr) {
  const PURCHASE_API_URL = "/mye/myebay/ajax/v2/purchase/mp/get";
  const MODULE_ID = "122164";

  const joinTextSpans = (node) =>
    (node?.textSpans || [])
      .filter((ts) => ts && typeof ts === "object")
      .map((ts) => ts.text || "")
      .join("");

  const parseDate = (raw) => {
    if (!raw) {
      return null;
    }
    const cleaned = String(raw)
      .trim()
      .replace(/\s+at\s+.*$/i, "")
      .replace(/^[A-Za-z]+,\s*/, "");
    const dt = new Date(cleaned);
    if (Number.isNaN(dt.getTime())) {
      return null;
    }
    return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
  };

  const parseCents = (val) => {
    const cleaned = String(val || "").replace(/[^\d.,]/g, "");
    if (!cleaned || cleaned === ".") {
      return 0;
    }
    const num = Number.parseFloat(cleaned.replaceAll(",", ""));
    return Number.isNaN(num) ? 0 : Math.round(num * 100);
  };

  const yearFiltersForRange = (startIso, endIso) => {
    const todayYear = new Date().getFullYear();
    const startYear = Number.parseInt(startIso.slice(0, 4), 10);
    const endYear = Number.parseInt(endIso.slice(0, 4), 10);
    const map = [
      "CURRENT_YEAR",
      "LAST_YEAR",
      "TWO_YEARS_AGO",
      "THREE_YEARS_AGO",
      "FOUR_YEARS_AGO",
      "FIVE_YEARS_AGO",
      "SIX_YEARS_AGO",
      "SEVEN_YEARS_AGO",
      "EIGHT_YEARS_AGO",
      "NINE_YEARS_AGO",
    ];
    const filters = [];
    for (let yr = endYear; yr >= startYear; yr -= 1) {
      const diff = todayYear - yr;
      if (diff >= 0 && diff < map.length) {
        filters.push(map[diff]);
      } else if (diff >= map.length && !filters.includes("ALL_YEARS")) {
        filters.push("ALL_YEARS");
      }
    }
    return filters.length > 0 ? filters : ["CURRENT_YEAR"];
  };

  const extractAppState = (html) => {
    const marker = "window.__APP_INITIAL_STATE__ = ";
    const idx = html.indexOf(marker);
    if (idx === -1) {
      return null;
    }
    const sub = html.slice(idx + marker.length);
    let depth = 0;
    let inStr = false;
    let escaped = false;
    for (let i = 0; i < sub.length; i += 1) {
      const ch = sub[i];
      if (inStr) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inStr = false;
        }
        continue;
      }
      if (ch === '"') {
        inStr = true;
      } else if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          try {
            return JSON.parse(sub.slice(0, i + 1));
          } catch {
            return null;
          }
        }
      }
    }
    return null;
  };

  const extractOrderData = (state, fallbackId, fallbackDate) => {
    const mods = state?.modules || {};
    let orderId = fallbackId;
    let orderDate = fallbackDate;
    let seller = "";

    for (const sec of mods.orderInfo?.sections || []) {
      for (const di of sec?.dataItems || []) {
        const lbl = joinTextSpans(di?.labels?.[0]).toLowerCase();
        const val = joinTextSpans(di?.values?.[0]).trim();
        if (lbl.includes("order number") && val) {
          orderId = val;
        } else if ((lbl.includes("time placed") || lbl.includes("placed on")) && val) {
          orderDate = parseDate(val) || orderDate;
        } else if ((lbl.includes("sold by") || lbl.includes("seller")) && val) {
          seller = val;
        }
      }
    }

    let subtotalCents = 0;
    let shippingCents = 0;
    let taxCents = 0;
    let totalCents = 0;
    const pay = mods.paymentInfo || {};
    for (const pli of pay.paymentLineItems || []) {
      for (const di of pli?.dataItems || []) {
        const lbl = joinTextSpans(di?.labels?.[0]).toLowerCase();
        const val = joinTextSpans(di?.values?.[0]);
        if (lbl.includes("item")) {
          subtotalCents = parseCents(val);
        } else if (lbl.includes("shipping")) {
          shippingCents = parseCents(val);
        } else if (lbl.includes("tax")) {
          taxCents = parseCents(val);
        }
      }
    }
    for (const di of pay.orderTotal?.dataItems || []) {
      const val = joinTextSpans(di?.values?.[0]);
      if (val) {
        totalCents = parseCents(val);
      }
    }
    if (totalCents === 0) {
      totalCents = subtotalCents + shippingCents + taxCents;
    }

    const charges = (pay.paymentInstruments || []).map((inst) => {
      const desc = joinTextSpans(inst?.description);
      const accText = inst?.description?.accessibilityText || "";
      const amtText = joinTextSpans(inst?.chargedAmount);
      const paidText = joinTextSpans(inst?.paidStatus);
      const icon = inst?.icon?.name || "";
      const mLast4 = `${desc} ${accText}`.match(/\b(\d{4})\b/);
      const cardLast4 = mLast4 ? mLast4[1] : null;
      return {
        amount_cents: parseCents(amtText) || totalCents,
        card_last4: cardLast4,
        date: parseDate(paidText) || orderDate,
        method: cardLast4 ? "card" : icon || desc || "other",
      };
    });

    const items = [];
    for (const tbl of mods.printerFriendly?.tables || []) {
      for (const row of tbl?.rows || []) {
        for (const cell of row?.cells || []) {
          for (const tr of cell?.table?.rows || []) {
            const tds = (tr?.cells || []).map(joinTextSpans);
            if (tds.length < 4) {
              continue;
            }
            const qty = Number.parseInt(tds[0].trim(), 10) || 1;
            const itemName = tds[1].trim();
            const itemMatch = itemName.match(/\((\d{10,14})\)/);
            items.push({
              title: itemName,
              amount_cents: parseCents(tds[3]),
              quantity: Math.max(1, qty),
              item_id: itemMatch ? itemMatch[1] : null,
            });
          }
        }
      }
    }
    if (items.length === 0) {
      for (const container of mods.shipment?.containers || []) {
        for (const card of container?.cards || []) {
          for (const ic of card?.itemCardContainer?.cards || []) {
            const title = joinTextSpans(ic?.title);
            if (title) {
              items.push({
                title,
                amount_cents: subtotalCents || totalCents,
                quantity: 1,
                item_id: null,
              });
            }
          }
        }
      }
    }

    return {
      order_id: orderId,
      order_date: orderDate,
      total_cents: totalCents,
      subtotal_cents: subtotalCents,
      tax_cents: taxCents,
      shipping_cents: shippingCents,
      seller,
      items,
      charges,
    };
  };

  const DETAIL_CONCURRENCY = 5;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const fetchWithBackoff = async (url, options, maxAttempts = 3) => {
    let delay = 400;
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
          : delay + Math.floor(Math.random() * 200);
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
        }
      }),
    );
    return results;
  };

  const heldSet = new Set(heldIds || []);
  const seen = new Set();
  const summaries = [];

  for (const filterName of yearFiltersForRange(startDateStr, endDateStr)) {
    let page = 1;
    let hasMore = true;
    while (hasMore) {
      const url =
        `${PURCHASE_API_URL}?filter=year_filter:${filterName}&page=${page}` +
        `&modules=ALL_TRANSACTIONS&moduleId=${MODULE_ID}&pg=purchase&mp=purchase-module-v2` +
        `&type=v2&_=${Date.now()}`;
      const resp = await fetchWithBackoff(url, {
        method: "GET",
        credentials: "include",
        headers: { "X-Requested-With": "XMLHttpRequest", Accept: "*/*" },
      });
      if (resp.status === 401 || resp.status === 403) {
        return {
          ok: false,
          needsSignIn: true,
          error: "Sign in to eBay first, then click Sync.",
        };
      }
      if (!resp.ok) {
        break;
      }
      const data = await resp.json();
      const river = data?.modules?.RIVER?.[0]?.data || {};
      const cards = river.items || [];
      if (!Array.isArray(cards) || cards.length === 0) {
        break;
      }
      let reachedBeforeStart = false;
      for (const card of cards) {
        if (card?._type !== "PurchaseActivityCard") {
          continue;
        }
        const sec = card.secondaryMessage || [];
        let orderDate = null;
        for (let i = 0; i < sec.length - 1; i += 1) {
          if (joinTextSpans(sec[i]).toLowerCase().includes("order date")) {
            orderDate = parseDate(joinTextSpans(sec[i + 1]));
            break;
          }
        }
        if (orderDate && startDateStr && orderDate < startDateStr) {
          reachedBeforeStart = true;
          continue;
        }
        if (orderDate && endDateStr && orderDate > endDateStr) {
          continue;
        }
        let oid = null;
        for (const ic of card.itemCards || []) {
          if (ic?.__myb?.orderId) {
            oid = String(ic.__myb.orderId).trim();
            break;
          }
        }
        if (!oid) {
          for (let i = 0; i < sec.length - 1; i += 1) {
            if (joinTextSpans(sec[i]).toLowerCase().includes("order number")) {
              oid = joinTextSpans(sec[i + 1]).trim();
              break;
            }
          }
        }
        if (!oid || seen.has(oid) || heldSet.has(oid)) {
          continue;
        }
        let detailUrl = null;
        for (const a of card.actions || []) {
          if ((a?.action?.name || "").includes("VIEW_ORDER_DETAILS") && a?.action?.URL) {
            detailUrl = String(a.action.URL);
            break;
          }
        }
        if (!detailUrl) {
          continue;
        }
        seen.add(oid);
        summaries.push({ orderId: oid, orderDate, detailUrl });
      }
      if (reachedBeforeStart) {
        break;
      }
      hasMore = Boolean(river.pagination?.next?.action);
      page += 1;
    }
  }

  const items = [];
  const skipped = [];
  const detailResults = await mapWithConcurrency(summaries, DETAIL_CONCURRENCY, async (s) => {
    try {
      const resp = await fetchWithBackoff(s.detailUrl, { method: "GET", credentials: "include" });
      if (!resp.ok) {
        return { skipped: `eBay order ${s.orderId} returned HTTP ${resp.status}.` };
      }
      const html = await resp.text();
      const state = extractAppState(html);
      if (!state) {
        return { skipped: `Could not read order details for eBay order ${s.orderId}.` };
      }
      const orderData = extractOrderData(state, s.orderId, s.orderDate);
      return {
        item: {
          receipt_id: orderData.order_id,
          receipt_date: orderData.order_date,
          payload: orderData,
        },
      };
    } catch {
      return { skipped: `Could not fetch eBay order ${s.orderId}.` };
    }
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

export const ebayAdapter = {
  key: "ebay",
  connectorKeys: ["ebay"],
  kind: "receipt",
  displayName: "eBay",
  matchesUrl: isEbayUrl,
  async fetchStatements(tabId, providerConfig, period) {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: runEbayInPage,
      args: [providerConfig.held_ids || [], period.start, period.end],
    });
    const outcome = results?.[0]?.result;
    if (!outcome) {
      return { ok: false, error: "Could not execute eBay sync inside the active tab." };
    }
    return outcome;
  },
};
