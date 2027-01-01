/* ============================================================
   ds-nav.js — single source of truth for the Keiko DS sidebar nav.
   Each page ships an empty <nav class="nav" data-ds-nav></nav> followed
   by <script src="ds-nav.js"></script>; this fills it and marks the
   current page active (derived from the file name). Removes the per-page
   nav duplication that used to drift. The .theme-toggle it renders is
   upgraded in place by theme-control.js.
   ============================================================ */
(function () {
  "use strict";
  const GROUPS = [
    {
      label: "Overview",
      items: [
        ["index.html", "Start here"],
        ["guide.html", "Surface guide", "knowledge pods settings launch sources"],
        ["controls.html", "Control states", "forms disabled focus"],
        ["workspace.html", "Chat &amp; Workbench", "composer attachment dictate"],
        ["ask-human.html", "Ask Human", "source information question answer"],
        ["tokens.html", "Token reference", "colour color type spacing radius density"],
      ],
    },
    {
      label: "Foundations",
      items: [
        ["foundations.html", "Foundations"],
        ["Keiko Icon System.html", "Icons &middot; Lift"],
        ["avatars.html", "Keiko avatars"],
        ["motion.html", "Motion", "animation reduced motion"],
        ["accessibility.html", "Accessibility", "keyboard WCAG focus"],
        ["a11y-audit.html", "Measured Contrast"],
        ["content.html", "Content &amp; Voice"],
      ],
    },
    {
      label: "Components",
      items: [
        ["components.html", "Components"],
        ["inputs.html", "Inputs &amp; Forms", "forms search combobox"],
        ["nav-components.html", "Navigation"],
        ["data-grid.html", "Table &amp; Data Grid"],
        ["ai-components.html", "AI &amp; Agent"],
        ["messages.html", "Messages &amp; Feedback", "errors hints warning progress"],
        ["states.html", "States"],
        ["files.html", "Files &amp; Outputs", "attachment icon pdf image preview copy"],
        ["dataviz.html", "Data Visualisation"],
      ],
    },
    {
      label: "Patterns",
      items: [
        ["patterns.html", "Patterns"],
        [
          "flows.html",
          "Setup and recovery",
          "flows connect browser launcher restart retry gateway first launch models",
        ],
        ["help-window.html", "Help Window", "guide question mark f1 read aloud voice ask"],
        ["memory.html", "Memory &middot; Proposal", "memoriaviva evidence consent forget"],
        ["git-window.html", "Git Window", "commit staging diff"],
        ["coding-workbench.html", "Coding Workbench", "terminal diff files run test"],
        ["coding-workbench-frame.html", "Workbench Frame", "coding review composer transcript"],
        ["coding-workbench-run.html", "Workbench Run", "plan reasoning agents steps raw data"],
        ["run-viewer.html", "Run Viewer", "diff review files sources why ask chat"],
        ["settings-models.html", "Settings &middot; Models", "providers gateway"],
        ["knowledge-pods.html", "Knowledge Pods", "pods documents collection jira github"],
        [
          "connector-results.html",
          "GitHub &amp; Jira results",
          "connector pull request checks review comment merge ticket report approval",
        ],
      ],
    },
    {
      label: "Editor",
      items: [
        ["editor-theme.html", "Theme &amp; Syntax"],
        ["editor-chrome.html", "Chrome &amp; Tabs"],
        ["editor-gutter.html", "Gutter"],
        ["editor-navigation.html", "Navigation &amp; Search"],
        ["editor-panels.html", "Tool Windows"],
        ["editor-markdown.html", "Markdown Views"],
        ["editor-agent.html", "Retired editor concept"],
      ],
    },
    {
      label: "Review",
      items: [
        ["audit.html", "System Audit"],
        ["governance.html", "Governance &amp; Docs"],
      ],
    },
  ];

  /* KEIKO-0911 partial: the moon path IS byte-identical to lift-glyphs.js's G.moon so
     LiftGlyph is the single source of truth for it. The sun path CANNOT be sourced from
     LiftGlyph — LiftGlyph.G.sun renders the center circle as `ring(12, 12, 4)` (an arc
     with a 34° gap) while this theme toggle deliberately uses a full `<circle r="4">`;
     swapping them changes the rendered geometry (see doNot on the finding). The inline
     sun SVG below preserves that exact geometry AND the stroke-width the ds.css toggle
     was calibrated against. Wrapper classes .ti-moon/.ti-sun stay untouched — ds.css
     depends on them for light/dark visibility. */
  const THEME_TOGGLE =
    '<button class="theme-toggle" type="button" onclick="dsToggleTheme &amp;&amp; dsToggleTheme()" aria-label="Toggle colour theme">' +
    '<span class="ti">' +
    '<span class="ti-moon">' +
    (window.LiftGlyph ? window.LiftGlyph.svg("moon", 16) : "") +
    "</span>" +
    '<svg class="ti-sun" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2.5 V5 M12 19 V21.5 M2.5 12 H5 M19 12 H21.5 M5.1 5.1 L6.9 6.9 M17.1 17.1 l1.8 1.8 M18.9 5.1 L17.1 6.9 M6.9 17.1 L5.1 18.9"/></svg>' +
    "</span>" +
    '<span class="tspace">Theme</span><span data-theme-label>Dark</span>' +
    "</button>";

  function current() {
    const path = location.pathname;
    let file = path.substring(path.lastIndexOf("/") + 1);
    try {
      file = decodeURIComponent(file);
    } catch {}
    if (!file) file = "index.html";
    return file;
  }

  function wireNavigation(nav) {
    const menu = nav.querySelector(".nav-browse");
    const search = nav.querySelector(".nav-search");
    const status = nav.querySelector("[role=status]");
    const links = Array.from(nav.querySelectorAll(".nav-item"));
    const groups = nav.querySelectorAll(".nav-group");
    function filter() {
      const term = search.value.trim().toLowerCase();
      let count = 0;
      for (const link of links) {
        const words = link.textContent + " " + link.dataset.topics;
        link.hidden = !words.toLowerCase().includes(term);
        if (!link.hidden) count++;
      }
      for (const group of groups) group.hidden = !group.querySelector(".nav-item:not([hidden])");
      if (!term) status.textContent = "";
      else if (!count) status.textContent = "No pages found. Try a shorter name.";
      else status.textContent = count === 1 ? "1 page" : count + " pages";
    }
    const pages = nav.querySelector("#ds-pages");
    const compact = window.matchMedia("(max-width: 900px)");
    compact.addEventListener("change", () => {
      if (compact.matches && pages.contains(document.activeElement)) {
        menu.setAttribute("aria-expanded", "true");
        document.activeElement.scrollIntoView({ block: "nearest" });
      } else if (!compact.matches && document.activeElement === menu) {
        search.focus();
      }
    });
    search.addEventListener("input", filter);
    menu.addEventListener("click", () => {
      const open = menu.getAttribute("aria-expanded") !== "true";
      menu.setAttribute("aria-expanded", String(open));
      if (open) search.focus();
      else menu.focus();
    });
    nav.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      if (event.target === search && search.value) {
        event.preventDefault();
        search.value = "";
        filter();
      } else if (menu.getClientRects().length && menu.getAttribute("aria-expanded") === "true") {
        menu.setAttribute("aria-expanded", "false");
        menu.focus();
      }
    });
    window.addEventListener("pageshow", filter);
  }

  function build(nav) {
    const here = current();
    let html =
      '<a class="nav-brand" href="index.html"><img src="assets/keiko-logo.svg" alt="" />' +
      '<span><span class="bt">Keiko</span><span class="bs">Design System</span></span></a>' +
      '<button class="nav-browse" type="button" aria-expanded="false" aria-controls="ds-pages">Browse</button>' +
      '<div id="ds-pages">' +
      THEME_TOGGLE +
      '<input class="nav-search" type="search" aria-label="Find a page" placeholder="Find a page" />' +
      '<div class="nav-count" role="status"></div>';
    for (const group of GROUPS) {
      html += '<div class="nav-group"><div class="nav-label">' + group.label + "</div>";
      for (const [href, label, topics = ""] of group.items) {
        const on = href === here;
        html +=
          '<a class="nav-item' +
          (on ? " on" : "") +
          '" href="' +
          href +
          '" data-topics="' +
          topics +
          '"' +
          (on ? ' aria-current="page"' : "") +
          '><span class="ni-dot"></span>' +
          label +
          "</a>";
      }
      html += "</div>";
    }
    nav.innerHTML = html + "</div>";
    nav.setAttribute("aria-label", "Design system");
    wireNavigation(nav);
  }

  const nav = document.querySelector("nav.nav[data-ds-nav]") || document.querySelector("nav.nav");
  if (nav) build(nav);
})();
