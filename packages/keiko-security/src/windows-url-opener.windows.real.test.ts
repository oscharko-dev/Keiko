// ADR-0141: the Windows qualification of the browser opener's standard-input handoff, run by the real
// inbox PowerShell. A function named `Start-Process`, defined ahead of the production program, takes
// precedence over the cmdlet and echoes what it receives, so no browser opens; the program, its
// framing and the stdin delivery are the production ones. Runs only on a Windows host.
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  encodePowerShellProgram,
  WINDOWS_PROGRAM_STARTED_MARKER,
} from "./windows-powershell-program.js";
import { resolveWindowsUrlOpener } from "./windows-url-opener.js";

const URL = "http://127.0.0.1:1983/#keiko-app-session=%7B%22requestId%22%3A%22req_open-a%27b%22%7D";

// The stand-in only emits strings: a cmdlet such as `Write-Output` would load a module inside the
// time limit, which the production program never does, and could fail for that reason alone; a .NET
// call would fail in Constrained Language Mode. It reports whether the module of the real
// `Start-Process` was loaded by then, and the language mode it ran in.
const ECHO_START_PROCESS =
  "function Start-Process { param($FilePath, $ArgumentList) " +
  '"mode=$($ExecutionContext.SessionState.LanguageMode)"; ' +
  '"module=$($null -ne (Get-Module Microsoft.PowerShell.Management))"; ' +
  '"file=$FilePath"; if ($null -ne $ArgumentList) { "arg=$ArgumentList" } }';

// What AppLocker and WDAC script rules do to every PowerShell host. It comes first: a function keeps
// the language mode it was defined in.
const CONSTRAIN = "$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'";

type LanguageMode = "FullLanguage" | "ConstrainedLanguage";

function withoutBrowserStart(args: readonly string[], mode: LanguageMode): string[] {
  const program = Buffer.from(args.at(-1) ?? "", "base64").toString("utf16le");
  const setup =
    mode === "ConstrainedLanguage" ? [CONSTRAIN, ECHO_START_PROCESS] : [ECHO_START_PROCESS];
  return [...args.slice(0, -1), encodePowerShellProgram([...setup, program].join("\n"))];
}

interface Answer {
  readonly status: number | null;
  readonly lines: readonly string[];
}

function run(input: string, mode: LanguageMode, app?: "msedge.exe"): Answer {
  const opener = resolveWindowsUrlOpener(URL, process.env, app);
  const { status, stdout } = spawnSync(opener.command, withoutBrowserStart(opener.args, mode), {
    input,
    encoding: "utf8",
    timeout: opener.timeoutMs,
    windowsHide: true,
  });
  return { status, lines: stdout.split(/\r?\n/u) };
}

describe
  .skipIf(process.platform !== "win32")
  .each<LanguageMode>(["FullLanguage", "ConstrainedLanguage"])(
  "Windows browser opener stdin handoff in %s",
  (mode) => {
    const { stdin, successStatus } = resolveWindowsUrlOpener(URL, process.env);

    it("reads the exact URL from standard input and hands it to Start-Process unchanged", () => {
      const { status, lines } = run(stdin, mode);
      expect(status).toBe(successStatus);
      expect(lines).toContain(`mode=${mode}`);
      expect(lines).toContain(`file=${URL}`);
      // The time limit is made of .NET calls, so only full language mode has it.
      expect(lines.includes(WINDOWS_PROGRAM_STARTED_MARKER)).toBe(mode === "FullLanguage");
    });

    it("has loaded the module of Start-Process before its time limit starts", () => {
      expect(run(stdin, mode).lines).toContain("module=True");
    });

    it("passes the URL as the fixed browser's single argument", () => {
      const { lines } = run(stdin, mode, "msedge.exe");
      expect(lines).toContain("file=msedge.exe");
      expect(lines).toContain(`arg=${URL}`);
    });

    it("opens nothing and exits 3 when standard input carries no URL", () => {
      expect(run("", mode).status).toBe(3);
    });
  },
);
