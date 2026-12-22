// ADR-0141: the macOS qualification of the browser opener's standard-input handoff, run by the real
// osascript. A stand-in for the shared workspace, defined ahead of the production program, records
// what it receives, so no browser opens; the program and the stdin delivery are the production ones.
// Runs only on a macOS host.
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { resolveMacUrlOpener, type MacBrowserApp } from "./macos-url-opener.js";

const URL = "http://127.0.0.1:1983/#keiko-app-session=%7B%22requestId%22%3A%22req_open-a%22%7D";

// `$.NSWorkspace.sharedWorkspace` is the program's one door to Launch Services.
const RECORDER = `const received = [];
const recorder = {
  openURL: (url) => (received.push(ObjC.unwrap(url.absoluteString)), ANSWER),
  openURLsWithAppBundleIdentifierOptionsAdditionalEventParamDescriptorLaunchIdentifiers: (
    urls, app) => (received.push(app, ObjC.unwrap(urls.objectAtIndex(0).absoluteString)), ANSWER),
};`;

function run(
  input: string,
  options: { readonly app?: MacBrowserApp; readonly answer?: boolean } = {},
): { readonly status: number | null; readonly stdout: string } {
  const opener = resolveMacUrlOpener(URL, options.app);
  const production = opener.args.at(-1) ?? "";
  const program = production
    .replace("$.NSWorkspace.sharedWorkspace", "recorder")
    .replace(/\}$/u, '  return received.join(" ");\n}');
  expect(program).toContain("recorder.");
  const recorder = RECORDER.replaceAll("ANSWER", String(options.answer ?? true));
  return spawnSync(opener.command, [...opener.args.slice(0, -1), `${recorder}\n${program}`], {
    input,
    encoding: "utf8",
    timeout: opener.timeoutMs,
  });
}

describe.skipIf(process.platform !== "darwin")("macOS browser opener stdin handoff", () => {
  it("reads the exact URL from standard input and hands it to Launch Services unchanged", () => {
    const result = run(resolveMacUrlOpener(URL).stdin ?? "");
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(URL);
  });

  it("hands the URL to the one named browser", () => {
    const result = run(`${URL}\n`, { app: "com.apple.Safari" });
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(`com.apple.Safari ${URL}`);
  });

  it("fails when standard input carries no URL or Launch Services refuses it", () => {
    expect(run("").status).toBe(1);
    expect(run(`${URL}\n`, { answer: false }).status).toBe(1);
  });

  // The named form asks for a browser that is not there: the real Launch Services answer, no window.
  it("reports a browser that is not installed as a failure", () => {
    const opener = resolveMacUrlOpener(URL, "com.google.Chrome");
    const args = opener.args.map((arg) =>
      arg.replace("com.google.Chrome", "dev.oscharko.keiko.not-installed"),
    );
    const result = spawnSync(opener.command, args, { input: opener.stdin, encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("keiko-url-not-opened");
    expect(result.stderr).not.toContain("keiko-app-session");
  });
});
