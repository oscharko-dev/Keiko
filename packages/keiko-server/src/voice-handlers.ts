// BFF voice dictation route (Issue #494, Epic #491, ADR-0100 D1/D2/D4/D6). `POST /api/voice/transcribe`
// accepts one short controlled composer-dictation clip and returns its transcript. The route is
// capability-gated: it transcribes only when the resolved voice capability advertises speech-to-text
// (AC1), and otherwise answers a deterministic, secret-free `VOICE_UNAVAILABLE` so Keiko stays fully
// usable in no-voice / policy-disabled / unreachable deployments (AC2, ADR-0100 D1).
//
// The audio rides inside the existing JSON + CSRF request envelope (base64 `audio` field) so the
// server's "state-changing requests must be JSON and carry the CSRF guard" invariant is preserved
// unchanged — no relaxation of the BFF media-type or CSRF gate. The decoded audio is forwarded once
// to the configured STT provider through the Model Gateway egress seam (`gatewayFetch`, ADR-0038)
// and is held only in memory for the duration of the request: it is never written to the evidence
// store, a side file, a log, or any other on-disk location (AC3, "no raw audio persistence").
// Provider base URLs and credentials never appear in any response (AC4), and every failure is a
// static, redacted envelope carrying no provider body, URL, path, or network detail (AC5).

import type { IncomingMessage } from "node:http";
import {
  findConfiguredCapability,
  requestSpeechToText,
  requestTextToSpeech,
  requestTextToSpeechStream,
  resolveVoiceCapability,
  selectSpeechToTextModel,
  selectVoicePersonaVoice,
  VOICE_PERSONAS,
  type GatewayConfig,
  type ModelProviderConfig,
  type SpeechToTextErrorKind,
  type SpeechToTextRequest,
  type SpeechToTextSuccess,
  type TextToSpeechErrorKind,
  type TextToSpeechRequest,
  type TextToSpeechStreamOutcome,
  type TextToSpeechSuccess,
  type VoicePersona,
} from "@oscharko-dev/keiko-model-gateway";
import type { HandlerOutcome, RouteContext, RouteResult } from "./routes.js";
import { errorBody, STREAMING } from "./routes.js";
import type { UiHandlerDeps } from "./deps.js";
import { currentGatewayConfig, currentGatewayEgressConfig } from "./deps.js";
import { isVoiceDisabledByPolicy } from "./read-handlers.js";
import { createRequestCancellation } from "./request-cancellation.js";
import { watchByteStreamAuthority } from "./sse-write.js";
import { toSpeakableText } from "./voice-speech-text.js";
import { UNKNOWN_CORRELATION_ID } from "./correlation.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "./diagnostics-log.js";
import { processServerLogSink } from "./process-log-sink.js";

// The decoded-audio ceiling for one dictation clip. This is the authoritative bound on the
// transcribable duration: regardless of codec, a clip cannot exceed this many bytes, so the maximum
// possible duration is bounded even though precise server-side duration measurement would require
// decoding the container (out of scope — no audio-processing dependency, ADR-0100 supply-chain D8).
const MAX_AUDIO_BYTES = 4_000_000;
// The JSON envelope ceiling. base64 inflates by ~4/3, so this comfortably holds MAX_AUDIO_BYTES of
// base64 plus the small JSON field overhead while still rejecting an oversized body early (413).
const MAX_BODY_BYTES = 6_000_000;
// Upper bound on a declared dictation length. "Short controlled dictation" is bounded to two minutes;
// a clip declaring a longer duration is rejected before any provider call.
const MAX_DICTATION_MS = 120_000;

// Closed allowlist of accepted audio container MIME types (base type, parameters such as
// `;codecs=opus` are stripped before the check). Matches what a browser MediaRecorder commonly emits.
const ALLOWED_AUDIO_MIME: ReadonlySet<string> = new Set([
  "audio/webm",
  "audio/ogg",
  "audio/wav",
  "audio/x-wav",
  "audio/wave",
  "audio/mp4",
  "audio/m4a",
  "audio/x-m4a",
  "audio/mpeg",
  "audio/mp3",
  "audio/flac",
]);

// A pure base64 payload (no data: URI prefix, no whitespace), length a multiple of four. Anchored so
// a malformed or injection-shaped value is rejected deterministically before decoding.
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
// BCP-47-ish language tag, bounded length, anchored so it can never break the multipart field header.
const LANGUAGE_PATTERN = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;
const MAX_LANGUAGE_LENGTH = 16;

class BodyTooLargeError extends Error {
  constructor() {
    super("request body too large");
    this.name = "BodyTooLargeError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRouteResult(value: unknown): value is RouteResult {
  return isRecord(value) && typeof value.status === "number" && "body" in value;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise<string>((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let capped = false;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        if (!capped) {
          capped = true;
          chunks.length = 0;
          reject(new BodyTooLargeError());
          req.resume();
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!capped) {
        resolveBody(Buffer.concat(chunks).toString("utf8"));
      }
    });
    req.on("error", reject);
  });
}

async function readJsonObject(
  req: IncomingMessage,
): Promise<Record<string, unknown> | RouteResult> {
  let raw: string;
  try {
    raw = await readBody(req);
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      return {
        status: 413,
        body: errorBody("PAYLOAD_TOO_LARGE", "Request body exceeds the size limit."),
      };
    }
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = raw.length === 0 ? {} : JSON.parse(raw);
  } catch {
    return { status: 400, body: errorBody("BAD_REQUEST", "Request body is not valid JSON.") };
  }
  if (!isRecord(parsed)) {
    return { status: 400, body: errorBody("BAD_REQUEST", "Request body must be a JSON object.") };
  }
  return parsed;
}

// Deterministic, secret-free disabled response (AC1/AC2, ADR-0100 D1). Returned both when no STT
// capability is configured/enabled and when a configured provider is selected but missing — the
// browser sees a stable shape and Keiko remains fully usable.
function unavailable(deps: UiHandlerDeps): RouteResult {
  return {
    status: 503,
    body: deps.redactor(
      errorBody("VOICE_UNAVAILABLE", "Speech-to-text dictation is not available."),
    ),
  };
}

function badRequest(deps: UiHandlerDeps, code: string, message: string): RouteResult {
  return { status: 400, body: deps.redactor(errorBody(code, message)) };
}

// Static, secret-free mapping from a coded adapter failure to an HTTP response (AC5). No provider
// body, URL, path, IP, or credential is ever interpolated — only fixed operator-safe text.
function providerErrorResult(deps: UiHandlerDeps, kind: SpeechToTextErrorKind): RouteResult {
  if (kind === "rate-limited") {
    return {
      status: 429,
      body: deps.redactor(
        errorBody(
          "VOICE_RATE_LIMITED",
          "The speech-to-text provider is rate-limited. Retry shortly.",
        ),
      ),
    };
  }
  if (kind === "timeout") {
    return {
      status: 504,
      body: deps.redactor(errorBody("VOICE_TIMEOUT", "The speech-to-text request timed out.")),
    };
  }
  if (kind === "payload-too-large") {
    return {
      status: 413,
      body: deps.redactor(
        errorBody(
          "PAYLOAD_TOO_LARGE",
          "The audio clip is too large for the speech-to-text provider.",
        ),
      ),
    };
  }
  if (kind === "unsupported-model") {
    // The configured model is not available at the provider — effectively unavailable for dictation.
    return unavailable(deps);
  }
  return {
    status: 502,
    body: deps.redactor(
      errorBody(
        "VOICE_PROVIDER_ERROR",
        "The speech-to-text provider could not transcribe the audio.",
      ),
    ),
  };
}

interface ValidatedAudio {
  readonly audio: Uint8Array;
  readonly mimeType: string;
  readonly language?: string;
  readonly prompt?: string;
}

const MAX_DICTATION_PROMPT_LENGTH = 500;

// A short, language-neutral domain-keyword prompt. Biases speech-to-text toward the correct spelling of
// Keiko's product / domain proper nouns (which generic models often mis-transcribe as "Kaiko" etc.)
// without steering the spoken language: it lists only proper nouns shared across languages, so a German
// dictation is not pulled toward English. Callers may override it per request.
const DEFAULT_DICTATION_PROMPT =
  "Keiko. GitHub, TypeScript, React, Repository, Commit, Pull Request.";

// Accepts a caller-supplied domain prompt: trims, drops empty, and length-bounds it so it cannot smuggle
// a large payload. Non-strings become undefined (the default prompt then applies).
// KEIKO-0649: length-bound is measured in Unicode code points (matches
// DERIVED_SOURCE_DISPLAY_NAME_MAX_CHARS in local-knowledge-handlers.ts) so a surrogate pair
// falling on the boundary is never split into a lone high surrogate, which would corrupt the
// downstream JSON serialization and the ASR provider's payload.
function validatePrompt(raw: unknown): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const codePoints = Array.from(trimmed);
  return codePoints.length > MAX_DICTATION_PROMPT_LENGTH
    ? codePoints.slice(0, MAX_DICTATION_PROMPT_LENGTH).join("")
    : trimmed;
}

function normalizeMimeType(raw: unknown): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const base = raw.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return ALLOWED_AUDIO_MIME.has(base) ? base : undefined;
}

function decodeAudio(raw: unknown): Uint8Array | "invalid" | "empty" {
  if (typeof raw !== "string" || raw.length === 0 || !BASE64_PATTERN.test(raw)) {
    return "invalid";
  }
  if (raw.length % 4 !== 0) {
    return "invalid";
  }
  const decoded = Buffer.from(raw, "base64");
  if (decoded.byteLength === 0) {
    return "empty";
  }
  return decoded;
}

// KEIKO-0844 introduced this as a "consistency guard": durationMs is a client claim with no
// independent server-side measurement (decoding the container to derive true playback length is
// out of scope, ADR-0100 supply-chain D8 — no audio-processing dependency). Codex (#3348) then
// widened the per-MIME density ceiling this guard cross-checked against to a single 6_144
// bytes/ms rate (192 kHz / 32-bit / 8 channels), claiming it "can no longer reject any real
// encoder output".
//
// The #2895 audit disproved that claim and the cross-check was removed. A valid
// WAVEFORMATEXTENSIBLE PCM stream can legitimately exceed 192 kHz / 32-bit / 8 channels — e.g.
// 384 kHz / 32-bit / 6 channels is 9_216 bytes/ms, above the widened ceiling — so a truthful,
// well-formed clip was still rejected. No fixed bytes-per-ms rate can be both correct and
// non-vacuous without decoding the container, which remains out of scope for the same ADR-0100 D8
// reason. Worse, the cross-check was directional: it only ever rejected a decoded size that was
// too DENSE for the declared duration, so a caller could evade it trivially by declaring a larger
// durationMs, or by omitting the field entirely (the `raw === undefined` branch below has always
// short-circuited to "ok" — no claim, nothing to cross-check). It rejected only the honest callers
// who reported accurate, high-density audio, while admitting every dishonest one.
//
// It carried no independent security value either: durationMs is never forwarded to the provider
// (SpeechToTextRequest carries no duration field) and MAX_AUDIO_BYTES already bounds worst-case
// decoded size — and therefore worst-case work — regardless of what a client claims. What remains
// is shape validation only: durationMs, when present, must be a finite positive integer within the
// dictation limit. See voice-handlers.test.ts's "accepts a truthful 384kHz/32-bit/6-channel WAV"
// case for the regression fixture, and docs/voice/dictation-endpoint.md for the updated contract.
function validateDurationMs(raw: unknown): "ok" | "invalid" {
  if (raw === undefined) {
    return "ok";
  }
  if (
    typeof raw !== "number" ||
    !Number.isFinite(raw) ||
    !Number.isInteger(raw) ||
    raw <= 0 ||
    raw > MAX_DICTATION_MS
  ) {
    return "invalid";
  }
  return "ok";
}

type LanguageResult =
  { readonly ok: true; readonly language: string | undefined } | { readonly ok: false };

function validateLanguage(raw: unknown): LanguageResult {
  if (raw === undefined) {
    return { ok: true, language: undefined };
  }
  if (typeof raw !== "string" || raw.length > MAX_LANGUAGE_LENGTH || !LANGUAGE_PATTERN.test(raw)) {
    return { ok: false };
  }
  return { ok: true, language: raw };
}

// A coarse, closed classification of the decoded audio size relative to MAX_AUDIO_BYTES, used only
// for body-free activity-log evidence (never the response body): an operator can tell "this was a
// tiny clip" from "this was right at the cap" without the log ever carrying the exact byte count,
// let alone the audio itself.
const AUDIO_BYTES_BUCKET_QUARTILE = MAX_AUDIO_BYTES / 4;

function audioBytesBucket(byteLength: number): string {
  if (byteLength === 0) {
    return "empty";
  }
  if (byteLength > MAX_AUDIO_BYTES) {
    return "over-limit";
  }
  const quartile = Math.ceil(byteLength / AUDIO_BYTES_BUCKET_QUARTILE);
  return `q${String(quartile)}-of-4`;
}

// #2895 audit (Finding 2): a request-validation rejection used to return straight to the browser
// with no activity-log trace at all, so an operator reading server.log could not distinguish "this
// dictation request never reached the provider, and here is the closed reason why" from a
// provider-side failure — the gap AGENTS.md section 8 Rule 1 requires every behavioural change to
// close. Emitted through THIS file's existing diagnostic port (emitServerDiagnostic /
// UiHandlerDeps.diagnostics), the same one pipeAudioStream already uses below, never a second log
// path. Body-free by construction (ADR-0173 D4): `code` is the SAME closed reason the browser
// response already carries (never secret, never request content), and `bytesBucket` — present only
// once the audio has been decoded — is a coarse quartile classification, never the exact byte
// count, the declared duration, the audio, or its base64 encoding. `correlationId` falls back to
// the sanctioned UNKNOWN_CORRELATION_ID marker, never a fresh mint (AGENTS.md section 8: "never an
// ad-hoc string, never a silently missing id").
function emitVoiceValidationRejected(
  deps: UiHandlerDeps,
  ctx: RouteContext,
  code: string,
  bytesBucket?: string,
): void {
  emitServerDiagnostic(deps.diagnostics, {
    correlationId: ctx.correlationId ?? UNKNOWN_CORRELATION_ID,
    timestamp: new Date().toISOString(),
    operation: "POST /api/voice/transcribe",
    source: "voice.transcribe.validation",
    errorClass: "VoiceDictationValidationRejected",
    message: "Voice dictation request rejected during request validation.",
    code,
    ...(bytesBucket !== undefined ? { audioBytesBucket: bytesBucket } : {}),
  });
}

// Emits the rejection diagnostic and builds the matching 400 RouteResult in one call, so callers
// stay a flat list of checks instead of repeating both steps per branch.
function rejectValidation(
  deps: UiHandlerDeps,
  ctx: RouteContext,
  code: string,
  message: string,
  bytesBucket?: string,
): RouteResult {
  emitVoiceValidationRejected(deps, ctx, code, bytesBucket);
  return badRequest(deps, code, message);
}

interface DecodedRequestAudio {
  readonly decoded: Uint8Array;
  readonly bytesBucket: string;
}

// Decodes and size-checks the audio field, emitting the matching validation-rejection diagnostic
// on any failure path. Split out of validateRequest to keep that function under this repository's
// max-lines-per-function ceiling.
function decodeAndSizeCheckAudio(
  body: Record<string, unknown>,
  deps: UiHandlerDeps,
  ctx: RouteContext,
): DecodedRequestAudio | RouteResult {
  const decoded = decodeAudio(body.audio);
  if (decoded === "invalid") {
    return rejectValidation(
      deps,
      ctx,
      "INVALID_AUDIO",
      "The audio field must be non-empty base64 data.",
    );
  }
  if (decoded === "empty") {
    return rejectValidation(deps, ctx, "INVALID_AUDIO", "The decoded audio is empty.", "empty");
  }
  const bytesBucket = audioBytesBucket(decoded.byteLength);
  if (decoded.byteLength > MAX_AUDIO_BYTES) {
    emitVoiceValidationRejected(deps, ctx, "PAYLOAD_TOO_LARGE", bytesBucket);
    return {
      status: 413,
      body: deps.redactor(errorBody("PAYLOAD_TOO_LARGE", "The audio clip exceeds the size limit.")),
    };
  }
  return { decoded, bytesBucket };
}

// Validates and normalizes the request fields, returning either the audio payload to transcribe or a
// deterministic 4xx RouteResult. Every rejection also emits a body-free activity-log diagnostic (see
// emitVoiceValidationRejected) before returning.
// KEIKO-0874: the actual implemented order is: MIME format check, then audio decode
// (invalid/empty), then decoded byte-size cap, then durationMs, then language, then prompt. The
// prompt is validated but never rejects the request (an invalid prompt is silently dropped and the
// default prompt applies), so it does not contribute an early return.
// Order: MIME → audio (decode) → size (post-decode) → duration → language → prompt (non-fatal).
function validateRequest(
  body: Record<string, unknown>,
  deps: UiHandlerDeps,
  ctx: RouteContext,
): ValidatedAudio | RouteResult {
  const mimeType = normalizeMimeType(body.mimeType);
  if (mimeType === undefined) {
    return rejectValidation(
      deps,
      ctx,
      "UNSUPPORTED_AUDIO_FORMAT",
      "The audio mimeType is missing or not a supported dictation format.",
    );
  }
  const audio = decodeAndSizeCheckAudio(body, deps, ctx);
  if (isRouteResult(audio)) {
    return audio;
  }
  const { decoded, bytesBucket } = audio;
  if (validateDurationMs(body.durationMs) === "invalid") {
    return rejectValidation(
      deps,
      ctx,
      "INVALID_DURATION",
      "The declared durationMs must be a positive integer within the dictation limit.",
      bytesBucket,
    );
  }
  const language = validateLanguage(body.language);
  if (!language.ok) {
    return rejectValidation(
      deps,
      ctx,
      "INVALID_LANGUAGE",
      "The language tag is not a valid BCP-47 language.",
      bytesBucket,
    );
  }
  const prompt = validatePrompt(body.prompt);
  return {
    audio: decoded,
    mimeType,
    ...(language.language !== undefined ? { language: language.language } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
  };
}

// Resolves the configured STT provider to transcribe with, or undefined when none is configured /
// usable. Mirrors the capability gate: a selected model always has a matching provider record.
function resolveSttProvider(config: GatewayConfig): ModelProviderConfig | undefined {
  const modelId = selectSpeechToTextModel(config);
  if (modelId === undefined) {
    return undefined;
  }
  return config.providers.find((provider) => provider.modelId === modelId);
}

// Capability gate (AC1, ADR-0100 D1): resolves the STT provider to dictate against, or a clean
// VOICE_UNAVAILABLE RouteResult when no speech-to-text capability is configured, enabled, reachable,
// or backed by a provider record. Runs before any audio is read so a disabled deployment does zero
// audio work.
function selectDictationProvider(deps: UiHandlerDeps): ModelProviderConfig | RouteResult {
  const config = currentGatewayConfig(deps);
  const policyDisabled = isVoiceDisabledByPolicy(deps.env);
  const voice = resolveVoiceCapability(config ?? { providers: [] }, { policyDisabled });
  if (config === undefined || !voice.available || !voice.capabilities.speechToText) {
    return unavailable(deps);
  }
  return resolveSttProvider(config) ?? unavailable(deps);
}

function buildSttRequest(
  provider: ModelProviderConfig,
  validated: ValidatedAudio,
  deps: UiHandlerDeps,
  signal: AbortSignal,
  correlationId: string,
): SpeechToTextRequest {
  const egress = provider.egress ?? currentGatewayEgressConfig(deps);
  return {
    endpoint: provider.baseUrl,
    apiKey: provider.apiKey,
    ...(provider.apiKeyHeaderName !== undefined
      ? { apiKeyHeaderName: provider.apiKeyHeaderName }
      : {}),
    ...(provider.endpointStyle !== undefined ? { endpointStyle: provider.endpointStyle } : {}),
    ...(provider.apiVersion !== undefined ? { apiVersion: provider.apiVersion } : {}),
    modelId: provider.modelId,
    audio: validated.audio,
    mimeType: validated.mimeType,
    ...(validated.language !== undefined ? { language: validated.language } : {}),
    // Caller override, else the language-neutral domain prompt so in-domain proper nouns transcribe
    // correctly. Always present so a stock dictation still benefits from the domain vocabulary.
    prompt: validated.prompt ?? DEFAULT_DICTATION_PROMPT,
    ...(egress !== undefined ? { egress } : {}),
    signal,
    timeoutMs: provider.timeoutMs,
    log: deps.activityLog ?? processServerLogSink(),
    correlationId,
  };
}

// Success body: only the transcript and content-free provider metadata, redacted defensively. The
// audio buffer is not persisted and goes out of scope (AC3); no credential or base URL is present
// in this payload (AC4).
function transcriptResult(deps: UiHandlerDeps, value: SpeechToTextSuccess): RouteResult {
  return {
    status: 200,
    body: deps.redactor({
      transcript: value.transcript,
      ...(value.confidence !== undefined ? { confidence: value.confidence } : {}),
      ...(value.language !== undefined ? { language: value.language } : {}),
      ...(value.durationMs !== undefined ? { durationMs: value.durationMs } : {}),
    }),
  };
}

function voiceRequestCancelledResult(): RouteResult {
  return { status: 499, body: errorBody("REQUEST_CANCELLED", "Request was cancelled.") };
}

export async function handleVoiceTranscribe(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const provider = selectDictationProvider(deps);
  if (isRouteResult(provider)) {
    return provider;
  }
  const parsed = await readJsonObject(ctx.req);
  if (isRouteResult(parsed)) {
    return parsed;
  }
  const validated = validateRequest(parsed, deps, ctx);
  if (isRouteResult(validated)) {
    return validated;
  }
  const transcribe = deps.voiceTranscriptionRequest ?? requestSpeechToText;
  const cancellation = createRequestCancellation(ctx, "voice transcription request cancelled");
  try {
    const outcome = await transcribe(
      buildSttRequest(
        provider,
        validated,
        deps,
        cancellation.signal,
        ctx.correlationId ?? UNKNOWN_CORRELATION_ID,
      ),
    );
    if (cancellation.signal.aborted) return voiceRequestCancelledResult();
    return outcome.ok
      ? transcriptResult(deps, outcome.value)
      : providerErrorResult(deps, outcome.kind);
  } catch (error) {
    if (cancellation.signal.aborted) return voiceRequestCancelledResult();
    throw error;
  } finally {
    cancellation.dispose();
  }
}

// ---------------------------------------------------------------------------
// BFF assistant speech-output (synthesis) route (Issue #1558, Epic #1556, ADR-0095).
// `POST /api/voice/speak` synthesizes the visible assistant answer text into audible output through
// the Model Gateway text-to-speech adapter and returns the audio as base64 inside the standard JSON
// envelope. It is capability-gated: it synthesizes only when the resolved voice capability advertises
// speech output (AC1), and otherwise answers a deterministic, secret-free `VOICE_UNAVAILABLE` so the
// conversation degrades to text without breaking (AC4). The answer text rides inside the existing
// JSON + CSRF request envelope, so the server's state-changing-request invariant is preserved
// unchanged. The synthesized audio is held only in memory for the duration of the request and is
// never written to the evidence store, a side file, a log, or any on-disk location ("no raw generated
// audio persistence"). Provider base URLs, credentials, and the credential-tier persona → voice-id
// mapping never appear in any response (the voice id stays server-side), and every failure is a
// static, redacted envelope carrying no provider body, URL, path, or network detail.
// ---------------------------------------------------------------------------

// The upper bound on the answer text submitted for synthesis. It matches the OpenAI-compatible
// `/audio/speech` input ceiling: rather than truncate a longer answer (which would make the spoken
// output diverge from the visible text, breaking AC2), an over-long answer is rejected and the spoken
// layer degrades to text (AC4). The visible assistant text is always present in the transcript.
const MAX_SPEECH_INPUT_CHARS = 4096;

// Server-side allowlist of audio container MIME types the synthesis route will label a response with.
// The adapter resolves the type from the provider response, but the value handed to the browser is
// canonicalized against this closed set so no provider-controlled string crosses the BFF boundary; an
// unrecognized type falls back to the broadest-playback default.
const ALLOWED_SPEECH_MIME: ReadonlySet<string> = new Set([
  "audio/mpeg",
  "audio/ogg",
  "audio/aac",
  "audio/flac",
  "audio/wav",
  "audio/pcm",
]);
const DEFAULT_SPEECH_MIME = "audio/mpeg";

// Deterministic, secret-free disabled response for the synthesis route (AC1/AC4). Returned both when
// no speech-output capability is configured/enabled and when a configured provider cannot be resolved.
function speechUnavailable(deps: UiHandlerDeps): RouteResult {
  return {
    status: 503,
    body: deps.redactor(
      errorBody("VOICE_UNAVAILABLE", "Assistant speech output is not available."),
    ),
  };
}

// Static, secret-free mapping from a coded synthesis failure to an HTTP response. No provider body,
// URL, path, IP, or credential is ever interpolated — only fixed operator-safe text (AC4).
function speechProviderErrorResult(deps: UiHandlerDeps, kind: TextToSpeechErrorKind): RouteResult {
  if (kind === "rate-limited") {
    return {
      status: 429,
      body: deps.redactor(
        errorBody(
          "VOICE_RATE_LIMITED",
          "The speech-output provider is rate-limited. Retry shortly.",
        ),
      ),
    };
  }
  if (kind === "timeout") {
    return {
      status: 504,
      body: deps.redactor(errorBody("VOICE_TIMEOUT", "The speech-output request timed out.")),
    };
  }
  if (kind === "payload-too-large") {
    return {
      status: 413,
      body: deps.redactor(
        errorBody("PAYLOAD_TOO_LARGE", "The assistant response is too long for speech synthesis."),
      ),
    };
  }
  if (kind === "unsupported-model") {
    // The configured model is not available at the provider — effectively unavailable for synthesis.
    return speechUnavailable(deps);
  }
  return {
    status: 502,
    body: deps.redactor(
      errorBody(
        "VOICE_PROVIDER_ERROR",
        "The speech-output provider could not synthesize the audio.",
      ),
    ),
  };
}

// Capability gate (AC1): confirms speech output is configured, enabled, and reachable before any text
// is read, so a disabled deployment does zero synthesis work. Returns the active gateway config or a
// clean VOICE_UNAVAILABLE RouteResult.
function gateSpeechOutput(deps: UiHandlerDeps): GatewayConfig | RouteResult {
  const config = currentGatewayConfig(deps);
  const policyDisabled = isVoiceDisabledByPolicy(deps.env);
  const voice = resolveVoiceCapability(config ?? { providers: [] }, { policyDisabled });
  if (config === undefined || !voice.available || !voice.capabilities.speechOutput) {
    return speechUnavailable(deps);
  }
  return config;
}

interface ValidatedSpeech {
  readonly text: string;
  readonly persona?: VoicePersona;
}

function isVoicePersona(value: unknown): value is VoicePersona {
  return typeof value === "string" && (VOICE_PERSONAS as readonly string[]).includes(value);
}

// Validates the synthesis request: a non-empty bounded answer text and an optional persona drawn from
// the closed VOICE_PERSONAS set. Order: text presence → text length → persona.
function validateSpeakRequest(
  body: Record<string, unknown>,
  deps: UiHandlerDeps,
): ValidatedSpeech | RouteResult {
  const text = body.text;
  if (typeof text !== "string" || text.trim().length === 0) {
    return badRequest(deps, "INVALID_TEXT", "The text field must be a non-empty string.");
  }
  if (text.length > MAX_SPEECH_INPUT_CHARS) {
    return {
      status: 413,
      body: deps.redactor(
        errorBody("PAYLOAD_TOO_LARGE", "The assistant response is too long for speech synthesis."),
      ),
    };
  }
  if (body.persona !== undefined && !isVoicePersona(body.persona)) {
    return badRequest(deps, "INVALID_PERSONA", "The persona is not a supported voice persona.");
  }
  const speakable = toSpeakableText(text);
  if (speakable.length === 0) {
    return badRequest(deps, "INVALID_TEXT", "The text contains no speakable content.");
  }
  return {
    text: speakable,
    ...(isVoicePersona(body.persona) ? { persona: body.persona } : {}),
  };
}

interface SpeechTarget {
  readonly modelId: string;
  readonly voiceId: string;
}

// Resolves the model + provider voice id to synthesize with (Issue #1557 seam, ADR-0094 D6). A
// requested persona must resolve exactly; without a selection, the first explicitly mapped voice in
// canonical persona order is used. A speech-output capability without an explicit provider voice is
// unavailable rather than inheriting a provider-specific default. The resolved voice id stays
// server-side and never reaches a response.
function resolveSpeechTarget(
  config: GatewayConfig,
  persona: VoicePersona | undefined,
): SpeechTarget | undefined {
  if (persona !== undefined) {
    return selectVoicePersonaVoice(config, persona);
  }
  for (const candidate of VOICE_PERSONAS) {
    const mapped = selectVoicePersonaVoice(config, candidate);
    if (mapped !== undefined) {
      return mapped;
    }
  }
  return undefined;
}

// The audio container requested for interactive assistant speech. Opus (audio/ogg) is browser-playable
// and measured ~25-35% faster end-to-end than the previous mp3 default while transferring ~4x fewer
// bytes (e.g. for a short reply: opus ~1.1s / ~18KB vs mp3 ~1.4s / ~72KB against the live endpoint),
// which lowers both the synth-to-first-audio wait and the base64 inflation of the JSON envelope. The
// MIME stays inside the server ALLOWED_SPEECH_MIME allowlist (audio/ogg).
const INTERACTIVE_SPEECH_FORMAT = "opus" as const;
const INTERACTIVE_MAX_SPEECH_AUDIO_BYTES = 1_500_000;
// Raw 24 kHz PCM needs 48 KB per second. The buffered Opus cap above holds minutes of speech, but
// reusing it for the PCM stream cut off a normal long answer after roughly 31 seconds. Streaming
// holds no whole clip in memory; this bounded ceiling covers the longest accepted answer.
const STREAM_MAX_SPEECH_AUDIO_BYTES = 20_000_000;
const KEIKO_SPEECH_INSTRUCTIONS =
  "Speak in the same language as the input. Sound like a thoughtful colleague: warm, calm, " +
  "engaged, and emotionally aware without overacting. Use natural pacing, subtle emphasis, varied " +
  "intonation, and clear pronunciation. Favor careful articulation and moderate vocal effort over " +
  "simply getting louder. For a repetition, slow slightly and emphasize only the key words. Do not " +
  "add words, sound effects, or commentary.";

function buildTtsRequest(
  provider: ModelProviderConfig,
  target: SpeechTarget,
  validated: ValidatedSpeech,
  deps: UiHandlerDeps,
  signal: AbortSignal,
  correlationId: string,
): TextToSpeechRequest {
  const egress = provider.egress ?? currentGatewayEgressConfig(deps);
  const capability = findConfiguredCapability(
    currentGatewayConfig(deps) ?? { providers: [] },
    target.modelId,
  );
  return {
    endpoint: provider.baseUrl,
    apiKey: provider.apiKey,
    ...(provider.apiKeyHeaderName !== undefined
      ? { apiKeyHeaderName: provider.apiKeyHeaderName }
      : {}),
    ...(provider.endpointStyle !== undefined ? { endpointStyle: provider.endpointStyle } : {}),
    ...(provider.apiVersion !== undefined ? { apiVersion: provider.apiVersion } : {}),
    modelId: provider.modelId,
    input: validated.text,
    responseFormat: INTERACTIVE_SPEECH_FORMAT,
    maxAudioBytes: INTERACTIVE_MAX_SPEECH_AUDIO_BYTES,
    ...(capability?.supportsSpeechSynthesisInstructions === true
      ? { instructions: KEIKO_SPEECH_INSTRUCTIONS }
      : {}),
    voice: target.voiceId,
    ...(egress !== undefined ? { egress } : {}),
    signal,
    timeoutMs: provider.timeoutMs,
    log: deps.activityLog ?? processServerLogSink(),
    correlationId,
  };
}

// Success body: the synthesized audio as base64 plus a canonicalized audio MIME type. The audio is
// content-free synthesized speech of the already-visible assistant text and carries no credential or
// URL, so it is NOT passed through the secret redactor — redacting a multi-megabyte base64 blob would
// risk corrupting the audio with no security benefit. The MIME type is canonicalized against a closed
// server allowlist so no provider-controlled string crosses the boundary. The audio buffer goes out
// of scope after this response and is never persisted ("no raw generated audio persistence").
function speechResult(value: TextToSpeechSuccess): RouteResult {
  const mimeType = ALLOWED_SPEECH_MIME.has(value.mimeType) ? value.mimeType : DEFAULT_SPEECH_MIME;
  return {
    status: 200,
    body: { audio: Buffer.from(value.audio).toString("base64"), mimeType },
  };
}

interface ResolvedSpeak {
  readonly validated: ValidatedSpeech;
  readonly provider: ModelProviderConfig;
  readonly target: SpeechTarget;
}

// Shared front-matter for both speak routes: gate the capability, parse + validate the request, and
// resolve the provider + voice target. Returns the resolved request, or a RouteResult to return as-is.
async function resolveSpeakRequest(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<ResolvedSpeak | RouteResult> {
  const gated = gateSpeechOutput(deps);
  if (isRouteResult(gated)) {
    return gated;
  }
  const parsed = await readJsonObject(ctx.req);
  if (isRouteResult(parsed)) {
    return parsed;
  }
  const validated = validateSpeakRequest(parsed, deps);
  if (isRouteResult(validated)) {
    return validated;
  }
  const target = resolveSpeechTarget(gated, validated.persona);
  if (target === undefined) {
    return speechUnavailable(deps);
  }
  const provider = gated.providers.find((candidate) => candidate.modelId === target.modelId);
  if (provider === undefined) {
    return speechUnavailable(deps);
  }
  return { validated, provider, target };
}

export async function handleVoiceSpeak(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const resolved = await resolveSpeakRequest(ctx, deps);
  if (isRouteResult(resolved)) {
    return resolved;
  }
  const synthesize = deps.voiceSpeechRequest ?? requestTextToSpeech;
  const cancellation = createRequestCancellation(ctx, "voice speech request cancelled");
  try {
    const outcome = await synthesize(
      buildTtsRequest(
        resolved.provider,
        resolved.target,
        resolved.validated,
        deps,
        cancellation.signal,
        ctx.correlationId ?? UNKNOWN_CORRELATION_ID,
      ),
    );
    return outcome.ok ? speechResult(outcome.value) : speechProviderErrorResult(deps, outcome.kind);
  } finally {
    cancellation.dispose();
  }
}

// The streaming speak path requests raw PCM (the fastest provider format to first audio) and forwards
// the bytes to the browser un-buffered (no base64 JSON envelope) for AudioWorklet start-on-first-chunk
// playback. The buffered /api/voice/speak route stays as the universal fallback.
const STREAM_SPEECH_FORMAT = "pcm" as const;

function buildStreamTtsRequest(
  resolved: ResolvedSpeak,
  deps: UiHandlerDeps,
  signal: AbortSignal,
  correlationId: string,
): TextToSpeechRequest {
  return {
    ...buildTtsRequest(
      resolved.provider,
      resolved.target,
      resolved.validated,
      deps,
      signal,
      correlationId,
    ),
    responseFormat: STREAM_SPEECH_FORMAT,
    maxAudioBytes: STREAM_MAX_SPEECH_AUDIO_BYTES,
  };
}

function waitForResponseDrain(ctx: RouteContext, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const finish = (drained: boolean): void => {
      ctx.res.off("drain", onDrain);
      signal.removeEventListener("abort", onAbort);
      resolve(drained);
    };
    const onDrain = (): void => {
      finish(true);
    };
    const onAbort = (): void => {
      finish(false);
    };
    ctx.res.once("drain", onDrain);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

// Copies provider chunks until the provider ends, the response closes or the session ends.
async function copyAudio(
  ctx: RouteContext,
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
  authorityEnded: () => boolean,
): Promise<void> {
  const stopped = (): boolean => signal.aborted || authorityEnded();
  for (;;) {
    if (stopped()) return;
    const { done, value } = await reader.read();
    if (done || stopped()) return;
    if (!ctx.res.write(value) && !(await waitForResponseDrain(ctx, signal))) return;
  }
}

// Pipes provider audio while honoring ordinary Node response backpressure. A false write means
// "wait for drain", not "disconnect"; only the response close signal aborts synthesis.
async function pipeAudioStream(
  ctx: RouteContext,
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  deps: UiHandlerDeps,
  authorityEnded: () => boolean,
): Promise<void> {
  const reader = body.getReader();
  // A pending provider read ends with the response, whether or not the provider honors the signal;
  // a response that already closed releases it at once.
  const releaseReader = (): void => {
    reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", releaseReader, { once: true });
  if (signal.aborted) releaseReader();
  try {
    await copyAudio(ctx, reader, signal, authorityEnded);
  } catch (error) {
    if (!signal.aborted) {
      emitServerDiagnostic(
        deps.diagnostics,
        serverDiagnosticFromError({
          correlationId: ctx.correlationId ?? UNKNOWN_CORRELATION_ID,
          operation: "voice.speech.stream",
          source: "voice.speech",
          error,
          redact: (message: string): string => String(deps.redactor(message)),
        }),
      );
    }
  } finally {
    signal.removeEventListener("abort", releaseReader);
    try {
      await reader.cancel();
    } catch {
      // already released
    }
    if (!ctx.res.destroyed) ctx.res.end();
  }
}

export async function handleVoiceSpeakStream(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<HandlerOutcome> {
  const resolved = await resolveSpeakRequest(ctx, deps);
  if (isRouteResult(resolved)) {
    return resolved;
  }
  const cancellation = createRequestCancellation(ctx, "voice speech stream request cancelled");
  // ADR-0141: armed before synthesis, so a session that ends while the provider is still preparing
  // closes the response, which cancels the provider request through the response close.
  const authority = watchByteStreamAuthority(ctx.req, ctx.res, "speech-audio", ctx.correlationId);
  const synthesizeStream: (request: TextToSpeechRequest) => Promise<TextToSpeechStreamOutcome> =
    deps.voiceSpeechStreamRequest ?? requestTextToSpeechStream;
  try {
    const outcome = await synthesizeStream(
      buildStreamTtsRequest(
        resolved,
        deps,
        cancellation.signal,
        ctx.correlationId ?? UNKNOWN_CORRELATION_ID,
      ),
    );
    if (authority.check() || ctx.res.destroyed) {
      if (outcome.ok) await outcome.value.body.cancel().catch(() => undefined);
      return STREAMING;
    }
    if (!outcome.ok) {
      return speechProviderErrorResult(deps, outcome.kind);
    }
    const mimeType = ALLOWED_SPEECH_MIME.has(outcome.value.mimeType)
      ? outcome.value.mimeType
      : DEFAULT_SPEECH_MIME;
    ctx.res.writeHead(200, { "Content-Type": mimeType, "Cache-Control": "no-store" });
    await pipeAudioStream(ctx, outcome.value.body, cancellation.signal, deps, authority.check);
    return STREAMING;
  } finally {
    authority.stop();
    cancellation.dispose();
  }
}
