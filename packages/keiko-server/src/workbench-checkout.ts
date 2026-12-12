// Parallel Coding Workbenches (owner decision 2026-12-12) may share one Local checkout. A branch
// switch from the Git Client and a Workbench run in that checkout must never overlap: the switch is
// refused while a Workbench runs or starts there, and a start is refused while a switch is in
// flight. Both checks run in one synchronous turn with the claim they guard, so neither side can
// slip between the other's check and its claim. Process-wide by nature: one BFF owns the checkouts.
import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { UiHandlerDeps } from "./deps.js";
import { correlationIdOrUnknown } from "./correlation.js";
import { getServerLogger } from "./observability/index.js";

const heldCheckouts = new Set<string>();

/**
 * One spelling per checkout: the Git Client names a project path and a Workbench its workspace
 * root, so both are compared as their real path (a missing folder keeps its resolved spelling).
 */
function canonicalCheckout(repositoryRoot: string): string {
  const resolved = resolve(repositoryRoot);
  // A checkout that is gone (removed meanwhile) still compares by its resolved path.
  return existsSync(resolved) ? realpathSync.native(resolved) : resolved;
}

/** Whether a Git Client mutation currently holds this checkout (read by a Workbench start). */
export function workbenchCheckoutHeld(repositoryRoot: string): boolean {
  return heldCheckouts.has(canonicalCheckout(repositoryRoot));
}

/**
 * Holds the checkout for one Git Client mutation and returns its release, or `undefined` when
 * another mutation already holds it.
 */
export function holdWorkbenchCheckout(repositoryRoot: string): (() => void) | undefined {
  const checkout = canonicalCheckout(repositoryRoot);
  if (heldCheckouts.has(checkout)) return undefined;
  heldCheckouts.add(checkout);
  let released = false;
  return (): void => {
    if (released) return;
    released = true;
    heldCheckouts.delete(checkout);
  };
}

/**
 * Whether any Workbench's run executes, awaits its recovery or is starting in this Local checkout.
 * A settled run that only holds its runtime does not count: nothing it does touches the checkout.
 */
export function workbenchRunsInCheckout(deps: UiHandlerDeps, repositoryRoot: string): boolean {
  const checkout = canonicalCheckout(repositoryRoot);
  const roster = deps.workbenchSlotRoster?.() ?? [deps];
  return roster.some((view) => {
    const block = view.codingRuntimeOrchestrator?.workspaceSelectionBlock();
    if (block === undefined || block.cause === "runtime-slot-held") return false;
    const workspaceId = view.workspaceLifecycle?.activeWorkspaceId();
    if (workspaceId === undefined) return false;
    const instance = view.workspaceProvisioning?.getInstance(workspaceId);
    return (
      instance?.executionLocation === "local" &&
      canonicalCheckout(instance.repositoryRoot) === checkout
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
