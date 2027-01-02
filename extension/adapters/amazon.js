// Amazon receipt adapter: reads the Iris UPX token from the Amazon Payments
// transactions page, paginates transactions, and fetches printable invoices.
// Fails loudly when Amazon changes its payment-method schema, pagination shape,
// or printable invoice DOM, or when an invoice fetch hits sign-in/verification.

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
  const NON_CARD_RE =
    /\b(gift\s*card|gift\s*balance|points?|rewards?|promotional|promo|ebt|snap|balance|venmo|paypal|affirm|checking|bank|ach|reload)\b/i;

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

  const parsePaymentMethod = (tx) => {
    const pm = tx?.paymentMethodDisplayStringData;
    if (!pm || typeof pm !== "object") {
      return { kind: "non_card", cardLast4: null, raw: "" };
    }
    const directDigits = String(pm?.paymentMethodNumber?.lastDigits || "").trim();
    if (/^\d{4}$/.test(directDigits)) {
      return { kind: "card", cardLast4: directDigits, raw: directDigits };
    }
    const name = String(pm?.paymentMethodName || "").trim();
    if (!name) {
      return { kind: "unrecognized", cardLast4: null, raw: JSON.stringify(pm) };
    }
    const maskedMatch = name.match(/[•*·xX]{2,}\s*(\d{4})\b/) || name.match(/\b(\d{4})\s*$/);
    if (maskedMatch) {
      return { kind: "card", cardLast4: maskedMatch[1], raw: name };
    }
    if (NON_CARD_RE.test(name)) {
      return { kind: "non_card", cardLast4: null, raw: name };
    }
    return { kind: "unrecognized", cardLast4: null, raw: name };
  };

  const extractOrderId = (display) => String(display || "").replace("Order #", "").trim();
  const isAmazonPayOrder = (oid) => /^P\d{2}-/i.test(oid);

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
    const resp = await fetchWithBackoff(GET_TX_URL, {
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
      const needsSignIn = resp.status === 401 || resp.status === 403;
      return {
        ok: false,
        needsSignIn,
        error: needsSignIn
          ? `Amazon Payments session expired (HTTP ${resp.status}). Sign in again, then click Sync.`
          : `Amazon Payments API returned HTTP ${resp.status}. Try again or update the omsync extension.`,
      };
    }
    const data = await resp.json();
    const display = data?.displayResponse;
    if (!display || !Array.isArray(display.transactionsList)) {
      return {
        ok: false,
        error:
          "Amazon changed its Payments API response shape (missing displayResponse.transactionsList). Update the omsync extension.",
      };
    }
    const batch = display.transactionsList;
    if (batch.length === 0) {
      break;
    }
    transactions.push(...batch);
    cursor = display.lastEvaluatedKey || null;
    hasMore = Boolean(cursor);
  }

  // Group transactions in date range by order ID, failing loudly on schema drift.
  const orders = new Map();
  const unrecognizedMethods = [];
  for (const tx of transactions) {
    const isoDate = parseDate(tx?.formattedDate);
    if (!isoDate || isoDate < startDateStr || isoDate > endDateStr) {
      continue;
    }
    const { cents, isRefund } = parseCents(tx?.formattedAmount);
    const pm = parsePaymentMethod(tx);
    if (pm.kind === "unrecognized") {
      unrecognizedMethods.push(pm.raw);
    }
    const txKey = String(tx?.transactionKey || "").trim() || null;
    const descriptor = String(tx?.statementDescriptor || "").trim() || null;

    for (const order of tx?.orderData || []) {
      const oid = extractOrderId(order?.orderDisplayString);
      if (!oid) {
        continue;
      }
      if (!orders.has(oid)) {
        orders.set(oid, {
          charges: [],
          refunds: [],
          seenCharges: new Set(),
          seenRefunds: new Set(),
          descriptor,
        });
      }
      const entry = orders.get(oid);
      if (!entry.descriptor && descriptor) {
        entry.descriptor = descriptor;
      }
      const dedupKey = txKey || `${cents}|${isoDate}|${pm.cardLast4 || ""}`;
      if (isRefund) {
        if (!entry.seenRefunds.has(dedupKey)) {
          entry.seenRefunds.add(dedupKey);
          entry.refunds.push({
            amount_cents: cents,
            card_last4: pm.cardLast4,
            date: isoDate,
            ...(txKey ? { tx_key: txKey } : {}),
          });
        }
      } else if (!entry.seenCharges.has(dedupKey)) {
        entry.seenCharges.add(dedupKey);
        entry.charges.push({
          amount_cents: cents,
          card_last4: pm.cardLast4,
          date: isoDate,
          ...(txKey ? { tx_key: txKey } : {}),
        });
      }
    }
  }

  if (unrecognizedMethods.length > 0) {
    const sample = [...new Set(unrecognizedMethods)].slice(0, 3).join(", ");
    return {
      ok: false,
      error: `Amazon changed its payment method format — could not read card digits from ${unrecognizedMethods.length} transaction(s) (e.g. ${sample}). Update the omsync extension.`,
    };
  }

  const parseInvoiceHtml = (html, url) => {
    const doc = new DOMParser().parseFromString(html, "text/html");
    const title = (doc.title || "").trim();
    const isSignIn =
      /\/ap\/(signin|cvf|mfa)/i.test(url || "") ||
      Boolean(doc.querySelector('form[name="signIn"], #ap_email, #ap_password')) ||
      /^amazon sign[- ]?in$/i.test(title);
    if (isSignIn) {
      return { authRequired: true, captcha: false, order_date: null, tax_cents: 0, items: [] };
    }
    const bodyText = (doc.body?.textContent || "").replace(/\s+/g, " ");
    const isCaptcha =
      Boolean(doc.querySelector('form[action*="validateCaptcha"]')) ||
      /enter the characters you see below|sorry, we just need to make sure you're not a robot/i.test(
        bodyText,
      );
    if (isCaptcha) {
      return { authRequired: false, captcha: true, order_date: null, tax_cents: 0, items: [] };
    }

    const textOf = (el) => (el?.textContent || "").replace(/\s+/g, " ").trim();
    const rawDate = textOf(doc.querySelector('[data-component="orderDate"]'));
    const orderDate = parseDate(rawDate);
    const rows = [...doc.querySelectorAll('[data-component="purchasedItems"]')];
    const parseRow = (row) => {
      const itemTitle = textOf(row.querySelector('[data-component="itemTitle"]'));
      const priceText = textOf(
        row.querySelector('[data-component="unitPrice"] .a-offscreen') ||
          row.querySelector('[data-component="unitPrice"]'),
      );
      const priceMatch = priceText.match(/\$([\d,.]+)/);
      const priceCents = priceMatch
        ? Math.round(Number.parseFloat(priceMatch[1].replaceAll(",", "")) * 100)
        : 0;
      const qtyText =
        textOf(row.querySelector(".od-item-view-qty")) ||
        textOf(row.querySelector('[data-component="quantity"]'));
      const qtyMatch = qtyText.match(/\d+/);
      const quantity = qtyMatch ? Math.max(1, Number.parseInt(qtyMatch[0], 10)) : 1;
      return { title: itemTitle, price_cents: priceCents, quantity };
    };
    const invItems =
      rows.length > 0
        ? rows.map(parseRow).filter((it) => it.title)
        : [...doc.querySelectorAll('[data-component="itemTitle"]')].map((el, idx) => {
            const prices = [...doc.querySelectorAll('[data-component="unitPrice"]')].map(textOf);
            const qtys = [...doc.querySelectorAll('[data-component="quantity"]')].map(textOf);
            const priceMatch = (prices[idx] || "").match(/\$([\d,.]+)/);
            const priceCents = priceMatch
              ? Math.round(Number.parseFloat(priceMatch[1].replaceAll(",", "")) * 100)
              : 0;
            const qtyMatch = (qtys[idx] || "").match(/\d+/);
            const quantity = qtyMatch ? Math.max(1, Number.parseInt(qtyMatch[0], 10)) : 1;
            return { title: textOf(el), price_cents: priceCents, quantity };
          });

    const taxMatch = bodyText.match(/tax to be collected:?\s*\$\s*([\d,]+\.\d{2})/i);
    const taxCents = taxMatch
      ? Math.round(Number.parseFloat(taxMatch[1].replaceAll(",", "")) * 100)
      : 0;

    return {
      authRequired: false,
      captcha: false,
      title,
      htmlLength: html.length,
      order_date: orderDate,
      tax_cents: taxCents,
      items: invItems,
    };
  };

  const rawItems = (invItems) =>
    (invItems || []).map((it) => ({
      title: it.title || "Amazon Item",
      unit_price_cents: it.price_cents || 0,
      quantity: it.quantity || 1,
    }));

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

  let fatalError = null;
  const items = await mapWithConcurrency(
    ordersToProcess,
    INVOICE_CONCURRENCY,
    async ([oid, info]) => {
      if (fatalError) {
        return null;
      }
      const shouldFetchInvoice = !isAmazonPayOrder(oid) && !heldSet.has(oid);
      let inv = { order_date: null, tax_cents: 0, items: [] };
      if (shouldFetchInvoice) {
        let invResp;
        try {
          invResp = await fetchWithBackoff(`${INVOICE_PREFIX}${encodeURIComponent(oid)}`, {
            method: "GET",
            credentials: "include",
          });
        } catch (err) {
          fatalError = {
            ok: false,
            error: `Could not fetch Amazon invoice for order ${oid}: ${err?.message || String(err)}`,
          };
          return null;
        }
        if (!invResp.ok) {
          const needsSignIn = invResp.status === 401 || invResp.status === 403;
          fatalError = {
            ok: false,
            needsSignIn,
            error: needsSignIn
              ? `Amazon denied access to invoice for order ${oid} (HTTP ${invResp.status}). Sign in again, then click Sync.`
              : `Amazon returned HTTP ${invResp.status} for invoice ${oid}. Try again later.`,
          };
          return null;
        }
        inv = parseInvoiceHtml(await invResp.text(), invResp.url);
        if (inv.authRequired) {
          fatalError = {
            ok: false,
            needsSignIn: true,
            error:
              "Amazon requires a fresh sign-in to read order invoices. Open an order invoice in this tab to sign in, then click Sync again.",
          };
          return null;
        }
        if (inv.captcha) {
          fatalError = {
            ok: false,
            needsSignIn: true,
            error:
              "Amazon showed a verification check while reading order invoices. Complete it in this tab, then click Sync again.",
          };
          return null;
        }
        if (inv.items.length === 0) {
          fatalError = {
            ok: false,
            error: `Amazon changed its printable invoice page — no items could be read for order ${oid} (HTTP ${invResp.status}, title=${JSON.stringify(inv.title || "")}, url=${invResp.url}, ${inv.htmlLength} bytes). Update the omsync extension.`,
          };
          return null;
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
          ...(info.descriptor ? { descriptor: info.descriptor } : {}),
          items: rawItems(inv.items),
          charges: info.charges,
          refunds: info.refunds,
        },
      };
    },
  );

  if (fatalError) {
    return fatalError;
  }

  return { ok: true, items: items.filter(Boolean), skipped: [] };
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
