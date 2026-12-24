import { win32 as win32Path } from "node:path";
import { describe, expect, it } from "vitest";
import type { SecurityLogEvent } from "./log-port.js";
import type { WindowsPathIdentity, WindowsPathReader } from "./windows-owner-private-by-path.js";
import {
  inspectWindowsOwnerPrivateFiles,
  windowsOwnerInspectionDidNotStart,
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
import { WindowsSystemBinaryMissingError } from "./windows-system-directory.js";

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

function identity(ino: bigint, dev = 7n, nlink = 1n, link = false): WindowsPathIdentity {
  return { dev, ino, nlink, link };
}

function inspect(
  runner: WindowsProgramRunner,
  paths: readonly string[] = [FILE],
  reader: Partial<WindowsPathReader> = {},
  events: SecurityLogEvent[] = [],
  resolveSystemBinary: () => string = () => WHOAMI,
): WindowsOwnerPrivateInspection {
  return inspectWindowsOwnerPrivateFiles(paths, {
    runner,
    pathReader: {
      identity: () => identity(42n),
      resolveFolder: (path) => path,
      ...reader,
    },
    resolvePowerShell: () => POWERSHELL,
    resolveSystemBinary,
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

/** The verdict when the path names `after` once the program has answered. */
function meanwhile(after: WindowsPathIdentity | undefined): string {
  const guarded = host(machine());
  const { principal, files } = inspect(guarded.runner, [FILE], {
    identity: () => (guarded.asked.length === 0 ? identity(42n) : after),
  });
  const opened = { dev: 7n, ino: 42n };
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
    expect(program).toContain(
      String.raw`"$PSHOME\Modules\Microsoft.PowerShell.Management\Microsoft.PowerShell.Management.psd1"`,
    );
    // The order is part of the proof: an object that passes by its permissions stays what it is.
    expect(program.match(/Get-(?:Acl|Item) -LiteralPath \$p(?: -Force)?/gu)).toEqual([
      "Get-Acl -LiteralPath $p",
      "Get-Item -LiteralPath $p -Force",
    ]);
    // One object that cannot be read must not cost the answer about the others.
    expect(program).toContain('} catch { "E|$index" }');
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
    const damaged = { sddl: "O:XYZ", attributes: ARCHIVE };
    expect(verdictOf(machine({ [FILE]: damaged }))).toBe("malformed-descriptor");
    expect(verdictOf(machine({ [FILE]: undefined }))).toBe("unavailable");
  });

  it("refuses a file that is not the one Keiko opened", () => {
    expect(verdictOf(machine(), undefined, { dev: 7n, ino: 43n })).toBe("replaced");
    expect(verdictOf(machine(), undefined, { dev: 8n, ino: 42n })).toBe("replaced");
  });

  it("refuses a file saved anew, moved to another volume or removed while it was inspected", () => {
    expect(meanwhile(identity(42n))).toBe("owner-private");
    expect(meanwhile(identity(41n))).toBe("replaced");
    expect(meanwhile(identity(42n, 8n))).toBe("replaced");
    // The inspection says so itself, before anything is compared with an opened file.
    const guarded = host(machine());
    const moved = inspect(guarded.runner, [FILE], {
      identity: () => identity(42n, guarded.asked.length === 0 ? 7n : 8n),
    });
    expect(moved.files).toEqual([{ kind: "replaced" }]);
    expect(meanwhile(undefined)).toBe("replaced");
  });

  it("counts a second name of the file that existed at either moment", () => {
    for (const [before, after] of [
      [2n, 1n],
      [1n, 2n],
    ] as const) {
      const guarded = host(machine());
      const { files } = inspect(guarded.runner, [FILE], {
        identity: () => identity(42n, 7n, guarded.asked.length === 0 ? before : after),
      });
      expect(files[0]).toMatchObject({ kind: "facts", links: 2 });
    }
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
      { kind: "unavailable", cause: "path-unsupported" },
    ]);
    expect(share.asked).toEqual([[]]);
  });

  it.each([
    String.raw`C:\Tools.\mcp.json`,
    "C:\\Tools \\mcp.json",
    String.raw`C:\Tools\mcp.json.`,
    "C:\\Tools\\mcp.json ",
    "C:\\Tools\\mcp.json\u0085",
    "C:\\Tools\u00a0\\mcp.json",
    String.raw`C:\Tools\mcp.json:stream`,
  ])("does not inspect %j, which Node and Windows read differently", (path) => {
    const { runner, asked } = host(machine());
    const events: SecurityLogEvent[] = [];
    expect(inspect(runner, [path], {}, events).files).toEqual([
      { kind: "unavailable", cause: "path-unsupported" },
    ]);
    expect(asked).toEqual([[]]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      errorKind: "unavailable",
      extra: { failureKind: "path-unsupported", phase: "inspect" },
    });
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
      { kind: "unavailable", cause: "path-unreadable" },
      { kind: "unavailable", cause: "path-unreadable" },
    ]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      op: "security.windows-owner-private.refused",
      level: "warn",
      extra: { failureKind: "EPERM", phase: "inspect" },
    });
    const unresolved = inspect(host(machine()).runner, [FILE], { resolveFolder: denied });
    expect(unresolved.files).toEqual([{ kind: "unavailable", cause: "path-unreadable" }]);
  });

  it("keeps the facts of a file below an open folder apart: they accept nothing", () => {
    const open = { sddl: `${PRIVATE}(A;;FA;;;${OTHER})`, attributes: DIRECTORY };
    const { files } = inspect(host(machine({ [CHAIN[3]]: open })).runner, [CHAIN[3], FILE]);
    expect(files.map(({ kind }) => kind)).toEqual(["facts", "untrusted-folder"]);
    expect(files[1]).toMatchObject({ facts: { fileIndex: 42n, volumeSerial: 7n, attributes: 32 } });
  });

  it.each([
    ["fails", { status: 1, stdout: "", stderr: "" }],
    ["names no account", { status: 0, stdout: "Everyone\r\n", stderr: "" }],
  ])("adds no cause to its line when whoami %s: there is no code to tell", (_label, result) => {
    const events: SecurityLogEvent[] = [];
    const { runner } = host(machine());
    const failing: WindowsProgramRunner = (command, args, options) =>
      command === WHOAMI ? result : runner(command, args, options);
    expect(() => inspect(failing, [FILE], {}, events)).toThrow();
    expect(events).toHaveLength(1);
    expect(events[0]?.extra).toMatchObject({ failureKind: "account-unknown" });
    expect(events[0]?.extra).not.toHaveProperty("causeKind");
  });

  it("asks for the account only after a constrained answer, and refuses one it cannot read", () => {
    const { runner } = host(machine());
    const unnamed: WindowsProgramRunner = (command, args, options) =>
      command === WHOAMI
        ? { status: 0, stdout: "Everyone\r\n", stderr: "" }
        : runner(command, args, options);
    expect(() => inspect(unnamed)).toThrow(expect.objectContaining({ code: "account-unknown" }));
  });

  it("answers for a directory and for a file on another drive separately", () => {
    const other = String.raw`D:\share\a.json`;
    const { principal, files } = inspect(host(machine()).runner, [CHAIN[3], other]);
    const [folder, missing] = files;
    expect(missing).toEqual({ kind: "unavailable", cause: "permissions-unreadable" });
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
    // One object that counts does not hide the other.
    expect(seen(machine({ [CHAIN[3]]: open }), [CHAIN[3], FILE])).toMatchObject([
      { extra: { failureKind: "untrusted-folder", phase: "folder" } },
    ]);
    expect(seen(machine(), [FILE])).toEqual([]);
    const unread = seen(machine({ [FILE]: undefined }), [FILE, FILE]);
    expect(unread.map(({ extra }) => extra)).toMatchObject([
      { failureKind: "permissions-unreadable", phase: "inspect" },
    ]);
  });

  it.each([
    ["fewer objects than asked", ["E|0"]],
    ["more objects than asked", ["E|0", "E|1", "E|2", "E|3", "E|4", "E|5"]],
    ["objects out of order", ["E|1", "E|0", "E|2", "E|3", "E|4"]],
    ["an open object at the end", ["E|0", "E|1", "E|2", "E|3", "E|4", "S|5|O:"]],
    ["a part of another object", ["S|1|O:", "F|0|16", "E|1", "E|2", "E|3", "E|4"]],
    ["permissions of an unreadable object", ["S|0|O:", "E|0", "E|1", "E|2", "E|3", "E|4"]],
    ["attributes that are no number", ["S|0|O:", "F|0|x", "E|1", "E|2", "E|3", "E|4"]],
    ["more than the attributes", ["S|0|O:", "F|0|16|1", "E|1", "E|2", "E|3", "E|4"]],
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

// Permissions are read by path, so every folder on the way must keep its entries.
describe("what proves that the permissions read are those of the object", () => {
  const verdictFor = (
    inspection: WindowsOwnerPrivateInspection,
    opened = { dev: 7n, ino: 42n },
  ): string => {
    const [facts = { kind: "unavailable" as const }] = inspection.files;
    const verdict = windowsOwnerPrivateVerdict(facts, inspection.principal, opened);
    return verdict.kind === "refused" ? verdict.reason : verdict.kind;
  };

  it("accepts the way through a stock Windows, as Windows prints its permissions", () => {
    const installer = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";
    const stock: Machine = {
      [CHAIN[0]]: {
        sddl: `O:${installer}G:SYD:AI(A;OICIIO;SDGXGWGR;;;AU)(A;;LC;;;AU)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)`,
        attributes: 0x16,
      },
      [CHAIN[1]]: {
        sddl: "O:SYG:SYD:PAI(A;OICIIO;GXGR;;;WD)(A;;0x1200a9;;;WD)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;;0x1200a9;;;BU)(A;OICIIO;GXGR;;;BU)",
        attributes: 0x11,
      },
      [CHAIN[2]]: {
        sddl: `O:SYG:SYD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${USER})`,
        attributes: DIRECTORY,
      },
      [CHAIN[3]]: {
        sddl: `O:${USER}G:S-1-5-21-1-2-3-513D:(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;${USER})`,
        attributes: DIRECTORY,
      },
    };
    expect(verdictOf(machine(stock))).toBe("owner-private");
  });

  it("accepts a private folder directly in a drive's root, where others may add folders", () => {
    const top = String.raw`C:\keiko`;
    const own = machine({ [top]: { sddl: PRIVATE, attributes: DIRECTORY } });
    expect(inspect(host(own).runner, [top]).files[0]?.kind).toBe("facts");
    // What somebody else put there first shows its owner.
    const foreign = PRIVATE.replace(`O:${USER}`, `O:${OTHER}`);
    const theirs = machine({ [top]: { sddl: foreign, attributes: DIRECTORY } });
    const { principal, files } = inspect(host(theirs).runner, [top]);
    expect(
      windowsOwnerPrivateDirectoryVerdict(
        files[0] ?? { kind: "unavailable" },
        principal,
        { dev: 7n, ino: 42n },
        "none",
      ),
    ).toEqual({ kind: "refused", reason: "foreign-owner" });
  });

  it("answers for a drive's root itself, which is in no folder", () => {
    // Even one that does not keep its entries: what is read about the root is about the root.
    const open = { sddl: `${PRIVATE}(A;;DC;;;${OTHER})`, attributes: DIRECTORY };
    const { files } = inspect(host(machine({ [CHAIN[0]]: open })).runner, [CHAIN[0]]);
    expect(files).toMatchObject([{ kind: "facts", attributes: DIRECTORY }]);
  });

  it("does not trust a folder below one that does not keep its entries", () => {
    const open = { sddl: `${PRIVATE}(A;;DC;;;${OTHER})`, attributes: DIRECTORY };
    const { runner } = host(machine({ [CHAIN[1]]: open }));
    const { principal, files } = inspect(runner, [CHAIN[3], FILE]);
    expect(files.map(({ kind }) => kind)).toEqual(["untrusted-folder", "untrusted-folder"]);
    // Its own permissions are private, and still nothing accepts it.
    const [folder = { kind: "unavailable" as const }] = files;
    const opened = { dev: 7n, ino: 42n };
    for (const policy of ["none", "directory-ancestor", "directory-parent"] as const) {
      expect(windowsOwnerPrivateDirectoryVerdict(folder, principal, opened, policy)).toEqual({
        kind: "refused",
        reason: "unavailable",
      });
    }
  });

  it("refuses a file in the place of a folder", () => {
    const file = { sddl: PRIVATE, attributes: ARCHIVE };
    expect(verdictOf(machine({ [CHAIN[3]]: file }))).toBe("unavailable");
  });

  it.each([
    ["before", 0],
    ["after", 1],
  ])("refuses a link that only Node saw, %s the program", (_label, moment) => {
    const guarded = host(machine());
    const inspection = inspect(guarded.runner, [FILE], {
      identity: () => identity(42n, 7n, 1n, Math.min(guarded.asked.length, 1) === moment),
    });
    expect(verdictFor(inspection)).toBe("not-regular-file");
  });

  it("refuses what Node could no longer read after the program, and says why", () => {
    const events: SecurityLogEvent[] = [];
    const guarded = host(machine());
    const { files } = inspect(
      guarded.runner,
      [FILE],
      {
        identity: () => {
          if (guarded.asked.length === 0) return identity(42n);
          throw Object.assign(new Error("denied"), { code: "EACCES" });
        },
      },
      events,
    );
    expect(files).toEqual([{ kind: "unavailable", cause: "path-unreadable" }]);
    expect(events.map(({ extra }) => extra)).toMatchObject([
      { failureKind: "EACCES", phase: "inspect" },
    ]);
  });

  it("records a file replaced meanwhile, and says nothing about one that does not exist", () => {
    const events: SecurityLogEvent[] = [];
    const guarded = host(machine());
    inspect(
      guarded.runner,
      [FILE],
      { identity: () => identity(guarded.asked.length === 0 ? 41n : 42n) },
      events,
    );
    expect(events).toMatchObject([
      { level: "warn", errorKind: "unavailable", extra: { failureKind: "replaced" } },
    ]);
    events.length = 0;
    const absent = (): never => {
      throw Object.assign(new Error("no folder"), { code: "ENOENT" });
    };
    let reads = 0;
    const readers: readonly Partial<WindowsPathReader>[] = [
      { identity: () => undefined, resolveFolder: absent },
      { identity: () => (++reads === 1 ? identity(42n) : undefined) },
    ];
    for (const reader of readers) {
      const missing = inspect(host(machine()).runner, [FILE], reader, events);
      expect(missing.files).toEqual([{ kind: "unavailable", cause: "missing" }]);
    }
    expect(events).toEqual([]);
  });

  it("does not judge an object whose permissions came back empty", () => {
    expect(
      inspect(host(machine({ [FILE]: { sddl: "", attributes: ARCHIVE } })).runner).files,
    ).toEqual([{ kind: "unavailable", cause: "permissions-unreadable" }]);
  });

  it.each(["500", "501"])("judges nothing for the built-in account %s", (rid) => {
    const events: SecurityLogEvent[] = [];
    const { runner } = host(machine());
    const asBuiltIn: WindowsProgramRunner = (command, args, options) =>
      command === WHOAMI
        ? { status: 0, stdout: `"pc\\x","S-1-5-21-1-2-3-${rid}"\r\n`, stderr: "" }
        : runner(command, args, options);
    expect(inspect(asBuiltIn, [FILE], {}, events).files).toEqual([
      { kind: "unavailable", cause: "account-ambiguous" },
    ]);
    expect(events.map(({ extra }) => extra)).toMatchObject([
      { failureKind: "account-ambiguous", phase: "inspect" },
    ]);
  });

  it("judges for an ordinary account whose number only begins like a built-in one", () => {
    const account = "S-1-5-21-1-2-3-5001";
    const { runner } = host(machine());
    const asOrdinary: WindowsProgramRunner = (command, args, options) =>
      command === WHOAMI
        ? { status: 0, stdout: `"pc\\x","${account}"\r\n`, stderr: "" }
        : runner(command, args, options);
    expect(inspect(asOrdinary, ["C:\\"]).files[0]?.kind).toBe("facts");
  });

  it("does not call a missing whoami a check that never started: PowerShell has answered", () => {
    const { runner } = host(machine());
    const missing = new WindowsSystemBinaryMissingError();
    let thrown: unknown;
    try {
      inspect(runner, [FILE], {}, [], () => {
        throw missing;
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({ code: "account-unknown", cause: missing });
    expect(windowsOwnerInspectionDidNotStart(thrown)).toBe(false);
  });

  it("keeps the reason when Windows does not start whoami", () => {
    const { runner } = host(machine());
    const blocked = Object.assign(new Error("spawn"), { code: "UNKNOWN" });
    const events: SecurityLogEvent[] = [];
    const withoutAccount: WindowsProgramRunner = (command, args, options) =>
      command === WHOAMI
        ? { status: null, stdout: "", stderr: "", error: blocked }
        : runner(command, args, options);
    let failure: unknown;
    try {
      inspect(withoutAccount, [FILE], {}, events);
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({
      code: "account-unknown",
      cause: { cause: { code: "UNKNOWN" } },
    });
    expect(events).toMatchObject([
      {
        level: "error",
        extra: { failureKind: "account-unknown", causeKind: "UNKNOWN", phase: "inspect" },
      },
    ]);
  });
});
