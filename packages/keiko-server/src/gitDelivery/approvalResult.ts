import type { GitDeliveryApprovalClaim } from "@oscharko-dev/keiko-contracts";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import type { UiHandlerDeps } from "../deps.js";
import { processServerLogSink } from "../process-log-sink.js";
import type { RouteResult } from "../routes.js";
import { logGitDeliveryApprovalEvent } from "./approvalEvents.js";
import {
  DEFAULT_GIT_DELIVERY_APPROVAL_STORE,
  GIT_DELIVERY_LOCAL_OPERATOR_ID,
  type GitDeliveryApprovalBinding,
  type GitDeliveryApprovalStore,
} from "./approvalStore.js";

interface ApprovedDeliveryResponseBody {
  readonly schemaVersion: "1";
  readonly approval: GitDeliveryApprovalClaim;
  readonly expiresAt: string;
}

interface ApprovedDelivery {
  readonly op: "git.delivery.push.approval.minted" | "git.delivery.pr.approval.minted";
  readonly operation: "push" | "pr";
  readonly binding: GitDeliveryApprovalBinding;
  readonly origin: string | { readonly source: "local-user" };
}

interface ApprovalSeams {
  readonly approvalStore?: GitDeliveryApprovalStore | undefined;
  readonly now?: (() => number) | undefined;
  readonly activityLog?: ServerLogSink | undefined;
}

/** Mints the one-use approval a person gave for a push or a pull request, and answers it. */
export function approvedDeliveryResult(
  deps: Pick<UiHandlerDeps, "redactor">,
  seams: ApprovalSeams,
  correlationId: string,
  approved: ApprovedDelivery,
): RouteResult {
  const store = seams.approvalStore ?? DEFAULT_GIT_DELIVERY_APPROVAL_STORE;
  const issued = store.issue({
    binding: approved.binding,
    approvedByUserId: GIT_DELIVERY_LOCAL_OPERATOR_ID,
    nowMs: (seams.now ?? Date.now)(),
  });
  logGitDeliveryApprovalEvent(
    seams.activityLog ?? processServerLogSink(),
    approved.op,
    approved.operation,
    correlationId,
    approved.origin,
  );
  const body: ApprovedDeliveryResponseBody = {
    schemaVersion: "1",
    approval: issued.approval,
    expiresAt: new Date(issued.expiresAtMs).toISOString(),
  };
  return { status: 200, body: deps.redactor(body) };
}
