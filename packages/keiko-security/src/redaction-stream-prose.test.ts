import { describe, expect, it } from "vitest";
import { redactContent } from "./content-redaction.js";
import { createStreamingRedactor, redact } from "./redaction.js";

// A shape the credential floor masks.
const secret = ["ghp", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6"].join("_");
const lead = "Erster Satz.\n\n";
const rest = "\nDanach kommt normaler Text.\nUnd noch einer.\n";

// The default policy of Chat: authorized content loses the credential floor only.
const floor = (text: string): string => redactContent(text, "preserve");
const floorStream = (): ReturnType<typeof createStreamingRedactor> =>
  createStreamingRedactor(floor, [], { releaseProse: true });

function shownBeforeTheEnd(line: string): string {
  const stream = floorStream();
  return stream.push(`${lead}${line}\n${rest}`);
}

// An answer must keep growing on screen: a finished line of plain prose is no structured context.
describe("stream redaction releases finished prose lines", () => {
  it.each([
    "Hinweis: bitte vorher speichern.",
    "Note: this doesn't change anything.",
    "Wichtig: siehe Kapitel 3 (Anhang), Stand 2026.",
    "Status: OK",
    "[Doku](https://example.com/guide) beschreibt den Ablauf.",
    "[1] Quelle: das Handbuch.",
    "[Anmerkung] Das gilt nur hier.",
    "- [ ] Aufgabe eins prüfen",
    "* [x] Zweite Aufgabe ist fertig.",
    "Siehe oben (neu) für die Einzelheiten.",
  ])("publishes %j before the answer has ended", (line) => {
    expect(shownBeforeTheEnd(line)).toContain("Und noch einer.");
  });

  // Nothing may leave earlier than before: a line that could carry or introduce a value stays.
  it.each([
    `Password: ${secret}`,
    `Token: ${secret}`,
    "Password:",
    `Hinweis: "${secret}`,
    `Hinweis: {"password":`,
    `Config: |`,
    `Items: [`,
    `[Doku](https://user:${secret}@example.com) öffnen.`,
    `[Doku](https://example.com) password: ${secret}`,
    `- [ ] api_key=${secret}`,
    `[\n"${secret}",`,
    `{ "note": "x",`,
    `const value = "${secret}";`,
    "PUBLIC: safe first.",
    "Hinweis: nimm 1a2b3c bitte.",
    "Hinweis: nimm abcdefghijklmnopqrstuvwxyzabcdefghijklmno bitte.",
    "host: internal",
    "Schluessel: Sommer2024xy",
    "Value: Zm9vYmFyYmF6cXV4cXV1eGNvcmdlZ3JhdWx0Z2FycGx5d2FsZG8",
  ])("still withholds %j", (line) => {
    expect(shownBeforeTheEnd(line)).not.toContain("Und noch einer.");
  });

  it.each([
    `Hinweis: bitte lesen.\n  password: ${secret}\nEnde.\n`,
    `Hinweis: bitte lesen.\npassword:\n  ${secret}\nEnde.\n`,
    `Zugang: siehe unten.\n{"pass\\u0077ord":"${secret}"}\n`,
    `- [ ] Schritt eins.\nclient_secret: ${secret}\n`,
    `[1] Quelle.\n\`\`\`ts\nconst token = "${secret}";\n\`\`\`\n`,
    `Note: this works.\nDatabase password: ${secret}\nBearer ${secret}\n`,
    `Liste: folgt jetzt.\n- name: a\n  secret: ${secret}\n`,
  ])("agrees with the whole-text redaction at every split of %j", (text) => {
    for (let at = 0; at <= text.length; at += 1) {
      const stream = floorStream();
      const early = stream.push(text.slice(0, at)) + stream.push(text.slice(at));
      expect(early, `split ${at.toString()}`).not.toContain(secret);
      expect(early + stream.finish(), `split ${at.toString()}`).toBe(floor(text));
    }
  });

  // Strict redaction can bind a value from later text to an earlier labelled line, so it keeps the
  // whole answer behind such a line, as before.
  it.each([
    'Hinweis: Sonnenblume\npassword: "Sonnenblume"\n',
    "Hinweis: ok\nAdmin userPassword: Sonnenblume\ntags:\n- a\n",
    "Passwort: Sonnenblume\n\ntoken:\n  - Sonnenblume\n",
  ])("strict redaction shows nothing of %j before its whole text is known", (text) => {
    for (let at = 0; at <= text.length; at += 1) {
      const stream = createStreamingRedactor(redact);
      const early = stream.push(text.slice(0, at)) + stream.push(text.slice(at));
      expect(early + stream.finish(), `split ${at.toString()}`).toBe(redact(text));
      expect(early).not.toContain("Sonnenblume");
    }
  });

  it("never publishes a line from inside a private-key block behind a prose line", () => {
    const begin = ["-----BEGIN ", "PRIVATE KEY-----"].join("");
    const end = ["-----END ", "PRIVATE KEY-----"].join("");
    const text = `Hinweis: bitte lesen.\n${begin}\nProc-Type: 4,ENCRYPTED\npassword: inside-the-block\n${end}\n`;
    for (let at = 0; at <= text.length; at += 1) {
      const stream = floorStream();
      const shown = stream.push(text.slice(0, at)) + stream.push(text.slice(at)) + stream.finish();
      expect(shown, `split ${at.toString()}`).toBe(floor(text));
    }
  });

  // A code fence opening between key material and its footer must not end the guard.
  it.each(["```", "~~~"])(
    "never publishes key material when %j opens before the footer",
    (fence) => {
      const begin = ["-----BEGIN ", "PRIVATE KEY-----"].join("");
      const end = ["-----END ", "PRIVATE KEY-----"].join("");
      for (const text of [
        `Hinweis: ok\nMIIabcdefgh\n${fence}\n${end}\n`,
        `Hinweis: ok\n${begin}\n${fence}\n> MIIabcdefgh\n${end}\n`,
      ]) {
        const strict = createStreamingRedactor(redact);
        for (const stream of [floorStream(), createStreamingRedactor(floor), strict]) {
          const shown = text
            .split(/(?<=\n)/u)
            .map((line) => stream.push(line))
            .join("");
          expect(shown).not.toContain("MIIabcdefgh");
          // Nothing is dropped either: what was held back comes out as the whole text does.
          const whole = stream === strict ? redact(text) : floor(text);
          expect(shown + stream.finish()).toBe(whole);
        }
      }
    },
  );

  it("leaves strict publication of blank lines as it was", () => {
    expect(createStreamingRedactor(redact).push("\r\n[\n")).toBe("");
  });

  it("never publishes material before a footer whose header never arrived", () => {
    const end = ["-----END ", "PRIVATE KEY-----"].join("");
    const text = `Hinweis: ok\nMIIabcdefgh\nref: x\n${end}\n`;
    for (let at = 0; at <= text.length; at += 1) {
      const stream = floorStream();
      const shown = stream.push(text.slice(0, at)) + stream.push(text.slice(at)) + stream.finish();
      expect(shown, `split ${at.toString()}`).toBe(floor(text));
    }
  });

  it("stays quick on many headers without a footer", () => {
    const begin = ["-----BEGIN ", "PRIVATE KEY-----"].join("");
    const stream = floorStream();
    for (let line = 0; line < 500; line += 1) expect(stream.push(`${begin}\n`)).toBe("");
  });
});
