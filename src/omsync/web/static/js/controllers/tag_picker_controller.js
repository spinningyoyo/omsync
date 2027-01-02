// Tag picker: live client-side filtering, unified inline tag creation, and split-line summary text.
import { Controller } from "/static/vendor/stimulus.js";

export default class extends Controller {
  static targets = [
    "summary",
    "search",
    "createBox",
    "createName",
    "createPreview",
    "createPreviewText",
    "createButton",
    "noMatches",
  ];

  update() {
    if (!this.hasSummaryTarget) return;
    const names = [...this.element.querySelectorAll('input[type="checkbox"]:checked')].map((box) => box.dataset.name);
    this.summaryTarget.textContent = names.length ? names.join(", ") : "Tags";
  }

  filter() {
    if (!this.hasSearchTarget) return;
    const raw = this.searchTarget.value.trim();
    const query = raw.toLowerCase();
    const items = [...this.element.querySelectorAll("[data-tag-item]")];
    let visible = 0;
    let exact = false;

    items.forEach((item) => {
      const name = item.dataset.tagName || "";
      const match = !query || name.includes(query);
      item.classList.toggle("hidden", !match);
      if (match) visible += 1;
      if (query && name === query) exact = true;
    });

    const canCreate = this.hasCreateBoxTarget && raw.length > 0 && !exact;
    if (this.hasCreateBoxTarget) {
      this.createBoxTarget.classList.toggle("hidden", !canCreate);
      this.createBoxTarget.classList.toggle("flex", canCreate);
      if (this.hasCreateNameTarget) this.createNameTarget.value = raw;
      if (this.hasCreatePreviewTextTarget) this.createPreviewTextTarget.textContent = raw;
    }

    if (this.hasNoMatchesTarget) {
      this.noMatchesTarget.classList.toggle("hidden", !(query && visible === 0 && !canCreate));
    }
  }

  pickColor(event) {
    const color = event.currentTarget.value;
    if (!this.hasCreatePreviewTarget || !color) return;
    this.createPreviewTarget.style.backgroundColor = `${color}18`;
    this.createPreviewTarget.style.color = color;
    this.createPreviewTarget.style.borderColor = `${color}38`;
  }

  submitCreate(event) {
    if (!this.hasCreateBoxTarget || this.createBoxTarget.classList.contains("hidden")) return;
    event.preventDefault();
    if (this.hasCreateButtonTarget) {
      this.createButtonTarget.click();
    } else if (this.createBoxTarget.tagName === "FORM") {
      this.createBoxTarget.requestSubmit();
    }
  }
}
