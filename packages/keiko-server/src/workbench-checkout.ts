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
import { isSameDirectory } from "./task-workspace/canonical-root.js";
import type { WorkspaceInstance } from "@oscharko-dev/keiko-contracts";

const heldCheckouts = new Set<string>();

/**
 * One checkout, whatever its spelling: the Git Client names a registered project path and a
 * Workbench its workspace root, so both compare by directory identity (device and file id), the
 * rule repository registrations already use (Codex review of #4681). A folder that is gone
 * matches only its own resolved spelling.
 */
export function sameCheckout(first: string, second: string): boolean {
  return isSameDirectory(resolve(first), resolve(second));
}

function heldCheckout(repositoryRoot: string): string | undefined {
  return [...heldCheckouts].find((held) => sameCheckout(held, repositoryRoot));
}

/** Whether a Git Client mutation currently holds this checkout (read by a Workbench start). */
export function workbenchCheckoutHeld(repositoryRoot: string): boolean {
  return heldCheckout(repositoryRoot) !== undefined;
}

/**
 * Holds the checkout for one Git Client mutation and returns its release, or `undefined` when
 * another mutation already holds it.
 */
export function holdWorkbenchCheckout(repositoryRoot: string): (() => void) | undefined {
  if (heldCheckout(repositoryRoot) !== undefined) return undefined;
  const checkout = resolve(repositoryRoot);
  heldCheckouts.add(checkout);
  let released = false;
  return (): void => {
    if (released) return;
    released = true;
    heldCheckouts.delete(checkout);
  };
}

/**
 * Whether a Workbench's run still uses its workspace: it executes, awaits its recovery, is starting,
 * or has settled but keeps its undo window (a revert may still write there). A settled run that only
 * holds its runtime does not count: nothing it does touches the workspace any more.
 */
export function runUsesWorkspace(block: WorkspaceSelectionBlock | undefined): boolean {
  if (block === undefined) return false;
  return block.cause !== "runtime-slot-held" || block.undoWindowOpen === true;
}

/** What one Workbench's services say about the checkout its run uses. */
export type WorkbenchRunView = Pick<
  UiHandlerDeps,
  "codingRuntimeOrchestrator" | "workspaceLifecycle" | "workspaceProvisioning"
>;

/**
 * The Local checkout one Workbench's run uses (see `runUsesWorkspace`), or `undefined` when its run
 * uses none: no run, a settled run without an undo window, or a managed worktree.
 */
export function workbenchRunCheckout(view: WorkbenchRunView): string | undefined {
  if (!runUsesWorkspace(view.codingRuntimeOrchestrator?.workspaceSelectionBlock()))
    return undefined;
  const workspaceId = view.workspaceLifecycle?.activeWorkspaceId();
  if (workspaceId === undefined) return undefined;
  const instance = view.workspaceProvisioning?.getInstance(workspaceId);
  return instance?.executionLocation === "local" ? instance.repositoryRoot : undefined;
}

/** Whether any Workbench's run uses this Local checkout (see `runUsesWorkspace`). */
export function workbenchRunsInCheckout(deps: UiHandlerDeps, repositoryRoot: string): boolean {
  const roster = deps.workbenchSlotRoster?.() ?? [deps];
  return roster.some((view) => {
    const checkout = workbenchRunCheckout(view);
    return checkout !== undefined && sameCheckout(checkout, repositoryRoot);
  });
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

/**
 * Every Workbench's `workbenchRunCheckout` reader, by slot, as the server composed them. Git paths
 * that hold no dependency view (the Git kernel's own branch switch, a Chat's pull-request switch)
 * read which checkouts runs use through it. One server composes one roster; a later composition (a
 * test server) replaces it, and a disposed one takes it back.
 */
let registeredRunCheckouts: ReadonlyMap<number, () => string | undefined> = new Map();

export function registerWorkbenchRunCheckouts(
  readers: ReadonlyMap<number, () => string | undefined>,
): () => void {
  registeredRunCheckouts = readers;
  return (): void => {
    if (registeredRunCheckouts === readers) registeredRunCheckouts = new Map();
  };
}

/** Whether a registered Workbench's run other than `ownSlot`'s uses this checkout. */
export function registeredRunsInCheckout(
  repositoryRoot: string,
  ownSlot: number | undefined,
): boolean {
  return [...registeredRunCheckouts].some(([slot, read]) => {
    if (slot === ownSlot) return false;
    const checkout = read();
    return checkout !== undefined && sameCheckout(checkout, repositoryRoot);
  });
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
    (root) => registeredRunsInCheckout(root, undefined),
    correlationId,
  );
  if (claim === "refused") return "refused";
  try {
    return await change();
  } finally {
    claim();
  }
}

export interface TaskBranchCheckoutClaimInput {
  /** The Workbench whose run takes the claim; its own run is the one switching, never a peer. */
  readonly slot: number;
  /** Every Workbench's `workbenchRunCheckout` reader, by slot, read at call time. */
  readonly runCheckouts: ReadonlyMap<number, () => string | undefined>;
  readonly getInstance: (workspaceId: string) => WorkspaceInstance | undefined;
}

/**
 * The shared-checkout claim of one Workbench's governed task branches: the run's Local checkout is
 * claimed exactly as the Git Client's branch switch claims it, and refused while another Workbench's
 * run uses that checkout. A workspace that is not a Local checkout has nothing to share and is
 * refused (fail closed); the step's own admission refuses it before the claim is asked.
 */
export function createTaskBranchCheckoutClaim(
  input: TaskBranchCheckoutClaimInput,
): (workspaceId: string, correlationId: string | undefined) => (() => void) | "refused" {
  const runsElsewhere = (repositoryRoot: string): boolean =>
    [...input.runCheckouts].some(([other, read]) => {
      if (other === input.slot) return false;
      const checkout = read();
      return checkout !== undefined && sameCheckout(checkout, repositoryRoot);
    });
  return (workspaceId, correlationId) => {
    const instance = input.getInstance(workspaceId);
    if (instance?.executionLocation !== "local") {
      logWorkbenchCheckoutRefused("workspace-not-local", correlationId);
      return "refused";
    }
    return claimWorkbenchCheckout(instance.repositoryRoot, runsElsewhere, correlationId);
  };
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
