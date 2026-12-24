import { describe, expect, it } from "vitest";
import { createStreamingRedactor, redact } from "./redaction.js";

const secret = ["synthetic", "credential", "482917"].join("-");
const lead = "Erster Satz.\n\n";
const rest = "\nDanach kommt normaler Text.\nUnd noch einer.\n";

function shownBeforeTheEnd(line: string): string {
  const stream = createStreamingRedactor(redact);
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
      const stream = createStreamingRedactor(redact);
      const early = stream.push(text.slice(0, at)) + stream.push(text.slice(at));
      expect(early, `split ${at.toString()}`).not.toContain(secret);
      expect(early + stream.finish(), `split ${at.toString()}`).toBe(redact(text));
    }
  });
});
