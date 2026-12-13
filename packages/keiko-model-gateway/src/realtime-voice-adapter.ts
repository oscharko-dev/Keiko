// OpenAI / Azure-Foundry-compatible realtime-voice SDP-negotiation adapter (Epic #491, Issue #497,
// ADR-0100 D3/D6). Implements the preferred proxied-SDP negotiation mode of the #496 protocol
// (`VOICE_PROFILE_NEGOTIATION_MODE["full-realtime"] = "proxied-sdp"`): the Keiko host performs the
// browser↔provider SDP exchange so the long-lived provider credential never reaches the browser
// (AC2). With standard server auth, the opaque SDP offer and server-owned session configuration are
// POSTed atomically to `${endpoint}/realtime/calls` as GA multipart form data through the single
// `gatewayFetch` egress seam (ADR-0038), so realtime voice
// traffic inherits the same corporate-proxy, custom-CA, timeout, and byte-cap behavior as every
// other productive model call (ADR-0100 D4); the provider's SDP answer is returned to the caller.
//
// The endpoint contract is the OpenAI Realtime WebRTC SDP-exchange surface
// (`POST /v1/realtime/calls`, multipart `sdp` + `session`, `Authorization: Bearer <key>`), which
// explicitly supports a server-side proxied request with the standard provider key. It is
// provider-neutral exactly as the speech-to-text adapter's `/audio/transcriptions` surface is:
// Azure Foundry and customer-hosted controlled-network deployments reach their own realtime endpoint
// through the configured provider base URL (ADR-0100 D7), never a hardcoded host. Only the opaque SDP
// answer escapes this module — the SDP offer, the raw provider body, the provider URL, and the
// credential never do. SDP payloads are opaque, `secret-bearing` strings to this module
// (voice-protocol.ts redaction class): they are never logged or persisted here.

import { apiKeyHeaderValue, trimTrailingSlash } from "./config.js";
import { randomUUID } from "node:crypto";
import { GATEWAY_VOICE_TIMEOUT_FLOOR_MS } from "./resilience.js";
import {
  gatewayFetch,
  OutboundHttpEgressError,
  readJsonCapped,
  type GatewayFetchOptions,
  type OutboundHttpEgressErrorCode,
} from "./http.js";
import { resolveLogSink, type ModelGatewayLogSink } from "./observability.js";
import type { OutboundHttpEgressConfig, RealtimeAuthMode } from "./types.js";
import { providerSpeechLanguage } from "./provider-language.js";
// #3409 AC6: a Realtime adapter that cannot represent tools must reject a caller-supplied `tools`
// request with the canonical closed reason before the session starts, never silently drop it.
// Reuses the package's one closed-vocabulary "unsupported-capability" error (already used by the
// chat/completions tool-catalog bridge) rather than inventing a second one.
import { GatewayToolCatalogError } from "./toolCatalogBridge.js";

// SDP offers/answers are small (a single audio m-line plus ICE/DTLS metadata is typically a few KB);
// cap the negotiated answer well below the 10 MB gateway default so a hostile or misconfigured
// endpoint cannot stream an unbounded body into the loopback control plane.
export const MAX_SDP_BYTES = 256_000;

// Published in the 0.2.15 root package and therefore retained as a compatibility-only surface.
// Productive negotiation never reads these defaults: every session requires an explicit deployment
// alias and emits no provider-native assistant output.
/** Compatibility only. Supply the configured realtime-transcription deployment explicitly. */
export const DEFAULT_REALTIME_TRANSCRIPTION_MODEL = "gpt-realtime-whisper";
/** Compatibility only. Supply the configured streaming-transcription deployment explicitly. */
export const DEFAULT_REALTIME_STREAMING_TRANSCRIPTION_MODEL = "gpt-realtime-whisper";
/** Compatibility only. Realtime provider voices are not used by the canonical Twin chat pipeline. */
export const REALTIME_VOICES = [
  "alloy",
  "ash",
  "ballad",
  "coral",
  "echo",
  "marin",
  "cedar",
  "sage",
  "shimmer",
  "verse",
] as const;
/** Compatibility only. Realtime provider voices are not used by the canonical Twin chat pipeline. */
export type RealtimeVoice = (typeof REALTIME_VOICES)[number];
/** Compatibility only. Realtime provider voices are not used by the canonical Twin chat pipeline. */
export const DEFAULT_REALTIME_VOICE: RealtimeVoice = "alloy";

/** Compatibility only. Realtime provider voices are not used by the canonical Twin chat pipeline. */
export function isRealtimeVoice(voiceId: string | undefined): voiceId is RealtimeVoice {
  return voiceId !== undefined && (REALTIME_VOICES as readonly string[]).includes(voiceId);
}

/** Compatibility only. Realtime provider voices are not used by the canonical Twin chat pipeline. */
export function resolveRealtimeVoice(voiceId: string | undefined): RealtimeVoice {
  return isRealtimeVoice(voiceId) ? voiceId : DEFAULT_REALTIME_VOICE;
}

export const DEFAULT_REALTIME_TRANSCRIPTION_DELAY = "low" as const;
export const DEFAULT_REALTIME_VAD_THRESHOLD = 0.5;
export const DEFAULT_REALTIME_VAD_PREFIX_PADDING_MS = 300;
export const DEFAULT_REALTIME_VAD_SILENCE_DURATION_MS = 500;
// Published 0.2.15 value retained byte-for-byte. Productive negotiation never forwards its legacy
// interrupt flag: realtimeTurnDetection() force-overrides both assistant-response controls to false.
export const DEFAULT_REALTIME_TURN_DETECTION = {
  type: "server_vad",
  threshold: DEFAULT_REALTIME_VAD_THRESHOLD,
  prefix_padding_ms: DEFAULT_REALTIME_VAD_PREFIX_PADDING_MS,
  silence_duration_ms: DEFAULT_REALTIME_VAD_SILENCE_DURATION_MS,
  interrupt_response: true,
} as const;

export interface RealtimeNegotiationRequest {
  readonly endpoint: string;
  readonly apiKey: string;
  readonly apiKeyHeaderName?: string;
  readonly realtimeAuthMode?: RealtimeAuthMode;
  readonly modelId: string;
  // The realtime session shape to mint when using ephemeral-session auth. The default realtime shape
  // is media/VAD/input-transcription only: provider-native assistant responses are disabled and Keiko's
  // canonical chat pipeline owns every answer. Transcription is the P3 live-dictation path.
  readonly sessionType?: RealtimeSessionType | undefined;
  // Provider-specific deployment alias that enables input transcription. Required even for unified
  // auth: Keiko must never assume an OpenAI-specific model name exists on Azure/customer providers.
  readonly transcriptionModel?: string | undefined;
  readonly transcriptionLanguage?: string | undefined;
  // Compatibility only. The realtime WebRTC client-secret/calls contract does not accept the
  // dedicated transcription-session `delay` field, so productive negotiation never forwards it.
  readonly transcriptionDelay?: RealtimeTranscriptionDelay | undefined;
  readonly turnDetection?: Readonly<Record<string, unknown>> | undefined;
  // Published 0.2.15 request fields retained for source compatibility. The canonical Twin pipeline
  // deliberately ignores them and never forwards provider-native instructions or voices.
  readonly instructions?: string | undefined;
  readonly voiceId?: string | undefined;
  readonly disableAutomaticResponse?: boolean | undefined;
  // Optional content-free abuse-monitoring identifier (OpenAI `safety_identifier`). A stable, pseudonymous
  // token — never PII, never a raw chat id — so the provider can rate-limit / flag abuse per end user.
  // Only forwarded when the caller supplies it (opt-in), so providers that reject unknown session fields
  // are never sent it by default.
  readonly safetyIdentifier?: string | undefined;
  // The browser's opaque SDP offer (already validated for length by the caller). Never persisted or
  // logged by this module; forwarded verbatim to the provider's realtime SDP-exchange endpoint.
  readonly offerSdp: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly egress?: OutboundHttpEgressConfig | undefined;
  /** Where the body-free transport lines of the negotiation go, under `correlationId`. */
  readonly log?: ModelGatewayLogSink | undefined;
  readonly correlationId?: string | undefined;
}

export type RealtimeSessionType = "dialogue" | "transcription";

export type RealtimeTranscriptionDelay = "minimal" | "low" | "medium" | "high" | "xhigh";

export interface RealtimeNegotiationSuccess {
  // The provider's opaque SDP answer. `secret-bearing` per the protocol (may carry private ICE
  // candidates / DTLS fingerprints) — returned to the live negotiation but never logged or persisted.
  readonly answerSdp: string;
}

export type RealtimeNegotiationOutcome =
  | { readonly ok: true; readonly value: RealtimeNegotiationSuccess }
  | { readonly ok: false; readonly kind: RealtimeNegotiationErrorKind };

export type RealtimeNegotiationErrorKind =
  | "wrong-header"
  | "rate-limited"
  | "unsupported-model"
  | "payload-too-large"
  | "negotiation-failed"
  | "timeout"
  | "cancelled"
  | "transport"
  | "proxy-unreachable"
  | "proxy-auth-required"
  | "proxy-egress-failed"
  | "proxy-blocked-by-policy"
  | "tls-ca-failure"
  | "invalid-response";

const OUTBOUND_NEGOTIATION_KINDS: Record<
  OutboundHttpEgressErrorCode,
  RealtimeNegotiationErrorKind
> = {
  PROXY_UNREACHABLE: "proxy-unreachable",
  PROXY_AUTH_REQUIRED: "proxy-auth-required",
  PROXY_EGRESS_FAILED: "proxy-egress-failed",
  PROXY_BLOCKED_BY_POLICY: "proxy-blocked-by-policy",
  TLS_CA_FAILURE: "tls-ca-failure",
};

function headerName(name: string | undefined): string {
  if (name === undefined || name.trim().length === 0) {
    return "authorization";
  }
  return name.toLowerCase();
}

function joinUrl(endpoint: string): string {
  const trimmed = trimTrailingSlash(endpoint);
  return `${trimmed}/realtime/calls`;
}

function joinClientSecretsUrl(endpoint: string): string {
  const trimmed = trimTrailingSlash(endpoint);
  return `${trimmed}/realtime/client_secrets`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function classifyStatus(status: number): RealtimeNegotiationErrorKind | null {
  if (status === 401 || status === 403) return "wrong-header";
  if (status === 429) return "rate-limited";
  if (status === 404) return "unsupported-model";
  if (status === 413) return "payload-too-large";
  // A 400/422 from the SDP-exchange endpoint is a negotiation failure (malformed/incompatible offer),
  // distinct from a generic transport error so the BFF can map it to the protocol `negotiation-failed`.
  if (status === 400 || status === 422) return "negotiation-failed";
  if (status >= 400) return "transport";
  return null;
}

// Distinguishes our internal-timeout abort from a caller-driven cancellation, mirroring the
// speech-to-text adapter so the BFF can tell a user-cancelled session apart from a hung provider.
function classifyDispatchError(
  error: unknown,
  timeoutSignal: AbortSignal,
  callerSignal: AbortSignal | undefined,
): RealtimeNegotiationErrorKind {
  if (callerSignal?.aborted === true) return "cancelled";
  if (error instanceof OutboundHttpEgressError) return OUTBOUND_NEGOTIATION_KINDS[error.code];
  if (timeoutSignal.aborted) return "timeout";
  if (error instanceof DOMException && error.name === "TimeoutError") return "timeout";
  return "transport";
}

interface BuiltRequest {
  readonly url: string;
  readonly clientSecretsUrl: string;
  readonly headers: Record<string, string>;
  readonly body: string | Blob;
  readonly offerSdp: string;
  readonly signal: AbortSignal;
  readonly timeoutSignal: AbortSignal;
  readonly callerSignal: AbortSignal | undefined;
}

interface UnifiedRealtimeBody {
  readonly body: Blob;
  readonly contentType: string;
}

function buildUnifiedRealtimeBody(request: RealtimeNegotiationRequest): UnifiedRealtimeBody {
  const boundary = `keiko-realtime-${randomUUID()}`;
  const contentType = `multipart/form-data; boundary=${boundary}`;
  const session = JSON.stringify(buildRealtimeSession(request));
  const body = new Blob(
    [
      `--${boundary}\r\nContent-Disposition: form-data; name="sdp"; filename="offer.sdp"\r\n`,
      `Content-Type: application/sdp\r\n\r\n${request.offerSdp}\r\n`,
      `--${boundary}\r\nContent-Disposition: form-data; name="session"\r\n`,
      `Content-Type: application/json\r\n\r\n${session}\r\n--${boundary}--\r\n`,
    ],
    { type: contentType },
  );
  return { body, contentType };
}

function buildRequest(request: RealtimeNegotiationRequest): BuiltRequest {
  const name = headerName(request.apiKeyHeaderName);
  const unified = buildUnifiedRealtimeBody(request);
  const ephemeral = request.realtimeAuthMode === "ephemeral-session";
  const body = ephemeral ? request.offerSdp : unified.body;
  const headers: Record<string, string> = {
    "content-type": ephemeral ? "application/sdp" : unified.contentType,
    // Set explicitly so the proxy/CA-fallback egress path sends a fixed-length body. The Fetch spec
    // treats content-length as a forbidden header on the direct path, where undici computes it.
    "content-length": String(
      typeof body === "string" ? Buffer.byteLength(body, "utf8") : body.size,
    ),
    [name]: apiKeyHeaderValue(name, request.apiKey),
  };
  // #3591: per-call floor — a slow gateway's voice call is not a broken one.
  const timeoutSignal = AbortSignal.timeout(
    Math.max(request.timeoutMs ?? 30_000, GATEWAY_VOICE_TIMEOUT_FLOOR_MS),
  );
  const signal =
    request.signal !== undefined ? AbortSignal.any([timeoutSignal, request.signal]) : timeoutSignal;
  return {
    url: joinUrl(request.endpoint),
    clientSecretsUrl: joinClientSecretsUrl(request.endpoint),
    headers,
    body,
    offerSdp: request.offerSdp,
    signal,
    timeoutSignal,
    callerSignal: request.signal,
  };
}

// Reads the SDP-answer body capped at MAX_SDP_BYTES. The provider returns `application/sdp` text, not
// JSON, so this mirrors `readJsonCapped` minus the parse — bounding the body so a hostile endpoint
// cannot stream an unbounded answer into the loopback control plane.
async function readSdpCapped(response: Response): Promise<string | null> {
  if (response.body === null) {
    const text = await response.text();
    return text.length === 0 ? null : text;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const parts: string[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_SDP_BYTES) {
      await reader.cancel();
      return null;
    }
    parts.push(decoder.decode(value, { stream: true }));
  }
  parts.push(decoder.decode());
  const text = parts.join("");
  return text.length === 0 ? null : text;
}

async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // ignore — body discarded intentionally so a non-2xx provider body never escapes this module
  }
}

function transportOptions(
  request: RealtimeNegotiationRequest,
): Pick<GatewayFetchOptions, "fetchImpl" | "egress" | "log" | "logContext"> {
  return {
    log: resolveLogSink(request.log),
    logContext: { correlationId: request.correlationId },
    ...(request.fetchImpl !== undefined ? { fetchImpl: request.fetchImpl } : {}),
    ...(request.egress !== undefined ? { egress: request.egress } : {}),
  };
}

async function dispatch(
  built: BuiltRequest,
  request: RealtimeNegotiationRequest,
): Promise<Response | RealtimeNegotiationErrorKind> {
  try {
    return await gatewayFetch(built.url, {
      method: "POST",
      headers: built.headers,
      body: built.body,
      signal: built.signal,
      maxResponseBytes: MAX_SDP_BYTES,
      ...transportOptions(request),
    });
  } catch (error) {
    return classifyDispatchError(error, built.timeoutSignal, built.callerSignal);
  }
}

function realtimeTurnDetection(request: RealtimeNegotiationRequest): Record<string, unknown> {
  const configured = request.turnDetection ?? DEFAULT_REALTIME_TURN_DETECTION;
  // Load-bearing canonical-chat invariant: caller-provided tuning can adjust acoustic endpointing but
  // can never re-enable a provider-native assistant response or provider playback interruption.
  return { ...configured, interrupt_response: false, create_response: false };
}

// Builds the ephemeral client-secret request body. The session-config schema is the GA nested
// `audio.{input,output}` shape (verified against the live Azure Foundry realtime endpoint: the older
// top-level `voice`/`input_audio_transcription` shape is rejected with HTTP 500). Input transcription
// is always explicit; assistant instructions, tools, voices, and output configuration are deliberately
// absent because the canonical chat pipeline owns the visible and spoken assistant response.
// True for a present, non-empty string. Factored out so buildClientSecretBody's optional-field guards
// read as a single predicate each (keeps its cyclomatic complexity within the gate).
function nonEmptyString(value: string | undefined): value is string {
  return value !== undefined && value.length > 0;
}

function buildMediaTranscriptionClientSecretSession(
  request: RealtimeNegotiationRequest,
): Record<string, unknown> {
  const session: Record<string, unknown> = {
    type: "realtime",
    model: request.modelId,
    output_modalities: ["audio"],
  };
  if (nonEmptyString(request.safetyIdentifier)) {
    // OpenAI's abuse-monitoring identifier. Opt-in (see RealtimeNegotiationRequest.safetyIdentifier), so
    // a session config that omits it is byte-for-byte the prior shape and cannot regress strict providers.
    session.safety_identifier = request.safetyIdentifier;
  }
  const audioInput: Record<string, unknown> = {
    // server_vad provides endpointing for the transcription-only media plane without client polling.
    // Provider response creation/interruption stays disabled; canonical local playback owns barge-in.
    // Prefix padding captures speech that starts during browser EC/NS/AGC warm-up or immediately after
    // the visible session start.
    turn_detection: realtimeTurnDetection(request),
  };
  audioInput.transcription = { model: request.transcriptionModel };
  session.audio = { input: audioInput };
  return session;
}

function buildLiveDictationRealtimeSession(
  request: RealtimeNegotiationRequest,
): Record<string, unknown> {
  const transcription: Record<string, unknown> = {
    model: request.transcriptionModel,
  };
  if (nonEmptyString(request.transcriptionLanguage)) {
    transcription.language = providerSpeechLanguage(request.transcriptionLanguage);
  }
  return {
    type: "realtime",
    model: request.modelId,
    // Some compatible providers require an output modality in the realtime session schema even
    // though Keiko grants this path no assistant-output authority. The browser media direction,
    // absent output consumer, null endpointing, and command allowlist keep it input-only.
    output_modalities: ["audio"],
    audio: {
      // Dictation commits the input buffer explicitly. Null endpointing prevents provider-native
      // response creation while retaining the realtime WebRTC session accepted by client_secrets.
      input: { turn_detection: null, transcription },
    },
  };
}

function buildClientSecretBody(request: RealtimeNegotiationRequest): string {
  return JSON.stringify({ session: buildRealtimeSession(request) });
}

// `RealtimeNegotiationRequest` has no `tools`/`toolChoice` field (this adapter's session shape is
// media/VAD/input-transcription only — see the module header), so a caller-supplied value can
// only arrive on the raw runtime object, past the typed surface (the same "even from an untyped
// caller" compatibility shape realtime-voice-adapter.test.ts already pins for `instructions`/
// `voiceId`). Checked with `Object.hasOwn`, never a plain property read, so a caller that merely
// inherits one of these names off a prototype cannot trigger the reject.
function callerSuppliedTools(request: RealtimeNegotiationRequest): boolean {
  const raw = request as unknown as Record<string, unknown>;
  return Object.hasOwn(raw, "tools") || Object.hasOwn(raw, "toolChoice");
}

function buildRealtimeSession(request: RealtimeNegotiationRequest): Record<string, unknown> {
  if (callerSuppliedTools(request)) throw new GatewayToolCatalogError("unsupported-capability");
  return request.sessionType === "transcription"
    ? buildLiveDictationRealtimeSession(request)
    : buildMediaTranscriptionClientSecretSession(request);
}

function extractEphemeralToken(parsed: unknown): string | undefined {
  if (isRecord(parsed) && typeof parsed.value === "string" && parsed.value.length > 0) {
    return parsed.value;
  }
  if (
    isRecord(parsed) &&
    isRecord(parsed.client_secret) &&
    typeof parsed.client_secret.value === "string" &&
    parsed.client_secret.value.length > 0
  ) {
    return parsed.client_secret.value;
  }
  return undefined;
}

async function requestEphemeralToken(
  built: BuiltRequest,
  request: RealtimeNegotiationRequest,
): Promise<
  | { readonly ok: true; readonly token: string }
  | { readonly ok: false; readonly kind: RealtimeNegotiationErrorKind }
> {
  const name = headerName(request.apiKeyHeaderName);
  try {
    const response = await gatewayFetch(built.clientSecretsUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [name]: apiKeyHeaderValue(name, request.apiKey),
      },
      body: buildClientSecretBody(request),
      signal: built.signal,
      maxResponseBytes: MAX_SDP_BYTES,
      ...transportOptions(request),
    });
    if (!response.ok) {
      const kind = classifyStatus(response.status) ?? "transport";
      await discardBody(response);
      return { ok: false, kind };
    }
    const token = extractEphemeralToken(await readJsonCapped(response, MAX_SDP_BYTES));
    return token === undefined ? { ok: false, kind: "invalid-response" } : { ok: true, token };
  } catch (error) {
    return {
      ok: false,
      kind: classifyDispatchError(error, built.timeoutSignal, built.callerSignal),
    };
  }
}

async function dispatchWithEphemeralToken(
  built: BuiltRequest,
  request: RealtimeNegotiationRequest,
): Promise<Response | RealtimeNegotiationErrorKind> {
  const tokenResult = await requestEphemeralToken(built, request);
  if (!tokenResult.ok) {
    return tokenResult.kind;
  }
  try {
    return await gatewayFetch(built.url, {
      method: "POST",
      headers: {
        "content-type": "application/sdp",
        "content-length": String(Buffer.byteLength(built.offerSdp, "utf8")),
        authorization: `Bearer ${tokenResult.token}`,
      },
      body: built.offerSdp,
      signal: built.signal,
      maxResponseBytes: MAX_SDP_BYTES,
      ...transportOptions(request),
    });
  } catch (error) {
    return classifyDispatchError(error, built.timeoutSignal, built.callerSignal);
  }
}

async function decodeSuccess(response: Response): Promise<RealtimeNegotiationOutcome> {
  let answerSdp: string | null;
  try {
    answerSdp = await readSdpCapped(response);
  } catch {
    return { ok: false, kind: "invalid-response" };
  }
  // A well-formed SDP answer begins with the version line "v=0"; reject anything else so a provider
  // error page or empty body never reaches the browser as a fake answer.
  if (answerSdp?.startsWith("v=") !== true) {
    return { ok: false, kind: "invalid-response" };
  }
  return { ok: true, value: { answerSdp } };
}

// Single round-trip proxied SDP negotiation. Provider-neutral, no retry (a realtime session is
// interactive; the caller decides whether to retry), and every failure is a coded, content-free
// `kind` so the BFF can map it to a deterministic, secret-free protocol error (ADR-0100 D6, AC2/AC6).
export async function requestRealtimeNegotiation(
  request: RealtimeNegotiationRequest,
): Promise<RealtimeNegotiationOutcome> {
  const transcriptionModel = request.transcriptionModel?.trim() ?? "";
  if (transcriptionModel.length === 0) return { ok: false, kind: "unsupported-model" };
  const normalizedRequest = { ...request, transcriptionModel };
  const built = buildRequest(normalizedRequest);
  const dispatched =
    normalizedRequest.realtimeAuthMode === "ephemeral-session"
      ? await dispatchWithEphemeralToken(built, normalizedRequest)
      : await dispatch(built, normalizedRequest);
  if (typeof dispatched === "string") {
    return { ok: false, kind: dispatched };
  }
  if (!dispatched.ok) {
    const kind = classifyStatus(dispatched.status) ?? "transport";
    await discardBody(dispatched);
    return { ok: false, kind };
  }
  return decodeSuccess(dispatched);
}
