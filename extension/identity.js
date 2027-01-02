// Read-only account identity detection for the active browser tab.
// Reads already-loaded DOM / localStorage / JWT metadata (zero network requests)
// and hashes the account identifier with SHA-256 so raw IDs never leave the browser.

function detectIdentityInPage(adapterKey) {
  const clean = (val) => String(val || "").replace(/\s+/g, " ").trim();

  if (adapterKey === "amazon") {
    const line1 = clean(document.querySelector("#nav-link-accountList-nav-line-1")?.textContent);
    if (/sign\s*in/i.test(line1)) {
      return { signedIn: false, rawId: null, label: null };
    }
    const greetingName = line1.replace(/^hello,?\s*/i, "").trim();
    const nextProps = window.__NEXT_DATA__?.props?.pageProps || {};
    const customerId = clean(
      nextProps.customerId ||
        nextProps.directedId ||
        nextProps.state?.customerId ||
        window.ue_cid ||
        "",
    );
    const label = greetingName || null;
    const rawId = customerId || (greetingName ? `greeting:${greetingName.toLowerCase()}` : null);
    return { signedIn: Boolean(rawId || nextProps.token), rawId, label };
  }

  if (adapterKey === "costco") {
    let token = window.localStorage.getItem("idToken");
    if (!token) {
      for (const store of [window.localStorage, window.sessionStorage]) {
        for (let i = 0; i < store.length; i += 1) {
          const key = store.key(i);
          if (!key || !key.toLowerCase().includes("idtoken")) continue;
          try {
            const parsed = JSON.parse(store.getItem(key) || "");
            if (parsed?.credentialType === "IdToken" && parsed?.secret) {
              token = String(parsed.secret);
              break;
            }
          } catch {
            // Non-JSON entry.
          }
        }
        if (token) break;
      }
    }
    if (!token) {
      return { signedIn: false, rawId: null, label: null };
    }
    try {
      const part = token.split(".")[1];
      if (!part) return { signedIn: true, rawId: null, label: null };
      const b64 = part.replace(/-/g, "+").replace(/_/g, "/");
      const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
      const claims = JSON.parse(atob(padded));
      const rawId = clean(claims.sub || claims.membershipNumber || claims.email || "");
      const member = clean(claims.membershipNumber || "");
      const label =
        clean(claims.given_name || claims.name || "") ||
        (member.length >= 4 ? `Member ••${member.slice(-4)}` : null);
      return { signedIn: true, rawId: rawId || null, label };
    } catch {
      return { signedIn: true, rawId: null, label: null };
    }
  }

  if (adapterKey === "walmart") {
    const account =
      window.__NEXT_DATA__?.props?.pageProps?.initialData?.account ||
      window.__NEXT_DATA__?.props?.pageProps?.bootstrapData?.cv?.account ||
      null;
    const rawId = clean(account?.cid || account?.customerId || account?.id || "");
    const menuText = clean(
      document.querySelector('[data-automation-id="account-menu"], [link-identifier="Account"]')
        ?.textContent,
    );
    if (/sign\s*in/i.test(menuText) && !rawId) {
      return { signedIn: false, rawId: null, label: null };
    }
    const label = clean(account?.firstName || menuText.replace(/^hi,?\s*/i, "")) || null;
    const effectiveId = rawId || (label ? `name:${label.toLowerCase()}` : null);
    return { signedIn: Boolean(effectiveId), rawId: effectiveId, label };
  }

  if (adapterKey === "ebay") {
    const greeting = clean(
      document.querySelector(".gh-identity__greeting, #gh-ug")?.textContent ||
        document.querySelector(".gh-identity, [data-testid='gh-identity']")?.textContent,
    );
    if (!greeting || /sign\s*in/i.test(greeting)) {
      return { signedIn: false, rawId: null, label: null };
    }
    const name = greeting
      .replace(/^hi\s+/i, "")
      .replace(/!.*$/, "")
      .trim();
    return {
      signedIn: Boolean(name),
      rawId: name ? `user:${name.toLowerCase()}` : null,
      label: name || null,
    };
  }

  return null;
}

export async function hashIdentity(adapterKey, rawId) {
  if (!adapterKey || !rawId) {
    return null;
  }
  const bytes = new TextEncoder().encode(`${adapterKey}:${rawId}`);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function detectTabIdentity(tabId, adapterKey) {
  if (!tabId || !adapterKey) {
    return null;
  }
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: detectIdentityInPage,
      args: [adapterKey],
    });
    const raw = results?.[0]?.result;
    if (!raw) {
      return null;
    }
    const fingerprint = raw.rawId ? await hashIdentity(adapterKey, raw.rawId) : null;
    return {
      signedIn: Boolean(raw.signedIn),
      fingerprint,
      label: raw.label || null,
    };
  } catch {
    return null;
  }
}
