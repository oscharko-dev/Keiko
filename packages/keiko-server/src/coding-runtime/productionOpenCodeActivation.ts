import { unavailableWindowsSupervisor } from "./windowsHelperAvailability.js";
import type { ConfiguredMcpConnections } from "../mcp/mcpConfiguredConnections.js";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import type {
  CodingWorkbenchSidecarGatewayRunMetadata,
  CodingWorkbenchRuntimeEvidenceClass,
  CodingWorkbenchRuntimeVersion,
  CodingWorkbenchRuntimeUnavailableReason,
  McpServerDefinition,
} from "@oscharko-dev/keiko-contracts";
import { bffInternalDispatchFetch } from "../bff-internal-dispatch.js";
import { KEIKO_RUNTIME_PORT_ENV } from "../runtime-loopback.js";
import {
  createFetchEditorAgentHttpTransport,
  EditorAgentHttpClient,
} from "@oscharko-dev/keiko-tools";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";

import { codingSidecarDisabledByPolicy } from "../coding-sidecar-gateway.js";
import type { OpenCodeGatewayReadinessRegistry } from "../coding-sidecar-gateway.js";
import { newCorrelationId, UNKNOWN_CORRELATION_ID } from "../correlation.js";
import type { ServerDiagnosticSink } from "../diagnostics-log.js";
import type { ServerLogSink } from "../observability/index.js";
import { loadMcpServerRegistry } from "../mcp/mcpServerRegistry.js";
import { loadOperatorPluginRegistry } from "./opencodeOperatorPlugins.js";
import {
  createRemoteSkillsPort,
  loadSkillSourceRegistry,
  type RemoteSkillsPort,
} from "./opencodeRemoteSkills.js";
import { validateMcpOAuthIssuer } from "../mcp/mcpOAuthIssuer.js";
import {
  createMcpOAuthCredentialStore,
  type McpOAuthCredentialStore,
} from "../mcp/mcpOAuthCredentialStore.js";
import type { McpOAuthIssuerPort } from "./opencodeRuntimeComposition.js";
import {
  resolveOutboundHttpEgressConfig,
  type OutboundHttpEgressConfig,
} from "@oscharko-dev/keiko-model-gateway";
import { KEIKO_CODING_EXTERNAL_READ_ROOTS_ENV } from "./opencodeNativeExternalRoots.js";
import { processServerLogSink } from "../process-log-sink.js";
import { portableManagementFromEnv } from "../update-portable-install-mode.js";
import type { CodingRuntimeEvidenceAggregator } from "./codingRuntimeEvidenceAggregator.js";
import {
  configuredCodingRuntimeRepositoryInstructionsEnabled,
  KEIKO_CODING_REPOSITORY_INSTRUCTIONS_ENABLED_ENV,
} from "./codingRuntimeRepositoryInstructions.js";
import {
  configuredCodingRuntimeRepositoryItemsEnabled,
  KEIKO_CODING_REPOSITORY_ITEMS_ENABLED_ENV,
} from "./codingRuntimeRepositoryItems.js";
import { discoverRuntimeLane } from "./runtimeLaneDiscovery.js";
import {
  npmLaneRuntimePackageExpected,
  type DevLaneName,
  type DevLaneOpenCodeDiscovery,
  type DevLaneOpenCodeRefusalReason,
  type DevLanePortableOpenCodeRuntime,
} from "./devLanePortableCodingRuntime.js";
import { createDevLaneSecureWorkspaceTextReadPort } from "./devLaneSecureWorkspaceTextRead.js";
import { SECURE_WORKSPACE_TEXT_READ_MAX_BYTES } from "./secureWorkspaceTextReadProtocol.js";
import {
  createProductionOpenCodeBackend,
  windowsGatewayHelperPin,
} from "./productionOpenCodeBackend.js";
import { OPENCODE_PINNED_VERSION } from "./opencodeRuntimeVersions.js";
import type {
  ProductionOpenCodeBackendInput,
  ResolvedPortableOpenCodeRuntime,
} from "./productionOpenCodeBackend.js";
import { createPackagedSecureWorkspaceTextReadPort } from "./packagedSecureWorkspaceTextRead.js";
import type { ProductionCodingRuntimeResolverInput } from "./productionCodingRuntimeResolver.js";
import { portableInstallLayoutPresent } from "./productionPortableCodingRuntime.js";
import {
  createContainedWorkspaceTextReadPort,
  type SecureWorkspaceTextReadDeps,
  type SecureWorkspaceTextReadPort,
} from "./secureWorkspaceTextRead.js";

type ProductionOpenCodePorts = Pick<
  ProductionCodingRuntimeResolverInput,
  "backend" | "editorAgentClient" | "secureWorkspaceTextRead"
>;

const CODING_RUNTIME_DEV_LANE_ACTIVATED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.dev-lane.activated",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.productionOpenCodeActivation.recordDevLaneDiscovery",
  fields: {
    lane: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["dev-checkout", "npm-runtime-package"],
    },
    target: {
      type: "string",
      dataClass: "safe-platform-class",
      required: true,
      values: ["windows-x64", "macos-arm64", "macos-x64"],
    },
    evidenceClass: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["functional-not-platform-qualified"],
    },
    runtimeSupervisorSha256: {
      type: "string",
      dataClass: "digest",
      required: false,
      maxLength: 64,
    },
    secureReadHelperSha256: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
    secureReadByteCap: {
      type: "integer",
      dataClass: "count",
      required: false,
    },
  },
  causal: "correlation",
  lifecycle: "start",
  analyzerProjection: "capability",
  failureClasses: ["coding-runtime-dev-lane"],
  proofIds: ["coding-runtime.dev-lane.activated.emitted-line"],
  releaseImpact: "patch",
});

const WORKBENCH_ACTIVATION_REFUSALS = [
  "loopback-unavailable",
  "secure-read-unavailable",
  "gateway-service-unqualified",
] as const satisfies readonly CodingWorkbenchRuntimeUnavailableReason[];

const CODING_RUNTIME_WORKBENCH_ACTIVATION_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.workbench-activation",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.productionOpenCodeActivation.recordWorkbenchActivation",
  fields: {
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["activated", "refused"],
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [...WORKBENCH_ACTIVATION_REFUSALS],
    },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "end",
  diagnosticWhen: [{ field: "outcome", values: ["refused"] }],
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-dev-lane"],
  proofIds: ["coding-runtime.workbench-activation.emitted-line"],
  releaseImpact: "minor",
});

const CODING_RUNTIME_DEV_LANE_REFUSED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.dev-lane.refused",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.productionOpenCodeActivation.recordDevLaneDiscovery",
  fields: {
    lane: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["dev-checkout", "npm-runtime-package"],
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "platform-unsupported",
        "packaged-install-present",
        "not-a-dev-checkout",
        "payload-missing",
        "payload-unapproved",
        "payload-tampered",
        "payload-outdated",
        "native-helper-directory-untrusted",
        "secure-read-helper-missing",
        "secure-read-helper-stale",
        "payload-not-executable",
      ],
    },
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["coding-runtime-dev-lane"],
  proofIds: ["coding-runtime.dev-lane.refused.emitted-line"],
  releaseImpact: "patch",
});

// #4068: no lane offered a runtime. The line names the installation kind Keiko found, so a support
// report shows why the Workbench told an npm install to use the desktop package.
const CODING_RUNTIME_UNQUALIFIED_INSTALL_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.install.unqualified",
  // An availability fact about this installation, like the gateway state; not a process lifecycle.
  category: "diagnostic",
  owner: "keiko-server",
  emitter: "coding-runtime.productionOpenCodeActivation.recordUnqualifiedInstall",
  fields: {
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "platform-unqualified",
        "npm-runtime-package-missing",
        "managed-runtime-package-missing",
        "portable-runtime-unverified",
        "managed-runtime-unverified",
      ],
    },
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["coding-runtime-dev-lane"],
  proofIds: ["coding-runtime.install.unqualified.emitted-line"],
  releaseImpact: "minor",
});

type UnqualifiedInstallReason =
  | "platform-unqualified"
  | "npm-runtime-package-missing"
  | "managed-runtime-package-missing"
  | "portable-runtime-unverified"
  | "managed-runtime-unverified";

function recordUnqualifiedInstall(
  activityLog: ServerLogSink,
  reason: UnqualifiedInstallReason,
): void {
  activityLog.write(
    activityLogEvent(
      CODING_RUNTIME_UNQUALIFIED_INSTALL_OPERATION,
      { level: "warn", correlationId: UNKNOWN_CORRELATION_ID, errorKind: "unavailable" },
      { reason },
    ),
  );
}

export interface ProductionOpenCodeActivationInput {
  readonly scheduleWorkspacePatchCleanup?: ProductionOpenCodeBackendInput["scheduleWorkspacePatchCleanup"];
  readonly historyCapture?: ProductionOpenCodeBackendInput["historyCapture"];
  /** The server's native session continuity service (S02/S03, #3904); absent keeps fresh sessions. */
  readonly sessionContinuity?: ProductionOpenCodeBackendInput["sessionContinuity"];
  /** The server's MCP relay for credentialed remote servers (#3903 AC3); absent admits none. */
  readonly mcpRelay?: ProductionOpenCodeBackendInput["mcpRelay"];
  readonly repositoryRelay?: ProductionOpenCodeBackendInput["repositoryRelay"];
  readonly mcpMutations?: ProductionOpenCodeBackendInput["mcpMutations"];
  readonly mcpConnections?: ConfiguredMcpConnections | undefined;
  /** The Jira Pods a Coding run may be started with (owner decision 2026-10-30). */
  readonly codingJiraPods?: ProductionOpenCodeBackendInput["codingJiraPods"];
  readonly codingGitHubPods?: ProductionOpenCodeBackendInput["codingGitHubPods"];
  readonly codingKnowledgePods?: ProductionOpenCodeBackendInput["codingKnowledgePods"];
  readonly codingMemoryRecall?: ProductionOpenCodeBackendInput["codingMemoryRecall"];
  /** The person's stored choice per project on Windows; absent keeps every run in the sandbox. */
  readonly resolveWindowsIsolation?: ProductionOpenCodeBackendInput["resolveWindowsIsolation"];
  readonly env: NodeJS.ProcessEnv;
  /** Host identity injection for deterministic tests; production omits both. */
  readonly platform?: NodeJS.Platform | undefined;
  readonly arch?: string | undefined;
  readonly runtimeStateDir: string;
  readonly runtimeEvidence: Pick<CodingRuntimeEvidenceAggregator, "observe">;
  readonly gatewayReadiness: Pick<
    OpenCodeGatewayReadinessRegistry,
    "waitForObservedRequest" | "verifyObserved" | "clear" | "toolProfile" | "bindContinuationRoute"
  > &
    Partial<
      Pick<
        OpenCodeGatewayReadinessRegistry,
        "bindMappedMcpTools" | "mappedMcpReadinessRejected" | "bindWindowsShell"
      >
    >;
  readonly resolveGatewayRunMetadata?:
    ((modelId: string) => CodingWorkbenchSidecarGatewayRunMetadata | undefined) | undefined;
  readonly requiresCompleteReasoningHistory?: ProductionOpenCodeBackendInput["requiresCompleteReasoningHistory"];
  /** The gateway's coding-capable model ids right now (#3903 AC1); absent offers none beside a run's. */
  readonly gatewayCodingModelIds?: (() => readonly string[]) | undefined;
  /** Explicit test/composition override; packaged production constructs its own verified port. */
  readonly secureWorkspaceTextRead?: SecureWorkspaceTextReadPort | undefined;
  /** Live run-workspace proof for the secure-read port. */
  readonly resolveWorkspaceRoot?: SecureWorkspaceTextReadDeps["resolveWorkspaceRoot"] | undefined;
  readonly editorAgentClient?:
    ProductionCodingRuntimeResolverInput["editorAgentClient"] | undefined;
  readonly fetch?: typeof globalThis.fetch | undefined;
  /** The Coding Workbench slot this runtime serves; its Editor bridge calls name it (default 0). */
  readonly workbenchSlot?: number | undefined;
  /**
   * The installation discovery every Workbench slot of one server shares (Codex review of #4681):
   * absent, this activation discovers the runtime itself. Each launch still verifies the runtime.
   */
  readonly runtimeDiscovery?: OpenCodeRuntimeDiscovery | undefined;
  readonly diagnostics?: ServerDiagnosticSink | undefined;
  /** Body-free lifecycle evidence for the chosen dev-lane outcome. */
  readonly activityLog?: ServerLogSink | undefined;
  /** The configured Authority Envelope duration (ms) the backend's safe-activity retention follows. */
  readonly runtimeMaxDurationMs?: number | undefined;
  /** Keiko's managed task-workspace owner for an approved Code Mode `worktree_create` (#3903 AC4). */
  readonly nativeWorktrees?: ProductionOpenCodeBackendInput["nativeWorktrees"];
  /** The web search integration the operator admitted for native runs (#3903 AC3). */
  readonly nativeWebSearch?: ProductionOpenCodeBackendInput["nativeWebSearch"];
}

export type ProductionOpenCodeActivationResult =
  | {
      readonly ports: ProductionOpenCodePorts;
      /** How strong the activated runtime's evidence is; never optional on the success branch. */
      readonly evidenceClass: CodingWorkbenchRuntimeEvidenceClass;
      /** What the activated runtime is, from its verified release metadata (#3904 AC4). */
      readonly runtimeVersion: CodingWorkbenchRuntimeVersion;
      readonly unavailableReason?: undefined;
    }
  | {
      readonly ports?: undefined;
      readonly evidenceClass?: undefined;
      readonly runtimeVersion?: undefined;
      readonly unavailableReason: CodingWorkbenchRuntimeUnavailableReason;
    };

type WorkbenchActivationRefusal = (typeof WORKBENCH_ACTIVATION_REFUSALS)[number];
type SelectedRuntimeActivation =
  | Extract<ProductionOpenCodeActivationResult, { readonly ports: ProductionOpenCodePorts }>
  | { readonly unavailableReason: WorkbenchActivationRefusal };

export interface ProductionOpenCodeLoopbackEndpoints {
  readonly gatewayUrl: string;
  readonly toolFacadeUrl: string;
  /** The BFF's own origin, where the Editor client reaches the human Editor routes. */
  readonly bffOrigin: string;
}

/**
 * Derives both sidecar endpoints from the runtime loopback origin, which serves the runtime routes
 * only, and keeps the BFF's own origin apart for the Editor client. Both ports are required. In the
 * dev runner's lane `KEIKO_UI_PORT` names the public proxy, so where the runner names the BFF's own
 * listener (`KEIKO_DEV_BFF_PORT`) only that port is used, and an invalid one names no origin: the
 * internal dispatch never falls back to the proxy. Outside the dev lane a leftover dev variable is
 * ignored and the BFF's own `KEIKO_UI_PORT` is used.
 */
export function productionOpenCodeLoopbackEndpoints(
  env: NodeJS.ProcessEnv,
): ProductionOpenCodeLoopbackEndpoints | undefined {
  const runtime = loopbackBaseUrl(env, KEIKO_RUNTIME_PORT_ENV);
  const bffOrigin = loopbackBaseUrl(env, bffListenerPortVariable(env));
  return runtime === undefined || bffOrigin === undefined
    ? undefined
    : {
        gatewayUrl: `${runtime}/api/coding-sidecar/gateway`,
        toolFacadeUrl: `${runtime}/api/coding-sidecar/tool`,
        bffOrigin,
      };
}

// The operator's decisions on the workspace's Markdown items (#3903) and its AGENTS.md (#3900 AC3).
function repositoryOptions(env: NodeJS.ProcessEnv): {
  readonly repositoryItemsEnabled: boolean;
  readonly repositoryInstructionsEnabled: boolean;
  readonly instructionSourceEgress: () => OutboundHttpEgressConfig | undefined;
} {
  return {
    // #3900 AC3: a Full access run's remote instruction sources take Keiko's own egress.
    instructionSourceEgress: () => resolveOutboundHttpEgressConfig(undefined, env),
    repositoryItemsEnabled: configuredCodingRuntimeRepositoryItemsEnabled(
      env[KEIKO_CODING_REPOSITORY_ITEMS_ENABLED_ENV],
    ),
    repositoryInstructionsEnabled: configuredCodingRuntimeRepositoryInstructionsEnabled(
      env[KEIKO_CODING_REPOSITORY_INSTRUCTIONS_ENABLED_ENV],
    ),
  };
}

// #3903 AC3: a remote server's expected OAuth issuer is validated before each native launch,
// through Keiko's own egress configuration (proxy and CA) with loopback targets refused; its
// credential is kept in Keiko's vault, which opens on first use, never at activation. Remote skill
// sources are pulled through the same egress for a Full access run (#3903 AC3).
function remoteServicePorts(input: ProductionOpenCodeActivationInput): {
  readonly mcpOAuthIssuer: McpOAuthIssuerPort;
  readonly mcpCredentials: McpOAuthCredentialStore;
  readonly remoteSkills: RemoteSkillsPort;
} {
  return {
    mcpOAuthIssuer: (server, oauth, correlationId, signal) =>
      validateMcpOAuthIssuer(server, oauth, {
        egress: resolveOutboundHttpEgressConfig(undefined, input.env),
        activityLog: input.activityLog ?? processServerLogSink(),
        correlationId,
        signal,
      }),
    mcpCredentials: createMcpOAuthCredentialStore({
      stateDir: input.runtimeStateDir,
      env: input.env,
    }),
    remoteSkills: createRemoteSkillsPort({
      registry: () => loadSkillSourceRegistry(input.runtimeStateDir),
      egress: () => resolveOutboundHttpEgressConfig(undefined, input.env),
      activityLog: input.activityLog ?? processServerLogSink(),
    }),
  };
}

function nativeMcpBackendInputs(
  input: ProductionOpenCodeActivationInput,
): Partial<Parameters<typeof createProductionOpenCodeBackend>[0]> {
  return {
    ...(input.mcpRelay ? { mcpRelay: input.mcpRelay } : {}),
    ...(input.repositoryRelay ? { repositoryRelay: input.repositoryRelay } : {}),
    ...(input.mcpMutations ? { mcpMutations: input.mcpMutations } : {}),
    ...(input.mcpConnections ? { mcpConnections: input.mcpConnections } : {}),
    ...(input.codingJiraPods ? { codingJiraPods: input.codingJiraPods } : {}),
    ...(input.codingGitHubPods ? { codingGitHubPods: input.codingGitHubPods } : {}),
    ...(input.codingKnowledgePods ? { codingKnowledgePods: input.codingKnowledgePods } : {}),
    ...(input.codingMemoryRecall ? { codingMemoryRecall: input.codingMemoryRecall } : {}),
  };
}

/** The backend inputs a deployment may leave out; an absent one adds no key. */
function optionalBackendInputs(
  input: ProductionOpenCodeActivationInput,
): Partial<Parameters<typeof createProductionOpenCodeBackend>[0]> {
  return {
    ...(input.gatewayCodingModelIds === undefined
      ? {}
      : { gatewayCodingModelIds: input.gatewayCodingModelIds }),
    ...(input.activityLog ? { activityLog: input.activityLog } : {}),
    ...nativeMcpBackendInputs(input),
    ...(input.diagnostics ? { diagnostics: input.diagnostics } : {}),
    ...(input.nativeWorktrees ? { nativeWorktrees: input.nativeWorktrees } : {}),
    ...(input.nativeWebSearch ? { nativeWebSearch: input.nativeWebSearch } : {}),
    ...(input.resolveWindowsIsolation
      ? { resolveWindowsIsolation: input.resolveWindowsIsolation }
      : {}),
    ...(input.fetch ? { fetch: input.fetch } : {}),
    ...(input.runtimeMaxDurationMs === undefined
      ? {}
      : { runtimeMaxDurationMs: input.runtimeMaxDurationMs }),
  };
}

function activatedPorts(
  input: ProductionOpenCodeActivationInput,
  portable: ResolvedPortableOpenCodeRuntime,
  endpoints: ProductionOpenCodeLoopbackEndpoints,
  secureWorkspaceTextRead: SecureWorkspaceTextReadPort,
): ProductionOpenCodePorts {
  return {
    backend: createProductionOpenCodeBackend({
      scheduleWorkspacePatchCleanup: input.scheduleWorkspacePatchCleanup,
      historyCapture: input.historyCapture,
      sessionContinuity: input.sessionContinuity,
      requiresCompleteReasoningHistory: input.requiresCompleteReasoningHistory,
      portable,
      runtimeStateRoot: input.runtimeStateDir,
      processEnv: input.env,
      humanLoopbackPorts: humanLoopbackPorts(input.env),
      // #3903: the native profile admits the workspace's Markdown agents, commands and skills as
      // sanitized copies, read through this same helper.
      secureWorkspaceTextRead,
      ...repositoryOptions(input.env),
      // #3903 AC2: the operator's digest-pinned plugins, read at each native run's prepare.
      operatorPluginRegistry: () => loadOperatorPluginRegistry(input.runtimeStateDir),
      ...remoteServicePorts(input),
      // #3903 (C04): the operator's MCP server registry. The backend reads it once per run at start
      // admission into the run's request, so every launch step sees that one snapshot (#4698).
      mcpServers: (correlationId: string): readonly McpServerDefinition[] =>
        loadMcpServerRegistry({
          stateDir: input.runtimeStateDir,
          activityLog: input.activityLog ?? processServerLogSink(),
          correlationId,
        }).servers,
      gatewayUrl: endpoints.gatewayUrl,
      resolveGatewayRunMetadata:
        input.resolveGatewayRunMetadata ??
        ((): CodingWorkbenchSidecarGatewayRunMetadata | undefined => undefined),
      // ADR-0043 D11-D14 (#3390): the same runtime loopback origin as the model gateway above.
      toolFacadeUrl: endpoints.toolFacadeUrl,
      runtimeEvidence: input.runtimeEvidence,
      gatewayReadiness: input.gatewayReadiness,
      // #3900 AC5: the operator's accepted external references, resolved per native run.
      externalReadRoots: input.env[KEIKO_CODING_EXTERNAL_READ_ROOTS_ENV],
      ...optionalBackendInputs(input),
    }),
    secureWorkspaceTextRead,
    editorAgentClient:
      input.editorAgentClient ??
      new EditorAgentHttpClient({
        baseUrl: endpoints.bffOrigin,
        // The BFF's own human Editor routes, reached without a browser (bff-internal-dispatch).
        transport: createFetchEditorAgentHttpTransport(
          bffInternalDispatchFetch(endpoints.bffOrigin, input.fetch ?? fetch),
        ),
      }),
  };
}

/**
 * Assembles the production OpenCode runtime ports from a discovered runtime: the attested
 * packaged portable artifact where one exists, otherwise the explicitly opted-in supported dev-lane
 * payload. Every prerequisite is mandatory; the first missing one names the content-free
 * unavailability reason and keeps the runtime host unqualified and the Code surface unavailable.
 */
export function resolveProductionOpenCodeActivation(
  input: ProductionOpenCodeActivationInput,
): ProductionOpenCodeActivationResult {
  if (codingSidecarDisabledByPolicy(input.env)) {
    return { unavailableReason: "runtime-disabled" };
  }
  const runtime = (input.runtimeDiscovery ?? resolveRuntime)(input);
  if (runtime.unavailableReason !== undefined) {
    return { unavailableReason: runtime.unavailableReason };
  }
  const result = activateDiscoveredRuntime(input, runtime.portable);
  recordWorkbenchActivation(
    input.activityLog ?? processServerLogSink(),
    runtime.discoveryCorrelationId ?? newCorrelationId(),
    result.unavailableReason,
  );
  return result;
}

function activateDiscoveredRuntime(
  input: ProductionOpenCodeActivationInput,
  portable: ResolvedPortableOpenCodeRuntime,
): SelectedRuntimeActivation {
  const endpoints = productionOpenCodeLoopbackEndpoints(input.env);
  if (endpoints === undefined) return { unavailableReason: "loopback-unavailable" };
  const secureWorkspaceTextRead = resolveSecureRead(input, portable);
  if (secureWorkspaceTextRead === undefined) {
    return { unavailableReason: "secure-read-unavailable" };
  }
  const refusal = windowsRuntimeRefusal(portable);
  if (refusal !== undefined) return { unavailableReason: refusal };
  return {
    evidenceClass: runtimeEvidenceClass(portable),
    runtimeVersion: runtimeVersionFacts(portable),
    ports: activatedPorts(input, portable, endpoints, secureWorkspaceTextRead),
  };
}

function recordWorkbenchActivation(
  log: ServerLogSink,
  correlationId: string,
  reason: WorkbenchActivationRefusal | undefined,
): void {
  log.write(
    activityLogEvent(
      CODING_RUNTIME_WORKBENCH_ACTIVATION_OPERATION,
      { correlationId, level: reason === undefined ? "info" : "warn" },
      {
        outcome: reason === undefined ? "activated" : "refused",
        completeness: "complete",
        loss: "none",
        ...(reason === undefined ? {} : { reason }),
      },
    ),
  );
}

/** Only a verified discovery can distinguish an unavailable helper from a missing pin. */
export function windowsRuntimeRefusal(
  portable: ResolvedPortableOpenCodeRuntime,
): "gateway-service-unqualified" | undefined {
  if (portable.target !== "windows-x64" || unavailableWindowsSupervisor(portable)) return undefined;
  return windowsGatewayHelperPin(portable) === undefined || portable.nativeHelperPath === undefined
    ? "gateway-service-unqualified"
    : undefined;
}

/**
 * The version the activated runtime's verified sidecar metadata names, beside the version this
 * build pins and where the runtime came from. Only a dev-lane runtime carries a `lane`; every
 * other activated runtime is the packaged portable release.
 */
function runtimeVersionFacts(
  portable: ResolvedPortableOpenCodeRuntime,
): CodingWorkbenchRuntimeVersion {
  return {
    opencode: portable.sidecar.summary.upstreamVersion,
    pinned: OPENCODE_PINNED_VERSION,
    origin: "lane" in portable ? portable.lane : "portable-release",
  };
}

/**
 * The single junction where all three runtime union members converge into ports, and therefore the
 * one place the readiness evidence class is derived. ONLY the release-signed packaged artifact is
 * platform-qualified; the packaged evaluation lane, supported dev lane and functional-harness
 * stand-in all report the honest weaker class (ADR-0140 D1, ADR-0163 D9).
 */
function runtimeEvidenceClass(
  portable: ResolvedPortableOpenCodeRuntime,
): CodingWorkbenchRuntimeEvidenceClass {
  return "platformAssurance" in portable && portable.platformAssurance === "release-qualified"
    ? "platform-qualified"
    : "functional-not-platform-qualified";
}

type ResolvedRuntime =
  | {
      readonly portable: ResolvedPortableOpenCodeRuntime;
      readonly unavailableReason?: undefined;
      readonly discoveryCorrelationId?: string;
    }
  | {
      readonly portable?: undefined;
      readonly unavailableReason: CodingWorkbenchRuntimeUnavailableReason;
    };

type RuntimeDiscoveryHost = Pick<
  ProductionOpenCodeActivationInput,
  "env" | "platform" | "arch" | "diagnostics" | "activityLog"
>;

/** Finds the installed OpenCode runtime, or the content-free reason there is none. */
export type OpenCodeRuntimeDiscovery = (host: RuntimeDiscoveryHost) => ResolvedRuntime;

/**
 * One installation discovery for every Workbench slot of a server: the first slot discovers (and
 * verifies the runtime's files), the others reuse that read-only answer instead of hashing the same
 * executable again on the synchronous startup path. Launch-time checks stay per run.
 */
export function createSharedOpenCodeRuntimeDiscovery(): OpenCodeRuntimeDiscovery {
  let discovered: ResolvedRuntime | undefined;
  return (host) => {
    discovered ??= resolveRuntime(host);
    return discovered;
  };
}

function resolveRuntime(input: RuntimeDiscoveryHost): ResolvedRuntime {
  const activityLog = input.activityLog ?? processServerLogSink();
  const correlationId = newCorrelationId();
  const host = {
    workbench: true,
    env: input.env,
    platform: input.platform,
    arch: input.arch,
    diagnostics: input.diagnostics,
    activityLog,
    correlationId,
  };
  const found = discoverRuntimeLane(host);
  if (found?.lane === "packaged") {
    // A portable install whose folder the volume check refuses is still a portable install: it
    // reports that reason instead of falling through to the checkout and npm lanes.
    return "runtime" in found.discovery
      ? { portable: found.discovery.runtime, discoveryCorrelationId: correlationId }
      : { unavailableReason: found.discovery.unavailableReason };
  }
  if (found !== undefined && found.lane !== "packaged-refused") {
    // The trusted dev launcher's checkout selection (refusal included) outranks an optional npm
    // dependency left from a released installation; a normal npm install keeps its own outcome.
    recordDevLaneDiscovery(activityLog, found.discovery, found.lane, correlationId);
    return devLaneRuntime(found.discovery, correlationId);
  }
  const unavailableReason = unqualifiedInstallReason(host);
  recordUnqualifiedInstall(activityLog, unavailableReason);
  return { unavailableReason };
}

/**
 * No lane offered a runtime. The Workbench names the one step for the installation kind it found
 * (#4068): a desktop package whose bundled runtime did not verify, an npm installation without the
 * runtime package for this computer, or neither (a checkout or an unsupported platform). An
 * installation that declares itself managed outside the app (a folder package, an IT-managed
 * deployment) is told apart in both cases: the person installs and updates nothing there, so it
 * must not be sent to an installer or to an in-app update; its administrator provides the package.
 */
function unqualifiedInstallReason(
  host: Pick<ProductionOpenCodeActivationInput, "env" | "platform" | "arch">,
): UnqualifiedInstallReason {
  const managed = managedOutsideTheApp(host.env);
  if (portableInstallLayoutPresent(host)) {
    return managed ? "managed-runtime-unverified" : "portable-runtime-unverified";
  }
  if (!npmLaneRuntimePackageExpected(host)) return "platform-unqualified";
  return managed ? "managed-runtime-package-missing" : "npm-runtime-package-missing";
}

// An installation declares who manages it; only a person's own `user-local` setup is the app's to
// install into and to update.
function managedOutsideTheApp(env: NodeJS.ProcessEnv): boolean {
  const management = portableManagementFromEnv(env);
  return management !== undefined && management !== "user-local";
}

function recordDevLaneDiscovery(
  activityLog: ServerLogSink,
  discovery: DevLaneOpenCodeDiscovery,
  lane: DevLaneName,
  correlationId: string,
): void {
  if (discovery.outcome === "inactive") return;
  if (discovery.outcome === "activated") {
    activityLog.write(
      activityLogEvent(
        CODING_RUNTIME_DEV_LANE_ACTIVATED_OPERATION,
        { correlationId },
        {
          lane: discovery.runtime.lane,
          target: discovery.runtime.target,
          evidenceClass: discovery.runtime.evidenceClass,
          ...(discovery.runtime.secureRead
            ? {
                secureReadHelperSha256: discovery.runtime.secureRead.artifact.sha256,
                secureReadByteCap:
                  discovery.runtime.secureRead.artifact.byteCap ??
                  SECURE_WORKSPACE_TEXT_READ_MAX_BYTES,
              }
            : {}),
          ...(discovery.runtime.nativeHelperSha256 === undefined
            ? {}
            : { runtimeSupervisorSha256: discovery.runtime.nativeHelperSha256 }),
        },
      ),
    );
    return;
  }
  activityLog.write(
    activityLogEvent(
      CODING_RUNTIME_DEV_LANE_REFUSED_OPERATION,
      {
        level: "warn",
        correlationId,
        errorKind: devLaneRefusalErrorKind(discovery.reason),
      },
      { lane, reason: discovery.reason },
    ),
  );
}

function devLaneRefusalErrorKind(
  reason: DevLaneOpenCodeRefusalReason,
): "unavailable" | "validation-failed" | "unsafe-target" {
  if (reason === "payload-tampered") return "validation-failed";
  if (reason === "native-helper-directory-untrusted" || reason === "payload-unapproved") {
    return "unsafe-target";
  }
  return "unavailable";
}

function devLaneRuntime(
  discovery: DevLaneOpenCodeDiscovery,
  discoveryCorrelationId: string,
): ResolvedRuntime {
  if (discovery.outcome === "activated")
    return { portable: discovery.runtime, discoveryCorrelationId };
  if (discovery.outcome === "inactive") return { unavailableReason: "platform-unqualified" };
  return { unavailableReason: devLaneRefusalReason(discovery.reason) };
}

const DEV_LANE_REFUSAL_REASONS: Readonly<
  Record<DevLaneOpenCodeRefusalReason, CodingWorkbenchRuntimeUnavailableReason>
> = Object.freeze({
  "platform-unsupported": "dev-lane-refused",
  "packaged-install-present": "dev-lane-refused",
  "not-a-dev-checkout": "dev-lane-refused",
  "secure-read-helper-missing": "secure-read-unavailable",
  "secure-read-helper-stale": "secure-read-unavailable",
  "payload-missing": "payload-missing",
  "payload-unapproved": "payload-unapproved",
  "payload-tampered": "payload-tampered",
  // #4359: an earlier OpenCode's package is refused, and the person is told to update Keiko.
  "payload-outdated": "runtime-outdated",
  "native-helper-directory-untrusted": "payload-tampered",
  // The bytes are the approved ones but cannot start: not a release mismatch, a damaged install.
  "payload-not-executable": "payload-tampered",
});

function devLaneRefusalReason(
  reason: DevLaneOpenCodeRefusalReason,
): CodingWorkbenchRuntimeUnavailableReason {
  return DEV_LANE_REFUSAL_REASONS[reason];
}

function resolveSecureRead(
  input: ProductionOpenCodeActivationInput,
  portable: ResolvedPortableOpenCodeRuntime,
): SecureWorkspaceTextReadPort | undefined {
  if (input.secureWorkspaceTextRead !== undefined) return input.secureWorkspaceTextRead;
  if (input.resolveWorkspaceRoot === undefined) return undefined;
  try {
    if ("readerUnavailable" in portable && portable.readerUnavailable !== undefined)
      return createContainedWorkspaceTextReadPort({
        unavailable: portable.readerUnavailable,
        resolveWorkspaceRoot: input.resolveWorkspaceRoot,
      });
    const safeCwd = join(input.runtimeStateDir, "coding-runtime", "secure-read");
    mkdirSync(safeCwd, { recursive: true, mode: 0o700 });
    if (isDevLaneRuntime(portable)) {
      if (!portable.secureRead) return undefined;
      return createDevLaneSecureWorkspaceTextReadPort({
        allowContainedReadOnLaunchRefusal: true,
        binding: portable.secureRead,
        resolveWorkspaceRoot: input.resolveWorkspaceRoot,
        safeCwd,
      });
    }
    if ("evidenceClass" in portable) return undefined;
    return createPackagedSecureWorkspaceTextReadPort({
      allowContainedReadOnLaunchRefusal: true,
      runtime: portable,
      resolveWorkspaceRoot: input.resolveWorkspaceRoot,
      safeCwd,
    });
  } catch {
    return undefined;
  }
}

/** Only the dev-lane union member carries the structural `lane` marker. */
function isDevLaneRuntime(
  portable: ResolvedPortableOpenCodeRuntime,
): portable is DevLanePortableOpenCodeRuntime {
  return "lane" in portable;
}

// The ports a browser reaches the BFF's human routes on: the BFF's own, and in the dev lane the
// BFF behind the runner's public proxy. Never the runtime loopback port.
function humanLoopbackPorts(env: NodeJS.ProcessEnv): readonly number[] {
  return [...new Set([env.KEIKO_UI_PORT, env.KEIKO_DEV_BFF_PORT].map(Number))].filter(
    (port) => isLoopbackPort(port) && port !== Number(env[KEIKO_RUNTIME_PORT_ENV]),
  );
}

function isLoopbackPort(port: number): boolean {
  return Number.isSafeInteger(port) && port > 0 && port <= 65_535;
}

// Only the dev runner names KEIKO_DEV_BFF_PORT, and only in the dev lane does it mean anything.
function bffListenerPortVariable(env: NodeJS.ProcessEnv): "KEIKO_UI_PORT" | "KEIKO_DEV_BFF_PORT" {
  return env.KEIKO_CODING_RUNTIME_DEV_LANE === "1" && env.KEIKO_DEV_BFF_PORT !== undefined
    ? "KEIKO_DEV_BFF_PORT"
    : "KEIKO_UI_PORT";
}

function loopbackBaseUrl(
  env: NodeJS.ProcessEnv,
  variable: typeof KEIKO_RUNTIME_PORT_ENV | "KEIKO_UI_PORT" | "KEIKO_DEV_BFF_PORT",
): string | undefined {
  const port = Number(env[variable]);
  if (!isLoopbackPort(port)) return undefined;
  return `http://127.0.0.1:${String(port)}`;
}
