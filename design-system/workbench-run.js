/* workbench-run.js: draws the windows of coding-workbench-run.html, one run told at its moments
   and four depths. Every text is a pair [English, German]; the page picks one with ?lang=de. */
(() => {
  "use strict";
  const {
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
    explain: EXPLAIN,
    paint: paintParts,
  } = window.KeikoSpecimen;

  /* ── the run's facts ─────────────────────────────────────── */
  const TITLE = [
    "Export the tax rate per invoice line",
    "Steuersatz je Rechnungszeile exportieren",
  ];
  const ASK = [
    "The CSV export should carry the tax rate on every line. The totals must still be right.",
    "Der CSV-Export soll in jeder Zeile den Steuersatz enthalten. Die Summen müssen weiter stimmen.",
  ];
  const PLAN = {
    read: ["Find out how the export works", "Verstehen, wie der Export arbeitet"],
    rate: ["Add the tax rate to each line", "Steuersatz in jede Zeile aufnehmen"],
    totals: ["Check the totals", "Summen prüfen"],
    round: ["Correct how tax is rounded", "Rundung der Steuer korrigieren"],
    tests: ["Extend the tests", "Tests ergänzen"],
    exports: ["Change the exports", "Exporte umstellen"],
    docs: ["Look through all changes once more", "Alle Änderungen noch einmal durchsehen"],
  };
  const EXPORT = "src/invoice/export.ts";
  const SPEC = "src/invoice/export.test.ts";
  const TAX = "src/invoice/tax.ts";
  const TEST = "npm test -- invoice";
  const FAILURE = `FAIL  src/invoice/export.test.ts > keeps the tax total
AssertionError: expected 1190.01 to be 1190
  at src/invoice/export.test.ts:48:31`;

  /* ── rows ────────────────────────────────────────────────── */
  const STATE = {
    ok: () => icon("check", 14, "wr-done"),
    pass: () => icon("check", 14, "wr-ok"),
    fail: () => icon("error", 14, "wr-bad"),
    run: () => `<span class="c-live still" aria-hidden="true"></span>`,
    todo: () => `<span class="c-todo" aria-hidden="true"></span>`,
    none: () => `<span class="wr-mark"></span>`,
  };
  const subjectOf = ({ path, mono, sub }) => {
    if (path) return `${file(path)}<span class="sub">${esc(path)}</span>`;
    if (mono) return `<span class="sub">${esc(mono)}</span>`;
    return sub ? `<span class="wr-sub">${esc(sub)}</span>` : "";
  };
  const opener = (open) => icon(open ? "chevron" : "chevronR", 12);
  const row = ({ state = "ok", name, end, mark, open, flat, ...rest }) => `
    <div class="wr-step${open ? " open" : ""}" data-state="${state}">
      <${flat ? "div" : `button type="button" aria-expanded="${Boolean(open)}"`} class="wr-row">
        ${mark ? `<span class="wr-mark">${mark}</span>` : STATE[state]()}
        <span class="nm">${esc(name)}</span>${subjectOf(rest)}
        <span class="end">${end ?? ""}${flat ? "" : opener(open)}</span>
      </${flat ? "div" : "button"}>${open ?? ""}
    </div>`;
  const think = (text, { live, open } = {}) => `
    <div class="wr-think${live ? " live" : ""}${open ? " open" : ""}">
      <button type="button" class="wr-think-hd" aria-expanded="${Boolean(open)}">
        <b>${live ? esc(["Thinking…", "Denkt nach…"]) : esc(["Thought", "Überlegung"])}</b>
        ${open ? "" : `<i>${esc(text)}</i>`}${icon("chevronR", 12)}
      </button>${open ? `<p>${esc(text)}</p>` : ""}
    </div>`;
  const words = (text) => `<p class="wf-prose">${esc(text)}</p>`;
  const WHOLE = esc(["Show the whole text", "Ganzen Text zeigen"]);
  const SHOW_WHOLE = `<button type="button" class="wr-whole" aria-expanded="false" title="${WHOLE}">${icon("chevronR", 12)}${bit("wf-name", WHOLE)}</button>`;
  const you = (text, meta, pinned = !meta) =>
    `<div class="wf-you${pinned ? "" : " wr-later"}"><small>${esc(meta ?? ["You", "Du"])}</small><span>${esc(text)}</span>${pinned ? SHOW_WHOLE : ""}</div>`;

  /* Several runs of one command stand together: when, how it ended, what changed since. */
  const attempts = (items) => `
    <div class="wr-tries">
      <button type="button" class="wr-row" aria-expanded="true">
        ${STATE[items.at(-1).ok ? "ok" : "fail"]()}
        <span class="nm">${esc(["Tests", "Tests"])}</span><span class="sub">${TEST}</span>
        <span class="end">${esc([`${items.length} attempts`, `${items.length} Versuche`])}<span class="wf-name">${esc(items.at(-1).ok ? [", passed", ", bestanden"] : [", failed", ", fehlgeschlagen"])}</span>${icon("chevron", 12)}</span>
      </button>
      <ol>${items
        .map(
          ({ at, ok, since, during, got = "1190.01" }) => `
        <li><button type="button" class="wr-row" aria-expanded="false"><span class="at">${at}</span>
          <span class="${ok ? "wr-ok" : "wr-bad"}">${esc(ok ? ["passed", "bestanden"] : ["failed", "fehlgeschlagen"])}</span>
          <span class="why">${ok ? "" : `expected ${got} to be 1190`}</span><span class="since">${since ? `${esc(["after a change in", "nach Änderung an"])} ${file(since)} <code>${since.split("/").at(-1)}</code>` : esc([`in “${PLAN[during][0]}”`, `in „${PLAN[during][1]}“`])}</span>
          <span class="end">${icon("chevronR", 12)}</span></button>
        </li>`,
        )
        .join("")}
      </ol>
    </div>`;

  /* ── one action, opened. Everything that opens has the same places: its sign, name and answer,
     when and how long with "Explain this" at the end, then what was asked, what came of it, what
     lies inside, and at the bottom the way to the original ── */
  const quiet = (glyph, label, name = "") =>
    `<button type="button" class="wf-btn ghost ${name}" title="${esc(label)}">${icon(glyph)}<span class="wf-name">${esc(label)}</span></button>`;
  const copyable = (body, what) =>
    `<div class="wr-block">${body}${quiet("copy", what, "wr-copy")}</div>`;
  /* a file and line in an output opens the file there */
  const placed = (text) =>
    esc(text).replace(/\S+/gu, (word) =>
      /\.\w+:\d/u.test(word) ? `<button type="button" class="wr-at">${word}</button>` : word,
    );
  const field = (label, body) =>
    `<div class="wr-field"><span class="k">${esc(label)}</span><div>${body}</div></div>`;
  const explained = (what) => EXPLAIN.replace("</button>", `${bit("wf-name", esc(what))}</button>`);
  const EXPLAIN_ACTION = explained([" (this action)", " (diese Aktion)"]);
  const facts = (...told) => {
    const shown = told.map((one) => `<span>${esc(one)}</span>`).join("");
    return `<div class="wr-facts"><div>${shown}</div>${EXPLAIN_ACTION}</div>`;
  };
  const ORIGINAL = `<button type="button" class="wr-row wr-deeper">${icon("inspect", 14)}<span class="nm">${esc(["Raw data", "Rohdaten"])}</span><span class="wr-sub">${esc(["call and answer", "Aufruf und Antwort"])}</span><span class="end">${icon("chevronR", 12)}</span></button>`;
  const SHOW_ALL = `<button type="button" class="more">${esc(["Show all (14 lines)", "Alle anzeigen (14 Zeilen)"])}</button>`;
  const OUTPUT =
    copyable(`<pre>${placed(FAILURE)}</pre>`, ["Copy output", "Ausgabe kopieren"]) + SHOW_ALL;
  const stepOpened = `
    <div class="wr-open">
      ${facts(["Action 22", "Aktion 22"], "14:06:38", ["4.1\u00a0s", "4,1\u00a0s"])}
      ${field(
        ["Thought", "Überlegung"],
        `<p>${esc([
          "The rate is in every line now. Before I go on I run the invoice tests, because the totals must not change.",
          "Der Satz steht jetzt in jeder Zeile. Bevor ich weitermache, starte ich die Tests für Rechnungen, weil sich die Summen nicht ändern dürfen.",
        ])}</p>`,
      )}
      ${field(["Command", "Befehl"], `<code class="wr-code">$ ${TEST}</code>`)}
      ${field(
        ["Result", "Ergebnis"],
        `<span>${esc(["The command failed, with exit code 1.", "Der Befehl ist fehlgeschlagen, mit Rückgabewert 1."])}</span>`,
      )}
      ${field(["Output", "Ausgabe"], OUTPUT)}
      ${ORIGINAL}
    </div>`;
  const RULES = `<button type="button" class="wr-source">${file("guide.pdf", 14)}<span>${esc(["Buchhaltungsregeln.pdf, page 12", "Buchhaltungsregeln.pdf, Seite 12"])}</span></button>`;
  const podOpened = `
    <div class="wr-open">
      ${facts(["Action 41", "Aktion 41"], "14:22:05", ["1.3\u00a0s", "1,3\u00a0s"])}
      ${field(
        ["Thought", "Überlegung"],
        `<p>${esc(["Accounting rounds per tax rate. I look for the written rule before I change the code.", "Die Buchhaltung rundet je Steuersatz. Ich suche die geschriebene Regel, bevor ich den Code ändere."])}</p>`,
      )}
      ${field(
        ["Question", "Frage"],
        `<span>${esc(["Rounding of tax on invoices", "Rundung der Steuer auf Rechnungen"])}</span>`,
      )}
      ${field(
        ["Result", "Ergebnis"],
        `<span>${esc(["1 passage delivered to the model.", "1 Stelle an das Modell geliefert."])}</span>`,
      )}
      ${field(
        ["Passage", "Stelle"],
        `<blockquote>${esc(["Tax is calculated on the sum of each tax rate and rounded once.", "Die Steuer wird auf die Summe je Steuersatz berechnet und einmal gerundet."])}</blockquote>${RULES}`,
      )}
      ${ORIGINAL}
    </div>`;

  /* ── chapters: the plan is the table of contents of the run ─ */
  const CHAPTER_MARK = {
    done: () => icon("check", 14, "wr-done"),
    now: () => `<span class="c-live still" aria-hidden="true"></span>`,
    held: () => icon("info", 14, "wr-info"),
    asks: () => icon("alert", 14, "wr-warn"),
    left: () => STATE.todo(),
    next: () => `<span class="c-todo" aria-hidden="true"></span>`,
  };
  const CHAPTER_WORD = {
    done: ["done", "erledigt"],
    now: ["in progress", "in Arbeit"],
    held: ["paused", "pausiert"],
    asks: ["waits for your answer", "wartet auf deine Antwort"],
    left: ["not finished", "nicht fertig"],
    next: ["to do", "offen"],
  };
  const TESTS_FAILED = bit("wr-bad", esc(["Tests failed", "Tests fehlgeschlagen"]));
  const chapterEnd = ({ steps, body, failed, yours }) => {
    const wants = yours && !body ? `<span>${esc(yours)}</span>` : "";
    return `<span class="end">${wants}${failed ? TESTS_FAILED : ""}${steps ? opener(body) : ""}</span>`;
  };
  /* A finished step keeps its failure in sight until the same check has passed. */
  const chapter = ({ key, state, steps, last, body, fresh, failed, yours }) => {
    const tag = steps ? "button" : "div";
    const opens = steps ? ` type="button" aria-expanded="${Boolean(body)}"` : "";
    return `
    <section class="wr-ch" data-state="${state}">
      <h3><${tag} class="wr-ch-hd"${opens}>
        ${failed ? STATE.fail() : CHAPTER_MARK[state]()}<span class="nm">${esc(PLAN[key])}</span>
        <span class="wf-name">${esc(CHAPTER_WORD[state])}</span>
        ${fresh ? `<span class="c-badge">${esc(["new", "neu"])}</span>` : ""}
        ${last && !body ? `<span class="last">${esc(last)}</span>` : ""}
        ${chapterEnd({ steps, body, failed, yours })}
      </${tag}></h3>${body ? `<div class="wr-ch-bd">${body}</div>` : ""}
    </section>`;
  };

  /* Several finished actions in one row: the same row as one action, its sign at the start and the
     chevron at the end. */
  const group = (text, clock) => `
    <div class="wr-step"><button type="button" class="wr-row" aria-expanded="false">${STATE.ok()}<span class="nm">${esc(text)}</span><span class="end">${clock ?? ""}${icon("chevronR", 12)}</span></button></div>`;
  const readBody = [
    group(["Read 9 files · Ran 4 searches", "9 Dateien gelesen · 4 Suchen"]),
    row({
      name: ["Agent", "Agent"],
      sub: ["Find every caller of the export", "Alle Aufrufer des Exports finden"],
      end: `<span>${esc(["report received", "Bericht erhalten"])}</span>`,
    }),
    words([
      "The export builds one row per line in export.ts; three places call it.",
      "Der Export baut in export.ts eine Zeile je Position; drei Stellen rufen ihn auf.",
    ]),
  ].join("");
  const rateBody = [
    group(["Read 4 files", "4 Dateien gelesen"]),
    row({ name: ["Edited", "Geändert"], path: EXPORT, end: change(12, 3) }),
    row({ name: ["Edited", "Geändert"], path: TAX, end: change(6, 0) }),
  ].join("");
  const LAST = {
    read: ["Three places call the export.", "Drei Stellen rufen den Export auf."],
    rate: ["Every line now carries its rate.", "Jede Zeile enthält jetzt den Steuersatz."],
    totals: ["The total is off by one cent.", "Die Summe weicht um einen Cent ab."],
  };
  const settled = (key, steps, body, failed) =>
    chapter({ key, state: "done", steps, last: LAST[key], body, failed });
  /* After the run the answer speaks for it: what a step said halfway would read as the result. */
  const closed = (key, steps, body, failed, yours) =>
    chapter({ key, state: "done", steps, body, failed, yours });
  const ahead = (...keys) => keys.map((key) => chapter({ key, state: "next" })).join("");

  /* ── the strip: how it goes in words, and one sentence on where it is ── */
  const blue = () => icon("info", 16, "wr-info");
  const amber = () => icon("alert", 16, "wr-warn");
  const GOING = {
    well: {
      mark: () => `<span class="c-live" aria-hidden="true"></span>`,
      word: ["Everything is running", "Alles läuft"],
    },
    busy: {
      mark: () => `<span class="c-live" aria-hidden="true"></span>`,
      word: ["Working", "Arbeitet"],
    },
    stuck: { mark: blue, word: ["Not making progress", "Kommt nicht voran"], closable: true },
    still: {
      mark: blue,
      word: ["One agent has gone quiet", "Ein Agent meldet sich nicht"],
      closable: true,
    },
    you: { mark: amber, word: ["One agent needs you", "Ein Agent braucht dich"] },
    waiting: { mark: blue, word: ["Waiting for the model", "Wartet auf das Modell"] },
    interrupted: { mark: amber, word: ["Interrupted", "Unterbrochen"] },
    pausing: { mark: blue, word: ["Pausing", "Wird pausiert"] },
    paused: { mark: blue, word: ["Paused", "Pausiert"] },
    drift: {
      mark: blue,
      word: ["Changes other files too", "Ändert auch andere Dateien"],
      closable: true,
    },
    stopped: { mark: blue, word: ["Stopped", "Beendet"] },
    failed: { mark: () => icon("error", 16, "wr-bad"), word: ["Failed", "Fehlgeschlagen"] },
    done: { mark: () => icon("success", 16, "wr-ok"), word: ["Done", "Fertig"] },
    ended: {
      mark: () => icon("check", 16, "wr-done"),
      word: ["This agent is done", "Dieser Agent ist fertig"],
    },
    unproven: { mark: amber, word: ["Done, not checked", "Fertig, nicht geprüft"] },
    open: {
      mark: amber,
      word: ["Done, one step is still open", "Fertig, ein Schritt ist noch offen"],
    },
    long: {
      mark: blue,
      word: ["One command takes long", "Ein Befehl dauert lange"],
      closable: true,
    },
  };
  /* one line that holds more than one sentence ends with a period, a single one does not */
  const line = (words) =>
    /[.] /.test(words[0])
      ? words.map((one) => (/[.!?…][”“]?$/.test(one) ? one : `${one}.`))
      : words;
  const strip = ({ going = "well", word, text, act = "" }, rest = "") => `
    <div class="wr-strip"${rest}><div class="wr-strip-in">
      ${GOING[going].mark()}
      <h3><button type="button" class="wr-plan" title="${esc(["Go to this place", "Zu dieser Stelle"])}">
        <b>${esc(word ?? GOING[going].word)}</b> <span>${esc(line(text))}</span>
      </button></h3><span class="wr-strip-end">${EXPLAIN}${GOING[going].closable ? `<button type="button" class="c-msg-close" aria-label="${esc(["Close notice", "Hinweis schließen"])}">${icon("close", 14)}</button>` : ""}</span>${act ? `<span class="wr-strip-act">${act}</span>` : ""}
    </div></div>`;
  /* where the plan is and how long the run works; never how long it will take */
  const at = (step, all, key, minutes) => [
    `Step ${step} of ${all}: ${PLAN[key][0]}. Running for ${minutes}\u00a0min`,
    `Schritt ${step} von ${all}: ${PLAN[key][1]}. Läuft seit ${minutes}\u00a0Min.`,
  ];

  const FILES_CHANGED = (n) =>
    n === 0
      ? ["Changes", "Änderungen"]
      : [`${n} file${n === 1 ? "" : "s"} changed`, `${n} Datei${n === 1 ? "" : "en"} geändert`];
  /* The controls of the run stand on the line that tells what it does, in every window. */
  const STOP = button(["Stop", "Beenden"], {
    glyph: "stop",
    tone: "ghost",
    help: [
      "Ends the run, like Esc. What is changed stays",
      "Beendet den Lauf, wie Esc. Was geändert ist, bleibt",
    ],
  });
  const RUNNING =
    button(["Pause", "Pausieren"], {
      glyph: "pause",
      tone: "ghost",
      help: ["Starts nothing new until you continue", "Startet nichts Neues, bis du fortsetzt"],
    }) + STOP;
  /* Continue stands where Pause stood, so a second press never hits Stop. */
  const PAUSED = button(["Continue", "Fortsetzen"], { glyph: "play", tone: "ghost" }) + STOP;

  /* ── the dock: one living line, then the composer ────────── */
  const live = (what, since, acts = RUNNING) => `
    <div class="wf-status wr-now">
      <span class="tx"><b>${esc(what)}</b> <span class="wr-since">${esc(since)}</span></span><span class="right">${acts}</span>
    </div>`;
  /* The note stays while the person types: it says where the text goes when it is not simply sent. */
  const composer = (placeholder, note) => `
    <div class="wf-box">
      <div class="ph">${esc(placeholder)}</div>${note ? `<small class="wr-goes">${esc(note)}</small>` : ""}
      <div class="bar">
        <span class="wf-chip">${icon("plus", 13)}<span class="wf-name">${esc(["Attach", "Anhängen"])}</span></span>
        <span class="wf-chip mono">deepseek-4.1-flash</span>
        <span class="wf-chip wf-xs">${icon("gauge", 13)}<span class="wf-name">${esc(["Model speed", "Modellgeschwindigkeit"])}</span></span>
        <span class="wf-chip wr-mode">${icon("shield", 13)}<span class="wf-lb">${esc(["Supervised", "Beaufsichtigt"])}</span></span>
        <span class="wf-send idle" role="img" aria-label="${esc(["Send", "Senden"])}">${icon("send", 15)}</span>
      </div>
    </div>`;
  const STEER = [
    "Write a message, it counts from the next action…",
    "Nachricht schreiben, gilt ab der nächsten Aktion…",
  ];
  /* Agents take no messages. */
  const STEER_MAIN = [
    "Write to Keiko, it counts from its next action, not for the agents…",
    "An Keiko schreiben, gilt ab Keikos nächster Aktion, nicht für die Agenten…",
  ];
  /* A message on its way stands above the composer until the next action takes it. */
  const queued = (words) =>
    `<div class="wf-status wr-now wr-asks">${icon("clock", 14)}<span class="tx"><b>${esc(["Your message is queued", "Deine Nachricht wartet"])}</b> <span class="wr-since">${esc(words)}</span></span><span class="right">${button(["Take back", "Zurücknehmen"])}</span></div>`;
  const MESSAGE = ["Write a message…", "Nachricht schreiben…"];
  const AFTER_ANSWER = [
    "What you write here is sent after your answer",
    "Was du hier schreibst, wird erst nach deiner Antwort gesendet",
  ];
  const AFTER_RUN = [
    "A message is sent when this run is over",
    "Eine Nachricht wird nach diesem Lauf gesendet",
  ];
  /* What failed stays in sight until the same check passes: a reader who skims would take the
     run for clean. */
  const FAILED = (open = "", times = ["failed", "fehlgeschlagen"]) =>
    row({
      state: "fail",
      name: ["Tests", "Tests"],
      mono: TEST,
      end: `<span class="wr-bad">${esc(times)}</span>`,
      open,
    });
  const HELP = button(["Write a message", "Nachricht schreiben"]);
  const RESUME = button(["Continue", "Fortsetzen"]);
  /* beside the buttons it is about: the note under the composer is too far away from them */
  const NO_UNDO = `<span class="wr-since">${esc(["Undo works only until you go on", "Rückgängig machen geht nur, bis du weitermachst"])}</span>`;
  const OTHER_MODEL = button(["Go on with another model", "Mit anderem Modell weiter"]);

  const check = (level, glyph, name, why, act = "") =>
    `<li class="${level}">${icon(glyph, 14)}<span>${esc(line(name))}</span><span class="why">${why}</span>${bit("end", act)}</li>`;
  /* a check that ran leads to its action */
  const opens = (level, glyph, name, why, command = TEST) =>
    `<li class="${level}"><button type="button" class="wf-check-open">${icon(glyph, 14)}<span class="tx"><span>${esc(name)}</span> <span class="why"><code>${command}</code> ${esc(why)}</span></span>${icon("chevronR", 13, "go")}</button></li>`;
  const TOUCHED = check(
    "info",
    "info",
    [
      "Keiko changed a test as well. See whether it still checks the right thing",
      "Keiko hat auch einen Test geändert. Sieh nach, ob er noch das Richtige prüft",
    ],
    `<button type="button" class="wr-at"><code>export.test.ts</code></button>`,
  );
  const PASSED =
    opens(
      "ok",
      "check",
      ["Tests passed", "Tests bestanden"],
      ["at 14:28, after Keiko's last change", "um 14:28, nach Keikos letzter Änderung"],
    ) + TOUCHED;
  const UNCHECKED =
    check(
      "todo",
      "alert",
      ["Not checked since Keiko's last change", "Seit Keikos letzter Änderung nicht geprüft"],
      `<button type="button" class="wr-at">${esc(["Last tests at 14:17: failed", "Letzte Tests um 14:17: fehlgeschlagen"])}</button>`,
      button(["Let Keiko check…", "Von Keiko prüfen lassen…"]),
    ) + TOUCHED;
  const BROKEN = opens(
    "bad",
    "error",
    ["Tests failed", "Tests fehlgeschlagen"],
    ["at 14:06", "um 14:06"],
  );
  /* What the run leaves behind, also when it was stopped or failed. Every file opens the viewer. */
  const resultCard = ({ files, more = [], took, checks, undo }) => {
    const listed = [...files, ...more];
    const sum = (i) => listed.reduce((all, one) => all + one[i], 0);
    const undoIt = [`Undo (until ${undo})`, `Rückgängig machen (bis ${undo})`];
    return `<div class="wf-turn"><div class="hd"><b role="heading" aria-level="3">${esc(FILES_CHANGED(listed.length))}</b><span>${change(sum(1), sum(2))}</span><span class="end">${esc(took)}</span></div>
      <div class="wf-files">${files
        .map(
          ([path, add, del, note]) =>
            `<button type="button">${file(path, 16)}<span class="nm">${path.split("/").at(-1)}</span><span class="dir">${path.split("/").slice(0, -1).join("/")}</span>${bit("why", esc(note))}<span class="end">${change(add, del)}${icon("chevronR", 13)}</span></button>`,
        )
        .join(
          "",
        )}${more.length ? button([`Show ${more.length} more`, `${more.length} weitere zeigen`], { tone: "ghost" }) : ""}</div>
      <ul class="wf-checks">${checks}</ul>
      <div class="acts">${button(["Review changes", "Änderungen ansehen"], { tone: "primary" })}${button(["Prepare commit", "Commit vorbereiten"])}${undo ? button(undoIt, { tone: "ghost last" }) : ""}</div></div>`;
  };
  /* The closing answer is the model's word, and says so. */
  const answer = (text, note, source) => `
    <div class="wr-answer"><small role="heading" aria-level="3">${esc(note)}</small>
      <p class="wf-prose">${esc(text)} ${quiet("copy", ["Copy answer", "Antwort kopieren"])}</p>${source}
    </div>`;

  const ENDS_UNDO = [
    "Once you go on, Undo is no longer possible",
    "Machst du weiter, geht Rückgängig machen nicht mehr",
  ];
  const NEXT = ["Reply or ask for a change…", "Antwort oder nächste Änderung…"];

  const totalsBody = (steps, { detail, opened, over }) =>
    [
      ...(steps
        ? [
            think(
              [
                "The totals come from tax.ts. I compare them with the old export.",
                "Die Summen kommen aus tax.ts. Ich vergleiche sie mit dem alten Export.",
              ],
              { open: detail },
            ),
            row({ name: ["Read", "Gelesen"], path: TAX }),
            FAILED(detail || opened ? stepOpened : ""),
          ]
        : [group(["1 thought · Read 1 file", "1 Überlegung · 1 Datei gelesen"]), FAILED()]),
      words([
        "The tax total is off by one cent. I look at the rounding next.",
        "Die Steuersumme weicht um einen Cent ab. Ich sehe mir als Nächstes die Rundung an.",
      ]),
      steps &&
        !over &&
        row({
          state: "run",
          name: ["Searching", "Sucht"],
          mono: "round(",
        }),
      over,
    ]
      .filter(Boolean)
      .join("");

  /* ── the moments ────────────────────────────────────── */
  const MOMENTS = {
    start: {
      files: 0,
      strip: {
        text: [
          "Getting an overview. Running for 1\u00a0min",
          "Verschafft sich einen Überblick. Läuft seit 1\u00a0Min.",
        ],
      },
      body: (steps) =>
        [
          you(ASK),
          steps
            ? think([
                "I should find where the export builds its rows before I change anything.",
                "Ich sollte zuerst finden, wo der Export seine Zeilen baut, bevor ich etwas ändere.",
              ]) +
              row({ name: ["Read", "Gelesen"], path: EXPORT }) +
              row({ name: ["Searched", "Gesucht"], mono: "exportInvoices(" })
            : group([
                "1 thought · Read 1 file · Ran 1 search",
                "1 Überlegung · 1 Datei gelesen · 1 Suche",
              ]),
          think(
            [
              "Three callers. One of them builds the monthly report, so the column order matters. I will add the rate as the last column and",
              "Drei Aufrufer. Einer davon baut den Monatsbericht, also ist die Reihenfolge der Spalten wichtig. Ich hänge den Satz als letzte Spalte an und",
            ],
            { live: true, open: true },
          ),
        ].join(""),
      dock: () => live(["Thinking", "Denkt nach"], "0:12") + composer(STEER),
    },
    working: {
      files: 2,
      strip: {
        going: "busy",
        text: [
          "Step 3 of 5: Check the totals. The last tests failed, the work goes on. Running for 8\u00a0min",
          "Schritt 3 von 5: Summen prüfen. Letzte Tests fehlgeschlagen, die Arbeit geht weiter. Läuft seit 8\u00a0Min.",
        ],
      },
      body: (steps, { detail, opened, over, halted, held, tail = "" }) =>
        [
          you(ASK),
          settled("read", 14, detail ? readBody : ""),
          settled("rate", 6, detail ? rateBody : ""),
          chapter({
            key: "totals",
            state: held ?? "now",
            steps: 3,
            failed: halted,
            body: totalsBody(steps, { detail, opened, over }),
          }),
          ahead("tests", "docs"),
          tail,
        ].join(""),
      dock: () =>
        live(
          ["Searching the project for “round(”", "Durchsucht das Projekt nach „round(“"],
          "0:03",
        ) + composer(STEER),
    },
    stuck: {
      files: 2,
      strip: {
        going: "stuck",
        text: [
          "“npm test -- invoice” failed for the 3rd time. Keiko keeps trying, a hint from you can help. Running for 20\u00a0min",
          "„npm test -- invoice“ ist zum 3. Mal fehlgeschlagen. Keiko versucht es weiter, ein Hinweis von dir kann helfen. Läuft seit 20\u00a0Min.",
        ],
        act: HELP,
      },
      body: (steps) =>
        [
          you(ASK),
          settled("read", 14),
          settled("rate", 6),
          settled("totals", 7, "", true),
          chapter({
            key: "round",
            state: "now",
            steps: 11,
            fresh: true,
            body: steps
              ? [
                  group([
                    "Read 3 files · Ran 4 searches · Made 2 changes",
                    "3 Dateien gelesen · 4 Suchen · 2 Änderungen",
                  ]),
                  attempts([
                    { at: "14:06", during: "totals" },
                    { at: "14:11", since: TAX },
                    { at: "14:17", since: EXPORT, got: "1189.99" },
                  ]),
                  think([
                    "Rounding per line gives 1190.01, rounding the sum gives 1189.99. Neither matches. Maybe the test expects a rounding per tax rate, but I find no rule for it.",
                    "Je Zeile gerundet ergibt 1190,01, die Summe gerundet 1189,99. Beides passt nicht. Vielleicht erwartet der Test eine Rundung je Steuersatz, aber ich finde keine Regel dafür.",
                  ]),
                ].join("")
              : [
                  group([
                    "2 thoughts · Read 3 files · Ran 4 searches · Made 2 changes",
                    "2 Überlegungen · 3 Dateien gelesen · 4 Suchen · 2 Änderungen",
                  ]),
                  FAILED("", ["failed for the 3rd time", "zum 3. Mal fehlgeschlagen"]),
                  words([
                    "The test expects 1190.00. Rounded per line it is 1190.01, rounded as a sum 1189.99. I look in the project for the rule that applies.",
                    "Der Test erwartet 1190,00. Je Zeile gerundet kommen 1190,01 heraus, als Summe gerundet 1189,99. Ich suche im Projekt nach der Regel, die gilt.",
                  ]),
                ].join(""),
          }),
          ahead("tests", "docs"),
        ].join(""),
      dock: () =>
        live(
          ["Waiting for the model", "Wartet auf das Modell"],
          ["for 1\u00a0min", "seit 1\u00a0Min."],
        ) + composer(STEER),
    },
    end: {
      files: 3,
      strip: {
        going: "done",
        text: [
          "At 14:29, after 30\u00a0min. The plan is ticked off, the last tests passed",
          "Um 14:29, nach 30\u00a0Min. Der Plan ist abgehakt, die letzten Tests sind bestanden",
        ],
      },
      body: (steps, { checked = true }) =>
        [
          you(ASK),
          closed("read", 14),
          closed("rate", 6),
          closed("totals", 7, "", !checked),
          closed(
            "round",
            16,
            steps &&
              [
                group([
                  "Read 4 files · Ran 5 searches · Made 2 changes · Ran 2 tests, both failed",
                  "4 Dateien gelesen · 5 Suchen · 2 Änderungen · 2 Tests, beide fehlgeschlagen",
                ]),
                checked ? "" : FAILED("", ["failed for the 3rd time", "zum 3. Mal fehlgeschlagen"]),
                you(
                  [
                    "Round once per tax rate, that is how accounting does it.",
                    "Bitte einmal je Steuersatz runden, so macht es die Buchhaltung.",
                  ],
                  [
                    "You, 14:21. Reached the next action after 9\u00a0s",
                    "Du, 14:21. Nach 9\u00a0s bei der nächsten Aktion angekommen",
                  ],
                ),
                row({
                  mark: mark("pod"),
                  name: ["Knowledge Pod", "Knowledge Pod"],
                  sub: ["Accounting rules", "Buchhaltungsregeln"],
                  end: `<span>${esc(["1 passage", "1 Stelle"])}</span>`,
                  open: podOpened,
                }),
                row({ name: ["Edited", "Geändert"], path: TAX, end: change(9, 7) }),
                checked
                  ? row({
                      state: "pass",
                      name: ["Tests", "Tests"],
                      mono: TEST,
                      end: `<span class="wr-ok">${esc(["passed", "bestanden"])}</span>`,
                    })
                  : "",
              ].join(""),
            !checked,
            ["1 message", "1 Nachricht"],
          ),
          closed("tests", 5),
          closed("docs", 3),
          answer(
            [
              "Every line of the CSV file now carries its tax rate, as the last column. Tax is rounded once per tax rate, as your accounting rules say, so the totals are right again.",
              "Jede Zeile der CSV-Datei enthält jetzt ihren Steuersatz, als letzte Spalte. Die Steuer wird einmal je Steuersatz gerundet, wie es eure Buchhaltungsregeln sagen. Damit stimmen die Summen wieder.",
            ],
            checked
              ? ["The model writes", "Das schreibt das Modell"]
              : [
                  "The model writes, this is not checked",
                  "Das schreibt das Modell, geprüft ist es nicht",
                ],
            RULES,
          ),
          resultCard({
            files: [
              [EXPORT, 17, 4],
              [SPEC, 9, 1],
              [TAX, 15, 7],
            ],
            took: ["29\u00a0min 48\u00a0s", "29\u00a0Min. 48\u00a0s"],
            checks: checked ? PASSED : UNCHECKED,
            undo: "14:59",
          }),
        ].join(""),
      dock: () => composer(NEXT, ENDS_UNDO),
    },
  };

  /* ── a run without a plan: the same window, from what Keiko saw ── */
  MOMENTS.noplan = {
    files: 2,
    strip: {
      going: "busy",
      text: [
        "19 actions so far. The last tests failed, the work goes on. Running for 8\u00a0min",
        "Bisher 19 Aktionen. Letzte Tests fehlgeschlagen, die Arbeit geht weiter. Läuft seit 8\u00a0Min.",
      ],
    },
    body: () =>
      [
        you(ASK),
        group([
          "Read 9 files · Ran 4 searches · Started 1 agent",
          "9 Dateien gelesen · 4 Suchen · 1 Agent gestartet",
        ]),
        group(["Made 2 changes", "2 Änderungen"], change(18, 3)),
        FAILED(),
        group(["Read 1 file", "1 Datei gelesen"]),
        row({
          state: "run",
          name: ["Searching", "Sucht"],
          mono: "round(",
        }),
      ].join(""),
    dock: () =>
      live(["Searching the project for “round(”", "Durchsucht das Projekt nach „round(“"], "0:03") +
      composer(STEER),
  };

  /* ── how a run can stand or end besides ──────────────────── */
  const TWO = [
    [EXPORT, 12, 3],
    [TAX, 6, 0],
  ];
  const SOUGHT = row({ name: ["Searched", "Gesucht"], mono: "round(" });
  const standing = ({
    going,
    text,
    act = RESUME,
    dock,
    took,
    over,
    until,
    files = TWO,
    checks = BROKEN,
    ...rest
  }) => ({
    ...MOMENTS.working,
    ...rest,
    strip: { going, text, act },
    over: Boolean(took),
    body: (steps, depth) =>
      MOMENTS.working.body(steps, {
        ...depth,
        over: SOUGHT + (over ?? ""),
        tail: took ? resultCard({ files, took, checks, undo: until }) : "",
        halted: Boolean(took),
        held: took ? "left" : "held",
      }),
    dock: dock ?? (() => composer(NEXT, until && ENDS_UNDO)),
  });
  MOMENTS.paused = standing({
    going: "paused",
    text: [
      "By you, at 14:08, in step 3 of 5: Check the totals. Nothing new starts until you continue, the run ends at 21:59 at the latest",
      "Von dir, um 14:08, in Schritt 3 von 5: Summen prüfen. Bis du fortsetzt, startet nichts Neues, der Lauf endet spätestens um 21:59",
    ],
    act: "",
    dock: () =>
      live(
        ["Latest: searched the project for “round(”", "Zuletzt: Projekt nach „round(“ durchsucht"],
        ["at 14:07", "um 14:07"],
        PAUSED,
      ) + composer(MESSAGE, ["Sending continues the run", "Senden setzt den Lauf fort"]),
  });
  MOMENTS.stopped = standing({
    going: "stopped",
    text: [
      "By you, at 14:07, after 8\u00a0min. The 2 changed files stay as they are",
      "Von dir, um 14:07, nach 8\u00a0Min. Die 2 geänderten Dateien bleiben, wie sie sind",
    ],
    act: RESUME + NO_UNDO,
    until: "14:37",
    took: ["Stopped after 8\u00a0min 12\u00a0s", "Beendet nach 8\u00a0Min. 12\u00a0s"],
  });
  MOMENTS.failed = standing({
    going: "failed",
    text: [
      "At 14:37, after 38\u00a0min. The model service could not be used for 30\u00a0min. The 2 changed files stay as they are",
      "Um 14:37, nach 38\u00a0Min. Der Modelldienst war 30\u00a0Min. nicht nutzbar. Die 2 geänderten Dateien bleiben, wie sie sind",
    ],
    act: RESUME + OTHER_MODEL + NO_UNDO,
    until: "15:07",
    took: ["Failed after 38\u00a0min 4\u00a0s", "Fehlgeschlagen nach 38\u00a0Min. 4\u00a0s"],
    over: row({
      state: "fail",
      name: ["Model call", "Modellaufruf"],
      sub: ["not usable for 30\u00a0min", "30\u00a0Min. nicht nutzbar"],
      end: `<span class="wr-bad">${esc(["failed", "fehlgeschlagen"])}</span>`,
    }),
  });

  /* The run after "Continue": the first request stays pinned, the run before is one line, and the
     card counts this run and names what is still open from before. */
  MOMENTS.again = {
    files: 3,
    strip: {
      going: "done",
      text: [
        "At 14:52, after 11\u00a0min. The plan is ticked off, the last tests passed",
        "Um 14:52, nach 11\u00a0Min. Der Plan ist abgehakt, die letzten Tests sind bestanden",
      ],
    },
    body: () =>
      [
        you(ASK),
        row({
          state: "fail",
          name: ["Run before", "Lauf davor"],
          sub: ["until 14:37, 2 files changed", "bis 14:37, 2 Dateien geändert"],
          end: `<span class="wr-bad">${esc(["failed", "fehlgeschlagen"])}</span>`,
        }),
        you(
          [
            "Go on from here. The model service could not be used for 30\u00a0min.",
            "Mach von hier weiter. Der Modelldienst war 30\u00a0Min. nicht nutzbar.",
          ],
          ["You, 14:41, with “Continue”", "Du, 14:41, mit „Fortsetzen“"],
        ),
        closed("round", 9),
        closed("tests", 5),
        closed("docs", 3),
        answer(
          [
            "Tax is now rounded once per tax rate, so the totals are right again. The test checks both.",
            "Die Steuer wird jetzt einmal je Steuersatz gerundet, damit stimmen die Summen wieder. Der Test prüft beides.",
          ],
          ["The model writes", "Das schreibt das Modell"],
          "",
        ),
        resultCard({
          files: [
            [SPEC, 9, 1],
            [TAX, 9, 7],
          ],
          took: ["11\u00a0min 6\u00a0s", "11\u00a0Min. 6\u00a0s"],
          checks:
            opens(
              "ok",
              "check",
              ["Tests passed", "Tests bestanden"],
              ["at 14:51, after Keiko's last change", "um 14:51, nach Keikos letzter Änderung"],
            ) +
            TOUCHED +
            check(
              "info",
              "info",
              [
                "1 more file from the run before, not committed yet. Undo does not touch it",
                "1 weitere Datei aus dem Lauf davor, noch ohne Commit. Rückgängig machen lässt sie, wie sie ist",
              ],
              `<button type="button" class="wr-at"><code>export.ts</code></button>`,
            ),
          undo: "15:22",
        }),
      ].join(""),
    dock: () => composer(NEXT, ENDS_UNDO),
  };

  /* Keiko was closed: what it was writing is named, because nobody saw it end. */
  MOMENTS.interrupted = standing({
    going: "interrupted",
    text: [
      "Keiko was closed at 14:07 while it changed tax.ts. The file may be incomplete, “Continue” starts with it",
      "Keiko wurde um 14:07 geschlossen, während es tax.ts änderte. Die Datei kann unvollständig sein, „Fortsetzen“ beginnt mit ihr",
    ],
    act: button(["Look at tax.ts", "tax.ts ansehen"]) + RESUME,
    files: [
      [EXPORT, 12, 3],
      [TAX, 6, 0, ["may be incomplete", "vielleicht unvollständig"]],
    ],
    checks:
      check(
        "todo",
        "alert",
        ["Not checked since Keiko's last change", "Seit Keikos letzter Änderung nicht geprüft"],
        `<button type="button" class="wr-at">${esc(["Last tests at 14:06: failed", "Letzte Tests um 14:06: fehlgeschlagen"])}</button>`,
      ) +
      check(
        "info",
        "info",
        [
          "Undo is no longer possible, Keiko was closed. Single files can be reverted in “Review changes”",
          "Rückgängig machen geht nicht mehr, Keiko wurde geschlossen. Einzelne Dateien kannst du in „Änderungen ansehen“ zurücksetzen",
        ],
        "",
      ),
    took: ["Interrupted after 8\u00a0min 20\u00a0s", "Unterbrochen nach 8\u00a0Min. 20\u00a0s"],
    over: row({
      mark: icon("alert", 14, "wr-warn"),
      name: ["Edited", "Geändert"],
      path: TAX,
      end: `<span>${esc(["may be incomplete", "vielleicht unvollständig"])}</span>`,
    }),
  });

  /* A command at work, opened: what it printed so far, and the view follows its end. */
  const LONG = {
    going: "long",
    text: [
      "“npm test” of the run has been running for 12\u00a0min. You can wait, look inside or stop the command",
      "„npm test“ des Laufs läuft seit 12\u00a0Min. Du kannst warten, hineinsehen oder den Befehl beenden",
    ],
    act: button(["Open the command", "Befehl öffnen"]),
  };
  MOMENTS.long = {
    ...MOMENTS.working,
    strip: LONG,
    body: (_steps, depth) =>
      MOMENTS.working.body(true, {
        ...depth,
        over: row({
          state: "run",
          name: ["Running tests", "Testet"],
          mono: "npm test",
          open: `
    <div class="wr-open">
      ${facts(["Action 23", "Aktion 23"], ["since 14:07:02", "seit 14:07:02"], ["12\u00a0min so far", "bisher 12\u00a0Min."])}
      ${field(["Thought", "Überlegung"], `<p>${esc(["The rounding is used in the reports too, so I run all tests this time.", "Die Rundung wird auch in den Berichten verwendet, deshalb starte ich diesmal alle Tests."])}</p>`)}
      ${field(["Command", "Befehl"], `<code class="wr-code">$ npm test</code>`)}
      ${field(["Output so far", "Ausgabe bis jetzt"], copyable(`<pre>${esc("✓ src/invoice/tax.test.ts (6 tests) 41ms\n✓ src/mail/send.test.ts (12 tests) 96ms\n  src/reports/year.test.ts  running")}</pre>`, ["Copy output", "Ausgabe kopieren"]) + `<p class="wr-quiet">${esc(["Last line 9\u00a0min ago", "Letzte Zeile vor 9\u00a0Min."])}</p>`)}
      <div class="wr-cancel">${button(["Stop this command", "Diesen Befehl beenden"], { glyph: "stop" })}<span>${esc(["The run goes on and learns that you stopped the command", "Der Lauf geht weiter und erfährt, dass du den Befehl beendet hast"])}</span></div>
      ${ORIGINAL}
    </div>`,
        }),
      }),
    dock: () =>
      live(["Running tests", "Testet"], ["for 12\u00a0min", "seit 12\u00a0Min."]) + composer(STEER),
  };

  MOMENTS.unproven = {
    ...MOMENTS.end,
    strip: {
      going: "unproven",
      text: [
        "At 14:29, after 30\u00a0min. The last tests failed, files changed after that",
        "Um 14:29, nach 30\u00a0Min. Die letzten Tests sind fehlgeschlagen, danach wurden noch Dateien geändert",
      ],
    },
    body: (steps) => MOMENTS.end.body(steps, { checked: false }),
  };

  /* ── agents: a run of runs ───────────────────────────────── */
  const AGENT_STATE = {
    you: { mark: () => icon("alert", 14, "wr-warn") },
    still: { mark: () => icon("info", 14, "wr-info") },
    work: { mark: () => `<span class="c-live still" aria-hidden="true"></span>` },
    done: { mark: () => icon("check", 14, "wr-done") },
    fail: { mark: () => icon("error", 14, "wr-bad") },
    paused: { mark: () => icon("info", 14, "wr-info") },
    stopped: { mark: () => icon("info", 14, "wr-info") },
  };
  const AGENTS = {
    csv: [
      "work",
      ["Change the CSV export", "CSV-Export umstellen"],
      ["Editing export.test.ts", "Ändert export.test.ts"],
    ],
    pdf: ["work", ["Change the PDF export", "PDF-Export umstellen"], ["Running tests", "Testet"]],
    xml: [
      "work",
      ["Change the XML export", "XML-Export umstellen"],
      ["Reading schema.xsd", "Liest schema.xsd"],
    ],
    excel: [
      "work",
      ["Change the Excel export", "Excel-Export umstellen"],
      ["Editing sheet.ts", "Ändert sheet.ts"],
    ],
    layouts: [
      "work",
      ["Find the PDF templates", "PDF-Vorlagen suchen"],
      ["Reading invoice.html", "Liest invoice.html"],
      { child: true },
    ],
    mail: [
      "work",
      ["Adjust the e-mail attachment", "E-Mail-Anhang anpassen"],
      ["Thinking", "Denkt nach"],
    ],
    print: [
      "work",
      ["Adjust the print view", "Druckansicht anpassen"],
      ["Editing print.css", "Ändert print.css"],
    ],
    partner: [
      "work",
      ["Adjust the partner interface", "Partnerschnittstelle anpassen"],
      ["Searching the project", "Durchsucht das Projekt"],
    ],
    words: [
      "work",
      ["Add the translations", "Übersetzungen ergänzen"],
      ["Editing de.json", "Ändert de.json"],
    ],
    old: [
      "work",
      ["Compare with the old export", "Mit dem alten Export vergleichen"],
      ["Reading 2025.csv", "Liest 2025.csv"],
    ],
    templates: [
      "done",
      ["Find every XML template", "Alle XML-Vorlagen finden"],
      ["Report received", "Bericht erhalten"],
    ],
    long: [
      "work",
      [
        "Find every place that calls the export with its own column order or overrides it",
        "Alle Stellen finden, die den Export mit eigener Spaltenreihenfolge aufrufen oder überschreiben",
      ],
      [
        "Reading packages/reporting/src/monthly/invoice-export-adapter.test.ts",
        "Liest packages/reporting/src/monthly/invoice-export-adapter.test.ts",
      ],
    ],
  };
  const NEEDS = { old: ["you", ["Wants to run a command", "Möchte einen Befehl ausführen"]] };
  const TOO_LONG = [
    "Failed: the request was too long for the model",
    "Fehlgeschlagen: Anfrage zu lang für das Modell",
  ];
  const FELL = {
    mail: ["fail", TOO_LONG],
  };
  const STILL = { xml: ["still", ["Nothing new for 5\u00a0min", "Seit 5\u00a0Min. nichts Neues"]] };
  const agentRow = (key, changed = {}, open = "", parent = "") => {
    const [usual, task, doing, { child } = {}] = AGENTS[key];
    const [state, now] = changed[key] ?? [usual, doing];
    return `<li class="wr-ag${child ? " child" : ""}" data-state="${state}">
      <button type="button" class="wr-ag-open"${key === open ? ' aria-current="true"' : ""}>
        ${AGENT_STATE[state].mark()}
        <span class="tx" title="${esc(task)}\n${esc(now)}"><span class="nm">${esc(task)}</span>${child ? `<span class="wf-name">${esc(["started by", "gestartet von"])} ${esc(AGENTS[parent][1])}</span>` : ""}<span class="nw">${esc(now)}</span></span>
        ${icon("chevronR", 12)}
      </button>
    </li>`;
  };
  /* Who needs the person first, then what failed, then who is quiet, then who works, then who is
     done. An agent another agent started stays under it. */
  const RANK = ["you", "fail", "still", "work", "paused", "done", "stopped"];
  const agentList = (keys, changed = {}, open = "") => {
    const families = [];
    for (const key of keys) {
      if (AGENTS[key][3]?.child) families.at(-1).push(key);
      else families.push([key]);
    }
    const rank = ([key]) => RANK.indexOf(changed[key]?.[0] ?? AGENTS[key][0]);
    const rows = families
      .toSorted((a, b) => rank(a) - rank(b))
      .flatMap((family) => family.map((key) => agentRow(key, changed, open, family[0])));
    return `<ul class="wr-ags">${rows.join("")}</ul>`;
  };
  /* One line in the conversation, one sign: the state's while someone needs the person or is
     quiet, the agents' own otherwise. A click opens their list in the Overview. */
  /* while the list is open it says the state; the line only says where the list is */
  const agentLine = ({ count, states, going }) => `
    <div class="wr-step">
      <button type="button" class="wr-row">
        ${going ? AGENT_STATE[going].mark() : mark("agent")}<b class="nm">${esc(count)}</b><span class="wr-sub">${esc(states)}</span>
        <span class="end">${icon("chevronR", 12)}</span>
      </button>
    </div>`;
  const find = (typed = "") =>
    `<div class="c-search wr-find">${icon("search", 14)}<input type="search" aria-label="${esc(["Search this task", "In dieser Aufgabe suchen"])}" value="${esc(typed)}" placeholder="${esc(["Search this task", "In dieser Aufgabe suchen"])}" />${typed ? quiet("close", ["Clear the search", "Suche leeren"]) : ""}</div>`;
  const aside = (count, states, body, typed) => `
    <aside class="wr-side" aria-label="${esc(["Overview", "Übersicht"])}">
      <div class="wf-side-hd"><b role="heading" aria-level="3">${esc(["Overview", "Übersicht"])}</b>${quiet("panelRight", ["Close the overview", "Übersicht schließen"])}</div>
      ${find(typed)}<h3><span>${esc(count)}</span><span>${esc(states)}</span></h3>${body}
    </aside>`;
  const HELD_BY = ["Compare with the old export", "Mit dem alten Export vergleichen"];
  const key = (n, label) =>
    `<button type="button" class="wf-spec-btn"><kbd class="wf-spec-key">${n}</kbd> <span>${esc(label)}</span></button>`;
  /* The question, the thing itself, what Keiko knows about it, what the agent wrote before it, and
     what each answer leads to. The text scrolls, the answers stay under it. */
  const place = (label) => `<button type="button" class="wr-at">${esc(label)}</button>`;
  const known = (label, body) => `<dt>${esc(label)}</dt><dd>${body}</dd>`;
  const said = (words) => `<span>${esc(line(words))}</span>`;
  /* what a yes makes possible, one thing per line, the same words for every command */
  const EFFECT = known(
    ["It can", "Er kann"],
    [
      ["change and delete the folder and Git history", "Ordner und Git-Verlauf ändern und löschen"],
      ["use running programs and databases", "laufende Programme und Datenbanken benutzen"],
      [
        "read the passwords these were started with",
        "Passwörter lesen, mit denen diese gestartet wurden",
      ],
      [
        "reach the internet, only through these programs",
        "ins Internet, aber nur über diese Programme",
      ],
    ]
      .map(([en, de], n, all) => {
        const end = n < all.length - 1 ? "," : "";
        return said([en + end, de + end]);
      })
      .join("<br>"),
  );
  const STARTS = known(
    ["Starts", "Startet"],
    `${place("tools/export.sh")}${said([", not changed in this run.", ", in diesem Lauf nicht geändert."])} ${place(["4 other files", "4 andere Dateien"])} ${said(["were changed.", "wurden geändert."])}`,
  );
  /* a line of several commands names the file of each */
  const STARTS_ALL = known(
    ["Starts", "Startet"],
    `${place("tools/export.sh")}${said([", not changed in this run;", ", in diesem Lauf nicht geändert;"])} ${said(["“test” from", "„test“ aus"])} ${place("package.json")}${said([", not changed either.", ", auch nicht geändert."])} ${place(["4 other files", "4 andere Dateien"])} ${said(["were changed.", "wurden geändert."])}`,
  );
  const WHY = ["Its reason", "Begründung"];
  const WHY_OLD = [
    "not checked by Keiko: “I write the invoices of 2025 into a test folder and compare the files.”",
    "von Keiko nicht geprüft: „Ich schreibe die Rechnungen von 2025 in einen Testordner und vergleiche die Dateien.“",
  ];
  const WHY_CSV = [
    "not checked by Keiko: “I look at how the new column comes out.”",
    "von Keiko nicht geprüft: „Ich sehe mir an, wie die neue Spalte herauskommt.“",
  ];
  const agentOf = (who) =>
    known(
      ["Agent", "Agent"],
      place(who) + said([", in the folder keiko-shop", ", im Ordner keiko-shop"]),
    );
  const reasonOf = (who, why) =>
    known(["Agent", "Agent"], `${place(who)}${said([": ", ": "])}${said(why)}`);
  /* Every question is this card: what is asked, the thing itself, its effect first, who and why,
     what each answer leads to. The text scrolls, the answers stay under it. */
  const option = ({ label, why }, n) =>
    `<button type="button" class="wf-spec-btn"><kbd class="wf-spec-key">${n}</kbd> <span>${esc(label)}<small>${esc(why)}</small></span></button>`;
  const questionCard = ({
    title,
    count,
    split = "",
    short,
    code,
    rows,
    after,
    keys = [],
    options = [],
    out,
  }) => {
    const explain = explained([" (this question)", " (diese Frage)"]);
    const held = ["wf-spec-card wf-spec-decision wr-held", short].filter(Boolean).join(" ");
    return `<article class="${held}">
      <div class="tx" tabindex="0" role="region" aria-label="${esc(["The question", "Die Frage"])}">
        <div class="wr-held-hd"><h3>${esc(title)}${count ? ` <small>${esc(count)}</small>` : ""}</h3>${count ? quiet("chevronR", ["Next question", "Nächste Frage"], "wr-next") : ""}${split}${explain}</div>
        ${code ? `<code class="wr-code">${code}</code>` : ""}
        <dl class="wf-spec-facts">${rows}</dl>
        <p>${esc(after)}</p>
      </div>
      <button type="button" class="wr-on" hidden>${esc(["Read on", "Weiterlesen"])}${icon("chevron", 12)}</button>
      <div class="wf-spec-actions${options.length ? " wr-options" : ""}">${options.map((one, n) => option(one, n + 1)).join("")}${keys.map((label, i) => label && key(i + 1, label)).join("")}${out ? button(out, { tone: "ghost" }) : ""}</div>
    </article>`;
  };
  /* the yes for the run is about the command, so it answers every agent that asks for it */
  const FOR_RUN = ["Allow for this run", "Für diesen Lauf erlauben"];
  const FOR_ALL = ["Allow all agents in this run", "Allen Agenten in diesem Lauf erlauben"];
  const COMMAND = "bash tools/export.sh --year 2025";
  /* what runs in which order; the line above stays exactly as it will run */
  const PARTS = known(
    ["Order", "Ablauf"],
    said([
      "3 commands. First “bash tools/export.sh --year 2025”; only if it succeeds “npm test -- export”; its output goes to “tail -5”, so Keiko will not see whether these tests pass.",
      "3 Befehle. Zuerst „bash tools/export.sh --year 2025“; nur wenn das gelingt, „npm test -- export“; dessen Ausgabe geht an „tail -5“, darum sieht Keiko nicht, ob diese Tests bestehen.",
    ]),
  );
  const commandCard = ({ count, same, parts } = {}) =>
    questionCard({
      title: ["May this agent run this command?", "Darf dieser Agent diesen Befehl ausführen?"],
      count,
      code: parts ? `${COMMAND} &amp;&amp; npm test -- export | tail -5` : COMMAND,
      rows:
        EFFECT +
        (parts ? PARTS : "") +
        (same
          ? known(
              ["Also asks", "Fragt auch"],
              `${place(AGENTS.csv[1])}${said([", the same command in the same folder", ", derselbe Befehl im selben Ordner"])} ${button(["Answer both together…", "Beide zusammen beantworten…"])}`,
            )
          : "") +
        (parts ? STARTS_ALL : STARTS) +
        agentOf(HELD_BY) +
        known(WHY, said(WHY_OLD)),
      after: [
        `“In this run” ${same ? "answers the second question too: it counts" : "counts"} for exactly this command and every agent, until the run ends or ${parts ? "one of these 2 files" : "tools/export.sh"} changes. If you deny it, the agent goes on without the command; what you write goes to Keiko, not to the agent.`,
        `„In diesem Lauf“ ${same ? "beantwortet auch die zweite Frage: Es gilt" : "gilt"} für genau diesen Befehl und jeden Agenten, bis der Lauf endet oder sich ${parts ? "eine dieser 2 Dateien" : "tools/export.sh"} ändert. Lehnst du ab, macht der Agent ohne den Befehl weiter; was du schreibst, geht an Keiko, nicht an den Agenten.`,
      ],
      keys: [
        ["Allow once", "Einmal erlauben"],
        FOR_ALL,
        ["Deny", "Ablehnen"],
        ["Deny and tell Keiko…", "Ablehnen und Keiko schreiben…"],
      ],
    });
  const BOTH = () =>
    questionCard({
      title: [
        "May these 2 agents run this command?",
        "Dürfen diese 2 Agenten diesen Befehl ausführen?",
      ],
      split: `<button type="button" class="wf-btn wr-split">${esc(["One by one", "Einzeln"])}<span class="wr-long">${esc(["", "beantworten"])}</span></button>`,
      code: COMMAND,
      rows:
        EFFECT +
        STARTS +
        reasonOf(HELD_BY, WHY_OLD) +
        reasonOf(AGENTS.csv[1], WHY_CSV) +
        known(["Folder", "Ordner"], said(["keiko-shop, for both", "keiko-shop, für beide"])),
      after: [
        "“In this run” counts for exactly this command and every agent, not only these two, until the run ends or tools/export.sh changes. If you deny it, both go on without the command; what you write goes to Keiko, not to the agents.",
        "„In diesem Lauf“ gilt für genau diesen Befehl und jeden Agenten, nicht nur diese zwei, bis der Lauf endet oder sich tools/export.sh ändert. Lehnst du ab, machen beide ohne den Befehl weiter; was du schreibst, geht an Keiko, nicht an die Agenten.",
      ],
      keys: [
        ["Allow both once", "Beiden einmal erlauben"],
        FOR_ALL,
        ["Deny", "Ablehnen"],
        ["Deny and tell Keiko…", "Ablehnen und Keiko schreiben…"],
      ],
    });
  const SCRIPTS = () =>
    questionCard({
      title: [
        "May Keiko run the scripts of this project?",
        "Darf Keiko die Skripte dieses Projekts ausführen?",
      ],
      short: "short",
      code: "npm test",
      rows:
        known(
          ["They can", "Sie können"],
          `${said(["change and delete files in the folder,", "Dateien im Ordner ändern und löschen,"])}<br>${said(["reach nothing else, no internet either", "sonst nichts, auch nicht ins Internet"])}`,
        ) +
        known(
          ["Before", "Vorher"],
          said([
            "Keiko downloads missing packages, without starting their scripts",
            "lädt Keiko fehlende Pakete herunter, ohne deren Skripte zu starten",
          ]),
        ) +
        known(
          ["Defined in", "Steht in"],
          `${place("package.json")}${said([", not changed in this run.", ", in diesem Lauf nicht geändert."])} ${place(["2 other files", "2 andere Dateien"])} ${said(["were changed.", "wurden geändert."])}`,
        ),
      after: [
        "A yes counts for all scripts Keiko checks with, not only “npm test”: “for this run” until the run ends, “always” in later tasks and in the Editor too, until you take it back in the settings. Both end when package.json changes. Without a yes the run goes on without tests.",
        "Ein Ja gilt für alle Skripte, mit denen Keiko prüft, nicht nur für „npm test“: „Für diesen Lauf“ bis zum Ende des Laufs, „immer“ auch in späteren Aufgaben und im Editor, bis du es in den Einstellungen zurücknimmst. Beides endet, wenn sich package.json ändert. Ohne Ja geht es ohne Tests weiter.",
      ],
      /* 3 is the no on every question of permission, so no number changes its meaning */
      keys: [FOR_RUN, "", ["Not now", "Jetzt nicht"]],
      out: ["Always allow for this project", "Für dieses Projekt immer erlauben"],
    });
  /* Under the list of a narrow window the question is one line: the list needs the room. */
  const TIME_LEFT = bit("wr-since", esc(["58\u00a0min left", "noch 58\u00a0Min."]));
  const asks = (who, ends = true) =>
    `<div class="wf-status wr-now wr-asks">${icon("alert", 14, "wr-warn")}<span class="tx"><b>${esc(who)}</b>${ends ? " " + TIME_LEFT : ""}</span><span class="right">${button(["To the question", "Zur Frage"])}</span></div>`;
  const ASKS = asks(["An agent waits for your answer", "Ein Agent wartet auf deine Antwort"]);
  const SPLIT = [
    "All exports should carry the tax rate. I split the work by format.",
    "Alle Exporte sollen den Steuersatz tragen. Ich teile die Arbeit nach Format auf.",
  ];
  const LARGE = [
    "Every export should carry the tax rate, also PDF and XML.",
    "Alle Exporte sollen den Steuersatz enthalten, auch PDF und XML.",
  ];
  /* The Overview holds the list: beside a wide conversation, in its place in a narrow window. */
  const agentMoment = ({
    text,
    count,
    states,
    list,
    dock,
    going,
    strip: headline = going,
    word,
    act,
    files = 4,
    listed,
    answered = "",
    says,
  }) => ({
    files,
    says,
    strip: { going: headline, word, text: text ?? at(2, 4, "exports", 9), act },
    side: listed && aside(count, states, list),
    covers: listed,
    body: () =>
      [
        you(LARGE),
        settled("read", 14),
        chapter({
          key: "exports",
          state: "now",
          steps: 2,
          body:
            words(SPLIT) +
            agentLine(
              listed
                ? { count, states: ["in the Overview", "in der Übersicht"] }
                : { count, states, going },
            ) +
            answered,
        }),
        ahead("tests", "docs"),
      ].join(""),
    dock,
  });
  const TEN = ["old", "csv", "pdf", "layouts", "xml", "excel", "mail", "print", "partner", "words"];
  const WAITS = [
    "You have 58\u00a0min to answer, then it goes on without the command. The others go on",
    "Noch 58\u00a0Min. Zeit für deine Antwort, dann macht er ohne den Befehl weiter. Die anderen arbeiten weiter",
  ];
  const TEN_AGENTS = ["10 agents", "10 Agenten"];
  const EXCEL = [
    "Latest: “Change the Excel export” is editing sheet.ts",
    "Zuletzt: „Excel-Export umstellen“ ändert sheet.ts",
  ];
  const PDF = [
    "Latest: “Change the PDF export” is running tests",
    "Zuletzt: „PDF-Export umstellen“ testet",
  ];
  const lately = (what = EXCEL) => live(what, ["4\u00a0s ago", "vor 4\u00a0s"]);
  const latest = () => lately() + composer(STEER_MAIN);
  const held =
    (card = commandCard(), what = EXCEL, note = AFTER_ANSWER) =>
    (folded) =>
      lately(what) + (folded ? ASKS : card) + composer(MESSAGE, note);
  const ONE_NEEDS = ["1 needs you, 9 working", "1 braucht dich, 9 arbeiten"];
  const TEN_WELL = {
    count: TEN_AGENTS,
    states: ["all working", "alle arbeiten"],
    list: agentList(TEN),
    dock: latest,
  };
  const TEN_NEEDS = {
    count: TEN_AGENTS,
    states: ONE_NEEDS,
    going: "you",
    text: WAITS,
    list: agentList(TEN, NEEDS),
    dock: held(),
  };
  /* every answer leaves its line at the step, with the way back while there is one */
  const ALLOWED = row({
    flat: true,
    name: ["Allowed all agents in this run, 14:05", "Allen Agenten in diesem Lauf erlaubt, 14:05"],
    mono: COMMAND,
    end: button(["Take back permission", "Erlaubnis zurücknehmen"], { tone: "ghost" }),
  });
  const TEN_STILL = {
    count: TEN_AGENTS,
    states: ["1 quiet, 9 working", "1 meldet sich nicht, 9 arbeiten"],
    going: "still",
    text: [
      "“Change the XML export”: nothing new for 5\u00a0min. The others go on, you can wait or look into it",
      "„XML-Export umstellen“: seit 5\u00a0Min. nichts Neues. Die anderen arbeiten weiter, du kannst warten oder nachsehen",
    ],
    act: button(["Open the agent", "Agent öffnen"]),
    answered: ALLOWED,
    list: agentList(TEN, STILL),
    dock: latest,
  };
  MOMENTS.agents10 = agentMoment(TEN_WELL);
  MOMENTS.agents10list = agentMoment({ ...TEN_WELL, listed: true });
  MOMENTS.agents10you = agentMoment(TEN_NEEDS);
  MOMENTS.agents10parts = agentMoment({
    ...TEN_NEEDS,
    dock: held(commandCard({ parts: true })),
  });
  MOMENTS.agents10youlist = agentMoment({ ...TEN_NEEDS, listed: true });
  const TWO_ASK = {
    word: ["2 agents need you", "2 Agenten brauchen dich"],
    text: [
      "8\u00a0min left for the first, 41 for the second. Then they go on without the command",
      "Noch 8\u00a0Min. für den ersten, 41 für den zweiten. Dann geht es ohne den Befehl weiter",
    ],
    act: button(["Give both 1 more hour", "Beiden 1 Stunde mehr geben"]),
    says: ["2 agents need you. 8\u00a0min left", "2 Agenten brauchen dich. Noch 8\u00a0Min."],
  };
  MOMENTS.agents10two = agentMoment({
    ...TEN_NEEDS,
    ...TWO_ASK,
    states: ["2 need you, 8 working", "2 brauchen dich, 8 arbeiten"],
    dock: held(commandCard({ count: ["1 of 2", "1 von 2"], same: true }), EXCEL, [
      "What you write here is sent after the last answer",
      "Was du hier schreibst, wird erst nach der letzten Antwort gesendet",
    ]),
  });
  MOMENTS.agents10both = agentMoment({
    ...TEN_NEEDS,
    ...TWO_ASK,
    states: ["2 need you, 8 working", "2 brauchen dich, 8 arbeiten"],
    dock: held(BOTH()),
  });
  MOMENTS.agents10still = agentMoment(TEN_STILL);
  MOMENTS.agent1 = agentMoment({
    count: ["1 agent", "1 Agent"],
    states: ["working", "arbeitet"],
    list: agentList(["csv"]),
    files: 1,
    dock: () =>
      live(
        [
          "Latest: “Change the CSV export” is editing export.test.ts",
          "Zuletzt: „CSV-Export umstellen“ ändert export.test.ts",
        ],
        ["6\u00a0s ago", "vor 6\u00a0s"],
      ) + composer(STEER_MAIN),
  });
  MOMENTS.agent4 = agentMoment({
    count: ["4 agents", "4 Agenten"],
    states: ["1 needs you, 2 working, 1 done", "1 braucht dich, 2 arbeiten, 1 fertig"],
    going: "you",
    text: WAITS,
    list: agentList(["old", "csv", "pdf", "templates"], NEEDS),
    listed: true,
    dock: held(commandCard(), PDF),
  });

  /* many agents: who needs the person first, the finished ones folded from the fourth on */
  MOMENTS.agents12 = agentMoment({
    count: ["12 agents", "12 Agenten"],
    states: ["1 failed, 6 working, 5 done", "1 fehlgeschlagen, 6 arbeiten, 5 fertig"],
    going: "fail",
    strip: "busy",
    text: [
      "Step 2 of 4: Change the exports. An agent failed, the work goes on. Running for 14\u00a0min",
      "Schritt 2 von 4: Exporte umstellen. Ein Agent ist fehlgeschlagen, die Arbeit geht weiter. Läuft seit 14\u00a0Min.",
    ],
    list:
      agentList(["mail", "long", "csv", "pdf", "layouts", "excel", "print"], FELL) +
      `<button type="button" class="wr-row wr-rest" aria-expanded="false">${STATE.ok()}<span class="nm">${esc(["5 done", "5 fertig"])}</span><span class="end">${icon("chevronR", 12)}</span></button>`,
    listed: true,
    dock: latest,
  });

  /* The end names what the run itself had raised: whoever comes back later saw none of it. */
  MOMENTS.agents10end = {
    files: 8,
    strip: {
      going: "done",
      text: [
        "At 14:29, after 30\u00a0min. The plan is ticked off, the last tests passed. One of 10 agents failed",
        "Um 14:29, nach 30\u00a0Min. Der Plan ist abgehakt, die letzten Tests sind bestanden. Einer von 10 Agenten ist fehlgeschlagen",
      ],
    },
    body: () =>
      [
        you(LARGE),
        closed("read", 14),
        closed("exports", 21),
        closed("tests", 6),
        closed("docs", 3),
        answer(
          [
            "All exports now carry the tax rate. The agent for the CSV export failed, so I finished its work myself.",
            "Alle Exporte enthalten jetzt den Steuersatz. Der Agent für den CSV-Export ist fehlgeschlagen, seine Arbeit habe ich selbst zu Ende gebracht.",
          ],
          ["The model writes", "Das schreibt das Modell"],
          "",
        ),
        resultCard({
          files: [
            [EXPORT, 14, 2],
            ["src/invoice/pdf.ts", 11, 3],
            [SPEC, 22, 3],
            ["src/invoice/xml.ts", 12, 2],
            ["src/invoice/sheet.ts", 16, 4],
          ],
          more: [
            ["src/mail/send.ts", 3, 1],
            ["src/print/print.css", 6, 0],
            ["src/i18n/de.json", 4, 0],
          ],
          took: ["29\u00a0min 52\u00a0s", "29\u00a0Min. 52\u00a0s"],
          checks:
            opens(
              "ok",
              "check",
              ["Tests passed", "Tests bestanden"],
              ["at 14:28, after Keiko's last change", "um 14:28, nach Keikos letzter Änderung"],
              "npm test",
            ) +
            check(
              "info",
              "info",
              ["One agent failed, without a report", "Ein Agent ist fehlgeschlagen, ohne Bericht"],
              `<button type="button" class="wr-at">${esc(AGENTS.csv[1])}</button>`,
            ) +
            TOUCHED,
          undo: "14:59",
        }),
      ].join(""),
    dock: () => composer(NEXT, ENDS_UNDO),
  };

  /* one agent opened: its order, how long, what it has so far, why, then its steps */
  const editOpened = `
    <div class="wr-open">
      ${facts(["Action 4", "Aktion 4"], "14:08:12", ["0.2\u00a0s", "0,2\u00a0s"])}
      ${field(
        ["Thought", "Überlegung"],
        `<p>${esc(["The new column goes last, so no reader of the file has to change.", "Die neue Spalte kommt ans Ende, dann muss sich kein Leser der Datei ändern."])}</p>`,
      )}
      ${field(["File", "Datei"], `<button type="button" class="wr-at">${EXPORT}</button>`)}
      ${field(
        ["Result", "Ergebnis"],
        `<span>${esc(["export.ts was changed: 6 lines added.", "export.ts wurde geändert: 6 Zeilen hinzugefügt."])}</span>`,
      )}
      ${field(
        ["Change", "Änderung"],
        `${copyable(
          `<div class="wf-diff">${[
            [41, "", "line.net,"],
            [42, "", "line.tax,"],
            [43, "+", "line.taxRate,"],
          ]
            .map(
              ([n, sign, text]) =>
                `<div class="ln${sign ? " a" : ""}"><span>${n}</span><span>${sign}</span><span>${text}</span></div>`,
            )
            .join("")}</div>`,
          ["Copy change", "Änderung kopieren"],
        )}<button type="button" class="more">${esc(["Show all (12 lines)", "Alle anzeigen (12 Zeilen)"])}</button>`,
      )}
      ${ORIGINAL}
    </div>`;
  const TASK = [
    "Add the tax rate as the last column of the CSV export. Do not change the order of the other columns.",
    "Ergänze den Steuersatz als letzte Spalte im CSV-Export. Ändere die Reihenfolge der anderen Spalten nicht.",
  ];
  const part = (label) => `<h3 class="wr-part">${esc(label)}</h3>`;
  const TO_MAIN = `<div class="wf-status wr-now wr-mute"><span class="tx"><span>${esc(["Agents take no messages.", "Agenten nehmen keine Nachrichten an."])}</span></span><span class="right">${button(["Write to Keiko", "An Keiko schreiben"])}</span></div>`;
  const EDITED = (open) =>
    row({ name: ["Edited", "Geändert"], path: EXPORT, end: change(6, 0), open });
  /* An agent is built like a run: headline, its task pinned, what there is so far, then its
     actions. When it is over, its report takes the place of "so far". */
  const byAgent = (files) => [
    `${files} file${files === 1 ? "" : "s"} by this agent`,
    `${files} Datei${files === 1 ? "" : "en"} von diesem Agenten`,
  ];
  const agentWindow = ({
    strip: headline,
    needed,
    soFar,
    acts,
    line = "",
    states = needed ? [ONE_NEEDS, NEEDS] : [TEN_WELL.states, {}],
    files = 1,
  }) => ({
    files,
    changed: byAgent(files),
    strip: headline,
    crumb: AGENTS.csv[1],
    alarm: needed,
    says: needed && ["An agent waits for your answer", "Ein Agent wartet auf deine Antwort"],
    side: aside(TEN_AGENTS, states[0], agentList(TEN, states[1], "csv")),
    body: () =>
      you(TASK, ["Task from Keiko, 14:01", "Auftrag von Keiko, 14:01"], true) +
      soFar +
      part(
        ["ended", "failed", "stopped"].includes(headline.going)
          ? ["What it thought and did", "Was er gedacht und getan hat"]
          : ["What it thinks and does", "Was er denkt und tut"],
      ) +
      acts,
    /* the question keeps its place above the composer, whatever is open */
    dock: () => line + (needed ? ASKS : "") + TO_MAIN,
  });
  const WORKS = {
    strip: {
      word: ["This agent is working", "Dieser Agent arbeitet"],
      text: [
        "For 7\u00a0min 20\u00a0s, 42,100 tokens",
        "Seit 7\u00a0Min. 20\u00a0s, 42.100 Tokens",
      ],
    },
    soFar:
      part(["So far", "Bisher"]) +
      row({ name: ["1 file changed", "1 Datei geändert"], path: EXPORT, end: change(6, 0) }) +
      row({
        flat: true,
        state: "todo",
        name: ["Tests have not run yet", "Tests sind noch nicht gelaufen"],
      }),
    line: live(
      ["Editing export.test.ts", "Ändert export.test.ts"],
      "0:06",
      button(["Stop this agent", "Diesen Agenten beenden"], { glyph: "stop", tone: "ghost" }),
    ),
  };
  const agentActs = (opened) =>
    think([
      "The monthly report reads columns by position, so the new one must come last.",
      "Der Monatsbericht liest Spalten nach Position, also muss die neue ans Ende.",
    ]) +
    group(["Read 2 files", "2 Dateien gelesen"]) +
    row({ name: ["Read", "Gelesen"], path: EXPORT }) +
    EDITED(opened ? editOpened : "") +
    row({ state: "run", name: ["Editing", "Ändert"], path: SPEC });
  MOMENTS.agentopen = agentWindow({ ...WORKS, acts: agentActs() });
  MOMENTS.agentopenyou = agentWindow({ ...WORKS, acts: agentActs(), needed: true });
  MOMENTS.agentstep = agentWindow({ ...WORKS, acts: agentActs(true) });
  MOMENTS.agentdone = agentWindow({
    files: 2,
    strip: {
      going: "ended",
      text: [
        "At 14:12, after 11\u00a0min, 58,300 tokens. Keiko has its report",
        "Um 14:12, nach 11\u00a0Min., 58.300 Tokens. Keiko hat seinen Bericht",
      ],
    },
    states: [
      ["9 working, 1 done", "9 arbeiten, 1 fertig"],
      { csv: ["done", ["Report received", "Bericht erhalten"]] },
    ],
    soFar:
      part(["Its report", "Sein Bericht"]) +
      words([
        "The tax rate is the last column of the CSV export now. The order of the other columns is the same.",
        "Der Steuersatz ist jetzt die letzte Spalte im CSV-Export. Die Reihenfolge der anderen Spalten ist gleich geblieben.",
      ]) +
      row({
        name: ["2 files changed", "2 Dateien geändert"],
        sub: "export.ts, export.test.ts",
        end: change(15, 1),
      }) +
      row({
        state: "pass",
        name: ["Tests", "Tests"],
        mono: TEST,
        end: `<span>${esc(["at 14:11", "um 14:11"])}</span><span class="wr-ok">${esc(["passed", "bestanden"])}</span>`,
      }),
    acts: group([
      "4 thoughts · Read 3 files · Made 3 changes · Ran 1 test",
      "4 Überlegungen · 3 Dateien gelesen · 3 Änderungen · 1 Test",
    ]),
  });
  MOMENTS.agentfailed = agentWindow({
    strip: {
      going: "failed",
      word: ["This agent has failed", "Dieser Agent ist fehlgeschlagen"],
      text: [
        "At 14:09, after 8\u00a0min. The request was too long for the model. Its changes stay, Keiko knows and decides how to go on",
        "Um 14:09, nach 8\u00a0Min. Die Anfrage war zu lang für das Modell. Seine Änderungen bleiben, Keiko weiß davon und entscheidet, wie es weitergeht",
      ],
    },
    states: [
      ["1 failed, 9 working", "1 fehlgeschlagen, 9 arbeiten"],
      {
        csv: ["fail", TOO_LONG],
      },
    ],
    soFar:
      part(["Its report", "Sein Bericht"]) +
      row({ flat: true, state: "none", name: ["There is no report", "Es gibt keinen Bericht"] }) +
      row({ name: ["1 file changed", "1 Datei geändert"], path: EXPORT, end: change(6, 0) }) +
      row({ flat: true, state: "none", name: ["No tests ran", "Es liefen keine Tests"] }),
    acts:
      group([
        "2 thoughts · Read 3 files · Made 1 change",
        "2 Überlegungen · 3 Dateien gelesen · 1 Änderung",
      ]) +
      row({
        state: "fail",
        name: ["Model call", "Modellaufruf"],
        sub: ["request too long", "Anfrage zu lang"],
        end: `<span class="wr-bad">${esc(["failed", "fehlgeschlagen"])}</span>`,
      }),
  });

  /* ── search: a jump into any depth, with the way back written beside it ── */
  const WORD = "1190";
  const marked = (text) => esc(text).replaceAll(WORD, `<mark>${WORD}</mark>`);
  const found = (glyph, name, at, way, on) => `
    <li class="wr-ag"><button type="button" class="wr-ag-open"${on ? ' aria-current="true"' : ""}>${glyph}
      <span class="tx"><span class="nm">${marked(name)}</span><span class="nw">${at} · ${way.map(esc).join(icon("chevronR", 10))}</span></span>${icon("chevronR", 12)}</button></li>`;
  const ROUNDS = "AssertionError: expected 1190.01 to be 1190";
  const HIT = { word: WORD, opened: true };
  MOMENTS.search = {
    ...MOMENTS.working,
    covers: true,
    says: ["3 matches", "3 Treffer"],
    side: aside(
      ["3 matches", "3 Treffer"],
      ["in the whole task, with its agents", "in der ganzen Aufgabe, mit ihren Agenten"],
      `<ul class="wr-ags">${[
        found(
          `${STATE.fail()}<span class="wf-name">${esc(["failed", "fehlgeschlagen"])}</span>`,
          ROUNDS,
          "14:06",
          [PLAN.totals, ["Action 22", "Aktion 22"]],
          true,
        ),
        found(file(SPEC, 14), "expect(total).toBe(1190)", "14:05", [
          PLAN.rate,
          ["Action 17", "Aktion 17"],
        ]),
        found(mark("agent", 14), "invoice.total === 1190", "14:01", [
          ["Find every caller of the export", "Alle Aufrufer des Exports finden"],
          ["Action 6", "Aktion 6"],
        ]),
      ].join("")}</ul>`,
      WORD,
    ),
    body: (_steps, depth) =>
      MOMENTS.working
        .body(true, { ...depth, ...HIT })
        .replace(/(expected )1190(\.01 to be )1190/u, "$1<mark>1190</mark>$2<mark>1190</mark>") +
      `<button type="button" class="wf-jump">${icon("chevron", 12)}<span>${esc(["Latest", "Zum Neuesten"])}</span></button>`,
  };

  /* ── where the way down ends, it says so ─────────────────── */
  const ends = () => `
    <div class="wr-open">
      ${field(["Thought", "Überlegung"], `<span>${esc(["There is no thought for this action.", "Zu dieser Aktion gibt es keine Überlegung."])}</span>`)}
      ${field(["Output", "Ausgabe"], `<span>${esc(["The command printed nothing.", "Der Befehl hat nichts ausgegeben."])}</span>`)}
      ${field(["Output", "Ausgabe"], `<span>${esc(["The model was given the first 2,000 of 9,412 lines. Keiko cannot show the rest here.", "Das Modell bekam die ersten 2.000 von 9.412 Zeilen. Den Rest kann Keiko hier nicht zeigen."])}</span>`)}
      ${field(["Result", "Ergebnis"], `<span>${esc(["The command goes on in the background, there is no exit code yet.", "Der Befehl läuft im Hintergrund weiter, es gibt noch keinen Rückgabewert."])}</span>`)}
      ${field(["Question", "Frage"], `<span>${esc(["Expired at 14:32 without your answer. The agent went on without the command.", "Um 14:32 ohne deine Antwort verfallen. Der Agent machte ohne den Befehl weiter."])}</span>`)}
      ${field(["Call", "Aufruf"], `<span>https://ci:<span class="wr-hid">${esc(["hidden", "verborgen"])}</span>@npm.keiko-shop.example. ${esc(["Keiko took this for a password and hides it.", "Keiko hält das für ein Passwort und verbirgt es."])}</span>`)}
      ${field(["File", "Datei"], `<span>${esc(["export.old.ts no longer exists. The change of 14:08 is still here.", "export.old.ts gibt es nicht mehr. Die Änderung von 14:08 steht noch hier."])}</span>`)}
      ${field(["Actions", "Aktionen"], `<span>${esc(["This run is from before the update. Only your request and the answer were kept.", "Dieser Lauf ist von vor dem Update. Aufbewahrt sind nur deine Anfrage und die Antwort."])}</span>`)}
    </div>`;
  for (const mount of document.querySelectorAll("[data-wr-ends]")) {
    mount.innerHTML = ends();
    paintParts(mount);
  }

  /* ── raw data: the innermost thing, in the shared viewer, built like all the others ── */
  const raw = (foot = "") => `
    <div class="wr-raw" role="dialog" aria-modal="true" aria-label="${esc(["Raw data, action 22 of 23", "Rohdaten, Aktion 22 von 23"])}">
      <div class="hd">${icon("inspect", 16)}${path([{ name: TITLE }, { name: PLAN.totals }, { name: ["Action 22", "Aktion 22"] }, { name: ["Raw data", "Rohdaten"] }])}
        <span class="act">${quiet("chevronR", ["Previous action", "Vorherige Aktion"], "wr-prev")}${quiet("chevronR", ["Next action", "Nächste Aktion"])}${quiet("copy", ["Copy all", "Alles kopieren"])}${quiet("close", ["Close", "Schließen"])}</span></div>
      ${strip({
        going: "failed",
        word: ["Tests failed", "Tests fehlgeschlagen"],
        text: [
          "At 14:06:38, for 4.1\u00a0s. This command has not run again since",
          "Um 14:06:38, 4,1\u00a0s lang. Dieser Befehl lief seitdem nicht noch einmal",
        ],
      })}
      <div class="bd" tabindex="0" role="region" aria-label="${esc(["Call and answer", "Aufruf und Antwort"])}">
      <h3>${esc(["Call", "Aufruf"])}</h3><pre>{
  "command": "${TEST}"
}</pre>
      <h3>${esc(["Answer", "Antwort"])}<span>${esc(["complete, 14 lines", "vollständig, 14 Zeilen"])}</span></h3><pre>> keiko-shop@2.4.0 test
> vitest run invoice

Registry https://ci:<span class="wr-hid">${esc(["hidden", "verborgen"])}</span>@npm.keiko-shop.example

 ✓ src/invoice/tax.test.ts (6 tests) 41ms
 ❯ src/invoice/export.test.ts (4 tests | 1 failed) 88ms

${placed(FAILURE)}

 Test Files  1 failed | 1 passed (2)
      Tests  1 failed | 9 passed (10)</pre>
      <h3>${esc(["Details", "Details"])}</h3><dl>${[
        [["Started", "Beginn"], "14:06:38.412"],
        [
          ["Duration", "Dauer"],
          ["4,118\u00a0ms", "4.118\u00a0ms"],
        ],
        [["Model", "Modell"], "deepseek-4.1-flash"],
        [
          ["Model call", "Modellaufruf"],
          [
            "18,400 tokens read, 212 written, 96 of them for the thought",
            "18.400 Tokens gelesen, 212 geschrieben, davon 96 für die Überlegung",
          ],
        ],
        [["Tool", "Werkzeug"], "shell"],
        [["Exit code", "Rückgabewert"], "1"],
      ]
        .map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`)
        .join("")}</dl>
      <p>${esc(["Keiko hides what it recognises as a password or key. What the model was given to read before this call is not shown here.", "Keiko verbirgt, was es als Passwort oder Schlüssel erkennt. Was das Modell vor diesem Aufruf zu lesen bekam, steht hier nicht."])}</p></div>${foot}
    </div>`;

  /* A question that comes while the original is open: it keeps its place at the foot. */
  const KEIKO_NEEDS = {
    going: "you",
    word: ["Keiko needs you", "Keiko braucht dich"],
    text: ["You have 58\u00a0min to answer", "Noch 58\u00a0Min. Zeit für deine Antwort"],
  };
  /* nothing runs before the yes, so the row carries the sign of the question and not the dot */
  const WAITING = row({
    mark: icon("alert", 14, "wr-warn"),
    name: ["Tests", "Tests"],
    mono: "npm test",
    end: `<span>${esc(["waits for you", "wartet auf dich"])}</span>`,
  });
  /* Only where checks run through Keiko itself, today Windows and Linux: there is no plan there. */
  MOMENTS.scripts = {
    files: 2,
    strip: {
      ...KEIKO_NEEDS,
      text: [
        "Before the first test: you have 58\u00a0min to answer, then it goes on without tests",
        "Vor dem ersten Test: noch 58\u00a0Min. Zeit für deine Antwort, dann geht es ohne Tests weiter",
      ],
    },
    body: () =>
      [
        you(ASK),
        group(["Read 9 files · Ran 4 searches", "9 Dateien gelesen · 4 Suchen"]),
        group(["Made 2 changes", "2 Änderungen"], change(18, 3)),
        WAITING,
      ].join(""),
    dock: () =>
      live(
        ["Waiting for your answer", "Wartet auf deine Antwort"],
        ["for 2\u00a0min", "seit 2\u00a0Min."],
        STOP,
      ) +
      SCRIPTS() +
      composer(MESSAGE, AFTER_RUN),
  };
  /* The model asks: its words, its answers to choose from, and the way out without a number, so
     that no key ends a run. An own answer goes where one always writes. */
  MOMENTS.choice = {
    ...MOMENTS.working,
    body: (steps, depth) => MOMENTS.working.body(steps, { ...depth, over: SOUGHT, held: "asks" }),
    strip: {
      ...KEIKO_NEEDS,
      text: [
        "The model asks you something. The run waits until 21:59 at most, then it ends",
        "Das Modell fragt dich etwas. Der Lauf wartet höchstens bis 21:59, dann endet er",
      ],
    },
    dock: () =>
      live(
        ["Waiting for your answer", "Wartet auf deine Antwort"],
        ["for 2\u00a0min", "seit 2\u00a0Min."],
        STOP,
      ) +
      questionCard({
        title: ["How should the tax be rounded?", "Wie soll die Steuer gerundet werden?"],
        short: "few",
        rows:
          known(
            ["Asked by", "Fragt"],
            said([
              "the model. These are its words and its suggestions",
              "das Modell. Das sind seine Worte und seine Vorschläge",
            ]),
          ) +
          known(
            WHY,
            said([
              "“The project does both, and the two differ by one cent.”",
              "„Im Projekt gibt es beides, und die beiden weichen um einen Cent ab.“",
            ]),
          ),
        after: [
          "Your answer goes to the model, nothing else is allowed by it.",
          "Deine Antwort geht an das Modell, erlaubt wird damit nichts.",
        ],
        options: [
          {
            label: ["Once per tax rate", "Einmal je Steuersatz"],
            why: [
              "The invoice in the test then comes to 1190.00",
              "Die Rechnung im Test ergibt dann 1190,00",
            ],
          },
          {
            label: ["On every line by itself", "Jede Zeile einzeln"],
            why: [
              "The invoice in the test then comes to 1190.01",
              "Die Rechnung im Test ergibt dann 1190,01",
            ],
          },
        ],
        out: ["Stop the run without an answer", "Lauf ohne Antwort beenden"],
      }) +
      composer(
        ["Or write your own answer…", "Oder eine eigene Antwort schreiben…"],
        ["Goes to the model as your answer", "Geht als deine Antwort an das Modell"],
      ),
  };
  MOMENTS.queued = {
    ...MOMENTS.working,
    says: ["Your message is queued", "Deine Nachricht wartet"],
    body: (steps, depth) =>
      MOMENTS.working.body(steps, {
        ...depth,
        over: SOUGHT + row({ state: "run", name: ["Running tests", "Testet"], mono: TEST }),
      }),
    dock: () =>
      live(["Running tests", "Testet"], "0:41") +
      queued([
        "until the next action: “Round once per tax rate.”",
        "auf die nächste Aktion: „Runde einmal je Steuersatz.“",
      ]) +
      composer(STEER),
  };
  MOMENTS.asked = {
    ...MOMENTS.choice,
    foot: asks(["Keiko waits for your answer", "Keiko wartet auf deine Antwort"], false),
  };
  const DEPTHS = {
    1: { moment: "working" },
    2: { moment: "working", steps: true },
    3: { moment: "working", steps: true, opened: true },
    4: { moment: "working", steps: true, opened: true, raw: true },
    asked: { moment: "asked", steps: true, opened: true, raw: true },
  };

  const headAct = (glyph, label, name = "", count = "", shown = undefined) => {
    const counted = count ? `<span class="wr-n" aria-hidden="true">${count}</span>` : "";
    return `<button type="button" class="wf-btn ghost ${name}" title="${esc(label)}"${attr("aria-expanded", shown)}>${icon(glyph)}${counted}<span class="wf-lb">${esc(label)}</span></button>`;
  };
  /* whatever is open, the way back to the run says that it needs the person */
  const ALARM = `${icon("alert", 14, "wr-warn")}<span class="wf-name">${esc(["Needs you:", "Braucht dich:"])}</span>`;
  const headOf = (m, rest) =>
    `<div class="wf-head"${rest}>${m.alarm ? "" : mark("workbench", 16)}${path(m.crumb ? [{ name: TITLE, sign: m.alarm ? ALARM : "" }, { name: m.crumb }] : [{ name: TITLE }])}
        <span class="act">${headAct("compare", m.changed ?? FILES_CHANGED(m.files), "", m.files || "")}${headAct("panelRight", ["Overview", "Übersicht"], "wf-over", "", Boolean(m.side))}<button type="button" class="wf-btn ghost" aria-haspopup="menu" aria-expanded="false">${icon("ellipsis")}<span class="wf-name">${esc(["More actions", "Weitere Aktionen"])}</span></button></span></div>`;
  /* the one place that speaks, whatever is open over it */
  const ENDS = new Set(["done", "unproven", "stopped", "failed", "interrupted"]);
  const spoken = ({ says, files, strip: { word, going = "well" } }) => {
    const first = word ?? GOING[going].word;
    const changed = files && ENDS.has(going) ? FILES_CHANGED(files) : null;
    const end = changed ? first.map((one, i) => `${one}, ${changed[i]}`) : first;
    return `<output class="wf-name">${esc(says ?? end)}</output>`;
  };
  function windowOf({ moment, raw: showRaw, ...depth }, size, wide) {
    const m = MOMENTS[moment];
    const beside = Boolean(m.side) && size === "large" && wide;
    const covers = Boolean(m.covers) && !beside;
    const rest = showRaw ? " inert" : "";
    const over = showRaw ? `<div class="wr-shade">${raw(m.foot)}</div>` : "";
    return `<figure class="wf-win wr-win" data-size="${size}" data-moment="${moment}"${beside ? " data-side" : ""} lang="${german ? "de" : "en"}" aria-label="${esc(["Coding Workbench during a run", "Coding Workbench während eines Laufs"])}">
      ${headOf(m, rest)}${beside ? m.side : ""}
      ${spoken(m)}
      ${strip(m.strip, rest)}
      ${covers ? m.side : `<div class="wf-scroll" tabindex="0" role="region" aria-label="${esc(["Conversation", "Gespräch"])}"${rest}><div class="wf-col">${m.body(depth.steps, depth)}</div></div>`}
      <div class="wf-dock"${rest}><div class="wf-dock-in">${m.dock(covers)}</div></div>${over}
    </figure>`;
  }

  /* The view follows the chapter at work, not the steps still to come, and what matters in it
     starts right under the pinned request, never half behind it. */
  function edgeOf(root, view) {
    const top = view.getBoundingClientRect().top;
    const pinned = root.querySelector(".wf-you:not(.wr-later)")?.getBoundingClientRect().bottom;
    return Math.max(top, pinned ?? top);
  }
  function follow(root, view) {
    view.scrollTop = view.scrollHeight;
    // the run is over: its result matters, and what the model says about it is read from its start
    const said = root.querySelector(".wr-answer");
    if (said)
      view.scrollTop += Math.min(0, said.getBoundingClientRect().top - edgeOf(root, view) - 8);
    if (root.querySelector(".wf-turn")) return;
    const opened = root.querySelector(".wr-open")?.closest(".wr-step");
    const now = root.querySelector(
      '.wr-ch:is([data-state="now"], [data-state="held"], [data-state="asks"])',
    );
    const under = (el) => el.getBoundingClientRect().top - edgeOf(root, view) - 8;
    if (now && (opened || under(now) < 0)) view.scrollTop += under(now);
    const room = view.getBoundingClientRect().bottom - 160;
    if (opened && (!now || opened.getBoundingClientRect().top > room))
      view.scrollTop += under(opened);
    // a command still at work is read from its end: the last lines and the way to stop it
    showEnd(view, root.querySelector(".wr-open .wr-cancel"));
  }
  const showEnd = (view, end) => {
    if (end) view.scrollTop += Math.max(0, bottomOf(end) + 8 - bottomOf(view));
  };

  /* In a low window the request is one line; it opens where its text is cut. An agent's task is
     what its reader came for, so it starts open. */
  function openRequest(root) {
    const request = root.querySelector(".wf-you:not(.wr-later)");
    const whole = request?.querySelector(".wr-whole");
    const text = request?.querySelector(":scope > span");
    if (!whole) return;
    const show = (open) => {
      request.toggleAttribute("data-open", open);
      whole.setAttribute("aria-expanded", String(open));
    };
    const cut = () =>
      text.scrollWidth > text.clientWidth || text.scrollHeight > text.clientHeight + 2;
    const look = () => {
      if (request.dataset.cut === "" || !cut()) return;
      request.dataset.cut = "";
      show(root.querySelector(".wf-head .c-crumbs > button") !== null);
    };
    whole.addEventListener("click", () => show(request.dataset.open === undefined));
    new window.ResizeObserver(look).observe(text);
    look();
  }
  /* The answers stay in view, so whatever of the question is still hidden has to say so. Where the
     command and its whole effect find no room above the answers, the card scrolls in one piece: then
     nobody can allow before the effect has passed by. */
  function readOn(root) {
    const card = root.querySelector(".wr-held");
    if (!card) return;
    const text = card.querySelector(".tx");
    const more = card.querySelector(".wr-on");
    const dock = card.closest(".wf-dock");
    const effect = text.querySelector("dd") ?? text;
    const scroller = () => (card.dataset.whole === undefined ? text : dock);
    const left = () => {
      if (card.dataset.whole !== undefined)
        return more.nextElementSibling.getBoundingClientRect().top + 24 > bottomOf(dock);
      return text.scrollHeight - text.clientHeight - text.scrollTop > 1;
    };
    const look = () => {
      if (scroller().scrollHeight > scroller().clientHeight + 1) more.hidden = false;
      more.classList.toggle("read", !left());
    };
    const over = (el) => el.scrollHeight > el.clientHeight + 1;
    const fit = () => {
      const { scrollTop } = scroller();
      delete card.dataset.whole;
      /* "Read on" takes room as well, so it has to stand there before the effect is measured */
      look();
      const needed = bottomOf(effect) - text.getBoundingClientRect().top + text.scrollTop;
      card.toggleAttribute("data-whole", needed > text.clientHeight || over(card) || over(dock));
      scroller().scrollTop = scrollTop;
      look();
    };
    text.addEventListener("scroll", look);
    dock.addEventListener("scroll", look);
    more.addEventListener("click", () => {
      scroller().scrollBy({ top: scroller().clientHeight - 64 });
      if (!left()) text.focus({ preventScroll: true });
    });
    /* larger letters or a lower window hide text later on */
    const watch = new window.ResizeObserver(fit);
    for (const one of [root.querySelector(".wr-win"), ...text.children]) watch.observe(one);
    fit();
  }
  const bottomOf = (el) => el.getBoundingClientRect().bottom;

  function paint(root) {
    paintParts(root);
    openRequest(root);
    readOn(root);
    const view = root.querySelector(".wf-scroll");
    if (view) follow(root, view);
  }

  /* Under this width the Overview takes the place of the conversation. */
  const WIDE = 880;
  function draw(stage) {
    const { run = "working", size = "large", depth, detail } = stage.dataset;
    const mount = stage.querySelector(".wr-mount");
    const shown = depth
      ? DEPTHS[depth]
      : { moment: run, steps: detail === "true", detail: detail === "true" };
    mount.innerHTML = windowOf(shown, size, mount.clientWidth >= WIDE);
    paint(mount);
    for (const b of stage.querySelectorAll(".wf-switch button")) {
      const [name, value] = b.dataset.set.split("=");
      b.setAttribute("aria-pressed", String((stage.dataset[name] ?? "") === value));
    }
  }

  for (const stage of document.querySelectorAll("[data-wr]")) {
    for (const [name, value] of query) if (name in stage.dataset) stage.dataset[name] = value;
    stage.addEventListener("click", (event) => {
      const b = event.target.closest(".wf-switch button");
      if (!b) return;
      const [name, value] = b.dataset.set.split("=");
      stage.dataset[name] = value;
      draw(stage);
    });
    draw(stage);
    const mount = stage.querySelector(".wr-mount");
    let wide = mount.clientWidth >= WIDE;
    new window.ResizeObserver(() => {
      if (wide === mount.clientWidth >= WIDE) return;
      wide = !wide;
      draw(stage);
    }).observe(mount);
  }

  /* every headline once, in the order of the table */
  const HEADLINES = [
    { text: at(2, 5, "rate", 4) },
    {
      going: "waiting",
      word: ["Not started yet", "Noch nicht gestartet"],
      text: [
        "Waiting for free memory. It helps to close other programs",
        "Wartet auf freien Arbeitsspeicher. Es hilft, andere Programme zu schließen",
      ],
    },
    MOMENTS.working.strip,
    MOMENTS.scripts.strip,
    MOMENTS.agents10you.strip,
    MOMENTS.agents10two.strip,
    MOMENTS.stuck.strip,
    {
      going: "drift",
      text: [
        "You named src/invoice, send.ts in src/mail changed as well. Running for 9\u00a0min",
        "Du hast src/invoice genannt, auch send.ts in src/mail wurde geändert. Läuft seit 9\u00a0Min.",
      ],
      act: HELP,
    },
    {
      going: "stuck",
      word: ["One agent is not making progress", "Ein Agent kommt nicht voran"],
      text: [
        "“Change the CSV export”: “npm test -- csv” failed for the 3rd time. The others go on",
        "„CSV-Export umstellen“: „npm test -- csv“ ist zum 3. Mal fehlgeschlagen. Die anderen arbeiten weiter",
      ],
      act: button(["Open the agent", "Agent öffnen"]),
    },
    MOMENTS.long.strip,
    MOMENTS.agents10still.strip,
    {
      going: "waiting",
      text: [
        "The model service cannot be used right now. Keiko has been trying for 3\u00a0min",
        "Der Modelldienst ist gerade nicht nutzbar. Keiko versucht es seit 3\u00a0Min.",
      ],
      act: OTHER_MODEL,
    },
    {
      going: "pausing",
      text: [
        "“npm test” still runs to its end. After that nothing new starts, and the 10 agents start nothing new either",
        "„npm test“ läuft noch zu Ende. Danach startet nichts Neues, auch nicht bei den 10 Agenten",
      ],
    },
    MOMENTS.paused.strip,
    {
      going: "waiting",
      word: ["One command still runs", "Ein Befehl läuft noch"],
      text: [
        "The last tests passed. “npm run dev” goes on until you stop it, at most until 21:59, then “Prepare commit” and “Undo” come",
        "Die letzten Tests sind bestanden. „npm run dev“ läuft, bis du ihn beendest, höchstens bis 21:59, dann kommen „Commit vorbereiten“ und „Rückgängig machen“",
      ],
    },
    {
      going: "ended",
      word: ["Undone", "Rückgängig gemacht"],
      text: [
        "By you, at 14:40. 3 files are as before your request, you can restore the changes until 14:59",
        "Von dir, um 14:40. 3 Dateien sind wie vor deiner Anfrage, du kannst die Änderungen bis 14:59 wiederherstellen",
      ],
    },
    {
      going: "stopped",
      word: ["Stopping", "Wird beendet"],
      text: [
        "10 agents and “npm test” are being ended. What is changed stays",
        "10 Agenten und „npm test“ werden beendet. Was geändert ist, bleibt",
      ],
      act: "",
    },
    {
      going: "interrupted",
      word: ["Something may still be running", "Vielleicht läuft noch etwas"],
      text: [
        "Keiko cannot confirm that a program of this run has ended. Files in this folder may still change. Restarting the computer ends it",
        "Keiko kann nicht bestätigen, dass ein Programm dieses Laufs beendet ist. Dateien in diesem Ordner können sich noch ändern. Ein Neustart des Computers beendet es",
      ],
      act: button(["Check again", "Erneut prüfen"]) + RESUME,
    },
    {
      going: "stopped",
      text: [
        "By you, at 14:08, after 9\u00a0min. The 10 agents ended with it, the 4 changed files stay",
        "Von dir, um 14:08, nach 9\u00a0Min. Die 10 Agenten endeten mit ihm, die 4 geänderten Dateien bleiben",
      ],
      act: RESUME + NO_UNDO,
    },
    MOMENTS.interrupted.strip,
    {
      going: "interrupted",
      text: [
        "Keiko was closed at 14:12 while 4 files were being changed. They may be incomplete. 10 agents ended with it",
        "Keiko wurde um 14:12 geschlossen, während 4 Dateien geändert wurden. Sie können unvollständig sein. 10 Agenten endeten damit",
      ],
      act: button(["Look at the 4 files", "Die 4 Dateien ansehen"]) + RESUME,
    },
    {
      going: "interrupted",
      text: [
        "Keiko was closed at 14:07 while it commented in Jira. Look there first whether the comment arrived, Keiko never sends it again by itself",
        "Keiko wurde um 14:07 geschlossen, während es in Jira kommentierte. Sieh zuerst dort nach, ob der Kommentar angekommen ist, Keiko schickt ihn nie von selbst noch einmal",
      ],
      act: button(["Open SHOP-214", "SHOP-214 öffnen"]) + RESUME,
    },
    MOMENTS.failed.strip,
    MOMENTS.end.strip,
    {
      going: "ended",
      word: ["Done", "Fertig"],
      text: [
        "At 14:03, after 4\u00a0min. Nothing was changed",
        "Um 14:03, nach 4\u00a0Min. Es wurde nichts geändert",
      ],
    },
    {
      going: "ended",
      word: ["Done, without a check", "Fertig, ohne Prüfung"],
      text: [
        "At 14:03, after 4\u00a0min. No check ran that Keiko can count",
        "Um 14:03, nach 4\u00a0Min. Es lief keine Prüfung, die Keiko werten kann",
      ],
    },
    {
      going: "ended",
      word: ["Done, tests failed", "Fertig, Tests fehlgeschlagen"],
      text: [
        "At 14:03, after 4\u00a0min. 2 of 10 tests failed, nothing was changed",
        "Um 14:03, nach 4\u00a0Min. 2 von 10 Tests sind fehlgeschlagen, geändert wurde nichts",
      ],
    },
    MOMENTS.unproven.strip,
    {
      going: "open",
      text: [
        "At 14:29, after 30\u00a0min. The last tests passed, GitHub refused the push",
        "Um 14:29, nach 30\u00a0Min. Die letzten Tests sind bestanden, GitHub hat den Push abgelehnt",
      ],
    },
    MOMENTS.agentopen.strip,
    {
      going: "you",
      word: ["This agent needs you", "Dieser Agent braucht dich"],
      text: ["You have 58\u00a0min to answer", "Noch 58\u00a0Min. Zeit für deine Antwort"],
    },
    {
      going: "paused",
      word: ["This agent is paused", "Dieser Agent ist pausiert"],
      text: ["With the run, since 14:08", "Mit dem Lauf, seit 14:08"],
    },
    {
      going: "stuck",
      word: ["This agent is not making progress", "Dieser Agent kommt nicht voran"],
      text: [
        "“npm test -- csv” failed for the 3rd time. You can wait or stop it",
        "„npm test -- csv“ ist zum 3. Mal fehlgeschlagen. Du kannst warten oder ihn beenden",
      ],
    },
    {
      going: "still",
      word: ["This agent has gone quiet", "Dieser Agent meldet sich nicht"],
      text: [
        "Nothing new for 5\u00a0min. You can wait or stop it",
        "Seit 5\u00a0Min. nichts Neues. Du kannst warten oder ihn beenden",
      ],
    },
    {
      going: "long",
      word: ["One command of this agent takes long", "Ein Befehl dieses Agenten dauert lange"],
      text: [
        "“npm test -- csv” has been running for 12\u00a0min. You can wait or stop the agent",
        "„npm test -- csv“ läuft seit 12\u00a0Min. Du kannst warten oder den Agenten beenden",
      ],
    },
    MOMENTS.agentdone.strip,
    MOMENTS.agentfailed.strip,
    {
      going: "stopped",
      word: ["This agent was stopped", "Dieser Agent wurde beendet"],
      text: [
        "By you, at 14:10. Its changes stay, Keiko knows and decides how to go on",
        "Von dir, um 14:10. Seine Änderungen bleiben, Keiko weiß davon und entscheidet, wie es weitergeht",
      ],
    },
  ];
  for (const list of document.querySelectorAll("[data-wr-headlines]")) {
    list.innerHTML = HEADLINES.map((one) => strip(one)).join("");
    paintParts(list);
  }
  if (german) {
    for (const node of document.querySelectorAll("[data-de]")) {
      node.textContent = node.dataset.de;
      node.lang = "de";
    }
    for (const node of document.querySelectorAll("[data-wr-headlines], [data-wr-ends]"))
      node.lang = "de";
  }
})();
