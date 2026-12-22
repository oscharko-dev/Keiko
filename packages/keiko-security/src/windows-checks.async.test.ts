import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nullSecurityLogSink } from "./log-port.js";
import { assertWindowsLocalVolumeAsync, WindowsLocalVolumeError } from "./windows-local-volume.js";
import { inspectWindowsOwnerPrivateFilesAsync } from "./windows-owner-private.js";
import {
  WINDOWS_PROGRAM_FINISHED_MARKER,
  WINDOWS_PROGRAM_STARTED_MARKER,
  windowsProgramDidNotRun,
} from "./windows-powershell-program.js";

// The asynchronous checks start real processes. A program on disk stands in for PowerShell under script
// rules: it writes the prepared answer and notes which program it was given.
const DRIVE = ["D|3|1A2B3C4D", "F|0|16", "V|3|439041101"];

const POWERSHELL = `
const fs = require("node:fs");
const guarded = Buffer.from(process.argv.at(-1), "base64").toString("utf16le").includes("KEIKO_CONSTRAINED_LANGUAGE");
fs.appendFileSync(__dirname + "/calls", (guarded ? "guarded" : "constrained") + "\\n");
console.log(guarded ? "KEIKO_CONSTRAINED_LANGUAGE" : fs.readFileSync(__dirname + "/answer", "utf8"));
`;
// Not a Node shebang: that breaks where the path of Node contains a space.
const starting = (script: string): string =>
  `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`;

describe.skipIf(process.platform === "win32")("the asynchronous checks under script rules", () => {
  let root = "";
  const { signal } = new AbortController();
  const securityLogSink = nullSecurityLogSink();
  const resolvePowerShell = (): string => join(root, "powershell.exe");
  const answer = (lines: readonly string[]): Promise<void> =>
    writeFile(
      join(root, "answer"),
      [WINDOWS_PROGRAM_STARTED_MARKER, ...lines, WINDOWS_PROGRAM_FINISHED_MARKER].join("\r\n"),
    );
  const calls = async (): Promise<string[]> =>
    (await readFile(join(root, "calls"), "utf8")).trimEnd().split("\n");

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "keiko-async-checks-"));
    const script = join(root, "powershell.cjs");
    await writeFile(script, POWERSHELL);
    await writeFile(resolvePowerShell(), starting(script), { mode: 0o700 });
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("refuses to judge ownership, which has no answer without .NET methods", async () => {
    const options = { resolvePowerShell, securityLogSink };
    const inspection = inspectWindowsOwnerPrivateFilesAsync(["C:/private.json"], options, signal);
    const failure: unknown = await inspection.catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: "constrained-language" });
    expect(windowsProgramDidNotRun(failure)).toBe(true);
    expect(await calls()).toEqual(["guarded"]);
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
