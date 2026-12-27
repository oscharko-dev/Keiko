// The macOS browser opener of the repository scripts. They run before the packages are built, so they
// cannot import `resolveMacUrlOpener` from keiko-security; this is the one copy they share, and its
// test holds both to the same answers (ADR-0141).
//
// An argument list is readable by every process of the user: Apple's own osascript runs a fixed
// program that reads the URL from standard input and gives it to Launch Services.
const PROGRAM = `ObjC.import("AppKit");
function run() {
  const input = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  const text = ObjC.unwrap($.NSString.alloc.initWithDataEncoding(input, $.NSUTF8StringEncoding));
  const line = (text || "").trim();
  if (line === "") throw new Error("keiko-url-missing");
  const url = $.NSURL.URLWithString(line);
  if (!$.NSWorkspace.sharedWorkspace.openURL(url)) throw new Error("keiko-url-not-opened");
}`;

// Only Keiko's own loopback origin. A URL on port 80 carries no port once it is normalized.
const LOOPBACK_URL =
  /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d{1,5})?(?:[/#][\w.~:/?#[\]@!$&()*+,;=%-]*)?$/u;

/** The osascript command that opens `url`, its standard input, and after what time to end it. */
export function macosStdinOpener(url) {
  if (!LOOPBACK_URL.test(url)) throw new TypeError("macos-url-opener-url-invalid");
  return {
    command: "/usr/bin/osascript",
    args: ["-l", "JavaScript", "-e", PROGRAM],
    stdin: `${url}\n`,
    timeoutMs: 20_000,
  };
}
