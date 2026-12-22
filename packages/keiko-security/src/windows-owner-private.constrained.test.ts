import type { BigIntStats } from "node:fs";
import { describe, expect, it } from "vitest";
import { nullSecurityLogSink, type SecurityLogEvent } from "./log-port.js";
import {
  inspectWindowsOwnerPrivateFiles,
  windowsOwnerPrivateDirectoryVerdict,
  windowsOwnerPrivateVerdict,
  type WindowsOwnerPrivateInspection,
} from "./windows-owner-private.js";
import {
  constrainedInputLine,
  WINDOWS_PROGRAM_FINISHED_MARKER,
  WINDOWS_PROGRAM_STARTED_MARKER,
  type WindowsProgramRunner,
} from "./windows-powershell-program.js";

// ADR-0182 D8: under PowerShell script rules the same question is answered by path.
const USER = "S-1-5-21-1-2-3-1001";
const OTHER = "S-1-5-21-1-2-3-1002";
const POWERSHELL = String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`;
const HOME = String.raw`C:\Users\Müller`;
const FILE = String.raw`C:\Users\Müller\.keiko\mcp.json`;
const CHAIN = [
  "C:\\",
  String.raw`C:\Users`,
  HOME,
  String.raw`C:\Users\Müller\.keiko`,
  FILE,
] as const;
const DIRECTORY = 0x10;
const REPARSE_POINT = 0x400;
const ARCHIVE = 0x20;

const PRIVATE = `O:${USER}G:${USER}D:PAI(A;OICI;FA;;;${USER})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`;
// The drive root of a stock Windows: others may create folders in it, and nothing else.
const DRIVE = `${PRIVATE}(A;;LC;;;AU)`;

interface Entry {
  readonly sddl: string;
  readonly attributes: number;
}
type Machine = Partial<Record<string, Entry>>;

function machine(changes: Machine = {}): Machine {
  const folder = { sddl: PRIVATE, attributes: DIRECTORY };
  return {
    [CHAIN[0]]: { sddl: DRIVE, attributes: DIRECTORY },
    [CHAIN[1]]: folder,
    [CHAIN[2]]: folder,
    [CHAIN[3]]: folder,
    [CHAIN[4]]: { sddl: PRIVATE, attributes: ARCHIVE },
    ...changes,
  };
}

function decode(line: string): string {
  return line
    .split(",")
    .map((unit) => String.fromCharCode(Number(unit)))
    .join("");
}

/** Answers like the constrained program would on `state`, and records what it was asked. */
function host(state: Machine): {
  readonly runner: WindowsProgramRunner;
  readonly asked: string[][];
  readonly programs: string[];
} {
  const asked: string[][] = [];
  const programs: string[] = [];
  const runner: WindowsProgramRunner = (_command, args, options) => {
    const program = Buffer.from(args.at(-1) ?? "", "base64").toString("utf16le");
    programs.push(program);
    if (program.startsWith("if (")) {
      return { status: 0, stdout: "KEIKO_CONSTRAINED_LANGUAGE\r\n", stderr: "" };
    }
    const paths = options.input.trimEnd().split("\n").map(decode);
    asked.push(paths);
    const lines = paths.flatMap((path, index) => {
      const entry = state[path];
      if (entry === undefined) return [`E|${String(index)}`];
      const parts = entry.sddl.match(/.{1,64}/gu) ?? [];
      return [
        ...parts.map((part) => `S|${String(index)}|${part}`),
        `F|${String(index)}|${String(entry.attributes)}`,
      ];
    });
    return answer([`P|${USER}`, ...lines]);
  };
  return { runner, asked, programs };
}

function answer(lines: readonly string[]): ReturnType<WindowsProgramRunner> {
  const all = [WINDOWS_PROGRAM_STARTED_MARKER, ...lines, WINDOWS_PROGRAM_FINISHED_MARKER];
  return { status: 0, stdout: all.map((line) => `${line}\r\n`).join(""), stderr: "" };
}

function identity(ino: bigint): BigIntStats {
  return { dev: 7n, ino, nlink: 1n } as BigIntStats;
}

function inspect(
  runner: WindowsProgramRunner,
  paths: readonly string[] = [FILE],
  identify: (path: string) => BigIntStats = () => identity(42n),
): WindowsOwnerPrivateInspection {
  return inspectWindowsOwnerPrivateFiles(paths, {
    runner,
    identify,
    resolvePowerShell: () => POWERSHELL,
    securityLogSink: nullSecurityLogSink(),
  });
}

function verdictOf(
  state: Machine,
  identify?: (path: string) => BigIntStats,
  opened = { dev: 7n, ino: 42n },
): string {
  const { principal, files } = inspect(host(state).runner, [FILE], identify);
  const verdict = windowsOwnerPrivateVerdict(
    files[0] ?? { kind: "unavailable" },
    principal,
    opened,
  );
  return verdict.kind === "refused" ? verdict.reason : verdict.kind;
}

describe("the owner-private question without .NET methods", () => {
  it("accepts a private file below folders nobody else can change", () => {
    expect(verdictOf(machine())).toBe("owner-private");
  });

  it("asks for every folder from the drive down, each once, as code units", () => {
    const { runner, asked, programs } = host(machine());
    inspect(runner, [FILE, String.raw`C:\Users\Müller\.keiko\missing.json`]);
    expect(asked).toEqual([[...CHAIN, String.raw`C:\Users\Müller\.keiko\missing.json`]]);
    expect(programs[1]).not.toContain("mcp.json");
    expect(constrainedInputLine("ü")).toBe("252\n");
  });

  it("uses only what Constrained Language Mode allows, from Windows' own modules", () => {
    const { runner, programs } = host(machine());
    inspect(runner);
    const program = programs[1] ?? "";
    expect(program).not.toMatch(/::|New-Object|Add-Type|\.\w+\(/u);
    expect(program).toContain(
      String.raw`"$PSHOME\Modules\Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1"`,
    );
    // Permissions first, attributes second: the order the proof rests on.
    expect(program.indexOf("Get-Acl -LiteralPath")).toBeLessThan(
      program.indexOf("Get-Item -LiteralPath"),
    );
  });

  it.each(CHAIN.slice(0, -1))("refuses the file when others may replace entries of %s", (path) => {
    for (const right of ["DT", "SD", "WD", "WO", "FA", "0x1301bf"]) {
      const open = { sddl: `${DRIVE}(A;;${right};;;${OTHER})`, attributes: DIRECTORY };
      expect(verdictOf(machine({ [path]: open }))).toBe("unavailable");
    }
  });

  it.each(CHAIN.slice(1, -1))("refuses the file when %s is a link", (path) => {
    const link = { sddl: PRIVATE, attributes: DIRECTORY | REPARSE_POINT };
    expect(verdictOf(machine({ [path]: link }))).toBe("unavailable");
  });

  it.each(CHAIN.slice(0, -1))("refuses the file when %s cannot be read", (path) => {
    expect(verdictOf(machine({ [path]: undefined }))).toBe("unavailable");
  });

  it("refuses the file when a folder on the way belongs to somebody else", () => {
    const foreign = { sddl: PRIVATE.replace(`O:${USER}`, `O:${OTHER}`), attributes: DIRECTORY };
    expect(verdictOf(machine({ [CHAIN[3]]: foreign }))).toBe("unavailable");
  });

  it("refuses the file itself by the same policy as before", () => {
    const writable = { sddl: `${PRIVATE}(A;;FW;;;${OTHER})`, attributes: ARCHIVE };
    expect(verdictOf(machine({ [FILE]: writable }))).toBe("foreign-write");
    const link = { sddl: PRIVATE, attributes: REPARSE_POINT };
    expect(verdictOf(machine({ [FILE]: link }))).toBe("not-regular-file");
    const unread = { sddl: "O:XYZ", attributes: ARCHIVE };
    expect(verdictOf(machine({ [FILE]: unread }))).toBe("unavailable");
  });

  it("refuses a file that is not the one Keiko opened", () => {
    expect(verdictOf(machine(), undefined, { dev: 7n, ino: 43n })).toBe("replaced");
    expect(verdictOf(machine(), undefined, { dev: 8n, ino: 42n })).toBe("replaced");
  });

  it("refuses a file saved anew or removed while it was inspected", () => {
    let reads = 0;
    const savedAnew = (): BigIntStats => {
      reads += 1;
      return identity(reads === 1 ? 41n : 42n);
    };
    expect(verdictOf(machine(), savedAnew)).toBe("unavailable");
    const removed = (): BigIntStats => {
      throw new Error("ENOENT");
    };
    expect(verdictOf(machine(), removed)).toBe("unavailable");
  });

  it("answers for a directory and for a file on another drive separately", () => {
    const other = String.raw`D:\share\a.json`;
    const { principal, files } = inspect(host(machine()).runner, [CHAIN[3], other]);
    const [folder, missing] = files;
    expect(missing).toEqual({ kind: "unavailable" });
    expect(
      windowsOwnerPrivateDirectoryVerdict(
        folder ?? { kind: "unavailable" },
        principal,
        { dev: 7n, ino: 42n },
        "none",
      ),
    ).toEqual({ kind: "owner-private" });
  });

  it("says in the Activity Log that a folder, not the file, was the reason", () => {
    const events: SecurityLogEvent[] = [];
    const seen = (state: Machine, paths: readonly string[]): readonly SecurityLogEvent[] => {
      events.length = 0;
      inspectWindowsOwnerPrivateFiles(paths, {
        runner: host(state).runner,
        identify: () => identity(42n),
        resolvePowerShell: () => POWERSHELL,
        securityLogSink: { write: (event): void => void events.push(event) },
      });
      return events;
    };
    const open = { sddl: `${PRIVATE}(A;;FA;;;${OTHER})`, attributes: DIRECTORY };
    expect(seen(machine({ [CHAIN[2]]: open }), [FILE, CHAIN[3]])).toHaveLength(1);
    expect(events[0]).toMatchObject({
      op: "security.windows-owner-private.refused",
      level: "warn",
      errorKind: "unsafe-target",
      extra: { failureKind: "untrusted-folder", phase: "folder" },
    });
    expect(JSON.stringify(events)).not.toMatch(/Müller|mcp/u);
    expect(seen(machine(), [FILE])).toEqual([]);
    expect(seen(machine({ [FILE]: undefined }), [FILE])).toEqual([]);
  });

  it.each([
    ["no principal", []],
    ["another principal line", ["P|Everyone"]],
    ["fewer objects than asked", [`P|${USER}`, "E|0"]],
    ["more objects than asked", [`P|${USER}`, "E|0", "E|1", "E|2", "E|3", "E|4", "E|5"]],
    ["objects out of order", [`P|${USER}`, "E|1", "E|0", "E|2", "E|3", "E|4"]],
    ["an open object at the end", [`P|${USER}`, "E|0", "E|1", "E|2", "E|3", "E|4", "S|5|O:"]],
    ["a part of another object", [`P|${USER}`, "S|1|O:", "F|0|16", "E|1", "E|2", "E|3", "E|4"]],
  ])("refuses the whole answer with %s", (_label, lines) => {
    const guarded = host(machine());
    const runner: WindowsProgramRunner = (command, args, options) => {
      const result = guarded.runner(command, args, options);
      return String(result.stdout).startsWith("KEIKO_CONSTRAINED") ? result : answer(lines);
    };
    expect(() => inspect(runner)).toThrow("windows-owner-private-output-invalid");
  });
});
