// Guide panels and file actions operate entirely on local examples.
(() => {
  const { get } = window.reference;
  /** @param {string} selector */
  const buttons = (selector) =>
    Array.from(document.querySelectorAll(selector), (node) => {
      if (!(node instanceof window.HTMLButtonElement))
        throw new Error("Missing button in " + selector);
      return node;
    });

  /** @param {HTMLButtonElement[]} items @param {number} index
   * @param {KeyboardEvent} event @param {"horizontal" | "vertical"} axis */
  function move(items, index, event, axis) {
    const horizontal = axis === "horizontal";
    switch (event.key) {
      case "Home":
        return items[0];
      case "End":
        return items.at(-1);
      case horizontal ? "ArrowRight" : "ArrowDown":
        return items[(index + 1) % items.length];
      case horizontal ? "ArrowLeft" : "ArrowUp":
        return items.at(index - 1);
      default:
        return undefined;
    }
  }

  function mountTabs() {
    const tabs = buttons("#utabs [role=tab]");
    const panels = tabs.map((tab) =>
      get("#" + tab.getAttribute("aria-controls"), window.HTMLDivElement),
    );
    /** @param {HTMLButtonElement} active */
    function show(active) {
      tabs.forEach((tab, index) => {
        tab.setAttribute("aria-selected", String(tab === active));
        tab.tabIndex = tab === active ? 0 : -1;
        panels[index].hidden = tab !== active;
      });
      active.focus();
    }
    tabs.forEach((tab, index) => {
      tab.addEventListener("click", () => show(tab));
      tab.addEventListener("keydown", (event) => {
        const next = move(tabs, index, event, "horizontal");
        if (!next) return;
        event.preventDefault();
        show(next);
      });
    });
  }

  function mountPager() {
    const items = buttons("#pager button");
    const previous = items[0];
    const last = items.at(-1);
    if (!last) throw new Error("Pager needs a next button");
    const next = last;
    const pages = items.slice(1, -1);
    const results = Array.from(get("#page-results", window.HTMLDivElement).children);
    const status = get("#page-result", window.HTMLOutputElement);
    const counts = results.map((list) => list.childElementCount);
    const total = counts.reduce((sum, n) => sum + n, 0);
    let current = 0;
    /** @param {number} index */
    function show(index) {
      const focused = document.activeElement;
      current = index;
      pages.forEach((button, i) => {
        if (i === index) button.setAttribute("aria-current", "page");
        else button.removeAttribute("aria-current");
        results[i].toggleAttribute("hidden", i !== index);
      });
      previous.disabled = !index;
      next.disabled = index === pages.length - 1;
      const start = counts.slice(0, index).reduce((sum, n) => sum + n, 0);
      status.textContent =
        "Page " +
        (index + 1) +
        " of " +
        pages.length +
        " · Guides " +
        (start + 1) +
        "–" +
        (start + counts[index]) +
        " of " +
        total;
      if (focused instanceof window.HTMLButtonElement && focused.disabled) pages[index].focus();
    }
    previous.addEventListener("click", () => show(current - 1));
    next.addEventListener("click", () => show(current + 1));
    pages.forEach((page, index) => page.addEventListener("click", () => show(index)));
  }

  function mountActions() {
    const trigger = get("#open-actions", window.HTMLButtonElement);
    const menu = get("#ctxmenu", window.HTMLDivElement);
    const status = get("#action-result", window.HTMLOutputElement);
    const items = buttons("#ctxmenu [role=menuitem]");
    const results = [
      "plan.md · Check the export format before release.",
      "docs/plan.md",
      "plan.md · Markdown document",
    ];
    function close(restore = false) {
      trigger.setAttribute("aria-expanded", "false");
      menu.hidden = true;
      if (restore) trigger.focus();
    }
    function open(index = 0) {
      trigger.setAttribute("aria-expanded", "true");
      menu.hidden = false;
      items[index].focus();
    }
    trigger.addEventListener("click", () => (menu.hidden ? open() : close(true)));
    trigger.addEventListener("keydown", (event) => {
      if (!["ArrowDown", "ArrowUp"].includes(event.key)) return;
      event.preventDefault();
      open(event.key === "ArrowUp" ? items.length - 1 : 0);
    });
    items.forEach((item, index) => {
      item.addEventListener("focus", () => {
        for (const entry of items) entry.tabIndex = entry === item ? 0 : -1;
      });
      item.addEventListener("click", () => {
        status.textContent = results[index];
        close(true);
      });
      item.addEventListener("keydown", (event) => {
        if (event.key === "Tab" && event.shiftKey) {
          event.preventDefault();
          close(true);
          return;
        }
        const target = move(items, index, event, "vertical");
        if (!target && event.key !== "Escape") return;
        event.preventDefault();
        if (target) target.focus();
        else close(true);
      });
    });
    /** @param {Event} event */
    function dismiss(event) {
      if (
        menu.hidden ||
        !(event.target instanceof window.Node) ||
        menu.contains(event.target) ||
        trigger.contains(event.target)
      )
        return;
      close();
    }
    // Keep the link below this in-flow menu in place through click. Touch
    // browsers can dispatch the focus change *after* pointerup.
    let pointing = false;
    document.addEventListener("pointerdown", () => {
      pointing = true;
    });
    document.addEventListener(
      "keydown",
      () => {
        pointing = false;
      },
      true,
    );
    document.addEventListener("pointercancel", () => {
      pointing = false;
    });
    document.addEventListener("focusin", (event) => {
      if (!pointing) dismiss(event);
    });
    document.addEventListener("click", (event) => {
      pointing = false;
      dismiss(event);
    });
  }

  mountTabs();
  mountPager();
  mountActions();
})();
