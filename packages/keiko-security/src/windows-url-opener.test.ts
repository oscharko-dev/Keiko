import { describe, expect, it } from "vitest";
import { CODING_APP_SESSION_BROWSER_OPEN_WAIT_MS } from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import {
  boundedPowerShellTimeoutMs,
  WINDOWS_PROGRAM_STARTED_MARKER,
} from "./windows-powershell-program.js";
import { resolveWindowsUrlOpener, WINDOWS_URL_OPENER_TIMEOUT_MS } from "./windows-url-opener.js";

const URL = "http://127.0.0.1:1983/#keiko-app-session=%7B%22requestId%22%3A%22r%22%7D";

// A caller-supplied environment whose SystemRoot does not exist resolves the default system root
// lexically, so this suite runs on every platform (windows-system-directory.ts).
const ENV = {};

function programOf(args: readonly string[]): string[] {
  return Buffer.from(args.at(-1) ?? "", "base64")
    .toString("utf16le")
    .split("\n");
}

describe("resolveWindowsUrlOpener", () => {
  it("opens the URL through the identity-resolved inbox PowerShell, never through cmd.exe", () => {
    const opener = resolveWindowsUrlOpener(URL, ENV);
    expect(opener.command.toLowerCase()).toMatch(
      /\\system32\\windowspowershell\\v1\.0\\powershell\.exe$/u,
    );
    expect(opener.args.slice(0, 3)).toEqual(["-NoProfile", "-NonInteractive", "-EncodedCommand"]);
    expect(opener.args).toHaveLength(4);
    expect(programOf(opener.args).slice(-6)).toEqual([
      "$ErrorActionPreference = 'Stop'",
      "$keikoUrl = ''",
      "foreach ($line in $input) { $keikoUrl = $line; break }",
      "if ($keikoUrl -eq '') { exit 3 }",
      "Start-Process -FilePath $keikoUrl",
      `exit ${String(opener.successStatus)}`,
    ]);
    // A program that application control puts in PowerShell's place may well end with 0.
    expect(opener.successStatus).not.toBe(0);
  });

  // AppLocker and WDAC script rules put PowerShell into Constrained Language Mode, which refuses
  // methods of non-core types: `[Console]::In.ReadLine()` read nothing, and no browser ever opened.
  it.each([undefined, "msedge.exe"] as const)(
    "uses no .NET call outside the block that only full language mode runs (%s)",
    (app) => {
      const program = programOf(resolveWindowsUrlOpener(URL, ENV, app).args);
      const guard = program.indexOf(
        "if ($ExecutionContext.SessionState.LanguageMode -eq 'FullLanguage') {",
      );
      const end = program.indexOf("}", guard);
      expect(guard).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(guard);
      const everywhere = [...program.slice(0, guard), ...program.slice(end + 1)].join("\n");
      expect(everywhere).toContain("Start-Process");
      expect(everywhere).not.toMatch(/::|\]\$|\.\w+\(|New-Object|Add-Type/u);
    },
  );

  // ADR-0141: an argument list is readable by every process of the user. The pairing URL travels on
  // the opener's standard input only, so neither the arguments nor the program they carry name it.
  it("keeps the URL out of the opener's arguments and hands it over on standard input", () => {
    const opener = resolveWindowsUrlOpener(URL, ENV, "msedge.exe");
    expect(opener.stdin).toBe(`${URL}\n`);
    const visible = `${opener.args.join(" ")}\n${programOf(opener.args).join("\n")}`;
    expect(visible).not.toContain("keiko-app-session");
    expect(visible).not.toContain("127.0.0.1:1983");
  });

  // #4358: 5 s for PowerShell start AND Start-Process failed whenever the host needed longer.
  it("bounds Start-Process from the program's first statement and the host start separately", () => {
    const opener = resolveWindowsUrlOpener(URL, ENV);
    const program = programOf(opener.args);
    expect(WINDOWS_URL_OPENER_TIMEOUT_MS).toBe(5_000);
    // PowerShell's own search for a module can take longer than the whole 5 s, so the program turns
    // it off and loads the one module it needs by path, before the marker that starts the limit.
    expect(program[0]).toBe("$PSModuleAutoLoadingPreference = 'None'");
    expect(program[1]).toBe(
      String.raw`Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Management\Microsoft.PowerShell.Management.psd1" -ErrorAction Stop`,
    );
    expect(program[3]).toContain(WINDOWS_PROGRAM_STARTED_MARKER);
    expect(program[4]).toBe("$keikoWatchdog = [Threading.CancellationTokenSource]::new(5000)");
    expect(opener.timeoutMs).toBe(boundedPowerShellTimeoutMs(5_000));
    expect(opener.timeoutMs).toBeGreaterThan(20_000);
    // A page waits for the server's answer longer than the opener may take.
    expect(opener.timeoutMs).toBeLessThan(CODING_APP_SESSION_BROWSER_OPEN_WAIT_MS);
  });

  it("names a fixed browser executable and passes the URL read from stdin as its argument", () => {
    const opener = resolveWindowsUrlOpener(URL, ENV, "msedge.exe");
    expect(programOf(opener.args).at(-2)).toBe(
      "Start-Process -FilePath 'msedge.exe' -ArgumentList $keikoUrl",
    );
  });

  // Only Keiko's own loopback origin reaches `Start-Process`: never a program, a share, another
  // host, a line break that would end the stdin line early, or a quote, backtick or angle bracket.
  it.each([
    "http://127.0.0.1:1983/#a\ncalc",
    "http://127.0.0.1:1983/#a\rcalc",
    "http://127.0.0.1:1983/#a b",
    'http://127.0.0.1:1983/#a"b',
    "http://127.0.0.1:1983/#a`b",
    "http://127.0.0.1:1983/#a<b",
    "http://127.0.0.1:1983/#a'b",
    "https://127.0.0.1:1983/",
    "http://example.com:1983/",
    "http://127.0.0.2:1983/",
    "http://127.0.0.1.example.com/",
    "http://127.0.0.1@example.com/",
    "calc.exe",
    String.raw`\\host\share\x.exe`,
    "file:///C:/x.html",
    "",
  ])("refuses anything but Keiko's loopback origin: %j", (url) => {
    expect(() => resolveWindowsUrlOpener(url, ENV)).toThrow("windows-url-opener-url-invalid");
  });

  it.each([
    "http://127.0.0.1:1983",
    "http://localhost:1983/",
    // Port 80 disappears when the pairing URL is normalized.
    "http://127.0.0.1/#keiko-app-session=x",
    URL,
  ])("admits %j", (url) => {
    expect(resolveWindowsUrlOpener(url, ENV).stdin).toBe(`${url}\n`);
  });
});
