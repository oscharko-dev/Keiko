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

/** Whether any Workbench's run uses this Local checkout (see `runUsesWorkspace`). */
export function workbenchRunsInCheckout(deps: UiHandlerDeps, repositoryRoot: string): boolean {
  const roster = deps.workbenchSlotRoster?.() ?? [deps];
  return roster.some((view) => {
    if (!runUsesWorkspace(view.codingRuntimeOrchestrator?.workspaceSelectionBlock())) return false;
    const workspaceId = view.workspaceLifecycle?.activeWorkspaceId();
    if (workspaceId === undefined) return false;
    const instance = view.workspaceProvisioning?.getInstance(workspaceId);
    return (
      instance?.executionLocation === "local" &&
      sameCheckout(instance.repositoryRoot, repositoryRoot)
    );
  });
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
      values: ["workbench-run-active", "git-mutation-in-flight"],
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

/** One body-free line for a Git Client branch switch refused because a Workbench uses the checkout. */
export function logWorkbenchCheckoutRefused(
  reason: "workbench-run-active" | "git-mutation-in-flight",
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
