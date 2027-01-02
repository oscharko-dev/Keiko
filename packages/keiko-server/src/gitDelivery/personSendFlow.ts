// The one order in which a person's own push or pull request is read, confirmed and sent. Both ways
// share it, so neither can skip a step: standing, held checkout, facts again, approval, dispatch.
import type { GitDeliveryApprovalRequirement } from "@oscharko-dev/keiko-contracts";
import type { GitPersonSendRefusal } from "@oscharko-dev/keiko-contracts/runtime/git-person-send";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import type { GitWorktreeSnapshot } from "@oscharko-dev/keiko-tools";
import type { WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import type { UiHandlerDeps } from "../deps.js";
import { processServerLogSink } from "../process-log-sink.js";
import type { RouteContext, RouteResult } from "../routes.js";
import { approvedDeliveryResult } from "./approvalResult.js";
import {
  resolveGitDeliveryApprovalRequirement,
  type GitDeliveryApprovalBinding,
  type GitDeliveryApprovalStore,
  type ParsedGitDeliveryApprovalRequest,
} from "./approvalStore.js";
import { markingReadFailure, readWorktreeSnapshotFor } from "./execution.js";
import type { PersonReviewContext } from "./personPushReview.js";
import {
  checkoutRefusal,
  holdCheckoutForPerson,
  logPersonSendRefused,
  personSendGuard,
  personSendRefused,
  type PersonSendOperation,
  type PersonSendStanding,
} from "./personSend.js";
import type { GitDeliveryAuthorityContinuityDenialCapture } from "./requestPreparation.js";

interface PersonSendSeams {
  readonly activityLog?: ServerLogSink | undefined;
  readonly approvalStore?: GitDeliveryApprovalStore | undefined;
  readonly now?: (() => number) | undefined;
  readonly snapshotReader?:
    ((workspace: WorkspaceInfo) => Promise<GitWorktreeSnapshot>) | undefined;
}

export interface PersonSendRequest<Seams extends PersonSendSeams, Command> {
  readonly ctx: RouteContext;
  readonly deps: UiHandlerDeps;
  readonly seams: Seams;
  readonly workspace: WorkspaceInfo;
  readonly projectId: string;
  readonly correlationId: string;
  readonly command: Command;
  /** Asked once per request, so a session renewed meanwhile does not end this send. */
  readonly standing: PersonSendStanding;
  /** The digest of the review the person confirmed; absent when they confirmed nothing. */
  readonly reviewDigest?: string | undefined;
}

export interface PersonSendReview {
  readonly digest: string;
  readonly refusal?: GitPersonSendRefusal | undefined;
}

export interface PersonSendGuards {
  readonly beforeRemoteDispatch: () => boolean;
  readonly authorityDenialCapture: GitDeliveryAuthorityContinuityDenialCapture;
  /** Ends the dispatch for a reason the standing does not know, before anything was sent. */
  readonly refuseDispatch: (refusal: GitPersonSendRefusal) => void;
  /** For what is written locally afterwards: a refusal there says nothing about what already went. */
  readonly afterDispatch: () => boolean;
}

/** What differs between the two: which facts are shown, and what is dispatched. */
export interface PersonSendKind<
  Seams extends PersonSendSeams,
  Command,
  Facts extends { readonly review: PersonSendReview },
> {
  readonly operation: PersonSendOperation;
  readonly approval: "push" | "pr";
  readonly read: (
    context: PersonReviewContext,
    request: PersonSendRequest<Seams, Command>,
    snapshot: GitWorktreeSnapshot,
  ) => Promise<Facts>;
  /** The redacted answer body of the dispatch. */
  readonly dispatch: (
    request: PersonSendRequest<Seams, Command>,
    facts: Facts,
    approval: GitDeliveryApprovalRequirement,
    guards: PersonSendGuards,
  ) => Promise<unknown>;
}

/** The governed dispatch failed and already wrote its own failure line. */
export class PersonSendDispatchError extends Error {
  constructor(cause: unknown) {
    super("git-person-send-dispatch-failed", { cause });
    this.name = "PersonSendDispatchError";
  }
}

interface AnyFacts {
  readonly review: PersonSendReview;
}

type Confirmed<Facts> = { readonly facts: Facts } | { readonly refusal: GitPersonSendRefusal };

const APPROVAL_MINTED = {
  push: "git.delivery.push.approval.minted",
  pr: "git.delivery.pr.approval.minted",
} as const;

type AnyRequest = PersonSendRequest<PersonSendSeams, unknown>;

function sinkOf({ seams }: AnyRequest): ServerLogSink {
  return seams.activityLog ?? processServerLogSink();
}

function reviewContext(request: AnyRequest): PersonReviewContext {
  const { deps, workspace, correlationId } = request;
  return { deps, workspace, correlationId, sink: sinkOf(request) };
}

function refuse(
  operation: PersonSendOperation,
  request: AnyRequest,
  phase: "approve" | "send" | "dispatch",
  refusal: GitPersonSendRefusal,
): RouteResult {
  logPersonSendRefused(sinkOf(request), request.ctx.correlationId, { operation, phase, refusal });
  return personSendRefused(refusal);
}

/** The facts the window shows, with the one reason that stops the send, if any. */
export async function reviewPersonSend<
  Seams extends PersonSendSeams,
  Command,
  Facts extends AnyFacts,
>(
  kind: PersonSendKind<Seams, Command, Facts>,
  request: PersonSendRequest<Seams, Command>,
  snapshot: GitWorktreeSnapshot,
): Promise<Facts> {
  const facts = await markingReadFailure(kind.read(reviewContext(request), request, snapshot));
  const refusal =
    request.standing.refusal() ??
    checkoutRefusal(request.deps, request.workspace) ??
    facts.review.refusal;
  if (refusal === undefined) return facts;
  logPersonSendRefused(sinkOf(request), request.ctx.correlationId, {
    operation: kind.operation,
    phase: "review",
    refusal,
  });
  return { ...facts, review: { ...facts.review, refusal } };
}

// Derives the facts again and compares them with what the person confirmed. A changed fact outranks
// its own reason: the person looks again and then reads that reason in the new review.
async function confirmedFacts<Seams extends PersonSendSeams, Command, Facts extends AnyFacts>(
  kind: PersonSendKind<Seams, Command, Facts>,
  request: PersonSendRequest<Seams, Command>,
): Promise<Confirmed<Facts>> {
  const { seams, workspace, correlationId, reviewDigest } = request;
  if (reviewDigest === undefined) return { refusal: "confirmation-required" };
  const now = seams.now ?? Date.now;
  const snapshot = await readWorktreeSnapshotFor(workspace, seams, now, correlationId);
  const facts = await markingReadFailure(kind.read(reviewContext(request), request, snapshot));
  if (facts.review.digest !== reviewDigest) return { refusal: "changed" };
  return facts.review.refusal === undefined ? { facts } : { refusal: facts.review.refusal };
}

type ApprovedCommand = GitDeliveryApprovalBinding["command"];

// One use, for exactly this command and every fact the person read. No run identity is made up.
function approvalBinding<Seams extends PersonSendSeams, Command extends ApprovedCommand>(
  { operation, approval }: Pick<PersonSendKind<Seams, Command, AnyFacts>, "operation" | "approval">,
  { projectId, command, reviewDigest }: PersonSendRequest<Seams, Command>,
): GitDeliveryApprovalBinding {
  return {
    projectId,
    operation: approval,
    command,
    proposalId: `person-${operation}:${reviewDigest ?? ""}`,
  };
}

export async function approvePersonSend<
  Seams extends PersonSendSeams,
  Command extends ApprovedCommand,
  Facts extends AnyFacts,
>(
  kind: PersonSendKind<Seams, Command, Facts>,
  request: PersonSendRequest<Seams, Command>,
): Promise<RouteResult> {
  const { operation, approval } = kind;
  const standing = request.standing.refusal();
  if (standing !== undefined) return refuse(operation, request, "approve", standing);
  const confirmed = await confirmedFacts(kind, request);
  if ("refusal" in confirmed) return refuse(operation, request, "approve", confirmed.refusal);
  return approvedDeliveryResult(request.deps, request.seams, request.correlationId, {
    op: APPROVAL_MINTED[approval],
    operation: approval,
    binding: approvalBinding(kind, request),
    origin: { source: "local-user" },
  });
}

export async function sendPersonSend<
  Seams extends PersonSendSeams,
  Command extends ApprovedCommand,
  Facts extends AnyFacts,
>(
  kind: PersonSendKind<Seams, Command, Facts>,
  request: PersonSendRequest<Seams, Command>,
  approval: ParsedGitDeliveryApprovalRequest,
): Promise<RouteResult> {
  const standing = request.standing.refusal();
  if (standing !== undefined) return refuse(kind.operation, request, "send", standing);
  // Held before the approval is spent and until the send settled, so no run starts in between.
  const held = holdCheckoutForPerson(request.deps, request.workspace);
  if (held === "checkout-busy") return refuse(kind.operation, request, "send", held);
  try {
    return await sendHeld(kind, request, approval);
  } finally {
    held.release();
  }
}

async function sendHeld<
  Seams extends PersonSendSeams,
  Command extends ApprovedCommand,
  Facts extends AnyFacts,
>(
  kind: PersonSendKind<Seams, Command, Facts>,
  request: PersonSendRequest<Seams, Command>,
  approval: ParsedGitDeliveryApprovalRequest,
): Promise<RouteResult> {
  const { operation } = kind;
  const confirmed = await confirmedFacts(kind, request);
  if ("refusal" in confirmed) return refuse(operation, request, "send", confirmed.refusal);
  const granted = resolveGitDeliveryApprovalRequirement(approval, {
    store: request.seams.approvalStore,
    binding: approvalBinding(kind, request),
    nowMs: (request.seams.now ?? Date.now)(),
  });
  if (granted?.required !== true)
    return refuse(operation, request, "send", "confirmation-required");
  return dispatchPersonSend(kind, request, confirmed.facts, granted);
}

async function dispatchPersonSend<Seams extends PersonSendSeams, Command, Facts extends AnyFacts>(
  kind: PersonSendKind<Seams, Command, Facts>,
  request: PersonSendRequest<Seams, Command>,
  facts: Facts,
  approval: GitDeliveryApprovalRequirement,
): Promise<RouteResult> {
  const { ctx, deps, standing } = request;
  const guarded = { ctx, operation: kind.operation, standing, sink: sinkOf(request) };
  const denial: GitDeliveryAuthorityContinuityDenialCapture = {};
  const guards: PersonSendGuards = {
    beforeRemoteDispatch: personSendGuard({ ...guarded, phase: "dispatch", denial }),
    authorityDenialCapture: denial,
    refuseDispatch: (refusal) => {
      denial.result ??= refuse(kind.operation, request, "dispatch", refusal);
    },
    afterDispatch: personSendGuard({ ...guarded, phase: "tracking" }),
  };
  const body = await kind.dispatch(request, facts, approval, guards).catch((error: unknown) => {
    throw new PersonSendDispatchError(error);
  });
  return denial.result ?? { status: 200, body: deps.redactor(body) };
}
