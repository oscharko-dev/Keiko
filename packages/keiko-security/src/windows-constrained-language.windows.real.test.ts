// ADR-0182 D8 on a real Windows host: the constrained programs, run by the inbox PowerShell in
// Constrained Language Mode, against real folders. Full language mode is the reference: the constrained
// answer may refuse more, never accept more. Only the mode switch ahead of the program is not production.
import { execFileSync, spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { nullSecurityLogSink } from "./log-port.js";
import { assertWindowsLocalVolume } from "./windows-local-volume.js";
import {
  inspectWindowsOwnerPrivateFiles,
  protectWindowsOwnerPrivateFile,
  windowsOwnerPrivateVerdict,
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
  const program = Buffer.from(args.at(-1) ?? "", "base64").toString("utf16le");
  return spawnSync(
    command,
    [...args.slice(0, -1), encodePowerShellProgram(`${CONSTRAIN}\n${program}`)],
    options,
  );
};

// A test runs up to four checks, and each may use its whole production limit on a slow host.
const TIMEOUT_MS = 4 * boundedPowerShellTimeoutMs(WINDOWS_OWNER_PRIVATE_TIMEOUT_MS);

describe.skipIf(process.platform !== "win32")("Windows checks under script rules", () => {
  const icacls = join(process.env.SystemRoot ?? String.raw`C:\Windows`, "System32", "icacls.exe");
  let root = "";

  // An elevated process (a hosted runner) creates files owned by Administrators; the constrained check
  // trusts only the user, so the fixture belongs to the user, as a standard user's would.
  function owned(path: string): string {
    protectWindowsOwnerPrivateFile(path, {
      securityLogSink,
      inheritToChildren: lstatSync(path).isDirectory(),
    });
    const { principal } = inspectWindowsOwnerPrivateFiles([path], {
      securityLogSink,
      runner: full,
    });
    execFileSync(icacls, [path, "/setowner", `*${principal.userSid}`], { stdio: "ignore" });
    return path;
  }

  function file(...parts: readonly string[]): string {
    const path = join(root, ...parts);
    writeFileSync(path, "{}");
    return owned(path);
  }

  function verdict(path: string, runner: WindowsProgramRunner): string {
    const { principal, files } = inspectWindowsOwnerPrivateFiles([path], {
      securityLogSink,
      runner,
    });
    const answer = windowsOwnerPrivateVerdict(
      files[0] ?? { kind: "unavailable" },
      principal,
      lstatSync(path, { bigint: true }),
    );
    return answer.kind === "refused" ? answer.reason : answer.kind;
  }

  function locality(path: string, runner: WindowsProgramRunner): string {
    try {
      assertWindowsLocalVolume(path, { runner, securityLogSink });
      return "local";
    } catch {
      return "refused";
    }
  }

  beforeAll(() => {
    root = owned(mkdtempSync(join(homedir(), "keiko-script-rules-ü-日本-")));
  }, TIMEOUT_MS);
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it(
    "accepts the user's own private file",
    () => {
      const path = file("private [1].json");
      expect(verdict(path, full)).toBe("owner-private");
      expect(verdict(path, constrained)).toBe("owner-private");
    },
    TIMEOUT_MS,
  );

  it(
    "refuses a file others may write, as full language mode does",
    () => {
      const path = file("shared.json");
      execFileSync(icacls, [path, "/grant", "*S-1-5-32-545:(M)"], { stdio: "ignore" });
      expect(verdict(path, full)).toBe("foreign-write");
      expect(verdict(path, constrained)).toBe("foreign-write");
    },
    TIMEOUT_MS,
  );

  it(
    "refuses a private file in a folder whose entries others may replace",
    () => {
      const folder = join(root, "open");
      mkdirSync(folder);
      const path = file("open", "private.json");
      execFileSync(icacls, [folder, "/grant", "*S-1-5-32-545:(M)"], { stdio: "ignore" });
      expect(verdict(path, constrained)).toBe("unavailable");
    },
    TIMEOUT_MS,
  );

  it(
    "refuses a private file reached through a junction",
    () => {
      const folder = join(root, "real");
      mkdirSync(folder);
      file("real", "private.json");
      const junction = join(root, "junction");
      symlinkSync(folder, junction, "junction");
      expect(verdict(join(junction, "private.json"), constrained)).toBe("unavailable");
    },
    TIMEOUT_MS,
  );

  it(
    "answers for the local volume as full language mode does",
    () => {
      const share = String.raw`\\localhost\C$\Windows`;
      for (const path of [root, join(root, "not", "yet", "there"), share]) {
        expect(locality(path, constrained)).toBe(locality(path, full));
      }
      expect(locality(root, constrained)).toBe("local");
      expect(locality(share, constrained)).toBe("refused");
    },
    TIMEOUT_MS,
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
    TIMEOUT_MS,
  );
});
