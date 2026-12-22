import { describe, expect, it, vi } from "vitest";
import {
  assertWindowsLocalVolume,
  WindowsLocalVolumeError,
  type WindowsFolderFacts,
} from "./windows-local-volume.js";
import { nullSecurityLogSink } from "./log-port.js";
import {
  constrainedInputLine,
  WINDOWS_PROGRAM_FINISHED_MARKER,
  WINDOWS_PROGRAM_STARTED_MARKER,
  type WindowsProgramRunner,
} from "./windows-powershell-program.js";

// Under PowerShell script rules Windows names the volumes and Node names the folder's volume.
const POWERSHELL = String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`;
const PATH = String.raw`C:\Users\Müller\Keiko`;
const SYSTEM = ["D|3|1A2B3C4D", `V|3|${String(0x1a2b3c4d)}`];
const FACTS: WindowsFolderFacts = { path: PATH, finalPath: PATH, volumeSerial: 0x1a2b3c4dn };

function host(
  lines: readonly string[],
  status = 0,
): {
  readonly runner: WindowsProgramRunner;
  readonly inputs: string[];
  readonly programs: string[];
} {
  const inputs: string[] = [];
  const programs: string[] = [];
  const all = [WINDOWS_PROGRAM_STARTED_MARKER, ...lines, WINDOWS_PROGRAM_FINISHED_MARKER];
  return {
    inputs,
    programs,
    runner: (_command, args, options): ReturnType<WindowsProgramRunner> => {
      inputs.push(options.input);
      programs.push(Buffer.from(args.at(-1) ?? "", "base64").toString("utf16le"));
      return inputs.length === 1
        ? { status: 0, stdout: "KEIKO_CONSTRAINED_LANGUAGE\r\n", stderr: "" }
        : { status, stdout: all.map((line) => `${line}\r\n`).join(""), stderr: "" };
    },
  };
}

function verdict(
  lines: readonly string[],
  folder: () => WindowsFolderFacts | undefined = () => FACTS,
  path = PATH,
  status = 0,
): string {
  try {
    assertWindowsLocalVolume(path, {
      platform: "win32",
      resolvePowerShell: () => POWERSHELL,
      runner: host(lines, status).runner,
      folder,
      securityLogSink: nullSecurityLogSink(),
    });
    return "local";
  } catch (error) {
    return error instanceof WindowsLocalVolumeError ? error.verdict : "another error";
  }
}

describe("the local volume question without .NET methods", () => {
  it.each(["2", "3", "6"])("accepts a folder on a drive of kind %s", (kind) => {
    expect(verdict([`D|${kind}|1A2B3C4D`])).toBe("local");
  });

  it("asks Windows only for the drive letter, with cmdlets of Windows' own module", () => {
    const { runner, inputs, programs } = host(SYSTEM);
    assertWindowsLocalVolume(PATH, {
      platform: "win32",
      resolvePowerShell: () => POWERSHELL,
      runner,
      folder: () => FACTS,
      securityLogSink: nullSecurityLogSink(),
    });
    expect(inputs[1]).toBe(constrainedInputLine("C:"));
    expect(programs[1]).not.toMatch(/::|New-Object|Add-Type|\.\w+\(/u);
    expect(programs[1]).toContain(String.raw`"$PSHOME\Modules\CimCmdlets\CimCmdlets.psd1"`);
  });

  it.each([
    ["a network drive", ["D|4|1A2B3C4D"]],
    ["an optical drive", ["D|5|1A2B3C4D"]],
    ["a drive without a root", ["D|1|"]],
  ])("refuses %s before Node touches the folder", (_label, lines) => {
    const folder = vi.fn(() => FACTS);
    expect(verdict(lines, folder)).toBe("not-local");
    expect(folder).not.toHaveBeenCalled();
  });

  it.each([String.raw`\\server\share\keiko`, String.raw`\\?\C:\keiko`, "//server/share", "keiko"])(
    "refuses %s, which has no drive",
    (path) => {
      const folder = vi.fn(() => FACTS);
      expect(verdict(SYSTEM, folder, path)).toBe("not-local");
      expect(folder).not.toHaveBeenCalled();
    },
  );

  it("refuses a folder that is really somewhere else", () => {
    const finalPath = String.raw`\\server\share\Keiko`;
    expect(verdict(SYSTEM, () => ({ ...FACTS, finalPath }))).toBe("not-local");
    expect(verdict(SYSTEM, () => undefined)).toBe("not-local");
  });

  it("does not mind the spelling Windows gives the same folder", () => {
    const finalPath = String.raw`c:\users\MÜLLER\keiko`;
    expect(verdict(SYSTEM, () => ({ ...FACTS, finalPath }))).toBe("local");
    const root = { path: "C:\\", finalPath: "C:", volumeSerial: FACTS.volumeSerial };
    expect(verdict(SYSTEM, () => root)).toBe("local");
  });

  it("judges the volume that holds the folder, not only its drive letter", () => {
    const mounted = { ...FACTS, volumeSerial: 77n };
    expect(verdict([...SYSTEM, "V|3|77"], () => mounted)).toBe("local");
    expect(verdict([...SYSTEM, "V|5|77"], () => mounted)).toBe("not-local");
    expect(verdict([...SYSTEM, "V|3|77", "V|5|77"], () => mounted)).toBe("not-local");
    // Newer Node versions report the volume's 64-bit number; the low half is the serial.
    const wide = { ...FACTS, volumeSerial: (9n << 32n) | 77n };
    expect(verdict([...SYSTEM, "V|3|77"], () => wide)).toBe("local");
  });

  it.each([
    ["the volume that holds the folder is not listed", SYSTEM, 78n],
    ["the drive has no number", ["D|3|"], 0n],
    ["the drive is not listed", ["V|3|439041101"], 0x1a2b3c4dn],
    ["the volumes cannot be listed and the number differs", ["D|3|1", "V|unavailable"], 2n],
    ["the answer is something else", ["D|3|nothing", "D|333|1"], 1n],
  ])("learns nothing when %s", (_label, lines, volumeSerial) => {
    expect(verdict(lines, () => ({ ...FACTS, volumeSerial }))).toBe("unverifiable");
  });

  it("learns nothing from a program that failed, and passes on what Node cannot read", () => {
    expect(verdict(SYSTEM, undefined, PATH, 1)).toBe("unverifiable");
    const denied = (): never => {
      throw Object.assign(new Error("denied"), { code: "EPERM" });
    };
    expect(verdict(SYSTEM, denied)).toBe("not-local");
  });
});
