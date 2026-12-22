import { Buffer } from "node:buffer";
import { URL } from "node:url";

import { describe, expect, it } from "vitest";

import { resolveWindowsUrlOpener } from "../../packages/keiko-security/src/windows-url-opener.ts";
import { resolveExternalOpener } from "../dev-start.mjs";
import { windowsStdinOpener } from "../lib/windows-stdin-opener.mjs";
import { browserOpener } from "../portable-manual-review.mjs";

const ENV = { SystemRoot: String.raw`C:\Windows` };
// Every opener by the line it would hand to PowerShell.
const OPENERS = [
  ["the product", (url) => resolveWindowsUrlOpener(url, ENV).stdin],
  ["dev:start", (url) => resolveExternalOpener(url, "win32").stdin],
  ["the portable review", (url) => browserOpener(url, "win32").input],
];

function programOf(args) {
  return Buffer.from(args.at(-1), "base64").toString("utf16le");
}

it("runs the product's own statements, so neither copy calls .NET under script rules", () => {
  const url = "http://127.0.0.1:1983/";
  const program = programOf(windowsStdinOpener(url).args);
  expect(program).not.toContain("::");
  // The product adds its time limit between loading the module and opening the URL, and nothing else.
  const lines = programOf(resolveWindowsUrlOpener(url, ENV).args).split("\n");
  const limit = lines.findIndex((line) => line.startsWith("if ($ExecutionContext"));
  const own = [...lines.slice(0, limit), ...lines.slice(lines.indexOf("}") + 1)];
  expect(program.split("\n")).toEqual(own);
});

it("ends a hung opener when the product does", () => {
  const url = "http://127.0.0.1:1983/";
  const { timeoutMs } = resolveWindowsUrlOpener(url, ENV);
  expect(resolveExternalOpener(url, "win32").timeoutMs).toBe(timeoutMs);
  expect(browserOpener(url, "win32").timeoutMs).toBe(timeoutMs);
});

describe.each(OPENERS)("the Windows opener of %s", (_name, line) => {
  it.each([
    "http://127.0.0.1:1983/",
    "http://localhost:1983/#keiko-app-session=%7B%22requestId%22%3A%22r%22%7D",
    // `new URL` drops the default port, so a pairing URL on port 80 carries none.
    new URL("http://127.0.0.1:80/#keiko-app-session=x").href,
  ])("opens %s", (url) => {
    expect(line(url)).toBe(`${url}\n`);
  });

  it.each([
    "http://127.0.0.1.example.com/",
    "http://127.0.0.1@example.com/",
    "http://127.0.0.1:1983/#a'b",
    'http://127.0.0.1:1983/#a"b',
    "http://127.0.0.1:1983/#a`b",
    "http://127.0.0.1:1983/#a<b",
    "http://127.0.0.1:1983/#a\\b",
    "http://127.0.0.1:1983/#a\ncalc",
    "calc.exe",
  ])("refuses %j", (url) => {
    expect(() => line(url)).toThrow("windows-url-opener-url-invalid");
  });
});
