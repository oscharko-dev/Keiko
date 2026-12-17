import { useEffect, useState } from "react";
import type { MemoryEnablementWire } from "@oscharko-dev/keiko-contracts/bff-wire";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { correlationIdOf } from "@/lib/client-error-summary";
import { fetchMemoryEnablement } from "@/lib/memory-api";
import { subscribeMemoryVaultViewChanges } from "@/lib/memory-vault-view-changes";

export type MemoryRefusal = "operator" | "person";

function refusalOf(state: MemoryEnablementWire): MemoryRefusal | undefined {
  if (state.effective) return undefined;
  return state.decidedBy === "operator" ? "operator" : "person";
}

/**
 * Who keeps the server from giving this Chat the memory it asks for: the person, who has not
 * allowed memory, or the operator. Reads only while the Chat asks for memory, and again whenever a
 * memory view reports a change. An unread state names no refusal; the Chat's own choice stands.
 */
export function useMemoryRefused(requested: boolean): MemoryRefusal | undefined {
  const [refusal, setRefusal] = useState<MemoryRefusal>();
  useEffect(() => {
    if (!requested) return undefined;
    let reading: AbortController | undefined;
    const read = (): void => {
      reading?.abort();
      const current = new AbortController();
      reading = current;
      fetchMemoryEnablement(current.signal).then(
        (state) => {
          if (!current.signal.aborted) setRefusal(refusalOf(state));
        },
        (error: unknown) => {
          if (current.signal.aborted) return;
          setRefusal(undefined);
          reportClientDiagnostic("Keiko chat could not read the memory switch.", {
            correlationId: correlationIdOf(error),
            errorKind: "unavailable",
            errorEvidence: clientErrorEvidence(error),
          });
        },
      );
    };
    read();
    const unsubscribe = subscribeMemoryVaultViewChanges((change) => {
      if (change.kind === "invalidated" || change.kind === "changed-elsewhere") read();
    });
    return (): void => {
      unsubscribe();
      reading?.abort();
    };
  }, [requested]);
  return requested ? refusal : undefined;
}
