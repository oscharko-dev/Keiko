// Shared error formatting for desktop chat surfaces (uiux-fix F041, C171).
// Previously five sites (useChatSession, ChatWindow grounding select,
// ConnectedScopePill, ConnectorScopePill, ScopeConnectButton) each rendered
// `${error.code}: ${error.message}` into role="alert" regions, so users saw raw
// machine strings like "GATEWAY_UPSTREAM_FAILURE: connect ECONNREFUSED …" with
// the code as the leading content. The human message now comes first; the
// technical code is appended in parentheses so support and audit can still
// identify the failure (same pattern as local-knowledge/format-error and
// memoriaviva/components/format-error).

import { readStoredLocale } from "@/lib/i18n";
import type { ChatPathErrorCode } from "@oscharko-dev/keiko-contracts/bff-wire";
import { replaceIssuerTokens } from "@oscharko-dev/keiko-contracts/runtime/issuer-token-shapes";
import { ApiError } from "@/lib/api";
import { BROWSER_SESSION_LOST_CODE } from "@/lib/browser-session-wait";
import { errorTextForSelectedLocale, type ErrorTextKey } from "./format-error-i18n";

export interface UserErrorNotice {
  readonly title: string;
  readonly message: string;
  readonly code: string | undefined;
  readonly remediation: string | undefined;
  // RB-6 / ADR-0173 D5 — the request correlation id, when the underlying failure carried one, so
  // the notice can offer a copyable support id (same i18n "{feature}.supportId" pattern proven at
  // VoiceDictation.tsx and WorkspaceTrustSurfaces.tsx).
  readonly correlationId: string | undefined;
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\bBearer\s+[\w.~+/=-]{12,}(?![\w.~+/=-])/gi,
  /\bgho_\w{12,}\b/g,
  /\bghp_\w{12,}\b/g,
];

function sanitizeMessage(message: string): string {
  let out = replaceIssuerTokens(message, "[REDACTED]");
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, "[REDACTED]");
  }
  out = out.replace(/\bBearer\s+\[REDACTED\]/gi, "[REDACTED]");
  return out;
}

function isSpaceChar(ch: string): boolean {
  return ch !== "" && /\s/u.test(ch);
}

function isCodeBodyChar(ch: string): boolean {
  return /[A-Z0-9_/-]/u.test(ch);
}

interface TrailingCode {
  readonly prefixEnd: number;
  readonly code: string;
}

function whitespaceStartBefore(message: string, end: number): number {
  let start = end;
  while (start > 0 && isSpaceChar(message[start - 1] ?? "")) start--;
  return start;
}

function codeBeforeClosingParen(
  message: string,
  closeParen: number,
): { readonly start: number; readonly code: string } | undefined {
  let start = closeParen;
  while (start > 0 && isCodeBodyChar(message[start - 1] ?? "")) start--;
  const code = message.slice(start, closeParen);
  if (code.length < 3 || !/^[A-Z]$/u.test(code[0] ?? "")) return undefined;
  return { start, code };
}

// Manual scan replacing the former `/\s+\(([A-Z][A-Z0-9_/-]{2,})\)\s*$/` (SonarCloud S8786): that
// pattern's leading `\s+` is unanchored, so a message with no trailing " (CODE)" at all (e.g. one
// long whitespace-only string) forces the engine to retry the full backtrack at every start
// position, giving O(n²) work. Scanning back from the end char-by-char can't backtrack and is O(n).
function extractTrailingCode(message: string): TrailingCode | undefined {
  const end = whitespaceStartBefore(message, message.length);
  if (end === 0 || message[end - 1] !== ")") return undefined;
  const code = codeBeforeClosingParen(message, end - 1);
  if (code === undefined) return undefined;

  const openParen = code.start - 1;
  if (openParen < 0 || message[openParen] !== "(") return undefined;

  const wsStart = whitespaceStartBefore(message, openParen);
  if (wsStart === openParen) return undefined;

  return { prefixEnd: wsStart, code: code.code };
}

function parseFormattedMessage(message: string): {
  readonly message: string;
  readonly code: string | undefined;
} {
  const trailing = extractTrailingCode(message);
  if (trailing === undefined) return { message, code: undefined };
  return { message: message.slice(0, trailing.prefixEnd).trim(), code: trailing.code };
}

// RB-6 / ADR-0173 D5 — a correlation id survives the formatUserError -> setError(string) ->
// toUserErrorNotice round trip (the architecture every desktop chat error surface already uses)
// as a dedicated trailing segment, kept structurally separate from the "(CODE)" convention above
// rather than sharing its charset: a correlation id's alphabet ([A-Za-z0-9._-]) includes lowercase
// letters `isCodeBodyChar` does not accept, so folding the two together would silently truncate the
// id. Peeled off with plain string search (no regex — nothing here risks S8786's catastrophic
// backtracking, but this stays consistent with the manual-scan style above).
const SUPPORT_ID_PREFIX = "[correlationId:";
const SUPPORT_ID_SUFFIX = "]";

function appendSupportId(base: string, correlationId: string | undefined): string {
  if (correlationId === undefined) return base;
  return `${base} ${SUPPORT_ID_PREFIX}${correlationId}${SUPPORT_ID_SUFFIX}`;
}

function extractTrailingSupportId(message: string): {
  readonly message: string;
  readonly correlationId: string | undefined;
} {
  if (!message.endsWith(SUPPORT_ID_SUFFIX)) return { message, correlationId: undefined };
  const openIndex = message.lastIndexOf(SUPPORT_ID_PREFIX);
  if (openIndex === -1) return { message, correlationId: undefined };
  const correlationId = message.slice(openIndex + SUPPORT_ID_PREFIX.length, -1);
  if (correlationId.length === 0) return { message, correlationId: undefined };
  return { message: message.slice(0, openIndex).trimEnd(), correlationId };
}

function isTooBroadRepositoryQuestion(message: string, code: string | undefined): boolean {
  return (
    code === "BAD_REQUEST" &&
    message.toLowerCase().includes("too broad") &&
    message.toLowerCase().includes("connected")
  );
}

function isClarificationNeeded(code: string | undefined): boolean {
  return code === "CLARIFICATION_NEEDED";
}

// #3591: a slow gateway is not a broken gateway, and the message must say so — Keiko waits
// minutes (the floors in resilience.ts, keiko-model-gateway) before giving up, so a timeout means
// the gateway or model stalled, not that the prompt was too large. The wording makes no claim
// about how long the wait was: a timeout can also come from the gateway's own limits, or from a
// stream that started and then went silent. Shown for every GATEWAY_TIMEOUT regardless of the
// raw provider message, so the customer-facing text is consistent and never blames prompt size.
// An exhausted output budget (a reasoning model spending it before any content) gets the same
// treatment; both texts live in the `format-error-i18n` catalogs (`chat.error.gateway*`), mirroring the Coding
// Workbench's `codingWorkbench.event.turnFailure.output-exhausted` copy.
interface GatewayErrorKeys {
  readonly title: ErrorTextKey;
  readonly message: ErrorTextKey;
  readonly remediation: ErrorTextKey;
}

export const GATEWAY_ERROR_KEYS: Readonly<Record<string, GatewayErrorKeys>> = {
  JIRA_AUTHENTICATION_FAILED: {
    title: "chat.error.jiraAuthentication.title",
    message: "chat.error.jiraAuthentication.message",
    remediation: "chat.error.jiraAuthentication.remediation",
  },
  // The server maps missing, stale or configuration-invalidated readiness proof to this existing
  // code. Keep that recovery distinct from observed unsupported capabilities, including when the
  // notice is restored from formatUserError's saved string; provider prose is not a classifier.
  CONVERSATION_MODEL_NOT_READY: {
    title: "chat.error.modelNotReady.title",
    message: "chat.error.modelNotReady.message",
    remediation: "chat.error.modelNotReady.remediation",
  },
  // Both come from the session itself, not from the server (`lib/chat-session-error.ts`).
  MODEL_SELECTION_HELD: {
    title: "chat.error.modelHeld.title",
    message: "chat.error.modelHeld.message",
    remediation: "chat.error.modelHeld.remediation",
  },
  MODEL_SELECTION_REMOVED: {
    title: "chat.error.modelRemoved.title",
    message: "chat.error.modelRemoved.message",
    remediation: "chat.error.modelRemoved.remediation",
  },
  CONVERSATION_UNAVAILABLE_MODEL: {
    title: "chat.error.capabilityUnavailable.title",
    message: "chat.error.capabilityUnavailable.message",
    remediation: "chat.error.capabilityUnavailable.remediation",
  },
  GROUNDING_SCOPE_CHANGED: {
    title: "chat.error.scopeChanged.title",
    message: "chat.error.scopeChanged.message",
    remediation: "chat.error.scopeChanged.remediation",
  },
  KNOWLEDGE_POD_UNAVAILABLE: {
    title: "chat.error.knowledgePodUnavailable.title",
    message: "chat.error.knowledgePodUnavailable.message",
    remediation: "chat.error.knowledgePodUnavailable.remediation",
  },
  KNOWLEDGE_STORE_UNAVAILABLE: {
    title: "chat.error.knowledgeStoreUnavailable.title",
    message: "chat.error.knowledgeStoreUnavailable.message",
    remediation: "chat.error.knowledgeStoreUnavailable.remediation",
  },
  JIRA_POD_UNAVAILABLE: {
    title: "chat.error.jiraPodUnavailable.title",
    message: "chat.error.jiraPodUnavailable.message",
    remediation: "chat.error.jiraPodUnavailable.remediation",
  },
  JIRA_POD_VERIFICATION_REQUIRED: {
    title: "chat.error.jiraPodVerification.title",
    message: "chat.error.jiraPodVerification.message",
    remediation: "chat.error.jiraPodVerification.remediation",
  },
  JIRA_POD_CONNECTION_CHANGED: {
    title: "chat.error.jiraPodConnectionChanged.title",
    message: "chat.error.jiraPodConnectionChanged.message",
    remediation: "chat.error.jiraPodConnectionChanged.remediation",
  },
  JIRA_POD_UNSUPPORTED_VERSION: {
    title: "chat.error.jiraPodUnsupportedVersion.title",
    message: "chat.error.jiraPodUnsupportedVersion.message",
    remediation: "chat.error.jiraPodUnsupportedVersion.remediation",
  },
  GATEWAY_TIMEOUT: {
    title: "chat.error.gatewayTimeout.title",
    message: "chat.error.gatewayTimeout.message",
    remediation: "chat.error.gatewayTimeout.remediation",
  },
  // Keiko's own time limit ran out: the notice must not say the gateway or the model stalled.
  GATEWAY_CALLER_DEADLINE: {
    title: "chat.error.timeLimit.title",
    message: "chat.error.timeLimit.message",
    remediation: "chat.error.timeLimit.remediation",
  },
  GATEWAY_OUTPUT_EXHAUSTED: {
    title: "chat.error.gatewayOutputExhausted.title",
    message: "chat.error.gatewayOutputExhausted.message",
    remediation: "chat.error.gatewayOutputExhausted.remediation",
  },
  // A typed BFF overflow and a raw provider overflow share one localized notice (Issue #151 AC#3).
  // CONVERSATION_OVERSIZED_CONTEXT is deliberately NOT mapped here: the server raises it for an
  // oversized attachment or document context, where the context-window notice would tell the user
  // to resend a request that fails the same way (PR #3678 audit).
  GATEWAY_CONTEXT_OVERFLOW: {
    title: "chat.error.contextOverflow.title",
    message: "chat.error.contextOverflow.message",
    remediation: "chat.error.contextOverflow.remediation",
  },
  GATEWAY_ATTEMPT_ADMISSION_DENIED: {
    title: "chat.error.attemptAdmission.title",
    message: "chat.error.attemptAdmission.message",
    remediation: "chat.error.attemptAdmission.remediation",
  },
  DESKTOP_CHAT_STREAM_STALLED: {
    title: "chat.error.streamStalled.title",
    message: "chat.error.streamStalled.message",
    remediation: "chat.error.streamStalled.remediation",
  },
};

// What a person can do about a failure decides its text (#4355), not the code's spelling. Every
// code reachable on the Chat path maps in this ONE table to a group (one notice per group, in both
// languages), to its own notice above (`own`), or to an explicit "never shown" reason. The table's
// type is the closed vocabulary in keiko-contracts, so a code added there without a row here fails
// the build, and a test walks the table against both catalogs. A group exists only where its advice
// is true for every code in it: a code whose remedy differs gets its own group.
export type ErrorGroup =
  | "retry"
  | "stopped"
  | "inProgress"
  | "modelDeclined"
  | "gatewaySignIn"
  | "proxyUnreachable"
  | "proxySignIn"
  | "proxyFailed"
  | "proxyBlocked"
  | "gatewayCertificate"
  | "configChanged"
  | "configInvalid"
  | "modelUnavailable"
  | "noModel"
  | "tooLarge"
  | "unsupported"
  | "invalidPath"
  | "reload"
  | "chatClosed"
  | "regenerateRefused"
  | "other";
export type ErrorCodeEntry =
  { readonly group: ErrorGroup } | { readonly own: true } | { readonly neverShown: string };

/**
 * Groups whose message stays the server's own sentence (or the caller's fallback): it carries the
 * fact the group cannot, such as which limit was exceeded or which kind of path was refused. Only
 * the title and the remedy are worded from the catalog.
 */
export const GROUPS_KEEPING_SERVER_MESSAGE: ReadonlySet<ErrorGroup> = new Set([
  "other",
  "tooLarge",
  "unsupported",
  "invalidPath",
]);

const RETRY = { group: "retry" } as const;
const STOPPED = { group: "stopped" } as const;
const RELOAD = { group: "reload" } as const;
const OTHER = { group: "other" } as const;
const OWN = { own: true } as const;
export const CHAT_ERROR_CODE_TABLE: Readonly<Record<ChatPathErrorCode, ErrorCodeEntry>> = {
  // Try again: transient, and a repeat can succeed.
  GATEWAY_TRANSPORT: RETRY,
  GATEWAY_RATE_LIMIT: RETRY,
  GATEWAY_CIRCUIT_OPEN: RETRY,
  GATEWAY_PROVIDER_ERROR: RETRY,
  GATEWAY_MALFORMED_TOOL_CALL: RETRY,
  CHAT_TOOL_TIMEOUT: RETRY,
  CHAT_TOOL_UNAVAILABLE: RETRY,
  TOO_MANY_STREAMS: RETRY,
  UNAVAILABLE: RETRY,
  STARTUP_RECOVERY_PENDING: RETRY,
  // The person's own Stop is not a failure: a neutral notice if one ever reaches the screen.
  REQUEST_CANCELLED: STOPPED,
  CANCELLED: STOPPED,
  GATEWAY_CANCELLED: STOPPED,
  // One kind each: what to do differs.
  CHAT_TURN_IN_PROGRESS: { group: "inProgress" },
  GATEWAY_MODEL_REFUSAL: { group: "modelDeclined" },
  // The model gateway needs its operator; the notice names the kind in plain words.
  GATEWAY_AUTHENTICATION: { group: "gatewaySignIn" },
  GATEWAY_PROXY_UNREACHABLE: { group: "proxyUnreachable" },
  GATEWAY_PROXY_AUTH_REQUIRED: { group: "proxySignIn" },
  GATEWAY_PROXY_EGRESS_FAILED: { group: "proxyFailed" },
  GATEWAY_PROXY_BLOCKED_BY_POLICY: { group: "proxyBlocked" },
  GATEWAY_TLS_CA_FAILURE: { group: "gatewayCertificate" },
  GATEWAY_CONFIG_CHANGED: { group: "configChanged" },
  GATEWAY_CONFIG_INVALID: { group: "configInvalid" },
  GATEWAY_UNKNOWN_MODEL: { group: "modelUnavailable" },
  NO_MODEL: { group: "noModel" },
  // The request cannot be sent as it is.
  PAYLOAD_TOO_LARGE: { group: "tooLarge" },
  CONVERSATION_UNSUPPORTED_MODALITY: { group: "unsupported" },
  CONVERSATION_UNSUPPORTED_FILE_TYPE: { group: "unsupported" },
  SKILL_SURFACE_UNSUPPORTED: { group: "unsupported" },
  INVALID_PATH: { group: "invalidPath" },
  PATH_NOT_FOUND: { group: "invalidPath" },
  PATH_NOT_DIRECTORY: { group: "invalidPath" },
  // The selection changed under the person: reloading shows the current one.
  SKILL_SELECTION_CHANGED: RELOAD,
  PROJECT_IDENTITY_CHANGED: RELOAD,
  CHAT_TURN_IDEMPOTENCY_CONFLICT: RELOAD,
  CHAT_CLOSED: { group: "chatClosed" },
  NOT_APPLIABLE: { group: "regenerateRefused" },
  // Everything else: the generic title and remedy, with the server's own sentence and the support ID.
  INTERNAL: OTHER,
  BAD_REQUEST: OTHER,
  INVALID_REQUEST: OTHER,
  NOT_FOUND: OTHER,
  FORBIDDEN: OTHER,
  CONFLICT: OTHER,
  GATEWAY_ERROR: OTHER,
  FORBIDDEN_HOST: OTHER,
  FORBIDDEN_CSRF: OTHER,
  UNSUPPORTED_MEDIA_TYPE: OTHER,
  METHOD_NOT_ALLOWED: OTHER,
  GIT_CHANGE_APPLY_READER_UNAUTHORIZED: OTHER,
  GIT_CHANGE_APPLY_REMOTE_UNRESOLVED: OTHER,
  GIT_CHANGE_APPLY_REPOSITORY_UNAVAILABLE: OTHER,
  GIT_CHANGE_APPLY_UNAVAILABLE: OTHER,
  GIT_CHANGE_APPLY_UNKNOWN_PROPOSAL: OTHER,
  GIT_CHANGE_APPROVE_UNKNOWN_PROPOSAL: OTHER,
  GIT_CHANGE_DESCRIPTION_AUTHORITY_DENIED: OTHER,
  GIT_CHANGE_DESCRIPTION_UNAVAILABLE: OTHER,
  GIT_CHANGE_REVIEW_UNKNOWN_PROPOSAL: OTHER,
  GIT_CHANGE_SCOPE_NOT_FOUND: OTHER,
  // The Jira cards word these through their own surface until each gets its own text.
  CHAT_WRITE_APPROVAL_UNAVAILABLE: OTHER,
  VALIDATION_FAILED: OTHER,
  JIRA_DRAFT_UNAVAILABLE: OTHER,
  JIRA_HUMAN_INPUT_UNAVAILABLE: OTHER,
  APPROVAL_NOT_FOUND: OTHER,
  CREDENTIAL_NOT_FOUND: OTHER,
  ATLASSIAN_CONNECTORS_UNAVAILABLE: OTHER,
  // A notice of its own (GATEWAY_ERROR_KEYS above, CODE_MESSAGE_KEYS, or the clarification title).
  GATEWAY_CONTEXT_OVERFLOW: OWN,
  GATEWAY_ATTEMPT_ADMISSION_DENIED: OWN,
  GATEWAY_TIMEOUT: OWN,
  GATEWAY_CALLER_DEADLINE: OWN,
  GATEWAY_OUTPUT_EXHAUSTED: OWN,
  DESKTOP_CHAT_STREAM_STALLED: OWN,
  CONVERSATION_OVERSIZED_CONTEXT: OWN,
  CONVERSATION_IMAGE_UNAVAILABLE: OWN,
  CONVERSATION_UNAVAILABLE_MODEL: OWN,
  CONVERSATION_MODEL_NOT_READY: OWN,
  JIRA_AUTHENTICATION_FAILED: OWN,
  JIRA_POD_UNAVAILABLE: OWN,
  JIRA_POD_VERIFICATION_REQUIRED: OWN,
  JIRA_POD_CONNECTION_CHANGED: OWN,
  JIRA_POD_UNSUPPORTED_VERSION: OWN,
  KNOWLEDGE_POD_UNAVAILABLE: OWN,
  KNOWLEDGE_STORE_UNAVAILABLE: OWN,
  GROUNDING_SCOPE_CHANGED: OWN,
  CLARIFICATION_NEEDED: OWN,
  // Never shown to a person: the client falls back before any notice (the buffered request, pinned by
  // the StreamingUnavailableError fallback tests in lib/api.test.ts).
  STREAMING_UNSUPPORTED: { neverShown: "the client falls back to the buffered request" },
};

function groupKeyOf(group: ErrorGroup, part: keyof GatewayErrorKeys): ErrorTextKey | undefined {
  if (part === "message" && GROUPS_KEEPING_SERVER_MESSAGE.has(group)) return undefined;
  return `chat.error.group.${group}.${part}` as ErrorTextKey;
}

function groupKeysForCode(
  code: string | undefined,
  part: keyof GatewayErrorKeys,
): ErrorTextKey | undefined {
  if (code === undefined) return undefined;
  const entry = (CHAT_ERROR_CODE_TABLE as Readonly<Record<string, ErrorCodeEntry | undefined>>)[
    code
  ];
  return entry !== undefined && "group" in entry ? groupKeyOf(entry.group, part) : undefined;
}

// Signals of the session whose sentence is already in the person's language; they only need a title.
const SESSION_TITLE_KEYS: Readonly<Record<string, ErrorTextKey>> = {
  MODEL_NOT_READY: "chat.error.modelNotReady.title",
  MODEL_CHECK_COOLDOWN: "chat.error.modelHeld.title",
  MODEL_CHECKING: "chat.error.modelChecking.title",
  DRAFT_ATTACHMENTS_UNSAVED: "chat.error.attachmentsUnsaved.title",
  ATTACHMENT_CLEANUP_DEFERRED: "chat.error.attachmentCleanup.title",
  SKILL_SELECTION_UNAVAILABLE: "chat.error.skillSelection.title",
};

/** The level of a notice (design-system/messages.html#mapping). */
export type NoticeLevel = "hint" | "info" | "warn" | "danger";

const CODE_LEVELS: Readonly<Record<string, NoticeLevel>> = {
  // Not set up yet.
  NO_MODEL: "hint",
  // The person stopped it, or the previous answer is still being written: nothing failed.
  REQUEST_CANCELLED: "info",
  CANCELLED: "info",
  GATEWAY_CANCELLED: "info",
  CHAT_TURN_IN_PROGRESS: "info",
  // Goes on by itself: a check that runs, a copy that expires.
  MODEL_CHECKING: "info",
  ATTACHMENT_CLEANUP_DEFERRED: "info",
  // Waits on the person: another model, a check, a shorter or a clearer question.
  MODEL_SELECTION_HELD: "warn",
  MODEL_SELECTION_REMOVED: "warn",
  MODEL_NOT_READY: "warn",
  MODEL_CHECK_COOLDOWN: "warn",
  DRAFT_ATTACHMENTS_UNSAVED: "warn",
  CONVERSATION_MODEL_NOT_READY: "warn",
  GATEWAY_CONTEXT_OVERFLOW: "warn",
  CLARIFICATION_NEEDED: "warn",
};

/** Red is earned: only a code without a calmer meaning is a failure. */
export function noticeLevel(code: string | undefined): NoticeLevel {
  return (code === undefined ? undefined : CODE_LEVELS[code]) ?? "danger";
}

/** Setup states the app itself knows: no request failed, so there is nothing to report or quote. */
const SETUP_CODES: ReadonlySet<string> = new Set([
  "NO_MODEL",
  "MODEL_SELECTION_HELD",
  "MODEL_SELECTION_REMOVED",
  "MODEL_NOT_READY",
  "MODEL_CHECK_COOLDOWN",
  "MODEL_CHECKING",
  "DRAFT_ATTACHMENTS_UNSAVED",
  "ATTACHMENT_CLEANUP_DEFERRED",
]);

export function isSetupNotice(notice: UserErrorNotice): boolean {
  return notice.correlationId === undefined && SETUP_CODES.has(notice.code ?? "");
}

// Codes whose server text is English-only but whose notice needs no separate title or remediation:
// the localized message already names the remedy.
export const CODE_MESSAGE_KEYS: Readonly<Record<string, ErrorTextKey>> = {
  CONVERSATION_OVERSIZED_CONTEXT: "chat.error.attachmentOversized.message",
  CONVERSATION_IMAGE_UNAVAILABLE: "chat.error.imageUnavailable.message",
};

function gatewayErrorText(
  code: string | undefined,
  part: keyof GatewayErrorKeys,
): string | undefined {
  const own = code === undefined ? undefined : GATEWAY_ERROR_KEYS[code]?.[part];
  const key = own ?? groupKeysForCode(code, part);
  if (key !== undefined) return errorTextForSelectedLocale(key);
  const messageKey = part === "message" && code !== undefined ? CODE_MESSAGE_KEYS[code] : undefined;
  return messageKey === undefined ? undefined : errorTextForSelectedLocale(messageKey);
}

// The server words a clarification in German. Another language gets the same statement from here.
const CLARIFICATION_REASONS: readonly (readonly [RegExp, ErrorTextKey])[] = [
  [/enthält nichts Durchsuchbares/u, "chat.error.clarification.empty"],
  [/konnte nicht durchsucht werden/u, "chat.error.clarification.unsearchable"],
  [/braucht mehr Kontext/u, "chat.error.clarification.message"],
];

function clarificationText(message: string, code: string | undefined): string | undefined {
  if (!isClarificationNeeded(code) || readStoredLocale() === "de") return undefined;
  const reason = CLARIFICATION_REASONS.find(([pattern]) => pattern.test(message));
  if (reason === undefined) return undefined;
  // The planner's own questions behind the lead-in are English already; they stay.
  const examples = /Zum Beispiel: (".+")$/u.exec(message)?.[1]?.replaceAll('" oder "', '" or "');
  const lead = errorTextForSelectedLocale(reason[1]);
  return examples === undefined
    ? lead
    : `${lead} ${errorTextForSelectedLocale("chat.error.clarification.examples")} ${examples}`;
}

function friendlyMessageForCode(
  message: string,
  code: string | undefined,
  fallback: string,
): string {
  const own = gatewayErrorText(code, "message") ?? clarificationText(message, code);
  if (own !== undefined) return own;
  return message.length > 0 ? message : fallback;
}

function titleForError(message: string, code: string | undefined): string {
  if (isClarificationNeeded(code)) {
    return errorTextForSelectedLocale("chat.error.clarification.title");
  }
  if (isTooBroadRepositoryQuestion(message, code)) {
    return errorTextForSelectedLocale("chat.error.title.tooBroad");
  }
  const gateway = gatewayErrorText(code, "title");
  if (gateway !== undefined) return gateway;
  const session = code === undefined ? undefined : SESSION_TITLE_KEYS[code];
  if (session !== undefined) return errorTextForSelectedLocale(session);
  return errorTextForSelectedLocale(
    code === undefined ? "chat.error.title.unknown" : "chat.error.title.request",
  );
}

function remediationForError(message: string, code: string | undefined): string | undefined {
  if (isClarificationNeeded(code)) {
    return errorTextForSelectedLocale("chat.error.clarification.remediation");
  }
  if (isTooBroadRepositoryQuestion(message, code)) {
    return errorTextForSelectedLocale("chat.error.title.tooBroad.remediation");
  }
  const gateway = gatewayErrorText(code, "remediation");
  if (gateway !== undefined) return gateway;
  return undefined;
}

export function formatUserError(error: unknown, fallback: string): string {
  if (error instanceof ApiError && error.code === BROWSER_SESSION_LOST_CODE) return error.message;
  if (error instanceof ApiError) {
    const message = friendlyMessageForCode(
      sanitizeMessage(error.message.trim()),
      error.code,
      fallback,
    );
    return appendSupportId(`${message} (${error.code})`, error.correlationId);
  }
  if (error instanceof Error && error.message.trim().length > 0) {
    return sanitizeMessage(error.message.trim());
  }
  return fallback;
}

// S3358 — a caught value may be a plain string, an Error, or anything else (unknown throw).
function rawErrorMessage(error: unknown): string {
  if (typeof error === "string") return error.trim();
  if (error instanceof Error) return error.message.trim();
  return "";
}

export function toUserErrorNotice(error: unknown, fallback: string): UserErrorNotice {
  if (error instanceof ApiError) {
    const message = friendlyMessageForCode(
      sanitizeMessage(error.message.trim()),
      error.code,
      fallback,
    );
    return {
      title: titleForError(message, error.code),
      message,
      code: error.code,
      remediation: remediationForError(message, error.code),
      correlationId: error.correlationId,
    };
  }
  const rawMessage = rawErrorMessage(error);
  const withoutSupportId = extractTrailingSupportId(sanitizeMessage(rawMessage || fallback));
  const formatted = parseFormattedMessage(withoutSupportId.message);
  return {
    title: titleForError(formatted.message, formatted.code),
    message:
      gatewayErrorText(formatted.code, "message") ??
      clarificationText(formatted.message, formatted.code) ??
      formatted.message,
    code: formatted.code,
    remediation: remediationForError(formatted.message, formatted.code),
    correlationId: withoutSupportId.correlationId,
  };
}
