import { createHash } from "node:crypto";
import { join } from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import type {
  ExternalMcpConnection,
  ExternalMcpRefusedTool,
  ExternalMcpTool,
  ManagedMcpConfirmationAnswer,
  ManagedMcpInvocationContext,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import type {
  McpServerDefinition,
  McpRemoteTransport,
  McpServerConnectionView,
} from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { deepRedactStrings, redactContent } from "@oscharko-dev/keiko-security";
import {
  connectExternalMcp,
  isLocalDeadlineError,
  createMcpRelayEndpoint,
  ManagedMcpError,
  noEffectError,
  supportsOwnedMcpStdio,
  type McpNativeStdioOwner,
  type ExternalMcpTransportOptions,
} from "@oscharko-dev/keiko-mcp";
import {
  gatewayFetch,
  type GatewayFetchOptions,
  type OutboundHttpEgressConfig,
} from "@oscharko-dev/keiko-model-gateway/internal/http";
import { savePrivateJson } from "../private-json.js";
import { recordMcpRelay, resolveMcpSecretHeaders } from "./mcpCredentialRelay.js";
import { HUNG_TIMEOUTS_BEFORE_RECYCLE, McpReconnectPolicy } from "./mcpReconnectPolicy.js";
import { McpServerAdmissionChangedError, type McpSettingsStore } from "./mcpSettingsStore.js";
import type { McpAuthorization } from "./mcpAuthorization.js";

import { raceAbort } from "../abort-race.js";
import type { McpNativeProcessOwnerSource } from "../mcpNativeProcessOwner.js";

const CONFIGURED_MCP_RESPONSE_LIMIT = 2 * 1024 * 1024;

export interface ConfiguredMcpConnections {
  /** Current shared runtime facts only; inspection never starts a transport or executes a tool. */
  readonly inspect: (correlationId: string) => readonly McpServerConnectionView[];
  readonly connect: (name: string, correlationId: string) => Promise<ExternalMcpConnection>;
  /**
   * The tools an already connected server advertised, or undefined while it is idle, connecting,
   * failed, unsupported or revoked. A peek: it never starts a transport or awaits one. Absent on a
   * port that cannot peek, which a reader treats as "not connected".
   */
  readonly connectedTools?: (
    name: string,
    correlationId: string,
  ) => readonly ExternalMcpTool[] | undefined;
  readonly generation: (server: McpServerDefinition, correlationId: string) => AbortSignal;
  readonly serve: (
    name: string,
    request: Request,
    context: ManagedMcpInvocationContext,
    checkCatalog?: (connection: ExternalMcpConnection) => void,
  ) => Promise<Response>;
  readonly close: () => Promise<void>;
}
interface ConnectionOptions {
  readonly nativeOwner?: McpNativeProcessOwnerSource | undefined;
  readonly authorization?: McpAuthorization;
  readonly settings: McpSettingsStore;
  readonly stateDir: string;
  readonly log: ServerLogSink;
  readonly egress: () => OutboundHttpEgressConfig | undefined;
  readonly connect?: typeof connectExternalMcp;
  readonly fetch?: typeof gatewayFetch;
  /** Clock for the reconnect backoff; tests inject one. */
  readonly now?: () => number;
}
type Options = ConnectionOptions & { readonly windows: boolean };

/**
 * What the shared connection's callers report back: a success clears the failure history, and a
 * run of timeouts with no success in between proves the server is connected but hung, so the
 * connection is recycled instead of costing every following call a full deadline.
 */
interface ConnectionHealth {
  readonly succeeded: () => void;
  readonly timedOut: (connection: ExternalMcpConnection, correlationId: string) => void;
}

function currentServer(options: Options, name: string, correlationId: string): McpServerDefinition {
  const server = options.settings.read(correlationId).servers.find((entry) => entry.name === name);
  if (server?.enabled !== true) throw new ManagedMcpError("not-admitted");
  return server;
}

function currentGeneration(
  options: Options,
  server: McpServerDefinition,
  correlationId: string,
): AbortSignal {
  try {
    return options.settings.generation(server, correlationId);
  } catch {
    throw new ManagedMcpError("not-admitted");
  }
}

/** One verified read admits the attached connection and supplies what its metadata is checked for. */
function admittedSecrets(
  options: Options,
  server: McpServerDefinition,
  correlationId: string,
): ReadonlyMap<string, string> {
  try {
    return options.settings.admittedSecrets(server, correlationId);
  } catch (error) {
    if (error instanceof McpServerAdmissionChangedError) throw new ManagedMcpError("not-admitted");
    throw error;
  }
}

/** SDK routing is never permitted to change the credential's configured origin or resource tree. */
function targetAllowed(server: McpServerDefinition, target: URL): boolean {
  if (server.transport.kind !== "remote") return false;
  const base = new URL(server.transport.url);
  if (
    target.origin !== base.origin ||
    target.username !== "" ||
    target.password !== "" ||
    target.hash !== ""
  )
    return false;
  return server.transport.protocol === "sse"
    ? target.pathname.startsWith(base.pathname.slice(0, base.pathname.lastIndexOf("/") + 1))
    : target.href === base.href;
}

function remoteHeaders(
  options: Options,
  server: McpServerDefinition,
  transport: McpRemoteTransport,
  request: Request,
  correlationId: string,
): Headers {
  const secrets = options.settings.connectionSecrets(server, correlationId);
  const credentials = resolveMcpSecretHeaders(transport.headers ?? {}, Object.fromEntries(secrets));
  if (!credentials.ok) throw new ManagedMcpError("not-admitted");
  const headers = new Headers(request.headers);
  for (const [name, value] of Object.entries(credentials.headers)) headers.set(name, value);
  return headers;
}
async function requestPayload(request: Request): Promise<Uint8Array<ArrayBuffer> | undefined> {
  if (request.body === null) return undefined;
  const body = new Uint8Array(await request.arrayBuffer());
  if (body.byteLength > 2 * 1024 * 1024) throw new ManagedMcpError("invalid-arguments");
  return body;
}
function requireRequestCurrent(
  options: Options,
  server: McpServerDefinition,
  correlationId: string,
  signal: AbortSignal,
  invocation?: ManagedMcpInvocationContext,
): void {
  currentGeneration(options, server, correlationId);
  if (signal.aborted || (invocation !== undefined && !invocation.beforeEffect()))
    throw new ManagedMcpError("not-admitted");
}
/** What every request of a remote server shares: its size bound, its log and its network class. */
function governedRequestOptions(
  options: Options,
  transport: McpRemoteTransport,
  correlationId: string,
  method: string,
): Pick<
  GatewayFetchOptions,
  "maxResponseBytes" | "maxSseEventBytes" | "log" | "logContext" | "egress"
> {
  const persistentSse = transport.protocol === "sse" && method === "GET";
  return {
    maxResponseBytes: CONFIGURED_MCP_RESPONSE_LIMIT,
    ...(persistentSse ? { maxSseEventBytes: CONFIGURED_MCP_RESPONSE_LIMIT } : {}),
    log: options.log,
    logContext: { correlationId },
    egress: {
      ...options.egress(),
      allowPrivateNetwork: transport.network === "private",
      requiredTargetClass: transport.network ?? "public",
      allowLinkLocalAndMetadata: false,
      denyLoopback: true,
      pinProxiedConnectTarget: true,
    },
  };
}

function remoteRequest(
  server: McpServerDefinition,
  input: RequestInfo | URL,
  init: RequestInit | undefined,
): Request {
  const request = new Request(input, init);
  if (
    !targetAllowed(server, new URL(request.url)) ||
    !new Set(["GET", "POST", "DELETE"]).has(request.method)
  )
    throw new ManagedMcpError("not-admitted");
  return request;
}

// The SDK may already have committed a durable dispatch for a write. Only discovery traffic
// and explicitly read-only catalogues can safely yield here, before live credential admission.
function namedReadsOnly(server: McpServerDefinition): boolean {
  const risks = Object.values(server.tools);
  return (
    server.discovery !== "automatic" && risks.length > 0 && risks.every((risk) => risk === "read")
  );
}

function assertRequestActive(
  signal: AbortSignal,
  request: Request,
  invocation: ManagedMcpInvocationContext | undefined,
): void {
  if (signal.aborted || request.signal.aborted || invocation?.signal.aborted)
    throw new ManagedMcpError("not-admitted");
}

function remoteTransport(
  options: Options,
  server: McpServerDefinition,
  correlationId: string,
  signal: AbortSignal,
): ExternalMcpTransportOptions {
  if (server.transport.kind !== "remote") throw new ManagedMcpError("not-admitted");
  const transport = server.transport;
  const readOnly = options.windows && namedReadsOnly(server);
  const canYield = (invocation?: ManagedMcpInvocationContext): boolean =>
    options.windows && (invocation === undefined || readOnly);
  return {
    kind: "remote",
    url: transport.url,
    transport: transport.protocol ?? "streamable-http",
    fetch: async (input, init, invocation): Promise<Response> => {
      // Runs share a connection: a call belongs to the run that makes it, not to the one that opened it.
      const requestCorrelationId = invocation?.correlationId ?? correlationId;
      const yieldForChecks = canYield(invocation);
      if (yieldForChecks) await yieldToEventLoop();
      requireRequestCurrent(options, server, requestCorrelationId, signal, invocation);
      const request = remoteRequest(server, input, init);
      const body = await requestPayload(request);
      if (yieldForChecks) {
        await yieldToEventLoop();
        assertRequestActive(signal, request, invocation);
      }
      const headers = await authorizedHeaders(
        options,
        server,
        request,
        requestCorrelationId,
        invocation,
      );
      requireRequestCurrent(options, server, requestCorrelationId, signal, invocation);
      const response = await (options.fetch ?? gatewayFetch)(request.url, {
        method: request.method,
        headers,
        ...(body === undefined ? {} : { body }),
        redirect: "manual",
        signal: AbortSignal.any([signal, request.signal]),
        ...governedRequestOptions(options, transport, requestCorrelationId, request.method),
      });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        throw new ManagedMcpError("not-admitted");
      }
      return response;
    },
  };
}

async function authorizedHeaders(
  options: Options,
  server: McpServerDefinition,
  request: Request,
  correlationId: string,
  invocation: ManagedMcpInvocationContext | undefined,
): Promise<Headers> {
  const transport = server.transport;
  if (transport.kind !== "remote") throw new ManagedMcpError("not-admitted");
  const headers = remoteHeaders(options, server, transport, request, correlationId);
  if (transport.oauth !== undefined) {
    if (options.authorization === undefined) throw new ManagedMcpError("not-admitted");
    const token = await options.authorization.token(server, correlationId);
    invocation?.observeCredential?.(token);
    headers.set("Authorization", `Bearer ${token}`);
  }
  return headers;
}

function assertMcpConnectionOpen(signal: AbortSignal): void {
  if (signal.aborted) throw new ManagedMcpError("closed");
}

async function admittedNativeOwner(
  source: McpNativeProcessOwnerSource | undefined,
  signal: AbortSignal,
): Promise<McpNativeStdioOwner | undefined> {
  if (source === undefined) {
    if (!supportsOwnedMcpStdio()) throw new ManagedMcpError("not-admitted");
    return undefined;
  }
  try {
    signal.throwIfAborted();
    const owner = await raceAbort(source.resolve(), signal);
    signal.throwIfAborted();
    if (owner === undefined) throw new ManagedMcpError("not-admitted");
    return owner;
  } catch (error) {
    if (signal.aborted) throw new ManagedMcpError("closed");
    throw error;
  }
}

async function localTransport(
  options: Options,
  server: McpServerDefinition,
  signal: AbortSignal,
  correlationId: string,
): Promise<ExternalMcpTransportOptions> {
  if (server.transport.kind !== "local") throw new ManagedMcpError("not-admitted");
  assertMcpConnectionOpen(signal);
  const environment = { ...server.transport.environment };
  const secrets = options.settings.connectionSecrets(server, correlationId);
  for (const [name, reference] of Object.entries(server.transport.secretEnvironment ?? {})) {
    const value = secrets.get(reference.secretEnv);
    if (value === undefined) throw new ManagedMcpError("not-admitted");
    environment[name] = `${reference.prefix ?? ""}${value}`;
  }
  const nativeOwner = await admittedNativeOwner(options.nativeOwner, signal);
  currentGeneration(options, server, correlationId);
  assertMcpConnectionOpen(signal);
  const identity = createHash("sha256").update(server.name).digest("hex");
  const cwd = join(options.stateDir, "mcp-runtime", identity);
  savePrivateJson(join(cwd, "owner.json"), { schemaVersion: 1 });
  return {
    kind: "local",
    command: server.transport.command,
    cwd,
    environment,
    ...(nativeOwner === undefined ? {} : { nativeOwner }),
  };
}

function oauthCredentials(options: Options, server: McpServerDefinition): readonly string[] {
  return server.transport.kind === "remote" && server.transport.oauth !== undefined
    ? (options.authorization?.credentials(server) ?? [])
    : [];
}
function projectMcpResult(
  data: CatalogJsonObject,
  credentials: readonly string[],
): CatalogJsonObject {
  const safe = deepRedactStrings(data, (text) =>
    redactContent(text, "preserve", credentials),
  ) as CatalogJsonObject;
  const serialized = JSON.stringify(safe);
  if (redactContent(serialized, "preserve", credentials) !== serialized)
    throw new ManagedMcpError("protocol-error");
  return safe;
}
/** A refusal before the call, even one raised by the check itself, is effect-free. */
function admittedBeforeCall(beforeEffect: () => boolean): boolean {
  try {
    return beforeEffect();
  } catch (error) {
    throw error instanceof ManagedMcpError ? noEffectError(error.reason) : error;
  }
}
async function callObserved(
  connection: ExternalMcpConnection,
  health: ConnectionHealth,
  name: string,
  args: CatalogJsonObject,
  context: ManagedMcpInvocationContext,
): Promise<CatalogJsonObject> {
  try {
    const data = await connection.call(name, args, context);
    health.succeeded();
    return data;
  } catch (error) {
    // Only a deadline the server let pass counts toward recycling; a call that expired in Keiko's
    // own declaration queue never asked the server (Codex review #10).
    if (
      error instanceof ManagedMcpError &&
      error.reason === "deadline-exceeded" &&
      !isLocalDeadlineError(error)
    )
      health.timedOut(connection, context.correlationId);
    throw error;
  }
}
function credentialFreeRefusedTools(
  refused: readonly ExternalMcpRefusedTool[],
  secrets: readonly string[],
): readonly ExternalMcpRefusedTool[] {
  return refused.map((tool) =>
    tool.name === undefined || redactContent(tool.name, "preserve", secrets) === tool.name
      ? tool
      : { reason: tool.reason },
  );
}
/** The server's question reaches a card and the person: the credential floor applies to it. */
function credentialFreeQuestion(
  confirm: ManagedMcpInvocationContext["confirmServerRequest"],
  secrets: () => readonly string[],
): ManagedMcpInvocationContext["confirmServerRequest"] {
  return confirm === undefined
    ? undefined
    : (request): Promise<ManagedMcpConfirmationAnswer> =>
        confirm({ ...request, message: redactContent(request.message, "preserve", secrets()) });
}
/**
 * Metadata defines dispatch identities/schema: refuse credential-bearing metadata rather than
 * rewriting it. The names of set-aside tools reach the Settings card, so they pass the same check.
 */
function admitMetadata(connection: ExternalMcpConnection, secrets: readonly string[]): void {
  const metadata = JSON.stringify([connection.tools, connection.refusedTools ?? []]);
  if (redactContent(metadata, "preserve", secrets) === metadata) return;
  throw new ManagedMcpError("not-admitted");
}
function guardedConnection(
  options: Options,
  server: McpServerDefinition,
  signal: AbortSignal,
  connection: ExternalMcpConnection,
  health: ConnectionHealth,
  configured: ReadonlyMap<string, string>,
): ExternalMcpConnection {
  // OAuth refreshes keep the connection alive, so the current tokens join the floor each time.
  const floor = (known: Iterable<string>): string[] => [
    ...known,
    ...oauthCredentials(options, server),
  ];
  const secrets = floor(configured.values());
  admitMetadata(connection, secrets);
  return {
    signal: connection.signal,
    ...(connection.windowsTracked ? { windowsTracked: true as const } : {}),
    tools: connection.tools,
    // A later listing can set different tools aside, so the card reads the live value, and a name
    // the connect-time check never saw loses its name when it carries a configured credential.
    get refusedTools(): readonly ExternalMcpRefusedTool[] {
      return credentialFreeRefusedTools(connection.refusedTools ?? [], floor(secrets));
    },
    // The wrapper forwards the caller's context unchanged, so the inner gate stays the gate.
    ...(connection.dispatchGate === true ? { dispatchGate: true } : {}),
    close: () => connection.close(),
    call: async (name, args, context): Promise<CatalogJsonObject> => {
      if (options.windows && server.transport.kind === "remote" && server.tools[name] === "read") {
        await yieldToEventLoop();
        if (context.signal.aborted) throw noEffectError("aborted");
      }
      const credentials = new Set(secrets);
      const beforeEffect = (): boolean => {
        currentGeneration(options, server, context.correlationId);
        return !signal.aborted && context.beforeEffect();
      };
      if (!admittedBeforeCall(beforeEffect)) throw noEffectError("not-admitted");
      const data = await callObserved(connection, health, name, args, {
        ...context,
        signal: AbortSignal.any([signal, context.signal]),
        beforeEffect,
        confirmServerRequest: credentialFreeQuestion(context.confirmServerRequest, () =>
          floor(credentials),
        ),
        observeCredential: (value): void => {
          credentials.add(value);
          context.observeCredential?.(value);
        },
      });
      if (!beforeEffect()) throw new ManagedMcpError("not-admitted");
      return projectMcpResult(data, floor(credentials));
    },
  };
}

/** One shared connection per current server definition; Settings commits revoke live transports. */
interface ConnectionEntry {
  readonly signal: AbortSignal;
  readonly connection: Promise<ExternalMcpConnection>;
  client?: ExternalMcpConnection;
  failed: boolean;
  /** The failure that ended this connection is already counted in the reconnect policy. */
  counted: boolean;
  endpoint?: ReturnType<typeof createMcpRelayEndpoint>;
}

function endpointFor(
  entry: ConnectionEntry | undefined,
  connection: ExternalMcpConnection,
  server: McpServerDefinition,
  checkCatalog: Parameters<ConfiguredMcpConnections["serve"]>[3],
): ReturnType<typeof createMcpRelayEndpoint> {
  if (entry === undefined || entry.signal.aborted) throw new ManagedMcpError("not-admitted");
  checkCatalog?.(connection);
  if (entry.endpoint !== undefined) return entry.endpoint;
  const endpoint = createMcpRelayEndpoint(connection, server.tools);
  entry.endpoint = endpoint;
  AbortSignal.any([entry.signal, connection.signal]).addEventListener(
    "abort",
    () => {
      void endpoint.close().catch(() => undefined);
    },
    { once: true },
  );
  return endpoint;
}

function unsupportedLocalServer(options: Options, server: McpServerDefinition): boolean {
  return (
    server.transport.kind === "local" &&
    (options.nativeOwner?.unsupported() ?? !supportsOwnedMcpStdio())
  );
}
/** The card names at most this many set-aside tools; the count in the log is complete. */
const MAX_REFUSED_TOOLS_SHOWN = 32;
/** On Windows an enabled, supported local server says that its program runs outside the sandbox. */
function connectionView(
  options: Options,
  connections: ReadonlyMap<string, ConnectionEntry>,
  server: McpServerDefinition,
): McpServerConnectionView {
  const view = connectionStateView(options, connections, server);
  const usable = view.state !== "disabled" && view.state !== "unsupported";
  return options.windows && server.transport.kind === "local" && usable
    ? { ...view, outsideSandbox: true }
    : view;
}
function connectionStateView(
  options: Options,
  connections: ReadonlyMap<string, ConnectionEntry>,
  server: McpServerDefinition,
): McpServerConnectionView {
  const idle = {
    name: server.name,
    state: server.enabled ? "idle" : "disabled",
    toolCount: null,
  } as const;
  if (!server.enabled) return idle;
  if (unsupportedLocalServer(options, server))
    return { name: server.name, state: "unsupported", toolCount: null };
  // The caller's Settings read already reconciled and aborted superseded generations.
  const entry = connections.get(server.name);
  if (entry === undefined || entry.signal.aborted) return idle;
  if (entry.failed || entry.client?.signal.aborted === true)
    return { name: server.name, state: "failed", toolCount: null };
  return entry.client === undefined
    ? { name: server.name, state: "connecting", toolCount: null }
    : connectedView(server.name, entry.client);
}
function connectedView(name: string, client: ExternalMcpConnection): McpServerConnectionView {
  const refused = client.refusedTools ?? [];
  return {
    name,
    state: "connected",
    ...(client.windowsTracked ? { windowsTracked: true as const } : {}),
    toolCount: client.tools.length,
    ...(refused.length === 0
      ? {}
      : {
          refusedTools: refused.slice(0, MAX_REFUSED_TOOLS_SHOWN),
          refusedToolCount: refused.length,
        }),
  };
}
function connectedToolsOf(
  options: Options,
  connections: ReadonlyMap<string, ConnectionEntry>,
  name: string,
  correlationId: string,
): readonly ExternalMcpTool[] | undefined {
  const server = options.settings.read(correlationId).servers.find((entry) => entry.name === name);
  if (server === undefined) return undefined;
  const view = connectionView(options, connections, server);
  return view.state === "connected" ? connections.get(name)?.client?.tools : undefined;
}
async function openConnection(
  options: Options,
  server: McpServerDefinition,
  signal: AbortSignal,
  correlationId: string,
  previous: ExternalMcpConnection | undefined,
  health: ConnectionHealth,
): Promise<ExternalMcpConnection> {
  await previous?.close();
  const transport =
    server.transport.kind === "remote"
      ? remoteTransport(options, server, correlationId, signal)
      : await localTransport(options, server, signal, correlationId);
  const client = await (options.connect ?? connectExternalMcp)({
    transport,
    log: options.log,
    correlationId,
    signal,
    // Automatic discovery needs the whole catalog; otherwise only the registry's tools matter.
    allowedTools: server.discovery === "automatic" ? undefined : Object.keys(server.tools),
    serverDigest: createHash("sha256").update(server.name).digest("hex"),
  });
  try {
    const configured = admittedSecrets(options, server, correlationId);
    if (signal.aborted || client.signal.aborted) throw new ManagedMcpError("closed");
    return guardedConnection(options, server, signal, client, health, configured);
  } catch (error) {
    // The failed handoff never installs an entry that can close this connection later.
    void client.close().catch(() => undefined);
    throw error;
  }
}
/** A connection that ended on its own, other than by a catalog change, counts as a failure. */
function noteEndedConnection(
  existing: ConnectionEntry | undefined,
  policy: McpReconnectPolicy,
  name: string,
): void {
  const reason: unknown = existing?.client?.signal.reason;
  if (
    existing?.client?.signal.aborted !== true ||
    existing.counted ||
    (reason instanceof ManagedMcpError && reason.reason === "descriptor-drift")
  )
    return;
  // Once per ended connection: later calls during the backoff see the same dead entry.
  existing.counted = true;
  policy.failed(name);
}
function refuseDuringBackoff(
  options: Options,
  policy: McpReconnectPolicy,
  name: string,
  correlationId: string,
): ManagedMcpError | undefined {
  try {
    policy.admit(name);
    return undefined;
  } catch (error) {
    if (policy.refused(name, correlationId))
      recordMcpRelay(options.log, correlationId, {
        action: "request",
        outcome: "refused",
        reason: "reconnect-backoff",
        failureCount: policy.failures(name),
        backoffMs: policy.remainingMs(name),
      });
    return error instanceof ManagedMcpError ? error : new ManagedMcpError("backoff");
  }
}
function healthOf(
  options: Options,
  policy: McpReconnectPolicy,
  name: string,
  entry: () => ConnectionEntry,
): ConnectionHealth {
  let timeouts = 0;
  return {
    succeeded: (): void => {
      timeouts = 0;
      policy.succeeded(name);
    },
    timedOut: (connection, correlationId): void => {
      if (++timeouts < HUNG_TIMEOUTS_BEFORE_RECYCLE) return;
      timeouts = 0;
      entry().counted = true;
      const failures = policy.failed(name);
      recordMcpRelay(options.log, correlationId, {
        action: "request",
        outcome: "failed",
        reason: "server-hung-recycled",
        failureCount: failures,
        backoffMs: policy.remainingMs(name),
      });
      void connection.close().catch(() => undefined);
    },
  };
}
function connectCurrent(
  options: Options,
  lifetime: AbortSignal,
  connections: Map<string, ConnectionEntry>,
  policy: McpReconnectPolicy,
  name: string,
  correlationId: string,
): Promise<ExternalMcpConnection> {
  if (lifetime.aborted) return Promise.reject(new ManagedMcpError("closed"));
  const admitted = options.settings.admitServer(name, correlationId);
  if (admitted === undefined) throw new ManagedMcpError("not-admitted");
  const { server, generation } = admitted;
  const existing = connections.get(name);
  if (
    existing !== undefined &&
    !existing.signal.aborted &&
    !existing.failed &&
    existing.client?.signal.aborted !== true
  )
    return existing.connection;
  noteEndedConnection(existing, policy, name);
  const refused = refuseDuringBackoff(options, policy, name, correlationId);
  if (refused !== undefined) return Promise.reject(refused);
  const signal = AbortSignal.any([lifetime, generation]);
  const health = healthOf(options, policy, name, () => entry);
  const connection = openConnection(
    options,
    server,
    signal,
    correlationId,
    existing?.client,
    health,
  ).then((client) => {
    entry.client = client;
    return client;
  });
  const entry: ConnectionEntry = { signal, connection, failed: false, counted: false };
  connections.set(name, entry);
  watchEntry(connections, policy, name, entry, generation);
  return connection;
}
function watchEntry(
  connections: Map<string, ConnectionEntry>,
  policy: McpReconnectPolicy,
  name: string,
  entry: ConnectionEntry,
  generation: AbortSignal,
): void {
  entry.signal.addEventListener(
    "abort",
    () => {
      if (connections.get(name) === entry) connections.delete(name);
      // A changed configuration or a shutdown starts from a clean slate, not from old failures.
      if (generation.aborted) policy.succeeded(name);
    },
    { once: true },
  );
  void entry.connection.catch(() => {
    entry.failed = true;
    if (!entry.signal.aborted) policy.failed(name);
  });
}
function assertRelayCallerActive(signal: AbortSignal): void {
  if (signal.aborted) throw new ManagedMcpError("aborted");
}

async function waitForRelayConnection(
  pending: Promise<ExternalMcpConnection>,
  signal: AbortSignal,
): Promise<ExternalMcpConnection> {
  try {
    return await raceAbort(pending, signal);
  } catch (error) {
    assertRelayCallerActive(signal);
    throw error;
  }
}

// A backoff window that ends says once how many calls it refused.
function reconnectPolicy(options: ConnectionOptions): McpReconnectPolicy {
  return new McpReconnectPolicy(options.now, (refusals) => {
    recordMcpRelay(options.log, refusals.correlationId, {
      action: "request",
      outcome: "refused",
      reason: "reconnect-backoff",
      failureCount: refusals.failures,
      refusedCallCount: refusals.count,
    });
  });
}

export function createConfiguredMcpConnections(input: ConnectionOptions): ConfiguredMcpConnections {
  const options = { ...input, windows: process.platform === "win32" };
  const lifetime = new AbortController();
  const connections = new Map<string, ConnectionEntry>();
  const policy = reconnectPolicy(options);
  const manager: ConfiguredMcpConnections = {
    inspect: (correlationId) =>
      options.settings
        .read(correlationId)
        .servers.map((server) => connectionView(options, connections, server)),
    connectedTools: (name, correlationId) =>
      connectedToolsOf(options, connections, name, correlationId),
    generation: (server, correlationId) => currentGeneration(options, server, correlationId),
    serve: async (name, request, context, checkCatalog): Promise<Response> => {
      assertRelayCallerActive(context.signal);
      const pending = manager.connect(name, context.correlationId);
      const entry = connections.get(name);
      const connection = await waitForRelayConnection(pending, context.signal);
      const checkedOnWindows = options.windows && checkCatalog !== undefined;
      if (checkedOnWindows) await yieldToEventLoop();
      assertRelayCallerActive(context.signal);
      if (checkedOnWindows && connection.signal.aborted) throw new ManagedMcpError("not-admitted");
      const server = currentServer(options, name, context.correlationId);
      return endpointFor(entry, connection, server, checkCatalog).fetch(request, context);
    },
    connect: (name, correlationId) =>
      connectCurrent(options, lifetime.signal, connections, policy, name, correlationId),
    close: async (): Promise<void> => {
      const pending = [...connections.values()];
      lifetime.abort();
      policy.close();
      const closing = pending.map(async ({ connection }) => (await connection).close());
      if (options.nativeOwner !== undefined) closing.push(options.nativeOwner.close());
      const drained = Promise.allSettled(closing);
      try {
        await options.authorization?.close();
      } finally {
        await drained;
        connections.clear();
      }
    },
  };
  return manager;
}
