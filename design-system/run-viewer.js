/* run-viewer.js: draws the viewer of run-viewer.html. It opens from a finished run of the Coding
   Workbench and tells the same run as workbench-run.js; the counts beside a file are counted from
   the diff shown here where the whole diff is shown. */
(() => {
  "use strict";
  const { query, german, esc, bit, icon, file, mark, button, change, paint } = window.KeikoSpecimen;

  const TAX = "src/invoice/tax.ts";
  const PDF = "Buchhaltungsregeln.pdf";
  const TITLE = [
    "Export the tax rate per invoice line",
    "Steuersatz je Rechnungszeile exportieren",
  ];
  const nameOf = (path) => path.split("/").at(-1);

  /* ── the change: [sign, text], hunk by hunk ──────────────── */
  const HUNKS = {
    rate: {
      from: [3, 3],
      lines: [
        [" ", 'import type { InvoiceLine } from "./types";'],
        [" ", ""],
        ["+", "/** Tax rate of one line in per cent, as printed. */"],
        ["+", "export function rateOf(line: InvoiceLine): number {"],
        ["+", "  const rate = line.taxRate ?? 0;"],
        ["+", "  return Math.round(rate * 100) / 100;"],
        ["+", "}"],
        ["+", ""],
      ],
    },
    round: {
      from: [19, 25],
      lines: [
        ["-", "// The tax of an invoice:"],
        ["-", "// each line is rounded on its own,"],
        ["-", "// then the lines are added."],
        ["+", "// Tax is rounded once for each rate,"],
        ["+", "// not once for each line."],
        [" ", "export function taxTotal(lines: InvoiceLine[]): number {"],
        ["-", "  let total = 0;"],
        ["+", "  const netByRate = new Map<number, number>();"],
        [" ", "  for (const line of lines) {"],
        ["-", "    const tax = line.net * (line.taxRate / 100);"],
        ["-", "    const cents = Math.round(tax * 100);"],
        ["-", "    total += cents / 100;"],
        ["+", "    const rate = rateOf(line);"],
        ["+", "    netByRate.set(rate, (netByRate.get(rate) ?? 0) + line.net);"],
        [" ", "  }"],
        ["+", "  let total = 0;"],
        ["+", "  for (const [rate, net] of netByRate) {"],
        ["+", "    total += Math.round(net * rate) / 100;"],
        ["+", "  }"],
        [" ", "  return total;"],
        [" ", "}"],
      ],
    },
  };
  const count = (sign) =>
    Object.values(HUNKS)
      .flatMap((hunk) => hunk.lines)
      .filter(([s]) => s === sign).length;

  const FILES = [
    { path: "src/invoice/export.ts", add: 17, del: 4, seen: true },
    { path: "src/invoice/export.test.ts", add: 9, del: 1, seen: true },
    { path: TAX, add: count("+"), del: count("-"), seen: false },
  ];
  const numbered = ({ from, lines }) => {
    let [before, after] = from;
    return lines.map(([sign, text]) => ({
      sign,
      text,
      before: sign === "+" ? "" : before++,
      after: sign === "-" ? "" : after++,
    }));
  };
  const lineRange = (key) => {
    const added = numbered(HUNKS[key]).filter((line) => line.sign === "+");
    return [added[0].after, added.at(-1).after];
  };

  /* ── code in the editor's own colours ────────────────────── */
  const TOKENS = {
    cm: /(\/\*.*?\*\/|\/\/.*)/u,
    str: /("[^"]*")/u,
    kw: /\b(import|type|from|export|function|const|let|for|of|return|new)\b/u,
    ty: /\b(number|InvoiceLine|Map|Math)\b/u,
    fn: /\b(\w+)(?=\()/u,
    nu: /\b(\d+)\b/u,
  };
  const KIND = Object.keys(TOKENS);
  const TOKEN = new RegExp(
    Object.values(TOKENS)
      .map(({ source }) => source)
      .join("|"),
    "gu",
  );
  const paintCode = (text) => {
    let out = "";
    let at = 0;
    for (const hit of text.matchAll(TOKEN)) {
      const kind = KIND[hit.slice(1).findIndex(Boolean)];
      out += `${esc(text.slice(at, hit.index))}<i class="t-${kind}">${esc(hit[0])}</i>`;
      at = hit.index + hit[0].length;
    }
    return out + esc(text.slice(at));
  };

  /* ── the diff, one column or two ─────────────────────────── */
  const TONE = { "+": "add", "-": "del", " ": "" };
  const WORD = { "+": ["added", "neu"], "-": ["removed", "entfernt"] };
  const SIGN = { "+": "+", "-": "−", " ": "" };
  const lineLabel = ({ sign }) =>
    sign === "-"
      ? ["Comment on this removed line", "Diese entfernte Zeile kommentieren"]
      : ["Comment on this line", "Diese Zeile kommentieren"];
  /* A line is one target, whichever number a person sees; `sides` are the numbers shown. */
  const cell = (line, sides) => {
    const word = WORD[line.sign];
    const numbers = sides.map((side) => `<span>${line[side]}</span>`).join("");
    const silent = sides[0] === "before" && sides.length === 1 && line.sign === " ";
    return `<div class="rv-line ${TONE[line.sign]}">${
      silent
        ? `<span class="no" aria-hidden="true">${numbers}</span>`
        : `<button type="button" class="no" tabindex="-1">${numbers}<span class="wf-name">${esc(lineLabel(line))}</span></button>`
    }<span class="sg">${bit("wf-name", esc(word))}${SIGN[line.sign]}</span><code>${paintCode(line.text)}</code></div>`;
  };

  const comment = `
    <div class="rv-note">
      <label for="rv-note">${esc(["Line 35, goes back to the Workbench", "Zeile 35, geht zurück an die Workbench"])}</label>
      <textarea id="rv-note" rows="2">${esc(["Please use a helper for rounding, we round in three places.", "Bitte eine Hilfsfunktion zum Runden nehmen, wir runden an drei Stellen."])}</textarea>
      <div class="acts">${button(["Keep comment", "Kommentar übernehmen"])}${button(["Cancel", "Abbrechen"], { tone: "ghost" })}</div>
    </div>`;
  const unified = (lines, noteAt) =>
    lines
      .map((line) => cell(line, ["before", "after"]) + (line.after === noteAt ? comment : ""))
      .join("");
  /* removed and added lines of one block stand beside each other */
  const sideBySide = (lines, noteAt) => {
    const rows = [];
    let block = { "-": [], "+": [] };
    const flush = () => {
      const size = Math.max(block["-"].length, block["+"].length);
      for (let i = 0; i < size; i += 1) rows.push([block["-"][i], block["+"][i]]);
      block = { "-": [], "+": [] };
    };
    for (const line of lines) {
      if (line.sign === " ") {
        flush();
        rows.push([line, line]);
      } else block[line.sign].push(line);
    }
    flush();
    const EMPTY = '<div class="rv-line none"></div>';
    return rows
      .map(
        ([left, right]) =>
          `${left ? cell(left, ["before"]) : EMPTY}${right ? cell(right, ["after"]) : EMPTY}${right?.after === noteAt ? comment : ""}`,
      )
      .join("");
  };

  const hunk = (key, { split, picked, noteAt }) => {
    const lines = numbered(HUNKS[key]);
    const [first, last] = lineRange(key);
    const why = STEP[key];
    return `<section class="rv-hunk${picked ? " picked" : ""}">
      <button type="button" class="rv-why" aria-expanded="${Boolean(picked)}">
        <span class="ln">${esc([`Lines ${first} to ${last}`, `Zeilen ${first} bis ${last}`])}</span>
        <span class="tx">${esc(why)}</span>
        <span class="go">${esc(["Reason", "Grund"])}${icon("chevronR", 12)}</span>
      </button>
      <div class="rv-code${split ? " split" : ""}">${split ? sideBySide(lines, noteAt) : unified(lines, noteAt)}</div>
    </section>`;
  };
  const STEP = {
    rate: ["Add the tax rate to each line", "Steuersatz in jede Zeile aufnehmen"],
    round: ["Correct how tax is rounded", "Rundung der Steuer korrigieren"],
  };

  /* ── left: what the run touched, by kind ─────────────────── */
  const SEEN = `${icon("check", 12)}${bit("wf-name", esc(["Seen", "Angesehen"]))}`;
  const seenMark = (seen) => {
    if (seen === undefined) return "";
    return `<span class="rv-seen">${seen ? SEEN : ""}</span>`;
  };
  const subLine = (sub) => (sub ? `<span class="sb">${esc(sub)}</span>` : "");
  const entry = ({ glyph, name, sub, end = "", on, seen }) => `
    <li><button type="button" class="rv-item" data-reference-tip="${esc(name)}"${on ? ' aria-current="true"' : ""}>
      ${glyph}<span class="tx"><span class="nm">${esc(name)}</span>${subLine(sub)}</span>
      <span class="end">${end}${seenMark(seen)}</span>
    </button></li>`;
  const kind = (label, note, items) => `
    <section><h4><span>${esc(label)}</span><span class="n">${esc(note)}</span></h4><ul>${items.join("")}</ul></section>`;
  const changed = (selected) =>
    kind(
      ["Changed", "Geändert"],
      ["2 of 3 seen", "2 von 3 angesehen"],
      FILES.map(({ path, add, del, seen }) =>
        entry({
          glyph: file(path, 16),
          name: nameOf(path),
          end: change(add, del),
          on: path === selected,
          seen,
        }),
      ),
    );
  const aroundIt = (selected) =>
    kind(["Task and sources", "Auftrag und Quellen"], "", [
      entry({
        glyph: icon("user", 16),
        name: ["Your request", "Dein Auftrag"],
        sub: ["13:59 and 14:21", "13:59 und 14:21"],
      }),
      entry({
        glyph: file(PDF, 16),
        name: PDF,
        sub: ["Page 12, Accounting rules", "Seite 12, Buchhaltungsregeln"],
        on: selected === PDF,
      }),
    ]) +
    kind(["Checks", "Prüfungen"], "", [
      entry({
        glyph: icon("success", 16, "wr-ok"),
        name: ["Tests passed", "Tests bestanden"],
        sub: ["14:28, on the 4th run", "14:28, im 4. Anlauf"],
      }),
    ]) +
    `<section><button type="button" class="wr-row wr-rest" aria-expanded="false"><span class="nm">${esc(["Only read", "Nur gelesen"])}</span><span class="end">11 ${icon("chevronR", 12)}</span></button></section>`;

  /* ── right: why, and what it rests on ────────────────────── */
  const fact = (at, glyph, title, text, tone = "") => {
    const told = text ? `<span>${esc(text)}</span>` : "";
    return `
    <li class="${tone}"><span class="at">${at}</span><span class="gl">${glyph}</span><span class="tx"><b>${esc(title)}</b>${told}</span></li>`;
  };
  const contextChip = ([glyph, label]) => `
    <span class="wf-chip">${glyph}<span>${esc(label)}</span><button type="button" class="rv-off">${icon("close", 11)}<span class="wf-name">${esc(["Leave out", "Weglassen"])}: ${esc(label)}</span></button></span>`;
  const ask = (chips, question) => `
    <div class="rv-ask">
      <label for="rv-ask">${esc(["Ask Keiko about it", "Frag Keiko dazu"])}</label>
      <div class="rv-box">
        <div class="chips">${chips.map(contextChip).join("")}</div>
        <textarea id="rv-ask" rows="1">${esc(question)}</textarea>
        <div class="bar"><span class="to">${mark("chat", 14)}${esc(["Opens the chat, changes nothing", "Öffnet den Chat, ändert nichts"])}</span><button type="button" class="wf-send" aria-label="${esc(["Ask in chat", "Im Chat fragen"])}">${icon("send", 15)}</button></div>
      </div>
    </div>`;
  const RUN_CHIP = [mark("workbench", 13), ["This run", "Dieser Lauf"]];
  const sideHead = (title) =>
    `<div class="wf-side-hd"><b>${esc(title)}</b><button type="button" class="c-msg-close" aria-label="${esc(["Close this column", "Spalte schließen"])}">${icon("close", 14)}</button></div>`;
  const why = () => {
    const [first, last] = lineRange("round");
    return `<aside class="rv-side" aria-label="${esc(["Why this was changed", "Warum das geändert wurde"])}">
      ${sideHead(["Why was this changed?", "Warum wurde das geändert?"])}
      <div class="rv-side-in">
        <button type="button" class="rv-step"><span class="tx"><b>${esc(STEP.round)}</b><span>${esc(["Action 42 of the run, 14:23. One earlier attempt before it.", "Aktion 42 im Lauf, 14:23. Davor ein früherer Versuch."])}</span></span>${icon("chevronR", 12)}</button>
        <blockquote><small>${esc(["The model's reasoning", "Überlegung des Modells"])}</small>${esc(
          [
            "Accounting rounds once per rate. So I add up the net amounts per rate first and round at the end.",
            "Die Buchhaltung rundet einmal je Steuersatz. Also summiere ich zuerst die Nettobeträge je Satz und runde am Ende.",
          ],
        )}</blockquote>
        <h4>${esc(["What happened around it", "Was davor und danach geschah"])}</h4>
        <ol class="rv-trail">
          ${fact("14:21", icon("user", 14), ["You wrote", "Du hast geschrieben"], ["“Round once per tax rate, that is how accounting does it.”", "„Bitte einmal je Steuersatz runden, so macht es die Buchhaltung.“"])}
          ${fact("14:22", file(PDF, 14), [`${PDF}, page 12`, `${PDF}, Seite 12`], ["Passage delivered", "Stelle geliefert"])}
          ${fact("14:23", file(TAX, 14), ["This change", "Diese Änderung"], "", "here")}
          ${fact("14:28", icon("success", 14, "wr-ok"), ["Tests passed", "Tests bestanden"], ["After the last change", "Nach der letzten Änderung"])}
        </ol>
      </div>
      ${ask(
        [
          [
            file(TAX, 13),
            [`tax.ts, lines ${first} to ${last}`, `tax.ts, Zeilen ${first} bis ${last}`],
          ],
          RUN_CHIP,
        ],
        ["Does this also hold for credit notes?", "Gilt das auch für Gutschriften?"],
      )}
    </aside>`;
  };
  const after = () => `
    <aside class="rv-side" aria-label="${esc(["What followed this source", "Was auf diese Quelle folgte"])}">
      ${sideHead(["What followed", "Was danach geschah"])}
      <div class="rv-side-in">
        <button type="button" class="rv-step"><span class="tx"><b>${esc(["Knowledge Pod asked", "Knowledge Pod gefragt"])}</b><span>${esc(["Action 41 of the run, 14:22", "Aktion 41 im Lauf, 14:22"])}</span></span>${icon("chevronR", 12)}</button>
        <blockquote><small>${esc(["The model asked for", "Das Modell fragte nach"])}</small>${esc(["Rounding of tax on invoices", "Rundung der Steuer auf Rechnungen"])}</blockquote>
        <h4>${esc(["Changed after this passage", "Nach dieser Stelle geändert"])}</h4>
        <ol class="rv-trail">
          ${fact("14:23", file(TAX, 14), "tax.ts", STEP.round)}
          ${fact("14:25", file("a.test.ts", 14), "export.test.ts", ["Extend the tests", "Tests ergänzen"])}
        </ol>
        <p class="rv-honest">${esc(["Keiko records that the passage was delivered. Whether the model relied on it is not known.", "Aufgezeichnet ist, dass die Stelle geliefert wurde. Ob sich das Modell darauf gestützt hat, ist nicht bekannt."])}</p>
      </div>
      ${ask(
        [[file(PDF, 13), ["Page 12", "Seite 12"]], RUN_CHIP],
        ["Is this rule still valid?", "Gilt diese Regel noch?"],
      )}
    </aside>`;

  /* ── middle: the selected item ───────────────────────────── */
  /* With the list beside it the item is a heading; without room for the list it is the selector. */
  const itemHead = ({ glyph, name, sub, stat = "", acts }) => `
    <div class="rv-item-hd">
      <span class="rv-name" data-reference-tip="${esc(name)}">${glyph}<span class="tx"><b>${esc(name)}</b><span>${esc(sub)}</span></span></span>
      <button type="button" class="rv-pick" aria-haspopup="listbox" data-reference-tip="${esc(name)}"><span class="wf-name">${esc(["Choose another item", "Anderen Eintrag wählen"])}:</span>${glyph}<b>${esc(name)}</b>${icon("chevron", 12)}</button>${stat}
      <span class="act">${acts}</span>
    </div>`;
  const quiet = (glyph, label) =>
    `<button type="button" class="rv-act" data-reference-tip="" aria-label="${esc(label)}">${icon(glyph, 15)}</button>`;
  const toggle = (on, label) =>
    `<button type="button" class="rv-check" aria-pressed="${on}"><span class="bx">${on ? icon("check", 11) : ""}</span>${esc(label)}</button>`;
  const code = ({ split, picked, noteAt }) => `
    <div class="rv-main">
      ${itemHead({
        glyph: file(TAX, 18),
        name: "tax.ts",
        sub: "src/invoice",
        stat: `<span class="stat">${change(FILES[2].add, FILES[2].del)}</span>`,
        acts:
          toggle(false, ["Seen", "Angesehen"]) +
          quiet("copy", ["Copy path", "Pfad kopieren"]) +
          button(["Open in Editor", "Im Editor öffnen"], { glyph: "edit" }) +
          quiet("ellipsis", ["More: revert file", "Mehr: Datei zurücksetzen"]),
      })}
      <div class="rv-tools">
        <span class="c-seg" role="group" aria-label="${esc(["Diff layout", "Ansicht des Vergleichs"])}">
          <button type="button" aria-pressed="${!split}">${split ? "" : icon("check", 12)}${esc(["One column", "Untereinander"])}</button>
          <button type="button" aria-pressed="${Boolean(split)}">${split ? icon("check", 12) : ""}${esc(["Old and new", "Alt und neu"])}</button>
        </span>
        ${button(["Whole file", "Ganze Datei"], { tone: "ghost" })}
      </div>
      <div class="rv-scroll" tabindex="0" role="region" aria-label="${esc(["Changes in tax.ts", "Änderungen in tax.ts"])}">
        ${hunk("rate", { split })}${hunk("round", { split, picked, noteAt })}
      </div>
    </div>`;
  const page = () => `
    <div class="rv-main">
      ${itemHead({
        glyph: file(PDF, 18),
        name: PDF,
        sub: ["Knowledge Pod “Accounting rules”", "Knowledge Pod „Buchhaltungsregeln“"],
        acts: button(["Open document", "Dokument öffnen"]),
      })}
      <div class="rv-tools"><span class="rv-pg">${esc(["Page 12 of 48", "Seite 12 von 48"])}</span><span class="right rv-pg">${esc(["The marked passage was delivered to the model", "Die markierte Stelle wurde dem Modell geliefert"])}</span></div>
      <div class="rv-scroll rv-paper-bg" tabindex="0" role="region" aria-label="${esc(["Page 12", "Seite 12"])}">
        <article class="rv-paper" lang="de">
          <h5>4.3 Rundung der Umsatzsteuer</h5>
          <p>Rechnungen können Positionen mit unterschiedlichen Steuersätzen enthalten. Die Nettobeträge werden dafür zuerst je Steuersatz zusammengefasst.</p>
          <p><mark>Die Steuer wird auf die Summe je Steuersatz berechnet und einmal gerundet.</mark> Eine Rundung je Position ist nicht zulässig, weil sie bei vielen Positionen zu Abweichungen führt.</p>
          <h5>4.4 Ausweis auf der Rechnung</h5>
          <p>Je Steuersatz werden Nettobetrag, Steuersatz und Steuerbetrag in einer eigenen Zeile ausgewiesen.</p>
        </article>
      </div>
    </div>`;

  /* ── the states of the page ──────────────────────────────── */
  const list = (body) =>
    `<nav class="rv-list" aria-label="${esc(["What the run touched", "Was der Lauf berührt hat"])}">
      <span class="c-seg" role="group" aria-label="${esc(["Scope", "Umfang"])}">
        <button type="button" aria-pressed="true">${esc(["This request", "Dieser Auftrag"])}</button>
        <button type="button" aria-pressed="false">${esc(["Whole task", "Ganze Aufgabe"])}</button>
      </span>${body}</nav>`;
  const COMMIT = ["Prepare commit", "Commit vorbereiten"];
  const VIEWS = {
    files: (roomy) => ({
      acts:
        button(COMMIT) +
        button(["Send 1 comment to Keiko", "1 Kommentar an Keiko senden"], { tone: "primary" }),
      body: list(changed(TAX) + aroundIt()) + code({ split: roomy, noteAt: 35 }),
    }),
    first: () => ({
      acts: button(COMMIT, { tone: "primary" }),
      body: list(changed(TAX) + aroundIt()) + code({}),
    }),
    why: () => ({
      acts: button(COMMIT),
      body: list(changed(TAX) + aroundIt()) + code({ picked: true }) + why(),
    }),
    source: () => ({
      acts: button(COMMIT),
      body: list(changed() + aroundIt(PDF)) + page() + after(),
    }),
    small: () => ({
      acts: button(COMMIT, { tone: "primary" }),
      body: code({}),
    }),
    smallwhy: () => ({
      acts: button(COMMIT),
      body: code({ picked: true }) + why(),
    }),
  };
  const windowOf = (view, roomy) => {
    const { acts, body } = VIEWS[view](roomy);
    return `<figure class="rv-win" data-view="${view}" role="dialog" aria-modal="true" aria-label="${esc(TITLE)}" lang="${german ? "de" : "en"}">
      <div class="rv-hd">${mark("workbench", 16)}<span class="tx"><b>${esc(TITLE)}</b><span>${esc(["3 files changed · finished 14:29", "3 Dateien geändert · fertig um 14:29"])}</span></span>
        <span class="act">${acts}<button type="button" class="c-msg-close" aria-label="${esc(["Close", "Schließen"])}">${icon("close", 14)}</button></span></div>
      <div class="rv-body">${body}</div>
    </figure>`;
  };

  /* The place the person came for stands at the top, also when it is the last block; without one
     the change starts at its beginning. */
  function reveal(mount) {
    const target = mount.querySelector(".rv-hunk.picked, .rv-hunk:has(.rv-note)");
    const scroll = mount.querySelector(".rv-scroll");
    if (!target || target.offsetTop + target.offsetHeight <= scroll.clientHeight) return;
    if (!target.querySelector(".rv-note") && target.offsetTop <= scroll.clientHeight / 2) return;
    const short = target.offsetTop + scroll.clientHeight - scroll.scrollHeight;
    if (short > 0) scroll.style.paddingBottom = `${short}px`;
    scroll.scrollTop = target.offsetTop;
  }
  const asked = query.get("view");
  for (const mount of document.querySelectorAll("[data-rv]")) {
    /* workbench-run.js draws the finished run behind the viewer; two columns of code need room */
    const view = asked in VIEWS ? asked : mount.dataset.rv;
    mount.innerHTML = `<div class="rv-behind" data-wr data-run="end" data-size="${mount.matches(".small") ? "half" : "large"}" inert aria-hidden="true"><div class="wr-mount"></div></div>
      <div class="rv-shade">${windowOf(view, mount.clientWidth > 700)}</div>`;
    paint(mount);
    reveal(mount);
  }
  if (german) {
    for (const node of document.querySelectorAll("[data-de]")) node.textContent = node.dataset.de;
  }
})();
