"use client";

import {
  insertInterruptedAnswer,
  isCanonicalAssistant,
  isInterruptedAnswer,
  streamingAssistantDraft,
  type StreamingAssistantDraft,
} from "../chat-interrupted-answer";

import { useAskAgainOnSessionReturn } from "./useAskAgainOnSessionReturn";
import { notifyCompletedChatMemoryChanges } from "@/lib/memory-vault-view-changes";
import { confirmedSourceChat, hasPendingSourceWrite } from "@/lib/pending-source-writes";
import { isMemoryInterfaceOffered } from "../windows/interfaceOffer";
import type { LiveCodingSessionMemoryHold } from "@/lib/live-coding-session";
import { observeTurnConnection } from "@/lib/chat-turn-connection";
import {
  loadChatModule,
  raceUiAbort,
  watchBufferedModelStatusLazily,
  watchBufferedRequest,
  watchChatSourceDeliveriesLazily,
} from "@/lib/chat-buffered-model-status-lazy";
import { notifyCodingHistoryRepositoryRemoved } from "@/lib/coding-history-events";
import { restoredPendingToolTurn, useRestoredToolTurn } from "./useRestoredToolTurn";
import { desktopChatInputSizeCheck, type DraftEntry } from "./chat-draft-state";
import { useChatDraft, useChatDraftUnloadGuard, type ChatDraftPersistence } from "./useChatDraft";
import type { ChatCreationModelChoice } from "./chatCreationModelChoice";
import {
  useChatMarkdownSkill,
  chatSkillBlocksSend,
  expectedMarkdownSkillSelection,
  type ChatMarkdownSkill,
} from "./useChatMarkdownSkill";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  classifyAttachmentMime,
  MAX_ATTACHMENT_BYTES,
} from "@oscharko-dev/keiko-contracts/runtime/bff-wire";
import { type Locale, useLocale, useTranslate } from "@/lib/i18n";
import { isSvgFile, SVG_TEXT_MIME } from "../composer/svgAttachment";
import {
  clearChatScopeTransitions,
  useChatScopeCancellation,
  refuseChatScopeSend,
  useChatScopeTransition,
  type ChatScopeTransition,
} from "../windows/chatWindowActivity";
import {
  ATTACHMENT_CLEANUP_DEFERRED_ERROR,
  ChatStreamAdmissionCancelled,
  DRAFT_ATTACHMENTS_UNSAVED_ERROR,
  MODEL_SELECTION_HELD_ERROR,
  MODEL_SELECTION_REMOVED_ERROR,
  NO_CONVERSATION_MODEL_ERROR,
  SKILL_SELECTION_UNAVAILABLE_ERROR,
} from "@/lib/chat-session-error";
import type { ConversationAttachmentDescriptorWire, MemoryId } from "@oscharko-dev/keiko-contracts";
import {
  type DesktopChatCreateRequestWire,
  type DesktopChatStreamModelProgressEvent,
  type GatewayModelsResponseWire,
  MAX_DESKTOP_CHAT_CLIENT_TURN_ID_CHARS,
  MAX_DESKTOP_CHAT_INPUT_BYTES,
  canonicalDesktopChatTurnReferenceSeed,
  isGroundingScopeIdentity,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  ApiError,
  StreamingUnavailableError,
  askGrounded,
  clearProjectCache,
  createDesktopChat,
  cancelDesktopChatTurn,
  createProject,
  fetchChatMessages,
  fetchChats,
  fetchModels,
  fetchProjects,
  projectResponseWarningMessage,
  resetModelRequestCache,
  regenerateDesktopChat,
  sendDesktopChat,
  sendDesktopChatStream,
  updateChat,
} from "@/lib/api";
import {
  ANSWER_ENDED_WITH_SESSION,
  browserSessionWaitText,
  serverApiError,
} from "@/lib/api-shared-primitives";
import { subscribeToAppSessionRedemptions } from "@/lib/coding-app-session-client";
import { appSessionAnnouncedAt } from "@/lib/app-session-state";
import type { SseDonePayload, SseErrorPayload } from "@/lib/api";

import { forgetMemory, loadMemoryAutonomyMode } from "@/lib/memory-session-api";
import {
  GATEWAY_CONFIG_UPDATED_EVENT,
  GATEWAY_MODEL_CATALOG_REFRESH_REQUESTED_EVENT,
  GATEWAY_MODEL_READINESS_UPDATED_EVENT,
  attachGatewayModelCatalogRefreshConsumer,
  detachGatewayModelCatalogRefreshConsumer,
  gatewayModelCatalogAfterProof,
  gatewayModelCatalogCheckRequested,
  notifyGatewayModelCatalogUpdated,
} from "../widgets/shared/gatewaySetupBus";
import { sortProjects } from "@/lib/sidebar-sort";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import { clientErrorSummary, correlationIdOf } from "@/lib/client-error-summary";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import {
  reportClientDiagnostic,
  reportModelCatalogStage,
  reportFilesScopeDecision,
} from "@/lib/client-diagnostics";
import type { ClientModelCatalogEvidence } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { sha256Hex } from "./canonical-voice-hasher-runtime";
import { bffRequestErrorKind, isBrowserSessionRequired } from "@/lib/http";
import type { ActivityLogErrorKind } from "@oscharko-dev/keiko-contracts/runtime/observability";
import type {
  Chat,
  ChatMessage,
  ConversationDocumentContextWire,
  ConversationDocumentDeliveryWire,
  DesktopChatSendResponse,
  ConversationMemoryCaptureSurfaceWire,
  ConversationMemoryRequestWire,
  ConversationMemoryResultWire,
  GroundedAnswer as GroundedAnswerWire,
  MessagesResponse,
  ModelCapability,
  ProjectWithAvailability,
} from "@/lib/types";
import { electConversationDefault, isConversationEligibleModel } from "@/lib/types";
import { canonicalVoiceSha256Hex } from "./canonical-voice-hasher";
import { voiceAttachmentNotice } from "../voice-attachment-i18n";
import { exceedsAttachmentLimit } from "./attachment-limits";
import { keepSentPreview, sentPreview } from "../files/sentPreviews";
import type { PendingDocument } from "./documentContext";
import { restoredTurnPollDelayMs, sleepUnlessAborted } from "./abortable-sleep";
export { RUN_SUMMARY_SYNC_INTERVAL_MS } from "./abortable-sleep";
import type { PendingAttachmentPreparation } from "./chat-attachment-upload";
import type { SettledStopTurn, UnsentDraftInput, UnsentDraftSession } from "./chat-turn-recovery";
import type {
  CanonicalVoiceDeliveryRuntime,
  CanonicalVoiceQueueDelivery,
} from "./canonical-voice-queue-delivery";
import {
  CANONICAL_VOICE_RECONCILE_INTERVAL_MS,
  canonicalVoiceOutcomeIsPersisted,
  canonicalVoiceOutcomeIsTerminal,
} from "./canonical-voice-outcome";
import {
  currentConversationMemoryModeRevision,
  removeConversationMemorySettings,
  useConversationMemorySettings,
} from "./memorySettings";

/** Counts only: the model step of a live streamed turn and the characters it produced so far. */
export type ChatModelProgressView = DesktopChatStreamModelProgressEvent["data"];

// ─── Attachment types (Issue #147) ────────────────────────────────────────────
//
// Client-side validation only. Server-side modality enforcement is deferred to
// issue #149. Pending attachments are cleared on successful sendMessage.

type PendingAttachmentKind = "image" | "document";

// Why: attachment rejection reasons are a closed, typed union so callers can
// show human-readable messages per reason without string matching.
export type AttachmentRejectionReason =
  | "text-only-model" // model capability forbids this attachment kind
  | "unsupported-type" // an image type the browser malformed
  | "oversized" // exceeds MAX_ATTACHMENT_BYTES (8 MiB)
  | "empty" // file.size === 0
  | "delivery-refused";

export interface PendingAttachment {
  readonly id: string;
  readonly kind: PendingAttachmentKind;
  // file.name only — NEVER the full path (AC #4)
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  // The file as the person chose it, where something else is sent for it: its text (Workbench).
  readonly original?: { readonly name: string; readonly sizeBytes: number } | undefined;
  // Only the file's beginning goes to the model (Workbench: known once the text is read).
  readonly shortened?: boolean | undefined;
  // Defined for image kind; undefined for document kind (AC #4 — no path leaked).
  // GEN-PERF-MEMORY-001 — this is an object URL (URL.createObjectURL) rather than a base64 data
  // URL: it gives the same path-safety guarantee (it carries no filesystem path) without the
  // synchronous main-thread base64 encode + full-file in-memory copy. It MUST be revoked on every
  // removal path (remove/clear/model-switch-drop/unmount) so no blob is retained.
  readonly previewUrl?: string | undefined;
  // Issue #148 — the underlying File, retained so the send path can extract a
  // document's text into bounded conversation context. Never serialized to the
  // chip UI (no path/bytes are surfaced from it). Undefined only in synthetic
  // test fixtures that construct a PendingAttachment without a source File.
  readonly file?: File | undefined;
  readonly attachmentRef?: string | undefined;
  readonly sha256?: string | undefined;
  readonly expiresAt?: number | undefined;
  readonly projectPath?: string | undefined;
  readonly chatId?: string | undefined;
}

// Issue #148 — disclosure projection for documents that contributed extracted text to the most
// recent send. Carries only basename + flags (never a path or bytes) so the UI can tell the user
// which documents the model was given, whether any was cut, and which did not fit at all.
export interface SentDocumentDisclosure {
  readonly id: string;
  readonly displayName: string;
  readonly truncated: boolean;
  readonly omitted?: boolean;
}

type DocumentDeliveries = readonly ConversationDocumentDeliveryWire[];

// Only the server's receipt says what reached the model. A document without one (a replayed or
// recovered turn) is not named: extraction and dispatch prove a submission, not a delivery.
function confirmedDocuments(
  deliveries: DocumentDeliveries = [],
): readonly SentDocumentDisclosure[] {
  return deliveries.map(({ id, displayName, truncated, status }) => ({
    id,
    displayName,
    truncated,
    omitted: status === "omitted",
  }));
}

// Hard 8 MiB byte limit + the MIME allowlist/classifier are the canonical policy from
// keiko-contracts (GEN-DUP-SEMANTIC-013/-014). This client-side gate provides immediate feedback
// without a round-trip; the server re-enforces the identical policy as the trust boundary. Re-
// exported so existing importers of this constant keep resolving it from here.
export { MAX_ATTACHMENT_BYTES };

// Map the shared 'image'|'document'|'unsupported' classification onto this hook's attachment
// union. Adopting the contracts classifier widens the client document allowlist to match the
// server it previously under-approximated (application/xml, application/javascript,
// application/typescript now classify as documents).
function classifyMime(file: File): PendingAttachmentKind | "unsupported-type" {
  const classification = classifyAttachmentMime(attachmentMimeOf(file));
  return classification === "unsupported" ? "unsupported-type" : classification;
}

// The browser names no type for many files (`.ts`, `.log`, a file without an extension), and some
// types the strict normalizer refuses (`application/ld+json`); such a file is a document of unknown
// type, whose text Keiko's attachment reader takes out. An SVG file is a document of its XML text,
// never a picture (owner decision 2026-11-29); every other image keeps its own type.
function attachmentMimeOf(file: Pick<File, "name" | "type">): string {
  if (isSvgFile(file)) return SVG_TEXT_MIME;
  if (file.type.trim().toLowerCase().startsWith("image/")) return file.type;
  return classifyAttachmentMime(file.type) === "unsupported"
    ? "application/octet-stream"
    : file.type;
}

// COMP-5: true when the model identified by `modelId` accepts the attachment's
// kind. A model that is absent from `models` (unresolved) is treated as
// permissive so we never silently drop a chip during a transient bootstrap gap. A document goes to
// every model as its text (owner decision 2026-11-29), so only an image depends on the model.
function isAttachmentSupported(
  attachment: PendingAttachment,
  modelId: string,
  models: readonly ModelCapability[],
): boolean {
  const capability = models.find((m) => m.id === modelId);
  if (capability === undefined) return true;
  return attachment.kind !== "image" || capability.supportsImageInput;
}

// GEN-PERF-MEMORY-001 — revoke a pending attachment's object-URL preview if it carries one. Safe to
// call on any attachment (documents have no previewUrl) and idempotent enough for the removal paths.
// The preview of a sent picture belongs to the conversation, which shows it (`sentPreviews.ts`).
function revokeAttachmentPreview(attachment: PendingAttachment): void {
  if (attachment.previewUrl === undefined || sentPreview(attachment.id) !== undefined) return;
  if (typeof URL.revokeObjectURL === "function") URL.revokeObjectURL(attachment.previewUrl);
}

const NO_ATTACHMENTS: readonly PendingAttachment[] = [];

// The files a turn really carries. A chat with a connected scope takes none, and a spoken turn
// never sends a part of a staging area that is too large for one request (ADR-0154 D1/D5).
function deliverableAttachments(
  chat: Chat,
  spoken: boolean,
  staged: readonly PendingAttachment[],
): readonly PendingAttachment[] {
  const omitted = hasGroundingScope(chat) || (spoken && exceedsAttachmentLimit(staged.length));
  return omitted ? NO_ATTACHMENTS : staged;
}

// The question shows its files from the moment it is sent, pictures first as the server keeps them.
function withSentFiles(message: ChatMessage, sent: readonly PendingAttachment[]): ChatMessage {
  if (sent.length === 0) return message;
  for (const { id, previewUrl } of sent)
    if (previewUrl !== undefined) keepSentPreview(id, previewUrl);
  const wire = sent.map(({ id, kind, name, sizeBytes }) => ({ id, kind, name, sizeBytes }));
  const pictures = wire.filter(({ kind }) => kind === "image");
  const documents = wire.filter(({ kind }) => kind !== "image");
  return { ...message, attachments: [...pictures, ...documents] };
}

type PendingAttachmentValidation =
  | { readonly ok: true; readonly kind: PendingAttachmentKind }
  | { readonly ok: false; readonly reason: AttachmentRejectionReason };

function validatePendingAttachment(
  file: File,
  selectedModel: ModelCapability | undefined,
): PendingAttachmentValidation {
  if (file.size === 0) return { ok: false, reason: "empty" };
  if (file.size > MAX_ATTACHMENT_BYTES) return { ok: false, reason: "oversized" };
  const kind = classifyMime(file);
  if (kind === "unsupported-type") return { ok: false, reason: kind };
  if (kind === "image" && selectedModel?.supportsImageInput === false) {
    return { ok: false, reason: "text-only-model" };
  }
  // A document is never refused for the model: its text reaches every model (2026-11-29).
  return { ok: true, kind };
}

function loadAttachmentUpload(): Promise<typeof import("./chat-attachment-upload") | undefined> {
  return loadChatModule(
    "chat-attachment-upload",
    "Chat attachment tools unavailable.",
    import("./chat-attachment-upload"),
  );
}

/**
 * Stages an image for its chat without putting the upload code into the first-load shell: it loads
 * with the first attachment (Issue #1207 initial-page budget). A module that cannot load refuses the
 * attachment exactly as a refused upload does.
 */
async function preparePendingAttachment(
  file: File,
  kind: PendingAttachmentKind,
  activeChat: Chat | undefined,
): Promise<PendingAttachmentPreparation> {
  if (kind === "document") return { ok: true };
  const upload = await loadAttachmentUpload();
  return upload === undefined
    ? { ok: false, reason: "delivery-refused" }
    : upload.preparePendingImage(file, activeChat);
}

/** Deletes a staged image on the server; its code loads with the first deletion (see above). */
async function deletePendingImage(attachment: PendingAttachment): Promise<void> {
  if (attachment.kind !== "image" || attachment.attachmentRef === undefined) return;
  const upload = await loadAttachmentUpload();
  if (upload === undefined) throw new Error(ATTACHMENT_CLEANUP_DEFERRED_ERROR);
  await upload.deletePendingImage(attachment);
}

const DEFAULT_CHAT_TITLE = "New chat";
const DEFAULT_CONVERSATION_MEMORY_USER_ID = "local-operator";
const CHAT_UPSERT_EVENT = "keiko:chat-upsert";
const CHAT_DELETE_EVENT = "keiko:chat-delete";
const CANONICAL_VOICE_QUEUE_REGULAR_MAX_ITEMS = 128;
const CANONICAL_VOICE_QUEUE_MAX_ITEMS = CANONICAL_VOICE_QUEUE_REGULAR_MAX_ITEMS + 1;
const CANONICAL_VOICE_QUEUE_MAX_BYTES =
  CANONICAL_VOICE_QUEUE_MAX_ITEMS * MAX_DESKTOP_CHAT_INPUT_BYTES;
const CANONICAL_USER_RECONCILIATION_TIMEOUT_MS = 5_000;
const CANONICAL_VOICE_QUEUE_ERROR =
  "The spoken-turn queue is full. Wait for the pending turns to finish, then try again.";
const CANONICAL_VOICE_PENDING_ERROR =
  "The spoken turn is still pending. Retry it before sending another message.";
const CANONICAL_VOICE_INPUT_ERROR =
  "The final spoken transcript or its turn identity is outside the supported size limit.";
const CANONICAL_VOICE_IDENTITY_ERROR =
  "A spoken turn identity was reused with different transcript content.";
const CANONICAL_VOICE_SCOPE_IDENTITY_ERROR =
  "The chat grounding scope could not be frozen for this spoken turn. Reload the chat and try again.";
const CANONICAL_VOICE_HASHING_ERROR =
  "The spoken transcript could not be added to chat. Restart Voice and try again.";
// KEIKO-0608: the typed-specific equivalent of CANONICAL_VOICE_INPUT_ERROR, used when
// desktopChatInputSizeCheck rejects typed content in resolveSendMessageAdmission. Exported so the
// test can pin the exact string without duplicating it.
export const DESKTOP_CHAT_INPUT_TOO_LARGE_ERROR =
  "The message is outside the supported size limit. Shorten it and try again.";

// Issue #152 — conversation request lifecycle states (memory keiko-issue66).
// `idle` is the resting state; `queued` is set the moment sendMessage commits
// to a submission (synchronously, so concurrent calls observe it via the ref
// guard); `contacting` is the wait for the first byte from the gateway;
// `streaming` is reserved for the streaming-delta UX (today the backend send
// is non-streaming so we transition from contacting → completed directly, see
// Part 4 of the spec). `completed | failed | cancelled` are terminal —
// sendMessage re-arms to idle in those terminal cases on the next render.
//
// Engineering note: NO fake progress percentage. The status string is the
// only progress signal — UI copy must reflect that.
export type SendStatus =
  | "idle"
  | "queued"
  | "contacting"
  // The turn waits for a free browser connection while other Chats and Workbenches stream (#4681).
  | "waiting-for-connection"
  | "awaiting-decision"
  | "streaming"
  | "completed"
  | "failed"
  | "cancelled";

const TERMINAL_SEND_STATUSES: readonly SendStatus[] = ["completed", "failed", "cancelled"] as const;

// True when the hook is mid-flight — i.e. between sendMessage entry and any
// terminal state. Exposed via the `sending` derived flag for backwards
// compatibility with existing call sites.
export function isInFlight(status: SendStatus): boolean {
  return status !== "idle" && !TERMINAL_SEND_STATUSES.includes(status);
}

// Issue #151 / AC#3 — user-facing copy when a provider or BFF error reports the
// conversation exceeded the model's context window. Exported so the test can
// pin the exact string without duplicating it.
export const CONTEXT_OVERSIZED_USER_MESSAGE =
  "The request exceeds the model's context window. If the provider reports its window, Keiko adopts it.";
// Why a send left files out. It is a warning at the composer, never a failure (messages.html, "from
// state to level"): nothing is lost and the person can act. `text` is already in their language; the
// other two are worded where they are shown.
export type AttachmentWarning =
  | { readonly kind: "text"; readonly text: string }
  // A typed send into a grounded chat with files is not sent at all.
  | { readonly kind: "grounded-refused" }
  // A settled spoken turn is always sent (ADR-0154 D1); only its files are left out (KEIKO-0793).
  | { readonly kind: "grounded-dropped" };
export const EMPTY_MODEL_RESPONSE_USER_MESSAGE =
  "The model request completed, but the provider did not return any answer text. Retry once; if it happens again, check the selected model deployment in Settings.";

// A typed BFF overflow surfaces under the conversation-layer code; a raw provider
// overflow surfaces under the gateway-layer code (CB-F2). Both map to the single
// actionable user message below.
// CONVERSATION_OVERSIZED_CONTEXT is an oversized attachment, not a context-window overflow: it keeps
// its own localized notice (format-error), which tells the user to shorten the attachment instead
// of resending a request that fails the same way (PR #3678 review).
const CONTEXT_OVERSIZED_API_CODES = new Set(["GATEWAY_CONTEXT_OVERFLOW"]);
const EMPTY_MODEL_RESPONSE_PHRASES = [
  "empty assistant response",
  "empty grounded answer",
  "without assistant content",
] as const;

// The code decides, never the text (#4355): the gateway classifies a provider's context-window
// refusal into GATEWAY_CONTEXT_OVERFLOW on the server (openai-adapter), and every error that reaches
// this hook as an ApiError carries its code, so no real provider path arrives without one. A message
// that merely mentions "max_tokens" or "context length" under another code (a caller's own attempt
// grant, a provider error that names a parameter) is that code's error and takes its notice.
// Residual gap: a provider that signals a context overflow with a status the adapter does not read
// (it classifies HTTP 400, 413 and 422, streamed frames included) gets the generic text.
function isContextOversizedError(error: unknown): boolean {
  return error instanceof ApiError && CONTEXT_OVERSIZED_API_CODES.has(error.code);
}

function isEmptyModelResponseError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  // The phrases are the server's own; the message is in the interface language.
  const text = (
    (error instanceof ApiError ? error.serverMessage : undefined) ?? error.message
  ).toLowerCase();
  if (text.length === 0) return false;
  return EMPTY_MODEL_RESPONSE_PHRASES.some((phrase) => text.includes(phrase));
}

interface DeferredChatError {
  readonly fallback: string;
  readonly formatted: Promise<string | undefined>;
}

type ChatError = string | DeferredChatError | undefined;

// A stale page can still show the safe fallback immediately. Keep both loading and invoking
// the optional error formatter inside the same guard, never displaying its raw exception.
function formatChatError(error: unknown, fallback: string): DeferredChatError {
  return {
    fallback,
    formatted: loadChatModule(
      "chat-error-format",
      "Chat error formatting unavailable.",
      import("../format-error").then(({ formatUserError }) => formatUserError(error, fallback)),
      correlationIdOf(error),
    ),
  };
}

function useChatError(error: ChatError): string | undefined {
  const [formatted, setFormatted] = useState<{
    readonly source: DeferredChatError;
    readonly text: string;
  }>();
  useEffect(() => {
    if (typeof error !== "object") return;
    let current = true;
    void error.formatted.then((text) => {
      if (current && text !== undefined) setFormatted({ source: error, text });
    });
    return (): void => {
      current = false;
    };
  }, [error]);
  if (typeof error !== "object") return error;
  return formatted?.source === error ? formatted.text : error.fallback;
}

function contextOversizedMessage(error: unknown): DeferredChatError {
  const overflow = new ApiError("GATEWAY_CONTEXT_OVERFLOW", CONTEXT_OVERSIZED_USER_MESSAGE, 400);
  if (error instanceof ApiError && error.correlationId !== undefined) {
    overflow.correlationId = error.correlationId;
  }
  return formatChatError(overflow, CONTEXT_OVERSIZED_USER_MESSAGE);
}

const EXPECTED_CHAT_REFUSALS = new Set([
  "CHAT_TURN_IN_PROGRESS",
  "CHAT_CLOSED",
  "GROUNDING_SCOPE_CHANGED",
  "CHAT_TURN_IDEMPOTENCY_CONFLICT",
]);

interface StreamFailureContext {
  kind: "other" | "sse-error";
  correlationId: string;
  readonly openedAt: number;
}

function isLostConnection(error: unknown): boolean {
  // `fetch` and its body reader reject a dropped connection with a TypeError.
  if (error instanceof TypeError) return true;
  return error instanceof ApiError && error.code === "GATEWAY_TRANSPORT";
}

function retainStreamFailure(error: unknown, context: StreamFailureContext): void {
  if (error instanceof ApiError && EXPECTED_CHAT_REFUSALS.has(error.code)) return;
  const stalled = error instanceof ApiError && error.code === "DESKTOP_CHAT_STREAM_STALLED";
  reportClientDiagnostic(clientErrorSummary(error), {
    kind: context.kind,
    correlationId: correlationIdOf(error) ?? context.correlationId,
    errorKind: stalled ? "timeout" : bffRequestErrorKind(error),
    errorEvidence: clientErrorEvidence(error),
  });
}

// Body-free Activity Log evidence of a send that waits for its own source change.
function reportSourceWait(message: string, correlationId: string): void {
  reportClientDiagnostic(message, { kind: "other", correlationId });
}

function afterSourceChange(chat: Chat, correlationId: string): Promise<Chat> {
  // i18n-exempt: body-free Activity Log evidence, never rendered.
  reportSourceWait("Send waited for its own source change.", correlationId);
  return confirmedSourceChat(chat, () => {
    // i18n-exempt: body-free Activity Log evidence, never rendered.
    reportSourceWait("Send stopped waiting for an unanswered source change.", correlationId);
  });
}

function errorMessage(error: unknown): ChatError {
  // Already the calm sentence (ApiError): ErrorNotice shows it as a wait, not as a failure.
  if (isBrowserSessionRequired(error)) return error.message;
  // AC#3 — context-overflow provider errors map to a single actionable message. The trailing code
  // lets the notice localize it (format-error GATEWAY_ERROR_KEYS) and keeps the support id.
  if (isContextOversizedError(error)) return contextOversizedMessage(error);
  if (isEmptyModelResponseError(error)) {
    return error instanceof ApiError
      ? `${EMPTY_MODEL_RESPONSE_USER_MESSAGE} (${error.code})`
      : EMPTY_MODEL_RESPONSE_USER_MESSAGE;
  }
  // uiux-fix F041 (C171) — message first, machine code as trailing detail.
  return formatChatError(error, "Something went wrong. Try again.");
}

// Why a send waits for Skills: without a browser connection that is the whole story, told calmly.
function skillRefusal(skill: ChatMarkdownSkill | undefined): string {
  return skill?.connectionRequired === true
    ? browserSessionWaitText()
    : SKILL_SELECTION_UNAVAILABLE_ERROR;
}

function sortChats(chats: readonly Chat[]): Chat[] {
  return [...chats].sort((a, b) => b.updatedAt - a.updatedAt);
}

// 0.3.0 release audit — the folder's chat list from the server includes trashed conversations
// (status "closed"). The resume paths did not filter: taking `sorted[0]` could land the session on a
// conversation the user had just trashed — hidden on Chat History's Active tab, and refused by the
// server on every send with 409 CHAT_CLOSED. One helper, used by every path that resumes a
// conversation, so a future resume path cannot reintroduce the omission.
function pickResumableChat(sortedChats: readonly Chat[]): Chat | undefined {
  return sortedChats.find((chat) => chat.status !== "closed");
}

// Sonar S2004 — the upsert/remove/replace/rollback list transforms below are extracted to
// module scope (out of the deeply nested setState updaters that build them) so each nested
// callback resets its own nesting depth instead of stacking onto the caller's.
function upsertChatIntoList(chats: readonly Chat[], chat: Chat): Chat[] {
  return sortChats([chat, ...chats.filter((existing) => existing.id !== chat.id)]);
}

function removeChatFromList(chats: readonly Chat[], chatId: string): Chat[] {
  return chats.filter((chat) => chat.id !== chatId);
}

function replaceChatInList(chats: readonly Chat[], updatedChat: Chat): Chat[] {
  return chats.map((chat) => (chat.id === updatedChat.id ? updatedChat : chat));
}

// Sending PATCH requests in picker order also orders the durable writes. Waiting for one
// chat never delays changes to another. A failed write must release the next choice too.
const modelWrites = new Map<string, ReturnType<typeof updateChat>>();

async function persistModelChoice(
  chatId: string,
  selectedModel: string,
): ReturnType<typeof updateChat> {
  const write = (): ReturnType<typeof updateChat> => updateChat(chatId, { selectedModel });
  if (navigator.locks !== undefined) {
    const saved = await navigator.locks.request(`keiko:chat:model:${chatId}`, write);
    return saved;
  }
  const pending = modelWrites.get(chatId);
  const next = pending === undefined ? write() : pending.then(write, write);
  modelWrites.set(chatId, next);
  return next.finally(() => {
    if (modelWrites.get(chatId) === next) modelWrites.delete(chatId);
  });
}

interface SavedModelChoice {
  readonly chat: Chat;
  readonly selectedModel: string | undefined;
  readonly elected: boolean;
}

interface PendingModelChoice {
  readonly selectedModel: string;
  saved: SavedModelChoice;
}

function sessionWithPickedModel(previous: SessionState, modelId: string): SessionState {
  return {
    ...previous,
    selectedModel: modelId,
    selectedModelElected: false,
    restorableModelId: undefined,
    restorableModelElected: false,
  };
}

function restoreSavedModel(previous: SessionState, saved: SavedModelChoice): SessionState {
  const restore = (chat: Chat): Chat =>
    chat.id === saved.chat.id ? { ...chat, selectedModel: saved.chat.selectedModel } : chat;
  const chats = previous.chats.map(restore);
  if (previous.activeChat?.id !== saved.chat.id) return { ...previous, chats };
  return {
    ...previous,
    activeChat: restore(previous.activeChat),
    ...selectSessionModel(saved.selectedModel, saved.elected, previous.models),
    chats,
  };
}

function confirmedModelChoice(chat: Chat): SavedModelChoice {
  return { chat, selectedModel: chat.selectedModel, elected: false };
}

function removeMessagesByIds(
  messages: readonly ChatMessage[],
  excludedIds: readonly string[],
): ChatMessage[] {
  return messages.filter((message) => !excludedIds.includes(message.id));
}

function replaceCanonicalTurnMessages(
  messages: readonly ChatMessage[],
  localIds: readonly string[],
  canonical: readonly ChatMessage[],
): ChatMessage[] {
  const local = new Set(localIds);
  const canonicalIds = new Set(canonical.map((message) => message.id));
  const result: ChatMessage[] = [];
  let inserted = false;
  for (const message of messages) {
    if (local.has(message.id)) {
      if (!inserted) result.push(...canonical);
      inserted = true;
      continue;
    }
    if (!canonicalIds.has(message.id)) result.push(message);
  }
  if (!inserted) result.push(...canonical);
  return result;
}

// AC2 (#2670) — the BFF persists the canonical user row at admission, before generation
// completes. A fetched non-local user row with the projection's exact content stamped at or
// after the projection therefore proves a durable admission (the same proof shape as
// hasNewCanonicalUserMessage); re-appending the held projection would render the transcript twice.
// The proof is strong enough to SUPPRESS the re-append but deliberately not to release the held
// projection: an identical-content sibling turn still queued behind this row could match too, and
// only the turn's own settle path knows which turn the durable row belongs to. One implementation
// answers for every re-append site — the reopen-a-chat merge below and the queue's re-projection of
// the same turn identity in sendMessage.
function hasDurableCanonicalUserRow(
  messages: readonly ChatMessage[],
  content: string,
  sinceTimestamp: number,
): boolean {
  return messages.some(
    (message) =>
      message.role === "user" &&
      !message.id.startsWith("local-") &&
      message.content === content &&
      message.timestamp >= sinceTimestamp,
  );
}

function mergeCanonicalVoiceProjections(
  messages: readonly ChatMessage[],
  chatId: string,
  projections: ReadonlyMap<string, CanonicalVoiceProjection>,
  excludedLocalIds: readonly string[] = [],
  previous: readonly ChatMessage[] = [],
): ChatMessage[] {
  const ids = new Set(messages.map((message) => message.id));
  const excluded = new Set(excludedLocalIds);
  const pending = [...projections.values()]
    .filter(
      (projection) =>
        projection.chatId === chatId &&
        !excluded.has(projection.message.id) &&
        !ids.has(projection.message.id) &&
        !hasDurableCanonicalUserRow(messages, projection.content, projection.message.timestamp),
    )
    .map((projection) => projection.message);
  const result = retainUnconfirmedQuestions(messages, previous, chatId, excluded);
  return pending.length === 0 ? result : [...result, ...pending];
}

type TranscriptPage = Pick<MessagesResponse, "messages" | "earlierCursor">;

interface EarlierMessages {
  readonly chatId: string;
  readonly cursor: string;
}

function earlierMessagesOf(chatId: string, page: TranscriptPage): EarlierMessages | undefined {
  return page.earlierCursor === undefined ? undefined : { chatId, cursor: page.earlierCursor };
}

/**
 * The loaded rows that lie before a freshly read page. The page holds only the newest rows, so
 * replacing the transcript with it would drop what the reader already had. When the page does not
 * reach back to a loaded row, rows in between are unknown and the page starts the transcript anew.
 */
function rowsBeforePage(
  previous: readonly ChatMessage[],
  page: TranscriptPage,
): readonly ChatMessage[] {
  const first = page.messages[0]?.id;
  if (page.earlierCursor === undefined || first === undefined) return [];
  const known = previous.findIndex((row) => row.id === first);
  // Only saved rows: whoever merges the page decides which local rows still stand, and where.
  return previous.slice(0, Math.max(0, known)).filter((row) => !row.id.startsWith("local-"));
}

/** The one rule that puts a page of the newest rows into the open conversation. */
function refreshedTranscript(
  previous: SessionState,
  page: TranscriptPage,
  chatId: string,
  merge: (messages: readonly ChatMessage[]) => ChatMessage[],
): Pick<SessionState, "messages" | "earlierMessages"> {
  const kept = rowsBeforePage(previous.messages, page);
  const from = previous.earlierMessages;
  // The same place keeps its identity, so a read of the page before it stays welcome.
  const unchanged =
    kept.length > 0 || (from?.chatId === chatId && from.cursor === page.earlierCursor);
  return {
    messages: merge([...kept, ...page.messages]),
    earlierMessages: unchanged ? from : earlierMessagesOf(chatId, page),
  };
}

function sessionWithEarlierPage(
  previous: SessionState,
  from: EarlierMessages,
  page: TranscriptPage,
): SessionState {
  if (previous.earlierMessages !== from) return previous;
  const loaded = new Set(previous.messages.map((row) => row.id));
  return {
    ...previous,
    messages: [...page.messages.filter((row) => !loaded.has(row.id)), ...previous.messages],
    earlierMessages: earlierMessagesOf(from.chatId, page),
  };
}

function canonicalVoiceDeliveryKey(chatId: string, clientTurnId: string): string {
  return `${chatId}\u0000${clientTurnId}`;
}

function canonicalVoiceContentDigest(content: string): string {
  const domainSeparated = `keiko:canonical-voice-turn-content:v1\u0000${content}`;
  return canonicalVoiceSha256Hex(domainSeparated);
}

function canonicalVoiceOptimisticMessage(chatId: string, content: string): ChatMessage {
  return {
    id: `local-voice-${crypto.randomUUID()}`,
    chatId,
    role: "user",
    content,
    timestamp: Date.now(),
    runId: undefined,
    workflowId: undefined,
    workflowStatus: undefined,
    shortResult: undefined,
    taskType: undefined,
  };
}

function isChatPayload(value: unknown): value is Chat {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { id?: unknown }).id === "string" &&
    typeof (value as { projectPath?: unknown }).projectPath === "string" &&
    typeof (value as { title?: unknown }).title === "string" &&
    typeof (value as { selectedModel?: unknown }).selectedModel === "string"
  );
}

function isChatDeletePayload(value: unknown): value is { readonly chatId: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { chatId?: unknown }).chatId === "string"
  );
}

export type ChatMutation =
  | { readonly type: "upsert"; readonly chat: Chat }
  | { readonly type: "delete"; readonly chatId: string };

type ChatMutationSubscriber = (mutation: ChatMutation) => void;

const chatMutationSubscribers = new Set<ChatMutationSubscriber>();
let chatMutationListenersAttached = false;

function emitChatMutation(mutation: ChatMutation): void {
  if (mutation.type === "delete") purgeCanonicalVoicePageOutboxChat(mutation.chatId);
  for (const subscriber of chatMutationSubscribers) {
    subscriber(mutation);
  }
}

function onChatUpsertEvent(event: Event): void {
  const chat = (event as CustomEvent<unknown>).detail;
  if (!isChatPayload(chat)) return;
  invalidateSharedBootstrap();
  sharedChatListInflight.delete(chat.projectPath);
  emitChatMutation({ type: "upsert", chat });
}

function onChatDeleteEvent(event: Event): void {
  const payload = (event as CustomEvent<unknown>).detail;
  if (!isChatDeletePayload(payload)) return;
  invalidateSharedBootstrap();
  sharedChatListInflight.clear();
  emitChatMutation({ type: "delete", chatId: payload.chatId });
}

function ensureChatMutationListeners(): void {
  if (chatMutationListenersAttached || typeof window === "undefined") return;
  window.addEventListener(CHAT_UPSERT_EVENT, onChatUpsertEvent);
  window.addEventListener(CHAT_DELETE_EVENT, onChatDeleteEvent);
  chatMutationListenersAttached = true;
}

function removeChatMutationListenersIfIdle(): void {
  if (!chatMutationListenersAttached || chatMutationSubscribers.size > 0) return;
  window.removeEventListener(CHAT_UPSERT_EVENT, onChatUpsertEvent);
  window.removeEventListener(CHAT_DELETE_EVENT, onChatDeleteEvent);
  chatMutationListenersAttached = false;
}

/** Every chat change acknowledged in this window, whatever folder the chat belongs to. */
export function subscribeChatMutations(subscriber: ChatMutationSubscriber): () => void {
  chatMutationSubscribers.add(subscriber);
  ensureChatMutationListeners();
  return () => {
    chatMutationSubscribers.delete(subscriber);
    removeChatMutationListenersIfIdle();
  };
}

export function notifyChatUpsert(chat: Chat): void {
  invalidateSharedBootstrap();
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(CHAT_UPSERT_EVENT, { detail: chat }));
}

const PROJECT_REMOVED_EVENT = "keiko:project-removed";

/**
 * A surface outside the Chat removed a registered project — the Coding Workbench's "Remove
 * repository…" (#4666). The server has already deleted the project's chats. The session drops the
 * project and, when it was the active one, its conversation, so no window starts in a project that
 * is gone.
 */
export function notifyProjectRemoved(projectPath: string): void {
  forgetRemovedProject(projectPath);
  if (typeof window === "undefined") return;
  shareProjectRemoval(projectPath);
}

function forgetRemovedProject(projectPath: string): void {
  invalidateSharedBootstrap();
  // The listeners below read the list again: not the one this tab read before the removal.
  clearProjectCache();
  sharedChatListInflight.delete(projectPath);
  purgeCanonicalVoicePageOutboxProject(projectPath);
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(PROJECT_REMOVED_EVENT, { detail: { projectPath } }));
}

// The other tabs of this browser show the same workspace and the same windows (#4667): a project one
// tab removes must leave every tab's session, or a window there keeps asking for a chat in it. The
// key holds one removal for an instant; a storage event reaches only the other tabs, so the tab that
// removed the project is never told twice. A nonce leads the value, so the same project removed
// again (after it was added back) is still a change the other tabs hear.
const PROJECT_REMOVED_STORAGE_KEY = "keiko:project-removed";

function shareProjectRemoval(projectPath: string): void {
  try {
    window.localStorage.setItem(
      PROJECT_REMOVED_STORAGE_KEY,
      `${newClientCorrelationId()}\n${projectPath}`,
    );
    window.localStorage.removeItem(PROJECT_REMOVED_STORAGE_KEY);
  } catch (error) {
    // A browser that blocks site data cannot tell the other tabs; each drops the project when it
    // next reads the project list, and a window there rebinds its new chat then.
    reportClientDiagnostic("[keiko] project removal not shared with other tabs", {
      kind: "other",
      errorKind: "write-failed",
      errorEvidence: clientErrorEvidence(error),
    });
  }
}

function sharedProjectRemoval(event: StorageEvent): string | undefined {
  if (event.key !== PROJECT_REMOVED_STORAGE_KEY || event.newValue === null) return undefined;
  const separator = event.newValue.indexOf("\n");
  const projectPath = separator < 0 ? "" : event.newValue.slice(separator + 1);
  return projectPath.length > 0 ? projectPath : undefined;
}

function onSharedProjectRemoval(event: StorageEvent): void {
  const projectPath = sharedProjectRemoval(event);
  if (projectPath === undefined) return;
  reportClientDiagnostic("Project removal received from another tab.", {
    correlationId: newClientCorrelationId(),
    composerActivity: "project-removal-received",
  });
  forgetRemovedProject(projectPath);
  // A removal always takes the repository's Coding tasks with it (the server refuses one that would
  // keep them), so this tab's Coding History and task sessions let go of them as the removing tab's do.
  notifyCodingHistoryRepositoryRemoved(projectPath);
}

let projectRemovalSubscriberCount = 0;

function removedProjectPath(event: Event): string | undefined {
  const detail = (event as CustomEvent<{ projectPath?: unknown } | null>).detail;
  return typeof detail?.projectPath === "string" ? detail.projectPath : undefined;
}

/**
 * Calls `listener` with the path of every project another surface removes, in this tab or another
 * tab of the same browser, until the returned function is called. A window that lists repositories
 * reads its list again (#4667).
 */
export function subscribeProjectRemoved(listener: (projectPath: string) => void): () => void {
  const onProjectRemoved = (event: Event): void => {
    const projectPath = removedProjectPath(event);
    if (projectPath !== undefined) listener(projectPath);
  };
  window.addEventListener(PROJECT_REMOVED_EVENT, onProjectRemoved);
  projectRemovalSubscriberCount += 1;
  if (projectRemovalSubscriberCount === 1)
    window.addEventListener("storage", onSharedProjectRemoval);
  return (): void => {
    window.removeEventListener(PROJECT_REMOVED_EVENT, onProjectRemoved);
    projectRemovalSubscriberCount -= 1;
    if (projectRemovalSubscriberCount === 0)
      window.removeEventListener("storage", onSharedProjectRemoval);
  };
}

function sessionWithoutProject(previous: SessionState, projectPath: string): SessionState {
  const projects = previous.projects.filter((project) => project.path !== projectPath);
  if (previous.activeProject?.path !== projectPath) return { ...previous, projects };
  return {
    ...previous,
    projects,
    activeProject: undefined,
    activeChat: undefined,
    chats: [],
    messages: [],
  };
}

// The send in flight and the chat and project it was started in. The project is the send's own, not
// the navigation target, which may already name another project while this answer still arrives.
interface SendControllerOwner {
  readonly correlationId?: string;
  readonly kind: "composer" | "canonical-voice";
  readonly conversationId: string;
  readonly projectPath: string;
}

// A navigation still waiting for its messages when its project is removed would restore a
// conversation that no longer exists. It is superseded here, and the active chat identity returns to
// what is rendered (nothing, when the rendered chat belonged to the removed project); a navigation
// into any other project keeps running. An answer this session is still receiving in the removed
// project is stopped as well: the server has deleted its chat, so nothing it writes can land. Only
// that answer: one started in another project keeps running while the person opens the removed one
// (#4667). An answer without a controller (a restored pending tool turn) is the rendered chat's.
function supersedeNavigationIntoRemovedProject(
  projectPath: string,
  refs: {
    readonly navigationOwner: { readonly current: ChatNavigationOwner };
    readonly navigationTargetProject: { current: string | undefined };
    readonly activeChatId: { current: string | undefined };
    readonly renderedChatId: { readonly current: string | undefined };
    readonly activeProjectPath: { readonly current: string | undefined };
    readonly sendOwner: { readonly current: SendControllerOwner | null };
    readonly sessionState: { readonly current: SessionState };
    readonly discardAttachmentsLocally: () => void;
    readonly cancelSend: { readonly current: () => void };
  },
): void {
  const sendProject =
    refs.sendOwner.current?.projectPath ?? refs.sessionState.current.activeProject?.path;
  if (sendProject === projectPath) refs.cancelSend.current();
  if (refs.activeProjectPath.current === projectPath) refs.discardAttachmentsLocally();
  if (refs.navigationTargetProject.current !== projectPath) return;
  invalidateChatNavigation(refs.navigationOwner.current);
  refs.navigationTargetProject.current = undefined;
  refs.activeChatId.current =
    refs.activeProjectPath.current === projectPath ? undefined : refs.renderedChatId.current;
}

// When the removed project was the one shown, the session opens another available one, so a new
// chat has a project to start in. The session does this itself, in every tab, not only the surface
// that removed it (#4667).
function useRemovedProjectSync(
  setState: (update: (previous: SessionState) => SessionState) => void,
  refs: Parameters<typeof supersedeNavigationIntoRemovedProject>[1],
  openProject: { readonly current: (project: ProjectWithAvailability) => Promise<void> },
): void {
  useEffect(
    () =>
      subscribeProjectRemoved((projectPath) => {
        const { activeProject, projects } = refs.sessionState.current;
        supersedeNavigationIntoRemovedProject(projectPath, refs);
        setState((previous) => sessionWithoutProject(previous, projectPath));
        if (activeProject?.path !== projectPath) return;
        const next = projects.find((project) => project.path !== projectPath && project.available);
        if (next !== undefined) void openProject.current(next);
      }),
    [setState, refs, openProject],
  );
}

export function notifyChatDeleted(chatId: string): void {
  clearChatScopeTransitions(chatId);
  invalidateSharedBootstrap();
  removeConversationMemorySettings(chatId);
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(CHAT_DELETE_EVENT, { detail: { chatId } }));
}

// Returns the id of the best usable model, or undefined when no models are
// available. Callers must NOT fall back to a placeholder id — downstream
// surfaces branch on undefined to show a clear "no model" error (AC #1 / #4).
// `conversationReady` is TRI-STATE on the wire: absent means "not activated in this server
// process". Startup checks no model; the person activates each one in Settings > Models, which
// runs its readiness check (ADR-0171 D2, amended 2026-11-16). Only an activated model is usable, in
// the shared conversationDefaultRank order, so a mode-less OCR model never outranks a declared chat
// model.
export function pickChatModelId(models: readonly ModelCapability[]): string | undefined {
  return electConversationDefault(
    models.filter(isUsableConversationModel),
    (model) => model.conversationReady,
  )?.id;
}

// Usable = conversation-eligible and activated: the server admits only from the positive
// observation of an explicit Settings activation; neither a pick nor a send starts a check.
function isUsableConversationModel(model: ModelCapability): boolean {
  return isConversationEligibleModel(model) && model.conversationReady === true;
}

// A remembered project is sent only while its folder exists; otherwise the server picks an
// available folder for the new chat (pickProjectPath in the server's chat handlers). Chat History
// uses the same rule to know which folder its New request actually named.
export function availableProjectPath(
  project: ProjectWithAvailability | undefined,
): string | undefined {
  return project?.available === true ? project.path : undefined;
}

// Create-chat inputs preserve WHO chose the model (review finding on #3220): an AUTOMATIC
// election (bootstrap default, fallback after a stale selection) is sent WITHOUT a modelId so
// the server can elect from stored readiness when the preferred model is unavailable, while a
// user-selected or persisted model stays an explicit request the server validates as such.
function createChatInput(
  choice: ChatCreationModelChoice,
  title: string | undefined,
  projectPath?: string,
  creationRequestId?: string,
): DesktopChatCreateRequestWire {
  const trimmed = title?.trim();
  return {
    ...(choice.kind === "automatic" ? {} : { modelId: choice.modelId }),
    ...(choice.kind === "explicit" && choice.carried ? { modelCarriedOver: true } : {}),
    title: trimmed === undefined || trimmed.length === 0 ? DEFAULT_CHAT_TITLE : trimmed,
    ...(creationRequestId === undefined ? {} : { creationRequestId }),
    ...(projectPath !== undefined ? { projectPath } : {}),
  };
}

// Whether the current selection names a live, usable model — a deliberate (user or persisted)
// choice a create request must respect as an EXPLICIT model id.
function isPreservedSelection(
  selectedModel: string | undefined,
  models: readonly ModelCapability[],
): boolean {
  return (
    selectedModel !== undefined &&
    models.some((model) => model.id === selectedModel && isUsableConversationModel(model))
  );
}

function currentChatCreationModelChoice(
  modelId: string | undefined,
  elected: boolean,
  selectedModel: string | undefined,
  models: readonly ModelCapability[],
  pickedModelId: string | undefined,
): ChatCreationModelChoice {
  const explicit = (id: string): ChatCreationModelChoice => ({
    kind: "explicit",
    modelId: id,
    ...(id === pickedModelId ? {} : { carried: true }),
  });
  if (modelId === undefined) {
    return !elected && selectedModel !== undefined
      ? explicit(selectedModel)
      : { kind: "automatic" };
  }
  return !elected && isPreservedSelection(selectedModel, models)
    ? explicit(modelId)
    : { kind: "automatic" };
}

// Resolution WITH provenance (review finding on #3221): the resolved id alone cannot say WHO
// chose it. A fallback elected here must never later masquerade as a deliberate choice — the
// session state stores `elected` alongside the id so a create request built from an elected
// selection stays an AUTOMATIC one the server's bounded walk may route around.
interface ResolvedSelection {
  readonly id: string | undefined;
  readonly elected: boolean;
}

function resolveSelection(
  current: string | undefined,
  models: readonly ModelCapability[],
): ResolvedSelection {
  return {
    id: resolveSelectedModelId(current, models),
    elected: !isPreservedSelection(current, models),
  };
}

// The model a list yields when nobody's choice has to be held: the current one while it is usable,
// else a live usable model, else undefined so the UI blocks sends with the no-model alert.
export function resolveSelectedModelId(
  current: string | undefined,
  models: readonly ModelCapability[],
): string | undefined {
  return isPreservedSelection(current, models) ? current : pickChatModelId(models);
}

// The sources `POST /api/chats/messages/grounded` answers from: a connected folder or a Knowledge
// Pod. A connected Git change is not one. Its turn is admitted (description authority) and answered
// by the ordinary Chat route, and the grounded route refuses a chat that has only a Git change
// (`grounding-mode-changed`), so selecting it for such a chat fails every send.
function hasGroundedRouteScope(chat: Chat): boolean {
  return (
    chat.connectedScope !== undefined ||
    (chat.connectedScopes !== undefined && chat.connectedScopes.length > 0) ||
    chat.localKnowledgeScope !== undefined ||
    (chat.localKnowledgeScopes !== undefined && chat.localKnowledgeScopes.length > 0)
  );
}

// Any source that supplies the turn's context: it blocks staged attachments (the grounded and Git
// change contexts carry no attachment channel), whichever route then answers the turn.
function hasGroundingScope(chat: Chat): boolean {
  return (
    hasGroundedRouteScope(chat) ||
    (chat.gitChangeScopes !== undefined && chat.gitChangeScopes.length > 0)
  );
}

function clearLatestChatContext(
  setLatestGrounded: (value: undefined) => void,
  setLatestMemory: (value: undefined) => void,
): void {
  setLatestGrounded(undefined);
  setLatestMemory(undefined);
}

export type ChatSessionApi = UseChatSessionResult;

// Issue #1561 — options for an explicit-text send. The voice dialogue session (Epic #1556) commits a
// spoken transcript and must send it through THIS chat path so the spoken turn carries the same
// context a typed turn would: the staged attachments (→ documentContext + descriptors),
// repository/local-knowledge grounding scope, and memory. ADR-0154 D1/D5 make that parity the
// contract — one canonical pipeline, no Voice-specific substitute, and equal final text plus equal
// chat context must make the same retrieval decisions. The staged attachments are captured into
// `canonicalVoiceTarget.attachments` at handoff rather than read live at drain time (see that field),
// and a grounded chat carries scope instead of attachments for spoken and typed turns alike — with
// a warning at the composer either way, never a silent drop (#2843).
// It cannot rely on `setDraft(text)` + `sendMessage()` in the same tick: `sendMessage`
// reads `draft` from React state captured in its closure, so the just-set draft is invisible until the
// next render and the send would early-return on an empty draft. Passing the committed text directly
// decouples the send from the async draft state. The field is content-only (the committed transcript,
// already equal to what a typed message carries) — it adds NO audio and NO new wire field, preserving
// exact context equivalence with the typed path.
type GitHubReviewPublication = Parameters<typeof sendDesktopChat>[0]["githubReviewPublication"];

interface SendMessageOptions {
  readonly githubReviewPublication?: GitHubReviewPublication;
  // When present, this text is sent instead of the current draft. Trimmed and empty-guarded identically
  // to the draft path. The user's independent typed draft is preserved across a spoken turn.
  readonly text?: string;
  // An immediate typed send supplies the editor's live text before React acknowledges the draft.
  // Spoken turns continue to preserve any independently typed draft.
  readonly clearDraftOnAdmission?: true;
  // A fixed follow-up such as "continue the answer": the composer's files stay staged.
  readonly withoutAttachments?: true;
  // Internal admission/result acknowledgement for the canonical Voice Twin handoff. Ordinary typed
  // callers retain the historical Promise<void> surface; Voice uses the terminal outcome so a blocked
  // send cannot silently consume a final transcript or arm speech for an unrelated later answer.
  readonly reportOutcome?: true;
  // Stable opaque identity for safe retry of a Voice final. It is body-only and never used as a
  // header/log identifier; the BFF store scope-hashes it before persistence.
  readonly clientTurnId?: string;
  // A batch dialogue's request-scoped Activity Log join key. The canonical queue retains it across
  // retries; native Realtime and typed sends keep their existing request-generated identifiers.
  readonly correlationId?: string;
  // Queue-owned target captured when Realtime hands off the final transcript. Keeping this target
  // outside React's active-chat state lets the FIFO survive chat and mode switches without scope drift.
  readonly canonicalVoiceTarget?: CanonicalVoiceSendTarget;
  // The FIFO projects this message immediately at handoff time. The send path reuses that exact local
  // identity and reconciles it to the durable row instead of creating a second optimistic bubble.
  readonly optimisticMessage?: ChatMessage;
  // Canonical Voice uses the buffered transport so an inactive target chat never receives streaming
  // deltas in the currently visible chat. Both transports share the same server admission pipeline.
  readonly forceBuffered?: true;
}

interface CanonicalVoiceSendTarget {
  readonly expectedSkillSelectionRevision?: number | null | undefined;
  readonly chat: Chat;
  readonly project: CanonicalChatProjectTarget;
  readonly modelId: string;
  readonly memory: ConversationMemoryRequestWire;
  // #2843 — the composer's staged attachments, snapshotted with the rest of the immutable target
  // during the synchronous handoff (ADR-0154 D1). The FIFO can drain after the user switched chats or
  // staged different files, so reading live composer state at drain time would attach the wrong files
  // to this turn; the snapshot binds exactly what was staged when the transcript settled. Nothing
  // here reaches the Realtime session — descriptors and extracted text ride the canonical BFF
  // request, which is the only path that ever carried them (ADR-0154 D2/D5).
  readonly attachments: readonly PendingAttachment[];
}

interface CanonicalChatProjectTarget {
  readonly path: string;
}

type DraftSubmission = Parameters<typeof sendDesktopChat>[0]["draftSubmission"];

function draftSubmissionOf(entry: DraftEntry): DraftSubmission {
  const observed = entry.behind === undefined && !entry.conflict ? entry.base?.revision : undefined;
  const observedDraft = observed !== undefined && observed > 0 ? { revision: observed } : undefined;
  const writeId = entry.composerWriteId;
  return writeId === undefined ? observedDraft : { ...observedDraft, writeId };
}

interface UngroundedSendRequest {
  readonly githubReviewPublication?: GitHubReviewPublication;
  readonly retainPendingApproval: boolean;
  readonly expectedSkillSelectionRevision?: number | null | undefined;
  readonly chat: Chat;
  readonly project: CanonicalChatProjectTarget;
  readonly content: string;
  readonly optimisticId: string;
  readonly modelId: string;
  readonly signal: AbortSignal;
  readonly documentContext: readonly ConversationDocumentContextWire[];
  readonly attachments: readonly ConversationAttachmentDescriptorWire[];
  readonly memory: ConversationMemoryRequestWire;
  readonly draftSubmission: DraftSubmission;
  readonly clientTurnId: string;
  readonly correlationId: string;
}

function desktopChatInputForUngrounded(
  request: UngroundedSendRequest,
): Parameters<typeof sendDesktopChat>[0] {
  const { chat, project, content, modelId, documentContext, attachments, memory, clientTurnId } =
    request;
  return {
    chatId: chat.id,
    githubReviewPublication: request.githubReviewPublication,
    expectedSkillSelectionRevision: request.expectedSkillSelectionRevision,
    projectPath: project.path,
    content,
    modelId,
    memory,
    ...(documentContext.length > 0 ? { documentContext } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(attachments.some((attachment) => attachment.kind === "image")
      ? { attachmentIntent: "deliver-images-to-selected-model" as const }
      : {}),
    ...(request.draftSubmission === undefined ? {} : { draftSubmission: request.draftSubmission }),
    ...turnRequestIdentity(chat, clientTurnId),
  };
}

interface SendAttemptRequest {
  readonly githubReviewPublication?: GitHubReviewPublication;
  readonly expectedSkillSelectionRevision?: number | null | undefined;
  readonly chat: Chat;
  readonly project: CanonicalChatProjectTarget;
  readonly content: string;
  readonly optimisticId: string;
  readonly modelId: string;
  readonly signal: AbortSignal;
  readonly canonicalTarget: CanonicalVoiceSendTarget | undefined;
  readonly attachmentSnapshot: readonly PendingAttachment[];
  readonly forceBuffered: boolean;
  readonly draftSubmission: DraftSubmission;
  readonly clientTurnId: string;
  readonly correlationId: string;
}

interface GroundedSendRequest extends Pick<
  SendAttemptRequest,
  | "githubReviewPublication"
  | "chat"
  | "content"
  | "optimisticId"
  | "modelId"
  | "signal"
  | "clientTurnId"
  | "draftSubmission"
  | "expectedSkillSelectionRevision"
> {
  readonly memory: ConversationMemoryRequestWire;
  readonly correlationId: SendAttemptRequest["correlationId"];
  readonly retainPendingApproval: boolean;
}

function sendDelivery(
  request: SendAttemptRequest,
  memory: ConversationMemoryRequestWire,
): Omit<GroundedSendRequest, "correlationId"> {
  return {
    retainPendingApproval: request.canonicalTarget === undefined,
    githubReviewPublication: request.githubReviewPublication,
    chat: request.chat,
    expectedSkillSelectionRevision: request.expectedSkillSelectionRevision,
    content: request.content,
    optimisticId: request.optimisticId,
    modelId: request.modelId,
    signal: request.signal,
    memory,
    clientTurnId: request.clientTurnId,
    draftSubmission: request.draftSubmission,
  };
}

function turnRequestIdentity(
  chat: Chat,
  clientTurnId: string | undefined,
): Pick<Parameters<typeof askGrounded>[0], "clientTurnId" | "expectedGroundingScopeIdentity"> {
  if (clientTurnId === undefined) return {};
  return {
    clientTurnId,
    ...(chat.groundingScopeIdentity === undefined
      ? {}
      : { expectedGroundingScopeIdentity: chat.groundingScopeIdentity }),
  };
}

interface SendAttemptExecution extends SentAttachmentContext {
  readonly terminal: SendAttemptOutcome;
}

interface SentAttachmentContext {
  readonly voiceAttachmentsOmitted?: boolean;
  // #2843 — the staged attachments this attempt actually put on the wire. A settled send releases
  // exactly these, so files staged while the send was in flight (the composer stays editable, F041,
  // and a queued Voice turn can settle much later) are never dropped unsent.
  readonly consumedAttachmentIds: readonly string[];
}

interface CompletedSendOutcome {
  readonly status: "completed";
  readonly assistantMessageId: string;
  readonly documentDeliveries?: DocumentDeliveries | undefined;
}

interface FailedSendOutcome {
  readonly status: "failed";
  readonly beforeDispatch?: true;
  // The refusal ends by itself within moments, so a queued spoken turn is sent again unasked.
  readonly passing?: true;
  // A scope-bound 409 from the canonical BFF is authoritative proof that this exact
  // clientTurnId was already admitted. Keep that proof distinct from an arbitrary transport or
  // validation failure so reconciliation never has to guess from equal message text.
  readonly canonicalTurnInProgress?: true;
  // Deterministic request rejection is terminal only after reconciliation proves that the server
  // did not admit this identity. Transport failures remain retryable because their commit state is
  // unknown.
  readonly permanentFailure?: true;
  readonly identityConflict?: true;
  readonly scopeChanged?: true;
  readonly scopeChangeStatus?: number;
  readonly correlationId?: string | undefined;
  readonly chatClosed?: true;
  /** The connection that carried the answer dropped; when (`performance.now()`) it was opened. */
  readonly connectionLostSince?: number;
}

type SendAttemptOutcome =
  | CompletedSendOutcome
  | FailedSendOutcome
  | { readonly status: "cancelled"; readonly beforeDispatch?: true };

const VOICE_ATTACHMENTS_OMITTED = Symbol("voice-attachments-omitted");

function sessionNoticeText(
  value: string | typeof VOICE_ATTACHMENTS_OMITTED | undefined,
  locale: Locale,
): string | undefined {
  return value === VOICE_ATTACHMENTS_OMITTED ? voiceAttachmentNotice(locale, "omitted") : value;
}

function reportVoiceAttachmentsOmitted(correlationId = newClientCorrelationId()): string {
  reportClientDiagnostic("Voice attachments omitted before dispatch.", {
    composerActivity: "voice-attachments-omitted",
    correlationId,
  });
  return correlationId;
}

// Stop may have run after the observer was installed and before the awaiting sender resumed.
function canDispatchBuffered(
  signal: AbortSignal,
  observer: (() => void) | undefined,
): observer is () => void {
  return observer !== undefined && !signal.aborted;
}

// An earlier attempt with this identity may already have an answer. Its receipt says
// nothing about the files staged for a retry that never reached the server.
function localAttempt(terminal: SendAttemptOutcome): SendAttemptExecution {
  return { terminal, consumedAttachmentIds: [] };
}

function undispatchedFailure(correlationId = newClientCorrelationId()): FailedSendOutcome {
  return { status: "failed", beforeDispatch: true, correlationId };
}

function cancelledBeforeDispatch(correlationId = newClientCorrelationId()): SendAttemptOutcome {
  reportClientDiagnostic("Chat send stopped before dispatch.", {
    composerActivity: "send-cancel-before-dispatch",
    correlationId,
  });
  return { status: "cancelled", beforeDispatch: true };
}

export type SendMessageOutcome =
  | CompletedSendOutcome
  | {
      readonly status: "failed";
      readonly retryable?: false;
      readonly userPersisted?: true;
      readonly suspend?: true;
    }
  | { readonly status: "in-progress" | "not-sent" }
  | {
      readonly status: "cancelled";
      readonly userPersisted: boolean;
      // The local human deliberately ended this turn: a Voice barge-in, or an explicit discard of a
      // wedged spoken turn. ADR-0154 D4 returns the floor to input capture and the dialog generation
      // has already advanced, so a re-sent turn could never speak. Terminal regardless of
      // persistence, which is strictly stronger than D1/D4's persisted-cancellation rule and never
      // weakens it. A cancellation Keiko did not ask for (chat switch, unmount, unknown
      // reconciliation) carries no such proof of intent and stays retryable.
      readonly interrupted?: true;
    };

interface CanonicalVoiceTurnInput {
  readonly text: string;
  readonly clientTurnId: string;
  readonly correlationId?: string;
  // The production Realtime handoff may consume the single bounded reserve slot. Once regular
  // capacity is reached, ChatWindow synchronously tells Realtime to stop capture, so no finalized
  // transcript remains component-local across a mode switch or unmount.
  readonly allowReservedCapacity?: true;
  // Frozen by ChatWindow at the first Realtime handoff. A rejected handoff remains owned by the
  // Realtime session and may be retried after navigation or a scope mutation; deriving this target
  // from live session state on a later retry could route an A transcript through chat/scope B.
  readonly target: {
    readonly expectedSkillSelectionRevision?: number | null | undefined;
    readonly chat: Chat;
    readonly modelId: string;
  };
}

type EnqueueCanonicalVoiceTurn = (
  input: CanonicalVoiceTurnInput,
) => Promise<SendMessageOutcome> | undefined;

export interface CanonicalVoiceQueueItem {
  readonly key: string;
  readonly content: string;
  readonly contentDigest: string;
  readonly clientTurnId: string;
  readonly correlationId: string | undefined;
  readonly target: CanonicalVoiceSendTarget;
  readonly optimistic: ChatMessage;
  readonly byteLength: number;
  readonly promise: Promise<SendMessageOutcome>;
  readonly resolve: (outcome: SendMessageOutcome) => void;
  // The hook that accepted this turn owns its React-visible delivery. A different hook may hold the
  // page FIFO drain lease, but it must dispatch through this runtime while the owner remains mounted.
  readonly deliveryOwner: symbol;
}

interface CanonicalVoiceProjection {
  readonly chatId: string;
  readonly content: string;
  readonly message: ChatMessage;
  readonly byteLength: number;
}

interface CanonicalVoiceSettledDelivery {
  readonly contentDigest: string;
  readonly outcome: SendMessageOutcome;
}

// One bounded page outbox, with independent FIFO delivery and recovery for each conversation.
type CanonicalVoiceOutboxStatus = ReadonlySet<string>;
type VoiceOutboxSubscriber = (
  suspended: CanonicalVoiceOutboxStatus,
  removed: readonly CanonicalVoiceQueueItem[],
) => void;

interface CanonicalVoicePageOutbox {
  readonly queueRef: { current: CanonicalVoiceQueueItem[] };
  readonly queueBytesRef: { current: number };
  readonly projectionRef: { current: Map<string, CanonicalVoiceProjection> };
  readonly projectionBytesRef: { current: number };
  readonly deliveriesRef: {
    current: Map<
      string,
      { readonly contentDigest: string; readonly promise: Promise<SendMessageOutcome> }
    >;
  };
  readonly settledRef: { current: Map<string, CanonicalVoiceSettledDelivery> };
  drainingOwner: symbol | undefined;
  activeDelivery:
    { readonly key: string; readonly runtimeOwner: symbol; readonly abort: () => void } | undefined;
  readonly runtimes: Map<symbol, CanonicalVoiceDeliveryRuntimeRegistration>;
  readonly wakes: Set<() => void>;
  readonly statusSubscribers: Set<VoiceOutboxSubscriber>;
  status: CanonicalVoiceOutboxStatus;
}

// Page-lifecycle outbox: accepted provider finals survive ChatSession/Voice component replacement
// without placing raw transcript text in localStorage or another unencrypted browser store. The
// stable clientTurnId makes every resumed delivery safe to replay through the server idempotency
// boundary; the bounded queue/byte ceilings below remain authoritative across all hook instances.
const canonicalVoicePageOutbox: CanonicalVoicePageOutbox = {
  queueRef: { current: [] },
  queueBytesRef: { current: 0 },
  projectionRef: { current: new Map() },
  projectionBytesRef: { current: 0 },
  deliveriesRef: { current: new Map() },
  settledRef: { current: new Map() },
  drainingOwner: undefined,
  activeDelivery: undefined,
  runtimes: new Map(),
  wakes: new Set(),
  statusSubscribers: new Set(),
  status: new Set(),
};

function publishCanonicalVoicePageOutboxStatus(
  suspended: CanonicalVoiceOutboxStatus,
  removed: readonly CanonicalVoiceQueueItem[] = [],
): void {
  canonicalVoicePageOutbox.status = suspended;
  for (const subscriber of canonicalVoicePageOutbox.statusSubscribers) {
    subscriber(suspended, removed);
  }
}

function nextCanonicalVoiceTurn(): CanonicalVoiceQueueItem | undefined {
  return canonicalVoicePageOutbox.queueRef.current.find(
    (item) => !canonicalVoicePageOutbox.status.has(item.target.chat.id),
  );
}

function releaseCanonicalVoiceProjectionByKey(key: string): void {
  const projection = canonicalVoicePageOutbox.projectionRef.current.get(key);
  if (projection === undefined) return;
  canonicalVoicePageOutbox.projectionRef.current.delete(key);
  canonicalVoicePageOutbox.projectionBytesRef.current = Math.max(
    0,
    canonicalVoicePageOutbox.projectionBytesRef.current - projection.byteLength,
  );
}

function clearSettledCanonicalVoiceDeliveries(chatId: string): void {
  const keyPrefix = `${chatId}\u0000`;
  for (const key of canonicalVoicePageOutbox.settledRef.current.keys()) {
    if (key.startsWith(keyPrefix)) canonicalVoicePageOutbox.settledRef.current.delete(key);
  }
}

function cacheCanonicalVoiceSettledDelivery(
  key: string,
  entry: CanonicalVoiceSettledDelivery,
): void {
  const settled = canonicalVoicePageOutbox.settledRef.current;
  settled.set(key, entry);
  if (settled.size <= CANONICAL_VOICE_QUEUE_MAX_ITEMS * 2) return;
  const oldestKey = settled.keys().next().value as string | undefined;
  if (oldestKey !== undefined) settled.delete(oldestKey);
}

function abortRemovedCanonicalVoiceDelivery(removedKeys: ReadonlySet<string>): void {
  const activeDelivery = canonicalVoicePageOutbox.activeDelivery;
  if (activeDelivery !== undefined && removedKeys.has(activeDelivery.key)) activeDelivery.abort();
}

function resolveRemovedCanonicalVoiceItems(
  items: readonly CanonicalVoiceQueueItem[],
  outcome: SendMessageOutcome,
): number {
  let removedBytes = 0;
  for (const item of items) {
    releaseCanonicalVoiceProjectionByKey(item.key);
    canonicalVoicePageOutbox.deliveriesRef.current.delete(item.key);
    item.resolve(outcome);
    removedBytes += item.byteLength;
  }
  return removedBytes;
}

function removeCanonicalVoiceQueueItems(
  queue: CanonicalVoiceQueueItem[],
  removedKeys: ReadonlySet<string>,
): void {
  for (let index = queue.length - 1; index >= 0; index -= 1) {
    const item = queue[index];
    if (item !== undefined && removedKeys.has(item.key)) queue.splice(index, 1);
  }
}

function removeCanonicalVoicePageOutboxItems(
  removed: readonly CanonicalVoiceQueueItem[],
  outcome: SendMessageOutcome,
): void {
  const queue = canonicalVoicePageOutbox.queueRef.current;
  const removedKeys = new Set(removed.map((item) => item.key));
  abortRemovedCanonicalVoiceDelivery(removedKeys);
  const removedBytes = resolveRemovedCanonicalVoiceItems(removed, outcome);
  canonicalVoicePageOutbox.queueBytesRef.current = Math.max(
    0,
    canonicalVoicePageOutbox.queueBytesRef.current - removedBytes,
  );
  removeCanonicalVoiceQueueItems(queue, removedKeys);
  const suspended = new Set(canonicalVoicePageOutbox.status);
  for (const item of removed) suspended.delete(item.target.chat.id);
  publishCanonicalVoicePageOutboxStatus(suspended, removed);
  if (nextCanonicalVoiceTurn() !== undefined) wakeCanonicalVoicePageOutbox();
}

function purgeCanonicalVoicePageOutboxChat(chatId: string): void {
  const removed = canonicalVoicePageOutbox.queueRef.current.filter(
    (item) => item.target.chat.id === chatId,
  );
  clearSettledCanonicalVoiceDeliveries(chatId);
  if (removed.length === 0) return;
  removeCanonicalVoicePageOutboxItems(removed, { status: "failed", retryable: false });
}

// A removed project's chats are gone from the server, so a spoken turn still queued for one of them
// could never be delivered. Every queued turn bound to that project leaves the outbox the way a
// single deleted chat's does, including a suspension that only that turn held.
function purgeCanonicalVoicePageOutboxProject(projectPath: string): void {
  const chatIds = new Set<string>();
  for (const item of canonicalVoicePageOutbox.queueRef.current) {
    if (item.target.chat.projectPath === projectPath) chatIds.add(item.target.chat.id);
  }
  for (const chatId of chatIds) purgeCanonicalVoicePageOutboxChat(chatId);
}

// The local human's escape hatch from a wedged spoken turn. Terminal by intent: the identity is
// cached as settled so a replayed final resolves from that cache instead of re-entering the queue,
// and the transcript is released from the outbox without ever reaching another store. Reports
// whether this turn owned the active delivery, so the caller can stop that request too.
function discardCanonicalVoicePageOutboxHead(chatId: string): {
  readonly discarded: boolean;
  readonly ownedActiveDelivery: boolean;
} {
  const item = canonicalVoicePageOutbox.queueRef.current.find(
    (candidate) => candidate.target.chat.id === chatId,
  );
  if (item === undefined) return { discarded: false, ownedActiveDelivery: false };
  const ownedActiveDelivery = item.key === canonicalVoicePageOutbox.activeDelivery?.key;
  const outcome: SendMessageOutcome = {
    status: "cancelled",
    userPersisted: false,
    interrupted: true,
  };
  cacheCanonicalVoiceSettledDelivery(item.key, { contentDigest: item.contentDigest, outcome });
  removeCanonicalVoicePageOutboxItems([item], outcome);
  return { discarded: true, ownedActiveDelivery };
}

export function canonicalVoicePageOutboxRetainsPlaintextForTests(content: string): boolean {
  return (
    canonicalVoicePageOutbox.queueRef.current.some((item) => item.content === content) ||
    [...canonicalVoicePageOutbox.projectionRef.current.values()].some(
      (projection) => projection.content === content || projection.message.content === content,
    )
  );
}

export function clearCanonicalVoicePageOutboxForTests(): void {
  for (const item of canonicalVoicePageOutbox.queueRef.current) {
    item.resolve({ status: "cancelled", userPersisted: false });
  }
  canonicalVoicePageOutbox.queueRef.current.splice(0);
  canonicalVoicePageOutbox.queueBytesRef.current = 0;
  canonicalVoicePageOutbox.projectionRef.current.clear();
  canonicalVoicePageOutbox.projectionBytesRef.current = 0;
  canonicalVoicePageOutbox.deliveriesRef.current.clear();
  canonicalVoicePageOutbox.settledRef.current.clear();
  canonicalVoicePageOutbox.drainingOwner = undefined;
  canonicalVoicePageOutbox.activeDelivery?.abort();
  canonicalVoicePageOutbox.activeDelivery = undefined;
  canonicalVoicePageOutbox.runtimes.clear();
  canonicalVoicePageOutbox.wakes.clear();
  publishCanonicalVoicePageOutboxStatus(new Set());
  canonicalVoicePageOutbox.statusSubscribers.clear();
}

function wakeCanonicalVoicePageOutbox(): void {
  for (const wake of canonicalVoicePageOutbox.wakes) wake();
}

function canonicalVoicePageOutboxHasCapacity(
  byteLength: number,
  allowReservedCapacity: boolean,
): boolean {
  const usedBytes = canonicalVoicePageOutbox.queueBytesRef.current;
  const itemLimit = allowReservedCapacity
    ? CANONICAL_VOICE_QUEUE_MAX_ITEMS
    : CANONICAL_VOICE_QUEUE_REGULAR_MAX_ITEMS;
  const byteLimit = allowReservedCapacity
    ? CANONICAL_VOICE_QUEUE_MAX_BYTES
    : CANONICAL_VOICE_QUEUE_REGULAR_MAX_ITEMS * MAX_DESKTOP_CHAT_INPUT_BYTES;
  if (
    canonicalVoicePageOutbox.queueRef.current.length >= itemLimit ||
    usedBytes < 0 ||
    usedBytes > byteLimit
  ) {
    return false;
  }
  return byteLength <= byteLimit - usedBytes;
}

function canonicalVoicePageOutboxHasPendingTurn(chatId: string): boolean {
  return canonicalVoicePageOutbox.queueRef.current.some((item) => item.target.chat.id === chatId);
}

function completedSendOutcome({
  messages,
  documentDeliveries,
}: Pick<DesktopChatSendResponse, "messages" | "documentDeliveries">): SendAttemptOutcome {
  const assistantMessages = messages.filter(
    (message) => message.role === "assistant" && !isInterruptedAnswer(message),
  );
  const assistantMessage = assistantMessages.length === 1 ? assistantMessages[0] : undefined;
  return assistantMessage === undefined
    ? { status: "failed" }
    : {
        status: "completed",
        assistantMessageId: assistantMessage.id,
        ...(documentDeliveries === undefined ? {} : { documentDeliveries }),
      };
}

export interface SendMessage {
  (options: SendMessageOptions & { readonly reportOutcome: true }): Promise<SendMessageOutcome>;
  (options?: SendMessageOptions): Promise<void>;
}

interface CanonicalVoiceDeliveryRuntimeRegistration {
  readonly sendRef: { current: SendMessage | null };
  readonly waitForSendSlotRef: { current: (signal: AbortSignal) => Promise<void> };
  readonly onDeliveryDelayed: () => void;
  readonly activeChatIdRef: { current: string | undefined };
  readonly reconcilePersistedTarget: (target: CanonicalVoiceSendTarget) => Promise<void>;
}

interface SelectedCanonicalVoiceDeliveryRuntime {
  readonly owner: symbol;
  readonly registration: CanonicalVoiceDeliveryRuntimeRegistration;
}

function selectCanonicalVoiceDeliveryRuntime(
  item: CanonicalVoiceQueueItem,
  fallbackOwner: symbol,
): SelectedCanonicalVoiceDeliveryRuntime | undefined {
  const targetChatId = item.target.chat.id;
  const original = canonicalVoicePageOutbox.runtimes.get(item.deliveryOwner);
  if (original?.activeChatIdRef.current === targetChatId) {
    return { owner: item.deliveryOwner, registration: original };
  }
  for (const [owner, registration] of canonicalVoicePageOutbox.runtimes) {
    if (registration.activeChatIdRef.current === targetChatId) return { owner, registration };
  }
  const fallback = canonicalVoicePageOutbox.runtimes.get(fallbackOwner);
  return fallback === undefined ? undefined : { owner: fallbackOwner, registration: fallback };
}

type DraftRecoveryActivity = "restored" | "skipped-owner" | "skipped-draft" | "skipped-unproven";

function reportDraftRecovery(input: UnsentDraftInput, activity: DraftRecoveryActivity): void {
  const prefix = input.scopeRefusal ? "scope-refusal" : "send-failure";
  reportClientDiagnostic(
    input.scopeRefusal
      ? "Keiko scope-refused composer recovery."
      : "Keiko failed composer recovery.",
    { correlationId: input.correlationId, composerActivity: `${prefix}-${activity}` },
  );
}

// Keep the proof, revision check and report available even if a stale tab cannot reload the
// optional scope reader. A more recent edit or a different chat always wins.
export async function recoverUnsentDraft(
  input: UnsentDraftInput,
  session: UnsentDraftSession,
): Promise<void> {
  const recovery = await loadChatTurnRecovery(input.correlationId);
  if (!session.owns()) return reportDraftRecovery(input, "skipped-owner");
  if (!input.recoverable) return reportDraftRecovery(input, "skipped-unproven");
  if (input.scopeRefusal && recovery !== undefined) {
    await recovery.refreshRefusedScope(input, session);
    if (!session.owns()) return reportDraftRecovery(input, "skipped-owner");
  }
  if (!session.draftIsCurrent()) return reportDraftRecovery(input, "skipped-draft");
  session.restore(input.text);
  reportDraftRecovery(input, "restored");
}

type ChatTurnRecovery = typeof import("./chat-turn-recovery");

function loadChatTurnRecovery(correlationId?: string): Promise<ChatTurnRecovery | undefined> {
  return loadChatModule(
    "chat-turn-recovery",
    "Chat turn recovery could not be loaded.",
    import("./chat-turn-recovery"),
    correlationId,
  );
}

// The queued Voice delivery loop loads on the first spoken turn; a chunk that cannot load delays
// the turn (the same visible state as an exhausted delivery window) instead of losing it.
async function deliverCanonicalVoiceQueueItemLazily(
  item: CanonicalVoiceQueueItem,
  runtime: CanonicalVoiceDeliveryRuntime,
): Promise<CanonicalVoiceQueueDelivery> {
  const delivery = await loadChatModule(
    "canonical-voice-queue-delivery",
    "Voice delivery could not be loaded.",
    import("./canonical-voice-queue-delivery"),
    item.correlationId,
  );
  if (delivery === undefined) {
    runtime.onDeliveryDelayed();
    return { kind: "suspended" };
  }
  return delivery.deliverCanonicalVoiceQueueItem(item, runtime);
}

async function reconcileCanonicalVoiceTargetRuntimes(
  item: CanonicalVoiceQueueItem,
  deliveryOwner: symbol,
  delivery: CanonicalVoiceQueueDelivery,
): Promise<void> {
  if (delivery.kind !== "terminal" || !canonicalVoiceOutcomeIsPersisted(delivery.outcome)) return;
  const reconciliations: Promise<void>[] = [];
  for (const [owner, registration] of canonicalVoicePageOutbox.runtimes) {
    if (owner !== deliveryOwner && registration.activeChatIdRef.current === item.target.chat.id) {
      reconciliations.push(registration.reconcilePersistedTarget(item.target));
    }
  }
  await Promise.all(reconciliations);
}

/** The actual BFF read, before conversation and Coding picker eligibility filters. */
interface ChatModelCatalogRead {
  readonly capabilities: readonly ModelCapability[];
  readonly source: ClientModelCatalogEvidence["source"];
  readonly correlationId: string;
}

export interface UseChatSessionResult {
  readonly draftPersistence?: ChatDraftPersistence | undefined;
  readonly markdownSkill?: ChatMarkdownSkill | undefined;
  projects: ProjectWithAvailability[];
  chats: Chat[];
  messages: ChatMessage[];
  // Live assistant text for the active streaming turn. Kept outside `messages`
  // so token deltas do not rewrite or scan the full conversation history.
  readonly streamingAssistantMessage?: ChatMessage | undefined;
  /**
   * True while the gateway rides out an overloaded model service for the turn that waits for its
   * first answer text (owner decision 2026-12-12): the Chat says calmly that Keiko keeps trying.
   */
  readonly modelServiceRetrying?: boolean | undefined;
  readonly searchingAgain?: boolean | undefined;
  /**
   * How far the model got in the live streamed turn's current step (counts only, Codex review
   * 2026-12-12): the speed indicator measures it instead of the text the Chat shows.
   */
  readonly modelProgress?: ChatModelProgressView | undefined;
  models: ModelCapability[];
  /** True when the server catalog contains configured models, even if none is conversation-ready. */
  readonly configuredModelsAvailable?: boolean | undefined;
  readonly configuredModelIds?: readonly string[] | undefined;
  readonly modelCatalogRead?: ChatModelCatalogRead | undefined;
  readonly modelCatalogStatus?: "unknown" | "loading" | "ready" | "failed" | undefined;
  activeProject: ProjectWithAvailability | undefined;
  activeChat: Chat | undefined;
  // Undefined when no usable model is offered or a deliberate choice is temporarily held.
  // Ready alternatives remain selectable while the held choice cannot submit.
  selectedModel: string | undefined;
  readonly creationModelChoice?: ChatCreationModelChoice | undefined;
  // true when loading is complete and no eligible model is available.
  noEligibleModels: boolean;
  draft: string;
  readonly draftRevision?: number | undefined;
  loading: boolean;
  // Issue #152 — derived: `sending = isInFlight(sendStatus)`. Kept for
  // backwards compatibility with call sites that only branch on "is a request
  // in flight" without caring about the lifecycle state name.
  sending: boolean;
  // Issue #152 — fine-grained conversation request lifecycle (memory
  // keiko-issue66). UI surfaces use this to render the right wait message and
  // to gate cancellation.
  sendStatus: SendStatus;
  regeneratingMessageId: string | undefined;
  error: string | undefined;
  notice?: string | undefined;
  /** Files the last send left out, shown as a warning at the composer. */
  attachmentWarning?: AttachmentWarning | undefined;
  clearError?: (() => void) | undefined;
  /** Says calmly in this chat that nothing was sent because the browser is not connected. */
  sayBrowserWait?: (() => void) | undefined;
  clearNotice?: (() => void) | undefined;
  setDraft: (value: string) => number | void;
  /** Counts typing as the newest edit at once, without drawing it; `setDraft` draws it. */
  noteDraft: (value: string) => number;
  setSelectedModel: (id: string) => void;
  // Optional `title` names the fresh conversation (e.g. from the New-Chat-window dialog);
  // blank/whitespace falls back to DEFAULT_CHAT_TITLE.
  openNewChat: (
    project?: ProjectWithAvailability,
    title?: string,
    creationRequestId?: string,
    creationModelChoice?: ChatCreationModelChoice,
  ) => Promise<Chat | undefined>;
  openProject: (project: ProjectWithAvailability) => Promise<void>;
  openChat: (chat: Chat) => Promise<void>;
  addProject: (path: string) => Promise<ProjectWithAvailability | undefined>;
  // Issue #1561 — `options.text` sends an explicit committed transcript (the spoken-turn handoff) through
  // the same context-bearing path as a typed send; absent, it sends the current draft as before.
  sendMessage: SendMessage;
  // Present on the production session. Optional keeps isolated component fixtures source-compatible;
  // ChatWindow falls back to sendMessage only in such synthetic sessions.
  enqueueCanonicalVoiceTurn?: EnqueueCanonicalVoiceTurn | undefined;
  canonicalVoiceCaptureMustPause?: (() => boolean) | undefined;
  // A finite delivery window has ended without a terminal canonical result for the active chat.
  // The transcript remains in the page-lifecycle outbox until this explicit action starts one more
  // bounded window with the same immutable clientTurnId. No background poll is armed. True only for
  // a chat that still owns a queued turn, so a wedged conversation never gates the whole page.
  canonicalVoiceTurnRequiresRetry?: boolean | undefined;
  retryPendingCanonicalVoiceTurn?: (() => void) | undefined;
  // The second half of that recovery: drop the active chat's queued spoken turns instead of
  // retrying them, so a delivery that keeps failing cannot leave the composer permanently dead.
  discardPendingCanonicalVoiceTurn?: (() => void) | undefined;
  // ADR-0154 D4 barge-in. Cancels the in-flight canonical send ONLY while Voice owns it — a typed
  // composer send is a separate user intent — and makes that cancellation terminal for the
  // interrupted utterance so the Chat-owned queue never re-sends it.
  interruptCanonicalVoiceDelivery?: (() => void) | undefined;
  regenerateMessage: (assistantMessageId: string) => Promise<void>;
  // Reads the rows before the first loaded one. Absent when the conversation starts there.
  // `beforeInsert` runs right before the rows are shown, so the view can keep its place.
  loadEarlierMessages?: ((beforeInsert?: () => void) => Promise<void>) | undefined;
  // Issue #152 — cancel the in-flight send (grounded OR ungrounded). No-op
  // when sendStatus is terminal/idle. Sets sendStatus to "cancelled" and
  // preserves the user message so the user can retry without retyping.
  // Per AC#3, no partial assistant content is persisted as a completed answer.
  cancelSend: () => void;
  // Issue #184 — replaces the cached Chat after a wire mutation (e.g. connected-scope PATCH).
  // The caller is the API client wrapper; the hook only owns the local cache update so the
  // chat header re-renders with the new state without a full refetch.
  replaceChat: (chat: Chat) => void;
  // The most recent grounded answer (repository or local-knowledge) the ChatWindow renders
  // alongside the assistant message bubble. Undefined when the active chat has no active
  // grounding scope or no grounded turn has happened yet.
  latestGrounded: GroundedAnswerWire | undefined;
  // Issue #185 AC3 — aborts the in-flight grounded request and clears the sending state.
  // No-op when no grounded request is in flight.
  cancelGrounded: () => void;
  readonly groundingScopeTransition?: ChatScopeTransition;
  // Issue #147 — client-side attachment intake (AC #1–#4).
  // Server-side enforcement is deferred to #149.
  readonly pendingAttachments: readonly PendingAttachment[];
  readonly addPendingAttachment: (
    file: File,
    /** The id of the card that already stands for the file while it is read. */
    id?: string,
  ) => Promise<{ ok: true } | { ok: false; reason: AttachmentRejectionReason }>;
  readonly removePendingAttachment: (id: string) => void;
  readonly clearPendingAttachments: () => void;
  // Issue #148 — documents that contributed extracted text to the most recent send, for the
  // post-send disclosure note. Empty until a send includes at least one readable document.
  readonly lastSentDocuments: readonly SentDocumentDisclosure[];
  readonly memoryEnabled: boolean;
  readonly setMemoryEnabled: (next: boolean) => void;
  readonly memoryBudgetTokens: number;
  readonly setMemoryBudgetTokens: (next: number) => void;
  readonly latestMemory: ConversationMemoryResultWire | undefined;
  readonly clearLatestMemory: () => void;
  /** True when a running Coding task keeps what it already received from the memory. */
  readonly forgetMemoryAction: (
    memoryId: string,
  ) => Promise<LiveCodingSessionMemoryHold | undefined>;
}

function acknowledgedRefreshChat(
  chatId: string,
  refreshed: Chat | undefined,
  before: Chat | undefined,
  acknowledged: Chat | undefined,
): Chat | undefined {
  if (acknowledged === before || acknowledged?.id !== chatId) return refreshed;
  return refreshed !== undefined && refreshed.updatedAt > acknowledged.updatedAt
    ? refreshed
    : acknowledged;
}

function notifyTurnChat(
  chat: Chat,
  before: Chat | undefined,
  acknowledged: Chat | undefined,
): void {
  notifyChatUpsert(acknowledgedRefreshChat(chat.id, chat, before, acknowledged) ?? chat);
}

interface SessionState {
  projects: ProjectWithAvailability[];
  chats: Chat[];
  messages: ChatMessage[];
  // Where this conversation continues before its first loaded row; absent when nothing is before it.
  earlierMessages?: EarlierMessages | undefined;
  models: ModelCapability[];
  configuredModelsAvailable: boolean;
  configuredModelIds: readonly string[];
  unreadyConversationModelIds: readonly string[];
  catalogCapabilities: readonly ModelCapability[];
  catalogSource: ClientModelCatalogEvidence["source"];
  catalogCorrelationId: string | undefined;
  modelCatalogStatus: "unknown" | "loading" | "ready" | "failed";
  startupReadinessPending?: boolean;
  activeProject: ProjectWithAvailability | undefined;
  activeChat: Chat | undefined;
  selectedModel: string | undefined;
  // True when selectedModel was ELECTED (bootstrap default or fallback after a stale
  // selection) rather than chosen by the user or carried by the chat's persisted record.
  // Creates built from an elected selection omit modelId (review finding on #3221).
  selectedModelElected: boolean;
  // Provenance of restorableModelId — carried through the pending-refresh cycle so a restored
  // ELECTED selection does not come back laundered as deliberate (review finding on #3221).
  restorableModelElected: boolean;
  // The user's last deliberate model choice, remembered across a pending catalog refresh:
  // the pending clear must invalidate selectedModel synchronously (no stale id is sendable
  // mid-refresh), but the success path restores this id when the refreshed catalog still
  // contains it — otherwise merely opening the picker reset a non-default selection.
  restorableModelId: string | undefined;
}

function chatBelongsToSessionCatalog(previous: SessionState, chat: Chat): boolean {
  return (
    previous.activeProject?.path === chat.projectPath ||
    previous.activeChat?.id === chat.id ||
    previous.chats.some((candidate) => candidate.id === chat.id)
  );
}

/**
 * Applies the chat mutations tracked while a creation's history loaded.
 */
function reconcileCreatedHistory(
  created: Awaited<ReturnType<typeof createDesktopChat>>,
  catalog: { readonly reconcile: (snapshot: readonly Chat[]) => Chat[] },
  snapshot: readonly Chat[],
): Awaited<ReturnType<typeof createDesktopChat>> & { removed: boolean } {
  const chats = catalog.reconcile(snapshot);
  const chat = chats.find((row) => row.id === created.chat.id);
  return { ...created, chat: chat ?? created.chat, chats, removed: chat === undefined };
}

/** The chat just created was removed meanwhile: the open project shows the list without it. */
function showWithoutRemovedChat(
  current: () => boolean,
  setState: Dispatch<SetStateAction<SessionState>>,
  complete: Awaited<ReturnType<typeof completeCreatedHistory>>,
): void {
  if (!current()) return;
  setState((previous) =>
    previous.activeProject?.path === complete.project.path
      ? { ...previous, chats: Array.from(complete.chats) }
      : previous,
  );
}

// A project switch can still be loading when New is clicked. Join that load or start a fresh
// one for the project actually chosen by the server before installing a truncated creation page.
async function completeCreatedHistory(
  created: Awaited<ReturnType<typeof createDesktopChat>>,
  known: readonly Chat[],
): Promise<typeof created & { readonly removed?: boolean }> {
  if (created.chats.length < 100) return created;
  const path = created.project.path;
  const pending = sharedChatListInflight.get(path);
  const load = pending ?? startSharedChatListLoad(path);
  const catalog = trackProjectChatCatalog(path, load);
  const complete = (snapshot: readonly Chat[]): typeof created & { removed: boolean } =>
    reconcileCreatedHistory(created, catalog, snapshot);
  let fresh: readonly Chat[] | undefined;
  try {
    const [history, recovery] = await Promise.all([
      load.promise,
      loadChatTurnRecovery(load.correlationId),
    ]);
    if (history.chats.some((chat) => chat.id === created.chat.id)) return complete(history.chats);
    // Only a load already running at creation can predate the new chat.
    if (pending !== undefined) return complete([...history.chats, created.chat]);
    fresh = history.chats;
    if (recovery !== undefined) {
      const found = await recovery.lookupCreatedChat(created.chat, load.correlationId);
      if (found !== undefined) return complete([...fresh, found]);
      notifyChatDeleted(created.chat.id);
      return complete(fresh);
    }
  } catch (error) {
    reportChatWorkFailure("Chat history refresh after creation failed.", error, load.correlationId);
    if (fresh === undefined) return complete(historyAfterCreation(known, created));
  } finally {
    catalog.close();
  }
  // An unavailable exact lookup cannot override absence from the fresh complete catalog.
  const chats = catalog.reconcile(fresh).filter((row) => row.id !== created.chat.id);
  return { ...created, chats, removed: true };
}

function historyAfterCreation(
  previous: readonly Chat[],
  created: Awaited<ReturnType<typeof createDesktopChat>>,
): Chat[] {
  const chats = new Map(
    previous
      .filter((chat) => chat.projectPath === created.project.path)
      .map((chat) => [chat.id, chat]),
  );
  for (const chat of created.chats) chats.set(chat.id, chat);
  return sortChats(Array.from(chats.values()));
}

// The full session state a successful create rebases onto — module scope so openNewChat stays
// a thin wire-up. `preservedSelection` carries provenance: an omitted modelId let the server
// elect, so the created chat's model is an ELECTED selection, not a deliberate one.
function sessionAfterChatCreate(
  state: SessionState,
  created: Awaited<ReturnType<typeof createDesktopChat>>,
  preservedSelection: boolean,
): SessionState {
  return {
    ...state,
    projects: Array.from(created.projects),
    chats: sortChats(created.chats),
    messages: Array.from(created.messages),
    earlierMessages: undefined,
    activeProject: created.project,
    activeChat: created.chat,
    // The list may have changed while the chat was created, so its model is judged like any other.
    ...selectSessionModel(created.chat.selectedModel, !preservedSelection, state.models),
  };
}

function applyChatUpsert(previous: SessionState, chat: Chat): SessionState {
  if (!chatBelongsToSessionCatalog(previous, chat)) return previous;
  const active = previous.activeChat?.id === chat.id;
  const sameChoice = active && previous.activeChat?.selectedModel === chat.selectedModel;
  const selection =
    !active || sameChoice
      ? sessionModelSelection(previous)
      : selectionForChatSwitch(chat.selectedModel, previous.models);
  return {
    ...previous,
    chats: upsertChatIntoList(previous.chats, chat),
    activeChat: active ? chat : previous.activeChat,
    ...selection,
  };
}

interface ChatNavigationOwner {
  generation: number;
  release: (() => void) | undefined;
}

function invalidateChatNavigation(owner: ChatNavigationOwner): void {
  owner.release?.();
  owner.release = undefined;
  owner.generation += 1;
}

function beginChatNavigation(
  owner: { readonly current: ChatNavigationOwner },
  mounted: { readonly current: boolean },
): () => boolean {
  invalidateChatNavigation(owner.current);
  const invocation = owner.current.generation;
  return (): boolean => mounted.current && owner.current.generation === invocation;
}

function reportSupersededChatNavigation(correlationId = newClientCorrelationId()): void {
  reportClientDiagnostic("Chat navigation superseded.", {
    correlationId,
    composerActivity: "chat-navigation-superseded",
  });
}

function sessionForEmptyProject(
  previous: SessionState,
  project: ProjectWithAvailability,
  chats: Chat[],
): SessionState {
  return { ...previous, chats, messages: [], activeProject: project, activeChat: undefined };
}

function sessionAfterProjectMessages(
  previous: SessionState,
  project: ProjectWithAvailability,
  chats: Chat[],
  chat: Chat | undefined,
  page: TranscriptPage,
  projections: ReadonlyMap<string, CanonicalVoiceProjection>,
): SessionState {
  if (chat === undefined) return sessionForEmptyProject(previous, project, chats);
  return {
    ...previous,
    chats,
    activeChat: chat,
    ...selectionForPersistedChat(previous, chat),
    messages: mergeCanonicalVoiceProjections(page.messages, chat.id, projections),
    earlierMessages: earlierMessagesOf(chat.id, page),
  };
}

function chatSelectionIsCurrent(
  chat: Chat,
  activeChatId: string | undefined,
  renderedChatId: string | undefined,
  activeProjectPath: string | undefined,
): boolean {
  return (
    activeChatId === chat.id && renderedChatId === chat.id && activeProjectPath === chat.projectPath
  );
}

function projectOptimisticMessage(
  previous: SessionState,
  chatId: string,
  optimistic: ChatMessage,
  queueOwned: boolean,
): SessionState {
  const alreadyVisible = previous.messages.some((message): boolean => message.id === optimistic.id);
  const alreadyDurable =
    queueOwned &&
    hasDurableCanonicalUserRow(previous.messages, optimistic.content, optimistic.timestamp);
  if (previous.activeChat?.id !== chatId || alreadyVisible || alreadyDurable) return previous;
  return { ...previous, messages: [...previous.messages, optimistic] };
}

const INITIAL_STATE: SessionState = {
  projects: [],
  chats: [],
  messages: [],
  models: [],
  configuredModelsAvailable: false,
  configuredModelIds: [],
  unreadyConversationModelIds: [],
  catalogCapabilities: [],
  catalogSource: "bootstrap",
  catalogCorrelationId: undefined,
  modelCatalogStatus: "unknown",
  activeProject: undefined,
  activeChat: undefined,
  selectedModel: undefined,
  selectedModelElected: false,
  restorableModelElected: false,
  restorableModelId: undefined,
};

function canonicalProjectTarget(chat: Chat): CanonicalChatProjectTarget {
  return { path: chat.projectPath };
}

const SHARED_BOOTSTRAP_TTL_MS = 2_000;

interface SharedBootstrapCacheEntry {
  readonly expiresAt: number;
  readonly value: Partial<SessionState>;
}

let sharedBootstrapCache: SharedBootstrapCacheEntry | undefined;
let sharedBootstrapInflight: Promise<Partial<SessionState>> | undefined;
let sharedBootstrapVersion = 0;
let gatewayBootstrapRefreshRequested = false;

/** A project's chat list and the correlation id of the load that answered it (#3557). */
export interface ChatListLoad {
  readonly chats: readonly Chat[];
  readonly correlationId: string;
}

// A load in flight keeps the correlation id it was sent with, so a caller that joins it can still
// name the load when it fails.
interface InflightChatListLoad {
  readonly promise: Promise<ChatListLoad>;
  readonly correlationId: string;
}

const sharedChatListInflight = new Map<string, InflightChatListLoad>();
const sharedChatMessagesInflight = new Map<
  string,
  Promise<{ readonly messages: readonly ChatMessage[] }>
>();
type GatewayModelRefreshResult =
  | { readonly kind: "pending" }
  | {
      readonly kind: "success";
      readonly models: readonly ModelCapability[];
      readonly source: "foreground" | "background";
      readonly correlationId: string;
      readonly startupReadinessPending?: boolean;
    }
  | { readonly kind: "failure"; readonly message: ChatError }
  | { readonly kind: "startup-observation-unavailable" };
const gatewayModelRefreshSubscribers = new Set<(result: GatewayModelRefreshResult) => void>();
let gatewayModelRefreshGeneration = 0;
// Set while the last model refresh was refused because the browser was not connected.
let modelRefreshRefusedAt: number | undefined;

/** When the model list was refused for a missing browser connection; unset once it is read again. */
export function gatewayModelsAwaitBrowser(): number | undefined {
  return modelRefreshRefusedAt;
}
let gatewayModelSnapshot: string | undefined;

interface StartupModelSettlement {
  readonly controller: AbortController;
  readonly generation: number;
  subscribers: number;
}
let startupModelSettlement: StartupModelSettlement | undefined;

function stopStartupModelSettlement(): void {
  startupModelSettlement?.controller.abort();
  startupModelSettlement = undefined;
}

function adoptStartupModelSettlement(
  entry: StartupModelSettlement,
  payload: GatewayModelsResponseWire,
  correlationId: string,
  startedAt: number,
): void {
  if (entry.controller.signal.aborted || entry.generation !== gatewayModelRefreshGeneration) return;
  invalidateSharedBootstrap();
  recordCatalogAdoption(
    payload.models,
    "background",
    "adopted",
    correlationId,
    performance.now() - startedAt,
  );
  publishGatewayModelRefresh({
    kind: "success",
    models: payload.models,
    source: "background",
    correlationId,
  });
}

function joinStartupModelSettlement(): () => void {
  let entry = startupModelSettlement;
  if (entry === undefined) {
    entry = {
      controller: new AbortController(),
      generation: gatewayModelRefreshGeneration,
      subscribers: 0,
    };
    startupModelSettlement = entry;
    const current = entry;
    const correlationId = newClientCorrelationId();
    const startedAt = performance.now();
    void fetchModels(correlationId, false, {
      waitForStartup: true,
      signal: current.controller.signal,
    })
      .then(
        (payload): void => {
          adoptStartupModelSettlement(current, payload, correlationId, startedAt);
        },
        (error_: unknown): void => {
          if (
            !current.controller.signal.aborted &&
            current.generation === gatewayModelRefreshGeneration
          ) {
            reportClientDiagnostic("Startup model readiness observation failed.", {
              correlationId,
              errorKind: bffRequestErrorKind(error_),
              errorEvidence: clientErrorEvidence(error_),
            });
            publishGatewayModelRefresh({ kind: "startup-observation-unavailable" });
          }
        },
      )
      .finally(() => {
        if (startupModelSettlement === current) startupModelSettlement = undefined;
      });
  }
  const current = entry;
  current.subscribers += 1;
  return (): void => {
    current.subscribers -= 1;
    if (current.subscribers === 0 && startupModelSettlement === current)
      stopStartupModelSettlement();
  };
}

// `readMs` is the catalog read the adoption waited for (#3905): request sent to catalog adopted.
function recordCatalogAdoption(
  models: readonly ModelCapability[],
  source: ClientModelCatalogEvidence["source"],
  outcome: "adopted" | "changed",
  correlationId: string,
  readMs: number,
): void {
  const snapshot = JSON.stringify(models);
  const changed = gatewayModelSnapshot !== undefined && snapshot !== gatewayModelSnapshot;
  gatewayModelSnapshot = snapshot;
  reportModelCatalogStage(
    "gateway catalog adoption",
    {
      surface: "chat",
      source,
      outcome,
      configuredModelCount: models.length,
      usableModelCount: models.filter(isUsableConversationModel).length,
    },
    correlationId,
    readMs,
  );
  if (changed) notifyGatewayModelCatalogUpdated(correlationId);
}

function publishGatewayModelRefresh(result: GatewayModelRefreshResult): void {
  for (const subscriber of gatewayModelRefreshSubscribers) subscriber(result);
}

// A person's own step (the Workbench or a model picker opened) also checks again the models that
// are not ready; every other refresh only rereads the catalog (customer 1.3.4).
//
// A catalog refresh REQUEST (a window or picker opening) that arrives while an equal-or-stronger
// request is already reading the catalog joins it: every subscriber receives that read's result,
// so a second read would only re-clear the picker and repeat the GETs. A configuration or readiness
// change always restarts the read, because the one in flight predates it.
let foregroundRefreshInflight: { readonly generation: number; readonly check: boolean } | undefined;

function joinsForegroundRefresh(event: Event | undefined, check: boolean): boolean {
  const inflight = foregroundRefreshInflight;
  if (inflight === undefined || event?.type !== GATEWAY_MODEL_CATALOG_REFRESH_REQUESTED_EVENT) {
    return false;
  }
  if (gatewayModelCatalogAfterProof(event)) return false;
  return inflight.generation === gatewayModelRefreshGeneration && (inflight.check || !check);
}

function settleForegroundRefresh(generation: number): void {
  if (foregroundRefreshInflight?.generation === generation) foregroundRefreshInflight = undefined;
}

function refreshGatewayModels(event?: Event): void {
  stopStartupModelSettlement();
  const check = event !== undefined && gatewayModelCatalogCheckRequested(event);
  if (joinsForegroundRefresh(event, check)) return;
  const generation = gatewayModelRefreshGeneration + 1;
  gatewayModelRefreshGeneration = generation;
  foregroundRefreshInflight = { generation, check };
  invalidateSharedBootstrap();
  resetModelRequestCache();
  // A gateway change makes the prior catalog untrustworthy immediately. Keep the picker empty
  // until this exact refresh succeeds so a stale model can never be selected during a request or
  // after its failure.
  modelRefreshRefusedAt = undefined;
  publishGatewayModelRefresh({ kind: "pending" });
  const correlationId = newClientCorrelationId();
  const startedAt = performance.now();
  void fetchModels(correlationId, check).then(
    ({ models, startupReadinessPending }): void => {
      settleForegroundRefresh(generation);
      if (generation === gatewayModelRefreshGeneration) {
        recordCatalogAdoption(
          models,
          "foreground",
          "adopted",
          correlationId,
          performance.now() - startedAt,
        );
        publishGatewayModelRefresh({
          kind: "success",
          models,
          source: "foreground",
          correlationId,
          ...(startupReadinessPending === true ? { startupReadinessPending: true } : {}),
        });
      }
    },
    (error_: unknown): void => {
      settleForegroundRefresh(generation);
      if (generation === gatewayModelRefreshGeneration) {
        // One refresh serves every chat: the header says once that the browser is not connected.
        // The catalog is asked for again as soon as this window has a session.
        const lost = isBrowserSessionRequired(error_);
        if (lost) modelRefreshRefusedAt = performance.now();
        const message = lost ? undefined : errorMessage(error_);
        publishGatewayModelRefresh({ kind: "failure", message });
      }
    },
  );
}

function subscribeGatewayModelRefresh(
  subscriber: (result: GatewayModelRefreshResult) => void,
): () => void {
  let unserved: { readonly check: boolean } | undefined;
  if (gatewayModelRefreshSubscribers.size === 0) {
    window.addEventListener(GATEWAY_CONFIG_UPDATED_EVENT, refreshGatewayModels);
    window.addEventListener(GATEWAY_MODEL_CATALOG_REFRESH_REQUESTED_EVENT, refreshGatewayModels);
    window.addEventListener(GATEWAY_MODEL_READINESS_UPDATED_EVENT, refreshGatewayModels);
    unserved = attachGatewayModelCatalogRefreshConsumer();
  }
  gatewayModelRefreshSubscribers.add(subscriber);
  // A refresh requested before this consumer existed (a window mounted in the same commit) is
  // served now, with this subscriber already listening for its outcome (U-45).
  if (unserved !== undefined) {
    refreshGatewayModels(
      new CustomEvent(GATEWAY_MODEL_CATALOG_REFRESH_REQUESTED_EVENT, {
        detail: { check: unserved.check },
      }),
    );
  }
  return (): void => {
    gatewayModelRefreshSubscribers.delete(subscriber);
    if (gatewayModelRefreshSubscribers.size === 0) {
      gatewayModelRefreshGeneration += 1;
      detachGatewayModelCatalogRefreshConsumer();
      window.removeEventListener(GATEWAY_CONFIG_UPDATED_EVENT, refreshGatewayModels);
      window.removeEventListener(
        GATEWAY_MODEL_CATALOG_REFRESH_REQUESTED_EVENT,
        refreshGatewayModels,
      );
      window.removeEventListener(GATEWAY_MODEL_READINESS_UPDATED_EVENT, refreshGatewayModels);
    }
  };
}

// Whether the latest gateway model catalog refresh has settled with a catalog. The shared catalog
// reads EMPTY while a refresh is in flight (`clearSessionModelsForPendingRefresh`), so an empty list
// alone never means "no eligible models"; after a successful refresh it does (PR #3625 review). A
// failed refresh settles nothing: the catalog is then unknown, not empty.
export function useGatewayModelCatalogSettled(): boolean {
  const [settled, setSettled] = useState(false);
  useEffect(
    () =>
      subscribeGatewayModelRefresh((result): void => {
        if (result.kind === "startup-observation-unavailable") return;
        setSettled(result.kind === "success");
      }),
    [],
  );
  return settled;
}

function cloneSessionPatch(patch: Partial<SessionState>): Partial<SessionState> {
  const cloned: Partial<SessionState> = { ...patch };
  if (patch.projects !== undefined) cloned.projects = [...patch.projects];
  if (patch.chats !== undefined) cloned.chats = [...patch.chats];
  if (patch.messages !== undefined) cloned.messages = [...patch.messages];
  if (patch.models !== undefined) cloned.models = [...patch.models];
  return cloned;
}

function invalidateSharedBootstrap(): void {
  sharedBootstrapVersion += 1;
  sharedBootstrapCache = undefined;
  sharedBootstrapInflight = undefined;
}

function cloneChatListPayload(payload: ChatListLoad): ChatListLoad {
  return { chats: Array.from(payload.chats), correlationId: payload.correlationId };
}

function cloneChatMessagesPayload(payload: TranscriptPage): TranscriptPage {
  return { ...payload, messages: Array.from(payload.messages) };
}

// The correlation id of each project's last successful chat list load (#3557). A restored chat
// window decides from that list whether its conversation still exists, and its binding evidence
// names this id, so the load and the outcome read as one timeline in the Activity Log.
const CHAT_LIST_CORRELATION_LIMIT = 32;
const chatListCorrelationIds = new Map<string, string>();

function rememberChatListCorrelation(projectPath: string, correlationId: string): void {
  chatListCorrelationIds.delete(projectPath);
  chatListCorrelationIds.set(projectPath, correlationId);
  const oldest = chatListCorrelationIds.keys().next().value;
  if (chatListCorrelationIds.size > CHAT_LIST_CORRELATION_LIMIT && oldest !== undefined) {
    chatListCorrelationIds.delete(oldest);
  }
}

/** The correlation id of the last successful chat list load for `projectPath`, if any. */
export function chatListCorrelationId(projectPath: string): string | undefined {
  return chatListCorrelationIds.get(projectPath);
}

function startSharedChatListLoad(projectPath: string): InflightChatListLoad {
  const existing = sharedChatListInflight.get(projectPath);
  if (existing !== undefined) return existing;
  const correlationId = newClientCorrelationId();
  const promise = fetchChats(projectPath, correlationId)
    .then((payload): ChatListLoad => {
      rememberChatListCorrelation(projectPath, correlationId);
      return { chats: Array.from(payload.chats), correlationId };
    })
    .finally(() => {
      if (sharedChatListInflight.get(projectPath)?.promise === promise) {
        sharedChatListInflight.delete(projectPath);
      }
    });
  const load = { promise, correlationId };
  sharedChatListInflight.set(projectPath, load);
  return load;
}

function sharedFetchChats(projectPath: string): Promise<ChatListLoad> {
  return startSharedChatListLoad(projectPath).promise.then(cloneChatListPayload);
}

/** Only acknowledged mutations during this load may override its server snapshot. */
function trackProjectChatCatalog(
  projectPath: string,
  load: InflightChatListLoad,
  owner?: ChatNavigationOwner,
): {
  readonly reconcile: (snapshot: readonly Chat[]) => Chat[];
  readonly close: () => void;
} {
  const mutations = new Map<string, Chat | undefined>();
  const unsubscribe = subscribeChatMutations((mutation) => {
    if (mutation.type === "delete") mutations.set(mutation.chatId, undefined);
    else if (mutation.chat.projectPath === projectPath)
      mutations.set(mutation.chat.id, mutation.chat);
  });
  const close = (): void => {
    unsubscribe();
    if (owner?.release === close) owner.release = undefined;
  };
  if (owner !== undefined) owner.release = close;
  return {
    close,
    reconcile: (snapshot): Chat[] => {
      const chats = new Map(snapshot.map((chat) => [chat.id, chat]));
      let changed = false;
      for (const [id, chat] of mutations) {
        if (chat === undefined) changed = chats.delete(id) || changed;
        else {
          changed = chats.get(id) !== chat || changed;
          chats.set(id, chat);
        }
      }
      if (changed)
        reportClientDiagnostic("Chat catalog reconciled.", {
          correlationId: load.correlationId,
          composerActivity: "chat-catalog-reconciled",
        });
      return sortChats([...chats.values()]);
    },
  };
}

/**
 * A chat list load that failed (#3557 review). A transport failure rejects before any response
 * could carry an id, so the error keeps the id the load was sent with, and the closed class of its
 * cause; never the cause's message.
 */
export class ChatListLoadError extends Error {
  public readonly correlationId: string;
  public readonly errorKind: ActivityLogErrorKind;
  // The cause's class from the closed vocabulary.
  public readonly errorClass: string;

  public constructor(cause: unknown, correlationId: string) {
    super("Chat list load failed", { cause });
    this.name = "ChatListLoadError";
    this.correlationId = correlationId;
    this.errorKind = bffRequestErrorKind(cause);
    this.errorClass = clientErrorSummary(cause);
  }
}

/**
 * The same shared load as `sharedFetchChats`, for a caller that records its failure: it rejects with
 * a `ChatListLoadError` that names the load.
 */
export async function sharedFetchChatsWithEvidence(projectPath: string): Promise<ChatListLoad> {
  const { promise, correlationId } = startSharedChatListLoad(projectPath);
  try {
    return cloneChatListPayload(await promise);
  } catch (error) {
    throw new ChatListLoadError(error, correlationId);
  }
}

function sharedFetchChatMessages(chatId: string, projectPath: string): Promise<TranscriptPage> {
  const key = `${projectPath}\u0000${chatId}`;
  const existing = sharedChatMessagesInflight.get(key);
  if (existing !== undefined) return existing.then(cloneChatMessagesPayload);
  const pending = fetchChatMessages(chatId, projectPath)
    .then(cloneChatMessagesPayload)
    .finally(() => {
      if (sharedChatMessagesInflight.get(key) === pending) {
        sharedChatMessagesInflight.delete(key);
      }
    });
  sharedChatMessagesInflight.set(key, pending);
  return pending.then(cloneChatMessagesPayload);
}

export function clearChatSessionBootstrapCacheForTests(): void {
  stopStartupModelSettlement();
  invalidateSharedBootstrap();
  gatewayBootstrapRefreshRequested = false;
  gatewayModelSnapshot = undefined;
  gatewayModelRefreshGeneration += 1;
  sharedChatListInflight.clear();
  sharedChatMessagesInflight.clear();
  chatListCorrelationIds.clear();
  for (const entry of sharedRunSummarySyncs.values()) entry.controller.abort();
  sharedRunSummarySyncs.clear();
}

function isPendingRunSummaryMessage(message: ChatMessage): boolean {
  return (
    message.role === "system" &&
    typeof message.runId === "string" &&
    (message.workflowStatus === undefined ||
      message.workflowStatus === "pending" ||
      message.workflowStatus === "running")
  );
}

function runSummaryFallbackKind(message: ChatMessage): {
  readonly workflowId?: string;
  readonly taskType?: string;
} {
  return {
    ...(message.workflowId === undefined ? {} : { workflowId: message.workflowId }),
    ...(message.taskType === undefined ? {} : { taskType: message.taskType }),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    globalThis.setTimeout(resolve, ms);
  });
}

export interface RunSummarySyncResult {
  readonly chatId: string;
  readonly messageId: string;
  readonly message: ChatMessage;
}

interface SharedRunSummarySync {
  readonly controller: AbortController;
  promise: Promise<RunSummarySyncResult | undefined>;
  readonly subscribers: Map<AbortSignal, () => void>;
  persistentSubscriber: boolean;
}

const sharedRunSummarySyncs = new Map<string, SharedRunSummarySync>();

function runSummarySharedSyncKey(chat: Chat, projectPath: string, message: ChatMessage): string {
  return `${chat.id}:${projectPath}:${message.id}:${message.runId ?? ""}`;
}

/**
 * Polls a run until its summary settles and patches it onto the message. The poll and its
 * formatters load with the first run that needs one, so their code stays out of the first-load
 * shell (Issue #1207 initial-page budget).
 */
async function pollRunSummaryPatch(
  chat: Chat,
  projectPath: string,
  message: ChatMessage,
  signal?: AbortSignal,
): Promise<RunSummarySyncResult | undefined> {
  if (message.runId === undefined) return undefined;
  const poll = await loadRunSummaryPoll();
  if (poll === undefined) return undefined;
  return poll.pollRunSummaryPatch(
    chat,
    projectPath,
    message,
    runSummaryFallbackKind(message),
    signal,
  );
}

function loadRunSummaryPoll(): Promise<typeof import("./run-summary-poll") | undefined> {
  return loadChatModule(
    "run-summary-poll",
    "Run summary formatting could not load.",
    import("./run-summary-poll"),
  );
}

function releaseRunSummarySubscriber(entry: SharedRunSummarySync, signal: AbortSignal): void {
  const listener = entry.subscribers.get(signal);
  if (listener === undefined) return;
  signal.removeEventListener("abort", listener);
  entry.subscribers.delete(signal);
  if (entry.subscribers.size === 0 && !entry.persistentSubscriber) entry.controller.abort();
}

function subscribeRunSummary(entry: SharedRunSummarySync, signal?: AbortSignal): void {
  if (signal === undefined) {
    entry.persistentSubscriber = true;
    return;
  }
  if (signal.aborted || entry.subscribers.has(signal)) return;
  const release = (): void => releaseRunSummarySubscriber(entry, signal);
  entry.subscribers.set(signal, release);
  signal.addEventListener("abort", release, { once: true });
}

function clearRunSummarySubscribers(entry: SharedRunSummarySync): void {
  for (const [signal, listener] of entry.subscribers) {
    signal.removeEventListener("abort", listener);
  }
  entry.subscribers.clear();
}

function sharedRunSummaryPatch(
  chat: Chat,
  projectPath: string,
  message: ChatMessage,
  signal?: AbortSignal,
): Promise<RunSummarySyncResult | undefined> {
  if (signal?.aborted === true) return Promise.resolve(undefined);
  const key = runSummarySharedSyncKey(chat, projectPath, message);
  const existing = sharedRunSummarySyncs.get(key);
  if (existing !== undefined && !existing.controller.signal.aborted) {
    subscribeRunSummary(existing, signal);
    return existing.promise;
  }
  if (existing !== undefined) sharedRunSummarySyncs.delete(key);
  const controller = new AbortController();
  const entry: SharedRunSummarySync = {
    controller,
    promise: Promise.resolve(undefined),
    subscribers: new Map(),
    persistentSubscriber: false,
  };
  subscribeRunSummary(entry, signal);
  const pending = pollRunSummaryPatch(chat, projectPath, message, controller.signal).finally(() => {
    clearRunSummarySubscribers(entry);
    if (sharedRunSummarySyncs.get(key) === entry) {
      sharedRunSummarySyncs.delete(key);
    }
  });
  entry.promise = pending;
  sharedRunSummarySyncs.set(key, entry);
  return pending;
}

async function bootstrapSession(autoCreate: boolean): Promise<Partial<SessionState>> {
  const refresh = !gatewayBootstrapRefreshRequested;
  gatewayBootstrapRefreshRequested = true;
  const correlationId = newClientCorrelationId();
  const startedAt = performance.now();
  const modelPayload = await fetchModels(correlationId, refresh);
  recordCatalogAdoption(
    modelPayload.models,
    "bootstrap",
    "adopted",
    correlationId,
    performance.now() - startedAt,
  );
  const catalog = {
    ...sessionCatalogState(modelPayload.models, "bootstrap", correlationId),
    startupReadinessPending: modelPayload.startupReadinessPending === true,
  };
  // Issue #144: source of truth is the helper, not an inline kind check. Pin
  // ACs #1 / #2 — only chat-eligible, activated models reach the conversation dropdown. A model
  // nobody activated in Settings > Models (conversationReady absent) or that failed its check stays out.
  const chatModels = modelPayload.models.filter(isUsableConversationModel);
  const defaultModel = pickChatModelId(chatModels);

  const projectPayload = await fetchProjects();
  const projects = sortProjects(projectPayload.projects);
  const project = projects.find((item) => item.available) ?? projects[0];

  const chatPayload =
    project === undefined ? { chats: [] as readonly Chat[] } : await sharedFetchChats(project.path);
  const sortedChats = sortChats(chatPayload.chats);
  const latestChat = pickResumableChat(sortedChats);
  if (project !== undefined && latestChat !== undefined) {
    const messagePayload = await sharedFetchChatMessages(latestChat.id, project.path);
    const selection = selectionForChatSwitch(latestChat.selectedModel, chatModels);
    return {
      ...catalog,
      ...selection,
      projects: Array.from(projects),
      activeProject: project,
      chats: sortedChats,
      activeChat: latestChat,
      messages: Array.from(messagePayload.messages),
      earlierMessages: earlierMessagesOf(latestChat.id, messagePayload),
    };
  }

  // AC #1: when no eligible model exists, set selectedModel to undefined so
  // downstream surfaces show a clear error instead of a placeholder id.
  //
  // 0.3.0 release audit — the trashed conversations stay in `chats` even though none of them may
  // be resumed.
  if (defaultModel === undefined || !autoCreate) {
    return {
      ...catalog,
      selectedModel: defaultModel,
      selectedModelElected: true,
      projects: Array.from(projects),
      activeProject: project,
      chats: sortedChats,
      activeChat: undefined,
      messages: [],
    };
  }
  const creation = createDesktopChat(
    createChatInput({ kind: "automatic" }, DEFAULT_CHAT_TITLE, availableProjectPath(project)),
  ).catch((error: unknown) => {
    // A refused change is never sent again on its own (ADR-0141 D5).
    if (error instanceof Error) refusedCreations.add(error);
    throw error;
  });
  const created = await completeCreatedHistory(await creation, sortedChats);
  if (created.removed === true)
    return {
      ...catalog,
      projects: Array.from(created.projects),
      activeProject: created.project,
      chats: Array.from(created.chats),
      activeChat: undefined,
      messages: [],
    };
  notifyChatUpsert(created.chat);
  return {
    ...catalog,
    // The server's walk elected this model for the auto-created chat; no user chose it.
    ...selectSessionModel(created.chat.selectedModel, true, catalog.models),
    projects: Array.from(created.projects),
    activeProject: created.project,
    chats: sortChats(created.chats),
    activeChat: created.chat,
    messages: Array.from(created.messages),
  };
}

function sharedBootstrapSession(autoCreate: boolean): Promise<Partial<SessionState>> {
  if (autoCreate) return bootstrapSession(autoCreate);
  const now = Date.now();
  if (sharedBootstrapCache !== undefined && sharedBootstrapCache.expiresAt > now) {
    return Promise.resolve(cloneSessionPatch(sharedBootstrapCache.value));
  }
  if (sharedBootstrapInflight !== undefined) {
    return sharedBootstrapInflight.then(cloneSessionPatch);
  }
  const version = sharedBootstrapVersion;
  const pending: Promise<Partial<SessionState>> = bootstrapSession(false)
    .then((patch) => {
      // A scope mutation can settle while messages are loading. Reload the invalidated
      // snapshot instead of restoring its obsolete sources into a newly mounted window.
      if (sharedBootstrapVersion !== version) return sharedBootstrapSession(false);
      const value = cloneSessionPatch(patch);
      sharedBootstrapCache = {
        expiresAt: Date.now() + SHARED_BOOTSTRAP_TTL_MS,
        value,
      };
      return cloneSessionPatch(value);
    })
    .finally(() => {
      if (sharedBootstrapInflight === pending) sharedBootstrapInflight = undefined;
    });
  sharedBootstrapInflight = pending;
  return pending.then(cloneSessionPatch);
}

type SessionModelSelection = Pick<
  SessionState,
  "selectedModel" | "selectedModelElected" | "restorableModelId" | "restorableModelElected"
>;

function rememberedSessionSelection(state: SessionModelSelection): ResolvedSelection {
  return {
    id: state.selectedModel ?? state.restorableModelId,
    elected:
      state.selectedModel !== undefined ? state.selectedModelElected : state.restorableModelElected,
  };
}

function sessionModelSelection(state: SessionState): SessionModelSelection {
  return {
    selectedModel: state.selectedModel,
    selectedModelElected: state.selectedModelElected,
    restorableModelId: state.restorableModelId,
    restorableModelElected: state.restorableModelElected,
  };
}

// A person's choice is replaced only by that person. Whenever the list does not offer it (the list
// is still loading or could not be read, the model is not ready, or it was removed) the choice is
// held: nothing is sent to another model, and it comes back as soon as the list offers it again.
function selectSessionModel(
  remembered: string | undefined,
  elected: boolean,
  models: readonly ModelCapability[],
): SessionModelSelection {
  // A choice Keiko elected may fall back, but only to a model of a list that is there.
  const mayFallBack = elected && models.length > 0;
  if (remembered !== undefined && !mayFallBack && !isPreservedSelection(remembered, models)) {
    return {
      selectedModel: undefined,
      selectedModelElected: false,
      restorableModelId: remembered,
      restorableModelElected: elected,
    };
  }
  const selection = resolveSelection(remembered, models);
  return {
    selectedModel: selection.id,
    selectedModelElected: selection.elected || elected,
    restorableModelId: undefined,
    restorableModelElected: false,
  };
}

/** The state a catalog read produces; exported so a test derives its fixtures from the producer. */
export function sessionCatalogState(
  capabilities: readonly ModelCapability[],
  source: ClientModelCatalogEvidence["source"],
  correlationId: string,
): Pick<
  SessionState,
  | "models"
  | "configuredModelIds"
  | "configuredModelsAvailable"
  | "unreadyConversationModelIds"
  | "catalogCapabilities"
  | "catalogSource"
  | "catalogCorrelationId"
  | "modelCatalogStatus"
  | "startupReadinessPending"
> {
  return {
    models: capabilities.filter(isUsableConversationModel),
    configuredModelIds: capabilities.map((model) => model.id),
    configuredModelsAvailable: capabilities.length > 0,
    unreadyConversationModelIds: capabilities
      .filter((model) => isConversationEligibleModel(model) && model.conversationReady !== true)
      .map((model) => model.id),
    catalogCapabilities: capabilities,
    catalogSource: source,
    catalogCorrelationId: correlationId,
    modelCatalogStatus: "ready",
    startupReadinessPending: false,
  };
}

function failedConversationCheck(
  capabilities: readonly ModelCapability[],
  modelId: string,
): boolean {
  return capabilities.some(
    (model) =>
      model.id === modelId &&
      isConversationEligibleModel(model) &&
      model.conversationReady === false,
  );
}

// Why a held choice cannot be used: the model is listed but not ready, or a list that was read no
// longer offers it. Only a list that was read can say a model is gone; without one, the last list
// still says which models were not ready.
function heldSelectionReason(state: SessionState): "unready" | "removed" | undefined {
  const { restorableModelId: id } = state;
  if (id === undefined || state.restorableModelElected) return undefined;
  if (state.unreadyConversationModelIds.includes(id)) return "unready";
  return state.modelCatalogStatus === "ready" ? "removed" : undefined;
}

function sessionSelectionUnavailable(state: SessionState): boolean {
  return heldSelectionReason(state) !== undefined;
}

function heldSelectionError(reason: ReturnType<typeof heldSelectionReason>): string {
  return reason === "removed" ? MODEL_SELECTION_REMOVED_ERROR : MODEL_SELECTION_HELD_ERROR;
}

// A removed model stays the open chat's choice, but a new chat cannot start with it: that chat
// begins with an automatic choice, as it does when nobody chose a model. The last list that was
// read decides, also while the next one loads or after it failed; before the first one, the choice is
// automatic too.
function newChatModelId(state: SessionState): string | undefined {
  const { id } = rememberedSessionSelection(state);
  return state.catalogCapabilities.some(
    (model) => model.id === id && isConversationEligibleModel(model),
  )
    ? id
    : undefined;
}

function newChatModelMissing(state: SessionState): boolean {
  if (currentSessionModelId(state) !== undefined) return false;
  return heldSelectionReason(state) !== "removed" || state.models.length === 0;
}

// The model a request may use now. Only `selectSessionModel` elects: a use never replaces the choice.
function currentSessionModelId(state: SessionState): string | undefined {
  return isPreservedSelection(state.selectedModel, state.models) ? state.selectedModel : undefined;
}

function refreshSessionModels(
  previous: SessionState,
  result: Extract<GatewayModelRefreshResult, { kind: "success" }>,
): SessionState {
  const catalog = sessionCatalogState(result.models, result.source, result.correlationId);
  const remembered = rememberedSessionSelection(previous);
  return {
    ...previous,
    ...catalog,
    startupReadinessPending: result.startupReadinessPending === true,
    ...selectSessionModel(remembered.id, remembered.elected, catalog.models),
  };
}

/** Failed chat creations: a first load that stopped at one is not repeated by itself. */
const refusedCreations = new WeakSet<object>();

function hydrateBootstrapChats(
  previous: SessionState,
  patch: Partial<SessionState>,
  projectPath: string | undefined,
  selected: Chat | undefined,
): Chat[] {
  if (
    previous.chats.length > 0 ||
    selected === undefined ||
    selected.status === "closed" ||
    selected.projectPath !== projectPath
  )
    return previous.chats;
  const snapshot = patch.activeProject?.path === projectPath ? (patch.chats ?? []) : [];
  return upsertChatIntoList(snapshot, selected);
}

function hydrateSupersededBootstrap(
  previous: SessionState,
  patch: Partial<SessionState>,
  selectedChatId: string | undefined,
): SessionState {
  const projects = previous.projects.length === 0 ? (patch.projects ?? []) : previous.projects;
  const selected =
    previous.activeChat?.id === selectedChatId
      ? previous.activeChat
      : patch.chats?.find((chat) => chat.id === selectedChatId);
  const activeProject =
    previous.activeProject ?? projects.find((project) => project.path === selected?.projectPath);
  return hydrateBootstrapModels(
    {
      ...previous,
      projects,
      activeProject,
      chats: hydrateBootstrapChats(previous, patch, activeProject?.path, selected),
    },
    patch,
  );
}

function hydrateBootstrapModels(
  previous: SessionState,
  patch: Partial<SessionState>,
): SessionState {
  if (
    previous.modelCatalogStatus !== "unknown" ||
    patch.catalogCapabilities === undefined ||
    patch.catalogCorrelationId === undefined
  )
    return previous;
  const catalog = sessionCatalogState(
    patch.catalogCapabilities,
    "bootstrap",
    patch.catalogCorrelationId,
  );
  const remembered = rememberedSessionSelection(previous);
  return {
    ...previous,
    ...catalog,
    startupReadinessPending: patch.startupReadinessPending === true,
    ...selectSessionModel(
      remembered.id ?? previous.activeChat?.selectedModel,
      remembered.id !== undefined && remembered.elected,
      catalog.models,
    ),
  };
}

function sessionAfterOpenedChat(
  previous: SessionState,
  chat: Chat,
  page: TranscriptPage,
  projections: ReadonlyMap<string, CanonicalVoiceProjection>,
): SessionState {
  const project = previous.projects.find((item) => item.path === chat.projectPath);
  const chats = previous.chats.filter((entry) => entry.projectPath === chat.projectPath);
  const missing = !chats.some((entry) => entry.id === chat.id);
  return {
    ...previous,
    activeProject: project,
    activeChat: chat,
    chats: project !== undefined && missing ? upsertChatIntoList(chats, chat) : chats,
    ...selectionForPersistedChat(previous, chat),
    messages: mergeCanonicalVoiceProjections(page.messages, chat.id, projections),
    earlierMessages: earlierMessagesOf(chat.id, page),
  };
}

function selectionForChatSwitch(
  persistedModelId: string | undefined,
  models: readonly ModelCapability[],
): SessionModelSelection {
  return selectSessionModel(persistedModelId, false, models);
}

function reportSessionSelection(
  state: SessionState,
  outcome: "held" | "restored" | "fallback" | "refused",
): void {
  const id = state.selectedModel ?? state.restorableModelId;
  reportModelCatalogStage(
    "model selection availability",
    {
      surface: "chat",
      source: state.catalogSource,
      outcome,
      configuredModelCount: state.configuredModelIds.length,
      usableModelCount: state.models.length,
      selectionProvenance:
        state.selectedModelElected || state.restorableModelElected ? "elected" : "human",
      ...(id === undefined ? {} : { selectionDigest: sha256Hex(id) }),
    },
    state.catalogCorrelationId,
  );
}

interface SessionSelectionEvidenceState {
  readonly id: string | undefined;
  readonly held: boolean;
  readonly elected: boolean;
  /** Whether the open chat stores another model than the one in use; undefined without a chat. */
  readonly replaced: boolean | undefined;
  readonly key: string;
}

function selectionEvidenceState(state: SessionState): SessionSelectionEvidenceState {
  const id = state.selectedModel ?? state.restorableModelId;
  const held = sessionSelectionUnavailable(state);
  return {
    id,
    held,
    elected: state.selectedModelElected,
    replaced: state.activeChat === undefined ? undefined : state.activeChat.selectedModel !== id,
    key: JSON.stringify([state.activeChat?.id, id, held, state.selectedModelElected]),
  };
}

function selectionEvidenceOutcome(
  previous: SessionSelectionEvidenceState | undefined,
  next: SessionSelectionEvidenceState,
): "held" | "restored" | "fallback" | undefined {
  if (next.held) return "held";
  if (previous?.held === true && previous.id === next.id) return "restored";
  const replaced = next.replaced ?? (previous !== undefined && previous.id !== next.id);
  return next.elected && replaced ? "fallback" : undefined;
}

function useSessionSelectionEvidence(state: SessionState): void {
  const previous = useRef<SessionSelectionEvidenceState | undefined>(undefined);
  useEffect(() => {
    if (state.catalogCorrelationId === undefined) return;
    const next = selectionEvidenceState(state);
    // A list empty for once selects nothing and replaces nothing: the last decision stays the one a
    // returning list is compared with, so its replacement is not recorded twice.
    const nothingToDecide = state.models.length === 0 && !next.held;
    if (nothingToDecide || previous.current?.key === next.key) return;
    const outcome = selectionEvidenceOutcome(previous.current, next);
    previous.current = next;
    if (outcome !== undefined) reportSessionSelection(state, outcome);
  }, [state]);
}

function selectionForPersistedChat(state: SessionState, chat: Chat): SessionModelSelection {
  return selectionForChatSwitch(chat.selectedModel, state.models);
}

// Pending-refresh variant: empties the picker so a stale model cannot be selected mid-refresh,
// but PRESERVES configuredModelsAvailable — AppShell reads (loading=false, error=undefined,
// configuredModelsAvailable=false) as "gateway missing" and would mount the modal setup dialog
// over a fully configured workspace for the duration of every catalog read.
function clearSessionModelsForPendingRefresh(previous: SessionState): SessionState {
  const remembered = rememberedSessionSelection(previous);
  return {
    ...previous,
    models: [],
    catalogCorrelationId: undefined,
    modelCatalogStatus: "loading",
    startupReadinessPending: false,
    // Pinned choreography: the selection is invalidated synchronously so no send can target
    // a model that may no longer exist — but the id is remembered so the success path can
    // restore it against the refreshed catalog instead of falling back to the first ready
    // model every time the picker is merely opened. A failed refresh leaves selectedModel
    // undefined, so chained retries must keep the earliest memo.
    selectedModel: undefined,
    selectedModelElected: false,
    restorableModelId: remembered.id,
    restorableModelElected: remembered.elected,
  };
}

function noEligibleSessionModels(state: SessionState, loading: boolean): boolean {
  return !loading && state.modelCatalogStatus === "ready" && state.models.length === 0;
}

// Sonar S2004 — extracted out of streamUngrounded's `.catch` handler (itself already nested
// inside a `new Promise` executor inside the useCallback body) so this setState updater is not
// a fifth level of nested function. Takes the specific dispatchers/values it needs rather than
// closing over hook state, matching the module-scope helpers above.
function handleStreamUngroundedTransportFailure(
  caught: unknown,
  context: StreamFailureContext,
  setReportedError: Dispatch<SetStateAction<ChatError>>,
  resolve: (outcome: SendAttemptOutcome) => void,
): void {
  const failure = canonicalTurnInProgressFailure(caught);
  retainStreamFailure(caught, context);
  if (failure.canonicalTurnInProgress !== true) setReportedError(errorMessage(caught));
  resolve({
    ...failure,
    ...(isLostConnection(caught) ? { connectionLostSince: context.openedAt } : {}),
    correlationId: failure.correlationId ?? correlationIdOf(caught) ?? context.correlationId,
  });
}

function skillSelectionBlocksSend(
  skill: ChatMarkdownSkill,
  chatId: string,
  canonicalTarget: CanonicalVoiceSendTarget | undefined,
): boolean {
  return canonicalTarget === undefined && skill.chatId === chatId && chatSkillBlocksSend(skill);
}

// The request is sound, only the model is not: activating or configuring it repairs the turn, so a
// queued spoken turn stays recoverable instead of ending (feature-contracts.md, Voice queue).
const MODEL_SETUP_REFUSALS: ReadonlySet<string> = new Set([
  "CONVERSATION_MODEL_NOT_READY",
  "NO_MODEL",
]);

function isPermanentRefusal(error: ApiError): boolean {
  return [400, 404, 413, 422].includes(error.status) && !MODEL_SETUP_REFUSALS.has(error.code);
}

// Refused before admission: nothing was stored, so the text never left this window. The missing
// session says so itself, because the same refusal after admission means that the server holds the
// question. The startup refusal has no other place: the server gives it before any handler runs.
function refusedAtTheDoor(error: ApiError): FailedSendOutcome | undefined {
  if (error.code === "STARTUP_RECOVERY_PENDING")
    return { ...undispatchedFailure(error.correlationId), passing: true };
  return error.code === "BROWSER_SESSION_REQUIRED" && error.preBodySessionDenied === true
    ? undispatchedFailure(error.correlationId)
    : undefined;
}

function canonicalTurnInProgressFailure(error: unknown): FailedSendOutcome {
  if (!(error instanceof ApiError)) return { status: "failed" };
  const refused = refusedAtTheDoor(error);
  if (refused !== undefined) return refused;
  if (error.code === "CHAT_TURN_IN_PROGRESS") {
    return { status: "failed", canonicalTurnInProgress: true };
  }
  if (error.code === "CHAT_TURN_IDEMPOTENCY_CONFLICT") {
    return { status: "failed", permanentFailure: true, identityConflict: true };
  }
  if (
    error.code === "GROUNDING_SCOPE_CHANGED" ||
    error.code === "SKILL_SELECTION_CHANGED" ||
    error.code === "SKILL_SURFACE_UNSUPPORTED"
  ) {
    return {
      status: "failed",
      permanentFailure: true,
      scopeChanged: true,
      scopeChangeStatus: error.status,
      correlationId: error.correlationId,
    };
  }
  if (error.code === "CHAT_CLOSED") {
    return { status: "failed", permanentFailure: true, chatClosed: true };
  }
  return isPermanentRefusal(error)
    ? { status: "failed", permanentFailure: true }
    : { status: "failed" };
}

type UserPersistenceProof = "persisted" | "missing" | "unknown";

type SendMessageAdmission =
  | {
      readonly kind: "rejected";
      readonly error?: string;
      readonly attachmentWarning?: AttachmentWarning;
    }
  | {
      readonly kind: "accepted";
      readonly canonicalTarget: CanonicalVoiceSendTarget | undefined;
      readonly chat: Chat;
      readonly project: CanonicalChatProjectTarget;
      readonly content: string;
      readonly modelId: string;
    };

function resolveSendMessageAdmission(input: {
  readonly options: SendMessageOptions | undefined;
  readonly draft: string;
  readonly activeChat: Chat | undefined;
  readonly selectedModel: string | undefined;
  readonly pendingAttachmentCount: number;
  readonly sendInFlight: boolean;
  readonly selectionUnavailable: boolean;
}): SendMessageAdmission {
  const { options, draft, activeChat, selectedModel, pendingAttachmentCount, sendInFlight } = input;
  const canonicalTarget = options?.canonicalVoiceTarget;
  const chat = canonicalTarget?.chat ?? activeChat;
  if (
    canonicalTarget === undefined &&
    chat !== undefined &&
    canonicalVoicePageOutboxHasPendingTurn(chat.id)
  ) {
    return { kind: "rejected", error: CANONICAL_VOICE_PENDING_ERROR };
  }
  if (sendInFlight || (canonicalTarget === undefined && input.selectionUnavailable)) {
    return { kind: "rejected" };
  }
  const content = (options?.text ?? draft).trim();
  const project = canonicalTarget?.project ?? (chat && canonicalProjectTarget(chat));
  const modelId = canonicalTarget?.modelId ?? selectedModel;
  if (
    content.length === 0 ||
    chat === undefined ||
    project === undefined ||
    modelId === undefined
  ) {
    return { kind: "rejected" };
  }
  // KEIKO-0608: applies to both the typed path and the dequeue-time re-check of an already-queued
  // spoken turn (canonicalTarget defined) — the latter was already validated once by
  // enqueueCanonicalVoiceTurn at enqueue-time, so this is a harmless redundant check there and
  // the FIRST client-side check at all for a typed paste, which previously reached the server
  // before being rejected.
  if (!desktopChatInputSizeCheck(content).withinLimits) {
    return { kind: "rejected", error: DESKTOP_CHAT_INPUT_TOO_LARGE_ERROR };
  }
  if (canonicalTarget === undefined && hasGroundingScope(chat) && pendingAttachmentCount > 0) {
    return { kind: "rejected", attachmentWarning: { kind: "grounded-refused" } };
  }
  return { kind: "accepted", canonicalTarget, chat, project, content, modelId };
}

function nonRetryableFailure(userPersisted: boolean): SendMessageOutcome {
  return userPersisted
    ? { status: "failed", retryable: false, userPersisted: true }
    : { status: "failed", retryable: false };
}

function admitCurrentSource(admission: SendMessageAdmission): SendMessageAdmission {
  if (admission.kind === "rejected") return admission;
  return refuseChatScopeSend(admission.chat.id) === undefined ? admission : { kind: "rejected" };
}

function terminalFailureRefusal(
  terminal: FailedSendOutcome,
  persistence: UserPersistenceProof,
  canonicalTarget: boolean,
): SendMessageOutcome | undefined {
  if (terminal.scopeChanged === true) {
    return nonRetryableFailure(canonicalTarget || persistence === "persisted");
  }
  if (!canonicalTarget) return undefined;
  const undelivered = terminal.beforeDispatch === true && terminal.passing !== true;
  if (terminal.chatClosed === true || undelivered) return { status: "failed", suspend: true };
  return terminal.permanentFailure === true
    ? nonRetryableFailure(persistence === "persisted")
    : undefined;
}

function settledSendMessageOutcome(input: {
  readonly settled: SendAttemptOutcome;
  readonly terminal: SendAttemptOutcome;
  readonly persistence: UserPersistenceProof;
  readonly canonicalTarget: CanonicalVoiceSendTarget | undefined;
  readonly interrupted: boolean;
}): SendMessageOutcome {
  const { settled, terminal, persistence, canonicalTarget, interrupted } = input;
  if (settled.status === "cancelled") {
    const userPersisted = persistence === "persisted";
    return interrupted
      ? { status: "cancelled", userPersisted, interrupted: true }
      : { status: "cancelled", userPersisted };
  }
  if (settled.status === "failed" && terminal.status === "failed") {
    const refusal = terminalFailureRefusal(terminal, persistence, canonicalTarget !== undefined);
    if (refusal !== undefined) return refusal;
  }
  if (settled.status === "failed" && persistence === "persisted") {
    return { status: "in-progress" };
  }
  return settled.status === "completed" ? settled : { status: "failed" };
}

function canonicalReference(chatId: string, clientTurnId: string): string {
  return sha256Hex(canonicalDesktopChatTurnReferenceSeed(chatId, clientTurnId));
}

export function canonicalTurnReferenceForClient(
  chatId: string,
  clientTurnId: string,
): Promise<string> {
  return Promise.resolve(canonicalReference(chatId, clientTurnId));
}

function isExactCanonicalUserMessage(message: ChatMessage, canonicalTurnRef: string): boolean {
  return message.role === "user" && message.canonicalTurnRef === canonicalTurnRef;
}

function hasExactCanonicalUserMessage(
  messages: readonly ChatMessage[],
  canonicalTurnRef: string,
): boolean {
  return messages.some((message): boolean =>
    isExactCanonicalUserMessage(message, canonicalTurnRef),
  );
}

function exactCanonicalAssistant(
  messages: readonly ChatMessage[],
  canonicalTurnRef: string,
): ChatMessage | undefined {
  return messages.find(
    (message): boolean =>
      isCanonicalAssistant(message, canonicalTurnRef) && !isInterruptedAnswer(message),
  );
}

interface CanonicalReconciliationRead {
  readonly correlationId?: string;
  readonly chatId: string;
  readonly projectPath: string;
  readonly canonicalTurnRef: string;
  readonly signal: AbortSignal;
  readonly waitForTerminal: boolean;
  readonly current: () => boolean;
  /**
   * Told once, before any wait for the terminal state, that the chat holds the question. Also
   * when the person has left that chat or sent another question since.
   */
  readonly onHeld?: ((messages: readonly ChatMessage[]) => void) | undefined;
  /** Told before every further wait, with what the last read held. */
  readonly onPending?: ((payload: CanonicalTranscript) => void) | undefined;
}

type CanonicalTranscript = Awaited<ReturnType<typeof fetchChatMessages>>;

function noteHeldQuestion(
  input: CanonicalReconciliationRead,
  messages: readonly ChatMessage[],
): void {
  if (hasExactCanonicalUserMessage(messages, input.canonicalTurnRef)) input.onHeld?.(messages);
}

// A renewal may race the refusal of either the first read or a later poll.
async function readCanonicalTranscript(
  input: CanonicalReconciliationRead,
): Promise<Awaited<ReturnType<typeof fetchChatMessages>>> {
  const announced = appSessionAnnouncedAt();
  const read = (): Promise<Awaited<ReturnType<typeof fetchChatMessages>>> =>
    raceUiAbort(fetchChatMessages(input.chatId, input.projectPath, input.signal), input.signal);
  try {
    return await read();
  } catch (error) {
    if (
      !isBrowserSessionRequired(error) ||
      !input.current() ||
      appSessionAnnouncedAt() <= announced
    )
      throw error;
    return read();
  }
}

function reconciliationDelay(input: CanonicalReconciliationRead, polls: number): number {
  return input.onPending === undefined
    ? CANONICAL_VOICE_RECONCILE_INTERVAL_MS
    : Math.max(CANONICAL_VOICE_RECONCILE_INTERVAL_MS, restoredTurnPollDelayMs(polls));
}

/** A local cancellation or a lost stream can precede settlement of the accepted turn. */
async function canonicalReconciliationPayload(
  input: CanonicalReconciliationRead,
): Promise<Awaited<ReturnType<typeof fetchChatMessages>>> {
  let payload = await readCanonicalTranscript(input);
  noteHeldQuestion(input, payload.messages);
  let polls = 0;
  while (
    input.waitForTerminal &&
    input.current() &&
    payload.messages.some(
      (message) =>
        isExactCanonicalUserMessage(message, input.canonicalTurnRef) &&
        message.turnState === "pending",
    )
  ) {
    input.onPending?.(payload);
    try {
      polls += 1;
      const waited = await sleepUnlessAborted(reconciliationDelay(input, polls), input.signal);
      if (!waited || !input.current()) return payload;
      payload = await readCanonicalTranscript(input);
    } catch (error) {
      if (!input.signal.aborted && input.current())
        reportChatWorkFailure("Canonical chat reconciliation failed.", error, input.correlationId);
      // The last server observation remains authoritative when a bounded retry cannot settle.
      return payload;
    }
  }
  return payload;
}

function canonicalTurnPresentation(
  messages: readonly ChatMessage[],
  canonicalTurnRef: string,
  canonicalUser: FailedSendPresentation["canonicalUser"],
): readonly ChatMessage[] {
  const hasUser = hasExactCanonicalUserMessage(messages, canonicalTurnRef);
  const hasAssistant = messages.some((message) => isCanonicalAssistant(message, canonicalTurnRef));
  if (hasUser && hasAssistant) return messages;
  return messages.filter(
    (message): boolean =>
      message.canonicalTurnRef !== canonicalTurnRef ||
      (message.role === "user" &&
        (canonicalUser === "preserve" || message.turnState === "pending")),
  );
}

interface ReconciledTurn {
  readonly chatId: string;
  readonly canonicalTurnRef: string;
  readonly optimistic: ChatMessage;
  readonly presentation: FailedSendPresentation;
}

/** The chat as one canonical read of a turn shows it, with what is still only local kept. */
function reconciledTranscript(
  previous: SessionState,
  payload: CanonicalTranscript,
  turn: ReconciledTurn,
): SessionState {
  const { canonicalTurnRef, optimistic, presentation } = turn;
  const missing = !hasExactCanonicalUserMessage(payload.messages, canonicalTurnRef);
  return {
    ...previous,
    ...refreshedTranscript(previous, payload, turn.chatId, (messages) => [
      ...canonicalTurnPresentation(messages, canonicalTurnRef, presentation.canonicalUser),
      ...(missing && presentation.missingOptimistic === "preserve" ? [optimistic] : []),
      ...previous.messages.filter((message) =>
        stillLocal(message, optimistic.id, payload.messages),
      ),
    ]),
  };
}

/**
 * If the stream disconnects while the server is working, transcript reads are the only way
 * a person can see the next review. Keep the same card open until the exchanges change.
 */
function heldTurnFollower(
  canonicalTurnRef: string,
  correlationId: string | undefined,
  reported: Set<string>,
  show: (payload: CanonicalTranscript, status: SendStatus) => void,
): (payload: CanonicalTranscript) => void {
  let previousTranscript: string | undefined;
  return (payload): void => {
    const held = payload.messages.find((message) =>
      isExactCanonicalUserMessage(message, canonicalTurnRef),
    );
    if (held?.toolTranscript === undefined) return;
    // Each read returns fresh objects. A repeated transcript must leave an open card alone.
    const transcript = JSON.stringify(held.toolTranscript);
    if (transcript === previousTranscript) return;
    previousTranscript = transcript;
    show(payload, restoredToolTurnStatus(held));
    for (const exchange of held.toolTranscript.exchanges) {
      const id = pendingDecisionId(exchange);
      if (id === undefined || reported.has(id)) continue;
      reported.add(id);
      reportClientDiagnostic("Chat approval shown while following a lost stream.", {
        kind: "other",
        correlationId,
      });
    }
  };
}

interface FailedSendPresentation {
  readonly disconnected: boolean;
  readonly canonicalUser: "hide" | "preserve";
  readonly missingOptimistic: "hide" | "preserve";
  /** The send whose stream is gone, for what its recovery reports. */
  readonly correlationId?: string | undefined;
}

interface CanonicalTurnReconciliation {
  readonly persistence: UserPersistenceProof;
  readonly completedAssistantMessageId?: string;
  readonly pending?: boolean | undefined;
  readonly failedCanonicalTurn?: boolean | undefined;
  /** The saved turn could not be read because this browser has no session. */
  readonly sessionLost?: boolean;
}

/**
 * Whether an answer broke off with the browser's session. The dropped connection names no reason.
 * The session does: it is missing now, or this window received a new one after the answer began.
 */
function endedWithSession(
  settled: SendAttemptOutcome,
  reconciliation: CanonicalTurnReconciliation,
): boolean {
  if (settled.status !== "failed" || settled.connectionLostSince === undefined) return false;
  return (
    reconciliation.sessionLost === true || appSessionAnnouncedAt() > settled.connectionLostSince
  );
}

function committedAssistantId(result: CanonicalTurnReconciliation): string | undefined {
  return result.persistence === "persisted" ? result.completedAssistantMessageId : undefined;
}

interface SendAttemptSettlementRequest {
  readonly terminal: SendAttemptOutcome;
  readonly chat: Chat;
  readonly projectPath: string;
  readonly optimistic: ChatMessage;
  readonly clientTurnId: string;
  readonly signal: AbortSignal;
  readonly preserveUserOnMissing: boolean;
  readonly correlationId: string;
  readonly draftRevision: number | undefined;
  readonly stopOwner: PendingToolStopOwner;
  /** The chat holds the stopped question, possibly before the server has settled its turn. */
  readonly onStoppedTurnHeld: (messages: readonly ChatMessage[]) => void;
}

/** A Stop still waiting for its acknowledgement has not aborted the request yet. */
function stopRequested(owner: PendingToolStopOwner, signal: AbortSignal): boolean {
  return owner.attempt?.controller?.signal === signal;
}

function acceptedTurnInProgress(terminal: SendAttemptOutcome): boolean {
  return terminal.status === "failed" && terminal.canonicalTurnInProgress === true;
}

// Only an acknowledged Stop counts here. Leaving a conversation aborts the same signal.
function stoppedDuringRecovery(request: SendAttemptSettlementRequest): boolean {
  return request.signal.aborted && stopRequested(request.stopOwner, request.signal);
}

// Only a fresh send proves that no earlier attempt could own the same turn. That holds for a typed
// question and for a card button, which sends its own text and therefore has no draft revision.
// Retries with a caller-provided identity still require canonical reconciliation.
function stoppedUnsentTurn(request: SendAttemptSettlementRequest): boolean {
  return (
    !request.preserveUserOnMissing &&
    request.terminal.status !== "completed" &&
    request.terminal.beforeDispatch === true
  );
}

interface SettledSendAttempt {
  readonly pending?: boolean | undefined;
  readonly settled: SendAttemptOutcome;
  readonly persistence: UserPersistenceProof;
  readonly failedCanonicalTurn?: boolean | undefined;
}

interface SubmittedDraft {
  readonly chatId: string;
  readonly revision: number;
}

/** What the private draft held when a question was sent, for a chat that may be left since. */
interface SubmittedQuestion {
  readonly chatId: string;
  readonly navigation: number;
  readonly text: string;
  readonly editVersion: number;
  readonly rows: readonly ChatMessage[];
}

function visibleDraft(
  submitted: SubmittedDraft | undefined,
  chat: Chat | undefined,
  revision: number,
  stored: string,
): string {
  return submitted !== undefined && submitted.chatId === chat?.id && submitted.revision === revision
    ? ""
    : stored;
}

interface TranscriptRead {
  readonly controller: AbortController;
  reading: boolean;
  readonly chatId: string;
  readonly projectPath: string;
  readonly navigation: number;
  readonly turn:
    | {
        readonly kind: "completed";
        readonly correlationId?: string;
        readonly assistantId: string;
        readonly optimisticId?: string;
        readonly draftRevision?: number | undefined;
      }
    | {
        readonly kind: "uncertain";
        readonly correlationId: string;
        readonly attachments: SentAttachmentContext;
        readonly optimisticId: string;
        readonly reference: string;
        readonly draftRevision: number | undefined;
        readonly stopped: boolean;
      };
}

function ownsTurnPoll(
  controller: AbortController | null,
  read: TranscriptRead | undefined,
): boolean {
  if (controller !== null) return true;
  return read?.reading === true && read.turn.kind === "uncertain" && !read.turn.stopped;
}

function excludedTranscriptRows(turn: TranscriptRead["turn"], revision: number): string[] {
  if (turn.kind === "uncertain" && turn.draftRevision !== revision) return [];
  return turn.optimisticId === undefined ? [] : [turn.optimisticId];
}

function transcriptDecision(
  turn: TranscriptRead["turn"],
  messages: readonly ChatMessage[],
): "wait" | "confirmed" | "stopped" | "unanswered" {
  if (turn.kind === "completed") {
    return messages.some((row) => row.role === "assistant" && row.id === turn.assistantId)
      ? "confirmed"
      : "wait";
  }
  const user = messages.find((row) => isExactCanonicalUserMessage(row, turn.reference));
  if (user?.turnState === "pending") return "wait";
  if (
    user?.turnState === "completed" ||
    exactCanonicalAssistant(messages, turn.reference) !== undefined
  )
    return "confirmed";
  return turn.stopped && user !== undefined ? "stopped" : "unanswered";
}

function reconnectHasEnded(
  read: TranscriptRead,
  decision: ReturnType<typeof transcriptDecision>,
  status: SendStatus,
): boolean {
  return read.turn.kind === "uncertain" && decision !== "confirmed" && isInFlight(status);
}

interface TypedDraftRecovery extends SentAttachmentContext {
  readonly correlationId: string;
  readonly pending?: boolean | undefined;
  readonly confirmedAssistantId?: string | undefined;
  readonly failedCanonicalTurn?: boolean | undefined;
  readonly terminal: SendAttemptOutcome;
  readonly persistence: UserPersistenceProof;
  readonly chatId: string;
  readonly projectPath: string;
  readonly signal: AbortSignal;
  readonly draftRevision: number | undefined;
  readonly text: string;
}

/** The request a Stop ended can be refused before that Stop is acknowledged and aborts it. */
function stoppedTurn(input: TypedDraftRecovery): boolean {
  return input.terminal.status === "cancelled" || input.signal.aborted;
}

/** The turn was cancelled and the server holds it, so its text is in the conversation. */
function cancelledButHeld(input: TypedDraftRecovery): boolean {
  return stoppedTurn(input) && input.persistence === "persisted";
}

function needsTranscriptRecovery(input: TypedDraftRecovery, voice: boolean): boolean {
  return !voice && (input.pending === true || input.persistence === "unknown");
}

function markUnconfirmedQuestion(
  state: SessionState,
  chatId: string,
  optimisticId: string,
  reference: string,
): SessionState {
  if (state.activeChat?.id !== chatId) return state;
  return {
    ...state,
    messages: state.messages.map((row) =>
      row.id === optimisticId ? { ...row, canonicalTurnRef: reference } : row,
    ),
  };
}

function unconfirmedQuestion(row: ChatMessage): boolean {
  return (
    row.id.startsWith("local-") && row.canonicalTurnRef !== undefined && row.turnState !== "failed"
  );
}

function markDraftRestored(row: ChatMessage): ChatMessage {
  return unconfirmedQuestion(row) ? { ...row, turnState: "failed" } : row;
}

// Preserve a still-unconfirmed local question in its original position until a matching durable
// row exists or the draft controller has taken it back. Matching identical text would lose turns.
function retainUnconfirmedQuestions(
  messages: readonly ChatMessage[],
  previous: readonly ChatMessage[],
  chatId: string,
  excluded: ReadonlySet<string>,
): ChatMessage[] {
  const result = Array.from(messages);
  if (!previous.some(unconfirmedQuestion)) return result;
  const positions = new Map(messages.map((row, index) => [row.id, index]));
  const admitted = new Set(messages.map((row) => row.canonicalTurnRef));
  let next = result.length;
  for (const row of previous.toReversed()) {
    if (row.chatId !== chatId || excluded.has(row.id)) continue;
    if (unconfirmedQuestion(row) && !admitted.has(row.canonicalTurnRef)) {
      result.splice(next, 0, row);
    } else {
      const index = positions.get(row.id);
      if (index !== undefined) next = index;
    }
  }
  return result;
}

function previousUnconfirmedDraft(
  previous: readonly ChatMessage[],
  chatId: string,
  messages: readonly ChatMessage[],
): { readonly text: string; readonly rowIds: ReadonlySet<string> } {
  const admitted = new Set(messages.map((row) => row.canonicalTurnRef));
  const rows = previous.filter(
    (row) =>
      row.chatId === chatId && unconfirmedQuestion(row) && !admitted.has(row.canonicalTurnRef),
  );
  return {
    text: rows.map((row) => row.content).join("\n\n"),
    rowIds: new Set(rows.map((row) => row.id)),
  };
}

function retireRestoredQuestions(
  previous: SessionState,
  source: SubmittedDraft & { readonly rowIds: ReadonlySet<string> },
): SessionState {
  if (previous.activeChat?.id !== source.chatId) return previous;
  return {
    ...previous,
    messages: previous.messages.map((row) =>
      source.rowIds.has(row.id) ? markDraftRestored(row) : row,
    ),
  };
}

function stillLocal(
  row: ChatMessage,
  optimisticId: string,
  messages: readonly ChatMessage[],
): boolean {
  if (!row.id.startsWith("local-") || row.id === optimisticId) return false;
  const { canonicalTurnRef } = row;
  if (canonicalTurnRef === undefined) return true;
  return row.role === "assistant"
    ? !messages.some((message) => isCanonicalAssistant(message, canonicalTurnRef))
    : !hasExactCanonicalUserMessage(messages, canonicalTurnRef);
}

function isScopeChangeRefusal(terminal: SendAttemptOutcome): terminal is FailedSendOutcome {
  return (
    terminal.status === "failed" &&
    terminal.scopeChanged === true &&
    terminal.scopeChangeStatus === 409
  );
}

function isRecoverableFailedSend(input: TypedDraftRecovery): boolean {
  return (
    input.terminal.status === "failed" &&
    input.terminal.canonicalTurnInProgress !== true &&
    (input.persistence === "missing" || input.failedCanonicalTurn === true)
  );
}

/** Card actions carry only their typed choice and leave the composer's files staged. */
function attachmentsForSend(
  options: SendMessageOptions | undefined,
  pending: readonly PendingAttachment[],
): readonly PendingAttachment[] {
  if (options?.githubReviewPublication !== undefined || options?.withoutAttachments === true)
    return [];
  return options?.canonicalVoiceTarget?.attachments ?? pending;
}

// The chat whose own source change a typed send has to wait for; a spoken turn waits for none.
function chatAwaitingSources(
  chat: Chat | undefined,
  options: SendMessageOptions | undefined,
): Chat | undefined {
  if (chat === undefined || options?.canonicalVoiceTarget !== undefined) return undefined;
  return hasPendingSourceWrite(chat.id) ? chat : undefined;
}

function clearsComposerDraft(options: SendMessageOptions | undefined): boolean {
  return options?.text === undefined || options.clearDraftOnAdmission === true;
}

function failedSendPresentation(
  exactTurnInProgress: boolean,
  settled: SendAttemptOutcome,
  {
    preserveUserOnMissing,
    correlationId,
  }: Pick<SendAttemptSettlementRequest, "preserveUserOnMissing" | "correlationId">,
): FailedSendPresentation {
  const keepRetryableUser = settled.status === "cancelled" || preserveUserOnMissing;
  return {
    correlationId,
    disconnected: settled.status === "failed" && settled.connectionLostSince !== undefined,
    canonicalUser: exactTurnInProgress || keepRetryableUser ? "preserve" : "hide",
    missingOptimistic: !exactTurnInProgress && keepRetryableUser ? "preserve" : "hide",
  };
}

export interface UseChatSessionOptions {
  readonly autoCreate?: boolean;
  readonly loadMemoryAutonomyModeImpl?: typeof loadMemoryAutonomyMode;
}

type MemoryAutonomyModeLoader = typeof loadMemoryAutonomyMode;
const memoryAutonomyModeHydrations = new WeakMap<
  MemoryAutonomyModeLoader,
  ReturnType<MemoryAutonomyModeLoader>
>();

function sharedLoadMemoryAutonomyMode(
  loader: MemoryAutonomyModeLoader,
): ReturnType<MemoryAutonomyModeLoader> {
  const active = memoryAutonomyModeHydrations.get(loader);
  if (active !== undefined) return active;
  const started = loader();
  memoryAutonomyModeHydrations.set(loader, started);
  const clear = (): void => {
    if (memoryAutonomyModeHydrations.get(loader) === started) {
      memoryAutonomyModeHydrations.delete(loader);
    }
  };
  void started.then(clear, clear);
  return started;
}

function activeConversationMemoryScope(state: SessionState): string | undefined {
  return state.activeChat?.id;
}

function activeProjectIdentity(state: SessionState): string | undefined {
  return state.activeProject?.path;
}

function synchronizeRenderedIdentity(
  activeRef: { current: string | undefined },
  renderedRef: { current: string | undefined },
  next: string | undefined,
): void {
  const previous = renderedRef.current;
  if (previous === next) return;
  if (activeRef.current === previous || activeRef.current === next) activeRef.current = next;
  renderedRef.current = next;
}

async function readStoppedTurn(
  session: { readonly activeChat: Chat | undefined },
  stop: {
    readonly chatId: string;
    readonly canonicalTurnRef: string;
    readonly correlationId: string | undefined;
    readonly ownsTransport: boolean;
  },
): Promise<SettledStopTurn | "unconfirmed" | undefined> {
  const recovery = await loadChatTurnRecovery(stop.correlationId);
  const settled = await recovery?.readSettledStopTurn(
    session.activeChat,
    stop.chatId,
    stop.canonicalTurnRef,
    stop.correlationId,
  );
  // A send that still owns its transport is presented as stopped, as its transport is aborted. A
  // turn this window only restored has nothing to abort: without a saved end it was not stopped.
  return stop.ownsTransport && settled === "unconfirmed" ? undefined : settled;
}
function awaitsToolDecision(message: ChatMessage): boolean {
  return (
    message.toolTranscript?.exchanges.some((entry) => pendingDecisionId(entry) !== undefined) ===
    true
  );
}

function pendingDecisionId({
  approval,
  result,
}: NonNullable<ChatMessage["toolTranscript"]>["exchanges"][number]): string | undefined {
  return approval?.state === "pending" && result === undefined ? approval.approvalId : undefined;
}
function leasedTurnIdentity(
  chatId: string,
  clientTurnId: string | undefined,
  retain = true,
): {
  readonly chatId: string;
  readonly clientTurnId: string;
} | null {
  return clientTurnId === undefined || !retain ? null : { chatId, clientTurnId };
}
/** Canonical Voice keeps request-owned cancellation, including its grounded route. */
function pendingLeaseOptOut(retain: boolean): [] | [false] {
  return retain ? [] : [false];
}
interface PendingToolStopAttempt {
  readonly chatId: string;
  readonly controller: AbortController | null;
  readonly canonicalTurnRef?: string;
  pending: boolean;
}

interface PendingToolStopOwner {
  attempt?: PendingToolStopAttempt;
}

function matchesPendingToolStop(
  current: PendingToolStopAttempt | undefined,
  target: Omit<PendingToolStopAttempt, "pending">,
): boolean {
  return (
    current?.pending === true &&
    current.chatId === target.chatId &&
    current.canonicalTurnRef === target.canonicalTurnRef
  );
}

// A failed BFF read owns its request id. A local error inherits the send that started the work.
function reportChatWorkFailure(
  message:
    | "Chat stop notice failed."
    | "Chat pending turn cancellation failed."
    | "Chat history refresh after creation failed."
    | "Canonical chat reconciliation failed."
    | "Chat background work failed.",
  error: unknown,
  correlationId: string | undefined,
): void {
  reportClientDiagnostic(message, {
    kind: "other",
    correlationId: correlationIdOf(error) ?? correlationId ?? newClientCorrelationId(),
    errorKind: bffRequestErrorKind(error),
    errorEvidence: clientErrorEvidence(error),
  });
}

function launchChatWork(work: Promise<void>, correlationId?: string): void {
  work.catch((error: unknown) => {
    reportChatWorkFailure("Chat background work failed.", error, correlationId);
  });
}
interface PendingStopInput {
  readonly awaitingDecision: boolean;
  readonly live: { readonly chatId: string; readonly clientTurnId: string } | null;
  readonly uncertain: { readonly chatId: string; readonly canonicalTurnRef: string } | null;
  readonly saved: ChatMessage | undefined;
  readonly activeChatId: string | undefined;
}
/**
 * The turn whose retained server worker Stop must acknowledge. Only a turn visibly waiting for the
 * human's decision, a Stop that could not be confirmed, or a restored review qualifies; every other
 * in-flight send stops by aborting its transport.
 */
function pendingStopTarget(
  input: PendingStopInput,
): { readonly chatId: string; readonly reference: Promise<string> } | undefined {
  const { live, uncertain, saved } = input;
  if (input.awaitingDecision && live !== null)
    return {
      chatId: live.chatId,
      reference: canonicalTurnReferenceForClient(live.chatId, live.clientTurnId),
    };
  // The turn saved as waiting is the one waiting now; an unconfirmed target may name an earlier one.
  if (saved?.canonicalTurnRef !== undefined)
    return { chatId: saved.chatId, reference: Promise.resolve(saved.canonicalTurnRef) };
  if (uncertain !== null && uncertain.chatId === input.activeChatId)
    return { chatId: uncertain.chatId, reference: Promise.resolve(uncertain.canonicalTurnRef) };
  return undefined;
}
/** Tells the server to stop a leased turn the browser has already detached from. */
async function noticeServerOfStop(
  chatId: string,
  clientTurnId: string,
  correlationId: string | undefined,
): Promise<void> {
  try {
    const canonicalTurnRef = await canonicalTurnReferenceForClient(chatId, clientTurnId);
    await cancelDesktopChatTurn({ chatId, canonicalTurnRef });
  } catch (error) {
    reportChatWorkFailure("Chat stop notice failed.", error, correlationId);
  }
}
function restoredToolTurnStatus(message: ChatMessage): SendStatus {
  if (message.turnState === "pending")
    return awaitsToolDecision(message) ? "awaiting-decision" : "contacting";
  return message.turnState ?? "contacting";
}
type ChatToolEvents = typeof import("@/lib/chat-tool-events");

// The transport and its validator load on first use. Prime the same modules before opening
// the turn's lease so Stop can settle locally even if an import never answers. An error
// from the actual request still needs canonical reconciliation.
async function prepareStream(
  signal: AbortSignal,
  correlationId: string,
): Promise<ChatToolEvents | undefined> {
  const [tools, stream, wire] = await Promise.all([
    loadChatModule(
      "chat-tool-events",
      "Chat tool events could not be loaded.",
      import("@/lib/chat-tool-events"),
      correlationId,
      signal,
    ),
    loadChatModule(
      "desktop-chat-stream",
      "Chat stream could not be loaded.",
      import("@/lib/desktop-chat-stream"),
      correlationId,
      signal,
    ),
    loadChatModule(
      "desktop-chat-stream-wire",
      "Chat stream validator could not be loaded.",
      import("@oscharko-dev/keiko-contracts/runtime/desktop-chat-stream-wire"),
      correlationId,
      signal,
    ),
  ]);
  return stream === undefined || wire === undefined ? undefined : tools;
}

function applyStreamToolEvent(
  previous: SessionState,
  messageId: string,
  optimisticId: string,
  project: (message: ChatMessage) => ChatMessage,
): SessionState {
  return {
    ...previous,
    messages: previous.messages.map((message) =>
      message.id === optimisticId || message.id === messageId ? project(message) : message,
    ),
  };
}

/** Reads the rows before the first loaded one; absent when the open conversation starts there. */
function useEarlierMessages(
  { activeChat: chat, earlierMessages: from }: SessionState,
  stateRef: RefObject<SessionState>,
  setState: Dispatch<SetStateAction<SessionState>>,
  reportError: Dispatch<SetStateAction<ChatError | undefined>>,
): UseChatSessionResult["loadEarlierMessages"] {
  const failure = useRef<ChatError | undefined>(undefined);
  const read = useCallback(
    async (beforeInsert?: () => void): Promise<void> => {
      if (from === undefined || chat === undefined) return;
      const current = (): boolean => stateRef.current.earlierMessages === from;
      // Asking again takes back what the last failed attempt reported, and nothing else.
      const reported = failure.current;
      failure.current = undefined;
      if (reported !== undefined) reportError((shown) => (shown === reported ? undefined : shown));
      try {
        const page = await fetchChatMessages(
          chat.id,
          chat.projectPath,
          undefined,
          undefined,
          from.cursor,
        );
        if (!current()) return;
        beforeInsert?.();
        setState((previous) => sessionWithEarlierPage(previous, from, page));
      } catch (error_) {
        if (!current()) return;
        failure.current = errorMessage(error_);
        reportError(failure.current);
      }
    },
    [chat, from, reportError, setState, stateRef],
  );
  return from !== undefined && from.chatId === chat?.id ? read : undefined;
}

export function useChatSession(options: UseChatSessionOptions = {}): UseChatSessionResult {
  // 0.3.0 release audit — the pre-send attachment notices are user-facing text and were hardcoded
  // English. `documentContext` is not a component and cannot call a hook, so the session hook
  // resolves the translator once and passes it down. Outside an I18nProvider this falls back to the
  // shipped English catalog rather than throwing, which keeps the pure-function tests provider-free.
  const t = useTranslate();
  const uiLanguage = useLocale();
  const autoCreate = options.autoCreate ?? true;
  const loadMemoryAutonomyModeImpl = options.loadMemoryAutonomyModeImpl ?? loadMemoryAutonomyMode;
  const [state, setState] = useState<SessionState>(INITIAL_STATE);
  const groundingScopeTransition = useChatScopeTransition(state.activeChat);
  const markdownSkill = useChatMarkdownSkill(state.activeChat?.id);
  const sessionStateRef = useRef<SessionState>(state);
  sessionStateRef.current = state;
  const [streamingAssistantMessage, setStreamingAssistantMessage] = useState<
    ChatMessage | undefined
  >();
  const [modelServiceRetrying, setModelServiceRetrying] = useState(false);
  const [searchingAgain, setSearchingAgain] = useState(false);
  const [modelProgress, setModelProgress] = useState<ChatModelProgressView | undefined>(undefined);
  const draftRevisionRef = useRef(0);
  // The revision that last set each chat's text here. Unlike the one above, it survives a visit
  // to another chat, and tells the same words typed again from the submitted ones.
  const chatDraftRevisionsRef = useRef(new Map<string | undefined, number>());
  const restoredDraftRef = useRef<
    (SubmittedDraft & { readonly rowIds: ReadonlySet<string> }) | undefined
  >(undefined);
  const onDraftReplaced = useCallback((): void => {
    draftRevisionRef.current += 1;
  }, []);
  const draftChatId = state.activeChat?.id;
  const chatDraft = useChatDraft(draftChatId, onDraftReplaced);
  const {
    text: storedDraft,
    setText: setDraftState,
    noteText: noteDraftState,
    releaseJoin: releaseDraftJoin,
    controller: draftController,
  } = chatDraft;
  // Hide the submitted revision immediately, but leave the private draft intact until the
  // server confirms admission. A new edit or a remote replacement always wins.
  const [submittedDraft, setSubmittedDraft] = useState<SubmittedDraft>();
  const draftState = visibleDraft(
    submittedDraft,
    state.activeChat,
    draftRevisionRef.current,
    storedDraft,
  );
  const writeDraft = useCallback(
    (write: typeof setDraftState, value: string, editing: boolean): number => {
      const replacesSubmitted =
        editing && draftController.entry(draftChatId ?? "").holds.has(draftRevisionRef.current);
      const revision = ++draftRevisionRef.current;
      chatDraftRevisionsRef.current.set(draftChatId, revision);
      write(value, replacesSubmitted);
      releaseDraftJoin();
      return revision;
    },
    [draftChatId, draftController, releaseDraftJoin],
  );
  const setDraft = useCallback(
    (value: string, editing = true): number => writeDraft(setDraftState, value, editing),
    [setDraftState, writeDraft],
  );
  // A turn may still take exactly this revision back, so an older saved draft that is read late
  // stays apart from it. Any later edit ends that.
  const setClaimedDraft = useCallback(
    (chatId: string, value: string): number => {
      const revision = setDraft(value, false);
      draftController.holdJoin(chatId, revision);
      return revision;
    },
    [draftController, setDraft],
  );
  const noteDraft = useCallback(
    (value: string): number => writeDraft(noteDraftState, value, true),
    [noteDraftState, writeDraft],
  );
  const [loading, setLoading] = useState(true);
  // Issue #152 — lifecycle is the source of truth; `sending` is derived.
  const [sendStatus, setSendStatus] = useState<SendStatus>("idle");
  const [regeneratingMessageId, setRegeneratingMessageId] = useState<string | undefined>();
  const sending = isInFlight(sendStatus);
  // Mirror sendStatus in a ref so concurrent sendMessage calls observe the
  // current value synchronously without waiting for the next render — this is
  // the idempotency guard for AC#2.
  const sendStatusRef = useRef<SendStatus>("idle");
  // Issue #152 — single AbortController for the active send (grounded OR
  // ungrounded). cancelSend hits this and falls through to the per-path
  // cancellation paths (grounded uses the controller as signal; ungrounded
  // adds signal support to sendDesktopChat in this issue).
  const sendControllerRef = useRef<AbortController | null>(null);
  const stoppedToolTurnRef = useRef<string | undefined>(undefined);
  const pendingToolStopOwnerRef = useRef<PendingToolStopOwner>({});
  const unconfirmedStopSignalRef = useRef<AbortSignal | null>(null);
  const unconfirmedStopTargetRef = useRef<{
    readonly chatId: string;
    readonly canonicalTurnRef: string;
  } | null>(null);
  const sendCanonicalIdentityRef = useRef<{
    readonly chatId: string;
    readonly clientTurnId: string;
  } | null>(null);
  const sendControllerOwnerRef = useRef<SendControllerOwner | null>(null);
  // Set only by the deliberate Voice interrupt, and read once by the attempt that owns this exact
  // signal. It is the proof of intent that makes the resulting cancellation terminal for the queue;
  // any other abort (chat switch, unmount, replacement) leaves it untouched and stays retryable.
  const interruptedSendSignalRef = useRef<AbortSignal | null>(null);
  const sendSlotWaitersRef = useRef<Set<() => void>>(new Set());
  // Unlike sendControllerRef this remains bound to a cancelled attempt until that attempt settles.
  // A replacement writes a new signal synchronously, preventing late callbacks from the old attempt
  // from changing the replacement's status or clearing its controller.
  // The stream and every recovery read of this send share one record of the cards already shown.
  const shownReviewsRef = useRef(new Set<string>());
  const latestSendSignalRef = useRef<AbortSignal | null>(null);
  const reconciliationControllersRef = useRef(
    new Map<AbortController, ReturnType<typeof setTimeout>>(),
  );
  const sendMessageRef = useRef<SendMessage | null>(null);
  const canonicalVoiceQueueRef = canonicalVoicePageOutbox.queueRef;
  const canonicalVoiceQueueOwnerRef = useRef(Symbol("canonical-voice-page-outbox-owner"));
  const canonicalVoiceQueueControllerRef = useRef(new AbortController());
  const canonicalVoiceProjectionRef = canonicalVoicePageOutbox.projectionRef;
  const canonicalVoiceProjectionBytesRef = canonicalVoicePageOutbox.projectionBytesRef;
  const canonicalVoiceDeliveriesRef = canonicalVoicePageOutbox.deliveriesRef;
  const canonicalVoiceSettledRef = canonicalVoicePageOutbox.settledRef;
  const drainCanonicalVoiceQueueRef = useRef<() => void>(() => undefined);
  const [canonicalVoiceOutboxStatus, setCanonicalVoiceOutboxStatus] = useState(
    canonicalVoicePageOutbox.status,
  );
  const [reportedError, setReportedError] = useState<ChatError>();
  const error = useChatError(reportedError);
  const [sessionNotice, setSessionNotice] = useState<string | typeof VOICE_ATTACHMENTS_OMITTED>();
  const notice = sessionNoticeText(sessionNotice, uiLanguage);
  const [attachmentWarning, setAttachmentWarning] = useState<AttachmentWarning>();
  // Issue #185 — most recent grounded answer for the active chat. Cleared when the active
  // chat changes (see openChat) so a stale answer never overhangs into another conversation.
  const [latestGrounded, setLatestGrounded] = useState<GroundedAnswerWire | undefined>();
  const [latestMemory, setLatestMemory] = useState<ConversationMemoryResultWire | undefined>();
  const renderedChatIdentity = activeConversationMemoryScope(state);
  const renderedProjectIdentity = activeProjectIdentity(state);
  const {
    memoryEnabled,
    setMemoryEnabled,
    memoryBudgetTokens,
    setMemoryBudgetTokens,
    memoryMode,
    setMemoryMode,
  } = useConversationMemorySettings(renderedChatIdentity);
  // Hydrate the server-persisted autonomy mode so chat/voice requests use the user's actual
  // selection even if no autonomy-settings surface is opened. The settings authority mode is
  // process-wide, so simultaneously mounting many windows shares the same in-flight request; a
  // failure leaves the safe "governed-assist" default untouched.
  useEffect(() => {
    let active = true;
    const revisionAtHydrationStart = currentConversationMemoryModeRevision();
    void sharedLoadMemoryAutonomyMode(loadMemoryAutonomyModeImpl)
      .then((policy) => {
        // A newer selection (this hydration in another mounted session, or a change made through
        // MemoriaVivaWindow) already landed while this request was in flight — applying the stale
        // response now would overwrite it, so skip.
        if (active && currentConversationMemoryModeRevision() === revisionAtHydrationStart) {
          setMemoryMode(policy.requestedMode);
        }
      })
      .catch(() => {
        // Fail closed to the existing default; MemoriaVivaWindow surfaces a visible error if the
        // user opens that window, this background hydration stays silent toward chat/voice by
        // design (a top-level session error would misrepresent an unrelated settings hiccup as a
        // chat failure, and keiko-ui has no client-side diagnostic sink to route through instead
        // of console.*, which product code must not call directly).
      });
    return (): void => {
      active = false;
    };
  }, [loadMemoryAutonomyModeImpl, setMemoryMode]);
  const mountedRef = useRef(true);
  const activeChatIdRef = useRef<string | undefined>(renderedChatIdentity);
  const acknowledgedChatRef = useRef<Chat | undefined>(undefined);
  const renderedActiveChatIdRef = useRef(renderedChatIdentity);
  synchronizeRenderedIdentity(activeChatIdRef, renderedActiveChatIdRef, renderedChatIdentity);
  // GEN-DUP-SEMANTIC-016 — two named predicates for the two repeated stale-landing guards so the
  // intent reads at the call site. `activeChatIdRef.current` is read at CALL time (not captured),
  // preserving the existing ref-based guard behaviour exactly.
  const isStillActiveChat = (id: string): boolean => activeChatIdRef.current === id;
  const isSupersededOrAborted = (id: string, signal: AbortSignal): boolean =>
    signal.aborted || activeChatIdRef.current !== id;
  const activeProjectPathRef = useRef<string | undefined>(renderedProjectIdentity);
  const navigationOwnerRef = useRef<ChatNavigationOwner>({ generation: 0, release: undefined });
  // The project the navigation in flight is heading for; a removal of that project supersedes it.
  const navTargetRef = useRef<string | undefined>(undefined);
  const beginNavigationInto = (projectPath: string): (() => boolean) => {
    navTargetRef.current = projectPath;
    return beginChatNavigation(navigationOwnerRef, mountedRef);
  };
  const renderedProjectPathRef = useRef(renderedProjectIdentity);
  synchronizeRenderedIdentity(
    activeProjectPathRef,
    renderedProjectPathRef,
    renderedProjectIdentity,
  );
  const runSummarySyncingRef = useRef<Set<string>>(new Set());
  // GEN-PERF-CHAT-011 — a per-hook AbortController for the run-summary pollers, aborted on unmount
  // so the poll loop stops at its fetch/sleep edges instead of running out its remaining attempts.
  // Re-created in the mount effect (below) so a StrictMode mount→unmount→remount cycle gets a fresh,
  // un-aborted controller rather than reusing the one aborted by the simulated unmount.
  const runSummaryControllerRef = useRef<AbortController>(new AbortController());
  // GEN-PERF-CHAT-011 — syncKeys whose poll cycle finished without a terminal patch. A completed
  // non-terminal cycle parks here so an unrelated state.messages change does not re-arm the same
  // never-settling run over and over. Cleared per key when a genuinely new run message id appears.
  const runSummaryParkedRef = useRef<Set<string>>(new Set());
  const pendingChoicesRef = useRef(new Map<string, PendingModelChoice>());
  // COMP-5 — synchronous read of the current model list inside setSelectedModel
  // (which is intentionally `useCallback(..., [])`) without recreating the callback.
  const modelsRef = useRef<readonly ModelCapability[]>(state.models);
  modelsRef.current = state.models;
  // Issue #147 — pending-attachment state. Cleared after a successful send (AC #3).
  const [pendingAttachments, setPendingAttachments] = useState<readonly PendingAttachment[]>([]);
  // The files of the turn on its way: its question shows them, so the composer does not.
  const [submittedAttachments, setSubmittedAttachments] = useState(NO_ATTACHMENTS);
  const composerAttachments = useMemo(
    () => pendingAttachments.filter((attachment) => !submittedAttachments.includes(attachment)),
    [pendingAttachments, submittedAttachments],
  );
  const composerAttachmentsRef = useRef(composerAttachments);
  composerAttachmentsRef.current = composerAttachments;
  // GEN-PERF-MEMORY-001 — live mirror of pendingAttachments so the unmount cleanup can revoke any
  // outstanding object-URL previews without re-subscribing the mount effect to attachment changes.
  const pendingAttachmentsRef = useRef<readonly PendingAttachment[]>([]);
  pendingAttachmentsRef.current = pendingAttachments;
  useChatDraftUnloadGuard(chatDraft.controller, pendingAttachments.length);
  const prepareDraftClose = useCallback(async (): Promise<boolean> => {
    const saved = await chatDraft.controller.prepareClose();
    if (pendingAttachmentsRef.current.length > 0) {
      setReportedError(DRAFT_ATTACHMENTS_UNSAVED_ERROR);
      return false;
    }
    return saved;
  }, [chatDraft.controller]);
  const isDraftCloseReady = useCallback(
    (): boolean => !chatDraft.controller.hasUnsaved() && pendingAttachmentsRef.current.length === 0,
    [chatDraft.controller],
  );
  const draftPersistence = useMemo(
    () => ({
      ...chatDraft.persistence,
      prepareClose: prepareDraftClose,
      isCloseReady: isDraftCloseReady,
    }),
    [chatDraft.persistence, prepareDraftClose, isDraftCloseReady],
  );
  // Issue #148 — documents that contributed extracted context to the most recent send. Drives
  // the post-send disclosure note (which docs were included + whether any was truncated).
  const [lastSentDocuments, setLastSentDocuments] = useState<readonly SentDocumentDisclosure[]>([]);

  // addPendingAttachment validates MIME type, model capability, and byte limit before
  // adding the attachment to state. Returns ok:false + reason on rejection (AC #1/#2).
  // Never throws — rejections are surfaced as a typed result so callers can render a
  // role="alert" message (AC #2 / Part 2 implementation).
  const addPendingAttachment = useCallback(
    async (
      file: File,
      id: string = crypto.randomUUID(),
    ): Promise<{ ok: true } | { ok: false; reason: AttachmentRejectionReason }> => {
      const selectedModelCapability = state.models.find((m) => m.id === state.selectedModel);
      const validation = validatePendingAttachment(file, selectedModelCapability);
      if (!validation.ok) return validation;
      const prepared = await preparePendingAttachment(file, validation.kind, state.activeChat);
      if (!prepared.ok) return prepared;
      const attachment: PendingAttachment = {
        id,
        kind: validation.kind,
        name: file.name,
        mimeType: attachmentMimeOf(file),
        sizeBytes: file.size,
        previewUrl: prepared.previewUrl,
        ...(validation.kind === "document" ? { file } : {}),
        ...prepared.upload,
      };
      // Known before the next render, so a file taken away at once is still found and released.
      pendingAttachmentsRef.current = [...pendingAttachmentsRef.current, attachment];
      setPendingAttachments((previous) => [...previous, attachment]);
      return { ok: true };
    },
    [state.activeChat, state.models, state.selectedModel],
  );

  // AC #3: remove a single pending attachment by id.
  // GEN-PERF-MEMORY-001 — revoke the removed attachment's object-URL preview so no blob is retained.
  const removePendingAttachment = useCallback((id: string) => {
    const removed = pendingAttachmentsRef.current.find((attachment) => attachment.id === id);
    if (removed !== undefined) {
      revokeAttachmentPreview(removed);
      void deletePendingImage(removed).catch(() => {
        setReportedError(ATTACHMENT_CLEANUP_DEFERRED_ERROR);
      });
    }
    setPendingAttachments((previous) => previous.filter((attachment) => attachment.id !== id));
    // Acting on a file answers what was said about it, so it goes (design-system/messages.html).
    setAttachmentWarning(undefined);
  }, []);

  // Clears all pending attachments (exposed on the session API for surfaces that discard the whole
  // staging area). GEN-PERF-MEMORY-001 — revoke every removed attachment's object-URL preview.
  const clearPendingAttachments = useCallback(() => {
    const removed = pendingAttachmentsRef.current;
    for (const attachment of removed) {
      revokeAttachmentPreview(attachment);
      void deletePendingImage(attachment).catch(() => {
        setReportedError(ATTACHMENT_CLEANUP_DEFERRED_ERROR);
      });
    }
    setPendingAttachments((previous) => (previous.length === 0 ? previous : []));
  }, []);

  // A removed repository took its chat and that chat's staged images with it on the server, so the
  // composer only forgets them and revokes their previews; a delete would find nothing (#4667).
  const discardPendingAttachmentsLocally = useCallback(() => {
    for (const attachment of pendingAttachmentsRef.current) revokeAttachmentPreview(attachment);
    setPendingAttachments((previous) => (previous.length === 0 ? previous : []));
  }, []);

  // #2843 — releases exactly the attachments a settled send consumed, rather than clearing the whole
  // staging area. The composer stays editable during a send (uiux-fix F041) and a queued canonical
  // Voice turn can settle turns later still, so anything staged AFTER the consumed set must survive
  // to be sent by its own turn. GEN-PERF-MEMORY-001 — revoke the released previews.
  const releasePendingAttachments = useCallback((ids: readonly string[]): void => {
    if (ids.length === 0) return;
    const consumed = new Set(ids);
    const removed = pendingAttachmentsRef.current.filter((attachment) =>
      consumed.has(attachment.id),
    );
    for (const attachment of removed) {
      revokeAttachmentPreview(attachment);
      void deletePendingImage(attachment).catch(() => {
        setReportedError(ATTACHMENT_CLEANUP_DEFERRED_ERROR);
      });
    }
    setPendingAttachments((previous) => {
      const retained = previous.filter((attachment) => !consumed.has(attachment.id));
      if (retained.length === previous.length) return previous;
      return retained;
    });
  }, []);

  // Text drafts remain private and keyed by chat. Transient attachments never cross chats, and
  // neither does the note that names what the newest answer read (Issue #148).
  const resetComposerForConversationSwitch = useCallback((): void => {
    setLastSentDocuments([]);
    restoredDraftRef.current = undefined;
    setSubmittedDraft(undefined);
    setAttachmentWarning(undefined);
    // Leaving ends the wait for a transcript that could still confirm the sent text.
    const read = transcriptRead.current;
    if (read !== undefined) draftController.releaseJoin(read.chatId);
    clearPendingAttachments();
  }, [clearPendingAttachments, draftController]);

  // Extract only files from this turn's attachment snapshot. Read failures get the reader's
  // path-safe notice. A missing reader prevents dispatch so the same files can be retried.
  const buildDocumentContext = useCallback(
    async (
      staged: readonly PendingAttachment[],
      signal: AbortSignal,
      correlationId: string | undefined,
      chatId: string,
    ): Promise<readonly ConversationDocumentContextWire[] | undefined> => {
      const documents = staged.filter(
        (attachment): attachment is PendingAttachment & PendingDocument =>
          attachment.kind === "document" && attachment.file !== undefined,
      );
      if (documents.length === 0) return [];
      const reader = await loadChatModule(
        "chat-document-context",
        "Chat document reader unavailable.",
        import("./documentContext"),
        correlationId,
        signal,
      );
      if (reader === undefined || signal.aborted) return undefined;
      // The deadline belongs to loading the code. Files and the attachment reader can take longer.
      const extracted = await reader.extractDocumentContext(documents, t, signal);
      const notices = extracted.failures;
      // A cancelled send reads no further file and reports no notice for the one it stopped.
      if (notices.length > 0 && !signal.aborted && activeChatIdRef.current === chatId) {
        setAttachmentWarning({ kind: "text", text: notices.join(" ") });
      }
      return extracted.entries;
    },
    [t],
  );

  const buildAttachmentDescriptors = useCallback(
    (staged: readonly PendingAttachment[]): readonly ConversationAttachmentDescriptorWire[] =>
      staged.map((attachment) => ({
        id: attachment.id,
        kind: attachment.kind,
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
        ...(attachment.attachmentRef === undefined
          ? {}
          : { attachmentRef: attachment.attachmentRef }),
        ...(attachment.sha256 === undefined ? {} : { sha256: attachment.sha256 }),
      })),
    [],
  );

  const clearLatestMemory = useCallback(() => {
    setLatestMemory(undefined);
  }, []);

  // `surface` declares where the turn originated so a capture made during a spoken turn is attributed
  // to Voice in the Memory Journal (Issue #2550). Realtime Voice answers every settled final through
  // this same canonical chat pipeline, so the server cannot infer the origin — only the caller knows.
  // Omitted for typed sends, which keeps the request byte-identical to the pre-#2550 shape.
  const buildMemoryRequest = useCallback(
    (
      chat: Chat,
      project: { readonly path: string },
      surface?: ConversationMemoryCaptureSurfaceWire,
    ): ConversationMemoryRequestWire => ({
      // While the interface hides MemoriaViva (#4846) no turn asks for memory: a person could
      // neither see it working nor switch it off.
      enabled: memoryEnabled && isMemoryInterfaceOffered(),
      budgetTokens: memoryBudgetTokens,
      mode: memoryMode,
      ...(surface === undefined ? {} : { surface }),
      context: {
        userId: DEFAULT_CONVERSATION_MEMORY_USER_ID,
        workspaceId: project.path,
        projectId: project.path,
        conversationId: chat.id,
      },
    }),
    [memoryBudgetTokens, memoryEnabled, memoryMode],
  );

  const forgetMemoryAction = useCallback(
    async (memoryId: string): Promise<LiveCodingSessionMemoryHold | undefined> => {
      const forgotten = await forgetMemory(memoryId as MemoryId);
      setLatestMemory((previous) =>
        previous === undefined
          ? previous
          : {
              ...previous,
              actions: previous.actions.filter(
                (action) => !(action.kind === "forget" && action.memoryId === memoryId),
              ),
            },
      );
      return forgotten.liveCodingSessionKeeps;
    },
    [],
  );

  const transcriptRead = useRef<TranscriptRead | undefined>(undefined);
  // Single update site so the ref + state never drift. The ref is the source
  // for concurrent-call gating; the state is the source for renders.
  const updateSendStatus = useCallback((next: SendStatus) => {
    if (next === "queued") {
      setSessionNotice((current) => (current === VOICE_ATTACHMENTS_OMITTED ? undefined : current));
      transcriptRead.current?.controller.abort();
      transcriptRead.current = undefined;
    }
    const wasInFlight = isInFlight(sendStatusRef.current);
    sendStatusRef.current = next;
    setSendStatus(next);
    // A retry notice belongs to the request that saw it; no later request inherits it.
    if (!isInFlight(next)) {
      setModelServiceRetrying(false);
      setSearchingAgain(false);
      setModelProgress(undefined);
    }
    if (!wasInFlight || isInFlight(next)) return;
    for (const release of sendSlotWaitersRef.current) release();
    sendSlotWaitersRef.current.clear();
  }, []);

  // The turn ended elsewhere: a Stop that could not be confirmed has nothing left to report.
  const clearUnconfirmedStop = useCallback((): void => {
    const stale = t("chat.pendingCancellation.unconfirmed");
    setReportedError((current) => (current === stale ? undefined : current));
  }, [t]);
  const publishRestoredToolTurn = useCallback(
    (message: ChatMessage, persisted?: readonly ChatMessage[]): void => {
      if (activeChatIdRef.current !== message.chatId || sendControllerRef.current !== null) return;
      const owner = restoredPendingToolTurn(sessionStateRef.current.messages, message.chatId);
      if (owner?.canonicalTurnRef !== message.canonicalTurnRef) return;
      setState((previous) => ({
        ...previous,
        messages:
          persisted === undefined
            ? previous.messages.map((entry) => (entry.id === message.id ? message : entry))
            : replaceCanonicalTurnMessages(
                previous.messages,
                [message.id],
                persisted.filter(
                  (entry) =>
                    entry.chatId === message.chatId &&
                    entry.canonicalTurnRef === message.canonicalTurnRef,
                ),
              ),
      }));
      if (
        message.turnState === "pending" &&
        stoppedToolTurnRef.current === message.canonicalTurnRef
      )
        return;
      if (message.turnState !== "pending") clearUnconfirmedStop();
      updateSendStatus(restoredToolTurnStatus(message));
    },
    [updateSendStatus, clearUnconfirmedStop],
  );
  useEffect(() => {
    // A Stop presented in another visit of this Chat must not hide a turn that is still waiting.
    stoppedToolTurnRef.current = undefined;
    if (sendControllerRef.current === null) updateSendStatus("idle");
  }, [state.activeChat?.id, updateSendStatus]);
  const onObservationAbandoned = useCallback((): void => {
    setReportedError(t("chat.pendingObservation.unknown"));
  }, [t]);
  useRestoredToolTurn(
    state.activeChat,
    state.messages,
    ownsTurnPoll(sendControllerRef.current, transcriptRead.current),
    publishRestoredToolTurn,
    onObservationAbandoned,
  );

  const waitForCanonicalVoiceSendSlot = useCallback((signal: AbortSignal): Promise<void> => {
    if (signal.aborted) return Promise.reject(new DOMException("cancelled", "AbortError"));
    if (!isInFlight(sendStatusRef.current)) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const cleanup = (): void => {
        sendSlotWaitersRef.current.delete(release);
        signal.removeEventListener("abort", onAbort);
      };
      const release = (): void => {
        cleanup();
        resolve();
      };
      const onAbort = (): void => {
        cleanup();
        reject(new DOMException("cancelled", "AbortError"));
      };
      sendSlotWaitersRef.current.add(release);
      signal.addEventListener("abort", onAbort, { once: true });
      // Close the check/register race: a terminal update between the first check and registration
      // already fired its waiter set, so observe the ref once more after registration.
      if (!isInFlight(sendStatusRef.current)) release();
    });
  }, []);
  const waitForCanonicalVoiceSendSlotRef = useRef(waitForCanonicalVoiceSendSlot);
  waitForCanonicalVoiceSendSlotRef.current = waitForCanonicalVoiceSendSlot;

  const updateOwnedSendStatus = useCallback(
    (signal: AbortSignal, next: SendStatus): void => {
      if (latestSendSignalRef.current === signal)
        updateSendStatus(
          unconfirmedStopSignalRef.current === signal && next === "cancelled"
            ? "awaiting-decision"
            : next,
        );
    },
    [updateSendStatus],
  );

  const ownsAttempt = useCallback(
    (chatId: string, signal: AbortSignal): boolean =>
      mountedRef.current &&
      activeChatIdRef.current === chatId &&
      latestSendSignalRef.current === signal,
    [],
  );
  const reconcileCanonicalUserPersistence = useCallback(
    async (
      chatId: string,
      projectPath: string,
      optimistic: ChatMessage,
      clientTurnId: string,
      presentation: FailedSendPresentation,
      signal: AbortSignal,
      onHeld: (messages: readonly ChatMessage[]) => void,
    ): Promise<CanonicalTurnReconciliation> => {
      const controller = new AbortController();
      const checkedAt = appSessionAnnouncedAt();
      const timer = setTimeout(() => {
        controller.abort();
      }, CANONICAL_USER_RECONCILIATION_TIMEOUT_MS);
      reconciliationControllersRef.current.set(controller, timer);
      try {
        const canonicalTurnRef = await canonicalTurnReferenceForClient(chatId, clientTurnId);
        const turn = { chatId, canonicalTurnRef, optimistic, presentation };
        const followHeldTurn = heldTurnFollower(
          canonicalTurnRef,
          presentation.correlationId,
          shownReviewsRef.current,
          (pending, status) => {
            setState((previous) => reconciledTranscript(previous, pending, turn));
            updateOwnedSendStatus(signal, status);
          },
        );
        const payload = await canonicalReconciliationPayload({
          chatId,
          projectPath,
          canonicalTurnRef,
          signal:
            presentation.disconnected && !signal.aborted
              ? AbortSignal.any([controller.signal, signal])
              : controller.signal,
          waitForTerminal: signal.aborted || presentation.disconnected,
          onHeld,
          onPending: (pending) => {
            if (!presentation.disconnected || signal.aborted) return;
            // Each transcript GET has its own deadline. Once this exact turn
            // is pending, the first-read deadline must not cut off the answer.
            clearTimeout(timer);
            setReportedError(undefined);
            if (ownsAttempt(chatId, signal)) followHeldTurn(pending);
          },
          current: () => ownsAttempt(chatId, signal),
        });
        const persistence = hasExactCanonicalUserMessage(payload.messages, canonicalTurnRef)
          ? "persisted"
          : "missing";
        const assistant = exactCanonicalAssistant(payload.messages, canonicalTurnRef);
        const exactUser = payload.messages.find((message) =>
          isExactCanonicalUserMessage(message, canonicalTurnRef),
        );
        const failedCanonicalTurn =
          assistant === undefined &&
          (exactUser?.turnState === "failed" || exactUser?.turnState === "cancelled");
        if (ownsAttempt(chatId, signal)) {
          setState((previous) => reconciledTranscript(previous, payload, turn));
        }
        return {
          persistence,
          failedCanonicalTurn,
          pending: exactUser?.turnState === "pending",
          ...(assistant === undefined ? {} : { completedAssistantMessageId: assistant.id }),
        };
      } catch (error) {
        // A failed reconciliation cannot prove that the request was rejected. Keep the reviewed user
        // text visible and report an uncertain outcome; silently removing it would lose a final voice
        // transcript that the server may already have persisted.
        if (ownsAttempt(chatId, signal)) {
          setState((previous) =>
            previous.messages.some((message) => message.id === optimistic.id)
              ? previous
              : { ...previous, messages: [...previous.messages, optimistic] },
          );
        }
        return {
          persistence: "unknown",
          sessionLost: isBrowserSessionRequired(error),
          pending: isBrowserSessionRequired(error) && appSessionAnnouncedAt() > checkedAt,
        };
      } finally {
        clearTimeout(timer);
        reconciliationControllersRef.current.delete(controller);
      }
    },
    [ownsAttempt, updateOwnedSendStatus],
  );

  const syncRunSummaryMessage = useCallback(
    async (chat: Chat, projectPath: string, message: ChatMessage, syncKey: string) => {
      try {
        const patched = await sharedRunSummaryPatch(
          chat,
          projectPath,
          message,
          runSummaryControllerRef.current?.signal,
        );
        if (patched === undefined) {
          // GEN-PERF-CHAT-011 — the cycle finished without a terminal patch (exhausted attempts or
          // aborted). Park this syncKey so an unrelated state.messages change does not immediately
          // re-arm the same never-settling run. A genuinely new run message clears its own key
          // below (its syncKey — message.id:runId — differs), so fresh runs still poll.
          if (mountedRef.current) runSummaryParkedRef.current.add(syncKey);
          return;
        }
        if (!mountedRef.current || activeChatIdRef.current !== chat.id) return;
        // Not isStillActiveChat: this reads the setState updater's `previous` snapshot, not the
        // activeChatIdRef, so the predicate does not apply here.
        setState((previous) =>
          previous.activeChat?.id !== chat.id
            ? previous
            : {
                ...previous,
                messages: previous.messages.map((existing) =>
                  existing.id === patched.messageId ? patched.message : existing,
                ),
              },
        );
      } finally {
        runSummarySyncingRef.current.delete(syncKey);
      }
    },
    [],
  );

  // The window's first read is repeated once a refused session is back.
  const [bootAttempt, setBootAttempt] = useState(0);
  const noteBootRefusal = useAskAgainOnSessionReturn(() => {
    // A chat or project the person opened since is never overridden; an attempt that failed is not
    // a choice, and leaves the window without its models and projects.
    if (activeChatIdRef.current === undefined && activeProjectPathRef.current === undefined)
      setBootAttempt((attempt) => attempt + 1);
  });

  useEffect(() => {
    let cancelled = false;
    const current = beginChatNavigation(navigationOwnerRef, mountedRef);
    async function run(): Promise<void> {
      setLoading(true);
      setReportedError(undefined);
      try {
        const patch = await sharedBootstrapSession(autoCreate);
        if (!cancelled) {
          if (!current()) reportSupersededChatNavigation(patch.catalogCorrelationId);
          setState((previous) => {
            if (!current())
              return hydrateSupersededBootstrap(previous, patch, activeChatIdRef.current);
            const next = { ...previous, ...patch };
            return next.activeChat === undefined
              ? next
              : {
                  ...next,
                  messages: mergeCanonicalVoiceProjections(
                    next.messages,
                    next.activeChat.id,
                    canonicalVoiceProjectionRef.current,
                  ),
                };
          });
        }
      } catch (error_) {
        if (!cancelled) {
          if (!(error_ instanceof Error && refusedCreations.has(error_))) noteBootRefusal(error_);
          if (current()) setReportedError(errorMessage(error_));
          else reportSupersededChatNavigation();
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    void run();
    return (): void => {
      cancelled = true;
    };
  }, [autoCreate, bootAttempt, canonicalVoiceProjectionRef, noteBootRefusal]);

  useEffect(() => {
    let catalogError: ChatError;
    return subscribeGatewayModelRefresh((result): void => {
      if (result.kind === "pending") {
        setReportedError(undefined);
        setState((previous) => clearSessionModelsForPendingRefresh(previous));
        return;
      }
      if (result.kind === "startup-observation-unavailable") {
        setState((previous) => ({ ...previous, startupReadinessPending: false }));
        return;
      }
      if (result.kind === "failure") {
        catalogError = result.message;
        setReportedError(result.message);
        setState((previous) => ({
          ...previous,
          modelCatalogStatus: "failed",
          startupReadinessPending: false,
        }));
        return;
      }
      const recoveredError = catalogError;
      catalogError = undefined;
      setReportedError((previous) => (previous === recoveredError ? undefined : previous));
      setState((previous) => refreshSessionModels(previous, result));
    });
  }, []);

  useEffect(() => {
    if (state.startupReadinessPending !== true) return;
    return joinStartupModelSettlement();
  }, [state.startupReadinessPending]);

  useEffect(() => {
    return subscribeChatMutations((mutation) => {
      if (mutation.type === "upsert") {
        if (mutation.chat.id === activeChatIdRef.current)
          acknowledgedChatRef.current = mutation.chat;
        // Each window receives only saved metadata. Keep its own in-flight picker
        // visible locally and roll back to the latest acknowledgement on failure.
        const pending = pendingChoicesRef.current.get(mutation.chat.id);
        const chat =
          pending === undefined
            ? mutation.chat
            : { ...mutation.chat, selectedModel: pending.selectedModel };
        if (
          pending !== undefined &&
          pending.saved.chat.selectedModel !== mutation.chat.selectedModel
        )
          pending.saved = confirmedModelChoice(mutation.chat);
        setState((previous) => applyChatUpsert(previous, chat));
        return;
      }
      if (activeChatIdRef.current === mutation.chatId) activeChatIdRef.current = undefined;
      chatDraft.controller.forget(mutation.chatId);
      setState((previous) => ({
        ...previous,
        chats: removeChatFromList(previous.chats, mutation.chatId),
        activeChat: previous.activeChat?.id === mutation.chatId ? undefined : previous.activeChat,
        messages: previous.activeChat?.id === mutation.chatId ? [] : previous.messages,
      }));
    });
  }, [chatDraft.controller]);
  // cancelSend and openProject are defined further down; the removed-project sync reaches them
  // through these refs.
  const cancelSendRef = useRef<() => void>(() => undefined);
  const openProjectRef = useRef<(project: ProjectWithAvailability) => Promise<void>>(() =>
    Promise.resolve(),
  );
  const removedProjectRefs = useMemo(
    () => ({
      navigationOwner: navigationOwnerRef,
      navigationTargetProject: navTargetRef,
      activeChatId: activeChatIdRef,
      renderedChatId: renderedActiveChatIdRef,
      activeProjectPath: activeProjectPathRef,
      sendOwner: sendControllerOwnerRef,
      sessionState: sessionStateRef,
      discardAttachmentsLocally: discardPendingAttachmentsLocally,
      cancelSend: cancelSendRef,
    }),
    [discardPendingAttachmentsLocally],
  );
  useRemovedProjectSync(setState, removedProjectRefs, openProjectRef);

  useEffect(() => {
    const reconciliationControllers = reconciliationControllersRef.current;
    const navigationOwner = navigationOwnerRef.current;
    mountedRef.current = true;
    // GEN-PERF-CHAT-011 — install a fresh controller for this mount so a StrictMode remount (which
    // re-runs this effect after the cleanup aborted the previous one) polls with a live signal.
    if (runSummaryControllerRef.current.signal.aborted) {
      runSummaryControllerRef.current = new AbortController();
    }
    if (canonicalVoiceQueueControllerRef.current.signal.aborted) {
      canonicalVoiceQueueControllerRef.current = new AbortController();
    }
    return (): void => {
      mountedRef.current = false;
      invalidateChatNavigation(navigationOwner);
      sendStatusRef.current = "cancelled";
      sendControllerRef.current?.abort();
      sendControllerRef.current = null;
      sendControllerOwnerRef.current = null;
      latestSendSignalRef.current = null;
      transcriptRead.current?.controller.abort();
      for (const [controller, timer] of reconciliationControllers) {
        clearTimeout(timer);
        controller.abort();
      }
      reconciliationControllers.clear();
      canonicalVoiceQueueControllerRef.current.abort();
      // Accepted Voice finals and their optimistic projections belong to the page-lifecycle outbox,
      // not this component instance. The next ChatSession attachment resumes the same identities;
      // only the in-flight HTTP wait owned by this unmounting hook is cancelled here.
      // GEN-PERF-CHAT-011 — abort the run-summary pollers so their loops stop at the next fetch/
      // sleep edge instead of running out their remaining (up to 120) attempts after unmount.
      runSummaryControllerRef.current.abort();
      // GEN-PERF-MEMORY-001 — revoke any outstanding object-URL previews so no blob leaks when the
      // hook unmounts with pending image attachments still queued.
      for (const attachment of pendingAttachmentsRef.current) revokeAttachmentPreview(attachment);
    };
  }, []);

  useEffect(() => {
    const chat = state.activeChat;
    const project = state.activeProject;
    if (chat === undefined || project === undefined) return;

    for (const message of state.messages) {
      if (!isPendingRunSummaryMessage(message)) continue;
      const runId = message.runId;
      if (runId === undefined) continue;
      const syncKey = `${message.id}:${runId}`;
      if (runSummarySyncingRef.current.has(syncKey)) continue;
      // GEN-PERF-CHAT-011 — do not re-arm a poll cycle that already completed without settling.
      if (runSummaryParkedRef.current.has(syncKey)) continue;
      runSummarySyncingRef.current.add(syncKey);
      launchChatWork(syncRunSummaryMessage(chat, project.path, message, syncKey));
    }
  }, [state.activeChat, state.activeProject, state.messages, syncRunSummaryMessage]);

  // A pick no Chat was open for, or made while one is being created: the next created Chat reports
  // it. Any other is saved with its Chat.
  const [picked, setPicked] = useState<{ readonly modelId: string }>();
  const pickedRef = useRef(picked);
  pickedRef.current = picked;
  // The navigation of the latest creation still pending. It answers false once the person moved on.
  const creationRef = useRef<() => boolean>(undefined);
  // The pick made while a creation was pending, until one of the creations has settled it.
  const pickedForCreationRef = useRef<{ readonly modelId: string }>(undefined);
  // `confirmed` is what a failed save brings back.
  const saveModelChoice = useCallback((confirmed: SavedModelChoice, id: string): void => {
    const { chat } = confirmed;
    const pending = pendingChoicesRef.current;
    const choice: PendingModelChoice = {
      selectedModel: id,
      saved: pending.get(chat.id)?.saved ?? confirmed,
    };
    pending.set(chat.id, choice);
    void persistModelChoice(chat.id, id)
      .then((result) => {
        if (pending.get(chat.id) === choice) pending.delete(chat.id);
        notifyChatUpsert(result.chat);
      })
      .catch((error_): void => {
        if (pending.get(chat.id) !== choice) return;
        pending.delete(chat.id);
        if (activeChatIdRef.current === chat.id) setReportedError(errorMessage(error_));
        setState((previous) => restoreSavedModel(previous, choice.saved));
      });
  }, []);
  const selectModelIn = useCallback(
    (session: SessionState, id: string): void => {
      setReportedError(undefined);
      // While a Chat is being created, the one still shown is not the one the person picks for.
      const forNewChat = creationRef.current?.() === true;
      const chat = forNewChat ? undefined : session.activeChat;
      setState((previous) => {
        const next = sessionWithPickedModel(previous, id);
        if (forNewChat) return next;
        return {
          ...next,
          activeChat:
            previous.activeChat === undefined
              ? previous.activeChat
              : { ...previous.activeChat, selectedModel: id },
          chats: previous.chats.map((chat) =>
            previous.activeChat?.id === chat.id ? { ...chat, selectedModel: id } : chat,
          ),
        };
      });
      // COMP-5: drop pending attachments the newly selected model can no longer
      // accept so an image chip queued under an image-capable model doesn't persist
      // after switching to a text-only model (the "blocked" invariant).
      setPendingAttachments((previous) => {
        const kept = previous.filter((a) => isAttachmentSupported(a, id, modelsRef.current));
        if (kept.length === previous.length) return previous;
        // GEN-PERF-MEMORY-001 — revoke the object-URL preview of every dropped attachment.
        const keptIds = new Set(kept.map((a) => a.id));
        for (const attachment of previous) {
          if (!keptIds.has(attachment.id)) revokeAttachmentPreview(attachment);
        }
        return kept;
      });
      if (chat === undefined) {
        const pick = { modelId: id };
        if (forNewChat) pickedForCreationRef.current = pick;
        return setPicked(pick);
      }
      // A held choice is remembered as well: a failed save must bring it back, not elect another.
      const before = rememberedSessionSelection(session);
      saveModelChoice({ chat, selectedModel: before.id, elected: before.elected }, id);
    },
    [saveModelChoice],
  );
  const setSelectedModel = useCallback(
    (id: string): void => selectModelIn(sessionStateRef.current, id),
    [selectModelIn],
  );

  const selectedSessionModelId = currentSessionModelId(state);
  const heldReason = heldSelectionReason(state);
  const selectionUnavailable = heldReason !== undefined;
  useSessionSelectionEvidence(state);
  const refuseHeldSelection = useCallback((): void => {
    setReportedError(heldSelectionError(heldReason));
    reportSessionSelection(sessionStateRef.current, "refused");
  }, [heldReason]);

  const { elected: rememberedModelElected } = rememberedSessionSelection(state);
  const creationModelId = newChatModelId(state);
  const creationModelChoice = useMemo(
    (): ChatCreationModelChoice =>
      currentChatCreationModelChoice(
        selectedSessionModelId,
        rememberedModelElected,
        creationModelId,
        state.models,
        picked?.modelId,
      ),
    [selectedSessionModelId, rememberedModelElected, creationModelId, state.models, picked],
  );
  const creationModelMissing = newChatModelMissing(state);
  const openCreatedChat = useCallback(
    (
      created: Awaited<ReturnType<typeof createDesktopChat>>,
      preservedSelection: boolean,
      pickedBefore: typeof picked,
    ): void => {
      activeChatIdRef.current = created.chat.id;
      activeProjectPathRef.current = created.project.path;
      const adopt = (previous: SessionState): SessionState =>
        sessionAfterChatCreate(previous, created, preservedSelection);
      setState(adopt);
      // The person picked while the chat was being created: that pick is saved with it, as any
      // pick with an open chat is.
      const latePick = pickedRef.current === pickedBefore ? undefined : pickedRef.current;
      setPicked(undefined);
      if (latePick !== undefined) selectModelIn(adopt(sessionStateRef.current), latePick.modelId);
    },
    [selectModelIn],
  );
  // What was picked while the chat was being created, when that creation does not open its chat:
  // it goes to the chat created behind the person's back, or else to the one still open.
  const settleLatePick = useCallback(
    (current: () => boolean, created?: Chat): void => {
      const latePick = pickedRef.current;
      if (latePick === undefined || latePick !== pickedForCreationRef.current) return;
      // A later creation is still on its way: the pick is for its chat.
      if (creationRef.current !== undefined) return;
      const session = sessionStateRef.current;
      const open = current() ? session.activeChat : undefined;
      // No chat can take it: it stays the person's pick for the next creation.
      if (created === undefined && open === undefined && current()) return;
      setPicked(undefined);
      if (created !== undefined) saveModelChoice(confirmedModelChoice(created), latePick.modelId);
      else if (open !== undefined)
        selectModelIn({ ...session, selectedModel: open.selectedModel }, latePick.modelId);
    },
    [saveModelChoice, selectModelIn],
  );
  const creationAllowed = useCallback(
    (originalModelChoice: ChatCreationModelChoice | undefined): boolean => {
      if (originalModelChoice === undefined && creationModelMissing) {
        if (heldReason === "unready") refuseHeldSelection();
        else setReportedError(NO_CONVERSATION_MODEL_ERROR);
        return false;
      }
      // A window can carry a choice from before the latest readiness check. Keep its explicit
      // intent for retry and never submit it while the gateway says that its check failed. A model
      // that only waits for activation has no verdict, so its chat opens.
      if (
        originalModelChoice?.kind === "explicit" &&
        failedConversationCheck(state.catalogCapabilities, originalModelChoice.modelId)
      ) {
        setReportedError(heldSelectionError("unready"));
        reportSessionSelection(sessionStateRef.current, "refused");
        return false;
      }
      return true;
    },
    [creationModelMissing, heldReason, refuseHeldSelection, state.catalogCapabilities],
  );
  const openNewChat = useCallback(
    async (
      projectOverride?: ProjectWithAvailability,
      title?: string,
      creationRequestId?: string,
      originalModelChoice?: ChatCreationModelChoice,
    ): Promise<Chat | undefined> => {
      // A pending refresh clears the picker. Keep its loading state or read error until it settles.
      if (originalModelChoice === undefined && state.modelCatalogStatus !== "ready")
        return undefined;
      const current = beginChatNavigation(navigationOwnerRef, mountedRef);
      if (!creationAllowed(originalModelChoice)) return undefined;
      const choice = originalModelChoice ?? creationModelChoice;
      const pickedBefore = pickedRef.current;
      const preservedSelection = choice.kind === "explicit";
      setReportedError(undefined);
      setSessionNotice(undefined);
      setStreamingAssistantMessage(undefined);
      // 0.3.0 release audit — a new conversation is a different conversation: whatever was staged
      // for the previous one must not be carried into it.
      resetComposerForConversationSwitch();
      const settleCreation = (): void => {
        if (creationRef.current === current) creationRef.current = undefined;
      };
      creationRef.current = current;
      try {
        // A named project is the person's choice and the server refuses it honestly when its folder
        // is gone. The remembered active project is only a default: once its folder was deleted or
        // moved, sending it dead-ends every New chat (PATH_NOT_FOUND), so the server picks an
        // available folder instead, exactly as the automatic first chat does.
        const targetPath = projectOverride?.path ?? availableProjectPath(state.activeProject);
        const created = await createDesktopChat(
          createChatInput(choice, title, targetPath, creationRequestId),
        );
        if (pickedRef.current === pickedBefore) setPicked(undefined);
        const complete = await completeCreatedHistory(created, sessionStateRef.current.chats);
        settleCreation();
        if (complete.removed === true) {
          showWithoutRemovedChat(current, setState, complete);
          settleLatePick(current);
          return undefined;
        }
        notifyChatUpsert(complete.chat);
        if (!current()) {
          reportSupersededChatNavigation();
          settleLatePick(current, complete.chat);
          return complete.chat;
        }
        openCreatedChat(complete, preservedSelection, pickedBefore);
        return complete.chat;
      } catch (error_) {
        settleCreation();
        settleLatePick(current);
        if (current()) setReportedError(errorMessage(error_));
        else reportSupersededChatNavigation();
        return undefined;
      }
    },
    [
      resetComposerForConversationSwitch,
      creationAllowed,
      creationModelChoice,
      state.modelCatalogStatus,
      openCreatedChat,
      settleLatePick,
      state.activeProject,
    ],
  );

  const openProject = useCallback(
    async (project: ProjectWithAvailability): Promise<void> => {
      setReportedError(undefined);
      setSessionNotice(undefined);
      setStreamingAssistantMessage(undefined);
      // 0.3.0 release audit — a project switch changes the active conversation, so the one
      // app-wide composer must not carry the previous project's draft or staged files into it.
      resetComposerForConversationSwitch();
      activeProjectPathRef.current = project.path;
      setState((previous) => ({ ...previous, activeProject: project }));
      const ownsNavigation = beginNavigationInto(project.path);
      const current = (): boolean =>
        ownsNavigation() && activeProjectPathRef.current === project.path;
      const load = startSharedChatListLoad(project.path);
      const catalog = trackProjectChatCatalog(project.path, load, navigationOwnerRef.current);
      try {
        const sorted = sortChats((await load.promise).chats);
        if (!current()) return reportSupersededChatNavigation(load.correlationId);
        const latest = pickResumableChat(sorted);
        if (latest === undefined) {
          if (autoCreate) {
            await openNewChat(project);
          } else {
            activeChatIdRef.current = undefined;
            const chats = catalog.reconcile(sorted);
            setState((previous) => sessionForEmptyProject(previous, project, chats));
            clearLatestChatContext(setLatestGrounded, setLatestMemory);
          }
          return;
        }
        const messagePayload = await sharedFetchChatMessages(latest.id, project.path);
        if (!current()) return reportSupersededChatNavigation(load.correlationId);
        const chats = catalog.reconcile(sorted);
        const active = chats.find((chat) => chat.id === latest.id && chat.status !== "closed");
        activeChatIdRef.current = active?.id;
        setState((previous) =>
          sessionAfterProjectMessages(
            previous,
            project,
            chats,
            active,
            messagePayload,
            canonicalVoiceProjectionRef.current,
          ),
        );
        setLatestMemory(undefined);
      } catch (error_) {
        if (!current()) return reportSupersededChatNavigation(load.correlationId);
        setReportedError(errorMessage(error_));
      } finally {
        catalog.close();
      }
    },
    [autoCreate, canonicalVoiceProjectionRef, openNewChat, resetComposerForConversationSwitch],
  );

  const openChat = useCallback(
    async (chat: Chat): Promise<void> => {
      const ownsNavigation = beginNavigationInto(chat.projectPath);
      const current = (): boolean => ownsNavigation() && isStillActiveChat(chat.id);
      if (
        chatSelectionIsCurrent(
          chat,
          activeChatIdRef.current,
          state.activeChat?.id,
          activeProjectPathRef.current,
        )
      )
        return;
      setReportedError(undefined);
      setSessionNotice(undefined);
      setStreamingAssistantMessage(undefined);
      // Issue #152 — opening a different chat must abort any in-flight send so
      // a late response from the prior chat never lands here.
      if (sendControllerOwnerRef.current?.kind !== "canonical-voice") {
        sendControllerRef.current?.abort();
        sendControllerRef.current = null;
        sendControllerOwnerRef.current = null;
      }
      activeChatIdRef.current = chat.id;
      // Issue #185 — clear any prior grounded answer so the new chat doesn't render stale
      // citations from a previous conversation's last grounded turn.
      setLatestGrounded(undefined);
      setLatestMemory(undefined);
      // 0.3.0 release audit — neither the draft nor the staged attachments may bleed across chats.
      resetComposerForConversationSwitch();
      try {
        const messagePayload = await sharedFetchChatMessages(chat.id, chat.projectPath);
        if (!current()) return reportSupersededChatNavigation();
        setState((previous) =>
          sessionAfterOpenedChat(
            previous,
            chat,
            messagePayload,
            canonicalVoiceProjectionRef.current,
          ),
        );
      } catch (error_) {
        if (!current()) return reportSupersededChatNavigation();
        setReportedError(errorMessage(error_));
      }
    },
    [canonicalVoiceProjectionRef, resetComposerForConversationSwitch, state.activeChat?.id],
  );

  const addProject = useCallback(
    async (path: string): Promise<ProjectWithAvailability | undefined> => {
      const trimmed = path.trim();
      if (trimmed.length === 0) return undefined;
      setReportedError(undefined);
      setSessionNotice(undefined);
      try {
        const created = await createProject({
          path: trimmed,
          selectionIntent: "explicit-folder-selection",
        });
        const projectPayload = await fetchProjects();
        setState((previous) => ({ ...previous, projects: Array.from(projectPayload.projects) }));
        await openProject(created.project);
        if (state.modelCatalogStatus === "ready" && pickChatModelId(state.models) === undefined)
          setReportedError(NO_CONVERSATION_MODEL_ERROR);
        setSessionNotice(projectResponseWarningMessage(created));
        return created.project;
      } catch (error_) {
        setReportedError(errorMessage(error_));
        return undefined;
      }
    },
    [openProject, state.modelCatalogStatus, state.models],
  );

  // Removes an optimistic message whose content did not reach the assistant stream.
  const removeTempMessage = useCallback((id: string): void => {
    setStreamingAssistantMessage((current) => (current?.id === id ? undefined : current));
    setState((previous) => ({
      ...previous,
      messages: previous.messages.filter((m) => m.id !== id),
    }));
  }, []);

  const finishInterruptedStream = useCallback(
    (draft: StreamingAssistantDraft, state: "failed" | "cancelled"): void => {
      const { message, content, canonicalTurnRef, optimisticId } = draft;
      setStreamingAssistantMessage((current) => (current?.id === message.id ? undefined : current));
      if (content === "" || canonicalTurnRef === undefined) return;
      const partial = { ...message, content, canonicalTurnRef, turnState: state };
      setState((previous) =>
        previous.activeChat?.id === message.chatId
          ? {
              ...previous,
              messages: insertInterruptedAnswer(previous.messages, partial, optimisticId),
            }
          : previous,
      );
    },
    [],
  );

  // Builds the StreamHandlers for a streaming request. Extracted to keep
  // streamUngrounded within the 50-line function limit.
  const buildStreamHandlers = useCallback(
    (
      draft: StreamingAssistantDraft,
      signal: AbortSignal,
      resolve: (outcome: SendAttemptOutcome) => void,
      context: StreamFailureContext,
      tools: ChatToolEvents,
    ): import("@/lib/api").StreamHandlers => {
      const {
        message: { id: tempAssistantId, chatId },
        optimisticId,
      } = draft;
      const beforeTurn = acknowledgedChatRef.current;
      let statusFlippedToStreaming = false;
      setModelServiceRetrying(false);
      setSearchingAgain(false);
      setModelProgress(undefined);
      // GEN-PERF-CHAT-007 — commit at most one snapshot of the received text per frame.
      // An interrupted stream can keep the same text even when the frame has yet to run.
      let paintedChars = 0;
      let rafHandle: number | null = null;
      const canRaf = typeof requestAnimationFrame === "function";
      const flush = (): void => {
        rafHandle = null;
        const { content } = draft;
        if (content.length === paintedChars) return;
        paintedChars = content.length;
        setStreamingAssistantMessage((current) =>
          current?.id === tempAssistantId ? { ...current, content } : current,
        );
      };
      const cancelFlush = (): void => {
        if (rafHandle !== null && typeof cancelAnimationFrame === "function") {
          cancelAnimationFrame(rafHandle);
        }
        rafHandle = null;
      };
      return {
        onStarted: (correlationId): void => {
          context.kind = "sse-error";
          context.correlationId = correlationId;
        },
        onConnectionWaiting: (waiting): void => {
          updateOwnedSendStatus(signal, waiting ? "waiting-for-connection" : "contacting");
        },
        onModelStatus: (modelStatus): void => {
          if (isSupersededOrAborted(chatId, signal)) return;
          setModelServiceRetrying(modelStatus === "retrying");
        },
        onModelProgress: (progress): void => {
          if (isSupersededOrAborted(chatId, signal)) return;
          setModelProgress(progress);
        },
        onWriteApproval: (event): void => {
          if (isSupersededOrAborted(chatId, signal) || event.approval.chatId !== chatId) return;
          shownReviewsRef.current.add(event.approval.approvalId);
          setState((previous) =>
            applyStreamToolEvent(previous, event.messageId, optimisticId, (message) =>
              tools.applyChatWriteApproval(message, event),
            ),
          );
          updateOwnedSendStatus(
            signal,
            event.approval.state === "pending" ? "awaiting-decision" : "contacting",
          );
        },
        onToolExchange: (event): void => {
          if (isSupersededOrAborted(chatId, signal)) return;
          setState((previous) =>
            applyStreamToolEvent(previous, event.messageId, optimisticId, (message) =>
              tools.applyChatToolExchange(message, event),
            ),
          );
        },
        onReadConsent: ({ messageId, grant }): void => {
          if (isSupersededOrAborted(chatId, signal) || grant.chatId !== chatId) return;
          setState((previous) =>
            applyStreamToolEvent(previous, messageId, optimisticId, (message) =>
              tools.applyChatReadConsent(message, { messageId, grant }),
            ),
          );
        },
        onToken: (text: string): void => {
          if (isSupersededOrAborted(chatId, signal)) return;
          if (!statusFlippedToStreaming) {
            updateOwnedSendStatus(signal, "streaming");
            statusFlippedToStreaming = true;
          }
          draft.content += text;
          if (!canRaf) {
            flush();
            return;
          }
          rafHandle ??= requestAnimationFrame(flush);
        },
        onDone: (payload: SseDonePayload): void => {
          notifyCompletedChatMemoryChanges(payload.memory);
          cancelFlush();
          flush();
          if (isSupersededOrAborted(chatId, signal)) {
            finishInterruptedStream(draft, "cancelled");
            resolve({ status: "cancelled" });
            return;
          }
          setStreamingAssistantMessage((current) =>
            current?.id === tempAssistantId ? undefined : current,
          );
          setState((previous) => ({
            ...previous,
            messages: replaceCanonicalTurnMessages(
              previous.messages,
              [optimisticId, tempAssistantId],
              payload.messages,
            ),
          }));
          notifyTurnChat(payload.chat, beforeTurn, acknowledgedChatRef.current);
          if (payload.memory !== undefined) setLatestMemory(payload.memory);
          const outcome = completedSendOutcome(payload);
          if (outcome.status === "failed") setReportedError(EMPTY_MODEL_RESPONSE_USER_MESSAGE);
          resolve(outcome);
        },
        onError: ({ code, message, correlationId }: SseErrorPayload): void => {
          cancelFlush();
          if (isSupersededOrAborted(chatId, signal)) {
            finishInterruptedStream(draft, "cancelled");
            resolve({ status: "cancelled" });
            return;
          }
          if (code === "CHAT_TURN_IN_PROGRESS") {
            removeTempMessage(tempAssistantId);
            resolve({ status: "failed", canonicalTurnInProgress: true });
            return;
          }
          // RB-6 / ADR-0173 D5 — the stream error event carries the same correlation id as every
          // other diagnostic for this request; keep it on the ApiError instead of dropping it, so
          // formatUserError can surface it as a copyable support id.
          const apiError = serverApiError(code, message, 0);
          if (correlationId !== undefined) apiError.correlationId = correlationId;
          retainStreamFailure(apiError, { ...context, kind: "sse-error" });
          setReportedError(errorMessage(apiError));
          finishInterruptedStream(draft, "failed");
          resolve({ status: "failed", correlationId });
        },
        onCancelled: (): void => {
          cancelFlush();
          finishInterruptedStream(draft, "cancelled");
          resolve({ status: "cancelled" });
        },
      };
    },
    [finishInterruptedStream, removeTempMessage, updateOwnedSendStatus],
  );

  // The live assistant becomes a completed response on done or an interrupted
  // answer when the stream stops after publishing text. The canonical read replaces it.
  const streamUngrounded = useCallback(
    (request: UngroundedSendRequest): Promise<SendAttemptOutcome> => {
      const { chat, optimisticId, signal, clientTurnId } = request;
      const draft = streamingAssistantDraft(chat.id, optimisticId);
      setStreamingAssistantMessage(draft.message);
      const requestBody = { ...desktopChatInputForUngrounded(request), uiLanguage };
      return new Promise<SendAttemptOutcome>((resolve, reject) => {
        const context: StreamFailureContext = {
          kind: "other",
          correlationId: request.correlationId,
          openedAt: performance.now(),
        };
        Promise.all([
          prepareStream(signal, context.correlationId),
          canonicalTurnReferenceForClient(chat.id, clientTurnId),
        ])
          .then(([tools, canonicalTurnRef]) => {
            draft.canonicalTurnRef = canonicalTurnRef;
            if (isSupersededOrAborted(chat.id, signal)) {
              removeTempMessage(draft.message.id);
              resolve(cancelledBeforeDispatch(context.correlationId));
              return;
            }
            if (tools === undefined) {
              removeTempMessage(draft.message.id);
              setReportedError(errorMessage(undefined));
              resolve(undispatchedFailure(context.correlationId));
              return;
            }
            const handlers = buildStreamHandlers(draft, signal, resolve, context, tools);
            sendCanonicalIdentityRef.current = leasedTurnIdentity(
              chat.id,
              clientTurnId,
              request.retainPendingApproval,
            );
            return sendDesktopChatStream(requestBody, signal, handlers, context.correlationId);
          })
          .catch((error_: unknown): void => {
            const state =
              signal.aborted || (error_ instanceof DOMException && error_.name === "AbortError")
                ? "cancelled"
                : "failed";
            finishInterruptedStream(draft, state);
            if (error_ instanceof StreamingUnavailableError && draft.content === "") {
              // Only an explicit unsupported-stream capability permits buffered replay.
              // Preserve other server refusals for canonical classification below.
              reject(error_);
            } else if (error_ instanceof ChatStreamAdmissionCancelled) {
              resolve(cancelledBeforeDispatch(context.correlationId));
            } else if (error_ instanceof DOMException && error_.name === "AbortError") {
              resolve({ status: "cancelled" });
            } else if (isSupersededOrAborted(chat.id, signal)) {
              resolve({ status: "cancelled" });
            } else {
              // Mid-stream client error (e.g. network drop, reader TypeError). Surface it so the
              // UI does not silently swallow the failure. The server has already persisted the
              // user message at this point; removing it here is UI-only — it reappears on reload,
              // which matches the behaviour of sendUngroundedBuffered and sendGrounded.
              handleStreamUngroundedTransportFailure(error_, context, setReportedError, resolve);
            }
          });
      });
    },
    [buildStreamHandlers, finishInterruptedStream, removeTempMessage, uiLanguage],
  );

  // A missing prerequisite and a deliberate Stop both precede dispatch. Only the former is a failure.
  const failedPreparation = useCallback(
    (signal: AbortSignal, correlationId?: string, stop?: () => void): SendAttemptOutcome => {
      stop?.();
      if (signal.aborted) return cancelledBeforeDispatch(correlationId);
      if (latestSendSignalRef.current === signal)
        setReportedError(t("chat.error.group.retry.message"));
      return undispatchedFailure(correlationId);
    },
    [t],
  );

  const watchBufferedConsent = useCallback(
    (request: GroundedSendRequest | UngroundedSendRequest): Promise<(() => void) | undefined> => {
      const clientTurnId = request.clientTurnId;
      return watchBufferedRequest(
        request.signal,
        import("@/lib/chat-tool-consent"),
        ({ watchChatToolConsent }) =>
          watchChatToolConsent(
            request.chat,
            request.chat.projectPath,
            (): Promise<string> => canonicalTurnReferenceForClient(request.chat.id, clientTurnId),
            request.signal,
            (message) => {
              if (isSupersededOrAborted(request.chat.id, request.signal)) return;
              for (const exchange of message.toolTranscript?.exchanges ?? []) {
                const id = pendingDecisionId(exchange);
                if (id !== undefined) shownReviewsRef.current.add(id);
              }
              setState((previous) => ({
                ...previous,
                messages: replaceCanonicalTurnMessages(
                  previous.messages,
                  [request.optimisticId],
                  [message],
                ),
              }));
              updateOwnedSendStatus(
                request.signal,
                awaitsToolDecision(message) ? "awaiting-decision" : "contacting",
              );
            },
          ),
        (retrying, searching) => {
          if (isSupersededOrAborted(request.chat.id, request.signal)) return;
          setModelServiceRetrying(retrying);
          setSearchingAgain(searching === true);
        },
        request.correlationId,
      );
    },
    [updateOwnedSendStatus],
  );
  const sendUngroundedBuffered = useCallback(
    async (request: UngroundedSendRequest): Promise<SendAttemptOutcome> => {
      const { chat, optimisticId, signal } = request;
      const stopConsentWatch = await watchBufferedConsent(request);
      if (!canDispatchBuffered(signal, stopConsentWatch))
        return failedPreparation(signal, request.correlationId, stopConsentWatch);
      sendCanonicalIdentityRef.current = leasedTurnIdentity(
        chat.id,
        request.clientTurnId,
        request.retainPendingApproval,
      );
      const beforeTurn = acknowledgedChatRef.current;
      try {
        updateOwnedSendStatus(signal, "contacting");
        // Issue #148 — byte-bounded document context on the request body.
        const result = await sendDesktopChat(
          { ...desktopChatInputForUngrounded(request), uiLanguage },
          signal,
          request.correlationId,
          ...pendingLeaseOptOut(request.retainPendingApproval),
        );
        notifyCompletedChatMemoryChanges(result.memory);
        if (signal.aborted) return { status: "cancelled" };
        const outcome = completedSendOutcome(result);
        if (!isStillActiveChat(chat.id)) return outcome;
        setState((previous) => ({
          ...previous,
          messages: replaceCanonicalTurnMessages(
            previous.messages,
            [optimisticId],
            result.messages,
          ),
        }));
        notifyTurnChat(result.chat, beforeTurn, acknowledgedChatRef.current);
        setLatestMemory(result.memory);
        if (outcome.status === "failed") setReportedError(EMPTY_MODEL_RESPONSE_USER_MESSAGE);
        return outcome;
      } catch (error_) {
        if (error_ instanceof DOMException && error_.name === "AbortError") {
          return { status: "cancelled" };
        }
        if (isSupersededOrAborted(chat.id, signal)) return { status: "cancelled" };
        const failure = canonicalTurnInProgressFailure(error_);
        if (failure.canonicalTurnInProgress !== true) setReportedError(errorMessage(error_));
        return failure;
      } finally {
        stopConsentWatch();
      }
    },
    [uiLanguage, updateOwnedSendStatus, watchBufferedConsent, failedPreparation],
  );

  const sendUngrounded = useCallback(
    async (request: UngroundedSendRequest): Promise<SendAttemptOutcome> => {
      const { modelId, signal } = request;
      const canStream = state.models.find((m) => m.id === modelId)?.streaming === true;
      if (!canStream) {
        return sendUngroundedBuffered(request);
      }
      updateOwnedSendStatus(signal, "contacting");
      try {
        return await streamUngrounded(request);
      } catch (error_) {
        // StreamingUnavailableError before SSE headers — fall back to buffered.
        if (!(error_ instanceof StreamingUnavailableError)) throw error_;
      }
      sendCanonicalIdentityRef.current = null;
      return sendUngroundedBuffered(request);
    },
    [state.models, sendUngroundedBuffered, streamUngrounded, updateOwnedSendStatus],
  );

  // When the active chat carries either a Files connected scope or a local-knowledge scope,
  // the composer routes the submission through the grounded BFF path instead of the plain
  // gateway-backed chat path.
  // The route persists both messages and returns the redacted citation projection; the hook
  // refetches the message log on success so the bubbles reflect the canonical store state.
  const sendGrounded = useCallback(
    async (request: GroundedSendRequest): Promise<SendAttemptOutcome> => {
      const {
        chat,
        content,
        optimisticId,
        modelId,
        signal,
        memory,
        clientTurnId,
        correlationId,
        expectedSkillSelectionRevision,
        retainPendingApproval,
        githubReviewPublication,
      } = request;
      // Copilot PR #258 finding: clear the previous answer at the START of a new send so a
      // stale citation block doesn't briefly flash next to the new question.
      setLatestGrounded(undefined);
      const stopConsentWatch = await watchBufferedConsent(request);
      if (!canDispatchBuffered(signal, stopConsentWatch))
        return failedPreparation(signal, correlationId, stopConsentWatch);
      sendCanonicalIdentityRef.current = leasedTurnIdentity(
        chat.id,
        clientTurnId,
        retainPendingApproval,
      );
      const stopSourceWatch = watchChatSourceDeliveriesLazily(signal, chat.id, correlationId);
      try {
        updateOwnedSendStatus(signal, "contacting");
        const result = await askGrounded(
          {
            chatId: chat.id,
            uiLanguage,
            githubReviewPublication,
            content,
            modelId,
            memory,
            draftSubmission: request.draftSubmission,
            ...turnRequestIdentity(chat, clientTurnId),
            expectedSkillSelectionRevision,
          },
          signal,
          correlationId,
          ...pendingLeaseOptOut(retainPendingApproval),
        );
        notifyCompletedChatMemoryChanges(result.memory);
        if (!isStillActiveChat(chat.id)) {
          return { status: "completed", assistantMessageId: result.assistantMessageId };
        }
        if (signal.aborted) return { status: "cancelled" };
        setLatestGrounded(result);
        setLatestMemory(result.memory);
        // Refresh BOTH messages AND chats so the sidebar reflects the new updated_at and
        // re-sorts the active chat to the top after the assistant reply lands.
        const acknowledgedBeforeRefresh = acknowledgedChatRef.current;
        const [messagePayload, chatsPayload] = await Promise.all([
          fetchChatMessages(chat.id, chat.projectPath),
          fetchChats(chat.projectPath),
        ]);
        if (!isStillActiveChat(chat.id)) {
          return { status: "completed", assistantMessageId: result.assistantMessageId };
        }
        if (signal.aborted) return { status: "cancelled" };
        const refreshedActive = acknowledgedRefreshChat(
          chat.id,
          chatsPayload.chats.find((candidate) => candidate.id === chat.id),
          acknowledgedBeforeRefresh,
          acknowledgedChatRef.current,
        );
        const refreshedChats =
          refreshedActive === undefined
            ? chatsPayload.chats
            : upsertChatIntoList(chatsPayload.chats, refreshedActive);
        setState((previous) =>
          activeChatIdRef.current !== chat.id || previous.activeChat?.id !== chat.id
            ? previous
            : {
                ...previous,
                ...refreshedTranscript(previous, messagePayload, chat.id, (messages) =>
                  mergeCanonicalVoiceProjections(
                    messages,
                    chat.id,
                    canonicalVoiceProjectionRef.current,
                    [optimisticId],
                    previous.messages,
                  ),
                ),
                chats: sortChats(refreshedChats),
                activeChat: refreshedActive ?? previous.activeChat,
              },
        );
        if (refreshedActive !== undefined) notifyChatUpsert(refreshedActive);
        return { status: "completed", assistantMessageId: result.assistantMessageId };
      } catch (error_) {
        // Issue #152 — abort preserves the user's optimistic message (AC#3:
        // no fake assistant content is persisted; the user's prompt remains
        // visible so they can edit & retry without retyping).
        if (error_ instanceof DOMException && error_.name === "AbortError") {
          return { status: "cancelled" };
        }
        if (isSupersededOrAborted(chat.id, signal)) return { status: "cancelled" };
        const failure = canonicalTurnInProgressFailure(error_);
        if (failure.canonicalTurnInProgress !== true) setReportedError(errorMessage(error_));
        return failure;
      } finally {
        stopSourceWatch();
        stopConsentWatch();
      }
    },
    [
      canonicalVoiceProjectionRef,
      uiLanguage,
      updateOwnedSendStatus,
      watchBufferedConsent,
      failedPreparation,
    ],
  );

  const executeSendAttempt = useCallback(
    async (request: SendAttemptRequest): Promise<SendAttemptExecution> => {
      const { chat, canonicalTarget, signal, attachmentSnapshot: staged } = request;
      const grounded = hasGroundingScope(chat);
      // ADR-0154 D1/D5: a settled transcript cannot be discarded. A snapshot too large for
      // BFF admission stays staged as a whole. Never read or claim delivery of a subset.
      const voiceAttachmentsOmitted =
        !grounded && canonicalTarget !== undefined && exceedsAttachmentLimit(staged.length);
      const sent = deliverableAttachments(chat, canonicalTarget !== undefined, staged);
      const documentContext =
        sent.length === 0
          ? []
          : await buildDocumentContext(sent, signal, request.correlationId, chat.id);
      if (signal.aborted || documentContext === undefined)
        return localAttempt(failedPreparation(signal, request.correlationId));
      const attachments: readonly ConversationAttachmentDescriptorWire[] =
        buildAttachmentDescriptors(sent);
      const consumedAttachmentIds = sent.map((attachment) => attachment.id);
      const memory = canonicalTarget?.memory ?? buildMemoryRequest(chat, request.project);
      // A typed send in this state is rejected before admission (resolveSendMessageAdmission), so
      // only a spoken turn can reach here with files staged. A settled final transcript must never
      // be discarded (ADR-0154 D1), so the turn proceeds and a DISTINCT notice
      // (the "grounded-dropped" warning, not the typed path's full-reject
      // "grounded-refused" one — see KEIKO-0793) states that the staged attachments were not
      // part of it. Every caller that arrives here with staged files warns, in the chat the turn
      // belongs to: a turn drained while another chat is open warns nobody there.
      if (grounded && staged.length > 0 && isStillActiveChat(chat.id))
        setAttachmentWarning({ kind: "grounded-dropped" });
      const delivery = sendDelivery(request, memory);
      if (hasGroundedRouteScope(chat)) {
        const terminal = await sendGrounded({ ...delivery, correlationId: request.correlationId });
        return { terminal, consumedAttachmentIds };
      }
      const correlationId = voiceAttachmentsOmitted
        ? reportVoiceAttachmentsOmitted(request.correlationId)
        : request.correlationId;
      const ungroundedRequest: UngroundedSendRequest = {
        ...delivery,
        project: request.project,
        documentContext,
        attachments,
        correlationId,
      };
      const terminal =
        request.forceBuffered || staged.some((attachment) => attachment.kind === "image")
          ? await sendUngroundedBuffered(ungroundedRequest)
          : await sendUngrounded(ungroundedRequest);
      if (terminal.status !== "completed" && terminal.beforeDispatch === true)
        return localAttempt(terminal);
      return {
        terminal,
        consumedAttachmentIds,
        voiceAttachmentsOmitted,
      };
    },
    [
      buildAttachmentDescriptors,
      buildDocumentContext,
      failedPreparation,
      buildMemoryRequest,
      sendGrounded,
      sendUngrounded,
      sendUngroundedBuffered,
    ],
  );

  // Every confirmed send releases exactly what it submitted. Only the current turn can
  // replace the visible context note. A transcript confirms the reply but carries no receipt for
  // the documents or images the model was given, so a recovered turn makes no claim about them.
  const presentCompletedSend = useCallback(
    (
      attachments: SentAttachmentContext,
      ownsDisclosure: boolean,
      receipts: Pick<CompletedSendOutcome, "documentDeliveries"> = {},
    ): void => {
      if (!mountedRef.current) return;
      releasePendingAttachments(attachments.consumedAttachmentIds);
      if (!ownsDisclosure) return;
      if (attachments.voiceAttachmentsOmitted === true) setSessionNotice(VOICE_ATTACHMENTS_OMITTED);
      setLastSentDocuments(confirmedDocuments(receipts.documentDeliveries));
    },
    [releasePendingAttachments],
  );

  const settleTranscript = useCallback(
    (read: TranscriptRead, page: TranscriptPage): void => {
      const { turn } = read;
      const { messages } = page;
      // The same server evidence settles a direct completion and a reply recovered after
      // reconnect. Earlier unadmitted questions stay in the private draft even when it is late.
      const decision = transcriptDecision(turn, messages);
      if (decision === "wait") return;
      const revision = draftRevisionRef.current;
      if (turn.draftRevision === revision) {
        if (decision !== "unanswered")
          setDraft(
            previousUnconfirmedDraft(sessionStateRef.current.messages, read.chatId, messages).text,
          );
        else {
          setSubmittedDraft(undefined);
          draftController.releaseJoin(read.chatId);
        }
      }
      if (reconnectHasEnded(read, decision, sendStatusRef.current))
        updateSendStatus(decision === "stopped" ? "cancelled" : "failed");
      if (turn.kind === "uncertain" && decision === "confirmed") {
        setReportedError(undefined);
        presentCompletedSend(turn.attachments, true);
        updateSendStatus("completed");
      }
      transcriptRead.current = undefined;
      const restored = turn.draftRevision === revision && draftRevisionRef.current !== revision;
      setState((previous) => {
        if (previous.activeChat?.id !== read.chatId) return previous;
        const transcript = refreshedTranscript(previous, page, read.chatId, (rows) =>
          mergeCanonicalVoiceProjections(
            rows,
            read.chatId,
            canonicalVoiceProjectionRef.current,
            excludedTranscriptRows(turn, revision),
            previous.messages,
          ),
        );
        return {
          ...previous,
          ...transcript,
          ...(restored ? { messages: transcript.messages.map(markDraftRestored) } : {}),
        };
      });
    },
    [
      canonicalVoiceProjectionRef,
      draftController,
      presentCompletedSend,
      setDraft,
      updateSendStatus,
    ],
  );

  const followReconnectedTurn = useCallback(
    (read: TranscriptRead): CanonicalReconciliationRead["onPending"] => {
      const { turn } = read;
      if (turn.kind !== "uncertain" || turn.stopped) return undefined;
      return heldTurnFollower(
        turn.reference,
        turn.correlationId,
        shownReviewsRef.current,
        (page, status) => {
          if (stoppedToolTurnRef.current === turn.reference) return;
          setState((previous) => ({
            ...previous,
            ...refreshedTranscript(previous, page, read.chatId, (rows) =>
              mergeCanonicalVoiceProjections(
                rows,
                read.chatId,
                canonicalVoiceProjectionRef.current,
                excludedTranscriptRows(turn, draftRevisionRef.current),
                previous.messages,
              ),
            ),
          }));
          updateSendStatus(status);
        },
      );
    },
    [canonicalVoiceProjectionRef, updateSendStatus],
  );

  // The response contains just this turn. Only a fresh read taken after its commit can show
  // intervening turns and regenerated answers used by the server while this request was queued.
  const refreshTranscript = useCallback(
    async (read: TranscriptRead): Promise<void> => {
      const current = (): boolean =>
        mountedRef.current &&
        transcriptRead.current === read &&
        navigationOwnerRef.current.generation === read.navigation &&
        activeChatIdRef.current === read.chatId &&
        activeProjectPathRef.current === read.projectPath;
      if (!current() || read.reading) return;
      read.reading = true;
      try {
        const page = await (read.turn.kind === "completed"
          ? fetchChatMessages(read.chatId, read.projectPath, read.controller.signal)
          : canonicalReconciliationPayload({
              chatId: read.chatId,
              projectPath: read.projectPath,
              current,
              canonicalTurnRef: read.turn.reference,
              onPending: followReconnectedTurn(read),
              correlationId: read.turn.correlationId,
              waitForTerminal: true,
              signal: read.controller.signal,
            }));
        if (current()) settleTranscript(read, page);
      } catch (error) {
        if (current()) throw error;
      } finally {
        read.reading = false;
        // A pending page followed by another read failure hands observation back to the
        // restored review. A render releases its ownership guard even for an unchanged card.
        if (current() && !read.controller.signal.aborted && isInFlight(sendStatusRef.current))
          setState((previous) => ({ ...previous }));
      }
    },
    [followReconnectedTurn, settleTranscript],
  );

  const observeTranscript = useCallback(
    (chat: Chat, turn: TranscriptRead["turn"], pending = false): void => {
      if (activeChatIdRef.current !== chat.id || !mountedRef.current) return;
      transcriptRead.current?.controller.abort();
      const read = {
        reading: false,
        controller: new AbortController(),
        chatId: chat.id,
        projectPath: chat.projectPath,
        navigation: navigationOwnerRef.current.generation,
        turn,
      };
      transcriptRead.current = read;
      if (turn.kind === "completed" || pending)
        launchChatWork(refreshTranscript(read), read.turn.correlationId);
    },
    [refreshTranscript],
  );

  useEffect(() => {
    const resume = (): void => {
      const read = transcriptRead.current;
      if (read !== undefined && sendControllerRef.current === null)
        launchChatWork(refreshTranscript(read), read.turn.correlationId);
    };
    // Renewal can finish while this page stays focused and online. Resume the
    // owned read only. The original turn must never be dispatched again.
    const unsubscribe = subscribeToAppSessionRedemptions(resume);
    window.addEventListener("focus", resume);
    window.addEventListener("online", resume);
    return (): void => {
      unsubscribe();
      window.removeEventListener("focus", resume);
      window.removeEventListener("online", resume);
    };
  }, [refreshTranscript]);

  const reportSessionEnd = useCallback(
    (
      { chat, signal }: SendAttemptSettlementRequest,
      settled: SendAttemptOutcome,
      reconciliation: CanonicalTurnReconciliation,
    ): void => {
      if (!ownsAttempt(chat.id, signal)) return;
      if (reconciliation.pending !== true && endedWithSession(settled, reconciliation))
        setReportedError(ANSWER_ENDED_WITH_SESSION);
    },
    [ownsAttempt],
  );
  const settleSendAttempt = useCallback(
    async (request: SendAttemptSettlementRequest): Promise<SettledSendAttempt> => {
      if (stoppedUnsentTurn(request)) {
        // Release only this projection and its hidden composer revision. Neither a newer
        // edit nor a replacement send belongs to this cancellation.
        removeTempMessage(request.optimistic.id);
        setSubmittedDraft((current) =>
          current?.chatId === request.chat.id && current.revision === request.draftRevision
            ? undefined
            : current,
        );
        return { settled: request.terminal, persistence: "missing" };
      }
      let settled: SendAttemptOutcome = request.signal.aborted
        ? { status: "cancelled" }
        : request.terminal;
      if (settled.status === "completed") return { settled, persistence: "persisted" };
      // Leaving the chat aborts the request as well, so a turn that had failed by itself before
      // the lookup must not count as stopped once the lookup answers.
      const cancelled = settled.status === "cancelled";
      const exactTurnInProgress = acceptedTurnInProgress(request.terminal);
      const reconciliation = await reconcileCanonicalUserPersistence(
        request.chat.id,
        request.projectPath,
        request.optimistic,
        request.clientTurnId,
        failedSendPresentation(exactTurnInProgress, settled, request),
        request.signal,
        (messages) => {
          if (cancelled || stopRequested(request.stopOwner, request.signal))
            request.onStoppedTurnHeld(messages);
        },
      );
      if (stoppedDuringRecovery(request)) settled = { status: "cancelled" };
      reportSessionEnd(request, settled, reconciliation);
      const persistence = exactTurnInProgress ? "persisted" : reconciliation.persistence;
      const assistantMessageId = committedAssistantId(reconciliation);
      if (assistantMessageId === undefined) {
        return {
          settled,
          persistence,
          pending: reconciliation.pending,
          failedCanonicalTurn: reconciliation.failedCanonicalTurn,
        };
      }
      settled = { status: "completed", assistantMessageId };
      if (
        mountedRef.current &&
        activeChatIdRef.current === request.chat.id &&
        latestSendSignalRef.current === request.signal
      ) {
        setReportedError(undefined);
      }
      return { settled, persistence };
    },
    [reconcileCanonicalUserPersistence, removeTempMessage, reportSessionEnd],
  );

  // Issue #152 — unified cancel that aborts any in-flight send (grounded OR
  // ungrounded). Replaces the prior `cancelGrounded`-only surface. When no
  // request is in flight this is a safe no-op. Unleased requests abort at once.
  // A leased turn needs an authenticated Stop acknowledgement before the UI
  // publishes "cancelled"; a detached transport alone does not stop native work.
  // The newest send that waits. A later press, or Stop, takes the older one's place.
  const sourceWaitRef = useRef({ newest: 0, shownAsQueued: false });
  const releaseCancelledSendController = useCallback((): void => {
    sendControllerRef.current = null;
    sendControllerOwnerRef.current = null;
    sendCanonicalIdentityRef.current = null;
    setRegeneratingMessageId(undefined);
    updateSendStatus("cancelled");
  }, [updateSendStatus]);

  const ownsStoppedTurn = useCallback(
    (owner: PendingToolStopOwner, attempt: PendingToolStopAttempt): boolean =>
      pendingToolStopOwnerRef.current === owner &&
      owner.attempt === attempt &&
      activeChatIdRef.current === attempt.chatId &&
      sendControllerRef.current === attempt.controller,
    [],
  );

  const claimStoppedTurn = useCallback(
    (
      owner: PendingToolStopOwner,
      predecessor: PendingToolStopAttempt | undefined,
      target: Omit<PendingToolStopAttempt, "pending">,
    ): PendingToolStopAttempt | undefined => {
      if (matchesPendingToolStop(owner.attempt, target)) return undefined;
      if (
        pendingToolStopOwnerRef.current !== owner ||
        owner.attempt !== predecessor ||
        activeChatIdRef.current !== target.chatId ||
        sendControllerRef.current !== target.controller
      )
        return undefined;
      const attempt = { ...target, pending: true };
      owner.attempt = attempt;
      return attempt;
    },
    [],
  );

  const settleStoppedToolTurn = useCallback(
    (owner: PendingToolStopOwner, attempt: PendingToolStopAttempt, failed: boolean): void => {
      attempt.pending = false;
      if (!ownsStoppedTurn(owner, attempt)) return;
      // The observed turn may have ended while this Stop was still reading it.
      if (failed && !isInFlight(sendStatusRef.current)) return;
      // An unconfirmed Stop keeps its target, so that the next Stop asks the server again, and
      // the observed turn may show as waiting again.
      if (failed) {
        stoppedToolTurnRef.current = undefined;
        setReportedError(t("chat.pendingCancellation.unconfirmed"));
      } else unconfirmedStopTargetRef.current = null;
      const controller = attempt.controller;
      if (failed && controller !== null && latestSendSignalRef.current === controller.signal)
        unconfirmedStopSignalRef.current = controller.signal;
      controller?.abort();
      releaseCancelledSendController();
      if (failed) updateSendStatus("awaiting-decision");
    },
    [releaseCancelledSendController, updateSendStatus, ownsStoppedTurn, t],
  );

  const presentSettledStop = useCallback(
    (owner: PendingToolStopOwner, settled: SettledStopTurn): void => {
      const { message, persisted } = settled;
      if (
        pendingToolStopOwnerRef.current !== owner ||
        sendControllerRef.current !== null ||
        activeChatIdRef.current !== message.chatId
      )
        return;
      const owns = (entry: ChatMessage): boolean =>
        entry.chatId === message.chatId && entry.canonicalTurnRef === message.canonicalTurnRef;
      setState((previous) => ({
        ...previous,
        messages: replaceCanonicalTurnMessages(
          previous.messages,
          [message.id, ...previous.messages.filter(owns).map((entry) => entry.id)],
          persisted.filter(owns),
        ),
      }));
      updateSendStatus(restoredToolTurnStatus(message));
    },
    [updateSendStatus],
  );

  const stopPendingToolTurn = useCallback(
    async (
      chatId: string,
      reference: Promise<string>,
      controller: AbortController | null,
      correlationId: string | undefined,
    ): Promise<void> => {
      const owner = pendingToolStopOwnerRef.current;
      const predecessor = owner.attempt;
      let attempt: PendingToolStopAttempt | undefined;
      let failed = false;
      let settled: SettledStopTurn | "unconfirmed" | undefined;
      try {
        const canonicalTurnRef = await reference;
        attempt = claimStoppedTurn(owner, predecessor, { chatId, controller, canonicalTurnRef });
        if (attempt === undefined) return;
        stoppedToolTurnRef.current = canonicalTurnRef;
        unconfirmedStopTargetRef.current = { chatId, canonicalTurnRef };
        // The server answers every authenticated Stop with 200. `cancelled: false` means this
        // window steers no running worker of that turn; only the saved turn says whether it ended.
        const outcome = await cancelDesktopChatTurn({ chatId, canonicalTurnRef });
        if (ownsStoppedTurn(owner, attempt)) setReportedError(undefined);
        // No running worker: the review may have been decided elsewhere, so show the saved state.
        if (!outcome.cancelled)
          settled = await readStoppedTurn(sessionStateRef.current, {
            chatId,
            canonicalTurnRef,
            correlationId,
            ownsTransport: controller !== null,
          });
        failed = settled === "unconfirmed";
      } catch (error_) {
        failed = true;
        attempt ??= claimStoppedTurn(owner, predecessor, { chatId, controller });
        reportChatWorkFailure("Chat pending turn cancellation failed.", error_, correlationId);
      } finally {
        if (attempt !== undefined) settleStoppedToolTurn(owner, attempt, failed);
        if (typeof settled === "object") presentSettledStop(owner, settled);
      }
    },
    [claimStoppedTurn, settleStoppedToolTurn, ownsStoppedTurn, presentSettledStop],
  );

  const cancelSend = useCallback(() => {
    if (!isInFlight(sendStatusRef.current)) return;
    sourceWaitRef.current.newest += 1;
    // A send that only waits has no request yet: nothing to abort or to tell the server.
    const waitsOnly = sourceWaitRef.current.shownAsQueued && sendControllerRef.current === null;
    if (waitsOnly && sendStatusRef.current === "queued") {
      sourceWaitRef.current.shownAsQueued = false;
      updateSendStatus("cancelled");
      return;
    }
    const controller = sendControllerRef.current;
    const correlationId = sendControllerOwnerRef.current?.correlationId;
    const target = pendingStopTarget({
      awaitingDecision: sendStatusRef.current === "awaiting-decision",
      live: sendCanonicalIdentityRef.current,
      uncertain: unconfirmedStopTargetRef.current,
      saved:
        controller === null
          ? restoredPendingToolTurn(sessionStateRef.current.messages, activeChatIdRef.current)
          : undefined,
      activeChatId: activeChatIdRef.current,
    });
    if (target !== undefined) {
      launchChatWork(
        stopPendingToolTurn(target.chatId, target.reference, controller, correlationId),
      );
      return;
    }
    // The transport aborts at once. A turn that carried the bounded lease may still have a review
    // the browser has not seen yet, so the server is told as well, without waiting for it.
    const leased = sendCanonicalIdentityRef.current;
    controller?.abort();
    releaseCancelledSendController();
    if (leased !== null)
      launchChatWork(noticeServerOfStop(leased.chatId, leased.clientTurnId, correlationId));
  }, [releaseCancelledSendController, stopPendingToolTurn, updateSendStatus]);

  // ADR-0154 D4 barge-in. Unlike cancelSend (the visible stop control, which cancels whatever the
  // user can see in flight) this is scoped by send owner exactly like openChat's abort: a typed
  // composer send belongs to a different intent and must survive. The interrupted signal is recorded
  // first so the attempt reports a terminal cancellation and the Chat-owned queue advances instead
  // of re-sending an answer whose dialog generation has already been retired (#2842).
  const interruptCanonicalVoiceDelivery = useCallback((): void => {
    if (!isInFlight(sendStatusRef.current)) return;
    if (sendControllerOwnerRef.current?.kind !== "canonical-voice") return;
    const controller = sendControllerRef.current;
    if (controller !== null) {
      interruptedSendSignalRef.current = controller.signal;
      controller.abort();
    }
    releaseCancelledSendController();
  }, [releaseCancelledSendController]);

  const cancelSendForConversation = useCallback(
    (conversationId: string, correlationId: string): void => {
      if (!isInFlight(sendStatusRef.current)) return;
      if (sendControllerOwnerRef.current?.conversationId !== conversationId) return;
      reportFilesScopeDecision(correlationId, { decision: "intent-send-cancelled" });
      cancelSend();
    },
    [cancelSend],
  );

  useChatScopeCancellation(cancelSendForConversation);
  cancelSendRef.current = cancelSend;
  openProjectRef.current = openProject;

  // Issue #185 → #152: cancelGrounded is preserved as a thin alias so existing
  // call sites (ChatWindow.tsx grounded TypingBubble) keep working. New code
  // should call cancelSend.
  const cancelGrounded = cancelSend;

  const clearAdmittedDraft = useCallback(
    (
      options: SendMessageOptions | undefined,
      canonicalTarget: CanonicalVoiceSendTarget | undefined,
    ): { readonly revision: number; readonly submission: DraftSubmission } | undefined => {
      const chatId = activeChatIdRef.current;
      if (chatId === undefined || !clearsComposerDraft(options) || canonicalTarget !== undefined)
        return undefined;
      // A missed refresh leaves the original rows eligible for recovery. Transfer only
      // this revision's rows to the new turn, including an immediate live-editor send.
      const source = restoredDraftRef.current;
      const text = options?.text ?? storedDraft;
      if (
        source?.chatId === chatId &&
        source.revision === draftRevisionRef.current &&
        text === storedDraft
      ) {
        // The post-commit read can finish before React renders the queued retirement.
        // Keep its synchronous snapshot and the eventual state update on the same row ids.
        sessionStateRef.current = retireRestoredQuestions(sessionStateRef.current, source);
        setState((previous) => retireRestoredQuestions(previous, source));
      }
      restoredDraftRef.current = undefined;
      const revision = setClaimedDraft(chatId, text);
      setSubmittedDraft({ chatId, revision });
      return {
        revision,
        submission: draftSubmissionOf(draftController.entry(chatId)),
      };
    },
    [draftController, setClaimedDraft, storedDraft],
  );

  // Once a send is over, only a transcript still being read can take the sent text back.
  const releaseSettledDraft = useCallback(
    (chatId: string, revision: number | undefined): void => {
      if (revision === undefined || transcriptRead.current?.turn.draftRevision === revision) return;
      draftController.releaseJoin(chatId, revision);
    },
    [draftController],
  );

  const ownsSubmittedTurn = useCallback(
    (input: TypedDraftRecovery, observing = false): boolean =>
      mountedRef.current &&
      (observing || !input.signal.aborted || input.confirmedAssistantId !== undefined) &&
      activeChatIdRef.current === input.chatId &&
      activeProjectPathRef.current === input.projectPath &&
      latestSendSignalRef.current === input.signal,
    [],
  );

  const recoverUnsentTypedDraft = useCallback(
    async (input: TypedDraftRecovery): Promise<void> => {
      const { terminal } = input;
      if (input.draftRevision === undefined || terminal.status !== "failed") return;
      const recoverable = isRecoverableFailedSend(input);
      const correlationId = terminal.correlationId ?? input.correlationId;
      await recoverUnsentDraft(
        { ...input, scopeRefusal: isScopeChangeRefusal(terminal), recoverable, correlationId },
        {
          owns: () => ownsSubmittedTurn(input),
          draftEntry: () => chatDraft.controller.entry(input.chatId),
          clearDraftState: () => setDraftState(""),
          activeChat: () => sessionStateRef.current.activeChat,
          draftIsCurrent: () => draftRevisionRef.current === input.draftRevision,
          restore: (text) => {
            setDraft(text);
          },
          upsert: notifyChatUpsert,
        },
      );
    },
    [chatDraft.controller, setDraft, setDraftState, ownsSubmittedTurn],
  );

  // Keep the older question in private draft storage until a post-commit read establishes
  // whether it reached Chat. Only the submitted revision can take that slot back.
  const releaseSubmittedDraft = useCallback(
    (
      chatId: string,
      submitted: number | undefined,
      messages: readonly ChatMessage[] = [],
    ): (SubmittedDraft & { text: string }) | undefined => {
      if (submitted !== draftRevisionRef.current) return undefined;
      const { text, rowIds } = previousUnconfirmedDraft(
        sessionStateRef.current.messages,
        chatId,
        messages,
      );
      const revision = text === "" ? setDraft(text) : setClaimedDraft(chatId, text);
      restoredDraftRef.current = { chatId, revision, rowIds };
      return { chatId, revision, text };
    },
    [setClaimedDraft, setDraft],
  );

  // The person turned to another chat after the question was sent, and may be back. The draft is
  // released by chat id, only while it is still the submitted one. Older questions no read has
  // confirmed take its place: reopening a chat drops their rows, so only the draft keeps them.
  const releaseLeftDraft = useCallback(
    (
      question: SubmittedQuestion,
      submitted: number | undefined,
      messages: readonly ChatMessage[],
    ): void => {
      const { chatId } = question;
      const entry = chatDraft.controller.entry(chatId);
      if (
        submitted === undefined ||
        submitted !== chatDraftRevisionsRef.current.get(chatId) ||
        entry.editVersion !== question.editVersion ||
        entry.text !== question.text
      )
        return;
      const { text, rowIds } = previousUnconfirmedDraft(question.rows, chatId, messages);
      // The composer shown takes a replaced text only with a new revision. Another chat's
      // revision stays, because its own submitted question is hidden by it.
      if (sessionStateRef.current.activeChat?.id === chatId) {
        draftRevisionRef.current += 1;
        restoredDraftRef.current = { chatId, revision: draftRevisionRef.current, rowIds };
      }
      chatDraft.controller.setText(chatId, text);
      // The sent text is gone, so an older saved draft held apart from it comes into the field.
      chatDraft.controller.releaseJoin(chatId, submitted);
    },
    [chatDraft.controller],
  );

  // Returns the revision that still belongs to the turn once the chat holds its stopped question:
  // none after the person turned to another chat, so nothing the turn does later takes the draft.
  const releaseStoppedDraft = useCallback(
    (
      question: SubmittedQuestion,
      submitted: number | undefined,
      messages: readonly ChatMessage[],
    ): number | undefined => {
      if (navigationOwnerRef.current.generation === question.navigation)
        return releaseSubmittedDraft(question.chatId, submitted, messages)?.revision ?? submitted;
      releaseLeftDraft(question, submitted, messages);
      return undefined;
    },
    [releaseLeftDraft, releaseSubmittedDraft],
  );

  const settleSubmittedDraft = useCallback(
    (input: TypedDraftRecovery): number | undefined => {
      if (
        input.persistence !== "persisted" ||
        input.pending === true ||
        (input.failedCanonicalTurn === true && !cancelledButHeld(input))
      )
        return undefined;
      const released = releaseSubmittedDraft(input.chatId, input.draftRevision);
      // This revision restores another question. Keep it visible until a later
      // transcript confirms it, without masking an edit made in the meantime.
      return released === undefined || released.text === "" ? undefined : released.revision;
    },
    [releaseSubmittedDraft],
  );

  const finishSubmittedTurn = useCallback(
    (
      input: TypedDraftRecovery,
      chat: Chat,
      clientTurnId: string,
      optimisticId: string,
      voice: boolean,
    ): void => {
      const observing = needsTranscriptRecovery(input, voice);
      // A stopped turn that the chat holds is done with: its draft must not come back on reload.
      if (!ownsSubmittedTurn(input, observing || cancelledButHeld(input))) return;
      const draftRevision = settleSubmittedDraft(input);
      if (input.confirmedAssistantId !== undefined) {
        // Grounded and reconciled turns already loaded the committed transcript.
        if (
          draftRevision !== undefined ||
          (input.terminal.status === "completed" && !hasGroundedRouteScope(chat))
        )
          observeTranscript(chat, {
            kind: "completed",
            correlationId: input.correlationId,
            draftRevision,
            assistantId: input.confirmedAssistantId,
            optimisticId,
          });
      } else if (observing) {
        const reference = canonicalReference(chat.id, clientTurnId);
        if (input.draftRevision !== undefined)
          setState((previous) =>
            markUnconfirmedQuestion(previous, chat.id, optimisticId, reference),
          );
        observeTranscript(
          chat,
          {
            kind: "uncertain",
            correlationId: input.correlationId,
            attachments: {
              consumedAttachmentIds: input.consumedAttachmentIds,
            },
            optimisticId,
            reference,
            draftRevision: input.draftRevision,
            stopped: stoppedTurn(input),
          },
          input.pending,
        );
      }
    },
    [observeTranscript, ownsSubmittedTurn, settleSubmittedDraft],
  );

  const presentSendAdmissionRefusal = useCallback(
    (
      admission: Extract<SendMessageAdmission, { readonly kind: "rejected" }>,
      options: SendMessageOptions | undefined,
    ): void => {
      if (selectionUnavailable && options?.canonicalVoiceTarget === undefined)
        refuseHeldSelection();
      const refusal =
        admission.error ??
        (modelRefreshRefusedAt === undefined ? undefined : browserSessionWaitText());
      if (refusal !== undefined) setReportedError(refusal);
      if (admission.attachmentWarning !== undefined)
        setAttachmentWarning(admission.attachmentWarning);
    },
    [selectionUnavailable, refuseHeldSelection],
  );

  // What the person sees of this send. Anything changed during a wait ends the send, so it never
  // overwrites newer input or sends from a conversation that is no longer shown.
  const composerStamp = useCallback(
    (usesComposer: boolean): readonly unknown[] => [
      mountedRef.current,
      sessionStateRef.current.activeChat?.id,
      sessionStateRef.current.selectedModel,
      usesComposer ? draftRevisionRef.current : undefined,
      usesComposer ? pendingAttachmentsRef.current : undefined,
    ],
    [],
  );
  const releaseSourceWait = useCallback((): void => {
    const wait = sourceWaitRef.current;
    const stillShown = sendControllerRef.current === null && sendStatusRef.current === "queued";
    if (wait.shownAsQueued && stillShown) updateSendStatus("idle");
    wait.shownAsQueued = false;
  }, [updateSendStatus]);
  const confirmedSendChat = useCallback(
    async (chat: Chat, options: SendMessageOptions | undefined): Promise<Chat | undefined> => {
      const wait = sourceWaitRef.current;
      const mine = (wait.newest += 1);
      const usesComposer = clearsComposerDraft(options);
      const correlationId = options?.correlationId ?? newClientCorrelationId();
      const before = composerStamp(usesComposer);
      // The wait is visible and can be stopped like any queued send.
      if (!isInFlight(sendStatusRef.current)) {
        wait.shownAsQueued = true;
        updateSendStatus("queued");
      }
      const confirmed = await afterSourceChange(chat, correlationId);
      if (wait.newest !== mine) return undefined;
      // An accepted send stays "queued" until it is admitted, so nothing takes its place between.
      if (composerStamp(usesComposer).every((value, index) => value === before[index]))
        return confirmed;
      releaseSourceWait();
      // i18n-exempt: body-free Activity Log evidence, never rendered.
      reportSourceWait("Send ended because its input changed while it waited.", correlationId);
      return undefined;
    },
    [composerStamp, releaseSourceWait, updateSendStatus],
  );
  const sendMessage = useCallback(
    async (options?: SendMessageOptions): Promise<SendMessageOutcome> => {
      const attachmentSnapshot = attachmentsForSend(options, pendingAttachments);
      // A typed send waits for its own source change before it is admitted, so that admission
      // and request see the same sources. A spoken turn keeps the state it was queued with.
      let activeChat = state.activeChat;
      const waiting = chatAwaitingSources(activeChat, options);
      if (waiting !== undefined) {
        activeChat = await confirmedSendChat(waiting, options);
        if (activeChat === undefined) return { status: "not-sent" };
        // In the same synchronous stretch as the admission below.
        releaseSourceWait();
      }
      const admission = admitCurrentSource(
        resolveSendMessageAdmission({
          options,
          draft: draftState,
          activeChat,
          selectedModel: selectedSessionModelId,
          selectionUnavailable,
          pendingAttachmentCount: attachmentSnapshot.length,
          sendInFlight: isInFlight(sendStatusRef.current),
        }),
      );
      if (admission.kind === "rejected") {
        presentSendAdmissionRefusal(admission, options);
        return { status: "not-sent" };
      }
      const { canonicalTarget, chat, project, content, modelId } = admission;
      if (skillSelectionBlocksSend(markdownSkill, chat.id, canonicalTarget)) {
        setReportedError(skillRefusal(markdownSkill));
        return { status: "not-sent" };
      }
      const expectedSkillSelectionRevision =
        canonicalTarget === undefined
          ? expectedMarkdownSkillSelection(markdownSkill)
          : canonicalTarget.expectedSkillSelectionRevision;
      const clientTurnId = options?.clientTurnId ?? crypto.randomUUID();
      const correlationId = options?.correlationId ?? newClientCorrelationId();
      const sent = deliverableAttachments(chat, canonicalTarget !== undefined, attachmentSnapshot);
      const optimistic =
        options?.optimisticMessage ??
        withSentFiles(canonicalVoiceOptimisticMessage(chat.id, content), sent);
      setSubmittedAttachments(sent);
      // Synchronously commit to "queued" so a re-entrant call in the same tick
      // hits the isInFlight guard above (AC#2).
      updateSendStatus("queued");
      const submission = clearAdmittedDraft(options, canonicalTarget);
      let draftRevision = submission?.revision;
      const entry = chatDraft.controller.entry(chat.id);
      const question: SubmittedQuestion = {
        chatId: chat.id,
        navigation: navigationOwnerRef.current.generation,
        text: entry.text,
        editVersion: entry.editVersion,
        rows: sessionStateRef.current.messages,
      };
      setReportedError(undefined);
      setAttachmentWarning(undefined);
      // AC2 (#2670) — the queue re-attempts a retryable transport failure with the SAME optimistic
      // row, whose id reconciliation already replaced with the durable row it fetched. The id guard
      // alone would therefore project the transcript a second time next to that row, so a
      // queue-owned re-projection (optimisticMessage present) also consults the durable-admission
      // proof. The typed Composer path stays untouched: there identical text is a new turn.
      setState((previous) =>
        projectOptimisticMessage(
          previous,
          chat.id,
          optimistic,
          options?.optimisticMessage !== undefined,
        ),
      );
      // Issue #152 — fresh controller per send. The previous controller (if
      // any) was either already settled or already aborted via cancelSend.
      const controller = new AbortController();
      sendControllerRef.current = controller;
      sendCanonicalIdentityRef.current = null;
      unconfirmedStopTargetRef.current = null;
      const stopOwner: PendingToolStopOwner = {};
      pendingToolStopOwnerRef.current = stopOwner;
      sendControllerOwnerRef.current = {
        kind: canonicalTarget === undefined ? "composer" : "canonical-voice",
        correlationId,
        conversationId: chat.id,
        projectPath: chat.projectPath,
      };
      shownReviewsRef.current = new Set();
      latestSendSignalRef.current = controller.signal;
      observeTurnConnection(controller.signal, (waiting) => {
        updateOwnedSendStatus(controller.signal, waiting ? "waiting-for-connection" : "contacting");
      });
      // Warm the optional recovery code in parallel. Transcript reads never wait for it.
      void loadChatTurnRecovery(correlationId);
      setLatestMemory(undefined);
      // What an earlier answer was given is no statement about this question.
      setLastSentDocuments([]);
      try {
        const { terminal, ...attachments } = await executeSendAttempt({
          chat,
          project,
          content,
          optimisticId: optimistic.id,
          modelId,
          signal: controller.signal,
          canonicalTarget,
          attachmentSnapshot,
          forceBuffered: options?.forceBuffered === true,
          githubReviewPublication: options?.githubReviewPublication,
          expectedSkillSelectionRevision,
          draftSubmission: submission?.submission,
          clientTurnId,
          correlationId,
        });
        if (terminal.status === "failed" && terminal.scopeChanged === true)
          void markdownSkill.refresh();
        const { settled, persistence, failedCanonicalTurn, pending } = await settleSendAttempt({
          terminal,
          chat,
          projectPath: project.path,
          optimistic,
          clientTurnId,
          correlationId,
          signal: controller.signal,
          preserveUserOnMissing: options?.clientTurnId !== undefined,
          draftRevision,
          // Not only once the turn has settled: the page can be reloaded or closed before that,
          // and the private draft would then offer a question the conversation already shows.
          onStoppedTurnHeld: (messages) => {
            draftRevision = releaseStoppedDraft(question, draftRevision, messages);
          },
          stopOwner,
        });
        const recovery: TypedDraftRecovery = {
          ...attachments,
          correlationId,
          confirmedAssistantId:
            settled.status === "completed" ? settled.assistantMessageId : undefined,
          pending,
          failedCanonicalTurn,
          terminal,
          persistence,
          chatId: chat.id,
          projectPath: project.path,
          signal: controller.signal,
          draftRevision,
          text: options?.text ?? draftState,
        };
        finishSubmittedTurn(
          recovery,
          chat,
          clientTurnId,
          optimistic.id,
          canonicalTarget !== undefined,
        );
        await recoverUnsentTypedDraft(recovery);
        // Only the latest attempt owns the shared lifecycle. cancelSend leaves this attempt's signal
        // as owner until settlement; an immediate replacement installs a different signal and cannot
        // be clobbered by this continuation.
        updateOwnedSendStatus(controller.signal, settled.status);
        if (settled.status === "completed")
          presentCompletedSend(
            recovery,
            activeChatIdRef.current === chat.id &&
              latestSendSignalRef.current === controller.signal,
            settled,
          );
        return settledSendMessageOutcome({
          settled,
          terminal,
          persistence,
          canonicalTarget,
          interrupted: interruptedSendSignalRef.current === controller.signal,
        });
      } finally {
        if (sendControllerRef.current === controller) {
          sendControllerRef.current = null;
          sendControllerOwnerRef.current = null;
        }
        if (latestSendSignalRef.current === controller.signal) {
          latestSendSignalRef.current = null;
        }
        releaseSettledDraft(chat.id, draftRevision);
        // Whatever this turn did not use up is back in the composer.
        setSubmittedAttachments((current) => (current === sent ? NO_ATTACHMENTS : current));
        if (interruptedSendSignalRef.current === controller.signal) {
          interruptedSendSignalRef.current = null;
        }
      }
    },
    [
      draftState,
      markdownSkill,
      selectionUnavailable,
      presentSendAdmissionRefusal,
      state.activeChat,
      selectedSessionModelId,
      pendingAttachments,
      confirmedSendChat,
      releaseSourceWait,
      clearAdmittedDraft,
      releaseSettledDraft,
      executeSendAttempt,
      presentCompletedSend,
      finishSubmittedTurn,
      recoverUnsentTypedDraft,
      chatDraft.controller,
      releaseStoppedDraft,
      settleSendAttempt,
      updateOwnedSendStatus,
      updateSendStatus,
    ],
  ) as SendMessage;

  sendMessageRef.current = sendMessage;

  const reconcilePersistedCanonicalVoiceTarget = useCallback(
    async (target: CanonicalVoiceSendTarget): Promise<void> => {
      const chatId = target.chat.id;
      try {
        const [messagePayload, chatsPayload] = await Promise.all([
          sharedFetchChatMessages(chatId, target.project.path),
          sharedFetchChats(target.project.path),
        ]);
        if (!mountedRef.current || activeChatIdRef.current !== chatId) return;
        const refreshedActive = chatsPayload.chats.find((chat) => chat.id === chatId);
        setState((previous) =>
          previous.activeChat?.id !== chatId
            ? previous
            : {
                ...previous,
                ...refreshedTranscript(previous, messagePayload, chatId, (messages) =>
                  mergeCanonicalVoiceProjections(
                    messages,
                    chatId,
                    canonicalVoiceProjectionRef.current,
                    [],
                    previous.messages,
                  ),
                ),
                chats: sortChats(chatsPayload.chats),
                activeChat: refreshedActive ?? previous.activeChat,
              },
        );
      } catch (error_) {
        if (mountedRef.current && activeChatIdRef.current === chatId)
          setReportedError(errorMessage(error_));
      }
    },
    [canonicalVoiceProjectionRef],
  );

  useEffect(() => {
    const owner = canonicalVoiceQueueOwnerRef.current;
    const registration: CanonicalVoiceDeliveryRuntimeRegistration = {
      sendRef: sendMessageRef,
      waitForSendSlotRef: waitForCanonicalVoiceSendSlotRef,
      onDeliveryDelayed: () => setReportedError(CANONICAL_VOICE_PENDING_ERROR),
      activeChatIdRef,
      reconcilePersistedTarget: reconcilePersistedCanonicalVoiceTarget,
    };
    canonicalVoicePageOutbox.runtimes.set(owner, registration);
    wakeCanonicalVoicePageOutbox();
    return (): void => {
      if (canonicalVoicePageOutbox.runtimes.get(owner) === registration) {
        canonicalVoicePageOutbox.runtimes.delete(owner);
      }
      const activeDelivery = canonicalVoicePageOutbox.activeDelivery;
      if (activeDelivery?.runtimeOwner === owner) activeDelivery.abort();
      wakeCanonicalVoicePageOutbox();
    };
  }, [reconcilePersistedCanonicalVoiceTarget]);

  const releaseCanonicalVoiceProjection = useCallback(
    (item: CanonicalVoiceQueueItem): void => {
      const projection = canonicalVoiceProjectionRef.current.get(item.key);
      if (projection?.message.id !== item.optimistic.id) return;
      canonicalVoiceProjectionRef.current.delete(item.key);
      canonicalVoiceProjectionBytesRef.current -= projection.byteLength;
    },
    [canonicalVoiceProjectionBytesRef, canonicalVoiceProjectionRef],
  );

  const cacheSettledCanonicalVoiceDelivery = useCallback(
    (item: CanonicalVoiceQueueItem, outcome: SendMessageOutcome): void => {
      cacheCanonicalVoiceSettledDelivery(item.key, { contentDigest: item.contentDigest, outcome });
    },
    [],
  );

  const requestQueuedCanonicalVoiceDelivery = useCallback(
    async (
      item: CanonicalVoiceQueueItem,
      signal: AbortSignal,
    ): Promise<CanonicalVoiceQueueDelivery | undefined> => {
      const selectedRuntime = selectCanonicalVoiceDeliveryRuntime(
        item,
        canonicalVoiceQueueOwnerRef.current,
      );
      if (selectedRuntime === undefined) return undefined;
      const sender = selectedRuntime.registration.sendRef.current;
      if (sender === null) return undefined;
      const itemController = new AbortController();
      const abortItem = (): void => itemController.abort();
      signal.addEventListener("abort", abortItem, { once: true });
      canonicalVoicePageOutbox.activeDelivery = {
        key: item.key,
        runtimeOwner: selectedRuntime.owner,
        abort: abortItem,
      };
      try {
        const delivery = await deliverCanonicalVoiceQueueItemLazily(item, {
          signal: itemController.signal,
          send: sender,
          waitForSendSlot: () =>
            selectedRuntime.registration.waitForSendSlotRef.current(itemController.signal),
          onDeliveryDelayed: () => {
            if (selectedRuntime.registration.activeChatIdRef.current === item.target.chat.id)
              selectedRuntime.registration.onDeliveryDelayed();
          },
          onUserPersisted: () => {
            releaseCanonicalVoiceProjection(item);
          },
        });
        await reconcileCanonicalVoiceTargetRuntimes(item, selectedRuntime.owner, delivery);
        return delivery;
      } finally {
        signal.removeEventListener("abort", abortItem);
        if (canonicalVoicePageOutbox.activeDelivery?.key === item.key) {
          canonicalVoicePageOutbox.activeDelivery = undefined;
        }
      }
    },
    [releaseCanonicalVoiceProjection],
  );

  const settleQueuedCanonicalVoiceDelivery = useCallback(
    (
      item: CanonicalVoiceQueueItem,
      delivery: CanonicalVoiceQueueDelivery | undefined,
      signal: AbortSignal,
    ): boolean => {
      const index = canonicalVoiceQueueRef.current.indexOf(item);
      if (index < 0) return !signal.aborted;
      if (delivery === undefined || delivery.kind === "aborted") return false;
      if (delivery.kind === "suspended") {
        publishCanonicalVoicePageOutboxStatus(
          new Set(canonicalVoicePageOutbox.status).add(item.target.chat.id),
        );
        return true;
      }
      const { outcome } = delivery;
      if (signal.aborted && !canonicalVoiceOutcomeIsPersisted(outcome)) return false;
      if (canonicalVoiceOutcomeIsPersisted(outcome) || canonicalVoiceOutcomeIsTerminal(outcome)) {
        releaseCanonicalVoiceProjection(item);
        cacheSettledCanonicalVoiceDelivery(item, outcome);
      }
      item.resolve(outcome);
      canonicalVoiceDeliveriesRef.current.delete(item.key);
      canonicalVoiceQueueRef.current.splice(index, 1);
      canonicalVoicePageOutbox.queueBytesRef.current = Math.max(
        0,
        canonicalVoicePageOutbox.queueBytesRef.current - item.byteLength,
      );
      return true;
    },
    [
      cacheSettledCanonicalVoiceDelivery,
      canonicalVoiceDeliveriesRef,
      canonicalVoiceQueueRef,
      releaseCanonicalVoiceProjection,
    ],
  );

  const drainCanonicalVoiceQueue = useCallback(async (): Promise<void> => {
    const owner = canonicalVoiceQueueOwnerRef.current;
    if (
      loading ||
      canonicalVoicePageOutbox.drainingOwner !== undefined ||
      nextCanonicalVoiceTurn() === undefined
    )
      return;
    canonicalVoicePageOutbox.drainingOwner = owner;
    const signal = canonicalVoiceQueueControllerRef.current.signal;
    try {
      while (
        canonicalVoicePageOutbox.drainingOwner === owner &&
        !signal.aborted &&
        canonicalVoiceQueueRef.current.length > 0
      ) {
        const item = nextCanonicalVoiceTurn();
        if (item === undefined) break;
        const delivery = await requestQueuedCanonicalVoiceDelivery(item, signal);
        if (!settleQueuedCanonicalVoiceDelivery(item, delivery, signal)) break;
      }
    } finally {
      if (canonicalVoicePageOutbox.drainingOwner === owner) {
        canonicalVoicePageOutbox.drainingOwner = undefined;
      }
      if (nextCanonicalVoiceTurn() !== undefined) {
        wakeCanonicalVoicePageOutbox();
      }
    }
  }, [
    canonicalVoiceQueueRef,
    loading,
    requestQueuedCanonicalVoiceDelivery,
    settleQueuedCanonicalVoiceDelivery,
  ]);

  drainCanonicalVoiceQueueRef.current = (): void => {
    launchChatWork(drainCanonicalVoiceQueue());
  };

  useEffect(() => {
    const observeStatus: VoiceOutboxSubscriber = (status, removed) => {
      setCanonicalVoiceOutboxStatus(status);
      if (removed.length === 0) return;
      setState((previous) => {
        const ids = removed
          .filter((item) => item.target.chat.id === previous.activeChat?.id)
          .map((item) => item.optimistic.id);
        return ids.length === 0
          ? previous
          : {
              ...previous,
              messages: removeMessagesByIds(previous.messages, ids),
            };
      });
    };
    canonicalVoicePageOutbox.statusSubscribers.add(observeStatus);
    observeStatus(canonicalVoicePageOutbox.status, []);
    return (): void => {
      canonicalVoicePageOutbox.statusSubscribers.delete(observeStatus);
    };
  }, []);

  useEffect(() => {
    if (loading) return;
    const wake = (): void => {
      if (
        canonicalVoiceQueueControllerRef.current.signal.aborted ||
        nextCanonicalVoiceTurn() === undefined
      )
        return;
      drainCanonicalVoiceQueueRef.current();
    };
    canonicalVoicePageOutbox.wakes.add(wake);
    wake();
    return (): void => {
      canonicalVoicePageOutbox.wakes.delete(wake);
    };
  }, [loading]);

  const enqueueCanonicalVoiceTurn = useCallback<EnqueueCanonicalVoiceTurn>(
    (input) => {
      const content = input.text.trim();
      const clientTurnId = input.clientTurnId;
      const chat = input.target.chat;
      // The chat is the canonical conversation identity. Derive every request and memory scope from
      // its persisted project path, even while the project list or active-project selection is stale.
      // The BFF validates that path at the authority boundary; UI metadata must never redirect or
      // silently discard a final transcript before admission.
      const project = canonicalProjectTarget(chat);
      // A deployment can disappear after the Voice session has already produced its final. Keep
      // the transcript on the canonical request path with the chat's persisted model identity; the
      // server still validates compatibility and fails closed, while the optimistic user row stays
      // visible instead of being silently discarded by a client-only no-model guard.
      const modelId = input.target.modelId;
      // KEIKO-0608: shared with resolveSendMessageAdmission's typed-path check.
      const { withinLimits, byteLength } = desktopChatInputSizeCheck(content);
      if (
        content.length === 0 ||
        !withinLimits ||
        clientTurnId.length === 0 ||
        clientTurnId.length > MAX_DESKTOP_CHAT_CLIENT_TURN_ID_CHARS
      ) {
        setReportedError(CANONICAL_VOICE_INPUT_ERROR);
        return undefined;
      }
      // KEIKO-0692: voice-only precondition, with no equivalent in resolveSendMessageAdmission
      // (the typed path). `chat` here is the frozen snapshot captured at enqueue time and reused
      // verbatim when the FIFO queue eventually drains this item — its groundingScopeIdentity is
      // what sendGrounded/sendUngrounded later forward as expectedGroundingScopeIdentity (see the
      // `chat.groundingScopeIdentity === undefined ? {} : { expectedGroundingScopeIdentity: ... }`
      // shape near askGrounded's call site), the optimistic-concurrency proof the server's
      // serializer lane checks against the chat's CURRENT identity at actual send time. If that
      // value were undefined or malformed, the request-builder's ternary would just omit the
      // field — no error, no rejection — silently sending the delayed turn with no race proof at
      // all. A typed send has no such gap to bridge: admission and the request it produces happen
      // synchronously in the same call, using a freshly-read `chat`, so there is no delay window
      // in which the scope could change out from under it and nothing to omit-and-silently-lose.
      // A queued spoken turn can sit for an arbitrary time before the outbox drains it, during
      // which another client could change the chat's grounding scope, so voice must fail closed
      // here, at enqueue time, on a value the typed path never needs to pre-validate.
      if (!isGroundingScopeIdentity(chat.groundingScopeIdentity)) {
        setReportedError(CANONICAL_VOICE_SCOPE_IDENTITY_ERROR);
        return undefined;
      }
      let contentDigest: string;
      try {
        contentDigest = canonicalVoiceContentDigest(content);
      } catch {
        setReportedError(CANONICAL_VOICE_HASHING_ERROR);
        return undefined;
      }
      const key = canonicalVoiceDeliveryKey(chat.id, clientTurnId);
      const active = canonicalVoiceDeliveriesRef.current.get(key);
      if (active !== undefined) {
        if (active.contentDigest === contentDigest) return active.promise;
        setReportedError(CANONICAL_VOICE_IDENTITY_ERROR);
        return undefined;
      }
      const settled = canonicalVoiceSettledRef.current.get(key);
      if (settled !== undefined) {
        if (settled.contentDigest === contentDigest) return Promise.resolve(settled.outcome);
        setReportedError(CANONICAL_VOICE_IDENTITY_ERROR);
        return undefined;
      }
      const existingProjection = canonicalVoiceProjectionRef.current.get(key);
      if (existingProjection !== undefined && existingProjection.content !== content) {
        setReportedError(CANONICAL_VOICE_IDENTITY_ERROR);
        return undefined;
      }
      if (
        existingProjection === undefined &&
        !canonicalVoicePageOutboxHasCapacity(byteLength, input.allowReservedCapacity === true)
      ) {
        setReportedError(CANONICAL_VOICE_QUEUE_ERROR);
        return undefined;
      }
      const optimistic =
        existingProjection?.message ??
        withSentFiles(
          canonicalVoiceOptimisticMessage(chat.id, content),
          deliverableAttachments(chat, true, composerAttachmentsRef.current),
        );
      let resolveOutcome: (outcome: SendMessageOutcome) => void = () => undefined;
      const promise = new Promise<SendMessageOutcome>((resolve) => {
        resolveOutcome = resolve;
      });
      const item: CanonicalVoiceQueueItem = {
        key,
        content,
        contentDigest,
        clientTurnId,
        correlationId: input.correlationId,
        target: {
          expectedSkillSelectionRevision: input.target.expectedSkillSelectionRevision,
          chat,
          project,
          modelId,
          memory: buildMemoryRequest(chat, project, "voice"),
          // #2843 — snapshot the staged attachments with the rest of the immutable target so the
          // spoken turn carries the files the user had staged when the transcript settled, not
          // whatever the composer happens to hold whenever the FIFO drains.
          attachments: composerAttachmentsRef.current,
        },
        optimistic,
        byteLength,
        promise,
        resolve: resolveOutcome,
        deliveryOwner: canonicalVoiceQueueOwnerRef.current,
      };
      canonicalVoiceDeliveriesRef.current.set(key, { contentDigest, promise });
      canonicalVoiceQueueRef.current.push(item);
      canonicalVoicePageOutbox.queueBytesRef.current += byteLength;
      if (existingProjection === undefined) {
        canonicalVoiceProjectionRef.current.set(key, {
          chatId: chat.id,
          content,
          message: optimistic,
          byteLength,
        });
        canonicalVoiceProjectionBytesRef.current += byteLength;
      }
      setReportedError(undefined);
      setState((previous) =>
        previous.activeChat?.id !== chat.id ||
        previous.messages.some((message) => message.id === optimistic.id)
          ? previous
          : { ...previous, messages: [...previous.messages, optimistic] },
      );
      launchChatWork(drainCanonicalVoiceQueue());
      return promise;
    },
    [
      buildMemoryRequest,
      canonicalVoiceDeliveriesRef,
      canonicalVoiceProjectionBytesRef,
      canonicalVoiceProjectionRef,
      canonicalVoiceQueueRef,
      canonicalVoiceSettledRef,
      drainCanonicalVoiceQueue,
    ],
  );

  const retryPendingCanonicalVoiceTurn = useCallback((): void => {
    const chatId = activeChatIdRef.current;
    const suspended = new Set(canonicalVoicePageOutbox.status);
    if (chatId === undefined || !suspended.delete(chatId)) return;
    setReportedError(undefined);
    publishCanonicalVoicePageOutboxStatus(suspended);
    launchChatWork(drainCanonicalVoiceQueue());
  }, [drainCanonicalVoiceQueue]);

  const discardPendingCanonicalVoiceTurn = useCallback((): void => {
    const chatId = activeChatIdRef.current;
    if (chatId === undefined) return;
    const { discarded, ownedActiveDelivery } = discardCanonicalVoicePageOutboxHead(chatId);
    if (!discarded) return;
    // Reached only when the discard took the turn whose request is on the wire (the wedged case has
    // no delivery in flight). Scoped to that turn: the interrupt is a no-op unless Voice still owns
    // the send, so a typed composer send is never touched.
    if (ownedActiveDelivery) interruptCanonicalVoiceDelivery();
    setReportedError(undefined);
    launchChatWork(drainCanonicalVoiceQueue());
  }, [drainCanonicalVoiceQueue, interruptCanonicalVoiceDelivery]);

  const canonicalVoiceCaptureMustPause = useCallback((): boolean => {
    return canonicalVoiceQueueRef.current.length >= CANONICAL_VOICE_QUEUE_REGULAR_MAX_ITEMS;
  }, [canonicalVoiceQueueRef]);

  const canonicalVoiceTurnRequiresRetry =
    state.activeChat !== undefined &&
    canonicalVoiceOutboxStatus.has(state.activeChat.id) &&
    canonicalVoicePageOutboxHasPendingTurn(state.activeChat.id);

  const loadEarlierMessages = useEarlierMessages(
    state,
    sessionStateRef,
    setState,
    setReportedError,
  );

  const regenerateMessage = useCallback(
    async (assistantMessageId: string): Promise<void> => {
      if (isInFlight(sendStatusRef.current)) return;
      if (selectionUnavailable) {
        refuseHeldSelection();
        return;
      }
      const chat = state.activeChat;
      const project = state.activeProject;
      const modelId = selectedSessionModelId;
      if (chat === undefined || project === undefined || modelId === undefined) return;
      if (refuseChatScopeSend(chat.id) !== undefined) return;
      updateSendStatus("queued");
      setRegeneratingMessageId(assistantMessageId);
      setReportedError(undefined);
      setLatestGrounded(undefined);
      setLatestMemory(undefined);
      const controller = new AbortController();
      sendControllerRef.current = controller;
      sendCanonicalIdentityRef.current = null;
      unconfirmedStopTargetRef.current = null;
      pendingToolStopOwnerRef.current = {};
      sendControllerOwnerRef.current = {
        kind: "composer",
        conversationId: chat.id,
        projectPath: chat.projectPath,
      };
      shownReviewsRef.current = new Set();
      latestSendSignalRef.current = controller.signal;
      observeTurnConnection(controller.signal, (waiting) => {
        updateOwnedSendStatus(controller.signal, waiting ? "waiting-for-connection" : "contacting");
      });
      const stopModelStatusWatch = watchBufferedModelStatusLazily(controller.signal, (retrying) => {
        if (latestSendSignalRef.current === controller.signal) setModelServiceRetrying(retrying);
      });
      try {
        updateOwnedSendStatus(controller.signal, "contacting");
        const beforeTurn = acknowledgedChatRef.current;
        const result = await regenerateDesktopChat(
          {
            chatId: chat.id,
            projectPath: project.path,
            assistantMessageId,
            modelId,
            memory: buildMemoryRequest(chat, project),
          },
          controller.signal,
        );
        notifyCompletedChatMemoryChanges(result.memory);
        if (controller.signal.aborted) {
          updateOwnedSendStatus(controller.signal, "cancelled");
          return;
        }
        if (activeChatIdRef.current !== chat.id) return;
        const replacement = result.messages.find((message) => message.id === assistantMessageId);
        setState((previous) => ({
          ...previous,
          messages:
            replacement === undefined
              ? previous.messages
              : previous.messages.map(
                  (message) =>
                    // The turn's own message travels too when it now records a cut answer.
                    result.messages.find((next) => next.id === message.id) ?? message,
                ),
        }));
        notifyTurnChat(result.chat, beforeTurn, acknowledgedChatRef.current);
        setLatestMemory(result.memory);
        setLastSentDocuments(confirmedDocuments(result.documentDeliveries));
        observeTranscript(result.chat, { kind: "completed", assistantId: assistantMessageId });
        updateOwnedSendStatus(controller.signal, "completed");
      } catch (error_) {
        if (error_ instanceof DOMException && error_.name === "AbortError") {
          updateOwnedSendStatus(controller.signal, "cancelled");
          return;
        }
        if (latestSendSignalRef.current === controller.signal)
          setReportedError(errorMessage(error_));
        updateOwnedSendStatus(controller.signal, "failed");
      } finally {
        stopModelStatusWatch();
        if (sendControllerRef.current === controller) {
          sendControllerRef.current = null;
          sendControllerOwnerRef.current = null;
        }
        if (latestSendSignalRef.current === controller.signal) {
          latestSendSignalRef.current = null;
          setRegeneratingMessageId(undefined);
        }
      }
    },
    [
      state.activeChat,
      state.activeProject,
      selectionUnavailable,
      refuseHeldSelection,
      selectedSessionModelId,
      buildMemoryRequest,
      observeTranscript,
      updateOwnedSendStatus,
      updateSendStatus,
    ],
  );

  // Issue #184 — local cache update after a connected-scope PATCH (or any other surgical wire
  // mutation on the active Chat). Only the matched id is updated; the chat list keeps its
  // existing sort order so the pill flip is non-disruptive. activeChat is rewritten when its
  // id matches so the header re-renders with the new ChatConnectedScope.
  const replaceChat = useCallback((chat: Chat) => {
    notifyChatUpsert(chat);
    setState((previous) => ({
      ...previous,
      chats: previous.chats.map((existing) => (existing.id === chat.id ? chat : existing)),
      activeChat: previous.activeChat?.id === chat.id ? chat : previous.activeChat,
    }));
  }, []);
  const clearError = useCallback((): void => {
    setReportedError(undefined);
  }, []);
  const sayBrowserWait = useCallback((): void => {
    setReportedError(browserSessionWaitText());
  }, []);
  const clearNotice = useCallback((): void => {
    setSessionNotice(undefined);
  }, []);

  const modelCatalogRead = useMemo<ChatModelCatalogRead | undefined>(
    () =>
      state.catalogCorrelationId === undefined
        ? undefined
        : {
            capabilities: state.catalogCapabilities,
            source: state.catalogSource,
            correlationId: state.catalogCorrelationId,
          },
    [state.catalogCapabilities, state.catalogSource, state.catalogCorrelationId],
  );
  const noEligibleModels = noEligibleSessionModels(state, loading);
  const draftRevision = draftRevisionRef.current;

  return useMemo<UseChatSessionResult>(
    () => ({
      projects: state.projects,
      chats: state.chats,
      messages: state.messages,
      streamingAssistantMessage,
      modelServiceRetrying: modelServiceRetrying && sendStatus === "contacting",
      searchingAgain: searchingAgain && sendStatus === "contacting",
      modelProgress: isInFlight(sendStatus) ? modelProgress : undefined,
      models: state.models,
      configuredModelsAvailable: state.configuredModelsAvailable,
      configuredModelIds: state.configuredModelIds,
      modelCatalogRead,
      modelCatalogStatus: state.modelCatalogStatus,
      activeProject: state.activeProject,
      activeChat: state.activeChat,
      selectedModel: state.selectedModel,
      creationModelChoice,
      noEligibleModels,
      markdownSkill,
      draft: draftState,
      draftRevision,
      draftPersistence,
      loading,
      sending,
      sendStatus,
      regeneratingMessageId,
      error,
      notice,
      attachmentWarning,
      clearError,
      sayBrowserWait,
      clearNotice,
      setDraft,
      noteDraft,
      setSelectedModel,
      openNewChat,
      openProject,
      openChat,
      addProject,
      sendMessage,
      enqueueCanonicalVoiceTurn,
      canonicalVoiceCaptureMustPause,
      canonicalVoiceTurnRequiresRetry,
      retryPendingCanonicalVoiceTurn,
      discardPendingCanonicalVoiceTurn,
      interruptCanonicalVoiceDelivery,
      regenerateMessage,
      loadEarlierMessages,
      cancelSend,
      replaceChat,
      latestGrounded,
      cancelGrounded,
      groundingScopeTransition,
      pendingAttachments: composerAttachments,
      addPendingAttachment,
      removePendingAttachment,
      clearPendingAttachments,
      lastSentDocuments,
      memoryEnabled,
      setMemoryEnabled,
      memoryBudgetTokens,
      setMemoryBudgetTokens,
      latestMemory,
      clearLatestMemory,
      forgetMemoryAction,
    }),
    [
      state.projects,
      state.chats,
      state.messages,
      streamingAssistantMessage,
      modelServiceRetrying,
      searchingAgain,
      modelProgress,
      state.models,
      state.configuredModelsAvailable,
      state.configuredModelIds,
      modelCatalogRead,
      state.modelCatalogStatus,
      state.activeProject,
      state.activeChat,
      state.selectedModel,
      creationModelChoice,
      noEligibleModels,
      markdownSkill,
      draftPersistence,
      draftState,
      draftRevision,
      setDraft,
      noteDraft,
      loading,
      sending,
      sendStatus,
      regeneratingMessageId,
      error,
      notice,
      attachmentWarning,
      clearError,
      sayBrowserWait,
      clearNotice,
      setSelectedModel,
      openNewChat,
      openProject,
      openChat,
      addProject,
      sendMessage,
      enqueueCanonicalVoiceTurn,
      canonicalVoiceCaptureMustPause,
      canonicalVoiceTurnRequiresRetry,
      retryPendingCanonicalVoiceTurn,
      discardPendingCanonicalVoiceTurn,
      interruptCanonicalVoiceDelivery,
      regenerateMessage,
      loadEarlierMessages,
      cancelSend,
      replaceChat,
      latestGrounded,
      cancelGrounded,
      groundingScopeTransition,
      composerAttachments,
      addPendingAttachment,
      removePendingAttachment,
      clearPendingAttachments,
      lastSentDocuments,
      memoryEnabled,
      setMemoryEnabled,
      memoryBudgetTokens,
      setMemoryBudgetTokens,
      latestMemory,
      clearLatestMemory,
      forgetMemoryAction,
    ],
  );
}
