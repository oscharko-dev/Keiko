/* ============================================================
   KEIKO — MARKS
   One place for the marks of things: Keiko's own (Knowledge Pod, collection, agent, skill,
   memory, workbench, chat) in the brand colour, and the marks of other products in theirs.

   Use:  <span data-mark="pod" data-size="16"></span>, then KeikoMarks.render(root).
   A mark names a thing. An icon that does something stays a Lift glyph in grey.
   Rules: "Keiko Icon System.html#colour". The product's twin is local-knowledge/pod-icon.tsx.
   ============================================================ */
(function () {
  const svg = (size, box, body) =>
    `<svg width="${size}" height="${size}" viewBox="0 0 ${box} ${box}" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
  const image = (path) => (size) => `<img src="${path}" width="${size}" height="${size}" alt="" />`;
  const lift = (name) => (size) => window.LiftGlyph.svg(name, size);

  const MARKS = {
    pod: {
      own: true,
      draw: (size) =>
        svg(
          size,
          20,
          '<path d="M5.2 1.8h9.6l4.6 8.2-4.6 8.2H5.2L.6 10z" stroke="currentColor" stroke-width="2"/>',
        ),
    },
    podSet: {
      own: true,
      draw: (size) =>
        svg(
          size,
          20,
          '<g stroke="currentColor" stroke-width="1.7"><path d="M5.4 1.3h9.2l4.5 4.3-4.5 4.3H5.4L.9 5.6z"/><path d="M.9 10.3l4.5 4.2h9.2l4.5-4.2"/><path d="M.9 14.5l4.5 4.2h9.2l4.5-4.2"/></g>',
        ),
    },
    agent: { own: true, draw: lift("agent") },
    skill: { own: true, draw: lift("spark") },
    memory: { own: true, draw: lift("brain") },
    workbench: { own: true, draw: lift("code") },
    chat: { own: true, draw: lift("llm") },
    /* Primer Octicons mark-github-16 (MIT, Copyright (c) GitHub Inc.), in the text colour. */
    github: {
      draw: (size) =>
        svg(
          size,
          16,
          '<path fill="currentColor" d="M6.766 11.328c-2.063-.25-3.516-1.734-3.516-3.656 0-.781.281-1.625.75-2.188-.203-.515-.172-1.609.063-2.062.625-.078 1.468.25 1.968.703.594-.187 1.219-.281 1.985-.281.765 0 1.39.094 1.953.265.484-.437 1.344-.765 1.969-.687.218.422.25 1.515.046 2.047.5.593.766 1.39.766 2.203 0 1.922-1.453 3.375-3.547 3.64.531.344.89 1.094.89 1.954v1.625c0 .468.391.734.86.547C13.781 14.359 16 11.53 16 8.03 16 3.61 12.406 0 7.984 0 3.563 0 0 3.61 0 8.031a7.88 7.88 0 0 0 5.172 7.422c.422.156.828-.125.828-.547v-1.25c-.219.094-.5.156-.75.156-1.031 0-1.64-.562-2.078-1.609-.172-.422-.36-.672-.719-.719-.187-.015-.25-.093-.25-.187 0-.188.313-.328.625-.328.453 0 .844.281 1.25.86.313.452.64.655 1.031.655s.641-.14 1-.5c.266-.265.47-.5.657-.656"/>',
        ),
    },
    /* Atlassian's official tiles, unmodified: assets/brands/README.md there and here. */
    jira: { draw: image("../packages/keiko-ui/public/assets/brands/jira.svg") },
    confluence: { draw: image("assets/brands/confluence.svg") },
  };

  function render(root = document) {
    for (const node of root.querySelectorAll("[data-mark]")) {
      const mark = MARKS[node.dataset.mark];
      if (!mark) throw new Error(`Unknown mark: ${node.dataset.mark}`);
      node.classList.toggle("c-mark--own", mark.own === true);
      node.classList.add("c-mark");
      node.setAttribute("aria-hidden", "true");
      node.innerHTML = mark.draw(Number(node.dataset.size ?? 16));
    }
  }

  window.KeikoMarks = { names: Object.keys(MARKS), render };
  document.addEventListener("DOMContentLoaded", () => render());
})();
