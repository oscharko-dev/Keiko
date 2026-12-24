import type { ConnectorMutationOutcome } from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  JIRA_MUTATION_OPERATIONS,
  JIRA_MUTATION_OUTCOMES,
} from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import { invalidRequest, MutationJournalError } from "./errors.js";
import type {
  ChatToolMutationIntent,
  ChatToolMutationRecord,
  CodingToolMutationConsumer,
} from "./chatToolMutationTypes.js";
const OPERATIONS: ReadonlySet<string> = new Set(JIRA_MUTATION_OPERATIONS);
const OUTCOMES: ReadonlySet<string> = new Set(JIRA_MUTATION_OUTCOMES);
const DIGEST = /^[a-f0-9]{64}$/;
const ID = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;
function optionalDigest(value: unknown): boolean {
  return value === undefined || (typeof value === "string" && DIGEST.test(value));
}
function validConsumer(value: unknown): value is CodingToolMutationConsumer {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return (
    v.kind === "coding" &&
    typeof v.runId === "string" &&
    ID.test(v.runId) &&
    [v.sessionId, v.messageId, v.callId].every(
      (id) => typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/u.test(id),
    ) &&
    typeof v.argumentsDigest === "string" &&
    DIGEST.test(v.argumentsDigest) &&
    optionalDigest(v.mcpActionDigest)
  );
}
export function journalConflict(): MutationJournalError {
  return new MutationJournalError(
    "INVALID_REQUEST",
    "The mutation journal state conflicts with this action.",
    409,
  );
}
/** Pure validation result shared by write admission and read-only history projection. */
export function mutationIntentError(
  intent: ChatToolMutationIntent,
): MutationJournalError | undefined {
  if (
    intent.consumer !== undefined &&
    (intent.sourceKind !== "configured-mcp" || !validConsumer(intent.consumer))
  )
    return invalidRequest("Invalid coding mutation identity.");
  return mutationIdentityError(intent) ?? mutationBatchError(intent) ?? mutationSourceError(intent);
}
function mutationIdentityError(intent: ChatToolMutationIntent): MutationJournalError | undefined {
  const identifiers = [
    intent.invocationId,
    intent.chatId,
    intent.userMessageId,
    intent.actorId,
    intent.correlationId,
  ];
  if (!identifiers.every((value) => typeof value === "string" && ID.test(value)))
    return invalidRequest("Invalid mutation identity.");
  if (
    typeof intent.turnRef !== "string" ||
    intent.turnRef.length < 1 ||
    intent.turnRef.length > 256
  )
    return invalidRequest("Invalid mutation turn reference.");
  return !DIGEST.test(intent.actionDigest) || !DIGEST.test(intent.authorityDigest)
    ? invalidRequest("Invalid mutation digest.")
    : undefined;
}
/** Only the child create of an approved Jira draft belongs to a batch (#4178). */
function mutationBatchError(intent: ChatToolMutationIntent): MutationJournalError | undefined {
  if (intent.batchDigest === undefined) return undefined;
  const valid =
    DIGEST.test(intent.batchDigest) &&
    intent.sourceKind !== "configured-mcp" &&
    intent.operation === "jira.create";
  return valid ? undefined : invalidRequest("Invalid mutation batch.");
}
function isJiraSource(value: unknown): boolean {
  return value === undefined || value === "jira";
}
function validIdentifier(value: unknown): boolean {
  return typeof value === "string" && ID.test(value);
}
function mutationSourceError(intent: ChatToolMutationIntent): MutationJournalError | undefined {
  if (intent.sourceKind === "configured-mcp") {
    const absent: readonly unknown[] = [
      intent.podId,
      intent.bindingGeneration,
      intent.credentialGeneration,
    ];
    const valid =
      DIGEST.test(intent.configurationDigest) &&
      [intent.serverName, intent.toolName, intent.operation].every(validIdentifier) &&
      absent.every((value) => value === null);
    return valid ? undefined : invalidRequest("Invalid MCP mutation source.");
  }
  const valid =
    isJiraSource(intent.sourceKind) &&
    validIdentifier(intent.podId) &&
    [intent.bindingGeneration, intent.credentialGeneration].every(
      (value) => Number.isSafeInteger(value) && value > 0,
    ) &&
    OPERATIONS.has(intent.operation);
  return valid ? undefined : invalidRequest("Invalid mutation source.");
}
export function validateMutationIntent(intent: ChatToolMutationIntent): void {
  const error = mutationIntentError(intent);
  if (error !== undefined) throw error;
}

export function sameMutationIdentity(
  record: ChatToolMutationRecord,
  intent: ChatToolMutationIntent,
): boolean {
  return (
    sameMutationSource(record, intent) &&
    record.chatId === intent.chatId &&
    record.turnRef === intent.turnRef &&
    record.actorId === intent.actorId &&
    record.podId === intent.podId &&
    record.bindingGeneration === intent.bindingGeneration &&
    record.credentialGeneration === intent.credentialGeneration &&
    sameMutationAction(record, intent)
  );
}
function sameMutationAction(
  record: ChatToolMutationRecord,
  intent: ChatToolMutationIntent,
): boolean {
  return (
    record.authorityDigest === intent.authorityDigest &&
    record.actionDigest === intent.actionDigest &&
    record.batchDigest === intent.batchDigest &&
    record.operation === intent.operation
  );
}
function sameConsumer(record: ChatToolMutationRecord, intent: ChatToolMutationIntent): boolean {
  const a = record.consumer;
  const b = intent.consumer;
  if (a === undefined || b === undefined) return a === b;
  return (
    record.userMessageId === intent.userMessageId &&
    a.runId === b.runId &&
    a.sessionId === b.sessionId &&
    a.messageId === b.messageId &&
    a.callId === b.callId &&
    a.argumentsDigest === b.argumentsDigest
  );
}
function sameMutationSource(
  record: ChatToolMutationRecord,
  intent: ChatToolMutationIntent,
): boolean {
  if (!sameConsumer(record, intent)) return false;
  if (record.sourceKind !== "configured-mcp") return intent.sourceKind !== "configured-mcp";
  return (
    intent.sourceKind === "configured-mcp" &&
    record.configurationDigest === intent.configurationDigest &&
    record.serverName === intent.serverName &&
    record.toolName === intent.toolName
  );
}
export function mutationAcknowledged(record: ChatToolMutationRecord): boolean {
  return record.sourceKind === "configured-mcp"
    ? record.protocolOutcome === "success"
    : acknowledgedStatus(record.httpStatus);
}
export function mutationHasResponse(record: ChatToolMutationRecord): boolean {
  return (
    record.httpStatus !== null ||
    (record.sourceKind === "configured-mcp" && record.protocolOutcome !== null)
  );
}
export function acknowledgedStatus(status: number | null): boolean {
  return status !== null && status >= 200 && status < 300;
}
// A local refusal before dispatch proves that this invocation caused no remote effect, and so does
// a Jira client error that carries Jira's own error document (see `definitiveRejectionStatus`).
const UNSTARTED: ReadonlySet<ConnectorMutationOutcome> = new Set(["not-dispatched", "rejected"]);
const ACKNOWLEDGED: ReadonlySet<ConnectorMutationOutcome> = new Set([
  "succeeded",
  "succeeded-unconfirmed",
]);
const UNKNOWN: ReadonlySet<ConnectorMutationOutcome> = new Set(["unknown"]);
const UNKNOWN_OR_REJECTED: ReadonlySet<ConnectorMutationOutcome> = new Set(["unknown", "rejected"]);
// A timeout, a conflict and a rate limit say nothing about whether the request was applied.
const AMBIGUOUS_CLIENT_STATUSES: ReadonlySet<number> = new Set([408, 409, 429]);
/**
 * Whether a Jira answer can be a definitive rejection (#4176). Data Center validates a whole request
 * before it applies anything, so a client error with Jira's own error document applied nothing and
 * the model may correct and retry in the same turn. The status is necessary, not sufficient: the
 * caller must also hold a parsable error document (`errors` or `errorMessages`). A 4xx without one,
 * the ambiguous 4xx above, a 5xx and every lost answer stay uncertain (#2953: no automatic replay).
 */
export function definitiveRejectionStatus(status: number | null): boolean {
  return status !== null && status >= 400 && status < 500 && !AMBIGUOUS_CLIENT_STATUSES.has(status);
}
/**
 * A configured-MCP record holds no HTTP status. One without a protocol answer can still be a
 * rejection when the composing caller claims it: only Keiko's own Jira Pod provider does, holding
 * Jira's definitive status and error document (#4905).
 */
function jiraRejectionPossible(record: ChatToolMutationRecord): boolean {
  return record.sourceKind === "configured-mcp"
    ? record.protocolOutcome === null
    : definitiveRejectionStatus(record.httpStatus);
}
function allowedOutcomes(
  record: ChatToolMutationRecord,
  errorDocument: boolean,
): ReadonlySet<ConnectorMutationOutcome> {
  if (record.phase === "prepared") return UNSTARTED;
  if (mutationAcknowledged(record)) return ACKNOWLEDGED;
  // Status alone cannot prove absence of effects: a proxy can replace a response after commit. Only
  // the composing caller, holding Jira's parsable error document, may claim a definitive rejection.
  return errorDocument && jiraRejectionPossible(record) ? UNKNOWN_OR_REJECTED : UNKNOWN;
}
export function validateMutationSettlement(
  record: ChatToolMutationRecord,
  outcome: ConnectorMutationOutcome,
  errorDocument = false,
): void {
  if (!OUTCOMES.has(outcome)) throw invalidRequest("Invalid mutation outcome.");
  if (record.phase === "settled") {
    if (record.outcome !== outcome) throw journalConflict();
    return;
  }
  if (!allowedOutcomes(record, errorDocument).has(outcome)) throw journalConflict();
}

/** A rejection needs no response, or a response that can be Jira's definitive refusal. */
function rejectionSettled(record: ChatToolMutationRecord): boolean {
  return !mutationHasResponse(record) || jiraRejectionPossible(record);
}
function settledOutcome(record: ChatToolMutationRecord): ConnectorMutationOutcome | undefined {
  switch (record.outcome) {
    case "succeeded":
    case "succeeded-unconfirmed":
      return mutationAcknowledged(record) ? record.outcome : undefined;
    case "not-dispatched":
      return !mutationHasResponse(record) ? record.outcome : undefined;
    case "rejected":
      return rejectionSettled(record) ? record.outcome : undefined;
    case "unknown":
      return mutationAcknowledged(record) ? undefined : record.outcome;
    default:
      return undefined;
  }
}

function validHttpStatus(status: number | null): boolean {
  return status === null || (Number.isInteger(status) && status >= 100 && status <= 599);
}

export function observedChatToolMutationOutcome(
  record: ChatToolMutationRecord,
): ConnectorMutationOutcome | undefined {
  if (!validHttpStatus(record.httpStatus)) return undefined;
  if (record.phase === "settled") return settledOutcome(record);
  if (record.outcome !== null) return undefined;
  switch (record.phase) {
    case "prepared":
      return !mutationHasResponse(record) ? "not-dispatched" : undefined;
    case "dispatched":
      return mutationAcknowledged(record) ? undefined : "unknown";
    case "acknowledged":
      return mutationAcknowledged(record) ? "succeeded-unconfirmed" : undefined;
    default:
      return undefined;
  }
}
