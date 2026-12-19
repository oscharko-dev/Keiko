/* Local examples. No request leaves this page. */
(() => {
  "use strict";
  const { get } = window.reference;
  /** @param {Element} form */
  function mountComposer(form) {
    if (!(form instanceof window.HTMLFormElement)) throw new Error("Composer requires a form");
    const draft = get("textarea", window.HTMLTextAreaElement, form);
    const model = get("select", window.HTMLSelectElement, form);
    const send = get("button", window.HTMLButtonElement, form);
    const status = get("output", window.HTMLOutputElement, form);
    const idle = status.textContent;
    const failure = get('[role="alert"]', window.HTMLDivElement, form);
    /** @param {string} text */
    function setStatus(text, tone = "", glyph = "info") {
      const failed = tone === "failed";
      const other = failed ? status : failure;
      for (const child of other.children) child.textContent = "";
      window.reference.announce(failed ? failure : status, text, tone, glyph);
    }
    function ready() {
      model.title = model.selectedOptions[0].text;
      send.disabled = !draft.readOnly && (!draft.value.trim() || model.selectedIndex !== 0);
    }
    /** @param {boolean} busy */
    function changeMode(busy) {
      draft.readOnly = busy;
      model.disabled = busy;
      if (busy) send.dataset.stop = "";
      else delete send.dataset.stop;
      get("[data-stop]", window.HTMLSpanElement, send).hidden = !busy;
      get("[data-send]", window.HTMLSpanElement, send).hidden = busy;
      get("[data-caption]", window.HTMLSpanElement, send).textContent = busy ? "Stop" : "Send";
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
    model.addEventListener("change", () => {
      ready();
      setStatus(model.selectedIndex ? "Select Local model to continue." : idle);
    });
    draft.addEventListener("input", () => {
      ready();
      if (!model.selectedIndex && status.textContent !== idle) setStatus(idle);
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
