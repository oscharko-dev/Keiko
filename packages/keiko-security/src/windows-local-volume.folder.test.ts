import type * as NodeFs from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { assertWindowsLocalVolume, windowsLocalVolumeVerdict } from "./windows-local-volume.js";
import { nullSecurityLogSink } from "./log-port.js";
import {
  WINDOWS_PROGRAM_FINISHED_MARKER,
  WINDOWS_PROGRAM_STARTED_MARKER,
  type WindowsProgramRunner,
} from "./windows-powershell-program.js";

// What Node reads about the folder itself, on a Windows file system made of the entries below.
interface Entry {
  readonly directory?: boolean;
  readonly link?: boolean;
  readonly finalPath?: string;
}
const entries = new Map<string, Entry>();
const DEVICE = 0x1a2b3c4dn;

vi.mock("node:fs", async (original) => {
  const stat = (path: string): object | undefined => {
    const entry = entries.get(path);
    return entry === undefined
      ? undefined
      : {
          dev: DEVICE,
          isDirectory: (): boolean => entry.directory !== false,
          isSymbolicLink: (): boolean => entry.link === true,
        };
  };
  return {
    ...(await original<typeof NodeFs>()),
    statSync: stat,
    lstatSync: stat,
    realpathSync: { native: (path: string): string => entries.get(path)?.finalPath ?? path },
  };
});

function verdict(path: string, index: number, serial = DEVICE): string {
  const lines = [
    WINDOWS_PROGRAM_STARTED_MARKER,
    "D|3|00000001",
    `F|${String(index)}|16`,
    `V|3|${String(serial)}`,
    WINDOWS_PROGRAM_FINISHED_MARKER,
  ];
  let asked = false;
  const runner: WindowsProgramRunner = () => {
    const stdout = asked ? `${lines.join("\r\n")}\r\n` : "KEIKO_CONSTRAINED_LANGUAGE\r\n";
    asked = true;
    return { status: 0, stdout, stderr: "" };
  };
  try {
    assertWindowsLocalVolume(path, {
      platform: "win32",
      resolvePowerShell: () =>
        String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`,
      runner,
      securityLogSink: nullSecurityLogSink(),
    });
    return "local";
  } catch (error) {
    return windowsLocalVolumeVerdict(error);
  }
}

describe("the folder Node reads for the local volume question", () => {
  const SHORT = String.raw`C:\Users\MLLER~1`;
  const LONG = String.raw`C:\Users\Müller`;

  beforeEach(() => {
    entries.clear();
    for (const path of ["C:\\", String.raw`C:\Users`]) entries.set(path, {});
  });

  it("is the nearest one that exists, on the volume it is really on", () => {
    entries.set(LONG, {});
    expect(verdict(String.raw`C:\Users\Müller\not\there`, 2)).toBe("local");
    expect(verdict(LONG, 0, 77n)).toBe("not-local");
    entries.set(LONG, { directory: false });
    expect(verdict(LONG, 1)).toBe("local");
  });

  it("is refused when its real path is another one", () => {
    entries.set(LONG, { finalPath: String.raw`D:\Müller` });
    expect(verdict(LONG, 0)).toBe("not-local");
  });

  it("may have a short name, unless a link is on the way", () => {
    entries.set(SHORT, { finalPath: LONG });
    expect(verdict(SHORT, 0)).toBe("local");
    entries.set(String.raw`C:\Users`, { link: true });
    expect(verdict(SHORT, 0)).toBe("not-local");
  });
});
