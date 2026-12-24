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
import { CODING_APP_SESSION_PAIRING_MAX_AGE_MS } from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import {
  BROWSER_HANDOFF_PAGE_TTL_MS,
  BROWSER_HANDOFF_SWEEP_INTERVAL_MS,
  BrowserOpenerError,
  startBrowserOpener,
  browserOpenerExitFailure,
  browserHandoffUrl,
  deliverBrowserHandoff,
  startBrowserHandoffSweeper,
  sweepBrowserHandoffPages,
  writeBrowserHandoffPage as writePage,
  type BrowserHandoffPageOptions,
} from "./browser-handoff-page.js";
import { nullSecurityLogSink, type SecurityLogEvent, type SecurityLogSink } from "./log-port.js";

// Every production caller passes its security sink. Pages exist only off Windows, so the page cases
// name a POSIX platform and run on every host.
function writeBrowserHandoffPage(
  directory: string,
  url: string,
  options: BrowserHandoffPageOptions = {},
): string {
  return writePage(directory, url, {
    securityLogSink: nullSecurityLogSink(),
    platform: "linux",
    ...options,
  });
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

function recordingSink(): { readonly events: SecurityLogEvent[]; readonly sink: SecurityLogSink } {
  const events: SecurityLogEvent[] = [];
  return { events, sink: { write: (event): void => void events.push(event) } };
}

function deliveryProof(event: SecurityLogEvent | undefined): unknown {
  return expectActivityLogProof(
    "security.browser-handoff.delivery.line",
    formatActivityLogProofLine(event ?? {}),
  );
}

describe("browserHandoffUrl", () => {
  it.each(["win32", "darwin"] as const)(
    "hands a %s opener the exact loopback URL, writes nothing and records the delivery",
    (platform) => {
      const { events, sink } = recordingSink();
      expect(browserHandoffUrl(directory, PAIRING_URL, { platform, securityLogSink: sink })).toBe(
        PAIRING_URL,
      );
      expect(existsSync(directory)).toBe(false);
      expect(events).toHaveLength(1);
      expect(deliveryProof(events[0])).toMatchObject({
        op: "security.browser-handoff.delivery",
        delivery: "opener-stdin",
      });
      expect(JSON.stringify(events)).not.toContain("keiko-pairing");
    },
  );

  it.each(["win32", "darwin"] as const)("refuses anything but a loopback URL on %s", (platform) => {
    for (const url of ["https://127.0.0.1:1983/#x", "http://example.com/#x", "file:///C:/x.html"])
      expect(() => browserHandoffUrl(directory, url, { platform })).toThrow(
        "browser-handoff-url-invalid",
      );
  });

  it("hands a Linux opener a one-shot page that names no part of the pairing URL", () => {
    const { events, sink } = recordingSink();
    const opened = browserHandoffUrl(directory, PAIRING_URL, {
      platform: "linux",
      securityLogSink: sink,
    });
    expect(opened.startsWith("file://")).toBe(true);
    expect(opened).not.toContain("keiko-pairing");
    expect(readFileSync(fileURLToPath(opened), "utf8")).toContain(`url=${PAIRING_URL}"`);
    expect(events.map((event) => event.extra?.delivery)).toEqual(["handoff-page"]);
    expect(JSON.stringify(events)).not.toContain(root);
  });
});

describe("deliverBrowserHandoff", () => {
  async function deliver(
    platform: NodeJS.Platform,
    answers: readonly (Error | undefined)[],
  ): Promise<{ readonly targets: string[]; readonly events: SecurityLogEvent[]; error?: unknown }> {
    const targets: string[] = [];
    const { events, sink } = recordingSink();
    const open = (target: string): Promise<void> => {
      const answer = answers[targets.length];
      targets.push(target);
      return answer === undefined ? Promise.resolve() : Promise.reject(answer);
    };
    try {
      await deliverBrowserHandoff(directory, PAIRING_URL, open, {
        platform,
        securityLogSink: sink,
      });
      return { targets, events };
    } catch (error) {
      return { targets, events, error };
    }
  }

  it.each(["not-started", "exit", "signal"] as const)(
    "falls back to the one-shot page when the macOS opener fails (%s), and records why",
    async (failure) => {
      const { targets, events, error } = await deliver("darwin", [new BrowserOpenerError(failure)]);
      expect(error).toBeUndefined();
      expect(targets).toHaveLength(2);
      expect(targets[0]).toBe(PAIRING_URL);
      expect(targets[1]).not.toContain("keiko-pairing");
      expect(readFileSync(fileURLToPath(targets[1] ?? ""), "utf8")).toContain(PAIRING_URL);
      expect(events).toHaveLength(2);
      expect(deliveryProof(events[1])).toMatchObject({
        delivery: "handoff-page-fallback",
        openerFailure: failure,
        failureKind: `browser-opener-${failure}`,
      });
      expect(events[1]).toMatchObject({ level: "warn", errorKind: "unavailable" });
      expect(JSON.stringify(events)).not.toContain("keiko-pairing");
      expect(JSON.stringify(events)).not.toContain(root);
    },
  );

  // Node throws a start refused with EPERM instead of reporting it through the child.
  it("treats a start the system refuses by throwing like one it reports", async () => {
    const refused = Object.assign(new Error("PRIVATE"), { code: "EPERM" });
    const start = (): never =>
      startBrowserOpener(() => {
        throw refused;
      });
    let thrown: unknown;
    try {
      start();
    } catch (error) {
      thrown = error;
    }
    const { targets, events, error } = await deliver("darwin", [thrown as Error]);
    expect(error).toBeUndefined();
    expect(targets).toHaveLength(2);
    expect(deliveryProof(events[1])).toMatchObject({
      openerFailure: "not-started",
      failureKind: "EPERM",
    });
    expect(JSON.stringify(events)).not.toContain("PRIVATE");
    expect(startBrowserOpener(() => "child")).toBe("child");
  });

  it("records why the opener failed even when the page cannot be written", async () => {
    writeFileSync(join(root, "occupied"), "synthetic");
    const { events, sink } = recordingSink();
    const targets: string[] = [];
    await expect(
      deliverBrowserHandoff(
        join(root, "occupied"),
        PAIRING_URL,
        (target) => {
          targets.push(target);
          return Promise.reject(new BrowserOpenerError("exit"));
        },
        { platform: "darwin", securityLogSink: sink },
      ),
    ).rejects.toMatchObject({ code: "EEXIST" });
    expect(targets).toHaveLength(1);
    expect(deliveryProof(events[1])).toMatchObject({ failureKind: "browser-opener-exit" });
  });

  it("fails with the second opener's error when the page cannot be opened either", async () => {
    const second = new BrowserOpenerError("exit");
    const { targets, error } = await deliver("darwin", [new BrowserOpenerError("exit"), second]);
    expect(targets).toHaveLength(2);
    expect(error).toBe(second);
  });

  it.each([
    ["darwin", new BrowserOpenerError("timeout")],
    ["darwin", new TypeError("not an opener result")],
    ["win32", new BrowserOpenerError("exit")],
    ["linux", new BrowserOpenerError("exit")],
  ] as const)("opens nothing a second time on %s after %s", async (platform, failure) => {
    const { targets, events, error } = await deliver(platform, [failure]);
    expect(error).toBe(failure);
    expect(targets).toHaveLength(1);
    expect(events).toHaveLength(1);
  });

  it("names how an opener ended, the Windows program's own time limit included", () => {
    expect(browserOpenerExitFailure(1, null)).toBe("exit");
    expect(browserOpenerExitFailure(null, "SIGKILL")).toBe("signal");
    // `Process.Kill()` in the program's watchdog, as Node reports it.
    expect(browserOpenerExitFailure(4_294_967_295, null)).toBe("timeout");
    expect(new BrowserOpenerError("timeout").code).toBe("browser-opener-timeout");
  });

  it("keeps the system error code of a failed start and nothing else of it", () => {
    const start = Object.assign(new Error(`spawn ${PAIRING_URL}`), { code: "EPERM" });
    const error = new BrowserOpenerError("not-started", start);
    expect(error.code).toBe("EPERM");
    expect(JSON.stringify(error) + error.message + String(error.cause)).not.toContain("pairing");
  });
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

  // A managed browser that refuses `file:` pages by policy could not open Keiko on Windows, where
  // the page protected nothing (see browser-handoff-page.ts): Windows never writes one.
  it("never writes a page on Windows", () => {
    expect(() => writeBrowserHandoffPage(directory, PAIRING_URL, { platform: "win32" })).toThrow(
      "browser-handoff-page-unsupported",
    );
    expect(existsSync(directory)).toBe(false);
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

  it("sweeps a page only once its pairing can no longer be redeemed (#4801)", () => {
    expect(BROWSER_HANDOFF_PAGE_TTL_MS).toBe(CODING_APP_SESSION_PAIRING_MAX_AGE_MS);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const page = fileURLToPath(writeBrowserHandoffPage(directory, PAIRING_URL));
      const writtenAtMs = statSync(page).mtimeMs;
      vi.advanceTimersByTime(61_000);
      sweepBrowserHandoffPages(directory, writtenAtMs + 61_000, nullSecurityLogSink());
      expect(existsSync(page)).toBe(true);
      sweepBrowserHandoffPages(
        directory,
        writtenAtMs + CODING_APP_SESSION_PAIRING_MAX_AGE_MS,
        nullSecurityLogSink(),
      );
      expect(existsSync(page)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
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
