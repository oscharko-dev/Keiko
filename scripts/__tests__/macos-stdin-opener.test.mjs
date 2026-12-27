import { describe, expect, it } from "vitest";

import { resolveMacUrlOpener } from "../../packages/keiko-security/src/macos-url-opener.ts";
import { resolveExternalOpener } from "../lib/browser-opener.mjs";

const open = (url) => resolveExternalOpener(url, "darwin");

describe("the macOS opener of the repository scripts", () => {
  it.each([
    "http://127.0.0.1:1983/",
    "http://localhost:1983/#keiko-app-session=%7B%22requestId%22%3A%22r%22%7D",
    "http://127.0.0.1/#keiko-app-session=x",
  ])("runs the product's own command for %s", (url) => {
    expect(open(url)).toEqual(resolveMacUrlOpener(url));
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
