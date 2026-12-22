import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { SecurityLogEvent, SecurityLogSink } from "./log-port.js";
import {
  boundedPowerShellProgram,
  boundedPowerShellTimeoutMs,
  constrainedInputLine,
  constrainedPowerShellProgram,
  guardedPowerShellProgram,
  runBoundedPowerShellProgram,
  runWindowsProgramCommandAsync,
  WINDOWS_POWERSHELL_HOST_START_TIMEOUT_MS,
  WINDOWS_PROGRAM_FINISHED_MARKER,
  WINDOWS_PROGRAM_SLOW_MS,
  WINDOWS_PROGRAM_STARTED_MARKER,
  WindowsProgramHostStartError,
  WindowsProgramWorkTimeoutError,
  type BoundedPowerShellRun,
  type WindowsProgramRunner,
} from "./windows-powershell-program.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";

const POWERSHELL = String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`;
const STARTED = `${WINDOWS_PROGRAM_STARTED_MARKER}\n`;
const WATCHDOG_STATUS = 0xffffffff;

type RunnerResult = ReturnType<WindowsProgramRunner>;

function timedOut(): Error {
  return Object.assign(new Error("spawnSync powershell.exe ETIMEDOUT"), { code: "ETIMEDOUT" });
}

function recording(): { readonly sink: SecurityLogSink; readonly events: SecurityLogEvent[] } {
  const events: SecurityLogEvent[] = [];
  return { sink: { write: (event): void => void events.push(event) }, events };
}

function run(
  result: Partial<RunnerResult>,
  overrides: Partial<BoundedPowerShellRun> = {},
): ReturnType<typeof runBoundedPowerShellProgram> {
  return runBoundedPowerShellProgram({
    program: "local-volume",
    executable: POWERSHELL,
    source: "exit 0",
    input: "",
    workTimeoutMs: 3_000,
    maxOutputBytes: 64,
    runner: () => ({ status: 0, stdout: "", stderr: "", ...result }),
    ...overrides,
  });
}

/** A clock on which the run lasts `elapsedMs`: read once before the runner and once after. */
function lasting(elapsedMs: number): () => number {
  let reads = 0;
  return (): number => {
    reads += 1;
    return reads === 1 ? 0 : elapsedMs;
  };
}

describe("runWindowsProgramCommandAsync", () => {
  const options = {
    encoding: "utf8",
    env: { SystemRoot: process.env.SystemRoot },
    input: "",
    maxBuffer: 1024,
    shell: false,
    timeout: 10_000,
    windowsHide: true,
  } as const;

  it("passes bounded stdin to the child and returns its nonzero exit status", async () => {
    const result = await runWindowsProgramCommandAsync(
      process.execPath,
      ["-e", "process.stdout.write(require('node:fs').readFileSync(0)); process.exitCode = 4;"],
      { ...options, input: "fixture" },
      new AbortController().signal,
    );
    expect(result).toMatchObject({ status: 4, stdout: "fixture", stderr: "" });
    expect(result.error).toBeUndefined();
  });

  it("kills a running command when the caller's budget is cancelled", async () => {
    const root = await mkdtemp(join(tmpdir(), "keiko-custody-command-"));
    const ready = join(root, "ready");
    const controller = new AbortController();
    const result = runWindowsProgramCommandAsync(
      process.execPath,
      [
        "-e",
        "require('node:fs').writeFileSync(process.argv[1], 'ready'); setInterval(() => {}, 1e5);",
        "--",
        ready,
      ],
      options,
      controller.signal,
    );
    try {
      await vi.waitFor(() => {
        expect(existsSync(ready)).toBe(true);
      });
      controller.abort();
      await expect(result).resolves.toMatchObject({ status: null, stdout: "", stderr: "" });
    } finally {
      controller.abort();
      await result;
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("boundedPowerShellProgram", () => {
  it("announces the first statement, then arms the watchdog, then runs the program", () => {
    const program = boundedPowerShellProgram("PROGRAM-BODY", 10_000);
    const lines = program.split("\n");
    expect(lines[0]).toBe(
      `[Console]::Out.Write('${WINDOWS_PROGRAM_STARTED_MARKER}' + [char]10); [Console]::Out.Flush()`,
    );
    expect(lines[1]).toBe("$keikoWatchdog = [Threading.CancellationTokenSource]::new(10000)");
    expect(lines[2]).toContain("[Diagnostics.Process]::GetCurrentProcess(), 'Kill'");
    expect(lines[3]).toBe("PROGRAM-BODY");
    // No scriptblock delegate: a timer thread has no runspace to run PowerShell code in.
    expect(lines[2]).not.toContain("{");
  });

  it("runs a host preparation before the start marker, outside the work limit", () => {
    const lines = boundedPowerShellProgram("PROGRAM-BODY", 3_000, "PREPARE-HOST").split("\n");
    expect(lines[0]).toBe("PREPARE-HOST");
    expect(lines[1]).toContain(WINDOWS_PROGRAM_STARTED_MARKER);
    expect(lines[2]).toBe("$keikoWatchdog = [Threading.CancellationTokenSource]::new(3000)");
    expect(lines[4]).toBe("PROGRAM-BODY");
    // Without one, the program is unchanged: the marker stays its first statement.
    expect(boundedPowerShellProgram("PROGRAM-BODY", 3_000).startsWith("[Console]::Out.Write")).toBe(
      true,
    );
  });

  it.each([0, -1, 1.5, Number.NaN, 600_001])("refuses the work limit %s", (limit) => {
    expect(() => boundedPowerShellProgram("exit 0", limit)).toThrow(TypeError);
  });
});

describe("runBoundedPowerShellProgram", () => {
  it("runs under the host start allowance plus the work limit, with the trusted environment", () => {
    let seen: Parameters<WindowsProgramRunner> | undefined;
    const result = run(
      {},
      {
        runner: (...call) => {
          seen = call;
          return { status: 0, stdout: `${STARTED}ANSWER`, stderr: "" };
        },
        input: "aW5wdXQ=\n",
        workTimeoutMs: 10_000,
        maxOutputBytes: 256,
      },
    );
    expect(result).toEqual({
      started: true,
      languageMode: "full",
      error: undefined,
      status: 0,
      stdout: "ANSWER",
      stderr: "",
    });
    const [command, args, options] = seen ?? [];
    expect(command).toBe(POWERSHELL);
    expect(args?.slice(0, 4)).toEqual([
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
    ]);
    expect(Buffer.from(args?.[4] ?? "", "base64").toString("utf16le")).toBe(
      guardedPowerShellProgram("exit 0", 10_000),
    );
    expect(options).toEqual({
      encoding: "utf8",
      env: {
        SystemRoot: String.raw`C:\Windows`,
        WINDIR: String.raw`C:\Windows`,
        SystemDrive: "C:",
      },
      input: "aW5wdXQ=\n",
      maxBuffer: 256 + STARTED.length,
      shell: false,
      timeout: WINDOWS_POWERSHELL_HOST_START_TIMEOUT_MS + 10_000,
      windowsHide: true,
    });
    expect(boundedPowerShellTimeoutMs(10_000)).toBe(70_000);
  });

  it("reports a host that never reached the program as a host start failure", () => {
    expect(() => run({ status: null, error: timedOut() })).toThrow(WindowsProgramHostStartError);
  });

  it.each([
    ["the watchdog ended the program", { status: WATCHDOG_STATUS, stdout: STARTED }],
    [
      "the outer limit ended a started program",
      { status: null, stdout: STARTED, error: timedOut() },
    ],
  ])("reports a work timeout when %s", (_label, result) => {
    expect(() => run(result)).toThrow(WindowsProgramWorkTimeoutError);
  });

  it.each([
    ["an answer without the start marker", { stdout: "ANSWER" }],
    ["a blocked host that exits at once", { status: 1, stderr: "blocked" }],
    ["a spawn failure", { status: null, error: new Error("spawn EACCES") }],
  ])("returns %s as a run that never started, for the caller to refuse", (_label, result) => {
    expect(run(result)).toMatchObject({ started: false, stdout: "" });
  });

  it("stays silent for a quick program", () => {
    const { sink, events } = recording();
    run({ stdout: `${STARTED}ANSWER` }, { securityLogSink: sink });
    expect(events).toEqual([]);
  });

  it("records a slow program with its duration and nothing of its input or output", () => {
    const { sink, events } = recording();
    run(
      {},
      {
        program: "owner-private",
        input: "c2VjcmV0LXBhdGg=\n",
        runner: () => ({ status: 0, stdout: `${STARTED}private-answer`, stderr: "" }),
        now: lasting(WINDOWS_PROGRAM_SLOW_MS + 500),
        securityLogSink: sink,
      },
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      category: "diagnostic",
      level: "info",
      op: "security.windows-program.run",
      extra: { program: "owner-private", outcome: "completed", languageMode: "full" },
    });
    expect(events[0]?.durationMs).toBe(WINDOWS_PROGRAM_SLOW_MS + 500);
    expect(JSON.stringify(events)).not.toContain("private-answer");
    expect(JSON.stringify(events)).not.toContain("c2VjcmV0");
    const persisted = expectActivityLogProof(
      "security.windows-program.run.outcome",
      formatActivityLogProofLine(events[0] ?? {}),
    );
    expect(persisted).toMatchObject({ program: "owner-private", outcome: "completed" });
  });

  it.each([
    ["host-start-timeout", { status: null, error: timedOut() }],
    ["work-timeout", { status: WATCHDOG_STATUS, stdout: STARTED }],
  ] as const)("records %s as a timeout warning before it throws", (outcome, result) => {
    const { sink, events } = recording();
    expect(() => run(result, { securityLogSink: sink })).toThrow();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      level: "warn",
      errorKind: "timeout",
      op: "security.windows-program.run",
      extra: { program: "local-volume", outcome },
    });
  });
});

describe("a host in Constrained Language Mode", () => {
  const CONSTRAINED = {
    preparation: "Import-Module Example",
    source: "'ANSWER'",
    input: constrainedInputLine("Mü"),
    maxOutputBytes: 100,
  };
  const REFUSED: RunnerResult = { status: 0, stdout: "KEIKO_CONSTRAINED_LANGUAGE\r\n", stderr: "" };
  const answer = (body: string): RunnerResult => ({
    status: 0,
    stdout: `${WINDOWS_PROGRAM_STARTED_MARKER}\r\n${body}`,
    // The host itself writes progress records here.
    stderr: "#< CLIXML",
  });
  const FINISHED = `${WINDOWS_PROGRAM_FINISHED_MARKER}\r\n`;

  function host(...answers: readonly RunnerResult[]): {
    readonly runner: WindowsProgramRunner;
    readonly calls: { readonly program: string; readonly input: string }[];
  } {
    const calls: { program: string; input: string }[] = [];
    const runner: WindowsProgramRunner = (_command, args, options) => {
      calls.push({
        program: Buffer.from(args.at(-1) ?? "", "base64").toString("utf16le"),
        input: options.input,
      });
      return answers[Math.min(calls.length, answers.length) - 1] ?? REFUSED;
    };
    return { runner, calls };
  }

  it("asks the host for its language before any .NET call, and says so when it is refused", () => {
    const [guard = "", ...rest] = guardedPowerShellProgram("exit 0", 3_000, "PREPARE").split("\n");
    expect(guard).not.toContain("::");
    expect(guard).toContain("'KEIKO_CONSTRAINED_LANGUAGE'; exit 0");
    expect(rest.join("\n")).toBe(boundedPowerShellProgram("exit 0", 3_000, "PREPARE"));
  });

  it("runs the constrained program instead, and at once the next time", () => {
    const { runner, calls } = host(REFUSED, answer(`ANSWER\r\n${FINISHED}`));
    const first = run({}, { runner, constrained: CONSTRAINED, input: "full-input\n" });
    expect(first).toMatchObject({ started: true, languageMode: "constrained", stdout: "ANSWER\n" });
    run({}, { runner, constrained: CONSTRAINED });
    expect(calls.map(({ input }) => input)).toEqual(["full-input\n", "77,252\n", "77,252\n"]);
    expect(calls[1]?.program).toBe(constrainedPowerShellProgram(CONSTRAINED));
  });

  it("uses no method of a refused type in the framing", () => {
    const program = constrainedPowerShellProgram(CONSTRAINED);
    expect(program).not.toMatch(/::|New-Object|Add-Type/u);
    expect(program.indexOf(CONSTRAINED.preparation)).toBeLessThan(
      program.indexOf(WINDOWS_PROGRAM_STARTED_MARKER),
    );
    expect(program.endsWith(`'${WINDOWS_PROGRAM_FINISHED_MARKER}'`)).toBe(true);
  });

  it.each([
    ["ends before its end marker", answer("ANSWER\r\n")],
    ["never starts", { status: 1, stdout: "", stderr: "blocked" }],
  ])("learns nothing from a constrained program that %s", (_label, result) => {
    const { runner } = host(REFUSED, result);
    expect(run({}, { runner, constrained: CONSTRAINED })).toMatchObject({
      started: false,
      stdout: "",
    });
  });

  it("learns nothing when a program has no constrained alternative", () => {
    const { runner, calls } = host(REFUSED);
    expect(run({}, { runner })).toMatchObject({ started: false, languageMode: "full" });
    expect(calls).toHaveLength(1);
  });

  it.each([
    ["exits with an error", { ...REFUSED, status: 1 }],
    ["prints more than the marker", { ...REFUSED, stdout: `${String(REFUSED.stdout)}more` }],
  ])("does not take a host that %s for a constrained one", (_label, result) => {
    const { runner, calls } = host(result);
    expect(run({}, { runner, constrained: CONSTRAINED })).toMatchObject({ started: false });
    expect(calls).toHaveLength(1);
  });

  it.each([
    [answer(""), WindowsProgramWorkTimeoutError],
    [{ status: null, stdout: "", stderr: "" }, WindowsProgramHostStartError],
  ])("tells a stalled constrained program from a host that never came up", (result, expected) => {
    const { sink, events } = recording();
    const { runner } = host(REFUSED, { ...result, status: null, error: timedOut() });
    expect(() => run({}, { runner, constrained: CONSTRAINED, securityLogSink: sink })).toThrow(
      expected,
    );
    expect(events[0]?.extra).toMatchObject({ languageMode: "constrained" });
  });

  it("writes text as code units a console code page cannot change", () => {
    expect(constrainedInputLine("日本 [1]")).toBe("26085,26412,32,91,49,93\n");
  });
});
