/** @template {keyof HTMLElementTagNameMap} Tag
 * @param {Tag} tag @param {string} part */
function selectPart(tag, part) {
  const node = document.createElement(tag);
  node.className = "c-keiko-select-" + part;
  return node;
}

/** @param {string} key @param {boolean} typing */
function ownsSelectNavigation(key, typing) {
  return ["ArrowUp", "ArrowDown"].includes(key) || (!typing && ["Home", "End"].includes(key));
}

/** @param {"check" | "chevron"} name */
function selectIcon(name) {
  const icon = selectPart("span", name);
  icon.setAttribute("aria-hidden", "true");
  icon.innerHTML = window.LiftGlyph.svg(name, 16);
  return icon;
}

/** @param {HTMLElement} source @param {string} id */
function selectOptionRow(source, id) {
  const row = selectPart("div", "option");
  const description = source.querySelector("[data-description]")?.textContent?.trim() ?? "";
  const content = source.cloneNode(true);
  if (!(content instanceof window.HTMLElement)) throw new Error("Invalid select option");
  content.querySelector("[data-description]")?.remove();
  const label = content.textContent.trim();
  const value = source.dataset.option ?? label;
  const disabled = source.dataset.disabled !== undefined;
  row.id = id;
  row.dataset.value = value;
  row.setAttribute("role", "option");
  row.setAttribute("aria-label", label);
  if (disabled) row.setAttribute("aria-disabled", "true");
  const copy = selectPart("span", "copy");
  copy.append(label);
  if (description) {
    const hint = selectPart("span", "description");
    hint.id = id + "-description";
    hint.textContent = description;
    row.setAttribute("aria-describedby", hint.id);
    copy.append(hint);
  }
  row.append(copy, selectIcon("check"));
  return { row, value, label, description, disabled };
}

/** @typedef {ReturnType<typeof selectOptionRow>} ReferenceOption */
class ReferenceSelect extends window.HTMLElement {
  static observedAttributes = [
    "disabled",
    "aria-busy",
    "aria-label",
    "aria-labelledby",
    "aria-describedby",
  ];
  static sequence = 0;
  /** @type {ReferenceSelect | undefined} */
  static expanded;

  #id = "reference-select-" + ++ReferenceSelect.sequence;
  #trigger = selectPart("button", "trigger");
  #copy = selectPart("span", "copy");
  #visibleValue = selectPart("span", "copy");
  #popup = selectPart("div", "popup");
  #list = selectPart("div", "list");
  #search = selectPart("input", "search");
  #empty = selectPart("p", "empty");
  /** @type {ReferenceOption[]} */
  #options = [];
  /** @type {ReferenceOption | undefined} */
  #active;
  /** @type {ReferenceOption | undefined} */
  #selected;
  /** @type {AbortController | undefined} */
  #listeners;

  get value() {
    return this.#selected?.value ?? "";
  }

  set value(value) {
    this.#selected = this.#options.find((option) => option.value === value);
    this.#renderSelection();
  }
  get selectedLabel() {
    return this.#selected?.label ?? "";
  }

  /** @param {FocusOptions} [options] */
  focus(options) {
    this.#trigger.focus(options);
  }

  connectedCallback() {
    if (this.#trigger.parentElement) return;
    this.#list.id = this.#id + "-options";
    this.#list.tabIndex = -1;
    this.#list.setAttribute("role", "listbox");
    this.#list.setAttribute("aria-labelledby", this.id ? this.id + "-trigger" : this.#id);
    this.#mountOptions(this, this.#list);
    this.#trigger.type = "button";
    this.#trigger.classList.add("c-field");
    this.#trigger.id = this.id ? this.id + "-trigger" : this.#id;
    this.#visibleValue.id = this.#id + "-value";
    this.#copy.classList.add("c-keiko-select-measure");
    this.#copy.append(this.#visibleValue);
    this.#reserveOptionSpace();
    this.#trigger.setAttribute("aria-expanded", "false");
    this.#trigger.setAttribute("aria-haspopup", "listbox");
    this.#trigger.setAttribute("aria-controls", this.#list.id);
    this.#trigger.append(this.#copy, selectIcon("chevron"));
    this.#popup.setAttribute("popover", "manual");
    this.#setupSearch();
    this.#popup.append(this.#search, this.#list, this.#empty);
    this.replaceChildren(this.#trigger, this.#popup);
    this.#updateTrigger();
    this.#renderSelection();
    this.#trigger.addEventListener("click", () => {
      if (this.#listeners) this.#close(true);
      else this.#open();
    });
    this.#trigger.addEventListener("keydown", (event) => this.#triggerKey(event));
    this.#popup.addEventListener("mousedown", (event) => {
      if (event.target !== this.#search) event.preventDefault();
    });
    this.#popup.addEventListener("keydown", (event) => this.#popupKey(event));
  }

  disconnectedCallback() {
    this.#close(false);
  }

  attributeChangedCallback() {
    this.#updateTrigger();
  }

  #updateTrigger() {
    this.#trigger.disabled = this.hasAttribute("disabled");
    const busy = this.getAttribute("aria-busy") === "true";
    if (busy) this.#trigger.setAttribute("aria-disabled", "true");
    else this.#trigger.removeAttribute("aria-disabled");
    this.#trigger.setAttribute("aria-busy", String(busy));
    this.#nameTrigger();
    if (busy || this.#trigger.disabled) this.#close(busy);
  }

  #nameTrigger() {
    const field = this.getAttribute("aria-label");
    const value = this.#selected?.label ?? this.dataset.placeholder;
    const labelled = this.getAttribute("aria-labelledby");
    if (labelled)
      this.#trigger.setAttribute("aria-labelledby", labelled + " " + this.#visibleValue.id);
    else this.#trigger.removeAttribute("aria-labelledby");
    if (field) this.#trigger.setAttribute("aria-label", [field, value].filter(Boolean).join(": "));
    else this.#trigger.removeAttribute("aria-label");
    const help = this.getAttribute("aria-describedby");
    if (help) this.#trigger.setAttribute("aria-describedby", help);
    else this.#trigger.removeAttribute("aria-describedby");
  }

  /** @param {Element} root @param {HTMLElement} target */
  #mountOptions(root, target) {
    for (const child of root.children) {
      if (!(child instanceof window.HTMLElement)) continue;
      const group = child.dataset.group;
      if (group !== undefined) {
        this.#mountGroup(child, target, group);
        continue;
      }
      if (child.dataset.option === undefined) continue;
      const option = selectOptionRow(child, this.#id + "-" + this.#options.length);
      this.#options.push(option);
      if (child.dataset.selected !== undefined || (!this.#selected && !option.disabled)) {
        this.#selected = option;
      }
      option.row.addEventListener("pointermove", () => this.#activate(option, false));
      option.row.addEventListener("click", () => this.#choose(option));
      target.append(option.row);
    }
  }

  /** @param {HTMLElement} source @param {HTMLElement} target @param {string} name */
  #mountGroup(source, target, name) {
    const group = selectPart("div", "group");
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", name);
    const heading = selectPart("p", "group-label");
    heading.setAttribute("aria-hidden", "true");
    heading.textContent = name;
    group.append(heading);
    target.append(group);
    this.#mountOptions(source, group);
  }

  #setupSearch() {
    const label = this.dataset.search;
    this.#search.type = "text";
    this.#search.classList.add("c-field");
    this.#search.hidden = label === undefined;
    this.#search.setAttribute("role", "combobox");
    this.#search.setAttribute("aria-expanded", "false");
    this.#search.setAttribute("aria-controls", this.#list.id);
    if (label !== undefined) {
      this.#search.placeholder = label;
      this.#search.setAttribute("aria-label", label);
    }
    this.#empty.hidden = true;
    this.#empty.setAttribute("role", "status");
    this.#search.addEventListener("input", () => {
      this.#filter();
      this.#activate(this.#eligible()[0]);
      this.#place();
    });
  }

  #reserveOptionSpace() {
    for (const option of this.#options) {
      const sample = selectPart("span", "copy");
      sample.setAttribute("aria-hidden", "true");
      sample.classList.add("c-keiko-select-measure-sample");
      this.#renderValue(sample, option.label, option.description);
      this.#copy.append(sample);
    }
  }

  /** @param {HTMLElement} target @param {string} label @param {string} [description] */
  #renderValue(target, label, description) {
    target.replaceChildren(label);
    if (description && this.dataset.compact === undefined) {
      const hint = selectPart("span", "description");
      hint.textContent = description;
      target.append(hint);
    }
  }

  #renderSelection() {
    const label = this.#selected?.label ?? this.dataset.placeholder ?? "";
    this.#renderValue(this.#visibleValue, label, this.#selected?.description);
    this.#nameTrigger();
    for (const option of this.#options) {
      option.row.setAttribute("aria-selected", String(option === this.#selected));
    }
  }

  #emptyLabel() {
    const authored = this.dataset.empty;
    if (authored !== undefined) return authored;
    const lang = this.closest("[lang]")?.getAttribute("lang") ?? document.documentElement.lang;
    return lang.toLowerCase().split("-", 1)[0] === "de" ? "Keine Treffer" : "No matches";
  }

  #filter() {
    const query = this.#search.value.trim().toLocaleLowerCase();
    for (const option of this.#options) {
      option.row.hidden = !option.label.toLocaleLowerCase().includes(query);
    }
    for (const group of this.#list.querySelectorAll(".c-keiko-select-group")) {
      group.toggleAttribute("hidden", !group.querySelector('[role="option"]:not([hidden])'));
    }
    const empty =
      !this.#search.hidden && query !== "" && this.#options.every(({ row }) => row.hidden);
    this.#list.hidden = empty;
    this.#empty.hidden = !empty;
    this.#empty.textContent = empty ? this.#emptyLabel() : "";
  }

  #eligible() {
    return this.#options.filter((option) => !option.disabled && !option.row.hidden);
  }

  /** @param {ReferenceOption} [option] @param {boolean} [scroll] */
  #activate(option, scroll = true) {
    if (option?.disabled) return;
    if (this.#active) delete this.#active.row.dataset.active;
    this.#active = option;
    if (option) option.row.dataset.active = "";
    for (const control of [this.#list, this.#search]) {
      if (option) control.setAttribute("aria-activedescendant", option.row.id);
      else control.removeAttribute("aria-activedescendant");
    }
    if (scroll && option) this.#scrollIntoList(option);
  }

  /** @param {ReferenceOption} option */
  #scrollIntoList(option) {
    const item = option.row.getBoundingClientRect();
    const bounds = this.#list.getBoundingClientRect();
    if (item.top < bounds.top) this.#list.scrollTop -= bounds.top - item.top;
    if (item.bottom > bounds.bottom) this.#list.scrollTop += item.bottom - bounds.bottom;
  }

  /** @param {ReferenceOption} [option] */
  #open(option) {
    if (this.#trigger.disabled || this.#trigger.getAttribute("aria-disabled") === "true") return;
    if (this.#listeners) return;
    const previous = ReferenceSelect.expanded;
    if (previous) previous.#close(false);
    ReferenceSelect.expanded = this;
    this.#search.value = "";
    this.#filter();
    this.#trigger.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
    this.#popup.showPopover();
    this.#trigger.setAttribute("aria-expanded", "true");
    this.#search.setAttribute("aria-expanded", "true");
    this.#observeDismissal();
    this.#place();
    if (!this.#listeners) return;
    (this.#search.hidden ? this.#list : this.#search).focus({ preventScroll: true });
    const options = this.#eligible();
    this.#activate(option ?? options.find((item) => item === this.#selected) ?? options[0]);
  }

  #observeDismissal() {
    this.#listeners = new window.AbortController();
    const { signal } = this.#listeners;
    document.addEventListener(
      "pointerdown",
      (event) => {
        if (event.target instanceof window.Node && !this.contains(event.target)) this.#close(false);
      },
      { signal },
    );
    window.addEventListener("resize", () => this.#place(), { signal });
    window.addEventListener(
      "scroll",
      (event) => {
        if (event.target instanceof window.Node && !this.#popup.contains(event.target))
          this.#place();
      },
      { signal, capture: true },
    );
  }

  #place() {
    const anchor = this.#trigger.getBoundingClientRect();
    const viewport = document.documentElement;
    const inset = Number.parseFloat(getComputedStyle(this.#popup).paddingTop);
    if (anchor.bottom < 0 || anchor.top > viewport.clientHeight) {
      this.#close(false);
      return;
    }
    const above = Math.max(0, anchor.top - 2 * inset);
    const below = Math.max(0, viewport.clientHeight - anchor.bottom - 2 * inset);
    this.#popup.style.minWidth = Math.min(anchor.width, viewport.clientWidth - 2 * inset) + "px";
    const fullHeight = this.#popup.scrollHeight + this.#list.scrollHeight - this.#list.clientHeight;
    const up = fullHeight > below && above > below;
    const available = up ? above : below;
    this.#popup.style.maxHeight = Math.min(available, viewport.clientHeight / 2) + "px";
    const bounds = this.#popup.getBoundingClientRect();
    const left = Math.max(
      inset,
      Math.min(anchor.left, viewport.clientWidth - bounds.width - inset),
    );
    this.#popup.style.left = left + "px";
    this.#popup.style.top =
      (up ? anchor.top - bounds.height - inset : anchor.bottom + inset) + "px";
  }

  /** @param {boolean} restore */
  #close(restore) {
    if (!this.#listeners) return;
    this.#listeners.abort();
    this.#listeners = undefined;
    ReferenceSelect.expanded = undefined;
    this.#popup.hidePopover();
    this.#trigger.setAttribute("aria-expanded", "false");
    this.#search.setAttribute("aria-expanded", "false");
    this.#activate(undefined);
    if (restore) this.focus({ preventScroll: true });
  }

  /** @param {ReferenceOption | undefined} option */
  #choose(option) {
    if (!option || option.disabled) return;
    const changed = this.#selected !== option;
    this.#selected = option;
    this.#renderSelection();
    this.#close(true);
    if (changed) this.dispatchEvent(new window.Event("change", { bubbles: true }));
  }

  /** @param {string} key @param {ReferenceOption | undefined} from */
  #letter(key, from) {
    // A closed select has no filter: the last search is cleared when it opens.
    const options = this.#listeners
      ? this.#eligible()
      : this.#options.filter((option) => !option.disabled);
    const index = from ? options.indexOf(from) : -1;
    const order = [...options.slice(index + 1), ...options.slice(0, index + 1)];
    return order.find((option) =>
      option.label.toLocaleLowerCase().startsWith(key.toLocaleLowerCase()),
    );
  }

  /** @param {KeyboardEvent} event */
  #triggerKey(event) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      this.#open();
    } else if (event.key.length === 1 && event.key !== " ") {
      const target = this.#letter(event.key, this.#selected);
      if (target) {
        event.preventDefault();
        this.#open(target);
      }
    }
  }

  /** @param {number} offset */
  #adjacentOption(offset) {
    const options = this.#eligible();
    const current = this.#active ? options.indexOf(this.#active) : -1;
    const start = current < 0 && offset < 0 ? 0 : current;
    return options[(start + offset + options.length) % options.length];
  }

  /** @param {string} key @param {boolean} typing */
  #nextOption(key, typing) {
    if (key === "ArrowUp") return this.#adjacentOption(-1);
    if (key === "ArrowDown") return this.#adjacentOption(1);
    if (typing) return undefined;
    if (key === "Home") return this.#eligible()[0];
    if (key === "End") return this.#eligible().at(-1);
    return key.length === 1 ? this.#letter(key, this.#active) : undefined;
  }

  /** @param {KeyboardEvent} event */
  #consumePopupKey(event) {
    const { key } = event;
    if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
    const typing = event.target === this.#search;
    if (key === "Enter" || (!typing && key === " ")) {
      event.preventDefault();
      this.#choose(this.#active);
      return;
    }
    const option = this.#nextOption(key, typing);
    if (option || ownsSelectNavigation(key, typing)) {
      event.preventDefault();
      this.#activate(option);
    }
  }

  /** @param {KeyboardEvent} event */
  #popupKey(event) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      this.#close(true);
      return;
    }
    if (event.key === "Tab") {
      // Start the browser's normal focus movement from the trigger.
      this.#close(true);
      return;
    }
    this.#consumePopupKey(event);
  }
}

window.ReferenceSelect = ReferenceSelect;
window.customElements.define("keiko-select", ReferenceSelect);
