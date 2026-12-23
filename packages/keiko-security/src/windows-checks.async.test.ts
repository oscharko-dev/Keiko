import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as setImmediatePromise } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nullSecurityLogSink, type SecurityLogEvent } from "./log-port.js";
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
  askWindowsPowerShellAgain,
  forgetWindowsPowerShellForTest,
  windowsPowerShellHost,
} from "./windows-powershell-host.js";
import {
  WINDOWS_PROGRAM_FINISHED_MARKER,
  WINDOWS_PROGRAM_STARTED_MARKER,
  watchSilentWindowsPowerShell,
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
    forgetWindowsPowerShellForTest();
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
    // The Workbench is opened again: one more start decides anew.
    askWindowsPowerShellAgain();
    await writeFile(silent, POWERSHELL);
    await expect(inspect(signal)).resolves.toMatchObject({ files: [{ kind: "facts" }] });
  });

  it("asks a PowerShell that was replaced by another file", async () => {
    await writeFile(join(root, "powershell.exe.cjs"), program(""));
    await expect(inspect(signal)).rejects.toMatchObject({ code: "host-ended" });
    await writeFile(join(root, "powershell.exe.cjs"), POWERSHELL);
    await expect(inspect(signal)).rejects.toMatchObject({ code: "refused-earlier" });
    await writeFile(
      join(root, "powershell.exe"),
      `${starting(join(root, "powershell.exe.cjs"))}# newer\n`,
      { mode: 0o700 },
    );
    await expect(inspect(signal)).resolves.toMatchObject({ files: [{ kind: "facts" }] });
  });

  // A slow machine and a message window that stays open look the same at the limit of a check.
  describe("a program that is still silent at the limit", () => {
    const WAITING = `note("waiting");
setTimeout(() => process.exit(3), 30_000).unref();
const timer = setInterval(() => {
  if (!fs.existsSync(__dirname + "/speak")) return;
  clearInterval(timer);
  process.stdout.write(fs.readFileSync(__dirname + "/speak", "utf8"));
}, 20);`;
    const events: SecurityLogEvent[] = [];
    const watch = (): void => {
      watchSilentWindowsPowerShell(resolvePowerShell(), "local-volume", {
        write: (event) => void events.push(event),
      });
    };
    const settled = (): Promise<void> =>
      vi.waitFor(
        () => {
          expect(events).toHaveLength(1);
        },
        { timeout: 10_000 },
      );
    beforeEach(async () => {
      events.length = 0;
      await writeFile(join(root, "powershell.exe.cjs"), program(WAITING));
    });

    it("is watched once while checks fail at once, and its late answer counts", async () => {
      watch();
      watch();
      const waiting: unknown = await inspect(signal).catch((error: unknown) => error);
      expect(waiting).toMatchObject({ code: "not-answered-yet" });
      expect(windowsOwnerInspectionDidNotStart(waiting)).toBe(true);
      askWindowsPowerShellAgain();
      await expect(inspect(signal)).rejects.toMatchObject({ code: "not-answered-yet" });
      await writeFile(join(root, "speak"), "KEIKO_CONSTRAINED_LANGUAGE\r\n");
      await settled();
      expect(await calls()).toEqual(["waiting"]);
      expect(events[0]).toMatchObject({
        op: "security.windows-program.run",
        level: "info",
        extra: { program: "local-volume", outcome: "answered-late" },
      });
      await writeFile(join(root, "powershell.exe.cjs"), POWERSHELL);
      await expect(inspect(signal)).resolves.toMatchObject({ files: [{ kind: "facts" }] });
      // The late answer also named the language.
      expect(await calls()).not.toContain("guarded");
    });

    it.each(["", "blocked by policy"])("is a refusal once it ends with %j", async (text) => {
      watch();
      await writeFile(join(root, "speak"), text);
      await settled();
      expect(events[0]?.extra).toMatchObject({ outcome: "unavailable", failureKind: "host-ended" });
      await expect(inspect(signal)).rejects.toMatchObject({ code: "refused-earlier" });
    });

    it("keeps nothing of a program that could not be created", async () => {
      await rm(join(root, "powershell.exe"));
      watch();
      await settled();
      expect(events[0]?.extra).toMatchObject({ outcome: "unavailable", failureKind: "ENOENT" });
      expect(windowsPowerShellHost(resolvePowerShell()).refusal).toBeUndefined();
    });

    it("is watched after a check that reached its limit", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const outcome = inspect(signal).catch((error: unknown) => error);
        const givenUp = performance.now() + 10_000;
        while (!existsSync(join(root, "calls")) && performance.now() < givenUp) {
          await setImmediatePromise();
        }
        vi.advanceTimersByTime(120_000);
        expect(await outcome).toMatchObject({ code: "host-start-timeout" });
      } finally {
        vi.useRealTimers();
      }
      await expect(inspect(signal)).rejects.toMatchObject({ code: "not-answered-yet" });
      await writeFile(join(root, "speak"), WINDOWS_PROGRAM_STARTED_MARKER);
      await vi.waitFor(
        () => {
          expect(windowsPowerShellHost(resolvePowerShell()).answered).toBe(true);
        },
        { timeout: 10_000 },
      );
      expect(await calls()).toEqual(["waiting", "waiting"]);
    });
  });

  it("keeps asking a host that answered while another program of it stayed silent", async () => {
    // The first program answers only once the silent end of the second one has been judged.
    const answers = `if (fs.existsSync(__dirname + "/first")) process.exit(0);
fs.writeFileSync(__dirname + "/first", "");
for (let turn = 0; turn < 1000 && !fs.existsSync(__dirname + "/judged"); turn += 1) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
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
    await writeFile(join(root, "judged"), "");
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
