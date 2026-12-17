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
import { BROWSER_HANDOFF_PAGE_TTL_MS, resolveWindowsUrlOpener } from "@oscharko-dev/keiko-security";
import { nativeBrowserCommand, resolveLauncherBrowser } from "./launcherBrowser.js";
import { SESSION_PAIRING_LAUNCHER_SECRET_ENV } from "./launcherSessionPairingPort.js";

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
      "/usr/bin/open",
    );
    expect(nativeBrowserCommand(target, "http://localhost:1983", "freebsd")).toBeUndefined();
  }
  expect(nativeBrowserCommand("safari", "http://localhost:1983", "win32")).toBeUndefined();
});

it("bounds the OS opener and excludes provider and launcher secrets from its environment", async () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "darwin" });
  vi.stubEnv("KEIKO_TEST_PROVIDER_SECRET", "synthetic-provider-secret");
  try {
    vi.mocked(execFile).mockImplementation((...args: unknown[]) => {
      const callback = args.at(-1) as (error: Error | null) => void;
      callback(null);
      return { stdin: null } as never;
    });
    expect(
      await resolveLauncherBrowser(env, stateRoot)?.open("firefox", "http://localhost:1983"),
    ).toBe("opened");
    const [, args, options] = vi.mocked(execFile).mock.calls[0] ?? [];
    expect(options).toMatchObject({ shell: false, timeout: 5_000, maxBuffer: 1024 });
    // ADR-0141: the opener's argument list names a one-shot page in Keiko's state, never the
    // pairing URL, which any process of the same user could read there.
    const opened = (args ?? []).at(-1) ?? "";
    expect(opened.startsWith(`file://${stateRoot}/browser-handoff/handoff-`)).toBe(true);
    expect((args ?? []).join(" ")).not.toContain("#");
    expect(readFileSync(fileURLToPath(opened), "utf8")).toContain("http://localhost:1983/#");
    expect(JSON.stringify(options)).not.toContain("synthetic-provider-secret");
    expect(JSON.stringify(options)).not.toContain(env[SESSION_PAIRING_LAUNCHER_SECRET_ENV]);
    vi.mocked(execFile).mockImplementation((...args: unknown[]) => {
      const callback = args.at(-1) as (error: Error | null) => void;
      callback(new Error("PRIVATE_NATIVE_ARGUMENT"));
      return { stdin: null } as never;
    });
    await expect(
      resolveLauncherBrowser(env, stateRoot)?.open("chrome", "http://localhost:1983"),
    ).rejects.toThrow("Browser launcher failed");
  } finally {
    if (platform !== undefined) Object.defineProperty(process, "platform", platform);
    vi.unstubAllEnvs();
  }
});

// #4621: the server owns no console on Windows (it is started detached), so a PowerShell opener
// started without `windowsHide` gets a console window of its own, and a default terminal such as
// Windows Terminal shows it on every "Connect browser" click.
it("starts the Windows PowerShell opener without a console window", async () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "win32" });
  const written: string[] = [];
  const directory = join(stateRoot, "browser-handoff");
  const pagesBefore = existsSync(directory) ? readdirSync(directory) : [];
  try {
    vi.mocked(execFile).mockImplementation((...args: unknown[]) => {
      const callback = args.at(-1) as (error: Error | null) => void;
      callback(null);
      return {
        stdin: { on: vi.fn(), end: (input: string): void => void written.push(input) },
      } as never;
    });
    expect(
      await resolveLauncherBrowser(env, stateRoot)?.open("edge", "http://localhost:1983"),
    ).toBe("opened");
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
    expect(written).toEqual([`${String(vi.mocked(resolveWindowsUrlOpener).mock.calls[0]?.[0])}\n`]);
  } finally {
    if (platform !== undefined) Object.defineProperty(process, "platform", platform);
  }
});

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
