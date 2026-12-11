import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BROWSER_HANDOFF_PAGE_TTL_MS, writeBrowserHandoffPage } from "./browser-handoff-page.js";

const PAIRING_URL = "http://127.0.0.1:1983/#keiko-pairing=abc_DEF-123";

let root: string;
let directory: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "keiko-handoff-"));
  directory = join(root, "browser-handoff");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("browser handoff page", () => {
  it("hands an opener a file URL that names no part of the pairing URL", () => {
    const opened = writeBrowserHandoffPage(directory, PAIRING_URL);
    expect(opened.startsWith("file://")).toBe(true);
    expect(opened).not.toContain("keiko-pairing");
    expect(opened).not.toContain("abc_DEF");
    const page = readFileSync(fileURLToPath(opened), "utf8");
    expect(page).toContain(`content="0;url=${PAIRING_URL}"`);
    expect(page).toContain('name="referrer" content="no-referrer"');
  });

  it.skipIf(process.platform === "win32")("keeps the directory and the page owner-only", () => {
    const page = fileURLToPath(writeBrowserHandoffPage(directory, PAIRING_URL));
    expect(statSync(directory).mode & 0o777).toBe(0o700);
    expect(statSync(page).mode & 0o777).toBe(0o600);
  });

  it("refuses anything but a loopback HTTP URL", () => {
    for (const url of [
      "https://127.0.0.1:1983/#x",
      "http://example.com/#x",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "http://127.0.0.2:1983/",
    ])
      expect(() => writeBrowserHandoffPage(directory, url)).toThrow("browser-handoff-url-invalid");
  });

  it("escapes the URL inside the page", () => {
    const page = readFileSync(
      fileURLToPath(writeBrowserHandoffPage(directory, 'http://localhost:1983/#a"><script>')),
      "utf8",
    );
    expect(page).not.toContain("<script>");
    expect(page).not.toContain('a">');
  });

  it("sweeps expired pages and keeps fresh ones and foreign files", () => {
    const first = fileURLToPath(writeBrowserHandoffPage(directory, PAIRING_URL));
    const foreign = join(directory, "keep.txt");
    writeFileSync(foreign, "x");
    const past = (Date.now() - BROWSER_HANDOFF_PAGE_TTL_MS - 1_000) / 1_000;
    utimesSync(first, past, past);
    const second = fileURLToPath(writeBrowserHandoffPage(directory, PAIRING_URL));
    expect(readdirSync(directory).sort()).toEqual(
      [second.slice(directory.length + 1), "keep.txt"].sort(),
    );
  });
});
