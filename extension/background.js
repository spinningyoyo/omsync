// omsync Chrome extension service worker (MV3).
// Owns config sync, live sync job state (survives popup close), IndexedDB offline queue,
// and automatic queue flush whenever the local omsync web app opens.

import { getAdapterByKey, matchAdapterForUrl } from "./adapters/index.js";
import {
  checkHealth,
  EXTENSION_PROTOCOL_VERSION,
  fetchConfig,
  uploadBankBatch,
  uploadReceiptBatch,
} from "./api.js";
import {
  buildRedactedTrace,
  clearSavedCapture,
  getCaptureStatus,
  getSavedCapture,
  isRecording,
  startCapture,
  stopCapture,
} from "./capture.js";
import { detectTabIdentity } from "./identity.js";
import {
  countPendingBatches,
  enqueueBatch,
  listPendingBatches,
  removePendingBatch,
} from "./queue.js";
import {
  appendActivity,
  clearActivity,
  clearConnection,
  getActiveJobs,
  getActivity,
  getCachedConfig,
  getConnection,
  getSelectedProviders,
  getTheme,
  isSameLocalApp,
  saveCachedConfig,
  saveConnection,
  saveTheme,
  setActiveJob,
  setSelectedProvider,
} from "./storage.js";

const FLUSH_ALARM = "omsync-flush-queue";
let lastReachable = false;

async function updateBadge() {
  if (isRecording()) {
    await chrome.action.setBadgeText({ text: "REC" });
    await chrome.action.setBadgeBackgroundColor({ color: "#EC2222" });
    return;
  }
  const jobs = await getActiveJobs();
  const runningCount = Object.keys(jobs).length;
  if (runningCount > 0) {
    await chrome.action.setBadgeText({ text: "…" });
    await chrome.action.setBadgeBackgroundColor({ color: "#444CE7" });
    return;
  }
  const count = await countPendingBatches();
  await chrome.action.setBadgeText({ text: count > 0 ? String(count) : "" });
  if (count > 0) {
    await chrome.action.setBadgeBackgroundColor({ color: "#DC6803" });
  }
}

async function scheduleFlushAlarmIfNeeded() {
  const count = await countPendingBatches();
  if (count > 0) {
    chrome.alarms.create(FLUSH_ALARM, { periodInMinutes: 2 });
  } else {
    chrome.alarms.clear(FLUSH_ALARM);
  }
}

async function refreshConfigIfReachable() {
  const { omsyncUrl, token } = await getConnection();
  if (!token) {
    return { reachable: false, paired: false, config: await getCachedConfig() };
  }
  const resp = await fetchConfig(omsyncUrl, token);
  if (resp.ok && resp.data) {
    lastReachable = true;
    await saveCachedConfig(resp.data);
    return { reachable: true, paired: true, config: resp.data };
  }
  if (resp.status === 401) {
    lastReachable = true;
    return {
      reachable: true,
      paired: false,
      authError: "Pairing code was rejected. Generate a new code in omsync Data sync.",
      config: await getCachedConfig(),
    };
  }
  lastReachable = false;
  return { reachable: false, paired: true, config: await getCachedConfig() };
}

function parseSemver(raw) {
  const m = String(raw || "")
    .trim()
    .match(/^v?(\d+)\.(\d+)\.(\d+)/);
  if (!m) {
    return null;
  }
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareSemver(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) {
      return a[i] < b[i] ? -1 : 1;
    }
  }
  return 0;
}

function evaluateVersionStatus(config, extVersion) {
  if (!config?.version) {
    return { status: "ok", extVersion, serverVersion: "", message: "", action: "none" };
  }
  const serverVersion = String(config.version);
  const serverProto = config.protocol_version;
  if (typeof serverProto === "number" && serverProto !== EXTENSION_PROTOCOL_VERSION) {
    return {
      status: "incompatible",
      extVersion,
      serverVersion,
      message: `Extension (v${extVersion}) does not match omsync (v${serverVersion}).`,
      action: serverProto > EXTENSION_PROTOCOL_VERSION ? "reload" : "update_app",
    };
  }
  const extParts = parseSemver(extVersion);
  const srvParts = parseSemver(serverVersion);
  const minParts = parseSemver(config.min_extension_version);
  if (!extParts || !srvParts) {
    return { status: "ok", extVersion, serverVersion, message: "", action: "none" };
  }
  if (minParts && compareSemver(extParts, minParts) < 0) {
    return {
      status: "incompatible",
      extVersion,
      serverVersion,
      message: `Extension v${extVersion} is too old for omsync v${serverVersion}. Reload to update.`,
      action: "reload",
    };
  }
  const cmp = compareSemver(extParts, srvParts);
  if (cmp < 0) {
    return {
      status: "stale",
      extVersion,
      serverVersion,
      message: `Extension v${extVersion} is behind omsync v${serverVersion}.`,
      action: "reload",
    };
  }
  if (cmp > 0) {
    return {
      status: "stale",
      extVersion,
      serverVersion,
      message: `omsync v${serverVersion} is behind extension v${extVersion}.`,
      action: "update_app",
    };
  }
  return { status: "ok", extVersion, serverVersion, message: "", action: "none" };
}

function providerMetaFromConfig(config, providerKey) {
  const provider = config?.providers?.find((p) => p.provider_key === providerKey);
  return {
    provider_name: provider?.name || providerKey,
    institution_key: provider?.institution_key || provider?.connector_key || "",
    kind: provider?.kind || "bank",
  };
}

async function flushPendingQueue() {
  const { omsyncUrl, token } = await getConnection();
  const pending = await listPendingBatches();
  if (!token || pending.length === 0) {
    await updateBadge();
    await scheduleFlushAlarmIfNeeded();
    return { flushed: 0, remaining: pending.length, results: [] };
  }

  const cachedConfig = await getCachedConfig();
  let flushed = 0;
  const results = [];
  for (const batch of pending) {
    const uploader = batch.kind === "receipt" ? uploadReceiptBatch : uploadBankBatch;
    const resp = await uploader(omsyncUrl, token, batch);
    if (resp.ok) {
      await removePendingBatch(batch.batch_id);
      flushed += 1;
      results.push({ batch_id: batch.batch_id, ok: true, data: resp.data });
      const meta = providerMetaFromConfig(cachedConfig, batch.provider_key);
      await appendActivity({
        provider_key: batch.provider_key,
        provider_name: batch.provider_name || meta.provider_name,
        institution_key: batch.institution_key || meta.institution_key,
        kind: batch.kind || meta.kind,
        state: "synced",
        items_fetched: resp.data?.items_fetched ?? batch.items.length,
        created: resp.data?.created ?? 0,
        joined: resp.data?.joined ?? 0,
        review: resp.data?.review ?? 0,
        unlinked: resp.data?.unlinked || [],
        skipped: batch.skipped || [],
        message: resp.data?.message || null,
      });
    } else if (resp.unreachable) {
      results.push({ batch_id: batch.batch_id, ok: false, unreachable: true, detail: resp.detail });
      break;
    } else {
      const isIdentityReject =
        resp.status === 409 && !String(resp.detail || "").toLowerCase().includes("currently running");
      if (isIdentityReject) {
        await removePendingBatch(batch.batch_id);
      }
      results.push({
        batch_id: batch.batch_id,
        ok: false,
        status: resp.status,
        rejected: isIdentityReject,
        incompatible: resp.status === 426,
        detail: resp.detail,
      });
      if (resp.status === 401 || resp.status === 409 || resp.status === 426) {
        break;
      }
    }
  }

  if (flushed > 0) {
    await refreshConfigIfReachable();
  }
  const remaining = await countPendingBatches();
  await updateBadge();
  await scheduleFlushAlarmIfNeeded();
  return { flushed, remaining, results };
}

async function runSyncForTab({ tabId, providerKey, period }) {
  const existingJobs = await getActiveJobs();
  if (existingJobs[providerKey]) {
    return { ok: false, error: "A sync is already running for this provider." };
  }

  const status = await refreshConfigIfReachable();
  const config = status.config;
  const provider = config?.providers?.find((p) => p.provider_key === providerKey);
  if (!provider) {
    return {
      ok: false,
      error: "No cached configuration for this provider yet. Open omsync to refresh your setup.",
    };
  }

  const adapter = getAdapterByKey(provider.connector_key);
  if (!adapter) {
    return { ok: false, error: `Unsupported connector: ${provider.connector_key}` };
  }

  const detected = await detectTabIdentity(tabId, adapter.key);
  if (detected?.fingerprint) {
    const siblingOwner = (config?.providers || []).find(
      (p) =>
        p.connector_key === provider.connector_key &&
        p.provider_key !== provider.provider_key &&
        p.remote_identity === detected.fingerprint,
    );
    if (siblingOwner) {
      return {
        ok: false,
        error: `This tab is signed in to ${siblingOwner.name}, not ${provider.name}. Switch accounts in Chrome or sync ${siblingOwner.name} instead.`,
      };
    }
    if (provider.remote_identity && provider.remote_identity !== detected.fingerprint) {
      const hint = provider.remote_identity_label ? ` (${provider.remote_identity_label})` : "";
      return {
        ok: false,
        error: `This tab is signed in to a different account than ${provider.name}${hint}. Switch accounts in Chrome first.`,
      };
    }
  }

  await setSelectedProvider(adapter.key, provider.provider_key);

  const noun = provider.kind === "receipt" ? "receipts" : "statements";
  const jobBase = {
    provider_key: provider.provider_key,
    provider_name: provider.name,
    institution_key: provider.institution_key || provider.connector_key,
    kind: provider.kind,
    site_name: adapter.displayName,
    started_at: new Date().toISOString(),
  };

  await setActiveJob(provider.provider_key, {
    ...jobBase,
    stage: "fetching",
    detail: `Reading ${noun} from ${adapter.displayName}…`,
  });
  await updateBadge();

  try {
    const fetchResult = await adapter.fetchStatements(tabId, provider, period);
    if (!fetchResult.ok) {
      const errMsg = fetchResult.error || `Could not read ${noun} from ${adapter.displayName}.`;
      await appendActivity({
        provider_key: provider.provider_key,
        provider_name: provider.name,
        institution_key: jobBase.institution_key,
        kind: provider.kind,
        state: "failed",
        items_fetched: 0,
        error: errMsg,
      });
      return { ok: false, error: errMsg, needsSignIn: Boolean(fetchResult.needsSignIn) };
    }

    const items = fetchResult.items || [];
    const skipped = fetchResult.skipped || [];
    if (provider.kind !== "receipt" && items.length === 0 && skipped.length === 0) {
      const errMsg = "No statements were returned for this date range.";
      await appendActivity({
        provider_key: provider.provider_key,
        provider_name: provider.name,
        institution_key: jobBase.institution_key,
        kind: provider.kind,
        state: "failed",
        items_fetched: 0,
        error: errMsg,
      });
      return { ok: false, error: errMsg };
    }

    const unit = provider.kind === "receipt" ? "receipt" : "file";
    const countLabel = `${items.length} ${items.length === 1 ? unit : `${unit}s`}`;
    await setActiveJob(provider.provider_key, {
      ...jobBase,
      stage: "uploading",
      items_fetched: items.length,
      detail:
        items.length > 0
          ? `Downloaded ${countLabel} — importing into omsync…`
          : "Checking with omsync…",
    });

    const batch = {
      batch_id: crypto.randomUUID(),
      provider_key: provider.provider_key,
      provider_name: provider.name,
      institution_key: jobBase.institution_key,
      kind: provider.kind,
      period,
      items,
      skipped,
      remote_identity: detected?.fingerprint || null,
      remote_identity_label: detected?.label || null,
      created_at: new Date().toISOString(),
    };

    await enqueueBatch(batch);
    const flushOutcome = await flushPendingQueue();
    const batchResult = flushOutcome.results.find((r) => r.batch_id === batch.batch_id);
    if (batchResult?.ok) {
      return {
        ok: true,
        queued: false,
        items_fetched: batch.items.length,
        imported: batchResult.data,
        skipped: batch.skipped,
      };
    }
    if (batchResult?.rejected) {
      const errMsg = batchResult.detail || "Account mismatch — sync aborted.";
      await appendActivity({
        provider_key: provider.provider_key,
        provider_name: provider.name,
        institution_key: jobBase.institution_key,
        kind: provider.kind,
        state: "failed",
        items_fetched: 0,
        error: errMsg,
      });
      return { ok: false, error: errMsg };
    }

    const queueDetail = batchResult?.detail || "omsync is closed; queued locally until it opens.";
    await appendActivity({
      provider_key: provider.provider_key,
      provider_name: provider.name,
      institution_key: jobBase.institution_key,
      kind: provider.kind,
      state: "queued",
      items_fetched: batch.items.length,
      skipped: batch.skipped,
      message: queueDetail,
    });
    return {
      ok: true,
      queued: true,
      items_fetched: batch.items.length,
      skipped: batch.skipped,
      detail: queueDetail,
    };
  } catch (err) {
    const errMsg = err?.message || "Sync failed unexpectedly.";
    await appendActivity({
      provider_key: provider.provider_key,
      provider_name: provider.name,
      institution_key: jobBase.institution_key,
      kind: provider.kind,
      state: "failed",
      items_fetched: 0,
      error: errMsg,
    });
    return { ok: false, error: errMsg };
  } finally {
    await setActiveJob(provider.provider_key, null);
    await updateBadge();
  }
}

async function openOrFocusUrl(url, { reuseOrigin = false } = {}) {
  if (!url) {
    return;
  }
  if (reuseOrigin) {
    const tabs = await chrome.tabs.query({});
    const existing = tabs.find((t) => t.url && isSameLocalApp(t.url, url));
    if (existing?.id) {
      await chrome.tabs.update(existing.id, { active: true });
      if (existing.windowId) {
        await chrome.windows.update(existing.windowId, { focused: true });
      }
      return;
    }
  }
  await chrome.tabs.create({ url });
}

async function getPopupState({ refresh = true } = {}) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const connection = await getConnection();
  let status;
  if (refresh) {
    status = await refreshConfigIfReachable();
    if (status.reachable && status.paired) {
      await flushPendingQueue();
    }
  } else {
    status = {
      reachable: lastReachable && Boolean(connection.token),
      paired: Boolean(connection.token),
      config: await getCachedConfig(),
    };
  }
  const pendingBatches = await listPendingBatches();
  const activeJobs = await getActiveJobs();
  const activity = await getActivity();
  const selectedProviders = await getSelectedProviders();
  const theme = await getTheme();
  const capture = await getCaptureStatus();

  const adapter = matchAdapterForUrl(tab?.url || "");
  const allProviders = status.config?.providers || [];
  const matchingProviders = allProviders.filter((p) => {
    if (!adapter) {
      return false;
    }
    return Array.isArray(adapter.connectorKeys)
      ? adapter.connectorKeys.includes(p.connector_key)
      : p.connector_key === adapter.key;
  });

  const detectedIdentity =
    adapter && tab?.id ? await detectTabIdentity(tab.id, adapter.key) : null;
  const activeHandoff = status.config?.active_handoff || null;

  const identityMatched = detectedIdentity?.fingerprint
    ? matchingProviders.find((p) => p.remote_identity === detectedIdentity.fingerprint) || null
    : null;
  const handoffMatched =
    activeHandoff?.provider_key
      ? matchingProviders.find((p) => p.provider_key === activeHandoff.provider_key) || null
      : null;

  const savedKey = adapter ? selectedProviders[adapter.key] : null;
  const selectedProviderKey =
    identityMatched?.provider_key ||
    handoffMatched?.provider_key ||
    matchingProviders.find((p) => p.provider_key === savedKey)?.provider_key ||
    matchingProviders[0]?.provider_key ||
    null;

  return {
    tab: tab ? { id: tab.id, url: tab.url || "" } : null,
    connection,
    reachable: status.reachable,
    paired: status.paired,
    authError: status.authError || "",
    config: status.config,
    adapter: adapter ? { key: adapter.key, displayName: adapter.displayName } : null,
    matchingProviders,
    selectedProviderKey,
    detectedIdentity,
    identityMatchedKey: identityMatched?.provider_key || null,
    activeHandoff,
    pendingBatches: pendingBatches.map((b) => ({
      batch_id: b.batch_id,
      provider_key: b.provider_key,
      provider_name: b.provider_name || providerMetaFromConfig(status.config, b.provider_key).provider_name,
      institution_key:
        b.institution_key || providerMetaFromConfig(status.config, b.provider_key).institution_key,
      kind: b.kind,
      item_count: (b.items || []).length,
      created_at: b.created_at,
    })),
    pendingCount: pendingBatches.length,
    activeJobs,
    activity,
    theme,
    capture,
    version: chrome.runtime.getManifest().version,
    versionStatus: evaluateVersionStatus(status.config, chrome.runtime.getManifest().version),
  };
}

chrome.runtime.onInstalled.addListener(() => {
  updateBadge();
  scheduleFlushAlarmIfNeeded();
});

chrome.runtime.onStartup.addListener(() => {
  updateBadge();
  scheduleFlushAlarmIfNeeded();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === FLUSH_ALARM) {
    flushPendingQueue();
  }
});

// Auto-flush pending batches whenever the user opens or reloads their local omsync tab.
chrome.tabs.onUpdated.addListener(async (_tabId, changeInfo, tab) => {
  if (changeInfo.status !== "complete" || !tab?.url) {
    return;
  }
  const { omsyncUrl, token } = await getConnection();
  if (!token) {
    return;
  }
  if (isSameLocalApp(tab.url, omsyncUrl)) {
    await refreshConfigIfReachable();
    await flushPendingQueue();
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    if (message?.type === "GET_STATE") {
      sendResponse(await getPopupState({ refresh: message.refresh !== false }));
      return;
    }
    if (message?.type === "SAVE_CONNECTION") {
      await saveConnection(message.payload);
      const { omsyncUrl, token } = await getConnection();
      const health = token
        ? await checkHealth(omsyncUrl, token)
        : { ok: false, detail: "Paste your pairing code from omsync." };
      if (health.ok) {
        await refreshConfigIfReachable();
        await flushPendingQueue();
      }
      sendResponse({ ok: health.ok, detail: health.detail, state: await getPopupState() });
      return;
    }
    if (message?.type === "DISCONNECT") {
      await clearConnection();
      await updateBadge();
      sendResponse({ ok: true, state: await getPopupState({ refresh: false }) });
      return;
    }
    if (message?.type === "SELECT_PROVIDER") {
      await setSelectedProvider(message.payload?.adapterKey, message.payload?.providerKey);
      sendResponse({ ok: true });
      return;
    }
    if (message?.type === "SET_THEME") {
      const theme = await saveTheme(message.payload?.theme);
      sendResponse({ ok: true, theme });
      return;
    }
    if (message?.type === "CLEAR_ACTIVITY") {
      await clearActivity();
      sendResponse({ ok: true });
      return;
    }
    if (message?.type === "OPEN_URL") {
      await openOrFocusUrl(message.payload?.url, { reuseOrigin: Boolean(message.payload?.reuseOrigin) });
      sendResponse({ ok: true });
      return;
    }
    if (message?.type === "RUN_SYNC") {
      sendResponse(await runSyncForTab(message.payload));
      return;
    }
    if (message?.type === "FLUSH_QUEUE") {
      const outcome = await flushPendingQueue();
      sendResponse({ ...outcome, state: await getPopupState({ refresh: false }) });
      return;
    }
    if (message?.type === "CAPTURE_START") {
      const res = await startCapture(message.payload?.tabId, message.payload?.url, {
        onBadgeChange: updateBadge,
      });
      sendResponse({ ...res, state: await getPopupState({ refresh: false }) });
      return;
    }
    if (message?.type === "CAPTURE_STOP") {
      const res = await stopCapture({ onBadgeChange: updateBadge });
      sendResponse({ ...res, state: await getPopupState({ refresh: false }) });
      return;
    }
    if (message?.type === "CAPTURE_CLEAR") {
      await clearSavedCapture();
      sendResponse({ ok: true, state: await getPopupState({ refresh: false }) });
      return;
    }
    if (message?.type === "CAPTURE_EXPORT") {
      const saved = await getSavedCapture();
      if (!saved) {
        sendResponse({ ok: false, error: "No saved capture found." });
        return;
      }
      const mode = message.payload?.mode === "full" ? "full" : "redacted";
      const data = mode === "full" ? saved : buildRedactedTrace(saved);
      const stamp = (saved.stoppedAt || new Date().toISOString())
        .replace(/[-:]/g, "")
        .replace("T", "-")
        .slice(0, 13);
      const hostSlug = (saved.host || "tab").replace(/[^a-z0-9.-]/gi, "_");
      const prefix = mode === "full" ? "omsync-capture" : "omsync-trace";
      sendResponse({
        ok: true,
        filename: `${prefix}-${hostSlug}-${stamp}.json`,
        json: JSON.stringify(data, null, 2),
      });
      return;
    }
    sendResponse({ ok: false, error: "Unknown message type." });
  })();
  return true;
});
