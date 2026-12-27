// Popup UI controller for the omsync Chrome extension.
// Fixed-frame 4-tab shell (Sync, Providers, Activity, Settings) driven by
// background service worker state and live chrome.storage change events.

const INSTITUTION_LOGOS = new Set([
  "amazon",
  "boa",
  "chase",
  "citi",
  "costco",
  "ebay",
  "fidelity",
  "walmart",
  "wealthfront",
]);

const INSTITUTION_ALIASES = {
  chase_business: "chase",
};

const ACCOUNT_TYPE_LABELS = {
  checking: "Checking",
  savings: "Savings",
  credit_card: "Credit card",
  investment: "Investment",
  loan: "Loan",
  cash: "Cash",
  other: "Other",
};

const CHECK_ICON =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>';

const CALENDAR_ICON =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>';

const EXTERNAL_ICON =
  '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg>';

const els = {
  connPill: document.getElementById("conn-pill"),
  connPillLabel: document.getElementById("conn-pill-label"),
  offlineStrip: document.getElementById("offline-strip"),
  offlineStripRetry: document.getElementById("offline-strip-retry"),
  versionStrip: document.getElementById("version-strip"),
  versionStripText: document.getElementById("version-strip-text"),
  versionStripAction: document.getElementById("version-strip-action"),
  recStrip: document.getElementById("rec-strip"),
  recStripText: document.getElementById("rec-strip-text"),
  recStripStop: document.getElementById("rec-strip-stop"),
  queueStrip: document.getElementById("queue-strip"),
  queueStripText: document.getElementById("queue-strip-text"),
  queueStripAction: document.getElementById("queue-strip-action"),
  viewConnect: document.getElementById("view-connect"),
  connectForm: document.getElementById("connect-form"),
  connectToken: document.getElementById("connect-token"),
  connectUrl: document.getElementById("connect-url"),
  connectError: document.getElementById("connect-error"),
  connectSubmit: document.getElementById("connect-submit"),
  openSetupBtn: document.getElementById("open-setup-btn"),
  viewSync: document.getElementById("view-sync"),
  viewProviders: document.getElementById("view-providers"),
  viewActivity: document.getElementById("view-activity"),
  viewSettings: document.getElementById("view-settings"),
  tabBar: document.getElementById("tab-bar"),
  activityBadge: document.getElementById("activity-badge"),
  viewport: document.getElementById("viewport"),
};

const ui = {
  state: null,
  activeTab: "sync",
  selectedProviderKey: null,
  providerFilter: "all",
  editingDates: false,
  customPeriod: null,
  dismissedResultIds: new Set(),
  settingsStatus: null,
  settingsEditOpen: false,
  captureStatusMsg: null,
  captureBusy: false,
  flushing: false,
  refreshing: false,
};

function h(tag, attrs = {}, children = []) {
  const el = document.createElement(tag);
  for (const [key, val] of Object.entries(attrs)) {
    if (val === undefined || val === null || val === false) {
      continue;
    }
    if (key === "class") {
      el.className = val;
    } else if (key === "text") {
      el.textContent = val;
    } else if (key === "html") {
      el.innerHTML = val;
    } else if (key.startsWith("on") && typeof val === "function") {
      el.addEventListener(key.slice(2).toLowerCase(), val);
    } else if (val === true) {
      el.setAttribute(key, "");
    } else {
      el.setAttribute(key, String(val));
    }
  }
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child === null || child === undefined || child === false) {
      continue;
    }
    if (typeof child === "string") {
      el.appendChild(document.createTextNode(child));
    } else {
      el.appendChild(child);
    }
  }
  return el;
}

function applyTheme(theme) {
  if (theme === "light" || theme === "dark") {
    document.documentElement.dataset.theme = theme;
  } else {
    delete document.documentElement.dataset.theme;
  }
}

function institutionLogoEl(institutionKey, name, size = 32) {
  const key = INSTITUTION_ALIASES[institutionKey] || institutionKey || "";
  if (INSTITUTION_LOGOS.has(key)) {
    return h("span", { class: `inst-logo inst-logo--${size}` }, [
      h("img", { src: `icons/institutions/${key}.png`, alt: name || key }),
    ]);
  }
  const letters = (name || key || "?")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((word) => word[0].toUpperCase())
    .join("");
  return h("span", {
    class: `inst-logo inst-logo--${size} inst-monogram`,
    text: letters || "?",
    "aria-hidden": "true",
  });
}

function formatRelativeTime(iso) {
  if (!iso) {
    return "Never synced";
  }
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) {
    return "Synced";
  }
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 45) {
    return "Just now";
  }
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) {
    return `${diffMin}m ago`;
  }
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) {
    return `${diffHr}h ago`;
  }
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 14) {
    return `${diffDay}d ago`;
  }
  const dt = new Date(ts);
  return dt.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function formatShortDate(iso) {
  if (!iso) {
    return "";
  }
  const parts = iso.split("-").map((n) => Number.parseInt(n, 10));
  if (parts.length !== 3 || parts.some(Number.isNaN)) {
    return iso;
  }
  const dt = new Date(parts[0], parts[1] - 1, parts[2]);
  return dt.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

function formatPeriodLabel(period) {
  if (!period?.start || !period?.end) {
    return "Default range";
  }
  const startParts = period.start.split("-");
  const endParts = period.end.split("-");
  if (startParts[0] === endParts[0]) {
    const s = new Date(
      Number(startParts[0]),
      Number(startParts[1]) - 1,
      Number(startParts[2]),
    ).toLocaleDateString(undefined, { month: "short", day: "numeric" });
    return `${s} – ${formatShortDate(period.end)}`;
  }
  return `${formatShortDate(period.start)} – ${formatShortDate(period.end)}`;
}

function formatSyncSummary(entry) {
  if (!entry) {
    return "";
  }
  if (entry.state === "failed") {
    return entry.error || "Sync failed.";
  }
  if (entry.state === "queued") {
    const unit = entry.kind === "receipt" ? "receipt" : "file";
    const n = entry.items_fetched ?? 0;
    return `${n} ${n === 1 ? unit : `${unit}s`} saved offline — will import when omsync opens.`;
  }
  if (entry.kind === "receipt") {
    if (entry.message) {
      return entry.message;
    }
    const n = entry.items_fetched ?? 0;
    return `Synced ${n} ${n === 1 ? "receipt" : "receipts"}.`;
  }
  const n = entry.items_fetched ?? 0;
  const parts = [`${n} ${n === 1 ? "file" : "files"}`];
  if (typeof entry.created === "number") {
    parts.push(`${entry.created} new`);
  }
  if (typeof entry.joined === "number") {
    parts.push(`${entry.joined} matched`);
  }
  if (entry.review > 0) {
    parts.push(`${entry.review} to review`);
  }
  return parts.join(" · ");
}

function currentMatchingProvider() {
  const providers = ui.state?.matchingProviders || [];
  if (providers.length === 0) {
    return null;
  }
  return (
    providers.find((p) => p.provider_key === ui.selectedProviderKey) ||
    providers.find((p) => p.provider_key === ui.state.selectedProviderKey) ||
    providers[0]
  );
}

function activePeriodFor(provider) {
  if (ui.customPeriod) {
    return ui.customPeriod;
  }
  return provider?.default_period || { start: "", end: "" };
}

function openUrl(url, reuseOrigin = false) {
  chrome.runtime.sendMessage({ type: "OPEN_URL", payload: { url, reuseOrigin } });
}

function openOmsyncSyncPage() {
  const base = ui.state?.connection?.omsyncUrl || "http://127.0.0.1:8765";
  openUrl(`${base}/settings/sync`, true);
}

function openOmsyncAboutPage() {
  const base = ui.state?.connection?.omsyncUrl || "http://127.0.0.1:8765";
  openUrl(`${base}/settings/about`, true);
}

async function selectProvider(providerKey) {
  if (ui.selectedProviderKey === providerKey) {
    return;
  }
  ui.selectedProviderKey = providerKey;
  ui.editingDates = false;
  ui.customPeriod = null;
  if (ui.state?.adapter?.key) {
    await chrome.runtime.sendMessage({
      type: "SELECT_PROVIDER",
      payload: { adapterKey: ui.state.adapter.key, providerKey },
    });
  }
  render();
}

async function startSync(provider) {
  if (!provider || !ui.state?.tab?.id) {
    return;
  }
  const period = activePeriodFor(provider);
  const resp = await chrome.runtime.sendMessage({
    type: "RUN_SYNC",
    payload: {
      tabId: ui.state.tab.id,
      providerKey: provider.provider_key,
      period,
    },
  });
  await loadState({ refresh: true });
  if (resp && !resp.ok) {
    render();
  }
}

async function flushQueue() {
  if (ui.flushing) {
    return;
  }
  ui.flushing = true;
  render();
  const resp = await chrome.runtime.sendMessage({ type: "FLUSH_QUEUE" });
  ui.flushing = false;
  if (resp?.state) {
    applyState(resp.state);
  } else {
    await loadState({ refresh: true });
  }
}

function renderHeader() {
  const state = ui.state;
  if (!state) {
    return;
  }
  const paired = Boolean(state.connection.token) && !state.authError;
  if (!paired) {
    els.connPill.className = "status-pill status-pill--warn";
    els.connPillLabel.textContent = state.authError ? "Reconnect" : "Not paired";
  } else if (state.reachable && state.paired) {
    els.connPill.className = "status-pill status-pill--ok";
    els.connPillLabel.textContent = "Connected";
  } else {
    els.connPill.className = "status-pill";
    els.connPillLabel.textContent = "App closed";
  }

  if (paired && !state.reachable) {
    els.offlineStrip.classList.remove("hidden");
    els.offlineStripRetry.textContent = ui.refreshing ? "Checking…" : "Retry";
    els.offlineStripRetry.disabled = ui.refreshing;
  } else {
    els.offlineStrip.classList.add("hidden");
  }

  const vs = state.versionStatus;
  if (paired && vs && (vs.status === "stale" || vs.status === "incompatible")) {
    els.versionStrip.classList.remove("hidden");
    els.versionStrip.classList.toggle("version-strip--error", vs.status === "incompatible");
    els.versionStripText.textContent = vs.message;
    els.versionStripAction.textContent = vs.action === "update_app" ? "Update app" : "Reload";
    els.versionStripAction.classList.toggle("btn-inline--danger", vs.status === "incompatible");
  } else {
    els.versionStrip.classList.add("hidden");
  }

  const pending = state.pendingCount || 0;
  const capture = state.capture;
  if (capture?.recording) {
    els.recStrip.classList.remove("hidden");
    const reqs = capture.requestCount || 0;
    els.recStripText.textContent = `REC · ${capture.host || "tab"} · ${reqs} ${reqs === 1 ? "req" : "reqs"}`;
    els.recStripStop.disabled = ui.captureBusy;
    els.recStripStop.textContent = ui.captureBusy ? "Stopping…" : "Stop";
  } else {
    els.recStrip.classList.add("hidden");
  }

  if (paired && pending > 0) {
    els.queueStrip.classList.remove("hidden");
    const noun = pending === 1 ? "batch" : "batches";
    els.queueStripText.textContent = `${pending} ${noun} waiting for omsync`;
    if (state.reachable) {
      els.queueStripAction.textContent = ui.flushing ? "Importing…" : "Import";
      els.queueStripAction.disabled = ui.flushing;
    } else {
      els.queueStripAction.textContent = "Retry";
      els.queueStripAction.disabled = ui.refreshing;
    }
  } else {
    els.queueStrip.classList.add("hidden");
  }

  if (pending > 0) {
    els.activityBadge.textContent = String(pending);
    els.activityBadge.classList.remove("hidden");
  } else {
    els.activityBadge.classList.add("hidden");
  }
}

function renderProgressCard(job) {
  const uploading = job.stage === "uploading";
  const noun = job.kind === "receipt" ? "receipts" : "statements";
  const fetchLabel = uploading
    ? `Downloaded ${job.items_fetched ?? 0} ${job.kind === "receipt" ? "receipt(s)" : "file(s)"}`
    : `Reading ${noun} from ${job.site_name || job.provider_name}…`;

  return h("div", { class: "progress-card", role: "status", "aria-live": "polite" }, [
    h("div", { class: "progress-bar-track" }, [
      h("div", {
        class: `progress-bar-fill${uploading ? " progress-bar-fill--uploading" : ""}`,
      }),
    ]),
    h("div", { class: "step-list" }, [
      h("div", { class: `step-item ${uploading ? "step-item--done" : "step-item--active"}` }, [
        uploading
          ? h("span", { class: "step-dot", html: CHECK_ICON })
          : h("span", { class: "spinner", "aria-hidden": "true" }),
        h("span", { text: fetchLabel }),
      ]),
      h("div", { class: `step-item ${uploading ? "step-item--active" : ""}` }, [
        uploading
          ? h("span", { class: "spinner", "aria-hidden": "true" })
          : h("span", { class: "step-dot", "aria-hidden": "true" }),
        h("span", {
          text: uploading ? "Importing into omsync…" : "Import into omsync",
        }),
      ]),
    ]),
  ]);
}

function renderRecentResultFor(provider) {
  const latest = (ui.state?.activity || []).find(
    (entry) => entry.provider_key === provider.provider_key,
  );
  if (!latest || ui.dismissedResultIds.has(latest.id)) {
    return null;
  }
  const ageMs = Date.now() - Date.parse(latest.at);
  if (Number.isNaN(ageMs) || ageMs > 10 * 60 * 1000) {
    return null;
  }

  const variant =
    latest.state === "synced" ? "ok" : latest.state === "queued" ? "warn" : "err";
  const heading =
    latest.state === "synced"
      ? "Synced"
      : latest.state === "queued"
        ? "Saved offline"
        : "Sync failed";

  const children = [
    h("div", { class: "row-between" }, [
      h("span", { class: "result-card__title", text: `${heading} · ${formatRelativeTime(latest.at)}` }),
      h("button", {
        class: "icon-dismiss",
        type: "button",
        "aria-label": "Dismiss",
        text: "×",
        onClick: () => {
          ui.dismissedResultIds.add(latest.id);
          render();
        },
      }),
    ]),
    h("div", { class: "result-card__detail", text: formatSyncSummary(latest) }),
  ];

  if (Array.isArray(latest.skipped) && latest.skipped.length > 0) {
    children.push(
      h(
        "ul",
        { class: "result-card__skipped" },
        latest.skipped.map((note) => h("li", { text: note })),
      ),
    );
  }

  if (latest.state === "synced") {
    children.push(
      h("div", { class: "row-between" }, [
        latest.unlinked?.length
          ? h("span", {
              class: "pill pill--amber",
              text: `${latest.unlinked.length} unlinked account(s)`,
            })
          : h("span"),
        h("button", {
          class: "btn-link",
          type: "button",
          text: "View in omsync",
          onClick: () => openOmsyncSyncPage(),
        }),
      ]),
    );
  }

  return h("div", { class: `result-card result-card--${variant}` }, children);
}

function renderAccountsBlock(provider) {
  if (provider.kind === "receipt") {
    const count = provider.receipt_count ?? (provider.held_ids || []).length;
    return h("div", { class: "account-list" }, [
      h("div", { class: "account-row" }, [
        h("span", {
          class: "account-row__name",
          text: count > 0 ? `${count} ${count === 1 ? "receipt" : "receipts"} in omsync` : "Ready to fetch receipts",
        }),
      ]),
    ]);
  }
  const accounts = provider.accounts || [];
  if (accounts.length === 0) {
    return h("div", { class: "account-list" }, [
      h("span", { class: "site-sub", text: "No open accounts configured for this login." }),
    ]);
  }
  return h(
    "div",
    { class: "account-list" },
    accounts.map((acct) => {
      const digits = (acct.statement_account_id || acct.last4 || "????").slice(-4);
      const typeLabel = ACCOUNT_TYPE_LABELS[acct.type] || acct.type.replace("_", " ");
      const displayName = acct.name || typeLabel;
      return h("div", { class: "account-row" }, [
        h("div", { class: "account-row__left" }, [
          h("span", { class: "account-row__name", text: displayName }),
          acct.joint ? h("span", { class: "pill pill--blue", text: "Joint" }) : null,
        ]),
        h("span", { class: "account-row__digits", text: `••${digits}` }),
      ]);
    }),
  );
}

function identityConflictFor(state, selected) {
  const detected = state.detectedIdentity;
  if (!detected?.fingerprint || !selected) {
    return null;
  }
  const matchedKey = state.identityMatchedKey;
  if (matchedKey && matchedKey !== selected.provider_key) {
    const owner = (state.matchingProviders || []).find((p) => p.provider_key === matchedKey);
    return {
      kind: "err",
      title: `Signed in as ${owner?.name || "another account"}`,
      detail: `Switch accounts in Chrome to sync ${selected.name}, or select ${owner?.name || "the active login"} above.`,
    };
  }
  if (selected.remote_identity && selected.remote_identity !== detected.fingerprint) {
    const hint = selected.remote_identity_label ? ` (${selected.remote_identity_label})` : "";
    return {
      kind: "err",
      title: "Different account signed in",
      detail: `This tab doesn't match ${selected.name}${hint}. Switch accounts in Chrome first.`,
    };
  }
  return null;
}

function renderIdentityBanner(state, selected) {
  const detected = state.detectedIdentity;
  const matching = state.matchingProviders || [];
  const conflict = identityConflictFor(state, selected);
  if (conflict) {
    return h("div", { class: "identity-banner identity-banner--err", role: "alert" }, [
      h("span", { class: "identity-banner__title", text: conflict.title }),
      h("span", { class: "identity-banner__detail", text: conflict.detail }),
    ]);
  }

  if (detected && !detected.signedIn) {
    return h("div", { class: "identity-banner identity-banner--warn", role: "status" }, [
      h("span", { class: "identity-banner__title", text: "Not signed in" }),
      h("span", {
        class: "identity-banner__detail",
        text: `Sign in to ${state.adapter?.displayName || "this site"} in this tab before syncing.`,
      }),
    ]);
  }

  const handoff = state.activeHandoff;
  const handoffMismatch =
    handoff?.provider_key &&
    selected &&
    state.identityMatchedKey === selected.provider_key &&
    handoff.provider_key !== selected.provider_key &&
    matching.some((p) => p.provider_key === handoff.provider_key);

  if (handoffMismatch) {
    return h("div", { class: "identity-banner identity-banner--warn", role: "status" }, [
      h("span", {
        class: "identity-banner__title",
        text: `omsync is waiting for ${handoff.provider_name}`,
      }),
      h("span", {
        class: "identity-banner__detail",
        text: `This tab is signed in to ${selected.name}. Switch accounts in Chrome for ${handoff.provider_name}, or sync ${selected.name} below.`,
      }),
    ]);
  }

  if (state.identityMatchedKey && selected && state.identityMatchedKey === selected.provider_key) {
    const hint = detected?.label ? ` (${detected.label})` : "";
    return h("div", { class: "identity-banner identity-banner--ok" }, [
      h("span", {
        class: "identity-banner__title",
        text: `Matched active login: ${selected.name}${hint}`,
      }),
    ]);
  }

  if (detected?.fingerprint && matching.length > 1) {
    const who = detected.label ? `Signed in as ${detected.label}` : "Account detected";
    return h("div", { class: "identity-banner" }, [
      h("span", { class: "identity-banner__title", text: who }),
      h("span", {
        class: "identity-banner__detail",
        text: "Pick which provider this login belongs to — omsync will auto-match it next time.",
      }),
    ]);
  }

  return null;
}

function renderSyncTab() {
  const state = ui.state;
  els.viewSync.replaceChildren();

  const adapter = state.adapter;
  const matching = state.matchingProviders || [];

  // Case 1: Active tab matches a supported bank or store with configured providers
  if (adapter && matching.length > 0) {
    const selected = currentMatchingProvider();
    const activeJob = selected ? state.activeJobs?.[selected.provider_key] : null;
    const anyRunningOnSite = matching.some((p) => Boolean(state.activeJobs?.[p.provider_key]));

    const siteHeader = h("div", { class: "site-header" }, [
      h("div", { class: "row-center" }, [
        institutionLogoEl(selected.institution_key || adapter.key, adapter.displayName, 32),
        h("div", { class: "stack-xs" }, [
          h("h2", { class: "site-title", text: adapter.displayName }),
          h("span", {
            class: "site-sub",
            text:
              matching.length > 1
                ? `${matching.length} logins configured`
                : selected.kind === "receipt"
                  ? "Receipt store"
                  : "Bank",
          }),
        ]),
      ]),
    ]);
    els.viewSync.appendChild(siteHeader);

    const identityBanner = renderIdentityBanner(state, selected);
    if (identityBanner) {
      els.viewSync.appendChild(identityBanner);
    }

    // Selectable provider cards
    const picker = h(
      "div",
      { class: "provider-picker", role: matching.length > 1 ? "radiogroup" : undefined },
      matching.map((provider) => {
        const isSelected = provider.provider_key === selected.provider_key;
        const isMatchedLogin = state.identityMatchedKey === provider.provider_key;
        const job = state.activeJobs?.[provider.provider_key];
        const lastLabel = job
          ? "Syncing…"
          : provider.last_sync?.started_at
            ? formatRelativeTime(provider.last_sync.started_at)
            : "Never synced";
        const cardChildren = [
          h("div", { class: "provider-option__top" }, [
            h("div", { class: "provider-option__name-wrap" }, [
              matching.length > 1 ? h("span", { class: "radio-dot", "aria-hidden": "true" }) : null,
              h("span", { class: "provider-option__name", text: provider.name }),
              isMatchedLogin ? h("span", { class: "pill pill--green", text: "Active tab" }) : null,
            ]),
            h("span", { class: "provider-option__meta", text: lastLabel }),
          ]),
        ];
        if (isSelected) {
          cardChildren.push(renderAccountsBlock(provider));
        } else {
          const countText =
            provider.kind === "receipt"
              ? `${provider.receipt_count ?? 0} receipts`
              : `${(provider.accounts || []).length} ${(provider.accounts || []).length === 1 ? "account" : "accounts"}`;
          cardChildren.push(h("span", { class: "site-sub", text: countText }));
        }

        return h(
          "button",
          {
            type: "button",
            class: `provider-option${isSelected ? " provider-option--selected" : ""}`,
            role: matching.length > 1 ? "radio" : undefined,
            "aria-checked": matching.length > 1 ? String(isSelected) : undefined,
            disabled: anyRunningOnSite && !isSelected,
            onClick: () => selectProvider(provider.provider_key),
          },
          cardChildren,
        );
      }),
    );
    els.viewSync.appendChild(picker);

    // Compact date range selector (collapsed by default)
    const period = activePeriodFor(selected);
    const dateChildren = [
      h("div", { class: "date-bar__summary" }, [
        h("span", { class: "date-bar__range" }, [
          h("span", { html: CALENDAR_ICON }),
          h("span", { text: formatPeriodLabel(period) }),
        ]),
        h("button", {
          type: "button",
          class: "btn-link",
          text: ui.editingDates ? "Done" : "Change",
          disabled: Boolean(activeJob),
          onClick: () => {
            ui.editingDates = !ui.editingDates;
            render();
          },
        }),
      ]),
    ];

    if (ui.editingDates) {
      const startInput = h("input", {
        type: "date",
        class: "input input--compact",
        value: period.start || "",
        onChange: (e) => {
          ui.customPeriod = {
            start: e.target.value,
            end: (ui.customPeriod || period).end || "",
          };
        },
      });
      const endInput = h("input", {
        type: "date",
        class: "input input--compact",
        value: period.end || "",
        onChange: (e) => {
          ui.customPeriod = {
            start: (ui.customPeriod || period).start || "",
            end: e.target.value,
          };
        },
      });
      dateChildren.push(
        h("div", { class: "date-grid" }, [
          h("label", { class: "field" }, [
            h("span", { class: "field__label", text: "From" }),
            startInput,
          ]),
          h("label", { class: "field" }, [
            h("span", { class: "field__label", text: "To" }),
            endInput,
          ]),
        ]),
      );
      if (ui.customPeriod) {
        dateChildren.push(
          h("div", { class: "row-between" }, [
            h("span"),
            h("button", {
              type: "button",
              class: "btn-link",
              text: "Reset to default",
              onClick: () => {
                ui.customPeriod = null;
                render();
              },
            }),
          ]),
        );
      }
    }
    els.viewSync.appendChild(h("div", { class: "card date-bar" }, dateChildren));

    // Action button or live progress card
    if (activeJob) {
      els.viewSync.appendChild(renderProgressCard(activeJob));
    } else {
      const conflict = identityConflictFor(state, selected);
      const canSync =
        !conflict &&
        (selected.kind === "receipt" || (selected.accounts && selected.accounts.length > 0));
      const syncLabel = conflict
        ? `Switch Chrome to ${selected.name} first`
        : selected.kind === "receipt"
          ? `Sync ${selected.name} receipts`
          : `Sync ${selected.name} statements`;
      els.viewSync.appendChild(
        h("button", {
          type: "button",
          class: "btn btn-primary",
          text: syncLabel,
          disabled: !canSync || anyRunningOnSite,
          onClick: () => startSync(selected),
        }),
      );
    }

    const recentCard = !activeJob ? renderRecentResultFor(selected) : null;
    if (recentCard) {
      els.viewSync.appendChild(recentCard);
    }
    return;
  }

  // Case 2: Active tab is a supported site, but no provider is configured for it in omsync
  if (adapter && matching.length === 0) {
    els.viewSync.appendChild(
      h("div", { class: "card empty-box" }, [
        institutionLogoEl(adapter.key, adapter.displayName, 32),
        h("p", { class: "empty-box__title", text: `No ${adapter.displayName} provider yet` }),
        h("p", {
          class: "empty-box__text",
          text: `Add ${adapter.displayName} in omsync Data sync to sync from this tab.`,
        }),
        h("button", {
          type: "button",
          class: "btn btn-secondary btn-sm mt-2",
          text: "Open omsync Data sync",
          onClick: () => openOmsyncSyncPage(),
        }),
      ]),
    );
    return;
  }

  // Case 3: Any other tab — show helpful quick-launch list instead of a dead end
  const allProviders = state.config?.providers || [];
  els.viewSync.appendChild(
    h("div", { class: "card stack-xs" }, [
      h("div", { class: "provider-option__name", text: "Open a bank or store to sync" }),
      h("span", {
        class: "site-sub",
        text: "Sign in on a supported site, then click the omsync extension.",
      }),
    ]),
  );

  if (allProviders.length === 0) {
    els.viewSync.appendChild(
      h("div", { class: "card empty-box" }, [
        h("p", { class: "empty-box__title", text: "No providers configured" }),
        h("p", {
          class: "empty-box__text",
          text: "Add a bank or receipt store in omsync Data sync to get started.",
        }),
        h("button", {
          type: "button",
          class: "btn btn-secondary btn-sm mt-2",
          text: "Open omsync Data sync",
          onClick: () => openOmsyncSyncPage(),
        }),
      ]),
    );
    return;
  }

  // Sort stalest / never-synced first for quick launch
  const sorted = [...allProviders].sort((a, b) => {
    const ta = a.last_sync?.started_at ? Date.parse(a.last_sync.started_at) : 0;
    const tb = b.last_sync?.started_at ? Date.parse(b.last_sync.started_at) : 0;
    return ta - tb;
  });

  els.viewSync.appendChild(
    h("div", { class: "section-heading" }, [
      h("span", { class: "section-title", text: "Quick launch" }),
      sorted.length > 5
        ? h("button", {
            type: "button",
            class: "btn-link",
            text: `All ${sorted.length}`,
            onClick: () => switchTab("providers"),
          })
        : null,
    ]),
  );

  els.viewSync.appendChild(
    h(
      "div",
      { class: "list-card" },
      sorted.slice(0, 6).map((provider) => renderProviderDirectoryRow(provider, false)),
    ),
  );
}

function renderProviderDirectoryRow(provider, isOnThisTab) {
  const countText =
    provider.kind === "receipt"
      ? `${provider.receipt_count ?? 0} receipts`
      : `${(provider.accounts || []).length} ${(provider.accounts || []).length === 1 ? "account" : "accounts"}`;
  const lastText = provider.last_sync?.started_at
    ? formatRelativeTime(provider.last_sync.started_at)
    : "Never synced";
  const failed = provider.last_sync?.status === "failed";

  return h("div", { class: "list-row" }, [
    h("div", { class: "list-row__main" }, [
      institutionLogoEl(provider.institution_key || provider.connector_key, provider.name, 28),
      h("div", { class: "list-row__text" }, [
        h("span", { class: "list-row__title", text: provider.name }),
        h("span", { class: "list-row__sub", text: `${countText} · ${failed ? "Last failed" : lastText}` }),
      ]),
    ]),
    isOnThisTab
      ? h("button", {
          type: "button",
          class: "pill pill--green",
          style: "border: none; cursor: pointer;",
          text: "This tab",
          onClick: async () => {
            await selectProvider(provider.provider_key);
            switchTab("sync");
          },
        })
      : h(
          "button",
          {
            type: "button",
            class: "btn btn-secondary btn-sm",
            disabled: !provider.sign_in_url,
            onClick: () => openUrl(provider.sign_in_url, false),
          },
          [h("span", { text: "Open" }), h("span", { html: EXTERNAL_ICON })],
        ),
  ]);
}

function renderProvidersTab() {
  const state = ui.state;
  els.viewProviders.replaceChildren();

  const all = state.config?.providers || [];
  const banks = all.filter((p) => p.kind === "bank");
  const receipts = all.filter((p) => p.kind === "receipt");

  const filterBar = h("div", { class: "segmented", role: "tablist" }, [
    h("button", {
      type: "button",
      class: `segmented__btn${ui.providerFilter === "all" ? " segmented__btn--active" : ""}`,
      text: `All (${all.length})`,
      onClick: () => {
        ui.providerFilter = "all";
        render();
      },
    }),
    h("button", {
      type: "button",
      class: `segmented__btn${ui.providerFilter === "bank" ? " segmented__btn--active" : ""}`,
      text: `Banks (${banks.length})`,
      onClick: () => {
        ui.providerFilter = "bank";
        render();
      },
    }),
    h("button", {
      type: "button",
      class: `segmented__btn${ui.providerFilter === "receipt" ? " segmented__btn--active" : ""}`,
      text: `Receipts (${receipts.length})`,
      onClick: () => {
        ui.providerFilter = "receipt";
        render();
      },
    }),
  ]);
  els.viewProviders.appendChild(filterBar);

  const visible =
    ui.providerFilter === "bank"
      ? banks
      : ui.providerFilter === "receipt"
        ? receipts
        : all;

  if (visible.length === 0) {
    els.viewProviders.appendChild(
      h("div", { class: "card empty-box" }, [
        h("p", { class: "empty-box__title", text: "No providers here" }),
        h("p", {
          class: "empty-box__text",
          text: "Add banks or receipt stores in omsync Data sync.",
        }),
        h("button", {
          type: "button",
          class: "btn btn-secondary btn-sm mt-2",
          text: "Open omsync Data sync",
          onClick: () => openOmsyncSyncPage(),
        }),
      ]),
    );
    return;
  }

  const matchingKeys = new Set((state.matchingProviders || []).map((p) => p.provider_key));
  els.viewProviders.appendChild(
    h(
      "div",
      { class: "list-card" },
      visible.map((p) => renderProviderDirectoryRow(p, matchingKeys.has(p.provider_key))),
    ),
  );
}

function renderActivityTab() {
  const state = ui.state;
  els.viewActivity.replaceChildren();

  const pending = state.pendingBatches || [];
  if (pending.length > 0) {
    els.viewActivity.appendChild(
      h("div", { class: "section-heading" }, [
        h("span", { class: "section-title", text: `Waiting to import (${pending.length})` }),
        h("button", {
          type: "button",
          class: "btn-link",
          text: state.reachable ? (ui.flushing ? "Importing…" : "Import all") : "Open omsync",
          disabled: ui.flushing,
          onClick: () => (state.reachable ? flushQueue() : openOmsyncSyncPage()),
        }),
      ]),
    );
    els.viewActivity.appendChild(
      h(
        "div",
        { class: "list-card" },
        pending.map((batch) => {
          const unit = batch.kind === "receipt" ? "receipt" : "file";
          return h("div", { class: "list-row" }, [
            h("div", { class: "list-row__main" }, [
              institutionLogoEl(batch.institution_key, batch.provider_name, 28),
              h("div", { class: "list-row__text" }, [
                h("span", { class: "list-row__title", text: batch.provider_name }),
                h("span", {
                  class: "list-row__sub",
                  text: `${batch.item_count} ${batch.item_count === 1 ? unit : `${unit}s`} · ${formatRelativeTime(batch.created_at)}`,
                }),
              ]),
            ]),
            h("span", { class: "pill pill--amber", text: "Queued" }),
          ]);
        }),
      ),
    );
  }

  const history = state.activity || [];
  els.viewActivity.appendChild(
    h("div", { class: "section-heading" }, [
      h("span", { class: "section-title", text: "Recent syncs" }),
      history.length > 0
        ? h("button", {
            type: "button",
            class: "btn-link",
            text: "Clear",
            onClick: async () => {
              await chrome.runtime.sendMessage({ type: "CLEAR_ACTIVITY" });
              await loadState({ refresh: false });
            },
          })
        : null,
    ]),
  );

  if (history.length === 0) {
    els.viewActivity.appendChild(
      h("div", { class: "card empty-box" }, [
        h("p", { class: "empty-box__title", text: "No sync activity yet" }),
        h("p", {
          class: "empty-box__text",
          text: "Your statement and receipt syncs will appear here.",
        }),
      ]),
    );
    return;
  }

  els.viewActivity.appendChild(
    h(
      "div",
      { class: "list-card" },
      history.map((entry) => {
        const pillClass =
          entry.state === "synced"
            ? "pill--green"
            : entry.state === "queued"
              ? "pill--amber"
              : "pill--red";
        const pillText =
          entry.state === "synced"
            ? "Synced"
            : entry.state === "queued"
              ? "Queued"
              : "Failed";
        return h("div", { class: "activity-row" }, [
          h("div", { class: "row-between" }, [
            h("div", { class: "row-center" }, [
              institutionLogoEl(entry.institution_key, entry.provider_name, 28),
              h("div", { class: "list-row__text" }, [
                h("span", { class: "list-row__title", text: entry.provider_name }),
                h("span", { class: "list-row__sub", text: formatRelativeTime(entry.at) }),
              ]),
            ]),
            h("span", { class: `pill ${pillClass}`, text: pillText }),
          ]),
          h("div", { class: "activity-row__detail", text: formatSyncSummary(entry) }),
        ]);
      }),
    ),
  );
}

async function startTabCapture() {
  if (ui.captureBusy || !ui.state?.tab?.id) {
    return;
  }
  ui.captureBusy = true;
  ui.captureStatusMsg = null;
  render();
  const resp = await chrome.runtime.sendMessage({
    type: "CAPTURE_START",
    payload: { tabId: ui.state.tab.id, url: ui.state.tab.url },
  });
  ui.captureBusy = false;
  if (resp?.state) {
    applyState(resp.state);
  }
  if (!resp?.ok) {
    ui.captureStatusMsg = { ok: false, text: resp?.error || "Could not start recording." };
    render();
  }
}

async function stopTabCapture() {
  if (ui.captureBusy) {
    return;
  }
  ui.captureBusy = true;
  ui.captureStatusMsg = null;
  render();
  const resp = await chrome.runtime.sendMessage({ type: "CAPTURE_STOP" });
  ui.captureBusy = false;
  if (resp?.state) {
    applyState(resp.state);
  }
  if (resp?.ok) {
    ui.captureStatusMsg = { ok: true, text: "Capture saved. Download the trace below." };
    ui.activeTab = "settings";
  } else {
    ui.captureStatusMsg = { ok: false, text: resp?.error || "Could not stop recording." };
  }
  render();
}

async function exportTabCapture(mode) {
  const resp = await chrome.runtime.sendMessage({
    type: "CAPTURE_EXPORT",
    payload: { mode },
  });
  if (!resp?.ok) {
    ui.captureStatusMsg = { ok: false, text: resp?.error || "Could not export capture." };
    render();
    return;
  }
  const blob = new Blob([resp.json], { type: "application/json" });
  const blobUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = blobUrl;
  link.download = resp.filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(blobUrl), 2000);
  ui.captureStatusMsg = {
    ok: true,
    text:
      mode === "full"
        ? `Saved ${resp.filename} (for scripts/bank_trace.py).`
        : `Saved ${resp.filename} (redacted, safe to share).`,
  };
  render();
}

function renderCaptureCard(state) {
  const capture = state.capture || {};
  const last = capture.lastCapture;
  const tabUrl = state.tab?.url || "";
  const canRecordTab = tabUrl.startsWith("http://") || tabUrl.startsWith("https://");

  const children = [
    h("div", { class: "row-between" }, [
      h("div", { class: "stack-xs" }, [
        h("span", { class: "provider-option__name", text: "Tab capture" }),
        h("span", {
          class: "site-sub",
          text: "Record API traffic on this tab to add or fix a connector.",
        }),
      ]),
      capture.recording ? h("span", { class: "pill pill--red", text: "REC" }) : null,
    ]),
  ];

  if (capture.recording) {
    const count = capture.requestCount || 0;
    children.push(
      h("div", { class: "row-between" }, [
        h("span", {
          class: "site-sub",
          text: `Recording ${capture.host || "tab"} · ${count} ${count === 1 ? "request" : "requests"}`,
        }),
        h("button", {
          type: "button",
          class: "btn btn-primary btn-sm",
          style: "width: auto;",
          text: ui.captureBusy ? "Stopping…" : "Stop & save",
          disabled: ui.captureBusy,
          onClick: () => stopTabCapture(),
        }),
      ]),
    );
  } else {
    if (last) {
      children.push(
        h("div", { class: "stack-xs" }, [
          h("span", {
            class: "site-sub",
            text: `Last capture: ${last.host} · ${last.requestCount} requests (${last.apiCount} API) · ${formatRelativeTime(last.stoppedAt)}`,
          }),
          h("div", { class: "btn-row" }, [
            h("button", {
              type: "button",
              class: "btn btn-primary btn-sm",
              style: "width: auto;",
              text: "Download trace",
              onClick: () => exportTabCapture("redacted"),
            }),
            h("button", {
              type: "button",
              class: "btn btn-secondary btn-sm",
              text: "Full capture",
              title: "Full capture compatible with scripts/bank_trace.py",
              onClick: () => exportTabCapture("full"),
            }),
            h("button", {
              type: "button",
              class: "btn btn-ghost btn-sm",
              text: "Clear",
              onClick: async () => {
                const resp = await chrome.runtime.sendMessage({ type: "CAPTURE_CLEAR" });
                ui.captureStatusMsg = null;
                if (resp?.state) {
                  applyState(resp.state);
                }
              },
            }),
          ]),
        ]),
      );
    }
    children.push(
      h("div", { class: "row-between" }, [
        h("span", {
          class: "site-sub",
          text: canRecordTab ? "Uses Chrome debugger on active tab only." : "Open a website tab to record.",
        }),
        h("button", {
          type: "button",
          class: "btn btn-secondary btn-sm",
          text: ui.captureBusy ? "Starting…" : last ? "Record again" : "Record this tab",
          disabled: ui.captureBusy || !canRecordTab,
          onClick: () => startTabCapture(),
        }),
      ]),
    );
  }

  if (ui.captureStatusMsg) {
    children.push(
      h("p", {
        class: `inline-msg ${ui.captureStatusMsg.ok ? "inline-msg--ok" : "inline-msg--error"}`,
        text: ui.captureStatusMsg.text,
      }),
    );
  }

  return h("div", { class: "card stack-md" }, children);
}

function renderSettingsTab() {
  const state = ui.state;
  els.viewSettings.replaceChildren();

  const providerCount = (state.config?.providers || []).length;
  const connText = state.reachable
    ? "Connected to omsync"
    : "omsync isn't open right now";

  const connChildren = [
    h("div", { class: "row-between" }, [
      h("div", { class: "stack-xs" }, [
        h("span", { class: "provider-option__name", text: connText }),
        h("span", { class: "site-sub", text: state.connection.omsyncUrl }),
      ]),
      h("span", {
        class: `pill ${state.reachable ? "pill--green" : "pill--muted"}`,
        text: `${providerCount} ${providerCount === 1 ? "provider" : "providers"}`,
      }),
    ]),
    h("div", { class: "row-between" }, [
      h("button", {
        type: "button",
        class: "btn btn-secondary btn-sm",
        text: ui.refreshing ? "Refreshing…" : "Refresh providers",
        disabled: ui.refreshing,
        onClick: async () => {
          ui.refreshing = true;
          ui.settingsStatus = null;
          render();
          await loadState({ refresh: true });
          ui.refreshing = false;
          ui.settingsStatus = ui.state?.reachable
            ? { ok: true, text: "Provider list is up to date." }
            : { ok: false, text: "omsync isn't open right now." };
          render();
        },
      }),
      h("button", {
        type: "button",
        class: "btn btn-secondary btn-sm",
        onClick: () => openOmsyncSyncPage(),
      }, [h("span", { text: "Open omsync" }), h("span", { html: EXTERNAL_ICON })]),
    ]),
  ];

  if (ui.settingsStatus) {
    connChildren.push(
      h("p", {
        class: `inline-msg ${ui.settingsStatus.ok ? "inline-msg--ok" : "inline-msg--error"}`,
        text: ui.settingsStatus.text,
      }),
    );
  }

  // Optional edit connection disclosure
  const urlInput = h("input", {
    type: "url",
    class: "input input--mono input--compact",
    value: state.connection.omsyncUrl,
    required: true,
  });
  const tokenInput = h("input", {
    type: "password",
    class: "input input--mono input--compact",
    placeholder: "Paste new pairing code (leave blank to keep current)",
    autocomplete: "off",
  });
  const updateBtn = h("button", {
    type: "submit",
    class: "btn btn-primary btn-sm",
    text: "Connect",
  });
  const updateForm = h(
    "form",
    {
      class: "stack-sm mt-2",
      onSubmit: async (event) => {
        event.preventDefault();
        updateBtn.disabled = true;
        updateBtn.textContent = "Connecting…";
        const nextToken = tokenInput.value.trim() || state.connection.token;
        const resp = await chrome.runtime.sendMessage({
          type: "SAVE_CONNECTION",
          payload: { omsyncUrl: urlInput.value, token: nextToken },
        });
        updateBtn.disabled = false;
        updateBtn.textContent = "Connect";
        if (resp?.state) {
          applyState(resp.state);
        }
        if (resp?.ok) {
          ui.settingsEditOpen = false;
          ui.settingsStatus = { ok: true, text: "Connected to omsync." };
        } else {
          ui.settingsStatus = { ok: false, text: resp?.detail || "Could not connect to omsync." };
        }
        render();
      },
    },
    [
      h("label", { class: "field" }, [
        h("span", { class: "field__label", text: "omsync address" }),
        urlInput,
      ]),
      h("label", { class: "field" }, [
        h("span", { class: "field__label", text: "Pairing code" }),
        tokenInput,
      ]),
      updateBtn,
    ],
  );

  const editDetails = h(
    "details",
    {
      class: "disclosure",
      open: ui.settingsEditOpen,
      onToggle: (e) => {
        ui.settingsEditOpen = e.currentTarget.open;
      },
    },
    [
      h("summary", { class: "disclosure__summary", text: "Change server address or pairing code" }),
      updateForm,
    ],
  );
  connChildren.push(editDetails);

  els.viewSettings.appendChild(h("div", { class: "card stack-md" }, connChildren));

  // Appearance card
  const currentTheme = state.theme || "system";
  const themeChoices = [
    ["system", "Auto"],
    ["light", "Light"],
    ["dark", "Dark"],
  ];
  els.viewSettings.appendChild(
    h("div", { class: "card stack-sm" }, [
      h("span", { class: "provider-option__name", text: "Appearance" }),
      h(
        "div",
        { class: "segmented", role: "group", "aria-label": "Theme" },
        themeChoices.map(([id, label]) =>
          h("button", {
            type: "button",
            class: `segmented__btn${currentTheme === id ? " segmented__btn--active" : ""}`,
            text: label,
            onClick: async () => {
              applyTheme(id);
              ui.state.theme = id;
              await chrome.runtime.sendMessage({ type: "SET_THEME", payload: { theme: id } });
              render();
            },
          }),
        ),
      ),
    ]),
  );

  // Tab capture card (for building / debugging connectors)
  els.viewSettings.appendChild(renderCaptureCard(state));

  // Disconnect card
  els.viewSettings.appendChild(
    h("div", { class: "card row-between" }, [
      h("div", { class: "stack-xs" }, [
        h("span", { class: "provider-option__name", text: "Disconnect extension" }),
        h("span", { class: "site-sub", text: "Removes the saved pairing code from Chrome." }),
      ]),
      h("button", {
        type: "button",
        class: "btn btn-danger-ghost btn-sm",
        text: "Disconnect",
        onClick: async () => {
          const resp = await chrome.runtime.sendMessage({ type: "DISCONNECT" });
          ui.settingsStatus = null;
          ui.settingsEditOpen = false;
          if (resp?.state) {
            applyState(resp.state);
          }
        },
      }),
    ]),
  );

  const srvVer = state.config?.version ? ` · omsync v${state.config.version}` : "";
  els.viewSettings.appendChild(
    h("div", {
      class: "version-footer",
      text: `omsync extension · v${state.version || "0.2.2"}${srvVer}`,
    }),
  );
}

function switchTab(tab) {
  ui.activeTab = tab;
  els.viewport.scrollTop = 0;
  render();
}

function render() {
  const state = ui.state;
  if (!state) {
    return;
  }
  applyTheme(state.theme || "system");
  renderHeader();

  const needsConnect = !state.connection.token || Boolean(state.authError);
  if (needsConnect) {
    els.tabBar.classList.add("hidden");
    els.viewConnect.classList.remove("hidden");
    els.viewSync.classList.add("hidden");
    els.viewProviders.classList.add("hidden");
    els.viewActivity.classList.add("hidden");
    els.viewSettings.classList.add("hidden");

    if (!els.connectUrl.value) {
      els.connectUrl.value = state.connection.omsyncUrl;
    }
    if (state.authError) {
      els.connectError.textContent = state.authError;
      els.connectError.classList.remove("hidden");
    }
    return;
  }

  els.viewConnect.classList.add("hidden");
  els.tabBar.classList.remove("hidden");

  const tabs = els.tabBar.querySelectorAll(".tab-btn");
  for (const btn of tabs) {
    const active = btn.dataset.tab === ui.activeTab;
    btn.classList.toggle("tab-btn--active", active);
    if (active) {
      btn.setAttribute("aria-current", "page");
    } else {
      btn.removeAttribute("aria-current");
    }
  }

  els.viewSync.classList.toggle("hidden", ui.activeTab !== "sync");
  els.viewProviders.classList.toggle("hidden", ui.activeTab !== "providers");
  els.viewActivity.classList.toggle("hidden", ui.activeTab !== "activity");
  els.viewSettings.classList.toggle("hidden", ui.activeTab !== "settings");

  if (ui.activeTab === "sync") {
    renderSyncTab();
  } else if (ui.activeTab === "providers") {
    renderProvidersTab();
  } else if (ui.activeTab === "activity") {
    renderActivityTab();
  } else if (ui.activeTab === "settings") {
    renderSettingsTab();
  }
}

function applyState(state) {
  ui.state = state;
  const matching = state.matchingProviders || [];
  if (matching.length > 0) {
    const stillValid = matching.some((p) => p.provider_key === ui.selectedProviderKey);
    if (!stillValid) {
      ui.selectedProviderKey =
        state.identityMatchedKey || state.selectedProviderKey || matching[0].provider_key;
    }
  } else {
    ui.selectedProviderKey = null;
  }
  render();
}

async function loadState({ refresh = true } = {}) {
  const state = await chrome.runtime.sendMessage({ type: "GET_STATE", refresh });
  applyState(state);
}

async function retryConnection() {
  if (ui.refreshing) {
    return;
  }
  ui.refreshing = true;
  renderHeader();
  await loadState({ refresh: true });
  ui.refreshing = false;
  renderHeader();
}

// Event listeners
els.connPill.addEventListener("click", () => {
  if (ui.state?.reachable) {
    openOmsyncSyncPage();
  } else {
    retryConnection();
  }
});
els.offlineStripRetry.addEventListener("click", () => retryConnection());
els.versionStripAction.addEventListener("click", () => {
  if (ui.state?.versionStatus?.action === "update_app") {
    openOmsyncAboutPage();
  } else {
    chrome.runtime.reload();
  }
});
els.recStripStop.addEventListener("click", () => stopTabCapture());
els.openSetupBtn.addEventListener("click", () => {
  const base = (els.connectUrl.value || "").trim().replace(/\/+$/, "") || "http://127.0.0.1:8765";
  openUrl(`${base}/settings/sync`, true);
});

els.queueStripAction.addEventListener("click", () => {
  if (ui.state?.reachable) {
    flushQueue();
  } else {
    retryConnection();
  }
});

for (const btn of els.tabBar.querySelectorAll(".tab-btn")) {
  btn.addEventListener("click", () => switchTab(btn.dataset.tab));
}

els.connectForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  els.connectError.classList.add("hidden");
  els.connectSubmit.disabled = true;
  els.connectSubmit.textContent = "Connecting…";
  const resp = await chrome.runtime.sendMessage({
    type: "SAVE_CONNECTION",
    payload: {
      omsyncUrl: els.connectUrl.value,
      token: els.connectToken.value,
    },
  });
  els.connectSubmit.disabled = false;
  els.connectSubmit.textContent = "Connect";
  if (resp?.ok && resp.state) {
    els.connectToken.value = "";
    ui.activeTab = "sync";
    applyState(resp.state);
    return;
  }
  els.connectError.textContent = resp?.detail || "Could not connect to omsync. Make sure omsync is running.";
  els.connectError.classList.remove("hidden");
});

// React live when background worker updates active job stage, activity, or cached config.
chrome.storage.onChanged.addListener(() => {
  loadState({ refresh: false });
});

loadState({ refresh: true });
