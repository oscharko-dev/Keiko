import { win32 as win32Path } from "node:path";
import { describe, expect, it } from "vitest";
import type { SecurityLogEvent } from "./log-port.js";
import type { WindowsPathIdentity, WindowsPathReader } from "./windows-owner-private-by-path.js";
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
const WHOAMI = String.raw`C:\Windows\System32\whoami.exe`;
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
  const runner: WindowsProgramRunner = (command, args, options) => {
    if (command === WHOAMI) return { status: 0, stdout: `"pc\\me","${USER}"\r\n`, stderr: "" };
    const program = Buffer.from(args.at(-1) ?? "", "base64").toString("utf16le");
    programs.push(program);
    if (program.includes("KEIKO_CONSTRAINED_LANGUAGE")) {
      return { status: 0, stdout: "KEIKO_CONSTRAINED_LANGUAGE\r\n", stderr: "" };
    }
    const paths = options.input.split("\n").slice(0, -1).map(decode);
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
    return answer(lines);
  };
  return { runner, asked, programs };
}

function answer(lines: readonly string[]): ReturnType<WindowsProgramRunner> {
  const all = [WINDOWS_PROGRAM_STARTED_MARKER, ...lines, WINDOWS_PROGRAM_FINISHED_MARKER];
  // The host itself writes progress records to its error stream.
  return { status: 0, stdout: all.map((line) => `${line}\r\n`).join(""), stderr: "#< CLIXML" };
}

type Identify = WindowsPathReader["identity"];

function identity(ino: bigint, dev = 7n, nlink = 1n): WindowsPathIdentity {
  return { dev, ino, nlink };
}

function inspect(
  runner: WindowsProgramRunner,
  paths: readonly string[] = [FILE],
  reader: Partial<WindowsPathReader> = {},
  events: SecurityLogEvent[] = [],
): WindowsOwnerPrivateInspection {
  return inspectWindowsOwnerPrivateFiles(paths, {
    runner,
    pathReader: { identity: () => identity(42n), resolveFolder: (path) => path, ...reader },
    resolvePowerShell: () => POWERSHELL,
    resolveSystemBinary: () => WHOAMI,
    securityLogSink: { write: (event): void => void events.push(event) },
  });
}

function verdictOf(
  state: Machine,
  identify: Identify = () => identity(42n),
  opened = { dev: 7n, ino: 42n },
): string {
  const { principal, files } = inspect(host(state).runner, [FILE], { identity: identify });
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
    // The attributes frame the permissions, hidden objects included: Get-Acl follows a link.
    expect(program.match(/Get-(?:Acl|Item) -LiteralPath \$p(?: -Force)?/gu)).toEqual([
      "Get-Item -LiteralPath $p -Force",
      "Get-Acl -LiteralPath $p",
      "Get-Item -LiteralPath $p -Force",
    ]);
    expect(program).toContain("($before -bor $after)");
    expect(program).toContain("-replace '[^ -~]', '?'");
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

  it("refuses a file saved anew, moved to another volume or removed while it was inspected", () => {
    // The object is looked up as asked and at its resolved path before the program, and once after it.
    const thirdRead = (last: WindowsPathIdentity | undefined): Identify => {
      let reads = 0;
      return () => {
        reads += 1;
        return reads < 3 ? identity(42n) : last;
      };
    };
    expect(verdictOf(machine(), thirdRead(identity(42n)))).toBe("owner-private");
    expect(verdictOf(machine(), thirdRead(identity(41n)))).toBe("unavailable");
    expect(verdictOf(machine(), thirdRead(identity(42n, 8n)))).toBe("unavailable");
    expect(verdictOf(machine(), thirdRead(undefined))).toBe("unavailable");
  });

  it("counts a second name of the file that existed at either moment", () => {
    const names = [2n, 2n, 1n];
    const { files } = inspect(host(machine()).runner, [FILE], {
      identity: () => identity(42n, 7n, names.shift()),
    });
    expect(files[0]).toMatchObject({ kind: "facts", links: 2 });
  });

  it("refuses a file of Administrators: nothing says that this process is elevated", () => {
    const elevated = { sddl: PRIVATE.replace(`O:${USER}`, "O:BA"), attributes: ARCHIVE };
    expect(verdictOf(machine({ [FILE]: elevated }))).toBe("foreign-owner");
  });

  it("judges the folders really on the way, whatever the path was called", () => {
    const real: Record<string, string> = {
      "S:\\": String.raw`C:\Users\Müller\.keiko`,
      [String.raw`C:\link`]: String.raw`C:\Users\Müller\.keiko`,
      [String.raw`C:\Users\MLLER~1\.keiko`]: String.raw`C:\Users\Müller\.keiko`,
      "N:\\": String.raw`\\server\share`,
    };
    const resolveFolder = (path: string): string => real[path] ?? path;
    const open = { sddl: `${PRIVATE}(A;;FA;;;${OTHER})`, attributes: DIRECTORY };
    for (const folder of Object.keys(real).slice(0, 3)) {
      const path = win32Path.join(folder, "mcp.json");
      const { runner, asked } = host(machine());
      expect(inspect(runner, [path], { resolveFolder }).files[0]?.kind).toBe("facts");
      expect(asked).toEqual([[...CHAIN]]);
      const below = host(machine({ [CHAIN[1]]: open })).runner;
      expect(inspect(below, [path], { resolveFolder }).files[0]?.kind).toBe("untrusted-folder");
    }
    const share = host(machine());
    expect(inspect(share.runner, ["N:\\mcp.json"], { resolveFolder }).files).toEqual([
      { kind: "unavailable" },
    ]);
    expect(share.asked).toEqual([[]]);
  });

  it.each([
    String.raw`C:\Tools.\mcp.json`,
    "C:\\Tools \\mcp.json",
    String.raw`C:\Tools\mcp.json.`,
    "C:\\Tools\\mcp.json ",
    String.raw`C:\Tools\mcp.json:stream`,
  ])("does not inspect %j, which Node and Windows read differently", (path) => {
    const { runner, asked } = host(machine());
    expect(inspect(runner, [path]).files).toEqual([{ kind: "unavailable" }]);
    expect(asked).toEqual([[]]);
  });

  it("reads a path with forward slashes and detours as Windows does", () => {
    const { runner, asked } = host(machine());
    const { files } = inspect(runner, ["C:/Users/x/../Müller/.keiko/mcp.json"]);
    expect(files[0]?.kind).toBe("facts");
    expect(asked).toEqual([[...CHAIN]]);
  });

  it("reports what Node may not read once, and refuses it", () => {
    const events: SecurityLogEvent[] = [];
    const denied = (): never => {
      throw Object.assign(new Error("denied C:\\Users"), { code: "EPERM" });
    };
    const paths = [FILE, CHAIN[3]];
    expect(inspect(host(machine()).runner, paths, { identity: denied }, events).files).toEqual([
      { kind: "unavailable" },
      { kind: "unavailable" },
    ]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      op: "security.windows-owner-private.refused",
      level: "warn",
      extra: { failureKind: "EPERM", phase: "inspect" },
    });
    expect(inspect(host(machine()).runner, [FILE], { resolveFolder: denied }).files).toEqual([
      { kind: "unavailable" },
    ]);
  });

  it("keeps the facts of a file below an open folder apart: they accept nothing", () => {
    const open = { sddl: `${PRIVATE}(A;;FA;;;${OTHER})`, attributes: DIRECTORY };
    const { files } = inspect(host(machine({ [CHAIN[3]]: open })).runner, [CHAIN[3], FILE]);
    expect(files.map(({ kind }) => kind)).toEqual(["facts", "untrusted-folder"]);
    expect(files[1]).toMatchObject({ facts: { fileIndex: 42n, volumeSerial: 7n, attributes: 32 } });
  });

  it("asks for the account only after a constrained answer, and refuses one it cannot read", () => {
    const { runner } = host(machine());
    const unnamed: WindowsProgramRunner = (command, args, options) =>
      command === WHOAMI
        ? { status: 0, stdout: "Everyone\r\n", stderr: "" }
        : runner(command, args, options);
    expect(() => inspect(unnamed)).toThrow("windows-owner-private-protect-failed");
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
      inspect(host(state).runner, paths, {}, events);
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
    ["fewer objects than asked", ["E|0"]],
    ["more objects than asked", ["E|0", "E|1", "E|2", "E|3", "E|4", "E|5"]],
    ["objects out of order", ["E|1", "E|0", "E|2", "E|3", "E|4"]],
    ["an open object at the end", ["E|0", "E|1", "E|2", "E|3", "E|4", "S|5|O:"]],
    ["a part of another object", ["S|1|O:", "F|0|16", "E|1", "E|2", "E|3", "E|4"]],
    ["permissions of an unreadable object", ["S|0|O:", "E|0", "E|1", "E|2", "E|3", "E|4"]],
    ["attributes that are no number", ["S|0|O:", "F|0|x", "E|1", "E|2", "E|3", "E|4"]],
  ])("refuses the whole answer with %s", (_label, lines) => {
    const guarded = host(machine());
    const runner: WindowsProgramRunner = (command, args, options) => {
      const result = guarded.runner(command, args, options);
      const isAnswer = String(result.stdout).startsWith(WINDOWS_PROGRAM_STARTED_MARKER);
      return isAnswer ? answer(lines) : result;
    };
    expect(() => inspect(runner)).toThrow("windows-owner-private-output-invalid");
  });
});
