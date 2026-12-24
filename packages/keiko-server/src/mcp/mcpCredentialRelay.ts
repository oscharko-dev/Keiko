import type { IncomingMessage, ServerResponse } from "node:http";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import {
  createSecretSpellingStreamRedactor,
  SecretSpellingOverflowError,
  type SecretSpellingStreamRedactor,
} from "@oscharko-dev/keiko-security";
import type { McpRemoteSecretHeader } from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  gatewayFetch,
  type OutboundHttpEgressConfig,
} from "@oscharko-dev/keiko-model-gateway/internal/http";
import {
  activityActionFields,
  activityStateLevel,
  type ActivityActionLine,
  type ActivityCountFields,
} from "../activity-line-fields.js";
import { CODING_MCP_RELAY_MAX_BINDINGS } from "../coding-runtime/codingRunCeilings.js";
import { RelayCapabilityStore, relayCredentialSpellings } from "../relay/relayCapabilityStore.js";
import { awaitSseDrain, whenSseWritable } from "../sse-write.js";
import { McpRelayRefusalWindows } from "./mcpRelayRefusalWindows.js";
import {
  declaredBodyBytes,
  pauseEndedSettled,
  type CodingRunPauseCall,
  type CodingRunPausePass,
} from "../coding-runtime/codingRunPauseHold.js";
import type {
  CodingRunLiveness,
  CodingRunLivenessWatch,
} from "../coding-runtime/codingRunLiveness.js";

/**
 * Static credentials of a remote MCP server (#3903 AC3), kept out of the runtime. A registry entry
 * names, for each header the server expects, a `KEIKO_MCP_SECRET_*` variable of Keiko's own
 * environment; Keiko never hands that value to the run. Its binding addresses this relay on Keiko's
 * attested loopback origin instead of the server, with a capability minted for the one run and the
 * one server. The relay authenticates that capability, adds the credential headers and forwards the
 * request to exactly the registered URL through Keiko's egress (no redirect, loopback and private
 * targets refused). A leaked capability reaches only that server for that run's lifetime, through
 * Keiko. On macOS a value exported into the environment that starts Keiko stays readable to a run's
 * shell (ADR-0137 D10). A credential echoed in a response is replaced before the run reads it.
 */
export const MCP_RELAY_ROUTE = "/api/coding-sidecar/mcp/:relayId";
export const MCP_RELAY_PATH_PREFIX = "/api/coding-sidecar/mcp/";
export const MCP_RELAY_CAPABILITY_HEADER = "x-keiko-mcp-relay";

export function isMcpRelayCapability(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/u.test(value);
}
export const MCP_RELAY_REQUEST_MAX_BYTES = 4 * 1024 * 1024;
export const MCP_RELAY_RESPONSE_MAX_BYTES = 32 * 1024 * 1024;
const SECRET_VALUE = /^[\x20-\x7E]{1,8192}$/u;
// A shorter credential could not be told apart from ordinary text in a response, and its base64
// form would match unrelated encoded data, so the relay could not keep its promise to replace it.
export const MCP_SECRET_MIN_CHARS = 16;

// Headers of the MCP Streamable HTTP transport that pass in each direction; nothing else does.
const FORWARDED_REQUEST_HEADERS = [
  "accept",
  "content-type",
  "mcp-session-id",
  "mcp-protocol-version",
  "last-event-id",
] as const;
const FORWARDED_RESPONSE_HEADERS = ["content-type", "mcp-session-id", "mcp-protocol-version"];

export interface McpRelayTarget {
  readonly runId: string;
  readonly url: string;
  /** The resolved credential headers; held only by the relay, never written to a run. */
  readonly headers: Readonly<Record<string, string>>;
  /** The credential values behind those headers, without their prefixes; held only by the relay. */
  readonly secrets: readonly string[];
  /** Server-owned managed transport; no endpoint or credential can be chosen by request data. */
  readonly upstream?: McpRelayUpstream;
  readonly signal?: AbortSignal;
}

export interface McpRelayBinding {
  readonly relayId: string;
  readonly capability: string;
}

export interface McpRelayAdmission {
  readonly target: McpRelayTarget;
  /** Aborted once the run is released, which ends every exchange it still holds. */
  readonly signal: AbortSignal;
}

export interface McpCredentialRelay {
  /** A capability for one run and one server; `undefined` when the relay holds its maximum. */
  bind(target: McpRelayTarget): McpRelayBinding | undefined;
  /** Capabilities for all of one run's servers together, or none when the relay lacks the room. */
  bindAll(targets: readonly McpRelayTarget[]): readonly McpRelayBinding[] | undefined;
  authenticate(relayId: string, capability: string | undefined): McpRelayAdmission | undefined;
  /**
   * Whether this exact capability once belonged to a binding that was revoked. The proof of the
   * capability is required, so an unauthenticated caller learns nothing about relay ids.
   */
  wasRevoked?(relayId: string, capability: string | undefined): boolean;
  releaseRun(runId: string): void;
  /** The open windows of equal refusals, written once and counted (#4905). */
  readonly refusals?: McpRelayRefusalWindows | undefined;
}

class InMemoryMcpCredentialRelay implements McpCredentialRelay {
  public readonly refusals = new McpRelayRefusalWindows();

  private readonly store = new RelayCapabilityStore<McpRelayTarget>({
    maxBindings: CODING_MCP_RELAY_MAX_BINDINGS,
    freeze: (target): McpRelayTarget =>
      Object.freeze({
        ...target,
        headers: Object.freeze({ ...target.headers }),
        secrets: Object.freeze([...target.secrets]),
      }),
  });

  public wasRevoked(relayId: string, capability: string | undefined): boolean {
    return this.store.wasRevoked(relayId, capability);
  }

  public bind(target: McpRelayTarget): McpRelayBinding | undefined {
    return this.store.bind(target);
  }

  public bindAll(targets: readonly McpRelayTarget[]): readonly McpRelayBinding[] | undefined {
    return this.store.bindAll(targets);
  }

  public authenticate(
    relayId: string,
    capability: string | undefined,
  ): McpRelayAdmission | undefined {
    return this.store.authenticate(relayId, capability);
  }

  public releaseRun(runId: string): void {
    this.store.releaseRun(runId);
  }
}

export function createMcpCredentialRelay(): McpCredentialRelay {
  return new InMemoryMcpCredentialRelay();
}

export type McpSecretHeaderResolution =
  | {
      readonly ok: true;
      readonly headers: Readonly<Record<string, string>>;
      readonly secrets: readonly string[];
    }
  | {
      readonly ok: false;
      readonly reason: "secret-unavailable" | "secret-invalid" | "secret-too-short";
    };

/** The credential headers of one server from Keiko's environment, or why they cannot be had. */
export function resolveMcpSecretHeaders(
  headers: Readonly<Record<string, McpRemoteSecretHeader>>,
  env: Readonly<Record<string, string | undefined>>,
): McpSecretHeaderResolution {
  const resolved: Record<string, string> = {};
  const secrets: string[] = [];
  for (const [name, header] of Object.entries(headers)) {
    const secret = env[header.secretEnv];
    if (secret === undefined || secret.length === 0)
      return { ok: false, reason: "secret-unavailable" };
    const value = `${header.prefix ?? ""}${secret}`;
    if (!SECRET_VALUE.test(value)) return { ok: false, reason: "secret-invalid" };
    if (secret.length < MCP_SECRET_MIN_CHARS) return { ok: false, reason: "secret-too-short" };
    resolved[name] = value;
    secrets.push(secret);
  }
  return { ok: true, headers: resolved, secrets };
}

// ─── the exchange ──────────────────────────────────────────────────────────────────────────────

const METHODS = ["GET", "POST", "DELETE"] as const;
export type McpRelayMethod = (typeof METHODS)[number];
const OUTCOMES = ["bound", "relayed", "cancelled", "refused", "failed"] as const;
const REASONS = [
  "origin-not-allowed",
  "capability-invalid",
  "body-too-large",
  "invalid-json",
  "redirect-refused",
  "response-too-large",
  "upstream-failed",
  "cancelled",
  "secret-unavailable",
  "secret-invalid",
  "secret-too-short",
  "relay-unavailable",
  "credential-in-response-header",
  "credential-spelling-unbounded",
  "mutation-outcome-unknown",
  "binding-revoked",
  "server-hung-recycled",
  "reconnect-backoff",
  "pause-ended",
  "run-not-live",
  "result-withdrawn",
] as const;
type RelayReason = (typeof REASONS)[number];

// An optional body-free count, the shape most of these fields share.
const OPTIONAL_COUNT = { type: "integer", dataClass: "count", required: false } as const;

const MCP_RELAY_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.mcp-relay",
  category: "security",
  owner: "keiko-server",
  emitter: "mcp.mcpCredentialRelay.recordMcpRelay",
  fields: {
    action: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["bind", "request"],
    },
    outcome: { type: "string", dataClass: "closed-enum", required: true, values: [...OUTCOMES] },
    reason: { type: "string", dataClass: "closed-enum", required: false, values: [...REASONS] },
    method: { type: "string", dataClass: "closed-enum", required: false, values: [...METHODS] },
    status: OPTIONAL_COUNT,
    // Servers relayed for a run, and servers left out because their credential could not be had.
    relayedServerCount: OPTIONAL_COUNT,
    refusedServerCount: OPTIONAL_COUNT,
    requestBytes: OPTIONAL_COUNT,
    responseBytes: OPTIONAL_COUNT,
    // Credential occurrences the relay replaced in the server's response before the run read it.
    redactedCount: OPTIONAL_COUNT,
    durationMs: OPTIONAL_COUNT,
    // Consecutive failures behind a recycle or a backoff, and how long the next attempt must wait.
    failureCount: OPTIONAL_COUNT,
    backoffMs: OPTIONAL_COUNT,
    // How many calls one window of equal refusals refused, written once when the window ends.
    refusedCallCount: OPTIONAL_COUNT,
    frames: {
      type: "string-array",
      dataClass: "opaque-id",
      required: false,
      maxLength: 512,
      maxItems: 8,
    },
    causeChain: {
      type: "string-array",
      dataClass: "error-kind",
      required: false,
      maxLength: 128,
      maxItems: 5,
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  diagnosticWhen: [{ field: "outcome", values: ["failed"] }],
  failureClasses: ["coding-runtime-mcp-relay"],
  proofIds: ["coding-runtime.mcp-relay.emitted-line"],
  releaseImpact: "patch",
});

export interface McpRelayLine
  extends
    ActivityActionLine<"bind" | "request", (typeof OUTCOMES)[number], RelayReason>,
    ActivityCountFields<
      | "relayedServerCount"
      | "refusedServerCount"
      | "requestBytes"
      | "responseBytes"
      | "redactedCount"
      | "failureCount"
      | "backoffMs"
      | "refusedCallCount"
    > {
  readonly method?: McpRelayMethod | undefined;
  readonly status?: number | undefined;
}

const MCP_RELAY_LINE_FIELDS = [
  "reason",
  "method",
  "status",
  "relayedServerCount",
  "refusedServerCount",
  "requestBytes",
  "responseBytes",
  "redactedCount",
  "durationMs",
  "failureCount",
  "backoffMs",
  "refusedCallCount",
] as const;

/** Counts and closed values only; never a credential, a URL or a server name. */
export function recordMcpRelay(
  activityLog: ServerLogSink | undefined,
  correlationId: string,
  line: McpRelayLine,
): void {
  activityLog?.write(
    activityLogEvent(
      MCP_RELAY_OPERATION,
      {
        correlationId,
        ...activityStateLevel(line.outcome),
      },
      activityActionFields(line, MCP_RELAY_LINE_FIELDS),
    ),
  );
}

export interface McpUpstreamRequest {
  readonly method: McpRelayMethod;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: Uint8Array<ArrayBuffer> | undefined;
  readonly signal: AbortSignal;
  /** The run the exchange belongs to. */
  readonly correlationId: string;
  /**
   * Registers a listener told once whether the relayed response finished sending to the native
   * client: what the upstream returned was delivered only then.
   */
  readonly onResponseSettled?: ((listener: (sent: boolean) => void) => void) | undefined;
  /**
   * Registers a check run right before the response writes its headers and before each body chunk:
   * a result that may no longer go out (its memory was forgotten while it was on its way) is held
   * back there, and the response ends without it.
   */
  readonly onBeforeSend?: ((check: () => boolean) => void) | undefined;
}

export type McpRelayUpstream = (url: string, request: McpUpstreamRequest) => Promise<Response>;

/** The production upstream: Keiko's egress, no redirect, loopback and private targets refused. */
export function egressMcpRelayUpstream(
  egress: () => OutboundHttpEgressConfig | undefined,
  log: ServerLogSink,
): McpRelayUpstream {
  return (url, request) =>
    gatewayFetch(url, {
      method: request.method,
      headers: request.headers,
      ...(request.body === undefined ? {} : { body: request.body }),
      redirect: "manual",
      egress: { ...egress(), denyLoopback: true, pinProxiedConnectTarget: true },
      maxResponseBytes: MCP_RELAY_RESPONSE_MAX_BYTES,
      signal: request.signal,
      log,
      logContext: { correlationId: request.correlationId },
    });
}

/**
 * The pause gate of the run a relay binding belongs to (#4698 review): every relayed exchange of
 * every server, managed or configured, passes it. `undefined` when the run has no live authority.
 */
export type McpRelayPauseEntry = (
  runId: string,
  call: CodingRunPauseCall,
) => CodingRunPausePass | undefined;

export interface McpRelayServeOptions {
  readonly relay: McpCredentialRelay | undefined;
  readonly upstream: McpRelayUpstream;
  readonly enterPause: McpRelayPauseEntry;
  /**
   * Whether the run a binding belongs to still holds its authority (#4698 review). A binding stays
   * registered until the runtime is disposed, so productive work asks this affirmatively before it
   * is dispatched and is bound to its signal; protocol cleanup is not.
   */
  readonly watchRun: CodingRunLivenessWatch;
  readonly activityLog: ServerLogSink | undefined;
  /** The request's own correlation, for a request no run's capability accounts for. */
  readonly correlationId: string;
  readonly nowMs?: (() => number) | undefined;
}

class RelayRefusal extends Error {
  public constructor(
    public readonly status: number,
    public readonly reason: RelayReason,
  ) {
    super(reason);
    this.name = "RelayRefusal";
  }
}

function headerValue(request: IncomingMessage, name: string): string | undefined {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

async function requestBody(request: IncomingMessage): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.byteLength;
    if (size > MCP_RELAY_REQUEST_MAX_BYTES) throw new RelayRefusal(413, "body-too-large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// The body is read at most once, whether the gate's lifecycle lane or the exchange reads it first.
function onceRequestBody(request: IncomingMessage): () => Promise<Uint8Array<ArrayBuffer>> {
  let body: Promise<Uint8Array<ArrayBuffer>> | undefined;
  return () => (body ??= requestBody(request));
}

/**
 * Reads a POST's body behind the run's pause gate (#4698 review). The place is taken before the
 * body is read, so a paused run never buffers more than the gate's bound of bodies; a new tool
 * invocation then waits for Resume, while the handshake, listings, cancellations and other
 * notifications pass at once once read. While the paused run's gate is full, a small message is
 * read in the gate's bounded lifecycle lane, so a cancel never waits for Resume; any other message
 * waits, unread, for a place (bounded memory comes first). A tool invocation of a run without a live
 * authority is refused, and one whose pause ended any other way first lets the stopping runtime's
 * own abort end the exchange. After any wait, a tool invocation goes on only while the run admits
 * new work, and is bound to the run's authority from then on; any other message is cleanup or
 * protocol and goes on as before.
 */
async function pausedRequestBody(
  request: IncomingMessage,
  admission: McpRelayAdmission,
  options: McpRelayServeOptions,
  state: ExchangeState,
): Promise<Uint8Array<ArrayBuffer>> {
  const signal = state.signal ?? admission.signal;
  const runId = admission.target.runId;
  const pass = options.enterPause(runId, { kind: "relay", correlationId: runId });
  const read = onceRequestBody(request);
  try {
    // Beyond the paused run's bound the exchange waits here, its body unread; a small message is
    // read in the gate's lifecycle lane, and one that starts no tool call (a cancel) goes on at once.
    const probe = {
      declaredBytes: declaredBodyBytes(request),
      settlesOnly: async (): Promise<boolean> => !startsToolCall(await read()),
    };
    if (pass !== undefined && !(await pass.ready(signal, probe, request)))
      throw new RelayRefusal(409, "cancelled");
    const body = await read();
    if (!startsToolCall(body)) return body;
    if (pass === undefined) throw new RelayRefusal(401, "binding-revoked");
    if ((await pass.wait(signal)) !== "ended") {
      bindToLiveRun(state, admits(state));
      return body;
    }
    await pauseEndedSettled(signal);
    throw new RelayRefusal(409, "pause-ended");
  } finally {
    pass?.release();
  }
}

// The affirmative check before productive work is dispatched: the run still admits new work.
function admits(state: ExchangeState): CodingRunLiveness {
  const liveness = state.liveness;
  if (liveness === undefined) throw new RelayRefusal(401, "binding-revoked");
  if (!liveness.admits()) throw new RelayRefusal(409, "run-not-live");
  return liveness;
}

// Productive work ends with the run's authority, not only when the run is released.
function bindToLiveRun(state: ExchangeState, liveness: CodingRunLiveness): void {
  state.signal = AbortSignal.any([state.signal ?? liveness.signal, liveness.signal]);
}

// A body that is not JSON is read as one that may start a tool call (fail closed): it passes the
// run's pause and authority like one, and the server still refuses it on its own.
function startsToolCall(body: Uint8Array<ArrayBuffer>): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return true;
  }
  const messages: readonly unknown[] = Array.isArray(parsed) ? parsed : [parsed];
  return messages.some(
    (message) =>
      typeof message === "object" &&
      message !== null &&
      (message as { readonly method?: unknown }).method === "tools/call",
  );
}

function upstreamHeaders(
  request: IncomingMessage,
  target: McpRelayTarget,
): Readonly<Record<string, string>> {
  const headers: Record<string, string> = {};
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = headerValue(request, name);
    if (value !== undefined) headers[name] = value;
  }
  return { ...headers, ...target.headers };
}

// A forwarded header the run reads back as it is (the session id is echoed on every request), so a
// header that spells a credential cannot be rewritten: the response is refused instead.
function responseHeaders(
  upstream: Response,
  target: McpRelayTarget,
): Readonly<Record<string, string>> {
  const headers: Record<string, string> = {
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  };
  for (const name of FORWARDED_RESPONSE_HEADERS) {
    const value = upstream.headers.get(name);
    if (value === null) continue;
    const scrubbed = createSecretSpellingStreamRedactor(credentialForms(target));
    scrubbed.push(value);
    scrubbed.finish();
    if (scrubbed.redactedCount() > 0) throw new RelayRefusal(502, "credential-in-response-header");
    headers[name] = value;
  }
  return headers;
}

// A refused response is not read further.
async function admittedResponseHeaders(
  upstream: Response,
  target: McpRelayTarget,
): Promise<Readonly<Record<string, string>>> {
  try {
    return responseHeaders(upstream, target);
  } catch (error) {
    await upstream.body?.cancel();
    throw error;
  }
}

// The credential as a reflecting server may return it: each header value and each bare credential,
// in any spelling a JSON parser, URL decoder or browser restores (createSecretSpellingStreamRedactor),
// and inside base64 or base64url text.
function credentialForms(target: McpRelayTarget): readonly string[] {
  return relayCredentialSpellings([...Object.values(target.headers), ...target.secrets]);
}

// Writes with the server's one response backpressure rule (`sse-write.ts`): a write Node buffers
// waits for the reader to drain, a reader that drains nothing for `SSE_STALLED_READER_TIMEOUT_MS`
// is torn down, and the wait ends with the exchange (the run released, or the reader gone), so the
// exchange always reaches its terminal path (#4698 review).
async function writeChunk(
  response: ServerResponse,
  text: string,
  signal: AbortSignal,
): Promise<void> {
  const ended = (): boolean => signal.aborted || response.destroyed;
  if (ended()) throw new RelayRefusal(409, "cancelled");
  if (text === "" || response.write(text)) return;
  awaitSseDrain(response, Buffer.byteLength(text), null);
  await untilAborted(whenSseWritable(response), signal);
  if (ended()) throw new RelayRefusal(409, "cancelled");
}

function untilAborted(wait: Promise<void>, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    const done = (): void => {
      signal.removeEventListener("abort", done);
      resolve();
    };
    signal.addEventListener("abort", done, { once: true });
    void wait.then(done);
  });
}

// A response that keeps holding back a possible spelling ends where it is; nothing held is published.
function pushed(redactor: SecretSpellingStreamRedactor, text: string): string {
  try {
    return redactor.push(text);
  } catch (error) {
    if (error instanceof SecretSpellingOverflowError)
      throw new RelayRefusal(502, "credential-spelling-unbounded");
    throw error;
  }
}

/**
 * Streams the upstream body with backpressure, stops at the response bound and replaces every
 * spelling of a credential, one split across chunks included. MCP's Streamable HTTP transport is UTF-8
 * JSON or event-stream text, decoded and re-encoded unchanged; an event ends with a line break,
 * which no credential contains, so a whole event is never held back. Returns the upstream byte
 * count and the number of replaced occurrences.
 */
async function pipeResponse(
  upstream: Response,
  response: ServerResponse,
  target: McpRelayTarget,
  signal: () => AbortSignal,
  state: Pick<ExchangeState, "sendChecks">,
): Promise<{ readonly bytes: number; readonly redacted: number }> {
  let bytes = 0;
  if (upstream.body === null) return { bytes, redacted: 0 };
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  const redactor = createSecretSpellingStreamRedactor(credentialForms(target));
  for await (const chunk of upstream.body as unknown as AsyncIterable<Uint8Array>) {
    bytes += chunk.byteLength;
    if (bytes > MCP_RELAY_RESPONSE_MAX_BYTES) throw new RelayRefusal(502, "response-too-large");
    const text = pushed(redactor, decoder.decode(chunk, { stream: true }));
    assertSendable(state);
    await writeChunk(response, text, signal());
  }
  const rest = pushed(redactor, decoder.decode()) + redactor.finish();
  assertSendable(state);
  await writeChunk(response, rest, signal());
  return { bytes, redacted: redactor.redactedCount() };
}

/** Fixed words for the one refusal a model should understand; never a name, URL or credential. */
const REVOKED_BODY = JSON.stringify({
  error: "binding-revoked",
  message:
    "This tool connection was ended because its coding run was stopped or its permissions changed. Start a new run to use the tool again.",
});

function refuse(response: ServerResponse, status: number, reason?: RelayReason): void {
  if (response.headersSent) {
    response.destroy();
    return;
  }
  if (reason === "binding-revoked") {
    response
      .writeHead(status, { "cache-control": "no-store", "content-type": "application/json" })
      .end(REVOKED_BODY);
    return;
  }
  response.writeHead(status, { "cache-control": "no-store" }).end();
}

function admittedExchange(
  request: IncomingMessage,
  relayId: string,
  options: McpRelayServeOptions,
): McpRelayAdmission {
  if (request.headers.origin !== undefined) throw new RelayRefusal(403, "origin-not-allowed");
  const capability = request.headers[MCP_RELAY_CAPABILITY_HEADER];
  if (!isMcpRelayCapability(capability)) throw new RelayRefusal(401, "capability-invalid");
  const admission = options.relay?.authenticate(relayId, capability);
  if (admission !== undefined) return admission;
  const revoked = options.relay?.wasRevoked?.(relayId, capability);
  throw new RelayRefusal(401, revoked === true ? "binding-revoked" : "capability-invalid");
}

/**
 * Whether the relayed response finished sending to the native client, told once to every listener:
 * `true` only after the response ended and its last byte was handed to the socket, `false` when the
 * exchange failed or the connection closed first. A listener registered after that is told at once.
 */
interface ResponseSettlement {
  readonly register: (listener: (sent: boolean) => void) => void;
  readonly settle: (sent: boolean) => void;
}

function responseSettlement(): ResponseSettlement {
  const listeners: ((sent: boolean) => void)[] = [];
  let outcome: boolean | undefined;
  return {
    register: (listener): void => {
      if (outcome === undefined) listeners.push(listener);
      else listener(outcome);
    },
    settle: (sent): void => {
      if (outcome !== undefined) return;
      outcome = sent;
      for (const listener of listeners.splice(0)) listener(sent);
    },
  };
}

/**
 * Settles once the ended response's last byte left, or unfinished when it closes first. A client
 * that left while the response was still being copied ended the exchange (`left`): a later end of
 * the response writes to nobody, so it never counts as sent.
 */
function settleWhenFinished(
  response: ServerResponse,
  settlement: ResponseSettlement,
  left: AbortSignal | undefined,
): void {
  if (left?.aborted === true || (response.destroyed && !response.writableFinished)) {
    settlement.settle(false);
    return;
  }
  if (response.writableFinished) {
    settlement.settle(true);
    return;
  }
  response.once("finish", () => {
    settlement.settle(true);
  });
  response.once("close", () => {
    settlement.settle(response.writableFinished);
  });
}

interface ExchangeState {
  correlationId: string;
  requestBytes: number;
  responseBytes: number;
  redactedCount: number;
  status?: number;
  signal?: AbortSignal;
  /** The watch of the run's authority; `undefined` when the run has none. */
  liveness?: CodingRunLiveness | undefined;
  readonly settlement: ResponseSettlement;
  /** The checks the relayed results registered; every one must still hold before a byte leaves. */
  readonly sendChecks: (() => boolean)[];
}

function freshExchangeState(correlationId: string): ExchangeState {
  return {
    correlationId,
    requestBytes: 0,
    responseBytes: 0,
    redactedCount: 0,
    settlement: responseSettlement(),
    sendChecks: [],
  };
}

// The final send boundary: a result whose check fails is never written, and the response ends.
// The whole response ends, a sibling answer of the same batch with it: failing closed wins.
function assertSendable(state: Pick<ExchangeState, "sendChecks">): void {
  if (!state.sendChecks.every((check) => check())) throw new RelayRefusal(409, "result-withdrawn");
}

function admittedUpstream(
  admission: McpRelayAdmission,
  options: McpRelayServeOptions,
  signal: AbortSignal,
): McpRelayUpstream {
  if (admission.signal.aborted || signal.aborted) throw new RelayRefusal(409, "cancelled");
  return admission.target.upstream ?? options.upstream;
}

async function exchange(
  request: IncomingMessage,
  response: ServerResponse,
  admission: McpRelayAdmission,
  method: McpRelayMethod,
  options: McpRelayServeOptions,
  state: ExchangeState,
): Promise<void> {
  const body =
    method === "POST" ? await pausedRequestBody(request, admission, options, state) : undefined;
  // A GET is the stream that carries the server's work to the run: it lives with the run's
  // authority, paused included. A DELETE ends the session: cleanup, never bound to the run.
  if (method === "GET") bindToLiveRun(state, heldBy(state));
  const signal = state.signal ?? admission.signal;
  state.requestBytes = body?.byteLength ?? 0;
  const upstream = await admittedUpstream(
    admission,
    options,
    signal,
  )(admission.target.url, {
    method,
    headers: upstreamHeaders(request, admission.target),
    ...(body === undefined ? {} : { body }),
    signal,
    correlationId: admission.target.runId,
    onResponseSettled: state.settlement.register,
    onBeforeSend: (check): void => {
      state.sendChecks.push(check);
    },
  });
  if (upstream.status >= 300 && upstream.status < 400) {
    await upstream.body?.cancel();
    throw new RelayRefusal(502, "redirect-refused");
  }
  state.status = upstream.status;
  const headers = await admittedResponseHeaders(upstream, admission.target);
  assertSendable(state);
  response.writeHead(upstream.status, headers);
  const piped = await pipeResponse(
    upstream,
    response,
    admission.target,
    () => state.signal ?? admission.signal,
    state,
  );
  state.responseBytes = piped.bytes;
  state.redactedCount = piped.redacted;
  response.end();
}

// A stream of a run that no longer holds its authority is not opened.
function heldBy(state: ExchangeState): CodingRunLiveness {
  const liveness = state.liveness;
  if (liveness === undefined) throw new RelayRefusal(401, "binding-revoked");
  if (liveness.signal.aborted) throw new RelayRefusal(409, "run-not-live");
  return liveness;
}

// The exchange ends when the run is released or the runtime closes the request (an MCP client
// closes its event streams when it disconnects).
function exchangeSignal(
  response: ServerResponse,
  admission: McpRelayAdmission,
): {
  readonly signal: AbortSignal;
  readonly detach: () => void;
} {
  const disconnect = new AbortController();
  const onClose = (): void => {
    if (!response.writableFinished) disconnect.abort();
  };
  response.once("close", onClose);
  return {
    signal: AbortSignal.any([admission.signal, disconnect.signal]),
    detach: (): void => {
      response.removeListener("close", onClose);
    },
  };
}

// Binds the exchange to its run: the run's correlation, the watch of its authority, and the signal
// that ends the exchange when the run is released or the runtime closes the request.
function boundExchange(
  response: ServerResponse,
  admission: McpRelayAdmission,
  options: McpRelayServeOptions,
  state: ExchangeState,
): () => void {
  state.correlationId = admission.target.runId;
  state.liveness = options.watchRun(admission.target.runId);
  const bound = exchangeSignal(response, admission);
  state.signal = bound.signal;
  return bound.detach;
}

function settledLine(
  error: unknown,
  state: ExchangeState,
  headersSent: boolean,
): Pick<McpRelayLine, "outcome" | "reason" | "error"> {
  if (state.signal?.aborted === true) return { outcome: "cancelled", reason: "cancelled" };
  if (error instanceof RelayRefusal && !headersSent)
    return { outcome: "refused", reason: error.reason };
  return {
    outcome: "failed",
    reason: error instanceof RelayRefusal ? error.reason : "upstream-failed",
    error,
  };
}

// The first of equal refusals writes its line, the window's end their number (#4905). Equal means
// one run, or one revoked relay, with one reason and method; other requests share a window.
function firstRefusalOfWindow(
  options: McpRelayServeOptions,
  scope: string,
  line: McpRelayLine,
  correlationId: string,
): boolean {
  if (line.outcome !== "refused") return true;
  const key = [scope, line.reason, line.method].join(" ");
  return (
    options.relay?.refusals?.first(key, (refusedCallCount) => {
      recordMcpRelay(options.activityLog, correlationId, {
        action: "request",
        outcome: "refused",
        reason: line.reason,
        method: line.method,
        refusedCallCount,
      });
    }) ?? true
  );
}

/**
 * Serves one relayed request of the MCP Streamable HTTP transport and records one line for it. A
 * refused request answers its status without reaching the server; a failed one answers 502 before
 * any byte was sent and is cut off after.
 */
export async function serveMcpRelayRequest(
  request: IncomingMessage,
  response: ServerResponse,
  input: { readonly relayId: string; readonly method: McpRelayMethod },
  options: McpRelayServeOptions,
): Promise<void> {
  const now = options.nowMs ?? Date.now;
  const startedAt = now();
  const state = freshExchangeState(options.correlationId);
  const recordSettled = (settled: Pick<McpRelayLine, "outcome" | "reason" | "error">): void => {
    const line: McpRelayLine = {
      action: "request",
      ...settled,
      method: input.method,
      ...(state.status === undefined ? {} : { status: state.status }),
      requestBytes: state.requestBytes,
      responseBytes: state.responseBytes,
      redactedCount: state.redactedCount,
      durationMs: Math.max(0, now() - startedAt),
    };
    // Only a proven, revoked capability names its relay; an unknown one must not open windows of its own.
    const scope = runId ?? (line.reason === "binding-revoked" ? input.relayId : "");
    if (firstRefusalOfWindow(options, scope, line, state.correlationId))
      recordMcpRelay(options.activityLog, state.correlationId, line);
  };
  let runId: string | undefined;
  let detach = (): void => undefined;
  try {
    const admission = admittedExchange(request, input.relayId, options);
    runId = admission.target.runId;
    detach = boundExchange(response, admission, options, state);
    await exchange(request, response, admission, input.method, options, state);
    recordSettled({ outcome: "relayed" });
  } catch (error) {
    state.settlement.settle(false);
    // A refusal answers its own status; a failure answers 502, or is cut off once bytes were sent.
    const settled = settledLine(error, state, response.headersSent);
    refuse(
      response,
      error instanceof RelayRefusal ? error.status : 502,
      error instanceof RelayRefusal ? error.reason : undefined,
    );
    recordSettled(settled);
  } finally {
    detach();
    state.liveness?.release();
  }
  // Outside the exchange: a relayed response's delivery is settled after its line, so a listener
  // can never turn a relayed exchange into a failed one. A failed exchange settled unsent above.
  settleWhenFinished(response, state.settlement, state.signal);
}
