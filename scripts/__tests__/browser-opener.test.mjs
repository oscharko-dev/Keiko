import { Buffer } from "node:buffer";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as security from "../../packages/keiko-security/src/index.ts";
import { openExternal, openPairedUrl, resolveExternalOpener } from "../lib/browser-opener.mjs";

const URL_WITH_PAIRING = "http://localhost:1983/#keiko-app-session=%7B%22requestId%22%3A%22r%22%7D";

function openerProcess(answer, { stdin = true, kill = vi.fn() } = {}) {
  const child = Object.assign(new EventEmitter(), { unref: vi.fn(), kill });
  if (stdin) child.stdin = Object.assign(new EventEmitter(), { end: vi.fn() });
  if (answer !== undefined) process.nextTick(() => child.emit(...answer));
  return child;
}

const failedStart = (code) => ["error", Object.assign(new Error("spawn"), { code })];

describe("resolveExternalOpener", () => {
  // #2478 (Qodo #2514 finding 1): a percent-encoded pairing fragment must never pass through
  // cmd.exe, whose %...% expansion corrupts the URL and leaves the opened window unpaired. ADR-0141:
  // nor may it appear in the opener's arguments; the fixed program reads it from standard input.
  it("opens Windows URLs through a fixed PowerShell program fed on stdin, never cmd start", () => {
    vi.stubEnv("SystemRoot", String.raw`D:\Windows`);
    try {
      const { command, args, stdin } = resolveExternalOpener(URL_WITH_PAIRING, "win32");
      expect(command).toBe(String.raw`D:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`);
      expect(stdin).toBe(`${URL_WITH_PAIRING}\n`);
      const program = Buffer.from(args.at(-1), "base64").toString("utf16le");
      expect(`${args.join(" ")} ${program}`).not.toContain("keiko-app-session");
      expect(program).toContain("foreach ($line in $input)");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps the URL out of the macOS arguments and gives Linux its page", () => {
    const mac = resolveExternalOpener(URL_WITH_PAIRING, "darwin");
    expect(mac.command).toBe("/usr/bin/osascript");
    expect(mac.args.join(" ")).not.toContain("keiko-app-session");
    const page = `file:///state/browser-handoff/handoff-${"a".repeat(32)}.html`;
    expect(resolveExternalOpener(page, "linux")).toEqual({ command: "xdg-open", args: [page] });
    expect(resolveExternalOpener(page, "darwin")).toEqual({
      command: "/usr/bin/open",
      args: [page],
      timeoutMs: 20_000,
    });
  });
});

describe("openExternal", () => {
  // Node gives a child it could not start for want of file descriptors no streams at all.
  it.each(["darwin", "win32"])("names a %s opener without standard input", async (platform) => {
    const spawnImpl = () => openerProcess(failedStart("EMFILE"), { stdin: false });
    await expect(openExternal(URL_WITH_PAIRING, { platform, spawnImpl })).rejects.toMatchObject({
      failure: "not-started",
      message: "the browser opener could not start (EMFILE)",
    });
  });

  // Application control can run a program of its own in place of PowerShell; that one may end with 0.
  it("takes only the Windows program's own exit status as opened", async () => {
    const ending = (code) => () => openerProcess(["close", code, null]);
    const { successStatus } = resolveExternalOpener(URL_WITH_PAIRING, "win32");
    const open = (code) =>
      openExternal(URL_WITH_PAIRING, { platform: "win32", spawnImpl: ending(code) });
    await expect(open(0)).rejects.toMatchObject({ failure: "exit" });
    await expect(open(successStatus)).resolves.toBe("opened");
  });

  it("names a start that Node refuses by throwing", async () => {
    const spawnImpl = () => {
      throw Object.assign(new Error("spawn EPERM"), { code: "EPERM" });
    };
    await expect(
      openExternal(URL_WITH_PAIRING, { platform: "darwin", spawnImpl }),
    ).rejects.toMatchObject({ failure: "not-started" });
  });

  it("stays with the timeout when the hung opener cannot be ended", async () => {
    vi.useFakeTimers();
    try {
      const child = openerProcess(undefined);
      child.kill = () => child.emit("error", Object.assign(new Error("kill"), { code: "EPERM" }));
      const opening = expect(
        openExternal(URL_WITH_PAIRING, { platform: "darwin", spawnImpl: () => child }),
      ).rejects.toMatchObject({ failure: "timeout" });
      await vi.advanceTimersByTimeAsync(20_000);
      await opening;
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("openPairedUrl", () => {
  let root;
  let directory;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "keiko-script-opener-"));
    directory = join(root, "browser-handoff");
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("gives the Linux opener the one-shot page, never the pairing URL", async () => {
    const open = vi.fn(async () => "running");
    await expect(
      openPairedUrl(URL_WITH_PAIRING, { directory, security, platform: "linux", open }),
    ).resolves.toBe("running");
    const [opened] = open.mock.calls[0];
    expect(opened).not.toContain("#");
    expect(readFileSync(fileURLToPath(opened), "utf8")).toContain("#keiko-app-session=");
  });

  it.each(["win32", "darwin"])("writes no page where %s reads standard input", async (platform) => {
    const open = vi.fn(async () => "opened");
    await openPairedUrl(URL_WITH_PAIRING, { directory, security, platform, open });
    expect(open).toHaveBeenCalledExactlyOnceWith(URL_WITH_PAIRING, { platform });
    expect(existsSync(directory)).toBe(false);
  });

  it.each([
    ["could not start (EACCES)", failedStart("EACCES")],
    ["ended with 1", ["close", 1, null]],
    ["ended with SIGKILL", ["close", null, "SIGKILL"]],
  ])("opens the one-shot page where osascript %s", async (reason, firstAnswer) => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const started = [];
    const spawnImpl = (command, args) => {
      started.push([command, args]);
      return openerProcess(started.length === 1 ? firstAnswer : ["close", 0, null]);
    };
    const open = (url, seams) => openExternal(url, { ...seams, spawnImpl });
    await expect(
      openPairedUrl(URL_WITH_PAIRING, { directory, security, platform: "darwin", open }),
    ).resolves.toBe("opened");
    expect(started.map(([command]) => command)).toEqual(["/usr/bin/osascript", "/usr/bin/open"]);
    expect(JSON.stringify(started)).not.toContain("keiko-app-session");
    expect(log.mock.calls).toEqual([
      [`the browser opener ${reason}; trying a one-time local page.`],
    ]);
    log.mockRestore();
  });

  it("still names the refused opener when no page can be written", async () => {
    writeFileSync(directory, "a file where the folder belongs");
    const open = vi.fn(async () => {
      throw Object.assign(new Error("the browser opener could not start (EPERM)"), {
        failure: "not-started",
      });
    });
    await expect(
      openPairedUrl(URL_WITH_PAIRING, { directory, security, platform: "darwin", open }),
    ).rejects.toThrow(
      "the browser opener could not start (EPERM), and no one-time page could be written",
    );
    expect(open).toHaveBeenCalledOnce();
  });

  it.each([
    ["win32", "not-started"],
    ["darwin", "timeout"],
  ])("makes no second attempt on %s after %s", async (platform, failure) => {
    const open = vi.fn(async () => {
      throw Object.assign(new Error("the browser opener failed"), { failure });
    });
    await expect(
      openPairedUrl(URL_WITH_PAIRING, { directory, security, platform, open }),
    ).rejects.toMatchObject({ failure, message: "the browser opener failed" });
    expect(open).toHaveBeenCalledOnce();
  });

  it("reports the second opener where both of them fail", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const answers = ["the browser opener ended with 1", "the browser opener ended with 2"];
    const open = vi.fn(async () => {
      throw Object.assign(new Error(answers[open.mock.calls.length - 1]), { failure: "exit" });
    });
    await expect(
      openPairedUrl(URL_WITH_PAIRING, { directory, security, platform: "darwin", open }),
    ).rejects.toMatchObject({ failure: "exit", message: answers[1] });
    expect(open).toHaveBeenCalledTimes(2);
    log.mockRestore();
  });
});
