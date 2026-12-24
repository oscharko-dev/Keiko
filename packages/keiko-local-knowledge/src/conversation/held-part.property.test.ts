import { redactContent } from "@oscharko-dev/keiko-security";
import { describe, expect, it } from "vitest";

import { checkProperty, type Random } from "../../../../tests/support/property-testing.js";
import { heldPart } from "./held-part.js";

// Built at run time, so no scanner takes the source for a credential.
const SECRETS = [
  ["sk", "proj", "Zq7Lm2Vx9".repeat(4)].join("-"),
  ["ghp", "Zq7Lm2Vx9".repeat(4)].join("_"),
  `https://svc:Zq7Lm2Vx9Zq7@repo.example.invalid/x`,
];
// A fragment of a secret that no passage may ever show.
const MARK = "Zq7Lm";
const WORDS = ["alpha", "beta", "the", "key", "is", "and", "rotates.", "\n", "password:", "(", ")"];
// Text the rules mask or rewrite, or that looks like what they write.
const AROUND = [
  "The basic idea is simple.",
  "bearer of news",
  "Call +49 30 12345678 now.",
  "IBAN DE89370400440532013000",
  "password: hunter2hunter2",
  "secret: |\n  s3cretValue99\n",
  'Say "hello".',
  "The word [REDACTED] marks removed text.",
  "Basic authentication",
  "R1: 030 1231001",
  "}",
  "",
  `token=${SECRETS[1] ?? ""}`,
];

const floor = (text: string): string => redactContent(text, "preserve", []);

function passageOf(source: string, start: number, end: number): string {
  return heldPart(floor(source.slice(start, end)), floor(source));
}

describe("heldPart", () => {
  it("never shows part of a credential, wherever the passage is cut", async () => {
    await checkProperty({
      name: "held part holds no credential",
      runs: 2000,
      generate: (random: Random) => {
        const source = Array.from({ length: random.integer(1, 24) }, () =>
          random.chance(0.2) ? random.pick(SECRETS) : random.pick(WORDS),
        ).join(" ");
        const start = random.integer(0, source.length);
        return { source, start, end: random.integer(start, source.length) };
      },
      property: ({ source, start, end }) => {
        expect(passageOf(source, start, end)).not.toContain(MARK);
      },
    });
  });

  it("returns a clean passage unchanged between values the rules mask or rewrite", async () => {
    await checkProperty({
      name: "held part returns a clean passage",
      runs: 2000,
      generate: (random: Random) => ({
        head: Array.from({ length: random.integer(0, 8) }, () => random.pick(AROUND)),
        passage: `Clause ${String(random.integer(1, 99))}: files are kept seven years.`,
        tail: Array.from({ length: random.integer(0, 8) }, () => random.pick(AROUND)),
      }),
      property: ({ head, passage, tail }) => {
        const source = [...head, passage, ...tail].join("\n");
        const start = source.indexOf(passage);
        expect(passageOf(source, start, start + passage.length)).toBe(passage);
      },
    });
  });

  it("keeps the longest run of words the surroundings hold", () => {
    const surroundings = "key [REDACTED] and it rotates monthly.";
    expect(heldPart("Zq9 and it rotates monthly.", surroundings)).toBe("and it rotates monthly.");
    expect(heldPart("key Zq9", surroundings)).toBe("key ");
    expect(heldPart("Zq9Lm4", surroundings)).toBe("");
  });
});
