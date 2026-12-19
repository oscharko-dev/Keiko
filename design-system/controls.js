(() => {
  "use strict";
  const { get } = window.reference;
  const density = get("#density", window.HTMLInputElement);
  density.addEventListener("change", () => {
    document.documentElement.dataset.density = density.checked ? "compact" : "comfortable";
  });
  const input = get("#sample-name", window.HTMLInputElement);
  const field = get("#field-note", window.HTMLOutputElement);
  const initial = field.textContent;
  const hasName = () => input.value.trim().length > 0;
  const reset = () => {
    input.removeAttribute("aria-invalid");
    window.reference.announce(field, initial);
  };
  get("#sample-form", window.HTMLFormElement).addEventListener("submit", (event) => {
    event.preventDefault();
    if (hasName()) {
      input.removeAttribute("aria-invalid");
      window.reference.announce(field, "Pod created in this example.", "ok", "success");
    } else {
      input.setAttribute("aria-invalid", "true");
      window.reference.announce(field, "Enter a name to create the Pod.", "todo", "alert");
      input.focus();
    }
  });
  input.addEventListener("input", () => {
    if (input.hasAttribute("aria-invalid") && !hasName()) return;
    if (field.textContent !== initial) reset();
  });
  get("#sample-form", window.HTMLFormElement).addEventListener("reset", reset);

  const items = get("#items", window.HTMLDivElement);
  const filter = get("#filter", window.HTMLInputElement);
  const summary = get("#result", window.HTMLOutputElement);
  const rows = get("tbody", window.HTMLTableSectionElement, items).rows;
  const entries = items.querySelectorAll("li");
  function draw() {
    const query = filter.value.trim().toLowerCase();
    const isTable = get("#view", window.HTMLSelectElement).value === "Table";
    let count = 0;
    Array.from(rows).forEach((row, index) => {
      const show = row.cells[0].textContent.toLowerCase().includes(query);
      row.hidden = !show;
      entries[index].hidden = !show;
      if (show) count++;
    });
    get("table", window.HTMLTableElement, items).hidden = !isTable;
    get("ul", window.HTMLUListElement, items).hidden = isTable;
    items.hidden = count === 0;
    get("#clear", window.HTMLButtonElement).disabled = !filter.value;
    report(count);
  }
  /** @param {number} count */
  function report(count) {
    const state = get("#refresh", window.HTMLSelectElement).value;
    items.setAttribute("aria-busy", String(state === "Loading"));
    get("#retry", window.HTMLButtonElement).hidden = state !== "Failed";
    const empty = "No matches. Clear the filter to see all Pods.";
    if (state === "Failed")
      window.reference.announce(
        summary,
        "Refresh failed. " + (count ? "Showing saved results." : empty),
        "failed",
        "error",
      );
    else if (state === "Loading")
      window.reference.announce(
        summary,
        count ? "Refreshing saved results." : "Refreshing. " + empty,
        "",
        "clock",
      );
    else if (count === 0) window.reference.announce(summary, empty);
    else window.reference.announce(summary, count === 1 ? "1 Pod" : count + " Pods");
  }
  get("#clear", window.HTMLButtonElement).addEventListener("click", () => {
    filter.value = "";
    filter.focus();
    draw();
  });
  get("#retry", window.HTMLButtonElement).addEventListener("click", () => {
    get("#refresh", window.HTMLSelectElement).value = "Ready";
    get("#refresh", window.HTMLSelectElement).focus();
    draw();
  });
  filter.addEventListener("input", draw);
  get("#view", window.HTMLSelectElement).addEventListener("change", draw);
  get("#refresh", window.HTMLSelectElement).addEventListener("change", draw);
  draw();
})();
