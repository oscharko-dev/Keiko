// ADR-0141: the Windows qualification of the browser opener's standard-input handoff, run by the real
// inbox PowerShell. A function named `Start-Process`, defined ahead of the production program, takes
// precedence over the cmdlet and echoes what it receives, so no browser opens; the program, its
// framing and the stdin delivery are the production ones. Runs only on a Windows host.
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  encodePowerShellProgram,
  WINDOWS_PROGRAM_STARTED_MARKER,
} from "./windows-powershell-program.js";
import { resolveWindowsUrlOpener } from "./windows-url-opener.js";

const URL = "http://127.0.0.1:1983/#keiko-app-session=%7B%22requestId%22%3A%22req_open-a%27b%22%7D";

// The stand-in writes through .NET: a cmdlet such as `Write-Output` would load a module inside the
// time limit, which the production program never does, and could fail for that reason alone. It
// reports whether the module of the real `Start-Process` was loaded by then.
const ECHO_START_PROCESS =
  "function Start-Process { param($FilePath, $ArgumentList) " +
  "[Console]::Out.WriteLine('module=' + ($null -ne (Get-Module Microsoft.PowerShell.Management))); " +
  "[Console]::Out.WriteLine('file=' + $FilePath); " +
  "if ($null -ne $ArgumentList) { [Console]::Out.WriteLine('arg=' + $ArgumentList) } }";

function withoutBrowserStart(args: readonly string[]): string[] {
  const program = Buffer.from(args.at(-1) ?? "", "base64").toString("utf16le");
  return [...args.slice(0, -1), encodePowerShellProgram(`${ECHO_START_PROCESS}\n${program}`)];
}

function run(input: string, app?: "msedge.exe"): string {
  const opener = resolveWindowsUrlOpener(URL, process.env, app);
  return execFileSync(opener.command, withoutBrowserStart(opener.args), {
    input,
    encoding: "utf8",
    timeout: opener.timeoutMs,
    windowsHide: true,
  });
}

describe.skipIf(process.platform !== "win32")("Windows browser opener stdin handoff", () => {
  it("reads the exact URL from standard input and hands it to Start-Process unchanged", () => {
    const opener = resolveWindowsUrlOpener(URL, process.env);
    const lines = run(opener.stdin).split(/\r?\n/u);
    expect(lines[0]).toBe(WINDOWS_PROGRAM_STARTED_MARKER);
    expect(lines).toContain(`file=${URL}`);
  });

  it("has loaded the module of Start-Process before its time limit starts", () => {
    const lines = run(resolveWindowsUrlOpener(URL, process.env).stdin).split(/\r?\n/u);
    expect(lines).toContain("module=True");
  });

  it("passes the URL as the fixed browser's single argument", () => {
    const opener = resolveWindowsUrlOpener(URL, process.env, "msedge.exe");
    const lines = run(opener.stdin, "msedge.exe").split(/\r?\n/u);
    expect(lines).toContain("file=msedge.exe");
    expect(lines).toContain(`arg=${URL}`);
  });

  it("opens nothing and exits 3 when standard input carries no URL", () => {
    let status: number | null | undefined;
    try {
      run("");
    } catch (error) {
      status = (error as { status?: number | null }).status;
    }
    expect(status).toBe(3);
  });
});
