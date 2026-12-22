import { nullSecurityLogSink } from "./log-port.js";
import { describe, expect, it, vi } from "vitest";
import type { SecurityLogEvent } from "./log-port.js";
import {
  boundedPowerShellTimeoutMs,
  constrainedInputLine,
  WINDOWS_PROGRAM_FINISHED_MARKER,
  WINDOWS_PROGRAM_STARTED_MARKER,
  type WindowsProgramRunner,
  windowsModuleImport,
} from "./windows-powershell-program.js";
import {
  readWindowsProcessCommandLine,
  WINDOWS_PROCESS_IDENTITY_TIMEOUT_MS,
} from "./windows-process-identity.js";

const POWERSHELL = String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`;
const STARTED = `${WINDOWS_PROGRAM_STARTED_MARKER}\n`;
const COMMAND_LINE = String.raw`"C:\Program Files\nodejs\node.exe" C:\keiko\index.js ui --port 1983 --keiko-launch-id ${"a".repeat(32)}`;

type RunnerResult = ReturnType<WindowsProgramRunner>;

function timedOut(): Error {
  return Object.assign(new Error("spawnSync powershell.exe ETIMEDOUT"), { code: "ETIMEDOUT" });
}

function read(
  result: Partial<RunnerResult>,
  seen?: (call: Parameters<WindowsProgramRunner>) => void,
  events: SecurityLogEvent[] = [],
): string | undefined {
  return readWindowsProcessCommandLine(4711, {
    resolvePowerShell: () => POWERSHELL,
    runner: (...call) => {
      seen?.(call);
      return { status: 0, stdout: "", stderr: "", ...result };
    },
    securityLogSink: { write: (event): void => void events.push(event) },
  });
}

describe("readWindowsProcessCommandLine", () => {
  it("returns the command line the fixed program reports for the pid it received on stdin", () => {
    let call: Parameters<WindowsProgramRunner> | undefined;
    const line = read({ stdout: `${STARTED}${COMMAND_LINE}` }, (seen) => {
      call = seen;
    });
    expect(line).toBe(COMMAND_LINE);
    const [command, args, options] = call ?? [];
    expect(command).toBe(POWERSHELL);
    const program = Buffer.from(args?.at(-1) ?? "", "base64").toString("utf16le");
    expect(options?.input).toBe("4711\n");
    // The pid is data, never program text.
    expect(program).not.toMatch(/\b4711\b/u);
    expect(program).toContain(
      `Microsoft.PowerShell.Management\\Get-WmiObject -Class Win32_Process -Filter ("ProcessId=" + $line)`,
    );
    expect(program).toContain(`'^[0-9]{1,10}$'`);
  });

  // #4358: one 3 s limit covered the PowerShell host start, which alone needs 6.5 to 20 s under
  // x64 emulation, so `keiko stop` and a second `keiko start` never got an identity.
  it("answers on a host that needs longer to start than the query may take", () => {
    const slowHost: WindowsProgramRunner = (_command, _args, options) =>
      options.timeout < 20_000
        ? { error: timedOut(), status: null, stdout: "", stderr: "" }
        : { status: 0, stdout: `${STARTED}${COMMAND_LINE}`, stderr: "" };
    expect(
      readWindowsProcessCommandLine(4711, {
        securityLogSink: nullSecurityLogSink(),
        resolvePowerShell: () => POWERSHELL,
        runner: slowHost,
      }),
    ).toBe(COMMAND_LINE);
  });

  // #4358, measured on Windows: the host start was waited out, yet every read still timed out,
  // because loading the module was counted inside the query's 3 s. The host below models that:
  // whatever the program does after its start marker runs under the program's own watchdog.
  function emulatedHost(times: {
    readonly hostStartMs: number;
    readonly moduleLoadMs: number;
    readonly queryMs: number;
  }): WindowsProgramRunner {
    return (_command, args, options) => {
      const program = Buffer.from(args.at(-1) ?? "", "base64").toString("utf16le");
      const marker = program.indexOf(WINDOWS_PROGRAM_STARTED_MARKER);
      const load = program.indexOf(windowsModuleImport("Microsoft.PowerShell.Management"));
      const loadedBeforeMarker = load !== -1 && load < marker;
      const workLimit = Number(/CancellationTokenSource\]::new\((\d+)\)/u.exec(program)?.[1]);
      const beforeMarker = times.hostStartMs + (loadedBeforeMarker ? times.moduleLoadMs : 0);
      const work = times.queryMs + (loadedBeforeMarker ? 0 : times.moduleLoadMs);
      if (options.timeout < beforeMarker) {
        return { error: timedOut(), status: null, stdout: "", stderr: "" };
      }
      if (work > workLimit) return { status: 0xffffffff, stdout: STARTED, stderr: "" };
      return { status: 0, stdout: `${STARTED}${COMMAND_LINE}`, stderr: "" };
    };
  }

  function readOn(runner: WindowsProgramRunner): string | undefined {
    return readWindowsProcessCommandLine(4711, {
      securityLogSink: nullSecurityLogSink(),
      resolvePowerShell: () => POWERSHELL,
      runner,
    });
  }

  it("answers when the module loads slowly and the query is fast", () => {
    expect(readOn(emulatedHost({ hostStartMs: 8_000, moduleLoadMs: 6_000, queryMs: 300 }))).toBe(
      COMMAND_LINE,
    );
  });

  it("stays fail closed when the query itself is slow, whatever the module took", () => {
    const events: SecurityLogEvent[] = [];
    const line = readWindowsProcessCommandLine(4711, {
      resolvePowerShell: () => POWERSHELL,
      runner: emulatedHost({ hostStartMs: 500, moduleLoadMs: 100, queryMs: 5_000 }),
      securityLogSink: { write: (event): void => void events.push(event) },
    });
    expect(line).toBeUndefined();
    expect(events[0]?.extra).toMatchObject({
      program: "process-identity",
      outcome: "work-timeout",
    });
  });

  it("stays fail closed when host start and module load exceed the host start allowance", () => {
    expect(
      readOn(emulatedHost({ hostStartMs: 40_000, moduleLoadMs: 30_000, queryMs: 100 })),
    ).toBeUndefined();
  });

  it("loads the module before the start marker and gives it no input", () => {
    let call: Parameters<WindowsProgramRunner> | undefined;
    read({ stdout: STARTED }, (seen) => {
      call = seen;
    });
    const [search, guard, ...lines] = Buffer.from(call?.[1].at(-1) ?? "", "base64")
      .toString("utf16le")
      .split("\n");
    expect(search).toBe("$PSModuleAutoLoadingPreference = 'None'");
    expect(guard).toContain("LanguageMode");
    expect(lines[0]).toBe(windowsModuleImport("Microsoft.PowerShell.Management"));
    expect(lines[1]).toContain(WINDOWS_PROGRAM_STARTED_MARKER);
    expect(lines[2]).toBe("$keikoWatchdog = [Threading.CancellationTokenSource]::new(3000)");
  });

  it("keeps the query's own 3 s limit inside the program", () => {
    let call: Parameters<WindowsProgramRunner> | undefined;
    read({ stdout: STARTED }, (seen) => {
      call = seen;
    });
    const program = Buffer.from(call?.[1].at(-1) ?? "", "base64").toString("utf16le");
    expect(WINDOWS_PROCESS_IDENTITY_TIMEOUT_MS).toBe(3_000);
    expect(program).toContain("[Threading.CancellationTokenSource]::new(3000)");
    expect(call?.[2].timeout).toBe(boundedPowerShellTimeoutMs(3_000));
  });

  it.each([
    ["a failed query", { status: 1, stdout: `${STARTED}${COMMAND_LINE}` }, "query-unanswered"],
    [
      "an answer that was too long",
      {
        stdout: `${STARTED}${COMMAND_LINE}`,
        error: Object.assign(new Error("maxBuffer"), { code: "ENOBUFS" }),
      },
      "ENOBUFS",
    ],
    ["a host that never started", { status: null, error: timedOut() }, undefined],
    ["a query the watchdog cut off", { status: 0xffffffff, stdout: STARTED }, undefined],
    ["an answer without the start marker", { stdout: COMMAND_LINE }, "host-ended"],
    ["a spawn failure", { status: null, error: new Error("spawn EACCES") }, "Error"],
  ])("proves nothing for %s, and records it once", (_label, result, failureKind) => {
    const events: SecurityLogEvent[] = [];
    expect(read(result, undefined, events)).toBeUndefined();
    expect(events).toHaveLength(1);
    expect(events[0]?.extra).toMatchObject({ languageMode: "full" });
    expect(events[0]?.extra?.failureKind).toBe(failureKind);
  });

  it("records how long a query took that Windows did not answer", () => {
    const clock = vi
      .spyOn(performance, "now")
      .mockReturnValueOnce(1_000)
      .mockReturnValueOnce(1_750);
    const events: SecurityLogEvent[] = [];
    try {
      expect(read({ status: 1, stdout: STARTED }, undefined, events)).toBeUndefined();
    } finally {
      clock.mockRestore();
    }
    expect(events).toMatchObject([{ durationMs: 750, extra: { failureKind: "query-unanswered" } }]);
  });

  it("proves nothing for a process that does not exist, which is no failure", () => {
    const events: SecurityLogEvent[] = [];
    expect(read({ stdout: STARTED }, undefined, events)).toBeUndefined();
    expect(events).toEqual([]);
  });

  it.each([0, -1, 1.5, Number.NaN, 2 ** 32])(
    "refuses the pid %s without running anything",
    (pid) => {
      const runner: WindowsProgramRunner = () => {
        throw new Error("must not run");
      };
      expect(
        readWindowsProcessCommandLine(pid, {
          securityLogSink: nullSecurityLogSink(),
          resolvePowerShell: () => POWERSHELL,
          runner,
        }),
      ).toBeUndefined();
    },
  );

  it("never throws when PowerShell cannot be resolved, and records that nothing was learned", () => {
    const events: SecurityLogEvent[] = [];
    expect(
      readWindowsProcessCommandLine(4711, {
        resolvePowerShell: () => {
          throw new Error("system directory refused");
        },
        securityLogSink: { write: (event): void => void events.push(event) },
      }),
    ).toBeUndefined();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      level: "warn",
      errorKind: "unavailable",
      op: "security.windows-program.run",
      extra: { program: "process-identity", outcome: "unavailable", failureKind: "Error" },
    });
  });

  it("records a timed-out read without the command line or the pid", () => {
    const events: SecurityLogEvent[] = [];
    read({ status: null, error: timedOut() }, undefined, events);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      op: "security.windows-program.run",
      extra: { program: "process-identity", outcome: "host-start-timeout" },
    });
    expect(JSON.stringify(events)).not.toMatch(/\b4711\b/u);
  });
});

describe("readWindowsProcessCommandLine without .NET methods", () => {
  function answered(lines: readonly string[], programs: string[] = []): string | undefined {
    const all = [WINDOWS_PROGRAM_STARTED_MARKER, ...lines, WINDOWS_PROGRAM_FINISHED_MARKER];
    return readWindowsProcessCommandLine(4711, {
      resolvePowerShell: () => POWERSHELL,
      runner: (_command, args, options) => {
        expect(options.input).toBe("4711\n");
        programs.push(Buffer.from(args.at(-1) ?? "", "base64").toString("utf16le"));
        return programs.length === 1
          ? { status: 0, stdout: "KEIKO_CONSTRAINED_LANGUAGE\r\n", stderr: "" }
          : { status: 0, stdout: all.map((line) => `${line}\r\n`).join(""), stderr: "#< CLIXML" };
      },
      securityLogSink: nullSecurityLogSink(),
    });
  }
  // The program cuts the numbers anywhere.
  const cut = (text: string): string[] =>
    (
      Array.from({ length: text.length }, (_, at) => text.charCodeAt(at))
        .join(",")
        .match(/.{1,7}/gu) ?? []
    ).map((part) => `C|${part}`);

  it.each([COMMAND_LINE, String.raw`"C:\Users\Müller\日本\node.exe" 😀 a|b,c`])(
    "reads %s unchanged whatever the console's code page",
    (commandLine) => {
      const programs: string[] = [];
      expect(answered(cut(commandLine), programs)).toBe(commandLine);
      expect(programs[1]).not.toMatch(/::|New-Object|Add-Type|\.\w+\(/u);
      expect(programs[1]).toContain("if ($line -notmatch '^[0-9]{1,10}$') { exit 1 }");
      expect(programs[1]).toContain(
        String.raw`Microsoft.PowerShell.Management\Get-WmiObject -Class Win32_Process -Filter ('ProcessId=' + $line)`,
      );
    },
  );

  it("leaves room for the longest command line, whose units all have five digits", () => {
    const longest = "\uffff".repeat(32_767);
    const lines = (
      constrainedInputLine(longest)
        .trimEnd()
        .match(/.{1,64}/gu) ?? []
    ).map((part) => `C|${part}\r\n`);
    const bounds: number[] = [];
    readWindowsProcessCommandLine(4711, {
      resolvePowerShell: () => POWERSHELL,
      runner: (_command, _args, options) => {
        bounds.push(options.maxBuffer);
        return { status: 0, stdout: "KEIKO_CONSTRAINED_LANGUAGE\r\n", stderr: "" };
      },
      securityLogSink: nullSecurityLogSink(),
    });
    expect(bounds[1]).toBeGreaterThanOrEqual(lines.join("").length);
  });

  it.each([
    ["no such process", []],
    ["a foreign line", ["C|78", "XX9"]],
    ["something other than numbers", ["C|78,x"]],
    ["an answer that ends in the middle", ["C|78,"]],
    ["a number that is no UTF-16 unit", ["C|78,65601"]],
    ["the other program's kind of answer", ["C|78", "", "C|79"]],
  ])("learns nothing from %s", (_label, lines) => {
    expect(answered(lines)).toBeUndefined();
  });
});
