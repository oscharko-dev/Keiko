import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { environmentVariableValue } from "@oscharko-dev/keiko-contracts/runtime/process-environment";
import {
  contentFreeErrorClass,
  emitServerDiagnostic,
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
  verifiedHelperExecutionCopy,
  type VerifiedHelperExecutionCopy,
} from "./coding-runtime/nativeRuntimeProcessBackend.js";
import { discoverActivatedRuntime } from "./coding-runtime/runtimeLaneDiscovery.js";

// Fresh verified copies can pay a cold process startup cost on Windows.
const MCP_NATIVE_OWNER_PROBE_TIMEOUT_MS = 15_000;
type NativeOwnerArtifact = Parameters<typeof assertMcpNativeStdioOwner>[0];
type NativeOwnerLease = Awaited<ReturnType<McpNativeStdioOwner["acquire"]>>;

/** Uses admitted first-party assets without requesting a model or Coding task authority. */
export function discoverMcpNativeProcessOwner(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  diagnostics?: ServerDiagnosticSink,
): McpNativeStdioOwner | undefined {
  if (platform !== "win32") return undefined;
  try {
    const artifact = selectedArtifact(env, diagnostics);
    return artifact !== undefined && probeOwner(artifact, env, diagnostics)
      ? verifiedStdioOwner(artifact)
      : undefined;
  } catch (error) {
    emitServerDiagnostic(diagnostics, {
      correlationId: randomUUID(),
      timestamp: new Date().toISOString(),
      operation: "mcp.connection",
      source: "mcp.native-owner",
      errorClass: contentFreeErrorClass(error),
      message: "runtime-turn-failed",
      code: "stage=mcp-native-owner",
    });
    return undefined;
  }
}

function probeOwner(
  artifact: NativeOwnerArtifact,
  env: NodeJS.ProcessEnv,
  diagnostics: ServerDiagnosticSink | undefined,
): boolean {
  const correlationId = randomUUID();
  assertMcpNativeStdioOwner(artifact);
  const copy = verifiedHelperExecutionCopy(artifact.executable, artifact.sha256, { correlationId });
  try {
    const probe = spawnSync(copy.path, ["--probe-stdio-owner"], {
      windowsHide: true,
      timeout: MCP_NATIVE_OWNER_PROBE_TIMEOUT_MS,
      maxBuffer: 1024,
      encoding: "utf8",
      env: {
        SYSTEMROOT: environmentVariableValue(env, "SYSTEMROOT", "win32") ?? "",
      },
    });
    if (probe.error !== undefined || probe.status !== 0) {
      const code =
        probe.error !== undefined && "code" in probe.error ? probe.error.code : undefined;
      recordProbeRefusal(diagnostics, code === "ETIMEDOUT" ? "probe-timeout" : "probe-failed");
      return false;
    }
    if (probe.stdout.trim() !== '{"schemaVersion":1,"ownedStdio":"windows-job"}') {
      recordProbeRefusal(diagnostics, "probe-mismatch");
      return false;
    }
    return true;
  } finally {
    void releaseCopy(copy, correlationId);
  }
}

function recordProbeRefusal(
  diagnostics: ServerDiagnosticSink | undefined,
  reason: "probe-failed" | "probe-mismatch" | "probe-timeout",
): void {
  emitServerDiagnostic(diagnostics, {
    correlationId: randomUUID(),
    timestamp: new Date().toISOString(),
    operation: "mcp.connection",
    source: "mcp.native-owner",
    errorClass:
      reason === "probe-timeout" ? "McpNativeOwnerProbeTimeout" : "McpNativeOwnerProbeFailure",
    message: "runtime-turn-failed",
    code: `stage=mcp-native-owner:reason=${reason}`,
  });
}

function selectedArtifact(
  env: NodeJS.ProcessEnv,
  diagnostics: ServerDiagnosticSink | undefined,
): NativeOwnerArtifact | undefined {
  const runtime = discoverActivatedRuntime({ env, platform: "win32", diagnostics });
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

function verifiedStdioOwner(artifact: NativeOwnerArtifact): McpNativeStdioOwner {
  return {
    async acquire(correlationId, signal): Promise<NativeOwnerLease> {
      const copy = await prepareVerifiedHelperExecutionCopy(artifact.executable, artifact.sha256, {
        correlationId,
        signal,
        maxSourceBytes: MCP_NATIVE_STDIO_OWNER_MAX_BYTES,
      });
      let removal: Promise<void> | undefined;
      return {
        path: copy.path,
        release: (): Promise<void> => (removal ??= releaseCopy(copy, correlationId)),
      };
    },
  };
}
