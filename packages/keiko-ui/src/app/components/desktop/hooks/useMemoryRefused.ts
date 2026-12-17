import { useEffect, useState } from "react";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { correlationIdOf } from "@/lib/client-error-summary";
import { fetchMemoryEnablement } from "@/lib/memory-api";
import { subscribeMemoryVaultViewChanges } from "@/lib/memory-vault-view-changes";

/**
 * Whether the server would refuse the memory this Chat asks for, because the person has not
 * allowed memory or the operator switched it off. Reads only while the Chat asks for memory, and
 * again whenever a memory view reports a change. An unread state claims nothing.
 */
export function useMemoryRefused(requested: boolean): boolean {
  const [refused, setRefused] = useState(false);
  useEffect(() => {
    if (!requested) return undefined;
    let reading: AbortController | undefined;
    const read = (): void => {
      reading?.abort();
      const current = new AbortController();
      reading = current;
      fetchMemoryEnablement(current.signal).then(
        (state) => {
          if (!current.signal.aborted) setRefused(!state.effective);
        },
        (error: unknown) => {
          if (current.signal.aborted) return;
          setRefused(false);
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
  return requested && refused;
}
