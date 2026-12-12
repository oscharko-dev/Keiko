import type { GitHubHttpReadResult } from "@oscharko-dev/keiko-connectors/github-provider";
import type { ConnectorAddressClass, GitHubTargetAdmission } from "@oscharko-dev/keiko-connectors";
import {
  ACTIVITY_LOG_UNKNOWN_CORRELATION_ID,
  activityLogEvent,
  defineActivityLogOperation,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  GatewayResponseBodyValidationError,
  type GatewayFetchOptions,
  type OutboundHttpEgressConfig,
} from "@oscharko-dev/keiko-model-gateway/internal/http";
import { readBodyTail } from "./boundedResponseBody.js";
import { connectorEgressPolicy, fetchGovernedConnector } from "./connectorEgress.js";

/** A failed job's log route, addressed by the repository's and the job's immutable IDs. */
export const GITHUB_JOB_LOG_PATH =
  /^\/repositories\/[1-9]\d{0,15}\/actions\/jobs\/[1-9]\d{0,15}\/logs$/u;
/** Reading a job's log stops past this size; a log this long is reported, not excerpted. */
export const GITHUB_JOB_LOG_LIMIT_BYTES = 16 * 1024 * 1024;
/** The end of the log kept for the excerpt: where a failed step reports what went wrong. */
export const GITHUB_JOB_LOG_TAIL_BYTES = 64 * 1024;
const LOCATION_MAX_LENGTH = 8_192;
// GitHub.com and GHE.com serve job logs from these storage hosts and from no other. An Enterprise
// Server keeps its logs in storage its operator chose, so there any HTTPS host is read that the
// connection's egress policy admits, and it is recorded as "other".
const GITHUB_STORAGE_SUFFIXES = [".blob.core.windows.net", ".actions.githubusercontent.com"];

const OUTCOMES = [
  "read",
  "no-redirect",
  "redirect-refused",
  "storage-refused",
  "encoding-refused",
  "too-large",
  "credential-reflected",
  "unreachable",
  "cancelled",
  "route-refused",
] as const;
type JobLogOutcome = (typeof OUTCOMES)[number];

const GITHUB_CHECK_LOG = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "github.check-log.read",
  category: "http",
  owner: "keiko-connector-runtime",
  emitter: "githubJobLog.recordCheckLog",
  fields: {
    outcome: { type: "string", dataClass: "closed-enum", required: true, values: OUTCOMES },
    storage: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["github-storage", "other"],
    },
    bytes: { type: "integer", dataClass: "count", required: false },
    status: { type: "integer", dataClass: "count", required: false },
    tailBytes: { type: "integer", dataClass: "count", required: false },
  },
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["github-transport"],
  proofIds: ["github.check-log.read.body-free"],
  releaseImpact: "minor",
});

/** What the second hop needs from the connection's transport; never the credential itself. */
export interface GitHubJobLogHop {
  readonly location: string | null;
  /** The host of the API that answered with the redirect, to tell GitHub's own storage apart. */
  readonly apiHost: string;
  readonly deployment: GitHubTargetAdmission["endpoints"]["deployment"];
  readonly addressClass: ConnectorAddressClass;
  readonly egress?: OutboundHttpEgressConfig | undefined;
  readonly gatewayLog: () => NonNullable<GatewayFetchOptions["log"]>;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly correlationId?: string | undefined;
  readonly signal: AbortSignal;
  /** The caller's own signal, alone: when it aborted, the person stopped, the network did not fail. */
  readonly callerSignal?: AbortSignal | undefined;
  /** The transport's own test for text that spells the connection's credential. */
  readonly reflects: (text: string) => boolean;
}

interface CheckLogFacts {
  readonly storage?: "github-storage" | "other";
  readonly bytes?: number;
  readonly status?: number;
  readonly tailBytes?: number;
}

function recordCheckLog(
  hop: Pick<GitHubJobLogHop, "gatewayLog" | "correlationId">,
  outcome: JobLogOutcome,
  facts: CheckLogFacts = {},
  errorKind?: ActivityLogErrorKind,
): void {
  hop.gatewayLog().write(
    activityLogEvent(
      GITHUB_CHECK_LOG,
      {
        level: outcome === "read" || outcome === "cancelled" ? "info" : "warn",
        correlationId: hop.correlationId ?? ACTIVITY_LOG_UNKNOWN_CORRELATION_ID,
        ...(errorKind === undefined ? {} : { errorKind }),
      },
      { outcome, ...facts },
    ),
  );
}

/** The closed failure kind of a storage refusal, by the status the storage answered with. */
function storageRefusalKind(status: number): ActivityLogErrorKind {
  if (status === 401 || status === 403) return "permission-denied";
  if (status === 429) return "rate-limited";
  return status === 404 || status === 410 || status >= 500 ? "unavailable" : "read-failed";
}

/** Records GitHub's own refusal of the log route, by its status only. */
export function recordJobLogRouteRefused(
  hop: Pick<GitHubJobLogHop, "gatewayLog" | "correlationId">,
  status: number,
): void {
  recordCheckLog(hop, "route-refused", { status });
}

/**
 * Records a storage hop that broke off. A person's Stop is a cancellation, not a network fault, so
 * a support analysis does not point at the customer's storage; the timeout alone stays unreachable.
 */
function recordBrokenHop(hop: GitHubJobLogHop, storage: "github-storage" | "other"): void {
  recordCheckLog(hop, hop.callerSignal?.aborted === true ? "cancelled" : "unreachable", {
    storage,
  });
}

/** Records that GitHub answered the log route without the redirect it documents. */
export function recordJobLogWithoutRedirect(
  hop: Pick<GitHubJobLogHop, "gatewayLog" | "correlationId">,
): void {
  recordCheckLog(hop, "no-redirect");
}

/**
 * The storage address GitHub redirected to: absolute HTTPS, no user information, a host name and a
 * bounded length. Anything else is refused before any request leaves Keiko.
 */
function storageUrl(location: string | null): URL | undefined {
  if (location === null || location.length > LOCATION_MAX_LENGTH) return undefined;
  const url = URL.parse(location);
  if (url?.protocol !== "https:" || url.username !== "" || url.password !== "") return undefined;
  return url.hostname === "" ? undefined : url;
}

function storageClass(url: URL, apiHost: string): "github-storage" | "other" {
  const host = url.hostname.toLowerCase();
  return host === apiHost.toLowerCase() ||
    GITHUB_STORAGE_SUFFIXES.some((suffix) => host.endsWith(suffix))
    ? "github-storage"
    : "other";
}

/** Decodes the kept end of a log from a character boundary and, when its head was cut, a line start. */
function decodeTail(tail: Uint8Array, headDropped: boolean): string {
  let start = 0;
  // UTF-8 continuation bytes (10xxxxxx) cannot start a character.
  while (
    headDropped &&
    start < 3 &&
    start < tail.byteLength &&
    ((tail[start] ?? 0) & 0xc0) === 0x80
  )
    start += 1;
  const text = new TextDecoder("utf-8", { fatal: false }).decode(tail.subarray(start));
  if (!headDropped) return text;
  const line = text.indexOf("\n");
  // A last line longer than the kept end has no earlier break: its end is kept, not dropped.
  return line < 0 || text.slice(line + 1).trim() === "" ? text : text.slice(line + 1);
}

function unavailable(truncated: boolean): GitHubHttpReadResult {
  return { kind: "response", status: 200, headers: new Headers(), body: undefined, truncated };
}

async function storageResponse(
  hop: GitHubJobLogHop,
  url: URL,
  storage: "github-storage" | "other",
): Promise<Response> {
  try {
    return await fetchGovernedConnector(url.toString(), {
      method: "GET",
      // The signed address carries the access. No GitHub credential and no GitHub header goes there.
      prepareHeaders: () => new Headers({ Accept: "text/plain", "Accept-Encoding": "identity" }),
      signal: hop.signal,
      egress: connectorEgressPolicy(hop.egress, hop.addressClass),
      maxResponseBytes: GITHUB_JOB_LOG_LIMIT_BYTES + 65_536,
      log: hop.gatewayLog(),
      correlationId: hop.correlationId,
      fetchImpl: hop.fetchImpl,
    });
  } catch (error) {
    // Unreachable, refused by the egress policy, stopped or out of time: the outcome is recorded
    // here and the transport keeps classifying the error, so the refusal keeps its own reason.
    recordBrokenHop(hop, storage);
    throw error;
  }
}

async function readStoredLog(
  hop: GitHubJobLogHop,
  response: Response,
  storage: "github-storage" | "other",
): Promise<GitHubHttpReadResult> {
  const read = await readBodyTail(
    response,
    GITHUB_JOB_LOG_LIMIT_BYTES,
    GITHUB_JOB_LOG_TAIL_BYTES,
  ).catch((error: unknown) => {
    if (error instanceof GatewayResponseBodyValidationError && error.validation === "size-exceeded")
      return undefined;
    // The storage's answer broke off before its end; the transport classifies the error.
    recordBrokenHop(hop, storage);
    throw error;
  });
  if (read === undefined || read.overLimit) {
    recordCheckLog(hop, "too-large", {
      storage,
      ...(read === undefined ? {} : { bytes: read.bodyBytes }),
    });
    return unavailable(true);
  }
  const text = decodeTail(read.tail, read.headDropped);
  if (hop.reflects(text)) {
    recordCheckLog(hop, "credential-reflected", { storage, bytes: read.bodyBytes });
    return { kind: "transport-failure", reason: "credential-reflected" };
  }
  recordCheckLog(hop, "read", { storage, bytes: read.bodyBytes, tailBytes: read.tail.byteLength });
  return {
    kind: "response",
    status: 200,
    headers: new Headers(),
    // Keeping only the log's end is the design, not a lost answer, so the read is not "truncated".
    body: text,
    exposesCredential: hop.reflects,
  };
}

/**
 * The storage address before anything leaves Keiko: it must not spell the credential, must be a
 * valid HTTPS address, and for a hosted connection must name GitHub's own log storage.
 */
function admittedStorage(
  hop: GitHubJobLogHop,
): { readonly url: URL; readonly storage: "github-storage" | "other" } | GitHubHttpReadResult {
  if (hop.location !== null && hop.reflects(hop.location)) {
    // The address would carry the credential to the storage host.
    recordCheckLog(hop, "credential-reflected");
    return { kind: "transport-failure", reason: "credential-reflected" };
  }
  const url = storageUrl(hop.location);
  if (url === undefined) {
    recordCheckLog(hop, "redirect-refused");
    return { kind: "transport-failure", reason: "target-refused" };
  }
  const storage = storageClass(url, hop.apiHost);
  if (storage === "other" && hop.deployment !== "enterprise-server") {
    recordCheckLog(hop, "redirect-refused", { storage });
    return { kind: "transport-failure", reason: "target-refused" };
  }
  return { url, storage };
}

/** A storage answer that is not the plain log: a refusal or a compressed body. */
async function refusedStorageAnswer(
  hop: GitHubJobLogHop,
  response: Response,
  storage: "github-storage" | "other",
): Promise<GitHubHttpReadResult | undefined> {
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    recordCheckLog(
      hop,
      "storage-refused",
      { storage, status: response.status },
      storageRefusalKind(response.status),
    );
    return unavailable(false);
  }
  const encoding = response.headers.get("content-encoding")?.trim().toLowerCase();
  if (encoding === undefined || encoding === "" || encoding === "identity") return undefined;
  // A compressed answer is not log text: it would be excerpted as bytes.
  await response.body?.cancel().catch(() => undefined);
  recordCheckLog(hop, "encoding-refused", { storage }, "read-failed");
  return unavailable(false);
}

/**
 * Follows GitHub's one redirect from a job's log route to its log storage (owner decision
 * 2026-12-08): HTTPS only, without the GitHub credential, through the connector's governed egress
 * for the connection's own address class, and never a second redirect. Only the log's end is kept.
 */
export async function followGitHubJobLogRedirect(
  hop: GitHubJobLogHop,
): Promise<GitHubHttpReadResult> {
  const admitted = admittedStorage(hop);
  if ("kind" in admitted) return admitted;
  const { url, storage } = admitted;
  const response = await storageResponse(hop, url, storage);
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    recordCheckLog(hop, "redirect-refused", { storage });
    return { kind: "transport-failure", reason: "target-refused" };
  }
  const refused = await refusedStorageAnswer(hop, response, storage);
  if (refused !== undefined) return refused;
  return readStoredLog(hop, response, storage);
}
