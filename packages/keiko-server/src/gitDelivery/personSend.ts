// The person's own way to send from the Git window: their confirmed click in the paired browser
// stands where an accepted run's authority stands for an agent. This module says who may use it and
// keeps saying so until the last byte is about to leave.
import type {
  GitPersonSendRefusal,
  GitPersonSendRefused,
} from "@oscharko-dev/keiko-contracts/runtime/git-person-send";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import type { WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import { resolveAppSessionReadAuthority } from "../coding-app-session/appSessionReadAuthority.js";
import { correlationIdOrUnknown } from "../correlation.js";
import type { UiHandlerDeps } from "../deps.js";
import type { RouteContext, RouteResult } from "../routes.js";
import { requiresConfiguredManagedWorkspaceAuthority } from "../task-workspace/workspace-root-access.js";
import {
  logGitDeliveryAuthorityAdmission,
  type GitDeliveryAuthorityContinuityDenialCapture,
} from "./requestPreparation.js";
import { gitSendingAllowed } from "./sendingSwitch.js";

export type PersonSendOperation = "push" | "pull-request";
type PersonSendPhase = "review" | "approve" | "send" | "dispatch" | "tracking";

const PERSON_SEND_REFUSED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "git.delivery.person-send.refused",
  category: "security",
  owner: "keiko-server",
  emitter: "gitDelivery/personSend.logPersonSendRefused",
  fields: {
    operation: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["push", "pull-request"],
    },
    phase: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["review", "approve", "send", "dispatch", "tracking"],
    },
    refusal: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "switched-off",
        "session-ended",
        "task-workspace",
        "checkout-busy",
        "changed",
        "confirmation-required",
        "no-branch",
        "no-remote",
        "several-addresses",
        "address-unclear",
        "fetch-elsewhere",
        "branch-name",
        "protected-branch",
        "default-branch",
        "not-allowed",
        "server-ahead",
        "nothing-to-send",
        "github-not-connected",
        "github-not-in-pod",
        "github-unavailable",
        "send-unavailable",
        "not-github",
        "branch-not-sent",
        "base-not-allowed",
      ],
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["git-delivery-authority"],
  proofIds: ["git.delivery.person-send.refused.emitted-line"],
  releaseImpact: "patch",
});

export function logPersonSendRefused(
  sink: ServerLogSink,
  correlationId: string | undefined,
  fields: {
    readonly operation: PersonSendOperation;
    readonly phase: PersonSendPhase;
    readonly refusal: GitPersonSendRefusal;
  },
): void {
  sink.write(
    activityLogEvent(
      PERSON_SEND_REFUSED_OPERATION,
      { correlationId: correlationIdOrUnknown(correlationId), level: "info" },
      fields,
    ),
  );
}

/** Nothing left the computer: the closed reason the window turns into words. */
export function personSendRefused(refusal: GitPersonSendRefusal): RouteResult {
  const body: GitPersonSendRefused = { schemaVersion: "1", status: "refused", refusal };
  return { status: 200, body };
}

/**
 * What must hold for the person to send, asked again before every dispatch. A standing exists only
 * for the browser session that made the request; it is never inferred from a missing run.
 */
export interface PersonSendStanding {
  readonly refusal: () => GitPersonSendRefusal | undefined;
}

type StandingDeps = Pick<
  UiHandlerDeps,
  "codingAppSessionChannel" | "env" | "managedTaskWorkspaceRoot" | "store"
>;

export function personSendStanding(
  ctx: RouteContext,
  deps: StandingDeps,
  workspace: WorkspaceInfo,
): PersonSendStanding {
  const channel = deps.codingAppSessionChannel;
  const session = resolveAppSessionReadAuthority(deps, ctx.req);
  return {
    refusal: (): GitPersonSendRefusal | undefined => {
      if (!gitSendingAllowed(deps)) return "switched-off";
      if (session === undefined || channel?.isSessionLive?.(session.sessionId) !== true)
        return "session-ended";
      // A task worktree belongs to its run: only that run's accepted authority sends from it.
      if (requiresConfiguredManagedWorkspaceAuthority(deps, workspace.root))
        return "task-workspace";
      const registered = deps.store.listProjects().some(({ path }) => path === workspace.root);
      return registered ? undefined : "changed";
    },
  };
}

/**
 * The checkout held for one send, so no run starts in it. Busy: a run works or is being undone there,
 * or another Git step is under way. An Undo that is only offered does not keep anyone from sending.
 */
export type HeldCheckout = { readonly release: () => void } | "checkout-busy";

export function holdCheckoutForPerson(
  deps: Pick<UiHandlerDeps, "reserveCodingCheckoutMutation">,
  workspace: WorkspaceInfo,
): HeldCheckout {
  const reserve = deps.reserveCodingCheckoutMutation;
  // No composed run store: no run can own the checkout, as for the person's own commit.
  if (reserve === undefined) return { release: (): void => undefined };
  const release = reserve(workspace.root, { leavesFiles: true });
  return release === undefined ? "checkout-busy" : { release };
}

/** Whether the checkout is in use right now: asked for the review, held only for the send. */
export function checkoutRefusal(
  deps: Pick<UiHandlerDeps, "reserveCodingCheckoutMutation">,
  workspace: WorkspaceInfo,
): GitPersonSendRefusal | undefined {
  const held = holdCheckoutForPerson(deps, workspace);
  if (held === "checkout-busy") return held;
  held.release();
  return undefined;
}

/**
 * The last check, asked synchronously before every dispatch and before local tracking is written.
 * It latches: a standing lost once stays lost. `denial` receives the refusal of a dispatch, so the
 * evidence records a refusal and not a failed attempt; tracking has none, the push already went.
 */
export function personSendGuard(input: {
  readonly phase: "dispatch" | "tracking";
  readonly ctx: RouteContext;
  readonly operation: PersonSendOperation;
  readonly standing: PersonSendStanding;
  readonly sink: ServerLogSink;
  readonly denial?: GitDeliveryAuthorityContinuityDenialCapture | undefined;
}): () => boolean {
  const { phase, ctx, operation, standing, sink, denial } = input;
  let state: "unasked" | "admitted" | "refused" = "unasked";
  return (): boolean => {
    if (state === "refused") return false;
    const refusal = standing.refusal();
    if (refusal !== undefined) {
      state = "refused";
      if (denial !== undefined) denial.result = personSendRefused(refusal);
      logPersonSendRefused(sink, ctx.correlationId, { operation, phase, refusal });
      return false;
    }
    if (state === "unasked")
      logGitDeliveryAuthorityAdmission(ctx, operation, "continuity", sink, {
        source: "local-user",
      });
    state = "admitted";
    return true;
  };
}
