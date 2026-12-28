import { execFile, spawn, type ExecException } from "node:child_process";
import { performance } from "node:perf_hooks";
import type { EnvSource } from "@oscharko-dev/keiko-model-gateway";
import { join } from "node:path";
import {
  resolveWindowsUrlOpener,
  BROWSER_HANDOFF_DIRECTORY_NAME,
  BrowserOpenerError,
  securityErrorKind,
  startBrowserOpener,
  browserOpenerExitFailure,
  deliverBrowserHandoff,
  resolveMacUrlOpener,
  startBrowserHandoffSweeper,
  type MacBrowserApp,
  type WindowsBrowserApp,
} from "@oscharko-dev/keiko-security";
import { encodeCodingAppSessionPairingFragment } from "@oscharko-dev/keiko-contracts/runtime/coding-app-session-pairing";
import {
  mintLauncherPairingAttestation,
  SESSION_PAIRING_LAUNCHER_SECRET_ENV,
} from "./launcherSessionPairingPort.js";
import type { PairingHold } from "./pairingHold.js";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import { processServerLogSink, processServerLogSinkFor } from "../process-log-sink.js";

const BROWSERS = new Set(["default", "chrome", "firefox", "edge", "safari"] as const);
export type LauncherBrowserTarget = "default" | "chrome" | "firefox" | "edge" | "safari";
export type LauncherBrowserOutcome = "opened" | "busy" | "unavailable" | "failed" | "held";
export interface LauncherBrowser {
  readonly open: (
    target: LauncherBrowserTarget,
    origin: string,
    correlationId?: string,
  ) => Promise<LauncherBrowserOutcome>;
  /** Stops the owner's handoff-page sweeper at shutdown. */
  readonly close?: (() => void) | undefined;
}
/** A failed launch: a fixed message and the failure kind the log names, never the native error. */
export class LauncherBrowserError extends TypeError {
  public constructor(public readonly failureKind: string) {
    super("Browser launcher failed");
    this.name = "LauncherBrowserError";
  }
}
export function isLauncherBrowserTarget(value: unknown): value is LauncherBrowserTarget {
  return typeof value === "string" && BROWSERS.has(value as LauncherBrowserTarget);
}

/** Only an exact loopback origin at the server-owned public port may receive launcher proof. */
function ownsOrigin(origin: string, port: number): boolean {
  return ["localhost", "127.0.0.1"].some((host) => origin === `http://${host}:${String(port)}`);
}

export function createLauncherBrowser(input: {
  readonly secret: string;
  readonly port: number;
  readonly pairingHold: Pick<PairingHold, "issueBrowserRequestId">;
  readonly open: (
    target: LauncherBrowserTarget,
    url: string,
    correlationId?: string,
  ) => Promise<void>;
  readonly now?: () => number;
}): LauncherBrowser {
  const now = input.now ?? ((): number => performance.now());
  let nextOpen = Number.NEGATIVE_INFINITY;
  let opening = false;
  return {
    async open(target, origin, correlationId): Promise<LauncherBrowserOutcome> {
      if (!isLauncherBrowserTarget(target) || !ownsOrigin(origin, input.port)) return "unavailable";
      const time = now();
      if (opening || time < nextOpen) return "busy";
      const requestId = input.pairingHold.issueBrowserRequestId();
      if (requestId === undefined) return "held";
      nextOpen = time + 10_000;
      opening = true;
      try {
        const proof = mintLauncherPairingAttestation({
          secret: input.secret,
          requestId,
          issuedAtMs: Date.now(),
        });
        await input.open(
          target,
          `${origin}/${encodeCodingAppSessionPairingFragment(proof)}`,
          correlationId,
        );
        return "opened";
      } catch (error) {
        // Native errors may include the proof-bearing URL. Only a closed failure kind leaves this port.
        throw new LauncherBrowserError(securityErrorKind(error));
      } finally {
        opening = false;
      }
    },
  };
}

/** No shell, caller-selected executable, URL destination, or extra arguments. */
export function nativeBrowserCommand(
  target: LauncherBrowserTarget,
  url: string,
  platform: NodeJS.Platform,
): NativeBrowserCommand | undefined {
  if (platform === "darwin") {
    const apps: Record<LauncherBrowserTarget, MacBrowserApp | undefined> = {
      default: undefined,
      chrome: "com.google.Chrome",
      firefox: "org.mozilla.firefox",
      edge: "com.microsoft.edgemac",
      safari: "com.apple.Safari",
    };
    return resolveMacUrlOpener(url, apps[target]);
  }
  if (platform === "win32") {
    if (target === "safari") return undefined;
    const apps: Record<Exclude<LauncherBrowserTarget, "safari">, WindowsBrowserApp | undefined> = {
      default: undefined,
      chrome: "chrome.exe",
      firefox: "firefox.exe",
      edge: "msedge.exe",
    };
    const app = apps[target];
    // The shared Windows opener bounds `Start-Process` from the program's first statement and the
    // inbox PowerShell host start separately (#4358); 5 s for both killed it before it ran.
    return resolveWindowsUrlOpener(url, process.env, app);
  }
  if (platform !== "linux" || target === "safari") return undefined;
  return {
    command: {
      default: "xdg-open",
      chrome: "google-chrome",
      firefox: "firefox",
      edge: "microsoft-edge",
    }[target],
    args: [url],
  };
}

function desktopEnvironment(): NodeJS.ProcessEnv {
  // Browser processes need their desktop environment, never Keiko's launcher or provider secrets.
  return Object.fromEntries(
    [
      "PATH",
      "HOME",
      "USER",
      "LOGNAME",
      "SystemRoot",
      "SYSTEMROOT",
      "WINDIR",
      "TEMP",
      "TMP",
      "DISPLAY",
      "WAYLAND_DISPLAY",
      "XDG_RUNTIME_DIR",
      "DBUS_SESSION_BUS_ADDRESS",
    ].flatMap((key) => (process.env[key] === undefined ? [] : [[key, process.env[key]]])),
  );
}

/**
 * What an opener may print before it is ended. Its output is never read: a few warnings of the
 * system's own libraries or PowerShell's progress records must not end one that works.
 */
const OPENER_OUTPUT_MAX_BYTES = 1024 * 1024;

/**
 * `killed` is this process ending the opener at its time limit, and too much output ends it as well;
 * both leave undecided whether the window opens. Any other string code is a failed start.
 */
function nativeOpenerError(error: ExecException): BrowserOpenerError {
  // An opener that cannot be ended at its limit is reported with the error of ending it.
  if (error.killed === true || (error as NodeJS.ErrnoException).syscall === "kill")
    return new BrowserOpenerError("timeout");
  if (String(error.code) === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
    return new BrowserOpenerError("timeout", { code: "opener-output-limit" });
  if (typeof error.code === "string") return new BrowserOpenerError("not-started", error);
  return new BrowserOpenerError(browserOpenerExitFailure(error.code ?? null, error.signal));
}

interface NativeBrowserCommand {
  readonly command: string;
  readonly args: readonly string[];
  readonly stdin?: string;
  readonly timeoutMs?: number;
  /** The exit status that means "opened"; 0 where the opener names none. */
  readonly successStatus?: number;
}

/**
 * A browser binary may own its window for hours. Bound the spawn acknowledgement, never kill the
 * launched browser when the short handoff budget ends.
 */
function spawnLinuxBrowser(command: NativeBrowserCommand, env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = startBrowserOpener(() =>
      spawn(command.command, command.args, { shell: false, detached: true, stdio: "ignore", env }),
    );
    const timer = setTimeout(() => {
      // Decided before the child is ended: an error of that must not change the answer.
      reject(new BrowserOpenerError("timeout"));
      child.kill();
    }, 5_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new BrowserOpenerError("not-started", { code: securityErrorKind(error) }));
    });
    child.once("spawn", () => {
      clearTimeout(timer);
      child.unref();
      resolve();
    });
  });
}

/**
 * The macOS and Windows openers read the URL from standard input, never from their arguments
 * (ADR-0141). The server owns no console on Windows, so an opener started without `windowsHide`
 * would get a console window of its own on every "Connect browser" click (#4621).
 */
function runOpener(command: NativeBrowserCommand, env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = startBrowserOpener(() =>
      execFile(
        command.command,
        command.args,
        {
          shell: false,
          timeout: command.timeoutMs ?? 5_000,
          maxBuffer: OPENER_OUTPUT_MAX_BYTES,
          env,
          windowsHide: true,
        },
        (error) => {
          const status = error === null ? 0 : error.code;
          if (status === (command.successStatus ?? 0)) resolve();
          else if (error === null) reject(new BrowserOpenerError("exit"));
          else reject(nativeOpenerError(error));
        },
      ),
    );
    // An opener that exits before reading reports its own failure through the callback above.
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(command.stdin ?? "");
  });
}

function openNativeBrowser(target: LauncherBrowserTarget, url: string): Promise<void> {
  const command = nativeBrowserCommand(target, url, process.platform);
  if (command === undefined)
    return Promise.reject(new BrowserOpenerError("not-started", { code: "browser-unsupported" }));
  const env = desktopEnvironment();
  return process.platform === "linux" ? spawnLinuxBrowser(command, env) : runOpener(command, env);
}

/**
 * `stateRoot` is Keiko's own runtime state, which a native run cannot read. What the opener gets is
 * decided by `deliverBrowserHandoff` (ADR-0141): the loopback URL on the macOS or Windows opener's
 * standard input, a one-shot page in that state on Linux or where macOS refuses the opener.
 */
export function resolveLauncherBrowser(
  env: EnvSource,
  stateRoot: string,
  pairingHold: PairingHold,
): LauncherBrowser | undefined {
  const secret = env[SESSION_PAIRING_LAUNCHER_SECRET_ENV];
  const port = Number(env.KEIKO_UI_PORT);
  if (
    env.NODE_ENV === "test" ||
    secret === undefined ||
    secret.length < 32 ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  )
    return undefined;
  const handoffDirectory = join(stateRoot, BROWSER_HANDOFF_DIRECTORY_NAME);
  // This process outlives the launcher that wrote a page into Keiko's state; it removes what is left.
  const launcherState = env.KEIKO_STATE_DIR;
  const stopSweeper = startBrowserHandoffSweeper(
    launcherState === undefined || launcherState === ""
      ? [handoffDirectory]
      : [handoffDirectory, join(launcherState, BROWSER_HANDOFF_DIRECTORY_NAME)],
    processServerLogSink(),
  );
  const browser = createLauncherBrowser({
    secret,
    port,
    pairingHold,
    open: (target, url, correlationId) =>
      deliverBrowserHandoff(handoffDirectory, url, (opened) => openNativeBrowser(target, opened), {
        securityLogSink: processServerLogSinkFor(correlationId ?? UNKNOWN_CORRELATION_ID),
      }),
  });
  return { ...browser, close: stopSweeper };
}
