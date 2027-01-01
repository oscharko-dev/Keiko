import { useEffect, useEffectEvent, type ComponentType } from "react";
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
  reportPartFailure(error, "optional", moduleLoadFailure);
  return (): null => null;
}

// Diagnostic records, never shown in the interface.
const PART_FAILURE_RECORD = {
  setup: "Model setup could not load.",
  optional: "Optional desktop module could not load.",
};

export function reportPartFailure(
  error: unknown,
  part: keyof typeof PART_FAILURE_RECORD,
  moduleLoadFailure?: ClientModuleLoadFailure,
): void {
  reportClientDiagnostic(PART_FAILURE_RECORD[part], {
    kind: "other",
    errorKind: "unavailable",
    correlationId: newClientCorrelationId(),
    moduleLoadFailure,
    errorEvidence: clientErrorEvidence(error),
  });
}

let asked = false;
const listeners = new Set<() => void>();

function setAsked(next: boolean): void {
  asked = next;
  for (const listener of listeners) listener();
}

/** Whether the person waits for a part that could not be loaded (`MissingPartNotice`). */
export const missingPart = {
  asked: (): boolean => asked,
  subscribe: (listener: () => void): (() => void) => {
    listeners.add(listener);
    return (): void => {
      listeners.delete(listener);
    };
  },
  dismiss: (): void => {
    setAsked(false);
  },
};

/**
 * Stands in for a part the person asked for, such as a dialog. Left out silently it would look like
 * a dead button, and an open dialog without content would lock the desktop behind it: so it ends
 * what asked for it with `close`, which also lets the next request speak again, and has the notice
 * row say why. Fixed controls such as the rail have no opening gesture to close.
 */
export function askedPart<Props extends object>(
  load: Promise<ComponentType<Props>>,
  close?: (props: Props) => void,
): Promise<ComponentType<Props>> {
  return load.catch((error: unknown) => {
    reportPartFailure(error, "optional");
    return function MissingPart(props: Props): null {
      const end = useEffectEvent(() => {
        close?.(props);
      });
      useEffect(() => {
        setAsked(true);
        end();
      }, []);
      return null;
    };
  });
}
