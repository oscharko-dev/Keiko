import { createHash } from "node:crypto";
// Parallel Coding Workbenches (owner decision 2026-12-12) may share one Local checkout. A branch
// switch from the Git Client and a Workbench run in that checkout must never overlap: the switch is
// refused while a Workbench runs or starts there, and a start is refused while a switch is in
// flight. Both checks run in one synchronous turn with the claim they guard, so neither side can
// slip between the other's check and its claim. Process-wide by nature: one BFF owns the checkouts.
import { resolve } from "node:path";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { WorkspaceSelectionBlock } from "./coding-runtime/codingRuntimeOrchestrator.js";
import type { UiHandlerDeps } from "./deps.js";
import { correlationIdOrUnknown } from "./correlation.js";
import { getServerLogger } from "./observability/index.js";
import type {
  CodingCheckoutRelease,
  CodingCheckoutUse,
  CodingRunAdmission,
  CodingRunBranchCheckout,
} from "./coding-runtime/codingRunAdmission.js";
import { canonicalWorkspaceDirectory } from "./task-workspace/workspace-root-access.js";
import { isSameDirectory } from "./task-workspace/canonical-root.js";
import type { WorkspaceInstance } from "@oscharko-dev/keiko-contracts";

const heldCheckouts = new Map<string, () => void>();

/**
 * One checkout, whatever its spelling: the Git Client names a registered project path and a
 * Workbench its workspace root, so both compare by directory identity (device and file id), the
 * rule repository registrations already use (Codex review of #4681). A folder that is gone
 * matches only its own resolved spelling.
 */
export function sameCheckout(first: string, second: string): boolean {
  return isSameDirectory(resolve(first), resolve(second));
}

function heldCheckout(repositoryRoot: string): (() => void) | undefined {
  for (const [held, release] of heldCheckouts) {
    if (sameCheckout(held, repositoryRoot)) return release;
  }
  return undefined;
}

/** Whether a Git Client mutation currently holds this checkout (read by a Workbench start). */
export function workbenchCheckoutHeld(repositoryRoot: string): boolean {
  return heldCheckout(repositoryRoot) !== undefined;
}

/** Proves a caller's reservation still owns this physical checkout. */
export function workbenchCheckoutOwned(repositoryRoot: string, release: () => void): boolean {
  return heldCheckout(repositoryRoot) === release;
}

/**
 * Holds the checkout for one Git Client mutation and returns its release, or `undefined` when
 * another mutation already holds it.
 */
export function holdWorkbenchCheckout(repositoryRoot: string): (() => void) | undefined {
  if (heldCheckout(repositoryRoot) !== undefined) return undefined;
  const checkout = resolve(repositoryRoot);
  const release = (): void => {
    if (heldCheckouts.get(checkout) === release) heldCheckouts.delete(checkout);
  };
  heldCheckouts.set(checkout, release);
  return release;
}

/**
 * Whether a Workbench's run still uses its workspace: it executes, awaits its recovery, is starting,
 * or has settled but keeps its undo window (a revert may still write there). A settled run that only
 * holds its runtime does not count: nothing it does touches the workspace any more.
 */
export function runUsesWorkspace(block: WorkspaceSelectionBlock | undefined): boolean {
  if (block === undefined) return false;
  return (
    block.cause !== "runtime-slot-held" ||
    block.undoWindowOpen === true ||
    block.undoWindowClosing === true
  );
}

/** Whether the production run registry owns this physical checkout. */
export function workbenchRunsInCheckout(deps: UiHandlerDeps, repositoryRoot: string): boolean {
  return deps.workbenchCheckoutInUse?.(repositoryRoot) ?? registeredRunsInCheckout(repositoryRoot);
}

/** The folders runs keep for themselves, each with the run that keeps it. */
export function createWorkbenchWorkspaceHolds(): {
  readonly has: (runId: string) => boolean;
  readonly hold: (runId: string, workspace: WorkspaceInstance) => () => void;
  readonly owner: (
    holds: (workspace: WorkspaceInstance) => boolean,
    exceptRunId?: string,
  ) => string | undefined;
} {
  const held = new Map<string, WorkspaceInstance>();
  return {
    has: (runId) => held.has(runId),
    hold: (runId, workspace): (() => void) => {
      held.set(runId, workspace);
      return (): void => {
        if (held.get(runId) === workspace) held.delete(runId);
      };
    },
    owner: (holds, exceptRunId): string | undefined => {
      for (const [runId, workspace] of held) {
        if (runId !== exceptRunId && holds(workspace)) return runId;
      }
      return undefined;
    },
  };
}

/** A start reserves its immutable workspace before any gateway or native admission await. */
export function createWorkbenchStartingCheckouts(): {
  readonly reserve: (runId: string, workspace: WorkspaceInstance) => (() => void) | undefined;
  readonly owner: ReturnType<typeof createWorkbenchWorkspaceHolds>["owner"];
} {
  const starting = createWorkbenchWorkspaceHolds();
  return {
    reserve: (runId, workspace) =>
      starting.has(runId) || workbenchCheckoutHeld(workspace.managedWorktreePath)
        ? undefined
        : starting.hold(runId, workspace),
    owner: starting.owner,
  };
}

/**
 * The one claim every branch change of a shared Local checkout takes: the Git Client's branch switch
 * and a run's governed task branch (owner decision 2026-12-12). In one synchronous turn it refuses
 * while a Workbench's run other than the caller's uses the checkout (`runsThere`), refuses while
 * another branch change holds it, and otherwise holds it until the returned release runs. A start or
 * a Local selection in that checkout reads the hold (`workbenchCheckoutHeld`) in its own synchronous
 * turn, so neither side can slip between the other's check and its claim.
 */
export function claimWorkbenchCheckout(
  repositoryRoot: string,
  runsThere: (repositoryRoot: string) => boolean,
  correlationId: string | undefined,
): (() => void) | "refused" {
  if (runsThere(repositoryRoot)) {
    logWorkbenchCheckoutRefused("workbench-run-active", correlationId);
    return "refused";
  }
  const release = holdWorkbenchCheckout(repositoryRoot);
  if (release === undefined) {
    logWorkbenchCheckoutRefused("git-mutation-in-flight", correlationId);
    return "refused";
  }
  return release;
}

/** The same claim for the Undo of a settled run, which itself is what uses the checkout then. */
export function claimCheckoutForUndo(
  repositoryRoot: string,
  correlationId: string | undefined,
): (() => void) | undefined {
  const claim = claimWorkbenchCheckout(repositoryRoot, () => false, correlationId);
  return claim === "refused" ? undefined : claim;
}

export interface ProductionCheckoutMutationGuard {
  readonly admission: Pick<CodingRunAdmission, "startingWorkspaceOwner">;
  readonly hasBlockingRun: (workspaceDigest: string, exceptRunId: string) => boolean;
}

export interface ProductionTaskBranchCheckout
  extends CodingRunBranchCheckout, ProductionCheckoutMutationGuard {}

/** Resolves the owned checkout and uses the same claim for branch, commit, pull and revert. */
export function checkoutReservation(checkout: ProductionTaskBranchCheckout): {
  readonly blocked: () => boolean;
  readonly reserve: (use?: CodingCheckoutUse) => CodingCheckoutRelease | undefined;
} {
  const { admission, hasBlockingRun, runId, workspaceRoot } = checkout;
  const runsThere = (root: string, use?: CodingCheckoutUse): boolean => {
    const digest = createHash("sha256").update(root, "utf8").digest("hex");
    return (
      admission.startingWorkspaceOwner(
        (workspace) => sameCheckout(workspace.managedWorktreePath, root),
        runId,
      ) !== undefined ||
      hasBlockingRun(digest, runId) ||
      registeredRunsInCheckout(root, runId, use)
    );
  };
  return {
    blocked: (): boolean => {
      const root = canonicalWorkspaceDirectory(workspaceRoot);
      return root === undefined || workbenchCheckoutHeld(root) || runsThere(root);
    },
    reserve: (use): CodingCheckoutRelease | undefined => {
      const root = canonicalWorkspaceDirectory(workspaceRoot);
      if (root === undefined) return undefined;
      const release = claimWorkbenchCheckout(
        root,
        (path) => runsThere(path, use),
        runId || undefined,
      );
      return release === "refused" ? undefined : Object.assign(release, { canonicalRoot: root });
    },
  };
}

/** Run-bound checkout usage for Git paths whose callers hold no BFF dependency view. */
export type WorkbenchCheckoutUse = (
  repositoryRoot: string,
  exceptRunId?: string,
  targetBranch?: string,
  use?: CodingCheckoutUse,
) => boolean;

let registeredCheckoutUse: WorkbenchCheckoutUse | undefined;

export function registerWorkbenchRunCheckouts(use: WorkbenchCheckoutUse): () => void {
  registeredCheckoutUse = use;
  return (): void => {
    if (registeredCheckoutUse === use) registeredCheckoutUse = undefined;
  };
}

export function registeredRunsInCheckout(
  repositoryRoot: string,
  ownRunId?: string,
  use?: CodingCheckoutUse,
): boolean {
  return registeredCheckoutUse?.(repositoryRoot, ownRunId, undefined, use) === true;
}

/**
 * Runs one branch change of a checkout under the shared-checkout claim, or answers `"refused"`
 * without running it. For a caller that holds no claim of its own: the claim is taken and released
 * around exactly this change.
 */
export async function withWorkbenchCheckoutClaim<Result>(
  repositoryRoot: string,
  correlationId: string | undefined,
  change: () => Promise<Result>,
): Promise<Result | "refused"> {
  const claim = claimWorkbenchCheckout(
    repositoryRoot,
    (root) => registeredRunsInCheckout(root),
    correlationId,
  );
  if (claim === "refused") return "refused";
  try {
    return await change();
  } finally {
    claim();
  }
}

const WORKBENCH_CHECKOUT_REFUSED = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.workbench-checkout.refused",
  owner: "keiko-server",
  category: "process",
  emitter: "workbench-checkout.logWorkbenchCheckoutRefused",
  fields: {
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["workbench-run-active", "git-mutation-in-flight", "workspace-not-local"],
    },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-workbench-checkout-refused"],
  proofIds: ["coding-runtime.workbench-checkout.refused.line"],
  releaseImpact: "patch",
});

/** One body-free line for a branch change refused because the shared checkout is in use. */
export function logWorkbenchCheckoutRefused(
  reason: "workbench-run-active" | "git-mutation-in-flight" | "workspace-not-local",
  correlationId: string | undefined,
): void {
  getServerLogger().info(
    activityLogEvent(
      WORKBENCH_CHECKOUT_REFUSED,
      { correlationId: correlationIdOrUnknown(correlationId) },
      { reason, completeness: "complete", loss: "none" },
    ),
  );
}
