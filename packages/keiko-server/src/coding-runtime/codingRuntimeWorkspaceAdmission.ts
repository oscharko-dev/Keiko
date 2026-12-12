import { isIdentityProofFailure } from "../task-workspace/errors.js";
import type { BoundWorkspaceView, WorkspaceLifecycleService } from "../task-workspace/types.js";

/** Read the Workbench selection exclusively for interactive start or retry admission. */
export function readCodingRuntimeWorkspaceSelection(
  lifecycle: Pick<WorkspaceLifecycleService, "getActive">,
  correlationId: string | undefined,
): { readonly active: BoundWorkspaceView | undefined } | { readonly proofFailed: true } {
  try {
    return { active: lifecycle.getActive(correlationId) };
  } catch (error) {
    if (isIdentityProofFailure(error)) return { proofFailed: true };
    throw error;
  }
}
