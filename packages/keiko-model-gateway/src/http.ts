import { checkRegistryLogin, registryLoginTransport } from "@oscharko-dev/keiko-security";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { lookup as dnsLookup } from "node:dns/promises";
import type { LookupAddress } from "node:dns";
import { request as httpRequest } from "node:http";
import type { ClientRequest, IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, connect as netConnect, isIP } from "node:net";
import type { LookupFunction, Socket } from "node:net";
import * as tls from "node:tls";
import {
  activityLogEvent,
  defineActivityLogOperation,
  type ActivityLogFieldContract,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  classifyOutboundHost,
  normalizeHost,
  outboundAddressBlockedReason,
  outboundTargetBlockedReason,
} from "./egress-policy.js";
import {
  activityLogErrorKind,
  logCorrelationId,
  logLevelEnabled,
  logTimer,
  resolveLogSink,
  withCorrelationId,
  type ModelGatewayLogContext,
  type ModelGatewayLogSink,
} from "./observability.js";
import type { OutboundHttpEgressConfig } from "./types.js";

export type { OutboundHttpEgressConfig } from "./types.js";
// Re-exported so a caller can classify a target's address class (e.g. "loopback") by hostname
// string alone, with no DNS resolution and no dependency on any `OutboundHttpEgressConfig` flag —
// safe to use unconditionally, proxied or not (see keiko-server's Atlassian httpPort.ts for why
// that distinction matters: `denyLoopback` cannot be pinned on a proxied request there).
export { classifyOutboundHost, outboundTargetBlockedReason } from "./egress-policy.js";

// Captured once at module load, before any test can monkey-patch `globalThis.fetch`. Used to
// detect a caller-substituted global fetch (the established test convention in this codebase,
// distinct from the explicit `fetchImpl` option) so DNS-resolution pinning (AUDIT-SEC-001) is
// skipped in that case, exactly like the pre-existing `fetchImpl !== undefined` skip — a
// substituted transport is not something we should independently DNS-resolve and pin around.
const NATIVE_FETCH = globalThis.fetch;

// Caps a single gateway response at 10 MB; real chat completions are far smaller.
export const MAX_RESPONSE_BYTES = 10_000_000;
const HTTPS_PROXY_TUNNEL_IDLE_TTL_MS = 30_000;
const MAX_IDLE_HTTPS_PROXY_TUNNELS_PER_KEY = 2;

const HTTP_ENDPOINT_CLASS_FIELD = {
  type: "string",
  dataClass: "closed-enum",
  required: false,
  values: [
    "hostname",
    "public",
    "loopback",
    "private",
    "link-local",
    "metadata",
    "multicast",
    "unspecified",
  ],
} as const satisfies ActivityLogFieldContract;

const HTTP_GATEWAY_TLS_TRUST_FAILED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "http.gateway.tls.trust-failed",
  category: "http",
  owner: "keiko-model-gateway",
  emitter: "http.tlsTrustFailure",
  fields: {
    endpointClass: HTTP_ENDPOINT_CLASS_FIELD,
    afterCaBundleFallback: {
      type: "boolean",
      dataClass: "closed-enum",
      required: true,
    },
  },
  causal: "none",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["gateway-tls-trust"],
  proofIds: ["http.gateway.tls.trust-failed.emitted-line"],
  releaseImpact: "patch",
});

const HTTP_GATEWAY_TLS_CA_FALLBACK_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "http.gateway.tls.ca-bundle-fallback",
  category: "http",
  owner: "keiko-model-gateway",
  emitter: "http.fetchDirectWithCaFallback",
  fields: {
    endpointClass: HTTP_ENDPOINT_CLASS_FIELD,
  },
  causal: "none",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["gateway-tls-trust"],
  proofIds: ["http.gateway.tls.ca-bundle-fallback.emitted-line"],
  releaseImpact: "patch",
});

const HTTP_GATEWAY_PROXY_TUNNEL_RESENT_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "http.gateway.proxy-tunnel.resent",
  category: "http",
  owner: "keiko-model-gateway",
  emitter: "http.logProxyTunnelResent",
  fields: {
    endpointClass: HTTP_ENDPOINT_CLASS_FIELD,
  },
  causal: "none",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["gateway-egress"],
  proofIds: ["http.gateway.proxy-tunnel.resent.emitted-line"],
  releaseImpact: "patch",
});

const HTTP_GATEWAY_EGRESS_PLANNED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "http.gateway.egress.planned",
  category: "http",
  owner: "keiko-model-gateway",
  emitter: "http.planGatewayProxy",
  fields: {
    endpointClass: HTTP_ENDPOINT_CLASS_FIELD,
    proxied: {
      type: "boolean",
      dataClass: "closed-enum",
      required: true,
    },
    proxyEndpointClass: HTTP_ENDPOINT_CLASS_FIELD,
    transport: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["native", "injected"],
    },
  },
  causal: "none",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["gateway-egress"],
  proofIds: ["http.gateway.egress.planned.emitted-line"],
  releaseImpact: "patch",
});

const HTTP_GATEWAY_FETCH_STARTED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "http.gateway.fetch.started",
  category: "http",
  owner: "keiko-model-gateway",
  emitter: "http.logFetchStarted",
  fields: {
    endpointClass: HTTP_ENDPOINT_CLASS_FIELD,
    method: { type: "string", dataClass: "opaque-id", required: true, maxLength: 32 },
    requestBytes: { type: "integer", dataClass: "count", required: false },
    timeoutMs: { type: "number", dataClass: "duration", required: false },
  },
  causal: "none",
  lifecycle: "start",
  analyzerProjection: "timeline",
  failureClasses: ["gateway-http-fetch"],
  proofIds: ["http.gateway.fetch.started.emitted-line"],
  releaseImpact: "patch",
});

const HTTP_GATEWAY_FETCH_COMPLETED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "http.gateway.fetch.completed",
  category: "http",
  owner: "keiko-model-gateway",
  emitter: "http.logFetchCompleted",
  fields: {
    endpointClass: HTTP_ENDPOINT_CLASS_FIELD,
  },
  causal: "none",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["gateway-http-fetch"],
  proofIds: ["http.gateway.fetch.completed.emitted-line"],
  releaseImpact: "patch",
});

const HTTP_GATEWAY_FETCH_FAILED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "http.gateway.fetch.failed",
  category: "http",
  owner: "keiko-model-gateway",
  emitter: "http.gatewayFetch",
  fields: {
    endpointClass: HTTP_ENDPOINT_CLASS_FIELD,
    policyReason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["undelegated-proxied-hostname"],
    },
  },
  causal: "none",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["gateway-http-fetch", "gateway-egress"],
  proofIds: ["http.gateway.fetch.failed.emitted-line"],
  releaseImpact: "patch",
});

type LogEndpointClass = (typeof HTTP_ENDPOINT_CLASS_FIELD.values)[number];

function logEndpointClass(url: string | URL | undefined): LogEndpointClass | undefined {
  if (url === undefined) return undefined;
  try {
    const parsed = typeof url === "string" ? new URL(url) : url;
    return classifyOutboundHost(parsed.hostname) ?? "hostname";
  } catch {
    return undefined;
  }
}

export interface GatewayFetchOptions extends RequestInit {
  /** Trusted synchronous admission/header factory, run immediately before each physical request. */
  readonly prepareHeaders?: (() => Headers) | undefined;
  /** Trusted one-use secret JSON body factory, after final header/admission preparation.
   * Requires singleAttempt and no static body. Never a model/request-data option. */
  readonly prepareBody?: (() => string) | undefined;
  /**
   * Trusted body factory read right before each connected transport queues this request. A TLS
   * handshake must authenticate the peer, including through a proxy tunnel or CA fallback. A
   * caller-held policy can still withhold the body when the run was paused or context was withdrawn
   * while the request waited (#4698). Requires `prepareHeaders` and neither a static body nor
   * `prepareBody`. A throw fails that request before any byte of it is written.
   */
  readonly prepareAttemptBody?: (() => string) | undefined;
  /** Trusted, non-throwing observer called before queuing a request or handing it to opaque fetch. */
  readonly onAttemptDispatch?: (() => void) | undefined;
  /** Use configured native TLS trust initially and never perform an automatic fallback attempt. */
  readonly singleAttempt?: boolean | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly useCaFallback?: boolean | undefined;
  readonly egress?: OutboundHttpEgressConfig | undefined;
  // When set, an AbortSignal.timeout(timeoutMs) is composed with any caller signal.
  // A timeout during proxy CONNECT rejects with PROXY_UNREACHABLE; after tunnel
  // establishment or on the direct path it surfaces as the standard AbortError.
  readonly timeoutMs?: number | undefined;
  // Override the default 10 MB cap for this fetch (e.g. large Figma render images).
  readonly maxResponseBytes?: number | undefined;
  // An admitted persistent SSE request uses this event bound for HTTP 200 text/event-stream.
  // All other responses keep the finite body cap above.
  readonly maxSseEventBytes?: number | undefined;
  // Activity-log sink (ADR-0019: a local port, see `observability.ts` — this package must not
  // import the BFF's logger). Required, so the compiler finds a request that would lose the cause of
  // its failure, also one made through a variable or an injected `typeof gatewayFetch`.
  readonly log: ModelGatewayLogSink;
  // The enclosing operation's correlation id. Every line this call writes carries it, which is
  // what makes one of N concurrent in-flight requests identifiable as the stuck one. Stripped
  // from the options before they reach the transport — it never becomes a RequestInit field.
  // Required for the same reason as `log`; a caller that has no id says so with `undefined`.
  readonly logContext: ModelGatewayLogContext & { readonly correlationId: string | undefined };
}

type PreparedRequestInit = RequestInit &
  Pick<GatewayFetchOptions, "prepareHeaders" | "prepareBody" | "onAttemptDispatch">;

function dispatchHeaderRecord(init: PreparedRequestInit): Record<string, string> {
  init.signal?.throwIfAborted();
  if (init.prepareHeaders === undefined) return headersToRecord(init.headers);
  const headers = init.prepareHeaders();
  if (!(headers instanceof Headers))
    throw new TypeError("Request preparation must return Headers synchronously.");
  init.signal?.throwIfAborted();
  return headersToRecord(headers);
}

function preparedFetchInit(init: PreparedRequestInit): RequestInit {
  const {
    prepareHeaders: _prepareHeaders,
    prepareBody: _prepareBody,
    onAttemptDispatch: _onAttemptDispatch,
    ...rest
  } = init;
  if (_prepareHeaders === undefined) return rest;
  const headers = dispatchHeaderRecord(init);
  return { ...rest, headers, ...(_prepareBody === undefined ? {} : { body: preparedBody(init) }) };
}

function preparedBody(init: PreparedRequestInit): string {
  init.signal?.throwIfAborted();
  const body = init.prepareBody?.();
  if (typeof body !== "string")
    throw new TypeError("Request body preparation must return a string synchronously.");
  init.signal?.throwIfAborted();
  return body;
}

// Node does not frame a DELETE body by default. Without a length, the peer receives an empty
// request even though ClientRequest.end was given the approved JSON bytes.
function nodeBodyHeaders(
  method: string | undefined,
  headers: Record<string, string>,
  body: string | Uint8Array | undefined,
): Record<string, string> {
  if (
    method?.toUpperCase() === "DELETE" &&
    body !== undefined &&
    !Object.hasOwn(headers, "transfer-encoding") &&
    !Object.hasOwn(headers, "content-length")
  ) {
    headers["content-length"] = String(Buffer.byteLength(body));
  }
  return headers;
}

interface NodeRequestWire {
  readonly headers: Record<string, string>;
  readonly body: Awaited<ReturnType<typeof bodyToWire>>;
}

type TransformWireHeaders = (headers: Record<string, string>) => void;

async function prepareNodeWire(
  init: PreparedRequestInit,
  transformHeaders?: TransformWireHeaders,
): Promise<NodeRequestWire> {
  if (init.prepareBody !== undefined) return { headers: {}, body: undefined };
  // Validate a static body before invoking any credential factory.
  const body = await bodyToWire(init.body);
  const headers = dispatchHeaderRecord(init);
  transformHeaders?.(headers);
  return { body, headers: nodeBodyHeaders(init.method, headers, body) };
}

function endConnectedRequest(
  req: ClientRequest,
  init: PreparedRequestInit,
  reject: Parameters<ConstructorParameters<PromiseConstructor>[0]>[1],
  transformHeaders: TransformWireHeaders | undefined,
): void {
  try {
    const headers = dispatchHeaderRecord(init);
    transformHeaders?.(headers);
    const body = preparedBody(init);
    for (const [name, value] of Object.entries(nodeBodyHeaders(init.method, headers, body))) {
      req.setHeader(name, value);
    }
    init.onAttemptDispatch?.();
    req.end(body);
  } catch (error) {
    // Reject with the original policy error so the caller can distinguish a held/refused send.
    reject(error);
    req.destroy();
  }
}

function socketReadyEvent(socket: Socket): "secureConnect" | "connect" | undefined {
  if (socket instanceof tls.TLSSocket) return socket.authorized ? undefined : "secureConnect";
  return socket.connecting ? "connect" : undefined;
}

/** Never queue a guarded body while the connection (and TLS peer authentication) is pending. */
function endNodeRequest(
  req: ClientRequest,
  init: PreparedRequestInit,
  wire: NodeRequestWire,
  reject: (error: unknown) => void,
  transformHeaders?: TransformWireHeaders,
): void {
  if (init.prepareBody === undefined) {
    init.onAttemptDispatch?.();
    req.end(wire.body);
    return;
  }
  req.once("socket", (socket: Socket) => {
    const write = (): void => {
      if (req.destroyed || socket.destroyed) return;
      if (socket instanceof tls.TLSSocket && !socket.authorized) {
        req.destroy(tlsCaFailureError());
        return;
      }
      endConnectedRequest(req, init, reject, transformHeaders);
    };
    const readyEvent = socketReadyEvent(socket);
    if (readyEvent === undefined) write();
    else socket.once(readyEvent, write);
  });
}

export type OutboundHttpEgressErrorCode =
  | "PROXY_UNREACHABLE"
  | "PROXY_AUTH_REQUIRED"
  | "PROXY_EGRESS_FAILED"
  | "PROXY_BLOCKED_BY_POLICY"
  | "TLS_CA_FAILURE";

type OutboundHttpEgressPolicyReason = "undelegated-proxied-hostname";

export class OutboundHttpEgressError extends Error {
  readonly code: OutboundHttpEgressErrorCode;
  readonly policyReason?: OutboundHttpEgressPolicyReason | undefined;

  constructor(
    code: OutboundHttpEgressErrorCode,
    message: string,
    policyReason?: OutboundHttpEgressPolicyReason,
  ) {
    super(message);
    this.name = "OutboundHttpEgressError";
    this.code = code;
    this.policyReason = policyReason;
  }
}

// Only a reply to CONNECT establishes a proxy refusal. Local policy uses the same egress codes.
class ProxyConnectRefusal extends OutboundHttpEgressError {
  readonly proxyConnectStatus: 403 | 407;

  constructor(status: 403 | 407) {
    super(
      status === 407 ? "PROXY_AUTH_REQUIRED" : "PROXY_BLOCKED_BY_POLICY",
      status === 407
        ? "The configured proxy requires authentication."
        : "The configured proxy rejected outbound egress.",
    );
    this.proxyConnectStatus = status;
  }
}

const FORWARDED_CREDENTIAL_HEADERS = new Set([
  "authorization",
  "x-litellm-key",
  "x-api-key",
  "api-key",
]);

function headersFromNode(headers: Record<string, string | string[] | undefined>): Headers {
  const out = new Headers();
  for (const [name, value] of Object.entries(headers)) {
    if (Array.isArray(value)) {
      for (const item of value) out.append(name, item);
    } else if (value !== undefined) {
      out.set(name, value);
    }
  }
  return out;
}

function headersToRecord(headers: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  const normalized = new Headers(headers);
  normalized.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

function hasForwardedCredentialHeader(headers: Record<string, string>): boolean {
  return Object.keys(headers).some((name) => FORWARDED_CREDENTIAL_HEADERS.has(name.toLowerCase()));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isMissingIssuerError(error: unknown): boolean {
  const cause = isRecord(error) ? error.cause : undefined;
  const candidates = [error, cause];
  return candidates.some((item) => {
    if (!isRecord(item)) return false;
    return item.code === "UNABLE_TO_GET_ISSUER_CERT_LOCALLY";
  });
}

const RECOVERABLE_TLS_TRUST_ERROR_CODES = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
]);

export function isRecoverableTlsTrustError(error: unknown): boolean {
  const cause = isRecord(error) ? error.cause : undefined;
  const candidates = [error, cause];
  return candidates.some((item) => {
    if (!isRecord(item) || typeof item.code !== "string") return false;
    return RECOVERABLE_TLS_TRUST_ERROR_CODES.has(item.code);
  });
}

function usesHttps(url: string): boolean {
  try {
    return new URL(url).protocol === "https:";
  } catch {
    return false;
  }
}

function readCertificateFile(path: string): readonly string[] {
  try {
    return [readFileSync(path, "utf8")];
  } catch {
    return [];
  }
}

// One-time set of paths we have already warned about so the warning fires once per path.
const warnedCaBundlePaths = new Set<string>();

interface IdleHttpsProxyTunnel {
  readonly socket: tls.TLSSocket;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly onIdleError: (error: Error) => void;
}

const idleHttpsProxyTunnels = new Map<string, IdleHttpsProxyTunnel[]>();

function extraCaCertificates(caBundlePath?: string): readonly string[] {
  const paths = [process.env.NODE_EXTRA_CA_CERTS, caBundlePath].filter(
    (path): path is string => path !== undefined && path.trim().length > 0,
  );
  return paths.flatMap(warnedCertificates);
}

function warnedCertificates(path: string): readonly string[] {
  const certs = readCertificateFile(path);
  // Warn once when a configured path yields no certificates so the operator
  // can tell the file is missing or unreadable without throwing at startup.
  if (certs.length === 0 && !warnedCaBundlePaths.has(path)) {
    warnedCaBundlePaths.add(path);
    // eslint-disable-next-line no-console
    console.warn(`[keiko-model-gateway] CA bundle at ${path} could not be read or is empty`);
  }
  return certs;
}

type CaCertificateSource = "default" | "system" | "bundled" | "extra";
const trustedCaCertificateCache = new Map<string, readonly string[]>();

function nodeCaCertificates(source: CaCertificateSource): readonly string[] {
  const getter = tls.getCACertificates;
  if (typeof getter !== "function") {
    return [];
  }
  try {
    return getter(source);
  } catch {
    return [];
  }
}

/**
 * Whether the gateway trusts certificate authorities beyond the roots every TLS client has: a
 * configured bundle, or the ones `NODE_EXTRA_CA_CERTS` added to this process.
 */
export function gatewayTrustsAddedCaCertificates(caBundlePath?: string): boolean {
  return caBundlePath !== undefined || nodeCaCertificates("extra").length > 0;
}

export function gatewayTrustedCaCertificates(caBundlePath?: string): readonly string[] {
  const cacheKey = caBundlePath ?? "";
  const cached = trustedCaCertificateCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }
  const certificates = Array.from(
    new Set([
      ...nodeCaCertificates("default"),
      ...tls.rootCertificates,
      ...nodeCaCertificates("system"),
      ...nodeCaCertificates("extra"),
      ...extraCaCertificates(caBundlePath),
    ]),
  );
  trustedCaCertificateCache.set(cacheKey, certificates);
  return certificates;
}

/** The `host:port` a company certificate is added for; the default HTTPS port is written out. */
export function tlsAuthority(target: URL): string {
  return `${target.hostname}:${target.port === "" ? "443" : target.port}`;
}

// What the TLS peer of `target` is checked against: the usual authorities plus the certificates a
// person added for exactly this address. A proxy hop never gets these.
function targetCaCertificates(
  target: URL,
  egress: OutboundHttpEgressConfig | undefined,
): readonly string[] {
  const usual = gatewayTrustedCaCertificates(egress?.caBundlePath);
  if (target.protocol !== "https:") return usual;
  const authority = tlsAuthority(target);
  const added = egress?.hostCertificates?.filter((entry) => entry.authority === authority) ?? [];
  if (added.length === 0) return usual;
  return [...usual, ...added.flatMap((entry) => warnedCertificates(entry.caPath))];
}

// Exposed for tests to reset the one-time warning set between runs.
export function _resetWarnedCaBundlePaths(): void {
  warnedCaBundlePaths.clear();
  trustedCaCertificateCache.clear();
  for (const entries of idleHttpsProxyTunnels.values()) {
    for (const entry of entries) {
      clearTimeout(entry.timer);
      entry.socket.off("error", entry.onIdleError);
      entry.socket.destroy();
    }
  }
  idleHttpsProxyTunnels.clear();
}

// Normalizes a request body for the Node-based egress fallbacks (proxy tunnels and the custom-CA
// path). String and URLSearchParams bodies are serialized as before; typed arrays and Blob bodies are
// forwarded as bytes so multipart `audio/transcriptions` payloads survive a corporate proxy without
// UTF-8 corruption. `ClientRequest.end()` accepts both string and `Uint8Array` chunks. FormData and
// streams remain unsupported on the fallback paths.
async function bodyToWire(
  body: BodyInit | null | undefined,
): Promise<string | Uint8Array | undefined> {
  if (body === undefined || body === null) {
    return undefined;
  }
  if (typeof body === "string") {
    return body;
  }
  if (body instanceof URLSearchParams) {
    return body.toString();
  }
  if (body instanceof Uint8Array) {
    return body;
  }
  if (body instanceof Blob) {
    return new Uint8Array(await body.arrayBuffer());
  }
  throw new TypeError("gateway HTTP fallback supports string and byte request bodies only");
}

type ResponseByteLimit = number | { readonly finiteBytes: number; readonly sseEventBytes: number };

interface ResponseByteBudget {
  readonly admit: (chunk: Uint8Array) => number;
  readonly prefetch: boolean;
}

/** Counts bytes before delivery to the protocol parser. Framing and heartbeat lines stay separate. */
class SseEventByteBudget {
  private eventBytes = 0;
  private lineBytes = 0;
  private comment = false;
  private previousCr = false;

  public constructor(private readonly maxBytes: number) {}

  public admittedBytes(chunk: Uint8Array): number {
    let bytes = 0;
    let completed = 0;
    for (const byte of chunk) {
      bytes += 1;
      if (this.lineBreak(byte)) {
        if (this.eventBytes === 0) completed = bytes;
        continue;
      }
      if (this.lineBytes === 0) this.comment = byte === 0x3a;
      this.lineBytes += 1;
      if (!this.comment) this.eventBytes += 1;
      if (this.lineBytes > this.maxBytes || this.eventBytes > this.maxBytes) return completed;
    }
    return bytes;
  }

  private lineBreak(byte: number): boolean {
    const completesCrLf = this.previousCr && byte === 0x0a;
    this.previousCr = byte === 0x0d;
    if (completesCrLf) return true;
    if (!this.previousCr && byte !== 0x0a) return false;
    if (this.lineBytes === 0) this.eventBytes = 0;
    this.lineBytes = 0;
    return true;
  }
}

function responseByteBudget(
  status: number,
  headers: Headers,
  limit: ResponseByteLimit,
): ResponseByteBudget {
  if (
    typeof limit !== "number" &&
    status === 200 &&
    headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() === "text/event-stream"
  ) {
    const budget = new SseEventByteBudget(limit.sseEventBytes);
    // An SSE refusal must reach the reader after previously admitted bytes. A zero-byte queue
    // keeps them with the current read, where a later stream error cannot discard them.
    return { admit: (chunk) => budget.admittedBytes(chunk), prefetch: false };
  }
  const maxBytes = typeof limit === "number" ? limit : limit.finiteBytes;
  let total = 0;
  return {
    admit: (chunk): number => {
      total += chunk.byteLength;
      return total <= maxBytes ? chunk.byteLength : 0;
    },
    prefetch: true,
  };
}

// Converts a Node IncomingMessage into a streaming web Response, enforcing the
// byte cap inline and destroying the request when the consumer cancels. Unlike a
// Buffer.concat-on-end approach this delivers SSE chunks incrementally (#152), so
// the CA-bundle fallback streams tokens instead of buffering the whole response.
export function streamingResponseFromNode(
  res: import("node:http").IncomingMessage,
  onCancel: () => void,
  limit: ResponseByteLimit = MAX_RESPONSE_BYTES,
  onDone?: () => void,
): Response {
  const init = {
    status: res.statusCode ?? 500,
    statusText: res.statusMessage ?? "",
    headers: headersFromNode(res.headers),
  };
  if (init.status === 204 || init.status === 205 || init.status === 304) {
    consumeBodylessNodeResponse(res, onCancel, onDone);
    return new Response(null, init);
  }
  const budget = responseByteBudget(init.status, init.headers, limit);
  const source = new NodeResponseBody(res, budget, onCancel, onDone);
  // Prefetch keeps small finite responses reusable while bounding read-ahead for a slow reader.
  const highWaterMark = budget.prefetch ? res.readableHighWaterMark : 0;
  return new Response(
    new ReadableStream<Uint8Array>(source, new ByteLengthQueuingStrategy({ highWaterMark })),
    init,
  );
}

function consumeBodylessNodeResponse(
  res: IncomingMessage,
  onCancel: () => void,
  onDone: (() => void) | undefined,
): void {
  let done = false;
  const finish = (complete: boolean): void => {
    if (done) return;
    done = true;
    if (complete) onDone?.();
    else onCancel();
  };
  res.once("end", () => {
    finish(true);
  });
  res.once("error", () => {
    finish(false);
  });
  res.once("aborted", () => {
    finish(false);
  });
  // These statuses cannot carry payload bytes. Retire a violating peer instead of draining it.
  res.once("data", () => {
    finish(false);
  });
  res.resume();
}

class NodeResponseBody {
  private done = false;
  private deferredRefusal: GatewayResponseBodyValidationError | undefined;
  private lastAdmittedByte: number | undefined;

  public constructor(
    private readonly response: IncomingMessage,
    private readonly budget: ResponseByteBudget,
    private readonly onCancel: () => void,
    private readonly onDone: (() => void) | undefined,
  ) {}

  public start(controller: ReadableStreamDefaultController<Uint8Array>): void {
    if (!this.budget.prefetch) this.response.pause();
    this.response.on("data", (chunk: Buffer) => {
      this.receive(controller, chunk);
    });
    this.response.on("end", () => {
      if (this.done) return;
      this.done = true;
      controller.close();
      this.onDone?.();
    });
    this.response.on("error", (error) => {
      if (this.done) return;
      controller.error(error);
      this.cancel();
    });
  }

  public pull(controller: ReadableStreamDefaultController<Uint8Array>): void {
    if (this.deferredRefusal !== undefined) controller.error(this.deferredRefusal);
    else if (!this.done) this.response.resume();
  }

  public cancel(): void {
    if (this.done) return;
    this.done = true;
    this.onCancel();
  }

  private receive(controller: ReadableStreamDefaultController<Uint8Array>, chunk: Buffer): void {
    if (this.done) return;
    // With no queue, enqueue can immediately satisfy a read and pull again. Publish the pause and
    // any terminal refusal first so that pull either resumes the source or delivers the error.
    if (!this.budget.prefetch) this.response.pause();
    const admitted = this.budget.admit(chunk);
    const refused = admitted < chunk.byteLength;
    const bytes = this.admittedChunk(chunk, admitted, refused);
    if (refused) {
      this.deferredRefusal = new GatewayResponseBodyValidationError("size-exceeded");
      if (bytes.length === 0) controller.error(this.deferredRefusal);
      this.cancel();
    }
    if (bytes.length > 0) controller.enqueue(bytes);
    if (this.budget.prefetch && controller.desiredSize !== null && controller.desiredSize <= 0)
      this.response.pause();
  }

  private admittedChunk(chunk: Buffer, admitted: number, refused: boolean): Uint8Array {
    if (admitted > 0) this.lastAdmittedByte = chunk[admitted - 1];
    const prefix = chunk.subarray(0, admitted);
    // The legacy parser waits for the byte after a bare CR. Complete that line ending before
    // failing the stream, even if its CR was the last byte sent by an earlier read.
    if (this.budget.prefetch || !refused || this.lastAdmittedByte !== 0x0d)
      return new Uint8Array(prefix);
    const framed = new Uint8Array(admitted + 1);
    framed.set(prefix);
    framed[admitted] = 0x0a;
    return framed;
  }
}

function resolveNodeResponse(
  res: IncomingMessage,
  resolve: (response: Response) => void,
  reject: Parameters<ConstructorParameters<PromiseConstructor>[0]>[1],
  onCancel: () => void,
  limit: ResponseByteLimit,
  onDone?: () => void,
): void {
  try {
    resolve(streamingResponseFromNode(res, onCancel, limit, onDone));
  } catch (error) {
    onCancel();
    reject(error);
  }
}

// Composes a caller-supplied AbortSignal with an AbortSignal.timeout so both
// cancellation and deadline are observed. Returns undefined when neither is set.
function composeSignal(
  callerSignal: AbortSignal | null | undefined,
  timeoutMs: number | undefined,
): AbortSignal | undefined {
  const timeoutSignal = timeoutMs !== undefined ? AbortSignal.timeout(timeoutMs) : undefined;
  if (callerSignal != null && timeoutSignal !== undefined) {
    return AbortSignal.any([callerSignal, timeoutSignal]);
  }
  if (callerSignal != null) return callerSignal;
  return timeoutSignal;
}

// Builds a Node dns.lookup-compatible callback that always answers with the address set
// `enforceOutboundTargetPolicy` already resolved and validated, ignoring whatever the
// runtime's own resolver would return for `hostname`. Passing this as the `lookup` option to
// `http(s).request` pins the actual TCP connect to the same address the policy checked,
// closing the resolve-then-connect DNS-rebinding gap between the policy lookup and the real
// connect (AUDIT-SEC-001): the socket can only ever reach an address this process itself
// resolved and classified as allowed, never a second, independently (and possibly
// differently) resolved address. Original hostname/Host header/SNI are untouched -- only the
// address `net.connect` dials is pinned.
function pinnedLookup(addresses: readonly LookupAddress[]): LookupFunction {
  return (_hostname, options, callback) => {
    if (options.all === true) {
      callback(
        null,
        addresses.map((address) => ({ ...address })),
      );
      return;
    }
    const first = addresses[0];
    if (first === undefined) {
      callback(new Error("gateway egress: no policy-validated address available"), "", 0);
      return;
    }
    callback(null, first.address, first.family);
  };
}

function fetchWithCaBundle(
  url: string,
  init: PreparedRequestInit,
  egress: OutboundHttpEgressConfig | undefined,
  responseLimit: ResponseByteLimit,
  lookup?: LookupFunction,
): Promise<Response> {
  return fetchNodeDirect(url, init, responseLimit, {
    ca: [...targetCaCertificates(new URL(url), egress)],
    lookup,
  });
}

// Primary direct transport: connect only to addresses already vetted by gateway DNS admission.
// The CA path shares the same writer and can override the standard trust store for the handshake.
async function fetchNodeDirect(
  url: string,
  init: PreparedRequestInit,
  responseLimit: ResponseByteLimit,
  connection: {
    readonly ca?: string[];
    readonly lookup: LookupFunction | undefined;
    readonly agent?: false;
  },
): Promise<Response> {
  const wire = await prepareNodeWire(init);
  const https = usesHttps(url);
  const request = https ? httpsRequest : httpRequest;
  return new Promise<Response>((resolve, reject) => {
    const req = request(
      url,
      {
        ...connection,
        ...(https && init.prepareBody !== undefined ? { rejectUnauthorized: true } : {}),
        method: init.method ?? "GET",
        headers: wire.headers,
        signal: init.signal ?? undefined,
      },
      (res) => {
        resolveNodeResponse(res, resolve, reject, () => req.destroy(), responseLimit);
      },
    );
    req.on("error", reject);
    endNodeRequest(req, init, wire, reject);
  });
}

function tlsServerName(hostname: string): string | undefined {
  const normalized = normalizeHost(hostname);
  return isIP(normalized) === 0 ? normalized : undefined;
}

function defaultPort(protocol: string): string {
  return protocol === "https:" ? "443" : "80";
}

function targetPort(url: URL): string {
  return url.port.length > 0 ? url.port : defaultPort(url.protocol);
}

// Returns the Host header value for a target URL: omit the port when it is the
// default for the scheme (443 for https, 80 for http) so the value matches what
// undici sends directly and satisfies SigV4 pre-signed S3 URLs behind a proxy.
function hostHeader(url: URL): string {
  const isDefaultPort =
    (url.protocol === "https:" && (url.port === "" || url.port === "443")) ||
    (url.protocol === "http:" && (url.port === "" || url.port === "80"));
  return isDefaultPort ? url.hostname : `${url.hostname}:${url.port}`;
}

// Formats a resolved address as a bare authority host: an IPv6 literal MUST be bracketed in a URI
// authority (RFC 3986); an IPv4 literal never is. Used only for `pinProxiedConnectTarget` (ADR-0038
// D6) — the resolved address becomes the actual dial target instead of an informational value, so
// this is the one place in the file where that distinction is load-bearing rather than cosmetic.
function addressAuthorityHost(address: LookupAddress): string {
  return address.family === 6 ? `[${address.address}]` : address.address;
}

// Same bracketing rule via the URL setter. Verified empirically (not assumed): `url.hostname =
// "::1"` (unbracketed) silently leaves the URL UNCHANGED — no exception, no error — so an unwary
// caller could believe the target was pinned to the vetted address while the original hostname
// (never resolved by Keiko) actually went out on the wire. `url.hostname = "[::1]"` (bracketed) is
// the only form the WHATWG URL setter accepts for an IPv6 host.
function rewriteHostToAddress(target: URL, address: LookupAddress): URL {
  const rewritten = new URL(target.href);
  rewritten.hostname = addressAuthorityHost(address);
  return rewritten;
}

// A rule written as an address range (`10.0.0.0/8`, `fd00::/8`), as on-premises networks write
// NO_PROXY, matches a target written as an address in that range. A host name is matched by its
// name only: which address it resolves to does not decide whether the proxy is bypassed.
function noProxyRangeMatches(rule: string, host: string): boolean {
  const slash = rule.indexOf("/");
  if (slash === -1) return false;
  const family = isIP(host);
  const base = rule.slice(0, slash);
  const bits = rule.slice(slash + 1);
  if (family === 0 || isIP(base) !== family || !/^\d{1,3}$/u.test(bits)) return false;
  const prefix = Number(bits);
  if (prefix > (family === 4 ? 32 : 128)) return false;
  const type = family === 4 ? "ipv4" : "ipv6";
  const range = new BlockList();
  range.addSubnet(base, prefix, type);
  return range.check(host, type);
}

interface NoProxyRule {
  readonly host: string;
  readonly port: string | undefined;
}

// The target's host comes from the WHATWG URL parser, which writes an IPv6 address in its one short
// form. A rule's address goes through the same parser, so `0:0:0:0:0:0:0:1` and `::1` are the same
// rule. An address that parser refuses (one with a zone, which no URL can name) matches nothing.
function canonicalIpv6(address: string): string | undefined {
  const authority = `http://[${address}]/`;
  return isIP(address) === 6 && URL.canParse(authority)
    ? normalizeHost(new URL(authority).hostname)
    : undefined;
}

// A `NO_PROXY` rule is a host part and an optional port. An IPv6 literal is bracketed when it
// carries a port (`[::1]:8443`) and may be bracketed or bare without one; the address is validated,
// so a malformed `[*]` stays a literal that matches nothing. Any other `name:port` splits at its
// one colon. The port is a number, so `:0443` and `:443` name the same one.
function parseNoProxyRule(rule: string): NoProxyRule {
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/u.exec(rule);
  const address = canonicalIpv6(bracketed?.[1] ?? rule);
  if (address !== undefined) return { host: address, port: rulePort(bracketed?.[2]) };
  const named = bracketed === null ? /^([^:]+):(\d+)$/u.exec(rule) : null;
  return named === null
    ? { host: rule, port: undefined }
    : { host: named[1] ?? rule, port: rulePort(named[2]) };
}

function rulePort(digits: string | undefined): string | undefined {
  return digits === undefined ? undefined : String(Number(digits));
}

function noProxyRuleMatches(rawRule: string, host: string, port: string): boolean {
  const rule = parseNoProxyRule(rawRule);
  if (rule.host.length === 0) return false;
  if (rule.port !== undefined && rule.port !== port) return false;
  if (rule.host === "*") return rule.port === undefined;
  if (noProxyRangeMatches(rule.host, host)) return true;
  const domain = rule.host.replace(/^\*?\./u, "");
  if (domain.length === 0) return false;
  // A plain `name:port` rule names that host only; a leading dot or `*.` asks for its subdomains.
  const subdomains = rule.port === undefined || domain !== rule.host;
  return host === domain || (subdomains && host.endsWith(`.${domain}`));
}

/** Whether `NO_PROXY` rules exempt the target: names, domains, `host:port` and address ranges. */
export function noProxyMatches(url: URL, rules: readonly string[] | undefined): boolean {
  if (rules === undefined || rules.length === 0) return false;
  const host = normalizeHost(url.hostname);
  const port = targetPort(url);
  return rules.some((rawRule) => noProxyRuleMatches(rawRule.trim().toLowerCase(), host, port));
}

function parseProxyUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new OutboundHttpEgressError("PROXY_EGRESS_FAILED", "Configured proxy URL is invalid.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new OutboundHttpEgressError(
      "PROXY_EGRESS_FAILED",
      "Configured proxy URL uses an unsupported scheme.",
    );
  }
  if (url.username !== "" || url.password !== "") {
    throw new OutboundHttpEgressError(
      "PROXY_AUTH_REQUIRED",
      "Proxy credentials must not be embedded in the proxy URL.",
    );
  }
  return url;
}

/** The forward proxy a target is reached through: by the target's scheme, unless `noProxy` exempts it. */
export function proxyForTarget(
  target: URL,
  egress: OutboundHttpEgressConfig | undefined,
): string | undefined {
  if (egress === undefined || noProxyMatches(target, egress.noProxy)) return undefined;
  if (target.protocol === "https:") return egress.httpsProxy ?? egress.httpProxy;
  if (target.protocol === "http:") return egress.httpProxy;
  return undefined;
}

function blockedTargetError(
  reason: string,
  policyReason?: OutboundHttpEgressPolicyReason,
): OutboundHttpEgressError {
  return new OutboundHttpEgressError(
    "PROXY_BLOCKED_BY_POLICY",
    `Outbound target is blocked by gateway egress policy (${reason}).`,
    policyReason,
  );
}

function refuseUndelegatedProxiedHostnameEgress(
  target: URL,
  proxy: URL | undefined,
  egress: OutboundHttpEgressConfig | undefined,
): void {
  if (
    proxy !== undefined &&
    classifyOutboundHost(target.hostname) === undefined &&
    egress?.pinProxiedConnectTarget !== true &&
    egress?.acknowledgeProxiedHostnamePolicy !== true
  ) {
    throw blockedTargetError(
      "proxied hostname policy delegation is not acknowledged",
      "undelegated-proxied-hostname",
    );
  }
}

// Resolves and validates the target's DNS records, returning the vetted address set so the
// caller can pin the actual connect to it (AUDIT-SEC-001). Returns undefined when DNS
// resolution was skipped (no resolution needed/allowed) -- callers must not pin a connect in
// that case and instead fall back to the runtime's own resolution.
async function enforceOutboundTargetPolicy(
  target: URL,
  egress: OutboundHttpEgressConfig | undefined,
  options: { readonly resolveDns: boolean; readonly signal: AbortSignal | undefined },
): Promise<readonly LookupAddress[] | undefined> {
  const literalReason = outboundTargetBlockedReason(target, egress);
  if (literalReason !== undefined) throw blockedTargetError(literalReason);
  if (!options.resolveDns) return undefined;
  const addresses = await boundedDnsLookup(normalizeHost(target.hostname), options.signal);
  if (egress?.registryLogin !== undefined)
    checkRegistryLogin(
      target,
      false,
      addresses.map(({ address }) => address),
      egress.registryLogin,
    );
  for (const address of addresses) {
    const reason = outboundAddressBlockedReason(
      address.address,
      egress,
      Number(target.port || (target.protocol === "https:" ? 443 : 80)),
    );
    if (reason !== undefined) throw blockedTargetError(`DNS resolved to ${reason}`);
  }
  return addresses;
}

// The resolver takes no signal, so a lookup that never answers (no network, a resolver that drops
// the query) would outlive the request's own deadline: the timeout composed into the request ends
// the fetch, not this wait (#3907 AC10). The wait therefore ends with the request signal, with the
// same reason a fetch reports when that signal fires, and an already cancelled request starts no
// lookup at all. getaddrinfo cannot be cancelled and holds a libuv threadpool thread until the
// resolver answers, so the work behind abandoned waits is bounded too: requests for one host share
// the lookup in flight, and while ABANDONED_DNS_LOOKUP_LIMIT lookups nobody waits for are still
// pending, a lookup for another host fails at once as a temporary resolver failure.
const ABANDONED_DNS_LOOKUP_LIMIT = 2;

interface PendingDnsLookup {
  readonly result: Promise<LookupAddress[]>;
  waiters: number;
}

const pendingDnsLookups = new Map<string, PendingDnsLookup>();

function abandonedDnsLookupCount(): number {
  let count = 0;
  for (const pending of pendingDnsLookups.values()) if (pending.waiters === 0) count += 1;
  return count;
}

function dnsSaturatedError(): Error {
  return Object.assign(new Error("DNS resolution is saturated by unanswered lookups"), {
    code: "EAI_AGAIN",
  });
}

function joinDnsLookup(hostname: string): PendingDnsLookup {
  const existing = pendingDnsLookups.get(hostname);
  if (existing !== undefined) {
    existing.waiters += 1;
    return existing;
  }
  if (abandonedDnsLookupCount() >= ABANDONED_DNS_LOOKUP_LIMIT) throw dnsSaturatedError();
  const pending: PendingDnsLookup = {
    result: dnsLookup(hostname, { all: true, order: "verbatim" }),
    waiters: 1,
  };
  pendingDnsLookups.set(hostname, pending);
  const forget = (): void => {
    if (pendingDnsLookups.get(hostname) === pending) pendingDnsLookups.delete(hostname);
  };
  pending.result.then(forget, forget);
  return pending;
}

export async function boundedDnsLookup(
  hostname: string,
  signal: AbortSignal | undefined,
): Promise<LookupAddress[]> {
  if (signal?.aborted === true) throw abortReason(signal);
  const pending = joinDnsLookup(hostname);
  let removeAbort = (): void => undefined;
  const aborted =
    signal === undefined
      ? undefined
      : new Promise<never>((_resolve, reject) => {
          removeAbort = attachAbortGuard(signal, () => {
            reject(abortReason(signal));
          });
        });
  try {
    return await (aborted === undefined ? pending.result : Promise.race([pending.result, aborted]));
  } finally {
    removeAbort();
    pending.waiters -= 1;
  }
}

function proxyPort(proxy: URL): number {
  if (proxy.port.length > 0) return Number(proxy.port);
  return proxy.protocol === "https:" ? 443 : 80;
}

const PROXY_UNREACHABLE_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
]);

const ABORT_ERROR_NAMES = new Set(["AbortError", "TimeoutError"]);

function mapProxyError(error: unknown): Error {
  if (error instanceof OutboundHttpEgressError) return error;
  if (isRecoverableTlsTrustError(error)) {
    return tlsCaFailureError();
  }
  if (error instanceof Error) {
    const code = isRecord(error) ? (error as Record<string, unknown>).code : undefined;
    if (
      (typeof code === "string" && PROXY_UNREACHABLE_CODES.has(code)) ||
      ABORT_ERROR_NAMES.has(error.name)
    ) {
      return new OutboundHttpEgressError("PROXY_UNREACHABLE", "Configured proxy is unreachable.");
    }
    return error;
  }
  return new OutboundHttpEgressError("PROXY_EGRESS_FAILED", "Outbound egress failed.");
}

function tlsCaFailureError(): OutboundHttpEgressError {
  return new OutboundHttpEgressError(
    "TLS_CA_FAILURE",
    "TLS certificate verification failed for outbound egress.",
  );
}

const PROXY_UNREACHABLE_ERROR = new OutboundHttpEgressError(
  "PROXY_UNREACHABLE",
  "Configured proxy is unreachable.",
);

function attachAbortGuard(signal: AbortSignal, onAbort: () => void): () => void {
  if (signal.aborted) {
    onAbort();
    return () => undefined;
  }
  signal.addEventListener("abort", onAbort, { once: true });
  return () => {
    signal.removeEventListener("abort", onAbort);
  };
}

// Shared "settle once" guard for the proxy-socket Promise executors below. `getCleanup` is a
// lazy accessor (rather than the cleanup function itself) so callers can declare `settle` before
// their `cleanup` const is initialized — `cleanup` is only read once `settle` actually fires,
// which happens on a later socket event, never synchronously during setup.
function createSettle(getCleanup: () => () => void): (fn: () => void) => void {
  let settled = false;
  return (fn: () => void): void => {
    if (settled) return;
    settled = true;
    getCleanup()();
    fn();
  };
}

function createProxyErrorHandler(
  settle: (fn: () => void) => void,
  reject: (error: Error) => void,
): (error: Error) => void {
  return (error: Error): void => {
    settle(() => {
      reject(mapProxyError(error));
    });
  };
}

function createProxyUnreachableAbortHandler(
  getSocket: () => Socket,
  settle: (fn: () => void) => void,
  reject: (error: Error) => void,
): () => void {
  return (): void => {
    getSocket().destroy();
    settle(() => {
      reject(PROXY_UNREACHABLE_ERROR);
    });
  };
}

function openProxySocket(
  proxy: URL,
  ca: readonly string[],
  signal: AbortSignal | undefined,
): Promise<Socket> {
  const host = normalizeHost(proxy.hostname);
  const port = proxyPort(proxy);
  return new Promise<Socket>((resolve, reject) => {
    const settle = createSettle(() => cleanup);
    const onConnect = (): void => {
      settle(() => {
        resolve(socket);
      });
    };
    const onError = createProxyErrorHandler(settle, reject);
    const onAbort = createProxyUnreachableAbortHandler(() => socket, settle, reject);
    let removeAbort = (): void => undefined;
    const cleanup = (): void => {
      socket.off("error", onError);
      removeAbort();
    };
    const socket =
      proxy.protocol === "https:"
        ? tls.connect(
            { host, port, servername: tlsServerName(host), ca: [...ca], rejectUnauthorized: true },
            onConnect,
          )
        : netConnect({ host, port }, onConnect);
    socket.once("error", onError);
    if (signal !== undefined) {
      removeAbort = attachAbortGuard(signal, onAbort);
    }
  });
}

// A CONNECT response header is one status line plus a handful of headers; anything larger is a
// protocol violation from a broken or hostile proxy. The bound doubles as a second, independent
// exit for the accumulation loop in readConnectHeader: even if the terminator search is defective,
// the buffer cannot grow without limit (fail closed, bounded memory).
const MAX_CONNECT_RESPONSE_HEADER_BYTES = 16_384;

export function connectResponseHeaderExceedsLimit(bufferLength: number): boolean {
  return bufferLength > MAX_CONNECT_RESPONSE_HEADER_BYTES;
}

function connectHeaderLimitError(): OutboundHttpEgressError {
  return new OutboundHttpEgressError(
    "PROXY_EGRESS_FAILED",
    "Proxy CONNECT response header exceeded the size limit.",
  );
}

function readConnectHeader(socket: Socket, signal: AbortSignal | undefined): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let settled = false;
    let removeAbort = (): void => undefined;
    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      socket.off("data", onData);
      socket.off("error", onError);
      removeAbort();
      fn();
    };
    const onData = (chunk: Buffer): void => {
      chunks.push(chunk);
      const buffer = Buffer.concat(chunks);
      // Bound the accumulated buffer FIRST, before any terminator-dependent branching, so no single
      // defect below can detach this bound from the loop (fail closed, bounded memory — the loop's
      // independent second exit). The bound covers the whole buffer intentionally: in the HTTPS
      // CONNECT flow the proxy sends only the response header and then the client drives the TLS
      // handshake, so no legitimate response carries bulk bytes ahead of the "\r\n\r\n" terminator;
      // a proxy that floods before terminating is exactly the abusive case this rejects. The 16 KiB
      // ceiling is far above any real CONNECT header, so well-formed responses never trip it.
      if (connectResponseHeaderExceedsLimit(buffer.length)) {
        socket.destroy();
        settle(() => {
          reject(connectHeaderLimitError());
        });
        return;
      }
      const headerEnd = buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) return;
      const rest = buffer.subarray(headerEnd + 4);
      if (rest.length > 0) socket.unshift(rest);
      settle(() => {
        resolve(buffer.subarray(0, headerEnd).toString("latin1"));
      });
    };
    const onError = createProxyErrorHandler(settle, reject);
    const onAbort = createProxyUnreachableAbortHandler(() => socket, settle, reject);
    socket.on("data", onData);
    socket.once("error", onError);
    if (signal !== undefined) {
      removeAbort = attachAbortGuard(signal, onAbort);
    }
  });
}

function connectStatus(header: string): number {
  const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/iu.exec(header);
  return match === null ? 0 : Number(match[1]);
}

function startTargetTls(
  target: URL,
  socket: Socket,
  ca: readonly string[],
  signal: AbortSignal | undefined,
): Promise<tls.TLSSocket> {
  const host = normalizeHost(target.hostname);
  return new Promise<tls.TLSSocket>((resolve, reject) => {
    const settle = createSettle(() => cleanup);
    const onError = createProxyErrorHandler(settle, reject);
    const onAbort = (): void => {
      tlsSocket.destroy();
      settle(() => {
        reject(new DOMException("The operation was aborted.", "AbortError"));
      });
    };
    const cleanup = (): void => {
      tlsSocket.off("error", onError);
      signal?.removeEventListener("abort", onAbort);
    };
    const tlsSocket = tls.connect(
      // A preconnected socket belongs to the proxy hop. The configured target is the TLS peer
      // identity, even for an IP literal where SNI must stay absent.
      { socket, host, servername: tlsServerName(host), ca: [...ca], rejectUnauthorized: true },
      () => {
        settle(() => {
          resolve(tlsSocket);
        });
      },
    );
    tlsSocket.once("error", onError);
    tlsSocket.resume();
    if (signal !== undefined) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

// The authorities for the two TLS hops of a tunnelled request.
interface TunnelCa {
  readonly proxy: readonly string[];
  readonly target: readonly string[];
}

async function createTlsTunnel(
  target: URL,
  proxy: URL,
  ca: TunnelCa,
  signal: AbortSignal | undefined,
  pinnedAddress: LookupAddress | undefined,
): Promise<tls.TLSSocket> {
  const socket = await openProxySocket(proxy, ca.proxy, signal);
  // pinProxiedConnectTarget (ADR-0038 D6): when set, the CONNECT authority is the address Keiko
  // itself resolved and vetted, not the hostname — the proxy dials exactly that address instead of
  // re-resolving DNS on its own, closing the DNS-rebinding TOCTOU gap a pre-proxy-only lookup
  // cannot close. TLS server-name identity is untouched below (startTargetTls still uses
  // target.hostname), so certificate validation still runs against the real hostname regardless.
  const connectHost =
    pinnedAddress === undefined ? target.hostname : addressAuthorityHost(pinnedAddress);
  const authority = `${connectHost}:${targetPort(target)}`;
  socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
  const status = connectStatus(await readConnectHeader(socket, signal));
  if (status < 200 || status >= 300) {
    socket.destroy();
    if (status === 403 || status === 407) throw new ProxyConnectRefusal(status);
    throw new OutboundHttpEgressError(
      "PROXY_EGRESS_FAILED",
      "The configured proxy rejected outbound egress.",
    );
  }
  socket.resume();
  return startTargetTls(target, socket, ca.target, signal);
}

// Includes this call's pinning posture (#3156 pool-identity follow-up to the DNS-rebinding fix
// above), not just (proxy, target, ca): an idle tunnel is handed back to fetchHttpsViaProxy below
// verbatim, socket and all, so two calls whose keys collide are treated as fully interchangeable
// no matter how each one's actual TCP peer was chosen. Before this, an UNPINNED call (the proxy
// resolves the hostname itself, at its own discretion) and a PINNED call to the identical
// (proxy, target, ca) triple produced the SAME key, so a pinned request could silently be served
// the unpinned call's pooled tunnel: resolveGatewayDns's vetting for the pinned call would have no
// bearing on the peer the request actually rode, because that peer was chosen entirely by the
// earlier, unpinned call, before the pinned call ever ran. Folding in "unpinned" or a digest of
// the vetted address (see below for why a digest, not the address itself) makes a pinned and an
// unpinned call to the same (proxy, target, ca) triple compute DIFFERENT keys, so neither can be
// served from the other's pool entry, in either direction, and two pinned calls that happened to
// resolve to different addresses can't collide either. (The plain-HTTP absolute-URI proxy path,
// fetchHttpViaProxy, DOES reuse its connection to
// the proxy -- it passes no explicit `agent`, and on this repo's pinned Node, http.globalAgent's
// keepAlive defaults to true, unlike a freshly constructed `new Agent()`. That reuse is not the
// same defect, though: Agent.getName() keys purely on host/port, so what gets pooled is the hop to
// the proxy, never the ultimate destination -- each request's real target lives in that request's
// own absolute-URI, computed fresh per call by proxyRequestTarget below, never cached or inherited
// from an earlier call on the same socket. See ADR-0038 D6's #3156 plain-HTTP correction for the
// full reasoning, including how this was verified rather than assumed.)
//
// Both variable terms below are collision-resistant digests, not raw/summarized values (#3157,
// Codex P1 + Keiko for Quality): the CA term used to be `${cert.length}:${cert.slice(0, 32)}` per
// certificate -- for PEM input that summary is almost entirely the near-universal
// "-----BEGIN CERTIFICATE-----" header, so two DIFFERENT certificate sets sharing a byte length
// routinely produced the IDENTICAL summary. A call configured with a tightened or entirely
// different trust bundle could then be served an idle tunnel authenticated under an earlier call's
// (looser or unrelated) trust set, with its own bundle never actually applied -- the same class of
// bug as the pinning-posture gap above, one field over. Hashing the full certificate bytes (sorted
// first, with an explicit comparator so the sort is well-defined rather than relying on the
// default coercion-based ordering -- this only has to be a STABLE total order within one running
// process, not a human-meaningful one, so locale-awareness is incidental, not a requirement) makes
// the SAME set in a different array order hash identically -- order carries no trust meaning --
// while two distinct bundles produce different keys with overwhelming probability,
// and a byte-identical set collapses to the same key exactly when it should. The pin term's address
// literal is hashed for a different reason: it is an internal-network IP with no legitimate reason
// to be human-legible in a key whose only job is to differ from other keys, never to be read back
// (this key is a private, in-memory Map key -- grepped and confirmed never logged, thrown, or
// otherwise surfaced -- but a digest costs nothing and permanently forecloses that ever mattering
// if some future change adds diagnostics here).
//
// The sort's comparator is a plain UTF-16 code-unit comparison, not `localeCompare` (#3157,
// Keiko for Quality x2): an earlier version of this line used `(a, b) => a.localeCompare(b)` to
// satisfy SonarJS S2871, which requires an explicit comparator rather than default sort's
// coercion-based one. That satisfied the rule's letter while breaking the one property the sort
// exists for: `localeCompare`'s result depends on the runtime's collation (locale, ICU data
// version), which is exactly the kind of environment-dependence the previous paragraph already
// said this sort must NOT have. Two hosts -- or the same host across an ICU upgrade -- could
// order the identical CA set differently and so hash it to different keys, silently dropping the
// pool's hit rate to zero for that CA configuration (wasted reconnects under load, not a
// correctness/security break, since a MISSED pool hit only means a fresh, still-correctly-vetted
// tunnel; but a real defect, and introduced by this file's own #3157 fix). codeUnitCompare below
// is total, stable, and depends on nothing but the two strings' own UTF-16 code units -- no ICU,
// no locale, no Intl -- while still an explicit comparator function, satisfying S2871 for the
// reason it actually asks for (a well-defined order) rather than the one that happened to also
// compile (a human-friendly one). Written with if-statements rather than a nested ternary
// (`a < b ? -1 : a > b ? 1 : 0`) because SonarJS S3358 flags nested ternaries separately --
// satisfying one rule should not trip another.
function keyMaterialDigest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function codeUnitCompare(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function httpsProxyTunnelKey(
  target: URL,
  proxy: URL,
  ca: readonly string[],
  pinnedAddress: LookupAddress | undefined,
): string {
  const caKey = keyMaterialDigest(JSON.stringify([...ca].sort(codeUnitCompare)));
  const pinKey =
    pinnedAddress === undefined
      ? "unpinned"
      : `pinned:${keyMaterialDigest(addressAuthorityHost(pinnedAddress))}`;
  return `${proxy.protocol}//${proxy.host}|${target.protocol}//${target.host}|${caKey}|${pinKey}`;
}

function usableIdleTunnel(socket: tls.TLSSocket): boolean {
  return !socket.destroyed && socket.readable && socket.writable;
}

function takeIdleHttpsProxyTunnel(key: string): tls.TLSSocket | undefined {
  const entries = idleHttpsProxyTunnels.get(key);
  if (entries === undefined) return undefined;
  while (entries.length > 0) {
    const entry = entries.pop();
    if (entry === undefined) break;
    clearTimeout(entry.timer);
    entry.socket.off("error", entry.onIdleError);
    if (usableIdleTunnel(entry.socket)) {
      entry.socket.setTimeout(0);
      return entry.socket;
    }
    entry.socket.destroy();
  }
  if (entries.length === 0) idleHttpsProxyTunnels.delete(key);
  return undefined;
}

function releaseIdleHttpsProxyTunnel(key: string, socket: tls.TLSSocket): void {
  if (!usableIdleTunnel(socket)) {
    socket.destroy();
    return;
  }
  socket.setKeepAlive(true);
  const onIdleError = (): void => {
    socket.destroy();
  };
  socket.once("error", onIdleError);
  const timer = setTimeout(() => {
    socket.off("error", onIdleError);
    socket.destroy();
  }, HTTPS_PROXY_TUNNEL_IDLE_TTL_MS);
  timer.unref();
  const entries = idleHttpsProxyTunnels.get(key) ?? [];
  entries.push({ socket, timer, onIdleError });
  while (entries.length > MAX_IDLE_HTTPS_PROXY_TUNNELS_PER_KEY) {
    const stale = entries.shift();
    if (stale !== undefined) {
      clearTimeout(stale.timer);
      stale.socket.off("error", stale.onIdleError);
      stale.socket.destroy();
    }
  }
  idleHttpsProxyTunnels.set(key, entries);
}

function responseFromClientRequest(
  start: (resolve: (response: Response) => void, reject: (error: unknown) => void) => void,
): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    start(resolve, reject);
  });
}

function assertNoForwardedCredentialHeader(headers: Record<string, string>): void {
  if (hasForwardedCredentialHeader(headers)) {
    throw new OutboundHttpEgressError(
      "PROXY_BLOCKED_BY_POLICY",
      "Refusing to forward credential headers to a plaintext HTTP target through the configured proxy.",
    );
  }
}

// pinProxiedConnectTarget (ADR-0038 D6): a plain-HTTP proxy request has no CONNECT tunnel to pin
// (unlike fetchHttpsViaProxy) — the proxy forwards an absolute-URI request itself and resolves its
// host independently. Rewriting the request-target's host to the vetted address makes the proxy
// dial that address directly (nothing left to resolve); the caller's Host header still carries the
// real hostname, so the origin's virtual-hosting is unaffected.
function proxyRequestTarget(target: URL, pinnedAddress: LookupAddress | undefined): URL {
  return pinnedAddress === undefined ? target : rewriteHostToAddress(target, pinnedAddress);
}

async function fetchHttpViaProxy(
  target: URL,
  init: PreparedRequestInit,
  proxy: URL,
  ca: readonly string[],
  responseLimit: ResponseByteLimit,
  pinnedAddress: LookupAddress | undefined,
): Promise<Response> {
  const prepare = (headers: Record<string, string>): void => {
    assertNoForwardedCredentialHeader(headers);
    // Keep the original target's Host spelling, including when a proxy receives a pinned IP.
    if (!Object.hasOwn(headers, "host")) headers.host = hostHeader(target);
  };
  const wire = await prepareNodeWire(init, prepare);
  const https = proxy.protocol === "https:";
  const requestTarget = proxyRequestTarget(target, pinnedAddress);
  const request = https ? httpsRequest : httpRequest;
  return responseFromClientRequest((resolve, reject) => {
    const req = request(
      {
        protocol: proxy.protocol,
        hostname: proxy.hostname,
        port: proxyPort(proxy),
        method: init.method ?? "GET",
        path: requestTarget.href,
        headers: wire.headers,
        ca: https ? [...ca] : undefined,
        ...(https && init.prepareBody !== undefined ? { rejectUnauthorized: true } : {}),
        signal: init.signal ?? undefined,
      },
      (res: IncomingMessage) => {
        resolveNodeResponse(res, resolve, reject, () => req.destroy(), responseLimit);
      },
    );
    req.on("error", (error) => {
      reject(mapProxyError(error));
    });
    endNodeRequest(req, init, wire, reject, prepare);
  });
}

// A reused tunnel the other side has closed fails like this before any answer arrives. The close
// can be on its way while the tunnel still looks usable, so no check beforehand excludes it.
const CLOSED_TUNNEL_CODES: ReadonlySet<unknown> = new Set(["ECONNRESET", "EPIPE", "ECONNABORTED"]);
const closedBeforeAnswer = new WeakSet<Error>();

function rejectTunnelFailure(error: unknown, reject: (failure: Error) => void): void {
  const failure = mapProxyError(error);
  if (isRecord(error) && CLOSED_TUNNEL_CODES.has(error.code)) {
    closedBeforeAnswer.add(failure);
  }
  reject(failure);
}

// Only a read may be sent again: the other side may already have acted on anything else.
function mayResendRead(init: PreparedRequestInit, error: unknown): boolean {
  const method = (init.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") return false;
  if (init.signal?.aborted === true) return false;
  return error instanceof Error && closedBeforeAnswer.has(error);
}

function logProxyTunnelResent(log: ModelGatewayLogSink, target: URL): void {
  const endpointClass = logEndpointClass(target.href);
  const correlationId = logCorrelationId(log);
  log.write(
    activityLogEvent(
      HTTP_GATEWAY_PROXY_TUNNEL_RESENT_OPERATION,
      { level: "warn", ...(correlationId === undefined ? {} : { correlationId }) },
      endpointClass === undefined ? {} : { endpointClass },
    ),
  );
}

function httpsTunnelResponse(
  target: URL,
  init: PreparedRequestInit,
  socket: tls.TLSSocket,
  wire: NodeRequestWire,
  tunnelKey: string,
  responseLimit: ResponseByteLimit,
): Promise<Response> {
  return responseFromClientRequest((resolve, reject) => {
    const req = httpRequest(
      {
        method: init.method ?? "GET",
        hostname: target.hostname,
        port: Number(targetPort(target)),
        path: `${target.pathname}${target.search}`,
        headers: wire.headers,
        signal: init.signal ?? undefined,
        createConnection: () => socket,
      },
      (res) => {
        const responseAllowsReuse = (res.headers.connection ?? "").toLowerCase() !== "close";
        resolveNodeResponse(
          res,
          resolve,
          reject,
          () => {
            socket.destroy();
            req.destroy();
          },
          responseLimit,
          () => {
            if (responseAllowsReuse) releaseIdleHttpsProxyTunnel(tunnelKey, socket);
            else socket.destroy();
          },
        );
      },
    );
    req.on("error", (error) => {
      socket.destroy();
      rejectTunnelFailure(error, reject);
    });
    endNodeRequest(req, init, wire, reject, (headers) => {
      prepareTunnelHeaders(headers, target);
    });
  });
}

function prepareTunnelHeaders(headers: Record<string, string>, target: URL): void {
  if (!Object.hasOwn(headers, "connection")) headers.connection = "keep-alive";
  // Match the direct transport's Host spelling, including pre-signed SigV4 URLs.
  if (!Object.hasOwn(headers, "host")) headers.host = hostHeader(target);
}

function staticTunnelWire(
  init: PreparedRequestInit,
  target: URL,
  preparedHeaders: Record<string, string> | undefined,
  body: NodeRequestWire["body"],
): NodeRequestWire {
  const headers = preparedHeaders ?? dispatchHeaderRecord(init);
  prepareTunnelHeaders(headers, target);
  return { headers: nodeBodyHeaders(init.method, headers, body), body };
}

// How one proxied call is to be sent, beside its request and its route.
interface ProxyFetchPlan {
  readonly responseLimit: ResponseByteLimit;
  readonly pinnedAddress: LookupAddress | undefined;
  readonly log: ModelGatewayLogSink;
  readonly singleAttempt: boolean;
}

async function fetchHttpsViaProxy(
  target: URL,
  init: PreparedRequestInit,
  proxy: URL,
  ca: TunnelCa,
  plan: ProxyFetchPlan,
): Promise<Response> {
  const { responseLimit, pinnedAddress, log, singleAttempt } = plan;
  const staticBody = init.prepareBody === undefined ? await bodyToWire(init.body) : undefined;
  const originalHeaders =
    init.prepareHeaders === undefined ? dispatchHeaderRecord(init) : undefined;
  const tunnelKey = httpsProxyTunnelKey(target, proxy, ca.target, pinnedAddress);
  const freshTunnel = (): Promise<tls.TLSSocket> =>
    createTlsTunnel(target, proxy, ca, init.signal ?? undefined, pinnedAddress);
  const send = async (socket: tls.TLSSocket): Promise<Response> => {
    try {
      init.signal?.throwIfAborted();
      const wire =
        init.prepareBody === undefined
          ? staticTunnelWire(init, target, originalHeaders, staticBody)
          : { headers: {}, body: undefined };
      socket.setKeepAlive(true);
      return await httpsTunnelResponse(target, init, socket, wire, tunnelKey, responseLimit);
    } catch (error) {
      socket.destroy();
      throw error;
    }
  };
  // The key now carries this call's pinning posture (see httpsProxyTunnelKey above), so an idle
  // pooled entry is only ever a cache hit here when it was established under the IDENTICAL
  // posture -- unpinned reusing unpinned, or pinned reusing the same vetted address -- never a
  // pinned call silently inheriting an unpinned tunnel's unvetted peer, or the reverse (#3156).
  // A single attempt has no second one to fall back on, so it never meets a tunnel that has aged.
  const pooled = singleAttempt ? undefined : takeIdleHttpsProxyTunnel(tunnelKey);
  if (pooled === undefined) return send(await freshTunnel());
  try {
    return await send(pooled);
  } catch (error) {
    if (!mayResendRead(init, error)) throw error;
    logProxyTunnelResent(log, target);
    return send(await freshTunnel());
  }
}

function fetchViaProxy(
  target: URL,
  init: PreparedRequestInit,
  proxy: URL,
  egress: OutboundHttpEgressConfig | undefined,
  plan: ProxyFetchPlan,
): Promise<Response> {
  const proxyCa = gatewayTrustedCaCertificates(egress?.caBundlePath);
  const ca = { proxy: proxyCa, target: targetCaCertificates(target, egress) };
  return target.protocol === "https:"
    ? fetchHttpsViaProxy(target, init, proxy, ca, plan)
    : fetchHttpViaProxy(target, init, proxy, proxyCa, plan.responseLimit, plan.pinnedAddress);
}

// `pinnedAddresses` is set exactly when gatewayFetch itself resolved DNS for this target (no
// proxy, no test-injected fetchImpl); when set, the connect reuses that vetted address set
// instead of letting the transport re-resolve DNS independently (AUDIT-SEC-001).
function attemptPrimaryFetch(
  url: string,
  init: PreparedRequestInit,
  doFetch: typeof fetch,
  responseLimit: ResponseByteLimit,
  pinnedAddresses: readonly LookupAddress[] | undefined,
  egress: OutboundHttpEgressConfig | undefined,
): Promise<Response> {
  if (pinnedAddresses !== undefined) {
    return fetchNodeDirect(url, init, responseLimit, {
      lookup: pinnedLookup(pinnedAddresses),
      // A pooled socket could predate the DNS decision for this login.
      ...(egress?.registryLogin !== undefined && !usesHttps(url) ? { agent: false } : {}),
    });
  }
  if (typeof responseLimit !== "number")
    throw new TypeError("SSE event budgets require the governed HTTP response stream.");
  const prepared = preparedFetchInit(init);
  init.onAttemptDispatch?.();
  return doFetch(url, prepared);
}

// Everything the direct (non-proxied) transport needs for one call, grouped so the two helpers
// below stay well under the parameter budget once the log sink is threaded through them — the
// alternative was an eighth positional argument on an already seven-argument function.
interface DirectFetchPlan {
  readonly doFetch: typeof fetch;
  readonly useCaFallback: boolean;
  readonly singleAttempt: boolean;
  readonly egress: OutboundHttpEgressConfig | undefined;
  readonly responseLimit: ResponseByteLimit;
  readonly pinnedAddresses: readonly LookupAddress[] | undefined;
  readonly log: ModelGatewayLogSink;
}

function logTlsTrustFailure(
  url: string,
  plan: DirectFetchPlan,
  error: unknown,
  afterCaBundleFallback: boolean,
): void {
  const endpointClass = logEndpointClass(url);
  const correlationId = logCorrelationId(plan.log);
  plan.log.write(
    activityLogEvent(
      HTTP_GATEWAY_TLS_TRUST_FAILED_OPERATION,
      {
        level: "warn",
        ...(correlationId === undefined ? {} : { correlationId }),
        errorKind: activityLogErrorKind(error),
      },
      {
        ...(endpointClass === undefined ? {} : { endpointClass }),
        afterCaBundleFallback,
      },
    ),
  );
}

function logTlsCaFallback(url: string, plan: DirectFetchPlan, error: unknown): void {
  const endpointClass = logEndpointClass(url);
  const correlationId = logCorrelationId(plan.log);
  plan.log.write(
    activityLogEvent(
      HTTP_GATEWAY_TLS_CA_FALLBACK_OPERATION,
      {
        level: "warn",
        ...(correlationId === undefined ? {} : { correlationId }),
        errorKind: activityLogErrorKind(error),
      },
      endpointClass === undefined ? {} : { endpointClass },
    ),
  );
}

// Origins (scheme+host+port) whose default-trust-store handshake was rejected while Keiko's
// assembled CA set accepted them. The outcome is stable for the life of the process, so later
// direct calls skip the doomed first handshake and the per-request fallback warning. Insertion
// ordered and bounded: the oldest origin is evicted first.
const MAX_REMEMBERED_CA_BUNDLE_ORIGINS = 64;
const rememberedCaBundleOrigins = new Set<string>();

// Exposed for tests to reset the remembered-origin memo between runs.
export function _resetRememberedCaBundleOriginsForTests(): void {
  rememberedCaBundleOrigins.clear();
}

function rememberCaBundleOrigin(origin: string): void {
  rememberedCaBundleOrigins.delete(origin);
  rememberedCaBundleOrigins.add(origin);
  for (const oldest of rememberedCaBundleOrigins) {
    if (rememberedCaBundleOrigins.size <= MAX_REMEMBERED_CA_BUNDLE_ORIGINS) break;
    rememberedCaBundleOrigins.delete(oldest);
  }
}

// The memo applies only to the native direct HTTPS path that already owns the CA fallback: an
// injected fetch implementation, a single attempt, or a proxied call keeps its own behaviour.
function caBundleMemoOrigin(url: string, plan: DirectFetchPlan): string | undefined {
  const eligible =
    plan.useCaFallback && !plan.singleAttempt && plan.doFetch === NATIVE_FETCH && usesHttps(url);
  return eligible ? new URL(url).origin : undefined;
}

// Extracted from fetchDirectWithCaFallback to keep its cyclomatic complexity within the limit.
// A success remembers `memoOrigin`; a recoverable TLS trust failure forgets the call's origin so a
// changed trust situation falls back to the full default-then-bundle sequence.
async function attemptCaBundleFallback(
  url: string,
  init: PreparedRequestInit,
  plan: DirectFetchPlan,
  memoOrigin: string | undefined,
): Promise<Response> {
  try {
    const response = await fetchWithCaBundle(
      url,
      init,
      plan.egress,
      plan.responseLimit,
      plan.pinnedAddresses !== undefined ? pinnedLookup(plan.pinnedAddresses) : undefined,
    );
    if (memoOrigin !== undefined) rememberCaBundleOrigin(memoOrigin);
    return response;
  } catch (fallbackError) {
    if (isRecoverableTlsTrustError(fallbackError)) {
      rememberedCaBundleOrigins.delete(new URL(url).origin);
      logTlsTrustFailure(url, plan, fallbackError, true);
      throw tlsCaFailureError();
    }
    throw fallbackError;
  }
}

// Extracted from gatewayFetch to keep its cyclomatic complexity within the limit.
async function fetchDirectWithCaFallback(
  url: string,
  init: PreparedRequestInit,
  plan: DirectFetchPlan,
): Promise<Response> {
  const memoOrigin = caBundleMemoOrigin(url, plan);
  if (memoOrigin !== undefined && rememberedCaBundleOrigins.has(memoOrigin)) {
    return attemptCaBundleFallback(url, init, plan, memoOrigin);
  }
  return fetchDirectDefaultThenCaBundle(url, init, plan, memoOrigin);
}

async function fetchDirectDefaultThenCaBundle(
  url: string,
  init: PreparedRequestInit,
  plan: DirectFetchPlan,
  memoOrigin: string | undefined,
): Promise<Response> {
  try {
    if (plan.singleAttempt && plan.pinnedAddresses !== undefined && usesHttps(url)) {
      return await fetchWithCaBundle(
        url,
        init,
        plan.egress,
        plan.responseLimit,
        pinnedLookup(plan.pinnedAddresses),
      );
    }
    return await attemptPrimaryFetch(
      url,
      init,
      plan.doFetch,
      plan.responseLimit,
      plan.pinnedAddresses,
      plan.egress,
    );
  } catch (error) {
    const recoverable = usesHttps(url) && isRecoverableTlsTrustError(error);
    if (plan.useCaFallback && !plan.singleAttempt && recoverable) {
      // Degradation: the default trust store rejected the peer, so the call is retried against
      // Keiko's assembled CA set. Silently, this shows up only as a doubled connect latency; the
      // origin is remembered after a success so this line is written once per origin, not per call.
      logTlsCaFallback(url, plan, error);
      return attemptCaBundleFallback(url, init, plan, memoOrigin);
    }
    if (recoverable) {
      logTlsTrustFailure(url, plan, error, false);
      throw tlsCaFailureError();
    }
    throw error;
  }
}

// How DNS participates in one gatewayFetch call. `pinForConnect` means Keiko resolves the target
// itself and pins the vetted address set for the actual connect — possible only on the direct
// native-fetch path, where Keiko owns the socket. `pinForProxyConnect` is the proxied counterpart
// (ADR-0038 D6): Keiko still resolves and vets the target itself, but hands the vetted address to
// the proxy layer instead of dialing it directly, closing the same DNS-rebinding gap on the
// CONNECT/absolute-URI path — opt-in only (`egress.pinProxiedConnectTarget`), since a proxy that
// filters by hostname would see an IP-literal target instead. Neither flag ever applies to a
// test-injected `fetchImpl` or a caller-substituted `globalThis.fetch`.
interface GatewayDnsPlan {
  readonly pinForConnect: boolean;
  readonly pinForProxyConnect: boolean;
}

function planGatewayDns(
  usesRealTransport: boolean,
  proxy: URL | undefined,
  doFetch: typeof globalThis.fetch,
  egress: OutboundHttpEgressConfig | undefined,
): GatewayDnsPlan {
  return {
    pinForConnect:
      proxy === undefined &&
      (egress?.registryLogin !== undefined || (usesRealTransport && doFetch === NATIVE_FETCH)),
    pinForProxyConnect:
      usesRealTransport && proxy !== undefined && egress?.pinProxiedConnectTarget === true,
  };
}

/**
 * `denyLoopback` is the research-egress posture (#2387): a public research fetch must never be
 * steered at a local service. Keiko can only guarantee that when it owns the connect and pins the
 * vetted addresses.
 *
 * Through a proxy it cannot, UNLESS the caller has also set `pinProxiedConnectTarget` (ADR-0038
 * D6): without it, the proxy resolves the hostname independently at connect time, so a pre-proxy
 * lookup validates an address set that is never bound to use — a hostile name can resolve publicly
 * during the policy check and rebind to loopback for the proxy's own connect. Treating that lookup
 * as rebinding protection would be a guarantee the code cannot keep, so the combination fails
 * closed instead. `pinProxiedConnectTarget` is exactly the deployment-side opt-in this docstring
 * used to describe as a future contract: it makes gatewayFetch hand the proxy a vetted address
 * instead of a hostname, so the address IS bound to use and the refusal no longer applies.
 */
function refuseUnpinnableResearchEgress(
  proxy: URL | undefined,
  egress: OutboundHttpEgressConfig | undefined,
): void {
  const stillUnpinnable = proxy !== undefined && egress?.pinProxiedConnectTarget !== true;
  if (stillUnpinnable && egress?.denyLoopback === true) {
    throw blockedTargetError("research egress cannot pin addresses through a proxy");
  }
}

// pinProxiedConnectTarget (ADR-0038 D6) resolved DNS but the resolver returned no usable address —
// the target may still be broken/unreachable, but pinning must never SILENTLY fall back to letting
// the proxy resolve it unvetted just because Keiko's own lookup came back empty. Fail closed, the
// same posture as every other rejection this function's caller (enforceOutboundTargetPolicy) makes.
function requirePinnedAddress(addresses: readonly LookupAddress[] | undefined): LookupAddress {
  const first = addresses?.[0];
  if (first === undefined) {
    throw blockedTargetError("proxied DNS resolution returned no usable address to pin");
  }
  return first;
}

interface GatewayDnsResolution {
  readonly pinnedAddresses: readonly LookupAddress[] | undefined;
  readonly proxyPinnedAddress: LookupAddress | undefined;
}

// Extracted from gatewayFetch to keep its line count and cyclomatic complexity within budget.
// Resolves and vets the target's DNS exactly once per call, per whichever plan planGatewayDns
// picked, and derives every address binding a caller of gatewayFetch needs from that single
// lookup: the direct-path pinned set (AUDIT-SEC-001) and the proxy-path pinned address
// (ADR-0038 D6).
async function resolveGatewayDns(
  plan: GatewayProxyPlan,
  egress: OutboundHttpEgressConfig | undefined,
  signal: AbortSignal | undefined,
): Promise<GatewayDnsResolution> {
  const dns = planGatewayDns(plan.usesRealTransport, plan.proxy, plan.doFetch, egress);
  const resolveDns = dns.pinForConnect || dns.pinForProxyConnect;
  const vettedAddresses = await enforceOutboundTargetPolicy(plan.target, egress, {
    resolveDns,
    signal,
  });
  return {
    pinnedAddresses: dns.pinForConnect ? vettedAddresses : undefined,
    proxyPinnedAddress: dns.pinForProxyConnect ? requirePinnedAddress(vettedAddresses) : undefined,
  };
}

interface GatewayProxyPlan {
  readonly doFetch: typeof globalThis.fetch;
  readonly target: URL;
  readonly usesRealTransport: boolean;
  readonly proxy: URL | undefined;
}

function registryAwareProxy(
  target: URL,
  egress: OutboundHttpEgressConfig | undefined,
  usesRealTransport: boolean,
): string | undefined {
  const login = egress?.registryLogin;
  if (!usesRealTransport && login === undefined) return undefined;
  const proxy = proxyForTarget(target, egress);
  const proxied = proxy !== undefined;
  if (login !== undefined && registryLoginTransport(target, proxied) === "https-required")
    checkRegistryLogin(target, proxied, [], login);
  return proxy;
}

// Extracted from gatewayFetch to keep its line count and cyclomatic complexity within budget.
function planGatewayProxy(
  url: string,
  fetchImpl: typeof fetch | undefined,
  egress: OutboundHttpEgressConfig | undefined,
  log: ModelGatewayLogSink,
): GatewayProxyPlan {
  const doFetch = fetchImpl ?? globalThis.fetch;
  const target = new URL(url);
  const usesRealTransport = fetchImpl === undefined || fetchImpl === NATIVE_FETCH;
  const proxyRaw = registryAwareProxy(target, egress, usesRealTransport);
  // Validate the configured proxy before target DNS work so malformed/credentialed proxy settings
  // fail with their deterministic policy error rather than an unrelated target lookup failure.
  const proxy = proxyRaw === undefined ? undefined : parseProxyUrl(proxyRaw);
  // WHICH ROUTE this call took is the first question asked of a stuck outbound request, and it is
  // decided entirely by configuration the operator cannot see from the failure. Both endpoints are
  // reduced to a closed address class — a proxy URL may carry credentials in its userinfo.
  //
  // Gated: this is a `debug` line on the hot path of every outbound call, and the two
  // endpoint-classification calls below each parse a URL. Asking the sink first means an operator
  // running at the default `info` threshold pays a predicate call instead of two URL parses and
  // two allocations per request.
  if (logLevelEnabled(log, "debug")) {
    const endpointClass = logEndpointClass(target);
    const proxyEndpointClass = logEndpointClass(proxy);
    log.write(
      activityLogEvent(
        HTTP_GATEWAY_EGRESS_PLANNED_OPERATION,
        {
          level: "debug",
          ...(logCorrelationId(log) === undefined ? {} : { correlationId: logCorrelationId(log) }),
        },
        {
          ...(endpointClass === undefined ? {} : { endpointClass }),
          proxied: proxy !== undefined,
          ...(proxyEndpointClass === undefined ? {} : { proxyEndpointClass }),
          transport: usesRealTransport ? "native" : "injected",
        },
      ),
    );
  }
  return { doFetch, target, usesRealTransport, proxy };
}

// Compose caller signal + optional timeout into a single signal for all paths.
//
// `redirect: "manual"` is forced on every request and is the load-bearing half of the redirect
// posture: fetch itself never connects to a Location target, so a 3xx is handed back to the caller
// unvalidated. Callers MAY follow redirects manually (update-portable staging's safeRedirectUrl,
// the research egress port's redirectTarget both do) — but a follower MUST re-enter gatewayFetch
// for each hop, so the target is re-vetted by the full DNS/address-pinning egress policy on the hop
// that actually connects to it. Following a Location with a raw fetch would bypass that boundary
// entirely (#3348 audit).
function gatewayRequestInit(
  request: PreparedRequestInit & Pick<GatewayFetchOptions, "prepareAttemptBody">,
  timeoutMs: number | undefined,
  prepareBody: GatewayFetchOptions["prepareBody"],
): PreparedRequestInit {
  const { prepareAttemptBody: _prepareAttemptBody, prepareBody: _prepareBody, ...rest } = request;
  const composedSignal = composeSignal(rest.signal, timeoutMs);
  return {
    ...rest,
    redirect: "manual",
    ...(composedSignal === undefined ? {} : { signal: composedSignal }),
    ...(prepareBody === undefined ? {} : { prepareBody }),
  };
}

// A body factory asked once per physical request; never combined with a one-use or static body.
function attemptBody(
  options: Omit<GatewayFetchOptions, "log" | "logContext">,
): GatewayFetchOptions["prepareBody"] {
  const prepare = options.prepareAttemptBody;
  if (prepare === undefined) return undefined;
  if (
    typeof prepare !== "function" ||
    typeof options.prepareHeaders !== "function" ||
    options.prepareBody !== undefined ||
    (options.body !== undefined && options.body !== null)
  )
    throw new TypeError("A per-request body needs request headers and no other body.");
  return prepare;
}

function oneUseBody(
  options: Omit<GatewayFetchOptions, "log" | "logContext">,
): GatewayFetchOptions["prepareBody"] {
  const prepare = options.prepareBody;
  if (prepare === undefined) return undefined;
  if (
    typeof prepare !== "function" ||
    typeof options.prepareHeaders !== "function" ||
    options.singleAttempt !== true ||
    (options.body !== undefined && options.body !== null)
  )
    throw new TypeError(
      "Private body preparation requires one admitted attempt and no static body.",
    );
  let consumed = false;
  return () => {
    if (consumed) throw new TypeError("Private request body was already prepared.");
    consumed = true;
    return prepare();
  };
}

function responseLimitOf(
  totalBytes: number | undefined,
  eventBytes: number | undefined,
): ResponseByteLimit {
  const finiteBytes = totalBytes ?? MAX_RESPONSE_BYTES;
  if (eventBytes === undefined) return finiteBytes;
  if (
    !Number.isSafeInteger(finiteBytes) ||
    finiteBytes <= 0 ||
    !Number.isSafeInteger(eventBytes) ||
    eventBytes <= 0
  )
    throw new TypeError("SSE event and finite response budgets must be positive safe integers.");
  return { finiteBytes, sseEventBytes: eventBytes };
}

// The fetch itself. Split out of `gatewayFetch` so the outcome line can wrap it without pushing
// either half past the function-length budget.
async function performGatewayFetch(
  url: string,
  options: Omit<GatewayFetchOptions, "logContext">,
): Promise<Response> {
  const {
    fetchImpl,
    useCaFallback,
    singleAttempt = false,
    egress,
    timeoutMs,
    maxResponseBytes,
    maxSseEventBytes,
    log: logOption,
    ...rest
  } = options;
  const responseLimit = responseLimitOf(maxResponseBytes, maxSseEventBytes);
  const log = resolveLogSink(logOption);
  const init = gatewayRequestInit(rest, timeoutMs, attemptBody(options) ?? oneUseBody(options));
  const plan = planGatewayProxy(url, fetchImpl, egress, log);
  refuseUndelegatedProxiedHostnameEgress(plan.target, plan.proxy, egress);
  refuseUnpinnableResearchEgress(plan.proxy, egress);
  const dns = await resolveGatewayDns(plan, egress, init.signal ?? undefined);
  if (plan.proxy !== undefined) {
    return fetchViaProxy(plan.target, init, plan.proxy, egress, {
      responseLimit,
      pinnedAddress: dns.proxyPinnedAddress,
      log,
      singleAttempt,
    });
  }
  return fetchDirectWithCaFallback(url, init, {
    doFetch: plan.doFetch,
    useCaFallback: useCaFallback ?? plan.usesRealTransport,
    singleAttempt,
    egress,
    responseLimit,
    pinnedAddresses: dns.pinnedAddresses,
    log,
  });
}

// Size of the request body for the attempt line, for the shapes this transport sends verbatim —
// a JSON string, or bytes for a multipart audio payload. Anything else reports nothing rather
// than being coerced to find out: serialising a body to measure it costs an allocation on the hot
// path, and reading a stream to count it would consume the body the call is about to send. No
// size field is worth changing what goes on the wire, and an absent field is honest.
//
// BYTES, not characters. `String.length` counts UTF-16 code units, so it under-reports every
// multi-byte character an embedding payload is full of — CJK text, accented European text and
// emoji all send roughly two to four times the bytes it claims — and the field exists to be
// compared against a gateway's request-size limit. `Buffer.byteLength` measures the UTF-8 encoding
// without allocating a copy of the body.
function requestBodyBytes(body: BodyInit | null | undefined): number | undefined {
  if (typeof body === "string") return Buffer.byteLength(body, "utf8");
  if (body instanceof Uint8Array) return body.byteLength;
  if (body instanceof Blob) return body.size;
  return undefined;
}

// THE ATTEMPT LINE — the one this whole file exists for.
//
// Every other line in this module is written when a call RETURNS. A request that never returns is
// exactly the incident being diagnosed (a wedged proxy CONNECT, a gateway that accepts the
// connection and then goes quiet), and it produces no completion, no failure, and therefore no
// evidence at all: the log stays empty for precisely the window an operator is staring at. This
// line is written BEFORE the socket work starts, so a stuck call leaves a `started` with no
// matching `completed` — which names both the endpoint class and the deadline it is hanging against.
//
// `info`, not `debug`: a line only readable after an operator has already reproduced the hang
// under a raised threshold is not evidence of the hang.
function logFetchStarted(
  log: ModelGatewayLogSink,
  url: string,
  options: GatewayFetchOptions,
): void {
  if (!logLevelEnabled(log, "info")) return;
  const endpointClass = logEndpointClass(url);
  const requestBytes = requestBodyBytes(options.body);
  log.write(
    activityLogEvent(
      HTTP_GATEWAY_FETCH_STARTED_OPERATION,
      {
        level: "info",
        ...(logCorrelationId(log) === undefined ? {} : { correlationId: logCorrelationId(log) }),
      },
      {
        ...(endpointClass === undefined ? {} : { endpointClass }),
        method: options.method ?? "GET",
        ...(requestBytes === undefined ? {} : { requestBytes }),
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      },
    ),
  );
}

// THE OUTCOME LINE — `info` for a successful response, `warn` for an answered error.
//
// A 2xx completion used to be `debug`, which meant that at the default `info` threshold a healthy
// outbound request produced NOTHING: the attempt line went out and the log fell silent whether the
// request came back in 40ms or never came back at all. That is precisely the distinction an
// operator staring at a frozen run needs — "requests are flowing, the gateway is just slow" versus
// "nothing is being sent" versus "one request went out and never returned" — and it is unanswerable
// from a log that only records failures. The pairing is the evidence: a `started` with a matching
// `completed` is a call that returned, and a `started` without one is the wedge.
//
// The volume is bounded by network round-trips, not by data: one line per outbound HTTP call, on a
// path that has just paid TLS and a socket. Genuinely per-item chatter stays at `debug` and behind
// `logLevelEnabled` — the route-planning line below (one per call, pure configuration echo, no
// news once the deployment is understood) and the circuit breaker's repeat refusals in
// `resilience.ts`, which multiply by caller rather than by round-trip.
function logFetchCompleted(
  log: ModelGatewayLogSink,
  url: string,
  response: Response,
  durationMs: number,
): void {
  const level = response.ok ? "info" : "warn";
  if (!logLevelEnabled(log, level)) return;
  const endpointClass = logEndpointClass(url);
  log.write(
    activityLogEvent(
      HTTP_GATEWAY_FETCH_COMPLETED_OPERATION,
      {
        level,
        ...(logCorrelationId(log) === undefined ? {} : { correlationId: logCorrelationId(log) }),
        status: response.status,
        durationMs,
      },
      endpointClass === undefined ? {} : { endpointClass },
    ),
  );
}

// The type requires `log` and `logContext`, but an untyped caller (a `.mjs` script loading the built
// module) gets no compiler check. Without this guard such a caller fails before sending, with a
// `TypeError` about reading `correlationId` of `undefined` that names neither the function nor the
// missing option (#4698 lab). The guard fails closed with the contract instead.
function assertLoggedFetchOptions(options: unknown): void {
  const field = (name: string): unknown =>
    typeof options === "object" && options !== null ? Reflect.get(options, name) : undefined;
  const isObject = (value: unknown): value is object => typeof value === "object" && value !== null;
  const log = field("log");
  const missing = [
    isObject(log) && typeof Reflect.get(log, "write") === "function" ? undefined : "log",
    isObject(field("logContext")) ? undefined : "logContext",
  ].filter((name) => name !== undefined);
  if (missing.length > 0) {
    throw new TypeError(
      `gatewayFetch requires options.${missing.join(" and options.")}: every outbound request is ` +
        "logged under the operation that caused it (pass logContext: { correlationId: undefined } " +
        "when there is none)",
    );
  }
}

// Outcome line for one outbound gateway call, paired with the attempt line above. `errorKind`
// carries the egress taxonomy code verbatim (`PROXY_BLOCKED_BY_POLICY`, `PROXY_UNREACHABLE`,
// `TLS_CA_FAILURE`, …), which is how every fail-closed rejection in this module — literal-address
// policy, DNS-resolved-to-blocked, unpinnable research egress, missing pinned address, oversized
// CONNECT header — becomes visible without threading a sink through each individual guard.
export async function gatewayFetch(url: string, options: GatewayFetchOptions): Promise<Response> {
  assertLoggedFetchOptions(options);
  // `logContext` is separated from the transport options here, once, for two reasons: the sink
  // every line below writes through is bound to its correlation id (see `withCorrelationId`), and
  // the remaining options are the ones that may reach `RequestInit` — a correlation id must never
  // travel on the wire.
  const { logContext, ...fetchOptions } = options;
  const log = withCorrelationId(resolveLogSink(options.log), logContext.correlationId);
  const elapsed = logTimer();
  logFetchStarted(log, url, options);
  try {
    const response = await performGatewayFetch(url, { ...fetchOptions, log });
    logFetchCompleted(log, url, response, elapsed());
    return response;
  } catch (error) {
    const endpointClass = logEndpointClass(url);
    log.write(
      activityLogEvent(
        HTTP_GATEWAY_FETCH_FAILED_OPERATION,
        {
          level: "warn",
          ...(logCorrelationId(log) === undefined ? {} : { correlationId: logCorrelationId(log) }),
          durationMs: elapsed(),
          errorKind: activityLogErrorKind(error),
        },
        {
          ...(endpointClass === undefined ? {} : { endpointClass }),
          ...(error instanceof OutboundHttpEgressError && error.policyReason !== undefined
            ? { policyReason: error.policyReason }
            : {}),
        },
      ),
    );
    throw error;
  }
}

/** A prepared single-shot POST of one adapter (embeddings, speech-to-text, text-to-speech). */
export interface GatewayPostRequest {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: NonNullable<RequestInit["body"]>;
  readonly signal: AbortSignal;
  readonly timeoutSignal: AbortSignal;
  readonly callerSignal: AbortSignal | undefined;
}

export interface GatewayPostTransport {
  readonly prepareHeaders?: (() => Headers) | undefined;
  readonly onAttemptDispatch?: (() => void) | undefined;
  readonly fetchImpl: typeof fetch | undefined;
  readonly egress: OutboundHttpEgressConfig | undefined;
  readonly log: ModelGatewayLogSink;
}

/**
 * Posts a prepared request through `gatewayFetch` with the caller's correlated log, and maps a
 * transport failure to the adapter's own error vocabulary through `classify`. The one place these
 * adapters build their outbound call, so each carries the same log and correlation contract.
 */
export async function dispatchGatewayPost<ErrorKind>(
  built: GatewayPostRequest,
  transport: GatewayPostTransport,
  classify: (
    error: unknown,
    timeoutSignal: AbortSignal,
    callerSignal: AbortSignal | undefined,
  ) => ErrorKind,
): Promise<Response | ErrorKind> {
  const { fetchImpl, egress, log } = transport;
  try {
    return await gatewayFetch(built.url, {
      method: "POST",
      headers: built.headers,
      prepareHeaders: transport.prepareHeaders,
      onAttemptDispatch: transport.onAttemptDispatch,
      body: built.body,
      signal: built.signal,
      log,
      logContext: { correlationId: logCorrelationId(log) },
      ...(fetchImpl === undefined ? {} : { fetchImpl }),
      ...(egress === undefined ? {} : { egress }),
    });
  } catch (error) {
    return classify(error, built.timeoutSignal, built.callerSignal);
  }
}

export class GatewayResponseBodyValidationError extends TypeError {
  public constructor(public readonly validation: "json-invalid" | "size-exceeded") {
    super(
      validation === "size-exceeded"
        ? "response body exceeded the size limit"
        : "response body was not valid JSON",
    );
    this.name = "GatewayResponseBodyValidationError";
  }
}

function rethrowJsonBodyFailure(error: unknown): never {
  if (error instanceof SyntaxError) throw new GatewayResponseBodyValidationError("json-invalid");
  throw error;
}

function parseResponseJson(body: string): unknown {
  try {
    return JSON.parse(body) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) throw new GatewayResponseBodyValidationError("json-invalid");
    throw error;
  }
}

export async function readJsonCapped(
  response: Response,
  maxBytes: number = MAX_RESPONSE_BYTES,
): Promise<unknown> {
  if (response.body === null) {
    return response.json().catch(rethrowJsonBodyFailure);
  }
  const decoder = new TextDecoder();
  const parts: string[] = [];
  let total = 0;
  // The stream iterator cancels the underlying body when the byte limit stops consumption early.
  for await (const value of response.body as ReadableStream<Uint8Array> &
    AsyncIterable<Uint8Array>) {
    total += value.byteLength;
    if (total > maxBytes) {
      throw new GatewayResponseBodyValidationError("size-exceeded");
    }
    parts.push(decoder.decode(value, { stream: true }));
  }
  parts.push(decoder.decode());
  return parseResponseJson(parts.join(""));
}

// Reads a binary response body into a single `ArrayBuffer`-backed `Uint8Array`, capping the
// cumulative size exactly like `readJsonCapped`. Used by the text-to-speech adapter (Issue #1558) to
// pull synthesized audio off the provider response without buffering an unbounded payload: a provider
// that streams more than `maxBytes` is aborted and rejected rather than exhausting memory (the same
// bounded-egress guarantee every other gateway call inherits, ADR-0038/ADR-0100 D4). The returned
// array is `ArrayBuffer`-backed so it is a valid `BodyInit`/`BufferSource` for downstream consumers
// without a type assertion.
export async function readBytesCapped(
  response: Response,
  maxBytes: number = MAX_RESPONSE_BYTES,
): Promise<Uint8Array<ArrayBuffer>> {
  if (response.body === null) {
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > maxBytes) {
      throw new GatewayResponseBodyValidationError("size-exceeded");
    }
    return new Uint8Array(buffer);
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const value of response.body as ReadableStream<Uint8Array> &
    AsyncIterable<Uint8Array>) {
    total += value.byteLength;
    if (total > maxBytes) {
      throw new GatewayResponseBodyValidationError("size-exceeded");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

// Splits an SSE buffer on newlines, keeping the trailing partial line (no newline yet)
// for the next read. Returns the complete lines and the leftover remainder so a
// `data: {...}` payload split across two reads is never parsed half-formed.
function splitSseBuffer(buffer: string): {
  readonly lines: readonly string[];
  readonly rest: string;
} {
  // Every SSE line ending counts: CRLF, a bare CR and LF. A CR that ends a chunk is a complete line
  // ending whether or not an LF follows, and the LF that arrives later is only a blank line.
  const segments = buffer.split(/\r\n|\r|\n/);
  const rest = segments.pop() ?? "";
  return { lines: segments, rest };
}

// Yields the parsed JSON payload of a single complete SSE line, or a sentinel.
// "done" → the stream's `data: [DONE]` terminator; "skip" → blank or non-data line.
type SseLineResult =
  | { readonly kind: "value"; readonly value: unknown }
  | { readonly kind: "done" }
  | { readonly kind: "skip" };

function parseSseLine(rawLine: string): SseLineResult {
  const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
  if (line.length === 0 || !line.startsWith("data:")) {
    return { kind: "skip" };
  }
  const payload = line.slice("data:".length).trim();
  // An empty data field carries no event (WHATWG SSE: an empty data buffer dispatches nothing).
  if (payload.length === 0) return { kind: "skip" };
  if (payload === "[DONE]") {
    return { kind: "done" };
  }
  return { kind: "value", value: JSON.parse(payload) as unknown };
}

function parseSseLineOf(line: string, complete: boolean): SseLineResult {
  try {
    return parseSseLine(line);
  } catch (error) {
    if (complete && error instanceof SyntaxError) {
      throw new GatewayResponseBodyValidationError("json-invalid");
    }
    throw error;
  }
}

// Raised when an SSE stream produces no data event within its silence bound. Deliberately a plain
// transport-layer error: the provider adapter maps it onto the typed, secret-redacting TimeoutError
// of the gateway error taxonomy.
export class SseIdleTimeoutError extends Error {
  readonly idleTimeoutMs: number;
  constructor(idleTimeoutMs: number) {
    super(`SSE stream produced no data event for ${String(idleTimeoutMs)}ms`);
    this.name = "SseIdleTimeoutError";
    this.idleTimeoutMs = idleTimeoutMs;
  }
}

// What ends the wait for a read besides the read itself: the silence bound or the caller's signal.
const IDLE_TIMEOUT_MARKER: unique symbol = Symbol("sse-idle-timeout");
const ABORTED_MARKER: unique symbol = Symbol("sse-aborted");
type ReadStop = typeof IDLE_TIMEOUT_MARKER | typeof ABORTED_MARKER;

// The deadline of a stream's next data event. Only a parsed `data:` payload meets it: a keep-alive
// comment (LiteLLM's `: ping` while it waits for the upstream model) shows that the proxy is alive,
// not that the model answers, so a stalled upstream behind a pinging proxy still ends at the bound
// (provider stalls, coding run 30). The clock restarts when the consumer asks for the next event,
// so time a slow consumer takes never counts as provider silence.
interface DataDeadline {
  readonly restart: () => void;
  readonly dueInMs: () => number;
}

function dataDeadline(idleTimeoutMs: number): DataDeadline {
  let due = Date.now() + idleTimeoutMs;
  return {
    restart: (): void => {
      due = Date.now() + idleTimeoutMs;
    },
    dueInMs: (): number => Math.max(0, due - Date.now()),
  };
}

// Races one read against the time left before the next data event is due and against the caller's
// signal. A body built without the fetch signal (a proxy's, a test's) is bounded all the same.
async function readWithin(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  dueInMs: number | undefined,
  signal: AbortSignal | undefined,
): Promise<ReadableStreamReadResult<Uint8Array> | ReadStop> {
  if (dueInMs === undefined && signal === undefined) return reader.read();
  if (signal?.aborted === true) return ABORTED_MARKER;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const stop = new Promise<ReadStop>((resolveStop) => {
    if (dueInMs !== undefined) {
      timer = setTimeout(() => {
        resolveStop(IDLE_TIMEOUT_MARKER);
      }, dueInMs);
    }
    if (signal !== undefined) {
      onAbort = (): void => {
        resolveStop(ABORTED_MARKER);
      };
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
  try {
    return await Promise.race([reader.read(), stop]);
  } finally {
    clearTimeout(timer);
    if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
  }
}

function abortReason(signal: AbortSignal | undefined): Error {
  const reason: unknown = signal?.reason;
  return reason instanceof Error ? reason : new DOMException("The read was aborted", "AbortError");
}

// One read of the stream, or the error that ended the wait. The reader is CANCELLED first: that
// settles the pending read and releases the underlying body, so a stalled provider stream can never
// leak its fetch body past the throw.
async function nextRead(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleTimeoutMs: number | undefined,
  deadline: DataDeadline | undefined,
  signal: AbortSignal | undefined,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  const read = await readWithin(reader, deadline?.dueInMs(), signal);
  if (read !== IDLE_TIMEOUT_MARKER && read !== ABORTED_MARKER) return read;
  void reader.cancel().catch(() => undefined);
  throw read === ABORTED_MARKER ? abortReason(signal) : new SseIdleTimeoutError(idleTimeoutMs ?? 0);
}

// The data payloads of complete SSE lines, up to `data: [DONE]`, which sets `ended.done`.
//
// `complete` marks lines the provider terminated with a newline. A complete line that is not JSON is
// a fault of that one answer (GatewayResponseBodyValidationError, retried by attempt count and never
// as a transport cut). The unterminated remainder at the end of the body can be a connection cut mid-frame,
// so its SyntaxError stays a plain transport-class fault.
function* dataPayloads(
  lines: readonly string[],
  ended: { done: boolean },
  onDone?: () => void,
  complete = true,
): Generator {
  for (const line of lines) {
    const result = parseSseLineOf(line, complete);
    if (result.kind === "done") {
      ended.done = true;
      onDone?.();
      return;
    }
    if (result.kind === "value") yield result.value;
  }
}

function dataDeadlineFor(idleTimeoutMs: number | undefined): DataDeadline | undefined {
  return idleTimeoutMs === undefined ? undefined : dataDeadline(idleTimeoutMs);
}

// The payloads of one SSE read, up to `data: [DONE]` or the end of the body. Incomplete lines are
// buffered across reads, cumulative bytes are capped exactly like readJsonCapped, and the wait for
// each data event is bounded. readSseStream owns the reader and releases it.
async function* ssePayloads(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  maxBytes: number,
  idleTimeoutMs: number | undefined,
  signal: AbortSignal | undefined,
  onDone?: () => void,
): AsyncGenerator {
  const decoder = new TextDecoder();
  const deadline = dataDeadlineFor(idleTimeoutMs);
  const ended = { done: false };
  let buffer = "";
  let total = 0;
  // Same loop shape as readJsonCapped: `done` drives the loop condition itself.
  let done = false;
  while (!done) {
    const read = await nextRead(reader, idleTimeoutMs, deadline, signal);
    done = read.done;
    const value = read.value;
    if (value === undefined) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new GatewayResponseBodyValidationError("size-exceeded");
    }
    buffer += decoder.decode(value, { stream: true });
    const { lines, rest } = splitSseBuffer(buffer);
    buffer = rest;
    for (const payload of dataPayloads(lines, ended, onDone)) {
      yield payload;
      deadline?.restart();
    }
    if (ended.done) return;
  }
  yield* dataPayloads([buffer + decoder.decode()], ended, onDone, false);
}

// Reads a Server-Sent-Events response as a stream of parsed JSON `data:` payloads. Incomplete lines
// are buffered across reads; `data: [DONE]` terminates; cumulative bytes are capped exactly like
// readJsonCapped. A null body yields nothing. `idleTimeoutMs` bounds the wait for each data event;
// `signal` ends the read the moment it aborts, with its reason.
export async function* readSseStream(
  response: Response,
  maxBytes: number = MAX_RESPONSE_BYTES,
  idleTimeoutMs?: number,
  signal?: AbortSignal,
  onDone?: () => void,
): AsyncGenerator {
  if (response.body === null) {
    return;
  }
  const reader = response.body.getReader();
  try {
    yield* ssePayloads(reader, maxBytes, idleTimeoutMs, signal, onDone);
  } finally {
    // Every exit releases the body: the end of the stream, a failure, and a consumer that stops
    // early. A throw in the consumer's loop body closes this generator through return(), which
    // runs this block and nothing else (PR #3452 review). Cancelling a finished reader is a no-op.
    void reader.cancel().catch(() => undefined);
  }
}
