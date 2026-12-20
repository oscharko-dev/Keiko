/* Local examples. No request leaves this page. */
(() => {
  "use strict";
  const { get } = window.reference;
  /** @param {Element} form */
  function mountComposer(form) {
    if (!(form instanceof window.HTMLFormElement)) throw new Error("Composer requires a form");
    const draft = get("textarea", window.HTMLTextAreaElement, form);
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
      switch (get("#simulation", window.HTMLSelectElement).value) {
        case "failed":
          setStatus("Connection failed. Check the connection and send again.", "failed", "error");
          draft.focus();
          break;
        case "done":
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
          model.title = selected ? option.textContent.trim() : "Choose a model";
          get(".cmp-name", window.HTMLSpanElement, model).textContent = model.title;
          ready();
          setStatus(idle);
        },
        { once: true },
      );
      for (const option of picker.querySelectorAll("button")) {
        if (option.value) option.setAttribute("aria-pressed", String(option.value === choice));
      }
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
      // WebKit can merge insertText with prior keyboard input. Undo would
      // erase the draft. There is no API for starting an undo group here.
      if ((edited || draft.value) && window.navigator.vendor.startsWith("Apple")) {
        setStatus("Dictation unavailable after editing. You can still type here.");
        const fresh = document.createElement("a");
        fresh.href = "workspace.html#compose";
        fresh.target = "_blank";
        fresh.rel = "noopener";
        fresh.textContent = "Try Dictate first in a new tab";
        get("span:last-child", window.HTMLSpanElement, status).append(" ", fresh);
        return;
      }
      // Keep the entire selection in the native edit so Undo can restore the range.
      const end = draft.selectionEnd;
      const selection = draft.value.slice(draft.selectionStart, end);
      const before = end && !/\s/u.test(draft.value.charAt(end - 1)) ? " " : "";
      const after = end < draft.value.length && !/\s/u.test(draft.value.charAt(end)) ? " " : "";
      const sample = selection + before + "Explain the latest change." + after;
      if (!document.execCommand("insertText", false, sample)) {
        setStatus("Dictation unavailable. Type the message in the draft.");
        return;
      }
      ready();
      setStatus("Sample dictation inserted.");
    });
    draft.addEventListener("input", () => {
      edited = true;
      ready();
      if (selected && status.textContent !== idle) setStatus(idle);
    });
    form.addEventListener("submit", submit);
    ready();
  }
  document.querySelectorAll(".c-composer").forEach(mountComposer);
  const review = get("#review-dialog", window.HTMLDialogElement);
  get("#open-review", window.HTMLButtonElement).addEventListener("click", () => review.showModal());
  const files = document.querySelectorAll("#tree button");
  const source = get("#source", window.HTMLPreElement);
  const original = source.textContent;
  files.forEach((button, index) =>
    button.addEventListener("click", () => {
      for (const entry of files) entry.setAttribute("aria-pressed", String(entry === button));
      get("#file-name", window.HTMLElement).textContent = button.textContent.trim().split(" · ")[0];
      source.textContent = index === 0 ? original : '1  expect(unit).toBe("s")';
    }),
  );
  const outcome = get("#outcome", window.HTMLSelectElement);
  const states = [
    ["ok", "success", "2 tests passed · exit 0", "stdout   2 passed\nstderr   empty"],
    [
      "failed",
      "error",
      "1 test failed · exit 1",
      "stdout   1 passed, 1 failed\nstderr   Expected s, received sec",
    ],
    ["", "info", "Skipped · no check requested", "No command ran."],
    ["", "stop", "Stopped by you", "Output incomplete."],
  ];
  outcome.addEventListener("change", () => {
    const [tone, glyph, summary, text] = states[outcome.selectedIndex];
    for (const selector of ["#verdict", "#review-result"]) {
      const verdict = get(selector, window.HTMLElement);
      window.reference.announce(verdict, summary, tone, glyph);
      verdict.className = "row " + tone;
    }
    get("#transcript", window.HTMLPreElement).textContent =
      outcome.value === "Skipped" ? text : "npm test\n" + text;
  });
})();
