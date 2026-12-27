// CDP-based tab traffic capture for building and debugging bank/store adapters.
// Mirrors scripts/bank_record.py + scripts/bank_trace.py inside the user's already signed-in tab.

const CAPTURE_DB_NAME = "omsync_extension_capture";
const CAPTURE_DB_VERSION = 1;
const CAPTURE_STORE = "captures";
const LATEST_KEY = "latest";
const STATUS_SESSION_KEY = "omsync_capture_status";

const MAX_BODY_BYTES = 2_000_000;
const CAPTURE_TYPES = new Set(["Document", "XHR", "Fetch", "Other"]);
const ASSET_RE = /\.(?:js|mjs|css|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|eot|map|mp4|webm)(\?|$)/i;
const SENSITIVE_URL_RE =
  /log.?[io]n|sign.?[io]n|sign.?on|auth|otp|mfa|passw|credential|verif|challenge/i;
const SENSITIVE_FIELD_RE =
  /(?:^|[&{,"\s])[\w.-]*(?:passw|passcode|pwd|otp|ssn|secret)[\w.-]*"?\s*[=:]/i;
const SENSITIVE_HEADER_RE =
  /^(?:cookie|set-cookie|authorization|proxy-authorization|.*token.*|.*secret.*|.*auth.*|.*session.*|.*key.*|.*csrf.*|.*xsrf.*)$/i;
const STANDARD_HEADER_RE =
  /^(?:accept.*|user-agent|referer|origin|host|connection|content-(?:length|type)|cache-control|pragma|upgrade-insecure-requests|priority|cookie|dnt|sec-.*|:.*)$/i;
const PII_KEY_RE =
  /(?:email|phone|mobile|address|street|city|zip|postal|first.?name|last.?name|full.?name|nameoncard|recipient|customer.?name|member.?name|membership.?num|birth.?date|dob|billing|card.?num|cardexpire|pan|ssn|token|secret|password|cookie|auth|signature|jwt)/i;
const NOISE_HOST_RE =
  /(?:^|\.)(?:dynatrace\.com|transcend\.io|transcend-cdn\.com|contentstack\.com|google-analytics\.com|googletagmanager\.com|doubleclick\.net|adobedtm\.com|bazaarvoice\.com|criteo\.com|facebook\.com|logrocket\.com)$/i;
const SAFE_SHORT_KEY_RE =
  /(?:type|status|state|code|kind|currency|country|method|brand|network|cardtype|paymenttype|last4|lastfour|lastdigits|mask|date|time|timestamp|year|month|day|count|total|subtotal|tax|fee|shipping|discount|saving|amount|price|cost|qty|quantity|unit|flag|taxable|operationname|documenttype|documentsubtype|isinstore|instore|channel|source|category|department|error|message|reason|title|description|name|label)/i;

const STORAGE_SCRIPT =
  "JSON.stringify({href: location.origin + location.pathname, " +
  "local: Object.fromEntries(Object.entries(localStorage)), " +
  "session: Object.fromEntries(Object.entries(sessionStorage))})";

let active = null;
let listenersInstalled = false;

function openCaptureDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(CAPTURE_DB_NAME, CAPTURE_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(CAPTURE_STORE)) {
        db.createObjectStore(CAPTURE_STORE, { keyPath: "id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function saveCaptureRecord(record) {
  const db = await openCaptureDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(CAPTURE_STORE, "readwrite");
    tx.objectStore(CAPTURE_STORE).put({ id: LATEST_KEY, ...record });
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
  });
}

export async function getSavedCapture() {
  const db = await openCaptureDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(CAPTURE_STORE, "readonly");
    const req = tx.objectStore(CAPTURE_STORE).get(LATEST_KEY);
    req.onsuccess = () => {
      db.close();
      resolve(req.result || null);
    };
    req.onerror = () => {
      db.close();
      reject(req.error);
    };
  });
}

export async function clearSavedCapture() {
  const db = await openCaptureDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(CAPTURE_STORE, "readwrite");
    tx.objectStore(CAPTURE_STORE).delete(LATEST_KEY);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
  });
  await publishStatus(null);
}

function safePostBody(url, body) {
  if (body === undefined || body === null) {
    return null;
  }
  if (SENSITIVE_URL_RE.test(url) || SENSITIVE_FIELD_RE.test(body)) {
    return { redacted: true, length: body.length };
  }
  return body;
}

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "tab";
  }
}

async function publishStatus(extraSummary = undefined) {
  let summary = extraSummary;
  if (summary === undefined) {
    const saved = await getSavedCapture();
    summary = saved
      ? {
          host: saved.host,
          startedAt: saved.startedAt,
          stoppedAt: saved.stoppedAt,
          requestCount: saved.requestCount,
          apiCount: saved.apiCount,
        }
      : null;
  }
  const status = active
    ? {
        recording: true,
        tabId: active.tabId,
        host: active.host,
        startedAt: active.startedAt,
        requestCount: active.requestCount,
        lastCapture: summary,
      }
    : {
        recording: false,
        tabId: null,
        host: null,
        startedAt: null,
        requestCount: 0,
        lastCapture: summary,
      };
  await chrome.storage.session.set({ [STATUS_SESSION_KEY]: status });
  return status;
}

export async function getCaptureStatus() {
  if (active) {
    const data = await chrome.storage.session.get(STATUS_SESSION_KEY);
    const saved = data[STATUS_SESSION_KEY]?.lastCapture || null;
    return {
      recording: true,
      tabId: active.tabId,
      host: active.host,
      startedAt: active.startedAt,
      requestCount: active.requestCount,
      lastCapture: saved,
    };
  }
  const saved = await getSavedCapture();
  return {
    recording: false,
    tabId: null,
    host: null,
    startedAt: null,
    requestCount: 0,
    lastCapture: saved
      ? {
          host: saved.host,
          startedAt: saved.startedAt,
          stoppedAt: saved.stoppedAt,
          requestCount: saved.requestCount,
          apiCount: saved.apiCount,
        }
      : null,
  };
}

export function isRecording() {
  return Boolean(active);
}

function sendCdp(tabId, method, params = {}) {
  return chrome.debugger.sendCommand({ tabId }, method, params);
}

function installDebuggerListeners(onBadgeChange) {
  if (listenersInstalled) {
    return;
  }
  listenersInstalled = true;

  chrome.debugger.onEvent.addListener((source, method, params) => {
    if (!active || source.tabId !== active.tabId) {
      return;
    }
    const now = Date.now() / 1000;
    if (method === "Network.requestWillBeSent") {
      const req = params.request || {};
      const url = req.url || "";
      if (url.startsWith("data:") || url.startsWith("chrome-extension:")) {
        return;
      }
      const kind = params.type || "Other";
      active.requests.set(params.requestId, { url, type: kind });
      if (!ASSET_RE.test(url)) {
        active.requestCount += 1;
        publishStatus(active.prevSummary);
      }
      active.events.push({
        t: now,
        kind: "request",
        rid: params.requestId,
        url,
        method: req.method || "GET",
        type: kind,
        headers: req.headers || {},
        post: safePostBody(url, req.postData ?? null),
        has_post: Boolean(req.hasPostData),
        initiator: params.initiator || null,
      });
    } else if (method === "Network.requestWillBeSentExtraInfo") {
      active.events.push({
        t: now,
        kind: "request_extra",
        rid: params.requestId,
        headers: params.headers || {},
      });
    } else if (method === "Network.responseReceived") {
      const resp = params.response || {};
      active.events.push({
        t: now,
        kind: "response",
        rid: params.requestId,
        url: resp.url || "",
        status: resp.status,
        mime: resp.mimeType || "",
        type: params.type || "Other",
        headers: resp.headers || {},
      });
    } else if (method === "Network.responseReceivedExtraInfo") {
      active.events.push({
        t: now,
        kind: "response_extra",
        rid: params.requestId,
        headers: params.headers || {},
      });
    } else if (method === "Network.loadingFinished") {
      const meta = active.requests.get(params.requestId);
      if (!meta || !CAPTURE_TYPES.has(meta.type) || ASSET_RE.test(meta.url)) {
        return;
      }
      const tabId = active.tabId;
      const rid = params.requestId;
      const captureRef = active;
      const bodyPromise = sendCdp(tabId, "Network.getResponseBody", { requestId: rid })
        .then((result) => {
          if (!result || result.base64Encoded || !result.body) {
            return;
          }
          if (result.body.length > MAX_BODY_BYTES) {
            return;
          }
          captureRef.bodyCount += 1;
          const file = `${captureRef.bodyCount}.txt`;
          captureRef.bodies[file] = result.body;
          captureRef.events.push({
            t: Date.now() / 1000,
            kind: "body",
            rid,
            file,
            length: result.body.length,
          });
        })
        .catch(() => {
          // Response body unavailable (redirect, preflight, or evicted).
        });
      captureRef.pendingBodies.push(bodyPromise);
    }
  });

  chrome.debugger.onDetach.addListener(async (source) => {
    if (!active || source.tabId !== active.tabId) {
      return;
    }
    await finalizeCapture({ detach: false });
    if (onBadgeChange) {
      await onBadgeChange();
    }
  });
}

export async function startCapture(tabId, tabUrl, { onBadgeChange } = {}) {
  if (active) {
    return { ok: false, error: "A capture is already running." };
  }
  installDebuggerListeners(onBadgeChange);
  try {
    await chrome.debugger.attach({ tabId }, "1.3");
    await sendCdp(tabId, "Network.enable", {
      maxPostDataSize: 262144,
      maxTotalBufferSize: 100_000_000,
      maxResourceBufferSize: 25_000_000,
    });
  } catch (err) {
    return { ok: false, error: err?.message || "Could not attach recorder to this tab." };
  }

  const prev = await getSavedCapture();
  const prevSummary = prev
    ? {
        host: prev.host,
        startedAt: prev.startedAt,
        stoppedAt: prev.stoppedAt,
        requestCount: prev.requestCount,
        apiCount: prev.apiCount,
      }
    : null;

  active = {
    tabId,
    url: tabUrl || "",
    host: hostOf(tabUrl),
    startedAt: new Date().toISOString(),
    requestCount: 0,
    bodyCount: 0,
    events: [
      {
        t: Date.now() / 1000,
        kind: "target",
        type: "page",
        url: (tabUrl || "").split("?")[0],
      },
    ],
    requests: new Map(),
    bodies: {},
    pendingBodies: [],
    prevSummary,
  };

  await publishStatus(prevSummary);
  if (onBadgeChange) {
    await onBadgeChange();
  }
  return { ok: true, status: await getCaptureStatus() };
}

async function finalizeCapture({ detach = true } = {}) {
  if (!active) {
    return { ok: false, error: "No active capture." };
  }
  const session = active;
  active = null;

  let storageSnap = null;
  let cookies = [];
  try {
    const tab = await chrome.tabs.get(session.tabId).catch(() => null);
    const currentUrl = tab?.url || session.url;
    if (detach) {
      const evalRes = await sendCdp(session.tabId, "Runtime.evaluate", {
        expression: STORAGE_SCRIPT,
        returnByValue: true,
      }).catch(() => null);
      if (evalRes?.result?.value) {
        storageSnap = JSON.parse(evalRes.result.value);
      }
    }
    if (currentUrl && currentUrl.startsWith("http")) {
      const allCookies = await chrome.cookies.getAll({ url: currentUrl }).catch(() => []);
      cookies = allCookies.map((c) => ({
        name: c.name,
        domain: c.domain,
        path: c.path,
        value: c.value,
      }));
    }
  } catch {
    // Snapshot is best-effort.
  }

  await Promise.allSettled(session.pendingBodies);

  if (detach) {
    await chrome.debugger.detach({ tabId: session.tabId }).catch(() => {});
  }

  const apiCount = countApiRequests(session.events);
  const fullRecord = {
    format: "omsync-capture-v1",
    host: session.host,
    url: (session.url || "").split("?")[0],
    startedAt: session.startedAt,
    stoppedAt: new Date().toISOString(),
    requestCount: session.requestCount,
    apiCount,
    events: session.events,
    bodies: session.bodies,
    snaps: {
      cookies,
      storage: storageSnap ? [storageSnap] : [],
    },
  };

  await saveCaptureRecord(fullRecord);
  const status = await publishStatus({
    host: fullRecord.host,
    startedAt: fullRecord.startedAt,
    stoppedAt: fullRecord.stoppedAt,
    requestCount: fullRecord.requestCount,
    apiCount: fullRecord.apiCount,
  });
  return { ok: true, status };
}

export async function stopCapture({ onBadgeChange } = {}) {
  const res = await finalizeCapture({ detach: true });
  if (onBadgeChange) {
    await onBadgeChange();
  }
  return res;
}

function countApiRequests(events) {
  let count = 0;
  for (const ev of events) {
    if (
      ev.kind === "request" &&
      (ev.type === "Fetch" || ev.type === "XHR") &&
      !ASSET_RE.test(ev.url || "")
    ) {
      count += 1;
    }
  }
  return count;
}

// --- Secret-safe redacted trace builder (safe to share for adapter analysis) ---

function valueShape(raw) {
  const val = String(raw || "");
  if (/^\d{1,2}\/\d{1,2}\/\d{4}$|^\d{4}-\d{2}-\d{2}|^\d{8}$/.test(val)) {
    return "date";
  }
  if (/^\d+$/.test(val)) {
    return `digits(${val.length})`;
  }
  if (/^[A-Za-z0-9_.-]+$/.test(val) && val.length <= 24) {
    return `word:${val}`;
  }
  return `opaque(${val.length})`;
}

function findValueSources(value, snaps) {
  const clean = String(value || "").replace(/^Bearer\s+/i, "");
  if (clean.length < 8) {
    return [];
  }
  const hits = [];
  for (const page of snaps?.storage || []) {
    for (const area of ["local", "session"]) {
      for (const [k, v] of Object.entries(page?.[area] || {})) {
        if (String(v || "").includes(clean)) {
          hits.push(`${area}Storage.${k}`);
        }
      }
    }
  }
  for (const c of snaps?.cookies || []) {
    if (String(c.value || "").includes(clean)) {
      hits.push(`cookie.${c.name}`);
    }
  }
  return hits.slice(0, 3);
}

function redactScalar(key, val) {
  if (val === null || val === undefined || typeof val === "boolean") {
    return val;
  }
  if (typeof val === "number") {
    return PII_KEY_RE.test(key || "") ? `<number>` : val;
  }
  const text = String(val);
  const k = String(key || "");
  if (PII_KEY_RE.test(k)) {
    if (/last4|lastfour|lastdigits|mask/i.test(k) && text.length <= 8) {
      return text;
    }
    return `<redacted:${text.length}>`;
  }
  if (/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.test(text)) {
    return "<email>";
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(text) || /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(text)) {
    return text.slice(0, 19);
  }
  if (/^[$+-]?\d[\d,.]*$/.test(text) && text.length <= 16) {
    return text;
  }
  if (SAFE_SHORT_KEY_RE.test(k) && text.length <= 60) {
    return text;
  }
  if (text.length <= 24 && /^[A-Za-z0-9_.\-/ ]+$/.test(text)) {
    return text;
  }
  return `<string:${text.length}>`;
}

function summarizeJson(node, key = "", depth = 0) {
  if (depth > 8) {
    return "<max-depth>";
  }
  if (node === null || node === undefined || typeof node !== "object") {
    return redactScalar(key, node);
  }
  if (Array.isArray(node)) {
    if (node.length === 0) {
      return [];
    }
    const sample = node.slice(0, 2).map((item) => summarizeJson(item, key, depth + 1));
    if (node.length > 2) {
      sample.push(`<+${node.length - 2} more>`);
    }
    return sample;
  }
  const out = {};
  const entries = Object.entries(node);
  for (const [k, v] of entries.slice(0, 60)) {
    out[k] = summarizeJson(v, k, depth + 1);
  }
  if (entries.length > 60) {
    out.__truncated_keys = entries.length - 60;
  }
  return out;
}

function parseRedactedPost(post) {
  if (!post) {
    return null;
  }
  if (typeof post === "object" && post.redacted) {
    return post;
  }
  const text = String(post);
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const out = {};
      if (typeof parsed.operationName === "string") {
        out.operationName = parsed.operationName;
      }
      if (typeof parsed.query === "string") {
        out.query = parsed.query.replace(/\s+/g, " ").trim().slice(0, 6000);
      }
      if (parsed.variables !== undefined) {
        out.variables = summarizeJson(parsed.variables, "variables", 0);
      }
      for (const [k, v] of Object.entries(parsed)) {
        if (k === "operationName" || k === "query" || k === "variables") {
          continue;
        }
        out[k] = summarizeJson(v, k, 0);
      }
      return out;
    }
    return summarizeJson(parsed, "", 0);
  } catch {
    const params = Object.fromEntries(new URLSearchParams(text).entries());
    if (Object.keys(params).length > 0) {
      return summarizeJson(params, "", 0);
    }
    return `<body:${text.length}>`;
  }
}

export function buildRedactedTrace(capture) {
  const reqMap = new Map();
  const reqExtra = new Map();
  const respMap = new Map();
  const respExtra = new Map();
  const bodyByRid = new Map();

  for (const ev of capture.events || []) {
    if (ev.kind === "request") {
      reqMap.set(ev.rid, ev);
    } else if (ev.kind === "request_extra") {
      reqExtra.set(ev.rid, { ...(reqExtra.get(ev.rid) || {}), ...(ev.headers || {}) });
    } else if (ev.kind === "response") {
      respMap.set(ev.rid, ev);
    } else if (ev.kind === "response_extra") {
      respExtra.set(ev.rid, { ...(respExtra.get(ev.rid) || {}), ...(ev.headers || {}) });
    } else if (ev.kind === "body") {
      bodyByRid.set(ev.rid, ev.file);
    }
  }

  const startT = capture.events?.[0]?.t || 0;
  const requests = [];

  for (const [rid, req] of reqMap.entries()) {
    if (!CAPTURE_TYPES.has(req.type) || ASSET_RE.test(req.url || "")) {
      continue;
    }
    if (req.type === "Other") {
      continue;
    }
    let parsedUrl;
    try {
      parsedUrl = new URL(req.url);
    } catch {
      continue;
    }
    if (NOISE_HOST_RE.test(parsedUrl.hostname)) {
      continue;
    }

    const mergedReqHeaders = { ...(req.headers || {}), ...(reqExtra.get(rid) || {}) };
    const customHeaders = {};
    for (const [name, value] of Object.entries(mergedReqHeaders)) {
      if (STANDARD_HEADER_RE.test(name)) {
        continue;
      }
      const keyLower = name.toLowerCase();
      if (SENSITIVE_HEADER_RE.test(name)) {
        const sources = findValueSources(value, capture.snaps);
        customHeaders[name] = {
          shape: valueShape(String(value).replace(/^Bearer\s+/i, "")),
          ...(sources.length ? { from: sources } : {}),
        };
      } else if (keyLower.startsWith("x-") || keyLower.includes("costco") || keyLower.includes("client") || keyLower.includes("wm_") || keyLower.includes("apollo")) {
        const sources = findValueSources(value, capture.snaps);
        const text = String(value || "");
        customHeaders[name] =
          text.length <= 48 && !sources.length
            ? text
            : { shape: valueShape(text), ...(sources.length ? { from: sources } : {}) };
      }
    }

    const queryParams = {};
    for (const [k, v] of parsedUrl.searchParams.entries()) {
      if (k === "variables") {
        try {
          queryParams[k] = summarizeJson(JSON.parse(v), k, 0);
          continue;
        } catch {
          // Fall through to scalar redaction.
        }
      }
      queryParams[k] = redactScalar(k, v);
    }

    const resp = respMap.get(rid);
    const mergedRespHeaders = { ...(resp?.headers || {}), ...(respExtra.get(rid) || {}) };
    const notableRespHeaders = {};
    for (const [name, value] of Object.entries(mergedRespHeaders)) {
      if (/^(?:retry-after|x-px|x-ratelimit|ratelimit|cf-ray|x-amzn|content-type)/i.test(name)) {
        notableRespHeaders[name] = String(value).slice(0, 120);
      }
    }

    const bodyFile = bodyByRid.get(rid);
    const rawBody = bodyFile ? capture.bodies?.[bodyFile] : null;
    let responseSummary = null;
    if (rawBody) {
      try {
        responseSummary = summarizeJson(JSON.parse(rawBody), "", 0);
      } catch {
        const titleMatch = rawBody.match(/<title[^>]*>([^<]{1,120})<\/title>/i);
        responseSummary = {
          non_json_length: rawBody.length,
          ...(titleMatch ? { html_title: titleMatch[1].trim() } : {}),
          ...(resp && resp.status >= 400 ? { snippet: rawBody.replace(/\s+/g, " ").trim().slice(0, 240) } : {}),
        };
      }
    }

    requests.push({
      t_sec: Math.round((req.t - startT) * 10) / 10,
      method: req.method,
      type: req.type,
      host: parsedUrl.host,
      path: parsedUrl.pathname,
      ...(Object.keys(queryParams).length ? { query: queryParams } : {}),
      ...(Object.keys(customHeaders).length ? { headers: customHeaders } : {}),
      ...(req.post ? { post: parseRedactedPost(req.post) } : {}),
      status: resp?.status ?? null,
      mime: resp?.mime || null,
      ...(Object.keys(notableRespHeaders).length ? { response_headers: notableRespHeaders } : {}),
      ...(responseSummary !== null ? { response_summary: responseSummary } : {}),
    });
  }

  const storageKeys = (capture.snaps?.storage || []).map((page) => ({
    href: page.href,
    local: Object.fromEntries(
      Object.entries(page.local || {}).map(([k, v]) => [k, String(v || "").length]),
    ),
    session: Object.fromEntries(
      Object.entries(page.session || {}).map(([k, v]) => [k, String(v || "").length]),
    ),
  }));

  const cookieNames = [...new Set((capture.snaps?.cookies || []).map((c) => `${c.name} @${c.domain}`))].sort();

  return {
    format: "omsync-redacted-trace-v1",
    host: capture.host,
    url: capture.url,
    startedAt: capture.startedAt,
    stoppedAt: capture.stoppedAt,
    total_captured_requests: capture.requestCount,
    api_requests: requests.length,
    storage_keys: storageKeys,
    cookie_names: cookieNames,
    requests,
  };
}
