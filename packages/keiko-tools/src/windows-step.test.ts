import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type {
  WindowsStepNode,
  WindowsStepNodeDecision,
  WindowsStepSupervisor,
  WindowsStepSupervisorCopy,
} from "@oscharko-dev/keiko-contracts";
import type { WorkspaceFs } from "@oscharko-dev/keiko-workspace";
import { DEFAULT_SANDBOX_POLICY } from "./types.js";
import { makeWorkspace } from "./_support.js";
import { CommandCancelledError, CommandDeniedError, CommandTimeoutError } from "./errors.js";
import {
  realWindowsSearchPathEntry,
  runCommand,
  type RunCommandDeps,
  type SpawnOptions,
  windowsExecutionRoot,
  workspaceFsOf,
} from "./exec.js";
import { buildWindowsShellInvocation, planWindowsShellInvocation } from "./windows-shell.js";
import {
  quoteWindowsArgument,
  throughWindowsStepDrives,
  windowsStepFrames,
  windowsStepGrants,
  windowsStepReadRoots,
  windowsToolchainRoot,
  windowsStepRefusal,
  WindowsStepResponses,
  type WindowsStepLaunch,
} from "./windows-step.js";

function response(kind: number, payload: Buffer): Buffer {
  const header = Buffer.alloc(12);
  header.write("KRS1", 0, "ascii");
  header.writeUInt16LE(1, 4);
  header.writeUInt16LE(kind, 6);
  header.writeUInt32LE(payload.length, 8);
  return Buffer.concat([header, payload]);
}

function reaped(exitCode: number, active = 0): Buffer {
  const payload = Buffer.alloc(8);
  payload.writeUInt32LE(exitCode, 0);
  payload.writeUInt32LE(active, 4);
  return response(2, payload);
}

function refused(code: number): Buffer {
  const payload = Buffer.alloc(2);
  payload.writeUInt16LE(code, 0);
  return response(3, payload);
}

const LAUNCHED = response(1, Buffer.alloc(16));
const PREPARED = response(4, Buffer.alloc(0));
const START_FRAME = Buffer.from("4b5243310100010000000000", "hex");
const TERMINATE_FRAME = Buffer.from("4b5243310100030000000000", "hex");

const TRUSTED_WINDOWS = {
  env: { SystemRoot: String.raw`C:\Windows` },
  platform: "win32" as const,
  existsAsFile: (): boolean => true,
  systemDirectoryIdentity: (): boolean => true,
};

describe("quoteWindowsArgument", () => {
  it("quotes as the Microsoft C runtime reads it back", () => {
    expect(quoteWindowsArgument("plain")).toBe('"plain"');
    expect(quoteWindowsArgument("")).toBe('""');
    expect(quoteWindowsArgument("two words")).toBe('"two words"');
    expect(quoteWindowsArgument('say "hi"')).toBe('"say \\"hi\\""');
    expect(quoteWindowsArgument(String.raw`C:\dir\ `)).toBe(String.raw`"C:\dir\ "`);
    expect(quoteWindowsArgument(String.raw`C:\dir\\`)).toBe(String.raw`"C:\dir\\\\"`);
    expect(quoteWindowsArgument(String.raw`a\"b`)).toBe(String.raw`"a\\\"b"`);
  });
});

describe("windowsStepGrants", () => {
  const root = String.raw`C:\Users\dev\work\repo`;
  const profile = String.raw`C:\Users\dev`;
  // The production rule for an executable's folder; the supervisor admits it by its real path.
  const grants = (
    executionRoot: string,
    executable: string,
    readRoots: readonly string[],
    command: string,
    stepProfile: string | undefined = profile,
  ): readonly unknown[] =>
    windowsStepGrants(
      executionRoot,
      windowsToolchainRoot(executable),
      readRoots,
      command,
      stepProfile,
    );

  it("grants the execution root for modification and the executable's folder for reading", () => {
    expect(
      grants(
        root,
        String.raw`C:\Users\dev\AppData\Local\Programs\nodejs\node.exe`,
        [String.raw`C:\Users\dev\AppData\Local\Programs\jdk-21`],
        "node",
      ),
    ).toEqual([
      { path: root, access: "modify", principal: "tree" },
      {
        path: String.raw`C:\Users\dev\AppData\Local\Programs\nodejs`,
        access: "read",
        principal: "tree",
      },
      {
        path: String.raw`C:\Users\dev\AppData\Local\Programs\jdk-21`,
        access: "read",
        principal: "tree",
      },
    ]);
  });

  it("adds nothing for a folder an earlier grant already covers", () => {
    expect(
      grants(
        root,
        String.raw`C:\Users\dev\work\repo\node_modules\.bin\tool.exe`,
        [String.raw`C:\Users\dev\work\repo\vendor`],
        "tool",
      ),
    ).toEqual([{ path: root, access: "modify", principal: "tree" }]);
  });

  it("grants a JDK or Maven from its bin folder's parent", () => {
    expect(
      grants(root, String.raw`C:\Users\dev\Programs\maven\bin\mvn.cmd`, [], "mvn"),
    ).toContainEqual({
      path: String.raw`C:\Users\dev\Programs\maven`,
      access: "read",
      principal: "tree",
    });
  });

  it("refuses every step when the user profile folder is unknown or no drive path (#4496)", () => {
    for (const unknown of [
      undefined,
      "",
      String.raw`\\server\share\dev`,
      String.raw`\\?\C:\Users\dev`,
    ]) {
      expect(() => windowsStepGrants(root, String.raw`C:\t`, [], "x", unknown)).toThrow(
        /user profile folder is unknown/u,
      );
    }
  });

  it("refuses a read root that is no drive path (#4496)", () => {
    for (const refused of [String.raw`\\server\share\jdk`, String.raw`\\?\C:\Users\dev\.m2`]) {
      expect(() => grants(root, String.raw`C:\t\x.exe`, [refused], "x")).toThrow(
        /not a drive path/u,
      );
    }
  });

  it("refuses a read root that is a whole drive (#4496)", () => {
    for (const drive of ["D:\\", "e:\\", "D:\\."]) {
      expect(() => grants(root, String.raw`C:\t\x.exe`, [drive], "x")).toThrow(/whole drive/u);
    }
    expect(() => grants(root, String.raw`D:\node.exe`, [], "node")).toThrow(/whole drive/u);
    expect(grants(root, String.raw`D:\tools\node.exe`, [], "node")).toHaveLength(2);
  });

  it("refuses a grant that holds the whole user profile", () => {
    expect(() => grants(root, String.raw`C:\Users\dev\node.exe`, [], "node")).toThrow(
      /whole user profile/u,
    );
    expect(() => grants(root, String.raw`C:\t\x.exe`, [String.raw`C:\Users`], "x")).toThrow(
      /whole user profile/u,
    );
    expect(() => grants(profile, String.raw`C:\t\x.exe`, [], "x")).toThrow(/whole user profile/u);
    expect(grants(root, String.raw`C:\Users\dev\Programs\node\node.exe`, [], "node")).toHaveLength(
      2,
    );
  });

  it("refuses a read root that holds, is, or sits in the profile's .m2, bar its repository", () => {
    const grant = (roots: readonly string[]): readonly unknown[] =>
      grants(root, String.raw`C:\t\x.exe`, roots, "x");
    for (const refused of [
      String.raw`C:\Users\dev\.m2`,
      String.raw`c:\users\DEV\.M2\toolchains`,
      String.raw`C:\Users\dev\.m2\conf`,
    ]) {
      expect(() => grant([refused])).toThrow(/Maven user folder/u);
    }
    expect(grant([String.raw`C:\Users\dev\.m2\repository`])).toHaveLength(3);
    expect(grant([String.raw`C:\Users\dev\.m2\Repository\org`])).toHaveLength(3);
    expect(grant([String.raw`C:\tools\maven`])).toHaveLength(3);
  });

  it("refuses a relative read root and more folders than one tree may be granted", () => {
    expect(() => grants(root, String.raw`C:\t\x.exe`, ["relative"], "x")).toThrow(
      /step read root is not absolute/u,
    );
    const many = Array.from({ length: 8 }, (_, index) => `C:\\tools\\t${String(index)}`);
    expect(() => grants(root, String.raw`C:\t\x.exe`, many, "x")).toThrow(
      /more directories than one tree may be granted/u,
    );
  });
});

describe("windowsStepFrames", () => {
  it("sends the launch, then the grants, and leaves out a name the packet cannot carry", () => {
    const launch: WindowsStepLaunch = {
      image: String.raw`C:\tools\node.exe`,
      args: ['"-v"'],
      grants: [{ path: String.raw`C:\work`, access: "modify", principal: "tree" }],
      recoveryHandle: "0123456789abcdef0123456789abcdef",
    };
    const frames = windowsStepFrames(
      launch,
      String.raw`C:\work`,
      { PATH: String.raw`C:\tools`, "ProgramFiles(x86)": String.raw`C:\Program Files (x86)` },
      [],
    );
    expect(frames.subarray(0, 4).toString("ascii")).toBe("KRP1");
    const grantsAt = 12 + frames.readUInt32LE(8);
    expect(frames.subarray(grantsAt, grantsAt + 4).toString("ascii")).toBe("KGG1");
    const launchText = frames.subarray(0, grantsAt).toString("utf8");
    expect(launchText).toContain("PATH");
    expect(launchText).not.toContain("ProgramFiles(x86)");
  });

  it("names every granted directory through its drive letter, never through C:\\", () => {
    const launch: WindowsStepLaunch = {
      image: String.raw`C:\Program Files\Java\jdk-21\bin\java.exe`,
      args: ['"-Dout=C:\\work\\repo"', "-cp", String.raw`C:\work\repo\target;C:\work\repo2`],
      grants: [],
      recoveryHandle: "0123456789abcdef0123456789abcdef",
    };
    const text = windowsStepFrames(launch, String.raw`C:\work\repo`, DRIVE_ENV, DRIVES).toString(
      "utf8",
    );
    expect(text).toContain(String.raw`J:\bin\java.exe`);
    expect(text).toContain('"-Dout=K:\\."');
    expect(text).toContain(String.raw`K:\target;C:\work\repo2`);
    expect(text).not.toContain(String.raw`C:\Program Files`);
    expect(text).not.toContain("program files");
    expect(text).toContain(String.raw`J:\bin;C:\Windows\System32`);
    expect(text).not.toContain("C:\\work\\repo\\");
    expect(text).not.toContain("--preserve-symlinks");
  });

  // #4492: Scoop puts `apps\nodejs-lts\current`, a junction, on PATH; the executable is granted by
  // its real folder. Through the junction the step found npm but not the `node` its script runs.
  it("names a PATH entry through a junction by its real folder's drive letter", () => {
    const real = String.raw`C:\Users\dev\scoop\apps\nodejs-lts\26.13.1`;
    const link = String.raw`C:\Users\dev\scoop\apps\nodejs-lts\current`;
    const launch: WindowsStepLaunch = {
      image: `${real}\\npm.cmd`,
      args: ["test"],
      grants: [],
      recoveryHandle: "0123456789abcdef0123456789abcdef",
    };
    const asked: string[] = [];
    // As the real resolver does: the junction prefix resolves, the rest of the entry follows it.
    const realPath = (entry: string): string | undefined => {
      asked.push(entry);
      return entry.startsWith(link) ? `${real}${entry.slice(link.length)}` : undefined;
    };
    const text = windowsStepFrames(
      launch,
      String.raw`C:\work\repo`,
      {
        PATH: `${link}\\bin;${link};.;bin;\\\\server\\tools;C:\\Users\\dev\\scoop\\shims;C:\\Windows\\System32`,
      },
      [...DRIVES, { root: real, drive: "N:" }],
      realPath,
    ).toString("utf8");
    expect(text).toContain(
      String.raw`N:\bin;N:\;.;bin;\\server\tools;C:\Users\dev\scoop\shims;C:\Windows\System32`,
    );
    // A relative entry would resolve against Keiko's folder, not the step's, and a share can stall:
    // only a drive-absolute entry is resolved.
    expect(asked).toEqual([
      `${link}\\bin`,
      link,
      String.raw`C:\Users\dev\scoop\shims`,
      String.raw`C:\Windows\System32`,
    ]);
    expect(text).toContain(String.raw`N:\npm.cmd`);
  });

  it("maps only complete PATH directories, including quoted paths and resolved junctions", () => {
    const root = String.raw`C:\Tools`;
    const link = String.raw`C:\Junction`;
    const sibling = String.raw`C:\Tools (old)\bin`;
    const outside = String.raw`C:\Tools\..\elsewhere`;
    const ungranted = String.raw`D:\Other`;
    const untouched = [
      String.raw`"C:\Tools (old)\bin"`,
      String.raw`prefix=C:\Tools\bin`,
      String.raw`\\server\tools`,
      ".",
    ];
    const paths = [
      sibling,
      link,
      ungranted,
      outside,
      ...untouched,
      String.raw`"C:\Tools"`,
      String.raw`"C:\Tools\bin"`,
      String.raw`C:\Tools\nested\bin`,
    ];
    const asked: string[] = [];
    const launch: WindowsStepLaunch = {
      image: String.raw`C:\Tools\run.exe`,
      args: [],
      grants: [],
      recoveryHandle: "0123456789abcdef0123456789abcdef",
    };
    const text = windowsStepFrames(
      launch,
      root,
      { Path: paths.join(";") },
      [
        { root, drive: "L:" },
        { root: String.raw`C:\Tools\nested`, drive: "J:" },
      ],
      (entry) => {
        asked.push(entry);
        if (entry === link) return String.raw`C:\Tools\bin`;
        return entry === ungranted ? sibling : undefined;
      },
    ).toString("utf8");
    expect(asked).toEqual([sibling, link, ungranted, outside]);
    expect(text).toContain(
      [
        sibling,
        String.raw`L:\bin`,
        ungranted,
        outside,
        ...untouched,
        String.raw`"L:\."`,
        String.raw`"L:\bin"`,
        String.raw`J:\bin`,
      ].join(";"),
    );
  });

  // #4492: only PATH (in any case Windows writes it) is resolved, and a real folder no grant
  // covers leaves the entry exactly as written.
  it("resolves only the search path, in any case, and keeps an ungranted real folder as written", () => {
    const launch: WindowsStepLaunch = {
      image: String.raw`C:\work\repo\run.cmd`,
      args: [],
      grants: [],
      recoveryHandle: "0123456789abcdef0123456789abcdef",
    };
    const asked: string[] = [];
    const text = windowsStepFrames(
      launch,
      String.raw`C:\work\repo`,
      { Path: String.raw`C:\tools\link`, TOOL_HOME: String.raw`C:\tools\home` },
      DRIVES,
      (entry) => {
        asked.push(entry);
        return String.raw`D:\elsewhere\real`;
      },
    ).toString("utf8");
    expect(asked).toEqual([String.raw`C:\tools\link`]);
    expect(text).toContain(String.raw`C:\tools\link`);
    expect(text).not.toContain("elsewhere");
  });
});

describe("realWindowsSearchPathEntry (#4492)", () => {
  it("names an existing folder's real path and has none for a missing one", () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), "keiko-search-path-")));
    try {
      expect(realWindowsSearchPathEntry(folder)).toBe(folder);
      expect(realWindowsSearchPathEntry(join(folder, "missing"))).toBeUndefined();
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

const DRIVES = [
  { root: String.raw`C:\work\repo`, drive: "K:" },
  { root: String.raw`C:\Program Files\Java\jdk-21`, drive: "J:" },
  { root: String.raw`C:\work\repo\node_modules\tool`, drive: "T:" },
];

const DRIVE_ENV = {
  JAVA_HOME: String.raw`C:\Program Files\Java\jdk-21`,
  PATH: String.raw`c:\program files\java\JDK-21\bin;C:\Windows\System32`,
};

describe("windowsStepReadRoots (#4492)", () => {
  const ROOT = String.raw`C:\work\repo`;
  const repository = String.raw`C:\Users\dev\.m2\repository`;
  const supervisor = (mavenRepository?: string): WindowsStepSupervisor => ({
    acquire: (): never => {
      throw new Error("not acquired here");
    },
    readRoots: [String.raw`C:\jdk`],
    profile: String.raw`C:\Users\dev`,
    admitReadRoot: (directory) => directory,
    mavenRepository,
  });

  it("adds the person's Maven repository for Maven's launcher only", () => {
    for (const launcher of ["mvn.cmd", "MVN.CMD", "mvn.bat", "mvn"]) {
      expect(
        windowsStepReadRoots(`C:\\maven\\bin\\${launcher}`, ROOT, supervisor(repository)),
      ).toEqual([String.raw`C:\jdk`, repository]);
    }
    for (const other of [String.raw`C:\node\node.exe`, String.raw`C:\maven\bin\mvnDebug.cmd`]) {
      expect(windowsStepReadRoots(other, ROOT, supervisor(repository))).toEqual([]);
    }
  });

  it("adds nothing for a launcher the workspace itself holds", () => {
    expect(
      windowsStepReadRoots(String.raw`C:\work\repo\bin\mvn.cmd`, ROOT, supervisor(repository)),
    ).toEqual([]);
  });

  it("adds nothing when the person has no Maven repository", () => {
    expect(windowsStepReadRoots(String.raw`C:\maven\bin\mvn.cmd`, ROOT, supervisor())).toEqual([
      String.raw`C:\jdk`,
    ]);
  });

  it("names the repository inside a Maven argument through its drive letter", () => {
    const drives = [{ root: repository, drive: "L:" }];
    expect(throughWindowsStepDrives(`-Dmaven.repo.local.tail=${repository}`, drives)).toBe(
      "-Dmaven.repo.local.tail=L:\\",
    );
  });
});

describe("throughWindowsStepDrives", () => {
  it("replaces a granted root at a path boundary, the longest root first", () => {
    expect(throughWindowsStepDrives(String.raw`C:\work\repo\src\a.js`, DRIVES)).toBe(
      String.raw`K:\src\a.js`,
    );
    expect(throughWindowsStepDrives(String.raw`C:\work\repo\node_modules\tool\x`, DRIVES)).toBe(
      String.raw`T:\x`,
    );
    expect(throughWindowsStepDrives("C:/work/repo/src", DRIVES)).toBe("K:/src");
    expect(throughWindowsStepDrives(String.raw`C:\work\repo`, DRIVES)).toBe("K:\\");
    expect(throughWindowsStepDrives(String.raw`\\?\C:\work\repo\a`, DRIVES)).toBe(
      String.raw`\\?\K:\a`,
    );
  });

  it("leaves a sibling, a longer name, a drive-letter suffix and an unmapped path alone", () => {
    for (const value of [
      String.raw`C:\work\repo2\a`,
      String.raw`C:\work\repository`,
      String.raw`XC:\work\repo\a`,
      String.raw`D:\work\repo\a`,
      "",
      "plain text",
    ]) {
      expect(throughWindowsStepDrives(value, DRIVES)).toBe(value);
    }
    expect(throughWindowsStepDrives(String.raw`C:\work\repo\a`, [])).toBe(
      String.raw`C:\work\repo\a`,
    );
  });

  it("reads a granted root with a trailing separator as its directory", () => {
    const drives = [{ root: "D:\\tools\\", drive: "T:" }];
    expect(throughWindowsStepDrives(String.raw`D:\tools\bin\x.exe`, drives)).toBe(
      String.raw`T:\bin\x.exe`,
    );
    expect(throughWindowsStepDrives(String.raw`D:\tools`, drives)).toBe("T:\\");
  });

  it("ends a path at a list or redirection character, never inside a name", () => {
    expect(throughWindowsStepDrives(String.raw`-cp C:\work\repo,lib`, DRIVES)).toBe(
      String.raw`-cp K:\,lib`,
    );
    expect(throughWindowsStepDrives(String.raw`C:\work\repo>out`, DRIVES)).toBe("K:\\>out");
    expect(throughWindowsStepDrives(String.raw`C:\work\repo.bak\a`, DRIVES)).toBe(
      String.raw`C:\work\repo.bak\a`,
    );
    expect(throughWindowsStepDrives(String.raw`-IC:\work\repo\a`, DRIVES)).toBe(
      String.raw`-IC:\work\repo\a`,
    );
  });

  // #4492: the production step maps the raw Maven repository before the wrapper adds
  // a closing quote. The npm shim still needs its second escaping pass.
  it("maps a raw Maven tail and list before rendering each launch packet", () => {
    const repository = String.raw`C:\Users\dev\.m2\repository`;
    const drives = [{ root: repository, drive: "L:" }];
    const wrapped = (command: string): string => {
      const plan = planWindowsShellInvocation(
        command,
        ["-o", `-Dmaven.repo.local.tail=${repository}`, `-Dmaven.repo.local.tail=${repository},x`],
        TRUSTED_WINDOWS,
      );
      const frames = windowsStepFrames(
        {
          image: plan.command,
          args: plan.args,
          recoveryHandle: "0123456789abcdef0123456789abcdef",
          grants: [{ path: repository, access: "read", principal: "tree" }],
        },
        String.raw`C:\proj`,
        {},
        drives,
      );
      const grantsAt = 12 + frames.readUInt32LE(8);
      expect(frames.subarray(grantsAt).toString("utf8")).toContain(repository);
      return frames.subarray(0, grantsAt).toString("utf8");
    };
    const line = wrapped(String.raw`C:\maven\bin\mvn.cmd`);
    expect(line).not.toContain(repository);
    expect(line).toContain(String.raw`^"-Dmaven.repo.local.tail=L:\.^"`);
    expect(line).toContain(String.raw`-Dmaven.repo.local.tail=L:\^,x`);
    const shim = wrapped(String.raw`C:\proj\node_modules\.bin\tool.cmd`);
    expect(shim).not.toContain(repository);
    expect(shim).toContain(String.raw`-Dmaven.repo.local.tail=L:\.^^^"`);
  });

  it("keeps literal carets in native quoted arguments and environment values", () => {
    for (const value of [
      String.raw`"C:\work\repo^"`,
      String.raw`C:\work\repo^ (old)\bin`,
      String.raw`C:\work\repo^\bin`,
      String.raw`C:\work\repo^^x`,
      String.raw`C:\work\repo^`,
      String.raw`C:\work\repo^(x`,
    ]) {
      expect(throughWindowsStepDrives(value, DRIVES)).toBe(value);
    }
  });

  it("keeps a quoted root's closing quote: the root before a quote ends in a dot", () => {
    expect(throughWindowsStepDrives('"C:\\work\\repo"', DRIVES)).toBe('"K:\\."');
    expect(throughWindowsStepDrives("a C:\\work\\repo;C:\\work\\repo b", DRIVES)).toBe(
      "a K:\\;K:\\ b",
    );
  });
});

describe("WindowsStepResponses", () => {
  it("rejects LAUNCHED before the host authorizes START", () => {
    const responses = new WindowsStepResponses();
    responses.feed(LAUNCHED);
    expect(responses.answer()).toEqual({ kind: "malformed" });
  });

  it("reads frames split across chunks; the last complete one decides", () => {
    const responses = new WindowsStepResponses();
    responses.feed(PREPARED);
    expect(responses.authorizeStart()).toEqual(START_FRAME);
    expect(responses.authorizeStart()).toBeUndefined();
    const bytes = Buffer.concat([LAUNCHED, reaped(3, 0)]);
    responses.feed(bytes.subarray(0, 5));
    expect(responses.answer()).toEqual({ kind: "authorized" });
    responses.feed(bytes.subarray(5, 29));
    expect(responses.answer()).toEqual({ kind: "launched" });
    responses.feed(bytes.subarray(29));
    expect(responses.answer()).toEqual({ kind: "reaped", exitCode: 3, activeProcesses: 0 });
  });

  it("names a refusal and rejects another magic or an oversized payload", () => {
    const refusal = new WindowsStepResponses();
    refusal.feed(refused(8));
    expect(refusal.answer()).toEqual({ kind: "refused", code: 8 });
    const magic = new WindowsStepResponses();
    magic.feed(Buffer.concat([Buffer.from("KRX1"), Buffer.alloc(8)]));
    expect(magic.answer()).toEqual({ kind: "malformed" });
    const oversized = new WindowsStepResponses();
    const header = response(2, Buffer.alloc(0));
    header.writeUInt32LE(65, 8);
    oversized.feed(header);
    expect(oversized.answer()).toEqual({ kind: "malformed" });
  });

  it("rejects an empty-job claim without a valid lifetime and terminal boundary", () => {
    const wrongVersion = Buffer.from(LAUNCHED);
    wrongVersion.writeUInt16LE(2, 4);
    for (const { authorized, frames } of [
      { authorized: false, frames: [reaped(0)] },
      { authorized: true, frames: [wrongVersion, reaped(0)] },
      { authorized: true, frames: [LAUNCHED, reaped(0, 1)] },
      { authorized: true, frames: [LAUNCHED, reaped(0), Buffer.alloc(1)] },
    ]) {
      const responses = new WindowsStepResponses();
      if (authorized) {
        responses.feed(PREPARED);
        expect(responses.authorizeStart()).toEqual(START_FRAME);
      }
      frames.forEach((frame) => {
        responses.feed(frame);
      });
      expect(responses.answer()).toEqual({ kind: "malformed" });
    }
  });
});

interface SupervisedChild extends EventEmitter {
  stdout: PassThrough;
  stderr: PassThrough;
  stdio: (PassThrough | null)[];
  pid: number;
  killed: string[];
  kill: (signal?: string) => boolean;
}

function supervisedChild(): SupervisedChild {
  const child = new EventEmitter() as SupervisedChild;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdio = [null, child.stdout, child.stderr, new PassThrough(), new PassThrough()];
  child.pid = 4343;
  child.killed = [];
  child.kill = (signal?: string): boolean => {
    child.killed.push(signal ?? "SIGTERM");
    return true;
  };
  return child;
}

function control(child: SupervisedChild): PassThrough {
  const stream = child.stdio[3];
  if (stream === null || stream === undefined) throw new Error("no control stream");
  return stream;
}

function answers(child: SupervisedChild): PassThrough {
  const stream = child.stdio[4];
  if (stream === null || stream === undefined) throw new Error("no answer stream");
  return stream;
}

interface Harness {
  readonly deps: RunCommandDeps;
  readonly child: SupervisedChild;
  readonly spawned: { command: string; args: readonly string[]; options: SpawnOptions }[];
  readonly released: () => number;
  readonly refusals: readonly { readonly code: number; readonly launched: boolean }[];
  readonly acquired: readonly (readonly string[])[];
  readonly treeKills: () => number;
  readonly written: () => Buffer;
}

interface HarnessOptions {
  readonly stepNode?: WindowsStepNode | undefined;
  readonly commandRules?: RunCommandDeps["commandRules"];
  readonly resolveExecutable?: RunCommandDeps["resolveExecutable"];
  readonly windowsStepNodeProbe?: RunCommandDeps["windowsStepNodeProbe"];
  readonly admitReadRoot?: WindowsStepSupervisor["admitReadRoot"];
  readonly readRoots?: readonly string[];
  /** The supervisor's real profile folder; `null` for a host whose profile is unknown. */
  readonly profile?: string | null;
}

function harness(options: HarnessOptions = {}): Harness {
  const { info } = makeWorkspace();
  const child = supervisedChild();
  const spawned: Harness["spawned"] = [];
  const chunks: Buffer[] = [];
  control(child).on("data", (chunk: Buffer) => chunks.push(chunk));
  let released = 0;
  let treeKills = 0;
  const acquired: (readonly string[])[] = [];
  const refusals: { code: number; launched: boolean }[] = [];
  const supervisor: WindowsStepSupervisor = {
    acquire: (roots) => {
      acquired.push(roots);
      return {
        path: String.raw`C:\Temp\keiko-native-runtime-x\keiko-runtime-supervisor.exe`,
        drives: roots.map((root, index) => ({ root, drive: `${"KLMN".charAt(index)}:` })),
        release: (): void => {
          released++;
        },
        refused: (code, launched): void => {
          refusals.push({ code, launched });
        },
      };
    },
    readRoots: options.readRoots ?? [],
    profile: options.profile === null ? undefined : (options.profile ?? String.raw`C:\Users\dev`),
    admitReadRoot: options.admitReadRoot ?? ((directory): string => directory),
    ...(options.stepNode === undefined ? {} : { stepNode: options.stepNode }),
  };
  const deps: RunCommandDeps = {
    workspace: info,
    policy: { ...DEFAULT_SANDBOX_POLICY, network: "none", filesystem: "execution-root" },
    commandRules: options.commandRules ?? [{ executable: "node" }],
    spawn: (command, args, spawnOptions): ChildProcess => {
      spawned.push({ command, args: [...args], options: spawnOptions });
      return child as unknown as ChildProcess;
    },
    resolveExecutable:
      options.resolveExecutable ?? ((): string => String.raw`C:\tools\node\node.exe`),
    ...(options.windowsStepNodeProbe === undefined
      ? {}
      : { windowsStepNodeProbe: options.windowsStepNodeProbe }),
    processEnv: { PATH: String.raw`C:\tools\node`, SystemRoot: String.raw`C:\Windows` },
    now: () => 0,
    platform: "win32",
    killWindowsTree: () => {
      treeKills++;
      return "succeeded";
    },
    sandboxAvailability: {
      bubblewrap: false,
      unshare: false,
      seatbelt: false,
      docker: false,
      podman: false,
    },
    windowsStepSupervisor: supervisor,
  };
  return {
    deps,
    child,
    spawned,
    released: () => released,
    refusals,
    acquired,
    treeKills: () => treeKills,
    written: () => Buffer.concat(chunks),
  };
}

function input(signal: AbortSignal): Parameters<typeof runCommand>[0] {
  return { command: "node", args: ["-e", "x"], cwd: undefined, timeoutMs: undefined, signal };
}

function preparedSupervisor(h: Harness): WindowsStepSupervisor {
  const supervisor = h.deps.windowsStepSupervisor;
  if (supervisor === undefined) throw new Error("missing supervisor fixture");
  return {
    ...supervisor,
    prepare: () =>
      Promise.resolve({
        acquire: supervisor.acquire,
        discard: (): Promise<void> => Promise.resolve(),
      }),
  };
}

async function settled(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

const STEP_NODE_FOLDER = String.raw`C:\Program Files\Keiko\runtime\step-node`;

function recordingStepNode(): {
  readonly node: WindowsStepNode;
  readonly seen: WindowsStepNodeDecision[];
} {
  const seen: WindowsStepNodeDecision[] = [];
  return {
    seen,
    node: {
      directory: STEP_NODE_FOLDER,
      executable: `${STEP_NODE_FOLDER}\\node.exe`,
      record: (decision): void => {
        seen.push(decision);
      },
    },
  };
}

function launchText(h: Harness): string {
  return h.written().subarray(0, h.written().indexOf("KGG1")).toString("utf8");
}

function authorizeFixtureStep(h: Harness): void {
  const launchBytes = h.written().length;
  answers(h.child).write(PREPARED);
  expect(h.written().subarray(launchBytes)).toEqual(START_FRAME);
}

describe("Windows command scripts in the step launch packet", () => {
  const profile = String.raw`C:\Users\First Last`;
  const project = String.raw`${profile}\Project (A) [1] & ^pilot`;

  async function scriptLaunch(path: string, args: string[]): Promise<string> {
    const h = harness({
      profile,
      resolveExecutable: () => path,
      commandRules: [{ executable: "wrapper" }],
    });
    onTestFinished(() => {
      rmSync(h.deps.workspace.root, { recursive: true, force: true });
    });
    mkdirSync(join(h.deps.workspace.root, "run"));
    const files = workspaceFsOf(h.deps);
    const fs: WorkspaceFs = {
      ...files,
      // Preserve a physical directory for home custody while the injected supervisor receives
      // the simulated Windows grant and arguments.
      canonicalWorkspaceRoot: files.realPath,
      realPath: (entry) => (entry === h.deps.workspace.root ? project : files.realPath(entry)),
    };
    const run = runCommand(
      { ...input(new AbortController().signal), command: "wrapper", args, cwd: "run" },
      { ...h.deps, fs },
    );
    // If admission rejects before either stream is wired, await its rejection instead of
    // trying to use the fake child or leaving a rejected promise unobserved.
    const rejected = run.then(
      () => undefined,
      (error: unknown) => ({ error }),
    );
    await settled();
    if (h.spawned.length === 0) {
      const failure = await rejected;
      throw new Error("Windows script fixture did not reach its supervisor", {
        cause: failure?.error,
      });
    }
    const text = launchText(h);
    authorizeFixtureStep(h);
    answers(h.child).write(Buffer.concat([LAUNCHED, reaped(0)]));
    await settled();
    h.child.emit("close", 0, null);
    expect((await run).exitCode).toBe(0);
    expect(h.acquired[0]?.[0]).toBe(project);
    expect(h.written().subarray(h.written().indexOf("KGG1")).toString("utf8")).toContain(project);
    expect(text).toContain(String.raw`\System32\cmd.exe`);
    expect(text).not.toContain(profile);
    expect(text).not.toContain(String.raw`C:\Users\First^ Last`);
    return text;
  }

  it.each(["gradlew.bat", "mvnw.cmd"])(
    "maps a project under a spaced Windows profile before escaping %s",
    async (launcher) => {
      const file = String.raw`src\one (two) [3] & ^four\test.java`;
      const text = await scriptLaunch(`${project}\\${launcher}`, [
        `-Dinput=${project}\\${file}`,
        project,
      ]);
      const expected = buildWindowsShellInvocation(
        `K:\\${launcher}`,
        [`-Dinput=K:\\${file}`, String.raw`K:\.`],
        TRUSTED_WINDOWS,
      );
      expect(text).toContain(expected.args[3]);
    },
  );

  it("escapes the launcher once and keeps a sibling of the granted root", async () => {
    const launcher = "tool (a) [b] & ^c.cmd";
    const sibling = String.raw`C:\Tools2\file (x) [y] & ^z.txt`;
    const caret = String.raw`C:\Tools^ (old)\note.txt`;
    const spaced = String.raw`C:\Tools (old)\file.txt`;
    const text = await scriptLaunch(`C:\\Tools\\${launcher}`, [
      String.raw`C:\Tools\lib\file`,
      sibling,
      caret,
      spaced,
      `${project}\\src`,
    ]);
    const expected = buildWindowsShellInvocation(
      `L:\\${launcher}`,
      [String.raw`L:\lib\file`, sibling, caret, spaced, String.raw`K:\src`],
      TRUSTED_WINDOWS,
    );
    expect(text).toContain(expected.args[3]);
  });

  it("keeps punctuation inside raw Windows sibling names and maps explicit path lists", async () => {
    const siblings = [
      String.raw`C:\Tools,old\x`,
      String.raw`C:\Tools;old\x`,
      String.raw`C:\Tools'old\x`,
      String.raw`-Dinput=C:\Tools,old\x`,
      String.raw`-Dinput=C:\Tools;old\x`,
      String.raw`-Dinput=C:\Tools'old\x`,
    ];
    const text = await scriptLaunch(String.raw`C:\Tools\mvn.cmd`, [
      ...siblings,
      String.raw`C:\Tools;D:\libs`,
      String.raw`C:\Tools,C:\Tools\bin`,
      String.raw`-Dlist=C:\Tools,x`,
      String.raw`-Dmaven.repo.local.tail=C:\Tools,other`,
    ]);
    const expected = buildWindowsShellInvocation(
      String.raw`L:\mvn.cmd`,
      [
        ...siblings,
        String.raw`L:\;D:\libs`,
        String.raw`L:\,L:\bin`,
        String.raw`-Dlist=C:\Tools,x`,
        String.raw`-Dmaven.repo.local.tail=L:\,other`,
      ],
      TRUSTED_WINDOWS,
    );
    expect(text).toContain(expected.args[3]);
  });

  it("retains the verified cmd.exe image when a grant overlaps the system directory", async () => {
    const text = await scriptLaunch(String.raw`C:\Windows\wrapper.cmd`, []);
    const expected = buildWindowsShellInvocation(String.raw`L:\wrapper.cmd`, [], TRUSTED_WINDOWS);
    expect(text).toContain(expected.command);
    expect(text).not.toContain(String.raw`L:\System32\cmd.exe`);
    expect(text).toContain(expected.args[3]);
  });

  it("retains both npm shim parses when the mapped drive hides node_modules/.bin", async () => {
    const path = String.raw`C:\Tools (node)\node_modules\.bin\tool.cmd`;
    const text = await scriptLaunch(path, [`${project}\\a & ^b`]);
    const expected = buildWindowsShellInvocation(
      String.raw`C:\tools\node_modules\.bin\tool.cmd`,
      [String.raw`K:\a & ^b`],
      TRUSTED_WINDOWS,
    );
    expect(text).toContain(expected.args[3]?.replace(String.raw`C:\tools\node_modules\.bin`, "L:"));
  });
});

describe("Windows step start admission", () => {
  it("authorizes the suspended step once after a complete PREPARED frame", async () => {
    const h = harness();
    const run = runCommand(input(new AbortController().signal), h.deps);
    await settled();
    const launchBytes = h.written().length;
    try {
      expect(launchBytes).toBeGreaterThan(0);
      answers(h.child).write(PREPARED.subarray(0, 7));
      expect(h.written()).toHaveLength(launchBytes);
      answers(h.child).write(PREPARED.subarray(7));
      expect(h.written().subarray(launchBytes)).toEqual(START_FRAME);
      answers(h.child).write(Buffer.concat([LAUNCHED, reaped(3)]));
      expect(h.written().subarray(launchBytes)).toEqual(START_FRAME);
      h.child.emit("close", 0, null);
      await expect(run).resolves.toMatchObject({ exitCode: 3 });
    } finally {
      h.child.emit("close", 1, null);
      await run.catch(() => undefined);
    }
  });

  it("honors cancellation while PREPARED is still fragmented", async () => {
    const h = harness();
    const abort = new AbortController();
    const run = runCommand(input(abort.signal), h.deps);
    await settled();
    const launchBytes = h.written().length;
    answers(h.child).write(PREPARED.subarray(0, 7));
    abort.abort();
    answers(h.child).write(PREPARED.subarray(7));
    h.child.emit("close", 1, null);
    await expect(run).rejects.toBeInstanceOf(CommandCancelledError);
    expect(h.written().subarray(launchBytes)).toEqual(TERMINATE_FRAME);
  });

  it.each([undefined, 100])(
    "refuses START at the active execution deadline before its timer runs (custody %s)",
    async (custodyMs) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      let now = 0;
      const clock = vi.spyOn(globalThis.performance, "now").mockImplementation(() => now);
      const h = harness();
      const provision = preparedSupervisor(h);
      const run = runCommand(
        { ...input(new AbortController().signal), timeoutMs: 40 },
        {
          ...h.deps,
          windowsStepSupervisor: {
            ...provision,
            prepare: (signal) => {
              now = 25;
              return provision.prepare?.(signal) ?? Promise.reject(new Error("missing fixture"));
            },
          },
          ...(custodyMs === undefined ? {} : { windowsStepPreparationTimeoutMs: custodyMs }),
        },
      );
      try {
        await settled();
        expect(h.spawned).toHaveLength(1);
        const launchBytes = h.written().length;
        now = custodyMs === undefined ? 40 : 65;
        answers(h.child).write(PREPARED);
        h.child.emit("close", 1, null);
        await expect(run).rejects.toBeInstanceOf(CommandTimeoutError);
        expect(h.written().subarray(launchBytes)).toEqual(TERMINATE_FRAME);
      } finally {
        h.child.emit("close", 1, null);
        await run.catch(() => undefined);
        clock.mockRestore();
        vi.useRealTimers();
      }
    },
  );

  it("refuses START when the control stream closed after launch framing", async () => {
    const h = harness();
    const run = runCommand(input(new AbortController().signal), h.deps);
    await settled();
    const launchBytes = h.written().length;
    control(h.child).destroy();
    answers(h.child).write(PREPARED);
    answers(h.child).write(Buffer.concat([LAUNCHED, reaped(0)]));
    h.child.emit("close", 1, null);
    await expect(run).rejects.toThrow();
    expect(h.written()).toHaveLength(launchBytes);
  });

  it.each([LAUNCHED, LAUNCHED.subarray(0, 1), PREPARED])(
    "rejects bytes sent after PREPARED and before authorization (%j)",
    async (early) => {
      const h = harness();
      const run = runCommand(input(new AbortController().signal), h.deps);
      await settled();
      const launchBytes = h.written().length;
      answers(h.child).write(Buffer.concat([PREPARED, early]));
      h.child.emit("close", 1, null);
      await expect(run).rejects.toThrow();
      expect(h.written().subarray(launchBytes)).not.toEqual(START_FRAME);
    },
  );
});

describe("runCommand with the patched step Node.js (#4492)", () => {
  it("runs a command named node as the step Node.js, first on PATH through its drive", async () => {
    const { node, seen } = recordingStepNode();
    const h = harness({ stepNode: node });
    const run = runCommand(input(new AbortController().signal), h.deps);
    await settled();
    // The host's own node folder is not granted: the step runs the step Node.js alone.
    expect(h.acquired).toEqual([[realpathSync(h.deps.workspace.root), STEP_NODE_FOLDER]]);
    const launch = launchText(h);
    expect(launch).toContain(String.raw`L:\node.exe`);
    expect(launch).toContain(String.raw`L:\;C:\tools\node`);
    expect(seen).toEqual([
      {
        image: "step-node",
        npmLaunch: "not-npm",
        npmFallback: "none",
        pathPrefixed: true,
        placement: "applied",
      },
    ]);
    authorizeFixtureStep(h);
    answers(h.child).write(Buffer.concat([LAUNCHED, reaped(0)]));
    await settled();
    h.child.emit("close", 0, null);
    expect((await run).exitCode).toBe(0);
  });

  it("grants no optional JDK or Maven directory to npm test, even when re-admission would fail", async () => {
    const homes = [String.raw`C:\jdk`, String.raw`C:\maven`];
    const omitted = vi.fn();
    const h = harness({
      readRoots: homes,
      commandRules: [{ executable: "npm" }],
      resolveExecutable: () => String.raw`C:\tools\node\npm.cmd`,
      admitReadRoot: (root) => (homes.includes(root) ? undefined : root),
    });
    const supervisor = h.deps.windowsStepSupervisor;
    if (!supervisor) throw new Error("missing supervisor");
    const run = runCommand(
      { ...input(new AbortController().signal), command: "npm", args: ["test"] },
      { ...h.deps, windowsStepSupervisor: { ...supervisor, omittedToolchainRoots: omitted } },
    );
    void run.catch(() => undefined);
    await settled();
    expect(h.acquired).toEqual([[realpathSync(h.deps.workspace.root), String.raw`C:\tools\node`]]);
    expect(omitted).toHaveBeenCalledExactlyOnceWith(2);
    expect(h.spawned).toHaveLength(1);
    expect(h.spawned[0]?.command).toMatch(/keiko-runtime-supervisor\.exe$/u);
    authorizeFixtureStep(h);
    answers(h.child).end(Buffer.concat([LAUNCHED, reaped(0)]));
    await settled();
    h.child.emit("close", 0, null);
    expect(await run).toMatchObject({ exitCode: 0, attestation: { networkEnforced: true } });
  });

  it("starts npm through the step Node.js and the install's own npm-cli.js", async () => {
    const { node, seen } = recordingStepNode();
    const install = String.raw`C:\Program Files\nodejs`;
    const cli = `${install}\\node_modules\\npm\\bin\\npm-cli.js`;
    const h = harness({
      stepNode: node,
      commandRules: [{ executable: "npm" }],
      resolveExecutable: () => `${install}\\npm.cmd`,
      windowsStepNodeProbe: { isFile: (path) => path === cli, realPath: (path) => path },
    });
    const run = runCommand(
      { ...input(new AbortController().signal), command: "npm", args: ["test"] },
      h.deps,
    );
    await settled();
    expect(h.acquired).toEqual([[realpathSync(h.deps.workspace.root), install, STEP_NODE_FOLDER]]);
    const launch = launchText(h);
    expect(launch).toContain(String.raw`M:\node.exe`);
    expect(launch).toContain(String.raw`L:\node_modules\npm\bin\npm-cli.js`);
    expect(launch).not.toContain("cmd.exe");
    expect(seen).toEqual([
      {
        image: "step-node",
        npmLaunch: "step-node",
        npmFallback: "none",
        pathPrefixed: true,
        placement: "applied",
      },
    ]);
    authorizeFixtureStep(h);
    answers(h.child).write(Buffer.concat([LAUNCHED, reaped(0)]));
    await settled();
    h.child.emit("close", 0, null);
    expect((await run).exitCode).toBe(0);
  });

  it("changes nothing and records nothing when the runtime carries no step Node.js", async () => {
    const h = harness();
    const run = runCommand(input(new AbortController().signal), h.deps);
    await settled();
    expect(launchText(h)).toContain(String.raw`L:\node.exe`);
    expect(launchText(h)).not.toContain("step-node");
    expect(h.acquired).toEqual([[realpathSync(h.deps.workspace.root), String.raw`C:\tools\node`]]);
    authorizeFixtureStep(h);
    answers(h.child).write(Buffer.concat([LAUNCHED, reaped(0)]));
    await settled();
    h.child.emit("close", 0, null);
    expect((await run).exitCode).toBe(0);
  });

  it("records no launch decision for a step whose supervisor copy could not be acquired", async () => {
    const { node, seen } = recordingStepNode();
    const h = harness({ stepNode: node });
    const supervisor = h.deps.windowsStepSupervisor;
    if (supervisor === undefined) throw new Error("the harness carries a supervisor");
    const deps: RunCommandDeps = {
      ...h.deps,
      windowsStepSupervisor: {
        ...supervisor,
        acquire: (): never => {
          throw new CommandDeniedError("no free drive letter", "node");
        },
      },
    };
    await expect(runCommand(input(new AbortController().signal), deps)).rejects.toThrow(
      "no free drive letter",
    );
    expect(seen).toEqual([]);
  });
});

describe("runCommand on the windows-appcontainer backend (#4496)", () => {
  it.each(["async", "sync"] as const)(
    "keeps an in-budget %s step proof while the Windows supervisor still owns cleanup",
    async (mode) => {
      vi.useFakeTimers();
      const h = harness();
      const supervisor = h.deps.windowsStepSupervisor;
      if (supervisor === undefined) throw new Error("missing supervisor fixture");
      const abort = new AbortController();
      const onTerminated = vi.fn();
      const result = runCommand(
        { ...input(abort.signal), timeoutMs: 40, onTerminated },
        {
          ...h.deps,
          windowsStepSupervisor: mode === "async" ? preparedSupervisor(h) : supervisor,
        },
      ).catch((error: unknown) => error);
      try {
        await vi.advanceTimersByTimeAsync(30);
        authorizeFixtureStep(h);
        answers(h.child).write(Buffer.concat([LAUNCHED, reaped(3)]));
        const written = h.written().length;
        await vi.advanceTimersByTimeAsync(15);
        expect(h.written()).toHaveLength(written);
        expect(onTerminated).not.toHaveBeenCalled();
        expect(h.released()).toBe(0);
        abort.abort();
        h.child.emit("close", 0, null);
        expect(await result).toMatchObject({ exitCode: 3, timedOut: false });
        expect(h.released()).toBe(1);
      } finally {
        abort.abort();
        h.child.emit("close", 0, null);
        vi.useRealTimers();
      }
    },
  );

  it("bounds stalled supervisor cleanup separately and returns the proven step exit", async () => {
    vi.useFakeTimers();
    const h = harness();
    const abort = new AbortController();
    const onTerminated = vi.fn();
    const result = runCommand(
      { ...input(abort.signal), timeoutMs: 40, onTerminated },
      {
        ...h.deps,
        windowsStepSupervisor: preparedSupervisor(h),
      },
    );
    try {
      await vi.advanceTimersByTimeAsync(30);
      authorizeFixtureStep(h);
      answers(h.child).write(Buffer.concat([LAUNCHED, reaped(0)]));
      await vi.advanceTimersByTimeAsync(29_999);
      expect(onTerminated).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(onTerminated).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          reason: "supervisor-cleanup",
          windowsTreeKill: "succeeded",
        }),
      );
      expect(h.released()).toBe(0);
      h.child.emit("close", null, "SIGTERM");
      await expect(result).resolves.toMatchObject({ exitCode: 0, signal: null, timedOut: false });
      expect(h.treeKills()).toBe(1);
      expect(h.released()).toBe(1);
    } finally {
      abort.abort();
      h.child.emit("close", 0, null);
      await result.catch(() => undefined);
      vi.useRealTimers();
    }
  });

  it.each([
    { end: "stop", cleanup: "close" },
    { end: "stop", cleanup: "stalled" },
    { end: "timeout", cleanup: "close" },
    { end: "timeout", cleanup: "stalled" },
  ] as const)(
    "waits for $cleanup supervisor cleanup after an empty-job proof and keeps the original $end",
    async ({ end, cleanup }) => {
      vi.useFakeTimers();
      const h = harness();
      const abort = new AbortController();
      const onTerminated = vi.fn();
      const result = runCommand(
        { ...input(abort.signal), timeoutMs: 40, onTerminated },
        {
          ...h.deps,
          policy: { ...h.deps.policy, terminationGraceMs: 100 },
          windowsStepSupervisor: preparedSupervisor(h),
        },
      ).catch((error: unknown) => error);
      try {
        await vi.advanceTimersByTimeAsync(0);
        authorizeFixtureStep(h);
        answers(h.child).write(LAUNCHED);
        const written = h.written().length;
        if (end === "stop") abort.abort();
        else await vi.advanceTimersByTimeAsync(40);
        expect(h.written().subarray(written)).toEqual(TERMINATE_FRAME);
        expect(onTerminated).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ reason: end === "stop" ? "abort" : "timeout" }),
        );

        answers(h.child).write(reaped(0));
        await vi.advanceTimersByTimeAsync(29_999);
        expect(h.treeKills()).toBe(0);
        expect(h.released()).toBe(0);
        if (cleanup === "stalled") await vi.advanceTimersByTimeAsync(2);
        const signal = cleanup === "stalled" ? "SIGKILL" : null;
        h.child.emit("close", null, signal);
        await vi.advanceTimersByTimeAsync(2);
        expect(h.treeKills()).toBe(cleanup === "stalled" ? 1 : 0);
        expect(await result).toBeInstanceOf(
          end === "stop" ? CommandCancelledError : CommandTimeoutError,
        );
        expect(h.released()).toBe(1);
      } finally {
        abort.abort();
        h.child.emit("close", 0, null);
        await result;
        vi.useRealTimers();
      }
    },
  );

  it.each([
    { name: "active processes", answer: reaped(0, 1) },
    { name: "trailing bytes", answer: Buffer.concat([reaped(0), Buffer.alloc(1)]) },
  ])("keeps the short Stop escalation when a terminal proof reports $name", async ({ answer }) => {
    vi.useFakeTimers();
    const h = harness();
    const abort = new AbortController();
    const result = runCommand(input(abort.signal), {
      ...h.deps,
      policy: { ...h.deps.policy, terminationGraceMs: 100 },
    }).catch((error: unknown) => error);
    try {
      authorizeFixtureStep(h);
      answers(h.child).write(LAUNCHED);
      abort.abort();
      answers(h.child).write(answer);
      await vi.advanceTimersByTimeAsync(99);
      expect(h.treeKills()).toBe(0);
      await vi.advanceTimersByTimeAsync(2);
      expect(h.treeKills()).toBe(1);
      h.child.emit("close", null, "SIGKILL");
      expect(await result).toBeInstanceOf(CommandCancelledError);
    } finally {
      abort.abort();
      h.child.emit("close", 0, null);
      await result;
      vi.useRealTimers();
    }
  });

  it.each([
    { end: "stop", invalidatedAt: 25, beforeEscalation: 74 },
    { end: "timeout", invalidatedAt: 200, beforeEscalation: 0 },
  ] as const)(
    "restores the original $end escalation when later bytes invalidate the empty-job proof",
    async ({ end, invalidatedAt, beforeEscalation }) => {
      vi.useFakeTimers();
      const h = harness();
      const abort = new AbortController();
      const result = runCommand(
        { ...input(abort.signal), timeoutMs: 40 },
        {
          ...h.deps,
          policy: { ...h.deps.policy, terminationGraceMs: 100 },
        },
      ).catch((error: unknown) => error);
      try {
        authorizeFixtureStep(h);
        answers(h.child).write(LAUNCHED);
        if (end === "stop") abort.abort();
        else await vi.advanceTimersByTimeAsync(40);
        answers(h.child).write(reaped(0));
        await vi.advanceTimersByTimeAsync(invalidatedAt);
        expect(h.treeKills()).toBe(0);
        answers(h.child).write(Buffer.alloc(1));
        await vi.advanceTimersByTimeAsync(beforeEscalation);
        expect(h.treeKills()).toBe(0);
        await vi.advanceTimersByTimeAsync(3);
        expect(h.treeKills()).toBe(1);
        h.child.emit("close", null, "SIGKILL");
        expect(await result).toBeInstanceOf(
          end === "stop" ? CommandCancelledError : CommandTimeoutError,
        );
      } finally {
        abort.abort();
        h.child.emit("close", 0, null);
        await result;
        vi.useRealTimers();
      }
    },
  );

  it("does not promote a proof received after the Windows step's deadline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let now = 0;
    const clock = vi.spyOn(globalThis.performance, "now").mockImplementation(() => now);
    const h = harness();
    const abort = new AbortController();
    const result = runCommand(
      { ...input(abort.signal), timeoutMs: 40 },
      {
        ...h.deps,
        windowsStepSupervisor: preparedSupervisor(h),
      },
    ).catch((error: unknown) => error);
    try {
      await settled();
      authorizeFixtureStep(h);
      now = 41;
      answers(h.child).write(Buffer.concat([LAUNCHED, reaped(0)]));
      h.child.emit("close", 0, null);
      expect(await result).toBeInstanceOf(CommandTimeoutError);
      expect(h.released()).toBe(1);
    } finally {
      abort.abort();
      h.child.emit("close", 0, null);
      clock.mockRestore();
      vi.useRealTimers();
    }
  });

  it("keeps the fixed metadata probe's work timer separate from its bounded Windows custody", async () => {
    vi.useFakeTimers();
    const h = harness();
    const supervisor = preparedSupervisor(h);
    const prepare = supervisor.prepare;
    if (prepare === undefined) throw new Error("missing preparation");
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const abort = new AbortController();
    const result = runCommand(
      { ...input(abort.signal), timeoutMs: 15 },
      {
        ...h.deps,
        windowsStepPreparationTimeoutMs: 100,
        windowsStepSupervisor: {
          ...supervisor,
          prepare: async (signal) => {
            await pending;
            return prepare(signal);
          },
        },
      },
    );
    try {
      await vi.advanceTimersByTimeAsync(74);
      expect(h.spawned).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      finish();
      await vi.advanceTimersByTimeAsync(14);
      expect(h.spawned).toHaveLength(1);
      authorizeFixtureStep(h);
      answers(h.child).write(Buffer.concat([LAUNCHED, reaped(0)]));
      await vi.advanceTimersByTimeAsync(20);
      h.child.emit("close", 0, null);
      await expect(result).resolves.toMatchObject({ exitCode: 0, timedOut: false });
    } finally {
      abort.abort();
      finish();
      h.child.emit("close", 0, null);
      await result.catch(() => undefined);
      vi.useRealTimers();
    }
  });

  it.each([undefined, 80])(
    "ends pending Windows supervisor custody within its active limit (%s)",
    async (preparationLimit) => {
      vi.useFakeTimers();
      const h = harness();
      const supervisor = h.deps.windowsStepSupervisor;
      if (supervisor === undefined) throw new Error("missing supervisor fixture");
      const abort = new AbortController();
      let armed: AbortSignal | undefined;
      let discarded = 0;
      const copy = {
        acquire: supervisor.acquire,
        discard: (): Promise<void> => {
          discarded++;
          return Promise.resolve();
        },
      };
      let finish!: (prepared: typeof copy) => void;
      const pending = new Promise<typeof copy>((resolve) => {
        finish = resolve;
      });
      const result = runCommand(
        { ...input(abort.signal), timeoutMs: 40 },
        {
          ...h.deps,
          windowsStepPreparationTimeoutMs: preparationLimit,
          windowsStepSupervisor: {
            ...supervisor,
            prepare: (signal) => {
              armed = signal;
              return pending;
            },
          },
        },
      ).catch((error: unknown) => error);
      try {
        const activeLimit = preparationLimit ?? 40;
        await vi.advanceTimersByTimeAsync(activeLimit - 1);
        expect(armed?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(armed?.aborted).toBe(true);
        expect(abort.signal.aborted).toBe(false);
        finish(copy);
        const error = await result;
        expect(error).toBeInstanceOf(CommandTimeoutError);
        expect(error).toMatchObject({ timeoutMs: activeLimit });
        expect(h.spawned).toEqual([]);
        expect(discarded).toBe(1);
      } finally {
        abort.abort();
        finish(copy);
        vi.useRealTimers();
      }
    },
  );

  it("keeps a Windows step unspawned while custody waits and releases a late cancelled copy", async () => {
    const h = harness();
    const supervisor = h.deps.windowsStepSupervisor;
    if (supervisor === undefined) throw new Error("missing supervisor fixture");
    let discarded = 0;
    let signal: AbortSignal | undefined;
    const copy = {
      acquire: supervisor.acquire,
      discard: (): Promise<void> => {
        discarded++;
        return Promise.resolve();
      },
    };
    let finish!: (value: typeof copy) => void;
    const preparing = new Promise<typeof copy>((resolve) => {
      finish = resolve;
    });
    const asynchronousSupervisor = {
      ...supervisor,
      prepare: (startupSignal: AbortSignal): typeof preparing => {
        signal = startupSignal;
        return preparing;
      },
    };
    const abort = new AbortController();
    const run = runCommand(input(abort.signal), {
      ...h.deps,
      windowsStepSupervisor: asynchronousSupervisor,
    });
    const refusal = run.catch((error: unknown) => error);
    try {
      await settled();
      expect(h.spawned).toEqual([]);
      expect(signal?.aborted).toBe(false);
    } finally {
      abort.abort();
      finish(copy);
      if (h.spawned.length > 0) h.child.emit("close", 0, null);
    }
    expect(signal?.aborted).toBe(true);
    expect(await refusal).toBeInstanceOf(CommandCancelledError);
    expect(h.acquired).toEqual([]);
    expect(h.spawned).toEqual([]);
    expect(discarded).toBe(1);
  });

  it("resolves current toolchain grants after Windows custody completes", async () => {
    let executable = String.raw`C:\initial\node.exe`;
    const h = harness({ resolveExecutable: () => executable });
    const supervisor = h.deps.windowsStepSupervisor;
    if (supervisor === undefined) throw new Error("missing supervisor fixture");
    let finish!: () => void;
    const preparing = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const run = runCommand(input(new AbortController().signal), {
      ...h.deps,
      windowsStepSupervisor: {
        ...supervisor,
        prepare: async () => {
          await preparing;
          return { acquire: supervisor.acquire, discard: (): Promise<void> => Promise.resolve() };
        },
      },
    });
    executable = String.raw`C:\current\node.exe`;
    finish();
    await settled();
    expect(h.acquired).toEqual([[realpathSync(h.deps.workspace.root), String.raw`C:\current`]]);
    expect(h.spawned).toHaveLength(1);
    authorizeFixtureStep(h);
    answers(h.child).write(Buffer.concat([LAUNCHED, reaped(0)]));
    await settled();
    h.child.emit("close", 0, null);
    await expect(run).resolves.toMatchObject({ exitCode: 0 });
    expect(h.released()).toBe(1);
  });

  it.each(["stop", "wall-time"] as const)(
    "prepares one Windows copy after receiving the slot, then releases it when %s interrupts custody",
    async (end) => {
      vi.useFakeTimers();
      const h = harness();
      const supervisor = h.deps.windowsStepSupervisor;
      if (supervisor === undefined) throw new Error("missing supervisor fixture");
      let prepareCount = 0;
      let discardCount = 0;
      let releaseCount = 0;
      let slotGranted = false;
      let freshSignal: AbortSignal | undefined;
      let finish!: () => void;
      const preparing = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const abort = new AbortController();
      const run = runCommand(
        { ...input(abort.signal), timeoutMs: 40 },
        {
          ...h.deps,
          killWindowsTree: undefined,
          windowsTerminationCapacity: {
            reserve: () => undefined,
            acquire: () =>
              new Promise((resolve) => {
                setTimeout(() => {
                  slotGranted = true;
                  resolve({
                    kill: () => "succeeded",
                    release: (): void => {
                      releaseCount++;
                    },
                  });
                }, 25);
              }),
          },
          windowsStepSupervisor: {
            ...supervisor,
            prepare: async (signal) => {
              prepareCount++;
              freshSignal = signal;
              if (slotGranted) await preparing;
              return {
                acquire: supervisor.acquire,
                discard: (): Promise<void> => {
                  discardCount++;
                  return Promise.resolve();
                },
              };
            },
          },
        },
      );
      const refusal = run.catch((error: unknown) => error);
      try {
        await vi.advanceTimersByTimeAsync(24);
        expect(prepareCount).toBe(0);
        await vi.advanceTimersByTimeAsync(1);
        expect(prepareCount).toBe(1);
        expect(h.released()).toBe(0);
        if (end === "stop") abort.abort();
        else {
          await vi.advanceTimersByTimeAsync(14);
          expect(freshSignal?.aborted).toBe(false);
          await vi.advanceTimersByTimeAsync(1);
          expect(freshSignal?.aborted).toBe(true);
        }
        finish();
        expect(await refusal).toBeInstanceOf(
          end === "stop" ? CommandCancelledError : CommandTimeoutError,
        );
        expect(h.spawned).toEqual([]);
        expect(discardCount).toBe(1);
        expect(releaseCount).toBe(1);
      } finally {
        abort.abort();
        finish();
        vi.useRealTimers();
      }
    },
  );

  it("runs a Windows child with only the wall-time remaining after custody", async () => {
    vi.useFakeTimers();
    const h = harness();
    const supervisor = h.deps.windowsStepSupervisor;
    if (supervisor === undefined) throw new Error("missing supervisor fixture");
    let finish!: () => void;
    const custody = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const abort = new AbortController();
    const result = runCommand(
      { ...input(abort.signal), timeoutMs: 40 },
      {
        ...h.deps,
        windowsStepSupervisor: {
          ...supervisor,
          prepare: async () => {
            await custody;
            return { acquire: supervisor.acquire, discard: (): Promise<void> => Promise.resolve() };
          },
        },
      },
    ).catch((error: unknown) => error);
    try {
      await vi.advanceTimersByTimeAsync(25);
      finish();
      await vi.advanceTimersByTimeAsync(14);
      expect(h.spawned).toHaveLength(1);
      const before = h.written().length;
      await vi.advanceTimersByTimeAsync(1);
      expect(
        h
          .written()
          .subarray(before, before + 4)
          .toString("ascii"),
      ).toBe("KRC1");
      h.child.emit("close", 0, null);
      const error = await result;
      expect(error).toBeInstanceOf(CommandTimeoutError);
      expect(error).toMatchObject({ timeoutMs: 40 });
      expect(h.released()).toBe(1);
    } finally {
      abort.abort();
      finish();
      if (h.spawned.length > 0) h.child.emit("close", 0, null);
      vi.useRealTimers();
    }
  });

  it("reaps a Windows supervisor without launching its step when CreateProcess exhausts the deadline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let now = 0;
    const clock = vi.spyOn(globalThis.performance, "now").mockImplementation(() => now);
    const h = harness();
    const supervisor = h.deps.windowsStepSupervisor;
    if (supervisor === undefined) throw new Error("missing supervisor fixture");
    const abort = new AbortController();
    const onSpawn = vi.fn();
    const result = runCommand(
      { ...input(abort.signal), timeoutMs: 40, onSpawn },
      {
        ...h.deps,
        spawn: (...args) => {
          now = 40;
          return h.deps.spawn(...args);
        },
        windowsStepSupervisor: {
          ...supervisor,
          prepare: () =>
            Promise.resolve({
              acquire: supervisor.acquire,
              discard: (): Promise<void> => Promise.resolve(),
            }),
        },
      },
    ).catch((error: unknown) => error);
    try {
      await settled();
      expect(h.spawned).toHaveLength(1);
      expect(h.written()).toHaveLength(0);
      expect(control(h.child).writableEnded).toBe(true);
      expect(onSpawn).not.toHaveBeenCalled();
      expect(h.released()).toBe(0);
      h.child.emit("close", 0, null);
      expect(await result).toBeInstanceOf(CommandTimeoutError);
      expect(h.released()).toBe(1);
    } finally {
      abort.abort();
      h.child.emit("close", 0, null);
      clock.mockRestore();
      vi.useRealTimers();
    }
  });

  it("keeps a completed Windows step successful when its cleanup crosses the deadline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let now = 0;
    const clock = vi.spyOn(globalThis.performance, "now").mockImplementation(() => now);
    const h = harness();
    const supervisor = h.deps.windowsStepSupervisor;
    if (supervisor === undefined) throw new Error("missing supervisor fixture");
    const abort = new AbortController();
    const result = runCommand(
      { ...input(abort.signal), timeoutMs: 40 },
      {
        ...h.deps,
        windowsStepSupervisor: {
          ...supervisor,
          prepare: () =>
            Promise.resolve({
              acquire: (roots): WindowsStepSupervisorCopy => {
                const copy = supervisor.acquire(roots);
                return {
                  ...copy,
                  release: (): void => {
                    now = 45;
                    copy.release();
                  },
                };
              },
              discard: (): Promise<void> => Promise.resolve(),
            }),
        },
      },
    );
    try {
      await settled();
      authorizeFixtureStep(h);
      answers(h.child).write(Buffer.concat([LAUNCHED, reaped(0)]));
      now = 39;
      h.child.emit("close", 0, null);
      await expect(result).resolves.toMatchObject({ exitCode: 0 });
      expect(now).toBe(45);
      expect(h.released()).toBe(1);
    } finally {
      abort.abort();
      h.child.emit("close", 0, null);
      clock.mockRestore();
      vi.useRealTimers();
    }
  });

  it("frames the step to the supervisor and reports the exit code it reaped", async () => {
    const h = harness();
    const run = runCommand(input(new AbortController().signal), h.deps);
    await settled();
    expect(h.spawned).toHaveLength(1);
    expect(h.spawned[0]?.args).toEqual(["--step-supervised-v2"]);
    expect(h.spawned[0]?.options.stdio).toEqual(["pipe", "pipe", "pipe", "pipe", "pipe"]);
    expect(h.written().subarray(0, 4).toString("ascii")).toBe("KRP1");
    expect(h.written().includes(Buffer.from("KGG1"))).toBe(true);
    expect(h.acquired).toEqual([[realpathSync(h.deps.workspace.root), String.raw`C:\tools\node`]]);
    const launch = h.written().subarray(0, h.written().indexOf("KGG1")).toString("utf8");
    expect(launch).toContain(String.raw`L:\node.exe`);
    expect(launch).not.toContain(String.raw`C:\tools\node`);
    authorizeFixtureStep(h);
    answers(h.child).write(Buffer.concat([LAUNCHED, reaped(3)]));
    await settled();
    h.child.emit("close", 0, null);
    const result = await run;
    expect(result.exitCode).toBe(3);
    expect(result.attestation).toEqual({
      backend: "windows-appcontainer",
      networkEnforced: true,
      filesystemEnforced: true,
      platform: "win32",
    });
    expect(h.released()).toBe(1);
  });

  // #4496: the executable's own folder passes the supervisor's admission like the named homes, and
  // the grant names the real folder it answers (a long name for a short one, a junction resolved).
  it("grants the executable's toolchain folder by the real path the supervisor admits", async () => {
    const asked: string[] = [];
    const h = harness({
      admitReadRoot: (directory) => {
        asked.push(directory);
        return String.raw`C:\Program Files\nodejs`;
      },
    });
    const run = runCommand(input(new AbortController().signal), h.deps);
    await settled();
    expect(asked).toEqual([String.raw`C:\tools\node`]);
    expect(h.acquired).toEqual([
      [realpathSync(h.deps.workspace.root), String.raw`C:\Program Files\nodejs`],
    ]);
    authorizeFixtureStep(h);
    answers(h.child).write(Buffer.concat([LAUNCHED, reaped(0)]));
    await settled();
    h.child.emit("close", 0, null);
    expect((await run).exitCode).toBe(0);
  });

  it("refuses a step whose toolchain folder the supervisor does not admit, before any launch", async () => {
    const h = harness({ admitReadRoot: () => undefined });
    await expect(runCommand(input(new AbortController().signal), h.deps)).rejects.toThrow(
      /toolchain folder is a whole drive, holds or sits in the Maven user folder or a credential store/u,
    );
    expect(h.acquired).toEqual([]);
    expect(h.spawned).toEqual([]);
  });

  // Earlier checks of the working directory already fail closed on an unresolvable root; the step's
  // own resolution refuses as well instead of granting the lexical spelling.
  it("refuses an execution root that has no real path instead of granting its spelling", () => {
    const fs = workspaceFsOf(harness().deps);
    const unresolvable: WorkspaceFs = {
      ...fs,
      realPath: () => {
        throw new Error("the root has no real path");
      },
    };
    expect(() => windowsExecutionRoot(unresolvable, String.raw`C:\work\repo`, "node")).toThrow(
      /execution root cannot be resolved/u,
    );
    expect(
      windowsExecutionRoot({ ...fs, realPath: () => String.raw`C:\real\repo` }, "x", "node"),
    ).toBe(String.raw`C:\real\repo`);
  });

  it("admits Maven homes again before every Maven step, and refuses the step when one changed", async () => {
    const jdk = String.raw`C:\tools\jdk`;
    const admitted: string[] = [];
    let jdkChanged = false;
    const h = harness({
      readRoots: [jdk],
      commandRules: [{ executable: "mvn" }],
      resolveExecutable: () => String.raw`C:\apache\bin\mvn.cmd`,
      admitReadRoot: (directory) => {
        admitted.push(directory);
        return directory === jdk && jdkChanged ? undefined : directory;
      },
    });
    const request = { ...input(new AbortController().signal), command: "mvn", args: ["test"] };
    const run = runCommand(request, h.deps);
    await settled();
    expect(admitted).toContain(jdk);
    expect(h.acquired.at(-1)).toContain(jdk);
    authorizeFixtureStep(h);
    answers(h.child).write(Buffer.concat([LAUNCHED, reaped(0)]));
    await settled();
    h.child.emit("close", 0, null);
    expect((await run).exitCode).toBe(0);
    jdkChanged = true;
    const launches = h.acquired.length;
    await expect(runCommand(request, h.deps)).rejects.toThrow(
      /toolchain home granted to this run is no longer admitted/u,
    );
    expect(h.acquired).toHaveLength(launches);
  });

  it("refuses every step on a host whose profile folder is unknown, before any launch", async () => {
    const h = harness({ profile: null });
    await expect(runCommand(input(new AbortController().signal), h.deps)).rejects.toThrow(
      /user profile folder is unknown/u,
    );
    expect(h.acquired).toEqual([]);
    expect(h.spawned).toEqual([]);
  });

  // #4492: the supervisor resolves the user's LocalAppData for its per-user lock; Windows expands
  // that folder through the process's USERPROFILE, so the step's home there refused every step with
  // refusal 12. The step's environment travels in the launch frame, never in the supervisor's own.
  it("starts the supervisor with an empty environment and frames the step's home", async () => {
    const h = harness();
    const run = runCommand(input(new AbortController().signal), h.deps);
    await settled();
    expect(h.spawned[0]?.options.env).toEqual({});
    const launch = h.written().subarray(0, h.written().indexOf("KGG1")).toString("utf8");
    expect(launch).toContain("USERPROFILE");
    expect(launch).toContain("TEMP");
    expect(launch).toContain(".keiko-home-");
    authorizeFixtureStep(h);
    answers(h.child).write(Buffer.concat([LAUNCHED, reaped(0)]));
    await settled();
    h.child.emit("close", 0, null);
    expect((await run).exitCode).toBe(0);
    expect(h.refusals).toEqual([]);
  });

  it.each([
    [8, /required folder access/u],
    [20, /the step was stopped before it could start/u],
  ])("refuses a step the supervisor refused, naming the closed reason %i", async (code, words) => {
    const h = harness();
    const run = runCommand(input(new AbortController().signal), h.deps);
    await settled();
    answers(h.child).write(refused(code));
    await settled();
    h.child.emit("close", 1, null);
    await expect(run).rejects.toThrow(words);
    await expect(run).rejects.toBeInstanceOf(CommandDeniedError);
    expect(h.refusals).toEqual([{ code, launched: false }]);
    expect(h.released()).toBe(1);
  });

  it("never calls an error after the launch a refusal: the step ran", async () => {
    const h = harness();
    const run = runCommand(input(new AbortController().signal), h.deps);
    await settled();
    authorizeFixtureStep(h);
    answers(h.child).write(Buffer.concat([LAUNCHED, refused(10)]));
    await settled();
    h.child.emit("close", 1, null);
    await expect(run).rejects.toThrow(/failed after the step started \(10\)/u);
    await expect(run).rejects.not.toBeInstanceOf(CommandDeniedError);
    expect(h.refusals).toEqual([{ code: 10, launched: true }]);
    expect(h.released()).toBe(1);
  });

  it("never authorizes host execution after the supervisor started, even with clean empty EOF", async () => {
    const h = harness();
    const run = runCommand(input(new AbortController().signal), h.deps);
    h.child.emit("spawn");
    answers(h.child).end();
    await settled();
    h.child.emit("close", 1, null);
    await expect(run).rejects.toBeInstanceOf(CommandDeniedError);
    await expect(run).rejects.toThrow(/^isolation unavailable:/u);
    await expect(run).rejects.toMatchObject({ name: "CommandDeniedError" });
    expect(h.refusals).toEqual([{ code: 0, launched: false }]);
    expect(h.released()).toBe(1);
  });

  it.each(["fragment", "error", "incomplete", "success"])(
    "does not infer a stopped supervisor from an invalid reply (%s)",
    async (kind) => {
      const h = harness();
      const run = runCommand(input(new AbortController().signal), h.deps);
      h.child.emit("spawn");
      const reply = answers(h.child);
      if (kind === "fragment") reply.write(PREPARED.subarray(0, 7));
      if (kind === "error") reply.emit("error", new Error("pipe error"));
      if (kind !== "incomplete") reply.end();
      await settled();
      h.child.emit("close", kind === "success" ? 0 : 1, null);
      await expect(run).rejects.not.toMatchObject({ name: "WindowsStepUnavailableError" });
      expect(h.released()).toBe(1);
    },
  );

  it.each([
    [2, /Job Object/u],
    [8, /required folder access/u],
    [14, /AppContainer profile/u],
    [18, /signed-in desktop session/u],
  ] as const)(
    "identifies a complete Windows setup refusal %i before PREPARED",
    async (code, cause) => {
      const h = harness();
      const run = runCommand(input(new AbortController().signal), h.deps);
      h.child.emit("spawn");
      answers(h.child).end(refused(code));
      await settled();
      h.child.emit("close", 1, null);
      await expect(run).rejects.toMatchObject({ name: "CommandDeniedError" });
      await expect(run).rejects.toThrow(cause);
      expect(h.refusals).toEqual([{ code, launched: false }]);
      expect(h.released()).toBe(1);
    },
  );

  it("requires the exact protocol marker on a setup refusal", async () => {
    const h = harness();
    const run = runCommand(input(new AbortController().signal), h.deps);
    h.child.emit("spawn");
    const invalid = refused(2);
    invalid.writeUInt8(0xcb, 0);
    answers(h.child).end(invalid);
    await settled();
    h.child.emit("close", 1, null);
    await expect(run).rejects.not.toBeInstanceOf(CommandDeniedError);
    expect(h.refusals).toEqual([]);
    expect(h.released()).toBe(1);
  });

  it.each(["prepared", "pipe-error", "open", "success", "wrong-exit"])(
    "keeps incomplete or contradictory setup evidence closed (%s)",
    async (variant) => {
      const h = harness();
      const run = runCommand(input(new AbortController().signal), h.deps);
      h.child.emit("spawn");
      const reply = answers(h.child);
      if (variant === "pipe-error") reply.emit("error", new Error("pipe failure"));
      reply.write(variant === "prepared" ? Buffer.concat([PREPARED, refused(2)]) : refused(2));
      if (variant !== "open") reply.end();
      await settled();
      const exit = variant === "success" ? 0 : variant === "wrong-exit" ? 2 : 1;
      h.child.emit("close", exit, null);
      await expect(run).rejects.toMatchObject({ name: "CommandDeniedError" });
      expect(h.released()).toBe(1);
    },
  );

  it.each([
    [0, false],
    [1, false],
    [3, false],
    [4, false],
    [5, false],
    [6, false],
    [7, false],
    [9, false],
    [10, false],
    [11, false],
    [12, false],
    [13, false],
    [15, false],
    [16, false],
    [17, false],
    [19, false],
    [20, false],
    [99, false],
    [2, true],
    [3, true],
    [8, true],
    [14, true],
    [18, true],
  ] as const)(
    "keeps protected, unknown or ambiguous supervisor refusal %i terminal (authorized %s)",
    async (code, authorized) => {
      const h = harness();
      const run = runCommand(input(new AbortController().signal), h.deps);
      h.child.emit("spawn");
      if (authorized) authorizeFixtureStep(h);
      answers(h.child).end(refused(code));
      await settled();
      h.child.emit("close", 1, null);
      await expect(run).rejects.toMatchObject({ name: "CommandDeniedError" });
      expect(h.refusals).toEqual([{ code, launched: false }]);
      expect(h.released()).toBe(1);
    },
  );

  it("never infers that the command did not run once START was sent", async () => {
    const h = harness();
    const run = runCommand(input(new AbortController().signal), h.deps);
    await settled();
    authorizeFixtureStep(h);
    h.child.emit("close", 1, null);
    await expect(run).rejects.not.toBeInstanceOf(CommandDeniedError);
    await expect(run).rejects.toThrow(/without reporting the step's exit/u);
    expect(h.refusals).toEqual([]);
  });

  it("fails a supervisor that ended without reporting the step", async () => {
    const h = harness();
    const run = runCommand(input(new AbortController().signal), h.deps);
    await settled();
    h.child.emit("close", 1, null);
    await expect(run).rejects.toThrow(/without reporting the step's exit/u);
  });

  it("survives a failing answer pipe; the supervisor's answer still decides", async () => {
    const h = harness();
    const run = runCommand(input(new AbortController().signal), h.deps);
    await settled();
    answers(h.child).emit("error", Object.assign(new Error("read ENOTCONN"), { code: "ENOTCONN" }));
    authorizeFixtureStep(h);
    answers(h.child).write(Buffer.concat([LAUNCHED, reaped(0)]));
    await settled();
    h.child.emit("close", 0, null);
    await expect(run).resolves.toMatchObject({ exitCode: 0 });
  });

  it("reports an output flood as truncated even when the supervisor ends before reaping", async () => {
    const h = harness();
    const deps: RunCommandDeps = { ...h.deps, policy: { ...h.deps.policy, maxOutputBytes: 8 } };
    const run = runCommand(input(new AbortController().signal), deps);
    await settled();
    authorizeFixtureStep(h);
    answers(h.child).write(LAUNCHED);
    h.child.stdout.write("x".repeat(64));
    await settled();
    h.child.emit("close", 1, null);
    await expect(run).resolves.toMatchObject({ exitCode: 1, truncated: true });
  });

  it("ends a cancelled step through the supervisor, not by killing it", async () => {
    const h = harness();
    const abort = new AbortController();
    const run = runCommand(input(abort.signal), h.deps);
    await settled();
    const before = h.written().length;
    abort.abort();
    await settled();
    expect(h.written().subarray(before).toString("ascii", 0, 4)).toBe("KRC1");
    expect(h.written().readUInt16LE(before + 6)).toBe(3);
    expect(h.child.killed).toEqual([]);
    expect(h.treeKills()).toBe(0);
    h.child.emit("close", 0, null);
    await expect(run).rejects.toBeInstanceOf(CommandCancelledError);
    expect(h.released()).toBe(1);
  });

  it("starts no supervisor whose frames cannot be encoded, and releases its copy", async () => {
    const h = harness();
    const run = runCommand(
      { ...input(new AbortController().signal), args: ["-e", "x".repeat(5000)] },
      h.deps,
    );
    await expect(run).rejects.toThrow();
    expect(h.spawned).toEqual([]);
    expect(h.released()).toBe(1);
  });

  it.each(["UNKNOWN", "EPERM", "EACCES", "ENOENT", "EBUSY", "EFTYPE", "FUTURE_OS_ERROR"])(
    "marks only a failed supervisor creation (%s) unavailable to the caller",
    async (code) => {
      for (const channel of ["throw", "event"]) {
        const h = harness();
        const refusal = Object.assign(new Error("spawn failed"), { code, syscall: "spawn" });
        const run = runCommand(input(new AbortController().signal), {
          ...h.deps,
          spawn: (...args) => {
            if (channel === "throw") throw refusal;
            const child = h.deps.spawn(...args);
            Reflect.deleteProperty(child, "pid");
            queueMicrotask(() => child.emit("error", refusal));
            return child;
          },
        });
        await expect(run).rejects.toBeInstanceOf(CommandDeniedError);
        await expect(run).rejects.toThrow(/isolation unavailable/u);
        await expect(run).rejects.toMatchObject({
          name: "WindowsStepUnavailableError",
          reason: "spawn-refused",
        });
        expect(h.released()).toBe(1);
        expect(h.refusals).toEqual([{ code: 0, launched: false }]);
      }
    },
  );

  it("preserves a non-creation error even when its code is a Windows refusal", async () => {
    const h = harness();
    const failure = Object.assign(new Error("monitor failed"), { code: "EBUSY", syscall: "read" });
    const run = runCommand(input(new AbortController().signal), {
      ...h.deps,
      spawn: () => {
        throw failure;
      },
    });
    await expect(run).rejects.toBe(failure);
    expect(h.released()).toBe(1);
  });

  it.each([false, true])(
    "never offers a second launch for a PID-bearing error (START %s)",
    async (started) => {
      const h = harness();
      const error = Object.assign(new Error("spawn failed"), { code: "EACCES", syscall: "spawn" });
      const run = runCommand(input(new AbortController().signal), h.deps);
      if (started) authorizeFixtureStep(h);
      h.child.emit("error", error);
      h.child.emit("close", 1, null);
      await expect(run).rejects.toBe(error);
      expect(h.spawned).toHaveLength(1);
      expect(h.released()).toBe(1);
    },
  );

  it("drains both control pipe errors before settling a step creation refusal", async () => {
    const h = harness();
    const monitored: boolean[] = [];
    const run = runCommand(input(new AbortController().signal), {
      ...h.deps,
      spawn: (...args) => {
        const child = h.deps.spawn(...args);
        Reflect.deleteProperty(child, "pid");
        queueMicrotask(() => {
          for (const pipe of [control(h.child), answers(h.child)]) {
            monitored.push(pipe.listenerCount("error") > 0);
            if (pipe.listenerCount("error")) pipe.emit("error", new Error("read ENOTCONN"));
          }
          child.emit("error", Object.assign(new Error("spawn UNKNOWN"), { code: "UNKNOWN" }));
        });
        return child;
      },
    });
    await expect(run).rejects.toBeInstanceOf(CommandDeniedError);
    expect(monitored).toEqual([true, true]);
    expect(h.released()).toBe(1);
  });

  it("preserves the OS error when stdin was requested but no descriptors exist", async () => {
    const h = harness();
    const failure = Object.assign(new Error("spawn EMFILE"), { code: "EMFILE" });
    const run = runCommand(
      { ...input(new AbortController().signal), stdin: "test" },
      {
        ...h.deps,
        spawn: (...args) => {
          const child = h.deps.spawn(...args);
          for (const key of ["pid", "stdin", "stdout", "stderr", "stdio"])
            Reflect.deleteProperty(child, key);
          queueMicrotask(() => {
            child.emit("error", failure);
          });
          return child;
        },
      },
    );
    await expect(run).rejects.toBe(failure);
    expect(h.released()).toBe(1);
  });

  it.each(["UNKNOWN", "EFTYPE", "EMFILE"])(
    "settles a pid-less step with no pipes and %s",
    async (code) => {
      const h = harness();
      const failure = Object.assign(new Error("spawn failed"), { code });
      let observed = false;
      const run = runCommand(input(new AbortController().signal), {
        ...h.deps,
        spawn: (...args) => {
          const child = h.deps.spawn(...args);
          Reflect.deleteProperty(child, "pid");
          Reflect.deleteProperty(child, "stdio");
          queueMicrotask(() => {
            observed = child.listenerCount("error") > 0;
            if (observed) child.emit("error", failure);
          });
          return child;
        },
      });
      if (code !== "EMFILE") await expect(run).rejects.toBeInstanceOf(CommandDeniedError);
      else await expect(run).rejects.toBe(failure);
      expect(observed).toBe(true);
      expect(h.released()).toBe(1);
    },
  );

  it("releases the supervisor copy when the spawn itself fails", async () => {
    const h = harness();
    const deps: RunCommandDeps = {
      ...h.deps,
      spawn: (): ChildProcess => {
        throw new Error("spawn refused");
      },
    };
    await expect(runCommand(input(new AbortController().signal), deps)).rejects.toThrow(
      "spawn refused",
    );
    expect(h.released()).toBe(1);
  });

  it("leaves a step to a present container runtime and never takes a supervisor copy", async () => {
    const h = harness();
    const deps: RunCommandDeps = {
      ...h.deps,
      sandboxAvailability: { ...h.deps.sandboxAvailability, docker: true } as NonNullable<
        RunCommandDeps["sandboxAvailability"]
      >,
    };
    await runCommand(input(new AbortController().signal), deps).catch(() => undefined);
    expect(h.spawned.every((call) => !call.command.includes("keiko-runtime-supervisor"))).toBe(
      true,
    );
    expect(h.released()).toBe(0);
  });

  it("keeps the earlier backends when no supervisor is given", async () => {
    const h = harness();
    const { windowsStepSupervisor: _omitted, ...withoutSupervisor } = h.deps;
    const run = runCommand(input(new AbortController().signal), withoutSupervisor).catch(
      () => undefined,
    );
    await settled();
    if (h.spawned.length > 0) h.child.emit("close", 0, null);
    await run;
    expect(h.spawned.every((call) => !call.command.includes("keiko-runtime-supervisor"))).toBe(
      true,
    );
    expect(h.spawned.every((call) => call.options.stdio === undefined)).toBe(true);
    expect(h.released()).toBe(0);
  });
});

function workbenchHost(h: Harness, beforeEffect: () => boolean): RunCommandDeps {
  return {
    ...h.deps,
    windowsStepSupervisor: undefined,
    windowsWorkbenchHost: beforeEffect,
    policy: { ...h.deps.policy, network: "inherit", filesystem: "inherit" },
  };
}

describe("approved Windows Workbench host execution", () => {
  it("checks authority at the final spawn boundary and reports no enforcement", async () => {
    const h = harness();
    const beforeEffect = vi.fn(() => h.spawned.length === 0);
    const run = runCommand(input(new AbortController().signal), {
      ...workbenchHost(h, beforeEffect),
      processEnv: { ...h.deps.processEnv, USERPROFILE: "parent", UNLISTED: "ignored" },
    });
    h.child.emit("close", 0, null);
    const result = await run;
    expect(beforeEffect).toHaveBeenCalledTimes(1);
    expect(result.attestation).toBeUndefined();
    expect(h.spawned).toHaveLength(1);
    expect(h.spawned[0]).toMatchObject({
      command: String.raw`C:\tools\node\node.exe`,
      args: ["-e", "x"],
      options: { shell: false, windowsHide: true },
    });
    const env = h.spawned[0]?.options.env;
    const home = env?.HOME;
    expect(home).toContain(".keiko-home-");
    expect(env).toMatchObject({
      USERPROFILE: home,
      TEMP: home,
      TMP: home,
      npm_config_cache: join(home ?? "", "npm-cache"),
    });
    expect(env).not.toHaveProperty("UNLISTED");
    expect(h.acquired).toEqual([]);
  });

  it("honors Stop even when the admission callback completed successfully", async () => {
    const h = harness();
    const controller = new AbortController();
    const run = runCommand(
      input(controller.signal),
      workbenchHost(h, () => {
        controller.abort();
        return true;
      }),
    );
    h.child.emit("close", 0, null);
    await expect(run).rejects.toBeInstanceOf(CommandCancelledError);
    expect(h.spawned).toEqual([]);
  });

  it("still checks command policy before asking for the authorized effect", async () => {
    const h = harness();
    const guard = vi.fn(() => true);
    const run = runCommand(input(new AbortController().signal), {
      ...workbenchHost(h, guard),
      commandRules: [],
    });
    await expect(run).rejects.toBeInstanceOf(CommandDeniedError);
    expect(guard).not.toHaveBeenCalled();
    expect(h.spawned).toEqual([]);
  });

  it.each(["darwin", "linux", "supervisor", "container", "network", "filesystem", "home"])(
    "does not reinterpret a different policy as a host effect (%s)",
    async (choice) => {
      const h = harness();
      const guard = vi.fn(() => true);
      const host = workbenchHost(h, guard);
      const run = runCommand(input(new AbortController().signal), {
        ...host,
        platform: choice === "darwin" || choice === "linux" ? choice : "win32",
        windowsStepSupervisor: choice === "supervisor" ? h.deps.windowsStepSupervisor : undefined,
        sandboxAvailability: {
          bubblewrap: false,
          unshare: false,
          seatbelt: false,
          docker: choice === "container",
          podman: false,
        },
        policy: {
          ...host.policy,
          network: choice === "network" ? "none" : "inherit",
          filesystem: choice === "filesystem" ? "execution-root" : "inherit",
          homeIsolation: choice === "home" ? "inherit" : "ephemeral",
        },
      });
      h.child.emit("close", 0, null);
      await expect(run).rejects.toBeInstanceOf(CommandDeniedError);
      expect(h.spawned).toEqual([]);
      expect(guard).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    "rechecks live authority after a slot wait within one budget (allowed %s)",
    async (allowed) => {
      vi.useFakeTimers();
      const h = harness();
      const release = vi.fn();
      let live = true;
      const guard = vi.fn(() => live);
      const run = runCommand(
        { ...input(new AbortController().signal), timeoutMs: 40 },
        {
          ...workbenchHost(h, guard),
          killWindowsTree: undefined,
          windowsTerminationCapacity: {
            reserve: () => undefined,
            acquire: () =>
              new Promise((resolve) => {
                setTimeout(() => {
                  resolve({ kill: () => "succeeded", release });
                }, 25);
              }),
          },
        },
      ).catch((error: unknown) => error);
      try {
        expect(guard).not.toHaveBeenCalled();
        live = allowed;
        await vi.advanceTimersByTimeAsync(40);
        h.child.emit("close", 1, null);
        expect(await run).toBeInstanceOf(allowed ? CommandTimeoutError : CommandDeniedError);
        expect(guard).toHaveBeenCalledTimes(1);
        expect(h.spawned).toHaveLength(allowed ? 1 : 0);
        expect(release).toHaveBeenCalledTimes(1);
      } finally {
        h.child.emit("close", 1, null);
        vi.useRealTimers();
      }
    },
  );
});

describe("windowsStepRefusal", () => {
  it.each([
    [7, /missing or is a link/u],
    [12, /user environment could not be closed/u],
    [18, /signed-in desktop session/u],
    [19, /path of Keiko's folder is too long/u],
  ])("words supervisor refusal %i in closed terms", (code, words) => {
    expect(windowsStepRefusal(code)).toMatch(words);
    expect(windowsStepRefusal(code)).not.toContain(`(${String(code)})`);
  });

  it("names only the code of a refusal it has no words for", () => {
    expect(windowsStepRefusal(99)).toBe(
      "Windows execution isolation refused the step: the supervisor refused the launch (99)",
    );
  });
});
