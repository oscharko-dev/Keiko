import type { ReactNode } from "react";
import { isActivityLogCorrelationId } from "@oscharko-dev/keiko-contracts/runtime/observability";
import { SupportReportButton } from "../../SupportReportButton";

/**
 * The person's own error report about a failed run. The server uses the run id as the run's Activity
 * Log correlation id, so the report selects that run's lines; an id that is not a valid correlation
 * id falls back to the most recent registered failure.
 */
export function CodingWorkbenchRunReport({ runId }: { readonly runId: string }): ReactNode {
  return (
    <SupportReportButton
      correlationId={isActivityLogCorrelationId(runId) ? runId : undefined}
      errorKey={`coding-run-${runId}`}
    />
  );
}
