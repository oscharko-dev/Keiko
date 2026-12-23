// The Windows browser opener of the repository scripts. They run before the packages are built, so
// they cannot import `resolveWindowsUrlOpener` from keiko-security; this is the one copy they share,
// and its test holds both to the same answers (ADR-0141).
//
// `cmd /c start` percent-expands its argument and would corrupt a pairing fragment (#2478), and an
// argument list is readable by every process of the user: the fixed program reads the URL from
// standard input instead. It calls no method of a .NET type such as `[Console]`, because PowerShell
// refuses those where application control enforces script rules. Its one module is loaded by path,
// because PowerShell's own search for it can take half a minute.
import { Buffer } from "node:buffer";

// Only this exit status means "opened": application control can run a program of its own in place of
// PowerShell, and that one may well end with 0.
const SUCCESS_STATUS = 86;

const PROGRAM = [
  "$PSModuleAutoLoadingPreference = 'None'",
  String.raw`Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Management\Microsoft.PowerShell.Management.psd1" -ErrorAction Stop`,
  "$ErrorActionPreference = 'Stop'",
  "$keikoUrl = ''",
  "foreach ($line in $input) { $keikoUrl = $line; break }",
  "if ($keikoUrl -eq '') { exit 3 }",
  "Start-Process -FilePath $keikoUrl",
  `exit ${SUCCESS_STATUS}`,
].join("\n");

// Only Keiko's own loopback origin. A URL on port 80 carries no port once it is normalized.
const LOOPBACK_URL =
  /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d{1,5})?(?:[/#][\w.~:/?#[\]@!$&()*+,;=%-]*)?$/u;

/** PowerShell's arguments to open `url`, its standard input, and after what time to end it. */
export function windowsStdinOpener(url) {
  if (!LOOPBACK_URL.test(url)) throw new TypeError("windows-url-opener-url-invalid");
  return {
    args: [
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(PROGRAM, "utf16le").toString("base64"),
    ],
    stdin: `${url}\n`,
    timeoutMs: 65_000,
    successStatus: SUCCESS_STATUS,
  };
}
