/* Local examples. No request leaves this page. */
(() => {
  "use strict";
  const { get } = window.reference;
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
