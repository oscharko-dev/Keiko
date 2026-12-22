import { describe, expect, it } from "vitest";
import { MACOS_URL_OPENER_TIMEOUT_MS, resolveMacUrlOpener } from "./macos-url-opener.js";

const PAIRING_URL =
  "http://127.0.0.1:1983/#keiko-app-session=%7B%22requestId%22%3A%22req_open-a%22%7D";
const PAGE = `file:///Users/a%20b/.keiko/browser-handoff/handoff-${"0a".repeat(16)}.html`;

describe("resolveMacUrlOpener", () => {
  it("gives the URL to Apple's osascript on standard input and never in its arguments", () => {
    const opener = resolveMacUrlOpener(PAIRING_URL);
    expect(opener.command).toBe("/usr/bin/osascript");
    expect(opener.args.slice(0, 3)).toEqual(["-l", "JavaScript", "-e"]);
    expect(opener.args).toHaveLength(4);
    expect(opener.args.join(" ")).not.toContain("127.0.0.1");
    expect(opener.args.join(" ")).not.toContain("keiko-app-session");
    expect(opener.stdin).toBe(`${PAIRING_URL}\n`);
    expect(opener.timeoutMs).toBe(MACOS_URL_OPENER_TIMEOUT_MS);
  });

  it("asks Launch Services directly, so macOS shows no Automation permission prompt", () => {
    for (const app of [undefined, "com.google.Chrome"] as const) {
      const program = resolveMacUrlOpener(PAIRING_URL, app).args.at(-1) ?? "";
      expect(program).toContain("$.NSWorkspace.sharedWorkspace");
      expect(program).not.toMatch(/Application\(|tell application|System Events/u);
    }
  });

  it("names the requested browser and only that one", () => {
    const program = resolveMacUrlOpener(PAIRING_URL, "org.mozilla.firefox").args.at(-1) ?? "";
    expect(program).toContain('"org.mozilla.firefox"');
    expect(program).not.toContain(".openURL(");
    expect(resolveMacUrlOpener(PAIRING_URL).args.at(-1)).not.toContain("org.mozilla.firefox");
  });

  it("opens a one-shot handoff page, whose URL carries no secret, with /usr/bin/open", () => {
    expect(resolveMacUrlOpener(PAGE)).toEqual({
      command: "/usr/bin/open",
      args: [PAGE],
      timeoutMs: MACOS_URL_OPENER_TIMEOUT_MS,
    });
    expect(resolveMacUrlOpener(PAGE, "com.apple.Safari").args).toEqual([
      "-b",
      "com.apple.Safari",
      PAGE,
    ]);
  });

  it.each([
    "https://127.0.0.1:1983/",
    "http://example.com/",
    "http://127.0.0.1.example.com/",
    "http://127.0.0.1@example.com/",
    'http://127.0.0.1:1983/#a"b',
    "http://127.0.0.1:1983/#a\nb",
    "http://127.0.0.1:1983/#a\\b",
    "file:///etc/passwd",
    "file:///tmp/handoff-1.html",
    // Named like a handoff page, but not a local file.
    `https://example.com/handoff-${"0a".repeat(16)}.html`,
    "javascript:alert(1)",
    "/Applications/Calculator.app",
    "",
  ])("refuses %j", (target) => {
    expect(() => resolveMacUrlOpener(target)).toThrow("macos-url-opener-url-invalid");
  });
});
