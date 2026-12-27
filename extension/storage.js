// Persistent extension settings, cached omsync config, selection memory,
// activity timeline, and session-scoped active sync jobs.

const DEFAULT_SCHEME = "http";
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 8765;
export const DEFAULT_OMSYNC_URL = `${DEFAULT_SCHEME}://${DEFAULT_HOST}:${DEFAULT_PORT}`;

const ACTIVITY_LIMIT = 30;

export const STORAGE_KEYS = {
  omsyncUrl: "omsync_url",
  token: "omsync_token",
  cachedConfig: "omsync_cached_config",
  selectedProviders: "omsync_selected_providers",
  activity: "omsync_activity",
  theme: "omsync_theme",
  activeJobs: "omsync_active_jobs",
};

export function normalizeUrl(raw) {
  const trimmed = (raw || "").trim().replace(/\/+$/, "");
  return trimmed || DEFAULT_OMSYNC_URL;
}

export function isSameLocalApp(urlA, urlB) {
  try {
    const a = new URL(urlA);
    const b = new URL(urlB);
    if (a.protocol !== b.protocol) {
      return false;
    }
    const portA = a.port || (a.protocol === "https:" ? "443" : "80");
    const portB = b.port || (b.protocol === "https:" ? "443" : "80");
    if (portA !== portB) {
      return false;
    }
    const loopA = a.hostname === "localhost" || a.hostname === "127.0.0.1";
    const loopB = b.hostname === "localhost" || b.hostname === "127.0.0.1";
    if (loopA && loopB) {
      return true;
    }
    return a.hostname === b.hostname;
  } catch {
    return false;
  }
}

export async function getConnection() {
  const data = await chrome.storage.local.get([STORAGE_KEYS.omsyncUrl, STORAGE_KEYS.token]);
  return {
    omsyncUrl: normalizeUrl(data[STORAGE_KEYS.omsyncUrl]),
    token: (data[STORAGE_KEYS.token] || "").trim(),
  };
}

export async function saveConnection({ omsyncUrl, token }) {
  await chrome.storage.local.set({
    [STORAGE_KEYS.omsyncUrl]: normalizeUrl(omsyncUrl),
    [STORAGE_KEYS.token]: (token || "").trim(),
  });
}

export async function clearConnection() {
  await chrome.storage.local.remove([
    STORAGE_KEYS.token,
    STORAGE_KEYS.cachedConfig,
    STORAGE_KEYS.selectedProviders,
  ]);
  await chrome.storage.session.remove(STORAGE_KEYS.activeJobs);
}

export async function getCachedConfig() {
  const data = await chrome.storage.local.get(STORAGE_KEYS.cachedConfig);
  return data[STORAGE_KEYS.cachedConfig] || null;
}

export async function saveCachedConfig(config) {
  await chrome.storage.local.set({
    [STORAGE_KEYS.cachedConfig]: {
      ...config,
      cached_at: new Date().toISOString(),
    },
  });
}

export async function getSelectedProviders() {
  const data = await chrome.storage.local.get(STORAGE_KEYS.selectedProviders);
  return data[STORAGE_KEYS.selectedProviders] || {};
}

export async function setSelectedProvider(adapterKey, providerKey) {
  if (!adapterKey || !providerKey) {
    return;
  }
  const map = await getSelectedProviders();
  map[adapterKey] = providerKey;
  await chrome.storage.local.set({ [STORAGE_KEYS.selectedProviders]: map });
}

export async function getActivity() {
  const data = await chrome.storage.local.get(STORAGE_KEYS.activity);
  return Array.isArray(data[STORAGE_KEYS.activity]) ? data[STORAGE_KEYS.activity] : [];
}

export async function appendActivity(entry) {
  const list = await getActivity();
  const next = [
    {
      id: crypto.randomUUID(),
      at: new Date().toISOString(),
      ...entry,
    },
    ...list,
  ].slice(0, ACTIVITY_LIMIT);
  await chrome.storage.local.set({ [STORAGE_KEYS.activity]: next });
  return next[0];
}

export async function clearActivity() {
  await chrome.storage.local.set({ [STORAGE_KEYS.activity]: [] });
}

export async function getTheme() {
  const data = await chrome.storage.local.get(STORAGE_KEYS.theme);
  const val = data[STORAGE_KEYS.theme];
  return val === "light" || val === "dark" ? val : "system";
}

export async function saveTheme(theme) {
  const normalized = theme === "light" || theme === "dark" ? theme : "system";
  await chrome.storage.local.set({ [STORAGE_KEYS.theme]: normalized });
  return normalized;
}

export async function getActiveJobs() {
  const data = await chrome.storage.session.get(STORAGE_KEYS.activeJobs);
  return data[STORAGE_KEYS.activeJobs] || {};
}

export async function setActiveJob(providerKey, job) {
  const jobs = await getActiveJobs();
  if (job) {
    jobs[providerKey] = job;
  } else {
    delete jobs[providerKey];
  }
  await chrome.storage.session.set({ [STORAGE_KEYS.activeJobs]: jobs });
  return jobs;
}
