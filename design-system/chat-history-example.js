/* A local conversation history with the same search, selection and recovery as the specimen. */
(() => {
  const { get } = window.reference;
  const root = get("#chat-history", window.HTMLElement);
  const search = get('input[type="search"]', window.HTMLInputElement, root);
  const all = get("#history-select-all", window.HTMLInputElement, root);
  const panel = get("#history-rows", window.HTMLElement, root);
  const change = get("#history-change", window.HTMLOutputElement, root);
  const status = get("#history-status", window.HTMLOutputElement, root);
  const activeTab = get("#history-active", window.HTMLButtonElement, root);
  const deletedTab = get("#history-deleted", window.HTMLButtonElement, root);
  const deleteSelected = get("#history-delete-selected", window.HTMLButtonElement, root);
  const dialog = get("#history-dialog", window.HTMLDialogElement, root);
  const titleField = get("#history-name", window.HTMLInputElement, dialog);
  const save = get("#history-save", window.HTMLButtonElement, dialog);
  const template = get("[data-history-row]", window.HTMLElement, panel).cloneNode(true);
  let deleted = false;
  let rowSequence = 0;
  /** @type {HTMLElement | undefined} */
  let edited;
  /** @type {HTMLElement | undefined} */
  let invoker;

  const rows = () =>
    [...panel.querySelectorAll("[data-history-row]")].filter(
      (row) => row instanceof window.HTMLElement,
    );
  /** @param {HTMLElement} row */
  const checkbox = (row) => get('input[type="checkbox"]', window.HTMLInputElement, row);
  /** @param {HTMLElement} row */
  const rowTitle = (row) => get('[data-history-action="read"]', window.HTMLButtonElement, row);
  const visible = () => rows().filter((row) => !row.hidden);

  function showSelection() {
    const matches = visible();
    const count = matches.filter((row) => checkbox(row).checked).length;
    all.checked = matches.length > 0 && count === matches.length;
    all.indeterminate = count > 0 && count < matches.length;
    all.disabled = deleted || matches.length === 0;
    deleteSelected.disabled = deleted || count === 0;
    deleteSelected.textContent = "Delete selected (" + count + ")";
    for (const row of matches) row.classList.toggle("history-selected", checkbox(row).checked);
  }

  /** @param {HTMLElement} row */
  function renderRow(row) {
    const name = rowTitle(row).textContent.trim();
    const moved = row.dataset.deleted !== undefined;
    const metadata = get("p", window.HTMLParagraphElement, row);
    if (!metadata.id) metadata.id = "history-chat-context-" + ++rowSequence;
    for (const control of row.querySelectorAll("button, input")) {
      control.setAttribute("aria-describedby", metadata.id);
    }
    checkbox(row).setAttribute("aria-label", "Select " + name);
    const label = checkbox(row).closest("label");
    if (label) label.hidden = moved;
    const rename = get('[data-history-action="rename"]', window.HTMLButtonElement, row);
    rename.hidden = moved;
    rename.setAttribute("aria-label", "Rename " + name);
    const action = get('[data-history-action="delete"]', window.HTMLButtonElement, row);
    action.textContent = moved ? "Restore" : "Delete";
    action.setAttribute("aria-label", action.textContent + " " + name);
    action.classList.toggle("c-btn--accent", moved);
    action.classList.toggle("c-btn--quiet-destructive", !moved);
  }

  function render() {
    const query = search.value.trim().toLowerCase();
    let deletedCount = 0;
    const items = rows();
    for (const row of items) {
      const moved = row.dataset.deleted !== undefined;
      if (moved) deletedCount += 1;
      const metadata = get("p", window.HTMLParagraphElement, row).textContent;
      row.hidden =
        moved !== deleted ||
        !(rowTitle(row).textContent + " " + metadata).toLowerCase().includes(query);
      if (row.hidden) checkbox(row).checked = false;
      renderRow(row);
    }
    activeTab.textContent = "Active " + (items.length - deletedCount);
    deletedTab.textContent = "Deleted " + deletedCount;
    const emptyTab = deleted ? "No deleted conversations" : "No conversations";
    const emptyResults = query ? "No matches" : emptyTab;
    status.textContent = visible().length ? "" : emptyResults;
    status.hidden = !status.textContent;
    panel.tabIndex = status.hidden ? -1 : 0;
    showSelection();
  }

  /** @param {boolean} value */
  function selectTab(value) {
    deleted = value;
    for (const tab of [activeTab, deletedTab]) {
      const current = tab === (deleted ? deletedTab : activeTab);
      tab.tabIndex = current ? 0 : -1;
      tab.setAttribute("aria-selected", String(current));
    }
    panel.setAttribute("aria-labelledby", deleted ? deletedTab.id : activeTab.id);
    render();
  }

  /** @param {"new" | "rename" | "read"} action @param {HTMLElement} trigger @param {HTMLElement} [row] */
  function openConversation(action, trigger, row) {
    invoker = trigger;
    edited = action === "rename" ? row : undefined;
    titleField.value = edited ? rowTitle(edited).textContent.trim() : "";
    titleField.removeAttribute("aria-invalid");
    get("#history-note", window.HTMLOutputElement, dialog).textContent = "";
    const heading = get("#history-dialog-title", window.HTMLElement, dialog);
    if (action === "read") {
      heading.textContent = (row && rowTitle(row).textContent.trim()) || "Chat history";
    } else {
      heading.textContent = action === "rename" ? "Rename chat" : "New chat";
    }
    const details = get("#history-details", window.HTMLElement, dialog);
    details.hidden = action !== "read";
    details.textContent = row ? get("p", window.HTMLParagraphElement, row).textContent : "";
    get("#history-name-label", window.HTMLLabelElement, dialog).hidden = action === "read";
    save.hidden = action === "read";
    get("#history-return", window.HTMLButtonElement, dialog).textContent =
      action === "read" ? "Close" : "Cancel";
    dialog.showModal();
    if (action !== "read") titleField.focus();
  }

  get("form", window.HTMLFormElement, dialog).addEventListener("submit", (event) => {
    if (event.submitter !== save) return;
    event.preventDefault();
    const name = titleField.value.trim();
    if (!name) {
      titleField.setAttribute("aria-invalid", "true");
      get("#history-note", window.HTMLOutputElement, dialog).textContent = "Enter a chat name.";
      titleField.focus();
      return;
    }
    const row = edited ?? template.cloneNode(true);
    if (!(row instanceof window.HTMLElement)) return;
    rowTitle(row).textContent = name;
    if (!edited) {
      const created = new Date().toLocaleString(document.documentElement.lang);
      get("p", window.HTMLParagraphElement, row).textContent =
        created + " / Notes / No messages yet";
      search.value = "";
      if (deleted) selectTab(false);
      panel.insertBefore(row, status.nextSibling);
      window.LiftGlyph.render(row);
    }
    dialog.close();
    render();
  });

  dialog.addEventListener("close", () =>
    (invoker?.getClientRects().length ? invoker : search).focus(),
  );
  search.addEventListener("input", () => {
    change.textContent = "";
    render();
  });
  activeTab.addEventListener("click", () => selectTab(false));
  deletedTab.addEventListener("click", () => selectTab(true));
  for (const tab of [activeTab, deletedTab]) {
    tab.addEventListener("keydown", (event) => {
      if (
        [event.defaultPrevented, event.altKey, event.ctrlKey, event.metaKey, event.shiftKey].some(
          Boolean,
        )
      )
        return;
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const next =
        event.key === "Home" || (event.key !== "End" && tab === deletedTab)
          ? activeTab
          : deletedTab;
      selectTab(next === deletedTab);
      next.focus();
    });
  }

  panel.addEventListener("change", showSelection);
  all.addEventListener("change", () => {
    for (const row of visible()) checkbox(row).checked = all.checked;
    showSelection();
  });
  deleteSelected.addEventListener("click", () => {
    const selected = visible().filter((row) => checkbox(row).checked);
    for (const row of selected) row.dataset.deleted = "";
    render();
    change.textContent =
      selected.length === 1
        ? "Moved to Deleted."
        : "Moved " + selected.length + " conversations to Deleted.";
    search.focus();
  });
  get("#history-new", window.HTMLButtonElement, root).addEventListener("click", (event) => {
    if (event.currentTarget instanceof window.HTMLElement)
      openConversation("new", event.currentTarget);
  });
  panel.addEventListener("click", (event) => {
    if (!(event.target instanceof window.Element)) return;
    const action = event.target.closest("[data-history-action]");
    const row = action?.closest("[data-history-row]");
    if (!(action instanceof window.HTMLButtonElement) || !(row instanceof window.HTMLElement))
      return;
    const kind = action.dataset.historyAction;
    if (kind === "delete") {
      const moved = row.dataset.deleted === undefined;
      if (moved) row.dataset.deleted = "";
      else delete row.dataset.deleted;
      render();
      change.textContent = moved ? "Moved to Deleted." : "Conversation restored.";
      search.focus();
    } else if (kind === "rename" || kind === "read") openConversation(kind, action, row);
  });
  render();
})();
