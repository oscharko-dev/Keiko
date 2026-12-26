import {
  GITHUB_REST_API_VERSION,
  GitHubConnectionCustodyError,
  GitHubConnectionStorageError,
  githubConnectionEndpoints,
  isSafeConnectorToken,
  verifyGitHubConnection,
  type GitHubConnectionProbe,
  type GitHubProbeResult,
  type GitHubTargetAdmission,
  type GitHubVerifiedCandidate,
} from "@oscharko-dev/keiko-connectors";
import {
  GITHUB_MERGE_READINESS_QUERY,
  GITHUB_BRANCH_DELETION_QUERY,
  GITHUB_JOB_LOG_TIMEOUT_MS,
  GITHUB_REVIEW_THREADS_QUERY,
  githubReviewThreadAnchorOperation,
  gitHubReviewWriteWire,
  type GitHubHttpReadResult,
  type GitHubOperationRequest,
  type GitHubReviewWriteRequest,
  type GitHubReviewWriteResult,
} from "@oscharko-dev/keiko-connectors/github-provider";
import {
  ACTIVITY_LOG_UNKNOWN_CORRELATION_ID,
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { GIT_DELIVERY_JOURNEY_QUERY } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import {
  GatewayResponseBodyValidationError,
  OutboundHttpEgressError,
  readBytesCapped,
  type GatewayFetchOptions,
  type OutboundHttpEgressConfig,
} from "@oscharko-dev/keiko-model-gateway/internal/http";
import {
  createSecretSpellingStreamRedactor,
  SecretSpellingOverflowError,
  UnsupportedSecretSpellingError,
} from "@oscharko-dev/keiko-security";
import {
  admitConnectorVerification,
  connectorEgressPolicy,
  fetchGovernedConnector,
  isConnectorTlsFailure,
  type ConnectorAddressClass,
} from "./connectorEgress.js";
import { readBodyBounded } from "./boundedResponseBody.js";
import {
  followGitHubJobLogRedirect,
  GITHUB_JOB_LOG_PATH,
  recordJobLogRouteRefused,
  recordJobLogWithoutRedirect,
} from "./githubJobLog.js";

const VERIFY_MAX_BYTES = 65_536;
const RESPONSE_HEADERS = [
  "github-authentication-token-expiration",
  "retry-after",
  "x-accepted-github-permissions",
  "x-github-sso",
  "x-oauth-scopes",
  "x-ratelimit-remaining",
  "x-ratelimit-reset",
] as const;

const GITHUB_WRITE_DISPATCH = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "github.transport.write",
  category: "http",
  owner: "keiko-connector-runtime",
  emitter: "githubHttpProbe.recordGitHubWriteDispatch",
  fields: {
    phase: { type: "string", dataClass: "closed-enum", required: true, values: ["dispatch"] },
  },
  causal: "correlation",
  lifecycle: "start",
  analyzerProjection: "timeline",
  failureClasses: ["github-transport"],
  proofIds: ["github.transport.write.body-free"],
  releaseImpact: "minor",
});

const GITHUB_TRANSPORT_FAILURE = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "github.transport.failed",
  category: "http",
  owner: "keiko-connector-runtime",
  emitter: "githubHttpProbe.recordGitHubTransportFailure",
  fields: {
    phase: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["read", "verify", "write"],
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "invalid-or-expired-token",
        "target-refused",
        "tls-untrusted",
        "unreachable",
        "credential-in-body",
      ],
    },
    timedOut: { type: "boolean", dataClass: "closed-enum", required: false },
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["github-transport"],
  proofIds: ["github.transport.failed.body-free"],
  releaseImpact: "minor",
});

type TransportPhase = (typeof GITHUB_TRANSPORT_FAILURE.fields.phase.values)[number];
type TransportFailure = (typeof GITHUB_TRANSPORT_FAILURE.fields.reason.values)[number];

export interface GitHubGatewayHttpOptions {
  readonly resolveToken: () => string | undefined;
  readonly gatewayLog: () => GatewayFetchOptions["log"];
  readonly egress?: OutboundHttpEgressConfig;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly correlationId?: string;
}

interface GitHubGatewayVerificationOptions extends GitHubGatewayHttpOptions {
  readonly baseUrl: string;
  readonly expectedAddressClass?: GitHubTargetAdmission["addressClass"] | undefined;
}

export type { GitHubTargetAdmission } from "@oscharko-dev/keiko-connectors";

interface GitHubWireRequest {
  readonly url: string;
  readonly method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  readonly accept: "json" | "diff" | "log";
  readonly sendCredential: boolean;
  readonly maxResponseBytes: number;
  readonly body?: string;
  readonly write?: true;
}

class InvalidGitHubToken extends Error {}
class GitHubCredentialInBody extends Error {}

function probeHeaders(response: Response): Headers {
  const headers = new Headers();
  for (const name of RESPONSE_HEADERS) {
    const value = response.headers.get(name);
    if (value !== null && value.length <= 2048) headers.set(name, value);
  }
  return headers;
}

function preferredHeaders(request: GitHubWireRequest): Headers {
  const headers = new Headers({
    Accept:
      request.accept === "diff" ? "application/vnd.github.diff" : "application/vnd.github+json",
    "User-Agent": "Keiko-GitHub-Connector",
    "X-GitHub-Api-Version": GITHUB_REST_API_VERSION,
  });
  if (request.body !== undefined) headers.set("Content-Type", "application/json");
  return headers;
}

function reflectedCredential(text: string, headers: Headers, token: string | undefined): boolean {
  if (token === undefined) return false;
  const floor = createSecretSpellingStreamRedactor([token]);
  try {
    floor.push(text);
    for (const value of headers.values()) floor.push(`\n${value}`);
    floor.finish();
    return floor.redactedCount() > 0;
  } catch (error) {
    if (
      error instanceof SecretSpellingOverflowError ||
      error instanceof UnsupportedSecretSpellingError
    )
      return true;
    throw error;
  }
}

function outboundCredential(request: GitHubWireRequest, token: string): boolean {
  const url = new URL(request.url);
  // Search phrases and branch names are request data just like a comment body.
  const parts = [url.pathname, ...url.searchParams.values()];
  if (request.write === true && request.body !== undefined) parts.push(request.body);
  return parts.some((value) => reflectedCredential(value, new Headers(), token));
}

function parseProbeBody(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

async function dispatch(
  options: GitHubGatewayHttpOptions,
  target: GitHubTargetAdmission,
  request: GitHubWireRequest,
  signal: AbortSignal,
  headersPrepared?: () => void,
): Promise<{ response: Response; token: string | undefined }> {
  let token: string | undefined;
  const response = await fetchGovernedConnector(request.url, {
    method: request.method,
    prepareHeaders: () => {
      const headers = preferredHeaders(request);
      if (request.sendCredential) {
        token = options.resolveToken();
        if (token === undefined) throw new GitHubConnectionCustodyError("changed");
        if (!isSafeConnectorToken(token)) throw new InvalidGitHubToken();
        if (outboundCredential(request, token)) throw new GitHubCredentialInBody();
        headers.set("Authorization", `Bearer ${token}`);
      }
      if (request.write === true) recordGitHubWriteDispatch(options);
      headersPrepared?.();
      return headers;
    },
    ...(request.body === undefined ? {} : { body: request.body }),
    ...(request.body !== undefined || request.write === true ? { singleAttempt: true } : {}),
    signal,
    egress: connectorEgressPolicy(options.egress, target.addressClass),
    maxResponseBytes: request.maxResponseBytes + 65_536,
    log: options.gatewayLog(),
    correlationId: options.correlationId,
    fetchImpl: options.fetchImpl,
  });
  return { response, token };
}

async function probeResponse(
  response: Response,
  token: string | undefined,
): Promise<GitHubProbeResult> {
  const headers = probeHeaders(response);
  const text = await readBytesCapped(response, VERIFY_MAX_BYTES).then(
    (bytes) => new TextDecoder().decode(bytes),
    (error: unknown) => {
      if (error instanceof GatewayResponseBodyValidationError) return "";
      throw error;
    },
  );
  if (reflectedCredential(text, headers, token))
    return { kind: "transport-failure", reason: "credential-reflected" };
  return { kind: "response", status: response.status, headers, body: parseProbeBody(text) };
}

function gatewayProbe(
  options: GitHubGatewayVerificationOptions,
  target: GitHubTargetAdmission,
  signal: AbortSignal,
): GitHubConnectionProbe {
  return async (resource, authenticated = false): Promise<GitHubProbeResult> => {
    const { response, token } = await dispatch(
      options,
      target,
      {
        url: `${target.endpoints.restUrl}/${resource}`,
        method: "GET",
        accept: "json",
        sendCredential: resource === "user" || authenticated,
        maxResponseBytes: VERIFY_MAX_BYTES,
      },
      signal,
    );
    return probeResponse(response, token);
  };
}

const READ_MAX_BYTES = 1_000_000;

function graphWire(
  request: Exclude<GitHubOperationRequest, { kind: "rest" }>,
  target: GitHubTargetAdmission,
): GitHubWireRequest | undefined {
  const anchor = githubReviewThreadAnchorOperation;
  if (request.kind === "review-thread-anchors" && request.contractDigest !== anchor.contractDigest)
    return undefined;
  const query = {
    "review-threads": GITHUB_REVIEW_THREADS_QUERY,
    "review-thread-anchors": anchor.document,
    "merge-readiness": GITHUB_MERGE_READINESS_QUERY,
    "delivery-journey": GIT_DELIVERY_JOURNEY_QUERY,
    "branch-deletion": GITHUB_BRANCH_DELETION_QUERY,
  }[request.kind];
  return {
    url: target.endpoints.graphqlUrl,
    method: "POST",
    accept: "json",
    sendCredential: true,
    maxResponseBytes: READ_MAX_BYTES,
    body: JSON.stringify({ query, variables: request.variables }),
  };
}

/** The log route answers with a redirect or a refusal, never with the log itself. */
function responseBound(accept: GitHubWireRequest["accept"]): number {
  return accept === "log" ? VERIFY_MAX_BYTES : READ_MAX_BYTES;
}

/** A job's log route takes no query and no body; anything else is not the log route. */
function jobLogRouteValid(request: Extract<GitHubOperationRequest, { kind: "rest" }>): boolean {
  return (
    GITHUB_JOB_LOG_PATH.test(request.path) && request.body === undefined && request.query.size === 0
  );
}

/** An absolute API path without a second slash, query, fragment or backslash; a log route as above. */
function restPathAdmitted(request: Extract<GitHubOperationRequest, { kind: "rest" }>): boolean {
  if (request.accept === "log" && !jobLogRouteValid(request)) return false;
  return (
    request.path.startsWith("/") && !request.path.startsWith("//") && !/[?#\\]/u.test(request.path)
  );
}

function operationWire(
  request: GitHubOperationRequest,
  target: GitHubTargetAdmission,
): GitHubWireRequest | undefined {
  if (request.kind !== "rest") return graphWire(request, target);
  if (!restPathAdmitted(request)) return undefined;
  const root = new URL(target.endpoints.restUrl);
  const url = new URL(`${target.endpoints.restUrl}${request.path}`);
  if (
    url.origin !== root.origin ||
    url.pathname !== `${root.pathname.replace(/\/$/u, "")}${request.path}`
  )
    return undefined;
  url.search = request.query.toString();
  return {
    url: url.toString(),
    method: request.body === undefined ? "GET" : "POST",
    accept: request.accept,
    sendCredential: true,
    maxResponseBytes: responseBound(request.accept),
    ...(request.body === undefined ? {} : { body: request.body }),
  };
}

function compatibleAddressClass(
  value: unknown,
  deployment: GitHubTargetAdmission["endpoints"]["deployment"],
): value is GitHubTargetAdmission["addressClass"] {
  return value === "public" || (value === "private" && deployment === "enterprise-server");
}

function targetCurrent(target: GitHubTargetAdmission): boolean {
  const canonical = githubConnectionEndpoints(target.endpoints.webUrl);
  return (
    canonical?.restUrl === target.endpoints.restUrl &&
    canonical.graphqlUrl === target.endpoints.graphqlUrl &&
    canonical.deployment === target.endpoints.deployment &&
    compatibleAddressClass(target.addressClass, canonical.deployment)
  );
}

function advertisesNext(headers: Headers): boolean {
  const link = headers.get("link");
  if (link === null || link.length > 16_384) return false;
  return link.split(",").some((entry) => {
    const tail = entry.indexOf(">");
    return (
      tail >= 0 &&
      entry
        .slice(tail + 1)
        .split(";")
        .map((parameter) => parameter.trim().toLowerCase())
        .includes('rel="next"')
    );
  });
}

async function readOperationResponse(
  response: Response,
  token: string | undefined,
  request: GitHubWireRequest,
): Promise<GitHubHttpReadResult> {
  const headers = probeHeaders(response);
  const more = advertisesNext(response.headers);
  const read = await readBodyBounded(response, request.maxResponseBytes).catch((error: unknown) => {
    if (error instanceof GatewayResponseBodyValidationError) return undefined;
    throw error;
  });
  if (read === undefined)
    return {
      kind: "response",
      status: response.status,
      headers,
      body: undefined,
      more,
      truncated: true,
    };
  if (reflectedCredential(read.bodyText, headers, token))
    return { kind: "transport-failure", reason: "credential-reflected" };
  const body =
    request.accept === "diff" && response.ok ? read.bodyText : parseProbeBody(read.bodyText);
  return {
    kind: "response",
    status: response.status,
    headers,
    body,
    more,
    truncated: read.truncated,
    // The wire check above cannot see what a projection decodes later. The projection asks through
    // this closure, so the credential never leaves the transport.
    exposesCredential: (text) => reflectedCredential(text, new Headers(), token),
  };
}

/** Issue only an operation prepared by the scoped provider or the human repository picker. */
export async function requestGatewayGitHubRead(
  options: GitHubGatewayHttpOptions,
  target: GitHubTargetAdmission,
  operation: GitHubOperationRequest,
): Promise<GitHubHttpReadResult> {
  if (!targetCurrent(target)) return { kind: "transport-failure", reason: "target-refused" };
  const request = operationWire(operation, target);
  if (request === undefined) return { kind: "transport-failure", reason: "target-refused" };
  return requestGitHubOperation(options, target, request, "read");
}

/**
 * Two hops and a log of up to 16 MiB: the log read gets twice an ordinary read's time. The
 * failed-check explanation declares its own deadline from this bound, so its log reads end inside it.
 */
const JOB_LOG_TIMEOUT_MS = GITHUB_JOB_LOG_TIMEOUT_MS;

interface JobLogFirstHop {
  readonly response: Response;
  readonly token: string | undefined;
  readonly signal: AbortSignal;
}

/**
 * Answers a failed job's log read: GitHub's log route redirects once to the log storage, which is
 * read without the credential (owner decision 2026-12-08). A refusal is read like any other.
 */
async function jobLogAnswer(
  options: GitHubGatewayHttpOptions,
  target: GitHubTargetAdmission,
  request: GitHubWireRequest,
  { response, token, signal }: JobLogFirstHop,
): Promise<GitHubHttpReadResult> {
  const redirected = response.status >= 300 && response.status < 400;
  if (!redirected && !response.ok) {
    recordJobLogRouteRefused(options, response.status);
    return readOperationResponse(response, token, request);
  }
  const location = response.headers.get("location");
  await response.body?.cancel().catch(() => undefined);
  if (!redirected) {
    recordJobLogWithoutRedirect(options);
    return { kind: "response", status: response.status, headers: new Headers(), body: undefined };
  }
  return followGitHubJobLogRedirect({
    location,
    apiHost: new URL(target.endpoints.restUrl).hostname,
    deployment: target.endpoints.deployment,
    addressClass: target.addressClass,
    egress: options.egress,
    gatewayLog: options.gatewayLog,
    fetchImpl: options.fetchImpl,
    correlationId: options.correlationId,
    signal,
    callerSignal: options.signal,
    reflects: (text) => reflectedCredential(text, new Headers(), token),
  });
}

function operationTimeoutMs(request: GitHubWireRequest): number {
  return request.accept === "log" ? JOB_LOG_TIMEOUT_MS : 30_000;
}

function operationAnswer(
  options: GitHubGatewayHttpOptions,
  target: GitHubTargetAdmission,
  request: GitHubWireRequest,
  first: JobLogFirstHop,
): Promise<GitHubHttpReadResult> {
  return request.accept === "log"
    ? jobLogAnswer(options, target, request, first)
    : readOperationResponse(first.response, first.token, request);
}

/** Sends only a typed review operation prepared by the provider after confirmation. */
export function requestGatewayGitHubWrite(
  options: GitHubGatewayHttpOptions,
  target: GitHubTargetAdmission,
  operation: GitHubReviewWriteRequest,
): Promise<GitHubReviewWriteResult> {
  const native = gitHubReviewWriteWire(operation);
  if (!targetCurrent(target) || native === undefined)
    return Promise.resolve({
      kind: "transport-failure",
      reason: "target-refused",
      notDispatched: true,
    });
  return requestGitHubOperation(
    options,
    target,
    {
      url:
        native.graphql === true
          ? target.endpoints.graphqlUrl
          : `${target.endpoints.restUrl}${native.path}`,
      method: native.method,
      accept: "json",
      sendCredential: true,
      maxResponseBytes: READ_MAX_BYTES,
      ...(native.body === undefined ? {} : { body: native.body }),
      write: true,
    },
    "write",
  );
}

const REPOSITORY_ROUTE = /^\/repositories\/\d+\/([^?]+)/u;
/** Route families whose collection is their second segment, such as `actions/runs`. */
const ROUTE_FAMILIES: ReadonlySet<string | undefined> = new Set(["actions", "git", "rules"]);
/** The one route below a collection that names no item: it renders a preview. */
const RELEASE_NOTES_ROUTE = "releases/generate-notes";
/** A commit list and a directory name their starting ref only in the query. */
const NAMED_REF_QUERY = /[?&](?:ref|sha)=[^&]/u;

/**
 * Whether a repository route names one item that could be missing: a segment below its collection,
 * or a ref in the query. A plain list or a creation names none.
 */
function namesRepositoryItem(route: string): boolean {
  const path = REPOSITORY_ROUTE.exec(route)?.[1];
  if (path === undefined || path === RELEASE_NOTES_ROUTE) return false;
  const segments = path.split("/").filter((segment) => segment !== "");
  const collection = ROUTE_FAMILIES.has(segments[0]) ? 2 : 1;
  return segments.length > collection || NAMED_REF_QUERY.test(route);
}

/**
 * Says whether the request named an item inside a repository. Every GitHub read and write passes
 * here, the last place that knows the path: only then can a 404 be about something other than the
 * repository.
 */
function withRequestedTarget(
  result: GitHubHttpReadResult,
  target: GitHubTargetAdmission,
  request: GitHubWireRequest,
): GitHubHttpReadResult {
  const { restUrl } = target.endpoints;
  return result.kind === "response" &&
    request.url.startsWith(restUrl) &&
    namesRepositoryItem(request.url.slice(restUrl.length))
    ? { ...result, insideRepository: true }
    : result;
}

function requestGitHubOperation(
  options: GitHubGatewayHttpOptions,
  target: GitHubTargetAdmission,
  request: GitHubWireRequest,
  phase: "read",
): Promise<GitHubHttpReadResult>;
function requestGitHubOperation(
  options: GitHubGatewayHttpOptions,
  target: GitHubTargetAdmission,
  request: GitHubWireRequest,
  phase: "write",
): Promise<GitHubReviewWriteResult>;
async function requestGitHubOperation(
  options: GitHubGatewayHttpOptions,
  target: GitHubTargetAdmission,
  request: GitHubWireRequest,
  phase: "read" | "write",
): Promise<GitHubReviewWriteResult> {
  const timeout = AbortSignal.timeout(operationTimeoutMs(request));
  const signal =
    options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
  const dispatchState = { mayHaveDispatched: false };
  try {
    const { response, token } = await dispatch(options, target, request, signal, () => {
      dispatchState.mayHaveDispatched = true;
    });
    const result = await operationAnswer(options, target, request, { response, token, signal });
    signal.throwIfAborted();
    return withRequestedTarget(result, target, request);
  } catch (error) {
    const notDispatched = phase === "write" && !dispatchState.mayHaveDispatched;
    if (notDispatched && options.signal?.aborted === true)
      return { kind: "cancelled", notDispatched: true };
    if (timeout.aborted && options.signal?.aborted !== true)
      return recordGitHubOperationTimeout(options, phase, notDispatched);
    return recordGitHubOperationFailure(options, error, phase, notDispatched);
  }
}

function recordGitHubOperationTimeout(
  options: GitHubGatewayHttpOptions,
  phase: "read" | "write",
  notDispatched: boolean,
): GitHubHttpReadResult {
  recordGitHubTransportFailure(options, phase, "unreachable", true);
  return {
    kind: "transport-failure",
    reason: "unreachable",
    timedOut: true,
    ...(notDispatched ? { notDispatched: true } : {}),
  };
}

function recordGitHubOperationFailure(
  options: GitHubGatewayHttpOptions,
  error: unknown,
  phase: "read" | "write",
  notDispatched: boolean,
): GitHubReviewWriteResult {
  options.signal?.throwIfAborted();
  const evidence = notDispatched ? { notDispatched: true as const } : {};
  if (error instanceof GitHubConnectionCustodyError) {
    if (error.code === "changed" || error.code === "authorization-changed")
      return { kind: "stale-connection", ...evidence };
    throw error;
  }
  if (error instanceof GitHubConnectionStorageError) {
    if (notDispatched) return { kind: "storage-unavailable", error, notDispatched: true };
    throw error;
  }
  const reason = gatewayFailureReason(error);
  recordGitHubTransportFailure(options, phase, reason);
  if (reason === "credential-in-body")
    return { kind: "transport-failure", reason: "credential-reflected", ...evidence };
  if (reason === "invalid-or-expired-token")
    return { kind: "response", status: 401, headers: new Headers(), body: undefined, ...evidence };
  return { kind: "transport-failure", reason, ...evidence };
}

function gatewayFailureReason(error: unknown): TransportFailure {
  if (error instanceof InvalidGitHubToken) return "invalid-or-expired-token";
  if (error instanceof GitHubCredentialInBody) return "credential-in-body";
  if (error instanceof OutboundHttpEgressError && error.code === "PROXY_BLOCKED_BY_POLICY")
    return "target-refused";
  return isConnectorTlsFailure(error) ? "tls-untrusted" : "unreachable";
}

function recordGitHubTransportFailure(
  options: GitHubGatewayHttpOptions,
  phase: TransportPhase,
  reason: TransportFailure,
  timedOut = false,
): void {
  options.gatewayLog().write(
    activityLogEvent(
      GITHUB_TRANSPORT_FAILURE,
      {
        level: "warn",
        correlationId: options.correlationId ?? ACTIVITY_LOG_UNKNOWN_CORRELATION_ID,
      },
      { phase, reason, ...(timedOut ? { timedOut: true } : {}) },
    ),
  );
}

function recordGitHubWriteDispatch(options: GitHubGatewayHttpOptions): void {
  options.gatewayLog().write(
    activityLogEvent(
      GITHUB_WRITE_DISPATCH,
      {
        correlationId: options.correlationId ?? ACTIVITY_LOG_UNKNOWN_CORRELATION_ID,
        level: "info",
      },
      { phase: "dispatch" },
    ),
  );
}

function verificationTarget(
  endpoints: GitHubTargetAdmission["endpoints"],
  expectedAddressClass: GitHubGatewayVerificationOptions["expectedAddressClass"],
  signal: AbortSignal,
): Promise<GitHubTargetAdmission | undefined> {
  return admitConnectorVerification({ endpoints }, endpoints.restUrl, signal, {
    fixed: endpoints.deployment === "enterprise-server" ? undefined : "public",
    expected: expectedAddressClass,
    accepts: (value: ConnectorAddressClass): value is GitHubTargetAdmission["addressClass"] =>
      compatibleAddressClass(value, endpoints.deployment),
  });
}

/** Verify one operator-provided connection. Its address class remains fixed across both probes. */
export async function verifyGatewayGitHubConnection(
  options: GitHubGatewayVerificationOptions,
): Promise<GitHubVerifiedCandidate> {
  const endpoints = githubConnectionEndpoints(options.baseUrl);
  if (endpoints === undefined) return { status: "failed", reason: "target-refused" };
  const timeout = AbortSignal.timeout(30_000);
  const signal =
    options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
  try {
    const target = await verificationTarget(endpoints, options.expectedAddressClass, signal);
    if (target === undefined) return { status: "failed", reason: "target-refused" };
    const verification = await verifyGitHubConnection(
      endpoints,
      gatewayProbe(options, target, signal),
    );
    options.signal?.throwIfAborted();
    return verification.status === "verified" ? { ...verification, target } : verification;
  } catch (error) {
    options.signal?.throwIfAborted();
    return recordGatewayVerificationFailure(options, error);
  }
}

function recordGatewayVerificationFailure(
  options: GitHubGatewayVerificationOptions,
  error: unknown,
): GitHubVerifiedCandidate {
  if (
    error instanceof GitHubConnectionCustodyError ||
    error instanceof GitHubConnectionStorageError
  )
    throw error;
  const reason = gatewayFailureReason(error);
  recordGitHubTransportFailure(options, "verify", reason);
  return {
    status: "failed",
    reason: reason === "credential-in-body" ? "credential-reflected" : reason,
  };
}
