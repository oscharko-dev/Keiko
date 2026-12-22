// ADR-0182 D8 on a real Windows host: the constrained programs, run by the inbox PowerShell in
// Constrained Language Mode, against real folders. Full language mode is the reference. Only the mode switch ahead of the program is not production.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { nullSecurityLogSink } from "./log-port.js";
import { assertWindowsLocalVolume } from "./windows-local-volume.js";
import {
  inspectWindowsOwnerPrivateFiles,
  WINDOWS_OWNER_PRIVATE_TIMEOUT_MS,
} from "./windows-owner-private.js";
import {
  boundedPowerShellTimeoutMs,
  encodePowerShellProgram,
  type WindowsProgramRunner,
} from "./windows-powershell-program.js";
import { readWindowsProcessCommandLine } from "./windows-process-identity.js";

const securityLogSink = nullSecurityLogSink();
// What script rules do to every PowerShell host. It comes first: a function keeps the language mode it
// was defined in.
const CONSTRAIN = "$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'";

const full: WindowsProgramRunner = (command, args, options) => spawnSync(command, args, options);
const constrained: WindowsProgramRunner = (command, args, options) => {
  // Only PowerShell has a language mode; `whoami` and `icacls` are started as they are.
  if (!args.includes("-EncodedCommand")) return spawnSync(command, args, options);
  const program = Buffer.from(args.at(-1) ?? "", "base64").toString("utf16le");
  return spawnSync(
    command,
    [...args.slice(0, -1), encodePowerShellProgram(`${CONSTRAIN}\n${program}`)],
    options,
  );
};

// Each check may use its whole production limit on a slow host, and the first constrained one starts
// two programs.
const timeoutFor = (checks: number): number =>
  (checks + 1) * boundedPowerShellTimeoutMs(WINDOWS_OWNER_PRIVATE_TIMEOUT_MS);

describe.skipIf(process.platform !== "win32")("Windows checks under script rules", () => {
  const system = join(process.env.SystemRoot ?? String.raw`C:\Windows`, "System32");
  let root = "";

  function locality(path: string, runner: WindowsProgramRunner): string {
    try {
      assertWindowsLocalVolume(path, { runner, securityLogSink });
      return "local";
    } catch {
      return "refused";
    }
  }

  beforeAll(() => {
    root = mkdtempSync(join(homedir(), "keiko-script-rules-ü-日本-"));
  });
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it(
    "refuses to judge ownership, which has no answer without .NET methods",
    () => {
      const inspect = (runner: WindowsProgramRunner): unknown =>
        inspectWindowsOwnerPrivateFiles([root], { securityLogSink, runner });
      expect(inspect(full)).toMatchObject({ files: [{ kind: "facts" }] });
      expect(() => inspect(constrained)).toThrow(
        expect.objectContaining({ code: "constrained-language" }),
      );
    },
    timeoutFor(2),
  );

  it(
    "sees a hidden folder like any other",
    () => {
      const folder = join(root, "hidden");
      mkdirSync(folder);
      execFileSync(join(system, "attrib.exe"), ["+h", folder], { stdio: "ignore" });
      expect(locality(folder, constrained)).toBe("local");
    },
    timeoutFor(1),
  );

  it(
    "answers for the local volume as full language mode does",
    () => {
      const share = String.raw`\\localhost\C$\Windows`;
      mkdirSync(join(root, "target"));
      const junction = join(root, "volume-junction");
      symlinkSync(join(root, "target"), junction, "junction");
      mkdirSync(join(root, "target", "below"));
      const answers = [
        [root, "local"],
        [join(root, "not", "yet", "there"), "local"],
        [share, "refused"],
        [junction, "refused"],
        [join(junction, "below"), "refused"],
      ] as const;
      for (const [path, expected] of answers) {
        expect([path, locality(path, full)]).toEqual([path, expected]);
        expect([path, locality(path, constrained)]).toEqual([path, expected]);
      }
    },
    timeoutFor(10),
  );

  it(
    "reads the same command line, and none for a process that does not exist",
    () => {
      const read = (runner: WindowsProgramRunner): string | undefined =>
        readWindowsProcessCommandLine(process.pid, { runner, securityLogSink });
      expect(read(constrained)).toContain("node");
      expect(read(constrained)).toBe(read(full));
      expect(
        readWindowsProcessCommandLine(0xff_ff_ff_f0, { runner: constrained, securityLogSink }),
      ).toBeUndefined();
    },
    timeoutFor(4),
  );
});
