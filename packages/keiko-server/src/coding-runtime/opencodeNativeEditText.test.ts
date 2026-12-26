import { GOVERNED_PATCH_MAX_BYTES } from "@oscharko-dev/keiko-contracts/runtime/tools";
import { describe, expect, it } from "vitest";

import { checkProperty } from "../../../../tests/support/property-testing.js";
import { producedPatch } from "../test-support/native-edit-producer.js";
import {
  parseNativeEditHunks,
  projectNativeEditHunks,
  visibleFormatChars,
} from "./opencodeNativeEditText.js";

function hunksOf(before: string, after: string): string {
  const patch = producedPatch("a.ts", before, after);
  return before === after ? "" : patch.slice(patch.indexOf("\n@@ ") + 1);
}

function shown(text: string): { readonly text: string; readonly masked: boolean } {
  const hunks = parseNativeEditHunks(text);
  if (hunks === undefined) throw new TypeError("expected readable hunks");
  return projectNativeEditHunks(hunks);
}

/** One hunk that only adds these lines. */
function adding(lines: readonly string[]): string {
  return `@@ -0,0 +1,${String(lines.length)} @@\n${lines.map((line) => `+${line}\n`).join("")}`;
}

// Joined here so that no file holds a line that reads as key material.
const KEY_LINE = ["MIIEvQIBADANBgkqhkiG9w0BAQEFAASC", "BKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj"].join("");
const BEGIN = "-----BEGIN PRIVATE KEY-----";
const END = "-----END PRIVATE KEY-----";

describe("parseNativeEditHunks", () => {
  it("reads every hunk with its place and its notes", () => {
    const text =
      "@@ -1 +1 @@\n-a\n\\ No newline at end of file\n+b\n@@ -10,2 +10,3 @@\n x\n+y\n \n";
    expect(
      parseNativeEditHunks(text)?.map(({ oldStart, lines }) => [oldStart, lines.length]),
    ).toEqual([
      [1, 4],
      [10, 4],
    ]);
  });

  it.each([
    ["no final line break", "@@ -1 +1 @@\n-a\n+b"],
    ["too few lines", "@@ -1,2 +1,1 @@\n-a\n+b\n"],
    ["too many lines", "@@ -1,1 +1,1 @@\n-a\n+b\n+c\n"],
    ["lines swapped between the sides", "@@ -1,2 +1,1 @@\n-a\n+b\n+c\n"],
    ["a line without a sign", "@@ -1,1 +1,1 @@\n-a\nb\n"],
    ["text before the first hunk", "hello\n@@ -1 +1 @@\n-a\n+b\n"],
    ["an empty row", "@@ -1,2 +1,1 @@\n-a\n\n"],
  ])("refuses %s", (_name, text) => {
    expect(parseNativeEditHunks(text)).toBeUndefined();
  });

  it("reads a change without lines as no hunk", () => {
    expect(parseNativeEditHunks("")).toEqual([]);
  });
});

describe("the credentials of a shown change", () => {
  it("hides key material and nothing else after a key marker", () => {
    const code = [`const pem = "${BEGIN}";`, "runEverything();", "export const x = 1;"];
    expect(shown(adding(code))).toEqual({ text: adding(code), masked: false });
  });

  it("hides the body of a key line by line, its short last line too", () => {
    const body = [BEGIN, KEY_LINE, KEY_LINE, "x7Qf0w==", END, "done();"];
    expect(shown(adding(body))).toEqual({
      text: adding([BEGIN, "[REDACTED]", "[REDACTED]", "[REDACTED]", END, "done();"]),
      masked: true,
    });
  });

  it("hides the body when only one of the markers is part of the change", () => {
    expect(shown(adding([KEY_LINE, "ab12", END])).text).toBe(
      adding(["[REDACTED]", "[REDACTED]", END]),
    );
    expect(shown(adding([BEGIN, KEY_LINE])).text).toBe(adding([BEGIN, "[REDACTED]"]));
  });

  it("hides a key inside one line and keeps the code around it", () => {
    const line = `const pem = "${BEGIN}\\n${KEY_LINE}\\n${END}\\n"; launch(pem);`;
    expect(shown(adding([line])).text).toBe(
      adding([`const pem = "${BEGIN}[REDACTED]${END}\\n"; launch(pem);`]),
    );
  });

  it("keeps a long path or a command that stands in a key block readable", () => {
    const lines = [
      `# ${BEGIN}`,
      "/usr/local/share/Keiko9/tools/bin/remove-everything",
      "reboot --now",
      KEY_LINE,
      END,
    ];
    expect(shown(adding(lines)).text).toBe(adding([...lines.slice(0, 3), "[REDACTED]", END]));
  });

  it("takes a line for key material from 40 mixed characters with few slashes on", () => {
    const body = "aB3".repeat(20);
    const block = (line: string): string => shown(adding([BEGIN, line, "tail()", KEY_LINE])).text;
    expect(block(body.slice(0, 40))).toContain("+[REDACTED]\n");
    for (const line of [
      body.slice(0, 39),
      body.toLowerCase().slice(0, 40),
      "aB/3".repeat(10),
      "aBc".repeat(20),
    ])
      expect(block(line)).toContain(`+${line}\n`);
    expect(block(`${"aB3".repeat(12)}/aB3`)).toContain("+[REDACTED]\n");
  });

  it("reads one line of the largest change without failing", () => {
    const line = BEGIN + "a1B".repeat(GOVERNED_PATCH_MAX_BYTES / 4);
    expect(shown(adding([line])).text).toBe(adding([`${BEGIN}[REDACTED]`]));
  });

  it("keeps the signs of a replaced key", () => {
    const text = `@@ -1,3 +1,3 @@\n ${BEGIN}\n-${KEY_LINE}\n+${KEY_LINE.replace("M", "N")}\n ${END}\n`;
    expect(shown(text).text).toBe(
      `@@ -1,3 +1,3 @@\n ${BEGIN}\n-[REDACTED]\n+[REDACTED]\n ${END}\n`,
    );
  });

  it.each([
    ['"Authorization: Bearer ${steal()}"', '"Authorization: Bearer [REDACTED]${steal()}"'],
    ["https://u:p$(id)w@host/x", "https://[REDACTED](id)w@host/x"],
    ["https://u:p;reboot;@host/x", "https://[REDACTED];reboot;@host/x"],
    ["Authorization: Bearer abcdefgh12345678;evil", "Authorization: Bearer [REDACTED];evil"],
    ["Authorization: Bearer a`id`b", "Authorization: Bearer [REDACTED]`id`b"],
  ])("keeps code inside a hidden value readable: %s", (line, expected) => {
    expect(shown(adding([line])).text).toBe(adding([expected]));
  });

  it("keeps every line, every sign and every call of any change", async () => {
    const fragments = [
      BEGIN,
      END,
      KEY_LINE,
      "x7Qf0w==",
      ` ghp_${"a1B2".repeat(9)} `,
      "Authorization: Bearer abcdefgh12345678",
      "https://user:pass@host/",
      "${run()}",
      "`id`",
      "[REDACTED]",
      "run();",
      " ",
      '"',
      "\\n",
      "\r",
      "\u200b",
      "+",
      "-",
      "@@",
    ];
    await checkProperty({
      name: "a projected change has the lines and signs of the change",
      generate: (random) => {
        const text = (): string =>
          Array.from({ length: random.integer(0, 6) }, () =>
            Array.from({ length: random.integer(0, 4) }, () => random.pick(fragments)).join(""),
          ).join("\n");
        return { before: text(), after: text() };
      },
      property: ({ before, after }) => {
        const text = hunksOf(before, after);
        const signs = (value: string): readonly string[] =>
          value.split("\n").map((row) => row.charAt(0));
        const projected = shown(text);
        expect(signs(projected.text)).toEqual(signs(text));
        const calls = (value: string): number => value.split("()").length;
        expect(calls(projected.text)).toBe(calls(text));
        expect(projected.text).not.toContain("a1B2a1B2");
      },
    });
  });
});

describe("characters nobody can see", () => {
  it.each([
    ["a right-to-left override", "a\u202eb", "a‹U+202E›b"],
    ["a soft hyphen", "a\u00adb", "a‹U+00AD›b"],
    ["a Hangul filler", "a\u3164b\u115f", "a‹U+3164›b‹U+115F›"],
    ["a tag character", "a\u{e0041}", "a‹U+E0041›"],
    ["a lone carriage return", "safe()\revil()", "safe()‹U+000D›evil()"],
    ["a variation selector on a letter", "a\ufe0f", "a‹U+FE0F›"],
    ["a variation selector on a digit that is no keycap", "1\ufe0f0", "1‹U+FE0F›0"],
    ["a no-break space", "a\u00a0b", "a‹U+00A0›b"],
    ["a thin and an empty braille space", "\u2009\u2800", "‹U+2009›‹U+2800›"],
    ["an ogham and a narrow space", "\u1680\u202f\u205f", "‹U+1680›‹U+202F›‹U+205F›"],
    ["an ideographic space", "a\u3000b", "a‹U+3000›b"],
    ["a hieroglyph joiner", "\u{13430}", "‹U+13430›"],
  ])("writes out %s", (_name, text, expected) => {
    expect(visibleFormatChars(text)).toBe(expected);
  });

  it("keeps an emoji, a keycap, a tab and ordinary text", () => {
    for (const text of ["❤\ufe0f", "1\ufe0f\u20e3", "a\tb", "Größe 尺寸"])
      expect(visibleFormatChars(text)).toBe(text);
  });

  it("leaves uniform Windows line endings alone and writes out mixed ones", () => {
    const uniform = hunksOf("a\r\nb\r\n", "a\r\nc\r\n");
    expect(shown(uniform)).toEqual({ text: uniform, masked: false });
    expect(shown(hunksOf("a\r\nb\r\n", "a\r\nb\n")).text).toContain("-b‹U+000D›\n+b\n");
  });

  it("does not take a last line without a line break for a mixed ending", () => {
    const text = hunksOf("a\r\nb", "a\r\nc");
    expect(shown(text).text).toBe(text);
  });

  it("writes out a carriage return that ends a file without a line break", () => {
    const text = shown(hunksOf("a\r\nb", "a\r\nb\r")).text;
    expect(text).toContain("+b‹U+000D›\n\\ No newline");
    expect(text).toContain(" a\r\n");
  });

  it.each([
    ["an empty file", ""],
    ["one line without its end", "#!/bin/sh"],
  ])("writes out the first Windows line endings of %s", (_name, before) => {
    expect(shown(hunksOf(before, "#!/bin/sh\r\nrun\r\n")).text).toContain(
      "+#!/bin/sh‹U+000D›\n+run‹U+000D›\n",
    );
  });

  it("writes out every carriage return of a new file, whose endings nobody knows yet", () => {
    expect(shown("@@ -0,0 +1,2 @@\n+a\r\n+b\r\n").text).toBe(
      "@@ -0,0 +1,2 @@\n+a‹U+000D›\n+b‹U+000D›\n",
    );
  });
});
