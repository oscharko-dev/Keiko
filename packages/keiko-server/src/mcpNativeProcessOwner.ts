import { execFile } from "node:child_process";
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import {
  activityLogOperationSchema,
  attachActivityLogEventRegistration,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  windowsCreationUnavailable,
  windowsHostResourcesExhausted,
} from "@oscharko-dev/keiko-security";
import { isWindowsProgramCreationRefusalCode } from "./coding-runtime/windowsProgramProbe.js";
import {
  recordProcessGuardUnavailable,
  WindowsUnguardedRuntimeTree,
  windowsUnguardedProcessHost,
} from "./coding-runtime/windowsUnguardedRuntime.js";
import { environmentVariableValue } from "@oscharko-dev/keiko-contracts/runtime/process-environment";
import {
  contentFreeErrorClass,
  emitServerDiagnostic,
  type ServerDiagnosticRecord,
  type ServerDiagnosticSink,
} from "./diagnostics-log.js";
import {
  assertMcpNativeStdioOwner,
  MCP_NATIVE_STDIO_OWNER_MAX_BYTES,
  type McpNativeStdioOwner,
} from "@oscharko-dev/keiko-mcp";
import {
  discardVerifiedHelperCopy,
  prepareVerifiedHelperExecutionCopy,
  type VerifiedHelperExecutionCopy,
} from "./coding-runtime/nativeRuntimeProcessBackend.js";
import { discoverActivatedRuntime } from "./coding-runtime/runtimeLaneDiscovery.js";
import { KEIKO_CODING_RUNTIME_DEV_LANE_ENV } from "./coding-runtime/devLanePortableCodingRuntime.js";
import { AbortDeadlineRaceError, raceAbort, raceAbortDeadline } from "./abort-race.js";
import { processServerLogSink } from "./process-log-sink.js";
import type { ServerLogEvent, ServerLogSink } from "./observability/index.js";

// Fresh verified copies can pay a cold process startup cost on Windows.
const MCP_NATIVE_OWNER_PROBE_TIMEOUT_MS = 15_000;
// Cold admission includes Windows lane attestation and private copy custody, each with OS probes.
const MCP_NATIVE_OWNER_ADMISSION_TIMEOUT_MS = 5 * 60_000;
type NativeOwnerArtifact = Parameters<typeof assertMcpNativeStdioOwner>[0];
type NativeOwnerLease = Awaited<ReturnType<McpNativeStdioOwner["acquire"]>>;

export interface McpNativeProcessOwnerSource {
  /** Inspection reads the known refusal without starting discovery. */
  readonly unsupported: () => boolean;
  readonly resolve: () => Promise<McpNativeStdioOwner | undefined>;
  readonly close: () => Promise<void>;
}

/** One installation-level capability proof, opened only by an admitted local connection. */
export function deferMcpNativeProcessOwner(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  diagnostics?: ServerDiagnosticSink,
): McpNativeProcessOwnerSource | undefined {
  if (platform !== "win32") return undefined;
  const lifetime = new AbortController();
  let pending: Promise<McpNativeStdioOwner | undefined> | undefined;
  let unsupported = false;
  return {
    unsupported: (): boolean => unsupported,
    resolve: (): Promise<McpNativeStdioOwner | undefined> => {
      if (lifetime.signal.aborted) return Promise.resolve(undefined);
      pending ??= discoverMcpNativeProcessOwner(env, platform, diagnostics, {
        signal: lifetime.signal,
      }).then((owner) => {
        unsupported = owner === undefined;
        return owner;
      });
      return pending;
    },
    close: async (): Promise<void> => {
      lifetime.abort();
      await pending;
    },
  };
}

type NativeOwnerArtifactDiscovery = (
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  diagnostics?: ServerDiagnosticSink,
) => Promise<NativeOwnerArtifact | undefined>;

interface NativeOwnerDiscoveryOptions {
  readonly signal?: AbortSignal;
  readonly discover?: NativeOwnerArtifactDiscovery;
}

export type NativeOwnerDiscoveryMessage =
  | { readonly kind: "settled"; readonly artifact: NativeOwnerArtifact | undefined }
  | { readonly kind: "activity"; readonly event: ServerLogEvent }
  | { readonly kind: "diagnostic"; readonly record: ServerDiagnosticRecord };

function forwardDiscoveryEvidence(
  message: Exclude<NativeOwnerDiscoveryMessage, { readonly kind: "settled" }>,
  diagnostics: ServerDiagnosticSink | undefined,
): void {
  if (message.kind === "diagnostic") emitServerDiagnostic(diagnostics, message.record);
  else {
    const { event } = message;
    // A worker message does not carry the event's non-enumerable registration symbol.
    processServerLogSink().write(
      attachActivityLogEventRegistration(event, activityLogOperationSchema(event.op)),
    );
  }
}

function restrictedDiscoveryEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    KEIKO_CLI_BIN_PATH:
      env.KEIKO_CLI_BIN_PATH ??
      process.argv[1] ??
      fileURLToPath(new URL("./update-install-mode.js", import.meta.url)),
    [KEIKO_CODING_RUNTIME_DEV_LANE_ENV]: env[KEIKO_CODING_RUNTIME_DEV_LANE_ENV],
  };
}

function windowsDiscoverySystemEnvironment(): NodeJS.ProcessEnv {
  const systemRoot = environmentVariableValue(process.env, "SYSTEMROOT", "win32");
  const windowsDirectory = environmentVariableValue(process.env, "WINDIR", "win32");
  return {
    ...(systemRoot === undefined ? {} : { SYSTEMROOT: systemRoot }),
    ...(windowsDirectory === undefined ? {} : { WINDIR: windowsDirectory }),
  };
}

async function discoverInWorker(
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  diagnostics?: ServerDiagnosticSink,
): Promise<NativeOwnerArtifact | undefined> {
  signal.throwIfAborted();
  // Portable lane discovery calls synchronous OS attestation and disk verification. Run the same
  // selection outside the BFF event loop, including when Coding has not activated a runtime.
  const worker = new Worker(new URL("./mcpNativeProcessOwnerWorker.js", import.meta.url), {
    workerData: restrictedDiscoveryEnvironment(env),
    env: windowsDiscoverySystemEnvironment(),
  });
  const result = new Promise<NativeOwnerArtifact | undefined>((resolve, reject) => {
    worker.on("message", (message: NativeOwnerDiscoveryMessage): void => {
      if (signal.aborted) return;
      if (message.kind === "settled") resolve(message.artifact);
      else forwardDiscoveryEvidence(message, diagnostics);
    });
    worker.once("error", reject);
    worker.once("exit", () => {
      reject(new Error("mcp-native-owner-discovery-unavailable"));
    });
  });
  try {
    return await raceAbort(result, signal);
  } finally {
    void worker.terminate().catch((error: unknown) => {
      recordOwnerDiscoveryFailure(diagnostics, error);
    });
    // terminate() takes a reference while the OS stops the worker. A stalled I/O operation must
    // not keep the BFF alive; this source never opens another worker after the result is settled.
    worker.unref();
  }
}

/** Uses admitted first-party assets without requesting a model or Coding task authority. */
export async function discoverMcpNativeProcessOwner(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  diagnostics?: ServerDiagnosticSink,
  {
    signal = new AbortController().signal,
    discover = discoverInWorker,
  }: NativeOwnerDiscoveryOptions = {},
): Promise<McpNativeStdioOwner | undefined> {
  if (platform !== "win32") return undefined;
  try {
    return await raceAbortDeadline(
      async ({ signal: admission }) => {
        const artifact = await discover(env, admission, diagnostics);
        admission.throwIfAborted();
        if (artifact === undefined) return undefined;
        return await probeOwner(artifact, env, admission, diagnostics);
      },
      {
        signal,
        nowMs: (): number => performance.now(),
        deadlineAtMs: performance.now() + MCP_NATIVE_OWNER_ADMISSION_TIMEOUT_MS,
      },
    );
  } catch (error) {
    if (!signal.aborted) recordOwnerDiscoveryFailure(diagnostics, error);
    return undefined;
  }
}

function recordOwnerDiscoveryFailure(
  diagnostics: ServerDiagnosticSink | undefined,
  error: unknown,
): void {
  const timedOut = error instanceof AbortDeadlineRaceError && error.reason === "timeout";
  emitServerDiagnostic(diagnostics, {
    correlationId: randomUUID(),
    timestamp: new Date().toISOString(),
    operation: "mcp.connection",
    source: "mcp.native-owner",
    errorClass: timedOut ? "McpNativeOwnerAdmissionTimeout" : contentFreeErrorClass(error),
    message: "runtime-turn-failed",
    code: timedOut ? "stage=mcp-native-owner:reason=admission-timeout" : "stage=mcp-native-owner",
  });
}

type ProbeReason = "spawn-refused" | "probe-timeout" | "probe-silent-exit" | "probe-mismatch";
type ProbeResult = ProbeReason | "started" | "probe-failed";

function creationRefused(error: unknown): boolean {
  return (
    windowsCreationUnavailable(error, "no-pid") && isWindowsProgramCreationRefusalCode(error.code)
  );
}

function probeExitOrTimeout(error: Error, deadline: AbortSignal): boolean {
  if (!("code" in error) || typeof error.code !== "number") return deadline.aborted;
  // Ordinary exit codes are bytes. Other codes can be signed or unsigned NTSTATUS values.
  return Number.isInteger(error.code) && error.code >= 0 && error.code <= 255;
}

function probeVerdict(
  error: Error | null,
  stdout: string,
  pid: number | undefined,
  deadline: AbortSignal,
): ProbeResult {
  if (windowsHostResourcesExhausted(error)) return "probe-failed";
  if (pid === undefined && creationRefused(error)) return "spawn-refused";
  if (error !== null && !probeExitOrTimeout(error, deadline)) return "probe-failed";
  if (deadline.aborted) return "probe-timeout";
  const reply = stdout.trim();
  if (reply === "") return "probe-silent-exit";
  return error === null && reply === '{"schemaVersion":1,"ownedStdio":"windows-job"}'
    ? "started"
    : "probe-mismatch";
}

function runOwnerProbe(
  copy: VerifiedHelperExecutionCopy,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  deadline: AbortSignal,
): Promise<ProbeResult> {
  return new Promise<ProbeResult>((resolve) => {
    let outcome: ProbeResult = "probe-failed";
    const child = execFile(
      copy.path,
      ["--probe-stdio-owner"],
      {
        windowsHide: true,
        shell: false,
        signal,
        maxBuffer: 1024,
        encoding: "utf8",
        env: {
          SYSTEMROOT: environmentVariableValue(env, "SYSTEMROOT", "win32") ?? "",
        },
      },
      (error, stdout) => {
        outcome = probeVerdict(error, stdout, child.pid, deadline);
      },
    );
    child.once("close", () => {
      resolve(outcome);
    });
  }).catch((error: unknown) => {
    if (windowsCreationUnavailable(error, "spawn-call") && creationRefused(error))
      return "spawn-refused";
    return "probe-failed";
  });
}

async function probeOwner(
  artifact: NativeOwnerArtifact,
  env: NodeJS.ProcessEnv,
  lifetime: AbortSignal,
  diagnostics: ServerDiagnosticSink | undefined,
): Promise<McpNativeStdioOwner | undefined> {
  const correlationId = randomUUID();
  assertMcpNativeStdioOwner(artifact);
  const copy = await prepareVerifiedHelperExecutionCopy(artifact.executable, artifact.sha256, {
    correlationId,
    signal: lifetime,
    maxSourceBytes: MCP_NATIVE_STDIO_OWNER_MAX_BYTES,
  });
  const deadline = AbortSignal.timeout(MCP_NATIVE_OWNER_PROBE_TIMEOUT_MS);
  const signal = AbortSignal.any([lifetime, deadline]);
  try {
    signal.throwIfAborted();
    const verdict = await runOwnerProbe(copy, env, signal, deadline);
    lifetime.throwIfAborted();
    if (verdict === "started") return verifiedStdioOwner(artifact, diagnostics);
    if (verdict === "probe-failed") {
      recordProbeRefusal(diagnostics, verdict, correlationId);
      return undefined;
    }
    assertMcpNativeStdioOwner({ executable: copy.path, sha256: artifact.sha256 });
    recordProbeRefusal(diagnostics, verdict, correlationId);
    return verifiedStdioOwner(artifact, diagnostics, verdict);
  } finally {
    await releaseCopy(copy, correlationId);
  }
}

function recordProbeRefusal(
  diagnostics: ServerDiagnosticSink | undefined,
  reason: ProbeReason | "probe-failed",
  correlationId: string,
): void {
  emitServerDiagnostic(diagnostics, {
    correlationId,
    timestamp: new Date().toISOString(),
    operation: "mcp.connection",
    source: "mcp.native-owner",
    errorClass:
      reason === "probe-timeout" ? "McpNativeOwnerProbeTimeout" : "McpNativeOwnerProbeFailure",
    message: "runtime-turn-failed",
    code: `stage=mcp-native-owner:reason=${reason}`,
  });
}

export function discoverMcpNativeOwnerArtifact(
  env: NodeJS.ProcessEnv,
  diagnostics: ServerDiagnosticSink | undefined,
  activityLog?: ServerLogSink,
): NativeOwnerArtifact | undefined {
  // The text reader is optional. Only a pinned Windows owner can serve MCP.
  const runtime = discoverActivatedRuntime({
    env,
    platform: "win32",
    diagnostics,
    activityLog,
    workbench: true,
    requireWindowsSupervisor: true,
  });
  if (
    runtime?.target !== "windows-x64" ||
    runtime.nativeHelperPath === undefined ||
    !("nativeHelperSha256" in runtime) ||
    runtime.nativeHelperSha256 === undefined
  )
    return undefined;
  return {
    executable: runtime.nativeHelperPath,
    sha256: runtime.nativeHelperSha256,
  };
}

function releaseCopy(copy: VerifiedHelperExecutionCopy, correlationId: string): Promise<void> {
  return discardVerifiedHelperCopy(copy, {
    operation: "mcp.connection",
    source: "mcp.native-owner",
    correlationId,
  });
}

function verifiedStdioOwner(
  artifact: NativeOwnerArtifact,
  diagnostics: ServerDiagnosticSink | undefined,
  refusal?: ProbeReason,
): McpNativeStdioOwner {
  return {
    async acquire(correlationId, signal): Promise<NativeOwnerLease> {
      signal.throwIfAborted();
      const startTree: NonNullable<NativeOwnerLease["startTree"]> = (launch) => {
        const log = processServerLogSink();
        recordProcessGuardUnavailable(log, correlationId, refusal ?? "spawn-refused");
        return WindowsUnguardedRuntimeTree.start(
          { ...launch, runId: correlationId },
          windowsUnguardedProcessHost(false, { runId: correlationId, diagnostics }),
          log,
        );
      };
      if (refusal !== undefined) {
        assertMcpNativeStdioOwner(artifact);
        return { startTree, release: (): Promise<void> => Promise.resolve() };
      }
      const copy = await prepareVerifiedHelperExecutionCopy(artifact.executable, artifact.sha256, {
        correlationId,
        signal,
        maxSourceBytes: MCP_NATIVE_STDIO_OWNER_MAX_BYTES,
      });
      let removal: Promise<void> | undefined;
      return {
        path: copy.path,
        startTree,
        refused(error): boolean {
          if (!creationRefused(error)) {
            recordProbeRefusal(diagnostics, "probe-failed", correlationId);
            return false;
          }
          assertMcpNativeStdioOwner({ executable: copy.path, sha256: artifact.sha256 });
          recordProbeRefusal(diagnostics, "spawn-refused", correlationId);
          return true;
        },
        release: (): Promise<void> => (removal ??= releaseCopy(copy, correlationId)),
      };
    },
  };
}
