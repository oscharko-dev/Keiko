import type {
  AvailableCodingSafeActivityFeed,
  CodingSafeActivityGitOutcome,
  CodingSafeActivityTool,
} from "@oscharko-dev/keiko-contracts/runtime/coding-safe-activity";
import type { CodingWorkbenchRuntimeSnapshot } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import {
  isPushedDraftDeliveryPhase,
  type DraftDeliveryReason,
} from "@oscharko-dev/keiko-contracts/runtime/draft-delivery";
import type { VerifiedCommitReason } from "@oscharko-dev/keiko-contracts/runtime/verified-commit";
import { lastRequest } from "./codingWorkbenchLastRequest";

/** The steps that bring a change out of the task: a person takes each for done unless told. */
export type DeliveryStep = "commit" | "push" | "pullRequest";

export type MissedStepCause =
  | "approval-lapsed"
  | "changed"
  | "check-failed"
  | "conflicts"
  | "failed"
  | "verification-unconfirmed"
  | "verification-unreadable"
  | "verification-running"
  | "git-busy"
  | "git-refused"
  | "github-access"
  | "verified-commit-required"
  | "remote-required"
  | "github-origin-required"
  | "github-connection-required"
  | "message-rules"
  | "not-allowed"
  | "not-approved"
  | "not-reviewable"
  | "prepared"
  | "protected-branch"
  | "signing"
  | "unchecked"
  | "unconfirmed"
  | "unknown"
  | "unsaved";

export interface MissedStep {
  readonly step: DeliveryStep;
  readonly cause: MissedStepCause;
}

const COMMIT_CAUSES: Readonly<
  Record<Exclude<VerifiedCommitReason, "completed" | "restart-reconciliation">, MissedStepCause>
> = {
  "approval-required": "not-approved",
  "approval-invalid": "approval-lapsed",
  "authority-denied": "not-allowed",
  "checkout-busy": "git-busy",
  "verification-unconfirmed": "verification-unconfirmed",
  "verification-unreadable": "verification-unreadable",
  "verification-running": "verification-running",
  "verification-missing": "unchecked",
  "candidate-not-staged": "unchecked",
  "buffers-dirty": "unsaved",
  "verification-failed": "check-failed",
  "earlier-check-failed": "check-failed",
  "verification-stale": "changed",
  "candidate-drift": "changed",
  "repository-drift": "changed",
  "message-policy": "message-rules",
  "review-incomplete": "not-reviewable",
  "issue-directive": "message-rules",
  "conflict-markers": "conflicts",
  "policy-block": "not-allowed",
  "preflight-block": "git-refused",
  "execution-failed": "failed",
  "signing-failed": "signing",
  "execution-uncertain": "unconfirmed",
};

const DELIVERY_CAUSES: Readonly<
  Record<Exclude<DraftDeliveryReason, "completed" | "restart-reconciliation">, MissedStepCause>
> = {
  "approval-required": "not-approved",
  "approval-invalid": "approval-lapsed",
  "authority-denied": "not-allowed",
  "in-flight": "unconfirmed",
  "remote-drift": "changed",
  "issue-drift": "changed",
  "payload-changed": "changed",
  "provider-failed": "unconfirmed",
  "ambiguous-remote": "unconfirmed",
  "github-connection-required": "github-connection-required",
  "github-access-required": "github-access",
  "preflight-failed": "git-refused",
};

const OUTCOME_CAUSES: Readonly<Partial<Record<CodingSafeActivityGitOutcome, MissedStepCause>>> = {
  "waiting-for-approval": "not-approved",
  prepared: "prepared",
  "verification-failed": "check-failed",
  "verification-missing": "unchecked",
  "not-staged": "unchecked",
  "unsaved-changes": "unsaved",
  blocked: "not-allowed",
  "commit-protected-branch": "protected-branch",
  "verified-commit-required": "verified-commit-required",
  "remote-required": "remote-required",
  "github-origin-required": "github-origin-required",
  "github-connection-required": "github-connection-required",
  changed: "changed",
};

const EXECUTE = "keiko_git_execute";

/** What the server wrote down about a step, in this request. */
interface StepRecord {
  readonly at: number;
  readonly done: boolean;
  readonly cause: MissedStepCause | undefined;
}

function commitRecord(snapshot: CodingWorkbenchRuntimeSnapshot): StepRecord | undefined {
  const result = snapshot.verifiedCommitResult;
  if (result === undefined) return undefined;
  const { reason } = result;
  const onProtectedBranch = result.blockReason === "protected-branch";
  const named =
    reason === "completed" || reason === "restart-reconciliation"
      ? undefined
      : COMMIT_CAUSES[reason];
  return {
    at: Date.parse(result.recordedAt),
    done: result.status === "succeeded",
    cause: onProtectedBranch ? "protected-branch" : named,
  };
}

function deliveryRecord(
  snapshot: CodingWorkbenchRuntimeSnapshot,
  step: "push" | "pullRequest",
): StepRecord | undefined {
  const record = snapshot.draftDelivery;
  if (record === undefined) return undefined;
  const { phase, reason } = record;
  return {
    at: Date.parse(record.recordedAt),
    done: step === "push" ? isPushedDraftDeliveryPhase(phase) : phase === "draft-created",
    cause:
      reason === "completed" || reason === "restart-reconciliation"
        ? undefined
        : DELIVERY_CAUSES[reason],
  };
}

function stepRecord(
  snapshot: CodingWorkbenchRuntimeSnapshot,
  step: DeliveryStep,
): StepRecord | undefined {
  return step === "commit" ? commitRecord(snapshot) : deliveryRecord(snapshot, step);
}

type StepCalls = Readonly<Record<DeliveryStep, readonly CodingSafeActivityTool[]>>;

function proposalRef(tool: CodingSafeActivityTool): string | undefined {
  return tool.presentation?.gitProposalRef;
}

/**
 * The calls of each step in the request, in the order they were made. An execute names its proposal
 * only, and that one may have been made for an earlier request.
 */
function stepCalls(
  tools: readonly CodingSafeActivityTool[],
  everyTool: readonly CodingSafeActivityTool[],
): StepCalls {
  const callsOf = (name: string): readonly CodingSafeActivityTool[] => {
    const refs = new Set(
      everyTool.flatMap((tool) => (tool.tool === name ? (proposalRef(tool) ?? []) : [])),
    );
    return tools.filter(
      (tool) => tool.tool === name || (tool.tool === EXECUTE && refs.has(proposalRef(tool) ?? "")),
    );
  };
  return {
    commit: callsOf("keiko_git_commit"),
    push: callsOf("keiko_git_push"),
    pullRequest: callsOf("keiko_pull_request"),
  };
}

function completed(tool: CodingSafeActivityTool): boolean {
  return tool.state === "succeeded" && tool.presentation?.gitOutcome === "completed";
}

/** The call that decided the newest try: the execute of its proposal, else the proposal itself. */
function decidingCall(
  newest: CodingSafeActivityTool,
  calls: readonly CodingSafeActivityTool[],
): CodingSafeActivityTool {
  const ref = proposalRef(newest);
  if (ref === undefined) return newest;
  const executes = calls.filter((call) => call.tool === EXECUTE && proposalRef(call) === ref);
  return executes.find(completed) ?? executes.at(-1) ?? newest;
}

/**
 * Whether a call wrote the record: it is the first to settle after it. One record serves the push
 * and the pull request, and a call that got no further writes none; without this a pull request
 * that was never sent would be told the reason of the push, and the push would lose it.
 */
function wroteRecord(
  call: CodingSafeActivityTool,
  record: StepRecord | undefined,
  recorders: readonly CodingSafeActivityTool[],
): boolean {
  if (record === undefined) return false;
  const settledAt = Date.parse(call.occurredAt);
  return (
    settledAt >= record.at &&
    !recorders.some((other) => {
      const at = Date.parse(other.occurredAt);
      return at >= record.at && at < settledAt;
    })
  );
}

/** What the call alone says: Keiko denied it, or the closed word for how its Git step ended. */
function callCause(call: CodingSafeActivityTool): MissedStepCause {
  if (call.state === "denied") return "not-allowed";
  const outcome = call.presentation?.gitOutcome;
  return (outcome === undefined ? undefined : OUTCOME_CAUSES[outcome]) ?? "unknown";
}

function missedCause(
  call: CodingSafeActivityTool,
  written: MissedStepCause | undefined,
): MissedStepCause | undefined {
  if (call.presentation?.refusalCause !== undefined) return "not-approved";
  // The run ended in the middle of this step and says so itself, unless the step may have arrived.
  if (call.state === "cancelled") return written === "unconfirmed" ? written : undefined;
  if (call.presentation?.gitOutcome === "prepared") return "prepared";
  return written ?? callCause(call);
}

function newestTry(calls: readonly CodingSafeActivityTool[]): CodingSafeActivityTool | undefined {
  return calls.findLast(({ tool }) => tool !== EXECUTE) ?? calls.at(-1);
}

/** The step happened after the try was made: the person pushed in the Git window, for one. */
function happenedAfter(call: CodingSafeActivityTool, record: StepRecord | undefined): boolean {
  return record?.done === true && record.at >= Date.parse(call.occurredAt);
}

function missedStep(
  step: DeliveryStep,
  calls: StepCalls,
  record: StepRecord | undefined,
): MissedStep | undefined {
  const own = calls[step];
  const newest = newestTry(own);
  if (newest === undefined || happenedAfter(newest, record)) return undefined;
  const call = decidingCall(newest, own);
  const recorders = step === "commit" ? own : [...calls.push, ...calls.pullRequest];
  const written = wroteRecord(call, record, recorders) ? record : undefined;
  if (completed(call) && written?.done !== false) return undefined;
  const cause = missedCause(call, written?.cause);
  return cause === undefined ? undefined : { step, cause };
}

const DELIVERY_STEPS = ["commit", "push", "pullRequest"] as const satisfies readonly DeliveryStep[];

/**
 * The commit, push and pull request the newest request tried and that did not happen. On real
 * Windows a refused push left only green lines in view, so a person took it for done (2026-12-22).
 * What nobody tried is not reported. A later step that could not happen without an earlier one, and
 * names no cause of its own, is left to that earlier one.
 */
export function missedSteps(
  snapshot: CodingWorkbenchRuntimeSnapshot | null,
  feed: AvailableCodingSafeActivityFeed | null,
): readonly MissedStep[] {
  if (snapshot === null || feed === null || feed.runId !== snapshot.runId) return [];
  const request = lastRequest(feed);
  if (request === undefined) return [];
  const calls = stepCalls(
    request.tools,
    feed.turns.flatMap(({ tools }) => tools),
  );
  const missed = DELIVERY_STEPS.flatMap((step) => {
    const known = stepRecord(snapshot, step);
    // An older record belongs to an earlier request, or was only taken over from an earlier run.
    const record = known !== undefined && known.at >= request.startedAt ? known : undefined;
    return missedStep(step, calls, record) ?? [];
  });
  return missed.filter(({ cause }, index) => index === 0 || cause !== "unknown");
}
