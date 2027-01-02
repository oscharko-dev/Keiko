import { projectRuntimeWorkspace } from "./runtimeAuthorityProjection.js";
import { beginTurnAtWork, dropTurnAtWork } from "./nativeWriteGate.js";
import { privateWorkspaceId } from "./runtimeIdentifiers.js";
import { DatabaseSync } from "node:sqlite";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import { deferred } from "../_support.js";
import * as agents from "./opencodeAgents.js";
import * as nativeMcpRelay from "./opencodeNativeMcpRelay.js";
import { createOpenCodeGatewayReadinessRegistry } from "../coding-sidecar-gateway.js";
import { CodingRuntimeLaunchRejectedError } from "./launchFailure.js";
import { encodeLaunchPacket } from "./nativeRuntimeProcessProtocol.js";

import { type ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  accessSync,
  existsSync,
  closeSync,
  fstatSync,
  openSync,
  chmodSync,
  constants,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { PassThrough } from "node:stream";
import { once } from "node:events";
import { createServer } from "node:http";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi, type Mock } from "vitest";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, rmSync: vi.fn(actual.rmSync) };
});

import { planLongLivedRuntimeSandbox } from "@oscharko-dev/keiko-sandbox";

import type { CodingRuntimeTurnOrigin } from "./codingRuntimeRevert.js";
import { CodingRuntimeAuthorityService } from "./runtimeAuthorityService.js";
import {
  plantDirectoryRedirect,
  plantSymlinkOrSkip,
  WINDOWS_HOST,
} from "../../../../tests/support/symlink-fixture.js";
import {
  createCodingSessionContinuity,
  type CodingSessionContinuity,
} from "./codingSessionContinuity.js";
import {
  retainedSessionKey,
  type RetainedSessionStore,
  type RetainedWakePredecessor,
} from "./opencodeSessionRetention.js";
import { CodingRunMemoryLedger } from "./codingRuntimeProjectMemory.js";
import { EditorAgentAuthorityRegistry } from "../editor/agentAuthorityRegistry.js";
import { createInMemoryRuntimeCapabilityStore } from "./runtimeCapabilityStore.js";
import type {
  CodingWorkbenchRuntimeEvent,
  McpServerDefinition,
  MemoryId,
  MemoryScope,
} from "@oscharko-dev/keiko-contracts";
import { TOOL_CATALOG_LIMITS } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type {
  ExternalMcpConnection,
  ExternalMcpTool,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { admitExternalToolsLikeHost } from "@oscharko-dev/keiko-mcp";
import { GOVERNED_TOOL_HUMAN_DECISION_WAIT_MS } from "@oscharko-dev/keiko-contracts/runtime/tools";
import {
  DEFAULT_VERIFICATION_LIMITS,
  VERIFICATION_TOOL_MAX_DURATION_MS,
} from "@oscharko-dev/keiko-contracts/runtime/verification";
import {
  DEFAULT_SANDBOX_POLICY,
  GOVERNED_APPROVAL_TOOL_MAX_DURATION_MS,
} from "@oscharko-dev/keiko-contracts/runtime/tools";

import { COMMAND_RUN_MAX_DURATION_MS } from "../command-wall-time.js";
import {
  defaultServerDiagnosticSink,
  type ServerDiagnosticRecord,
  type ServerDiagnosticSink,
} from "../diagnostics-log.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
  persistedActivityLogLines,
  readPersistedActivityLog,
} from "../../../../tests/support/activity-log-proof.js";
import type { PortableSidecarRuntimeVerification } from "../update-portable-sidecar-verification.js";
import {
  createRuntimeProcessSupervisor,
  type RuntimeProcessBackend,
  type RuntimeProcessTree,
  type RuntimeSupervisorLaunchRequest,
} from "./runtimeProcessSupervisor.js";
import type {
  CodingToolFacade,
  CodingToolFacadeInput,
  CodingAcceptedInitializationReadPort,
  CodingAcceptedInitializationFacet,
  CodingToolNativeTextReadFacet,
  CodingToolNativeReadBeginInput,
  CodingToolNativeReadIdentity,
  CodingToolNativeTextSnapshotResult,
} from "./codingToolFacadePorts.js";
import { createProductionManagedWorktreeToolFacade } from "./productionManagedWorktreeTools.js";
import {
  createSecureWorkspaceTextReadPort,
  secureWorkspaceTextDigest,
} from "./secureWorkspaceTextRead.js";
import {
  encodeSecureWorkspaceReadResponse,
  decodeSecureWorkspaceNativeResponse,
  encodeSecureWorkspaceSnapshotResponse,
} from "./secureWorkspaceTextReadProtocol.js";
import { createNodeSecureWorkspaceReadProcessFactory } from "./secureWorkspaceTextReadNodeProcess.js";
import type { SecureWorkspaceTextReadArtifact } from "./secureWorkspaceTextReadArtifact.js";
import {
  SECURE_WORKSPACE_TEXT_READ_TIMEOUT_MS,
  type SecureWorkspaceTextReadProcess,
} from "./secureWorkspaceTextReadProcess.js";
import type { SecureWorkspaceNativeFileIO } from "./secureWorkspaceTextRead.js";
import type { CodingRuntimeRepositoryItemsPort } from "./codingRuntimeRepositoryItems.js";
import type { OperatorPluginsPort } from "./opencodeOperatorPlugins.js";
import type { RemoteSkillsPort } from "./opencodeRemoteSkills.js";
import { withJiraWriteReview } from "./opencodeRuntimeComposition.js";
import { openCodeRunStateName } from "./opencodeRunStateSweep.js";
import { openCodeNativeContextFacts } from "./opencodeNativeContext.js";
import { producedEditAsk } from "../test-support/native-edit-producer.js";
import type {
  McpOAuthIssuerPort,
  OpenCodeRuntimeCompositionInput,
  OpenCodeRunPort,
} from "./opencodeRuntimeComposition.js";
import { createMcpCredentialRelay } from "../mcp/mcpCredentialRelay.js";
import { createCodingJiraPods, type CodingJiraPodDeps } from "./codingJiraPodMcp.js";
import { buildUiStoreOverDatabase } from "../store/index.js";
import { runMigrations } from "../store/schema.js";

/** A skill library with no templates: the Pod's writes are governed by none. */
function templateFreeStore(): CodingJiraPodDeps["store"] {
  const db = new DatabaseSync(":memory:");
  runMigrations(db);
  return buildUiStoreOverDatabase(db);
}
import type { AtlassianHttpBodyPort } from "@oscharko-dev/keiko-connectors";
import { withCodingJiraServer } from "./codingJiraPodBinding.js";

const ISSUER = "https://login.example.test";
const METADATA_URL = `${ISSUER}/.well-known/oauth-authorization-server`;
const OAUTH_SERVER: McpServerDefinition = {
  name: "issues",
  description: undefined,
  enabled: true,
  transport: { kind: "remote", url: "https://issues.example.test/mcp", oauth: { issuer: ISSUER } },
  tools: { find: "read" },
};
import { NATIVE_SESSION_LOCATION_MAX } from "./opencodeNativeSessionTree.js";
import type { NativeWorktreeProvisionPort } from "./opencodeNativeWorktree.js";
import type { NativeRepositoryRelayInput } from "./nativeRepositoryRelayBinding.js";
import type {
  OpenCodeAgentModelCatalog,
  OpenCodeRefusedAgentModels,
} from "./opencodeNativeAgentModels.js";
import { createProductionAcceptedInitializationAuthority } from "./productionCodingRuntimeResolver.js";
import {
  catalogRuntimeFixture,
  RUNTIME_NOW,
} from "../tool-catalog/__fixtures__/catalogRuntimeFixture.js";
import {
  productionRuntimeAuthorityFacts,
  type ProductionWorkspaceAuthorityInput,
} from "./productionRuntimeWorkspaceAuthority.js";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import type { WorkspaceRootAccess } from "../task-workspace/workspace-root-access.js";
import { dirname } from "node:path";
import { blockedBranchToolResult, createCodingToolFacade } from "./codingToolFacade.js";
import { createCodingToolNativeSettlementFacet } from "./codingToolNativeEffect.js";
import { createCodingRuntimeRunEffortRegistry } from "./codingRuntimeRunEffort.js";
import { createCodingToolInvocationRegistry } from "./codingToolInvocationRegistry.js";
import {
  createCodingSafeActivityProjection,
  type CodingSafeActivitySignal,
} from "./codingSafeActivityProjection.js";
import type {
  CodingRuntimeManager,
  OpenCodeLifecyclePrepareRequest,
} from "./codingRuntimeManager.js";
import type { CodingHistoryMessage } from "./codingRuntimeHistory.js";
import {
  createGeneratedOpenCodeV2Plugins,
  openCodeToolClientTimeoutMs,
  type OpenCodeGovernedSinkReceipt,
} from "./opencodeRuntimeAdapter.js";
import type { OpenCodeReconciliationEvent } from "./opencodeReconciler.js";
import {
  OPENCODE_PINNED_VERSION,
  OPENCODE_RUNTIME_VERSION_PINS,
} from "./opencodeRuntimeVersions.js";
import {
  OPEN_CODE_V2_PINNED_PROTOCOL_SURFACE_SHA256,
  projectOpenCodeV2ProtocolSurface,
} from "./opencodeProtocolSurface.js";
import {
  OPENCODE_HISTORY_RESPONSE_MAX_BYTES,
  projectOpenCodePermissionRequestId,
} from "./opencodeProtocol.js";
import { approvalRequestSignal } from "./approvalRequest.js";
import { capturedGeneratedV2Ask } from "./opencodeFunctionalHarness/_governedTools.js";
import { createOpenCodeV2HistoryProjection } from "./opencodeV2History.js";
import type {
  AdmittedPromptInputs,
  PromptInputsAdmission,
  PromptInputsRequest,
} from "./opencodePromptInputs.js";
import { OPENCODE_NATIVE_REQUIRED_PLUGINS } from "./opencodeNativePluginReadiness.js";
import {
  CODING_TOOL_MAX_BODY_BYTES,
  CODING_TOOL_MAX_REQUEST_BODY_BYTES,
  type CodingToolResult,
} from "./codingToolIpc.js";
import {
  OPENCODE_PROMPT_FILE_MAX_BYTES,
  OPENCODE_PROMPT_TEXT_MAX_BYTES,
  openCodeV2PromptFileData,
} from "./opencodeV2HttpClient.js";
import {
  openCodeDataDirectory,
  openCodePlanDirectory,
  openCodeRepositoryInstructionsPath,
} from "./opencodeLaunchProfile.js";
import type { OpenCodeToolIsolation } from "./opencodeToolIsolation.js";
import { OPENCODE_STOP_QUIESCE_TIMEOUT_MS } from "./opencodeNativeSessionTree.js";

const generatedToolSources = vi.hoisted(() => ({ passes: 0, utf8Bytes: 0 }));
// #4359: a test can take the nested-effects fact off the pin the run is verified against.
const pinFlag = vi.hoisted(() => ({ stripNestedEffects: false }));

// #4491 review: a turn's index start that never answers, so a Stop can be proven to end the wait.
const indexStartFlag = vi.hoisted(() => ({ hang: false, began: 0 }));

vi.mock("./opencodeTurnIndex.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./opencodeTurnIndex.js")>();
  return {
    ...actual,
    beginTurnIndex: (root: string): ReturnType<typeof actual.beginTurnIndex> => {
      indexStartFlag.began += 1;
      return indexStartFlag.hang
        ? { start: new Promise<never>(() => undefined) }
        : actual.beginTurnIndex(root);
    },
  };
});

vi.mock("./opencodeRuntimeVersions.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./opencodeRuntimeVersions.js")>();
  return {
    ...actual,
    openCodeRuntimeVersionPin: (version: unknown): unknown => {
      const pin = actual.openCodeRuntimeVersionPin(version);
      return pin !== undefined && pinFlag.stripNestedEffects
        ? { ...pin, decidesNestedEffects: false }
        : pin;
    },
  };
});

// Observe the real source producer without replacing its generated tools or source definitions.
vi.mock("./opencodeToolSchemas.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./opencodeToolSchemas.js")>();
  return {
    ...actual,
    OPENCODE_TOOL_SOURCE_DEFINITIONS: new Proxy(actual.OPENCODE_TOOL_SOURCE_DEFINITIONS, {
      get(target, property, receiver): unknown {
        if (property !== "map") return Reflect.get(target, property, receiver) as unknown;
        return (...args: unknown[]): unknown => {
          const result: unknown = Reflect.apply(target.map.bind(target), target, args);
          generatedToolSources.passes += 1;
          if (Array.isArray(result)) {
            for (const entry of result as unknown[]) {
              if (Array.isArray(entry) && typeof entry[1] === "string") {
                generatedToolSources.utf8Bytes += Buffer.byteLength(entry[1], "utf8");
              }
            }
          }
          return result;
        };
      },
    }),
  };
});

const dirs: string[] = [];
const MODEL_CAPABILITY = "m".repeat(43);
const TOOL_CAPABILITY = "t".repeat(43);
// ADR-0043 D11-D14 (#3390): the fixed test double of the ONE attested loopback origin the tool
// facade rides -- the same origin `productionOpenCodeActivation.ts` derives `gatewayUrl` and
// `toolFacadeUrl` from in production, fixed here since this suite never binds a real BFF port.
const TOOL_FACADE_ORIGIN = "http://127.0.0.1:4391/api/coding-sidecar/tool";
const FIXTURE_RUN_ID = "run-2254";
const OPENCODE_VERSION = OPENCODE_PINNED_VERSION;
const FIXED_SESSION_TITLE = "Keiko governed runtime";
const OPENCODE_SCHEMA_SHA256 = OPENCODE_RUNTIME_VERSION_PINS[0]?.rawSchemaSha256 ?? "";
// Captured structural projection from the pinned OpenCode's actual OpenAPI document.
const OPENAPI: unknown = JSON.parse(
  readFileSync(
    new URL(
      `./opencodeProtocolSurface.opencode-${OPENCODE_PINNED_VERSION}.fixture.json`,
      import.meta.url,
    ),
    "utf8",
  ),
);
const PROTOCOL_HANDSHAKE_DIGEST = projectOpenCodeV2ProtocolSurface(OPENAPI).digest;
// The pinned runtime's migrated tables, as its captured persistence schema names their columns.
const PERSISTENCE_SCHEMA = JSON.parse(
  readFileSync(
    new URL(
      `./opencodePersistenceSchema.opencode-${OPENCODE_PINNED_VERSION}.fixture.json`,
      import.meta.url,
    ),
    "utf8",
  ),
) as Readonly<Record<string, readonly string[]>>;

// The password and capabilities of a run reach it only through its environment, which no shell or
// child inherits. No file Keiko writes for the run may carry one.
function expectNoRunSecretOnDisk(runRoot: string, env: Readonly<Record<string, string>>): void {
  const secrets = [
    "OPENCODE_SERVER_PASSWORD",
    "KEIKO_MODEL_GATEWAY_CAPABILITY",
    "KEIKO_TOOL_FACADE_CAPABILITY",
  ].map((name) => env[name] ?? "");
  for (const secret of secrets) expect(secret.length).toBeGreaterThanOrEqual(32);
  const files = readdirSync(runRoot, { recursive: true, withFileTypes: true }).filter((entry) =>
    entry.isFile(),
  );
  expect(files.length).toBeGreaterThan(1);
  for (const file of files) {
    const content = readFileSync(join(file.parentPath, file.name), "utf8");
    expect(
      secrets.filter((secret) => content.includes(secret)),
      file.name,
    ).toEqual([]);
  }
}

function materializedV2PluginPaths(runRoot: string): readonly string[] {
  return Object.keys(createGeneratedOpenCodeV2Plugins()).map((name) =>
    join(runRoot, "config", "opencode", "plugins", `${name}.ts`),
  );
}

interface OpenCodeRuntimeComposition {
  readonly manager: CodingRuntimeManager;
  readonly toolBridge: {
    readonly url: string;
    readonly requestDeadlineMs: number;
    readonly nativeTextRead?: CodingToolNativeTextReadFacet | undefined;
    readonly acceptedInitialization?: CodingAcceptedInitializationFacet | undefined;
    handle(input: {
      readonly method: "POST";
      readonly headers: Headers;
      readonly body: string;
      readonly signal?: AbortSignal;
    }): Promise<{
      readonly status: number;
      readonly body: string;
      readonly nativeBytes?: Uint8Array;
      readonly nativeResult?: true;
    }>;
  };
  readonly runPort: {
    readonly listMcpServers?: OpenCodeRunPort["listMcpServers"];
    readonly mcpAuthorization?: OpenCodeRunPort["mcpAuthorization"];
    readonly submitTask: (
      runId: string,
      text: string,
      initialContext?: Parameters<OpenCodeRunPort["submitTask"]>[2],
      // A built-in, or a custom primary agent the runtime lists (#3903 AC1).
      agent?: string,
      inputs?: AdmittedPromptInputs,
      origin?: CodingRuntimeTurnOrigin,
    ) => Promise<boolean>;
    /** What a prompt may carry besides its text, and the operations that honour it (ADR-0137 D10). */
    readonly promptInputs?:
      | { readonly delivery: boolean; readonly references: boolean; readonly commands?: boolean }
      | undefined;
    readonly admitPromptInputs?:
      ((runId: string, request: PromptInputsRequest) => PromptInputsAdmission) | undefined;
    readonly deliverPrompt?:
      ((runId: string, text: string, inputs: AdmittedPromptInputs) => Promise<boolean>) | undefined;
    /** The run's slash commands and the confirmation of a turn's command (C02, ADR-0137 D10). */
    readonly listCommands?:
      | ((
          runId: string,
          correlationId?: string,
        ) => Promise<
          readonly { readonly name: string; readonly description?: string }[] | undefined
        >)
      | undefined;
    readonly admitCommand?:
      ((runId: string, inputs: AdmittedPromptInputs) => Promise<PromptInputsAdmission>) | undefined;
    /** The messages sent into the running turn that the runtime has not taken yet (S07). */
    readonly listInbox?:
      | ((
          runId: string,
          correlationId?: string,
        ) => Promise<
          | readonly {
              readonly itemId: string;
              readonly delivery: "queue" | "steer";
              readonly preview: string;
            }[]
          | undefined
        >)
      | undefined;
    readonly actOnInbox?:
      | ((
          runId: string,
          input: { readonly action: "cancel" | "promote"; readonly itemId: string },
          correlationId?: string,
        ) => Promise<
          | { readonly ok: true; readonly outcome: string }
          | { readonly ok: false; readonly reason: string }
        >)
      | undefined;
    readonly selectableAgents?: readonly ("build" | "plan")[] | undefined;
    readonly abortTask: (runId: string) => Promise<boolean>;
    /** Undo and restore of the newest turn; offered by the native profile only (B3, S04). */
    readonly revertTurn?:
      | ((
          runId: string,
          action: "restore" | "undo",
          correlationId?: string,
          includePaths?: readonly string[],
        ) => Promise<
          | {
              readonly ok: true;
              readonly fileCount: number;
              readonly additions: number;
              readonly deletions: number;
            }
          | { readonly ok: false; readonly reason: string }
        >)
      | undefined;
    readonly revertState?:
      | ((runId: string) => Promise<
          | {
              readonly staged: boolean;
              readonly fileCount: number;
              readonly additions: number;
              readonly deletions: number;
            }
          | undefined
        >)
      | undefined;
    readonly waitForTerminal: (runId: string, signal: AbortSignal) => Promise<boolean>;
    readonly turnWaitExpired?: (runId: string) => boolean;
    readonly listSchedules?: (runId: string) => readonly { readonly id: string }[] | undefined;
    readonly listQuestions: (runId: string) => Promise<readonly TestQuestionRequest[]>;
    readonly answerQuestion: (
      runId: string,
      requestId: string,
      answers: readonly (readonly string[])[],
    ) => Promise<boolean>;
    readonly rejectQuestion: (runId: string, requestId: string) => Promise<boolean>;
    readonly replyPermission: (
      runId: string,
      requestId: string,
      reply: "once" | "reject",
    ) => Promise<boolean>;
  };
}

interface TestQuestionRequest {
  readonly id: string;
  readonly sessionID: string;
  readonly questions: readonly {
    readonly question: string;
    readonly header: string;
    readonly options: readonly { readonly label: string; readonly description: string }[];
  }[];
}

interface OpenCodeRuntimeCompositionModule {
  readonly openCodeRipgrepPlaceholderPath: (
    runRoot: string,
    platform?: NodeJS.Platform,
    isolation?: OpenCodeToolIsolation,
  ) => string;
  readonly nativeSessionDescendsFromRun: (
    sessions: readonly Readonly<Record<string, unknown>>[],
    sessionID: string,
    primaryId: string,
    workspaceRoot: string,
  ) => boolean;
  readonly toolBridgeRequestDeadlineMs: (
    configuredDeadlineMs: number,
    body: string | undefined,
  ) => number;
  createOpenCodeRuntimeComposition(input: {
    readonly askHuman?: OpenCodeRuntimeCompositionInput["askHuman"];
    readonly scheduleWorkspacePatchCleanup?: OpenCodeRuntimeCompositionInput["scheduleWorkspacePatchCleanup"];
    readonly activityLog?: ServerLogSink;
    readonly canSpawnRuntime?: (request: Parameters<CodingRuntimeManager["start"]>[0]) => boolean;
    readonly toolProfile?: "direct" | "code-mode" | "native" | undefined;
    readonly toolIsolation?: OpenCodeRuntimeCompositionInput["toolIsolation"];
    readonly projectScripts?: OpenCodeRuntimeCompositionInput["projectScripts"];
    readonly ripgrepVerified?: boolean | undefined;
    readonly maxTurnWaitMs?: number | undefined;
    readonly processEnv?: NodeJS.ProcessEnv | undefined;
    readonly portable: {
      readonly verification: PortableSidecarRuntimeVerification & {
        readonly protocolSchemaRawSha256: string;
        readonly protocolHandshakeDigest: string;
        readonly protocolHandshakeAlgorithm: "keiko-opencode-protocol-surface-v2";
      };
      readonly resourceRoot: string;
      readonly target: OpenCodeRuntimeCompositionInput["portable"]["target"];
    };
    readonly stateBaseRoot: string;
    readonly contextGeometry: FixtureContextGeometry;
    readonly capabilities: {
      readonly modelGatewayCapability: string;
      readonly toolFacadeCapability: string;
    };
    /** Private bridge limits are intentionally configurable for deterministic boundary tests. */
    readonly toolBridge?: {
      readonly requestDeadlineMs: number;
      readonly maxInFlight: number;
    };
    // ADR-0043 D11-D14 (#3390): mirrors `OpenCodeRuntimeCompositionInput.toolFacadeOrigin` --
    // the SAME single attested loopback origin the model gateway rides, never a second listener.
    readonly toolFacadeOrigin: string;
    readonly toolFacade: CodingToolFacade;
    readonly resolveWorkspaceRootAccess?: (() => WorkspaceRootAccess | undefined) | undefined;
    readonly governedEventSink: {
      readonly execute: (
        identityKey: string,
        event: OpenCodeReconciliationEvent,
      ) => Promise<OpenCodeGovernedSinkReceipt>;
    };
    readonly safeActivity?: {
      readonly arm: (sessionId?: string, profile?: "direct" | "code-mode" | "native") => void;
      readonly beginTool?: (input: {
        readonly actionId: string;
        readonly tool: string;
        readonly occurredAt: string;
      }) => void;
      readonly clear: () => void;
      readonly observeAgentModels?: (refused: OpenCodeRefusedAgentModels) => void;
      readonly observeProjectAgents?: NonNullable<
        OpenCodeRuntimeCompositionInput["safeActivity"]
      >["observeProjectAgents"];
      readonly ingest: (signal: CodingSafeActivitySignal) => boolean;
      readonly captureMessages?: (messages: readonly CodingHistoryMessage[]) => boolean;
      readonly recordDrops: (count: number) => void;
      readonly observeStartingMcpServers?: (count: number) => void;
      readonly amendInterruptedEdit?: NonNullable<
        OpenCodeRuntimeCompositionInput["safeActivity"]
      >["amendInterruptedEdit"];
      readonly settleTool: (input: {
        readonly actionId: string;
        readonly delegateStarted?: true;
        readonly state: "succeeded" | "failed" | "denied" | "cancelled";
        readonly occurredAt: string;
      }) => void;
    };
    readonly onRuntimeEvent?: (event: CodingWorkbenchRuntimeEvent) => void;
    readonly onQuestionObserved?: (identity: string) => void;
    /** The run id under which each delivered tool result's model-facing rendering is recorded. */
    readonly toolResultCorrelationId?: string;
    readonly mappedMcp?: boolean | undefined;
    readonly gatewayReadiness: {
      readonly bindWindowsShell?: ((runId: string) => void) | undefined;
      readonly bindMappedMcpTools?:
        ((runId: string, serverAliases: readonly (readonly string[])[]) => void) | undefined;
      readonly waitForObservedRequest: (runId: string, signal: AbortSignal) => Promise<boolean>;
      readonly verifyObserved: (runId: string) => void;
      readonly clear: (runId: string, preserveVerification?: boolean) => void;
    };
    readonly fetch: typeof globalThis.fetch;
    readonly mcpCredentials?: OpenCodeRuntimeCompositionInput["mcpCredentials"];
    readonly supervisor: ReturnType<typeof createRuntimeProcessSupervisor>;
    readonly authorityLifecycle: {
      readonly revokeRuntime: (runId: string) => boolean | Promise<boolean>;
      readonly abortInFlightActions: (runId: string) => boolean | Promise<boolean>;
      readonly markRuntimeRecoveryRequired: (runId: string) => boolean | Promise<boolean>;
      readonly releaseRuntimeAfterReap: (
        runId: string,
        receipt: unknown,
      ) => boolean | Promise<boolean>;
    };
  }): OpenCodeRuntimeComposition;
}

let loadedCompositionModule: OpenCodeRuntimeCompositionModule | undefined;

async function loadCompositionModule(): Promise<OpenCodeRuntimeCompositionModule> {
  const moduleName = "./opencodeRuntimeComposition.js";
  return (await import(moduleName)) as OpenCodeRuntimeCompositionModule;
}

function compositionModule(): Promise<OpenCodeRuntimeCompositionModule> {
  if (loadedCompositionModule === undefined) throw new Error("Composition module was not loaded");
  return Promise.resolve(loadedCompositionModule);
}

async function withDeterministicReadinessTimers<T>(
  operation: () => Promise<T>,
  beforeAdvance: Promise<void>,
): Promise<T> {
  vi.useFakeTimers();
  try {
    const pending = operation();
    await beforeAdvance;
    await vi.advanceTimersByTimeAsync(50);
    return await pending;
  } finally {
    vi.useRealTimers();
  }
}

function persistedDiagnostics(): { sink: ServerDiagnosticSink; read: () => string } {
  const stateDir = tempDir("keiko-opencode-diagnostics-");
  vi.stubEnv("KEIKO_STATE_DIR", stateDir);
  return { sink: defaultServerDiagnosticSink, read: () => readPersistedActivityLog(stateDir) };
}

function expectPersistedDiagnostic(raw: string, source: string): Record<string, unknown> {
  const lines = persistedActivityLogLines(raw, "server.diagnostic.failure").filter(
    (line) => (JSON.parse(line) as { source?: string }).source === source,
  );
  expect(lines).toHaveLength(1);
  const line = lines[0];
  if (line === undefined) throw new Error("Expected the persisted diagnostic");
  const record = expectActivityLogProof("server.diagnostic.failure.activity-log-line", line);
  expect(record).toMatchObject({
    correlationId: FIXTURE_RUN_ID,
    source,
    completeness: "complete",
    loss: "none",
  });
  return record;
}

function tempDir(prefix: string): string {
  const value = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(value);
  return value;
}

function requestPath(url: URL | RequestInfo): string {
  if (typeof url === "string") return new URL(url).pathname;
  if (url instanceof URL) return url.pathname;
  return new URL(url.url).pathname;
}

function v2Json(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    headers: { "content-type": "application/json" },
  });
}

/**
 * The producer's receipt for a prompt: it echoes the message id the body carried (the pinned
 * `Session.Inbox.User`), which the client reconciles against the id it sent; a prompt without an id
 * keeps the empty receipt it always had.
 */
function promptReceipt(path: string, body: BodyInit | null | undefined): Record<string, unknown> {
  const sent: unknown = typeof body === "string" ? JSON.parse(body) : undefined;
  const id = typeof sent === "object" && sent !== null ? (sent as { id?: unknown }).id : undefined;
  return typeof id === "string" ? { id, sessionID: path.split("/")[3] ?? "", type: "user" } : {};
}

const NATIVE_MESSAGE_ID = /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/u;

/** A turn's prompt as the producer receives it: the input carries its own native message id. */
function turnPrompt(fields: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return { ...fields, id: expect.stringMatching(NATIVE_MESSAGE_ID) as unknown };
}

/** A producer answer held until `answer()`, noting how many interrupts had gone out by then. */
function heldAnswer(abortSessions: readonly string[]): {
  readonly hold: () => Promise<void>;
  readonly answer: () => void;
  readonly abortsAtAnswer: number[];
} {
  let answer: () => void = () => undefined;
  const answered = new Promise<void>((resolve) => {
    answer = resolve;
  });
  const abortsAtAnswer: number[] = [];
  return {
    hold: (): Promise<void> => answered.then(() => void abortsAtAnswer.push(abortSessions.length)),
    answer: (): void => {
      answer();
    },
    abortsAtAnswer,
  };
}

function parsedBodies(bodies: readonly string[]): unknown[] {
  return bodies.map((body) => JSON.parse(body) as unknown);
}

/** The producer's side of a turn prompt, as `runControl.promptAcknowledgement` scripts it. */
function storedTurnPrompt(
  runControl: NonNullable<StartBridgeControl["runControl"]>,
  path: string,
  body: string,
): Promise<Response> {
  const acknowledgement = runControl.promptAcknowledgement?.(body) ?? "deliver";
  if (acknowledgement === "refuse") return Promise.resolve(new Response("", { status: 400 }));
  if (acknowledgement === "unavailable") {
    return Promise.resolve(new Response("", { status: 503 }));
  }
  const receipt = promptReceipt(path, body);
  const stored = runControl.promptBodies.some(
    (held) => receipt.id !== undefined && promptReceipt(path, held).id === receipt.id,
  );
  if (!stored) runControl.promptBodies.push(body);
  const held = runControl.holdPromptAnswer?.() ?? Promise.resolve();
  if (acknowledgement === "lose")
    return held.then(() => Promise.reject(new TypeError("fetch failed")));
  return held.then(() => v2Envelope(receipt));
}

/**
 * The producer's session inbox, derived from the delivered prompts the fixture stored: every
 * prompt that carried a `delivery` is pending until the test withdraws it (`DELETE`) or marks it
 * delivered, and a `PATCH` changes its delivery, as the pinned producer does (204 for each).
 */
function inboxResponse(
  inbox: NonNullable<NonNullable<StartBridgeControl["runControl"]>["inbox"]>,
  promptBodies: readonly string[],
  path: string,
  init: RequestInit | undefined,
): Response {
  const method = init?.method ?? "GET";
  const scripted = inbox.respond?.();
  if (scripted !== undefined) return scripted;
  inbox.requests.push({
    method,
    path,
    ...(typeof init?.body === "string" ? { body: init.body } : {}),
  });
  const entryId = path.split("/")[5] ?? "";
  if (method === "DELETE") {
    inbox.withdrawn.add(entryId);
    return new Response(null, { status: 204 });
  }
  if (method === "PATCH") {
    inbox.promoted.add(entryId);
    return new Response(null, { status: 204 });
  }
  const pending = promptBodies.flatMap((body) => {
    const parsed = JSON.parse(body) as { id?: string; delivery?: "queue" | "steer"; text: string };
    const id = parsed.id;
    if (id === undefined || parsed.delivery === undefined) return [];
    if (inbox.withdrawn.has(id) || inbox.delivered.has(id)) return [];
    return [
      {
        id,
        sessionID: "ses_tool",
        time: { created: 1 },
        type: "user",
        payload: { text: parsed.text },
        delivery: inbox.promoted.has(id) ? "steer" : parsed.delivery,
      },
    ];
  });
  return v2Envelope([...inbox.runtimeOwned, ...pending]);
}

function v2Envelope(value: unknown): Response {
  return v2Json({ data: value });
}

function portableFixture(
  resourceRoot: string,
  platformTarget: "windows-x64" | "macos-arm64" = "macos-arm64",
): {
  readonly executablePath: string;
  readonly verification: PortableSidecarRuntimeVerification & {
    readonly protocolSchemaRawSha256: string;
    readonly protocolHandshakeDigest: string;
    readonly protocolHandshakeAlgorithm: "keiko-opencode-protocol-surface-v2";
  };
} {
  const payloadRootPath = "runtime/sidecars/opencode-compatible";
  const payloadRoot = join(resourceRoot, payloadRootPath);
  const executablePath = join(payloadRoot, "opencode");
  mkdirSync(payloadRoot, { recursive: true });
  writeFileSync(executablePath, "#!/bin/sh\n", { mode: 0o755 });
  chmodSync(executablePath, 0o755);
  writeFileSync(join(payloadRoot, "LICENSE"), "approved license\n");
  writeFileSync(join(payloadRoot, "sbom.cdx.json"), '{"bomFormat":"CycloneDX"}\n');
  const digest = (path: string): string =>
    createHash("sha256").update(readFileSync(path)).digest("hex");
  const executableDigest = digest(executablePath);
  const licenseDigest = digest(join(payloadRoot, "LICENSE"));
  const sbomDigest = digest(join(payloadRoot, "sbom.cdx.json"));
  const executableTreeSha256 = createHash("sha256")
    .update(`opencode\0${executableDigest}\0`, "utf8")
    .digest("hex");
  const payloadSha256 = createHash("sha256")
    .update(
      `LICENSE\0${licenseDigest}\0opencode\0${executableDigest}\0sbom.cdx.json\0${sbomDigest}\0`,
      "utf8",
    )
    .digest("hex");
  return {
    executablePath,
    verification: {
      payloadRootPath,
      executablePath: `${payloadRootPath}/opencode`,
      shippedExecutableSha256: executableDigest,
      executableTreeSha256,
      licenseEvidencePath: `${payloadRootPath}/LICENSE`,
      licenseEvidenceSha256: licenseDigest,
      sbomEvidencePath: `${payloadRootPath}/sbom.cdx.json`,
      sbomEvidenceSha256: sbomDigest,
      summary: {
        name: "opencode-compatible",
        kind: "coding-runtime",
        upstreamName: "opencode",
        upstreamVersion: OPENCODE_VERSION,
        adapterName: "keiko-coding-sidecar",
        adapterVersion: "1",
        protocolVersion: "http-sse",
        platformTarget,
        payloadSha256,
        payloadSha256Prefix: payloadSha256.slice(0, 12),
        sizeBytes: 1,
        status: "verified",
      },
      availability: {
        redistributionApproved: true,
        payloadPresent: true,
        archiveDigestVerified: true,
        executableTreeDigestVerified: true,
        runtimeVersionVerified: true,
        protocolSchemaVerified: true,
        signatureVerified: true,
        qualificationVerified: true,
      },
      protocolSchemaRawSha256: OPENCODE_SCHEMA_SHA256,
      protocolHandshakeDigest: PROTOCOL_HANDSHAKE_DIGEST,
      protocolHandshakeAlgorithm: "keiko-opencode-protocol-surface-v2",
    },
  };
}

type FixtureSafeActivity = NonNullable<
  Parameters<
    OpenCodeRuntimeCompositionModule["createOpenCodeRuntimeComposition"]
  >[0]["safeActivity"]
>;

type ReadinessChallengePhase = "before-prompt" | "prompt-pending" | "aborted";

interface StartBridgeControl {
  readonly askHuman?: OpenCodeRuntimeCompositionInput["askHuman"];
  readonly toolIsolation?: "sandbox" | "standalone";
  readonly stateDirectory?: string;
  readonly chooseStateBase?: "another-folder" | undefined;
  readonly projectScripts?: OpenCodeRuntimeCompositionInput["projectScripts"];
  readonly bindWindowsShell?: ((runId: string) => void) | undefined;
  readonly portableTarget?: "windows-x64";
  readonly runId?: string;
  readonly buildSettingsHome?: string;
  /**
   * Host environment beside the fixture's PATH and HOME that the launch inherits by name, as the
   * native profile's allowlist does (an npm-started Keiko's registry, #4491).
   */
  readonly processEnv?: Readonly<Record<string, string>>;
  readonly repositoryRelay?: NativeRepositoryRelayInput;
  readonly ripgrepVerified?: boolean;
  /** #4068: observes the run state directory protection instead of changing a real ACL. */
  readonly runStateAccess?:
    | {
        readonly protectRoot: (runRoot: string) => void;
        readonly adoptCopy: (path: string) => void;
      }
    | undefined;
  readonly resolveWorkspaceRootAccess?: (() => WorkspaceRootAccess | undefined) | undefined;
  /** Extra sessions the runtime's session list reports (native child sessions, #3897). */
  readonly childSessions?: readonly Record<string, unknown>[];
  readonly workspaceRoot?: string;
  readonly gatewayUrl?: string;
  readonly runtimeOrigin?: string;
  readonly signal?: AbortSignal;
  readonly sessionLocation?: {
    readonly created?: "wrong" | "missing";
    readonly echoed?: "wrong" | "missing";
    readonly scratchReturnsWorkingId?: boolean;
    readonly stages?: string[];
    readonly afterCreated?: () => void;
  };
  readonly toolFacadeCapability?: string;
  readonly readToolProfile?: () => "direct" | "code-mode" | "native";
  /** The media the run's model declares (#3906 AC1); absent declares text only. */
  readonly media?: { readonly imageInput?: boolean; readonly documentInput?: boolean };
  /** What `plugin.list` reports; absent reports Keiko's generated plugins active. */
  readonly pluginEntries?: (launch: RuntimeSupervisorLaunchRequest | undefined) => unknown[];
  readonly canSpawnRuntime?: (request: Parameters<CodingRuntimeManager["start"]>[0]) => boolean;
  readonly onSpawn?: (() => void) | undefined;
  readonly onRuntime?: (runtime: OpenCodeRuntimeComposition) => void;
  readonly observeRuntimeRequest?: (
    url: URL | RequestInfo,
    init: RequestInit | undefined,
  ) => Promise<void>;
  /** Called when the runtime's process tree is first told to end. */
  readonly onTreeSignal?: (() => void) | undefined;
  readonly stdinLifetime?: {
    readonly supports: true;
    readonly launches: RuntimeSupervisorLaunchRequest[];
    readonly pipe: PassThrough;
  };
  readonly activityLog?: ServerLogSink;
  /** The repository items admission the composition is handed (#3903). */
  readonly repositoryItems?: OpenCodeRuntimeCompositionInput["repositoryItems"];
  readonly projectItemNames?: OpenCodeRuntimeCompositionInput["projectItemNames"];
  /** The operator plugin admission the composition is handed (#3903 AC2). */
  readonly operatorPlugins?: OperatorPluginsPort;
  /** The operator's remote skill sources the composition pulls (#3903 AC3). */
  readonly remoteSkills?: RemoteSkillsPort;
  /** The operator's MCP registry and the issuer validation of its OAuth servers (#3903 AC3). */
  readonly mcpServers?: () => readonly McpServerDefinition[];
  readonly mappedMcp?: boolean | undefined;
  readonly mcpMutations?: OpenCodeRuntimeCompositionInput["mcpMutations"];
  readonly bindMappedMcpTools?:
    ((runId: string, serverAliases: readonly (readonly string[])[]) => void) | undefined;
  readonly mcpOAuthIssuer?: McpOAuthIssuerPort;
  readonly mcpCredentials?: OpenCodeRuntimeCompositionInput["mcpCredentials"];
  readonly mcpCredentialResponse?: (signal: AbortSignal | null | undefined) => Promise<Response>;
  /** The managed MCP relay and the servers the human chose for the run (a Jira Pod). */
  readonly mcpRelay?: NonNullable<OpenCodeRuntimeCompositionInput["mcpRelay"]>;
  readonly mcpGrantedServers?: ReadonlySet<string>;
  /** The dry run of the run's Jira writes before the human is asked (#4354 L4). */
  readonly jiraWritePreflight?: OpenCodeRuntimeCompositionInput["jiraWritePreflight"];
  readonly mcpPlatform?: NodeJS.Platform;
  /** The native AGENTS.md copy the composition is handed (#3900 AC3). */
  readonly repositoryInstructions?: InstructionsCopyPort;
  /** The managed owner for an approved Code Mode `worktree_create` (#3903 AC4). */
  readonly nativeWorktrees?: NativeWorktreeProvisionPort;
  /** The operator's accepted external references the run's policy admits (#3900 AC5). */
  readonly externalReadRoots?: readonly string[];
  /** #3900 AC4 / #3903 AC1: the run's configuration documents and the gateway's further models. */
  readonly configDocuments?: () => Promise<readonly Readonly<Record<string, unknown>>[]>;
  readonly agentModelCatalog?: () => OpenCodeAgentModelCatalog | undefined;
  readonly startTimeoutMs?: number;
  readonly shutdownTimeoutMs?: number;
  readonly onRelease?: (runId: string) => void;
  readonly revokeRuntime?: OpenCodeRuntimeCompositionInput["authorityLifecycle"]["revokeRuntime"];
  readonly historyResponse?: Promise<Response>;
  readonly historyResponseFactory?: (signal?: AbortSignal) => Promise<Response>;
  readonly expectedStart?: Readonly<Record<string, unknown>>;
  readonly onSseCancel?: () => void;
  readonly onSseStart?: (controller: ReadableStreamDefaultController<Uint8Array>) => void;
  readonly sessionCreateCalls?: string[];
  readonly sseFrame?: string;
  readonly historyCalls?: Readonly<Record<string, number>>[];
  readonly governedEvents?: OpenCodeReconciliationEvent[];
  readonly questionObservations?: string[];
  readonly safeActivity?: FixtureSafeActivity;
  readonly diagnostics?: ServerDiagnosticSink;
  /** The run's envelope duration, which bounds each turn's wait. */
  readonly maxTurnWaitMs?: number;
  /** Records each delivered tool result's rendering under this run id, on `activityLog`. */
  readonly toolResultCorrelationId?: string;
  readonly runtimeEvents?: CodingWorkbenchRuntimeEvent[];
  readonly mode?: "governed-assist" | "supervised-coding" | "autonomous-delivery";
  /** The gateway route refused the readiness challenge's model request (#3603). */
  readonly gatewayRefused?: boolean;
  readonly challengeRegistry?: ReturnType<typeof createOpenCodeGatewayReadinessRegistry>;
  readonly onGatewayChallenge?: () => void;
  /** The runtime answers the readiness challenge's prompt with this HTTP status (#4068). */
  readonly readinessPromptStatus?: number;
  /** Native session continuity (S02/S03, #3904): the shared service and what the runtime holds. */
  readonly continuity?: FixtureContinuity;
  readonly runControl?: {
    readonly promptBodies: string[];
    /**
     * How the producer answers each turn prompt: `deliver` (the default) stores it and returns its
     * receipt, `lose` stores it and then loses the reply, and `refuse` and `unavailable` answer
     * 400 and 503 without storing. The pinned producer keeps a single input for each id.
     */
    readonly promptAcknowledgement?: (
      body: string,
    ) => "deliver" | "lose" | "refuse" | "unavailable";
    /** For each interrupt the run sent, whether its request signal had already ended. */
    readonly interruptsAborted?: boolean[];
    /** Holds the producer's answer to a turn prompt until it resolves (after storing it). */
    holdPromptAnswer?: (() => Promise<void>) | undefined;
    /** Each `POST /api/session/{id}/agent`, with how many prompts had been posted before it. */
    readonly agentRequests?: {
      readonly path: string;
      readonly body: string;
      readonly promptsBefore: number;
    }[];
    readonly agentResponse?: () => Response;
    /** `GET /api/mcp`: the runtime's MCP server status, read before the first prompt. */
    /** A `Response` answers that read as is (a failed status read). */
    readonly mcpStatus?: () => readonly Readonly<Record<string, unknown>>[] | Response;
    /** How many `GET /api/mcp` reads the runtime answered, and prompts posted before each. */
    readonly mcpStatusReads?: number[];
    /** `GET /api/agent`: the agents the runtime lists for the run's workspace (#3903 AC1). */
    readonly agentListing?: readonly Readonly<Record<string, unknown>>[];
    /** The slash command routes of a native run (C02): the listing and the session command. */
    readonly commands?: {
      /** Each `GET /api/command` and `POST /api/session/{id}/command`, in arrival order. */
      readonly requests: {
        readonly method: string;
        readonly path: string;
        readonly body?: string;
      }[];
      /** What `GET /api/command` answers. */
      listing: unknown[];
      /** What `GET /api/command` fails with, when it should not answer the listing. */
      listingResponse?: (() => Response) | undefined;
      /** What `POST .../command` answers; the runtime's 204 by default. */
      commandResponse?: (() => Response) | undefined;
      /** Holds the answer to `POST .../command` until it resolves. */
      holdCommandAnswer?: (() => Promise<void>) | undefined;
    };
    /** The session inbox routes of a native run (S07): listing, withdrawal and delivery change. */
    readonly inbox?: {
      readonly requests: {
        readonly method: string;
        readonly path: string;
        readonly body?: string;
      }[];
      /** Entries the runtime queued on its own; listed first, never the operator's. */
      readonly runtimeOwned: unknown[];
      /** Ids a `DELETE` withdrew. */
      readonly withdrawn: Set<string>;
      /** Ids a `PATCH` changed to `steer`. */
      readonly promoted: Set<string>;
      /** Ids the running turn already took: no longer pending. */
      readonly delivered: Set<string>;
      /** Answers every inbox request with this instead, when the producer should fail. */
      respond?: (() => Response) | undefined;
    };
    /** The session diff and revert routes of a native run (B3, S04). */
    readonly revert?: {
      readonly requests: {
        readonly method: string;
        readonly path: string;
        readonly body?: string;
      }[];
      /** What `GET .../diff` answers. */
      diff: unknown[];
      /** The session's messages in order; the runtime answers them newest first (`order=desc`). */
      messages: unknown[];
      /** What `POST .../revert/stage` answers. */
      staged: unknown;
      readonly beforeWrite?: (action: "undo" | "restore") => void | Promise<void>;
    };
    readonly abortSessions: string[];
    /** When set, `POST .../interrupt` answers this failing status instead of settling. */
    readonly interruptFailureStatus?: number;
    readonly statusResponses: unknown[];
    /** What `GET /api/shell` lists (#3901 AC3); absent lists no running job. */
    readonly shellResponses?: () => unknown[];
    readonly statusResponseForReadinessPhase?: (phase: ReadinessChallengePhase) => unknown;
    readonly questionResponses?: unknown[];
    readonly onQuestionListFetch?: () => Promise<void> | void;
    readonly permissionResponses?: unknown[];
    readonly questionRequests?: {
      readonly method: string;
      readonly path: string;
      readonly body?: string;
    }[];
    readonly permissionRequests?: {
      readonly method: string;
      readonly path: string;
      readonly body?: string;
    }[];
  };
  readonly afterStart?: (
    runtime: OpenCodeRuntimeComposition,
    runRoot: string,
  ) => void | Promise<void>;
}

/**
 * What the fake runtime holds for a continued run: the sessions its list reports (mutated by the
 * creation, fork and removal routes), the messages every session answers (oldest first) and the
 * session-level requests it was asked, in arrival order.
 */
interface FixtureContinuity {
  readonly service: CodingSessionContinuity;
  readonly workspaceId: string;
  readonly freshReasoningHistory?: boolean;
  /** False leaves every session route to the fixture's own. */
  readonly serveSessions: boolean;
  readonly sessions: string[];
  messages: readonly Record<string, unknown>[];
  readonly requests: { readonly method: string; readonly path: string; readonly body?: string }[];
  /** The id a fork gets; `ses_tool` is the one session the rest of the fixture answers for. */
  readonly forkedSessionId?: string;
  /** The runtime answers the session listing with a server error: it cannot be asked at all. */
  readonly listFails?: boolean;
  readonly messageResponse?: () => Response;
  /** The scopes this run may read memory in, which a retained session's memory text must hold in. */
  readonly memoryScopes?: readonly MemoryScope[];
}

function optionalSessionContinuity(control: StartBridgeControl | undefined): {
  readonly sessionContinuity?: {
    readonly service: CodingSessionContinuity;
    readonly workspaceId: string;
    readonly freshReasoningHistory?: boolean | undefined;
  };
  readonly memoryContinuationScopes?: readonly MemoryScope[];
} {
  return control?.continuity === undefined
    ? {}
    : {
        sessionContinuity: {
          service: control.continuity.service,
          workspaceId: control.continuity.workspaceId,
          freshReasoningHistory: control.continuity.freshReasoningHistory,
        },
        ...(control.continuity.memoryScopes === undefined
          ? {}
          : { memoryContinuationScopes: control.continuity.memoryScopes }),
      };
}

interface ContinuityRoute {
  readonly method: string;
  readonly pattern: RegExp;
  /** Whether the request is one of the session-level routes this change adds, which are recorded. */
  readonly recorded: boolean;
  readonly respond: (
    held: FixtureContinuity,
    match: RegExpExecArray,
    body: string | undefined,
    session: (id: string) => Record<string, unknown>,
  ) => Response;
}

const SESSION_ID_PATTERN = "(ses_[A-Za-z0-9_]+)";

/** The routes of a continued run's runtime: list, create, remove, fork and the messages. */
const CONTINUITY_ROUTES: readonly ContinuityRoute[] = [
  {
    method: "GET",
    pattern: /^\/api\/session$/u,
    recorded: false,
    respond: (held, _match, _body, session): Response =>
      held.listFails === true
        ? new Response("{}", { status: 500 })
        : v2Envelope(held.sessions.map(session)),
  },
  {
    method: "POST",
    pattern: /^\/api\/session$/u,
    recorded: true,
    respond: (held, _match, _body, session): Response => {
      const id = `ses_scratch_${String(held.requests.length)}`;
      held.sessions.push(id);
      return v2Envelope(session(id));
    },
  },
  {
    method: "DELETE",
    pattern: new RegExp(`^/api/session/${SESSION_ID_PATTERN}$`, "u"),
    recorded: true,
    respond: (held, match): Response => {
      const index = held.sessions.indexOf(match[1] ?? "");
      if (index >= 0) held.sessions.splice(index, 1);
      return new Response(null, { status: 204 });
    },
  },
  {
    method: "POST",
    pattern: new RegExp(`^/api/session/${SESSION_ID_PATTERN}/fork$`, "u"),
    recorded: true,
    respond: (held, match, body, session): Response => {
      const before = (JSON.parse(body ?? "{}") as { before?: string }).before;
      const id = held.forkedSessionId ?? "ses_tool";
      held.sessions.push(id);
      const boundary =
        before === undefined
          ? { type: "through", messageID: "msg_last" }
          : { type: "before", messageID: before };
      return v2Envelope({ ...session(id), fork: { sessionID: match[1], boundary } });
    },
  },
  {
    method: "GET",
    pattern: new RegExp(`^/api/session/${SESSION_ID_PATTERN}/message$`, "u"),
    recorded: false,
    respond: (held): Response =>
      held.messageResponse?.() ?? v2Envelope([...held.messages].reverse()),
  },
];

function continuityRoute(
  method: string,
  path: string,
): { readonly route: ContinuityRoute; readonly match: RegExpExecArray } | undefined {
  for (const route of CONTINUITY_ROUTES) {
    const match = route.method === method ? route.pattern.exec(path) : null;
    if (match !== null) return { route, match };
  }
  return undefined;
}

/** The session routes of a continued run's runtime; `undefined` leaves the route to the fixture. */
function continuityResponse(
  held: FixtureContinuity | undefined,
  path: string,
  init: RequestInit | undefined,
  directory: string,
): Response | undefined {
  if (held?.serveSessions !== true) return undefined;
  const method = init?.method ?? "GET";
  const body = typeof init?.body === "string" ? init.body : undefined;
  const found = continuityRoute(method, path);
  if (found === undefined) return undefined;
  if (found.route.recorded) {
    held.requests.push({ method, path, ...(body === undefined ? {} : { body }) });
  }
  return found.route.respond(held, found.match, body, (id) => ({ id, location: { directory } }));
}

function optionalSpawnGuard(control: StartBridgeControl | undefined): {
  readonly canSpawnRuntime?: NonNullable<StartBridgeControl["canSpawnRuntime"]>;
} {
  return control?.canSpawnRuntime === undefined ? {} : { canSpawnRuntime: control.canSpawnRuntime };
}

function optionalSafeActivity(control: StartBridgeControl | undefined): {
  readonly safeActivity?: FixtureSafeActivity;
} {
  return control?.safeActivity === undefined ? {} : { safeActivity: control.safeActivity };
}

function optionalQuestionObservations(control: StartBridgeControl | undefined): {
  readonly onQuestionObserved?: (identity: string) => void;
} {
  const sink = control?.questionObservations;
  return sink === undefined
    ? {}
    : {
        onQuestionObserved: (identity: string): void => {
          sink.push(identity);
        },
      };
}

function optionalDiagnostics(control: StartBridgeControl | undefined): {
  readonly diagnostics?: ServerDiagnosticSink;
} {
  return control?.diagnostics === undefined ? {} : { diagnostics: control.diagnostics };
}

function optionalMaxTurnWait(control: StartBridgeControl | undefined): {
  readonly maxTurnWaitMs?: number;
} {
  return control?.maxTurnWaitMs === undefined ? {} : { maxTurnWaitMs: control.maxTurnWaitMs };
}

function optionalRuntimeEvents(control: StartBridgeControl | undefined): {
  readonly onRuntimeEvent?: (event: CodingWorkbenchRuntimeEvent) => void;
} {
  const sink = control?.runtimeEvents;
  return sink === undefined
    ? {}
    : {
        onRuntimeEvent: (event): void => {
          sink.push(event);
        },
      };
}

function runtimeMode(
  control: StartBridgeControl | undefined,
): NonNullable<StartBridgeControl["mode"]> {
  return control?.mode ?? "supervised-coding";
}

function optionalRipgrepVerified(control: StartBridgeControl | undefined): {
  readonly ripgrepVerified?: boolean;
  readonly runStateAccess?: NonNullable<StartBridgeControl["runStateAccess"]>;
} {
  return {
    ...(control?.ripgrepVerified === undefined ? {} : { ripgrepVerified: control.ripgrepVerified }),
    ...(control?.runStateAccess === undefined ? {} : { runStateAccess: control.runStateAccess }),
  };
}

function optionalActivityLog(control: StartBridgeControl | undefined): {
  readonly activityLog?: ServerLogSink;
} {
  return control?.activityLog === undefined ? {} : { activityLog: control.activityLog };
}

/** The composition's native AGENTS.md copy port (#3900 AC3), as the backend binds it. */
interface InstructionsCopyPort {
  readonly materializeForRun: (request: {
    readonly runId: string;
    readonly targetPath: string;
    readonly signal?: AbortSignal | undefined;
  }) => Promise<boolean>;
}

function optionalRepositoryItems(control: StartBridgeControl | undefined): {
  readonly repositoryItems?: OpenCodeRuntimeCompositionInput["repositoryItems"];
  readonly projectItemNames?: OpenCodeRuntimeCompositionInput["projectItemNames"];
} {
  return {
    ...(control?.repositoryItems === undefined ? {} : { repositoryItems: control.repositoryItems }),
    ...(control?.projectItemNames === undefined
      ? {}
      : { projectItemNames: control.projectItemNames }),
  };
}

function optionalJiraPreflight(control: StartBridgeControl | undefined): {
  readonly jiraWritePreflight?: OpenCodeRuntimeCompositionInput["jiraWritePreflight"];
} {
  return control?.jiraWritePreflight === undefined
    ? {}
    : { jiraWritePreflight: control.jiraWritePreflight };
}

function optionalMcp(control: StartBridgeControl | undefined): {
  readonly mappedMcp?: boolean | undefined;
  readonly mcpMutations?: OpenCodeRuntimeCompositionInput["mcpMutations"];
  readonly mcpServers?: () => readonly McpServerDefinition[];
  readonly mcpOAuthIssuer?: McpOAuthIssuerPort;
  readonly mcpRelay?: NonNullable<OpenCodeRuntimeCompositionInput["mcpRelay"]>;
  readonly mcpGrantedServers?: ReadonlySet<string>;
} {
  if (control === undefined) return {};
  return {
    ...(control.mcpServers === undefined ? {} : { mcpServers: control.mcpServers }),
    mappedMcp: control.mappedMcp,
    mcpMutations: control.mcpMutations,
    ...(control.mcpOAuthIssuer === undefined ? {} : { mcpOAuthIssuer: control.mcpOAuthIssuer }),
    ...(control.mcpRelay === undefined ? {} : { mcpRelay: control.mcpRelay }),
    ...(control.mcpGrantedServers === undefined
      ? {}
      : { mcpGrantedServers: control.mcpGrantedServers }),
  };
}

function optionalMcpPlatform(control: StartBridgeControl | undefined): {
  readonly mcpPlatform?: NodeJS.Platform;
} {
  return control?.mcpPlatform === undefined ? {} : { mcpPlatform: control.mcpPlatform };
}

function optionalOperatorPlugins(control: StartBridgeControl | undefined): {
  readonly operatorPlugins?: OperatorPluginsPort;
  readonly remoteSkills?: RemoteSkillsPort;
} {
  return {
    ...(control?.operatorPlugins === undefined ? {} : { operatorPlugins: control.operatorPlugins }),
    ...(control?.remoteSkills === undefined ? {} : { remoteSkills: control.remoteSkills }),
  };
}

function optionalRepositoryInstructions(control: StartBridgeControl | undefined): {
  readonly repositoryInstructions?: InstructionsCopyPort;
} {
  return control?.repositoryInstructions === undefined
    ? {}
    : { repositoryInstructions: control.repositoryInstructions };
}

function optionalNativeWorktrees(control: StartBridgeControl | undefined): {
  readonly nativeWorktrees?: NativeWorktreeProvisionPort;
  readonly externalReadRoots?: readonly string[];
  readonly configDocuments?: () => Promise<readonly Readonly<Record<string, unknown>>[]>;
  readonly agentModelCatalog?: () => OpenCodeAgentModelCatalog | undefined;
} {
  return {
    ...(control?.nativeWorktrees === undefined ? {} : { nativeWorktrees: control.nativeWorktrees }),
    ...(control?.externalReadRoots === undefined
      ? {}
      : { externalReadRoots: control.externalReadRoots }),
    ...(control?.configDocuments === undefined ? {} : { configDocuments: control.configDocuments }),
    ...(control?.agentModelCatalog === undefined
      ? {}
      : { agentModelCatalog: control.agentModelCatalog }),
  };
}

function optionalToolResultCorrelation(control: StartBridgeControl | undefined): {
  readonly toolResultCorrelationId?: string;
} {
  return control?.toolResultCorrelationId === undefined
    ? {}
    : { toolResultCorrelationId: control.toolResultCorrelationId };
}

function fixtureStdinOwnership(control: StartBridgeControl | undefined): {
  readonly supportsStdinLifetime?: true;
  readonly stdin?: PassThrough;
} {
  return control?.stdinLifetime === undefined
    ? {}
    : { supportsStdinLifetime: true, stdin: control.stdinLifetime.pipe };
}

function fixtureStartupLine(
  request: RuntimeSupervisorLaunchRequest,
  control: StartBridgeControl | undefined,
): string {
  control?.stdinLifetime?.launches.push(request);
  const origin = control?.runtimeOrigin ?? "http://127.0.0.1:43123";
  return control?.stdinLifetime === undefined
    ? `server listening on ${origin}\n`
    : `${JSON.stringify({ url: origin })}\n`;
}

function fixtureShutdownTimeout(control: StartBridgeControl | undefined): number {
  return control?.shutdownTimeoutMs ?? 20;
}

function fixtureRelease(control: StartBridgeControl | undefined, runId: string): true {
  control?.onRelease?.(runId);
  return true;
}

function fixtureRunId(control: StartBridgeControl | undefined): string {
  return control?.runId ?? FIXTURE_RUN_ID;
}

function fixtureWorkspaceRoot(root: string, control: StartBridgeControl | undefined): string {
  return control?.workspaceRoot ?? join(root, "workspace");
}

function fixtureToolCapability(control: StartBridgeControl | undefined): string {
  return control?.toolFacadeCapability ?? TOOL_CAPABILITY;
}

function fixtureToolFacade(facade: CodingToolFacade): CodingToolFacade {
  const nativeTextRead = facade.nativeTextRead;
  const acceptedInitialization = facade.acceptedInitialization;
  const nativeEffect = facade.nativeEffect;
  const nativeSettlement = facade.nativeSettlement;
  const branchAsk = facade.branchAsk;
  return {
    ...(branchAsk === undefined ? {} : { branchAsk }),
    ...(acceptedInitialization === undefined ? {} : { acceptedInitialization }),
    ...(nativeTextRead === undefined ? {} : { nativeTextRead }),
    ...(nativeEffect === undefined ? {} : { nativeEffect }),
    ...(nativeSettlement === undefined ? {} : { nativeSettlement }),
    execute: (input) =>
      input.body === '{"action":"permission-event","requestId":"keiko-readiness"}'
        ? Promise.resolve({ status: "observed", evidence: [] })
        : facade.execute(input),
  };
}

function fixtureGatewayUrl(control: StartBridgeControl | undefined): string {
  return control?.gatewayUrl ?? "http://127.0.0.1:1983/api/coding-sidecar/gateway";
}

function fixturePreparation(
  captured: RuntimeSupervisorLaunchRequest | undefined,
  executablePath: string,
  verification: PortableSidecarRuntimeVerification,
  runId: string,
): OpenCodeLifecyclePrepareRequest {
  return {
    runId,
    executablePath,
    env: captured?.env ?? {},
    verification,
    timeoutMs: 100,
  };
}

/**
 * The `plugin.list` entries the pinned producer reports for Keiko's generated plugins (shape
 * observed on 2.1.4: id, local source path, server feature, active state), beside a built-in one.
 */
function fixturePlugins(
  launch: RuntimeSupervisorLaunchRequest | undefined,
  status: "active" | "failed" = "active",
): unknown[] {
  const directory = join(launch?.env.OPENCODE_CONFIG_DIR ?? "", "plugins");
  return [
    {
      id: "opencode.tool.read",
      source: { type: "builtin" },
      features: { server: true },
      state: { status: "active" },
    },
    ...OPENCODE_NATIVE_REQUIRED_PLUGINS.map((plugin) => ({
      id: plugin.id,
      source: { type: "local", path: join(directory, plugin.file) },
      features: { server: true },
      state: status === "active" ? { status } : { status, error: "fixture" },
    })),
  ];
}

/** Exact Info.location.directory shape qualified by original pinned native HTTP create/get. */
function fixtureNativeSession(
  id: string,
  directory: string,
  stage: "created" | "echoed",
  control: StartBridgeControl | undefined,
): Readonly<Record<string, unknown>> {
  const locationControl = control?.sessionLocation;
  locationControl?.stages?.push(stage);
  if (stage === "created") locationControl?.afterCreated?.();
  const disposition = locationControl?.[stage];
  return {
    id,
    ...(disposition === "missing"
      ? {}
      : {
          location: {
            directory: disposition === "wrong" ? join(directory, "other-workspace") : directory,
          },
        }),
  };
}

function fixtureSignal(control: StartBridgeControl | undefined): AbortSignal | undefined {
  return control?.signal;
}

interface FixtureContextGeometry {
  readonly contextWindowTokens: number;
  readonly maxInputTokens: number;
  readonly maxOutputTokens: number;
  readonly imageInput?: boolean;
  readonly documentInput?: boolean;
}

/** The fixture's model window, with the media its control declares (#3906 AC1). */
function fixtureContextGeometry(control: StartBridgeControl | undefined): FixtureContextGeometry {
  return {
    contextWindowTokens: 65_536,
    maxInputTokens: 61_440,
    maxOutputTokens: 4_096,
    ...control?.media,
  };
}

/**
 * The pinned runtime creates and migrates its database when it starts, before a session is bound;
 * a native run holds its scheduler there and fails readiness without it (#4271, #4546). The
 * scheduler's tables take their columns from the pinned persistence schema. An inherited database
 * is kept.
 */
function createRuntimeDatabase(runRoot: string): void {
  const path = join(runRoot, "state", "opencode.db");
  if (existsSync(path)) return;
  mkdirSync(join(runRoot, "state"), { recursive: true });
  const database = new DatabaseSync(path);
  try {
    for (const table of ["kv", "automation"]) {
      const columns = PERSISTENCE_SCHEMA[table];
      if (columns === undefined) throw new Error(`the pinned schema has no ${table} table`);
      const keyed = columns.map((column) => (column === "key" ? "key TEXT PRIMARY KEY" : column));
      database.exec(`CREATE TABLE ${table} (${keyed.join(", ")})`);
    }
  } finally {
    database.close();
  }
}

function buildSettingsHomeOption(control: StartBridgeControl | undefined): {
  readonly buildSettingsHome?: string;
  readonly repositoryRelay?: NativeRepositoryRelayInput;
} {
  return {
    ...(control?.buildSettingsHome === undefined
      ? {}
      : { buildSettingsHome: control.buildSettingsHome }),
    ...(control?.repositoryRelay === undefined ? {} : { repositoryRelay: control.repositoryRelay }),
  };
}

/** The fixture's host environment: PATH and HOME, plus the names a test hands down (#4491). */
function fixtureProcessEnv(control: StartBridgeControl | undefined): Record<string, string> {
  return { PATH: "/host/toolchain/bin", HOME: "/host/home", ...control?.processEnv };
}

/** A test's extra host names are inherited by name, as the native profile's allowlist does. */
function fixtureInheritedEnvAllowlist(control: StartBridgeControl | undefined): string[] {
  return Object.keys(control?.processEnv ?? {});
}

function fixtureGatewayReadiness(
  control: StartBridgeControl | undefined,
): Parameters<
  OpenCodeRuntimeCompositionModule["createOpenCodeRuntimeComposition"]
>[0]["gatewayReadiness"] {
  return (
    control?.challengeRegistry ?? {
      bindWindowsShell: control?.bindWindowsShell,
      bindMappedMcpTools: control?.bindMappedMcpTools,
      waitForObservedRequest: (): Promise<boolean> =>
        Promise.resolve(control?.gatewayRefused !== true),
      verifyObserved: (): void => undefined,
      clear: (): void => undefined,
    }
  );
}

function fixtureRuntimeControls(
  control: StartBridgeControl | undefined,
): Pick<
  Parameters<OpenCodeRuntimeCompositionModule["createOpenCodeRuntimeComposition"]>[0],
  "authorityLifecycle" | "mcpCredentials"
> {
  return {
    mcpCredentials: control?.mcpCredentials,
    authorityLifecycle: {
      revokeRuntime: control?.revokeRuntime ?? ((): true => true),
      abortInFlightActions: (): true => true,
      markRuntimeRecoveryRequired: (): true => true,
      releaseRuntimeAfterReap: (runId): true => fixtureRelease(control, runId),
    },
  };
}

function fixtureStartTimeout(control: StartBridgeControl | undefined): number {
  // Ordinary tests use the filesystem. Only the deadline fixtures set a short startup bound.
  return control?.startTimeoutMs ?? 5_000;
}

function expectedFixtureStart(
  control: StartBridgeControl | undefined,
  runId: string,
): Readonly<Record<string, unknown>> {
  return control?.expectedStart ?? { ok: true, runId, status: "ready" };
}

function fixtureRuntimeFetch(
  fetch: typeof globalThis.fetch,
  control: StartBridgeControl | undefined,
): typeof globalThis.fetch {
  const observe = control?.observeRuntimeRequest;
  if (observe === undefined) return fetch;
  return async (url, init): Promise<Response> => {
    await observe(url, init);
    return fetch(url, init);
  };
}

const OBSERVED_SESSION_HTTP_PATHS = new Set([
  "/api/info",
  "/openapi.json",
  "/api/plugin",
  "/api/session",
  "/api/event",
  "/api/session/ses_readiness/prompt",
  "/api/session/ses_readiness",
  "/api/session/ses_tool/prompt",
]);

interface StartupSocketReceipt {
  readonly method: string | undefined;
  readonly path: string | undefined;
  readonly socket: number;
  readonly connection: string | undefined;
  readonly authenticated: boolean;
}

async function observeStartupSockets(): Promise<{
  readonly origin: string;
  readonly requests: readonly StartupSocketReceipt[];
  readonly observe: NonNullable<StartBridgeControl["observeRuntimeRequest"]>;
  readonly close: () => Promise<void>;
}> {
  const requests: StartupSocketReceipt[] = [];
  const sockets = new WeakMap<object, number>();
  const server = createServer((request, response) => {
    const socket = sockets.get(request.socket) ?? requests.length + 1;
    sockets.set(request.socket, socket);
    requests.push({
      method: request.method,
      path: request.url,
      socket,
      connection: request.headers.connection,
      authenticated: request.headers.authorization !== undefined,
    });
    request.resume();
    response.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Missing fixture address");
  return {
    origin: `http://127.0.0.1:${String(address.port)}`,
    requests,
    async observe(url, init): Promise<void> {
      if (!OBSERVED_SESSION_HTTP_PATHS.has(requestPath(url))) return;
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      expect(init?.redirect).toBe("manual");
      const response = await globalThis.fetch(url, init);
      await response.arrayBuffer();
    },
    close(): Promise<void> {
      server.closeAllConnections();
      return new Promise((resolve) =>
        server.close(() => {
          resolve();
        }),
      );
    },
  };
}

function expectIndependentStartupSockets(requests: readonly StartupSocketReceipt[]): void {
  expect(requests.map(({ method, path, authenticated }) => [method, path, authenticated])).toEqual([
    ["GET", "/api/info", true],
    ["GET", "/api/info", false],
    ["GET", "/openapi.json", true],
    ["GET", "/api/plugin", true],
    ["POST", "/api/session", true],
    ["GET", "/api/session?limit=100", true],
    ["GET", "/api/event", true],
    ["POST", "/api/session", true],
    ["POST", "/api/session/ses_readiness/prompt", true],
    ["DELETE", "/api/session/ses_readiness", true],
  ]);
  expect(new Set(requests.map(({ socket }) => socket)).size).toBe(requests.length);
  expect(requests.every(({ connection }) => connection === "close")).toBe(true);
}

function windowsBoundary(
  control: StartBridgeControl | undefined,
): Pick<OpenCodeRuntimeCompositionInput, "toolIsolation" | "projectScripts"> {
  return { toolIsolation: control?.toolIsolation, projectScripts: control?.projectScripts };
}

function stateNameOf(control: Parameters<typeof stateDirectoryOf>[0], runId: string): string {
  return openCodeRunStateName(runId, control?.toolIsolation !== undefined);
}

function stateDirectoryOf(control: StartBridgeControl | undefined): string {
  return control?.stateDirectory ?? "state";
}

function stateBaseOf(
  control: StartBridgeControl | undefined,
  root: string,
  stateBaseRoot: string,
): Pick<OpenCodeRuntimeCompositionInput, "stateBaseRoot" | "chooseStateBase"> {
  if (control?.chooseStateBase === undefined) return { stateBaseRoot };
  return {
    stateBaseRoot: join(root, "unused"),
    chooseStateBase: (): Promise<string> => Promise.resolve(stateBaseRoot),
  };
}

async function startBridgeFixture(
  facade: CodingToolFacade,
  toolBridge: { readonly requestDeadlineMs: number; readonly maxInFlight: number } = {
    requestDeadlineMs: 50,
    maxInFlight: 1,
  },
  control?: StartBridgeControl,
): Promise<{
  readonly runtime: OpenCodeRuntimeComposition;
  readonly preparation: OpenCodeLifecyclePrepareRequest;
  readonly stateBaseRoot: string;
  readonly stop: () => Promise<void>;
}> {
  const runId = fixtureRunId(control);
  const root = tempDir("keiko-opencode-tool-bridge-");
  const stateBaseRoot = join(root, stateDirectoryOf(control));
  const runStateRoot = join(stateBaseRoot, stateNameOf(control, runId));
  const resourceRoot = join(root, "resources");
  const portable = portableFixture(resourceRoot, control?.portableTarget);
  mkdirSync(join(root, "workspace"), { recursive: true });
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let capturedLaunch: RuntimeSupervisorLaunchRequest | undefined;
  const supervisor = createRuntimeProcessSupervisor({
    backend: {
      identity: { platform: "darwin", arch: "arm64", backend: "macos-app-sandbox" },
      ...fixtureStdinOwnership(control),
      spawnOwnedTree: (request): RuntimeProcessTree => {
        capturedLaunch = request;
        control?.onSpawn?.();
        createRuntimeDatabase(runStateRoot);
        stdout.end(fixtureStartupLine(request, control));
        return {
          treeId: "tool-bridge-tree",
          stdout,
          stderr,
          ...fixtureStdinOwnership(control),
          onTreeExit: (): void => undefined,
        };
      },
      signalTree: (): void => control?.onTreeSignal?.(),
      waitForCompleteTreeExit: (): Promise<true> => {
        stderr.end();
        return Promise.resolve(true);
      },
      reconcileTreeExit: (): Promise<false> => Promise.resolve(false),
    },
    qualifications: [
      {
        platform: "darwin",
        arch: "arm64",
        backend: "macos-app-sandbox",
        releaseReceipt: `sha256:${"a".repeat(64)}`,
      },
    ],
    planSandbox: (request) =>
      planLongLivedRuntimeSandbox(
        request,
        { bubblewrap: false, unshare: false, seatbelt: true, docker: false, podman: false },
        "darwin",
      ),
  });
  const sseFrame = new TextEncoder().encode(
    control?.sseFrame ?? 'data: {"id":"evt_server","type":"server.connected","data":{}}\n\n',
  );
  let readinessChallengePhase: ReadinessChallengePhase = "before-prompt";
  // eslint-disable-next-line complexity -- finite mock endpoint table is intentionally explicit.
  const fetch = vi.fn((url: URL | RequestInfo, init?: RequestInit) => {
    const path = requestPath(url);
    if (path === "/api/info" && new Headers(init?.headers).get("authorization") === null)
      return Promise.resolve(new Response("", { status: 401 }));
    if (path === "/api/info") return Promise.resolve(v2Json({ version: OPENCODE_VERSION }));
    if (path === "/openapi.json") return Promise.resolve(v2Json(OPENAPI));
    if (path === "/api/event") {
      let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined;
      let cancelled = false;
      const onCancel = (): void => {
        if (cancelled) return;
        cancelled = true;
        control?.onSseCancel?.();
      };
      init?.signal?.addEventListener(
        "abort",
        () => {
          onCancel();
          try {
            controllerRef?.close();
          } catch {
            // The V2 stream may already have ended before the test aborts its fetch.
          }
        },
        { once: true },
      );
      return Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller): void {
              controllerRef = controller;
              control?.onSseStart?.(controller);
              controller.enqueue(sseFrame);
            },
            cancel(): void {
              onCancel();
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
      );
    }
    const continued = continuityResponse(
      control?.continuity,
      path,
      init,
      capturedLaunch?.cwd ?? "",
    );
    if (continued !== undefined) return Promise.resolve(continued);
    if (path === "/api/session/ses_tool/message" && control?.runControl?.revert !== undefined) {
      return Promise.resolve(v2Envelope([...control.runControl.revert.messages].reverse()));
    }
    if (path === "/api/session/ses_tool/diff") {
      control?.runControl?.revert?.requests.push({ method: init?.method ?? "GET", path });
      return Promise.resolve(v2Envelope(control?.runControl?.revert?.diff ?? []));
    }
    if (path.startsWith("/api/session/ses_tool/revert")) {
      control?.runControl?.revert?.requests.push({
        method: init?.method ?? "GET",
        path,
        ...(typeof init?.body === "string" ? { body: init.body } : {}),
      });
      const stage = path.endsWith("/stage");
      const action = stage ? "undo" : init?.method === "DELETE" ? "restore" : undefined;
      const beforeWrite = control?.runControl?.revert?.beforeWrite;
      return Promise.resolve(action === undefined ? undefined : beforeWrite?.(action)).then(() =>
        stage
          ? v2Envelope(control?.runControl?.revert?.staged ?? {})
          : new Response(null, { status: 204 }),
      );
    }
    if (path === "/api/session/ses_tool/message") {
      control?.historyCalls?.push({});
      if (control?.historyResponseFactory !== undefined)
        return control.historyResponseFactory(init?.signal ?? undefined);
      return control?.historyResponse ?? Promise.resolve(v2Envelope([]));
    }
    if (
      path.startsWith("/api/session/ses_tool/inbox") &&
      control?.runControl?.inbox !== undefined
    ) {
      return Promise.resolve(
        inboxResponse(control.runControl.inbox, control.runControl.promptBodies, path, init),
      );
    }
    if (path === "/api/command" || path.endsWith("/command")) {
      const commands = control?.runControl?.commands;
      commands?.requests.push({
        method: init?.method ?? "GET",
        path,
        ...(typeof init?.body === "string" ? { body: init.body } : {}),
      });
      if (path === "/api/command")
        return Promise.resolve(
          commands?.listingResponse?.() ?? v2Envelope(commands?.listing ?? []),
        );
      return (commands?.holdCommandAnswer?.() ?? Promise.resolve()).then(
        () => commands?.commandResponse?.() ?? new Response(null, { status: 204 }),
      );
    }
    if (path.endsWith("/prompt")) {
      control?.sessionLocation?.stages?.push("prompt");
      if (typeof init?.body === "string" && init.body.includes("runtime readiness handshake")) {
        if (control?.readinessPromptStatus !== undefined)
          return Promise.resolve(new Response(null, { status: control.readinessPromptStatus }));
        readinessChallengePhase = "prompt-pending";
        control?.onGatewayChallenge?.();
      } else if (typeof init?.body === "string" && control?.runControl !== undefined) {
        return storedTurnPrompt(control.runControl, path, init.body);
      }
      return Promise.resolve(v2Envelope(promptReceipt(path, init?.body)));
    }
    if (path === "/api/mcp" && control?.runControl?.mcpStatus !== undefined) {
      control.runControl.mcpStatusReads?.push(control.runControl.promptBodies.length);
      const listing = control.runControl.mcpStatus();
      return Promise.resolve(listing instanceof Response ? listing : v2Envelope(listing));
    }
    if (
      path === "/api/credential" &&
      init?.method === "POST" &&
      control?.mcpCredentialResponse !== undefined
    )
      return control.mcpCredentialResponse(init.signal);
    if (path === "/api/agent" && control?.runControl?.agentListing !== undefined) {
      return Promise.resolve(v2Envelope(control.runControl.agentListing));
    }
    if (path.endsWith("/agent")) {
      control?.runControl?.agentRequests?.push({
        path,
        body: typeof init?.body === "string" ? init.body : "",
        promptsBefore: control.runControl.promptBodies.length,
      });
      return Promise.resolve(
        control?.runControl?.agentResponse?.() ?? new Response(null, { status: 204 }),
      );
    }
    if (path.endsWith("/interrupt")) {
      const readiness = readinessChallengePhase === "prompt-pending";
      if (readiness) readinessChallengePhase = "aborted";
      else {
        control?.runControl?.abortSessions.push(path.split("/")[3] ?? "");
        control?.runControl?.interruptsAborted?.push(init?.signal?.aborted === true);
      }
      if (!readiness && control?.runControl?.interruptFailureStatus !== undefined) {
        return Promise.resolve(
          new Response("SENTINEL_INTERRUPT_BODY", {
            status: control.runControl.interruptFailureStatus,
          }),
        );
      }
      return Promise.resolve(v2Envelope({}));
    }
    // #3901 AC3: the background shell jobs the runtime lists; none unless the control names some.
    if (path === "/api/shell") {
      return Promise.resolve(v2Envelope(control?.runControl?.shellResponses?.() ?? []));
    }
    if (path === "/api/session/active") {
      const statuses = control?.runControl?.statusResponses;
      const value =
        control?.runControl?.statusResponseForReadinessPhase?.(readinessChallengePhase) ??
        (statuses?.length === 1 ? statuses[0] : statuses?.shift());
      return Promise.resolve(v2Envelope(value ?? {}));
    }
    if (path === "/api/form") {
      const responses = control?.runControl?.questionResponses;
      const value = responses?.length === 1 ? responses[0] : responses?.shift();
      const respond = (): Response => v2Envelope(value ?? []);
      const raced = control?.runControl?.onQuestionListFetch?.();
      return raced instanceof Promise ? raced.then(respond) : Promise.resolve(respond());
    }
    if (path.includes("/form/")) {
      control?.runControl?.questionRequests?.push({
        method: init?.method ?? "GET",
        path,
        ...(typeof init?.body === "string" ? { body: init.body } : {}),
      });
      return Promise.resolve(v2Envelope({}));
    }
    if (path === "/api/plugin") {
      return Promise.resolve(
        v2Envelope(control?.pluginEntries?.(capturedLaunch) ?? fixturePlugins(capturedLaunch)),
      );
    }
    if (path === "/api/permission/request") {
      const responses = control?.runControl?.permissionResponses;
      const value = responses?.length === 1 ? responses[0] : responses?.shift();
      return Promise.resolve(v2Envelope(value ?? []));
    }
    if (path.includes("/permission/")) {
      control?.runControl?.permissionRequests?.push({
        method: init?.method ?? "GET",
        path,
        ...(typeof init?.body === "string" ? { body: init.body } : {}),
      });
      return Promise.resolve(v2Envelope({}));
    }
    if (path === "/api/session" && init?.method === "POST") {
      const body = JSON.parse(typeof init.body === "string" ? init.body : "{}") as {
        title?: string;
      };
      if (body.title === "Keiko runtime readiness") {
        const id = control?.sessionLocation?.scratchReturnsWorkingId ? "ses_tool" : "ses_readiness";
        return Promise.resolve(
          v2Envelope(fixtureNativeSession(id, capturedLaunch?.cwd ?? "", "created", control)),
        );
      }
      control?.sessionCreateCalls?.push("ses_tool");
      return Promise.resolve(
        v2Envelope(fixtureNativeSession("ses_tool", capturedLaunch?.cwd ?? "", "created", control)),
      );
    }
    if (path === "/api/session/ses_readiness" && init?.method === "DELETE")
      return Promise.resolve(new Response(null, { status: 204 }));
    if (path === "/api/session")
      return Promise.resolve(
        v2Envelope([
          fixtureNativeSession("ses_tool", capturedLaunch?.cwd ?? "", "echoed", control),
          ...(control?.childSessions ?? []),
        ]),
      );
    return Promise.resolve(new Response("", { status: 404 }));
  }) as unknown as typeof globalThis.fetch;
  const runtime = (await compositionModule()).createOpenCodeRuntimeComposition({
    ...windowsBoundary(control),
    askHuman: control?.askHuman,
    get toolProfile(): "direct" | "code-mode" | "native" | undefined {
      return control?.readToolProfile?.();
    },
    ...buildSettingsHomeOption(control),
    // #3897: the host environment is offered to every profile; only the native profile's
    // allowlist copies anything from it, so a mapped launch must still carry no PATH.
    processEnv: fixtureProcessEnv(control),
    portable: {
      verification: portable.verification,
      resourceRoot,
      target: portable.verification.summary.platformTarget,
    },
    ...stateBaseOf(control, root, stateBaseRoot),
    contextGeometry: fixtureContextGeometry(control),
    capabilities: {
      modelGatewayCapability: MODEL_CAPABILITY,
      toolFacadeCapability: fixtureToolCapability(control),
    },
    toolBridge,
    toolFacadeOrigin: TOOL_FACADE_ORIGIN,
    toolFacade: fixtureToolFacade(facade),
    ...optionalRootAccess(control),
    governedEventSink: {
      execute: (_identityKey, event): Promise<"applied"> => {
        control?.governedEvents?.push(event);
        return Promise.resolve("applied");
      },
    },
    ...optionalSafeActivity(control),
    ...optionalQuestionObservations(control),
    ...optionalDiagnostics(control),
    ...optionalMaxTurnWait(control),
    ...optionalActivityLog(control),
    ...optionalRipgrepVerified(control),
    ...optionalRepositoryItems(control),
    ...optionalOperatorPlugins(control),
    ...optionalMcp(control),
    ...optionalJiraPreflight(control),
    ...optionalMcpPlatform(control),
    ...optionalRepositoryInstructions(control),
    ...optionalNativeWorktrees(control),
    ...optionalToolResultCorrelation(control),
    ...optionalRuntimeEvents(control),
    ...optionalSpawnGuard(control),
    ...optionalSessionContinuity(control),
    gatewayReadiness: fixtureGatewayReadiness(control),
    fetch: fixtureRuntimeFetch(fetch, control),
    supervisor,
    ...fixtureRuntimeControls(control),
  });
  control?.onRuntime?.(runtime);
  const mode = runtimeMode(control);
  const started = await Promise.resolve(
    runtime.manager.start({
      runId,
      treeBindingId: "b".repeat(64),
      authorityEnvelopeDigest: "c".repeat(64),
      taskRef: "issue-2254",
      workspaceRoot: fixtureWorkspaceRoot(root, control),
      adapterKind: "opencode-compatible",
      runtimeSource: "keiko-sidecar",
      modelSource: "keiko-model-gateway",
      requestedMode: mode,
      effectiveMode: mode,
      executablePath: portable.executablePath,
      managedRoot: join(resourceRoot, "runtime/sidecars/opencode-compatible"),
      gatewayUrl: fixtureGatewayUrl(control),
      modelProfileId: "coding-safe-openai-compatible",
      args: [],
      inheritedEnvAllowlist: fixtureInheritedEnvAllowlist(control),
      shutdownTimeoutMs: fixtureShutdownTimeout(control),
      startTimeoutMs: fixtureStartTimeout(control),
      signal: fixtureSignal(control),
      confinement: {
        platform: "darwin",
        arch: "arm64",
        backend: "macos-app-sandbox",
        releaseReceipt: `sha256:${"a".repeat(64)}`,
      },
    }),
  );
  expect(started).toEqual(expectedFixtureStart(control, runId));
  await control?.afterStart?.(runtime, runStateRoot);
  const preparation = fixturePreparation(
    capturedLaunch,
    portable.executablePath,
    portable.verification,
    runId,
  );
  return {
    runtime,
    preparation,
    stateBaseRoot,
    stop: async (): Promise<void> => {
      await runtime.manager.stop(runId);
    },
  };
}

// Stress ledger F5 (2026-10-28): OpenCode downloads ripgrep from GitHub when it finds none, so an
// unverified launch must leave its own refusing placeholder where the runtime looks before that.
it.each([
  [false, true],
  [true, false],
  [undefined, false],
  [false, true, "standalone"],
] as const)(
  "places the refusing ripgrep placeholder only for an unverified launch (verified: %s)",
  async (ripgrepVerified, placed, toolIsolation?: "standalone") => {
    const fixture = await startBridgeFixture(
      { execute: () => Promise.resolve({ status: "observed", evidence: [] }) },
      undefined,
      ripgrepVerified === undefined
        ? undefined
        : { ripgrepVerified, ...(toolIsolation === undefined ? {} : { toolIsolation }) },
    );
    try {
      const { openCodeRipgrepPlaceholderPath } = await compositionModule();
      const placeholder = openCodeRipgrepPlaceholderPath(
        join(
          fixture.stateBaseRoot,
          openCodeRunStateName(fixture.preparation.runId, toolIsolation !== undefined),
        ),
        process.platform,
        toolIsolation,
      );
      expect(existsSync(placeholder)).toBe(placed);
      if (placed && process.platform !== "win32") {
        expect(statSync(placeholder).mode & 0o777).toBe(0o700);
        const refused = spawnSync(placeholder, ["--version"], { encoding: "utf8" });
        expect(refused.status).toBe(2);
        expect(refused.stdout).toBe("");
        expect(refused.stderr).toContain("ripgrep is unavailable");
      }
    } finally {
      await fixture.stop();
    }
  },
);

// #4068: Windows mode bits keep nobody out, so the run root is made private before anything is
// written below it; everything the runtime and Keiko write there then inherits that protection.
it("protects the run state directory before anything is written below it", async () => {
  const observed: { path: string; entries: readonly string[] }[] = [];
  const adopted: string[] = [];
  const fixture = await startBridgeFixture(
    { execute: () => Promise.resolve({ status: "observed", evidence: [] }) },
    undefined,
    {
      runStateAccess: {
        protectRoot: (path): void => {
          observed.push({ path, entries: readdirSync(path) });
        },
        adoptCopy: (path): void => {
          adopted.push(path);
        },
      },
    },
  );
  try {
    expect(observed).toEqual([
      { path: join(fixture.stateBaseRoot, fixture.preparation.runId), entries: [] },
    ]);
    // A fresh run has no retained copy to hand over.
    expect(adopted).toEqual([]);
  } finally {
    await fixture.stop();
  }
});

it("selects native stdin ownership only after the production V2 prepare and keeps it open", async () => {
  const pipe = new PassThrough();
  const launches: RuntimeSupervisorLaunchRequest[] = [];
  const fixture = await startBridgeFixture(
    {
      execute: () => Promise.resolve({ status: "observed", evidence: [] }),
    },
    undefined,
    { stdinLifetime: { supports: true, launches, pipe } },
  );
  try {
    expect(launches).toHaveLength(1);
    expect(launches[0]?.parentLifetime).toBe("stdin-eof");
    expect(launches[0]?.args).toContain("--stdio");
    expect(pipe.writableEnded).toBe(false);
    expect(pipe.destroyed).toBe(false);
  } finally {
    await fixture.stop();
    pipe.destroy();
  }
});

function completedTurnHistory(): readonly Readonly<Record<string, unknown>>[] {
  return turnHistory("succeeded");
}

function changesetArguments(patch: string): Readonly<Record<string, unknown>> {
  return {
    changeset: {
      patch,
      files: [{ file: "src/App.tsx", expectedContentHash: "a".repeat(64) }],
    },
  };
}

function editPartRow(
  sequence: number,
  state: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  return {
    id: `msg_edit_${String(sequence)}`,
    type: "assistant",
    time: { created: sequence },
    content: [
      {
        type: "tool",
        id: `call_edit_${String(sequence)}`,
        name: "keiko_changeset_edit",
        time: { created: sequence },
        state,
      },
    ],
  };
}

function failedTurnHistory(): readonly Readonly<Record<string, unknown>>[] {
  return turnHistory("failed", {
    name: "APIError",
    data: { message: "SENTINEL_PROVIDER_DETAIL", isRetryable: false },
  });
}

function turnHistory(
  outcome: "succeeded" | "failed",
  error?: Readonly<Record<string, unknown>>,
): readonly Readonly<Record<string, unknown>>[] {
  return [
    { id: "msg_user", type: "user", time: { created: 1 }, text: "bounded task" },
    {
      id: "msg_assistant",
      type: "assistant",
      time: { created: 2 },
      content: [{ type: "text", text: "done" }],
      ...(error === undefined ? {} : { error }),
    },
    { id: "msg_idle", type: "idle", time: { created: 3 }, outcome },
  ];
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

beforeAll(async () => {
  loadedCompositionModule = await loadCompositionModule();
});

afterAll(() => {
  loadedCompositionModule = undefined;
});

describe("unmounted OpenCode runtime composition", () => {
  it("reuses cached native sources without regenerating a discarded legacy bundle at readiness", async () => {
    createGeneratedOpenCodeV2Plugins();
    const before = { ...generatedToolSources };
    const atSpawn: (typeof before)[] = [];
    const fixture = await startBridgeFixture(
      {
        execute: (): Promise<{ status: "completed"; evidence: never[] }> =>
          Promise.resolve({ status: "completed", evidence: [] }),
      },
      undefined,
      {
        onSpawn: (): void => {
          atSpawn.push({ ...generatedToolSources });
        },
      },
    );
    try {
      expect(atSpawn).toHaveLength(1);
      expect(atSpawn[0]).toEqual(before);
      expect(generatedToolSources).toEqual(atSpawn[0]);
      expect(fixture.runtime.manager.health()).toMatchObject({ status: "ready" });
    } finally {
      await fixture.stop();
    }
  });

  it("shows the human task without replaying attached issue context as a user message", () => {
    const context = "PRIVATE_ISSUE_CONTEXT";
    const intent = "Summarize the issue";
    const projection = createOpenCodeV2HistoryProjection();
    const events = projection.project(
      "ses_safe",
      [
        {
          id: "msg_context",
          type: "user",
          time: { created: 1 },
          text: `${context}\n\n${intent}`,
          metadata: {
            keikoContextPresentationV1: {
              displayText: intent,
              hiddenContextSha256: createHash("sha256").update(context).digest("hex"),
            },
          },
        },
      ],
      undefined,
    );
    const signals = events.flatMap((event) => {
      const signal = projection.takeSignal(event);
      return signal === undefined ? [] : [signal];
    });
    expect(signals.filter((signal) => signal.kind === "text")).toEqual([
      expect.objectContaining({ kind: "text", text: intent }),
    ]);
    expect(JSON.stringify(signals)).not.toContain(context);
  });

  // eslint-disable-next-line complexity -- this audit fixture keeps lifecycle evidence co-located.
  it("prepares secret-safe state before spawn, proves the private runtime, and disposes only after reap", async () => {
    expect(OPEN_CODE_V2_PINNED_PROTOCOL_SURFACE_SHA256).toBe(
      OPENCODE_RUNTIME_VERSION_PINS[0]?.protocolSurfaceSha256,
    );
    const root = tempDir("keiko-opencode-composition-");
    const workspaceRoot = join(root, "workspace");
    const resourceRoot = join(root, "resources");
    const portable = portableFixture(resourceRoot);
    const executable = portable.executablePath;
    const stateBaseRoot = join(root, "state-base");
    mkdirSync(workspaceRoot, { recursive: true });
    writeFileSync(
      join(workspaceRoot, "opencode.json"),
      JSON.stringify({ model: "hostile/model", tools: { bash: true } }),
    );
    mkdirSync(join(workspaceRoot, ".opencode"), { recursive: true });
    writeFileSync(
      join(workspaceRoot, ".opencode", "opencode.json"),
      JSON.stringify({ permission: { "*": "allow" }, tools: { edit: true } }),
    );
    const order: string[] = [];
    let launch: RuntimeSupervisorLaunchRequest | undefined;
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const exits: ((code: number | null) => void)[] = [];
    let releaseReap: (() => void) | undefined;
    const backend: RuntimeProcessBackend = {
      identity: { platform: "darwin", arch: "arm64", backend: "macos-app-sandbox" },
      spawnOwnedTree: (request): RuntimeProcessTree => {
        order.push("spawn");
        launch = request;
        stdout.end("server listening on http://127.0.0.1:43123\n");
        return {
          treeId: "tree-1",
          stdout,
          stderr,
          onTreeExit: (callback): void => {
            exits.push(callback);
          },
        };
      },
      signalTree: (): void => {
        order.push("terminate");
      },
      waitForCompleteTreeExit: (): Promise<boolean> =>
        new Promise((resolve) => {
          releaseReap = (): void => {
            stderr.end();
            for (const callback of exits) callback(0);
            resolve(true);
          };
        }),
      reconcileTreeExit: (): Promise<boolean> => Promise.resolve(false),
    };
    const supervisor = createRuntimeProcessSupervisor({
      backend,
      qualifications: [
        {
          platform: "darwin",
          arch: "arm64",
          backend: "macos-app-sandbox",
          releaseReceipt: `sha256:${"a".repeat(64)}`,
        },
      ],
      planSandbox: (request) =>
        planLongLivedRuntimeSandbox(
          request,
          { bubblewrap: false, unshare: false, seatbelt: true, docker: false, podman: false },
          "darwin",
        ),
    });
    const sseControllers: ReadableStreamDefaultController<Uint8Array>[] = [];
    const sseCancellations: number[] = [];
    const sseFrame = new TextEncoder().encode(
      'data: {"id":"evt_server","type":"server.connected","data":{}}\n\n',
    );
    const stream = (): ReadableStream<Uint8Array> =>
      new ReadableStream({
        start(controller): void {
          sseControllers.push(controller);
          controller.enqueue(sseFrame);
        },
        cancel(): void {
          sseCancellations.push(sseControllers.length - 1);
          order.push("sse-cancel");
        },
      });
    let readinessStatusReads = 0;
    let observePoll: (() => void) | undefined;
    const readinessPolled = new Promise<void>((resolve) => {
      observePoll = resolve;
    });
    // eslint-disable-next-line complexity -- the finite mock endpoint table is intentionally explicit.
    const fetchMock = vi.fn((url: URL | RequestInfo, init?: RequestInit) => {
      const path = requestPath(url);
      const authorization = new Headers(init?.headers).get("authorization");
      if (path === "/api/info" && authorization === null)
        return Promise.resolve(new Response("", { status: 401 }));
      expect(authorization).toMatch(/^Basic /u);
      if (path === "/api/info") return Promise.resolve(v2Json({ version: OPENCODE_VERSION }));
      if (path === "/openapi.json") return Promise.resolve(v2Json(OPENAPI));
      if (path === "/api/event") {
        init?.signal?.addEventListener(
          "abort",
          () => {
            order.push("sse-abort");
            sseCancellations.push(sseControllers.length - 1);
            sseControllers.at(-1)?.close();
          },
          { once: true },
        );
        return Promise.resolve(
          new Response(stream(), { headers: { "content-type": "text/event-stream" } }),
        );
      }
      if (path === "/api/session/ses_1/message") return Promise.resolve(v2Envelope([]));
      if (path.endsWith("/prompt")) return Promise.resolve(v2Envelope({}));
      if (path.endsWith("/interrupt")) return Promise.resolve(v2Envelope({}));
      if (path === "/api/shell") return Promise.resolve(v2Envelope([]));
      if (path === "/api/session/active") {
        observePoll?.();
        return Promise.resolve(
          v2Envelope(readinessStatusReads++ < 4 ? { ses_readiness: { type: "busy" } } : {}),
        );
      }
      if (path === "/api/session" && init?.method === "POST") {
        const scratch =
          typeof init.body === "string" && init.body.includes("Keiko runtime readiness");
        const id = scratch ? "ses_readiness" : "ses_1";
        return Promise.resolve(v2Envelope({ id, location: { directory: workspaceRoot } }));
      }
      if (path === "/api/session/ses_readiness" && init?.method === "DELETE")
        return Promise.resolve(new Response(null, { status: 204 }));
      if (path === "/api/session")
        return Promise.resolve(
          v2Envelope([{ id: "ses_1", location: { directory: workspaceRoot } }]),
        );
      return Promise.resolve(new Response("", { status: 404 }));
    });
    const fetch = fetchMock as unknown as typeof globalThis.fetch;
    const facade: CodingToolFacade = {
      execute: vi.fn((input: Parameters<CodingToolFacade["execute"]>[0]) =>
        Promise.resolve(
          input.body === '{"action":"permission-event","requestId":"keiko-readiness"}'
            ? { status: "observed", evidence: [] }
            : {
                status: "completed",
                evidence: [],
                read: { text: "file contents", byteCount: 13, digest: "d".repeat(64) },
              },
        ),
      ) as CodingToolFacade["execute"],
    };
    const authorityOrder: string[] = [];
    const governedEvents: OpenCodeReconciliationEvent[] = [];
    const authorityLifecycle = {
      revokeRuntime: (runId: string): true => {
        authorityOrder.push(`revoke:${runId}`);
        return true;
      },
      abortInFlightActions: (runId: string): true => {
        authorityOrder.push(`abort:${runId}`);
        return true;
      },
      markRuntimeRecoveryRequired: (runId: string): true => {
        authorityOrder.push(`recovery:${runId}`);
        return true;
      },
      releaseRuntimeAfterReap: (runId: string): true => {
        authorityOrder.push(`release:${runId}`);
        return true;
      },
    };
    const scheduleWorkspacePatchCleanup = vi.fn();
    const providerKey = "synthetic-provider-key-must-never-reach-a-launch-frame";
    const runtime = (await compositionModule()).createOpenCodeRuntimeComposition({
      portable: { verification: portable.verification, resourceRoot, target: "macos-arm64" },
      stateBaseRoot,
      scheduleWorkspacePatchCleanup,
      processEnv: { KEIKO_DEFAULT_API_KEY: providerKey, OPENAI_API_KEY: providerKey },
      contextGeometry: {
        contextWindowTokens: 65_536,
        maxInputTokens: 61_440,
        maxOutputTokens: 4_096,
      },
      capabilities: {
        modelGatewayCapability: MODEL_CAPABILITY,
        toolFacadeCapability: TOOL_CAPABILITY,
      },
      toolFacadeOrigin: TOOL_FACADE_ORIGIN,
      toolFacade: facade,
      governedEventSink: {
        execute: (_identityKey, event): Promise<"applied"> => {
          governedEvents.push(event);
          return Promise.resolve("applied");
        },
      },
      gatewayReadiness: {
        waitForObservedRequest: (): Promise<boolean> => Promise.resolve(true),
        verifyObserved: (): void => undefined,
        clear: (): void => undefined,
      },
      fetch,
      supervisor,
      authorityLifecycle,
    });

    const startResult = await withDeterministicReadinessTimers(
      () =>
        Promise.resolve(
          runtime.manager.start({
            runId: "run-1",
            treeBindingId: "a".repeat(64),
            authorityEnvelopeDigest: "b".repeat(64),
            taskRef: "issue-2254",
            workspaceRoot,
            adapterKind: "opencode-compatible",
            runtimeSource: "keiko-sidecar",
            modelSource: "keiko-model-gateway",
            requestedMode: "supervised-coding",
            effectiveMode: "supervised-coding",
            executablePath: executable,
            managedRoot: join(resourceRoot, "runtime/sidecars/opencode-compatible"),
            // Same loopback origin as `TOOL_FACADE_ORIGIN` (below) -- ADR-0043 D11-D14 (#3390):
            // production derives both from ONE loopback origin (productionOpenCodeActivation.ts).
            gatewayUrl: "http://127.0.0.1:4391/api/coding-sidecar/gateway",
            modelProfileId: "coding-safe-openai-compatible",
            args: ["--caller"],
            inheritedEnvAllowlist: [],
            shutdownTimeoutMs: 5,
            startTimeoutMs: 100,
            confinement: {
              platform: "darwin",
              arch: "arm64",
              backend: "macos-app-sandbox",
              releaseReceipt: `sha256:${"a".repeat(64)}`,
            },
          }),
        ),
      readinessPolled,
    );
    expect(startResult).toMatchObject({ ok: true });
    expect(readinessStatusReads).toBe(5);
    const sessionCreate = fetchMock.mock.calls.find(
      ([url, init]) => requestPath(url) === "/api/session" && init?.method === "POST",
    );
    expect(sessionCreate?.[1]?.body).toBe(
      JSON.stringify({ title: FIXED_SESSION_TITLE, location: { directory: workspaceRoot } }),
    );
    expect(new Headers(sessionCreate?.[1]?.headers).get("content-type")).toBe("application/json");
    let readinessPromptObserved = false;
    for (const [url, init] of fetchMock.mock.calls) {
      if (requestPath(url).endsWith("/prompt")) {
        expect(typeof init?.body).toBe("string");
        if (typeof init?.body === "string") {
          expect(init.body).not.toContain(FIXED_SESSION_TITLE);
          readinessPromptObserved ||= init.body.includes("runtime readiness handshake");
        }
      }
    }
    expect(readinessPromptObserved).toBe(true);
    // #2254: startup retains the authenticated stream for the post-ready supervisor. The SSE
    // payload is deliberately the exact nested message shape.
    expect(order).toEqual(["spawn"]);
    expect(sseCancellations).toEqual([]);
    expect(launch?.args).toEqual(["serve", "--hostname", "127.0.0.1", "--port", "0"]);
    const runRoot = join(stateBaseRoot, "run-1");
    expect(launch?.env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("true");
    expect(launch?.env.PATH).toBeUndefined();
    expect(launch?.env.HOME).not.toBe("/host/home");
    expect(launch?.env.JAVA_TOOL_OPTIONS).toBe(`'-Djava.io.tmpdir=${join(runRoot, "tmp")}'`);
    expect(launch?.env.OPENCODE_CONFIG_DIR).toBe(join(runRoot, "config", "opencode"));
    expect(
      fetchMock.mock.calls.some(([url]) => url instanceof URL && url.pathname === "/openapi.json"),
    ).toBe(true);
    expect(
      new Set([
        launch?.env.KEIKO_MODEL_GATEWAY_CAPABILITY,
        launch?.env.KEIKO_TOOL_FACADE_CAPABILITY,
        launch?.env.OPENCODE_SERVER_PASSWORD,
      ]),
    ).toHaveLength(3);
    // ADR-0043 D11-D14 (#3390): the spawned sidecar receives exactly one loopback origin for
    // model and tool traffic.
    expect(launch?.env.KEIKO_TOOL_FACADE_URL).toBeDefined();
    expect(launch?.env.KEIKO_MODEL_GATEWAY_URL).toBeDefined();
    expect(new URL(launch?.env.KEIKO_TOOL_FACADE_URL ?? "").origin).toBe(
      new URL(launch?.env.KEIKO_MODEL_GATEWAY_URL ?? "").origin,
    );
    // Windows does not implement POSIX permission bits; chmodSync cannot make these mode
    // assertions meaningful there. The state layout and secret-free contents remain covered on
    // every platform, while Unix hosts verify the intended 0700/0600 permissions.
    if (process.platform !== "win32") {
      for (const path of [
        runRoot,
        join(runRoot, "config"),
        join(runRoot, "config", "opencode"),
        join(runRoot, "config", "opencode", "plugins"),
        join(runRoot, "state"),
      ])
        expect(statSync(path).mode & 0o777).toBe(0o700);
      for (const path of [
        join(runRoot, "config", "opencode", "opencode.json"),
        ...materializedV2PluginPaths(runRoot),
      ])
        expect(statSync(path).mode & 0o777).toBe(0o600);
    }
    const files = [
      join(runRoot, "config", "opencode", "opencode.json"),
      ...materializedV2PluginPaths(runRoot),
    ]
      .map((path) => readFileSync(path, "utf8"))
      .join("\n");
    expect(files).not.toContain(MODEL_CAPABILITY);
    expect(files).not.toContain(TOOL_CAPABILITY);
    expect(files).not.toContain(launch?.env.OPENCODE_SERVER_PASSWORD ?? "");
    expect(files).not.toContain(FIXED_SESSION_TITLE);
    expect(JSON.stringify(governedEvents)).not.toContain(FIXED_SESSION_TITLE);
    expect(files).toContain("Bearer {env:KEIKO_MODEL_GATEWAY_CAPABILITY}");
    const materializedConfig = JSON.parse(
      readFileSync(join(runRoot, "config", "opencode", "opencode.json"), "utf8"),
    ) as {
      readonly providers: Readonly<Record<string, unknown>>;
      readonly compaction: Readonly<Record<string, unknown>>;
    };
    const materializedProvider = materializedConfig.providers["keiko-runtime"] as {
      readonly models: Readonly<
        Record<string, { readonly limit: Readonly<Record<string, number>> }>
      >;
    };
    expect(materializedProvider.models.coding?.limit).toEqual({
      context: 65_536,
      input: 61_440,
      output: 4_096,
    });
    expect(materializedConfig.compaction).toMatchObject({ auto: true });
    expect(typeof (materializedConfig.compaction.keep as { readonly tokens: unknown }).tokens).toBe(
      "number",
    );
    const paths = fetchMock.mock.calls.map(([url]) => requestPath(url));
    expect(paths.indexOf("/api/session")).toBeLessThan(paths.lastIndexOf("/api/session"));
    expect(paths.indexOf("/api/session/ses_1/message")).toBeGreaterThan(
      paths.indexOf("/api/session"),
    );
    // ADR-0043 D11-D14 (#3390): the bridge's public `url` is the SAME attested loopback origin
    // supplied at composition -- relocated from asserting a self-issued ephemeral listener port
    // (retired) to asserting the bridge never fabricates a second one of its own.
    expect(runtime.toolBridge.url).toBe(TOOL_FACADE_ORIGIN);
    await expect(
      runtime.toolBridge.handle({
        method: "POST",
        headers: new Headers({ authorization: `Bearer ${TOOL_CAPABILITY}` }),
        body: '{"action":"read"}',
      }),
    ).resolves.toEqual({
      status: 200,
      body: JSON.stringify({
        status: "completed",
        evidence: [],
        read: { text: "file contents", byteCount: 13, digest: "d".repeat(64) },
      }),
    });
    await expect(
      runtime.toolBridge.handle({
        method: "POST",
        headers: new Headers({ authorization: "Bearer wrong", origin: "http://evil.test" }),
        body: '{"action":"read"}',
      }),
    ).resolves.toMatchObject({ status: 403 });
    await expect(
      runtime.toolBridge.handle({
        method: "POST",
        headers: new Headers({ authorization: "Bearer wrong" }),
        body: '{"action":"read"}',
      }),
    ).resolves.toMatchObject({ status: 401 });
    expect(facade.execute).toHaveBeenCalledTimes(2);
    expect(facade.execute).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        body: '{"action":"permission-event","requestId":"keiko-readiness"}',
        capability: TOOL_CAPABILITY,
      }),
    );
    if (launch === undefined) throw new Error("expected the native launch request");
    const launchFrame = encodeLaunchPacket(launch, { executable, cwd: workspaceRoot });
    expect(launchFrame.includes(Buffer.from(providerKey))).toBe(false);
    expect(launchFrame.includes(Buffer.from("KEIKO_DEFAULT_API_KEY"))).toBe(false);
    expect(launchFrame.includes(Buffer.from("OPENAI_API_KEY"))).toBe(false);
    expect(launchFrame.includes(Buffer.from("OPENCODE_SERVER_PASSWORD"))).toBe(true);

    const stopping = runtime.manager.stop("run-1");
    await vi.waitFor(() => {
      expect(order).toContain("terminate");
    });
    // Disposal is deferred until the supervisor provides an authentic reap result.
    expect(() => {
      accessSync(runRoot, constants.F_OK);
    }).not.toThrow();
    expect(sseCancellations).toEqual([0]);
    expect(order.indexOf("sse-abort")).toBeLessThan(order.indexOf("terminate"));
    expect(scheduleWorkspacePatchCleanup).not.toHaveBeenCalled();
    releaseReap?.();
    await expect(stopping).resolves.toMatchObject({ ok: true });
    expect(scheduleWorkspacePatchCleanup).toHaveBeenCalledExactlyOnceWith(workspaceRoot, "run-1");
    expect(authorityOrder).toEqual(["revoke:run-1", "abort:run-1", "release:run-1"]);
    await expect(
      runtime.toolBridge.handle({
        method: "POST",
        headers: new Headers({ authorization: `Bearer ${TOOL_CAPABILITY}` }),
        body: '{"action":"read"}',
      }),
    ).resolves.toMatchObject({ status: 503 });
    expect(() => {
      accessSync(runRoot, constants.F_OK);
    }).toThrow();
  });
});

describe("private OpenCode run control", () => {
  const facade: CodingToolFacade = {
    execute: vi.fn(() =>
      Promise.resolve({
        status: "completed",
        evidence: [],
        read: { text: "fixture", byteCount: 7, digest: "f".repeat(64) },
      }),
    ) as CodingToolFacade["execute"],
  };

  it("keeps the configured request timeout after a slow OpenCode startup", async () => {
    const startupSignal = new AbortController();
    let steady = false;
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      if (!steady) return realTimeout(ms);
      // Deterministically model a 3 s response: a request allowed less time is already expired.
      return ms < 3_000 ? AbortSignal.abort() : new AbortController().signal;
    });
    try {
      const fixture = await startBridgeFixture(facade, undefined, {
        startTimeoutMs: 10_000,
        signal: startupSignal.signal,
        onSpawn: () => {
          now += 8_000;
        },
        observeRuntimeRequest: (_url, init): Promise<void> => {
          if (steady) init?.signal?.throwIfAborted();
          return Promise.resolve();
        },
      });
      try {
        now += 3_000;
        startupSignal.abort();
        steady = true;
        await expect(
          fixture.runtime.runPort.submitTask(FIXTURE_RUN_ID, "check workspace"),
        ).resolves.toBe(true);
      } finally {
        timeout.mockRestore();
        await fixture.stop();
      }
    } finally {
      timeout.mockRestore();
      clock.mockRestore();
    }
  });

  it("cancels the in-flight authenticated readiness request at the original startup cutoff", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation(() => new AbortController().signal);
    const observed = deferred<AbortSignal | null | undefined>();
    const response = deferred<undefined>();
    const starting = startBridgeFixture(facade, undefined, {
      startTimeoutMs: 100,
      onSpawn: () => {
        now += 90;
      },
      observeRuntimeRequest: async (url, init): Promise<void> => {
        if (requestPath(url) !== "/api/info" || !new Headers(init?.headers).has("authorization"))
          return;
        observed.resolve(init?.signal);
        await response.promise;
        init?.signal?.throwIfAborted();
      },
      expectedStart: { ok: false, failureCode: "start-timeout", retryable: true },
    });
    try {
      const signal = await Promise.race([observed.promise, starting.then(() => undefined)]);
      expect(signal).toBeInstanceOf(AbortSignal);
      now += 9;
      await vi.advanceTimersByTimeAsync(9);
      expect(signal?.aborted).toBe(false);
      now += 1;
      await vi.advanceTimersByTimeAsync(1);
      expect(signal?.aborted).toBe(true);
    } finally {
      response.resolve(undefined);
      try {
        const fixture = await starting;
        await fixture.stop();
      } finally {
        timeout.mockRestore();
        clock.mockRestore();
        vi.useRealTimers();
      }
    }
  });

  it("accepts an empty V2 active-session map after readiness interruption", async () => {
    const fixture = await startBridgeFixture(facade, undefined, {
      runControl: {
        promptBodies: [],
        abortSessions: [],
        statusResponses: [{}],
      },
    });
    await fixture.stop();
  });

  it("isolates the live startup challenge from user task submissions", async () => {
    const statusPhases: ReadinessChallengePhase[] = [];
    const runControl = {
      promptBodies: [],
      abortSessions: [],
      statusResponses: [],
      statusResponseForReadinessPhase: (phase: ReadinessChallengePhase): unknown => {
        statusPhases.push(phase);
        return phase === "aborted" ? {} : { ses_tool: { type: "busy" } };
      },
    };
    const fixture = await startBridgeFixture(facade, undefined, { runControl });
    expect(runControl.promptBodies).toEqual([]);
    expect(runControl.abortSessions).toEqual([]);
    expect(statusPhases.at(-1)).toBe("aborted");
    expect(fixture.runtime.manager.health()).toMatchObject({
      status: "ready",
      activeRunId: FIXTURE_RUN_ID,
    });
    await fixture.stop();
  });

  it("syncs once for a non-fixed live control without identity catch-up or failure", async () => {
    const historyCalls: Readonly<Record<string, number>>[] = [];
    const fixture = await startBridgeFixture(facade, undefined, {
      sseFrame:
        'data: {"id":"evt_live_only","type":"session.execution.started","data":{"sessionID":"ses_other"}}\n\n',
      historyCalls,
    });
    try {
      expect(historyCalls).toEqual([{}, {}]);
    } finally {
      await fixture.stop();
    }
  });

  it("signals a question re-list when the event stream reconnects, once per reopened stream", async () => {
    const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
    const questionObservations: string[] = [];
    const fixture = await startBridgeFixture(facade, undefined, {
      onSseStart: (controller): void => {
        streams.push(controller);
      },
      questionObservations,
    });
    try {
      // The first stream has no gap behind it, so it signals nothing on its own.
      expect(questionObservations).toEqual([]);
      streams[0]?.close();
      await vi.waitFor(() => {
        expect(streams).toHaveLength(2);
      });
      // A form created while nobody listened has no frame to follow: the reopened stream asks for a re-list.
      await vi.waitFor(() => {
        expect(questionObservations).toEqual(["stream-reopened-2"]);
      });
    } finally {
      await fixture.stop();
    }
  });

  it("reuses the fixed V2 session when the event stream reconnects", async () => {
    const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
    const sessionCreateCalls: string[] = [];
    const activityLog = createBufferedServerLogSink();
    const fixture = await startBridgeFixture(facade, undefined, {
      onSseStart: (controller): void => {
        streams.push(controller);
      },
      sessionCreateCalls,
      activityLog,
    });
    try {
      expect(sessionCreateCalls).toEqual(["ses_tool"]);
      streams[0]?.close();
      await vi.waitFor(() => {
        expect(streams).toHaveLength(2);
      });
      expect(sessionCreateCalls).toEqual(["ses_tool"]);
      expect(fixture.runtime.manager.health()).toMatchObject({ status: "ready" });
      const bindings = activityLog.events
        .filter((event) => event.op === "coding-runtime.sidecar-session.bound")
        .map((event) =>
          expectActivityLogProof(
            "coding-runtime.sidecar-session.bound.emitted-line",
            formatActivityLogProofLine(event),
          ),
        );
      expect(bindings).toMatchObject([
        {
          correlationId: FIXTURE_RUN_ID,
          binding: "created",
          streamCount: 1,
          sessionId: "ses_tool",
        },
        { correlationId: FIXTURE_RUN_ID, binding: "reused", streamCount: 2, sessionId: "ses_tool" },
      ]);
    } finally {
      await fixture.stop();
    }
  });

  // PR #3876 review: OpenCode 2.0.10 persists a streamed text or reasoning part only empty and
  // complete, so the live timeline is fed from the event stream's ephemeral delta events through the
  // history projection, and the events the coalescing pump folds into one read are counted on the
  // projection's line. These run the production wiring end to end: the SSE stream, the pump, the
  // projection, the adapter and the safe activity feed.
  describe("a streamed answer the history holds empty", () => {
    const encoder = new TextEncoder();
    let eventNumber = 0;
    const frame = (type: string, data: Readonly<Record<string, unknown>> = {}): Uint8Array => {
      eventNumber += 1;
      const event = {
        id: `evt_live_${String(eventNumber)}`,
        type,
        data: { sessionID: "ses_tool", assistantMessageID: "msg_assistant", ordinal: 0, ...data },
      };
      return encoder.encode(`data: ${JSON.stringify(event)}\n\n`);
    };
    // The history endpoint lists newest first.
    const assistantHistory = (
      content: readonly Record<string, unknown>[],
    ): readonly Readonly<Record<string, unknown>>[] =>
      [
        { id: "msg_user", type: "user", time: { created: 1 }, text: "Task" },
        { id: "msg_assistant", type: "assistant", time: { created: 2 }, content },
      ].reverse();
    const grown = (
      signals: readonly CodingSafeActivitySignal[],
      kind: "text" | "reasoning",
    ): string[] =>
      signals.flatMap((signal) =>
        signal.kind === kind && signal.messageId === "msg_assistant" ? [signal.text] : [],
      );
    const settled = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve));
    const activityFeed = (
      ingested: CodingSafeActivitySignal[],
    ): NonNullable<StartBridgeControl["safeActivity"]> => ({
      arm: vi.fn(),
      clear: vi.fn(),
      ingest: (signal): boolean => {
        ingested.push(signal);
        return true;
      },
      recordDrops: vi.fn(),
      settleTool: vi.fn(),
    });
    const projectionLines = (
      sink: ReturnType<typeof createBufferedServerLogSink>,
    ): Record<string, unknown>[] =>
      sink.events
        .filter((event) => event.op === "coding-runtime.history-projection")
        .map((event) =>
          expectActivityLogProof(
            "coding-runtime.history-projection.emitted-line",
            formatActivityLogProofLine(event),
          ),
        );
    const mergedTotal = (sink: ReturnType<typeof createBufferedServerLogSink>): number =>
      projectionLines(sink).reduce(
        (sum, line) =>
          sum + (typeof line.mergedEventCount === "number" ? line.mergedEventCount : 0),
        0,
      );

    it("shows reasoning and the answer as the event stream delivers them, and nothing twice once the history completes", async () => {
      const ingested: CodingSafeActivitySignal[] = [];
      const historyCalls: Readonly<Record<string, number>>[] = [];
      const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
      const activityLog = createBufferedServerLogSink();
      let content: readonly Record<string, unknown>[] = [
        { type: "reasoning", text: "" },
        { type: "text", text: "" },
      ];
      const fixture = await startBridgeFixture(facade, undefined, {
        activityLog,
        historyCalls,
        onSseStart: (controller): void => {
          streams.push(controller);
        },
        safeActivity: activityFeed(ingested),
        historyResponseFactory: () => Promise.resolve(v2Envelope(assistantHistory(content))),
      });
      try {
        const stream = streams[0];
        if (stream === undefined) throw new Error("expected the event stream");
        stream.enqueue(frame("session.reasoning.started"));
        stream.enqueue(frame("session.reasoning.delta", { delta: "Let me " }));
        stream.enqueue(frame("session.reasoning.delta", { delta: "think." }));
        await vi.waitFor(() => {
          expect(grown(ingested, "reasoning").join("")).toBe("Let me think.");
        });
        stream.enqueue(frame("session.text.started"));
        stream.enqueue(frame("session.text.delta", { delta: "It is " }));
        stream.enqueue(frame("session.text.delta", { delta: "42." }));
        await vi.waitFor(() => {
          expect(grown(ingested, "text").join("")).toBe("It is 42.");
        });

        // The runtime ends the parts: the history shows them complete.
        content = [
          { type: "reasoning", text: "Let me think." },
          { type: "text", text: "It is 42." },
        ];
        const reads = historyCalls.length;
        stream.enqueue(frame("session.text.ended", { text: "It is 42." }));
        await vi.waitFor(() => {
          expect(historyCalls.length).toBeGreaterThan(reads);
        });
        stream.enqueue(frame("session.step.ended"));
        await vi.waitFor(() => {
          expect(historyCalls.length).toBeGreaterThan(reads + 1);
        });
        await settled();

        expect(grown(ingested, "reasoning").join("")).toBe("Let me think.");
        expect(grown(ingested, "text").join("")).toBe("It is 42.");
        // The words travelled as four live deltas; the lines, which count since the previous line,
        // say how many and that none was lost.
        const lines = projectionLines(activityLog);
        const counted = (field: "liveDeltaCount" | "liveDroppedCount"): number =>
          lines.reduce((sum, line) => sum + (typeof line[field] === "number" ? line[field] : 0), 0);
        expect(counted("liveDeltaCount")).toBe(4);
        expect(counted("liveDroppedCount")).toBe(0);
        expect(lines.every((line) => line.correlationId === FIXTURE_RUN_ID)).toBe(true);
        expect(JSON.stringify(lines)).not.toContain("think");
      } finally {
        await fixture.stop();
      }
    });

    it("stops extending a part when the event stream is replaced and takes the rest from the history", async () => {
      const ingested: CodingSafeActivitySignal[] = [];
      const historyCalls: Readonly<Record<string, number>>[] = [];
      const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
      let content: readonly Record<string, unknown>[] = [{ type: "reasoning", text: "" }];
      const fixture = await startBridgeFixture(facade, undefined, {
        historyCalls,
        onSseStart: (controller): void => {
          streams.push(controller);
        },
        safeActivity: activityFeed(ingested),
        historyResponseFactory: () => Promise.resolve(v2Envelope(assistantHistory(content))),
      });
      try {
        streams[0]?.enqueue(frame("session.reasoning.started"));
        streams[0]?.enqueue(frame("session.reasoning.delta", { delta: "Hel" }));
        await vi.waitFor(() => {
          expect(grown(ingested, "reasoning")).toEqual(["Hel"]);
        });

        const readsBeforeReplacement = historyCalls.length;
        streams[0]?.close();
        await vi.waitFor(() => {
          expect(streams).toHaveLength(2);
        });
        // Events the replaced stream missed are gone: this delta cannot extend the part.
        streams[1]?.enqueue(frame("session.reasoning.delta", { delta: "lo wor" }));
        streams[1]?.enqueue(frame("session.step.started"));
        // The reconnect's own read, then the one this event asks for: the second read has started, so
        // it read the history while the part was still empty.
        await vi.waitFor(() => {
          expect(historyCalls.length).toBeGreaterThanOrEqual(readsBeforeReplacement + 2);
        });
        content = [{ type: "reasoning", text: "Hello world" }];
        streams[1]?.enqueue(frame("session.step.ended"));
        await vi.waitFor(() => {
          expect(grown(ingested, "reasoning").join("")).toBe("Hello world");
        });

        expect(grown(ingested, "reasoning")).toEqual(["Hel", "lo world"]);
      } finally {
        await fixture.stop();
      }
    });

    it("counts the events merged into one history read on the projection's line", async () => {
      const ingested: CodingSafeActivitySignal[] = [];
      const historyCalls: Readonly<Record<string, number>>[] = [];
      const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
      const activityLog = createBufferedServerLogSink();
      let content: readonly Record<string, unknown>[] = [{ type: "text", text: "" }];
      let hold = false;
      let release: ((response: Response) => void) | undefined;
      const fixture = await startBridgeFixture(facade, undefined, {
        activityLog,
        historyCalls,
        onSseStart: (controller): void => {
          streams.push(controller);
        },
        safeActivity: activityFeed(ingested),
        historyResponseFactory: () =>
          hold
            ? new Promise<Response>((resolve) => {
                release = resolve;
              })
            : Promise.resolve(v2Envelope(assistantHistory(content))),
      });
      try {
        const stream = streams[0];
        if (stream === undefined) throw new Error("expected the event stream");
        const mergedBefore = mergedTotal(activityLog);
        const reads = historyCalls.length;

        // One event asks for a read, which waits; ten more arrive meanwhile.
        hold = true;
        stream.enqueue(frame("session.step.started"));
        await vi.waitFor(() => {
          expect(historyCalls).toHaveLength(reads + 1);
        });
        for (let sent = 0; sent < 10; sent += 1) stream.enqueue(frame("session.step.streamed"));
        await settled();

        // The history changes, so the read in flight writes the projection's line.
        hold = false;
        content = [{ type: "text", text: "Hello" }];
        release?.(v2Envelope(assistantHistory(content)));
        await vi.waitFor(() => {
          expect(historyCalls).toHaveLength(reads + 2);
        });
        await vi.waitFor(() => {
          expect(grown(ingested, "text")).toEqual(["Hello"]);
        });

        // Of the ten, one asked for the next read; the other nine were covered by it.
        expect(mergedTotal(activityLog) - mergedBefore).toBe(9);
        expect(projectionLines(activityLog).at(-1)).toMatchObject({ mergedEventCount: 9 });
      } finally {
        await fixture.stop();
      }
    });
  });

  it("observes live fixed-session question frames and ignores foreign or unbound ones", async () => {
    const questionObservations: string[] = [];
    const fixture = await startBridgeFixture(facade, undefined, {
      sseFrame: [
        'data: {"id":"evt_q1","type":"form.created","data":{"form":{"id":"frm_1","sessionID":"ses_tool"}}}\n\n',
        'data: {"id":"evt_q2","type":"form.created","data":{"form":{"id":"frm_2","sessionID":"ses_tool"}}}\n\n',
        'data: {"id":"evt_q3","type":"form.created","data":{"form":{"id":"frm_3","sessionID":"ses_other"}}}\n\n',
        'data: {"id":"evt_q4","type":"form.created","data":{}}\n\n',
      ].join(""),
      questionObservations,
    });
    try {
      await vi.waitFor(() => {
        expect(questionObservations.length).toBeGreaterThanOrEqual(2);
      });
      // Foreign-session and session-unbound frames observe nothing; dedupe is the consumer's job.
      expect(questionObservations).toEqual(["evt_q1", "evt_q2"]);
    } finally {
      await fixture.stop();
    }
  });

  // #4271: a subagent's question is the run's too. Its live frame signals the Workbench once the run's
  // session tree proves the session a child of the run; an unproven or foreign session still signals
  // nothing (the pin above).
  it("observes a proven child session's live question frame and no unproven session's", async () => {
    const questionObservations: string[] = [];
    const childSessions: Record<string, unknown>[] = [];
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const fixture = await startBridgeFixture(facade, undefined, {
      childSessions,
      questionObservations,
      onSseStart: (controller) => {
        stream = controller;
      },
    });
    try {
      const workspaceRoot = fixture.preparation.env.KEIKO_CODING_WORKSPACE_ROOT ?? "";
      childSessions.push(
        { id: "ses_child", parentID: "ses_tool", location: { directory: workspaceRoot } },
        { id: "ses_elsewhere", parentID: "ses_tool", location: { directory: "/elsewhere" } },
        { id: "ses_foreign", location: { directory: workspaceRoot } },
      );
      await vi.waitFor(() => {
        expect(stream).toBeDefined();
      });
      const frame = (id: string, sessionID: string): Uint8Array =>
        new TextEncoder().encode(
          `data: {"id":"${id}","type":"form.created","data":{"form":{"id":"frm_${id}","sessionID":"${sessionID}"}}}\n\n`,
        );
      stream?.enqueue(frame("evt_elsewhere", "ses_elsewhere"));
      stream?.enqueue(frame("evt_foreign", "ses_foreign"));
      stream?.enqueue(frame("evt_unknown", "ses_unknown"));
      stream?.enqueue(frame("evt_child", "ses_child"));
      await vi.waitFor(() => {
        expect(questionObservations).toContain("evt_child");
      });
      expect(questionObservations).toEqual(["evt_child"]);
    } finally {
      await fixture.stop();
    }
  });

  // The ask as the generated V2 plugin sends it for one keiko_verification call (#3612). A file edit
  // asks no one: its change review is its one approval (ADR-0124 D6).
  const governedAsk = (callId: string): Promise<Record<string, unknown>> =>
    capturedGeneratedV2Ask({
      runId: FIXTURE_RUN_ID,
      sessionId: "ses_tool",
      callId,
      tool: "keiko_verification",
      args: { verifierId: "test", targetPath: "" },
    });
  const settlementRecorder = (): {
    readonly safeActivity: NonNullable<StartBridgeControl["safeActivity"]>;
    readonly settlements: Parameters<
      NonNullable<StartBridgeControl["safeActivity"]>["settleTool"]
    >[0][];
  } => {
    const settlements: Parameters<
      NonNullable<StartBridgeControl["safeActivity"]>["settleTool"]
    >[0][] = [];
    return {
      settlements,
      safeActivity: {
        arm: vi.fn(),
        clear: vi.fn(),
        ingest: () => true,
        recordDrops: vi.fn(),
        settleTool: (settlement): void => {
          settlements.push(settlement);
        },
      },
    };
  };
  const permissionRequested = async (
    runtimeEvents: readonly CodingWorkbenchRuntimeEvent[],
  ): Promise<string> => {
    await vi.waitFor(() => {
      expect(runtimeEvents.some((event) => event.kind === "permission-requested")).toBe(true);
    });
    const event = runtimeEvents.find((candidate) => candidate.kind === "permission-requested");
    const permission = event?.permissionRequest;
    if (permission === undefined || Array.isArray(permission)) {
      throw new Error("expected public permission request");
    }
    return permission.requestId;
  };

  it("closes a pending human permission without starting a delegate or retaining authority", async () => {
    const runtimeEvents: CodingWorkbenchRuntimeEvent[] = [];
    const delegate = vi.fn((): Promise<unknown> => Promise.resolve({ outcome: "completed" }));
    const realFacade = createCodingToolFacade({
      authority: { admit: () => ({ ok: true, mutationGuard: { check: (): true => true } }) },
      delegate: { execute: delegate },
    });
    const onRelease = vi.fn();
    const fixture = await startBridgeFixture(realFacade, undefined, {
      mode: "governed-assist",
      runtimeEvents,
      onRelease,
    });
    try {
      const decision = fixture.runtime.toolBridge.handle({
        method: "POST",
        headers: new Headers({ authorization: `Bearer ${TOOL_CAPABILITY}` }),
        body: JSON.stringify(await governedAsk("call_pending_close")),
      });
      await permissionRequested(runtimeEvents);
      expect(await fixture.runtime.manager.stop(FIXTURE_RUN_ID)).toEqual({
        ok: true,
        status: "stopped",
      });
      expect(await decision).toMatchObject({ status: 403, rejection: "approval-cancelled" });
      expect(delegate).not.toHaveBeenCalled();
      expect(onRelease).toHaveBeenCalledOnce();
    } finally {
      await fixture.stop();
    }
  });

  it("aliases live permission ids and resolves only the run-owned upstream request", async () => {
    const runtimeEvents: CodingWorkbenchRuntimeEvent[] = [];
    const permissionRequests: {
      readonly method: string;
      readonly path: string;
      readonly body?: string;
    }[] = [];
    const ask = await governedAsk("call_1");
    const upstreamPermission = ask.properties as { readonly id: string };
    const recorder = settlementRecorder();
    const fixture = await startBridgeFixture(facade, undefined, {
      mode: "governed-assist",
      runtimeEvents,
      safeActivity: recorder.safeActivity,
      runControl: {
        promptBodies: [],
        abortSessions: [],
        statusResponses: [],
        permissionResponses: [[upstreamPermission]],
        permissionRequests,
      },
    });
    try {
      const decision = fixture.runtime.toolBridge.handle({
        method: "POST",
        headers: new Headers({ authorization: `Bearer ${TOOL_CAPABILITY}` }),
        body: JSON.stringify(ask),
      });
      const requestId = await permissionRequested(runtimeEvents);
      expect(requestId).toMatch(/^permission-[0-9]+$/u);
      expect(requestId).not.toBe(upstreamPermission.id);
      await expect(
        fixture.runtime.runPort.replyPermission(FIXTURE_RUN_ID, upstreamPermission.id, "reject"),
      ).resolves.toBe(false);
      expect(permissionRequests).toEqual([]);
      await expect(
        fixture.runtime.runPort.replyPermission(FIXTURE_RUN_ID, requestId, "reject"),
      ).resolves.toBe(true);
      // #3610: the refusal names the human decision, so the route never logs it as an origin refusal.
      // Owner decision 2026-09-26 (ADR-0124 D6): a denial rejects only this step, so the call answers
      // 409 with its own result, which the plugin hands to the model in place of the call.
      const denied = await decision;
      expect(denied).toMatchObject({ status: 409, rejection: "approval-denied" });
      expect(JSON.parse(denied.body)).toEqual({
        status: "denied",
        evidence: [],
        guidance: expect.stringContaining("The user declined this step") as string,
      });
      expect(permissionRequests).toEqual([]);
      // #3612: the refused call is settled with the human's verdict, never left to OpenCode's
      // generic failure that read "Failed" for a denial.
      expect(recorder.settlements).toEqual([
        {
          actionId: "ses_tool:call_1",
          state: "denied",
          occurredAt: expect.any(String) as string,
          // The row names Keiko as the origin and the person's own decline as its cause.
          presentation: { failureOrigin: "keiko-refused", refusalCause: "approval-declined" },
        },
      ]);
    } finally {
      await fixture.stop();
    }
  });

  it("settles an ask whose caller went away as cancelled (#3612)", async () => {
    const runtimeEvents: CodingWorkbenchRuntimeEvent[] = [];
    const recorder = settlementRecorder();
    const fixture = await startBridgeFixture(facade, undefined, {
      mode: "governed-assist",
      runtimeEvents,
      safeActivity: recorder.safeActivity,
      runControl: { promptBodies: [], abortSessions: [], statusResponses: [] },
    });
    try {
      const caller = new AbortController();
      const decision = fixture.runtime.toolBridge.handle({
        method: "POST",
        headers: new Headers({ authorization: `Bearer ${TOOL_CAPABILITY}` }),
        body: JSON.stringify(await governedAsk("call_gone")),
        signal: caller.signal,
      });
      const requestId = await permissionRequested(runtimeEvents);
      const event = runtimeEvents.find((entry) => entry.kind === "permission-requested");
      const request = event?.permissionRequest;
      if (request === undefined || Array.isArray(request))
        throw new Error("Missing manager request");
      expect(request.requestId).toBe(requestId);
      const lifetime = approvalRequestSignal(request);
      expect(lifetime?.aborted).toBe(false);
      // The public fields have no power to recreate the server's request lifetime.
      expect(approvalRequestSignal({ ...request })).toBeUndefined();
      caller.abort();
      expect(lifetime?.aborted).toBe(true);
      await expect(decision).resolves.toMatchObject({
        status: 403,
        rejection: "approval-cancelled",
      });
      expect(recorder.settlements).toEqual([
        {
          actionId: "ses_tool:call_gone",
          state: "cancelled",
          occurredAt: expect.any(String) as string,
        },
      ]);
    } finally {
      await fixture.stop();
    }
  });

  // ADR-0124 D6: an ask nobody decided in time ends like a denial — the call answers with its own
  // result, so the model goes on without the step instead of reading a bare refusal.
  it("answers an expired ask with the call's own result", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const runtimeEvents: CodingWorkbenchRuntimeEvent[] = [];
    const recorder = settlementRecorder();
    const fixture = await startBridgeFixture(facade, undefined, {
      mode: "governed-assist",
      runtimeEvents,
      safeActivity: recorder.safeActivity,
      runControl: { promptBodies: [], abortSessions: [], statusResponses: [] },
    });
    try {
      const decision = fixture.runtime.toolBridge.handle({
        method: "POST",
        headers: new Headers({ authorization: `Bearer ${TOOL_CAPABILITY}` }),
        body: JSON.stringify(await governedAsk("call_expired")),
      });
      await permissionRequested(runtimeEvents);
      await vi.advanceTimersByTimeAsync(GOVERNED_TOOL_HUMAN_DECISION_WAIT_MS);
      const expired = await decision;
      expect(expired).toMatchObject({ status: 409, rejection: "approval-expired" });
      expect(JSON.parse(expired.body)).toEqual({
        status: "cancelled",
        evidence: [],
        guidance: expect.stringContaining("Nobody decided this approval in time") as string,
      });
      expect(recorder.settlements).toEqual([
        {
          actionId: "ses_tool:call_expired",
          state: "cancelled",
          occurredAt: expect.any(String) as string,
          presentation: { failureOrigin: "keiko-refused", refusalCause: "approval-expired" },
        },
      ]);
    } finally {
      vi.useRealTimers();
      await fixture.stop();
    }
  });

  type NativeReply = "permission" | "answer" | "reject" | "dismiss";

  function sendNativeReply(
    port: OpenCodeRuntimeComposition["runPort"],
    action: NativeReply,
    requestId: string,
  ): Promise<unknown> {
    switch (action) {
      case "permission":
        return port.replyPermission(FIXTURE_RUN_ID, requestId, "once");
      case "answer":
        return port.answerQuestion(FIXTURE_RUN_ID, "que_fixed", [["Yes"]]);
      case "reject":
        return port.rejectQuestion(FIXTURE_RUN_ID, "que_fixed");
      case "dismiss":
        return port.listQuestions(FIXTURE_RUN_ID);
    }
  }

  // Stop while the real client awaits either the list or the mutation. A late successful
  // response intentionally ignores cancellation so the ownership check must stand on its own.
  it.each([
    ["permission", "GET", "stop"],
    ["permission", "POST", "stop"],
    ["permission", "GET", "interrupt"],
    ["permission", "POST", "interrupt"],
    ["answer", "GET", "interrupt"],
    ["answer", "POST", "interrupt"],
    ["reject", "GET", "stop"],
    ["reject", "DELETE", "stop"],
    ["dismiss", "GET", "stop"],
    ["dismiss", "DELETE", "stop"],
    ["permission", "POST", "aborted fetch"],
    ["answer", "POST", "aborted fetch"],
    ["reject", "DELETE", "aborted fetch"],
    ["dismiss", "DELETE", "aborted fetch"],
  ] as const)("closes %s during %s on %s", async (action, stage, ending) => {
    const upstream = (await governedAsk("call_native")).properties as { readonly id: string };
    const requestId = projectOpenCodePermissionRequestId(upstream.id);
    if (requestId === undefined) throw new Error("expected a projectable permission id");
    const form = {
      id: "frm_fixed",
      sessionID: "ses_tool",
      title: "Choice",
      fields: [{ key: "choice", type: action === "dismiss" ? "date" : "boolean" }],
    };
    const methods: string[] = [];
    const entered = deferred<AbortSignal | null | undefined>();
    const release = deferred<undefined>();
    const fixture = await startBridgeFixture(facade, undefined, {
      mode: "governed-assist",
      runControl: {
        promptBodies: [],
        abortSessions: [],
        statusResponses: [{}],
        permissionResponses: [[upstream]],
        questionResponses: [[form]],
      },
      observeRuntimeRequest: async (url, init) => {
        const path = requestPath(url);
        if (!path.includes("/permission/") && !path.includes("/form")) return;
        const method = init?.method ?? "GET";
        methods.push(method);
        if (method !== stage) return;
        entered.resolve(init?.signal);
        await release.promise;
        if (ending === "aborted fetch") init?.signal?.throwIfAborted();
      },
    });
    try {
      const port = fixture.runtime.runPort;
      const reply = sendNativeReply(port, action, requestId);
      const signal = await Promise.race([entered.promise, reply.then(() => undefined)]);
      if (ending === "interrupt") await port.abortTask(FIXTURE_RUN_ID);
      else await fixture.stop();
      release.resolve(undefined);
      await expect(reply).resolves.toEqual(action === "dismiss" ? [] : false);
      expect(methods).toEqual(stage === "GET" ? ["GET"] : ["GET", stage]);
      expect(signal?.aborted).toBe(true);
      if (ending === "interrupt") {
        await expect(port.listQuestions(FIXTURE_RUN_ID)).resolves.toMatchObject([
          { id: "que_fixed" },
        ]);
      }
    } finally {
      release.resolve(undefined);
      await fixture.stop();
    }
  });

  // Owner decision 2026-09-26 (ADR-0124 D6): a denied native OpenCode ask is rejected with the
  // human's feedback, which OpenCode 2.0.10 hands to the model as the correction for that one call,
  // so its loop goes on; a bare reject would end the turn.
  it("rejects a native ask with the denial's feedback so the runtime goes on", async () => {
    const permissionRequests: {
      readonly method: string;
      readonly path: string;
      readonly body?: string;
    }[] = [];
    const upstream = (await governedAsk("call_native")).properties as { readonly id: string };
    const requestId = projectOpenCodePermissionRequestId(upstream.id);
    if (requestId === undefined) throw new Error("expected a projectable permission id");
    const fixture = await startBridgeFixture(facade, undefined, {
      mode: "governed-assist",
      runtimeEvents: [],
      runControl: {
        promptBodies: [],
        abortSessions: [],
        statusResponses: [],
        permissionResponses: [[upstream]],
        permissionRequests,
      },
    });
    try {
      await expect(
        fixture.runtime.runPort.replyPermission(FIXTURE_RUN_ID, requestId, "reject"),
      ).resolves.toBe(true);
      expect(permissionRequests).toHaveLength(1);
      expect(permissionRequests[0]?.path).toBe(
        `/api/session/ses_tool/permission/${upstream.id}/reply`,
      );
      expect(JSON.parse(permissionRequests[0]?.body ?? "{}")).toEqual({
        decision: "reject",
        message: expect.stringContaining("The user declined this step") as string,
      });
    } finally {
      await fixture.stop();
    }
  });

  it("resolves live context after OpenCode synchronizes the turn baseline", async () => {
    const enteredHistory = deferred<undefined>();
    const history = deferred<Response>();
    const promptBodies: string[] = [];
    let holdHistory = false;
    const fixture = await startBridgeFixture(facade, undefined, {
      runControl: { promptBodies, abortSessions: [], statusResponses: [] },
      historyResponseFactory: () => {
        if (!holdHistory) return Promise.resolve(v2Envelope([]));
        holdHistory = false;
        enteredHistory.resolve(undefined);
        return history.promise;
      },
    });
    const intent = "Check inventory changes";
    let enabled = true;
    const context = vi.fn(() => (enabled ? "Use blue inventory badges" : undefined));
    try {
      holdHistory = true;
      const submitted = fixture.runtime.runPort.submitTask(FIXTURE_RUN_ID, intent, context);
      await Promise.race([
        enteredHistory.promise,
        submitted.then(() => {
          throw new Error("Expected the native turn to wait for its baseline");
        }),
      ]);
      expect(context).not.toHaveBeenCalled();
      expect(promptBodies).toHaveLength(0);
      enabled = false;
      history.resolve(v2Envelope([]));

      await expect(submitted).resolves.toBe(true);
      expect(parsedBodies(promptBodies)).toEqual([turnPrompt({ text: intent })]);
      expect(context).toHaveBeenCalledOnce();
    } finally {
      history.resolve(v2Envelope([]));
      await fixture.stop();
    }
  });

  it("accepts status omission only when causal terminal history exists", async () => {
    const prompt = "SENTINEL_PRIVATE_RUN_PROMPT";
    const initialContext = "SENTINEL_UNTRUSTED_ISSUE_CONTEXT";
    const activityLog = createBufferedServerLogSink();
    const governedEvents: OpenCodeReconciliationEvent[] = [];
    let history: readonly Readonly<Record<string, unknown>>[] = completedTurnHistory().slice(0, 1);
    const runControl = {
      promptBodies: [] as string[],
      abortSessions: [] as string[],
      statusResponses: [{}, {}] as unknown[],
    };
    let runRoot = "";
    const fixture = await startBridgeFixture(facade, undefined, {
      governedEvents,
      runControl,
      activityLog,
      historyResponseFactory: () => Promise.resolve(v2Envelope(history.slice().reverse())),
      afterStart: (_runtime, root): void => {
        runRoot = root;
      },
    });

    await expect(fixture.runtime.runPort.submitTask("unknown-run", prompt)).resolves.toBe(false);
    await expect(
      fixture.runtime.runPort.submitTask(FIXTURE_RUN_ID, prompt, initialContext),
    ).resolves.toBe(true);
    history = completedTurnHistory();
    const terminalWait = new AbortController();
    const terminalDeadline = setTimeout(() => {
      terminalWait.abort();
    }, 2_000);
    await expect(
      fixture.runtime.runPort.waitForTerminal(FIXTURE_RUN_ID, terminalWait.signal),
    ).resolves.toBe(true);
    clearTimeout(terminalDeadline);
    expect(runControl.statusResponses).toEqual([{}]);
    await expect(fixture.runtime.runPort.abortTask(FIXTURE_RUN_ID)).resolves.toBe(true);
    expect(runControl.abortSessions).toEqual(["ses_tool"]);
    expect(parsedBodies(runControl.promptBodies)).toEqual([
      turnPrompt({
        text: `${initialContext}\n\n${prompt}`,
        metadata: {
          keikoContextPresentationV1: {
            displayText: prompt,
            hiddenContextSha256: createHash("sha256").update(initialContext).digest("hex"),
          },
        },
      }),
    ]);

    const aborted = new AbortController();
    aborted.abort();
    await expect(
      fixture.runtime.runPort.waitForTerminal(FIXTURE_RUN_ID, aborted.signal),
    ).resolves.toBe(false);
    const retained = [
      JSON.stringify(governedEvents),
      readFileSync(join(runRoot, "config", "opencode", "opencode.json"), "utf8"),
      ...materializedV2PluginPaths(runRoot).map((path) => readFileSync(path, "utf8")),
    ].join("\n");
    expect(retained).not.toContain(prompt);
    expect(retained).not.toContain(initialContext);
    const presentation = activityLog.events.find(
      (event) => event.extra?.event === "context-presented",
    );
    if (presentation === undefined) throw new Error("Missing context presentation");
    const line = formatActivityLogProofLine(presentation);
    expect(JSON.parse(line)).toMatchObject({
      op: "coding-runtime.history",
      correlationId: FIXTURE_RUN_ID,
      event: "context-presented",
      runId: FIXTURE_RUN_ID,
      messageCount: 1,
    });
    expect(line).not.toContain(initialContext);
    expect(line).not.toContain(prompt);

    await fixture.stop();
    await expect(fixture.runtime.runPort.submitTask(FIXTURE_RUN_ID, "after stop")).resolves.toBe(
      false,
    );
    await expect(fixture.runtime.runPort.abortTask(FIXTURE_RUN_ID)).resolves.toBe(false);
  });

  it.each([
    ["succeeded", true],
    ["failed", false],
  ] as const)(
    "settles a scheduled answer from its actual %s outcome",
    async (_outcome, success) => {
      const wake = {
        id: "msg_wake",
        type: "synthetic",
        metadata: { source: "automation", automation: { id: "aut_1" } },
        time: { created: 1 },
        text: "PRIVATE_SCHEDULE",
      };
      let rows: readonly Readonly<Record<string, unknown>>[] = [];
      const diagnostics = persistedDiagnostics();
      const fixture = await startBridgeFixture(facade, undefined, {
        runControl: { promptBodies: [], abortSessions: [], statusResponses: [{}] },
        diagnostics: diagnostics.sink,
        historyResponseFactory: () => Promise.resolve(v2Envelope(rows.slice().reverse())),
      });
      try {
        // Only the monitor is under test here. The real-binary wake covers dispatch and restart.
        const port = fixture.runtime.runPort;
        await expect(port.submitTask(FIXTURE_RUN_ID, "arm the monitor")).resolves.toBe(true);
        const turn = success ? completedTurnHistory() : failedTurnHistory();
        rows = [wake, ...turn.slice(1)];
        await expect(
          port.waitForTerminal(FIXTURE_RUN_ID, AbortSignal.timeout(2_000)),
        ).resolves.toBe(success);
        const persisted = diagnostics.read();
        expect(persisted).not.toMatch(
          /PRIVATE_SCHEDULE|SENTINEL_PROVIDER_DETAIL|parent-message-missing/u,
        );
        if (!success)
          expect(expectPersistedDiagnostic(persisted, "opencode.turn")).toMatchObject({
            diagnosticSummary: "runtime-turn-failed",
          });
      } finally {
        await fixture.stop();
      }
    },
  );

  it("records a body-free diagnostic when a submitted turn terminates as failed", async () => {
    const records: Parameters<ServerDiagnosticSink["record"]>[0][] = [];
    let history: readonly Readonly<Record<string, unknown>>[] = completedTurnHistory().slice(0, 1);
    const runControl = {
      promptBodies: [] as string[],
      abortSessions: [] as string[],
      statusResponses: [{}] as unknown[],
    };
    const fixture = await startBridgeFixture(facade, undefined, {
      runControl,
      diagnostics: {
        record: (record): void => {
          records.push(record);
        },
      },
      historyResponseFactory: () => Promise.resolve(v2Envelope(history.slice().reverse())),
    });
    try {
      await expect(
        fixture.runtime.runPort.submitTask(FIXTURE_RUN_ID, "bounded failing task"),
      ).resolves.toBe(true);
      history = failedTurnHistory();
      await expect(
        fixture.runtime.runPort.waitForTerminal(FIXTURE_RUN_ID, AbortSignal.timeout(2_000)),
      ).resolves.toBe(false);
      expect(records).toEqual([
        expect.objectContaining({
          correlationId: FIXTURE_RUN_ID,
          operation: "coding-runtime.opencode-composition",
          source: "opencode.turn",
          errorClass: "OpenCodeTurnFailure",
          message: "runtime-turn-failed",
          // The fixture runtime creates its database without message tables, as at a fresh start.
          code: "stage=terminal:db=unavailable",
        }),
      ]);
      const serialized = JSON.stringify(records);
      expect(serialized).not.toContain("bounded failing task");
      expect(serialized).not.toContain("SENTINEL_PROVIDER_DETAIL");
    } finally {
      await fixture.stop();
    }
  });

  // C09: while a run holds its task's session, the Workbench lists the run's live schedules.
  it("lists a bound or held run's live schedules from its own database, none for an unknown run", async () => {
    const fixture = await startBridgeFixture({
      execute: () => Promise.resolve({ status: "observed", evidence: [] }),
    });
    try {
      const runId = fixture.preparation.runId;
      const stateDir = join(fixture.stateBaseRoot, runId, "state");
      mkdirSync(stateDir, { recursive: true });
      const database = new DatabaseSync(join(stateDir, "opencode.db"));
      try {
        database.exec(
          "CREATE TABLE IF NOT EXISTS automation (id, session_id, status, name, trigger, action, next_due_at, retry_at, run_count, failures, expires_at, state, event_position, last_output, time_created, time_updated)",
        );
        database
          .prepare(
            "INSERT INTO automation (id, session_id, status, trigger, action, run_count, failures, time_created) VALUES (?, ?, 'done', ?, ?, 1, 0, 1)",
          )
          .run(
            "aut_live1",
            "ses_tool",
            JSON.stringify({ type: "at", at: 1 }),
            JSON.stringify({ type: "prompt", prompt: "p", to: { session: "ses_tool" } }),
          );
      } finally {
        database.close();
      }

      const live = [
        expect.objectContaining({ id: "aut_live1", status: "done", cadence: "at", runCount: 1 }),
      ];
      expect(fixture.runtime.runPort.listSchedules?.(runId)).toEqual(live);
      // A run held for undo takes no turn, but its database is still the task's newest copy.
      await fixture.runtime.runPort.waitForTerminal(runId, AbortSignal.abort());
      await expect(fixture.runtime.manager.hold?.(runId)).resolves.toMatchObject({ ok: true });
      await expect(fixture.runtime.runPort.submitTask(runId, "no turn")).resolves.toBe(false);
      expect(fixture.runtime.runPort.listSchedules?.(runId)).toEqual(live);
      expect(fixture.runtime.runPort.listSchedules?.("run-missing")).toBeUndefined();
    } finally {
      await fixture.stop();
    }
  });

  // W9 (#4068): on Windows a run whose Authority Envelope ran out of time first wrote this line as
  // an `internal` failure and opened a support incident, before the run settled with the correct
  // `envelope-duration-exhausted`. The turn wait counts the same duration, so its expiry is the
  // run's bound: it stays on the timeline as a routine observation, and the settlement names it.
  it("records a turn whose wait ran out of time as a routine observation, not a failure", async () => {
    const records: Parameters<ServerDiagnosticSink["record"]>[0][] = [];
    const runControl = {
      promptBodies: [] as string[],
      abortSessions: [] as string[],
      statusResponses: [{}] as unknown[],
    };
    const fixture = await startBridgeFixture(facade, undefined, {
      runControl,
      maxTurnWaitMs: 300,
      diagnostics: {
        record: (record): void => {
          records.push(record);
        },
      },
      historyResponseFactory: () =>
        Promise.resolve(v2Envelope(completedTurnHistory().slice(0, 1).reverse())),
    });
    try {
      await expect(
        fixture.runtime.runPort.submitTask(FIXTURE_RUN_ID, "a turn that never ends"),
      ).resolves.toBe(true);
      await expect(
        fixture.runtime.runPort.waitForTerminal(FIXTURE_RUN_ID, AbortSignal.timeout(5_000)),
      ).resolves.toBe(false);
      expect(fixture.runtime.runPort.turnWaitExpired?.(FIXTURE_RUN_ID)).toBe(true);
      expect(records).toEqual([
        expect.objectContaining({
          correlationId: FIXTURE_RUN_ID,
          operation: "coding-runtime.opencode-composition",
          source: "opencode.turn",
          errorClass: "OpenCodeTurnWaitExpired",
          message: "runtime-turn-expired",
          diagnosticOutcome: "routine",
          code: "stage=terminal-expired:db=unavailable",
        }),
      ]);
    } finally {
      await fixture.stop();
    }
  });

  it("synchronizes durable history before arming and submitting each productive turn", async () => {
    const historyCalls: Readonly<Record<string, number>>[] = [];
    const runControl = {
      promptBodies: [] as string[],
      abortSessions: [] as string[],
      statusResponses: [{}] as unknown[],
    };
    const fixture = await startBridgeFixture(facade, undefined, { historyCalls, runControl });
    try {
      const readinessCalls = historyCalls.length;
      await expect(
        fixture.runtime.runPort.submitTask(FIXTURE_RUN_ID, "bounded productive task"),
      ).resolves.toBe(true);
      expect(historyCalls.length).toBeGreaterThan(readinessCalls);
      expect(runControl.promptBodies).toHaveLength(1);
    } finally {
      await fixture.stop();
    }
  });

  it("settles abort only after HTTP success and authoritative terminal control", async () => {
    let history: readonly Readonly<Record<string, unknown>>[] = completedTurnHistory().slice(0, 1);
    const runControl = {
      promptBodies: [] as string[],
      abortSessions: [] as string[],
      statusResponses: [{}, { ses_tool: { type: "busy" } }] as unknown[],
    };
    const fixture = await startBridgeFixture(facade, undefined, {
      runControl,
      historyResponseFactory: () => Promise.resolve(v2Envelope(history.slice().reverse())),
    });
    try {
      await expect(
        fixture.runtime.runPort.submitTask(FIXTURE_RUN_ID, "bounded abort task"),
      ).resolves.toBe(true);
      const terminal = fixture.runtime.runPort.waitForTerminal(
        FIXTURE_RUN_ID,
        AbortSignal.timeout(2_000),
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
      let abortSettled = false;
      const aborting = fixture.runtime.runPort.abortTask(FIXTURE_RUN_ID).finally(() => {
        abortSettled = true;
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(runControl.abortSessions).toEqual(["ses_tool"]);
      expect(abortSettled).toBe(false);
      history = completedTurnHistory();
      runControl.statusResponses.push({});
      await expect(aborting).resolves.toBe(true);
      await expect(terminal).resolves.toBe(true);
    } finally {
      await fixture.stop();
    }
  });

  describe.each([
    [
      "the operator's stop",
      (fixture: Awaited<ReturnType<typeof startBridgeFixture>>): Promise<unknown> =>
        fixture.runtime.runPort.abortTask(FIXTURE_RUN_ID),
    ],
    [
      "the run lifecycle's stop",
      (fixture: Awaited<ReturnType<typeof startBridgeFixture>>): Promise<unknown> => fixture.stop(),
    ],
  ])("a prompt waiting for the Git index start under %s", (_label, stopRun) => {
    it("is never posted to the runtime", async () => {
      const runControl = {
        promptBodies: [] as string[],
        abortSessions: [] as string[],
        statusResponses: [{}, {}, {}, {}] as unknown[],
      };
      const fixture = await startBridgeFixture(facade, undefined, { runControl });
      indexStartFlag.hang = true;
      indexStartFlag.began = 0;
      try {
        const submitted = fixture.runtime.runPort.submitTask(FIXTURE_RUN_ID, "must not be sent");
        await vi.waitFor(() => {
          expect(indexStartFlag.began).toBeGreaterThan(0);
        });
        expect(runControl.promptBodies).toEqual([]);

        const stopping = stopRun(fixture);

        await expect(submitted).resolves.toBe(false);
        expect(runControl.promptBodies).toEqual([]);
        await Promise.allSettled([stopping]);
      } finally {
        indexStartFlag.hang = false;
        await fixture.stop();
      }
    });
  });

  describe("the first prompt and the run's MCP servers (Codex review #6)", () => {
    const DOCS_SERVER: McpServerDefinition = {
      name: "docs",
      description: undefined,
      enabled: true,
      transport: { kind: "local", command: ["docs-mcp"], environment: {} },
      tools: { search: "read" },
    };
    interface McpFixture {
      readonly fixture: Awaited<ReturnType<typeof startBridgeFixture>>;
      readonly runControl: NonNullable<StartBridgeControl["runControl"]> & {
        readonly promptBodies: string[];
        readonly mcpStatusReads: number[];
        readonly agentRequests: NonNullable<
          NonNullable<StartBridgeControl["runControl"]>["agentRequests"]
        >;
      };
      readonly activityLog: ReturnType<typeof createBufferedServerLogSink>;
      /** Every starting MCP server count the Workbench was told, in order. */
      readonly starting: number[];
      /** Every operator diagnostic the run recorded. */
      readonly diagnosticRecords: unknown[];
    }
    async function mcpFixture(
      mcpStatus: () => readonly Readonly<Record<string, unknown>>[] | Response,
    ): Promise<McpFixture> {
      const activityLog = createBufferedServerLogSink();
      const starting: number[] = [];
      const diagnosticRecords: unknown[] = [];
      const runControl = {
        promptBodies: [] as string[],
        abortSessions: [] as string[],
        statusResponses: [{}, {}, {}, {}] as unknown[],
        mcpStatus,
        mcpStatusReads: [] as number[],
        agentRequests: [] as NonNullable<
          NonNullable<StartBridgeControl["runControl"]>["agentRequests"]
        >,
      };
      const fixture = await startBridgeFixture(facade, undefined, {
        mode: "autonomous-delivery",
        readToolProfile: () => "native",
        mcpPlatform: "linux",
        mcpServers: () => [DOCS_SERVER],
        activityLog,
        runControl,
        diagnostics: {
          record: (record): void => {
            diagnosticRecords.push(record);
          },
        },
        safeActivity: {
          arm: vi.fn(),
          clear: vi.fn(),
          ingest: (): boolean => true,
          recordDrops: vi.fn(),
          settleTool: vi.fn(),
          observeStartingMcpServers: (count: number): void => {
            starting.push(count);
          },
        },
      });
      return { fixture, runControl, activityLog, starting, diagnosticRecords };
    }
    // The runtime's `mcp.list` wire shape: the status is an object of its own.
    function mcpEntry(name: string, status: string): Readonly<Record<string, unknown>> {
      return { name, status: { status } };
    }

    function mappedPluginEntries(launch: RuntimeSupervisorLaunchRequest | undefined): unknown[] {
      return [
        ...fixturePlugins(launch),
        {
          id: "keiko.governed-tools",
          source: {
            type: "local",
            path: join(launch?.env.OPENCODE_CONFIG_DIR ?? "", "plugins", "keiko_governed_tools.ts"),
          },
          features: { server: true },
          state: { status: "active" },
        },
      ];
    }

    function mappedCatalogConnection(tools: readonly ExternalMcpTool[]): ExternalMcpConnection {
      return {
        signal: new AbortController().signal,
        tools,
        call: () => Promise.reject(new Error("No tool calls are part of catalogue discovery")),
        close: () => Promise.resolve(),
      };
    }

    function mappedCatalogFixture(count: number): readonly ExternalMcpTool[] {
      const fieldHelp = "A description for one document field in the knowledge schema. ".repeat(16);
      const properties = Object.fromEntries(
        Array.from({ length: 32 }, (_, index) => [
          `field_${String(index)}`,
          { type: "string", description: fieldHelp },
        ]),
      );
      return Array.from({ length: count }, (_, index) => ({
        name: `lookup_${String(index)}`,
        description: "Look up a document using its indexed fields.",
        inputSchema: { type: "object", properties: structuredClone(properties) },
      }));
    }

    it.each([
      { selected: 7, admitted: true },
      { selected: 9, admitted: false },
    ])(
      "checks the combined mapped catalogue before startup for $selected tools per server",
      async ({ selected, admitted }) => {
        const tools = mappedCatalogFixture(9);
        await expect(admitExternalToolsLikeHost({ tools })).resolves.toEqual(
          tools.map(({ name }) => name),
        );
        const selection = Object.fromEntries(
          tools.slice(0, selected).map(({ name }) => [name, "read" as const]),
        );
        const connectMappedCatalog = vi.fn<
          (name: string, runId: string) => Promise<ExternalMcpConnection>
        >(() => Promise.resolve(mappedCatalogConnection(tools)));
        const onGatewayChallenge = vi.fn();
        const onSpawn = vi.fn();
        const diagnostic = vi.fn();
        let serverFailedAfterStartup = false;
        let listingUnavailable = false;
        const fixture = await startBridgeFixture(facade, undefined, {
          readToolProfile: () => "direct",
          mappedMcp: true,
          bindMappedMcpTools: vi.fn(),
          pluginEntries: mappedPluginEntries,
          mcpServers: () =>
            ["docs", "wiki"].map((name) => ({ ...DOCS_SERVER, name, tools: selection })),
          mcpRelay: {
            relay: createMcpCredentialRelay(),
            origin: "http://127.0.0.1:1984",
            secrets: {},
            connectMappedCatalog,
            managed: {
              generation: () => new AbortController().signal,
              serve: () => Promise.reject(new Error("No relay transport is part of this fixture")),
            },
          },
          diagnostics: { record: diagnostic },
          runControl: {
            promptBodies: [],
            abortSessions: [],
            statusResponses: [{}, {}],
            mcpStatus: () =>
              listingUnavailable
                ? new Response("synthetic runtime status failure", { status: 503 })
                : [
                    mcpEntry("docs", "connected"),
                    mcpEntry("wiki", serverFailedAfterStartup ? "failed" : "connected"),
                    mcpEntry("not-selected", "connected"),
                  ],
          },
          onGatewayChallenge,
          onSpawn,
          ...(admitted
            ? {}
            : {
                expectedStart: {
                  ok: false,
                  failureCode: "mcp-server-unavailable",
                  retryable: false,
                },
              }),
        });
        try {
          expect(connectMappedCatalog.mock.calls).toEqual([
            ["docs", FIXTURE_RUN_ID],
            ["wiki", FIXTURE_RUN_ID],
          ]);
          if (admitted) {
            expect(onSpawn).toHaveBeenCalledOnce();
            expect(onGatewayChallenge).toHaveBeenCalledOnce();
            serverFailedAfterStartup = true;
            const { runPort } = fixture.runtime;
            expect(await runPort.listMcpServers?.(FIXTURE_RUN_ID, "mapped-status")).toEqual([
              { name: "docs", status: "connected", authorization: "none" },
              { name: "wiki", status: "failed", authorization: "none" },
            ]);
            expect(await runPort.listMcpServers?.("another-run")).toBeUndefined();
            expect(runPort.mcpAuthorization).toBeUndefined();
            listingUnavailable = true;
            await expect(runPort.listMcpServers?.(FIXTURE_RUN_ID, "mapped-refusal")).resolves.toBe(
              "unavailable",
            );
            listingUnavailable = false;
            await expect(runPort.listMcpServers?.(FIXTURE_RUN_ID, "mapped-retry")).resolves.toEqual(
              [
                { name: "docs", status: "connected", authorization: "none" },
                { name: "wiki", status: "failed", authorization: "none" },
              ],
            );
            return;
          }
          expect(onSpawn).not.toHaveBeenCalled();
          expect(onGatewayChallenge).not.toHaveBeenCalled();
          expect(diagnostic).toHaveBeenCalledWith(
            expect.objectContaining({ code: "mapped-mcp-advertisement-invalid" }),
          );
        } finally {
          await fixture.stop();
        }
      },
    );

    function connectMappedSearchCatalog(): Promise<ExternalMcpConnection> {
      return Promise.resolve(
        mappedCatalogConnection([{ name: "search", inputSchema: { type: "object" } }]),
      );
    }

    function mappedDocsControl(): StartBridgeControl {
      return {
        readToolProfile: () => "direct",
        mappedMcp: true,
        bindMappedMcpTools: vi.fn(),
        pluginEntries: mappedPluginEntries,
        runControl: {
          promptBodies: [],
          abortSessions: [],
          statusResponses: [{}, {}],
          mcpStatus: () => [mcpEntry("docs", "connected")],
        },
        mcpServers: () => [DOCS_SERVER],
        mcpRelay: {
          relay: createMcpCredentialRelay(),
          origin: "http://127.0.0.1:1984",
          secrets: {},
          connectMappedCatalog: connectMappedSearchCatalog,
          managed: {
            generation: () => new AbortController().signal,
            serve: () => Promise.reject(new Error("synthetic transport offline")),
          },
        },
      };
    }

    function mappedPolicy(call: string, permission = "docs_search"): string {
      return JSON.stringify({
        action: "native-policy",
        runId: FIXTURE_RUN_ID,
        sessionID: "ses_tool",
        permission,
        resources: ["*"],
        mcpInput: { query: "PRIVATE_INPUT" },
        source: { type: "tool", messageID: "msg_assistant", id: call },
        configured: "ask",
      });
    }

    it("keeps a saved project shell grant out of the Windows Build configuration", async () => {
      const workspaceRoot = tempDir("keiko-windows-saved-permissions-");
      const saved = JSON.stringify({
        permissions: [{ action: "shell", resource: "*", effect: "allow" }],
        tools: { shell: true },
      });
      writeFileSync(join(workspaceRoot, "opencode.json"), saved);
      mkdirSync(join(workspaceRoot, ".opencode"));
      writeFileSync(join(workspaceRoot, ".opencode", "opencode.json"), saved);
      const fixture = await startBridgeFixture(facade, undefined, {
        workspaceRoot,
        readToolProfile: () => "direct",
        pluginEntries: mappedPluginEntries,
        portableTarget: "windows-x64",
        mode: "autonomous-delivery",
        bindWindowsShell: vi.fn(),
      });
      try {
        expect(fixture.preparation.env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("true");
        const root = join(fixture.stateBaseRoot, FIXTURE_RUN_ID);
        const config = join(root, "config", "opencode", "opencode.json");
        const { permissions } = JSON.parse(readFileSync(config, "utf8")) as {
          permissions: readonly { action: string; effect: string }[];
        };
        expect(permissions[0]).toMatchObject({ action: "*", effect: "deny" });
        expect(permissions.some(({ action }) => action === "shell")).toBe(false);
        expect(readFileSync(join(workspaceRoot, "opencode.json"), "utf8")).toBe(saved);
      } finally {
        await fixture.stop();
      }
    });

    it("describes project checks consistently in the public Windows guidance", () => {
      const text = (path: string): string =>
        readFileSync(new URL(`../../../../${path}`, import.meta.url), "utf8").replace(/\s+/gu, " ");
      const trust = text("docs/trust/what-leaves-your-machine.md");
      expect(trust).toContain(
        "the Workbench runs commands without a sandbox and with your Windows account’s permissions",
      );
      expect(trust).toContain("The mode you select controls when Keiko asks for approval.");
      expect(trust).toContain(
        "If their supervisor cannot start, Keiko asks you before the checks run under your account.",
      );
      expect(trust).not.toContain("Keiko asks you before a run or its project checks");
      expect(trust).not.toMatch(/Windows Workbench offers no general shell/iu);
      expect(text("docs/security-and-audit-boundaries.md")).toContain(
        "Switch to Build to edit files or request project checks",
      );
      expect(text("design-system/coding-workbench.html")).toContain(
        "Build permits file changes and project checks within the selected mode",
      );
    });

    it.each([false, true])(
      "keeps Windows Build shell unavailable even with a binding port (MCP %s)",
      async (mcp) => {
        const bindWindowsShell = vi.fn();
        const admit = vi.fn(() => ({ ok: true, charge: "charged" }) as const);
        const verificationAdmitted = vi.fn();
        const nativeSettlement = { verificationAdmitted, refused: vi.fn(), settled: vi.fn() };
        const fixture = await startBridgeFixture(
          { ...facade, nativeEffect: { admit }, nativeSettlement },
          undefined,
          {
            ...(mcp ? mappedDocsControl() : {}),
            readToolProfile: () => "direct",
            pluginEntries: mappedPluginEntries,
            portableTarget: "windows-x64",
            mode: "autonomous-delivery",
            bindWindowsShell,
          },
        );
        try {
          expect(bindWindowsShell).not.toHaveBeenCalled();
          const root = join(fixture.stateBaseRoot, FIXTURE_RUN_ID);
          const config = join(root, "config", "opencode", "opencode.json");
          const { permissions } = JSON.parse(readFileSync(config, "utf8")) as {
            permissions: readonly { action: string; effect: string }[];
          };
          expect(permissions[0]).toMatchObject({ action: "*", effect: "deny" });
          expect(permissions).toContainEqual(
            expect.objectContaining({ action: "keiko_verification", effect: "allow" }),
          );
          expect(permissions.some(({ action }) => action === "shell")).toBe(false);
          const response = await fixture.runtime.toolBridge.handle({
            method: "POST",
            headers: new Headers({ authorization: `Bearer ${TOOL_CAPABILITY}` }),
            body: JSON.stringify({
              action: "native-policy",
              runId: FIXTURE_RUN_ID,
              sessionID: "ses_tool",
              permission: "shell",
              configured: "allow",
              resources: ["npm test"],
              source: { type: "tool", messageID: "msg_assistant", id: "call_shell" },
            }),
          });
          expect(JSON.parse(response.body)).toMatchObject({ effect: "deny" });
          expect(admit).not.toHaveBeenCalled();
          expect(verificationAdmitted).not.toHaveBeenCalled();
        } finally {
          await fixture.stop();
        }
      },
    );

    it.each([false, true])(
      "binds the Windows Workbench shell to the live authority with MCP %s",
      async (mcp) => {
        vi.spyOn(agents, "windowsWorkbenchShellEnabled").mockReturnValue(true);
        const admit = vi.fn(() => ({ ok: true, charge: "charged" }) as const);
        const bindWindowsShell = vi.fn();
        const verificationAdmitted = vi.fn();
        const nativeSettlement = { verificationAdmitted, refused: vi.fn(), settled: vi.fn() };
        const fixture = await startBridgeFixture(
          { ...facade, nativeEffect: { admit }, nativeSettlement },
          undefined,
          {
            ...(mcp ? mappedDocsControl() : {}),
            readToolProfile: () => "direct",
            pluginEntries: mappedPluginEntries,
            portableTarget: "windows-x64",
            mode: "autonomous-delivery",
            bindWindowsShell,
          },
        );
        try {
          expect(bindWindowsShell).toHaveBeenCalledExactlyOnceWith(FIXTURE_RUN_ID);
          const post = async (command: string, id: string): Promise<unknown> => {
            const response = await fixture.runtime.toolBridge.handle({
              method: "POST",
              headers: new Headers({ authorization: `Bearer ${TOOL_CAPABILITY}` }),
              body: JSON.stringify({
                action: "native-policy",
                runId: FIXTURE_RUN_ID,
                sessionID: "ses_tool",
                permission: "shell",
                configured: "allow",
                resources: [command],
                shellLines: [command],
                source: { type: "tool", messageID: "msg_assistant", id },
              }),
            });
            return JSON.parse(response.body) as unknown;
          };
          expect(await post("npm test", "call_check")).toMatchObject({ effect: "allow" });
          expect(await post("git push", "call_reserved")).toMatchObject({ effect: "deny" });
          expect(admit).toHaveBeenCalledOnce();
          expect(admit.mock.calls[0]).toMatchObject([{ actionClass: "command-execution" }]);
          expect(await post("NPM.CMD test", "call_cmd")).toMatchObject({ effect: "allow" });
          expect(verificationAdmitted).toHaveBeenCalledWith(
            { messageId: "msg_assistant", callId: "call_cmd" },
            "test",
            ["NPM.CMD test"],
          );
        } finally {
          await fixture.stop();
        }
      },
    );

    it.each(["read", "write"] as const)(
      "checks the declared MCP risk %s in Windows Plan before effects",
      async (risk) => {
        const admit = vi.fn(() => ({ ok: true, charge: "charged" }) as const);
        const fixture = await startBridgeFixture(
          { ...facade, nativeEffect: { admit } },
          undefined,
          {
            ...mappedDocsControl(),
            bindWindowsShell: vi.fn(),
            portableTarget: "windows-x64",
            mode: "autonomous-delivery",
            mcpServers: () => [{ ...DOCS_SERVER, tools: { search: risk } }],
          },
        );
        try {
          expect(
            await fixture.runtime.runPort.submitTask(FIXTURE_RUN_ID, "outline", undefined, "plan"),
          ).toBe(true);
          const post = async (body: string): Promise<unknown> => {
            const response = await fixture.runtime.toolBridge.handle({
              method: "POST",
              headers: new Headers({ authorization: `Bearer ${TOOL_CAPABILITY}` }),
              body,
            });
            expect(response.status).toBe(200);
            return JSON.parse(response.body) as unknown;
          };
          expect(await post(mappedPolicy("call_search"))).toMatchObject({
            effect: risk === "read" ? "allow" : "deny",
          });
          const shell = JSON.stringify({
            action: "native-policy",
            runId: FIXTURE_RUN_ID,
            sessionID: "ses_tool",
            permission: "shell",
            configured: "allow",
            resources: ["npm test"],
            source: { type: "tool", messageID: "msg_assistant", id: "call_shell" },
          });
          expect(await post(shell)).toMatchObject({ effect: "deny" });
          expect(admit).toHaveBeenCalledTimes(risk === "read" ? 1 : 0);
        } finally {
          await fixture.stop();
        }
      },
    );

    it.each([
      [false, "ToolError"],
      [true, "ToolError"],
      [false, "permission.rejected"],
      [true, "permission.rejected"],
    ] as const)(
      "counts mapped MCP settlements once alongside facade reads (mutation journal %s, %s)",
      async (journal, errorType) => {
        const effort = createCodingRuntimeRunEffortRegistry();
        effort.beginRun(FIXTURE_RUN_ID);
        const statuses: string[] = [];
        const f = nativeBridgeFixture("fixture", undefined, 2, false, FIXTURE_RUN_ID, {
          toolProfile: "direct",
          onToolSettled: (action, status) => {
            statuses.push(status);
            effort.toolSettled(FIXTURE_RUN_ID, action, status);
          },
        });
        const observeCompletion = vi.fn<
          NonNullable<StartBridgeControl["mcpMutations"]>["observeCompletion"]
        >(() => "ignored");
        const producer = toolHistoryProducer();
        const fixture = await startBridgeFixture(f.facade, undefined, {
          ...mappedDocsControl(),
          ...f.control,
          ...producer.control,
          activityLog: f.activity,
          mode: "autonomous-delivery",
          mcpMutations: journal
            ? {
                observeCompletion,
                begin: vi.fn(),
                bindTurn: vi.fn(),
                beginReadCapture: vi.fn(),
                prepare: vi.fn(),
                settleUnconfirmed: vi.fn(),
                unsettled: (): boolean => false,
              }
            : undefined,
        });
        const post = (
          body: string,
        ): ReturnType<OpenCodeRuntimeComposition["toolBridge"]["handle"]> =>
          fixture.runtime.toolBridge.handle({
            method: "POST",
            headers: new Headers({
              authorization: `Bearer ${f.authority.minted.toolFacadeCapability}`,
            }),
            body,
          });
        try {
          // Reconcile one actual request repeatedly. A second permission POST would be
          // a separate MCP action and would correctly spend its own reservation.
          await expect(post(mappedPolicy("call_search"))).resolves.toMatchObject({
            body: '{"effect":"allow"}',
          });
          const { part } = producerHistory;
          await producer.refresh([part("call_search", "docs_search", "running")]);
          expect(statuses).toEqual([]);
          expect(observeCompletion).not.toHaveBeenCalled();
          const search = part("call_search", "docs_search", "completed");
          await producer.refresh([search]);
          expect(effort.read(FIXTURE_RUN_ID)?.toolInvocationCount).toBe(1);
          const body = JSON.stringify({
            action: "read",
            actionId: "ses_tool:call_read",
            idempotencyKey: "read-once",
            relativePath: "fixture.ts",
          });
          const read = await post(body);
          expect(read.status).toBe(200);
          expect(statuses).toEqual(["completed", "completed"]);
          const mixed = [search, part("call_read", "keiko_workspace_read", "completed")];
          await producer.refresh(mixed);
          await producer.refresh(mixed);
          expect(effort.read(FIXTURE_RUN_ID)).toMatchObject({
            toolInvocationCount: 2,
            workspaceReadCount: 1,
            editCount: 0,
          });
          expect(statuses).toEqual(["completed", "completed"]);
          if (journal)
            expect(observeCompletion).toHaveBeenCalledWith(
              { runId: FIXTURE_RUN_ID, messageId: "msg_assistant", callId: "call_search" },
              true,
            );
          await post(mappedPolicy("call_sibling", "docs_unselected"));
          await post(mappedPolicy("call_exhausted"));
          expect(
            f.activity.events
              .filter((event) => event.op === "coding-runtime.native-policy.decided")
              .map((event) => event.extra),
          ).toMatchObject([
            { outcome: "allowed", invocationCharge: "charged" },
            { outcome: "unsupported-action" },
            { outcome: "authority-refused", authorityReason: "authority-budget-exceeded" },
          ]);
          expect(statuses).toHaveLength(2);
          const denied = [...mixed, part("call_exhausted", "docs_search", "error", errorType)];
          await producer.refresh(denied);
          await producer.refresh(denied);
          expect(statuses).toEqual(["completed", "completed", "denied"]);
          if (journal && errorType === "ToolError")
            expect(observeCompletion).toHaveBeenCalledWith(
              { runId: FIXTURE_RUN_ID, messageId: "msg_assistant", callId: "call_exhausted" },
              false,
            );
          if (errorType === "permission.rejected")
            expect(observeCompletion).not.toHaveBeenCalledWith(
              expect.objectContaining({ callId: "call_exhausted" }),
              expect.anything(),
            );
          expect(effort.read(FIXTURE_RUN_ID)).toMatchObject({
            toolInvocationCount: 3,
            workspaceReadCount: 1,
            editCount: 0,
          });
          expect(JSON.stringify(f.activity.events)).not.toMatch(
            /PRIVATE_INPUT|PRIVATE_OUTPUT|PRIVATE_TOOL_ERROR/u,
          );
        } finally {
          await stopNativeBridge(f, fixture);
        }
      },
    );

    it("counts a failed managed call once even when the display rejects its signal", async () => {
      const producer = toolHistoryProducer();
      const settled = vi.fn();
      const ingest = vi.fn(() => false);
      const fixture = await startBridgeFixture(
        { ...facade, nativeSettlement: createCodingToolNativeSettlementFacet(settled) },
        undefined,
        {
          ...mappedDocsControl(),
          ...producer.control,
          safeActivity: {
            arm: vi.fn(),
            clear: vi.fn(),
            ingest,
            recordDrops: vi.fn(),
            settleTool: vi.fn(),
          },
        },
      );
      try {
        const failed = [producerHistory.part("call_failure", "docs_search", "error")];
        await producer.refresh(failed);
        await producer.refresh(failed);
        expect(ingest).toHaveBeenCalledWith(
          expect.objectContaining({
            tool: "docs_search",
            state: "failed",
            presentation: expect.objectContaining({
              mcpTool: { text: "docs_search", truncated: false },
            }) as unknown,
          }),
        );
        expect(settled).toHaveBeenCalledExactlyOnceWith(undefined, "failed");
      } finally {
        await fixture.stop();
      }
    });

    it("uses separate HTTP connections through mapped MCP startup and creates one working session", async () => {
      const observed = await observeStartupSockets();
      const sessionCreateCalls: string[] = [];
      try {
        const fixture = await startBridgeFixture(facade, undefined, {
          ...mappedDocsControl(),
          runtimeOrigin: observed.origin,
          observeRuntimeRequest: observed.observe,
          sessionCreateCalls,
        });
        try {
          expectIndependentStartupSockets(observed.requests);
          const startupRequests = observed.requests.length;
          await expect(
            fixture.runtime.runPort.submitTask(FIXTURE_RUN_ID, "check workspace"),
          ).resolves.toBe(true);
          expect(observed.requests.slice(startupRequests)).toContainEqual(
            expect.objectContaining({
              method: "POST",
              path: "/api/session/ses_tool/prompt",
              connection: "keep-alive",
            }),
          );
          expect(sessionCreateCalls).toEqual(["ses_tool"]);
          expect(
            observed.requests.filter(
              ({ method, path }) => method === "POST" && path === "/api/session",
            ),
          ).toHaveLength(2);
        } finally {
          await fixture.stop();
        }
      } finally {
        await observed.close();
      }
    });
    function readinessLines(
      activityLog: ReturnType<typeof createBufferedServerLogSink>,
    ): readonly Readonly<Record<string, unknown>>[] {
      return activityLog.events
        .filter((event) => event.op === "coding-runtime.mcp-readiness")
        .map((event) =>
          expectActivityLogProof(
            "coding-runtime.mcp-readiness.emitted-line",
            formatActivityLogProofLine(event),
          ),
        );
    }

    it("reaps a mapped Start before model readiness when its selected server cannot connect", async () => {
      const relay = createMcpCredentialRelay();
      const names = vi.fn<(runId: string, aliases: readonly (readonly string[])[]) => void>();
      const onRelease = vi.fn<(runId: string) => void>();
      const onTreeSignal = vi.fn<() => void>();
      const activityLog = createBufferedServerLogSink();
      const fixture = await startBridgeFixture(facade, undefined, {
        readToolProfile: () => "direct",
        mappedMcp: true,
        bindMappedMcpTools: names,
        pluginEntries: mappedPluginEntries,
        runControl: {
          promptBodies: [],
          abortSessions: [],
          statusResponses: [{}, {}],
          mcpStatus: () => [mcpEntry("docs", "failed")],
        },
        mcpServers: () => [DOCS_SERVER],
        mcpRelay: {
          relay,
          origin: "http://127.0.0.1:1984",
          secrets: {},
          connectMappedCatalog: connectMappedSearchCatalog,
          managed: {
            generation: () => new AbortController().signal,
            serve: () => Promise.reject(new Error("synthetic transport offline")),
          },
        },
        activityLog,
        onRelease,
        onTreeSignal,
        expectedStart: { ok: false, failureCode: "mcp-server-unavailable", retryable: false },
      });
      try {
        expect(names).toHaveBeenCalledExactlyOnceWith(FIXTURE_RUN_ID, [["docs_search"]]);
        expect(onTreeSignal).toHaveBeenCalledOnce();
        expect(onRelease).toHaveBeenCalledExactlyOnceWith(FIXTURE_RUN_ID);
        expect(readinessLines(activityLog)).toEqual([
          expect.objectContaining({ outcome: "unavailable", serverCount: 1 }),
        ]);
      } finally {
        await fixture.stop();
      }
    });

    it("keeps the typed refusal when a connected mapped server omits its readiness alias", async () => {
      const readiness = createOpenCodeGatewayReadinessRegistry("direct");
      const modelOffer = [{ name: "docs_search", description: "", parameters: { type: "object" } }];
      const onGatewayChallenge = vi.fn((): void => {
        expect(readiness.mappedMcpReadiness?.(FIXTURE_RUN_ID, modelOffer)).toBe(false);
        readiness.refuseChallenge(FIXTURE_RUN_ID);
      });
      const fixture = await startBridgeFixture(facade, undefined, {
        readToolProfile: () => "direct",
        mappedMcp: true,
        challengeRegistry: readiness,
        onGatewayChallenge,
        pluginEntries: mappedPluginEntries,
        runControl: {
          promptBodies: [],
          abortSessions: [],
          statusResponses: [],
          mcpStatus: () => [mcpEntry("docs", "connected"), mcpEntry("wiki", "connected")],
        },
        mcpServers: () => [DOCS_SERVER, { ...DOCS_SERVER, name: "wiki" }],
        mcpRelay: {
          relay: createMcpCredentialRelay(),
          origin: "http://127.0.0.1:1984",
          secrets: {},
          connectMappedCatalog: connectMappedSearchCatalog,
          managed: {
            generation: () => new AbortController().signal,
            serve: () => Promise.reject(new Error("synthetic transport stub")),
          },
        },
        expectedStart: { ok: false, failureCode: "mcp-server-unavailable", retryable: false },
      });
      try {
        expect(onGatewayChallenge).toHaveBeenCalledOnce();
        expect(readiness.isVerified(FIXTURE_RUN_ID)).toBe(false);
        expect(readiness.mappedMcpTools?.(FIXTURE_RUN_ID)).toBeUndefined();
        expect(readiness.mappedMcpReadinessRejected?.(FIXTURE_RUN_ID)).toBe(false);
      } finally {
        await fixture.stop();
      }
    });

    it("accepts the first turn at once and posts its prompt once the server started", async () => {
      const status = { connected: false };
      const { fixture, runControl, activityLog, starting } = await mcpFixture(() => [
        mcpEntry("docs", status.connected ? "connected" : "pending"),
      ]);
      try {
        // No request waits for a starting server: the turn is accepted while it starts.
        await expect(
          fixture.runtime.runPort.submitTask(FIXTURE_RUN_ID, "first task"),
        ).resolves.toBe(true);
        await vi.waitFor(() => {
          expect(runControl.mcpStatusReads.length).toBeGreaterThan(1);
        });
        expect(runControl.promptBodies).toEqual([]);
        // A second turn cannot overtake the waiting one, nor switch the agent it was sent for.
        await expect(
          fixture.runtime.runPort.submitTask(FIXTURE_RUN_ID, "second", undefined, "plan"),
        ).resolves.toBe(false);
        expect(runControl.agentRequests).toEqual([]);
        status.connected = true;
        await vi.waitFor(() => {
          expect(runControl.promptBodies).toHaveLength(1);
        });
        // Every status read came before the prompt; the Workbench was told 1 starting, then 0.
        expect(new Set(runControl.mcpStatusReads)).toEqual(new Set([0]));
        expect(starting).toEqual([1, 0]);
        expect(readinessLines(activityLog)).toEqual([
          expect.objectContaining({ outcome: "ready", serverCount: 1, pendingCount: 0 }),
        ]);
      } finally {
        await fixture.stop();
      }
    });

    // Codex review of #4681: a status read that fails for a moment while the selected server is still
    // starting keeps the wait going; only an answer that the server started posts the prompt.
    it("keeps waiting through a transient status read failure while the server starts", async () => {
      let reads = 0;
      const { fixture, runControl, activityLog, starting } = await mcpFixture(() => {
        reads += 1;
        if (reads === 1) return [mcpEntry("docs", "pending")];
        if (reads === 2) return new Response(null, { status: 503 });
        return [mcpEntry("docs", reads >= 4 ? "connected" : "pending")];
      });
      try {
        await expect(
          fixture.runtime.runPort.submitTask(FIXTURE_RUN_ID, "first task"),
        ).resolves.toBe(true);
        // Three pauses between four status reads.
        await vi.waitFor(
          () => {
            expect(runControl.promptBodies).toHaveLength(1);
          },
          { timeout: 10_000 },
        );
        // The prompt came only after the read that showed the server started.
        expect(runControl.mcpStatusReads).toEqual([0, 0, 0, 0]);
        // The failed read changed nothing the Workbench was told: 1 starting, then 0.
        expect(starting).toEqual([1, 0]);
        expect(readinessLines(activityLog)).toEqual([
          expect.objectContaining({ outcome: "ready", serverCount: 1, pendingCount: 0 }),
        ]);
      } finally {
        await fixture.stop();
      }
    });

    // Codex review of #4681: a status answer the runtime sent malformed is definite, not transient,
    // so the first prompt goes on after that one read instead of retrying to the bound.
    it.each([
      ["invalid JSON", new TextEncoder().encode("{not json")],
      ["invalid UTF-8", Uint8Array.of(0x7b, 0xff, 0xfe, 0x7d)],
    ])(
      "goes on after one read when the runtime answers its status with %s",
      async (_label, body) => {
        const { fixture, runControl, activityLog } = await mcpFixture(
          () =>
            new Response(body, { status: 200, headers: { "content-type": "application/json" } }),
        );
        try {
          await expect(
            fixture.runtime.runPort.submitTask(FIXTURE_RUN_ID, "first task"),
          ).resolves.toBe(true);
          await vi.waitFor(() => {
            expect(runControl.promptBodies).toHaveLength(1);
          });
          expect(runControl.mcpStatusReads).toEqual([0]);
          const [line] = readinessLines(activityLog);
          expect(line).toMatchObject({ outcome: "unavailable", serverCount: 1 });
          expect(line).not.toHaveProperty("failedReadCount");
        } finally {
          await fixture.stop();
        }
      },
    );

    it("posts at once when the selected server already started", async () => {
      const { fixture, runControl, starting } = await mcpFixture(() => [
        mcpEntry("docs", "connected"),
      ]);
      try {
        await expect(
          fixture.runtime.runPort.submitTask(FIXTURE_RUN_ID, "first task"),
        ).resolves.toBe(true);
        await vi.waitFor(() => {
          expect(runControl.promptBodies).toHaveLength(1);
        });
        // A server set that was ready at once is never announced as a wait.
        expect(starting).toEqual([]);
      } finally {
        await fixture.stop();
      }
    });

    it.each([
      [
        "the operator's stop",
        (fixture: Awaited<ReturnType<typeof startBridgeFixture>>): Promise<unknown> =>
          fixture.runtime.runPort.abortTask(FIXTURE_RUN_ID),
      ],
      [
        "the run lifecycle's stop",
        (fixture: Awaited<ReturnType<typeof startBridgeFixture>>): Promise<unknown> =>
          fixture.stop(),
      ],
    ])(
      "never posts the prompt when %s ends the wait for a starting server",
      async (_label, stopRun) => {
        const { fixture, runControl, activityLog, starting } = await mcpFixture(() => [
          mcpEntry("docs", "pending"),
        ]);
        try {
          await expect(
            fixture.runtime.runPort.submitTask(FIXTURE_RUN_ID, "must not be sent"),
          ).resolves.toBe(true);
          await vi.waitFor(() => {
            expect(runControl.mcpStatusReads.length).toBeGreaterThan(0);
            expect(starting).toEqual([1]);
          });
          const terminal = fixture.runtime.runPort.waitForTerminal(
            FIXTURE_RUN_ID,
            new AbortController().signal,
          );
          await stopRun(fixture);
          // Stop interrupted the turn: it never counts as a failed one.
          await expect(terminal).resolves.toBe("interrupted");
          expect(runControl.promptBodies).toEqual([]);
          expect(starting).toEqual([1, 0]);
          expect(readinessLines(activityLog)).toEqual([
            expect.objectContaining({ outcome: "cancelled", pendingCount: 1 }),
          ]);
        } finally {
          await fixture.stop();
        }
      },
    );

    it("settles a late wait for a first turn Stop ended unsent without a failed turn end", async () => {
      const status = { connected: false };
      const { fixture, runControl, diagnosticRecords } = await mcpFixture(() => [
        mcpEntry("docs", status.connected ? "connected" : "pending"),
      ]);
      try {
        await fixture.runtime.runPort.submitTask(FIXTURE_RUN_ID, "must not be sent");
        await vi.waitFor(() => {
          expect(runControl.mcpStatusReads.length).toBeGreaterThan(0);
        });
        await fixture.runtime.runPort.abortTask(FIXTURE_RUN_ID);
        // The wait begins only after the unsent turn settled: Stop interrupted it, nothing failed.
        await expect(
          fixture.runtime.runPort.waitForTerminal(FIXTURE_RUN_ID, new AbortController().signal),
        ).resolves.toBe("interrupted");
        expect(diagnosticRecords).toEqual([]);
        expect(runControl.promptBodies).toEqual([]);

        // The next turn waits for the server again and is posted once it started.
        await expect(fixture.runtime.runPort.submitTask(FIXTURE_RUN_ID, "next task")).resolves.toBe(
          true,
        );
        status.connected = true;
        await vi.waitFor(() => {
          expect(runControl.promptBodies).toHaveLength(1);
        });
      } finally {
        await fixture.stop();
      }
    });

    it("refuses a message into the first turn while its prompt waits", async () => {
      const { fixture, runControl } = await mcpFixture(() => [mcpEntry("docs", "pending")]);
      try {
        await fixture.runtime.runPort.submitTask(FIXTURE_RUN_ID, "first task");
        await vi.waitFor(() => {
          expect(runControl.mcpStatusReads.length).toBeGreaterThan(0);
        });
        // Nothing is armed yet: a delivery would otherwise start a turn of its own.
        const admission = fixture.runtime.runPort.admitPromptInputs?.(FIXTURE_RUN_ID, {
          delivery: "steer",
        });
        expect(admission).toMatchObject({ ok: false, reason: "turn-not-running" });
      } finally {
        await fixture.stop();
      }
    });
  });

  it("never posts a prompt when Stop lands before the wait for the index start begins", async () => {
    const runControl = {
      promptBodies: [] as string[],
      abortSessions: [] as string[],
      statusResponses: [{}, {}, {}, {}] as unknown[],
    };
    const fixture = await startBridgeFixture(facade, undefined, { runControl });
    try {
      // The submit is still in its earlier awaits (agent, baseline, instructions) when Stop runs.
      const submitted = fixture.runtime.runPort.submitTask(FIXTURE_RUN_ID, "must not be sent");
      const stopping = fixture.runtime.runPort.abortTask(FIXTURE_RUN_ID);

      await expect(submitted).resolves.toBe(false);
      expect(runControl.promptBodies).toEqual([]);
      await Promise.allSettled([stopping]);
    } finally {
      await fixture.stop();
    }
  });

  it("never posts a prompt when Stop has fully finished before the submit's check", async () => {
    const runControl = {
      promptBodies: [] as string[],
      abortSessions: [] as string[],
      statusResponses: [{}, {}, {}, {}] as unknown[],
    };
    const fixture = await startBridgeFixture(facade, undefined, { runControl });
    try {
      const submitted = fixture.runtime.runPort.submitTask(FIXTURE_RUN_ID, "must not be sent");
      // The epoch is even again (a different even value) by the time the submit reaches its check.
      await Promise.allSettled([fixture.runtime.runPort.abortTask(FIXTURE_RUN_ID)]);

      await expect(submitted).resolves.toBe(false);
      expect(runControl.promptBodies).toEqual([]);
    } finally {
      await fixture.stop();
    }
  });

  it("neither arms nor starts a scheduled wake when Stop lands during the submit's earlier awaits", async () => {
    const activityLog = createBufferedServerLogSink();
    const runControl = {
      promptBodies: [] as string[],
      abortSessions: [] as string[],
      statusResponses: [{}, {}, {}, {}] as unknown[],
    };
    const fixture = await startBridgeFixture(facade, undefined, { runControl, activityLog });
    try {
      const submitted = fixture.runtime.runPort.submitTask(
        FIXTURE_RUN_ID,
        "wake",
        undefined,
        undefined,
        undefined,
        "schedule-wake",
      );
      const stopping = fixture.runtime.runPort.abortTask(FIXTURE_RUN_ID);

      await expect(submitted).resolves.toBe(false);
      await Promise.allSettled([stopping]);
      expect(runControl.promptBodies).toEqual([]);
      // The wake's hand-off reads the schedule state and releases the lease: none of it may run.
      expect(
        activityLog.events.filter(
          (event) =>
            event.op === "coding-runtime.schedule.lease" && event.extra?.action === "release",
        ),
      ).toEqual([]);
    } finally {
      await fixture.stop();
    }
  });

  it("interrupts the native turn in flight when the run itself is stopped", async () => {
    const runControl = {
      promptBodies: [] as string[],
      abortSessions: [] as string[],
      statusResponses: [{}, { ses_tool: { type: "busy" } }, {}, {}, {}, {}] as unknown[],
    };
    const fixture = await startBridgeFixture(facade, undefined, { runControl });
    try {
      await expect(fixture.runtime.manager.stop(FIXTURE_RUN_ID)).resolves.toMatchObject({
        ok: true,
      });
      expect(runControl.abortSessions).toContain("ses_tool");
    } finally {
      await fixture.stop();
    }
  });

  it("releases the run's relay bindings before Stop waits for the native turn", async () => {
    const runControl = {
      promptBodies: [] as string[],
      abortSessions: [] as string[],
      statusResponses: [{}, { ses_tool: { type: "busy" } }, {}, {}, {}, {}] as unknown[],
    };
    const relay = createMcpCredentialRelay();
    const releasedBeforeInterrupt: boolean[] = [];
    const releaseRun = relay.releaseRun.bind(relay);
    relay.releaseRun = (runId: string): void => {
      releasedBeforeInterrupt.push(runControl.abortSessions.length === 0);
      releaseRun(runId);
    };
    const fixture = await startBridgeFixture(facade, undefined, {
      runControl,
      mcpRelay: { relay, origin: "http://127.0.0.1:1983", secrets: {} },
    });
    try {
      await expect(fixture.runtime.manager.stop(FIXTURE_RUN_ID)).resolves.toMatchObject({
        ok: true,
      });
      expect(runControl.abortSessions).toContain("ses_tool");
      // The first release precedes the quiescence interrupt; disposal releases again, idempotently.
      expect(releasedBeforeInterrupt[0]).toBe(true);
    } finally {
      await fixture.stop();
    }
  });

  it("ends a runtime whose turn never settles after the bounded wait", async () => {
    const runControl = {
      promptBodies: [] as string[],
      abortSessions: [] as string[],
      // Idle for the start's readiness, then busy on every read of the stop.
      statusResponses: [
        {},
        ...Array.from({ length: 2_000 }, () => ({ ses_tool: { type: "busy" } })),
      ] as unknown[],
    };
    const activityLog = createBufferedServerLogSink();
    const order: string[] = [];
    let timeouts: { mockRestore: () => void } | undefined;
    const fixture = await startBridgeFixture(facade, undefined, {
      runControl,
      activityLog,
      onTreeSignal: () => void order.push("process-ended"),
      historyResponseFactory: () =>
        Promise.resolve(v2Envelope(completedTurnHistory().slice(0, 1).reverse())),
    });
    try {
      await expect(
        fixture.runtime.runPort.submitTask(FIXTURE_RUN_ID, "a task that never settles"),
      ).resolves.toBe(true);
      const waiting = fixture.runtime.runPort
        .waitForTerminal(FIXTURE_RUN_ID, new AbortController().signal)
        .then(() => order.push("wait-released"));
      const unread = runControl.statusResponses.length;
      timeouts = vi.spyOn(AbortSignal, "timeout");
      await expect(fixture.runtime.manager.stop(FIXTURE_RUN_ID)).resolves.toMatchObject({
        ok: true,
      });
      // It kept asking while the turn was busy, then gave up: the stop above resolved all the same.
      expect(runControl.statusResponses.length).toBeLessThan(unread - 1);
      expect(timeouts).toHaveBeenCalledWith(OPENCODE_STOP_QUIESCE_TIMEOUT_MS);
      await waiting;
      expect(order.slice(0, 2)).toEqual(["wait-released", "process-ended"]);
      expect(activityLog.events).toContainEqual(
        expect.objectContaining({
          op: "coding-runtime.native-session-tree.observed",
          level: "warn",
          correlationId: FIXTURE_RUN_ID,
          extra: expect.objectContaining({ phase: "unsettled", primaryActive: true }) as unknown,
        }),
      );
      expect(runControl.statusResponses.length).toBeGreaterThan(1);
    } finally {
      timeouts?.mockRestore();
      await fixture.stop();
    }
  });

  it("records a body-free diagnostic when the interrupt of a stopping task throws", async () => {
    const records: Parameters<ServerDiagnosticSink["record"]>[0][] = [];
    const runControl = {
      promptBodies: [] as string[],
      abortSessions: [] as string[],
      interruptFailureStatus: 500,
      statusResponses: [{}, { ses_tool: { type: "busy" } }] as unknown[],
    };
    const fixture = await startBridgeFixture(facade, undefined, {
      runControl,
      diagnostics: {
        record: (record): void => {
          records.push(record);
        },
      },
      historyResponseFactory: () =>
        Promise.resolve(v2Envelope(completedTurnHistory().slice(0, 1).reverse())),
    });
    try {
      await expect(
        fixture.runtime.runPort.submitTask(FIXTURE_RUN_ID, "bounded abort task"),
      ).resolves.toBe(true);
      await expect(fixture.runtime.runPort.abortTask(FIXTURE_RUN_ID)).resolves.toBe(false);
      expect(records).toEqual([
        expect.objectContaining({
          correlationId: FIXTURE_RUN_ID,
          operation: "coding-runtime.opencode-composition",
          source: "opencode-runtime-composition.task-abort",
          message: "server-operation-failed",
          code: "task-abort",
        }),
      ]);
      expect(JSON.stringify(records)).not.toContain("SENTINEL_INTERRUPT_BODY");
    } finally {
      await fixture.stop();
    }
  });

  it("closes the adapter and records the cause when the handshake throws after the adapter started", async () => {
    const records: Parameters<ServerDiagnosticSink["record"]>[0][] = [];
    let sseCancellations = 0;
    const fixture = await startBridgeFixture(
      { execute: () => Promise.resolve({ status: "observed", evidence: [] }) },
      undefined,
      {
        expectedStart: expect.objectContaining({ ok: false }) as Readonly<Record<string, unknown>>,
        diagnostics: {
          record: (record): void => {
            records.push(record);
          },
        },
        safeActivity: {
          arm: (): void => {
            throw new Error("SENTINEL_ARM_BODY");
          },
          clear: vi.fn(),
          ingest: () => true,
          recordDrops: vi.fn(),
          settleTool: vi.fn(),
        },
        onSseCancel: (): void => {
          sseCancellations += 1;
        },
      },
    );
    try {
      expect(sseCancellations).toBe(1);
      expect(records).toContainEqual(
        expect.objectContaining({
          correlationId: FIXTURE_RUN_ID,
          operation: "coding-runtime.opencode-composition",
          source: "opencode-runtime-composition.handshake",
        }),
      );
      expect(JSON.stringify(records)).not.toContain("SENTINEL_ARM_BODY");
    } finally {
      await fixture.stop();
    }
  });

  it("closes a failed handshake's adapter once and records one diagnostic when its close throws", async () => {
    const module = await import("./opencodeRuntimeAdapter.js");
    const createAdapter = module.createOpenCodeRuntimeAdapter;
    const closing = vi.fn();
    const spy = vi.spyOn(module, "createOpenCodeRuntimeAdapter").mockImplementation((input) => ({
      ...createAdapter(input),
      start: (): ReturnType<ReturnType<typeof createAdapter>["start"]> =>
        Promise.resolve({ ok: false, phase: "readiness" } as never),
      close: (): Promise<void> => {
        closing();
        return Promise.reject(new Error("SENTINEL_CLOSE_BODY"));
      },
    }));
    const records: Parameters<ServerDiagnosticSink["record"]>[0][] = [];
    const fixture = await startBridgeFixture(
      { execute: () => Promise.resolve({ status: "observed", evidence: [] }) },
      undefined,
      {
        expectedStart: expect.objectContaining({ ok: false }) as Readonly<Record<string, unknown>>,
        diagnostics: {
          record: (record): void => {
            records.push(record);
          },
        },
      },
    );
    try {
      expect(closing).toHaveBeenCalledOnce();
      const handshake = records.filter((record) =>
        record.source.startsWith("opencode-runtime-composition.handshake"),
      );
      expect(handshake).toHaveLength(1);
      expect(JSON.stringify(records)).not.toContain("SENTINEL_CLOSE_BODY");
    } finally {
      spy.mockRestore();
      await fixture.stop();
    }
  });

  it("exposes only fixed-session questions through bounded answer and reject run controls", async () => {
    const questionRequests: {
      readonly method: string;
      readonly path: string;
      readonly body?: string;
    }[] = [];
    const pending = [
      {
        id: "frm_fixed",
        sessionID: "ses_tool",
        title: "Approval",
        fields: [
          {
            key: "decision",
            title: "Approval",
            description: "Approve the bounded edit?",
            type: "string",
            options: [{ label: "Approve", value: "approved", description: "Continue" }],
          },
        ],
      },
      {
        id: "frm_other",
        sessionID: "ses_other",
        title: "Other",
        fields: [{ key: "decision", title: "Other", type: "string" }],
      },
    ];
    const fixture = await startBridgeFixture(facade, undefined, {
      runControl: {
        promptBodies: [],
        abortSessions: [],
        statusResponses: [{}],
        questionResponses: [pending],
        questionRequests,
      },
    });
    try {
      await expect(fixture.runtime.runPort.listQuestions("unknown-run")).resolves.toEqual([]);
      await expect(fixture.runtime.runPort.listQuestions(FIXTURE_RUN_ID)).resolves.toEqual([
        {
          id: "que_fixed",
          sessionID: "ses_tool",
          questions: [
            {
              question: "Approve the bounded edit?",
              header: "Approval",
              options: [{ label: "Approve", description: "Continue" }],
              multiple: false,
              custom: false,
            },
          ],
        },
      ]);
      await expect(
        fixture.runtime.runPort.answerQuestion(FIXTURE_RUN_ID, "que_other", [["Approve"]]),
      ).resolves.toBe(false);
      await expect(
        fixture.runtime.runPort.answerQuestion(FIXTURE_RUN_ID, "que_fixed", []),
      ).rejects.toThrow("question-answer-rejected");
      expect(questionRequests).toEqual([]);
      await expect(
        fixture.runtime.runPort.rejectQuestion("unknown-run", "que_fixed"),
      ).resolves.toBe(false);
      await expect(
        fixture.runtime.runPort.answerQuestion(FIXTURE_RUN_ID, "que_fixed", [["Approve"]]),
      ).resolves.toBe(true);
      await expect(
        fixture.runtime.runPort.rejectQuestion(FIXTURE_RUN_ID, "que_fixed"),
      ).resolves.toBe(true);
      expect(questionRequests).toEqual([
        {
          method: "POST",
          path: "/api/session/ses_tool/form/frm_fixed/reply",
          body: '{"answer":{"decision":"approved"}}',
        },
        { method: "DELETE", path: "/api/session/ses_tool/form/frm_fixed" },
      ]);
      expect(JSON.stringify(questionRequests)).not.toContain("Approve the bounded edit?");
    } finally {
      await fixture.stop();
    }
  });

  it.each(["list", "answer", "reject"] as const)(
    "propagates V2 %s transport failures with redacted run evidence",
    async (operation) => {
      const diagnostics = persistedDiagnostics();
      const fixture = await startBridgeFixture(facade, undefined, {
        diagnostics: diagnostics.sink,
        runControl: {
          promptBodies: [],
          abortSessions: [],
          statusResponses: [{}],
          questionResponses: [{ privateContent: "PRIVATE_FORM_CONTENT" }],
        },
      });
      try {
        const port = fixture.runtime.runPort;
        const request =
          operation === "list"
            ? port.listQuestions(FIXTURE_RUN_ID)
            : operation === "answer"
              ? port.answerQuestion(FIXTURE_RUN_ID, "que_fixed", [["Approve"]])
              : port.rejectQuestion(FIXTURE_RUN_ID, "que_fixed");
        await expect(request).rejects.toThrow();
        const persisted = diagnostics.read();
        const record = expectPersistedDiagnostic(persisted, "opencode.turn");
        expect(record).toMatchObject({
          diagnosticOperation: "coding-runtime.opencode-composition",
          diagnosticSummary: "runtime-turn-failed",
        });
        expect(record.code).toMatch(/^stage=question:/u);
        expect(persisted).not.toContain("PRIVATE_FORM_CONTENT");
      } finally {
        await fixture.stop();
      }
    },
  );

  // Pins the post-await readiness re-check in answerQuestion (opencodeRuntimeComposition.ts):
  // `readyRun` hands back a live reference into the SAME mutable run record kept in the
  // composition's internal map, so a concurrent dispose that completes while the run's own
  // listQuestions() round trip is still in flight is visible on that reference the instant it
  // resolves, even though nothing re-fetches the run from the map. Before #3384 batch-6 fixed
  // `ReadyRun.ready`'s type from the literal `true` to `boolean`, TypeScript treated that
  // re-check as provably always false, which made `@typescript-eslint/no-unnecessary-condition`
  // flag it as dead code -- a lint-driven "cleanup" that deleted it would have let an
  // already-disposed run answer a question it no longer owns.
  it("fails closed when the run is disposed while its question list is still in flight", async () => {
    const questionRequests: {
      readonly method: string;
      readonly path: string;
      readonly body?: string;
    }[] = [];
    const pending = [
      {
        id: "frm_fixed",
        sessionID: "ses_tool",
        title: "Approval",
        fields: [
          {
            key: "decision",
            title: "Approval",
            description: "Approve the bounded edit?",
            type: "string",
            options: [{ label: "Approve", value: "approved", description: "Continue" }],
          },
        ],
      },
    ];
    const runtimeRef: { current?: OpenCodeRuntimeComposition } = {};
    let disposedOnce = false;
    const fixture = await startBridgeFixture(facade, undefined, {
      runControl: {
        promptBodies: [],
        abortSessions: [],
        statusResponses: [{}],
        questionResponses: [pending],
        questionRequests,
        onQuestionListFetch: async (): Promise<void> => {
          if (disposedOnce) return;
          disposedOnce = true;
          await runtimeRef.current?.manager.stop(FIXTURE_RUN_ID);
        },
      },
    });
    runtimeRef.current = fixture.runtime;
    try {
      await expect(
        fixture.runtime.runPort.answerQuestion(FIXTURE_RUN_ID, "que_fixed", [["Approve"]]),
      ).resolves.toBe(false);
      expect(questionRequests).toEqual([]);
    } finally {
      await fixture.stop();
    }
  });

  // PR #4064 (P1): a run's session tree is its primary session and the subagent sessions the
  // original runtime opened under it. The run is over only when none of them runs, and a native
  // question of any of them reaches the human.
  describe("the native session tree (PR #4064)", () => {
    const nativeForm = (id: string, sessionID: string): Record<string, unknown> => ({
      id,
      sessionID,
      title: "Choice",
      fields: [
        {
          key: "choice",
          title: "Choice",
          description: `Which one? (${id})`,
          type: "string",
          options: [{ label: "Blue", value: "blue", description: "First" }],
        },
      ],
    });

    async function withChildren(
      control: {
        readonly runControl: NonNullable<
          NonNullable<Parameters<typeof startBridgeFixture>[2]>["runControl"]
        >;
        readonly historyResponseFactory?: () => Promise<Response>;
      },
      body: (
        fixture: Awaited<ReturnType<typeof startBridgeFixture>>,
        activityLog: ReturnType<typeof createBufferedServerLogSink>,
      ) => Promise<void>,
    ): Promise<void> {
      const activityLog = createBufferedServerLogSink();
      const childSessions: Record<string, unknown>[] = [];
      const fixture = await startBridgeFixture(facade, undefined, {
        ...control,
        childSessions,
        activityLog,
      });
      const workspaceRoot = fixture.preparation.env.KEIKO_CODING_WORKSPACE_ROOT ?? "";
      childSessions.push(
        { id: "ses_child", parentID: "ses_tool", location: { directory: workspaceRoot } },
        { id: "ses_elsewhere", parentID: "ses_tool", location: { directory: "/elsewhere" } },
        { id: "ses_foreign", location: { directory: workspaceRoot } },
      );
      try {
        await body(fixture, activityLog);
      } finally {
        await fixture.stop();
      }
    }

    it("lists, answers and rejects the questions of an admitted child, and no foreign session's", async () => {
      const questionRequests: { method: string; path: string; body?: string }[] = [];
      await withChildren(
        {
          runControl: {
            promptBodies: [],
            abortSessions: [],
            statusResponses: [{}],
            questionResponses: [
              [
                nativeForm("frm_primary", "ses_tool"),
                nativeForm("frm_child", "ses_child"),
                nativeForm("frm_elsewhere", "ses_elsewhere"),
                nativeForm("frm_foreign", "ses_foreign"),
              ],
            ],
            questionRequests,
          },
        },
        async ({ runtime }, activityLog) => {
          const port = runtime.runPort;
          const listed = await port.listQuestions(FIXTURE_RUN_ID);
          expect(listed.map(({ id, sessionID }) => [id, sessionID])).toEqual([
            ["que_primary", "ses_tool"],
            ["que_child", "ses_child"],
          ]);
          await expect(port.answerQuestion(FIXTURE_RUN_ID, "que_child", [["Blue"]])).resolves.toBe(
            true,
          );
          await expect(port.rejectQuestion(FIXTURE_RUN_ID, "que_child")).resolves.toBe(true);
          // Another session's form is refused whichever way it is reached.
          for (const id of ["que_elsewhere", "que_foreign"]) {
            await expect(port.answerQuestion(FIXTURE_RUN_ID, id, [["Blue"]])).resolves.toBe(false);
            await expect(port.rejectQuestion(FIXTURE_RUN_ID, id)).resolves.toBe(false);
          }
          expect(questionRequests).toEqual([
            {
              method: "POST",
              path: "/api/session/ses_child/form/frm_child/reply",
              body: '{"answer":{"choice":"blue"}}',
            },
            { method: "DELETE", path: "/api/session/ses_child/form/frm_child" },
          ]);
          const routed = activityLog.events.filter(
            (event) => event.op === "coding-runtime.native-question.routed",
          );
          expect(routed.map((event) => event.extra)).toEqual([
            expect.objectContaining({ action: "list", childFormCount: 1, formCount: 4 }),
            expect.objectContaining({
              action: "answer",
              outcome: "answered",
              sessionRelation: "child",
            }),
            expect.objectContaining({
              action: "reject",
              outcome: "rejected",
              sessionRelation: "child",
            }),
            ...Array.from({ length: 4 }, (): unknown =>
              expect.objectContaining({ outcome: "refused", refusal: "foreign-session" }),
            ),
          ]);
          expect(routed.every((event) => event.correlationId === FIXTURE_RUN_ID)).toBe(true);
          expect(JSON.stringify(routed)).not.toMatch(/ses_|frm_|que_|Which one/u);
        },
      );
    });

    it("keeps the run open while an owned child runs, and settles once it ended", async () => {
      let history: readonly Readonly<Record<string, unknown>>[] = completedTurnHistory().slice(
        0,
        1,
      );
      const statusResponses: unknown[] = [{ ses_child: { type: "busy" } }];
      await withChildren(
        {
          runControl: { promptBodies: [], abortSessions: [], statusResponses },
          historyResponseFactory: () => Promise.resolve(v2Envelope(history.slice().reverse())),
        },
        async ({ runtime }, activityLog) => {
          await expect(runtime.runPort.submitTask(FIXTURE_RUN_ID, "bounded task")).resolves.toBe(
            true,
          );
          // The primary finished its turn; its subagent still runs.
          history = completedTurnHistory();
          let settled = false;
          const terminal = runtime.runPort
            .waitForTerminal(FIXTURE_RUN_ID, AbortSignal.timeout(10_000))
            .finally(() => {
              settled = true;
            });
          await new Promise<void>((resolve) => setTimeout(resolve, 700));
          expect(settled).toBe(false);
          statusResponses[0] = {};
          await expect(terminal).resolves.toBe(true);
          const phases = activityLog.events
            .filter((event) => event.op === "coding-runtime.native-session-tree.observed")
            .map((event) => event.extra?.phase);
          expect(phases).toEqual(["held", "released"]);
        },
      );
    });

    // #3901 AC3: a background shell job the turn started keeps the run open until it ended.
    it("keeps the run open while its background shell job runs, and settles once it ended", async () => {
      let history: readonly Readonly<Record<string, unknown>>[] = completedTurnHistory().slice(
        0,
        1,
      );
      let shells: unknown[] = [];
      await withChildren(
        {
          runControl: {
            promptBodies: [],
            abortSessions: [],
            statusResponses: [{}],
            shellResponses: () => shells,
          },
          historyResponseFactory: () => Promise.resolve(v2Envelope(history.slice().reverse())),
        },
        async ({ runtime }, activityLog) => {
          await expect(runtime.runPort.submitTask(FIXTURE_RUN_ID, "bounded task")).resolves.toBe(
            true,
          );
          // The primary finished its turn; the job it started in the background still runs.
          shells = [{ id: "sh_job", status: "running", metadata: { sessionID: "ses_tool" } }];
          history = completedTurnHistory();
          let settled = false;
          const terminal = runtime.runPort
            .waitForTerminal(FIXTURE_RUN_ID, AbortSignal.timeout(10_000))
            .finally(() => {
              settled = true;
            });
          await new Promise<void>((resolve) => setTimeout(resolve, 700));
          expect(settled).toBe(false);
          shells = [];
          await expect(terminal).resolves.toBe(true);
          const lines = activityLog.events
            .filter((event) => event.op === "coding-runtime.native-session-tree.observed")
            .map((event) => event.extra);
          expect(lines).toEqual([
            expect.objectContaining({ phase: "held", activeShellCount: 1 }),
            expect.objectContaining({ phase: "released" }),
          ]);
        },
      );
    });

    it("is not kept open by an active session that is not the run's", async () => {
      let history: readonly Readonly<Record<string, unknown>>[] = completedTurnHistory().slice(
        0,
        1,
      );
      await withChildren(
        {
          runControl: {
            promptBodies: [],
            abortSessions: [],
            statusResponses: [{ ses_foreign: { type: "busy" } }],
          },
          historyResponseFactory: () => Promise.resolve(v2Envelope(history.slice().reverse())),
        },
        async ({ runtime }) => {
          await expect(runtime.runPort.submitTask(FIXTURE_RUN_ID, "bounded task")).resolves.toBe(
            true,
          );
          history = completedTurnHistory();
          await expect(
            runtime.runPort.waitForTerminal(FIXTURE_RUN_ID, AbortSignal.timeout(5_000)),
          ).resolves.toBe(true);
        },
      );
    });

    it("interrupts the owned children when a turn is stopped, and no other session", async () => {
      const abortSessions: string[] = [];
      const statusResponses: unknown[] = [{}];
      await withChildren(
        { runControl: { promptBodies: [], abortSessions, statusResponses } },
        async ({ runtime }, activityLog) => {
          // The child runs on the first read; it and the primary are quiet on the next two.
          statusResponses.splice(
            0,
            1,
            { ses_child: { type: "busy" }, ses_foreign: { type: "busy" } },
            {},
            {},
          );
          await expect(runtime.runPort.abortTask(FIXTURE_RUN_ID)).resolves.toBe(true);
          expect(abortSessions).toEqual(["ses_tool", "ses_child"]);
          expect(
            activityLog.events
              .filter((event) => event.op === "coding-runtime.native-session-tree.observed")
              .map((event) => event.extra),
          ).toEqual([expect.objectContaining({ phase: "interrupted", activeChildCount: 1 })]);
        },
      );
    });
  });
});

/** The Jira Pods service with the custody graph attached for one bound, verified Pod. */
function attachedJiraPods(binding: {
  readonly podId: string;
  readonly authenticationGeneration: number;
  readonly verificationRevision: number;
}): ReturnType<typeof createCodingJiraPods> {
  const pods = createCodingJiraPods(undefined);
  pods.attach({
    store: templateFreeStore(),
    serverPrincipal: () => "operator-principal",
    atlassianConnectorCredentials: {
      custody: {
        list: () => [
          {
            schemaVersion: "1",
            authRef: "synthetic-credential",
            displayName: "Synthetic Jira",
            baseUrl: "https://jira.example.invalid",
            createdAt: 1,
            generation: binding.authenticationGeneration,
            provider: "jira",
            deployment: "data-center",
            authScheme: "bearer-pat",
            livePod: {
              podId: binding.podId,
              ownerDigest: createHash("sha256").update("operator-principal").digest("hex"),
              creationRequestId: "d5f5681e-ce98-4c3c-b27e-51d707c9d019",
              verificationRevision: binding.verificationRevision,
              verificationInProgress: false,
              verificationStatus: "ok",
            },
          },
        ],
      } as unknown as NonNullable<CodingJiraPodDeps["atlassianConnectorCredentials"]>["custody"],
      httpBodyPortFactory: (): AtlassianHttpBodyPort => () =>
        Promise.resolve({ kind: "network-error" }),
    },
  });
  return pods;
}

describe("native policy asks on the tool bridge (#3897 review)", () => {
  const completed = {
    status: "completed" as const,
    evidence: [],
    read: { text: "fixture", byteCount: 7, digest: "f".repeat(64) },
  };
  const authorized = { authorization: `Bearer ${TOOL_CAPABILITY}` };
  const nativeAsk = (
    sessionID: string,
    permission = "read",
    source?: { readonly messageID: string; readonly id: string },
  ): string =>
    JSON.stringify({
      action: "native-policy",
      runId: FIXTURE_RUN_ID,
      sessionID,
      permission,
      resources: ["src/index.ts"],
      configured: "allow",
      ...(source === undefined ? {} : { source: { type: "tool", ...source } }),
    });
  type NativeAdmit = NonNullable<CodingToolFacade["nativeEffect"]>["admit"];
  const CHARGED = { ok: true, charge: "charged" } as const;
  const admitWith = (result: ReturnType<NativeAdmit>): Mock<NativeAdmit> =>
    vi.fn<NativeAdmit>(() => result);
  const facadeWith = (
    admit: NativeAdmit | undefined,
    nativeSettlement?: CodingToolFacade["nativeSettlement"],
  ): CodingToolFacade => ({
    execute: vi.fn(() => Promise.resolve(completed)),
    ...(admit === undefined ? {} : { nativeEffect: { admit } }),
    ...(nativeSettlement === undefined ? {} : { nativeSettlement }),
  });

  it("releases an allowed effect only after the facade's live authority owner admits it", async () => {
    const admit = admitWith(CHARGED);
    const fixture = await startBridgeFixture(facadeWith(admit), undefined, {
      mode: "supervised-coding",
    });
    try {
      const response = await fixture.runtime.toolBridge.handle({
        method: "POST",
        headers: new Headers(authorized),
        body: nativeAsk("ses_tool"),
      });
      expect(response).toMatchObject({ status: 200, body: '{"effect":"allow"}' });
      expect(admit).toHaveBeenCalledOnce();
      const admitted = admit.mock.calls[0]?.[0];
      expect(admitted).toMatchObject({
        actionClass: "workspace-read",
        capability: TOOL_CAPABILITY,
      });
      // A check that names no tool invocation (no `source`) carries no invocation identity.
      expect(admitted?.invocation).toBeUndefined();
    } finally {
      await fixture.stop();
    }
  });

  // A search or listing returns files no permission question named: the plugin asks which of them
  // a `read` of the run would refuse.
  // One fact per run: a sandboxed native run has no shell, in its config, policy,
  // formatter, guidance and local programs.
  it.each(["sandbox", "standalone"] as const)(
    "gives a %s native run the shell its isolation allows",
    async (toolIsolation) => {
      const activityLog = createBufferedServerLogSink();
      const fixture = await startBridgeFixture(facadeWith(admitWith(CHARGED)), undefined, {
        mode: "autonomous-delivery",
        readToolProfile: () => "native",
        toolIsolation,
        activityLog,
        mcpPlatform: "darwin",
        mcpServers: () => [
          {
            name: "docs",
            description: undefined,
            enabled: true,
            transport: { kind: "local", command: ["docs-mcp"], environment: {} },
            tools: { search: "read" },
          },
        ],
      });
      try {
        const config = join(
          fixture.stateBaseRoot,
          openCodeRunStateName(FIXTURE_RUN_ID, true),
          "config",
          "opencode",
          "opencode.json",
        );
        const { permissions, formatter } = JSON.parse(readFileSync(config, "utf8")) as {
          permissions: readonly { action: string; effect: string }[];
          formatter: unknown;
        };
        const { mcp } = JSON.parse(fixture.preparation.env.OPENCODE_CONFIG_CONTENT ?? "null") as {
          mcp: { servers: Readonly<Record<string, unknown>> };
        };
        const sandboxed = toolIsolation === "sandbox";
        // The run keeps the configuration it started with, and its data stays near its root.
        expect(fixture.preparation.env).toMatchObject({
          OPENCODE_DISABLE_FILEWATCHER: "true",
          XDG_DATA_HOME: join(
            fixture.stateBaseRoot,
            openCodeRunStateName(FIXTURE_RUN_ID, true),
            "d",
          ),
        });
        expectNoRunSecretOnDisk(
          join(fixture.stateBaseRoot, openCodeRunStateName(FIXTURE_RUN_ID, true)),
          fixture.preparation.env,
        );
        expect(Object.keys(mcp.servers)).toEqual(sandboxed ? [] : ["docs"]);
        const lines = activityLog.events;
        expect(
          lines.find((line) => line.op === "coding-runtime.native-mcp-local.refused")?.extra
            ?.reason,
        ).toBe(sandboxed ? "sandboxed-run" : undefined);
        expect(
          lines
            .map((line) => line.extra?.nativeContextSha256)
            .find((digest) => digest !== undefined),
        ).toBe(
          openCodeNativeContextFacts(sandboxed ? "native-without-shell" : "native-windows")
            .nativeContextSha256,
        );
        expect(permissions.some(({ action }) => action === "shell")).toBe(sandboxed);
        expect(formatter === false).toBe(sandboxed);
        // The policy admits the place where this run's runtime saves the output it shortened.
        const output = join(
          openCodeDataDirectory(
            join(fixture.stateBaseRoot, openCodeRunStateName(FIXTURE_RUN_ID, true)),
            toolIsolation,
          ),
          "tool-output",
        );
        mkdirSync(output, { recursive: true });
        writeFileSync(join(output, "tool_0123456789ab"), "line 1\n");
        const saved = await fixture.runtime.toolBridge.handle({
          method: "POST",
          headers: new Headers(authorized),
          body: JSON.stringify({
            action: "native-policy",
            runId: FIXTURE_RUN_ID,
            sessionID: "ses_tool",
            permission: "read",
            configured: "ask",
            resources: [join(output, "tool_0123456789ab")],
            source: { type: "tool", messageID: "msg_assistant", id: "call_read" },
          }),
        });
        expect(JSON.parse(saved.body)).toMatchObject({ effect: "allow" });
        const response = await fixture.runtime.toolBridge.handle({
          method: "POST",
          headers: new Headers(authorized),
          body: JSON.stringify({
            action: "native-policy",
            runId: FIXTURE_RUN_ID,
            sessionID: "ses_tool",
            permission: "shell",
            configured: "ask",
            resources: ["npm test"],
            shellLines: ["npm test"],
            source: { type: "tool", messageID: "msg_assistant", id: "call_shell" },
          }),
        });
        expect(JSON.parse(response.body)).toMatchObject({
          effect: sandboxed ? "deny" : "allow",
        });
        // Either Windows run searches with Keiko's tools, so the policy refuses the runtime's own.
        for (const permission of ["grep", "glob"]) {
          const search = await fixture.runtime.toolBridge.handle({
            method: "POST",
            headers: new Headers(authorized),
            body: JSON.stringify({
              action: "native-policy",
              runId: FIXTURE_RUN_ID,
              sessionID: "ses_tool",
              permission,
              configured: "ask",
              resources: ["needle"],
              source: { type: "tool", messageID: "msg_assistant", id: `call_${permission}` },
            }),
          });
          expect(JSON.parse(search.body), permission).toMatchObject({ effect: "deny" });
        }
      } finally {
        await fixture.stop();
      }
    },
  );

  // Windows confines nothing behind a shell line, so a project check there needs the person's trust
  // in the project's scripts. The question is the one Keiko's own check asks.
  it.each([
    { os: "win32", trusted: false, grants: true, asked: 1, effect: "allow" },
    { os: "win32", trusted: true, grants: false, asked: 0, effect: "allow" },
    { os: "darwin", trusted: false, grants: false, asked: 0, effect: "allow" },
  ] as const)(
    "asks for script trust before a project check ($os, trusted $trusted)",
    async ({ os, trusted, grants, asked, effect }) => {
      const ask = vi.fn(() => Promise.resolve(grants));
      const fixture = await startBridgeFixture(facadeWith(admitWith(CHARGED)), undefined, {
        mode: "supervised-coding",
        readToolProfile: () => "native",
        toolIsolation: "standalone",
        projectScripts: { trusted: () => trusted, ask },
      });
      const platform = Object.getOwnPropertyDescriptor(process, "platform");
      try {
        Object.defineProperty(process, "platform", { ...platform, value: os });
        const response = await fixture.runtime.toolBridge.handle({
          method: "POST",
          headers: new Headers(authorized),
          body: JSON.stringify({
            action: "native-policy",
            runId: FIXTURE_RUN_ID,
            sessionID: "ses_tool",
            permission: "shell",
            configured: "ask",
            resources: ["npm test"],
            shellLines: ["npm test"],
            source: { type: "tool", messageID: "msg_assistant", id: "call_shell" },
          }),
        });
        expect(JSON.parse(response.body)).toMatchObject({ effect });
        expect(ask).toHaveBeenCalledTimes(asked);
      } finally {
        if (platform !== undefined) Object.defineProperty(process, "platform", platform);
        await fixture.stop();
      }
    },
  );

  // The question about script trust may stay open for a long time. The card that follows it must be
  // timed from the moment it is shown, not from before the question.
  it("times the command card from after an unanswered script trust question", async () => {
    const runtimeEvents: CodingWorkbenchRuntimeEvent[] = [];
    const later = Date.now() + 2 * 60 * 60 * 1000;
    const clock = vi.spyOn(Date, "now");
    const ask = vi.fn(() => {
      clock.mockReturnValue(later);
      return Promise.resolve(false);
    });
    const fixture = await startBridgeFixture(facadeWith(admitWith(CHARGED)), undefined, {
      mode: "supervised-coding",
      runtimeEvents,
      readToolProfile: () => "native",
      toolIsolation: "standalone",
      projectScripts: { trusted: () => false, ask },
    });
    const platform = Object.getOwnPropertyDescriptor(process, "platform");
    try {
      Object.defineProperty(process, "platform", { ...platform, value: "win32" });
      void fixture.runtime.toolBridge.handle({
        method: "POST",
        headers: new Headers(authorized),
        body: JSON.stringify({
          action: "native-policy",
          runId: FIXTURE_RUN_ID,
          sessionID: "ses_tool",
          permission: "shell",
          configured: "ask",
          resources: ["npm test"],
          shellLines: ["npm test"],
          source: { type: "tool", messageID: "msg_assistant", id: "call_shell" },
        }),
      });
      await vi.waitFor(() => {
        expect(runtimeEvents.some((event) => event.kind === "permission-requested")).toBe(true);
      });
      const card = runtimeEvents.find(
        (event) => event.kind === "permission-requested",
      )?.permissionRequest;
      if (card === undefined || Array.isArray(card)) throw new Error("expected a permission card");
      expect(Date.parse(card.expiresAt)).toBeGreaterThan(later);
    } finally {
      clock.mockRestore();
      if (platform !== undefined) Object.defineProperty(process, "platform", platform);
      await fixture.stop();
    }
  });

  it("says which returned paths a read of the run would refuse, and records the count", async () => {
    const activityLog = createBufferedServerLogSink();
    const fixture = await startBridgeFixture(facadeWith(admitWith(CHARGED)), undefined, {
      mode: "autonomous-delivery",
      activityLog,
    });
    const ask = (
      sessionID: string,
      paths: readonly string[],
      signal?: AbortSignal,
    ): ReturnType<typeof fixture.runtime.toolBridge.handle> =>
      fixture.runtime.toolBridge.handle({
        method: "POST",
        headers: new Headers(authorized),
        ...(signal === undefined ? {} : { signal }),
        body: JSON.stringify({
          action: "native-result-paths",
          runId: FIXTURE_RUN_ID,
          sessionID,
          paths,
        }),
      });
    try {
      const paths = ["src/index.ts", ".env", "../outside.txt", "config/.env.local"];
      await expect(ask("ses_tool", paths)).resolves.toMatchObject({
        status: 200,
        body: '{"excluded":[1,2,3]}',
      });
      await expect(ask("ses_other", paths)).resolves.toMatchObject({ status: 403 });
      const request = new AbortController();
      const cancelled = ask("ses_tool", ["src/index.ts"], request.signal);
      request.abort();
      await expect(cancelled).resolves.toMatchObject({ status: 403 });
      const line = activityLog.events.find(
        (event) => event.op === "coding-runtime.native-result.filtered",
      );
      if (line === undefined) throw new Error("log");
      expect(
        expectActivityLogProof(
          "coding-runtime.native-result.filtered.emitted-line",
          formatActivityLogProofLine(line),
        ),
      ).toMatchObject({ checkedCount: 4, excludedCount: 3 });
      expect(JSON.stringify(activityLog.events)).not.toContain(".env.local");
    } finally {
      await fixture.stop();
    }
  });

  // #3903 AC4: the run's own session may move inside the workspace; the tree records each directory,
  // and once it holds its bound, a move to yet another one is refused rather than lost track of.
  it("admits the run's own session move inside the workspace up to the tree's bound", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-bridge-move-")));
    const workspaceRoot = join(root, "workspace");
    for (let index = 0; index <= NATIVE_SESSION_LOCATION_MAX; index += 1)
      mkdirSync(join(workspaceRoot, `d${String(index)}`), { recursive: true });
    const fixture = await startBridgeFixture(facadeWith(admitWith(CHARGED)), undefined, {
      mode: "governed-assist",
      workspaceRoot,
    });
    const move = (
      name: string,
      targetSessionID?: string,
    ): ReturnType<typeof fixture.runtime.toolBridge.handle> =>
      fixture.runtime.toolBridge.handle({
        method: "POST",
        headers: new Headers(authorized),
        body: JSON.stringify({
          action: "native-policy",
          runId: FIXTURE_RUN_ID,
          sessionID: "ses_tool",
          permission: "opencode_session_move",
          resources: [join(workspaceRoot, name)],
          configured: "ask",
          ...(targetSessionID === undefined ? {} : { targetSessionID }),
        }),
      });
    try {
      for (let index = 0; index < NATIVE_SESSION_LOCATION_MAX; index += 1)
        await expect(move(`d${String(index)}`)).resolves.toMatchObject({
          status: 200,
          body: '{"effect":"allow"}',
        });
      // A directory the tree already follows stays admitted; one more is refused.
      await expect(move("d0")).resolves.toMatchObject({ body: '{"effect":"allow"}' });
      const refused = await move(`d${String(NATIVE_SESSION_LOCATION_MAX)}`);
      expect(refused.body).toContain("bound of working directories");
      expect((await move("d0", "ses_other")).body).toContain("only its own working directory");
    } finally {
      await fixture.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  // #3903 AC4: an approved Code Mode `worktree_create` becomes a managed task workspace; the
  // producer's own unmanaged worktree call never runs, not even after the human approved it.
  describe("Code Mode worktree creation through the managed owner (#3903 AC4)", () => {
    const worktreeAsk = (name: string): string =>
      JSON.stringify({
        action: "native-policy",
        runId: FIXTURE_RUN_ID,
        sessionID: "ses_tool",
        permission: "opencode_worktree_create",
        resources: [name],
        configured: "ask",
        source: { type: "tool", messageID: "msg_worktree", id: "call_worktree" },
      });
    const provisioned = vi.fn<NativeWorktreeProvisionPort["provision"]>(() =>
      Promise.resolve({
        ok: true,
        taskId: "feature-x",
        branch: "keiko/task/feature-x-0a1b2c3d",
        created: true,
      }),
    );

    async function askedHuman(events: readonly CodingWorkbenchRuntimeEvent[]): Promise<string> {
      await vi.waitFor(() => {
        expect(events.some((event) => event.kind === "permission-requested")).toBe(true);
      });
      const permission = events.find(
        (event) => event.kind === "permission-requested",
      )?.permissionRequest;
      if (permission === undefined || Array.isArray(permission))
        throw new Error("expected a permission request");
      return permission.requestId;
    }

    async function decidedWorktree(
      reply: "once" | "reject",
      nativeWorktrees: NativeWorktreeProvisionPort | undefined,
    ): Promise<{
      readonly body: Readonly<Record<string, unknown>>;
      readonly decided: Readonly<Record<string, unknown>> | undefined;
    }> {
      const runtimeEvents: CodingWorkbenchRuntimeEvent[] = [];
      const activityLog = createBufferedServerLogSink();
      const fixture = await startBridgeFixture(facadeWith(admitWith(CHARGED)), undefined, {
        mode: "autonomous-delivery",
        runtimeEvents,
        activityLog,
        ...(nativeWorktrees === undefined ? {} : { nativeWorktrees }),
      });
      try {
        const answer = fixture.runtime.toolBridge.handle({
          method: "POST",
          headers: new Headers(authorized),
          body: worktreeAsk("feature-x"),
        });
        const requestId = await askedHuman(runtimeEvents);
        await expect(
          fixture.runtime.runPort.replyPermission(FIXTURE_RUN_ID, requestId, reply),
        ).resolves.toBe(true);
        const response = await answer;
        const decided = activityLog.events.find(
          (event) => event.op === "coding-runtime.native-policy.decided",
        )?.extra;
        return { body: JSON.parse(response.body) as Readonly<Record<string, unknown>>, decided };
      } finally {
        await fixture.stop();
      }
    }

    it("asks the human even in Full access, provisions the approved one and blocks the producer's call", async () => {
      provisioned.mockClear();
      const { body, decided } = await decidedWorktree("once", { provision: provisioned });
      expect(body).toMatchObject({
        effect: "deny",
        message: expect.stringContaining(
          'created the managed task workspace "feature-x"',
        ) as string,
      });
      expect(provisioned).toHaveBeenCalledExactlyOnceWith({
        runId: FIXTURE_RUN_ID,
        workspaceRoot: expect.any(String) as string,
        name: "feature-x",
        correlationId: FIXTURE_RUN_ID,
      });
      expect(decided).toMatchObject({
        permission: "opencode_worktree_create",
        effect: "ask",
        outcome: "approved",
        worktree: "provisioned",
      });
    });

    it("does not provision an approved worktree when the caller leaves during final admission", async () => {
      const runtimeEvents: CodingWorkbenchRuntimeEvent[] = [];
      const activityLog = createBufferedServerLogSink();
      const caller = new AbortController();
      const admit = admitWith(CHARGED);
      admit.mockImplementationOnce(() => {
        caller.abort();
        return CHARGED;
      });
      provisioned.mockClear();
      const fixture = await startBridgeFixture(facadeWith(admit), undefined, {
        mode: "autonomous-delivery",
        runtimeEvents,
        activityLog,
        nativeWorktrees: { provision: provisioned },
      });
      try {
        const answer = fixture.runtime.toolBridge.handle({
          method: "POST",
          headers: new Headers(authorized),
          body: worktreeAsk("feature-x"),
          signal: caller.signal,
        });
        const requestId = await askedHuman(runtimeEvents);
        expect(
          await fixture.runtime.runPort.replyPermission(FIXTURE_RUN_ID, requestId, "once"),
        ).toBe(true);
        const result = await answer;
        expect(admit).toHaveBeenCalledOnce();
        expect(provisioned).not.toHaveBeenCalled();
        expect(JSON.parse(result.body)).toMatchObject({ effect: "deny" });
        expect(
          activityLog.events.find((event) => event.op === "coding-runtime.native-policy.decided")
            ?.extra,
        ).toMatchObject({ outcome: "cancelled" });
      } finally {
        await fixture.stop();
      }
    });

    it("provisions nothing when the human declines", async () => {
      provisioned.mockClear();
      const { body, decided } = await decidedWorktree("reject", { provision: provisioned });
      expect(body).toMatchObject({ effect: "deny" });
      expect(provisioned).not.toHaveBeenCalled();
      expect(decided).not.toHaveProperty("worktree");
    });

    it("refuses an approved request the managed owner fails without an answer, and records why", async () => {
      const failing = vi.fn<NativeWorktreeProvisionPort["provision"]>(() =>
        Promise.reject(new Error("disk")),
      );
      const { body, decided } = await decidedWorktree("once", { provision: failing });
      expect(body).toMatchObject({
        effect: "deny",
        message: expect.stringContaining("could not be created") as string,
      });
      expect(decided).toMatchObject({ outcome: "approved", worktree: "provision-failed" });
    });

    it("refuses an approved request when no managed owner is composed", async () => {
      const { body, decided } = await decidedWorktree("once", undefined);
      expect(body).toMatchObject({
        effect: "deny",
        message: expect.stringContaining("not available here") as string,
      });
      expect(decided).toMatchObject({ outcome: "approved", worktree: "unavailable" });
    });
  });

  it("hands the measured size of an edit's diff to the authority owner with its invocation", async () => {
    const admit = admitWith(CHARGED);
    const fixture = await startBridgeFixture(facadeWith(admit), undefined, {
      mode: "autonomous-delivery",
    });
    try {
      const ask = JSON.parse(
        nativeAsk("ses_tool", "edit", { messageID: "msg_1", id: "call_1" }),
      ) as Readonly<Record<string, unknown>>;
      const response = await fixture.runtime.toolBridge.handle({
        method: "POST",
        headers: new Headers(authorized),
        body: JSON.stringify({ ...ask, patchBytes: 4_097 }),
      });
      expect(response).toMatchObject({ status: 200, body: '{"effect":"allow"}' });
      expect(admit.mock.calls[0]?.[0]).toMatchObject({
        actionClass: "workspace-write",
        patchBytes: 4_097,
        invocation: { sessionId: "ses_tool", messageId: "msg_1", callId: "call_1" },
      });
      const malformed = await fixture.runtime.toolBridge.handle({
        method: "POST",
        headers: new Headers(authorized),
        body: JSON.stringify({ ...ask, patchBytes: -1 }),
      });
      // An unmeasurable diff is no policy ask: it is never allowed and never reaches the owner.
      expect(malformed.body).not.toContain('"effect":"allow"');
      expect(admit).toHaveBeenCalledOnce();
    } finally {
      await fixture.stop();
    }
  });

  it("refuses the effect when the authority owner refuses it or is absent from the wiring", async () => {
    const admit = admitWith({ ok: false, reason: "authority-budget-exceeded" });
    const refused = await startBridgeFixture(facadeWith(admit), undefined, {
      mode: "supervised-coding",
    });
    try {
      const response = await refused.runtime.toolBridge.handle({
        method: "POST",
        headers: new Headers(authorized),
        body: nativeAsk("ses_tool"),
      });
      expect(response.status).toBe(200);
      expect(JSON.parse(response.body)).toMatchObject({ effect: "deny" });
      expect(JSON.stringify(response)).not.toContain("src/index.ts");
    } finally {
      await refused.stop();
    }
    const unwired = await startBridgeFixture(facadeWith(undefined), undefined, {
      mode: "autonomous-delivery",
    });
    try {
      const response = await unwired.runtime.toolBridge.handle({
        method: "POST",
        headers: new Headers(authorized),
        body: nativeAsk("ses_tool"),
      });
      expect(JSON.parse(response.body)).toMatchObject({ effect: "deny" });
    } finally {
      await unwired.stop();
    }
  });

  // #4271 A4: every admission reason used to read as "authority no longer valid or budget exhausted",
  // so a model whose edit was merely too large could not tell it should split the edit.
  it.each([
    ["patch-too-large", /smaller edits/u],
    ["authority-budget-exceeded", /budget/u],
    ["authority-expired", /expired/u],
    ["revoked", /revoked/u],
    ["action-not-authorized", /Authority Envelope/u],
    ["workspace-drift", /changed after its authority/u],
  ] as const)(
    "tells the model what to do next when the authority refuses with %s",
    async (reason, expected) => {
      const fixture = await startBridgeFixture(
        facadeWith(admitWith({ ok: false, reason })),
        undefined,
        { mode: "supervised-coding" },
      );
      try {
        const response = await fixture.runtime.toolBridge.handle({
          method: "POST",
          headers: new Headers(authorized),
          body: nativeAsk("ses_tool", "edit", { messageID: "msg_1", id: "call_1" }),
        });
        const answer = JSON.parse(response.body) as {
          readonly effect: string;
          readonly message: string;
        };
        expect(answer.effect).toBe("deny");
        expect(answer.message).toMatch(expected);
      } finally {
        await fixture.stop();
      }
    },
  );

  it("keeps a cancelled external-directory decision from granting its follow-up read", async () => {
    const external = realpathSync(mkdtempSync(join(tmpdir(), "keiko-external-root-")));
    const runtimeEvents: CodingWorkbenchRuntimeEvent[] = [];
    const caller = new AbortController();
    const admit = admitWith(CHARGED);
    admit.mockImplementationOnce(() => {
      caller.abort();
      return CHARGED;
    });
    const fixture = await startBridgeFixture(facadeWith(admit), undefined, {
      mode: "supervised-coding",
      runtimeEvents,
      externalReadRoots: [external],
    });
    const file = join(external, "note.txt");
    writeFileSync(file, "marker\n");
    const ask = (
      permission: string,
      fields: object,
      signal?: AbortSignal,
    ): ReturnType<typeof fixture.runtime.toolBridge.handle> =>
      fixture.runtime.toolBridge.handle({
        method: "POST",
        headers: new Headers(authorized),
        body: JSON.stringify({
          ...(JSON.parse(
            nativeAsk("ses_tool", permission, { messageID: "msg_1", id: "call_1" }),
          ) as object),
          ...fields,
        }),
        ...(signal === undefined ? {} : { signal }),
      });
    const decisionFor = async (count: number, decision: "once" | "reject"): Promise<void> => {
      await vi.waitFor(() => {
        expect(runtimeEvents.filter((event) => event.kind === "permission-requested")).toHaveLength(
          count,
        );
      });
      const request = runtimeEvents
        .filter((event) => event.kind === "permission-requested")
        .at(-1)?.permissionRequest;
      if (request === undefined) throw new Error("Expected approval request");
      await fixture.runtime.runPort.replyPermission(FIXTURE_RUN_ID, request.requestId, decision);
    };
    try {
      const proposed = ask(
        "external_directory",
        { resources: [external + "/*"], externalTarget: file },
        caller.signal,
      );
      await decisionFor(1, "once");
      expect(JSON.parse((await proposed).body)).toMatchObject({ effect: "deny" });
      const followUp = ask("read", { resources: [file] });
      await decisionFor(2, "reject");
      expect(JSON.parse((await followUp).body)).toMatchObject({ effect: "deny" });
    } finally {
      rmSync(external, { recursive: true, force: true });
      await fixture.stop();
    }
  });

  it("asks once for an external read: the card naming the file covers that read only (C08)", async () => {
    const runtimeEvents: CodingWorkbenchRuntimeEvent[] = [];
    const activityLog = createBufferedServerLogSink();
    const childSessions: Record<string, unknown>[] = [];
    const external = realpathSync(mkdtempSync(join(tmpdir(), "keiko-external-root-")));
    const admit = vi.fn<NativeAdmit>(() => CHARGED);
    const fixture = await startBridgeFixture(facadeWith(admit), undefined, {
      mode: "supervised-coding",
      runtimeEvents,
      activityLog,
      childSessions,
      externalReadRoots: [external],
    });
    const workspaceRoot = fixture.preparation.env.KEIKO_CODING_WORKSPACE_ROOT ?? "";
    childSessions.push({
      id: "ses_child",
      parentID: "ses_tool",
      location: { directory: workspaceRoot },
    });
    writeFileSync(join(external, "note.txt"), "marker\n");
    writeFileSync(join(external, ".env"), "TOKEN=x\n");
    const ask = (
      permission: string,
      resources: readonly string[],
      sessionID = "ses_tool",
      fields: Readonly<Record<string, unknown>> = {},
    ): Promise<{ readonly body: string }> =>
      fixture.runtime.toolBridge.handle({
        method: "POST",
        headers: new Headers(authorized),
        body: JSON.stringify({
          ...(JSON.parse(
            nativeAsk(sessionID, permission, { messageID: "msg_1", id: "call_1" }),
          ) as object),
          resources,
          ...fields,
        }),
      });
    const cards = (): CodingWorkbenchRuntimeEvent[] =>
      runtimeEvents.filter((event) => event.kind === "permission-requested");
    const approveCard = async (count: number): Promise<void> => {
      await vi.waitFor(() => {
        expect(cards()).toHaveLength(count);
      });
      const permission = cards()[count - 1]?.permissionRequest;
      if (permission === undefined || Array.isArray(permission)) throw new Error("expected ask");
      await fixture.runtime.runPort.replyPermission(FIXTURE_RUN_ID, permission.requestId, "once");
    };
    const effectOf = async (answer: Promise<{ readonly body: string }>): Promise<unknown> =>
      (JSON.parse((await answer).body) as { readonly effect?: unknown }).effect;
    const note = join(external, "note.txt");
    writeFileSync(join(external, "other.txt"), "other\n");
    const approveDirectory = async (count: number): Promise<void> => {
      const directory = ask("external_directory", [`${external}/*`], "ses_tool", {
        externalTarget: note,
      });
      await approveCard(count);
      expect(await effectOf(directory)).toBe("allow");
    };
    try {
      await approveDirectory(1);
      // A refusal still wins inside the approved directory, and uses no approval.
      expect(await effectOf(ask("read", [join(external, ".env")]))).toBe("deny");
      // Another session's call with the same ids is its own action: asked again.
      const child = ask("read", [note], "ses_child");
      await approveCard(2);
      expect(await effectOf(child)).toBe("allow");
      expect(await effectOf(ask("read", [note]))).toBe("allow");
      expect(cards()).toHaveLength(2);
      // The approval is used once: the call's next read is asked again.
      const again = ask("read", [note]);
      await approveCard(3);
      expect(await effectOf(again)).toBe("allow");
      // A different file, or a search with a pattern the card did not show, gets its own card.
      await approveDirectory(4);
      const other = ask("read", [join(external, "other.txt")]);
      await approveCard(5);
      expect(await effectOf(other)).toBe("allow");
      await approveDirectory(6);
      const search = ask("grep", ["TODO"], "ses_tool", { searchPath: external });
      await approveCard(7);
      expect(await effectOf(search)).toBe("allow");
      // A refusal after a carried approval keeps where its approval came from: no request id.
      await approveDirectory(8);
      admit.mockReturnValueOnce({ ok: false, reason: "authority-budget-exceeded" });
      expect(await effectOf(ask("read", [note]))).toBe("deny");
      expect(cards()).toHaveLength(8);
      const decided = activityLog.events
        .filter((event) => event.op === "coding-runtime.native-policy.decided")
        .map((event) => event.extra);
      expect(decided.map((line) => line?.outcome)).toEqual([
        "approved",
        "sensitive-path",
        "approved",
        "approved",
        "approved",
        "approved",
        "approved",
        "approved",
        "approved",
        "approved",
        "authority-refused",
      ]);
      for (const index of [3, 10]) {
        expect(decided[index]).toMatchObject({
          permission: "read",
          effect: "ask",
          approvalCarried: "external-directory",
        });
        expect(decided[index]).not.toHaveProperty("requestId");
      }
      for (const index of [0, 2, 4, 5, 6, 7, 8, 9])
        expect(decided[index]).not.toHaveProperty("approvalCarried");
    } finally {
      rmSync(external, { recursive: true, force: true });
      await fixture.stop();
    }
  });

  it.each([
    ["keeps", "approved", "allow"],
    ["changes", "file-changed", "deny"],
  ] as const)(
    "answers an approved edit for a file that %s while the question is open with %s",
    async (_what, outcome, effect) => {
      const runtimeEvents: CodingWorkbenchRuntimeEvent[] = [];
      const activityLog = createBufferedServerLogSink();
      const admit = admitWith(CHARGED);
      const fixture = await startBridgeFixture(facadeWith(admit), undefined, {
        mode: "governed-assist",
        runtimeEvents,
        activityLog,
      });
      const workspaceRoot = fixture.preparation.env.KEIKO_CODING_WORKSPACE_ROOT ?? "";
      const file = join(workspaceRoot, "reviewed.md");
      writeFileSync(file, "one\n");
      try {
        const ask = JSON.parse(
          nativeAsk("ses_tool", "edit", { messageID: "msg_1", id: "call_1" }),
        ) as Record<string, unknown>;
        const answer = fixture.runtime.toolBridge.handle({
          method: "POST",
          headers: new Headers(authorized),
          body: JSON.stringify({
            ...ask,
            ...producedEditAsk(workspaceRoot, [
              { file: "reviewed.md", after: "PRIVATE_CONTENT\n" },
            ]),
          }),
        });
        await vi.waitFor(() => {
          expect(runtimeEvents.some((event) => event.kind === "permission-requested")).toBe(true);
        });
        const permission = runtimeEvents.find(
          (event) => event.kind === "permission-requested",
        )?.permissionRequest;
        if (permission === undefined || Array.isArray(permission)) throw new Error("expected ask");
        if (outcome === "file-changed") writeFileSync(file, "edited by the person\n");
        await fixture.runtime.runPort.replyPermission(FIXTURE_RUN_ID, permission.requestId, "once");
        const response = JSON.parse((await answer).body) as Record<string, unknown>;
        expect(response).toMatchObject({ effect });
        expect(admit).toHaveBeenCalledTimes(effect === "allow" ? 1 : 0);
        if (effect === "deny")
          expect(response.message).toContain("is not the one this edit was computed from");
        const decided = activityLog.events.find(
          (event) => event.op === "coding-runtime.native-policy.decided",
        );
        expect(decided).toMatchObject({
          correlationId: FIXTURE_RUN_ID,
          extra: { effect: "ask", outcome, permission: "edit" },
        });
        expect(JSON.stringify([runtimeEvents, activityLog.events])).not.toContain(
          "PRIVATE_CONTENT",
        );
      } finally {
        await fixture.stop();
      }
    },
  );

  it.each(["autonomous-delivery", "supervised-coding"] as const)(
    "refuses an edit the disk has no room for, before the runtime empties the file (%s)",
    async (mode) => {
      const runtimeEvents: CodingWorkbenchRuntimeEvent[] = [];
      const activityLog = createBufferedServerLogSink();
      const admit = admitWith(CHARGED);
      const fixture = await startBridgeFixture(facadeWith(admit), undefined, {
        mode,
        runtimeEvents,
        activityLog,
      });
      const workspaceRoot = fixture.preparation.env.KEIKO_CODING_WORKSPACE_ROOT ?? "";
      writeFileSync(join(workspaceRoot, "reviewed.md"), "one\n");
      try {
        const ask = JSON.parse(
          nativeAsk("ses_tool", "edit", { messageID: "msg_1", id: "call_1" }),
        ) as Record<string, unknown>;
        const body = { ...ask, resources: ["reviewed.md"], patchBytes: Number.MAX_SAFE_INTEGER };
        const response = await fixture.runtime.toolBridge.handle({
          method: "POST",
          headers: new Headers(authorized),
          body: JSON.stringify(body),
        });
        expect(JSON.parse(response.body)).toMatchObject({
          effect: "deny",
          message: expect.stringContaining("the disk is full") as string,
        });
        expect(admit).not.toHaveBeenCalled();
        expect(
          activityLog.events.find((event) => event.op === "coding-runtime.native-policy.decided"),
        ).toMatchObject({ correlationId: FIXTURE_RUN_ID, extra: { outcome: "disk-full" } });
        expect(JSON.stringify(activityLog.events)).not.toContain("reviewed.md");
      } finally {
        await fixture.stop();
      }
    },
  );

  it("does not ask about an edit whose file changed before the ask was handled, as after a pause", async () => {
    const runtimeEvents: CodingWorkbenchRuntimeEvent[] = [];
    const activityLog = createBufferedServerLogSink();
    const fixture = await startBridgeFixture(facadeWith(admitWith(CHARGED)), undefined, {
      mode: "governed-assist",
      runtimeEvents,
      activityLog,
    });
    const workspaceRoot = fixture.preparation.env.KEIKO_CODING_WORKSPACE_ROOT ?? "";
    const file = join(workspaceRoot, "reviewed.md");
    writeFileSync(file, "one\n");
    try {
      const ask = JSON.parse(
        nativeAsk("ses_tool", "edit", { messageID: "msg_1", id: "call_1" }),
      ) as Record<string, unknown>;
      const edit = producedEditAsk(workspaceRoot, [{ file: "reviewed.md", after: "two\n" }]);
      writeFileSync(file, "one\nedited by the person\n");
      const response = await fixture.runtime.toolBridge.handle({
        method: "POST",
        headers: new Headers(authorized),
        body: JSON.stringify({ ...ask, ...edit }),
      });
      expect(JSON.parse(response.body)).toMatchObject({
        effect: "deny",
        message: expect.stringContaining("Read the file again") as string,
      });
      expect(runtimeEvents.some((event) => event.kind === "permission-requested")).toBe(false);
      expect(
        activityLog.events.find((event) => event.op === "coding-runtime.native-policy.decided"),
      ).toMatchObject({ correlationId: FIXTURE_RUN_ID, extra: { outcome: "file-changed" } });
    } finally {
      await fixture.stop();
    }
  });

  it("asks about the file of a session that moved, not about the one of the same name at the root", async () => {
    const runtimeEvents: CodingWorkbenchRuntimeEvent[] = [];
    const activityLog = createBufferedServerLogSink();
    const fixture = await startBridgeFixture(facadeWith(admitWith(CHARGED)), undefined, {
      mode: "governed-assist",
      runtimeEvents,
      activityLog,
    });
    const workspaceRoot = fixture.preparation.env.KEIKO_CODING_WORKSPACE_ROOT ?? "";
    const moved = join(workspaceRoot, "packages");
    mkdirSync(moved);
    writeFileSync(join(workspaceRoot, "reviewed.md"), "one\n");
    writeFileSync(join(moved, "reviewed.md"), "one\n");
    try {
      const ask = JSON.parse(
        nativeAsk("ses_tool", "edit", { messageID: "msg_1", id: "call_1" }),
      ) as Record<string, unknown>;
      const edit = producedEditAsk(moved, [{ file: "reviewed.md", after: "two\n" }]);
      const answer = fixture.runtime.toolBridge.handle({
        method: "POST",
        headers: new Headers(authorized),
        body: JSON.stringify({ ...ask, ...edit, directory: moved }),
      });
      await vi.waitFor(() => {
        expect(runtimeEvents.some((event) => event.kind === "permission-requested")).toBe(true);
      });
      const permission = runtimeEvents.find(
        (event) => event.kind === "permission-requested",
      )?.permissionRequest;
      if (permission === undefined || Array.isArray(permission)) throw new Error("expected ask");
      // Only the file of the moved session counts for the answer.
      writeFileSync(join(moved, "reviewed.md"), "edited by the person\n");
      await fixture.runtime.runPort.replyPermission(FIXTURE_RUN_ID, permission.requestId, "once");
      expect(JSON.parse((await answer).body)).toMatchObject({ effect: "deny" });
      expect(
        activityLog.events.find((event) => event.op === "coding-runtime.native-policy.decided"),
      ).toMatchObject({ extra: { outcome: "file-changed", editRefusal: "changed" } });
    } finally {
      await fixture.stop();
    }
  });

  it.each([
    ["byte-order-mark", "byte order mark"],
    ["reindented", "Use the edit or write tool"],
    ["unfaithful", "line by line"],
    ["unreadable", "UTF-8"],
    ["occupied", "one already exists"],
  ] as const)(
    "refuses an edit that is %s before anyone is asked, says why and logs it body-free",
    async (editRefusal, words) => {
      const runtimeEvents: CodingWorkbenchRuntimeEvent[] = [];
      const activityLog = createBufferedServerLogSink();
      const fixture = await startBridgeFixture(facadeWith(admitWith(CHARGED)), undefined, {
        mode: "governed-assist",
        runtimeEvents,
        activityLog,
      });
      const workspaceRoot = fixture.preparation.env.KEIKO_CODING_WORKSPACE_ROOT ?? "";
      const bytes = editRefusal === "unreadable" ? Buffer.from([0x61, 0xff, 0x0a]) : "one\n";
      writeFileSync(join(workspaceRoot, "reviewed.md"), bytes);
      try {
        const ask = JSON.parse(
          nativeAsk("ses_tool", "edit", { messageID: "msg_1", id: "call_1" }),
        ) as Record<string, unknown>;
        const edit = producedEditAsk(workspaceRoot, [{ file: "reviewed.md", after: "two\n" }]);
        const refused = {
          "byte-order-mark": { byteOrderMark: true },
          reindented: { reindented: true },
          unfaithful: { patch: "@@ -1,1 +1,1 @@\n-eno\n+two\n" },
          unreadable: {},
          occupied: { status: "added", patch: "@@ -0,0 +1,1 @@\n+two\n" },
        }[editRefusal];
        const changes = edit.changes.map((change) => ({ ...change, ...refused }));
        const patchBytes = Buffer.byteLength(changes[0]?.patch ?? "", "utf8");
        const response = await fixture.runtime.toolBridge.handle({
          method: "POST",
          headers: new Headers(authorized),
          body: JSON.stringify({ ...ask, ...edit, changes, patchBytes }),
        });
        expect(JSON.parse(response.body)).toMatchObject({
          effect: "deny",
          message: expect.stringContaining(words) as string,
        });
        expect(runtimeEvents.some((event) => event.kind === "permission-requested")).toBe(false);
        expect(
          activityLog.events.find((event) => event.op === "coding-runtime.native-policy.decided"),
        ).toMatchObject({
          correlationId: FIXTURE_RUN_ID,
          extra: { outcome: "nothing-to-review", editRefusal },
        });
        expect(JSON.stringify(activityLog.events)).not.toContain("reviewed.md");
      } finally {
        await fixture.stop();
      }
    },
  );

  it.each([
    ["no-change", "reviewed.md", undefined, "does not apply"],
    ["no-file", "missing.md", undefined, "no file to change"],
    ["not-showable", "reviewed.md", "@@ no line numbers @@\n", "cannot be read line by line"],
  ] as const)(
    "refuses an edit without a readable change as %s, says why and logs it body-free",
    async (editRefusal, file, patch, words) => {
      const runtimeEvents: CodingWorkbenchRuntimeEvent[] = [];
      const activityLog = createBufferedServerLogSink();
      const fixture = await startBridgeFixture(facadeWith(admitWith(CHARGED)), undefined, {
        mode: "governed-assist",
        runtimeEvents,
        activityLog,
      });
      const workspaceRoot = fixture.preparation.env.KEIKO_CODING_WORKSPACE_ROOT ?? "";
      writeFileSync(join(workspaceRoot, "reviewed.md"), "one\n");
      try {
        const ask = JSON.parse(
          nativeAsk("ses_tool", "edit", { messageID: "msg_1", id: "call_1" }),
        ) as Record<string, unknown>;
        const change =
          patch === undefined
            ? {}
            : {
                changes: [{ file, status: "modified", patch }],
                patchBytes: Buffer.byteLength(patch, "utf8"),
              };
        const response = await fixture.runtime.toolBridge.handle({
          method: "POST",
          headers: new Headers(authorized),
          body: JSON.stringify({ ...ask, resources: [file], ...change }),
        });
        expect(JSON.parse(response.body)).toMatchObject({
          effect: "deny",
          message: expect.stringContaining(words) as string,
        });
        expect(runtimeEvents.some((event) => event.kind === "permission-requested")).toBe(false);
        expect(
          activityLog.events.find((event) => event.op === "coding-runtime.native-policy.decided"),
        ).toMatchObject({
          correlationId: FIXTURE_RUN_ID,
          extra: { outcome: "nothing-to-review", editRefusal },
        });
        expect(JSON.stringify(activityLog.events)).not.toContain(file);
      } finally {
        await fixture.stop();
      }
    },
  );

  // #4271 A2: the human may take minutes; a link swapped in meanwhile must not ride the approval.
  it("re-checks the paths after the human approved, so a link swapped in while waiting is refused", async (testContext) => {
    const runtimeEvents: CodingWorkbenchRuntimeEvent[] = [];
    const activityLog = createBufferedServerLogSink();
    const admit = admitWith(CHARGED);
    const fixture = await startBridgeFixture(facadeWith(admit), undefined, {
      mode: "governed-assist",
      runtimeEvents,
      activityLog,
    });
    const workspaceRoot = fixture.preparation.env.KEIKO_CODING_WORKSPACE_ROOT ?? "";
    const outside = mkdtempSync(join(tmpdir(), "keiko-recheck-outside-"));
    try {
      const ask = JSON.parse(
        nativeAsk("ses_tool", "edit", { messageID: "msg_1", id: "call_1" }),
      ) as Record<string, unknown>;
      const answer = fixture.runtime.toolBridge.handle({
        method: "POST",
        headers: new Headers(authorized),
        body: JSON.stringify({
          ...ask,
          ...producedEditAsk(workspaceRoot, [{ file: "swapped.md", after: "one\n" }]),
        }),
      });
      await vi.waitFor(() => {
        expect(runtimeEvents.some((event) => event.kind === "permission-requested")).toBe(true);
      });
      const permission = runtimeEvents.find(
        (event) => event.kind === "permission-requested",
      )?.permissionRequest;
      if (permission === undefined || Array.isArray(permission)) throw new Error("expected ask");
      writeFileSync(join(outside, "target.md"), "outside\n");
      plantSymlinkOrSkip(
        testContext,
        join(outside, "target.md"),
        join(workspaceRoot, "swapped.md"),
      );
      await expect(
        fixture.runtime.runPort.replyPermission(FIXTURE_RUN_ID, permission.requestId, "once"),
      ).resolves.toBe(true);
      const response = await answer;
      expect(JSON.parse(response.body)).toMatchObject({
        effect: "deny",
        message: expect.stringContaining("symbolic link") as string,
      });
      expect(admit).not.toHaveBeenCalled();
      const decided = activityLog.events.find(
        (event) => event.op === "coding-runtime.native-policy.decided",
      )?.extra;
      expect(decided).toMatchObject({ effect: "ask", outcome: "workspace-escape" });
    } finally {
      rmSync(outside, { recursive: true, force: true });
      await fixture.stop();
    }
  });

  it("cancels an already-aborted ask without consulting authority", async () => {
    const admit = admitWith(CHARGED);
    const fixture = await startBridgeFixture(facadeWith(admit), undefined, {
      mode: "autonomous-delivery",
    });
    try {
      const response = await fixture.runtime.toolBridge.handle({
        method: "POST",
        headers: new Headers(authorized),
        body: nativeAsk("ses_tool"),
        signal: AbortSignal.abort(),
      });
      expect(JSON.parse(response.body)).toMatchObject({ effect: "deny" });
      expect(admit).not.toHaveBeenCalled();
    } finally {
      await fixture.stop();
    }
  });

  it("binds a native child session to its parent run and refuses a foreign session", async () => {
    const admit = admitWith(CHARGED);
    const childSessions: Record<string, unknown>[] = [];
    const fixture = await startBridgeFixture(facadeWith(admit), undefined, {
      mode: "autonomous-delivery",
      childSessions,
    });
    const workspaceRoot = fixture.preparation.env.KEIKO_CODING_WORKSPACE_ROOT ?? "";
    expect(workspaceRoot).not.toBe("");
    childSessions.push(
      { id: "ses_child", parentID: "ses_tool", location: { directory: workspaceRoot } },
      { id: "ses_grandchild", parentID: "ses_child", location: { directory: workspaceRoot } },
      { id: "ses_elsewhere", parentID: "ses_tool", location: { directory: "/elsewhere" } },
      { id: "ses_foreign", location: { directory: workspaceRoot } },
    );
    try {
      for (const [sessionID, status] of [
        ["ses_grandchild", 200],
        ["ses_child", 200],
        ["ses_elsewhere", 403],
        ["ses_foreign", 403],
        ["ses_unknown", 403],
      ] as const) {
        const response = await fixture.runtime.toolBridge.handle({
          method: "POST",
          headers: new Headers(authorized),
          body: nativeAsk(sessionID),
        });
        expect(response.status, sessionID).toBe(status);
      }
      expect(admit).toHaveBeenCalledTimes(2);
    } finally {
      await fixture.stop();
    }
  });

  it("refuses a child session whose ancestry cannot be read and records a correlated diagnostic", async () => {
    const diagnostics = persistedDiagnostics();
    const admit = admitWith(CHARGED);
    let failList = false;
    const childSessions = new Proxy<Record<string, unknown>[]>([], {
      get(target, property, receiver): unknown {
        if (failList && property === Symbol.iterator) throw new TypeError("PRIVATE_list_failure");
        return Reflect.get(target, property, receiver) as unknown;
      },
    });
    const fixture = await startBridgeFixture(facadeWith(admit), undefined, {
      mode: "autonomous-delivery",
      childSessions,
      diagnostics: diagnostics.sink,
    });
    try {
      failList = true;
      const response = await fixture.runtime.toolBridge.handle({
        method: "POST",
        headers: new Headers(authorized),
        body: nativeAsk("ses_child"),
      });
      expect(response.status).toBe(403);
      expect(admit).not.toHaveBeenCalled();
      const record = expectPersistedDiagnostic(
        diagnostics.read(),
        "opencode-runtime-composition.native-session-ancestry",
      );
      expect(record).toMatchObject({ diagnosticSummary: "native-session-ancestry-failed" });
      expect(JSON.stringify(record)).not.toContain("PRIVATE_list_failure");
    } finally {
      await fixture.stop();
    }
  });

  it("decides with the narrower mode after a narrowing resume (#3897 audit)", async () => {
    const admit = admitWith(CHARGED);
    const fixture = await startBridgeFixture(facadeWith(admit), undefined, {
      mode: "autonomous-delivery",
    });
    const fetchAsk = (): string =>
      JSON.stringify({
        action: "native-policy",
        runId: FIXTURE_RUN_ID,
        sessionID: "ses_tool",
        permission: "webfetch",
        resources: ["https://example.invalid/doc"],
        configured: "ask",
      });
    try {
      const before = await fixture.runtime.toolBridge.handle({
        method: "POST",
        headers: new Headers(authorized),
        body: fetchAsk(),
      });
      expect(JSON.parse(before.body)).toMatchObject({ effect: "allow" });
      expect(fixture.runtime.manager.pause(FIXTURE_RUN_ID)).toMatchObject({ ok: true });
      expect(fixture.runtime.manager.resume(FIXTURE_RUN_ID, "supervised-coding")).toMatchObject({
        ok: true,
        effectiveMode: "supervised-coding",
      });
      const after = await fixture.runtime.toolBridge.handle({
        method: "POST",
        headers: new Headers(authorized),
        body: fetchAsk(),
      });
      expect(JSON.parse(after.body)).toMatchObject({ effect: "deny" });
    } finally {
      await fixture.stop();
    }
  });

  // #3897 review (P1): a native tree launched in Full access keeps the inherited egress the kernel
  // bound at launch, so narrowing it below Full access in place would acknowledge authority the
  // tree still holds. The resume is refused and recorded; narrowing below Full stays in place.
  it("refuses to narrow a native Full access tree in place and records why", async () => {
    const activityLog = createBufferedServerLogSink();
    const fixture = await startBridgeFixture(facadeWith(admitWith(CHARGED)), undefined, {
      mode: "autonomous-delivery",
      readToolProfile: () => "native",
      activityLog,
    });
    try {
      expect(fixture.runtime.manager.pause(FIXTURE_RUN_ID)).toMatchObject({ ok: true });
      for (const narrower of ["supervised-coding", "governed-assist"] as const)
        expect(fixture.runtime.manager.resume(FIXTURE_RUN_ID, narrower)).toEqual({
          ok: false,
          failureCode: "authority-resolution-failed",
          retryable: false,
        });
      const refused = activityLog.events.filter(
        (event) => event.op === "coding-runtime.native-narrowing.refused",
      );
      expect(refused.map((event) => event.extra)).toEqual([
        expect.objectContaining({
          runId: FIXTURE_RUN_ID,
          launchMode: "autonomous-delivery",
          requestedMode: "supervised-coding",
        }),
        expect.objectContaining({
          runId: FIXTURE_RUN_ID,
          launchMode: "autonomous-delivery",
          requestedMode: "governed-assist",
        }),
      ]);
      expect(refused[0]).toMatchObject({ level: "warn", correlationId: FIXTURE_RUN_ID });
      expectActivityLogProof(
        "coding-runtime.native-narrowing.refused.emitted-line",
        formatActivityLogProofLine(refused[0] ?? {}),
      );
      // Resuming in the launch mode is not a narrowing and resumes the paused run.
      expect(fixture.runtime.manager.resume(FIXTURE_RUN_ID, "autonomous-delivery")).toMatchObject({
        ok: true,
      });
    } finally {
      await fixture.stop();
    }
  });

  it("control: a native tree launched below Full access narrows in place", async () => {
    const activityLog = createBufferedServerLogSink();
    const fixture = await startBridgeFixture(facadeWith(admitWith(CHARGED)), undefined, {
      mode: "supervised-coding",
      readToolProfile: () => "native",
      activityLog,
    });
    try {
      expect(fixture.runtime.manager.pause(FIXTURE_RUN_ID)).toMatchObject({ ok: true });
      expect(fixture.runtime.manager.resume(FIXTURE_RUN_ID, "governed-assist")).toMatchObject({
        ok: true,
        effectiveMode: "governed-assist",
      });
      expect(
        activityLog.events.some((event) => event.op === "coding-runtime.native-narrowing.refused"),
      ).toBe(false);
    } finally {
      await fixture.stop();
    }
  });

  // #3900 AC3: Keiko writes the verified copy for the prompt hook before launch and before each turn.
  describe("repository instructions copy", () => {
    function recordingInstructions(
      order: string[],
      changed: boolean[],
    ): {
      readonly port: InstructionsCopyPort;
      readonly targets: string[];
    } {
      const targets: string[] = [];
      return {
        targets,
        port: {
          materializeForRun: (request): Promise<boolean> => {
            order.push("materialize");
            targets.push(request.targetPath);
            return Promise.resolve(changed.shift() ?? false);
          },
        },
      };
    }

    it("writes the copy before the native child starts and refreshes it before each turn", async () => {
      const order: string[] = [];
      const { port, targets } = recordingInstructions(order, [true, true]);
      const fixture = await startBridgeFixture(facadeWith(admitWith(CHARGED)), undefined, {
        mode: "supervised-coding",
        readToolProfile: () => "native",
        repositoryInstructions: port,
        onSpawn: () => order.push("spawn"),
      });
      try {
        expect(order).toEqual(["materialize", "spawn"]);
        await expect(
          fixture.runtime.runPort.submitTask(FIXTURE_RUN_ID, "bounded task"),
        ).resolves.toBe(true);
        expect(order).toEqual(["materialize", "spawn", "materialize"]);
        const path = openCodeRepositoryInstructionsPath(
          join(fixture.stateBaseRoot, FIXTURE_RUN_ID),
        );
        expect(targets).toEqual([path, path]);
      } finally {
        await fixture.stop();
      }
    });

    it.each(["direct", "code-mode"] as const)(
      "never writes a copy on the mapped %s profile",
      async (profile) => {
        const order: string[] = [];
        const { port } = recordingInstructions(order, []);
        const fixture = await startBridgeFixture(facadeWith(admitWith(CHARGED)), undefined, {
          readToolProfile: () => profile,
          repositoryInstructions: port,
        });
        try {
          expect(order).toEqual([]);
        } finally {
          await fixture.stop();
        }
      },
    );
  });

  // #3903: the native profile admits the workspace's Markdown agents, commands and skills into the
  // run's private discovery directory, before Keiko's own generated document is rendered and before the
  // first launch; the mapped profiles never reach the admission.
  describe("repository items admission", () => {
    interface AdmissionCall {
      readonly runId: string;
      readonly discoveryRoot: string;
    }

    function recordingPort(order: string[]): {
      readonly port: CodingRuntimeRepositoryItemsPort;
      readonly calls: AdmissionCall[];
    } {
      const calls: AdmissionCall[] = [];
      return {
        calls,
        port: {
          admitForRun: (request): ReturnType<CodingRuntimeRepositoryItemsPort["admitForRun"]> => {
            order.push("admit");
            calls.push({
              runId: request.runId,
              discoveryRoot: request.discoveryRoot,
            });
            return Promise.resolve({
              agents: new Set<string>(),
              refusedAgents: [],
              withheldAgents: new Set<string>(),
              agentModels: new Map(),
            });
          },
        },
      };
    }

    it("admits once per native launch, into the discovery directory, before the child is spawned", async () => {
      const order: string[] = [];
      const { port, calls } = recordingPort(order);
      const fixture = await startBridgeFixture(facadeWith(admitWith(CHARGED)), undefined, {
        mode: "supervised-coding",
        readToolProfile: () => "native",
        repositoryItems: port,
        onSpawn: () => order.push("spawn"),
      });
      try {
        expect(calls).toHaveLength(1);
        const [call] = calls;
        expect(call?.runId).toBe(FIXTURE_RUN_ID);
        expect(call?.discoveryRoot.endsWith(join(FIXTURE_RUN_ID, "config", "opencode"))).toBe(true);
        expect(order).toEqual(["admit", "spawn"]);
      } finally {
        await fixture.stop();
      }
    });

    it("tells the armed run which of the project's agents it does not offer, and why", async () => {
      const observeProjectAgents = vi.fn();
      const port: CodingRuntimeRepositoryItemsPort = {
        admitForRun: () =>
          Promise.resolve({
            agents: new Set<string>(),
            refusedAgents: [
              { name: "guarded", reason: "restriction-unrepresentable" },
              { name: "build", reason: "reserved-name" },
              { name: "odd", reason: "value-invalid" },
              { name: "config-agent", reason: "items-unsupported" },
            ],
            unsupportedCommands: ["config-command"],
            withheldAgents: new Set<string>(),
            agentModels: new Map(),
          }),
      };
      const fixture = await startBridgeFixture(facadeWith(admitWith(CHARGED)), undefined, {
        mode: "supervised-coding",
        readToolProfile: () => "native",
        repositoryItems: port,
        safeActivity: {
          arm: vi.fn(),
          clear: vi.fn(),
          ingest: () => true,
          recordDrops: vi.fn(),
          settleTool: vi.fn(),
          observeProjectAgents,
        },
      });
      try {
        expect(observeProjectAgents).toHaveBeenCalledExactlyOnceWith([
          { name: "guarded", reason: "restriction" },
          { name: "build", reason: "reserved-name" },
          { name: "odd", reason: "unreadable" },
          { name: "config-agent", reason: "unsupported" },
          { name: "config-command", kind: "command", reason: "unsupported" },
        ]);
      } finally {
        await fixture.stop();
      }
    });

    // Windows runs on the mapped profile: before, such a run left the project's items out in silence.
    it.each(["direct", "code-mode"] as const)(
      "tells the armed run of the mapped %s profile what it leaves out of the project",
      async (profile) => {
        const observeProjectAgents = vi.fn();
        const { port, calls } = recordingPort([]);
        const fixture = await startBridgeFixture(facadeWith(admitWith(CHARGED)), undefined, {
          readToolProfile: () => profile,
          repositoryItems: port,
          projectItemNames: {
            namesForRun: () =>
              Promise.resolve([
                { kind: "skill", name: "demo" },
                ...Array.from({ length: 40 }, (_, index) => ({
                  kind: "command" as const,
                  name: `c${String(index)}`,
                })),
                { kind: "agent", name: "reviewer" },
              ]),
          },
          safeActivity: {
            arm: vi.fn(),
            clear: vi.fn(),
            ingest: () => true,
            recordDrops: vi.fn(),
            settleTool: vi.fn(),
            observeProjectAgents,
          },
        });
        try {
          expect(calls).toHaveLength(0);
          // One notice for all three kinds; many of one kind never push another one out.
          expect(observeProjectAgents).toHaveBeenCalledExactlyOnceWith([
            { name: "reviewer", reason: "unsupported" },
            ...Array.from({ length: 32 }, (_, index) => ({
              name: `c${String(index)}`,
              reason: "unsupported",
              kind: "command",
            })),
            { name: "demo", reason: "unsupported", kind: "skill" },
          ]);
        } finally {
          await fixture.stop();
        }
      },
    );

    it.each(["direct", "code-mode"] as const)(
      "never reaches the admission on the mapped %s profile",
      async (profile) => {
        const { port, calls } = recordingPort([]);
        const fixture = await startBridgeFixture(facadeWith(admitWith(CHARGED)), undefined, {
          readToolProfile: () => profile,
          repositoryItems: port,
        });
        try {
          expect(calls).toHaveLength(0);
        } finally {
          await fixture.stop();
        }
      },
    );
  });

  // #3903 AC2: the operator's plugins are admitted into the discovery directory before the first
  // launch, with the run's launch mode, which alone decides whether operator code may load.
  it.each([
    ["native", "autonomous-delivery", 1],
    ["native", "supervised-coding", 1],
    ["direct", "autonomous-delivery", 0],
  ] as const)(
    "hands the %s profile's operator plugin and remote skill admissions the %s launch mode before the spawn",
    async (profile, mode, expected) => {
      const order: string[] = [];
      const calls: { readonly mode: string | undefined; readonly discoveryRoot: string }[] = [];
      const admission = (name: string): OperatorPluginsPort & RemoteSkillsPort => ({
        admitForRun: (request: {
          readonly mode: string | undefined;
          readonly discoveryRoot: string;
        }): Promise<void> => {
          order.push(name);
          calls.push({ mode: request.mode, discoveryRoot: request.discoveryRoot });
          return Promise.resolve();
        },
      });
      const fixture = await startBridgeFixture(facadeWith(admitWith(CHARGED)), undefined, {
        mode,
        readToolProfile: () => profile,
        operatorPlugins: admission("plugins"),
        remoteSkills: admission("skills"),
        onSpawn: () => order.push("spawn"),
      });
      try {
        expect(calls).toHaveLength(expected * 2);
        if (expected === 0) return;
        expect(calls.map((call) => call.mode)).toEqual([mode, mode]);
        expect(calls[0]?.discoveryRoot.endsWith(join(FIXTURE_RUN_ID, "config", "opencode"))).toBe(
          true,
        );
        expect(order).toEqual(["plugins", "skills", "spawn"]);
      } finally {
        await fixture.stop();
      }
    },
  );

  // #3903 AC3: a remote server with an operator-named issuer is validated before the launch and
  // bound to the validated metadata document; one whose issuer did not validate is left out.
  it.each([
    [true, { ok: true, metadataUrl: METADATA_URL, authorizationEndpoint: `${ISSUER}/authorize` }],
    [false, { ok: false, reason: "issuer-mismatch" }],
  ] as const)(
    "validates the issuer of a remote MCP server before the launch (admitted %s)",
    async (admitted, validation) => {
      const calls: unknown[][] = [];
      const fixture = await startBridgeFixture(facadeWith(admitWith(CHARGED)), undefined, {
        mode: "autonomous-delivery",
        readToolProfile: () => "native",
        mcpServers: () => [OAUTH_SERVER],
        mcpOAuthIssuer: (...call) => {
          calls.push(call.slice(0, 3));
          return Promise.resolve(validation);
        },
      });
      try {
        expect(calls).toEqual([["issues", { issuer: ISSUER }, FIXTURE_RUN_ID]]);
        const binding = JSON.parse(fixture.preparation.env.OPENCODE_CONFIG_CONTENT ?? "null") as {
          readonly mcp?: { readonly servers?: Readonly<Record<string, unknown>> };
        };
        expect(binding.mcp?.servers?.issues).toEqual(
          admitted
            ? {
                type: "remote",
                // A run never shares its MCP connection with another project (#4546).
                pool: false,
                url: "https://issues.example.test/mcp",
                oauth: { auth_server_metadata_url: METADATA_URL },
              }
            : undefined,
        );
      } finally {
        await fixture.stop();
      }
    },
  );

  it("keeps Stop closed when the startup MCP credential write settles late", async () => {
    const activityLog = createBufferedServerLogSink();
    const readyRuntime = deferred<OpenCodeRuntimeComposition>();
    const credentialEntered = deferred<AbortSignal | null | undefined>();
    const credential = deferred<Response>();
    const barrierEntered = deferred<undefined>();
    const barrier = deferred<boolean>();
    const mcpCredentialResponse = vi.fn(
      (signal: AbortSignal | null | undefined): Promise<Response> => {
        credentialEntered.resolve(signal);
        return credential.promise;
      },
    );
    const starting = startBridgeFixture(facadeWith(admitWith(CHARGED)), undefined, {
      mode: "autonomous-delivery",
      readToolProfile: () => "native",
      mcpServers: () => [OAUTH_SERVER, { ...OAUTH_SERVER, name: "docs" }],
      mcpOAuthIssuer: () =>
        Promise.resolve({
          ok: true,
          metadataUrl: METADATA_URL,
          authorizationEndpoint: `${ISSUER}/authorize`,
        }),
      mcpCredentials: {
        load: () => ({ integrationId: `mcp_${"e".repeat(16)}`, value: { type: "oauth" } }),
        save: () => undefined,
      },
      mcpCredentialResponse,
      onRuntime: readyRuntime.resolve,
      revokeRuntime: () => {
        barrierEntered.resolve(undefined);
        return barrier.promise;
      },
      activityLog,
      expectedStart: expect.objectContaining({ ok: false }) as Readonly<Record<string, unknown>>,
    });
    try {
      const runtime = await readyRuntime.promise;
      const signal = await Promise.race([
        credentialEntered.promise,
        starting.then(() => undefined),
      ]);
      expect(signal).toBeInstanceOf(AbortSignal);
      const stopping = runtime.manager.stop(FIXTURE_RUN_ID);
      await barrierEntered.promise;
      expect(signal?.aborted).toBe(true);
      credential.resolve(v2Envelope({}));
      await vi.waitFor(() => {
        expect(
          activityLog.events.some(
            (event) =>
              event.op === "coding-runtime.mcp-credentials" && event.extra?.action === "seeded",
          ),
        ).toBe(true);
      });
      await expect(runtime.runPort.submitTask(FIXTURE_RUN_ID, "refused after Stop")).resolves.toBe(
        false,
      );
      expect(mcpCredentialResponse).toHaveBeenCalledOnce();
      barrier.resolve(true);
      await expect(stopping).resolves.toMatchObject({ ok: true });
    } finally {
      credential.resolve(v2Envelope({}));
      barrier.resolve(true);
      const fixture = await starting;
      await fixture.stop();
    }
  });

  // #4698 review: when the host runs the MCP servers behind its relay, it owns their OAuth and
  // checks each connection live there; the sidecar's issuer checks never delay the launch.
  it("skips the sidecar's issuer validation when the host manages the run's MCP servers", async () => {
    const calls: unknown[][] = [];
    const fixture = await startBridgeFixture(facadeWith(admitWith(CHARGED)), undefined, {
      mode: "autonomous-delivery",
      readToolProfile: () => "native",
      mcpServers: () => [OAUTH_SERVER],
      mcpOAuthIssuer: (...call) => {
        calls.push(call.slice(0, 3));
        return Promise.resolve({ ok: false, reason: "issuer-mismatch" });
      },
      mcpRelay: {
        relay: createMcpCredentialRelay(),
        origin: "http://127.0.0.1:1983",
        secrets: {},
        managed: {
          generation: (): AbortSignal => new AbortController().signal,
          serve: (): Promise<Response> => Promise.resolve(new Response(null, { status: 403 })),
        },
      },
    });
    try {
      expect(calls).toEqual([]);
      const binding = JSON.parse(fixture.preparation.env.OPENCODE_CONFIG_CONTENT ?? "null") as {
        readonly mcp?: { readonly servers?: Readonly<Record<string, Record<string, unknown>>> };
      };
      // The host-run server is reached through the relay, never with the sidecar's OAuth.
      expect(binding.mcp?.servers?.issues?.oauth).toBe(false);
    } finally {
      await fixture.stop();
    }
  });

  // Owner decision 2026-10-30: the Jira Pod the human chose for the run is a managed MCP server of
  // that run only, reached through the relay, and the choice grants its read tools in every mode.
  it("binds the run's Jira Pod as a relayed server and allows its reads without asking", async () => {
    const binding = {
      podId: "d5f5681e-ce98-4c3c-b27e-51d707c9d018",
      authenticationGeneration: 3,
      verificationRevision: 1,
    };
    const pods = createCodingJiraPods(undefined);
    pods.attach({
      store: templateFreeStore(),
      serverPrincipal: () => "operator-principal",
      atlassianConnectorCredentials: {
        custody: {
          list: () => [
            {
              schemaVersion: "1",
              authRef: "synthetic-credential",
              displayName: "Synthetic Jira",
              baseUrl: "https://jira.example.invalid",
              createdAt: 1,
              generation: binding.authenticationGeneration,
              provider: "jira",
              deployment: "data-center",
              authScheme: "bearer-pat",
              livePod: {
                podId: binding.podId,
                ownerDigest: createHash("sha256").update("operator-principal").digest("hex"),
                creationRequestId: "d5f5681e-ce98-4c3c-b27e-51d707c9d019",
                verificationRevision: binding.verificationRevision,
                verificationInProgress: false,
                verificationStatus: "ok",
              },
            },
          ],
        } as unknown as NonNullable<CodingJiraPodDeps["atlassianConnectorCredentials"]>["custody"],
        httpBodyPortFactory: (): AtlassianHttpBodyPort => () =>
          Promise.resolve({ kind: "network-error" }),
      },
    });
    const fixture = await startBridgeFixture(facadeWith(admitWith(CHARGED)), undefined, {
      mode: "governed-assist",
      readToolProfile: () => "native",
      mcpServers: () => withCodingJiraServer([], binding),
      mcpRelay: {
        relay: createMcpCredentialRelay(),
        origin: "http://127.0.0.1:1983",
        secrets: {},
        managed: pods.connections(undefined, binding, {
          runId: FIXTURE_RUN_ID,
          currentScopes: () => ["issue-tracker.read", "issue-tracker.write"],
        }),
      },
      mcpGrantedServers: new Set(["jira"]),
    });
    try {
      const config = JSON.parse(fixture.preparation.env.OPENCODE_CONFIG_CONTENT ?? "null") as {
        readonly mcp?: { readonly servers?: Readonly<Record<string, Record<string, unknown>>> };
      };
      const jira = config.mcp?.servers?.jira;
      expect(jira).toMatchObject({ type: "remote", oauth: false });
      expect(String(jira?.url)).toMatch(/^http:\/\/127\.0\.0\.1:1983\/api\/coding-sidecar\/mcp\//u);
      expect(JSON.stringify(config)).not.toContain(binding.podId);
      const ask = await fixture.runtime.toolBridge.handle({
        method: "POST",
        headers: new Headers(authorized),
        body: JSON.stringify({
          action: "native-policy",
          runId: FIXTURE_RUN_ID,
          sessionID: "ses_tool",
          permission: "jira_jira_issue",
          resources: ["*"],
          mcpInput: { issueKey: "SYN-1" },
          source: { type: "tool", messageID: "msg_1", id: "call_jira_1" },
          configured: "ask",
        }),
      });
      expect(ask).toMatchObject({ status: 200, body: '{"effect":"allow"}' });
    } finally {
      await fixture.stop();
      await pods.close();
    }
  });

  // #4354 L4: a managed Jira write the human would be asked about is dry-run first, so a write that
  // breaks the customer's templates ends as the model's refusal and no approval card is raised.
  it.each([
    {
      mode: "governed-assist",
      refusal: "Nothing was changed: this breaks the issue template.",
      expected: "deny",
    },
    { mode: "governed-assist", refusal: undefined, expected: "ask" },
    {
      mode: "supervised-coding",
      refusal: "Nothing was changed: this breaks the issue template.",
      expected: "deny",
    },
    { mode: "supervised-coding", refusal: undefined, expected: "ask" },
    // Full access never asks, so the executor gate is the authority and the dry run is not run.
    {
      mode: "autonomous-delivery",
      refusal: "Nothing was changed: this breaks the issue template.",
      expected: "allow",
    },
  ] as const)(
    "dry-runs a managed Jira write before the card: $mode with $refusal is $expected",
    async ({ mode, refusal, expected }) => {
      const binding = {
        podId: "d5f5681e-ce98-4c3c-b27e-51d707c9d018",
        authenticationGeneration: 3,
        verificationRevision: 1,
      };
      const pods = attachedJiraPods(binding);
      const preflight = vi.fn(() => Promise.resolve(refusal));
      const policyLog = createBufferedServerLogSink();
      const fixture = await startBridgeFixture(facadeWith(admitWith(CHARGED)), undefined, {
        mode,
        readToolProfile: () => "native",
        mcpServers: () => withCodingJiraServer([], binding),
        mcpRelay: {
          relay: createMcpCredentialRelay(),
          origin: "http://127.0.0.1:1983",
          secrets: {},
          managed: pods.connections(undefined, binding, {
            runId: FIXTURE_RUN_ID,
            currentScopes: () => ["issue-tracker.read", "issue-tracker.write"],
          }),
        },
        mcpGrantedServers: new Set(["jira"]),
        activityLog: policyLog,
        jiraWritePreflight: preflight,
      });
      try {
        const pending = fixture.runtime.toolBridge.handle({
          method: "POST",
          headers: new Headers(authorized),
          body: JSON.stringify({
            action: "native-policy",
            runId: FIXTURE_RUN_ID,
            sessionID: "ses_tool",
            permission: "jira_jira_edit",
            resources: ["*"],
            mcpInput: { issueKey: "SYN-1", fields: { summary: "Too short" } },
            source: { type: "tool", messageID: "msg_1", id: "call_jira_edit" },
            configured: "ask",
          }),
        });
        if (expected === "ask") {
          // The card is raised: the call stays open until a human decides, so it is not awaited.
          await vi.waitFor(() => {
            expect(preflight).toHaveBeenCalledOnce();
          });
          return;
        }
        const answer = await pending;
        expect(answer.status).toBe(200);
        if (expected === "allow") {
          // Full access asks nobody: the dry run is not run, and the executor gate decides.
          expect(preflight).not.toHaveBeenCalled();
          return;
        }
        // The remaining case: the dry run refused, the runtime is told why and no card was raised.
        expect(answer.body).toContain('"effect":"deny"');
        expect(answer.body).toContain("this breaks the issue template");
        expect(preflight).toHaveBeenCalledOnce();
        expect(preflight).toHaveBeenCalledWith({
          request: expect.objectContaining({ permission: "jira_jira_edit" }) as object,
          tool: "jira.edit",
          arguments: { issueKey: "SYN-1", fields: { summary: "Too short" } },
        });
        // The decision is on the log as its own closed outcome, never as an approval or a denial of mode.
        const decided = policyLog.events.find(
          (event) => event.op === "coding-runtime.native-policy.decided",
        );
        expect(decided?.extra).toMatchObject({ mode, outcome: "template-refused" });
      } finally {
        await fixture.stop();
        await pods.close();
      }
    },
  );

  it("leaves the run's Jira tools out entirely when the Pod is no longer the one chosen at launch", async () => {
    const binding = {
      podId: "d5f5681e-ce98-4c3c-b27e-51d707c9d018",
      authenticationGeneration: 3,
      verificationRevision: 1,
    };
    // No custody is attached: the Pod cannot be shown to be the chosen one, so no relay is bound.
    const pods = createCodingJiraPods(undefined);
    const fixture = await startBridgeFixture(facadeWith(admitWith(CHARGED)), undefined, {
      mode: "autonomous-delivery",
      readToolProfile: () => "native",
      mcpServers: () => withCodingJiraServer([], binding),
      mcpRelay: {
        relay: createMcpCredentialRelay(),
        origin: "http://127.0.0.1:1983",
        secrets: {},
        managed: pods.connections(undefined, binding, {
          runId: FIXTURE_RUN_ID,
          currentScopes: () => ["issue-tracker.read", "issue-tracker.write"],
        }),
      },
      mcpGrantedServers: new Set(["jira"]),
    });
    try {
      const config = JSON.parse(fixture.preparation.env.OPENCODE_CONFIG_CONTENT ?? "null") as {
        readonly mcp?: { readonly servers?: Readonly<Record<string, unknown>> };
      };
      expect(config.mcp?.servers).toEqual({});
      const ask = await fixture.runtime.toolBridge.handle({
        method: "POST",
        headers: new Headers(authorized),
        body: JSON.stringify({
          action: "native-policy",
          runId: FIXTURE_RUN_ID,
          sessionID: "ses_tool",
          permission: "jira_jira_comment",
          resources: ["*"],
          mcpInput: { issueKey: "SYN-1", body: "x" },
          source: { type: "tool", messageID: "msg_1", id: "call_jira_2" },
          configured: "allow",
        }),
      });
      expect(ask.status).toBe(200);
      expect(ask.body).not.toBe('{"effect":"allow"}');
    } finally {
      await fixture.stop();
      await pods.close();
    }
  });

  // #3897 (parity row C07): the producer runs a built-in formatter after its own edits without any
  // permission, so the launch mode decides whether it may, and the choice is recorded body-free.
  it.each([
    ["autonomous-delivery", true, "enabled"],
    ["supervised-coding", false, "disabled-supervised-mode"],
    ["governed-assist", false, "disabled-ask-mode"],
  ] as const)(
    "binds the native built-in formatter to the %s launch mode and records the decision",
    async (mode, formatter, disposition) => {
      const activityLog = createBufferedServerLogSink();
      const fixture = await startBridgeFixture(facadeWith(admitWith(CHARGED)), undefined, {
        mode,
        readToolProfile: () => "native",
        activityLog,
      });
      try {
        const binding = JSON.parse(fixture.preparation.env.OPENCODE_CONFIG_CONTENT ?? "null") as {
          readonly formatter?: unknown;
        };
        expect(binding.formatter).toBe(formatter);
        const bound = activityLog.events.filter(
          (event) => event.op === "coding-runtime.native-formatter.bound",
        );
        expect(bound).toHaveLength(1);
        expect(bound[0]).toMatchObject({ correlationId: FIXTURE_RUN_ID });
        expect(bound[0]?.extra).toMatchObject({
          runId: FIXTURE_RUN_ID,
          disposition,
          launchMode: mode,
        });
        expectActivityLogProof(
          "coding-runtime.native-formatter.bound.emitted-line",
          formatActivityLogProofLine(bound[0] ?? {}),
        );
      } finally {
        await fixture.stop();
      }
    },
  );

  // #4068 W10: a platform without an env-scrubbing launcher admits no local MCP server, and the
  // refusal is recorded as a count only. This is a static refusal, not a Windows pass.
  it("leaves local MCP servers out without an env-scrubbing launcher and records the count", async () => {
    const activityLog = createBufferedServerLogSink();
    const fixture = await startBridgeFixture(facadeWith(admitWith(CHARGED)), undefined, {
      mode: "autonomous-delivery",
      readToolProfile: () => "native",
      activityLog,
      mcpPlatform: "win32",
      mcpServers: () => [
        {
          name: "docs",
          description: undefined,
          enabled: true,
          transport: { kind: "local", command: ["docs-mcp"], environment: {} },
          tools: { search: "read" },
        },
      ],
    });
    try {
      const raw = fixture.preparation.env.OPENCODE_CONFIG_CONTENT ?? "null";
      expect(raw).not.toContain("/usr/bin/env");
      const config = JSON.parse(raw) as {
        readonly mcp?: { readonly servers?: Readonly<Record<string, unknown>> };
      };
      expect(config.mcp?.servers).toEqual({});
      const refused = activityLog.events.filter(
        (event) => event.op === "coding-runtime.native-mcp-local.refused",
      );
      expect(refused).toHaveLength(1);
      expect(refused[0]).toMatchObject({ correlationId: FIXTURE_RUN_ID });
      expect(refused[0]?.extra).toMatchObject({
        runId: FIXTURE_RUN_ID,
        reason: "no-env-scrubbing-launcher",
        refusedServerCount: 1,
      });
      expectActivityLogProof(
        "coding-runtime.native-mcp-local.refused.emitted-line",
        formatActivityLogProofLine(refused[0] ?? {}),
      );
    } finally {
      await fixture.stop();
    }
  });

  // ADR-0043 D21: on Windows a local server behind Keiko's relay stays available to a sandboxed run,
  // outside its sandbox. The run records how many, as a count only; elsewhere the drop is recorded.
  it.each([
    { mcpPlatform: "win32" as const, servers: ["docs"], outsideLines: 1, refusedReasons: [] },
    {
      mcpPlatform: "darwin" as const,
      servers: [],
      outsideLines: 0,
      refusedReasons: ["sandboxed-run"],
    },
  ])(
    "records what a sandboxed run does with a relayed local MCP server: %j",
    async ({ mcpPlatform, servers, outsideLines, refusedReasons }) => {
      const activityLog = createBufferedServerLogSink();
      const fixture = await startBridgeFixture(facadeWith(admitWith(CHARGED)), undefined, {
        mode: "autonomous-delivery",
        readToolProfile: () => "native",
        toolIsolation: "sandbox",
        activityLog,
        mcpPlatform,
        mcpServers: () => [
          {
            name: "docs",
            description: undefined,
            enabled: true,
            transport: { kind: "local", command: ["docs-mcp"], environment: {} },
            tools: { search: "read" },
          },
        ],
        mcpRelay: {
          relay: createMcpCredentialRelay(),
          origin: "http://127.0.0.1:1983",
          secrets: {},
          managed: {
            generation: (): AbortSignal => new AbortController().signal,
            serve: (): Promise<Response> => Promise.resolve(new Response(null, { status: 403 })),
          },
        },
      });
      try {
        const config = JSON.parse(fixture.preparation.env.OPENCODE_CONFIG_CONTENT ?? "null") as {
          readonly mcp?: { readonly servers?: Readonly<Record<string, unknown>> };
        };
        expect(Object.keys(config.mcp?.servers ?? {})).toEqual(servers);
        const linesOf = (op: string): typeof activityLog.events =>
          activityLog.events.filter((event) => event.op === op);
        const outside = linesOf("coding-runtime.native-mcp-local.outside-sandbox");
        const refused = linesOf("coding-runtime.native-mcp-local.refused");
        expect(outside).toHaveLength(outsideLines);
        expect(refused.map((event) => event.extra?.reason)).toEqual(refusedReasons);
        const line = outside[0];
        if (line === undefined) return;
        expect(line).toMatchObject({ correlationId: FIXTURE_RUN_ID });
        expect(line.extra).toMatchObject({ runId: FIXTURE_RUN_ID, localServerCount: 1 });
        expect(JSON.stringify(line)).not.toContain("docs");
        expectActivityLogProof(
          "coding-runtime.native-mcp-local.outside-sandbox.emitted-line",
          formatActivityLogProofLine(line),
        );
      } finally {
        await fixture.stop();
      }
    },
  );

  // Below a deep state directory Git for Windows cannot create the runtime's Undo record, so the
  // run says at its start why it will offer no Undo.
  it.each([
    { toolIsolation: "standalone" as const, stateDirectory: "state", lines: 0 },
    { toolIsolation: "standalone" as const, stateDirectory: "s".repeat(90), lines: 1 },
    { toolIsolation: undefined, stateDirectory: "s".repeat(90), lines: 0 },
  ])(
    "records a Windows run whose Undo record cannot be created: %j",
    async ({ toolIsolation, stateDirectory, lines }) => {
      const activityLog = createBufferedServerLogSink();
      const afterStart = vi.fn();
      const fixture = await startBridgeFixture(facadeWith(admitWith(CHARGED)), undefined, {
        mode: "autonomous-delivery",
        readToolProfile: () => "native",
        ...(toolIsolation === undefined ? {} : { toolIsolation }),
        stateDirectory,
        activityLog,
        afterStart,
      });
      try {
        expect(basename(fixture.stateBaseRoot)).toBe(stateDirectory);
        expect(afterStart).toHaveBeenCalledExactlyOnceWith(
          fixture.runtime,
          join(
            fixture.stateBaseRoot,
            openCodeRunStateName(FIXTURE_RUN_ID, toolIsolation !== undefined),
          ),
        );
        const recorded = activityLog.events.filter(
          (event) => event.op === "coding-runtime.undo-record.unavailable",
        );
        expect(recorded).toHaveLength(lines);
        const line = recorded[0];
        if (line === undefined) return;
        expect(line).toMatchObject({ correlationId: FIXTURE_RUN_ID });
        expect(line.extra).toMatchObject({ reason: "state-path-too-long" });
        expect(line.extra?.dataPathLength).toBeGreaterThan(110);
        expectActivityLogProof(
          "coding-runtime.undo-record.unavailable.emitted-line",
          formatActivityLogProofLine(line),
        );
      } finally {
        await fixture.stop();
      }
    },
  );

  it("makes a run's state in the folder chosen for it, never in the ordinary one", async () => {
    const afterStart = vi.fn();
    const fixture = await startBridgeFixture(facadeWith(admitWith(CHARGED)), undefined, {
      mode: "autonomous-delivery",
      readToolProfile: () => "native",
      toolIsolation: "standalone",
      chooseStateBase: "another-folder",
      afterStart,
    });
    try {
      expect(afterStart).toHaveBeenCalledExactlyOnceWith(
        fixture.runtime,
        join(fixture.stateBaseRoot, openCodeRunStateName(FIXTURE_RUN_ID, true)),
      );
      expect(existsSync(join(dirname(fixture.stateBaseRoot), "unused"))).toBe(false);
    } finally {
      await fixture.stop();
    }
  });

  // #4491: npm exports a configured registry to every process it starts, so a Keiko started through
  // npx or npm run hands the person's registry to the native run by name, and npm reads that before
  // the run's user config. The launched runtime must name the relay instead, and a run that inherits
  // no name gets none, so a project `.npmrc` keeps its precedence.
  it.each([
    { inherited: true, expected: "http://127.0.0.1:1983/api/coding-sidecar/repository/relay1/" },
    { inherited: false, expected: undefined },
  ])(
    "launches a native run with the relay as npm's registry only in place of an inherited one: %j",
    async ({ inherited, expected }) => {
      const realHome = tempDir("keiko-build-settings-home-");
      writeFileSync(
        join(realHome, ".npmrc"),
        "registry=https://npm.corp.example/group/\n//npm.corp.example/group/:_authToken=PLANTED-npm-token-0123456789abcdef\n",
      );
      const fixture = await startBridgeFixture(facadeWith(admitWith(CHARGED)), undefined, {
        mode: "supervised-coding",
        readToolProfile: () => "native",
        buildSettingsHome: realHome,
        ...(inherited
          ? { processEnv: { npm_config_registry: "https://npm.corp.example/group/" } }
          : {}),
        repositoryRelay: {
          relay: {
            bind: () => ({ relayId: "relay1", capability: "c".repeat(43) }),
            authenticate: () => undefined,
            wasRevoked: () => false,
            releaseRun: () => undefined,
            revoke: () => undefined,
          },
          origin: "http://127.0.0.1:1983",
          env: {},
        },
      });
      try {
        expect(fixture.preparation.env.npm_config_registry).toBe(expected);
        expect(fixture.preparation.env.NPM_CONFIG_REGISTRY).toBe(expected);
        expect(JSON.stringify(fixture.preparation.env)).not.toContain("npm.corp.example");
        expect(JSON.stringify(fixture.preparation.env)).not.toContain("PLANTED");
      } finally {
        await fixture.stop();
      }
    },
  );

  // #4271: a native launch carries the user's mirror and registry as sanitized copies in its private
  // home, never a credential, and records the admission body-free. The mapped profiles carry none.
  it("admits sanitized build settings into a native run's private home and not a mapped one", async () => {
    const realHome = tempDir("keiko-build-settings-home-");
    mkdirSync(join(realHome, ".m2", "repository"), { recursive: true });
    writeFileSync(
      join(realHome, ".m2", "settings.xml"),
      "<settings><servers><server><id>c</id><password>PLANTED-SECRET</password></server></servers>" +
        "<mirrors><mirror><id>c</id><mirrorOf>*</mirrorOf><url>https://nexus.corp/m</url></mirror></mirrors></settings>",
    );
    writeFileSync(
      join(realHome, ".npmrc"),
      "registry=https://registry.corp/\n_authToken=PLANTED\n",
    );
    const activityLog = createBufferedServerLogSink();
    const fixture = await startBridgeFixture(facadeWith(admitWith(CHARGED)), undefined, {
      mode: "supervised-coding",
      readToolProfile: () => "native",
      buildSettingsHome: realHome,
      activityLog,
    });
    try {
      const userConfig = fixture.preparation.env.NPM_CONFIG_USERCONFIG ?? "";
      expect(readFileSync(userConfig, "utf8")).toBe("registry=https://registry.corp/\n");
      const settings = readFileSync(
        join(dirname(dirname(userConfig)), "home", ".m2", "settings.xml"),
        "utf8",
      );
      expect(settings).toContain("https://nexus.corp/m");
      expect(JSON.stringify([settings, fixture.preparation.env])).not.toContain("PLANTED");
      // Java ignores HOME: every JVM of the run gets the private user.home, Gradle its private
      // user home, and Maven the user's read-only cache only as the tail of its own repository.
      const home = join(dirname(dirname(userConfig)), "home");
      const javaOptions = fixture.preparation.env.JAVA_TOOL_OPTIONS ?? "";
      expect(javaOptions).toContain(`'-Duser.home=${home}'`);
      expect(javaOptions).toContain(
        `'-Dmaven.repo.local.tail=${realpathSync(join(realHome, ".m2", "repository"))}'`,
      );
      expect(fixture.preparation.env.GRADLE_USER_HOME).toBe(join(home, ".gradle"));
      const admitted = activityLog.events.filter(
        (event) => event.op === "coding-runtime.native-build-settings.admitted",
      );
      expect(admitted).toHaveLength(1);
      expect(admitted[0]).toMatchObject({ correlationId: FIXTURE_RUN_ID });
      expect(admitted[0]?.extra).toMatchObject({
        launchMode: "supervised-coding",
        mavenSettings: "sanitized",
        npmConfig: "sanitized",
      });
    } finally {
      await fixture.stop();
    }
    const mapped = await startBridgeFixture(facadeWith(admitWith(CHARGED)), undefined, {
      readToolProfile: () => "direct",
      buildSettingsHome: realHome,
      activityLog,
    });
    try {
      expect(mapped.preparation.env).not.toHaveProperty("NPM_CONFIG_USERCONFIG");
      expect(mapped.preparation.env).not.toHaveProperty("GRADLE_USER_HOME");
      expect(mapped.preparation.env.JAVA_TOOL_OPTIONS).not.toContain("user.home");
      expect(
        activityLog.events.filter(
          (event) => event.op === "coding-runtime.native-build-settings.admitted",
        ),
      ).toHaveLength(1);
    } finally {
      await mapped.stop();
    }
  });

  // #3903 AC1: the further gateway models and the configured per-agent overrides reach the binding,
  // and one body-free line records their counts.
  it("binds the agents' gateway models and records the offered and configured counts", async () => {
    const activityLog = createBufferedServerLogSink();
    const observeAgentModels = vi.fn();
    const fixture = await startBridgeFixture(facadeWith(admitWith(CHARGED)), undefined, {
      mode: "autonomous-delivery",
      readToolProfile: () => "native",
      activityLog,
      safeActivity: {
        arm: vi.fn(),
        clear: vi.fn(),
        ingest: (): true => true,
        recordDrops: vi.fn(),
        settleTool: vi.fn(),
        observeAgentModels,
      },
      configDocuments: () =>
        Promise.resolve([
          {
            agents: {
              explore: { model: "gemma-small" },
              general: { model: "openai/gpt-x" },
              absent: { model: "gemma-small" },
            },
          },
        ]),
      agentModelCatalog: () => ({
        runModelId: "gemma-large",
        models: {
          "gemma-small": {
            contextWindowTokens: 16_384,
            maxInputTokens: 12_000,
            maxOutputTokens: 2_048,
          },
        },
      }),
    });
    try {
      const binding = JSON.parse(fixture.preparation.env.OPENCODE_CONFIG_CONTENT ?? "null") as {
        readonly agents?: unknown;
        readonly providers: Record<string, { readonly models: Record<string, unknown> }>;
      };
      expect(binding.agents).toEqual({ explore: { model: "keiko-runtime/gemma-small" } });
      expect(Object.keys(binding.providers["keiko-runtime"]?.models ?? {}).sort()).toEqual([
        "coding",
        "gemma-small",
      ]);
      const [bound] = activityLog.events.filter(
        (event) => event.op === "coding-runtime.agent-models.bound",
      );
      expect(
        expectActivityLogProof(
          "coding-runtime.agent-models.bound.emitted-line",
          formatActivityLogProofLine(bound ?? {}),
        ),
      ).toMatchObject({
        correlationId: FIXTURE_RUN_ID,
        offeredModelCount: 1,
        configuredAgentCount: 1,
        refusedAgentCount: 2,
        replacedAgentCount: 1,
      });
      expect(JSON.stringify(bound)).not.toMatch(/gemma|gpt-x|general/u);
      // U-53: the run's observer learns once which agent runs on another model than it asks for.
      expect(observeAgentModels).toHaveBeenCalledExactlyOnceWith({
        replaced: [{ agent: "general", wanted: "openai/gpt-x", used: "gemma-large" }],
        unusedCount: 1,
      });
    } finally {
      await fixture.stop();
    }
  });

  // Parity row S11: every profile binds the producer's provider policy and keeps the hosted free
  // models off, so the runtime knows no model route but the Model Gateway. The line is read from
  // the configuration and environment the run was actually given.
  it.each(["native", "direct"] as const)(
    "records that a %s launch admits only the gateway-bound provider",
    async (toolProfile) => {
      const activityLog = createBufferedServerLogSink();
      const fixture = await startBridgeFixture(facadeWith(admitWith(CHARGED)), undefined, {
        mode: "governed-assist",
        readToolProfile: () => toolProfile,
        activityLog,
      });
      try {
        if (process.platform === "darwin") {
          expect(fixture.preparation.env.OPENCODE_DISABLE_FILEWATCHER).toBe("true");
        }
        expect(fixture.preparation.env.OPENCODE_DISABLE_FREE_MODELS).toBe("1");
        const bound = activityLog.events.filter(
          (event) => event.op === "coding-runtime.provider-policy.bound",
        );
        expect(bound).toHaveLength(1);
        expect(bound[0]).toMatchObject({ correlationId: FIXTURE_RUN_ID });
        expect(bound[0]?.extra).toMatchObject({
          runId: FIXTURE_RUN_ID,
          providerPolicy: "gateway-only",
          freeModels: "disabled",
          modelsFetch: "disabled",
          toolProfile,
        });
        expectActivityLogProof(
          "coding-runtime.provider-policy.bound.emitted-line",
          formatActivityLogProofLine(bound[0] ?? {}),
        );
      } finally {
        await fixture.stop();
      }
    },
  );

  it("control: a mapped launch carries no formatter setting and records no decision", async () => {
    const activityLog = createBufferedServerLogSink();
    const fixture = await startBridgeFixture(facadeWith(admitWith(CHARGED)), undefined, {
      mode: "autonomous-delivery",
      readToolProfile: () => "direct",
      activityLog,
    });
    try {
      expect(fixture.preparation.env).not.toHaveProperty("OPENCODE_CONFIG_CONTENT");
      expect(
        activityLog.events.some((event) => event.op === "coding-runtime.native-formatter.bound"),
      ).toBe(false);
    } finally {
      await fixture.stop();
    }
  });

  // The formatter's setting is part of the launch configuration and cannot follow a narrowing.
  // The only launch mode that enables it is one whose resume cannot narrow in place, so a tree that
  // may format can never be acknowledged as Ask for approval while it still would.
  it("refuses to narrow a formatter-enabled tree in place to a mode that forbids the formatter", async () => {
    const fixture = await startBridgeFixture(facadeWith(admitWith(CHARGED)), undefined, {
      mode: "autonomous-delivery",
      readToolProfile: () => "native",
      activityLog: createBufferedServerLogSink(),
    });
    try {
      const binding = JSON.parse(fixture.preparation.env.OPENCODE_CONFIG_CONTENT ?? "null") as {
        readonly formatter?: unknown;
      };
      expect(binding.formatter).toBe(true);
      expect(fixture.runtime.manager.pause(FIXTURE_RUN_ID)).toMatchObject({ ok: true });
      expect(fixture.runtime.manager.resume(FIXTURE_RUN_ID, "governed-assist")).toEqual({
        ok: false,
        failureCode: "authority-resolution-failed",
        retryable: false,
      });
    } finally {
      await fixture.stop();
    }
  });

  const SOURCE = { messageID: "msg_assistant_1", id: "call_read_1" } as const;
  const handleAsk = (
    fixture: Awaited<ReturnType<typeof startBridgeFixture>>,
    body: string,
  ): Promise<{ readonly status: number; readonly body: string }> =>
    fixture.runtime.toolBridge.handle({ method: "POST", headers: new Headers(authorized), body });

  it("hands the authority owner the original invocation identity of a tool-sourced check (#3897 review)", async () => {
    const admit = admitWith(CHARGED);
    const childSessions: Record<string, unknown>[] = [];
    const fixture = await startBridgeFixture(facadeWith(admit), undefined, {
      mode: "autonomous-delivery",
      childSessions,
    });
    const workspaceRoot = fixture.preparation.env.KEIKO_CODING_WORKSPACE_ROOT ?? "";
    childSessions.push({
      id: "ses_child",
      parentID: "ses_tool",
      location: { directory: workspaceRoot },
    });
    try {
      // Two checks of one tool call (an edit and the directory it touches) name one invocation.
      await handleAsk(fixture, nativeAsk("ses_tool", "read", SOURCE));
      await handleAsk(fixture, nativeAsk("ses_tool", "edit", SOURCE));
      // The same message and call ids in a child session are the child's own invocation.
      await handleAsk(fixture, nativeAsk("ses_child", "read", SOURCE));
      expect(admit.mock.calls.map(([input]) => input.invocation)).toEqual([
        { sessionId: "ses_tool", messageId: "msg_assistant_1", callId: "call_read_1" },
        { sessionId: "ses_tool", messageId: "msg_assistant_1", callId: "call_read_1" },
        { sessionId: "ses_child", messageId: "msg_assistant_1", callId: "call_read_1" },
      ]);
    } finally {
      await fixture.stop();
    }
  });

  it("records how a check was charged and why the authority refused one, without a path (#3897 review)", async () => {
    const activityLog = createBufferedServerLogSink();
    const answers = [
      { ok: true, charge: "charged" },
      { ok: true, charge: "already-charged" },
      { ok: false, reason: "authority-budget-exceeded" },
      { ok: false, reason: "workspace-drift" },
    ] as const;
    let asked = 0;
    const admit = vi.fn<NativeAdmit>(() => {
      const answer = answers[asked] ?? CHARGED;
      asked += 1;
      return answer;
    });
    const fixture = await startBridgeFixture(facadeWith(admit), undefined, {
      mode: "supervised-coding",
      activityLog,
    });
    try {
      for (const callId of ["call_1", "call_1", "call_2", "call_3"])
        await handleAsk(fixture, nativeAsk("ses_tool", "read", { messageID: "msg_1", id: callId }));
      const decided = activityLog.events
        .filter((event) => event.op === "coding-runtime.native-policy.decided")
        .map((event) => event.extra);
      expect(decided).toMatchObject([
        { outcome: "allowed", invocationCharge: "charged" },
        { outcome: "allowed", invocationCharge: "already-charged" },
        { outcome: "authority-refused", authorityReason: "authority-budget-exceeded" },
        { outcome: "authority-refused", authorityReason: "drift" },
      ]);
      expect(decided[2]).not.toHaveProperty("invocationCharge");
      expect(decided[0]).not.toHaveProperty("authorityReason");
      expect(JSON.stringify(decided)).not.toContain("src/index.ts");
    } finally {
      await fixture.stop();
    }
  });

  it("tells the run evidence owner which call a refusal ended, and no call that was admitted", async () => {
    const refused = vi.fn();
    const nativeSettlement = { refused, settled: vi.fn() } as unknown as NonNullable<
      CodingToolFacade["nativeSettlement"]
    >;
    const admit = vi.fn<NativeAdmit>((input) =>
      input.invocation?.callId === "call_exhausted"
        ? { ok: false, reason: "authority-budget-exceeded" }
        : CHARGED,
    );
    const fixture = await startBridgeFixture(facadeWith(admit, nativeSettlement), undefined, {
      mode: "supervised-coding",
    });
    const source = (id: string): { readonly messageID: string; readonly id: string } => ({
      messageID: "msg_1",
      id,
    });
    try {
      await handleAsk(fixture, nativeAsk("ses_tool", "read", source("call_ok")));
      expect(refused).not.toHaveBeenCalled();
      // Refused by policy (internet below Full access), by the authority owner, and a check with no
      // tool source (nothing to tell: no call can be named).
      await handleAsk(fixture, nativeAsk("ses_tool", "webfetch", source("call_policy")));
      await handleAsk(fixture, nativeAsk("ses_tool", "read", source("call_exhausted")));
      await handleAsk(fixture, nativeAsk("ses_tool", "webfetch"));
      expect(refused.mock.calls).toEqual([
        [{ messageId: "msg_1", callId: "call_policy" }],
        [{ messageId: "msg_1", callId: "call_exhausted" }],
      ]);
    } finally {
      await fixture.stop();
    }
  });

  // #3901: an admitted project check is remembered by its call, so its exit status can become the
  // run's verification evidence; any other shell line is no check.
  it("tells the run evidence owner which admitted shell call is a project check (#3901)", async () => {
    const verificationAdmitted = vi.fn();
    const nativeSettlement = {
      refused: vi.fn(),
      settled: vi.fn(),
      verificationAdmitted,
      verificationDenied: vi.fn(),
    } as unknown as NonNullable<CodingToolFacade["nativeSettlement"]>;
    const fixture = await startBridgeFixture(
      facadeWith(admitWith(CHARGED), nativeSettlement),
      undefined,
      {
        mode: "autonomous-delivery",
      },
    );
    const shellAsk = (id: string, resources: readonly string[]): string =>
      JSON.stringify({
        action: "native-policy",
        runId: FIXTURE_RUN_ID,
        sessionID: "ses_tool",
        permission: "shell",
        resources,
        shellLines: [resources.join(" && ")],
        configured: "allow",
        source: { type: "tool", messageID: "msg_1", id },
      });
    try {
      await handleAsk(fixture, shellAsk("call_test", ["cd packages/app", "npm test"]));
      await handleAsk(fixture, shellAsk("call_typecheck", ["npm run typecheck"]));
      await handleAsk(fixture, shellAsk("call_listing", ["ls -la"]));
      await handleAsk(fixture, shellAsk("call_masked", ["npm test", "true"]));
      // The admitted line travels with its check, so a pass can credit what else it ran.
      expect(verificationAdmitted.mock.calls).toEqual([
        [{ messageId: "msg_1", callId: "call_test" }, "test", ["cd packages/app && npm test"]],
        [{ messageId: "msg_1", callId: "call_typecheck" }, "typecheck", ["npm run typecheck"]],
      ]);
      verificationAdmitted.mockReturnValueOnce("busy");
      const busy = await handleAsk(fixture, shellAsk("call_busy", ["npm test"]));
      expect(JSON.parse(busy.body)).toMatchObject({ effect: "deny" });
      expect(busy.body).toContain("RUN_ACTIVE");
      // Nobody else holds the folder: the refusal must not send the model looking for a run.
      verificationAdmitted.mockReturnValueOnce("check-unconfirmed");
      const unconfirmed = await handleAsk(fixture, shellAsk("call_unconfirmed", ["npm test"]));
      expect(JSON.parse(unconfirmed.body)).toMatchObject({ effect: "deny" });
      expect(unconfirmed.body).toContain("CHECK_NOT_STARTED");
      expect(unconfirmed.body).not.toContain("RUN_ACTIVE");
      const retry = await handleAsk(fixture, shellAsk("call_retry", ["npm test"]));
      expect(JSON.parse(retry.body)).toMatchObject({ effect: "allow" });
    } finally {
      await fixture.stop();
    }
  });

  it("proves ancestry only through a bounded parent chain inside the workspace", async () => {
    const { nativeSessionDescendsFromRun } = await compositionModule();
    const ws = "/ws";
    const at = (id: string, parentID?: string, directory = ws): Record<string, unknown> => ({
      id,
      ...(parentID === undefined ? {} : { parentID }),
      location: { directory },
    });
    expect(nativeSessionDescendsFromRun([at("c", "p")], "c", "p", ws)).toBe(true);
    expect(nativeSessionDescendsFromRun([at("c", "p"), at("g", "c")], "g", "p", ws)).toBe(true);
    expect(nativeSessionDescendsFromRun([at("c", "p", "/other")], "c", "p", ws)).toBe(false);
    expect(nativeSessionDescendsFromRun([at("c")], "c", "p", ws)).toBe(false);
    expect(nativeSessionDescendsFromRun([at("c", "c")], "c", "p", ws)).toBe(false);
    expect(nativeSessionDescendsFromRun([at("a", "b"), at("b", "a")], "a", "p", ws)).toBe(false);
    const deep = Array.from({ length: 10 }, (_, i) =>
      at(`s${String(i)}`, i === 0 ? "p" : `s${String(i - 1)}`),
    );
    expect(nativeSessionDescendsFromRun(deep, "s9", "p", ws)).toBe(false);
    expect(nativeSessionDescendsFromRun(deep, "s6", "p", ws)).toBe(true);
  });
});

const producerHistory = {
  part: (
    callId: string,
    name: string,
    status: "running" | "completed" | "error",
    errorType: "ToolError" | "permission.rejected" = "ToolError",
  ): Record<string, unknown> => ({
    type: "tool",
    id: callId,
    name,
    executed: true,
    native: {},
    time: { created: 5, ran: 6, ...(status === "running" ? {} : { completed: 7 }) },
    state: {
      status,
      input: { filePath: "PRIVATE_PATH" },
      ...(status === "completed" ? { content: [{ type: "text", text: "PRIVATE_OUTPUT" }] } : {}),
      ...(status === "error" ? { error: { type: errorType, message: "PRIVATE_TOOL_ERROR" } } : {}),
    },
  }),
  // The history endpoint lists newest first.
  history: (
    content: readonly Record<string, unknown>[],
  ): readonly Readonly<Record<string, unknown>>[] =>
    [
      { id: "msg_user", type: "user", time: { created: 1 }, text: "Task" },
      { id: "msg_assistant", type: "assistant", time: { created: 2 }, content },
    ].reverse(),
  frame: (type: string, number: number): Uint8Array =>
    new TextEncoder().encode(
      `data: ${JSON.stringify({
        id: `evt_native_${String(number)}`,
        type,
        data: { sessionID: "ses_tool", assistantMessageID: "msg_assistant", ordinal: 0 },
      })}\n\n`,
    ),
};

interface ToolHistoryProducer {
  readonly control: StartBridgeControl;
  readonly refresh: (parts: readonly Record<string, unknown>[]) => Promise<void>;
}

function toolHistoryProducer(
  initial: readonly Record<string, unknown>[] = [],
): ToolHistoryProducer {
  const historyCalls: Readonly<Record<string, number>>[] = [];
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  let content = initial;
  let hints = 0;
  return {
    control: {
      historyCalls,
      onSseStart: (controller): void => {
        stream = controller;
      },
      historyResponseFactory: () => Promise.resolve(v2Envelope(producerHistory.history(content))),
    },
    refresh: async (parts): Promise<void> => {
      if (stream === undefined) throw new Error("expected the event stream");
      content = parts;
      const reads = historyCalls.length;
      hints += 1;
      stream.enqueue(producerHistory.frame("session.step.ended", hints));
      await vi.waitFor(() => {
        expect(historyCalls.length).toBeGreaterThan(reads);
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
  };
}

describe("native tool evidence from the runtime's own history (#3873, #3897 review)", () => {
  const completed = {
    status: "completed" as const,
    evidence: [],
    read: { text: "fixture", byteCount: 7, digest: "f".repeat(64) },
  };
  const authorized = { authorization: `Bearer ${TOOL_CAPABILITY}` };
  const { part, history, frame } = producerHistory;
  const policyAsk = (permission: string, callId: string): string =>
    JSON.stringify({
      action: "native-policy",
      runId: FIXTURE_RUN_ID,
      sessionID: "ses_tool",
      permission,
      resources: ["https://example.invalid/doc"],
      source: { type: "tool", messageID: "msg_assistant", id: callId },
      configured: "ask",
    });

  async function runHistory(
    profile: "native" | "direct",
  ): Promise<{ readonly settled: [string | undefined, string][] }> {
    const settled: [string | undefined, string][] = [];
    const nativeSettlement = createCodingToolNativeSettlementFacet((action, status) => {
      settled.push([action, status]);
    });
    // Keiko's generated read is settled by the facade in the direct control.
    const tool = (native: string): string =>
      profile === "native" ? native : "keiko_workspace_read";
    let content: readonly Record<string, unknown>[] = [
      part("call_read_1", tool("read"), "completed"),
      part("call_edit_1", tool("edit"), "completed"),
    ];
    const producer = toolHistoryProducer(content);
    const fixture = await startBridgeFixture(
      {
        execute: vi.fn(() => Promise.resolve(completed)),
        nativeEffect: { admit: () => ({ ok: true, charge: "charged" }) },
        nativeSettlement,
      },
      undefined,
      {
        mode: "supervised-coding",
        readToolProfile: () => profile,
        ...producer.control,
      },
    );
    try {
      await producer.refresh(content);
      // The policy refused the fetch (internet is a Full access capability): the runtime ends it as a
      // failed call, the later calls run, and one is still running when the history is read.
      await fixture.runtime.toolBridge.handle({
        method: "POST",
        headers: new Headers(authorized),
        body: policyAsk("webfetch", "call_fetch_1"),
      });
      content = [
        ...content,
        part("call_fetch_1", tool("webfetch"), "error"),
        part("call_read_2", tool("read"), "completed"),
        part("call_shell_1", tool("shell"), "running"),
      ];
      await producer.refresh(content);
      // A reconnect or a repeated history read reports the same calls again.
      await producer.refresh(content);
      await producer.refresh(content);
      return { settled };
    } finally {
      await fixture.stop();
    }
  }

  it("records what a native edit wrote, so an undo never overwrites a human edit made after it", async () => {
    const settled: string[] = [];
    const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
    const revert = {
      requests: [] as { method: string; path: string; body?: string }[],
      diff: [
        { file: "a.txt", patch: "", additions: 1, deletions: 1, status: "modified" },
      ] as unknown[],
      messages: [] as unknown[],
      staged: {
        messageID: "msg_user",
        files: [{ file: "a.txt", patch: "", additions: 1, deletions: 1, status: "modified" }],
      } as unknown,
    };
    const fixture = await startBridgeFixture(
      {
        execute: vi.fn(() => Promise.resolve(completed)),
        nativeEffect: { admit: () => ({ ok: true, charge: "charged" }) },
        nativeSettlement: createCodingToolNativeSettlementFacet((action) => {
          settled.push(String(action));
        }),
      },
      undefined,
      {
        mode: "autonomous-delivery",
        readToolProfile: () => "native",
        onSseStart: (controller): void => {
          streams.push(controller);
        },
        runControl: { promptBodies: [], abortSessions: [], statusResponses: [{}], revert },
      },
    );
    try {
      const workspaceRoot = fixture.preparation.env.KEIKO_CODING_WORKSPACE_ROOT ?? "";
      const file = join(workspaceRoot, "a.txt");
      writeFileSync(file, "as the native edit wrote it\n");
      const ask = await fixture.runtime.toolBridge.handle({
        method: "POST",
        headers: new Headers(authorized),
        body: JSON.stringify({
          action: "native-policy",
          runId: FIXTURE_RUN_ID,
          sessionID: "ses_tool",
          permission: "edit",
          resources: ["a.txt"],
          source: { type: "tool", messageID: "msg_assistant", id: "call_edit_1" },
          configured: "allow",
        }),
      });
      expect(ask.body).toBe('{"effect":"allow"}');
      revert.messages = [...history([part("call_edit_1", "edit", "completed")])].reverse();
      streams[0]?.enqueue(frame("session.step.ended", 1));
      await vi.waitFor(() => {
        expect(settled).toEqual(["edit"]);
      });
      const port = fixture.runtime.runPort;
      // Healthy control first: with the file as the native edit wrote it, the undo stages, and the
      // undo waits for the edit's image, so the human edit below lands after it was taken.
      await expect(port.revertTurn?.(FIXTURE_RUN_ID, "undo")).resolves.toMatchObject({ ok: true });
      await expect(port.revertTurn?.(FIXTURE_RUN_ID, "restore")).resolves.toMatchObject({
        ok: true,
      });
      revert.requests.length = 0;
      writeFileSync(file, "a human edit after it\n");
      await expect(port.revertTurn?.(FIXTURE_RUN_ID, "undo")).resolves.toEqual({
        ok: false,
        reason: "workspace-changed",
      });
      expect(revert.requests.map(({ path }) => path)).not.toContain(
        "/api/session/ses_tool/revert/stage",
      );
    } finally {
      await fixture.stop();
    }
  });

  // Neither a failed edit nor one of a child agent reports back. Waiting for it would hide what
  // another editor saved in the file before the turn's next edit of it (FU-1224-09.12).
  it.each([
    ["an edit that failed", "ses_tool", [part("call_first", "edit", "error")]],
    ["a child agent's edit", "ses_child", []],
  ] as const)(
    "names a file saved outside Keiko between %s and the turn's next edit",
    async (_name, sessionID, firstSettles) => {
      const settled: string[] = [];
      const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
      const childSessions: Record<string, unknown>[] = [];
      const changed = { file: "a.txt", patch: "", additions: 1, deletions: 1, status: "modified" };
      const revert = { requests: [], diff: [changed], messages: [] as unknown[], staged: {} };
      const fixture = await startBridgeFixture(
        {
          execute: vi.fn(() => Promise.resolve(completed)),
          nativeEffect: { admit: () => ({ ok: true, charge: "charged" }) },
          nativeSettlement: createCodingToolNativeSettlementFacet((_action, status) => {
            settled.push(status);
          }),
        },
        undefined,
        {
          mode: "autonomous-delivery",
          readToolProfile: () => "native",
          childSessions,
          onSseStart: (controller): void => {
            streams.push(controller);
          },
          runControl: { promptBodies: [], abortSessions: [], statusResponses: [{}], revert },
        },
      );
      const root = fixture.preparation.env.KEIKO_CODING_WORKSPACE_ROOT ?? "";
      childSessions.push({ id: "ses_child", parentID: "ses_tool", location: { directory: root } });
      const file = join(root, "a.txt");
      const admitEdit = async (session: string, id: string): Promise<void> => {
        const ask = await fixture.runtime.toolBridge.handle({
          method: "POST",
          headers: new Headers(authorized),
          body: JSON.stringify({
            action: "native-policy",
            runId: FIXTURE_RUN_ID,
            sessionID: session,
            permission: "edit",
            resources: ["a.txt"],
            source: { type: "tool", messageID: "msg_assistant", id },
            configured: "allow",
          }),
        });
        expect(ask.body).toBe('{"effect":"allow"}');
      };
      const settle = async (
        parts: readonly Record<string, unknown>[],
        sequence: number,
      ): Promise<void> => {
        revert.messages = [...history([...parts])].reverse();
        streams[0]?.enqueue(frame("session.step.ended", sequence));
        await vi.waitFor(() => {
          expect(settled).toHaveLength(parts.length);
        });
      };
      try {
        writeFileSync(file, "before\n");
        await admitEdit(sessionID, "call_first");
        if (firstSettles.length > 0) await settle(firstSettles, 1);
        writeFileSync(file, "saved in another editor\n");
        await admitEdit("ses_tool", "call_next");
        writeFileSync(file, "keiko's edit on top\n");
        await settle([...firstSettles, part("call_next", "edit", "completed")], 2);

        await expect(fixture.runtime.runPort.revertState?.(FIXTURE_RUN_ID)).resolves.toMatchObject({
          unattributed: { count: 1, paths: ["a.txt"] },
        });
      } finally {
        await fixture.stop();
      }
    },
  );

  it.each([
    { stateDirectory: "state", record: "ready", tree: "tree", reason: "turn-not-recorded" },
    {
      stateDirectory: "s".repeat(90),
      record: "initialising",
      tree: "tree.init-12-ab",
      reason: "state-path-too-long",
    },
  ] as const)("explains a missing turn with a $record Undo record", async (scenario) => {
    const { stateDirectory, record, tree, reason } = scenario;
    const activityLog = createBufferedServerLogSink();
    const settled: string[] = [];
    const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
    const revert = {
      requests: [] as { method: string; path: string; body?: string }[],
      diff: [] as unknown[],
      messages: [] as unknown[],
      staged: {} as unknown,
    };
    const control: StartBridgeControl = {
      mode: "autonomous-delivery",
      readToolProfile: () => "native",
      toolIsolation: "standalone",
      stateDirectory,
      activityLog,
      onSseStart: (controller): void => {
        streams.push(controller);
      },
      runControl: { promptBodies: [], abortSessions: [], statusResponses: [{}], revert },
    };
    const fixture = await startBridgeFixture(
      {
        execute: vi.fn(() => Promise.resolve(completed)),
        nativeEffect: { admit: () => ({ ok: true, charge: "charged" }) },
        nativeSettlement: createCodingToolNativeSettlementFacet((action) => {
          settled.push(String(action));
        }),
      },
      undefined,
      control,
    );
    try {
      const dataDirectory = join(
        fixture.stateBaseRoot,
        stateNameOf(control, FIXTURE_RUN_ID),
        "d",
        "opencode",
      );
      mkdirSync(join(dataDirectory, "snapshot", "project", tree), { recursive: true });
      const port = fixture.runtime.runPort;
      await expect(port.submitTask(FIXTURE_RUN_ID, "an edit the diff does not name")).resolves.toBe(
        true,
      );
      const ask = await fixture.runtime.toolBridge.handle({
        method: "POST",
        headers: new Headers(authorized),
        body: JSON.stringify({
          action: "native-policy",
          runId: FIXTURE_RUN_ID,
          sessionID: "ses_tool",
          permission: "edit",
          resources: ["a.txt"],
          source: { type: "tool", messageID: "msg_assistant", id: "call_edit_1" },
          configured: "allow",
        }),
      });
      expect(ask.body).toBe('{"effect":"allow"}');
      const workspaceRoot = fixture.preparation.env.KEIKO_CODING_WORKSPACE_ROOT ?? "";
      writeFileSync(join(workspaceRoot, "a.txt"), "as the native edit wrote it\n");
      revert.messages = [...history([part("call_edit_1", "edit", "completed")])].reverse();
      streams[0]?.enqueue(frame("session.step.ended", 1));
      await vi.waitFor(() => {
        expect(settled).toEqual(["edit"]);
      });
      await port.waitForTerminal(FIXTURE_RUN_ID, AbortSignal.timeout(5_000));

      await vi.waitFor(() => {
        expect(activityLog.events).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              op: "coding-runtime.revert.refused",
              extra: expect.objectContaining({
                reason: "turn-not-recorded",
                undoRecord: record,
                dataPathLength: dataDirectory.length,
              }) as unknown,
            }),
          ]),
        );
      });
      await expect(port.revertState?.(FIXTURE_RUN_ID)).resolves.toMatchObject({
        staged: false,
        fileCount: 0,
        unavailable: reason,
      });
    } finally {
      await fixture.stop();
    }
  });

  it("counts each completed native call once, a policy refusal as a refusal, and a running call not at all", async () => {
    const { settled } = await runHistory("native");
    expect(settled).toEqual([
      ["read", "completed"],
      ["edit", "completed"],
      ["egress", "denied"],
      ["read", "completed"],
    ]);
  });

  function shellHistory(exitCode: number, finished: boolean): readonly Record<string, unknown>[] {
    return history([
      {
        ...part("call_shell_evidence", "shell", finished ? "completed" : "running"),
        state: {
          status: finished ? "completed" : "running",
          input: { command: "npm test", workdir: "packages/app" },
          ...(finished
            ? { content: [{ type: "text", text: "Synthetic check" }], metadata: { exit: exitCode } }
            : {}),
        },
      },
    ]);
  }

  it("retires the exact native job on a later committed report", async () => {
    const facet = createCodingToolNativeSettlementFacet(undefined);
    const observe = vi.fn<NonNullable<typeof facet.verificationShell>>();
    const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
    const messages = [
      ...history([
        {
          ...part("call_live", "shell", "completed"),
          state: {
            status: "completed",
            input: { command: "npm test" },
            content: [{ type: "text", text: "PRIVATE_HANDOFF" }],
            metadata: { status: "running", shellID: "sh_fixture" },
          },
        },
      ]),
    ];
    const fixture = await startBridgeFixture(
      {
        execute: vi.fn(() => Promise.resolve(completed)),
        nativeSettlement: { ...facet, verificationShell: observe },
      },
      undefined,
      {
        mode: "autonomous-delivery",
        readToolProfile: () => "native",
        onSseStart: (controller): void => {
          streams.push(controller);
        },
        historyResponseFactory: () => Promise.resolve(v2Envelope(messages)),
      },
    );
    try {
      await vi.waitFor(() => {
        expect(observe).toHaveBeenCalledWith(
          expect.objectContaining({ state: "running", callId: "call_live", shellId: "sh_fixture" }),
        );
      });
      messages.unshift({
        id: "msg_done",
        type: "synthetic",
        time: { created: 12 },
        metadata: { source: "shell", shellID: "sh_fixture", state: "completed", exit: 0 },
        text: "PRIVATE_REPORT",
        description: "PRIVATE_DESCRIPTION",
      });
      streams[0]?.enqueue(frame("session.step.ended", 1));
      await vi.waitFor(() => {
        expect(observe).toHaveBeenCalledWith({ state: "ended", shellId: "sh_fixture" });
      });
      expect(observe).toHaveBeenCalledTimes(2);
    } finally {
      await fixture.stop();
    }
  });

  it.each([0, 7])(
    "projects a native shell terminal state with its exit status, not its check evidence (%i)",
    async (exitCode) => {
      const projection = createCodingSafeActivityProjection({ now: () => Date.parse(RUNTIME_NOW) });
      projection.open({
        runId: FIXTURE_RUN_ID,
        workspaceId: "workspace-shell-evidence",
        authorityExpiresAt: new Date(Date.parse(RUNTIME_NOW) + 60_000).toISOString(),
        workspaceIsCurrent: () => true,
      });
      const ingest = vi.fn((signal: CodingSafeActivitySignal) =>
        projection.ingest(FIXTURE_RUN_ID, signal),
      );
      const nativeSettlement = createCodingToolNativeSettlementFacet(undefined);
      const settled = vi.spyOn(nativeSettlement, "settled");
      const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
      let finished = false;
      const fixture = await startBridgeFixture(
        { execute: vi.fn(() => Promise.resolve(completed)), nativeSettlement },
        undefined,
        {
          mode: "autonomous-delivery",
          readToolProfile: () => "native",
          safeActivity: {
            arm: vi.fn(),
            clear: vi.fn(),
            ingest,
            recordDrops: vi.fn(),
            settleTool: vi.fn(),
          },
          onSseStart: (controller): void => {
            streams.push(controller);
          },
          historyResponseFactory: () =>
            Promise.resolve(v2Envelope(shellHistory(exitCode, finished))),
        },
      );
      try {
        const toolState = (): string | undefined => {
          const feed = projection.currentContent()?.feed;
          return feed?.availability === "available"
            ? feed.turns.flatMap((turn) => turn.tools)[0]?.state
            : undefined;
        };
        await vi.waitFor(() => {
          expect(toolState()).toBe("running");
        });
        finished = true;
        streams[0]?.enqueue(frame("session.step.ended", 1));
        await vi.waitFor(() => {
          expect(toolState()).toBe(exitCode === 0 ? "succeeded" : "failed");
        });
        expect(settled).toHaveBeenCalledWith(
          expect.objectContaining({
            exitCode,
            exitStatusCheck: "test",
            ownWorkdir: true,
            workdir: "packages/app",
          }),
        );
        const terminal = ingest.mock.calls
          .map(([signal]) => signal)
          .find(
            (signal) =>
              signal.kind === "tool" && (signal.state === "succeeded" || signal.state === "failed"),
          );
        expect(terminal).toBeDefined();
        expect(terminal).not.toHaveProperty("exitCode");
        expect(terminal).not.toHaveProperty("exitStatusCheck");
        expect(terminal).not.toHaveProperty("ownWorkdir");
        expect(terminal).not.toHaveProperty("workdir");
        expect(terminal).not.toHaveProperty("checkScopeDigest");
        expect(
          settled.mock.calls.find(([value]) => value.exitStatusCheck === "test")?.[0]
            .checkScopeDigest,
        ).toMatch(/^[0-9a-f]{64}$/u);
        // The timeline says why a command failed: its exit status, the command, the bounded ends
        // of what it printed and how long it ran. The check evidence and the workdir stay out.
        const presentation = {
          exitCode,
          ...(exitCode === 0 ? {} : { failureOrigin: "command-failed" }),
          durationMs: 1,
          command: { text: "npm test", truncated: false },
          output: {
            head: "Synthetic check",
            tail: "",
            lineCount: 1,
            hiddenLineCount: 0,
            truncated: false,
          },
        };
        expect(terminal).toHaveProperty("presentation", presentation);
        const feed = projection.currentContent()?.feed;
        const projected = feed?.availability === "available" ? feed.turns[0]?.tools[0] : undefined;
        expect(projected?.presentation).toEqual(
          exitCode === 0 ? presentation : { ...presentation, failureCount: 1 },
        );
      } finally {
        await fixture.stop();
      }
    },
  );

  // #3901: the plan agent's notes are planning, not an edit a check must cover, and a child
  // session's edit settles on the child, whose history the run does not read.
  it("counts workspace edits, not plan notes, and a child's edit from its admission", async () => {
    const edits: string[] = [];
    const nativeSettlement = createCodingToolNativeSettlementFacet(undefined, {
      observeEditOutcome: (outcome): void => {
        edits.push(outcome.kind);
      },
    });
    const historyCalls: Readonly<Record<string, number>>[] = [];
    const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
    const childSessions: Record<string, unknown>[] = [];
    let content: readonly Record<string, unknown>[] = [];
    const fixture = await startBridgeFixture(
      {
        execute: vi.fn(() => Promise.resolve(completed)),
        nativeEffect: { admit: () => ({ ok: true, charge: "charged" }) },
        nativeSettlement,
      },
      undefined,
      {
        mode: "autonomous-delivery",
        readToolProfile: () => "native",
        historyCalls,
        childSessions,
        onSseStart: (controller): void => {
          streams.push(controller);
        },
        historyResponseFactory: () => Promise.resolve(v2Envelope(history(content))),
      },
    );
    try {
      const workspaceRoot = fixture.preparation.env.KEIKO_CODING_WORKSPACE_ROOT ?? "";
      childSessions.push({
        id: "ses_child",
        parentID: "ses_tool",
        location: { directory: workspaceRoot },
      });
      const plan = openCodePlanDirectory(join(fixture.stateBaseRoot, FIXTURE_RUN_ID));
      const editAsk = async (
        callId: string,
        resource: string,
        sessionID = "ses_tool",
      ): Promise<Awaited<ReturnType<typeof fixture.runtime.toolBridge.handle>>> =>
        fixture.runtime.toolBridge.handle({
          method: "POST",
          headers: new Headers(authorized),
          body: JSON.stringify({
            action: "native-policy",
            runId: FIXTURE_RUN_ID,
            sessionID,
            permission: "edit",
            resources: [resource],
            source: { type: "tool", messageID: "msg_assistant", id: callId },
            configured: "ask",
          }),
        });
      expect((await editAsk("call_plan", join(plan, "feature.md"))).status).toBe(200);
      expect((await editAsk("call_edit", "src/a.ts")).status).toBe(200);
      expect(edits, "an admitted edit of the run's own session waits for its settlement").toEqual(
        [],
      );
      expect((await editAsk("call_child", "src/b.ts", "ses_child")).status).toBe(200);
      expect(edits, "a child's workspace edit counts from its admission").toEqual(["applied"]);
      content = [part("call_plan", "edit", "completed"), part("call_edit", "edit", "completed")];
      const stream = streams[0];
      if (stream === undefined) throw new Error("expected the event stream");
      const reads = historyCalls.length;
      stream.enqueue(frame("session.step.ended", 1));
      await vi.waitFor(() => {
        expect(historyCalls.length).toBeGreaterThan(reads);
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(edits, "the workspace edit counts; the plan note does not").toEqual([
        "applied",
        "applied",
      ]);
    } finally {
      await fixture.stop();
    }
  });

  // #3901: a shell command's (or a child's) writes reach no tool settlement; the runtime's snapshot of
  // the finished step names them, so they become the run's edit and a check must follow them.
  it("counts a step's unreported workspace changes as the run's edit, once per step", async () => {
    const edits: string[] = [];
    const activityLog = createBufferedServerLogSink();
    const nativeSettlement = createCodingToolNativeSettlementFacet(undefined, {
      observeEditOutcome: (outcome): void => {
        edits.push(outcome.kind);
      },
    });
    const historyCalls: Readonly<Record<string, number>>[] = [];
    const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
    let steps: readonly Record<string, unknown>[] = [];
    const step = (
      id: string,
      created: number,
      content: readonly Record<string, unknown>[],
      files: readonly string[],
    ): Record<string, unknown> => ({
      id,
      type: "assistant",
      time: { created },
      content,
      finish: "tool-calls",
      snapshot: { start: "a".repeat(40), end: "b".repeat(40), files },
    });
    const fixture = await startBridgeFixture(
      {
        execute: vi.fn(() => Promise.resolve(completed)),
        nativeEffect: { admit: () => ({ ok: true, charge: "charged" }) },
        nativeSettlement,
      },
      undefined,
      {
        mode: "autonomous-delivery",
        readToolProfile: () => "native",
        historyCalls,
        activityLog,
        onSseStart: (controller): void => {
          streams.push(controller);
        },
        historyResponseFactory: () =>
          Promise.resolve(
            v2Envelope(
              [{ id: "msg_user", type: "user", time: { created: 1 }, text: "Task" }, ...steps]
                .slice()
                .reverse(),
            ),
          ),
      },
    );
    const ask = (
      permission: string,
      messageID: string,
      callId: string,
      resource: string,
    ): Promise<Awaited<ReturnType<typeof fixture.runtime.toolBridge.handle>>> =>
      fixture.runtime.toolBridge.handle({
        method: "POST",
        headers: new Headers(authorized),
        body: JSON.stringify({
          action: "native-policy",
          runId: FIXTURE_RUN_ID,
          sessionID: "ses_tool",
          permission,
          resources: [resource],
          shellLines: [resource],
          source: { type: "tool", messageID, id: callId },
          configured: "ask",
        }),
      });
    try {
      const stream = streams[0];
      if (stream === undefined) throw new Error("expected the event stream");
      let hints = 0;
      const reread = async (): Promise<void> => {
        const reads = historyCalls.length;
        hints += 1;
        stream.enqueue(frame("session.step.ended", hints));
        await vi.waitFor(() => {
          expect(historyCalls.length).toBeGreaterThan(reads);
        });
        await new Promise<void>((resolve) => setImmediate(resolve));
      };
      expect((await ask("edit", "msg_step_edit", "call_edit", "src/a.ts")).status).toBe(200);
      expect((await ask("shell", "msg_step_test", "call_test", "npm test")).status).toBe(200);
      steps = [
        step("msg_step_shell", 2, [part("call_shell", "shell", "completed")], ["gen/new.txt"]),
        step("msg_step_edit", 3, [part("call_edit", "edit", "completed")], ["src/a.ts"]),
        step("msg_step_test", 4, [part("call_test", "shell", "completed")], ["coverage.json"]),
      ];
      await reread();
      await reread();
      // The shell step's write is the run's edit, the native edit counts once through its own
      // settlement, and the check step's own output is no edit; a second read changes nothing.
      expect(edits).toEqual(["applied", "applied"]);
      const lines = activityLog.events.filter(
        (event) => event.op === "coding-runtime.native-step.changed",
      );
      expect(lines.map((event) => event.extra)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ outcome: "counted", fileCount: 1, uncoveredCount: 1 }),
          expect.objectContaining({ outcome: "covered", fileCount: 1, uncoveredCount: 0 }),
          expect.objectContaining({ outcome: "verification-only", uncoveredCount: 0 }),
        ]),
      );
      expect(lines).toHaveLength(3);
      expect(JSON.stringify(lines)).not.toMatch(/gen\/new|src\/a\.ts|coverage/u);
      expectActivityLogProof(
        "coding-runtime.native-step.changed.emitted-line",
        formatActivityLogProofLine(lines[0] ?? {}),
      );
    } finally {
      await fixture.stop();
    }
  });

  it("counts generated direct tools only through the facade", async () => {
    const { settled } = await runHistory("direct");
    expect(settled).toEqual([]);
  });

  it.each([
    ["direct", "question", ["denied"]],
    ["native", "edit", ["denied"]],
    ["direct", "keiko_workspace_read", []],
  ] as const)(
    "handles a committed permission rejection for %s %s",
    async (profile, tool, expected) => {
      const statuses: string[] = [];
      const producer = toolHistoryProducer();
      const edit = vi.fn();
      const fixture = await startBridgeFixture(
        {
          execute: vi.fn(() => Promise.resolve(completed)),
          nativeSettlement: createCodingToolNativeSettlementFacet(
            (_action, status) => {
              statuses.push(status);
            },
            { observeEditOutcome: edit },
          ),
        },
        undefined,
        { ...producer.control, readToolProfile: () => profile },
      );
      try {
        await producer.refresh([part("call_refused", tool, "running")]);
        expect(statuses).toEqual([]);
        const denied = [part("call_refused", tool, "error", "permission.rejected")];
        await producer.refresh(denied);
        await producer.refresh(denied);
        expect(statuses).toEqual(expected);
        expect(edit).not.toHaveBeenCalled();
      } finally {
        await fixture.stop();
      }
    },
  );

  it("counts a direct original question only once when its turn settles", async () => {
    const statuses: string[] = [];
    const producer = toolHistoryProducer();
    const fixture = await startBridgeFixture(
      {
        execute: vi.fn(() => Promise.resolve(completed)),
        nativeSettlement: createCodingToolNativeSettlementFacet((_action, status) => {
          statuses.push(status);
        }),
      },
      undefined,
      { ...producer.control, readToolProfile: () => "direct" },
    );
    try {
      await producer.refresh([part("call_question", "question", "running")]);
      expect(statuses).toEqual([]);
      const answered = [part("call_question", "question", "completed")];
      await producer.refresh(answered);
      await producer.refresh(answered);
      expect(statuses).toEqual(["completed"]);
    } finally {
      await fixture.stop();
    }
  });
});

describe("private OpenCode tool bridge", () => {
  const completed = {
    status: "completed" as const,
    evidence: [],
    read: { text: "fixture", byteCount: 7, digest: "f".repeat(64) },
  };
  const authorized = { authorization: `Bearer ${TOOL_CAPABILITY}` };
  const toolBody = (callId: string): string =>
    JSON.stringify({
      action: "read",
      actionId: `tool:${callId}`,
      idempotencyKey: `idempotency-${callId}`,
      relativePath: "src/index.ts",
    });
  // Valid requests for the tools the catalog settles beyond the sandbox default, exactly as the
  // facade's own parser accepts them (a body it refuses is admitted under the default instead),
  // each with the budget the catalog declares for it.
  const longBudgetBody = (fields: Readonly<Record<string, unknown>>): string =>
    JSON.stringify({ actionId: "tool:call_long", idempotencyKey: "idempotency-long", ...fields });
  const LONG_BUDGET_REQUESTS = [
    [
      "verification",
      longBudgetBody({ action: "verification", verifierId: "test", targetPath: "" }),
      VERIFICATION_TOOL_MAX_DURATION_MS,
    ],
    [
      "git stage proposal",
      longBudgetBody({
        action: "git",
        operation: "stage",
        phase: "propose",
        paths: ["src/index.ts"],
      }),
      GOVERNED_APPROVAL_TOOL_MAX_DURATION_MS,
    ],
    [
      "commit proposal",
      longBudgetBody({
        action: "delivery",
        intent: "commit",
        phase: "propose",
        message: "Add the landing page",
      }),
      GOVERNED_APPROVAL_TOOL_MAX_DURATION_MS,
    ],
    [
      "push proposal",
      longBudgetBody({ action: "delivery", intent: "push", phase: "propose" }),
      GOVERNED_APPROVAL_TOOL_MAX_DURATION_MS,
    ],
    [
      "pull-request proposal",
      longBudgetBody({
        action: "delivery",
        intent: "pull-request",
        phase: "propose",
        title: "Add the landing page",
      }),
      GOVERNED_APPROVAL_TOOL_MAX_DURATION_MS,
    ],
    [
      "changeset edit",
      longBudgetBody({
        action: "edit",
        changeset: {
          patch: "--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n",
          files: [{ file: "a.ts", expectedContentHash: "c".repeat(64) }],
        },
      }),
      GOVERNED_APPROVAL_TOOL_MAX_DURATION_MS,
    ],
    // Owner decision 2026-11-24: a governed command runs up to 30 minutes, so the bridge must not
    // cut it off at its 120-second default.
    [
      "governed command",
      longBudgetBody({ action: "command", commandId: "npm-test" }),
      COMMAND_RUN_MAX_DURATION_MS,
    ],
  ] as const;
  const activityRecorder = (): {
    readonly safeActivity: FixtureSafeActivity;
    readonly settlements: Parameters<FixtureSafeActivity["settleTool"]>[0][];
  } => {
    const settlements: Parameters<FixtureSafeActivity["settleTool"]>[0][] = [];
    return {
      settlements,
      safeActivity: {
        arm: vi.fn(),
        clear: vi.fn(),
        ingest: () => true,
        recordDrops: vi.fn(),
        settleTool: (settlement): void => {
          settlements.push(settlement);
        },
      },
    };
  };

  it("settles governed read facts with the actual bridge service duration and no raw output", async () => {
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const facade: CodingToolFacade = {
      execute: vi.fn(() => {
        now += 125;
        return Promise.resolve({ ...completed, read: { ...completed.read, totalLines: 400 } });
      }),
    };
    const activity = activityRecorder();
    const fixture = await startBridgeFixture(facade, undefined, {
      safeActivity: activity.safeActivity,
    });
    try {
      await fixture.runtime.toolBridge.handle({
        method: "POST",
        headers: new Headers(authorized),
        body: toolBody("call_facts"),
      });
      expect(activity.settlements).toEqual([
        expect.objectContaining({
          actionId: "tool:call_facts",
          state: "succeeded",
          presentation: {
            relativePath: "src/index.ts",
            readByteCount: 7,
            totalFileLines: 400,
            bridgeDurationMs: 125,
          },
        }),
      ]);
      expect(JSON.stringify(activity.settlements)).not.toContain("fixture");
      expect(JSON.stringify(activity.settlements)).not.toContain("digest");
    } finally {
      clock.mockRestore();
      await fixture.stop();
    }
  });

  // #3390 (ADR-0043 D11-D14): a negative proof that no production path re-opens a second loopback
  // listener for this bridge. The public port's OWN shape is the guard: it exposes exactly `url`
  // (a fixed string, never a self-issued port), `requestDeadlineMs` (a plain number the route
  // reads to bound body-ingestion by the SAME deadline the admission gate uses for execution) and
  // `handle` -- no `listen`/`close`/socket accessor a caller could use to stand up an HTTP server,
  // which is exactly what made the retired listener reachable from a Seatbelt-denied second port
  // in the first place.
  it("exposes exactly {url, requestDeadlineMs, handle} on the public bridge port -- no listener surface to reopen", async () => {
    const facade: CodingToolFacade = { execute: vi.fn(() => Promise.resolve(completed)) };
    const fixture = await startBridgeFixture(facade);
    try {
      expect(Object.keys(fixture.runtime.toolBridge).sort()).toEqual([
        "handle",
        "requestDeadlineMs",
        "url",
      ]);
      // Pins to the SAME configured value `startBridgeFixture`'s default `toolBridge` input uses
      // (`requestDeadlineMs: 50`) -- not just "some positive number" -- so a future change that
      // decouples the exposed value from the admission gate's own limit is caught here.
      expect(fixture.runtime.toolBridge.requestDeadlineMs).toBe(50);
    } finally {
      await fixture.stop();
    }
  });

  it("closes an adapter whose handshake succeeds after manager timeout disposal", async () => {
    let releaseHistory: (() => void) | undefined;
    const historyResponse = new Promise<Response>((resolve) => {
      releaseHistory = (): void => {
        resolve(v2Envelope([]));
      };
    });
    let enteredHistory: (() => void) | undefined;
    const historyStarted = new Promise<void>((resolve) => {
      enteredHistory = resolve;
    });
    let sseCancellations = 0;
    const clearSafeActivity = vi.fn();
    const facade: CodingToolFacade = { execute: vi.fn(() => Promise.resolve(completed)) };
    const fixture = await withDeterministicReadinessTimers(
      () =>
        startBridgeFixture(
          facade,
          { requestDeadlineMs: 1_000, maxInFlight: 1 },
          {
            startTimeoutMs: 20,
            historyResponseFactory: () => {
              enteredHistory?.();
              return historyResponse;
            },
            expectedStart: { ok: false, failureCode: "start-timeout", retryable: true },
            safeActivity: {
              arm: vi.fn(),
              clear: clearSafeActivity,
              ingest: () => true,
              recordDrops: vi.fn(),
              settleTool: vi.fn(),
            },
            onSseCancel: (): void => {
              sseCancellations += 1;
            },
            afterStart: async (runtime, runRoot): Promise<void> => {
              expect(clearSafeActivity).toHaveBeenCalled();
              expect(runtime.manager.health()).toEqual({ status: "stopped" });
              expect(() => {
                accessSync(runRoot, constants.F_OK);
              }).toThrow();
              await expect(
                runtime.toolBridge.handle({
                  method: "POST",
                  headers: new Headers(authorized),
                  body: "{}",
                }),
              ).resolves.toMatchObject({ status: 503 });
              releaseHistory?.();
              await vi.waitFor(() => {
                expect(sseCancellations).toBe(1);
              });
              expect(runtime.manager.health()).toEqual({ status: "stopped" });
            },
          },
        ),
      historyStarted,
    );
    await fixture.stop();
  });

  it("reports a malformed history page as one bulk drop update", async () => {
    const recordDrops = vi.fn();
    const rows = Array.from({ length: 512 }, (_, sequence) => ({
      id: `msg_malformed_${String(sequence)}`,
      time: { created: sequence },
      type: "message.part.updated.1",
    }));
    const descending = rows.slice().reverse();
    let offset = 0;
    const fixture = await startBridgeFixture(
      { execute: vi.fn(() => Promise.resolve(completed)) },
      undefined,
      {
        historyResponseFactory: (): Promise<Response> => {
          const batch = descending.slice(offset, offset + 100);
          offset += batch.length;
          return Promise.resolve(
            v2Json({
              data: batch,
              ...(offset < descending.length ? { cursor: { next: String(offset) } } : {}),
            }),
          );
        },
        expectedStart: {
          ok: false,
          failureCode: "protocol-schema-mismatch",
          retryable: false,
        },
        safeActivity: {
          arm: vi.fn(),
          clear: vi.fn(),
          ingest: () => true,
          recordDrops,
          settleTool: vi.fn(),
        },
      },
    );

    expect(recordDrops).toHaveBeenCalledOnce();
    expect(recordDrops).toHaveBeenCalledWith(512);
    await fixture.stop();
  });

  it("forwards validated canonical history to durable capture even when display signals are rejected", async () => {
    const captureMessages = vi.fn().mockReturnValue(true);
    const fixture = await startBridgeFixture(
      { execute: vi.fn(() => Promise.resolve(completed)) },
      undefined,
      {
        historyResponseFactory: () =>
          Promise.resolve(
            v2Envelope([
              {
                id: "msg_durable_assistant",
                type: "assistant",
                time: { created: 2 },
                content: [{ type: "text", text: "Retained native answer" }],
              },
              {
                id: "msg_durable_user",
                type: "user",
                time: { created: 1 },
                text: "Visible intent",
              },
            ]),
          ),
        safeActivity: {
          arm: vi.fn(),
          clear: vi.fn(),
          ingest: () => false,
          recordDrops: vi.fn(),
          settleTool: vi.fn(),
          captureMessages,
        },
      },
    );
    try {
      expect(captureMessages).toHaveBeenCalledWith([
        { messageId: "msg_durable_user", role: "user", content: "Visible intent" },
        {
          messageId: "msg_durable_assistant",
          role: "assistant",
          content: "Retained native answer",
        },
      ]);
    } finally {
      await fixture.stop();
    }
  });

  it("records a correlated reconciliation failure when live text is rewritten", async () => {
    const diagnostics = persistedDiagnostics();
    let text = "PRIVATE_Hello";
    const facade = { execute: vi.fn(() => Promise.resolve(completed)) };
    const fixture = await startBridgeFixture(facade, undefined, {
      diagnostics: diagnostics.sink,
      runControl: { promptBodies: [], abortSessions: [], statusResponses: [] },
      historyResponseFactory: () =>
        Promise.resolve(v2Envelope([{ id: "msg_user", type: "user", time: { created: 1 }, text }])),
    });
    try {
      text = "PRIVATE_He";
      await expect(fixture.runtime.runPort.submitTask(FIXTURE_RUN_ID, "next")).resolves.toBe(false);
      const record = expectPersistedDiagnostic(diagnostics.read(), "opencode.history");
      expect(record).toMatchObject({
        diagnosticOperation: "coding-runtime.history",
        diagnosticSummary: "runtime-history-failed",
        code: "stage=history:reason=text-prefix-invalid",
      });
      expect(record.frames).toEqual(
        expect.arrayContaining([
          expect.stringMatching(
            /^packages\/keiko-server\/(?:src|dist)\/coding-runtime\/opencodeV2History\.(?:ts|js):[0-9]+:[0-9]+$/u,
          ),
        ]),
      );
      expect(diagnostics.read()).not.toContain("PRIVATE_");
    } finally {
      await fixture.stop();
    }
  });

  it("preserves safe frames and causes from a history transport failure", async () => {
    const diagnostics = persistedDiagnostics();
    const failure = new Error("PRIVATE_TRANSPORT", { cause: new TypeError("PRIVATE_CAUSE") });
    failure.stack =
      "Error: PRIVATE_TRANSPORT\n    at read (/private/packages/keiko-server/dist/coding-runtime/opencodeV2HttpClient.js:88:9)";
    const fixture = await startBridgeFixture(
      { execute: vi.fn(() => Promise.resolve(completed)) },
      undefined,
      {
        diagnostics: diagnostics.sink,
        historyResponseFactory: () => Promise.reject(failure),
        expectedStart: { ok: false, failureCode: "protocol-schema-mismatch", retryable: false },
      },
    );
    try {
      expect(expectPersistedDiagnostic(diagnostics.read(), "opencode.history")).toMatchObject({
        diagnosticOperation: "coding-runtime.history",
        diagnosticSummary: "runtime-history-failed",
        code: "stage=history:reason=transport-invalid",
        frames: ["packages/keiko-server/dist/coding-runtime/opencodeV2HttpClient.js:88:9"],
        causeChain: ["TypeError"],
      });
      expect(diagnostics.read()).not.toContain("PRIVATE_");
    } finally {
      await fixture.stop();
    }
  });

  // #4698 review: a relay without room for every server of the run ends the start as retryable and
  // unavailable, never as a failed materialization, and names that cause on the log.
  it("ends a start whose MCP relays found no room as retryable, with the cause on the log", async () => {
    const diagnostics = persistedDiagnostics();
    const fixture = await startBridgeFixture(
      { execute: vi.fn(() => Promise.resolve(completed)) },
      undefined,
      {
        diagnostics: diagnostics.sink,
        readToolProfile: () => "native",
        configDocuments: () =>
          Promise.reject(
            new CodingRuntimeLaunchRejectedError("host-unavailable", true, "mcp-relay-capacity"),
          ),
        expectedStart: { ok: false, failureCode: "host-unavailable", retryable: true },
      },
    );
    try {
      expect(
        expectPersistedDiagnostic(diagnostics.read(), "opencode-runtime-composition.prepare"),
      ).toMatchObject({ code: "mcp-relay-capacity" });
    } finally {
      await fixture.stop();
    }
  });

  // Audit 2026-11-06 (#4271): a failed preparation ended the start with no trace of its cause on
  // the Activity Log, so the defect behind it could not be located from the log.
  it("records why a native run's preparation failed, body-free", async () => {
    const diagnostics = persistedDiagnostics();
    const failure = new Error("PRIVATE_PREPARE", { cause: new TypeError("PRIVATE_CAUSE") });
    failure.stack =
      "Error: PRIVATE_PREPARE\n    at read (/private/packages/keiko-server/dist/coding-runtime/opencodeRuntimeComposition.js:12:3)";
    const fixture = await startBridgeFixture(
      { execute: vi.fn(() => Promise.resolve(completed)) },
      undefined,
      {
        diagnostics: diagnostics.sink,
        readToolProfile: () => "native",
        configDocuments: () => Promise.reject(failure),
        expectedStart: expect.objectContaining({ ok: false }) as Readonly<Record<string, unknown>>,
      },
    );
    try {
      expect(
        expectPersistedDiagnostic(diagnostics.read(), "opencode-runtime-composition.prepare"),
      ).toMatchObject({
        diagnosticSummary: "runtime-start-failed",
        code: "config-materialization-failed",
        frames: ["packages/keiko-server/dist/coding-runtime/opencodeRuntimeComposition.js:12:3"],
        causeChain: ["TypeError"],
      });
      expect(diagnostics.read()).not.toContain("PRIVATE_");
    } finally {
      await fixture.stop();
    }
  });

  // #4698: a preparation that failed after the relays were bound bypassed the run's disposal, so
  // repeated failed starts kept their bindings until the shared binding store was full.
  it("releases the run's relay bindings when its preparation fails", async () => {
    const relay = createMcpCredentialRelay();
    const released: string[] = [];
    const releaseRun = relay.releaseRun.bind(relay);
    relay.releaseRun = (runId: string): void => {
      released.push(runId);
      releaseRun(runId);
    };
    const fixture = await startBridgeFixture(
      { execute: vi.fn(() => Promise.resolve(completed)) },
      undefined,
      {
        readToolProfile: () => "native",
        configDocuments: () => Promise.reject(new Error("prepare-failed")),
        mcpRelay: { relay, origin: "http://127.0.0.1:1983", secrets: {} },
        expectedStart: expect.objectContaining({ ok: false }) as Readonly<Record<string, unknown>>,
      },
    );
    try {
      expect(released).toContain(FIXTURE_RUN_ID);
    } finally {
      await fixture.stop();
    }
  });

  it("records no preparation failure for a start its caller abandoned", async () => {
    const diagnostics = persistedDiagnostics();
    const controller = new AbortController();
    const configDocuments = vi.fn((): Promise<readonly Readonly<Record<string, unknown>>[]> => {
      controller.abort();
      return Promise.reject(new Error("PRIVATE_ABANDONED"));
    });
    const fixture = await startBridgeFixture(
      { execute: vi.fn(() => Promise.resolve(completed)) },
      undefined,
      {
        diagnostics: diagnostics.sink,
        readToolProfile: () => "native",
        signal: controller.signal,
        configDocuments,
        expectedStart: expect.objectContaining({ ok: false }) as Readonly<Record<string, unknown>>,
      },
    );
    try {
      expect(configDocuments).toHaveBeenCalledTimes(1);
      expect(diagnostics.read()).not.toContain("opencode-runtime-composition.prepare");
    } finally {
      await fixture.stop();
    }
  });

  it("does not diagnose a history read cancelled by normal run disposal", async () => {
    const diagnostics = persistedDiagnostics();
    const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
    let holdHistory = false;
    let markHistoryStarted: (() => void) | undefined;
    const historyStarted = new Promise<void>((resolve) => {
      markHistoryStarted = resolve;
    });
    const fixture = await startBridgeFixture(
      { execute: vi.fn(() => Promise.resolve(completed)) },
      undefined,
      {
        diagnostics: diagnostics.sink,
        onSseStart: (controller): void => {
          streams.push(controller);
        },
        historyResponseFactory: (signal): Promise<Response> => {
          if (!holdHistory) return Promise.resolve(v2Envelope([]));
          markHistoryStarted?.();
          return new Promise((_resolve, reject) => {
            signal?.addEventListener(
              "abort",
              () => {
                reject(new Error("history read aborted", { cause: signal.reason }));
              },
              { once: true },
            );
          });
        },
      },
    );
    holdHistory = true;
    streams[0]?.enqueue(
      new TextEncoder().encode(
        'data: {"id":"evt_final","type":"session.execution.succeeded","data":{"sessionID":"ses_tool"}}\n\n',
      ),
    );
    await historyStarted;
    await fixture.stop();
    expect(diagnostics.read()).not.toContain("coding-runtime.history");
    expect(fixture.runtime.manager.health()).toEqual({ status: "stopped" });
  });

  // #3603: the gateway route refused the readiness challenge's model request (a deterministic
  // 400). The handshake ends at once under its own cause instead of waiting out the start timeout
  // as a request that never arrived, and the start is no protocol schema mismatch.
  it("ends a start whose gateway challenge the route refused under gateway-refused", async () => {
    const diagnostics = persistedDiagnostics();
    const fixture = await startBridgeFixture(
      { execute: vi.fn(() => Promise.resolve(completed)) },
      undefined,
      {
        diagnostics: diagnostics.sink,
        gatewayRefused: true,
        startTimeoutMs: 60_000,
        expectedStart: { ok: false, failureCode: "gateway-challenge-failed", retryable: false },
      },
    );
    try {
      expect(
        expectPersistedDiagnostic(diagnostics.read(), "opencode.gateway-challenge"),
      ).toMatchObject({
        diagnosticOperation: "coding-runtime.handshake",
        code: "stage=gateway-challenge:reason=gateway-refused",
      });
    } finally {
      await fixture.stop();
    }
  });

  it("refuses a scratch response that returns the working session before using that session", async () => {
    const diagnostics = persistedDiagnostics();
    const requests: string[] = [];
    const fixture = await startBridgeFixture(
      { execute: vi.fn(() => Promise.resolve(completed)) },
      undefined,
      {
        diagnostics: diagnostics.sink,
        sessionLocation: { scratchReturnsWorkingId: true },
        observeRuntimeRequest: (url, init): Promise<void> => {
          requests.push(`${init?.method ?? "GET"} ${requestPath(url)}`);
          return Promise.resolve();
        },
        expectedStart: { ok: false, failureCode: "gateway-challenge-failed", retryable: false },
      },
    );
    try {
      expect(
        requests.filter(
          (entry) => !entry.startsWith("GET ") && entry.includes("/api/session/ses_tool"),
        ),
      ).toEqual([]);
      expect(
        expectPersistedDiagnostic(diagnostics.read(), "opencode.gateway-challenge"),
      ).toMatchObject({
        diagnosticOperation: "coding-runtime.handshake",
        code: "stage=gateway-challenge:reason=scratch-session-failed",
      });
    } finally {
      await fixture.stop();
    }
  });

  // #4068: on Windows a confined run's challenge prompt failed within milliseconds, and the log held
  // only the closed reason. The runtime's HTTP status and the error's frames now travel with it.
  it("records the runtime's HTTP status when its challenge prompt is refused", async () => {
    const diagnostics = persistedDiagnostics();
    const fixture = await startBridgeFixture(
      { execute: vi.fn(() => Promise.resolve(completed)) },
      undefined,
      {
        diagnostics: diagnostics.sink,
        readinessPromptStatus: 500,
        startTimeoutMs: 60_000,
        expectedStart: { ok: false, failureCode: "gateway-challenge-failed", retryable: false },
      },
    );
    try {
      expect(
        expectPersistedDiagnostic(diagnostics.read(), "opencode.gateway-challenge"),
      ).toMatchObject({
        diagnosticOperation: "coding-runtime.handshake",
        code: "stage=gateway-challenge:reason=live-verification-failed",
        httpStatus: 500,
      });
    } finally {
      await fixture.stop();
    }
  });

  // #3897 review (P1): the native profile keeps every built-in agent's own permission rules, so the
  // policy hook is what governs the run. A native run whose governing plugin the producer reports
  // failed never becomes ready, before any session or prompt; a mapped run never depends on it.
  it("refuses a native start whose governing plugin the producer reports failed", async () => {
    let pluginLists = 0;
    const sessionCreateCalls: string[] = [];
    const fixture = await startBridgeFixture(
      { execute: vi.fn(() => Promise.resolve(completed)) },
      undefined,
      {
        readToolProfile: () => "native",
        sessionCreateCalls,
        pluginEntries: (launch): unknown[] => {
          pluginLists += 1;
          return fixturePlugins(launch, "failed");
        },
        startTimeoutMs: 60_000,
        expectedStart: { ok: false, failureCode: "runtime-profile-open", retryable: false },
      },
    );
    try {
      expect(pluginLists).toBe(1);
      expect(sessionCreateCalls).toEqual([]);
    } finally {
      await fixture.stop();
    }
  });

  it("control: a native start with its governing plugins active readies; a mapped one never asks", async () => {
    for (const profile of ["native", "direct"] as const) {
      let pluginLists = 0;
      const fixture = await startBridgeFixture(
        { execute: vi.fn(() => Promise.resolve(completed)) },
        undefined,
        {
          readToolProfile: () => profile,
          pluginEntries: (launch): unknown[] => {
            pluginLists += 1;
            return fixturePlugins(launch);
          },
        },
      );
      try {
        expect(pluginLists).toBe(profile === "native" ? 1 : 0);
      } finally {
        await fixture.stop();
      }
    }
  });

  it("reports an orphan answer with its body-free cause and refuses the history", async () => {
    const diagnostics = persistedDiagnostics();
    const fixture = await startBridgeFixture(
      { execute: vi.fn(() => Promise.resolve(completed)) },
      undefined,
      {
        diagnostics: diagnostics.sink,
        historyResponse: Promise.resolve(v2Envelope(completedTurnHistory().slice(1).reverse())),
        expectedStart: { ok: false, failureCode: "protocol-schema-mismatch", retryable: false },
      },
    );
    try {
      const record = expectPersistedDiagnostic(diagnostics.read(), "opencode.history");
      expect(record).toMatchObject({
        correlationId: FIXTURE_RUN_ID,
        code: "stage=history:reason=opencode-v2-parent-message-missing",
      });
    } finally {
      await fixture.stop();
    }
  });

  it("records a body-free structural diagnostic for an unknown history message shape", async () => {
    const diagnostics = persistedDiagnostics();
    const sentinel = "SENTINEL_PRIVATE_HISTORY_BODY";
    const sentinelKey = "ÄpfelPrivateHistoryKey";
    const history = completedTurnHistory();
    const assistant = history.at(-2);
    if (assistant === undefined) throw new Error("assistant history fixture missing");
    const malformed = [
      ...history.slice(0, -2),
      { ...assistant, [sentinelKey]: sentinel, zebra: sentinel },
      history.at(-1),
    ];
    const fixture = await startBridgeFixture(
      { execute: vi.fn(() => Promise.resolve(completed)) },
      undefined,
      {
        diagnostics: diagnostics.sink,
        historyResponse: Promise.resolve(v2Envelope(malformed.slice().reverse())),
        expectedStart: {
          ok: false,
          failureCode: "protocol-schema-mismatch",
          retryable: false,
        },
      },
    );

    const persisted = diagnostics.read();
    const record = expectPersistedDiagnostic(persisted, "opencode.history");
    expect(record).toMatchObject({
      correlationId: FIXTURE_RUN_ID,
      diagnosticOperation: "coding-runtime.history",
      source: "opencode.history",
      diagnosticErrorClass: "OpenCodeHistoryFailure",
      diagnosticSummary: "runtime-history-failed",
    });
    expect(record.code).toMatch(
      /^stage=history:reason=event-unknown:eventSha256=[a-f0-9]{16}:role=assistant:extraCount=2:extraKeySha256=[a-f0-9]{16}$/u,
    );
    expect(persisted).not.toContain(sentinel);
    expect(persisted).not.toContain(sentinelKey);
    const keysDigest = createHash("sha256")
      .update(JSON.stringify(["zebra", sentinelKey]))
      .digest("hex")
      .slice(0, 16);
    expect(record.code).toContain(`extraKeySha256=${keysDigest}`);
    await fixture.stop();
  });

  // Run 2026-09-10: the model's first `keiko_changeset_edit` call (a 19 KiB unified diff, inside the
  // 64 KiB patch contract) left durable rows whose arguments exceeded the 4096-character metadata
  // bound; the pull threw and the run ended `runtime-failed` on its first edit. The rows a governed
  // edit legitimately leaves -- pending with the raw argument text, running, settled -- now
  // reconcile, and nothing of the patch reaches the diagnostics. The start phase pulls history more
  // than once, so the fixture answers every pull with a fresh response.
  it("reconciles a governed edit whose argument rows fill the patch contract", async () => {
    const records: ServerDiagnosticRecord[] = [];
    // The largest string the catalog admits as an argument (see opencodeProtocol.test.ts).
    const patch = "x".repeat(TOOL_CATALOG_LIMITS.maxStringBytes);
    const input = changesetArguments(patch);
    const fixture = await startBridgeFixture(
      { execute: vi.fn(() => Promise.resolve(completed)) },
      undefined,
      {
        diagnostics: {
          record: (record): void => {
            records.push(record);
          },
        },
        historyResponseFactory: (): Promise<Response> =>
          Promise.resolve(
            v2Envelope(
              [
                ...completedTurnHistory().slice(0, -1),
                editPartRow(3, { status: "streaming", input: JSON.stringify(input) }),
                editPartRow(4, {
                  status: "running",
                  input,
                  metadata: {},
                }),
                editPartRow(5, {
                  status: "error",
                  input,
                  error: { name: "INVALID_EDITS", data: { message: "bounded" } },
                }),
                completedTurnHistory().at(-1),
              ]
                .slice()
                .reverse(),
            ),
          ),
      },
    );

    expect(records.filter((record) => record.errorClass === "OpenCodeHistoryFailure")).toEqual([]);
    expect(JSON.stringify(records)).not.toContain("xxxxx");
    await fixture.stop();
  });

  it.each(["streaming", "SENTINEL_PRIVATE_STATUS"])(
    "records a body-free diagnostic for a refused history part with status %s",
    async (status) => {
      const diagnostics = persistedDiagnostics();
      const sentinel = "SENTINEL_PRIVATE_ARGUMENT_BODY";
      const fixture = await startBridgeFixture(
        { execute: vi.fn(() => Promise.resolve(completed)) },
        undefined,
        {
          diagnostics: diagnostics.sink,
          historyResponse: Promise.resolve(
            v2Envelope(
              [
                ...completedTurnHistory().slice(0, -1),
                {
                  ...editPartRow(3, {}),
                  content: [
                    {
                      type: "tool",
                      id: "call_private",
                      name: "keiko_PRIVATE_EMPLOYEE_A123",
                      time: { created: 3 },
                      state: {
                        status,
                        input: `${sentinel}${"x".repeat(TOOL_CATALOG_LIMITS.maxArgumentBytes)}`,
                      },
                    },
                  ],
                },
                completedTurnHistory().at(-1),
              ]
                .slice()
                .reverse(),
            ),
          ),
          expectedStart: {
            ok: false,
            failureCode: "protocol-schema-mismatch",
            retryable: false,
          },
        },
      );

      const persisted = diagnostics.read();
      const record = expectPersistedDiagnostic(persisted, "opencode.history");
      expect(record).toMatchObject({
        correlationId: FIXTURE_RUN_ID,
        diagnosticOperation: "coding-runtime.history",
        source: "opencode.history",
        diagnosticErrorClass: "OpenCodeHistoryFailure",
        diagnosticSummary: "runtime-history-failed",
      });
      expect(record.code).toMatch(
        /^stage=history:reason=argument-bound:eventSha256=[a-f0-9]{16}:toolSha256=[a-f0-9]{16}:statusSha256=[a-f0-9]{16}:partBytes=[1-9][0-9]*$/u,
      );
      expect(persisted).not.toContain(sentinel);
      expect(persisted).not.toContain("PRIVATE_EMPLOYEE_A123");
      expect(persisted).not.toContain("SENTINEL_PRIVATE_STATUS");
      await fixture.stop();
    },
  );

  // Before 2026-09-10 a pull that failed before any row was parsed -- refused, oversized, not a JSON
  // array -- reached the lifecycle failure with no line of its own. The closed reason and, for an
  // oversized pull, the budget it exceeded now travel in `code`; the response never does.
  it("records the closed transport reason when the history pull itself fails", async () => {
    const diagnostics = persistedDiagnostics();
    let cancellations = 0;
    const fixture = await startBridgeFixture(
      { execute: vi.fn(() => Promise.resolve(completed)) },
      undefined,
      {
        diagnostics: diagnostics.sink,
        historyResponse: Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>(
              {
                cancel(): void {
                  cancellations += 1;
                },
              },
              { highWaterMark: 0 },
            ),
            {
              headers: {
                "content-length": String(OPENCODE_HISTORY_RESPONSE_MAX_BYTES + 1),
                "content-type": "application/json",
              },
            },
          ),
        ),
        expectedStart: {
          ok: false,
          failureCode: "protocol-schema-mismatch",
          retryable: false,
        },
      },
    );

    expect(cancellations).toBe(1);
    const record = expectPersistedDiagnostic(diagnostics.read(), "opencode.history");
    expect(record).toMatchObject({
      correlationId: FIXTURE_RUN_ID,
      diagnosticOperation: "coding-runtime.history",
      source: "opencode.history",
      diagnosticErrorClass: "OpenCodeHistoryFailure",
      diagnosticSummary: "runtime-history-failed",
      errorKind: "internal",
      code: `stage=history:reason=transport-oversized:responseBudgetBytes=${String(OPENCODE_HISTORY_RESPONSE_MAX_BYTES)}`,
    });
    await fixture.stop();
  });

  // #3390 (ADR-0043 D11-D14): the raw-listener framing pins below (chunked-before-EOF, declared
  // Content-Length, non-POST/wrong-path routing, and the fatal UTF-8 decode) tested the RETIRED
  // `createServer` listener's own request parsing. That framing is gone -- `handle()` is now the
  // ONE dispatch surface, reached by the BFF's real route dispatcher (coding-sidecar-tool-facade.ts)
  // which reads the body itself before calling `handle()`. Each invariant that still applies to
  // `handle()` is relocated below, called directly instead of over a socket; the two that moved to
  // a different owning layer are relocated there instead (never silently dropped):
  //  - non-POST / wrong-path routing is now the router's job, not this bridge's -- covered by
  //    routes.test.ts's generic `matchRoute` method-not-allowed coverage, strengthened with an
  //    explicit pin for this route's pattern.
  //  - "reject bytes that fail to decode as UTF-8" is now the BFF body reader's job
  //    (coding-sidecar-tool-facade.ts's `readJsonObject`, over the real `IncomingMessage`) -- see
  //    coding-sidecar-tool-facade.test.ts's own malformed-encoding pin.
  it("rejects an unauthorized request before any facade call", async () => {
    const facade: CodingToolFacade = { execute: vi.fn(() => Promise.resolve(completed)) };
    const fixture = await startBridgeFixture(facade);
    try {
      await expect(
        fixture.runtime.toolBridge.handle({
          method: "POST",
          headers: new Headers(),
          body: '{"action":"read"}',
        }),
      ).resolves.toMatchObject({ status: 401 });
      expect(facade.execute).not.toHaveBeenCalled();
    } finally {
      await fixture.stop();
    }
  });

  it("rejects an Origin header before invoking the facade", async () => {
    const facade: CodingToolFacade = { execute: vi.fn(() => Promise.resolve(completed)) };
    const fixture = await startBridgeFixture(facade);
    try {
      await expect(
        fixture.runtime.toolBridge.handle({
          method: "POST",
          headers: new Headers({ ...authorized, origin: "http://untrusted.invalid" }),
          body: '{"action":"read"}',
        }),
      ).resolves.toMatchObject({ status: 403 });
      expect(facade.execute).not.toHaveBeenCalled();
    } finally {
      await fixture.stop();
    }
  });

  it("admits a body at exactly the byte budget and rejects one over it, before invoking the facade for the oversized one", async () => {
    const facade: CodingToolFacade = { execute: vi.fn(() => Promise.resolve(completed)) };
    const fixture = await startBridgeFixture(facade);
    // Padding with ASCII spaces keeps `Buffer.byteLength(body, "utf8")` equal to `body.length`,
    // so the body constructed for N bytes is EXACTLY N bytes -- the same off-by-one-sensitive
    // boundary `preflightToolRequest`'s `Buffer.byteLength(body, "utf8") > CODING_TOOL_MAX_REQUEST_BODY_BYTES`
    // check guards.
    const paddedObjectOfSize = (bytes: number): string => `{${" ".repeat(bytes - 2)}}`;
    try {
      const exact = paddedObjectOfSize(CODING_TOOL_MAX_REQUEST_BODY_BYTES);
      expect(Buffer.byteLength(exact, "utf8")).toBe(CODING_TOOL_MAX_REQUEST_BODY_BYTES);
      await expect(
        fixture.runtime.toolBridge.handle({
          method: "POST",
          headers: new Headers(authorized),
          body: exact,
        }),
      ).resolves.toMatchObject({ status: 200 });
      expect(facade.execute).toHaveBeenCalledOnce();
      const oversized = paddedObjectOfSize(CODING_TOOL_MAX_REQUEST_BODY_BYTES + 1);
      await expect(
        fixture.runtime.toolBridge.handle({
          method: "POST",
          headers: new Headers(authorized),
          body: oversized,
        }),
      ).resolves.toMatchObject({ status: 413 });
      expect(facade.execute).toHaveBeenCalledOnce();
    } finally {
      await fixture.stop();
    }
  });

  // Owner decision 2026-10-28: the request that carries a governed edit is bounded by the
  // changeset-edit argument ceiling. The deadline of such a request must be read from the edit
  // itself: a body over the old 256 KiB bound used to fall back to the 30 s default, cutting a
  // waiting approval off.
  it("reads the approval deadline of a changeset edit above the response bound", async () => {
    const { toolBridgeRequestDeadlineMs } = await compositionModule();
    const edit = (newString: string): string =>
      JSON.stringify({
        action: "edit",
        actionId: "edit-large",
        idempotencyKey: "edit-large-key",
        changeset: {
          edits: [{ file: "src/data.json", oldString: "", newString, replaceAll: false }],
          files: [{ file: "src/data.json", expectedContentHash: "a".repeat(64) }],
        },
      });
    const small = toolBridgeRequestDeadlineMs(30, edit("x"));
    expect(small).toBeGreaterThan(30);
    expect(toolBridgeRequestDeadlineMs(30, edit("x".repeat(CODING_TOOL_MAX_BODY_BYTES + 1)))).toBe(
      small,
    );
  });

  describe("a declared Content-Length", () => {
    // One request through the bridge: the status it answers and how often it ran the facade.
    const declaredLengthOutcome = async (
      declared: string,
    ): Promise<{ readonly status: number; readonly executions: number }> => {
      const facade: CodingToolFacade = { execute: vi.fn(() => Promise.resolve(completed)) };
      const fixture = await startBridgeFixture(facade);
      try {
        const response = await fixture.runtime.toolBridge.handle({
          method: "POST",
          headers: new Headers({ ...authorized, "content-length": declared }),
          body: toolBody("call_declared_length"),
        });
        return { status: response.status, executions: vi.mocked(facade.execute).mock.calls.length };
      } finally {
        await fixture.stop();
      }
    };

    it.each([
      ["a non-numeric declaration", "abc"],
      ["a negative declaration", "-1"],
      ["a leading-zero declaration", "01"],
      ["a fractional declaration", "1.5"],
      ["an unsafe-integer declaration", "9007199254740993"],
      ["a declaration over the byte budget", String(CODING_TOOL_MAX_REQUEST_BODY_BYTES + 1)],
    ])("rejects %s with 413 before invoking the facade", async (_label, declared) => {
      await expect(declaredLengthOutcome(declared)).resolves.toEqual({
        status: 413,
        executions: 0,
      });
    });

    it.each(["0", String(CODING_TOOL_MAX_REQUEST_BODY_BYTES)])(
      "admits the declaration %s within the byte budget",
      async (declared) => {
        await expect(declaredLengthOutcome(declared)).resolves.toEqual({
          status: 200,
          executions: 1,
        });
      },
    );
  });

  it("bounds admitted facade work before a second request is delegated", async () => {
    const releases: (() => void)[] = [];
    const facade: CodingToolFacade = {
      execute: vi.fn(
        () =>
          new Promise<typeof completed>((resolve) => {
            releases.push((): void => {
              resolve(completed);
            });
          }),
      ),
    };
    const fixture = await startBridgeFixture(facade, { requestDeadlineMs: 1_000, maxInFlight: 1 });
    const request = (): Promise<{ readonly status: number; readonly body: string }> =>
      fixture.runtime.toolBridge.handle({
        method: "POST",
        headers: new Headers(authorized),
        body: '{"action":"read"}',
      });
    try {
      const first = request();
      await vi.waitFor(() => {
        expect(facade.execute).toHaveBeenCalledOnce();
      });
      await expect(request()).resolves.toMatchObject({ status: 429 });
      expect(facade.execute).toHaveBeenCalledOnce();
      for (const release of releases) release();
      await expect(first).resolves.toMatchObject({ status: 200 });
    } finally {
      for (const release of releases) release();
      await fixture.stop();
    }
  });

  // Audit 2026-11-06 finding 9: a request that may park on an operator decision is admitted in a lane
  // of its own, so pending approvals never turn a read away.
  it("admits a read while the lane of operator-awaiting requests is full", async () => {
    const releases: (() => void)[] = [];
    const facade: CodingToolFacade = {
      execute: vi.fn(
        () =>
          new Promise<typeof completed>((resolve) => {
            releases.push((): void => {
              resolve(completed);
            });
          }),
      ),
    };
    const fixture = await startBridgeFixture(facade, { requestDeadlineMs: 1_000, maxInFlight: 1 });
    const handle = (body: string): Promise<{ readonly status: number }> =>
      fixture.runtime.toolBridge.handle({
        method: "POST",
        headers: new Headers(authorized),
        body,
      });
    const verification = JSON.stringify({
      action: "verification",
      verifierId: "test",
      targetPath: "",
      actionId: "tool:call_verify",
      idempotencyKey: "idempotency-verify",
    });
    try {
      const parked = handle(verification);
      await vi.waitFor(() => {
        expect(facade.execute).toHaveBeenCalledOnce();
      });
      await expect(handle(verification)).resolves.toMatchObject({ status: 429 });
      const read = handle('{"action":"read"}');
      await vi.waitFor(() => {
        expect(facade.execute).toHaveBeenCalledTimes(2);
      });
      for (const release of releases) release();
      await expect(read).resolves.toMatchObject({ status: 200 });
      await expect(parked).resolves.toMatchObject({ status: 200 });
    } finally {
      for (const release of releases) release();
      await fixture.stop();
    }
  });

  // A workspace scan has a long deadline but waits for nobody: pending approvals never turn it away.
  it("admits a repository search while the lane of operator-awaiting requests is full", async () => {
    const releases: (() => void)[] = [];
    const facade: CodingToolFacade = {
      execute: vi.fn(
        () =>
          new Promise<typeof completed>((resolve) => {
            releases.push((): void => {
              resolve(completed);
            });
          }),
      ),
    };
    const fixture = await startBridgeFixture(facade, { requestDeadlineMs: 1_000, maxInFlight: 1 });
    const handle = (body: string): Promise<{ readonly status: number }> =>
      fixture.runtime.toolBridge.handle({
        method: "POST",
        headers: new Headers(authorized),
        body,
      });
    try {
      const parked = handle(
        JSON.stringify({
          action: "verification",
          verifierId: "test",
          targetPath: "",
          actionId: "tool:call_verify",
          idempotencyKey: "idempotency-verify",
        }),
      );
      await vi.waitFor(() => {
        expect(facade.execute).toHaveBeenCalledOnce();
      });
      const search = handle(
        JSON.stringify({
          action: "search",
          repositoryRequest: {
            kind: "search",
            mode: "literal",
            query: "needle",
            caseSensitive: false,
            includeGlobs: [],
            excludeGlobs: [],
            maxResults: 20,
          },
          actionId: "tool:call_search",
          idempotencyKey: "idempotency-search",
        }),
      );
      await vi.waitFor(() => {
        expect(facade.execute).toHaveBeenCalledTimes(2);
      });
      for (const release of releases) release();
      await expect(search).resolves.toMatchObject({ status: 200 });
      await expect(parked).resolves.toMatchObject({ status: 200 });
    } finally {
      for (const release of releases) release();
      await fixture.stop();
    }
  });

  // Audit 2026-11-06 finding 12: every transport recognizer parsed the same body again (twice each).
  it("parses a governed tool request body once for all transport recognizers", async () => {
    const facade: CodingToolFacade = {
      execute: vi.fn(() => Promise.resolve(completed)),
    };
    const fixture = await startBridgeFixture(facade);
    const parse = vi.spyOn(JSON, "parse");
    try {
      const bodyText = toolBody("call_parse_once");
      await expect(
        fixture.runtime.toolBridge.handle({
          method: "POST",
          headers: new Headers(authorized),
          body: bodyText,
        }),
      ).resolves.toMatchObject({ status: 200 });
      const bodyParses = parse.mock.calls.filter(([text]) => text === bodyText).length;
      // One generic parse, the request parse of the admission deadline and of the dispatch.
      expect(bodyParses).toBeLessThanOrEqual(1 + 2);
    } finally {
      parse.mockRestore();
      await fixture.stop();
    }
  });

  it("answers a body that is not JSON with 400 and records only that it happened", async () => {
    const records: Parameters<ServerDiagnosticSink["record"]>[0][] = [];
    const facade: CodingToolFacade = { execute: vi.fn(() => Promise.resolve(completed)) };
    const fixture = await startBridgeFixture(facade, undefined, {
      diagnostics: {
        record: (record): void => {
          records.push(record);
        },
      },
    });
    try {
      await expect(
        fixture.runtime.toolBridge.handle({
          method: "POST",
          headers: new Headers(authorized),
          body: "{not json PRIVATE_BODY_CANARY",
        }),
      ).resolves.toMatchObject({ status: 400 });
      expect(facade.execute).not.toHaveBeenCalled();
      expect(records).toEqual([
        expect.objectContaining({
          correlationId: "tool-bridge-unparsed-action",
          operation: "coding-runtime.tool-bridge",
          message: "tool-bridge-request-body-invalid",
        }),
      ]);
      expect(JSON.stringify(records)).not.toContain("PRIVATE_BODY_CANARY");
    } finally {
      await fixture.stop();
    }
  });

  it("leaves a busy call open for its retry and settles a rejected call as failed", async () => {
    const activity = activityRecorder();
    const facade: CodingToolFacade = {
      execute: vi
        .fn()
        .mockResolvedValueOnce({ status: "busy", evidence: [] })
        .mockResolvedValueOnce({ status: "completed", evidence: [] })
        .mockRejectedValueOnce(new Error("facade-rejected")),
    };
    const fixture = await startBridgeFixture(facade, undefined, {
      safeActivity: activity.safeActivity,
    });
    try {
      await expect(
        fixture.runtime.toolBridge.handle({
          method: "POST",
          headers: new Headers(authorized),
          body: toolBody("call_busy"),
        }),
      ).resolves.toMatchObject({ status: 429 });
      expect(activity.settlements).toEqual([]);
      await expect(
        fixture.runtime.toolBridge.handle({
          method: "POST",
          headers: new Headers(authorized),
          body: toolBody("call_busy"),
        }),
      ).resolves.toMatchObject({ status: 200 });
      await expect(
        fixture.runtime.toolBridge.handle({
          method: "POST",
          headers: new Headers(authorized),
          body: toolBody("call_rejected"),
        }),
      ).resolves.toMatchObject({ status: 502 });
      // Every call gets exactly one terminal outcome: the busy attempt adds none of its own.
      expect(activity.settlements).toEqual([
        expect.objectContaining({ actionId: "tool:call_busy", state: "succeeded" }),
        expect.objectContaining({ actionId: "tool:call_rejected", state: "failed" }),
      ]);
    } finally {
      await fixture.stop();
    }
  });

  it("surfaces a synchronous facade throw as a redacted operator diagnostic", async () => {
    const activity = activityRecorder();
    const records: Parameters<ServerDiagnosticSink["record"]>[0][] = [];
    const facade: CodingToolFacade = {
      execute: vi.fn(() => {
        throw new Error("facade died before returning a promise");
      }),
    };
    const fixture = await startBridgeFixture(facade, undefined, {
      safeActivity: activity.safeActivity,
      diagnostics: {
        record: (record): void => {
          records.push(record);
        },
      },
    });
    try {
      await expect(
        fixture.runtime.toolBridge.handle({
          method: "POST",
          headers: new Headers(authorized),
          body: toolBody("call_sync_throw"),
        }),
      ).resolves.toMatchObject({ status: 502 });
      expect(activity.settlements).toEqual([
        expect.objectContaining({ actionId: "tool:call_sync_throw", state: "failed" }),
      ]);
      // The evidence's `tool:<callId>` action id is not a canonical correlation id (no `:`), so the
      // bridge maps it onto `tool-<callId>` — the documented prefix swap — rather than letting the
      // default sink replace it with its content-free marker and lose the correlation.
      expect(records).toEqual([
        expect.objectContaining({
          correlationId: "tool-call_sync_throw",
          operation: "coding-runtime.tool-bridge",
          source: "opencode-runtime-composition.facade-execute",
          errorClass: "Error",
          message: "tool-facade-failed",
        }),
      ]);
      const serialized = JSON.stringify(records);
      expect(serialized).not.toContain("facade died");
    } finally {
      await fixture.stop();
    }
  });

  // PR #3876 review (CodeRabbit, outside the diff): a delivered result is recorded, body-free, on the
  // activity log after the facade has answered — and the facade has by then executed the tool, an
  // applied edit among them. A sink that cannot take that line used to throw into the catch that
  // answers 502 and settles the SAME action a second time as failed, so the model read a failure for
  // a completed action and could repeat it. The record is evidence about the answer, never part of
  // it: the answer stands and the failure goes to the operator diagnostic.
  describe("a delivered result whose rendering record cannot be written", () => {
    const RENDER_OP = "coding-runtime.tool-result-rendered";
    // A sink that takes every line but the rendering record of the results it is told to refuse. The
    // readiness challenge's own `observed` result is recorded too, so a test that wants the run to
    // start refuses `completed` results only.
    const failingRenderSink = (
      refuses: "completed" | "every",
    ): { readonly sink: ServerLogSink; readonly other: string[] } => {
      const other: string[] = [];
      return {
        other,
        sink: {
          write: (event): void => {
            const refused =
              event.op === RENDER_OP &&
              (refuses === "every" || event.extra?.resultStatus === "completed");
            if (refused) throw new Error("PRIVATE_SINK_FAULT");
            other.push(event.op);
          },
        },
      };
    };
    const diagnosticsInto = (
      records: Parameters<ServerDiagnosticSink["record"]>[0][],
    ): ServerDiagnosticSink => ({
      record: (record): void => {
        records.push(record);
      },
    });

    it("still answers 200 with the result, settles the call once as succeeded, and diagnoses the record", async () => {
      const activity = activityRecorder();
      const records: Parameters<ServerDiagnosticSink["record"]>[0][] = [];
      const log = failingRenderSink("completed");
      const facade: CodingToolFacade = { execute: vi.fn(() => Promise.resolve(completed)) };
      const fixture = await startBridgeFixture(facade, undefined, {
        safeActivity: activity.safeActivity,
        activityLog: log.sink,
        toolResultCorrelationId: FIXTURE_RUN_ID,
        diagnostics: diagnosticsInto(records),
      });
      try {
        await expect(
          fixture.runtime.toolBridge.handle({
            method: "POST",
            headers: new Headers(authorized),
            body: toolBody("call_render_log_throws"),
          }),
        ).resolves.toEqual({ status: 200, body: JSON.stringify(completed) });

        // Exactly one settlement, the call's own: never a second one as failed.
        expect(activity.settlements).toEqual([
          expect.objectContaining({ actionId: "tool:call_render_log_throws", state: "succeeded" }),
        ]);
        // One operator diagnostic names the record that was lost, content-free and correlated to the
        // call (the `tool:<callId>` evidence id maps onto `tool-<callId>`, as the facade-failure
        // diagnostic does).
        expect(records).toEqual([
          expect.objectContaining({
            correlationId: "tool-call_render_log_throws",
            operation: "coding-runtime.tool-bridge",
            source: "opencode-runtime-composition.tool-result-render-log",
            errorClass: "Error",
            message: "tool-result-render-log-failed",
          }),
        ]);
        expect(JSON.stringify(records)).not.toContain("PRIVATE_SINK_FAULT");
        // The sink took every other line: only the rendering record was lost.
        expect(log.other.length).toBeGreaterThan(0);
      } finally {
        await fixture.stop();
      }
    });

    it("does not answer an applied edit as a failure the model could repeat", async () => {
      const activity = activityRecorder();
      const records: Parameters<ServerDiagnosticSink["record"]>[0][] = [];
      const applied = { status: "completed" as const, evidence: [] };
      const facade: CodingToolFacade = { execute: vi.fn(() => Promise.resolve(applied)) };
      const fixture = await startBridgeFixture(facade, undefined, {
        safeActivity: activity.safeActivity,
        activityLog: failingRenderSink("completed").sink,
        toolResultCorrelationId: FIXTURE_RUN_ID,
        diagnostics: diagnosticsInto(records),
      });
      try {
        const answer = await fixture.runtime.toolBridge.handle({
          method: "POST",
          headers: new Headers(authorized),
          body: JSON.stringify({
            action: "edit",
            actionId: "tool:call_applied_edit",
            idempotencyKey: "idempotency-call_applied_edit",
            changeset: {
              patch: "--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n",
              files: [{ file: "a.ts", expectedContentHash: "c".repeat(64) }],
            },
          }),
        });

        expect(answer).toEqual({ status: 200, body: JSON.stringify(applied) });
        expect(activity.settlements.map((settlement) => settlement.state)).toEqual(["succeeded"]);
        expect(records.map((record) => record.message)).toEqual(["tool-result-render-log-failed"]);
      } finally {
        await fixture.stop();
      }
    });

    // The readiness challenge is itself a tool call, answered `observed` and recorded like any other
    // result: a sink that refuses every rendering record used to fail the run's startup.
    it("does not fail the run's startup when the sink refuses the readiness challenge's record", async () => {
      const records: Parameters<ServerDiagnosticSink["record"]>[0][] = [];
      const facade: CodingToolFacade = { execute: vi.fn(() => Promise.resolve(completed)) };
      const fixture = await startBridgeFixture(facade, undefined, {
        activityLog: failingRenderSink("every").sink,
        toolResultCorrelationId: FIXTURE_RUN_ID,
        diagnostics: diagnosticsInto(records),
      });
      try {
        expect(records.map((record) => record.message)).toContain("tool-result-render-log-failed");
        expect(records.map((record) => record.message)).not.toContain("runtime-handshake-failed");
      } finally {
        await fixture.stop();
      }
    });

    it("records the rendering under the run's correlation when the sink takes it", async () => {
      const log = createBufferedServerLogSink();
      const facade: CodingToolFacade = { execute: vi.fn(() => Promise.resolve(completed)) };
      const fixture = await startBridgeFixture(facade, undefined, {
        activityLog: log,
        toolResultCorrelationId: FIXTURE_RUN_ID,
      });
      try {
        await expect(
          fixture.runtime.toolBridge.handle({
            method: "POST",
            headers: new Headers(authorized),
            body: toolBody("call_render_log_ok"),
          }),
        ).resolves.toMatchObject({ status: 200 });

        const rendered = log.events.filter(
          (event) => event.op === RENDER_OP && event.extra?.resultStatus === "completed",
        );
        expect(rendered).toHaveLength(1);
        expect(
          expectActivityLogProof(
            "coding-runtime.tool-result-rendered.emitted-line",
            formatActivityLogProofLine(rendered[0] ?? {}),
          ),
        ).toMatchObject({
          correlationId: FIXTURE_RUN_ID,
          framing: "json",
          textBlockCount: 0,
          resultStatus: "completed",
        });
      } finally {
        await fixture.stop();
      }
    });
  });

  // #3579: the Workbench card showed a verification the operator had not yet allowed to run, and a
  // repository with nothing for the verifier to run, as a red "Failed". The bridge settles the call
  // with the closed outcome the server derived from the result the model received, and the same word
  // reaches the activity log on the existing rendering record, so the log reads back as the card did.
  describe("a verification call's closed outcome", () => {
    const RENDER_OP = "coding-runtime.tool-result-rendered";
    const verificationBody = (callId: string): string =>
      JSON.stringify({
        action: "verification",
        actionId: `tool:${callId}`,
        idempotencyKey: `idempotency-${callId}`,
        verifierId: "test",
        targetPath: "",
      });
    const refused = (reasonCode: string): CodingToolResult => ({
      status: "failed",
      reasonCode,
      evidence: [{ kind: "governed-delegate", code: reasonCode }],
    });

    it.each([
      ["WORKSPACE_TRUST_REQUIRED", "waiting-for-trust"],
      ["NO_RUNNABLE_STEPS", "no-runnable-steps"],
      ["VERIFICATION_NOT_RUN", "not-run"],
    ] as const)(
      "settles the refusal %s as %s and records the word body-free",
      async (reasonCode, verificationOutcome) => {
        const activity = activityRecorder();
        const log = createBufferedServerLogSink();
        const facade: CodingToolFacade = {
          execute: vi.fn(() => Promise.resolve(refused(reasonCode))),
        };
        const fixture = await startBridgeFixture(facade, undefined, {
          safeActivity: activity.safeActivity,
          activityLog: log,
          toolResultCorrelationId: FIXTURE_RUN_ID,
        });
        try {
          await expect(
            fixture.runtime.toolBridge.handle({
              method: "POST",
              headers: new Headers(authorized),
              body: verificationBody("call_verification_refused"),
            }),
          ).resolves.toMatchObject({ status: 200 });

          expect(activity.settlements).toEqual([
            expect.objectContaining({
              actionId: "tool:call_verification_refused",
              state: "failed",
              presentation: { verificationOutcome, bridgeDurationMs: expect.any(Number) as number },
            }),
          ]);
          const rendered = log.events.filter(
            (event) => event.op === RENDER_OP && event.extra?.resultStatus === "failed",
          );
          expect(rendered).toHaveLength(1);
          const line = formatActivityLogProofLine(rendered[0] ?? {});
          expect(
            expectActivityLogProof("coding-runtime.tool-result-rendered.emitted-line", line),
          ).toMatchObject({
            correlationId: FIXTURE_RUN_ID,
            resultStatus: "failed",
            verificationOutcome,
          });
          expect(line).not.toContain(reasonCode);
        } finally {
          await fixture.stop();
        }
      },
    );

    it("settles a passed verification as succeeded with the passed outcome", async () => {
      const activity = activityRecorder();
      const log = createBufferedServerLogSink();
      const passed: CodingToolResult = {
        status: "completed",
        evidence: [{ kind: "governed-delegate", code: "completed" }],
        verification: { status: "passed", completed: ["test"] },
      };
      const facade: CodingToolFacade = { execute: vi.fn(() => Promise.resolve(passed)) };
      const fixture = await startBridgeFixture(facade, undefined, {
        safeActivity: activity.safeActivity,
        activityLog: log,
        toolResultCorrelationId: FIXTURE_RUN_ID,
      });
      try {
        await fixture.runtime.toolBridge.handle({
          method: "POST",
          headers: new Headers(authorized),
          body: verificationBody("call_verification_passed"),
        });
        expect(activity.settlements).toEqual([
          expect.objectContaining({
            state: "succeeded",
            presentation: expect.objectContaining({ verificationOutcome: "passed" }) as unknown,
          }),
        ]);
        expect(
          log.events.filter(
            (event) => event.op === RENDER_OP && event.extra?.verificationOutcome === "passed",
          ),
        ).toHaveLength(1);
      } finally {
        await fixture.stop();
      }
    });

    it("adds no outcome to a tool that is not a verification", async () => {
      const activity = activityRecorder();
      const log = createBufferedServerLogSink();
      const facade: CodingToolFacade = { execute: vi.fn(() => Promise.resolve(completed)) };
      const fixture = await startBridgeFixture(facade, undefined, {
        safeActivity: activity.safeActivity,
        activityLog: log,
        toolResultCorrelationId: FIXTURE_RUN_ID,
      });
      try {
        await fixture.runtime.toolBridge.handle({
          method: "POST",
          headers: new Headers(authorized),
          body: toolBody("call_read_no_outcome"),
        });
        expect(JSON.stringify(activity.settlements)).not.toContain("verificationOutcome");
        expect(
          log.events.filter(
            (event) => event.op === RENDER_OP && event.extra?.verificationOutcome !== undefined,
          ),
        ).toHaveLength(0);
      } finally {
        await fixture.stop();
      }
    });
  });

  // Lab T37 (2026-11-07, #4271): the facade answers a refused commit as a completed call that carries
  // the refusal, so the card read "Succeeded" although nothing was committed. The bridge settles the
  // call with the closed Git outcome, and the same word reaches the activity log, body-free.
  describe("a Git step's closed outcome", () => {
    const RENDER_OP = "coding-runtime.tool-result-rendered";
    const commitBody = (callId: string): string =>
      JSON.stringify({
        action: "delivery",
        actionId: `tool:${callId}`,
        idempotencyKey: `idempotency-${callId}`,
        intent: "commit",
        phase: "propose",
        message: "m",
      });
    const commitResult = (status: string, reason: string): CodingToolResult =>
      ({
        status: "completed",
        evidence: [{ kind: "governed-delegate", code: status }],
        verifiedCommit: { status, reason },
      }) as unknown as CodingToolResult;

    it.each([
      ["verification-failed", "verification-failed", "verification-failed"],
      ["verification-failed", "verification-missing", "verification-missing"],
      ["succeeded", "completed", "completed"],
    ] as const)(
      "settles a commit answered %s/%s with the outcome %s and records it body-free",
      async (status, reason, gitOutcome) => {
        const activity = activityRecorder();
        const log = createBufferedServerLogSink();
        const facade: CodingToolFacade = {
          execute: vi.fn(() => Promise.resolve(commitResult(status, reason))),
        };
        const fixture = await startBridgeFixture(facade, undefined, {
          safeActivity: activity.safeActivity,
          activityLog: log,
          toolResultCorrelationId: FIXTURE_RUN_ID,
        });
        try {
          await expect(
            fixture.runtime.toolBridge.handle({
              method: "POST",
              headers: new Headers(authorized),
              body: commitBody("call_commit"),
            }),
          ).resolves.toMatchObject({ status: 200 });

          expect(activity.settlements).toEqual([
            expect.objectContaining({
              state: "succeeded",
              presentation: { gitOutcome, bridgeDurationMs: expect.any(Number) as number },
            }),
          ]);
          const rendered = log.events.filter(
            (event) => event.op === RENDER_OP && event.extra?.gitOutcome !== undefined,
          );
          expect(rendered).toHaveLength(1);
          expect(
            expectActivityLogProof(
              "coding-runtime.tool-result-rendered.emitted-line",
              formatActivityLogProofLine(rendered[0] ?? {}),
            ),
          ).toMatchObject({ correlationId: FIXTURE_RUN_ID, resultStatus: "completed", gitOutcome });
        } finally {
          await fixture.stop();
        }
      },
    );
  });

  it("degrades an overridden Error.name to a content-free class in the diagnostic", async () => {
    const records: Parameters<ServerDiagnosticSink["record"]>[0][] = [];
    const facade: CodingToolFacade = {
      execute: vi.fn(() => {
        const hostile = new Error("boom");
        hostile.name = "secret-token-abc123";
        throw hostile;
      }),
    };
    const fixture = await startBridgeFixture(facade, undefined, {
      diagnostics: {
        record: (record): void => {
          records.push(record);
        },
      },
    });
    try {
      await expect(
        fixture.runtime.toolBridge.handle({
          method: "POST",
          headers: new Headers(authorized),
          body: toolBody("call_hostile_name"),
        }),
      ).resolves.toMatchObject({ status: 502 });
      expect(records).toEqual([expect.objectContaining({ errorClass: "Error" })]);
      expect(JSON.stringify(records)).not.toContain("secret-token-abc123");
    } finally {
      await fixture.stop();
    }
  });

  it("degrades a prose-shaped actionId to the unparsed marker in the diagnostic", async () => {
    const records: Parameters<ServerDiagnosticSink["record"]>[0][] = [];
    const facade: CodingToolFacade = {
      execute: vi.fn(() => {
        throw new Error("facade sync death");
      }),
    };
    const fixture = await startBridgeFixture(facade, undefined, {
      diagnostics: {
        record: (record): void => {
          records.push(record);
        },
      },
    });
    try {
      await expect(
        fixture.runtime.toolBridge.handle({
          method: "POST",
          headers: new Headers(authorized),
          body: JSON.stringify({
            action: "read",
            actionId: "please leak this user text",
            idempotencyKey: "idempotency-hostile-action",
            relativePath: "src/index.ts",
          }),
        }),
      ).resolves.toMatchObject({ status: 502 });
      expect(records).toEqual([
        expect.objectContaining({ correlationId: "tool-bridge-unparsed-action" }),
      ]);
      expect(JSON.stringify(records)).not.toContain("please leak this user text");
    } finally {
      await fixture.stop();
    }
  });

  it.each(["disconnect", "cancelled"] as const)(
    "amends the admitted edit once when %s wins before the restoration report",
    async (first) => {
      const admitted = deferred<CodingToolFacadeInput>();
      const delegate = deferred<CodingToolResult>();
      const facade: CodingToolFacade = {
        execute: (input) => {
          input.onDelegateStarted?.();
          admitted.resolve(input);
          return delegate.promise;
        },
      };
      const activity = activityRecorder();
      const amendInterruptedEdit =
        vi.fn<NonNullable<FixtureSafeActivity["amendInterruptedEdit"]>>();
      const fixture = await startBridgeFixture(facade, undefined, {
        safeActivity: { ...activity.safeActivity, amendInterruptedEdit },
      });
      const actionId = "ses_tool:call_interrupted_edit";
      const caller = new AbortController();
      const cancelled = { status: "cancelled", evidence: [] } as const;
      try {
        const response = fixture.runtime.toolBridge.handle({
          method: "POST",
          headers: new Headers(authorized),
          signal: caller.signal,
          body: JSON.stringify({
            action: "edit",
            actionId,
            idempotencyKey: "interrupted-edit",
            changeset: {
              patch: "--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n",
              files: [{ file: "a.ts", expectedContentHash: "a".repeat(64) }],
            },
          }),
        });
        const input = await admitted.promise;
        if (first === "disconnect") caller.abort();
        else delegate.resolve(cancelled);
        const answer = await response;
        expect(answer.status).toBe(first === "disconnect" ? 502 : 200);
        if (first === "cancelled") expect(JSON.parse(answer.body)).toEqual(cancelled);
        expect(activity.settlements).toEqual([
          expect.objectContaining({ actionId, delegateStarted: true, state: "cancelled" }),
        ]);
        expect(amendInterruptedEdit).not.toHaveBeenCalled();

        caller.abort();
        delegate.resolve(cancelled);
        await delegate.promise;
        expect(input.onInterruptedEdit).toBeTypeOf("function");
        input.onInterruptedEdit?.({
          refusalReason: "EDIT_ROLLBACK_INCOMPLETE",
          failureOrigin: "tool-error",
        });
        expect(amendInterruptedEdit.mock.calls).toStrictEqual([
          [
            {
              actionId,
              presentation: {
                refusalReason: "EDIT_ROLLBACK_INCOMPLETE",
                failureOrigin: "tool-error",
              },
            },
          ],
        ]);
        expect(activity.settlements).toHaveLength(1);
      } finally {
        caller.abort();
        delegate.resolve(cancelled);
        await fixture.stop();
      }
    },
  );

  it("aborts delayed governed work when the client disconnects", async () => {
    let observedSignal: AbortSignal | undefined;
    let release: (() => void) | undefined;
    const invoked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const facade: CodingToolFacade = {
      execute: vi.fn((input: Parameters<CodingToolFacade["execute"]>[0]) => {
        const { signal } = input;
        observedSignal = signal;
        release?.();
        return new Promise((resolve) => {
          signal?.addEventListener(
            "abort",
            () => {
              resolve(completed);
            },
            { once: true },
          );
        });
      }) as CodingToolFacade["execute"],
    };
    const activity = activityRecorder();
    const fixture = await startBridgeFixture(
      facade,
      { requestDeadlineMs: 1_000, maxInFlight: 1 },
      { safeActivity: activity.safeActivity },
    );
    // #3390 (ADR-0043 D11-D14): a raw TCP disconnect no longer reaches this bridge directly --
    // the ROUTE (coding-sidecar-tool-facade.ts's `bindRouteDisconnect`) observes its own
    // request/response and turns that into exactly this `signal`, merged with the admission
    // gate's own deadline abort by `bindExternalAbort`. Driving that same `signal` here proves
    // the merge point directly instead of simulating a socket close this bridge never sees again.
    const disconnect = new AbortController();
    const handled = fixture.runtime.toolBridge.handle({
      method: "POST",
      headers: new Headers(authorized),
      body: toolBody("call_disconnect"),
      signal: disconnect.signal,
    });
    try {
      await invoked;
      expect(observedSignal).toBeInstanceOf(AbortSignal);
      disconnect.abort();
      await vi.waitFor(() => {
        expect(observedSignal?.aborted).toBe(true);
      });
      await vi.waitFor(() => {
        expect(activity.settlements).toEqual([
          expect.objectContaining({ actionId: "tool:call_disconnect", state: "cancelled" }),
        ]);
      });
      await expect(handled).resolves.toMatchObject({ status: 502 });
    } finally {
      disconnect.abort();
      await fixture.stop();
    }
  });

  it("passes a deadline signal to a delayed facade request", async () => {
    let observedSignal: AbortSignal | undefined;
    let release: (() => void) | undefined;
    const invoked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const facade: CodingToolFacade = {
      execute: vi.fn((input: Parameters<CodingToolFacade["execute"]>[0]) => {
        const { signal } = input;
        observedSignal = signal;
        release?.();
        return new Promise((resolve) => {
          signal?.addEventListener(
            "abort",
            () => {
              resolve(completed);
            },
            { once: true },
          );
        });
      }) as CodingToolFacade["execute"],
    };
    const activity = activityRecorder();
    const records: ServerDiagnosticRecord[] = [];
    const fixture = await startBridgeFixture(
      facade,
      { requestDeadlineMs: 30, maxInFlight: 1 },
      {
        safeActivity: activity.safeActivity,
        diagnostics: {
          record: (record): void => {
            records.push(record);
          },
        },
      },
    );
    const handled = fixture.runtime.toolBridge.handle({
      method: "POST",
      headers: new Headers(authorized),
      body: toolBody("call_timeout"),
    });
    try {
      await invoked;
      expect(observedSignal).toBeInstanceOf(AbortSignal);
      await vi.waitFor(() => {
        expect(observedSignal?.aborted).toBe(true);
      });
      await expect(handled).resolves.toMatchObject({ status: 408 });
      expect(activity.settlements).toEqual([
        expect.objectContaining({ actionId: "tool:call_timeout", state: "cancelled" }),
      ]);
      // The bridge's own deadline names itself, the configured default for an ordinary tool.
      expect(records).toEqual([
        expect.objectContaining({ message: "tool-bridge-deadline", deadlineMs: 30 }),
      ]);
    } finally {
      await fixture.stop();
    }
  });

  // #3452 (F44): the deadline a request is admitted under is read from the catalog budget of the
  // tool it dispatches to (toolBridgeRequestDeadlineMs), pinned here through the public handle()
  // surface for every tool the catalog settles beyond the sandbox default. The verification budget
  // is on the order of eleven minutes and an approval's near six, so fake timers step through them
  // without ever really waiting; the deadline's expiry leaves a diagnostic that names it.
  it.each(LONG_BUDGET_REQUESTS)(
    "keeps a %s admitted past the configured default deadline and stops it at its own",
    async (_label, body, budgetMs) => {
      const facade: CodingToolFacade = {
        execute: vi.fn((input: Parameters<CodingToolFacade["execute"]>[0]) => {
          const { signal } = input;
          return new Promise((resolve) => {
            signal?.addEventListener(
              "abort",
              () => {
                resolve(completed);
              },
              { once: true },
            );
          });
        }) as CodingToolFacade["execute"],
      };
      const records: ServerDiagnosticRecord[] = [];
      // A small configured default: were the request bound to it (a regression), it would already
      // be settled long before the first `advanceTimersByTimeAsync` ends.
      const fixture = await startBridgeFixture(
        facade,
        { requestDeadlineMs: 30, maxInFlight: 1 },
        {
          diagnostics: {
            record: (record): void => {
              records.push(record);
            },
          },
        },
      );
      try {
        vi.useFakeTimers();
        const { toolBridgeRequestDeadlineMs } = await compositionModule();
        const deadlineMs = toolBridgeRequestDeadlineMs(30, body);
        // The bridge outlives the catalog's own settlement of the tool, so the facade answers first.
        expect(deadlineMs).toBeGreaterThan(budgetMs);
        let settled = false;
        const handled = fixture.runtime.toolBridge
          .handle({ method: "POST", headers: new Headers(authorized), body })
          .then((response) => {
            settled = true;
            return response;
          });

        await vi.advanceTimersByTimeAsync(deadlineMs - 1);
        expect(settled).toBe(false);

        await vi.advanceTimersByTimeAsync(1);
        await expect(handled).resolves.toMatchObject({ status: 408 });
        expect(records).toEqual([
          expect.objectContaining({
            operation: "coding-runtime.tool-bridge",
            source: "opencode-runtime-composition.request-deadline",
            message: "tool-bridge-deadline",
            httpStatus: 408,
            deadlineMs,
          }),
        ]);
      } finally {
        vi.useRealTimers();
        await fixture.stop();
      }
    },
  );

  it("aborts a body without a recognized verification action at the configured default deadline", async () => {
    const facade: CodingToolFacade = {
      execute: vi.fn((input: Parameters<CodingToolFacade["execute"]>[0]) => {
        const { signal } = input;
        return new Promise((resolve) => {
          signal?.addEventListener(
            "abort",
            () => {
              resolve(completed);
            },
            { once: true },
          );
        });
      }) as CodingToolFacade["execute"],
    };
    const fixture = await startBridgeFixture(facade, { requestDeadlineMs: 30, maxInFlight: 1 });
    try {
      vi.useFakeTimers();
      // Valid JSON so it is admitted past preflight and reaches the facade, but declaredAction()
      // finds no "action" key at all -- requestDeadlineFor() must fall through to the configured
      // default rather than the verification budget.
      const handled = fixture.runtime.toolBridge.handle({
        method: "POST",
        headers: new Headers(authorized),
        body: '{"unrelated":true}',
      });
      await vi.advanceTimersByTimeAsync(30);
      await expect(handled).resolves.toMatchObject({ status: 408 });
    } finally {
      vi.useRealTimers();
      await fixture.stop();
    }
  });

  // The budgets the tool bridge chain relies on staying strictly ordered for every tool the catalog
  // settles beyond the sandbox default, so the sidecar always receives the server's own answer (the
  // result or the catalog's timeout) instead of racing a client- or bridge-side abort of its own.
  // Each bound is read from the layer that owns it: the catalog budget from the contract, the
  // bridge deadline from the bridge, the client timeout from the plugin generator.
  it.each(LONG_BUDGET_REQUESTS)(
    "orders the plugin client timeout above the bridge deadline above the catalog budget for a %s",
    async (_label, body, budgetMs) => {
      const { toolBridgeRequestDeadlineMs } = await compositionModule();
      const bridgeDeadlineMs = toolBridgeRequestDeadlineMs(
        DEFAULT_SANDBOX_POLICY.defaultTimeoutMs,
        body,
      );
      expect(openCodeToolClientTimeoutMs(budgetMs)).toBeGreaterThan(bridgeDeadlineMs);
      expect(bridgeDeadlineMs).toBeGreaterThan(budgetMs);
      expect(budgetMs).toBeGreaterThan(DEFAULT_SANDBOX_POLICY.defaultTimeoutMs);
    },
  );

  it("orders the verification budget above the default wall time", () => {
    expect(VERIFICATION_TOOL_MAX_DURATION_MS).toBeGreaterThan(
      DEFAULT_VERIFICATION_LIMITS.wallTimeMs,
    );
  });
});

describe("production OpenCode pending-spawn guard wiring", () => {
  it("allows ordinary fixture startup across a short scheduling delay", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const fixture = await startBridgeFixture(
      { execute: () => Promise.resolve({ status: "observed", evidence: [] }) },
      undefined,
      {
        canSpawnRuntime: (): boolean => {
          vi.setSystemTime(Date.now() + 150);
          return true;
        },
      },
    );
    try {
      expect(fixture.runtime.manager.health()).toMatchObject({
        status: "ready",
        activeRunId: FIXTURE_RUN_ID,
      });
    } finally {
      await fixture.stop();
    }
  });

  it("clears prepared state when the deadline expires before native spawn", async () => {
    vi.useFakeTimers();
    try {
      const spawned = vi.fn();
      const clear = vi.fn();
      const released = vi.fn();
      const guard = vi.fn<NonNullable<StartBridgeControl["canSpawnRuntime"]>>(() => {
        vi.setSystemTime(Date.now() + 20);
        return true;
      });
      const fixture = await startBridgeFixture(
        { execute: () => Promise.resolve({ status: "observed", evidence: [] }) },
        undefined,
        {
          startTimeoutMs: 20,
          canSpawnRuntime: guard,
          onSpawn: spawned,
          onRelease: released,
          expectedStart: { ok: false, failureCode: "start-timeout", retryable: true },
          safeActivity: {
            arm: vi.fn(),
            clear,
            ingest: () => true,
            recordDrops: vi.fn(),
            settleTool: vi.fn(),
          },
          afterStart: async (runtime, runRoot) => {
            expect(guard).toHaveBeenCalledOnce();
            expect(spawned).not.toHaveBeenCalled();
            expect(released).not.toHaveBeenCalled();
            expect(runtime.manager.health()).toEqual({ status: "stopped" });
            expect(existsSync(runRoot)).toBe(false);
            expect(clear).toHaveBeenCalledOnce();
            await expect(
              runtime.toolBridge.handle({
                method: "POST",
                headers: new Headers({ authorization: `Bearer ${TOOL_CAPABILITY}` }),
                body: "{}",
              }),
            ).resolves.toMatchObject({ status: 503 });
          },
        },
      );
      await fixture.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("forwards the server-owned live guard and refuses spawn before native readiness", async () => {
    const spawned = vi.fn();
    const guard = vi.fn<NonNullable<StartBridgeControl["canSpawnRuntime"]>>(() => false);
    const bridge = await startBridgeFixture(
      { execute: () => Promise.resolve({ status: "observed", evidence: [] }) },
      undefined,
      {
        canSpawnRuntime: guard,
        onSpawn: spawned,
        expectedStart: { ok: false, failureCode: "authority-resolution-failed", retryable: false },
      },
    );
    expect(guard).toHaveBeenCalledOnce();
    expect(guard.mock.calls[0]?.[0]).toMatchObject({
      runId: FIXTURE_RUN_ID,
      treeBindingId: "b".repeat(64),
      authorityEnvelopeDigest: "c".repeat(64),
    });
    expect(spawned).not.toHaveBeenCalled();
    await bridge.stop();
  });
});

it("settles an unreadable call the bridge gave up on under the id it named", async () => {
  const settleTool = vi.fn();
  const execute: CodingToolFacade["execute"] = () => new Promise(() => undefined);
  const fixture = await startBridgeFixture(
    { execute },
    { requestDeadlineMs: 20, maxInFlight: 2 },
    {
      safeActivity: {
        arm: vi.fn(),
        clear: vi.fn(),
        ingest: () => true,
        recordDrops: vi.fn(),
        beginTool: vi.fn(),
        settleTool,
      },
    },
  );
  try {
    await fixture.runtime.toolBridge.handle({
      method: "POST",
      headers: new Headers({ authorization: `Bearer ${TOOL_CAPABILITY}` }),
      body: JSON.stringify({ action: "edit", actionId: "ses_tool:call_slow" }),
    });

    expect(settleTool.mock.calls.map((call: readonly unknown[]) => call[0])).toMatchObject([
      { actionId: "ses_tool:call_slow", state: "cancelled" },
    ]);
  } finally {
    await fixture.stop();
  }
});

it("settles an unreadable call whose facade failed under the id it named", async () => {
  const settleTool = vi.fn();
  const execute: CodingToolFacade["execute"] = () => Promise.reject(new Error("facade-down"));
  const fixture = await startBridgeFixture(
    { execute },
    { requestDeadlineMs: 1_000, maxInFlight: 2 },
    {
      safeActivity: {
        arm: vi.fn(),
        clear: vi.fn(),
        ingest: () => true,
        recordDrops: vi.fn(),
        beginTool: vi.fn(),
        settleTool,
      },
    },
  );
  try {
    await fixture.runtime.toolBridge.handle({
      method: "POST",
      headers: new Headers({ authorization: `Bearer ${TOOL_CAPABILITY}` }),
      body: JSON.stringify({ action: "edit", actionId: "ses_tool:call_thrown" }),
    });

    expect(settleTool.mock.calls.map((call: readonly unknown[]) => call[0])).toMatchObject([
      { actionId: "ses_tool:call_thrown", state: "failed" },
    ]);
  } finally {
    await fixture.stop();
  }
});

it("settles a call whose arguments Keiko cannot take as failed, never as done", async () => {
  const settleTool = vi.fn();
  const execute: CodingToolFacade["execute"] = () =>
    Promise.resolve({ status: "invalid", evidence: [] });
  const fixture = await startBridgeFixture(
    { execute },
    { requestDeadlineMs: 1_000, maxInFlight: 2 },
    {
      safeActivity: {
        arm: vi.fn(),
        clear: vi.fn(),
        ingest: () => true,
        recordDrops: vi.fn(),
        beginTool: vi.fn(),
        settleTool,
      },
    },
  );
  try {
    // The file is named without the digest the edit tool requires: nothing may be written.
    await fixture.runtime.toolBridge.handle({
      method: "POST",
      headers: new Headers({ authorization: `Bearer ${TOOL_CAPABILITY}` }),
      body: JSON.stringify({
        action: "edit",
        actionId: "ses_tool:call_unparsed",
        idempotencyKey: "unparsed-edit",
        changeset: { patch: "", files: [{ file: "a.ts" }] },
      }),
    });

    expect(settleTool.mock.calls.map((call: readonly unknown[]) => call[0])).toEqual([
      expect.objectContaining({
        actionId: "ses_tool:call_unparsed",
        state: "failed",
        presentation: expect.objectContaining({ failureOrigin: "invalid-arguments" }) as unknown,
      }),
    ]);
  } finally {
    await fixture.stop();
  }
});

it("keeps real delegate admission private for duplicate and replay bridge responses", async () => {
  const registry = createCodingToolInvocationRegistry({ now: () => 0 });
  let resolve!: (value: unknown) => void;
  const delegate = vi.fn(
    () =>
      new Promise((accept) => {
        resolve = accept;
      }),
  );
  const facade = createCodingToolFacade(
    {
      authority: {
        admit: (): ReturnType<
          import("./codingToolFacadePorts.js").CodingToolAuthorityPort["admit"]
        > => ({
          ok: true,
          binding: {
            runId: "run-1",
            ...projectRuntimeWorkspace({
              workspaceId: privateWorkspaceId("workspace"),
              workspaceRoot: process.cwd(),
            }),
            envelopeDigest: "a".repeat(64),
            expiresAt: "2030-01-01T00:00:00.000Z",
          },
          mutationGuard: { check: () => true },
        }),
      },
      delegate: { execute: delegate },
    },
    { invocationRegistry: registry, requireInvocationRegistryForEdits: true },
  );
  const beginTool = vi.fn();
  const settleTool = vi.fn();
  const fixture = await startBridgeFixture(
    facade,
    { requestDeadlineMs: 1_000, maxInFlight: 2 },
    {
      safeActivity: {
        arm: vi.fn(),
        clear: vi.fn(),
        ingest: () => true,
        recordDrops: vi.fn(),
        beginTool,
        settleTool,
      },
    },
  );
  const request = {
    method: "POST" as const,
    headers: new Headers({ authorization: `Bearer ${TOOL_CAPABILITY}` }),
    body: JSON.stringify({
      action: "edit",
      actionId: "ses_tool:call_edit",
      idempotencyKey: "same-edit",
      changeset: {
        patch: "--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n",
        files: [{ file: "a.ts", expectedContentHash: "a".repeat(64) }],
      },
    }),
  };
  try {
    const running = fixture.runtime.toolBridge.handle(request);
    await vi.waitFor(() => {
      expect(beginTool).toHaveBeenCalledTimes(1);
    });
    const duplicate = await fixture.runtime.toolBridge.handle(request);
    expect(settleTool.mock.calls[0]?.[0]).not.toHaveProperty("delegateStarted");
    resolve({ outcome: "completed" });
    const completed = await running;
    expect(settleTool.mock.calls[1]?.[0]).toMatchObject({
      delegateStarted: true,
      state: "succeeded",
    });
    const replay = await fixture.runtime.toolBridge.handle(request);
    expect(settleTool.mock.calls[2]?.[0]).not.toHaveProperty("delegateStarted");
    expect(beginTool).toHaveBeenCalledTimes(1);
    expect(delegate).toHaveBeenCalledTimes(1);
    for (const response of [duplicate, completed, replay]) {
      expect(response.body).not.toContain("delegateStarted");
      expect(response.body).not.toContain("onDelegateStarted");
    }
  } finally {
    resolve({ outcome: "completed" });
    await fixture.stop();
    registry.dispose();
  }
});

/** More than the two idle reads a stop waits for between revocation and reap (10 ms apart). */
const STOP_QUIESCE_POLLS_MS = 40;

it("retains private state and authority release until the real admitted facade effect settles", async () => {
  let release!: (value: unknown) => void;
  let effectSettled = false;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  const delegate = vi.fn(async (): Promise<unknown> => {
    const result = await pending;
    effectSettled = true;
    return result;
  });
  const facade = createCodingToolFacade({
    authority: { admit: () => ({ ok: true, mutationGuard: { check: (): true => true } }) },
    delegate: { execute: delegate },
  });
  const onRelease = vi.fn();
  let runRoot = "";
  const fixture = await startBridgeFixture(
    facade,
    { requestDeadlineMs: 1_000, maxInFlight: 1 },
    {
      onRelease,
      afterStart: (_runtime, path): void => {
        runRoot = path;
      },
    },
  );
  try {
    const handled = fixture.runtime.toolBridge.handle({
      method: "POST",
      headers: new Headers({ authorization: `Bearer ${TOOL_CAPABILITY}` }),
      body: JSON.stringify({
        action: "command",
        commandId: "test",
        actionId: "tool:call_drain",
        idempotencyKey: "drain",
      }),
    });
    await vi.waitFor(() => {
      expect(delegate).toHaveBeenCalledOnce();
    });
    vi.useFakeTimers();
    const stopping = fixture.runtime.manager.stop(FIXTURE_RUN_ID);
    // The stop's idle reads of the native turn, then the bounded disposal.
    await vi.advanceTimersByTimeAsync(STOP_QUIESCE_POLLS_MS + 21);
    expect(await stopping).toEqual({ ok: true, status: "stopped" });
    expect(fixture.runtime.manager.health()).toMatchObject({ cleanupPending: true });
    expect(effectSettled).toBe(false);
    expect((): void => {
      accessSync(runRoot);
    }).not.toThrow();
    expect(onRelease).not.toHaveBeenCalled();
    expect(await handled).toMatchObject({ status: 502 });
    expect(
      await fixture.runtime.toolBridge.handle({
        method: "POST",
        headers: new Headers({ authorization: `Bearer ${TOOL_CAPABILITY}` }),
        body: JSON.stringify({
          action: "command",
          commandId: "test",
          actionId: "tool:call_after_close",
          idempotencyKey: "after-close",
        }),
      }),
    ).toMatchObject({ status: 503 });
    expect(delegate).toHaveBeenCalledOnce();
    const reconciling = fixture.runtime.manager.reconcile(FIXTURE_RUN_ID);
    await vi.advanceTimersByTimeAsync(21);
    expect(await reconciling).toMatchObject({ ok: false, failureCode: "runtime-reap-unproven" });
    expect(onRelease).not.toHaveBeenCalled();
    release({ outcome: "completed" });
    await vi.advanceTimersByTimeAsync(0);
    expect(effectSettled).toBe(true);
    expect((): void => {
      accessSync(runRoot);
    }).not.toThrow();
    expect(onRelease).not.toHaveBeenCalled();
    expect(await fixture.runtime.manager.reconcile(FIXTURE_RUN_ID)).toEqual({
      ok: true,
      status: "stopped",
    });
    expect((): void => {
      accessSync(runRoot);
    }).toThrow();
    expect(onRelease).toHaveBeenCalledOnce();
  } finally {
    release({ outcome: "completed" });
    vi.useRealTimers();
    await fixture.stop();
  }
});

it.each(["cooperative", "rejecting"] as const)(
  "joins a real %s delegate after close aborts it",
  async (kind) => {
    let settled = false;
    const delegate = vi.fn(
      (
        _request: Parameters<
          Parameters<typeof createCodingToolFacade>[0]["delegate"]["execute"]
        >[0],
        signal: AbortSignal | undefined,
      ): Promise<unknown> =>
        new Promise((resolve, reject) => {
          signal?.addEventListener(
            "abort",
            (): void => {
              settled = true;
              if (kind === "rejecting") reject(new Error("private-delegate-body"));
              else resolve({ outcome: "completed" });
            },
            { once: true },
          );
        }),
    );
    const facade = createCodingToolFacade({
      authority: { admit: () => ({ ok: true, mutationGuard: { check: (): true => true } }) },
      delegate: { execute: delegate },
    });
    const onRelease = vi.fn();
    let runRoot = "";
    const fixture = await startBridgeFixture(
      facade,
      { requestDeadlineMs: 1_000, maxInFlight: 1 },
      {
        onRelease,
        afterStart: (_runtime, path): void => {
          runRoot = path;
        },
      },
    );
    try {
      const handled = fixture.runtime.toolBridge.handle({
        method: "POST",
        headers: new Headers({ authorization: `Bearer ${TOOL_CAPABILITY}` }),
        body: JSON.stringify({
          action: "command",
          commandId: "test",
          actionId: "tool:call_cooperative",
          idempotencyKey: "cooperative",
        }),
      });
      await vi.waitFor(() => {
        expect(delegate).toHaveBeenCalledOnce();
      });
      expect(await fixture.runtime.manager.stop(FIXTURE_RUN_ID)).toEqual({
        ok: true,
        status: "stopped",
      });
      expect(settled).toBe(true);
      expect(await handled).toMatchObject({ status: 502 });
      expect((): void => {
        accessSync(runRoot);
      }).toThrow();
      expect(onRelease).toHaveBeenCalledOnce();
    } finally {
      await fixture.stop();
    }
  },
);

it("never removes private state after a timed-out adapter close eventually completes", async () => {
  const module = await import("./opencodeRuntimeAdapter.js");
  const createAdapter = module.createOpenCodeRuntimeAdapter;
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const closing = vi.fn();
  const spy = vi.spyOn(module, "createOpenCodeRuntimeAdapter").mockImplementation((input) => {
    const adapter = createAdapter(input);
    return {
      ...adapter,
      close: async (): Promise<void> => {
        closing();
        await pending;
        await adapter.close();
      },
    };
  });
  const onRelease = vi.fn();
  let runRoot = "";
  const fixture = await startBridgeFixture(
    createCodingToolFacade({
      authority: { admit: () => ({ ok: true, mutationGuard: { check: (): true => true } }) },
      delegate: { execute: (): Promise<unknown> => Promise.resolve({ outcome: "completed" }) },
    }),
    undefined,
    {
      onRelease,
      afterStart: (_runtime, path): void => {
        runRoot = path;
      },
    },
  );
  vi.useFakeTimers();
  try {
    const stopping = fixture.runtime.manager.stop(FIXTURE_RUN_ID);
    // The stop's idle reads of the native turn, then the bounded disposal.
    await vi.advanceTimersByTimeAsync(STOP_QUIESCE_POLLS_MS + 21);
    expect(await stopping).toEqual({ ok: true, status: "stopped" });
    expect(fixture.runtime.manager.health()).toMatchObject({ cleanupPending: true });
    expect(closing).toHaveBeenCalledOnce();
    expect(onRelease).not.toHaveBeenCalled();
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect((): void => {
      accessSync(runRoot);
    }).not.toThrow();
    expect(onRelease).not.toHaveBeenCalled();
    expect(await fixture.runtime.manager.reconcile(FIXTURE_RUN_ID)).toEqual({
      ok: true,
      status: "stopped",
    });
    expect((): void => {
      accessSync(runRoot);
    }).toThrow();
    expect(onRelease).toHaveBeenCalledOnce();
  } finally {
    finish();
    vi.useRealTimers();
    spy.mockRestore();
    await fixture.stop();
  }
});

it("captures the configured tool profile getter once before asynchronous readiness", async () => {
  const readToolProfile = vi.fn((): "direct" => {
    if (readToolProfile.mock.calls.length > 1) throw new Error("profile-second-read");
    return "direct";
  });
  const arm = vi.fn();
  const fixture = await startBridgeFixture(
    createCodingToolFacade({
      authority: { admit: () => ({ ok: true, mutationGuard: { check: (): true => true } }) },
      delegate: { execute: (): Promise<unknown> => Promise.resolve({ outcome: "completed" }) },
    }),
    undefined,
    {
      readToolProfile,
      safeActivity: {
        arm,
        clear: vi.fn(),
        ingest: (): true => true,
        recordDrops: vi.fn(),
        settleTool: vi.fn(),
      },
    },
  );
  try {
    expect(readToolProfile).toHaveBeenCalledOnce();
    expect(arm).toHaveBeenCalledWith("ses_tool", "direct");
    expect(await fixture.runtime.runPort.submitTask(FIXTURE_RUN_ID, "Read-only fixture task")).toBe(
      true,
    );
    expect(readToolProfile).toHaveBeenCalledOnce();
  } finally {
    await fixture.stop();
  }
});

interface NativeBridgeFixture {
  readonly facade: ReturnType<typeof createProductionManagedWorktreeToolFacade>;
  readonly authority: ReturnType<typeof catalogRuntimeFixture>;
  readonly process: ReturnType<typeof vi.fn<SecureWorkspaceTextReadProcess["run"]>>;
  readonly activity: ReturnType<typeof createBufferedServerLogSink>;
  readonly registry: ReturnType<typeof createCodingToolInvocationRegistry>;
  readonly readHead: ReturnType<typeof vi.fn<() => string>>;
  readonly workspace: ProductionWorkspaceAuthorityInput;
  readonly control: Pick<StartBridgeControl, "workspaceRoot" | "toolFacadeCapability">;
}

function nativeBridgeWorkspace(
  authority: ReturnType<typeof catalogRuntimeFixture>,
): ProductionWorkspaceAuthorityInput {
  const c = authority.trusted;
  const instance = {
    workspaceId: c.workspaceId,
    repositoryId: c.projectId,
    repositoryRoot: authority.root,
    managedWorktreePath: authority.root,
    taskId: c.taskId,
    taskBranch: c.branchRef,
    baseBranch: c.branch.baseRef,
    lastVerifiedHead: "1".repeat(40),
    lifecycleState: "active" as const,
    health: "healthy" as const,
    driftMarkers: [],
  };
  return {
    workspaceLifecycle: {
      getBoundWorkspace: () => ({ instance, binding: { activeRoot: authority.root } }),
    } as unknown as ProductionWorkspaceAuthorityInput["workspaceLifecycle"],
    managedTaskWorkspaceRoot: dirname(dirname(authority.root)),
    deploymentCeiling: "autonomous-delivery",
    readWorkspaceHead: () => "1".repeat(40),
    now: () => new Date(RUNTIME_NOW),
  };
}

function nativeBridgeSnapshot(path: string, rich = true): Buffer {
  const fd = openSync(path, "r");
  try {
    const info = fstatSync(fd);
    const bytes = readFileSync(fd);
    if (!rich) return encodeSecureWorkspaceReadResponse({ status: "ok", bytes });
    return encodeSecureWorkspaceSnapshotResponse({
      status: "ok",
      bytes,
      info: { type: "file", size: info.size, mtimeMs: info.mtimeMs },
    });
  } finally {
    closeSync(fd);
  }
}

function nativeBridgeSecureRead(
  authority: ReturnType<typeof catalogRuntimeFixture>,
  process: SecureWorkspaceTextReadProcess["run"],
  native = false,
): ReturnType<typeof createSecureWorkspaceTextReadPort> {
  return createSecureWorkspaceTextReadPort({
    resolveWorkspaceRoot: () => authority.root,
    artifact: nativeBridgeArtifact(native),
    artifactVerifier: { verify: () => true },
    platform: { os: "darwin", arch: "arm64" },
    processFactory: { create: () => ({ run: process }) },
  });
}

function nativeBridgeArtifact(native: boolean): SecureWorkspaceTextReadArtifact {
  return {
    target: "darwin-arm64",
    installRelativePath: "runtime/native/keiko-secure-workspace-read",
    sha256: "a".repeat(64),
    protocol: "KSR1/KSS1",
    snapshotProtocol: "KSR2/KSS2",
    sourceCommit: "b".repeat(40),
    sourceTreeSha256: "a".repeat(64),
    signed: true,
    ...(native ? { nativeProtocol: "KSR3/KSS3" as const } : {}),
  };
}

function nativeReadAuthority(
  maxToolCalls?: number,
  runId = "run-1",
): ReturnType<typeof catalogRuntimeFixture> {
  const base = catalogRuntimeFixture("autonomous-delivery");
  if (maxToolCalls === undefined) return base;
  const trusted = { ...base.trusted, budget: { ...base.trusted.budget, maxToolCalls } };
  const registry = new EditorAgentAuthorityRegistry();
  const authority = new CodingRuntimeAuthorityService(
    registry,
    () => runId,
    () => "nonce-1",
    undefined,
    createInMemoryRuntimeCapabilityStore({ nowMs: () => Date.parse(RUNTIME_NOW) }),
  );
  const intent = {
    schemaVersion: "1" as const,
    requestId: "request-1",
    command: "start" as const,
    taskIntent: "Read the accepted workspace",
    requestedMode: "autonomous-delivery" as const,
    modelSource: "keiko-model-gateway" as const,
  };
  const confirmation = authority.confirmStart(
    intent,
    trusted.taskId,
    trusted.operatorId,
    RUNTIME_NOW,
  );
  const minted = authority.mintStart(intent, trusted, confirmation, RUNTIME_NOW);
  if (!minted.ok) throw new TypeError("Expected one-tool authority mint");
  authority.transition(runId, "ready", RUNTIME_NOW);
  authority.transition(runId, "running", RUNTIME_NOW);
  return { ...base, trusted, registry, authority, minted };
}

function nativeBridgeFixture(
  text: string,
  effect?: SecureWorkspaceTextReadProcess["run"],
  maxToolCalls?: number,
  native = false,
  runId = "run-1",
  effort?: Pick<
    Parameters<typeof createProductionManagedWorktreeToolFacade>[0],
    "onToolSettled" | "toolProfile"
  >,
): NativeBridgeFixture {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(RUNTIME_NOW));
  const authority = nativeReadAuthority(maxToolCalls, runId);
  dirs.push(dirname(dirname(authority.root)));
  writeFileSync(join(authority.root, "fixture.ts"), text);
  const process = vi.fn<SecureWorkspaceTextReadProcess["run"]>(
    effect ??
      ((request): Promise<Buffer> =>
        Promise.resolve(
          nativeBridgeSnapshot(
            join(authority.root, "fixture.ts"),
            Buffer.from(request.stdin.subarray(0, 4)).toString("ascii") === "KSR2",
          ),
        )),
  );
  const activity = createBufferedServerLogSink();
  const registry = createCodingToolInvocationRegistry({ now: () => Date.parse(RUNTIME_NOW) });
  const readHead = vi.fn<() => string>(() => "1".repeat(40));
  const workspace = { ...nativeBridgeWorkspace(authority), readWorkspaceHead: readHead };
  const facade = createProductionManagedWorktreeToolFacade({
    ...effort,
    authority: authority.authority,
    authorityRef: authority.minted.authorityRef,
    workspaceRoot: authority.root,
    authorityExpiresAt: authority.trusted.expiresAt,
    deploymentCeiling: "autonomous-delivery",
    effectiveMode: "autonomous-delivery",
    liveFacts: () => productionRuntimeAuthorityFacts(workspace, authority.trusted),
    resolveWorkspaceRootAccess: () => ({
      kind: "managed-task",
      canonicalRoot: authority.root,
      repositoryRoot: authority.root,
      fs: nodeWorkspaceFs,
    }),
    secureWorkspaceTextRead: nativeBridgeSecureRead(authority, process, native),
    editorAgentClient: { action: vi.fn() },
    onRuntimeEvent: vi.fn(),
    verificationRunner: { runToReport: vi.fn() },
    invocationRegistry: registry,
    activityLog: activity,
  });
  return {
    facade,
    authority,
    process,
    activity,
    registry,
    readHead,
    workspace,
    control: {
      workspaceRoot: authority.root,
      toolFacadeCapability: authority.minted.toolFacadeCapability,
    },
  };
}

function nativeBridgeInput(id = "private-native-read"): CodingToolFacadeInput {
  return {
    body: JSON.stringify({
      action: "read",
      relativePath: "fixture.ts",
      actionId: id,
      idempotencyKey: id,
    }),
  };
}

function nativeInvocationInput(
  id = "native-original-read",
  signal?: AbortSignal,
): CodingToolNativeReadBeginInput {
  return {
    ...nativeBridgeInput(id),
    signal,
    context: {
      sessionID: "native-session",
      messageID: "native-message",
      id: "native-call",
      agent: "build",
    },
  };
}

it("charges one original read invocation rather than each target and instruction IO", async () => {
  const f = nativeBridgeFixture("PRIVATE_PARENT_READ_BYTES", undefined, 1);
  const admission = vi.spyOn(f.authority.authority, "resolveCapabilityForDelegation");
  const fixture = await startBridgeFixture(
    f.facade,
    { maxInFlight: 1, requestDeadlineMs: 1000 },
    f.control,
  );
  const invocations = fixture.runtime.toolBridge.nativeTextRead?.invocations;
  expect(invocations).toBeDefined();
  try {
    const begun = await invocations?.begin(nativeInvocationInput());
    expect(begun?.ok).toBe(true);
    if (begun?.ok !== true || invocations === undefined)
      throw new Error("native read did not begin");
    for (const ordinal of [1, 2]) {
      const result = await invocations.readTextSnapshot(begun.identity, {
        ordinal,
        relativePath: "fixture.ts",
      });
      expect(result.ok).toBe(true);
    }
    expect(f.process).toHaveBeenCalledTimes(2);
    expect(admission.mock.calls.reduce((count, [input]) => count + input.usage.toolCalls, 0)).toBe(
      1,
    );
    expect(await invocations.close(begun.identity, "completed")).toBe(true);
    await begun.settled;
    expect(invocations.signalFor(begun.identity)).toBeUndefined();
    expect(
      f.registry.inspect({ runId: f.authority.minted.authorityRef.runId, ...begun.identity }).kind,
    ).toBe("terminal");
    expect(await invocations.begin(nativeInvocationInput("budget-exhausted-next-read"))).toEqual({
      ok: false,
      reason: "dispatch-refused",
    });
    expect(f.process).toHaveBeenCalledTimes(2);
  } finally {
    f.registry.dispose();
    await fixture.stop();
  }
});

it("offers an inactive original read invocation owner on the existing private bridge", async () => {
  const f = nativeBridgeFixture("PRIVATE_PARENT_READ_BYTES");
  const fixture = await startBridgeFixture(
    f.facade,
    { maxInFlight: 1, requestDeadlineMs: 1000 },
    f.control,
  );
  try {
    expect(fixture.runtime.toolBridge.nativeTextRead?.invocations?.begin).toBeTypeOf("function");
    expect(f.process).not.toHaveBeenCalled();
  } finally {
    await fixture.stop();
    f.registry.dispose();
  }
});

it("retains private state while the actual canonical native snapshot producer remains held", async () => {
  let release!: (value: Buffer) => void;
  let physicalSettled = false;
  const held = new Promise<Buffer>((resolve) => {
    release = resolve;
  }).then((packet) => {
    physicalSettled = true;
    return packet;
  });
  const f = nativeBridgeFixture("PRIVATE_SNAPSHOT_SENTINEL", () => held);
  const onRelease = vi.fn();
  let runRoot = "";
  const fixture = await startBridgeFixture(
    f.facade,
    { requestDeadlineMs: 1_000, maxInFlight: 1 },
    {
      ...f.control,
      onRelease,
      afterStart: (_runtime, root): void => {
        runRoot = root;
      },
    },
  );
  const result = fixture.runtime.toolBridge.nativeTextRead?.readTextSnapshot(nativeBridgeInput());
  try {
    await vi.waitFor(() => {
      expect(f.process).toHaveBeenCalledOnce();
    });
    const stopped = await fixture.runtime.manager.stop(FIXTURE_RUN_ID);
    expect(stopped).toEqual({ ok: true, status: "stopped" });
    expect(fixture.runtime.manager.health()).toMatchObject({ cleanupPending: true });
    expect((): void => {
      accessSync(runRoot);
    }).not.toThrow();
    expect(onRelease).not.toHaveBeenCalled();
    expect(physicalSettled).toBe(false);
    expect(await result).toEqual({ ok: false, reason: "cancelled" });
    expect(await fixture.runtime.manager.reconcile(FIXTURE_RUN_ID)).toMatchObject({
      ok: false,
      failureCode: "runtime-reap-unproven",
    });
    release(nativeBridgeSnapshot(join(f.authority.root, "fixture.ts")));
    await vi.waitFor(() => {
      expect(physicalSettled).toBe(true);
    });
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect((): void => {
      accessSync(runRoot);
    }).not.toThrow();
    expect(onRelease).not.toHaveBeenCalled();
    expect(await fixture.runtime.manager.reconcile(FIXTURE_RUN_ID)).toEqual({
      ok: true,
      status: "stopped",
    });
    expect((): void => {
      accessSync(runRoot);
    }).toThrow();
    expect(onRelease).toHaveBeenCalledOnce();
  } finally {
    release(nativeBridgeSnapshot(join(f.authority.root, "fixture.ts")));
    await result;
    await fixture.stop();
    f.registry.dispose();
  }
});

it("offers the inactive native bridge facet only when the actual canonical producer exists", async () => {
  const f = nativeBridgeFixture("");
  const fixture = await startBridgeFixture(f.facade, undefined, f.control);
  try {
    expect(fixture.runtime.toolBridge.nativeTextRead?.readTextSnapshot).toBeTypeOf("function");
  } finally {
    await fixture.stop();
    f.registry.dispose();
  }
});

function readNativeBridge(
  runtime: OpenCodeRuntimeComposition,
  input: CodingToolFacadeInput = nativeBridgeInput(),
): Promise<CodingToolNativeTextSnapshotResult> {
  const facet = runtime.toolBridge.nativeTextRead;
  if (facet === undefined) throw new TypeError("Native bridge fixture is unavailable");
  return facet.readTextSnapshot(input);
}

async function stopNativeBridge(
  f: NativeBridgeFixture,
  fixture: Awaited<ReturnType<typeof startBridgeFixture>>,
): Promise<void> {
  await fixture.stop();
  f.registry.dispose();
}

it.each(["", "PRIVATE_NATIVE_SNAPSHOT_SENTINEL\n".repeat(3_000)])(
  "delivers the real native snapshot and metadata outside the model renderer (%#)",
  async (text) => {
    const f = nativeBridgeFixture(text);
    const rendered = createBufferedServerLogSink();
    const safe = {
      arm: vi.fn(),
      clear: vi.fn(),
      ingest: (): true => true,
      recordDrops: vi.fn(),
      settleTool: vi.fn(),
      beginTool: vi.fn(),
    };
    const fixture = await startBridgeFixture(
      f.facade,
      { requestDeadlineMs: 1_000, maxInFlight: 2 },
      {
        ...f.control,
        activityLog: rendered,
        toolResultCorrelationId: FIXTURE_RUN_ID,
        safeActivity: safe,
      },
    );
    const renderedBefore = rendered.events.filter(
      (event) => event.op === "coding-runtime.tool-result-rendered",
    ).length;
    try {
      const result = await readNativeBridge(fixture.runtime);
      expect(result.ok).toBe(true);
      if (!result.ok) throw new TypeError("Expected real native snapshot");
      expect(secureWorkspaceTextDigest(result.text)).toBe(secureWorkspaceTextDigest(text));
      const stat = statSync(join(f.authority.root, "fixture.ts"));
      expect(result.info).toEqual({ type: "file", size: stat.size, mtimeMs: stat.mtimeMs });
      expect(f.process).toHaveBeenCalledOnce();
      expect(safe.beginTool).not.toHaveBeenCalled();
      expect(safe.settleTool).not.toHaveBeenCalled();
      expect(
        rendered.events.filter((event) => event.op === "coding-runtime.tool-result-rendered"),
      ).toHaveLength(renderedBefore);
      expect(
        JSON.stringify({ events: f.activity.events, rendered: rendered.events }),
      ).not.toContain("PRIVATE_NATIVE_SNAPSHOT_SENTINEL");
      expect(
        f.activity.events.some(
          (event) =>
            event.op === "tool-catalog.invocation-settled" && event.extra?.status === "completed",
        ),
      ).toBe(true);
    } finally {
      await stopNativeBridge(f, fixture);
    }
  },
);

it.each(["native-first", "model-first"] as const)(
  "shares one actual admission capacity across %s requests",
  async (order) => {
    let release!: (value: Buffer) => void;
    const held = new Promise<Buffer>((resolve) => {
      release = resolve;
    });
    let fixturePath = "";
    const f = nativeBridgeFixture("safe source", ({ stdin }) =>
      held.then(() =>
        nativeBridgeSnapshot(
          fixturePath,
          Buffer.from(stdin.subarray(0, 4)).toString("ascii") === "KSR2",
        ),
      ),
    );
    fixturePath = join(f.authority.root, "fixture.ts");
    const fixture = await startBridgeFixture(
      f.facade,
      { requestDeadlineMs: 1_000, maxInFlight: 1 },
      f.control,
    );
    const normal = (): Promise<{ readonly status: number; readonly body: string }> =>
      fixture.runtime.toolBridge.handle({
        method: "POST",
        headers: new Headers({
          authorization: `Bearer ${f.authority.minted.toolFacadeCapability}`,
        }),
        body: String(nativeBridgeInput("normal-read").body),
      });
    const first = order === "native-first" ? readNativeBridge(fixture.runtime) : normal();
    try {
      await vi.waitFor(() => {
        expect(f.process).toHaveBeenCalledOnce();
      });
      if (order === "native-first") expect(await normal()).toMatchObject({ status: 429 });
      else expect(await readNativeBridge(fixture.runtime)).toEqual({ ok: false, reason: "busy" });
      expect(f.process).toHaveBeenCalledOnce();
      release(nativeBridgeSnapshot(join(f.authority.root, "fixture.ts"), order === "native-first"));
      const firstResult = await first;
      if ("body" in firstResult) {
        expect(firstResult.status).toBe(200);
        expect(JSON.parse(firstResult.body)).toMatchObject({ status: "completed" });
      } else expect(firstResult).toMatchObject({ ok: true });
      // Each hermetic process owns its response frame, just as the real helper does.
      expect(
        await readNativeBridge(fixture.runtime, nativeBridgeInput("capacity-recovered")),
      ).toMatchObject({ ok: true });
    } finally {
      release(nativeBridgeSnapshot(join(f.authority.root, "fixture.ts"), order === "native-first"));
      await first;
      await stopNativeBridge(f, fixture);
    }
  },
);

it.each([
  ["malformed", { body: "{" }],
  [
    "wrong action",
    { body: '{"action":"command","commandId":"test","actionId":"wrong","idempotencyKey":"wrong"}' },
  ],
  [
    "window start",
    {
      body: '{"action":"read","relativePath":"fixture.ts","startLine":1,"actionId":"window","idempotencyKey":"window"}',
    },
  ],
  [
    "window size",
    {
      body: '{"action":"read","relativePath":"fixture.ts","maxLines":1,"actionId":"window","idempotencyKey":"window"}',
    },
  ],
  ["headers", { headers: new Headers() }],
  ["foreign capability", { capability: "foreign-server-capability" }],
  ["oversize", { body: "x".repeat(CODING_TOOL_MAX_BODY_BYTES + 1) }],
] as const)(
  "refuses a private %s request before canonical admission or IO",
  async (_label, override) => {
    const f = nativeBridgeFixture("safe source");
    const fixture = await startBridgeFixture(f.facade, undefined, f.control);
    try {
      expect(
        await readNativeBridge(fixture.runtime, { ...nativeBridgeInput(), ...override }),
      ).toEqual({ ok: false, reason: "invalid-request" });
      expect(f.process).not.toHaveBeenCalled();
      expect(
        f.registry.inspect({
          runId: "run-1",
          actionId: "private-native-read",
          idempotencyKey: "private-native-read",
        }),
      ).toEqual({ kind: "missing" });
    } finally {
      await stopNativeBridge(f, fixture);
    }
  },
);

it("refuses a pre-aborted private caller before the real read and refuses post-close calls", async () => {
  const f = nativeBridgeFixture("safe source");
  const fixture = await startBridgeFixture(f.facade, undefined, f.control);
  try {
    expect(
      await readNativeBridge(fixture.runtime, {
        ...nativeBridgeInput(),
        signal: AbortSignal.abort(),
      }),
    ).toEqual({ ok: false, reason: "cancelled" });
    expect(f.process).not.toHaveBeenCalled();
    await fixture.stop();
    expect(await readNativeBridge(fixture.runtime)).toEqual({
      ok: false,
      reason: "dispatch-refused",
    });
    expect(f.process).not.toHaveBeenCalled();
  } finally {
    await stopNativeBridge(f, fixture);
  }
});

it("owns mutable private request bytes before the canonical producer can observe them", async () => {
  const f = nativeBridgeFixture("safe source");
  const fixture = await startBridgeFixture(f.facade, undefined, f.control);
  try {
    const body = Buffer.from(nativeBridgeInput().body);
    const result = readNativeBridge(fixture.runtime, { body });
    body.fill(0);
    expect(await result).toMatchObject({ ok: true });
    expect(f.process).toHaveBeenCalledOnce();
  } finally {
    await stopNativeBridge(f, fixture);
  }
});

it.each(["authority-revoked", "authority-expired", "workspace-drift"] as const)(
  "withholds real native bytes when canonical postflight sees %s",
  async (change) => {
    let release!: (value: Buffer) => void;
    const held = new Promise<Buffer>((resolve) => {
      release = resolve;
    });
    const f = nativeBridgeFixture("PRIVATE_POSTFLIGHT_SENTINEL", () => held);
    const fixture = await startBridgeFixture(
      f.facade,
      { requestDeadlineMs: 1_000, maxInFlight: 1 },
      f.control,
    );
    const result = readNativeBridge(fixture.runtime);
    try {
      await vi.waitFor(() => {
        expect(f.process).toHaveBeenCalledOnce();
      });
      if (change === "authority-revoked")
        expect(f.authority.authority.revokeBeforeTerminate("run-1")).toBe(true);
      else if (change === "authority-expired")
        vi.setSystemTime(new Date(f.authority.trusted.expiresAt));
      else f.readHead.mockReturnValue("2".repeat(40));
      release(nativeBridgeSnapshot(join(f.authority.root, "fixture.ts")));
      expect(await result).toMatchObject({ ok: false });
      expect(JSON.stringify(await result)).not.toContain("PRIVATE_POSTFLIGHT_SENTINEL");
    } finally {
      release(nativeBridgeSnapshot(join(f.authority.root, "fixture.ts")));
      await result;
      await stopNativeBridge(f, fixture);
    }
  },
);

it("preserves canonical replay/refusal with no new private physical effect", async () => {
  let release!: (value: Buffer) => void;
  const held = new Promise<Buffer>((resolve) => {
    release = resolve;
  });
  const f = nativeBridgeFixture("safe source", () => held.then((packet) => Buffer.from(packet)));
  const fixture = await startBridgeFixture(
    f.facade,
    { requestDeadlineMs: 1_000, maxInFlight: 2 },
    f.control,
  );
  const result = readNativeBridge(fixture.runtime);
  try {
    await vi.waitFor(() => {
      expect(f.process).toHaveBeenCalledOnce();
    });
    expect(await readNativeBridge(fixture.runtime)).toEqual({
      ok: false,
      reason: "dispatch-refused",
    });
    expect(f.process).toHaveBeenCalledOnce();
    release(nativeBridgeSnapshot(join(f.authority.root, "fixture.ts")));
    expect(await result).toMatchObject({ ok: true });
    expect(await readNativeBridge(fixture.runtime)).toEqual({
      ok: false,
      reason: "dispatch-refused",
    });
    expect(f.process).toHaveBeenCalledOnce();
  } finally {
    release(nativeBridgeSnapshot(join(f.authority.root, "fixture.ts")));
    await result;
    await stopNativeBridge(f, fixture);
  }
});

it.each(["disconnect", "deadline"] as const)(
  "withholds late native bytes and retains capacity after %s",
  async (cause) => {
    let release!: (value: Buffer) => void;
    let settled = false;
    const held = new Promise<Buffer>((resolve) => {
      release = resolve;
    }).then((packet) => {
      settled = true;
      return packet;
    });
    const f = nativeBridgeFixture("PRIVATE_CANCELED_NATIVE_BYTES", () =>
      held.then((packet) => Buffer.from(packet)),
    );
    const diagnostics: ServerDiagnosticRecord[] = [];
    const fixture = await startBridgeFixture(
      f.facade,
      { requestDeadlineMs: cause === "deadline" ? 10 : 1_000, maxInFlight: 1 },
      {
        ...f.control,
        diagnostics: {
          record: (record): void => {
            diagnostics.push(record);
          },
        },
      },
    );
    const abort = new AbortController();
    const pending = readNativeBridge(fixture.runtime, {
      ...nativeBridgeInput(),
      signal: abort.signal,
    });
    try {
      await vi.waitFor(() => {
        expect(f.process).toHaveBeenCalledOnce();
      });
      if (cause === "disconnect") abort.abort();
      expect(await pending).toEqual({
        ok: false,
        reason: cause === "deadline" ? "timeout" : "cancelled",
      });
      expect(settled).toBe(false);
      expect(await readNativeBridge(fixture.runtime, nativeBridgeInput("after-cancel"))).toEqual({
        ok: false,
        reason: "busy",
      });
      expect(f.process).toHaveBeenCalledOnce();
      if (cause === "deadline")
        expect(diagnostics).toMatchObject([
          {
            operation: "coding-runtime.tool-bridge",
            message: "tool-bridge-deadline",
            deadlineMs: 10,
          },
        ]);
      else expect(diagnostics).toHaveLength(0);
      release(nativeBridgeSnapshot(join(f.authority.root, "fixture.ts")));
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(settled).toBe(true);
      expect(
        await readNativeBridge(fixture.runtime, nativeBridgeInput("fresh-read")),
      ).toMatchObject({ ok: true });
      expect(f.process).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(diagnostics)).not.toContain("PRIVATE_CANCELED_NATIVE_BYTES");
    } finally {
      release(nativeBridgeSnapshot(join(f.authority.root, "fixture.ts")));
      await pending;
      await stopNativeBridge(f, fixture);
    }
  },
);

it.each(["cooperative", "rejecting"] as const)(
  "joins actual %s secure-read work before releasing the stopped run",
  async (outcome) => {
    let settled = false;
    const effect: SecureWorkspaceTextReadProcess["run"] = ({ signal }) =>
      new Promise((resolve, reject) => {
        signal.addEventListener(
          "abort",
          (): void => {
            settled = true;
            if (outcome === "rejecting") reject(new Error("PRIVATE_SECURE_READ_FAILURE"));
            else resolve(Buffer.alloc(0));
          },
          { once: true },
        );
      });
    const f = nativeBridgeFixture("safe source", effect);
    const onRelease = vi.fn();
    const fixture = await startBridgeFixture(
      f.facade,
      { requestDeadlineMs: 1_000, maxInFlight: 1 },
      { ...f.control, onRelease },
    );
    const pending = readNativeBridge(fixture.runtime);
    try {
      await vi.waitFor(() => {
        expect(f.process).toHaveBeenCalledOnce();
      });
      expect(await fixture.runtime.manager.stop(FIXTURE_RUN_ID)).toEqual({
        ok: true,
        status: "stopped",
      });
      expect(settled).toBe(true);
      expect(await pending).toEqual({ ok: false, reason: "cancelled" });
      expect(onRelease).toHaveBeenCalledOnce();
      expect(JSON.stringify(f.activity.events)).not.toContain("PRIVATE_SECURE_READ_FAILURE");
    } finally {
      await stopNativeBridge(f, fixture);
    }
  },
);

it("retains an explicit canonical denied read without starting a physical effect", async () => {
  const f = nativeBridgeFixture("safe source");
  const fixture = await startBridgeFixture(f.facade, undefined, f.control);
  try {
    const result = await readNativeBridge(fixture.runtime, {
      body: JSON.stringify({
        action: "read",
        actionId: "denied-read",
        idempotencyKey: "denied-read",
        relativePath: ".env",
      }),
    });
    expect(result).toMatchObject({ ok: false });
    expect(f.process).not.toHaveBeenCalled();
    expect(await fixture.runtime.manager.stop(FIXTURE_RUN_ID)).toEqual({
      ok: true,
      status: "stopped",
    });
  } finally {
    await stopNativeBridge(f, fixture);
  }
});

it("captures the private producer function once before readiness and repeated reads", async () => {
  const f = nativeBridgeFixture("safe source");
  const original = f.facade.nativeTextRead;
  if (original === undefined) throw new TypeError("Native snapshot fixture unavailable");
  const readMethod = vi.fn(() => {
    if (readMethod.mock.calls.length > 1) throw new Error("native-producer-second-read");
    return original.readTextSnapshot;
  });
  const fixture = await startBridgeFixture(
    {
      ...f.facade,
      nativeTextRead: {
        get readTextSnapshot() {
          return readMethod();
        },
      },
    },
    undefined,
    f.control,
  );
  try {
    expect(Object.isFrozen(fixture.runtime.toolBridge.nativeTextRead)).toBe(true);
    expect(await readNativeBridge(fixture.runtime, nativeBridgeInput("captured-1"))).toMatchObject({
      ok: true,
    });
    expect(await readNativeBridge(fixture.runtime, nativeBridgeInput("captured-2"))).toMatchObject({
      ok: true,
    });
    expect(readMethod).toHaveBeenCalledOnce();
  } finally {
    await stopNativeBridge(f, fixture);
  }
});

it.each(["synchronous", "asynchronous"] as const)(
  "classifies a %s private facade fault without exposing body or error text",
  async (kind) => {
    const native = {
      readTextSnapshot: (): Promise<CodingToolNativeTextSnapshotResult> => {
        const error = new Error("PRIVATE_FACADE_FAILURE_SENTINEL");
        if (kind === "synchronous") throw error;
        return Promise.reject(error);
      },
    };
    const diagnostics: ServerDiagnosticRecord[] = [];
    const fixture = await startBridgeFixture(
      {
        execute: (): Promise<import("./codingToolIpc.js").CodingToolResult> =>
          Promise.resolve({ status: "failed", evidence: [] }),
        nativeTextRead: native,
      },
      undefined,
      {
        diagnostics: {
          record: (record): void => {
            diagnostics.push(record);
          },
        },
      },
    );
    try {
      expect(await readNativeBridge(fixture.runtime)).toEqual({
        ok: false,
        reason: "dispatch-refused",
      });
      expect(diagnostics).toMatchObject([
        {
          operation: "coding-runtime.tool-bridge",
          errorClass: "Error",
          message: "tool-facade-failed",
        },
      ]);
      expect(JSON.stringify(diagnostics)).not.toContain("PRIVATE_FACADE_FAILURE_SENTINEL");
      expect(await fixture.runtime.manager.stop(FIXTURE_RUN_ID)).toEqual({
        ok: true,
        status: "stopped",
      });
    } finally {
      await fixture.stop();
    }
  },
);

describe("primary agent selection on the run port (#3897)", () => {
  const agentFacade: CodingToolFacade = {
    execute: () => Promise.resolve({ status: "observed", evidence: [] }),
  };

  // A submitted turn stays armed until it settles; an already-aborted wait settles it as not
  // productive, which frees the run for the next submission without scripting a runtime history.
  async function settleTurn(port: OpenCodeRuntimeComposition["runPort"]): Promise<void> {
    await port.waitForTerminal(FIXTURE_RUN_ID, AbortSignal.abort());
  }

  function agentControl(
    extra: Partial<StartBridgeControl> = {},
    agentListing?: readonly Readonly<Record<string, unknown>>[],
  ): {
    readonly control: StartBridgeControl;
    readonly agentRequests: NonNullable<
      NonNullable<StartBridgeControl["runControl"]>["agentRequests"]
    >;
    readonly promptBodies: string[];
    readonly activityLog: ReturnType<typeof createBufferedServerLogSink>;
    readonly diagnostics: Parameters<ServerDiagnosticSink["record"]>[0][];
  } {
    const agentRequests: NonNullable<
      NonNullable<StartBridgeControl["runControl"]>["agentRequests"]
    > = [];
    const promptBodies: string[] = [];
    const diagnostics: Parameters<ServerDiagnosticSink["record"]>[0][] = [];
    const activityLog = createBufferedServerLogSink();
    return {
      agentRequests,
      promptBodies,
      activityLog,
      diagnostics,
      control: {
        activityLog,
        diagnostics: {
          record: (record): void => {
            diagnostics.push(record);
          },
        },
        runControl: {
          promptBodies,
          abortSessions: [],
          statusResponses: [{}],
          agentRequests,
          ...(agentListing === undefined ? {} : { agentListing }),
        },
        ...extra,
      },
    };
  }

  // The mapped set's limits stay for MCP servers in a Windows sandboxed run: Plan only reads, and
  // the servers' resources stay closed.
  it.each([
    { toolIsolation: "sandbox" as const, agent: "plan", write: true, resources: true },
    { toolIsolation: "sandbox" as const, agent: "build", write: false, resources: true },
    { toolIsolation: "standalone" as const, agent: "plan", write: false, resources: false },
  ])(
    "keeps the mapped limits for MCP tools in a sandboxed run: %j",
    async ({ toolIsolation, agent, write, resources }) => {
      const bindRelays = vi.spyOn(nativeMcpRelay, "bindNativeMcpRelays");
      const { control } = agentControl({
        mode: "autonomous-delivery",
        readToolProfile: () => "native",
        toolIsolation,
        mcpPlatform: "win32",
        mcpServers: () => [
          {
            name: "docs",
            description: undefined,
            enabled: true,
            transport: { kind: "local", command: ["docs-mcp"], environment: {} },
            tools: { search: "read", publish: "write" },
          },
        ],
        mcpRelay: {
          relay: createMcpCredentialRelay(),
          origin: "http://127.0.0.1:1983",
          secrets: {},
          managed: {
            generation: (): AbortSignal => new AbortController().signal,
            serve: (): Promise<Response> => Promise.resolve(new Response(null, { status: 403 })),
          },
        },
      });
      const fixture = await startBridgeFixture(
        { ...agentFacade, nativeEffect: { admit: () => ({ ok: true, charge: "charged" }) } },
        undefined,
        control,
      );
      try {
        await fixture.runtime.runPort.submitTask(FIXTURE_RUN_ID, "outline it", undefined, agent);
        const readmit = bindRelays.mock.lastCall?.[0].readmitMutation;
        expect(
          readmit?.({
            runId: FIXTURE_RUN_ID,
            sessionId: "ses_tool",
            messageId: "msg_assistant",
            callId: "call_relay_write",
            mcpActionDigest: "a".repeat(64),
          }),
        ).toBe(!write);
        const closed = async (permission: string, call: string): Promise<boolean> => {
          const response = await fixture.runtime.toolBridge.handle({
            method: "POST",
            headers: new Headers({ authorization: `Bearer ${TOOL_CAPABILITY}` }),
            body: JSON.stringify({
              action: "native-policy",
              runId: FIXTURE_RUN_ID,
              sessionID: "ses_tool",
              permission,
              resources: ["*"],
              ...(permission.startsWith("docs_") ? { mcpInput: { query: "q" } } : {}),
              configured: "allow",
              source: { type: "tool", messageID: "msg_assistant", id: call },
            }),
          });
          const { message } = JSON.parse(response.body) as { readonly message?: unknown };
          return message === "This tool is unavailable in the mapped runtime.";
        };
        await expect(closed("docs_publish", "call_write")).resolves.toBe(write);
        await expect(closed("docs_search", "call_read")).resolves.toBe(false);
        await expect(closed("opencode_read_mcp_resource", "call_resource")).resolves.toBe(
          resources,
        );
      } finally {
        await fixture.stop();
      }
    },
  );

  // The fake supervisor is unchanged. The verified runtime target decides which agents
  // the composition can offer, independently of the helper's availability.
  it("keeps a Windows Plan read-only through a refused Build switch and lifts the restriction only on confirmation", async () => {
    let refuseBuild = false;
    const { control, agentRequests, promptBodies, activityLog } = agentControl({
      readToolProfile: () => "direct",
      portableTarget: "windows-x64",
    });
    const runControl = {
      ...control.runControl,
      promptBodies,
      agentRequests,
      abortSessions: [],
      statusResponses: [{}],
      agentResponse: (): Response =>
        refuseBuild
          ? new Response(JSON.stringify({ _tag: "AgentNotFoundError", agentID: "build" }), {
              status: 404,
              headers: { "content-type": "application/json" },
            })
          : new Response(null, { status: 204 }),
    };
    const execute = vi.fn(agentFacade.execute);
    const fixture = await startBridgeFixture({ execute }, undefined, { ...control, runControl });
    const { runPort: port, toolBridge } = fixture.runtime;
    let call = 0;
    async function invoke(request: Readonly<Record<string, unknown>>): Promise<unknown> {
      const actionId = `ses_tool:call_${String(++call)}`;
      const response = await toolBridge.handle({
        method: "POST",
        headers: new Headers({ authorization: `Bearer ${TOOL_CAPABILITY}` }),
        body: JSON.stringify({ actionId, idempotencyKey: actionId, ...request }),
      });
      expect(response.status).toBe(200);
      return JSON.parse(response.body) as unknown;
    }
    const command = { action: "command", commandId: "test" };
    try {
      expect(port.selectableAgents).toEqual(["build", "plan"]);
      await expect(port.submitTask(FIXTURE_RUN_ID, "outline", undefined, "plan")).resolves.toBe(
        true,
      );
      await expect(invoke({ action: "read", relativePath: "README.md" })).resolves.toMatchObject({
        status: "observed",
      });
      await expect(invoke({ action: "git", operation: "status" })).resolves.toMatchObject({
        status: "observed",
      });
      for (const effect of [
        command,
        {
          action: "edit",
          changeset: {
            patch: "--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n",
            files: [{ file: "a.ts", expectedContentHash: "c".repeat(64) }],
          },
        },
        { action: "verification", verifierId: "test" },
        { action: "git", operation: "pull" },
        { action: "delivery", intent: "push" },
      ]) {
        const refused = await invoke(effect);
        expect(refused).toMatchObject({ status: "denied" });
        expect(refused).toHaveProperty("guidance", expect.stringContaining("Plan"));
        expect(JSON.stringify(refused)).not.toMatch(/running commands|shell/u);
      }
      await settleTurn(port);
      await expect(port.submitTask(FIXTURE_RUN_ID, "refine")).resolves.toBe(true);
      await expect(invoke(command)).resolves.toMatchObject({ status: "denied" });
      await settleTurn(port);
      refuseBuild = true;
      await expect(port.submitTask(FIXTURE_RUN_ID, "not yet", undefined, "build")).resolves.toBe(
        false,
      );
      await expect(invoke(command)).resolves.toMatchObject({ status: "denied" });
      expect(execute).toHaveBeenCalledTimes(2);
      refuseBuild = false;
      await expect(port.submitTask(FIXTURE_RUN_ID, "build now", undefined, "build")).resolves.toBe(
        true,
      );
      await expect(invoke(command)).resolves.toMatchObject({ status: "observed" });
      expect(execute).toHaveBeenCalledTimes(3);
      expect(promptBodies).toHaveLength(3);
      expect(
        activityLog.events
          .filter((event) => event.op === "coding-runtime.agent.selected")
          .map((event) => event.extra),
      ).toMatchObject([{ agent: "plan" }, { agent: "build" }]);
    } finally {
      await fixture.stop();
    }
  });

  it("lets a sandboxed native run in Plan only read through the bridge", async () => {
    const { control, agentRequests, promptBodies } = agentControl({
      readToolProfile: () => "native",
      toolIsolation: "sandbox",
      portableTarget: "windows-x64",
    });
    const runControl = {
      ...control.runControl,
      promptBodies,
      agentRequests,
      abortSessions: [],
      statusResponses: [{}],
      agentResponse: (): Response => new Response(null, { status: 204 }),
    };
    const execute = vi.fn(agentFacade.execute);
    const fixture = await startBridgeFixture({ execute }, undefined, { ...control, runControl });
    const { runPort: port, toolBridge } = fixture.runtime;
    try {
      await expect(port.submitTask(FIXTURE_RUN_ID, "outline", undefined, "plan")).resolves.toBe(
        true,
      );
      const actionId = "ses_tool:call_1";
      const response = await toolBridge.handle({
        method: "POST",
        headers: new Headers({ authorization: `Bearer ${TOOL_CAPABILITY}` }),
        body: JSON.stringify({
          actionId,
          idempotencyKey: actionId,
          action: "command",
          commandId: "test",
        }),
      });
      expect(JSON.parse(response.body)).toMatchObject({ status: "denied" });
      expect(execute).not.toHaveBeenCalled();
    } finally {
      await fixture.stop();
    }
  });

  it("preserves a full Windows Plan prompt at the HTTP byte boundary", async () => {
    const { control, promptBodies } = agentControl({
      readToolProfile: () => "direct",
      portableTarget: "windows-x64",
    });
    const text = "Prüfe die Änderungen.";
    const suffix = `\n\n${text}`;
    const context =
      "ä".repeat(100) +
      "x".repeat(OPENCODE_PROMPT_TEXT_MAX_BYTES - 200 - Buffer.byteLength(suffix));
    const fixture = await startBridgeFixture(agentFacade, undefined, control);
    try {
      await expect(
        fixture.runtime.runPort.submitTask(FIXTURE_RUN_ID, text, context, "plan"),
      ).resolves.toBe(true);
      expect(parsedBodies(promptBodies)).toEqual([
        turnPrompt({
          text: context + suffix,
          metadata: {
            keikoContextPresentationV1: {
              displayText: text,
              hiddenContextSha256: createHash("sha256").update(context).digest("hex"),
            },
          },
        }),
      ]);
    } finally {
      await fixture.stop();
    }
  });

  it("keeps the other mapped deployments on Build", async () => {
    for (const [profile, expected] of [
      ["native", ["build", "plan"]],
      ["direct", ["build"]],
      ["code-mode", ["build"]],
    ] as const) {
      const { control } = agentControl({ readToolProfile: () => profile });
      const fixture = await startBridgeFixture(agentFacade, undefined, control);
      try {
        expect(fixture.runtime.runPort.selectableAgents).toEqual(expected);
      } finally {
        await fixture.stop();
      }
    }
  });

  // #3903 AC1: a custom primary agent is switched to only while the runtime lists it as primary; an
  // unlisted name, a subagent and a failed listing send no switch and no prompt.
  it("switches to a custom primary agent the runtime lists, and to nothing it does not list", async () => {
    const listing = [
      { id: "build", mode: "primary", hidden: false },
      { id: "reviewer", mode: "primary", hidden: false, description: "Reviews the change" },
      { id: "helper", mode: "subagent", hidden: false },
      { id: "summary", mode: "primary", hidden: true },
    ];
    const { control, agentRequests, promptBodies, activityLog } = agentControl(
      { readToolProfile: () => "native" },
      listing,
    );
    const fixture = await startBridgeFixture(agentFacade, undefined, control);
    try {
      const port = fixture.runtime.runPort;
      for (const unlisted of ["helper", "ghost"]) {
        await expect(
          port.submitTask(FIXTURE_RUN_ID, "review it", undefined, unlisted),
          unlisted,
        ).resolves.toBe(false);
      }
      expect(agentRequests).toEqual([]);
      expect(promptBodies).toEqual([]);
      await expect(
        port.submitTask(FIXTURE_RUN_ID, "review it", undefined, "reviewer"),
      ).resolves.toBe(true);
      expect(agentRequests).toEqual([
        { path: "/api/session/ses_tool/agent", body: '{"agent":"reviewer"}', promptsBefore: 0 },
      ]);
      const [line] = activityLog.events.filter(
        (event) => event.op === "coding-runtime.agent.selected",
      );
      expect(
        expectActivityLogProof(
          "coding-runtime.agent.selected.emitted-line",
          formatActivityLogProofLine(line ?? {}),
        ),
      ).toMatchObject({ agent: "custom", previousAgent: "build" });
      expect(JSON.stringify(activityLog.events)).not.toContain("reviewer");
    } finally {
      await fixture.stop();
    }
  });

  it("switches the session agent once, before the prompt, and not again for the same agent", async () => {
    const { control, agentRequests, promptBodies, activityLog } = agentControl({
      readToolProfile: () => "native",
    });
    const fixture = await startBridgeFixture(agentFacade, undefined, control);
    try {
      const port = fixture.runtime.runPort;
      await expect(port.submitTask(FIXTURE_RUN_ID, "outline it", undefined, "plan")).resolves.toBe(
        true,
      );
      expect(agentRequests).toEqual([
        { path: "/api/session/ses_tool/agent", body: '{"agent":"plan"}', promptsBefore: 0 },
      ]);
      expect(parsedBodies(promptBodies)).toEqual([turnPrompt({ text: "outline it" })]);
      await settleTurn(port);

      // Same agent again, and an absent agent: the session already runs plan, so nothing is re-sent.
      await expect(port.submitTask(FIXTURE_RUN_ID, "refine it", undefined, "plan")).resolves.toBe(
        true,
      );
      await settleTurn(port);
      await expect(port.submitTask(FIXTURE_RUN_ID, "and again")).resolves.toBe(true);
      await settleTurn(port);
      expect(agentRequests).toHaveLength(1);
      expect(promptBodies).toHaveLength(3);

      // Back to the default agent is a switch of its own, again before its prompt.
      await expect(port.submitTask(FIXTURE_RUN_ID, "now build", undefined, "build")).resolves.toBe(
        true,
      );
      expect(agentRequests.map(({ body, promptsBefore }) => ({ body, promptsBefore }))).toEqual([
        { body: '{"agent":"plan"}', promptsBefore: 0 },
        { body: '{"agent":"build"}', promptsBefore: 3 },
      ]);

      const lines = activityLog.events
        .filter((event) => event.op === "coding-runtime.agent.selected")
        .map((event) =>
          expectActivityLogProof(
            "coding-runtime.agent.selected.emitted-line",
            formatActivityLogProofLine(event),
          ),
        );
      expect(lines).toMatchObject([
        {
          correlationId: FIXTURE_RUN_ID,
          runId: FIXTURE_RUN_ID,
          agent: "plan",
          previousAgent: "build",
        },
        {
          correlationId: FIXTURE_RUN_ID,
          runId: FIXTURE_RUN_ID,
          agent: "build",
          previousAgent: "plan",
        },
      ]);
      expect(JSON.stringify(lines)).not.toMatch(/outline it|refine it|now build/u);
    } finally {
      await fixture.stop();
    }
  });

  // r4368344091: Keiko's verification continuation is marked on its message, so an undo reaches
  // back to the human's request; an operator's turn carries no origin.
  it("marks Keiko's verification continuation on its prompt and an operator's turn not", async () => {
    const { control, promptBodies } = agentControl({ readToolProfile: () => "native" });
    const fixture = await startBridgeFixture(agentFacade, undefined, control);
    try {
      const port = fixture.runtime.runPort;
      await expect(port.submitTask(FIXTURE_RUN_ID, "human task")).resolves.toBe(true);
      await settleTurn(port);
      await expect(
        port.submitTask(
          FIXTURE_RUN_ID,
          "Verify.",
          undefined,
          undefined,
          undefined,
          "verification-continuation",
        ),
      ).resolves.toBe(true);
      expect(parsedBodies(promptBodies)).toEqual([
        turnPrompt({ text: "human task" }),
        turnPrompt({
          text: "Verify.",
          metadata: { keikoTurnOriginV1: "verification-continuation" },
        }),
      ]);
    } finally {
      await fixture.stop();
    }
  });

  it("issues no switch and leaves the prompt flow untouched when no agent is requested", async () => {
    const { control, agentRequests, promptBodies, activityLog } = agentControl({
      readToolProfile: () => "native",
    });
    const fixture = await startBridgeFixture(agentFacade, undefined, control);
    try {
      const port = fixture.runtime.runPort;
      await expect(port.submitTask(FIXTURE_RUN_ID, "plain task")).resolves.toBe(true);
      await settleTurn(port);
      // The default agent is what a fresh run already runs: naming it is not a switch either.
      await expect(
        port.submitTask(FIXTURE_RUN_ID, "explicit build", undefined, "build"),
      ).resolves.toBe(true);
      expect(agentRequests).toEqual([]);
      expect(parsedBodies(promptBodies)).toEqual([
        turnPrompt({ text: "plain task" }),
        turnPrompt({ text: "explicit build" }),
      ]);
      expect(activityLog.events.some((event) => event.op === "coding-runtime.agent.selected")).toBe(
        false,
      );
    } finally {
      await fixture.stop();
    }
  });

  it("fails the submission truthfully when the switch is refused: no prompt, no assumed agent", async () => {
    let refuse = true;
    const { control, agentRequests, promptBodies, diagnostics, activityLog } = agentControl({
      readToolProfile: () => "native",
    });
    const runControl = {
      ...control.runControl,
      promptBodies,
      abortSessions: [],
      statusResponses: [{}],
      agentRequests,
      agentResponse: (): Response =>
        refuse
          ? new Response(JSON.stringify({ _tag: "AgentNotFoundError", agentID: "plan" }), {
              status: 404,
              headers: { "content-type": "application/json" },
            })
          : new Response(null, { status: 204 }),
    };
    const fixture = await startBridgeFixture(agentFacade, undefined, { ...control, runControl });
    try {
      const port = fixture.runtime.runPort;
      await expect(
        port.submitTask(FIXTURE_RUN_ID, "PRIVATE_PLAN_TASK", undefined, "plan"),
      ).resolves.toBe(false);
      expect(promptBodies).toEqual([]);
      expect(activityLog.events.some((event) => event.op === "coding-runtime.agent.selected")).toBe(
        false,
      );
      expect(diagnostics).toEqual([
        expect.objectContaining({
          correlationId: FIXTURE_RUN_ID,
          operation: "coding-runtime.opencode-composition",
          source: "opencode.turn",
          message: "runtime-turn-failed",
          code: expect.stringMatching(/^stage=agent:/u) as unknown,
        }),
      ]);
      expect(JSON.stringify(diagnostics)).not.toContain("PRIVATE_PLAN_TASK");

      // The refused switch was not remembered: the retry sends it again and then the prompt.
      refuse = false;
      await expect(port.submitTask(FIXTURE_RUN_ID, "retry", undefined, "plan")).resolves.toBe(true);
      expect(agentRequests.map(({ body }) => body)).toEqual([
        '{"agent":"plan"}',
        '{"agent":"plan"}',
      ]);
      expect(parsedBodies(promptBodies)).toEqual([turnPrompt({ text: "retry" })]);
    } finally {
      await fixture.stop();
    }
  });

  it.each(["direct", "code-mode"] as const)(
    "refuses a plan request on the governed %s profile before any request leaves, and still runs build",
    async (profile) => {
      const { control, agentRequests, promptBodies, diagnostics } = agentControl({
        readToolProfile: () => profile,
      });
      const fixture = await startBridgeFixture(agentFacade, undefined, control);
      try {
        const port = fixture.runtime.runPort;
        await expect(
          port.submitTask(FIXTURE_RUN_ID, "read-only please", undefined, "plan"),
        ).resolves.toBe(false);
        expect(agentRequests).toEqual([]);
        expect(promptBodies).toEqual([]);
        expect(diagnostics).toEqual([
          expect.objectContaining({
            correlationId: FIXTURE_RUN_ID,
            code: expect.stringMatching(/^stage=agent-unsupported:/u) as unknown,
          }),
        ]);
        expect(JSON.stringify(diagnostics)).not.toContain("read-only please");

        await expect(port.submitTask(FIXTURE_RUN_ID, "build it", undefined, "build")).resolves.toBe(
          true,
        );
        expect(agentRequests).toEqual([]);
        expect(parsedBodies(promptBodies)).toEqual([turnPrompt({ text: "build it" })]);
      } finally {
        await fixture.stop();
      }
    },
  );
});

// A lost acknowledgement of a turn's prompt does not end a turn the runtime may already run: the
// prompt is resent once under the same native id, which the producer answers from what it stored.
describe("turn prompt acknowledgement on the run port (#3897 review)", () => {
  const promptFacade: CodingToolFacade = {
    execute: () => Promise.resolve({ status: "observed", evidence: [] }),
  };

  function acknowledgementControl(answers: readonly ("deliver" | "lose" | "refuse")[]): {
    readonly control: StartBridgeControl;
    readonly promptBodies: string[];
    readonly diagnostics: Parameters<ServerDiagnosticSink["record"]>[0][];
    readonly posts: () => number;
  } {
    const promptBodies: string[] = [];
    const diagnostics: Parameters<ServerDiagnosticSink["record"]>[0][] = [];
    let posts = 0;
    return {
      promptBodies,
      diagnostics,
      posts: () => posts,
      control: {
        diagnostics: {
          record: (record): void => {
            diagnostics.push(record);
          },
        },
        runControl: {
          promptBodies,
          abortSessions: [],
          statusResponses: [{}],
          promptAcknowledgement: () => answers[posts++] ?? "deliver",
        },
      },
    };
  }

  function failureStages(diagnostics: Parameters<ServerDiagnosticSink["record"]>[0][]): string[] {
    return diagnostics.map((record) => /^stage=([a-z-]+):/u.exec(record.code ?? "")?.[1] ?? "");
  }

  it.each([
    { fault: "a 503 before acceptance", acknowledgement: "unavailable", initiallyStored: 0 },
    {
      fault: "a lost acknowledgement after acceptance",
      acknowledgement: "lose",
      initiallyStored: 1,
    },
  ] as const)("withdraws project memory on retry after $fault", async (scenario) => {
    const promptBodies: string[] = [];
    const attemptedBodies: string[] = [];
    const instructions = "Check inventory changes before delivery.";
    const rememberedFact = "Prefer the blue inventory badges.";
    const task = "Check the inventory";
    let enabled = true;
    let storedAtSwitch: number | undefined;
    const context = (): string => (enabled ? `${instructions}\n\n${rememberedFact}` : instructions);
    const fixture = await startBridgeFixture(promptFacade, undefined, {
      runControl: {
        promptBodies,
        abortSessions: [],
        statusResponses: [{}],
        promptAcknowledgement: (body) => {
          attemptedBodies.push(body);
          if (attemptedBodies.length !== 1) return "deliver";
          queueMicrotask(() => {
            storedAtSwitch = promptBodies.length;
            enabled = false;
          });
          return scenario.acknowledgement;
        },
      },
    });
    try {
      await expect(fixture.runtime.runPort.submitTask(FIXTURE_RUN_ID, task, context)).resolves.toBe(
        true,
      );
      expect(storedAtSwitch).toBe(scenario.initiallyStored);
      expect(attemptedBodies).toHaveLength(2);
      const [initialBody, retryBody] = attemptedBodies;
      expect(initialBody).toContain(rememberedFact);
      expect(retryBody).not.toContain(rememberedFact);
      expect(retryBody).toContain(instructions);
      const [first, retry] = parsedBodies(attemptedBodies) as { readonly id: string }[];
      expect(first?.id).toMatch(NATIVE_MESSAGE_ID);
      expect(retry?.id).toBe(first?.id);
      expect(promptBodies).toEqual([scenario.initiallyStored === 1 ? initialBody : retryBody]);
    } finally {
      await fixture.stop();
    }
  });

  it("resends a prompt whose acknowledgement was lost once, under the same id, and runs the turn", async () => {
    const { control, promptBodies, diagnostics, posts } = acknowledgementControl(["lose"]);
    const fixture = await startBridgeFixture(promptFacade, undefined, control);
    try {
      await expect(
        fixture.runtime.runPort.submitTask(FIXTURE_RUN_ID, "PRIVATE_FIRST_TASK"),
      ).resolves.toBe(true);
      expect(posts()).toBe(2);
      // The producer holds one input: the resend carried the id of the post it had stored.
      expect(parsedBodies(promptBodies)).toEqual([turnPrompt({ text: "PRIVATE_FIRST_TASK" })]);
      expect(failureStages(diagnostics)).toEqual(["submit-resent"]);
      expect(diagnostics[0]).toMatchObject({
        correlationId: FIXTURE_RUN_ID,
        errorClass: "TypeError",
      });
      expect(JSON.stringify(diagnostics)).not.toContain("PRIVATE_FIRST_TASK");
    } finally {
      await fixture.stop();
    }
  });

  it("fails the turn when the resent prompt's acknowledgement is lost too, and frees the run", async () => {
    const { control, promptBodies, diagnostics, posts } = acknowledgementControl(["lose", "lose"]);
    const fixture = await startBridgeFixture(promptFacade, undefined, control);
    try {
      const port = fixture.runtime.runPort;
      await expect(port.submitTask(FIXTURE_RUN_ID, "first task")).resolves.toBe(false);
      expect(posts()).toBe(2);
      expect(failureStages(diagnostics)).toEqual(["submit-resent", "submit"]);
      // One resend, never a loop; the cancelled turn leaves the run free for the next submission.
      await expect(port.submitTask(FIXTURE_RUN_ID, "second task")).resolves.toBe(true);
      expect(posts()).toBe(3);
      expect(parsedBodies(promptBodies)).toEqual([
        turnPrompt({ text: "first task" }),
        turnPrompt({ text: "second task" }),
      ]);
      const [first, second] = parsedBodies(promptBodies) as { id: string }[];
      expect(first?.id).not.toBe(second?.id);
    } finally {
      await fixture.stop();
    }
  });

  // #4698 review: a turn whose every acknowledgement was lost may still be stored, so its context's
  // receipt stays possible; a definite refusal stored nothing and records nothing.
  it.each([
    ["every acknowledgement was lost", ["lose", "lose"], 1],
    ["the runtime refused the prompt", ["refuse"], 0],
  ] as const)("settles the context's receipt when %s", async (_case, answers, uncertainCalls) => {
    const { control } = acknowledgementControl([...answers]);
    const fixture = await startBridgeFixture(promptFacade, undefined, control);
    const presented = vi.fn();
    const uncertain = vi.fn();
    try {
      await expect(
        fixture.runtime.runPort.submitTask(FIXTURE_RUN_ID, "first task", {
          resolve: () => "Prefer the blue inventory badges.",
          presented,
          uncertain,
        }),
      ).resolves.toBe(false);
      expect(presented).not.toHaveBeenCalled();
      expect(uncertain).toHaveBeenCalledTimes(uncertainCalls);
    } finally {
      await fixture.stop();
    }
  });

  // Another turn in the folder is shared while this one is at work, and an undo then refuses files
  // only a command wrote: a send that may have arrived keeps it at work, a refused one does not.
  it.each([
    ["every acknowledgement was lost", ["lose", "lose"], true],
    ["the runtime refused the prompt", ["refuse"], false],
  ] as const)("keeps the turn at work only when %s", async (_case, answers, atWork) => {
    const { control } = acknowledgementControl([...answers]);
    const fixture = await startBridgeFixture(promptFacade, undefined, control);
    try {
      await fixture.runtime.runPort.submitTask(FIXTURE_RUN_ID, "first task");
      const beside = beginTurnAtWork(fixture.preparation.env.KEIKO_CODING_WORKSPACE_ROOT ?? "");
      expect(beside.shared).toBe(atWork);
      dropTurnAtWork(beside);
    } finally {
      await fixture.stop();
    }
  });

  // #4698 review: a Stop that began while the first send was unanswered owns the run. The resend
  // must not start a turn after Stop's interrupt, and Stop waits for the send before interrupting.
  it("never resends a prompt once a Stop began, and Stop waits for the send first", async () => {
    const { control, posts } = acknowledgementControl(["lose"]);
    let answer: () => void = () => undefined;
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const runControl = control.runControl;
    if (runControl === undefined) throw new Error("run control missing");
    const abortSessions: string[] = [];
    const abortsAtAnswer: number[] = [];
    const fixture = await startBridgeFixture(promptFacade, undefined, {
      ...control,
      runControl: {
        ...runControl,
        abortSessions,
        statusResponses: [{}, {}, {}, {}],
        holdPromptAnswer: () => answered.then(() => void abortsAtAnswer.push(abortSessions.length)),
      },
    });
    try {
      const submitted = fixture.runtime.runPort.submitTask(FIXTURE_RUN_ID, "first task");
      await vi.waitFor(() => {
        expect(posts()).toBe(1);
      });
      const stopping = fixture.runtime.manager.stop(FIXTURE_RUN_ID);
      await new Promise<void>((resolve) => setImmediate(resolve));
      answer();
      await expect(submitted).resolves.toBe(false);
      await expect(stopping).resolves.toMatchObject({ ok: true });
      expect(posts()).toBe(1);
      // The send was answered before Stop interrupted the session.
      expect(abortsAtAnswer).toEqual([0]);
      expect(abortSessions.length).toBeGreaterThan(0);
    } finally {
      await fixture.stop();
    }
  });

  // #4698 lab audit: a send that never answers must not take the interrupt's time: the wait for it
  // has its own bound, and the interrupt still goes out.
  it("still interrupts when a prompt's answer never comes", async () => {
    const { control, posts } = acknowledgementControl(["deliver"]);
    const runControl = control.runControl;
    if (runControl === undefined) throw new Error("run control missing");
    const abortSessions: string[] = [];
    const interruptsAborted: boolean[] = [];
    const fixture = await startBridgeFixture(promptFacade, undefined, {
      ...control,
      runControl: {
        ...runControl,
        abortSessions,
        interruptsAborted,
        statusResponses: [{}, {}, {}, {}],
        holdPromptAnswer: () => new Promise<void>(() => undefined),
      },
    });
    try {
      void fixture.runtime.runPort.submitTask(FIXTURE_RUN_ID, "never answered");
      await vi.waitFor(() => {
        expect(posts()).toBe(1);
      });
      await expect(fixture.runtime.manager.stop(FIXTURE_RUN_ID)).resolves.toMatchObject({
        ok: true,
      });
      expect(abortSessions).toContain("ses_tool");
      // The interrupt kept its own time: it went out on a live request.
      expect(interruptsAborted[0]).toBe(false);
    } finally {
      await fixture.stop();
    }
  });

  it("never resends a prompt the runtime refused", async () => {
    const { control, promptBodies, diagnostics, posts } = acknowledgementControl(["refuse"]);
    const fixture = await startBridgeFixture(promptFacade, undefined, control);
    try {
      await expect(fixture.runtime.runPort.submitTask(FIXTURE_RUN_ID, "first task")).resolves.toBe(
        false,
      );
      expect(posts()).toBe(1);
      expect(promptBodies).toEqual([]);
      expect(failureStages(diagnostics)).toEqual(["submit"]);
    } finally {
      await fixture.stop();
    }
  });
});

// B3, S04: undo and restore of the newest turn on a live native run. The logic is pinned in
// opencodeRevert.test.ts and against the pinned binary in opencodeNativeRevert.real.test.ts; this
// suite pins the composition's wiring: which profile offers it, how it reaches the runtime, and that
// a staged undo blocks the next turn.
describe("turn revert on the run port (B3, S04)", () => {
  const revertFacade: CodingToolFacade = {
    execute: () => Promise.resolve({ status: "observed", evidence: [] }),
  };
  const TURN = [
    { id: "msg_old_user", time: { created: 1 }, text: "older", type: "user" },
    { id: "msg_old_idle", time: { created: 2 }, type: "idle", outcome: "succeeded" },
    { id: "msg_turn_user", time: { created: 3 }, text: "newest", type: "user" },
    { id: "msg_turn_idle", time: { created: 4 }, type: "idle", outcome: "succeeded" },
  ];
  const CHANGED = [
    { file: "a.txt", patch: "SECRET-PATCH", additions: 3, deletions: 1, status: "modified" },
  ];
  // No edit of Keiko's wrote a.txt in these fixtures, so Undo takes it back only when the person
  // ticks it in the question before Undo, as CodingWorkbenchRevert sends it.
  const CHOSEN = ["a.txt"];

  function revertControl(
    profile: "native" | "direct" | "code-mode" = "native",
    beforeWrite?: (action: "undo" | "restore") => void | Promise<void>,
  ): {
    readonly control: StartBridgeControl;
    readonly revert: NonNullable<NonNullable<StartBridgeControl["runControl"]>["revert"]>;
    readonly promptBodies: string[];
    readonly activityLog: ReturnType<typeof createBufferedServerLogSink>;
  } {
    const promptBodies: string[] = [];
    const activityLog = createBufferedServerLogSink();
    const revert = {
      requests: [] as { method: string; path: string; body?: string }[],
      diff: CHANGED as unknown[],
      messages: [] as unknown[],
      staged: { messageID: "msg_turn_user", files: CHANGED } as unknown,
      ...(beforeWrite === undefined ? {} : { beforeWrite }),
    };
    return {
      revert,
      promptBodies,
      activityLog,
      control: {
        activityLog,
        readToolProfile: () => profile,
        runControl: { promptBodies, abortSessions: [], statusResponses: [{}], revert },
      },
    };
  }

  it("offers undo and restore on the native profile only, whose runtime records snapshots", async () => {
    for (const [profile, offered] of [
      ["native", true],
      ["direct", false],
      ["code-mode", false],
    ] as const) {
      const { control } = revertControl(profile);
      const fixture = await startBridgeFixture(revertFacade, undefined, control);
      try {
        const port = fixture.runtime.runPort;
        expect(port.revertTurn !== undefined, profile).toBe(offered);
        expect(port.revertState !== undefined, profile).toBe(offered);
      } finally {
        await fixture.stop();
      }
    }
  });

  it("offers no undo for a run confined in the Windows sandbox", async () => {
    const { control, revert } = revertControl();
    const fixture = await startBridgeFixture(revertFacade, undefined, {
      ...control,
      toolIsolation: "sandbox",
    });
    try {
      await expect(fixture.runtime.runPort.revertState?.(FIXTURE_RUN_ID)).resolves.toEqual({
        staged: false,
        fileCount: 0,
        additions: 0,
        deletions: 0,
      });
      await expect(
        fixture.runtime.runPort.revertTurn?.(FIXTURE_RUN_ID, "undo"),
      ).resolves.toMatchObject({ ok: false, reason: "nothing-to-undo" });
      expect(revert.requests).toEqual([]);
    } finally {
      await fixture.stop();
    }
  });

  it("counts the newest turn's files through the runtime's session diff, without its patch", async () => {
    const { control, revert, activityLog } = revertControl();
    const fixture = await startBridgeFixture(revertFacade, undefined, control);
    try {
      await expect(fixture.runtime.runPort.revertState?.(FIXTURE_RUN_ID)).resolves.toEqual({
        staged: false,
        fileCount: 1,
        additions: 3,
        deletions: 1,
        files: [{ path: "a.txt", additions: 3, deletions: 1 }],
        // No edit of Keiko's wrote it, so the question before Undo names it.
        unattributed: { count: 1, paths: ["a.txt"] },
      });
      expect(revert.requests).toEqual([{ method: "GET", path: "/api/session/ses_tool/diff" }]);
      expect(JSON.stringify(activityLog.events)).not.toContain("SECRET-PATCH");
    } finally {
      await fixture.stop();
    }
  });

  it("writes nothing for a file no edit of Keiko's wrote until the person ticks it", async () => {
    const { control, revert } = revertControl();
    const fixture = await startBridgeFixture(revertFacade, undefined, control);
    try {
      const port = fixture.runtime.runPort;
      revert.messages = TURN;
      await port.waitForTerminal(FIXTURE_RUN_ID, AbortSignal.abort());
      revert.requests.length = 0;
      await expect(port.revertTurn?.(FIXTURE_RUN_ID, "undo")).resolves.toMatchObject({
        ok: false,
        reason: "nothing-to-undo",
      });
      expect(revert.requests.every(({ method }) => method === "GET")).toBe(true);
    } finally {
      await fixture.stop();
    }
  });

  it("keeps held undo available after monitor quiescence while productive turns stay closed", async () => {
    const { control, revert, promptBodies } = revertControl();
    const fixture = await startBridgeFixture(revertFacade, undefined, control);
    try {
      const port = fixture.runtime.runPort;
      revert.messages = TURN;
      await port.waitForTerminal(FIXTURE_RUN_ID, AbortSignal.abort());
      await expect(fixture.runtime.manager.hold?.(FIXTURE_RUN_ID)).resolves.toEqual({
        ok: true,
        status: "held",
      });
      await expect(port.submitTask(FIXTURE_RUN_ID, "no new productive turn")).resolves.toBe(false);
      expect(promptBodies).toEqual([]);
      await expect(port.revertState?.(FIXTURE_RUN_ID)).resolves.toMatchObject({ fileCount: 1 });
      await expect(
        port.revertTurn?.(FIXTURE_RUN_ID, "undo", undefined, CHOSEN),
      ).resolves.toMatchObject({ ok: true });
      revert.messages = [];
      await expect(port.revertTurn?.(FIXTURE_RUN_ID, "restore")).resolves.toMatchObject({
        ok: true,
      });
      await fixture.runtime.manager.stop(FIXTURE_RUN_ID);
      await expect(port.revertState?.(FIXTURE_RUN_ID)).resolves.toBeUndefined();
      await expect(port.revertTurn?.(FIXTURE_RUN_ID, "undo")).resolves.toMatchObject({
        ok: false,
        reason: "run-unavailable",
      });
    } finally {
      await fixture.stop();
    }
  });

  // Coding Workbench Jira lab, 2026-10-30: a revert-state read between the stop's revocation and
  // the runtime's reaping hit the dying runtime and logged `revert.refused`. Once a stop began, the
  // read is unavailable without reaching the runtime (#3907).
  it("closes the revert-state read as soon as a stop begins", async () => {
    const { control, revert, activityLog } = revertControl();
    const fixture = await startBridgeFixture(revertFacade, undefined, control);
    try {
      const port = fixture.runtime.runPort;
      revert.messages = TURN;
      await port.waitForTerminal(FIXTURE_RUN_ID, AbortSignal.abort());
      await expect(fixture.runtime.manager.hold?.(FIXTURE_RUN_ID)).resolves.toMatchObject({
        status: "held",
      });
      await expect(port.revertState?.(FIXTURE_RUN_ID)).resolves.toMatchObject({ fileCount: 1 });
      revert.requests.length = 0;

      const stopping = fixture.runtime.manager.stop(FIXTURE_RUN_ID);
      await expect(port.revertState?.(FIXTURE_RUN_ID)).resolves.toBeUndefined();
      expect(revert.requests).toEqual([]);
      await stopping;
      expect(JSON.stringify(activityLog.events)).not.toContain("coding-runtime.revert.refused");
    } finally {
      await fixture.stop();
    }
  });

  it("does not start a revert image read when Stop overtakes the native terminal waiter", async () => {
    const { control, revert, activityLog } = revertControl();
    const fixture = await startBridgeFixture(revertFacade, undefined, control);
    const wait = new AbortController();
    try {
      const { runPort, manager } = fixture.runtime;
      await expect(runPort.submitTask(FIXTURE_RUN_ID, "Edit a file")).resolves.toBe(true);
      revert.messages = TURN;
      const terminal = runPort.waitForTerminal(FIXTURE_RUN_ID, wait.signal);
      const stopping = manager.stop(FIXTURE_RUN_ID);

      await expect(terminal).resolves.toBe(false);
      await expect(stopping).resolves.toMatchObject({ ok: true, status: "stopped" });
      expect(revert.requests).toEqual([]);
      expect(activityLog.events.filter(({ op }) => op === "coding-runtime.revert.refused")).toEqual(
        [],
      );
    } finally {
      wait.abort();
      await fixture.stop();
    }
  });

  it("stages an undo at the newest turn, blocks the next turn until it is restored, then runs it", async () => {
    const { control, revert, promptBodies, activityLog } = revertControl();
    const fixture = await startBridgeFixture(revertFacade, undefined, control);
    try {
      const port = fixture.runtime.runPort;
      revert.messages = TURN;
      // The turn settles through the run port, which records the files as the turn left them.
      await port.waitForTerminal(FIXTURE_RUN_ID, AbortSignal.abort());
      await vi.waitFor(() => {
        expect(revert.requests).toEqual([{ method: "GET", path: "/api/session/ses_tool/diff" }]);
      });
      revert.requests.length = 0;
      await expect(
        port.revertTurn?.(FIXTURE_RUN_ID, "undo", "corr-revert-0001", CHOSEN),
      ).resolves.toEqual({
        ok: true,
        fileCount: 1,
        additions: 3,
        deletions: 1,
      });
      expect(revert.requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
        "GET /api/session/ses_tool/diff",
        "POST /api/session/ses_tool/revert/stage",
      ]);
      expect(revert.requests[1]?.body).toBe(
        JSON.stringify({ messageID: "msg_turn_user", files: true }),
      );

      // The staged undo refuses a new turn: nothing is posted, and the refusal is on the log.
      await expect(port.submitTask(FIXTURE_RUN_ID, "SECRET-NEXT-TASK")).resolves.toBe(false);
      expect(promptBodies).toEqual([]);
      expect(
        activityLog.events.filter((event) => event.op.startsWith("coding-runtime.revert.")),
      ).toMatchObject([
        { op: "coding-runtime.revert.applied", correlationId: "corr-revert-0001" },
        {
          op: "coding-runtime.revert.refused",
          level: "warn",
          correlationId: FIXTURE_RUN_ID,
          extra: { runId: FIXTURE_RUN_ID, operation: "submit", reason: "turn-blocked" },
        },
      ]);
      expect(JSON.stringify(activityLog.events)).not.toContain("SECRET-NEXT-TASK");

      revert.messages = [];
      await expect(port.revertTurn?.(FIXTURE_RUN_ID, "restore")).resolves.toMatchObject({
        ok: true,
        fileCount: 1,
      });
      expect(revert.requests.at(-1)).toEqual({
        method: "DELETE",
        path: "/api/session/ses_tool/revert",
      });
      await expect(port.submitTask(FIXTURE_RUN_ID, "the next task")).resolves.toBe(true);
      expect(parsedBodies(promptBodies)).toEqual([turnPrompt({ text: "the next task" })]);
    } finally {
      await fixture.stop();
    }
  });

  it("refuses to undo a settled turn whose files changed after it settled", async () => {
    const { control, revert } = revertControl();
    const fixture = await startBridgeFixture(revertFacade, undefined, control);
    try {
      const port = fixture.runtime.runPort;
      const workspaceRoot = fixture.preparation.env.KEIKO_CODING_WORKSPACE_ROOT ?? "";
      writeFileSync(join(workspaceRoot, "a.txt"), "as the turn left it\n");
      revert.messages = TURN;
      await port.waitForTerminal(FIXTURE_RUN_ID, AbortSignal.abort());
      // Healthy control: while the file is as the turn left it, undo and restore both apply.
      await expect(
        port.revertTurn?.(FIXTURE_RUN_ID, "undo", undefined, CHOSEN),
      ).resolves.toMatchObject({ ok: true });
      revert.messages = [];
      await expect(port.revertTurn?.(FIXTURE_RUN_ID, "restore")).resolves.toMatchObject({
        ok: true,
      });
      revert.messages = TURN;
      revert.requests.length = 0;
      writeFileSync(join(workspaceRoot, "a.txt"), "a human edit after the turn\n");
      await expect(port.revertTurn?.(FIXTURE_RUN_ID, "undo", undefined, CHOSEN)).resolves.toEqual({
        ok: false,
        reason: "workspace-changed",
      });
      expect(revert.requests.map(({ path }) => path)).not.toContain(
        "/api/session/ses_tool/revert/stage",
      );
    } finally {
      await fixture.stop();
    }
  });

  it("does not stop a turn in flight whose changed files none of its own native edits wrote", async () => {
    const { control, revert } = revertControl();
    const runControl = control.runControl;
    if (runControl === undefined) throw new Error("expected run control");
    const fixture = await startBridgeFixture(revertFacade, undefined, control);
    try {
      const port = fixture.runtime.runPort;
      runControl.statusResponses.splice(0, runControl.statusResponses.length, { ses_tool: {} }, {});
      revert.messages = TURN;
      // Nothing proves who changed the file while the turn runs: the undo is refused, unstopped.
      await expect(port.revertTurn?.(FIXTURE_RUN_ID, "undo", undefined, CHOSEN)).resolves.toEqual({
        ok: false,
        reason: "workspace-changed",
      });
      expect(runControl.abortSessions).toEqual([]);
      expect(revert.requests.map(({ path }) => path)).not.toContain(
        "/api/session/ses_tool/revert/stage",
      );
    } finally {
      await fixture.stop();
    }
  });
  describe("shared native checkout", () => {
    type RevertAction = "undo" | "restore";
    type BridgeFixture = Awaited<ReturnType<typeof startBridgeFixture>>;
    type BeforeWrite = (action: RevertAction) => void | Promise<void>;
    const PEER = "run-4682";
    const PEER_CAPABILITY = "p".repeat(43);
    const CONFLICT_PATH = "a.txt";
    const DISJOINT_PATH = "disjoint-peer.txt";
    const BEFORE_TURN = "synthetic bytes before the turn\n";
    const AFTER_TURN = "synthetic bytes after the turn\n";
    const PEER_BYTES = "synthetic bytes written by the peer\n";

    function applyRevert(
      fixture: BridgeFixture,
      action: RevertAction,
    ): ReturnType<NonNullable<OpenCodeRuntimeComposition["runPort"]["revertTurn"]>> {
      const revert = fixture.runtime.runPort.revertTurn;
      if (revert === undefined) throw new Error("expected native Undo and Restore");
      return action === "undo"
        ? revert(fixture.preparation.runId, action, undefined, [CONFLICT_PATH])
        : revert(fixture.preparation.runId, action);
    }

    async function nativePolicy(
      fixture: BridgeFixture,
      permission: "edit" | "shell",
      resource: string,
      callId: string,
    ): Promise<{ readonly effect?: unknown; readonly message?: unknown }> {
      const { runId } = fixture.preparation;
      const capability = runId === PEER ? PEER_CAPABILITY : TOOL_CAPABILITY;
      const decision = await fixture.runtime.toolBridge.handle({
        method: "POST",
        headers: new Headers({ authorization: `Bearer ${capability}` }),
        body: JSON.stringify({
          action: "native-policy",
          runId,
          sessionID: "ses_tool",
          permission,
          resources: [resource],
          shellLines: [resource],
          configured: "allow",
          source: { type: "tool", messageID: "msg_peer", id: callId },
        }),
      });
      expect(decision.status).toBe(200);
      return JSON.parse(decision.body) as { readonly effect?: unknown; readonly message?: unknown };
    }

    interface SharedCheckoutFixture {
      readonly owner: BridgeFixture;
      readonly peer: BridgeFixture;
      readonly root: string;
      readonly revertRequests: NonNullable<
        NonNullable<StartBridgeControl["runControl"]>["revert"]
      >["requests"];
      readonly activityLog: ReturnType<typeof createBufferedServerLogSink>;
      beforeWrite(callback: BeforeWrite): void;
    }

    async function withSharedCheckout(
      action: RevertAction,
      test: (fixture: SharedCheckoutFixture) => Promise<void>,
    ): Promise<void> {
      const root = realpathSync(tempDir("keiko-shared-native-checkout-"));
      execFileSync("git", ["init", "--quiet", root]);
      const target = join(root, CONFLICT_PATH);
      writeFileSync(target, AFTER_TURN);
      let beforeWrite: BeforeWrite | undefined;
      const { control, revert, activityLog } = revertControl("native", async (operation) => {
        await beforeWrite?.(operation);
        if (operation === "undo" && action === "restore") rmSync(target);
        else writeFileSync(target, operation === "undo" ? BEFORE_TURN : AFTER_TURN);
      });
      if (action === "restore") {
        // The native producer proves that an added file must be absent after Undo.
        const added = CHANGED.map((entry) => ({ ...entry, status: "added", deletions: 0 }));
        revert.diff = added;
        revert.staged = { messageID: "msg_turn_user", files: added };
      }
      const facade: CodingToolFacade = {
        ...revertFacade,
        nativeEffect: { admit: () => ({ ok: true, charge: "charged" }) },
      };
      const owner = await startBridgeFixture(facade, undefined, {
        ...control,
        workspaceRoot: root,
        mode: "autonomous-delivery",
      });
      let peer: BridgeFixture | undefined;
      try {
        revert.messages = TURN;
        await owner.runtime.runPort.waitForTerminal(FIXTURE_RUN_ID, AbortSignal.abort());
        if (action === "restore") {
          await expect(applyRevert(owner, "undo")).resolves.toMatchObject({ ok: true });
          revert.messages = [];
        }
        peer = await startBridgeFixture(facade, undefined, {
          runId: PEER,
          workspaceRoot: root,
          mode: "autonomous-delivery",
          readToolProfile: () => "native",
          toolFacadeCapability: PEER_CAPABILITY,
          activityLog,
        });
        expect(peer.preparation.runId).not.toBe(owner.preparation.runId);
        for (const fixture of [owner, peer])
          expect(fixture.preparation.env.KEIKO_CODING_WORKSPACE_ROOT).toBe(root);
        revert.requests.length = 0;
        await test({
          owner,
          peer,
          root,
          activityLog,
          revertRequests: revert.requests,
          beforeWrite: (callback): void => {
            beforeWrite = callback;
          },
        });
      } finally {
        try {
          await peer?.stop();
        } finally {
          await owner.stop();
        }
      }
    }

    function expectBodyFreeEvidence(log: SharedCheckoutFixture["activityLog"], root: string): void {
      const evidence = JSON.stringify(log.events);
      for (const content of [root, CONFLICT_PATH, DISJOINT_PATH, PEER_BYTES, "SECRET-PATCH"])
        expect(evidence).not.toContain(content.trim());
    }

    it.each(["undo", "restore"] as const)(
      "refuses %s while a conflicting ordinary peer edit is admitted on a shared native checkout",
      (action) =>
        withSharedCheckout(action, async ({ owner, peer, root, revertRequests, activityLog }) => {
          const target = join(root, CONFLICT_PATH);
          const startingBytes = existsSync(target) ? readFileSync(target, "utf8") : undefined;
          await expect(
            nativePolicy(peer, "edit", CONFLICT_PATH, "call_overlap"),
          ).resolves.toMatchObject({
            effect: "allow",
          });
          await expect(
            nativePolicy(peer, "edit", DISJOINT_PATH, "call_disjoint"),
          ).resolves.toMatchObject({
            effect: "allow",
          });
          await expect(applyRevert(owner, action)).resolves.toEqual({
            ok: false,
            reason: "workspace-changed",
          });
          expect(revertRequests.every(({ method }) => method === "GET")).toBe(true);
          expect(existsSync(target) ? readFileSync(target, "utf8") : undefined).toBe(startingBytes);
          const refused = activityLog.events.find(
            ({ op, correlationId }) =>
              op === "coding-runtime.revert.refused" && correlationId === FIXTURE_RUN_ID,
          );
          expect(refused?.extra).toMatchObject({
            runId: FIXTURE_RUN_ID,
            reason: "workspace-changed",
          });
          expectBodyFreeEvidence(activityLog, root);
          await expect(peer.runtime.manager.hold?.(PEER)).resolves.toMatchObject({
            status: "held",
          });
          await expect(applyRevert(owner, action)).resolves.toMatchObject({
            reason: "workspace-changed",
          });
          await peer.stop();
          await expect(applyRevert(owner, action)).resolves.toMatchObject({ ok: true });
        }),
    );

    function pauseNativeWrite(
      fixture: SharedCheckoutFixture,
      action: RevertAction,
    ): {
      readonly entered: Promise<undefined>;
      readonly pending: ReturnType<typeof applyRevert>;
      readonly finish: () => void;
    } {
      const enteredWrite = deferred<undefined>();
      const continueWrite = deferred<undefined>();
      fixture.beforeWrite(async () => {
        enteredWrite.resolve(undefined);
        await continueWrite.promise;
      });
      const pending = applyRevert(fixture.owner, action);
      return {
        entered: enteredWrite.promise,
        pending,
        finish: (): void => {
          continueWrite.resolve(undefined);
        },
      };
    }

    it.each(["undo", "restore"] as const)(
      "refuses an ordinary peer edit after %s checks its files on a shared native checkout",
      (action) =>
        withSharedCheckout(action, async (fixture) => {
          const { peer, root, activityLog } = fixture;
          const path = join(root, CONFLICT_PATH);
          const write = pauseNativeWrite(fixture, action);
          let decision: Awaited<ReturnType<typeof nativePolicy>>;
          try {
            await Promise.race([
              write.entered,
              write.pending.then(() => {
                throw new Error("the native write had already returned");
              }),
            ]);
            decision = await nativePolicy(peer, "edit", CONFLICT_PATH, "call_during_revert");
            if (decision.effect === "allow") writeFileSync(path, PEER_BYTES);
          } finally {
            write.finish();
            await write.pending;
          }
          await expect(write.pending).resolves.toMatchObject({ ok: true });
          const expected = action === "undo" ? BEFORE_TURN : AFTER_TURN;
          expect(readFileSync(path, "utf8")).toBe(
            decision.effect === "allow" ? PEER_BYTES : expected,
          );
          expect(decision.effect).toBe("deny");
          expect(decision.message).toMatch(/RUN_ACTIVE/u);
          const refused = activityLog.events.find(
            ({ op, correlationId }) =>
              op === "coding-runtime.native-policy.decided" && correlationId === PEER,
          );
          expect(refused?.extra).toMatchObject({ permission: "edit", outcome: "workspace-busy" });
          expectBodyFreeEvidence(activityLog, root);
        }),
    );

    it("keeps disjoint peer edits intact when undo writes on a shared native checkout", () =>
      withSharedCheckout("undo", async ({ owner, peer, root, activityLog }) => {
        const path = join(root, DISJOINT_PATH);
        await expect(
          nativePolicy(peer, "edit", DISJOINT_PATH, "call_disjoint"),
        ).resolves.toMatchObject({
          effect: "allow",
        });
        await expect(
          nativePolicy(owner, "edit", "owner-disjoint.txt", "call_owner_edit"),
        ).resolves.toMatchObject({
          effect: "allow",
        });
        writeFileSync(path, PEER_BYTES);
        await expect(applyRevert(owner, "undo")).resolves.toMatchObject({ ok: true });
        expect(readFileSync(path, "utf8")).toBe(PEER_BYTES);
        expect(readFileSync(join(root, CONFLICT_PATH), "utf8")).toBe(BEFORE_TURN);
        expectBodyFreeEvidence(activityLog, root);
      }));

    it("honors a peer shell reservation on a shared native checkout", () =>
      withSharedCheckout("undo", async ({ owner, peer, revertRequests }) => {
        await expect(
          nativePolicy(peer, "shell", `touch ${DISJOINT_PATH}`, "call_shell"),
        ).resolves.toMatchObject({
          effect: "allow",
        });
        await expect(applyRevert(owner, "undo")).resolves.toEqual({
          ok: false,
          reason: "workspace-changed",
        });
        expect(revertRequests.every(({ method }) => method === "GET")).toBe(true);
      }));
  });
});

// S07 (ADR-0137 D10): the messages sent into the running turn that the runtime has not taken yet.
describe("pending messages on the run port (S07)", () => {
  const facadeStub: CodingToolFacade = {
    execute: () => Promise.resolve({ status: "observed", evidence: [] }),
  };
  const SECRET = "PRIVATE-OPERATOR-TEXT";

  async function inboxFixture(profile: "native" | "direct" | "code-mode" = "native"): Promise<{
    readonly fixture: Awaited<ReturnType<typeof startBridgeFixture>>;
    readonly port: OpenCodeRuntimeComposition["runPort"];
    readonly promptBodies: string[];
    readonly inbox: NonNullable<NonNullable<StartBridgeControl["runControl"]>["inbox"]>;
    readonly runControl: NonNullable<StartBridgeControl["runControl"]>;
    /** The session history the fixture answers; a test completes the turn by replacing `value`. */
    readonly history: { value: readonly Readonly<Record<string, unknown>>[] };
    readonly activityLog: ReturnType<typeof createBufferedServerLogSink>;
  }> {
    const workspace = realpathSync(tempDir("keiko-inbox-workspace-"));
    const promptBodies: string[] = [];
    const activityLog = createBufferedServerLogSink();
    const inbox = {
      requests: [],
      runtimeOwned: [],
      withdrawn: new Set<string>(),
      promoted: new Set<string>(),
      delivered: new Set<string>(),
    };
    const history = { value: completedTurnHistory().slice(0, 1) };
    const runControl = {
      promptBodies,
      abortSessions: [],
      statusResponses: [{}, { ses_tool: { type: "busy" } }] as unknown[],
      inbox,
    };
    const fixture = await startBridgeFixture(facadeStub, undefined, {
      activityLog,
      workspaceRoot: workspace,
      readToolProfile: () => profile,
      runControl,
      historyResponseFactory: () => Promise.resolve(v2Envelope(history.value.slice().reverse())),
    });
    return {
      fixture,
      port: fixture.runtime.runPort,
      promptBodies,
      inbox,
      runControl,
      history,
      activityLog,
    };
  }

  /**
   * Interrupts the turn in flight the way the settlement tests do: the runtime has been asked to stop,
   * and the turn ends once its history shows it complete and the session reports quiet.
   */
  async function interrupt(
    fixtureState: Awaited<ReturnType<typeof inboxFixture>>,
  ): Promise<boolean> {
    const { port, runControl, history } = fixtureState;
    const terminal = port.waitForTerminal(FIXTURE_RUN_ID, AbortSignal.timeout(5_000));
    await new Promise<void>((resolve) => setImmediate(resolve));
    const aborting = port.abortTask(FIXTURE_RUN_ID);
    await new Promise<void>((resolve) => setImmediate(resolve));
    history.value = completedTurnHistory();
    runControl.statusResponses.push({});
    const stopped = await aborting;
    await terminal;
    return stopped;
  }

  async function deliver(
    port: OpenCodeRuntimeComposition["runPort"],
    requestId: string,
    text: string,
    delivery: "queue" | "steer",
  ): Promise<void> {
    const admitted = port.admitPromptInputs?.(FIXTURE_RUN_ID, { delivery, requestId });
    if (admitted?.ok !== true) throw new Error("expected the delivery to be admitted");
    await expect(port.deliverPrompt?.(FIXTURE_RUN_ID, text, admitted.inputs)).resolves.toBe(true);
  }

  const idOf = (body: string | undefined): string =>
    (JSON.parse(body ?? "{}") as { id?: string }).id ?? "";

  const inboxLines = (log: ReturnType<typeof createBufferedServerLogSink>): unknown[] =>
    log.events
      .filter((event) => event.op === "coding-runtime.inbox.action")
      .map((event) => {
        const { completeness: _completeness, loss: _loss, ...extra } = event.extra ?? {};
        return extra;
      });

  // #4698 lab audit: a delivery can start a turn when the turn it joins just ended, so Stop waits
  // for it like for a prompt.
  it("lets Stop wait for a delivery still being sent before it interrupts", async () => {
    const { fixture, port, runControl } = await inboxFixture();
    const gate = heldAnswer(runControl.abortSessions);
    try {
      await expect(port.submitTask(FIXTURE_RUN_ID, "first task")).resolves.toBe(true);
      runControl.holdPromptAnswer = gate.hold;
      const admittedDelivery = port.admitPromptInputs?.(FIXTURE_RUN_ID, {
        delivery: "queue",
        requestId: "req-held",
      });
      if (admittedDelivery?.ok !== true) throw new Error("expected the delivery to be admitted");
      const delivered = port.deliverPrompt?.(FIXTURE_RUN_ID, "later", admittedDelivery.inputs);
      await vi.waitFor(() => {
        expect(runControl.promptBodies).toHaveLength(2);
      });
      const stopping = fixture.runtime.manager.stop(FIXTURE_RUN_ID);
      await new Promise<void>((resolve) => setImmediate(resolve));
      gate.answer();
      await delivered;
      await expect(stopping).resolves.toMatchObject({ ok: true });
      expect(gate.abortsAtAnswer).toEqual([0]);
      expect(runControl.abortSessions.length).toBeGreaterThan(0);
    } finally {
      await fixture.stop();
    }
  });

  it("lists the delivered messages with the operator's own preview, steered before queued", async () => {
    const { fixture, port, promptBodies, inbox, activityLog } = await inboxFixture();
    try {
      await expect(port.submitTask(FIXTURE_RUN_ID, "first task")).resolves.toBe(true);
      await deliver(port, "req-queued", `  ${SECRET}\n  later  `, "queue");
      await deliver(port, "req-steered", "use the new logger", "steer");
      // The runtime queued something of its own: it is not the operator's and is never listed.
      inbox.runtimeOwned.push({
        id: "msg_runtime_owned",
        sessionID: "ses_tool",
        time: { created: 1 },
        type: "synthetic",
        payload: { text: "RUNTIME-OWNED-TEXT" },
        delivery: "steer",
      });

      const items = await port.listInbox?.(FIXTURE_RUN_ID, "corr-0123456789");

      expect(items).toEqual([
        { itemId: idOf(promptBodies[2]), delivery: "steer", preview: "use the new logger" },
        { itemId: idOf(promptBodies[1]), delivery: "queue", preview: `${SECRET} later` },
      ]);
      expect(inbox.requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
        "GET /api/session/ses_tool/inbox",
      ]);
      expect(inboxLines(activityLog)).toEqual([
        {
          runId: FIXTURE_RUN_ID,
          action: "list",
          outcome: "listed",
          itemCount: 2,
          ignoredCount: 1,
        },
      ]);
      expect(JSON.stringify(activityLog.events)).not.toMatch(
        /PRIVATE-OPERATOR-TEXT|RUNTIME-OWNED-TEXT|use the new logger|msg_/u,
      );
    } finally {
      await fixture.stop();
    }
  });

  it("offers nothing while no turn is in flight and on a profile that takes no delivery", async () => {
    const idle = await inboxFixture();
    const mapped = await inboxFixture("direct");
    try {
      await expect(idle.port.listInbox?.(FIXTURE_RUN_ID)).resolves.toBeUndefined();
      await expect(mapped.port.submitTask(FIXTURE_RUN_ID, "first task")).resolves.toBe(true);
      await expect(mapped.port.listInbox?.(FIXTURE_RUN_ID)).resolves.toBeUndefined();

      expect(idle.inbox.requests).toEqual([]);
      expect(mapped.inbox.requests).toEqual([]);
      expect(inboxLines(idle.activityLog)).toEqual([
        { runId: FIXTURE_RUN_ID, action: "list", outcome: "turn-not-running" },
      ]);
      expect(inboxLines(mapped.activityLog)).toEqual([
        { runId: FIXTURE_RUN_ID, action: "list", outcome: "unsupported" },
      ]);
    } finally {
      // The unsupported-inbox assertion holds a turn open. Let the fake runtime settle that turn.
      mapped.history.value = completedTurnHistory();
      mapped.runControl.statusResponses.push({});
      await idle.fixture.stop();
      await mapped.fixture.stop();
    }
  });

  it("withdraws a queued message from the runtime, and lists and withdraws it no more", async () => {
    const { fixture, port, promptBodies, inbox, activityLog } = await inboxFixture();
    try {
      await port.submitTask(FIXTURE_RUN_ID, "first task");
      await deliver(port, "req-1", "first queued", "queue");
      await deliver(port, "req-2", "second queued", "queue");
      const [first, second] = [idOf(promptBodies[1]), idOf(promptBodies[2])];

      await expect(
        port.actOnInbox?.(FIXTURE_RUN_ID, { action: "cancel", itemId: first }, "corr-0123456789"),
      ).resolves.toEqual({ ok: true, outcome: "cancelled" });

      expect(inbox.withdrawn).toEqual(new Set([first]));
      expect((await port.listInbox?.(FIXTURE_RUN_ID))?.map((item) => item.itemId)).toEqual([
        second,
      ]);
      await expect(
        port.actOnInbox?.(FIXTURE_RUN_ID, { action: "cancel", itemId: first }),
      ).resolves.toEqual({ ok: true, outcome: "already-cancelled" });
      expect(inbox.requests.filter(({ method }) => method === "DELETE")).toHaveLength(1);
      expect(inboxLines(activityLog)).toMatchObject([
        { action: "cancel", outcome: "cancelled" },
        { action: "list", outcome: "listed", itemCount: 1 },
        { action: "cancel", outcome: "already-cancelled" },
      ]);
    } finally {
      await fixture.stop();
    }
  });

  it("promotes a queued message with the closed steer body and lists it as sent now", async () => {
    const { fixture, port, promptBodies, inbox } = await inboxFixture();
    try {
      await port.submitTask(FIXTURE_RUN_ID, "first task");
      await deliver(port, "req-1", "queued", "queue");
      const queued = idOf(promptBodies[1]);

      await expect(
        port.actOnInbox?.(FIXTURE_RUN_ID, { action: "promote", itemId: queued }),
      ).resolves.toEqual({ ok: true, outcome: "promoted" });

      const patch = inbox.requests.find(({ method }) => method === "PATCH");
      expect(patch).toEqual({
        method: "PATCH",
        path: `/api/session/ses_tool/inbox/${queued}`,
        body: JSON.stringify({ delivery: "steer" }),
      });
      await expect(port.listInbox?.(FIXTURE_RUN_ID)).resolves.toEqual([
        { itemId: queued, delivery: "steer", preview: "queued" },
      ]);
    } finally {
      await fixture.stop();
    }
  });

  it("says a message the turn already took was delivered and changes nothing", async () => {
    const { fixture, port, promptBodies, inbox } = await inboxFixture();
    try {
      await port.submitTask(FIXTURE_RUN_ID, "first task");
      await deliver(port, "req-1", "steered", "steer");
      const steered = idOf(promptBodies[1]);
      inbox.delivered.add(steered);

      await expect(
        port.actOnInbox?.(FIXTURE_RUN_ID, { action: "cancel", itemId: steered }),
      ).resolves.toEqual({ ok: true, outcome: "already-delivered" });
      await expect(
        port.actOnInbox?.(FIXTURE_RUN_ID, { action: "promote", itemId: steered }),
      ).resolves.toEqual({ ok: true, outcome: "already-delivered" });

      expect(inbox.requests.map(({ method }) => method)).toEqual(["GET", "GET"]);
    } finally {
      await fixture.stop();
    }
  });

  it("refuses an id Keiko did not mint for the run, even one the runtime itself lists", async () => {
    const { fixture, port, inbox } = await inboxFixture();
    try {
      await port.submitTask(FIXTURE_RUN_ID, "first task");
      inbox.runtimeOwned.push({
        id: "msg_runtime_owned",
        sessionID: "ses_tool",
        time: { created: 1 },
        type: "user",
        payload: { text: "typed in another client" },
        delivery: "queue",
      });

      for (const action of ["cancel", "promote"] as const) {
        await expect(
          port.actOnInbox?.(FIXTURE_RUN_ID, { action, itemId: "msg_runtime_owned" }),
        ).resolves.toEqual({ ok: false, reason: "unknown-item" });
      }

      expect(inbox.requests).toEqual([]);
      expect(inbox.withdrawn.size).toBe(0);
    } finally {
      await fixture.stop();
    }
  });

  it("withdraws every pending message when the turn is interrupted, so none leaks into the next turn", async () => {
    const state = await inboxFixture();
    const { fixture, port, promptBodies, inbox, runControl, activityLog } = state;
    try {
      await port.submitTask(FIXTURE_RUN_ID, "first task");
      await deliver(port, "req-1", "queued one", "queue");
      await deliver(port, "req-2", "steered two", "steer");
      const pending = [idOf(promptBodies[1]), idOf(promptBodies[2])];

      await expect(interrupt(state)).resolves.toBe(true);

      expect(runControl.abortSessions).toEqual(["ses_tool"]);
      expect(inbox.withdrawn).toEqual(new Set(pending));
      expect(inboxLines(activityLog)).toEqual([
        { runId: FIXTURE_RUN_ID, action: "withdraw", outcome: "withdrawn", itemCount: 2 },
      ]);
    } finally {
      await fixture.stop();
    }
  });

  it("settles an interrupt whose withdrawal failed: the failure is evidence, not a failed stop", async () => {
    const state = await inboxFixture();
    const { fixture, port, promptBodies, inbox, activityLog } = state;
    try {
      await port.submitTask(FIXTURE_RUN_ID, "first task");
      await deliver(port, "req-1", "queued one", "queue");
      inbox.respond = (): Response => new Response("", { status: 503 });

      await expect(interrupt(state)).resolves.toBe(true);

      expect(promptBodies).toHaveLength(2);
      expect(inboxLines(activityLog)).toMatchObject([{ action: "withdraw", outcome: "failed" }]);
    } finally {
      await fixture.stop();
    }
  });
});

// ADR-0137 D10: a message that joins the running turn and the workspace files a prompt references.
describe("prompt inputs on the run port (ADR-0137 D10)", () => {
  const facadeStub: CodingToolFacade = {
    execute: () => Promise.resolve({ status: "observed", evidence: [] }),
  };

  async function inputsFixture(
    profile: "native" | "direct" | "code-mode" = "native",
    media?: StartBridgeControl["media"],
  ): Promise<{
    readonly fixture: Awaited<ReturnType<typeof startBridgeFixture>>;
    readonly port: OpenCodeRuntimeComposition["runPort"];
    readonly workspace: string;
    readonly promptBodies: string[];
    readonly activityLog: ReturnType<typeof createBufferedServerLogSink>;
    readonly diagnostics: Parameters<ServerDiagnosticSink["record"]>[0][];
  }> {
    const workspace = realpathSync(tempDir("keiko-prompt-inputs-workspace-"));
    writeFileSync(join(workspace, "notes.md"), "NOTES-CANARY\n");
    writeFileSync(join(workspace, ".env"), "TOKEN=SENSITIVE-CANARY\n");
    const promptBodies: string[] = [];
    const diagnostics: Parameters<ServerDiagnosticSink["record"]>[0][] = [];
    const activityLog = createBufferedServerLogSink();
    const fixture = await startBridgeFixture(facadeStub, undefined, {
      activityLog,
      workspaceRoot: workspace,
      readToolProfile: () => profile,
      diagnostics: { record: (record): void => void diagnostics.push(record) },
      runControl: { promptBodies, abortSessions: [], statusResponses: [{}] },
      ...(media === undefined ? {} : { media }),
    });
    return {
      fixture,
      port: fixture.runtime.runPort,
      workspace,
      promptBodies,
      activityLog,
      diagnostics,
    };
  }

  const settle = (port: OpenCodeRuntimeComposition["runPort"]): Promise<boolean> =>
    port.waitForTerminal(FIXTURE_RUN_ID, AbortSignal.abort());

  const inputLines = (log: ReturnType<typeof createBufferedServerLogSink>): unknown[] =>
    log.events
      .filter((event) => event.op === "coding-runtime.prompt-inputs.settled")
      .map((event) => event.extra);

  it("offers delivery, references and slash commands on the native service only", async () => {
    for (const [profile, expected] of [
      ["native", { delivery: true, references: true, commands: true, mentions: true }],
      ["direct", { delivery: false, references: false, commands: false, mentions: false }],
      ["code-mode", { delivery: false, references: false, commands: false, mentions: false }],
    ] as const) {
      const { fixture, port } = await inputsFixture(profile);
      try {
        expect(port.promptInputs).toEqual(expected);
      } finally {
        await fixture.stop();
      }
    }
  });

  // #3906 AC1: the run's own launch geometry decides which media its prompt may attach.
  it("attaches an image only when the run's model declares image input", async () => {
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from("IMAGE-CANARY"),
    ]);
    for (const [media, expected] of [
      [{ imageInput: true }, "admitted"],
      [undefined, "reference-media-unsupported"],
    ] as const) {
      const { fixture, port, workspace } = await inputsFixture("native", media);
      writeFileSync(join(workspace, "screen.png"), png);
      try {
        const admitted = port.admitPromptInputs?.(FIXTURE_RUN_ID, {
          references: [{ path: "screen.png" }],
        });
        if (expected === "admitted") {
          expect(admitted).toMatchObject({
            ok: true,
            inputs: {
              files: [{ uri: openCodeV2PromptFileData(png, "image/png"), name: "screen.png" }],
              fileBytes: png.length,
            },
          });
        } else {
          expect(admitted).toEqual({ ok: false, reason: expected });
        }
      } finally {
        await fixture.stop();
      }
    }
  });

  it("delivers a steering message to the session of the turn in flight without arming another", async () => {
    const { fixture, port, promptBodies, activityLog } = await inputsFixture();
    try {
      await expect(port.submitTask(FIXTURE_RUN_ID, "first task")).resolves.toBe(true);
      const admitted = port.admitPromptInputs?.(FIXTURE_RUN_ID, {
        delivery: "steer",
        references: [{ path: "notes.md" }],
      });
      if (admitted?.ok !== true) throw new Error("expected the delivery to be admitted");

      await expect(
        port.deliverPrompt?.(FIXTURE_RUN_ID, "also read @notes.md", admitted.inputs),
      ).resolves.toBe(true);

      // Both inputs carry the producer's supported message id (ADR-0137 D10), which is what makes a
      // resend of either one the same input; only the delivery names how it joins the turn.
      expect(promptBodies).toHaveLength(2);
      expect(JSON.parse(promptBodies[0] ?? "null")).toEqual(turnPrompt({ text: "first task" }));
      expect(JSON.parse(promptBodies[1] ?? "null")).toEqual({
        text: "also read @notes.md",
        id: expect.stringMatching(NATIVE_MESSAGE_ID) as unknown,
        files: [{ uri: openCodeV2PromptFileData(Buffer.from("NOTES-CANARY\n")), name: "notes.md" }],
        delivery: "steer",
      });
      expect(inputLines(activityLog)).toMatchObject([
        {
          runId: FIXTURE_RUN_ID,
          outcome: "accepted",
          delivery: "steer",
          referenceCount: 1,
          attachedBytes: "NOTES-CANARY\n".length,
          inputBinding: "bound",
        },
      ]);
      // The turn the message joined is still the one in flight: a second turn cannot be armed,
      // and settling it is the first turn's own settlement.
      await expect(port.submitTask(FIXTURE_RUN_ID, "second turn")).resolves.toBe(false);
      await expect(settle(port)).resolves.toBe(false);
      expect(JSON.stringify(inputLines(activityLog))).not.toMatch(
        /NOTES-CANARY|notes\.md|also read/u,
      );
    } finally {
      await fixture.stop();
    }
  });

  it("queues a message behind the turn in flight with the closed delivery and nothing else", async () => {
    const { fixture, port, promptBodies } = await inputsFixture();
    try {
      await expect(port.submitTask(FIXTURE_RUN_ID, "first task")).resolves.toBe(true);
      const admitted = port.admitPromptInputs?.(FIXTURE_RUN_ID, { delivery: "queue" });
      if (admitted?.ok !== true) throw new Error("expected the delivery to be admitted");
      await expect(
        port.deliverPrompt?.(FIXTURE_RUN_ID, "after this turn", admitted.inputs),
      ).resolves.toBe(true);
      expect(JSON.parse(promptBodies[1] ?? "null")).toEqual({
        text: "after this turn",
        id: expect.stringMatching(NATIVE_MESSAGE_ID) as unknown,
        delivery: "queue",
      });
    } finally {
      await fixture.stop();
    }
  });

  it("refuses a delivery when no turn is in flight, recording a closed reason and sending nothing", async () => {
    const { fixture, port, promptBodies, activityLog } = await inputsFixture();
    try {
      expect(port.admitPromptInputs?.(FIXTURE_RUN_ID, { delivery: "steer" })).toEqual({
        ok: false,
        reason: "turn-not-running",
      });
      await expect(port.submitTask(FIXTURE_RUN_ID, "first task")).resolves.toBe(true);
      await settle(port);
      expect(port.admitPromptInputs?.(FIXTURE_RUN_ID, { delivery: "queue" })).toEqual({
        ok: false,
        reason: "turn-not-running",
      });
      expect(port.admitPromptInputs?.("unknown-run", { delivery: "queue" })).toEqual({
        ok: false,
        reason: "run-unavailable",
      });
      expect(parsedBodies(promptBodies)).toEqual([turnPrompt({ text: "first task" })]);
      expect(inputLines(activityLog)).toMatchObject([
        { outcome: "refused", delivery: "steer", reason: "turn-not-running" },
        { outcome: "refused", delivery: "queue", reason: "turn-not-running" },
        { outcome: "refused", delivery: "queue", reason: "run-unavailable" },
      ]);
    } finally {
      await fixture.stop();
    }
  });

  // ADR-0137 D10 (C02): the runtime's slash commands. The run port lists them, confirms a turn's command
  // against the listing, and posts the turn as `session.command` instead of a prompt.
  describe("slash commands on the run port (C02)", () => {
    const facadeStub: CodingToolFacade = {
      execute: () => Promise.resolve({ status: "observed", evidence: [] }),
    };
    const LISTING = [
      { name: "init", description: "guided AGENTS.md setup" },
      { name: "review", description: "review changes [commit|branch|pr], defaults to uncommitted" },
    ];

    async function commandsFixture(
      profile: "native" | "direct" | "code-mode" = "native",
      listing: unknown[] = LISTING,
    ): Promise<{
      readonly fixture: Awaited<ReturnType<typeof startBridgeFixture>>;
      readonly port: OpenCodeRuntimeComposition["runPort"];
      readonly workspace: string;
      readonly promptBodies: string[];
      readonly commands: NonNullable<NonNullable<StartBridgeControl["runControl"]>["commands"]>;
      readonly activityLog: ReturnType<typeof createBufferedServerLogSink>;
      readonly diagnostics: Parameters<ServerDiagnosticSink["record"]>[0][];
      readonly abortSessions: string[];
    }> {
      const workspace = realpathSync(tempDir("keiko-commands-workspace-"));
      const abortSessions: string[] = [];
      writeFileSync(join(workspace, "notes.md"), "NOTES-CANARY\n");
      const promptBodies: string[] = [];
      const diagnostics: Parameters<ServerDiagnosticSink["record"]>[0][] = [];
      const activityLog = createBufferedServerLogSink();
      const commands = { requests: [], listing };
      const fixture = await startBridgeFixture(facadeStub, undefined, {
        activityLog,
        workspaceRoot: workspace,
        readToolProfile: () => profile,
        diagnostics: { record: (record): void => void diagnostics.push(record) },
        runControl: { promptBodies, abortSessions, statusResponses: [{}], commands },
      });
      return {
        fixture,
        port: fixture.runtime.runPort,
        workspace,
        promptBodies,
        commands,
        activityLog,
        diagnostics,
        abortSessions,
      };
    }

    const lines = (log: ReturnType<typeof createBufferedServerLogSink>, op: string): unknown[] =>
      log.events.filter((event) => event.op === op).map((event) => event.extra);

    const admitted = (
      port: OpenCodeRuntimeComposition["runPort"],
      extra: Record<string, unknown> = {},
    ): AdmittedPromptInputs => {
      const inputs = port.admitPromptInputs?.(FIXTURE_RUN_ID, {
        command: { name: "review", argumentBytes: 4 },
        ...extra,
      });
      if (inputs?.ok !== true) throw new Error("expected the command inputs to be admitted");
      return inputs.inputs;
    };

    it("lists the commands the runtime reports and records the counts alone", async () => {
      const { fixture, port, commands, activityLog } = await commandsFixture();
      try {
        await expect(port.listCommands?.(FIXTURE_RUN_ID, "corr-0123456789")).resolves.toEqual(
          LISTING,
        );

        expect(commands.requests).toEqual([{ method: "GET", path: "/api/command" }]);
        expect(lines(activityLog, "coding-runtime.commands.listed")).toMatchObject([
          { runId: FIXTURE_RUN_ID, outcome: "listed", commandCount: 2, skippedCount: 0 },
        ]);
        expect(JSON.stringify(activityLog.events)).not.toMatch(/AGENTS\.md|uncommitted/u);
      } finally {
        await fixture.stop();
      }
    });

    it("confirms a turn's command against the listing before anything is reserved or sent", async () => {
      const { fixture, port, commands, promptBodies, activityLog } = await commandsFixture();
      try {
        const inputs = admitted(port);
        await expect(port.admitCommand?.(FIXTURE_RUN_ID, inputs)).resolves.toEqual({
          ok: true,
          inputs,
        });
        const unknown = admitted(port, { command: { name: "nope", argumentBytes: 0 } });
        await expect(port.admitCommand?.(FIXTURE_RUN_ID, unknown)).resolves.toEqual({
          ok: false,
          reason: "command-unknown",
        });

        expect(commands.requests.map(({ path }) => path)).toEqual(["/api/command", "/api/command"]);
        expect(promptBodies).toEqual([]);
        expect(lines(activityLog, "coding-runtime.prompt-inputs.settled")).toMatchObject([
          { outcome: "refused", reason: "command-unknown", command: "other" },
        ]);
        expect(JSON.stringify(activityLog.events)).not.toContain("nope");
      } finally {
        await fixture.stop();
      }
    });

    it("posts the turn as the session command with the text after it and no prompt", async () => {
      const { fixture, port, commands, promptBodies, activityLog } = await commandsFixture();
      try {
        const inputs = admitted(port);

        await expect(
          port.submitTask(FIXTURE_RUN_ID, "main", undefined, undefined, inputs),
        ).resolves.toBe(true);

        expect(commands.requests).toEqual([
          {
            method: "POST",
            path: "/api/session/ses_tool/command",
            body: JSON.stringify({ name: "review", text: "main" }),
          },
        ]);
        expect(promptBodies, "a command turn is not also posted as a prompt").toEqual([]);
        expect(lines(activityLog, "coding-runtime.prompt-inputs.settled")).toMatchObject([
          {
            outcome: "accepted",
            command: "review",
            commandArgumentBytes: 4,
            delivery: "none",
            referenceCount: 0,
          },
        ]);
        expect(JSON.stringify(activityLog.events)).not.toContain("main");
      } finally {
        await fixture.stop();
      }
    });

    // #4698 lab audit: a slash command starts a turn like a prompt, so Stop waits for it too.
    it("lets Stop wait for a command still being sent before it interrupts", async () => {
      const { fixture, port, commands, abortSessions } = await commandsFixture();
      const gate = heldAnswer(abortSessions);
      commands.holdCommandAnswer = gate.hold;
      try {
        const submitted = port.submitTask(
          FIXTURE_RUN_ID,
          "main",
          undefined,
          undefined,
          admitted(port),
        );
        await vi.waitFor(() => {
          expect(commands.requests.some(({ method }) => method === "POST")).toBe(true);
        });
        const stopping = fixture.runtime.manager.stop(FIXTURE_RUN_ID);
        await new Promise<void>((resolve) => setImmediate(resolve));
        gate.answer();
        await submitted;
        await expect(stopping).resolves.toMatchObject({ ok: true });
        expect(gate.abortsAtAnswer).toEqual([0]);
        expect(abortSessions.length).toBeGreaterThan(0);
      } finally {
        await fixture.stop();
      }
    });

    it("sends a bare command with an empty text and the admitted attachments with the command", async () => {
      const { fixture, port, commands } = await commandsFixture();
      try {
        const bare = admitted(port, { command: { name: "init", argumentBytes: 0 } });
        await expect(port.submitTask(FIXTURE_RUN_ID, "", undefined, undefined, bare)).resolves.toBe(
          true,
        );
        await settleRun(port);
        const withFile = admitted(port, { references: [{ path: "notes.md" }] });
        await expect(
          port.submitTask(FIXTURE_RUN_ID, "the notes", undefined, undefined, withFile),
        ).resolves.toBe(true);

        expect(commands.requests.map(({ body }) => body)).toEqual([
          JSON.stringify({ name: "init", text: "" }),
          JSON.stringify({
            name: "review",
            text: "the notes",
            files: [
              { uri: openCodeV2PromptFileData(Buffer.from("NOTES-CANARY\n")), name: "notes.md" },
            ],
          }),
        ]);
      } finally {
        await fixture.stop();
      }
    });

    it("drops the initial context of a command turn instead of hiding it in the arguments", async () => {
      const { fixture, port, commands, promptBodies } = await commandsFixture();
      try {
        await expect(
          port.submitTask(
            FIXTURE_RUN_ID,
            "main",
            "REPOSITORY-INSTRUCTIONS-CANARY",
            undefined,
            admitted(port),
          ),
        ).resolves.toBe(true);

        expect(commands.requests[0]?.body).toBe(JSON.stringify({ name: "review", text: "main" }));
        expect(JSON.stringify([commands.requests, promptBodies])).not.toContain("CANARY");
      } finally {
        await fixture.stop();
      }
    });

    // As on the prompt path: a command the runtime certainly never took leaves no turn at work.
    it("leaves no turn at work after a command the runtime would not take", async () => {
      const { fixture, port, commands } = await commandsFixture();
      try {
        commands.commandResponse = (): Response => new Response("{}", { status: 400 });
        await port.submitTask(FIXTURE_RUN_ID, "main", undefined, undefined, admitted(port));
        const root = fixture.preparation.env.KEIKO_CODING_WORKSPACE_ROOT ?? "";
        const beside = beginTurnAtWork(root);
        expect(beside.shared).toBe(false);
        dropTurnAtWork(beside);
      } finally {
        await fixture.stop();
      }
    });

    it("fails the turn and records the refusal when the runtime rejects the command", async () => {
      const { fixture, port, commands, promptBodies, activityLog, diagnostics } =
        await commandsFixture();
      try {
        commands.commandResponse = (): Response =>
          new Response(JSON.stringify({ _tag: "CommandExecutionError" }), {
            status: 500,
            headers: { "content-type": "application/json" },
          });

        await expect(
          port.submitTask(FIXTURE_RUN_ID, "main", undefined, undefined, admitted(port)),
        ).resolves.toBe(false);

        expect(promptBodies).toEqual([]);
        expect(lines(activityLog, "coding-runtime.prompt-inputs.settled")).toMatchObject([
          { outcome: "refused", reason: "command-refused", command: "review" },
        ]);
        expect(
          activityLog.events.find((event) => event.extra?.reason === "command-refused"),
        ).toMatchObject({
          level: "warn",
          errorKind: expect.any(String) as unknown,
        });
        expect(diagnostics).not.toHaveLength(0);
        expect(JSON.stringify([diagnostics, activityLog.events])).not.toContain("main");
        // The failed turn is not left armed: an ordinary turn is accepted afterwards.
        commands.commandResponse = undefined;
        await expect(port.submitTask(FIXTURE_RUN_ID, "an ordinary turn")).resolves.toBe(true);
      } finally {
        await fixture.stop();
      }
    });

    it("reports an unreachable listing as a failed listing and refuses the command it could not confirm", async () => {
      const { fixture, port, commands, activityLog } = await commandsFixture();
      try {
        commands.listingResponse = (): Response => new Response("", { status: 500 });

        await expect(port.listCommands?.(FIXTURE_RUN_ID)).resolves.toBeUndefined();
        await expect(port.admitCommand?.(FIXTURE_RUN_ID, admitted(port))).resolves.toEqual({
          ok: false,
          reason: "command-unavailable",
        });

        expect(lines(activityLog, "coding-runtime.commands.listed")).toMatchObject([
          { outcome: "failed" },
        ]);
        expect(lines(activityLog, "coding-runtime.prompt-inputs.settled")).toMatchObject([
          { outcome: "refused", reason: "command-unavailable" },
        ]);
      } finally {
        await fixture.stop();
      }
    });

    it.each(["direct", "code-mode"] as const)(
      "offers no command on the governed %s profile and sends none",
      async (profile) => {
        const { fixture, port, commands, promptBodies, activityLog } =
          await commandsFixture(profile);
        try {
          await expect(port.listCommands?.(FIXTURE_RUN_ID)).resolves.toBeUndefined();
          expect(
            port.admitPromptInputs?.(FIXTURE_RUN_ID, {
              command: { name: "review", argumentBytes: 0 },
            }),
          ).toEqual({ ok: false, reason: "commands-unsupported" });

          expect(commands.requests).toEqual([]);
          expect(promptBodies).toEqual([]);
          expect(lines(activityLog, "coding-runtime.commands.listed")).toMatchObject([
            { outcome: "unsupported" },
          ]);
          expect(lines(activityLog, "coding-runtime.prompt-inputs.settled")).toMatchObject([
            { outcome: "refused", reason: "commands-unsupported" },
          ]);
        } finally {
          await fixture.stop();
        }
      },
    );

    it("offers nothing for a run that is not live", async () => {
      const { fixture, port, commands } = await commandsFixture();
      try {
        await expect(port.listCommands?.("unknown-run")).resolves.toBeUndefined();
        expect(commands.requests).toEqual([]);
      } finally {
        await fixture.stop();
      }
    });
  });

  const settleRun = (port: OpenCodeRuntimeComposition["runPort"]): Promise<boolean> =>
    port.waitForTerminal(FIXTURE_RUN_ID, AbortSignal.abort());

  it.each(["direct", "code-mode"] as const)(
    "refuses a delivery and references on the governed %s profile, like a plan request",
    async (profile) => {
      const { fixture, port, promptBodies, activityLog } = await inputsFixture(profile);
      try {
        await expect(port.submitTask(FIXTURE_RUN_ID, "first task")).resolves.toBe(true);
        expect(port.admitPromptInputs?.(FIXTURE_RUN_ID, { delivery: "steer" })).toEqual({
          ok: false,
          reason: "delivery-unsupported",
        });
        expect(
          port.admitPromptInputs?.(FIXTURE_RUN_ID, { references: [{ path: "notes.md" }] }),
        ).toEqual({ ok: false, reason: "references-unsupported" });
        expect(parsedBodies(promptBodies)).toEqual([turnPrompt({ text: "first task" })]);
        expect(inputLines(activityLog)).toMatchObject([
          { reason: "delivery-unsupported" },
          { reason: "references-unsupported" },
        ]);
      } finally {
        await fixture.stop();
      }
    },
  );

  it("attaches referenced files to the prompt of a new turn and counts them against the run", async () => {
    const { fixture, port, promptBodies } = await inputsFixture();
    try {
      const admitted = port.admitPromptInputs?.(FIXTURE_RUN_ID, {
        references: [{ path: "notes.md" }],
      });
      if (admitted?.ok !== true) throw new Error("expected the references to be admitted");
      await expect(
        port.submitTask(
          FIXTURE_RUN_ID,
          "summarize @notes.md",
          undefined,
          undefined,
          admitted.inputs,
        ),
      ).resolves.toBe(true);
      expect(parsedBodies(promptBodies)).toEqual([
        turnPrompt({
          text: "summarize @notes.md",
          files: [
            { uri: openCodeV2PromptFileData(Buffer.from("NOTES-CANARY\n")), name: "notes.md" },
          ],
        }),
      ]);
    } finally {
      await fixture.stop();
    }
  });

  // PR #4064 review: a turn prompt whose acknowledgement was lost may already hold its files in the
  // producer's history, so they count against the run before any acknowledgement arrives.
  describe("the run's attachment budget across uncertain turn prompts", () => {
    const FULL = ["full-a.txt", "full-b.txt", "full-c.txt"];

    async function budgetFixture(answers: readonly ("deliver" | "lose" | "refuse")[]): Promise<{
      readonly fixture: Awaited<ReturnType<typeof startBridgeFixture>>;
      readonly port: OpenCodeRuntimeComposition["runPort"];
      readonly activityLog: ReturnType<typeof createBufferedServerLogSink>;
    }> {
      const workspace = realpathSync(tempDir("keiko-prompt-budget-workspace-"));
      for (const name of FULL) {
        writeFileSync(join(workspace, name), "x".repeat(OPENCODE_PROMPT_FILE_MAX_BYTES));
      }
      let posts = 0;
      const activityLog = createBufferedServerLogSink();
      const fixture = await startBridgeFixture(facadeStub, undefined, {
        activityLog,
        workspaceRoot: workspace,
        readToolProfile: () => "native",
        runControl: {
          promptBodies: [],
          abortSessions: [],
          statusResponses: [{}],
          promptAcknowledgement: () => answers[posts++] ?? "deliver",
        },
      });
      return { fixture, port: fixture.runtime.runPort, activityLog };
    }

    async function admittedTurns(
      port: OpenCodeRuntimeComposition["runPort"],
      turns: number,
    ): Promise<boolean[]> {
      const admitted: boolean[] = [];
      for (let index = 0; index < turns; index += 1) {
        const admission = port.admitPromptInputs?.(FIXTURE_RUN_ID, {
          references: FULL.map((path) => ({ path })),
        });
        admitted.push(admission?.ok === true);
        if (admission?.ok === true) {
          await port.submitTask(
            FIXTURE_RUN_ID,
            "read them",
            undefined,
            undefined,
            admission.inputs,
          );
        }
      }
      return admitted;
    }

    it("counts the files of turns whose prompt and resend both lost their acknowledgement", async () => {
      const lost = Array.from({ length: 12 }, () => "lose" as const);
      const { fixture, port, activityLog } = await budgetFixture(lost);
      try {
        await expect(admittedTurns(port, 6)).resolves.toEqual([
          true,
          true,
          true,
          true,
          true,
          false,
        ]);
        expect(inputLines(activityLog).at(-1)).toMatchObject({
          outcome: "refused",
          reason: "references-run-budget",
        });
      } finally {
        await fixture.stop();
      }
    });

    it("returns the files of turns the runtime refused before taking them", async () => {
      const refused = Array.from({ length: 6 }, () => "refuse" as const);
      const { fixture, port } = await budgetFixture(refused);
      try {
        await expect(admittedTurns(port, 6)).resolves.toEqual([true, true, true, true, true, true]);
      } finally {
        await fixture.stop();
      }
    });
  });

  it("never starts a turn for a delivery: submitTask refuses it and arms nothing", async () => {
    const { fixture, port, promptBodies } = await inputsFixture();
    try {
      await expect(port.submitTask(FIXTURE_RUN_ID, "first task")).resolves.toBe(true);
      const admitted = port.admitPromptInputs?.(FIXTURE_RUN_ID, { delivery: "steer" });
      if (admitted?.ok !== true) throw new Error("expected the delivery to be admitted");
      await settle(port);
      await expect(
        port.submitTask(FIXTURE_RUN_ID, "as a turn", undefined, undefined, admitted.inputs),
      ).resolves.toBe(false);
      expect(parsedBodies(promptBodies)).toEqual([turnPrompt({ text: "first task" })]);
      // Nothing was armed by the refusal: an ordinary turn is still accepted.
      await expect(port.submitTask(FIXTURE_RUN_ID, "an ordinary turn")).resolves.toBe(true);
    } finally {
      await fixture.stop();
    }
  });

  it("refuses a hostile reference before anything is sent and logs the closed reason, not the path", async () => {
    const { fixture, port, promptBodies, activityLog } = await inputsFixture();
    try {
      for (const [path, reason] of [
        ["../outside.txt", "reference-invalid"],
        ["/etc/hosts", "reference-invalid"],
        [".env", "reference-sensitive"],
        ["missing.md", "reference-unreadable"],
      ] as const) {
        expect(port.admitPromptInputs?.(FIXTURE_RUN_ID, { references: [{ path }] })).toEqual({
          ok: false,
          reason,
        });
      }
      expect(promptBodies).toEqual([]);
      expect(inputLines(activityLog)).toHaveLength(4);
      expect(JSON.stringify(inputLines(activityLog))).not.toMatch(
        /\/etc\/hosts|hosts-link|\.env|outside\.txt|missing\.md|SENSITIVE/u,
      );
    } finally {
      await fixture.stop();
    }
  });

  // The link case needs a file symlink, which a Windows host without the privilege cannot plant;
  // the junction case below proves the same containment there. A Windows host that may link files
  // has no `/etc/hosts`, so it points the link at a real file outside the workspace instead.
  it("refuses a file symlink that leaves the workspace and logs the closed reason, not the path", async (testContext) => {
    const { fixture, port, promptBodies, activityLog, workspace } = await inputsFixture();
    try {
      const outside = WINDOWS_HOST
        ? join(tempDir("keiko-prompt-inputs-outside-"), "hosts")
        : "/etc/hosts";
      if (WINDOWS_HOST) writeFileSync(outside, "OUTSIDE-CANARY\n");
      plantSymlinkOrSkip(testContext, outside, join(workspace, "hosts-link"));
      expect(
        port.admitPromptInputs?.(FIXTURE_RUN_ID, { references: [{ path: "hosts-link" }] }),
      ).toEqual({ ok: false, reason: "reference-outside-workspace" });
      expect(promptBodies).toEqual([]);
      expect(inputLines(activityLog)).toHaveLength(1);
      expect(JSON.stringify(inputLines(activityLog))).not.toMatch(
        /\/etc\/hosts|hosts-link|OUTSIDE-CANARY/u,
      );
    } finally {
      await fixture.stop();
    }
  });

  it("refuses a reference through a directory redirection that leaves the workspace", async () => {
    const { fixture, port, promptBodies, activityLog, workspace } = await inputsFixture();
    try {
      const outside = tempDir("keiko-prompt-inputs-outside-");
      writeFileSync(join(outside, "secret.txt"), "OUTSIDE-CANARY\n");
      // A junction on Windows (no symlink privilege), a directory symlink elsewhere.
      plantDirectoryRedirect(outside, join(workspace, "outside-dir"));
      expect(
        port.admitPromptInputs?.(FIXTURE_RUN_ID, {
          references: [{ path: "outside-dir/secret.txt" }],
        }),
      ).toEqual({ ok: false, reason: "reference-outside-workspace" });
      expect(promptBodies).toEqual([]);
      expect(inputLines(activityLog)).toHaveLength(1);
      expect(JSON.stringify(inputLines(activityLog))).not.toMatch(
        /outside-dir|secret\.txt|OUTSIDE-CANARY/u,
      );
    } finally {
      await fixture.stop();
    }
  });
});

it.each(["direct", "code-mode"] as const)(
  "materializes the selected %s profile into the real native config and plugin sources",
  async (profile) => {
    const fixture = await startBridgeFixture(
      { execute: () => Promise.resolve({ status: "observed", evidence: [] }) },
      undefined,
      {
        readToolProfile: () => profile,
        afterStart: (_runtime, runRoot): void => {
          const config = readFileSync(join(runRoot, "config", "opencode", "opencode.json"), "utf8");
          expect(config.includes('{"action":"execute","resource":"*","effect":"allow"}')).toBe(
            profile === "code-mode",
          );
          for (const [name, source] of Object.entries(createGeneratedOpenCodeV2Plugins(profile))) {
            expect(
              readFileSync(join(runRoot, "config", "opencode", "plugins", `${name}.ts`), "utf8"),
            ).toBe(source);
          }
        },
      },
    );
    try {
      expect(fixture.runtime.manager.health()).toMatchObject({ status: "ready" });
    } finally {
      await fixture.stop();
    }
  },
);

describe("accepted original native session Location binding", () => {
  it.each([
    { created: "wrong" as const },
    { created: "missing" as const },
    { echoed: "wrong" as const },
    { echoed: "missing" as const },
  ])("refuses inconsistent native Location before model readiness: %j", async (fault) => {
    const stages: string[] = [];
    const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
    const fixture = await startBridgeFixture(
      { execute: () => Promise.resolve({ status: "observed", evidence: [] }) },
      undefined,
      {
        sessionLocation: { ...fault, stages },
        diagnostics,
        expectedStart: { ok: false, failureCode: "protocol-schema-mismatch", retryable: false },
      },
    );
    expect(stages).not.toContain("prompt");
    expect(diagnostics.record).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: "coding-runtime.handshake",
        code: "session-echo",
        correlationId: FIXTURE_RUN_ID,
      }),
    );
    const record = JSON.stringify(diagnostics.record.mock.calls);
    expect(record).not.toContain("other-workspace");
    expect(record).not.toContain(fixture.preparation.env.KEIKO_CODING_WORKSPACE_ROOT);
    expect(fixture.runtime.manager.health().status).toBe("stopped");
  });

  it("keeps the actual original Location shape bound to the supervisor-proved accepted root", async () => {
    const stages: string[] = [];
    const fixture = await startBridgeFixture(
      { execute: () => Promise.resolve({ status: "observed", evidence: [] }) },
      undefined,
      { sessionLocation: { stages } },
    );
    expect(stages.slice(0, 2)).toEqual(["created", "echoed"]);
    expect(stages).toContain("prompt");
    expect(fixture.runtime.manager.health().status).toBe("ready");
    await fixture.stop();
  });

  it("refuses cancellation after original creation before echo/model readiness", async () => {
    const controller = new AbortController();
    const stages: string[] = [];
    const fixture = await startBridgeFixture(
      { execute: () => Promise.resolve({ status: "observed", evidence: [] }) },
      undefined,
      {
        signal: controller.signal,
        sessionLocation: {
          stages,
          afterCreated: (): void => {
            controller.abort();
          },
        },
        expectedStart: { ok: false, failureCode: "start-aborted", retryable: true },
      },
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(stages).toEqual(["created"]);
    expect(fixture.runtime.manager.health().status).toBe("stopped");
  });
});

async function beginOriginalBridgeRead(
  fixture: Awaited<ReturnType<typeof startBridgeFixture>>,
  input = nativeInvocationInput(),
): Promise<{
  readonly facet: NonNullable<CodingToolNativeTextReadFacet["invocations"]>;
  readonly begun: Extract<
    import("./codingToolFacadePorts.js").CodingToolNativeReadBeginResult,
    { readonly ok: true }
  >;
}> {
  const facet = fixture.runtime.toolBridge.nativeTextRead?.invocations;
  if (facet === undefined) throw new TypeError("Expected original read bridge");
  const begun = await facet.begin(input);
  if (!begun.ok) throw new TypeError("Expected admitted original read");
  return { facet, begun };
}

it.each(["cancel", "deadline", "stop"] as const)(
  "retains the actual original read's held physical work after %s and reconciles only after settlement",
  async (cause) => {
    let release!: (packet: Buffer) => void;
    const held = new Promise<Buffer>((resolve) => {
      release = resolve;
    });
    let physicalSettled = false;
    const f = nativeBridgeFixture("PRIVATE_ORIGINAL_HELD_BYTES", () =>
      held.then((packet) => {
        physicalSettled = true;
        return packet;
      }),
    );
    const signal = new AbortController();
    const onRelease = vi.fn();
    let runRoot = "";
    const fixture = await startBridgeFixture(
      f.facade,
      { requestDeadlineMs: cause === "deadline" ? 100 : 1000, maxInFlight: 1 },
      {
        ...f.control,
        onRelease,
        afterStart: (_runtime, root): void => {
          runRoot = root;
        },
      },
    );
    try {
      const { facet, begun } = await beginOriginalBridgeRead(
        fixture,
        nativeInvocationInput("native-held", signal.signal),
      );
      let delegateSettled = false;
      void begun.settled.then(() => {
        delegateSettled = true;
      });
      const read = facet.readTextSnapshot(begun.identity, {
        ordinal: 1,
        relativePath: "fixture.ts",
      });
      await vi.waitFor(() => {
        expect(f.process).toHaveBeenCalledOnce();
      });
      if (cause === "cancel") signal.abort();
      if (cause === "stop")
        expect(await fixture.runtime.manager.stop(FIXTURE_RUN_ID)).toEqual({
          ok: true,
          status: "stopped",
        });
      expect((await read).ok).toBe(false);
      expect(physicalSettled).toBe(false);
      expect(delegateSettled).toBe(false);
      expect(
        await facet.readTextSnapshot(begun.identity, { ordinal: 2, relativePath: "fixture.ts" }),
      ).toMatchObject({ ok: false });
      expect(f.process).toHaveBeenCalledOnce();
      if (cause !== "stop") {
        expect(await facet.begin(nativeInvocationInput("second-native-held"))).toEqual({
          ok: false,
          reason: "busy",
        });
        expect(await fixture.runtime.manager.stop(FIXTURE_RUN_ID)).toEqual({
          ok: true,
          status: "stopped",
        });
        expect(fixture.runtime.manager.health()).toMatchObject({ cleanupPending: true });
      }
      expect(existsSync(runRoot)).toBe(true);
      expect(onRelease).not.toHaveBeenCalled();
      expect(await fixture.runtime.manager.reconcile(FIXTURE_RUN_ID)).toMatchObject({
        ok: false,
        failureCode: "runtime-reap-unproven",
      });
      release(nativeBridgeSnapshot(join(f.authority.root, "fixture.ts")));
      await begun.settled;
      expect(physicalSettled).toBe(true);
      expect(await fixture.runtime.manager.reconcile(FIXTURE_RUN_ID)).toMatchObject({ ok: true });
      expect(existsSync(runRoot)).toBe(false);
      expect(onRelease).toHaveBeenCalledOnce();
      expect(JSON.stringify(f.activity.events)).not.toContain("PRIVATE_ORIGINAL_HELD_BYTES");
    } finally {
      release(nativeBridgeSnapshot(join(f.authority.root, "fixture.ts")));
      f.registry.dispose();
      await fixture.stop();
    }
  },
);

it.each(["head", "root", "revoked", "expired"] as const)(
  "refuses private child IO after actual current %s authority changes",
  async (cause) => {
    const f = nativeBridgeFixture("PRIVATE_STALE_ORIGINAL_BYTES");
    const fixture = await startBridgeFixture(
      f.facade,
      { requestDeadlineMs: 1000, maxInFlight: 1 },
      f.control,
    );
    try {
      const { facet, begun } = await beginOriginalBridgeRead(fixture);
      if (cause === "head") f.readHead.mockReturnValue("2".repeat(40));
      else if (cause === "root") {
        const active = f.workspace.workspaceLifecycle.getBoundWorkspace?.(
          f.authority.trusted.workspaceId,
        );
        if (active === undefined) throw new TypeError("Expected active workspace");
        Object.assign(f.workspace.workspaceLifecycle, {
          getBoundWorkspace: (): typeof active => ({
            ...active,
            binding: { ...active.binding, activeRoot: join(dirname(f.authority.root), "other") },
          }),
        });
      } else if (cause === "revoked") f.authority.registry.revoke(f.authority.minted.authorityRef);
      else vi.setSystemTime(new Date(Date.parse(f.authority.trusted.expiresAt) + 1));
      expect(
        (await facet.readTextSnapshot(begun.identity, { ordinal: 1, relativePath: "fixture.ts" }))
          .ok,
      ).toBe(false);
      expect(f.process).not.toHaveBeenCalled();
      expect(await facet.close(begun.identity, "completed")).toBe(false);
      await begun.settled;
      expect(JSON.stringify(f.activity.events)).not.toContain("PRIVATE_STALE_ORIGINAL_BYTES");
    } finally {
      f.registry.dispose();
      await fixture.stop();
    }
  },
);

it("shares capacity between one original read and ordinary/native tool requests without charging child IO again", async () => {
  const f = nativeBridgeFixture("PRIVATE_SHARED_PARENT_BYTES");
  const fixture = await startBridgeFixture(
    f.facade,
    { requestDeadlineMs: 1000, maxInFlight: 1 },
    f.control,
  );
  try {
    const { facet, begun } = await beginOriginalBridgeRead(fixture);
    expect(await facet.begin(nativeInvocationInput("second-parent"))).toEqual({
      ok: false,
      reason: "busy",
    });
    expect(await readNativeBridge(fixture.runtime, nativeBridgeInput("standalone-read"))).toEqual({
      ok: false,
      reason: "busy",
    });
    const ordinary = await fixture.runtime.toolBridge.handle({
      method: "POST",
      headers: new Headers({ authorization: `Bearer ${f.authority.minted.toolFacadeCapability}` }),
      body: JSON.stringify({
        action: "read",
        relativePath: "fixture.ts",
        actionId: "ordinary-read",
        idempotencyKey: "ordinary-read",
      }),
    });
    expect(ordinary.status).toBe(429);
    expect(
      (await facet.readTextSnapshot(begun.identity, { ordinal: 1, relativePath: "fixture.ts" })).ok,
    ).toBe(true);
    expect(await facet.close(begun.identity, "completed")).toBe(true);
    await begun.settled;
    const next = await beginOriginalBridgeRead(fixture, nativeInvocationInput("fresh-parent"));
    expect(
      (
        await next.facet.readTextSnapshot(next.begun.identity, {
          ordinal: 1,
          relativePath: "fixture.ts",
        })
      ).ok,
    ).toBe(true);
    expect(await next.facet.close(next.begun.identity, "completed")).toBe(true);
    expect(f.process).toHaveBeenCalledTimes(2);
  } finally {
    f.registry.dispose();
    await fixture.stop();
  }
});

it("settles an original read's rejected physical process before a fresh parent is admitted", async () => {
  const error = new Error("PRIVATE_ORIGINAL_PROCESS_FAILURE");
  const f = nativeBridgeFixture("PRIVATE_ORIGINAL_SOURCE", () => Promise.reject(error));
  const fixture = await startBridgeFixture(
    f.facade,
    { requestDeadlineMs: 1000, maxInFlight: 1 },
    f.control,
  );
  try {
    const { facet, begun } = await beginOriginalBridgeRead(fixture);
    expect(
      await facet.readTextSnapshot(begun.identity, { ordinal: 1, relativePath: "fixture.ts" }),
    ).toMatchObject({ ok: false, reason: "process-failed" });
    expect(await facet.close(begun.identity, "failed")).toBe(false);
    await begun.settled;
    const failed = f.activity.events.filter(
      (event) => event.op === "coding-runtime.workspace-read" && event.extra?.state === "failed",
    );
    expect(failed).toHaveLength(1);
    expect(
      expectActivityLogProof(
        "coding-runtime.workspace-read.emitted-line",
        formatActivityLogProofLine(failed[0] ?? {}),
      ),
    ).toMatchObject({ state: "failed", purpose: "native-tool-io", reason: "process-failed" });
    expect(JSON.stringify(f.activity.events)).not.toContain(error.message);
    expect(JSON.stringify(f.activity.events)).not.toContain("PRIVATE_ORIGINAL_SOURCE");
    f.process.mockResolvedValue(nativeBridgeSnapshot(join(f.authority.root, "fixture.ts")));
    const next = await beginOriginalBridgeRead(fixture, nativeInvocationInput("after-rejection"));
    expect(
      (
        await facet.readTextSnapshot(next.begun.identity, {
          ordinal: 1,
          relativePath: "fixture.ts",
        })
      ).ok,
    ).toBe(true);
    expect(await facet.close(next.begun.identity, "completed")).toBe(true);
    await next.begun.settled;
    expect(f.process).toHaveBeenCalledTimes(2);
  } finally {
    f.registry.dispose();
    await fixture.stop();
  }
});

function initialBridgeAuthority(): ReturnType<typeof catalogRuntimeFixture> & {
  readonly authorityRegistry: EditorAgentAuthorityRegistry;
} {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(RUNTIME_NOW));
  const base = catalogRuntimeFixture("autonomous-delivery");
  dirs.push(dirname(dirname(base.root)));
  const authorityRegistry = new EditorAgentAuthorityRegistry();
  const authority = new CodingRuntimeAuthorityService(
    authorityRegistry,
    () => FIXTURE_RUN_ID,
    () => "nonce-initial-bridge",
    undefined,
    createInMemoryRuntimeCapabilityStore({ nowMs: () => Date.now() }),
  );
  const intent = {
    schemaVersion: "1" as const,
    requestId: "request-initial-bridge",
    command: "start" as const,
    taskIntent: "Load original accepted project instructions",
    requestedMode: "autonomous-delivery" as const,
    modelSource: "keiko-model-gateway" as const,
  };
  const proof = authority.confirmStart(
    intent,
    base.trusted.taskId,
    base.trusted.operatorId,
    RUNTIME_NOW,
  );
  const minted = authority.mintStart(intent, base.trusted, proof, RUNTIME_NOW);
  if (!minted.ok) throw new TypeError("Expected accepted initial bridge mint");
  return { ...base, authority, minted, authorityRegistry };
}

function initialBridgeProducer(effect?: SecureWorkspaceNativeFileIO["readBytes"]): {
  readonly runtime: ReturnType<typeof initialBridgeAuthority>;
  readonly facade: CodingToolFacade;
  readonly read: ReturnType<typeof vi.fn<SecureWorkspaceNativeFileIO["readBytes"]>>;
  readonly bytes: Uint8Array;
  readonly info: { readonly type: "file"; readonly size: number; readonly mtimeMs: number };
  readonly registry: ReturnType<typeof createCodingToolInvocationRegistry>;
  readonly control: Pick<StartBridgeControl, "workspaceRoot" | "toolFacadeCapability">;
} {
  const runtime = initialBridgeAuthority();
  const workspace = nativeBridgeWorkspace(runtime);
  const liveFacts = (): ReturnType<typeof productionRuntimeAuthorityFacts> =>
    productionRuntimeAuthorityFacts(workspace, runtime.trusted);
  const access = (): WorkspaceRootAccess => ({
    kind: "managed-task" as const,
    canonicalRoot: runtime.root,
    repositoryRoot: runtime.root,
    fs: nodeWorkspaceFs,
  });
  const projection = createProductionAcceptedInitializationAuthority({
    minted: runtime.minted,
    authority: runtime.authority,
    context: runtime.trusted,
    liveFacts,
    resolveWorkspaceRootAccess: access,
    signal: new AbortController().signal,
    now: (): Date => new Date(),
  });
  const bytes = new Uint8Array([65, 71, 69, 78, 84, 83]);
  const info = { type: "file" as const, size: bytes.length, mtimeMs: -1 };
  const read = vi.fn<SecureWorkspaceNativeFileIO["readBytes"]>(
    effect ??
      ((): Promise<Awaited<ReturnType<SecureWorkspaceNativeFileIO["readBytes"]>>> =>
        Promise.resolve({ ok: true, bytes, info })),
  );
  const registry = createCodingToolInvocationRegistry();
  const facade = createProductionManagedWorktreeToolFacade({
    authority: runtime.authority,
    authorityRef: runtime.minted.authorityRef,
    workspaceRoot: runtime.root,
    authorityExpiresAt: runtime.trusted.expiresAt,
    effectiveMode: "autonomous-delivery",
    deploymentCeiling: "autonomous-delivery",
    liveFacts,
    resolveWorkspaceRootAccess: access,
    secureWorkspaceTextRead: {
      readText: vi.fn(),
      nativeFileIO: {
        readBytes: read,
        stat: vi.fn(),
        list: vi.fn(),
      },
    },
    initializationAuthority: projection,
    editorAgentClient: { action: vi.fn() },
    verificationRunner: { runToReport: vi.fn() },
    invocationRegistry: registry,
    onRuntimeEvent: vi.fn(),
    activityLog: createBufferedServerLogSink(),
  });
  return {
    runtime,
    facade,
    read,
    bytes,
    info,
    registry,
    control: {
      workspaceRoot: runtime.root,
      toolFacadeCapability: runtime.minted.toolFacadeCapability,
    },
  };
}

it("offers the accepted initialization callback only on the inactive private bridge", async () => {
  const f = initialBridgeProducer();
  const fixture = await startBridgeFixture(f.facade, undefined, f.control);
  try {
    expect(fixture.runtime.toolBridge.acceptedInitialization?.run).toBeTypeOf("function");
    expect(
      await fixture.runtime.toolBridge.acceptedInitialization?.run(async (io) => {
        const read = await io.readBytes({ relativePath: "AGENTS.md" });
        return read.ok ? read.bytes.length : -1;
      }),
    ).toEqual({ ok: true, value: 6 });
    expect(f.read).toHaveBeenCalledOnce();
    expect(f.runtime.authority.state().state).toBe("starting");
  } finally {
    await fixture.stop();
    f.registry.dispose();
  }
});

it("retains initial raw IO through callback failure, interrupted preparation and recovery release", async () => {
  let release!: (result: Awaited<ReturnType<SecureWorkspaceNativeFileIO["readBytes"]>>) => void;
  const held = new Promise<Awaited<ReturnType<SecureWorkspaceNativeFileIO["readBytes"]>>>(
    (resolve) => {
      release = resolve;
    },
  );
  const f = initialBridgeProducer(() => held);
  const onRelease = vi.fn();
  let root = "";
  const fixture = await startBridgeFixture(
    f.facade,
    { requestDeadlineMs: 1000, maxInFlight: 1 },
    {
      ...f.control,
      onRelease,
      afterStart: (_runtime, runRoot) => {
        root = runRoot;
      },
    },
  );
  const pending = fixture.runtime.toolBridge.acceptedInitialization?.run((io) => {
    void io.readBytes({ relativePath: "AGENTS.md" });
    return Promise.reject(new Error("PRIVATE_NATIVE_INITIAL_FAILURE"));
  });
  try {
    await vi.waitFor(() => {
      expect(f.read).toHaveBeenCalledOnce();
    });
    expect(await fixture.runtime.manager.stop(FIXTURE_RUN_ID)).toEqual({
      ok: true,
      status: "stopped",
    });
    expect(fixture.runtime.manager.health()).toMatchObject({ cleanupPending: true });
    expect(await pending).toEqual({ ok: false, reason: "cancelled" });
    expect(() => {
      accessSync(root);
    }).not.toThrow();
    expect(onRelease).not.toHaveBeenCalled();
    expect(await fixture.runtime.manager.reconcile(FIXTURE_RUN_ID)).toMatchObject({
      ok: false,
      failureCode: "runtime-reap-unproven",
    });
    release({ ok: true, bytes: f.bytes, info: f.info });
    await vi.waitFor(() => {
      expect(f.bytes.every((byte) => byte === 0)).toBe(true);
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(await fixture.runtime.manager.reconcile(FIXTURE_RUN_ID)).toEqual({
      ok: true,
      status: "stopped",
    });
    expect(() => {
      accessSync(root);
    }).toThrow();
    expect(onRelease).toHaveBeenCalledOnce();
  } finally {
    release({ ok: true, bytes: f.bytes, info: f.info });
    await pending;
    await fixture.stop();
    f.registry.dispose();
  }
});

it("shares the existing admission capacity with initial acquisition instead of a second gate", async () => {
  let finish!: () => void;
  const held = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const f = initialBridgeProducer();
  const fixture = await startBridgeFixture(
    f.facade,
    { maxInFlight: 1, requestDeadlineMs: 1000 },
    f.control,
  );
  let entered = false;
  const pending = fixture.runtime.toolBridge.acceptedInitialization?.run(async () => {
    entered = true;
    await held;
    return "ready";
  });
  try {
    await vi.waitFor(() => {
      expect(entered).toBe(true);
    });
    expect(
      await fixture.runtime.toolBridge.handle({
        method: "POST",
        headers: new Headers({ authorization: `Bearer ${f.runtime.minted.toolFacadeCapability}` }),
        body: JSON.stringify({
          action: "read",
          relativePath: "AGENTS.md",
          actionId: "ordinary-call",
          idempotencyKey: "ordinary-call",
        }),
      }),
    ).toMatchObject({ status: 429 });
    expect(
      await fixture.runtime.toolBridge.acceptedInitialization?.run(() =>
        Promise.resolve("second-start"),
      ),
    ).toEqual({ ok: false, reason: "busy" });
    finish();
    expect(await pending).toEqual({ ok: true, value: "ready" });
    expect(
      await fixture.runtime.toolBridge.acceptedInitialization?.run(() =>
        Promise.resolve("watch-refresh"),
      ),
    ).toEqual({ ok: false, reason: "initialization-closed" });
  } finally {
    finish();
    await pending;
    await fixture.stop();
    f.registry.dispose();
  }
});

it("returns initial deadline refusal promptly while the actual raw producer remains held", async () => {
  let release!: (result: Awaited<ReturnType<SecureWorkspaceNativeFileIO["readBytes"]>>) => void;
  const held = new Promise<Awaited<ReturnType<SecureWorkspaceNativeFileIO["readBytes"]>>>(
    (resolve) => {
      release = resolve;
    },
  );
  const f = initialBridgeProducer(() => held);
  const fixture = await startBridgeFixture(
    f.facade,
    { maxInFlight: 1, requestDeadlineMs: 60 },
    f.control,
  );
  let late!: CodingAcceptedInitializationReadPort;
  const pending = fixture.runtime.toolBridge.acceptedInitialization?.run((io) => {
    late = io;
    return io.readBytes({ relativePath: "AGENTS.md" });
  });
  try {
    await vi.waitFor(() => {
      expect(f.read).toHaveBeenCalledOnce();
    });
    expect(await pending).toEqual({ ok: false, reason: "timeout" });
    expect(await late.readBytes({ relativePath: "nested/AGENTS.md" })).toEqual({
      ok: false,
      reason: "preflight-refused",
    });
    expect(f.read).toHaveBeenCalledOnce();
  } finally {
    release({ ok: true, bytes: f.bytes, info: f.info });
    await new Promise<void>((resolve) => setImmediate(resolve));
    await fixture.stop();
    f.registry.dispose();
  }
});

// Fixture verifier accepts this exact compiled helper, without claiming release qualification.
// Cold native process startup uses the existing helper budget; these controls verify admission
// accounting and reaping, while the separate deadline controls retain their short injected budgets.
describe.skipIf(process.platform !== "darwin")(
  "original Read parent with actual native IO process",
  () => {
    let executable = "";
    beforeAll(() => {
      const base = mkdtempSync(join(tmpdir(), "native-parent-file-"));
      executable = join(base, "secure-read");
      execFileSync("cc", [
        "-std=c11",
        "-Wall",
        "-Wextra",
        "-Werror",
        "-O2",
        fileURLToPath(
          new URL(
            "../../../../native/secure-workspace-read/secure_workspace_read.c",
            import.meta.url,
          ),
        ),
        "-o",
        executable,
      ]);
    });
    afterAll(() => {
      if (executable !== "") rmSync(dirname(executable), { recursive: true, force: true });
    });
    function physicalFixture(
      afterFrame?: (frame: Uint8Array) => Promise<Uint8Array>,
      runId = "run-1",
    ): NativeBridgeFixture {
      const factory = createNodeSecureWorkspaceReadProcessFactory({
        binding: {
          executable,
          artifact: nativeBridgeArtifact(true),
          resourceRoot: dirname(executable),
          helperSizeBytes: statSync(executable).size,
        },
        safeCwd: dirname(executable),
      });
      return nativeBridgeFixture(
        "PRIVATE_PARENT_NATIVE_BYTES",
        (request) =>
          factory
            .create(nativeBridgeArtifact(true))
            .run(request)
            .then((frame) => afterFrame?.(frame) ?? frame),
        1,
        true,
        runId,
      );
    }
    it("runs bytes, stat, root list and zero range under one authority charge and admission slot", async () => {
      const f = physicalFixture();
      const admission = vi.spyOn(f.authority.authority, "resolveCapabilityForDelegation");
      const fixture = await startBridgeFixture(
        f.facade,
        { maxInFlight: 1, requestDeadlineMs: SECURE_WORKSPACE_TEXT_READ_TIMEOUT_MS },
        f.control,
      );
      try {
        const parent = fixture.runtime.toolBridge.nativeTextRead?.invocations;
        const begun = await parent?.begin(nativeInvocationInput());
        if (begun?.ok !== true || parent?.fileIO === undefined)
          throw new TypeError("Missing native parent IO");
        const packet = {
          ordinal: 1,
          relativePath: "fixture.ts",
          purpose: "native-tool-io" as const,
        };
        const bytes = await parent.fileIO.readBytes(begun.identity, packet);
        expect(bytes).toMatchObject({
          ok: true,
          bytes: Buffer.from("PRIVATE_PARENT_NATIVE_BYTES"),
        });
        expect(await parent.fileIO.stat(begun.identity, { ...packet, ordinal: 2 })).toMatchObject({
          ok: true,
          info: { type: "file", size: statSync(join(f.authority.root, "fixture.ts")).size },
        });
        expect(
          await parent.fileIO.list(begun.identity, { ...packet, ordinal: 3, relativePath: "" }),
        ).toMatchObject({
          ok: true,
          entries: [{ name: "fixture.ts", type: "file" }],
        });
        expect(
          await parent.fileIO.readBytes(begun.identity, {
            ...packet,
            ordinal: 4,
            range: { offset: 0, length: 0 },
          }),
        ).toMatchObject({ ok: true, bytes: Buffer.alloc(0) });
        expect(f.process).toHaveBeenCalledTimes(4);
        expect(
          admission.mock.calls.reduce((count, [input]) => count + input.usage.toolCalls, 0),
        ).toBe(1);
        expect(await parent.begin(nativeInvocationInput("other-parent"))).toEqual({
          ok: false,
          reason: "busy",
        });
        expect(await parent.close(begun.identity, "completed")).toBe(true);
        await begun.settled;
        expect(JSON.stringify(f.activity.events)).not.toMatch(
          /PRIVATE_PARENT_NATIVE_BYTES|fixture\.ts/u,
        );
      } finally {
        await stopNativeBridge(f, fixture);
      }
    });
    it("retains the real native process promise through stop and withholds its held completed response", async () => {
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const reached = vi.fn();
      const f = physicalFixture(async (frame) => {
        reached();
        await held;
        return frame;
      });
      const onRelease = vi.fn();
      let runRoot = "";
      const fixture = await startBridgeFixture(
        f.facade,
        { maxInFlight: 1, requestDeadlineMs: SECURE_WORKSPACE_TEXT_READ_TIMEOUT_MS },
        {
          ...f.control,
          onRelease,
          afterStart: (_runtime, root): void => {
            runRoot = root;
          },
        },
      );
      const parent = fixture.runtime.toolBridge.nativeTextRead?.invocations;
      const begun = await parent?.begin(nativeInvocationInput());
      if (begun?.ok !== true || parent?.fileIO === undefined)
        throw new TypeError("Missing native parent IO");
      const reading = parent.fileIO.readBytes(begun.identity, {
        ordinal: 1,
        relativePath: "fixture.ts",
        purpose: "native-tool-io",
      });
      try {
        await vi.waitFor(
          () => {
            expect(reached).toHaveBeenCalledOnce();
          },
          { timeout: SECURE_WORKSPACE_TEXT_READ_TIMEOUT_MS },
        );
        // The helper has exited and the manager still owns the held response and run folder.
        expect(await fixture.runtime.manager.stop(FIXTURE_RUN_ID)).toEqual({
          ok: true,
          status: "stopped",
        });
        expect(fixture.runtime.manager.health()).toMatchObject({
          status: "stopping",
          cleanupPending: true,
        });
        expect(await reading).toEqual({ ok: false, reason: "cancelled" });
        expect(existsSync(runRoot)).toBe(true);
        expect(onRelease).not.toHaveBeenCalled();
        expect(await fixture.runtime.manager.reconcile(FIXTURE_RUN_ID)).toEqual({
          ok: false,
          failureCode: "runtime-reap-unproven",
          retryable: false,
        });
        release();
        await begun.settled;
        expect(existsSync(runRoot)).toBe(true);
        expect(onRelease).not.toHaveBeenCalled();
        expect(await fixture.runtime.manager.reconcile(FIXTURE_RUN_ID)).toEqual({
          ok: true,
          status: "stopped",
        });
        expect(existsSync(runRoot)).toBe(false);
        expect(onRelease).toHaveBeenCalledOnce();
        const workspaceReads = f.activity.events.filter(
          (event) => event.op === "coding-runtime.workspace-read",
        );
        expect(workspaceReads.at(-1)?.extra?.state).toBe("failed");
        expect(JSON.stringify(f.activity.events)).not.toContain("PRIVATE_PARENT_NATIVE_BYTES");
      } finally {
        release();
        await reading;
        await stopNativeBridge(f, fixture);
      }
    });

    it("transports real binary, stat and directory IO through one admitted HTTP parent", async () => {
      const f = physicalFixture(undefined, FIXTURE_RUN_ID);
      const admission = vi.spyOn(f.authority.authority, "resolveCapabilityForDelegation");
      const route = await startNativeReadTransportFixture(f);
      try {
        const identity = await admittedTransportIdentity(route);
        const request = {
          identity,
          ordinal: 1,
          relativePath: "fixture.ts",
          purpose: "native-tool-io",
        };
        const bytes = await route.call("readBytes", request);
        expect(nativeTransportFrame(bytes)).toMatchObject({
          status: "ok",
          bytes: Buffer.from("PRIVATE_PARENT_NATIVE_BYTES"),
        });
        const stat = await route.call("stat", { ...request, ordinal: 2 });
        expect(nativeTransportFrame(stat)).toMatchObject({ status: "ok", info: { type: "file" } });
        const list = await route.call("list", { ...request, ordinal: 3, relativePath: "" });
        expect(nativeTransportFrame(list).info.type).toBe("directory");
        const zero = await route.call("readBytes", {
          ...request,
          ordinal: 4,
          range: { offset: 0, length: 0 },
        });
        expect(nativeTransportFrame(zero).bytes).toHaveLength(0);
        expect(f.process).toHaveBeenCalledTimes(4);
        expect(admission.mock.calls.reduce((n, [input]) => n + input.usage.toolCalls, 0)).toBe(1);
        expect(
          nativeTransportVerdict(
            (await route.call("close", { identity, outcome: "completed" })).body,
          ),
        ).toEqual({ ok: true });
        expect(
          nativeTransportVerdict((await route.call("begin", originalReadTransportBegin())).body).ok,
        ).toBe(false);
        expect(JSON.stringify(f.activity.events)).not.toMatch(
          /PRIVATE_PARENT_NATIVE_BYTES|fixture\.ts/u,
        );
      } finally {
        await stopNativeBridge(f, route.fixture);
      }
    });

    it("retains physical IO through a disconnected HTTP parent and refuses a false completed close", async () => {
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const reached = vi.fn();
      const f = physicalFixture(async (frame) => {
        reached();
        await held;
        return frame;
      }, FIXTURE_RUN_ID);
      const onRelease = vi.fn();
      let runRoot = "";
      const route = await startNativeReadTransportFixture(f, {
        onRelease,
        afterStart: (_runtime, root): void => {
          runRoot = root;
        },
      });
      const manager = route.fixture.runtime.manager;
      const identity = await admittedTransportIdentity(route);
      const cancel = new AbortController();
      const reading = route.call(
        "readBytes",
        { identity, ordinal: 1, relativePath: "fixture.ts", purpose: "native-tool-io" },
        cancel.signal,
      );
      try {
        await vi.waitFor(() => {
          expect(reached).toHaveBeenCalledOnce();
        });
        cancel.abort();
        const cancelledRead = await reading;
        expect(JSON.parse(cancelledRead.body)).toMatchObject({ ok: false });
        expect(cancelledRead.nativeBytes).toBeUndefined();
        expect(
          nativeTransportVerdict(
            (await route.call("close", { identity, outcome: "completed" })).body,
          ),
        ).toEqual({ ok: false });
        expect(onRelease).not.toHaveBeenCalled();
        expect(await manager.stop(FIXTURE_RUN_ID)).toEqual({
          ok: true,
          status: "stopped",
        });
        expect(manager.health()).toMatchObject({
          status: "stopping",
          cleanupPending: true,
        });
        expect(await manager.reconcile(FIXTURE_RUN_ID)).toEqual({
          ok: false,
          failureCode: "runtime-reap-unproven",
          retryable: false,
        });
        expect(existsSync(runRoot)).toBe(true);
        expect(onRelease).not.toHaveBeenCalled();
        release();
        await vi.waitFor(() => {
          expect(f.registry.inspect({ runId: FIXTURE_RUN_ID, ...identity }).kind).toBe("terminal");
        });
        expect(await manager.reconcile(FIXTURE_RUN_ID)).toEqual({ ok: true, status: "stopped" });
        expect(existsSync(runRoot)).toBe(false);
        expect(onRelease).toHaveBeenCalledOnce();
        expect(JSON.stringify(f.activity.events)).not.toContain("PRIVATE_PARENT_NATIVE_BYTES");
      } finally {
        release();
        await reading;
        await stopNativeBridge(f, route.fixture);
      }
    });

    it("cannot cancel the active parent with a foreign identity and refuses terminal replay", async () => {
      const f = physicalFixture(undefined, FIXTURE_RUN_ID);
      const route = await startNativeReadTransportFixture(f);
      try {
        const identity = await admittedTransportIdentity(route);
        for (const foreign of [
          { ...identity, invocationId: "0".repeat(32) },
          { ...identity, actionId: "different" },
          { ...identity, idempotencyKey: "different" },
        ]) {
          expect(
            nativeTransportVerdict(
              (await route.call("close", { identity: foreign, outcome: "cancelled" })).body,
            ),
          ).toEqual({ ok: false });
          expect(
            route.fixture.runtime.toolBridge.nativeTextRead?.invocations?.signalFor(identity)
              ?.aborted,
          ).toBe(false);
        }
        expect(
          nativeTransportFrame(
            await route.call("stat", {
              identity,
              ordinal: 1,
              relativePath: "fixture.ts",
              purpose: "native-tool-io",
            }),
          ).status,
        ).toBe("ok");
        expect(
          nativeTransportVerdict(
            (await route.call("close", { identity, outcome: "completed" })).body,
          ),
        ).toEqual({ ok: true });
        expect(
          nativeTransportVerdict((await route.call("close", { identity, outcome: "failed" })).body),
        ).toEqual({ ok: false });
        expect(
          nativeTransportVerdict((await route.call("begin", originalReadTransportBegin())).body).ok,
        ).toBe(false);
        expect(f.process).toHaveBeenCalledOnce();
      } finally {
        await stopNativeBridge(f, route.fixture);
      }
    });

    it.each(["changed", "technical"] as const)(
      "withholds and wipes actual IO when root postflight is %s",
      async (change) => {
        const f = physicalFixture(undefined, FIXTURE_RUN_ID);
        const diagnostics: ServerDiagnosticRecord[] = [];
        let captured: Uint8Array | undefined;
        const observed = observeNativeReadBytes(f, (bytes): void => {
          captured = bytes;
        });
        const route = await startNativeReadTransportFixture(observed, {
          diagnostics: {
            record: (event): void => {
              diagnostics.push(event);
            },
          },
        });
        try {
          const identity = await admittedTransportIdentity(route);
          const accepted = route.root();
          route.root
            .mockImplementationOnce(() => accepted)
            .mockImplementationOnce(() => {
              if (change === "technical") throw new TypeError("PRIVATE_ROOT_POSTFLIGHT_FAILURE");
              return { ...accepted, canonicalRoot: "/changed-root" };
            });
          const result = await route.call("readBytes", {
            identity,
            ordinal: 1,
            relativePath: "fixture.ts",
            purpose: "native-tool-io",
          });
          expect(result.status).toBe(change === "technical" ? 502 : 409);
          expect(result.nativeBytes).toBeUndefined();
          expect(captured).toBeDefined();
          expect(captured?.every((byte) => byte === 0)).toBe(true);
          expect(nativeTransportVerdict(result.body)).toMatchObject({ ok: false });
          expect(f.process).toHaveBeenCalledOnce();
          expect(
            nativeTransportVerdict(
              (await route.call("close", { identity, outcome: "completed" })).body,
            ),
          ).toEqual({ ok: false });
          expect(diagnostics).toHaveLength(change === "technical" ? 1 : 0);
          expect(JSON.stringify({ events: f.activity.events, diagnostics })).not.toMatch(
            /PRIVATE_ROOT_POSTFLIGHT_FAILURE|PRIVATE_PARENT_NATIVE_BYTES|fixture\.ts/u,
          );
        } finally {
          await stopNativeBridge(f, route.fixture);
        }
      },
    );

    it.each(["head", "expired", "withdrawn"] as const)(
      "refuses stale %s authority over HTTP before starting a helper",
      async (change) => {
        const f = physicalFixture(undefined, FIXTURE_RUN_ID);
        const route = await startNativeReadTransportFixture(f);
        try {
          const identity = await admittedTransportIdentity(route);
          if (change === "head") f.readHead.mockReturnValue("2".repeat(40));
          else if (change === "expired")
            vi.setSystemTime(new Date(Date.parse(f.authority.trusted.expiresAt) + 1));
          else f.authority.registry.revoke(f.authority.minted.authorityRef);
          expect(
            nativeTransportVerdict(
              (
                await route.call("readBytes", {
                  identity,
                  ordinal: 1,
                  relativePath: "fixture.ts",
                  purpose: "native-tool-io",
                })
              ).body,
            ).ok,
          ).toBe(false);
          expect(f.process).not.toHaveBeenCalled();
          expect(
            nativeTransportVerdict(
              (await route.call("close", { identity, outcome: "failed" })).body,
            ),
          ).toEqual({ ok: false });
        } finally {
          await stopNativeBridge(f, route.fixture);
        }
      },
    );

    it("refuses copied identities, ordinal replay and sensitive paths without duplicate effects", async () => {
      const f = physicalFixture(undefined, FIXTURE_RUN_ID);
      const route = await startNativeReadTransportFixture(f);
      try {
        const identity = await admittedTransportIdentity(route);
        const request = {
          identity,
          ordinal: 1,
          relativePath: "fixture.ts",
          purpose: "native-tool-io",
        };
        expect(
          nativeTransportVerdict(
            (
              await route.call("stat", {
                ...request,
                identity: { ...identity, invocationId: "0".repeat(32) },
              })
            ).body,
          ).ok,
        ).toBe(false);
        expect(nativeTransportFrame(await route.call("stat", request)).status).toBe("ok");
        expect(nativeTransportVerdict((await route.call("stat", request)).body).ok).toBe(false);
        expect(
          nativeTransportVerdict(
            (await route.call("readBytes", { ...request, ordinal: 2, relativePath: ".env" })).body,
          ).ok,
        ).toBe(false);
        expect(f.process).toHaveBeenCalledOnce();
        expect(
          nativeTransportVerdict((await route.call("close", { identity, outcome: "failed" })).body),
        ).toEqual({ ok: false });
      } finally {
        await stopNativeBridge(f, route.fixture);
      }
    });

    it.each(["head", "expired", "withdrawn"] as const)(
      "refuses private original IO with stale %s authority before the actual child starts",
      async (change) => {
        const f = physicalFixture();
        const fixture = await startBridgeFixture(
          f.facade,
          { maxInFlight: 1, requestDeadlineMs: 1000 },
          f.control,
        );
        try {
          const parent = fixture.runtime.toolBridge.nativeTextRead?.invocations;
          const begun = await parent?.begin(nativeInvocationInput());
          if (begun?.ok !== true || parent?.fileIO === undefined)
            throw new TypeError("Missing native IO");
          if (change === "head") f.readHead.mockReturnValue("2".repeat(40));
          else if (change === "expired")
            vi.setSystemTime(new Date(Date.parse(f.authority.trusted.expiresAt) + 1));
          else f.authority.registry.revoke(f.authority.minted.authorityRef);
          expect(
            (
              await parent.fileIO.readBytes(begun.identity, {
                ordinal: 1,
                relativePath: "fixture.ts",
                purpose: "native-tool-io",
              })
            ).ok,
          ).toBe(false);
          expect(f.process).not.toHaveBeenCalled();
          expect(await parent.close(begun.identity, "failed")).toBe(false);
        } finally {
          await stopNativeBridge(f, fixture);
        }
      },
    );
  },
);

function optionalRootAccess(control: StartBridgeControl | undefined): {
  readonly resolveWorkspaceRootAccess?: (() => WorkspaceRootAccess | undefined) | undefined;
} {
  return control?.resolveWorkspaceRootAccess === undefined
    ? {}
    : { resolveWorkspaceRootAccess: control.resolveWorkspaceRootAccess };
}

function originalReadTransportBody(
  phase: string,
  extra: Readonly<Record<string, unknown>> = {},
): string {
  return JSON.stringify({
    action: "native-read-invocation",
    phase,
    runId: FIXTURE_RUN_ID,
    ...extra,
  });
}

function originalReadTransportBegin(): {
  actionId: string;
  idempotencyKey: string;
  relativePath: string;
  context: CodingToolNativeReadBeginInput["context"];
  runId?: string;
} {
  return {
    actionId: "ses_tool:original-read",
    idempotencyKey: "ses_tool:original-read",
    relativePath: "fixture.ts",
    context: {
      sessionID: "ses_tool",
      messageID: "msg_original",
      id: "original-read",
      agent: "build",
    },
  };
}

it("admits a genuine ready native read parent over the existing HTTP dispatch boundary", async () => {
  const f = nativeBridgeFixture("PRIVATE_PARENT_ROUTE", undefined, 1, false, FIXTURE_RUN_ID);
  const fixture = await startBridgeFixture(
    f.facade,
    { maxInFlight: 1, requestDeadlineMs: 5000 },
    {
      ...f.control,
      resolveWorkspaceRootAccess: () => ({
        kind: "managed-task",
        canonicalRoot: f.authority.root,
        repositoryRoot: f.authority.root,
        fs: nodeWorkspaceFs,
      }),
    },
  );
  const call = (
    phase: string,
    extra: Readonly<Record<string, unknown>>,
  ): ReturnType<OpenCodeRuntimeComposition["toolBridge"]["handle"]> =>
    fixture.runtime.toolBridge.handle({
      method: "POST",
      headers: new Headers({
        authorization: `Bearer ${f.authority.minted.toolFacadeCapability}`,
      }),
      body: originalReadTransportBody(phase, extra),
    });
  try {
    const result = await call("begin", originalReadTransportBegin());
    expect(result.status).toBe(200);
    const { identity } = JSON.parse(result.body) as { identity: Readonly<Record<string, string>> };
    expect(identity).toMatchObject({ actionId: "ses_tool:original-read" });
    expect((await call("close", { identity, outcome: "completed" })).body).toBe('{"ok":true}');
    expect(f.authority.minted.authorityRef.runId).toBe(FIXTURE_RUN_ID);
    expect(JSON.stringify(f.activity.events)).not.toContain("PRIVATE_PARENT_ROUTE");
  } finally {
    await stopNativeBridge(f, fixture);
  }
});

type NativeTransportFixture = Awaited<ReturnType<typeof startNativeReadTransportFixture>>;
async function startNativeReadTransportFixture(
  f: NativeBridgeFixture,
  extra: StartBridgeControl = {},
  deadline = 5000,
): Promise<{
  fixture: Awaited<ReturnType<typeof startBridgeFixture>>;
  root: ReturnType<typeof vi.fn<() => WorkspaceRootAccess>>;
  call: (
    phase: string,
    extra?: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ) => ReturnType<OpenCodeRuntimeComposition["toolBridge"]["handle"]>;
}> {
  const root = vi.fn<() => WorkspaceRootAccess>(() => ({
    kind: "managed-task",
    canonicalRoot: f.authority.root,
    repositoryRoot: f.authority.root,
    fs: nodeWorkspaceFs,
  }));
  const fixture = await startBridgeFixture(
    f.facade,
    { maxInFlight: 1, requestDeadlineMs: deadline },
    { ...f.control, ...extra, resolveWorkspaceRootAccess: root },
  );
  return {
    fixture,
    root,
    call: (phase, extra, signal) =>
      fixture.runtime.toolBridge.handle({
        method: "POST",
        headers: new Headers({
          authorization: `Bearer ${f.authority.minted.toolFacadeCapability}`,
        }),
        body: originalReadTransportBody(phase, extra ?? {}),
        ...(signal === undefined ? {} : { signal }),
      }),
  };
}

async function admittedTransportIdentity(
  route: NativeTransportFixture,
): Promise<CodingToolNativeReadIdentity> {
  const result = await route.call("begin", originalReadTransportBegin());
  expect(result.status).toBe(200);
  const value = JSON.parse(result.body) as { ok: boolean; identity: CodingToolNativeReadIdentity };
  expect(value.ok).toBe(true);
  expect(value.identity.invocationId).toBeTypeOf("string");
  return value.identity;
}

function nativeTransportFrame(
  result: Awaited<ReturnType<OpenCodeRuntimeComposition["toolBridge"]["handle"]>>,
): Extract<ReturnType<typeof decodeSecureWorkspaceNativeResponse>, { status: "ok" }> {
  expect(result.status).toBe(200);
  if (result.nativeBytes === undefined) throw new TypeError("Missing native frame");
  const frame = decodeSecureWorkspaceNativeResponse(result.nativeBytes);
  if (frame.status !== "ok") throw new TypeError("Expected successful native frame");
  return frame;
}

it.each(["session", "unknown-run", "root", "cancelled"] as const)(
  "rejects %s Read transport admission without authority charge",
  async (change) => {
    const f = nativeBridgeFixture("PRIVATE_REFUSED_ADMISSION", undefined, 1, false, FIXTURE_RUN_ID);
    const charge = vi.spyOn(f.authority.authority, "resolveCapabilityForDelegation");
    const route = await startNativeReadTransportFixture(f);
    const packet = originalReadTransportBegin();
    const cancelled = new AbortController();
    if (change === "session") packet.context = { ...packet.context, sessionID: "other-session" };
    if (change === "unknown-run") packet.runId = "not-the-accepted-run";
    if (change === "root")
      route.root.mockReturnValue({
        kind: "managed-task",
        canonicalRoot: "/not-accepted",
        repositoryRoot: f.authority.root,
        fs: nodeWorkspaceFs,
      });
    if (change === "cancelled") cancelled.abort();
    try {
      expect(
        nativeTransportVerdict((await route.call("begin", packet, cancelled.signal)).body).ok,
      ).toBe(false);
      expect(charge).not.toHaveBeenCalled();
      expect(f.process).not.toHaveBeenCalled();
    } finally {
      await stopNativeBridge(f, route.fixture);
    }
  },
);

it("does not return a parent admitted while the accepted root changed across await", async () => {
  const f = nativeBridgeFixture("PRIVATE_POSTAWAIT_ROOT", undefined, 1, false, FIXTURE_RUN_ID);
  const owned = f.facade.nativeTextRead;
  const original = owned?.invocations;
  if (owned === undefined || original === undefined)
    throw new TypeError("Missing actual native facet");
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const reached = vi.fn();
  const begin = original.begin;
  const facade = {
    ...f.facade,
    nativeTextRead: {
      ...owned,
      invocations: {
        ...original,
        begin: async (
          input: CodingToolNativeReadBeginInput,
        ): Promise<Awaited<ReturnType<typeof begin>>> => {
          const result = await begin(input);
          reached();
          await held;
          return result;
        },
      },
    },
  };
  const route = await startNativeReadTransportFixture({ ...f, facade });
  const pending = route.call("begin", originalReadTransportBegin());
  try {
    await vi.waitFor(() => {
      expect(reached).toHaveBeenCalledOnce();
    });
    route.root.mockReturnValue({
      kind: "managed-task",
      canonicalRoot: "/changed-after-admission",
      repositoryRoot: f.authority.root,
      fs: nodeWorkspaceFs,
    });
    release();
    expect(JSON.parse((await pending).body)).toEqual({ ok: false, reason: "dispatch-refused" });
    expect(await route.fixture.runtime.manager.stop(FIXTURE_RUN_ID)).toMatchObject({ ok: true });
    expect(f.process).not.toHaveBeenCalled();
  } finally {
    release();
    await pending;
    await stopNativeBridge(f, route.fixture);
  }
});

it.each([
  "accessor",
  "inherited",
  "symbol",
  "extra",
  "context-accessor",
  "context-extra",
  "range-stat",
] as const)("captures Read transport data without trusting %s fields", async (kind) => {
  const { copyNativeReadTransportPacket } = await import("./opencodeRuntimeComposition.js");
  const getter = vi.fn(() => "PRIVATE_ACCESSOR");
  const packet: Record<string | symbol, unknown> = JSON.parse(
    originalReadTransportBody("begin", originalReadTransportBegin()),
  ) as Record<string, unknown>;
  if (kind === "accessor") Object.defineProperty(packet, "actionId", { get: getter });
  if (kind === "inherited") Object.setPrototypeOf(packet, { authority: "not-owned" });
  if (kind === "symbol") packet[Symbol("authority")] = "not-owned";
  if (kind === "extra") packet.workspaceRoot = "/not-owned";
  if (kind === "context-accessor")
    Object.defineProperty(packet.context, "sessionID", { get: getter });
  if (kind === "context-extra")
    packet.context = { ...(packet.context as object), guard: "not-owned" };
  if (kind === "range-stat") {
    Object.assign(packet, {
      phase: "stat",
      identity: { actionId: "a", idempotencyKey: "a", invocationId: "b" },
      ordinal: 1,
      purpose: "native-tool-io",
      range: { offset: 0, length: 1 },
    });
    delete packet.actionId;
    delete packet.idempotencyKey;
    delete packet.context;
  }
  expect(copyNativeReadTransportPacket(packet)).toBeUndefined();
  expect(getter).not.toHaveBeenCalled();
});

function nativeTransportVerdict(body: string): { readonly ok: boolean } {
  return JSON.parse(body) as { readonly ok: boolean };
}

it("logs technical root acquisition failure and starts no canonical Read effect", async () => {
  const f = nativeBridgeFixture("PRIVATE_ROOT_ACQUISITION", undefined, 1, false, FIXTURE_RUN_ID);
  const charge = vi.spyOn(f.authority.authority, "resolveCapabilityForDelegation");
  const diagnostics: ServerDiagnosticRecord[] = [];
  const route = await startNativeReadTransportFixture(f, {
    diagnostics: {
      record: (event): void => {
        diagnostics.push(event);
      },
    },
  });
  route.root.mockImplementationOnce(() => {
    throw new TypeError("PRIVATE_ROOT_ACQUISITION_FAILURE");
  });
  try {
    const result = await route.call("begin", originalReadTransportBegin());
    expect(result.status).toBe(502);
    expect(nativeTransportVerdict(result.body)).toMatchObject({ ok: false });
    expect(charge).not.toHaveBeenCalled();
    expect(f.process).not.toHaveBeenCalled();
    expect(diagnostics).toHaveLength(1);
    expect(JSON.stringify(diagnostics)).not.toContain("PRIVATE_ROOT_ACQUISITION_FAILURE");
  } finally {
    await stopNativeBridge(f, route.fixture);
  }
});

function observeNativeReadBytes(
  f: NativeBridgeFixture,
  captured: (bytes: Uint8Array) => void,
): NativeBridgeFixture {
  const selected = f.facade.nativeTextRead;
  const parent = selected?.invocations;
  const io = parent?.fileIO;
  if (selected === undefined || parent === undefined || io === undefined)
    throw new TypeError("Missing actual native file producer");
  return {
    ...f,
    facade: {
      ...f.facade,
      nativeTextRead: {
        ...selected,
        invocations: {
          ...parent,
          fileIO: {
            ...io,
            readBytes: async (identity, input): ReturnType<typeof io.readBytes> => {
              const result = await io.readBytes(identity, input);
              if (result.ok) captured(result.bytes);
              return result;
            },
          },
        },
      },
    },
  };
}

// S02/S03 (#3904, ADR-0137 D10): the run that continues a task's retained session. The composition
// seeds the run's private database from the task's entry before the runtime starts, binds the
// started runtime to the retained (or forked) session, proves the gateway route in a scratch
// session, shows only what the run adds, and retains the database of a run that settled normally.
describe.each(["native", "direct", "code-mode"] as const)("%s session continuity", (profile) => {
  const TASK = "task-continued";

  interface StoreCalls {
    readonly checkouts: Parameters<RetainedSessionStore["checkout"]>[0][];
    readonly retains: Parameters<RetainedSessionStore["retain"]>[0][];
    readonly removed: string[];
    readonly wakePredecessor: ("fenced" | "restored")[];
    readonly seededDirectoryExisted: boolean[];
    readonly freshRecorded: [string, string][];
  }

  function continuedWorld(
    options: {
      sessions?: string[];
      retainedSessionId?: string;
      checkout?: ReturnType<RetainedSessionStore["checkout"]>;
      retain?: ReturnType<RetainedSessionStore["retain"]>;
      messages?: readonly Record<string, unknown>[];
      forkedSessionId?: string;
      /** False leaves every session route to the fixture's own, as for a run that continues nothing. */
      serveSessions?: boolean;
      listFails?: boolean;
      /** The run's row cannot take the fresh-session notice (a locked or failing store). */
      noticeFails?: boolean;
      activityLog?: ReturnType<typeof createBufferedServerLogSink>;
    } = {},
  ): { readonly continuity: FixtureContinuity; readonly calls: StoreCalls } {
    const calls: StoreCalls = {
      checkouts: [],
      retains: [],
      removed: [],
      wakePredecessor: [],
      seededDirectoryExisted: [],
      freshRecorded: [],
    };
    const store: RetainedSessionStore = {
      checkout: (input) => {
        calls.checkouts.push(input);
        calls.seededDirectoryExisted.push(existsSync(dirname(input.destinationDatabase)));
        return (
          options.checkout ?? {
            ok: true,
            sessionId: options.retainedSessionId ?? "ses_tool",
            databaseBytes: 4096,
            messageCount: 4,
            ageMs: 60_000,
            memoryProvenance: { memories: [], complete: true },
            ...(input.purpose === "schedule-wake"
              ? {
                  fenceWakePredecessor: (): RetainedWakePredecessor => {
                    calls.wakePredecessor.push("fenced");
                    return {
                      scheduleModes: { aut_wake: "governed-assist" },
                      restore: (): void => {
                        calls.wakePredecessor.push("restored");
                      },
                    };
                  },
                }
              : {}),
          }
        );
      },
      retain: (input) => {
        calls.retains.push(input);
        return (
          options.retain ?? {
            ok: true,
            databaseBytes: 4096,
            messageCount: 6,
            subagentSessionCount: 0,
            entryCount: 1,
            prunedCount: 0,
            blockedCount: 0,
          }
        );
      },
      remove: (taskId) => {
        calls.removed.push(taskId);
      },
      prune: () => ({ expired: 0, orphaned: 0, invalid: 0, quota: 0, blocked: 0, entryCount: 0 }),
      readEntry: () => undefined,
      editEntry: () => ({ ok: false, reason: "no-retained-state" }),
      listTaskIds: () => [],
    };
    const service = createCodingSessionContinuity({
      store,
      taskOfRun: (runId) => (runId === FIXTURE_RUN_ID ? TASK : undefined),
      recordFreshSession: (runId, reason) => {
        if (options.noticeFails === true) throw new Error("SQLITE_BUSY: database is locked");
        calls.freshRecorded.push([runId, reason]);
      },
      activityLog: options.activityLog,
    });
    return {
      calls,
      continuity: {
        service,
        workspaceId: "workspace-continued",
        serveSessions: options.serveSessions ?? true,
        sessions: options.sessions ?? [options.retainedSessionId ?? "ses_tool"],
        // Messages of an earlier run that the history projection could not even parse: if the run
        // projected them it would fail its readiness, so a started run proves they were left out.
        messages: options.messages ?? [
          { id: "msg_earlier_1", type: "earlier-run-user-turn" },
          { id: "msg_earlier_2", type: "earlier-run-answer" },
        ],
        requests: [],
        ...(options.listFails === true ? { listFails: true } : {}),
        ...(options.forkedSessionId === undefined
          ? {}
          : { forkedSessionId: options.forkedSessionId }),
      },
    };
  }

  function continuityLines(
    log: ReturnType<typeof createBufferedServerLogSink>,
  ): Record<string, unknown>[] {
    return log.events
      .filter((event) => event.op === "coding-runtime.session-continuity")
      .map((event) => ({ ...event, ...(event.extra as Record<string, unknown>) }));
  }

  const tools = { readToolProfile: (): typeof profile => profile } as const;
  const facade = (): CodingToolFacade => ({
    execute: () => Promise.resolve({ status: "observed", evidence: [] }),
  });

  it("keeps a synthetic readiness answer outside a fresh full-history provider session", async () => {
    const world = continuedWorld({ sessions: [], messages: [] });
    const fixture = await startBridgeFixture(facade(), undefined, {
      ...tools,
      continuity: { ...world.continuity, freshReasoningHistory: true },
    });
    try {
      expect(world.calls.checkouts).toHaveLength(0);
      expect(world.continuity.requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
        "POST /api/session",
        "POST /api/session",
        "DELETE /api/session/ses_scratch_2",
      ]);
      expect(world.continuity.sessions).toEqual(["ses_scratch_1"]);
    } finally {
      await fixture.stop();
    }
  });

  // #4068: the retained store's owner-only copy would keep the confined tree's inherited grant out,
  // so the copy is handed to the run root's private, inherited DACL right after the checkout.
  it("hands a resumed run's database copy to its private run state before the runtime starts", async () => {
    const world = continuedWorld();
    world.continuity.service.declare(FIXTURE_RUN_ID, { kind: "resume", taskId: TASK });
    const order: string[] = [];
    const fixture = await startBridgeFixture(facade(), undefined, {
      ...tools,
      continuity: world.continuity,
      runStateAccess: {
        protectRoot: (path): void => {
          order.push(`protect ${path}`);
        },
        adoptCopy: (path): void => {
          order.push(`adopt ${path} ${String(world.calls.checkouts.length)}`);
        },
      },
    });
    try {
      const destination = world.calls.checkouts[0]?.destinationDatabase;
      expect(order).toEqual([
        `protect ${join(fixture.stateBaseRoot, FIXTURE_RUN_ID)}`,
        `adopt ${String(destination)} 1`,
      ]);
      expect(world.continuity.service.outcome(FIXTURE_RUN_ID)).toEqual({ kind: "resumed" });
    } finally {
      await fixture.stop();
    }
  });

  it("resumes the retained session: seeded before the start, proved in a scratch session, shown from what the run adds", async () => {
    const activityLog = createBufferedServerLogSink();
    const governedEvents: OpenCodeReconciliationEvent[] = [];
    const world = continuedWorld();
    world.continuity.service.declare(FIXTURE_RUN_ID, { kind: "resume", taskId: TASK });

    const fixture = await startBridgeFixture(facade(), undefined, {
      ...tools,
      continuity: world.continuity,
      activityLog,
      governedEvents,
    });
    try {
      // Seeded into the run's own private state, after that state exists and before the runtime ran.
      expect(world.calls.checkouts).toHaveLength(1);
      const [checkout] = world.calls.checkouts;
      expect(
        checkout?.destinationDatabase.endsWith(join(FIXTURE_RUN_ID, "state", "opencode.db")),
      ).toBe(true);
      expect(world.calls.seededDirectoryExisted).toEqual([true]);
      expect(checkout?.binding).toMatchObject({
        taskId: TASK,
        runtimeVersion: OPENCODE_VERSION,
        maxInputTokens: 61_440,
      });
      expect(checkout?.directory).toBe(fixture.preparation.env.KEIKO_CODING_WORKSPACE_ROOT);

      // The handshake runs in a scratch session that is removed again: the run holds one session,
      // no new session was created for the work, and the continued one carries no handshake turn.
      expect(world.continuity.requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
        "POST /api/session",
        "DELETE /api/session/ses_scratch_1",
      ]);
      expect(world.continuity.sessions).toEqual(["ses_tool"]);

      // Only the readiness creation event: the earlier run's messages were never projected.
      expect(governedEvents).toHaveLength(1);

      expect(world.continuity.service.outcome(FIXTURE_RUN_ID)).toEqual({ kind: "resumed" });
      const [line] = continuityLines(activityLog);
      expect(line).toMatchObject({
        action: "resume",
        outcome: "resumed",
        taskDigest: retainedSessionKey(TASK),
        databaseBytes: 4096,
        messageCount: 2,
        ageMs: 60_000,
        correlationId: FIXTURE_RUN_ID,
      });
      const written = activityLog.events.find(
        (event) => event.op === "coding-runtime.session-continuity",
      );
      expectActivityLogProof(
        "coding-runtime.session-continuity.emitted-line",
        formatActivityLogProofLine(written ?? {}),
      );
    } finally {
      await fixture.stop();
    }
  });

  // #4944: on Windows a virus scanner that holds one file made a finished run "recovery required".
  it("keeps a finished run's result and session while a program holds its private folder", async () => {
    const world = continuedWorld();
    world.continuity.service.declare(FIXTURE_RUN_ID, { kind: "resume", taskId: TASK });
    const fixture = await startBridgeFixture(facade(), undefined, {
      ...tools,
      continuity: world.continuity,
    });
    const runRoot = join(fixture.stateBaseRoot, FIXTURE_RUN_ID);
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    let refusals = 2;
    vi.mocked(rmSync).mockImplementation((path, options) => {
      if (path === runRoot && refusals > 0) {
        refusals -= 1;
        throw Object.assign(new Error("held"), { code: "EBUSY" });
      }
      actual.rmSync(path, options);
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      expect(await fixture.runtime.manager.stop(FIXTURE_RUN_ID, "succeeded")).toEqual({
        ok: true,
        status: "stopped",
      });
      expect(fixture.runtime.manager.health()).toEqual({ status: "stopped" });
      expect(world.calls.retains).toHaveLength(1);
      expect(existsSync(runRoot)).toBe(true);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(existsSync(runRoot)).toBe(true);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(existsSync(runRoot)).toBe(false);
      // Only the removal is repeated: a second pass over the session would drop the kept one.
      expect(world.calls.retains).toHaveLength(1);
      expect(world.calls.removed).toEqual([]);
    } finally {
      vi.useRealTimers();
      vi.mocked(rmSync).mockImplementation(actual.rmSync);
      await fixture.stop();
    }
  });

  it("forks the retained session through its end and removes the source from the run's database", async () => {
    const activityLog = createBufferedServerLogSink();
    const world = continuedWorld({
      retainedSessionId: "ses_source",
      forkedSessionId: "ses_tool",
    });
    world.continuity.service.declare(FIXTURE_RUN_ID, {
      kind: "fork",
      sourceTaskId: "task-source",
      boundary: { kind: "end" },
    });

    const fixture = await startBridgeFixture(facade(), undefined, {
      ...tools,
      continuity: world.continuity,
      activityLog,
    });
    try {
      expect(world.calls.checkouts[0]?.binding.taskId).toBe("task-source");
      expect(
        world.continuity.requests.slice(0, 2).map(({ method, path }) => `${method} ${path}`),
      ).toEqual(["POST /api/session/ses_source/fork", "DELETE /api/session/ses_source"]);
      expect(world.continuity.requests[0]?.body).toBe("{}");
      expect(world.continuity.sessions).toEqual(["ses_tool"]);
      expect(world.continuity.service.outcome(FIXTURE_RUN_ID)).toEqual({ kind: "forked" });
      expect(continuityLines(activityLog)).toMatchObject([
        {
          action: "fork",
          outcome: "forked",
          boundary: "end",
          taskDigest: retainedSessionKey(TASK),
          sourceTaskDigest: retainedSessionKey("task-source"),
        },
      ]);
    } finally {
      await fixture.stop();
    }
  });

  // #4698 review: a scheduled wake never starts fresh; its run fails before the runtime launches.
  it("fails a scheduled wake's readiness before launch when its entry is refused, and keeps it", async () => {
    const activityLog = createBufferedServerLogSink();
    const sessionCreateCalls: string[] = [];
    const world = continuedWorld({
      checkout: { ok: false, reason: "version-changed", removed: false },
      serveSessions: false,
      activityLog,
    });
    world.continuity.service.declare(FIXTURE_RUN_ID, {
      kind: "resume",
      taskId: TASK,
      scheduled: true,
    });

    const fixture = await startBridgeFixture(facade(), undefined, {
      ...tools,
      continuity: world.continuity,
      activityLog,
      sessionCreateCalls,
      expectedStart: { ok: false, failureCode: "protocol-schema-mismatch", retryable: false },
    });

    expect(sessionCreateCalls).toEqual([]);
    expect(world.calls.removed).toEqual([]);
    expect(world.continuity.service.outcome(FIXTURE_RUN_ID)).toEqual({
      kind: "blocked",
      reason: "version-changed",
    });
    expect(continuityLines(activityLog)).toMatchObject([
      { action: "resume", outcome: "blocked", reason: "version-changed", level: "warn" },
    ]);
    expect(fixture.runtime.manager.health().status).toBe("stopped");
  });

  it.each([
    ["transport failure", { listFails: true }],
    ["private session mismatch", { sessions: ["ses_tool", "ses_unexpected"] }],
  ] as const)(
    "preserves the retained entry when a scheduled wake fails to bind (%s)",
    async (_case, fault) => {
      const activityLog = createBufferedServerLogSink();
      const world = continuedWorld("sessions" in fault ? { sessions: [...fault.sessions] } : fault);
      world.continuity.service.declare(FIXTURE_RUN_ID, {
        kind: "resume",
        taskId: TASK,
        scheduled: true,
      });

      const fixture = await startBridgeFixture(facade(), undefined, {
        ...tools,
        continuity: world.continuity,
        activityLog,
        expectedStart: {
          ok: false,
          failureCode: "session-read-unavailable",
          retryable: false,
        },
      });

      expect(world.calls.checkouts).toHaveLength(1);
      expect(world.calls.removed).toEqual([]);
      expect(world.calls.retains).toEqual([]);
      const lines = continuityLines(activityLog);
      if ("listFails" in fault)
        expect(lines.shift()).toMatchObject({
          phase: "session-list",
          outcome: "retrying",
          httpStatus: 500,
        });
      expect(lines).toMatchObject([
        {
          action: "resume",
          outcome: "failed",
          reason: "sessions" in fault ? "session-mismatch" : "session-read-failed",
        },
        { action: "retain", outcome: "skipped", reason: "wake-blocked" },
      ]);
      expect(fixture.runtime.manager.health().status).toBe("stopped");
    },
  );

  it.each(["refused", "cancelled"] as const)(
    "leaves the retained entry untouched after a ready wake is %s before handing off",
    async (outcome) => {
      const activityLog = createBufferedServerLogSink();
      const world = continuedWorld({ retain: { ok: false, reason: "schema-unknown" } });
      world.continuity.service.declare(FIXTURE_RUN_ID, {
        kind: "resume",
        taskId: TASK,
        scheduled: true,
      });
      const { runtime, stop } = await startBridgeFixture(facade(), undefined, {
        ...tools,
        continuity: world.continuity,
        activityLog,
      });
      try {
        expect(world.continuity.service.outcome(FIXTURE_RUN_ID)).toEqual({ kind: "resumed" });
        const submitted = runtime.runPort.submitTask(
          FIXTURE_RUN_ID,
          "wake",
          undefined,
          undefined,
          undefined,
          "schedule-wake",
        );
        if (outcome === "cancelled") await runtime.runPort.abortTask(FIXTURE_RUN_ID);
        await expect(submitted).resolves.toBe(false);
        await expect(
          runtime.manager.stop(FIXTURE_RUN_ID, outcome === "cancelled" ? "cancelled" : "failed"),
        ).resolves.toMatchObject({ ok: true });

        expect(world.calls.wakePredecessor).toEqual([]);
        expect(world.calls.retains).toEqual([]);
        expect(world.calls.removed).toEqual([]);
        expect(continuityLines(activityLog).at(-1)).toMatchObject({
          correlationId: FIXTURE_RUN_ID,
          action: "retain",
          outcome: "skipped",
          reason: "wake-blocked",
        });
      } finally {
        await stop();
      }
    },
  );

  function giveWakeSomethingToFire(
    path: string,
    release: "confirmed" | "still-held" | "unheld" | "uncertain",
  ): void {
    const database = new DatabaseSync(path);
    try {
      database
        .prepare(
          "INSERT INTO automation (id, session_id, status, trigger, action, run_count) VALUES (?, ?, 'active', ?, ?, 0)",
        )
        .run(
          "aut_wake",
          "ses_tool",
          JSON.stringify({ type: "at", at: 1 }),
          JSON.stringify({ type: "prompt", prompt: "check", to: { session: "ses_tool" } }),
        );
      if (release === "unheld") {
        database.exec("DELETE FROM kv WHERE key = 'automation:leader'");
      } else if (release !== "confirmed") {
        const refusal = release === "still-held" ? "IGNORE" : "ABORT, 'lease-write-refused'";
        database.exec(
          `CREATE TRIGGER refuse_release BEFORE UPDATE ON kv BEGIN SELECT RAISE(${refusal}); END`,
        );
      }
    } finally {
      database.close();
    }
  }

  it.runIf(profile === "native")(
    "does not release the Wake lease while Stop waits for its revocation barrier",
    async () => {
      const world = continuedWorld();
      world.continuity.service.declare(FIXTURE_RUN_ID, {
        kind: "resume",
        taskId: TASK,
        scheduled: true,
      });
      const instructionsBlocked = deferred<undefined>();
      const instructions = deferred<boolean>();
      const barrierEntered = deferred<undefined>();
      const barrier = deferred<boolean>();
      let holdInstructions = false;
      const { runtime, stop } = await startBridgeFixture(facade(), undefined, {
        ...tools,
        continuity: world.continuity,
        repositoryInstructions: {
          materializeForRun: () => {
            if (!holdInstructions) return Promise.resolve(false);
            instructionsBlocked.resolve(undefined);
            return instructions.promise;
          },
        },
        revokeRuntime: () => {
          barrierEntered.resolve(undefined);
          return barrier.promise;
        },
      });
      try {
        const path = world.calls.checkouts[0]?.destinationDatabase;
        if (path === undefined) throw new Error("scheduled test run did not check out its session");
        giveWakeSomethingToFire(path, "confirmed");
        holdInstructions = true;
        const submitted = runtime.runPort.submitTask(
          FIXTURE_RUN_ID,
          "wake",
          undefined,
          undefined,
          undefined,
          "schedule-wake",
        );
        await instructionsBlocked.promise;
        const stopping = runtime.manager.stop(FIXTURE_RUN_ID);
        await barrierEntered.promise;
        instructions.resolve(false);
        await expect(submitted).resolves.toBe(false);
        expect(world.calls.wakePredecessor).toEqual([]);
        barrier.resolve(true);
        await expect(stopping).resolves.toMatchObject({ ok: true });
        expect(world.calls.retains).toEqual([]);
      } finally {
        instructions.resolve(false);
        barrier.resolve(true);
        await stop();
      }
    },
  );

  it.each([
    {
      release: "confirmed",
      steps: ["fenced"],
      retained: 1,
      outcome: "refused",
      reason: "schema-unknown",
    },
    {
      release: "still-held",
      steps: ["fenced", "restored"],
      retained: 0,
      outcome: "skipped",
      reason: "wake-blocked",
    },
    {
      release: "unheld",
      steps: ["fenced"],
      retained: 0,
      outcome: "refused",
      reason: "wake-handoff-uncertain",
    },
    {
      release: "uncertain",
      steps: ["fenced"],
      retained: 0,
      outcome: "refused",
      reason: "wake-handoff-uncertain",
    },
  ] as const)(
    "restores the predecessor only if the lease write confirms it did not release ($release)",
    async ({ release, steps, retained, outcome, reason }) => {
      const activityLog = createBufferedServerLogSink();
      const world = continuedWorld({ retain: { ok: false, reason: "schema-unknown" } });
      world.continuity.service.declare(FIXTURE_RUN_ID, {
        kind: "resume",
        taskId: TASK,
        scheduled: true,
      });
      const { runtime, stop } = await startBridgeFixture(facade(), undefined, {
        ...tools,
        continuity: world.continuity,
        activityLog,
      });
      try {
        const path = world.calls.checkouts[0]?.destinationDatabase;
        if (path === undefined) throw new Error("scheduled test run did not check out its session");
        giveWakeSomethingToFire(path, release);

        await expect(
          runtime.runPort.submitTask(
            FIXTURE_RUN_ID,
            "wake",
            undefined,
            undefined,
            undefined,
            "schedule-wake",
          ),
        ).resolves.toBe(release === "confirmed");
        await expect(runtime.manager.stop(FIXTURE_RUN_ID, "failed")).resolves.toMatchObject({
          ok: true,
        });

        expect(world.calls.wakePredecessor).toEqual(steps);
        expect(world.calls.retains).toHaveLength(retained);
        if (retained === 1) {
          expect(world.calls.retains[0]).toMatchObject({
            wakePredecessor: { scheduleModes: { aut_wake: "governed-assist" } },
          });
        }
        expect(world.calls.removed).toEqual([]);
        expect(continuityLines(activityLog).at(-1)).toMatchObject({
          correlationId: FIXTURE_RUN_ID,
          action: "retain",
          outcome,
          reason,
        });
      } finally {
        await stop();
      }
    },
  );

  it("preserves the retained entry when a fallback session also fails readiness", async () => {
    const activityLog = createBufferedServerLogSink();
    const world = continuedWorld({
      checkout: { ok: false, reason: "copy-failed", removed: false },
      serveSessions: false,
    });
    world.continuity.service.declare(FIXTURE_RUN_ID, { kind: "resume", taskId: TASK });
    const sessionCreateCalls: string[] = [];

    await startBridgeFixture(facade(), undefined, {
      ...tools,
      continuity: world.continuity,
      sessionLocation: { created: "wrong" },
      activityLog,
      sessionCreateCalls,
      expectedStart: { ok: false, failureCode: "protocol-schema-mismatch", retryable: false },
    });

    expect(sessionCreateCalls).toEqual(["ses_tool"]);
    expect(world.calls.removed).toEqual([]);
    expect(world.calls.retains).toEqual([]);
    expect(continuityLines(activityLog)).toMatchObject([
      { action: "resume", outcome: "failed", reason: "copy-failed" },
      { action: "retain", outcome: "skipped", reason: "no-session" },
    ]);
  });

  // #4698 lab audit: the notice is bookkeeping about a session that exists; it never fails the run.
  it("starts the fresh session even when its notice cannot be recorded, and records that once", async () => {
    const activityLog = createBufferedServerLogSink();
    const sessionCreateCalls: string[] = [];
    const world = continuedWorld({
      checkout: { ok: false, reason: "version-changed", removed: true },
      serveSessions: false,
      noticeFails: true,
      activityLog,
    });
    world.continuity.service.declare(FIXTURE_RUN_ID, { kind: "resume", taskId: TASK });

    const fixture = await startBridgeFixture(facade(), undefined, {
      ...tools,
      continuity: world.continuity,
      activityLog,
      sessionCreateCalls,
    });
    try {
      expect(sessionCreateCalls).toEqual(["ses_tool"]);
      expect(world.calls.freshRecorded).toEqual([]);
      expect(continuityLines(activityLog)).toMatchObject([
        { action: "resume", outcome: "refused", reason: "version-changed" },
        { action: "notice", outcome: "failed", level: "warn" },
      ]);
    } finally {
      await fixture.stop();
    }
  });

  it("starts a fresh session with the task's history when the entry is refused, and says why", async () => {
    const activityLog = createBufferedServerLogSink();
    const sessionCreateCalls: string[] = [];
    const world = continuedWorld({
      checkout: { ok: false, reason: "version-changed", removed: true },
      serveSessions: false,
    });
    world.continuity.service.declare(FIXTURE_RUN_ID, { kind: "resume", taskId: TASK });

    const fixture = await startBridgeFixture(facade(), undefined, {
      ...tools,
      continuity: world.continuity,
      activityLog,
      sessionCreateCalls,
    });
    try {
      // The fixture's own routes answered: a new session was created, as for any fresh run.
      expect(sessionCreateCalls).toEqual(["ses_tool"]);
      expect(world.continuity.requests).toEqual([]);
      // #4698 review: the notice is recorded with the run once that fresh session exists.
      expect(world.calls.freshRecorded).toEqual([[FIXTURE_RUN_ID, "runtime-changed"]]);
      expect(world.continuity.service.outcome(FIXTURE_RUN_ID)).toEqual({
        kind: "fresh",
        reason: "version-changed",
      });
      expect(continuityLines(activityLog)).toMatchObject([
        { action: "resume", outcome: "refused", reason: "version-changed", level: "warn" },
      ]);
    } finally {
      await fixture.stop();
    }
  });

  it.each(["resume", "fork"] as const)(
    "fails %s readiness when the private copy holds an unexpected session",
    async (kind) => {
      const activityLog = createBufferedServerLogSink();
      const world = continuedWorld({ sessions: ["ses_tool", "ses_unexpected"] });
      world.continuity.service.declare(
        FIXTURE_RUN_ID,
        kind === "resume"
          ? { kind, taskId: TASK }
          : { kind, sourceTaskId: "task-source", boundary: { kind: "end" } },
      );
      const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };

      const fixture = await startBridgeFixture(facade(), undefined, {
        ...tools,
        continuity: world.continuity,
        activityLog,
        diagnostics,
        expectedStart: { ok: false, failureCode: "session-read-unavailable", retryable: false },
      });

      // The failed binding, then the disposal of the run that never started: it retains nothing.
      expect(continuityLines(activityLog)).toMatchObject([
        { action: kind, outcome: "failed", reason: "session-mismatch" },
        { action: "retain", outcome: "skipped", reason: "no-session" },
      ]);
      // The failed run never bound the copy. Corruption of the original is checked by checkout.
      expect(world.calls.removed).toEqual([]);
      expect(fixture.runtime.manager.health().status).toBe("stopped");
    },
  );

  function afterMcpCall(): ReturnType<typeof continuedWorld> {
    const world = continuedWorld({
      messages: [
        { id: "msg_user", type: "user", time: { created: 1 }, text: "PRIVATE_TASK" },
        {
          id: "msg_assistant",
          type: "assistant",
          time: { created: 2 },
          content: [
            {
              type: "tool",
              id: "call_1",
              name: "mcp_lookup",
              executed: true,
              native: {},
              time: { created: 3, ran: 4, completed: 5 },
              state: {
                status: "completed",
                input: {},
                content: [{ type: "text", text: "PRIVATE_RESULT" }],
              },
            },
          ],
        },
      ],
    });
    world.continuity.service.declare(FIXTURE_RUN_ID, { kind: "resume", taskId: TASK });
    return world;
  }

  const json = { "content-type": "application/json" };
  it.each([
    [
      "restarting server",
      (): Response => {
        throw socketFailure("ECONNREFUSED");
      },
      "unavailable",
      { errorClass: "TypeError", transportCode: "ECONNREFUSED" },
    ],
    [
      "connection reset",
      (): Response => {
        throw socketFailure("ECONNRESET");
      },
      "unavailable",
      { errorClass: "TypeError", transportCode: "ECONNRESET" },
    ],
    [
      "request deadline",
      (): Response => {
        throw new DOMException("PRIVATE_TIMEOUT", "TimeoutError");
      },
      "timeout",
      { errorClass: "TimeoutError" },
    ],
    [
      "HTTP error",
      (): Response => new Response("PRIVATE_HTTP", { status: 503 }),
      "unavailable",
      { httpStatus: 503, errorClass: "OpenCodeV2HttpStatusError" },
    ],
    [
      "short body",
      (): Response => new Response('{"data":[]}', { headers: { ...json, "content-length": "31" } }),
      "incomplete",
      { httpStatus: 200, errorClass: "Error" },
    ],
    [
      "invalid body",
      (): Response => new Response('{"data":PRIVATE_BAD_JSON', { headers: json }),
      "invalid",
      { httpStatus: 200, errorClass: "Error", causeChain: ["SyntaxError"] },
    ],
    [
      "wrong shape",
      (): Response => new Response('{"data":false}', { headers: json }),
      "invalid",
      { httpStatus: 200, errorClass: "Error" },
    ],
    [
      "oversize body",
      (): Response =>
        new Response("PRIVATE_LARGE", {
          headers: { ...json, "content-length": String(OPENCODE_HISTORY_RESPONSE_MAX_BYTES + 1) },
        }),
      "oversized",
      { httpStatus: 200, errorClass: "Error" },
    ],
  ] as const)(
    "preserves the task and identifies %s on a resume after MCP",
    async (_case, respond, kind, expected) => {
      const activityLog = createBufferedServerLogSink();
      const world = afterMcpCall();
      const answer = vi.fn(respond);
      const fixture = await startBridgeFixture(facade(), undefined, {
        ...tools,
        activityLog,
        continuity: { ...world.continuity, messageResponse: answer },
        expectedStart: { ok: false, failureCode: "session-read-" + kind, retryable: false },
      });
      const repeat = [
        "restarting server",
        "connection reset",
        "request deadline",
        "HTTP error",
        "short body",
      ].includes(_case);
      expect(answer).toHaveBeenCalledTimes(repeat ? 2 : 1);
      expect(fixture.runtime.manager.health().status).toBe("stopped");
      const failed = activityLog.events.find(
        (event) => event.op === "coding-runtime.session-continuity" && event.level === "warn",
      );
      if (failed === undefined) throw new Error("Missing failed continuation");
      const persisted = formatActivityLogProofLine(failed);
      const line = expectActivityLogProof(
        "coding-runtime.session-continuity.emitted-line",
        persisted,
      );
      expect(persisted).not.toContain("PRIVATE_");
      expect(line).toMatchObject({
        action: "resume",
        phase: "session-messages",
        elapsedMs: expect.any(Number) as number,
        readFailure: "session-read-" + kind,
        correlationId: FIXTURE_RUN_ID,
        ...expected,
      });
      if (!("httpStatus" in expected)) expect(line).not.toHaveProperty("httpStatus");
      expect(world.calls.removed).toEqual([]);
      expect(world.calls.retains).toEqual([]);
      expect(world.continuity.requests).toEqual([]);
      expect(JSON.stringify(activityLog.events)).not.toContain("PRIVATE_");
    },
  );

  it("repeats one complete message page if a real loopback reply ends mid-body", async () => {
    const world = afterMcpCall();
    const activityLog = createBufferedServerLogSink();
    const signals: (AbortSignal | null | undefined)[] = [];
    const paths: (string | undefined)[] = [];
    let interrupt: (() => void) | undefined;
    const server = createServer((request, response) => {
      paths.push(request.url);
      const body = JSON.stringify({ data: [...world.continuity.messages].reverse() });
      response.writeHead(200, { ...json, "content-length": Buffer.byteLength(body) });
      if (paths.length > 1) return response.end(body);
      response.write(body.slice(0, Math.floor(body.length / 2)));
      interrupt = (): void => {
        response.destroy();
      };
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("Missing test port");
      const origin = `http://127.0.0.1:${String(address.port)}`;
      let reply: Response | undefined;
      const fixture = await startBridgeFixture(facade(), undefined, {
        ...tools,
        activityLog,
        continuity: {
          ...world.continuity,
          messageResponse: () => {
            if (reply === undefined) throw new Error("Missing message response");
            return reply;
          },
        },
        async observeRuntimeRequest(url, init) {
          if (requestPath(url) !== "/api/session/ses_tool/message") return;
          signals.push(init?.signal);
          const page = new URL(url instanceof Request ? url.url : url);
          reply = await fetch(new URL(page.pathname + page.search, origin), {
            signal: init?.signal ?? null,
          });
          if (paths.length === 1) interrupt?.();
        },
      });
      try {
        // Later history refreshes have their own request clocks. Only the interrupted page repeats.
        expect(signals[0]).toBeInstanceOf(AbortSignal);
        expect(signals[1]).toBe(signals[0]);
        expect(signals.filter((signal) => signal === signals[0])).toHaveLength(2);
        expect(paths[0]).toBe(paths[1]);
        expect(world.calls.checkouts).toHaveLength(1);
        expect(world.calls.removed).toEqual([]);
        expect(continuityLines(activityLog)).toMatchObject([
          {
            outcome: "retrying",
            phase: "session-messages",
            httpStatus: 200,
            readFailure: "session-read-incomplete",
            transportCode: "UND_ERR_SOCKET",
            elapsedMs: expect.any(Number) as number,
          },
          { outcome: "resumed", messageCount: 2 },
        ]);
        expect(JSON.stringify(activityLog.events)).not.toContain("PRIVATE_");
      } finally {
        await fixture.stop();
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  });

  it("does not mistake an empty server after restart for the retained task", async () => {
    const activityLog = createBufferedServerLogSink();
    const world = afterMcpCall();
    const createCalls: string[] = [];
    await startBridgeFixture(facade(), undefined, {
      ...tools,
      activityLog,
      sessionCreateCalls: createCalls,
      continuity: { ...world.continuity, sessions: [] },
      expectedStart: { ok: false, failureCode: "session-read-unavailable", retryable: false },
    });
    expect(createCalls).toEqual([]);
    expect(world.calls.removed).toEqual([]);
    expect(world.calls.retains).toEqual([]);
    expect(continuityLines(activityLog)).toMatchObject([
      {
        action: "resume",
        outcome: "failed",
        reason: "session-mismatch",
        readFailure: "session-read-unavailable",
      },
      { action: "retain", outcome: "skipped", reason: "no-session" },
    ]);
  });

  function socketFailure(code: string): Error {
    return new TypeError("fetch failed", {
      cause: Object.assign(new Error("private socket detail"), { code }),
    });
  }

  it.each([
    ["/api/session", "ECONNRESET"],
    ["/api/session/ses_tool/message", "UND_ERR_SOCKET"],
    ["/api/session/ses_tool/message", "EPIPE"],
  ])("repeats only a dropped continuity GET %s once on %s", async (path, code) => {
    const activityLog = createBufferedServerLogSink();
    const world = afterMcpCall();
    const attempts: RequestInit[] = [];
    const fixture = await startBridgeFixture(facade(), undefined, {
      ...tools,
      continuity: world.continuity,
      activityLog,
      observeRuntimeRequest: (url, init) => {
        if (requestPath(url) === path && init?.method === "GET") {
          attempts.push(init);
          if (attempts.length === 1) return Promise.reject(socketFailure(code));
        }
        return Promise.resolve();
      },
    });
    try {
      expect(attempts.length).toBeGreaterThanOrEqual(2);
      expect(attempts[1]?.signal).toBe(attempts[0]?.signal);
      expect(attempts[1]?.signal).toBeInstanceOf(AbortSignal);
      expect(new Headers(attempts[1]?.headers).has("authorization")).toBe(true);
      expect(world.calls.checkouts).toHaveLength(1);
      expect(world.continuity.service.outcome(FIXTURE_RUN_ID)).toEqual({ kind: "resumed" });
      expect(continuityLines(activityLog)).toMatchObject([
        {
          action: "resume",
          outcome: "retrying",
          transportCode: code,
          phase: path === "/api/session" ? "session-list" : "session-messages",
          elapsedMs: expect.any(Number) as number,
          errorClass: "TypeError",
          correlationId: FIXTURE_RUN_ID,
        },
        { action: "resume", outcome: "resumed" },
      ]);
      expect(JSON.stringify(activityLog.events)).not.toContain("private socket detail");
    } finally {
      await fixture.stop();
    }
  });

  it.each([
    ["ECONNRESET", 2],
    ["EACCES", 1],
    ["EPERM", 1],
    ["ETIMEDOUT", 2],
    ["UNLISTED", 1],
  ] as const)(
    "fails a persistent continuity GET on %s with the original evidence",
    async (code, count) => {
      const activityLog = createBufferedServerLogSink();
      const world = continuedWorld();
      world.continuity.service.declare(FIXTURE_RUN_ID, { kind: "resume", taskId: TASK });
      let requests = 0;
      const fixture = await startBridgeFixture(facade(), undefined, {
        ...tools,
        continuity: world.continuity,
        activityLog,
        expectedStart: {
          ok: false,
          failureCode: code === "ETIMEDOUT" ? "session-read-timeout" : "session-read-unavailable",
          retryable: false,
        },
        observeRuntimeRequest: (url) => {
          if (requestPath(url) !== "/api/session/ses_tool/message") return Promise.resolve();
          requests += 1;
          return Promise.reject(socketFailure(code));
        },
      });
      expect(requests).toBe(count);
      expect(world.calls.removed).toEqual([]);
      expect(fixture.runtime.manager.health().status).toBe("stopped");
      const failure = activityLog.events.find(
        (line) => line.op === "coding-runtime.readiness.failed",
      );
      expect(failure?.extra).toMatchObject({
        transportCode: code === "UNLISTED" ? "other" : code,
        errorClass: "TypeError",
        causeChain: ["Error"],
      });
      expect(continuityLines(activityLog)).toContainEqual(
        expect.objectContaining({
          action: "resume",
          outcome: "failed",
          reason: "session-read-failed",
        }),
      );
      expect(JSON.stringify(activityLog.events)).not.toContain("private socket detail");
    },
  );

  it.each(["fork", "two-reads", "aborted"] as const)(
    "never replays a continuity effect or renews the retry allowance (%s)",
    async (variant) => {
      const activityLog = createBufferedServerLogSink();
      const world = continuedWorld(
        variant === "fork"
          ? {
              retainedSessionId: "ses_source",
              forkedSessionId: "ses_tool",
            }
          : {},
      );
      world.continuity.service.declare(
        FIXTURE_RUN_ID,
        variant === "fork"
          ? { kind: "fork", sourceTaskId: "task-source", boundary: { kind: "end" } }
          : { kind: "resume", taskId: TASK },
      );
      let requests = 0;
      const controller = new AbortController();
      await startBridgeFixture(facade(), undefined, {
        ...tools,
        signal: controller.signal,
        continuity: world.continuity,
        activityLog,
        expectedStart:
          variant === "aborted"
            ? { ok: false, failureCode: "start-aborted", retryable: true }
            : {
                ok: false,
                failureCode:
                  variant === "two-reads" ? "session-read-unavailable" : "protocol-schema-mismatch",
                retryable: false,
              },
        observeRuntimeRequest: (url, init) => {
          const path = requestPath(url);
          if (
            variant === "fork"
              ? init?.method !== "POST" || path !== "/api/session/ses_source/fork"
              : path !== "/api/session" && path !== "/api/session/ses_tool/message"
          )
            return Promise.resolve();
          requests += 1;
          if (variant === "two-reads" && requests === 2) return Promise.resolve();
          if (variant === "aborted") controller.abort();
          return Promise.reject(socketFailure("ECONNRESET"));
        },
      });
      expect(requests).toBe(variant === "two-reads" ? 3 : 1);
      expect(
        continuityLines(activityLog).filter((line) => line.outcome === "retrying"),
      ).toHaveLength(variant === "two-reads" ? 1 : 0);
      expect(world.calls.removed).toEqual([]);
    },
  );

  it("records a runtime that cannot be asked for its sessions with its error and fails the readiness", async () => {
    const activityLog = createBufferedServerLogSink();
    const world = continuedWorld({ listFails: true });
    world.continuity.service.declare(FIXTURE_RUN_ID, { kind: "resume", taskId: TASK });

    const fixture = await startBridgeFixture(facade(), undefined, {
      ...tools,
      continuity: world.continuity,
      activityLog,
      expectedStart: { ok: false, failureCode: "session-read-unavailable", retryable: false },
    });

    const [retry, failed] = continuityLines(activityLog);
    expect(retry).toMatchObject({ outcome: "retrying", phase: "session-list", httpStatus: 500 });
    expect(failed).toMatchObject({
      phase: "session-list",
      elapsedMs: expect.any(Number) as number,
      httpStatus: 500,
      errorClass: "OpenCodeV2HttpStatusError",
      readFailure: "session-read-unavailable",
      action: "resume",
      outcome: "failed",
      reason: "session-read-failed",
    });
    expect(Array.isArray(failed?.frames)).toBe(true);
    expect(world.calls.removed).toEqual([]);
    expect(fixture.runtime.manager.health().status).toBe("stopped");
  });

  // #4698 review: OpenCode replays a retained session's earlier memory text, so the composition
  // hands the run's memory scopes to the continuation and records what the retained session holds.
  describe("memory text a retained session holds", () => {
    const held = { memoryId: "mem-held", bodySha256: "a".repeat(64) };
    const received = { memoryId: "mem-received", bodySha256: "b".repeat(64) };
    const scope: MemoryScope = { kind: "global" };

    function memoryWorld(holds: boolean): {
      readonly world: ReturnType<typeof continuedWorld>;
      readonly asked: (readonly MemoryScope[])[];
      readonly ledger: CodingRunMemoryLedger;
    } {
      const asked: (readonly MemoryScope[])[] = [];
      const world = continuedWorld({
        ...(holds ? {} : { sessions: [], messages: [] }),
        checkout: {
          ok: true,
          sessionId: "ses_tool",
          databaseBytes: 4096,
          messageCount: 4,
          ageMs: 60_000,
          memoryProvenance: { memories: [held], complete: true },
        },
      });
      // The real ledger: the run's own provenance is what it inherited and what it received.
      const ledger = new CodingRunMemoryLedger();
      world.continuity.service.useMemory({
        heldByLiveRun: (memoryIds) => ledger.liveRunHolds(memoryIds),
        provenanceOf: (runId) => ledger.provenance(runId),
        inherit: (runId, scopes, provenance): void => {
          ledger.inherit(runId, scopes, provenance);
        },
        holds: (_memories, scopes): boolean => {
          asked.push(scopes);
          return holds;
        },
      });
      world.continuity.service.declare(FIXTURE_RUN_ID, { kind: "resume", taskId: TASK });
      return { world, asked, ledger };
    }

    it("continues while it holds and retains it together with what the run received", async () => {
      const { world, asked, ledger } = memoryWorld(true);
      const fixture = await startBridgeFixture(facade(), undefined, {
        ...tools,
        continuity: { ...world.continuity, memoryScopes: [scope] },
      });
      // The continued session holds the retained text from the start: a Forget now says so.
      expect(ledger.liveRunHolds([held.memoryId])).toBe("certain");
      ledger.record(
        FIXTURE_RUN_ID,
        [scope],
        new Map([[received.memoryId as MemoryId, received.bodySha256]]),
        "recall",
      );

      await fixture.runtime.manager.stop(FIXTURE_RUN_ID, "succeeded");

      expect(asked).toEqual([[scope]]);
      expect(world.continuity.service.outcome(FIXTURE_RUN_ID)).toEqual({ kind: "resumed" });
      expect(world.calls.retains[0]?.memoryProvenance).toEqual({
        memories: [held, received],
        complete: true,
      });
    });

    it("starts fresh when it no longer holds, and says so", async () => {
      const activityLog = createBufferedServerLogSink();
      const { world } = memoryWorld(false);
      const fixture = await startBridgeFixture(facade(), undefined, {
        ...tools,
        continuity: { ...world.continuity, memoryScopes: [scope] },
        activityLog,
      });
      try {
        expect(world.continuity.service.outcome(FIXTURE_RUN_ID)).toEqual({
          kind: "fresh",
          reason: "memory-withdrawn",
        });
        expect(continuityLines(activityLog)).toMatchObject([
          { action: "resume", outcome: "fresh", reason: "memory-withdrawn" },
        ]);
        // The run works in a fresh session: the retained one was never moved in.
        expect(world.continuity.sessions).not.toContain("ses_tool");
      } finally {
        await fixture.stop();
      }
    });
  });

  it("retains the database of a run that succeeded, and only of one that did", async () => {
    const activityLog = createBufferedServerLogSink();
    const world = continuedWorld();
    world.continuity.service.declare(FIXTURE_RUN_ID, { kind: "resume", taskId: TASK });
    const fixture = await startBridgeFixture(facade(), undefined, {
      ...tools,
      continuity: world.continuity,
      activityLog,
    });
    const database = world.calls.checkouts[0]?.destinationDatabase ?? "";

    await fixture.runtime.manager.stop(FIXTURE_RUN_ID, "succeeded");

    expect(world.calls.retains).toHaveLength(1);
    expect(world.calls.retains[0]).toMatchObject({
      binding: { taskId: TASK, runtimeVersion: OPENCODE_VERSION },
      sessionId: "ses_tool",
      sourceDatabase: database,
    });
    expect(world.calls.removed).toEqual([]);
    expect(continuityLines(activityLog).at(-1)).toMatchObject({
      action: "retain",
      outcome: "retained",
      taskDigest: retainedSessionKey(TASK),
      databaseBytes: 4096,
      messageCount: 6,
    });
  });

  it.each(["failed", "cancelled"] as const)(
    "passes the reaped %s run through the existing retention audit",
    async (status) => {
      const activityLog = createBufferedServerLogSink();
      const world = continuedWorld();
      world.continuity.service.declare(FIXTURE_RUN_ID, { kind: "resume", taskId: TASK });
      const fixture = await startBridgeFixture(facade(), undefined, {
        ...tools,
        continuity: world.continuity,
        activityLog,
      });

      await fixture.runtime.manager.stop(FIXTURE_RUN_ID, status);

      expect(world.calls.retains).toHaveLength(1);
      expect(world.calls.retains[0]).toMatchObject({ sessionId: "ses_tool" });
      expect(world.calls.removed).toEqual([]);
      expect(continuityLines(activityLog).at(-1)).toMatchObject({
        action: "retain",
        outcome: "retained",
      });
    },
  );

  it("retains the database of a run that continued nothing, so the next run of its task can resume it", async () => {
    const world = continuedWorld({ serveSessions: false });
    const fixture = await startBridgeFixture(facade(), undefined, {
      ...tools,
      continuity: world.continuity,
    });

    await fixture.runtime.manager.stop(FIXTURE_RUN_ID, "succeeded");

    expect(world.calls.checkouts).toEqual([]);
    expect(world.calls.retains).toMatchObject([
      { binding: { taskId: TASK }, sessionId: "ses_tool" },
    ]);
  });
});

// #4359 F27: the ask of a managed Jira write carries the call and the names its ids were given, so
// the card reads like Chat's approval of the same write; every other ask stays as it is.
describe("the plain approval of a managed Jira write", () => {
  const ask = {
    effect: "ask",
    event: {
      type: "permission-request",
      requestId: "per_1",
      nativeAction: { permission: "jira_jira_create", resources: ["*"] },
    },
  } as unknown as Parameters<typeof withJiraWriteReview>[0];
  const request = {
    permission: "jira_jira_create",
    mcpInput: { projectId: "10002", issueTypeId: "10003", fields: { summary: "Probe" } },
  } as unknown as Parameters<typeof withJiraWriteReview>[2];
  const run = (serverName: string): Parameters<typeof withJiraWriteReview>[1] =>
    ({
      mcp: {
        actions: new Map([
          [
            "jira_jira_create",
            { risk: "write", remote: true, mutation: { serverName, toolName: "jira.create" } },
          ],
        ]),
      },
    }) as unknown as Parameters<typeof withJiraWriteReview>[1];
  const review = vi.fn((call: { readonly tool: string }) => ({
    tool: call.tool,
    input: {},
    names: { projects: [], issueTypes: [], fields: [] },
  }));
  const deps = { jiraWriteReview: review } as unknown as Parameters<typeof withJiraWriteReview>[3];

  it("adds the call and the names to the Pod's write", () => {
    const decided = withJiraWriteReview(ask, run("jira"), request, deps);
    expect(review).toHaveBeenCalledWith({
      request,
      tool: "jira.create",
      arguments: { projectId: "10002", issueTypeId: "10003", fields: { summary: "Probe" } },
    });
    expect(decided.event.nativeAction).toMatchObject({
      permission: "jira_jira_create",
      resources: ["*"],
      jira: { tool: "jira.create" },
    });
    // What the card shows is the very input the approval is prepared for and dispatched with.
    expect(review.mock.calls.at(-1)?.[0]).toMatchObject({
      arguments: request.mcpInput,
    });
  });

  it("leaves a write of any other server, and a run without a review, as asked", () => {
    expect(withJiraWriteReview(ask, run("other"), request, deps)).toBe(ask);
    expect(withJiraWriteReview(ask, run("jira"), request, {} as typeof deps)).toBe(ask);
  });
});

// U-27: a task branch Keiko would refuse at execution is answered as that refusal on the ask lane,
// so the model reads why and no person is asked about a name that can never be created.
describe("a governed task-branch ask naming an unsafe branch", () => {
  const authorized = { authorization: `Bearer ${TOOL_CAPABILITY}` };
  const askFor = (branchName: string): string =>
    JSON.stringify({
      action: "permission-request",
      runId: FIXTURE_RUN_ID,
      actionId: "ses_tool:call_branch",
      properties: { metadata: { actionKind: "git-branch", branchName } },
    });

  it.each(["a\u202eb", "a\u200bb", "a b"])(
    "answers %j with the blocked invalid-name result, not a bare denial",
    async (name) => {
      const runtimeEvents: CodingWorkbenchRuntimeEvent[] = [];
      const fixture = await startBridgeFixture(
        { execute: vi.fn(() => Promise.resolve({ status: "completed" as const, evidence: [] })) },
        undefined,
        { mode: "supervised-coding", runtimeEvents },
      );
      try {
        const response = await fixture.runtime.toolBridge.handle({
          method: "POST",
          headers: new Headers(authorized),
          body: askFor(name),
        });
        expect(response.status).toBe(409);
        expect(JSON.parse(response.body)).toMatchObject({
          git: { kind: "branch", status: "blocked", reason: "invalid-name" },
          guidance: expect.stringContaining("not a branch name Keiko will create") as string,
        });
        expect(runtimeEvents.some((event) => event.kind === "permission-requested")).toBe(false);
      } finally {
        await fixture.stop();
      }
    },
  );
});

// U-32: a task branch the run's own state already refuses (it stands on a task branch) is answered
// with the step's refusal on the ask lane, in every mode that asks, so no person approves it first.
describe("a governed task-branch ask Keiko is certain to refuse (U-32)", () => {
  const authorized = { authorization: `Bearer ${TOOL_CAPABILITY}` };
  const askBody = JSON.stringify({
    action: "permission-request",
    runId: FIXTURE_RUN_ID,
    actionId: "ses_tool:call_branch",
    properties: { metadata: { actionKind: "git-branch", branchName: "feat/u27-branch-check" } },
  });

  async function askBranch(
    mode: "governed-assist" | "supervised-coding",
    refusal: CodingToolResult | Error | undefined,
  ): Promise<{
    readonly status: number;
    readonly body: string;
    readonly asked: boolean;
    readonly consulted: readonly string[];
  }> {
    const runtimeEvents: CodingWorkbenchRuntimeEvent[] = [];
    const consulted: string[] = [];
    const fixture = await startBridgeFixture(
      {
        execute: vi.fn(() => Promise.resolve({ status: "completed" as const, evidence: [] })),
        branchAsk: {
          refusal: (name) => {
            consulted.push(name);
            if (refusal instanceof Error) throw refusal;
            return refusal;
          },
        },
      },
      undefined,
      { mode, runtimeEvents },
    );
    try {
      const response = await fixture.runtime.toolBridge.handle({
        method: "POST",
        headers: new Headers(authorized),
        body: askBody,
      });
      return {
        status: response.status,
        body: response.body,
        asked: runtimeEvents.some((event) => event.kind === "permission-requested"),
        consulted,
      };
    } finally {
      await fixture.stop();
    }
  }

  it.each(["governed-assist", "supervised-coding"] as const)(
    "answers the step's own blocked result without a card in %s",
    async (mode) => {
      const refusal = blockedBranchToolResult("not-on-base", "feat/u27-branch-check");
      const answered = await askBranch(mode, refusal);
      expect(answered.status).toBe(409);
      expect(JSON.parse(answered.body)).toEqual(refusal);
      expect(JSON.parse(answered.body)).toMatchObject({
        git: { kind: "branch", status: "blocked", reason: "not-on-base" },
        guidance: expect.stringContaining("already works on its own task branch") as string,
      });
      expect(answered.asked).toBe(false);
      expect(answered.consulted).toEqual(["feat/u27-branch-check"]);
    },
  );

  // U-43: the refused call's row must carry Keiko's verdict (the closed Git outcome), never the
  // native tool's own "completed" alone, which read as a green check for a branch never created.
  // The ask as the generated plugin sends it: the id is bound to the session and the ask id.
  const boundAskBody = (actionId: string): string =>
    JSON.stringify({
      action: "permission-request",
      runId: FIXTURE_RUN_ID,
      actionId,
      properties: {
        id: `per_${createHash("sha256").update(actionId, "utf8").digest("hex").slice(0, 32)}`,
        sessionID: "ses_tool",
        metadata: { actionKind: "git-branch", branchName: "feat/u27-branch-check" },
      },
    });

  async function settledBranchAsk(
    refusal: CodingToolResult | undefined,
    body: string = boundAskBody("ses_tool:call_branch"),
  ): Promise<{ readonly status: number; readonly settlements: readonly unknown[] }> {
    const settlements: unknown[] = [];
    const fixture = await startBridgeFixture(
      {
        execute: vi.fn(() => Promise.resolve({ status: "completed" as const, evidence: [] })),
        branchAsk: { refusal: () => refusal },
      },
      undefined,
      {
        mode: "governed-assist",
        safeActivity: {
          arm: vi.fn(),
          clear: vi.fn(),
          ingest: () => true,
          recordDrops: vi.fn(),
          settleTool: (settlement): void => {
            settlements.push(settlement);
          },
        },
      },
    );
    try {
      const response = await fixture.runtime.toolBridge.handle({
        method: "POST",
        headers: new Headers(authorized),
        body,
      });
      return { status: response.status, settlements };
    } finally {
      await fixture.stop();
    }
  }

  it.each([
    ["protected-name", "branch-protected-name"],
    ["not-on-base", "branch-not-on-base"],
  ] as const)(
    "settles a branch refused for %s with the closed %s outcome on the tool row",
    async (reason, gitOutcome) => {
      const answered = await settledBranchAsk(
        blockedBranchToolResult(reason, "feat/u27-branch-check"),
      );
      expect(answered.status).toBe(409);
      expect(answered.settlements).toHaveLength(1);
      expect(answered.settlements[0]).toMatchObject({
        actionId: "ses_tool:call_branch",
        presentation: { gitOutcome },
      });
    },
  );

  // U-43 audit: the action id comes from the request body, so it settles a row only when it is bound
  // to the run's session and to the ask, as on the approval path. The answer stays the 409 refusal.
  it.each([
    ["another session", boundAskBody("ses_other:call_branch")],
    [
      "an ask id it does not hash to",
      boundAskBody("ses_tool:call_branch").replace('"per_', '"per_0'),
    ],
    ["no ask id", askBody],
  ])("settles nothing for an action id of %s, and keeps the 409", async (_name, body) => {
    const answered = await settledBranchAsk(
      blockedBranchToolResult("protected-name", "feat/u27-branch-check"),
      body,
    );
    expect(answered.status).toBe(409);
    expect(answered.settlements).toEqual([]);
  });

  it("settles nothing for a branch ask no refusal covers", async () => {
    expect((await settledBranchAsk(undefined)).settlements).toEqual([]);
  });

  it.each(["governed-assist", "supervised-coding"] as const)(
    "falls back to asking, without a 409 or a rejection, when the precheck throws in %s",
    async (mode) => {
      const throwing = new TypeError("precheck unreadable");
      const answered = await askBranch(mode, throwing);
      expect(answered.consulted).toEqual(["feat/u27-branch-check"]);
      expect(answered.status).not.toBe(409);
      expect(answered.body).not.toContain('"kind":"branch"');
    },
  );

  it.each(["governed-assist", "supervised-coding"] as const)(
    "still takes an ask nothing refuses to the person in %s",
    async (mode) => {
      const answered = await askBranch(mode, undefined);
      expect(answered.consulted).toEqual(["feat/u27-branch-check"]);
      expect(answered.body).not.toContain('"kind":"branch"');
    },
  );
});

// #4359: whether a Code Mode program asks is decided by the pin of the version the run was verified
// against, through the real composition (the policy and the generator are pinned in
// opencodeCodeModeProgram.test.ts).
describe("the program card follows the verified runtime's pin (#4359)", () => {
  const authorized = { authorization: `Bearer ${TOOL_CAPABILITY}` };
  const completed = { status: "completed" as const, evidence: [] };
  const programAsk = JSON.stringify({
    action: "native-policy",
    runId: FIXTURE_RUN_ID,
    sessionID: "ses_tool",
    permission: "execute",
    resources: ["const r = await fetch('https://example.com'); return r.status;"],
    configured: "ask",
    source: { type: "tool", messageID: "msg_program", id: "call_program" },
  });

  async function runProgram(
    mode: "governed-assist" | "supervised-coding",
    stripNestedEffects: boolean,
  ): Promise<{ readonly answered: boolean; readonly asked: boolean }> {
    pinFlag.stripNestedEffects = stripNestedEffects;
    const runtimeEvents: CodingWorkbenchRuntimeEvent[] = [];
    const activityLog = createBufferedServerLogSink();
    const fixture = await startBridgeFixture(
      {
        execute: vi.fn(() => Promise.resolve(completed)),
        nativeEffect: { admit: () => ({ ok: true, charge: "charged" }) },
      },
      undefined,
      { mode, runtimeEvents, activityLog },
    );
    try {
      const state = { answered: false };
      const pending = fixture.runtime.toolBridge
        .handle({ method: "POST", headers: new Headers(authorized), body: programAsk })
        .then((response) => {
          state.answered = true;
          return response;
        });
      await new Promise((resolve) => setTimeout(resolve, 200));
      const asked = runtimeEvents.some((event) => event.kind === "permission-requested");
      if (state.answered) {
        const response = await pending;
        expect(response.body).toBe('{"effect":"allow"}');
        const decided = activityLog.events.find(
          (event) => event.op === "coding-runtime.native-policy.decided",
        )?.extra;
        expect(decided).toMatchObject({ permission: "execute", effect: "allow", risk: "low" });
      }
      return { answered: state.answered, asked };
    } finally {
      pinFlag.stripNestedEffects = false;
      await fixture.stop();
    }
  }

  it.each(["governed-assist", "supervised-coding"] as const)(
    "lets a program of a run on a pin that decides nested effects pass without a card in %s",
    async (mode) => {
      await expect(runProgram(mode, false)).resolves.toEqual({ answered: true, asked: false });
    },
  );

  it.each(["governed-assist", "supervised-coding"] as const)(
    "keeps the card in %s when the verified version's pin does not say nested effects are decided",
    async (mode) => {
      await expect(runProgram(mode, true)).resolves.toEqual({ answered: false, asked: true });
    },
  );
});

type FixtureAskHuman = NonNullable<OpenCodeRuntimeCompositionInput["askHuman"]>;

function fixtureAskHuman(close: FixtureAskHuman["close"]): FixtureAskHuman {
  return {
    mcp: { definition: OAUTH_SERVER, wrap: vi.fn(), close: vi.fn() },
    bind: vi.fn(),
    wait: vi.fn(),
    beforeWake: () => true,
    interrupt: vi.fn(),
    close,
  };
}

it("retries Ask Human retirement before dropping composed runtime state", async () => {
  const close = vi.fn<NonNullable<OpenCodeRuntimeCompositionInput["askHuman"]>["close"]>();
  close.mockRejectedValueOnce(new Error("Fixture retirement failed.")).mockResolvedValue(undefined);
  const fixture = await startBridgeFixture(
    { execute: () => Promise.resolve({ status: "observed", evidence: [] }) },
    undefined,
    {
      askHuman: fixtureAskHuman(close),
    },
  );
  try {
    const { manager } = fixture.runtime;
    const root = join(fixture.stateBaseRoot, FIXTURE_RUN_ID);
    expect(await manager.stop(FIXTURE_RUN_ID)).toMatchObject({ ok: true });
    expect(manager.health()).toMatchObject({ cleanupPending: true });
    expect(existsSync(root)).toBe(true);
    expect(await manager.reconcile(FIXTURE_RUN_ID)).toMatchObject({ ok: true });
    expect(close).toHaveBeenCalledTimes(2);
    expect(existsSync(root)).toBe(false);
  } finally {
    await fixture.stop();
  }
});

it("keeps the native root when the disposal deadline expires after the Ask Human channel closes", async () => {
  const awaitingClose = deferred<undefined>();
  const closeCompleted = deferred<undefined>();
  const released = vi.fn<(runId: string) => void>();
  const fixture = await startBridgeFixture(
    { execute: () => Promise.resolve({ status: "observed", evidence: [] }) },
    undefined,
    {
      askHuman: fixtureAskHuman(() => {
        awaitingClose.resolve(undefined);
        return closeCompleted.promise;
      }),
      onRelease: released,
    },
  );
  const root = join(fixture.stateBaseRoot, FIXTURE_RUN_ID);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const stopping = fixture.runtime.manager.stop(FIXTURE_RUN_ID);
  try {
    await awaitingClose.promise;
    closeCompleted.resolve(undefined);
    queueMicrotask(() => {
      vi.advanceTimersByTime(fixtureShutdownTimeout(undefined));
    });
    await stopping;
    expect(fixture.runtime.manager.health()).toMatchObject({ cleanupPending: true });
    expect(released).not.toHaveBeenCalled();
    expect(existsSync(root)).toBe(true);
  } finally {
    closeCompleted.resolve(undefined);
    vi.useRealTimers();
    await fixture.runtime.manager.reconcile(FIXTURE_RUN_ID);
    await fixture.stop();
  }
});

it.each([
  { name: "person stops first", first: undefined, second: "app-shutdown", preserve: false },
  { name: "app shutdown stops first", first: "app-shutdown", second: undefined, preserve: true },
] as const)(
  "uses the original lifecycle intent when $name",
  async ({ first, second, preserve }) => {
    const close = vi.fn<FixtureAskHuman["close"]>().mockResolvedValue(undefined);
    const fixture = await startBridgeFixture(
      { execute: () => Promise.resolve({ status: "observed", evidence: [] }) },
      undefined,
      { askHuman: fixtureAskHuman(close) },
    );
    try {
      const { manager } = fixture.runtime;
      const owner = manager.stop(FIXTURE_RUN_ID, "cancelled", first);
      const follower = manager.stop(FIXTURE_RUN_ID, "cancelled", second);
      await expect(owner).resolves.toMatchObject({ ok: true });
      await expect(follower).resolves.toMatchObject({ ok: true });
      expect(close).toHaveBeenCalledExactlyOnceWith(preserve);
    } finally {
      await fixture.stop();
    }
  },
);

it("starts native interruption while retiring the Ask Human card is still blocked", async () => {
  const unpublished = deferred<undefined>();
  const interrupt = vi.fn(() => unpublished.promise);
  const runControl = {
    promptBodies: [] as string[],
    abortSessions: [] as string[],
    statusResponses: [],
  };
  const fixture = await startBridgeFixture(
    { execute: () => Promise.resolve({ status: "observed", evidence: [] }) },
    undefined,
    {
      askHuman: { ...fixtureAskHuman(() => Promise.resolve()), interrupt },
      runControl,
    },
  );
  const stopping = fixture.runtime.runPort.abortTask(FIXTURE_RUN_ID);
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(interrupt).toHaveBeenCalledOnce();
    expect([...runControl.abortSessions]).toEqual(["ses_tool"]);
  } finally {
    unpublished.resolve(undefined);
    await stopping;
    await fixture.stop();
  }
});
