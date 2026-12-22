import { describe, expect, it } from "vitest";

import { resolveMacUrlOpener } from "../../packages/keiko-security/src/macos-url-opener.ts";
import { resolveExternalOpener } from "../dev-start.mjs";
import { browserOpener } from "../portable-manual-review.mjs";

// Every opener by the command it would run and the line it would hand to osascript.
const OPENERS = [
  ["dev:start", (url) => resolveExternalOpener(url, "darwin")],
  [
    "the portable review",
    (url) => {
      const { command, args, input } = browserOpener(url, "darwin");
      return { command, args, stdin: input };
    },
  ],
];

describe.each(OPENERS)("the macOS opener of %s", (_name, open) => {
  it.each([
    "http://127.0.0.1:1983/",
    "http://localhost:1983/#keiko-app-session=%7B%22requestId%22%3A%22r%22%7D",
    "http://127.0.0.1/#keiko-app-session=x",
  ])("runs the product's own command for %s", (url) => {
    const { command, args, stdin } = resolveMacUrlOpener(url);
    expect(open(url)).toEqual({ command, args, stdin });
  });

  it.each([
    "http://127.0.0.1@example.com/",
    'http://127.0.0.1:1983/#a"b',
    "http://127.0.0.1:1983/#a\nb",
    "file:///etc/passwd",
  ])("refuses %j", (url) => {
    expect(() => open(url)).toThrow("macos-url-opener-url-invalid");
  });
});
