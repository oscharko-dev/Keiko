/**
 * Typed fetch wrapper for the 12 BFF routes (ADR-0011 D5).
 * Same-origin relative paths (/api/...). Parses the {error:{code,message}} envelope.
 * Never logs response bodies.
 */

import { admitDirectBrowserStreamAsync } from "./browser-stream-capacity";
import type { GitMergeConfirmation } from "@oscharko-dev/keiko-contracts/runtime/git-merge";
import { reinspectSessionAfterMutationRefusal } from "./bff-session-reinspection";

import type {
  BffError,
  GatewayModelsResponseWire,
  ChatConnectedScope,
  ChatGitChangeScope,
  ChatLocalKnowledgeScope,
  ChatResponse,
  ChatsResponse,
  ConversationMemoryRequestWire,
  ChatStatus,
  ChatRole,
  DesktopChatBootstrapResponse,
  DesktopChatSendResponse,
  EvidenceListEntry,
  EvidenceManifest,
  GroundedAnswer,
  GroundedAskRequest,
  FilesContentResponse,
  FilesMutationResponse,
  FilesPreviewResponse,
  FilesSearchResponse,
  FilesTreeResponse,
  GitDiffScope,
  GitRepositoryDiffResponse,
  GitRepositoryStatusResponse,
  GitHistoryResponse,
  GitRepositorySummary,
  GitRemotesResponse,
  GitSyncExecuteResponse,
  GitSyncOperation,
  GitSyncPreview,
  GatewayReadinessOptions,
  GatewayReadinessReport,
  GatewayReadinessSurface,
  EditorDocumentVersion,
  EditorCompletionContextSelectors,
  EditorCompletionWireRequest,
  EditorCompletionWireResponse,
  EditorCompletionWireTriggerKind,
  EditorInlineCompletionWireRequest,
  EditorInlineCompletionWireResponse,
  EditorInlineCompletionWireTriggerKind,
  EditorInlineCompletionTelemetryReport,
  EditorPatchApplyDecision,
  EditorPatchApplyWireRequest,
  EditorPatchApplyWireResponse,
  LanguageDiagnosticsResult,
  LanguageServiceCapabilities,
  LanguageDefinitionResult,
  LanguageHoverResult,
  LanguageReferencesResult,
  LanguageRenameApplyResult,
  LanguageRenamePrepareResult,
  LanguageSymbolResult,
  LanguageFormattingResult,
  LanguageFormattingOptions,
  LanguageCodeActionsResult,
  LanguageDiagnostic,
  LanguageRange,
  LanguageSignatureHelpResult,
  EditorAgentAction,
  EditorAgentActionQueuedResponse,
  EditorAgentActionResultRequest,
  EditorBufferSnapshotRequest,
  EditorBufferReleaseRequest,
  EditorAgentSessionSnapshot,
  EditorAgentSnapshotResponse,
  CostClass,
  GroundingLimits,
  MessageResponse,
  MessagesResponse,
  PurgeChatRequest,
  ModelCapability,
  NativeFileDialogCapability,
  NativeFileDialogRequest,
  NativeFileDialogResponse,
  PatchChatMessageBody,
  PatchMessageResponse,
  PromptEnhancementWireRequest,
  PromptEnhancementWireResponse,
  ProjectResponse,
  ProjectsResponse,
  RunReport,
  SafeGatewayConfig,
  VoiceCapabilityResolution,
  UpdatePreflightReport,
  UpdateRemediationActionRequest,
  UpdateRemediationStatusReport,
  UpdateRemediationStatusRequest,
  UpdateRestartVerificationRequest,
  UpdateSession,
  UpdateSessionStatus,
  WorkspaceSummary,
  WorkflowStatus,
  WorkflowsResponse,
} from "./types";
import type {
  CodingWorkbenchIssuePreviewResponseWire,
  CodingWorkbenchIssuePreviewRequestWire,
  CodingWorkbenchMode,
  GitHubIssueReaderAuthorizationWire,
  UpdateGitHubIssueReaderAuthorizationWire,
  GitCommitChangeSummary,
  GitCommitIntentAnalysis,
  GitCommitMessageValidation,
  GitCommitMessageViolationCode,
  GitDeliveryExecutionNote,
  GitDeliveryActionSheet,
  GitDeliveryActionSheetRequest,
  GitDeliveryApprovalClaim,
  EditorHotExitSnapshotV1,
  EditorHotExitWriteResponse,
  KnowledgeCitationEditorTargetRequest,
  KnowledgeCitationEditorTargetResponse,
  PdfCitationPreviewOpenResponse,
  PdfCitationPreviewSelection,
  PdfCitationPreviewStatusRequest,
  PdfCitationPreviewStatusResponse,
  VoicePersona,
  GitRepositoryValidation,
  WorkspaceSearchRequest,
  WorkspaceSearchResponse,
  WorkspaceReplaceApplyRequest,
  WorkspaceReplaceApplyResponse,
  WorkspaceReplacePreviewRequest,
  WorkspaceReplacePreviewResponse,
  WorkspaceSymbolSearchRequest,
  WorkspaceSymbolSearchResponse,
  LanguageCallHierarchyResult,
  LanguageInlayHintsResult,
  ManagedLspConfigurationSummary as ManagedLspConfigurationSummaryContract,
  ManagedLspControlAction,
  ManagedLspControlRequest,
  ManagedLspControlResponse,
  ManagedLspControlSuccessResult,
  ManagedLspSemanticTokenResponse,
  EditorM11SettingsMutation,
  EditorM11SettingsMutationOk,
  EditorM11SettingsMutationResult,
  EditorM11SettingsSnapshot,
  EditorM11ProfileMutation,
  EditorM11ProfileMutationResult,
  EditorM11ProfilesSnapshot,
  EditorLocalHistoryEntry,
  WorkspaceProfileExportResult,
  WorkspaceProfileImportApply,
  WorkspaceProfileImportPreview,
  EditorM7WorkspaceSnippetMutation,
  EditorM7WorkspaceSnippetMutationResult,
  EditorM7WorkspaceSnippetSnapshot,
  GitEditorBlameResponse,
  GitEditorDiffResponse,
  GitEditorDiffScope,
  GatewayUnsupportedDiscoveredModel,
} from "@oscharko-dev/keiko-contracts";
import {
  isActivityLogReadinessSnapshot,
  isCredentialCustodyState,
  isParallelSessionLimit,
  isMemoryReadinessSnapshot,
  isServerInstanceId,
  classifyInvalidActivityLogReadiness,
  type ClientModuleLoadFailure,
  type HealthDiagnosticsInvalidReason,
  type HealthResponse,
} from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import type { JourneyOutcome } from "@oscharko-dev/keiko-contracts/runtime/git-journey-outcome";
import type { PrDescriptionLanguage } from "@oscharko-dev/keiko-contracts/runtime/pr-description";
import type {
  PrDescriptionApplicationReason,
  PrDescriptionApplicationStatus,
} from "@oscharko-dev/keiko-contracts/runtime/pr-description-application";
import { reportClientDiagnostic } from "./client-diagnostics";
import { clientErrorEvidence } from "./client-error-evidence";
import { coalescedFetch, mayJoinInflightRead } from "./inflight-reads";
import { readStoredLocale, translate } from "./i18n";
import {
  buildBffHeaders,
  CORRELATION_HEADER,
  newClientCorrelationId,
  recordResponseCorrelationId,
  responseCorrelationIdOf,
} from "./bff-correlation";
import {
  isGitCloneKept,
  isInconclusiveReadinessProbe,
  type GitCloneKept,
  DESKTOP_CHAT_STREAM_EVENT_TYPES,
  type ChatContextStatusWire,
  type DesktopChatCreateRequestWire,
  type DesktopChatSendRequestWire,
  type ConversationAttachmentUploadRequestWire,
  type AttachmentTextRequestWire,
  type AttachmentTextResponseWire,
  type ConversationAttachmentUploadResponseWire,
  type DesktopChatStreamDoneEvent,
  type DesktopChatStreamEvent,
  type DesktopChatStreamErrorEvent,
  type DesktopChatStreamEventType,
  type DesktopChatStreamReadConsentEvent,
  type DesktopChatStreamToolExchangeEvent,
  type DesktopChatStreamWriteApprovalEvent,
  type DesktopChatModelStatusState,
  type DesktopChatModelStatusView,
  type DesktopChatStreamModelProgressEvent,
  type GitChangeConnectResponse,
  type GitChangeRefreshResponse,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  DEFAULT_GROUNDING_LIMITS,
  EDITOR_COMPLETION_SCHEMA_VERSION,
  EDITOR_INLINE_COMPLETION_SCHEMA_VERSION,
  EDITOR_INLINE_COMPLETION_TELEMETRY_SCHEMA_VERSION,
  EDITOR_PATCH_APPLY_SCHEMA_VERSION,
} from "./types";
// Runtime primitives shared with `./coding-workbench-lazy-fetchers.ts`: both files import them
// from this leaf module instead of one importing them from the other, so `api.ts`'s
// `await import("./coding-workbench-lazy-fetchers")` below is never a load-order-sensitive cycle
// (review finding, epic #3384 final-audit F18). `api.ts` re-exports every name here so no existing
// caller of `./api` needs to change.
import {
  ApiError,
  GITHUB_ISSUE_BINDING_ID_MAX_CHARS,
  isBoundedText,
  isRecordValue,
} from "./api-shared-primitives";
import { withWorkbenchSlot } from "./workbench-slot";
import { secureRandomId } from "./secure-random";

export { ApiError, GITHUB_ISSUE_BINDING_ID_MAX_CHARS, isBoundedText, isRecordValue };
export { SHA256_HEX } from "./api-shared-primitives";

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

type ResponseValidator = (value: unknown) => GitRepositoryValidation;

function validateBffResponse<T>(
  path: string,
  value: unknown,
  validator: ResponseValidator,
  correlationId: string | null = null,
): T {
  const validation = validator(value);
  if (validation.ok) return value as T;
  const reason = validation.reasons[0] ?? "unknown validation failure";
  const error = new ApiError(
    "CONTRACT_VALIDATION_FAILED",
    `BFF response for ${path} failed contract validation: ${reason}`,
    502,
  );
  if (correlationId !== null) error.correlationId = correlationId;
  throw error;
}

// GEN-RES-FETCH-001 — reads against the loopback BFF must not hang the UI when the BFF
// stalls (a GET still pending after 15s is a failure, not a slow success; the browser's
// own network timeout is minutes). State-changing requests keep NO default deadline —
// long-running mutations (git operations, index builds) are legitimate — and a
// caller-supplied signal is COMBINED with the deadline, never replaced by it.
const DEFAULT_READ_TIMEOUT_MS = 15_000;

// `AbortSignal.any` is the newest API this file would otherwise require: Chrome/Edge 116,
// Firefox 124, Safari 17.4 — well above the browsers Keiko declares support for. Rather than raise
// the support floor for one convenience combinator, this reproduces it: the fallback costs a
// handful of lines and keeps Firefox 111-123 and Safari 16.4-17.3 users on a working app instead of
// a `TypeError` at the first read request.
//
// The feature test reads `any` through an indexed type rather than `typeof AbortSignal.any`,
// because TypeScript's lib types declare it as always present — the direct check is a condition the
// compiler believes can never be false, which `no-unnecessary-condition` rejects. The runtime, on
// an older engine, disagrees; that gap is the entire reason this function exists.
function combineAbortSignals(caller: AbortSignal, deadline: AbortSignal): AbortSignal {
  // The parameter type must match lib.dom's own `any(signals: AbortSignal[])` EXACTLY. Declaring it
  // `readonly AbortSignal[]` here looks harmless and stricter, but it makes the two signatures
  // non-comparable (readonly is not assignable to mutable), so the assertion fails TS2352 — caught
  // by `next build`'s type check, which is a separate pass from `npm run typecheck`.
  const native = (AbortSignal as { any?: (signals: AbortSignal[]) => AbortSignal }).any;
  if (typeof native === "function") return native.call(AbortSignal, [caller, deadline]);

  const combined = new AbortController();
  const sources = [caller, deadline];
  // `once` is not enough on its own: the LOSING source keeps its listener until it aborts, and a
  // caller signal can outlive the request. Aborting the combined controller detaches both.
  const detach = new AbortController();
  for (const source of sources) {
    if (source.aborted) {
      combined.abort(source.reason);
      detach.abort();
      return combined.signal;
    }
    source.addEventListener(
      "abort",
      () => {
        combined.abort(source.reason);
        detach.abort();
      },
      { once: true, signal: detach.signal },
    );
  }
  return combined.signal;
}

function withReadDeadline(
  init: RequestInit | undefined,
  isStateChanging: boolean,
  readTimeoutMs = DEFAULT_READ_TIMEOUT_MS,
): AbortSignal | null {
  if (isStateChanging) return init?.signal ?? null;
  const deadline = AbortSignal.timeout(readTimeoutMs);
  const caller = init?.signal;
  return caller === undefined || caller === null ? deadline : combineAbortSignals(caller, deadline);
}

function fetchJsonHeaders(
  init: RequestInit | undefined,
  isStateChanging: boolean,
  correlationId: string | undefined,
): HeadersInit {
  if (correlationId !== undefined) return buildBffHeaders(init, correlationId);
  return {
    Accept: "application/json",
    ...(isStateChanging ? { "Content-Type": "application/json" } : {}),
    ...(isStateChanging ? { "X-Keiko-CSRF": "1" } : {}),
    ...init?.headers,
  };
}

async function fetchJson<T>(
  path: string,
  init?: RequestInit,
  validator?: ResponseValidator,
  correlationId?: string,
  readTimeoutMs?: number,
  shareInflight = false,
): Promise<T> {
  const method = (init?.method ?? "GET").toUpperCase();
  const isStateChanging = method !== "GET" && method !== "HEAD";
  const res = await coalescedFetch(
    path,
    {
      ...init,
      signal: withReadDeadline(init, isStateChanging, readTimeoutMs),
      headers: fetchJsonHeaders(init, isStateChanging, correlationId),
    },
    { joinable: mayJoinInflightRead({ shareInflight, correlationId, signal: init?.signal }) },
  );

  if (!res.ok) throw await bffFailure(res, method, path);

  if (res.status === 204) {
    return undefined as T;
  }

  const value = (await res.json()) as unknown;
  const responseCorrelationId = res.headers.get(CORRELATION_HEADER);
  recordResponseCorrelationId(value, responseCorrelationId);
  return validator === undefined
    ? (value as T)
    : validateBffResponse<T>(path, value, validator, responseCorrelationId);
}

// The `ApiError` for a non-2xx BFF response: code and message from the `{ error }` envelope when it
// parses, the generic HTTP line otherwise (never the body). RB-6: the correlation header is the
// transport's own record of the id; the envelope carries the same id when a route writes it into
// the body. Either ties this failure to one redacted server diagnostic (#3385 — a refused issue
// preview names its correlation id in the UI state).
async function bffFailure(res: Response, method = "GET", path?: string): Promise<ApiError> {
  let code = "INTERNAL";
  let message = `HTTP ${res.status.toString()}`;
  let envelopeCorrelationId: string | undefined;
  let keptClone: GitCloneKept | undefined;
  try {
    const envelope = (await res.json()) as BffError & {
      readonly error: { readonly correlationId?: unknown; readonly keptClone?: unknown };
    };
    code = envelope.error.code;
    message = envelope.error.message;
    envelopeCorrelationId =
      typeof envelope.error.correlationId === "string" ? envelope.error.correlationId : undefined;
    keptClone = isGitCloneKept(envelope.error.keptClone) ? envelope.error.keptClone : undefined;
  } catch {
    // parse failure — keep generic message, never log body
  }
  const error = new ApiError(code, message, res.status);
  if (keptClone !== undefined) error.keptClone = keptClone;
  const correlationId = res.headers.get(CORRELATION_HEADER) ?? envelopeCorrelationId;
  if (correlationId !== undefined) error.correlationId = correlationId;
  await reinspectSessionAfterMutationRefusal(error, method, path);
  return error;
}

async function fetchBinary(path: string, init?: RequestInit): Promise<Uint8Array> {
  const method = (init?.method ?? "GET").toUpperCase();
  const isStateChanging = method !== "GET" && method !== "HEAD";
  const res = await fetch(path, {
    ...init,
    cache: "no-store",
    signal: withReadDeadline(init, isStateChanging),
    headers: {
      Accept: "application/pdf",
      ...(isStateChanging ? { "Content-Type": "application/json" } : {}),
      ...(isStateChanging ? { "X-Keiko-CSRF": "1" } : {}),
      ...init?.headers,
    },
  });

  if (!res.ok) {
    let code = "INTERNAL";
    let message = `HTTP ${res.status.toString()}`;
    try {
      const envelope = (await res.json()) as BffError;
      code = envelope.error.code;
      message = envelope.error.message;
    } catch {
      // parse failure — keep generic message, never log body
    }
    throw new ApiError(code, message, res.status);
  }

  return new Uint8Array(await res.arrayBuffer());
}

// ---------------------------------------------------------------------------
// Route 1 — health
// ---------------------------------------------------------------------------

/**
 * `GET /api/health` as the UI trusts it. `diagnostics` is kept only when it passes the closed
 * readiness contract (#3532). Present invalid diagnostics retain a body-free marker, so the
 * workspace can report degraded evidence without rendering an untrusted server value.
 */
export type HealthSnapshot = Omit<HealthResponse, "diagnostics"> & {
  readonly diagnostics?: HealthResponse["diagnostics"];
  readonly diagnosticsInvalid?: true;
  readonly diagnosticsInvalidReason?: HealthDiagnosticsInvalidReason;
  /** The server sent a credential custody value that is not one of the closed states (#4358). */
  readonly credentialCustodyInvalid?: true;
};

export async function fetchHealth(correlationId?: string): Promise<HealthSnapshot> {
  const response = await fetchJson<
    Omit<
      HealthResponse,
      "diagnostics" | "memory" | "credentialCustody" | "parallelSessionLimit"
    > & {
      readonly diagnostics?: unknown;
      readonly memory?: unknown;
      readonly credentialCustody?: unknown;
      readonly parallelSessionLimit?: unknown;
    }
  >("/api/health", undefined, undefined, correlationId);
  const { diagnostics, memory, instanceId, credentialCustody, parallelSessionLimit, ...health } =
    response;
  // The server instance identity is kept only in its closed shape; anything else is dropped (#4370).
  let snapshot: HealthSnapshot = isServerInstanceId(instanceId)
    ? { ...health, instanceId }
    : health;
  // Both diagnostics branches build on `snapshot`, not `health`: rebuilding from `health` would drop
  // the instance identity from every real response, which always carries diagnostics (#4370).
  if (isActivityLogReadinessSnapshot(diagnostics)) snapshot = { ...snapshot, diagnostics };
  else if (diagnostics !== undefined)
    snapshot = {
      ...snapshot,
      diagnosticsInvalid: true,
      diagnosticsInvalidReason: classifyInvalidActivityLogReadiness(diagnostics),
    };
  if (isMemoryReadinessSnapshot(memory)) snapshot = { ...snapshot, memory };
  // Credential custody is kept only as one of its closed states; any other value is dropped and
  // marked, so the workspace shows nothing for it and reports it once (#4358).
  // The parallel-session limit is kept only in its closed range; the workspace defaults otherwise.
  if (isParallelSessionLimit(parallelSessionLimit))
    snapshot = { ...snapshot, parallelSessionLimit };
  if (isCredentialCustodyState(credentialCustody)) snapshot = { ...snapshot, credentialCustody };
  else if (credentialCustody !== undefined) {
    snapshot = { ...snapshot, credentialCustodyInvalid: true };
  }
  recordResponseCorrelationId(snapshot, responseCorrelationIdOf(response) ?? null);
  return snapshot;
}

// The Coding Workbench provider profile fetchers (sidecar gateway + Codex subscription) used
// to live here. They moved to `./coding-workbench-provider-api` because their contract validators
// transitively value-import from `coding-workbench` / `coding-workbench-evidence`, and this
// module is first-load-reachable from the desktop shell — see issue #2639.

// ---------------------------------------------------------------------------
// Update preflight
// ---------------------------------------------------------------------------

export async function fetchStartupUpdatePreflight(): Promise<UpdatePreflightReport> {
  return fetchJson("/api/update/preflight", { cache: "no-store" });
}

export async function checkUpdatePreflight(): Promise<UpdatePreflightReport> {
  return fetchJson("/api/update/preflight/check", { method: "POST", cache: "no-store" });
}

export async function fetchUpdateSessionStatus(): Promise<UpdateSessionStatus> {
  return fetchJson("/api/update/session", { cache: "no-store" });
}

/**
 * Opaque, one-use authority issued by the preflight producer.  The browser must
 * never reconstruct a target version or carry a claim over to a later retry.
 */
export interface UpdateSessionClaimRequest {
  readonly candidateId: string;
  readonly confirmationDigest: string;
  readonly executionToken: string;
  readonly requestId?: string | undefined;
}

export async function startUpdateSession(input: UpdateSessionClaimRequest): Promise<UpdateSession> {
  return fetchJson("/api/update/session", {
    method: "POST",
    cache: "no-store",
    body: JSON.stringify(input),
  });
}

export async function cancelUpdateSession(): Promise<UpdateSession> {
  return fetchJson("/api/update/session", { method: "DELETE", cache: "no-store" });
}

export async function verifyUpdateRestart(
  input: UpdateRestartVerificationRequest = {},
): Promise<UpdateSession> {
  return fetchJson("/api/update/session/verify-restart", {
    method: "POST",
    cache: "no-store",
    body: JSON.stringify(input),
  });
}

export async function fetchUpdateRemediationStatus(): Promise<UpdateRemediationStatusReport> {
  return fetchJson("/api/update/remediation", { cache: "no-store" });
}

export async function prepareUpdateRemediationStatus(
  input: UpdateRemediationStatusRequest,
): Promise<UpdateRemediationStatusReport> {
  return fetchJson("/api/update/remediation/status", {
    method: "POST",
    cache: "no-store",
    body: JSON.stringify(input),
  });
}

export async function runUpdateRemediationAction(
  input: UpdateRemediationActionRequest,
): Promise<UpdateRemediationStatusReport> {
  return fetchJson("/api/update/remediation/actions", {
    method: "POST",
    cache: "no-store",
    body: JSON.stringify(input),
  });
}

// ---------------------------------------------------------------------------
// Route 2 — config
// ---------------------------------------------------------------------------

interface FetchConfigResponse {
  readonly config: SafeGatewayConfig | null;
  readonly configPresent: boolean;
  readonly effectiveGroundingLimits: GroundingLimits;
}

let configRequest: Promise<FetchConfigResponse> | undefined;

export function resetConfigRequestCache(): void {
  configRequest = undefined;
}

export async function fetchConfig(): Promise<FetchConfigResponse> {
  configRequest ??= fetchJson<{
    config: SafeGatewayConfig | null;
    configPresent: boolean;
    effectiveGroundingLimits?: GroundingLimits;
  }>("/api/config")
    .then((raw) => ({
      config: raw.config,
      configPresent: raw.configPresent,
      effectiveGroundingLimits: raw.effectiveGroundingLimits ?? DEFAULT_GROUNDING_LIMITS,
    }))
    .finally(() => {
      configRequest = undefined;
    });
  return configRequest;
}

export type { FetchConfigResponse };

// ---------------------------------------------------------------------------
// Route 3 — models
// ---------------------------------------------------------------------------

interface InflightModelsRequest {
  readonly promise: Promise<GatewayModelsResponseWire>;
  readonly correlationId: string | undefined;
}

let modelsRequest: InflightModelsRequest | undefined;

export function resetModelRequestCache(): void {
  modelsRequest = undefined;
  modelsRefreshRequest = undefined;
}

let modelsRefreshRequest: InflightModelsRequest | undefined;

export async function fetchModels(
  correlationId?: string,
  refreshCatalog = false,
  startup?: { readonly waitForStartup: true; readonly signal: AbortSignal },
): Promise<GatewayModelsResponseWire> {
  if (startup !== undefined) {
    return fetchJson<GatewayModelsResponseWire>(
      "/api/models?settleStartup=1",
      { cache: "no-store", signal: startup.signal },
      undefined,
      correlationId,
      600_000,
    );
  }
  const candidates = refreshCatalog
    ? [modelsRefreshRequest]
    : [modelsRefreshRequest, modelsRequest];
  // A shared request can name only the correlation actually sent to the BFF.
  const active = candidates.find(
    (request) => request !== undefined && request.correlationId === correlationId,
  );
  if (active === undefined) {
    const pending = fetchJson<GatewayModelsResponseWire>(
      refreshCatalog ? "/api/models?refresh=1" : "/api/models",
      {
        cache: "no-store",
        ...(refreshCatalog ? { headers: { "X-Keiko-CSRF": "1" } } : {}),
      },
      undefined,
      correlationId,
    ).finally(() => {
      if (modelsRequest?.promise === pending) modelsRequest = undefined;
      if (modelsRefreshRequest?.promise === pending) modelsRefreshRequest = undefined;
    });
    const request = { promise: pending, correlationId };
    if (refreshCatalog) modelsRefreshRequest = request;
    else modelsRequest = request;
    return pending;
  }
  return active.promise;
}

// ---------------------------------------------------------------------------
// Voice capability (Issue #493, Epic #491)
// ---------------------------------------------------------------------------

// Reads the content-free voice capability resolution the UI consults before rendering any voice
// affordance. The response carries only enum literals and booleans — never a provider base URL,
// credential, or model id — so it is safe to read and display (AC4/AC5). When voice is unavailable
// the resolution reports `available: false` with a `profile` of "none", and the UI renders no
// voice affordance at all (AC1).
let voiceCapabilityRequest: Promise<{ voice: VoiceCapabilityResolution }> | undefined;
const voiceCapabilityInvalidationListeners = new Set<() => void>();
const VOICE_CAPABILITY_INVALIDATION_ERROR = "Voice capability invalidation listener failed.";

export function clearVoiceCapabilityCacheForTests(): void {
  voiceCapabilityRequest = undefined;
}

export function subscribeVoiceCapabilityInvalidation(listener: () => void): () => void {
  voiceCapabilityInvalidationListeners.add(listener);
  return (): void => {
    voiceCapabilityInvalidationListeners.delete(listener);
  };
}

function invalidateVoiceCapability(): void {
  voiceCapabilityRequest = undefined;
  let listenerFailed = false;
  const listeners = [...voiceCapabilityInvalidationListeners];
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      listenerFailed = true;
    }
  }
  if (listenerFailed) window.reportError(new Error(VOICE_CAPABILITY_INVALIDATION_ERROR));
}

export async function fetchVoiceCapability(): Promise<{ voice: VoiceCapabilityResolution }> {
  if (voiceCapabilityRequest === undefined) {
    const pending = fetchJson<{ voice: VoiceCapabilityResolution }>("/api/voice/capability");
    const cached = pending.catch((error: unknown) => {
      if (voiceCapabilityRequest === cached) {
        voiceCapabilityRequest = undefined;
      }
      throw error;
    });
    voiceCapabilityRequest = cached;
  }
  return voiceCapabilityRequest;
}

// Issue #495, Epic #491 — controlled composer dictation. Posts one short audio clip to the local
// BFF speech-to-text route (Issue #494) and returns its transcript. The audio rides as base64 inside
// the standard JSON + CSRF envelope `fetchJson` already applies, so the server's "state-changing
// requests must be JSON and carry the CSRF guard" invariant is preserved — the browser never sets a
// raw audio body or reaches a model directly. The request carries only the audio bytes plus
// content-free metadata; the response carries only the transcript and content-free provider metadata
// (never a provider base URL, credential, or model id — AC4/AC5, by construction on the BFF side).
export interface VoiceTranscriptionRequest {
  // Base64-encoded audio bytes (no `data:` URI prefix, no whitespace).
  readonly audio: string;
  // Audio container MIME type the BFF accepts (e.g. "audio/webm"); parameters such as `;codecs=opus`
  // are stripped server-side before the allowlist check.
  readonly mimeType: string;
  // Optional declared clip length in milliseconds (positive integer within the dictation limit).
  readonly durationMs?: number;
  // Optional BCP-47 language tag hint for the provider.
  readonly language?: string;
  // Optional short domain-keyword prompt (length-bounded server-side) to bias transcription toward
  // in-domain proper nouns / identifiers. Omitted lets the BFF apply its language-neutral default.
  readonly prompt?: string;
}

export interface VoiceTranscriptionResult {
  readonly transcript: string;
  readonly confidence?: number;
  readonly language?: string;
  readonly durationMs?: number;
}

export async function transcribeDictation(
  input: VoiceTranscriptionRequest,
): Promise<VoiceTranscriptionResult> {
  return fetchJson<VoiceTranscriptionResult>("/api/voice/transcribe", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

// Issue #1558, Epic #1556 — assistant speech output. Posts the visible assistant answer text to the
// local BFF synthesis route (Issue #1558) and returns the synthesized audio as base64 inside the
// standard JSON + CSRF envelope `fetchJson` already applies. The browser never reaches a provider
// directly and never sees a provider base URL, credential, or voice id (content-free on the BFF
// side). The request is abortable so a stop / mute / session switch cancels pending provider work
// (AC3); on abort `fetch` throws and the caller treats it as a silent cancel rather than a failure.
export interface VoiceSpeechRequest {
  // The exact assistant answer text shown in the transcript, so the spoken output cannot diverge from
  // the visible text (AC2).
  readonly text: string;
  // Issue #1559 — the selected product voice persona ("male" | "female" | "neutral"). Content-free: the
  // server resolves the actual voice id from this enum and the configured provider; the browser never
  // sees or sends a voice id. Optional lets the server choose the first explicit persona mapping;
  // synthesis fails closed when the speech-output provider maps no voice.
  readonly persona?: VoicePersona;
}

export interface VoiceSpeechResult {
  // Base64-encoded synthesized audio bytes (no `data:` URI prefix).
  readonly audio: string;
  // The audio container MIME type to label the decoded blob with (e.g. "audio/mpeg").
  readonly mimeType: string;
}

// `correlationId` joins the request to the read-aloud preparation the caller reported under it.
export async function synthesizeAssistantSpeech(
  input: VoiceSpeechRequest,
  signal?: AbortSignal,
  correlationId?: string,
): Promise<VoiceSpeechResult> {
  return fetchJson<VoiceSpeechResult>(
    "/api/voice/speak",
    {
      method: "POST",
      body: JSON.stringify(input),
      ...(signal === undefined ? {} : { signal }),
    },
    undefined,
    correlationId,
  );
}

// Streaming synthesis: returns the raw Response so the caller can read `response.body` as PCM chunks
// (AudioWorklet playback). The same CSRF + JSON-request envelope applies; a non-2xx is parsed into an
// ApiError exactly like fetchJson so the caller can fall back to the buffered route. Abortable — on a
// stop / mute / barge-in the fetch throws and the caller treats it as a silent cancel.
export async function streamAssistantSpeech(
  input: VoiceSpeechRequest,
  signal?: AbortSignal,
  requestCorrelationId?: string,
): Promise<Response> {
  const correlationId = requestCorrelationId ?? newClientCorrelationId();
  const res = await fetch("/api/voice/speak/stream", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Keiko-CSRF": "1",
      [CORRELATION_HEADER]: correlationId,
      Accept: "audio/pcm",
    },
    body: JSON.stringify(input),
    ...(signal === undefined ? {} : { signal }),
  }).catch((cause: unknown) => {
    if (isRecordValue(cause) && cause["name"] === "AbortError") throw cause;
    const failure = new ApiError("NETWORK_ERROR", "Speech streaming could not be reached.", 0);
    failure.correlationId = correlationId;
    throw failure;
  });
  if (!res.ok) {
    const error = await bffFailure(res, "POST", "/api/voice/speak/stream");
    error.correlationId ??= correlationId;
    throw error;
  }
  return res;
}

export interface GatewaySetupInput {
  readonly baseUrl?: string | undefined;
  readonly apiKey?: string | undefined;
  readonly apiKeyHeaderName?: string | undefined;
  readonly timeoutMs?: number;
  readonly deploymentNames?: readonly string[];
  readonly imageInputModelIds?: readonly string[];
  /** Embedding-kind ids a config upload asserts so a fresh setup never chat-probes them. */
  readonly embeddingModelIds?: readonly string[];
  readonly workflowEligibleModelIds?: readonly string[];
  readonly voiceBaseUrl?: string;
  readonly voiceApiKey?: string;
  readonly voiceApiKeyHeaderName?: string;
  /** Generic endpoint protocol, persisted verbatim on rebuilt providers (#3042). */
  readonly endpointStyle?: string;
  readonly apiVersion?: string;
  readonly voiceModelId?: string;
  readonly voiceSpeechToTextModelId?: string;
  readonly voiceRealtimeModelId?: string;
  readonly voiceRealtimeTranscriptionModelId?: string;
  readonly voiceSupportsSemanticTurnDetection?: boolean;
  readonly voiceSupportsSpeechSynthesisInstructions?: boolean;
  readonly voiceSpeechOutputModelId?: string;
  readonly voiceOutputVoiceId?: string;
  readonly voiceProviderLocality?: string;
  readonly voiceTimeoutMs?: number;
  /** Voice endpoint protocol imported from a config upload, persisted verbatim (#3037). */
  readonly voiceEndpointStyle?: string;
  readonly voiceApiVersion?: string;
  readonly voiceRealtimeAuthMode?: string;
  readonly figmaAccessToken?: string;
  readonly preserveExisting?: boolean;
}

export interface GatewaySetupResponse {
  readonly ok: true;
  readonly testedModelId: string;
  readonly testedModelIds: readonly string[];
  readonly skippedModelIds?: readonly string[];
  // Models the gateway offered that setup will not use, with the reason it declared, plus embedding
  // models that failed their setup probe (kept when their role was asserted, dropped when it was
  // only inferred). Absent when there is nothing to report.
  readonly unsupportedModels?: readonly GatewayUnsupportedDiscoveredModel[];
  readonly unverifiedEmbeddingModelIds?: readonly string[];
  readonly droppedEmbeddingModelIds?: readonly string[];
  /** Chat models retained after a transient setup failure; they need a successful re-check. */
  readonly unverifiedChatModelIds?: readonly string[];
  readonly providerCount: number;
  readonly models: ModelCapability[];
  readonly config: SafeGatewayConfig;
}

const GATEWAY_SETUP_NETWORK_ERROR_MESSAGE =
  "Keiko could not reach the local setup service while testing credentials. Check that Keiko is still running, then retry.";

function isFetchNetworkError(error: unknown): boolean {
  return (
    error instanceof TypeError &&
    /(?:failed to fetch|fetch failed|load failed|networkerror)/iu.test(error.message)
  );
}

export async function setupGateway(body: GatewaySetupInput): Promise<GatewaySetupResponse> {
  let response: GatewaySetupResponse;
  try {
    response = await fetchJson<GatewaySetupResponse>("/api/gateway/setup", {
      method: "POST",
      body: JSON.stringify(body),
    });
  } catch (error) {
    if (isFetchNetworkError(error)) {
      throw new ApiError("GATEWAY_SETUP_NETWORK_ERROR", GATEWAY_SETUP_NETWORK_ERROR_MESSAGE, 0);
    }
    throw error;
  }
  resetConfigRequestCache();
  resetModelRequestCache();
  invalidateVoiceCapability();
  return response;
}

export async function runGatewayReadiness(
  modelId?: string,
  options?: GatewayReadinessOptions,
  signal?: AbortSignal,
): Promise<GatewayReadinessReport> {
  return fetchJson<GatewayReadinessReport>("/api/gateway/readiness", {
    method: "POST",
    body: JSON.stringify({
      ...(modelId === undefined ? {} : { modelId }),
      ...(options === undefined ? {} : { options }),
    }),
    ...(signal === undefined ? {} : { signal }),
  });
}

/**
 * Activates one chat model from a surface other than the Settings list. It is the same route and
 * the same basic-chat readiness check Settings > Models runs (ADR-0171 D2); the surface only tells
 * the Activity Log where the person asked for it. Resolves to the chat probe's verdict; a probe that
 * reached none (a timeout, a transient overload, an unreachable gateway; the server reports those as
 * `failed` with a closed warning) is "inconclusive", never a failure (the contract
 * leaves `conversationReady` absent for it).
 */
export async function activateChatModelFromSurface(
  modelId: string,
  surface: GatewayReadinessSurface,
  signal?: AbortSignal,
): Promise<"passed" | "failed" | "inconclusive"> {
  const report = await runGatewayReadiness(modelId, { surface }, signal);
  const chat = report.probes.find((probe) => probe.name === "chat");
  if (chat === undefined || isInconclusiveReadinessProbe(chat)) return "inconclusive";
  return chat.status === "passed" || chat.status === "failed" ? chat.status : "inconclusive";
}

export interface ChatModelDeactivation {
  readonly modelId: string;
  readonly outcome: "deactivated" | "not-activated";
}

/** Takes an activated chat model out of use again; it sends nothing to the provider. */
export async function deactivateChatModel(modelId: string): Promise<ChatModelDeactivation> {
  return fetchJson<ChatModelDeactivation>("/api/gateway/readiness/deactivation", {
    method: "POST",
    body: JSON.stringify({ modelId }),
  });
}

export type VerifiedGatewayCapabilityFields = Partial<
  Pick<
    ModelCapability,
    | "streaming"
    | "toolCalling"
    | "structuredOutput"
    | "supportsImageInput"
    | "supportsDocumentInput"
    | "contextWindow"
  >
>;

export async function applyGatewayVerifiedCapabilities(
  modelId: string,
  fields: VerifiedGatewayCapabilityFields,
): Promise<{ readonly ok: true; readonly model: ModelCapability }> {
  const response = await fetchJson<{ readonly ok: true; readonly model: ModelCapability }>(
    `/api/gateway/capabilities/${encodeURIComponent(modelId)}`,
    { method: "PATCH", body: JSON.stringify({ fields }) },
  );
  resetConfigRequestCache();
  resetModelRequestCache();
  invalidateVoiceCapability();
  return response;
}

// ---------------------------------------------------------------------------
// Route 4 — workflows
// ---------------------------------------------------------------------------

export async function fetchWorkflows(): Promise<WorkflowsResponse> {
  return fetchJson("/api/workflows");
}

// Epic #1307 / Issue #1314 — generate a governed, reviewable Enhanced Prompt. Deterministic and
// provider-neutral; the result is data for review, never executed. The optional AbortSignal lets the
// panel cancel an in-flight request when the user edits the draft again.
export async function enhancePrompt(
  body: PromptEnhancementWireRequest,
  signal?: AbortSignal,
): Promise<PromptEnhancementWireResponse> {
  return fetchJson<PromptEnhancementWireResponse>("/api/prompt-enhancement", {
    method: "POST",
    body: JSON.stringify(body),
    ...(signal === undefined ? {} : { signal }),
  });
}

// ---------------------------------------------------------------------------
// Route 7 — cancel run
// ---------------------------------------------------------------------------

export async function cancelRun(runId: string): Promise<{ ok: true }> {
  return fetchJson(`/api/runs/${encodeURIComponent(runId)}/cancel`, {
    method: "POST",
    body: JSON.stringify({ confirm: true }),
  });
}

// ---------------------------------------------------------------------------
// Route 8 — get run report
// ---------------------------------------------------------------------------

export async function fetchRunReport(runId: string): Promise<{ report: RunReport }> {
  return fetchJson(`/api/runs/${encodeURIComponent(runId)}`);
}

// ---------------------------------------------------------------------------
// Route 9 — apply patch
// ---------------------------------------------------------------------------

export async function applyRun(runId: string): Promise<{ report: RunReport }> {
  return fetchJson(`/api/runs/${encodeURIComponent(runId)}/apply`, {
    method: "POST",
    body: JSON.stringify({ confirm: true }),
  });
}

// ---------------------------------------------------------------------------
// Route 10 — list evidence
// ---------------------------------------------------------------------------

export interface EvidenceFilters {
  workspace?: string;
  date?: string;
  workflow?: string;
  model?: string;
  outcome?: string;
}

export async function fetchEvidenceList(
  filters: EvidenceFilters = {},
): Promise<{ entries: EvidenceListEntry[] }> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value !== undefined && value !== "") {
      params.set(key, value);
    }
  }
  const qs = params.toString();
  const path = qs.length > 0 ? `/api/evidence?${qs}` : "/api/evidence";
  return fetchJson(path);
}

// ---------------------------------------------------------------------------
// Route 11 — get evidence manifest
// ---------------------------------------------------------------------------

export async function fetchEvidenceManifest(
  runId: string,
): Promise<{ manifest: EvidenceManifest }> {
  return fetchJson(`/api/evidence/${encodeURIComponent(runId)}`);
}

// ---------------------------------------------------------------------------
// Route 12 — workspace summary
// ---------------------------------------------------------------------------

export interface WorkspaceSummaryFilters {
  dir: string;
  task?: string;
  budget?: number;
}

export async function fetchWorkspaceSummary(
  filters: WorkspaceSummaryFilters,
): Promise<{ summary: WorkspaceSummary }> {
  const params = new URLSearchParams();
  params.set("dir", filters.dir);
  if (filters.task !== undefined) {
    params.set("task", filters.task);
  }
  if (filters.budget !== undefined) {
    params.set("budget", String(filters.budget));
  }
  return fetchJson(`/api/workspace?${params.toString()}`);
}

// ---------------------------------------------------------------------------
// ADR-0013 — UI-local persistence client (routes 13–22)
// ---------------------------------------------------------------------------

const PROJECTS_CACHE_TTL_MS = 2000;

let projectsRequest: Promise<ProjectsResponse> | undefined;
let projectsCache: { readonly value: ProjectsResponse; readonly expiresAt: number } | undefined;

// A change to the registered projects starts a new generation: a list read that was already on its
// way answers its own caller but never refills the cache with the list from before the change.
let projectsGeneration = 0;

/** Ends what this tab holds of the project list; another tab's removal calls it too (#4667). */
export function clearProjectCache(): void {
  projectsGeneration += 1;
  projectsRequest = undefined;
  projectsCache = undefined;
}

export function clearProjectRequestForTests(): void {
  clearProjectCache();
}

export async function fetchProjects(): Promise<ProjectsResponse> {
  const now = Date.now();
  if (projectsCache !== undefined && projectsCache.expiresAt > now) {
    return projectsCache.value;
  }
  if (projectsRequest !== undefined) return projectsRequest;
  const generation = projectsGeneration;
  const current = (): boolean => generation === projectsGeneration;
  const request = fetchJson<ProjectsResponse>("/api/projects")
    .then((value) => {
      if (current()) projectsCache = { value, expiresAt: Date.now() + PROJECTS_CACHE_TTL_MS };
      return value;
    })
    .catch((error: unknown) => {
      if (current()) projectsCache = undefined;
      throw error;
    })
    .finally(() => {
      if (projectsRequest === request) projectsRequest = undefined;
    });
  projectsRequest = request;
  return request;
}

export interface CreateProjectInput {
  path: string;
  selectionIntent?: "explicit-folder-selection" | "file-navigation";
  name?: string;
}

export function projectResponseWarningMessage(response: ProjectResponse): string | undefined {
  const warning = response.warning;
  if (warning === undefined) return undefined;
  return warning.correlationId === undefined
    ? warning.message
    : `${warning.message} Support ID: ${warning.correlationId}`;
}

export async function createProject(
  input: CreateProjectInput,
  correlationId?: string,
): Promise<ProjectResponse> {
  const response = await fetchJson<ProjectResponse>(
    "/api/projects",
    {
      method: "POST",
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(15_000),
    },
    undefined,
    correlationId,
  );
  clearProjectCache();
  return response;
}

export interface CloneRepositoryInput {
  repositoryUrl: string;
  destinationPath: string;
  name?: string;
}

/** What a running clone reports: git's phase and how far it is, nothing else. */
export interface CloneRepositoryProgress {
  readonly phase: "preparing" | "receiving" | "resolving" | "checkout";
  readonly percent: number;
}

export interface CloneRepositoryOptions {
  /** Aborting stops the clone on the server and removes the folder it created. */
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: CloneRepositoryProgress) => void;
}

const CLONE_PHASES: ReadonlySet<string> = new Set([
  "preparing",
  "receiving",
  "resolving",
  "checkout",
]);

function cloneProgressOf(value: unknown): CloneRepositoryProgress | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { phase, percent } = value as { phase?: unknown; percent?: unknown };
  if (typeof phase !== "string" || !CLONE_PHASES.has(phase)) return undefined;
  if (typeof percent !== "number" || !Number.isFinite(percent)) return undefined;
  return { phase: phase as CloneRepositoryProgress["phase"], percent };
}

function cloneStreamEnded(): ApiError {
  return new ApiError("GIT_CLONE_STREAM_ENDED", "The clone answer ended early.", 502);
}

interface CloneFailureBody {
  readonly code?: unknown;
  readonly message?: unknown;
  readonly correlationId?: unknown;
  readonly keptClone?: unknown;
}

function cloneFailureOf(data: { status?: unknown; body?: unknown }): ApiError {
  const { error = {} } = (data.body ?? {}) as { error?: CloneFailureBody };
  const failure = new ApiError(
    typeof error.code === "string" ? error.code : "INTERNAL",
    typeof error.message === "string" ? error.message : "The clone failed.",
    typeof data.status === "number" ? data.status : 500,
  );
  return withFailureFacts(failure, error);
}

/** The failure's correlation id and, for a kept clone, its typed folder, when the body has them. */
function withFailureFacts(failure: ApiError, error: CloneFailureBody): ApiError {
  if (typeof error.correlationId === "string") failure.correlationId = error.correlationId;
  if (isGitCloneKept(error.keptClone)) failure.keptClone = error.keptClone;
  return failure;
}

// One stream frame: progress is reported, the result is returned, a failure is thrown.
function readCloneFrame(
  frame: string,
  onProgress: ((progress: CloneRepositoryProgress) => void) | undefined,
): ProjectResponse | undefined {
  const lines = frame.split("\n");
  const event = lines
    .find((line) => line.startsWith("event:"))
    ?.slice(6)
    .trim();
  if (event !== "progress" && event !== "result" && event !== "failure") return undefined;
  const text = lines
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trimStart())
    .join("\n");
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw cloneStreamEnded();
  }
  if (event === "progress") {
    const progress = cloneProgressOf(data);
    if (progress !== undefined) onProgress?.(progress);
    return undefined;
  }
  const answer = data as { status?: unknown; body?: unknown };
  if (event === "failure") throw cloneFailureOf(answer);
  return answer.body as ProjectResponse;
}

async function readCloneStream(
  body: ReadableStream<Uint8Array>,
  onProgress: CloneRepositoryOptions["onProgress"],
): Promise<ProjectResponse> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      buffer += decoder.decode(chunk.value, { stream: !chunk.done }).replaceAll("\r\n", "\n");
      const frames = buffer.split("\n\n");
      buffer = frames.pop() ?? "";
      for (const frame of frames) {
        const result = readCloneFrame(frame, onProgress);
        if (result !== undefined) return result;
      }
      if (chunk.done) throw cloneStreamEnded();
    }
  } finally {
    reader.releaseLock();
  }
}

async function cloneRepositoryStreaming(
  input: CloneRepositoryInput,
  correlationId: string | undefined,
  options: CloneRepositoryOptions,
): Promise<ProjectResponse> {
  const path = "/api/repositories/clone";
  const body = JSON.stringify(input);
  const response = await fetch(path, {
    method: "POST",
    body,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    headers: buildBffHeaders(
      { method: "POST", body, headers: { Accept: "text/event-stream" } },
      correlationId ?? newClientCorrelationId(),
    ),
  });
  if (!response.ok) throw await bffFailure(response, "POST", path);
  if (response.body === null) throw cloneStreamEnded();
  return readCloneStream(response.body, options.onProgress);
}

/**
 * Clones a repository. With `options` the answer streams git's progress and the caller can stop the
 * clone by aborting `options.signal`; without them it is one plain request.
 */
export async function cloneRepository(
  input: CloneRepositoryInput,
  correlationId?: string,
  options?: CloneRepositoryOptions,
): Promise<ProjectResponse> {
  const response =
    options === undefined
      ? await fetchJson<ProjectResponse>(
          "/api/repositories/clone",
          { method: "POST", body: JSON.stringify(input) },
          undefined,
          correlationId,
        )
      : await cloneRepositoryStreaming(input, correlationId, options);
  clearProjectCache();
  return response;
}

export interface UpdateProjectInput {
  name?: string;
  favorite?: boolean;
}

export async function updateProject(
  path: string,
  patch: UpdateProjectInput,
): Promise<ProjectResponse> {
  const response = await fetchJson<ProjectResponse>(
    `/api/projects?path=${encodeURIComponent(path)}`,
    {
      method: "PATCH",
      body: JSON.stringify(patch),
    },
  );
  clearProjectCache();
  return response;
}

/**
 * Revalidates an existing project through the update route without invoking project creation.
 * The empty patch touches lastOpenedAt and returns the server's current workspace-membership
 * projection, so consumers can fail closed on stale or detached repository entries.
 */
export async function reconnectProject(path: string): Promise<ProjectResponse> {
  return updateProject(path, {});
}

/**
 * Removes a registered repository from Keiko; the folder on disk is never touched. A repository
 * that still holds Coding tasks is refused (`PROJECT_HAS_CODING_TASKS`) until the person confirmed
 * removing those tasks with it (`removeCodingHistory`).
 */
export async function deleteProject(
  path: string,
  options: { readonly removeCodingHistory?: boolean } = {},
): Promise<void> {
  const flag = options.removeCodingHistory === true ? "&removeCodingHistory=true" : "";
  try {
    await fetchJson<void>(`/api/projects?path=${encodeURIComponent(path)}${flag}`, {
      method: "DELETE",
      body: "{}",
    });
  } finally {
    // A refusal or a repository another window already removed changes what the list shows too.
    clearProjectCache();
  }
}

// `correlationId`, when given, is the id this list load carries to the server, so evidence that
// the load decided (a restored chat window's binding outcome) can name the same request.
export async function fetchChats(
  projectPath: string,
  correlationId?: string,
  chatId?: string,
): Promise<ChatsResponse> {
  const selected = chatId === undefined ? "" : `&id=${encodeURIComponent(chatId)}`;
  return fetchJson(
    `/api/chats?projectPath=${encodeURIComponent(projectPath)}${selected}`,
    undefined,
    undefined,
    correlationId,
  );
}

export interface CreateChatInput {
  projectPath: string;
  title: string;
  selectedModel: string;
  branchLabel?: string;
}

export async function createChat(input: CreateChatInput): Promise<ChatResponse> {
  return fetchJson("/api/chats", { method: "POST", body: JSON.stringify(input) });
}

export interface UpdateChatInput {
  jiraPodId?: string | null;
  githubPodId?: string | null;
  jiraAdministrationEnabled?: boolean;
  mcpServers?: readonly string[] | null;
  toolMode?: CodingWorkbenchMode;
  expectedGroundingScopeIdentity?: string;
  title?: string;
  selectedModel?: string;
  branchLabel?: string;
  status?: ChatStatus;
  connectedScope?: ChatConnectedScope | null;
  connectedScopes?: readonly ChatConnectedScope[] | null;
  localKnowledgeScope?: ChatLocalKnowledgeScope | null;
  localKnowledgeScopes?: readonly ChatLocalKnowledgeScope[] | null;
  // Issue #3400 — the third, sibling Git-change scope list. No legacy single-source field.
  gitChangeScopes?: readonly ChatGitChangeScope[] | null;
}

export async function updateChat(id: string, patch: UpdateChatInput): Promise<ChatResponse> {
  return fetchJson(`/api/chats?id=${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

// Epic #532 — M3: bind a list of sources (1+N) to a chat. `null` clears ALL
// connected scopes. Kept separate from the single-source helper so callers
// that still use singular binding are not affected. Always patches the plural
// `connectedScopes` field so the BFF stores and returns the canonical list.
export async function updateChatConnectedScopes(
  chatId: string,
  scopes: readonly ChatConnectedScope[] | null,
  expectedGroundingScopeIdentity?: string,
  correlationId?: string,
): Promise<ChatResponse> {
  return fetchJson(
    `/api/chats?id=${encodeURIComponent(chatId)}`,
    {
      method: "PATCH",
      body: JSON.stringify({
        connectedScopes: scopes,
        ...(expectedGroundingScopeIdentity === undefined ? {} : { expectedGroundingScopeIdentity }),
      }),
    },
    undefined,
    correlationId,
  );
}

export async function updateChatLocalKnowledgeScope(
  chatId: string,
  scope: ChatLocalKnowledgeScope | null,
): Promise<ChatResponse> {
  return fetchJson(`/api/chats?id=${encodeURIComponent(chatId)}`, {
    method: "PATCH",
    body: JSON.stringify({ localKnowledgeScope: scope }),
  });
}

// Epic #189 — Slice 3 M1: bind a plural list of connector sources to a chat. `null` clears ALL
// localKnowledgeScopes. Mirrors `updateChatConnectedScopes` for the local-knowledge side.
// Always patches the plural `localKnowledgeScopes` field so the BFF stores and returns the list.
export async function updateChatLocalKnowledgeScopes(
  chatId: string,
  scopes: readonly ChatLocalKnowledgeScope[] | null,
  expectedGroundingScopeIdentity?: string,
  correlationId?: string,
): Promise<ChatResponse> {
  return fetchJson(
    `/api/chats?id=${encodeURIComponent(chatId)}`,
    {
      method: "PATCH",
      body: JSON.stringify({
        localKnowledgeScopes: scopes,
        ...(expectedGroundingScopeIdentity === undefined ? {} : { expectedGroundingScopeIdentity }),
      }),
    },
    undefined,
    correlationId,
  );
}

// Issue #3400 — disconnects a git-change scope by removing it from the chat's list (or clearing
// the field entirely with `null`). Every entry is server-issued (see connectGitChangeToChat /
// refreshGitChangeScope at the end of this file); this helper never accepts browser-authored
// scope content, only the resulting list to persist.
export async function updateChatGitChangeScopes(
  chatId: string,
  scopes: readonly ChatGitChangeScope[] | null,
  expectedGroundingScopeIdentity?: string,
  correlationId?: string,
): Promise<ChatResponse> {
  return fetchJson(
    `/api/chats?id=${encodeURIComponent(chatId)}`,
    {
      method: "PATCH",
      body: JSON.stringify({
        gitChangeScopes: scopes,
        ...(expectedGroundingScopeIdentity === undefined ? {} : { expectedGroundingScopeIdentity }),
      }),
    },
    undefined,
    correlationId,
  );
}

export async function deleteChat(
  id: string,
  projectPath: string,
  correlationId?: string,
): Promise<void> {
  const request: PurgeChatRequest = {
    projectPath,
    confirmation: { chatId: id, irreversible: true },
  };
  await fetchJson<void>(
    `/api/chats?id=${encodeURIComponent(id)}`,
    { method: "DELETE", body: JSON.stringify(request) },
    undefined,
    correlationId,
  );
}

/** `limit` reads only the newest messages; without it the server's default page is read. */
export async function fetchChatMessages(
  chatId: string,
  projectPath: string,
  signal?: AbortSignal,
  limit?: number,
): Promise<MessagesResponse> {
  const params = new URLSearchParams();
  params.set("chatId", chatId);
  params.set("projectPath", projectPath);
  if (limit !== undefined) params.set("limit", String(limit));
  return fetchJson(
    `/api/chats/messages?${params.toString()}`,
    signal === undefined ? undefined : { signal },
  );
}

export interface CreateMessageInput {
  chatId: string;
  projectPath: string;
  role: ChatRole;
  content: string;
  timestamp: number;
  runId?: string;
  workflowId?: string;
  workflowStatus?: WorkflowStatus;
  shortResult?: string;
  /** Issue #66 — labels harness task runs (verify, explain-plan). */
  taskType?: string;
}

export async function createChatMessage(input: CreateMessageInput): Promise<MessageResponse> {
  return fetchJson("/api/chats/messages", { method: "POST", body: JSON.stringify(input) });
}

// Issue #66 — PATCH the run-summary message in place and keep the selected project's
// normalized path on the request so the BFF can enforce chat ownership before patching.
export async function patchChatMessage(
  id: string,
  chatId: string,
  projectPath: string,
  body: PatchChatMessageBody,
): Promise<PatchMessageResponse> {
  const params = new URLSearchParams();
  params.set("id", id);
  params.set("chatId", chatId);
  params.set("projectPath", projectPath);
  return fetchJson(`/api/chats/messages?${params.toString()}`, {
    method: "PATCH",
    body: JSON.stringify(body),
  });
}

// ---------------------------------------------------------------------------
// Desktop canvas V1 — real chat through the existing model gateway
// ---------------------------------------------------------------------------

export type CreateDesktopChatInput = DesktopChatCreateRequestWire;

export async function createDesktopChat(
  input: CreateDesktopChatInput = {},
): Promise<DesktopChatBootstrapResponse> {
  const created = await fetchJson<DesktopChatBootstrapResponse>("/api/desktop/chats", {
    method: "POST",
    body: JSON.stringify(input),
  });
  // The server registers the folder it created the chat in when it picked that folder or saw it for
  // the first time. A cached list would hide that folder from the window opening the new chat, so
  // the window could not find its chat and closed (#4455).
  clearProjectCache();
  return created;
}

export type SendDesktopChatInput = DesktopChatSendRequestWire;

// Issue #152 — accepts an optional AbortSignal so the Conversation Center can
// cancel an in-flight ungrounded send. RequestInit.signal is `AbortSignal |
// null` under exactOptionalPropertyTypes; convert at the boundary so callers
// pass `AbortSignal | undefined` like every other API helper here.
function pendingApprovalLeaseHeaders(
  clientTurnId: string | undefined,
  retain: boolean,
): Record<string, string> {
  return clientTurnId === undefined || !retain ? {} : { "x-keiko-chat-pending-lease": "bounded" };
}

// A buffered Chat request (send, regeneration, grounded answer) names a random status key the
// window polls while the request is open (Codex review #11): one per request, made from its own
// abort signal, so a second request for the same chat never reads another request's retry state.
const chatModelStatusKeys = new WeakMap<AbortSignal, string>();

/** The status key of the buffered Chat request that `signal` cancels. */
export function chatModelStatusKey(signal: AbortSignal): string {
  let key = chatModelStatusKeys.get(signal);
  if (key === undefined) {
    key = secureRandomId("status");
    chatModelStatusKeys.set(signal, key);
  }
  return key;
}

function chatModelStatusHeaders(signal: AbortSignal | undefined): Record<string, string> {
  return signal === undefined ? {} : { "x-keiko-chat-status-key": chatModelStatusKey(signal) };
}

export async function sendDesktopChat(
  input: SendDesktopChatInput,
  signal?: AbortSignal,
  correlationId?: string,
  retainPendingApproval = true,
): Promise<DesktopChatSendResponse> {
  return fetchJson(
    "/api/desktop/chat",
    {
      method: "POST",
      body: JSON.stringify(input),
      signal: signal ?? null,
      headers: {
        ...pendingApprovalLeaseHeaders(input.clientTurnId, retainPendingApproval),
        ...chatModelStatusHeaders(signal),
      },
    },
    undefined,
    correlationId,
  );
}

/** Explicit Stop targets exactly one persisted canonical turn; it never cancels another send. */
export async function cancelDesktopChatTurn(input: {
  readonly chatId: string;
  readonly canonicalTurnRef: string;
}): Promise<{ readonly cancelled: boolean }> {
  return fetchJson(
    "/api/desktop/chat/cancel",
    {
      method: "POST",
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(5000),
    },
    (value) =>
      isRecordValue(value) &&
      Object.keys(value).length === 1 &&
      typeof value.cancelled === "boolean"
        ? { ok: true }
        : { ok: false, reasons: ["invalid chat cancellation response"] },
  );
}

export async function uploadConversationAttachment(
  input: ConversationAttachmentUploadRequestWire,
): Promise<ConversationAttachmentUploadResponseWire> {
  return fetchJson("/api/desktop/chat/attachments", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

/** The text of a file the browser cannot read itself (every format is accepted, 2026-11-29). */
export async function readAttachmentText(
  input: AttachmentTextRequestWire,
  signal?: AbortSignal,
): Promise<AttachmentTextResponseWire> {
  return fetchJson("/api/desktop/chat/attachments/text", {
    method: "POST",
    body: JSON.stringify(input),
    ...(signal === undefined ? {} : { signal }),
  });
}

export async function deleteConversationAttachment(input: {
  readonly attachmentRef: string;
  readonly projectPath: string;
  readonly chatId: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly sha256: string;
}): Promise<void> {
  await fetchJson("/api/desktop/chat/attachments/delete", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export interface RegenerateDesktopChatInput {
  readonly chatId: string;
  readonly projectPath: string;
  readonly assistantMessageId: string;
  readonly modelId?: string;
  readonly memory?: ConversationMemoryRequestWire;
}

export async function regenerateDesktopChat(
  input: RegenerateDesktopChatInput,
  signal?: AbortSignal,
): Promise<DesktopChatSendResponse> {
  return fetchJson("/api/desktop/chat/regenerate", {
    method: "POST",
    body: JSON.stringify(input),
    signal: signal ?? null,
    headers: chatModelStatusHeaders(signal),
  });
}

/**
 * Whether the buffered Chat request with this status key waits through an overloaded gateway
 * (Codex review 2026-12-12). Read while that request is open; anything but `retrying` is waiting.
 */
export async function readDesktopChatModelStatus(
  statusKey: string,
  signal?: AbortSignal,
): Promise<DesktopChatModelStatusView> {
  const value = await fetchJson<unknown>(
    `/api/desktop/chat/model-status?statusKey=${encodeURIComponent(statusKey)}`,
    { signal: signal ?? null },
  );
  const state =
    typeof value === "object" && value !== null ? (value as { state?: unknown }).state : undefined;
  return { state: state === "retrying" ? "retrying" : "waiting" };
}

// ---------------------------------------------------------------------------
// Desktop chat SSE streaming — Issue #152 Layer 3
// ---------------------------------------------------------------------------

// Thrown pre-stream when the BFF responds with a non-SSE content-type (e.g.
// STREAMING_UNSUPPORTED). The caller falls back to sendDesktopChat.
export class StreamingUnavailableError extends Error {
  // RB-6 (GEN-OBS-CORRELATION-402/601): the request correlation id, read off the SSE response's
  // X-Keiko-Correlation-Id header — same shape and purpose as ApiError.correlationId, so a
  // pre-stream failure is as traceable as any other BFF error. Optional and set after
  // construction, matching ApiError's pattern.
  public correlationId?: string;

  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "StreamingUnavailableError";
  }
}

export type SseDonePayload = DesktopChatStreamDoneEvent["data"];
export type SseErrorPayload = DesktopChatStreamErrorEvent["data"];

export interface StreamHandlers {
  readonly onWriteApproval?: (payload: DesktopChatStreamWriteApprovalEvent["data"]) => void;
  readonly onReadConsent?: (payload: DesktopChatStreamReadConsentEvent["data"]) => void;
  readonly onToolExchange?: (payload: DesktopChatStreamToolExchangeEvent["data"]) => void;
  readonly onStarted?: (correlationId: string) => void;
  /** The turn has waited long for a free connection (`true`), or got one after such a wait. */
  readonly onConnectionWaiting?: (waiting: boolean) => void;
  /** The gateway rides out an overloaded model service (`retrying`) or answered again. */
  readonly onModelStatus?: (state: DesktopChatModelStatusState) => void;
  /** Counts only: how far the model got in the turn's current step, for the speed indicator. */
  readonly onModelProgress?: (progress: DesktopChatStreamModelProgressEvent["data"]) => void;
  readonly onToken: (text: string) => void;
  readonly onDone: (payload: SseDonePayload) => void;
  readonly onError: (payload: SseErrorPayload) => void;
  readonly onCancelled: () => void;
}

function parseSseEventName(value: string): DesktopChatStreamEventType | undefined {
  return DESKTOP_CHAT_STREAM_EVENT_TYPES.includes(value as DesktopChatStreamEventType)
    ? (value as DesktopChatStreamEventType)
    : undefined;
}

function assertNeverStreamEvent(event: never): never {
  throw new Error(`Unhandled desktop chat stream event: ${JSON.stringify(event)}`);
}

function malformedDesktopChatStreamError(): ApiError {
  return new ApiError(
    "MALFORMED_DESKTOP_CHAT_STREAM_EVENT",
    "The chat stream returned an invalid event. Retry the request.",
    502,
  );
}

function dispatchToolStreamEvent(
  candidate: Extract<
    DesktopChatStreamEvent,
    { readonly event: "tool-write-approval" | "tool-read-consent" | "tool-exchange" }
  >,
  handlers: StreamHandlers,
): void {
  switch (candidate.event) {
    case "tool-write-approval":
      handlers.onWriteApproval?.(candidate.data);
      break;
    case "tool-read-consent":
      handlers.onReadConsent?.(candidate.data);
      break;
    case "tool-exchange":
      handlers.onToolExchange?.(candidate.data);
      break;
  }
}

type DesktopChatStreamEventGuard = (value: unknown) => value is DesktopChatStreamEvent;

// The stream validation carries every governed Jira write operation an approval may name. Only a
// Chat turn needs it, so it loads with the first streamed turn instead of with the first page
// (`check:editor-bundle-size`). It loads before the request is sent.
async function loadDesktopChatStreamEventGuard(): Promise<DesktopChatStreamEventGuard> {
  const wire = await import("@oscharko-dev/keiko-contracts/runtime/desktop-chat-stream-wire");
  return wire.isDesktopChatStreamEvent;
}

// A handler set without a model-status listener simply ignores the notice.
function notifyModelStatus(handlers: StreamHandlers, state: DesktopChatModelStatusState): void {
  if (handlers.onModelStatus !== undefined) handlers.onModelStatus(state);
}

type ModelStreamEvent = Extract<
  DesktopChatStreamEvent,
  { readonly event: "model-status" | "model-progress" }
>;

function isModelStreamEvent(event: DesktopChatStreamEvent): event is ModelStreamEvent {
  return event.event === "model-status" || event.event === "model-progress";
}

// What the gateway and the model report about the turn, beside its text.
function dispatchModelStreamEvent(candidate: ModelStreamEvent, handlers: StreamHandlers): void {
  if (candidate.event === "model-status") notifyModelStatus(handlers, candidate.data.state);
  else handlers.onModelProgress?.(candidate.data);
}

// Dispatches a parsed SSE (event, data) pair to the appropriate handler.
function dispatchSseEvent(
  eventName: DesktopChatStreamEventType | undefined,
  parsed: unknown,
  handlers: StreamHandlers,
  isStreamEvent: DesktopChatStreamEventGuard,
): void {
  const candidate = { event: eventName, data: parsed };
  if (!isStreamEvent(candidate)) throw malformedDesktopChatStreamError();
  if (isModelStreamEvent(candidate)) {
    dispatchModelStreamEvent(candidate, handlers);
    return;
  }
  switch (candidate.event) {
    case "tool-write-approval":
    case "tool-read-consent":
    case "tool-exchange":
      dispatchToolStreamEvent(candidate, handlers);
      break;
    case "token": {
      handlers.onToken(candidate.data.text);
      break;
    }
    case "done": {
      handlers.onDone(candidate.data);
      break;
    }
    case "error": {
      handlers.onError(candidate.data);
      break;
    }
    case "cancelled": {
      handlers.onCancelled();
      break;
    }
    default:
      assertNeverStreamEvent(candidate);
  }
}

// Processes one chunk of lines from the SSE stream. Returns the updated
// `pendingEvent` name (carries over across chunk boundaries).
function processSseLines(
  lines: readonly string[],
  pendingEvent: DesktopChatStreamEventType | undefined,
  handlers: StreamHandlers,
  isStreamEvent: DesktopChatStreamEventGuard,
): DesktopChatStreamEventType | undefined {
  let current = pendingEvent;
  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (line.startsWith("event:")) {
      current = parseSseEventName(line.slice("event:".length).trim());
    } else if (line.startsWith("data:")) {
      const dataText = line.slice("data:".length).trim();
      let parsed: unknown;
      try {
        parsed = JSON.parse(dataText) as unknown;
      } catch {
        throw malformedDesktopChatStreamError();
      }
      dispatchSseEvent(current, parsed, handlers, isStreamEvent);
      current = undefined;
    } else if (line === "") {
      current = undefined;
    }
  }
  return current;
}

// The BFF writes a keep-alive comment every 15 s while a turn streams (keiko-server sse.ts). A
// stream that delivers no byte for four intervals is a dead connection — the server process ended
// or a proxy holds a half-open socket — not a slow model, so the turn fails with a clear error
// instead of showing "Receiving response" forever. The same limit bounds the wait for the response
// headers: Node sends them with the first write, the first token or the first heartbeat.
export const DESKTOP_CHAT_STREAM_IDLE_LIMIT_MS = 60_000;

// The stalled turn's own request correlation, so the diagnostic joins the failed turn's timeline.
function stalledDesktopChatStreamError(correlationId: string): ApiError {
  const error = new ApiError(
    "DESKTOP_CHAT_STREAM_STALLED",
    "The connection to Keiko stopped delivering the answer. Retry the request.",
    504,
  );
  error.correlationId = correlationId;
  return error;
}

// Races `work` against the idle limit. A stall rejects with the stalled-stream error and runs
// `onStall`, which closes the half-open connection so the server observes the disconnect and
// settles the turn.
async function withinIdleLimit<T>(
  work: Promise<T>,
  correlationId: string,
  onStall: () => void,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stalled = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(stalledDesktopChatStreamError(correlationId));
      onStall();
    }, DESKTOP_CHAT_STREAM_IDLE_LIMIT_MS);
  });
  try {
    return await Promise.race([work, stalled]);
  } finally {
    clearTimeout(timer);
  }
}

async function readWithinIdleLimit(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  correlationId: string,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  return withinIdleLimit(reader.read(), correlationId, () => {
    void reader.cancel();
  });
}

// Starts the streaming POST and gives up when no response headers arrive within the idle limit.
// The request follows the caller's signal AND a stall controller (the same combinator every other
// read uses), so the stall path can abort the half-open request while a caller abort still
// surfaces as the fetch's own AbortError and never as a stall. The caller's signal stays wired to
// the response body after the headers arrived.
async function fetchWithinIdleLimit(
  url: string,
  init: RequestInit,
  signal: AbortSignal,
  correlationId: string,
): Promise<Response> {
  const stall = new AbortController();
  const pending = fetch(url, { ...init, signal: combineAbortSignals(signal, stall.signal) });
  return withinIdleLimit(pending, correlationId, () => {
    stall.abort();
  });
}

// `done`, `error` and `cancelled` end the turn. Nothing after them is read and the body is
// released, so a proxy that keeps the socket half-open after the terminal event cannot turn a
// settled turn into a late stalled-stream failure (PR #3678 review).
function terminalAwareHandlers(handlers: StreamHandlers, onTerminal: () => void): StreamHandlers {
  return {
    onToken: handlers.onToken,
    ...(handlers.onToolExchange === undefined ? {} : { onToolExchange: handlers.onToolExchange }),
    ...(handlers.onReadConsent === undefined ? {} : { onReadConsent: handlers.onReadConsent }),
    ...(handlers.onWriteApproval === undefined
      ? {}
      : { onWriteApproval: handlers.onWriteApproval }),
    ...(handlers.onModelStatus === undefined ? {} : { onModelStatus: handlers.onModelStatus }),
    ...(handlers.onModelProgress === undefined
      ? {}
      : { onModelProgress: handlers.onModelProgress }),
    onDone: (payload): void => {
      onTerminal();
      handlers.onDone(payload);
    },
    onError: (payload): void => {
      onTerminal();
      handlers.onError(payload);
    },
    onCancelled: (): void => {
      onTerminal();
      handlers.onCancelled();
    },
  };
}

// Reads `response.body` as a text/event-stream, buffering partial lines across
// reads. Dispatches typed events to `handlers`. Respects the passed `signal` —
// when aborted it stops reading without dispatching further events.
async function consumeSseStream(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  streamHandlers: StreamHandlers,
  correlationId: string,
  isStreamEvent: DesktopChatStreamEventGuard,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let lineBuffer = "";
  let pendingEvent: DesktopChatStreamEventType | undefined;
  let reachedEof = false;
  let terminated = false;
  const handlers = terminalAwareHandlers(streamHandlers, () => {
    terminated = true;
  });

  try {
    while (!signal.aborted && !terminated) {
      const read = await readWithinIdleLimit(reader, correlationId);
      if (read.done) {
        reachedEof = true;
        break;
      }
      lineBuffer += decoder.decode(read.value, { stream: true });
      const lines = lineBuffer.split("\n");
      lineBuffer = lines.pop() ?? "";
      pendingEvent = processSseLines(lines, pendingEvent, handlers, isStreamEvent);
    }
    // Flush any residual content left in lineBuffer when the stream ends
    // naturally (EOF). A proxy or buffer that drops the terminal \n\n would
    // otherwise silently lose the final SSE frame. Skipped on abort because
    // the contract is "stop reading without dispatching further events".
    if (reachedEof && lineBuffer !== "") {
      processSseLines([lineBuffer], pendingEvent, handlers, isStreamEvent);
    }
    if (terminated && !reachedEof) void reader.cancel();
  } finally {
    reader.releaseLock();
  }
}

// Issue #152 Layer 3 — POST to /api/desktop/chat/stream with the same
// headers/body as sendDesktopChat. If the response is NOT text/event-stream
// (BFF returned a JSON pre-stream error), only an explicit STREAMING_UNSUPPORTED
// permits a buffered fallback. Other refusals retain their status and correlation. Reads SSE via
// handlers. Respects `signal` (abort stops reading immediately).
//
// RB-6 / ADR-0173 D5 — rebuilt on the same buildBffHeaders/newClientCorrelationId path
// bffFetchJson (./http) uses, instead of a hand-built header object, so a streamed chat request
// carries X-Keiko-Correlation-Id exactly like every other BFF call and a pre-stream failure is
// traceable by the same id on the thrown ApiError or explicit capability fallback.
export async function sendDesktopChatStream(
  input: SendDesktopChatInput,
  signal: AbortSignal,
  handlers: StreamHandlers,
  correlationId = newClientCorrelationId(),
): Promise<void> {
  const isStreamEvent = await loadDesktopChatStreamEventGuard();
  // A turn holds its connection while it streams, so it takes a slot of the origin's stream pool:
  // however many Chats and Workbenches stream at once, a connection stays free for a Stop, an
  // approval or a status read (#4681). A turn that waits for a slot starts once one frees up.
  const release = await admitDirectBrowserStreamAsync(signal, {
    correlationId,
    onWaiting: (waiting) => {
      handlers.onConnectionWaiting?.(waiting);
    },
  });
  if (release === null) throw new DOMException("The chat turn was cancelled.", "AbortError");
  try {
    // Checked inside the try: a turn cancelled right after it got its slot gives the slot back.
    signal.throwIfAborted();
    await streamDesktopChatTurn(input, signal, handlers, correlationId, isStreamEvent);
  } finally {
    release();
  }
}

async function streamDesktopChatTurn(
  input: SendDesktopChatInput,
  signal: AbortSignal,
  handlers: StreamHandlers,
  correlationId: string,
  isStreamEvent: Awaited<ReturnType<typeof loadDesktopChatStreamEventGuard>>,
): Promise<void> {
  const requestInit: RequestInit = {
    method: "POST",
    body: JSON.stringify(input),
    headers: { Accept: "text/event-stream", "x-keiko-chat-pending-lease": "bounded" },
  };
  const res = await fetchWithinIdleLimit(
    "/api/desktop/chat/stream",
    { ...requestInit, headers: buildBffHeaders(requestInit, correlationId) },
    signal,
    correlationId,
  );
  const responseCorrelationId = res.headers.get(CORRELATION_HEADER) ?? correlationId;

  const contentType = res.headers.get("content-type") ?? "";
  if (!contentType.includes("text/event-stream")) {
    const failure = await bffFailure(res, "POST", "/api/desktop/chat/stream");
    failure.correlationId ??= responseCorrelationId;
    if (failure.code !== "STREAMING_UNSUPPORTED") throw failure;
    const unavailable = new StreamingUnavailableError(failure.code, failure.message);
    unavailable.correlationId = failure.correlationId;
    throw unavailable;
  }

  if (res.body === null) {
    const streamingError = new ApiError("INTERNAL", "Response body was null.", res.status);
    streamingError.correlationId = responseCorrelationId;
    throw streamingError;
  }

  handlers.onStarted?.(responseCorrelationId);
  const watched = unsupportedBeforeOutput(handlers);
  await consumeSseStream(res.body, signal, watched.handlers, responseCorrelationId, isStreamEvent);
  throwIfUnsupportedBeforeOutput(watched.unsupported(), responseCorrelationId);
}

function throwIfUnsupportedBeforeOutput(
  unsupported: SseErrorPayload | undefined,
  responseCorrelationId: string,
): void {
  if (unsupported === undefined) return;
  const unavailable = new StreamingUnavailableError(unsupported.code, unsupported.message);
  unavailable.correlationId = unsupported.correlationId ?? responseCorrelationId;
  throw unavailable;
}

// A turn that waited behind the same chat's running turn opens its stream early to keep the
// connection alive (Codex review #5). Its STREAMING_UNSUPPORTED refusal then arrives as an SSE
// error frame instead of a JSON status, so the same buffered fallback stays available when no
// output was delivered yet.
function unsupportedBeforeOutput(handlers: StreamHandlers): {
  readonly handlers: StreamHandlers;
  readonly unsupported: () => SseErrorPayload | undefined;
} {
  let delivered = false;
  let unsupported: SseErrorPayload | undefined;
  const mark =
    <A extends unknown[]>(handler: ((...args: A) => void) | undefined) =>
    (...args: A): void => {
      delivered = true;
      handler?.(...args);
    };
  return {
    handlers: {
      ...handlers,
      onToken: mark(handlers.onToken),
      ...(handlers.onToolExchange === undefined
        ? {}
        : { onToolExchange: mark(handlers.onToolExchange) }),
      ...(handlers.onReadConsent === undefined
        ? {}
        : { onReadConsent: mark(handlers.onReadConsent) }),
      ...(handlers.onWriteApproval === undefined
        ? {}
        : { onWriteApproval: mark(handlers.onWriteApproval) }),
      onError: (payload): void => {
        if (!delivered && payload.code === "STREAMING_UNSUPPORTED") {
          unsupported = payload;
          return;
        }
        handlers.onError(payload);
      },
    },
    unsupported: () => unsupported,
  };
}

// ---------------------------------------------------------------------------
// Desktop terminal — ADR-0018 bounded permitted-command execution; client moved to
// ./terminal-api.ts. The PTY routes (/api/terminal/shells, /sessions, WS upgrade) are removed.

// ---------------------------------------------------------------------------
// Native OS file/folder dialog (Epic #1941, ADR-0118). The BFF opens the platform picker and
// returns ONLY validated selections; cancellation is a typed success, never an error. Selected
// paths are never logged here and persist only into the same state the manual inputs already own.
// ---------------------------------------------------------------------------

export async function fetchNativeFileDialogCapability(): Promise<NativeFileDialogCapability> {
  return fetchJson("/api/native-file-dialog/capability");
}

export async function openNativeFileDialog(
  input: NativeFileDialogRequest,
): Promise<NativeFileDialogResponse> {
  return fetchJson("/api/native-file-dialog/open", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

// ---------------------------------------------------------------------------
// Desktop files — selected-root browser, preview, and editor control plane
// ---------------------------------------------------------------------------

export async function fetchFilesTree(
  root: string,
  path = "",
  correlationId?: string,
): Promise<FilesTreeResponse> {
  const params = new URLSearchParams();
  params.set("root", root);
  if (path.length > 0) params.set("path", path);
  return fetchJson(`/api/files/tree?${params.toString()}`, undefined, undefined, correlationId);
}

export async function fetchFilesSearch(
  root: string,
  query: string,
  limit?: number,
  init?: Pick<RequestInit, "signal">,
): Promise<FilesSearchResponse> {
  const params = new URLSearchParams();
  params.set("root", root);
  params.set("q", query);
  if (limit !== undefined) params.set("limit", String(limit));
  return fetchJson(`/api/files/search?${params.toString()}`, init);
}

export async function fetchWorkspaceSearch(
  request: WorkspaceSearchRequest,
  init?: Pick<RequestInit, "signal">,
): Promise<WorkspaceSearchResponse> {
  return fetchJson("/api/editor/workspace-search", {
    method: "POST",
    body: JSON.stringify(request),
    ...init,
  });
}

export async function fetchWorkspaceSymbols(
  request: WorkspaceSymbolSearchRequest,
  init?: Pick<RequestInit, "signal">,
): Promise<WorkspaceSymbolSearchResponse> {
  return fetchJson("/api/editor/workspace-symbols", {
    method: "POST",
    body: JSON.stringify(request),
    ...init,
  });
}

export async function fetchWorkspaceReplacePreview(
  request: WorkspaceReplacePreviewRequest,
  init?: Pick<RequestInit, "signal">,
): Promise<WorkspaceReplacePreviewResponse> {
  return fetchJson("/api/editor/workspace-search/replace-preview", {
    method: "POST",
    body: JSON.stringify(request),
    ...init,
  });
}

export async function applyWorkspaceReplace(
  request: WorkspaceReplaceApplyRequest,
): Promise<WorkspaceReplaceApplyResponse> {
  return fetchJson("/api/editor/workspace-search/replace-apply", {
    method: "POST",
    body: JSON.stringify(request),
  });
}

export async function fetchFilesPreview(
  root: string,
  path: string,
  correlationId?: string,
  signal?: AbortSignal,
): Promise<FilesPreviewResponse> {
  const params = new URLSearchParams();
  params.set("root", root);
  params.set("path", path);
  return fetchJson(
    `/api/files/preview?${params.toString()}`,
    signal === undefined ? undefined : { signal },
    undefined,
    correlationId,
  );
}

export async function fetchFilesContent(
  root: string,
  path: string,
  correlationId?: string,
): Promise<FilesContentResponse> {
  const params = new URLSearchParams();
  params.set("root", root);
  params.set("path", path);
  return fetchJson(`/api/files/content?${params.toString()}`, undefined, undefined, correlationId);
}

export async function saveFilesContent(input: {
  readonly root: string;
  readonly path: string;
  readonly content: string;
  readonly expectedModifiedAt?: number;
  // Issue #1197: version-aware optimistic-concurrency token. Supersedes expectedModifiedAt.
  readonly baseVersion?: EditorDocumentVersion | undefined;
  /** ADR-0147 D7: restore saves checkpoint the previous on-disk state before writing. */
  readonly historyOrigin?: "pre-restore";
}): Promise<FilesContentResponse> {
  return fetchJson("/api/files/content", {
    method: "PATCH",
    body: JSON.stringify(input),
  });
}

export interface EditorLocalHistoryListResponse {
  readonly session: "active" | "unpaired";
  readonly entries: readonly EditorLocalHistoryEntry[];
}

export interface EditorLocalHistoryReadResponse {
  readonly entry: EditorLocalHistoryEntry;
  readonly content: string;
}

export async function fetchEditorLocalHistory(
  root: string,
  path: string,
  signal?: AbortSignal,
): Promise<EditorLocalHistoryListResponse> {
  const params = new URLSearchParams({ root, path });
  return fetchJson(`/api/editor/local-history?${params.toString()}`, {
    ...(signal === undefined ? {} : { signal }),
  });
}

export async function fetchEditorLocalHistoryEntry(
  root: string,
  entryRef: string,
  signal?: AbortSignal,
): Promise<EditorLocalHistoryReadResponse> {
  const params = new URLSearchParams({ root });
  return fetchJson(
    `/api/editor/local-history/${encodeURIComponent(entryRef)}?${params.toString()}`,
    signal === undefined ? undefined : { signal },
  );
}

export async function setEditorLocalHistoryPinned(
  root: string,
  entryRef: string,
  pinned: boolean,
): Promise<{ readonly entry: EditorLocalHistoryEntry }> {
  const params = new URLSearchParams({ root });
  return fetchJson(
    `/api/editor/local-history/${encodeURIComponent(entryRef)}?${params.toString()}`,
    { method: "PATCH", body: JSON.stringify({ pinned }) },
  );
}

export async function deleteEditorLocalHistory(
  root: string,
  entryRef: string,
): Promise<{ readonly deleted: true }> {
  const params = new URLSearchParams({ root });
  return fetchJson(
    `/api/editor/local-history/${encodeURIComponent(entryRef)}?${params.toString()}`,
    { method: "DELETE" },
  );
}

export interface EditorHotExitReadResponse {
  readonly found: boolean;
  readonly snapshot?: Omit<
    EditorHotExitSnapshotV1,
    "schemaVersion" | "workspaceRoot" | "relativePath"
  > & {
    readonly schemaVersion: 1;
    readonly contentSizeBytes: number;
  };
}

export async function writeEditorHotExitContent(
  snapshot: EditorHotExitSnapshotV1,
): Promise<EditorHotExitWriteResponse> {
  return fetchJson("/api/editor/hot-exit/write", {
    method: "POST",
    body: JSON.stringify({ snapshot }),
  });
}

export async function readEditorHotExitContent(input: {
  readonly workspaceRoot: string;
  readonly relativePath: string;
  readonly snapshotRef: string;
}): Promise<EditorHotExitReadResponse> {
  return fetchJson("/api/editor/hot-exit/read", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function deleteEditorHotExitContent(input: {
  readonly workspaceRoot: string;
  readonly relativePath: string;
  readonly snapshotRef: string;
}): Promise<void> {
  await fetchJson<void>("/api/editor/hot-exit/delete", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

// File-tree mutations. fetchJson adds the CSRF header + JSON content-type for these POSTs and maps a
// non-2xx envelope to ApiError; the server keeps every mutation inside the selected root.
export async function createFilesEntry(input: {
  readonly root: string;
  readonly path: string;
  readonly kind: "file" | "directory";
}): Promise<FilesMutationResponse> {
  return fetchJson("/api/files/create", { method: "POST", body: JSON.stringify(input) });
}

export async function renameFilesEntry(input: {
  readonly root: string;
  readonly path: string;
  readonly newPath: string;
  // Issue 2.6: optional version-aware precondition; only an editor/agent holding the open buffer sets it.
  readonly baseVersion?: EditorDocumentVersion;
}): Promise<FilesMutationResponse> {
  return fetchJson("/api/files/rename", { method: "POST", body: JSON.stringify(input) });
}

export async function deleteFilesEntry(input: {
  readonly root: string;
  readonly path: string;
  readonly baseVersion?: EditorDocumentVersion;
}): Promise<FilesMutationResponse> {
  return fetchJson("/api/files/delete", { method: "POST", body: JSON.stringify(input) });
}

export async function copyFilesEntry(input: {
  readonly root: string;
  readonly sourcePath: string;
  readonly destPath: string;
}): Promise<FilesMutationResponse> {
  return fetchJson("/api/files/copy", { method: "POST", body: JSON.stringify(input) });
}

// The Git reads accept the caller's correlation id: a manual Retry sends the id its attempt
// line already carries, so the server's lines for that request join the retry's attempt and
// settlement lines on one timeline (PR #3625 review).
interface GitReadRequestOptions {
  readonly correlationId?: string | undefined;
  /** Ends the request; a caller that gives up on a read (a timed-out probe) aborts it. */
  readonly signal?: AbortSignal | undefined;
}

export async function fetchGitStatus(
  root: string,
  options?: GitReadRequestOptions & { readonly includeIgnored?: boolean },
): Promise<GitRepositoryStatusResponse> {
  const api = await loadGitWorkbenchApi("git-read", options?.correlationId);
  return api.fetchGitStatus(fetchJson, root, options);
}

// #2906 review (comment 3865167732): KEIKO-0897 threaded an AbortSignal through
// EditorGitGutterResolver so a superseded/disposed gutter refresh can stop its host call early
// instead of merely having its stale result ignored on arrival, but this helper had no `signal`
// parameter at all -- TypeScript silently permitted the production `async () => ...` resolver, so
// refresh/dispose left both the staged and unstaged fetches running to completion underneath the
// discarded result. The optional second `signal` param matches every other two-arg API helper in
// this file (e.g. requestEditorHover, requestEditorSymbols) and is forwarded straight into
// fetchJson's RequestInit, which already combines a caller signal with its own read deadline.
export async function fetchGitStructuredDiff(
  input: {
    readonly root: string;
    readonly path?: string;
    readonly scope: GitEditorDiffScope;
  },
  signal?: AbortSignal,
): Promise<GitEditorDiffResponse> {
  const params = new URLSearchParams();
  params.set("root", input.root);
  params.set("scope", input.scope);
  if (input.path !== undefined) params.set("path", input.path);
  const path = `/api/git/diff/structured?${params.toString()}`;
  const [value, contracts] = await Promise.all([
    fetchJson<unknown>(path, signal === undefined ? undefined : { signal }),
    import("@oscharko-dev/keiko-contracts/git-editor"),
  ]);
  const result = contracts.parseGitEditorDiffResponse(value);
  return validateBffResponse<GitEditorDiffResponse>(path, value, () =>
    result.ok ? { ok: true } : { ok: false, reasons: result.errors },
  );
}

export async function fetchGitBlame(input: {
  readonly root: string;
  readonly path: string;
  readonly startLine: number;
  readonly maxLines: number;
}): Promise<GitEditorBlameResponse> {
  const params = new URLSearchParams();
  params.set("root", input.root);
  params.set("path", input.path);
  params.set("startLine", input.startLine.toString());
  params.set("maxLines", input.maxLines.toString());
  const path = `/api/git/blame?${params.toString()}`;
  const [value, contracts] = await Promise.all([
    fetchJson<unknown>(path),
    import("@oscharko-dev/keiko-contracts/git-editor"),
  ]);
  const result = contracts.parseGitEditorBlameResponse(value);
  return validateBffResponse<GitEditorBlameResponse>(path, value, () =>
    result.ok ? { ok: true } : { ok: false, reasons: result.errors },
  );
}

export interface GitBranchListEntry {
  readonly name: string;
  readonly headRefHash: string;
  readonly current: boolean;
}

export interface GitBranchListResponse {
  readonly schemaVersion: "1";
  readonly root: string;
  readonly repositoryRoot?: string;
  readonly available: boolean;
  readonly state: "available" | "unavailable" | "unsafe";
  readonly reason?: string;
  readonly message?: string;
  readonly branches: readonly GitBranchListEntry[];
  /** The branch HEAD names while it has no commit yet (a fresh `git init`); not in `branches`. */
  readonly unbornBranch?: string;
  readonly truncated: boolean;
}

export async function fetchGitBranches(
  root: string,
  options?: GitReadRequestOptions,
): Promise<GitBranchListResponse> {
  const params = new URLSearchParams();
  params.set("root", root);
  return fetchJson(
    `/api/git/branches?${params.toString()}`,
    options?.signal === undefined ? undefined : { signal: options.signal },
    undefined,
    options?.correlationId,
    undefined,
    true,
  );
}

export async function fetchGitSummary(
  root: string,
  options?: GitReadRequestOptions,
): Promise<GitRepositorySummary> {
  const api = await loadGitWorkbenchApi("git-read", options?.correlationId);
  return api.fetchGitSummary(fetchJson, root, options);
}

export async function fetchGitHistory(input: {
  readonly root: string;
  readonly limit?: number;
  readonly skip?: number;
}): Promise<GitHistoryResponse> {
  const api = await loadGitWorkbenchApi("git-history");
  return api.fetchGitHistory(fetchJson, input);
}

export async function fetchGitRemotes(root: string): Promise<GitRemotesResponse> {
  const api = await loadGitWorkbenchApi("git-read");
  return api.fetchGitRemotes(fetchJson, root);
}

export async function fetchGitDiff(input: {
  readonly root: string;
  readonly path?: string;
  readonly scope?: GitDiffScope;
}): Promise<GitRepositoryDiffResponse> {
  const api = await loadGitWorkbenchApi("git-read");
  return api.fetchGitDiff(fetchJson, input);
}

// Issue #1199 — governed editor completion gateway. Posts the overlay buffer + cursor to the BFF,
// which runs deterministic language-service completion and (when a governed model is configured)
// gated model-assisted completion. The browser never reaches a model directly. `signal` lets the
// editor cancel a superseded request.
export interface EditorCompletionRequestInput {
  readonly root: string;
  readonly editorSessionId?: string;
  readonly path: string;
  readonly languageId: string;
  readonly text: string;
  readonly position: { readonly line: number; readonly character: number };
  readonly triggerKind: EditorCompletionWireTriggerKind;
  readonly triggerCharacter?: string;
  readonly contextBudgetBytes: number;
  readonly context?: EditorCompletionContextSelectors | undefined;
  readonly maxCostClass?: CostClass;
}

export async function requestEditorCompletion(
  input: EditorCompletionRequestInput,
  signal?: AbortSignal,
): Promise<EditorCompletionWireResponse> {
  const requestBody: EditorCompletionWireRequest = {
    schemaVersion: EDITOR_COMPLETION_SCHEMA_VERSION,
    root: input.root,
    document: { path: input.path, languageId: input.languageId, text: input.text },
    position: input.position,
    triggerKind: input.triggerKind,
    ...(input.triggerCharacter === undefined ? {} : { triggerCharacter: input.triggerCharacter }),
    contextBudgetBytes: input.contextBudgetBytes,
    ...(input.editorSessionId === undefined ? {} : { editorSessionId: input.editorSessionId }),
    ...(input.context === undefined ? {} : { context: input.context }),
    ...(input.maxCostClass === undefined ? {} : { maxCostClass: input.maxCostClass }),
  };
  return fetchJson("/api/editor/completion", {
    method: "POST",
    body: JSON.stringify(requestBody),
    ...(signal === undefined ? {} : { signal }),
  });
}

// Issue #1200 — governed editor inline completion (ghost text). Posts the overlay buffer + cursor to
// the BFF, which runs a gated aligned suffix-aware (FIM) model over coding context and returns a
// single ghost-text continuation (or zero items when degraded/disabled/rate-limited). The browser
// never reaches a model directly. `signal` lets the editor cancel a superseded request.
export interface EditorInlineCompletionRequestInput {
  readonly root: string;
  readonly editorSessionId?: string;
  readonly path: string;
  readonly languageId: string;
  readonly text: string;
  readonly position: { readonly line: number; readonly character: number };
  readonly triggerKind: EditorInlineCompletionWireTriggerKind;
  readonly contextBudgetBytes: number;
  readonly context?: EditorCompletionContextSelectors | undefined;
  readonly maxCostClass?: CostClass;
  readonly maxOutputTokens?: number;
}

export async function requestEditorInlineCompletion(
  input: EditorInlineCompletionRequestInput,
  signal?: AbortSignal,
): Promise<EditorInlineCompletionWireResponse> {
  const requestBody: EditorInlineCompletionWireRequest = {
    schemaVersion: EDITOR_INLINE_COMPLETION_SCHEMA_VERSION,
    root: input.root,
    document: { path: input.path, languageId: input.languageId, text: input.text },
    position: input.position,
    triggerKind: input.triggerKind,
    contextBudgetBytes: input.contextBudgetBytes,
    ...(input.editorSessionId === undefined ? {} : { editorSessionId: input.editorSessionId }),
    ...(input.context === undefined ? {} : { context: input.context }),
    ...(input.maxCostClass === undefined ? {} : { maxCostClass: input.maxCostClass }),
    ...(input.maxOutputTokens === undefined ? {} : { maxOutputTokens: input.maxOutputTokens }),
  };
  return fetchJson("/api/editor/inline-completion", {
    method: "POST",
    body: JSON.stringify(requestBody),
    ...(signal === undefined ? {} : { signal }),
  });
}

// Issue #1200 — content-free inline-completion acceptance/rejection telemetry. Best-effort, fire and
// forget: the editor reports cumulative counts (no code content) which the BFF records as evidence.
export interface EditorInlineCompletionTelemetryInput {
  readonly root: string;
  readonly offered: number;
  readonly shown: number;
  readonly accepted: number;
  readonly rejected: number;
  readonly ignored: number;
  readonly partiallyAccepted: number;
  readonly requestCount: number;
  readonly requestLatencyMsP50: number;
  readonly requestLatencyMsP95: number;
}

export async function reportEditorInlineCompletionTelemetry(
  input: EditorInlineCompletionTelemetryInput,
): Promise<void> {
  const report: EditorInlineCompletionTelemetryReport = {
    schemaVersion: EDITOR_INLINE_COMPLETION_TELEMETRY_SCHEMA_VERSION,
    root: input.root,
    offered: input.offered,
    shown: input.shown,
    accepted: input.accepted,
    rejected: input.rejected,
    ignored: input.ignored,
    partiallyAccepted: input.partiallyAccepted,
    requestCount: input.requestCount,
    requestLatencyMsP50: input.requestLatencyMsP50,
    requestLatencyMsP95: input.requestLatencyMsP95,
  };
  await fetchJson("/api/editor/inline-completion/telemetry", {
    method: "POST",
    body: JSON.stringify(report),
  });
}

// Issue #1204 — governed editor-driven patch apply + post-apply verification. Applies (or rejects) a
// reviewed candidate patch only on an explicit user decision; the BFF validates scope/conflict/overwrite,
// applies atomically, then re-confirms the applied test under an enforced egress boundary. The browser
// never writes files or runs tests directly; the response is content-free apart from a guarded revert
// diff. `signal` lets the editor cancel a superseded request.
export interface EditorPatchApplyRequestInput {
  readonly root: string;
  readonly patchId: string;
  readonly decision: EditorPatchApplyDecision;
  readonly diff: string;
  readonly allowOverwrite?: boolean;
}

export async function requestEditorPatchApply(
  input: EditorPatchApplyRequestInput,
  signal?: AbortSignal,
): Promise<EditorPatchApplyWireResponse> {
  const requestBody: EditorPatchApplyWireRequest = {
    schemaVersion: EDITOR_PATCH_APPLY_SCHEMA_VERSION,
    root: input.root,
    patchId: input.patchId,
    decision: input.decision,
    diff: input.diff,
    ...(input.allowOverwrite === undefined ? {} : { allowOverwrite: input.allowOverwrite }),
  };
  return fetchJson("/api/editor/patch-apply", {
    method: "POST",
    body: JSON.stringify(requestBody),
    ...(signal === undefined ? {} : { signal }),
  });
}

// Issue #1201 — deterministic language intelligence (diagnostics, hover, document symbols,
// formatting). All four reuse the governed `POST /api/editor/language` route (#1198): a single
// model-free, workspace-contained, bounded analysis over the in-editor overlay. The browser never
// reaches a model. `signal` lets the editor cancel a superseded or in-flight request.
export interface EditorLanguageRequestInput {
  readonly root: string;
  readonly path: string;
  readonly languageId: string;
  readonly text: string;
}

interface LanguageOperationEnvelope<TResult> {
  readonly operation: string;
  readonly result: TResult;
}

function languageDocument(input: EditorLanguageRequestInput): {
  readonly path: string;
  readonly languageId: string;
  readonly text: string;
} {
  return { path: input.path, languageId: input.languageId, text: input.text };
}

export async function fetchEditorLanguageCapabilities(
  root?: string | undefined,
): Promise<LanguageServiceCapabilities> {
  const query = root === undefined || root.length === 0 ? "" : `?root=${encodeURIComponent(root)}`;
  return fetchJson(`/api/editor/language/capabilities${query}`);
}

export type ManagedLspConfigurationSummary = ManagedLspConfigurationSummaryContract;
export type ManagedLspSettingsResponse = ManagedLspControlResponse;
export type ManagedLspSettingsAction = ManagedLspControlAction;
export type ManagedLspSettingsMutationInput = ManagedLspControlRequest;

export async function fetchManagedLspSettings(
  root: string,
  signal?: AbortSignal,
): Promise<ManagedLspSettingsResponse> {
  const adapter = await import("./managed-lsp-response-validators");
  return adapter.managedLspApi.settings<ManagedLspSettingsResponse>(fetchJson, root, signal);
}

export async function mutateManagedLspSettings(
  input: ManagedLspSettingsMutationInput,
  etag: string,
  idempotencyKey: string,
  signal?: AbortSignal,
): Promise<ManagedLspControlSuccessResult> {
  const adapter = await import("./managed-lsp-response-validators");
  return adapter.managedLspApi.mutation<ManagedLspControlSuccessResult>(
    fetchJson,
    input,
    etag,
    idempotencyKey,
    signal,
  );
}

export function fetchEditorSettings(
  root?: string | undefined,
  signal?: AbortSignal,
): Promise<EditorM11SettingsSnapshot> {
  const query = root === undefined || root.length === 0 ? "" : `?root=${encodeURIComponent(root)}`;
  return fetchJson(`/api/editor/settings${query}`, {
    ...(signal === undefined ? {} : { signal }),
  });
}

export function mutateEditorSettings(
  input: EditorM11SettingsMutation,
  etag: string,
  idempotencyKey: string,
  signal?: AbortSignal,
): Promise<EditorM11SettingsMutationResult> {
  return fetchJson("/api/editor/settings", {
    method: "PATCH",
    headers: { "If-Match": etag, "Idempotency-Key": idempotencyKey },
    body: JSON.stringify(input),
    ...(signal === undefined ? {} : { signal }),
  });
}

export function fetchEditorProfiles(signal?: AbortSignal): Promise<EditorM11ProfilesSnapshot> {
  return fetchJson("/api/editor/settings/profiles", {
    ...(signal === undefined ? {} : { signal }),
  });
}

export function mutateEditorProfile(
  input: EditorM11ProfileMutation,
  etag: string,
  idempotencyKey: string,
  signal?: AbortSignal,
): Promise<EditorM11ProfileMutationResult> {
  return fetchJson("/api/editor/settings/profiles", {
    method: "PATCH",
    headers: { "If-Match": etag, "Idempotency-Key": idempotencyKey },
    body: JSON.stringify(input),
    ...(signal === undefined ? {} : { signal }),
  });
}

export function exportEditorProfile(
  profileRef: string,
  signal?: AbortSignal,
): Promise<WorkspaceProfileExportResult> {
  return fetchJson(
    `/api/editor/settings/profiles/export?profileRef=${encodeURIComponent(profileRef)}`,
    signal === undefined ? undefined : { signal },
  );
}

export function previewEditorProfileImport(
  serializedManifest: string,
  etag: string,
  signal?: AbortSignal,
): Promise<WorkspaceProfileImportPreview> {
  return fetchJson("/api/editor/settings/profiles/import/preview", {
    method: "POST",
    headers: { "If-Match": etag },
    body: serializedManifest,
    ...(signal === undefined ? {} : { signal }),
  });
}

export function applyEditorProfileImport(
  input: WorkspaceProfileImportApply,
  etag: string,
  idempotencyKey: string,
  signal?: AbortSignal,
): Promise<EditorM11ProfileMutationResult> {
  return fetchJson("/api/editor/settings/profiles/import/apply", {
    method: "POST",
    headers: { "If-Match": etag, "Idempotency-Key": idempotencyKey },
    body: JSON.stringify(input),
    ...(signal === undefined ? {} : { signal }),
  });
}

export type DebugActivationAction = "activate" | "deactivate";

export interface DebugActivationMutationInput {
  readonly root: string;
  readonly expectedRevision: number;
}

export function mutateDebugActivation(
  action: DebugActivationAction,
  input: DebugActivationMutationInput,
  etag: string,
  idempotencyKey: string,
  signal?: AbortSignal,
): Promise<EditorM11SettingsMutationOk> {
  return fetchJson(`/api/editor/settings/debug/${action}`, {
    method: "POST",
    headers: { "If-Match": etag, "Idempotency-Key": idempotencyKey },
    body: JSON.stringify(input),
    ...(signal === undefined ? {} : { signal }),
  });
}

export function fetchWorkspaceSnippets(
  root: string,
  signal?: AbortSignal,
): Promise<EditorM7WorkspaceSnippetSnapshot> {
  return fetchJson(`/api/editor/snippets?root=${encodeURIComponent(root)}`, {
    ...(signal === undefined ? {} : { signal }),
  });
}

export function mutateWorkspaceSnippets(
  input: EditorM7WorkspaceSnippetMutation,
  etag: string,
  idempotencyKey: string,
  signal?: AbortSignal,
): Promise<EditorM7WorkspaceSnippetMutationResult> {
  return fetchJson("/api/editor/snippets", {
    method: "PATCH",
    headers: { "If-Match": etag, "Idempotency-Key": idempotencyKey },
    body: JSON.stringify(input),
    ...(signal === undefined ? {} : { signal }),
  });
}

export async function requestEditorDiagnostics(
  input: EditorLanguageRequestInput,
  signal?: AbortSignal,
): Promise<LanguageDiagnosticsResult> {
  const envelope = await fetchJson<LanguageOperationEnvelope<LanguageDiagnosticsResult>>(
    "/api/editor/language",
    {
      method: "POST",
      body: JSON.stringify({
        operation: "diagnostics",
        root: input.root,
        document: languageDocument(input),
      }),
      ...(signal === undefined ? {} : { signal }),
    },
  );
  return envelope.result;
}

export async function requestEditorHover(
  input: EditorLanguageRequestInput & {
    readonly position: { readonly line: number; readonly character: number };
  },
  signal?: AbortSignal,
): Promise<LanguageHoverResult> {
  const envelope = await fetchJson<LanguageOperationEnvelope<LanguageHoverResult>>(
    "/api/editor/language",
    {
      method: "POST",
      body: JSON.stringify({
        operation: "hover",
        root: input.root,
        document: languageDocument(input),
        position: input.position,
      }),
      ...(signal === undefined ? {} : { signal }),
    },
  );
  return envelope.result;
}

export async function requestEditorSymbols(
  input: EditorLanguageRequestInput,
  signal?: AbortSignal,
): Promise<LanguageSymbolResult> {
  const envelope = await fetchJson<LanguageOperationEnvelope<LanguageSymbolResult>>(
    "/api/editor/language",
    {
      method: "POST",
      body: JSON.stringify({
        operation: "symbols",
        root: input.root,
        document: languageDocument(input),
      }),
      ...(signal === undefined ? {} : { signal }),
    },
  );
  return envelope.result;
}

export async function requestEditorFormatting(
  input: EditorLanguageRequestInput & { readonly options?: LanguageFormattingOptions },
  signal?: AbortSignal,
): Promise<LanguageFormattingResult> {
  const envelope = await fetchJson<LanguageOperationEnvelope<LanguageFormattingResult>>(
    "/api/editor/language",
    {
      method: "POST",
      body: JSON.stringify({
        operation: "formatting",
        root: input.root,
        document: languageDocument(input),
        ...(input.options === undefined ? {} : { options: input.options }),
      }),
      ...(signal === undefined ? {} : { signal }),
    },
  );
  return envelope.result;
}

export async function requestEditorDefinition(
  input: EditorLanguageRequestInput & {
    readonly position: { readonly line: number; readonly character: number };
  },
  signal?: AbortSignal,
): Promise<LanguageDefinitionResult> {
  const envelope = await fetchJson<LanguageOperationEnvelope<LanguageDefinitionResult>>(
    "/api/editor/language",
    {
      method: "POST",
      body: JSON.stringify({
        operation: "definition",
        root: input.root,
        document: languageDocument(input),
        position: input.position,
      }),
      ...(signal === undefined ? {} : { signal }),
    },
  );
  return envelope.result;
}

async function requestEditorLocationOperation(
  operation: "typeDefinition" | "implementation",
  input: EditorLanguageRequestInput & {
    readonly position: { readonly line: number; readonly character: number };
  },
  signal?: AbortSignal,
): Promise<LanguageDefinitionResult> {
  const envelope = await fetchJson<LanguageOperationEnvelope<LanguageDefinitionResult>>(
    "/api/editor/language",
    {
      method: "POST",
      body: JSON.stringify({
        operation,
        root: input.root,
        document: languageDocument(input),
        position: input.position,
      }),
      ...(signal === undefined ? {} : { signal }),
    },
  );
  return envelope.result;
}

export function requestEditorTypeDefinition(
  input: EditorLanguageRequestInput & {
    readonly position: { readonly line: number; readonly character: number };
  },
  signal?: AbortSignal,
): Promise<LanguageDefinitionResult> {
  return requestEditorLocationOperation("typeDefinition", input, signal);
}

export function requestEditorImplementation(
  input: EditorLanguageRequestInput & {
    readonly position: { readonly line: number; readonly character: number };
  },
  signal?: AbortSignal,
): Promise<LanguageDefinitionResult> {
  return requestEditorLocationOperation("implementation", input, signal);
}

export async function requestEditorCallHierarchy(
  input: EditorLanguageRequestInput & {
    readonly position: { readonly line: number; readonly character: number };
  },
  signal?: AbortSignal,
): Promise<LanguageCallHierarchyResult> {
  const envelope = await fetchJson<LanguageOperationEnvelope<LanguageCallHierarchyResult>>(
    "/api/editor/language",
    {
      method: "POST",
      body: JSON.stringify({
        operation: "callHierarchy",
        root: input.root,
        document: languageDocument(input),
        position: input.position,
      }),
      ...(signal === undefined ? {} : { signal }),
    },
  );
  return envelope.result;
}

export async function requestEditorInlayHints(
  input: EditorLanguageRequestInput & { readonly range: LanguageRange },
  signal?: AbortSignal,
): Promise<LanguageInlayHintsResult> {
  const envelope = await fetchJson<LanguageOperationEnvelope<LanguageInlayHintsResult>>(
    "/api/editor/language",
    {
      method: "POST",
      body: JSON.stringify({
        operation: "inlayHints",
        root: input.root,
        document: languageDocument(input),
        range: input.range,
      }),
      ...(signal === undefined ? {} : { signal }),
    },
  );
  return envelope.result;
}

export async function requestEditorSemanticTokens(
  input: {
    readonly root: string;
    readonly path: string;
    readonly text: string;
    readonly version: number;
  },
  signal?: AbortSignal,
): Promise<ManagedLspSemanticTokenResponse> {
  return fetchJson("/api/editor/language/semantic-tokens", {
    method: "POST",
    body: JSON.stringify({
      schemaVersion: "1",
      root: input.root,
      document: {
        path: input.path,
        languageId: "rust",
        text: input.text,
        version: input.version,
      },
    }),
    ...(signal === undefined ? {} : { signal }),
  });
}

export async function requestEditorReferences(
  input: EditorLanguageRequestInput & {
    readonly position: { readonly line: number; readonly character: number };
  },
  signal?: AbortSignal,
): Promise<LanguageReferencesResult> {
  const envelope = await fetchJson<LanguageOperationEnvelope<LanguageReferencesResult>>(
    "/api/editor/language",
    {
      method: "POST",
      body: JSON.stringify({
        operation: "references",
        root: input.root,
        document: languageDocument(input),
        position: input.position,
      }),
      ...(signal === undefined ? {} : { signal }),
    },
  );
  return envelope.result;
}

export async function requestEditorCodeActions(
  input: EditorLanguageRequestInput & {
    readonly range: LanguageRange;
    readonly diagnostics: readonly LanguageDiagnostic[];
  },
  signal?: AbortSignal,
): Promise<LanguageCodeActionsResult> {
  const envelope = await fetchJson<LanguageOperationEnvelope<LanguageCodeActionsResult>>(
    "/api/editor/language",
    {
      method: "POST",
      body: JSON.stringify({
        operation: "codeActions",
        root: input.root,
        document: languageDocument(input),
        range: input.range,
        diagnostics: input.diagnostics,
      }),
      ...(signal === undefined ? {} : { signal }),
    },
  );
  return envelope.result;
}

export async function requestEditorSignatureHelp(
  input: EditorLanguageRequestInput & {
    readonly position: { readonly line: number; readonly character: number };
  },
  signal?: AbortSignal,
): Promise<LanguageSignatureHelpResult> {
  const envelope = await fetchJson<LanguageOperationEnvelope<LanguageSignatureHelpResult>>(
    "/api/editor/language",
    {
      method: "POST",
      body: JSON.stringify({
        operation: "signatureHelp",
        root: input.root,
        document: languageDocument(input),
        position: input.position,
      }),
      ...(signal === undefined ? {} : { signal }),
    },
  );
  return envelope.result;
}

export async function requestEditorRenamePrepare(
  input: EditorLanguageRequestInput & {
    readonly position: { readonly line: number; readonly character: number };
  },
  signal?: AbortSignal,
): Promise<LanguageRenamePrepareResult> {
  const envelope = await fetchJson<LanguageOperationEnvelope<LanguageRenamePrepareResult>>(
    "/api/editor/language",
    {
      method: "POST",
      body: JSON.stringify({
        operation: "renamePrepare",
        root: input.root,
        document: languageDocument(input),
        position: input.position,
      }),
      ...(signal === undefined ? {} : { signal }),
    },
  );
  return envelope.result;
}

export async function requestEditorRenameApply(
  input: EditorLanguageRequestInput & {
    readonly position: { readonly line: number; readonly character: number };
    readonly newName: string;
  },
  signal?: AbortSignal,
): Promise<LanguageRenameApplyResult> {
  const envelope = await fetchJson<LanguageOperationEnvelope<LanguageRenameApplyResult>>(
    "/api/editor/language",
    {
      method: "POST",
      body: JSON.stringify({
        operation: "renameApply",
        root: input.root,
        document: languageDocument(input),
        position: input.position,
        newName: input.newName,
      }),
      ...(signal === undefined ? {} : { signal }),
    },
  );
  return envelope.result;
}

export async function postEditorAgentSessionSnapshot(
  snapshot: EditorAgentSessionSnapshot,
  bridgeDecisionCapability?: string,
  workbenchSlot?: number,
): Promise<EditorAgentSnapshotResponse> {
  return fetchJson(
    "/api/editor/agent/snapshot",
    withWorkbenchSlot(
      {
        method: "POST",
        body: JSON.stringify({
          schemaVersion: snapshot.schemaVersion,
          kind: "snapshot",
          snapshot,
          ...(bridgeDecisionCapability === undefined ? {} : { bridgeDecisionCapability }),
        }),
      },
      workbenchSlot,
    ),
  );
}

export async function queueEditorAgentAction(
  action: EditorAgentAction,
): Promise<EditorAgentActionQueuedResponse> {
  return fetchJson("/api/editor/agent/actions", {
    method: "POST",
    body: JSON.stringify(action),
  });
}

/** Passive unsaved-buffer protection; this does not register an agent bridge. */
export async function postEditorBufferSafetyRequest(
  request: EditorBufferSnapshotRequest | EditorBufferReleaseRequest,
): Promise<EditorAgentSnapshotResponse> {
  return fetchJson("/api/editor/agent/snapshot", {
    method: "POST",
    body: JSON.stringify(request),
    signal: AbortSignal.timeout(15_000),
  });
}

export async function postEditorAgentActionResult(
  result: EditorAgentActionResultRequest,
): Promise<EditorAgentActionQueuedResponse> {
  return fetchJson("/api/editor/agent/actions", {
    method: "POST",
    body: JSON.stringify(result),
  });
}

// ---------------------------------------------------------------------------
// Issue #185 — Grounded repository Q&A
// ---------------------------------------------------------------------------
// POSTs to the BFF orchestrator which composes the #179-#183 connected-context layers,
// persists the chat round-trip as a normal user/assistant message pair, and returns the
// redacted citation projection. The CSRF header is supplied by `fetchJson` for all non-GET
// methods; the caller never sets it directly.

export async function askGrounded(
  req: GroundedAskRequest,
  signal?: AbortSignal,
  correlationId?: string,
  retainPendingApproval = true,
): Promise<GroundedAnswer> {
  // RequestInit.signal is `AbortSignal | null`. Under exactOptionalPropertyTypes we cannot
  // pass `undefined`, so convert here.
  return fetchJson(
    "/api/chats/messages/grounded",
    {
      method: "POST",
      body: JSON.stringify(req),
      signal: signal ?? null,
      headers: {
        ...pendingApprovalLeaseHeaders(req.clientTurnId, retainPendingApproval),
        ...chatModelStatusHeaders(signal),
      },
    },
    undefined,
    correlationId,
  );
}

// ---------------------------------------------------------------------------
// PDF citation preview
// ---------------------------------------------------------------------------

export async function fetchPdfCitationPreviewStatus(
  input: PdfCitationPreviewStatusRequest,
): Promise<PdfCitationPreviewStatusResponse> {
  return fetchJson("/api/local-knowledge/citation-preview/status", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function openKnowledgeCitationEditorTarget(
  input: KnowledgeCitationEditorTargetRequest,
  correlationId: string,
): Promise<KnowledgeCitationEditorTargetResponse> {
  return fetchJson(
    "/api/local-knowledge/citation-preview/editor-target",
    { method: "POST", body: JSON.stringify(input) },
    undefined,
    correlationId,
  );
}

export async function openPdfCitationPreviewSession(
  input: PdfCitationPreviewSelection,
): Promise<PdfCitationPreviewOpenResponse> {
  return fetchJson("/api/local-knowledge/citation-preview/open", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function closePdfCitationPreviewSession(
  sessionHandle: string,
  expectedExpiresAt?: string,
): Promise<{ ok: true }> {
  return fetchJson(
    `/api/local-knowledge/citation-preview/sessions/${encodeURIComponent(sessionHandle)}`,
    {
      method: "DELETE",
      body: JSON.stringify(expectedExpiresAt === undefined ? {} : { expectedExpiresAt }),
    },
  );
}

export function pdfCitationPreviewDocumentUrl(sessionHandle: string): string {
  return `/api/local-knowledge/citation-preview/sessions/${encodeURIComponent(sessionHandle)}/document`;
}

export async function fetchPdfCitationPreviewDocument(
  sessionHandle: string,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  return fetchBinary(
    pdfCitationPreviewDocumentUrl(sessionHandle),
    signal === undefined ? undefined : { signal },
  );
}

// ---------------------------------------------------------------------------
// Issue #473 (Epic #470) — governed Git delivery action sheet
// ---------------------------------------------------------------------------
// POSTs the content-free repository facts a caller legitimately holds — the proposed resolved action,
// the worktree snapshot and active provider capabilities — to the BFF, which establishes policy,
// approval, and provider-state AUTHORITY server-side and assembles the UI-safe
// GitDeliveryActionSheet projection. The request carries NO authority fields (policy decision,
// providerReady, provider state, expected blockers); the server rejects any such key. The response
// carries counts/flags/names/typed codes only — never diff content, file paths, secrets, or command
// strings. The CSRF header is added by `fetchJson` for the POST.

export async function fetchGitDeliveryActionSheet(
  request: GitDeliveryActionSheetRequest,
  signal?: AbortSignal,
): Promise<GitDeliveryActionSheet> {
  return fetchJson("/api/git-delivery/action-sheet", {
    method: "POST",
    body: JSON.stringify(request),
    ...(signal === undefined ? {} : { signal }),
  });
}

// ---------------------------------------------------------------------------
// Issue #475 (Epic #470) — governed local Git flows (branch / staging / commit)
// ---------------------------------------------------------------------------
// Six POST routes that drive the governed local-mutation kernel server-side. Each request body carries
// `{ schemaVersion: "1", projectId, ... }` where `projectId` is the workspace root path. The CSRF header
// is added by `fetchJson` for the POST. Requests and responses are content-free: counts, structural area
// tokens, branch names, and typed warning / violation / finding codes only — never diff content, raw
// paths, secrets, or the commit-message body. Mutation responses report a `status`; a message-policy
// block returns `{ status: "blocked", blockReason: "message-policy", messageViolations }`.

export type GitDeliveryMutationStatus =
  "succeeded" | "blocked" | "approval-required" | "failed" | "recovery-required";

// Shared mutation response shape for branch + staging + commit execution. Optional fields appear only
// for the matching outcome (block reason, preflight codes, required approvers, execution error code).
export interface GitDeliveryMutationResponse {
  readonly schemaVersion: "1";
  readonly status: GitDeliveryMutationStatus;
  readonly actionKind: string;
  readonly phaseReached?: string;
  readonly policyOutcome?: string;
  readonly blockReason?: string;
  readonly preflightFindingCodes?: readonly string[];
  readonly requiredApprovers?: readonly string[];
  readonly executionErrorCode?: string;
  readonly executionNote?: GitDeliveryExecutionNote;
  readonly messageViolations?: readonly GitCommitMessageViolationCode[];
}

export interface GitDeliveryLocalBranchCreateInput {
  readonly projectId: string;
  readonly branchName: string;
  readonly baseBranchName: string;
  readonly startPointRefHash: string;
  /** `revision`: the branch starts at a detached HEAD's commit; `baseBranchName` only labels it. */
  readonly startPointKind?: "revision";
  readonly approval?: GitDeliveryApprovalClaim;
}

export const fetchGitDeliveryLocalBranchCreate = deferGitDelivery(
  "fetchGitDeliveryLocalBranchCreate",
);

export interface GitDeliveryLocalBranchSwitchInput {
  readonly projectId: string;
  readonly branchName: string;
  readonly approval?: GitDeliveryApprovalClaim;
}

export const fetchGitDeliveryLocalBranchSwitch = deferGitDelivery(
  "fetchGitDeliveryLocalBranchSwitch",
);

export interface GitRepositoryInitializeInput {
  readonly projectId: string;
  readonly initialBranch: "main";
}

export interface GitRepositoryInitializeResponse {
  readonly schemaVersion: "1";
  readonly status: "succeeded";
  readonly initialized: true;
}

export async function initializeGitRepository(
  input: GitRepositoryInitializeInput,
  signal?: AbortSignal,
): Promise<GitRepositoryInitializeResponse> {
  return fetchJson("/api/git-delivery/repository/initialize", {
    method: "POST",
    body: JSON.stringify(input),
    ...(signal === undefined ? {} : { signal }),
  });
}

export interface GitDeliveryStageInput {
  readonly projectId: string;
  readonly pathspecs: readonly string[];
  readonly includeUntracked: boolean;
  readonly approval?: GitDeliveryApprovalClaim;
}

export const fetchGitDeliveryStage = deferGitDelivery("fetchGitDeliveryStage");

export interface GitDeliveryUnstageInput {
  readonly projectId: string;
  readonly pathspecs: readonly string[];
  readonly approval?: GitDeliveryApprovalClaim;
}

export const fetchGitDeliveryUnstage = deferGitDelivery("fetchGitDeliveryUnstage");

export interface GitDeliveryCommitPreviewResponse {
  readonly schemaVersion: "1";
  readonly summary: GitCommitChangeSummary;
  readonly intent: GitCommitIntentAnalysis;
  readonly messageValidation: GitCommitMessageValidation;
  readonly preflightFindingCodes: readonly string[];
  readonly signatureRequirement: "required" | "not-required" | "unavailable";
  readonly policyOutcome: string;
  readonly suggestedMessage?: string;
  readonly policyBlockReason?: string;
}

export interface GitDeliveryCommitDraftResponse {
  readonly schemaVersion: "1";
  readonly status: "succeeded";
  readonly source: "model";
  readonly suggestedMessage: string;
  readonly summary: GitCommitChangeSummary;
}

export const fetchGitDeliveryCommitPreview = deferGitDelivery("fetchGitDeliveryCommitPreview");

export const fetchGitDeliveryCommitDraft = deferGitDelivery("fetchGitDeliveryCommitDraft");

export interface GitDeliveryCommitExecuteInput {
  readonly projectId: string;
  readonly message: string;
  readonly allowEmpty?: boolean;
  readonly approval?: GitDeliveryApprovalClaim;
  readonly userInitiated?: true | undefined;
}

export const fetchGitDeliveryCommitExecute = deferGitDelivery("fetchGitDeliveryCommitExecute");

// ─── Governed remote publish (Issue #476, Epic #470) ────────────────────────────────────────────

export interface GitDeliveryPushInput {
  readonly projectId: string;
  readonly remoteAlias: string;
  readonly remoteBranchName: string;
  readonly sourceBranchName: string;
  readonly forcePush?: boolean;
  readonly setUpstreamTracking?: boolean;
  // #3394 review, finding 1: mandatory for approve/execute (a missing or malformed value is refused
  // as a shape-invalid 400 — never a silent default); optional here only because the SAME type also
  // backs the read-only preview call, which never requires or enforces it (there is nothing to pin
  // or drift against on a single, self-contained read — see pushRoutes.ts's own `validatePreview`).
  // Mirrors the existing `approval` field's shape exactly: present-but-optional on this client type,
  // enforced server-side per route. The execute call always supplies it, captured from the
  // immediately-preceding preview response's own `headCommitSha` (see GitClientWindow.tsx's
  // `runPushSync`) — never re-derived at click time.
  readonly verifiedCommitSha?: string;
  readonly approval?: GitDeliveryApprovalClaim;
}

export interface GitDeliveryPushPreviewResponse {
  readonly schemaVersion: "1";
  readonly remoteAlias: string;
  readonly remoteBranchName: string;
  readonly sourceBranchName: string;
  // The reviewed head SHA to capture and resubmit as `verifiedCommitSha` at approve/execute time.
  // Absent only for an unborn HEAD (nothing to push, so nothing to pin).
  readonly headCommitSha?: string;
  readonly riskClass: string;
  readonly wouldCreateRemoteBranch: boolean;
  readonly wouldTriggerChecks: boolean;
  readonly forceBlocked: boolean;
  readonly signatureRequirement: "required" | "not-required" | "unavailable";
  readonly preflightBlockingCodes: readonly string[];
  readonly preflightAdvisoryCodes: readonly string[];
  readonly policyOutcome: string;
  readonly policyBlockReason?: string;
}

export interface GitDeliveryPushExecuteResponse extends GitDeliveryMutationResponse {
  readonly publishRejectionReason?: string;
  readonly recoveryDisposition?: string;
  readonly recoveryActionHint?: string;
}

export const fetchGitDeliveryPushPreview = deferGitDelivery("fetchGitDeliveryPushPreview");

export const fetchGitDeliveryPushExecute = deferGitDelivery("fetchGitDeliveryPushExecute");

// ─── Fetch / pull sync (Issue #1573 API, consumed by Issue #1576 UI) ─────────────────────────

export interface GitDeliverySyncInput {
  readonly operation: GitSyncOperation;
  readonly projectId: string;
  readonly remote?: string | undefined;
  readonly approval?: GitDeliveryApprovalClaim;
  readonly userInitiated?: true | undefined;
}

type GitWorkbenchApi = typeof import("./coding-workbench-lazy-fetchers");
type DeferredGitDelivery =
  | "fetchGitDeliveryLocalBranchCreate"
  | "fetchGitDeliveryLocalBranchSwitch"
  | "fetchGitDeliveryStage"
  | "fetchGitDeliveryUnstage"
  | "fetchGitDeliveryCommitPreview"
  | "fetchGitDeliveryCommitDraft"
  | "fetchGitDeliveryCommitExecute"
  | "fetchGitDeliveryPushPreview"
  | "fetchGitDeliveryPushExecute"
  | "fetchGitDeliveryPrPreview"
  | "fetchGitDeliveryPrExecute"
  | "fetchGitDeliveryMergePreview"
  | "fetchGitDeliveryMergeApprove"
  | "fetchGitDeliveryMergeExecute"
  | "fetchGitDeliveryPrMarkReadyApprove"
  | "fetchGitDeliveryPrMarkReadyExecute"
  | "fetchGitDeliveryCommitApprove"
  | "fetchGitDeliveryPushApprove"
  | "fetchGitDeliveryPrApprove";

type DeferredFn<K extends DeferredGitDelivery> = (
  input: Parameters<GitWorkbenchApi[K]>[1],
  signal?: AbortSignal,
) => ReturnType<GitWorkbenchApi[K]>;

// Delivery bodies share the lazy Git owner. The command is snapshotted before the asynchronous
// module load so caller changes cannot alter the reviewed command, and an aborted load is refused
// before the HTTP port is invoked.
function deferGitDelivery<K extends DeferredGitDelivery>(name: K): DeferredFn<K> {
  return (async (input: Parameters<GitWorkbenchApi[K]>[1], signal?: AbortSignal) => {
    const command = structuredClone(input);
    const api = await loadGitWorkbenchApi();
    signal?.throwIfAborted();
    const call = api[name] as (
      fetchJson: Parameters<GitWorkbenchApi[K]>[0],
      command: unknown,
      signal?: AbortSignal,
    ) => unknown;
    return call(fetchJson, command, signal);
  }) as DeferredFn<K>;
}

async function loadGitWorkbenchApi(
  moduleLoadFailure: ClientModuleLoadFailure = "git-sync",
  correlationId?: string,
): Promise<typeof import("./coding-workbench-lazy-fetchers")> {
  try {
    return await import("./coding-workbench-lazy-fetchers");
  } catch (cause) {
    const error = new ApiError(
      "MODULE_LOAD_FAILED",
      translate(readStoredLocale(), "git.error.moduleLoadFailed"),
      0,
    );
    error.correlationId = correlationId ?? newClientCorrelationId();
    error.cause = cause;
    reportClientDiagnostic("git:module-load-failed", {
      kind: "other",
      errorKind: "unavailable",
      correlationId: error.correlationId,
      moduleLoadFailure,
      errorEvidence: clientErrorEvidence(cause),
    });
    throw error;
  }
}

export async function fetchGitDeliverySyncPreview(
  input: GitDeliverySyncInput,
  signal?: AbortSignal,
): Promise<GitSyncPreview> {
  const api = await loadGitWorkbenchApi();
  return api.fetchGitSyncPreview(fetchJson, input, signal);
}

export async function fetchGitDeliverySyncExecute(
  input: GitDeliverySyncInput,
  signal?: AbortSignal,
): Promise<GitSyncExecuteResponse> {
  const api = await loadGitWorkbenchApi();
  return api.fetchGitSyncExecute(fetchJson, input, signal);
}

export interface GitDeliverySyncApproveResponse {
  readonly schemaVersion: "1";
  readonly approval: GitDeliveryApprovalClaim;
  readonly expiresAt: string;
}

export async function fetchGitDeliverySyncApprove(
  input: Omit<GitDeliverySyncInput, "approval" | "userInitiated">,
  signal?: AbortSignal,
): Promise<GitDeliverySyncApproveResponse> {
  const api = await loadGitWorkbenchApi();
  return api.fetchGitSyncApprove(fetchJson, input, signal);
}

/**
 * Treats one explicit Fetch/Pull action as the local user's own request. Agent/background sync
 * callers use the low-level approve/execute pair instead.
 */
export async function proposeGitDeliverySync(
  input: Omit<GitDeliverySyncInput, "approval" | "userInitiated">,
  signal?: AbortSignal,
): Promise<GitSyncExecuteResponse> {
  return fetchGitDeliverySyncExecute({ ...input, userInitiated: true }, signal);
}

// ─── Governed GitHub pull request command center (#477, ADR-0064) ────────────────────────────────────

export type GitDeliveryPrKind = "pr-create" | "pr-update";

// The PR command-center input. Title/body are user content flowing to the provider; only their byte
// lengths reach the evidence ledger server-side.
export interface GitDeliveryPrInput {
  readonly projectId: string;
  readonly kind: GitDeliveryPrKind;
  readonly ownerAndRepo: string;
  readonly headBranchName: string;
  readonly baseBranchName: string;
  readonly title: string;
  readonly body: string;
  readonly isDraft?: boolean;
  readonly prExternalId?: string;
  readonly convertToDraft?: boolean;
  readonly convertFromDraft?: boolean;
  // #3394 review, finding 2: mandatory for approve/execute (a missing or malformed value is refused
  // as a shape-invalid 400 — never a silent default); optional here only because the SAME type also
  // backs the read-only preview call, which never requires or enforces it. Mirrors `approval`'s
  // shape exactly: present-but-optional on this client type, enforced server-side per route. The
  // execute call always supplies it, captured from the immediately-preceding preview response's own
  // `headCommitSha` (see GovernedPullRequestCard.tsx) — never re-derived at click time.
  readonly verifiedCommitSha?: string;
  readonly approval?: GitDeliveryApprovalClaim;
}

export interface GitDeliveryPrReadiness {
  readonly objectExists: boolean;
  readonly reviewReady: boolean;
  readonly blockerCodes: readonly string[];
}

export interface GitDeliveryPrPreviewResponse {
  readonly schemaVersion: "1";
  readonly actionKind: GitDeliveryPrKind;
  readonly headBranchName: string;
  readonly baseBranchName: string;
  // The reviewed head commit to capture and resubmit as `verifiedCommitSha` at approve/execute time
  // (mirrors push's own preview addition). Absent only for an unborn HEAD.
  readonly headCommitSha?: string;
  readonly riskClass: string;
  readonly riskSeverity: number;
  readonly isDraft: boolean;
  readonly policyOutcome: string;
  readonly policyBlockReason?: string;
  readonly composedTitle: string;
  readonly composedBody: string;
  readonly riskNarrative: string;
  readonly recommendation: string;
  readonly readiness: GitDeliveryPrReadiness;
  readonly suggestedLabels: readonly string[];
  readonly suggestedIssueRefs: readonly string[];
  readonly titleByteLength: number;
  readonly bodyByteLength: number;
}

export interface GitDeliveryPrExecuteResponse extends GitDeliveryMutationResponse {
  readonly prRejectionReason?: string;
  readonly recoveryDisposition?: string;
  readonly recoveryActionHint?: string;
  readonly createdPrExternalId?: string;
}

export const fetchGitDeliveryPrPreview = deferGitDelivery("fetchGitDeliveryPrPreview");

export const fetchGitDeliveryPrExecute = deferGitDelivery("fetchGitDeliveryPrExecute");

// ─── Governed merge command center (#478, ADR-0087) ──────────────────────────────────────────────────

export type GitDeliveryMergeStrategy = "squash" | "rebase" | "merge-commit" | "provider-default";

// The governed merge input. Only the content-free merge facts (PR number, strategy, delete flag) reach
// the evidence ledger server-side; no diff content ever leaves the provider boundary.
export interface GitDeliveryMergeInput {
  readonly projectId: string;
  readonly ownerAndRepo: string;
  readonly prExternalId: string;
  readonly baseBranchName: string;
  readonly headBranchName: string;
  readonly mergeStrategy: GitDeliveryMergeStrategy;
  readonly deleteBranchAfterMerge: boolean;
  readonly expectedHeadRefHash?: string;
  readonly approval?: GitDeliveryApprovalClaim;
}

// A per-blocker readiness view carrying the precise code AND its recovery information (remediation class
// and a recovery action hint where one applies), so the UI can render recovery guidance for pre-merge
// readiness blocks — not only for provider-time rejections (AC3).
export interface GitDeliveryMergeBlocker {
  readonly code: string;
  readonly severity: string;
  readonly remediation: string;
  readonly actionHint?: string;
}

export interface GitDeliveryMergeReadiness {
  readonly mergeable: boolean;
  readonly blockers: readonly GitDeliveryMergeBlocker[];
}

export interface GitDeliveryMergePreviewResponse {
  readonly schemaVersion: "1";
  readonly actionKind: "merge";
  readonly baseBranchName: string;
  readonly headBranchName: string;
  readonly prExternalId: string;
  readonly riskClass: string;
  readonly riskSeverity: number;
  readonly requestedStrategy: GitDeliveryMergeStrategy;
  // The strategies the user may choose from (policy ∩ provider capability) — the UI must NOT hard-code a
  // default; it defaults the selection to selectedDefaultStrategy (AC2).
  readonly eligibleStrategies: readonly GitDeliveryMergeStrategy[];
  readonly selectedDefaultStrategy?: GitDeliveryMergeStrategy;
  readonly requestedStrategyEligible: boolean;
  readonly policyOutcome: string;
  readonly policyBlockReason?: string;
  readonly requiresApproval: boolean;
  readonly readiness: GitDeliveryMergeReadiness;
  readonly recommendation: string;
  // The provider's current head commit SHA for this PR, when the readiness read reported one. The
  // execute call should forward it back as `expectedHeadRefHash` so the merge is pinned to the exact
  // head the readiness/approval decision was made against (the GitHub `sha` guard) — never an unpinned
  // "merge whatever the head is right now" call.
  readonly headRefHash?: string;
}

export interface GitDeliveryMergeApproveResponse {
  readonly schemaVersion: "1";
  readonly approval: GitDeliveryApprovalClaim;
  readonly expiresAt: string;
}

export interface GitDeliveryMergeExecuteResponse extends GitDeliveryMutationResponse {
  readonly mergeRejectionReason?: string;
  readonly recoveryDisposition?: string;
  readonly recoveryActionHint?: string;
  readonly mergeable?: boolean;
  readonly readinessBlockers?: readonly GitDeliveryMergeBlocker[];
  readonly merged?: boolean;
  readonly mergeConfirmation?: GitMergeConfirmation;
  readonly branchDeleted?: boolean;
}

export const fetchGitDeliveryMergePreview = deferGitDelivery("fetchGitDeliveryMergePreview");

// Mints the server-issued approval claim the default approval-gated merge policy pack requires. The
// caller must pass the EXACT SAME input (target + strategy + delete flag + expectedHeadRefHash) it
// will subsequently pass to `fetchGitDeliveryMergeExecute` — the server binds the mint to that exact
// typed command, and a mismatched execute call is rejected (see mergeRoutes.ts `createHandleMergeApprove`).
export const fetchGitDeliveryMergeApprove = deferGitDelivery("fetchGitDeliveryMergeApprove");

export const fetchGitDeliveryMergeExecute = deferGitDelivery("fetchGitDeliveryMergeExecute");

// ---------------------------------------------------------------------------
// Coding Workbench journey observation (#3389) — read-only refresh/reconciliation of the accepted
// draft delivery run's confirmed PR and bound issue. Admitted by the server's per-checkout
// GitHub-reader grant, never the run-bound mutation gate, so it works after the run has terminated.
//
// The validator + fetcher live in `./coding-workbench-lazy-fetchers.ts` (epic #3384 final-audit
// F18): `isJourneyOutcome` transitively pulls in `git-journey-validation` and its own dependency
// graph, weight the desktop shell's first-load chunk never needs since every caller
// (CodingWorkbenchWindow) is already behind a `next/dynamic({ ssr: false })` boundary. This function
// keeps its name and signature so no caller needs to change.
// ---------------------------------------------------------------------------

export type CodingWorkbenchJourneyRefreshResult =
  | { readonly status: "observed"; readonly outcome: JourneyOutcome }
  | { readonly status: "unavailable"; readonly reason: string };

/** Reads/refreshes the bounded journey observation for one accepted draft-delivery run (#3389). */
export async function fetchCodingWorkbenchJourneyRefresh(
  input: { readonly runId: string },
  signal?: AbortSignal,
): Promise<CodingWorkbenchJourneyRefreshResult> {
  const adapter = await import("./coding-workbench-lazy-fetchers");
  return adapter.fetchCodingWorkbenchJourneyRefresh(fetchJson, input, signal);
}

// ---------------------------------------------------------------------------
// Coding Workbench issue intake and GitHub issue reader grant (#3385)
// ---------------------------------------------------------------------------

/**
 * The bounded, server-resolved preview of one GitHub issue. Every string is UNTRUSTED content —
 * issue text is authored by whoever can write on the tracker — so the renderer shows it as plain
 * text nodes only. The bounds below are the client's own ceiling on what it will hand to that
 * renderer; the server bounds the same values first, and a body outside them is a contract failure,
 * never something to truncate quietly.
 */
export type GitHubIssuePreviewResponseWire = CodingWorkbenchIssuePreviewResponseWire;
export type CodingWorkbenchIssuePreviewRequest = CodingWorkbenchIssuePreviewRequestWire;

// Bound imported from the contract's runtime subpath, never restated: a client cap that drifts
// from the server's own would let the client accept input the server always rejects, and vice
// versa (same restated-formula class as #2285). The issue-preview title/excerpt bounds and the
// owner/repo shape check live with the rest of the issue-preview validator in
// `./coding-workbench-lazy-fetchers.ts` (epic #3384 final-audit F18) -- this is the one binding
// from that contract module CodingWorkbenchIssueIntake.tsx still needs synchronously (a
// `maxLength` prop outside the dynamic() boundary), so it stays an eager re-export here.
// GITHUB_ISSUE_BINDING_ID_MAX_CHARS, SHA256_HEX, isRecordValue and isBoundedText live in
// `./api-shared-primitives.ts` (imported and re-exported near the top of this file) so this
// module and `./coding-workbench-lazy-fetchers.ts` both depend on that leaf instead of on each
// other -- see the comment there for why.

/**
 * Resolve and preview a GitHub issue for the repository at `input.repositoryPath` (#3385). The
 * validator + request live in `./coding-workbench-lazy-fetchers.ts` (epic #3384 final-audit F18):
 * `isGitHubOwnerAndRepo` and the issue-preview bounds pull in the rest of
 * `coding-workbench-runtime`, weight the desktop shell's first-load chunk never needs since every
 * caller (CodingWorkbenchIssueIntake, via `useCodingWorkbenchIssueIntake`) is already behind a
 * `next/dynamic({ ssr: false })` boundary. This function keeps its name and signature so no caller
 * needs to change.
 */
export async function previewCodingWorkbenchIssue(
  input: CodingWorkbenchIssuePreviewRequest,
  signal?: AbortSignal,
  correlationId?: string,
): Promise<GitHubIssuePreviewResponseWire> {
  const adapter = await import("./coding-workbench-lazy-fetchers");
  return adapter.previewCodingWorkbenchIssue(fetchJson, input, signal, correlationId);
}

export function validateGitHubIssueReaderAuthorization(value: unknown): GitRepositoryValidation {
  if (!isRecordValue(value)) return { ok: false, reasons: ["authorization must be an object"] };
  const reasons: string[] = [];
  if (!isBoundedText(value.repositoryId, GITHUB_ISSUE_BINDING_ID_MAX_CHARS)) {
    reasons.push("authorization.repositoryId must be a bounded id");
  }
  if (typeof value.authorized !== "boolean")
    reasons.push("authorization.authorized must be boolean");
  if (!Number.isSafeInteger(value.revision) || Number(value.revision) < 0) {
    reasons.push("authorization.revision must be a non-negative integer");
  }
  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
}

/** The per-checkout GitHub issue reader grant for a registered project path (#3385). */
export async function fetchGitHubIssueReaderAuthorization(
  repositoryPath: string,
  signal?: AbortSignal,
): Promise<GitHubIssueReaderAuthorizationWire> {
  const params = new URLSearchParams({ repositoryPath });
  return fetchJson(
    `/api/coding-workbench/github-authorization?${params.toString()}`,
    signal === undefined ? undefined : { signal },
    validateGitHubIssueReaderAuthorization,
  );
}

/**
 * Grant or revoke the reader for one registered checkout. `expectedRevision` is the revision the
 * caller last read; the server answers 409 `CONFLICT` when it moved, and the caller re-reads
 * rather than retrying blind.
 */
export async function updateGitHubIssueReaderAuthorization(
  input: UpdateGitHubIssueReaderAuthorizationWire,
  signal?: AbortSignal,
): Promise<GitHubIssueReaderAuthorizationWire> {
  return fetchJson(
    "/api/coding-workbench/github-authorization",
    {
      method: "PUT",
      body: JSON.stringify({
        repositoryPath: input.repositoryPath,
        authorized: input.authorized,
        expectedRevision: input.expectedRevision,
      }),
      ...(signal === undefined ? {} : { signal }),
    },
    validateGitHubIssueReaderAuthorization,
  );
}

// ─── Issue #3400 — Git-to-Chat connect/refresh (server-resolved comparison, never a browser root)

export type { GitChangeBlockedReason } from "@oscharko-dev/keiko-contracts/bff-wire";
export type { GitChangeConnectResponse, GitChangeRefreshResponse };

export interface ConnectGitChangeComparisonInput {
  readonly chatId: string;
  readonly mode: "comparison";
  readonly headRef: string;
  readonly baseRef: string;
}

export interface ConnectGitChangePullRequestInput {
  readonly chatId: string;
  readonly mode: "pull-request";
  readonly headRef: string;
}

export type ConnectGitChangeInput =
  ConnectGitChangeComparisonInput | ConnectGitChangePullRequestInput;

/**
 * Connects the Git window's selected comparison (an exact local base/head, or one open
 * same-repository pull request) to a Chat. The browser sends only the chat id and a ref/mode
 * selection — the server resolves the trusted repository, captures the immutable snapshot and
 * records the relationship; the response carries only server-issued facts.
 */
export async function connectGitChangeToChat(
  input: ConnectGitChangeInput,
  signal?: AbortSignal,
  correlationId?: string,
): Promise<GitChangeConnectResponse> {
  const api = await loadGitWorkbenchApi("git-sync", correlationId);
  return api.connectGitChangeToChat(fetchJson, input, signal, correlationId);
}

/** Refreshes a connected comparison through the same validated Git request boundary. */
export async function refreshGitChangeScope(
  chatId: string,
  relationshipId: string,
  signal?: AbortSignal,
  correlationId?: string,
): Promise<GitChangeRefreshResponse> {
  const api = await loadGitWorkbenchApi("git-sync", correlationId);
  return api.refreshGitChangeScope(fetchJson, chatId, relationshipId, signal, correlationId);
}

// ─── Governed PR mark-ready intent (#3389, epic #3384, ADR-0086) ──────────────────────────────────
//
// A separate, narrower client from the generic pr-create/pr-update pair above: the draft->ready
// transition never carries title/body/base — only the exact facts the one-use approval binds
// (owner/repo, PR number, base/head SHA, the PR's base branch NAME, a digest over the readiness
// snapshot that justified the proposal). Consumed by the Coding Workbench journey outcome's
// propose-ready control, never by GovernedPullRequestCard (which has neither the SHAs nor the
// readiness digest to bind).
//
// `baseRef` mirrors `PrMarkReadyCommand.baseRef` (prMarkReadyExecution.ts): the server's mint route
// requires it unconditionally (`buildMarkReadyCommand`'s `isBaseBranchName` check) so the live
// requirements/conflict re-read can address GitHub's branch-keyed endpoints — omitting it fails the
// mint with a clean 400 (#3389 repair).

export interface GitDeliveryPrMarkReadyInput {
  readonly projectId: string;
  readonly ownerAndRepo: string;
  readonly prExternalId: string;
  readonly headSha: string;
  readonly baseSha: string;
  readonly baseRef: string;
  readonly readinessDigest: string;
  readonly approval?: GitDeliveryApprovalClaim;
}

export interface GitDeliveryPrMarkReadyApproveResponse {
  readonly schemaVersion: "1";
  readonly approval: GitDeliveryApprovalClaim;
  readonly expiresAt: string;
}

export interface GitDeliveryPrMarkReadyExecuteResponse {
  readonly schemaVersion: "1";
  readonly actionKind: "pr-mark-ready";
  readonly status: "succeeded" | "failed" | "aborted" | "approval-required";
  readonly executionErrorCode?: string;
  readonly rejectionReason?: string;
}

export const fetchGitDeliveryPrMarkReadyApprove = deferGitDelivery(
  "fetchGitDeliveryPrMarkReadyApprove",
);

export const fetchGitDeliveryPrMarkReadyExecute = deferGitDelivery(
  "fetchGitDeliveryPrMarkReadyExecute",
);

/**
 * Mints then immediately redeems the one-use pr-mark-ready approval — the mint/execute pair a
 * single "Propose ready" click performs as one governed action. A mint failure (network, bad
 * request, deployment-mode denial) rejects before any execute attempt is made.
 */
export async function proposePrMarkReady(
  input: Omit<GitDeliveryPrMarkReadyInput, "approval">,
  signal?: AbortSignal,
): Promise<GitDeliveryPrMarkReadyExecuteResponse> {
  const minted = await fetchGitDeliveryPrMarkReadyApprove(input, signal);
  return fetchGitDeliveryPrMarkReadyExecute({ ...input, approval: minted.approval }, signal);
}

// ─── Governed commit/push/pull-request approval mint (#3386 commit, #3387 push and pull request) ──
//
// An accepted run's commit/push/pr-create/pr-update mutation now requires an actually consumed,
// server-issued approval claim regardless of what the repository policy pack decides (epic #3384
// correction 5, ADR-0138 D2/D4) — never mode-denied merely because the mode is lower. These mirror
// fetchGitDeliveryMergeApprove exactly: the caller passes the EXACT SAME input it will subsequently
// pass to the matching execute call (commitRoutes.ts/pushRoutes.ts/prRoutes.ts `createHandle*Approve`
// rebuild the identical typed command from the identical request body and bind the mint to it), so a
// claim minted for a different command, run, or operation is never redeemable by execute.

export interface GitDeliveryCommitApproveResponse {
  readonly schemaVersion: "1";
  readonly approval: GitDeliveryApprovalClaim;
  readonly expiresAt: string;
}

export const fetchGitDeliveryCommitApprove = deferGitDelivery("fetchGitDeliveryCommitApprove");

export interface GitDeliveryPushApproveResponse {
  readonly schemaVersion: "1";
  readonly approval: GitDeliveryApprovalClaim;
  readonly expiresAt: string;
}

export const fetchGitDeliveryPushApprove = deferGitDelivery("fetchGitDeliveryPushApprove");

export interface GitDeliveryPrApproveResponse {
  readonly schemaVersion: "1";
  readonly approval: GitDeliveryApprovalClaim;
  readonly expiresAt: string;
}

export const fetchGitDeliveryPrApprove = deferGitDelivery("fetchGitDeliveryPrApprove");

/**
 * Mints then immediately redeems the one-use commit approval — the mint/execute pair a single
 * "Commit" action performs as one governed action (epic #3384 correction 5). A denied mint is a
 * hard admission refusal (missing/stale run, workspace mismatch, or mode denial), so it propagates
 * through the caller's ordinary error state. Only the execute route may return the explicit
 * `approval-required` outcome after successful admission.
 */
export async function proposeCommit(
  input: Omit<GitDeliveryCommitExecuteInput, "approval">,
  signal?: AbortSignal,
): Promise<GitDeliveryMutationResponse> {
  const localUserInput = { ...input, userInitiated: true as const };
  const minted = await fetchGitDeliveryCommitApprove(localUserInput, signal);
  return fetchGitDeliveryCommitExecute({ ...localUserInput, approval: minted.approval }, signal);
}

/**
 * Mints then immediately redeems the one-use push approval — the mint/execute pair a single
 * "Push" action performs as one governed action (epic #3384 correction 5: an unconditional
 * approval requirement, never mode-denied). Mirrors `proposePrMarkReady`, with the same mint-
 * hard-denial behavior as `proposeCommit`: a refused mint propagates to the caller, while the
 * execute route remains the sole owner of an explicit `approval-required` outcome.
 */
export async function proposePush(
  input: Omit<GitDeliveryPushInput, "approval">,
  signal?: AbortSignal,
): Promise<GitDeliveryPushExecuteResponse> {
  const minted = await fetchGitDeliveryPushApprove(input, signal);
  return fetchGitDeliveryPushExecute({ ...input, approval: minted.approval }, signal);
}

// ─── Governed PR-description application (#3399, epic #3384 correction 4, ADR-0086) ───────────────
//
// Reviewed Keiko-generated description text placed into the actual pull-request body while
// preserving repository templates and human-authored content outside one versioned managed region.
// Preview NEVER mutates the remote PR; approve mints the one-use description-apply approval bound
// server-side to the exact proposal (repository, PR, base/head, current-body and outside-region
// digests, draft version, final-body digest — prDescriptionRoutes.ts); apply re-reads current PR
// base/head/body immediately before the effect and sends a body-only PATCH on an exact match. The
// server retains the proposal between calls, so only the bounded `proposalId` — never a bearer
// claim — travels with approve/apply. `finalBody`/`managedRegion` are rendered by trusted server
// code (branding, template preservation) and must be shown byte-for-byte, never recomposed here.

export interface GitDeliveryPrDescriptionTarget {
  readonly projectId: string;
  readonly ownerAndRepo: string;
  readonly prNumber: number;
  readonly snapshotDigest?: string;
}

export interface GitDeliveryPrDescriptionPreviewInput extends GitDeliveryPrDescriptionTarget {
  readonly language: PrDescriptionLanguage;
  readonly refinement?: string;
}

export interface GitDeliveryPrDescriptionProposalInput extends GitDeliveryPrDescriptionTarget {
  readonly proposalId: string;
}

export interface PrDescriptionPreviewWire {
  readonly proposalId: string;
  readonly expiresAt: string;
  readonly status: PrDescriptionApplicationStatus;
  readonly finalBody: string;
  readonly managedRegion: string;
  readonly concurrencyLimitation: string;
}

export type PrDescriptionApplicationResultWire =
  | { readonly outcome: "preview"; readonly preview: PrDescriptionPreviewWire }
  | { readonly outcome: "observed"; readonly status: PrDescriptionApplicationStatus }
  | { readonly outcome: "blocked"; readonly reason: PrDescriptionApplicationReason };

export interface GitDeliveryPrDescriptionApproveResponse {
  readonly schemaVersion: "1";
  readonly proposalId: string;
  readonly expiresAt: string;
}

export type {
  PrDescriptionLanguage,
  PrDescriptionApplicationStatus,
  PrDescriptionApplicationReason,
};

// The validators + fetchers live in `./coding-workbench-lazy-fetchers.ts` (epic #3384 final-audit
// F18): `isPrDescriptionApplicationStatus`/`PR_DESCRIPTION_APPLICATION_REASON_STATES` pull in
// `pr-description-application`, and `PR_DESCRIPTION_LANGUAGES` pulls in `pr-description` -- weight
// the desktop shell's first-load chunk never needs since every caller (GovernedPullRequestCard,
// GitClientWindow) is already behind a `next/dynamic({ ssr: false })` boundary. These functions keep
// their names and signatures so no caller needs to change.

export async function fetchGitDeliveryPrDescriptionPreview(
  input: GitDeliveryPrDescriptionPreviewInput,
  signal?: AbortSignal,
): Promise<PrDescriptionApplicationResultWire> {
  const adapter = await import("./coding-workbench-lazy-fetchers");
  return adapter.fetchGitDeliveryPrDescriptionPreview(fetchJson, input, signal);
}

export async function fetchGitDeliveryPrDescriptionReview(
  input: GitDeliveryPrDescriptionProposalInput,
  signal?: AbortSignal,
): Promise<PrDescriptionApplicationResultWire> {
  const adapter = await import("./coding-workbench-lazy-fetchers");
  return adapter.fetchGitDeliveryPrDescriptionReview(fetchJson, input, signal);
}

export async function fetchGitDeliveryPrDescriptionApprove(
  input: GitDeliveryPrDescriptionProposalInput,
  signal?: AbortSignal,
): Promise<GitDeliveryPrDescriptionApproveResponse> {
  const adapter = await import("./coding-workbench-lazy-fetchers");
  return adapter.fetchGitDeliveryPrDescriptionApprove(fetchJson, input, signal);
}

export async function fetchGitDeliveryPrDescriptionApply(
  input: GitDeliveryPrDescriptionProposalInput,
  signal?: AbortSignal,
): Promise<PrDescriptionApplicationResultWire> {
  const adapter = await import("./coding-workbench-lazy-fetchers");
  return adapter.fetchGitDeliveryPrDescriptionApply(fetchJson, input, signal);
}

export async function fetchGitDeliveryPrDescriptionStatus(
  input: GitDeliveryPrDescriptionTarget,
  signal?: AbortSignal,
): Promise<PrDescriptionApplicationResultWire> {
  const adapter = await import("./coding-workbench-lazy-fetchers");
  return adapter.fetchGitDeliveryPrDescriptionStatus(fetchJson, input, signal);
}

// ─── Issue #3400 final-audit F5 — Chat's apply action (body-only, shared #3399 service) ─────────
//
// The ONLY write action Chat's connected git-change scope exposes (Frozen Product Decision 6):
// applies an already-approved PR-description proposal through the SAME #3399
// `PrDescriptionApplicationService` the pr-description preview/approve/apply routes above reuse.
// The browser sends only the chat/relationship/proposal ids -- never `ownerAndRepo` -- so the
// server re-derives the repository identity live from the SAME trusted checkout the scope was
// connected against (chat-handlers.ts's `createHandleGitChangeApplyDescription`), never a
// browser-authored identity.

export interface ApplyGitChangeChatDescriptionInput {
  readonly chatId: string;
  readonly relationshipId: string;
  readonly proposalId: string;
}

export async function approveGitChangeChatDescription(
  input: ApplyGitChangeChatDescriptionInput,
  signal?: AbortSignal,
  correlationId?: string,
): Promise<GitDeliveryPrDescriptionApproveResponse> {
  return fetchJson<GitDeliveryPrDescriptionApproveResponse>(
    "/api/git-change/approve-description",
    {
      method: "POST",
      body: JSON.stringify({ schemaVersion: "1", ...input }),
      ...(signal === undefined ? {} : { signal }),
    },
    undefined,
    correlationId,
  );
}

export async function reviewGitChangeChatDescription(
  input: ApplyGitChangeChatDescriptionInput,
  signal?: AbortSignal,
  correlationId?: string,
): Promise<PrDescriptionApplicationResultWire> {
  const adapter = await import("./coding-workbench-lazy-fetchers");
  return fetchJson<PrDescriptionApplicationResultWire>(
    "/api/git-change/review-description",
    {
      method: "POST",
      body: JSON.stringify({ schemaVersion: "1", ...input }),
      ...(signal === undefined ? {} : { signal }),
    },
    adapter.validatePrDescriptionApplicationResultWire,
    correlationId,
  );
}

/**
 * Applies an already-approved description proposal for a Chat-connected git-change scope. One-use:
 * the server consumes the approval on the first call and answers 409 on any replay.
 */
export async function applyGitChangeChatDescription(
  input: ApplyGitChangeChatDescriptionInput,
  signal?: AbortSignal,
  correlationId?: string,
): Promise<PrDescriptionApplicationResultWire> {
  const adapter = await import("./coding-workbench-lazy-fetchers");
  return fetchJson<PrDescriptionApplicationResultWire>(
    "/api/git-change/apply-description",
    {
      method: "POST",
      body: JSON.stringify({ schemaVersion: "1", ...input }),
      ...(signal === undefined ? {} : { signal }),
    },
    adapter.validateGitChangeApplyDescriptionResponse,
    correlationId,
  );
}

export function fetchChatContextStatus(
  chatId: string,
  projectPath: string,
  modelId: string,
  signal?: AbortSignal,
): Promise<ChatContextStatusWire> {
  const params = new URLSearchParams({ chatId, projectPath, modelId });
  return fetchJson(
    `/api/chats/context?${params.toString()}`,
    signal === undefined ? undefined : { signal },
  );
}

export function compactChatContext(
  chatId: string,
  projectPath: string,
  modelId: string,
  signal?: AbortSignal,
): Promise<ChatContextStatusWire> {
  return fetchJson("/api/chats/context/compact", {
    method: "POST",
    body: JSON.stringify({ chatId, projectPath, modelId }),
    ...(signal === undefined ? {} : { signal }),
  });
}
