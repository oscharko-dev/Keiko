import { createHash } from "node:crypto";
import type { RuntimeGitTaskBranchPort } from "../gitDelivery/runtimeGitBranch.js";
import { canonicalWorkspaceDirectory } from "../task-workspace/workspace-root-access.js";
import type { WorkspaceLifecycleService } from "../task-workspace/types.js";
import type { GovernedTaskBranches } from "./governedTaskBranches.js";
import type { CodingRuntimeAuthorityService } from "./runtimeAuthorityService.js";
import type {
  CodingCheckoutRelease,
  CodingRunAdmission,
  CodingRunBranchCheckout,
} from "./codingRunAdmission.js";

export interface ProductionCheckoutMutationGuard {
  readonly admission: Pick<CodingRunAdmission, "branchChangeBlocked" | "reserveBranchChange">;
  readonly hasBlockingRun: (workspaceDigest: string, exceptRunId: string) => boolean;
}

interface ProductionTaskBranchCheckout
  extends CodingRunBranchCheckout, ProductionCheckoutMutationGuard {}

/** Physical checkout ownership shared by branch switching, commit and pull. */
export function checkoutReservation(checkout: ProductionTaskBranchCheckout): {
  readonly blocked: () => boolean;
  readonly reserve: () => CodingCheckoutRelease | undefined;
} {
  const { admission, hasBlockingRun, runId, workspaceRoot } = checkout;
  const availableOwner = (): CodingRunBranchCheckout | undefined => {
    const canonicalRoot = canonicalWorkspaceDirectory(workspaceRoot);
    if (canonicalRoot === undefined) return undefined;
    const owner = { runId, workspaceRoot: canonicalRoot };
    const workspaceDigest = createHash("sha256").update(canonicalRoot, "utf8").digest("hex");
    return admission.branchChangeBlocked(owner) || hasBlockingRun(workspaceDigest, runId)
      ? undefined
      : owner;
  };
  return {
    blocked: (): boolean => availableOwner() === undefined,
    reserve: (): CodingCheckoutRelease | undefined => {
      const owner = availableOwner();
      if (owner === undefined) return undefined;
      const release = admission.reserveBranchChange(owner);
      return release === undefined
        ? undefined
        : Object.assign(release, { canonicalRoot: owner.workspaceRoot });
    },
  };
}

/**
 * The workspace side of a governed task branch (`keiko_git_branch`, #3907), composed for one run.
 *
 * Creating and switching the branch is the Git kernel's job (runtimeGitBranch.ts); this port is
 * what makes the result the run's own without touching its immutable Authority Envelope. Three
 * server-owned records move together, in an order where the one step that can refuse comes first
 * and every later failure undoes the earlier ones:
 *
 *  1. the run's Git delivery authority follows the run to the new branch (its base is unchanged);
 *  2. the per-run record (governedTaskBranches.ts) states that this run stands on that branch,
 *     which is what the workspace authority and the verified-commit context read;
 *  3. the Local checkout's workspace instance takes the branch as its task branch and keeps the
 *     old one as its base branch.
 *
 * After those, the run's Coding History task follows the branch, so its next message is admitted on
 * the branch the workspace now stands on (#4491). That step never refuses and needs no undo.
 */
export interface ProductionTaskBranchBinding {
  readonly workspaceId: string;
  readonly lifecycle: Pick<WorkspaceLifecycleService, "admitTaskBranch" | "adoptTaskBranch">;
  readonly branches: Pick<GovernedTaskBranches, "record" | "clear">;
  readonly authority: Pick<CodingRuntimeAuthorityService, "rebindGitDeliveryBranch">;
  readonly followHistory?: (runId: string, branch: string) => void;
  readonly checkout?: ProductionTaskBranchCheckout | undefined;
}

export function createProductionTaskBranchPort(
  binding: ProductionTaskBranchBinding,
): RuntimeGitTaskBranchPort | undefined {
  const { admitTaskBranch, adoptTaskBranch } = binding.lifecycle;
  if (admitTaskBranch === undefined || adoptTaskBranch === undefined) return undefined;
  const reservation =
    binding.checkout === undefined ? undefined : checkoutReservation(binding.checkout);
  return {
    admit: () =>
      reservation?.blocked() === true ? "preflight-block" : admitTaskBranch(binding.workspaceId),
    ...(reservation === undefined ? {} : { reserve: reservation.reserve }),
    adopt: (adoption): boolean => {
      const undoAuthority = binding.authority.rebindGitDeliveryBranch(adoption.runId, {
        headRef: adoption.branch,
        baseRef: adoption.baseBranch,
      });
      if (undoAuthority === undefined) return false;
      binding.branches.record({
        runId: adoption.runId,
        taskBranch: adoption.branch,
        baseBranch: adoption.baseBranch,
        headSha: adoption.headSha,
        workspaceDigest: adoption.workspaceDigest,
      });
      try {
        adoptTaskBranch({
          workspaceId: binding.workspaceId,
          branch: adoption.branch,
          baseBranch: adoption.baseBranch,
          correlationId: adoption.runId,
        });
      } catch (error) {
        binding.branches.clear(adoption.runId);
        undoAuthority();
        throw error;
      }
      binding.followHistory?.(adoption.runId, adoption.branch);
      return true;
    },
  };
}
