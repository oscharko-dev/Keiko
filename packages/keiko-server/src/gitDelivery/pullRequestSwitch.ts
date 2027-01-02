// The switch that finishes a Chat pull request checkout: `git switch --create` to the commit the
// fetch brought in. It rewrites the person's checkout, so it waits for a runtime write in flight,
// never discards a file Git ignores, is not cut off after a short time (a large checkout, a
// checkout filter such as Git LFS or a slow disk takes as long as it takes), and leaves one
// body-free line in the Activity Log however it ends.
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import {
  HumanWriteGateTimeoutError,
  WorkspaceWriteWaitCancelledError,
  runHumanWorkspaceWrite,
} from "../coding-runtime/nativeWriteGate.js";
import {
  withReservedCodingCheckout,
  type ReserveCodingCheckout,
} from "../coding-runtime/codingRunAdmission.js";
import { recordWriteGateTimeout } from "../coding-runtime/opencodeRevert.js";
import type { GitProcessResult } from "../gitRoutes.js";
import { correlationIdOrUnknown } from "../correlation.js";
import { withWorkbenchCheckoutClaim } from "../workbench-checkout.js";
import { releaseAbandonedLocksBefore } from "./abandonedGitLocks.js";
import type { ChatGitWriteResult } from "./chatGitWritePlans.js";
import { logGitDeliveryNoSpawnRefusal } from "./execution.js";
import { UNTRACKED_OVERWRITE_PHRASE } from "./syncIntegration.js";

/**
 * How long the switch may take before Keiko stops it. It is a guard against a hung Git, not a
 * budget: a stop leaves the checkout half written, which is worse than waiting.
 */
export const PULL_REQUEST_SWITCH_TIMEOUT_MS = 30 * 60_000;

type SwitchStatus = "succeeded" | "blocked" | "failed";
type SwitchReason =
  | "ignored-file-overwrite"
  | "untracked-file-overwrite"
  | "timeout"
  | "git-refused"
  | "write-gate-timeout";

const SWITCH_SETTLED = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "git.delivery.pr-checkout.switched",
  category: "diagnostic",
  owner: "keiko-server",
  emitter: "gitDelivery/pullRequestSwitch.recordSwitch",
  fields: {
    status: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["succeeded", "blocked", "failed"],
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "ignored-file-overwrite",
        "untracked-file-overwrite",
        "timeout",
        "git-refused",
        "write-gate-timeout",
      ],
    },
    exitCode: { type: "integer", dataClass: "count", required: false },
    durationMs: { type: "integer", dataClass: "duration", required: true },
  },
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["git-delivery-mutation"],
  proofIds: ["git.delivery.pr-checkout.switched.emitted-line"],
  releaseImpact: "patch",
});

const REASON_ERROR_KIND = {
  "ignored-file-overwrite": "conflict",
  "untracked-file-overwrite": "conflict",
  timeout: "timeout",
  "git-refused": "unknown",
  "write-gate-timeout": "timeout",
} as const;

interface SwitchRecord {
  readonly status: SwitchStatus;
  readonly reason?: SwitchReason;
  readonly exitCode?: number | null;
  readonly startedAt: number;
}

function recordSwitch(
  log: ServerLogSink,
  correlationId: string | undefined,
  record: SwitchRecord,
): void {
  const { status, reason, exitCode, startedAt } = record;
  log.write(
    activityLogEvent(
      SWITCH_SETTLED,
      {
        correlationId: correlationIdOrUnknown(correlationId),
        ...(reason === undefined ? {} : { level: "warn", errorKind: REASON_ERROR_KIND[reason] }),
      },
      {
        status,
        ...(reason === undefined ? {} : { reason }),
        ...(typeof exitCode === "number" ? { exitCode } : {}),
        durationMs: Math.round(performance.now() - startedAt),
      },
    ),
  );
}

interface Settled {
  readonly status: SwitchStatus;
  readonly reason?: SwitchReason;
  readonly result: ChatGitWriteResult;
}

const IGNORED_IN_THE_WAY: Settled = {
  status: "blocked",
  reason: "ignored-file-overwrite",
  result: { outcome: "blocked", reason: "ignored-file-overwrite" },
};

const UNTRACKED_IN_THE_WAY: Settled = {
  status: "blocked",
  reason: "untracked-file-overwrite",
  result: { outcome: "blocked", reason: "dirty-worktree" },
};

/**
 * With `--no-overwrite-ignore` Git says the same words for a file it does not track and for one it
 * ignores; only Keiko's own check of the ignored files names the stop as one.
 */
async function overwriteStop(request: PullRequestSwitch): Promise<Settled> {
  return (await request.ignoredInTheWay(request.root)) === true
    ? IGNORED_IN_THE_WAY
    : UNTRACKED_IN_THE_WAY;
}

/** What the switch's Git run says about how it ended. */
async function settled(result: GitProcessResult, request: PullRequestSwitch): Promise<Settled> {
  if (result.exitCode === 0 && result.timedOut !== true)
    return { status: "succeeded", result: { outcome: "completed" } };
  if (result.timedOut === true)
    return {
      status: "failed",
      reason: "timeout",
      // Files of the pull request may already be written: the run stopped half-way.
      result: { outcome: "failed", reason: "checkout-timed-out" },
    };
  if (result.stderr.toLowerCase().includes(UNTRACKED_OVERWRITE_PHRASE))
    return overwriteStop(request);
  return {
    status: "failed",
    reason: "git-refused",
    result: { outcome: "failed", reason: "precondition-failed" },
  };
}

export interface PullRequestSwitch {
  readonly reserveCheckoutMutation?: ReserveCodingCheckout | undefined;
  readonly root: string;
  readonly branch: string;
  readonly sha: string;
  readonly activityLog: ServerLogSink;
  readonly correlationId: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly current?: () => boolean;
  /** Reproves the local switch conditions while both write guards are held. */
  readonly checkCheckout?: (root: string) => Promise<ChatGitWriteResult | undefined>;
  /** Runs Git with the arguments, as the person's own Git would, hooks off. */
  readonly run: (args: readonly string[], root: string) => Promise<GitProcessResult>;
  /** Whether the switch would write over an ignored file present now; undefined when unreadable. */
  readonly ignoredInTheWay: (root: string) => Promise<boolean | undefined>;
}

/**
 * Switches to a new local branch `branch` at `sha`. The switch moves the HEAD of a checkout parallel
 * Coding Workbenches may share, so it runs under the one shared-checkout claim and is refused as a
 * conflict while a Workbench's run uses that checkout or another branch change holds it (owner
 * decision 2026-12-12).
 */
export async function switchToPullRequestBranch(
  request: PullRequestSwitch,
): Promise<ChatGitWriteResult> {
  if (request.signal?.aborted === true) return refuseSwitchDispatch(request, "cancelled");
  if (request.reserveCheckoutMutation === undefined) {
    const switched = await withWorkbenchCheckoutClaim(request.root, request.correlationId, () =>
      runPullRequestSwitch(request),
    );
    return switched === "refused" ? { outcome: "failed", reason: "conflict" } : switched;
  }
  return withReservedCodingCheckout<ChatGitWriteResult>(
    request.root,
    request.reserveCheckoutMutation,
    (admitted, root) =>
      admitted
        ? runPullRequestSwitch({ ...request, root })
        : refuseSwitchDispatch(request, "checkout-busy"),
  );
}

type SwitchRefusal = Exclude<
  NonNullable<Parameters<typeof logGitDeliveryNoSpawnRefusal>[3]>,
  "offered-undo"
>;

function refuseSwitchDispatch(
  request: PullRequestSwitch,
  refusal: SwitchRefusal,
): ChatGitWriteResult {
  logGitDeliveryNoSpawnRefusal(
    request.activityLog,
    "branch-switch",
    request.correlationId,
    refusal,
  );
  return { outcome: "blocked", reason: refusal === "cancelled" ? "turn-aborted" : refusal };
}

async function switchWhileReserved(
  request: PullRequestSwitch,
): Promise<GitProcessResult | ChatGitWriteResult> {
  const { root, branch, sha } = request;
  const refusal = await request.checkCheckout?.(root);
  if (request.signal?.aborted === true) return refuseSwitchDispatch(request, "cancelled");
  if (request.current?.() === false) return refuseSwitchDispatch(request, "authority-denied");
  if (refusal !== undefined) return refusal;
  releaseAbandonedLocksBefore(
    "pull-request-switch",
    root,
    request.activityLog,
    request.correlationId,
  );
  // `--no-overwrite-ignore`: Git's default replaces a file `.gitignore` names, which the dirty
  // check never sees and Git keeps no copy of.
  return request.run(
    ["switch", "--no-track", "--no-overwrite-ignore", "--create", branch, "--end-of-options", sha],
    root,
  );
}

async function runPullRequestSwitch(request: PullRequestSwitch): Promise<ChatGitWriteResult> {
  const { root, activityLog, correlationId } = request;
  const startedAt = performance.now();
  try {
    const ran = await runHumanWorkspaceWrite(root, () => switchWhileReserved(request), undefined, {
      abortSignal: request.signal,
      onTimeout: (_side, waitedMs) => {
        recordWriteGateTimeout(activityLog, waitedMs, correlationId);
      },
    });
    if ("outcome" in ran) return ran;
    const outcome = await settled(ran, request);
    recordSwitch(activityLog, correlationId, {
      status: outcome.status,
      ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
      exitCode: ran.exitCode,
      startedAt,
    });
    return outcome.result;
  } catch (error) {
    if (error instanceof WorkspaceWriteWaitCancelledError)
      return refuseSwitchDispatch(request, "cancelled");
    if (!(error instanceof HumanWriteGateTimeoutError)) throw error;
    recordSwitch(activityLog, correlationId, {
      status: "failed",
      reason: "write-gate-timeout",
      startedAt,
    });
    return refuseSwitchDispatch(request, "checkout-busy");
  }
}
