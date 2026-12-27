// Costco receipt adapter: queries Costco's GraphQL receipts endpoint from the
// logged-in costco.com tab in 3-month chunks for both warehouse receipts
// (receiptsWithCounts) and Costco.com online orders (getOnlineOrders + getOrderDetails),
// skipping already-held IDs.

function isCostcoUrl(url) {
  try {
    const host = new URL(url).hostname;
    return host === "costco.com" || host.endsWith(".costco.com");
  } catch {
    return false;
  }
}

async function runCostcoInPage(heldIds, startDateStr, endDateStr) {
  const GRAPHQL_URL = "https://ecom-api.costco.com/ebusiness/order/v1/orders/graphql";
  const DEFAULT_CLIENT_IDENTIFIER = "481b1aec-aa3b-454b-b81b-48187e28f205";
  const ONLINE_WAREHOUSE_NUMBER = "847";
  const ONLINE_PAGE_SIZE = 10;

  const RECEIPTS_QUERY = `
query receiptsWithCounts($startDate: String!, $endDate: String!, $documentType: String!, $documentSubType: String!) {
  receiptsWithCounts(startDate: $startDate, endDate: $endDate, documentType: $documentType, documentSubType: $documentSubType) {
    inWarehouse gasStation carWash gasAndCarWash
    receipts {
      warehouseName receiptType documentType transactionDateTime transactionDate
      companyNumber warehouseNumber operatorNumber warehouseShortName registerNumber
      transactionNumber transactionType transactionBarcode total
      warehouseAddress1 warehouseAddress2 warehouseCity warehouseState warehouseCountry warehousePostalCode
      totalItemCount subTotal taxes invoiceNumber sequenceNumber
      itemArray {
        itemNumber itemDescription01 frenchItemDescription1 itemDescription02 frenchItemDescription2
        itemIdentifier itemDepartmentNumber unit amount taxFlag merchantID entryMethod
        transDepartmentNumber fuelUnitQuantity fuelGradeCode itemUnitPriceAmount
        fuelUomCode fuelUomDescription fuelUomDescriptionFr fuelGradeDescription fuelGradeDescriptionFr
      }
      tenderArray {
        tenderTypeCode tenderSubTypeCode tenderDescription amountTender displayAccountNumber
        sequenceNumber approvalNumber responseCode tenderTypeName transactionID merchantID
        entryMethod tenderAcctTxnNumber tenderAuthorizationCode tenderTypeNameFr
        tenderEntryMethodDescription walletType walletId storedValueBucket
      }
      couponArray { upcnumberCoupon voidflagCoupon refundflagCoupon taxflagCoupon amountCoupon }
      subTaxes {
        tax1 tax2 tax3 tax4
        aTaxPercent aTaxLegend aTaxAmount aTaxPrintCode aTaxPrintCodeFR aTaxIdentifierCode
        bTaxPercent bTaxLegend bTaxAmount bTaxPrintCode bTaxPrintCodeFR bTaxIdentifierCode
        cTaxPercent cTaxLegend cTaxAmount cTaxIdentifierCode
        dTaxPercent dTaxLegend dTaxAmount dTaxPrintCode dTaxPrintCodeFR dTaxIdentifierCode
        uTaxLegend uTaxAmount uTaxableAmount
      }
      instantSavings membershipNumber
    }
  }
}`
    .replace(/\s+/g, " ")
    .trim();

  const ONLINE_ORDERS_QUERY = `
query getOnlineOrders($startDate:String!, $endDate:String!, $pageNumber:Int, $pageSize:Int, $warehouseNumber:String!) {
  getOnlineOrders(startDate:$startDate, endDate:$endDate, pageNumber:$pageNumber, pageSize:$pageSize, warehouseNumber:$warehouseNumber) {
    pageNumber pageSize totalNumberOfRecords
    bcOrders {
      orderHeaderId
      orderPlacedDate : orderedDate
      orderNumber : sourceOrderNumber
      orderTotal
      warehouseNumber
      status
    }
  }
}`
    .replace(/\s+/g, " ")
    .trim();

  const ONLINE_ORDER_DETAILS_QUERY = `
query getOrderDetails($orderNumbers: [String]) {
  getOrderDetails(orderNumbers:$orderNumbers) {
    warehouseNumber
    orderNumber : sourceOrderNumber
    orderPlacedDate : orderedDate
    status locale
    shopCardAppliedAmount walletShopCardAppliedAmount giftOfMembershipAppliedAmount
    merchandiseTotal retailDeliveryFee shippingAndHandling grocerySurcharge frozenSurchargeFee
    uSTaxTotal1 foreignTaxTotal1 foreignTaxTotal2 foreignTaxTotal3 foreignTaxTotal4
    orderTotal nonMemberSurchargeAmount discountAmount
    retailDeliveryFees { key value }
    developmentFees { key value }
    orderPayment {
      paymentType totalCharged cardNumber isGOMPayment storedValueBucket
    }
    shipToAddress : orderShipTos {
      isShipToWarehouse
      orderLineItems {
        orderStatus orderNumber orderedDate itemTypeId isFeeItem
        itemNumber
        itemDescription : sourceItemDescription
        price : unitPrice
        quantity : orderedTotalQuantity
        merchandiseTotalAmount
        lineItemId lineNumber shippingChargeAmount returnStatus
        returnableQuantity totalReturnedQuantity
        itemStatus {
          orderPlaced { quantity transactionDate }
          shipped { quantity transactionDate }
          cancelled { quantity transactionDate }
          returned { quantity transactionDate }
          delivered { quantity transactionDate }
        }
        shipment {
          lineNumber orderNumber shippedDate deliveredDate
        }
      }
    }
  }
}`
    .replace(/\s+/g, " ")
    .trim();

  const readIdToken = () => {
    const direct = window.localStorage.getItem("idToken");
    if (direct) {
      return direct;
    }
    for (const store of [window.localStorage, window.sessionStorage]) {
      for (let i = 0; i < store.length; i += 1) {
        const key = store.key(i);
        if (!key || !key.toLowerCase().includes("idtoken")) {
          continue;
        }
        const raw = store.getItem(key);
        if (!raw) {
          continue;
        }
        try {
          const parsed = JSON.parse(raw);
          if (parsed?.credentialType === "IdToken" && parsed?.secret) {
            return String(parsed.secret);
          }
        } catch {
          // Non-JSON storage value.
        }
      }
    }
    return null;
  };

  const readClientId = () => {
    const direct =
      window.localStorage.getItem("clientID") || window.localStorage.getItem("clientId");
    if (direct) {
      return direct;
    }
    for (const store of [window.localStorage, window.sessionStorage]) {
      for (let i = 0; i < store.length; i += 1) {
        const key = store.key(i);
        if (!key) {
          continue;
        }
        if (["clientid", "client_id", "wcs_clientid"].includes(key.toLowerCase())) {
          const raw = store.getItem(key);
          if (raw) {
            return raw;
          }
        }
      }
    }
    return null;
  };

  const idToken = readIdToken();
  const clientId = readClientId();
  if (!idToken || !clientId) {
    return {
      ok: false,
      needsSignIn: true,
      error: "Costco session tokens were not found. Sign in to Costco first, then click Sync.",
    };
  }

  const clientIdentifier =
    window.costco?.clientIdentifier ||
    window.__INITIAL_STATE__?.clientIdentifier ||
    window.localStorage.getItem("clientIdentifier") ||
    window.localStorage.getItem("Client-Identifier") ||
    DEFAULT_CLIENT_IDENTIFIER;

  const headers = {
    "Content-Type": "application/json-patch+json",
    "Costco.Env": "ecom",
    "Costco.Service": "restOrders",
    "Costco-X-Wcs-Clientid": clientId,
    "Client-Identifier": String(clientIdentifier).trim(),
    "Costco-X-Authorization": `Bearer ${idToken}`,
  };

  const parseIso = (iso) => {
    const [y, m, d] = iso.split("-").map((n) => Number.parseInt(n, 10));
    return new Date(y, m - 1, d);
  };
  const fmtWarehouseDate = (dt) =>
    `${dt.getMonth() + 1}/${String(dt.getDate()).padStart(2, "0")}/${dt.getFullYear()}`;
  const fmtOnlineDate = (dt) =>
    `${dt.getFullYear()}-${dt.getMonth() + 1}-${String(dt.getDate()).padStart(2, "0")}`;

  const chunks = [];
  let cur = parseIso(startDateStr);
  const endDt = parseIso(endDateStr);
  while (cur <= endDt) {
    const nextStart = new Date(cur.getFullYear(), cur.getMonth() + 3, cur.getDate());
    const chunkEnd = new Date(nextStart.getTime() - 86400000);
    chunks.push([cur, chunkEnd < endDt ? chunkEnd : endDt]);
    cur = nextStart;
  }

  const CHUNK_CONCURRENCY = 4;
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

  const postGql = async (query, variables) => {
    const resp = await fetchWithBackoff(GRAPHQL_URL, {
      method: "POST",
      headers,
      body: JSON.stringify({ query, variables }),
    });
    if (resp.status === 401 || resp.status === 403) {
      return {
        ok: false,
        needsSignIn: true,
        error: "Costco rejected the session. Sign in to Costco again, then click Sync.",
      };
    }
    if (!resp.ok) {
      return {
        ok: false,
        error: `Costco receipts request failed with HTTP ${resp.status}.`,
      };
    }
    const json = await resp.json();
    if (json?.errors) {
      const firstMsg = String(json.errors?.[0]?.message || "").trim();
      return {
        ok: false,
        error: firstMsg
          ? `Costco query error: ${firstMsg.slice(0, 140)}`
          : "Costco receipts query returned errors.",
      };
    }
    return { ok: true, data: json?.data || {} };
  };

  // 1. Warehouse / gas / car wash receipts
  const chunkOutcomes = await mapWithConcurrency(
    chunks,
    CHUNK_CONCURRENCY,
    async ([chunkStart, chunkEnd]) => {
      const res = await postGql(RECEIPTS_QUERY, {
        startDate: fmtWarehouseDate(chunkStart),
        endDate: fmtWarehouseDate(chunkEnd),
        documentType: "all",
        documentSubType: "all",
      });
      if (!res.ok) {
        return res;
      }
      return { ok: true, receipts: res.data?.receiptsWithCounts?.receipts || [] };
    },
  );

  for (const outcome of chunkOutcomes) {
    if (!outcome.ok) {
      return outcome;
    }
  }

  const heldSet = new Set(heldIds || []);
  const seen = new Set();
  const items = [];
  const skipped = [];

  for (const outcome of chunkOutcomes) {
    for (const receipt of outcome.receipts) {
      const barcode = String(receipt?.transactionBarcode || "").trim();
      if (!barcode || seen.has(barcode) || heldSet.has(barcode)) {
        continue;
      }
      seen.add(barcode);
      const rawDate = String(receipt?.transactionDate || receipt?.transactionDateTime || "").slice(
        0,
        10,
      );
      items.push({
        receipt_id: barcode,
        receipt_date: /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : null,
        payload: receipt,
      });
    }
  }

  // 2. Costco.com online orders (list in 3-month chunks, then fetch details for new orders)
  const onlineOrderNumbers = [];
  const seenOnline = new Set();
  const onlineChunkOutcomes = await mapWithConcurrency(
    chunks,
    CHUNK_CONCURRENCY,
    async ([chunkStart, chunkEnd]) => {
      const orders = [];
      let pageNumber = 1;
      while (true) {
        const res = await postGql(ONLINE_ORDERS_QUERY, {
          startDate: fmtOnlineDate(chunkStart),
          endDate: fmtOnlineDate(chunkEnd),
          pageNumber,
          pageSize: ONLINE_PAGE_SIZE,
          warehouseNumber: ONLINE_WAREHOUSE_NUMBER,
        });
        if (!res.ok) {
          return res;
        }
        const pages = Array.isArray(res.data?.getOnlineOrders) ? res.data.getOnlineOrders : [];
        const page = pages[0];
        const batch = Array.isArray(page?.bcOrders) ? page.bcOrders : [];
        orders.push(...batch);
        const total = Number(page?.totalNumberOfRecords || 0);
        if (batch.length === 0 || pageNumber * ONLINE_PAGE_SIZE >= total) {
          break;
        }
        pageNumber += 1;
      }
      return { ok: true, orders };
    },
  );

  for (const outcome of onlineChunkOutcomes) {
    if (!outcome.ok) {
      if (outcome.needsSignIn) {
        return outcome;
      }
      skipped.push(`Could not list some Costco.com online orders (${outcome.error}).`);
      continue;
    }
    for (const order of outcome.orders) {
      const orderNum = String(order?.orderNumber || "").trim();
      const status = String(order?.status || "").toLowerCase();
      const total = Number(order?.orderTotal ?? 0);
      if (!orderNum || status === "cancelled" || total === 0) {
        continue;
      }
      const receiptId = `online-${orderNum}`;
      if (seenOnline.has(orderNum) || heldSet.has(receiptId) || heldSet.has(orderNum)) {
        continue;
      }
      seenOnline.add(orderNum);
      onlineOrderNumbers.push({
        orderNum,
        receiptId,
        placedDate: String(order?.orderPlacedDate || "").slice(0, 10),
      });
    }
  }

  if (onlineOrderNumbers.length > 0) {
    const detailOutcomes = await mapWithConcurrency(
      onlineOrderNumbers,
      CHUNK_CONCURRENCY,
      async (entry) => {
        const res = await postGql(ONLINE_ORDER_DETAILS_QUERY, {
          orderNumbers: [entry.orderNum],
        });
        if (!res.ok) {
          return { ok: false, orderNum: entry.orderNum, error: res.error };
        }
        const detail = res.data?.getOrderDetails;
        if (!detail || typeof detail !== "object") {
          return { ok: false, orderNum: entry.orderNum, error: "empty order details" };
        }
        const rawDate = String(detail.orderPlacedDate || entry.placedDate || "").slice(0, 10);
        return {
          ok: true,
          item: {
            receipt_id: entry.receiptId,
            receipt_date: /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : null,
            payload: detail,
          },
        };
      },
    );

    for (const outcome of detailOutcomes) {
      if (outcome?.ok && outcome.item) {
        items.push(outcome.item);
      } else if (outcome?.orderNum) {
        skipped.push(`Could not fetch Costco.com order ${outcome.orderNum} (${outcome.error}).`);
      }
    }
  }

  return { ok: true, items, skipped };
}

export const costcoAdapter = {
  key: "costco",
  connectorKeys: ["costco"],
  kind: "receipt",
  displayName: "Costco",
  matchesUrl: isCostcoUrl,
  async fetchStatements(tabId, providerConfig, period) {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: runCostcoInPage,
      args: [providerConfig.held_ids || [], period.start, period.end],
    });
    const outcome = results?.[0]?.result;
    if (!outcome) {
      return { ok: false, error: "Could not execute Costco sync inside the active tab." };
    }
    return outcome;
  },
};
