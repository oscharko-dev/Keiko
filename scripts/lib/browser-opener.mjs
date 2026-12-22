// How the repository scripts (`dev:start`, the portable review) open a browser: the platform opener as
// a bounded child process, and the product's own rule for what that opener gets (ADR-0141).
import { spawn } from "node:child_process";
import { win32 } from "node:path";

import { macosStdinOpener } from "./macos-stdin-opener.mjs";
import { windowsStdinOpener } from "./windows-stdin-opener.mjs";

const HANDOFF_PAGE = /^file:\/\/\/.*\/handoff-[0-9a-f]{32}\.html$/u;

export function resolveExternalOpener(url, platform = process.platform) {
  // The one further attempt on a Mac that refuses osascript; the page's own URL carries no secret.
  if (platform === "darwin" && HANDOFF_PAGE.test(url)) {
    return { command: "/usr/bin/open", args: [url], timeoutMs: 20_000 };
  }
  if (platform === "darwin") return macosStdinOpener(url);
  if (platform === "win32") {
    const root = process.env.SystemRoot ?? String.raw`C:\Windows`;
    const command = win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    return { command, ...windowsStdinOpener(url) };
  }
  return { command: "xdg-open", args: [url] };
}

// `xdg-open` may live as long as the browser it started, so one that still runs after this time is
// reported as such, neither as opened nor as failed. The other openers name their own limit.
const XDG_OPEN_ANSWER_LIMIT_MS = 15_000;

/** `failure` is the product's word for it (`BrowserOpenerFailure`): it decides about a second attempt. */
function openerError(failure, message) {
  return Object.assign(new Error(message), { failure });
}

function startFailure(error) {
  const reason = error?.code ?? "unknown";
  return openerError("not-started", `the browser opener could not start (${reason})`);
}

function startOpener(opener, platform, spawnImpl) {
  try {
    return spawnImpl(opener.command, [...opener.args], {
      // A detached PowerShell host owns no console and opens no window (#4358).
      detached: platform !== "win32",
      windowsHide: true,
      stdio: [opener.stdin === undefined ? "ignore" : "pipe", "ignore", "ignore"],
    });
  } catch (error) {
    // Node throws a start that application control refuses, and reports others through the child.
    throw startFailure(error);
  }
}

/** Resolves to "opened" or "running"; rejects when the opener does not start or fails. */
export async function openExternal(url, seams = {}) {
  const platform = seams.platform ?? process.platform;
  const opener = resolveExternalOpener(url, platform);
  const child = startOpener(opener, platform, seams.spawnImpl ?? spawn);
  const answered = new Promise((resolveOpened, reject) => {
    const timer = globalThis.setTimeout(() => {
      if (opener.timeoutMs === undefined) {
        resolveOpened("running");
        return;
      }
      // Decided before the child is ended: an error of that must not change the answer.
      reject(
        openerError(
          "timeout",
          "the browser opener did not finish in time; its window may still appear",
        ),
      );
      child.kill();
    }, opener.timeoutMs ?? XDG_OPEN_ANSWER_LIMIT_MS);
    child.on("error", (error) => {
      globalThis.clearTimeout(timer);
      reject(startFailure(error));
    });
    child.once("close", (code, signal) => {
      globalThis.clearTimeout(timer);
      if (code === 0) resolveOpened("opened");
      else {
        const failure = signal === null ? "exit" : "signal";
        reject(openerError(failure, `the browser opener ended with ${String(signal ?? code)}`));
      }
    });
  });
  // Without a free file descriptor Node gives the child no input at all and reports the error above.
  // An opener that ends before reading reports itself through its exit code.
  child.stdin?.on("error", () => undefined);
  child.stdin?.end(opener.stdin);
  child.unref();
  return answered;
}

/**
 * Hands the pairing URL to the browser by the installed launcher's own rule, `deliverBrowserHandoff`
 * of the built `keiko-security`: the loopback URL itself on macOS and Windows, whose opener reads it
 * from standard input, the `file:` URL of a one-shot owner-only page in `directory` on Linux, and that
 * page once more where macOS refuses osascript. A pairing URL never goes into an argument list.
 */
export async function openPairedUrl(url, { directory, security, platform, open = openExternal }) {
  let answer = "opened";
  let refused;
  const attempt = async (target) => {
    if (refused !== undefined) console.log(`${refused.message}; trying a one-time local page.`);
    try {
      answer = await open(target, { platform });
    } catch (error) {
      if (error?.failure === undefined) throw error;
      refused = error;
      throw Object.assign(new security.BrowserOpenerError(error.failure), {
        message: error.message,
      });
    }
  };
  try {
    await security.deliverBrowserHandoff(directory, url, attempt, {
      platform,
      securityLogSink: security.unwiredSecurityLogSink(),
    });
  } catch (error) {
    if (refused === undefined || error instanceof security.BrowserOpenerError) throw error;
    // The second attempt did not get as far as an opener: its page could not be written.
    throw new Error(`${refused.message}, and no one-time page could be written`, { cause: error });
  }
  return answer;
}
