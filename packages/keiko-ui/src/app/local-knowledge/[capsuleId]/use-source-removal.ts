import { useRef, useState } from "react";
import type { KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";
import { removeCapsuleSource } from "@/lib/local-knowledge-api";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { correlationIdOf } from "@/lib/client-error-summary";
import { bffRequestErrorKind } from "@/lib/http";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import { formatError } from "../format-error";

export interface SourceRemoval {
  readonly asking: boolean;
  readonly pending: boolean;
  readonly error: string | null;
  readonly ask: () => void;
  readonly cancel: () => void;
  readonly confirm: () => Promise<void>;
}

// Removing a row clears that source's link and indexed entries. The original files stay in place.
export function useSourceRemoval(
  capsuleId: KnowledgeCapsuleId,
  sourceId: string,
  onActionComplete: () => void,
): SourceRemoval {
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const removing = useRef(false);

  async function confirm(): Promise<void> {
    if (removing.current) return;
    removing.current = true;
    setPending(true);
    setAsking(false);
    setError(null);
    try {
      await removeCapsuleSource(capsuleId, sourceId);
    } catch (cause) {
      reportClientDiagnostic("Knowledge Pod remove documents failed.", {
        correlationId: correlationIdOf(cause) ?? newClientCorrelationId(),
        errorKind: bffRequestErrorKind(cause),
        errorEvidence: clientErrorEvidence(cause),
      });
      setError(formatError(cause));
      removing.current = false;
      setPending(false);
    }
    // A successful removal keeps the old row inert until a fresh snapshot removes it.
    onActionComplete();
  }

  return {
    asking,
    pending,
    error,
    ask: () => setAsking(true),
    cancel: () => setAsking(false),
    confirm,
  };
}
