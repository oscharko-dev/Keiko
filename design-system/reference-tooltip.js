/* Supplemental help for the reference's icon buttons and truncated labels. */
(() => {
  const selector = "[data-reference-tip]";
  const tip = document.createElement("span");
  tip.id = "reference-help-tooltip";
  tip.className = "c-reference-tooltip";
  tip.setAttribute("role", "tooltip");
  tip.setAttribute("popover", "manual");
  document.body.append(tip);

  /** @type {HTMLElement | undefined} */
  let anchor;
  /** @type {string | null} */
  let description = null;

  /** @param {EventTarget | null} node */
  function getAnchor(node) {
    const target = node instanceof window.Element ? node.closest(selector) : null;
    return target instanceof window.HTMLElement ? target : undefined;
  }

  function dismiss() {
    if (!anchor) return;
    if (description === null) anchor.removeAttribute("aria-describedby");
    else anchor.setAttribute("aria-describedby", description);
    tip.hidePopover();
    anchor = undefined;
    description = null;
  }

  function place() {
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    const root = document.documentElement;
    if (!anchor.isConnected || rect.bottom < 0 || rect.top > root.clientHeight) {
      dismiss();
      return;
    }
    const margin = Number.parseFloat(getComputedStyle(tip).paddingInlineStart);
    tip.style.removeProperty("max-height");
    const natural = tip.getBoundingClientRect();
    const above = Math.max(0, rect.top - margin);
    const below = Math.max(0, root.clientHeight - rect.bottom - margin);
    const up = natural.height <= above || above >= below;
    tip.style.maxHeight = (up ? above : below) + "px";
    const popup = tip.getBoundingClientRect();
    const center = rect.left + (rect.width - popup.width) / 2;
    const left = Math.min(Math.max(margin, center), root.clientWidth - popup.width - margin);
    tip.style.left = Math.max(0, left) + "px";
    tip.style.top = (up ? rect.top - popup.height : rect.bottom) + "px";
  }

  /** @param {HTMLElement} target */
  function helpText(target) {
    return target.dataset.referenceTip === ""
      ? target.getAttribute("aria-label")
      : target.dataset.referenceTip;
  }

  /** @param {HTMLElement} target @param {string} value */
  function renderTip(target, value) {
    if (tip.textContent !== value) tip.textContent = value;
    if (target.getAttribute("aria-label") === value || target.textContent.trim() === value) {
      if (description === null) target.removeAttribute("aria-describedby");
      else target.setAttribute("aria-describedby", description);
    } else {
      target.setAttribute("aria-describedby", [description, tip.id].filter(Boolean).join(" "));
    }
    tip.lang = target.closest("[lang]")?.getAttribute("lang") ?? document.documentElement.lang;
  }

  /** @param {HTMLElement} target */
  function show(target) {
    if (target === anchor) return;
    const value = helpText(target);
    if (!value) return;
    dismiss();
    anchor = target;
    description = target.getAttribute("aria-describedby");
    (target.closest("dialog[open]") ?? document.body).append(tip);
    renderTip(target, value);
    tip.showPopover();
    place();
  }

  /* Locked pages share some specimen renderers with this page. Adopt their
     generated titles only on pages that explicitly load this tooltip. */
  /** @type {WeakMap<Element, string>} */
  const migrated = new WeakMap();

  /** @param {Element} node */
  function adoptTitle(node) {
    if (
      !(
        node instanceof window.HTMLElement ||
        node instanceof window.SVGElement ||
        node instanceof window.MathMLElement
      ) ||
      node.matches("iframe, frame")
    )
      return;
    const value = node.getAttribute("title");
    if (value === null) return;
    const authored = node.dataset.referenceTip;
    const previous = migrated.get(node);
    if (authored === undefined || authored === previous) {
      if (value) {
        migrated.set(node, value);
        node.dataset.referenceTip = value;
      } else if (authored !== undefined) {
        migrated.delete(node);
        delete node.dataset.referenceTip;
      }
    }
    node.removeAttribute("title");
  }

  /* A tip on plain text, such as a shortened heading, has to be reachable without a pointer.
     Text hidden from assistive technology is a visual copy and never takes focus. */
  const focusable = "a[href], button, input, select, textarea, summary, [tabindex]";

  /** @param {Element} node */
  function makeReachable(node) {
    if (!(node instanceof window.HTMLElement) || !node.matches(selector)) return;
    if (node.closest(`${focusable}, [aria-hidden="true"]`) || node.querySelector(focusable)) return;
    node.tabIndex = 0;
  }

  /** @param {Element} root */
  function adoptSubtree(root) {
    adoptTitle(root);
    for (const node of root.querySelectorAll("[title]")) adoptTitle(node);
    makeReachable(root);
    for (const node of root.querySelectorAll(selector)) makeReachable(node);
  }

  /** @param {MutationRecord} record */
  function updateAttribute(record) {
    if (!(record.target instanceof window.Element)) return;
    if (record.attributeName === "title") adoptTitle(record.target);
    if (record.attributeName === "data-reference-tip") makeReachable(record.target);
    if (!anchor || record.target !== anchor || record.attributeName !== "data-reference-tip")
      return;
    const value = helpText(anchor);
    if (!value) {
      dismiss();
      return;
    }
    renderTip(anchor, value);
    place();
  }

  adoptSubtree(document.body);
  const titles = new window.MutationObserver((records) => {
    for (const record of records) {
      if (record.type === "attributes") updateAttribute(record);
      for (const added of record.addedNodes) {
        if (added instanceof window.Element) adoptSubtree(added);
      }
    }
    if (anchor && !anchor.isConnected) dismiss();
  });
  titles.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["title", "data-reference-tip"],
  });

  document.addEventListener("pointerover", (event) => {
    if (event.pointerType === "touch") return;
    const target = getAnchor(event.target);
    if (target && getAnchor(event.relatedTarget) !== target) show(target);
  });
  document.addEventListener("pointerout", (event) => {
    if (!anchor || anchor.matches(":focus-visible")) return;
    if (getAnchor(event.target) !== anchor && event.target !== tip) return;
    if (event.relatedTarget === tip || getAnchor(event.relatedTarget) === anchor) return;
    dismiss();
  });
  document.addEventListener("focusin", (event) => {
    const target = getAnchor(event.target);
    if (target?.matches(":focus-visible")) show(target);
  });
  document.addEventListener("focusout", (event) => {
    if (anchor && event.target === anchor && !anchor.matches(":hover") && !tip.matches(":hover"))
      dismiss();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !anchor || event.defaultPrevented) return;
    event.preventDefault();
    dismiss();
  });
  document.addEventListener("click", (event) => {
    if (getAnchor(event.target) === anchor) dismiss();
  });
  window.addEventListener(
    "scroll",
    (event) => {
      if (event.target !== tip) place();
    },
    { capture: true, passive: true },
  );
  window.addEventListener("resize", place);
})();
