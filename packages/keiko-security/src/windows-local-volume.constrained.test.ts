import { describe, expect, it, vi } from "vitest";
import {
  assertWindowsLocalVolume,
  WindowsLocalVolumeError,
  type WindowsFolderFacts,
} from "./windows-local-volume.js";
import { nullSecurityLogSink } from "./log-port.js";
import {
  constrainedInputLine,
  windowsModuleImport,
  WINDOWS_PROGRAM_FINISHED_MARKER,
  WINDOWS_PROGRAM_STARTED_MARKER,
  type WindowsProgramRunner,
} from "./windows-powershell-program.js";

// Under PowerShell script rules Windows names the volumes and Node names the folder's volume.
const POWERSHELL = String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`;
const PATH = String.raw`C:\Users\Müller\Keiko`;
const FOLDER = "F|0|16";
const SYSTEM = ["D|3|1A2B3C4D", FOLDER, `V|3|${String(0x1a2b3c4d)}`];
const FACTS: WindowsFolderFacts = {
  path: PATH,
  finalPath: PATH,
  linked: false,
  volumeSerial: 0x1a2b3c4dn,
};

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
        : { status, stdout: all.map((line) => `${line}\r\n`).join(""), stderr: "#< CLIXML" };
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
    expect(verdict([`D|${kind}|1A2B3C4D`, FOLDER])).toBe("local");
  });

  it("asks for the drive, then for the folder from the deepest up, with Windows' own cmdlets", () => {
    const { runner, inputs, programs } = host(SYSTEM);
    assertWindowsLocalVolume(PATH, {
      platform: "win32",
      resolvePowerShell: () => POWERSHELL,
      runner,
      folder: () => FACTS,
      securityLogSink: nullSecurityLogSink(),
    });
    const upwards = ["C:", PATH, String.raw`C:\Users\Müller`, String.raw`C:\Users`, "C:\\"];
    expect(inputs[1]).toBe(upwards.map(constrainedInputLine).join(""));
    expect(programs[1]).toContain("if ($text -notmatch '^[A-Za-z]:$') { exit 1 }");
    // Nothing on the drive is opened before its kind is known to be local.
    expect(programs[1]).toMatch(
      /Win32_LogicalDisk[^]*if \(-not \$local\) \{ break \}[^]*Get-Item/u,
    );
    expect(programs[1]).toContain("Get-Item -LiteralPath $text -Force");
    expect(programs[1]).not.toMatch(/::|New-Object|Add-Type|\.\w+\(/u);
    expect(programs[1]).toContain(windowsModuleImport("Microsoft.PowerShell.Management"));
    expect(programs[1]).not.toContain("Cim");
    expect(programs[1]).toContain("$local = 2, 3, 6 -contains $_.DriveType");
    // Without the filter the last drive in the list would answer for this one.
    expect(programs[1]).toContain(`-Class Win32_LogicalDisk -Filter "DeviceID='$drive'"`);
    expect(programs[1]).toContain("if ($folder.PSIsContainer)");
    // A listing that failed must not read as a complete one.
    expect(programs[1]).toContain("catch { 'V|unavailable' }");
  });

  it("learns nothing from an answer that was cut off, instead of blaming the volume", () => {
    let asked = 0;
    const cutOff: WindowsProgramRunner = () => {
      asked += 1;
      return asked === 1
        ? { status: 0, stdout: "KEIKO_CONSTRAINED_LANGUAGE\r\n", stderr: "" }
        : {
            status: 0,
            stdout: `${WINDOWS_PROGRAM_STARTED_MARKER}\r\nD|3|1A2B3C4D\r\n`,
            stderr: "",
          };
    };
    expect(() => {
      assertWindowsLocalVolume(PATH, {
        platform: "win32",
        resolvePowerShell: () => POWERSHELL,
        runner: cutOff,
        folder: () => FACTS,
        securityLogSink: nullSecurityLogSink(),
      });
    }).toThrow(expect.objectContaining({ verdict: "unverifiable" }));
  });

  it.each([
    ["a network drive", ["D|4|1A2B3C4D"]],
    ["an optical drive", ["D|5|1A2B3C4D"]],
    ["a drive without a root", ["D|1|"]],
    ["a drive Windows does not list", []],
    [
      "a folder that is a link or a cloud placeholder",
      ["D|3|1A2B3C4D", "F|0|1040", "V|3|439041101"],
    ],
    ["a drive on which nothing exists", ["D|3|1A2B3C4D", "V|3|439041101"]],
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
      const { runner, inputs } = host(SYSTEM);
      expect(() => {
        assertWindowsLocalVolume(path, {
          platform: "win32",
          resolvePowerShell: () => POWERSHELL,
          runner,
          securityLogSink: nullSecurityLogSink(),
        });
      }).toThrow(WindowsLocalVolumeError);
      expect(inputs).toHaveLength(1);
    },
  );

  it("refuses a folder that is really somewhere else", () => {
    for (const finalPath of [String.raw`\\server\share\Keiko`, String.raw`C:\Other\Keiko`]) {
      expect(verdict(SYSTEM, () => ({ ...FACTS, finalPath }))).toBe("not-local");
    }
  });

  it("does not mind the spelling Windows gives the same folder", () => {
    const finalPath = String.raw`c:\users\MÜLLER\keiko`;
    expect(verdict(SYSTEM, () => ({ ...FACTS, finalPath }))).toBe("local");
    const root = { ...FACTS, path: "C:\\", finalPath: "C:" };
    expect(verdict([...SYSTEM.slice(0, 1), "F|3|22", ...SYSTEM.slice(2)], () => root)).toBe(
      "local",
    );
  });

  it("takes a short name for the folder it abbreviates, but not a link or another drive", () => {
    const path = String.raw`C:\Users\MLLER~1\Keiko`;
    const short = { ...FACTS, path };
    const told = (facts: WindowsFolderFacts): string => verdict(SYSTEM, () => facts, path);
    expect(told(short)).toBe("local");
    expect(told({ ...short, linked: true })).toBe("not-local");
    expect(told({ ...short, finalPath: String.raw`D:\Keiko` })).toBe("not-local");
  });

  it("learns nothing when Node sees another folder than Windows, or cannot read it", () => {
    expect(verdict(SYSTEM, () => ({ ...FACTS, path: String.raw`C:\Users` }))).toBe("unverifiable");
    expect(verdict(SYSTEM, () => undefined)).toBe("unverifiable");
    const denied = (): never => {
      throw Object.assign(new Error("denied"), { code: "EPERM" });
    };
    expect(verdict(SYSTEM, denied)).toBe("unverifiable");
  });

  it("does not mind volumes without a medium or a file system", () => {
    expect(verdict([...SYSTEM, "V|5|", "V||"])).toBe("local");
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
    ["the volumes cannot be listed", ["D|3|1", FOLDER, "V|unavailable"]],
    ["the drive has no number", ["D|3|", FOLDER, "V|3|1"]],
    ["a drive line is something else", ["D|3|nothing", FOLDER]],
    ["a volume line is something else", [...SYSTEM, "V|3|x"]],
    ["a foreign line is among them", [...SYSTEM, "WARNING"]],
  ])("learns nothing when %s", (_label, lines) => {
    expect(verdict(lines, () => ({ ...FACTS, volumeSerial: 2n }))).toBe("unverifiable");
  });

  it("refuses for good a folder that none of the listed volumes holds", () => {
    expect(verdict(SYSTEM, () => ({ ...FACTS, volumeSerial: 78n }))).toBe("not-local");
  });

  it("learns nothing from a program that failed", () => {
    expect(verdict(SYSTEM, undefined, PATH, 1)).toBe("unverifiable");
  });
});
