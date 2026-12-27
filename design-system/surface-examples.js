/* Each preview owns its state. Keep the picker outside the changing result. */
(() => {
  "use strict";
  const { get, feedback } = window.reference;
  const template = get("#preview", window.HTMLTemplateElement);
  /** @param {Element} figure */
  function mount(figure) {
    if (!(figure instanceof window.HTMLElement)) return;
    const messages = figure.dataset;
    const heading = get("figcaption", window.HTMLElement, figure);
    const title = heading.textContent.trim();
    const result = get("[data-result]", window.HTMLElement, figure);
    const parts = document.importNode(template.content, true);
    const controls = get(".row.key", window.HTMLDivElement, parts);
    const label = get("label", window.HTMLLabelElement, controls);
    const picker = get("keiko-select", window.ReferenceSelect, parts);
    const status = get("output", window.HTMLOutputElement, parts);
    const failure = get('[role="alert"]', window.HTMLDivElement, parts);
    picker.setAttribute("aria-label", "Preview · " + title);
    picker.id = "preview-" + figure.closest("details")?.id;
    label.htmlFor = picker.id + "-trigger";
    heading.append(controls);
    figure.append(parts);
    function show() {
      const state = picker.value;
      const message = messages[state];
      if (!message) throw new Error("Missing preview for " + title);
      result.hidden = state === "empty";
      for (const fragment of result.querySelectorAll("[data-states]")) {
        fragment.toggleAttribute(
          "hidden",
          !(
            fragment instanceof window.HTMLElement &&
            fragment.dataset.states?.split(" ").includes(state)
          ),
        );
      }
      result.setAttribute("aria-busy", String(state === "loading"));
      if (state === "failed") feedback(status, failure, message, "failed", "error");
      else if (state === "ready") feedback(status, failure, message, "ok", "success");
      else feedback(status, failure, message, "", state === "loading" ? "clock" : "info");
    }
    picker.addEventListener("change", show);
    show();
  }
  document.querySelectorAll("figure[data-ready]").forEach(mount);
  function openGuide() {
    const target = document.getElementById(window.location.hash.slice(1));
    if (target instanceof window.HTMLDetailsElement) target.open = true;
  }
  openGuide();
  window.addEventListener("hashchange", openGuide);
  window.addEventListener("pageshow", openGuide);
})();
