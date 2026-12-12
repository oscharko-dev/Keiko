import type { ClientModuleLoadFailure } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { newClientCorrelationId } from "./bff-correlation";
import { reportClientDiagnostic } from "./client-diagnostics";
import { clientErrorEvidence } from "./client-error-evidence";

/**
 * Stands in for an optional lazily loaded component whose module could not load: it records the
 * failure and renders nothing, so the part of the desktop that asked for it stays mounted.
 */
export function unavailableModule(
  message: string,
  moduleLoadFailure: ClientModuleLoadFailure,
  error: unknown,
): () => null {
  reportClientDiagnostic(message, {
    kind: "other",
    errorKind: "unavailable",
    correlationId: newClientCorrelationId(),
    moduleLoadFailure,
    errorEvidence: clientErrorEvidence(error),
  });
  return (): null => null;
}
