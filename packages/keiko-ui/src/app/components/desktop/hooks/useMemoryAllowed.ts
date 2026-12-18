import { useEffect, useState } from "react";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { correlationIdOf } from "@/lib/client-error-summary";
import { fetchMemoryEnablement } from "@/lib/memory-api";
import { subscribeMemoryVaultViewChanges } from "@/lib/memory-vault-view-changes";
import { isMemoryInterfaceOffered } from "../windows/interfaceOffer";

/**
 * Whether memory is in force on this Keiko, for the MemoriaViva entry points. While the interface
 * does not offer MemoriaViva (interfaceOffer.ts, #4846) this stays false and nothing is read, and
 * no Chat turn or new Coding run asks for memory. Once offered again, every entry point shows only
 * while memory is in force (owner decision, 2026-12-17): false until the server says so, read again
 * whenever a memory view reports a change, and a failed read keeps what was last known.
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
