import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { correlationIdOf } from "@/lib/client-error-summary";
import { bffRequestErrorKind } from "@/lib/http";

/** The body-free evidence of a provider list that could not be read: one form for every provider. */
export function reportConnectorListFailure(
  provider: "GitHub connections" | "GitHub Pods" | "Jira Pods" | "Connectors" | "MCP servers",
  error: unknown,
): void {
  reportClientDiagnostic(`${provider} could not be loaded.`, {
    kind: "other",
    errorKind: bffRequestErrorKind(error),
    correlationId: correlationIdOf(error),
    errorEvidence: clientErrorEvidence(error),
  });
}
