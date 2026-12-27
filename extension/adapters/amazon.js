// Amazon receipt adapter: reads the Iris UPX token from the Amazon Payments
// transactions page, paginates transactions, and fetches printable invoices.

function isAmazonUrl(url) {
  try {
    const host = new URL(url).hostname;
    return host === "amazon.com" || host.endsWith(".amazon.com");
  } catch {
    return false;
  }
}

async function runAmazonInPage(heldIds, heldFingerprints, startDateStr, endDateStr) {
  const GET_TX_URL = "/payments-portal/data/iris/live/v1/data/manage/get-transactions";
  const INVOICE_PREFIX = "/gp/css/summary/print.html?orderID=";
  const INVOICE_CONCURRENCY = 5;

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

  if (!window.location.pathname.includes("/cpe/yourpayments/transactions")) {
    return {
      ok: false,
      needsSignIn: true,
      error:
        "Open Amazon Your Payments Transactions (amazon.com/cpe/yourpayments/transactions) while signed in, then click Sync.",
    };
  }

  const props = window.__NEXT_DATA__?.props?.pageProps || {};
  const trs = props.state?.transactionResponseState || {};
  const visible = trs.visibleTransactionResponse || {};
  const token = props.token || null;
  if (!token) {
    return {
      ok: false,
      needsSignIn: true,
      error: "Amazon did not expose a session token on this page. Refresh or sign in, then click Sync.",
    };
  }

  const parseDate = (raw) => {
    if (!raw) {
      return null;
    }
    const dt = new Date(raw.trim());
    if (Number.isNaN(dt.getTime())) {
      return null;
    }
    return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
  };

  const parseCents = (raw) => {
    const cleaned = String(raw || "").trim();
    const isRefund = cleaned.startsWith("+");
    const num = Number.parseFloat(cleaned.replace(/[+$,\s-]/g, ""));
    return {
      cents: Number.isNaN(num) ? 0 : Math.round(num * 100),
      isRefund,
    };
  };

  const extractOrderId = (display) => String(display || "").replace("Order #", "").trim();

  const transactions = [];
  const initialList = visible.transactionList || props.transactionList || [];
  if (Array.isArray(initialList)) {
    transactions.push(...initialList);
  }

  let cursor = trs.lastEvaluatedPageKey || props.lastEvaluatedPageKey || null;
  let hasMore = Boolean(cursor) || transactions.length === 0;
  while (hasMore) {
    if (transactions.length > 0) {
      const oldest = parseDate(transactions[transactions.length - 1]?.formattedDate);
      if (oldest && oldest < startDateStr) {
        break;
      }
    }
    const payload = {
      type: "GetTransactions",
      locale: "en_US",
      surfaceInfo: {
        surfaceType: "desktop",
        clientApplicationType: "browser",
        surfaceFeatures: [],
        userAgent: navigator.userAgent,
      },
      requestTraceId: `OMS${Math.floor(Date.now() / 1000)}`,
      applicationInstanceTraceId: `OMSINST${Math.floor(Date.now() / 1000)}`,
      transactionsViewRequest: { filtersControls: { includeFilters: true } },
      widgetName: "ViewTransactions",
    };
    if (cursor) {
      payload.exclusiveStartKey = cursor;
    }
    const resp = await fetch(GET_TX_URL, {
      method: "POST",
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "x-amzn-upx-token": token,
      },
      body: JSON.stringify(payload),
    });
    if (!resp.ok) {
      break;
    }
    const data = await resp.json();
    const display = data?.displayResponse || {};
    const batch = display.transactionsList || [];
    if (!Array.isArray(batch) || batch.length === 0) {
      break;
    }
    transactions.push(...batch);
    cursor = display.lastEvaluatedKey || null;
    hasMore = Boolean(cursor);
  }

  // Group transactions in date range by order ID.
  const orders = new Map();
  for (const tx of transactions) {
    const isoDate = parseDate(tx?.formattedDate);
    if (!isoDate || isoDate < startDateStr || isoDate > endDateStr) {
      continue;
    }
    const { cents, isRefund } = parseCents(tx?.formattedAmount);
    const cardLast4 =
      String(tx?.paymentMethodDisplayStringData?.paymentMethodNumber?.lastDigits || "").trim() ||
      null;
    for (const order of tx?.orderData || []) {
      const oid = extractOrderId(order?.orderDisplayString);
      if (!oid) {
        continue;
      }
      if (!orders.has(oid)) {
        orders.set(oid, { charges: [], refunds: [] });
      }
      const entry = orders.get(oid);
      if (isRefund) {
        entry.refunds.push({
          amount_cents: cents,
          card_last4: cardLast4,
          date: isoDate,
          reason: "Customer Return",
        });
      } else {
        entry.charges.push({
          amount_cents: cents,
          card_last4: cardLast4,
          date: isoDate,
        });
      }
    }
  }

  const parseInvoiceHtml = (html) => {
    const doc = new DOMParser().parseFromString(html, "text/html");
    const textOf = (el) => (el?.textContent || "").replace(/\s+/g, " ").trim();
    const rawDate = textOf(doc.querySelector('[data-component="orderDate"]'));
    const orderDate = parseDate(rawDate);
    const titles = [...doc.querySelectorAll('[data-component="itemTitle"]')].map(textOf);
    const prices = [...doc.querySelectorAll('[data-component="unitPrice"]')].map(textOf);
    const qtys = [...doc.querySelectorAll('[data-component="quantity"]')].map(textOf);

    const invItems = titles.map((title, idx) => {
      const priceMatch = (prices[idx] || "").match(/\$([\d,.]+)/);
      const priceCents = priceMatch ? Math.round(Number.parseFloat(priceMatch[1].replaceAll(",", "")) * 100) : 0;
      const qtyMatch = (qtys[idx] || "").match(/\d+/);
      const quantity = qtyMatch ? Number.parseInt(qtyMatch[0], 10) : 1;
      return { title, price_cents: priceCents, quantity };
    });

    const fullText = (doc.body?.textContent || "").replace(/\s+/g, " ");
    const taxMatch = fullText.match(/tax to be collected:?\s*\$\s*([\d,]+\.\d{2})/i);
    const taxCents = taxMatch
      ? Math.round(Number.parseFloat(taxMatch[1].replaceAll(",", "")) * 100)
      : 0;

    return { order_date: orderDate, tax_cents: taxCents, items: invItems };
  };

  const allocateItems = (invItems, totalCents) => {
    if (!invItems || invItems.length === 0) {
      return [{ title: "Amazon Order", amount_cents: totalCents, quantity: 1 }];
    }
    const subtotal = invItems.reduce((acc, it) => acc + (it.price_cents || 0), 0);
    if (subtotal <= 0) {
      const each = Math.floor(totalCents / invItems.length);
      return invItems.map((it) => ({
        title: it.title || "Amazon Item",
        amount_cents: each > 0 ? each : totalCents,
        quantity: it.quantity || 1,
      }));
    }
    let remaining = totalCents;
    return invItems.map((it, idx) => {
      const share =
        idx === invItems.length - 1
          ? remaining
          : Math.round((totalCents * (it.price_cents || 0)) / subtotal);
      remaining -= share;
      return {
        title: it.title || "Amazon Item",
        amount_cents: share > 0 ? share : totalCents,
        quantity: it.quantity || 1,
      };
    });
  };

  const heldSet = new Set(heldIds || []);
  const fingerprints =
    heldFingerprints && typeof heldFingerprints === "object" ? heldFingerprints : {};
  const chargeToken = (entry) => `${entry.amount_cents}|${entry.date}|${entry.card_last4 || ""}`;
  const isUnchangedHeld = (oid, info) => {
    if (!heldSet.has(oid)) {
      return false;
    }
    const fp = fingerprints[oid];
    if (!fp) {
      return false;
    }
    const knownCharges = new Set(fp.charges || []);
    const knownRefunds = new Set(fp.refunds || []);
    return (
      info.charges.every((c) => knownCharges.has(chargeToken(c))) &&
      info.refunds.every((r) => knownRefunds.has(chargeToken(r)))
    );
  };

  const ordersToProcess = [];
  for (const [oid, info] of orders.entries()) {
    if (isUnchangedHeld(oid, info)) {
      continue;
    }
    ordersToProcess.push([oid, info]);
  }

  const items = await mapWithConcurrency(
    ordersToProcess,
    INVOICE_CONCURRENCY,
    async ([oid, info]) => {
      let inv = { order_date: null, tax_cents: 0, items: [] };
      if (!heldSet.has(oid)) {
        try {
          const invResp = await fetchWithBackoff(`${INVOICE_PREFIX}${encodeURIComponent(oid)}`, {
            method: "GET",
            credentials: "include",
          });
          if (invResp.ok) {
            inv = parseInvoiceHtml(await invResp.text());
          }
        } catch {
          // Fallback to order without itemized invoice.
        }
      }
      const totalCents = info.charges.reduce((acc, c) => acc + c.amount_cents, 0);
      const orderDate =
        inv.order_date || info.charges[0]?.date || info.refunds[0]?.date || endDateStr;
      return {
        receipt_id: oid,
        receipt_date: orderDate,
        payload: {
          order_id: oid,
          order_date: orderDate,
          total_cents: totalCents,
          tax_cents: inv.tax_cents,
          items: allocateItems(inv.items, totalCents),
          charges: info.charges,
          refunds: info.refunds,
        },
      };
    },
  );

  return { ok: true, items, skipped: [] };
}

export const amazonAdapter = {
  key: "amazon",
  connectorKeys: ["amazon"],
  kind: "receipt",
  displayName: "Amazon",
  matchesUrl: isAmazonUrl,
  async fetchStatements(tabId, providerConfig, period) {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: runAmazonInPage,
      args: [
        providerConfig.held_ids || [],
        providerConfig.held_fingerprints || {},
        period.start,
        period.end,
      ],
    });
    const outcome = results?.[0]?.result;
    if (!outcome) {
      return { ok: false, error: "Could not execute Amazon sync inside the active tab." };
    }
    return outcome;
  },
};
