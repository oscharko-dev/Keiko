import { ApiError } from "@/lib/api";
import type { WidgetMessageKey } from "@/lib/optional-widget-i18n";

/**
 * What a person can do about a failed Jira card action (#4355): the closed code the server answered
 * decides which sentence they read, so an expired approval, a rejected entry, a connection that
 * needs verifying and a rejected token are not all "it failed". A code the card does not know keeps
 * the card's own general sentence, so no failure ever reads as nothing.
 */
type JiraFailureKind =
  | "unavailable"
  | "draftGone"
  | "invalid"
  | "tooLarge"
  | "connection"
  | "authentication"
  | "unsupportedVersion";

const KIND_BY_CODE: Readonly<Record<string, JiraFailureKind>> = {
  CHAT_WRITE_APPROVAL_UNAVAILABLE: "unavailable",
  JIRA_HUMAN_INPUT_UNAVAILABLE: "unavailable",
  // A staged draft that is gone comes back only when Keiko prepares it again, never by a reload.
  JIRA_DRAFT_UNAVAILABLE: "draftGone",
  APPROVAL_NOT_FOUND: "unavailable",
  NOT_FOUND: "unavailable",
  VALIDATION_FAILED: "invalid",
  INVALID_REQUEST: "invalid",
  BAD_REQUEST: "invalid",
  PAYLOAD_TOO_LARGE: "tooLarge",
  ATLASSIAN_CONNECTORS_UNAVAILABLE: "connection",
  CREDENTIAL_NOT_FOUND: "connection",
  JIRA_POD_UNAVAILABLE: "connection",
  JIRA_POD_VERIFICATION_REQUIRED: "connection",
  JIRA_POD_CONNECTION_CHANGED: "connection",
  JIRA_POD_UNSUPPORTED_VERSION: "unsupportedVersion",
  JIRA_AUTHENTICATION_FAILED: "authentication",
};

export const JIRA_FAILURE_KEYS = {
  unavailable: "chat.jira.failure.unavailable",
  draftGone: "chat.jira.draft.unavailable",
  invalid: "chat.jira.failure.invalid",
  tooLarge: "chat.jira.failure.tooLarge",
  connection: "chat.jira.failure.connection",
  authentication: "chat.jira.failure.authentication",
  unsupportedVersion: "chat.jira.failure.unsupportedVersion",
} as const satisfies Record<JiraFailureKind, WidgetMessageKey>;

export const JIRA_FAILURE_CODES: readonly string[] = Object.keys(KIND_BY_CODE);

/** The closed code of a failed request, if it came with one. */
export function jiraFailureCode(error: unknown): string | undefined {
  return error instanceof ApiError ? error.code : undefined;
}

/** The sentence for a failed action: by its code, or the card's own general one. */
export function jiraFailureKey(
  code: string | undefined,
  general: WidgetMessageKey,
): WidgetMessageKey {
  // The code is a string from the wire: only an own key counts, so a name such as `toString` or
  // `__proto__` keeps the card's general sentence instead of resolving to an inherited member.
  if (code === undefined || !Object.hasOwn(KIND_BY_CODE, code)) return general;
  const kind = KIND_BY_CODE[code];
  return kind === undefined ? general : JIRA_FAILURE_KEYS[kind];
}

/**
 * The code a connector change may be worded by: only a Jira Pod or connection refusal. A generic
 * code (a missing Chat, a malformed request) from the same save keeps the picker's own sentence,
 * because it says nothing about Jira.
 */
export function jiraConnectorFailureCode(code: string | undefined): string | undefined {
  if (code === undefined) return undefined;
  return code.startsWith("JIRA_") ||
    code.startsWith("ATLASSIAN_") ||
    code === "CREDENTIAL_NOT_FOUND"
    ? code
    : undefined;
}
