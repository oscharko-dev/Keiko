import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { SecurityLogEvent, SecurityLogSink } from "./log-port.js";
import {
  encodePowerShellProgram,
  boundedPowerShellProgram,
  boundedPowerShellTimeoutMs,
  constrainedInputLine,
  constrainedPowerShellProgram,
  boundedConstrainedPowerShellProgram,
  guardedPowerShellProgram,
  NO_POWERSHELL_MODULE_SEARCH,
  runBoundedPowerShellProgram,
  runBoundedPowerShellProgramAsync,
  windowsModuleImport,
  runWindowsProgramCommandAsync,
  WINDOWS_POWERSHELL_HOST_START_TIMEOUT_MS,
  WINDOWS_PROGRAM_FINISHED_MARKER,
  WINDOWS_PROGRAM_SLOW_MS,
  WINDOWS_PROGRAM_STARTED_MARKER,
  windowsProgramDidNotRun,
  windowsHostNeverAnswered,
  WindowsProgramHostStartError,
  WindowsProgramNotRunError,
  WindowsProgramWorkTimeoutError,
  type BoundedPowerShellRun,
  type WindowsProgramRunner,
} from "./windows-powershell-program.js";
import {
  WindowsSystemBinaryMissingError,
  WindowsSystemDirectoryError,
} from "./windows-system-directory.js";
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

  it("answers for a program Windows refuses to start as spawnSync does, instead of throwing", async () => {
    // An argument with a null byte makes `execFile` throw at once, as application control does.
    const { signal } = new AbortController();
    const result = await runWindowsProgramCommandAsync(process.execPath, ["\0"], options, signal);
    expect(result).toMatchObject({ status: null, stdout: null });
    expect(result.error).toBeInstanceOf(Error);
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

// Application control can start a program of its own in place of PowerShell. That one may start another,
// which keeps the output open after ours was ended.
describe.skipIf(process.platform === "win32")("a program whose child keeps the output open", () => {
  const { signal } = new AbortController();
  const options = {
    encoding: "utf8",
    env: {},
    input: "",
    maxBuffer: 1024,
    shell: false,
    windowsHide: true,
  } as const;
  const program = (then: string): readonly string[] => [
    "-e",
    `const child = require("node:child_process").spawn("/bin/sleep", ["30"], { stdio: "inherit" });
     process.stdout.write(child.pid + "\\n"); child.unref(); ${then}`,
  ];
  const stopChild = (result: { readonly stdout: string | Buffer | null }): void => {
    const pid = Number(String(result.stdout).trim());
    expect(pid).toBeGreaterThan(1);
    process.kill(pid, "SIGKILL");
  };

  it.each([
    ["stays open itself", "setInterval(() => undefined, 1e5);"],
    ["ends by itself", ""],
  ])(
    "does not outlast the limit when the program %s",
    async (_how, then) => {
      const run = { ...options, timeout: 2_000 };
      const result = await runWindowsProgramCommandAsync(
        process.execPath,
        program(then),
        run,
        signal,
      );
      stopChild(result);
      expect(result.error).toMatchObject({ code: "ETIMEDOUT" });
    },
    20_000,
  );

  it("keeps an answer that arrived while this process was too busy to read it", async () => {
    const root = await mkdtemp(join(tmpdir(), "keiko-late-output-"));
    const written = join(root, "written");
    const program = `process.stdout.write("ANSWER", () => require("node:fs").writeFileSync(process.argv[1], ""))`;
    const sleep = (ms: number): void => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    };
    try {
      const running = runWindowsProgramCommandAsync(
        process.execPath,
        ["-e", program, written],
        { ...options, timeout: 100 },
        signal,
      );
      // Busy until the answer lies in the pipe and the limit has passed, so both are found at once.
      for (let turn = 0; turn < 1_000 && !existsSync(written); turn += 1) sleep(10);
      sleep(150);
      await expect(running).resolves.toMatchObject({ stdout: "ANSWER" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("ends at once when the caller cancels", async () => {
    const root = await mkdtemp(join(tmpdir(), "keiko-open-output-"));
    const ready = join(root, "ready");
    const controller = new AbortController();
    const wait = `require("node:fs").writeFileSync(${JSON.stringify(ready)}, ""); setInterval(() => undefined, 1e5);`;
    const running = runWindowsProgramCommandAsync(
      process.execPath,
      program(wait),
      { ...options, timeout: 600_000 },
      controller.signal,
    );
    await vi.waitFor(
      () => {
        expect(existsSync(ready)).toBe(true);
      },
      { timeout: 10_000 },
    );
    controller.abort();
    stopChild(await running);
    await rm(root, { recursive: true, force: true });
  }, 20_000);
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

describe("encodePowerShellProgram", () => {
  // Found on Windows: `function R` never ran, because PowerShell took R as Invoke-History.
  it.each([
    "function R($c) { $c }",
    "FUNCTION\tGc { 1 }",
    "'x'; filter sort { $_ }",
    "function Global:gc { 1 }",
  ])("refuses a function that PowerShell would resolve to an alias: %s", (source) => {
    expect(() => encodePowerShellProgram(source)).toThrow("built-in alias");
  });

  it("accepts other function names and the aliases themselves", () => {
    const source = "function decode($r) { $r | sort }; function New-R { gc x }";
    expect(Buffer.from(encodePowerShellProgram(source), "base64").toString("utf16le")).toBe(source);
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
      durationMs: expect.any(Number) as number,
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

  const failureOf = (code: string): Error =>
    Object.assign(new Error(`spawnSync ${code}`), { code });
  const refusedStart = failureOf("UNKNOWN");
  it.each<[label: string, result: Partial<RunnerResult>, code: string]>([
    ["an answer without the start marker", { stdout: "ANSWER" }, "host-ended"],
    ["a blocked host that exits at once", { status: 1, stderr: "blocked" }, "host-ended"],
    ["a start Windows refuses", { status: null, error: refusedStart }, "UNKNOWN"],
  ])("throws and records once that %s ran nothing", (_label, result, code) => {
    const { sink, events } = recording();
    let thrown: unknown;
    try {
      run(result, { securityLogSink: sink });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(WindowsProgramNotRunError);
    expect(thrown).toMatchObject({ code });
    expect(windowsProgramDidNotRun(thrown)).toBe(true);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      level: "warn",
      errorKind: "unavailable",
      extra: { program: "local-volume", outcome: "unavailable", failureKind: code },
    });
    expect(events[0]?.extra?.exitCode).toBe(
      result.status === null ? undefined : (result.status ?? 0),
    );
  });

  // An optional caller goes on without the work that needed the answer only when no host identified itself.
  describe("whether any host answered with our marker", () => {
    const failure = (code: string, syscall = "spawnSync powershell.exe"): Error =>
      Object.assign(new Error(code), { code, syscall });
    const thrownBy = (action: () => unknown): unknown => {
      try {
        action();
      } catch (error) {
        return error;
      }
      throw new Error("expected refusal");
    };

    it.each([
      ["Windows refuses to create it", { status: null, error: failure("UNKNOWN") }, true],
      ["the file is missing", { status: null, error: failure("ENOENT") }, true],
      ["it ends silently", { status: 1 }, true],
      ["it ends silently and reports success", { status: 0 }, true],
      ["another program writes instead", { status: 0, stdout: "blocked by policy" }, true],
      ["another program writes too much", { status: null, error: failure("ENOBUFS") }, true],
      ["it stays silent until the limit", { status: null, error: timedOut() }, true],
      ["the host has no free resources", { status: null, error: failure("ENOMEM") }, false],
      ["it only refuses the language", { stdout: "KEIKO_CONSTRAINED_LANGUAGE" }, false],
    ])("judges a run when %s", (_label, result, expected) => {
      const thrown = thrownBy(() => run(result));
      expect(windowsProgramDidNotRun(thrown)).toBe(true);
      expect(windowsHostNeverAnswered(thrown)).toBe(expected);
      expect(windowsHostNeverAnswered(new Error("refused", { cause: thrown }))).toBe(expected);
    });

    it("never says so of a program that broke off after its marker", () => {
      const thrown = thrownBy(() => run({ status: null, stdout: STARTED, error: timedOut() }));
      expect(thrown).toBeInstanceOf(WindowsProgramWorkTimeoutError);
      expect(windowsHostNeverAnswered(thrown)).toBe(false);
    });

    it("reads a creation that throws like one that is returned", () => {
      const thrown = thrownBy(() =>
        run(
          {},
          {
            runner: () => {
              throw failure("UNKNOWN", "spawn");
            },
          },
        ),
      );
      expect(thrown).toMatchObject({ code: "UNKNOWN" });
      expect(windowsHostNeverAnswered(thrown)).toBe(true);
    });

    it.each([
      ["could not be started", failure("EPERM")],
      ["stayed silent", timedOut()],
    ])("counts the first host when only the second program %s", (_label, error) => {
      let calls = 0;
      const thrown = thrownBy(() =>
        run(
          {},
          {
            constrained: () => ({
              preparation: "",
              source: "'ANSWER'",
              input: "",
              maxOutputBytes: 64,
            }),
            runner: () => {
              calls += 1;
              return calls === 1
                ? { status: 0, stdout: "KEIKO_CONSTRAINED_LANGUAGE", stderr: "" }
                : { status: null, stdout: "", stderr: "", error };
            },
          },
        ),
      );
      expect(calls).toBe(2);
      expect(windowsHostNeverAnswered(thrown)).toBe(false);
    });
  });

  // Application control can put a message program in PowerShell's place: each start shows a window, and
  // each wait lasts until the limit.
  describe("what a process remembers about a host", () => {
    type Result = ReturnType<WindowsProgramRunner>;
    const silent: Result = { status: 0, stdout: "", stderr: "" };
    const answered: Result = { status: 0, stdout: `${STARTED}ANSWER`, stderr: "" };
    const inTurn = (
      ...results: readonly Result[]
    ): ReturnType<typeof vi.fn<WindowsProgramRunner>> => {
      const pending = [...results];
      return vi.fn<WindowsProgramRunner>(() => pending.shift() ?? answered);
    };
    const outcome = (runner: WindowsProgramRunner, securityLogSink?: SecurityLogSink): unknown => {
      try {
        return run({}, { runner, securityLogSink }).stdout;
      } catch (error) {
        return error;
      }
    };

    it.each<[string, Result]>([
      ["ends silently", silent],
      ["writes something else", { status: 0, stdout: "Access denied by policy", stderr: "" }],
      [
        "writes more than any answer",
        { status: null, stdout: "x", stderr: "", error: failureOf("ENOBUFS") },
      ],
    ])("asks a host that %s only once", (_how, result) => {
      const runner = inTurn(result);
      const { sink, events } = recording();
      expect(windowsHostNeverAnswered(outcome(runner))).toBe(true);
      const again = outcome(runner, sink);
      expect(runner).toHaveBeenCalledOnce();
      expect(again).toMatchObject({ code: "refused-earlier" });
      expect(windowsHostNeverAnswered(again)).toBe(true);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        errorKind: "unavailable",
        extra: { program: "local-volume", outcome: "unavailable", failureKind: "refused-earlier" },
      });
    });

    it.each<[string, readonly Result[]]>([
      ["has answered before", [answered, silent]],
      [
        "broke off after its marker",
        [{ status: WATCHDOG_STATUS, stdout: STARTED, stderr: "" }, silent],
      ],
      [
        "had no free resources",
        [{ status: null, stdout: null, stderr: null, error: failureOf("EMFILE") }],
      ],
      // One failed creation, a broken pipe or a slow start says nothing about the next program.
      [
        "Windows did not create once",
        [{ status: null, stdout: null, stderr: null, error: refusedStart }],
      ],
      ["lost its pipe", [{ status: null, stdout: "", stderr: "", error: failureOf("EPIPE") }]],
      ["was slow once", [{ status: null, stdout: "", stderr: "", error: timedOut() }]],
    ])("asks a host again that %s", (_how, results) => {
      const runner = inTurn(...results);
      for (const _ of results) outcome(runner);
      expect(outcome(runner)).toBe("ANSWER");
    });

    it.each<[string, Result]>([
      [
        "hangs",
        { status: null, stdout: "KEIKO_CONSTRAINED_LANGUAGE", stderr: "", error: timedOut() },
      ],
      ["fails", { status: 1, stdout: "KEIKO_CONSTRAINED_LANGUAGE\r\n", stderr: "" }],
    ])("counts a host that names its language and then %s as one that answered", (_how, result) => {
      const runner = inTurn(result);
      expect(windowsHostNeverAnswered(outcome(runner))).toBe(false);
      expect(outcome(runner)).toBe("ANSWER");
    });
  });

  it("returns a program that ran and refused, for the caller to judge", () => {
    expect(run({ status: 1, stdout: STARTED })).toMatchObject({ started: true, status: 1 });
  });

  it("tells a question that was never asked from one that failed, through every cause", () => {
    const wrapped = (cause: unknown): Error => new Error("refused", { cause });
    for (const never of [
      new WindowsProgramHostStartError(),
      new WindowsSystemBinaryMissingError(),
      new WindowsSystemDirectoryError("unavailable"),
      wrapped(wrapped(new WindowsProgramNotRunError("host-ended"))),
    ]) {
      expect(windowsProgramDidNotRun(never)).toBe(true);
    }
    const loop = new Error("loop");
    loop.cause = loop;
    for (const other of [
      new WindowsProgramWorkTimeoutError(),
      wrapped(new Error("x")),
      loop,
      "text",
    ]) {
      expect(windowsProgramDidNotRun(other)).toBe(false);
    }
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
    const [search, guard = "", ...rest] = guardedPowerShellProgram(
      "exit 0",
      3_000,
      "PREPARE",
    ).split("\n");
    expect(search).toBe(NO_POWERSHELL_MODULE_SEARCH);
    expect(guard).not.toContain("::");
    expect(guard).toContain("'KEIKO_CONSTRAINED_LANGUAGE'; exit 0");
    expect(rest.join("\n")).toBe(boundedPowerShellProgram("exit 0", 3_000, "PREPARE"));
  });

  it("runs the constrained program instead, and at once the next time", () => {
    const { runner, calls } = host(REFUSED, answer(`ANSWER\r\n${FINISHED}`));
    const first = run({}, { runner, constrained: () => CONSTRAINED, input: "full-input\n" });
    expect(first).toMatchObject({ started: true, languageMode: "constrained", stdout: "ANSWER\n" });
    run({}, { runner, constrained: () => CONSTRAINED });
    expect(calls.map(({ input }) => input)).toEqual(["full-input\n", "77,252\n", "77,252\n"]);
    expect(calls[1]?.program).toBe(constrainedPowerShellProgram(CONSTRAINED));
  });

  it("builds the constrained program only for a host that needs it, right before it is asked", () => {
    const build = vi.fn(() => CONSTRAINED);
    run({ stdout: `${STARTED}ANSWER` }, { constrained: build });
    expect(build).not.toHaveBeenCalled();
    const { runner, calls } = host(REFUSED, answer(FINISHED));
    run({}, { runner, constrained: () => (expect(calls).toHaveLength(1), build()) });
    expect(build).toHaveBeenCalledOnce();
  });

  it("allows for both markers and their Windows line ends beside the program's own output", () => {
    const bounds: number[] = [];
    const { runner } = host(REFUSED, answer(FINISHED));
    run(
      {},
      {
        runner: (command, args, options) => {
          bounds.push(options.maxBuffer);
          return runner(command, args, options);
        },
        constrained: () => CONSTRAINED,
      },
    );
    const markers = `${WINDOWS_PROGRAM_STARTED_MARKER}\r\n${FINISHED}`;
    expect(bounds[1]).toBe(CONSTRAINED.maxOutputBytes + markers.length);
  });

  it("never searches for a module: every program turns the search off first", () => {
    for (const program of [
      guardedPowerShellProgram("exit 0", 3_000),
      constrainedPowerShellProgram(CONSTRAINED),
      boundedConstrainedPowerShellProgram("exit 0", 3_000, "PREPARE"),
    ]) {
      expect(program.split("\n")[0]).toBe("$PSModuleAutoLoadingPreference = 'None'");
    }
    // Only a full path below PowerShell's own folder: a bare name also looks in the person's folders.
    expect(windowsModuleImport("Microsoft.PowerShell.Security")).toBe(
      String.raw`Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1" -ErrorAction Stop`,
    );
  });

  it("stops at the first error and keeps the host's progress out of the way", () => {
    const lines = constrainedPowerShellProgram(CONSTRAINED).split("\n");
    expect(lines.slice(1, 3)).toEqual([
      "$ProgressPreference = 'SilentlyContinue'",
      "$ErrorActionPreference = 'Stop'",
    ]);
  });

  it("uses no method of a refused type in the framing", () => {
    const program = constrainedPowerShellProgram(CONSTRAINED);
    expect(program).not.toMatch(/::|New-Object|Add-Type/u);
    expect(program.indexOf(CONSTRAINED.preparation)).toBeLessThan(
      program.indexOf(WINDOWS_PROGRAM_STARTED_MARKER),
    );
    expect(program.endsWith(`'${WINDOWS_PROGRAM_FINISHED_MARKER}'`)).toBe(true);
  });

  it("learns nothing from a constrained program that ends before its end marker", () => {
    const { runner } = host(REFUSED, answer("ANSWER\r\n"));
    expect(run({}, { runner, constrained: () => CONSTRAINED })).toMatchObject({
      started: false,
      stdout: "",
    });
  });

  it("says that a constrained program did not run", () => {
    const { runner } = host(REFUSED, { status: 1, stdout: "", stderr: "blocked" });
    expect(() => run({}, { runner, constrained: () => CONSTRAINED })).toThrow(
      WindowsProgramNotRunError,
    );
  });

  it("says that a program without a constrained alternative did not run, and why", () => {
    const { sink, events } = recording();
    const { runner, calls } = host(REFUSED);
    expect(() => run({}, { runner, securityLogSink: sink })).toThrow(
      expect.objectContaining({ code: "constrained-language" }),
    );
    expect(calls).toHaveLength(1);
    expect(events.map(({ extra }) => extra)).toMatchObject([
      { languageMode: "constrained", failureKind: "constrained-language" },
    ]);
  });

  it.each([
    ["exits with an error", { ...REFUSED, status: 1 }],
    ["prints more than the marker", { ...REFUSED, stdout: `${String(REFUSED.stdout)}more` }],
  ])("does not take a host that %s for a constrained one", (_label, result) => {
    const { runner, calls } = host(result);
    expect(() => run({}, { runner, constrained: () => CONSTRAINED })).toThrow(
      expect.objectContaining({ code: "host-ended" }),
    );
    expect(calls).toHaveLength(1);
  });

  it.each([
    [answer(""), WindowsProgramWorkTimeoutError],
    [{ status: null, stdout: "", stderr: "" }, WindowsProgramHostStartError],
  ])("tells a stalled constrained program from a host that never came up", (result, expected) => {
    const { sink, events } = recording();
    const { runner } = host(REFUSED, { ...result, status: null, error: timedOut() });
    expect(() =>
      run({}, { runner, constrained: () => CONSTRAINED, securityLogSink: sink }),
    ).toThrow(expected);
    expect(events[0]?.extra).toMatchObject({ languageMode: "constrained" });
  });

  it("writes text as code units a console code page cannot change", () => {
    expect(constrainedInputLine("日本 [1]")).toBe("26085,26412,32,91,49,93\n");
  });
});

// A program on disk stands in for PowerShell: the asynchronous path starts a real process.
describe.skipIf(process.platform === "win32")("a constrained host asked asynchronously", () => {
  const CONSTRAINED = {
    preparation: "Import-Module Example",
    source: "'ANSWER'",
    input: "77\n",
    maxOutputBytes: 100,
  };

  // Each start adds one line to `calls`; the answer to a constrained program is its input.
  const HOST = `#!${process.execPath}
const fs = require("node:fs");
const program = Buffer.from(process.argv.at(-1), "base64").toString("utf16le");
const input = fs.readFileSync(0, "utf8").trim();
const guarded = program.includes("KEIKO_CONSTRAINED_LANGUAGE");
fs.appendFileSync(__dirname + "/calls", (guarded ? "guarded " : "constrained ") + input + "\\n");
console.log(guarded ? "KEIKO_CONSTRAINED_LANGUAGE" : "${WINDOWS_PROGRAM_STARTED_MARKER}\\n" + input + "\\n${WINDOWS_PROGRAM_FINISHED_MARKER}");
`;

  async function withHost(
    use: (
      ask: (
        constrained: () => typeof CONSTRAINED,
        signal: AbortSignal,
      ) => ReturnType<typeof runBoundedPowerShellProgramAsync>,
    ) => Promise<void>,
  ): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), "keiko-constrained-host-"));
    try {
      const executable = join(root, "powershell.cjs");
      await writeFile(executable, HOST, { mode: 0o700 });
      await use((constrained, signal) =>
        runBoundedPowerShellProgramAsync(
          {
            program: "local-volume",
            executable,
            source: "exit 0",
            input: "full",
            workTimeoutMs: 3_000,
            maxOutputBytes: 64,
            constrained,
          },
          signal,
        ),
      );
      return await readFile(join(root, "calls"), "utf8");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  it("asks the constrained program next, and at once from then on; a cancelled one ends there", async () => {
    const calls = await withHost(async (ask) => {
      const controller = new AbortController();
      const cancelled = ask(() => {
        controller.abort(new Error("cancelled"));
        return CONSTRAINED;
      }, controller.signal);
      await expect(cancelled).rejects.toThrow("cancelled");
      const { signal } = new AbortController();
      const answer = { started: true, languageMode: "constrained", stdout: "77\n" };
      await expect(ask(() => CONSTRAINED, signal)).resolves.toMatchObject(answer);
    });
    expect(calls).toBe("guarded full\nconstrained 77\n");
  });
});
