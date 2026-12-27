/* Local examples. No request leaves this page. */
(() => {
  "use strict";
  const { get } = window.reference;
  const sampleFirst = window.navigator.vendor.startsWith("Apple");

  /** @param {HTMLTextAreaElement} draft @param {() => void} changed */
  function sampleEdits(draft, changed) {
    // Programmatic insertion has no native undo step. Keep the sample and
    // adjacent typing in one history until delivery, local to this draft.
    const snapshot = () => ({
      value: draft.value,
      start: draft.selectionStart,
      end: draft.selectionEnd,
      direction: draft.selectionDirection,
    });
    /** @type {ReturnType<typeof snapshot>[]} */
    const past = [];
    /** @type {ReturnType<typeof snapshot>[]} */
    const future = [];
    let sampled = false;
    let typingEnd = -1;
    /** @type {ReturnType<typeof snapshot> | undefined} */
    let composition;
    function remember(before = snapshot()) {
      past.push(before);
      future.length = 0;
      typingEnd = -1;
    }
    /** @param {Event} event @param {boolean} redo */
    function replay(event, redo) {
      if (!sampled || composition || draft.readOnly || !event.cancelable) return;
      event.preventDefault();
      const step = (redo ? future : past).pop();
      if (!step) return;
      (redo ? past : future).push(snapshot());
      draft.value = step.value;
      draft.setSelectionRange(step.start, step.end, step.direction);
      typingEnd = -1;
      changed();
    }
    draft.addEventListener("keydown", (event) => {
      if (event.isComposing || event.altKey || !(event.metaKey || event.ctrlKey)) return;
      const key = event.key.toLowerCase();
      if (key === "z") replay(event, event.shiftKey);
      if (key === "y" && event.ctrlKey) replay(event, true);
    });
    draft.addEventListener("compositionstart", () => {
      if (sampleFirst && !sampled) return;
      composition = snapshot();
      typingEnd = -1;
    });
    draft.addEventListener("compositionend", () => {
      const before = composition;
      composition = undefined;
      if (before && before.value !== draft.value) remember(before);
    });
    draft.addEventListener("beforeinput", (event) => {
      if (composition || (sampleFirst && !sampled)) return;
      if (event.inputType === "historyUndo") return replay(event, false);
      if (sampled && event.inputType === "historyRedo") return replay(event, true);
      const typing =
        event.inputType === "insertText" && draft.selectionStart === draft.selectionEnd;
      if (!typing || typingEnd !== draft.selectionStart) remember();
    });
    draft.addEventListener("input", (event) => {
      if (!(event instanceof window.InputEvent)) return;
      // Until the first sample, let the browser undo its own edits. Drop
      // the corresponding snapshots so they cannot return after dictation.
      if (!sampled && event.inputType === "historyUndo") {
        const index = past.findLastIndex((step) => step.value === draft.value);
        past.length = Math.max(0, index);
      }
      typingEnd = event.inputType === "insertText" ? draft.selectionEnd : -1;
    });
    function insert() {
      sampled = true;
      remember();
      const end = draft.selectionEnd;
      const left = draft.value.charAt(end - 1).trim() ? " " : "";
      const right = draft.value.charAt(end).trim() ? " " : "";
      draft.setRangeText(left + "Explain the latest change." + right, end, end, "end");
      changed();
    }
    function clear() {
      sampled = false;
      composition = undefined;
      past.length = 0;
      future.length = 0;
      typingEnd = -1;
    }
    return { insert, clear };
  }

  /** @param {Element} form */
  function mountComposer(form) {
    if (!(form instanceof window.HTMLFormElement)) throw new Error("Composer requires a form");
    const draft = get("textarea", window.HTMLTextAreaElement, form);
    const samples = sampleEdits(draft, draftChanged);
    const model = get(".cmpModelChip", window.HTMLButtonElement, form);
    const picker = get("#models", window.HTMLDialogElement);
    const attach = get('[aria-label="Attach"]', window.HTMLButtonElement, form);
    const dictate = get('[aria-label="Dictate"]', window.HTMLButtonElement, form);
    const attachment = get(".cmp-attachment", window.HTMLDivElement, form);
    const remove = get("button", window.HTMLButtonElement, attachment);
    let choice = "local";
    let selected = true;
    const send = get(".c-composer-send", window.HTMLButtonElement, form);
    const status = get("output", window.HTMLOutputElement, form);
    const idle = status.textContent;
    let edited = false;
    const failure = get('[role="alert"]', window.HTMLDivElement, form);
    /** @param {string} text */
    function setStatus(text, tone = "", glyph = "info") {
      if (!selected) text = (text === idle ? "" : text + " ") + "Choose a model to continue.";
      window.reference.feedback(status, failure, text, tone, glyph);
    }
    function ready() {
      send.disabled = !draft.readOnly && (!draft.value.trim() || !selected);
    }
    /** @param {boolean} busy */
    function changeMode(busy) {
      draft.readOnly = busy;
      for (const control of [model, remove, dictate]) control.disabled = busy;
      attach.disabled = busy || !attachment.hidden;
      const icon = get(".ico", window.HTMLSpanElement, send);
      icon.dataset.licon = busy ? "stop" : "send";
      icon.innerHTML = window.LiftGlyph.svg(icon.dataset.licon, 18);
      send.setAttribute("aria-label", busy ? "Stop" : "Send");
      ready();
    }
    /** @param {SubmitEvent} event */
    function submit(event) {
      event.preventDefault();
      if (draft.readOnly) {
        changeMode(false);
        setStatus("Stopped. Your draft is still here.");
        draft.focus();
      } else if (!send.disabled) {
        simulate();
      }
    }
    function simulate() {
      const simulation = document.querySelector("#simulation");
      switch (simulation instanceof window.ReferenceSelect ? simulation.value : "done") {
        case "failed":
          setStatus("Connection failed. Check the connection and send again.", "failed", "error");
          draft.focus();
          break;
        case "done":
          samples.clear();
          draft.value = "";
          attachment.hidden = true;
          attach.disabled = false;
          ready();
          setStatus("Delivered in this example.", "ok", "success");
          draft.focus();
          break;
        default:
          changeMode(true);
          setStatus("Waiting for the model. Press Stop to edit.", "", "clock");
      }
    }
    draft.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.shiftKey || event.isComposing || draft.readOnly) return;
      event.preventDefault();
      if (!event.repeat && !send.disabled) form.requestSubmit();
    });
    model.addEventListener("click", () => {
      picker.returnValue = "";
      picker.addEventListener(
        "close",
        () => {
          if (!picker.returnValue) return;
          choice = picker.returnValue;
          selected = choice !== "clear";
          const option = get(
            'button[value="' + picker.returnValue + '"]',
            window.HTMLButtonElement,
            picker,
          );
          const label = selected ? option.textContent.trim() : "Choose a model";
          model.dataset.referenceTip = label;
          get(".cmp-name", window.HTMLSpanElement, model).textContent = label;
          ready();
          setStatus(idle);
        },
        { once: true },
      );
      for (const option of picker.querySelectorAll("button")) {
        if (option.value) option.setAttribute("aria-pressed", String(option.value === choice));
      }
      model.focus({ preventScroll: true });
      picker.showModal();
      get('button[aria-pressed="true"]', window.HTMLButtonElement, picker).focus();
    });
    attach.addEventListener("click", () => {
      attachment.hidden = false;
      attach.disabled = true;
      setStatus("One sample file attached.");
      draft.focus();
    });
    remove.addEventListener("click", () => {
      attachment.hidden = true;
      attach.disabled = false;
      setStatus("Attachment removed.");
      draft.focus();
    });
    dictate.addEventListener("click", () => {
      draft.focus();
      // The WebKit reference only offers a sample before the first edit.
      if ((edited || draft.value) && sampleFirst) {
        setStatus("Dictation unavailable after editing. You can still type here.");
        const fresh = document.createElement("a");
        fresh.href = "workspace.html#compose";
        fresh.target = "_blank";
        fresh.rel = "noopener";
        fresh.textContent = "Try Dictate first in a new tab";
        get("span:last-child", window.HTMLSpanElement, status).append(" ", fresh);
        return;
      }
      samples.insert();
      setStatus("Sample dictation inserted.");
    });
    function draftChanged() {
      edited = true;
      ready();
      if (selected && status.textContent !== idle) setStatus(idle);
    }
    draft.addEventListener("input", draftChanged);
    form.addEventListener("submit", submit);
    ready();
  }
  document.querySelectorAll(".c-composer").forEach(mountComposer);
})();
