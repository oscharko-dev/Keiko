// The one macOS command that hands a URL to a browser (ADR-0141). `/usr/bin/open <url>` puts the URL
// into an argument list, which every process of the same user can read (`KERN_PROCARGS2`), a confined
// native run included. A page in Keiko's state kept the URL out of that list, but a managed browser
// that refuses `file:` pages by policy could then not open Keiko at all.
//
// So the opener is Apple's own `/usr/bin/osascript` with a fixed program: it reads the URL from its
// standard input and gives it to Launch Services, which delivers it to the browser as an Apple event.
// No process carries the URL in its arguments, the browser included. The program asks
// `NSWorkspace` directly instead of telling another application to open something, so macOS shows no
// Automation permission prompt. Nothing is installed, compiled or written: application control sees
// two binaries that ship with macOS.
import { isBrowserHandoffPageUrl } from "./browser-handoff-page.js";
import { isLoopbackBrowserUrl } from "./loopback-browser-url.js";

/** How long a caller waits for the opener: Launch Services answers once the browser was asked. */
export const MACOS_URL_OPENER_TIMEOUT_MS = 20_000;

export type MacBrowserApp =
  "com.google.Chrome" | "org.mozilla.firefox" | "com.microsoft.edgemac" | "com.apple.Safari";

export interface MacUrlOpener {
  readonly command: string;
  readonly args: readonly string[];
  /** What the caller writes to the opener's standard input, then closes: the URL and a line feed. */
  readonly stdin?: string;
  readonly timeoutMs: number;
}

// `openURL` and its named-browser form answer whether Launch Services took the URL. A program that
// throws makes osascript exit 1, so an empty input or a refused URL is a failed opener, never a
// silent one. 65536 is `NSWorkspaceLaunchDefault`.
function openerProgram(app: MacBrowserApp | undefined): string {
  const open =
    app === undefined
      ? "$.NSWorkspace.sharedWorkspace.openURL(url)"
      : "$.NSWorkspace.sharedWorkspace" +
        ".openURLsWithAppBundleIdentifierOptionsAdditionalEventParamDescriptorLaunchIdentifiers(" +
        `$.NSArray.arrayWithObject(url), "${app}", 65536, $(), null)`;
  return `ObjC.import("AppKit");
function run() {
  const input = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  const text = ObjC.unwrap($.NSString.alloc.initWithDataEncoding(input, $.NSUTF8StringEncoding));
  const line = (text || "").trim();
  if (line === "") throw new Error("keiko-url-missing");
  const url = $.NSURL.URLWithString(line);
  if (!${open}) throw new Error("keiko-url-not-opened");
}`;
}

/**
 * The opener for `target` in the default browser, or in `app`: the loopback URL travels as `stdin`,
 * never in `args`. A one-shot handoff page's own `file:` URL carries no secret and goes to
 * `/usr/bin/open`; that is the fallback for a Mac whose application control refuses osascript.
 */
export function resolveMacUrlOpener(target: string, app?: MacBrowserApp): MacUrlOpener {
  if (isBrowserHandoffPageUrl(target)) {
    return {
      command: "/usr/bin/open",
      args: app === undefined ? [target] : ["-b", app, target],
      timeoutMs: MACOS_URL_OPENER_TIMEOUT_MS,
    };
  }
  if (!isLoopbackBrowserUrl(target)) throw new TypeError("macos-url-opener-url-invalid");
  return {
    command: "/usr/bin/osascript",
    args: ["-l", "JavaScript", "-e", openerProgram(app)],
    stdin: `${target}\n`,
    timeoutMs: MACOS_URL_OPENER_TIMEOUT_MS,
  };
}
