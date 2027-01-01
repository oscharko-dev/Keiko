/* help-window.js: draws the windows of help-window.html, in English or German (?lang=de). The steps
   are .c-fold lines, opened by fold.js. */
(() => {
  "use strict";
  const { german, esc, icon, file, paint } = window.KeikoSpecimen;

  /* `help` and `chevronL` are not in the icon system yet (#4976). Until they are, the page draws a
     question mark in a ring and the forward chevron turned round; it takes the real ones once they
     exist. */
  const drawn = (name) => window.LiftGlyph.names.includes(name);
  const helpSign = (size) =>
    drawn("help")
      ? icon("help", size)
      : `<span class="hw-q" style="--hw-q: ${size}px" aria-hidden="true">?</span>`;
  const backSign = (size) =>
    drawn("chevronL") ? icon("chevronL", size) : icon("chevronR", size, "hw-turned");

  const GUIDE = {
    title: ["Browsing and opening files", "Dateien durchsuchen und öffnen"],
    lead: [
      "Browse a folder, preview files and open them in the editor.",
      "Durchsuche einen Ordner, sieh dir Dateien an und öffne sie im Editor.",
    ],
    steps: [
      {
        title: ["Open a folder", "Ordner öffnen"],
        body: [
          "Enter the folder path in the path field at the top and choose Open. The tree of that folder appears.",
          "Gib den Pfad des Ordners oben in das Pfadfeld ein und wähle Öffnen. Der Baum des Ordners erscheint.",
        ],
      },
      {
        title: ["Preview a file", "Datei ansehen"],
        body: [
          "Expand folders and click a file. The preview is read-only, so nothing changes by looking.",
          "Klappe Ordner auf und klicke auf eine Datei. Die Vorschau ist schreibgeschützt, beim Ansehen ändert sich nichts.",
        ],
      },
      {
        title: ["Edit in the Editor", "Im Editor bearbeiten"],
        body: [
          "Choose Open in editor to change the file in an Editor window.",
          "Wähle Im Editor öffnen, um die Datei in einem Editor-Fenster zu ändern.",
        ],
      },
      {
        title: ["Manage files", "Dateien verwalten"],
        body: [
          "Use New file, New folder and Refresh folder in the toolbar. The file actions menu offers Rename, Duplicate and Delete; Keiko asks before it deletes.",
          "Nutze in der Werkzeugleiste Neue Datei, Neuer Ordner und Ordner aktualisieren. Das Menü Dateiaktionen bietet Umbenennen, Duplizieren und Löschen; vor dem Löschen fragt Keiko nach.",
        ],
      },
      {
        title: ["Connect it to a chat", "Mit einem Chat verbinden"],
        body: [
          "Connect the Files window to a Chat window so the chat can use Live Files context as a source.",
          "Verbinde das Dateien-Fenster mit einem Chat-Fenster, damit der Chat Live-Dateikontext als Quelle nutzen kann.",
        ],
      },
    ],
    note: {
      title: ["Good to know", "Gut zu wissen"],
      body: [
        "Secret and generated paths such as .env files, keys, node_modules or .git are never shown. Large folders show the first entries first, and long files are previewed only up to a size limit.",
        "Geheime und erzeugte Pfade wie .env-Dateien, Schlüssel, node_modules oder .git werden nie angezeigt. Große Ordner zeigen zuerst die ersten Einträge, lange Dateien werden nur bis zu einer Größengrenze angezeigt.",
      ],
    },
  };
  const OTHER_GUIDES = [
    "Chat",
    ["Chat History", "Chatverlauf"],
    "Editor",
    "Git",
    "Coding Workbench",
    ["Coding History", "Coding-Verlauf"],
    "Knowledge Pods",
    ["Settings", "Einstellungen"],
  ];
  const SPOKEN_WORD = ["path", "Pfad"];
  const OPEN_ALL = ["Open all steps", "Alle Schritte öffnen"];
  const CLOSE_ALL = ["Close all steps", "Alle Schritte schließen"];

  /* What the bar says; every state but the reading itself has paused it. */
  const STATES = {
    reading: ["Keiko is reading · step 1 of 5", "Keiko liest vor · Schritt 1 von 5"],
    listening: [
      "Keiko is listening · paused at step 1 of 5",
      "Keiko hört zu · pausiert bei Schritt 1 von 5",
    ],
    answering: [
      "Keiko is answering · paused at step 1 of 5",
      "Keiko antwortet · pausiert bei Schritt 1 von 5",
    ],
  };

  /* ── the window ──────────────────────────────────────────── */
  const iconButton = (label, sign, { name = "c-iconbtn", more = "" } = {}) =>
    `<button type="button" class="${name}" aria-label="${esc(label)}"${more}>${sign}</button>`;

  const windowButtons = (maximised) =>
    `<span class="hw-traffic">${[
      [["Minimize", "Minimieren"], "min"],
      maximised
        ? [["Restore", "Wiederherstellen"], "restore"]
        : [["Maximize", "Maximieren"], "max"],
      [["Close", "Schließen"], "close"],
    ]
      .map(([label, glyph]) => iconButton(label, icon(glyph, 16), { name: "hw-traffic-btn" }))
      .join("")}</span>`;

  const head = (sign, title, { path = "", maximised = false } = {}) =>
    `<div class="hw-head"><span class="hw-sign">${sign}</span><span class="hw-name">${esc(title)}</span>${path}${windowButtons(maximised)}</div>`;

  const FIGURE =
    '<img class="hw-figure" src="assets/avatars/preview/peek.webp" width="143" height="143" alt="" />';

  /* ── one step: closed it is its title, one click shows the text ── */
  const spoken = (body) =>
    esc(body).replace(esc(SPOKEN_WORD), (word) => `<mark class="hw-word">${word}</mark>`);

  function step(id, { title, body }, { number, open = false, read = false, focus = false }) {
    const name = number ? `${number} · ${esc(title)}` : esc(title);
    const show = number
      ? `<div class="hw-show"><button type="button" class="c-btn c-btn--sm">${esc(["Show in Keiko", "In Keiko zeigen"])}</button></div>`
      : "";
    return `<li class="c-fold"${read ? ' aria-current="step"' : ""}>
      <div class="c-fold-line">
        <button type="button" class="c-fold-toggle${focus ? " hw-focus" : ""}" id="${id}-line" aria-expanded="${open}" aria-controls="${id}">
          <span class="c-fold-name">${name}</span>
        </button>
        <span class="c-fold-arrow" aria-hidden="true">${icon("chevronR", 12)}</span>
      </div>
      <div class="c-fold-body" id="${id}"${open ? "" : " hidden"}>
        <p class="c-fold-say">${read ? spoken(body) : esc(body)}</p>${show}
      </div>
    </li>`;
  }

  function steps(id, { open, state, focus }) {
    const lines = GUIDE.steps.map((entry, n) => {
      const number = n + 1;
      return step(`${id}-${number}`, entry, {
        number,
        open: open === number,
        read: state === "reading" && open === number,
        focus: focus === number,
      });
    });
    lines.push(step(`${id}-note`, GUIDE.note, {}));
    return `<ol class="hw-steps">${lines.join("")}</ol>`;
  }

  const further = `<div class="hw-further">
      <div role="group" aria-label="${esc(["Other guides", "Weitere Anleitungen"])}">
        <span aria-hidden="true">${esc(["Other guides", "Weitere Anleitungen"])}</span>
        ${OTHER_GUIDES.map((name) => `<button type="button" class="hw-link">${esc(name)}</button>`).join("")}
      </div>
      <button type="button" class="hw-link">${esc(["Ask in a chat", "Im Chat nachfragen"])}</button>
    </div>`;

  const answer = (id) => `<div class="hw-answer">
      <p class="ds-fold-you">${esc(["You: Does Keiko ask before it deletes a file?", "Du: Fragt Keiko vor dem Löschen einer Datei nach?"])}</p>
      <p class="ds-fold-answer">${esc([
        "Yes. Delete is in the file actions menu, and Keiko asks before it deletes.",
        "Ja. Löschen steht im Menü Dateiaktionen, und vor dem Löschen fragt Keiko nach.",
      ])}</p>
      <p class="hw-source">${esc(["Source:", "Quelle:"])} <a href="#${id}-4-line">${esc(["Step 4 of 5 · Manage files", "Schritt 4 von 5 · Dateien verwalten"])}</a></p>
    </div>`;

  /* ── what stays at the bottom: the bar, the field ────────── */
  const bar = (state) => {
    const reading = state === "reading";
    const middle = reading
      ? [["Pause reading", "Vorlesen pausieren"], "pause"]
      : [["Continue reading", "Weiterlesen"], "play"];
    return `<div class="hw-bar">
      <span>${esc(STATES[state])}</span>
      <div class="hw-controls" role="group" aria-label="${esc(["Reading controls", "Vorlesen steuern"])}">
        ${iconButton(["Previous step", "Vorheriger Schritt"], backSign(18))}
        ${iconButton(middle[0], icon(middle[1], 18))}
        ${iconButton(["Next step", "Nächster Schritt"], icon("chevronR", 18))}
        ${iconButton(["Stop reading", "Vorlesen beenden"], icon("stop", 18))}
      </div>
    </div>`;
  };

  const field = ({ listening, focus }) => `<form class="c-search hw-ask${focus ? " hw-focus" : ""}">
      <input type="text" autocomplete="off" aria-label="${esc(["Question about this guide", "Frage zu dieser Anleitung"])}" placeholder="${esc(["Ask about this guide …", "Frage zur Anleitung …"])}" />
      ${iconButton(
        listening
          ? ["Turn the microphone off", "Mikrofon ausschalten"]
          : ["Talk to Keiko", "Mit Keiko sprechen"],
        icon("mic", 18),
        { more: ` aria-pressed="${listening ? "true" : "false"}"` },
      )}
      <button type="submit" class="c-composer-send" aria-label="${esc(["Send question", "Frage senden"])}" disabled>${icon("send", 18)}</button>
    </form>`;

  const pauseChoice = `<div class="hw-pause" role="group" aria-label="${esc(["Answer after a pause", "Antwort nach Pause"])}">
      <span aria-hidden="true">${esc(["Answer after a pause", "Antwort nach Pause"])}</span>
      <span class="c-seg">
        <button type="button" aria-pressed="false">${esc(["Short 1.2 s", "Kurz 1,2 s"])}</button>
        <button type="button" aria-pressed="true">${esc(["Medium 2 s", "Normal 2 s"])}</button>
        <button type="button" aria-pressed="false">${esc(["Long 3 s", "Lang 3 s"])}</button>
      </span>
    </div>`;

  const needsModel = `<div class="c-alert c-alert--hint">${icon("model", 16)}
      <span>${esc(["To answer questions, Keiko needs an active chat model.", "Für Antworten braucht Keiko ein aktives Chat-Modell."])}
      <button type="button" class="hw-link">${esc(["Open model settings", "Modelleinstellungen öffnen"])}</button></span>
    </div>`;

  function dock({ state, model = true }) {
    const listening = state === "listening";
    return `<div>${state ? bar(state) : ""}
      <div class="hw-entry">${model ? field({ listening }) : needsModel}${listening ? pauseChoice : ""}</div>
    </div>`;
  }

  function guideWindow(id, view) {
    const { state, figure = false, maximised = false } = view;
    const read = `<button type="button" class="c-btn">${icon("speaker", 16)}${esc(["Read aloud", "Vorlesen"])}</button>`;
    return `<div class="hw-win"${figure ? " data-figure" : ""}${maximised ? " data-max" : ""}>
      ${figure ? FIGURE : ""}
      ${head(helpSign(16), ["Help · Files", "Hilfe · Dateien"], { maximised })}
      <div class="hw-guide">
        <div class="hw-top"><h3>${esc(GUIDE.title)}</h3>${state ? "" : read}</div>
        <p class="hw-lead">${esc(GUIDE.lead)}</p>
        <button type="button" class="hw-link hw-all">${esc(OPEN_ALL)}</button>
        ${steps(id, view)}
        ${further}
        ${state === "answering" ? answer(id) : ""}
      </div>
      ${dock(view)}
    </div>`;
  }

  /* ── the window that is explained, with the question mark under its close button ── */
  const HINT = ["Open help for the Files window · F1", "Hilfe zum Fenster „Dateien“ öffnen · F1"];
  function filesWindow({ focus = false }) {
    const tools = [
      iconButton(["Back to previous folder", "Zum vorherigen Ordner"], backSign(16), {
        more: " disabled",
      }),
      iconButton(["Forward to next folder", "Zum nächsten Ordner"], icon("chevronR", 16), {
        more: " disabled",
      }),
      iconButton(["Open parent folder", "Übergeordneten Ordner öffnen"], icon("send", 16)),
    ];
    const PATH = "/home/user/sample";
    return `<div class="hw-win">
      ${head(icon("files", 16), ["Files", "Dateien"], { path: `<code class="hw-path">${PATH}</code>` })}
      <div class="hw-help">
        <span class="hw-hint" aria-hidden="true">${esc(HINT)}</span>
        <button type="button" class="hw-help-btn${focus ? " hw-focus" : ""}" aria-label="${esc(HINT)}">${helpSign(17)}</button>
      </div>
      <div class="hw-files">
        <div class="hw-tools">${tools.join("")}</div>
        <div class="hw-open">
          <input class="c-field" type="text" value="${PATH}" aria-label="${esc(["Folder path", "Ordnerpfad"])}" />
          <button type="button" class="c-btn c-btn--primary">${esc(["Open", "Öffnen"])}</button>
        </div>
        <div>
          <button type="button" class="c-tree-row folder">${icon("chevronR", 12)}${icon("folder", 16)}docs</button>
          <button type="button" class="c-tree-row">${file("README.md", 16)}README.md<span class="sz">3 B</span></button>
        </div>
      </div>
    </div>`;
  }

  /* ── keyboard focus, held still for the page ─────────────── */
  const focusRow = () => `<div class="hw-win hw-parts">
      <ol class="hw-steps">${step("focus-1", GUIDE.steps[0], { number: 1, focus: true })}</ol>
      ${field({ focus: true })}
    </div>`;

  const VIEWS = {
    hover: () => filesWindow({}),
    focus: () => filesWindow({ focus: true }),
    closed: (id) => guideWindow(id, {}),
    open: (id) => guideWindow(id, { open: 1 }),
    reading: (id) => guideWindow(id, { open: 1, state: "reading", figure: true }),
    listening: (id) => guideWindow(id, { open: 1, state: "listening", figure: true }),
    answering: (id) => guideWindow(id, { open: 1, state: "answering", figure: true }),
    nomodel: (id) => guideWindow(id, { model: false }),
    narrow: (id) => guideWindow(id, { open: 1, state: "reading", figure: true }),
    maximised: (id) => guideWindow(id, { open: 1, state: "reading", maximised: true }),
    parts: focusRow,
  };

  /* ── what the page itself does ───────────────────────────── */
  const linesOf = (win) => [...win.querySelectorAll(".c-fold-toggle")];
  const isOpen = (line) => line.getAttribute("aria-expanded") === "true";

  function nameOpenAll(win) {
    const all = win.querySelector(".hw-all");
    if (all) all.innerHTML = esc(linesOf(win).every(isOpen) ? CLOSE_ALL : OPEN_ALL);
  }
  function toggleAll(win) {
    const open = !linesOf(win).every(isOpen);
    for (const line of linesOf(win)) if (isOpen(line) !== open) line.click();
  }
  function choosePause(option) {
    for (const other of option.parentElement.children)
      other.setAttribute("aria-pressed", String(other === option));
  }
  function openSource(link) {
    const line = document.getElementById(link.hash.slice(1));
    if (!isOpen(line)) line.click();
    line.focus();
  }

  for (const place of document.querySelectorAll("[data-hw]")) {
    place.lang = german ? "de" : "en";
    place.innerHTML = VIEWS[place.dataset.hw](`hw-${place.dataset.hw}`);
    paint(place);
  }
  /* An empty field keeps the quiet Send of the composer. */
  document.addEventListener("input", (event) => {
    const ask = event.target.closest(".hw-ask");
    if (ask) ask.querySelector(".c-composer-send").disabled = event.target.value.trim() === "";
  });
  document.addEventListener("submit", (event) => event.preventDefault());
  document.addEventListener("click", (event) => {
    const win = event.target.closest(".hw-win");
    if (!win) return;
    const hit = (selector) => event.target.closest(selector);
    if (hit(".hw-all")) toggleAll(win);
    if (hit(".c-seg button")) choosePause(hit(".c-seg button"));
    if (hit(".hw-source a")) {
      event.preventDefault();
      openSource(hit(".hw-source a"));
    }
    nameOpenAll(win);
  });
})();
