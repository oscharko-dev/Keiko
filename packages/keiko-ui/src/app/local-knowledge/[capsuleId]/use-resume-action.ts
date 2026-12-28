import { useState } from "react";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { correlationIdOf } from "@/lib/client-error-summary";
import { bffRequestErrorKind } from "@/lib/http";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import { actionFailure, runEndedWithoutFailure, type ActionFailure } from "../format-error";
import { useLocalKnowledgeTranslate as useTranslate } from "../local-knowledge-i18n";

export interface ResumeAction {
  readonly busy: boolean;
  readonly error: ActionFailure | null;
  readonly resume: (request: () => Promise<unknown>) => Promise<void>;
}

// One busy/error state for the pod page's Continue buttons. A resume request answers only when its
// run ends; a run that the person paused or a changed search model stopped is not an error, so it
// settles like a finished one.
export function useResumeAction(
  onActionComplete: () => void,
  fallbackMessage: string,
): ResumeAction {
  const t = useTranslate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ActionFailure | null>(null);

  async function resume(request: () => Promise<unknown>): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await request();
      onActionComplete();
    } catch (cause) {
      if (runEndedWithoutFailure(cause)) {
        onActionComplete();
        return;
      }
      reportClientDiagnostic("Knowledge Pod continue failed.", {
        correlationId: correlationIdOf(cause) ?? newClientCorrelationId(),
        errorKind: bffRequestErrorKind(cause),
        errorEvidence: clientErrorEvidence(cause),
      });
      setError(actionFailure(cause, t, cause instanceof Error ? cause.message : fallbackMessage));
    } finally {
      setBusy(false);
    }
  }

  return { busy, error, resume };
}
