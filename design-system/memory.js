/* Fictional records exist only for the lifetime of this reference page. */
(() => {
  "use strict";
  const { get } = window.reference;
  /** @param {string} name */
  const part = (name) => get("#memory-" + name, window.HTMLElement);
  /** @param {string} name */
  const button = (name) => get("#memory-" + name, window.HTMLButtonElement);
  /** @param {string} name */
  const input = (name) => get("#memory-" + name, window.HTMLInputElement);
  /** @param {string} name */
  const dialog = (name) => get("#memory-" + name, window.HTMLDialogElement);
  /** @param {string} text */
  const announce = (text) => {
    part("announcement").textContent = text;
  };
  const scenario = get("#memory-scenario", window.HTMLSelectElement);
  const scope = get("#memory-scope", window.HTMLSelectElement);
  const search = input("search");
  const selectAll = input("select-all");
  const keepUndo = input("keep-undo");
  const editValue = get("#memory-edit-value", window.HTMLTextAreaElement);
  const kinds = ["Preferences", "Facts about you", "Projects", "How you like to work"];
  /** @typedef {{statement:string, changed:string}} PastValue */
  /** @typedef {{id:string, kind:string, space:string, statement:string, origin:string, quote:string, history:PastValue[], edited?:string}} Entry */
  /** @type {Entry[]} */
  let entries = [
    {
      id: "summary",
      kind: kinds[0],
      space: "personal",
      statement: "You prefer summaries with next steps.",
      origin: "12 Dec · Chat “Q4 planning”",
      quote: "Please finish each summary with the next steps.",
      history: [],
    },
    {
      id: "language",
      kind: kinds[0],
      space: "personal",
      statement: "You use British English for reports.",
      origin: "9 Dec · Chat “Editorial review”",
      quote: "Use British spelling in my reports.",
      history: [],
    },
    {
      id: "city",
      kind: kinds[1],
      space: "personal",
      statement: "You work in Berlin.",
      origin: "10 Dec · Chat “Travel plans”",
      quote: "I moved to Berlin last month. I work here now.",
      history: [{ statement: "You work in Hamburg.", changed: "10 Dec" }],
    },
    {
      id: "atlas",
      kind: kinds[2],
      space: "personal",
      statement: "You lead the Atlas rollout.",
      origin: "8 Dec · Chat “Team handover”",
      quote: "I’m leading the rollout for Atlas.",
      history: [],
    },
    {
      id: "reviews",
      kind: kinds[3],
      space: "personal",
      statement: "You review changes in small batches.",
      origin: "3 Dec · Workbench “Release review”",
      quote: "Show me the changes in small batches so I can review each one.",
      history: [],
    },
    {
      id: "quarter",
      kind: kinds[2],
      space: "planning",
      statement: "The planning workshop is on 18 Dec.",
      origin: "12 Dec · Chat “Q4 planning”",
      quote: "We moved the planning workshop to 18 December.",
      history: [{ statement: "The planning workshop is on 16 Dec.", changed: "12 Dec" }],
    },
    {
      id: "agenda",
      kind: kinds[3],
      space: "planning",
      statement: "Start reviews with open decisions.",
      origin: "11 Dec · Chat “Agenda”",
      quote: "Let’s always start these reviews with the open decisions.",
      history: [],
    },
  ];
  const learningExample = {
    id: "brief",
    kind: kinds[0],
    space: "personal",
    statement: "You prefer a short agenda.",
    origin: "13 Dec · Chat “Weekly meeting”",
    quote: "A short agenda is enough for me.",
    history: [],
  };
  const answerSource = entries[0];
  const selected = new Set();
  /** @type {Set<string>} */
  const expanded = new Set(["city"]);
  /** @type {"on"|"paused"|"off"} */
  let learning = "on";
  // The only automated candidate is the sample agenda. Remember its eligibility
  // separately so rejecting a value never requires keeping a copy of that text.
  let agendaBlocked = false;
  /** @param {string} text */
  const canonical = (text) =>
    text
      .trim()
      .toLowerCase()
      .replaceAll(/\s+/gu, " ")
      .replace(/[.!?]+$/u, "");
  /** @param {Entry} item */
  const matchesAgenda = (item) =>
    item.space === learningExample.space &&
    [item, ...item.history].some(
      (value) => canonical(value.statement) === canonical(learningExample.statement),
    );
  let privateChat = false;
  let firstRun = false;
  let editing = "";
  let clearing = false;
  /** @type {{entries:Entry[],agendaBlocked:boolean,scope:string} | undefined} */
  let undoData;
  let undoTimer = 0;
  /** @type {string[]} */
  let pending = [];

  const blocked = () => ["policy", "offline", "loading", "error"].includes(scenario.value);
  const available = () => !blocked() && !firstRun;
  const scoped = () => entries.filter((item) => item.space === scope.value);
  const results = () =>
    scoped().filter((item) =>
      item.statement.toLowerCase().includes(search.value.trim().toLowerCase()),
    );
  const canLearn = () => available() && learning === "on";
  const processing = () => ["learning", "retry"].includes(scenario.value);
  /** @param {number} count */
  const countLabel = (count) => (count === 1 ? "1 memory" : count + " memories");

  /** @param {"Learn"|"Edit"|"Forget"|"Mark wrong"|"Undo"} action
   * @param {number} count
   * @param {string} [timestamp] */
  function log(action, count, timestamp = new Date().toLocaleTimeString("en-GB")) {
    const row = document.createElement("li");
    const time = document.createElement("span");
    time.textContent = timestamp;
    row.append(time, action + " · " + countLabel(count) + " · Completed");
    part("log").prepend(row);
  }

  function updateSelection() {
    const count = selected.size;
    const total = results().length;
    selectAll.disabled = !total;
    selectAll.checked = count > 0 && count === total;
    selectAll.indeterminate = count > 0 && count < total;
    part("selection").hidden = !count;
    part("selected").textContent = count + " selected";
  }

  /** @param {Entry} item @param {HTMLElement} row */
  function evidence(item, row) {
    get(".mem-current", window.HTMLElement, row).textContent = item.edited
      ? "Current wording · Edited by you " + item.edited
      : "Current wording · Keiko";
    get("blockquote", window.HTMLElement, row).textContent = "“" + item.quote + "”";
    get(".mem-quote-source", window.HTMLElement, row).textContent =
      "Original source · " + item.origin;
    const history = get("details", window.HTMLDetailsElement, row);
    history.hidden = !item.history.length;
    for (const past of item.history) {
      const line = document.createElement("li");
      line.textContent = "Before · " + past.statement + " Changed on " + past.changed + ".";
      get("ol", window.HTMLOListElement, history).append(line);
    }
  }

  /** @param {Entry} item */
  function makeRow(item) {
    const template = get("#memory-entry", window.HTMLTemplateElement);
    const row = get("li", window.HTMLLIElement, document.importNode(template.content, true));
    const checkbox = get("input", window.HTMLInputElement, row);
    checkbox.checked = selected.has(item.id);
    get(".mem-sr", window.HTMLElement, row).textContent = "Select " + item.statement;
    checkbox.addEventListener("change", () => {
      if (checkbox.checked) selected.add(item.id);
      else selected.delete(item.id);
      updateSelection();
    });
    const disclosure = get(".mem-disclosure", window.HTMLButtonElement, row);
    const detail = get(".mem-detail", window.HTMLElement, row);
    detail.id = "entry-" + item.id;
    disclosure.setAttribute("aria-controls", detail.id);
    get(".mem-statement", window.HTMLElement, row).textContent = item.statement;
    get(".mem-origin", window.HTMLElement, row).textContent = item.edited
      ? "Edited " + item.edited + " · Memory"
      : item.origin;
    function open() {
      detail.hidden = !expanded.has(item.id);
      disclosure.setAttribute("aria-expanded", String(!detail.hidden));
    }
    disclosure.addEventListener("click", () => {
      if (detail.hidden) expanded.add(item.id);
      else expanded.delete(item.id);
      open();
    });
    open();
    evidence(item, row);
    get('[data-memory-action="edit"]', window.HTMLButtonElement, row).onclick = () => edit(item);
    get('[data-memory-action="forget"]', window.HTMLButtonElement, row).onclick = () =>
      confirmForget([item.id]);
    get('[data-memory-action="wrong"]', window.HTMLButtonElement, row).onclick = () =>
      remove([item.id], "Mark wrong");
    window.LiftGlyph.render(row);
    return row;
  }

  function renderGroups() {
    const groups = part("groups");
    groups.replaceChildren();
    if (!available()) return;
    const visible = results();
    part("count").textContent = countLabel(visible.length);
    for (const kind of kinds) {
      const items = visible.filter((item) => item.kind === kind);
      if (!items.length) continue;
      const group = document.createElement("div");
      group.className = "mem-group";
      const heading = document.createElement("h4");
      heading.textContent = kind;
      const list = document.createElement("ol");
      list.setAttribute("aria-label", kind);
      list.append(...items.map(makeRow));
      group.append(heading, list);
      groups.append(group);
    }
    updateSelection();
  }

  /** @param {string} title @param {string} help @param {string} action */
  function showState(title, help, action) {
    const failed = scenario.value === "error";
    part("state").hidden = false;
    window.reference.announce(
      get(".hint", window.HTMLElement, part("state")),
      title,
      failed ? "failed" : "",
      failed ? "error" : "info",
    );
    part("state-detail").textContent = help;
    button("recover").textContent = action;
  }

  function renderState() {
    part("state").hidden = true;
    switch (scenario.value) {
      case "first":
        return showState(
          "Choose what Keiko may remember.",
          "With your permission, Keiko can use the allowed kinds in conversations you enable. You can pause, correct or forget them at any time.",
          "Allow memory",
        );
      case "policy":
        return showState(
          "Memory is disabled by your organisation.",
          "Your administrator controls access. Learning and recall are off.",
          "Return to allowed example",
        );
      case "loading":
        return showState(
          "Loading memories…",
          "Checking access and reading the current list.",
          "Finish loading example",
        );
      case "offline":
        return showState(
          "Memory is offline.",
          "Access could not be verified. Reconnect before reviewing saved information.",
          "Reconnect",
        );
      case "error":
        return showState(
          "The memory list could not be read.",
          "The local store is busy. Try opening the list again.",
          "Retry",
        );
    }
    if (results().length) return;
    if (search.value.trim())
      showState(
        "No matching memories.",
        "Try a different word or clear your search.",
        "Clear search",
      );
    else
      showState(
        "Nothing saved in this space.",
        canLearn()
          ? "Allowed conversations can add memories here."
          : "Your learning setting controls new memories.",
        "Review learning settings",
      );
  }

  function renderLearning() {
    const disabled = scenario.value === "policy";
    part("policy-value").textContent = disabled ? "Disabled by admin" : "Allowed with your consent";
    part("policy-kinds").textContent = disabled
      ? "None"
      : "Preferences, personal facts, projects and work habits";
    const state = blocked() ? "off" : learning;
    const messages = {
      on: ["Learning on", "Keiko can learn from conversations you allow.", "Pause learning"],
      paused: ["Learning paused", "Saved memories can still inform answers.", "Resume learning"],
      off: ["Memory off", "Learning and recall are off. Saved memories are kept.", "Allow memory"],
    };
    const [label, help, action] = messages[state];
    window.reference.announce(
      part("learning-state"),
      label,
      state === "on" ? "ok" : "",
      state === "on" ? "success" : "info",
    );
    part("learning-help").textContent = help;
    part("learning-actions").hidden = !available();
    button("toggle").textContent = action;
    button("off").hidden = state === "off";
    part("learning-result").hidden = !processing() || !canLearn();
    part("learning-message").textContent =
      scenario.value === "retry"
        ? "Learning stopped because the local store was busy. Your saved memories are available."
        : "Learning now · Reviewing an allowed conversation in Personal.";
    button("learning-retry").hidden = scenario.value !== "retry" || !canLearn();
    button("complete").hidden = scenario.value !== "learning";
  }

  function render() {
    renderLearning();
    part("undo").hidden = !available() || undoData?.scope !== scope.value;
    part("filters").hidden = !available();
    part("list-toolbar").hidden = !available();
    part("data-actions").hidden = !available();
    button("export").disabled = !scoped().length;
    button("clear").disabled = !entries.length;
    part("selection").hidden = true;
    renderGroups();
    renderState();
    syncConversation();
  }

  function clearSelection() {
    selected.clear();
    render();
  }

  function clearUndo() {
    window.clearTimeout(undoTimer);
    undoData = undefined;
    part("undo").hidden = true;
    part("undo-text").textContent = "";
  }

  function scheduleUndo() {
    window.clearTimeout(undoTimer);
    if (!undoData || keepUndo.checked || part("undo").matches(":focus-within, :hover")) return;
    undoTimer = window.setTimeout(clearUndo, 10000);
  }

  /** @param {string} message */
  function changed(message) {
    search.value = "";
    clearSelection();
    part("undo-text").textContent =
      message + " Undo stays available for 10 seconds after you leave this action.";
    part("undo").hidden = false;
    announce("");
    button("undo-action").focus();
    scheduleUndo();
  }

  /** @param {Entry} item */
  function edit(item) {
    editing = item.id;
    editValue.value = item.statement;
    part("edit-error").hidden = true;
    editValue.removeAttribute("aria-invalid");
    dialog("edit").showModal();
    editValue.select();
  }

  get("#memory-edit-form", window.HTMLFormElement).onsubmit = (event) => {
    event.preventDefault();
    const statement = editValue.value.trim();
    if (!statement) {
      part("edit-error").hidden = false;
      editValue.setAttribute("aria-invalid", "true");
      editValue.focus();
      return;
    }
    const original = entries.find((item) => item.id === editing);
    if (!available() || !original) return;
    dialog("edit").close();
    if (statement === original.statement) return;
    const today = new Date().toLocaleDateString("en-GB", {
      day: "numeric",
      month: "short",
      year: "numeric",
    });
    const history = [{ statement: original.statement, changed: today }, ...original.history];
    undoData = { entries, agendaBlocked, scope: scope.value };
    entries = entries.map((item) =>
      item === original ? { ...original, statement, edited: today, history } : item,
    );
    log("Edit", 1);
    changed("Memory updated.");
  };

  /** @param {string[]} ids @param {boolean} [all] */
  function confirmForget(ids, all = false) {
    pending = ids;
    clearing = all;
    part("confirm-title").textContent = all
      ? "Forget everything in every space?"
      : "Forget " + countLabel(ids.length) + "?";
    const where = all ? "across all spaces" : "in " + scope.selectedOptions[0].textContent;
    part("confirm-help").textContent =
      "This removes " +
      countLabel(ids.length) +
      " " +
      where +
      ", including their history and evidence. Keiko will not learn them again.";
    part("confirm-effect").textContent = all
      ? "This is permanent. You cannot undo it."
      : "You can undo this shortly after confirming.";
    button("confirm-action").textContent = all ? "Forget everything" : "Forget";
    dialog("confirm").showModal();
  }

  /** @param {string[]} ids @param {"Forget"|"Mark wrong"} action */
  function remove(ids, action) {
    if (!available() || !ids.length) return;
    undoData = { entries, agendaBlocked, scope: scope.value };
    if (entries.some((item) => ids.includes(item.id) && matchesAgenda(item))) agendaBlocked = true;
    entries = entries.filter((item) => !ids.includes(item.id));
    log(action, ids.length);
    if (clearing && action === "Forget") {
      clearUndo();
      agendaBlocked = true;
      scenario.value = "ready";
      search.value = "";
      clearSelection();
      announce("All memories forgotten across all spaces.");
      search.focus();
      return;
    }
    changed(
      action === "Forget"
        ? countLabel(ids.length) + " forgotten."
        : "Marked wrong and removed from use.",
    );
  }

  get("#memory-confirm-form", window.HTMLFormElement).onsubmit = (event) => {
    event.preventDefault();
    dialog("confirm").close();
    remove(pending, "Forget");
  };
  for (const cancel of document.querySelectorAll("[data-dialog-cancel]")) {
    cancel.addEventListener("click", () => cancel.closest("dialog")?.close());
  }

  button("undo-action").onclick = () => {
    if (!available() || !undoData || scope.value !== undoData.scope) return;
    const count = Math.max(1, undoData.entries.length - entries.length);
    entries = undoData.entries;
    agendaBlocked = undoData.agendaBlocked;
    search.value = "";
    clearUndo();
    log("Undo", count);
    clearSelection();
    announce("Change undone.");
    search.focus();
  };
  button("undo-dismiss").onclick = () => {
    clearUndo();
    announce("Change kept.");
    search.focus();
  };
  for (const type of ["focusin", "pointerenter"])
    part("undo").addEventListener(type, () => window.clearTimeout(undoTimer));
  for (const type of ["focusout", "pointerleave"])
    part("undo").addEventListener(type, () => window.queueMicrotask(scheduleUndo));
  keepUndo.onchange = scheduleUndo;
  search.oninput = clearSelection;
  scope.onchange = () => {
    search.value = "";
    announce("");
    clearSelection();
  };
  selectAll.onchange = () => {
    selected.clear();
    if (selectAll.checked) for (const item of results()) selected.add(item.id);
    renderGroups();
  };
  button("deselect").onclick = () => {
    clearSelection();
    selectAll.focus();
  };
  button("forget-selected").onclick = () => confirmForget([...selected]);
  button("clear").onclick = () =>
    confirmForget(
      entries.map((item) => item.id),
      true,
    );

  button("export").onclick = () => {
    if (!available() || !scoped().length) return;
    const rows = scoped().map(({ kind, statement, origin, edited }) => ({
      kind,
      statement,
      origin,
      edited,
    }));
    const data = JSON.stringify({ space: scope.value, memories: rows }, null, 2);
    const link = document.createElement("a");
    link.href = window.URL.createObjectURL(new window.Blob([data], { type: "application/json" }));
    link.download = "memory-" + scope.value + ".json";
    link.click();
    window.setTimeout(() => window.URL.revokeObjectURL(link.href), 1000);
    announce(
      "Export prepared for " +
        scope.selectedOptions[0].textContent +
        " · " +
        countLabel(rows.length) +
        ".",
    );
  };

  scenario.onchange = () => {
    firstRun = scenario.value === "first";
    if (firstRun) learning = "off";
    if (processing() && privateChat) {
      scenario.value = "ready";
      announce("This chat is excluded. Allow learning in its composer to run this example.");
      render();
      return;
    }
    if (processing() && learning !== "on") {
      scenario.value = "ready";
      announce("Allow or resume learning to preview this example.");
      clearSelection();
      return;
    }
    search.value = "";
    scope.value = scenario.value === "empty" ? "fieldwork" : "personal";
    if (!available()) clearUndo();
    announce("");
    clearSelection();
  };
  button("recover").onclick = () => {
    if (search.value.trim()) {
      search.value = "";
      clearSelection();
      search.focus();
    } else if (available()) button("toggle").focus();
    else {
      if (firstRun) learning = "on";
      firstRun = false;
      scenario.value = "ready";
      render();
      search.focus();
    }
  };
  button("toggle").onclick = () => {
    learning = learning === "on" ? "paused" : "on";
    if (processing()) scenario.value = "ready";
    render();
    announce(part("learning-state").innerText);
  };
  button("off").onclick = () => {
    learning = "off";
    if (processing()) scenario.value = "ready";
    render();
    announce("Learning and recall turned off.");
    button("toggle").focus();
  };
  button("learning-retry").onclick = () => {
    if (!canLearn() || privateChat || scenario.value !== "retry") return;
    scenario.value = "learning";
    render();
    button("complete").focus();
    announce("Retrying learning.");
  };
  button("complete").onclick = () => {
    if (!canLearn() || privateChat || scenario.value !== "learning") return;
    scenario.value = "ready";
    if (!agendaBlocked && !entries.some(matchesAgenda) && !undoData?.entries.some(matchesAgenda)) {
      if (undoData) undoData.entries = [...undoData.entries, learningExample];
      entries = [...entries, learningExample];
      log("Learn", 1);
      announce("One memory learned in Personal.");
    } else announce("Review complete. No new memories.");
    render();
    button("toggle").focus();
  };

  function syncConversation() {
    const allowed = available() && learning !== "off";
    const showAnswer = allowed && scope.value === "personal";
    button("used").hidden = !showAnswer;
    part("answer-text").textContent = showAnswer
      ? "Here are the three decisions and the next step for each."
      : "This example answer uses only the current conversation.";
    for (const chip of document.querySelectorAll(".mem-privacy")) {
      if (!(chip instanceof window.HTMLButtonElement)) continue;
      chip.disabled = !allowed;
      chip.title = allowed
        ? "Choose whether Keiko may learn from this conversation"
        : "Memory is off";
      get(".cmp-name", window.HTMLElement, chip).textContent = allowed
        ? "Don’t remember this conversation"
        : "Memory off";
    }
  }
  button("used").onclick = () => {
    const valid =
      available() &&
      scope.value === "personal" &&
      learning !== "off" &&
      entries.includes(answerSource);
    part("provenance-value").textContent = valid
      ? answerSource.statement
      : "This source is no longer available.";
    part("provenance-source").textContent = valid ? answerSource.origin : "";
    dialog("provenance").showModal();
  };
  dialog("edit").onclose = () => {
    editValue.value = "";
  };
  dialog("provenance").onclose = () => {
    part("provenance-value").textContent = "";
    part("provenance-source").textContent = "";
  };
  for (const host of document.querySelectorAll("[data-memory-composer]")) {
    const template = get("#memory-composer", window.HTMLTemplateElement);
    host.append(document.importNode(template.content, true));
    const form = get("form", window.HTMLFormElement, host);
    const name = host.getAttribute("data-memory-composer");
    form.setAttribute("aria-label", name + " draft");
    const chip = get(".mem-privacy", window.HTMLButtonElement, form);
    const hint = document.createElement("p");
    hint.className = "key";
    hint.setAttribute("role", "status");
    host.append(hint);
    chip.onclick = () => {
      const excluded = chip.getAttribute("aria-pressed") !== "true";
      chip.setAttribute("aria-pressed", String(excluded));
      hint.textContent = excluded
        ? "Learning excluded for this conversation, including pending work."
        : "This conversation allows learning when enabled.";
      if (name !== "Chat") return;
      privateChat = excluded;
      if (excluded && processing()) {
        scenario.value = "ready";
        render();
        announce("Pending learning cancelled for this conversation.");
      }
    };
  }
  log("Learn", 1, "12 Dec · 10:14");
  render();
})();
