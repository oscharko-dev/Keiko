// ADR-0182 D8 on a real Windows host: the constrained programs, run by the inbox PowerShell in
// Constrained Language Mode, against real folders. Full language mode is the reference: the constrained
// answer may refuse more, never accept more. Only the mode switch ahead of the program is not production.
//
// The built-in Administrator, as whom a hosted runner works, gets no ownership answer under script rules.
// CI therefore runs this file twice: as the runner's account and as a standard one, where no case is
// skipped (scripts/testing/run-windows-suite-as-standard-account.ps1).
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { nullSecurityLogSink, type SecurityLogSink } from "./log-port.js";
import { assertWindowsLocalVolume } from "./windows-local-volume.js";
import {
  inspectWindowsOwnerPrivateFiles,
  protectWindowsOwnerPrivateFile,
  windowsOwnerPrivateDirectoryVerdict,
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
  // Only PowerShell has a language mode; `whoami` and `icacls` are started as they are.
  if (!args.includes("-EncodedCommand")) return spawnSync(command, args, options);
  const program = Buffer.from(args.at(-1) ?? "", "base64").toString("utf16le");
  return spawnSync(
    command,
    [...args.slice(0, -1), encodePowerShellProgram(`${CONSTRAIN}\n${program}`)],
    options,
  );
};

const BUILT_IN_ADMINISTRATOR = /"S-1-5-21-[\d-]+-500"/u;
const system = join(process.env.SystemRoot ?? String.raw`C:\Windows`, "System32");
const builtInAdministrator =
  process.platform === "win32" &&
  BUILT_IN_ADMINISTRATOR.test(
    execFileSync(join(system, "whoami.exe"), ["/user", "/fo", "csv", "/nh"], { encoding: "utf8" }),
  );
const itWithOwnAccount = it.skipIf(builtInAdministrator);

// Each check may use its whole production limit on a slow host, and the first constrained one starts
// two programs.
const timeoutFor = (checks: number): number =>
  (checks + 1) * boundedPowerShellTimeoutMs(WINDOWS_OWNER_PRIVATE_TIMEOUT_MS);

describe.skipIf(process.platform !== "win32")("Windows checks under script rules", () => {
  const icacls = join(system, "icacls.exe");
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

  function verdict(
    path: string,
    runner: WindowsProgramRunner,
    sink: SecurityLogSink = securityLogSink,
  ): string {
    const { principal, files } = inspectWindowsOwnerPrivateFiles([path], {
      securityLogSink: sink,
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
  }, timeoutFor(1));
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  itWithOwnAccount(
    "accepts the user's own private file",
    () => {
      const path = file("private [1].json");
      expect(verdict(path, full)).toBe("owner-private");
      expect(verdict(path, constrained)).toBe("owner-private");
    },
    timeoutFor(2),
  );

  itWithOwnAccount(
    "refuses a file others may write, as full language mode does",
    () => {
      const path = file("shared.json");
      execFileSync(icacls, [path, "/grant", "*S-1-5-32-545:(M)"], { stdio: "ignore" });
      expect(verdict(path, full)).toBe("foreign-write");
      expect(verdict(path, constrained)).toBe("foreign-write");
    },
    timeoutFor(2),
  );

  itWithOwnAccount(
    "refuses a private file in a folder from the moment others may replace its entries",
    () => {
      const folder = join(root, "open");
      mkdirSync(folder);
      const path = file("open", "private.json");
      expect(verdict(path, constrained)).toBe("owner-private");
      execFileSync(icacls, [folder, "/grant", "*S-1-5-32-545:(M)"], { stdio: "ignore" });
      expect(verdict(path, constrained)).toBe("unavailable");
    },
    timeoutFor(2),
  );

  itWithOwnAccount(
    "follows a junction above the file, and judges the folders behind it",
    () => {
      const folder = join(root, "real");
      mkdirSync(folder);
      file("real", "private.json");
      const junction = join(root, "junction");
      symlinkSync(folder, junction, "junction");
      const path = join(junction, "private.json");
      expect(verdict(path, constrained)).toBe(verdict(path, full));
      expect(verdict(path, constrained)).toBe("owner-private");
      execFileSync(icacls, [folder, "/grant", "*S-1-5-32-545:(M)"], { stdio: "ignore" });
      expect(verdict(path, constrained)).toBe("unavailable");
    },
    timeoutFor(4),
  );

  itWithOwnAccount(
    "judges the folders behind a substituted drive",
    () => {
      const above = join(root, "above");
      const folder = join(above, "substituted");
      mkdirSync(folder, { recursive: true });
      file("above", "substituted", "private.json");
      const subst = join(system, "subst.exe");
      const drive = ["B:", "K:", "Q:", "R:", "Y:"].find((letter) => !existsSync(`${letter}\\`));
      if (drive === undefined) throw new Error("no free drive letter");
      execFileSync(subst, [drive, folder], { stdio: "ignore" });
      try {
        const path = `${drive}\\private.json`;
        expect(verdict(path, constrained)).toBe("owner-private");
        // The substituted folder itself stays private: only the resolved path leads through this one.
        execFileSync(icacls, [above, "/grant", "*S-1-5-32-545:(M)"], { stdio: "ignore" });
        expect(verdict(path, constrained)).toBe("unavailable");
      } finally {
        execFileSync(subst, [drive, "/D"], { stdio: "ignore" });
      }
    },
    timeoutFor(2),
  );

  // Node does not see the second kind, a junction by volume name, as a link.
  itWithOwnAccount(
    "judges a link itself, never what it leads to",
    () => {
      const folder = join(root, "behind");
      mkdirSync(folder);
      owned(folder);
      const volume = execFileSync(join(system, "mountvol.exe"), [`${root.slice(0, 2)}\\`, "/L"], {
        encoding: "utf8",
      }).trim();
      const links = [folder, `${volume}${folder.slice(3)}`].map((target, index) => {
        const link = join(root, `link-${String(index)}`);
        const made = spawnSync(
          join(system, "cmd.exe"),
          ["/d", "/s", "/c", `"mklink /J "${link}" "${target}""`],
          { stdio: "ignore", windowsVerbatimArguments: true },
        );
        expect(made.status).toBe(0);
        return link;
      });
      const { principal, files } = inspectWindowsOwnerPrivateFiles([...links, folder], {
        securityLogSink,
        runner: constrained,
      });
      const verdicts = [...links, folder].map((path, index) => {
        const answer = windowsOwnerPrivateDirectoryVerdict(
          files[index] ?? { kind: "unavailable" },
          principal,
          lstatSync(path, { bigint: true }),
        );
        return answer.kind === "refused" ? answer.reason : answer.kind;
      });
      expect(verdicts).toEqual(["not-directory", "not-directory", "owner-private"]);
    },
    timeoutFor(2),
  );

  itWithOwnAccount(
    "answers for the folders of a stock Windows as full language mode does",
    () => {
      const chain = ["C:\\", String.raw`C:\Users`, homedir(), root];
      const judge = (runner: WindowsProgramRunner): readonly string[] => {
        const { principal, files } = inspectWindowsOwnerPrivateFiles(chain, {
          securityLogSink,
          runner,
        });
        return chain.map((path, index) => {
          const answer = windowsOwnerPrivateDirectoryVerdict(
            files[index] ?? { kind: "unavailable" },
            principal,
            lstatSync(path, { bigint: true }),
            "directory-ancestor",
          );
          return answer.kind === "refused" ? answer.reason : answer.kind;
        });
      };
      const accepted = chain.map(() => "owner-private");
      expect(judge(full)).toEqual(accepted);
      expect(judge(constrained)).toEqual(accepted);
    },
    timeoutFor(2),
  );

  itWithOwnAccount(
    "sees a hidden folder like any other",
    () => {
      const folder = join(root, "hidden");
      mkdirSync(folder);
      const path = file("hidden", "private.json");
      execFileSync(join(system, "attrib.exe"), ["+h", folder], { stdio: "ignore" });
      expect(verdict(path, constrained)).toBe("owner-private");
      expect(locality(folder, constrained)).toBe("local");
    },
    timeoutFor(2),
  );

  // Windows prints that account without saying of which computer, so nothing proves whose file it is.
  it(
    "judges nothing for the built-in Administrator, and says so",
    () => {
      const path = file("administrator.json");
      expect(verdict(path, full)).toBe("owner-private");
      const events: unknown[] = [];
      const runner: WindowsProgramRunner = (command, args, options) => {
        const result = constrained(command, args, options);
        return command.toLowerCase().endsWith("whoami.exe") && !builtInAdministrator
          ? { ...result, stdout: '"computer\\administrator","S-1-5-21-1-2-3-500"\r\n' }
          : result;
      };
      expect(verdict(path, runner, { write: (event) => events.push(event) })).toBe("unavailable");
      expect(JSON.stringify(events)).toContain('"account-ambiguous"');
    },
    timeoutFor(2),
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
