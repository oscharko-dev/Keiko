import { useState } from "react";
import type { KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";
import { disconnectCapsule } from "@/lib/local-knowledge-api";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { correlationIdOf } from "@/lib/client-error-summary";
import { bffRequestErrorKind } from "@/lib/http";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import { formatError } from "../format-error";

export interface SourceRemoval {
  readonly asking: boolean;
  readonly error: string | null;
  readonly ask: () => void;
  readonly cancel: () => void;
  readonly confirm: () => Promise<void>;
}

// "Remove from pod" on the pod's only document row: the same removal as the overview row's
// "Remove documents from pod", asked once. What Keiko has read stays; the pod's link goes.
export function useSourceRemoval(
  capsuleId: KnowledgeCapsuleId,
  onActionComplete: () => void,
  disconnectImpl: typeof disconnectCapsule = disconnectCapsule,
): SourceRemoval {
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function confirm(): Promise<void> {
    setAsking(false);
    setError(null);
    try {
      await disconnectImpl(capsuleId);
    } catch (cause) {
      reportClientDiagnostic("Knowledge Pod remove documents failed.", {
        correlationId: correlationIdOf(cause) ?? newClientCorrelationId(),
        errorKind: bffRequestErrorKind(cause),
        errorEvidence: clientErrorEvidence(cause),
      });
      setError(formatError(cause));
    }
    onActionComplete();
  }

  return {
    asking,
    error,
    ask: () => setAsking(true),
    cancel: () => setAsking(false),
    confirm,
  };
}
