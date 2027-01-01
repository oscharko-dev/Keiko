import { readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { describe, expect, it } from "vitest";

// design-system/content.html, "Address": Keiko says du in German everywhere: in the interface, in
// server messages, on the command line, in installers and in the examples of the design system.
//
// German writes the formal "Sie" and "Ihr" with a capital. Inside a sentence a capital is therefore
// always the formal address, while "sie" and "ihr" stay the third person. Where a sentence starts,
// both look alike: "Ihr…" counts always, "Sie" before a verb in the plural ("Sie sind", "Sie
// erhalten"). The few sentences there that speak of things are named one by one.
const INSIDE = /[\p{L}\p{N},;)] (?:Sie|Ihnen|Ihr(?:e[mnrs]?)?)\b/u;
const AT_START =
  /(?<![\p{L}\p{N}] |[\p{L}\p{N}(|/])(?:Ihnen\b|Ihr(?:e[mnrs]?)?\b(?=[ <.,"'`])|Sie bitte\b|Sie (?:(?:auch|jetzt|nun) )?(?:sind|\p{Ll}+(?:en|ern|eln|un))\b)/u;

const THIRD_PERSON: readonly string[] = [
  "Ihre Schaltfläche bleibt dabei erreichbar", // a decision
  '"Ihre Liste">Their list', // agents
  '"They can", "Sie können"', // scripts
  "Sie können unvollständig sein", // files
  "Sie hätten deshalb die Datei-", // project checks
  "Sie erklären, warum manche Dokumente", // diagnostics
  "Sie antworten wieder, sobald sie", // Knowledge Pods
  "Sie müssen neu eingelesen werden",
  "Sie werden sofort beim Start gelöscht",
  "Sie werden gelöscht, sobald du startest",
  "Sie funktionieren weiter", // keys
  "Satzfragmente: Sie werden als", // a comment
  "Sie standen als // fest verdrahtetes",
  "Sie erscheinen weder beim Modell", // values
  "Ihre Identitäten und das resultierende Layout", // a screen and a tab
  "Ihre Bedeutung wird nicht abgeleitet", // a limit
  "Sie belegen", // facts
  "Sie sind unten als", // characters
  "Sie sind noch nicht gespeichert", // attachments
  "Sie bleiben erhalten, wenn du", // data
  "never mixes it with Sie", // the rule, and its wrong example
  "„Prüfen Sie Ihre Eingabe und versuchen Sie es erneut.“",
];

const ROOT = join(import.meta.dirname, "..");
const PLACES = ["design-system", "docker", "native", "packages", "scripts", "site", "src"];
const TEXT =
  /\.(?:cjs|cmd|command|css|html|iss|jsx?|json|md|mjs|mts|plist|ps1|sh|svg|swift|toml|tsx?|txt|webmanifest|xml|ya?ml)$/u;
const SKIPPED = /(?:^|\/)(?:node_modules|dist|coverage|\.next|out|__tests__|fixtures?)\//u;
const NOT_PRODUCT =
  /\.(?:test|spec)\.|^packages\/keiko-evaluations\/|^scripts\/testing\/|golden|\.generated\./u;

function productFiles(): readonly string[] {
  return PLACES.flatMap((place) => walk(place)).filter(
    (name) => TEXT.test(name) && !NOT_PRODUCT.test(name),
  );
}

function walk(folder: string): readonly string[] {
  return readdirSync(join(ROOT, folder), { withFileTypes: true }).flatMap((entry) => {
    const name = `${folder}/${entry.name}`;
    if (entry.isDirectory()) return SKIPPED.test(`${name}/`) ? [] : walk(name);
    return entry.isFile() ? [name] : [];
  });
}

/** One line per text, so that neither a line break nor a split string hides an address. */
function flatten(source: string): string {
  return source
    .split("\n")
    .map((line) => line.trim())
    .join(" ")
    .replace(/["'`] ?\+ ?["'`]/gu, "")
    .replaceAll("\\n", " ");
}

function formalAddresses(source: string): readonly string[] {
  const text = THIRD_PERSON.reduce((rest, known) => rest.replaceAll(known, ""), flatten(source));
  return [INSIDE, AT_START].flatMap((pattern) =>
    [...text.matchAll(new RegExp(pattern, "gu"))].map(({ index }) =>
      text.slice(Math.max(0, index - 40), index + 60),
    ),
  );
}

describe("the German address", () => {
  it.each([
    "Starten Sie Keiko neu.",
    "Eintrag, der nicht in Ihrer Anfrage stand",
    "Dieser Lauf ist beendet. Sie können dies beheben",
    "erneut abrufen, bevor Sie genehmigen",
    "Älterer Modus: Sie genehmigen jede Aktion.",
    'answer: "Ihre Antwort"',
    "Die Seite fehlt. Ihr Knowledge Pod ist davon nicht betroffen.",
    "<b>Ihr</b> Ordner",
    'label: "Ihr"',
    'label: "Sie bitte"',
    '"Sie auch können"',
    "Sie benötigen ein Token.",
    "Hinweis: Sie sind nicht angemeldet.",
    String.raw`Fertig.\nIhre Datei liegt bereit.`,
    '"Wenn es",\n    "Ihr Ordner ist"',
    '"Bitte prüfen " +\n    "Sie das"',
    "Das Modell bittet\n            Sie um Informationen",
  ])("finds the formal one: %s", (sentence) => {
    expect(formalAddresses(sentence)).not.toEqual([]);
  });

  it.each([
    "Nachricht gesendet. Sie erreicht die Aufgabe.",
    "Der Lauf ist beendet. Sie trägt keine Signatur.",
    '["Nachricht gesendet",\n  "Sie wird zugestellt."]',
    "Du kannst sie in ihrer Workbench stoppen.",
    "Prüfe deine Eingabe.",
  ])("leaves the third person and du alone: %s", (sentence) => {
    expect(formalAddresses(sentence)).toEqual([]);
  });

  it("reads a line of padding in no time", () => {
    expect(formalAddresses(" ".repeat(200_000))).toEqual([]);
  });

  it("is du in every text a person can read", () => {
    const files = productFiles();
    expect(files.length).toBeGreaterThan(3000);
    const found = files.flatMap((name) =>
      formalAddresses(readFileSync(join(ROOT, name.split("/").join(sep)), "utf8")).map(
        (text) => `${name}: ${text}`,
      ),
    );
    expect(found).toEqual([]);
  });
});
