import { createHash, randomUUID } from "node:crypto";

import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import { causeChain, keikoStackFrames } from "@oscharko-dev/keiko-activity-log";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  gatewayFetch,
  GatewayResponseBodyValidationError,
  readBytesCapped,
  type GatewayFetchOptions,
  type OutboundHttpEgressConfig,
} from "@oscharko-dev/keiko-model-gateway/internal/http";
import { redactSecretLiterals } from "@oscharko-dev/keiko-security";
import { CODING_RUN_PAUSE_HOLD_MAX_MS } from "./codingRunPauseHold.js";

/**
 * The search integration the original `websearch` (T15) reaches in a native run (#3903 AC3, #3907
 * AC10, PR #4064 review 4372361272).
 *
 * The pinned runtime calls the selected provider of its websearch service. Keiko's generated plugin
 * registers its own provider, `keiko`, as that default, so the original tool, its permission ask
 * and its result formatting stay OpenCode's while the search itself runs here, in the server:
 * - only when the operator admitted an integration (`KEIKO_CODING_WEBSEARCH_ENDPOINT`, an Exa-style
 *   MCP endpoint, https or a loopback http service; an optional `KEIKO_CODING_WEBSEARCH_API_KEY`
 *   that never reaches the runtime). Without one the policy keeps its honest refusal;
 * - only for a query the run's native policy has just allowed for that very run (`grant`, one use,
 *   two minutes): the provider cannot search anything the policy did not see;
 * - through the gateway's outbound transport with the deployment's proxy and CA settings, one POST
 *   to the configured host only, no redirect, bounded time, bytes and results.
 * The model reads only titles, URLs, dates and bounded text of the results; the activity log only
 * the outcome, counts, sizes and duration, never the query, a result or the endpoint. The provider
 * receives the key in its query string and can echo it in any result field; the answer loses every
 * occurrence, as sent, percent-encoded or form-encoded, before a field is read (PR #4064 review), so
 * the key reaches neither the runtime nor the model.
 */

export interface NativeWebSearchConfig {
  readonly endpoint: URL;
  readonly apiKey?: string | undefined;
}

export interface NativeWebSearchResult {
  readonly url: string;
  readonly title?: string;
  readonly content?: string;
  readonly published?: number;
}

/** The results of one answer, and whether the operator's key had to be removed from it. */
export interface NativeWebSearchAnswer {
  readonly results: readonly NativeWebSearchResult[];
  readonly credentialRedacted: boolean;
}

export type NativeWebSearchOutcome =
  | { readonly status: "completed"; readonly results: readonly NativeWebSearchResult[] }
  | { readonly status: "refused"; readonly reason: "unconfigured" | "ungranted" }
  | { readonly status: "failed"; readonly reason: "transport" | "response" | "timeout" };

export type NativeWebSearchFetch = (url: string, options: GatewayFetchOptions) => Promise<Response>;

export interface NativeWebSearchDeps {
  readonly config: NativeWebSearchConfig | undefined;
  readonly activityLog: ServerLogSink;
  readonly egress?: (() => OutboundHttpEgressConfig | undefined) | undefined;
  readonly fetchImpl?: NativeWebSearchFetch | undefined;
  readonly now?: (() => number) | undefined;
}

export interface NativeWebSearch {
  /** Whether the operator admitted a search integration for this server. */
  readonly admitted: boolean;
  /** Records that the run's policy allowed this exact query. */
  readonly grant: (runId: string, query: string) => void;
  /**
   * Searches once for a query the run was granted; the grant is spent either way. `heldMs` is how
   * long the run's pause held the search after its grant (#4698 review): the grant stays bound to
   * that held invocation for as long, so Resume never meets a grant the pause let run out.
   */
  readonly search: (
    runId: string,
    query: string,
    signal: AbortSignal | undefined,
    heldMs?: number,
  ) => Promise<NativeWebSearchOutcome>;
}

const ENDPOINT_ENV = "KEIKO_CODING_WEBSEARCH_ENDPOINT";
const API_KEY_ENV = "KEIKO_CODING_WEBSEARCH_API_KEY";
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "[::1]"]);
const GRANT_TTL_MS = 120_000;
const MAX_GRANTS_PER_RUN = 16;
const MAX_QUERY_CHARS = 1_024;
const TIMEOUT_MS = 25_000;
const MAX_RESPONSE_BYTES = 1_048_576;
const MAX_RESULTS = 8;
// The operator service's own MCP tool that the outbound request calls. It is not a Keiko tool
// definition: the model sees only OpenCode's `websearch`, inventoried with the pinned OpenCode
// wire contract, and this name never reaches a model.
const EXA_SEARCH_TOOL = "web_search_exa";
const MAX_TITLE_CHARS = 512;
const MAX_CONTENT_CHARS = 4_000;
const MAX_URL_CHARS = 2_048;

export const NATIVE_WEBSEARCH_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.websearch.performed",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.nativeWebSearch.recordWebSearch",
  fields: {
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["completed", "refused", "failed"],
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["unconfigured", "ungranted", "transport", "response", "timeout"],
    },
    resultCount: { type: "integer", dataClass: "count", required: true },
    credentialRedacted: { type: "boolean", dataClass: "closed-enum", required: false },
    responseBytes: { type: "integer", dataClass: "count", required: true },
    durationMs: { type: "integer", dataClass: "duration", required: true },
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
  diagnosticWhen: [{ field: "outcome", values: ["refused", "failed"] }],
  failureClasses: ["coding-runtime-websearch"],
  proofIds: ["coding-runtime.websearch.performed.emitted-line"],
  releaseImpact: "patch",
});

// An endpoint carries no credentials or fragment, and is https or a loopback http service.
function admittedEndpoint(raw: string | undefined): URL | undefined {
  if (raw === undefined || !URL.canParse(raw)) return undefined;
  const endpoint = new URL(raw);
  if (endpoint.username !== "" || endpoint.password !== "" || endpoint.hash !== "")
    return undefined;
  const secure = endpoint.protocol === "https:";
  const local = endpoint.protocol === "http:" && LOOPBACK_HOSTS.has(endpoint.hostname);
  return secure || local ? endpoint : undefined;
}

/** The admitted integration, or none: an endpoint that is neither https nor loopback http is none. */
export function nativeWebSearchConfigFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): NativeWebSearchConfig | undefined {
  const endpoint = admittedEndpoint(env[ENDPOINT_ENV]?.trim());
  if (endpoint === undefined) return undefined;
  const apiKey = env[API_KEY_ENV]?.trim() ?? "";
  return apiKey === "" ? { endpoint } : { endpoint, apiKey };
}

function queryDigest(query: string): string {
  return createHash("sha256").update(query, "utf8").digest("hex");
}

interface Grant {
  readonly digest: string;
  readonly expiresAtMs: number;
}

function requestUrl(config: NativeWebSearchConfig): string {
  const url = new URL(config.endpoint);
  if (config.apiKey !== undefined) url.searchParams.set("exaApiKey", config.apiKey);
  return url.toString();
}

function requestBody(query: string, id: string): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name: EXA_SEARCH_TOOL, arguments: { query, numResults: MAX_RESULTS } },
  });
}

function egressFor(
  config: NativeWebSearchConfig,
  base: OutboundHttpEgressConfig | undefined,
): OutboundHttpEgressConfig {
  return {
    denyLoopback: !LOOPBACK_HOSTS.has(config.endpoint.hostname),
    ...(base?.httpProxy === undefined ? {} : { httpProxy: base.httpProxy }),
    ...(base?.httpsProxy === undefined ? {} : { httpsProxy: base.httpsProxy }),
    ...(base?.noProxy === undefined ? {} : { noProxy: base.noProxy }),
    ...(base?.caBundlePath === undefined ? {} : { caBundlePath: base.caBundlePath }),
  };
}

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

const LINE_FEED = 10;
const CARRIAGE_RETURN = 13;

function isLineBreak(byte: number | undefined): boolean {
  return byte === LINE_FEED || byte === CARRIAGE_RETURN;
}

// An SSE event is complete only at a blank line. Keep each partial line in parts so a long line
// split over many transport chunks is scanned once, and join multiple data fields as SSE specifies.
class SearchReplyFrames {
  private readonly decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  private line: Uint8Array[] = [];
  private data: string[] = [];
  private event = "message";
  private firstLine = true;
  private skipLf = false;

  public *push(bytes: Uint8Array): Generator<string> {
    if (bytes.length === 0) return;
    let offset = this.skipLf && bytes[0] === LINE_FEED ? 1 : 0;
    this.skipLf = bytes.at(-1) === CARRIAGE_RETURN;
    for (let index = offset; index < bytes.length; index += 1) {
      const current = bytes[index];
      if (!isLineBreak(current)) continue;
      const line = this.takeLine(bytes.subarray(offset, index));
      if (current === CARRIAGE_RETURN && bytes[index + 1] === LINE_FEED) index += 1;
      offset = index + 1;
      const event = this.acceptLine(line);
      if (event !== undefined) yield event;
    }
    if (offset < bytes.length) this.line.push(bytes.subarray(offset));
  }

  private takeLine(tail: Uint8Array): string {
    const bytes = this.line.length === 0 ? tail : Buffer.concat([...this.line, tail]);
    this.line = [];
    const line = decodeReplyBytes(this.decoder, bytes);
    if (!this.firstLine) return line;
    this.firstLine = false;
    return line.startsWith("\uFEFF") ? line.slice(1) : line;
  }

  private acceptLine(line: string): string | undefined {
    if (line === "") {
      const payload = this.event === "message" ? this.data.join("\n") : "";
      this.event = "message";
      this.data = [];
      return payload.trim() === "" ? undefined : payload;
    }
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    const raw = colon < 0 ? "" : line.slice(colon + 1);
    const value = raw.startsWith(" ") ? raw.slice(1) : raw;
    if (field === "event") this.event = value || "message";
    if (field === "data") this.data.push(value);
    return undefined;
  }
}

interface SearchRpcReply {
  readonly answer: NativeWebSearchAnswer | undefined;
}

function validResultContent(value: unknown): boolean {
  const part = record(value);
  return typeof part?.type === "string" && (part.type !== "text" || typeof part.text === "string");
}

function searchToolResult(value: unknown): Readonly<Record<string, unknown>> | undefined {
  const result = record(value);
  return Array.isArray(result?.content) &&
    result.content.every(validResultContent) &&
    (result.isError === undefined || result.isError === false)
    ? result
    : undefined;
}

function isPeerRpcMessage(envelope: Readonly<Record<string, unknown>>): boolean {
  const { id, method, params } = envelope;
  return (
    typeof method === "string" &&
    (id === undefined || typeof id === "string" || Number.isInteger(id)) &&
    (params === undefined || record(params) !== undefined) &&
    !Object.hasOwn(envelope, "result") &&
    !Object.hasOwn(envelope, "error")
  );
}

/** MCP peers assign request IDs independently. Only a response uses our ID as a reply key. */
function matchingSearchReply(
  text: string,
  requestId: string | number,
  credential: string | undefined,
): SearchRpcReply | undefined {
  const envelope = record(JSON.parse(text));
  if (envelope?.jsonrpc !== "2.0" || isPeerRpcMessage(envelope) || envelope.id !== requestId)
    return undefined;
  if (Object.hasOwn(envelope, "error") || Object.hasOwn(envelope, "method"))
    return { answer: undefined };
  const result = searchToolResult(envelope.result);
  return { answer: result === undefined ? undefined : resultAnswer(result, credential) };
}

function resultText(result: Readonly<Record<string, unknown>>): string | undefined {
  const content = Array.isArray(result.content) ? result.content : [];
  for (const part of content) {
    const text = record(part)?.text;
    if (record(part)?.type === "text" && typeof text === "string") return text;
  }
  return undefined;
}

function present(raw: string | undefined): string | undefined {
  const value = raw?.trim();
  return value === undefined || value === "" || value === "N/A" ? undefined : value;
}

// A labelled field is the rest of its own line; line scanning keeps parsing linear in the block.
function field(lines: readonly string[], label: string): string | undefined {
  const prefix = `${label}:`;
  return present(lines.find((line) => line.startsWith(prefix))?.slice(prefix.length));
}

// The excerpt runs from its label to the end of the block, including the label's own line.
function excerpt(lines: readonly string[]): string | undefined {
  const start = lines.findIndex((line) => /^(?:Highlights|Text):/u.test(line));
  const header = lines[start];
  if (header === undefined) return undefined;
  const rest = [header.slice(header.indexOf(":") + 1), ...lines.slice(start + 1)];
  return present(rest.join("\n"));
}

function bounded(value: string | undefined, max: number): string | undefined {
  if (value === undefined) return undefined;
  // eslint-disable-next-line no-control-regex -- control characters never reach the model
  const visible = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "");
  return visible.length > max ? `${visible.slice(0, max)}…` : visible;
}

function parsedResult(block: string): NativeWebSearchResult | undefined {
  const lines = block.split("\n");
  const url = field(lines, "URL");
  if (url === undefined || url.length > MAX_URL_CHARS || !URL.canParse(url)) return undefined;
  if (!["http:", "https:"].includes(new URL(url).protocol)) return undefined;
  const title = bounded(field(lines, "Title"), MAX_TITLE_CHARS);
  const content = bounded(excerpt(lines), MAX_CONTENT_CHARS);
  const published = Date.parse(field(lines, "Published") ?? "");
  return {
    url,
    ...(title === undefined ? {} : { title }),
    ...(content === undefined ? {} : { content }),
    ...(Number.isFinite(published) ? { published } : {}),
  };
}

// The forms in which a provider can return the key it received in its own query string.
function credentialForms(credential: string): readonly string[] {
  const formEncoded = new URLSearchParams([["k", credential]]).toString().slice("k=".length);
  return [...new Set([credential, encodeURIComponent(credential), formEncoded])];
}

/** Decode a bounded JSON body or a finite sequence of already-framed RPC messages. */
export function parseNativeWebSearchAnswer(
  text: string,
  credential?: string,
  requestId: string | number = 1,
): NativeWebSearchAnswer | undefined {
  if (text.trimStart().startsWith("{")) {
    return matchingSearchReply(text, requestId, credential)?.answer;
  }
  for (const frame of new SearchReplyFrames().push(new TextEncoder().encode(text))) {
    const reply = matchingSearchReply(frame, requestId, credential);
    if (reply !== undefined) return reply.answer;
  }
  return undefined;
}

// Remove the provider credential before reading or bounding any title, URL or excerpt.
function resultAnswer(
  result: Readonly<Record<string, unknown>>,
  credential: string | undefined,
): NativeWebSearchAnswer {
  const body = resultText(result);
  if (body === undefined) return { results: [], credentialRedacted: false };
  const visible =
    credential === undefined ? body : redactSecretLiterals(body, credentialForms(credential));
  const results = visible
    .split(/\n\n---\n\n/u)
    .map(parsedResult)
    .filter((entry): entry is NativeWebSearchResult => entry !== undefined)
    .slice(0, MAX_RESULTS);
  return { results, credentialRedacted: visible !== body };
}

function failureReason(error: unknown): "transport" | "response" | "timeout" {
  if (error instanceof SyntaxError) return "response";
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")
    ? "timeout"
    : "transport";
}

interface SearchEvidence {
  readonly outcome: NativeWebSearchOutcome;
  readonly responseBytes: number;
  readonly credentialRedacted?: boolean;
  readonly error?: unknown;
}

/** One body-free line per search the provider asked for. */
export function recordWebSearch(
  activityLog: ServerLogSink,
  runId: string,
  evidence: SearchEvidence,
  durationMs: number,
): void {
  const { outcome } = evidence;
  const completed = outcome.status === "completed";
  activityLog.write(
    activityLogEvent(
      NATIVE_WEBSEARCH_OPERATION,
      completed
        ? { level: "info", correlationId: runId }
        : {
            level: "warn",
            correlationId: runId,
            ...(outcome.status === "failed" ? { errorKind: "unavailable" as const } : {}),
          },
      {
        outcome: outcome.status,
        ...(completed ? {} : { reason: outcome.reason }),
        resultCount: completed ? outcome.results.length : 0,
        ...(evidence.credentialRedacted === undefined
          ? {}
          : { credentialRedacted: evidence.credentialRedacted }),
        responseBytes: evidence.responseBytes,
        durationMs: Math.max(0, Math.round(durationMs)),
        ...(evidence.error === undefined
          ? {}
          : { frames: keikoStackFrames(evidence.error), causeChain: causeChain(evidence.error) }),
      },
    ),
  );
}

interface SearchRequest {
  readonly runId: string;
  readonly query: string;
  readonly signal: AbortSignal | undefined;
  readonly startedAt: number;
}

function answerEvidence(
  answer: NativeWebSearchAnswer | undefined,
  responseBytes: number,
): SearchEvidence & { readonly outcome: NativeWebSearchOutcome } {
  return answer === undefined
    ? { outcome: { status: "failed", reason: "response" }, responseBytes }
    : {
        outcome: { status: "completed", results: answer.results },
        responseBytes,
        credentialRedacted: answer.credentialRedacted,
      };
}

interface SearchReplyScope {
  readonly signal: AbortSignal;
  readonly requestId: string;
  readonly credential: string | undefined;
  responseBytes: number;
}

function decodeReplyBytes(decoder: TextDecoder, bytes: Uint8Array): string {
  try {
    return decoder.decode(bytes);
  } catch (error) {
    throw new SyntaxError("Web search returned invalid UTF-8", { cause: error });
  }
}

async function firstSearchEvent(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  scope: SearchReplyScope,
): Promise<NativeWebSearchAnswer | undefined> {
  const frames = new SearchReplyFrames();
  scope.signal.throwIfAborted();
  for (;;) {
    const remaining = MAX_RESPONSE_BYTES - scope.responseBytes;
    const { done, value } = await reader.read();
    if (!done) scope.responseBytes += value.byteLength;
    scope.signal.throwIfAborted();
    if (done) return undefined;
    // The transport can include bytes after a valid terminal reply in the same read. Count what
    // arrived, but give the framer only the admitted prefix and keep the over-limit tail out of it.
    const exceedsLimit = value.byteLength > remaining;
    const admitted = exceedsLimit ? new Uint8Array(value.subarray(0, remaining)) : value;
    for (const frame of frames.push(admitted)) {
      const reply = matchingSearchReply(frame, scope.requestId, scope.credential);
      if (reply !== undefined) return reply.answer;
    }
    if (exceedsLimit) throw new GatewayResponseBodyValidationError("size-exceeded");
  }
}

async function readSearchEventStream(
  response: Response,
  scope: SearchReplyScope,
): Promise<NativeWebSearchAnswer | undefined> {
  const reader = response.body?.getReader();
  if (reader === undefined) return undefined;
  const cancel = (): void => {
    // Cancel settles a pending read immediately. A provider's cleanup must not hold its answer.
    void reader.cancel().catch(() => undefined);
  };
  scope.signal.addEventListener("abort", cancel, { once: true });
  try {
    return await firstSearchEvent(reader, scope);
  } finally {
    scope.signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

async function readSearchReply(
  response: Response,
  scope: SearchReplyScope,
): Promise<NativeWebSearchAnswer | undefined> {
  const mediaType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (response.ok && mediaType === "text/event-stream") {
    return readSearchEventStream(response, scope);
  }
  const bytes = await readBytesCapped(response, MAX_RESPONSE_BYTES);
  scope.responseBytes = bytes.byteLength;
  scope.signal.throwIfAborted();
  return response.ok
    ? parseNativeWebSearchAnswer(
        decodeReplyBytes(new TextDecoder("utf-8", { fatal: true }), bytes),
        scope.credential,
        scope.requestId,
      )
    : undefined;
}

async function performSearch(
  deps: NativeWebSearchDeps,
  config: NativeWebSearchConfig,
  request: SearchRequest,
): Promise<NativeWebSearchOutcome> {
  const now = deps.now ?? Date.now;
  const requestId = randomUUID();
  const deadline = AbortSignal.timeout(TIMEOUT_MS);
  const signal =
    request.signal === undefined ? deadline : AbortSignal.any([request.signal, deadline]);
  const scope: SearchReplyScope = {
    signal,
    requestId,
    credential: config.apiKey,
    responseBytes: 0,
  };
  try {
    const response = await (deps.fetchImpl ?? gatewayFetch)(requestUrl(config), {
      method: "POST",
      redirect: "manual",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: requestBody(request.query, requestId),
      egress: egressFor(config, deps.egress?.()),
      timeoutMs: TIMEOUT_MS,
      maxResponseBytes: MAX_RESPONSE_BYTES,
      maxSseEventBytes: MAX_RESPONSE_BYTES,
      log: deps.activityLog,
      logContext: { correlationId: request.runId },
      signal,
    });
    const answer = await readSearchReply(response, scope);
    const evidence = answerEvidence(answer, scope.responseBytes);
    recordWebSearch(deps.activityLog, request.runId, evidence, now() - request.startedAt);
    return evidence.outcome;
  } catch (error) {
    const reason = signal.aborted ? "timeout" : failureReason(error);
    const outcome: NativeWebSearchOutcome = { status: "failed", reason };
    recordWebSearch(
      deps.activityLog,
      request.runId,
      { outcome, responseBytes: scope.responseBytes, error },
      now() - request.startedAt,
    );
    return outcome;
  }
}

export function createNativeWebSearch(deps: NativeWebSearchDeps): NativeWebSearch {
  const now = deps.now ?? Date.now;
  const grants = new Map<string, Grant[]>();
  // Housekeeping only: a grant stays on record while a call held by the run's pause may still
  // redeem it (#4698 review); whether it is still VALID is decided per call in `take`, against the
  // server-measured time that call was held. The count bound per run applies as before.
  const live = (runId: string): Grant[] =>
    (grants.get(runId) ?? []).filter(
      (grant) => grant.expiresAtMs + CODING_RUN_PAUSE_HOLD_MAX_MS > now(),
    );
  const take = (runId: string, query: string, heldMs: number): boolean => {
    const digest = queryDigest(query);
    const current = grants.get(runId) ?? [];
    const index = current.findIndex(
      (grant) => grant.digest === digest && grant.expiresAtMs + Math.max(0, heldMs) > now(),
    );
    if (index !== -1) current.splice(index, 1);
    grants.set(runId, live(runId));
    return index !== -1;
  };
  return {
    admitted: deps.config !== undefined,
    grant: (runId, query): void => {
      if (deps.config === undefined || query.length > MAX_QUERY_CHARS) return;
      const current = live(runId);
      current.push({ digest: queryDigest(query), expiresAtMs: now() + GRANT_TTL_MS });
      grants.set(runId, current.slice(-MAX_GRANTS_PER_RUN));
    },
    search: (runId, query, signal, heldMs = 0): Promise<NativeWebSearchOutcome> => {
      const startedAt = now();
      const config = deps.config;
      if (config !== undefined && take(runId, query, heldMs))
        return performSearch(deps, config, { runId, query, signal, startedAt });
      const outcome: NativeWebSearchOutcome = {
        status: "refused",
        reason: config === undefined ? "unconfigured" : "ungranted",
      };
      recordWebSearch(deps.activityLog, runId, { outcome, responseBytes: 0 }, 0);
      return Promise.resolve(outcome);
    },
  };
}

/** The generated provider's request: one query of one run (opencodeRuntimeAdapter.ts). */
export interface NativeWebSearchRequest {
  readonly runId: string;
  readonly query: string;
}

export const NATIVE_WEBSEARCH_ACTION = "web-search";

/** The provider's parsed request body, or nothing when the value is not one. */
export function parseNativeWebSearchRequest(value: unknown): NativeWebSearchRequest | undefined {
  const request = record(value);
  if (request?.action !== NATIVE_WEBSEARCH_ACTION) return undefined;
  const { runId, query } = request;
  return Object.keys(request).length === 3 &&
    typeof runId === "string" &&
    runId.length > 0 &&
    runId.length <= 256 &&
    typeof query === "string" &&
    query.trim() !== "" &&
    query.length <= MAX_QUERY_CHARS
    ? { runId, query }
    : undefined;
}

/** The provider's answer: the results, or the closed reason the search was refused or failed. */
export async function answerNativeWebSearch(
  search: NativeWebSearch | undefined,
  request: NativeWebSearchRequest,
  runLive: boolean,
  signal: AbortSignal | undefined,
  heldMs = 0,
): Promise<{ readonly status: number; readonly body: string }> {
  if (search === undefined || !runLive)
    return { status: 403, body: JSON.stringify({ status: "refused", reason: "unconfigured" }) };
  const outcome = await search.search(request.runId, request.query, signal, heldMs);
  if (outcome.status === "completed")
    return { status: 200, body: JSON.stringify({ results: outcome.results }) };
  return {
    status: outcome.status === "refused" ? 403 : 502,
    body: JSON.stringify({ status: outcome.status, reason: outcome.reason }),
  };
}
