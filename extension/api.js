// HTTP client for the local omsync extension API (/api/extension/v1/*).

const REQUEST_TIMEOUT_MS = 15000;
export const EXTENSION_PROTOCOL_VERSION = 1;

function extensionHeaders() {
  const version =
    typeof chrome !== "undefined" && chrome.runtime?.getManifest
      ? chrome.runtime.getManifest().version || ""
      : "";
  return {
    ...(version ? { "X-Omsync-Extension-Version": version } : {}),
    "X-Omsync-Protocol": String(EXTENSION_PROTOCOL_VERSION),
  };
}

async function apiFetch(omsyncUrl, token, path, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const headers = {
      Authorization: `Bearer ${token}`,
      ...extensionHeaders(),
      ...(options.headers || {}),
    };
    const response = await fetch(`${omsyncUrl}${path}`, {
      ...options,
      headers,
      signal: controller.signal,
    });
    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return {
      ok: response.ok,
      status: response.status,
      data: json,
      detail: json?.detail || text || `HTTP ${response.status}`,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      unreachable: true,
      data: null,
      detail: err?.name === "AbortError" ? "omsync request timed out" : "omsync is not reachable",
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function checkHealth(omsyncUrl, token) {
  return apiFetch(omsyncUrl, token, "/api/extension/v1/health", { method: "GET" });
}

export async function fetchConfig(omsyncUrl, token) {
  return apiFetch(omsyncUrl, token, "/api/extension/v1/config", { method: "GET" });
}

export async function uploadBankBatch(omsyncUrl, token, batch) {
  const encodedKey = encodeURIComponent(batch.provider_key);
  return apiFetch(omsyncUrl, token, `/api/extension/v1/ingest/bank/${encodedKey}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      batch_id: batch.batch_id,
      period: batch.period,
      items: batch.items,
      skipped: batch.skipped || [],
      ...(batch.remote_identity ? { remote_identity: batch.remote_identity } : {}),
      ...(batch.remote_identity_label
        ? { remote_identity_label: batch.remote_identity_label }
        : {}),
    }),
  });
}

export async function uploadReceiptBatch(omsyncUrl, token, batch) {
  const encodedKey = encodeURIComponent(batch.provider_key);
  return apiFetch(omsyncUrl, token, `/api/extension/v1/ingest/receipts/${encodedKey}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      batch_id: batch.batch_id,
      period: batch.period,
      items: batch.items,
      skipped: batch.skipped || [],
      ...(batch.remote_identity ? { remote_identity: batch.remote_identity } : {}),
      ...(batch.remote_identity_label
        ? { remote_identity_label: batch.remote_identity_label }
        : {}),
    }),
  });
}
