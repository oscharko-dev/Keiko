(() => {
  "use strict";
  const { get } = window.reference;
  const win = get("#gwWin", window.HTMLDivElement);
  const diff = get(".gw-diff", window.HTMLElement, win);
  const details = get(".gw-cdetail", window.HTMLElement, win);
  const card = get("#gw-explanation", window.HTMLDivElement, win);
  const explain = get(".gw-explain", window.HTMLButtonElement, win);
  const switches = document.querySelectorAll(".gw-states button, .gw-tab");

  /** @param {string} selector
   * @param {ParentNode} [parent] */
  function part(selector, parent = win) {
    return get(selector, window.HTMLElement, parent);
  }

  /** @param {Element} el
   * @param {string} key */
  function value(el, key) {
    const text = el.getAttribute("data-" + key);
    if (!text) throw new Error("Missing Git example field " + key);
    return text;
  }

  /** @param {Element} el */
  function viewOf(el) {
    return (el instanceof window.HTMLElement ? el.dataset.go : undefined) ?? value(el, "tab");
  }

  /** @param {string} tab */
  function setTab(tab) {
    win.dataset.state = tab;
    switches.forEach((button) => {
      const active = viewOf(button) === tab;
      button.classList.toggle("on", active);
      button.setAttribute("aria-pressed", String(active));
    });
    for (const section of win.querySelectorAll("[data-when]")) {
      const visible = value(section, "when").split(" ").includes(tab);
      section.toggleAttribute("hidden", !visible);
    }
    diff.scrollTop = 0;
    details.scrollTop = 0;
  }

  /** @param {boolean} open */
  function showExplanation(open) {
    card.hidden = !open;
    explain.setAttribute("aria-expanded", String(open));
  }

  /** @param {Element} row */
  function isStaged(row) {
    return row.querySelector(".gw-stagebox.on") !== null;
  }

  /** @param {HTMLElement} row */
  function showFile(row) {
    const name = part(".gw-fname", row).textContent;
    const staged = isStaged(row);
    const head = part(".gw-commitrow:has(.gw-head-pill) .hash").textContent;
    const patch = get("#" + value(row, "patch"), window.HTMLTemplateElement, win);
    part(".gw-path span").textContent = part(".gw-fdir", row).textContent;
    part(".gw-path b").textContent = name;
    part(".gw-scope").textContent = staged
      ? "Staged · HEAD " + head + " → index"
      : "Unstaged · index → working tree · HEAD " + head;
    diff.replaceChildren(document.importNode(patch.content, true));
    diff.scrollTop = 0;
    part(".bd", card).textContent = value(row, "explanation");
    part(".gw-location", card).textContent = name + " · L" + value(row, "line");
    showExplanation(false);
  }

  /** @param {HTMLElement} row */
  function showCommit(row) {
    part(".ttl", details).textContent = part(".gw-cmsg", row).textContent;
    part(".nm", details).textContent = part(".gw-author", row).textContent;
    part(".gw-date", details).textContent = part(".gw-time", row).textContent;
    part(".gw-hashchip", details).textContent = part(".hash", row).textContent;
    part(".gw-sha", details).textContent = value(row, "sha");
    part(".gw-parents", details).textContent = value(row, "parents");
    part(".gw-count-files", details).textContent = value(row, "count");
    part(".gw-refs", details).textContent = row.querySelector(".gw-head-pill")
      ? "HEAD → " + part("#gw-branch").textContent
      : "None";
    details.scrollTop = 0;
  }

  /** @param {string} selector
   * @param {(row: HTMLElement) => void} render */
  function bindSelection(selector, render) {
    const rows = Array.from(win.querySelectorAll(selector), (el) => {
      if (!(el instanceof window.HTMLButtonElement)) throw new Error("Missing Git row control");
      return el;
    });
    /** @param {HTMLButtonElement} selected */
    function select(selected) {
      for (const row of rows) {
        row.classList.toggle("sel", row === selected);
        if (row === selected) row.setAttribute("aria-current", "true");
        else row.removeAttribute("aria-current");
      }
      render(selected);
    }
    rows.forEach((row, index) => {
      row.addEventListener("click", () => select(row));
      row.addEventListener("keydown", (event) => {
        const positions = new Map([
          ["ArrowDown", index + 1],
          ["ArrowUp", index - 1],
          ["Home", 0],
          ["End", rows.length - 1],
        ]);
        const next = positions.get(event.key);
        if (next === undefined) return;
        event.preventDefault();
        rows[next]?.focus();
      });
    });
    select(get(selector + ".sel", window.HTMLButtonElement, win));
  }

  function readPatch() {
    diff.focus({ preventScroll: true });
    diff.scrollTop = 0;
    part(".gw-diffhdr").scrollIntoView({ block: "start" });
    const firstLine = part(".gw-code", diff).getBoundingClientRect();
    const pane = diff.getBoundingClientRect();
    const clippedPage = diff.scrollHeight > diff.clientHeight && pane.bottom > window.innerHeight;
    if (clippedPage || firstLine.top < 0 || firstLine.bottom > window.innerHeight)
      diff.scrollIntoView({ block: "start" });
  }

  function returnToFile() {
    part('.gw-file[aria-current="true"]').focus();
  }

  const changeNames = new Map([
    ["M", "modified"],
    ["A", "added"],
    ["D", "deleted"],
    ["R", "renamed"],
  ]);
  for (const row of win.querySelectorAll(".gw-file")) {
    if (!(row instanceof window.HTMLButtonElement)) throw new Error("Missing file control");
    const status = part(".gw-status", row);
    const change = changeNames.get(status.textContent);
    if (!change) throw new Error("Missing Git change type");
    const spoken = document.createElement("span");
    spoken.className = "gw-spoken";
    spoken.textContent = (isStaged(row) ? ", staged, " : ", unstaged, ") + change;
    row.append(spoken);
    part(".gw-stagebox", row).setAttribute("aria-hidden", "true");
    status.setAttribute("aria-hidden", "true");
    row.setAttribute("aria-keyshortcuts", "ArrowRight");
    row.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowRight") return;
      event.preventDefault();
      if (row.getAttribute("aria-current") !== "true") row.click();
      readPatch();
    });
  }
  part(".gw-jump").addEventListener("click", readPatch);
  part(".gw-back").addEventListener("click", returnToFile);
  diff.addEventListener("keydown", (event) => {
    if (event.key === "Escape") returnToFile();
  });

  for (const row of win.querySelectorAll(".gw-commitrow")) {
    part(".hash", row).textContent = value(row, "sha").slice(0, 7);
  }
  switches.forEach((button) => button.addEventListener("click", () => setTab(viewOf(button))));
  bindSelection(".gw-commitrow", showCommit);
  bindSelection(".gw-file", showFile);
  showExplanation(true);
  explain.addEventListener("click", () => showExplanation(card.hasAttribute("hidden")));
  part(".gw-close", card).addEventListener("click", () => {
    showExplanation(false);
    explain.focus();
  });
  setTab("changes");
})();
