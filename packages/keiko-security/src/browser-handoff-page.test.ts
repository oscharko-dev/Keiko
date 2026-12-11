import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import {
  BROWSER_HANDOFF_PAGE_TTL_MS,
  BROWSER_HANDOFF_SWEEP_INTERVAL_MS,
  startBrowserHandoffSweeper,
  sweepBrowserHandoffPages,
  writeBrowserHandoffPage as writePage,
  type BrowserHandoffPageOptions,
} from "./browser-handoff-page.js";
import { nullSecurityLogSink, type SecurityLogEvent } from "./log-port.js";
import type { WindowsOwnerPrivateProtectOptions } from "./windows-owner-private.js";

// Every production caller passes its security sink; Windows requires it for the DACL tool.
function writeBrowserHandoffPage(
  directory: string,
  url: string,
  options: BrowserHandoffPageOptions = {},
): string {
  return writePage(directory, url, { securityLogSink: nullSecurityLogSink(), ...options });
}

function expirePage(path: string): void {
  const past = (Date.now() - BROWSER_HANDOFF_PAGE_TTL_MS - 1_000) / 1_000;
  utimesSync(path, past, past);
}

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
    expirePage(first);
    const second = fileURLToPath(writeBrowserHandoffPage(directory, PAIRING_URL));
    expect(readdirSync(directory).sort()).toEqual(
      [second.slice(directory.length + 1), "keep.txt"].sort(),
    );
  });

  it("gives the directory Keiko's owner-private DACL on Windows before any page is written", () => {
    const protect = vi.fn((path: string, _options: WindowsOwnerPrivateProtectOptions): void => {
      expect(readdirSync(path)).toEqual([]);
    });
    const page = fileURLToPath(
      writeBrowserHandoffPage(directory, PAIRING_URL, {
        platform: "win32",
        protectDirectory: protect,
      }),
    );
    const [protectedPath, protectOptions] = protect.mock.calls[0] ?? [];
    expect(protectedPath).toBe(directory);
    expect(protectOptions?.inheritToChildren).toBe(true);
    expect(protectOptions?.securityLogSink).toBeDefined();
    expect(existsSync(page)).toBe(true);
  });

  it("writes nothing when Windows cannot protect the directory", () => {
    const protect = vi.fn(() => {
      throw new Error("synthetic-dacl-refusal");
    });
    expect(() =>
      writeBrowserHandoffPage(directory, PAIRING_URL, {
        platform: "win32",
        protectDirectory: protect,
      }),
    ).toThrow("synthetic-dacl-refusal");
    expect(readdirSync(directory)).toEqual([]);
    expect(() =>
      writePage(directory, PAIRING_URL, { platform: "win32", protectDirectory: vi.fn() }),
    ).toThrow("browser-handoff-sink-required");
  });

  it.skipIf(process.platform === "win32")("refuses a handoff directory that is a link", () => {
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, directory);
    expect(() => writeBrowserHandoffPage(directory, PAIRING_URL)).toThrow(
      "browser-handoff-directory-invalid",
    );
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  it("lets a long-lived owner remove a page whose writer exited before its deadline", () => {
    const page = fileURLToPath(writeBrowserHandoffPage(directory, PAIRING_URL));
    const fresh = fileURLToPath(writeBrowserHandoffPage(directory, PAIRING_URL));
    expirePage(page);
    // The writer's own timer is gone with its process; the owner's sweep at start removes the page.
    const stop = startBrowserHandoffSweeper([directory, directory, join(root, "never-created")]);
    stop();
    expect(existsSync(page)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });

  it("sweeps on its interval, not only when it starts", () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const stop = startBrowserHandoffSweeper([directory]);
      const page = fileURLToPath(writeBrowserHandoffPage(directory, PAIRING_URL));
      expirePage(page);
      vi.advanceTimersByTime(BROWSER_HANDOFF_PAGE_TTL_MS);
      expect(existsSync(page)).toBe(false);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("removes a page written just after a sweep within its lifetime plus one sweep interval", () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"], now: Date.now() });
    try {
      const stop = startBrowserHandoffSweeper([directory]);
      // The page appears right after the start sweep, and its short-lived writer has exited.
      const page = fileURLToPath(writeBrowserHandoffPage(directory, PAIRING_URL));
      vi.advanceTimersByTime(BROWSER_HANDOFF_PAGE_TTL_MS - BROWSER_HANDOFF_SWEEP_INTERVAL_MS);
      expect(existsSync(page)).toBe(true);
      vi.advanceTimersByTime(2 * BROWSER_HANDOFF_SWEEP_INTERVAL_MS);
      expect(existsSync(page)).toBe(false);
      stop();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.skipIf(process.platform === "win32")(
    "never sweeps through a linked directory and reports it as a body-free cleanup outcome",
    () => {
      const elsewhere = join(root, "elsewhere");
      mkdirSync(elsewhere);
      const victim = join(elsewhere, "handoff-0123456789abcdef0123456789abcdef.html");
      writeFileSync(victim, "x");
      expirePage(victim);
      symlinkSync(elsewhere, directory);
      const events: SecurityLogEvent[] = [];
      sweepBrowserHandoffPages(directory, Date.now(), { write: (event) => events.push(event) });
      expect(existsSync(victim)).toBe(true);
      expect(events).toHaveLength(1);
      const persisted = expectActivityLogProof(
        "security.browser-handoff.cleanup-failed.phase",
        formatActivityLogProofLine(events[0] ?? {}),
      );
      expect(persisted).toMatchObject({ phase: "directory", failureKind: "TypeError" });
      expect(JSON.stringify(events)).not.toContain(root);
    },
  );

  it("treats a missing directory as empty without a failure line", () => {
    const events: SecurityLogEvent[] = [];
    sweepBrowserHandoffPages(join(root, "never-created"), Date.now(), {
      write: (event) => events.push(event),
    });
    expect(events).toEqual([]);
  });
});
