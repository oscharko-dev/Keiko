import { expect, it } from "vitest";

import { resolveMacUrlOpener } from "../../packages/keiko-security/src/macos-url-opener.ts";
import { resolveWindowsUrlOpener } from "../../packages/keiko-security/src/windows-url-opener.ts";
import {
  assertFrequencyFloor,
  checkProperty,
  shrinkString,
  unicodeString,
} from "../../tests/support/property-testing.ts";
import { macosStdinOpener } from "../lib/macos-stdin-opener.mjs";
import { windowsStdinOpener } from "../lib/windows-stdin-opener.mjs";

// The repository scripts run before the packages are built, so they carry their own copy of the rule
// that says which URL may go to an opener. Each copy must answer as the product does for every URL.
const ENV = { SystemRoot: String.raw`C:\Windows` };
const COPIES = [
  ["macOS", (url) => macosStdinOpener(url).stdin, (url) => resolveMacUrlOpener(url).stdin],
  [
    "Windows",
    (url) => windowsStdinOpener(url).stdin,
    (url) => resolveWindowsUrlOpener(url, ENV).stdin,
  ],
];

// Each part is usually one the product admits, so that one wrong part decides many of the URLs.
const PARTS = [
  { admitted: ["http://"], other: ["https://", "HTTP://", "file://", ""] },
  { admitted: ["127.0.0.1", "localhost"], other: ["127.0.0.2", "127a0b0c1", "[::1]"] },
  {
    admitted: ["", ":1", ":1983", ":65535"],
    other: [":123456", ":", ":a", ".example.com", "@example.com"],
  },
  { admitted: ["", "/", "#", "/#"], other: ["?", "x"] },
];
// Every ASCII character, so that each one the rule admits or refuses is drawn.
const ASCII = Array.from({ length: 128 }, (_, code) => String.fromCharCode(code));
const ADMITTED = ASCII.filter((character) => /[\w.~:/?#[\]@!$&()*+,;=%-]/u.test(character));

function rest(random) {
  const length = random.integer(0, 12);
  const admitted = Array.from({ length }, () => random.pick(ADMITTED)).join("");
  if (random.chance(0.5)) return admitted;
  const other = random.chance(0.8) ? random.pick(ASCII) : unicodeString(3)(random);
  const at = random.integer(0, admitted.length);
  return admitted.slice(0, at) + other + admitted.slice(at);
}

function loopbackLikeUrl(random) {
  const parts = PARTS.map(({ admitted, other }) =>
    random.pick(random.chance(0.85) ? admitted : other),
  );
  const line = random.chance(0.05) ? random.pick(["\n", "\r\n", " "]) : "";
  return parts.join("") + rest(random) + line;
}

function answer(open, url) {
  try {
    return open(url);
  } catch (error) {
    return `refused: ${error.message}`;
  }
}

it.each(COPIES)(
  "the scripts' %s opener admits exactly what the product admits",
  async (_name, copy, product) => {
    let admitted = 0;
    let total = 0;
    const name = `loopback opener parity ${_name}`;
    await checkProperty({
      name,
      runs: 2_000,
      generate: loopbackLikeUrl,
      shrink: shrinkString,
      property: (url) => {
        const expected = answer(product, url);
        total += 1;
        if (!expected.startsWith("refused")) admitted += 1;
        expect(answer(copy, url)).toBe(expected);
      },
    });
    assertFrequencyFloor({
      what: "a URL the product admits",
      count: admitted,
      runs: total,
      share: 0.1,
      validatedRuns: 2_000,
    });
  },
);
