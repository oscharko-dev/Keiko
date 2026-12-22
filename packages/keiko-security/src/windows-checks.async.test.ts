import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nullSecurityLogSink } from "./log-port.js";
import { assertWindowsLocalVolumeAsync, WindowsLocalVolumeError } from "./windows-local-volume.js";
import { inspectWindowsOwnerPrivateFilesAsync } from "./windows-owner-private.js";
import type { WindowsPathReader } from "./windows-owner-private-by-path.js";
import {
  WINDOWS_PROGRAM_FINISHED_MARKER,
  WINDOWS_PROGRAM_STARTED_MARKER,
} from "./windows-powershell-program.js";

// The asynchronous checks start real processes. Two programs on disk stand in for PowerShell under script
// rules and for whoami; the first writes the prepared answer, both note that they were started.
const USER = "S-1-5-21-1-2-3-1001";
const PRIVATE = `O:${USER}D:P(A;;FA;;;${USER})`;
const FILE = String.raw`C:\private.json`;
const DRIVE = ["D|3|1A2B3C4D", "F|0|16", "V|3|439041101"];

const program = (body: string): string => `#!${process.execPath}
const fs = require("node:fs");
const note = (name) => fs.appendFileSync(__dirname + "/calls", name + "\\n");
${body}
`;
const POWERSHELL = program(`
const guarded = Buffer.from(process.argv.at(-1), "base64").toString("utf16le").includes("KEIKO_CONSTRAINED_LANGUAGE");
note(guarded ? "guarded" : "constrained");
console.log(guarded ? "KEIKO_CONSTRAINED_LANGUAGE" : fs.readFileSync(__dirname + "/answer", "utf8"));
`);
const WHOAMI = program(`
note("whoami");
if (fs.existsSync(__dirname + "/wait")) setInterval(() => undefined, 1000);
else console.log('"pc\\\\me","${USER}"');
`);

describe.skipIf(process.platform === "win32")("the asynchronous checks under script rules", () => {
  let root = "";
  let open = 0;
  const { signal } = new AbortController();
  const securityLogSink = nullSecurityLogSink();
  const resolvePowerShell = (): string => join(root, "powershell.cjs");
  const pathReader: WindowsPathReader = {
    identity: () => ({ dev: 7n, ino: 42n, nlink: 1n, link: false }),
    resolveFolder: (path) => path,
    hold: () => {
      open += 1;
      return { identity: { dev: 7n, ino: 42n }, release: () => void (open -= 1) };
    },
  };
  const answer = (lines: readonly string[]): Promise<void> =>
    writeFile(
      join(root, "answer"),
      [WINDOWS_PROGRAM_STARTED_MARKER, ...lines, WINDOWS_PROGRAM_FINISHED_MARKER].join("\r\n"),
    );
  const inspect = (within: AbortSignal): ReturnType<typeof inspectWindowsOwnerPrivateFilesAsync> =>
    inspectWindowsOwnerPrivateFilesAsync(
      [FILE],
      {
        resolvePowerShell,
        resolveSystemBinary: () => join(root, "whoami.cjs"),
        pathReader,
        securityLogSink,
      },
      within,
    );
  const calls = async (): Promise<string[]> =>
    (await readFile(join(root, "calls"), "utf8")).trimEnd().split("\n");

  beforeEach(async () => {
    open = 0;
    root = await mkdtemp(join(tmpdir(), "keiko-async-checks-"));
    await writeFile(join(root, "powershell.cjs"), POWERSHELL, { mode: 0o700 });
    await writeFile(join(root, "whoami.cjs"), WHOAMI, { mode: 0o700 });
    await answer([`S|0|${PRIVATE}`, "F|0|16", `S|1|${PRIVATE}`, "F|1|32"]);
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("asks for the permissions and the account, and closes what it held", async () => {
    const { principal, files } = await inspect(signal);
    expect(principal).toEqual({ userSid: USER, tokenOwnerSid: USER });
    expect(files).toMatchObject([{ kind: "facts", fileIndex: 42n, attributes: 32 }]);
    expect((await calls()).slice(-2)).toEqual(["constrained", "whoami"]);
    expect(open).toBe(0);
  });

  it("ends with the caller's reason when it is cancelled while the account is asked for", async () => {
    await writeFile(join(root, "wait"), "");
    const controller = new AbortController();
    const pending = inspect(controller.signal);
    const outcome = expect(pending).rejects.toThrow("cancelled");
    await vi.waitFor(
      async () => {
        expect(existsSync(join(root, "calls"))).toBe(true);
        expect(await calls()).toContain("whoami");
      },
      { timeout: 10_000 },
    );
    expect(open).toBe(1);
    controller.abort(new Error("cancelled"));
    await outcome;
    expect(open).toBe(0);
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
