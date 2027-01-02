// eBay receipt adapter: queries eBay's purchase history AJAX endpoint inside the
// signed-in www.ebay.com tab, then fetches order.ebay.com detail pages from the
// extension service worker (avoiding cross-subdomain CORS) and fails loudly on
// sign-in redirects, HTTP errors, or changed page structure.

function isEbayUrl(url) {
  try {
    const host = new URL(url).hostname;
    return host === "ebay.com" || host.endsWith(".ebay.com");
  } catch {
    return false;
  }
}

const joinTextSpans = (node) =>
  (node?.textSpans || [])
    .filter((ts) => ts && typeof ts === "object")
    .map((ts) => ts.text || "")
    .join("");

const parseDate = (raw, referenceIso = null) => {
  if (!raw) {
    return null;
  }
  const cleaned = String(raw)
    .trim()
    .replace(/\s+at\s+.*$/i, "")
    .replace(/^[A-Za-z]+,\s*/, "");
  const hasYear = /\b\d{4}\b/.test(cleaned);
  if (!hasYear && referenceIso && /^\d{4}-\d{2}-\d{2}$/.test(referenceIso)) {
    const refYear = Number.parseInt(referenceIso.slice(0, 4), 10);
    const dtSame = new Date(`${cleaned}, ${refYear}`);
    if (!Number.isNaN(dtSame.getTime())) {
      const sameIso = `${dtSame.getFullYear()}-${String(dtSame.getMonth() + 1).padStart(2, "0")}-${String(dtSame.getDate()).padStart(2, "0")}`;
      if (sameIso >= referenceIso) {
        return sameIso;
      }
      const dtNext = new Date(`${cleaned}, ${refYear + 1}`);
      if (!Number.isNaN(dtNext.getTime())) {
        return `${dtNext.getFullYear()}-${String(dtNext.getMonth() + 1).padStart(2, "0")}-${String(dtNext.getDate()).padStart(2, "0")}`;
      }
    }
  }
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

const findOrderInfoModule = (mods, targetId) => {
  const candidates = Object.entries(mods)
    .filter(([k, v]) => v && (v._type === "OrderInfoModule" || /^orderInfoModule\d*$/.test(k)))
    .map(([, v]) => v);
  if (candidates.length === 0) {
    return { mod: null, isMultiOrder: false };
  }
  const byId = candidates.find((m) => joinTextSpans(m.idKey).trim() === targetId);
  return { mod: byId || candidates[0], isMultiOrder: candidates.length > 1 };
};

const parseSummarySections = (sections) => {
  let subtotalCents = 0;
  let shippingCents = 0;
  let taxCents = 0;
  let orderTotalCents = 0;
  let refundTotalCents = 0;
  for (const sec of sections || []) {
    for (const di of sec?.dataItems || []) {
      const lbl = joinTextSpans(di?.labels?.[0]).toLowerCase();
      const val = joinTextSpans(di?.values?.[0]);
      if (lbl.includes("refund")) {
        refundTotalCents = parseCents(val);
      } else if (lbl.includes("order total")) {
        orderTotalCents = parseCents(val);
      } else if (lbl.includes("item")) {
        subtotalCents = parseCents(val);
      } else if (lbl.includes("shipping")) {
        shippingCents = parseCents(val);
      } else if (lbl.includes("tax")) {
        taxCents = parseCents(val);
      }
    }
  }
  return { subtotalCents, shippingCents, taxCents, orderTotalCents, refundTotalCents };
};

const parseInstrument = (inst, defaultAmountCents, orderDate) => {
  const desc = joinTextSpans(inst?.description);
  const accText = inst?.description?.accessibilityText || "";
  const amtText = joinTextSpans(inst?.chargedAmount);
  const paidText = joinTextSpans(inst?.paidStatus);
  const icon = inst?.icon?.name || "";
  const mLast4 = `${desc} ${accText}`.match(/\b(\d{4})\b/);
  const cardLast4 = mLast4 ? mLast4[1] : null;
  return {
    amount_cents: parseCents(amtText) || defaultAmountCents,
    card_last4: cardLast4,
    date: parseDate(paidText, orderDate) || orderDate,
    method: cardLast4 ? "card" : icon || desc || "other",
    isRefund: /refund/i.test(`${paidText} ${desc} ${accText}`) || String(amtText).includes("-"),
  };
};

const extractOrderData = (state, fallbackId, fallbackDate) => {
  const mods = state?.modules || {};
  let orderId = fallbackId || state?.requestInfo?.orderId || "";
  let orderDate = fallbackDate;
  let seller = "";

  const { mod: orderInfoMod, isMultiOrder } = findOrderInfoModule(mods, orderId);
  const infoSections = orderInfoMod?.orderInfoItems || mods.orderInfo?.sections || [];
  for (const sec of infoSections) {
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

  const subSummary = orderInfoMod?.orderSubSummaryInfo;
  const summarySections =
    subSummary?.orderSummaryLineItems ||
    mods.orderSummaryModule?.orderPaymentInfoItems ||
    mods.paymentInfo?.paymentLineItems ||
    [];
  let { subtotalCents, shippingCents, taxCents, orderTotalCents, refundTotalCents } =
    parseSummarySections(summarySections);

  let totalCents = orderTotalCents;
  if (totalCents === 0) {
    const legacyTotal = mods.paymentInfo?.orderTotal?.dataItems || [];
    for (const di of legacyTotal) {
      const val = joinTextSpans(di?.values?.[0]);
      if (val) {
        totalCents = parseCents(val);
      }
    }
  }
  if (totalCents === 0) {
    totalCents = subtotalCents + shippingCents + taxCents;
  }

  const paySub = orderInfoMod?.paymentSubSummaryInfo;
  const payCart = mods.paymentSummaryModule;
  const paidTotalVal = joinTextSpans(paySub?.buyerPaidTotal?.dataItems?.[0]?.values?.[0]);
  const subPaidCents = parseCents(paidTotalVal);
  const subRefundVal = joinTextSpans(paySub?.refundTotal?.dataItems?.[0]?.values?.[0]);
  const subRefundCents = parseCents(subRefundVal) || refundTotalCents;

  const seenCharges = new Set();
  const charges = [];
  const refunds = [];

  const buyerInsts =
    paySub?.buyerPaymentInstruments ||
    payCart?.buyerPaymentInstruments ||
    mods.paymentInfo?.paymentInstruments ||
    [];
  const refundInsts =
    paySub?.refundPaymentInstruments || payCart?.refundPaymentInstruments || [];

  for (const inst of buyerInsts) {
    const parsed = parseInstrument(inst, subPaidCents || totalCents, orderDate);
    if (isMultiOrder && subPaidCents > 0 && parsed.amount_cents !== subPaidCents) {
      continue;
    }
    const entry = {
      amount_cents: parsed.amount_cents,
      card_last4: parsed.card_last4,
      date: parsed.date,
      method: parsed.method,
    };
    const key = `${entry.amount_cents}|${entry.card_last4 || ""}|${entry.date}|${entry.method}`;
    if (parsed.isRefund) {
      if (!isMultiOrder || subRefundCents > 0) {
        refunds.push(entry);
      }
    } else if (!seenCharges.has(key)) {
      seenCharges.add(key);
      charges.push(entry);
    }
  }
  if (charges.length === 0 && buyerInsts.length > 0 && (subPaidCents || totalCents) > 0) {
    const first = parseInstrument(buyerInsts[0], subPaidCents || totalCents, orderDate);
    charges.push({
      amount_cents: subPaidCents || totalCents,
      card_last4: first.card_last4,
      date: first.date,
      method: first.method,
    });
  }

  if (!isMultiOrder || subRefundCents > 0) {
    for (const inst of refundInsts) {
      const parsed = parseInstrument(inst, subRefundCents, orderDate);
      refunds.push({
        amount_cents: parsed.amount_cents,
        card_last4: parsed.card_last4,
        date: parsed.date,
        method: parsed.method,
      });
    }
  }

  const allTableCells = [];
  for (const tbl of mods.printerFriendly?.tables || []) {
    for (const row of tbl?.rows || []) {
      for (const cell of row?.cells || []) {
        if (cell?.table?.rows) {
          allTableCells.push(cell);
        }
      }
    }
  }
  const matchingCells = allTableCells.filter(
    (cell) => joinTextSpans(cell.idKey).trim() === orderId,
  );
  const targetCells = matchingCells.length > 0 ? matchingCells : allTableCells;
  const items = [];
  for (const cell of targetCells) {
    for (const tr of cell.table.rows || []) {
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
  if (items.length === 0) {
    for (const container of mods.shipment?.containers || []) {
      for (const card of container?.cards || []) {
        for (const ic of card?.itemCardContainer?.cards || []) {
          const title = joinTextSpans(ic?.title).trim();
          if (title) {
            items.push({
              title,
              amount_cents: parseCents(joinTextSpans(ic?.unitPrice)) || subtotalCents || totalCents,
              quantity: 1,
              item_id: ic?.listingId || null,
            });
          }
        }
      }
    }
  }

  if (subtotalCents === 0 && items.length > 0) {
    subtotalCents = items.reduce((acc, it) => acc + (it.amount_cents || 0), 0);
  }
  if (totalCents === 0) {
    totalCents = subPaidCents || subtotalCents + shippingCents + taxCents;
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
    ...(refunds.length > 0 ? { refunds } : {}),
  };
};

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

async function collectEbaySummariesInPage(heldIds, startDateStr, endDateStr) {
  const PURCHASE_API_URL = "/mye/myebay/ajax/v2/purchase/mp/get";
  const MODULE_ID = "122164";

  const joinSpans = (node) =>
    (node?.textSpans || [])
      .filter((ts) => ts && typeof ts === "object")
      .map((ts) => ts.text || "")
      .join("");

  const parseDay = (raw) => {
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

  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const fetchRetry = async (url, options, maxAttempts = 3) => {
    let delay = 400;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const resp = await fetch(url, options);
      if (resp.status !== 429 && resp.status < 500) {
        return resp;
      }
      if (attempt === maxAttempts) {
        return resp;
      }
      await pause(delay + Math.floor(Math.random() * 200));
      delay *= 2;
    }
    return fetch(url, options);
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
      const resp = await fetchRetry(url, {
        method: "GET",
        credentials: "include",
        headers: { "X-Requested-With": "XMLHttpRequest", Accept: "*/*" },
      });
      if (resp.status === 401 || resp.status === 403 || /signin\.ebay\.com/i.test(resp.url)) {
        return {
          ok: false,
          needsSignIn: true,
          error: "Sign in to eBay first, then click Sync.",
        };
      }
      if (!resp.ok) {
        return {
          ok: false,
          error: `eBay purchase history returned HTTP ${resp.status}. Try again or update the omsync extension.`,
        };
      }
      const data = await resp.json();
      const river = data?.modules?.RIVER?.[0]?.data;
      if (!river) {
        return {
          ok: false,
          error:
            "eBay changed its purchase history response shape (missing modules.RIVER). Update the omsync extension.",
        };
      }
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
          if (joinSpans(sec[i]).toLowerCase().includes("order date")) {
            orderDate = parseDay(joinSpans(sec[i + 1]));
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
            if (joinSpans(sec[i]).toLowerCase().includes("order number")) {
              oid = joinSpans(sec[i + 1]).trim();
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

  return { ok: true, summaries };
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
      func: collectEbaySummariesInPage,
      args: [providerConfig.held_ids || [], period.start, period.end],
    });
    const listOutcome = results?.[0]?.result;
    if (!listOutcome) {
      return { ok: false, error: "Could not execute eBay sync inside the active tab." };
    }
    if (!listOutcome.ok) {
      return listOutcome;
    }

    const DETAIL_CONCURRENCY = 5;
    let fatalError = null;
    const detailResults = await mapWithConcurrency(
      listOutcome.summaries || [],
      DETAIL_CONCURRENCY,
      async (s) => {
        if (fatalError) {
          return null;
        }
        let resp;
        try {
          resp = await fetchWithBackoff(s.detailUrl, { method: "GET", credentials: "include" });
        } catch (err) {
          fatalError = {
            ok: false,
            error: `Could not fetch eBay order ${s.orderId}: ${err?.message || String(err)}`,
          };
          return null;
        }
        if (resp.status === 401 || resp.status === 403 || /signin\.ebay\.com/i.test(resp.url)) {
          fatalError = {
            ok: false,
            needsSignIn: true,
            error: "eBay requires sign-in to read order details. Sign in, then click Sync again.",
          };
          return null;
        }
        if (!resp.ok) {
          fatalError = {
            ok: false,
            error: `eBay order ${s.orderId} returned HTTP ${resp.status}. Try again later.`,
          };
          return null;
        }
        const html = await resp.text();
        const state = extractAppState(html);
        if (!state) {
          fatalError = {
            ok: false,
            error: `eBay changed its order details page — could not read __APP_INITIAL_STATE__ for order ${s.orderId} (HTTP ${resp.status}, url=${resp.url}, ${html.length} bytes). Update the omsync extension.`,
          };
          return null;
        }
        const orderData = extractOrderData(state, s.orderId, s.orderDate);
        return {
          receipt_id: orderData.order_id,
          receipt_date: orderData.order_date,
          payload: orderData,
        };
      },
    );

    if (fatalError) {
      return fatalError;
    }

    return { ok: true, items: detailResults.filter(Boolean), skipped: [] };
  },
};
