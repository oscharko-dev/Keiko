import { useEffect, useState } from "react";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { correlationIdOf } from "@/lib/client-error-summary";
import { fetchMemoryEnablement } from "@/lib/memory-api";
import { subscribeMemoryVaultViewChanges } from "@/lib/memory-vault-view-changes";
import { isMemoryInterfaceOffered } from "../windows/interfaceOffer";

/**
 * Whether memory is in force on this Keiko. Every MemoriaViva entry point shows only while it is, so
 * the interface offers no way to switch memory on, and a person whose memory is on keeps the way to
 * see it, correct it and switch it off (owner decision, 2026-12-17). False until the server says so.
 * Reads again whenever a memory view reports a change. A failed read keeps what was last known.
 * While the interface does not offer MemoriaViva (interfaceOffer.ts, #4846) it is never shown and
 * the switch is not read.
 */
export function useMemoryAllowed(): boolean {
  const [allowed, setAllowed] = useState(false);
  useEffect(() => {
    if (!isMemoryInterfaceOffered()) return undefined;
    let reading: AbortController | undefined;
    const read = (): void => {
      reading?.abort();
      const current = new AbortController();
      reading = current;
      fetchMemoryEnablement(current.signal).then(
        (state) => {
          if (!current.signal.aborted) setAllowed(state.effective);
        },
        (error: unknown) => {
          if (current.signal.aborted) return;
          reportClientDiagnostic("Keiko could not read the memory switch.", {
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
  }, []);
  return allowed;
}
