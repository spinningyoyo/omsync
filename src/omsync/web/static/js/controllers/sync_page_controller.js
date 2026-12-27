// Refreshes Data sync on tab focus after extension-first syncs, and handles
// one-click copying of the extension pairing code in the header popover.
import { Controller } from "/static/vendor/stimulus.js";

const COPIED_BUTTON_CLASSES = [
  "border-green-300",
  "bg-green-50",
  "text-success",
  "theme-dark:border-green-700/60",
  "theme-dark:bg-green-tint-10",
];

export default class extends Controller {
  static values = { url: String };

  connect() {
    this.inFlight = false;
    this.copyTimer = null;
    this.onWake = () => {
      if (document.visibilityState === "visible") {
        this.refreshIfStale();
      }
    };
    document.addEventListener("visibilitychange", this.onWake);
    window.addEventListener("focus", this.onWake);
  }

  disconnect() {
    if (this.onWake) {
      document.removeEventListener("visibilitychange", this.onWake);
      window.removeEventListener("focus", this.onWake);
      this.onWake = null;
    }
    if (this.copyTimer) {
      window.clearTimeout(this.copyTimer);
      this.copyTimer = null;
    }
  }

  async refreshIfStale() {
    if (this.inFlight || !this.urlValue) return;
    if (this.element.querySelector("[hx-trigger*='every 2s']")) return;
    const marker = document.getElementById("sync-latest-run");
    const since = marker?.dataset.latestRunId || "0";
    this.inFlight = true;
    try {
      await htmx.ajax("GET", `${this.urlValue}?since=${encodeURIComponent(since)}`, {
        swap: "none",
      });
    } catch {
      // Ignore transient failures while the server restarts.
    } finally {
      this.inFlight = false;
    }
  }

  async copyCode(event) {
    const button = event.currentTarget;
    const group = button.closest("[data-copy-group]");
    const input = group?.querySelector("[data-copy-source]");
    if (!input) return;

    let copied = false;
    try {
      await navigator.clipboard.writeText(input.value);
      copied = true;
    } catch {
      input.focus();
      input.select();
      copied = document.execCommand("copy");
    }
    if (!copied) return;

    const idleIcon = button.querySelector('[data-copy-icon="idle"]');
    const doneIcon = button.querySelector('[data-copy-icon="done"]');
    const label = button.querySelector("[data-copy-label]");
    const feedback = group.querySelector("[data-copy-feedback]");

    idleIcon?.classList.add("hidden");
    doneIcon?.classList.remove("hidden");
    button.classList.add(...COPIED_BUTTON_CLASSES);
    if (label) label.textContent = "Copied";
    feedback?.classList.remove("hidden");

    if (this.copyTimer) {
      window.clearTimeout(this.copyTimer);
    }
    this.copyTimer = window.setTimeout(() => {
      idleIcon?.classList.remove("hidden");
      doneIcon?.classList.add("hidden");
      button.classList.remove(...COPIED_BUTTON_CLASSES);
      if (label) label.textContent = "Copy";
    }, 2000);
  }
}
