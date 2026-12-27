import { newClientCorrelationId } from "@/lib/bff-correlation";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import type { ClientModuleLoadFailure } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";

/**
 * Stands in for a lazily loaded part the desktop works without: the failed load is recorded and the
 * part is left out, instead of reaching the shell's boundary, which would replace the whole desktop.
 */
export function leaveOutPart(
  error: unknown,
  moduleLoadFailure?: ClientModuleLoadFailure,
): () => null {
  reportClientDiagnostic("Optional desktop module could not load.", {
    kind: "other",
    errorKind: "unavailable",
    correlationId: newClientCorrelationId(),
    moduleLoadFailure,
    errorEvidence: clientErrorEvidence(error),
  });
  return (): null => null;
}
