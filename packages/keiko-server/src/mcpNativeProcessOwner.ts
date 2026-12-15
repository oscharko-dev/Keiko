import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { environmentVariableValue } from "@oscharko-dev/keiko-contracts/runtime/process-environment";
import {
  contentFreeErrorClass,
  emitServerDiagnostic,
  type ServerDiagnosticSink,
} from "./diagnostics-log.js";
import { assertMcpNativeStdioOwner, type McpNativeStdioOwner } from "@oscharko-dev/keiko-mcp";
import {
  discardVerifiedHelperCopy,
  verifiedHelperExecutionCopy,
} from "./coding-runtime/nativeRuntimeProcessBackend.js";
import { discoverActivatedRuntime } from "./coding-runtime/runtimeLaneDiscovery.js";

// Fresh verified copies can pay a cold process startup cost on Windows.
const MCP_NATIVE_OWNER_PROBE_TIMEOUT_MS = 15_000;

/** Uses admitted first-party assets without requesting a model or Coding task authority. */
export function discoverMcpNativeProcessOwner(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  diagnostics?: ServerDiagnosticSink,
): McpNativeStdioOwner | undefined {
  if (platform !== "win32") return undefined;
  try {
    const owner = selectedOwner(env, diagnostics);
    return owner === undefined ? undefined : probeOwner(owner, env, diagnostics);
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
  owner: McpNativeStdioOwner,
  env: NodeJS.ProcessEnv,
  diagnostics: ServerDiagnosticSink | undefined,
): McpNativeStdioOwner | undefined {
  const copy = owner.acquire(randomUUID());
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
      return undefined;
    }
    if (probe.stdout.trim() !== '{"schemaVersion":1,"ownedStdio":"windows-job"}') {
      recordProbeRefusal(diagnostics, "probe-mismatch");
      return undefined;
    }
    return owner;
  } finally {
    void copy.release();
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

function selectedOwner(
  env: NodeJS.ProcessEnv,
  diagnostics: ServerDiagnosticSink | undefined,
): McpNativeStdioOwner | undefined {
  const runtime = discoverActivatedRuntime({ env, platform: "win32", diagnostics });
  if (
    runtime?.target !== "windows-x64" ||
    runtime.nativeHelperPath === undefined ||
    !("nativeHelperSha256" in runtime) ||
    runtime.nativeHelperSha256 === undefined
  )
    return undefined;
  return verifiedStdioOwner({
    executable: runtime.nativeHelperPath,
    sha256: runtime.nativeHelperSha256,
  });
}

function verifiedStdioOwner(
  artifact: Parameters<typeof assertMcpNativeStdioOwner>[0],
): McpNativeStdioOwner {
  return {
    acquire(correlationId): ReturnType<McpNativeStdioOwner["acquire"]> {
      assertMcpNativeStdioOwner(artifact);
      const copy = verifiedHelperExecutionCopy(artifact.executable, artifact.sha256, {
        correlationId,
      });
      let removal: Promise<void> | undefined;
      return {
        path: copy.path,
        release: (): Promise<void> =>
          (removal ??= discardVerifiedHelperCopy(copy, {
            operation: "mcp.connection",
            source: "mcp.native-owner",
            correlationId,
          })),
      };
    },
  };
}
