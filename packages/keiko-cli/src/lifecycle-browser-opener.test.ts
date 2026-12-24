import { EventEmitter } from "node:events";
import type { SpawnOptions } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

const spawnMock = vi.hoisted(() => vi.fn());

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: spawnMock,
}));

import { WINDOWS_URL_OPENER_SUCCESS_STATUS } from "@oscharko-dev/keiko-security";
import { defaultOpenExternal } from "./lifecycle.js";

const stdinWrites: string[] = [];

// A platform opener that starts and reports success, as `waitForExternalOpener` observes it.
function completedOpener(status = 0): EventEmitter {
  const stdin = Object.assign(new EventEmitter(), {
    end: (input: string): void => void stdinWrites.push(input),
  });
  const child = Object.assign(new EventEmitter(), { unref: (): void => undefined, stdin });
  queueMicrotask(() => {
    child.emit("spawn");
    child.emit("close", status, null);
  });
  return child;
}

// Node throws every refused start from `spawn` itself, except the few it reports through the child.
function thrownRefusal(): never {
  throw Object.assign(new Error("spawn EPERM PRIVATE"), { code: "EPERM" });
}

function endingOpener(...answer: readonly unknown[]): EventEmitter {
  const stdin = Object.assign(new EventEmitter(), { end: (): void => undefined });
  const child = Object.assign(new EventEmitter(), { unref: (): void => undefined, stdin });
  queueMicrotask(() => {
    // An opener that ended without reading breaks the pipe; unhandled, that would end the launcher.
    stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    child.emit(String(answer[0]), ...answer.slice(1));
  });
  return child;
}

function reportedRefusal(): EventEmitter {
  return endingOpener("error", Object.assign(new Error("spawn refused"), { code: "EACCES" }));
}

// Without a free file descriptor Node creates no streams at all and reports the failed start later.
function starvedOpener(): EventEmitter {
  const child = Object.assign(new EventEmitter(), { unref: (): void => undefined });
  process.nextTick(() => {
    child.emit("error", Object.assign(new Error("spawn EMFILE"), { code: "EMFILE" }));
  });
  return child;
}

async function openerSpawnOptions(platform: NodeJS.Platform): Promise<SpawnOptions> {
  const status = platform === "win32" ? WINDOWS_URL_OPENER_SUCCESS_STATUS : 0;
  spawnMock.mockImplementation(() => completedOpener(status));
  await defaultOpenExternal("http://127.0.0.1:1983", platform, process.env);
  expect(spawnMock).toHaveBeenCalledTimes(1);
  return spawnMock.mock.calls[0]?.[2] as SpawnOptions;
}

afterEach(() => {
  spawnMock.mockReset();
  stdinWrites.length = 0;
});

// #4358, Windows guest: the detached PowerShell opener exited 0, started no browser process and
// `keiko start` recorded the hand-off as requested; the same program started attached with a hidden
// window opened the browser.
it("starts the Windows opener attached with a hidden window", async () => {
  const options = await openerSpawnOptions("win32");
  expect(options.detached).toBe(false);
  expect(options.windowsHide).toBe(true);
  // ADR-0141: the opener reads its URL from standard input, never from its arguments.
  expect(options.stdio).toEqual(["pipe", "ignore", "ignore"]);
  expect(stdinWrites).toEqual(["http://127.0.0.1:1983\n"]);
  const args = spawnMock.mock.calls[0]?.[1] as readonly string[];
  expect(args.join(" ")).not.toContain("127.0.0.1:1983");
  // not the caller's directory: a helper that inherits it holds that folder
  expect(options.cwd).toBeDefined();
  expect(options.cwd).not.toBe(process.cwd());
});

// Application control can run a program of its own in place of PowerShell; that one may well end with 0.
it("does not take a Windows program that ends with 0 for an opened browser", async () => {
  spawnMock.mockImplementation(() => completedOpener());
  await expect(
    defaultOpenExternal("http://127.0.0.1:1983", "win32", process.env),
  ).rejects.toMatchObject({ failure: "exit", code: "browser-opener-exit" });
});

it("keeps the detached opener on linux", async () => {
  const options = await openerSpawnOptions("linux");
  expect(options.detached).toBe(true);
  expect(options.windowsHide).toBeUndefined();
  expect(options.stdio).toBe("ignore");
  expect(stdinWrites).toEqual([]);
});

// ADR-0141: no process carries the URL in its arguments on macOS, and no `file:` page is written.
it("starts the detached macOS opener and hands it the URL on standard input", async () => {
  const options = await openerSpawnOptions("darwin");
  expect(options.detached).toBe(true);
  expect(options.stdio).toEqual(["pipe", "ignore", "ignore"]);
  expect(stdinWrites).toEqual(["http://127.0.0.1:1983\n"]);
  const [command, args] = spawnMock.mock.calls[0] as [string, readonly string[]];
  expect(command).toBe("/usr/bin/osascript");
  expect(args.join(" ")).not.toContain("127.0.0.1:1983");
});

it.each([
  ["cannot start", reportedRefusal, { failure: "not-started", code: "EACCES" }],
  [
    "ends with an error",
    (): EventEmitter => endingOpener("close", 1, null),
    { failure: "exit", code: "browser-opener-exit" },
  ],
  [
    "is killed",
    (): EventEmitter => endingOpener("close", null, "SIGKILL"),
    { failure: "signal", code: "browser-opener-signal" },
  ],
])("names the failure of an opener that %s", async (_how, opener, failure) => {
  spawnMock.mockImplementation(opener);
  await expect(
    defaultOpenExternal("http://127.0.0.1:1983", "darwin", process.env),
  ).rejects.toMatchObject(failure);
});

it("records in the caller's log what the opener received", async () => {
  const directory = join(mkdtempSync(join(tmpdir(), "keiko-mac-log-")), "browser-handoff");
  const write = vi.fn();
  spawnMock.mockImplementation(() => completedOpener());
  try {
    await defaultOpenExternal("http://127.0.0.1:1983/#x", "darwin", process.env, directory, {
      write,
    });
    expect(write).toHaveBeenCalledWith(
      expect.objectContaining({ op: "security.browser-handoff.delivery" }),
    );
  } finally {
    rmSync(dirname(directory), { recursive: true, force: true });
  }
});

// A script host that hangs before its own limit starts, or has none (Constrained Language Mode).
it.each([
  ["win32", 65_000, true],
  ["darwin", 20_000, true],
  // xdg-open may be the browser it started.
  ["linux", 5_000, false],
] as const)("reports a hung %s opener after %i ms, ended: %s", async (platform, limitMs, ended) => {
  vi.useFakeTimers();
  try {
    const kill = vi.fn();
    spawnMock.mockImplementation(() =>
      Object.assign(new EventEmitter(), {
        unref: (): void => undefined,
        stdin: Object.assign(new EventEmitter(), { end: (): void => undefined }),
        kill,
      }),
    );
    let failure: unknown;
    const opening = defaultOpenExternal("http://127.0.0.1:1983", platform, process.env).catch(
      (error: unknown) => {
        failure = error;
      },
    );
    await vi.waitFor(() => {
      expect(spawnMock).toHaveBeenCalledOnce();
    });
    await vi.advanceTimersByTimeAsync(limitMs - 1_000);
    expect(failure).toBeUndefined();
    expect(kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    await opening;
    expect(failure).toMatchObject({ failure: "timeout", code: "browser-opener-timeout" });
    expect(kill).toHaveBeenCalledTimes(ended ? 1 : 0);
  } finally {
    vi.useRealTimers();
  }
});

it("stays with the timeout when the hung opener cannot be ended", async () => {
  vi.useFakeTimers();
  try {
    const child = Object.assign(new EventEmitter(), {
      unref: (): void => undefined,
      stdin: Object.assign(new EventEmitter(), { end: (): void => undefined }),
      // Node reports a refused `kill` through the child, within the call.
      kill: (): boolean =>
        child.emit("error", Object.assign(new Error("kill EPERM"), { code: "EPERM" })),
    });
    spawnMock.mockImplementation(() => child);
    const opening = expect(
      defaultOpenExternal("http://127.0.0.1:1983", "darwin", process.env),
    ).rejects.toMatchObject({ failure: "timeout" });
    await vi.waitFor(() => {
      expect(spawnMock).toHaveBeenCalledOnce();
    });
    await vi.advanceTimersByTimeAsync(20_000);
    await opening;
  } finally {
    vi.useRealTimers();
  }
});

it("ends a hung second attempt of the macOS opener too", async () => {
  const directory = join(mkdtempSync(join(tmpdir(), "keiko-mac-hung-")), "browser-handoff");
  const kill = vi.fn();
  spawnMock
    .mockImplementationOnce(thrownRefusal)
    .mockImplementationOnce(() =>
      Object.assign(new EventEmitter(), { unref: (): void => undefined, kill }),
    );
  vi.useFakeTimers();
  try {
    const pairing = "http://127.0.0.1:1983/#keiko-app-session=synthetic";
    let failure: unknown;
    const opening = defaultOpenExternal(pairing, "darwin", process.env, directory).catch(
      (error: unknown) => {
        failure = error;
      },
    );
    await vi.waitFor(() => {
      expect(spawnMock).toHaveBeenCalledTimes(2);
    });
    await vi.advanceTimersByTimeAsync(20_000);
    await opening;
    expect(spawnMock.mock.calls[1]?.[0]).toBe("/usr/bin/open");
    expect(failure).toMatchObject({ failure: "timeout" });
    expect(kill).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
    rmSync(dirname(directory), { recursive: true, force: true });
  }
});

it("names an opener that could not start for want of file descriptors", async () => {
  spawnMock.mockImplementation(starvedOpener);
  await expect(
    defaultOpenExternal("http://127.0.0.1:1983", "win32", process.env),
  ).rejects.toMatchObject({ failure: "not-started", code: "EMFILE" });
});

it.each([
  ["throws", thrownRefusal],
  ["is reported by the child", reportedRefusal],
  ["leaves the child without streams", starvedOpener],
])("opens the one-shot page when the macOS opener's refused start %s", async (_how, refused) => {
  const directory = join(mkdtempSync(join(tmpdir(), "keiko-mac-opener-")), "browser-handoff");
  const pairing = "http://127.0.0.1:1983/#keiko-app-session=synthetic";
  spawnMock.mockImplementationOnce(refused).mockImplementationOnce(() => completedOpener());
  try {
    await defaultOpenExternal(pairing, "darwin", process.env, directory);
    const commands = spawnMock.mock.calls.map((call) => String(call[0]));
    expect(commands).toEqual(["/usr/bin/osascript", "/usr/bin/open"]);
    const args = spawnMock.mock.calls.flatMap((call) => call[1] as readonly string[]).join(" ");
    expect(args).not.toContain("keiko-app-session");
    expect(args).toContain(`file://${directory}/handoff-`);
  } finally {
    rmSync(dirname(directory), { recursive: true, force: true });
  }
});
