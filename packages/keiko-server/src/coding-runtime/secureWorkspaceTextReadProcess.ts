import { isAbsolute, win32 } from "node:path";
import {
  isWindowsProgramCreationRefusalCode,
  type WindowsLaunchProbeOutcome,
} from "./windowsProgramProbe.js";
import { HelperNotCreated } from "./nativeChildCreation.js";
import { isCreationRefusal } from "./windowsUnguardedRuntime.js";
import {
  SECURE_WORKSPACE_TEXT_READ_MAX_RESPONSE_BYTES,
  SECURE_WORKSPACE_NATIVE_MAX_RESPONSE_BYTES,
  SECURE_WORKSPACE_TEXT_SNAPSHOT_MAX_RESPONSE_BYTES,
} from "./secureWorkspaceTextReadProtocol.js";

export interface SecureWorkspaceReadPlatform {
  readonly os: string;
  readonly arch: string;
}

export interface SecureWorkspaceTextReadProcess {
  /** A one-shot supervised invocation. Implementations must await child reaping before settling. */
  run(request: {
    readonly stdin: Uint8Array;
    readonly signal: AbortSignal;
    readonly correlationId?: string | undefined;
  }): Promise<Uint8Array>;
}

/**
 * Server-owned process factory seam. The request deliberately has no executable, argv,
 * cwd, environment, root or path field; production wiring owns those outside consumers.
 */
export interface SecureWorkspaceTextReadProcessFactory {
  /** Secret-free identification of the verified Windows reader before any file request. */
  probeWindowsStart?(
    artifact: import("./secureWorkspaceTextReadArtifact.js").SecureWorkspaceTextReadArtifact,
    signal: AbortSignal,
    correlationId?: string,
  ): Promise<WindowsLaunchProbeOutcome>;
  /** Positive proof of a missing executable, independent of byte and signature verification. */
  missing?(
    artifact: import("./secureWorkspaceTextReadArtifact.js").SecureWorkspaceTextReadArtifact,
    signal: AbortSignal | undefined,
  ): Promise<boolean>;
  create(
    artifact: import("./secureWorkspaceTextReadArtifact.js").SecureWorkspaceTextReadArtifact,
  ): SecureWorkspaceTextReadProcess;
}

export interface SecureWorkspaceReadChild {
  readonly stdout: {
    on(event: "data", listener: (chunk: Uint8Array) => void): unknown;
    on(event: "error", listener: () => void): unknown;
  };
  readonly stderr: SecureWorkspaceReadChild["stdout"];
  readonly stdin: { end(data: Uint8Array): void };
  on(event: "error" | "close", listener: (code?: number | null) => void): unknown;
  kill(): void;
  /** Must resolve only after the process and its pipes are reaped/closed. */
  reap(): Promise<void>;
}

export interface SecureWorkspaceReadProcessSpawn {
  spawn(request: {
    readonly command: string;
    readonly args: readonly [];
    readonly shell: false;
    readonly cwd: string;
    readonly env: Readonly<Record<string, never>>;
  }): SecureWorkspaceReadChild;
}

export interface SecureWorkspaceReadProcessPortDeps {
  /** Absolute path obtained by trusted server install-state resolution, never consumer input. */
  readonly executable: string;
  /** Fixed safe server-owned directory, never the workspace root. */
  readonly cwd: string;
  readonly spawn: SecureWorkspaceReadProcessSpawn;
  readonly windows?: true;
  readonly snapshotProtocol?: "KSR2/KSS2";
  readonly nativeProtocol?: "KSR3/KSS3";
}

/** Constructs the private one-shot launch seam with no shell, PATH, argv, or inherited environment. */
export function createSecureWorkspaceReadProcessPort(
  input: SecureWorkspaceReadProcessPortDeps | SecureWorkspaceTextReadProcess["run"],
): SecureWorkspaceTextReadProcess {
  if (typeof input === "function") return Object.freeze({ run: input });
  if (!isAbsoluteFixedPath(input.executable) || !isAbsoluteFixedPath(input.cwd))
    throw new Error("secure-workspace-read-launch-not-fixed");
  return Object.freeze({
    run: (request: { readonly stdin: Uint8Array; readonly signal: AbortSignal }) =>
      runOneShot(input, request),
  });
}

function isAbsoluteFixedPath(value: string): boolean {
  return isAbsolute(value) || win32.isAbsolute(value);
}

// Leave room for process scheduling under load while keeping a hung helper bounded well inside
// the governed tool bridge's 30-second deadline.
export const SECURE_WORKSPACE_TEXT_READ_TIMEOUT_MS = 15_000;
export const SECURE_WORKSPACE_TEXT_READ_MAX_LIVE = 8;

export class SecureWorkspaceReadProcessError extends Error {
  public constructor(
    readonly reason:
      | "protocol-invalid"
      | "process-failed"
      | "cancelled"
      | "launch-refused"
      | "launch-missing"
      | "interrupted",
    message = `secure-workspace-read-${reason}`,
  ) {
    super(message);
  }
}

// Only failure to create a process can be an OS launch refusal. Node reports Windows
// application control as UNKNOWN. A disappearing executable is never a policy decision.
async function launchFailure(cause: unknown, windows: boolean): Promise<never> {
  const failure = cause instanceof HelperNotCreated ? await cause.creationError : cause;
  if (failure instanceof Error && "code" in failure && failure.code === "ENOENT")
    throw new SecureWorkspaceReadProcessError(
      "launch-missing",
      "secure-workspace-read-spawn-failed",
    );
  if (
    failure instanceof Error &&
    "code" in failure &&
    (windows
      ? isWindowsProgramCreationRefusalCode(failure.code)
      : isCreationRefusal(failure.code) && failure.code !== "UNKNOWN")
  )
    throw new SecureWorkspaceReadProcessError("launch-refused");
  throw new Error("secure-workspace-read-spawn-failed");
}

// eslint-disable-next-line max-lines-per-function
function runOneShot(
  deps: SecureWorkspaceReadProcessPortDeps,
  request: { readonly stdin: Uint8Array; readonly signal: AbortSignal },
): Promise<Uint8Array> {
  const responseLimit = responseByteLimit(deps, request.stdin);
  if (responseLimit === undefined)
    return Promise.reject(new SecureWorkspaceReadProcessError("protocol-invalid"));
  // eslint-disable-next-line max-lines-per-function
  return new Promise((resolve, reject) => {
    let child: SecureWorkspaceReadChild;
    const stdout: Uint8Array[] = [];
    let stdoutBytes = 0;
    let settled = false;
    const finish = async (error?: Error): Promise<void> => {
      if (settled) return;
      settled = true;
      request.signal.removeEventListener("abort", abort);
      try {
        await child.reap();
      } catch {
        stdout.forEach((chunk) => chunk.fill(0));
        reject(new SecureWorkspaceReadProcessError("process-failed"));
        return;
      }
      if (error !== undefined) {
        stdout.forEach((chunk) => chunk.fill(0));
        reject(error);
        return;
      }
      const result = Buffer.concat(stdout);
      stdout.forEach((chunk) => chunk.fill(0));
      resolve(result);
    };
    // Record the cause before a synchronous kill can deliver a silent close.
    const stop = (error: SecureWorkspaceReadProcessError): void => {
      if (settled) return;
      void finish(error);
      child.kill();
    };
    const abort = (): void => {
      stop(new SecureWorkspaceReadProcessError("cancelled", "secure-workspace-read-aborted"));
    };
    try {
      child = deps.spawn.spawn({
        command: deps.executable,
        args: [],
        shell: false,
        cwd: deps.cwd,
        env: {},
      });
    } catch (cause) {
      resolve(launchFailure(cause, deps.windows === true));
      return;
    }
    child.stdout.on("data", (chunk) => {
      if (settled) {
        chunk.fill(0);
        return;
      }
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > responseLimit) {
        chunk.fill(0);
        stop(
          new SecureWorkspaceReadProcessError("protocol-invalid", "secure-workspace-read-aborted"),
        );
      } else {
        try {
          stdout.push(Buffer.from(chunk));
        } finally {
          chunk.fill(0);
        }
      }
    });
    const pipeFailed = (): void => {
      stop(new SecureWorkspaceReadProcessError("process-failed"));
    };
    child.stdout.on("error", pipeFailed);
    child.stderr.on("error", pipeFailed);
    child.stderr.on("data", (chunk) => {
      chunk.fill(0);
      stop(new SecureWorkspaceReadProcessError("protocol-invalid", "secure-workspace-read-stderr"));
    });
    child.on("error", () => {
      void finish(new SecureWorkspaceReadProcessError("process-failed"));
    });
    child.on("close", (code) => {
      if (code === 0) return void finish();
      const reason = code !== undefined && stdoutBytes === 0 ? "interrupted" : "process-failed";
      void finish(
        new SecureWorkspaceReadProcessError(reason, "secure-workspace-read-process-failed"),
      );
    });
    request.signal.addEventListener("abort", abort, { once: true });
    if (request.signal.aborted) abort();
    else child.stdin.end(request.stdin);
  });
}

function responseByteLimit(
  deps: SecureWorkspaceReadProcessPortDeps,
  request: Uint8Array,
): number | undefined {
  const magic = Buffer.from(request.subarray(0, 4)).toString("ascii");
  if (magic === "KSR3")
    return deps.nativeProtocol === "KSR3/KSS3"
      ? SECURE_WORKSPACE_NATIVE_MAX_RESPONSE_BYTES
      : undefined;
  if (magic === "KSR2")
    return deps.snapshotProtocol === "KSR2/KSS2"
      ? SECURE_WORKSPACE_TEXT_SNAPSHOT_MAX_RESPONSE_BYTES
      : undefined;
  return SECURE_WORKSPACE_TEXT_READ_MAX_RESPONSE_BYTES;
}
