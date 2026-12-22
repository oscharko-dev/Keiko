import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nullSecurityLogSink } from "./log-port.js";
import {
  assertWindowsLocalVolume,
  assertWindowsLocalVolumeAsync,
  WindowsLocalVolumeError,
} from "./windows-local-volume.js";
import {
  inspectWindowsOwnerPrivateFilesAsync,
  windowsOwnerInspectionDidNotStart,
} from "./windows-owner-private.js";
import type { WindowsPathReader } from "./windows-owner-private-by-path.js";
import {
  forgetWindowsProgramHostForTest,
  WINDOWS_PROGRAM_FINISHED_MARKER,
  WINDOWS_PROGRAM_STARTED_MARKER,
} from "./windows-powershell-program.js";

// The asynchronous checks start real processes. Two programs on disk stand in for PowerShell under script
// rules and for whoami; the first writes the prepared answer, both note that they were started.
const USER = "S-1-5-21-1-2-3-1001";
const PRIVATE = `O:${USER}D:P(A;;FA;;;${USER})`;
const FILE = String.raw`C:\private.json`;
const DRIVE = ["D|3|1A2B3C4D", "F|0|16", "V|3|439041101"];

const program = (body: string): string => `
const fs = require("node:fs");
const note = (name) => fs.appendFileSync(__dirname + "/calls", name + "\\n");
${body}
`;
const POWERSHELL = program(`
const guarded = Buffer.from(process.argv.at(-1), "base64").toString("utf16le").includes("KEIKO_CONSTRAINED_LANGUAGE");
note(guarded ? "guarded" : "constrained");
if (fs.existsSync(__dirname + "/only-once")) fs.rmSync(__dirname + "/powershell.exe");
const allowed = __dirname + "/full-answer";
if (guarded && fs.existsSync(allowed)) process.stdout.write(fs.readFileSync(allowed, "utf8"));
else console.log(guarded ? "KEIKO_CONSTRAINED_LANGUAGE" : fs.readFileSync(__dirname + "/answer", "utf8"));
`);
const WHOAMI = program(`
note("whoami");
if (fs.existsSync(__dirname + "/wait")) setInterval(() => undefined, 1000);
else console.log('"pc\\\\me","${USER}"');
`);
// Not a Node shebang: that breaks where the path of Node contains a space.
const starting = (script: string): string =>
  `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`;

describe.skipIf(process.platform === "win32")("the asynchronous checks under script rules", () => {
  let root = "";
  const { signal } = new AbortController();
  const securityLogSink = nullSecurityLogSink();
  const resolvePowerShell = (): string => join(root, "powershell.exe");
  const resolveSystemBinary = (name: string): string => join(root, name);
  const pathReader: WindowsPathReader = {
    identity: () => ({ dev: 7n, ino: 42n, nlink: 1n, link: false }),
    resolveFolder: (path) => path,
  };
  const answer = (lines: readonly string[]): Promise<void> =>
    writeFile(
      join(root, "answer"),
      [WINDOWS_PROGRAM_STARTED_MARKER, ...lines, WINDOWS_PROGRAM_FINISHED_MARKER].join("\r\n"),
    );
  const inspect = (within: AbortSignal): ReturnType<typeof inspectWindowsOwnerPrivateFilesAsync> =>
    inspectWindowsOwnerPrivateFilesAsync(
      [FILE],
      { resolvePowerShell, resolveSystemBinary, pathReader, securityLogSink },
      within,
    );
  const calls = async (): Promise<string[]> =>
    (await readFile(join(root, "calls"), "utf8")).trimEnd().split("\n");

  beforeEach(async () => {
    forgetWindowsProgramHostForTest();
    root = await mkdtemp(join(tmpdir(), "keiko-async-checks-"));
    for (const [name, source] of [
      ["powershell.exe", POWERSHELL],
      ["whoami.exe", WHOAMI],
    ] as const) {
      const script = join(root, `${name}.cjs`);
      await writeFile(script, source);
      await writeFile(join(root, name), starting(script), { mode: 0o700 });
    }
    await answer([`S|0|${PRIVATE}`, "F|0|16", `S|1|${PRIVATE}`, "F|1|32"]);
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("takes the handle-bound answer where the host allows the language", async () => {
    const lines = [
      WINDOWS_PROGRAM_STARTED_MARKER,
      `P|${USER}|${USER}`,
      "F|0|32|7|1|0|42|AQAEgA==",
      "",
    ];
    await writeFile(join(root, "full-answer"), lines.join("\n"));
    const { principal, files } = await inspect(signal);
    expect(principal).toEqual({ userSid: USER, tokenOwnerSid: USER });
    expect(files).toMatchObject([{ kind: "facts", fileIndex: 42n, volumeSerial: 7n }]);
    expect(await calls()).toEqual(["guarded"]);
  });

  it("counts the first host when Windows creates no second one", async () => {
    await writeFile(join(root, "only-once"), "");
    const refused: unknown = await inspect(signal).catch((error: unknown) => error);
    expect(await calls()).toEqual(["guarded"]);
    expect(refused).toMatchObject({ code: "ENOENT" });
    expect(windowsOwnerInspectionDidNotStart(refused)).toBe(false);
    const again: unknown = await inspect(signal).catch((error: unknown) => error);
    expect(windowsOwnerInspectionDidNotStart(again)).toBe(true);
  });

  // Each start of a program that application control puts in PowerShell's place shows a window.
  it("asks a silent host once, for synchronous and asynchronous checks together", async () => {
    const silent = join(root, "powershell.exe.cjs");
    await writeFile(silent, program('note("silent");'));
    const first: unknown = await inspect(signal).catch((error: unknown) => error);
    expect(windowsOwnerInspectionDidNotStart(first)).toBe(true);
    await expect(inspect(signal)).rejects.toMatchObject({ code: "refused-earlier" });
    const options = { platform: "win32", resolvePowerShell, securityLogSink } as const;
    expect(() => {
      assertWindowsLocalVolume(String.raw`C:\Keiko`, options);
    }).toThrow("the check did not run");
    expect(await calls()).toEqual(["silent"]);
  });

  it("keeps asking a host that answered while another program of it stayed silent", async () => {
    // The first program answers only once the second one, started beside it, has ended silently.
    const answers = `if (fs.existsSync(__dirname + "/first")) { fs.writeFileSync(__dirname + "/second", ""); process.exit(0); }
fs.writeFileSync(__dirname + "/first", "");
while (!fs.existsSync(__dirname + "/second")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
console.log("KEIKO_CONSTRAINED_LANGUAGE");`;
    const script = join(root, "powershell.exe.cjs");
    await writeFile(script, program(answers));
    const slow = inspect(signal).catch((error: unknown) => error);
    await vi.waitFor(
      () => {
        expect(existsSync(join(root, "first"))).toBe(true);
      },
      { timeout: 10_000 },
    );
    await expect(inspect(signal)).rejects.toMatchObject({ code: "host-ended" });
    await writeFile(script, POWERSHELL);
    await slow;
    await expect(inspect(signal)).resolves.toMatchObject({ files: [{ kind: "facts" }] });
  });

  it("asks for the permissions and the account", async () => {
    const { principal, files } = await inspect(signal);
    expect(principal).toEqual({ userSid: USER, tokenOwnerSid: USER });
    expect(files).toMatchObject([{ kind: "facts", fileIndex: 42n, attributes: 32 }]);
    expect((await calls()).slice(-2)).toEqual(["constrained", "whoami"]);
  });

  it("does not judge without the account", async () => {
    await rm(join(root, "whoami.exe"));
    await expect(inspect(signal)).rejects.toMatchObject({
      code: "account-unknown",
      cause: { cause: { code: "ENOENT" } },
    });
  });

  it("ends with the caller's reason when it is cancelled while the account is asked for", async () => {
    await writeFile(join(root, "wait"), "");
    const controller = new AbortController();
    const outcome = expect(inspect(controller.signal)).rejects.toThrow("cancelled");
    await vi.waitFor(
      async () => {
        expect(existsSync(join(root, "calls"))).toBe(true);
        expect(await calls()).toContain("whoami");
      },
      { timeout: 10_000 },
    );
    controller.abort(new Error("cancelled"));
    await outcome;
  });

  it("judges the volume from what Windows and Node see", async () => {
    const check = (volumeSerial: bigint): Promise<void> =>
      assertWindowsLocalVolumeAsync(String.raw`C:\Keiko`, signal, {
        platform: "win32",
        resolvePowerShell,
        folder: () => ({
          path: String.raw`C:\Keiko`,
          finalPath: String.raw`C:\Keiko`,
          linked: false,
          volumeSerial,
        }),
        securityLogSink,
      });
    await answer(DRIVE);
    await expect(check(0x1a2b3c4dn)).resolves.toBeUndefined();
    await expect(check(1n)).rejects.toBeInstanceOf(WindowsLocalVolumeError);
  });
});
