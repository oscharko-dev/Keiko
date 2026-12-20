(() => {
  "use strict";
  const { get } = window.reference;
  const root = document.documentElement;
  const groups = Array.from(document.querySelectorAll("section")).filter(
    (section) => section instanceof window.HTMLElement && section.dataset.group !== undefined,
  );
  const search = get("#search-tokens", window.HTMLInputElement);
  const availability = get("#availability", window.HTMLSelectElement);
  /** @param {HTMLElement} token */
  function availabilityOf(token) {
    if (token.dataset.referenceOnly !== undefined) return "reference";
    if (token.dataset.componentOnly !== undefined) return "component";
    return "product";
  }
  function filter() {
    const query = search.value.trim().toLowerCase();
    let matches = 0;
    for (const group of groups) {
      const entire = Array.from(group.querySelectorAll("h2, p")).some((node) =>
        node.textContent.toLowerCase().replaceAll(/\s+/gu, " ").includes(query),
      );
      let count = 0;
      for (const token of group.querySelectorAll("code")) {
        const source = availabilityOf(token);
        token.hidden =
          (availability.value !== "all" && availability.value !== source) ||
          (!entire && !token.textContent.includes(query));
        if (!token.hidden) count++;
      }
      group.hidden = count === 0;
      matches += count;
    }
    get("#found", window.HTMLOutputElement).textContent =
      matches === 1 ? "1 token" : matches + " tokens";
  }
  function update() {
    const style = getComputedStyle(root);
    for (const token of document.querySelectorAll("code")) {
      const value = style.getPropertyValue(token.textContent).trim();
      token.dataset.value = value || "Set on the component";
      if (window.CSS.supports("color", value)) token.style.setProperty("--sample", value);
    }
  }
  function checkContrast() {
    /** @type {string[]} */
    const failures = [];
    /** @type {Array<[string, number]>} */
    const pairs = [
      ["text-primary", 4.5],
      ["text-secondary", 4.5],
      ["feedback-hint", 4.5],
      ["control-focus", 3],
      ["control-edge", 3],
      ["feedback-warning", 3],
      ["feedback-success", 3],
      ["feedback-danger", 3],
    ];
    const materials = [
      "background-primary",
      "surface-primary",
      "surface-secondary",
      "surface-inset",
    ];
    const cases = pairs.flatMap(([ink, min]) => materials.map((fill) => ({ ink, fill, min })));
    cases.push(
      { ink: "button-primary-text", fill: "button-primary-surface", min: 4.5 },
      { ink: "accent-solid-ink", fill: "button-primary-surface-hover", min: 4.5 },
    );
    const results = window.KeikoA11y.measureBatch(
      cases.map(({ ink, fill, min }) => ({
        fg: "var(--" + ink + ")",
        bg: "var(--" + fill + ")",
        min,
      })),
    );
    results.forEach((result, index) => {
      const { ink, fill } = cases[index];
      if (!result.pass) failures.push(ink + " on " + fill);
    });
    const checks = cases.length * window.KeikoA11y.MODES.length;
    get("#measurement", window.HTMLParagraphElement).textContent = failures.length
      ? "Needs review · " + failures.join(", ")
      : checks +
        " checks passed in light, dark and both high contrast modes. Primary buttons at rest and on hover, secondary text and hints meet 4.5:1. Control edges, focus and status glyphs meet 3:1 across canvas, card, nested and inset surfaces.";
    return failures;
  }
  availability.addEventListener("change", filter);
  search.addEventListener("input", filter);
  filter();
  window.referenceContrastFailures = checkContrast();
  update();
  new window.MutationObserver(update).observe(root, {
    attributes: true,
    attributeFilter: ["data-theme", "data-hc"],
  });
  window.matchMedia("(prefers-contrast: more)").addEventListener("change", update);
})();
