/* specimen.js: the small parts every drawn window of the Coding Workbench shares: texts in two
   languages, glyphs, marks, file icons and buttons. Load it after lift-glyphs, file-types, marks. */
(() => {
  "use strict";
  const query = new window.URLSearchParams(location.search);
  const german = query.get("lang") === "de";

  const LANGUAGE = german ? 1 : 0;
  const say = (text) => (Array.isArray(text) ? text[LANGUAGE] : (text ?? ""));
  const esc = (text) =>
    say(text).replace(
      /[&<>"]/gu,
      (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c],
    );
  /* an attribute or a small part that is only there when it has something to say */
  const attr = (name, value) => (value === undefined || value === "" ? "" : ` ${name}="${value}"`);
  const bit = (name, body) => (body ? `<span class="${name}">${body}</span>` : "");
  const icon = (name, size = 14, tone = "") =>
    `<span class="ico ${tone}" data-licon="${name}" data-size="${size}" aria-hidden="true"></span>`;
  const file = (path, size = 14) => `<span data-file="${path}" data-size="${size}"></span>`;
  const button = (label, { glyph, tone = "", expanded, help } = {}) =>
    `<button type="button" class="wf-btn ${tone}"${attr("title", esc(help))}${attr("aria-expanded", expanded)}>${glyph ? icon(glyph) : ""}<span>${esc(label)}</span></button>`;
  const mark = (name, size = 14) => `<span data-mark="${name}" data-size="${size}"></span>`;
  const change = (added, removed) =>
    [bit("wf-add", `+${added}`), removed ? bit("wf-del", `−${removed}`) : ""]
      .filter(Boolean)
      .join(" ");
  /* Where a person is, and the way back: one path in the bar of every window and every viewer.
     Each part before the last leads there. */
  const path = (parts) => `
    <nav class="c-crumbs c-crumbs--bar" aria-label="${esc(["You are here", "Du bist hier"])}">${parts
      .map(({ name, sign = "" }, i) =>
        i === parts.length - 1
          ? `<span aria-current="page" title="${esc(name)}">${esc(name)}</span>`
          : `<button type="button" title="${esc(name)}">${sign}<span>${esc(name)}</span></button>${icon("chevronR", 11)}`,
      )
      .join("")}</nav>`;
  /* The one question to Keiko about the thing whose head it stands in: always at the end of it. */
  const explain = `<button type="button" class="wf-btn ghost wf-explain" title="${esc(["Explain this", "Erklär mir das"])}">${mark("chat", 14)}<span class="wf-lb">${esc(["Explain this", "Erklär mir das"])}</span></button>`;
  /* Fills the glyph, mark and file placeholders of freshly drawn markup. */
  function paint(root) {
    window.LiftGlyph.render(root);
    window.KeikoMarks.render(root);
    for (const node of root.querySelectorAll("[data-file]")) {
      const types = window.KeikoFileTypes;
      node.innerHTML = types.svg(types.typeOf(node.dataset.file), Number(node.dataset.size));
    }
  }
  /* Where a table has no room its rows stack, and every cell then says its column (components.css). */
  document.addEventListener("DOMContentLoaded", () => {
    for (const table of document.querySelectorAll(".map-table")) {
      const names = [...table.tHead.rows[0].cells].map((cell) => cell.textContent.trim());
      for (const row of table.tBodies[0].rows)
        [...row.cells].forEach((cell, n) => (cell.dataset.th = names[n]));
    }
  });
  window.KeikoSpecimen = {
    query,
    german,
    esc,
    attr,
    bit,
    icon,
    file,
    mark,
    button,
    change,
    path,
    explain,
    paint,
  };
})();
