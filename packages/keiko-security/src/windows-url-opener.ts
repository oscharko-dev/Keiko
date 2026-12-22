// The one Windows command that hands a URL to a browser (#4358). `keiko start --open`, the running
// UI's browser request and the server's one-click connection each built this command themselves and
// each waited 5 s for it, a limit that also covered the inbox PowerShell host coming up. With a host
// that needs 6.5 to 20 s to start, the launcher reported a failed hand-off (and the server killed
// the opener before it ran) although nothing was wrong with the browser.
//
// `cmd /c start` percent-expands its argument and would corrupt a percent-encoded pairing fragment
// (#2478), so the URL never travels through cmd.exe. It does not travel in the opener's arguments
// either: the fixed program reads it from the opener's standard input, so a pairing URL never
// appears in the PowerShell host's command line (ADR-0141). `Start-Process` keeps its own limit,
// counted from the program's first statement, and the host start is bounded separately.
//
// Application control with script rules (AppLocker, WDAC) runs PowerShell in Constrained Language
// Mode, which refuses methods of `[Console]` and of every other type outside a short core list. The
// program therefore reads its input through PowerShell's own `$input`, never through `[Console]::In`.
// The inner limit needs such methods too: there only the caller's `timeoutMs` bounds the opener, and
// every caller ends it then.
import { isLoopbackBrowserUrl } from "./loopback-browser-url.js";
import {
  boundedConstrainedPowerShellProgram,
  boundedPowerShellTimeoutMs,
  encodePowerShellProgram,
} from "./windows-powershell-program.js";
import { resolveWindowsPowerShellExecutable } from "./windows-system-directory.js";

// `Start-Process` lives in a module that PowerShell loads on first use. The first PowerShell a person
// starts also prepares its module list ("Preparing modules for first use"), which took more than 5 s
// on a native x64 host: the limit below then ended the program before it had opened anything. So the
// module is loaded before the start marker, as part of the host coming up.
const PREPARATION = "Import-Module Microsoft.PowerShell.Management -ErrorAction Stop";

/**
 * The limit on `Start-Process` itself, counted from the program's first statement. It applies in Full
 * Language Mode only.
 */
export const WINDOWS_URL_OPENER_TIMEOUT_MS = 5_000;

export type WindowsBrowserApp = "chrome.exe" | "firefox.exe" | "msedge.exe";

export interface WindowsUrlOpener {
  readonly command: string;
  readonly args: readonly string[];
  /**
   * What the caller writes to the opener's standard input, then closes: the URL and one line feed.
   * The opener reads the URL only from there, so a caller that does not write it opens nothing.
   */
  readonly stdin: string;
  /** After this the caller ends the opener: host start allowance plus its own limit. */
  readonly timeoutMs: number;
}

// The program reads the URL as data and passes it as one argument, so no quoting can let it become
// PowerShell source. An empty read (a closed or unwritten input) exits without opening anything.
function openerSource(app: WindowsBrowserApp | undefined): string {
  const start =
    app === undefined
      ? "Start-Process -FilePath $keikoUrl"
      : `Start-Process -FilePath '${app}' -ArgumentList $keikoUrl`;
  return `$keikoUrl = ''
foreach ($line in $input) { $keikoUrl = $line; break }
if ($keikoUrl -eq '') { exit 3 }
${start}`;
}

/**
 * The identity-validated inbox PowerShell command that opens `url` in the default browser, or in
 * `app` when one of the fixed browser executables is named. The URL is returned as `stdin`, never
 * placed in `args`.
 */
export function resolveWindowsUrlOpener(
  url: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  app?: WindowsBrowserApp,
): WindowsUrlOpener {
  if (!isLoopbackBrowserUrl(url)) throw new TypeError("windows-url-opener-url-invalid");
  return {
    command: resolveWindowsPowerShellExecutable(env),
    args: [
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      encodePowerShellProgram(
        boundedConstrainedPowerShellProgram(
          openerSource(app),
          WINDOWS_URL_OPENER_TIMEOUT_MS,
          PREPARATION,
        ),
      ),
    ],
    stdin: `${url}\n`,
    timeoutMs: boundedPowerShellTimeoutMs(WINDOWS_URL_OPENER_TIMEOUT_MS),
  };
}
