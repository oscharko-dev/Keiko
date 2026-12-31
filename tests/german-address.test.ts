import { readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { describe, expect, it } from "vitest";

// design-system/content.html, "Address": Keiko says du in German everywhere: in the interface, in
// server messages, on the command line, in installers and in the examples of the design system.
//
// German writes the formal "Sie" and "Ihr" with a capital. Inside a sentence a capital is therefore
// always the formal address, while "sie" and "ihr" stay the third person. At the start of a sentence
// both look alike: there only a verb that has a person as its subject counts, and every "Ihnen".
const INSIDE = /[\p{L}\p{N},;)] (?:Sie|Ihnen|Ihr(?:e[mnrs]?)?)\b/u;
const AT_START =
  /\bIhnen\b|\bSie (?:dürfen|entscheiden|genehmigen|haben|können|möchten|müssen|sollten|wollen)\b|\b\p{Lu}\p{Ll}+en Sie\b/u;

// Read as a whole: a capital that starts a sentence about things, or a line that names the rule.
const THIRD_PERSON: readonly string[] = [
  "Sie müssen neu eingelesen werden", // Knowledge Pods
  "Sie können unvollständig sein", // files
  '"They can", "Sie können"', // scripts
  "never mixes it with Sie",
  "„Prüfen Sie Ihre Eingabe und versuchen Sie es erneut.“", // the wrong example beside the right one
];

const ROOT = join(import.meta.dirname, "..");
const PLACES = ["design-system", "docker", "native", "packages", "scripts", "site", "src"];
const TEXT =
  /\.(?:cjs|cmd|command|css|html|iss|js|json|mjs|plist|ps1|sh|swift|toml|tsx?|txt|xml)$/u;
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

/** The formal addresses of a text. A line break or a split string never hides one. */
function formalAddresses(source: string): readonly string[] {
  const flat = source.replace(/["'`]?\s*[+,]?\s*\n\s*["'`]?/gu, " ").replace(/\s+/gu, " ");
  const text = THIRD_PERSON.reduce((rest, known) => rest.replaceAll(known, ""), flat);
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
    '"Wenn es",\n    "Ihr Ordner ist"',
    "Das Modell bittet\n            Sie um Informationen",
  ])("finds the formal one: %s", (sentence) => {
    expect(formalAddresses(sentence)).not.toEqual([]);
  });

  it.each([
    "Nachricht gesendet. Sie erreicht die Aufgabe.",
    "Diese Pods sind veraltet. Sie werden neu eingelesen, sobald sie frei sind.",
    "Jira wählt den Tab. Ihre Identitäten bleiben unbestätigt.",
    "Du kannst sie in ihrer Workbench stoppen.",
    "Prüfe deine Eingabe.",
  ])("leaves the third person and du alone: %s", (sentence) => {
    expect(formalAddresses(sentence)).toEqual([]);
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
