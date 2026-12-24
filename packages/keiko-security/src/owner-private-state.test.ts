// #4955: the private-state checks a standalone local server shares. The connector package pins
// its own wording; these tests pin the shared rules.
import * as fs from "node:fs";
import {
  chmodSync,
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import * as os from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SqliteStatePathError } from "./fs-hardening.js";
import { acquireStateGuard, InputError, ownerPrivateState } from "./owner-private-state.js";
import * as windows from "./windows-owner-private.js";
import * as custody from "./windows-vault-custody.js";

// Only what a test below steers: spying on all of node:fs would replace its Stats class as well.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return {
    ...actual,
    closeSync: vi.fn(actual.closeSync),
    fstatSync: vi.fn(actual.fstatSync),
    readSync: vi.fn(actual.readSync),
  };
});
vi.mock("node:os", { spy: true });
vi.mock("./windows-owner-private.js", { spy: true });
vi.mock("./windows-vault-custody.js", { spy: true });

const server = ownerPrivateState("example server");
const onWindows = process.platform === "win32";
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(realpathSync(os.tmpdir()), "keiko-owner-private-state-"));
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const steered of [fs.closeSync, fs.fstatSync, fs.readSync]) vi.mocked(steered).mockReset();
  rmSync(root, { recursive: true, force: true });
});

function file(name: string, content: string | Uint8Array): string {
  const path = join(root, name);
  writeFileSync(path, content, { mode: 0o600 });
  return path;
}

/** Reads as on POSIX, so the bounds are tested on every platform without a Windows inspection. */
function withoutWindowsInspection(): void {
  vi.spyOn(os, "platform").mockReturnValue("linux");
}

function refusal(action: () => unknown): InputError {
  try {
    action();
  } catch (error) {
    if (error instanceof InputError) return error;
    throw error;
  }
  throw new Error("The input was accepted.");
}

describe("readBoundedFile", () => {
  function read(path: string, limit: number): string {
    const descriptor = openSync(path, "r");
    try {
      return server.readBoundedFile(descriptor, limit);
    } finally {
      closeSync(descriptor);
    }
  }

  it("accepts an empty file and a file of exactly the limit, and refuses one byte more", () => {
    expect(read(file("empty", ""), 4)).toBe("");
    expect(read(file("exact", "abcd"), 4)).toBe("abcd");
    expect(refusal(() => read(file("over", "abcde"), 4))).toMatchObject({
      guidance: "Use a regular file within the example server's file size limit.",
      kind: "invalid",
    });
  });

  it("counts bytes, not characters, and asks for UTF-8 when the text is not", () => {
    expect(read(file("umlaut", "ää"), 4)).toBe("ää");
    expect(refusal(() => read(file("wide", "ää"), 3)).guidance).toMatch(/size limit/u);
    const utf16 = Buffer.concat([Buffer.of(0xff, 0xfe), Buffer.from("{}", "utf16le")]);
    expect(refusal(() => read(file("utf16", utf16), 64))).toMatchObject({
      guidance: "Save the file as UTF-8 text and try again.",
      kind: "invalid",
    });
    expect(read(file("bom", Buffer.from("\uFEFF{}", "utf8")), 64)).toBe("{}");
  });

  it("puts short reads together and refuses a file that grew after it was measured", () => {
    const path = file("growing", "abcd");
    const readSync = vi.mocked(fs.readSync);
    const actual = readSync.getMockImplementation() as typeof fs.readSync;
    const oneByte = (fd: number, buffer: NodeJS.ArrayBufferView, offset: number): number =>
      actual(fd, buffer, offset, 1, null);
    readSync.mockImplementation(oneByte as typeof fs.readSync);
    expect(read(path, 4)).toBe("abcd");

    const measured = statSync(path);
    measured.size = 3;
    vi.mocked(fs.fstatSync).mockReturnValueOnce(measured);
    expect(refusal(() => read(path, 3)).guidance).toBe(
      "Use a file within the example server's size limit.",
    );
  });

  it.skipIf(onWindows)("refuses a directory", () => {
    expect(refusal(() => read(root, 1_000_000)).guidance).toMatch(/regular file/u);
  });
});

describe("readPrivateFile", () => {
  it("closes the file it opened after a read and after a refusal", () => {
    withoutWindowsInspection();
    const path = file("credential", "token");
    const read = (limit: number): string => server.readPrivateFile(path, limit, "credential");
    const expectClosed = (): void => {
      // The bounded read measures the descriptor last, and nothing is opened after it.
      const descriptor = vi.mocked(fs.fstatSync).mock.lastCall?.[0];
      expect(descriptor).toBeTypeOf("number");
      expect(fs.closeSync).toHaveBeenLastCalledWith(descriptor);
    };
    expect(read(5)).toBe("token");
    expectClosed();
    vi.mocked(fs.closeSync).mockClear();
    expect(refusal(() => read(4)).kind).toBe("invalid");
    expectClosed();
  });

  it.skipIf(onWindows)("refuses a link to a private file", () => {
    const link = join(root, "link");
    symlinkSync(file("target", "secret"), link);
    expect(() => server.readPrivateFile(link, 64, "credential")).toThrow();
  });

  it("reads on Windows only what the inspection attests for the opened file", () => {
    const path = file("credential", "token");
    const { dev, ino } = statSync(path, { bigint: true });
    const principal = { userSid: "S-1-5-21-1-2-3-1001", tokenOwnerSid: "S-1-5-21-1-2-3-1001" };
    const facts = { kind: "unavailable" } as const;
    const log = { write: vi.fn() };
    vi.spyOn(os, "platform").mockReturnValue("win32");
    const inspect = vi
      .spyOn(windows, "inspectWindowsOwnerPrivateFiles")
      .mockReturnValueOnce({ principal, files: [] })
      .mockReturnValue({ principal, files: [facts] });
    const verdict = vi
      .spyOn(windows, "windowsOwnerPrivateVerdict")
      .mockReturnValueOnce({ kind: "refused", reason: "foreign-owner" })
      .mockReturnValueOnce({ kind: "owner-private" });

    for (const purpose of ["credential", "configuration"] as const)
      expect(refusal(() => server.readPrivateFile(path, 64, purpose, log))).toMatchObject({
        guidance: `Keiko could not confirm that the ${purpose} file is private to your account. Limit access to the file to its owner, keep it in a folder that nobody else can change, and try again.`,
        kind: "permission",
      });
    expect(server.readPrivateFile(path, 64, "credential", log)).toBe("token");
    expect(inspect).toHaveBeenCalledWith([path], { securityLogSink: log });
    expect(verdict).toHaveBeenCalledTimes(2);
    expect(verdict).toHaveBeenLastCalledWith(
      facts,
      principal,
      expect.objectContaining({ dev, ino }),
      "none",
    );
  });
});

describe("loadConfiguration", () => {
  it("passes the parsed JSON and the folder of the file to the server's own parser", () => {
    withoutWindowsInspection();
    const path = file("server.json", '{"a":1}');
    const parse = vi.fn((value: unknown, base: string) => ({ value, base }));
    expect(server.loadConfiguration(["--config", path], parse)).toEqual({
      value: { a: 1 },
      base: root,
    });
  });

  it("refuses every other command line before it opens a file", () => {
    const path = file("server.json", "{}");
    const parse = vi.fn();
    const refused = [[], ["--config"], [path], ["--configuration", path], ["--config", path, "x"]];
    for (const args of [...refused, ["--config", "server.json"]])
      expect(refusal(() => server.loadConfiguration(args, parse)).guidance).toBe(
        "Start the example server with --config and an absolute path to the owner-private JSON file.",
      );
    expect(parse).not.toHaveBeenCalled();
  });

  it("names the configuration file when Windows refuses it", () => {
    const path = file("server.json", "{}");
    const principal = { userSid: "S-1-5-21-1-2-3-1001", tokenOwnerSid: "S-1-5-21-1-2-3-1001" };
    vi.spyOn(os, "platform").mockReturnValue("win32");
    vi.spyOn(windows, "inspectWindowsOwnerPrivateFiles").mockReturnValue({ principal, files: [] });
    expect(refusal(() => server.loadConfiguration(["--config", path], vi.fn())).guidance).toBe(
      "Keiko could not confirm that the configuration file is private to your account. Limit access to the file to its owner, keep it in a folder that nobody else can change, and try again.",
    );
  });

  it("names invalid JSON without quoting it and leaves the parser's own refusal alone", () => {
    withoutWindowsInspection();
    const broken = file("broken.json", '{"token":"hidden"');
    expect(refusal(() => server.loadConfiguration(["--config", broken], vi.fn())).message).toBe(
      "Provide valid JSON in the example server configuration file.",
    );
    const own = new SyntaxError("own");
    const path = file("server.json", "{}");
    expect(() =>
      server.loadConfiguration(["--config", path], () => {
        throw own;
      }),
    ).toThrow(own);
  });

  it("accepts 64 KiB and refuses one byte more", () => {
    withoutWindowsInspection();
    const text = (bytes: number): string => `"${"x".repeat(bytes - 2)}"`;
    const load = (path: string): unknown =>
      server.loadConfiguration(["--config", path], (value) => value);
    expect(load(file("full.json", text(65_536)))).toHaveLength(65_534);
    expect(refusal(() => load(file("over.json", text(65_537)))).guidance).toMatch(/size limit/u);
  });
});

describe("assertPrivateDirectory", () => {
  const log = { write: vi.fn() };

  it.skipIf(onWindows)("accepts an owner-only directory and refuses a shared one or a file", () => {
    const directory = join(root, "state");
    mkdirSync(directory, { mode: 0o700 });
    expect(() => {
      server.assertPrivateDirectory(directory, log);
    }).not.toThrow();
    for (const mode of [0o710, 0o701]) {
      chmodSync(directory, mode);
      expect(
        refusal(() => {
          server.assertPrivateDirectory(directory, log);
        }).guidance,
      ).toBe("Choose an owner-private example server state directory.");
    }
    const path = file("not-a-directory", "");
    expect(
      refusal(() => {
        server.assertPrivateDirectory(path, log);
      }).guidance,
    ).toMatch(/owner-private/u);
  });

  it.skipIf(onWindows)("refuses a directory of another account", () => {
    const directory = join(root, "foreign");
    mkdirSync(directory, { mode: 0o700 });
    vi.spyOn(process, "getuid").mockReturnValue(statSync(directory).uid + 1);
    expect(
      refusal(() => {
        server.assertPrivateDirectory(directory, log);
      }).guidance,
    ).toMatch(/owner-private/u);
  });

  it("leaves the verdict on Windows to the custody, whatever the POSIX mode says", () => {
    const failure = new Error("custody");
    const secure = vi
      .spyOn(custody, "secureWindowsVaultDirectory")
      .mockReturnValueOnce("attested")
      .mockImplementationOnce(() => {
        throw failure;
      });
    const directory = join(root, "shared");
    mkdirSync(directory);
    chmodSync(directory, 0o755);
    const check = (): void => {
      server.assertPrivateDirectory(directory, log);
    };
    const platform = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    try {
      expect(check).not.toThrow();
      expect(check).toThrow(failure);
    } finally {
      if (platform !== undefined) Object.defineProperty(process, "platform", platform);
    }
    expect(secure).toHaveBeenCalledWith({ directory, sink: log });
  });
});

describe("acquireStateGuard", () => {
  it("is held by one holder at a time, per file, and is free again after closing", () => {
    const first = acquireStateGuard(root, "writer.sqlite");
    try {
      expect(first).toBeDefined();
      expect(acquireStateGuard(root, "writer.sqlite")).toBeUndefined();
      const other = acquireStateGuard(root, "other.sqlite");
      expect(other).toBeDefined();
      other?.close();
    } finally {
      first?.close();
    }
    const next = acquireStateGuard(root, "writer.sqlite");
    expect(next).toBeDefined();
    next?.close();
  });

  it.skipIf(onWindows)("creates an owner-only file and refuses a linked one", () => {
    acquireStateGuard(root, "writer.sqlite")?.close();
    expect(statSync(join(root, "writer.sqlite")).mode & 0o777).toBe(0o600);
    symlinkSync(join(root, "writer.sqlite"), join(root, "linked.sqlite"));
    expect(() => acquireStateGuard(root, "linked.sqlite")).toThrow(SqliteStatePathError);
  });
});
