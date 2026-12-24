import {
  isJiraIssueLinkWrite,
  JIRA_ISSUE_LINKS_MAX,
  JIRA_ISSUE_LINKS_PER_REQUEST_MAX,
  JiraAcknowledgedMutationError,
  type AtlassianHttpBodyPort,
  type AtlassianHttpBodyRequest,
  type AtlassianHttpRequest,
} from "@oscharko-dev/keiko-connectors";
import type {
  JiraMutationAttempt,
  JiraMutationOutcome,
} from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import type { ManagedMcpToolResult } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import type {
  JiraChatToolMutationIntent as ChatToolMutationIntent,
  ChatToolMutationLocalRefusal,
  ChatToolMutationRecord,
  ChatToolMutationSettleEvidence,
  ChatToolMutationStore,
} from "./chatToolMutationTypes.js";
import { definitiveRejectionStatus } from "./chatToolMutationState.js";
import type { AtlassianHttpLifecycleOptions as HttpLifecycle } from "../httpRequestLifecycle.js";
type AtlassianHttpLifecycleOptions = Omit<HttpLifecycle, "reportObservationFailure">;
import {
  jiraAttemptToolResult,
  jiraLinkCounts,
  jiraMutationToolResult as result,
  validJiraMutationAttempt,
} from "@oscharko-dev/keiko-connectors/jira-mutation-result";

export interface JiraMutationExecution {
  readonly journal: ChatToolMutationStore | undefined;
  readonly intent: ChatToolMutationIntent;
  /** The custody owner keeps credentials private and composes the journal's final HTTP hooks. */
  readonly httpPortFactory: (lifecycle: AtlassianHttpLifecycleOptions) => AtlassianHttpBodyPort;
  /** Current binding, authority, approval and budget admission for metadata and confirmation reads. */
  readonly beforeEffect: () => boolean;
  /** Claim this exact mutation's approval inside the journal transaction, only before POST/PUT/DELETE. */
  readonly beforeMutation: (itemRef?: string) => boolean;
  /** Optional host admission for the provider's final primary request, in the dispatch transaction. */
  readonly beforePrimaryDispatch?: (request: AtlassianHttpBodyRequest) => boolean;
  /** Standalone retry receipts can distinguish interrupted dispatch and acknowledgement. */
  readonly reportUnsettledOutcome?: boolean;
  readonly recordFailure: (correlationId: string, error: unknown) => void;
  readonly recordAttempt: (
    correlationId: string,
    operation: ChatToolMutationIntent["operation"],
    attempt: JiraMutationAttempt,
  ) => void;
  readonly execute: (
    http: AtlassianHttpBodyPort,
    lifecycle: AtlassianHttpLifecycleOptions,
  ) => Promise<JiraMutationAttempt>;
}
const FAILED: JiraMutationAttempt = { ok: false, reason: "unavailable" };
interface MutationObservation {
  readonly attempt: JiraMutationAttempt;
  readonly writeAttempted: boolean;
}
interface MutationTransport {
  readonly http: AtlassianHttpBodyPort;
  readonly lifecycle: AtlassianHttpLifecycleOptions;
  readonly writeAttempted: boolean;
}
function confirmed(value: unknown): boolean {
  return value === true;
}
function observedOutcome(record: ChatToolMutationRecord | undefined): JiraMutationOutcome {
  if (record === undefined) return "unknown";
  if (record.outcome !== null) return record.outcome;
  if (record.phase === "prepared") return "not-dispatched";
  return record.phase === "acknowledged" ? "succeeded-unconfirmed" : "unknown";
}
function replayOutcome(
  record: ChatToolMutationRecord,
  reportUnsettled: boolean,
): JiraMutationOutcome | "pending" {
  if (reportUnsettled && record.phase !== "prepared") return observedOutcome(record);
  return record.outcome ?? "pending";
}

function admitPrimaryDispatch(
  input: JiraMutationExecution,
  request: AtlassianHttpBodyRequest,
): boolean {
  const { beforeEffect, beforePrimaryDispatch, beforeMutation } = input;
  return (
    confirmed(beforeEffect()) &&
    (beforePrimaryDispatch === undefined || confirmed(beforePrimaryDispatch(request))) &&
    confirmed(beforeMutation())
  );
}

/**
 * Jira takes one `issuelinks` operation per create/edit, so a request with several links is that
 * request plus one `POST /rest/api/2/issueLink` per further link (#4176). Those calls are the same
 * approved mutation, not new ones: they dispatch only after this invocation's own write was
 * acknowledged, under the same current-authority and approval guards, at most once each and at
 * most the approved count. They leave the journal record as the primary write set it; a failure or
 * a lost answer leaves it acknowledged, which settles as succeeded-unconfirmed, never as a retry.
 */
function mutationTransport(
  input: JiraMutationExecution,
  journal: ChatToolMutationStore,
): MutationTransport {
  const { intent } = input;
  let furtherLinks = 0;
  let continuing = false;
  let writeAttempted = false;
  const admitsContinuation = (request: AtlassianHttpRequest | AtlassianHttpBodyRequest): boolean =>
    isJiraIssueLinkWrite(request) &&
    furtherLinks < JIRA_ISSUE_LINKS_MAX - JIRA_ISSUE_LINKS_PER_REQUEST_MAX &&
    journal.find(intent.invocationId)?.phase === "acknowledged";
  const lifecycle: AtlassianHttpLifecycleOptions = {
    beforeDispatch: (request): boolean => {
      if (request.method !== "GET") writeAttempted = true;
      continuing = false;
      if (request.method === "GET") return confirmed(input.beforeEffect());
      if (admitsContinuation(request)) {
        if (!confirmed(input.beforeEffect()) || !confirmed(input.beforeMutation())) return false;
        furtherLinks += 1;
        continuing = true;
        return true;
      }
      return journal.beginDispatch(intent.invocationId, () => admitPrimaryDispatch(input, request));
    },
    onResponse: (
      request: AtlassianHttpRequest | AtlassianHttpBodyRequest,
      status: number,
    ): boolean => {
      if (request.method !== "GET" && !continuing) journal.acknowledge(intent.invocationId, status);
      return true;
    },
  };
  const http = input.httpPortFactory(lifecycle);
  return {
    http: (request): ReturnType<AtlassianHttpBodyPort> => {
      if (request.method !== "GET") writeAttempted = true;
      return http(request);
    },
    lifecycle,
    get writeAttempted(): boolean {
      return writeAttempted;
    },
  };
}
async function attempt(
  input: JiraMutationExecution,
  journal: ChatToolMutationStore,
): Promise<MutationObservation> {
  const { recordFailure } = input;
  let transport: MutationTransport | undefined;
  try {
    transport = mutationTransport(input, journal);
    const result = validJiraMutationAttempt(
      await input.execute(transport.http, transport.lifecycle),
      input.intent.operation,
    );
    input.recordAttempt(input.intent.correlationId, input.intent.operation, result);
    return { attempt: result, writeAttempted: transport.writeAttempted };
  } catch (error) {
    recordFailure(input.intent.correlationId, error);
    return {
      attempt:
        error instanceof JiraAcknowledgedMutationError
          ? validJiraMutationAttempt({ ...FAILED, receipt: error.receipt }, input.intent.operation)
          : FAILED,
      writeAttempted: transport?.writeAttempted ?? false,
    };
  }
}
/**
 * Jira refused the whole request with its own error document: nothing was applied, so the turn may
 * go on and the model gets the field errors to correct. Anything less stays an uncertain write.
 */
export function jiraRejectedWithoutEffect(
  record: { readonly operation: string; readonly httpStatus: number | null },
  attempt: JiraMutationAttempt,
): boolean {
  // Only reviewed single-resource error contracts establish no effect. Bulk errors may
  // follow a partial effect, even with a structured Jira error document, and remain uncertain.
  return (
    atomicRejectionStatus(record, attempt) &&
    definitiveRejectionStatus(record.httpStatus) &&
    jiraErrorDocument(attempt)
  );
}
/**
 * Retained Jira 11.3 ScreensResource documents these single-tab no-effect failures.
 * A 401 additionally needs the existing server-owned positive identity observation;
 * error documents and the durable original HTTP status remain mandatory for settlement.
 */
function atomicRejectionStatus(
  record: { readonly operation: string; readonly httpStatus: number | null },
  attempt: JiraMutationAttempt,
): boolean {
  const operation = record.operation;
  if (
    operation === "jira.create-screen-tab" ||
    operation === "jira.rename-screen-tab" ||
    operation === "jira.delete-screen-tab"
  ) {
    if (record.httpStatus === 401) return !attempt.ok && attempt.reason === "permission-denied";
    return (
      record.httpStatus === 400 ||
      (operation === "jira.delete-screen-tab" && record.httpStatus === 412)
    );
  }
  return ATOMIC_ERROR_OPERATIONS.has(operation);
}
function jiraErrorDocument(attempt: JiraMutationAttempt): boolean {
  if (attempt.ok) return false;
  const detail = attempt.detail;
  return (detail?.fieldErrors?.length ?? 0) > 0 || (detail?.messages?.length ?? 0) > 0;
}
const ATOMIC_ERROR_OPERATIONS: ReadonlySet<string> = new Set([
  "jira.create",
  "jira.edit",
  "jira.assign",
  "jira.comment",
  "jira.update-comment",
  "jira.transition",
  "jira.attach",
  "jira.create-project",
  "jira.update-project",
  "jira.create-component",
  "jira.update-component",
  "jira.create-version",
  "jira.update-version",
  "jira.create-worklog",
  "jira.update-worklog",
  "jira.delete-worklog",
  "jira.delete-comment",
  "jira.delete-attachment",
  "jira.watch",
  "jira.unwatch",
  "jira.vote",
  "jira.unvote",
  "jira.board-create",
  "jira.sprint-create",
  "jira.sprint-update",
  "jira.epic-update",
]);
/** The outcome to settle, and whether it rests on Jira's own error document. */
function settlement(
  current: ChatToolMutationRecord | undefined,
  { attempt, writeAttempted }: MutationObservation,
): { readonly outcome: JiraMutationOutcome; readonly errorDocument: boolean } {
  if (current !== undefined) {
    if (current.phase === "prepared" && !attempt.ok)
      return {
        outcome:
          attempt.reason === "unavailable" && !writeAttempted ? "not-dispatched" : "rejected",
        errorDocument: false,
      };
    if (current.phase === "dispatched" && jiraRejectedWithoutEffect(current, attempt))
      return { outcome: "rejected", errorDocument: true };
    if (current.phase === "acknowledged" && attempt.ok)
      return { outcome: "succeeded", errorDocument: false };
  }
  return { outcome: observedOutcome(current), errorDocument: false };
}
/** Keiko's closed reason for a write that failed; the store records it only for a local refusal. */
function localRefusal(attempt: JiraMutationAttempt): ChatToolMutationLocalRefusal | undefined {
  if (attempt.ok) return undefined;
  const validation = attempt.detail?.validation;
  return { reason: attempt.reason, ...(validation === undefined ? {} : { validation }) };
}
function settlementEvidence(
  intent: ChatToolMutationIntent,
  attempt: JiraMutationAttempt,
  errorDocument: boolean,
): ChatToolMutationSettleEvidence | undefined {
  if (errorDocument) return { jiraErrorDocument: true };
  if (!attempt.ok || intent.operation !== "jira.create" || intent.batchDigest === undefined)
    return undefined;
  const { issueKey, issueId } = attempt.receipt;
  return issueKey === undefined || issueId === undefined
    ? undefined
    : { jiraDraftIssue: { issueKey, issueId } };
}
function finish(
  input: JiraMutationExecution,
  journal: ChatToolMutationStore,
  observation: MutationObservation,
): ManagedMcpToolResult {
  const { attempt } = observation;
  const current = journal.find(input.intent.invocationId);
  const { outcome, errorDocument } = settlement(current, observation);
  try {
    journal.settle(
      input.intent.invocationId,
      outcome,
      jiraLinkCounts(attempt),
      settlementEvidence(input.intent, attempt, errorDocument),
      localRefusal(attempt),
      {
        ...(attempt.descriptionConvertedHeadingCount === undefined
          ? {}
          : { descriptionConvertedHeadingCount: attempt.descriptionConvertedHeadingCount }),
        ...(attempt.descriptionProjection === undefined
          ? {}
          : { descriptionProjection: attempt.descriptionProjection }),
      },
    );
  } catch (error) {
    const { recordFailure } = input;
    recordFailure(input.intent.correlationId, error);
    return result(observedOutcome(current), "unavailable");
  }
  return jiraAttemptToolResult(outcome, attempt);
}
/** One owner composes the existing journal and HTTP port; replay never executes provider code. */
export async function executeJournaledJiraMutation(
  source: JiraMutationExecution,
): Promise<ManagedMcpToolResult> {
  const input = {
    ...source,
    intent: Object.freeze({ ...source.intent }),
  };
  const { journal, intent, recordFailure } = input;
  if (journal === undefined) return result("pending", "unavailable");
  try {
    if (!confirmed(input.beforeEffect())) return result("pending", "permission-denied");
    const preparation = journal.prepare(intent);
    if (preparation.kind === "blocked")
      return result(
        "not-dispatched",
        preparation.reason === "capacity" ? "bounds-exceeded" : "conflict",
      );
    if (preparation.kind === "replayed")
      return result(
        replayOutcome(preparation.record, input.reportUnsettledOutcome === true),
        undefined,
        {},
        true,
      );
  } catch (error) {
    recordFailure(intent.correlationId, error);
    return result("pending", "unavailable");
  }
  try {
    return finish(input, journal, await attempt(input, journal));
  } catch (error) {
    recordFailure(intent.correlationId, error);
    return result("unknown", "unavailable");
  }
}
