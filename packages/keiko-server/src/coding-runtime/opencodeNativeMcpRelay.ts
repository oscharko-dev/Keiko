import type {
  ExternalMcpConnection,
  ExternalMcpTool,
  ManagedMcpInvocationContext,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { mcpToolAction } from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import { ManagedMcpError } from "@oscharko-dev/keiko-mcp";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security";
import type {
  NativeMcpMutationJournal,
  NativeMcpCallIdentity,
} from "./opencodeNativeMcpMutationJournal.js";
import { isCodingWorkbenchMode } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import type {
  CodingWorkbenchRuntimeEvent,
  McpServerDefinition,
} from "@oscharko-dev/keiko-contracts";
import { CODING_WORKBENCH_RUNTIME_CONTRACT_VERSION } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";
import { randomUUID } from "node:crypto";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import type { CodingJiraConnections } from "./codingJiraPodMcp.js";
import { isAdmittedOpenCodeNativeToolContract } from "./opencodeNativeTools.js";
import { raceAbort } from "../abort-race.js";
import {
  MCP_RELAY_PATH_PREFIX,
  recordMcpRelay,
  resolveMcpSecretHeaders,
  type McpCredentialRelay,
  type McpRelayTarget,
  type McpUpstreamRequest,
} from "../mcp/mcpCredentialRelay.js";
import { CodingRuntimeLaunchRejectedError } from "./launchFailure.js";
import { OPENCODE_PREPARE_RELAY_CAPACITY } from "./codingRuntimeManager.js";
import {
  mcpServersNeedingRelay,
  type OpenCodeNativeMcpRelayEndpoint,
} from "./opencodeNativeMcp.js";

/**
 * Keiko's MCP relay as a native run binds it (#3903 AC3): a remote server with credential headers
 * is reached at Keiko's attested loopback origin, which the run already reaches for the Model
 * Gateway, and Keiko adds the credentials it reads from its own environment.
 */
export interface OpenCodeMcpRelayInput {
  readonly managed?: CodingJiraConnections | undefined;
  /** Receives a managed server name only after the broker has reserved its relay. */
  readonly onManagedBound?: ((serverName: string) => void) | undefined;
  readonly connectMappedCatalog?:
    | ((name: string, runId: string) => Promise<Pick<ExternalMcpConnection, "signal" | "tools">>)
    | undefined;
  readonly relay: McpCredentialRelay;
  /** Keiko's attested loopback origin. */
  readonly origin: string;
  /** Keiko's own environment, where the `KEIKO_MCP_SECRET_*` values are held. */
  readonly secrets: Readonly<Record<string, string | undefined>>;
}

export const MAPPED_MCP_ADVERTISEMENT_INVALID = "mapped-mcp-advertisement-invalid";
export const MAPPED_MCP_CATALOG_UNAVAILABLE = "mapped-mcp-catalog-unavailable";

type MappedCatalogCheck = (server: McpServerDefinition, connection: ExternalMcpConnection) => void;

interface MappedCatalogOffer {
  readonly name: string;
  readonly source: readonly ExternalMcpTool[];
  readonly tools: ReturnType<typeof mappedToolOffer>;
}

function mappedToolOffer(
  server: McpServerDefinition,
  tools: readonly ExternalMcpTool[],
): readonly { name: string; description: string; parameters: ExternalMcpTool["inputSchema"] }[] {
  return tools
    .filter(({ name }) => Object.hasOwn(server.tools, name))
    .map(({ name, description, inputSchema }) => ({
      name: mcpToolAction(server.name, name),
      description: description ?? "",
      parameters: inputSchema,
    }));
}

function mappedOfferDigest(offer: ReturnType<typeof mappedToolOffer>): string {
  const sorted = [...offer].sort((left, right) => left.name.localeCompare(right.name, "en"));
  return sha256Hex(canonicalise(sorted));
}

async function mappedCatalogOffer(
  relay: OpenCodeMcpRelayInput,
  server: McpServerDefinition,
  runId: string,
  signal: AbortSignal,
): Promise<MappedCatalogOffer> {
  try {
    // On Windows each live Settings check can wait on an OS process. Service queued requests
    // before acquiring a generation and again before accepting an already connected catalogue.
    const windows = process.platform === "win32";
    if (windows) {
      await yieldToEventLoop();
      signal.throwIfAborted();
    }
    const connect = relay.connectMappedCatalog;
    const generation = relay.managed?.generation(server, runId);
    if (connect === undefined || generation === undefined)
      throw new ManagedMcpError("not-admitted");
    const admission = AbortSignal.any([signal, generation]);
    admission.throwIfAborted();
    const connection = await raceAbort(connect(server.name, runId), admission);
    if (windows) await yieldToEventLoop();
    admission.throwIfAborted();
    connection.signal.throwIfAborted();
    const source = connection.tools;
    return { name: server.name, source, tools: mappedToolOffer(server, source) };
  } catch {
    throw new CodingRuntimeLaunchRejectedError(
      "mcp-server-unavailable",
      false,
      MAPPED_MCP_CATALOG_UNAVAILABLE,
    );
  }
}

/** LEGACY-WINDOWS-TOOLS: the selected mapped tool contract must fit before readiness. */
export async function prepareMappedMcpCatalog(
  relay: OpenCodeMcpRelayInput | undefined,
  servers: readonly McpServerDefinition[],
  runId: string,
  signal: AbortSignal,
): Promise<MappedCatalogCheck | undefined> {
  if (servers.length === 0) return undefined;
  if (relay === undefined) {
    throw new CodingRuntimeLaunchRejectedError(
      "mcp-server-unavailable",
      false,
      MAPPED_MCP_CATALOG_UNAVAILABLE,
    );
  }
  const offered = await Promise.all(
    servers.map((server) => mappedCatalogOffer(relay, server, runId, signal)),
  );
  if (
    offered.some(({ tools }) => tools.length === 0) ||
    !isAdmittedOpenCodeNativeToolContract(offered.flatMap(({ tools }) => tools))
  ) {
    throw new CodingRuntimeLaunchRejectedError(
      "mcp-server-unavailable",
      false,
      MAPPED_MCP_ADVERTISEMENT_INVALID,
    );
  }
  const admitted = new Map(
    offered.map(({ name, tools, source }) => [name, { digest: mappedOfferDigest(tools), source }]),
  );
  // Managed catalogues are immutable snapshots. A replacement must match what preparation admitted.
  return (server, connection): void => {
    const source = connection.tools;
    const offer = admitted.get(server.name);
    if (offer?.source === source) return;
    if (mappedOfferDigest(mappedToolOffer(server, source)) !== offer?.digest)
      throw new ManagedMcpError("descriptor-drift");
    offer.source = source;
  };
}

/**
 * A native run has no prepared snapshot: the first catalogue a server serves is its launch
 * catalogue, and a later connection must offer the same tools.
 */
function launchCatalogPin(): MappedCatalogCheck {
  const pinned = new Map<string, { source: readonly ExternalMcpTool[]; readonly digest: string }>();
  return (server, connection): void => {
    const source = connection.tools;
    const known = pinned.get(server.name);
    if (known?.source === source) return;
    const digest = mappedOfferDigest(mappedToolOffer(server, source));
    if (known === undefined) pinned.set(server.name, { source, digest });
    else if (digest !== known.digest) throw new ManagedMcpError("descriptor-drift");
    else known.source = source;
  };
}

type BindRefusal =
  "secret-unavailable" | "secret-invalid" | "secret-too-short" | "relay-unavailable";

// One server's relay target, prepared before anything is bound; `bound` runs once it is bound.
interface PreparedRelay {
  readonly name: string;
  readonly target: McpRelayTarget;
  readonly bound?: () => void;
}

function remoteTarget(
  relay: OpenCodeMcpRelayInput,
  runId: string,
  server: McpServerDefinition,
): PreparedRelay | BindRefusal {
  if (server.transport.kind !== "remote" || server.transport.headers === undefined)
    return "relay-unavailable";
  const resolved = resolveMcpSecretHeaders(server.transport.headers, relay.secrets);
  if (!resolved.ok) return resolved.reason;
  return {
    name: server.name,
    target: {
      runId,
      url: server.transport.url,
      headers: resolved.headers,
      secrets: resolved.secrets,
    },
  };
}

interface NativeMutationAdmission {
  readonly journal: NativeMcpMutationJournal | undefined;
  readonly readmit: ((identity: NativeMcpCallIdentity) => boolean) | undefined;
}
function managedInvocationContext(
  runId: string,
  server: McpServerDefinition,
  signal: AbortSignal,
  onUncertainMutation: (() => Promise<void>) | undefined,
  mutation: NativeMutationAdmission,
): ManagedMcpInvocationContext {
  return {
    invocationId: randomUUID(),
    correlationId: runId,
    signal,
    beforeEffect: () => !signal.aborted,
    onUncertainMutation,
    beginReadCapture: (request) => mutation.journal?.beginReadCapture({ ...request, runId }),
    beginMutation: (request) =>
      mutation.journal?.begin({
        ...request,
        runId,
        serverName: server.name,
        configurationDigest: sha256Hex(canonicalise(server)),
        beforeEffect: (identity) => !signal.aborted && mutation.readmit?.(identity) === true,
      }),
  };
}

/** The relay's send hooks the managed server's invocation carries on, when the exchange has them. */
function sendHooks(
  request: McpUpstreamRequest,
): Pick<McpUpstreamRequest, "onResponseSettled" | "onBeforeSend"> {
  return {
    ...(request.onResponseSettled === undefined
      ? {}
      : { onResponseSettled: request.onResponseSettled }),
    ...(request.onBeforeSend === undefined ? {} : { onBeforeSend: request.onBeforeSend }),
  };
}

function managedTarget(
  input: BindInput,
  server: McpServerDefinition,
  onUncertainMutation: (() => Promise<void>) | undefined,
  catalogCheck: MappedCatalogCheck,
): PreparedRelay | BindRefusal {
  const { activityLog: log, mappedCatalogCheck, runId } = input;
  const manager = input.relay?.managed;
  const mutation = { journal: input.mutations, readmit: input.readmitMutation };
  if (manager === undefined) return "relay-unavailable";
  try {
    const generation = manager.generation(server, runId);
    // A layer that refuses the run (its authority no longer current) leaves only this server out.
    if (generation.aborted) return "relay-unavailable";
    const target: McpRelayTarget = {
      runId,
      url: "https://managed-mcp.invalid/mcp",
      headers: {},
      secrets: [],
      signal: generation,
      upstream: (_url, request) => {
        const signal = AbortSignal.any([generation, request.signal]);
        const managedRequest = new Request("https://managed-mcp.invalid/mcp", {
          method: request.method,
          headers: request.headers,
          ...(request.body === undefined ? {} : { body: request.body }),
          signal,
        });
        const context = {
          ...managedInvocationContext(runId, server, signal, onUncertainMutation, mutation),
          ...sendHooks(request),
        };
        return manager.serve(server.name, managedRequest, context, (connection) => {
          catalogCheck(server, connection);
        });
      },
    };
    const bound = (): void => {
      input.relay?.onManagedBound?.(server.name);
      if (mappedCatalogCheck === undefined) prewarmManaged(manager, server, runId, log);
    };
    return { name: server.name, target, bound };
  } catch {
    recordMcpRelay(log, runId, MANAGED_BIND_REFUSAL);
    return "relay-unavailable";
  }
}

/**
 * Starts the shared connection while the run is still being launched. The runtime fetches a bound
 * server's tools as soon as its session opens and gives that fetch a short budget of its own; a
 * cold stdio spawn (process start, handshake, first listing) would otherwise run inside it and the
 * server's tools would be missing for the whole run. The same shared connection serves the first
 * request, so this adds no second process; a failure is on the log and the first request retries.
 */
function prewarmManaged(
  manager: NonNullable<OpenCodeMcpRelayInput["managed"]>,
  server: McpServerDefinition,
  runId: string,
  log: ServerLogSink | undefined,
): void {
  const connect = manager.connect;
  if (connect === undefined) return;
  // A port that throws at once fails like one that rejects: on the log, never past the binding.
  warmed(connect, server.name, runId).then(
    () => undefined,
    (error: unknown) => {
      recordMcpRelay(log, runId, {
        action: "bind",
        outcome: "failed",
        reason: "upstream-failed",
        error,
      });
    },
  );
}

// Calls the port at once; an async function turns a synchronous throw into a rejection.
async function warmed(
  connect: (name: string, correlationId: string) => Promise<unknown>,
  name: string,
  runId: string,
): Promise<void> {
  await connect(name, runId);
}

const MANAGED_BIND_REFUSAL = {
  action: "bind",
  outcome: "refused",
  reason: "relay-unavailable",
  refusedServerCount: 1,
} as const;

function recoverOnce(
  input: Parameters<typeof recoverUncertainMutation>[0],
): (() => Promise<void>) | undefined {
  if (input.onUncertainMutation === undefined) return undefined;
  let recovery: Promise<void> | undefined;
  return (): Promise<void> => (recovery ??= recoverUncertainMutation(input));
}

/**
 * The relay endpoints of one native run's servers with credential headers, by server name. A server
 * whose credential cannot be had, or that no relay can bind, is left out; one line records the
 * counts and the first refusal.
 */
export function bindNativeMcpRelays(input: {
  readonly servers: readonly McpServerDefinition[];
  readonly mappedCatalogCheck?: MappedCatalogCheck | undefined;
  readonly mutations?: NativeMcpMutationJournal | undefined;
  readonly readmitMutation?: ((identity: NativeMcpCallIdentity) => boolean) | undefined;
  readonly mode: string | undefined;
  readonly runId: string;
  readonly relay: OpenCodeMcpRelayInput | undefined;
  readonly activityLog: ServerLogSink | undefined;
  /** Existing run authority owner; absent makes native writes unavailable before dispatch. */
  readonly onUncertainMutation?: (() => Promise<void>) | undefined;
}): ReadonlyMap<string, OpenCodeNativeMcpRelayEndpoint> {
  const servers =
    input.relay?.managed === undefined
      ? mcpServersNeedingRelay(input.servers, input.mode)
      : input.servers.filter((server) => isCodingWorkbenchMode(input.mode) && server.enabled);
  const endpoints = new Map<string, OpenCodeNativeMcpRelayEndpoint>();
  if (servers.length === 0) return endpoints;
  const refusals: BindRefusal[] = [];
  const prepared: PreparedRelay[] = [];
  const onUncertainMutation = recoverOnce(input);
  const catalogCheck = input.mappedCatalogCheck ?? launchCatalogPin();
  for (const server of servers) {
    const target = preparedRelay(input, server, onUncertainMutation, catalogCheck);
    if (typeof target === "string") refusals.push(target);
    else prepared.push(target);
  }
  if (input.relay !== undefined)
    reserveRelays(input, input.relay, prepared, refusals.length, endpoints);
  const [reason] = refusals;
  recordMcpRelay(input.activityLog, input.runId, {
    action: "bind",
    outcome: endpoints.size > 0 ? "bound" : "refused",
    relayedServerCount: endpoints.size,
    refusedServerCount: refusals.length,
    ...(reason === undefined ? {} : { reason }),
  });
  return endpoints;
}

type BindInput = Parameters<typeof bindNativeMcpRelays>[0];

function preparedRelay(
  input: BindInput,
  server: McpServerDefinition,
  onUncertainMutation: (() => Promise<void>) | undefined,
  catalogCheck: MappedCatalogCheck,
): PreparedRelay | BindRefusal {
  if (input.relay === undefined) return "relay-unavailable";
  if (input.relay.managed === undefined) return remoteTarget(input.relay, input.runId, server);
  return managedTarget(input, server, onUncertainMutation, catalogCheck);
}

/**
 * Reserves the run's relays as one (#4698 review): every prepared server is bound, or the launch is
 * refused as retryable before any tool configuration is published, so a full relay never starts a
 * run with a silent part of its tools. The run's stop and failed-start paths release them all.
 */
function reserveRelays(
  input: BindInput,
  relay: OpenCodeMcpRelayInput,
  prepared: readonly PreparedRelay[],
  refusedServerCount: number,
  endpoints: Map<string, OpenCodeNativeMcpRelayEndpoint>,
): void {
  if (prepared.length === 0) return;
  const bindings = relay.relay.bindAll(prepared.map(({ target }) => target));
  if (bindings === undefined) {
    recordMcpRelay(input.activityLog, input.runId, {
      action: "bind",
      outcome: "refused",
      relayedServerCount: 0,
      refusedServerCount: refusedServerCount + prepared.length,
      reason: "relay-unavailable",
    });
    throw new CodingRuntimeLaunchRejectedError(
      "host-unavailable",
      true,
      OPENCODE_PREPARE_RELAY_CAPACITY,
    );
  }
  prepared.forEach((server, index) => {
    const binding = bindings[index];
    if (binding === undefined) throw new Error("relay-bind-invariant");
    endpoints.set(server.name, {
      url: `${relay.origin}${MCP_RELAY_PATH_PREFIX}${binding.relayId}`,
      capability: binding.capability,
    });
    server.bound?.();
  });
}

async function recoverUncertainMutation(input: {
  readonly runId: string;
  readonly relay: OpenCodeMcpRelayInput | undefined;
  readonly activityLog: ServerLogSink | undefined;
  readonly onUncertainMutation?: (() => Promise<void>) | undefined;
}): Promise<void> {
  // Revoke every MCP capability synchronously before asking the existing run owner for recovery.
  input.relay?.relay.releaseRun(input.runId);
  try {
    recordMcpRelay(input.activityLog, input.runId, {
      action: "request",
      outcome: "failed",
      reason: "mutation-outcome-unknown",
    });
  } finally {
    await input.onUncertainMutation?.();
  }
}

interface NativeMcpRecoveryOwner {
  readonly runId: string;
  readonly onRuntimeEvent: (event: CodingWorkbenchRuntimeEvent) => void;
  readonly authorityLifecycle: {
    readonly revokeRuntime: (runId: string) => boolean | Promise<boolean>;
    readonly markRuntimeRecoveryRequired: (runId: string) => boolean | Promise<boolean>;
  };
}

/** Queue recovery on the durable lifecycle owner before revocation can emit late terminal events. */
export async function recoverNativeMcpRun(input: NativeMcpRecoveryOwner): Promise<void> {
  try {
    input.onRuntimeEvent({
      schemaVersion: CODING_WORKBENCH_RUNTIME_CONTRACT_VERSION,
      eventId: `mcp-recovery-${input.runId}`,
      runId: input.runId,
      occurredAt: new Date().toISOString(),
      kind: "failure-redacted",
      failureCode: "recovery-required",
    });
  } finally {
    await revokeNativeMcpAuthority(input);
  }
}

async function revokeNativeMcpAuthority(input: NativeMcpRecoveryOwner): Promise<void> {
  let marked: boolean;
  try {
    if (!(await input.authorityLifecycle.revokeRuntime(input.runId)))
      throw new Error("Native MCP authority revocation unavailable");
  } finally {
    marked = await input.authorityLifecycle.markRuntimeRecoveryRequired(input.runId);
  }
  if (!marked) throw new Error("Native MCP run recovery unavailable");
}
