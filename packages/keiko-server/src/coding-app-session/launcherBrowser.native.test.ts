import { EventEmitter } from "node:events";
import { execFile, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { CODING_APP_SESSION_BROWSER_OPEN_WAIT_MS } from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import {
  BROWSER_HANDOFF_PAGE_TTL_MS,
  resolveWindowsUrlOpener,
  WINDOWS_URL_OPENER_SUCCESS_STATUS,
} from "@oscharko-dev/keiko-security";
import { resetServerLogger } from "../../../../tests/support/activity-log-test-support.js";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import { createServerLogger, setServerLogger } from "../observability/index.js";
import {
  nativeBrowserCommand,
  resolveLauncherBrowser as resolveBrowser,
} from "./launcherBrowser.js";
import { SESSION_PAIRING_LAUNCHER_SECRET_ENV } from "./launcherSessionPairingPort.js";
import { createPairingHold } from "./pairingHold.js";

function resolveLauncherBrowser(
  env: Parameters<typeof resolveBrowser>[0],
  stateRoot: string,
): ReturnType<typeof resolveBrowser> {
  return resolveBrowser(env, stateRoot, createPairingHold());
}

vi.mock("node:child_process", () => ({ execFile: vi.fn(), spawn: vi.fn() }));
// The real resolver validates the inbox PowerShell against the host's system directory, which a
// Linux or macOS host does not have; the Windows opener's start options are what is pinned here.
// The handoff page is written for real.
vi.mock("@oscharko-dev/keiko-security", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@oscharko-dev/keiko-security")>();
  return {
    ...actual,
    resolveWindowsUrlOpener: vi.fn((url: string) => ({
      command: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-EncodedCommand", "synthetic"],
      stdin: `${url}\n`,
      timeoutMs: 30_000,
      successStatus: actual.WINDOWS_URL_OPENER_SUCCESS_STATUS,
    })),
  };
});
const stateRoot = mkdtempSync(join(tmpdir(), "keiko-launcher-browser-"));
afterAll(() => {
  rmSync(stateRoot, { recursive: true, force: true });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.useRealTimers();
  resetServerLogger();
});
const env = {
  [SESSION_PAIRING_LAUNCHER_SECRET_ENV]: "synthetic-opener-secret-with-at-least-32-characters",
  KEIKO_UI_PORT: "1983",
};

it.each([
  {},
  { ...env, NODE_ENV: "test" },
  { ...env, KEIKO_UI_PORT: "1983junk" },
  { ...env, KEIKO_UI_PORT: "0" },
  { ...env, KEIKO_UI_PORT: "65536" },
  { ...env, [SESSION_PAIRING_LAUNCHER_SECRET_ENV]: "short" },
])("requires trusted launcher configuration", (input) => {
  expect(resolveLauncherBrowser(input, stateRoot)).toBeUndefined();
  expect(execFile).not.toHaveBeenCalled();
  expect(spawn).not.toHaveBeenCalled();
});

it("keeps all platform targets fixed and rejects unsupported combinations", () => {
  for (const target of ["default", "chrome", "firefox", "edge", "safari"] as const) {
    expect(nativeBrowserCommand(target, "http://localhost:1983", "darwin")?.command).toBe(
      "/usr/bin/osascript",
    );
    expect(nativeBrowserCommand(target, "http://localhost:1983", "freebsd")).toBeUndefined();
  }
  expect(nativeBrowserCommand("safari", "http://localhost:1983", "win32")).toBeUndefined();
});

type ExecCallback = (error: (Error & { code?: unknown; killed?: boolean }) | null) => void;

/** Runs `check` as macOS, with each opener start answered by the next of `answers`. */
async function onMacos(
  answers: readonly Parameters<ExecCallback>[0][],
  check: (written: readonly string[]) => Promise<void>,
): Promise<void> {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "darwin" });
  const written: string[] = [];
  const pending = [...answers];
  vi.mocked(execFile).mockImplementation((...args: unknown[]) => {
    const answer = pending.shift() ?? null;
    // Node throws a start that `EPERM` refuses and reports the others through the callback.
    if (answer?.code === "EPERM" && !("syscall" in answer)) throw answer;
    (args.at(-1) as ExecCallback)(answer);
    // An opener that ended without reading breaks the pipe; unhandled, that would end the server.
    const stdin = Object.assign(new EventEmitter(), {
      end: (input: string): void => {
        written.push(input);
        queueMicrotask(() => {
          stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
        });
      },
    });
    return { stdin } as never;
  });
  try {
    await check(written);
  } finally {
    if (platform !== undefined) Object.defineProperty(process, "platform", platform);
    vi.unstubAllEnvs();
  }
}

function openerStarts(): readonly (readonly [string, readonly string[]])[] {
  return vi.mocked(execFile).mock.calls.map((call) => [call[0], call[1] ?? []] as const);
}

it("bounds the OS opener and excludes provider and launcher secrets from its environment", async () => {
  vi.stubEnv("KEIKO_TEST_PROVIDER_SECRET", "synthetic-provider-secret");
  const directory = join(stateRoot, "browser-handoff");
  const pagesBefore = existsSync(directory) ? readdirSync(directory) : [];
  await onMacos([null], async (written) => {
    expect(
      await resolveLauncherBrowser(env, stateRoot)?.open("firefox", "http://localhost:1983"),
    ).toBe("opened");
    const [command, args, options] = vi.mocked(execFile).mock.calls[0] ?? [];
    expect(command).toBe("/usr/bin/osascript");
    expect(options).toMatchObject({ shell: false, timeout: 20_000, maxBuffer: 1024 * 1024 });
    // ADR-0141: the pairing URL reaches the opener on its standard input, never in its arguments,
    // which any process of the same user could read; and no `file:` page is written.
    expect((args ?? []).join(" ")).not.toContain("keiko-app-session");
    expect(written).toHaveLength(1);
    expect(written[0]).toMatch(/^http:\/\/localhost:1983\/#keiko-app-session=\S+\n$/u);
    expect(existsSync(directory) ? readdirSync(directory) : []).toEqual(pagesBefore);
    expect(JSON.stringify(options)).not.toContain("synthetic-provider-secret");
    expect(JSON.stringify(options)).not.toContain(env[SESSION_PAIRING_LAUNCHER_SECRET_ENV]);
  });
});

it.each([
  ["is refused by application control", Object.assign(new Error("PRIVATE"), { code: "EPERM" })],
  ["cannot start", Object.assign(new Error("PRIVATE"), { code: "EACCES" })],
  ["ends with an error", Object.assign(new Error("PRIVATE"), { code: 1 })],
  ["is killed by the system", Object.assign(new Error("PRIVATE"), { signal: "SIGKILL" })],
])("opens the one-shot page when macOS osascript %s", async (_name, refused) => {
  await onMacos([refused, null], async () => {
    expect(
      await resolveLauncherBrowser(env, stateRoot)?.open("chrome", "http://localhost:1983"),
    ).toBe("opened");
    const [first, second, ...rest] = openerStarts();
    expect(rest).toEqual([]);
    expect(first?.[0]).toBe("/usr/bin/osascript");
    expect(second?.[0]).toBe("/usr/bin/open");
    expect(second?.[1].slice(0, 2)).toEqual(["-b", "com.google.Chrome"]);
    const page = second?.[1].at(-1) ?? "";
    expect(page.startsWith(`file://${stateRoot}/browser-handoff/handoff-`)).toBe(true);
    expect(second?.[1].join(" ")).not.toContain("#");
    expect(readFileSync(fileURLToPath(page), "utf8")).toContain("http://localhost:1983/#");
  });
});

it.each([
  ["ran out of time", { killed: true }, "browser-opener-timeout"],
  ["could not be ended", { code: "EPERM", syscall: "kill" }, "browser-opener-timeout"],
  ["printed too much", { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }, "opener-output-limit"],
])("does not open a second window after an opener that %s", async (_name, ended, failureKind) => {
  await onMacos([Object.assign(new Error("PRIVATE"), ended)], async () => {
    await expect(
      resolveLauncherBrowser(env, stateRoot)?.open("chrome", "http://localhost:1983"),
    ).rejects.toMatchObject({ message: "Browser launcher failed", failureKind });
    expect(openerStarts()).toHaveLength(1);
  });
});

it.each([
  ["ended with an error", { code: 1 }, "browser-opener-exit"],
  ["was killed", { code: null, signal: "SIGKILL" }, "browser-opener-signal"],
  ["could not start", { code: "EACCES" }, "EACCES"],
])("names how the page's opener failed as well when it %s", async (_name, ended, failureKind) => {
  // The first attempt fails in another way, so the name can only come from the second.
  const first = Object.assign(new Error("PRIVATE"), { code: "ENOEXEC" });
  const second = Object.assign(new Error("PRIVATE_NATIVE_ARGUMENT"), ended);
  await onMacos([first, second], async () => {
    await expect(
      resolveLauncherBrowser(env, stateRoot)?.open("chrome", "http://localhost:1983"),
    ).rejects.toMatchObject({ message: "Browser launcher failed", failureKind });
    expect(openerStarts()).toHaveLength(2);
  });
});

it("records what the opener received under the request's own correlation", async () => {
  const sink = createBufferedServerLogSink();
  setServerLogger(createServerLogger({ sink, level: "debug" }));
  await onMacos([null], async () => {
    await resolveLauncherBrowser(env, stateRoot)?.open(
      "default",
      "http://localhost:1983",
      "corr-connect-browser",
    );
  });
  expect(sink.events).toContainEqual(
    expect.objectContaining({
      op: "security.browser-handoff.delivery",
      correlationId: "corr-connect-browser",
    }),
  );
});

// #4621: the server owns no console on Windows (it is started detached), so a PowerShell opener
// started without `windowsHide` gets a console window of its own, and a default terminal such as
// Windows Terminal shows it on every "Connect browser" click.
// Application control can run a program of its own in place of PowerShell, which may well end with 0
// (`null`): only the program's own exit status counts as opened.
it.each([
  [Object.assign(new Error("exit"), { code: WINDOWS_URL_OPENER_SUCCESS_STATUS }), "opened"],
  [null, "failed"],
])(
  "starts the Windows PowerShell opener without a console window (%s: %s)",
  async (exit, answer) => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "win32" });
    const written: string[] = [];
    const directory = join(stateRoot, "browser-handoff");
    const pagesBefore = existsSync(directory) ? readdirSync(directory) : [];
    try {
      vi.mocked(execFile).mockImplementation((...args: unknown[]) => {
        const callback = args.at(-1) as (error: Error | null) => void;
        callback(exit);
        return {
          stdin: { on: vi.fn(), end: (input: string): void => void written.push(input) },
        } as never;
      });
      const opened = resolveLauncherBrowser(env, stateRoot)?.open("edge", "http://localhost:1983");
      expect(await opened?.catch(() => "failed")).toBe(answer);
      const [command, args, options] = vi.mocked(execFile).mock.calls[0] ?? [];
      expect(command).toMatch(/powershell\.exe$/u);
      expect(options).toMatchObject({ shell: false, timeout: 30_000, windowsHide: true });
      // ADR-0141: Windows writes no `file:` page, which a managed browser may refuse by policy. The
      // loopback pairing URL reaches the opener on its standard input, never in its arguments.
      expect(existsSync(directory) ? readdirSync(directory) : []).toEqual(pagesBefore);
      expect((args ?? []).join(" ")).not.toContain("keiko-app-session");
      expect(vi.mocked(resolveWindowsUrlOpener).mock.calls[0]?.[0]).toMatch(
        /^http:\/\/localhost:1983\/#keiko-app-session=/u,
      );
      expect(written).toEqual([
        `${String(vi.mocked(resolveWindowsUrlOpener).mock.calls[0]?.[0])}\n`,
      ]);
    } finally {
      if (platform !== undefined) Object.defineProperty(process, "platform", platform);
    }
  },
);

it("detaches a Linux browser after spawn without killing its window on handoff timeout", async () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "linux" });
  vi.useFakeTimers();
  const child = Object.assign(new EventEmitter(), { kill: vi.fn(), unref: vi.fn() });
  vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>);
  try {
    const pending = resolveLauncherBrowser(env, stateRoot)?.open(
      "firefox",
      "http://localhost:1983",
    );
    child.emit("spawn");
    expect(await pending).toBe("opened");
    await vi.advanceTimersByTimeAsync(6_000);
    expect(child.kill).not.toHaveBeenCalled();
    expect(child.unref).toHaveBeenCalledOnce();
  } finally {
    if (platform !== undefined) Object.defineProperty(process, "platform", platform);
  }
});

it.each([
  [
    "never answers",
    async (child: EventEmitter): Promise<void> => {
      await vi.advanceTimersByTimeAsync(5_000);
      expect(child.listenerCount("spawn")).toBe(1);
    },
    "browser-opener-timeout",
  ],
  [
    "is not installed",
    (child: EventEmitter): Promise<void> => {
      child.emit("error", Object.assign(new Error("PRIVATE"), { code: "ENOENT" }));
      return Promise.resolve();
    },
    "ENOENT",
  ],
])("reports a Linux browser that %s", async (_name, answer, failureKind) => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "linux" });
  vi.useFakeTimers();
  const child = Object.assign(new EventEmitter(), { kill: vi.fn(), unref: vi.fn() });
  vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>);
  try {
    const opened = expect(
      resolveLauncherBrowser(env, stateRoot)?.open("firefox", "http://localhost:1983"),
    ).rejects.toMatchObject({ message: "Browser launcher failed", failureKind });
    await answer(child);
    await opened;
    // Only a start that never answered is ended.
    expect(child.kill).toHaveBeenCalledTimes(failureKind === "ENOENT" ? 0 : 1);
  } finally {
    if (platform !== undefined) Object.defineProperty(process, "platform", platform);
  }
});

it("stays with the timeout when a silent Linux start cannot be ended", async () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "linux" });
  vi.useFakeTimers();
  const child = Object.assign(new EventEmitter(), {
    unref: vi.fn(),
    // Node reports a refused `kill` through the child, within the call.
    kill: (): boolean => child.emit("error", Object.assign(new Error("kill"), { code: "EPERM" })),
  });
  vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>);
  try {
    const opened = expect(
      resolveLauncherBrowser(env, stateRoot)?.open("firefox", "http://localhost:1983"),
    ).rejects.toMatchObject({ failureKind: "browser-opener-timeout" });
    await vi.advanceTimersByTimeAsync(5_000);
    await opened;
  } finally {
    if (platform !== undefined) Object.defineProperty(process, "platform", platform);
  }
});

it("names a browser that Keiko cannot open on this system", async () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "linux" });
  try {
    await expect(
      resolveLauncherBrowser(env, stateRoot)?.open("safari", "http://localhost:1983"),
    ).rejects.toMatchObject({
      message: "Browser launcher failed",
      failureKind: "browser-unsupported",
    });
    expect(spawn).not.toHaveBeenCalled();
  } finally {
    if (platform !== undefined) Object.defineProperty(process, "platform", platform);
  }
});

it("reports a Linux browser whose start the system refuses by throwing", async () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "linux" });
  vi.mocked(spawn).mockImplementation(() => {
    throw Object.assign(new Error("PRIVATE"), { code: "EPERM" });
  });
  try {
    await expect(
      resolveLauncherBrowser(env, stateRoot)?.open("firefox", "http://localhost:1983"),
    ).rejects.toMatchObject({ message: "Browser launcher failed", failureKind: "EPERM" });
  } finally {
    if (platform !== undefined) Object.defineProperty(process, "platform", platform);
  }
});

it("removes a page a launcher left in its state once that page has had its time", () => {
  const launcherState = mkdtempSync(join(tmpdir(), "keiko-launcher-state-"));
  try {
    const directory = join(launcherState, "browser-handoff");
    mkdirSync(directory, { mode: 0o700 });
    const leftover = join(directory, `handoff-${"a".repeat(32)}.html`);
    const fresh = join(directory, `handoff-${"b".repeat(32)}.html`);
    writeFileSync(leftover, "synthetic");
    writeFileSync(fresh, "synthetic");
    const past = (Date.now() - BROWSER_HANDOFF_PAGE_TTL_MS - 1_000) / 1_000;
    utimesSync(leftover, past, past);
    expect(
      resolveLauncherBrowser({ ...env, KEIKO_STATE_DIR: launcherState }, stateRoot),
    ).toBeDefined();
    expect(existsSync(leftover)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  } finally {
    rmSync(launcherState, { recursive: true, force: true });
  }
});

it("answers the macOS opener within the time a page waits for it", () => {
  // The macOS opener may be followed by one attempt with the page, each with its own bound.
  const mac = nativeBrowserCommand("default", "http://localhost:1983", "darwin")?.timeoutMs ?? 0;
  expect(mac).toBeGreaterThan(0);
  expect(2 * mac).toBeLessThan(CODING_APP_SESSION_BROWSER_OPEN_WAIT_MS);
});
