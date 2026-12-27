import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SecurityLogEvent } from "./log-port.js";
import {
  forgetWindowsPowerShellForTest,
  windowsPowerShellHost,
} from "./windows-powershell-host.js";
import {
  runBoundedPowerShellProgram,
  watchSilentWindowsPowerShell,
} from "./windows-powershell-program.js";

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: vi.fn(),
  spawnSync: vi.fn(),
}));

const EXECUTABLE = String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`;
const events: SecurityLogEvent[] = [];
const securityLogSink = { write: (event: SecurityLogEvent): void => void events.push(event) };
const failure = (code: string): Error => Object.assign(new Error(code), { code });
const watch = (): void => {
  watchSilentWindowsPowerShell(EXECUTABLE, "local-volume", securityLogSink);
};

class Watched extends EventEmitter {
  public readonly stdout = new PassThrough();
  public readonly unref = vi.fn();
  public readonly kill = vi.fn();
}

function nextProgram(): Watched {
  const child = new Watched();
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ChildProcess);
  return child;
}

describe("a Windows PowerShell that is silent at the limit of a check", () => {
  beforeEach(() => {
    forgetWindowsPowerShellForTest();
    events.length = 0;
    vi.mocked(spawn).mockReset();
    vi.mocked(spawnSync).mockReset();
  });

  it("is watched after a synchronous check, left running and asked again after its late answer", async () => {
    const watched = nextProgram();
    const silent = { pid: 1, output: [], stdout: "", stderr: "", status: null, signal: null };
    vi.mocked(spawnSync).mockReturnValueOnce({ ...silent, error: failure("ETIMEDOUT") });
    const check = (): unknown =>
      runBoundedPowerShellProgram({
        program: "local-volume",
        executable: EXECUTABLE,
        source: "'ANSWER'",
        input: "",
        workTimeoutMs: 1_000,
        maxOutputBytes: 64,
        runner: spawnSync,
        securityLogSink,
      }).stdout;
    expect(check).toThrow(expect.objectContaining({ code: "host-start-timeout" }));
    expect(check).toThrow(expect.objectContaining({ code: "not-answered-yet" }));
    expect(spawnSync).toHaveBeenCalledOnce();
    expect(spawn).toHaveBeenCalledOnce();
    expect(watched.unref).toHaveBeenCalledOnce();
    watched.stdout.write("KEIKO_PROGRAM_");
    watched.stdout.write("STARTED\r\n");
    await vi.waitFor(() => {
      expect(windowsPowerShellHost(EXECUTABLE).answered).toBe(true);
    });
    expect(watched.kill).not.toHaveBeenCalled();
    expect(events.map(({ extra }) => extra?.outcome)).toEqual([
      "host-start-timeout",
      "unavailable",
      "answered-late",
    ]);
    vi.mocked(spawnSync).mockReturnValueOnce({
      ...silent,
      status: 0,
      stdout: "KEIKO_PROGRAM_STARTED\nANSWER",
    });
    expect(check()).toBe("ANSWER");
  });

  it.each([
    ["is refused at creation", "UNKNOWN", "throw"],
    ["is reported missing later", "ENOENT", "event"],
    ["is ended by a signal", "host-ended", "signal"],
  ] as const)(
    "keeps nothing when the watched program %s, and says why",
    (_how, failureKind, kind) => {
      if (kind === "throw") {
        vi.mocked(spawn).mockImplementationOnce(() => {
          throw failure(failureKind);
        });
        watch();
      } else {
        const child = nextProgram();
        watch();
        if (kind === "event") child.emit("error", failure(failureKind));
        child.emit("close", null);
      }
      expect(windowsPowerShellHost(EXECUTABLE).refusal).toBeUndefined();
      expect(events).toHaveLength(1);
      expect(events[0]?.extra).toMatchObject({
        outcome: "unavailable",
        failureKind,
      });
      expect(events[0]?.extra).not.toHaveProperty("exitCode");
    },
  );

  it("is refused once it has ended without a marker, with its exit code in the log", () => {
    const child = nextProgram();
    watch();
    child.emit("close", 0xc0000022);
    expect(windowsPowerShellHost(EXECUTABLE).refusal).toBe("refused-earlier");
    expect(events[0]?.extra).toMatchObject({ failureKind: "host-ended", exitCode: 0xc0000022 });
  });

  it("reads no more than a bounded text of another program", async () => {
    const child = nextProgram();
    watch();
    child.stdout.write("x".repeat(5_000));
    await vi.waitFor(() => {
      expect(windowsPowerShellHost(EXECUTABLE).refusal).toBe("refused-earlier");
    });
    expect(child.stdout.destroyed).toBe(true);
  });
});
