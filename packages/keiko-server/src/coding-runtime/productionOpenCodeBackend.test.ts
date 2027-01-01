import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import * as diagnosticsLog from "../diagnostics-log.js";
import type { ServerDiagnosticRecord } from "../diagnostics-log.js";
import * as unguardedRuntime from "./windowsUnguardedRuntime.js";
import {
  requireUnguardedRunChoice,
  resetUnguardedChoice,
  unguardedRunQuestion,
} from "./unguardedRunChoice.js";
import { deferred } from "../_support.js";
import { allowUnguardedForTest } from "../test-support/unguarded-choice.js";
import * as ripgrepLaunch from "./opencodeRipgrepLaunch.js";
import { rememberWindowsProgramRefusal } from "./windowsProgramProbe.js";
import { qualifiedWindowsRuntime } from "../test-support/qualified-windows-runtime.js";
import { keikoDataFolderNames } from "../launch-directory.js";
import { privateWorkspaceId } from "./runtimeIdentifiers.js";
import { Script } from "node:vm";
import { createHash, webcrypto } from "node:crypto";
import { createGeneratedOpenCodeV2Plugins } from "./opencodeRuntimeAdapter.js";
import { openCodeCatalogAliasFor } from "../tool-catalog/catalogToolFacadeBridge.js";
import { createCodingToolFacade } from "./codingToolFacade.js";
import * as agents from "./opencodeAgents.js";
import { openCodeDataDirectory } from "./opencodeLaunchProfile.js";
import { openCodeRuntimeVersionPin } from "./opencodeRuntimeVersions.js";
import { productionOpenCodeToolProfile } from "../deps.js";
import * as composition from "./opencodeRuntimeComposition.js";
import type {
  SecureWorkspaceNativeFileIO,
  SecureWorkspaceTextReadPort,
} from "./secureWorkspaceTextRead.js";
import { execFileSync } from "node:child_process";
import {
  symlinkSync,
  unlinkSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  linkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { delimiter, dirname, join, relative, win32 } from "node:path";
import {
  resolveWindowsSystemBinary,
  resolveWindowsSystemDirectory,
} from "@oscharko-dev/keiko-security";

import { validateCodingWorkbenchRuntimeEvent } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-validation";
import { GATEWAY_NATIVE_TOOL_ADVERTISEMENT_LIMITS } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-bridge";

import type { CodingToolAuthorityPort } from "./codingToolFacadePorts.js";
import type { CodingToolResult } from "./codingToolIpc.js";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
  type MockInstance,
} from "vitest";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import * as gatewayBackend from "./devLaneRuntimeProcessBackend.js";
import * as nativeBackend from "./nativeRuntimeProcessBackend.js";
import * as windowsState from "./opencodeWindowsRunState.js";
import { openCodeRunRoot } from "./opencodeRunStateSweep.js";
import {
  createRuntimeGatewayConfinement,
  GATEWAY_UNSUPPORTED_ON_HOST_REASON,
  nativeDeveloperDirectoryReadRoots,
  type RuntimeGatewayFilesystem,
} from "@oscharko-dev/keiko-sandbox";
import { codingRuntimeFactDigest } from "./runtimeAuthorityService.js";

afterEach(() => vi.restoreAllMocks());

import { createOpenCodeGatewayReadinessRegistry } from "../coding-sidecar-gateway.js";
import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import { createCodingToolApprovalBridge } from "./codingToolApprovalBridge.js";
import { createCodingRuntimeContextUsageRegistry } from "./codingRuntimeContextUsage.js";
import type {
  CodingJiraConnections,
  CodingJiraPods,
  CodingJiraRunAuthority,
} from "./codingJiraPodMcp.js";
import type { McpServerDefinition } from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import { createMcpCredentialRelay } from "../mcp/mcpCredentialRelay.js";
import { createRepositoryCredentialRelay } from "../repository-relay/repositoryCredentialRelay.js";
import { bindNativeMcpRelays, prepareMappedMcpCatalog } from "./opencodeNativeMcpRelay.js";
import {
  devLaneCheckoutRoot,
  discoverDevLaneOpenCode,
  type DevLanePortableOpenCodeRuntime,
} from "./devLanePortableCodingRuntime.js";
import { buildSandboxEnv } from "@oscharko-dev/keiko-tools";
import { RIPGREP_OVERRIDE_ENV, type RipgrepRuntimeManifest } from "./ripgrepRuntime.js";
import { stageDevLaneFixture } from "./devLaneFixture/_support.js";
import { codingSafeActivityTtlMs } from "./codingSafeActivityProjection.js";
import { scriptedFunctionalPortable } from "./opencodeFunctionalHarness/_support.js";
import {
  assertWindowsWorkspaceLocation,
  createProductionOpenCodeBackend,
  grantableWindowsCheckout,
  liveQuestionSignal,
  onAnotherWindowsVolume,
  recordContextTelemetry,
  windowsFilesystemGrants,
  windowsRunIsolation,
  windowsWorkspaceCapability,
} from "./productionOpenCodeBackend.js";
import {
  CodingRuntimeLaunchRejectedError,
  CodingRuntimeMcpServerNameReservedError,
  CodingRuntimeMcpServerUnavailableError,
  refusedLaunch,
} from "./launchFailure.js";
import { CODING_MEMORY_SERVER_NAME, type CodingMemoryRecall } from "./codingMemoryRecallMcp.js";
import { podFixture, specification } from "../_requirementSupport.js";
import { invokeRunTool } from "./test-support/runToolRelay.js";
import {
  CODING_KNOWLEDGE_SERVER_NAME,
  createCodingKnowledgePods,
  type CodingKnowledgePods,
} from "./codingKnowledgePodMcp.js";
import type { OpenCodeRipgrepResolution } from "./opencodeRipgrepLaunch.js";
import {
  createOrdinaryWorkspaceRootAccess,
  type WorkspaceRootAccess,
} from "../task-workspace/workspace-root-access.js";
import type {
  ProductionOpenCodeBackendInput,
  ResolvedPortableOpenCodeRuntime,
} from "./productionOpenCodeBackend.js";
import { windowsRuntimeRefusal } from "./productionOpenCodeActivation.js";
import type { QualifiedPortableOpenCodeRuntime } from "./productionPortableCodingRuntime.js";
import type { ProductionRuntimeBackendInput } from "./productionCodingRuntimeResolver.js";
import type {
  RuntimeProcessBackend,
  RuntimeSupervisorLaunchRequest,
} from "./runtimeProcessSupervisor.js";
import type { CodingRuntimeTrustedContext } from "./runtimeAuthorityService.js";
import type { OperatorPluginRegistry } from "./opencodeOperatorPlugins.js";
import { plantDirectoryRedirect, WINDOWS_HOST } from "../../../../tests/support/symlink-fixture.js";

// The native filesystem capability describes the POSIX Seatbelt/namespace backends and validates
// its roots with `path.posix` (keiko-sandbox seatbelt-execution-root), so a native macOS or Linux
// run composed on a Windows host's drive-letter temp roots is refused as
// `runtime-gateway-policy-invalid` before anything under test runs; those cases run on POSIX hosts.
const itWithPosixNativeRoots = it.skipIf(WINDOWS_HOST);

const UNVERIFIED_RIPGREP: OpenCodeRipgrepResolution = {
  outcome: "unverified",
  targetKey: "win32-x64",
  layout: "none",
  reason: "missing",
};

/** The developer directory a macOS launch on this host opens, from the production resolver. */
function hostDeveloperRoots(): readonly string[] {
  return nativeDeveloperDirectoryReadRoots(homedir()).roots;
}

function verifiedRipgrep(
  directory: string,
  layout: "provisioned" | "override" = "provisioned",
): OpenCodeRipgrepResolution {
  return {
    outcome: "verified",
    targetKey: "win32-x64",
    layout,
    version: "15.1.0",
    digestSource: "pinned",
    directory,
  };
}
async function assertMappedKnowledgeRead(
  composed: Parameters<typeof composition.createOpenCodeRuntimeComposition>[0] | undefined,
  runId: string,
): Promise<void> {
  expect(composed).toMatchObject({ toolProfile: "direct", mappedMcp: true });
  if (!composed) throw new Error("Missing composition");
  const servers = composed.mcpServers?.(runId) ?? [];
  expect(servers.map(({ name }) => name)).toEqual([CODING_KNOWLEDGE_SERVER_NAME]);
  expect(composed.mcpGrantedServers).toEqual(new Set([CODING_KNOWLEDGE_SERVER_NAME]));
  const relay = composed.mcpRelay;
  const managed = relay?.managed;
  const [server] = servers;
  if (managed === undefined || server === undefined) throw new Error("Missing run relay");
  const check = await prepareMappedMcpCatalog(relay, servers, runId, new AbortController().signal);
  if (check === undefined) throw new Error("Missing admission");
  const checked = vi.fn((connection: Parameters<typeof check>[1]) => {
    check(server, connection);
  });
  const result = await invokeRunTool(
    {
      ...managed,
      serve: (name, request, context) => managed.serve(name, request, context, checked),
    },
    server.name,
    "tools/call",
    { name: "knowledge.documents", arguments: { view: "inventory" } },
    runId,
  );
  expect(checked).toHaveBeenCalledOnce();
  expect(result.structuredContent).toMatchObject({ outcome: "succeeded" });
  expect(result.structuredContent?.items).toHaveLength(1);
}

function unconnectedMcpFixture(): NonNullable<ProductionOpenCodeBackendInput["mcpConnections"]> {
  const generation = new AbortController();
  return {
    inspect: () => [],
    connect: () => Promise.reject(new Error("Unexpected MCP connection in backend fixture")),
    generation: () => generation.signal,
    serve: () => Promise.reject(new Error("Unexpected MCP request in backend fixture")),
    close: (): Promise<void> => {
      generation.abort();
      return Promise.resolve();
    },
  };
}

describe("production OpenCode backend composition", () => {
  it("captures the trusted registry profile once without changing the default runtime", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-profile-capture-"));
    try {
      let selected: "direct" | "code-mode" = "code-mode";
      const profile = vi.fn(() => selected);
      const gatewayReadiness = {
        ...createOpenCodeGatewayReadinessRegistry("code-mode"),
        get toolProfile(): "direct" | "code-mode" {
          return profile();
        },
      };
      const backend = createProductionOpenCodeBackend({
        ...backendInput(root, scriptedFunctionalPortable(root)),
        gatewayReadiness,
      });
      selected = "direct";
      expect(Reflect.get(backend, "toolProfile")).toBe("code-mode");
      expect(Reflect.get(backend, "toolProfile")).toBe("code-mode");
      expect(profile).toHaveBeenCalledOnce();
      expect(Object.isFrozen(backend)).toBe(true);
      const direct = createProductionOpenCodeBackend(
        backendInput(root, scriptedFunctionalPortable(root)),
      );
      expect(Reflect.get(direct, "toolProfile")).toBe("direct");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["macos-arm64", "windows-x64", "linux-x64"] as const)(
    "composes the platform's host-memory gate for %s",
    (target) => {
      const root = mkdtempSync(join(tmpdir(), "keiko-host-admission-"));
      try {
        const fixture =
          target === "windows-x64"
            ? windowsDevLaneRuntime(root)
            : { ...scriptedFunctionalPortable(root), target };
        const backend = createProductionOpenCodeBackend(backendInput(root, fixture));
        if (target === "linux-x64") expect(backend.startupMemoryAdmission).toBeUndefined();
        else expect(backend.startupMemoryAdmission).toBeDefined();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  // Audit finding 8: a run that crashed, or whose disposal failed, left its state directory behind.
  it("sweeps the per-run state directories no live or recoverable run owns, under the owned base", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-orphaned-run-state-")));
    try {
      const bases = [join(root, "coding-runtime", "opencode"), join(root, "oc")];
      for (const base of bases)
        for (const runId of ["run-orphan", "run-recoverable"]) {
          mkdirSync(join(base, runId, "state"), { recursive: true });
          writeFileSync(join(base, runId, "state", "opencode.db"), "x");
        }
      const unrelated = join(root, "coding-runtime", "retained-sessions", "run-orphan");
      mkdirSync(unrelated, { recursive: true });
      const backend = createProductionOpenCodeBackend(
        backendInput(root, scriptedFunctionalPortable(root)),
      );

      backend.sweepOrphanedRunState?.((runId) => runId === "run-recoverable");

      for (const base of bases) {
        expect(existsSync(join(base, "run-orphan"))).toBe(false);
        expect(existsSync(join(base, "run-recoverable"))).toBe(true);
      }
      expect(existsSync(unrelated)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("sweeps the private Windows folder beside the start and records a refusal", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-private-run-state-")));
    const sweep = vi
      .spyOn(windowsState, "sweepWindowsRunState")
      .mockRejectedValue(new Error("PRIVATE_LOCATION"));
    const records: ServerDiagnosticRecord[] = [];
    try {
      const backend = createProductionOpenCodeBackend({
        ...backendInput(root, scriptedFunctionalPortable(root)),
        diagnostics: { record: (record) => void records.push(record) },
      });
      const retained = (): boolean => false;
      vi.spyOn(process, "platform", "get").mockReturnValue("win32");
      backend.sweepOrphanedRunState?.(retained);
      expect(records).toEqual([]);
      await vi.waitFor(() => {
        expect(records).toEqual([
          expect.objectContaining({
            operation: "coding-runtime.run-state",
            code: "stage=startup:reason=run-state-base-access-unproven",
          }),
        ]);
      });
      expect(sweep).toHaveBeenCalledExactlyOnceWith(
        join(root, "oc"),
        retained,
        expect.objectContaining({ signal: expect.any(AbortSignal) as unknown }),
      );
      expect(JSON.stringify(records)).not.toContain("PRIVATE_LOCATION");
    } finally {
      vi.restoreAllMocks();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps legacy missing profiles direct and refuses unknown constructor profiles", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-closed-profile-"));
    try {
      const input = backendInput(root, scriptedFunctionalPortable(root));
      const { toolProfile: _profile, ...legacy } = createOpenCodeGatewayReadinessRegistry();
      const backend = createProductionOpenCodeBackend({ ...input, gatewayReadiness: legacy });
      expect(Reflect.get(backend, "toolProfile")).toBe("direct");
      const invalid = { ...createOpenCodeGatewayReadinessRegistry() };
      Reflect.set(invalid, "toolProfile", "unqualified-profile");
      expect(() =>
        createProductionOpenCodeBackend({ ...input, gatewayReadiness: invalid }),
      ).toThrow(TypeError);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  itWithPosixNativeRoots.each(["canonical", "alias", "missing"] as const)(
    "binds native filesystem and launch state to the same %s root",
    async (kind) => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-native-service-roots-")));
      const factory = vi.spyOn(nativeBackend, "createNativeRuntimeProcessBackend");
      const sandboxFactory = vi.spyOn(gatewayBackend, "createDevLaneRuntimeProcessBackend");
      const compose = vi.spyOn(composition, "createOpenCodeRuntimeComposition");
      try {
        const portable = {
          ...releaseQualifiedNativeRuntime(root),
          target: "macos-arm64" as const,
          qualification: {
            platform: "darwin" as const,
            arch: "arm64" as const,
            backend: "macos-endpoint-security" as const,
            releaseReceipt: `sha256:${"a".repeat(64)}`,
          },
        };
        const stateRoot = join(root, ".keiko");
        const selectedStateRoot = createNativeStateRoot(root, kind);
        const input = runInput(root);
        const run = createProductionOpenCodeBackend({
          ...backendInput(root, portable),
          runtimeStateRoot: selectedStateRoot,
        }).createRun(input);
        const confinement = factory.mock.calls[0]?.[0].gatewayConfinement;
        expect(sandboxFactory).toHaveBeenCalledTimes(1);
        expect(sandboxFactory.mock.calls[0]?.[0].gatewayConfinement).toBe(confinement);
        expect(confinement?.filesystem).toEqual({
          workspaceRoot: input.context.workspaceRoot,
          workspaceAccess: "read-only",
          privateStateRoot: join(
            stateRoot,
            "coding-runtime",
            "opencode",
            input.minted.authorityRef.runId,
          ),
          runtimeReadRoot: join(portable.installRoot, portable.sidecar.payloadRootPath),
        });
        expect(
          join(compose.mock.calls[0]?.[0].stateBaseRoot ?? "", input.minted.authorityRef.runId),
        ).toBe(confinement?.filesystem?.privateStateRoot);
        await run.dispose?.();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("keeps the preceding view until a materialized run reaches manager start", async () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-prepared-activity-"));
    try {
      const backend = createProductionOpenCodeBackend(
        backendInput(root, windowsDevLaneRuntime(root)),
      );
      const projection = backend.safeActivityProjection;
      if (projection === undefined) throw new Error("Missing activity port");
      projection.open({
        runId: "run-preceding",
        workspaceId: "workspace-windows",
        authorityExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        workspaceIsCurrent: () => true,
      });
      const run = backend.createRun(runInput(root));
      try {
        expect(projection.currentContent()?.feed.runId).toBe("run-preceding");
      } finally {
        await run.dispose?.();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("owns presented facts when bridge completion arrives before the native call identity", async () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-tool-presentation-race-"));
    const compose = vi.spyOn(composition, "createOpenCodeRuntimeComposition");
    try {
      const backend = createProductionOpenCodeBackend(
        backendInput(root, windowsDevLaneRuntime(root)),
      );
      const run = backend.createRun(runInput(root));
      const activity = compose.mock.calls[0]?.[0].safeActivity;
      const projection = backend.safeActivityProjection;
      if (activity === undefined || projection === undefined)
        throw new Error("Missing activity port");
      projection.open({
        runId: "run-windows",
        workspaceId: "workspace-windows",
        authorityExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        workspaceIsCurrent: () => true,
      });
      activity.arm();
      const occurredAt = new Date().toISOString();
      const presentation = {
        relativePath: "src/ORIGINAL_PATH.ts",
        readByteCount: 7,
        totalFileLines: 30,
        bridgeDurationMs: 15,
      };
      const settlement = {
        actionId: "session:call_presented",
        state: "succeeded" as const,
        occurredAt,
        presentation,
      };
      activity.settleTool(settlement);
      presentation.readByteCount = 999;
      presentation.relativePath = "src/CHANGED_PATH.ts";
      activity.ingest({ kind: "message", messageId: "msg_user", role: "user", occurredAt });
      activity.ingest({
        kind: "message",
        messageId: "msg_assistant",
        role: "assistant",
        parentMessageId: "msg_user",
        occurredAt,
      });
      activity.ingest({
        kind: "tool",
        messageId: "msg_assistant",
        callId: "call_presented",
        tool: "keiko_workspace_read",
        state: "running",
        occurredAt,
      });
      await Promise.resolve();
      expect(projection.currentContent()).toMatchObject({
        feed: {
          turns: [
            {
              tools: [
                {
                  state: "succeeded",
                  presentation: { relativePath: "src/ORIGINAL_PATH.ts", readByteCount: 7 },
                },
              ],
            },
          ],
        },
      });
      await run.dispose?.();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("captures durable native messages only after readiness is armed, independently of display acceptance", async () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-native-history-port-"));
    const compose = vi.spyOn(composition, "createOpenCodeRuntimeComposition");
    const historyCapture = vi.fn().mockReturnValue(true);
    try {
      const backend = createProductionOpenCodeBackend({
        ...backendInput(root, windowsDevLaneRuntime(root)),
        historyCapture,
      });
      const input = runInput(root);
      const run = backend.createRun(input);
      // #3873: the composition bounds one submitted task's whole agent loop by the run's own
      // envelope duration, never by a fixed turn wall shorter than the envelope.
      expect(compose.mock.calls[0]?.[0].maxTurnWaitMs).toBe(input.context.budget.maxRuntimeMs);
      const activity = compose.mock.calls[0]?.[0].safeActivity;
      if (activity?.captureMessages === undefined) throw new Error("Missing history capture port");
      const messages = [{ messageId: "msg_user", role: "user" as const, content: "Task" }];
      expect(activity.captureMessages(messages)).toBe(false);
      expect(historyCapture).not.toHaveBeenCalled();
      activity.arm();
      expect(activity.captureMessages(messages)).toBe(true);
      expect(historyCapture).toHaveBeenCalledWith("run-windows", messages);
      activity.clear();
      expect(activity.captureMessages(messages)).toBe(false);
      expect(historyCapture).toHaveBeenCalledOnce();
      await run.dispose?.();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // #3873: a configured envelope duration reaches the safe-activity retention, which must outlive
  // the envelope (`codingSafeActivityTtlMs`) instead of evicting a live run at a fixed 30 minutes.
  it("retains safe activity for the configured envelope duration plus the retention margin", () => {
    vi.useFakeTimers();
    const root = mkdtempSync(join(tmpdir(), "keiko-production-opencode-retention-"));
    try {
      const start = Date.parse("2026-10-06T12:00:00.000Z");
      vi.setSystemTime(start);
      const runtimeMaxDurationMs = 1_000;
      const projection = createProductionOpenCodeBackend({
        ...backendInput(root, scriptedFunctionalPortable(root)),
        runtimeMaxDurationMs,
      }).safeActivityProjection;
      if (projection === undefined) throw new Error("expected a safe-activity projection");
      projection.open({
        runId: "run-retention",
        workspaceId: "workspace-retention",
        authorityExpiresAt: new Date(start + 86_400_000).toISOString(),
        workspaceIsCurrent: () => true,
      });

      vi.setSystemTime(start + codingSafeActivityTtlMs(runtimeMaxDurationMs) - 1);
      expect(projection.currentContent()?.feed.runId).toBe("run-retention");
      vi.setSystemTime(start + codingSafeActivityTtlMs(runtimeMaxDurationMs));
      expect(projection.currentContent()).toBeNull();
    } finally {
      vi.useRealTimers();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("constructs a resolver without launching the qualified runtime", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-production-opencode-backend-"));
    try {
      const backend = createProductionOpenCodeBackend({
        portable: scriptedFunctionalPortable(root),
        runtimeStateRoot: root,
        gatewayUrl: "http://127.0.0.1:1983/api/coding-sidecar/gateway",
        // ADR-0043 D11-D14 (#3390): the SAME single attested loopback origin as `gatewayUrl` above.
        toolFacadeUrl: "http://127.0.0.1:1983/api/coding-sidecar/tool",
        runtimeEvidence: { observe: (): void => undefined },
        gatewayReadiness: createOpenCodeGatewayReadinessRegistry(),
      });

      expect(backend.createRun).toEqual(expect.any(Function));
      expect(backend.safeActivityProjection).toBeDefined();
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("records a completed compaction once on the run's context usage, and nothing else", () => {
    const AT = "2026-09-15T06:30:00.000Z";
    const root = mkdtempSync(join(tmpdir(), "keiko-production-opencode-context-log-"));
    try {
      const contextUsage = createCodingRuntimeContextUsageRegistry();
      const run: ProductionRuntimeBackendInput = { ...runInput(root), contextUsage };
      const event = {
        id: "provider-event-1",
        aggregateId: "session-1",
        sequence: 1,
        digest: "e".repeat(64),
        kind: "observation" as const,
      };

      contextUsage.bindGeometry("run-windows", {
        capacityTokens: 128_000,
        reservedOutputTokens: 4_096,
      });
      contextUsage.recordGatewayPrompt(
        "run-windows",
        { agentKey: "build", headKey: "build-head", toolBearing: true },
        "call-1",
        42_000,
        AT,
      );

      recordContextTelemetry(run, event);
      const usage = contextUsage.read("run-windows");
      expect(usage?.state === "available" ? usage.compaction : undefined).toBeUndefined();
      recordContextTelemetry(run, {
        ...event,
        compaction: { event: "completed", compactionIdSha256: "c".repeat(64) },
      });
      recordContextTelemetry(run, {
        ...event,
        compaction: { event: "completed", compactionIdSha256: "c".repeat(64) },
      });
      expect(contextUsage.read("run-windows")).toMatchObject({
        usedInputTokens: 42_000,
        compaction: { count: 1 },
      });
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("fails closed when the selected model has no admitted gateway geometry", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-production-opencode-metadata-"));
    try {
      const input = backendInput(root, windowsDevLaneRuntime(root));
      const backend = createProductionOpenCodeBackend({
        ...input,
        resolveGatewayRunMetadata: () => undefined,
      });

      expect(() => backend.createRun(runInput(root))).toThrow("runtime-unqualified");
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("resolves gateway geometry for the exact model bound to the run", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-production-opencode-model-"));
    try {
      const input = backendInput(root, windowsDevLaneRuntime(root));
      const resolveGatewayRunMetadata = vi.fn((modelId: string) =>
        input.resolveGatewayRunMetadata?.(modelId),
      );
      createProductionOpenCodeBackend({ ...input, resolveGatewayRunMetadata }).createRun(
        runInput(root),
      );

      expect(resolveGatewayRunMetadata).toHaveBeenCalledExactlyOnceWith("profile-windows");
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  itWithPosixNativeRoots("refuses a macOS gateway tree without an exit witness", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-mac-gateway-")));
    try {
      const activityLog = createBufferedServerLogSink();
      const request = runInput(root);
      const backend = createProductionOpenCodeBackend({
        ...backendInput(root, npmLaneMacRuntime(root)),
        activityLog,
      });
      expect(() => backend.createRun(request)).toThrow("runtime-unqualified");
      expect(activityLog.events).toContainEqual(
        expect.objectContaining({
          op: "runtime.confinement.unavailable",
          correlationId: request.minted.authorityRef.runId,
          extra: expect.objectContaining({
            platform: "darwin",
            backend: "macos-app-sandbox",
          }) as unknown,
        }),
      );
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("composes a Windows dev-lane run through the native Job Object supervisor", async () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-production-opencode-windows-backend-"));
    try {
      const portable = windowsDevLaneRuntime(root);
      const backend = createProductionOpenCodeBackend(backendInput(root, portable));

      const run = backend.createRun(runInput(root));

      expect(run.launch.confinement).toMatchObject({
        platform: "win32",
        arch: "x64",
        backend: "windows-job-object",
      });
      await run.dispose?.();
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("fails closed when a Windows dev lane reaches composition without its supervisor", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-production-opencode-windows-missing-"));
    try {
      const portable = windowsDevLaneRuntime(root);
      const backend = createProductionOpenCodeBackend(
        backendInput(root, { ...portable, nativeHelperPath: undefined }),
      );

      expect(() => backend.createRun(runInput(root))).toThrow("dev-lane-supervisor-missing");
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("starts the reader's Windows start check beside the supervisor's", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-windows-warm-reader-"));
    const platform = Object.getOwnPropertyDescriptor(process, "platform");
    try {
      const warmStartCheck = vi.fn(() => Promise.resolve());
      Object.defineProperty(process, "platform", { value: "win32" });
      const warmed = createProductionOpenCodeBackend({
        ...backendInput(root, { ...windowsDevLaneRuntime(root), nativeHelperPath: undefined }),
        secureWorkspaceTextRead: { readText: vi.fn(), warmStartCheck },
      });
      warmed.warmWindowsSupervisor?.("warm-open");
      expect(warmStartCheck).toHaveBeenCalledExactlyOnceWith("warm-open");
    } finally {
      if (platform) Object.defineProperty(process, "platform", platform);
      rmSync(root, { force: true, recursive: true });
    }
  });

  describe("the question before a run without the Windows sandbox", () => {
    beforeEach(resetUnguardedChoice);

    // What the start checks wrote to the diagnostics, by request.
    function programCodes(): () => (readonly [string, string | undefined])[] {
      const emit = vi
        .spyOn(diagnosticsLog, "emitServerDiagnostic")
        .mockImplementation(() => undefined);
      onTestFinished(() => {
        emit.mockRestore();
      });
      return () => emit.mock.calls.map(([, event]) => [event.correlationId, event.code]);
    }

    // The opening tells nobody when its check has ended; its copy is gone by then.
    async function opened(
      warm: (correlationId: string) => void,
      copy: MockInstance<typeof nativeBackend.prepareVerifiedHelperExecutionCopy>,
    ): Promise<void> {
      const before = copy.mock.calls.length;
      warm("opening");
      expect(copy).toHaveBeenCalledTimes(before + 1);
      await new Promise((resolve) => setImmediate(resolve));
    }

    async function confirming(
      check: (context: {
        readonly confirm: NonNullable<
          ReturnType<typeof createProductionOpenCodeBackend>["confirmRunProtection"]
        >;
        readonly warm: (correlationId: string) => void;
        readonly probe: MockInstance<typeof unguardedRuntime.probeWindowsHelperLaunch>;
        readonly copy: MockInstance<typeof nativeBackend.prepareVerifiedHelperExecutionCopy>;
        readonly diagnostics: ReturnType<typeof vi.fn>;
        readonly log: ReturnType<typeof createBufferedServerLogSink>;
      }) => Promise<void>,
      portable: Partial<ResolvedPortableOpenCodeRuntime> = {},
    ): Promise<void> {
      const root = mkdtempSync(join(tmpdir(), "keiko-windows-confirm-"));
      const platform = Object.getOwnPropertyDescriptor(process, "platform");
      const probe = vi.spyOn(unguardedRuntime, "probeWindowsHelperLaunch");
      const copy = vi.spyOn(nativeBackend, "prepareVerifiedHelperExecutionCopy").mockResolvedValue({
        path: "copy",
        source: { path: "helper", identity: "confirm" },
      } as Awaited<ReturnType<typeof nativeBackend.prepareVerifiedHelperExecutionCopy>>);
      const discard = vi
        .spyOn(nativeBackend, "discardVerifiedHelperCopy")
        .mockResolvedValue(undefined);
      try {
        const runtime = { ...windowsDevLaneRuntime(root), ...portable };
        const diagnostics = vi.fn();
        const log = createBufferedServerLogSink();
        const input = {
          ...backendInput(root, runtime as ResolvedPortableOpenCodeRuntime),
          diagnostics: { record: diagnostics },
          activityLog: log,
        };
        // Named, so the suite says the same on a Windows host.
        Object.defineProperty(process, "platform", { value: "linux" });
        expect(createProductionOpenCodeBackend(input).confirmRunProtection).toBeUndefined();
        Object.defineProperty(process, "platform", { value: "win32" });
        const backend = createProductionOpenCodeBackend(input);
        const { confirmRunProtection: confirm, warmWindowsSupervisor: warm } = backend;
        if (confirm === undefined || warm === undefined)
          throw new Error("a Windows backend must check its helper");
        await check({ confirm, warm, probe, copy, diagnostics, log });
      } finally {
        if (platform) Object.defineProperty(process, "platform", platform);
        for (const spy of [probe, copy, discard]) spy.mockRestore();
        rmSync(root, { force: true, recursive: true });
      }
    }

    it.each([
      ["spawn-refused", "blocked"],
      ["probe-silent-exit", "blocked"],
      ["probe-waiting", "unanswered"],
    ] as const)("refuses the start when the check says %s", async (outcome, reason) => {
      await confirming(async ({ confirm, probe, log }) => {
        probe.mockResolvedValue(outcome);
        await expect(confirm(undefined, "corr-confirm")).rejects.toMatchObject({ reason });
        expect(
          log.events.filter((event) => event.op === "runtime.process-guard.choice-asked"),
        ).toMatchObject([
          { correlationId: "corr-confirm", extra: { subject: "run", reason, outcome } },
        ]);
        // The next start is asked again: the person may have allowed the file meanwhile.
        await expect(confirm(undefined, "corr-confirm")).rejects.toMatchObject({ reason });
        expect(probe).toHaveBeenCalledTimes(2);
      });
    });

    it("checks a helper that starts only once and a permitted run not at all", async () => {
      await confirming(async ({ confirm, probe }) => {
        probe.mockResolvedValue("started");
        await confirm(undefined, "corr");
        await confirm(undefined, "corr");
        expect(probe).toHaveBeenCalledOnce();
      });
      allowUnguardedForTest("run");
      await confirming(async ({ confirm, probe }) => {
        await confirm(undefined, "corr");
        expect(probe).not.toHaveBeenCalled();
      });
    });

    // Each copy costs seconds of rights checks on Windows, and the opening has made one already.
    it("uses the answer from the opening and prepares no copy before a start", async () => {
      await confirming(async ({ confirm, warm, probe, copy }) => {
        const codes = programCodes();
        probe.mockResolvedValue("started");
        await opened(warm, copy);
        await confirm(undefined, "first-start");
        await confirm(undefined, "follow-up");
        expect(codes()).toEqual([
          ["first-start", "START_KNOWN"],
          ["follow-up", "START_KNOWN"],
        ]);
        expect(copy).toHaveBeenCalledOnce();
        expect(probe).toHaveBeenCalledOnce();
      });
    });

    it("waits for a check the opening still has going on and makes no second one", async () => {
      await confirming(async ({ confirm, warm, probe, copy }) => {
        const codes = programCodes();
        const verdict = deferred<"started">();
        probe.mockReturnValue(verdict.promise);
        warm("opening");
        const settled = vi.fn();
        const waiting = confirm(undefined, "corr-waiting").then(settled);
        await new Promise((resolve) => setImmediate(resolve));
        expect(settled).not.toHaveBeenCalled();
        verdict.resolve("started");
        await waiting;
        expect(codes()).toEqual([["corr-waiting", "OPENING_AWAITED"]]);
        await confirm(undefined, "next");
        expect(copy).toHaveBeenCalledOnce();
      });
    });

    it("asks with the refusal the opening's check ends in while a start waits for it", async () => {
      await confirming(async ({ confirm, warm, probe, copy }) => {
        const verdict = deferred<"spawn-refused">();
        probe.mockReturnValue(verdict.promise);
        warm("opening");
        const waiting = confirm(undefined, "corr");
        verdict.resolve("spawn-refused");
        await expect(waiting).rejects.toMatchObject({ reason: "blocked" });
        expect(copy).toHaveBeenCalledOnce();
      });
    });

    it.each(["during the wait", "before it"])(
      "ends only the wait when the start is given up %s",
      async (moment) => {
        await confirming(async ({ confirm, warm, probe, copy }) => {
          const verdict = deferred<"started">();
          probe.mockReturnValue(verdict.promise);
          warm("opening");
          const left = new AbortController();
          if (moment === "before it") left.abort();
          const waiting = confirm(left.signal, "left");
          left.abort();
          await expect(waiting).resolves.toBeUndefined();
          expect(copy.mock.calls[0]?.[2]).toHaveProperty("signal.aborted", false);
          const other = confirm(undefined, "other");
          verdict.resolve("started");
          await other;
          expect(copy).toHaveBeenCalledOnce();
        });
      },
    );

    it.each(["spawn-refused", "probe-waiting", "unavailable", "failed"] as const)(
      "checks before the start when the opening's check ended as %s",
      async (ending) => {
        await confirming(async ({ confirm, warm, probe, copy }) => {
          probe.mockResolvedValue("started");
          await confirm(undefined, "earlier");
          copy.mockClear();
          if (ending === "unavailable")
            copy.mockRejectedValueOnce(Object.assign(new Error("denied"), { code: "EPERM" }));
          else if (ending === "failed") probe.mockRejectedValueOnce(new Error("broken"));
          else probe.mockResolvedValueOnce(ending);
          await opened(warm, copy);
          probe.mockResolvedValue("spawn-refused");
          await expect(confirm(undefined, "corr")).rejects.toMatchObject({ reason: "blocked" });
          expect(copy).toHaveBeenCalledTimes(2);
        });
      },
    );

    it("does not wait for a check that began before a launch was refused", async () => {
      await confirming(async ({ confirm, warm, probe, copy }) => {
        const verdict = deferred<"started">();
        probe.mockReturnValueOnce(verdict.promise).mockResolvedValue("probe-mismatch");
        warm("opening");
        rememberWindowsProgramRefusal({ path: "helper", identity: "confirm" }, "probe-mismatch");
        await expect(confirm(undefined, "corr")).rejects.toMatchObject({ reason: "blocked" });
        verdict.resolve("started");
        expect(copy).toHaveBeenCalledTimes(2);
      });
    });

    it("does not wait for a check that began before a launch asked", async () => {
      await confirming(async ({ confirm, warm, probe, copy }) => {
        const verdict = deferred<"started">();
        probe.mockReturnValueOnce(verdict.promise).mockResolvedValue("spawn-refused");
        warm("opening");
        expect(() => {
          requireUnguardedRunChoice("spawn-refused", "launch");
        }).toThrow();
        await expect(confirm(undefined, "corr")).rejects.toMatchObject({ reason: "blocked" });
        verdict.resolve("started");
        expect(copy).toHaveBeenCalledTimes(2);
      });
    });

    it.each(["asked", "remembered a refusal"])(
      "checks itself when a launch %s while the start waited for the opening's check",
      async (event) => {
        await confirming(async ({ confirm, warm, probe, copy }) => {
          const codes = programCodes();
          const verdict = deferred<"started">();
          probe.mockReturnValueOnce(verdict.promise).mockResolvedValue("spawn-refused");
          warm("opening");
          const waiting = confirm(undefined, "corr-waiting");
          if (event === "asked")
            expect(() => {
              requireUnguardedRunChoice("spawn-refused", "launch");
            }).toThrow();
          else
            rememberWindowsProgramRefusal(
              { path: "helper", identity: "confirm" },
              "probe-mismatch",
            );
          verdict.resolve("started");
          await expect(waiting).rejects.toMatchObject({ reason: "blocked" });
          expect(codes()).toEqual([["corr-waiting", "OPENING_AWAITED"]]);
          expect(copy).toHaveBeenCalledTimes(2);
        });
      },
    );

    // Both checks share one limit: the start never waits for the second as long as for the first.
    it("checks itself in the time left when the opening's check ends without a verdict", async () => {
      vi.useFakeTimers({ toFake: ["performance"] });
      const limits = vi.spyOn(AbortSignal, "timeout");
      try {
        await confirming(async ({ confirm, warm, probe, copy }) => {
          let fail = (_error: Error): void => undefined;
          const verdict = new Promise<"started">((_resolve, reject) => {
            fail = reject;
          });
          probe.mockReturnValueOnce(verdict).mockResolvedValue("spawn-refused");
          warm("opening");
          const waiting = confirm(undefined, "corr");
          vi.advanceTimersByTime(100_000);
          fail(new Error("the check could not run"));
          await expect(waiting).rejects.toMatchObject({ reason: "blocked" });
          expect(copy).toHaveBeenCalledTimes(2);
          expect(limits.mock.calls).toEqual([[120_000], [20_000]]);
        });
      } finally {
        limits.mockRestore();
        vi.useRealTimers();
      }
    });

    it("checks a started helper again once a launch found it blocked", async () => {
      await confirming(async ({ confirm, probe }) => {
        probe.mockResolvedValue("started");
        await confirm(undefined, "corr");
        expect(() => {
          requireUnguardedRunChoice("spawn-refused", "launch");
        }).toThrow();
        probe.mockResolvedValue("spawn-refused");
        await expect(confirm(undefined, "corr")).rejects.toMatchObject({
          reason: "blocked",
        });
        expect(probe).toHaveBeenCalledTimes(2);
      });
    });

    // The launch passed the check, but the real supervisor never proved itself: no question was open.
    it("asks before the next run once a launch remembered a refused helper", async () => {
      await confirming(async ({ confirm, probe }) => {
        probe.mockResolvedValue("started");
        await confirm(undefined, "corr");
        rememberWindowsProgramRefusal({ path: "helper", identity: "confirm" }, "probe-mismatch");
        expect(unguardedRunQuestion()).toBeUndefined();
        probe.mockResolvedValue("probe-mismatch");
        await expect(confirm(undefined, "corr")).rejects.toMatchObject({
          reason: "blocked",
        });
        // A good check counts again until the next refused launch.
        probe.mockResolvedValue("started");
        await confirm(undefined, "corr");
        await confirm(undefined, "corr");
        expect(probe).toHaveBeenCalledTimes(3);
      });
    });

    it("keeps the question a launch asked while an earlier check was still going on", async () => {
      await confirming(async ({ confirm, probe }) => {
        probe.mockImplementationOnce(() => {
          expect(() => {
            requireUnguardedRunChoice("spawn-refused", "launch");
          }).toThrow();
          return Promise.resolve("started");
        });
        await confirm(undefined, "corr");
        expect(unguardedRunQuestion()).toBe("blocked");
      });
    });

    it("ends the question once Windows starts the helper", async () => {
      await confirming(async ({ confirm, probe }) => {
        probe.mockResolvedValueOnce("spawn-refused").mockResolvedValue("started");
        await expect(confirm(undefined, "corr")).rejects.toMatchObject({
          reason: "blocked",
        });
        expect(unguardedRunQuestion()).toBe("blocked");
        await confirm(undefined, "corr");
        expect(unguardedRunQuestion()).toBeUndefined();
      });
    });

    it("asks without a check when the package came without its helper", async () => {
      await confirming(
        async ({ confirm, probe }) => {
          await expect(confirm(undefined, "corr")).rejects.toMatchObject({
            reason: "blocked",
          });
          expect(probe).not.toHaveBeenCalled();
        },
        {
          nativeHelperPath: undefined,
          nativeHelperSha256: undefined,
          windowsSupervisorUnavailable: "missing",
        },
      );
    });

    it("ends the check itself when the start is given up", async () => {
      await confirming(async ({ confirm, probe, copy }) => {
        const left = new AbortController();
        const ended: unknown[] = [];
        probe.mockImplementation((_path, signal) => {
          left.abort();
          ended.push(signal.aborted);
          return Promise.reject(new Error("stopped"));
        });
        await expect(confirm(left.signal, "corr")).resolves.toBeUndefined();
        expect(ended).toEqual([true]);
        expect(copy.mock.calls[0]?.[2]).toHaveProperty("signal.aborted", true);
      });
    });

    it("asks when the copy was refused and leaves any other failure to the launch", async () => {
      await confirming(async ({ confirm, copy, diagnostics }) => {
        copy.mockRejectedValueOnce(Object.assign(new Error("denied"), { code: "EPERM" }));
        await expect(confirm(undefined, "corr")).rejects.toMatchObject({
          reason: "blocked",
        });
        copy.mockRejectedValueOnce(new Error("native-helper-verification-failed"));
        await expect(confirm(undefined, "corr-confirm")).resolves.toBeUndefined();
        expect(diagnostics).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            operation: "coding-runtime.windows-program-probe",
            source: "use",
            correlationId: "corr-confirm",
          }),
        );
        const left = AbortSignal.abort();
        copy.mockRejectedValueOnce(Object.assign(new Error("denied"), { code: "EPERM" }));
        await expect(confirm(left, "corr")).resolves.toBeUndefined();
      });
    });
  });

  // Process-tree qualification does not prove gateway-only network enforcement. Composition
  // can prepare the run, but the native backend must receive the policy and refuse an unsafe start.
  it("composes a release-qualified Windows native run", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-production-opencode-native-release-"));
    try {
      const portable = releaseQualifiedNativeRuntime(root);
      const backend = createProductionOpenCodeBackend(backendInput(root, portable));

      const run = backend.createRun(runInput(root));

      expect(run.launch.confinement).toMatchObject({
        platform: "win32",
        arch: "x64",
        backend: "windows-job-object",
      });
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });
  it.each(["dev", "release"] as const)(
    "binds gateway confinement into the %s native supervisor",
    (lane) => {
      const root = mkdtempSync(join(tmpdir(), "keiko-native-gateway-policy-"));
      try {
        const portable =
          lane === "dev" ? windowsDevLaneRuntime(root) : releaseQualifiedNativeRuntime(root);
        const input = backendInput(root, portable);
        const request = runInput(root);
        const factory = vi.spyOn(nativeBackend, "createNativeRuntimeProcessBackend");
        createProductionOpenCodeBackend(input).createRun(request);
        expect(factory).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            gatewayConfinement: createRuntimeGatewayConfinement({
              gatewayUrl: input.gatewayUrl,
              runId: request.minted.authorityRef.runId,
              treeBindingId: request.minted.treeBindingId,
              envelopeDigest: request.minted.authorityRef.envelopeDigest,
              runtimeArtifactDigest: portable.sidecar.shippedExecutableSha256,
              modelProfileDigest: codingRuntimeFactDigest(request.context.modelProfile),
            }),
          }),
        );
      } finally {
        rmSync(root, { force: true, recursive: true });
      }
    },
  );

  // #4068: composition binds the gateway policy into every Windows run (ADR-0043), and the native
  // backend can enforce it only through the installed broker. A runtime that yields no broker pin
  // (an evaluation package without independent artifact approval) therefore refuses every start,
  // and readiness must not offer one.
  it.each(["governed-assist", "supervised-coding", "autonomous-delivery"] as const)(
    "refuses an unqualified Windows runtime in a separate workspace with %s authority",
    (mode) => {
      const root = mkdtempSync(join(tmpdir(), "keiko-windows-unqualified-lane-"));
      try {
        const portable: ResolvedPortableOpenCodeRuntime = {
          ...releaseQualifiedNativeRuntime(root),
          platformAssurance: "evaluation-unqualified",
        };
        const workspaceRoot = join(root, mode);
        mkdirSync(workspaceRoot);
        const base = runInput(workspaceRoot);
        const request: ProductionRuntimeBackendInput = {
          ...base,
          request: { ...base.request, requestedMode: mode },
          context: { ...base.context, deploymentCeiling: mode },
          minted: { ...base.minted, effectiveMode: mode },
        };
        const factory = vi.spyOn(nativeBackend, "createNativeRuntimeProcessBackend");
        createProductionOpenCodeBackend(backendInput(root, portable)).createRun(request);
        const created = factory.mock.results.at(-1)?.value as RuntimeProcessBackend;

        expect(() =>
          created.spawnOwnedTree({
            runId: request.minted.authorityRef.runId,
            treeBindingId: request.minted.treeBindingId,
          } as RuntimeSupervisorLaunchRequest),
        ).toThrow(GATEWAY_UNSUPPORTED_ON_HOST_REASON);
        expect(windowsRuntimeRefusal(portable)).toBe("gateway-service-unqualified");
      } finally {
        rmSync(root, { force: true, recursive: true });
      }
    },
  );

  it.each(["dev-checkout", "npm-runtime-package", "portable-evaluation"] as const)(
    "prepares an approved Windows %s after a verified supervisor absence",
    (lane) => {
      const root = mkdtempSync(join(tmpdir(), "keiko-missing-helper-"));
      try {
        const original = brokerRuntime(root, lane);
        const portable: ResolvedPortableOpenCodeRuntime = {
          ...original,
          nativeHelperPath: undefined,
          nativeHelperSha256: undefined,
          windowsSupervisorUnavailable: "missing",
        };
        expect(windowsRuntimeRefusal(portable)).toBeUndefined();
        const factory = vi.spyOn(nativeBackend, "createNativeRuntimeProcessBackend");
        createProductionOpenCodeBackend(backendInput(root, portable)).createRun(runInput(root));
        expect(factory).toHaveBeenCalledWith(
          expect.objectContaining({ windowsSupervisorUnavailable: "missing" }),
        );
      } finally {
        rmSync(root, { force: true, recursive: true });
      }
    },
  );

  // A Windows native run searches with Keiko: no ripgrep is looked for or offered.
  function expectKeikoSearch(
    events: readonly ServerLogEvent[],
    composed: readonly (readonly [{ readonly ripgrepVerified?: boolean | undefined }])[],
    isolation: string | undefined,
  ): void {
    const ripgrep = events.find((event) => event.op === "coding-runtime.ripgrep.resolved");
    expect([
      ripgrep?.extra?.outcome === "skipped",
      composed.at(-1)?.[0].ripgrepVerified === false,
    ]).toEqual([
      isolation !== undefined,
      // No pinned binary lies in this fixture, so the mapped run is unverified as well.
      true,
    ]);
  }

  function expectNoSupervisor(backend: ReturnType<typeof createProductionOpenCodeBackend>): void {
    expect(backend.warmWindowsSupervisor).toBeUndefined();
    expect(backend.confirmRunProtection).toBeUndefined();
  }

  function pinnedRuntime(
    fixture: ResolvedPortableOpenCodeRuntime,
  ): ResolvedPortableOpenCodeRuntime {
    const protocol = openCodeRuntimeVersionPin(fixture.sidecar.summary.upstreamVersion);
    if (protocol === undefined) throw new Error("expected the pinned runtime protocol");
    return {
      ...fixture,
      sidecar: { ...fixture.sidecar, protocolSchemaRawSha256: protocol.rawSchemaSha256 },
    };
  }

  function preparedRuns(base: string | undefined): readonly string[] {
    return base === undefined ? [] : readdirSync(base).map((name) => join(base, name));
  }

  // An upgrade may still have the old choice on disk. Neither launch nor tool admission reads it.
  it.each([
    ["native", "standalone", "standalone", "chosen-standalone"],
    ["native", "sandbox", "standalone", "chosen-standalone"],
    ["native", undefined, "standalone", "chosen-standalone"],
    ["direct", "standalone", undefined, undefined],
  ] as const)(
    "starts a pinned Windows run in the %s profile with the stored choice %s",
    async (profile, choice, isolation, absence) => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-windows-choice-")));
      try {
        // Keep the account profile out of the fixture. The mapped profile still uses its grant.
        const selected = join(root, "private");
        const select = vi.spyOn(windowsState, "windowsRunStateBase").mockResolvedValue(selected);
        const fixture = brokerRuntime(root, "npm-runtime-package");
        const portable = pinnedRuntime(fixture);
        const factory = vi.spyOn(nativeBackend, "createNativeRuntimeProcessBackend");
        const resolveWindowsIsolation = vi.fn(() => choice);
        const composed = vi.spyOn(composition, "createOpenCodeRuntimeComposition");
        const events: ServerLogEvent[] = [];
        const runtimeStateRoot = join(root, "keiko-state");
        mkdirSync(runtimeStateRoot);
        const backend = createProductionOpenCodeBackend({
          ...backendInput(root, portable),
          runtimeStateRoot,
          gatewayReadiness: createOpenCodeGatewayReadinessRegistry(profile),
          activityLog: { write: (event: ServerLogEvent): number => events.push(event) },
          ...{ resolveWindowsIsolation },
        });
        if (profile === "native") expectNoSupervisor(backend);
        const workspace = join(root, "project");
        mkdirSync(workspace);
        const input = decimalRunInput(workspace);
        const { runId, projectId, workspaceRoot } = input.context;
        const toolIsolation = backend.runIsolation?.({ runId, projectId, workspaceRoot });
        expect(toolIsolation).toBe(isolation);
        const prepared: string[] = [];
        const run = backend.createRun({
          ...input,
          toolIsolation,
          resolveWorkspaceRootAccess: () => createOrdinaryWorkspaceRootAccess(workspaceRoot),
          canSpawnRuntime: () => {
            const ordinary = composed.mock.lastCall?.[0].stateBaseRoot;
            prepared.push(...preparedRuns(select.mock.calls.length > 0 ? selected : ordinary));
            return false;
          },
        });
        const options = factory.mock.calls.at(-1)?.[0];
        if (options === undefined) throw new Error("expected a Windows process backend");
        expect(composed.mock.calls.at(-1)?.[0].toolIsolation).toBe(toolIsolation);
        try {
          expect(
            await run.manager.start({
              ...run.launch,
              runId: input.minted.authorityRef.runId,
              treeBindingId: input.minted.treeBindingId,
              authorityEnvelopeDigest: input.minted.authorityRef.envelopeDigest,
              taskRef: input.context.taskId,
              workspaceRoot,
              requestedMode: input.request.requestedMode,
              effectiveMode: input.minted.effectiveMode,
            }),
          ).toMatchObject({ ok: false, failureCode: "authority-resolution-failed" });
          if (process.platform === "win32" && toolIsolation === "standalone") {
            expect(select).toHaveBeenCalledExactlyOnceWith(
              join(runtimeStateRoot, "oc"),
              runId,
              expect.objectContaining({ signal: expect.any(AbortSignal) as unknown }),
            );
            expect(prepared).toEqual([
              openCodeRunRoot(selected, input.minted.authorityRef.runId, true),
            ]);
            expect(options.windowsFilesystemGrants).toBeUndefined();
          } else {
            expect(select).not.toHaveBeenCalled();
            expectRunPlace(
              runtimeStateRoot,
              prepared,
              options.windowsFilesystemGrants,
              toolIsolation,
            );
          }
        } finally {
          await run.dispose?.();
        }
        expectKeikoSearch(events, composed.mock.calls, isolation);
        expect(resolveWindowsIsolation).not.toHaveBeenCalled();
        expect(options.windowsSupervisorUnavailable).toBe(absence);
        expect(options.helperPath).toBe(
          absence === undefined ? portable.nativeHelperPath : undefined,
        );
        expect(options.expectedHelperSha256 === undefined).toBe(absence !== undefined);
      } finally {
        rmSync(root, { force: true, recursive: true });
      }
    },
  );

  it("keeps the original Windows path separate from the native launch", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-windows-path-source-"));
    try {
      const base = backendInput(root, brokerRuntime(root, "npm-runtime-package"));
      const factory = vi.spyOn(nativeBackend, "createNativeRuntimeProcessBackend");
      const inheritedPath = String.raw`"C:\Program Files\nodejs\";C:\Windows\System32`;
      const backend = createProductionOpenCodeBackend({
        ...base,
        processEnv: { ...base.processEnv, Path: inheritedPath },
        gatewayReadiness: createOpenCodeGatewayReadinessRegistry("native"),
      });
      // A stale admission can never send the Windows Workbench back through the helper.
      backend.createRun({ ...runInput(root), toolIsolation: "sandbox" });
      expect(factory.mock.calls.at(-1)?.[0].windowsSandboxPath).toBeUndefined();
      expect(factory.mock.calls.at(-1)?.[0].helperPath).toBeUndefined();
      const mapped = createProductionOpenCodeBackend({
        ...base,
        gatewayReadiness: createOpenCodeGatewayReadinessRegistry("direct"),
        processEnv: { ...base.processEnv, Path: inheritedPath },
      });
      mapped.createRun({ ...runInput(root), toolIsolation: "sandbox" });
      expect(factory.mock.calls.at(-1)?.[0].windowsSandboxPath).toBe(inheritedPath);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it.each(["macos-arm64", "linux-x64"] as const)("asks for no choice on %s", (target) => {
    expect(windowsRunIsolation(target, "native")).toBeUndefined();
  });

  // #4068 (ADR-0043 D21): every pinned Windows lane runs through its verified supervisor, which
  // confines the tree itself as the signed-in user; readiness asks no installed service.
  it.each(["dev-checkout", "npm-runtime-package", "portable-evaluation"] as const)(
    "runs a Windows %s through the supervisor it pinned, and readiness asks no service",
    (lane) => {
      const root = mkdtempSync(join(tmpdir(), "keiko-windows-dev-checkout-"));
      try {
        const portable = brokerRuntime(root, lane);
        const factory = vi.spyOn(nativeBackend, "createNativeRuntimeProcessBackend");
        createProductionOpenCodeBackend(backendInput(root, portable)).createRun(runInput(root));

        expect(portable.nativeHelperSha256).toMatch(/^[a-f0-9]{64}$/u);
        expect(factory).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            useWindowsRelayConfinement: true,
            expectedHelperSha256: portable.nativeHelperSha256,
            // A user's own checkout: the tree gets its runtime and private state, and no worktree.
            windowsFilesystemGrants: [
              // Kept through a capability: no run edits the ACL of files other starts attest.
              {
                path: join(portable.installRoot, portable.sidecar.payloadRootPath),
                access: "read",
                principal: "capability",
                capability: windowsWorkspaceCapability(
                  join(portable.installRoot, portable.sidecar.payloadRootPath),
                ),
              },
              expect.objectContaining({ access: "modify", principal: "tree" }),
            ],
          }),
        );
        expect(windowsRuntimeRefusal(portable)).toBeUndefined();
      } finally {
        rmSync(root, { force: true, recursive: true });
      }
    },
  );

  // #4068 (proposal B1): a Keiko-managed worktree is readable through its own capability only.
  it("lets one launch at a time rewrite the runtime's entry until one applied it", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-windows-rewrite-grants-"));
    try {
      const portable = windowsDevLaneRuntime(root);
      const path = join(portable.installRoot, portable.sidecar.payloadRootPath);
      const factory = vi.spyOn(nativeBackend, "createNativeRuntimeProcessBackend");
      const backend = createProductionOpenCodeBackend(backendInput(root, portable));
      const launch = (): nativeBackend.WindowsGrantClaim => {
        backend.createRun(runInput(root));
        const claim = factory.mock.lastCall?.[0].claimWindowsGrants?.();
        if (claim === undefined) throw new Error("expected a composed supervisor");
        return claim;
      };
      const rewrite = [{ path, access: "read", principal: "tree" }];

      // Five starts at once: a second edit of the shared folder would reach the attestations of all.
      const together = [launch(), launch(), launch(), launch(), launch()];
      expect(together.map(({ grants }) => grants)).toEqual([rewrite, [], [], [], []]);
      // One that carried no rewrite hands nothing on.
      together[1]?.ended(false);
      expect(launch().grants).toEqual([]);

      // The first ended before its grants were applied: failed, cancelled or blocked.
      together[0]?.ended(false);
      const second = launch();
      expect(second.grants).toEqual(rewrite);
      second.ended(true);
      // Its later exit takes nothing back.
      second.ended(false);
      expect(launch().grants).toEqual([]);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  // ripgrep can arrive after the runtime was proven, so each directory has its own proof.
  it("rewrites the ripgrep directory's entry by the same rule as the runtime's", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-windows-rewrite-ripgrep-"));
    try {
      const portable = windowsDevLaneRuntime(root);
      const runtimeRoot = join(portable.installRoot, portable.sidecar.payloadRootPath);
      const outside = join(root, ".ripgrep", "15.1.0", "win32-x64");
      const factory = vi.spyOn(nativeBackend, "createNativeRuntimeProcessBackend");
      const resolve = vi.spyOn(ripgrepLaunch, "resolveOpenCodeRipgrep");
      onTestFinished(() => {
        resolve.mockRestore();
      });
      const launch = (ripgrep: OpenCodeRipgrepResolution): nativeBackend.WindowsGrantClaim => {
        resolve.mockReturnValue(ripgrep);
        createProductionOpenCodeBackend(backendInput(root, portable)).createRun(runInput(root));
        const claim = factory.mock.lastCall?.[0].claimWindowsGrants?.();
        if (claim === undefined) throw new Error("expected a composed supervisor");
        return claim;
      };
      const rewritten = ({ grants }: nativeBackend.WindowsGrantClaim): readonly string[] =>
        grants.map((grant) => grant.path);

      launch(UNVERIFIED_RIPGREP).ended(true);
      const first = launch(verifiedRipgrep(outside));
      expect(rewritten(first)).toEqual([outside]);
      expect(rewritten(launch(verifiedRipgrep(join(runtimeRoot, "rg"))))).toEqual([]);
      first.ended(true);
      expect(rewritten(launch(verifiedRipgrep(outside)))).toEqual([]);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("grants a managed worktree read access through that worktree's capability", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-windows-managed-grants-"));
    try {
      const portable = windowsDevLaneRuntime(root);
      const run = runInput(root);
      const managed = {
        ...run,
        resolveWorkspaceRootAccess: (): WorkspaceRootAccess =>
          ({ kind: "managed-task" }) as unknown as WorkspaceRootAccess,
      };
      const input = { ...backendInput(root, portable), ripgrep: UNVERIFIED_RIPGREP };
      const grants = windowsFilesystemGrants(portable, input, managed, "direct");
      const capability = windowsWorkspaceCapability(run.context.workspaceRoot);

      expect(capability).toMatch(/^keiko\.workspace\.[a-f0-9]{32}$/u);
      expect(windowsWorkspaceCapability(run.context.workspaceRoot.toUpperCase())).toBe(capability);
      expect(grants.at(-1)).toEqual({
        path: run.context.workspaceRoot,
        access: "read",
        principal: "capability",
        capability,
      });
      expect(grants.filter((grant) => grant.access === "modify")).toHaveLength(1);
      // The runtime and private state; no workspace when its access is unresolved.
      expect(windowsFilesystemGrants(portable, input, run, "direct")).toHaveLength(2);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  // #4068: the operator's own folder is readable through its capability as well, and a protected
  // folder (here the profile itself) receives no grant at all.
  it("grants the operator's own folder read access through its capability", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-windows-own-grants-"));
    const stateRoot = mkdtempSync(join(tmpdir(), "keiko-windows-own-state-"));
    try {
      const portable = windowsDevLaneRuntime(root);
      const run = runInput(root);
      const ordinary = {
        ...run,
        resolveWorkspaceRootAccess: (): WorkspaceRootAccess =>
          ({ kind: "ordinary" }) as unknown as WorkspaceRootAccess,
      };
      const input = { ...backendInput(root, portable), ripgrep: UNVERIFIED_RIPGREP };
      const outsideProfile = {
        ...input,
        runtimeStateRoot: stateRoot,
        processEnv: { USERPROFILE: join(stateRoot, "profile") },
      };
      expect(windowsFilesystemGrants(portable, outsideProfile, ordinary, "direct").at(-1)).toEqual({
        path: run.context.workspaceRoot,
        access: "read",
        principal: "capability",
        capability: windowsWorkspaceCapability(run.context.workspaceRoot),
      });
      const profile = { ...outsideProfile, processEnv: { USERPROFILE: run.context.workspaceRoot } };
      expect(
        windowsFilesystemGrants(portable, profile, ordinary, "direct").some(
          (grant) => grant.principal === "capability",
        ),
      ).toBe(true);
      expect(
        windowsFilesystemGrants(portable, profile, ordinary, "direct").some(
          (grant) => grant.path === run.context.workspaceRoot,
        ),
      ).toBe(false);
    } finally {
      rmSync(root, { force: true, recursive: true });
      rmSync(stateRoot, { force: true, recursive: true });
    }
  });

  it("protects Windows folders with or without the supervisor and defers the volume check", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-windows-location-"));
    try {
      const portable = windowsDevLaneRuntime(root);
      const run = runInput(root);
      const at = (
        workspaceRoot: string,
        kind: "ordinary" | "managed-task",
      ): Pick<ProductionRuntimeBackendInput, "context" | "resolveWorkspaceRootAccess"> => ({
        context: { ...run.context, workspaceRoot },
        resolveWorkspaceRootAccess: (): WorkspaceRootAccess =>
          ({ kind }) as unknown as WorkspaceRootAccess,
      });
      const refusal = (attempt: () => void): ReturnType<typeof refusedLaunch> => {
        try {
          attempt();
        } catch (error) {
          expect(error).toBeInstanceOf(CodingRuntimeLaunchRejectedError);
          return refusedLaunch(error);
        }
        throw new Error("Expected the start to be refused.");
      };
      const env = { SystemDrive: "C:", USERPROFILE: "C:\\Users\\ada" };
      const windows = {
        portable,
        processEnv: env,
        runtimeStateRoot: "C:\\Users\\ada\\.keiko-standalone\\ui",
      };

      const start = (
        input: Parameters<typeof assertWindowsWorkspaceLocation>[0],
        workspaceRoot: string,
        kind: "ordinary" | "managed-task",
      ): (() => void) => {
        return (): void => {
          assertWindowsWorkspaceLocation(input, at(workspaceRoot, kind));
        };
      };

      // The operator's own folders start, inside or outside the profile, as on macOS.
      expect(start(windows, "C:\\repos\\keiko", "ordinary")).not.toThrow();
      expect(start(windows, "C:\\Users\\ada\\projects\\keiko", "ordinary")).not.toThrow();
      // A grant there would cover a drive, the profile and its credentials, or Keiko's own state.
      for (const folder of [
        "C:\\",
        "C:\\Users",
        "C:\\Users\\ada",
        "c:\\users\\ADA",
        "C:\\Users\\ada\\.keiko\\private",
        "C:\\Users\\ada\\.keiko-standalone",
        "C:\\Users\\ada\\.keiko-standalone\\ui\\files",
        "repos\\keiko",
      ]) {
        expect(refusal(start(windows, folder, "ordinary")), folder).toEqual({
          ok: false,
          failureCode: "workspace-location-unsupported",
        });
      }
      const withoutHelper = {
        ...windows,
        portable: {
          ...portable,
          nativeHelperPath: undefined,
          nativeHelperSha256: undefined,
          windowsSupervisorUnavailable: "missing" as const,
        },
      };
      for (const candidate of [windows, withoutHelper]) {
        expect(start(candidate, "D:\\state\\task-workspaces\\t1", "managed-task")).not.toThrow();
        expect(start(candidate, "D:\\repos\\keiko", "ordinary")).not.toThrow();
        expect(start(candidate, "c:\\state\\task-workspaces\\t1", "managed-task")).not.toThrow();
        for (const folder of ["D:\\", "C:\\Users", env.USERPROFILE, windows.runtimeStateRoot]) {
          expect(refusal(start(candidate, folder, "ordinary")), folder).toEqual({
            ok: false,
            failureCode: "workspace-location-unsupported",
          });
        }
      }
      expect(
        start(
          { ...windows, portable: npmLaneMacRuntime(join(root, "mac")) },
          env.USERPROFILE,
          "ordinary",
        ),
      ).not.toThrow();
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("binds the selected volume to the pinned Windows launch before the helper decision", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-windows-volume-"));
    try {
      const portable = windowsDevLaneRuntime(root);
      const input = { ...backendInput(root, portable), processEnv: { SystemDrive: "E:" } };
      const factory = vi.spyOn(nativeBackend, "createNativeRuntimeProcessBackend");
      const reachedLaunch = new Error("reached-native-launch");
      for (const [drive, other] of [
        ["E:", false],
        ["D:", true],
      ] as const) {
        factory.mockImplementationOnce(() => {
          throw reachedLaunch;
        });
        const run = runInput(drive + "\\repos\\app");
        expect(() => createProductionOpenCodeBackend(input).createRun(run)).toThrow(reachedLaunch);
        expect(factory).toHaveBeenLastCalledWith(
          expect.objectContaining({
            workspaceRoot: run.context.workspaceRoot,
            windowsWorkspaceOnAnotherVolume: other,
          }),
        );
      }
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("names a drive letter or UNC share other than the system drive as another volume", () => {
    const env = { SystemDrive: "E:" };
    expect(onAnotherWindowsVolume("E:\\keiko\\state", env)).toBe(false);
    expect(onAnotherWindowsVolume("e:/keiko/state", env)).toBe(false);
    expect(onAnotherWindowsVolume("C:\\keiko\\state", env)).toBe(true);
    expect(onAnotherWindowsVolume("\\\\server\\share\\keiko", env)).toBe(true);
    expect(onAnotherWindowsVolume("C:\\keiko", {})).toBe(false);
    expect(onAnotherWindowsVolume("D:\\keiko", {})).toBe(true);
    // A POSIX path is no Windows host path, so it names no volume.
    expect(onAnotherWindowsVolume("/tmp/keiko", {})).toBe(false);
  });

  // #4068: the verified ripgrep directory is the only entry on the runtime's PATH. A checkout keeps
  // it in its own `.ripgrep`, outside the runtime root, so the tree must be able to run it there;
  // one inside the runtime root is already covered by that root's grant.
  it("grants read access to a verified ripgrep outside its runtime root, set once and kept", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-windows-ripgrep-grants-"));
    try {
      const portable = windowsDevLaneRuntime(root);
      const run = runInput(root);
      const runtimeRoot = join(portable.installRoot, portable.sidecar.payloadRootPath);
      const outside = join(root, ".ripgrep", "15.1.0", "win32-x64");
      const grants = windowsFilesystemGrants(
        portable,
        { ...backendInput(root, portable), ripgrep: verifiedRipgrep(outside) },
        run,
        "direct",
      );

      expect(grants).toContainEqual({
        path: outside,
        access: "read",
        principal: "capability",
        capability: windowsWorkspaceCapability(outside),
      });
      // Only the run's own private state is still granted to the tree, and revoked with it.
      expect(grants.filter((grant) => grant.principal === "tree")).toHaveLength(1);
      expect(
        windowsFilesystemGrants(
          portable,
          { ...backendInput(root, portable), ripgrep: verifiedRipgrep(join(runtimeRoot, "rg")) },
          run,
          "direct",
        ),
      ).toHaveLength(2);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  // #4068: the developer override may name any directory; a grant would expose all of it to the
  // AppContainer, so only the Keiko-owned layouts are granted.
  it("does not grant the directory of a ripgrep override outside the runtime root", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-windows-ripgrep-override-"));
    try {
      const portable = windowsDevLaneRuntime(root);
      const ripgrep = verifiedRipgrep(join(root, "users-bin"), "override");
      const grants = windowsFilesystemGrants(
        portable,
        { ...backendInput(root, portable), ripgrep },
        runInput(root),
        "direct",
      );
      expect(grants.map((grant) => grant.path)).not.toContain(join(root, "users-bin"));
      expect(grants).toHaveLength(2);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  // The KGG1 frame grants the actual execution copy at launch. An installed directory is
  // eligible independently when it holds verified ripgrep and is otherwise kept out.
  it("does not grant the installed supervisor directory solely for the relay image", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-windows-supervisor-grant-"));
    try {
      const portable = windowsDevLaneRuntime(root);
      const run = runInput(root);
      const supervisorDirectory = dirname(portable.nativeHelperPath ?? "");
      const input = { ...backendInput(root, portable), ripgrep: UNVERIFIED_RIPGREP };
      const grants = windowsFilesystemGrants(portable, input, run, "direct");
      expect(grants.map(({ path }) => path)).not.toContain(supervisorDirectory);

      // The same directory as the verified ripgrep is granted once.
      const shared = windowsFilesystemGrants(
        portable,
        { ...backendInput(root, portable), ripgrep: verifiedRipgrep(supervisorDirectory) },
        run,
        "direct",
      );
      expect(shared.filter((grant) => grant.path === supervisorDirectory)).toHaveLength(1);

      // A supervisor inside the runtime root is covered by that root's grant.
      const runtimeRoot = join(portable.installRoot, portable.sidecar.payloadRootPath);
      const inside = {
        ...portable,
        nativeHelperPath: join(runtimeRoot, "keiko-runtime-supervisor.exe"),
      };
      expect(windowsFilesystemGrants(inside, input, run, "direct")).toHaveLength(2);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  // #3897: OpenCode's own file tools write the workspace, so its tree writes there, and a linked
  // worktree's Git directory stays readable only.
  it("grants a native run write access to its workspace and read access to its Git directory", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-windows-native-grants-")));
    try {
      const portable = windowsDevLaneRuntime(root);
      const git = (cwd: string, ...args: readonly string[]): void => {
        execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd });
      };
      const repositoryRoot = join(root, "repository");
      const workspaceRoot = join(root, "worktree");
      mkdirSync(repositoryRoot);
      git(repositoryRoot, "init", "-q");
      git(repositoryRoot, "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "a");
      git(repositoryRoot, "worktree", "add", "-q", workspaceRoot);
      const base = runInput(root);
      const run = {
        ...base,
        context: { ...base.context, workspaceRoot },
        resolveWorkspaceRootAccess: (): WorkspaceRootAccess =>
          ({ kind: "managed-task", repositoryRoot }) as unknown as WorkspaceRootAccess,
      };
      const events: ServerLogEvent[] = [];
      const input = {
        ...backendInput(root, portable),
        ripgrep: UNVERIFIED_RIPGREP,
        activityLog: { write: (event: ServerLogEvent): number => events.push(event) },
      };
      const common = join(repositoryRoot, ".git");

      expect(windowsFilesystemGrants(portable, input, run, "native").slice(2)).toEqual([
        { path: workspaceRoot, access: "modify", principal: "tree" },
        {
          path: common,
          access: "read",
          principal: "capability",
          capability: windowsWorkspaceCapability(common),
        },
      ]);
      expect(events).toEqual([
        expect.objectContaining({
          op: "coding-runtime.git-metadata.resolved",
          correlationId: "run-windows",
          extra: expect.objectContaining({
            layout: "linked-worktree",
            readRootCount: 1,
          }) as unknown,
        }),
      ]);
      // The mapped tools act through Keiko: their tree still only reads the workspace.
      expect(windowsFilesystemGrants(portable, input, run, "direct").slice(2)).toEqual([
        {
          path: workspaceRoot,
          access: "read",
          principal: "capability",
          capability: windowsWorkspaceCapability(workspaceRoot),
        },
      ]);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it.each(["governed-assist", "supervised-coding", "autonomous-delivery"] as const)(
    "promises a native Windows run in %s no more egress than its relay enforces",
    (effectiveMode) => {
      const root = mkdtempSync(join(tmpdir(), "keiko-windows-native-egress-"));
      const factory = vi.spyOn(nativeBackend, "createNativeRuntimeProcessBackend");
      try {
        const portable = windowsDevLaneRuntime(root);
        const base = runInput(root);
        createProductionOpenCodeBackend({
          ...backendInput(root, portable),
          gatewayReadiness: createOpenCodeGatewayReadinessRegistry("native"),
          activityLog: { write: (): void => undefined },
        }).createRun({ ...base, minted: { ...base.minted, effectiveMode } });
        expect(factory.mock.calls.at(-1)?.[0].gatewayConfinement).toMatchObject({
          profile: "keiko-native",
          egress: "loopback-only",
        });
      } finally {
        factory.mockRestore();
        rmSync(root, { force: true, recursive: true });
      }
    },
  );

  it("grants a native run nothing in a protected folder", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-windows-native-protected-"));
    try {
      const portable = windowsDevLaneRuntime(root);
      const run = {
        ...runInput(root),
        resolveWorkspaceRootAccess: (): WorkspaceRootAccess =>
          ({ kind: "ordinary" }) as unknown as WorkspaceRootAccess,
      };
      const input = {
        ...backendInput(root, portable),
        ripgrep: UNVERIFIED_RIPGREP,
        processEnv: { USERPROFILE: run.context.workspaceRoot },
      };
      expect(windowsFilesystemGrants(portable, input, run, "native")).toHaveLength(2);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("asks no installed service for a release-qualified Windows runtime", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-windows-released-lane-"));
    try {
      const portable: ResolvedPortableOpenCodeRuntime = {
        ...releaseQualifiedNativeRuntime(root),
        nativeHelperSha256: "a".repeat(64),
      };
      // ADR-0043 D21: the verified supervisor confines the run; no service gates readiness.
      expect(windowsRuntimeRefusal(portable)).toBeUndefined();
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("has no Windows gateway fact for another platform's runtime", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-linux-released-lane-"));
    try {
      expect(windowsRuntimeRefusal(releaseQualifiedLinuxRuntime(root))).toBeUndefined();
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("composes a release-qualified Linux run through the namespace gateway backend", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-linux-gateway-composition-"));
    try {
      const portable = releaseQualifiedLinuxRuntime(root);
      const input = backendInput(root, portable);
      const request = runInput(root);
      const gatewayFactory = vi.spyOn(gatewayBackend, "createDevLaneRuntimeProcessBackend");
      const nativeFactory = vi.spyOn(nativeBackend, "createNativeRuntimeProcessBackend");

      const run = createProductionOpenCodeBackend(input).createRun(request);

      expect(run.launch.confinement).toMatchObject({
        platform: "linux",
        arch: "x64",
        backend: "linux-namespace-gateway",
      });
      expect(gatewayFactory).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          identity: {
            platform: "linux",
            arch: "x64",
            backend: "linux-namespace-gateway",
          },
          gatewayConfinement: createRuntimeGatewayConfinement({
            gatewayUrl: input.gatewayUrl,
            runId: request.minted.authorityRef.runId,
            treeBindingId: request.minted.treeBindingId,
            envelopeDigest: request.minted.authorityRef.envelopeDigest,
            runtimeArtifactDigest: portable.sidecar.shippedExecutableSha256,
            modelProfileDigest: codingRuntimeFactDigest(request.context.modelProfile),
          }),
        }),
      );
      expect(nativeFactory).not.toHaveBeenCalled();
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  // #3897: the native profile's kernel network disposition follows the run's EFFECTIVE mode, and
  // the Linux native run receives the same accepted filesystem the macOS run does.
  itWithPosixNativeRoots.each([
    ["governed-assist", "loopback-only"],
    ["supervised-coding", "loopback-only"],
    ["autonomous-delivery", "inherited"],
  ] as const)(
    "composes a native %s run with %s egress and a read-write filesystem on Linux",
    (mode, egress) => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-native-egress-composition-")));
      mkdirSync(join(root, "toolchain", "bin"), { recursive: true });
      vi.stubEnv("PATH", join(root, "toolchain", "bin"));
      try {
        const portable = releaseQualifiedLinuxRuntime(root);
        const request = runInput(root);
        const gatewayFactory = vi.spyOn(gatewayBackend, "createDevLaneRuntimeProcessBackend");
        createProductionOpenCodeBackend({
          ...backendInput(root, portable),
          gatewayReadiness: createOpenCodeGatewayReadinessRegistry("native"),
        }).createRun({ ...request, minted: { ...request.minted, effectiveMode: mode } });
        const confinement = gatewayFactory.mock.calls[0]?.[0].gatewayConfinement;
        expect(confinement).toMatchObject({
          profile: "keiko-native",
          egress,
          filesystem: {
            workspaceRoot: request.context.workspaceRoot,
            workspaceAccess: "read-write",
            toolchainReadRoots: [join(root, "toolchain")],
          },
        });
        expect(confinement?.filesystem?.deniedReadRoots).toContain(realpathSync(root));
        expectNativeFilesystemHardening(confinement?.filesystem, root, request);
      } finally {
        vi.unstubAllEnvs();
        rmSync(root, { force: true, recursive: true });
      }
    },
  );

  // #4847: a project started with `keiko start` may hold Keiko's UI data and memory in its own
  // `.keiko`; the kernel profile denies every existing data folder, not only the state root.
  itWithPosixNativeRoots("denies Keiko's UI data and memory folders to a native run", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-native-data-folders-")));
    mkdirSync(join(root, "toolchain", "bin"), { recursive: true });
    const uiData = join(root, "ui-data");
    const memory = join(root, "memory");
    const firstMemory = join(root, "memory-first");
    const secondMemory = join(root, "memory-second");
    for (const folder of [uiData, firstMemory, secondMemory]) mkdirSync(folder);
    symlinkSync(firstMemory, memory, "junction");
    vi.stubEnv("PATH", join(root, "toolchain", "bin"));
    vi.stubEnv("KEIKO_UI_DATA_DIR", uiData);
    vi.stubEnv("KEIKO_MEMORY_DIR", memory);
    try {
      // The composition saw the first target; the link moved before this run.
      keikoDataFolderNames();
      unlinkSync(memory);
      symlinkSync(secondMemory, memory, "junction");
      const portable = releaseQualifiedLinuxRuntime(root);
      const request = runInput(root);
      const gatewayFactory = vi.spyOn(gatewayBackend, "createDevLaneRuntimeProcessBackend");
      createProductionOpenCodeBackend({
        ...backendInput(root, portable),
        gatewayReadiness: createOpenCodeGatewayReadinessRegistry("native"),
      }).createRun(request);
      const denied =
        gatewayFactory.mock.calls[0]?.[0].gatewayConfinement?.filesystem?.deniedReadRoots;
      expect(denied).toEqual(
        expect.arrayContaining([realpathSync(root), uiData, firstMemory, secondMemory]),
      );
      expect(new Set(denied).size).toBe(denied?.length);
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("keeps a selected configured server that holds a managed name: recall steps aside, a Pod refuses", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-managed-name-")));
    try {
      const own = (name: string): McpServerDefinition => ({
        name,
        description: undefined,
        enabled: true,
        transport: { kind: "remote", url: `https://${name}.example.test/mcp` },
        tools: {},
      });
      const stepAside = vi.fn<(runId: string) => void>();
      const recordBind = vi.fn<(runId: string) => void>();
      const recall = {
        attach: () => undefined,
        useProjectMemory: () => undefined,
        resolve: () => undefined,
        recordBind,
        connections: vi.fn((base: CodingJiraConnections | undefined) => base),
        closeRun: () => Promise.resolve(),
        stepAside,
        close: () => Promise.resolve(),
      } as unknown as CodingMemoryRecall;
      const knowledgePods = {
        attach: () => undefined,
        resolve: () => undefined,
        recordBind: () => undefined,
        connections: (base: CodingJiraConnections | undefined) => base,
        closeRun: () => Promise.resolve(),
        close: () => Promise.resolve(),
      } as unknown as CodingKnowledgePods;
      const input = runInput(root);
      let servers = [own(CODING_MEMORY_SERVER_NAME), own(CODING_KNOWLEDGE_SERVER_NAME)];
      const compose = vi.spyOn(composition, "createOpenCodeRuntimeComposition");
      const bindRecall = (runId: string): boolean => {
        const composed = compose.mock.lastCall?.[0];
        if (composed === undefined) throw new Error("Missing runtime composition");
        return bindNativeMcpRelays({
          servers: composed.mcpServers?.(runId) ?? [],
          mode: "autonomous-delivery",
          runId,
          relay: composed.mcpRelay,
          activityLog: undefined,
        }).has(CODING_MEMORY_SERVER_NAME);
      };
      const backend = createProductionOpenCodeBackend({
        ...backendInput(root, releaseQualifiedLinuxRuntime(root)),
        gatewayReadiness: createOpenCodeGatewayReadinessRegistry("native"),
        codingMemoryRecall: recall,
        codingKnowledgePods: knowledgePods,
        mcpRelay: createMcpCredentialRelay(),
        mcpConnections: unconnectedMcpFixture(),
        mcpServers: () => servers,
      });
      const authority: CodingJiraRunAuthority = {
        runId: input.request.runId,
        currentScopes: () => [],
      };
      const digest = "d".repeat(64);
      const run = backend.createRun({
        ...input,
        request: { ...input.request, memoryRecall: { scopes: [], digest } },
        jiraAuthority: authority,
      });
      expect(stepAside).toHaveBeenCalledWith(input.request.runId);
      expect(recall.connections).not.toHaveBeenCalled();
      const composed = compose.mock.calls.at(-1)?.[0];
      expect(composed?.mcpServers?.(input.request.runId).map(({ name }) => name)).toEqual([
        CODING_MEMORY_SERVER_NAME,
        CODING_KNOWLEDGE_SERVER_NAME,
      ]);
      // The person's own server keeps its ordinary tool rows (#4698 review).
      expect(composed?.memoryRecallRows).toBe("configured");
      expect(bindRecall(input.request.runId)).toBe(true);
      expect(recordBind).not.toHaveBeenCalled();
      await run.dispose?.();
      expect(() =>
        backend.createRun({
          ...input,
          request: {
            ...input.request,
            knowledgePod: { scopes: [{ kind: "capsule", capsuleId: "cap" }], digest },
          },
          jiraAuthority: authority,
        }),
      ).toThrow(CodingRuntimeMcpServerNameReservedError);
      expect(refusedLaunch(new CodingRuntimeMcpServerNameReservedError())).toEqual({
        ok: false,
        failureCode: "mcp-server-name-reserved",
      });
      // The same refusal at start time, before the resolver consumes the one-use confirmation;
      // recall steps aside instead, and a run without a Pod is never asked about names.
      const knowledgePod = { scopes: [{ kind: "capsule" as const, capsuleId: "cap" }], digest };
      expect(() => backend.admitMcpServers?.({ ...input.request, knowledgePod })).toThrow(
        CodingRuntimeMcpServerNameReservedError,
      );
      expect(() =>
        backend.admitMcpServers?.({
          ...input.request,
          memoryRecall: { scopes: [], digest },
        }),
      ).not.toThrow();
      expect(() => backend.admitMcpServers?.(input.request)).not.toThrow();
      // Without a server of the person's own under that name, the rows are Keiko's recall.
      servers = [own(CODING_KNOWLEDGE_SERVER_NAME)];
      const managedRunId = `${input.request.runId}-managed`;
      const managed = backend.createRun({
        ...input,
        request: {
          ...input.request,
          runId: managedRunId,
          memoryRecall: { scopes: [], digest },
          memoryRecallScopes: [{ kind: "global" }],
        },
        jiraAuthority: { ...authority, runId: managedRunId },
      });
      const managedComposition = compose.mock.lastCall?.[0];
      if (managedComposition === undefined) throw new Error("Missing managed runtime composition");
      expect(managedComposition.memoryRecallRows).toBe("managed");
      // A retained session's memory text must still hold in the scopes this run's start chose.
      expect(managedComposition.memoryContinuationScopes).toEqual([{ kind: "global" }]);
      expect(recordBind).not.toHaveBeenCalled();
      expect(bindRecall(managedRunId)).toBe(true);
      expect(recordBind).toHaveBeenCalledExactlyOnceWith(managedRunId);
      expect(stepAside).toHaveBeenCalledExactlyOnceWith(input.request.runId);
      await managed.dispose?.();
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  // #4698 review: the registry is read once at start admission; every later launch step reads that
  // snapshot, so a settings change or other launches can never give one run other definitions.
  it("reads the MCP registry once at admission and launches the run with that snapshot", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-mcp-snapshot-")));
    try {
      const own = (name: string): McpServerDefinition => ({
        name,
        description: undefined,
        enabled: true,
        transport: { kind: "remote", url: `https://${name}.example.test/mcp` },
        tools: {},
      });
      const input = runInput(root);
      let servers = [own("wiki")];
      const registry = vi.fn(() => servers);
      const compose = vi.spyOn(composition, "createOpenCodeRuntimeComposition");
      const backend = createProductionOpenCodeBackend({
        ...backendInput(root, releaseQualifiedLinuxRuntime(root)),
        gatewayReadiness: createOpenCodeGatewayReadinessRegistry("native"),
        mcpServers: registry,
      });
      expect(backend.configuredMcpSelection).toBe("implicit");
      const admitted = backend.admitMcpServers?.(input.request);
      if (admitted === undefined) throw new Error("expected an admitting backend");
      expect(admitted.mcpServerDefinitions?.map(({ name }) => name)).toEqual(["wiki"]);
      expect(Object.isFrozen(admitted.mcpServerDefinitions)).toBe(true);
      // The operator changes the settings between admission and launch.
      servers = [own("other")];
      const run = backend.createRun({ ...input, request: admitted });
      const composed = compose.mock.calls.at(-1)?.[0];
      expect(composed?.mcpServers?.(input.request.runId).map(({ name }) => name)).toEqual(["wiki"]);
      expect(registry).toHaveBeenCalledOnce();
      await run.dispose?.();
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("offers no configured MCP on a native backend with no registry", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-mcp-no-native-registry-")));
    try {
      const backend = createProductionOpenCodeBackend({
        ...backendInput(root, releaseQualifiedLinuxRuntime(root)),
        gatewayReadiness: createOpenCodeGatewayReadinessRegistry("native"),
        mcpServers: undefined,
      });
      const { request } = runInput(root);
      expect(backend.configuredMcpSelection).toBe("unavailable");
      expect(backend.admitMcpServers?.(request)).toBe(request);
      expect(() => backend.admitMcpServers?.({ ...request, mcpServers: ["docs"] })).toThrow(
        /^mcp-runtime-unsupported$/u,
      );
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  // #4698 review: a profile without a native MCP surface never reads the operator's registry,
  // neither at admission nor when a run is created without an admitted snapshot.
  it("reads no MCP registry for a profile that composes no native MCP servers", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-mcp-direct-")));
    try {
      const input = runInput(root);
      const registry = vi.fn((): readonly McpServerDefinition[] => []);
      const backend = createProductionOpenCodeBackend({
        ...backendInput(root, releaseQualifiedLinuxRuntime(root)),
        gatewayReadiness: createOpenCodeGatewayReadinessRegistry("direct"),
        mcpServers: registry,
      });
      expect(backend.configuredMcpSelection).toBe("unavailable");
      expect(backend.admitMcpServers?.(input.request)).toBe(input.request);
      const empty = { ...input.request, mcpServers: [] };
      expect(backend.admitMcpServers?.(empty)).toBe(empty);
      expect(() => backend.admitMcpServers?.({ ...input.request, mcpServers: ["docs"] })).toThrow(
        /^mcp-runtime-unsupported$/u,
      );
      const run = backend.createRun(input);
      expect(registry).not.toHaveBeenCalled();
      await run.dispose?.();
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it.each([
    [undefined, /^mcp-runtime-unsupported$/u],
    [{ mcpServers: { docs: "a".repeat(64) } }, /^mcp-runtime-unsupported$/u],
    ["unrecorded", /^retry-binding-changed$/u],
  ] as const)(
    "refuses an explicit MCP selection on Windows Direct with predecessor %j",
    (predecessor, reason) => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-mcp-windows-direct-")));
      try {
        const input = runInput(root);
        const registry = vi.fn((): readonly McpServerDefinition[] => []);
        const backend = createProductionOpenCodeBackend({
          ...backendInput(root, releaseQualifiedNativeRuntime(root)),
          gatewayReadiness: createOpenCodeGatewayReadinessRegistry("direct"),
          mcpServers: registry,
        });
        expect(backend.configuredMcpSelection).toBe("unavailable");
        const request = {
          ...input.request,
          mcpServers: ["docs"],
          retryPredecessorIdentities: predecessor,
        };
        expect(() => backend.admitMcpServers?.(request)).toThrow(reason);
        expect(() => backend.createRun({ ...input, request })).toThrow(reason);
        expect(registry).not.toHaveBeenCalled();
      } finally {
        rmSync(root, { force: true, recursive: true });
      }
    },
  );

  it.for(["verified", "missing", "policy-refused"] as const)(
    "offers the selected Knowledge Pod through Windows mapped MCP with a %s helper",
    async (helper, { onTestFinished }) => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-windows-knowledge-")));
      onTestFinished(() => {
        rmSync(root, { force: true, recursive: true });
      });
      const original = brokerRuntime(root, "portable-evaluation");
      const portable: ResolvedPortableOpenCodeRuntime =
        helper === "verified"
          ? original
          : {
              ...original,
              nativeHelperPath: undefined,
              nativeHelperSha256: undefined,
              windowsSupervisorUnavailable: helper,
            };
      const fixture = await podFixture(
        [
          { capsuleId: "cap-one", text: specification(1).text },
          { capsuleId: "cap-two", text: specification(2).text },
        ],
        { bindPods: false, redactor: (value) => value },
      );
      onTestFinished(() => {
        fixture.cleanup();
      });
      const pods = createCodingKnowledgePods(undefined);
      pods.attach(fixture.deps);
      onTestFinished(() => pods.close());
      const input = runInput(root);
      const { runId } = input.request;
      const [capsuleId] = fixture.capsuleIds;
      if (capsuleId === undefined) throw new Error("Missing capsule");
      const knowledgePod = pods.resolve(runId, [{ kind: "capsule", capsuleId }]);
      if (knowledgePod === undefined) throw new Error("Missing selection");
      const registry = vi.fn((): readonly McpServerDefinition[] => [
        {
          name: CODING_KNOWLEDGE_SERVER_NAME,
          description: undefined,
          enabled: true,
          transport: { kind: "remote", url: "https://docs.example.test/mcp" },
          tools: { docs: "read" },
        },
      ]);
      const backend = createProductionOpenCodeBackend({
        ...backendInput(root, portable),
        mcpServers: registry,
        codingKnowledgePods: pods,
        mcpRelay: createMcpCredentialRelay(),
        mcpConnections: unconnectedMcpFixture(),
      });
      const compose = vi.spyOn(composition, "createOpenCodeRuntimeComposition");
      onTestFinished(() => {
        compose.mockRestore();
      });
      const request = { ...input.request, knowledgePod };
      const run = backend.createRun({
        ...input,
        request,
        jiraAuthority: { runId, currentScopes: () => [] },
      });
      onTestFinished(async () => {
        await run.dispose?.();
      });
      expect(registry).not.toHaveBeenCalled();
      expect(() =>
        backend.admitMcpServers?.({ ...request, mcpServers: [CODING_KNOWLEDGE_SERVER_NAME] }),
      ).toThrow(CodingRuntimeMcpServerNameReservedError);
      await assertMappedKnowledgeRead(compose.mock.calls.at(-1)?.[0], runId);
    },
  );

  // The native set on Windows keeps the person's per-task choice: no enabled server is used unasked.
  it("keeps the per-task MCP server choice for a native Windows run", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-mcp-windows-native-")));
    const input = runInput(root);
    const registry = vi.fn(() =>
      ["docs", "unselected"].map((name): McpServerDefinition => ({
        name,
        description: undefined,
        enabled: true,
        transport: { kind: "remote", url: `https://${name}.example.test/mcp` },
        tools: { probe: "read" },
      })),
    );
    const compose = vi.spyOn(composition, "createOpenCodeRuntimeComposition");
    const { bindMappedMcpTools: _bindMappedMcpTools, ...gatewayReadiness } =
      createOpenCodeGatewayReadinessRegistry("native");
    const backend = createProductionOpenCodeBackend({
      ...backendInput(root, brokerRuntime(root, "portable-evaluation")),
      gatewayReadiness,
      mcpServers: registry,
      mcpRelay: createMcpCredentialRelay(),
      mcpConnections: unconnectedMcpFixture(),
    });
    try {
      expect(backend).toHaveProperty("configuredMcpSelection", "explicit");
      expect(backend.admitMcpServers?.(input.request)).toBe(input.request);
      expect(registry).not.toHaveBeenCalled();
      const request = backend.admitMcpServers?.({ ...input.request, mcpServers: ["docs"] });
      if (request === undefined) throw new Error("Missing admitted request");
      const run = backend.createRun({ ...input, request });
      try {
        const composed = compose.mock.calls.at(-1)?.[0];
        expect(composed).toMatchObject({ toolProfile: "native" });
        expect(composed?.mappedMcp).not.toBe(true);
        expect(composed?.mcpServers?.(request.runId).map(({ name }) => name)).toEqual(["docs"]);
      } finally {
        await run.dispose?.();
      }
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("binds only the explicitly selected Windows MCP server to the managed mapped run", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-mcp-windows-selected-")));
    const input = runInput(root);
    const registry = vi.fn(() =>
      ["docs", "unselected", "automatic"].map((name): McpServerDefinition => ({
        name,
        description: undefined,
        enabled: true,
        discovery: "automatic",
        transport: { kind: "remote", url: `https://${name}.example.test/mcp` },
        tools: name === "automatic" ? {} : { probe: "read" },
      })),
    );
    const mcpConnections = unconnectedMcpFixture();
    const compose = vi.spyOn(composition, "createOpenCodeRuntimeComposition");
    const backend = createProductionOpenCodeBackend({
      ...backendInput(root, brokerRuntime(root, "portable-evaluation")),
      gatewayReadiness: createOpenCodeGatewayReadinessRegistry("direct"),
      mcpServers: registry,
      mcpRelay: createMcpCredentialRelay(),
      mcpConnections,
    });
    try {
      expect(backend).toHaveProperty("configuredMcpSelection", "explicit");
      expect(backend.admitMcpServers?.(input.request)).toBe(input.request);
      expect(registry).not.toHaveBeenCalled();
      const request = backend.admitMcpServers?.({ ...input.request, mcpServers: ["docs"] });
      if (request === undefined) throw new Error("Missing admitted request");
      const run = backend.createRun({ ...input, request });
      try {
        expect(registry).toHaveBeenCalledOnce();
        const composed = compose.mock.calls.at(-1)?.[0];
        expect(composed).toMatchObject({ toolProfile: "direct", mappedMcp: true });
        expect(composed?.mcpServers?.(request.runId).map(({ name }) => name)).toEqual(["docs"]);
        expect(composed?.mcpRelay).toMatchObject({
          managed: mcpConnections,
          connectMappedCatalog: mcpConnections.connect,
        });
      } finally {
        await run.dispose?.();
      }
    } finally {
      compose.mockRestore();
      rmSync(root, { force: true, recursive: true });
    }
  });

  it.each(["admission", "standalone launch"] as const)(
    "enforces the selected Windows mapped MCP tool count at %s",
    async (entry) => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-mcp-windows-budget-")));
      const input = runInput(root);
      const { maxTools } = GATEWAY_NATIVE_TOOL_ADVERTISEMENT_LIMITS;
      const rows = [
        { name: "docs", count: maxTools / 2 },
        { name: "reference", count: maxTools / 2 },
        { name: "extra", count: 1 },
      ];
      const backend = createProductionOpenCodeBackend({
        ...backendInput(root, brokerRuntime(root, "portable-evaluation")),
        gatewayReadiness: createOpenCodeGatewayReadinessRegistry(),
        mcpServers: () =>
          rows.map(({ name, count }) => ({
            name,
            description: undefined,
            enabled: true,
            transport: { kind: "remote", url: `https://${name}.example.test/mcp` },
            tools: Object.fromEntries(
              Array.from({ length: count }, (_, index) => [
                `probe_${String(index)}`,
                "read" as const,
              ]),
            ),
          })),
        mcpRelay: createMcpCredentialRelay(),
        mcpConnections: unconnectedMcpFixture(),
      });
      const attempt = async (mcpServers: readonly string[]): Promise<void> => {
        const request = { ...input.request, mcpServers };
        if (entry === "admission") {
          expect(backend.admitMcpServers?.(request).mcpServers).toEqual(mcpServers);
          return;
        }
        await backend.createRun({ ...input, request }).dispose?.();
      };
      try {
        await expect(attempt(["docs", "reference"])).resolves.toBeUndefined();
        const withKnowledge = {
          ...input.request,
          mcpServers: ["docs", "reference"],
          knowledgePod: {
            scopes: [{ kind: "capsule" as const, capsuleId: "cap" }],
            digest: "a".repeat(64),
          },
        };
        expect(() =>
          entry === "admission"
            ? backend.admitMcpServers?.(withKnowledge)
            : backend.createRun({ ...input, request: withKnowledge }),
        ).toThrow(CodingRuntimeMcpServerUnavailableError);
        await expect(attempt(["docs", "reference", "extra"])).rejects.toThrow(
          CodingRuntimeMcpServerUnavailableError,
        );
      } finally {
        rmSync(root, { force: true, recursive: true });
      }
    },
  );

  it.each([
    { kind: "automatic-only", discovery: "automatic" as const, tools: {} },
    { kind: "long mapped alias", tools: { ["t".repeat(64)]: "read" as const } },
  ])("refuses a Windows Settings $kind server at admission", ({ discovery, tools }) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-mcp-windows-automatic-")));
    const input = runInput(root);
    const backend = createProductionOpenCodeBackend({
      ...backendInput(root, brokerRuntime(root, "portable-evaluation")),
      gatewayReadiness: createOpenCodeGatewayReadinessRegistry(),
      mcpServers: () => [
        {
          name: "docs",
          description: undefined,
          enabled: true,
          ...(discovery === undefined ? {} : { discovery }),
          transport: { kind: "remote", url: "https://docs.example.test/mcp" },
          tools,
        },
      ],
      mcpRelay: createMcpCredentialRelay(),
      mcpConnections: unconnectedMcpFixture(),
    });
    try {
      expect(() => backend.admitMcpServers?.({ ...input.request, mcpServers: ["docs"] })).toThrow(
        CodingRuntimeMcpServerUnavailableError,
      );
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("composes Jira selection with this run's observed context and live prompt budget", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-jira-model-budget-")));
    try {
      const binding = {
        podId: "d5f5681e-ce98-4c3c-b27e-51d707c9d018",
        authenticationGeneration: 3,
        verificationRevision: 1,
      };
      const connections = vi.fn<CodingJiraPods["connections"]>(() => ({
        generation: (): AbortSignal => new AbortController().signal,
        serve: (): Promise<Response> => Promise.resolve(new Response(null, { status: 403 })),
      }));
      const pods: CodingJiraPods = {
        currentInputContext: () => undefined,
        resolve: () => ({ ok: true, binding }),
        recordBind: () => undefined,
        connections,
        preflightWrite: () => Promise.resolve(undefined),
        attach: () => undefined,
        close: () => Promise.resolve(),
        closeRun: () => Promise.resolve(),
      };
      const input = runInput(root);
      const contextUsage = createCodingRuntimeContextUsageRegistry();
      const compose = vi.spyOn(composition, "createOpenCodeRuntimeComposition");
      const run = createProductionOpenCodeBackend({
        ...backendInput(root, releaseQualifiedLinuxRuntime(root)),
        gatewayReadiness: createOpenCodeGatewayReadinessRegistry("native"),
        codingJiraPods: pods,
        mcpRelay: createMcpCredentialRelay(),
      }).createRun({
        ...input,
        contextUsage,
        request: { ...input.request, jiraPod: binding },
        jiraAuthority: {
          runId: input.request.runId,
          currentScopes: () => ["issue-tracker.read"],
        },
      });
      const fits = connections.mock.calls[0]?.[2]?.catalogFits;
      const geometry = compose.mock.calls[0]?.[0].contextGeometry;
      if (fits === undefined || geometry === undefined)
        throw new TypeError("Missing composed model budget");
      const tools = [
        { name: "jira.issue", description: "Read issue", inputSchema: { type: "object" } },
      ];
      const result = { outcome: "succeeded", items: [] };
      expect(fits(tools, result)).toBeUndefined();
      const sample = {
        sampleId: "observed",
        capacityTokens: geometry.contextWindowTokens,
        reservedOutputTokens: geometry.maxOutputTokens,
        inputTokens: 1000,
        updatedAt: "2026-11-08T05:00:00.000Z",
      };
      contextUsage.recordProviderSample("foreign-run", sample);
      expect(fits(tools, result)).toBeUndefined();
      contextUsage.recordProviderSample(input.request.runId, sample);
      expect(fits(tools, result)).toBe(true);
      await run.dispose?.();
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  // #4522: the native composition is handed the repository relay on the gateway's attested origin,
  // with the environment its `${env.NAME}` placeholders read; a run offered none is handed none.
  it("hands the native composition the repository relay on the gateway's origin, or none", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-repository-relay-compose-")));
    try {
      const relay = createRepositoryCredentialRelay({ activityLog: () => undefined });
      const compose = vi.spyOn(composition, "createOpenCodeRuntimeComposition");
      const processEnv = { REPO_USER: "builder" };
      const offered = createProductionOpenCodeBackend({
        ...backendInput(root, releaseQualifiedLinuxRuntime(root)),
        gatewayReadiness: createOpenCodeGatewayReadinessRegistry("native"),
        repositoryRelay: relay,
        processEnv,
      }).createRun(runInput(root));
      expect(compose.mock.calls.at(-1)?.[0].repositoryRelay).toEqual({
        relay,
        origin: "http://127.0.0.1:1983",
        env: processEnv,
      });
      await offered.dispose?.();
      // Without an environment of its own the run's placeholders read the process's.
      const inherited = createProductionOpenCodeBackend({
        ...backendInput(root, releaseQualifiedLinuxRuntime(root)),
        gatewayReadiness: createOpenCodeGatewayReadinessRegistry("native"),
        repositoryRelay: relay,
      }).createRun(runInput(root));
      expect(compose.mock.calls.at(-1)?.[0].repositoryRelay?.env).toBe(process.env);
      await inherited.dispose?.();
      const unoffered = createProductionOpenCodeBackend({
        ...backendInput(root, releaseQualifiedLinuxRuntime(root)),
        gatewayReadiness: createOpenCodeGatewayReadinessRegistry("native"),
      }).createRun(runInput(root));
      expect(compose.mock.calls.at(-1)?.[0].repositoryRelay).toBeUndefined();
      await unoffered.dispose?.();
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  // #3903: the native composition is handed the repository items admission, bound to the host's
  // secure read and to this run's own workspace identity; the mapped profiles are handed none.
  describe("repository items admission", () => {
    function agentSource(): {
      readonly source: SecureWorkspaceTextReadPort;
      readonly readText: ReturnType<typeof vi.fn<SecureWorkspaceTextReadPort["readText"]>>;
    } {
      const readText = vi.fn<SecureWorkspaceTextReadPort["readText"]>(({ relativePath }) =>
        Promise.resolve(
          relativePath === ".opencode/agents/helper.md"
            ? { ok: true, text: "---\ndescription: d\n---\nPrompt\n" }
            : { ok: false, reason: "not-found" },
        ),
      );
      const list = vi.fn<SecureWorkspaceNativeFileIO["list"]>(({ relativePath }) =>
        Promise.resolve(
          relativePath === ".opencode/agents"
            ? {
                ok: true,
                entries: [{ name: "helper.md", type: "file" }],
                info: { type: "directory", size: 0, mtimeMs: 0 },
              }
            : { ok: false, reason: "not-found" },
        ),
      );
      const unused = (): never => {
        throw new Error("unused");
      };
      return {
        readText,
        source: {
          readText,
          listNames: list,
          nativeFileIO: { list, readBytes: unused, stat: unused },
        },
      };
    }

    function nativeRun(
      root: string,
      extra: Partial<ProductionOpenCodeBackendInput>,
      current: () => boolean = (): boolean => true,
    ): composition.OpenCodeRuntimeCompositionInput["repositoryItems"] {
      const compose = vi.spyOn(composition, "createOpenCodeRuntimeComposition");
      const request = runInput(root);
      createProductionOpenCodeBackend({
        ...backendInput(root, releaseQualifiedLinuxRuntime(root)),
        gatewayReadiness: createOpenCodeGatewayReadinessRegistry("native"),
        ...extra,
      }).createRun({ ...request, workspaceIsCurrent: current });
      return compose.mock.calls.at(-1)?.[0].repositoryItems;
    }

    itWithPosixNativeRoots(
      "reads through the host's secure read and writes the sanitized copy",
      async () => {
        const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-repository-items-backend-")));
        try {
          const { source, readText } = agentSource();
          const port = nativeRun(root, { secureWorkspaceTextRead: source });
          const discovery = join(root, "discovery");
          mkdirSync(discovery);

          await port?.admitForRun({ runId: "run-windows", discoveryRoot: discovery });

          // The agent, then the project's own configuration files (#3903 AC2), each read once.
          expect(readText.mock.calls.map(([request]) => request.relativePath).sort()).toEqual([
            ".opencode/agents/helper.md",
            ".opencode/opencode.json",
            ".opencode/opencode.jsonc",
            "opencode.json",
            "opencode.jsonc",
          ]);
          expect(readFileSync(join(discovery, "agents", "helper.md"), "utf8")).toBe(
            '---\ndescription: "d"\nmode: subagent\n---\nPrompt\n',
          );
        } finally {
          rmSync(root, { force: true, recursive: true });
        }
      },
    );

    itWithPosixNativeRoots(
      "reads nothing once the run's workspace is no longer the active one",
      async () => {
        const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-repository-items-backend-")));
        try {
          const { source, readText } = agentSource();
          const port = nativeRun(root, { secureWorkspaceTextRead: source }, () => false);
          const discovery = join(root, "discovery");
          mkdirSync(discovery);

          await port?.admitForRun({ runId: "run-windows", discoveryRoot: discovery });

          expect(readText).not.toHaveBeenCalled();
          expect(existsSync(join(discovery, "agents"))).toBe(false);
        } finally {
          rmSync(root, { force: true, recursive: true });
        }
      },
    );

    itWithPosixNativeRoots(
      "honours the operator's switch and an unqualified host without reading",
      async () => {
        const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-repository-items-backend-")));
        try {
          const { source, readText } = agentSource();
          const off = nativeRun(root, {
            secureWorkspaceTextRead: source,
            repositoryItemsEnabled: false,
          });
          const missing = nativeRun(root, {});
          const discovery = join(root, "discovery");
          mkdirSync(discovery);

          await off?.admitForRun({ runId: "run-windows", discoveryRoot: discovery });
          await missing?.admitForRun({ runId: "run-windows", discoveryRoot: discovery });

          expect(readText).not.toHaveBeenCalled();
          expect(existsSync(join(discovery, "agents"))).toBe(false);
        } finally {
          rmSync(root, { force: true, recursive: true });
        }
      },
    );

    // Linux's direct profile names project items without admitting them into the run.
    it("hands the mapped profile no admission, only the names of the project's items", async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-repository-items-backend-")));
      try {
        const compose = vi.spyOn(composition, "createOpenCodeRuntimeComposition");
        createProductionOpenCodeBackend({
          ...backendInput(root, releaseQualifiedLinuxRuntime(root)),
          gatewayReadiness: createOpenCodeGatewayReadinessRegistry(
            productionOpenCodeToolProfile("linux"),
          ),
          secureWorkspaceTextRead: agentSource().source,
        }).createRun(runInput(root));
        const composed = compose.mock.calls.at(-1)?.[0];
        expect(composed?.repositoryItems).toBeUndefined();
        expect(Object.keys(composed?.projectItemNames ?? {})).toEqual(["namesForRun"]);
        expect(await composed?.projectItemNames?.namesForRun({ runId: "run-windows" })).toEqual([
          { kind: "agent", name: "helper" },
        ]);
      } finally {
        rmSync(root, { force: true, recursive: true });
      }
    });
  });

  // #3903 AC2: the operator's plugins reach a native run only, and a workspace source is read only
  // while the run's workspace is still the active one.
  describe("operator plugin admission", () => {
    const PLUGIN = 'export default { id: "acme.lint", async setup() {} };\n';
    const registry = (): OperatorPluginRegistry => ({
      state: "loaded",
      plugins: [
        {
          name: "lint",
          source: { kind: "workspace", path: ".opencode/plugins/lint.js" },
          sha256: createHash("sha256").update(PLUGIN, "utf8").digest("hex"),
        },
      ],
    });

    function admission(
      root: string,
      current: boolean,
      readText: SecureWorkspaceTextReadPort["readText"],
    ): composition.OpenCodeRuntimeCompositionInput["operatorPlugins"] {
      const compose = vi.spyOn(composition, "createOpenCodeRuntimeComposition");
      createProductionOpenCodeBackend({
        ...backendInput(root, releaseQualifiedLinuxRuntime(root)),
        gatewayReadiness: createOpenCodeGatewayReadinessRegistry("native"),
        secureWorkspaceTextRead: { readText },
        operatorPluginRegistry: registry,
      }).createRun({ ...runInput(root), workspaceIsCurrent: () => current });
      return compose.mock.calls.at(-1)?.[0].operatorPlugins;
    }

    itWithPosixNativeRoots.each([
      [true, 1, true],
      [false, 0, false],
    ] as const)(
      "with the workspace current %s reads the source %i times",
      async (current, reads, admitted) => {
        const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-operator-plugins-backend-")));
        try {
          const readText = vi.fn<SecureWorkspaceTextReadPort["readText"]>(() =>
            Promise.resolve({ ok: true, text: PLUGIN }),
          );
          const discovery = join(root, "discovery");
          mkdirSync(join(discovery, "plugins"), { recursive: true });
          await admission(root, current, readText)?.admitForRun({
            runId: "run-plugins",
            discoveryRoot: discovery,
            mode: "autonomous-delivery",
          });
          expect(readText).toHaveBeenCalledTimes(reads);
          expect(existsSync(join(discovery, "plugins", "admitted-lint.ts"))).toBe(admitted);
        } finally {
          rmSync(root, { force: true, recursive: true });
        }
      },
    );

    it("hands the mapped profiles none", () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-operator-plugins-backend-")));
      try {
        const compose = vi.spyOn(composition, "createOpenCodeRuntimeComposition");
        createProductionOpenCodeBackend({
          ...backendInput(root, releaseQualifiedLinuxRuntime(root)),
          operatorPluginRegistry: registry,
        }).createRun(runInput(root));
        expect(compose.mock.calls.at(-1)?.[0].operatorPlugins).toBeUndefined();
      } finally {
        rmSync(root, { force: true, recursive: true });
      }
    });
  });

  itWithPosixNativeRoots(
    "binds the mode-derived egress into the policy digest so a different mode cannot replay it",
    () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-native-egress-digest-")));
      try {
        const digests = (["governed-assist", "autonomous-delivery"] as const).map((mode) => {
          const factory = vi.spyOn(gatewayBackend, "createDevLaneRuntimeProcessBackend");
          const request = runInput(root);
          createProductionOpenCodeBackend({
            ...backendInput(root, releaseQualifiedLinuxRuntime(root)),
            gatewayReadiness: createOpenCodeGatewayReadinessRegistry("native"),
          }).createRun({ ...request, minted: { ...request.minted, effectiveMode: mode } });
          return factory.mock.calls.at(-1)?.[0].gatewayConfinement?.policyDigest;
        });
        expect(digests[0]).toBeDefined();
        expect(digests[0]).not.toBe(digests[1]);
      } finally {
        rmSync(root, { force: true, recursive: true });
      }
    },
  );
});

/**
 * #3897 review (P1): the user's other agent state and credential files are denied, and the run's
 * OpenCode configuration directory is protected from writes. #4271: so is the workspace's `.git`,
 * which a workspace without a repository has none of and the shell may not create, because Keiko's
 * own Git would read the configuration it holds.
 */
function expectNativeFilesystemHardening(
  filesystem: RuntimeGatewayFilesystem | undefined,
  root: string,
  request: ProductionRuntimeBackendInput,
): void {
  const runId = request.minted.authorityRef.runId;
  for (const entry of [
    ".ssh",
    ".config/gh",
    ".cargo/credentials",
    ".cargo/credentials.toml",
    ".local/share/opencode",
    ".local/state/gh",
  ])
    expect(filesystem?.deniedReadRoots).toContain(join(homedir(), entry));
  const privateStateRoot = join(realpathSync(root), "coding-runtime", "opencode", runId);
  expect(filesystem?.privateStateRoot).toBe(privateStateRoot);
  expect(filesystem?.protectedWriteRoots).toEqual([
    join(privateStateRoot, "config", "opencode"),
    join(request.context.workspaceRoot, ".git"),
  ]);
}

/**
 * Today's Windows runs keep their place; a run with OpenCode's own tools has the short one. The
 * tree's own grant names the directory the composition writes.
 */
function expectRunPlace(
  root: string,
  prepared: readonly string[],
  grants: nativeBackend.NativeRuntimeProcessBackendOptions["windowsFilesystemGrants"],
  isolation: ProductionRuntimeBackendInput["toolIsolation"],
): void {
  expect(prepared).toHaveLength(1);
  const [state] = prepared;
  if (state === undefined) throw new Error("expected the prepared state directory");
  expect(dirname(state)).toBe(
    join(root, isolation === undefined ? join("coding-runtime", "opencode") : "oc"),
  );
  if (isolation === "standalone") expect(grants).toBeUndefined();
  else expect(grants).toContainEqual({ path: state, access: "modify", principal: "tree" });
  if (isolation !== undefined) expectUndoRecordFits(root, state, isolation);
}

/**
 * Git for Windows creates no directory of 248 characters or more and no file of 260, and the pinned
 * runtime makes its Undo record with `git init` in
 * `snapshot/<project: 40>/<worktree: 40>.init-<process id>-<up to 12 characters>`. The longest
 * directory and the longest file of a new Git directory must fit below the longest place Keiko
 * itself chooses, for the 20 characters a Windows account name can have.
 */
function expectUndoRecordFits(
  root: string,
  state: string,
  isolation: "sandbox" | "standalone",
): void {
  const keiko = `C:\\Users\\${"u".repeat(20)}\\.keiko-standalone\\ui`;
  const below = relative(root, openCodeDataDirectory(state, isolation));
  const record = join(
    below,
    "snapshot",
    "p".repeat(40),
    `${"w".repeat(40)}.init-1234567-${"r".repeat(12)}`,
  );
  expect(`${keiko}\\${join(record, "objects", "info")}`.length).toBeLessThan(248);
  expect(`${keiko}\\${join(record, "hooks", "fsmonitor-watchman.sample")}`.length).toBeLessThan(
    260,
  );
}
// A run id is `run-` and a number of 128 bits.
const LONGEST_RUN_ID = `run-${String(2n ** 128n - 1n)}`;

function releaseQualifiedNativeRuntime(root: string): QualifiedPortableOpenCodeRuntime {
  const installRoot = join(root, "install");
  const payloadRootPath = "runtime/sidecars/opencode-compatible";
  mkdirSync(join(installRoot, payloadRootPath), { recursive: true });
  const helperPath = join(root, "keiko-runtime-supervisor.exe");
  writeFileSync(helperPath, "helper");
  return qualifiedWindowsRuntime(installRoot, helperPath);
}

/** Discovery's independent artifact checks are covered in productionPortableCodingRuntime.test. */
function brokerRuntime(
  root: string,
  lane: "dev-checkout" | "npm-runtime-package" | "portable-evaluation",
): QualifiedPortableOpenCodeRuntime | DevLanePortableOpenCodeRuntime {
  const local = windowsDevLaneRuntime(root);
  if (lane !== "portable-evaluation") return { ...local, lane };
  const pin = local.nativeHelperSha256;
  if (pin === undefined) throw new Error("fixture supervisor pin missing");
  return {
    ...releaseQualifiedNativeRuntime(root),
    platformAssurance: "evaluation-unqualified",
    nativeHelperSha256: pin,
    windowsGatewayHelperSha256: pin,
  };
}

function releaseQualifiedLinuxRuntime(root: string): QualifiedPortableOpenCodeRuntime {
  const runtime = releaseQualifiedNativeRuntime(root);
  return {
    ...runtime,
    target: "linux-x64",
    qualification: {
      platform: "linux",
      arch: "x64",
      backend: "linux-namespace-gateway",
      releaseReceipt: runtime.qualification.releaseReceipt,
    },
    sidecar: {
      ...runtime.sidecar,
      summary: { ...runtime.sidecar.summary, platformTarget: "linux-x64" },
      executablePath: `${runtime.sidecar.payloadRootPath}/opencode`,
    },
  };
}

function windowsDevLaneRuntime(root: string): DevLanePortableOpenCodeRuntime {
  const staged = stageDevLaneFixture(root, "windows-x64");
  const discovery = discoverDevLaneOpenCode({
    env: staged.env,
    platform: "win32",
    arch: "x64",
  });
  if (discovery.outcome !== "activated") throw new Error("expected-windows-dev-lane-runtime");
  return discovery.runtime;
}

/**
 * What `discoverNpmLaneOpenCode` activates on an Apple-silicon Mac: the macOS runtime of the
 * `npm-runtime-package` lane, rooted at `<root>/npm-package/runtime/opencode-compatible`.
 */
function npmLaneMacRuntime(root: string): DevLanePortableOpenCodeRuntime {
  const {
    nativeHelperPath: _helper,
    nativeHelperSha256: _digest,
    ...base
  } = windowsDevLaneRuntime(root);
  const installRoot = join(root, "npm-package", "runtime", "opencode-compatible");
  mkdirSync(join(installRoot, base.sidecar.payloadRootPath), { recursive: true });
  return {
    ...base,
    lane: "npm-runtime-package",
    target: "macos-arm64",
    installRoot,
    qualification: {
      platform: "darwin",
      arch: "arm64",
      backend: "macos-app-sandbox",
      releaseReceipt: `sha256:${"a".repeat(64)}`,
    },
  };
}

function createNativeStateRoot(root: string, kind: "canonical" | "alias" | "missing"): string {
  const stateRoot = join(root, ".keiko");
  if (kind !== "missing") mkdirSync(stateRoot, { mode: 0o700 });
  if (kind !== "alias") return stateRoot;
  const alias = join(root, "state-alias");
  plantDirectoryRedirect(stateRoot, alias);
  return alias;
}

function backendInput(
  root: string,
  portable: ResolvedPortableOpenCodeRuntime,
): ProductionOpenCodeBackendInput {
  return {
    portable,
    runtimeStateRoot: root,
    gatewayUrl: "http://127.0.0.1:1983/api/coding-sidecar/gateway",
    resolveGatewayRunMetadata: () => ({
      maxPromptTokens: 128_000,
      maxOutputTokens: 4_096,
      maxInputMessages: 512,
      maxRequestBytes: 1_048_576,
    }),
    // ADR-0043 D11-D14 (#3390): the SAME single attested loopback origin as `gatewayUrl` above.
    toolFacadeUrl: "http://127.0.0.1:1983/api/coding-sidecar/tool",
    runtimeEvidence: { observe: (): void => undefined },
    gatewayReadiness: createOpenCodeGatewayReadinessRegistry(),
  };
}

/** A run id as the composition mints it, so that its directory is the short one. */
function decimalRunInput(root: string): ProductionRuntimeBackendInput {
  const input = runInput(root);
  return {
    ...input,
    request: { ...input.request, runId: LONGEST_RUN_ID },
    context: { ...input.context, runId: LONGEST_RUN_ID },
    minted: {
      ...input.minted,
      modelGatewayCapability: "synthetic-model-capability".padEnd(32, "m"),
      toolFacadeCapability: "synthetic-tool-capability".padEnd(32, "t"),
      authorityRef: { ...input.minted.authorityRef, runId: LONGEST_RUN_ID },
    },
  };
}

function runInput(root: string): ProductionRuntimeBackendInput {
  return {
    request: launchRequest(root),
    context: trustedContext(root),
    minted: {
      ok: true,
      authorityRef: { runId: "run-windows", envelopeDigest: "a".repeat(64) },
      modelGatewayCapability: "model-capability",
      toolFacadeCapability: "tool-capability",
      effectiveMode: "supervised-coding",
      treeBindingId: "b".repeat(64),
    },
    toolFacade: {
      execute: (): Promise<CodingToolResult> => Promise.resolve({ status: "denied", evidence: [] }),
    },
    codingToolApprovals: createCodingToolApprovalBridge(),
    authorityLifecycle: {
      abortInFlightActions: (): boolean => true,
      markRuntimeRecoveryRequired: (): boolean => true,
      releaseRuntimeAfterReap: (): boolean => true,
      revokeRuntime: (): boolean => true,
    },
    onRuntimeEvent: (): void => undefined,
    workspaceIsCurrent: (): boolean => true,
    resolveWorkspaceRootAccess: (): undefined => undefined,
  };
}

function launchRequest(workspaceRoot: string): ProductionRuntimeBackendInput["request"] {
  return {
    runId: "run-windows",
    requestId: "request-windows",
    taskIntent: "compose the Windows runtime",
    requestedMode: "supervised-coding",
    runtimePreference: "managed-gateway",
    workspaceId: "workspace-windows",
    workspaceRoot,
    serverPrincipal: "operator-windows",
  };
}

function trustedContext(workspaceRoot: string): CodingRuntimeTrustedContext {
  return {
    operatorId: "operator-windows",
    taskId: "task-windows",
    projectId: "project-windows",
    projectDigest: "c".repeat(64),
    workspaceId: privateWorkspaceId("workspace-windows"),
    workspaceRoot,
    branchRef: "codex/windows-runtime",
    branchHeadDigest: "d".repeat(64),
    branch: {
      baseRef: "dev",
      headRef: "codex/windows-runtime",
      allowDetachedHead: false,
      allowedPrefixes: ["codex/"],
    },
    deploymentCeiling: "supervised-coding",
    runtimeSource: "keiko-sidecar",
    actionClasses: ["workspace-read"],
    connectorScopes: [],
    modelProfile: {
      profileId: "profile-windows",
      source: "keiko-model-gateway",
      supportsStreaming: true,
      supportsToolCalling: true,
    },
    commandPolicy: {
      mode: "governed",
      allow: [],
      deny: [],
      maxCommandTimeoutMs: 60_000,
      requirePerCommandApproval: false,
    },
    networkPolicy: { mode: "deny-all", allowLoopback: false, connectorScopes: [] },
    gates: ["human-approval"],
    budget: {
      maxRuntimeMs: 60_000,
      maxToolCalls: 10,
      maxPatchBytes: 65_536,
    },
    expiresAt: "2026-09-03T00:00:00.000Z",
  };
}

function retryActivityFixture(
  root: string,
  activityLog?: ProductionOpenCodeBackendInput["activityLog"],
): {
  readonly activity: NonNullable<composition.OpenCodeRuntimeCompositionInput["safeActivity"]>;
  readonly projection: NonNullable<
    ReturnType<typeof createProductionOpenCodeBackend>["safeActivityProjection"]
  >;
  readonly events: import("@oscharko-dev/keiko-contracts").CodingWorkbenchRuntimeEvent[];
  readonly dispose: () => void | Promise<void>;
} {
  const compose = vi.spyOn(composition, "createOpenCodeRuntimeComposition");
  const backend = createProductionOpenCodeBackend({
    ...backendInput(root, windowsDevLaneRuntime(root)),
    ...(activityLog === undefined ? {} : { activityLog }),
  });
  const events: import("@oscharko-dev/keiko-contracts").CodingWorkbenchRuntimeEvent[] = [];
  const input = runInput(root);
  const run = backend.createRun({
    ...input,
    request: { ...input.request, runId: "run-1" },
    minted: { ...input.minted, authorityRef: { ...input.minted.authorityRef, runId: "run-1" } },
    onRuntimeEvent: (event): void => {
      events.push(event);
    },
  });
  const activity = compose.mock.calls[0]?.[0].safeActivity;
  const projection = backend.safeActivityProjection;
  if (activity === undefined || projection === undefined) throw new Error("Missing activity port");
  projection.open({
    runId: "run-1",
    workspaceId: "workspace-windows",
    authorityExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    workspaceIsCurrent: () => true,
  });
  return { activity, projection, events, dispose: (): void | Promise<void> => run.dispose?.() };
}

function retryMessage(): Extract<
  import("./codingSafeActivityProjection.js").CodingSafeActivitySignal,
  { kind: "message" }
> {
  return {
    kind: "message",
    messageId: "msg_retry_first",
    parentMessageId: "msg_retry_user",
    role: "assistant",
    occurredAt: new Date().toISOString(),
    nativeRetry: { attempt: 2, scheduledAt: "2026-10-07T12:00:02.000Z" },
  };
}

it.each([
  "before-history",
  "after-history",
  "after-stop",
  "before-flush",
  "during-drain",
  "after-interrupt",
] as const)("shows a late edit receipt on its original call %s", async (order) => {
  const root = mkdtempSync(join(tmpdir(), "keiko-review-projection-"));
  const f = retryActivityFixture(root);
  try {
    const { activity, projection } = f;
    activity.arm();
    const occurredAt = new Date().toISOString();
    const actionId = "session:call_edit";
    const presentation = {
      failureOrigin: "tool-error",
      refusalReason: "EDIT_ROLLBACK_INCOMPLETE",
    } as const;
    activity.ingest({ kind: "message", messageId: "msg_user", role: "user", occurredAt });
    activity.ingest({
      kind: "message",
      messageId: "msg_bot",
      parentMessageId: "msg_user",
      role: "assistant",
      occurredAt,
    });
    const history = (): void => {
      activity.ingest({
        kind: "tool",
        tool: "keiko_changeset_edit",
        callId: "call_edit",
        messageId: "msg_bot",
        state: "running",
        occurredAt,
      });
    };
    if (order !== "before-history") history();
    if (order === "during-drain" || order === "after-interrupt") activity.clear();
    const expectedTime = order === "after-interrupt" ? interruptEdit(projection) : occurredAt;
    activity.settleTool({
      actionId,
      state: "cancelled",
      delegateStarted: true,
      occurredAt,
      presentation: { bridgeDurationMs: 28 },
    });
    if (order === "before-flush") clearQueuedEdits(f, occurredAt);
    await Promise.resolve();
    if (order === "after-stop") activity.clear();
    activity.amendInterruptedEdit?.({ actionId, presentation });
    if (order === "before-history") history();
    if (["before-flush", "during-drain"].includes(order)) projection.interrupt("run-1", "stop");
    await Promise.resolve();
    expectLateEditRow(projection, expectedTime);
  } finally {
    await f.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

// A refusal answered at once can reach the history first as a completed call.
it.each(["failed", "denied", "cancelled"] as const)(
  "keeps Keiko's %s verdict over a history that first reads the call as done",
  async (state) => {
    const root = mkdtempSync(join(tmpdir(), "keiko-native-verdict-first-"));
    try {
      const log = createBufferedServerLogSink();
      const f = retryActivityFixture(root, log);
      f.activity.arm();
      const occurredAt = "2026-10-07T12:00:01.000Z";
      f.activity.ingest({ kind: "message", messageId: "msg_you", role: "user", occurredAt });
      f.activity.ingest({
        kind: "message",
        messageId: "msg_bot",
        parentMessageId: "msg_you",
        role: "assistant",
        occurredAt,
      });
      // Keiko's own reason travels too: the row and its log line must not fall back to a default.
      const presentation = { failureOrigin: "invalid-arguments" as const };
      f.activity.settleTool({ actionId: "session:call_edit", state, occurredAt, presentation });
      await Promise.resolve();
      f.activity.ingest({
        kind: "tool",
        tool: "keiko_changeset_edit",
        callId: "call_edit",
        messageId: "msg_bot",
        state: "succeeded",
        occurredAt,
        presentation: { input: { text: "its own input", truncated: false } },
      });
      await Promise.resolve();

      const feed = f.projection.currentContent()?.feed;
      if (feed?.availability !== "available") throw new Error("Missing tool history");
      expect(feed.turns.flatMap((turn) => turn.tools)).toMatchObject([
        {
          state,
          presentation: { ...presentation, input: { text: "its own input", truncated: false } },
        },
      ]);
      // Keiko's own refusal is not the runtime's `permission.rejected` (ADR-0137).
      expect(log.events.map(({ op }) => op)).not.toContain("coding-runtime.native-tool.denied");
      const failed = log.events.filter(({ op }) => op === "coding-runtime.tool.failed");
      expect(failed.map(({ extra }) => extra?.failureOrigin)).toEqual([presentation.failureOrigin]);
      await f.dispose();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

// The run was stopped before the history reported the refused call.
it.each(["failed", "denied"] as const)(
  "keeps a %s call in an interrupted run's history",
  async (state) => {
    const root = mkdtempSync(join(tmpdir(), "keiko-native-verdict-stopped-"));
    try {
      const log = createBufferedServerLogSink();
      const f = retryActivityFixture(root, log);
      f.activity.arm();
      const occurredAt = "2026-10-07T12:00:01.000Z";
      f.activity.ingest({ kind: "message", messageId: "msg_you", role: "user", occurredAt });
      f.activity.ingest({
        kind: "message",
        messageId: "msg_bot",
        parentMessageId: "msg_you",
        role: "assistant",
        occurredAt,
      });
      const presentation = { failureOrigin: "invalid-arguments" as const };
      f.activity.settleTool({ actionId: "session:call_edit", state, occurredAt, presentation });
      f.projection.interrupt("run-1", "stop");
      f.activity.ingest({
        kind: "tool",
        tool: "keiko_changeset_edit",
        callId: "call_edit",
        messageId: "msg_bot",
        state: "succeeded",
        occurredAt,
      });
      await Promise.resolve();

      const feed = f.projection.currentContent()?.feed;
      if (feed?.availability !== "available") throw new Error("Missing tool history");
      expect(feed.turns.flatMap((turn) => turn.tools).map((tool) => tool.state)).toEqual([state]);
      expect(log.events.map(({ op }) => op)).not.toContain("coding-runtime.native-tool.denied");
      const failures = log.events.filter(({ op }) => op === "coding-runtime.tool.failed");
      expect(failures).toMatchObject([
        {
          correlationId: UNKNOWN_CORRELATION_ID,
          extra: { failureOrigin: presentation.failureOrigin },
        },
      ]);
      await f.dispose();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it("writes no native denial for a child call Keiko refused", async () => {
  const root = mkdtempSync(join(tmpdir(), "keiko-native-child-denied-"));
  try {
    const ops: string[] = [];
    const f = retryActivityFixture(root, { write: (event) => void ops.push(event.op) });
    f.activity.arm("ses_child_projection", "code-mode");
    childParent(f);
    const [one] = await capturedChildActions(1);
    if (one === undefined) throw new Error("Missing actual producer identity");
    await answeredChild(f, one, "denied");

    const feed = f.projection.currentContent()?.feed;
    const tools = feed?.availability === "available" ? feed.turns[0]?.tools : undefined;
    expect(tools?.at(-1)).toMatchObject({ state: "denied" });
    expect(ops).not.toContain("coding-runtime.native-tool.denied");
    await f.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("production native retry projection", () => {
  it("rejects accessor facts without invoking them at the real backend projection", async () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-native-retry-record-"));
    try {
      const f = retryActivityFixture(root);
      f.activity.arm();
      const message = retryMessage();
      f.activity.ingest({
        kind: "message",
        messageId: "msg_retry_user",
        role: "user",
        occurredAt: message.occurredAt,
      });
      const getter = vi.fn((): number => 2);
      const nativeRetry = Object.defineProperty(
        { attempt: 2, scheduledAt: "2026-10-07T12:00:02.000Z" },
        "attempt",
        { enumerable: true, get: getter },
      );
      expect(f.activity.ingest({ ...message, nativeRetry })).toBe(false);
      expect(f.events).toEqual([]);
      expect(getter).not.toHaveBeenCalled();
      await f.dispose();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("clears the private observation state when the existing controller is cleared and rearmed", async () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-native-retry-rearm-"));
    try {
      const f = retryActivityFixture(root);
      const message = retryMessage();
      f.activity.arm();
      f.activity.ingest({
        kind: "message",
        messageId: "msg_retry_user",
        role: "user",
        occurredAt: message.occurredAt,
      });
      f.activity.ingest(message);
      f.activity.clear();
      f.activity.arm();
      f.activity.ingest(message);
      expect(f.events).toHaveLength(2);
      expect(new Set(f.events.map((event) => event.eventId)).size).toBe(2);
      await f.dispose();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("publishes only armed accepted retry facts, deduplicates them, and reports native clear", async () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-native-retry-"));
    try {
      const f = retryActivityFixture(root);
      const message = retryMessage();
      f.activity.ingest(message);
      expect(f.events).toEqual([]);
      f.activity.arm();
      f.activity.ingest(message);
      expect(f.events).toEqual([]);
      f.activity.ingest({
        kind: "message",
        messageId: "msg_retry_user",
        role: "user",
        occurredAt: message.occurredAt,
      });
      f.activity.ingest(message);
      f.activity.ingest(message);
      expect(f.events).toMatchObject([
        { kind: "native-retry-changed", nativeRetry: message.nativeRetry },
      ]);
      const { nativeRetry: _nativeRetry, ...clear } = message;
      f.activity.ingest(clear);
      expect(f.events).toMatchObject([{ nativeRetry: message.nativeRetry }, { nativeRetry: null }]);
      expect(f.events.every((event) => validateCodingWorkbenchRuntimeEvent(event).ok)).toBe(true);
      expect(f.projection.currentContent()?.feed).not.toHaveProperty("nativeRetry");
      f.activity.clear();
      f.activity.ingest(message);
      expect(f.events).toHaveLength(2);
      await f.dispose();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("publishes the replaced agent models once, as a valid runtime event (U-53)", async () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-native-agent-models-"));
    try {
      const f = retryActivityFixture(root);
      const replaced = [{ agent: "reviewer", wanted: "lab/gone", used: "gemma-large" }];
      f.activity.observeAgentModels?.({ replaced, unusedCount: 2 });
      expect(f.events).toEqual([]);
      f.activity.arm();
      f.activity.observeAgentModels?.({ replaced, unusedCount: 2 });
      expect(f.events).toMatchObject([
        {
          kind: "native-agent-models-refused",
          refusedAgentModelCount: 2,
          replacedAgentModels: replaced,
        },
      ]);
      expect(f.events.every((event) => validateCodingWorkbenchRuntimeEvent(event).ok)).toBe(true);
      await f.dispose();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("publishes the project agents a run does not offer once, only when armed", async () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-native-project-agents-"));
    try {
      const f = retryActivityFixture(root);
      const refused = [{ name: "guarded", reason: "restriction" }] as const;
      f.activity.observeProjectAgents?.(refused);
      expect(f.events).toEqual([]);
      f.activity.arm();
      f.activity.observeProjectAgents?.(refused);
      expect(f.events).toMatchObject([
        { kind: "native-project-agents-refused", refusedProjectAgents: refused },
      ]);
      expect(f.events.every((event) => validateCodingWorkbenchRuntimeEvent(event).ok)).toBe(true);
      await f.dispose();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("publishes the starting MCP server count of an armed run as a valid body-free runtime event", async () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-native-mcp-starting-"));
    try {
      const f = retryActivityFixture(root);
      f.activity.observeStartingMcpServers?.(1);
      expect(f.events).toEqual([]);
      f.activity.arm();
      f.activity.observeStartingMcpServers?.(2);
      f.activity.observeStartingMcpServers?.(0);
      expect(f.events).toMatchObject([
        { kind: "native-mcp-starting-changed", startingMcpServerCount: 2 },
        { kind: "native-mcp-starting-changed", startingMcpServerCount: 0 },
      ]);
      expect(new Set(f.events.map((event) => event.eventId)).size).toBe(2);
      expect(f.events.every((event) => validateCodingWorkbenchRuntimeEvent(event).ok)).toBe(true);
      await f.dispose();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("publishes the active subagent count as a valid body-free runtime event (U-52)", async () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-native-subagents-"));
    try {
      const f = retryActivityFixture(root);
      f.activity.arm();
      f.activity.observeSubagents?.(2);
      f.activity.observeSubagents?.(0);
      expect(f.events).toMatchObject([
        { kind: "native-subagents-changed", activeSubagentCount: 2 },
        { kind: "native-subagents-changed", activeSubagentCount: 0 },
      ]);
      expect(new Set(f.events.map((event) => event.eventId)).size).toBe(2);
      expect(f.events.every((event) => validateCodingWorkbenchRuntimeEvent(event).ok)).toBe(true);
      await f.dispose();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

interface ChildFixturePlugin {
  readonly setup: (context: {
    readonly tool: {
      readonly hook: (
        name: string,
        callback: (event: Readonly<Record<string, string>>) => void,
      ) => Promise<unknown>;
      readonly transform: (
        register: (editor: {
          readonly add: (tool: {
            readonly name: string;
            readonly execute: (args: object, context: object) => Promise<unknown>;
          }) => void;
        }) => void,
      ) => Promise<unknown>;
    };
  }) => Promise<unknown>;
}

function capturedChildPlugin(actions: string[]): ChildFixturePlugin {
  const source = createGeneratedOpenCodeV2Plugins().keiko_governed_tools;
  if (source === undefined) throw new Error("Missing generated owner");
  return new Script(
    `${source.replace("export default", "const plugin =")}\nplugin;`,
  ).runInNewContext({
    process: {
      env: {
        KEIKO_CODING_MODE: "autonomous-delivery",
        KEIKO_TOOL_FACADE_URL: "http://127.0.0.1/fixture",
        KEIKO_TOOL_FACADE_CAPABILITY: "fixture",
      },
    },
    crypto: webcrypto,
    AbortController,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    setTimeout,
    clearTimeout,
    fetch: (_url: unknown, input: { readonly body: string }): Promise<Response> => {
      const request: unknown = JSON.parse(input.body);
      if (
        typeof request !== "object" ||
        request === null ||
        !("actionId" in request) ||
        typeof request.actionId !== "string"
      )
        throw new Error("Invalid producer request");
      actions.push(request.actionId);
      return Promise.resolve(new Response(JSON.stringify({ status: "completed", evidence: [] })));
    },
  }) as ChildFixturePlugin;
}

async function capturedChildActions(count: number): Promise<readonly string[]> {
  const actions: string[] = [];
  let before: ((event: Readonly<Record<string, string>>) => void) | undefined;
  let execute: ((args: object, context: object) => Promise<unknown>) | undefined;
  await capturedChildPlugin(actions).setup({
    tool: {
      hook: (name, callback): Promise<unknown> => {
        if (name === "execute.before") before = callback;
        return Promise.resolve();
      },
      transform: (register): Promise<unknown> => {
        register({
          add: (tool): void => {
            if (tool.name === "keiko_git_status") execute = tool.execute;
          },
        });
        return Promise.resolve();
      },
    },
  });
  const context = {
    sessionID: "ses_child_projection",
    id: "call_original_parent",
    messageID: "msg_child_assistant",
    agent: "build",
  };
  if (before === undefined || execute === undefined) throw new Error("Missing native registration");
  before({ ...context, tool: "execute" });
  const tool = execute;
  await Promise.all(
    Array.from({ length: count }, async (): Promise<unknown> => tool({}, { ...context })),
  );
  return actions;
}

function childParent(f: ReturnType<typeof retryActivityFixture>): void {
  const occurredAt = new Date().toISOString();
  f.activity.ingest({ kind: "message", messageId: "msg_child_user", role: "user", occurredAt });
  f.activity.ingest({
    kind: "message",
    messageId: "msg_child_assistant",
    parentMessageId: "msg_child_user",
    role: "assistant",
    occurredAt,
  });
  f.activity.ingest({
    kind: "tool",
    callId: "call_original_parent",
    messageId: "msg_child_assistant",
    tool: "execute",
    state: "running",
    occurredAt,
  });
}

async function answeredChild(
  f: ReturnType<typeof retryActivityFixture>,
  actionId: string,
  outcome: "completed" | "failed" | "denied" = "completed",
): Promise<void> {
  const subject = createCodingToolFacade({
    authority: {
      admit: (): ReturnType<CodingToolAuthorityPort["admit"]> => ({
        ok: true,
        mutationGuard: { check: () => true },
      }),
    },
    delegate: {
      execute: (): Promise<unknown> =>
        Promise.resolve({
          outcome,
          git: {
            kind: "status",
            head: "born",
            headSha: "a".repeat(40),
            stagedTreeDigest: "b".repeat(64),
            branch: "codex/fixture",
            changes: [],
            truncated: false,
          },
        }),
    },
  });
  const request = {
    action: "git",
    operation: "status",
    actionId,
    idempotencyKey: actionId,
  } as const;
  const alias = openCodeCatalogAliasFor(request);
  if (alias === undefined) throw new Error("Missing canonical alias");
  const result = await subject.execute({
    body: JSON.stringify(request),
    onDelegateStarted: (): void => {
      f.activity.beginTool?.({ actionId, tool: alias, occurredAt: new Date().toISOString() });
    },
  });
  f.activity.settleTool({
    actionId,
    delegateStarted: true,
    state: childState(outcome, result.status),
    occurredAt: new Date().toISOString(),
  });
  await Promise.resolve();
}

function childState(outcome: string, status: string): "succeeded" | "failed" | "denied" {
  if (outcome === "denied") return "denied";
  return status === "completed" ? "succeeded" : "failed";
}

it.each([true, false])(
  "joins captured admitted child outcomes with original parent arriving first=%s",
  async (first) => {
    const root = mkdtempSync(join(tmpdir(), "keiko-native-child-join-"));
    try {
      const f = retryActivityFixture(root);
      f.activity.arm("ses_child_projection", "code-mode");
      if (first) childParent(f);
      const ids = await capturedChildActions(2);
      const [one, two] = ids;
      if (one === undefined || two === undefined)
        throw new Error("Missing actual producer identities");
      await answeredChild(f, one);
      await answeredChild(f, two, "failed");
      if (!first) {
        childParent(f);
        await Promise.resolve();
      }
      const content = f.projection.currentContent();
      const feed = content?.feed;
      const tools = feed?.availability === "available" ? feed.turns[0]?.tools : undefined;
      expect(tools).toEqual([
        expect.objectContaining({ callId: "call_original_parent", tool: "execute" }),
        expect.objectContaining({
          callId: one.slice(one.indexOf(":") + 1),
          tool: "keiko_git_status",
          state: "succeeded",
        }),
        expect.objectContaining({
          callId: two.slice(two.indexOf(":") + 1),
          tool: "keiko_git_status",
          state: "failed",
        }),
      ]);
      await f.dispose();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

async function withChildActivity(
  test: (fixture: ReturnType<typeof retryActivityFixture>, actionId: string) => Promise<void>,
  activityLog?: ProductionOpenCodeBackendInput["activityLog"],
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "keiko-native-child-controls-"));
  const fixture = retryActivityFixture(root, activityLog);
  try {
    fixture.activity.arm("ses_child_projection", "code-mode");
    const actionId = (await capturedChildActions(1))[0];
    if (actionId === undefined) throw new Error("Missing producer identity");
    await test(fixture, actionId);
  } finally {
    await fixture.dispose();
    rmSync(root, { recursive: true, force: true });
  }
}

function projectedChildren(f: ReturnType<typeof retryActivityFixture>): readonly {
  readonly callId: string;
  readonly state: string;
}[] {
  const feed = f.projection.currentContent()?.feed;
  return feed?.availability === "available"
    ? (feed.turns[0]?.tools.filter(({ callId }) => callId.startsWith("cm_")) ?? [])
    : [];
}

function beginChild(f: ReturnType<typeof retryActivityFixture>, actionId: string): void {
  f.activity.beginTool?.({
    actionId,
    tool: "keiko_git_status",
    occurredAt: new Date().toISOString(),
  });
}

function settleChild(
  f: ReturnType<typeof retryActivityFixture>,
  actionId: string,
  state: "succeeded" | "failed" | "denied" | "cancelled",
  delegateStarted?: true,
): void {
  f.activity.settleTool({
    actionId,
    state,
    occurredAt: new Date().toISOString(),
    ...(delegateStarted === undefined ? {} : { delegateStarted }),
  });
}

it.each([true, false])(
  "does not let a refused duplicate overwrite the admitted original, parent-first=%s",
  async (first) => {
    await withChildActivity(async (f, actionId) => {
      if (first) childParent(f);
      beginChild(f, actionId);
      settleChild(f, actionId, "denied");
      if (!first) childParent(f);
      await Promise.resolve();
      expect(projectedChildren(f)).toEqual([expect.objectContaining({ state: "running" })]);
      settleChild(f, actionId, "succeeded", true);
      // A refusal can arrive before the admitted terminal's scheduled projection.
      settleChild(f, actionId, "denied");
      await Promise.resolve();
      expect(projectedChildren(f)).toEqual([expect.objectContaining({ state: "succeeded" })]);
      // Nor may a replay arriving after the original settled replace its actual result.
      settleChild(f, actionId, "denied");
      await Promise.resolve();
      expect(projectedChildren(f)).toEqual([expect.objectContaining({ state: "succeeded" })]);
    });
  },
);

it("projects genuine admitted cancellation without treating native completed progress as success", async () => {
  await withChildActivity(async (f, actionId) => {
    childParent(f);
    beginChild(f, actionId);
    settleChild(f, actionId, "cancelled", true);
    await Promise.resolve();
    expect(projectedChildren(f)).toEqual([expect.objectContaining({ state: "cancelled" })]);
  });
});

it("names Keiko as the sender of a child call that a stopped run refuses", async () => {
  const log = createBufferedServerLogSink();
  await withChildActivity(async (f, actionId) => {
    childParent(f);
    f.projection.interrupt("run-1", "stop");
    beginChild(f, actionId);
    await Promise.resolve();
    expect(projectedChildren(f)).toEqual([]);
    const dropped = log.events.filter(({ extra }) => extra?.event === "dropped");
    expect(dropped.map(({ extra }) => extra)).toEqual([
      expect.objectContaining({
        rejection: "tool-transition-refused",
        refusedToState: "running",
        refusedSignalSource: "keiko",
      }),
    ]);
  }, log);
});

it("refuses foreign-session, ordinal, parent and uncovered-alias associations", async () => {
  await withChildActivity(async (f, actionId) => {
    childParent(f);
    const invalid = [
      actionId.replace("ses_child_projection:", "ses_foreign:"),
      actionId.replace(/_1$/u, "_0"),
      actionId.replace(/_1$/u, "_2049"),
      actionId.replace(/cm_./u, "cm_x"),
    ];
    for (const id of invalid) {
      beginChild(f, id);
      settleChild(f, id, "succeeded", true);
    }
    f.activity.beginTool?.({ actionId, tool: "foreign", occurredAt: new Date().toISOString() });
    settleChild(f, actionId, "succeeded", true);
    await Promise.resolve();
    expect(projectedChildren(f)).toEqual([]);
    expect(f.projection.currentContent()?.feed.droppedEventCount).toBeGreaterThan(0);
  });
});

it("waits for the exact original parent and never joins by progress order", async () => {
  await withChildActivity(async (f, actionId) => {
    childParent(f);
    beginChild(f, actionId.replace(/cm_[a-f0-9]{64}/u, `cm_${"f".repeat(64)}`));
    settleChild(f, actionId.replace(/cm_[a-f0-9]{64}/u, `cm_${"f".repeat(64)}`), "succeeded", true);
    await Promise.resolve();
    expect(projectedChildren(f)).toEqual([]);
    await answeredChild(f, actionId);
    expect(projectedChildren(f)).toEqual([expect.objectContaining({ state: "succeeded" })]);
  });
});

it.each(["clear", "rebind"] as const)("drops queued old-child facts after %s", async (kind) => {
  await withChildActivity(async (f, actionId) => {
    beginChild(f, actionId);
    settleChild(f, actionId, "succeeded", true);
    if (kind === "clear") {
      f.activity.clear();
      f.activity.arm("ses_child_projection", "code-mode");
    } else {
      f.activity.arm("ses_rebound", "code-mode");
    }
    childParent(f);
    await Promise.resolve();
    expect(projectedChildren(f)).toEqual([]);
  });
});

it("retains the captured backend profile through actual run composition", async () => {
  const root = mkdtempSync(join(tmpdir(), "keiko-profile-child-chain-"));
  const compose = vi.spyOn(composition, "createOpenCodeRuntimeComposition");
  const base = backendInput(root, windowsDevLaneRuntime(root));
  let profile: "code-mode" | "direct" = "code-mode";
  const readProfile = vi.fn(() => profile);
  const gatewayReadiness = {
    ...base.gatewayReadiness,
    get toolProfile(): "code-mode" | "direct" {
      return readProfile();
    },
  };
  const backend = createProductionOpenCodeBackend({ ...base, gatewayReadiness });
  profile = "direct";
  const run = backend.createRun(runInput(root));
  try {
    expect(compose.mock.calls[0]?.[0].toolProfile).toBe("code-mode");
    expect(readProfile).toHaveBeenCalledTimes(1);
    expect(Object.isFrozen(backend)).toBe(true);
  } finally {
    await run.dispose?.();
    rmSync(root, { recursive: true, force: true });
  }
});

// #3897 S14: the admitted model's declared image input travels from the run metadata the server
// resolves for the model profile, through the context geometry, into the actual run composition,
// where the launch profile turns it into the native provider binding.
it.each([
  { declared: true, expected: true },
  { declared: false, expected: undefined },
  { declared: undefined, expected: undefined },
])(
  "carries declared image input $declared into the composed context geometry",
  async ({ declared, expected }) => {
    const root = mkdtempSync(join(tmpdir(), "keiko-image-geometry-"));
    const compose = vi.spyOn(composition, "createOpenCodeRuntimeComposition");
    const base = backendInput(root, windowsDevLaneRuntime(root));
    const backend = createProductionOpenCodeBackend({
      ...base,
      resolveGatewayRunMetadata: (modelId) => ({
        ...(base.resolveGatewayRunMetadata?.(modelId) ?? {
          maxPromptTokens: 128_000,
          maxOutputTokens: 4_096,
          maxInputMessages: 512,
          maxRequestBytes: 1_048_576,
        }),
        ...(declared === undefined ? {} : { supportsImageInput: declared }),
      }),
    });
    const run = backend.createRun(runInput(root));
    try {
      const geometry = compose.mock.calls[0]?.[0].contextGeometry;
      expect(geometry?.imageInput).toBe(expected);
    } finally {
      await run.dispose?.();
      compose.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it("bounds delayed child correlations and reports eviction without inventing a native child", async () => {
  await withChildActivity(async (f) => {
    const ids = await capturedChildActions(700);
    for (const actionId of ids) {
      beginChild(f, actionId);
      settleChild(f, actionId, "succeeded", true);
    }
    childParent(f);
    await Promise.resolve();
    const first = ids[0]?.split(":")[1];
    expect(projectedChildren(f).some(({ callId }) => callId === first)).toBe(false);
    expect(projectedChildren(f).length).toBeGreaterThan(0);
    expect(f.projection.currentContent()?.feed.droppedEventCount).toBeGreaterThan(0);
  });
});

it("refuses an original parent restated under another actual assistant message", async () => {
  await withChildActivity(async (f, actionId) => {
    childParent(f);
    f.activity.ingest({
      kind: "message",
      messageId: "msg_child_other",
      parentMessageId: "msg_child_user",
      role: "assistant",
      occurredAt: new Date().toISOString(),
    });
    f.activity.ingest({
      kind: "tool",
      callId: "call_original_parent",
      messageId: "msg_child_other",
      tool: "execute",
      state: "running",
      occurredAt: new Date().toISOString(),
    });
    beginChild(f, actionId);
    settleChild(f, actionId, "succeeded", true);
    await Promise.resolve();
    expect(projectedChildren(f)).toEqual([]);
    expect(f.projection.currentContent()?.feed.droppedEventCount).toBeGreaterThan(0);
  });
});

// Directories of the fixture's own: whether the machine's /usr/bin holds an `rg` must not decide
// what a launch without a verified ripgrep leaves on PATH.
const HOST_PATH = `/keiko-fixture/usr/bin${delimiter}/keiko-fixture/bin`;

// #3897: OpenCode's glob/grep/file finder run ripgrep and would otherwise download it. The launch
// resolves the one pinned executable, puts ONLY a verified directory on the child PATH, opens
// exactly that directory in the kernel read allowlist, and records the closed outcome.
describe("ripgrep on the OpenCode launch", () => {
  const BINARY = "fixture ripgrep for the launch";
  const CONTENT_ENV = {
    PATH: HOST_PATH,
    LANG: "C.UTF-8",
    SECRET_TOKEN: "t0k3n-value",
  };

  function manifestFor(key: "darwin-arm64" | "linux-x64" | "win32-x64"): RipgrepRuntimeManifest {
    return {
      version: "0.0.0-test",
      sourceCommit: "a".repeat(40),
      licenseExpression: "MIT",
      licenseFileName: "LICENSE-MIT",
      targets: {
        [key]: {
          archiveKind: "tar.gz",
          archiveUrl: "https://example.test/ripgrep.tar.gz",
          archiveSha256: "b".repeat(64),
          archiveSizeBytes: 10,
          binaryMember: "ripgrep/rg",
          binarySha256: createHash("sha256").update(BINARY).digest("hex"),
          binarySizeBytes: BINARY.length,
          licenseMember: "ripgrep/LICENSE-MIT",
          licenseSha256: "c".repeat(64),
        },
      },
    };
  }

  function stage(path: string, content = BINARY): string {
    mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
    chmodSync(dirname(path), 0o755);
    writeFileSync(path, content);
    chmodSync(path, 0o755);
    return dirname(path);
  }

  interface Launch {
    readonly processEnv: NodeJS.ProcessEnv | undefined;
    readonly ripgrepVerified: boolean | undefined;
    readonly allowlist: readonly string[];
    readonly toolchainReadRoots: readonly string[] | undefined;
    readonly externalReadRoots: readonly string[] | undefined;
    readonly composedExternalReadRoots: readonly string[] | undefined;
    readonly linkedFiles: readonly string[] | undefined;
    readonly certificateReadFiles: readonly string[] | undefined;
    readonly events: readonly ServerLogEvent[];
  }

  function launch(
    root: string,
    portable: ResolvedPortableOpenCodeRuntime,
    options: {
      readonly native: boolean;
      readonly processEnv?: NodeJS.ProcessEnv | undefined;
      readonly key: "darwin-arm64" | "linux-x64" | "win32-x64";
      readonly externalReadRoots?: string | undefined;
    },
  ): Launch {
    const events: ServerLogEvent[] = [];
    const compose = vi.spyOn(composition, "createOpenCodeRuntimeComposition");
    const gatewayFactory = vi.spyOn(gatewayBackend, "createDevLaneRuntimeProcessBackend");
    const nativeFactory = vi.spyOn(nativeBackend, "createNativeRuntimeProcessBackend");
    const run = createProductionOpenCodeBackend({
      ...backendInput(root, portable),
      gatewayReadiness: createOpenCodeGatewayReadinessRegistry(
        options.native ? "native" : "direct",
      ),
      ripgrepManifest: manifestFor(options.key),
      activityLog: { write: (event) => events.push(event) },
      ...(options.processEnv === undefined ? {} : { processEnv: options.processEnv }),
      ...acceptedRoots(options.externalReadRoots),
    }).createRun(runInput(root));
    // A test may launch twice; the spies accumulate, and the latest call is this launch's.
    const confinement = (gatewayFactory.mock.calls.at(-1) ?? nativeFactory.mock.calls.at(-1))?.[0]
      .gatewayConfinement;
    const composed = compose.mock.calls.at(-1)?.[0];
    return {
      processEnv: composed?.processEnv,
      ripgrepVerified: composed?.ripgrepVerified,
      allowlist: run.launch.inheritedEnvAllowlist,
      ...launchedRoots(confinement?.filesystem, composed?.externalReadRoots),
      events,
    };
  }

  function launchedRoots(
    filesystem: RuntimeGatewayFilesystem | undefined,
    composedExternalReadRoots: readonly string[] | undefined,
  ): Pick<
    Launch,
    | "toolchainReadRoots"
    | "externalReadRoots"
    | "composedExternalReadRoots"
    | "linkedFiles"
    | "certificateReadFiles"
  > {
    return {
      toolchainReadRoots: filesystem?.toolchainReadRoots,
      externalReadRoots: filesystem?.externalReadRoots,
      composedExternalReadRoots,
      linkedFiles: filesystem?.linkedFiles,
      certificateReadFiles: filesystem?.certificateReadFiles,
    };
  }

  function tmpRoot(): string {
    return realpathSync(mkdtempSync(join(tmpdir(), "keiko-ripgrep-launch-")));
  }

  function acceptedRoots(value: string | undefined): { readonly externalReadRoots?: string } {
    return value === undefined ? {} : { externalReadRoots: value };
  }

  itWithPosixNativeRoots(
    "puts only the verified directory in front of the native child PATH and opens exactly it",
    () => {
      const root = tmpRoot();
      vi.stubEnv("PATH", HOST_PATH);
      try {
        const directory = stage(join(root, "install", "runtime", "native", "rg"));
        const result = launch(root, releaseQualifiedLinuxRuntime(root), {
          native: true,
          processEnv: CONTENT_ENV,
          key: "linux-x64",
        });

        expect(result.processEnv?.PATH).toBe(`${directory}${delimiter}${HOST_PATH}`);
        expect(result.allowlist).toContain("PATH");
        expect(result.allowlist).not.toContain("PSExecutionPolicyPreference");
        // What the manager really hands the child: the allowlisted names of this very environment.
        const child = buildSandboxEnv(result.processEnv ?? {}, result.allowlist);
        expect(child.PATH?.split(delimiter)[0]).toBe(directory);
        expect(child.SECRET_TOKEN).toBeUndefined();
        expect(result.processEnv?.SECRET_TOKEN).toBe("t0k3n-value");
        expect(result.toolchainReadRoots).toEqual([directory]);
        // The launch also records where the workspace's Git metadata lives (#3897 review).
        expect(result.events.map((event) => event.op)).toEqual([
          "coding-runtime.ripgrep.resolved",
          "coding-runtime.native-external-roots.resolved",
          "coding-runtime.git-metadata.resolved",
        ]);
        expect(result.events[0]).toMatchObject({
          op: "coding-runtime.ripgrep.resolved",
          level: "info",
          correlationId: "run-windows",
          extra: {
            targetKey: "linux-x64",
            outcome: "verified",
            layout: "portable",
            toolProfile: "native",
            digestSource: "pinned",
            version: "0.0.0-test",
          },
        });
        expect(JSON.stringify(result.events)).not.toContain(root);
      } finally {
        vi.unstubAllEnvs();
        rmSync(root, { force: true, recursive: true });
      }
    },
  );

  // Stress ledger F5 (2026-10-28): an unverified pinned ripgrep used to leave PATH untouched, so a
  // host `rg` ran unverified in its place. The run still starts with search degraded, but every
  // PATH entry that provides an `rg` is gone and the composition places the refusing placeholder.
  itWithPosixNativeRoots(
    "starts the run without any rg-providing PATH entry when the executable does not verify",
    () => {
      const root = tmpRoot();
      const hostRipgrep = stage(join(root, "host-bin", "rg"), "an unverified host ripgrep");
      const toolchain = join(root, "toolchain-bin");
      mkdirSync(toolchain, { recursive: true });
      const processEnv = { ...CONTENT_ENV, PATH: [hostRipgrep, toolchain].join(delimiter) };
      vi.stubEnv("PATH", processEnv.PATH);
      try {
        stage(join(root, "install", "runtime", "native", "rg"), "not the pinned bytes");
        const result = launch(root, releaseQualifiedLinuxRuntime(root), {
          native: true,
          processEnv,
          key: "linux-x64",
        });

        expect(result.processEnv).toEqual({ ...CONTENT_ENV, PATH: toolchain });
        expect(result.ripgrepVerified).toBe(false);
        // The read allowlist follows the same PATH: the host ripgrep's directory is not readable.
        expect(
          (result.toolchainReadRoots ?? []).some((readRoot) => readRoot.endsWith("host-bin")),
        ).toBe(false);
        expect(result.events[0]).toMatchObject({
          level: "warn",
          extra: { outcome: "unverified", layout: "portable", reason: "digest-mismatch" },
        });
        expect(JSON.stringify(result.events)).not.toContain(root);
      } finally {
        vi.unstubAllEnvs();
        rmSync(root, { force: true, recursive: true });
      }
    },
  );

  it("gives a mapped profile the verified directory alone and no inherited entry", () => {
    const root = tmpRoot();
    try {
      const directory = stage(join(root, "install", "runtime", "native", "rg"));
      const result = launch(root, releaseQualifiedLinuxRuntime(root), {
        native: false,
        processEnv: CONTENT_ENV,
        key: "linux-x64",
      });

      expect(result.allowlist).toEqual(["PATH"]);
      expect(result.processEnv?.PATH).toBe(directory);
      expect(buildSandboxEnv(result.processEnv ?? {}, result.allowlist)).toEqual({
        PATH: directory,
      });
      expect(result.events[0]).toMatchObject({ extra: { toolProfile: "mapped" } });
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("keeps the mapped profile's empty inheritance when the executable does not verify", () => {
    const root = tmpRoot();
    try {
      const result = launch(root, releaseQualifiedLinuxRuntime(root), {
        native: false,
        processEnv: CONTENT_ENV,
        key: "linux-x64",
      });
      expect(result.allowlist).toEqual([]);
      expect(result.processEnv).toBe(CONTENT_ENV);
      expect(result.events[0]).toMatchObject({
        extra: { outcome: "unverified", reason: "missing", toolProfile: "mapped" },
      });
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  itWithPosixNativeRoots("ignores an environment override in a packaged runtime", () => {
    const root = tmpRoot();
    try {
      const named = stage(join(root, "elsewhere", "rg"));
      const result = launch(root, releaseQualifiedLinuxRuntime(root), {
        native: true,
        processEnv: { ...CONTENT_ENV, [RIPGREP_OVERRIDE_ENV]: join(named, "rg") },
        key: "linux-x64",
      });
      expect(result.processEnv?.PATH).toBe(HOST_PATH);
      expect(result.events[0]).toMatchObject({
        extra: { outcome: "unverified", layout: "portable", reason: "missing" },
      });
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it.each(["pinned", "missing"] as const)(
    "offers no Windows shell or host toolchain with the supervisor %s",
    (helper) => {
      const root = tmpRoot();
      try {
        const runtime = windowsDevLaneRuntime(root);
        const portable =
          helper === "pinned"
            ? runtime
            : {
                ...runtime,
                nativeHelperPath: undefined,
                nativeHelperSha256: undefined,
                windowsSupervisorUnavailable: "missing" as const,
              };
        const base = backendInput(root, portable);
        const backend = createProductionOpenCodeBackend({
          ...base,
          gatewayReadiness: { ...base.gatewayReadiness, bindWindowsShell: vi.fn() },
          processEnv: CONTENT_ENV,
        });
        expect(backend.windowsMappedShell).toBe(false);
        expect(backend.createRun(runInput(root)).launch.inheritedEnvAllowlist).toEqual([]);
        const pinned = stage(
          join(
            devLaneCheckoutRoot(runtime) ?? root,
            ".ripgrep",
            "0.0.0-test",
            "win32-x64",
            "rg.exe",
          ),
        );
        const result = launch(root, portable, {
          native: false,
          key: "win32-x64",
          processEnv: { ...CONTENT_ENV, JAVA_HOME: root, ComSpec: "cmd.exe" },
        });
        expect(buildSandboxEnv(result.processEnv ?? {}, result.allowlist)).toEqual({
          PATH: pinned,
        });
      } finally {
        rmSync(root, { force: true, recursive: true });
      }
    },
  );

  it.each(["pinned", "missing"] as const)(
    "projects the Windows shell toolchain with a %s supervisor and no ambient overrides",
    (helper) => {
      vi.spyOn(agents, "windowsWorkbenchShellEnabled").mockReturnValue(true);
      const root = tmpRoot();
      try {
        const runtime = windowsDevLaneRuntime(root);
        const portable =
          helper === "pinned"
            ? runtime
            : {
                ...runtime,
                nativeHelperPath: undefined,
                nativeHelperSha256: undefined,
                windowsSupervisorUnavailable: "missing" as const,
              };
        const pinned = stage(
          join(
            devLaneCheckoutRoot(runtime) ?? root,
            ".ripgrep",
            "0.0.0-test",
            "win32-x64",
            "rg.exe",
          ),
        );
        const tools = join(root, "host-tools");
        const system = resolveWindowsSystemDirectory();
        const result = launch(root, portable, {
          native: false,
          key: "win32-x64",
          processEnv: {
            ...CONTENT_ENV,
            Path: tools,
            PATH: tools,
            SystemRoot: system,
            COMSPEC: "untrusted",
            SHELL: "untrusted",
            PATHEXT: ".JS",
            JAVA_HOME: join(root, "jdk"),
            MAVEN_OPTS: "private-option",
            NODE_OPTIONS: "private-option",
            NPM_CONFIG_REGISTRY: "private-registry",
            HTTPS_PROXY: "private-proxy",
            HOME: root,
            USERPROFILE: root,
          },
        });
        const child = buildSandboxEnv(result.processEnv ?? {}, result.allowlist);
        expect(child).toEqual({
          PATH: [pinned, tools].join(delimiter),
          SystemRoot: system,
          WINDIR: system,
          ComSpec: resolveWindowsSystemBinary("cmd.exe"),
          PATHEXT: ".COM;.EXE;.BAT;.CMD",
          JAVA_HOME: join(root, "jdk"),
          LANG: CONTENT_ENV.LANG,
        });
        expect(result.events[0]).toMatchObject({
          extra: { toolProfile: "mapped", outcome: "verified" },
        });
        expect(JSON.stringify(result.events)).not.toContain(root);
      } finally {
        rmSync(root, { force: true, recursive: true });
      }
    },
  );

  it.each(["pinned", "missing"] as const)(
    "gives a native Windows run the system names its shell needs with a %s supervisor",
    (helper) => {
      const root = tmpRoot();
      try {
        const runtime = windowsDevLaneRuntime(root);
        const portable =
          helper === "pinned"
            ? runtime
            : {
                ...runtime,
                nativeHelperPath: undefined,
                nativeHelperSha256: undefined,
                windowsSupervisorUnavailable: "missing" as const,
              };
        const tools = join(root, "host-tools");
        const system = resolveWindowsSystemDirectory();
        const result = launch(root, portable, {
          native: true,
          key: "win32-x64",
          processEnv: {
            ...CONTENT_ENV,
            Path: tools,
            PATH: tools,
            SystemRoot: system,
            COMSPEC: "untrusted",
            PATHEXT: ".JS",
            JAVA_HOME: join(root, "jdk"),
          },
        });
        const child = buildSandboxEnv(result.processEnv ?? {}, result.allowlist);
        expect(child).toMatchObject({
          SystemRoot: system,
          WINDIR: system,
          ComSpec: resolveWindowsSystemBinary("cmd.exe"),
          PATHEXT: ".COM;.EXE;.BAT;.CMD",
          JAVA_HOME: join(root, "jdk"),
        });
        expect(child.PSExecutionPolicyPreference).toBe("RemoteSigned");
        expect(child.PATH?.split(delimiter)).toContain(tools);
        expect(Object.values(child)).not.toContain("untrusted");
      } finally {
        rmSync(root, { force: true, recursive: true });
      }
    },
  );

  it.each([undefined, "Restricted", "Bypass"] as const)(
    "sets RemoteSigned only in the native Windows child, ignoring an inherited %s",
    (ambient) => {
      const root = tmpRoot();
      try {
        const processEnv = {
          ...CONTENT_ENV,
          ...(ambient === undefined
            ? {}
            : { PSExecutionPolicyPreference: ambient, psexecutionpolicypreference: ambient }),
        };
        const before = { ...processEnv };
        const host = process.env.PSExecutionPolicyPreference;
        const runtime = windowsDevLaneRuntime(root);
        const result = launch(root, runtime, { native: true, processEnv, key: "win32-x64" });
        const child = buildSandboxEnv(result.processEnv ?? {}, result.allowlist);
        expect(child.PSExecutionPolicyPreference).toBe("RemoteSigned");
        expect(
          Object.keys(child).filter((key) => /^PSExecutionPolicyPreference$/iu.test(key)),
        ).toEqual(["PSExecutionPolicyPreference"]);
        expect(processEnv).toEqual(before);
        expect(process.env.PSExecutionPolicyPreference).toBe(host);
        expect(JSON.stringify(result.events)).not.toContain("PSExecutionPolicyPreference");
      } finally {
        rmSync(root, { force: true, recursive: true });
      }
    },
  );

  it("keeps the Windows shell toolchain without an unverified ripgrep provider", () => {
    vi.spyOn(agents, "windowsWorkbenchShellEnabled").mockReturnValue(true);
    const root = tmpRoot();
    try {
      const provider = stage(join(root, "host", WINDOWS_HOST ? "rg.exe" : "rg"));
      const tools = join(root, "tools");
      const result = launch(root, windowsDevLaneRuntime(root), {
        native: false,
        key: "win32-x64",
        processEnv: {
          Path: [provider, tools].join(delimiter),
          SystemRoot: resolveWindowsSystemDirectory(),
        },
      });
      expect(result.ripgrepVerified).toBe(false);
      expect(buildSandboxEnv(result.processEnv ?? {}, result.allowlist).PATH).toBe(tools);
      expect(result.events[0]).toMatchObject({
        extra: { toolProfile: "mapped", outcome: "unverified" },
      });
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("requires the server's shell binding port for Windows mapped shell capabilities and inheritance", () => {
    vi.spyOn(agents, "windowsWorkbenchShellEnabled").mockReturnValue(true);
    const root = tmpRoot();
    try {
      const base = backendInput(root, windowsDevLaneRuntime(root));
      const { bindWindowsShell: _shell, ...gatewayReadiness } = base.gatewayReadiness;
      const unbound = createProductionOpenCodeBackend({
        ...base,
        gatewayReadiness,
        processEnv: CONTENT_ENV,
      });
      expect(unbound.windowsMappedShell).toBe(false);
      expect(unbound.createRun(runInput(root)).launch.inheritedEnvAllowlist).toEqual([]);
      expect(createProductionOpenCodeBackend(base).windowsMappedShell).toBe(true);
      expect(
        createProductionOpenCodeBackend(backendInput(root, npmLaneMacRuntime(root)))
          .windowsMappedShell,
      ).toBe(false);
      for (const profile of ["native", "code-mode"] as const) {
        expect(
          createProductionOpenCodeBackend({
            ...base,
            gatewayReadiness: createOpenCodeGatewayReadinessRegistry(profile),
          }).windowsMappedShell,
        ).toBe(false);
      }
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("verifies the mapped runtime’s search provider and keeps native Windows search independent", () => {
    const root = tmpRoot();
    try {
      const portable = windowsDevLaneRuntime(root);
      const checkout = devLaneCheckoutRoot(portable);
      expect(checkout).toBeDefined();
      const provisioned = stage(
        join(checkout ?? root, ".ripgrep", "0.0.0-test", "win32-x64", "rg.exe"),
      );
      const result = launch(root, portable, {
        native: false,
        processEnv: CONTENT_ENV,
        key: "win32-x64",
      });
      expect(result.processEnv?.PATH?.split(delimiter)[0]).toBe(provisioned);
      expect(result.events[0]).toMatchObject({
        extra: { outcome: "verified", layout: "provisioned" },
      });

      const named = stage(join(root, "chosen", "rg.exe"));
      const overridden = launch(root, portable, {
        native: false,
        processEnv: { ...CONTENT_ENV, [RIPGREP_OVERRIDE_ENV]: join(named, "rg.exe") },
        key: "win32-x64",
      });
      expect(overridden.processEnv?.PATH?.split(delimiter)[0]).toBe(named);
      const native = launch(root, portable, {
        native: true,
        processEnv: { ...CONTENT_ENV, [RIPGREP_OVERRIDE_ENV]: join(named, "rg.exe") },
        key: "win32-x64",
      });
      expect(native.events[0]).toMatchObject({ extra: { outcome: "skipped" } });
      expect(native.processEnv?.PATH?.split(delimiter)).not.toContain(named);
      expect(native.processEnv?.PATH?.split(delimiter)).not.toContain(provisioned);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  // #3900 AC5: one resolution per run binds the kernel allowlist and the composition's policy
  // alike, and is recorded once; without the operator's setting neither names a root.
  itWithPosixNativeRoots(
    "binds the operator's accepted external roots to the kernel and the composition once",
    () => {
      const root = tmpRoot();
      const outside = realpathSync(mkdtempSync(join(tmpdir(), "keiko-external-reference-")));
      vi.stubEnv("PATH", HOST_PATH);
      try {
        stage(join(root, "npm-package", "runtime", "native", "rg"));
        const reference = join(outside, "reference", "docs");
        mkdirSync(reference, { recursive: true });
        const accepted = launch(root, npmLaneMacRuntime(root), {
          native: true,
          processEnv: CONTENT_ENV,
          key: "darwin-arm64",
          externalReadRoots: reference,
        });
        expect(accepted.externalReadRoots).toEqual([reference]);
        expect(accepted.composedExternalReadRoots).toEqual([reference]);
        expect(
          accepted.events.filter(
            (event) => event.op === "coding-runtime.native-external-roots.resolved",
          ),
        ).toMatchObject([{ extra: { state: "admitted", rootCount: 1 } }]);
        const none = launch(root, npmLaneMacRuntime(root), {
          native: true,
          processEnv: CONTENT_ENV,
          key: "darwin-arm64",
        });
        expect(none.externalReadRoots).toBeUndefined();
        expect(none.composedExternalReadRoots).toEqual([]);
      } finally {
        vi.unstubAllEnvs();
        rmSync(root, { force: true, recursive: true });
        rmSync(outside, { force: true, recursive: true });
      }
    },
  );

  // PR #4064 review (#3900 AC2/AC5): the launch scans the workspace and every accepted reference,
  // and the kernel profile it builds names each hard-linked file there.
  itWithPosixNativeRoots(
    "names the workspace's and the accepted references' hard links in the kernel profile",
    () => {
      const root = tmpRoot();
      const outside = realpathSync(mkdtempSync(join(tmpdir(), "keiko-linked-launch-")));
      vi.stubEnv("PATH", HOST_PATH);
      try {
        stage(join(root, "npm-package", "runtime", "native", "rg"));
        const reference = join(outside, "reference");
        mkdirSync(reference);
        writeFileSync(join(outside, "secret.txt"), "OUTSIDE\n");
        linkSync(join(outside, "secret.txt"), join(root, "linked.txt"));
        linkSync(join(outside, "secret.txt"), join(reference, "aliased.txt"));
        const result = launch(root, npmLaneMacRuntime(root), {
          native: true,
          processEnv: CONTENT_ENV,
          key: "darwin-arm64",
          externalReadRoots: reference,
        });
        expect(result.linkedFiles).toEqual(
          [join(reference, "aliased.txt"), join(root, "linked.txt")].sort(),
        );
        expect(
          result.events.filter((event) => event.op === "coding-runtime.linked-files.resolved"),
        ).toMatchObject([
          { level: "info", extra: { outcome: "complete", rootCount: 2, linkedFileCount: 2 } },
        ]);
        expect(JSON.stringify(result.events)).not.toContain("aliased.txt");
      } finally {
        vi.unstubAllEnvs();
        rmSync(root, { force: true, recursive: true });
        rmSync(outside, { force: true, recursive: true });
      }
    },
  );

  // #4271 lab: the run inherits SSL_CERT_FILE, so its TLS clients read that file; the kernel
  // profile names it exactly, because its `*.pem` name is otherwise denied wherever it sits.
  itWithPosixNativeRoots("names the operator's certificate bundle in the kernel profile", () => {
    const root = tmpRoot();
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "keiko-certificate-launch-")));
    vi.stubEnv("PATH", HOST_PATH);
    try {
      stage(join(root, "npm-package", "runtime", "native", "rg"));
      const bundle = join(outside, "corporate-ca.pem");
      writeFileSync(bundle, "synthetic\n");
      const result = launch(root, npmLaneMacRuntime(root), {
        native: true,
        processEnv: { ...CONTENT_ENV, SSL_CERT_FILE: bundle },
        key: "darwin-arm64",
      });
      expect(result.certificateReadFiles).toEqual([bundle]);
      expect(result.allowlist).toContain("SSL_CERT_FILE");
      expect(
        result.events.filter((event) => event.op === "coding-runtime.native-certificates.admitted"),
      ).toMatchObject([
        { level: "info", extra: { namedCount: 1, admittedCount: 1, fileCount: 1 } },
      ]);
      expect(JSON.stringify(result.events)).not.toContain("corporate-ca");
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { force: true, recursive: true });
      rmSync(outside, { force: true, recursive: true });
    }
  });

  // The clean npm installation (#4064): no override, no ripgrep on the launcher's PATH. The runtime
  // package installed next to Keiko carries the executable, and the launch finds it normally.
  itWithPosixNativeRoots(
    "verifies the ripgrep an npm runtime package ships and opens exactly its directory",
    () => {
      const root = tmpRoot();
      vi.stubEnv("PATH", HOST_PATH);
      try {
        const directory = stage(join(root, "npm-package", "runtime", "native", "rg"));
        const result = launch(root, npmLaneMacRuntime(root), {
          native: true,
          processEnv: CONTENT_ENV,
          key: "darwin-arm64",
        });

        expect(result.processEnv?.PATH).toBe(`${directory}${delimiter}${HOST_PATH}`);
        expect(
          buildSandboxEnv(result.processEnv ?? {}, result.allowlist).PATH?.split(delimiter)[0],
        ).toBe(directory);
        // The developer directory Git runs from follows the host's selection (#4521).
        expect(result.toolchainReadRoots).toEqual([directory, ...hostDeveloperRoots()]);
        // The launch also records where the workspace's Git metadata lives (#3897 review) and the
        // hard links its scan found (PR #4064 review, none here).
        expect(result.events.map((event) => event.op)).toEqual([
          "coding-runtime.ripgrep.resolved",
          "coding-runtime.native-external-roots.resolved",
          "coding-runtime.git-metadata.resolved",
          "coding-runtime.linked-files.resolved",
          "coding-runtime.native-certificates.admitted",
        ]);
        expect(result.linkedFiles).toBeUndefined();
        expect(result.certificateReadFiles).toBeUndefined();
        expect(result.events[0]).toMatchObject({
          op: "coding-runtime.ripgrep.resolved",
          level: "info",
          extra: {
            targetKey: "darwin-arm64",
            outcome: "verified",
            layout: "npm-package",
            digestSource: "pinned",
          },
        });
        expect(JSON.stringify(result.events)).not.toContain(root);
      } finally {
        vi.unstubAllEnvs();
        rmSync(root, { force: true, recursive: true });
      }
    },
  );

  itWithPosixNativeRoots(
    "starts the run with search degraded when the npm runtime package has no verified ripgrep",
    () => {
      const root = tmpRoot();
      vi.stubEnv("PATH", HOST_PATH);
      try {
        const absent = launch(root, npmLaneMacRuntime(root), {
          native: true,
          processEnv: CONTENT_ENV,
          key: "darwin-arm64",
        });
        expect(absent.processEnv).toEqual(CONTENT_ENV);
        expect(absent.ripgrepVerified).toBe(false);
        expect(absent.toolchainReadRoots).toEqual(hostDeveloperRoots());
        expect(absent.events[0]).toMatchObject({
          level: "warn",
          extra: { outcome: "unverified", layout: "npm-package", reason: "missing" },
        });

        stage(join(root, "npm-package", "runtime", "native", "rg"), "not the pinned bytes");
        const tampered = launch(root, npmLaneMacRuntime(root), {
          native: true,
          processEnv: CONTENT_ENV,
          key: "darwin-arm64",
        });
        expect(tampered.processEnv).toEqual(CONTENT_ENV);
        expect(tampered.ripgrepVerified).toBe(false);
        expect(tampered.events[0]).toMatchObject({
          level: "warn",
          extra: { outcome: "unverified", layout: "npm-package", reason: "digest-mismatch" },
        });
        expect(JSON.stringify([absent.events, tampered.events])).not.toContain(root);
      } finally {
        vi.unstubAllEnvs();
        rmSync(root, { force: true, recursive: true });
      }
    },
  );
});

describe("live question signal (#4491 audit)", () => {
  it("counts a model request for an asked question, never for a reopened event stream", () => {
    const observe = vi.fn();
    const events: unknown[] = [];
    const signal = liveQuestionSignal("run-1", "digest", { observe }, (event) => {
      events.push(event);
    });
    signal("question-1");
    signal("question-1");
    signal(`${composition.OPENCODE_STREAM_REOPENED_IDENTITY_PREFIX}2`);
    expect(observe).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(2);
  });
});

// #4492: the inheritable read grant never reaches the profile or Keiko's state. A folder whose
// name merely starts with two dots lies inside its parent; only a real parent step leaves it.
describe("grantableWindowsCheckout", () => {
  const input = {
    processEnv: { USERPROFILE: String.raw`C:\Users\dev` },
    runtimeStateRoot: String.raw`C:\Users\dev\keiko-state`,
  };

  it("keeps the Local Undo tree and its ancestors out of inherited checkout grants", () => {
    expect(grantableWindowsCheckout("D:\\repos\\app", input)).toBe(true);
    const account =
      process.platform === "win32" ? userInfo().homedir : input.processEnv.USERPROFILE;
    for (const folder of ["AppData", "AppData\\Local", "AppData\\Local\\Koc\\private"]) {
      const path = win32.join(account, folder);
      expect(grantableWindowsCheckout(path, input)).toBe(false);
    }
  });

  it("grants an ordinary checkout inside the profile", () => {
    expect(grantableWindowsCheckout(String.raw`C:\Users\dev\src\app`, input)).toBe(true);
    expect(grantableWindowsCheckout(String.raw`C:\Users\dev\..app`, input)).toBe(true);
  });

  it("refuses a drive root, the profile, a folder above it and Keiko's state", () => {
    for (const root of [
      "C:\\",
      String.raw`C:\Users\dev`,
      String.raw`c:\users`,
      String.raw`C:\Users\dev\keiko-state`,
      String.raw`C:\Users\dev\keiko-state\runs`,
    ]) {
      expect(grantableWindowsCheckout(root, input), root).toBe(false);
    }
  });

  it("refuses a checkout holding state in a folder named like ..keiko, or lying in it", () => {
    const dotted = { ...input, runtimeStateRoot: String.raw`C:\Users\dev\src\..keiko` };
    expect(grantableWindowsCheckout(String.raw`C:\Users\dev\src`, dotted)).toBe(false);
    expect(grantableWindowsCheckout(String.raw`C:\Users\dev\src\..keiko\ws`, dotted)).toBe(false);
  });
});

function interruptEdit(projection: ReturnType<typeof retryActivityFixture>["projection"]): string {
  projection.interrupt("run-1", "stop");
  const feed = projection.currentContent()?.feed;
  if (feed?.availability !== "available") throw new Error("Missing tool history");
  const row = feed.turns.flatMap((turn) => turn.tools).find((tool) => tool.callId === "call_edit");
  if (row?.state !== "cancelled") throw new Error("Missing interrupted edit");
  return row.occurredAt;
}

function expectLateEditRow(
  projection: ReturnType<typeof retryActivityFixture>["projection"],
  occurredAt: string,
): void {
  const feed = projection.currentContent()?.feed;
  if (feed?.availability !== "available") throw new Error("Missing tool history");
  const rows = feed.turns.flatMap((turn) => turn.tools);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    callId: "call_edit",
    state: "cancelled",
    occurredAt,
    presentation: {
      refusalReason: "EDIT_ROLLBACK_INCOMPLETE",
      failureOrigin: "tool-error",
      bridgeDurationMs: 28,
    },
  });
  expect(feed.droppedEventCount).toBe(0);
}

function clearQueuedEdits(
  { activity, projection }: ReturnType<typeof retryActivityFixture>,
  occurredAt: string,
): void {
  for (const id of ["other", "unseen"]) {
    activity.settleTool({
      actionId: "session:" + id,
      state: "cancelled",
      delegateStarted: true,
      occurredAt,
    });
  }
  const snapshots = vi.spyOn(projection, "currentContent");
  activity.clear();
  expect(snapshots).toHaveBeenCalledOnce();
  snapshots.mockRestore();
}
