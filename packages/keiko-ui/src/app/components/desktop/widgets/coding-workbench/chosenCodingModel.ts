import { useCallback, useState } from "react";
import type { ModelCapability } from "@oscharko-dev/keiko-contracts";

// Keiko never puts another model in the place of one the person chose. Only a default this window
// elected itself gives way to another default; every other selection counts as the person's. When
// the gateway lists that model no longer, nothing is selected and the setup hint asks the person
// (`chosen-model-removed`, ADR-0171 D2). The window goes on asking until the model can be used
// again or the person picks one, whatever another window saves meanwhile.

export interface ChosenCodingModel {
  /** The chosen model that is gone; nothing is elected while there is one. */
  readonly removed: string | undefined;
  /** The choice that was gone, until it is selected again: the evidence names it all that time. */
  readonly lost: string | undefined;
  /** Whether the hint asks for another model: there is one to choose, or the list is being read. */
  readonly asks: boolean;
  /** The person's choice, taken as soon as the picker offers it. */
  readonly remembered: string | null;
  /** The window selected this model by itself; `elected` when no choice led to it. */
  readonly adopted: (modelId: string | null, elected: boolean) => void;
  readonly picked: () => void;
}

export interface ChosenCodingModelInput {
  readonly selectedId: string | null;
  readonly savedId: string | null;
  /** Every configured model, activated or not. */
  readonly configured: readonly ModelCapability[];
  /** The coding models the picker offers; empty while the list is read again. */
  readonly offered: readonly ModelCapability[];
  readonly loading: boolean;
  /** The model list and the saved choice were read, so an absent model is really gone. */
  readonly settled: boolean;
}

function lists(models: readonly ModelCapability[], modelId: string | null): boolean {
  return models.some((model) => model.id === modelId);
}

function chosenModelId(
  input: ChosenCodingModelInput,
  electedId: string | null,
  lostId: string | null,
): string | null {
  if (input.selectedId === null) return lostId ?? input.savedId;
  return input.selectedId === electedId ? null : input.selectedId;
}

function lostModelId(
  input: ChosenCodingModelInput,
  chosenId: string | null,
  lostId: string | null,
): string | null {
  if (lists(input.offered, input.selectedId)) return null;
  const gone = input.settled && chosenId !== null && !lists(input.configured, chosenId);
  return gone ? chosenId : lostId;
}

export function useChosenCodingModel(input: ChosenCodingModelInput): ChosenCodingModel {
  const [electedId, setElectedId] = useState<string | null>(null);
  const [lostId, setLostId] = useState<string | null>(null);
  const lost = lostModelId(input, chosenModelId(input, electedId, lostId), lostId);
  if (lost !== lostId) setLostId(lost);
  const adopted = useCallback((modelId: string | null, elected: boolean): void => {
    setElectedId(elected ? modelId : null);
  }, []);
  const picked = useCallback((): void => {
    setElectedId(null);
    setLostId(null);
  }, []);
  const removed = lost === null || lists(input.offered, lost) ? undefined : lost;
  const asks = removed !== undefined && (input.loading || input.offered.length > 0);
  return {
    removed,
    lost: lost ?? undefined,
    asks,
    remembered: lost ?? input.savedId,
    adopted,
    picked,
  };
}
